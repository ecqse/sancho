// test/test-context-guard.js — 上下文护栏单测（纯 node 可跑：node test/test-context-guard.js）
// 覆盖四组合：纯文本 / 带图 / 带工具链 / 长中文，外加窗口选择（override > 正则表 > 保守默认）与
// usage.prompt_tokens 校准（ctxCalibration）。
//
// 被测代码在 src/renderer/app.js：经典 script、无打包器、无 module.exports，浏览器里跑。
// 这里用 vm 把它加载进一个带 DOM 桩的沙箱：
//   · 顶层「函数声明」会被提升成沙箱全局，可直接调用（estimateTokens / truncateHistory / finalizeStream …）
//   · 顶层「const/let」（state / TOOLS / CONTEXT_WINDOWS / ctxCalibration …）是词法绑定，
//     用同沙箱内再跑一段代码来读写（vm.runInContext）
//   · boot() 卡在首个 await（api.getState 返回永不 resolve 的 promise），DOM 初始化逻辑不会执行
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const nodeCrypto = require('crypto');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}

/* ---------------- 沙箱 ---------------- */
function makeSandbox() {
  // 宽松 DOM 桩：任何属性都返回「可调用、可再取属性」的代理，赋值一律吞掉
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
  const ctx = vm.createContext(sandbox);
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  vm.runInContext(appSrc, ctx, { filename: 'app.js' });
  // UI 副作用函数一律换成空实现：本测试只关心数值逻辑，DOM 重渲染靠 e2e 覆盖
  vm.runInContext(
    'renderMessages = function(){}; renderSidebar = function(){}; maybeScroll = function(){};' +
    'setSendMode = function(){}; clearToolConfirmUI = function(){}; flashAttention = function(){};' +
    'saveNow = function(){}; scheduleSave = function(){};',
    ctx
  );
  return ctx;
}

const ctx = makeSandbox();
const run = (code) => vm.runInContext(code, ctx);
const call = (fn, ...args) => ctx[fn](...args);           // 函数声明 → 沙箱全局属性
const setSettings = (s) => run('state.settings = ' + JSON.stringify(s) + ';');
const readCal = () => run('ctxCalibration');
const constOf = (name) => run(name);
// 有副作用的最终收尾：直接走真实 finalizeStream，验证校准写回 ctxCalibration
function finishStream(requestId, usage, extra) {
  run(`addStream({ requestId: ${JSON.stringify(requestId)}, sessionId: 's1', messageId: 'a1',` +
      ` buf: 'x', phase: 'answer', estTokens: ${extra.estTokens}, fixedTokens: ${extra.fixedTokens || 0}, reqModel: 'req-model' });`);
  run(`finalizeStream(${JSON.stringify(Object.assign({ requestId, usage }, extra.payload || {}))}, false);`);
}

/* ---------------- 组 1：纯文本 ---------------- */
console.log('\n[组 1] 纯文本');
check('西文按 ≈3.5 字/token', call('estimateTokens', 'abcdefg') === 2, call('estimateTokens', 'abcdefg'));
check('中文按 ≈1 字/token', call('estimateTokens', '你好世界') === 4);
check('中英混排分别计权', call('estimateTokens', 'hi你好') === 3, call('estimateTokens', 'hi你好'));
check('空/非字符串不报错且为 0', call('estimateTokens', '') === 0 && call('estimateTokens', null) === 0 && call('estimateTokens', undefined) === 0);
check('content 数组里的 text part 走同一套', call('estimateTokens', [{ type: 'text', text: 'abcdefg' }]) === 2);
check('未知 part 类型不炸', call('estimateTokens', [{ type: 'video', url: 'x' }]) === 0);

/* ---------------- 组 2：带图 ---------------- */
console.log('\n[组 2] 带图');
const b64 = (n) => 'A'.repeat(n);
const imgP = (url) => ({ type: 'image_url', image_url: { url } });
check('图片不再固定 1000（小图取下限 85）', call('estimateImageTokens', imgP('data:image/png;base64,' + b64(400))) === 85,
  call('estimateImageTokens', imgP('data:image/png;base64,' + b64(400))));
check('图片按 base64 体积估（≈字节/750）', call('estimateImageTokens', imgP('data:image/png;base64,' + b64(750000))) === 750,
  call('estimateImageTokens', imgP('data:image/png;base64,' + b64(750000))));
check('高分大图远超旧的固定 1000', call('estimateImageTokens', imgP('data:image/jpeg;base64,' + b64(7500000))) === 7500);
const imgMsg = [{ type: 'text', text: '看图' }, imgP('data:image/png;base64,' + b64(750000))];
check('带图消息 = 文字 + 图片', call('estimateTokens', imgMsg) === 750 + 2, call('estimateTokens', imgMsg));
check('外链图片给固定小值', call('estimateImageTokens', imgP('https://example.com/a.png')) === 500);
check('缺 image_url 字段不炸', call('estimateTokens', [{ type: 'image_url' }]) === 500);

