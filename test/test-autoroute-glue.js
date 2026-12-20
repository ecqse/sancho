// test/test-autoroute-glue.js — 发送链路「胶水层」单测（纯 node：node test/test-autoroute-glue.js）
//
// 历史：本文件原名「⚡ 自动选型的胶水层单测」。2026-12 ⚡ 整块退役（用户拍板「没一次用过」→
// 换成会话模式选择器 聊天/工作目录/文档目录），decideRoute / decideRouteForAssistant /
// routeCandidates / routeOpts / autoRoutePolicy / pricingPrefOrder / state.lastRoute 全部从 app.js 删除。
// 随它们退役的组（任务文本切法 / 取证传送带 / 候选池过滤 / 偏好序 / 视觉声明→候选）一并删除 ——
// 判定层本身的测试仍在 test-router.js（router.js 保留给离线标定工具），候选池摆法改由
// tools/route-audit.js 自备（auditCandidates，test-route-audit-tool 钉它）。
//
// 留下的三组钉的是**没退役的接缝**：
//   · sessionOfMessage：从一条既有消息反查会话（含未落盘的草稿 / 查不到 → null）——重试/续写仍靠它；
//   · 按 pk 记接口：beginStream 锁接口 → finalizeStream 盖章 → 查注解（成本统计的传送带）；
//   · 会话模式（新）：聊天 = 请求不带 tools 字段；work/docs = 带工具；模式随 chat:start 下发。
// 被测代码在 src/renderer/app.js（经典 script + vm 沙箱，手法同 test-context-guard.js）。
//
// 失败行同时写 stderr（陷阱 19：退出码非 0 的运行器只回显 stderr）。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const nodeCrypto = require('crypto');
const R = require(path.join(__dirname, '..', 'src', 'shared', 'router.js'));
const P = require(path.join(__dirname, '..', 'src', 'shared', 'pricing.js'));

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

/* ---------------- 沙箱：app.js + DOM 桩 + 真路由器 ---------------- */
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
  // api：boot() 必须挂起（getState 永不 resolve，否则 app.js 会自己把 state 填满），
  // 但 beginStream 的 chatStart 要能被抓到——会话模式那组验的就是「模式有没有随请求下发」。
  const neverResolve = new Promise(() => {});
  const sent = [];
  const api = new Proxy({ chatStart: (params) => sent.push(params) }, {
    get: (t, prop) => (prop === 'getState' ? () => neverResolve : (prop in t ? t[prop] : () => undefined)),
  });
  const sandbox = {
    __sent: sent,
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
    __R: R, // 真路由器：视觉声明解析等仍走它（产品侧消费方已退役，shared 真源还在）
    __P: P, // 真价目表键规则：查注解/记接口的那条链路要真实现（否则测的是桩）
    ContextGuard: require(path.join(__dirname, '..', 'src', 'renderer', 'context-guard.js')), // app.js 的前置 <script>
  };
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
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  vm.runInContext('window.SanchoRouter = __R;', ctx); // 渲染层就是这么拿到它的（index.html 的 <script>）
  vm.runInContext('window.SanchoPricing = __P;', ctx); // 同上：index.html 里 pricing.js 在 app.js 之前
  return ctx;
}

const ctx = makeSandbox();
const run = (code) => vm.runInContext(code, ctx);
const call = (fn, ...args) => ctx[fn](...args);

// 默认：活跃 provider 手选 mock-model-pro（⚡ 已退役，autoRoute 设置不再有任何消费方）
const BASE_SETTINGS = {
  activeProviderId: 'p1',
  providers: [{ id: 'p1', model: 'mock-model-pro' }],
  contextWindow: null,
  systemPrompt: '',
};
function setup(settingsPatch, sessions) {
  run('state.settings = ' + JSON.stringify(Object.assign({}, BASE_SETTINGS, settingsPatch || {})) + ';');
  run('state.providerModels = { p1: ["mock-model", "mock-model-pro", "gpt-4o"] };');
  run('state.draft = null; state.activeId = "s1";');
  run('state.sessions = ' + JSON.stringify(sessions || []) + ';');
}
const MSGS = [
  { id: 'u1', role: 'user', content: '你好' },
  { id: 'a1', role: 'assistant', content: '在的' },
  { id: 'u2', role: 'user', content: '帮我看下这个报错：TypeError: x is undefined' },
  { id: 'a2', role: 'assistant', content: '' },
];
const SESS = [{ id: 's1', messages: MSGS }];

