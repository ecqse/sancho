// test/test-gen-ui.js — 生成通道的**渲染层**接线单测（纯 node：node test/test-gen-ui.js）
//
// 为什么要有这一份：生成通道有两条半边。主进程那半边由 test-gen-service.js 跑真链路钉住了，
// 但渲染层这一半（beginGen 分流 / finalizeGen 收尾 / appendGenImages 画图 / stopGenStream）
// 之前**一条断言都没有** —— 而它正好是「点了发送没反应」「图出来了但下次又没了」这类事故的形状。
// 手法同 test-view-window / test-ui-surfaces：vm 加载真 app.js + 记录式 DOM 桩
// （断言要读回「真渲染出什么」，宽松 Proxy 桩数不出节点）。
//
// 钉住的契约：
//   [1] genKindOf：认 router 那一把尺；模块拿不到一律回落 ''（= 老行为走对话，绝不猜）
//   [2] beginGen：「视频」这一档**当场明说**且零请求；图片档真发 genStart 且载荷对
//       （prompt = 最后一条 user、hasImage 判得出、只递 providerId 不递密钥）
//   [3] finalizeGen(done)：images 挂成 image_url part 带 blobRef、**绝不写进 msg.content**、
//       model 用服务端回填、partial 如实说、收尾把流与发送钮复位、重复调用幂等
//   [4] finalizeGen(error/aborted)：报错写 error；用户自己按的停止走 stopped 不叠红条
//   [5] stopGenStream：通知主进程 abort + **当场本地收尾**（不等回话）
//   [6] appendGenImages / makeImagePartNode：图与说明真画出来；畸形引用落占位不塞 src
// 失败行同时写 stderr（陷阱 19）。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const nodeCrypto = require('crypto');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 500) : '');
    console.log(line);
    console.error(line); // 陷阱 19
  }
}