// 作业 4：图片外置后，同一张图「内嵌 dataUrl」与「blobRef」必须算出同一个预算，
// 否则换个存法就换一把尺，护栏跟着飘。dataUrl 要扣掉 '=' 填充才等于原字节数。
const mkDataUrl = (n) => {
  const pad = (3 - (n % 3)) % 3;
  return 'data:image/png;base64,' + 'A'.repeat(4 * Math.ceil(n / 3) - pad) + '='.repeat(pad);
};
const blobPart = (n) => ({ type: 'image_url', blobRef: { hash: 'a'.repeat(64), ext: 'png', bytes: n, w: 8, h: 8 } });
for (const n of [67, 1000, 750000, 750001]) {
  const vb = call('estimateImageTokens', blobPart(n));
  const vd = call('estimateImageTokens', imgP(mkDataUrl(n)));
  check(`同图两格式同值（${n} 字节）`, vb === vd, [vb, vd]);
  check(`  ↳ 且 = max(85, ceil(${n}/750))`, vb === Math.max(85, Math.ceil(n / 750)), vb);
}
check('w/h 不参与估算（只供占位比例）', call('estimateImageTokens', blobPart(750000)) === call('estimateImageTokens', { type: 'image_url', blobRef: { hash: 'a'.repeat(64), ext: 'png', bytes: 750000, w: 99999, h: 99999 } }));
check('blobRef 缺 bytes → 回落外链固定值 500', call('estimateImageTokens', { type: 'image_url', blobRef: { hash: 'a'.repeat(64), ext: 'png' } }) === 500);

/* ---------------- 组 3：带工具链 ---------------- */
console.log('\n[组 3] 带工具链');
const toolMsg = {
  role: 'assistant', content: '',
  tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.js' }) } }],
  tool_results: [{ tool_call_id: 'c1', content: '文件内容'.repeat(10) }],
};
const bare = call('estimateMessageTokens', { role: 'assistant', content: '' });
const withCalls = call('estimateMessageTokens', { role: 'assistant', content: '', tool_calls: toolMsg.tool_calls });
const withResults = call('estimateMessageTokens', toolMsg);
check('tool_calls 的 name+arguments 计入', withCalls > bare, { bare, withCalls });
check('工具返回结果计入', withResults > withCalls, { withCalls, withResults });
check('每条消息有固定结构开销', bare === 4, bare);

setSettings({ systemPrompt: '', contextWindow: null });
const estNoSys = call('truncateHistory', [{ role: 'user', content: 'hi' }], 'gpt-4o').estTokens;
setSettings({ systemPrompt: 'x'.repeat(3500), contextWindow: null });
const estBigSys = call('truncateHistory', [{ role: 'user', content: 'hi' }], 'gpt-4o').estTokens;
check('systemPrompt 计入固定开销（3500 西文 ≈ 1000 tokens）', Math.abs((estBigSys - estNoSys) - 1000) <= 2,
  { estNoSys, estBigSys, diff: estBigSys - estNoSys });
setSettings({ systemPrompt: '', contextWindow: null });
// 会话模式（2026-12）：固定开销里的工具 schema 只在**干活模式**算 —— 聊天模式（新默认）
// 请求根本不带 tools 字段，预算也不许替它算这笔（与 beginStream 的 tools 判据同一份 sessionMode）。
// 沙箱里没有活跃会话 = 聊天模式，所以先摆一条 work 会话再量（否则这条断言量的是一把不存在的尺）。
run('state.draft = { id: "d-mode", title: "t", messages: [], mode: "work" }; state.activeId = null;');
const estWork = call('truncateHistory', [{ role: 'user', content: 'hi' }], 'gpt-4o').estTokens;
run('state.draft = { id: "d-mode", title: "t", messages: [] };');
const estChat = call('truncateHistory', [{ role: 'user', content: 'hi' }], 'gpt-4o').estTokens;
run('state.draft = null;');
const toolsTokens = call('estimateTextTokens', JSON.stringify(constOf('TOOLS')));
check('tools schema 计入固定开销（干活模式）', estWork > toolsTokens, { estWork, toolsTokens });
check('聊天模式不算工具 schema（差值 = schema 那笔）', Math.abs((estWork - estChat) - toolsTokens) <= 2, { estWork, estChat, toolsTokens });

/* ---------------- 组 4：长中文 ---------------- */
console.log('\n[组 4] 长中文');
check('1 万汉字 ≈ 1 万 tokens（不再按 3.5 字/token 低估）', call('estimateTextTokens', '中'.repeat(10000)) === 10000);

/* ---------------- 组 5：窗口选择 ---------------- */
console.log('\n[组 5] 窗口按 provider×model 取，取不到保守回落');
setSettings({ systemPrompt: '', contextWindow: null });
check('claude → 200K', call('contextWindowFor', 'claude-3-5-sonnet') === 200000);
check('gpt- → 128K', call('contextWindowFor', 'gpt-4o-mini') === 128000);
check('gemini → 1M', call('contextWindowFor', 'gemini-2.0-flash') === 1000000);
check('moonshot-v1-8k 优先于泛 kimi/moonshot 规则（8K 而非 128K）', call('contextWindowFor', 'moonshot-v1-8k') === 8000);
check('未知模型回落保守默认（不放开）', call('contextWindowFor', 'some-unknown-model') === 32000);
check('空模型名也回落保守默认', call('contextWindowFor', '') === 32000);
setSettings({ systemPrompt: '', contextWindow: 500000 });
check('override 优先于正则表（命中表也不理）', call('contextWindowFor', 'gpt-4o') === 500000);
check('override 优先于正则表（未命中表也生效）', call('contextWindowFor', 'some-unknown-model') === 500000);
setSettings({ systemPrompt: '', contextWindow: null });
check('留空 → 回落正则表', call('contextWindowFor', 'gpt-4o') === 128000 && call('contextWindowFor', 'some-unknown-model') === 32000);
setSettings({ systemPrompt: '', contextWindow: 'abc' });
check('非法值 → 回落正则表', call('contextWindowFor', 'gpt-4o') === 128000);
setSettings({ systemPrompt: '', contextWindow: '' });
check('空字符串 → 回落正则表', call('contextWindowFor', 'claude-3') === 200000);
setSettings({ systemPrompt: '', contextWindow: 4095 });
check('低于下限 → 视同留空（回落正则表，不夹到 4096）', call('contextWindowFor', 'gpt-4o') === 128000);
setSettings({ systemPrompt: '', contextWindow: 2000001 });
check('高于上限 → 视同留空（回落正则表，不夹到 2M）', call('contextWindowFor', 'gemini-2.0') === 1000000);
setSettings({ systemPrompt: '', contextWindow: 4096 });
check('区间端点合法', call('contextWindowFor', 'gpt-4o') === 4096);
// 表单解析（saveSettings 用）
check('parse 表单：合法整数原样', call('parseContextWindow', '128000') === 128000 && call('parseContextWindow', ' 12000 ') === 12000);
check('parse 表单：数字型直接过', call('parseContextWindow', 64000) === 64000);
check('parse 表单：留空 → null', call('parseContextWindow', '') === null && call('parseContextWindow', '   ') === null && call('parseContextWindow', null) === null && call('parseContextWindow', undefined) === null);
check('parse 表单：非数字 → null', call('parseContextWindow', 'abc') === null && call('parseContextWindow', '12e') === null);
check('parse 表单：越界 → null', call('parseContextWindow', '4095') === null && call('parseContextWindow', '2000001') === null && call('parseContextWindow', '-1') === null && call('parseContextWindow', '0') === null);
check('parse 表单：小数取整', call('parseContextWindow', '50000.6') === 50001);
check('解析区间常量与实现一致', constOf('CTX_WINDOW_MIN') === 4096 && constOf('CTX_WINDOW_MAX') === 2000000);

