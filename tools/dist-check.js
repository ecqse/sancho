// tools/dist-check.js — 只读核对：**打包产物里的源码就是工作区这一份**（不一致 → exit 1）
//
// 为什么需要它：`dist/Sancho-<ver>-portable.exe` 是交付物，而它**没人验过**。核对办法一直是「双击看看」——
// 而打包版与源码版共用 `%APPDATA%\mini-chat`（同一个库），双击等于拿用户真库当实验场；开着开发实例时更是
// 「两个进程写同一个 store.json」。所以这一步实际上长期没人做，只能靠**记忆**判断「这个 exe 是不是这批改动的」——
// 2026-09-23 我就据此写下过一个错的结论（说 exe 早于批次 31 的修复，实际当晚 15:30 的构建里已经是修好的源码）。
// 记忆不可靠，字节可靠：asar 头里给每个文件记了 `size` + **sha256**，跟工作区对一下就知道。
//
// 判据（三个方向都算红，因为三个方向都真的会出事）：
//   ① 包内 hash ≠ 工作区 hash  → 产物与源码不是同一份（改了源码没重新打包，或包是别人给的）；
//   ② 工作区 src/ 下有文件不在包里 → **漏打包**（新加的文件忘了进包，运行时才炸）；
//   ③ 包里有工作区没有的文件 → 幽灵文件（删了源码没重建包，运行的是已经不存在的代码）。
// 只比对 `src/`：打包器会**重写** package.json（剥掉 scripts/devDependencies 等，这是它的活，不是漂），
// 所以它不进判据，只在「包内另有」里列出来给人看。
//
// 退出码：0 = 一致；1 = 有上面任一种不一致（逐条点名）；2 = 找不到 asar / 头读不出来（= 还没构建过，或构建坏了）。
// 只读：不碰 dist 里的任何东西、不启动应用、不读 store.json。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.join(__dirname, '..');
const argv = process.argv.slice(2);
let asarPath = path.join(root, 'dist', 'win-unpacked', 'resources', 'app.asar');
let srcDir = 'src';
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--asar' && argv[i + 1]) asarPath = path.resolve(argv[++i]);
  else if (a === '--src' && argv[i + 1]) srcDir = argv[++i];
  else if (a === '--help' || a === '-h') {
    console.log('用法：node tools/dist-check.js [--asar <app.asar>] [--src <目录>]');
    console.log('  exit 0 = 打包产物里的 src/ 与工作区逐字节一致；1 = 有漂/有漏打/有幽灵文件；2 = 没找到 asar（还没构建过）');
    process.exit(0);
  } else {
    console.error('不认的参数：' + a + '（只认 --asar / --src / --help）');
    process.exit(2);
  }
}

if (!fs.existsSync(asarPath)) {
  console.error('找不到 ' + asarPath + ' —— 还没构建过（`npm run dist`），或者构建失败只留了半截。');
  console.error('（这一步不替你构建：判据是「产物 vs 源码」，没有产物就没有判据可言。）');
  process.exit(2);
}

// asar 头：0..3 = UInt32LE(4)；4..7 = UInt32LE(pickle 大小)；8.. = 小长度字段，随后是 JSON；JSON 之后是对齐填充
// （填充可能是 **0 字节**：JSON 长度正好 4 对齐时，后面直接就是数据区）。
// ⚠ 两个坑都踩过：① 8..11 那个字段**不是** JSON 长度（照它切片会切错 4 字节）；
// ② 「读到第一个 NUL 为止」在**填充为 0 字节**的包里会把数据区一起吃进来（实测 `Unexpected non-whitespace
// character after JSON`）。所以改成**按花括号配平**找 JSON 的结尾：不依赖任何填充假设，也不依赖对 pickle
// 布局的理解（本仓自己搭的夹具包就是填充 0 字节那种）。
const buf = fs.readFileSync(asarPath);
function jsonEndAt(b, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < b.length; i++) {
    const c = b[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === 0x5c) esc = true;         // \
      else if (c === 0x22) inStr = false;      // "
      continue;
    }
    if (c === 0x22) inStr = true;
    else if (c === 0x7b) depth++;              // {
    else if (c === 0x7d) { depth--; if (depth === 0) return i + 1; }  // }
  }
  return -1;
}
let header;
{
  const start = buf.indexOf('{"files":', 8);
  if (start < 0) { console.error('这个 asar 的头里找不到 `{"files":` —— 不是标准 asar 头（构建工具换了？）'); process.exit(2); }
  const end = jsonEndAt(buf, start);
  if (end < 0) { console.error('asar 头里的 JSON 括号不配平（文件被截断了？）'); process.exit(2); }
  try {
    header = JSON.parse(buf.toString('utf8', start, end));
  } catch (e) {
    console.error('asar 头不是合法 JSON：' + e.message);
    process.exit(2);
  }
}