/* ---------------- [1] sessionOfMessage ---------------- */
console.log('\n[组 1] sessionOfMessage（从一条消息反查会话）');
setup({}, SESS);
check('已落盘会话里的消息能查到', call('sessionOfMessage', 'a2') && call('sessionOfMessage', 'a2').id === 's1');
check('查不到 → null（不抛、不返回 undefined）', call('sessionOfMessage', '不存在') === null);
run('state.draft = { id: "d1", messages: [{ id: "du1", role: "user", content: "x" }] };');
check('未落盘的草稿里的消息也能查到（重试发生在草稿里也要能跑）', call('sessionOfMessage', 'du1') && call('sessionOfMessage', 'du1').id === 'd1');
run('state.draft = null;');

/* ---------------- [7] 按 pk 记接口：请求带 providerId + 消息盖章 + 查注解 ---------------- */
// 模型 id 只在一个 Provider 内唯一（阿里线与 DeepSeek 线都叫 deepseek-chat，单价不同），
// 所以成本要按「哪个接口的哪个模型」算。这里钉传送带：beginStream 锁接口 → finalizeStream 盖章 → 查注解。
console.log('\n[组 7] 接口盖章（记账按 pk）');
setup({}, SESS);
run('state.settings.pricing = { "p1::mock-model": { input: 1, output: 1, note: "P1 注解" }, "mock-model": { input: 2, output: 2, note: "裸键注解" } };');
check('查注解：pk 命中（同名模型分接口的语言/说明各自独立）', call('modelNote', 'mock-model') === 'P1 注解', call('modelNote', 'mock-model'));
check('查注解：没有 pk 时回落裸键（老价目表照样能用）', call('modelNote', 'mock-model', 'other-pid') === '裸键注解', call('modelNote', 'mock-model', 'other-pid'));
check('查注解：价目表里没有 → 空串（不炸）', call('modelNote', '没有这个模型') === '', call('modelNote', '没有这个模型'));
// 脚本没加载（旧 index.html / 热加载途中）：退化成裸键查表，不当场抛 —— 菜单渲染挂在开菜单的路径上，
// 抛异常 = 点「选择模型」没反应
run('window.__savedP7 = window.SanchoPricing; window.SanchoPricing = undefined;');
check('pricing.js 没加载 → 退化成裸键查表（不抛、不空手）', call('modelNote', 'mock-model') === '裸键注解', call('modelNote', 'mock-model'));
run('window.SanchoPricing = window.__savedP7; window.__savedP7 = null;');

ctx.__sent.length = 0;
call('beginStream', SESS[0], 'a2', undefined, null);
const sent7 = ctx.__sent[ctx.__sent.length - 1];
check('chat:start 带着本轮的 providerId（主进程按它取凭证）', !!(sent7 && sent7.providerId === 'p1'), sent7 && sent7.providerId);
check('发起时把接口锁进流（reqProviderId），收尾盖章用它', run('state.streaming && state.streaming.reqProviderId') === 'p1', run('state.streaming && state.streaming.reqProviderId'));
// 盖章落在消息上：finalizeStream 是唯一的收尾入口，成本统计读的正是 msg.providerId
run('finalizeStream({ requestId: state.streaming.requestId, aborted: true }, false);');
const stamped = run('state.sessions[0].messages.find((m) => m.id === "a2")');
check('收尾把接口盖到消息上（msg.providerId）', !!(stamped && stamped.providerId === 'p1'), stamped && stamped.providerId);
// ⚡ 退役（2026-12）：收尾不再写 msg.route（老消息已有的照旧渲染，新消息不产生）
check('收尾不再写 msg.route（⚡ 留痕已退役）', !('route' in stamped), stamped && stamped.route);

