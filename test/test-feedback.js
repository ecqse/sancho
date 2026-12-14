// test-feedback.js — 提示面（批次 23，清单第 7 条「提示框统一」）的单测（纯 node）
//
// 为什么这一批先钉这几层：这一批要修的东西全在「话」上，而它们此前**一条判据都没有** ——
// 因为那条路用的是 alert（模态框一弹，渲染层就停住，e2e 走不下去）。换成非模态提示之后，
// 「文件内容 → 提示文案」这条链子第一次能被钉住：给假的 File 对象、桩化 window.api，直接调。
//
//   组 1  toastMs         —— 短话留多久（失败必须比成功久，陷阱 53）
//   组 2  normalizeImported —— 这算不算一份会话文件（四种形状 + 一堆无效输入）
//   组 3  importOutcomeText —— 一句话该怎么说（**部分成功必须说出来**，陷阱 60 的同族）
//   组 4  importSessionFiles —— 「文件内容 → 提示文案」整条链子（语法坏 / 形状坏 / 外置失败 /
//                              读不出来 / 成功 / 一好一坏 / 空入参 / 一个都没进来时不许惊动磁盘）
//   组 5  showToast / hideToast —— 文本 / 角色 / 单例（新的换掉旧的）/ 空文本兜底
// 剩下的接线（真 DOM 里出现、点掉、Esc 关、真 IPC 外置）由 e2e 覆盖。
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
    console.error(line); // 红行同时写 stderr：退出码非 0 时只回显 stderr 的运行器/管道里也看得见（陷阱 19）
  }
}

// 假的提示条元素：把 showToast 写进去的东西**记下来**（不然这条链子没法验 —— 桩成 Proxy 就只能证明「没抛」）
function makeToastRec() {
  const rec = { textContent: '', hidden: true, className: '', role: '', handlers: {} };
  rec.setAttribute = (k, v) => { if (k === 'role') rec.role = String(v); };
  rec.getAttribute = (k) => (k === 'role' ? rec.role : null);
  rec.addEventListener = (t, fn) => { (rec.handlers[t] = rec.handlers[t] || []).push(fn); };
  rec.click = () => (rec.handlers.click || []).slice().forEach((f) => f({}));
  return rec;
}

// app.js 是经典 script：vm + DOM 桩加载后直调它顶层的函数（与 test-attach.js 同一套）
function makeSandbox(toastRec, externalize) {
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
      // #toast 换成记账元素：showToast 写的文本/角色/hidden 都留下来
      if (p === 'querySelector') return (sel) => (sel === '#toast' ? toastRec : anyEl());
      if (p === 'querySelectorAll') return () => [];
      if (p === 'createElement') return () => anyEl();
      if (p === 'hasFocus') return () => false;
      if (p === 'body') return anyEl();
      if (p === 'addEventListener') return () => {};
      return anyEl();
    },
  });
  const neverResolve = new Promise(() => {});
  // 主进程那侧的桩：externalizeSessions 由每个用例给定（默认真成功）
  const api = new Proxy({}, {
    get: (t, prop) => (...a) => {
      if (prop === 'getState') return neverResolve; // boot 卡在这一步（与 test-attach.js 同法）
      if (prop === 'externalizeSessions') return externalize ? externalize(a[0]) : { ok: true, sessions: a[0] };
      return undefined;
    },
  });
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
  // 落盘与重画换成计数桩：这一组要验的正是「什么时候**不该**惊动它们」
  // 计数必须走 globalThis 的**属性**：裸写 `__saveNowCalls = (__saveNowCalls || 0) + 1` 会在第一次
  // 调用时抛 ReferenceError —— 右半边先**读**一个还不存在的标识符（赋值才创建全局），而 app.js
  // 里 saveNow 是在导入成功后调的，一炸就炸在组 4 的「成功」那条断言上（栈里只有 evalmachine）。
  vm.runInContext(
    'globalThis.__saveNowCalls = 0; globalThis.__renderSidebarCalls = 0;' +
    'saveNow = function(){ globalThis.__saveNowCalls += 1; };' +
    'renderSidebar = function(){ globalThis.__renderSidebarCalls += 1; };',
    c
  );
  return c;
}

