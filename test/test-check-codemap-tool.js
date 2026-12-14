// test/test-check-codemap-tool.js — tools/check-codemap.js 的冒烟（纯 node）
//
// 为什么值得测：这个工具是「CODEMAP 的锚点没漂」的唯一守卫，而它的 A 段判据很**宽** ——
// 「该行号 ±20 行内**出现过**这个符号」就算命中，注释、调用点、甚至别的名字里的子串都算。
// 2026-09 实测：索引 60 个锚点漂了 +14~+147（renderDataSummary 3150→3297、finalizeStream 2320→2456），
// A 段（和陷阱区的 D 段）全程 PASS。A2 段「定义漂移」就是补这个洞的，所以这里专门钉三件事：
//   ① A2 抓得到定义漂移（功能索引的 `符号 1234` 与陷阱区的 `符号（1234）` 两种写法都要管）；
//   ② A 段**被子串蒙过**的盲区，A2 要独力抓住（`bind 3633` 被同区 `bindPricingRow` 蒙过 —— 实测就是这样）；
//   ③ 调用点锚点（精确指向一行真的提到它的代码）与本来就对的定义锚点**不许**被 A2 误报。
// 夹具 = 一份最小 CODEMAP 写到 test/_tmp-check-codemap.md（`_*` 被 .gitignore 忽略，见陷阱 15），跑完删。
// 行号一律从真 app.js 现算，不写死 —— 否则 app.js 一挪这个测试就变噪音。
// 后续补的段（A3 区间/反引号、A4 styles 分节索引、G IPC 通道）各自在下面标了「为什么值得钉」。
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

const appLines = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8').split('\n');
const cssLines = fs.readFileSync(path.join(root, 'src', 'renderer', 'styles.css'), 'utf8').split('\n');
// A4 的判据（样式索引锚点该指哪一行）在测试里**独立**算一遍：不 require 工具的证据表，
// 否则表写错了测试也跟着错（这正是「拿被测实现当期望值」的老坑）
const cssLine = (re) => {
  for (let i = 0; i < cssLines.length; i++) if (re.test(cssLines[i])) return i + 1;
  return 0;
};
const declRe = (sym) => new RegExp('^(?:async function|function|const|let|var|class)\\s+' + sym + '\\b');
function defLine(sym) {
  for (let i = 0; i < appLines.length; i++) if (declRe(sym).test(appLines[i])) return i + 1;
  return 0;
}
// bind() 里的调用点：某行同时含 addEventListener 与该符号（A2 的「调用点锚点」放行路径）
function callLine(sym) {
  for (let i = defLine(sym); i < appLines.length; i++) if (appLines[i].includes('addEventListener') && appLines[i].includes(sym)) return i + 1;
  return 0;
}
// 盲区坐标：N 行本身**不含** sym（否则 A2 会按调用点放行），但 ±20 行内有含 sym 的别的标识符（A 段被子串蒙过），
// 且 N 离 sym 的真实定义超过 20 行。
function findBlindSpot(sym, other) {
  // other 的锚点行：顶层定义，或别名/接线行（`other:`）—— 第十四刀起 bind* 一族真身都在模块里，
  // app.js 只剩别名行，但「子串蒙过 A 段」的盲区机制与锚点是定义还是别名无关
  let o = defLine(other);
  if (!o) { for (let i = 0; i < appLines.length; i++) if (appLines[i].includes(other + ':')) { o = i + 1; break; } }
  const d = defLine(sym);
  for (let n = o - 19; n <= o + 19; n++) {
    if (n < 1 || n > appLines.length) continue;
    if (appLines[n - 1].includes(sym)) continue;
    if (Math.abs(d - n) <= 20) continue;
    return n;
  }
  return 0;
}

