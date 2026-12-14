// test-live-think.js — 思考出字那条 live 块往 DOM 里塞的文字（清单第 8 条）的纯函数单测（纯 node）
//
// 为什么值得单测：这个字符串是 **prepend 在正文 `.md` 正上方**的第一个孩子 ——
// 它长一行，正文就被顶下去一行；它上下抖，用户看到的正文就跟着抖（用户 2026-09-20 的实测反馈：
// 「思考出字时正文会跟着思考的长短震动」，千问那边最明显、DeepSeek 不抖）。
// 修之前的形状（实测：h=33~199px、方向反转 5 次）：`tailLines(s, 4)` 只按**逻辑行**裁，
// 而整段没有换行的长思考落在 `lines.length <= 4` 那一支上、返回的是**整段**，一个字符都没裁。
//
// 这里的契约（三个方向，缺一个都会重新抖起来）：
//   ① **封顶**：结果长度有上限（盒子那边由 CSS 的 max-height 兜底，这一层管排版成本）；
//   ② **留尾**：留下的必须是**最新的**那段文字（思考是往下写的，用户看的是末尾）；
//   ③ **不改旧字**：结果除前缀省略号外必须是原串的**后缀** —— 已经出现过的文字不许被改写
//      （renderStreamingMarkdown 那条「已完成块的文字此后不再变化」是同一个纪律）。
// 真接线（块高不涨不缩、最新一行仍在盒子里）由 e2e 的 thinkLiveHeight* / thinkNewestLineVisible 覆盖。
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
    console.error(line);
  }
}

// 与 test-eph-ui / test-attach 同一套：vm + 宽松 DOM 桩，直调 app.js 顶层的函数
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

console.log('\n[组 1] tailLines（既有行为，别被这次改动带坏）');
{
  check('单行文本原样返回', ctx.tailLines('一句话', 4) === '一句话');
  check('恰好 4 行原样返回（边界这一侧不裁）', ctx.tailLines('a\nb\nc\nd', 4) === 'a\nb\nc\nd');
  // 注意：最后 4 行是 b/c/d/e（不是 c/d/e —— 我第一版就是按「最后 4 行」手写成了三个，实测当场红）。
  check('5 行 → 省略号 + 最后 4 行', ctx.tailLines('a\nb\nc\nd\ne', 4) === '…\nb\nc\nd\ne', ctx.tailLines('a\nb\nc\nd\ne', 4));
  check('**无换行的长段：这一支根本不裁** —— 修之前 live 块长成一堵墙就是这条（留作见证，不修它）',
    ctx.tailLines('x'.repeat(5000), 4).length === 5000);
}

console.log('\n[组 2] liveThinkTail：两个方向都封口');
{
  check('空串 → 空串（不抛）', ctx.liveThinkTail('') === '');
  check('短文本原样返回（不截也不加省略号）', ctx.liveThinkTail('想一下') === '想一下');
  const long = 'x'.repeat(5000);
  const clipped = ctx.liveThinkTail(long);
  check('① 封顶：无换行的超长段早年被原样塞进 DOM，现在结果长度 ≤ 上限 + 2（省略号两字符）',
    clipped.length <= 322, clipped.length);
  check('② 留尾：封顶后留下的仍是**最新**那段（末尾 100 字一字不差）',
    clipped.endsWith('x'.repeat(100)) === true);
  check('③ 不改旧字：结果除前缀「…\\n」外必须是原串的后缀',
    clipped.slice(0, 2) === '…\n' && long.endsWith(clipped.slice(2)), clipped.slice(0, 8));
  check('封顶时给省略号（用户要知道上面还有）', clipped.startsWith('…'), clipped.slice(0, 4));

  const manyLines = Array.from({ length: 30 }, (_, i) => '第' + i + '行').join('\n');
  const byLines = ctx.liveThinkTail(manyLines);
  check('30 行 → 只留最后 4 行（行数 ≤ 5，含省略号那一行）',
    byLines.split('\n').length <= 5 && byLines.split('\n').length >= 4, byLines.split('\n').length);
  check('30 行这类**没超字数上限**的输入只加一个省略号（tailLines 加的，不许叠第二个）',
    (byLines.match(/…/g) || []).length === 1, byLines);
  check('结果永远是原文的后缀（30 行那例）', manyLines.endsWith(byLines.replace(/^…\n/, '')));

  const src = 'y'.repeat(1000);
  const before = src.length;
  ctx.liveThinkTail(src);
  check('纯函数：不改入参', src.length === before);

  const tiny = ctx.liveThinkTail('z'.repeat(500), 10);
  check('上限可传：cap=10 → 长度 ≤ 12 且留尾', tiny.length <= 12 && tiny.endsWith('z'.repeat(8)), tiny);
  check('结果不会比原串更长（除省略号）', ctx.liveThinkTail('abc').length <= 3);
}

console.log('\nLIVE-THINK-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
