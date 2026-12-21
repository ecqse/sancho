// test/test-body-lru.js — 正文常驻预算 + LRU 卸载单测（纯 node：node test/test-body-lru.js）
//
// 背景（2026-12「用久了卡」另一半）：启动时所有会话都是摘要行（messages: []、loaded:false），
// 正文按需取（ensureLoaded）。但取回来的正文**没有放回去的路** —— 用户见过一条，那条就永久
// 留在渲染进程里。同批的「视口分页」把 DOM 封到 30 轮，内存这一半却仍是「访问过的会话全集」。
// 真库读数（store-doctor report，trim 后）：239 条会话 / 113MB 正文，其中工具输出 73MB、
// 思考 8.5MB、正文只有 5MB。本批按字符预算卸掉最久没看的正文，退回摘要行形态。
//
// 手法同 test-view-window / test-ui-surfaces（vm 加载真 app.js + 记录式 DOM 桩）。
// 钉的判据：
//   [1] 预算内不卸：装一条小会话，一个字不动（别把预算做成"一律卸"）；
//   [2] 超预算按 LRU 卸到预算内，卸的那条 loaded=false / messages=[] / msgCount 留真数；
//   [3] 卸载后 ensureLoaded 原路取回正文（逐字相同），账不重复累加；
//   [4] pinned 一律不卸：当前会话 / 待落盘队列 / 正在流（各造一次，被挤掉的必须是别人）；
//   [5] 老库行（loaded===undefined，没有 sessionLoad 通道）不碰也不记账 —— 卸了没人读得回来；
//   [6] 节点缓存同步摘掉（DOM 树也是正文的一份拷贝，留着等于只卸一半）；
//   [7] 数据安全两条路：整库 sendSave 不把未加载行递出去（载荷里没有卸掉的 id）；
//       sendSave(已卸的行) 先 ensureLoaded 再 save-one（绝不拿 [] 覆盖真行）；
//   [8] 占位文案说真数（「正在读取这条会话的 N 条消息…」），不许退成「条数未知」；
//   [9] 流收尾（removeStream）账按新长度重算，但**只记账不卸载** —— 那一刻新正文还没落盘，
//       卸掉 = 拿盘上的旧正文覆盖刚生成的那条（数据丢失）；下一次 ensureLoaded 才按新账收。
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
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line); // 陷阱 19
  }
}

/* ---------------- 记录式 DOM 桩（逐字同 test-view-window.js：批内兄弟测试同一把尺） ---------------- */
function makeDom() {
  const byId = new Map();
  const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  function parseShallow(html) {
    const out = [];
    const tagRe = /<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
    let m;
    while ((m = tagRe.exec(html))) {
      const n = makeNode(m[1]);
      const attrs = m[2] || '';
      const cls = /class="([^"]*)"/.exec(attrs);
      if (cls) n.className = cls[1];
      const attrRe = /([a-zA-Z-]+)="([^"]*)"/g;
      let a;
      while ((a = attrRe.exec(attrs))) {
        if (a[1] === 'class') continue;
        if (a[1].startsWith('data-')) n.dataset[camel(a[1].slice(5))] = a[2];
        else n.attrs[a[1]] = a[2];
      }
      out.push(n);
    }
    return out;
  }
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
      scrollTop: 0, scrollHeight: 0, offsetHeight: 40,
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
      removeAttribute(k) { delete node.attrs[k]; },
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
      innerHTML: {
        get: () => node._html,
        set: (v) => {
          node._html = String(v);
          node.children.length = 0;
          for (const c of parseShallow(node._html)) { c.parentNode = node; node.children.push(c); }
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

/* ---------------- 沙箱：boot 卡在 getState；sessionLoad 供正文；save* 与 note 记账 ---------------- */
const APP = path.join(__dirname, '..', 'src', 'renderer', 'app.js');
const R = (m) => require(path.join(__dirname, '..', 'src', 'renderer', m));
const RS = (m) => require(path.join(__dirname, '..', 'src', 'shared', m));

function sandbox() {
  const dom = makeDom();
  const never = new Promise(() => {});
  const calls = { saveSessions: [], saveOne: [], notes: [] };
  const loadMap = new Map(); // id → messages（sessionLoad 的返回）
  const api = new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'getState') return () => never;
      if (prop === 'sessionLoad') return (id) => Promise.resolve(loadMap.has(String(id))
        ? { ok: true, session: { messages: loadMap.get(String(id)) } }
        : { ok: false, missing: true });
      if (prop === 'saveSessions') return (list) => { calls.saveSessions.push(list); return { ok: true }; };
      if (prop === 'saveOneSession') return (id, s) => { calls.saveOne.push({ id, s }); return { ok: true }; };
      if (prop === 'note') return (evt, detail) => { calls.notes.push({ evt, detail }); return { ok: true }; };
      return () => undefined;
    },
  });
  const sb = {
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
    TableRepair: R('table-repair.js'),
    ContextGuard: R('context-guard.js'),
    hljs: { highlight: () => ({ value: '' }), highlightElement() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { platform: 'win' },
    Image: class { set src(v) { this._src = v; } get src() { return this._src || ''; } },
  };
  sb.SmoothPace = R('smooth-pace.js');
  sb.TextBits = R('text-bits.js');
  sb.RouteWire = R('route-wire.js');
  sb.CtxMenu = R('ctx-menu.js');
  sb.Feedback = R('feedback.js');
  sb.DeleteUndo = R('delete-undo.js');
  sb.SessionSearch = RS('session-search.js');
  sb.Sidebar = R('sidebar.js');
  sb.Composer = R('composer.js');
  sb.ToolConfirm = R('tool-confirm.js');
  sb.ScrollMap = R('scroll-map.js');
  sb.MsgSearch = R('msg-search.js');
  sb.SettingsCore = R('settings-core.js');
  sb.PrivacyUsage = R('privacy-usage.js');
  sb.globalThis = sb;
  const ctx = vm.createContext(sb);
  vm.runInContext(fs.readFileSync(APP, 'utf8'), ctx, { filename: 'app.js' });
  const run = (code) => vm.runInContext(code, ctx);
  run('state.settings = { theme: "light", providers: [], activeProviderId: "", pricing: {} };');
  return { run, calls, loadMap, dom };
}

