// test/test-typing-path.js — 打字路径去强制布局（2026-12 掉帧第三线，「打字路径」小刀）的回归钉
//
// 病根：autoResize 每个 input 事件都「写 height:auto → 读 scrollHeight → 写 height」，
// 读夹在两次写中间 = 每次按键两趟强制同步布局；syncComposerLine 每次全量重写 hidden/height/class
// 把布局标脏；fitMessagesPadding 每次触发都「读 offsetHeight → 写 paddingBottom」。
// 长会话里一趟整页重排 ~90ms（perf-probe 批次 33 的下界），三处叠加 = 打字掉帧。
//
// 本测试钉三件事（vm 装载 app.js，直调顶层函数；DOM 桩带几何读写探针）：
//   [1] autoResize：值没变 / 纯追加装得下 / 封顶态追加 → **零几何读写**；
//       删字 / 换行 / 装不下 → 走重量路且高度正确（快路不许把「该缩不缩」放进来）；
//       空值复位 ''（开合零位移口径）；invalidateInputFit 后必重量。
//   [2] syncComposerLine：状态没变时第二次调用**零 DOM 写**（hidden/height/class 逐项先比后写）；
//       有草稿时收不动（2026-12 拍板「框里有内容就保持输入形态」）；清空后收回照常落（复位 height + 作废缓存）。
//   [3] fitMessagesPadding：多次触发合并进一帧 rAF（读一次写一次）；同值不写。
//       rAF 缺席（沙箱桩）回落同步，不静默丢避让。
//
// 装载形状照 test-ui-surfaces 先例：真前置模块 + boot 卡首 await；bind() 真跑（组 3 要
// fitMessagesPadding 挂在 globalThis 上）。几何桩：scrollHeight 由测试摆布（模拟「装得下/
// 装不下」），style 用 Proxy 记写、几何 getter 记读 —— 判据落在读写次数上，不靠想象。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const nodeCrypto = require('crypto');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line); console.error(line); // 红行同时写 stderr（陷阱 19）
  }
}

