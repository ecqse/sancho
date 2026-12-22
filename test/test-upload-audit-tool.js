// test/test-upload-audit-tool.js — tools/upload-audit.js 的冒烟（纯 node）
//
// 为什么值得测：这个工具是**上传前的最后一道闸**（用户 2026-12-20 定的规矩），而它错了没有任何症状 ——
// 判据永远「VERDICT: 绿」的审核器是最坏的一种：人因此更放心地把东西推出去。所以这里不测「报告好不好看」，
// 只钉三件会静默出错的事：
//   A. **每一道判据的正反两向**：红要真红（`git add -f` 塞进来的 pdf / 源码里的钥匙 shape / 本机真实用户名 /
//      名字像私人文档的文件），绿要真绿（test/ 夹具区的哨兵不许误伤成红 —— 误伤的下场是全仓永远红，
//      于是人人 --no-verify，链子就废了）。
//   B. **不回显明文**：命中只报 kind + 位置 + 长度 + 异字符数，输出里不许出现那把假钥匙的原文
//      （同 src/main/secrets.js 纪律②：诊断把明文打出来，等于把它写进这场对话自己的历史）。
//   C. 退出码语义：0 = 无红可上传 / 1 = 有红（拦）/ 2 = 判不出来（不是 git 仓库、参数错）。
//
// 夹具是一批**真 git 仓库**（`git init` 在 test/_tmp-uploadaudit/ 下，`_*` 被 .gitignore 忽略，跑完删）：
// 「被 .gitignore 挡住却被跟踪」这件事只有真 git 能造出来，桩不出来。
// FAIL 行同时写 stderr（陷阱 19：有的运行器退出码非 0 时只回显 stderr）。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync, execSync } = require('child_process');

const root = path.join(__dirname, '..');
const TOOL = path.join(root, 'tools', 'upload-audit.js');
const TMP = path.join(root, 'test', '_tmp-uploadaudit');

const tool = require(TOOL);           // 只为取 USERNAME（本机真实用户名）
const USERNAME = tool.USERNAME;

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else {
    fail++;
    const line = 'FAIL ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra).slice(0, 400));
    console.log('  ' + line);
    console.error(line);
  }
};

const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: root, encoding: 'utf8' });
const out = (r) => (r.stdout || '') + (r.stderr || '');

/* 假钥匙：**拼串构造**，免得本文件自己被判据③命中（它是 test/ 里的夹具，会进黄档，白添噪声）。
   拼完写进夹具文件时是连续的一把，扫得到。 */
const KEY = 'sk-' + 'Q7mZk2Lp9Rt4Xv8Bc3Nd6Wf1q';

/* ---------------- 夹具 ---------------- */
/* 提交一笔（历史面的夹具必须真提交，才造得出「误提交 → 删掉再提交」那个形状） */
function commitAll(dir, msg) {
  execSync('git -c user.email=a@example.com -c user.name=a -c core.autocrlf=false commit -q -m "' + msg + '"', { cwd: dir });
}
const sha = (dir, rev) => execSync('git rev-parse ' + rev, { cwd: dir, encoding: 'utf8' }).trim();

function mkrepo(name, files, forceAdd) {
  const dir = path.join(TMP, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const rel of Object.keys(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, files[rel]);
  }
  // `-c core.autocrlf=false`：夹具是 LF，别让本机的换行设置灌一屏 warning 到断言输出里
  execSync('git init -q', { cwd: dir });
  execSync('git -c core.autocrlf=false add -A', { cwd: dir });   // 尊重 .gitignore：私人文件在这里进不来
  for (const rel of (forceAdd || [])) {
    execSync('git -c core.autocrlf=false add -f "' + rel + '"', { cwd: dir }); // 唯一能塞进去的路
  }
  return dir;
}

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

