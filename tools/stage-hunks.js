// tools/stage-hunks.js — 按内容签名精确暂存 hunk（纯 node + git；开发流程工具，非产品运行时）
//
// 为什么需要：拆批次提交时，「同一个文件里的改动属于不同批次」是常态
// （实锤：CODEMAP.md 一处 -U0 把相邻三行并成**一个** hunk，git add -p 顺手就把另一批的两行带走了）。
// 手工 `git add -p` 在 hunk 边界不干净时没有可靠答案；这个工具把「HEAD/索引 + 指定的几块」直接造成一份 blob
// 塞进索引 —— 绕开补丁解析（`git apply --unidiff-zero` 对这种补丁会报 corrupt patch）。
//
// 做法：读 `git diff -U0`（**索引 → 工作区**，即未暂存的改动；所以 hunk 的行号是相对**索引**的），
// 按签名挑块，套回**索引**里那份内容，`git hash-object -w` 落一份 blob，`git update-index` 指向它。
//
// 用法：
//   node tools/stage-hunks.js <file> --list                 先看有几块、每块长什么样（挑签名用）
//   node tools/stage-hunks.js <file> --verify               自检：全部 hunk 套回索引后必须逐字等于工作区内容
//   node tools/stage-hunks.js <file> "<签名1>" ["<签名2>"]    只暂存这几块
//   node tools/stage-hunks.js <file> "#5" "#7" "#8"         按 --list 的编号挑块（2026-12 加）：
//     纯插入块只有一行、且与别块逐字相同时（三处监听各插同一行 invalidate），内容签名在数学上
//     不可能唯一 —— 编号是 --list 刚打印的确定性选择器，不是绕过「恰好命中一块」护栏。
//   签名 = 该 hunk 里某条 +/- 行的一段子串；**必须恰好命中一个** hunk，否则报错退出（防挑错块）
//   加 --repo <dir> 指定仓库；dirty 的索引不会影响它（相对索引而不是 HEAD）
// 退出码：0 成功 / 2 没有未暂存改动 / 3 用法错或签名不唯一
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const argv = process.argv.slice(2);
const opts = { repo: path.join(__dirname, '..') };
const rest = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--repo') opts.repo = path.resolve(argv[++i]);
  else rest.push(argv[i]);
}
const file = rest[0];
const flags = rest.slice(1).filter((a) => a.startsWith('--'));
const sigs = rest.slice(1).filter((a) => !a.startsWith('--'));
const list = flags.includes('--list');
const verify = flags.includes('--verify');
if (!file || (!list && !verify && !sigs.length)) {
  console.error('用法：node tools/stage-hunks.js <file> --list | --verify | "<签名1>" ["<签名2>" ...]  [--repo <dir>]');
  process.exit(3);
}

const git = (args) => execFileSync('git', ['-C', opts.repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 28 });
const rel = path.relative(opts.repo, path.resolve(opts.repo, file)).replace(/\\/g, '/');
const idx = (args) => git(['show', ...args]);

// 基线 = **索引里那份**（不是 HEAD：文件可能已经暂存过一部分改动，而未暂存 hunk 的行号是相对索引的）。
// 内部一律按 LF 处理（比对、拼接），写回 blob 时还原该文件自己的换行风格 ——
// 不然在 CRLF 的仓库里暂存一次就会顺手把整个文件的行尾换掉。
const baseRaw = idx([':' + rel]);
const EOL = baseRaw.includes('\r\n') ? '\r\n' : '\n';
const base = baseRaw.replace(/\r\n/g, '\n');
const diff = git(['diff', '-U0', '--', rel]);

const hunks = [];
let cur = null;
for (const l of diff.split('\n')) {
  if (l.startsWith('@@')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    cur = { hdr: l, oldStart: +m[1], oldCount: m[2] === undefined ? 1 : +m[2], plus: [], body: [] };
    hunks.push(cur);
    continue;
  }
  if (!cur) continue;
  if (l.startsWith('\\') || l.startsWith('---') || l.startsWith('+++') || l === '') continue;
  if (l.startsWith('+')) { cur.plus.push(l.slice(1).replace(/\r$/, '')); cur.body.push(l); }
  else if (l.startsWith('-')) { cur.body.push(l.replace(/\r$/, '')); }
  else if (l.startsWith(' ')) { cur.body.push(l); }
}
if (!hunks.length) {
  console.error(`没有未暂存的改动：${rel}（索引与工作区一致 —— 要挑的是「还没 git add 的那部分」）`);
  process.exit(2);
}

