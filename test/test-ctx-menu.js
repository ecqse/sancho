// test/test-ctx-menu.js — 右键菜单「该摆哪几条」的单测（纯 node 可跑：node test/test-ctx-menu.js）
//
// 被测的是两个**纯函数**（src/renderer/app.js 的 ctxCopyItems / ctxInputItems）：
// 「这一处右键该摆哪几条」这个判定与 DOM 无关，所以它能被单测钉住；而「菜单真开 / 点了真复制 /
// 复制完自己关」是接线，靠 e2e（test/e2e-scenario.js 里 ctx* 那几条键）。
//
// 为什么这个判定值得单测（它的错法全都是「用户拿到的东西不对」，且都没有报错）：
//   · 摆一条复制空串的项 —— 主进程以 'empty' 拒收，于是菜单里出现一条**注定失败**的「复制失败」；
//   · 同一条文本摆两遍（选中刚好就是全文）—— 用户会怀疑自己点错了；
//   · 空白处右键弹出一个空框 —— 比不弹更让人困惑（本批为它专门做了一条 e2e 断言）；
//   · 剪切项带的不是**选区原文**（比如顺手 trim 了）—— 复制结果与用户看到的不一样。
//
// app.js 是经典 script、无 module.exports，浏览器里跑：这里用 vm + 宽松 DOM 桩加载它，
// 顶层「函数声明」会提升成沙箱全局，可直接调用（与 test-context-guard.js 同一套办法）。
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
  const c = vm.createContext(sandbox);
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  vm.runInContext(appSrc, c, { filename: 'app.js' });
  return c;
}

const ctx = makeSandbox();
const copyItems = (sel) => ctx.ctxCopyItems(sel);
const inputItems = (st) => ctx.ctxInputItems(st);
const ids = (arr) => arr.map((i) => i.id).join(',');

/* ---------------- 组 1：消息区（选中 → 代码 → 全文） ---------------- */
console.log('\n[组 1] 消息区：该摆哪几条');
{
  const a = copyItems({ role: 'assistant', text: '回答正文', codeText: '', selection: '' });
  check('助手消息只有正文 → 一条「复制全文」', ids(a) === 'all' && a[0].label === '复制全文' && a[0].op === 'copy', a);
}
{
  const u = copyItems({ role: 'user', text: '我问的话', codeText: '', selection: '' });
  check('用户消息 → 文案换成「复制我发的这条」', ids(u) === 'all' && u[0].label === '复制我发的这条', u);
}
{
  const c = copyItems({ role: 'assistant', text: '正文', codeText: 'print(1)', selection: '' });
  check('代码块上右键 → 代码 + 全文两条，代码在前', ids(c) === 'code,all' && c[0].label === '复制代码', c);
}
{
  const s = copyItems({ role: 'assistant', text: '正文', codeText: 'print(1)', selection: '划中的一段' });
  check('有选区 → 三条，顺序是 选中 → 代码 → 全文', ids(s) === 'sel,code,all' && s[0].label === '复制选中', s);
}
{
  const d = copyItems({ role: 'assistant', text: '整条都是它', codeText: '', selection: '整条都是它' });
  check('选中刚好就是全文 → 只留一条（不许同一条文本摆两遍）', d.length === 1 && ids(d) === 'sel', d);
}
{
  const d2 = copyItems({ role: 'assistant', text: 'print(1)', codeText: 'print(1)', selection: '' });
  check('整条消息就是一个代码块 → 也只留一条', d2.length === 1 && ids(d2) === 'code', d2);
}

