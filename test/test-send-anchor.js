/* test-send-anchor.js — 发送锚定的**接线级**回归（2026-12 四修，用户三报「还是不会到顶」）
 *
 * 病根不在滚动模块而在发送顺序：send() 原来先 anchorToRound 后 beginStream —— 锚挂在流上
 * （st.anchorMid）、垫片也读 streaming()，beginStream 之前 state.streaming 是 null，于是挂锚/
 * 垫垫片全部静默空转：补推与垫片两个模块修复在真机上全是死接线。模块单测全绿（手工喂流），
 * 没人测真实发送顺序 —— 本文件补的就是这一层：真跑 send()，断言「锚挂上了 + 垫片垫出来了」。
 *
 * 负例对照：把 beginStream 置空（等价于旧顺序「锚定时流未出生」），断言这两个签名必须消失 ——
 * 证明判据对这次的病敏感，旧顺序下必红，而不是又一套假绿。
 *
 * 沙箱加载真 provider-util / context-guard / scroll-map + app.js（configure 前两者在 app.js
 * 顶层自动接，ScrollMap 手动 initScrollMap()）；renderMessages 换成最小桩（只建 data-mid 节点，
 * 本测试的靶是接线顺序不是渲染）。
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
        if (k === 'id') byId[v] = node; // 垫片 createElement+setAttribute('id') 后要能被 querySelector 找到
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
  const document = {
    getElementById: byIdEl,
    createElement: el,
    querySelector(sel) {
      if (sel.startsWith('#') && !sel.includes(' ')) return byId[sel.slice(1)] || null;
      const m = sel.match(/^#messages \[data-mid="(.+)"\]$/);
      if (m) return messages.children.find((c) => c.dataset.mid === m[1]) || null;
      const d = sel.match(/^\[data-mid="(.+)"\]$/);
      if (d) return messages.children.find((c) => c.dataset.mid === d[1]) || null;
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener() {}, removeEventListener() {},
    body: el('body'), documentElement: el('html'),
  };
  const chatCalls = [];
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    Math, JSON, Date, Promise, Map, Set, Array, Object, String, Number, Boolean, RegExp, Error,
    parseInt, parseFloat, isNaN,
    document,
    window: { addEventListener() {}, removeEventListener() {}, devicePixelRatio: 1, innerWidth: 1200, innerHeight: 800 },
    requestAnimationFrame(cb) { return 1; }, cancelAnimationFrame() {}, // 缓动排队但不跑：靶是同步接线签名
    location: { href: '' }, navigator: { userAgent: 'test', platform: 'test' },
    api: { chatStart(p) { chatCalls.push(p); }, onChatEvent() {}, store: {} },
    localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
    performance: { now: () => 0 },
    alert() {}, confirm() { return true; },
  };
  sandbox.window.api = sandbox.api;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  const root = path.join(__dirname, '..');
  for (const f of ['src/renderer/provider-util.js', 'src/renderer/context-guard.js', 'src/renderer/scroll-map.js', 'src/renderer/app.js']) {
    vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx, { filename: f });
  }
  return { ctx, chatCalls, messages };
}

// 沙箱内公共准备：真接线 + 最小渲染桩 + 一条接口。renderMessages 只建 data-mid 节点
// （本测试的靶是「锚有没有挂上流、垫片有没有垫出来」，不是渲染）。
const SETUP = `
  initScrollMap();
  state.settings.providers = [{ id: 'p1', baseUrl: 'https://api.test', apiKey: 'k', models: ['m1'] }];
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
  document.querySelector('#input').value = '测试提问';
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
        chat: true,
        streaming: !!st,
        anchorMid: st ? st.anchorMid : null,
        userId: state.sessions[0].messages[0].id,
        spacerH: sp ? sp.style.height : null,
      };
    })()`, ctx);
    check('send 真发起流（chatStart 被调一次）', chatCalls.length === 1, chatCalls.length);
    check('锚定时流已出生（state.streaming 非空）', r.streaming === true);
    check('锚挂上了本轮提问（旧顺序这里必为 null —— 死接线签名）', r.anchorMid === r.userId, r);
    // want = 500-0+0-64 = 436；deficit = 436+400-600 = 236
    check('垫片垫出余量 236px（旧顺序这里必为 null）', r.spacerH === '236px', r.spacerH);
  }

  /* ---- 负例对照：模拟旧顺序「锚定时流未出生」，签名必须消失 ---- */
  console.log('\n[2] 负例：beginStream 置空 = 旧顺序的病，判据必须敏感');
  {
    const { ctx } = makeCtx();
    const r = await vm.runInContext(`(async () => {
      ${SETUP}
      beginStream = function () {}; // 流不出生：等价于旧顺序里 anchorToRound 先跑的那一刻
      await send();
      const sp = document.querySelector('#anchor-spacer');
      return { streaming: !!state.streaming, spacerH: sp ? sp.style.height : null };
    })()`, ctx);
    check('流未出生时锚无处挂（state.streaming 空）', r.streaming === false);
    check('流未出生时垫片不垫（证明正例断言抓的就是这个病）', r.spacerH === null, r.spacerH);
  }

  console.log('\nSEND-ANCHOR-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})();
