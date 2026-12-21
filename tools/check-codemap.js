// tools/check-codemap.js — 文档体检（纯 node，无需 electron）
//
// 2026-12「行号锚点退役」（用户拍板，CODEMAP 陷阱 100）：行号是源码的派生量，任何一次插行
// 都要给整本 CODEMAP/HANDOFF 交对账税（实测一轮 110 处重算 + 十几处散文行号手工改，比核心
// 修复本身还贵）。定位改为**符号锚点**：文档只写符号名，定位靠 grep。因此旧的
// A/A2/A3/A4（CODEMAP 行号锚点）、B（HANDOFF 行号引用）、D（陷阱区行号）整体退役删除，
// HINTS / RANGE_EVIDENCE / codemap-style-evidence.js 三张「行号证据表」随之作废。
// **历史提交里的旧文档仍由 verify-commits 拿它那一版的检查器验**（worktree 物化，不受本次影响）。
//
// 留下的守卫（都不依赖行号，插行不再产生任何对账成本）：
//   I) 防回流：CODEMAP 锚点区（功能索引 / styles 分节索引 / 高频陷阱）不许再写行号锚点
//      —— `符号 N` / `` `X` N `` / `符号（N` / `标签 A-B` / `文件.js:N`。没有这道闸，
//      下一个会话顺手写回一个行号，税就回来了（迁移用 fix-codemap-lines --strip）。
//   C) HANDOFF 的关键节标题唯一性（整篇重复粘贴过一回，就是靠这条抓出来的）
//   E) CODEMAP 结构性守卫：H1/H2 节标题唯一 + 文件规模声明（app.js/styles.css 的「N+ 行」）不许严重过期
//      + 文件清单每行的 `~N`（这是「要不要整读」的成本依据，不是定位锚点，保留）
//      + E4 陷阱编号 1..N 连续不重（编号是正文的引用地址，缺号会让引用指到别处）
//   F) 逆向守卫：app.js 的顶层函数不许漏在索引账外（漏掉一整个功能比某个行号漂 20 行贵得多）
//   H) 逆向守卫：git 跟踪的 .js/.css/.html/.ps1 都必须在「文件清单」里有一行
//   G) 逆向守卫：「IPC 通道速查」节 —— preload.js 暴露的通道不许漏在账外，节里写过的通道不许已改名
//   J) 体积闸（2026-12 文档瘦身批次）：CODEMAP/HANDOFF 是「每个新会话必读」的瘦索引，
//      论证档案在 docs/notes/（默认不读，node tools/note.js 按需取段）。没有这道闸，
//      索引会一路把论证吸回来（实锤：瘦身前 CODEMAP 595KB / HANDOFF 450KB，读地图比整读
//      app.js 还贵，「替代整文件阅读」自相矛盾）。判据三条：总字节上限 + 单行字符上限
//      （防「一行一批次」——瘦身前清单单行几千字，read_file 的 32KB 分页闸在这种行上失效）。
//      超限的修法**不是调大上限**，是把论证迁 docs/notes/ 并在索引里留一句指针。
//   K) 盲区哨兵（2026-12 note.js 四修收尾）：docs/notes/ 档案 + CHANGELOG-batches.md 里
//      不许有超过 note.js 单段预算（6KB）的段 —— 超限段只能靠命中居中窗口补偿，
//      窗口外的内容对检索是盲区（陷阱 104/105）。段切分用 note-segments.js 真源
//      （与 note.js 同一份规则，闸门量的段 = 工具取的段）。超限的修法是**拆段**
//      （插空行/按子标记分组，内容逐字不动），不是调大窗口。
// 用法：node tools/check-codemap.js       非零退出 = 有问题，改文档后重跑
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process'); // H 段要问 git「这个仓库里到底有哪些文件」
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').split('\n');
const CODEMAP_PATH = process.argv[2] || 'CODEMAP.md'; // 便于拿副本做「故意写错」的自检
// 内部开发文档不随仓库公开（2026-12 拍板，见 .gitignore）：公开克隆里没有 CODEMAP/HANDOFF，
// 体检无从谈起 —— 明说 SKIP 并 exit 0，不许 ENOENT 崩溃，也不许假装检查过（陷阱 53 的形状）。
if (!fs.existsSync(path.join(root, CODEMAP_PATH)) || !fs.existsSync(path.join(root, 'HANDOFF.md'))) {
  console.log('SKIP: CODEMAP.md / HANDOFF.md 不在（内部开发文档不入库，公开克隆属正常）——文档体检跳过');
  process.exit(0);
}
const md = read(CODEMAP_PATH);
const handoff = read('HANDOFF.md');
const app = read('src/renderer/app.js');
const css = read('src/renderer/styles.css');
const preload = read('src/preload/preload.js'); // G 段：preload 才是「对外暴露了哪些 IPC 通道」的权威
const ipcSrc = read('src/main/ipc.js');
const files = { 'app.js': app, 'styles.css': css };

