// test/test-check-codemap-tool.js — tools/check-codemap.js 的冒烟（纯 node）
//
// 2026-12「行号锚点退役」（CODEMAP 陷阱 100）后重写：旧的 A2/A3/A4 行号漂移夹具随那些段一起退役。
// 现在钉的是：
//   ① I 防回流：锚点区再写行号（`符号 N` / `` `X` N `` / `符号（N` / 区间 / `文件.js:N` /
//      styles 证据表标签 + 数字）必须红；写符号名（不带数字）必须绿；
//   ② styles 节的散文数字（「清单第 7 条」「成功 4s」）**不许**被 I 段误报（同形不猜的诚实边界）；
//   ③ G IPC 通道漏记/改名抓得到；H 文件清单漏行抓得到；E4 陷阱编号缺号抓得到；
//   ④ 结构守卫（节标题唯一）还在。
// 夹具 = 一份最小 CODEMAP 写到 test/_tmp-check-codemap.md（`_*` 被 .gitignore 忽略，见陷阱 15），跑完删。
// **不拿退出码当证据**：最小夹具永远会让 F 段（app.js 顶层函数漏索引）非零退出，只钉消息。
const fs = require('fs');
const path = require('path');
const { spawnSync, execSync } = require('child_process');

const root = path.join(__dirname, '..');
// 内部开发文档不随仓库公开（2026-12，见 .gitignore）：公开克隆没有 HANDOFF → check-codemap
// 对任何输入都 SKIP，本测试的「夹具必须红/绿」判据全部无从谈起 —— 明说 SKIP 并 exit 0（陷阱 53）。
if (!fs.existsSync(path.join(root, 'HANDOFF.md')) || !fs.existsSync(path.join(root, 'CODEMAP.md'))) {
  console.log('SKIP: CODEMAP.md / HANDOFF.md 不在（内部开发文档不入库，公开克隆属正常）');
  console.log('CHECK-CODEMAP-TOOL skipped');
  process.exit(0);
}
const TOOL = path.join(root, 'tools', 'check-codemap.js');
const FIX = path.join(root, 'test', '_tmp-check-codemap.md');
const REL = 'test/_tmp-check-codemap.md'; // check-codemap 按「仓库相对路径」读 CODEMAP（相对 root join），绝不能传绝对路径

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); console.error('FAIL ' + name); }
};

