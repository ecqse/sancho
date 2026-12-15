// tools/fix-codemap-lines.js — CODEMAP 数字维护（纯 node；开发流程工具）
//
// 2026-12「行号锚点退役」（用户拍板，CODEMAP 陷阱 100）：行号是源码的派生量，任何一次插行
// 都要给整本 CODEMAP 交对账税（实测一轮 110 处重算 + 十几处散文行号手工改）。定位改为
// **符号锚点**：文档只写符号名，定位靠 grep（check-codemap 的 A/A2/A3/A4/D 段已随之退役）。
// 本工具因此只剩两件事：
//   ① --strip（一次性迁移，幂等）：把锚点区的行号**删掉**（不是重算）——
//      app.js 功能索引（到 styles 分节索引为止）的 `符号 N` / `` `符号` N `` / `符号（N` 三种形状、
//      styles 分节索引的 `标签 N` / `标签 ~N`（含证据表条目）、陷阱区的 `符号（N`、
//      以及 `app.js:2841` / `tools.js:195` 这类 `文件:行号` 内联引用（全文，含文件清单）。
//      **不碰**：`~2.1KB` 这类非行数、`Electron 44.3.0` / `Chromium 111+` 这类版本号、
//      「见陷阱 32」这类编号引用（中文标签+空格+数字的形状只在 styles 分节索引里删，别处不猜）。
//   ② 默认/--sizes：「文件清单」的 `~N` 按真实行数重算（这是「要不要整读」的成本判断依据，
//      E3 守着 ±12% 容差，值得留一条自动路径）。
// --index / --styles 保留为兼容别名 = --strip（旧命令行/旧文档里的写法不至于报错）。
// 改完必须重跑 `node tools/check-codemap.js`。
//
// 用法：
//   node tools/fix-codemap-lines.js               重算文件清单 ~N
//   node tools/fix-codemap-lines.js --dry          只看会改什么
//   node tools/fix-codemap-lines.js --strip        删掉锚点区的行号（幂等）
//   node tools/fix-codemap-lines.js --sizes        只重算文件清单的 ~N
//   加 --repo <dir> 指定仓库
// 退出码：0（没有例外路径）；这个工具只动 CODEMAP.md
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const opts = { repo: path.join(__dirname, '..'), dry: false, strip: false, sizes: true };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--repo') opts.repo = path.resolve(argv[++i]);
  else if (a === '--dry') opts.dry = true;
  else if (a === '--strip') { opts.strip = true; opts.sizes = false; }
  else if (a === '--index' || a === '--styles') { opts.strip = true; opts.sizes = false; } // 兼容别名：行号已退役，这两档等价于 --strip
  else if (a === '--sizes') { opts.strip = false; opts.sizes = true; }
  else if (a === '--index-and-sizes' || a === '--all') { opts.strip = opts.sizes = true; }
  else { console.error('未知参数 ' + a); process.exit(2); }
}
const root = opts.repo;
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
// 内部开发文档不随仓库公开（2026-12，见 .gitignore / check-codemap 同款守卫）：没有 CODEMAP 就明说跳过
if (!fs.existsSync(path.join(root, 'CODEMAP.md'))) {
  console.log('SKIP: CODEMAP.md 不在（内部开发文档不入库）——没有可重算的锚点');
  process.exit(0);
}
// 「多少行」按编辑器口径：以换行结尾的文件，末行就是最后一行内容；不以换行结尾的，那半行也算一行
// （用 `split('\n').length - 1` 的话，单行且无换行的文件会算成 0 行）
const lineCount = (p) => {
  const l = read(p).split('\n');
  return l[l.length - 1] === '' ? l.length - 1 : l.length;
};

const md0 = read('CODEMAP.md');
const EOL = /\r\n/.test(md0) ? '\r\n' : '\n'; // 跟着文档自己的换行走（仓库里是 CRLF，测试夹具可能是 LF）
const md = md0.split(/\r?\n/);
const changes = [];