let bad = 0;
const problems = [];

function section(from, to) {
  const a = md.findIndex((l) => l.includes(from));
  const b = md.findIndex((l) => l.includes(to));
  return { a, b };
}

/* ---- I) 防回流：锚点区不许再写行号（符号锚点纪律的守卫） ---- */
// 判据按形状 + 所在节，与 fix-codemap-lines --strip 的删除形状一一对应：
//   · 功能索引节：`符号 N`（ASCII 名 + 空格 + 数字）/ `` `X` N `` / `符号（N`（含 `符号()（N`）
//   · styles 分节索引节：上面三种 + `标签 N` / `标签 ~N`（中文标签或 .class/#id）+ 区间 `标签 A-B`
//   · 陷阱区：`符号（N` / `符号()（N`
//   · 全文：`文件.js:N` 内联引用
// 刻意不 claim 的（与旧 A3 的诚实边界同一条）：功能索引/陷阱区里「中文标签 数字」的散文
// （`见陷阱 32` / `最近 3 轮` / `缺则 0`）—— 没有可靠判据，只在概要里报条数，别把「0 个问题」
// 读成「这一类都查过了」。版本号（`Electron 44.3.0` / `Chromium 111+`）由后缀前瞻排除。
let reflowChecked = 0;
let reflowBad = 0;
let labelAnchors = 0;
{
  const idxFrom = md.findIndex((l) => l.includes('## app.js 功能索引'));
  const styleFrom = md.findIndex((l) => l.includes('## styles.css 分节索引'));
  const ipcFrom = md.findIndex((l) => l.includes('## IPC 通道速查'));
  const trapFrom = md.findIndex((l) => l.includes('## 高频陷阱'));
  const idxTo = styleFrom > idxFrom ? styleFrom : md.length;
  const styleTo = ipcFrom > styleFrom ? ipcFrom : md.length;
  const hit = (i, what) => {
    reflowBad++;
    bad++;
    problems.push(`CODEMAP:${i + 1}  行号锚点回流：${what} —— 行号已退役（陷阱 100），删掉数字只留符号名（node tools/fix-codemap-lines.js --strip）`);
  };
  const scan = (from, to, res) => {
    if (from < 0) return;
    for (let i = from; i < to; i++) {
      for (const [re, tag] of res) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(md[i]))) { reflowChecked++; hit(i, `「${m[0]}」（${tag}）`); }
      }
    }
  };
  const symNum = [/(?<![\w-])([A-Za-z_][A-Za-z0-9_-]{2,})[ ]+(\d{1,5})(?![\d.+-])/g, '符号 行号'];
  const tickNum = [/`([^`\n]+)`[ ]+~?(\d{1,5})(?![\d.+-])/g, '`名字` 行号'];
  const parenNum = [/([A-Za-z_$][\w$]{2,})(?:\(\))?（(\d{1,5})(?=[，、）])/g, '符号（行号）'];
  // 括号里只有行号、后面没有说明的（`activeModel()（2209）`）：连括号一起算回流
  const parenOnly = [/([A-Za-z_$][\w$]{2,})(?:\(\))?（(\d{1,5})）/g, '符号（行号）空括号'];
  const bareNum = [/(?<![\w-])([A-Za-z_][A-Za-z0-9_-]{2,})[ ]+(\d{1,5})(?![\d.+-])/g, '符号 行号'];
  const rangeNum = [/(?<![\w-])([\u4e00-\u9fff][\u4e00-\u9fff\w./-]*?)[ ]+~?\d{1,5}-\d{1,5}(?![\d-])/g, '标签 区间 A-B'];
  const labelParen = [/(?<![\w-])([\u4e00-\u9fff][\u4e00-\u9fff\w./-]*?)[ ]+(\d{1,5})(?=（)/g, '标签 行号（'];
  const numEq = [/(?<![\w-])\d{1,5}(?= =)/g, '行号 = 说明'];
  scan(idxFrom, idxTo, [symNum, tickNum, parenNum, parenOnly, rangeNum, labelParen, numEq]);
  // styles 分节索引是散文与锚点混排（「清单第 7 条」「成功 4s」「批次 14」与真锚点同形）——
  // 中文标签形状只按证据表（codemap-style-evidence.js 的 label 白名单）claim，表外不猜；
  // ASCII 选择器 / 反引号名字 / `符号（N` / 区间 A-B 无歧义，照查。
  {
    const TABLE = require('./codemap-style-evidence.js');
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const labelRes = TABLE.map((e) => [new RegExp(esc(e.label) + '[ ]+~?(\\d{1,5})(?![\\d.+-])', 'g'), '标签 行号（证据表）']);
    scan(styleFrom, styleTo, [
      symNum, tickNum, parenNum,
      [/(?<![\w-])([.#][A-Za-z][\w-]*)[ ]+~?(\d{1,5})(?![\d.+-])/g, '选择器 行号'],
      [/([\u4e00-\u9fff][\u4e00-\u9fff\w./-]*?)\s~?(\d{1,5})-(\d{1,5})(?![\d-])/g, '区间 A-B'],
      ...labelRes,
    ]);
  }
  // 陷阱区：全角括号形状之外，散文里的 `符号 行号`（如「syncProviderToFields 4698，」）也认 ——
  // 这一区没有「工具卡片 508」那类 UI 散文锚点，ASCII 名+数字在这里只可能是行号。
  scan(trapFrom, md.length, [parenNum, parenOnly, bareNum]);
  // 功能索引/陷阱区的「中文标签 数字」：只计数（散文与真锚点同形，无判据）
  const labelRe = /([\u4e00-\u9fff][\u4e00-\u9fff\w./-]*?)\s~?(\d{1,5})(?![\d-])/g;
  for (const [from, to] of [[idxFrom, idxTo], [trapFrom, md.length]]) {
    if (from < 0) continue;
    for (let i = from; i < to; i++) { labelRe.lastIndex = 0; while (labelRe.exec(md[i])) labelAnchors++; }
  }
  // 全文的 `文件.js:行号` 内联引用（含文件清单 —— 那里也只该写路径）
  const fileLine = /([A-Za-z][\w-]*\.(?:js|css|html|ps1)):(\d{1,5})(?![\d])/g;
  for (let i = 0; i < md.length; i++) {
    fileLine.lastIndex = 0;
    let m;
    while ((m = fileLine.exec(md[i]))) { reflowChecked++; hit(i, `「${m[0]}」（文件:行号）`); }
  }
}

/* ---- C) 防重守卫：HANDOFF 的关键节标题必须「恰好出现一次」 ---- */
// 背景（a1ae233 那笔）：整篇 HANDOFF 被又贴了一份（旧 5..189 连同新段落），标题各出现两次，
// 而当时的锚点检查看的是「第一次出现」，照样通过 → 这里单独钉住唯一性，防同类整篇重复再犯。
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

/* ---- E) CODEMAP 结构性守卫 ---- */
// E1 节标题唯一：整篇重复粘贴过一次（319 行里两份内容），HANDOFF 的 C 段是同款守卫，CODEMAP 此前没有。
//    重复粘贴的代价是「每个新会话必读的文件白付一倍 token」。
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
//    但漂过一成就该拉平 —— 「行数级」这三个字得有点意义。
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
//    所以缺号/重号不是排版问题 —— 引用会静默指到别的东西上。只扫 `## 高频陷阱` 之后的行。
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
// 为什么要有：旧的锚点检查是**单向**的 —— 它只查「账上写了的符号」，账上没写的符号它看不见。
// 上一笔 UI 提交往 app.js 里加了 bindSettingsNav / openUsageDialog / renderPricingEditor 等函数，
// 索引一个字没提，其余段照样全绿；下一个会话按符号 grep 只得到「文档里没有」，
// 于是那份「别再整读 app.js」的省钱承诺就落空了 —— 漏掉一整个功能，比某个行号漂 20 行贵得多。
// 判据（含三条刻意的宽松处）：
//   ① 只认**顶层**定义（缩进为 0 的行）；嵌套在函数里的内部函数不记账；
//   ② **整词出现在 CODEMAP.md 任意位置**即算「想过一遍」——不要求带行号（行号已退役），
//      只有真出现在文档里才可能被人 grep 到；
//   ③ 名字短于 3 个字符的（`$` 这类选择器别名）与状态/常量（`const state = {`）不进这份账。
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
// 为什么要有：这一节此前**没有任何守卫** —— 旧 A/A2/A4 的 section 边界都拿它当结束标记
// （`section('## styles.css 分节索引', '## IPC 通道速查')`），却从不看它里面的内容，E 段也不覆盖它。
// 于是它悄悄漂了：实测 2026-09，preload.js 暴露 34 个通道，这一节只写了 29 个 —— 隐私批次 8
// 新增的 5 个（`app:quit` / `blobs:as-data-url` / `data:clear-logs` / `data:clear-keys` / `data:clear-all`）
// 一个字都没提，而其余段全绿。与 F 段同形：漏掉一整条通道，比某个行号漂 20 行贵得多。
// 判据两向，都不需要维护例外表：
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
// 这份账的用途是「这个文件多大 / 要不要整读」，漏一行 = 那个文件在新会话眼里不存在。
// 判据：git 跟踪的每个 `.js/.css/.html/.ps1` 都必须有一条登记行。
// 为什么用 `git ls-files` 而不是遍历目录：让 `.gitignore` 当「什么算仓库里的文件」的**唯一**判据 ——
// `_*.js`（临时脚本）、`test/userdata-*`、`dist/`、`test/cherry-export/` 自动排除，
// 不用维护一张例外表。反向（登记行指向的文件不存在）已由 E3 管，不重复。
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

