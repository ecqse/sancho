// test-attach.js — 附件统一入口（批次 22，清单第 12 条）的单测（纯 node：node test/test-attach.js）
//
// 一个文件测两件事（与 test-secrets.js 同一个理由：**规则的两半属于同一个单元**）：
//   A. 渲染层「该不该收 / 怎么说话」的纯函数（app.js 的 planAttach / formatBytes /
//      attachProblemLine / attachSummaryText）—— 靠 vm + DOM 桩加载 app.js 直调；
//   B. 主进程侧「一张不合格不牵连整批」的落盘编排（src/main/blobs.js 的 putPaths）—— 直接 require。
// 拆成两个文件的话，改「超限怎么说」时得记得同时改两边（磁盘那半决定界面那半的字段名），
// 而那正是它要防的分叉。真正的接线（拖放真能加进来、✕ 真的删干净）由 e2e 覆盖。
//
// 为什么这些判定值得单测（它们的错法全是「用户拿到的东西不对」，且都不报错）：
//   · 把 0 字节 / 超限的文件放进列表 → 主进程回一条失败，界面上多一张永远显示不出来的图；
//   · 挑错字段判「是不是图片」→ 剪贴板里的图（有时不带 MIME）被自己的规则挡在门外；
//   · 一次粘 5 张坏图 → 挨个 alert（模态，要连点 5 次），而不是一句话说完；
//   · 汇总里铺十个文件名 → 那条警告只有一行宽，等于什么都没说；
//   · putPaths 遇到坏文件就整批失败 → 前面几张的字节已经落盘了，界面却把它们一起丢掉（孤儿 + 界面骗人）。
const fs = require('fs');
const os = require('os');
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

/* ---------------- A. 渲染层纯函数（vm + 宽松 DOM 桩，与 test-ctx-menu.js 同一套）---------------- */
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
const plan = (list, opt) => ctx.planAttach(list, opt);
const fmt = (n) => ctx.formatBytes(n);
const line = (bad) => ctx.attachProblemLine(bad);
const sum = (list) => ctx.attachSummaryText(list);
const img = (name, size, type) => ({ name, size, type: type === undefined ? 'image/png' : type });

console.log('\n[组 A1] formatBytes：体积说人话');
{
  check('0 → 0 B（不显示 -1 B 这种谎话）', fmt(0) === '0 B', fmt(0));
  check('非数 / 负数 → 0 B', fmt(undefined) === '0 B' && fmt(-5) === '0 B' && fmt(NaN) === '0 B', [fmt(undefined), fmt(-5), fmt(NaN)]);
  check('321 → 321 B', fmt(321) === '321 B', fmt(321));
  check('1024 → 1.0 KB（进位边界）', fmt(1024) === '1.0 KB', fmt(1024));
  check('1536 → 1.5 KB', fmt(1536) === '1.5 KB', fmt(1536));
  check('1048576 → 1.0 MB（进位边界）', fmt(1048576) === '1.0 MB', fmt(1048576));
  check('8MB → 8.0 MB（与主进程的 8MB 上限同一个数）', fmt(8 * 1024 * 1024) === '8.0 MB', fmt(8 * 1024 * 1024));
}

console.log('\n[组 A2] planAttach：该不该收');
{
  const two = plan([img('a.png', 100), img('b.png', 200)], { maxBytes: 8 * 1024 * 1024 });
  check('两张正常图 → 两张全收、没有不合格', two.ok.length === 2 && two.bad.length === 0, two.bad);

  const txt = plan([img('notes.txt', 10, 'text/plain')], { maxBytes: 8 * 1024 * 1024 });
  check('非图片 → 不收，理由是「不是图片」', txt.ok.length === 0 && txt.bad[0].why === '不是图片', txt);

  const big = plan([img('big.png', 9 * 1024 * 1024)], { maxBytes: 8 * 1024 * 1024 });
  check('超限 → 不收，理由带「超过 8MB」', big.ok.length === 0 && big.bad[0].why === '超过 8MB', big);

  const zero = plan([img('empty.png', 0)], { maxBytes: 8 * 1024 * 1024 });
  check('0 字节 → 不收（主进程也会以「空的图片数据」拒收，先说清楚）', zero.ok.length === 0 && zero.bad[0].why === '空文件', zero);

  const noType = plan([img('shot.png', 100, '')], { maxBytes: 8 * 1024 * 1024 });
  check('没有 MIME（剪贴板常见）→ **放行**，真正的格式交给主进程按文件头认', noType.ok.length === 1 && noType.bad.length === 0, noType);

  const mixed = plan([img('ok1.png', 10), img('bad.txt', 10, 'text/plain'), img('ok2.png', 10)], { maxBytes: 8 * 1024 * 1024 });
  check('混着来：合格的两个都收，且**顺序不变**', mixed.ok.map((f) => f.name).join(',') === 'ok1.png,ok2.png', mixed.ok.map((f) => f.name));

  const noLimit = plan([img('huge.png', 99 * 1024 * 1024)], { maxBytes: 0 });
  check('上限没下发（0）= 不限体积，只查类型与空文件', noLimit.ok.length === 1 && noLimit.bad.length === 0, noLimit);

  const junk = plan([null, undefined], { maxBytes: 8 * 1024 * 1024 });
  check('入参缺字段不炸：兜底成「剪贴板图片」+ 按空文件拒', junk.ok.length === 0 && junk.bad.length === 2 && junk.bad[0].name === '剪贴板图片', junk);

  const none = plan([], { maxBytes: 8 * 1024 * 1024 });
  check('空入参 → {ok:[],bad:[]}', none.ok.length === 0 && none.bad.length === 0, none);
}

