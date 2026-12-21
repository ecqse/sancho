// test/test-check-codemap-tool.js — tools/check-codemap.js 的冒烟（纯 node）
//
// 为什么值得测：这个工具是「CODEMAP 这份账没漏、没回流」的唯一守卫。2026-12「行号锚点退役」
// （CODEMAP 陷阱 100）后 A/A2/A3/A4/B/D 行号检查整体删除，换 **I 防回流**：锚点区再写行号就红 ——
// 没有这道闸，下个会话顺手写回一个行号，O(全文档) 的对账税就回来了。这里钉：
//   ① I 防回流各种形状都抓得到（`符号 N` / `` `X` N `` / `符号（N`（含空括号与带说明）/
//      区间 A-B /「标签 数字（」/「数字 =」/ `文件.js:N` / styles 证据表标签+数字 / 选择器+数字）；
//   ② **符号名（不带行号）必须绿**；styles 节散文数字不误报（清单第 7 条 / 成功 4s / 批次 14）；
//      版本号（Electron 44.3.0 / Chromium 111+）与「见陷阱 32」不算回流；
//   ③ G IPC 通道漏记/改名抓得到、H 文件清单漏行抓得到（登记行从真 git ls-files 现算）、
//      E4 陷阱编号缺号抓得到、E1 节标题重复粘贴抓得到。
// **不拿退出码当证据**：最小夹具必然让 F 段报「顶层函数漏索引」（夹具写不全 app.js 的 162 个函数），
// 那个非零是假证据 —— 只钉消息与概要行。夹具 = 一份最小 CODEMAP 写到 test/_tmp-check-codemap.md
// （`_*` 被 .gitignore 忽略，见陷阱 15），跑完删。
// J 体积闸（2026-12 瘦身批次）另拿真 CODEMAP 的胖副本验：超限/单行超长必须红（陷阱 102）。
// K 盲区哨兵（陷阱 104/105 收尾）拿临时档案验：超 6KB 段必须红、拆段后必须绿。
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
  '## app.js 功能索引',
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
const reflowLines = (out) => out.split('\n').filter((l) => l.includes('行号锚点回流'));