/* ---------------- 组 6：接近上限的会话 → 提前精简 ---------------- */
console.log('\n[组 6] 接近上限：提前提示精简，而不是发出去被拒');
setSettings({ systemPrompt: '', contextWindow: null });
const rounds = [];
for (let i = 0; i < 30; i++) {
  rounds.push({ role: 'user', content: '第' + i + '轮：' + '中'.repeat(300) });
  rounds.push({ role: 'assistant', content: '答' + i + '：' + '文'.repeat(300) });
}
const longHistory = rounds;
const r6 = call('truncateHistory', longHistory, 'moonshot-v1-8k');
check('超窗会话被截断（服务端不会收到整条超长历史）', r6.truncated === true, r6);
check('截断后估算落在窗口预算内（90%）', r6.estTokens <= Math.floor(8000 * 0.9), r6.estTokens);
const fullEst = longHistory.reduce((s, m) => s + call('estimateMessageTokens', m), 0);
check('截断前确实超预算（否则这条断言空心）', fullEst > 8000, fullEst);
check('返回的 estTokens 是「实际发出那份」的估算，不是截断前的全量（否则校准被带偏）',
  r6.estTokens < fullEst * 0.4, { sent: r6.estTokens, full: fullEst });
check('报了省略的轮数（界面据此提示「已自动省略最早 N 轮」）', r6.removedRounds > 0, r6.removedRounds);
// 提示条文案必须说真话：30 轮里只留了 4 轮（首轮 + 最近 3 轮），就该说 26 轮，不能低报
const keptRounds = r6.messages.length / 2; // 本用例每轮固定 user+assistant 两条
check('保留轮数 = 首轮 + 最近 3 轮 = 4', keptRounds === 4, r6.messages.length);
check('removedRounds 等于真实省略轮数（30 - 4 = 26）', r6.removedRounds === 30 - keptRounds,
  { removedRounds: r6.removedRounds, expect: 30 - keptRounds });
check('保留了首轮（会话开头不丢）', r6.messages[0] && r6.messages[0].role === 'user' && /第0轮/.test(r6.messages[0].content));
const keptUsers = r6.messages.filter((m) => m.role === 'user').map((m) => m.content.match(/第(\d+)轮/)[1]);
check('保留了最近 3 轮', keptUsers.slice(-3).join(',') === '27,28,29', keptUsers);
check('截断后消息数远小于原始（真的省了）', r6.messages.length < longHistory.length, { got: r6.messages.length, all: longHistory.length });
const r6b = call('truncateHistory', [{ role: 'user', content: 'hi' }], 'moonshot-v1-8k');
check('没超窗就原样返回（不误截）', r6b.truncated === false && r6b.messages.length === 1 && r6b.removedRounds === undefined);

/* ---------------- 组 7：usage 校准 ctxCalibration ---------------- */
console.log('\n[组 7] 用上一轮 usage.prompt_tokens 校准');
setSettings({ systemPrompt: '', contextWindow: null, attentionFlash: true });
run("state.sessions = [{ id: 's1', messages: [{ id: 'a1', role: 'assistant', content: '' }] }]; state.activeId = 's1';");
run('ctxCalibration = 1;');
check('初始系数为 1', readCal() === 1);
finishStream('r1', { prompt_tokens: 200 }, { estTokens: 100 });
check('真实/估算 = 2 → 系数上修到 1.5', Math.abs(readCal() - 1.5) < 1e-9, readCal());
finishStream('r2', { prompt_tokens: 100 }, { estTokens: 1000 });
check('真实远小于估算 → 系数下修到 0.8', Math.abs(readCal() - 0.8) < 1e-9, readCal());
finishStream('r3', { prompt_tokens: 100000 }, { estTokens: 10 });
check('极端异常值被 clamp 到上限 3', readCal() === 3, readCal());
run('ctxCalibration = 0.6;');
finishStream('r4', { prompt_tokens: 1 }, { estTokens: 100000 });
check('极端异常值被 clamp 到下限 0.5', readCal() === 0.5, readCal());
run('ctxCalibration = 1;');
finishStream('r5', undefined, { estTokens: 100 });
check('没有 usage 时不改系数（不瞎猜）', readCal() === 1, readCal());
finishStream('r6', { prompt_tokens: 0 }, { estTokens: 100 });
check('usage.prompt_tokens 为 0 时不改系数', readCal() === 1, readCal());
finishStream('r7', { prompt_tokens: 100 }, { estTokens: 0 });
check('没记估算值时不改系数（避免除零）', readCal() === 1, readCal());
run('ctxCalibration = 2;');
setSettings({ systemPrompt: '', contextWindow: null });
const estCal = call('truncateHistory', [{ role: 'user', content: '中'.repeat(1000) }], 'gpt-4o').estTokens;
check('校准系数参与后续估算（2 倍）', estCal >= 2000, estCal);