/* ---------------- 记录式 DOM 桩（照 test-view-window 那一份） ---------------- */
function makeDom() {
  const byId = new Map();
  const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  function matchCompound(node, one) {
    if (!node) return false;
    const re = /(^[a-zA-Z][a-zA-Z0-9]*)|(\.[A-Za-z0-9_-]+)|(\[[^\]]+\])/g;
    let m, touched = false;
    while ((m = re.exec(one))) {
      touched = true;
      if (m[1]) { if (node.tagName !== m[1].toUpperCase()) return false; }
      else if (m[2]) { if (!node._classes.has(m[2].slice(1))) return false; }
      else {
        const body = m[3].slice(1, -1);
        const eq = body.indexOf('=');
        if (eq < 0) {
          const k = body.trim();
          const got = k.startsWith('data-') ? node.dataset[camel(k.slice(5))] : node.attrs[k];
          if (got === undefined) return false;
        } else {
          const k = body.slice(0, eq).trim();
          const v = body.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          const got = k.startsWith('data-') ? node.dataset[camel(k.slice(5))] : node.attrs[k];
          if (got !== v) return false;
        }
      }
    }
    return touched;
  }
  function matchesSel(node, sel) {
    const parts = String(sel).trim().split(/\s+/);
    if (!matchCompound(node, parts[parts.length - 1])) return false;
    let i = parts.length - 2, p = node.parentNode;
    while (i >= 0 && p) { if (matchCompound(p, parts[i])) i--; p = p.parentNode; }
    return i < 0;
  }
  function makeNode(tag) {
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      children: [], parentNode: null,
      dataset: {}, attrs: {}, style: { setProperty(k, v) { this[k] = v; }, getPropertyValue(k) { return this[k]; }, removeProperty(k) { delete this[k]; } },
      hidden: false, _value: '', disabled: false, open: false,
      scrollTop: 0, scrollHeight: 0, offsetHeight: 40, offsetWidth: 40,
      _classes: new Set(), _text: '', _html: '', listeners: {},
      appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = node; node.children.push(c); return c; },
      append(...nodes) { for (const n of nodes) node.appendChild(n); },
      insertBefore(c, ref) {
        if (c.parentNode) c.remove();
        c.parentNode = node;
        const i = ref ? node.children.indexOf(ref) : -1;
        node.children.splice(i < 0 ? node.children.length : i, 0, c);
        return c;
      },
      replaceChild(nu, old) { const i = node.children.indexOf(old); if (i >= 0) { old.parentNode = null; nu.parentNode = node; node.children[i] = nu; } return old; },
      replaceWith(nu) { if (node.parentNode) node.parentNode.insertBefore(nu, node); node.remove(); },
      removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; return c; },
      remove() { if (node.parentNode) node.parentNode.removeChild(node); },
      addEventListener(t, h) { (node.listeners[t] = node.listeners[t] || []).push(h); },
      removeEventListener() {},
      setAttribute(k, v) { node.attrs[k] = String(v); if (k.startsWith('data-')) node.dataset[camel(k.slice(5))] = String(v); },
      getAttribute(k) { return node.attrs[k] === undefined ? null : node.attrs[k]; },
      removeAttribute(k) { delete node.attrs[k]; node.src = undefined; },
      focus() {}, blur() {},
      click() { return fire(node, 'click'); },
      getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }; },
      contains(n) { for (let p = n; p; p = p.parentNode) if (p === node) return true; return false; },
      closest(sel) { let p = node; while (p) { if (matchesSel(p, sel)) return p; p = p.parentNode; } return null; },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        (function walk(n) { for (const c of n.children) { if (matchesSel(c, sel)) out.push(c); walk(c); } })(node);
        return out;
      },
      get firstChild() { return node.children[0] || null; },
      get lastChild() { return node.children[node.children.length - 1] || null; },
      get nextSibling() {
        if (!node.parentNode) return null;
        const sib = node.parentNode.children;
        return sib[sib.indexOf(node) + 1] || null;
      },
    };
    Object.defineProperties(node, {
      className: {
        get: () => [...node._classes].join(' '),
        set: (v) => { node._classes = new Set(String(v).split(/\s+/).filter(Boolean)); },
      },
      classList: {
        get: () => ({
          add: (...c) => c.forEach((x) => node._classes.add(x)),
          remove: (...c) => c.forEach((x) => node._classes.delete(x)),
          contains: (c) => node._classes.has(c),
          toggle: (c, force) => {
            const on = force === undefined ? !node._classes.has(c) : !!force;
            if (on) node._classes.add(c); else node._classes.delete(c);
            return on;
          },
        }),
      },
      textContent: {
        get: () => node._text + node.children.map((c) => c.textContent).join(''),
        set: (v) => { node._text = String(v); node.children.length = 0; },
      },
      value: { get: () => node._value, set: (v) => { node._value = String(v); } },
      src: { get: () => node.attrs.src || '', set: (v) => { node.attrs.src = String(v); } },
      innerHTML: {
        get: () => node._html,
        set: (v) => {
          node._html = String(v);
          node.children.length = 0;
          /* 极简解析（2026-12）：只认 `<tag class="…">文本</tag>` 这种**单层、无嵌套**的形状。
             为什么要有它：paintThinkingInd / paintGenInd 都是先赋 innerHTML 再
             querySelector('.thinking-label') 去改文案 —— 只存字符串的话桩里那次查询是 null，
             真代码在桩里就会 TypeError，被测的正是这条路径。带嵌套的 innerHTML（图标 SVG 那些）
             一个都匹配不上，等于照旧只留字符串，不会造出假节点。 */
          const re = /<(\w+)([^>]*?)>([^<]*)<\/\1>/g;
          let m;
          while ((m = re.exec(node._html))) {
            const child = makeNode(m[1]);
            const cm = /class="([^"]*)"/.exec(m[2]);
            if (cm) child.className = cm[1];
            if (m[3]) child._text = m[3];
            child.parentNode = node;
            node.children.push(child);
          }
        },
      },
      id: { get: () => node.attrs.id || '', set: (v) => { node.attrs.id = String(v); } },
    });
    return node;
  }
  function fire(node, type, evt) {
    const hs = (node.listeners[type] || []).slice();
    const e = evt || { type, target: node, preventDefault() {}, stopPropagation() {} };
    return Promise.all(hs.map((h) => h(e)));
  }
  function nodeById(id) {
    if (!byId.has(id)) { const n = makeNode('div'); n.id = id; byId.set(id, n); }
    return byId.get(id);
  }
  const body = makeNode('body');
  const document = {
    createElement: (t) => makeNode(t),
    createTextNode: (t) => { const n = makeNode('#text'); n._text = String(t); return n; },
    querySelector: (sel) => {
      const s = String(sel).trim();
      if (s.startsWith('#') && !s.includes(' ')) return nodeById(s.slice(1));
      return body.querySelectorAll(s)[0] || null;
    },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    getElementById: (id) => (byId.has(id) ? byId.get(id) : null),
    addEventListener() {}, listeners: {},
    body, documentElement: makeNode('html'),
    hasFocus: () => false,
  };
  body.appendChild(nodeById('messages'));
  return { document, makeNode, fire, nodeById };
}

