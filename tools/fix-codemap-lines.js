// tools/fix-codemap-lines.js — 把 CODEMAP 里「能从源码算出来的数字」重算一遍（纯 node；开发流程工具）
//
// 为什么需要：CODEMAP 有两处数字是源码的派生量，靠人手维护必然漂：
//   ① 「app.js 功能索引」里的 `符号 行号` —— 定义行一挪就过期。检查器 A 段只验「该行号 ±20 行内
//      能不能找到这个名字」，而**调用点也算找到**，所以漂 40~180 行照样 PASS（实测 113 处）。
//      `` `反引号包着的名字` 行号 `` 同属这一类（名字后面紧跟反引号，A 段正则一个字符都匹配不到）：
//      实测 `visionCaps` / `declaredVision` 漂了 159 行、无人报（2026-09 纳入重算）；
//   ② 「文件清单」里那 47 行的 `~N` —— 曾经漂到一倍（blobs.js 250→305、check-codemap 110→206）。
// 手工重算一次要读几十个文件、还容易把「调用点行号」误当定义行改错，所以固化成工具。
//
// 三条纪律：
//   ① 只改**能从源码算出来**的数字：索引里「数字=顶层定义行」的那类、清单里的 `~N`、
//      以及样式分节索引里「证据串命中的第一行」（`tools/codemap-style-evidence.js`）。
//      别的一律不碰（`~2.1KB` 这类非行数、`#set-model focus 3565` 这类绑定行号、`统一按压反馈 ~137` 这种近似值）；
//   ② **绑定/调用点行的行号不按定义行覆盖**：`renderDataSummary 3751` 那类写在「事件绑定」段里，
//      指的是 bind() 里的调用点。判据是**整行**含绑定标记（绑定 / click / change / submit / focus / keydown）就跳过 ——
//      按名字列白名单的做法要随新增绑定一直维护，按行判定更稳。
//      ⚠ 标记必须按**词**命中，不能用 includes（2026-09 修）。原来写成 includes 时有三种误伤，
//      都是「本来该重算的定义锚点被整行豁免」：
//        ① `→` 其实是这份文档的**行文标点**（"ref → sancho-blob://…"、"getState → applyTheme → bind"），
//           于是 79/82/89/91/96/97/99 七行全被当成调用点行 —— 其中 91/93/96 上那 18 条**定义锚点**
//           从此再没被重算过（实测：renderDataSummary 漂 147 行、setDataStatus 140、finalizeStream 136、
//           renderSessionEncNote 125；它们只靠 check-codemap A 段的宽判据蒙混过关）。`→` 已从标记里去掉。
//        ② `submit` 作为子串命中 submitToolDecisions、`change` 命中 persistProviderChanges ——
//           工具确认条那一行的定义锚点因此漂 48~50 行而无人管。英文标记现在带词边界。
//        ③ 中文只有 `绑定` 一个标记，它是整词，照旧用 includes；
//   ③ 默认 dry-run 之外还会打印每一处改动，改完必须重跑 `node tools/check-codemap.js`。
//
// 用法：
//   node tools/fix-codemap-lines.js               直接改（打印每处 旧→新）
//   node tools/fix-codemap-lines.js --dry          只看会改什么
//   node tools/fix-codemap-lines.js --index         只重算 app.js 索引
//   node tools/fix-codemap-lines.js --sizes         只重算文件清单的 ~N
//   node tools/fix-codemap-lines.js --styles        只重算 styles 分节索引（按证据表）
//   加 --repo <dir> 指定仓库
// 退出码：0（没有例外路径）；这个工具只动 CODEMAP.md
const fs = require('fs');
const path = require('path');

const argv = process.argv.slice(2);
const opts = { repo: path.join(__dirname, '..'), dry: false, index: true, sizes: true, styles: true };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--repo') opts.repo = path.resolve(argv[++i]);
  else if (a === '--dry') opts.dry = true;
  else if (a === '--index') { opts.sizes = false; opts.styles = false; }
  else if (a === '--sizes') { opts.index = false; opts.styles = false; }
  else if (a === '--styles') { opts.index = false; opts.sizes = false; }
  else if (a === '--index-and-sizes' || a === '--all') { opts.index = opts.sizes = opts.styles = true; }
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
let skippedLines = 0; // 跨两个分支可见：给「无需改动」那句提示用（见文件末尾）

