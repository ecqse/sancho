// tools/check-codemap.js — 文档锚点体检（纯 node，无需 electron）
//   A) CODEMAP.md 的「符号 行号」索引：符号须出现在该行号 ±20 行内
//   A2) 同一批锚点的**定义漂移**：符号有顶层定义时，行号须落在定义行 ±20 内（或精确指向一行提到它的代码）
//       —— A 段的 nearAny 认注释/调用点/子串，对漂移不敏感，A2 是它的补丁（见段内注释）
//   A3) A 段正则**一个字符都匹配不到**的两类锚点：区间 `标签 A-B` 与反引号名字 `` `X` N ``
//       —— 各有实锤漂着（visionCaps 差 159 行、`dialog .hint.err` 差 73、区间「隐私与本地数据」指错区块）
//   A4) styles.css 分节索引的锚点：按证据表（tools/codemap-style-evidence.js）核验特征串命中的第一行
//       —— 这节既无定义可依（A2 管不到）、也不是区间/反引号形状（A3 管不到），实测 26 条里 24 条是错的（偏移 1~59 行、16 条在 9~14 这带）
//   B) HANDOFF.md 的「app.js/styles.css ~N」引用：同一行里提到的符号，其定义体必须包含 N
//      （样式类引用没有符号可依，用 HINTS 里的「稳定性特征串」兜底：特征串必须落在 N ±20 行内）
//   C) HANDOFF 的关键节标题唯一性（整篇重复粘贴过一回，就是靠这条抓出来的）
//   D) CODEMAP 「高频陷阱」区的 `符号（行号）` 锚点（此前完全没有守卫：整批漂了 ~145 行也没人发现）
//   E) CODEMAP 结构性守卫：H1/H2 节标题唯一 + 文件规模声明（app.js/styles.css 的「N+ 行」）不许严重过期
//      + 文件清单每行的 `~N` + E4 陷阱编号 1..N 连续不重（编号是正文的引用地址，缺号会让引用指到别处）
//   F) 逆向守卫：app.js 的顶层函数不许漏在索引账外（A~E 只查「账上写了的」，账外的它看不见）
//   H) 逆向守卫：git 跟踪的 .js/.css/.html/.ps1 都必须在「文件清单」里有一行
//       —— E3 只验「表里已有的行，~N 对不对」，没人问「表里漏没漏文件」。实测 2026-09-18：
//       git 跟踪 64 个代码文件、表里只登记 49 个，漏掉的 15 个里有两个是 ipc.js / chat-service.js
//       真 require 的产品模块（fresh.js / stream-log.js）、5 个是 npm test 真跑的入口，E 段全绿
//   G) 逆向守卫：「IPC 通道速查」节 —— preload.js 暴露的通道不许漏在账外，节里写过的通道不许已改名。
//      这一节此前**没有任何守卫**（别的段的 section 边界拿它当结束标记用，却从不看内容），
//      实测 2026-09：preload 有 34 个通道、这节只写了 29 个（隐私批次 8 加的 5 个全没提），A~F 全绿
// 用法：node tools/check-codemap.js       非零退出 = 有锚点漂了，改文档或改 HINTS 后重跑
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process'); // H 段要问 git「这个仓库里到底有哪些文件」
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').split('\n');
const CODEMAP_PATH = process.argv[2] || 'CODEMAP.md'; // 便于拿副本做「故意写错」的自检
// 内部开发文档不随仓库公开（2026-12 拍板，见 .gitignore）：公开克隆里没有 CODEMAP/HANDOFF，
// 体检无从谈起 —— 明说 SKIP 并 exit 0，不许 ENOENT 崩溃，也不许假装检查过（陷阱 53 的形状）。
if (!fs.existsSync(path.join(root, CODEMAP_PATH)) || !fs.existsSync(path.join(root, 'HANDOFF.md'))) {
  console.log('SKIP: CODEMAP.md / HANDOFF.md 不在（内部开发文档不入库，公开克隆属正常）——锚点体检跳过');
  process.exit(0);
}
const md = read(CODEMAP_PATH);
const handoff = read('HANDOFF.md');
const app = read('src/renderer/app.js');
const css = read('src/renderer/styles.css');
const preload = read('src/preload/preload.js'); // G 段：preload 才是「对外暴露了哪些 IPC 通道」的权威
const ipcSrc = read('src/main/ipc.js');
const files = { 'app.js': app, 'styles.css': css };