/* ---------------- 沙箱（api 里 genStart/genStop 记录调用） ---------------- */
const genStarts = [];
const genStops = [];
const savedSettings = []; // 记 saveSettings 的入参：批次 B 的「选一次就落盘」得有证据
function makeSandbox() {
  const dom = makeDom();
  const never = new Promise(() => {});
  const api = new Proxy({
    genStart: (p) => { genStarts.push(p); return Promise.resolve({ ok: true }); },
    genStop: (id) => { genStops.push(id); },
    saveSettings: (s) => { savedSettings.push(JSON.parse(JSON.stringify(s || {}))); return Promise.resolve({ ok: true }); },
  }, { get: (t, prop) => (prop === 'getState' ? () => never : (prop in t ? t[prop] : () => undefined)) });
  const sandbox = {
    window: {
      api,
      addEventListener() {}, removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      getSelection: () => '',
      innerWidth: 1200, innerHeight: 800,
    },
    document: dom.document,
    console,
    crypto: { randomUUID: () => nodeCrypto.randomUUID() },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => Date.now() },
    marked: { parse: (s) => s, setOptions() {}, use() {} },
    DOMPurify: { sanitize: (s) => s },
    TableRepair: require(path.join(__dirname, '..', 'src', 'renderer', 'table-repair.js')),
    ContextGuard: require(path.join(__dirname, '..', 'src', 'renderer', 'context-guard.js')),
    SanchoRouter: require(path.join(__dirname, '..', 'src', 'shared', 'router.js')),
    hljs: { highlight: () => ({ value: '' }), highlightElement() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { platform: 'win' },
    Image: class { set src(v) { this._src = v; } get src() { return this._src || ''; } },
  };
  for (const m of ['smooth-pace', 'text-bits', 'route-wire', 'ctx-menu', 'feedback', 'delete-undo',
    'sidebar', 'composer', 'tool-confirm', 'scroll-map', 'msg-search', 'settings-core', 'privacy-usage']) {
    const name = m.split('-').map((x) => x[0].toUpperCase() + x.slice(1)).join('');
    try { sandbox[name] = require(path.join(__dirname, '..', 'src', 'renderer', m + '.js')); } catch { /* 某一刀没拆到就跳过 */ }
  }
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  return { ctx, dom };
}

const { ctx, dom } = makeSandbox();
const run = (code) => vm.runInContext(code, ctx);
const call = (fn, ...args) => ctx[fn](...args);

/* ---------------- 夹具：一个带两轮对话的会话；生成的目标是最后那条 assistant ---------------- */
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
function mkSess() {
  return {
    id: 's1', title: '画图', updatedAt: 1700000000000, providerId: 'p1', loaded: true,
    messages: [
      { id: 'u1', role: 'user', content: '先画只猫', createdAt: 1700000000000 },
      { id: 'a1', role: 'assistant', content: '好', createdAt: 1700000000001 },
      { id: 'u2', role: 'user', content: '  画一只在窗台上的猫  ', createdAt: 1700000000002 },
      { id: 'a2', role: 'assistant', content: '', createdAt: 1700000000003 },
    ],
  };
}
run('state.settings = ' + JSON.stringify({
  theme: 'light', activeProviderId: 'p1', pricing: {},
  providers: [{ id: 'p1', baseUrl: 'https://x.com/v1', model: 'dall-e-3', name: 'X' }],
}) + ';');
run('state.sessions = ' + JSON.stringify([mkSess()]) + ';');
run('state.activeId = "s1"; state.draft = null; state.attachments = [];');

const sess = () => run('state.sessions[0]');
const msg = (id) => sess().messages.find((m) => m.id === id);
const sendBtn = () => dom.nodeById('send-btn');
/* 组间复位：上一组没收尾的流会把下一组的 streamsById.size / 发送钮读数污染成假红
   （2026-12 实测：5 条红全是夹具没擦干净，不是产品问题）。擦之前先把活流按正常路径收掉 ——
   直接 clear() 会跳过 finalizeGen 的收尾分支，等于绕开被测代码。 */
function drainStreams() {
  for (const rid of run('[...state.streamsById.keys()]')) call('finalizeGen', { requestId: rid, aborted: true }, true);
}
function resetMsg(id) {
  run('(function () { const m = state.sessions[0].messages.find(function (x) { return x.id === "' + id + '"; });'
    + ' delete m.images; delete m.error; delete m.stopped; delete m.genNote; delete m.model; delete m.genReq;'
    + ' delete m.usage; delete m.modelInferred; m.content = ""; })()');
}

/* ============ [1] genKindOf：认 router 那一把尺，拿不到就回落 ============ */
console.log('\n[组 1] genKindOf 分流判据');
check('图片模型 → image', call('genKindOf', 'dall-e-3') === 'image' && call('genKindOf', 'wanx2.1-t2i-turbo') === 'image');
check('视频模型 → video', call('genKindOf', 'sora-2') === 'video' && call('genKindOf', 'kling-v1') === 'video');
check('对话模型 → 空串', call('genKindOf', 'gpt-4o') === '' && call('genKindOf', 'qwen-max') === '');
check('脏值不炸', call('genKindOf', null) === '' && call('genKindOf', 42) === '');
{
  const keep = ctx.SanchoRouter;
  ctx.SanchoRouter = undefined;
  ctx.window.SanchoRouter = undefined;
  const fallback = call('genKindOf', 'dall-e-3');
  ctx.SanchoRouter = keep;
  ctx.window.SanchoRouter = keep;
  // 模块拿不到时必须回落「不是生成类」= 老行为（走对话），绝不猜
  check('router 模块拿不到 → 回落空串（老行为走对话，绝不猜）', fallback === '', fallback);
  check('恢复后照旧认得', call('genKindOf', 'dall-e-3') === 'image');
}

/* ============ [2] beginGen：视频档当场停 / 图片档真发 ============ */
console.log('\n[组 2] beginGen 分流');
genStarts.length = 0;
call('beginGen', sess(), 'a2', 'veo-3', 'video');
const videoMsg = msg('a2');
check('视频这一档当场说清楚（不假装发出去）', !!videoMsg.error && /不支持/.test(videoMsg.error), videoMsg.error);
check('视频档一次请求都没发', genStarts.length === 0, genStarts.length);

