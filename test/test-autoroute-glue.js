// test/test-autoroute-glue.js — ⚡ 自动选型的「胶水层」单测（纯 node：node test/test-autoroute-glue.js）
//
// 为什么单独一个文件：test-router.js 管「怎么判」，e2e 管「整条链路通不通」，两者之间还有一层接缝——
// **哪些发送路径会带上选型结果**。接缝断了（漏传 opts.model、从一条消息反查不到会话、拿错任务文本）时，
// router 的单测照样全绿、界面照样能发，只是模型悄悄退回用户手选那个 —— 正是本文件要钉住的东西：
//   · sessionOfMessage：从一条既有消息反查会话（含未落盘的草稿 / 查不到 → null）
//   · decideRouteForAssistant：任务文本取「前一条用户消息」、历史**不含**本轮、⚡ 关 → decision 为空、
//     首条消息或前一条不是 user → null、带图 → vision、命中自定义规则 → rule
//   · 取证记录（方案 A）：决策 → routeOpts → beginStream → chat:start 的 routeDebug。
//     ⚡ 关着也要留一份「为什么没换」，且记下来的入参必须能离线回放（replay == 决策）。
// 返回契约：decideRoute / decideRouteForAssistant 返回 { decision, debug }——
//   decision 为 null = 「不动，用手选模型」；debug 是 router.routeRecord 产出的取证快照；
//   路由器没加载时整个返回 null（连取证都无从谈起）。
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
  // 但 beginStream 的 chatStart 要能被抓到——第 5 组验的就是「取证有没有随请求下发」。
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
    __R: R, // 真路由器：本测试要的是「胶水 + 真判定」的合体
    __P: P, // 真气目表键规则：查注解/记接口的那条链路也要真实现（否则测的是桩）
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