// G 段的夹具输入：**真** preload.js 暴露的通道列表（夹具默认写全 = G 段安静；
// 单个用例再把某一条拿掉/改名）。通道名不写死，preload 改了这里自动跟着走。
const preText = fs.readFileSync(path.join(root, 'src', 'preload', 'preload.js'), 'utf8');
const realChannels = [...new Set([
  ...[...preText.matchAll(/invoke\(\s*'([^']+)'/g)].map((m) => m[1]),
  ...[...preText.matchAll(/\bon\(\s*'([^']+)'/g)].map((m) => m[1]),
])];

const mkCodemap = (indexLine, trapLine, styleLine = '', ipcLine = realChannels.join(' / '), listLines = []) => [
  '# Sancho 代码地图（供开发会话快速定位，替代整文件阅读）',
  '',
  '## 检索姿势',
  '',
  '## 文件清单',
  '',
  ...listLines,
  '',
  '## app.js 功能索引（符号为锚点，grep 定位）',
  '',
  indexLine,
  '',
  '## styles.css 分节索引',
  '',
  styleLine,
  '',
  '## IPC 通道速查',
  '',
  ipcLine,
  '',
  '## 高频陷阱（改前必读）',
  '',
  trapLine,
  '',
].join('\n');

const run = () => spawnSync(process.execPath, [TOOL, REL], { cwd: root, encoding: 'utf8' });

try {
  /* --- ① I 防回流：各种行号形状写回锚点区都必须红 --- */
  fs.writeFileSync(FIX, mkCodemap('- 夹具：advanceStream 100、`visionCaps` 200', '- 夹具：finalizeStream（300）'), 'utf8');
  const bad = run();
  check('I 报出功能索引的 `符号 N` 回流', /行号锚点回流：「advanceStream 100」/.test(bad.stdout), bad.stdout.split('\n').filter((l) => /回流/.test(l)));
  check('I 报出反引号 `` `X` N `` 回流', /行号锚点回流：「`visionCaps` 200」/.test(bad.stdout), bad.stdout.split('\n').filter((l) => /visionCaps/.test(l)));
  check('I 报出陷阱区 `符号（N）` 回流', /行号锚点回流：「finalizeStream（300」/.test(bad.stdout), bad.stdout.split('\n').filter((l) => /finalizeStream/.test(l)));
  check('I 自报体检量（不是「一条没查」的假绿）', /I\) 行号锚点防回流 checked=[1-9]/.test(bad.stdout), bad.stdout.split('\n').filter((l) => /^I\)/.test(l)));

  fs.writeFileSync(FIX, mkCodemap('- 夹具：上下文护栏 2728-2800、见 `tools.js:195`', '- 夹具：（空）'), 'utf8');
  const bad2 = run();
  check('I 报出区间 A-B 回流', /行号锚点回流：「上下文护栏 2728-2800」/.test(bad2.stdout), bad2.stdout.split('\n').filter((l) => /区间|上下文护栏/.test(l)));
  check('I 报出 `文件.js:行号` 内联引用回流', /行号锚点回流：「tools\.js:195」/.test(bad2.stdout), bad2.stdout.split('\n').filter((l) => /tools\.js/.test(l)));

  fs.writeFileSync(FIX, mkCodemap('- 夹具：advanceStream、visionCaps', '- 夹具：finalizeStream 收尾', '- 夹具：.msg-meta / 输入区'), 'utf8');
  const good = run();
  check('符号名（不带行号）不报回流（回流 0）', /I\) 行号锚点防回流 checked=0（回流 0/.test(good.stdout) && !/行号锚点回流/.test(good.stdout), good.stdout.split('\n').filter((l) => /^I\)|回流/.test(l)));

  /* --- ② styles 节：证据表标签 + 数字要红；散文数字不许误报 --- */
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '- 夹具：.msg-meta 741 / 输入区 1115'), 'utf8');
  const sBad = run();
  check('I 报出 styles 选择器锚点回流（.msg-meta 741）', /行号锚点回流：「\.msg-meta 741」/.test(sBad.stdout), sBad.stdout.split('\n').filter((l) => /msg-meta/.test(l)));
  check('I 报出 styles 证据表标签回流（输入区 1115）', /行号锚点回流：「输入区 1115」/.test(sBad.stdout), sBad.stdout.split('\n').filter((l) => /输入区/.test(l)));
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '- 夹具：提示条（清单第 7 条「提示框统一」）：成功 4s / 失败 8s；批次 14 的进度条'), 'utf8');
  const sOk = run();
  check('styles 节的散文数字（清单第 7 条 / 成功 4s / 批次 14）不误报', !/行号锚点回流/.test(sOk.stdout), sOk.stdout.split('\n').filter((l) => /回流/.test(l)));

  /* --- ③ 版本号 / 陷阱编号引用不许被当成行号 --- */
  fs.writeFileSync(FIX, mkCodemap('- 夹具：Electron 44.3.0、Chromium 111+、见陷阱 32', '1. **夹具**：见陷阱 32'), 'utf8');
  const vOk = run();
  check('版本号（44.3.0 / 111+）与「见陷阱 32」不算回流', !/行号锚点回流/.test(vOk.stdout), vOk.stdout.split('\n').filter((l) => /回流/.test(l)));

  /* --- ④ IPC 通道速查（G 段）：漏记能抓、写全了不报、改名能抓 --- */
  const chOne = realChannels[0];
  check('夹具前提成立：preload 暴露的通道数 > 1', realChannels.length > 1, realChannels.length);
  const chOthers = realChannels.slice(1).join(' / ');
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '', chOthers), 'utf8');
  const gMiss = run();
  check('G 段报出漏记的 IPC 通道（少写一个就报出来）',
    new RegExp('IPC 通道速查漏了 preload 暴露的通道 ' + chOne).test(gMiss.stdout),
    gMiss.stdout.split('\n').filter((l) => /IPC 通道速查/.test(l)));
  check('G 段自报体检量（checked=' + realChannels.length + '），不是「一条没查」的假绿',
    new RegExp('G\\) 逆向守卫 IPC 通道 checked=' + realChannels.length + '（漏记 1').test(gMiss.stdout),
    gMiss.stdout.split('\n').filter((l) => /^G\)/.test(l)));
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '', realChannels.join(' / ')), 'utf8');
  const gOk = run();
  check('通道写全了就不报（漏记 0 / 过期 0）',
    new RegExp('G\\) 逆向守卫 IPC 通道 checked=' + realChannels.length + '（漏记 0；节里过期/拼错 0）').test(gOk.stdout) && !/IPC 通道速查漏|IPC 通道速查里的/.test(gOk.stdout),
    gOk.stdout.split('\n').filter((l) => /^G\)|IPC 通道速查/.test(l)));
  const chRenamed = chOne + '-v9';
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '', realChannels.map((c) => (c === chOne ? chRenamed : c)).join(' / ')), 'utf8');
  const gStale = run();
  check('G 段抓「改名后文档没跟着改」（前缀仍是真前缀、名字已不存在）',
    new RegExp('IPC 通道速查里的 ' + chRenamed + ' 在 preload').test(gStale.stdout),
    gStale.stdout.split('\n').filter((l) => /IPC 通道速查/.test(l)));

  /* --- ⑤ 文件清单（H 段）与陷阱编号（E4） ---
     夹具里的登记行**从真 git ls-files 现算**（行数也按编辑器口径算，免得顺手踩 E3 的容差）——
     仓库加文件/改文件时这里自动跟着走，不用回来改期望值。 */
  const trackedCode = execSync('git ls-files', { cwd: root, encoding: 'utf8' }).split('\n')
    .map((s) => s.trim()).filter((f) => /\.(js|css|html|ps1)$/.test(f));
  const editorLines = (f) => {
    const l = fs.readFileSync(path.join(root, f), 'utf8').split('\n');
    return l[l.length - 1] === '' ? l.length - 1 : l.length;
  };
  const ledger = (list) => list.map((f) => `| ${f} | ~${editorLines(f)} | 夹具 |`);
  check('夹具前提成立：git 跟踪的代码文件里含 src/main/fresh.js 这个产品模块',
    trackedCode.includes('src/main/fresh.js') && trackedCode.length > 50, { n: trackedCode.length });
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '', realChannels.join(' / '), []), 'utf8');
  const hMiss = run();
  check('H 段报出「文件清单里没有这个文件」（产品模块 fresh.js 在账外）',
    /文件清单里没有 src\/main\/fresh\.js/.test(hMiss.stdout),
    hMiss.stdout.split('\n').filter((l) => /文件清单里没有/.test(l)).slice(0, 2));
  check('H 段自报体检量（checked=' + trackedCode.length + '），不是「一条没查」的假绿',
    new RegExp('H\\) 逆向守卫 文件清单 checked=' + trackedCode.length + '（表行 0，漏 ' + trackedCode.length + '）').test(hMiss.stdout),
    hMiss.stdout.split('\n').filter((l) => /^H\)/.test(l)));
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '1. **夹具**\n2. **夹具**\n3. **夹具**', '', realChannels.join(' / '), ledger(trackedCode)), 'utf8');
  const hOk = run();
  check('把 git 跟踪的代码文件全登记上就不报（漏 0），陷阱编号连续时也不报编号问题',
    new RegExp('H\\) 逆向守卫 文件清单 checked=' + trackedCode.length + '（表行 ' + trackedCode.length + '，漏 0）').test(hOk.stdout)
      && !/文件清单里没有|陷阱编号不连续/.test(hOk.stdout),
    hOk.stdout.split('\n').filter((l) => /^H\)|文件清单里没有|陷阱编号/.test(l)));
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '1. **夹具**\n3. **夹具**', '', realChannels.join(' / '), ledger(trackedCode)), 'utf8');
  const hTrap = run();
  check('陷阱编号缺号 → E 段报出来（这一区的编号是正文的引用地址，不能有洞）',
    /陷阱编号不连续\/有重复（2 条 1\.\.3；缺 2）/.test(hTrap.stdout),
    hTrap.stdout.split('\n').filter((l) => /陷阱编号/.test(l)));

  /* --- ⑥ 结构守卫还在：节标题重复粘贴必须红 --- */
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）') + '\n## 高频陷阱（改前必读）\n', 'utf8');
  const dup = run();
  check('E1 节标题唯一性还在（重复粘贴抓得到）', /节标题「## 高频陷阱」出现 2 次/.test(dup.stdout), dup.stdout.split('\n').filter((l) => /出现 2 次/.test(l)));
} finally {
  try { fs.rmSync(FIX, { force: true }); } catch {}
}

console.log('');
console.log(`CHECK-CODEMAP-TOOL pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;