// 把头里所有「叶子」（带 size/integrity 的）展平：相对路径 → { size, hash }
const packed = new Map();
(function walk(node, prefix) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = prefix ? prefix + '/' + name : name;
    if (child.files) walk(child, p);
    else packed.set(p, { size: child.size, hash: child.integrity ? child.integrity.hash : null });
  }
})(header, '');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const prefix = srcDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
const listDisk = (d) => {
  const out = [];
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) out.push(...listDisk(p));
    else out.push(path.relative(root, p).replace(/\\/g, '/'));
  }
  return out;
};
const diskFiles = listDisk(path.join(root, srcDir)).sort();

let bad = 0;
const same = [];
const drifted = [];
const missing = [];   // 工作区有、包里没有（漏打包）
for (const rel of diskFiles) {
  const e = packed.get(rel);
  if (!e) { missing.push(rel); continue; }
  const disk = fs.readFileSync(path.join(root, rel));
  const h = sha256(disk);
  if (e.hash && e.hash === h && e.size === disk.length) same.push(rel);
  else drifted.push({ rel, packedSize: e.size, diskSize: disk.length, packedHash: String(e.hash || '').slice(0, 12), diskHash: h.slice(0, 12) });
}
const ghosts = [...packed.keys()].filter((p) => p.startsWith(prefix) && !diskFiles.includes(p));

console.log('asar       : ' + path.relative(root, asarPath));
console.log('包内文件   : ' + packed.size + ' 个（其中 ' + prefix + ' 下 ' + [...packed.keys()].filter((p) => p.startsWith(prefix)).length + ' 个）');
console.log('判据范围   : ' + prefix + ' 下的 ' + diskFiles.length + ' 个文件');
console.log('  一致  ' + same.length);
console.log('  漂了  ' + drifted.length + (drifted.length ? ' ← 源码改过、包没重打（或包不是这台机器打的）' : ''));
for (const d of drifted) console.log('        ' + d.rel + '  包内 ' + d.packedSize + 'B/' + d.packedHash + '  工作区 ' + d.diskSize + 'B/' + d.diskHash);
bad += drifted.length;
console.log('  漏打包 ' + missing.length + (missing.length ? ' ← 工作区有、包里没有（新加的文件忘了进包？）' : ''));
for (const m of missing) console.log('        ' + m);
bad += missing.length;
console.log('  幽灵  ' + ghosts.length + (ghosts.length ? ' ← 包里有、工作区没有（删了源码没重建包）' : ''));
for (const g of ghosts) console.log('        ' + g);
bad += ghosts.length;
const others = [...packed.keys()].filter((p) => !p.startsWith(prefix));
console.log('包内另有   : ' + others.length + ' 个不在判据里（打包器会重写 package.json、node_modules 是依赖，都不是「漂」）');

// 顺带一句最要紧的人话：**这一份产物是哪一版的源码**
if (bad) {
  console.log('');
  console.log('DIST-DRIFT: 打包产物与工作区不一致（' + bad + ' 处）—— 要交付就得 `npm run dist` 重打。');
  process.exit(1);
}
console.log('');
console.log('DIST-OK: 打包产物里的 ' + prefix + '（' + same.length + ' 个文件）与工作区**逐字节一致** ⇒ 这个 exe 就是这份源码。');