/* ---------------- 组 7½：批③口径 —— fixed 不乘 cal，calibrate 只学内容侧偏差 ----------------
 * 旧口径 est = (fixed + 内容) × cal 把本地逐字拼的固定开销也乘上校准系数 = 双重惩罚：
 * 4096 窗 + cal 2 + 工具表 ~1951 时固定开销 ×2 ≈ 3902 独自超预算 3686，连 1 个字都发不出去
 * （批②加 git 实锤）。新口径 est = fixed + ceil(内容 × cal)，配套 calibrate 的 ratio 先扣 fixed：
 * ratio = (真实 − fixed) / (估算 − fixed)。估算与校准是同一把尺的两面，这里两面都钉。 */
console.log('\n[组 7½] 批③口径：fixed 不乘 cal + calibrate 扣 fixed');
run('ctxCalibration = 1;');
setSettings({ systemPrompt: '', contextWindow: null });
const fixed75 = call('fixedOverheadTokens');
const est75 = call('estimateCtxTokens', [{ role: 'user', content: '中'.repeat(100) }]);
check('cal=1 时新旧口径同值（fixed + 内容，零回归）', est75 === fixed75 + 104, { est75, fixed75 });
run('ctxCalibration = 2;');
const est75b = call('estimateCtxTokens', [{ role: 'user', content: '中'.repeat(100) }]);
check('cal=2 时 est = fixed + 内容×2（fixed 不乘 cal）', est75b === fixed75 + 208, { est75b, fixed75 });
check('内容侧偏差仍被 cal 放大（修的是双重惩罚，不是把 cal 拆了）', est75b - fixed75 === 2 * (est75 - fixed75), { est75b, est75, fixed75 });
// calibrate 第三参：真实用量与估算都先扣 fixed，ratio 只反映内容侧
run('ctxCalibration = 1;');
finishStream('f1', { prompt_tokens: 300 }, { estTokens: 200, fixedTokens: 100 });
check('calibrate 扣 fixed：(300−100)/(200−100)=2 → 1.5',
  Math.abs(readCal() - 1.5) < 1e-9, readCal());
run('ctxCalibration = 1;');
finishStream('f2', { prompt_tokens: 1100 }, { estTokens: 1000, fixedTokens: 900 });
check('fixed 占大头时只学内容侧：(1100−900)/(1000−900)=2 → 1.5（旧公式 1.1 → 1.05，把 fixed 偏差吸收进 cal）',
  Math.abs(readCal() - 1.5) < 1e-9, readCal());
run('ctxCalibration = 1;');
finishStream('f3', { prompt_tokens: 50 }, { estTokens: 1000, fixedTokens: 900 });
check('真实用量比 fixed 还小（服务端没计 schema 等）→ 不更新（不瞎猜）', readCal() === 1, readCal());
run('ctxCalibration = 1;');
finishStream('f4', { prompt_tokens: 200 }, { estTokens: 100 });
check('不传 fixedTokens（老调用形状）→ 与旧公式逐字相同（200/100=2 → 1.5）',
  Math.abs(readCal() - 1.5) < 1e-9, readCal());
run('ctxCalibration = 1;');

/* ---------------- 组 8：单轮超窗闸门（作业 1.5） ----------------
 * 截断策略保住的是「最近 3 轮」，倘若这一轮自己就塞不下，三轮回溯也救不回来（它就是最新轮）。
 * 所以发送路径要单独估算「最新一轮 + 固定开销」，超出可用预算当场阻断并提示拆分；不许发出去被服务端整条拒收。
 * 阈值口径与 truncateHistory 统一：可用预算 = 窗口 × 0.9（要留空间给回复），不是「超过窗口上限才算超」。
 * 注意闸门只看这一轮：正常的长对话不该被它拦下（那是 truncateHistory 的活）——见下面的对照断言。 */
console.log('\n[组 8] 单轮超窗：发送前阻断，而不是发出去被拒');
// 本组测闸门机制，校准系数显式归 1（同组 9 的做法）：组 7 结尾留在 2，而 4096 窗 + cal 2 +
// 当前工具表下固定开销×2 ≈ 3902 已独自超预算 3686 —— 任何内容都装不下，造不出「小消息放行」
// 的场景（批②加 git 后实锤）。那不是闸门 bug，是诚实拦截；「cal 参与估算」由组 7 末条钉住，
// 这个真实行为本组下面也单独立一条预期拦截断言，不靠继承上游状态来碰巧覆盖。
run('ctxCalibration = 1;');
setSettings({ systemPrompt: '', contextWindow: 4096 });
const g1 = call('singleRoundGuard', '中'.repeat(10000), 'mock-model');
check('单轮超窗 → ok=false（1 万汉字 > 4096 窗口）', g1.ok === false, g1);
check('报告估算值与窗口（警告文案要用真数）', g1.est > g1.limit && g1.limit === 4096, g1);
// 夹具尺寸从**真实固定开销**推导，不拍魔法数：TOOLS 表每加一个工具（git / run_script…）
// 固定开销就变大，手调的「100 字刚好在预算内」会被压过线（2026-12 批②加 git 实锤，
// est 4110 > budget 3686）。注意估算含校准系数（组 7 结尾留在 2，真实行为不是 bug）：
// est = (固定开销 + 内容) × cal —— 推导必须把 cal 除回去，否则夹具自己就超窗。
const fixed8 = call('fixedOverheadTokens');
const cal8 = readCal();
const lenSmall = Math.max(1, Math.floor((4096 * 0.9 / cal8 - fixed8) / 2));
const g2 = call('singleRoundGuard', '中'.repeat(lenSmall), 'mock-model');
check('单轮没超窗 → ok=true', g2.ok === true, g2);
check('估算计入固定开销（systemPrompt + tools + 结构开销）',
  g2.est > call('estimateMessageTokens', { role: 'user', content: '中'.repeat(lenSmall) }), g2);
