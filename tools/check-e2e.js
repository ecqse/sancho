// tools/check-e2e.js — 校验 e2e 报告：列出异常假值（false / 0）
//
// 默认（无参数）只读 main.js 以 UTF-8 写下的 test/_e2e_report.json —— 值是真布尔/数字，键数准。
// **默认路径绝不回落 txt**（裁R3）：txt 用 latin1 读会把中文值读成乱码，乱码里的引号会吞掉相邻键值对
// → 键数偏少，甚至漏报紧跟在中文值后的 false，等于给出一份「看起来没事」的假绿。缺 JSON 直接 exit 2。
// txt 只在**显式传入文件参数**时才读（.json 之外一律按 txt），并往 stderr 大声警告——留给拿构造文件做自检用。
// 实测（2026-09-20，同一份真报告）：JSON 读法 468 键 vs 文本正则 450 键，**少算 22 个**。原因是值里带
// 反斜杠 / 转义引号的条目会让「键 + 值」这条正则把紧跟其后的几对一起吞掉（已先把转义归一，446 → 450）。
// 所以这层读法只能当参考：工具自己在 stdout 上也会这么说（txt-fallback 那行）——别拿它给真报告下结论。
//
// 红的三种形状：① 值为 false/0（白名单除外）；② 值是以「ERR」开头的字符串（场景脚本 catch 里的记法）；
// ③ 报告带 __e2eFail（主进程 catch 到场景抛错）。另外**默认路径**那份报告还查键数基线（少太多 = 像是有整段没跑）。
//
// 第四种形状（批次 41，2026-10-19）：**环境红 —— exit 3，既不是绿也不是产品红**。
//   报告里的 `winOnScreen`（主进程侧事实键，见 main.js 的 winWatch）为 false，或 `__e2eFail` 以 `env-`
//   开头，都说明**这次测量的前提没成立**：窗口在跑的过程中被最小化/隐藏过。实测（runJ/runK/runL/runM）：
//   那一档里 Chromium 把 rAF 压到 ~1fps，一帧不画，而 `document.visibilityState` 仍报 visible ⇒
//   靠绘制的那几条（吐字节拍 / 光标 / 跟随滚动）必然红，红得像产品 bug。
//   ⚠ 环境红**绝不 exit 0**：把「没测到」洗成「通过」比假红更糟（裁 R3 的同一个取向）。
//   ⚠ 它也不去洗干净产品红：产品红照旧 exit 1 并逐条点名（env 只是给这些红加一顶「这次不算数」的帽子）。
//
// 用法：node tools/check-e2e.js [报告文件]
//   · 省略参数：只读 test/_e2e_report.json，缺则 exit 2（报告缺失）
//   · 传 *.json：按 JSON 读
//   · 传其它：按 txt 读（便于拿构造文件做「故意写错」的自检）
//
// 退出码：0 = 绿；1 = 有产品红（或在 txt 里看到 E2E-FAIL）；
//         2 = 报告缺失/读不了；**3 = 环境红**（这次测量的前提没成立 —— 详见上面第四种形状）。
//         调用方要区分「没测到」与「测坏了」，就别把 3 当 0：它明确不是通过。
const fs = require('fs');
const path = require('path');

