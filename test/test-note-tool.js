// test/test-note-tool.js — tools/note.js 的冒烟（纯 node）
//
// 为什么值得测：2026-12 文档瘦身批次把论证迁进 docs/notes/（单份最大 250KB），
// note.js 是「只取命中段」的唯一取回路径 —— 它要是静默截断/假绿/整读档案，
// 瘦身省下的钱就原样付回去（CODEMAP 陷阱 102）。这里钉：
//   ① `陷阱 N` 只回那一条（编号行到下一编号行为止，含缩进续行；不带邻条）；
//   ② 关键词按段取回（多关键词 AND；--file 限定一份档案）；
//   ③ 无命中 exit 1 且明说（不给「看起来没事」的空输出）；档案缺失/用法错 exit 2；
//   ④ 单段 6KB / 总 24KB 双闸：超限**明说**截断/未展示，绝不静默；
//   ⑤ --list 列档案与体积；_backup-* 不参与检索；
//   ⑥ 闸门按**字节**计（陷阱 103：中文 1 字符 3 字节，字符口径会让闸门虚设一倍）——
//     夹具钉「字符数不超但字节超」：大段必须真截断、宽词总输出必须真的 ≤24KB+概要；
//   ⑦ CHANGELOG-batches.md（根目录 329KB 流水账）也在检索范围，--file 可限定它。
// 夹具 = 真档案（docs/notes/ 不入库，公开克隆由 run-tests 打 SKIP）。只读，不写任何文件。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const NOTES = path.join(root, 'docs', 'notes');
if (!fs.existsSync(path.join(NOTES, 'codemap-traps.md'))) {
  console.log('SKIP: docs/notes/ 不在（内部论证档案不入库，公开克隆属正常）');
  process.exit(0);
}
let pass = 0, fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); console.error('FAIL ' + name); }
};
const run = (...args) => spawnSync(process.execPath, [path.join(root, 'tools', 'note.js'), ...args], { encoding: 'utf8', cwd: root });

// --- ① 陷阱 N：只回那一条 ---
{
  const r = run('陷阱', '5');
  const src = fs.readFileSync(path.join(NOTES, 'codemap-traps.md'), 'utf8').split('\n');
  const a = src.findIndex((l) => /^5\.\s/.test(l));
  let b = a + 1; while (b < src.length && !/^\d+[a-z]?\.\s/.test(src[b])) b++;
  const want = src.slice(a, b).join('\n');
  check('陷阱 5：exit 0 + 带 [文件:行号] 出处', r.status === 0 && r.stdout.includes(`[codemap-traps.md:${a + 1}]`), { status: r.status, head: r.stdout.slice(0, 80) });
  check('陷阱 5：正文与档案逐字一致（含缩进续行）', r.stdout.includes(want), { wantLen: want.length });
  check('陷阱 5：不带邻条（4. / 6. 的编号行不出现）', !/^4\.\s/m.test(r.stdout) && !/^6\.\s/m.test(r.stdout));
  const miss = run('陷阱', '9999');
  check('不存在的编号 → exit 1 且明说（不假绿）', miss.status === 1 && /没有编号行/.test(miss.stderr), { status: miss.status });
}

