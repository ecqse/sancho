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
//   ⑦ CHANGELOG-batches.md（根目录 329KB 流水账）也在检索范围，--file 可限定它；
//   ⑧ 截断不许吞关键词（陷阱 104）：超限段取**命中居中窗口**，输出必须含所查词；
//     陷阱 N 特例取头 4KB+尾 2KB，尾行（修法结论）必须在——「hits=1 却看不见词」是假答案；
//   ⑨ 多词 AND（陷阱 105）：窗口覆盖全部命中的跨距；装不下的词显式指路，绝不静默吞。
//     拆段后真档案可能没有多词大段夹具 → 用临时档案 _t-multiword-probe.md（跑完即删）
//     钉死两条路径：跨距 ≤6KB 两词都可见 / 跨距超 6KB 第二词显式指路。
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

// 段切分用真源模块（与 note.js / check-codemap K 闸同一份规则，防口径漂移）；
// 字节截断复刻 note.js（夹具动态找，不写死行号/符号——档案拆段后夹具自适应）
const { segments: segsOf } = require('../tools/note-segments.js');
const cutB = (s, max) => {
  if (Buffer.byteLength(s, 'utf8') <= max) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= max) lo = mid; else hi = mid - 1; }
  return s.slice(0, lo);
};
const noteFiles = () => fs.readdirSync(NOTES).filter((x) => x.endsWith('.md') && !x.startsWith('_backup-')).sort();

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
  // 大段夹具动态找：cvHeightLedger 在**本档案**的命中段（可能不止一段）——
  // 有超 6KB 的命中段 → 必须真截断且带指路声明；全部 ≤6KB → 每段全文返回且无截断声明
  //（拆段后不许假截断；也不许拿「别的段恰好变小」冒充本查询的段变小）。
  const aiSegs = segsOf(fs.readFileSync(path.join(NOTES, 'codemap-app-index.md'), 'utf8').split('\n'))
    .filter((s) => s.text.toLowerCase().includes('cvheightledger'));
  const cvBig = aiSegs.some((s) => Buffer.byteLength(s.text, 'utf8') > 6 * 1024);
  const r = run('--file', 'codemap-app-index.md', 'cvHeightLedger');
  if (cvBig) {
    check('大段命中：字节超 6KB 必须截断且带 read_file 指路（字符数不超不算装下）',
      r.status === 0 && /…（本段超 6KB，已取命中「cvHeightLedger」居中窗口；全文 read_file docs\/notes\/codemap-app-index\.md start_line=\d+/.test(r.stdout), { status: r.status, bytes: Buffer.byteLength(r.stdout, 'utf8') });
  } else {
    check('cvHeightLedger 命中段全部 ≤6KB：每段全文返回且无截断声明（拆段后不许假截断）',
      r.status === 0 && aiSegs.length > 0 && !/本段超 6KB/.test(r.stdout) && aiSegs.every((s) => r.stdout.includes(s.text)), { status: r.status, segs: aiSegs.length });
  }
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
    check(`陷阱 ${num}（字节超 6KB）：头尾截断声明 + 指路行号`, r2.status === 0 && /…（本条超 6KB，头 4KB \+ 尾 2KB；尾段起于第 \d+ 行，全文 read_file docs\/notes\/codemap-traps\.md start_line=\d+/.test(r2.stdout), { status: r2.status });
    // 陷阱 104：截头会吞尾行（修法结论）——尾行必须真的在输出里
    const end = bigIdx + 1 < starts.length ? starts[bigIdx + 1] : traps.length;
    const lastLine = traps.slice(starts[bigIdx], end).filter((l) => l.trim()).pop().trim();
    check(`陷阱 ${num}：尾行（结论）在输出里（截头吞尾 = 假答案）`, r2.stdout.includes(lastLine), { lastLine: lastLine.slice(0, 60) });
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