// 这些键允许为 false / 0（只记录不断言，或语义本就是 0）
const OK_FALSE = new Set(['flashInfoFlashed', 'flashInfoFocused', 'pickerCuratedEmpty', 'afterDelete', 'winHeadless']);
// 环境事实键（批次 41）：记的是「这次测量的前提」而不是被测对象。它们的假值**不进产品红名单** ——
// 但也不许当没看见：单独报 ENV-RED 并用 exit 3 与「产品红(1)」「报告缺失(2)」分开。
// winHeadless（2026-12 补登记）：「这次是不是设计上不上屏的后台跑」（MINICHAT_E2E_HEADLESS=1）。
// 它是**模式事实**不是缺陷：普通上屏跑里它本来就是 false。main.js 两处注释都说「判官认它」，
// 这里此前却没登记 —— 于是每次普通跑都被它砸成产品红（实测 winHeadless=false 进了 unexpected fail）。
// 注意它**不**触发 ENV-TAINTED：headless 靠 setBackgroundThrottling(false) 保证隐藏窗口也产帧，
// 绘制类断言在那一档是**测得到**的；真没产帧由场景自己的 env-throttled 抛错兜着。
// ⚠ winHeadless 进的是 OK_FALSE（只记录、假值不算红），**不是** ENV_FACTS：ENV_FACTS 的假值会触发
//   ENV-RED/exit 3，而「普通上屏跑」是合法前提，不该被说成「没测到」（第一版就错放进 ENV_FACTS，
//   判官自己的单测 ⑩i/⑩j 当场抓出来：code:3）。它也不触发 ENV-TAINTED：headless 靠
//   setBackgroundThrottling(false) 保证隐藏窗口也产帧，绘制类断言在那一档测得到；
//   真没产帧由场景自己的 env-throttled 抛错兜着。
const ENV_FACTS = new Set(['winOnScreen']);
// ⚠ 它有个**盲区，别当成万能**：`winOnScreen` 由主进程的 isVisible() && !isMinimized() 推出 ——
//   「窗口被别的窗口完全盖住（occlusion）」时这两个都还是 true，事实键照样为真、ENV-RED 不会亮，
//   可那一档 Chromium **一样**把 rAF 压到 ~1fps（陷阱 75 的原始工况就是遮挡，不是最小化）。
//   所以走「遮挡」那条路的，仍然靠 ① 跑前的 `tools/fps-probe.js`（桌面产不产帧，2 秒问一句）
//   ② 场景自己那几处 `framesInWindow === 0 → SKIP(env)`。有了 winOnScreen 只是补上了「最小化」这一半，
//   另一半**没有**被它覆盖 —— 别因为看到 ENV-RED 没亮就断定「环境没问题」。
//   （要真补这一半，得在场景里把「这一秒 rAF 只有 ~1fps 且 keys 没在涨」也升格成事实键；
//    本轮没做，因为它和被测的「节拍器吐字」共用同一批数字，容易自己证明自己 —— 留待有人真需要时再议。）
// 靠 rAF 绘制才成立的断言（批次 41）：窗口离屏时 Chromium 把 rAF 压到 ~1fps（实测
// `frames=5 maxFrameGap=1017ms`），这几条**必然**红，红的原因在环境而不在产品。
// 它们的共同点：判据都是从「一帧放了多少字 / 两帧之间隔多久」算出来的 ——
//   stopSceneOk            观察窗里有没有帧可数（framesInWindow）
//   smoothAnswerNoClump    maxBurst：节拍器按帧放字，帧停了就攒成一坨
//   smoothAnswerNoLongStall maxStall：两帧之间屏上不动多久
//   smoothThinkNoClump     同上，思考那一路（吃同一记）
//   smoothLagBounded       maxLag vs cps×1.2，cps 由帧推进算出
//   smoothNotSlower        cps 与源速率比，同样是帧推进
// ⚠ 只在 `winOnScreen=false`（或 env- 前缀）成立时摘出去，并且**逐条点名**进
//   ENV-TAINTED 那一行 —— 绝不静默忽略。窗口在屏幕上时这几条照旧算产品红。
const RAF_DEPENDENT = new Set([
  'stopSceneOk', 'smoothAnswerNoClump', 'smoothAnswerNoLongStall',
  'smoothThinkNoClump', 'smoothLagBounded', 'smoothNotSlower',
]);
// 值以「ERR」开头的字符串也算**红**：场景脚本在 catch 里把「这一步抛异常」记成 'ERR ' + message
//（test/e2e-scenario.js 的 stampUnknownOnLegacy 那一处）。字符串是**真值** —— 不专门认它，
//「抛了异常、报告里却一个假值都没有」这条假绿就没人管。实测（2026-09-20 真跑）：468 个键里
// 一个 ERR 值都没有，所以这条只是补洞，当场不会把绿读成红。
const ERR_RE = /^ERR\b/;
// 键数基线：只对**默认路径**那份报告生效（e2e-blobs / e2e-retention 各自的报告键数少得多，
// 拿 468 去量它们是冤假错案）。低太多 = 像是有整段没跑 —— 报告全绿、每一条都真，唯独少一截，
// 这种假绿别的检查全看不见。改了断言条数就同步这一行。
// 账（每次改动都在这里加一笔，末笔就是当前值）—— 它只管「有没有整段没跑」，不管「值对不对」：
//   批次 26 一次加 11 个键，却把 479 只抬到 489；批次 27 复量 keys=490 补齐 → 490
//   批次 27 新增 1 个键（stallIndInfo）→ 491；批次 28 侧栏搜索（带图消息正文可搜那组）+6 → 497
//   批次 40 +rafTimeline（实跑 505）→ 505；批次 41 +winOnScreen / winFactsInfo（+2，实跑 507）→ 507
//   批次 42「思考块怎么收」+4（thinkSummarySticky / thinkSummaryStickyInfo / thinkTailCollapseShown /
//     thinkTailCollapseWorks）→ 511（**算术，未实测**：那份 507 的报告之后没人跑过 e2e）
//   批次 43「学习会话」+10（studyDraftMode / studyDraftInfo / studyBadgeShown / studyBadgeExclusive /
//     studyBadgeInfo / studyPromptReadableInMenu / studyPromptMenuInfo / studyClearExitsStudy /
//     studyClearBadgesGone / studyClearInfo）→ 521
//   ⇒ 521 = 507（实测那份）+ 4（批次 42）+ 10（本批）—— 算术闭合；下次真跑一次核这行（KEYS-UP / KEYS-DROP 会说话）。
//   批次 45 收尾（**实测**，两次 e2e 都是这个数）：删 1 条永远不可能为真的键
//     （studyToolWriteNotCompleted —— 它断言 mock 收尾话术里有「未写入」，而话术里没有这三个字）
//     + 补 2 条吸顶几何键（thinkSummaryStickyGeometry / …Info：只认 computed position 不证明真吸住）
//     + 批次 44 起那批未提交的 study* 键一起算进来 ⇒ 实跑 534。
//   上面那串算术（521）到此作废，以实测 534 为准；这行只管「有没有整段没跑」，不管值对不对。
//   2026-12 学习功能整体退役：删批次 43/45 学习两段 e2e（studyGroupWorkspaceRestored + studyDraft* 等 10 键
//     + studyTool* 18 键，共 29 键）⇒ 581 − 29 = 552。真跑 e2e 后以实测为准再校一次。
//   2026-12 取证补强：+2 条诊断键（ownRepoGatePreconditions 闸门前提 / e2eWorkspaceRoots 路径自证）。
//   ⚠ 上面「581 − 29 = 552」是**估算**，真跑实测 562 键 —— 删掉的两段里有几条键是条件分支写出的
//     （matBarSeen 那一支等），并非每次都写满。基线一律以**实测**为准，这里按真跑校准。
//   2026-12 会话级接口绑定（A 方案）：+17 键（sessionBind* ：菜单小节/照实打勾/绑定落盘/真出网模型
//     由服务器盖章验/收回绑定回落全局/跨接口续聊历史不丢）⇒ 571 + 17 = 588，**已真跑实测**
//     （E2E-VERDICT GREEN, exit 0, 17 键全 true）。
//   2026-12 模型下拉按服务商分组（撤掉会话菜单里那组「接口 / 跟随全局（某家）」）：那 17 键重写为
//     20 键 —— 去掉会话菜单三键（sessionBindSectionShown / sessionBindDefaultChecked / 打勾那键），
//     补上分组五键（modelMenuGroups / modelMenuGroupsAllProviders / modelMenuSameNameTwoProviders /
//     modelMenuSelectedOnlyOne / modelMenuFoot(+Shown)）与常驻服务商名的两键（PillAt / PillBackToGlobal）；
//     再补两条诊断（modelMenuItemPids / modelMenuSelectedInfo —— 分组后「同名两条在不在」只能靠它一眼看出）
//     ⇒ 588 + 5 = 593，**已真跑实测**（E2E-VERDICT GREEN exit 0，keys=593 全 true）。
//     ⚠ 首跑真红过一次（modelMenuSameNameTwoProviders / modelMenuSelectedOnlyOne false）：不是产品问题，
//     是量具时序 —— 另一家的模型清单这轮才现拉，菜单先摆「记着的那只」，拉回再整节重画；快照取早了
//     就只剩 1 条。等它落定并**重取按钮**（重画换掉了节点）后才绿。
const KEYS_BASELINE = 595; // 2026-12 服务商显示名改由 Base URL 推（用户「接口的名称不要给用户自己输了」）：**真跑** keys=595 = 593 + providerNameDerived（敲地址即得「本机:8791」）/ providerNameReadonly（那一行是只读 span 不是 input）两键，报告中 modelMenuGroups 实测为 ["本机:8791","本机:8791 #2"]（两个 mock 同主机同端口，撞名后缀生效）。此前 593 = 设置钮八修：竖三轨滑杆→**拨动开关**（用户「这个图标我实在喜欢不起来」：9 条线 17px 读成栅栏）。键 settingsSlidersSimple 改名 settingsToggleSimple（1 rect + 1 circle、无 path/line/polyline/mask + fill=none/stroke1.8），**键数不变仍 571**（已真跑 e2e 校准：keys=571 基线 571，GREEN）。七修 = 镂空齿轮→全直线滑杆（「这个看着好复杂」：Feather 齿轮 8 瓣弧 17px 糊成一团花），改名不改数；此前 571 首立 = 五修扳手→实心齿轮（+1 键；齿数只数 g[mask] 内 —— mask 自带白底 rect，全 svg 数会得 9 假红，红过一次）；六修实心→镂空齿轮为改名不改数；570 = 模式图标 emoji→单色 SVG（+sessionModeIconsSvg）；569 = 下拉菜单（+7 键钉菜单本身）；562 = ⚡ 退役实测