const toastRec = makeToastRec();
let extBox = { ok: true, sessions: null };
const ctx = makeSandbox(toastRec, (sessions) => (extBox.ok ? { ok: true, sessions: extBox.sessions || sessions } : { ok: false, error: extBox.error }));
// state 是 app.js 顶层的 `const`（词法绑定）—— **不会**成为沙箱全局的属性，所以 `ctx.state` 是 undefined
// （组 4 会直接崩在「读 undefined 的 sessions」上）。读它必须在同一个沙箱里再跑一段代码，
// 与 test-context-guard.js 的 run('state.settings = …') 同一套；而顶层「函数声明」会被提升成沙箱全局，
// 所以 showToast / importSessionFiles 那些仍然直接走 ctx.x（见 test-attach.js 的 call()）。
const stateSessions = () => vm.runInContext('state.sessions', ctx);
const ms = (k) => ctx.toastMs(k);
const norm = (d) => ctx.normalizeImported(d);
const out = (r) => ctx.importOutcomeText(r);

/* ⚠ 组 4 要 await（importSessionFiles 是 async），而本文件必须保持 CommonJS（require）；
   顶层 await 会让 Node 把整个文件当成 ESM 并报 ERR_AMBIGUOUS_MODULE_SYNTAX —— 所以包一层 main。 */