genStarts.length = 0;
call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
const p = genStarts[0] || {};
check('图片档发出 gen:start', genStarts.length === 1, genStarts.length);
check('载荷：sessionId / messageId / model', p.sessionId === 's1' && p.messageId === 'a2' && p.model === 'dall-e-3', p);
// 渲染层**原样递**，trim 归主进程（gen-service.js 那句 String(...).trim()）——
// 两处都 trim 也是对的，但断言口径取「递到主进程那一刻的文字」。
check('prompt 取**最后一条 user**的正文', String(p.prompt).trim() === '画一只在窗台上的猫', p.prompt);
check('hasImage=false（这条没有参考图）', p.hasImage === false, p.hasImage);
check('只递 providerId，不递密钥', p.providerId === 'p1' && !('apiKey' in p) && !JSON.stringify(p).includes('sk-'), p);
check('有 requestId（渲染层靠它对回消息）', typeof p.requestId === 'string' && p.requestId.length > 0, p.requestId);
check('流登记成 kind:gen / phase:gen', run('(state.streamsById.get("' + p.requestId + '")||{}).kind') === 'gen'
  && run('(state.streamsById.get("' + p.requestId + '")||{}).phase') === 'gen');
check('发送钮当场变风车（线尾同步亮）', sendBtn().classList.contains('stop'));

/* 带参考图的 user → hasImage 必须 true（这一版不支持图生图，主进程要能据此说话） */
genStarts.length = 0;
run('state.sessions[0].messages.push({ id: "u3", role: "user", createdAt: 1700000000004, content: ' + JSON.stringify(
  [{ type: 'text', text: '照着这张画' }, { type: 'image_url', blobRef: { hash: HASH_A, ext: 'png', mime: 'image/png', bytes: 10, w: 10, h: 10 }, name: 'a.png' }]
) + ' }); state.sessions[0].messages.push({ id: "a3", role: "assistant", content: "", createdAt: 1700000000005 });');
call('beginGen', sess(), 'a3', 'gpt-image-1', 'image');
const p2 = genStarts[0] || {};
check('带参考图 → hasImage=true', p2.hasImage === true, p2.hasImage);
check('prompt 仍取那条 user 的 text part', p2.prompt === '照着这张画', p2.prompt);
// 收尾这条（否则后面几组会看到两条活流）
call('finalizeGen', { requestId: p2.requestId, aborted: true }, true);

/* 老预加载（窗口上没有 genStart）→ 明说，不静默空转 */
{
  const stale = { ...ctx.window.api };
  const real = ctx.window.api;
  run('window.api.__genStartKeep = window.api.genStart; window.api.genStart = undefined;');
  genStarts.length = 0;
  call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
  run('window.api.genStart = window.api.__genStartKeep;');
  check('老预加载没有生成通道 → 当场报错（不静默空转）', !!msg('a2').error && /生成通道/.test(msg('a2').error), msg('a2').error);
  check('报错时也没发请求', genStarts.length === 0, genStarts.length);
  void stale; void real;
}

/* ============ [3] finalizeGen(done)：images / model / genNote / 幂等 ============ */
console.log('\n[组 3] finalizeGen(done)');
drainStreams();
resetMsg('a2');
genStarts.length = 0;
const beforeContent = msg('a2').content;
call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
const rid = genStarts[0].requestId;
call('finalizeGen', {
  requestId: rid, model: 'dall-e-3-2026', usage: { total_tokens: 12 },
  images: [
    { blobRef: { hash: HASH_A, ext: 'png', mime: 'image/png', bytes: 100, w: 1024, h: 1024 }, name: '生成图片' },
    { blobRef: { hash: HASH_B, ext: 'png', mime: 'image/png', bytes: 200, w: 512, h: 512 }, name: '生成图片' },
  ],
}, false);
const done = msg('a2');
check('两张图挂上 msg.images', Array.isArray(done.images) && done.images.length === 2, done.images && done.images.length);
check('图是 image_url part 且带 blobRef（不是 base64）', done.images.every((x) => x.type === 'image_url' && x.blobRef && x.blobRef.hash), done.images[0]);
check('**图不进 msg.content**（否则会被复制全文带走、下轮当正文喂回模型）', done.content === beforeContent && !String(done.content).includes(HASH_A), done.content);
check('model 用服务端回填的那个', done.model === 'dall-e-3-2026', done.model);
check('modelInferred 归 false（模型名不是猜的）', done.modelInferred === false, done.modelInferred);
check('usage 一并落账', done.usage && done.usage.total_tokens === 12, done.usage);
check('流清掉了', run('state.streamsById.size') === 0, run('state.streamsById.size'));
check('发送钮回到发送态', !sendBtn().classList.contains('stop'));