const KEYS_SLACK = 20;
// 除焦点/确认条那一组，还把诊断字符串（*Info：现场快照/帧率/环境自证）一起打出来——
// 红了要一眼看出是谁的锅：被完全遮挡的窗口会让渲染层一帧都不刷，看着像产品 bug，其实是这次没测到。
const FOCUS = /backdropKeepsOpen|escapeKeepsOpen|cancelBtnCloses|toolConfirmBar|toolCallCompleted|windmillStop|redirectWarn|noWorkspace|Info$/;

let sawFail = false;

function isFalsy(v) {
  return v === false || v === 0 || v === 'false' || v === '0';
}

// 一条「红」：假值（白名单除外）或 ERR 前缀的字符串。单独起个名字，调用点一眼看得出
// 「这不只是 falsy」——省得以后有人往 isFalsy 里塞 ERR 判据、把它变成「名字骗人」的函数。
function isBad(k, v) {
  if (ERR_RE.test(typeof v === 'string' ? v : '')) return true;
  return isFalsy(v) && !OK_FALSE.has(k);
}

function pairsFromJson(file) {
  const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (obj && typeof obj === 'object' && typeof obj.__e2eFail === 'string') {
    console.log('E2E FAILED (report carries __e2eFail): ' + obj.__e2eFail.slice(0, 1200));
    if (obj.diag) console.log('DIAG: ' + JSON.stringify(obj.diag));
    /* 前提诊断键：partial 开头是 rafTimeline（几十条），上面那 1200 字配额全被它占满，
       尾部的 *Preconditions 会被整段截掉 —— 加了等于没加。这里单独抽出来打一行：
       「等不到确认条」这类超时，先看前提（可写根在哪、有没有 trustEdits），再谈是不是产品红。 */
    try {
      const part = typeof obj.partial === 'string' ? JSON.parse(obj.partial) : (obj.partial || {});
      const pre = Object.entries(part).filter(([k]) => /Preconditions$/.test(k));
      for (const [k, v] of pre) console.log('PRECONDITION ' + k + ': ' + v);
    } catch { /* partial 不是合法 JSON 就算了：诊断是加分项，不许因为它把判决本身弄挂 */ }
    if (obj.winFactsInfo) console.log('WIN: ' + obj.winFactsInfo);
    // env- 前缀是既有约定（e2e-scenario.js 的 env-throttled / CODEMAP:1394）：这条红是环境造成的。
    if (/^env-/.test(obj.__e2eFail)) {
      console.log('ENV-RED: 上面这条 __e2eFail 以 env- 开头 = **环境红**（这次的前提没成立），不是产品红。');
      console.log('         仍然**不是通过**：exit 3。要拿到有意义的结论，重跑时别遮住/最小化窗口（或 MINICHAT_E2E_AUTOMIN 不开）。');
      process.exit(3);
    }
    process.exit(1);
  }
  return Object.entries(obj).map(([k, v]) => [k, v]);
}