const TOL = 20;
const TOL_STYLE = 5; // A4 专用：样式分节索引比「定义行」松一点，留给「指注释还是指首条规则」的选择
const SKIP = new Set(['getter', 'clamp', 'keys', 'tokens', 'api', 'ctx', 'vs', 'opacity', 'js', 'e', 'g']);
// 样式类引用的兜底：行号附近必须能找到这个特征串（特征串是该样式块里最稳的东西）
const HINTS = [
  { file: 'styles.css', num: 1488, must: '#composer-model {' }, // … → 1463 → 1488：2026-12 顶带回归修复（no-msgs 判据 + left 让位注释）后真值；跟着 HANDOFF 一起改
  { file: 'styles.css', num: 1628, must: '.choices-box {' }, // … → 1603 → 1628：同上一格；证据指 .choices-box 本体（counter-reset 所在行）；跟着 HANDOFF 一起改
  { file: 'styles.css', num: 701, must: '40px' },
  { file: 'styles.css', num: 692, must: '6vh' },
  { file: 'styles.css', num: 1059, must: 'focus-visible' },
];
// 区间锚点（`标签 A-B`）的证据表：A3 a 段要求**证据落在起点 ±TOL 内** —— 这份文档里的区间
// 都是以「分节注释 / 首条规则 = 起点」记的，证据串取那一段里最不可能搬家的东西。
// 为什么必须成表：区间是「一段范围」的主张，验不了终点（见陷阱 48 的诚实边界），
// 至少要能把「起点是不是那个东西开始的地方」钉住；表里没有的标签一律报错，宁可在新增时被拦一次。
const RANGE_EVIDENCE = [
  { label: '上下文护栏', must: '上下文护栏' },        // app.js：分节注释就在起点上
  { label: '消息级模型盖章', must: '消息级模型盖章' }, // app.js：同上（finalizeStream 里那段三态注释）
  { label: '设计变量', must: ':root' },               // styles.css：区间 = :root 变量块（1-3 是文件头注释）
  { label: '隐私与本地数据', must: '#settings-data' }, // styles.css：#settings-data 折叠卡那段几何
];

let bad = 0;
const problems = [];

function section(from, to) {
  const a = md.findIndex((l) => l.includes(from));
  const b = md.findIndex((l) => l.includes(to));
  return { a, b };
}
function nearAny(sym, lines, num) {
  for (let i = Math.max(0, num - TOL - 1); i < Math.min(lines.length, num + TOL); i++) if (lines[i].includes(sym)) return true;
  return false;
}
function closest(sym, lines, num) {
  let best = 0;
  let dist = Infinity;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(sym) && Math.abs(i + 1 - num) < dist) { dist = Math.abs(i + 1 - num); best = i + 1; }
  }
  return best;
}

/* ---- A) CODEMAP 索引 ---- */
let checked = 0;
for (const [file, [from, to]] of Object.entries({ 'app.js': ['## app.js 功能索引', '## styles.css 分节索引'], 'styles.css': ['## styles.css 分节索引', '## IPC 通道速查'] })) {
  const { a, b } = section(from, to);
  const lines = files[file];
  for (let i = a; i < b; i++) {
    const text = md[i];
    const re = /(?<![\w-])([A-Za-z_][A-Za-z0-9_-]{2,})[ ]+(\d{1,4})(?![0-9])/g;
    let m;
    while ((m = re.exec(text))) {
      const sym = m[1];
      const num = parseInt(m[2], 10);
      if (SKIP.has(sym) || num < 1 || /\.js$/.test(sym)) continue;
      checked++;
      if (!nearAny(sym, lines, num)) {
        bad++;
        problems.push(`CODEMAP(${CODEMAP_PATH}):${i + 1}  ${file}  '${sym}' 写 ${num}，实际在 ${closest(sym, lines, num)}`);
      }
    }
  }
}

/* ---- A2) 定义漂移：索引里的行号必须真落在「那个东西」上 ---- */
// 为什么单列一段：A 段的判据是 nearAny = 该行号 ±20 行内**出现过**这个符号。
// 「出现过」包括注释、调用点、甚至别的名字里的子串（`bind 3633` 就是被同区的 bindPricingRow 蒙过去的）
// → A 段对漂移几乎不敏感。实锤（2026-09 修）：索引 91/93/96 三行上 18 条锚点的**定义行**
// 漂了 +24~+147 行（renderDataSummary 3150→3297、setDataStatus 3149→3289、finalizeStream 2320→2456），
// A 段全程 PASS。A2 补上这条：
//   · 符号在 app.js 里有**顶层定义**时 → 行号须落在定义行 ±TOL 内，
//     **或者精确指向一行真的提到该符号的代码**（调用点锚点：「事件绑定」段里那些「在 bind() 哪一行绑的」，
//     按设计**不**改成定义行 —— 见 tools/fix-codemap-lines.js 的纪律②）；
//   · 没有顶层定义的符号（onThink 这类 window.api 注册、CSS 类名）A2 不 claim，仍归 A 段的宽判据。
// 覆盖两处：功能索引（`符号 1234`）与「高频陷阱」区（`符号（1234）`）—— 后者的 D 段同样是「附近出现过」判据。
let defChecked = 0;
let defBad = 0;
{
  const topDefs = new Map();
  const declRe2 = /^(?:async function|function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/;
  for (let i = 0; i < app.length; i++) {
    const m = declRe2.exec(app[i]);
    if (m && !topDefs.has(m[1])) topDefs.set(m[1], i + 1);
  }
  // 两处都要查：功能索引（`符号 1234`）与「高频陷阱」区（`符号（1234）`）。
  // 陷阱区那一节是「改前必读」，最该准，而 D 段与 A 段一样只验「附近出现过」——
  // 实测 trap 7 的 4 个锚点漂了 +24~+56 行，D 段照样全绿。
  const ranges = [
    { from: md.findIndex((l) => l.includes('## app.js 功能索引')), to: md.findIndex((l) => l.includes('## styles.css 分节索引')), re: /(?<![\w-])([A-Za-z_][A-Za-z0-9_-]{2,})[ ]+(\d{1,4})(?![0-9])/g },
    { from: md.findIndex((l) => l.includes('## 高频陷阱')), to: md.length, re: /([A-Za-z_$][\w$]{2,})(?:\(\))?（(\d{1,4})/g },
  ];
  for (const { from, to, re } of ranges) {
    if (from < 0 || to < from) continue;
    for (let i = from; i < to; i++) {
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(md[i]))) {
        const sym = m[1];
        const num = parseInt(m[2], 10);
        if (SKIP.has(sym) || num < 1 || /\.js$/.test(sym)) continue;
        const d = topDefs.get(sym);
        if (!d) continue;
        defChecked++;
        if (Math.abs(d - num) <= TOL) continue;
        if ((app[num - 1] || '').includes(sym)) continue; // 调用点锚点：精确落在提到它的那一行
        defBad++;
        bad++;
        problems.push(`CODEMAP:${i + 1}  ${sym} 写 ${num}，定义在 ${d}（差 ${d - num}）；第 ${num} 行是 ${(app[num - 1] || '').trim().slice(0, 56)}`);
      }
    }
  }
}