/* 幂等：主进程收尾后又推来一条 aborted，不许再动这条消息 */
const snapshot = JSON.stringify({ m: done.model, n: done.images.length });
done.model = 'stamp-keep';
call('finalizeGen', { requestId: rid, aborted: true }, true);
check('重复收尾幂等（已收尾过的不再改）', msg('a2').model === 'stamp-keep' && !msg('a2').stopped, msg('a2').model);
void snapshot;

/* partial：部分失败必须如实说，不假装全成 */
genStarts.length = 0;
call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
const rid2 = genStarts[0].requestId;
call('finalizeGen', {
  requestId: rid2, model: 'dall-e-3',
  images: [{ blobRef: { hash: HASH_A, ext: 'png', mime: 'image/png', bytes: 1, w: 8, h: 8 } }],
  partial: ['第 2 张下载失败（HTTP 404）', '第 3 张超过 32MB'],
}, false);
check('partial 写成一行说明', /有 2 张没落盘/.test(String(msg('a2').genNote)) && /HTTP 404/.test(String(msg('a2').genNote)), msg('a2').genNote);
check('成了的那张照常交付', msg('a2').images.length === 1, msg('a2').images.length);

/* 没有 blobRef 的条目（主进程不该发，但脏数据不许长成一张空图）*/
genStarts.length = 0;
call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
const rid3 = genStarts[0].requestId;
call('finalizeGen', { requestId: rid3, images: [{ b64: 'AAAA' }, null, { blobRef: { hash: HASH_B, ext: 'png', mime: 'image/png', bytes: 1 } }] }, false);
check('没有 blobRef 的条目不进 msg.images（不许落出空图）', msg('a2').images.length === 1, msg('a2').images.length);

/* ============ [4] finalizeGen(error / aborted) ============ */
console.log('\n[组 4] finalizeGen(error / aborted)');
drainStreams();
resetMsg('a2');
genStarts.length = 0;
call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
const ridE = genStarts[0].requestId;
call('finalizeGen', { requestId: ridE, error: 'HTTP 400 bad size for this model' }, true);
check('报错写进 msg.error 且原文不丢', /HTTP 400/.test(String(msg('a2').error)) && /bad size/.test(String(msg('a2').error)), msg('a2').error);
check('报错时不落图', !msg('a2').images, JSON.stringify(msg('a2').images));
check('报错后流也清了、发送钮回位', run('state.streamsById.size') === 0 && !sendBtn().classList.contains('stop'));

genStarts.length = 0;
call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
const ridA = genStarts[0].requestId;
// 上一条报错先擦掉（同一条消息不会同时「报过错」又「被按了停止」，这是夹具复用）
run('(function(){const m=state.sessions[0].messages.find(x=>x.id==="a2"); delete m.error;})()');
call('finalizeGen', { requestId: ridA, aborted: true }, true);
check('用户自己按的停止 → stopped 一行，不叠红条', msg('a2').stopped === true && !msg('a2').error, { stopped: msg('a2').stopped, error: msg('a2').error });

/* ============ [5] stopGenStream：通知主进程 + 当场本地收尾 ============ */
console.log('\n[组 5] stopGenStream');
drainStreams();
resetMsg('a2');
genStops.length = 0;
genStarts.length = 0;
call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
const ridS = genStarts[0].requestId;
const st = run('state.streamsById.get("' + ridS + '")');
call('stopGenStream', st);
check('通知主进程 abort（gen:stop 带同一个 requestId）', genStops.length === 1 && genStops[0] === ridS, genStops);
check('**当场**本地收尾（不等主进程回话）', msg('a2').stopped === true && run('state.streamsById.size') === 0);
{
  // genStop 自己抛错（主进程取不到活实例）：本地照样收尾，不炸
  run('__keepStop = window.api.genStop; window.api.genStop = function () { throw new Error("no instance"); };');
  genStarts.length = 0;
  call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
  const ridS2 = genStarts[0].requestId;
  let threw = false;
  try { call('stopGenStream', run('state.streamsById.get("' + ridS2 + '")')); } catch { threw = true; }
  run('window.api.genStop = __keepStop;');
  check('主进程取不到活实例也不炸', !threw);
  check('照样本地收尾（点了必须停下来）', run('state.streamsById.size') === 0 && msg('a2').stopped === true);
}