const gImg = [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64(7500000) } }];
const g3 = call('singleRoundGuard', gImg, 'mock-model');
check('带图单轮：走同一个图片估算器（7500 tokens 而非固定 1000）', g3.ok === false && g3.est >= 7500, g3);
// 与截断形成对照：同样的窗口下，长历史由 truncateHistory 负责精简，单轮闸门只盯「最新一轮」
// 组 7 结尾把校准系数留在了 2（真实行为，不是 bug）：8k 窗 × 0.9 ÷ 2 ≈ 3600，再扣固定开销
// 才是「短问题」的可用余量 —— 魔法数 300 字/轮在工具表长大后会被误拦（批②实锤）。
// 这里按真实系数与固定开销推导每轮字数（取预算的四成 ÷ 4 轮，怎么长都装得下）。
const calG4 = readCal();
const perRoundG4 = Math.max(50, Math.floor((8000 * 0.9 / calG4 - fixed8) * 0.4 / 4));
const roundsG4 = [];
for (let i = 0; i < 30; i++) {
  roundsG4.push({ role: 'user', content: '第' + i + '轮：' + '中'.repeat(perRoundG4) });
  roundsG4.push({ role: 'assistant', content: '答' + i + '：' + '文'.repeat(perRoundG4) });
}
const g4 = call('singleRoundGuard', '短问题', 'moonshot-v1-8k');
check('正常长对话的最新一轮不被闸门误拦（留给 truncateHistory）', g4.ok === true, g4);
check('同一条历史确实超窗（证明上面不是空心断言）', call('truncateHistory', roundsG4, 'moonshot-v1-8k').truncated === true);
// 批③口径修（2026-12）：固定开销**不乘 cal**（est = fixed + ceil(内容 × cal)）—— 它是本地逐字拼的
// 文本，估算本就准，乘 cal 是双重惩罚。批②那条「小窗 + cal2 连 1 个字也拦」的根因就此消除：
// 同样场景现在 est = fixed + 2 ≈ 1961 < 3686，放行。这里把新口径钉成显式预期（批②注释预告过本条随之改）。
run('ctxCalibration = 2;');
const gTight = call('singleRoundGuard', '中', 'mock-model');
check('小窗 + cal2 + 大工具表：fixed 不乘 cal → 1 个字放行（批③口径修，旧口径这里 est≈3902 拦死一切）',
  gTight.ok === true && gTight.est < gTight.budget, gTight);
// 诚实拦截仍在：fixed 自己真超预算时（超长系统提示）照拦 —— 修的是双重惩罚，不是把闸门拆了
setSettings({ systemPrompt: '中'.repeat(4000), contextWindow: 4096 });
const gReal = call('singleRoundGuard', '中', 'mock-model');
check('fixed 真超预算（4 千字系统提示）→ 照拦（诚实拦截没被口径修拆掉）',
  gReal.ok === false && gReal.est > gReal.budget, gReal);
setSettings({ systemPrompt: '', contextWindow: 4096 });
run('ctxCalibration = 1;');
// 系统提示词也算进这一轮的真实开销
setSettings({ systemPrompt: '中'.repeat(4000), contextWindow: 4096 });
const g5 = call('singleRoundGuard', '小问题', 'mock-model');
check('systemPrompt 计入单轮开销（4 千汉字系统提示 + 小问题 → 超 4096）', g5.ok === false, g5);
// 批次 30：**本会话**那一格提示词也进固定开销 —— 与全局那份走同一个出口（effectiveSystemPrompt）。
// 只算全局不算本会话，长会话就会在「装不装得下」上系统性少算一笔（正是 P0.5-3 那种口径分叉）。
setSettings({ systemPrompt: '全局'.repeat(50), contextWindow: null });
run("state.sessions = [{ id: 'sp1', systemPrompt: '本会话'.repeat(50), messages: [] }]; state.activeId = 'sp1'; state.draft = null;");
const fixedWithSession = call('fixedOverheadTokens');
run("state.sessions = [{ id: 'sp1', messages: [] }];");
const fixedWithout = call('fixedOverheadTokens');
check('本会话的系统提示词也进固定开销（差值 ≈ 『本会话』50 遍）', fixedWithSession - fixedWithout >= 100, [fixedWithSession, fixedWithout]);
check('拼接：全局在前、空行、本会话在后', call('effectiveSystemPrompt', { systemPrompt: 'P' }) === '全局'.repeat(50) + '\n\nP',
  call('effectiveSystemPrompt', { systemPrompt: 'P' }));
run('state.sessions = []; state.activeId = null;');
setSettings({ systemPrompt: '', contextWindow: null });