/* ---- J) 体积闸：瘦索引不许把论证吸回来（2026-12 文档瘦身批次） ---- */
// 上限按「新会话固定开销」定：两份合计 ~66KB ≈ 1.7 万 tokens。瘦身前合计 1MB+，
// 每个新会话光读文档就付 ~30 万 tokens 还读不完。单行上限防「一行一批次」的写法回潮。
let sizeGuard = 0;
{
  const LIMITS = [
    { f: CODEMAP_PATH, maxBytes: 48 * 1024 },
    { f: 'HANDOFF.md', maxBytes: 18 * 1024 },
  ];
  const MAX_LINE = 600; // 字符（不是字节）：正常表格行/陷阱首行都在 200 以内，600 已是三倍余量
  for (const { f, maxBytes } of LIMITS) {
    const lines = f === CODEMAP_PATH ? md : handoff;
    const bytes = Buffer.byteLength(lines.join('\n'), 'utf8');
    sizeGuard++;
    if (bytes > maxBytes) {
      bad++;
      problems.push(`${f} 体积 ${(bytes / 1024).toFixed(1)}KB 超上限 ${maxBytes / 1024}KB —— 论证请迁 docs/notes/（索引只留一句指针），别调大上限`);
    }
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length <= MAX_LINE) continue;
      sizeGuard++;
      bad++;
      problems.push(`${f}:${i + 1}  单行 ${lines[i].length} 字符超 ${MAX_LINE} —— 「一行一批次」会让 read_file 分页闸失效，拆段或迁档案`);
    }
  }
}

