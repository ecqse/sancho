/* test-send-anchor.js — 发送接线级回归（2026-12 五修，用户「问题立马就到页面顶部太突兀」+「长答案别丢提问」）
 *
 * 四修教训保留：anchorToRound 把身份挂在 state.streaming 上，send() 里它必须排在 beginStream
 * **之后** —— 之前 state.streaming 是 null，挂上去全是死接线（模块单测手工喂流全绿抓不到）。
 * 五修换契约：不再「置顶 64px + 垫片 236」，改为「吸顶条身份（questionMid/questionText）挂上流 +
 * follow 默认 true + 不垫垫片 + 发送不置顶」。本文件真跑 send() 钉这一层接线。
 *
 * 负例对照：复现旧顺序现场（消息已渲染、流还没出生）调 anchorToRound，断言身份挂不上 ——
 * 证明判据对那个病敏感，旧顺序下必红，而不是又一套假绿。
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
// （本测试的靶是「身份有没有挂上流、发送有没有置顶/垫垫片」，不是渲染）。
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
      d.getBoundingClientRect = () => ({ top: 500, bottom: 560 });
      box.appendChild(d);
    }
  };
  $('#input').value = '测试提问';
`;

(async () => {
  /* ---- 正例：真跑 send()，五修契约「身份挂上流 + 不置顶 + 不垫垫片」 ---- */
  console.log('\n[1] send() 接线：吸顶条身份挂上流 + 发送不置顶不垫片');
  {
    const { ctx, chatCalls } = makeCtx();
    const r = await vm.runInContext(`(async () => {
      ${SETUP}
      await send();
      const st = state.streaming;
      const sp = document.querySelector('#anchor-spacer');
      return {
        streaming: !!st,
        questionMid: st ? st.questionMid : null,
        questionText: st ? st.questionText : null,
        follow: st ? st.follow : null,
        userId: ((state.draft || state.sessions[0]).messages[0]).id,
        spacerH: sp ? sp.style.height : null,
        scrollTop: box.scrollTop,
      };
    })()`, ctx);
    check('send 真发起流（chatStart 被调一次）', chatCalls.length === 1, chatCalls.length);
    check('锚定时流已出生（state.streaming 非空）', r.streaming === true);
    check('吸顶条身份挂上本轮提问（旧顺序这里必为 null —— 死接线签名）', r.questionMid === r.userId, r);
    check('吸顶条文案非空（questionText = 提问文本）', typeof r.questionText === 'string' && r.questionText.length > 0, r.questionText);
    check('follow 默认 true（答案由 followBottom 带着平滑下移，不置顶）', r.follow === true, r.follow);
    check('五修不垫垫片（#anchor-spacer 恒 null）', r.spacerH === null, r.spacerH);
    // 几何：提问 top=500/bottom=560、盒高 400 ⇒ visibleBottom=304、gap=256；max=600-400=200 ⇒ 钳到 200。
    // 旧置顶契约这里会垫垫片把 scrollTop 推到 436；新契约只做最小滚动（≤max=200），远小于 436。
    check('发送不置顶：scrollTop 只做最小滚动（钳到 max=200，远小于旧置顶 want=436）', r.scrollTop === 200, r.scrollTop);
  }

  /* ---- 负例对照：旧顺序那一刻「流未出生」，anchorToRound 的身份签名必须挂不上 ----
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
      anchorToRound({ id: 'u-neg', content: 'x' }); // 旧顺序：beginStream 之前调它（五修签名收 msg 对象）
      const sp = document.querySelector('#anchor-spacer');
      return { streaming: !!state.streaming, spacerH: sp ? sp.style.height : null };
    })()`, ctx);
    check('流未出生（state.streaming 空）—— 旧顺序现场复现', r.streaming === false);
    check('流未出生时不垫垫片（五修后恒不垫；证明正例判据不是恒真）', r.spacerH === null, r.spacerH);
  }

  /* ---- [3] 每会话阅读位独立：点＋离开也要存快照（用户「去别的会话回来位置变了」） ----
     两个离开入口（switchSession / newChat）此前只有前者记账 ⇒ 走＋那条路必丢位。
     这里真跑 newChat()，断言离开会话的阅读位进了 sessScrollSnaps。 */
  console.log('\n[3] newChat 离开会话：阅读位必须存快照（否则切回丢位）');
  {
    const { ctx } = makeCtx();
    const r = vm.runInContext(`(() => {
      ${SETUP}
      // 造一条有历史的会话并让几何可信：三条 wrap，绝对位置 0/900/1800
      const sess = { id: 's-hist', title: 't', createdAt: Date.now(), updatedAt: Date.now(), loaded: true,
        messages: [0, 1, 2].map((i) => ({ id: 'h' + i, role: 'user', createdAt: Date.now(), content: 'x' })) };
      state.sessions = [sess];
      state.activeId = sess.id;
      state.draft = null;
      renderMessages = function () {
        box.children.length = 0;
        const s = activeSession();
        for (const m of (s && s.messages) || []) {
          const d = document.createElement('div');
          d.className = 'msg-wrap';
          d.setAttribute('data-mid', m.id);
          const abs = Number(m.id.slice(1)) * 900;
          d.getBoundingClientRect = () => ({ top: abs - box.scrollTop, bottom: abs + 900 - box.scrollTop });
          box.appendChild(d);
        }
      };
      box.scrollHeight = 3000; box.clientHeight = 400;
      // 桩的 querySelectorAll 恒返回 []（本文件原先只验接线、不选节点）；
      // captureAnchor 要按 .msg-wrap 选锚，这里给它一个真的子节点查询。
      box.querySelectorAll = (sel) => box.children.filter((c) => c.className.split(/\\s+/).includes(sel.slice(1)));
      renderMessages();
      // 用户滑到中间（h1 中段），非贴底
      box.scrollTop = 1000;
      const before = captureAnchor();
      newChat(); // 点＋：离开这条会话
      const snap = sessScrollSnaps.get('s-hist');
      return { beforeMid: before && before.mid, snapMid: snap && snap.mid, snapOff: snap && snap.off,
               pinned: snap && snap.pinned };
    })()`, ctx);
    check('前置：离开前锚在 h1（非贴底）', r.beforeMid === 'h1', r);
    check('newChat 存下了阅读位快照（旧实现这里 undefined = 切回丢位）', r.snapMid === 'h1', r);
    check('存的是节点锚内偏移（-100），不是裸 scrollTop', r.snapOff === -100, r);
    check('非贴底快照 pinned=false（切回恢复阅读位、不吸底）', r.pinned === false, r);
  }

  console.log('\nSEND-ANCHOR-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})();