// 阈值口径 = truncateHistory 的 90% 预算（一间屋一把尺）。落在 90%~100% 之间这一条，
// 旧的「超过窗口上限才拦」会放它出去（est <= limit），新口径必须拦——这就是这条断言的存在意义。
const W2 = 100000;
setSettings({ systemPrompt: '', contextWindow: W2 });
const fixed2 = call('fixedOverheadTokens');
const cal2 = readCal();
const lenInBand = Math.max(1, Math.round((W2 * 0.95) / cal2) - fixed2 - 4);
const gInBand = call('singleRoundGuard', '中'.repeat(lenInBand), 'mock-model');
check('90%~100% 之间也拦（budget = floor(窗口×0.9)，与截断同口径）',
  gInBand.ok === false && gInBand.budget === Math.floor(W2 * 0.9) &&
  gInBand.est > gInBand.budget && gInBand.est <= W2, gInBand);
const lenUnder = Math.max(1, Math.round((W2 * 0.85) / cal2) - fixed2 - 4);
const gUnder = call('singleRoundGuard', '中'.repeat(lenUnder), 'mock-model');
check('预算内（~85%）放行', gUnder.ok === true && gUnder.est <= gUnder.budget, gUnder);
check('闸门 budget 落在 90% 线（4096 窗口 → 3686）', g1.budget === 3686, g1);
setSettings({ systemPrompt: '', contextWindow: null });

/* ---------------- 组 9：选型用的上下文估算 = 本地精简后真发出去的那份（P0.5-3） ---------------- */
/* 发送前的选型只看一个数（routeEstTokens），而这个数**必须是窗口无关的**：它要等于 truncateHistory
 * 在「会被裁」的那一档下算出的 estTokens（本地精简后真会发出去的那份）。
 * 差一个口径的代价（这就是本组存在的意义）：长对话里 est 变成未裁剪的全量 → 每个候选都被 L2 的
 * 窗口硬过滤判死 → 路由器只能回一句「没有装得下本轮上下文的候选模型」，⚡ 开着也一动不动。 */
console.log('\n[组 9] 选型估算 = 截断后真发出去的那份');
setSettings({ systemPrompt: '', contextWindow: null });
run('ctxCalibration = 1;');
const estRounds = [];
for (let i = 0; i < 30; i++) {
  estRounds.push({ role: 'user', content: '第' + i + '轮：' + '中'.repeat(300) });
  estRounds.push({ role: 'assistant', content: '答' + i + '：' + '文'.repeat(300) });
}
const estTrim = call('routeEstTokens', estRounds, '接着说说');
const estFull = call('routeEstTokensFull', estRounds, '接着说说');
const tr8 = call('truncateHistory', estRounds.concat([{ role: 'user', content: '接着说说' }]), 'moonshot-v1-8k');
check('超窗历史：routeEstTokens == truncateHistory 那一档真发出去的估算（同一个数、不是两把尺）',
  estTrim === tr8.estTokens && tr8.truncated === true, { route: estTrim, sent: tr8.estTokens, truncated: tr8.truncated });
// 「全量远大于精简」证明上面不是空心断言。**扣掉两边共有的固定开销再比内容侧**：
// fixed（systemPrompt + 工具 schema + 结构开销）同时进 estFull 与 estTrim，工具表每加一个
// 工具就把比值往下拉（批③ run_script 进场时 5.09 → 4.99 顶破旧阈值 ×5 —— 那是魔法数，
// 不是行为变了）。内容侧 30 轮 vs 4 轮 ≈ 7.5 倍，与工具表大小无关，才是这条断言的真判据。
const fixed9 = call('fixedOverheadTokens');
check('全量确实大得多（证明上面不是空心断言；扣共有固定开销比内容侧）',
  estFull - fixed9 > (estTrim - fixed9) * 5, { estFull, estTrim, fixed: fixed9 });
const budget8 = Math.floor(8000 * 0.9);
check('全量会把 8K 窗口判死、精简后不会（这就是 P0.5-3 修掉的行为）',
  estFull > budget8 && estTrim <= budget8, { estFull, estTrim, budget: budget8 });
// 短历史：没有可裁的 → 两个数相同。升级只影响「超过 4 轮」的长对话，短对话逐轮与升级前一致。
const shortH = [{ role: 'user', content: '你好' }, { role: 'assistant', content: '在的' }];
check('短历史不裁：精简值 == 全量值（升级不改短对话行为）',
  call('routeEstTokens', shortH, '继续') === call('routeEstTokensFull', shortH, '继续'));
// 空助手回合必须与 beginStream 组请求体同源地滤掉：否则路由器会为一条永不发出去的消息多算预算
const withEmpty = shortH.concat([{ role: 'assistant', content: '' }, { role: 'user', content: '在吗' }]);
check('空助手回合不计入（与 beginStream 的 wireHistoryOf 同源）',
  call('routeEstTokens', withEmpty, '继续') === call('routeEstTokens', shortH.concat([{ role: 'user', content: '在吗' }]), '继续'));
// 结构化内容（带图）走同一个估算器，且数组入参不许抛 —— 这条函数现在挂在发送链路上
const imgOnly = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64(7500000) } }] }];
check('数组内容（带图）不抛且计入图片体积',
  call('routeEstTokensFull', imgOnly, '看图') === call('routeEstTokens', imgOnly, '看图') &&
  call('routeEstTokens', imgOnly, '看图') > 7000, call('routeEstTokens', imgOnly, '看图'));
setSettings({ systemPrompt: '', contextWindow: null });


/* ---------------- 组 10：截断提示条（文案 + 该不该挂） ----------------
 * 两件「必须说」的事实：① 省略了 N 轮；② 省略之后仍装不下（overBudget）。
 * ② 里有一档最容易被漏掉：**轮次太少、没有旧轮可省**（removedRounds === 0）——
 * 这时说「已省略最早的 0 轮」是自相矛盾的句子，真因是「超出的量在最新这一轮内部」。
 * 另：提示条必须**重渲染后还在**（挂在消息对象上、由 hasContextNotice 判定），
 * 不能只靠发送那一刻插一次 DOM —— 收尾的 renderMessages 会把它抹掉。 */