/* ---- ① --strip：锚点区的行号删掉（符号锚点迁移；幂等，第二遍应报「无需改动」） ---- */
// 判据全部是**形状 + 所在节**，不查源码（行号退役后不需要 defs 表，也不怕把调用点误当定义）：
//   · 功能索引节（到 styles 分节索引为止）：`符号 N` / `` `符号` N `` / `符号（N`（含 `符号()（N`）
//   · styles 分节索引节：`标签 N` / `标签 ~N`（中文标签或 .class/#id；「中文标签 数字」只在这一节删 ——
//     别处散文与真锚点同形，没有可靠判据，见旧 A3 段的诚实边界）
//   · 陷阱区（## 高频陷阱 到文末）：`符号（N` / `符号()（N`
//   · 全文：`文件.js:行号` 内联引用 → 只留文件名（app.js:2841 / tools.js:195 这类）
// 不碰：`~2.1KB`（数字后不是行号形状）、`Electron 44.3.0` / `Chromium 111+`（点号/加号后缀）、
// 「见陷阱 32」（中文标签形状不在功能索引/陷阱区 claim）、区间 `A-B`（连字符后缀，留给文档手工清）。
if (opts.strip) {
  const secIdx = (h) => md.findIndex((l) => l.includes(h));
  const idxFrom = secIdx('## app.js 功能索引');
  const styleFrom = secIdx('## styles.css 分节索引');
  const ipcFrom = secIdx('## IPC 通道速查');
  const trapFrom = secIdx('## 高频陷阱');
  if (idxFrom < 0) {
    console.error('CODEMAP 里找不到「## app.js 功能索引」这一节，--strip 无从执行');
    process.exit(2);
  }
  const idxTo = styleFrom > idxFrom ? styleFrom : md.length;
  const styleTo = ipcFrom > styleFrom ? ipcFrom : md.length;
  // 中文标签 + 数字：功能索引里散文与真锚点同形（「清单第 18 条」「批次 36」vs「常量别名 2731」），
  // 通用形状不 claim；但「标签 + 区间 A-B」在功能索引里只可能是行号区间（日期都带 2026- 前缀，
  // 被 (?<![\w-]) 挡住），照删。styles 节的中文标签走证据表白名单（见下）。
  const rangeRe = /(?<![\w-])([\u4e00-\u9fff][\u4e00-\u9fff\w./-]*?)[ ]+~?\d{1,5}-\d{1,5}(?![\d-])/g;
  const stripLine = (i, tag, fn) => {
    const before = md[i];
    md[i] = fn(before);
    if (md[i] !== before) changes.push(`删行号[${tag}] 第 ${i + 1} 行`);
  };
  for (let i = idxFrom; i < idxTo; i++) {
    stripLine(i, '功能索引', (t) => t
      .replace(/(?<![\w-])([A-Za-z_][A-Za-z0-9_-]{2,})[ ]+(\d{1,5})(?![\d.+-])/g, '$1')
      .replace(/`([A-Za-z_$][\w$]*)`[ ]+~?(\d{1,5})(?![\d.+-])/g, '`$1`')
      .replace(rangeRe, '$1')
      // 「…（2209）」括号里只有行号 → 连括号摘；「…（2209，说明）」只摘数字留说明
      .replace(/([A-Za-z_$][\w$]{2,})(\(\))?（(\d{1,5})）/g, '$1$2')
      .replace(/([A-Za-z_$][\w$]{2,})(\(\))?（(\d{1,5})[，、]/g, '$1$2（')
      // 中文标签 + 空格 + 行号：只认「行号后紧跟（」这一种（「常量别名 2731（」「读写代理 2738（」）——
      // 「批次 36」「清单第 18 条」后面跟的是字/）/，，天然不命中。其余同形散文不猜（诚实边界）。
      .replace(/(?<![\w-])([\u4e00-\u9fff][\u4e00-\u9fff\w./-]*?)[ ]+(\d{1,5})(?=（)/g, '$1')
      // 「… 2988 = app.js 指针注释」这种「数字 = 说明」也是行号锚点（等号两侧有空格）；
      // 数字连同前导空格一起摘，别留双空格
      .replace(/ (?<![\w-])\d{1,5}(?= =)/g, ''));
  }
  if (styleFrom >= 0) {
    for (let i = styleFrom; i < styleTo; i++) {
      // ⚠ 这一节是散文与锚点混排：「清单第 7 条」「成功 4s」「批次 14」「见陷阱 22」与真锚点同形。
      // 第一版通用正则把它们全吞了（「宽 400」→「宽」、「陷阱 2」→「陷阱」）—— 中文标签形状
      // **只删证据表里登记过的 label**（tools/codemap-style-evidence.js，那张表从此改当「删号白名单」用），
      // 表外的一律不猜。ASCII 选择器 / 反引号名字 / `符号（N` 三种形状无歧义，照删。
      const TABLE = require('./codemap-style-evidence.js');
      let t = md[i];
      const before = t;
      t = t
        .replace(/(?<![\w-])([A-Za-z_][A-Za-z0-9_-]{2,})[ ]+(\d{1,5})(?![\d.+-])/g, '$1')
        .replace(/`([^`\n]+)`[ ]+~?(\d{1,5})(?![\d.+-])/g, '`$1`')
        .replace(/([.#][A-Za-z][\w-]*)[ ]+~?(\d{1,5})(?![\d.+-])/g, '$1');
      for (const e of TABLE) {
        const labelRe = new RegExp(e.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[ ]+~?(\\d{1,5})(?![\\d.+-])', 'g');
        t = t.replace(labelRe, e.label);
      }
      // 区间 `标签 A-B`：只删数字留标签（证据表里的 RANGE 标签同样按白名单）
      for (const label of ['设计变量', '隐私与本地数据']) {
        t = t.replace(new RegExp(label + '[ ]+~?\\d{1,5}-\\d{1,5}(?![\\d-])', 'g'), label);
      }
      if (t !== before) { md[i] = t; changes.push(`删行号[styles 索引] 第 ${i + 1} 行`); }
    }
  }
  if (trapFrom >= 0) {
    for (let i = trapFrom; i < md.length; i++) {
      stripLine(i, '陷阱区', (t) => t
        .replace(/([A-Za-z_$][\w$]{2,})(\(\))?（(\d{1,5})）/g, '$1$2')
        .replace(/([A-Za-z_$][\w$]{2,})(\(\))?（(\d{1,5})[，、]/g, '$1$2（')
        .replace(/(?<![\w-])([A-Za-z_][A-Za-z0-9_-]{2,})[ ]+(\d{1,5})(?![\d.+-])/g, '$1'));
    }
  }
  for (let i = 0; i < md.length; i++) {
    stripLine(i, '文件:行号', (t) => t.replace(/([A-Za-z][\w-]*\.(?:js|css|html|ps1)):(\d{1,5})(?![\d])/g, '$1'));
  }
}

/* ---- ② 文件清单：`| 路径 | ~N |` → 真实行数 ---- */
if (opts.sizes) {
  const from = md.findIndex((l) => l.includes('## 文件清单'));
  const to = md.findIndex((l) => l.includes('## app.js 功能索引'));
  for (let i = from; i < to; i++) {
    md[i] = md[i].replace(/^(\|\s*([^|]+?)\s*\|\s*~)(\d+)(\s*\|)/, (all, p1, f, old, p4) => {
      const file = f.trim();
      let real;
      try { real = lineCount(file); } catch { return all; } // 读不到就不动它（检查器 E3 会报）
      if (String(real) === old) return all;
      changes.push(`清单 ${file}: ${old} → ${real}`);
      return p1 + real + p4;
    });
  }
}

if (!changes.length) {
  console.log(opts.strip
    ? '无需改动：锚点区已无行号（--strip 幂等）'
    : '无需改动：文件清单的 ~N 已对得上真实行数');
  process.exit(0);
}
for (const c of changes) console.log('  ' + c);
console.log(`${opts.dry ? '[dry] ' : ''}共 ${changes.length} 处`);
if (!opts.dry) {
  fs.writeFileSync(path.join(root, 'CODEMAP.md'), md.join(EOL), 'utf8');
  console.log('已写回 CODEMAP.md —— 重跑 `node tools/check-codemap.js` 确认');
}