try {
  /* --- ① I 防回流：功能索引的各种形状，一个形状一个夹具（互不遮蔽） --- */
  const shapes = [
    ['符号 N', '- 夹具：advanceStream 100', /「advanceStream 100」（符号 行号）/],
    ['`名字` N', '- 夹具：`visionCaps` 100', /「`visionCaps` 100」（`名字` 行号）/],
    ['符号（N）空括号', '- 夹具：activeModel()（2209）', /符号（行号）/],
    ['符号（N，说明）', '- 夹具：finalizeStream（2320，流式主干）', /「finalizeStream（2320」（符号（行号））/],
    ['区间 A-B', '- 夹具：上下文护栏 1664-1720', /（标签 区间 A-B）/],
    ['标签 数字（', '- 夹具：常量别名 2731（读写代理）', /（标签 行号（）/],
    ['数字 = 说明', '- 夹具：toolRunBar 2988 = app.js 指针注释', /（行号 = 说明）/],
  ];
  for (const [name, idx, want] of shapes) {
    fs.writeFileSync(FIX, mkCodemap(idx, '- 夹具：（空）'), 'utf8');
    const r = run();
    check(`I 抓「${name}」回流`, want.test(r.stdout) && /I\) 行号锚点防回流 checked=[1-9]/.test(r.stdout), reflowLines(r.stdout));
  }
  // 全文规则：`文件.js:N`（放在文件清单里也要抓 —— 那里也只该写路径）
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '', realChannels.join(' / '), ['| src/main/foo.js:195 | ~3 | 内联行号 |']), 'utf8');
  const rFile = run();
  check('I 抓「文件.js:N」内联引用（含文件清单）', /「foo\.js:195」（文件:行号）/.test(rFile.stdout), reflowLines(rFile.stdout));

  /* --- ② 陷阱区：括号形状 + 散文里的 `符号 行号` 都要抓 --- */
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '1. **夹具**：syncProviderToFields 4698，以及 finalizeStream（2320）。'), 'utf8');
  const rTrap = run();
  check('I 抓陷阱区的「符号 N」与「符号（N」', /syncProviderToFields 4698/.test(rTrap.stdout) && /finalizeStream（2320/.test(rTrap.stdout), reflowLines(rTrap.stdout));

  /* --- ③ styles 分节索引：证据表标签 / 选择器 / 反引号 / 区间要抓；散文不许误报 --- */
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '- 夹具：悬浮工具层 77 / .msg-meta 88'), 'utf8');
  const rStyle = run();
  check('I 抓 styles 节证据表标签+数字（悬浮工具层 77）', /「悬浮工具层 77」（标签 行号（证据表））/.test(rStyle.stdout), reflowLines(rStyle.stdout));
  check('I 抓 styles 节选择器+数字（.msg-meta 88）', /「\.msg-meta 88」（选择器 行号）/.test(rStyle.stdout), reflowLines(rStyle.stdout));
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '- 夹具：清单第 7 条 / 成功 4s / 批次 14 / 宽 400 / 见陷阱 22 / 统一按压反馈 ~137'), 'utf8');
  const rProse = run();
  check('styles 节散文数字不误报（清单第 7 条 / 成功 4s / 批次 14 / 宽 400 / 见陷阱 22 / ~137）',
    reflowLines(rProse.stdout).length === 0, reflowLines(rProse.stdout));

  /* --- ④ 符号名（不带行号）必须绿；版本号 / 编号引用不算回流 --- */
  fs.writeFileSync(FIX, mkCodemap('- 消息渲染：renderMessages、finalizeStream（流式主干）；Electron 44.3.0 / Chromium 111+；见陷阱 32', '- 夹具：（空）'), 'utf8');
  const rSym = run();
  check('纯符号锚点 + 版本号 + 编号引用 → 回流 0',
    /I\) 行号锚点防回流 checked=\d+（回流 0/.test(rSym.stdout) && reflowLines(rSym.stdout).length === 0, reflowLines(rSym.stdout));

  /* --- ⑤ E1 节标题重复粘贴（整篇贴两遍的事故形状） --- */
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）') + '\n## 文件清单\n\n又贴了一遍\n', 'utf8');
  const rDup = run();
  check('E1 抓节标题重复（「## 文件清单」出现 2 次）', /节标题「## 文件清单」出现 2 次/.test(rDup.stdout), rDup.stdout.split('\n').filter((l) => l.includes('出现 2 次')));

  /* --- ⑥ IPC 通道速查（G 段）：漏记能抓、写全了不报、改名能抓 --- */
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
    new RegExp('G\\) 逆向守卫 IPC 通道 checked=' + realChannels.length + '（漏记 0；节里过期/拼错 0）').test(gOk.stdout) && !/IPC 通道速查/.test(gOk.stdout),
    gOk.stdout.split('\n').filter((l) => /^G\)|IPC 通道速查/.test(l)));
  const chRenamed = chOne + '-v9';
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '', realChannels.map((c) => (c === chOne ? chRenamed : c)).join(' / ')), 'utf8');
  const gStale = run();
  check('G 段抓「改名后文档没跟着改」（前缀仍是真前缀、名字已不存在）',
    new RegExp('IPC 通道速查里的 ' + chRenamed + ' 在 preload').test(gStale.stdout),
    gStale.stdout.split('\n').filter((l) => /IPC 通道速查/.test(l)));

  /* --- ⑦ 文件清单（H 段）与陷阱编号（E4）：登记行从真 git ls-files 现算，
     仓库加文件/改文件时这里自动跟着走，不用回来改期望值。 --- */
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
} finally {
  try { fs.rmSync(FIX, { force: true }); } catch {}
}