/* ---------------- [11] 会话模式（2026-12 顶替 ⚡）：聊天不带工具，模式随请求下发 ---------------- */
// 用户痛点：「默认会去找工作目录，很多活跟工作目录没关系」。新默认 = 聊天：请求根本不带
// tools 字段（模型物理上没有工具可调）。这一组钉三件事：
//   ① sessionMode 的归一化（缺字段/陌生值 = chat，不许把脏值当模式用）；
//   ② beginStream 的 tools/tool_choice 判据与 chat:start 的 sessionMode 是**同一个值**；
//   ③ 固定开销（预算那把尺）跟着模式走：聊天不算工具 schema，干活才算。
console.log('\n[组 11] 会话模式（聊天默认 / work / docs）');
setup({}, SESS);
check('缺 mode 字段 = chat（新默认，用户拍板）', call('sessionMode', SESS[0]) === 'chat');
check('陌生值 = chat（脏数据不当模式用）', call('sessionMode', { mode: '乱写的' }) === 'chat');
check('null/undefined 会话不炸', call('sessionMode', null) === 'chat' && call('sessionMode', undefined) === 'chat');
check('work / docs 原样认', call('sessionMode', { mode: 'work' }) === 'work' && call('sessionMode', { mode: 'docs' }) === 'docs');

// 聊天（默认）：tools / tool_choice 都不带，sessionMode='chat' 随请求下发
ctx.__sent.length = 0;
call('beginStream', SESS[0], 'a2', undefined, null);
const sentChat = ctx.__sent[ctx.__sent.length - 1];
check('聊天模式：chat:start 带 sessionMode=chat', !!(sentChat && sentChat.sessionMode === 'chat'), sentChat && sentChat.sessionMode);
check('聊天模式：不带 tools 字段（模型没有工具可调）', !!sentChat && sentChat.tools === undefined, sentChat && typeof sentChat.tools);
check('聊天模式：不带 tool_choice', !!sentChat && sentChat.tool_choice === undefined, sentChat && sentChat.tool_choice);
check('聊天模式：模型 = 手选那个（⚡ 不再替人换）', !!sentChat && sentChat.model === 'mock-model-pro', sentChat && sentChat.model);
run('finalizeStream({ requestId: state.streaming.requestId, aborted: true }, false);');

// work：带工具，sessionMode='work'
const workSess = [{ id: 's1', mode: 'work', messages: MSGS }];
setup({}, workSess);
ctx.__sent.length = 0;
call('beginStream', workSess[0], 'a2', undefined, null);
const sentWork = ctx.__sent[ctx.__sent.length - 1];
check('work 模式：chat:start 带 sessionMode=work', !!(sentWork && sentWork.sessionMode === 'work'), sentWork && sentWork.sessionMode);
check('work 模式：带 tools（非空数组）', !!sentWork && Array.isArray(sentWork.tools) && sentWork.tools.length > 0, sentWork && sentWork.tools && sentWork.tools.length);
check('work 模式：tool_choice=auto', !!sentWork && sentWork.tool_choice === 'auto', sentWork && sentWork.tool_choice);
run('finalizeStream({ requestId: state.streaming.requestId, aborted: true }, false);');

// docs：带工具（根收窄在主进程 tools.js 做，test-tools 钉那一半），sessionMode='docs'
const docsSess = [{ id: 's1', mode: 'docs', messages: MSGS }];
setup({}, docsSess);
ctx.__sent.length = 0;
call('beginStream', docsSess[0], 'a2', undefined, null);
const sentDocs = ctx.__sent[ctx.__sent.length - 1];
check('docs 模式：chat:start 带 sessionMode=docs（主进程据此收窄根）', !!(sentDocs && sentDocs.sessionMode === 'docs'), sentDocs && sentDocs.sessionMode);
check('docs 模式：带 tools', !!sentDocs && Array.isArray(sentDocs.tools) && sentDocs.tools.length > 0, sentDocs && sentDocs.tools && sentDocs.tools.length);
run('finalizeStream({ requestId: state.streaming.requestId, aborted: true }, false);');

// 固定开销跟着模式走（预算与请求同一把尺）：work 比 chat 多出的正是工具 schema 那笔
setup({}, SESS); // 聊天
const fixedChat = call('fixedOverheadTokens');
setup({}, workSess);
const fixedWork = call('fixedOverheadTokens');
const toolsCost = call('estimateTextTokens', JSON.stringify(run('TOOLS')));
check('聊天不算工具 schema、干活才算（差值 = schema 那笔）', Math.abs((fixedWork - fixedChat) - toolsCost) <= 2, { fixedChat, fixedWork, toolsCost });

console.log('\nAUTOROUTE-GLUE pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;