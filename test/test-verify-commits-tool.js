// test/test-verify-commits-tool.js — tools/verify-commits.js 的冒烟（纯 node + git）
//
// 为什么值得测：这个工具的意义是「中间那些提交也验过」——它自己要是错报 PASS，整套拆批次验收就是假的。
// 所以夹具里**故意造一个坏提交**：第 1 笔把仓库原样提交（绿），第 2 笔往 CODEMAP 功能索引里
// 写回一个行号锚点（2026-12 行号退役后，check-codemap 的 I 防回流段必须红；旧夹具「app.js 插 30 行
// 让行号锚点漂出 ±20」的造坏手法随 A 段一起退役 —— 符号锚点不怕插行，那正是这次迁移买的东西）。
// 工具要能分别给出 PASS / FAIL，并以非零退出结尾。
// 夹具是把本仓库**已跟踪文件**复制到一个临时仓库（几秒），不碰本仓库。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
// 内部开发文档不随仓库公开（2026-12，见 .gitignore）：公开克隆里没有 CODEMAP/HANDOFF，
// 「验锚点」无从谈起 —— 明说 SKIP 并 exit 0，不造夹具、不假装跑过（陷阱 53 的形状）。
if (!fs.existsSync(path.join(ROOT, 'CODEMAP.md')) || !fs.existsSync(path.join(ROOT, 'HANDOFF.md'))) {
  console.log('SKIP: CODEMAP.md / HANDOFF.md 不在（内部开发文档不入库，公开克隆属正常）');
  console.log('VERIFY-COMMITS-TOOL skipped');
  process.exit(0);
}
const TOOL = path.join(ROOT, 'tools', 'verify-commits.js');
let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); console.error('FAIL ' + name); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-commits-repo-'));
const git = (...args) => execFileSync('git', ['-C', tmp, ...args], { encoding: 'utf8' }).trim();