// 区间锚点（`标签 A-B`）的起点：这份文档以「分节注释 = 区间起点」为准，取第一行含该标签的代码行
function rangeStart(label) {
  for (let i = 0; i < appLines.length; i++) if (appLines[i].includes(label)) return i + 1;
  return 0;
}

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
  '## app.js 功能索引（行号为锚点，±20 行内找）',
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
  /* --- ① 定义漂移：A2 必须报（索引写法 + 陷阱区全角括号写法） ---
     注意：**不要**在这里断言「非零退出」—— 最小夹具永远会让 check-codemap 非零退出：
     F 段（逆向守卫）要求 app.js 的每个顶层函数都在文档里出现过，而夹具里不可能写全 193 个函数。
     所以这类「退出码」断言在最小夹具上是**假证据**（A2 真坏了它也照样非零）。只钉消息。 */
  const dBackups = defLine('paintStallInd'); // 第十四刀探针维护：clearDataBackups 搬进 privacy-usage.js，换留在 app.js 的流式主干函数
  // 漂移锚点从定义行**现算**（文件头纪律：行号不写死）：defLine+100 必然漂出 ±20 容差。
  // 旧版写死 2978，finalizeStream 真身漂到 2959 后落进容差 → A2 不报、夹具失效（批③抓出）。
  const dFin = defLine('finalizeStream') + 100;
  fs.writeFileSync(FIX, mkCodemap(`- 夹具：advanceStream 100、paintStallInd ${dBackups}`, `- 夹具：finalizeStream（${dFin}）`), 'utf8');
  const bad = run();
  check('A2 报出索引里的定义漂移（advanceStream 写 100）',
    new RegExp('advanceStream 写 100，定义在 ' + defLine('advanceStream')).test(bad.stdout),
    bad.stdout.split('\n').filter((l) => /写 100/.test(l)));
  check('A2 报出陷阱区（全角括号）的定义漂移（finalizeStream（' + dFin + '））',
    new RegExp('finalizeStream 写 ' + dFin + '，定义在 ' + defLine('finalizeStream')).test(bad.stdout),
    bad.stdout.split('\n').filter((l) => /finalizeStream/.test(l)));
  check('本来就对的定义锚点不报（paintStallInd 定义行）', !/paintStallInd/.test(bad.stdout));
  check('A2 段自报体检量（不是「一条没查」的假绿）', /A2\) 定义漂移 顶层定义锚点 checked=[1-9]/.test(bad.stdout), bad.stdout.split('\n').filter((l) => /^A2\)/.test(l)));

  /* --- ② A 段救不了的盲区：A2 独力抓住 --- */
  const spot = findBlindSpot('bind', 'bindSeg'); // 第十四刀探针维护：bindPricingRow 搬走，bindSeg 别名同样含 bind 子串
  check('夹具前提成立：找得到「A 段会被子串蒙过」的坐标', spot > 0, spot);
  if (spot > 0) {
    fs.writeFileSync(FIX, mkCodemap(`- 夹具：bind ${spot}`, '- 夹具：（空）'), 'utf8');
    const blind = run();
    check('A2 抓住盲区（A 段近旁有 bindSeg 这个子串，nearAny 会放行）',
      new RegExp('bind 写 ' + spot + '，定义在 ' + defLine('bind')).test(blind.stdout),
      blind.stdout.split('\n').filter((l) => /bind/.test(l)));
    check('A 段确实被蒙过（它自己一个字都没报）', !new RegExp("'bind' 写 " + spot).test(blind.stdout), blind.stdout.split('\n').filter((l) => /实际在/.test(l)));
  }

  /* --- ③ 不许误报：定义锚点 + 调用点锚点（钉 A2 自己的结论，不看整体退出码） --- */
  const dProv = defLine('finalizeStream');
  const cAll = callLine('newChat'); // 第十四刀探针维护：clearAllSessions 定义搬走，newChat 定义+调用点都留在 app.js
  check('夹具前提成立：找得到 newChat 的调用点行', cAll > 0 && Math.abs(cAll - defLine('newChat')) > 20, cAll);
  fs.writeFileSync(FIX, mkCodemap(`- 夹具：paintStallInd ${dBackups}、newChat ${cAll}`, `- 夹具：finalizeStream（${dProv}）`), 'utf8');
  const good = run();
  check('不误报：A2 对这三条锚点的结论是「漂 0 条」',
    /A2\) 定义漂移 顶层定义锚点 checked=3（漂出 ±20 且不落在调用点上的 0）/.test(good.stdout),
    good.stdout.split('\n').filter((l) => /^A2\)/.test(l)));
  check('不误报：定义锚点 / 调用点锚点都没进报错列表',
    !/(paintStallInd|newChat|finalizeStream) 写 \d+，定义在/.test(good.stdout),
    good.stdout.split('\n').filter((l) => /定义在/.test(l)));

  /* --- ④ 区间锚点（A3a）：起点必须落在标签上；没证据表的要报出来 ---
     为什么值得钉：区间是「一段范围」的主张，A/A2 的正则连一个字符都匹配不到 ——
     实锤 `隐私与本地数据 1664-1720` 指的是 styles.css 的 Provider 下拉几何（真块在 1511-1588）。 */
  const rStart = rangeStart('上下文护栏');
  check('夹具前提成立：找得到「上下文护栏」那一行', rStart > 0, rStart);
  fs.writeFileSync(FIX, mkCodemap('- 夹具：上下文护栏 1-999', '- 夹具：（空）'), 'utf8');
  const rBad = run();
  check('区间起点漂了 → A3 报出来', /区间「上下文护栏 1-999」的起点不在标签上/.test(rBad.stdout), rBad.stdout.split('\n').filter((l) => /区间/.test(l)));
  check('A3 自报体检量（区间 checked=1），不是「一条没查」的假绿', /A3\) A 段看不见的锚点 区间 checked=1（有问题 1）/.test(rBad.stdout), rBad.stdout.split('\n').filter((l) => /^A3\)/.test(l)));
  fs.writeFileSync(FIX, mkCodemap(`- 夹具：上下文护栏 ${rStart}-${rStart + 5}`, '- 夹具：（空）'), 'utf8');
  const rOk = run();
  check('起点对的区间不报（checked=1 / 有问题 0）', /区间 checked=1（有问题 0）/.test(rOk.stdout) && !/区间「/.test(rOk.stdout), rOk.stdout.split('\n').filter((l) => /区间/.test(l)));
  fs.writeFileSync(FIX, mkCodemap('- 夹具：夹具段 1-99', '- 夹具：（空）'), 'utf8');
  const rNo = run();
  check('没进 RANGE_EVIDENCE 的区间 → 报「没人管」而不是静默放过', /区间「夹具段 1-99」没进 RANGE_EVIDENCE/.test(rNo.stdout), rNo.stdout.split('\n').filter((l) => /区间/.test(l)));

  /* --- ⑤ 反引号名字（A3b）：A 段正则看不见这个形状，靠 A3 独力抓 ---
     实锤：`visionCaps` 写 1474、真函数在 1633（差 159 行），A/A2 全程 PASS。 */
  const dVision = defLine('visionCaps');
  fs.writeFileSync(FIX, mkCodemap('- 夹具：`visionCaps` 100', '- 夹具：（空）'), 'utf8');
  const tBad = run();
  check('反引号名字漂了 → A3 报出来（并给出真位置）',
    new RegExp('`visionCaps` 写 100，app\\.js 里最近的一处在 ' + dVision).test(tBad.stdout),
    tBad.stdout.split('\n').filter((l) => /visionCaps/.test(l)));
  fs.writeFileSync(FIX, mkCodemap(`- 夹具：\`visionCaps\` ${dVision}`, '- 夹具：（空）'), 'utf8');
  const tOk = run();
  check('反引号锚点对了就不报（反引号 checked=1 / 有问题 0）', /反引号 checked=1（有问题 0）/.test(tOk.stdout), tOk.stdout.split('\n').filter((l) => /^A3\)/.test(l)));

  /* --- ⑥ 同形状的中文标签**故意不 claim**：只计数（散文与真锚点混在一起，见陷阱 48） --- */
  fs.writeFileSync(FIX, mkCodemap('- 夹具：工具卡片 508', '- 夹具：（空）'), 'utf8');
  const sSkip = run();
  check('「中文标签 数字」形状不报错，但在概要里报条数（另有 1 条）', /另有 1 条「中文标签 数字」形状无判据/.test(sSkip.stdout) && !/工具卡片/.test(sSkip.stdout), sSkip.stdout.split('\n').filter((l) => /另有|工具卡片/.test(l)));

  /* --- ⑦ styles 分节索引（A4）：这一节既没有定义行、也不是 A3 那两种形状，靠证据表核验 ---
     实测（2026-09）：26 条锚点里 24 条都偏（1~59 行），而 A/A3 全程 PASS。 */
  const mMsgMeta = cssLine(/^\.msg-meta \{/);
  check('夹具前提成立：styles.css 里找得到 .msg-meta 的规则行', mMsgMeta > 0, mMsgMeta);
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '- 夹具：.msg-meta 100'), 'utf8');
  const a4Bad = run();
  check('A4 报出样式索引锚点漂了（并指出该指哪一行）',
    new RegExp('样式索引「\\.msg-meta」写 100，按证据 .+ 应在 ' + mMsgMeta).test(a4Bad.stdout),
    a4Bad.stdout.split('\n').filter((l) => /样式索引/.test(l)));
  check('A4 自报体检量（styles 锚点 checked=1 / 漂 1），不是「一条没查」',
    /A4\) styles 分节索引锚点 checked=1（漂 1/.test(a4Bad.stdout), a4Bad.stdout.split('\n').filter((l) => /^A4\)/.test(l)));
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', `- 夹具：.msg-meta ${mMsgMeta}`), 'utf8');
  const a4Ok = run();
  check('样式锚点对了就不报（checked=1 / 漂 0）',
    /A4\) styles 分节索引锚点 checked=1（漂 0/.test(a4Ok.stdout) && !/样式索引/.test(a4Ok.stdout),
    a4Ok.stdout.split('\n').filter((l) => /样式索引|^A4\)/.test(l)));
  fs.writeFileSync(FIX, mkCodemap('- 夹具：（空）', '- 夹具：（空）', '- 夹具：散文标签 5'), 'utf8');
  const a4Skip = run();
  check('没进证据表的样式锚点只报条数、不当成错',
    /另有 1 条没进证据表/.test(a4Skip.stdout) && !/样式索引/.test(a4Skip.stdout),
    a4Skip.stdout.split('\n').filter((l) => /另有|样式索引/.test(l)));
  /* --- ⑧ IPC 通道速查（G 段）：这一节此前**没有任何守卫** —— 别的段的 section 边界只拿它当结束标记，
     却从不看里面的内容，E 段也不覆盖它。实测（2026-09）：preload 暴露 34 个通道、这一节只写了 29 个
     （隐私批次 8 新增的 app:quit / blobs:as-data-url / data:clear-logs / data:clear-keys / data:clear-all
     一个字都没提），而 A~F 六段全绿。这里钉三件事：漏记能抓、写全了不报、改名能抓。 */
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
  /* --- ⑨ 文件清单（H 段）与陷阱编号（E4）：E3 只验「表里已经有的行，~N 对不对」，
     没人问「表里漏没漏文件」。实测（2026-09-18，E 段全程 PASS 的同一时刻）：
     git 跟踪的 .js/.css/.html/.ps1 有 64 个、表里只登记 49 个；漏掉的 15 个里有两个是
     ipc.js / chat-service.js 真 require 的产品模块（fresh.js / stream-log.js）、
     5 个是 npm test 真跑的入口（test-blobs-gc / test-reload / test-roundlimit / test-sse /
     test-title-timeout），还有 restart.ps1（stream-log.js 的注释直接指着它）。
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
} finally {
  try { fs.rmSync(FIX, { force: true }); } catch {}
}

console.log('');
console.log(`CHECK-CODEMAP-TOOL pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;