/* ---- K) 盲区哨兵：档案里不许有超 6KB 的段（note.js 的取回盲区，陷阱 104/105） ---- */
// 超限段 = 检索只能给窗口、窗口外是盲区。2026-12 拆段后全档案超限段清零 —— 这道闸
// 防的是「下次谁追加一段 8KB 论证，盲区静默回来」（陷阱 102：没有闸，三个月必然反弹）。
// 段切分 require note-segments.js 真源：闸门与取回工具各抄一份规则 = 口径漂移，绿了也白绿。
let blindChecked = 0;
let blindBad = 0;
{
  const { segments } = require('./note-segments.js');
  const SEG_MAX = 6 * 1024; // 与 note.js 的单段预算同值（那边改这边跟着改，测试钉一致性）
  const notesDir = path.join(root, 'docs', 'notes');
  const targets = [];
  if (fs.existsSync(notesDir)) {
    for (const f of fs.readdirSync(notesDir).filter((x) => x.endsWith('.md') && !x.startsWith('_backup-')).sort()) {
      targets.push({ rel: 'docs/notes/' + f, lines: read('docs/notes/' + f) });
    }
  }
  if (fs.existsSync(path.join(root, 'CHANGELOG-batches.md'))) targets.push({ rel: 'CHANGELOG-batches.md', lines: read('CHANGELOG-batches.md') });
  for (const { rel, lines } of targets) {
    for (const s of segments(lines)) {
      blindChecked++;
      const b = Buffer.byteLength(s.text, 'utf8');
      if (b <= SEG_MAX) continue;
      blindBad++;
      bad++;
      problems.push(`${rel}:${s.start}  段 ${(b / 1024).toFixed(1)}KB 超 note.js 单段预算 6KB —— 检索盲区（陷阱 104/105）：按子标记/空行拆段（内容逐字不动），别调大窗口`);
    }
  }
}