// 默认：⚡ 开、活跃 provider 手选 mock-model-pro、候选三个模型（含一个视觉强模型）
const BASE_SETTINGS = {
  activeProviderId: 'p1',
  providers: [{ id: 'p1', model: 'mock-model-pro' }],
  autoRoute: { enabled: true, optimize: 'balanced', rules: [] },
  contextWindow: null,
  systemPrompt: '',
};
function setup(settingsPatch, sessions) {
  run('state.settings = ' + JSON.stringify(Object.assign({}, BASE_SETTINGS, settingsPatch || {})) + ';');
  run('state.providerModels = { p1: ["mock-model", "mock-model-pro", "gpt-4o"] };');
  run('state.lastRoute = null; state.lastDecision = null; state.draft = null; state.activeId = "s1";');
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

/* ---------------- [2] decideRouteForAssistant：任务文本与历史切法 ---------------- */
console.log('\n[组 2] decideRouteForAssistant（任务文本 / 历史）');
setup({}, SESS);
const p2 = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2');
const r2 = p2 && p2.decision; // 新契约：{ decision, debug }；下面断言的含义不变
check('用前一条 user 当任务文本（debug）→ 选出 debug 能力达标的模型', r2 && r2.ok === true && r2.task === 'debug', r2);
check('debug 任务真的把三个候选排过序（能力门槛内只有 gpt-4o 达标）', r2 && r2.model === 'gpt-4o', r2 && r2.model);
check('候选清单带能力/成本（UI 悬停要用）', r2 && r2.candidates.length === 3 && typeof r2.candidates[0].capability === 'number', r2 && r2.candidates);
check('同一次决策带出取证记录，且任务文本就是本轮那条', !!(p2 && p2.debug && p2.debug.inputs.text === MSGS[2].content), p2 && p2.debug && p2.debug.inputs.text);
// 白盒钉住切法：history 必须是「本轮 user 之前」的部分（长度 = idx-1），否则本轮会被算两遍
run('window.__est = null; const __origEst = routeEstTokens; routeEstTokens = function(h, c){ window.__est = { n: h.length, lastRole: h.length ? h[h.length-1].role : null, cur: c }; return __origEst(h, c); };');
call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2');
const est = run('window.__est');
check('history = 本轮 user 之前的消息（不含本轮，长度 2）', !!est && est.n === 2, est);
check('history 末条是「上一条助手回复」而不是本轮提问', !!est && est.lastRole === 'assistant', est);
check('本轮内容按原样当任务文本传进去', !!est && est.cur === MSGS[2].content, est && est.cur);
run('routeEstTokens = __origEst;');

/* ---------------- [2b] 续写（继续生成）：已写出的那半截必须进估算 ---------------- */
// 为什么单独一组：续写走的还是 decideRouteForAssistant，但多带一个第三参 prefix = **已经写在屏上的那半截**。
// 不传它，估算就少算「这一屏」，可能选到一个装不下它的模型 —— 而这件事在本文件其余各组、router 单测、
// 界面行为里**全都看不见**（它们走的都是「无 prefix」那条路）。
// 老账：HANDOFF 的选型标定节写着「仍欠 ① 续写那半截不在估算里（拿不到 prefix）」——批次 27 复核，
// 那条已经过时（代码早接上了），本节就是那条老账的判据。
console.log('\n[组 2b] 续写：prefix 进估算（且接在本轮之后，不混进历史）');
setup({}, SESS);
const PFX = '已经写出来的这一屏。'.repeat(30);
run('window.__rm = null; const __origRm = routeMessagesFor; routeMessagesFor = function(h, c, prefix){ window.__rm = { n: h.length, cur: c, prefix }; return __origRm(h, c, prefix); };');
const pCont = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2', PFX);
run('routeMessagesFor = __origRm;');
const rm = run('window.__rm');
check('prefix 原样传进「组请求体」那条路径（没被丢掉）', !!rm && rm.prefix === PFX, rm && String(rm.prefix).slice(0, 16));
check('带 prefix 也不改历史切法（history 仍不含本轮，长度 2）', !!rm && rm.n === 2, rm);
// 估算真的变大 —— 而且多出来的量级对得上「这半截自己的估算」，不是顺手加个常数
const estNo = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2', '').debug.inputs.estTokens;
const estYes = pCont.debug.inputs.estTokens;
const pfxOwn = call('estimateCtxTokens', [{ role: 'assistant', content: PFX }]);
check('带 prefix 的估算 > 不带的（那一屏真的算进去了）', estYes > estNo, { estNo, estYes });
// 估算器 = ceil((固定开销 + Σ每条) × 校准系数) ⇒「多出来的量」= 这半截自己的估算**减去固定开销**
// （固定开销 = 系统提示 + 工具 schema，`estimateCtxTokens([])` 就读到它，实测 ≈680）。
// 第一版我直接拿 pfxOwn 当期望值，差了一整个固定开销，这条当场红 —— 判据非空，这里按实测改正。
const overhead = call('estimateCtxTokens', []);
check('多出来的量 ≈ 这半截自己的估算 − 固定开销（同一个估算器，不是另加一个数）',
  Math.abs((estYes - estNo) - (pfxOwn - overhead)) <= Math.max(4, pfxOwn * 0.05),
  { delta: estYes - estNo, pfxOwn, overhead, expect: pfxOwn - overhead });
const fullNo = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2', '').debug.inputs.estTokensFull;
check('full 估算（estTokensFull，只记账不判定）同样吃 prefix', pCont.debug.inputs.estTokensFull > fullNo,
  { fullNo, fullYes: pCont.debug.inputs.estTokensFull });
// 调用点也是接缝的一部分：沙箱里真跑 continueGeneration 会连带起 stream 循环（代价太大），
// 所以这里只钉**那一行的形状** —— app.js 里带第三参的调用有且只有续写这一处，改坏了立刻红。
// 诚实边界：这是形状判据，不是行为判据；续写整条链路的行为由 e2e 的 autoRouteContinue* 键端到端看着。
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
// 只认**调用点**：把函数定义那一行（`function decideRouteForAssistant(sess, aiMsgId, prefix) {`）排除掉 ——
// 第一版没排除，它自己也匹配上「带第三参」，于是这条红在一个假阳性上。
const reCont = /decideRouteForAssistant\([^)]*\)/g;
const seenCont = [];
let mCont;
while ((mCont = reCont.exec(appSrc))) {
  const isDef = /function\s+$/.test(appSrc.slice(Math.max(0, mCont.index - 12), mCont.index));
  if (!isDef) seenCont.push({ call: mCont[0], args: mCont[0].split(",").length });
}
const contCalls = seenCont.filter((x) => x.args >= 3).map((x) => x.call);
check('app.js 里给 decideRouteForAssistant 传第三参的调用点有且只有一个（就是续写）',
  contCalls.length === 1 && /msg\.content/.test(contCalls[0]), contCalls);