/* ---- A3) A 段正则看不见的两类锚点：区间 `标签 A-B` 与反引号名字 `X` N ---- */
// 为什么单列一段：A/A2 的判据都建立在「`[A-Za-z_]…` + 空格 + 数字」这个形状上，而这份文档里
// 还有两类锚点这个正则**一个字符都匹配不到**：
//   ① 区间 `标签 A-B`（如 `上下文护栏 2090-2302`）：前面是中文标签，且连字符会让 A 段的
//      `(?![0-9])` 后续前瞻直接跳过；
//   ② 反引号名字 `` `X` N ``（如 `` `visionCaps` 1633 ``、`` `dialog .hint.err` 1610 ``）：
//      名字后面紧跟的是反引号而不是空格。
// 实锤（2026-09 补这段时，A/A2/D/E/F 五段全程 PASS，这四处在账上静默漂着）：
//   · `` `visionCaps` 1474`` / `` `declaredVision` 1479`` 指的是两个真函数，实际在 1633 / 1641（差 159）；
//   · `` `dialog .hint.err` 1683`` 实际在 1610（差 73）—— 照文档跳过去会读到 Provider 下拉的样式；
//   · 区间 `隐私与本地数据 1664-1720` 落在 styles.css 的 Provider 下拉几何里，
//     真正的 `.data-*` 块与 `#settings-data` 几何在 1511-1588（差 ~85~130）。
// 判据（两半都不做模糊猜测）：
//   · 区间：起点必须落在标签上（证据串落在起点 ±TOL 内），证据来自 RANGE_EVIDENCE；
//     表里没有这个标签 → 报「没进证据表」，逼新增区间时把证据一起交代；
//   · 反引号名字：证据就是那个名字本身（字面量），必须落在行号 ±TOL 内；
//   · **「中文标签 数字」形状故意不 claim**：同形状里散文与真锚点混在一起（`见陷阱 32`、`最近 3 轮`、
//     `缺则 0`、`工具卡片 508`），没有可靠证据可依 —— 只在概要里报条数，
//     免得「0 个问题」看起来像「这一类都查过了」。
// 扫描范围：功能索引 + 分节索引两节（锚点住的地方），**不扫全篇散文** —— 正文里的日期、尺寸不是锚点。
let rangeChecked = 0;
let rangeBad = 0;
let tickChecked = 0;
let tickBad = 0;
let labelAnchors = 0;
{
  const SECS = [
    { file: 'app.js', from: '## app.js 功能索引', to: '## styles.css 分节索引' },
    { file: 'styles.css', from: '## styles.css 分节索引', to: '## IPC 通道速查' },
  ];
  const lit = (s) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const within = (needle, lines, num) => {
    const re = lit(needle);
    for (let k = Math.max(0, num - TOL - 1); k < Math.min(lines.length, num + TOL); k++) if (re.test(lines[k])) return true;
    return false;
  };
  const nearestIn = (needle, lines, num) => {
    const re = lit(needle);
    let best = 0;
    let dist = Infinity;
    for (let k = 0; k < lines.length; k++) {
      if (re.test(lines[k]) && Math.abs(k + 1 - num) < dist) { dist = Math.abs(k + 1 - num); best = k + 1; }
    }
    return best || '(全篇找不到)';
  };
  for (const { file, from, to } of SECS) {
    const a = md.findIndex((l) => l.includes(from));
    const b = md.findIndex((l) => l.includes(to));
    if (a < 0 || b < a) continue;
    const lines = files[file];
    for (let i = a; i < b; i++) {
      let m;
      // ① 区间 `标签 A-B`
      const re1 = /([\u4e00-\u9fff][\u4e00-\u9fff\w./-]*?)\s~?(\d{1,5})-(\d{1,5})(?![\d-])/g;
      while ((m = re1.exec(md[i]))) {
        const label = m[1];
        const start = parseInt(m[2], 10);
        const end = parseInt(m[3], 10);
        rangeChecked++;
        if (end < start || end > lines.length) {
          rangeBad++;
          bad++;
          problems.push(`CODEMAP:${i + 1}  区间「${label} ${start}-${end}」本身不成立（须 起点 ≤ 终点 ≤ ${file} 的 ${lines.length} 行）`);
          continue;
        }
        const ev = RANGE_EVIDENCE.find((r) => r.label === label);
        if (!ev) {
          rangeBad++;
          bad++;
          problems.push(`CODEMAP:${i + 1}  区间「${label} ${start}-${end}」没进 RANGE_EVIDENCE —— 新增区间请把「起点必须命中的证据串」一起补上，否则它无人管、只会静默漂`);
          continue;
        }
        if (!within(ev.must, lines, start)) {
          rangeBad++;
          bad++;
          problems.push(`CODEMAP:${i + 1}  区间「${label} ${start}-${end}」的起点不在标签上：第 ${start}±${TOL} 行里找不到「${ev.must}」，${file} 里最近的一处在 ${nearestIn(ev.must, lines, start)}`);
        }
      }
      // ② 反引号名字 `X` N
      const re2 = /`([^`\n]+)`[ ]+~?(\d{1,5})(?![\d-])/g;
      while ((m = re2.exec(md[i]))) {
        const name = m[1].trim();
        const num = parseInt(m[2], 10);
        if (num < 1 || /^\d+$/.test(name)) continue; // 纯数字（版本号、轮数）不是锚点
        tickChecked++;
        if (!within(name, lines, num)) {
          tickBad++;
          bad++;
          problems.push(`CODEMAP:${i + 1}  \`${name}\` 写 ${num}，${file} 里最近的一处在 ${nearestIn(name, lines, num)}`);
        }
      }
      // ③ 「中文标签 数字」：只计数（理由见段首注释）
      const re3 = /([\u4e00-\u9fff][\u4e00-\u9fff\w./-]*?)\s~?(\d{1,5})(?![\d-])/g;
      while (re3.exec(md[i])) labelAnchors++;
    }
  }
}