/* ---------------- 组 2：空与空白（空菜单与空串） ---------------- */
console.log('\n[组 2] 什么都不该摆的时候');
{
  const none = copyItems({ role: '', text: '', codeText: '', selection: '' });
  check('全空 → 空数组（**不弹菜单**：空框比不弹更让人困惑）', none.length === 0, none);
}
{
  const blank = copyItems({ role: 'assistant', text: '   \n  ', codeText: '\t', selection: ' ' });
  check('全是空白字符也当空（主进程会以 empty 拒收那一条）', blank.length === 0, blank);
}
{
  const raw = copyItems({ role: 'assistant', text: ' 前后有空格 ', codeText: '', selection: '' });
  check('trim 只用来判空：带出来的还是原文（前后空格不丢）', raw.length === 1 && raw[0].text === ' 前后有空格 ', raw);
}
{
  const shape = copyItems({ role: 'assistant', text: 'x', codeText: 'y', selection: 'z' });
  check('形状契约：每条都有 id/op/label/text 四个字段', shape.length === 3 && shape.every((i) => 'id' in i && 'op' in i && 'label' in i && 'text' in i), shape);
}
{
  const empty = copyItems({});
  const emptyIn = inputItems();
  check('入参缺字段不炸（拿不到就是没有）', empty.length === 0 && ids(emptyIn) === 'selectAll', [empty, emptyIn]);
}

/* ---------------- 组 2½：图片右键（2026-12「发出去的图引用不了」+「右键直接复制图片」） ---------------- */
console.log('\n[组 2½] 缩略图右键：复制图片 + 引用到输入框');
{
  const q = copyItems({ role: 'user', text: '', codeText: '', selection: '', onImage: true });
  check('图上右键（纯图消息）→ 「复制图片」在前 +「引用到输入框」，op 各自分流（图片走不了文本复制那条路）',
    ids(q) === 'copyImage,quote' && q[0].op === 'copyImage' && q[0].label === '复制图片' &&
    q[1].op === 'quote' && q[1].label === '引用到输入框', q);
}
{
  const q = copyItems({ role: 'user', text: '看这张图', codeText: '', selection: '', onImage: true });
  check('图 + 文字 → 复制图片 → 引用 → 复制我发的这条', ids(q) === 'copyImage,quote,all', q);
}
{
  const q = copyItems({ role: 'user', text: '文字', codeText: '', selection: '', onImage: false });
  check('不在图上 → 不摆引用项（不摆一条没有对象的动作）', ids(q) === 'all', q);
}

/* ---------------- 组 2¾：图文整条复制（2026-12「点问题只能复制文字不能复制图片」） ---------------- */
console.log('\n[组 2¾] 消息带图：「复制我发的这条」升级为图文一起复制');
{
  const q = copyItems({ role: 'user', text: '看这张图', codeText: '', selection: '', hasImages: true });
  check('带图的用户消息 → 「复制我发的这条（含图片）」，op=copyMessage（不走纯文本那条路）',
    ids(q) === 'all' && q[0].op === 'copyMessage' && q[0].label === '复制我发的这条（含图片）', q);
  // 2026-12「我文字呢」：这里曾写死 text:''，右键整条复制永远只带图不带字 —— 钉死真文字必须随项带
  check('copyMessage 项必须带**消息真文字**（不是空串 —— 文字丢在菜单这步主进程收不到）',
    q[0].text === '看这张图', q[0]);
}
{
  const q = copyItems({ role: 'user', text: '', codeText: '', selection: '', hasImages: true });
  check('纯图消息（无文字）也摆（空串闸是给纯文本通道定的，图不走那条）',
    ids(q) === 'all' && q[0].op === 'copyMessage', q);
}
{
  const q = copyItems({ role: 'assistant', text: '回答', codeText: '', selection: '', hasImages: true });
  check('助手消息带图 → 「复制全文（含图片）」', q[q.length - 1].label === '复制全文（含图片）' && q[q.length - 1].op === 'copyMessage', q);
}
{
  const q = copyItems({ role: 'user', text: '文字', codeText: '', selection: '划中', hasImages: true });
  check('有选区 → 选中（纯文本）在前，整条（含图）在后，两条各自分流',
    ids(q) === 'sel,all' && q[0].op === 'copy' && q[1].op === 'copyMessage', q);
}
{
  const q = copyItems({ role: 'user', text: '文字', codeText: '', selection: '', onImage: true, hasImages: true });
  check('图上右键 + 消息带图 → 复制图片 → 引用 → 整条（含图）',
    ids(q) === 'copyImage,quote,all' && q[2].op === 'copyMessage', q);
}
{
  const q = copyItems({ role: 'user', text: '文字', codeText: '', selection: '' });
  check('不带图 → 老行为逐字不变（op=copy，标签不带「含图片」）',
    ids(q) === 'all' && q[0].op === 'copy' && q[0].label === '复制我发的这条', q);
}

