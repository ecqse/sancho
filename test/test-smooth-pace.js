// test-smooth-pace.js — 吐字节拍器（清单第 8 条「不流畅」那一半，批次 26）的纯函数单测（纯 node）
//
// 为什么值得单测：这个函数**每一帧、每条流都跑**（流式吐字的主环路），它错一点就是全局手感错；
// 而它的输入全是数（还有多少字没吐、源速率估计多少、这一帧多长），完全可以在 node 里喂用例 ——
// 不必开窗口、不必等 SSE，也不必靠「看着顺不顺」下结论。
//
// 契约（三层，缺一层就会退回「不流畅」）：
//   ① **不许一簇一簇地蹦**：源一小撮一小撮地推，屏上要匀速吐 —— 一个 40ms 采样窗里不许整簇进来；
//   ② **不许为了平滑而吐得比源慢**：整体节奏要跟住源的速率（不然只是把「顿」换成「慢」）；
//   ③ **滞后有界**：手上的积压永远在 deadlineSec 秒内放完（安全阀；也是「收尾会跳一下」的幅度）。
// 真接线（DOM 上量出来的单帧蹦出 / 最长静止 / 滞后）由 e2e 的 smooth* 七键覆盖；
// 这里测的是**同一个函数**（从 app.js 里取真的那份，不是抄一份常量），外加把那三个契约跑成模拟。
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