/* ---- A4) styles.css 分节索引：按证据表核验（A/A2 的宽判据与 A3 都管不到这一节） ---- */
// 为什么单列一段：这一节的锚点是「东西 → 行号」—— 没有函数定义可依（A2 管不到）、
// 不是区间/反引号形状（A3 管不到），A 段又只要求「±20 行内**出现过**那个名字」。
// 实测（2026-09）：26 条锚点里 **24 条**是错的（偏移 1~59 行，其中 16 条落在 9~14 这条窄带、20 条在 5~20 之间 = 几轮编辑累积），
// 照它跳过去落在**别的分节**的属性行上（图片大图 1682 是 Provider 下拉的 color、输入区 804 是上一条规则的 align-items、
// 工具确认条 1103 整个落进选项芯片的块里）。
// 判据 = 证据表（tools/codemap-style-evidence.js，与 fix-codemap-lines 共用一份，不抄两套）：
//   每条锚点的特征正则**命中的第一行**就是它该指的那一行，容差 ±TOL_STYLE。
// 表里没有的锚点只计数（`~137` 这种近似值、以及由 A3 管的区间）—— **不当成「这一节都查过了」**。
let styleChecked = 0;
let styleBad = 0;
let styleMissingAnchor = 0;
let styleUnlisted = 0;
let styleTableSize = 0;
{
  const { a, b } = section('## styles.css 分节索引', '## IPC 通道速查');
  if (a >= 0 && b > a) {
    const TABLE = require('./codemap-style-evidence.js');
    styleTableSize = TABLE.length;
    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const firstHit = (must) => {
      const re = new RegExp(must);
      for (let k = 0; k < css.length; k++) if (re.test(css[k])) return k + 1;
      return 0;
    };
    const covered = new Set();
    for (const e of TABLE) {
      const re = new RegExp(escapeRe(e.label) + '[ ]+~?(\\d{1,5})(?![\\d-])', 'g');
      const real = firstHit(e.must);
      let hits = 0;
      for (let i = a; i < b; i++) {
        let m;
        while ((m = re.exec(md[i]))) {
          hits++;
          styleChecked++;
          covered.add(m[0].replace('~', ''));
          if (!real) {
            styleBad++;
            bad++;
            problems.push(`CODEMAP:${i + 1}  样式索引「${e.label}」的证据 ${e.must} 在 styles.css 里一行都命不中（证据表过期了，改表或改锚点）`);
            continue;
          }
          const declared = parseInt(m[1], 10);
          if (Math.abs(declared - real) > TOL_STYLE) {
            styleBad++;
            bad++;
            problems.push(`CODEMAP:${i + 1}  样式索引「${e.label}」写 ${declared}，按证据 ${e.must} 应在 ${real}（容差 ±${TOL_STYLE}）`);
          }
        }
      }
      if (!hits) {
        // 「表里有、文档里找不到这条锚点」：**只报数不判错** —— 这一节在夹具里可能只有一行，
        // 判错会让任何最小夹具满屏假红（和 F 段在最小夹具上必然非零是同一类现象）。真删了锚点
        // 想清表，看概要里那个数字。真正致命的是「证据串一行都命不中」（见上），那说明表和源码脱节了。
        styleMissingAnchor++;
      }
    }
    // 没进表的锚点：只报条数（近似值 / 区间 / 散文与锚点同形）。后缀重叠也算命中（`[hidden] 显式兜底 61`
    // 会被通用正则截成 `显式兜底 61`，但那是同一条）。
    const isCovered = (txt) => { for (const c of covered) if (c === txt || c.endsWith(txt)) return true; return false; };
    const gen = /(?:[\u4e00-\u9fff][\u4e00-\u9fff\w./-]*|[.#][A-Za-z][\w-]*)[ ]+~?(\d{1,5})(?![\d-])/g;
    for (let i = a; i < b; i++) {
      let m;
      while ((m = gen.exec(md[i]))) if (!isCovered(m[0])) styleUnlisted++;
    }
  }
}

/* ---- B) HANDOFF 引用 ---- */
// app.js 顶层符号的定义区间（定义行 → 下一个顶层定义）。
const defs = [];
const declRe = /^(?:async function|function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/;
for (let i = 0; i < app.length; i++) {
  const m = declRe.exec(app[i].replace(/^\s{0,2}/, ''));
  if (m && !/^\s/.test(app[i])) defs.push({ name: m[1], line: i + 1 });
}
for (let i = 0; i < defs.length; i++) defs[i].end = i + 1 < defs.length ? defs[i + 1].line - 1 : app.length;
const inBody = (name, num) => {
  const d = defs.find((x) => x.name === name);
  return !!d && num >= d.line - TOL && num <= d.end;
};

let refs = 0;
let hinted = 0;
for (let i = 0; i < handoff.length; i++) {
  const line = handoff[i];
  const re = /(app\.js|styles\.css)\s*~?\s*(\d{2,4})/g;
  let m;
  while ((m = re.exec(line))) {
    refs++;
    const file = m[1];
    const num = parseInt(m[2], 10);
    const before = ((handoff[i - 1] || '') + ' ' + line).slice(0, (handoff[i - 1] || '').length + 1 + m.index);
    const syms = (before.match(/[A-Za-z_$][A-Za-z0-9_$]{3,}/g) || []).filter((s) => !SKIP.has(s));
    const symOk = file === 'app.js' && syms.some((s) => inBody(s, num));
    const hint = HINTS.find((h) => h.file === file && h.num === num);
    const hintOk = !!hint && nearAny(hint.must, files[file], num);
    if (hint) hinted++;
    if (!symOk && !hintOk) {
      bad++;
      problems.push(`HANDOFF.md:${i + 1}  ${file}  ${num}  附近符号=${syms.slice(-2).join('/') || '(无)'}  实际位置=${syms.map((s) => { const d = defs.find((x) => x.name === s); return d ? s + '@' + d.line : ''; }).filter(Boolean).join(',') || closest(syms[syms.length - 1] || '', files[file], num)}`);
    }
  }
}

/* ---- C) 防重守卫：HANDOFF 的关键节标题必须「恰好出现一次」 ---- */
// 背景（a1ae233 那笔）：整篇 HANDOFF 被又贴了一份（旧 5..189 连同新段落），标题各出现两次，
// 而 A/B 两项锚点检查看的是「第一次出现」，照样通过 → 这里单独钉住唯一性，防同类整篇重复再犯。
const UNIQUE_HEADINGS = [
  '# Sancho 开发接续文档',
  '## 运行与测试',
  '## 架构速览',
  '## 已完成功能（勿重复造）',
  '## 待办优先级',
  '## 开发纪律（成本）',
];
let dupCheck = 0;
for (const h of UNIQUE_HEADINGS) {
  const n = handoff.filter((l) => l.trim() === h).length;
  dupCheck++;
  if (n !== 1) {
    bad++;
    problems.push(`HANDOFF.md 节标题「${h}」出现 ${n} 次（应为 1）——整篇重复粘贴的典型症状`);
  }
}

/* ---- D) CODEMAP「高频陷阱」区的 `符号（行号）` 锚点 ---- */
// 为什么单独一段：陷阱区写的是 syncProviderToFields（2441）这种「中文全角括号里的行号」，
// A 段的正则（符号 + 空格 + 数字）匹配不到。实锤代价：这一整批锚点漂了 ~145 行（2296 → 2441）
// 而检查器照样「全绿」——照文档跳过去会读到错误的函数体。
// 只认 `符号（数字` / `符号()（数字`：既有的「Electron 44.3.0」「>6 轮」这类普通数字不会被误判。
let trapChecked = 0;
const trapStart = md.findIndex((l) => l.includes('## 高频陷阱'));
if (trapStart < 0) {
  bad++;
  problems.push('CODEMAP 缺「## 高频陷阱（改前必读）」节（锚点守卫 D 无从执行）');
} else {
  for (let i = trapStart; i < md.length; i++) {
    const re = /([A-Za-z_$][\w$]{2,})(?:\(\))?（(\d{1,4})/g;
    let m;
    while ((m = re.exec(md[i]))) {
      const sym = m[1];
      const num = parseInt(m[2], 10);
      if (num < 1 || SKIP.has(sym)) continue;
      trapChecked++;
      if (!nearAny(sym, app, num) && !nearAny(sym, css, num)) {
        bad++;
        problems.push(`CODEMAP:${i + 1}  ${sym}（${num}）  实际 app.js:${closest(sym, app, num)} / styles.css:${closest(sym, css, num)}`);
      }
    }
  }
}

/* ---- E) CODEMAP 结构性守卫 ---- */
// E1 节标题唯一：整篇重复粘贴过一次（319 行里两份内容），HANDOFF 的 C 段是同款守卫，CODEMAP 此前没有。
//    重复粘贴的代价是「每个新会话必读的文件白付一倍 token」，而 A/B/D 三段看的是第一次出现，照样通过。
// E2 文件规模声明：使用规则里那句「app.js 3038+ 行」是省钱判断的依据（决定要不要整读），
//    漂太多就失去意义。宽容度：声明值落在 [实际×0.85, 实际] 内即可（允许代码增长而不必每笔都改文档）。
let structCheck = 0;
const UNIQUE_MD_HEADINGS = [
  '# Sancho 代码地图（供开发会话快速定位，替代整文件阅读）',
  '## 检索姿势',
  '## 文件清单',
  '## app.js 功能索引',
  '## styles.css 分节索引',
  '## IPC 通道速查',
  '## 高频陷阱',
];
for (const h of UNIQUE_MD_HEADINGS) {
  const n = md.filter((l) => l.startsWith(h)).length;
  structCheck++;
  if (n !== 1) {
    bad++;
    problems.push(`CODEMAP 节标题「${h}」出现 ${n} 次（应为 1）——整篇重复粘贴的典型症状`);
  }
}
for (let i = 0; i < md.length; i++) {
  const re = /(app\.js|styles\.css)\s+(\d{2,5})\+/g;
  let m;
  while ((m = re.exec(md[i]))) {
    const actual = files[m[1]].length; // 与文档里 ~行数 的口径一致（按行切分的长度）
    const claimed = parseInt(m[2], 10);
    structCheck++;
    if (claimed > actual || claimed < actual * 0.85) {
      bad++;
      problems.push(`CODEMAP:${i + 1}  ${m[1]} 声明「${claimed}+ 行」，实际 ${actual} 行（声明值应在 实际×0.85 ~ 实际 之间）`);
    }
  }
}
// E3 文件清单的 `~N`：整张表是「这个文件多大」的唯一出处，也是新会话估成本的依据
//    （「要不要整读」就靠它）。容差 max(12, 12%)：正常长十几行不必每笔改文档，
//    但漂过一成（实锤：blobs.js 写 250 实际 305、check-codemap 写 110 实际 206、tool-audit 写 830 实际 989）
//    就该拉平 —— 「行数级」这三个字得有点意义。
let sizeRows = 0;
{
  const { a, b } = section('## 文件清单', '## app.js 功能索引');
  for (let i = a; i < b; i++) {
    const m = /^\|\s*([^|]+?)\s*\|\s*~(\d+)\s*\|/.exec(md[i].replace(/\r$/, ''));
    if (!m) continue; // `~2.1KB` 这类非行数的行自动跳过（数字后面不是 ` |`）
    const f = m[1].trim();
    const claimed = parseInt(m[2], 10);
    let actual = null;
    try {
      // 「多少行」按编辑器口径（与 tools/fix-codemap-lines.js 同一份定义）：末行不以换行结尾时，那半行也算一行
      const l = fs.readFileSync(path.join(root, f), 'utf8').split('\n');
      actual = l[l.length - 1] === '' ? l.length - 1 : l.length;
    } catch {
      actual = null;
    }
    sizeRows++;
    structCheck++;
    if (actual === null) {
      // 内部文档行（2026-12 起不入库，见 .gitignore）：文件留在开发者盘上、但 worktree/公开克隆里没有。
      // 这不是「改名/删除」事故 —— 跳过不记红；其它路径读不到仍然红（防真删除无人报）。
      if (!/^(HANDOFF\.md|CODEMAP\.md|CHANGELOG-batches\.md|docs\/)/.test(f)) {
        bad++;
        problems.push(`CODEMAP:${i + 1}  清单行 ${f} 说 ~${claimed}，但按这个路径读不到文件（改名了？删了？）`);
      }
      continue;
    }
    const tol = Math.max(12, Math.round(actual * 0.12));
    if (Math.abs(claimed - actual) > tol) {
      bad++;
      problems.push(`CODEMAP:${i + 1}  ${f} 声明 ~${claimed}，实际 ${actual} 行（容差 ±${tol}）`);
    }
  }
}
// E4 陷阱编号：1..N 连续、严格递增、无重复。
//    这一区是「改前必读」，编号是它的**引用地址**（正文里到处都是「见陷阱 43」），
//    所以缺号/重号不是排版问题 —— 引用会静默指到别的东西上。与节标题唯一性同类：
//    整篇重复粘贴一次就会当场红（C 段就是这么抓到的）。只扫 `## 高频陷阱` 之后的行。
let trapNums = 0;
{
  const t = md.findIndex((l) => l.includes('## 高频陷阱'));
  const nums = [];
  for (let i = t; i >= 0 && i < md.length; i++) {
    const m = /^(\d+)\.\s/.exec(md[i]);
    if (m) nums.push(parseInt(m[1], 10));
  }
  trapNums = nums.length;
  structCheck++;
  if (nums.length) {
    const dup = [...new Set(nums.filter((n, i) => nums.indexOf(n) !== i))];
    const gaps = [];
    for (let n = Math.min(...nums); n <= Math.max(...nums); n++) if (!nums.includes(n)) gaps.push(n);
    const asc = nums.every((n, i) => i === 0 || n > nums[i - 1]);
    if (dup.length || gaps.length || !asc) {
      bad++;
      problems.push(`CODEMAP:${t + 1}  陷阱编号不连续/有重复（${nums.length} 条 ${nums[0]}..${nums[nums.length - 1]}`
        + `${dup.length ? '；重复 ' + dup.join(',') : ''}${gaps.length ? '；缺 ' + gaps.join(',') : ''}${asc ? '' : '；非递增'}）`);
    }
  }
}

/* ---- F) 逆向守卫：app.js 的顶层函数不许漏在账外 ---- */
// 为什么要有：A 段是**单向**的 —— 它只查「账上写了的符号」，账上没写的符号它看不见。
// 上一笔 UI 提交往 app.js 里加了 bindSettingsNav / openUsageDialog / renderPricingEditor 等函数，
// 索引一个字没提，A~E 五段照样全绿；下一个会话按符号 grep 只得到「文档里没有」，
// 于是那份「别再整读 app.js」的省钱承诺就落空了 —— 漏掉一整个功能，比某个行号漂 20 行贵得多。
// 判据（含三条刻意的宽松处）：
//   ① 只认**顶层**定义（缩进为 0 的行）；嵌套在函数里的内部函数不记账；
//   ② **整词出现在 CODEMAP.md 任意位置**即算「想过一遍」——不要求带行号，否则「文件清单」
//      那段里合理的顺带提及也会被打红；但只有真出现在文档里才可能被人 grep 到；
//   ③ 名字短于 3 个字符的（`$` 这类选择器别名）与状态/常量（`const state = {`）不进这份账：
//      它们是 grep 调用点的东西，不是「照文档跳过去」的落点 —— A 段同样有 3 字符下限。
// 代价：新增一个顶层函数就必须顺手在索引里给它一行（或至少提一句），否则红。
// 这正是要的：索引是「这份账没漏东西」的承诺，得有人替它守着。
let fnChecked = 0;
let fnMissed = 0;
const fnNames = [];
{
  const declRe2 = /^(?:async\s+function|function)\s+([A-Za-z_$][\w$]*)/;
  const arrowRe2 = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\()/;
  for (let i = 0; i < app.length; i++) {
    if (/^\s/.test(app[i])) continue; // 只看顶层
    const m = declRe2.exec(app[i]) || (arrowRe2.exec(app[i]) && /=>|function/.test(app[i]) ? arrowRe2.exec(app[i]) : null);
    if (!m || m[1].length < 3) continue;
    fnNames.push({ name: m[1], line: i + 1 });
  }
  fnChecked = fnNames.length;
  const mdText = md.join('\n');
  for (const d of fnNames) {
    if (!new RegExp('(?<![\\w$])' + d.name.replace(/\$/g, '\\$') + '(?![\\w$])').test(mdText)) {
      fnMissed++;
      bad++;
      problems.push(`CODEMAP 漏索引：app.js 顶层函数 ${d.name}（第 ${d.line} 行）在 CODEMAP.md 里一个字都没提`);
    }
  }
}

/* ---- G) 逆向守卫：preload 暴露的 IPC 通道不许漏在「IPC 通道速查」账外 ---- */
// 为什么要有：这一节此前**没有任何守卫** —— A / A2 / A4 的 section 边界都拿它当结束标记
// （`section('## styles.css 分节索引', '## IPC 通道速查')`），却从不看它里面的内容，E 段也不覆盖它。
// 于是它悄悄漂了：实测 2026-09，preload.js 暴露 34 个通道，这一节只写了 29 个 —— 隐私批次 8
// 新增的 5 个（`app:quit` / `blobs:as-data-url` / `data:clear-logs` / `data:clear-keys` / `data:clear-all`）
// 一个字都没提，而 A~F 六段全绿。与 F 段同形：漏掉一整条通道，比某个行号漂 20 行贵得多
// （下个会话按通道名 grep，只得到「文档里没有」）。判据两向，都不需要维护例外表：
//   ① 反向（漏记）：preload 里 invoke / on 的每个通道，都必须**整词**出现在这一节；
//   ② 正向（过期）：节里形如 `x:y` 的 token，只要前缀是**真通道前缀**，就必须是真通道 ——
//      抓「改了名、文档没跟着改」。`{ok:false}` / `{flashed:false}` 这类字面量的前缀不是真前缀，
//      所以被自动排除（选「前缀过滤」而不是「维护例外表」，就是为了不引入要人守的白名单）。
let ipcChecked = 0;
let ipcMissed = 0;
let ipcStale = 0;
{
  const grab = (src, re) => { const s = new Set(); let m; while ((m = re.exec(src))) s.add(m[1]); return s; };
  const preloadText = preload.join('\n');
  const preCh = new Set([
    ...grab(preloadText, /invoke\(\s*'([^']+)'/g),
    ...grab(preloadText, /\bon\(\s*'([^']+)'/g),
  ]);
  const known = new Set([...preCh, ...grab(ipcSrc.join('\n'), /ipcMain\.(?:handle|on)\(\s*'([^']+)'/g)]);
  const prefixes = new Set([...known].map((c) => c.split(':')[0]));
  const a = md.findIndex((l) => l.includes('## IPC 通道速查'));
  let b = md.length;
  for (let i = a + 1; i >= 0 && i < md.length; i++) if (md[i].startsWith('## ')) { b = i; break; } // 下一个 H2（不写死节名，夹具里也成立）
  if (a >= 0 && b > a) {
    const text = md.slice(a + 1, b).join('\n');
    const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const bound = (c) => new RegExp('(^|[^\\w:.-])' + escapeRe(c) + '(?![\\w:.-])');
    for (const c of preCh) {
      ipcChecked++;
      if (bound(c).test(text)) continue;
      ipcMissed++;
      bad++;
      problems.push(`CODEMAP:${a + 1}  IPC 通道速查漏了 preload 暴露的通道 ${c}`);
    }
    const tokRe = /\b([a-z][a-zA-Z0-9-]*:[a-zA-Z][a-zA-Z0-9-]*)\b/g;
    let m;
    while ((m = tokRe.exec(text))) {
      if (!prefixes.has(m[1].split(':')[0]) || known.has(m[1])) continue;
      ipcStale++;
      bad++;
      problems.push(`CODEMAP:${a + 1}  IPC 通道速查里的 ${m[1]} 在 preload.js / ipc.js 里找不到（改名了？）`);
    }
  }
}

/* ---- H) 逆向守卫：文件清单要装得下这个仓库的代码文件 ---- */
// 为什么要有：E3 只验「表里已经有的行，`~N` 对不对」，**没人问「表里漏没漏文件」** ——
// 这份账于是悄悄缩水。实测（2026-09-18，E 段全程 PASS 的同一时刻）：
//   git 跟踪的 `.js/.css/.html/.ps1` 有 64 个，表里只登记了 49 个；漏掉的 15 个里
//   · `src/main/fresh.js` / `src/main/stream-log.js` —— ipc.js 与 chat-service.js 真 `require` 的产品模块；
//   · `test-blobs-gc / test-reload / test-roundlimit / test-sse / test-title-timeout` —— `npm test` 真跑的 5 个入口；
//   · `restart.ps1` —— stream-log.js 的注释直接指着它（「主进程被外部强杀」那条成因）。
// 这份账的用途是「这个文件多大 / 要不要整读」，漏一行 = 那个文件在新会话眼里不存在：
// grep 不到它，也就不会有人去读它。与 F / G 同形 —— 漏掉一整个文件比某个行号漂 20 行贵得多。
// 判据：git 跟踪的每个 `.js/.css/.html/.ps1` 都必须有一条登记行。
// 为什么用 `git ls-files` 而不是遍历目录：让 `.gitignore` 当「什么算仓库里的文件」的**唯一**判据 ——
// `_*.js`（临时脚本）、`test/userdata-*`、`dist/`、`test/cherry-export/` 自动排除，
// 不用维护一张例外表（那正是这几段一直在避免的东西）。反向（登记行指向的文件不存在）已由 E3 管，不重复。
let fileRows = 0;
let filesMissed = 0;
let filesChecked = 0;
{
  const { a, b } = section('## 文件清单', '## app.js 功能索引');
  const rows = new Set();
  for (let i = a; i < b; i++) {
    const m = /^\|\s*([^|]+?)\s*\|/.exec(md[i].replace(/\r$/, ''));
    if (!m) continue;
    const p = m[1].trim().replace(/\\/g, '/');
    if (p === '文件' || /^-+$/.test(p)) continue; // 表头与 `|---|---|` 分隔行
    rows.add(p);
  }
  fileRows = rows.size;
  let tracked = null;
  try {
    tracked = execSync('git ls-files', { cwd: root, encoding: 'utf8' }).split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    tracked = null; // 没有 git（或不是仓库）→ 这一段的判据无源，如实报「跳过」而不是假绿
  }
  if (tracked) {
    for (const f of tracked.filter((f) => /\.(js|css|html|ps1)$/.test(f))) {
      filesChecked++;
      if (rows.has(f)) continue;
      filesMissed++;
      bad++;
      problems.push(`CODEMAP:${a + 1}  文件清单里没有 ${f}（git 跟踪着，但这份账上看不到它）`);
    }
  }
}

console.log(`A) CODEMAP 索引锚点 checked=${checked}`);
console.log(`A2) 定义漂移 顶层定义锚点 checked=${defChecked}（漂出 ±${TOL} 且不落在调用点上的 ${defBad}）`);
console.log(`A3) A 段看不见的锚点 区间 checked=${rangeChecked}（有问题 ${rangeBad}）+ 反引号 checked=${tickChecked}（有问题 ${tickBad}）`);
console.log(`    另有 ${labelAnchors} 条「中文标签 数字」形状无判据（散文与真锚点同形，靠人工；见陷阱 48）`);
console.log(`A4) styles 分节索引锚点 checked=${styleChecked}（漂 ${styleBad}；证据表 ${styleTableSize} 条，容差 ±${TOL_STYLE}）`);
if (styleMissingAnchor) console.log(`    证据表里另有 ${styleMissingAnchor} 条在这一节找不到对应锚点（删锚点时顺手清表）`);
console.log(`    另有 ${styleUnlisted} 条没进证据表（近似值 / 区间 / 散文同形，靠人工）`);
console.log(`B) HANDOFF 行号引用 refs=${refs}（其中样式类走 HINTS 兜底 ${hinted} 条）`);
console.log(`C) HANDOFF 节标题唯一性 guarded=${dupCheck}`);
console.log(`D) CODEMAP 陷阱区锚点 checked=${trapChecked}`);
console.log(`E) CODEMAP 结构 guarded=${structCheck}（节标题唯一 + app.js/styles.css 规模声明 + 文件清单 ${sizeRows} 行的 ~N + 陷阱编号 ${trapNums} 条）`);
console.log(`F) 逆向守卫 app.js 顶层函数 checked=${fnChecked}（漏索引 ${fnMissed}）`);
console.log(`G) 逆向守卫 IPC 通道 checked=${ipcChecked}（漏记 ${ipcMissed}；节里过期/拼错 ${ipcStale}）`);
console.log(`H) 逆向守卫 文件清单 ${filesChecked ? `checked=${filesChecked}（表行 ${fileRows}，漏 ${filesMissed}）` : '（跳过：读不到 git ls-files）'}`);
if (bad) {
  console.log('BAD=' + bad);
  for (const p of problems) console.log('  ' + p);
  process.exit(1);
}
console.log('ANCHOR CHECK PASS (bad=0)');