// 夹具 = 本仓库当前**已跟踪**的那些文件（不含 node_modules / userdata / 临时探针）
for (const rel of execFileSync('git', ['-C', ROOT, 'ls-files'], { encoding: 'utf8' }).split('\n').filter(Boolean)) {
  const dst = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(ROOT, rel), dst);
}
// 再补上「CODEMAP 文件清单引用了、但还没提交」的那些 —— 否则第一笔会因为
// 「清单行指向的文件在夹具里不存在」而红，那是夹具不完整，不是工具坏了。
const refRows = [];
for (const line of fs.readFileSync(path.join(ROOT, 'CODEMAP.md'), 'utf8').split(/\r?\n/)) {
  const m = /^\|\s*([^|]+?)\s*\|\s*~(\d+)\s*\|/.exec(line);
  if (m) refRows.push(m[1].trim());
}
for (const rel of refRows) {
  const src = path.join(ROOT, rel);
  const dst = path.join(tmp, rel);
  if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
// 内部开发文档已退出 git（2026-12 首次公开前拍板）但**留在盘上**：上面的 ls-files 不再包含
// CODEMAP/HANDOFF，而本测试的夹具语义是「开发者的完整树」（check-codemap 要拿它们验锚点）。
// 不补的话夹具里没有 CODEMAP → 工具 SKIP → 「坏提交必须红」全部假绿翻红。公开克隆里本测试
// 在文件头就 SKIP，走不到这里。
for (const rel of ['CODEMAP.md', 'HANDOFF.md', 'CHANGELOG-batches.md']) {
  const src = path.join(ROOT, rel);
  const dst = path.join(tmp, rel);
  if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
  fs.copyFileSync(src, dst);
}
// 夹具的 .gitignore 是从本仓库抄的，里面挡着这三份文档 → git add -A 不收它们 →
// 工具的 worktree 物化出来没有 CODEMAP → check-codemap SKIP → 「坏提交必须红」全假绿。
// 夹具语义是「开发者的完整树」，这三份必须被跟踪：force-add 压过 ignore 规则（不动 .gitignore 本身）。
const DOC_REL = ['CODEMAP.md', 'HANDOFF.md', 'CHANGELOG-batches.md'];
git('init', '-q');
git('config', 'core.autocrlf', 'false'); // 免掉一大批「LF 会被换成 CRLF」的噪声警告
git('config', 'user.email', 'test@example.invalid');
git('config', 'user.name', 'verify-commits test');

// 第一笔必须是**绿的**（它是「工具能不能判绿」的基准）。文档里那些数字（索引行号 / 清单 ~N）是派生量，
// 先在夹具里就地同步一遍 —— 免得这个测试因为「本仓库工作区的文档没更新数字」而红（那不是工具的问题）。
spawnSync(process.execPath, [path.join(tmp, 'tools', 'fix-codemap-lines.js'), '--repo', tmp], { encoding: 'utf8' });
const pre = spawnSync(process.execPath, ['tools/check-codemap.js'], { cwd: tmp, encoding: 'utf8' });
if (pre.status !== 0) {
  console.error('夹具第一笔就不绿：本仓库工作区的文档与代码不同步（先跑 `npm run codemap` 看问题，或 node tools/fix-codemap-lines.js 同步数字）。');
  console.error((pre.stdout || '').split('\n').filter((l) => /^\s+(CODEMAP|HANDOFF)/.test(l)).slice(0, 6).join('\n'));
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(1);
}
git('add', '-A');
git('add', '-f', ...DOC_REL); // 见上面 DOC_REL 注释：ignore 挡着，必须 force 才进得了夹具的提交
git('commit', '-qm', '第一笔：原样的树（应该是绿的）');
const good = git('rev-parse', 'HEAD');

// 坏提交：往 CODEMAP 功能索引里写回一个行号锚点 —— I 防回流段必须红（行号已退役，见 CODEMAP 陷阱 100）
const cmPath = path.join(tmp, 'CODEMAP.md');
const cmText = fs.readFileSync(cmPath, 'utf8');
const idxHead = cmText.split(/\r?\n/).find((l) => l.includes('## app.js 功能索引'));
fs.writeFileSync(cmPath, cmText.replace(idxHead, idxHead + '\n- 夹具坏锚点：advanceStream 100（行号回流，必须红）'), 'utf8');
git('add', '-A');
git('commit', '-qm', '第二笔：CODEMAP 写回行号锚点（I 防回流 → 必须红）');
const bad = git('rev-parse', 'HEAD');

const run = (args) => spawnSync(process.execPath, [TOOL, '--repo', tmp, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });

// --- 一笔绿、一笔红 ---
const r = run([good, bad]);
check('有坏提交 → 退出码 1', r.status === 1, { status: r.status, err: r.stderr.slice(0, 200) });
check('绿的那笔报 PASS', new RegExp('^PASS  ' + good.slice(0, 7) + '\\b', 'm').test(r.stdout), r.stdout.split('\n').slice(0, 3));
check('红的那笔报 FAIL', new RegExp('^FAIL  ' + bad.slice(0, 7) + '\\b', 'm').test(r.stdout), r.stdout.split('\n').slice(0, 3));
check('红的那笔把锚点问题打出来（不是只说失败）', /CODEMAP:\d+/.test(r.stdout), r.stdout.split('\n').filter((l) => l.includes('CODEMAP')).slice(0, 2));
check('结尾给总数', /TOTAL 提交 2 个，没过 1 个/.test(r.stdout), r.stdout.trim().split('\n').slice(-2));
check('临时 worktree 已收干净（工作树只剩主仓库）', git('worktree', 'list').split('\n').length === 1, git('worktree', 'list'));

// --- --last N（HEAD 是坏那笔）---
const last = run(['--last', '1']);
check('--last 1 只看 HEAD → 1 个没过', last.status === 1 && /TOTAL 提交 1 个，没过 1 个/.test(last.stdout), last.stdout.trim().split('\n').slice(-2));

// --- --range 也要能用 ---
const range = run(['--range', good + '..' + bad]);
check('--range 走 rev-list → 1 个没过', range.status === 1 && /TOTAL 提交 1 个，没过 1 个/.test(range.stdout), range.stdout.trim().split('\n').slice(-2));

// --- 全绿时退出码 0 ---
const ok = run([good]);
check('全绿 → 退出码 0', ok.status === 0 && /TOTAL 提交 1 个，没过 0 个/.test(ok.stdout), { status: ok.status, out: ok.stdout.trim().split('\n').slice(-2) });

// --- 用法错 ---
const usage = run([]);
check('不给提交 → 退出码 2 并打印用法', usage.status === 2 && /用法/.test(usage.stderr), usage.status);

// --- 不存在的 sha：要报错而不是谎报绿 ---
const ghost = run(['deadbeefdeadbeefdeadbeefdeadbeefdeadbeef']);
check('不存在的 sha → 非零退出', ghost.status !== 0, { status: ghost.status, out: ghost.stdout.trim().split('\n').slice(0, 2) });

fs.rmSync(tmp, { recursive: true, force: true });
console.log('');
console.log(`VERIFY-COMMITS-TOOL pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
