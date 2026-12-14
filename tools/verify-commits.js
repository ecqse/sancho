// tools/verify-commits.js — 逐个提交验文档锚点（纯 node + git；开发流程工具，非产品运行时，不联网）
//
// 为什么需要：三层检查（工作区跑 check-codemap / npm test / e2e）**全都只看最终树**。
// 拆批次提交时，中间那些提交谁都没验过 —— 而「拆成若干个能独立站住的提交」正是为了 `git bisect`
// 能落在可用的树上。实锤：P1-5 那笔的 +8 行位移把 CODEMAP 里 4 个陈旧锚点推出 ±20 容差
// （renderKeySecurityNote / renderModelPicker / #set-model input / 陷阱 7 的 syncProviderToFields），
// 工作区全绿、那个中间提交 BAD=4；照文档的行号跳过去会读到别的函数体。
//
// 做法：把每个提交的树**真物化**成一份 checkout（`git worktree add --detach`，落在系统临时目录），
// 在里面跑**真的** tools/check-codemap.js —— 不复制检查逻辑（复制的那份必然先漂），
// 也不挑文件（E 段要按文件清单读几十个文件的行数）。
// 副作用：会在 <repo>/.git/worktrees 下短暂登记一个 worktree，结束即移除；
// 异常中断残留的话 `git worktree prune` 收掉（本工具每次结尾也会兜一次）。
//
// 用法：
//   node tools/verify-commits.js <sha> [<sha> ...]    逐个验（顺序即给定顺序）
//   node tools/verify-commits.js --last 6             验最近 6 个提交（含 HEAD，按时间正序）
//   node tools/verify-commits.js --range A..B         等价 git rev-list --reverse A..B
//   加 --repo <dir> 指定仓库（测试用）；加 --keep 保留没通过的那些 checkout（看现场）
// 退出码：0 全过 / 1 有提交没过（就这么给脚本用）/ 2 用法错
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const argv = process.argv.slice(2);
const opts = { repo: path.join(__dirname, '..'), last: 0, range: '', keep: false, shas: [] };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--repo') opts.repo = path.resolve(argv[++i]);
  else if (a === '--last') opts.last = parseInt(argv[++i], 10);
  else if (a === '--range') opts.range = argv[++i];
  else if (a === '--keep') opts.keep = true;
  else if (a.startsWith('--')) { console.error('未知参数 ' + a); process.exit(2); }
  else opts.shas.push(a);
}
const git = (args) => execFileSync('git', ['-C', opts.repo, ...args], { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }).trim();

let list = opts.shas.slice();
if (opts.range) list = list.concat(git(['rev-list', '--reverse', opts.range]).split('\n').filter(Boolean));
if (opts.last) list = list.concat(git(['rev-list', '--reverse', '-n', String(opts.last), 'HEAD']).split('\n').filter(Boolean));
list = [...new Set(list)];
if (!list.length) {
  console.error('用法：node tools/verify-commits.js <sha>... | --last N | --range A..B  [--repo <dir>] [--keep]');
  process.exit(2);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-commits-'));
let failed = 0;
const kept = [];

for (const sha of list) {
  const short = sha.slice(0, 7);
  const wt = path.join(tmpRoot, short); // 必须不存在：mkdtemp 建的是父目录
  let ok = false;
  let note = '';
  try {
    git(['worktree', 'add', '--detach', '--quiet', wt, sha]);
    const r = spawnSync(process.execPath, ['tools/check-codemap.js'], { cwd: wt, encoding: 'utf8', maxBuffer: 1 << 26 });
    const out = (r.stdout || '') + (r.stderr || '');
    const appLines = fs.readFileSync(path.join(wt, 'src/renderer/app.js'), 'utf8').split('\n').length - 1;
    const cssLines = fs.readFileSync(path.join(wt, 'src/renderer/styles.css'), 'utf8').split('\n').length - 1;
    // 内部开发文档不入库（2026-12，见 .gitignore）：新提交里没有 CODEMAP 时不读它 ——
    // check-codemap 自己会明说 SKIP 并 exit 0，这里只把「声明 ?」如实标出来
    const cmPath = path.join(wt, 'CODEMAP.md');
    const cm = fs.existsSync(cmPath) ? fs.readFileSync(cmPath, 'utf8') : '';
    const declApp = (/app\.js\s+(\d+)\+/.exec(cm) || [])[1];
    const last = out.trim().split('\n').pop() || '(检查器没有输出)';
    ok = r.status === 0;
    note = `app.js=${appLines}（声明 ${declApp || '?'}+） styles.css=${cssLines}  →  ${last}`;
    if (!ok) {
      failed++;
      const problems = out.split('\n').filter((l) => /^\s+(CODEMAP|HANDOFF)/.test(l)).slice(0, 12);
      for (const p of problems) note += '\n      ' + p.trim();
      if (opts.keep) kept.push(wt);
    }
  } catch (e) {
    failed++;
    ok = false;
    note = '拿不到这个提交的树或检查器跑不起来：' + String(e.message).split('\n')[0];
  } finally {
    if (!(opts.keep && !ok)) {
      try { git(['worktree', 'remove', '--force', wt]); } catch { try { git(['worktree', 'prune']); } catch {} }
    }
  }
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${short}  ${note}`);
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
console.log('');
console.log(`TOTAL 提交 ${list.length} 个，没过 ${failed} 个`);
if (kept.length) console.log('保留的 checkout（自己删或看现场）：\n  ' + kept.join('\n  '));
process.exit(failed ? 1 : 0);
