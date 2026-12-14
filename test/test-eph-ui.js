// test-eph-ui.js — 临时会话标记（清单第 20 条「临时对话界面区分」）的纯函数单测（纯 node）
//
// 为什么这三个函数值得单测：它们决定的是「界面说这条对话是临时的，它到底是不是」。
// 这一批修的缺陷正是这一层：
//   · 侧栏那个 .eph-badge 在**新建对话时被自己藏起来**（body.rail-only 收起面板）→ 用户在主区看不到提示；
//   · 「已有草稿时点 🕶」什么都不发生 → 用户以为进了临时会话，其实还在普通草稿里；
//   · 判定分叉（isEphemeralContext 与标记各写一遍 `s.ephemeral`）会让两者说不同的话。
// 断言分三层：判定本身 / 文案 /「判定与显示用的是同一个函数」（防分叉）。
// 真接线（标记真出现、切走真消失）由 e2e 的 ephNote* 六键覆盖。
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
    console.error(line); // 红行同时写 stderr（陷阱 19）
  }
}

// app.js 是经典 script：vm + 宽松 DOM 桩加载后直调它顶层的函数（与 test-attach / test-feedback 同一套）
function makeSandbox() {
  function anyEl() {
    const fn = function () { return anyEl(); };
    return new Proxy(fn, {
      get(t, p) {
        if (p === 'style') return {};
        if (p === 'classList') return { add() {}, remove() {}, toggle() {}, contains() { return false; } };
        if (p === 'dataset') return {};
        if (p === 'children' || p === 'childNodes') return [];
        if (p === 'querySelectorAll') return () => [];
        if (p === 'hidden') return true;
        if (p === 'value' || p === 'textContent' || p === 'innerHTML') return '';
        if (p === Symbol.toPrimitive) return () => '';
        return anyEl();
      },
      set() { return true; },
      apply() { return anyEl(); },
    });
  }
  const documentStub = new Proxy({}, {
    get(t, p) {
      if (p === 'querySelector') return () => anyEl();
      if (p === 'querySelectorAll') return () => [];
      if (p === 'createElement') return () => anyEl();
      if (p === 'hasFocus') return () => false;
      if (p === 'body') return anyEl();
      if (p === 'addEventListener') return () => {};
      return anyEl();
    },
  });
  const neverResolve = new Promise(() => {});
  const api = new Proxy({}, { get: (t, prop) => (...a) => (prop === 'getState' ? neverResolve : undefined) });
  const sandbox = {
    window: new Proxy({ api }, { get: (t, p) => (p === 'api' ? api : t[p]) }),
    document: documentStub,
    console,
    crypto: { randomUUID: () => nodeCrypto.randomUUID() },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    setTimeout, clearTimeout, setInterval, clearInterval,
    marked: { parse: (s) => s, setOptions() {}, use() {} },
    DOMPurify: { sanitize: (s) => s },
    hljs: { highlight: () => ({ value: '' }), highlightElement() {} },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { platform: 'win' },
  };
  sandbox.ContextGuard = require(path.join(__dirname, '..', 'src', 'renderer', 'context-guard.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.SmoothPace = require(path.join(__dirname, '..', 'src', 'renderer', 'smooth-pace.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.TextBits = require(path.join(__dirname, '..', 'src', 'renderer', 'text-bits.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.RouteWire = require(path.join(__dirname, '..', 'src', 'renderer', 'route-wire.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.CtxMenu = require(path.join(__dirname, '..', 'src', 'renderer', 'ctx-menu.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.Feedback = require(path.join(__dirname, '..', 'src', 'renderer', 'feedback.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.DeleteUndo = require(path.join(__dirname, '..', 'src', 'renderer', 'delete-undo.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.SessionSearch = require(path.join(__dirname, '..', 'src', 'shared', 'session-search.js')); // sidebar 本地搜索判定真源（index.html 同序，2026-11-30 搜索下沉）
sandbox.Sidebar = require(path.join(__dirname, '..', 'src', 'renderer', 'sidebar.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.Composer = require(path.join(__dirname, '..', 'src', 'renderer', 'composer.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.ToolConfirm = require(path.join(__dirname, '..', 'src', 'renderer', 'tool-confirm.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.ScrollMap = require(path.join(__dirname, '..', 'src', 'renderer', 'scroll-map.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.MsgSearch = require(path.join(__dirname, '..', 'src', 'renderer', 'msg-search.js')); // app.js 的前置 <script>（index.html 同序，2026-12 会话内检索）
  sandbox.SettingsCore = require(path.join(__dirname, '..', 'src', 'renderer', 'settings-core.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.PrivacyUsage = require(path.join(__dirname, '..', 'src', 'renderer', 'privacy-usage.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.globalThis = sandbox;
  const c = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'), c, { filename: 'app.js' });
  return c;
}

const ctx = makeSandbox();
// ⚠ state / activeSession 是顶层的 const / 函数：函数声明会成为沙箱全局（ctx.activeSession 拿得到），
//    而 const 不会 —— 于是「输入框现在归谁」这种要看 state.draft 的断言必须在沙箱里跑。
const inCtx = (code) => vm.runInContext(code, ctx);
const setDraft = (js) => inCtx('state.draft = ' + js + ';');
const setSessions = (js) => inCtx('state.sessions = ' + js + ';');
const setActive = (id) => inCtx('state.activeId = ' + JSON.stringify(id) + ';');

console.log('\n[组 1] isEphemeralSession：这算不算临时会话');
{
  check('null / undefined → false（不抛）', ctx.isEphemeralSession(null) === false && ctx.isEphemeralSession(undefined) === false);
  check('{} / {title} → false', ctx.isEphemeralSession({}) === false && ctx.isEphemeralSession({ title: '甲' }) === false);
  check('{ephemeral:false} → false', ctx.isEphemeralSession({ ephemeral: false }) === false);
  check('{ephemeral:true} → true', ctx.isEphemeralSession({ ephemeral: true }) === true);
  check('{ephemeral:1} / {ephemeral:"yes"} → **true**（宽松，且松的方向是安全的那一侧）',
    ctx.isEphemeralSession({ ephemeral: 1 }) === true && ctx.isEphemeralSession({ ephemeral: 'yes' }) === true);
}

console.log('\n[组 2] ephMarkerFor：标记该不该出现、说什么');
{
  const off = ctx.ephMarkerFor({ id: 'a', title: '普通', messages: [] });
  check('普通会话 → show=false，且 text 是**空串**（不是 undefined —— 调用方直接把它写进 textContent）',
    off.show === false && off.text === '', off);
  const on = ctx.ephMarkerFor({ id: 'b', title: '临时', messages: [], ephemeral: true });
  check('临时会话 → show=true', on.show === true, on);
  check('文案同时说清两件事：「不写入磁盘」与「退出即弃」（只说「临时」用户不知道后果）',
    /不写入磁盘/.test(on.text) && /退出即弃/.test(on.text), on.text);
  check('文案带 🕶 —— 与 rail 上那颗新建钮同一个记号（用户是点它进来的）', on.text.includes('🕶'), on.text);
  check('缺会话 → show=false（不抛）', ctx.ephMarkerFor(null).show === false && ctx.ephMarkerFor(undefined).show === false);
  const src = { ephemeral: true };
  ctx.ephMarkerFor(src);
  check('不修改入参（纯函数）', Object.keys(src).length === 1, Object.keys(src));
}

console.log('\n[组 3] 与 isEphemeralContext 同一个判定（防规则分叉 —— 陷阱 60 的形状）');
{
  // 场景：草稿是临时的（点 🕶 新建，还没发出第一条消息）—— 这正是「侧栏条目存在但面板被收起」的时刻
  setSessions('[]');
  setActive(null);
  setDraft('{ id: "d1", title: "新对话", createdAt: 1, updatedAt: 1, messages: [], ephemeral: true }');
  check('草稿态（临时）→ isEphemeralContext() 为 true（此前那条路只能靠侧栏徽标，而面板是收起的）',
    inCtx('isEphemeralContext()') === true);
  check('同一状态下，标记与判定给出**一致**的答案',
    ctx.ephMarkerFor(inCtx('activeSession()')).show === inCtx('isEphemeralContext()'));

  // 场景：草稿是普通的
  setDraft('{ id: "d2", title: "新对话", createdAt: 1, updatedAt: 1, messages: [] }');
  check('草稿态（普通）→ 判定 false、标记不显示',
    inCtx('isEphemeralContext()') === false && ctx.ephMarkerFor(inCtx('activeSession()')).show === false);

  // 场景：没有草稿，当前会话是临时的
  setDraft('null');
  setSessions('[ { id: "s1", title: "临时的", messages: [], ephemeral: true }, { id: "s2", title: "普通的", messages: [] } ]');
  setActive('s1');
  check('无草稿 + 当前会话临时 → true / 显示', inCtx('isEphemeralContext()') === true && ctx.ephMarkerFor(inCtx('activeSession()')).show === true);
  setActive('s2');
  check('切到普通会话 → false / 不显示（标记必须跟着视图走，不能留在屏上）',
    inCtx('isEphemeralContext()') === false && ctx.ephMarkerFor(inCtx('activeSession()')).show === false);

  // 场景：有草稿时草稿优先（与 send() 选 sess 同序）—— 判定的是「输入框现在归谁」
  setDraft('{ id: "d3", title: "新对话", messages: [], ephemeral: true }');
  setActive('s2');
  check('有草稿时看草稿（临时），而不是看那条普通的当前会话',
    inCtx('isEphemeralContext()') === true && ctx.ephMarkerFor(inCtx('activeSession()')).show === true);
}

console.log('\nEPH-UI-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