// 夹具：n 条摘要行（形状与 ipc.js get-state 下发的一致：messages: [] / loaded:false）
const LEAN = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'].map((id, i) => ({
  id, title: '会话' + id, createdAt: 1700000000000 + i * 1000, updatedAt: 1700000000000 + i * 1000,
  messages: [], loaded: false, msgCount: -1,
}));
function seedRun(run) {
  run('state.sessions = ' + JSON.stringify(LEAN) + ';');
  run('state.activeId = null; state.draft = null;');
  for (const id of ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8']) run('sessBodyChars.delete(' + JSON.stringify(id) + ');');
}

const M = 1024 * 1024;
// 正文夹具：user + assistant（assistant 的 content 是 chars 个 x，另带一条 tool_results 与 reasoning）
function bodyMsgs(id, chars) {
  return [
    { id: id + '-u', role: 'user', content: '问 ' + id, createdAt: 1700000000000 },
    {
      id: id + '-a', role: 'assistant', content: 'x'.repeat(chars), reasoning: 'r'.repeat(16),
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"a":1}' } }],
      tool_results: [{ tool_call_id: 'c1', content: 'y'.repeat(64) }],
      createdAt: 1700000000001,
    },
  ];
}

const flush = () => new Promise((r) => setTimeout(r, 0));
async function loadBody(S, id, chars) {
  S.loadMap.set(id, bodyMsgs(id, chars));
  S.run('void ensureLoaded(state.sessions.find(function (s) { return s.id === ' + JSON.stringify(id) + '; }))');
  await flush();
}
// 读回一条会话的视图态（从沙箱里取值，断言在宿主侧做）
const snap = (S, id) => S.run('(function () { var s = state.sessions.find(function (x) { return x.id === ' + JSON.stringify(id) + '; }); return { loaded: s.loaded, n: (s.messages || []).length, msgCount: s.msgCount, chars: sessBodyChars.get(s.id) || 0, body: (s.messages[1] && s.messages[1].content) || "" }; })()');
const resident = (S) => S.run('(function () { var t = 0; sessBodyChars.forEach(function (n) { t += n; }); return t; })()');
const budget = (S) => S.run('BODY_BUDGET_CHARS');