// 把选中的 hunk 套回基线内容。从后往前插，避免行号互相错位。
// 纯插入（oldCount=0）的 -N,0 语义是「插在旧第 N 行**之后**」；替换/删除才是从第 N 行起。
// 同锚点组（oldStart 相同的多块，防御性处理：-U0 下 git 通常会把相邻纯插入并成一块）
// 组内按 diff 正序套 —— 倒序会把后块插到前块前面。判据始终是 --verify 的全量不变量。
function apply(sel) {
  const out = base.split('\n');
  const chosen = hunks.filter((h) => !sel || sel.includes(h));
  const groups = [];
  for (const h of chosen) { // hunks 本身是 diff 顺序
    const g = groups[groups.length - 1];
    if (g && g[0].oldStart === h.oldStart) g.push(h);
    else groups.push([h]);
  }
  for (const g of groups.slice().reverse()) {
    for (const h of g.slice().reverse()) {
      const at = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
      out.splice(at, h.oldCount, ...h.plus);
    }
  }
  return out.join('\n');
}

const wt = fs.readFileSync(path.join(opts.repo, rel), 'utf8').replace(/\r\n/g, '\n');

if (list) {
  console.log(`${rel}：${hunks.length} 个未暂存 hunk（相对索引）`);
  hunks.forEach((h, k) => {
    console.log(`  #${k} ${h.hdr}`);
    for (const l of h.body.slice(0, 6)) console.log('      ' + l.slice(0, 120));
    if (h.body.length > 6) console.log(`      …（共 ${h.body.length} 行）`);
  });
  console.log('挑一块：node tools/stage-hunks.js ' + rel + ' "<上面任意一条 +/- 行的子串>"');
  process.exit(0);
}

if (verify) {
  // 自检：全部 hunk 套回索引 == 工作区。（对不上说明这个工具重建内容的方式有问题 —— 那它暂存的东西也不可信）
  const all = apply(null);
  const ok = all === wt;
  console.log(`[verify] ${rel}: 全部 hunk 套回索引 → ${ok ? '与工作区逐字相同 ✔' : '不一致 ✘（差 ' + Math.abs(all.length - wt.length) + ' 字符）'}`);
  console.log(`  hunk 数=${hunks.length}  索引行=${base.split('\n').length}  结果行=${all.split('\n').length}  工作区行=${wt.split('\n').length}`);
  if (!ok) {
    const a = all.split('\n');
    const b = wt.split('\n');
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if (a[i] !== b[i]) {
        console.log(`  首个不同行 ${i + 1}:\n   索引+hunks: ${String(a[i]).slice(0, 120)}\n   工作区   : ${String(b[i]).slice(0, 120)}`);
        break;
      }
    }
    process.exit(1);
  }
  process.exit(0);
}

const pick = [];
for (const s of sigs) {
  // 编号选择器（#N，N 为 --list 的块号）：内容签名无法唯一时的确定性出路，越界报错
  if (/^#\d+$/.test(s)) {
    const k = +s.slice(1);
    if (k >= hunks.length) {
      console.error(`编号 ${s} 越界（共 ${hunks.length} 块，#0–#${hunks.length - 1}）`);
      process.exit(3);
    }
    pick.push(hunks[k]);
    continue;
  }
  const hits = hunks.filter((h) => h.body.some((l) => l.includes(s)));
  if (hits.length !== 1) {
    console.error(`签名 "${s}" 命中 ${hits.length} 个 hunk（要求恰好 1 个）：`);
    hunks.forEach((h, k) => console.error(`  #${k} ${h.hdr}`));
    process.exit(3);
  }
  pick.push(hits[0]);
}

const content = apply(pick);
const tmp = path.join(os.tmpdir(), 'stage-hunks-' + path.basename(rel) + '-' + process.pid + '-' + Date.now());
fs.writeFileSync(tmp, content.replace(/\n/g, EOL), 'utf8');
const sha = git(['hash-object', '-w', tmp]).trim();
fs.unlinkSync(tmp);
git(['update-index', '--add', '--cacheinfo', '100644,' + sha + ',' + rel]);
console.log(`已暂存 ${rel}：${pick.length}/${hunks.length} 个 hunk，blob ${sha.slice(0, 8)}（${content.split('\n').length} 行）`);
for (const h of pick) console.log('  ' + h.hdr + '  ' + h.plus.slice(0, 1).map((l) => l.trim().slice(0, 68)).join(''));
console.log('剩下没暂存的仍在工作区；`git diff` 看剩余、`git diff --cached` 看已暂存。');