/* ---------------- 组 3：输入框（剪切 / 复制 / 全选） ---------------- */
console.log('\n[组 3] 输入框右键');
{
  const noSel = inputItems({ selection: '' });
  check('没有选区 → 只剩「全选」', ids(noSel) === 'selectAll' && noSel[0].label === '全选', noSel);
}
{
  const sel = inputItems({ selection: ' 选出这一段 ' });
  check('有选区 → 剪切 → 复制 → 全选', ids(sel) === 'cut,copy,selectAll', sel);
  check('剪切项带的必须是**选区原文**（复制结果要与看到的一致）', sel[0].text === ' 选出这一段 ', sel[0]);
  check('剪切与复制的是同一份文本', sel[0].text === sel[1].text && sel[0].op === 'cut' && sel[1].op === 'copy', sel);
}

/* ---------------- 组 4：粘贴（2026-12 用户点名「输入框右键没有粘贴」） ----------------
   两半分开钉：
   · 「该不该摆这一项」是纯函数 ctxInputItems 的判定（权限关 → 不摆一条注定失败的）；
   · 「点了真插进光标处 / 失败要有形」是 activateCtxItem 的接线 —— 用真模块 + 可核对的 DOM 桩跑，
     不靠 e2e 才发现问题。失败三种（读失败 / 剪贴板空 / 未接线）都必须变红说话（陷阱 53）。 */