try {
  /* ---- A1 干净仓库 → 绿 ---- */
  console.log('A1 干净仓库（占位符路径不误伤）');
  let d = mkrepo('clean', {
    '.gitignore': '*.pdf\n',
    'src/a.js': 'const a = 1;\n',
    'README.md': '示例路径 `C:\\Users\\<user>\\Desktop` · 邮箱 test@example.com\n',
  });
  let r = run(['--root', d]);
  check('clean → exit 0', r.status === 0, r.status);
  check('clean → VERDICT 绿', /VERDICT: 绿/.test(out(r)), out(r).slice(-200));
  check('占位符 <user> / example.com 没有误伤成红', !/红（拦/.test(out(r)) || /红（拦[^）]*：\n/.test(out(r)) === false, out(r).slice(-200));

  /* ---- A2 .gitignore 挡住却被 -f 塞进来 → 红（判据①） ---- */
  console.log('A2 git add -f 绕过 .gitignore');
  d = mkrepo('forced', {
    '.gitignore': '*.pdf\n',
    'src/a.js': 'const a = 1;\n',
    'docs/成绩单.pdf': '%PDF-1.4 fake\n',
  }, ['docs/成绩单.pdf']);
  r = run(['--root', d]);
  check('force-added pdf → exit 1', r.status === 1, r.status);
  check('点名了那个文件', /docs\/成绩单\.pdf/.test(out(r)), out(r).slice(0, 300));
  check('说清了是被 .gitignore 挡的', /不该进仓库/.test(out(r)) && /\*\.pdf/.test(out(r)), out(r).slice(0, 300));
  check('文件名词形那条也抓到了（成绩单）', /文件名像私人文档/.test(out(r)), out(r).slice(0, 400));

  /* ---- A3 源码里的钥匙形状 → 红（判据③，非夹具） ---- */
  console.log('A3 非夹具文件里的凭证形状');
  d = mkrepo('keysrc', {
    '.gitignore': '*.pdf\n',
    'src/key.js': 'module.exports = { apiKey: "' + KEY + '" };\n',
  });
  r = run(['--root', d]);
  check('src 里的钥匙 → exit 1', r.status === 1, r.status);
  check('点名到文件与行号', /src\/key\.js:1/.test(out(r)), out(r).slice(0, 300));
  check('报了 kind', /openai-sk/.test(out(r)), out(r).slice(0, 300));
  check('**不回显明文**（输出里没有那把假钥匙）', !out(r).includes(KEY), out(r).slice(0, 300));

  /* ---- A4 test/ 夹具区的哨兵 → 黄不拦（绿） ---- */
  console.log('A4 夹具区哨兵不许误伤成红');
  d = mkrepo('fixture', {
    '.gitignore': '*.pdf\n',
    'test/fx.js': 'const SENTINEL = "' + KEY + '";\n',
  });
  r = run(['--root', d]);
  check('test/ 里的钥匙 → exit 0（黄档）', r.status === 0, r.status);
  check('标成「test/ 夹具区」', /test\/ 夹具区/.test(out(r)), out(r).slice(0, 300));
  check('夹具档同样不回显明文', !out(r).includes(KEY), out(r).slice(0, 300));

  /* ---- A5 本机真实用户名 → 红（判据④） ---- */
  console.log('A5 本机真实用户名（USERNAME=' + JSON.stringify(USERNAME) + '）');
  if (USERNAME.length >= 3) {
    d = mkrepo('machinename', {
      '.gitignore': '*.pdf\n',
      'src/path.txt': 'was C:\\Users\\' + USERNAME + '\\Desktop\\sancho\n',
    });
    r = run(['--root', d]);
    check('本机用户名 → exit 1', r.status === 1, r.status);
    check('说清是「能反推出账户」的那件事', /本机真实用户名/.test(out(r)), out(r).slice(0, 300));
  } else {
    console.log('  skip 本机用户名短于 3 字符，跳过这一路');
  }

  /* ---- A6 名字像私人文档（路径词形，判据②） ---- */
  console.log('A6 路径词形');
  d = mkrepo('namelike', {
    '.gitignore': '*.pdf\n',
    'notes/我的简历.md': '# 2026 简历\n',
  });
  r = run(['--root', d]);
  check('简历 md → exit 1', r.status === 1, r.status);
  check('点名命中词', /命中词 简历/.test(out(r)), out(r).slice(0, 300));

  /* ---- A7 手机号 → 红 ---- */
  console.log('A7 手机号');
  // 拼串：本文件不该自己带一串连续的 11 位数字（否则审核器会命中**它自己**，那正是判据有效的证明，
  // 但会在真仓库审核里常驻一条红 —— 判据没错，是夹具写法的错）。
  const PHONE = '138' + '12345678';
  d = mkrepo('phone', { '.gitignore': '*.pdf\n', 'src/contact.md': '电话 ' + PHONE + '\n' });
  r = run(['--root', d]);
  check('手机号 → exit 1', r.status === 1, r.status);
  check('报了手机号形态', /手机号形态/.test(out(r)), out(r).slice(0, 300));

  /* ---- A8 历史面（判据⑤）：删掉再提交 ≠ 处理完 ---- */
  console.log('A8 历史面：误提交后删掉再提交，push 照样带出门');
  // 为什么要钉：①~④ 问的是 git ls-files（现在还挂在树上的文件），而「误提交 → 发现 → 删掉再提交」
  // 这个最常见的补救动作做完之后它们全绿 —— 2026-12-22 实测过：删掉后 exit=0 / VERDICT 绿，
  // 可 `git rev-list --all --objects` 里那个路径仍取得到。判据不是判错了，是问错了对象。
  d = mkrepo('history-removed', { '.gitignore': '*.pdf\n', 'readme.txt': 'hello\n' });
  commitAll(d, 'init');
  fs.writeFileSync(path.join(d, '简历-投递版.html'), '<html>张三</html>\n');
  execSync('git -c core.autocrlf=false add -A', { cwd: d });
  commitAll(d, 'oops');
  fs.unlinkSync(path.join(d, '简历-投递版.html'));      // 发现后「删掉再提交」——树上看不见了
  execSync('git -c core.autocrlf=false add -A', { cwd: d });
  commitAll(d, 'remove personal file');
  r = run(['--root', d]);
  check('删掉再提交 → 仍然 exit 1（不因树上没有就放过）', r.status === 1, r.status + ' ' + out(r).slice(0, 200));
  check('说清是「历史里出现过、已不在树上」', /历史里出现过、现在已不在树上/.test(out(r)), out(r).slice(0, 400));
  check('仍然点名命中词', /命中词 简历/.test(out(r)), out(r).slice(0, 400));
  check('并说清了正确处置是改写历史（不是删文件）', /改写那段历史/.test(out(r)), out(r).slice(0, 400));

  /* ---- A9 历史面无假阳性：干净仓库 / 普通改名 / 还没提交 ---- */
  console.log('A9 历史面不许误伤');
  d = mkrepo('history-clean', { '.gitignore': '*.pdf\n', 'readme.txt': 'hello\n' });
  commitAll(d, 'init');
  r = run(['--root', d]);
  check('干净仓库（有提交）→ exit 0', r.status === 0, r.status + ' ' + out(r).slice(0, 300));
  check('报告里写出了历史面这一段的规模', /历史面（起点 HEAD）/.test(out(r)), out(r).slice(-300));

  d = mkrepo('history-rename', { '.gitignore': '*.pdf\n', 'src/old-name.js': 'const a = 1;\n' });
  commitAll(d, 'init');
  execSync('git mv src/old-name.js src/new-name.js', { cwd: d });
  commitAll(d, 'rename');
  r = run(['--root', d]);
  check('普通改名（旧路径已不在树上）→ 不误伤，exit 0', r.status === 0, r.status + ' ' + out(r).slice(0, 300));

  d = mkrepo('history-nocommit', { '.gitignore': '*.pdf\n', 'readme.txt': 'hello\n' }); // 有 add 没 commit
  r = run(['--root', d]);
  check('还没有提交的仓库 → exit 0 且不报黄', r.status === 0 && !/历史面没审成|没有解析得出提交/.test(out(r)),
    r.status + ' ' + out(r).slice(-300));
  check('如实说明「没有历史可扫」', /没有提交，没有历史可扫/.test(out(r)), out(r).slice(-300));

  /* ---- A10 --revs：审的是**要推的那个 ref**，不是「所有本地分支」 ---- */
  console.log('A10 --revs：另开一个没合并的分支带着私人文件，推 master 不该红、推它才红');
  // 为什么要钉：本仓真有一个未合并的本地分支 dev-history-backup，`--all` 把它的历史也算进「要出门的」，
  // 于是本地笔记（CHANGELOG-batches.md / CODEMAP.md / HANDOFF.md…）被点名成红 —— 推 master 时它们不会出门。
  // 口径错了就会整天喊狼来了，喊久了这道闸就没人看了。
  d = mkrepo('history-branch', { '.gitignore': '*.pdf\n', 'readme.txt': 'hello\n' });
  commitAll(d, 'init');
  execSync('git checkout -q -b side', { cwd: d });
  fs.writeFileSync(path.join(d, '发票-2026.png'), 'x\n');
  execSync('git -c core.autocrlf=false add -A', { cwd: d });
  commitAll(d, 'side');
  const sideSha = sha(d, 'side');
  execSync('git checkout -q master', { cwd: d });     // 回到没有那份文件的 master
  r = run(['--root', d]);
  check('在 master 上审（侧分支不算「要出门的」）→ exit 0', r.status === 0, r.status + ' ' + out(r).slice(0, 300));
  r = run(['--root', d, '--revs', sideSha]);
  check('--revs 指向那个侧分支 → exit 1 且点名', r.status === 1 && /发票-2026\.png/.test(out(r)),
    r.status + ' ' + out(r).slice(0, 400));
  check('说清了是「这一段提交会随 push 一起出门」', /随 push 一起出门/.test(out(r)), out(r).slice(0, 400));
  r = run(['--root', d, '--revs', 'no-such-rev']);
  check('--revs 解析不出提交 → 黄档如实说（不静默当 0 个路径）', r.status === 0 && /没有解析得出提交/.test(out(r)),
    r.status + ' ' + out(r).slice(0, 300));
  r = run(['--root', d, '--revs']);
  check('--revs 没跟值 → exit 2', r.status === 2, r.status);

  /* ---- B release 模式 ---- */
  console.log('B release 模式（dist 产物 + 发布说明）');
  const relFiles = {
    '.gitignore': 'dist/\n',
    'package.json': JSON.stringify({ name: 'fx', version: '9.9.9' }, null, 2),
    'dist/Sancho-9.9.9-setup.exe': Buffer.from([0x4d, 0x5a, 0x00, 0x01, 0x02]),  // 含 0x00 → 二进制
    'dist/Sancho-9.9.9-setup.exe.blockmap': '{"version":"9.9.9"}\n',
    'dist/latest.yml': 'version: 9.9.9\npath: Sancho-9.9.9-setup.exe\n',
    'dist/Sancho-9.9.8-setup.exe': Buffer.from([0x4d, 0x5a, 0x00]),
  };
  d = mkrepo('release', relFiles);
  r = run(['--root', d, '--release']);
  check('release 无说明文件 → exit 0（黄档）', r.status === 0, r.status + ' ' + out(r).slice(0, 200));
  check('二进制被点名「不可内容扫描」', /不可内容扫描/.test(out(r)), out(r).slice(0, 400));
  check('别的版本残留被提醒', /别的版本残留/.test(out(r)) && /9\.9\.8/.test(out(r)), out(r).slice(0, 400));
  check('说明缺失时如实说「未审」', /发布说明正文未审/.test(out(r)), out(r).slice(0, 400));

  console.log('B2 发布说明正文里带钥匙 → 红（正文是公开发出去的字）');
  fs.writeFileSync(path.join(d, 'notes.md'), 'token: ' + KEY + '\n');
  r = run(['--root', d, '--release', '--notes', 'notes.md']);
  check('说明带钥匙 → exit 1', r.status === 1, r.status);
  check('点名 notes.md', /notes\.md:1/.test(out(r)), out(r).slice(0, 300));
  check('说明档也不回显明文', !out(r).includes(KEY), out(r).slice(0, 300));

  console.log('B3 dist/ 里躺着私人命名的文件 → 红');
  fs.writeFileSync(path.join(d, 'dist', '身份证.jpg'), Buffer.from([0xff, 0xd8, 0x00, 0x01]));
  r = run(['--root', d, '--release', '--notes', 'notes.md']);
  check('dist 里的私人命名文件 → 红', /名字像私人文档/.test(out(r)) && /身份证\.jpg/.test(out(r)), out(r).slice(0, 400));
  fs.rmSync(path.join(d, 'dist', '身份证.jpg'));

  /* ---- C 退出码 2：判不出来 ---- */
  console.log('C 判不出来 → exit 2');
  // 夹具必须放在**仓库之外**：放在 test/_tmp-… 下的话 `git ls-files` 会向上找到父仓库，
  // 那不是「判不出来」而是「这个子目录里 0 个跟踪文件」—— 两件事不能混成一个断言。
  const nogit = path.join(os.tmpdir(), 'uploadaudit-nogit-' + process.pid);
  fs.rmSync(nogit, { recursive: true, force: true });
  fs.mkdirSync(nogit, { recursive: true });
  r = run(['--root', nogit]);
  check('非 git 目录 → exit 2', r.status === 2, r.status + ' ' + out(r).slice(0, 200));
  r = run(['--badflag']);
  check('不认的参数 → exit 2', r.status === 2, r.status);
  r = run(['--root', path.join(TMP, 'not-exist')]);
  check('目录不存在 → exit 2', r.status === 2, r.status);

  /* ---- E pre-push 钩子端到端：判据⑤真的接在 git 里，不只是「工具能跑」 ---- */
  console.log('E pre-push 钩子端到端');
  // 为什么要钉：判据⑤只是在工具里跑得出还不够 —— 钩子得把「这次要推的 local sha」递进去（--revs），
  // 这条 stdin 管道没人测过，坏了的表现**恰恰是绿灯**（传丢了就退回 HEAD 或扫不到，照样 exit 0）。
  const bare = path.join(TMP, '_bare.git');
  const wk = path.join(TMP, '_hookwork');
  execSync('git init -q --bare "' + bare + '"');
  fs.mkdirSync(wk, { recursive: true });
  execSync('git init -q', { cwd: wk });
  execSync('git config user.email a@example.com && git config user.name a && git config core.hooksPath .githooks', { cwd: wk });
  execSync('git remote add origin "' + bare + '"', { cwd: wk });
  execSync('git checkout -q -b master', { cwd: wk });
  fs.mkdirSync(path.join(wk, '.githooks'), { recursive: true });
  fs.copyFileSync(path.join(root, '.githooks', 'pre-push'), path.join(wk, '.githooks', 'pre-push'));
  fs.mkdirSync(path.join(wk, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(wk, 'src', 'main'), { recursive: true });
  fs.copyFileSync(TOOL, path.join(wk, 'tools', 'upload-audit.js'));   // 钩子 require 的是「工具所在仓」的 secrets.js
  fs.copyFileSync(path.join(root, 'src', 'main', 'secrets.js'), path.join(wk, 'src', 'main', 'secrets.js'));
  fs.writeFileSync(path.join(wk, '.gitignore'), '*.pdf\n');
  fs.writeFileSync(path.join(wk, 'readme.txt'), 'hello\n');
  execSync('git add -A && git commit -q -m init', { cwd: wk });
  let p = spawnSync('git', ['push', '-q', 'origin', 'master'], { cwd: wk, encoding: 'utf8' });
  check('干净分支首推被钩子放行', p.status === 0, p.status + ' ' + ((p.stderr || '') + (p.stdout || '')).slice(-300));
  fs.writeFileSync(path.join(wk, '简历-投递版.html'), '<html>张三</html>\n');
  execSync('git add -A && git commit -q -m oops', { cwd: wk });
  fs.unlinkSync(path.join(wk, '简历-投递版.html'));
  execSync('git add -A && git commit -q -m "remove personal file"', { cwd: wk });
  p = spawnSync('git', ['push', 'origin', 'master'], { cwd: wk, encoding: 'utf8' });
  const pout = (p.stdout || '') + (p.stderr || '');
  check('误提交→删掉→再推：钩子把这次 push 拦下（非 0）', p.status !== 0, p.status + ' ' + pout.slice(-300));
  check('钩子点名历史面那一条', /历史里出现过、现在已不在树上/.test(pout), pout.slice(-400));
  const remoteHead = execSync('git ls-remote "' + bare + '" refs/heads/master', { encoding: 'utf8' }).trim();
  const initSha = execSync('git rev-parse master~2', { cwd: wk, encoding: 'utf8' }).trim();
  check('远端确实没被推上去（master 还停在第一笔）', remoteHead.startsWith(initSha),
    remoteHead.slice(0, 20) + ' vs ' + initSha.slice(0, 12));

  /* ---- D 真仓库上跑一遍：必须是绿（否则链子一上线就废） ---- */
  console.log('D 在真仓库上跑一遍');
  r = run([]);
  check('真仓库 → exit 0', r.status === 0, r.status + ' ' + out(r).slice(-300));
  check('真仓库 → VERDICT 绿', /VERDICT: 绿/.test(out(r)), out(r).slice(-300));
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(path.join(os.tmpdir(), 'uploadaudit-nogit-' + process.pid), { recursive: true, force: true });
}

console.log('');
console.log('upload-audit-tool: pass=' + pass + ' fail=' + fail);
if (fail) {
  console.error('upload-audit-tool: pass=' + pass + ' fail=' + fail);
  process.exit(1);
}