(async function main() {
console.log('\n[组 1] toastMs：短话该留多久');
{
  check('成功 4 秒', ms('ok') === 4000, ms('ok'));
  check('失败 8 秒', ms('err') === 8000, ms('err'));
  check('失败必须比成功留得久（陷阱 53：一闪而过的失败等于没说）', ms('err') > ms('ok'));
  check('不认识的 kind → 按成功档（不给 undefined 毫秒数、也不抛）', ms() === 4000 && ms('nonsense') === 4000 && ms(null) === 4000, [ms(), ms('nonsense'), ms(null)]);
}

console.log('\n[组 2] normalizeImported：这算不算一份会话文件');
{
  const one = { session: { id: 's1', title: '甲', messages: [{ role: 'user', content: 'a' }] } };
  const r1 = norm(one);
  check('单个 {session:{...}} → 一条，且**就是那一条**（不重排、不改名）', Array.isArray(r1) && r1.length === 1 && r1[0].title === '甲', r1 && r1.map((s) => s.title));

  const arr = [{ id: 'a', messages: [] }, { id: 'b', messages: [{ role: 'user', content: 'x' }] }];
  const r2 = norm(arr);
  check('批量数组（迁移脚本产出）→ 两条，且顺序不变', Array.isArray(r2) && r2.length === 2 && r2[0].id === 'a' && r2[1].id === 'b', r2 && r2.map((s) => s.id));
  check('裸数组**原样带出**（不复制）—— 复制发生在主进程 externalizeForImport 里，渲染层多一层没有意义', r2 === arr);

  check('{session:{messages}} 缺 id → null（老行为：没有 id 的裸 session 视为无效）', norm({ session: { messages: [] } }) === null);
  check('数组里有一个元素缺 messages → 整份 null（半份会话不该进来）', norm([{ id: 'a', messages: [] }, { id: 'b' }]) === null);
  check('messages 是字符串（不是数组）→ null', norm({ session: { id: 's', messages: 'oops' } }) === null);
  check('空数组 → null', norm([]) === null);
  check('null / undefined / 字符串 / 数字 → null', norm(null) === null && norm(undefined) === null && norm('{}') === null && norm(42) === null);
  check('{} / {session:null} / {sessions:[...]}（键名写错）→ null', norm({}) === null && norm({ session: null }) === null && norm({ sessions: [{ id: 'a', messages: [] }] }) === null);
  check('数组元素不是对象 → null', norm([1, 2]) === null && norm([null]) === null);

  const keep = { session: { id: 's9', title: '别动我', messages: [] } };
  const before = JSON.stringify(keep);
  norm(keep);
  norm([{ id: 'x', messages: [] }]);
  check('**不修改入参**（纯函数：跑完与跑之前逐字节一样）', JSON.stringify(keep) === before, JSON.stringify(keep));
}

console.log('\n[组 3] importOutcomeText：一句话该怎么说');
{
  const ok1 = out([{ name: 'a.json', added: 1, error: '' }]);
  check('全成功（一个文件一条会话）→ ok /「已导入 1 个会话」', ok1.kind === 'ok' && ok1.text === '已导入 1 个会话', ok1);

  const ok3 = out([{ name: 'a.json', added: 1, error: '' }, { name: 'b.json', added: 2, error: '' }]);
  check('全成功（多文件）→ 合计会话数，不是文件数', ok3.kind === 'ok' && ok3.text === '已导入 3 个会话', ok3);

  const badAll = out([{ name: 'bad.json', added: 0, error: '无效的会话文件' }]);
  check('全失败（单文件）→ err / 直接说那个理由', badAll.kind === 'err' && badAll.text === '导入失败：bad.json（无效的会话文件）', badAll);

  const part = out([{ name: 'good.json', added: 1, error: '' }, { name: 'broken.json', added: 0, error: '无效的会话文件' }]);
  check('**部分成功必须逐个文件说出来**（陷阱 60 的同族）——「已导入 1 个会话」+「1 个文件没成功」+ 文件名与理由',
    part.kind === 'err' && /^已导入 1 个会话；1 个文件没成功：/.test(part.text) && /broken\.json（无效的会话文件）/.test(part.text), part);
  check('部分成功算 err（红字 + 留 8 秒）：它比单纯的「成功」更需要读完', part.kind === 'err');

  const many = out([1, 2, 3, 4].map((i) => ({ name: 'f' + i + '.json', added: 0, error: '无效的会话文件' })));
  check('四个失败只点前两个名字，其余报个数（那条提示只有一行宽）',
    /^导入失败：f1\.json/.test(many.text) && /f2\.json/.test(many.text) && !/f3\.json/.test(many.text) && /等 4 个/.test(many.text), many);

  const noName = out([{ added: 0, error: '无效的会话文件' }]);
  check('缺 name 也不出现 undefined 字样', /会话文件（无效的会话文件）/.test(noName.text), noName);

  const noErrField = out([{ name: 'weird.json', added: 0, error: '' }]);
  check('没有 error 也没有 added（兜底档）→ err，**不许说「已导入 0 个会话」**',
    noErrField.kind === 'err' && !/0 个/.test(noErrField.text), noErrField);

  const empty = out([]);
  check('空入参 → err，同样不许说「已导入 0 个会话」', empty.kind === 'err' && !/0 个/.test(empty.text), empty);

  const junk = out(null);
  check('null 入参不炸（兜底成「没有读到任何会话文件」）', junk.kind === 'err' && junk.text.length > 0, junk);

  const skipFalsey = out([null, undefined, { name: 'a.json', added: 1, error: '' }]);
  check('数组里混着 null/undefined 也不炸（过滤掉再算）', skipFalsey.kind === 'ok' && skipFalsey.text === '已导入 1 个会话', skipFalsey);
}

/* ---------------- 组 4：整条链子「文件内容 → 提示文案」 ----------------
   这一组就是「不可测 → 可测」的兑现：喂假的 File 对象、桩化 window.api，
   把「这算不算会话文件 / 该说什么」这条链子从头走一遍。 */
console.log('\n[组 4] importSessionFiles：文件内容 → 提示文案');
const n0 = stateSessions().length;
const calls0 = () => [ctx.__saveNowCalls || 0, ctx.__renderSidebarCalls || 0];
const fake = (name, text) => ({ name, text: async () => text });
const fakeThrow = (name, msg) => ({ name, text: async () => { throw new Error(msg); } });
const setToast = (t) => { toastRec.textContent = t; toastRec.hidden = true; };
{
  setToast('');
  await ctx.importSessionFiles([fake('broken.json', '{ 半个 json')]);
  check('语法坏 → 与「形状不对」分开说：包一层我们的话 + 解析器原话（它带位置）',
    /不是有效的 JSON/.test(toastRec.textContent) && /broken\.json/.test(toastRec.textContent), toastRec.textContent);
  check('语法坏 → 会话数不变，且**不弹就完了**（kind=err）', stateSessions().length === n0 && toastRec.role === 'alert', [stateSessions().length, toastRec.role]);

  await ctx.importSessionFiles([{ name: 'weird.json', text: async () => '{"nope":1}' }]);
  check('形状不对（合法 JSON、不是会话）→「无效的会话文件」', /无效的会话文件/.test(toastRec.textContent), toastRec.textContent);

  extBox = { ok: false, error: '图片外置失败：不支持的图片格式（只支持 PNG / JPEG / WebP / GIF）' };
  await ctx.importSessionFiles([{ name: 'img.json', text: async () => JSON.stringify({ session: { id: 'x', messages: [] } }) }]);
  check('外置失败（主进程回 ok:false）→ 把主进程的理由原样端出来，不吞',
    /导入失败：img\.json（图片外置失败：不支持的图片格式/.test(toastRec.textContent), toastRec.textContent);
  check('外置失败 → 一条会话都不收（半份会话不许进侧栏）', stateSessions().length === n0, stateSessions().length);
  extBox = { ok: true, sessions: null };

  await ctx.importSessionFiles([fakeThrow('locked.json', 'boom：文件被占用')]);
  check('读不出来 → 说清是哪个文件 + 原始理由', /导入失败：locked\.json（boom：文件被占用）/.test(toastRec.textContent), toastRec.textContent);

  const c1 = calls0();
  await ctx.importSessionFiles([{ name: 'good.json', text: async () => JSON.stringify({ session: { id: 'orig', title: '甲', messages: [] } }) }]);
  check('成功 →「已导入 1 个会话」，且用 role=status（读屏只「顺带」念）',
    toastRec.textContent === '已导入 1 个会话' && toastRec.role === 'status', [toastRec.textContent, toastRec.role]);
  check('成功 → 会话进侧栏了（+1）', stateSessions().length === n0 + 1, stateSessions().length);
  check('成功 → **换了新 id**（导入同两份文件两次不该撞 id）',
    !!stateSessions()[n0] && stateSessions()[n0].id !== 'orig' && stateSessions()[n0].title === '甲', stateSessions()[n0] && stateSessions()[n0].id);
  check('成功 → 落盘与重画各来一次（收进来的东西要留下来、要看得见）',
    ctx.__saveNowCalls === c1[0] + 1 && ctx.__renderSidebarCalls === c1[1] + 1, [c1, calls0()]);

  const n1 = stateSessions().length;
  await ctx.importSessionFiles([
    { name: 'good2.json', text: async () => JSON.stringify({ session: { id: 'o2', title: '乙', messages: [] } }) },
    { name: 'bad.json', text: async () => JSON.stringify({ nope: 1 }) },
  ]);
  check('一好一坏（**这一批的核心**）→「已导入 1 个会话；1 个文件没成功：bad.json（无效的会话文件）」',
    toastRec.textContent === '已导入 1 个会话；1 个文件没成功：bad.json（无效的会话文件）', toastRec.textContent);
  check('一好一坏 → 好的那条真进来了（不因为另一个坏就整批作废）', stateSessions().length === n1 + 1, stateSessions().length);

  const c2 = calls0();
  setToast('上一条提示');
  await ctx.importSessionFiles([]);
  check('空入参（用户取消了对话框）→ 一条提示都不弹（别为「什么都没发生」说话）',
    toastRec.hidden === true && toastRec.textContent === '上一条提示', [toastRec.hidden, toastRec.textContent]);
  check('空入参 → 不惊动落盘与重画', ctx.__saveNowCalls === c2[0] && ctx.__renderSidebarCalls === c2[1], [c2, calls0()]);

  const c3 = calls0();
  await ctx.importSessionFiles([{ name: 'bad2.json', text: async () => '{"nope":1}' }]);
  check('一个都没进来 → 不调用 saveNow / renderSidebar（盘上什么都没变，就不必写一遍）',
    ctx.__saveNowCalls === c3[0] && ctx.__renderSidebarCalls === c3[1], [c3, calls0()]);
}

console.log('\n[组 5] showToast / hideToast：说一句短话');
{
  ctx.showToast('甲', 'err');
  check('err：文本进去、hidden 放开、role=alert、带上 .toast-err（danger 红）',
    toastRec.textContent === '甲' && toastRec.hidden === false && toastRec.role === 'alert' && toastRec.className === 'toast-err',
    [toastRec.textContent, toastRec.hidden, toastRec.role, toastRec.className]);

  ctx.showToast('乙', 'ok');
  check('ok：role=status、没有 .toast-err', toastRec.role === 'status' && toastRec.className === '', [toastRec.role, toastRec.className]);
  check('单例：新的换掉旧的（不是两条叠在一起，也不知道哪条是新来的）', toastRec.textContent === '乙', toastRec.textContent);

  ctx.showToast(null, 'ok');
  check('空文本兜底成空串（不出现 undefined 那五个字符）', toastRec.textContent === '', JSON.stringify(toastRec.textContent));

  ctx.hideToast();
  check('hideToast：收起来', toastRec.hidden === true);
  ctx.showToast('丙', 'ok');
  ctx.hideToast();
  check('收起后再弹还能出来（hidden 是可逆的，不是一次性）', toastRec.textContent === '丙' && toastRec.hidden === true, [toastRec.textContent, toastRec.hidden]);
}

console.log('\nFEEDBACK-TEST pass=' + pass + ' fail=' + fail);
// 与 test-blobs.js 同一条纪律：用 exitCode 而不是 process.exit()（自然退出会把 stdout 刷干净；
// 红行已经同时写了 stderr）。⚠ 提示条的定时器要收干净，否则进程得等它到点才退（4~8 秒）。
ctx.hideToast();
process.exitCode = fail ? 1 : 0;
// 这一层 catch 是必要的：main 若抛（比如某个函数没找到），未处理的 rejection 会以「退出码 1 但没有
// 任何说明」收场 —— 而「为什么红」正是这个仓库反复强调要留下来的东西（陷阱 19 的同族）。
})().catch((e) => { console.error('FEEDBACK-TEST 抛了：' + (e && e.stack ? e.stack : e)); process.exitCode = 1; });