console.log('\n[组 4] 输入框粘贴：摆不摆 + 点了真插进去');
{
  const on = inputItems({ selection: '', canPaste: true });
  check('权限开 → 「粘贴」在最前（桌面惯例顺序），后面照旧是全选', ids(on) === 'paste,selectAll' && on[0].label === '粘贴' && on[0].op === 'paste', on);
  const off = inputItems({ selection: '', canPaste: false });
  check('权限关 → 不摆「粘贴」（不摆一条注定失败的项）', ids(off) === 'selectAll', off);
  const both = inputItems({ selection: '选中段', canPaste: true });
  check('有选区 + 权限开 → 粘贴 → 剪切 → 复制 → 全选', ids(both) === 'paste,cut,copy,selectAll', both);
  check('缺 canPaste 字段 = 不摆（拿不到权限信息时保守，与「缺字段不炸」同一条）',
    ids(inputItems({ selection: 'x' })) === 'cut,copy,selectAll');
}
// 接线那半是 async（activateCtxItem 要 await 读剪贴板）：本文件其余部分是同步顶层，
// 所以这一段包进 async IIFE，汇总行挪到它收尾之后再打（否则 pass/fail 会少算这一组）。
(async () => {
  // 真模块 + 可核对的 DOM 桩：textarea 用真的 setRangeText 语义（替换选区、光标落末尾）
  const M = require(path.join(__dirname, '..', 'src', 'renderer', 'ctx-menu.js'));
  function fakeInput(value, s, e) {
    const el = {
      value, selectionStart: s, selectionEnd: e, focused: false, events: [],
      setRangeText(text, a, b, mode) {
        el.value = el.value.slice(0, a) + text + el.value.slice(b);
        const at = a + text.length;
        el.selectionStart = el.selectionEnd = at;
        el.lastRangeMode = mode;
      },
      dispatchEvent(ev) { el.events.push(ev && ev.type); return true; },
      focus() { el.focused = true; },
      select() { el.selected = true; },
    };
    return el;
  }
  function fakeBtn() {
    const b = { textContent: '粘贴', title: '', classes: new Set() };
    b.classList = {
      add: (c) => b.classes.add(c),
      remove: (c) => b.classes.delete(c),
      toggle: (c, on) => (on ? b.classes.add(c) : b.classes.delete(c)),
      contains: (c) => b.classes.has(c),
    };
    return b;
  }
  const input = fakeInput('前缀后缀', 2, 2); // 光标在「前缀|后缀」
  const docStub = { createElement: () => fakeBtn(), body: { appendChild() {} }, activeElement: null, addEventListener() {} };
  let reads = 0;
  let reply = { ok: true, text: '粘进来的' };
  M.configure({
    $: (sel) => (sel === '#input' ? input : null),
    document: docStub,
    window: { innerWidth: 800, innerHeight: 600, addEventListener() {}, getSelection: () => '' },
    Event: class { constructor(t) { this.type = t; } },
    readClipboard: async () => { reads++; return reply; },
    canPaste: () => true,
  });
  const item = { id: 'paste', op: 'paste', label: '粘贴', text: '' };

  const b1 = fakeBtn();
  await M.activateCtxItem(item, b1);
  check('点粘贴 → 读了一次剪贴板（只读一次，不轮询）', reads === 1, reads);
  check('插在**光标处**（不是追加到末尾、也不是整条覆盖）', input.value === '前缀粘进来的后缀', input.value);
  // 光标 = 插入起点 + 插入内容长度（按内容算，不写死数字：第一版把 4 个字写成 5 当场假红）
  const wantAt = 2 + '粘进来的'.length;
  check('光标落在插入内容之后（setRangeText 的 end 语义）',
    input.selectionStart === wantAt && input.selectionEnd === wantAt,
    { got: [input.selectionStart, input.selectionEnd], want: wantAt });
  check('派发了 input 事件（autoResize / 发送钮状态要跟着变）', input.events.indexOf('input') >= 0, input.events);
  check('焦点还给输入框', input.focused === true);
  check('成功时菜单项不变红', !b1.classes.has('copy-failed'), [...b1.classes]);

  // 有选区 → 替换选区（与剪切同一条路）
  input.value = 'ABCDEF'; input.selectionStart = 1; input.selectionEnd = 4; // A[BCD]EF
  reply = { ok: true, text: 'X' };
  await M.activateCtxItem(item, fakeBtn());
  check('有选区 → 粘贴替换选区', input.value === 'AXEF', input.value);

  // 失败三种：都必须变红 + 说话（静默失败会被当成「菜单坏了」）
  reply = { ok: false, error: '已被权限清单拒绝' };
  const bFail = fakeBtn();
  await M.activateCtxItem(item, bFail);
  check('读失败 → 菜单项说「粘贴失败」并变红', bFail.textContent === '粘贴失败' && bFail.classes.has('copy-failed'), bFail.textContent);
  check('失败原因挂 title 不吞（菜单一行放不下整句）', bFail.title === '已被权限清单拒绝', bFail.title);

  reply = { ok: true, text: '' };
  const bEmpty = fakeBtn();
  await M.activateCtxItem(item, bEmpty);
  check('剪贴板是空的 → 说「剪贴板是空的」（不是谎报失败，也不静默）',
    bEmpty.textContent === '剪贴板是空的' && bEmpty.classes.has('copy-failed'), bEmpty.textContent);

  reply = null; // 未接线（老宿主 / 通道不在）
  const bNull = fakeBtn();
  await M.activateCtxItem(item, bNull);
  check('未接线（回 null）→ 也变红说话，绝不抛', bNull.textContent === '粘贴失败' && bNull.classes.has('copy-failed'), bNull.textContent);

  // 失败时不许动输入框内容（读失败还把用户打的字改了 = 更糟）
  const before = input.value;
  reply = { ok: false, error: 'x' };
  await M.activateCtxItem(item, fakeBtn());
  check('失败时输入框一个字都不动', input.value === before, [before, input.value]);
})().then(() => {
  console.log('\nCTX-MENU-TEST pass=' + pass + ' fail=' + fail);
  if (fail) process.exitCode = 1;
}, (e) => {
  // 桩坏了 / 模块抛了都要红着退出，不能让未捕获拒绝把这一组静默吞掉
  fail++;
  const line = 'FAIL  组 4 接线段抛异常 :: ' + ((e && e.stack) || e);
  console.log(line);
  console.error(line);
  console.log('\nCTX-MENU-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = 1;
});