/* ---------------- DOM 桩：几何读写都记账 ---------------- */
function makeDom() {
  const byId = new Map();
  const log = []; // 'R:scrollHeight' / 'W:height' …
  function makeNode(tag) {
    const node = {
      tagName: String(tag).toUpperCase(), children: [], parentNode: null,
      dataset: {}, attrs: {}, hidden: false, disabled: false, value: '', textContent: '',
      focusCount: 0, scrollTop: 0, clientWidth: 600, offsetHeight: 51,
      _scrollHeight: 38, _classes: new Set(), listeners: {},
      get className() { return [...node._classes].join(' '); },
      set className(v) { node._classes = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
      classList: {
        add(c) { node._classes.add(c); },
        remove(c) { node._classes.delete(c); },
        contains(c) { return node._classes.has(c); },
        toggle(c, on) { if (on === undefined) on = !node._classes.has(c); if (on) node._classes.add(c); else node._classes.delete(c); },
      },
      get scrollHeight() { log.push('R:scrollHeight'); return node._scrollHeight; },
      set scrollHeight(v) { node._scrollHeight = v; },
      appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
      append(...ns) { for (const n of ns) node.appendChild(n); },
      insertBefore(c, ref) { c.parentNode = node; const i = node.children.indexOf(ref); node.children.splice(i < 0 ? node.children.length : i, 0, c); return c; },
      removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; return c; },
      remove() { if (node.parentNode) node.parentNode.removeChild(node); },
      setAttribute(k, v) { node.attrs[k] = v; if (k === 'id') node.id = v; if (k === 'class') node.className = v; },
      getAttribute(k) { return k === 'class' ? (node.className || null) : node.attrs[k]; },
      addEventListener(t, h) { (node.listeners[t] = node.listeners[t] || []).push(h); },
      removeEventListener() {},
      focus() { node.focusCount++; },
      // 子树查询：'.cl-stop' 这类后代选择器要能沿 children 找（syncComposerLine 摸线尾风车）
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const s = String(sel).trim();
        const out = [];
        const match = (n) => {
          if (s.startsWith('.')) return n._classes.has(s.slice(1));
          if (s.startsWith('#')) return n.id === s.slice(1);
          return n.tagName === s.toUpperCase();
        };
        (function walk(n) { for (const c of n.children) { if (match(c)) out.push(c); walk(c); } })(node);
        return out;
      },
      getBoundingClientRect() { return { top: 0, left: 0, right: 600, bottom: 51, width: 600, height: 51 }; },
      set innerHTML(v) { node._html = v; if (v === '') node.children.length = 0; },
      get innerHTML() { return node._html || ''; },
    };
    node.style = new Proxy({}, {
      set(t, k, v) { log.push('W:' + String(k)); t[k] = v; return true; },
      get(t, k) { return t[k]; },
    });
    return node;
  }
  function nodeById(id) { if (!byId.has(id)) { const n = makeNode('div'); n.id = id; byId.set(id, n); } return byId.get(id); }
  const body = makeNode('body');
  const document = {
    createElement: makeNode,
    querySelector(sel) {
      const s = String(sel).trim();
      if (s.startsWith('#') && !s.includes(' ')) return nodeById(s.slice(1));
      // 后代形状 '#composer-line .cl-stop'：先按 id 找根再走子树（syncComposerLine 摸风车）
      const m = s.match(/^(#[\w-]+)\s+(.+)$/);
      if (m) return nodeById(m[1].slice(1)).querySelector(m[2]);
      return null; // 其余类选择器（.tool-confirm-bar）：本测试不挂确认条，回 null 即「没挂」
    },
    querySelectorAll() { return []; },
    getElementById(id) { return byId.has(id) ? byId.get(id) : null; },
    addEventListener() {}, removeEventListener() {},
    body, documentElement: makeNode('html'),
    hasFocus: () => false,
  };
  return { document, nodeById, makeNode, log };
}

function makeSandbox(dom) {
  const never = new Promise(() => {});
  const api = new Proxy({}, { get(t, p) { if (p === 'getState') return () => never; return () => undefined; } });
  const rafQ = [];
  const sandbox = {
    window: { api, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), getSelection: () => '', innerWidth: 1200, innerHeight: 800 },
    document: dom.document,
    console,
    crypto: { randomUUID: () => nodeCrypto.randomUUID() },
    ResizeObserver: class { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    cancelAnimationFrame() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    marked: { parse: (s) => s, setOptions() {}, use() {} },
    DOMPurify: { sanitize: (s) => s },
    hljs: { highlight: () => ({ value: '' }), highlightElement() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { platform: 'win', clipboard: { writeText: async () => {} } },
    Image: class { constructor() { this.onload = null; this.onerror = null; } set src(v) { this._src = v; } get src() { return this._src || ''; } },
  };
  const root = path.join(__dirname, '..');
  for (const [name, f] of [
    ['SmoothPace', 'src/renderer/smooth-pace.js'], ['TextBits', 'src/renderer/text-bits.js'],
    ['RouteWire', 'src/renderer/route-wire.js'], ['CtxMenu', 'src/renderer/ctx-menu.js'],
    ['Feedback', 'src/renderer/feedback.js'], ['DeleteUndo', 'src/renderer/delete-undo.js'],
    ['SessionSearch', 'src/shared/session-search.js'], ['Sidebar', 'src/renderer/sidebar.js'],
    ['Composer', 'src/renderer/composer.js'], ['ToolConfirm', 'src/renderer/tool-confirm.js'],
    ['ScrollMap', 'src/renderer/scroll-map.js'], ['MsgSearch', 'src/renderer/msg-search.js'],
    ['SettingsCore', 'src/renderer/settings-core.js'], ['PrivacyUsage', 'src/renderer/privacy-usage.js'],
    ['ContextGuard', 'src/renderer/context-guard.js'], ['TableRepair', 'src/renderer/table-repair.js'],
  ]) sandbox[name] = require(path.join(root, f));
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  const pump = () => { const q = rafQ.splice(0); q.forEach((fn) => fn()); return q.length; };
  return { ctx, pump };
}

const run = (ctx, code) => vm.runInContext(code, ctx);

(async () => {
  /* ---------------- [1] autoResize：行数没变就不量 ---------------- */
  console.log('\n[1] autoResize：只在行数可能变时量高');
  {
    const dom = makeDom();
    const { ctx } = makeSandbox(dom);
    const input = dom.nodeById('input');
    input.value = '你好';
    input._scrollHeight = 38;
    run(ctx, 'autoResize(true)'); // 首次：必重量
    check('首次量高：写 height=38px', input.style.height === '38px', input.style.height);

    dom.log.length = 0;
    run(ctx, 'autoResize()'); // 值没变（程序化 input 事件）
    check('值没变 → 零几何读写', dom.log.length === 0, dom.log);

    input.value = '你好呀'; // 纯追加，装得下
    dom.log.length = 0;
    run(ctx, 'autoResize()');
    check('纯追加且装得下 → 只读一次 scrollHeight、零写', dom.log.join(',') === 'R:scrollHeight', dom.log);
    check('装得下时高度不动', input.style.height === '38px', input.style.height);

    input.value = '你好呀！'; // 纯追加，装不下（折行了）
    input._scrollHeight = 64;
    dom.log.length = 0;
    run(ctx, 'autoResize()');
    check('装不下 → 重量路写新高度 64px', input.style.height === '64px', input.style.height);
    check('重量路有写（auto → 量 → 写）', dom.log.filter((e) => e.startsWith('W:')).length >= 2, dom.log);

    input.value = '你好呀！继续打字不折行'; // 纯追加又装得下
    dom.log.length = 0;
    run(ctx, 'autoResize()');
    check('新高度上继续追加装得下 → 又不量了', dom.log.join(',') === 'R:scrollHeight', dom.log);

    input.value = '你好'; // 删字（非纯追加）：必须重量（快路不许放行「该缩不缩」）
    input._scrollHeight = 38;
    run(ctx, 'autoResize()');
    check('删字 → 重量路缩回 38px', input.style.height === '38px', input.style.height);

    input.value = '第一行\n第二行'; // 带换行的追加：行数必变，重量
    input._scrollHeight = 64;
    run(ctx, 'autoResize()');
    check('换行追加 → 重量路 64px', input.style.height === '64px', input.style.height);

    input.value = ''; // 空值复位 ''
    run(ctx, 'autoResize()');
    check('空值 → height 复位 \'\'（开合零位移口径）', input.style.height === '', input.style.height);

    // 封顶态：200px 钳死后的纯追加连 scrollHeight 都不问
    input.value = 'x'.repeat(500);
    input._scrollHeight = 400;
    run(ctx, 'autoResize(true)');
    check('超高内容钳到 200px', input.style.height === '200px', input.style.height);
    input.value += 'y';
    dom.log.length = 0;
    run(ctx, 'autoResize()');
    check('封顶态纯追加 → 零几何读写（高度恒 200 不可能变）', dom.log.length === 0, dom.log);

    // 缓存作废（resize/开合）后必重量
    input.value += 'z';
    run(ctx, 'invalidateInputFit()');
    dom.log.length = 0;
    run(ctx, 'autoResize()');
    check('缓存作废后 → 必重量', dom.log.some((e) => e.startsWith('W:')), dom.log);
  }

  /* ---------------- [2] syncComposerLine：同值不写 ---------------- */
  console.log('\n[2] syncComposerLine：状态没变就一个字节不碰 DOM');
  {
    const dom = makeDom();
    const { ctx } = makeSandbox(dom);
    const row = dom.nodeById('composer-row');
    const line = dom.nodeById('composer-line');
    const input = dom.nodeById('input');
    // #composer-warn 真 DOM 里初始 hidden（index.html）；桩按需建节点默认 false，这里补上真初值
    dom.nodeById('composer-warn').hidden = true;
    run(ctx, 'state.settings = { providers: [], activeProviderId: "", pricing: {} }; state.attachments = []');
    check('初始 composerOpen=false', run(ctx, 'composerOpen') === false, run(ctx, 'composerOpen'));
    run(ctx, 'syncComposerLine()'); // 收起态首拍
    check('收起态：row 藏 / line 亮', row.hidden === true && line.hidden === false,
      { row: row.hidden, line: line.hidden, streaming: run(ctx, '!!state.streaming') });
    dom.log.length = 0;
    const rowWrites = [];
    // hidden 是普通属性不是 style —— 用 defineProperty 记写
    for (const [n, tag] of [[row, 'row'], [line, 'line']]) {
      let h = n.hidden;
      Object.defineProperty(n, 'hidden', { get() { return h; }, set(v) { rowWrites.push(tag + '.hidden'); h = v; }, configurable: true });
    }
    run(ctx, 'syncComposerLine()'); // 状态没变
    check('第二次同状态 → style 零写', dom.log.length === 0, dom.log);
    check('第二次同状态 → hidden 零写', rowWrites.length === 0, rowWrites);

    input.value = '草稿';
    run(ctx, 'setComposerOpen(true)'); // 展开：状态真变
    check('展开 → row 亮 / line 藏', row.hidden === false && line.hidden === true);
    check('展开沿按草稿恢复高度', input.style.height === '38px', input.style.height);

    input._scrollHeight = 120;
    input.value = '草稿'.repeat(30);
    run(ctx, 'autoResize(true)');
    run(ctx, 'setComposerOpen(false)'); // 有草稿：收不动（2026-12 拍板「框里有内容就保持输入形态」）
    check('有草稿时收回被撑住 → row 仍亮 / line 仍藏', row.hidden === false && line.hidden === true);
    check('撑住时不复位 height（草稿还在框里显示）', input.style.height === '120px', input.style.height);
    input.value = ''; // 清空草稿才收得动
    run(ctx, 'setComposerOpen(false)');
    check('草稿清空后收回 → height 复位 \'\'', input.style.height === '' && row.hidden === true && line.hidden === false);
    dom.log.length = 0;
    run(ctx, 'syncComposerLine()');
    check('复位后再对账 → 零写（缓存已作废但状态没变）', dom.log.length === 0, dom.log);
  }

  /* ---------------- [3] fitMessagesPadding：一帧一次、同值不写 ---------------- */
  console.log('\n[3] fitMessagesPadding：读写合并进 rAF，一帧至多一次');
  {
    const dom = makeDom();
    const { ctx, pump } = makeSandbox(dom);
    // bind() 真跑才会挂 fitMessagesPadding；分段控件自检需要真按钮（照 test-ui-surfaces prepSegs）
    for (const [id, values, attr] of [['theme-seg', ['light', 'dark', 'system'], 'themeOpt'], ['startup-seg', ['new', 'last'], 'startupOpt'], ['autoroute-seg', ['quality', 'balanced', 'cost'], 'opt']]) {
      const seg = dom.nodeById(id);
      for (const v of values) { const b = dom.makeNode('span'); b.className = 'seg-btn'; b.dataset[attr] = v; seg.appendChild(b); }
    }
    let boundOk = true;
    try { run(ctx, 'bind()'); } catch (e) { boundOk = false; console.log('      bind() 抛了：' + e.message); }
    check('bind() 跑完没抛', boundOk);
    const messages = dom.nodeById('messages');
    const composer = dom.nodeById('composer');
    check('boot 首帧同步垫好避让（51+8）', messages.style.paddingBottom === '59px', messages.style.paddingBottom);

    composer.offsetHeight = 120; // 输入区长高了
    dom.log.length = 0;
    run(ctx, 'fitMessagesPadding(); fitMessagesPadding(); fitMessagesPadding()');
    check('三次触发当拍零读写（全合并进 rAF）', dom.log.length === 0, dom.log);
    pump();
    check('一帧落地：新避让 128px', messages.style.paddingBottom === '128px', messages.style.paddingBottom);

    // 真挂读探针：offsetHeight 是普通属性，defineProperty 记账
    let oh = composer.offsetHeight;
    let ohReads = 0;
    Object.defineProperty(composer, 'offsetHeight', { get() { ohReads++; return oh; }, set(v) { oh = v; }, configurable: true });
    oh = 200;
    dom.log.length = 0;
    run(ctx, 'fitMessagesPadding(); fitMessagesPadding()');
    pump();
    check('两次触发一帧只读一次几何', ohReads === 1, ohReads);
    check('避让落到 208px', messages.style.paddingBottom === '208px', messages.style.paddingBottom);

    dom.log.length = 0;
    run(ctx, 'fitMessagesPadding()');
    pump();
    check('值没变 → 不写 paddingBottom（不标脏布局）', dom.log.filter((e) => e === 'W:paddingBottom').length === 0, dom.log);
  }

  console.log('\nTYPING-PATH-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})();