/* ---- ① app.js 功能索引：`符号 行号` → 顶层定义行 ---- */
if (opts.index) {
  const app = read('src/renderer/app.js').split('\n');
  const defs = new Map();
  const declRe = /^(?:\(?async function|\(?function|const|let|var|class)\s+([A-Za-z_$][\w$]*)/;
  for (let i = 0; i < app.length; i++) {
    const m = declRe.exec(app[i]);
    if (m && !defs.has(m[1])) defs.set(m[1], i + 1);
  }
  const from = md.findIndex((l) => l.includes('## app.js 功能索引'));
  /* 到文件末尾，不只到 styles 分节索引（2026-10-26 扩）。
     理由：陷阱区（`## 高频陷阱`）里也有「函数名 行号」的散文引用（如「syncProviderToFields 4698，
     provider→表单」），点进去时它同样是「去 app.js 第几行看」，同样会漂 —— 以前不在重算区间里，
     只能人工改。安全性：只有名字在 app.js 有**顶层定义**才动，正文里的 `0.15` / `210,838` /
     `第 8 行` / 文件清单的 `~N` 都命不中这个正则。 */
  const to = md.length;
  if (from < 0) {
    console.error('CODEMAP 里找不到「## app.js 功能索引」这一节，索引重算跳过');
    process.exit(2);
  }
  /* 判据是**名字**，不是整行（2026-10-26 改，原按「整行含绑定标记」豁免）。
     事故：CODEMAP.md:174（「事件绑定」那一整行）**同时**装着调用点（`cancel 6067` / `input 6085` /
     `click 5951`）和一批**定义锚点**（`bindSettingsNav 4957` / `segValuesOf 4787` /
     `renderPermissionList 4873` / `permRowOf 4889` …）。整行一豁免，那 16 个定义锚点从此再没被
     重算过 —— 一漂就是 33 行，一次占掉 32 条 BAD，而且 check 报的信息读起来像「这一行坏了」，
     实际是「量具把这一整行放过了」。
     现在的规则：名字在 defs 里（有顶层定义）就按定义行重算；不在 defs 里的（事件名 click / input /
     cancel / submit / keydown）连正则都命不中，天然不会误改。真·调用点的行号若撞上同名顶层定义，
     宁可让它指向定义行 —— check 的 A 段判据本来就是「±20 行内找得到这个名字」，指向定义是唯一能
     长期 PASS 的写法；而那些**必须**指调用点的行号（事件名那类），已在文档里改成不带数字（见 HANDOFF）。 */
  skippedLines = 0;
  for (let i = from; i < to; i++) {
    md[i] = md[i].replace(/(?<![\w-])([A-Za-z_][A-Za-z0-9_-]{2,})[ ]+(\d{1,4})(?![0-9-])/g, (all, sym, num) => {
      const real = defs.get(sym);
      if (!real || real === parseInt(num, 10)) return all;
      changes.push(`索引 ${sym}: ${num} → ${real}`);
      return sym + ' ' + real;
    });
    // 反引号包着的名字同属「算得出来」那一类（A 段正则看不见这个形状，所以漂了也没人报 —— 见文件头①）
    md[i] = md[i].replace(/`([A-Za-z_$][\w$]*)`[ ]+(\d{1,4})(?![0-9-])/g, (all, sym, num) => {
      const real = defs.get(sym);
      if (!real || real === parseInt(num, 10)) return all;
      changes.push(`索引 \`${sym}\`: ${num} → ${real}`);
      return '`' + sym + '` ' + real;
    });
    /* 形状三：`名字（行号，说明）` —— 陷阱区散文里的常见写法（2026-10-26 补）。
       实锤：CODEMAP:383 写着 `syncProviderToFields（4698，provider→表单）`、CODEMAP:748 写着
       `advanceStream（4038里的条件是…`，两种都不是「名字 空格 数字」，于是 check 报 5 条 BAD
       而 fix 一条也修不到 —— 缺的不是判据，是**形状**。同样只动有顶层定义的名字。 */
    md[i] = md[i].replace(/(?<![\w-])([A-Za-z_][A-Za-z0-9_-]{2,})([（(])(\d{1,4})(?![0-9])/g, (all, sym, p, num) => {
      const real = defs.get(sym);
      if (!real || real === parseInt(num, 10)) return all;
      changes.push(`索引 ${sym}${p}${num}: ${num} → ${real}`);
      return sym + p + real;
    });
  }
  if (skippedLines) console.log(`（跳过 ${skippedLines} 行含绑定标记的调用点行，行号一律不按定义行覆盖）`);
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

/* ---- ③ styles.css 分节索引：按证据表重算（表在 tools/codemap-style-evidence.js，与 check 的 A4 共用） ---- */
// 这一节的锚点是「东西 → 行号」，没有定义行可算，所以判据来自证据表：特征正则命中的**第一行**。
// 为什么值得做成可重算：CSS 里插 20 行，下面十几条锚点会集体偏早（实测这批就是这么偏出去的），
// 手工重算既烦又容易改错；证据串本身是「最不可能搬家的东西」（分节注释 / 规则行），重算很稳。
// 近似值（带 `~`）与表里没有的锚点一律不碰 —— 它们由 check-codemap 的 A4 报条数、靠人工。
if (opts.styles) {
  const from = md.findIndex((l) => l.includes('## styles.css 分节索引'));
  const ipc = md.findIndex((l) => l.includes('## IPC 通道速查'));
  const to = ipc < 0 ? md.length : ipc; // 没有 IPC 节就一直算到文末（别静默跳过整节）
  let cssLines = null;
  try { cssLines = read('src/renderer/styles.css').split('\n'); } catch { /* 夹具仓库里可能没有 styles.css */ }
  if (cssLines && from >= 0 && to > from) {
    const TABLE = require('./codemap-style-evidence.js');
    for (const e of TABLE) {
      const evidence = new RegExp(e.must);
      let real = 0;
      for (let k = 0; k < cssLines.length; k++) if (evidence.test(cssLines[k])) { real = k + 1; break; }
      if (!real) continue; // 证据表过期（styles.css 里一行都命不中）：不猜，交给 check-codemap 的 A4 报
      const anchor = new RegExp(e.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[ ]+(\\d{1,5})(?![\\d-])', 'g');
      for (let i = from; i < to; i++) {
        md[i] = md[i].replace(anchor, (all, num) => {
          if (parseInt(num, 10) === real) return all;
          changes.push(`样式索引 ${e.label}: ${num} → ${real}`);
          return e.label + ' ' + real;
        });
      }
    }
  }
}

if (!changes.length) {
  // ⚠ 别把这句话当成「整份 CODEMAP 都同步了」：功能索引区里含绑定标记的行（上面 skippedLines 那批，
  //    本仓当前是 9 行）**按设计不覆盖** —— 那些行里混着调用点行号，机械改写会把它们改成定义行。
  //    它们由 check-codemap 的 A 段核验，改了源码之后必须**跑一次 check-codemap**，
  //    再按它的 BAD 报告逐条校正；只看本工具的输出会得到假绿（实锤：它报「无需改动」，
  //    同一时刻 check-codemap 报 BAD=87）。
  console.log('无需改动：本工具管的数字（功能索引区非绑定标记行 + 文件清单 + styles 分节索引按证据表的锚点）已对得上源码');
  if (skippedLines) console.log(`  ↑ 另有 ${skippedLines} 行含绑定标记的行按设计不改写，须跑 \`node tools/check-codemap.js\` 才算数`);
  process.exit(0);
}
for (const c of changes) console.log('  ' + c);
console.log(`${opts.dry ? '[dry] ' : ''}共 ${changes.length} 处`);
if (!opts.dry) {
  fs.writeFileSync(path.join(root, 'CODEMAP.md'), md.join(EOL), 'utf8');
  console.log('已写回 CODEMAP.md —— 重跑 `node tools/check-codemap.js` 确认');
}
