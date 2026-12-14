// test/test-stage-hunks-tool.js — tools/stage-hunks.js 的冒烟（纯 node + git）
//
// 为什么值得测：这个工具**会改索引**（暂存不属于当前批次的那几行，正是拆批次时最容易出错的一步），
// 而它的两个安全网必须一直成立：签名必须**恰好命中一块**（否则挑错块、把别的批次的改动带走），
// 以及 `--verify` 那条不变量（索引 + 全部 hunk == 工作区）—— 不变量破了说明它重建内容的方式是错的，
// 那它暂存进去的东西也不可信。夹具是临时仓库，不碰本仓库。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const TOOL = path.join(__dirname, '..', 'tools', 'stage-hunks.js');
let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); console.error('FAIL ' + name); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-hunks-'));
const git = (...args) => execFileSync('git', ['-C', tmp, ...args], { encoding: 'utf8' });
const run = (...args) => spawnSync(process.execPath, [TOOL, '--repo', tmp, ...args], { encoding: 'utf8' });
const file = path.join(tmp, 'notes.txt');
const read = () => fs.readFileSync(file, 'utf8');
const cached = () => git('diff', '--cached');

git('init', '-q');
git('config', 'core.autocrlf', 'false'); // 夹具里让索引与工作区逐字节相同，断言才看得清
git('config', 'user.email', 'test@example.invalid');
git('config', 'user.name', 'stage-hunks test');
const base = Array.from({ length: 30 }, (_, i) => 'line-' + String(i + 1).padStart(2, '0')).join('\n') + '\n';
fs.writeFileSync(file, base, 'utf8');
git('add', '-A');
git('commit', '-qm', 'base');

// 三处互不相邻的改动（-U0 下就是三块）：ALPHA 是替换、BETA 也是替换、GAMMA 是**纯插入**。
// ALPHA 与 GAMMA 故意共用一个 `shared-token` —— 用来试「签名不唯一」。
const edited = base
  .replace('line-05', 'ALPHA-EDIT shared-token\nline-05')
  .replace('line-15', 'BETA-EDIT only-here')
  .replace('line-25', 'GAMMA-EDIT shared-token\nline-25');
fs.writeFileSync(file, edited, 'utf8');

// --- 先看有几块 ---
const listed = run('notes.txt', '--list');
check('--list 退出码 0', listed.status === 0, listed.stderr);
check('--list 报出 3 块', /3 个未暂存 hunk/.test(listed.stdout), listed.stdout.split('\n')[0]);
check('--list 逐块给头部', /#0 @@/.test(listed.stdout) && /#2 @@/.test(listed.stdout));

// --- 不变量自检 ---
const v1 = run('notes.txt', '--verify');
check('--verify 通过（索引+全部 hunk == 工作区）', v1.status === 0 && /逐字相同/.test(v1.stdout), v1.stdout.trim());

// --- 签名不唯一必须拒绝（挑错块=把别的批次带走）---
const beforeIdx = cached();
const ambiguous = run('notes.txt', 'shared-token');
check('签名命中 2 块 → 退出码 3', ambiguous.status === 3, ambiguous.status);
check('签名不唯一时不改索引', cached() === beforeIdx && beforeIdx === '');
check('签名不唯一时说清命中几块', /命中 2 个 hunk/.test(ambiguous.stderr), ambiguous.stderr.trim());

// --- 只暂存 BETA 那块 ---
const wtBefore = read();
const one = run('notes.txt', 'BETA-EDIT');
check('挑一块：退出码 0', one.status === 0, one.stderr);
check('挑一块：打印 1/3', /1\/3 个 hunk/.test(one.stdout), one.stdout.trim());
check('暂存内容只有 BETA（不含 ALPHA/GAMMA）', cached().includes('BETA-EDIT only-here') && !cached().includes('ALPHA-EDIT') && !cached().includes('GAMMA-EDIT'), cached().split('\n').filter((l) => l.startsWith('+') || l.startsWith('-')));
check('numstat = 1 增 1 删（BETA 是替换块）', /1\t1\tnotes\.txt/.test(git('diff', '--cached', '--numstat')), git('diff', '--cached', '--numstat'));
check('工作区文件一个字节没动', read() === wtBefore);

// --- 暂存之后不变量仍要成立（hunk 行号是相对索引的，不是相对 HEAD）---
const v2 = run('notes.txt', '--verify');
check('暂存一块后 --verify 仍通过', v2.status === 0 && /逐字相同/.test(v2.stdout), v2.stdout.trim());
const listed2 = run('notes.txt', '--list');
check('剩下 2 块没暂存', /2 个未暂存 hunk/.test(listed2.stdout), listed2.stdout.split('\n')[0]);

// --- 一次挑两块 ---
const two = run('notes.txt', 'ALPHA-EDIT', 'GAMMA-EDIT');
check('一次挑两块：退出码 0', two.status === 0, two.stderr);
check('一次挑两块：2/2', /2\/2 个 hunk/.test(two.stdout), two.stdout.trim());
check('工作区已无未暂存改动', git('diff', '--', 'notes.txt').trim() === '');
check('索引里三处改动齐全', ['ALPHA-EDIT', 'BETA-EDIT', 'GAMMA-EDIT'].every((m) => git('show', ':notes.txt').includes(m)));

// --- 没有未暂存改动时的退出码 ---
const none = run('notes.txt', '--list');
check('没有未暂存改动 → 退出码 2', none.status === 2, none.status);

// --- 用法错 ---
const usage = run('notes.txt');
check('不给动作 → 退出码 3 并打印用法', usage.status === 3 && /用法/.test(usage.stderr), usage.status);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('');
console.log(`STAGE-HUNKS-TOOL pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
