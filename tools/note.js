// tools/note.js — 按需查论证档案（纯 node；只读，开发流程工具）
//
// 为什么要有：2026-12 文档瘦身批次把 CODEMAP/HANDOFF 压成瘦索引，论证全文迁 docs/notes/。
// 档案单份最大 250KB，另有根目录 CHANGELOG-batches.md 329KB 批次流水账——整读一份 = 把瘦身
// 省下的钱原样付回去。本工具是「只取命中段」的取回路径：
//   · `note.js 陷阱 82`      → 只回 codemap-traps.md 里第 82 条的正文（编号行到下一条编号行）
//   · `note.js <关键词>...`  → 全部档案（含 CHANGELOG-batches.md）按字面量（不分大小写）找，
//     回「命中所在的段」。段边界 = 空行分隔的块 / 标题行 / 表格行 / 列表项（含缩进续行）。
// 预算闸门（两道，绝不静默截断；按**字节** Buffer.byteLength 计——中文 1 字符 3 字节，陷阱 103）：
// 单段上限 6KB（超了取**命中居中窗口**——截头会把段尾的关键词吞掉，hits=1 却看不见词，陷阱 104；
// 多词 AND 时窗口覆盖全部命中的跨距，装不下的词明说行号指路，陷阱 105；
// 陷阱 N 特例无关键词，取头 4KB + 尾 2KB，结论常在尾部），总输出上限 24KB（超了停下列出
// 「还有 N 段未展示」+ 每段所在文件:行号，让人缩关键词）。
// 退出码：0 = 有命中；1 = 无命中（明说，不给「看起来没事」的空输出）；2 = 用法错/档案缺失。
//
// 用法：
//   node tools/note.js 陷阱 82
//   node tools/note.js cvHeightLedger
//   node tools/note.js --file codemap-traps.md 折叠   # 只查一份档案（文件名可省 .md / 目录前缀）
//   node tools/note.js --list                         # 列出档案与体积
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const NOTES = path.join(root, 'docs', 'notes');
const CHANGELOG = 'CHANGELOG-batches.md'; // 根目录特例：批次流水账也是档案，同样按段取
const SEG_MAX = 6 * 1024;   // 单段字节上限
const OUT_MAX = 24 * 1024;  // 总输出字节上限

const fileOf = (f) => (f === CHANGELOG ? path.join(root, f) : path.join(NOTES, f));
const relOf = (f) => (f === CHANGELOG ? f : 'docs/notes/' + f);

const argv = process.argv.slice(2);
let onlyFile = null;
const terms = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--file') {
    onlyFile = argv[++i];
    if (!onlyFile || onlyFile.startsWith('--')) { console.error('--file 后面要跟档案名（--list 看有哪些）'); process.exit(2); }
  } else if (a === '--list') { onlyFile = null; terms.push('--list'); }
  else if (a === '--help' || a === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(0, 18).join('\n')); process.exit(0); }
  else terms.push(a);
}

if (!fs.existsSync(NOTES)) { console.error('找不到 docs/notes/（论证档案目录）——本工具只在开发仓库里有意义'); process.exit(2); }
let files = fs.readdirSync(NOTES).filter((f) => f.endsWith('.md') && !f.startsWith('_backup-')).sort();
if (fs.existsSync(fileOf(CHANGELOG))) files.push(CHANGELOG);
const allFiles = files.slice();
if (onlyFile) {
  const want = (onlyFile.replace(/^docs[\\/]notes[\\/]/, '').replace(/\.md$/i, '') + '.md').toLowerCase();
  files = files.filter((f) => f.toLowerCase() === want);
  if (!files.length) { console.error(`档案 ${onlyFile} 不存在。现有：\n  ` + allFiles.join('\n  ')); process.exit(2); }
}

if (terms[0] === '--list') {
  for (const f of files) console.log(`${f}  ${(fs.statSync(fileOf(f)).size / 1024).toFixed(1)}KB`);
  process.exit(0);
}
if (!terms.length) { console.error('用法：node tools/note.js <关键词>... | 陷阱 <编号> | --list | --file <档案> <关键词>'); process.exit(2); }

// 按字节截断（不是字符数——中文档案下字符口径会让闸门虚设一倍，陷阱 103）
function cutBytes(s, max) {
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= max) lo = mid; else hi = mid - 1;
  }
  return s.slice(0, lo);
}