// --- ⑦ 截断不许吞关键词（陷阱 104）：动态找「全文件唯一、且在超 6KB 段尾部」的词 ---
{
  // 复刻段切分（与 note.js 同规则），在真档案里找漏网形状的活夹具：
  // 词只出现一次 + 落在段头 6KB 之外 ⇒ 截头实现必吞词，居中窗口必含词。
  let fixture = null;
  for (const f of noteFiles()) {
    const text = fs.readFileSync(path.join(NOTES, f), 'utf8');
    for (const s of segsOf(text.split('\n'))) {
      if (Buffer.byteLength(s.text, 'utf8') <= 6 * 1024) continue;
      const head = cutB(s.text, 6 * 1024).toLowerCase();
      const tail = s.text.slice(cutB(s.text, 6 * 1024).length);
      const w = [...new Set(tail.match(/[A-Za-z_][A-Za-z0-9_]{7,}/g) || [])]
        .find((x) => !head.includes(x.toLowerCase()) && text.split(x).length === 2);
      if (w) { fixture = { f, word: w, start: s.start }; break; }
    }
    if (fixture) break;
  }
  if (fixture) {
    const r = run('--file', fixture.f, fixture.word);
    check(`词在段尾（${fixture.f}:${fixture.start} 查 ${fixture.word}）：输出必须含所查词（截头吞词 = 假答案）`,
      r.status === 0 && r.stdout.toLowerCase().includes(fixture.word.toLowerCase()), { status: r.status, hits: (r.stdout.match(/NOTE hits=\d+/) || ['?'])[0] });
    check('居中窗口：声明含「居中窗口」+ 窗口行号指路', /已取命中「[^」]+」居中窗口/.test(r.stdout) && /（窗口起于第 \d+ 行）/.test(r.stdout));
  } else {
    console.log('  skip 段尾唯一词夹具（档案里没有这个形状了——盲区被拆段消灭属好事）');
  }
}