console.log(`I) 行号锚点防回流 checked=${reflowChecked}（回流 ${reflowBad}；行号已退役，见陷阱 100）`);
console.log(`    另有 ${labelAnchors} 条「中文标签 数字」形状无判据（散文与真锚点同形，靠人工）`);
console.log(`C) HANDOFF 节标题唯一性 guarded=${dupCheck}`);
console.log(`E) CODEMAP 结构 guarded=${structCheck}（节标题唯一 + app.js/styles.css 规模声明 + 文件清单 ${sizeRows} 行的 ~N + 陷阱编号 ${trapNums} 条）`);
console.log(`F) 逆向守卫 app.js 顶层函数 checked=${fnChecked}（漏索引 ${fnMissed}）`);
console.log(`G) 逆向守卫 IPC 通道 checked=${ipcChecked}（漏记 ${ipcMissed}；节里过期/拼错 ${ipcStale}）`);
console.log(`H) 逆向守卫 文件清单 ${filesChecked ? `checked=${filesChecked}（表行 ${fileRows}，漏 ${filesMissed}）` : '（跳过：读不到 git ls-files）'}`);
console.log(`J) 体积闸 guarded=${sizeGuard}（CODEMAP ≤48KB / HANDOFF ≤18KB / 单行 ≤600 字符；论证在 docs/notes/）`);
console.log(`K) 盲区哨兵 checked=${blindChecked}（超限段 ${blindBad}；档案单段 ≤6KB，与 note.js 取回预算同口径）`);
if (bad) {
  console.log('BAD=' + bad);
  for (const p of problems) console.log('  ' + p);
  process.exit(1);
}
console.log('DOC CHECK PASS (bad=0)');