// 命中居中窗口（陷阱 104/105）：截头会把段尾的关键词吞掉——hits=1 却看不见词，比报错更糟。
// 收**全部**关键词：首末命中的跨距装得下就整跨入窗（AND 查询看的就是词与词的关联，
// 只锚第一个词会把第二个吞掉——104 修了一半的残留形状，陷阱 105）；跨距超 max 才锚首词居中，
// 窗外的词**逐个明说行号 + read_file 指路**（missing），绝不静默吞。窗口起点尽量对齐行首。
function windowBytes(s, needles, max) {
  const total = Buffer.byteLength(s, 'utf8');
  if (total <= max) return { text: s, lineOff: 0, cut: false, missing: [] };
  const low = s.toLowerCase();
  const hits = needles.map((n) => ({ n, at: low.indexOf(n) })).filter((h) => h.at >= 0).sort((a, b) => a.at - b.at);
  const first = hits.length ? hits[0].at : 0;
  const lastEnd = hits.length ? hits[hits.length - 1].at + hits[hits.length - 1].n.length : first;
  const B = (a, b) => Buffer.byteLength(s.slice(a, b), 'utf8');
  // 起点：跨距装得下 → 保住整跨，余量对半分给前后；装不下 → 首词居中（旧行为）
  const back = B(first, lastEnd) <= max ? (max - B(first, lastEnd)) >> 1 : max >> 1;
  let lo = 0, hi = first;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (B(mid, first) <= back) hi = mid; else lo = mid + 1; }
  let start = lo;
  if (start > 0) {
    const nl = s.lastIndexOf('\n', start);
    // 对齐行首只许「白捡」：对齐后仍装得下覆盖目标才对齐（否则前移会挤掉尾部命中）
    if (nl >= 0 && start - nl < 400 && B(nl + 1, lastEnd) <= max) start = nl + 1;
  }
  lo = start; hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (B(start, mid) <= max) lo = mid; else hi = mid - 1;
  }
  const end = lo;
  const lineOff = (s.slice(0, start).match(/\n/g) || []).length;
  const missing = hits.filter((h) => h.at < start || h.at + h.n.length > end)
    .map((h) => ({ n: h.n, line: (s.slice(0, h.at).match(/\n/g) || []).length }));
  return { text: (start > 0 ? '…\n' : '') + s.slice(start, end) + (end < s.length ? '\n…' : ''), lineOff, cut: true, missing };
}

// ---- 特例：`陷阱 N` → 只回那一条（编号行到下一条编号行为止，含缩进续行）----
if (terms[0] === '陷阱' && /^\d+[a-z]?$/.test(terms[1] || '')) {
  const f = 'codemap-traps.md';
  const L = fs.readFileSync(fileOf(f), 'utf8').split('\n');
  const re = new RegExp('^' + terms[1] + '\\.\\s');
  const a = L.findIndex((l) => re.test(l));
  if (a < 0) { console.error(`陷阱 ${terms[1]} 在 ${f} 里没有编号行（编号真源看 CODEMAP.md 高频陷阱节）`); process.exit(1); }
  let b = a + 1;
  while (b < L.length && !/^\d+[a-z]?\.\s/.test(L[b])) b++;
  const body = L.slice(a, b).join('\n');
  console.log(`[${f}:${a + 1}]`);
  if (Buffer.byteLength(body, 'utf8') > SEG_MAX) {
    // 无关键词可居中：头 4KB + 尾 2KB（陷阱条目「病灶在头、修法在尾」，只截头会吞结论，陷阱 104）
    const head = cutBytes(body, SEG_MAX - 2 * 1024);
    const tailAll = body.slice(head.length);
    const tailKeep = cutBytes(tailAll.split('').reverse().join(''), 2 * 1024).split('').reverse().join('');
    const tailStart = a + 1 + (body.slice(0, body.length - tailKeep.length).match(/\n/g) || []).length;
    console.log(head + `\n…（本条超 6KB，头 4KB + 尾 2KB；尾段起于第 ${tailStart} 行，全文 read_file ${relOf(f)} start_line=${a + 1}）\n` + tailKeep);
  } else console.log(body);
  process.exit(0);
}

// ---- 通用：按段取回 ----
// 段 = 标题行自成一「段头」；表格行/列表项连同缩进续行为一段；其余按空行分块。
function segments(lines) {
  const segs = [];
  let cur = null;
  const push = () => { if (cur && cur.text.trim()) segs.push(cur); cur = null; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) { push(); continue; }
    if (/^#{1,6}\s/.test(l)) { push(); cur = { start: i + 1, text: l }; push(); continue; }
    if (/^(\||[-*]\s|\d+[a-z]?\.\s)/.test(l) || !cur) { push(); cur = { start: i + 1, text: l }; continue; }
    cur.text += '\n' + l; // 普通行/缩进续行都并进当前段
  }
  push();
  return segs;
}

const needles = terms.map((t) => t.toLowerCase());
let hits = 0, shown = 0, bytes = 0;
const rest = [];
for (const f of files) {
  const L = fs.readFileSync(fileOf(f), 'utf8').split('\n');
  for (const s of segments(L)) {
    const low = s.text.toLowerCase();
    if (!needles.every((n) => low.includes(n))) continue;
    hits++;
    const w = windowBytes(s.text, needles, SEG_MAX);
    let body = w.text;
    if (w.cut) {
      body += `\n…（本段超 6KB，已取命中「${terms[0]}」居中窗口；全文 read_file ${relOf(f)} start_line=${s.start + w.lineOff}）`;
      for (const m of w.missing) body += `\n…（词「${m.n}」在第 ${s.start + m.line} 行，跨距超 6KB 未入窗；read_file ${relOf(f)} start_line=${s.start + m.line}）`;
    }
    const chunk = `[${f}:${s.start}]` + (w.cut ? `（窗口起于第 ${s.start + w.lineOff} 行）` : '') + `\n${body}\n`;
    const cb = Buffer.byteLength(chunk, 'utf8');
    if (bytes + cb > OUT_MAX) { rest.push(`${f}:${s.start}`); continue; }
    process.stdout.write(chunk + '\n');
    bytes += cb; shown++;
  }
}
if (!hits) { console.error(`无命中：${terms.join(' + ')}（换更短的关键词；符号名区分连字符/下划线；--list 看有哪些档案）`); process.exit(1); }
console.log(`NOTE hits=${hits} shown=${shown}${rest.length ? `；另有 ${rest.length} 段未展示（超 24KB 总预算）：\n  ` + rest.join('\n  ') + '\n  → 加关键词收窄，或 --file 限定一份档案' : ''}`);