/* ============ [6] appendGenImages / makeImagePartNode 渲染 ============ */
console.log('\n[组 6] 生成结果的渲染');
{
  const bubble = dom.makeNode('div');
  call('appendGenImages', bubble, {
    images: [
      { type: 'image_url', blobRef: { hash: HASH_A, ext: 'png', mime: 'image/png', bytes: 1, w: 512, h: 512 } },
      { type: 'image_url', blobRef: { hash: HASH_B, ext: 'png', mime: 'image/png', bytes: 1, w: 512, h: 512 } },
    ],
    genNote: '有 1 张没落盘：第 2 张超过 32MB',
  });
  const box = bubble.querySelector('.gen-images');
  check('.gen-images 容器在', !!box);
  check('两张 img 都画出来了', box ? box.querySelectorAll('img').length === 2 : false, box && box.querySelectorAll('img').length);
  const first = box && box.querySelector('img');
  check('图片走 sancho-blob:// 协议取址（不塞 base64）', first && first.src === 'sancho-blob://' + HASH_A + '.png', first && first.src);
  check('带 thumb 类（尺寸约束在 CSS 里）', first && first.classList.contains('thumb'));
  check('普通图（1:1）不加 is-wide', first && !first.classList.contains('is-wide'));
  const note = bubble.querySelector('.gen-note');
  check('部分失败那行小字写出来了', note && /超过 32MB/.test(note.textContent), note && note.textContent);

  // 宽图（宽高比 ≥ 2.5）：加 is-wide，且按 560 宽定死尺寸（首开不闪动）
  const wide = dom.makeNode('div');
  call('appendGenImages', wide, { images: [{ type: 'image_url', blobRef: { hash: HASH_A, ext: 'png', mime: 'image/png', bytes: 1, w: 5600, h: 1000 } }] });
  const wimg = wide.querySelector('img');
  check('宽图加 is-wide', wimg && wimg.classList.contains('is-wide'));
  check('宽图按 560 宽定死尺寸（不等加载）', wimg && wimg.style.width === '560px' && wimg.style.height === '100px', wimg && [wimg.style.width, wimg.style.height]);

  // 畸形引用（hash 非法）：落占位框，绝不把可疑串塞进 src
  const bad = dom.makeNode('div');
  call('appendGenImages', bad, { images: [{ type: 'image_url', blobRef: { hash: '../../etc/passwd', ext: 'png' } }] });
  check('畸形引用落占位框（不塞 src）', !!bad.querySelector('.img-missing') && !bad.querySelector('img'));
  check('占位框文案说人话', /图片缺失/.test(bad.querySelector('.img-missing').textContent));

  // 无图无说明：一个节点都不加（别留空盒子）
  const empty = dom.makeNode('div');
  call('appendGenImages', empty, { images: [], genNote: '' });
  check('无图无说明 → 不加任何节点', empty.children.length === 0, empty.children.length);
}

/* ============ [7] 生成中的活体指示（走秒） ============ */
// 为什么要钉：生成通道没有增量可放（advanceStream 过去对 phase==='gen' 直接 return），
// 于是从点发送到 gen:done 之间气泡是**空的**，用户能看到的只有发送钮那只风车 —— 而图片模型
// 普遍要十几秒到一两分钟。这一组钉的就是「那段时间屏上有没有一句人话」。
console.log('\n[组 7] 生成中的活体指示（走秒）');
drainStreams();
resetMsg('a2');
genStarts.length = 0;
call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
const ridG = genStarts[0].requestId;
const msgsBox = dom.nodeById('messages');
/* paintGenInd 是按 [data-mid] 找节点的：先清空消息容器再挂一个气泡壳（形状同 buildMessageNode 的产出）。
   为什么要先清：#messages 里**早就有**一条 data-mid="a2" —— beginGen 的视频分支走 renderMessages() 建的。
   再 append 一个就是两条同 id 节点，paintGenInd 的 document.querySelector 会挑中旧的那条，
   断言读回来的全是错节点（2026-12 实测：三个 FAIL 全是这个原因，不是产品问题）。 */