console.log('\n[组 10] 截断提示条：0 轮不许说「已省略 0 轮」，且重渲染后还在');
check('只省了 N 轮 → 老文案一字不改',
  call('contextNoticeText', { removedRounds: 26 }) === '⚠ 上下文过长，已自动省略最早的 26 轮对话',
  call('contextNoticeText', { removedRounds: 26 }));
check('连首轮也丢了 → 说清「含第一轮」',
  /含第一轮/.test(call('contextNoticeText', { removedRounds: 26, droppedFirstRound: true })));
check('兼容老的「直接给个数字」写法', /已自动省略最早的 3 轮/.test(call('contextNoticeText', 3)));
const overText = call('contextNoticeText', { removedRounds: 2, overBudget: true, overBy: 1234 });
check('省略后仍超窗（N > 0）→ 说「仍装不下」，超窗数字照报，点名可能被拒收',
  /已省略最早的 2 轮后仍装不下/.test(overText) && /仍超出约 1,234 tokens/.test(overText) &&
  /可能被服务端拒收/.test(overText), overText);
const zrText = call('contextNoticeText', { removedRounds: 0, overBudget: true, overBy: 544888 });
check('0 轮超窗**不许**说「已省略最早的 0 轮」（自相矛盾，也瞒住真因）',
  !/省略最早的 0 轮/.test(zrText) && !/已省略/.test(zrText), zrText);
check('0 轮超窗 → 说清「没有可省的旧轮 / 量在本轮内部」并给可操作建议',
  /超出模型窗口/.test(zrText) && /没有可省略的旧轮/.test(zrText) && /拆开发/.test(zrText), zrText);
check('0 轮超窗 → 超窗数字照旧报出来（说不出数字等于没说）', /544,888/.test(zrText), zrText);
// 挂不挂：removedRounds > 0 或 overBudget —— 后者是旧实现整个漏掉的那一半
check('removedRounds > 0 → 挂', call('hasContextNotice', { contextTrim: { removedRounds: 3 } }) === true);
check('0 轮但 overBudget → 也要挂（旧实现这里整条不显示）',
  call('hasContextNotice', { contextTrim: { removedRounds: 0, overBudget: true } }) === true);
check('没省轮也没超窗 → 不挂', call('hasContextNotice', { contextTrim: { removedRounds: 0, overBudget: false } }) === false);
check('没有 contextTrim / 空 / null 不炸也不挂',
  call('hasContextNotice', {}) === false && call('hasContextNotice', { contextTrim: null }) === false &&
  call('hasContextNotice', null) === false && call('hasContextNotice', undefined) === false);
// 端到端：用真截断结果构造「轮次太少且超窗」那一档，并钉住它真会被挂上。
// （这条把「算出来的 contextTrim」与「界面挂不挂」连在一起：有人改回只认 removedRounds > 0 就红。）
setSettings({ systemPrompt: '', contextWindow: 4096 });
run('ctxCalibration = 1;');
let zrTrim = null;
for (let n = 200; n <= 2400; n += 200) {
  const c = '中'.repeat(n);
  const probe = [
    { role: 'user', content: c }, { role: 'assistant', content: c },
    { role: 'user', content: c }, { role: 'assistant', content: c },
    { role: 'user', content: '接着说说' },
  ];
  zrTrim = call('truncateHistory', probe, 'mock-model');
  if (zrTrim.truncated) break;
}
check('前提：真超窗了（否则下面几条空心）', zrTrim.truncated === true && zrTrim.overBudget === true, zrTrim);
check('前提：轮次太少 → 一轮都没省（removedRounds === 0，正是提示条最该说话的那一档）',
  zrTrim.removedRounds === 0 && zrTrim.droppedFirstRound === false,
  { removedRounds: zrTrim.removedRounds, droppedFirstRound: zrTrim.droppedFirstRound });
check('这一档的 contextTrim 会被挂上提示条（不是只写进 store 没人画）',
  call('hasContextNotice', { contextTrim: zrTrim }) === true);
check('挂上之后文案不再出现「0 轮」', !/省略最早的 0 轮/.test(call('contextNoticeText', zrTrim)));

/* ---------------- 组 11：真「丢首轮」档（不是拿合成对象拼出来的） ----------------
 * 组 10 只把「含第一轮」这四个字钉在**合成入参**上；[D] 里占大头的恰恰是「丢首轮救回」
 * （真机 110 轮 vs 真超窗 83）—— 可这一档此前只有合成对象覆盖，真截断的夹具里**一轮都没有**。
 * 这条补齐：用真 truncateHistory 造出 droppedFirstRound === true，再串到「界面挂不挂」。
 * 意义：证明它**不是静默**丢内容（removedRounds > 0 ⇒ hasContextNotice 为真 ⇒ 挂提示条，
 * 且文案点名「含第一轮」）。哪天有人把它改成静默，这里先红。 */