/* ---------------- [3] 空/异常输入：一律 null = 不动 ---------------- */
console.log('\n[组 3] 边界：拿不到任务就返回 null（保持手选模型，绝不瞎换）');
setup({}, SESS);
check('会话首条消息（前面没有 user）→ null', call('decideRouteForAssistant', call('sessionOfMessage', 'u1'), 'u1') === null);
setup({}, [{ id: 's1', messages: [{ id: 'u1', role: 'user', content: 'x' }, { id: 'a1', role: 'assistant', content: '' }, { id: 'a2', role: 'assistant', content: '' }] }]);
check('前一条不是 user（连着两条助手）→ null', call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2') === null);
check('消息 id 不存在 → null', call('decideRouteForAssistant', { messages: [] }, '没有这条') === null);
setup({ autoRoute: { enabled: false } }, SESS);
const pOff = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2');
check('⚡ 关：一条都不换（decision 为空 → 调用方回退手选模型）', !!pOff && pOff.decision === null, pOff && pOff.decision);
check('⚡ 关也要留证：写明「自动路由已关闭」（否则日志里查无此事）',
  !!(pOff && pOff.debug && pOff.debug.decision && pOff.debug.decision.ok === false && /已关闭/.test(pOff.debug.decision.reason)),
  pOff && pOff.debug && pOff.debug.decision && pOff.debug.decision.reason);
setup({}, SESS);
run('const __savedR = window.SanchoRouter; window.SanchoRouter = undefined;');
check('路由器没加载（index.html 少个 script）→ null，不抛', call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2') === null);
run('window.SanchoRouter = __savedR;');

/* ---------------- [4] 与判定层的合体：带图 / 自定义规则 ---------------- */
console.log('\n[组 4] 与真判定合体（带图 → vision；规则 → rule）');
const IMG_MSGS = [
  { id: 'u1', role: 'user', content: [{ type: 'text', text: '这是什么' }, { type: 'image_url', blobRef: { hash: 'a'.repeat(64), ext: 'png' } }] },
  { id: 'a1', role: 'assistant', content: '' },
];
setup({}, [{ id: 's1', messages: IMG_MSGS }]);
const pImg = call('decideRouteForAssistant', call('sessionOfMessage', 'a1'), 'a1');
const rImg = pImg && pImg.decision;
check('结构化 part 里的图被认出来 → vision 任务', rImg && rImg.ok === true && rImg.task === 'vision', rImg && rImg.task);
check('vision 任务只选视觉能力达标的候选（mock-model* 0.40 出局 → gpt-4o）', rImg && rImg.model === 'gpt-4o', rImg && rImg.model);
setup({ autoRoute: { enabled: true, optimize: 'balanced', rules: [{ match: '报错', model: 'mock-model' }] } }, SESS);
const pRule = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2');
const rRule = pRule && pRule.decision;
check('规则命中 → source=rule 且用规则指定的模型（本会话第二次决定也照旧）', rRule && rRule.source === 'rule' && rRule.model === 'mock-model', rRule && (rRule.source + '/' + rRule.model));
// 规则文本 → 结构化 → 规则生效：设置窗里敲的那行字真的能改变路由结果
setup({ autoRoute: { enabled: true, optimize: 'balanced', rules: R.parseRuleText('^翻译 = mock-model') } }, SESS);
run("state.sessions[0].messages[2].content = '翻译成英文：今天天气不错';");
const pTxt = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2');
const rTxt = pTxt && pTxt.decision;
check('设置窗那行「正则 = 模型」真的改变了这次选型', rTxt && rTxt.source === 'rule' && rTxt.model === 'mock-model', rTxt && (rTxt.source + '/' + rTxt.model));

/* ---------------- [5] 取证随 chat:start 下发（方案 A 的接缝） ---------------- */
// test-router.js 管「记录够不够回放」，这里管**传送带**：决策 → routeOpts → beginStream → chat:start。
// 传送带断一环（忘记 routeOpts、beginStream 没往 payload 里塞 routeDebug），单测照样全绿、
// 界面照样能发，只是日志里永远查不到「为什么选它」——正是本组要钉住的东西。
console.log('\n[组 5] 取证记录：决策 → beginStream → chat:start 的 routeDebug');
setup({}, SESS);
ctx.__sent.length = 0;
const p5 = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2');
check('决策里带着取证记录', !!(p5 && p5.debug && p5.debug.inputs.candidates.length === 3), p5 && !!p5.debug);
call('beginStream', SESS[0], 'a2', undefined, call('routeOpts', p5));
const sent5 = ctx.__sent[ctx.__sent.length - 1];
check('chat:start 真收到了 routeDebug', !!(sent5 && sent5.routeDebug && sent5.routeDebug.decision.model === sent5.model),
  sent5 && { model: sent5.model, rec: sent5.routeDebug && sent5.routeDebug.decision.model });
check('下发的模型 = 决策选的模型（不是手选的 mock-model-pro）', !!sent5 && sent5.model === 'gpt-4o', sent5 && sent5.model);
check('取证入参齐全（候选 + 策略 + 上下文估算 + 上一轮）',
  !!sent5 && sent5.routeDebug.inputs.candidates.length === 3 && !!sent5.routeDebug.inputs.policy &&
  'last' in sent5.routeDebug.inputs && typeof sent5.routeDebug.inputs.estTokens === 'number',
  sent5 && Object.keys(sent5.routeDebug.inputs));
// 离线对账的性质：拿记下来的入参再喂一次真路由器，必须还原当时的判定
const re5 = R.route(sent5.routeDebug.inputs);
check('录下来的入参可直接回放（replay == 决策）',
  re5.model === p5.decision.model && re5.task === p5.decision.task && re5.source === p5.decision.source && re5.confidence === p5.decision.confidence,
  { replay: re5.model + '/' + re5.source, recorded: p5.decision.model + '/' + p5.decision.source });

// ⚡ 关：照旧发请求（用手选模型），但取证里写明「已关闭」
setup({ autoRoute: { enabled: false } }, SESS);
ctx.__sent.length = 0;
const pOff5 = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2');
call('beginStream', SESS[0], 'a2', undefined, call('routeOpts', pOff5));
const sentOff5 = ctx.__sent[ctx.__sent.length - 1];
check('⚡ 关：模型回落到手选，请求照旧发出', !!sentOff5 && sentOff5.model === 'mock-model-pro', sentOff5 && sentOff5.model);
check('⚡ 关：取证仍在，且写明理由',
  !!(sentOff5 && sentOff5.routeDebug && sentOff5.routeDebug.decision.ok === false && /已关闭/.test(sentOff5.routeDebug.decision.reason)),
  sentOff5 && sentOff5.routeDebug && sentOff5.routeDebug.decision.reason);

/* ---------------- [6] 候选池：非对话模型不进池（手选那个例外） ---------------- */
// 池子是判定层的入参之一。这里钉的是「喂进去的池子干不干净」——判定规则本身在 test-router.js 组 11，
// 但「谁负责筛」这件事只有胶水层知道，筛漏了 router 的单测照样全绿（它收到的就是脏池子）。
console.log('\n[组 6] 候选池过滤（routeCandidates）');
setup({}, SESS);
run('state.providerModels = { p1: ["MiniMax/speech-02-hd", "text-embedding-v3", "mock-model", "gpt-4o"] };');
const pool6 = call('routeCandidates');
const names6 = pool6.map((c) => c.model);
check('非对话模型（语音/嵌入）不进池', names6.indexOf('MiniMax/speech-02-hd') < 0 && names6.indexOf('text-embedding-v3') < 0, names6);
check('对话模型照旧全在池里', names6.indexOf('mock-model') >= 0 && names6.indexOf('gpt-4o') >= 0, names6);
check('候选形如 {providerId, model, contextWindow}（判定层要用）',
  pool6[0].providerId === 'p1' && !!pool6[0].model && 'contextWindow' in pool6[0], pool6[0]);
// 混合池里选出来的必须是对话模型（这一条就是「聊天请求打到 TTS」那个风险的回归）
const p6a = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2');
check('混合池里 debug 任务选到 gpt-4o，不会选到语音模型', !!(p6a && p6a.decision && p6a.decision.model === 'gpt-4o'), p6a && p6a.decision && p6a.decision.model);

// 逃生口：手选的那个模型永远补回池里（用户明确要用它，就不该被「它不像对话模型」挡掉）
setup({ providers: [{ id: 'p1', model: 'gpt-4o-audio-preview' }] }, SESS);
run('state.providerModels = { p1: ["MiniMax/speech-02-hd", "gpt-4o-audio-preview", "gpt-4o"] };');
const names6b = call('routeCandidates').map((c) => c.model);
check('手选的「名字像语音」的模型被补回池里', names6b.indexOf('gpt-4o-audio-preview') >= 0, names6b);
check('补回的是手选那个，其余非对话模型照样剔', names6b.indexOf('MiniMax/speech-02-hd') < 0, names6b);

// 一个只有语音模型的接口：池子被剔空 → 判定层明说「没有可用候选」，发送侧照旧用手选模型
// （不是抛错，也不是硬塞一个语音模型上去）
setup({ providers: [{ id: 'p1', model: '' }] }, SESS);
run('state.providerModels = { p1: ["MiniMax/speech-02-hd", "wanx2.1-t2i-turbo"] };');
const p6c = call('decideRouteForAssistant', call('sessionOfMessage', 'a2'), 'a2');
check('池子全是非对话模型 → 不做决策（保持手选模型）', !!(p6c && p6c.decision === null), p6c && p6c.decision);
check('取证里写明「没有可用候选模型」（不是查无此事）',
  !!(p6c && p6c.debug && p6c.debug.decision && p6c.debug.decision.ok === false && /候选/.test(p6c.debug.decision.reason)),
  p6c && p6c.debug && p6c.debug.decision && p6c.debug.decision.reason);

// 路由器没加载 → 不过滤（宁可不筛，也不自成第二套「什么算对话模型」）
setup({}, SESS);
run('state.providerModels = { p1: ["MiniMax/speech-02-hd", "gpt-4o"] };');
run('window.__saved6 = window.SanchoRouter; window.SanchoRouter = undefined;');
const names6d = call('routeCandidates').map((c) => c.model);
check('路由器没加载：候选池原样返回（不复制一份过滤规则）',
  names6d.length === 3 && names6d.indexOf('MiniMax/speech-02-hd') >= 0 && names6d.indexOf('mock-model-pro') >= 0, names6d);
run('window.SanchoRouter = window.__saved6; window.__saved6 = null;');

/* ---------------- [7] 按 pk 记接口：请求带 providerId + 消息盖章 + 查注解 ---------------- */
// 模型 id 只在一个 Provider 内唯一（阿里线与 DeepSeek 线都叫 deepseek-chat，单价不同），
// 所以成本要按「哪个接口的哪个模型」算。这里钉传送带：beginStream 锁接口 → finalizeStream 盖章 → 查注解。
console.log('\n[组 7] 接口盖章（记账按 pk）');
run('state.settings.pricing = { "p1::mock-model": { input: 1, output: 1, note: "P1 注解" }, "mock-model": { input: 2, output: 2, note: "裸键注解" } };');
check('查注解：pk 命中（同名模型分接口的语言/说明各自独立）', call('modelNote', 'mock-model') === 'P1 注解', call('modelNote', 'mock-model'));
check('查注解：没有 pk 时回落裸键（老价目表照样能用）', call('modelNote', 'mock-model', 'other-pid') === '裸键注解', call('modelNote', 'mock-model', 'other-pid'));
check('查注解：价目表里没有 → 空串（不炸）', call('modelNote', '没有这个模型') === '', call('modelNote', '没有这个模型'));
// 脚本没加载（旧 index.html / 热加载途中）：退化成裸键查表，不当场抛 —— 菜单渲染挂在开菜单的路径上，
// 抛异常 = 点「选择模型」没反应
run('window.__savedP7 = window.SanchoPricing; window.SanchoPricing = undefined;');
check('pricing.js 没加载 → 退化成裸键查表（不抛、不空手）', call('modelNote', 'mock-model') === '裸键注解', call('modelNote', 'mock-model'));
run('window.SanchoPricing = window.__savedP7; window.__savedP7 = null;');

setup({}, SESS);
ctx.__sent.length = 0;
call('beginStream', SESS[0], 'a2', undefined, null);
const sent7 = ctx.__sent[ctx.__sent.length - 1];
check('chat:start 带着本轮的 providerId（主进程按它取凭证）', !!(sent7 && sent7.providerId === 'p1'), sent7 && sent7.providerId);
check('发起时把接口锁进流（reqProviderId），收尾盖章用它', run('state.streaming && state.streaming.reqProviderId') === 'p1', run('state.streaming && state.streaming.reqProviderId'));
// 盖章落在消息上：finalizeStream 是唯一的收尾入口，成本统计读的正是 msg.providerId
run('finalizeStream({ requestId: state.streaming.requestId, aborted: true }, false);');
const stamped = run('state.sessions[0].messages.find((m) => m.id === "a2")');
check('收尾把接口盖到消息上（msg.providerId）', !!(stamped && stamped.providerId === 'p1'), stamped && stamped.providerId);

/* ---------------- [8] 价目表偏好序：真的进了判定，且随取证可回放 ---------------- */
// 池子里的 mock-model / mock-model-pro 同家族同成本（都落 default）—— 名字定序时 mock-model 在前。
// 价目表把 mock-model-pro 列在前面时，赢家必须变成它。这一组钉两件事：
//   ① 渲染层真的把偏好序派生出来并注进策略（不是路由器自己瞎猜）；
//   ② 它随取证落盘、回放一致 —— 否则日志回放会算出「另一个模型本该被选中」的假警报。
console.log('\n[组 8] 价目表偏好序（同档决胜）');
setup({}, SESS);
run('state.providerModels = { p1: ["mock-model-pro", "mock-model"] };');
run('state.settings.pricing = { "p1::mock-model-pro": { input: 1, output: 1, note: "列在前" }, "mock-model": { input: 2, output: 2 } };');
const pref8 = call('pricingPrefOrder');
check('偏好序 = 价目表键序（拆 pk、去重）', JSON.stringify(pref8) === JSON.stringify(['mock-model-pro', 'mock-model']), pref8);
const p8 = call('decideRoute', [], '在吗', false);
check('同档决胜按偏好序：价目表里先列的那个赢（不是名字靠前的 mock-model）',
  !!(p8 && p8.decision && p8.decision.model === 'mock-model-pro' && p8.decision.source === 'heuristic'),
  p8 && p8.decision && (p8.decision.model + '/' + p8.decision.source));
check('取证里带着偏好序（回放要用同一份）',
  !!(p8 && p8.debug && JSON.stringify(p8.debug.inputs.policy.prefer) === JSON.stringify(pref8)),
  p8 && p8.debug && p8.debug.inputs.policy.prefer);
check('录下来的入参可直接回放（含偏好序 → 同一个赢家）',
  R.route(p8.debug.inputs).model === p8.decision.model, R.route(p8.debug.inputs).model);
// 没有价目表 → 退回名字定序（= 升级前行为，老用户不受影响）
run('state.settings.pricing = undefined;');
const p8b = call('decideRoute', [], '在吗', false);
check('没有价目表：退回名字定序（mock-model 赢）—— 升级不改老用户行为',
  !!(p8b && p8b.decision && p8b.decision.model === 'mock-model'), p8b && p8b.decision && p8b.decision.model);

/* ---------------- [9] 视觉能力显式声明：声明真的盖到候选上（P0.5-4） ---------------- */
// 判定层对看图的硬约束是「候选自带 supportsVision 优先，否则按名字猜」——那一层在 test-router 组 3。
// 这里钉的是**声明怎么到候选上**：设置窗那几行 → settings.visionCaps → routeCandidates 的 supportsVision。
// 漏了这一环，判定层收到的还是「mock-* 名字猜 vision 0.40」的候选 —— 带图那一轮被整段换掉或直接不决策。
console.log('\n[组 9] 视觉能力声明 → 候选 supportsVision');
setup({}, SESS); // 默认：没有任何声明
run('state.providerModels = { p1: ["mock-model", "mock-model-pro"] };');
const c9a = call('routeCandidates');
check('没声明：候选不带 supportsVision（判定层照旧按名字猜 = 升级前行为）', !('supportsVision' in c9a.find((c) => c.model === 'mock-model')), c9a);
const p9a = call('decideRoute', [], '这张图里有什么', true);
check('没声明时带图 → 不决策（mock-* 名字猜 vision 0.40，一个看图候选都留不下；保持手选模型）',
  !!(p9a && p9a.decision === null), p9a && p9a.debug && p9a.debug.decision.reason);
setup({ visionCaps: { 'mock-model': true } }, SESS);
run('state.providerModels = { p1: ["mock-model", "mock-model-pro"] };');
const c9 = call('routeCandidates');
check('声明支持看图的候选带上 supportsVision=true', c9.find((c) => c.model === 'mock-model').supportsVision === true, c9);
check('没声明的候选仍不带这个字段', !('supportsVision' in c9.find((c) => c.model === 'mock-model-pro')), c9);
// 声明之后：带图那一轮能落在这个模型上（这正是声明通道存在的理由）
const p9b = call('decideRoute', [], '这张图里有什么', true);
check('声明之后带图 → 选中被声明的模型（不再整段换走 / 不再不决策）',
  !!(p9b && p9b.decision && p9b.decision.model === 'mock-model' && p9b.decision.task === 'vision'),
  p9b && p9b.decision && (p9b.decision.model + '/' + p9b.decision.task + '/' + p9b.decision.source));
check('声明随取证落盘（回放要看到同一个候选）',
  !!(p9b && p9b.debug && p9b.debug.inputs.candidates.some((c) => c.model === 'mock-model' && c.supportsVision === true)),
  p9b && p9b.debug && p9b.debug.inputs.candidates);
check('录下来的入参可直接回放（含声明 → 同一个赢家）', !!(p9b && R.route(p9b.debug.inputs).model === p9b.decision.model),
  p9b && R.route(p9b.debug.inputs).model);
// 反向声明：名字像多模态、实际收不了图的模型 —— 明确说不支持，就不许被选进看图任务
setup({ visionCaps: { 'qwen-vl-max': false, 'mock-model': true } }, SESS);
run('state.providerModels = { p1: ["qwen-vl-max", "mock-model"] };');
const p9c = call('decideRoute', [], '这是什么', true);
check('声明 !（不支持）压过名字猜测：qwen-vl-max 出局，选被声明的 mock-model',
  !!(p9c && p9c.decision && p9c.decision.model === 'mock-model'), p9c && p9c.decision && p9c.decision.model);
// 大小写不敏感：手敲的键与 /models 返回的大小写常常对不上
setup({ visionCaps: { 'Mock-Model': true } }, SESS);
run('state.providerModels = { p1: ["mock-model", "mock-model-pro"] };');
check('声明的键大小写不敏感', call('routeCandidates').find((c) => c.model === 'mock-model').supportsVision === true);
// 空/脏声明表：一个字段都不加（= 与升级前逐轮相同）
setup({ visionCaps: {} }, SESS);
check('空声明表：候选不带 supportsVision', !('supportsVision' in call('routeCandidates').find((c) => c.model === 'mock-model')));
run('state.settings.visionCaps = "不是对象";');
check('脏声明表（非对象）不炸且等同未声明', !('supportsVision' in call('routeCandidates').find((c) => c.model === 'mock-model')));

/* ---------------- [10] 窗口预算同一把尺 + 长历史下照样决策（P0.5-3） ---------------- */
// ① router.ctxOk 与渲染层 ctxBudget 是**故意重复**的一条公式（router 是共享模块，依赖方向不能反）。
//    这一组不是「测两遍同一个公式」，而是把那句「意图」钉成断言：哪天改动落在一处、忘了另一处，
//    立刻红 —— 分岔的后果是「路由器说装得下、截断说装不下」，同一轮两个答案。
console.log('\n[组 10] 窗口预算同一把尺 + 长历史下的选型');
for (const W of [4096, 4097, 8000, 32000, 1000000]) {
  const budget = call('ctxBudget', W); // 渲染层（发送方）的预算：floor(W × 0.9)
  check('W=' + W + '：ctxOk 的边界 == 渲染层 ctxBudget（' + budget + '），最后一个 token 也不许分岔',
    R.ctxOk({ model: 'm', contextWindow: W }, budget) === true &&
    R.ctxOk({ model: 'm', contextWindow: W }, budget + 1) === false,
    { renderer: budget, routerOk: R.ctxOk({ model: 'm', contextWindow: W }, budget), routerOver: R.ctxOk({ model: 'm', contextWindow: W }, budget + 1) });
}
// ② 长历史 + 小窗口：修复前 est 是未裁剪的全量 → 唯一候选也被 L2 判死 → decision=null（⚡ 开着不动）。
//    现在按「本地精简后那份」估，就该做出决策，且两个数都留在取证里（差 = 本地会砍掉的量）。
setup({ contextWindow: 8000, providers: [{ id: 'p1', model: 'mock-model' }] }, SESS);
run('state.providerModels = { p1: ["mock-model"] };');
const longMsgs = [];
for (let i = 0; i < 20; i++) {
  longMsgs.push({ id: 'lu' + i, role: 'user', content: '第' + i + '轮：' + '中'.repeat(300) });
  longMsgs.push({ id: 'la' + i, role: 'assistant', content: '答' + i + '：' + '文'.repeat(300) });
}
const longAsk = '帮我总结一下这段对话';
const p10 = call('decideRoute', longMsgs, longAsk, false);
check('长历史（远超 8K 窗口）照样做出决策，不再「没有装得下本轮上下文的候选模型」',
  !!(p10 && p10.decision && p10.decision.ok === true && p10.decision.model === 'mock-model'),
  p10 && p10.debug && p10.debug.decision && p10.debug.decision.reason);
check('取证里同时记着「精简后」（≤ 预算）与「全量」（> 预算）—— 差就是会被本地砍掉的量',
  !!(p10 && p10.debug && p10.debug.inputs.estTokens <= 7200 && p10.debug.inputs.estTokensFull > 7200),
  p10 && p10.debug && { est: p10.debug.inputs.estTokens, full: p10.debug.inputs.estTokensFull });
check('取证里两个数各就各位：estTokens == routeEstTokens（判定真用的那个）、estTokensFull == routeEstTokensFull，且 est < full',
  !!(p10 && p10.debug && p10.debug.inputs.estTokens === call('routeEstTokens', longMsgs, longAsk) &&
    p10.debug.inputs.estTokensFull === call('routeEstTokensFull', longMsgs, longAsk) &&
    p10.debug.inputs.estTokens < p10.debug.inputs.estTokensFull),
  p10 && p10.debug && { est: p10.debug.inputs.estTokens, full: p10.debug.inputs.estTokensFull });
check('录下来的入参可直接回放（同一个赢家 —— estTokens 口径变了，回放也得跟着对）',
  !!(p10 && R.route(p10.debug.inputs).model === p10.decision.model), p10 && R.route(p10.debug.inputs).model);

console.log('\nAUTOROUTE-GLUE pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