(async () => {
  /* ---------------- [1] 预算内不卸 ---------------- */
  console.log('\n[组 1] 预算内：装一条小会话，一个字不动');
  {
    const S = sandbox();
    seedRun(S.run);
    await loadBody(S, 's1', 1 * M);
    const a = snap(S, 's1');
    check('正文到位：loaded=true、2 条、账里记着 1M 出头', a.loaded === true && a.n === 2 && a.chars > 1 * M && a.chars < 1.1 * M, a);
    check('预算内不卸：还给 keepId 那条记账（账 = 那一条）', resident(S) === a.chars, { resident: resident(S), chars: a.chars });
    check('没发过 BODY_UNLOAD 留痕', S.calls.notes.filter((x) => x.evt === 'BODY_UNLOAD').length === 0, S.calls.notes);

    /* ---------------- [2] 超预算按 LRU 卸 ---------------- */
    console.log('\n[组 2] 超预算：按 LRU 卸到预算内');
    const budgetChars = budget(S);
    await loadBody(S, 's2', 8 * M);
    await loadBody(S, 's3', 8 * M);
    await loadBody(S, 's4', 8 * M);
    await loadBody(S, 's5', 8 * M);
    // 此刻：s1(1M) + s2..s5(各 8M) = 33M 出头 > 32M 预算 ⇒ 最早用的 s1 该被卸掉
    let s1 = snap(S, 's1');
    check('最久没看的 s1 被卸：loaded=false 且 messages=[]', s1.loaded === false && s1.n === 0, s1);
    check('msgCount 留真数（2 条，不许退成 -1）', s1.msgCount === 2, s1);
    check('只卸到预算够为止（不是一律清空）：后三条 8M 的还在',
      ['s3', 's4', 's5'].every((id) => snap(S, id).loaded === true), ['s2', 's3', 's4', 's5'].map((id) => [id, snap(S, id).loaded]));
    check('常驻总量回到预算内', resident(S) <= budgetChars, { resident: resident(S), budgetChars });
    check('BODY_UNLOAD 留痕带卸载条数与总量（便于事后对齐 streams.log）',
      S.calls.notes.some((x) => x.evt === 'BODY_UNLOAD' && /sessions=/.test(x.detail)), S.calls.notes.filter((x) => x.evt === 'BODY_UNLOAD'));

    /* ---------------- [3] 卸载后原路取回 ---------------- */
    console.log('\n[组 3] 卸载后 ensureLoaded 原路取回（逐字相同、账不重复累加）');
    const beforeChars = snap(S, 's1').chars; // 卸完账是 0
    check('卸完账上没它了', beforeChars === 0, beforeChars);
    await loadBody(S, 's1', 1 * M); // 真库那条还在，再点开就是同一份正文
    const back = snap(S, 's1');
    check('取回来了：loaded=true、2 条、正文与原来逐字相同',
      back.loaded === true && back.n === 2 && back.body === 'x'.repeat(1 * M), { loaded: back.loaded, n: back.n, len: back.body.length });
    check('账重新记上（按原长度，不是 0、不是翻倍）', back.chars === back.chars && back.chars > 1 * M && back.chars < 1.1 * M, back.chars);
    check('总量仍在预算内（取回带来新一轮卸载，不是把两边都留成常驻）', resident(S) <= budgetChars, { resident: resident(S), budgetChars });
  }

  /* ---------------- [4] pinned 一律不卸 ---------------- */
  console.log('\n[组 4] pinned：当前会话 / 待落盘 / 正在流，一律不卸');
  {
    const S = sandbox();
    seedRun(S.run);
    // 先把 s1 顶满成 LRU 最老的那条：装它、再装两条大的，然后把它 pin 住再挤
    await loadBody(S, 's1', 1 * M);
    await loadBody(S, 's2', 8 * M);
    await loadBody(S, 's3', 8 * M);
    await loadBody(S, 's4', 8 * M);
    await loadBody(S, 's5', 8 * M);
    // 此刻 s1 已被挤掉；为了单独测 pin，重新装 s1（它会成为最老）+ 装 s6 挤它
    await loadBody(S, 's1', 8 * M);
    await loadBody(S, 's6', 8 * M); // 挤到预算内：此刻 LRU 头部可能含 s1
    const stillResident = ['s2', 's3', 's4', 's5', 's6'].filter((id) => snap(S, id).loaded === true);
    check('（前置）满仓时只有最后几条常驻（预算 32M / 单条 8M ⇒ 至多 3 条）', stillResident.length >= 2 && stillResident.length <= 3, stillResident);
    // 逐个 pin：把当前会话 / 待落盘 / 正在流分别按住，再塞一条大的挤它们
    const victim = (S.run('(function () { var first = null; sessBodyChars.forEach(function (n, id) { if (first === null) first = id; }); return first; })()'));
    check('（前置）挤之前 LRU 头部是谁摸清了', typeof victim === 'string' && victim !== null, victim);
    S.run('state.activeId = ' + JSON.stringify(victim) + ';');                       // ① 当前会话
    await loadBody(S, 's7', 8 * M);
    check('① 当前会话不卸（哪怕它正是 LRU 最老的那条）', snap(S, victim).loaded === true, snap(S, victim));
    const victim2 = S.run('(function () { var first = null; sessBodyChars.forEach(function (n, id) { if (first === null) first = id; }); return first; })()');
    // ② 待落盘队列：scheduleSave 把它记进 savePendingMany（有未写盘的改动就不许从手上拿走）
    S.run('state.activeId = null; scheduleSave(state.sessions.find(function (s) { return s.id === ' + JSON.stringify(victim2) + '; }));');
    check('（前置）待落盘队列里有它', S.run('savePendingMany.has(' + JSON.stringify(victim2) + ')') === true, victim2);
    await loadBody(S, 's8', 8 * M);
    check('② 待落盘的会话不卸（未写盘的改动不许丢）', snap(S, victim2).loaded === true, snap(S, victim2));
    // ③ 正在流：state.streams 按 sessionId 索引
    const victim3 = S.run('(function () { var first = null; sessBodyChars.forEach(function (n, id) { if (first === null) first = id; }); return first; })()');
    S.run('state.streams.set(' + JSON.stringify(victim3) + ', { sessionId: ' + JSON.stringify(victim3) + ', requestId: "r-test" });');
    await loadBody(S, 's1', 8 * M);
    check('③ 正在流的会话不卸', snap(S, victim3).loaded === true, snap(S, victim3));
  }

  /* ---------------- [5] 老库行不碰 ---------------- */
  console.log('\n[组 5] 老库行（loaded===undefined）不碰也不记账');
  {
    const S = sandbox();
    seedRun(S.run);
    S.run('state.sessions[6].loaded = undefined; state.sessions[6].messages = [{ id: "old-u", role: "user", content: "老库正文" + "z".repeat(9 * 1024 * 1024) }];');
    check('（前置）老库行有正文、没有 loaded 字段', snap(S, 's7').loaded === undefined && snap(S, 's7').n === 1, snap(S, 's7'));
    S.run('noteBodyResident(state.sessions[6]);');
    check('不记账（账里没有它）', snap(S, 's7').chars === 0, snap(S, 's7').chars);
    await loadBody(S, 's1', 8 * M);
    await loadBody(S, 's2', 8 * M);
    await loadBody(S, 's3', 8 * M);
    await loadBody(S, 's4', 8 * M);
    const old = snap(S, 's7');
    check('老库行原样活着（loaded 仍是 undefined，不被打上 false）', old.loaded === undefined && old.n === 1, old);
    check('老库行的正文还在（长度没变）', S.run('state.sessions[6].messages[0].content.length') === 9 * M + 4, S.run('state.sessions[6].messages[0].content.length'));
  }

  /* ---------------- [6] 节点缓存同步摘 ---------------- */
  console.log('\n[组 6] 节点缓存同步摘掉（DOM 树也是正文的一份拷贝）');
  {
    const S = sandbox();
    seedRun(S.run);
    await loadBody(S, 's1', 1 * M);
    S.run('sessNodeCaches.set("s1", { msg: new Map(), round: new Map(), div: new Map() });');
    check('（前置）缓存里有 s1', S.run('sessNodeCaches.has("s1")') === true);
    await loadBody(S, 's2', 8 * M);
    await loadBody(S, 's3', 8 * M);
    await loadBody(S, 's4', 8 * M);
    await loadBody(S, 's5', 8 * M);
    check('（前置）s1 被卸了', snap(S, 's1').loaded === false);
    check('节点缓存同步摘掉（不许留一棵带正文的树）', S.run('sessNodeCaches.has("s1")') === false);
  }

  /* ---------------- [7] 数据安全两条路 ---------------- */
  console.log('\n[组 7] 数据安全：未加载行不进整库载荷 / save-one 先 ensureLoaded');
  {
    const S = sandbox();
    seedRun(S.run);
    await loadBody(S, 's1', 1 * M);
    await loadBody(S, 's2', 8 * M);
    await loadBody(S, 's3', 8 * M);
    await loadBody(S, 's4', 8 * M);
    await loadBody(S, 's5', 8 * M);
    check('（前置）s1 已被卸（未加载态）', snap(S, 's1').loaded === false);
    S.run('sendSave();'); // 结构性整库出口
    const list = S.calls.saveSessions[S.calls.saveSessions.length - 1] || [];
    const ids = list.map((s) => s.id);
    check('整库载荷里没有未加载行（卸过的 id 一个都不在）', !ids.includes('s1'), ids);
    check('整库载荷里已加载行还在（不是把载荷清空了）', ids.includes('s3') && ids.includes('s4') && ids.includes('s5'), ids);
    check('整库载荷里没有 messages 为空却标着 loaded!==false 的行', list.every((s) => (s.messages || []).length > 0), list.map((s) => s.id));

    const saveOneBefore = S.calls.saveOne.length;
    S.run('sendSave(state.sessions.find(function (s) { return s.id === "s1"; }));'); // 单条出口点在未加载行上
    check('未加载行不当场递 save-one（先取正文）', S.calls.saveOne.length === saveOneBefore, S.calls.saveOne.length);
    await flush(); await flush();
    const pushed = S.calls.saveOne.slice(saveOneBefore);
    check('取回正文后才递 save-one，且带 2 条真正文（绝不拿 [] 覆盖）',
      pushed.length === 1 && pushed[0].id === 's1' && Array.isArray(pushed[0].s.messages) && pushed[0].s.messages.length === 2,
      pushed.map((p) => ({ id: p.id, n: (p.s.messages || []).length })));
  }

  /* ---------------- [8] 占位文案说真数 ---------------- */
  console.log('\n[组 8] 卸完的会话：占位文案说真数（不许退成「条数未知」）');
  {
    const S = sandbox();
    seedRun(S.run);
    await loadBody(S, 's1', 1 * M);
    await loadBody(S, 's2', 8 * M);
    await loadBody(S, 's3', 8 * M);
    await loadBody(S, 's4', 8 * M);
    await loadBody(S, 's5', 8 * M);
    check('（前置）s1 已被卸、msgCount=2', snap(S, 's1').msgCount === 2, snap(S, 's1'));
    S.run('state.activeId = "s1";');
    S.run('renderMessages();');
    const txt = S.dom.nodeById('messages').textContent;
    check('占位说「正在读取这条会话的 2 条消息…」', /正在读取这条会话的 2 条消息/.test(txt), txt.slice(0, 80));
    check('不误判成空态（占位复用了 .empty-state 这个类，判据看有没有逐字彩的问候语）',
      S.dom.nodeById('messages').querySelectorAll('.greet-ch').length === 0, S.dom.nodeById('messages').innerHTML.slice(0, 120));
  }

  /* ---------------- [9] 流收尾：账按新长度重算，但绝不在此刻卸载 ---------------- */
  console.log('\n[组 9] 流收尾（removeStream）：账重算 + 只记账不卸载（防拿旧盘覆盖新正文）');
  {
    const S = sandbox();
    seedRun(S.run);
    await loadBody(S, 's1', 1 * M);
    const before = snap(S, 's1').chars;
    // 收尾那一刻：msg.content 才被一次写进去（这里模拟同一条会话正文长到 40M > 32M 预算）
    S.run('state.streams.set("s1", { sessionId: "s1", requestId: "r1" });');
    S.run('state.sessions.find(function (s) { return s.id === "s1"; }).messages[1].content = "x".repeat(40 * 1024 * 1024);');
    S.run('removeStream(state.streams.get("s1") || { sessionId: "s1", requestId: "r1" });');
    const after = snap(S, 's1');
    check('账按新长度重算（不是留着流开始前那个 1M 的旧账）', after.chars > 40 * M && after.chars < 41 * M, { before, after: after.chars });
    check('就算总量已超预算，收尾这一刻也绝不卸载（新正文还没落盘，卸了=丢）', after.loaded === true && after.n === 2, after);
    check('（对照）下一次 ensureLoaded 才按预算收：账已准 → 40M 的 s1 被挤掉、刚加载的 s2 保住',
      (await (async () => { await loadBody(S, 's2', 8 * M); return true; })()) === true &&
      snap(S, 's1').loaded === false && snap(S, 's2').loaded === true,
      { s1: snap(S, 's1').loaded, s2: snap(S, 's2').loaded });
    check('草稿/不存在的 id 走 removeStream 不炸账（清账分支）',
      (await (async () => { S.run('removeStream({ sessionId: "no-such", requestId: "r9" });'); return true; })()) === true &&
      S.run('sessBodyChars.has("no-such")') === false);
  }

  console.log('\nBODY-LRU-TEST pass=' + pass + ' fail=' + fail);
  if (fail) console.error('BODY-LRU-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})();