function mountBubble(mid) {
  msgsBox.children.length = 0;
  const wrap = dom.makeNode('div');
  wrap.className = 'msg-wrap msg-ai';
  wrap.dataset.mid = mid;
  const bub = dom.makeNode('div');
  bub.className = 'msg-bubble';
  wrap.appendChild(bub);
  msgsBox.appendChild(wrap);
  return wrap;
}
{
  const wrap = mountBubble('a2');
  const stG = run('state.streamsById.get("' + ridG + '")');
  check('走秒起点未定（startTs 初始为空）', !stG.startTs, stG.startTs);
  call('advanceStream', stG, 5000, true);
  const ind0 = wrap.querySelector('.gen-ind');
  check('第一帧就把活体指示挂上（气泡不再全空）', !!ind0, wrap.children.length);
  check('指示器借用圆点的形状（thinking-ind + gen-ind 双类名）',
    ind0 && ind0.classList.contains('thinking-ind') && ind0.classList.contains('gen-ind'), ind0 && ind0.className);
  check('0 秒档判词：正在生成图片 · 0s',
    ind0 && ind0.querySelector('.thinking-label').textContent === '正在生成图片 · 0s',
    ind0 && ind0.querySelector('.thinking-label').textContent);
  check('startTs 以第一帧为基准记下来了', stG.startTs === 5000, stG.startTs);

  // 同一秒内再来一帧：不重画（与等待首字那一档同一套节流）
  const labelNode = ind0.querySelector('.thinking-label');
  labelNode.textContent = 'stamp-keep';
  call('advanceStream', stG, 5300, true);
  check('同一秒不重画（节流）', labelNode.textContent === 'stamp-keep', labelNode.textContent);

  call('advanceStream', stG, 17000, true); // +12s
  check('12 秒档判词：模型在出图，请稍等 · 12s',
    ind0.querySelector('.thinking-label').textContent === '模型在出图，请稍等 · 12s',
    ind0.querySelector('.thinking-label').textContent);
  call('advanceStream', stG, 40000, true); // +35s
  check('35 秒档判词：仍在生成（有的模型要一两分钟） · 35s',
    ind0.querySelector('.thinking-label').textContent === '仍在生成（有的模型要一两分钟） · 35s',
    ind0.querySelector('.thinking-label').textContent);
  check('走秒期间只挂一个指示器（不叠第二份）', wrap.querySelectorAll('.gen-ind').length === 1,
    wrap.querySelectorAll('.gen-ind').length);

  // updateStreamingNode 会摘 .thinking-ind（离开等待期那一步）：gen 那一档必须豁免，
  // 否则每一帧都会被无端摘掉、下一帧再重建 = 圆点一直闪回去
  call('updateStreamingNode', stG);
  check('updateStreamingNode 不摘生成中的指示器', !!wrap.querySelector('.gen-ind'));

  // 收尾：节点按 msg 重建 → 指示器随之消失，图上了屏
  call('finalizeGen', {
    requestId: ridG, model: 'dall-e-3',
    images: [{ blobRef: { hash: HASH_A, ext: 'png', mime: 'image/png', bytes: 1, w: 8, h: 8 } }],
  }, false);
  const after = msgsBox.querySelector('[data-mid="a2"]');
  check('收尾后重建的节点上没有生成指示器', after && !after.querySelector('.gen-ind'));
  check('收尾后图上了屏', after && !!after.querySelector('.gen-images img'));
}
{
  // 后台生成（用户在看别的会话）：不许往这条的节点上画（isActive=false）
  resetMsg('a2');
  genStarts.length = 0;
  const wrap = mountBubble('a2');
  call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
  const ridBg = genStarts[0].requestId;
  const stB = run('state.streamsById.get("' + ridBg + '")');
  call('advanceStream', stB, 1000, false);
  call('advanceStream', stB, 20000, false);
  check('后台那条不画指示器（切回去才补）', !wrap.querySelector('.gen-ind'));
  drainStreams();
  resetMsg('a2');
}