console.log('\n[组 A3] attachProblemLine：一句话说清');
{
  check('没有不合格 → 空串（调用方据此**什么都不显示**）', line([]) === '' && line(null) === '', [line([]), line(null)]);
  const one = line([{ name: 'notes.txt', why: '不是图片' }]);
  check('非图片那条要说「不是图片」，并给出正路（放进工作目录 / read_file）',
    /不是图片/.test(one) && /read_file/.test(one), one);
  const big = line([{ name: 'big.png', why: '超过 8MB' }]);
  check('只说超限时**不提**「只收图片」（不要顺带说无关的话）', /超过 8MB/.test(big) && !/只收图片/.test(big), big);
  const many = line([1, 2, 3, 4, 5].map((i) => ({ name: 'p' + i + '.txt', why: '不是图片' })));
  check('五个名字只点前三个，其余报个数（那条警告只有一行宽）',
    /p1\.txt/.test(many) && /p3\.txt/.test(many) && !/p4\.txt/.test(many) && /等 5 个/.test(many), many);
  const noName = line([{ why: '不是图片' }]);
  check('缺 name 也不出现 undefined 字样', /附件（不是图片）/.test(noName), noName);
}

console.log('\n[组 A4] attachSummaryText：一共几个 · 多大');
{
  check('一个附件 → 空串（title 里已经写着名字与体积，再来一行是噪音）',
    sum([{ name: 'a.png', bytes: 100 }]) === '', sum([{ name: 'a.png', bytes: 100 }]));
  check('一个都没有 → 空串', sum([]) === '', sum([]));
  check('两个 → 「2 个附件 · 2.0 KB」（带合计体积）',
    sum([{ bytes: 1024 }, { bytes: 1024 }]) === '2 个附件 · 2.0 KB', sum([{ bytes: 1024 }, { bytes: 1024 }]));
  check('体积未知时只报个数（不糊一个假数字上去）', sum([{}, {}]) === '2 个附件', sum([{}, {}]));
  check('一个是 dataUrl 过来的（没有 bytes）也不炸：只报个数',
    sum([{ bytes: 1024 }, {}]) === '2 个附件 · 1.0 KB', sum([{ bytes: 1024 }, {}]));
}

/* ---------------- B. 主进程侧 putPaths（真落盘，全程在临时目录里）---------------- */
console.log('\n[组 B] blobs.putPaths：一张不合格不牵连整批');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-attach-'));
try {
  const B = require('../src/main/blobs');
  B.init(tmp);
  // 1x1 PNG（与 e2e 用的是同一串，保证是真能过文件头识别的图）
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const p1 = path.join(tmp, 'ok1.png');
  const p2 = path.join(tmp, 'big.png');
  const p3 = path.join(tmp, 'ok2.png');
  const p4 = path.join(tmp, 'notanimage.txt');
  const p5 = path.join(tmp, 'ghost.png'); // 根本不存在
  fs.writeFileSync(p1, png);
  fs.writeFileSync(p2, Buffer.alloc(B.MAX_IMAGE_BYTES + 1, 7)); // 超限：只比上限多 1 字节
  fs.writeFileSync(p3, png); // 与 p1 同内容
  fs.writeFileSync(p4, Buffer.from('这不是图片', 'utf8'));

  const r = B.putPaths([p1, p2, p4, p5, p3], {});
  // 5 张进来：2 张合格（第 1、第 5，且同内容）、3 张不合格
  check('合格的两张都在（第 1 张与第 5 张同内容，各成一条）',
    r.ok.length === 2 && r.ok[0].name === 'ok1.png' && r.ok[1].name === 'ok2.png', r.ok.map((x) => x.name));
  check('不合格的三张逐条报出，且**顺序与入参一致**',
    r.failed.map((x) => x.name).join(',') === 'big.png,notanimage.txt,ghost.png', r.failed);
  check('超限那条说的是「超过 8MB」（体积话术与渲染层同一句）', r.failed[0].error === '超过 8MB', r.failed[0]);
  check('格式不认识的那条说清只支持哪四种', /只支持 PNG/.test(r.failed[1].error), r.failed[1]);
  check('读不到的文件单独成一条（statSync 抛错被吃掉，不整批炸）', /读不到这个文件/.test(r.failed[2].error), r.failed[2]);
  check('第 1、2 条拿到同一个 hash（同内容去重是存储层的事，按钮照样收两次）',
    !!r.ok[0].ref && !!r.ok[1].ref && r.ok[0].ref.hash === r.ok[1].ref.hash, r.ok.map((x) => x.ref && x.ref.hash.slice(0, 8)));
  check('每条都带 bytes（界面要显示「多大」）', r.ok[0].bytes === png.length && r.ok[1].bytes === png.length, [r.ok[0].bytes, png.length]);

  const ri = B.putPaths([p1], { inline: true });
  check('inline（临时会话）：只回 dataUrl、**不写盘**、不带 ref',
    ri.ok.length === 1 && !ri.ok[0].ref && /^data:image\/png;base64,/.test(ri.ok[0].dataUrl), ri.ok[0] && Object.keys(ri.ok[0]));

  const empty = B.putPaths([], {});
  check('空入参 → 两个空数组（不抛）', empty.ok.length === 0 && empty.failed.length === 0, empty);

  const before = B.stats().count;
  B.putPaths([p1, p3], {});
  check('同内容再进一批不新增文件（sha256 命名天然去重）', B.stats().count === before, [before, B.stats().count]);
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log('\nATTACH-TEST pass=' + pass + ' fail=' + fail);
// 与 test-blobs.js 同一条纪律：用 exitCode 而不是 process.exit()（纯 node、没有未关闭的句柄，
// 自然退出会把 stdout 刷干净；红行已经同时写了 stderr）。
process.exitCode = fail ? 1 : 0;