function pairsFromTxt(file) {
  const t = fs.readFileSync(file, 'latin1');
  if (/E2E-FAIL/.test(t)) {
    sawFail = true;
    const line = t.split(/\r?\n/).find((l) => l.includes('E2E-FAIL'));
    console.log('E2E FAILED: ' + line.slice(0, 1200));
  }
  const m = t.match(/E2E-REPORT\s*(\{[\s\S]*\})/);
  if (!m) {
    console.log('NO REPORT FOUND');
    console.log(t.slice(0, 2000));
    process.exit(1);
  }
  // 先把反斜杠转义还原再抽键：控制台那一路会把引号写成 \" 或 \\"（实测：真跑一次的报告里
  // 468 个键有 22 个只以 \"key\" 的形状存在，写成 `"key":` 一个字都匹配不到）—— 少算键就可能
  // 漏掉一条红 = 假绿。值里的转义引号一起还原无所谓：这里只看键、以及值是不是 false/0/ERR 开头。
  const body = m[1].replace(/(\\)+"/g, '"');
  return [...body.matchAll(/"([A-Za-z0-9_]+)":\s*(true|false|-?[0-9.]+|"(?:[^"\\]|\\.)*")/g)].map((p) => [p[1], p[2]]);
}

const arg = process.argv[2];
const defJson = path.join(__dirname, '..', 'test', '_e2e_report.json');

let file;
let mode;
let source;
if (arg) {
  file = arg;
  mode = /\.json$/i.test(arg) ? 'json' : 'txt';
  source = 'explicit ' + mode;
} else {
  file = defJson;
  mode = 'json';
  source = 'json (preferred)';
}

// 缺文件必须硬报错：否则 e2e 没跑/跑挂时，这里会拿旧文件（或空文件）给出「看起来没事」的结论。
// 默认路径不回落 txt —— txt 走 latin1 会少算键（假绿），只在显式参数时才允许读（裁R3）。
if (!fs.existsSync(file)) {
  console.log('REPORT MISSING: ' + file);
  console.log('请先跑 e2e（powershell -File e2e-run.ps1）生成 test/_e2e_report.json；');
  console.log('默认路径不回落 txt（latin1 读会少算键 → 假绿）；要读 txt 请显式传入文件参数。');
  process.exit(2);
}

if (mode === 'txt') {
  console.error('WARNING: 用 latin1 读 txt 报告 ' + file);
  console.error('         这层读法**会少算键**（实测真报告：JSON 468 vs 文本正则 450），结论只能当参考。');
  console.error('         首选是 main.js 写出的 UTF-8 JSON（test/_e2e_report.json）。');
}

let pairs;
try {
  pairs = mode === 'json' ? pairsFromJson(file) : pairsFromTxt(file);
} catch (e) {
  console.log('REPORT UNREADABLE (' + mode + '): ' + e.message);
  process.exit(2);
}

// 环境红：前提没成立的那几条事实键（见 ENV_FACTS 的注释）
const envBad = pairs.filter(([k, v]) => ENV_FACTS.has(k) && isFalsy(v));
// 被环境连累的断言：**只有**环境红成立时才摘，且只摘 RAF_DEPENDENT 里那些。
// 两个条件缺一不可 —— 窗口在屏幕上时（envBad 为空）一条都不摘，这是「env 不许用来
// 洗干净真产品红」的机制保证（单测 ⑩h 专门钉这一条）。
const tainted = new Set(envBad.length
  ? pairs.filter(([k, v]) => RAF_DEPENDENT.has(k) && isBad(k, v)).map(([k]) => k)
  : []);
const bad = pairs.filter(([k, v]) => !ENV_FACTS.has(k) && !tainted.has(k) && isBad(k, v));
const badFalsy = pairs.filter(([k, v]) => !ENV_FACTS.has(k) && !tainted.has(k) && isFalsy(v) && !OK_FALSE.has(k));
console.log('source=' + source + '  file=' + file);
if (mode === 'txt') {
  // 工具自己承认这层读法的上限：json 没写出来时（e2e-run.ps1 的 RAW-OK 分支）有人会拿 txt 来判 ——
  // 少 22 个键的绿不是绿。要拿它下结论，先看清这一行。
  console.log('txt-fallback: 这层读法**会少算键**（实测真报告：JSON 468 个 vs 文本正则 450 个）——');
  console.log('              值里带反斜杠 / 转义引号的条目会把紧跟其后的键一起吞掉；只适合拿构造文件自检，');
  console.log('              真报告的结论一律以 main.js 写的 JSON 为准（keys= 这个数在 txt 路径上不可信）。');
}
// 「基线」只在读默认路径时才有意义（别的报告键数少得多，见 KEYS_BASELINE 的注释）
const useBaseline = !arg;
console.log('keys=' + pairs.length + (useBaseline ? '  (基线 ' + KEYS_BASELINE + ')' : '  (传参校验，不套基线)'));
console.log('unexpected falsy: ' + (badFalsy.length ? badFalsy.map(([k, v]) => k + '=' + v).join(', ') : '(none)'));
// 这一行是**红的完整名单**（= falsy + ERR 串）；上面那行保留原样，HANDOFF/CHANGELOG 里引的就是它。
console.log('unexpected fail: ' + (bad.length ? bad.map(([k, v]) => k + '=' + v).join(', ') : '(none)'));
if (envBad.length) {
  console.log('ENV-RED: ' + envBad.map(([k, v]) => k + '=' + v).join(', ')
    + ' —— 这次测量的**前提没成立**：e2e 窗口在跑的过程中被最小化/隐藏过（主进程侧事实，渲染层看不见）。');
  const wf = pairs.find(([k]) => k === 'winFactsInfo');
  if (wf) console.log('         facts: ' + wf[1]);
  console.log('ENV-TAINTED (未测到，不计产品红): ' + (tainted.size ? [...tainted].join(', ') : '(none)'));
  console.log('         这一档 Chromium 把 rAF 压到 ~1fps（实测 frames=5 maxFrameGap=1017ms），一帧不画；');
  console.log('         靠绘制的断言（吐字节拍 / 光标 / 跟随滚动）在这里必然红 → 它们**不是产品红的证据**。');
  console.log('         但也不是通过：exit 3。重跑时把窗口留在前台就能拿到有意义的读数。');
}
const focus = pairs.filter(([k]) => FOCUS.test(k));
console.log('focus: ' + focus.map(([k, v]) => k + '=' + v).join(', '));
let drop = false;
if (useBaseline && pairs.length < KEYS_BASELINE - KEYS_SLACK) {
  drop = true;
  console.log('KEYS-DROP: 本次 ' + pairs.length + ' 键，基线 ' + KEYS_BASELINE + '（少了 ' + (KEYS_BASELINE - pairs.length) + '）');
  console.log('           → 像是有整段没跑（这种假绿「假值」那条判据看不见）。确认确实删了断言，就同步 tools/check-e2e.js 的 KEYS_BASELINE。');
} else if (useBaseline && pairs.length > KEYS_BASELINE + KEYS_SLACK) {
  console.log('KEYS-UP: 本次 ' + pairs.length + ' 键，基线 ' + KEYS_BASELINE + '（多了 ' + (pairs.length - KEYS_BASELINE) + '）—— 顺手同步一下 KEYS_BASELINE');
}
process.exit(bad.length || drop || sawFail ? 1 : (envBad.length ? 3 : 0));