/* ============ [8] 生成选项（尺寸 / 张数）+ 不确定进度条（批次 B） ============ */
// 为什么要钉：批次 A 起 gen-protocol.buildBody 就支持 n / size，但**渲染层从来没递过** ——
// 用户想要一张竖图、或者一次出 2 张，产品里没有地方可选（只能改请求）。这一组钉三件会静默出错的事：
//   ① 档位只有「默认 + 三个常用档」；settings 里被手改脏的值一律回落默认
//      （宁可用默认档，也不把一个谁都认不得的尺寸发给服务端）；
//   ② 选一次**就落盘**，且下一轮请求真带上 size / n，消息上留 genReq 事后可对照
//      （选了 2 张只回来 1 张时，屏上得有东西能比）；
//   ③ 进度条是**不确定**的那一条：服务端中途一个字都不回，所以不许出现百分比。
console.log('\n[组 8] 生成选项（尺寸 / 张数）与不确定进度条');
drainStreams();
resetMsg('a2');
{
  // ① 读回 + 脏值回落
  run('state.settings.genOpts = undefined;');
  const d0 = call('genOpts');
  check('没有设置 → 默认档（不传尺寸 / 1 张）', d0.size === '' && d0.n === 1, d0);
  run('state.settings.genOpts = { size: "999x999", n: 9 };');
  const dirty = call('genOpts');
  check('脏值回落默认（999x999 / 9 张都不发出去）', dirty.size === '' && dirty.n === 1, dirty);
  run('state.settings.genOpts = { size: "1024x1536", n: 2 };');
  const good = call('genOpts');
  check('合法档位照读', good.size === '1024x1536' && good.n === 2, good);
  check('钮上写人话：1024×1536 · 2 张', call('genOptsLabel') === '1024×1536 · 2 张', call('genOptsLabel'));
  run('state.settings.genOpts = undefined;');
  check('默认档的人话：默认尺寸 · 1 张', call('genOptsLabel') === '默认尺寸 · 1 张', call('genOptsLabel'));

  // ② 入口只在**图片模型**下出现（对话/视频下摆它没有意义 —— 视频那一档本来也还不支持）
  const pill = dom.nodeById('composer-gen');
  call('updateGenPill');
  check('图片模型 → 入口摆出来', pill.hidden === false, pill.hidden);
  check('钮上带当前档位的文字', /默认尺寸 · 1 张/.test(pill.textContent), pill.textContent);
  const keepModel = run('state.settings.providers[0].model');
  run('state.settings.providers[0].model = "gpt-4o";');
  call('updateComposerModel'); // 随模型切换刷新（不是只在显隐函数里自说自话）
  check('对话模型 → 入口收起来', pill.hidden === true, pill.hidden);
  run('state.settings.providers[0].model = "sora-2";');
  call('updateComposerModel');
  check('视频模型 → 也收起来', pill.hidden === true, pill.hidden);
  run('state.settings.providers[0].model = ' + JSON.stringify(keepModel) + ';');
  call('updateComposerModel');
  check('切回图片模型 → 又摆出来', pill.hidden === false, pill.hidden);

  // ③ 菜单：4 个尺寸档 + 3 个张数档，当前档选中；点一下 → 落盘 + 钮上的字跟着变 + 菜单收起
  const menu = dom.nodeById('gen-menu');
  menu.hidden = true; // index.html 里这个节点带 hidden（桩默认 false）：先把初始态摆对
  call('openGenMenu');
  check('菜单打开', menu.hidden === false, menu.hidden);
  check('aria-expanded 同步', pill.getAttribute('aria-expanded') === 'true', pill.getAttribute('aria-expanded'));
  const items = menu.querySelectorAll('.gen-item');
  check('尺寸 4 档 + 张数 3 档 = 7 个选项', items.length === 7, items.length);
  const sel = items.filter((b) => b.classList.contains('selected'));
  check('当前档位各标一个 selected（默认尺寸 / 1 张）', sel.length === 2, sel.map((b) => b.textContent));
  check('菜单里如实写了「档位由服务端说了算」', /服务端说了算/.test(menu.textContent), menu.textContent.slice(0, 200));
  savedSettings.length = 0;
  items.find((b) => /1024×1536/.test(b.textContent)).click();
  check('点了就落盘（saveSettings 收到新档）', savedSettings.length === 1
    && savedSettings[0].genOpts && savedSettings[0].genOpts.size === '1024x1536', savedSettings[0] && savedSettings[0].genOpts);
  check('菜单当场收起', menu.hidden === true, menu.hidden);
  check('钮上的字跟着变（1024×1536 · 1 张）', /1024×1536 · 1 张/.test(pill.textContent), pill.textContent);

  // ④ 请求真带上 size / n；消息上记 genReq
  genStarts.length = 0;
  call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
  const req = genStarts[0] || {};
  check('gen:start 载荷带 size', req.size === '1024x1536', req.size);
  check('gen:start 载荷带 n', req.n === 1, req.n);
  check('消息上记了 genReq（事后看得见这轮要的多大、几张）',
    !!msg('a2').genReq && msg('a2').genReq.size === '1024x1536' && msg('a2').genReq.n === 1, msg('a2').genReq);
  drainStreams();

  // 默认档：空串 = 不传（交给服务端默认），不是把空串发过去
  resetMsg('a2');
  run('state.settings.genOpts = { size: "", n: 1 };');
  genStarts.length = 0;
  call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
  check('默认档：size 是空串、n 是 1（buildBody 只发有值的字段）',
    genStarts[0].size === '' && genStarts[0].n === 1, genStarts[0]);
  drainStreams();
  resetMsg('a2');

  // ⑤ 气泡上的规格行：选了 2 张却只回来 1 张时，屏上要有东西能对照
  const withGen = call('buildMessageNode', {
    id: 'x1', role: 'assistant', content: '', createdAt: 1700000000100,
    genReq: { size: '1024x1536', n: 2 },
    images: [{ type: 'image_url', blobRef: { hash: HASH_A, ext: 'png', mime: 'image/png', bytes: 1, w: 1024, h: 1536 } }],
  }, 's1');
  const metaGen = withGen.querySelector('.meta-gen');
  check('规格行画出来了：生成 2 张 · 1024×1536', !!metaGen && /生成 2 张 · 1024×1536/.test(metaGen.textContent),
    metaGen && metaGen.textContent);
  const noGen = call('buildMessageNode', { id: 'x2', role: 'assistant', content: 'hi', createdAt: 1700000000200 }, 's1');
  check('没有 genReq 的普通消息不画规格行', !noGen.querySelector('.meta-gen'));
}
{
  // ⑥ 进度条：**不确定**的那一条 —— 有 role=progressbar，但绝不画百分比
  resetMsg('a2');
  genStarts.length = 0;
  const wrap2 = mountBubble('a2');
  call('beginGen', sess(), 'a2', 'dall-e-3', 'image');
  const ridP = genStarts[0].requestId;
  const stP = run('state.streamsById.get("' + ridP + '")');
  call('advanceStream', stP, 6000, true);
  const ind = wrap2.querySelector('.gen-ind');
  const bar = ind && ind.querySelector('.gen-bar');
  check('进度条挂在生成指示器里', !!bar);
  check('role=progressbar', !!bar && bar.getAttribute('role') === 'progressbar', bar && bar.getAttribute('role'));
  check('如实写「服务端不回报进度」', !!bar && /不回报进度/.test(bar.getAttribute('aria-valuetext') || ''),
    bar && bar.getAttribute('aria-valuetext'));
  const labelTxt = ind && ind.querySelector('.thinking-label').textContent;
  check('判词里没有百分比（"80%" 挂一小时就是撒谎）', !/%/.test(labelTxt || ''), labelTxt);
  check('进度条只有一条（同一秒不重画也不叠）', !!ind && ind.querySelectorAll('.gen-bar').length === 1,
    ind && ind.querySelectorAll('.gen-bar').length);
  drainStreams();
  resetMsg('a2');
}

console.log('\nGEN-UI-TEST pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
