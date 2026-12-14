// estimate-code-tokens.js — 从代码量反推「AI 实际产出 token」
// 两个口径：
//   A) 当前代码净量 = 最终有效产出（git tracked，排除 node_modules/store/备份/临时文件）
//   B) git 累计 diff = AI 实际吐出的总量（含被后续改掉的返工部分）
// token 估算：CJK ≈ 1 token/字；ASCII 代码 ≈ 3.6 字符/token（保守，含缩进/符号）
const fs = require('fs');
const cp = require('child_process');

// 排除：依赖 / JSON 数据文件与备份 / 临时文件 / 二进制资源（PNG·ICO 由 make-icon.js 生成，非 AI 文本产出）
// 注意：src/main/store.js、test/test-store.js 是真实源码，不可被 "store" 误伤
const EXCLUDE = /node_modules|store\.json|store\.backup|store-doctor|_libs\.txt|_proc\.txt|_diag|_diffstats|\.bak$|\.(png|ico|jpg|jpeg|gif|webp)$/i;

function tokenOf(text) {
  let cjk = 0, asc = 0;
  for (const ch of text) {
    if (ch.codePointAt(0) > 0x2e80) cjk++; else asc++;
  }
  return { cjk, asc, tok: Math.round(cjk * 1.0 + asc / 3.6) };
}

// ---------- A) 当前代码净量 ----------
const files = cp.execSync('git ls-files').toString().split(/\r?\n/)
  .filter(f => f && !EXCLUDE.test(f));
const rows = [];
let totL = 0, totC = 0, totTok = 0;
for (const f of files) {
  let t;
  try { t = fs.readFileSync(f, 'utf8'); } catch { continue; }
  const { cjk, asc, tok } = tokenOf(t);
  rows.push({ f, lines: t.split(/\r?\n/).length, chars: cjk + asc, tok });
  totL += t.split(/\r?\n/).length; totC += cjk + asc; totTok += tok;
}
rows.sort((a, b) => b.tok - a.tok);
console.log('=== A) 当前代码净量（最终有效产出）===');
console.log('文件'.padEnd(38) + '行'.padStart(6) + '字符'.padStart(9) + '估token'.padStart(9));
console.log('-'.repeat(66));
for (const r of rows) {
  console.log(r.f.padEnd(38) + String(r.lines).padStart(6) + String(r.chars).padStart(9) + String(r.tok).padStart(9));
}
console.log('-'.repeat(66));
console.log('合计'.padEnd(38) + String(totL).padStart(6) + String(totC).padStart(9) + String(totTok).padStart(9));

// ---------- B) git 累计 diff（AI 实际吐出量）----------
const numstat = cp.execSync('git log --pretty=tformat: --numstat').toString().split(/\r?\n/);
let add = 0, del = 0;
const touched = new Set();
for (const l of numstat) {
  const m = l.match(/^(\d+)\t(\d+)\t(.+)$/);
  if (m && !EXCLUDE.test(m[3])) { add += +m[1]; del += +m[2]; touched.add(m[3]); }
}
// 每行代码的平均 token（用当前净量校准）
const tokPerLine = totTok / totL;
const churnTok = Math.round((add + del) * tokPerLine);
console.log('\n=== B) git 累计 diff（AI 实际吐出量，含返工）===');
console.log(`累计新增 ${add.toLocaleString()} 行 + 删除 ${del.toLocaleString()} 行 = ${add + del} 行`);
console.log(`每行均 ${tokPerLine.toFixed(2)} token → 累计吐出 ≈ ${churnTok.toLocaleString()} token`);
console.log(`返工倍率 = ${(churnTok / totTok).toFixed(2)}x（吐出量 / 最终净量）`);
console.log(`涉及文件 ${touched.size} 个`);

// ---------- 汇总 ----------
console.log('\n=== 汇总 ===');
console.log(`最终有效产出（净量）  ≈ ${totTok.toLocaleString()} token`);
console.log(`累计吐出（含返工）    ≈ ${churnTok.toLocaleString()} token`);
console.log(`其中被改掉的无效产出  ≈ ${(churnTok - totTok).toLocaleString()} token`);
console.log(`（这是纯"输出侧"估算；输入侧每轮还要叠加历史全量回传，那部分见 store.json 计费记录）`);