// --- J 体积闸（2026-12 瘦身批次，陷阱 102）：索引超限 / 单行超长必须红 ---
// 夹具 = 真 CODEMAP 的副本（结构全对，只把体积/行长弄坏）——J 段判据与结构判据互不干扰。
{
  const real = fs.readFileSync(path.join(root, 'CODEMAP.md'), 'utf8');
  try {
    // ① 单行超长：往清单里塞一行 700 字符的「一行一批次」（瘦身前的写法）
    const longLine = '| src/main/main.js | ~700 | ' + '论证'.repeat(340) + ' |';
    fs.writeFileSync(FIX, real.replace('## app.js 功能索引', longLine + '\n\n## app.js 功能索引'), 'utf8');
    const r1 = spawnSync(process.execPath, [TOOL, REL], { cwd: root, encoding: 'utf8' });
    check('J：单行 700 字符 → 红且点名「一行一批次」（分页闸会失效的写法）',
      /单行 \d+ 字符超 600/.test(r1.stdout) && /一行一批次/.test(r1.stdout),
      r1.stdout.split('\n').filter((l) => /单行/.test(l)).slice(0, 2));
    // ② 总体积超限：追加 60KB 论证（每行 <600 字符，只触发体积判据）
    const pad = ('论证段落：这里本该迁去 docs/notes/ 而不是留在索引里。\n').repeat(1200);
    fs.writeFileSync(FIX, real + '\n' + pad, 'utf8');
    const r2 = spawnSync(process.execPath, [TOOL, REL], { cwd: root, encoding: 'utf8' });
    check('J：总体积超 48KB → 红且指路「迁 docs/notes/，别调大上限」',
      /体积 [\d.]+KB 超上限 48KB/.test(r2.stdout) && /别调大上限/.test(r2.stdout),
      r2.stdout.split('\n').filter((l) => /体积/.test(l)).slice(0, 2));
    // ③ 真 CODEMAP（瘦索引）本身必须过 J 闸
    const r3 = spawnSync(process.execPath, [TOOL], { cwd: root, encoding: 'utf8' });
    check('J：真 CODEMAP/HANDOFF 在闸内（J 概要行在、无体积/单行红）',
      /J\) 体积闸 guarded=\d+/.test(r3.stdout) && !/体积 .*超上限|单行 .*字符超/.test(r3.stdout),
      r3.stdout.split('\n').filter((l) => /^J\)|体积|单行/.test(l)));
  } finally {
    try { fs.rmSync(FIX, { force: true }); } catch {}
  }
}

// --- K 盲区哨兵（陷阱 104/105 收尾）：档案超 6KB 段必须红，拆段后必须绿 ---
// 夹具 = 临时档案 _t-blind-probe.md（跑完即删；_t-* 不入库）。K 段扫真 docs/notes/，
// 与 CODEMAP 夹具无关 —— 红/绿都由真档案目录的状态决定，这正是哨兵的职责。
{
  const NOTES = path.join(root, 'docs', 'notes');
  const probe = path.join(NOTES, '_t-blind-probe.md');
  const runReal = () => spawnSync(process.execPath, [TOOL], { cwd: root, encoding: 'utf8' });
  if (!fs.existsSync(NOTES)) {
    console.log('  skip K 盲区哨兵（docs/notes/ 不在，公开克隆属正常）');
  } else {
    try {
      // ① 超限段（单列表项 ~9KB，中文按字节）→ K 必须红且点名出处与修法
      fs.writeFileSync(probe, '- ' + '盲'.repeat(3100) + '\n', 'utf8');
      const r1 = runReal();
      check('K：档案里 9KB 巨段 → 红且点名「检索盲区」+ 指路拆段（不调大窗口）',
        /_t-blind-probe\.md:1 {2}段 [\d.]+KB 超 note\.js 单段预算 6KB/.test(r1.stdout) && /检索盲区/.test(r1.stdout) && /别调大窗口/.test(r1.stdout),
        r1.stdout.split('\n').filter((l) => /_t-blind-probe/.test(l)).slice(0, 2));
      // ② 同内容插空行拆成两段（各 ~4.5KB）→ K 必须绿（拆段是修法，闸要认）
      fs.writeFileSync(probe, '- ' + '盲'.repeat(1500) + '\n\n- ' + '盲'.repeat(1500) + '\n', 'utf8');
      const r2 = runReal();
      check('K：拆段后（两段各 ≤6KB）→ 绿（超限段 0；拆段是修法，闸要认）',
        /K\) 盲区哨兵 checked=\d+（超限段 0/.test(r2.stdout) && !/_t-blind-probe/.test(r2.stdout),
        r2.stdout.split('\n').filter((l) => /^K\)|_t-blind-probe/.test(l)));
      // ③ 真档案现状：超限段 0（2026-12 拆段收尾后清零，哨兵防反弹）
      const r3 = runReal();
      check('K：真档案全量在闸内（超限段 0，checked>0 不是没查的假绿）',
        /K\) 盲区哨兵 checked=[1-9]\d*（超限段 0/.test(r3.stdout),
        r3.stdout.split('\n').filter((l) => /^K\)/.test(l)));
    } finally {
      try { fs.unlinkSync(probe); } catch {}
    }
  }
}

console.log('');
console.log(`CHECK-CODEMAP-TOOL pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;