/* test-send-anchor.js — 发送锚定的**接线级**回归（2026-12 四修，用户三报「还是不会到顶」）
 *
 * 病根不在滚动模块而在发送顺序：send() 原来先 anchorToRound 后 beginStream —— 锚挂在流上
 * （st.anchorMid）、垫片也读 streaming()，beginStream 之前 state.streaming 是 null，于是挂锚/
 * 垫垫片全部静默空转：补推与垫片两个模块修复在真机上全是死接线。模块单测全绿（手工喂流），
 * 没人测真实发送顺序 —— 本文件补的就是这一层：真跑 send()，断言「锚挂上了 + 垫片垫出来了」。
 *
 * 负例对照：复现旧顺序现场（消息已渲染、流还没出生）调 anchorToRound，断言两个签名必须消失 ——
 * 证明判据对这次的病敏感，旧顺序下必红，而不是又一套假绿。
 *
 * 装载形状照 test-context-guard.js 先例：marked/DOMPurify 桩 + 真 shared 三件 + 真 scroll-map +
 * app.js；其余渲染层模块不装（app.js 对它们都有 typeof 守卫），renderMessages 换最小桩
 * （只建 data-mid 节点 —— 本测试的靶是接线顺序，不是渲染）。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function check(name, cond, got) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (got === undefined ? '' : ' :: ' + JSON.stringify(got))); }
}

function makeCtx() {
  const byId = {};
  function el(tag) {
    const node = {
      tagName: tag, children: [], parentNode: null, hidden: false, textContent: '', innerHTML: '',
      className: '', value: '', style: {}, dataset: {}, _attrs: {}, _rectTop: 0,
      offsetHeight: 40, clientHeight: 300, scrollTop: 0, scrollHeight: 1000,
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      setAttribute(k, v) {
        this._attrs[k] = v;
        if (k === 'id') node.id = v; // 只记在自己身上：查找走**本文档**的树（跨 ctx 不串味）
        if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v;
      },
      getAttribute(k) { return this._attrs[k]; },
      getBoundingClientRect() { return { top: node._rectTop }; },
      appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
      insertBefore(c, ref) {
        c.parentNode = node;
        const i = ref ? node.children.indexOf(ref) : -1;
        if (i < 0) node.children.push(c); else node.children.splice(i, 0, c);
        return c;
      },
      removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; return c; },
      remove() { if (node.parentNode) node.parentNode.removeChild(node); },
      get firstChild() { return node.children[0] || null; },
      get lastChild() { return node.children[node.children.length - 1] || null; },
      addEventListener() {}, removeEventListener() {}, focus() {}, click() {},
      querySelector() { return null; }, querySelectorAll() { return []; },
    };
    return node;
  }
  function byIdEl(id) { if (!byId[id]) byId[id] = el('div'); return byId[id]; }
  const messages = byIdEl('messages');
  const body = el('body');
  const documentElement = el('html');
  documentElement.appendChild(body);
  body.appendChild(messages);
  // 存在性查找：只走**本文档**的树（byId 预置 + body 子树）。
  // 教训：第一版 byId 按 id 全局登记，正例造的 #anchor-spacer 被负例的新 document
  // querySelector 捡走 —— 负例量到的是上一个沙箱的垫片，假红。
  function findById(id) {
    if (byId[id]) return byId[id];
    const walk = (n) => {
      if (n.id === id) return n;
      for (const c of n.children) { const r = walk(c); if (r) return r; }
      return null;
    };
    return walk(documentElement);
  }
  const document = {
    getElementById: findById, // 存在性语义（4655/4675 的「notice 在不在」判据靠它）
    createElement: el,
    querySelector(sel) {
      if (sel.startsWith('#') && !sel.includes(' ')) return findById(sel.slice(1));
      const m = sel.match(/^#messages \[data-mid="(.+)"\]$/);
      if (m) return messages.children.find((c) => c.dataset.mid === m[1]) || null;
      const d = sel.match(/^\[data-mid="(.+)"\]$/);
      if (d) return messages.children.find((c) => c.dataset.mid === d[1]) || null;
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {}, removeEventListener() {},
    body, documentElement,
  };
  const chatCalls = [];
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Math, JSON, Date, Promise, Map, Set, Array, Object, String, Number, Boolean, RegExp, Error,
    parseInt, parseFloat, isNaN,
    // marked / DOMPurify 替身（同 test-context-guard 先例）：本测试不验渲染
    marked: { setOptions() {}, parse: (s) => '<p>' + String(s) + '</p>' },
    DOMPurify: { sanitize: (s) => s, addHook() {} },
    document,
    window: { addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1, innerWidth: 1200, innerHeight: 800 },
    requestAnimationFrame(cb) { return 1; }, cancelAnimationFrame() {}, // 缓动排队但不跑：靶是同步接线签名
    location: { href: '' }, navigator: { userAgent: 'test', platform: 'test' },
    // api 全通道 Proxy 兜底：app.js 顶层注册 onThink/onChunk… 缺一个就 TypeError；
    // chatStart 真记录（正例要数它），getState 永不 resolve（boot 卡首 await，同 context-guard 先例）
    api: new Proxy({}, {
      get(t, p) {
        if (p === 'chatStart') return (x) => { chatCalls.push(x); };
        if (p === 'getState') return () => new Promise(() => {});
        if (typeof p === 'symbol') return undefined;
        return () => {};
      },
    }),
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    // uid() = crypto.randomUUID()：node 的 webcrypto 直接喂（同真浏览器形状）
    crypto: require('crypto').webcrypto,
    performance: { now: () => 0 },
    alert() {}, confirm() { return true; },
  };
  sandbox.window.api = sandbox.api;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const root = path.join(__dirname, '..');
  // 装载顺序逐字照 index.html 的 <script> 序（app.js 顶层对 TextBits/Composer 等**无守卫**，
  // 缺一个就 ReferenceError —— 第一版只装 shared 三件在这里摔过）。marked/DOMPurify/hljs 用桩。
  sandbox.hljs = { highlight: () => ({ value: '' }), highlightElement() {} };
  // sb.js 装载即自启动：观察器/尺寸桩给 noop（本测试不量自绘滚动条）
  const noopObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  sandbox.MutationObserver = noopObserver;
  sandbox.ResizeObserver = noopObserver;
  sandbox.window.MutationObserver = noopObserver;
  sandbox.window.ResizeObserver = noopObserver;
  sandbox.window.getComputedStyle = () => ({ getPropertyValue: () => '' });
  sandbox.getComputedStyle = sandbox.window.getComputedStyle;
  // win 上的定时器/帧回调：sb.js start() 直接 win.setInterval / win.requestAnimationFrame
  sandbox.window.setTimeout = setTimeout; sandbox.window.clearTimeout = clearTimeout;
  sandbox.window.setInterval = () => 0; sandbox.window.clearInterval = () => {};
  sandbox.window.requestAnimationFrame = () => 0; sandbox.window.cancelAnimationFrame = () => {};
  sandbox.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  sandbox.matchMedia = sandbox.window.matchMedia;
  for (const f of [
    'src/shared/pricing.js', 'src/shared/router.js', 'src/shared/sensitive.js',
    'src/shared/session-search.js', 'src/shared/protocol.js', 'src/shared/doctype-guard.js',
    'src/renderer/table-repair.js', 'src/renderer/context-guard.js', 'src/renderer/smooth-pace.js',
    'src/renderer/text-bits.js', 'src/renderer/route-wire.js', 'src/renderer/ctx-menu.js',
    'src/renderer/feedback.js', 'src/renderer/delete-undo.js', 'src/renderer/sidebar.js',
    'src/renderer/composer.js', 'src/renderer/tool-human.js', 'src/renderer/tool-confirm.js',
    'src/renderer/scroll-map.js', 'src/renderer/sb.js', 'src/renderer/msg-search.js',
    'src/renderer/settings-core.js', 'src/renderer/privacy-usage.js', 'src/renderer/tooltip.js',
    'src/renderer/app.js',
  ]) {
    let src = fs.readFileSync(path.join(root, f), 'utf8');
    if (f === 'src/renderer/app.js') {
      // 顶层 bind 摸的静态 id 在真 DOM 里都躺在 index.html 里；沙箱没有 html，
      // 把 $ 的简单 id 路换成「按需建」（只改喂进沙箱的副本，产品文件一字不动）。
      // querySelector 保持存在性语义 —— 负例靠它看见「垫片不存在」。
      src = src.replace('const $ = (sel) => document.querySelector(sel);',
        'const $ = (sel) => { if (sel.startsWith("#") && !sel.includes(" ")) { const id = sel.slice(1); let n = document.getElementById(id); if (!n) { n = document.createElement("div"); n.setAttribute("id", id); document.body.appendChild(n); } return n; } return document.querySelector(sel); };');
    }
    vm.runInContext(src, ctx, { filename: f });
  }
  return { ctx, chatCalls, messages };
}

// 沙箱内公共准备：真接线 + 最小渲染桩 + 一条接口。renderMessages 只建 data-mid 节点
// （本测试的靶是「锚有没有挂上流、垫片有没有垫出来」，不是渲染）。
const SETUP = `
  state.settings = {}; // boot 卡首 await 没填，手工摆（同 context-guard 先例）
  state.settings.providers = [{ id: 'p1', baseUrl: 'https://api.test', apiKey: 'k', model: 'm1', models: ['m1'] }];
  state.settings.activeProviderId = 'p1';
  state.settings.model = 'm1';
  const box = document.querySelector('#messages');
  box.scrollHeight = 600; box.clientHeight = 400; box.scrollTop = 0; box._rectTop = 0;
  renderMessages = function () {
    box.children.length = 0;
    const sess = activeSession() || state.draft;
    for (const m of (sess && sess.messages) || []) {
      const d = document.createElement('div');
      d.setAttribute('data-mid', m.id);
      d.getBoundingClientRect = () => ({ top: 500 });
      box.appendChild(d);
    }
  };
  $('#input').value = '测试提问';
`;

(async () => {
  /* ---- 正例：真跑 send()，锚与垫片必须活着 ---- */
  console.log('\n[1] send() 接线：锚挂上流 + 垫片垫出余量');
  {
    const { ctx, chatCalls } = makeCtx();
    const r = await vm.runInContext(`(async () => {
      ${SETUP}
      await send();
      const st = state.streaming;
      const sp = document.querySelector('#anchor-spacer');
      return {
        streaming: !!st,
        anchorMid: st ? st.anchorMid : null,
        userId: ((state.draft || state.sessions[0]).messages[0]).id,
        spacerH: sp ? sp.style.height : null,
      };
    })()`, ctx);
    check('send 真发起流（chatStart 被调一次）', chatCalls.length === 1, chatCalls.length);
    check('锚定时流已出生（state.streaming 非空）', r.streaming === true);
    check('锚挂上了本轮提问（旧顺序这里必为 null —— 死接线签名）', r.anchorMid === r.userId, r);
    // want = 500-0+0-64 = 436；deficit = 436+400-600 = 236
    check('垫片垫出余量 236px（旧顺序这里必为 null）', r.spacerH === '236px', r.spacerH);
  }

  /* ---- 负例对照：旧顺序那一刻「流未出生」，anchorToRound 的两个签名必须消失 ----
     不真跑 send()（beginStream 置空后 send 尾段会在空流上抛，那是另一回事）：
     直接复现旧顺序的现场 —— 消息已渲染、流还没出生 —— 调 anchorToRound，量签名。 */
  console.log('\n[2] 负例：流未出生时调 anchorToRound = 旧顺序现场，判据必须敏感');
  {
    const { ctx } = makeCtx();
    const r = vm.runInContext(`(() => {
      ${SETUP}
      newChat();
      const sess = state.draft;
      sess.messages.push({ id: 'u-neg', role: 'user', createdAt: Date.now(), content: 'x' },
                         { id: 'a-neg', role: 'assistant', createdAt: Date.now(), content: '' });
      renderMessages(true);
      anchorToRound('u-neg'); // 旧顺序：beginStream 之前调它
      const sp = document.querySelector('#anchor-spacer');
      return { streaming: !!state.streaming, spacerH: sp ? sp.style.height : null };
    })()`, ctx);
    check('流未出生（state.streaming 空）—— 旧顺序现场复现', r.streaming === false);
    check('流未出生时垫片不垫（证明正例「236px」抓的就是这个病）', r.spacerH === null, r.spacerH);
  }

  console.log('\nSEND-ANCHOR-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})();