console.log('\n[组 11] 真截断的「丢首轮」档：可达、会被挂上提示条、文案点名「含第一轮」');
setSettings({ systemPrompt: '', contextWindow: 4096 });
run('ctxCalibration = 1;');
// 首轮很大 + 之后三轮很小：默认「首轮 + 最近 3 轮」仍超预算，去掉首轮就装得下。
const tail3 = () => ([
  { role: 'user', content: '第二轮' }, { role: 'assistant', content: '好' },
  { role: 'user', content: '第三轮' }, { role: 'assistant', content: '好' },
  { role: 'user', content: '第四轮' }, { role: 'assistant', content: '好' },
]);
let dfTrim = null;
let dfBig = 0;
for (let n = 200; n <= 4000; n += 100) {
  const probe = [{ role: 'user', content: '中'.repeat(n) }].concat(tail3());
  const tr = call('truncateHistory', probe, 'mock-model');
  if (tr.truncated && tr.droppedFirstRound === true && tr.overBudget === false) { dfTrim = tr; dfBig = n; break; }
}
check('前提：真能造出「丢首轮后装得下」那一档（造不出来的话下面几条是空心的）',
  !!dfTrim, { dfBig });
if (dfTrim) {
  console.log('  （首轮 ' + dfBig + ' 字时进入这一档：省 ' + dfTrim.removedRounds + ' 轮，发出去 ' +
    dfTrim.messages.length + ' 条）');
  check('丢首轮 ⇒ 至少省了 1 轮（removedRounds > 0），留下的正是最近三轮',
    dfTrim.removedRounds > 0 && dfTrim.messages.length === 6,
    { removedRounds: dfTrim.removedRounds, kept: dfTrim.messages.length });
  check('这一档的 contextTrim 会被挂上提示条（不是静默丢内容）',
    call('hasContextNotice', { contextTrim: dfTrim }) === true);
  check('文案点名「含第一轮」', /含第一轮/.test(call('contextNoticeText', dfTrim)),
    call('contextNoticeText', dfTrim));
  check('这一档发得出去 ⇒ 文案不说「仍装不下」也不说「可能被拒收」',
    !/仍装不下/.test(call('contextNoticeText', dfTrim)) && !/拒收/.test(call('contextNoticeText', dfTrim)),
    call('contextNoticeText', dfTrim));
}

/* ---------------- 组 12：真「丢首轮了仍超窗」档（P0.5-3 说的那一种） ----------------
 * 组 11 钉「丢首轮救回」（发得出去），组 10 钉「仍装不下」—— 但那一档的 N > 0 分支只由**合成入参**覆盖，
 * 真函数只到过 removedRounds === 0 那半（轮次太少）。中间这格一直没人用真函数站过：
 * **真丢了首轮、仍然装不下**（overBudget === true 且 removedRounds > 0）—— [D] 表里「真超窗 83 轮」
 * 坐的就是这一格，也正是 P0.5-3 要定性的那种（挂提示条、不阻止发送；口径见 HANDOFF 2026-09-20 订正）。
 * 三句事实必须同时在：省了几轮 / 含第一轮 / 仍可能被服务端拒收 —— 缺第三句，用户以为「已经发出去了」。 */
console.log('\n[组 12] 真截断的「丢首轮了仍超窗」档：省了 N 轮 / 含第一轮 / 仍可能被拒收，三句都要在');
setSettings({ systemPrompt: '', contextWindow: 4096 });
run('ctxCalibration = 1;');
let obTrim = null;
let obBig = 0;
for (let b = 500; b <= 20000; b += 500) {
  const big = '中'.repeat(b);
  const probe = [{ role: 'user', content: '中'.repeat(600) }, { role: 'assistant', content: '好' }].concat([
    { role: 'user', content: big }, { role: 'assistant', content: big },
    { role: 'user', content: big }, { role: 'assistant', content: big },
    { role: 'user', content: big }, { role: 'assistant', content: big },
  ]);
  const tr = call('truncateHistory', probe, 'mock-model');
  // 要求「明确超窗」（overBy > 1000）而不是贴着边界的 18 tokens：这样将来估算系数稍微一动，
  // 这一格还是这一格；否则 前提 会时红时绿，变成噪声测试。
  if (tr.truncated && tr.droppedFirstRound === true && tr.overBudget === true && tr.overBy > 1000) {
    obTrim = tr; obBig = b; break;
  }
}
check('前提：真能造出「丢了首轮还装不下」那一档（[D] 里 83 轮坐的就是这格）', !!obTrim, { obBig });
if (obTrim) {
  const obText = call('contextNoticeText', obTrim);
  console.log('  （每轮 ' + obBig + ' 字时进入这一档：省 ' + obTrim.removedRounds + ' 轮 · 仍超出约 ' +
    obTrim.overBy + ' tokens · 提示条文案 ' + obText.length + ' 字）');
  check('省的是 1 轮（4 轮里留下最近 3 轮）—— 这个数字不许低报（旧公式会算成 2）也不许高报',
    obTrim.removedRounds === 1 && obTrim.messages.length === 6,
    { removedRounds: obTrim.removedRounds, kept: obTrim.messages.length });
  check('这一档的 contextTrim 会被挂上提示条（P0.5-3 的「只挂提示条」前提是否成立）',
    call('hasContextNotice', { contextTrim: obTrim }) === true);
  check('三句事实同时在：省了 1 轮（含第一轮）+ 仍装不下 + 可能被服务端拒收',
    /已省略最早的 1 轮（含第一轮）后仍装不下/.test(obText) && /仍超出约/.test(obText) &&
    /可能被服务端拒收/.test(obText), obText);
  // 被拒收那一下不可逆：文案必须给可操作出口，否则用户只能反复重发、看着同一轮失败。
  check('给了出口（换大窗口模型 / 新开会话 / 拆开发），不是只说一句「拒收」',
    /换窗口更大的模型/.test(obText) && /拆开发/.test(obText), obText);
}

setSettings({ systemPrompt: '', contextWindow: null });
console.log('\nCONTEXT-GUARD TESTS ' + (fail ? 'FAIL' : 'PASS') + ' (pass=' + pass + ' fail=' + fail + ')');
process.exit(fail ? 1 : 0);