// 与 test-live-think / test-eph-ui 同一套：vm + 宽松 DOM 桩，直调 app.js 顶层的函数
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
    performance: { now: () => 0 }, // 顶层只用到它算到货时间戳；单测里不走到那一步
  };
  sandbox.ContextGuard = require(path.join(__dirname, '..', 'src', 'renderer', 'context-guard.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.SmoothPace = require(path.join(__dirname, '..', 'src', 'renderer', 'smooth-pace.js')); // 同上（第二刀）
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
// SMOOTH_PACE 是顶层 const（词法绑定，不是 sandbox 的属性）→ 用 runInContext 取真的那份
const S = vm.runInContext('SMOOTH_PACE', ctx);
const rel = ctx.smoothRelease;
const FRAME = 16; // 60fps 的一帧

console.log('\n[组 1] 参数表本身的体检（这几个数就是手感，改一个都要重新量）');
{
  check('SMOOTH_PACE 存在且是对象', !!S && typeof S === 'object');
  check('起步速率比满速小得多（不是满速：第一簇按满速放掉 = 等于没平滑）',
    S.startRate > 0 && S.startRate * 4 < S.maxAnswer, S.startRate + ' vs ' + S.maxAnswer);
  check('下限低于起步速率（不然 minRate 会把起步顶掉）', S.minRate < S.startRate, [S.minRate, S.startRate]);
  check('滞后死线在 0.5~2 秒之间（这就是「用延迟换平滑」的那笔延迟）',
    S.deadlineSec >= 0.5 && S.deadlineSec <= 2, S.deadlineSec);
  check('正文满速沿用 1400 / 思考沿用 1200（改动不该顺手改泵速上限）',
    S.maxAnswer === 1400 && S.maxThink === 1200, [S.maxAnswer, S.maxThink]);
  check('EMA 系数在 (0,1] 内', S.emaAlpha > 0 && S.emaAlpha <= 1, S.emaAlpha);
}

console.log('\n[组 2] smoothRelease：逐条算术');
{
  check('没字可吐 → 0（不抛、也不记欠账）', rel(0, 50, 16, 0, 1400).n === 0 && rel(0, 50, 16, 0, 1400).acc === 0);
  check('帧长为 0 → 0（除零防线）', rel(100, 50, 0, 0, 1400).n === 0);
  // 还没估出速率（rate=0）→ 按 startRate 起步。但要注意**安全阀同时在跑**：
  // 积压超过 `startRate × deadlineSec`（45 字）时，`积压 / deadlineSec` 那一项会盖过起步速率 ——
  // 那是设计（宁可放快些，也不许把几千字攥在手里），所以这里分两档钉下来。
  // ⚠ 我第一版把这条写成 `rel(1000, 0, ...)`，期望 0、实测 16：就是被安全阀盖住了 ——
  //   期望错、代码没错（本仓第三次记同一形状：先怀疑用例，再怀疑行为）。
  check('rate=0 且积压很小（20 字）→ 一帧还吐不满一个（45 字/秒 × 16ms = 0.72）—— 不是满速的 22 个',
    rel(20, 0, FRAME, 0, 1400).n === 0, rel(20, 0, FRAME, 0, 1400));
  check('rate=0 且积压 300 字 → 安全阀接管：300 字/秒 × 16ms = 4 个（满速会是 22 个）',
    rel(300, 0, FRAME, 0, 1400).n === 4, rel(300, 0, FRAME, 0, 1400));
  // 90 字/秒 → 一帧 1.44 个字。avail 要取**小于「速率 × deadlineSec」**（这里 10 < 90），
  // 否则又是安全阀说话（同一个坑，第二次踩）。
  const a = rel(10, 90, FRAME, 0, 1400);
  const b = rel(10, 90, FRAME, a.acc, 1400);
  check('小数会攒：90 字/秒 的前两帧各吐 1 个、余额 0.44 → 0.88（每帧 floor 成 0 就永远吐不出来）',
    a.n === 1 && b.n === 1 && a.acc > 0.4 && a.acc < 0.5, [a, b]);
  check('攒的小数封在 1 以内（不然一次补吐一大截）', rel(500, 90, FRAME, 0.99, 1400).acc <= 1);
  check('一帧吐不满一个字时不许吐（没字可吐就别动）', rel(3, 5, FRAME, 0, 1400).n === 0, rel(3, 5, FRAME, 0, 1400));
  check('吐出去的永远不超过「手上还剩多少」', rel(1, 5000, 100, 0, 1400).n <= 1);
  check('满速上限：源估到 20000 字/秒、积压 5000 字 → 一帧也只吐 maxRate 那么多',
    rel(5000, 20000, 1000, 0, 1400).n === 1400, rel(5000, 20000, 1000, 0, 1400));
  // 下限（minRate）只在**积压很小**的时候看得见：积压一大就被安全阀接管了。
  // 这一档的量：源只 0.5 字/秒、手上剩 15 个字。没有下限的话这一帧吐 0 个（0.5×0.1 = 0.05 个字），
  // 屏上就是「一卡一卡地一个字都不动」；有下限则按 20 字/秒 走 → 100ms 里吐 2 个。
  check('下限：源估到 0.5 字/秒、手上只剩 15 个字时，仍按 minRate 吐 2 个（不是 0 个）',
    rel(15, 0.5, 100, 0, 1400).n === 2, rel(15, 0.5, 100, 0, 1400));
  check('安全阀：积压 5000 字 → 一帧按 deadline 秒摊完（5000/1s，但被 maxRate 封顶）',
    rel(5000, 10, 1000, 0, 1400).n === 1400);
  check('安全阀：积压 300 字、源只 10 字/秒 → 至少 300/deadlineSec 字/秒（不用等 30 秒）',
    rel(300, 10, 1000, 0, 100000).n === Math.round(300 / S.deadlineSec), rel(300, 10, 1000, 0, 100000));
  check('纯函数：不改入参（传对象进去也不动它）',
    (() => { const o = { k: 1 }; rel(10, 90, FRAME, 0, 1400); return o.k === 1; })());
}

console.log('\n[组 2b] noteArrival：只认「同一路、相邻两次」');
{
  const mk = () => ({ arrTs: 0, arrKind: '' });
  const st1 = mk();
  ctx.noteArrival(st1, 'answer', 10, 1000);
  check('第一次到货只记锚点，不出速率估计（没有「上一次」可比）', !st1.ansRate && st1.arrTs === 1000);
  ctx.noteArrival(st1, 'answer', 10, 1100); // 10 字 / 100ms = 100 字/秒
  check('第二次到货（同路）→ 估计 = 瞬时速率', Math.round(st1.ansRate) === 100, st1.ansRate);
  const st2 = mk();
  ctx.noteArrival(st2, 'think', 10, 1000);
  ctx.noteArrival(st2, 'answer', 10, 6000); // 换相位：中间 5 秒空档不算源的节奏
  check('换相位那次不算速率（思考吐完到正文第一个字之间可能空好几秒）', !st2.ansRate, st2.ansRate);
  const st3 = mk();
  ctx.noteArrival(st3, 'answer', 10, 1000);
  ctx.noteArrival(st3, 'answer', 10, 1002); // 2ms 之后又一批：同一批分包
  check('同一批分包（间隔 < minSampleMs）不更新估计', !st3.ansRate, st3.ansRate);
  const st4 = mk();
  ctx.noteArrival(st4, 'answer', 0, 1000);
  check('空 delta 不入账（不推进锚点）', st4.arrTs === 0, st4.arrTs);
  const st5 = mk();
  const before = st5.thinkRate;
  ctx.noteArrival(null, 'answer', 10, 1000);
  check('流对象为空不抛（事件可能在收尾之后才到）', before === st5.thinkRate);
}

// —— 模拟器：把节拍器关进一个「假的一帧一帧」里跑，看三个契约是否成立。
//    这是**同一个函数**在同一套常量下的行为，不是另抄一份规则。
function simulate(src, opts) {
  const o = opts || {};
  const maxRate = o.maxRate || 1400;
  let arrived = 0;
  let shown = 0;
  let acc = 0;
  let rate = 0;
  let lastArr = 0;
  let si = 0;
  const rels = [];
  let maxLag = 0;
  for (let t = FRAME; t <= 20000; t += FRAME) {
    while (si < src.length && src[si].t <= t) {
      const e = src[si++];
      arrived += e.n;
      // 与 app.js 的 noteArrival 同一套；这里直接算，省得造一个流对象
      if (lastArr) {
        const gap = e.t - lastArr;
        if (gap >= S.minSampleMs) {
          const inst = Math.min(maxRate, (e.n / gap) * 1000);
          rate = rate > 0 ? rate * (1 - S.emaAlpha) + inst * S.emaAlpha : inst;
        }
      }
      lastArr = e.t;
    }
    const avail = arrived - shown;
    if (avail > 0) {
      const r = rel(avail, rate, FRAME, acc, maxRate);
      acc = r.acc;
      if (r.n > 0) { shown += r.n; rels.push({ t, n: r.n }); }
    } else acc = 0;
    maxLag = Math.max(maxLag, arrived - shown);
  }
  let maxStall = 0;
  for (let i = 1; i < rels.length; i++) maxStall = Math.max(maxStall, rels[i].t - rels[i - 1].t);
  let maxBurst40 = 0; // 40ms 采样窗里最多多出几个字（与 e2e 同一把尺子）
  const buckets = new Map();
  for (const r of rels) {
    const b = Math.floor(r.t / 40);
    buckets.set(b, (buckets.get(b) || 0) + r.n);
  }
  for (const v of buckets.values()) maxBurst40 = Math.max(maxBurst40, v);
  const last = rels.length ? rels[rels.length - 1] : { t: 0 };
  return { maxStall, maxBurst40, maxLag, first: rels.length ? rels[0].t : -1, last: last.t, total: arrived, shown };
}

const srcChunky = (() => { const e = []; for (let i = 0; i < 10; i++) e.push({ t: 60 + i * 300, n: 23 }); return e; })();
const srcUniform = (() => { const e = []; for (let i = 0; i < 300; i++) e.push({ t: 60 + i * 25, n: 1 }); return e; })();
const srcBigFirst = (() => { const e = [{ t: 60, n: 400 }]; for (let i = 0; i < 20; i++) e.push({ t: 400 + i * 200, n: 10 }); return e; })();

console.log('\n[组 3] 契约一：分片源不许一簇一簇地蹦（这是用户说的「不流畅」的形状）');
{
  const r = simulate(srcChunky);
  check('一簇 23 字 / 300ms：40ms 窗里最多 8 个字（源一簇 23 字，按满速吐一窗就整簇进来）',
    r.maxBurst40 <= 8, r.maxBurst40);
  check('最长静止 ≤ 120ms（源 300ms 一簇）', r.maxStall <= 120, r.maxStall);
  check('全部字都吐出去了（不许吃掉尾巴）', r.shown === r.total, [r.shown, r.total]);
}

console.log('\n[组 3b] 契约一的反面：本来就匀的源不许被改坏（用户说顺的那条）');
{
  const r = simulate(srcUniform);
  check('1 字 / 25ms：40ms 窗里最多 2 个字（本来就一个一个来，平滑不该合成簇）',
    r.maxBurst40 <= 2, r.maxBurst40);
  check('最长静止 ≤ 80ms（源 25ms 一个字）', r.maxStall <= 80, r.maxStall);
  check('首字不延迟：仍然是源推出第一个字之后的一帧内出现（≤ 32ms）', r.first > 0 && r.first <= 60 + 32, r.first);
}

console.log('\n[组 4] 契约二：不许为了平滑把整体拖慢');
{
  const r = simulate(srcChunky);
  const srcSpan = srcChunky[srcChunky.length - 1].t - srcChunky[0].t; // 2700ms
  check('屏上走完这段字用的时间 ≈ 源推它的时间（偏差 ≤ 15%）',
    Math.abs((r.last - r.first) - srcSpan) <= srcSpan * 0.15, [(r.last - r.first), srcSpan]);
  check('收尾：最后一簇到货之后最多一个 deadline 秒内放完',
    r.last - srcChunky[srcChunky.length - 1].t <= S.deadlineSec * 1000 + FRAME * 2,
    r.last - srcChunky[srcChunky.length - 1].t);
}

console.log('\n[组 5] 契约三：滞后有界（一次性 400 字那种源也不许无限落后）');
{
  const r = simulate(srcBigFirst);
  const lastArr = srcBigFirst[srcBigFirst.length - 1].t; // 源最后一个字到的时刻
  // ⚠ 我第一版把这条写成「从开头算起的绝对时刻 ≤ 1.6s」—— 期望错：`r.last` 是**最后一个字吐出去的时刻**，
  //   该量的是「最后一簇到货之后还要放多久」。实测 1176ms（≈ 一个 deadline + 一簇的时间）：
  //   安全阀是 `积压 / deadlineSec`，积压按指数衰减（每秒 ÷ e），所以它不是一个硬死线，
  //   实际收尾 ≈ deadline 秒的量级。又一次「我的期望 ≠ 它的行为」。
  check('400 字一口气到达 → 收尾时手上的积压仍在一个 deadline 秒的量级内放完（不是攒着几分钟的字）',
    r.last - lastArr <= S.deadlineSec * 1000 + 400, [r.last - lastArr, lastArr]);
  check('且最终都吐完了', r.shown === r.total, [r.shown, r.total]);
  const r2 = simulate(srcChunky);
  check('分片源的积压不超过一簇多一点的量（≈ 23 字 × 2）', r2.maxLag <= 46, r2.maxLag);
  // 这条是设计里最要紧的性质，直接钉算术：R = max(源速率, 积压/deadlineSec) —— 积压一多，
  // 释放速率只会**更高**，所以积压永远会被追上（滞后有界不是靠调参，是靠这个式子）。
  const rateOnly = Math.floor((90 * FRAME) / 1000); // 积压很小时，一帧只按速率那一项吐
  const withBig = rel(4000, 90, FRAME, 0, 20000).n; // 积压 4000 字时，安全阀那一项在跑
  check('积压变大时释放速率只增不减（不然滞后会越攒越多）', withBig > rateOnly, [withBig, rateOnly]);
}

console.log('\nSMOOTH-PACE-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