// --- ② 关键词按段取回 ---
{
  const r = run('--file', 'codemap-traps.md', 'HIST_TOOL_MAX');
  check('关键词命中：exit 0 + NOTE hits= 概要 + 出处行', r.status === 0 && /NOTE hits=\d+ shown=\d+/.test(r.stdout) && /\[codemap-traps\.md:\d+\]/.test(r.stdout), { status: r.status, tail: r.stdout.slice(-120) });
  check('--file 限定：只回 codemap-traps.md 的段', !/\[(?!codemap-traps\.md)[\w-]+\.md:/.test(r.stdout));
  const multi = run('--file', 'codemap-traps.md', 'HIST_TOOL_MAX', 'HIST_TOOL_BUDGET');
  check('多关键词 AND：命中数 ≤ 单关键词', multi.status === 0 && parseInt(/hits=(\d+)/.exec(multi.stdout)[1], 10) <= parseInt(/hits=(\d+)/.exec(r.stdout)[1], 10));
  const none = run('zzz_不存在的词_zzz');
  check('无命中 → exit 1 且明说换关键词', none.status === 1 && /无命中/.test(none.stderr), { status: none.status });
}

// --- ③ 用法错 / 档案缺失 ---
{
  const noArgs = run();
  check('无参数 → exit 2 + 用法', noArgs.status === 2 && /用法/.test(noArgs.stderr));
  const badFile = run('--file', 'no-such-note.md', 'x');
  check('--file 指不存在的档案 → exit 2 + 列出现有档案', badFile.status === 2 && /不存在/.test(badFile.stderr) && /codemap-traps\.md/.test(badFile.stderr));
}

// --- ④ 预算闸门：超限明说，不静默；按字节计（陷阱 103） ---
{
  // 大段（cvHeightLedger ~13KB 字节 / ~6.8K 字符）：字节口径下必须真截断且带指路声明。
  // 旧断言「要么全文要么带声明」在字符口径下「全文放行」也算过 —— 正是漏网形状，这里钉死字节。
  const r = run('--file', 'codemap-app-index.md', 'cvHeightLedger');
  check('大段命中：字节超 6KB 必须截断且带 read_file 指路（字符数不超不算装下）',
    r.status === 0 && /…（本段超 6KB 截断，全文 read_file docs\/notes\/codemap-app-index\.md start_line=\d+/.test(r.stdout), { status: r.status, bytes: Buffer.byteLength(r.stdout, 'utf8') });
  // 总预算：宽词多段命中。概要行会列未展示段的出处（本身占体积），放宽到 24KB + 8KB 概要余量；
  // 关键是**必须真的停了**（有未展示声明），而不是字符口径下放行 48KB。
  const wide = run('批次');
  const over = /另有 \d+ 段未展示/.test(wide.stdout);
  const wideBytes = Buffer.byteLength(wide.stdout, 'utf8');
  check('宽词命中：超 24KB 必须明说未展示段数与出处（或全部装下）',
    wide.status === 0 && (over ? /→ 加关键词收窄/.test(wide.stdout) : wideBytes <= 24 * 1024), { status: wide.status, bytes: wideBytes, over });
  check('宽词命中：总输出字节 ≤ 24KB + 8KB 概要余量（字符口径会放行 ~48KB，此断言拦它）',
    wideBytes <= 32 * 1024, { bytes: wideBytes });
  // 陷阱 N 特例同样按字节：找一条字节超 6KB 的陷阱（如有）验证截断声明；没有则验证小条全文
  const traps = fs.readFileSync(path.join(NOTES, 'codemap-traps.md'), 'utf8').split('\n');
  const starts = []; traps.forEach((l, i) => { if (/^\d+[a-z]?\.\s/.test(l)) starts.push(i); });
  let bigIdx = -1;
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < starts.length ? starts[k + 1] : traps.length;
    if (Buffer.byteLength(traps.slice(starts[k], end).join('\n'), 'utf8') > 6 * 1024) { bigIdx = k; break; }
  }
  if (bigIdx >= 0) {
    const num = /^(\d+[a-z]?)\./.exec(traps[starts[bigIdx]])[1];
    const r2 = run('陷阱', num);
    check(`陷阱 ${num}（字节超 6KB）：截断声明 + 指路行号`, r2.status === 0 && /…（本条超 6KB 截断，全文 read_file docs\/notes\/codemap-traps\.md start_line=\d+/.test(r2.stdout), { status: r2.status });
  } else {
    const r2 = run('陷阱', '5');
    check('陷阱特例：无超 6KB 条目时小条全文（口径自检）', r2.status === 0 && !/截断/.test(r2.stdout));
  }
}

// --- ⑤ --list 与备份排除 ---
{
  const r = run('--list');
  check('--list：exit 0 + 列档案与 KB', r.status === 0 && /codemap-traps\.md\s+\d+\.\dKB/.test(r.stdout), { status: r.status });
  check('--list 不列 _backup-*（备份不参与检索）', !/_backup-/.test(r.stdout));
  const bk = run('--file', '_backup-CODEMAP-pre-slim.md', '批次');
  check('--file 显式指备份也拒绝（备份不是档案）', bk.status === 2);
}

// --- ⑥ CHANGELOG-batches.md 纳入检索（根目录特例） ---
if (fs.existsSync(path.join(root, 'CHANGELOG-batches.md'))) {
  const lst = run('--list');
  check('--list 列出 CHANGELOG-batches.md 与体积', /CHANGELOG-batches\.md\s+\d+\.\dKB/.test(lst.stdout));
  const cl = run('--file', 'CHANGELOG-batches.md', '隐私批次');
  check('--file 限定流水账：命中且出处指根目录（不带 docs/notes/ 前缀）',
    cl.status === 0 && /\[CHANGELOG-batches\.md:\d+\]/.test(cl.stdout) && !/read_file docs\/notes\/CHANGELOG-batches/.test(cl.stdout), { status: cl.status });
  const noVal = run('--file');
  check('--file 缺值 → exit 2 + 明说（不把 undefined 当档案名）', noVal.status === 2 && /--file/.test(noVal.stderr), { status: noVal.status });
} else {
  console.log('  skip CHANGELOG-batches.md 不在（公开克隆属正常）');
}

console.log('');
console.log(`NOTE-TOOL pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);