// --- ⑧ 多词 AND：窗口必须覆盖全部命中（陷阱 105：只锚首词会吞第二个词）---
{
  // 夹具 A（跨距超 6KB）：大段里首尾各一个全文件唯一词 ⇒ 装不下，第二个词必须**显式指路**（不许静默吞）
  // 夹具 B（跨距 ≤6KB 但 >3KB）：旧「首词±3KB」窗口必吞 B，新「整跨入窗」必须两词都可见
  let far = null, near = null;
  for (const f of noteFiles()) {
    const text = fs.readFileSync(path.join(NOTES, f), 'utf8');
    const uniq = (w) => text.split(w).length === 2;
    for (const s of segsOf(text.split('\n'))) {
      if (Buffer.byteLength(s.text, 'utf8') <= 6 * 1024) continue;
      const head = s.text.slice(0, 1200), tail = s.text.slice(-1200);
      const wa = [...new Set(head.match(/[A-Za-z_][A-Za-z0-9_]{7,}/g) || [])].find((w) => uniq(w) && s.text.indexOf(w) < 1200);
      if (!wa) continue;
      const wbFar = [...new Set(tail.match(/[A-Za-z_][A-Za-z0-9_]{7,}/g) || [])]
        .find((w) => uniq(w) && w !== wa && s.text.lastIndexOf(w) > s.text.length - 1200);
      if (wbFar && !far) far = { f, start: s.start, wa, wb: wbFar };
      if (!near) {
        const atA = s.text.indexOf(wa);
        const mid = s.text.slice(atA);
        const wbNear = [...new Set(mid.match(/[A-Za-z_][A-Za-z0-9_]{7,}/g) || [])].find((w) => {
          if (!uniq(w) || w === wa) return false;
          const d = Buffer.byteLength(s.text.slice(atA, s.text.indexOf(w, atA) + w.length), 'utf8');
          return d > 3.5 * 1024 && d < 5.5 * 1024;
        });
        if (wbNear) near = { f, start: s.start, wa, wb: wbNear };
      }
    }
    if (far && near) break;
  }
  if (far) {
    const r = run('--file', far.f, far.wa, far.wb);
    const o = r.stdout.toLowerCase();
    const bVisible = o.includes(far.wb.toLowerCase());
    const bPointed = new RegExp(`词「${far.wb.toLowerCase()}」在第 \\d+ 行，跨距超 6KB 未入窗；read_file`).test(o);
    check(`多词跨距超 6KB（${far.f}:${far.start}）：首词可见 + 第二词要么可见要么显式指路（静默吞 = 假答案）`,
      r.status === 0 && o.includes(far.wa.toLowerCase()) && (bVisible || bPointed), { status: r.status, bVisible, bPointed });
  } else console.log('  skip 多词远跨夹具（档案里没有这个形状了——拆段消灭属好事）');
  if (near) {
    const r = run('--file', near.f, near.wa, near.wb);
    const o = r.stdout.toLowerCase();
    check(`多词跨距 ≤6KB（${near.f}:${near.start}）：两词必须都可见（只锚首词的旧窗口必吞第二词）`,
      r.status === 0 && o.includes(near.wa.toLowerCase()) && o.includes(near.wb.toLowerCase()), { status: r.status, a: o.includes(near.wa.toLowerCase()), b: o.includes(near.wb.toLowerCase()) });
  } else console.log('  skip 多词近跨夹具（档案里没有这个形状了）');
  // 合成夹具（临时档案，跑完即删）：拆段消灭真夹具后，两条路径仍必须有测试盯着。
  // 段 = 单列表项一行；A 在头、B 在尾，中间填充中文（字节口径）。
  const probe = path.join(NOTES, '_t-multiword-probe.md');
  const pad = (bytes) => '填'.repeat(Math.ceil(bytes / 3));
  try {
    // 近跨：A→B 跨距 ~4.5KB（>3KB 旧窗口必吞 B；≤6KB 新窗口整跨入窗）
    fs.writeFileSync(probe, `- ZZPROBE_AAA ${pad(4400)} ZZPROBE_BBB\n`);
    const rn = run('--file', '_t-multiword-probe.md', 'ZZPROBE_AAA', 'ZZPROBE_BBB');
    const on = rn.stdout.toLowerCase();
    check('合成近跨（~4.5KB）：两词都可见（只锚首词±3KB 的旧窗口必吞第二词）',
      rn.status === 0 && on.includes('zzprobe_aaa') && on.includes('zzprobe_bbb'), { status: rn.status, a: on.includes('zzprobe_aaa'), b: on.includes('zzprobe_bbb') });
    // 远跨：A→B 跨距 ~9KB（超 6KB 装不下）→ B 必须显式指路（词 + 行号 + read_file）
    fs.writeFileSync(probe, `- ZZPROBE_AAA ${pad(9000)} ZZPROBE_BBB\n`);
    const rf = run('--file', '_t-multiword-probe.md', 'ZZPROBE_AAA', 'ZZPROBE_BBB');
    const of = rf.stdout.toLowerCase();
    check('合成远跨（~9KB）：首词可见 + 第二词显式指路（静默吞 = 假答案）',
      rf.status === 0 && of.includes('zzprobe_aaa') && !of.includes('zzprobe_bbb\n') && /词「zzprobe_bbb」在第 \d+ 行，跨距超 6kb 未入窗；read_file/.test(of), { status: rf.status, pointed: /词「zzprobe_bbb」/.test(of) });
    // 段尾唯一词（陷阱 104 的原始形状）：词只在段尾出现一次，截头实现必吞词。
    // 真档案拆段后这个形状消失了（⑦ 的 skip）——skip 不是绿，合成夹具把这条路径钉死。
    fs.writeFileSync(probe, `- ${pad(7000)} ZZPROBE_TAILONLY\n`);
    const rt = run('--file', '_t-multiword-probe.md', 'ZZPROBE_TAILONLY');
    const ot = rt.stdout.toLowerCase();
    check('合成段尾唯一词（~7KB 段）：输出必须含所查词 + 居中窗口声明（截头吞词 = 假答案）',
      rt.status === 0 && ot.includes('zzprobe_tailonly') && /已取命中「zzprobe_tailonly」居中窗口/.test(ot) && /（窗口起于第 \d+ 行）/.test(ot), { status: rt.status, has: ot.includes('zzprobe_tailonly') });
  } finally {
    try { fs.unlinkSync(probe); } catch {}
  }
}

console.log('');
console.log(`NOTE-TOOL pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);