// test/test-check-e2e-tool.js — tools/check-e2e.js 的冒烟（纯 node）
//
// 为什么值得测：这个工具是「这一轮 e2e 到底绿没绿」的**唯一判官**（`npm run check:e2e`，HANDOFF 的验收步骤
// 里人手一条），而它此前**一个单测都没有** —— tools/ 下 check-codemap / fix-codemap-lines / verify-commits /
// stage-hunks / route-audit / tool-audit 全都有，唯独它没有。它判错的两个方向都很难被当场发现：
//   · 判宽（假绿）：报告少了一截、或某一步的异常被记成字符串，它照样 exit 0 —— 而「假绿」是本仓库的头号敌人
//     （裁 R3 就是为这个写的）；
//   · 判窄（冤枉）：把白名单里的 0/false、或**别的报告**（blobs 24 键、retention）砸成红 → 以后没人信它。
// 所以四种输入都得钉：JSON（默认路径/传参两条路）、txt（显式）、缺文件、坏 JSON。
//
// 三条判据（2026-09-20 补的）各有一条用例：
//   ① 值为 false/0（白名单除外）—— 原有；
//   ② 值是以 ERR 开头的字符串 —— 场景脚本把「这一步抛异常」记成 'ERR ' + message（e2e-scenario.js 那处 catch），
//      而字符串是**真值**：不认它，「抛了异常但报告里一个假值都没有」这条假绿就没人管；
//   ③ 默认路径那份报告还要查**键数基线**：低太多 = 像是有整段没跑（报告全绿、每一条都真，唯独少一截）。
//      ⚠ 这条只对默认路径生效 —— 传参校验别的报告（blobs 24 键）时套基线就是冤假错案，用例里专门钉了这一点。
//      基线值从工具源码里读（见下面 BASELINE 那段）：那个数是跟着真报告走的，不是测试该写死的东西。
//
// 第四种形状（批次 41）：**环境红 / exit 3**。报告里 `winOnScreen=false`（主进程侧事实键）或
// `__e2eFail` 以 `env-` 开头 ⇒ 这次测量的前提没成立（窗口被最小化/隐藏过），工具要报 ENV-RED 并 exit 3：
// **既不许 exit 0**（把「没测到」洗成「通过」比假红更糟），也不许把它算进产品红名单（那会让人去修一个不存在的 bug）。
// 同时钉住「产品红仍然优先」：两条都有时 exit 1，ENV-RED 只是加顶「这次不算数」的帽子。
// 还有一层（最容易写坏）：`RAF_DEPENDENT` 里那几条靠绘制的断言（smooth* / stopSceneOk）在环境红成立时
// 摘进 ENV-TAINTED（不计产品红、但逐条点名），**而窗口在屏幕上时一条都不许摘** —— 后者是「env 不许
// 当挡箭牌」的机制保证，单测 ⑩h 专门钉它。
//
// 夹具写到 test/_tmp-checke2e-*（`_*` 被 .gitignore 忽略，见陷阱 15），跑完删。
// **真报告 test/_e2e_report.json 一个字节都不碰**：默认路径那组用例把工具复制到临时目录再跑，
// 让它的 `__dirname/../test/` 落在临时树里。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const TOOL = path.join(root, 'tools', 'check-e2e.js');
const TMP = path.join(root, 'test', '_tmp-checke2e');
const TMP_TOOL = path.join(TMP, 'tools', 'check-e2e.js');
const TMP_DEFAULT = path.join(TMP, 'test', '_e2e_report.json'); // 复制品的「默认路径」

// ⚠ 键数基线**从工具源码里读**，不写字面量。写死的话，每次「同步 KEYS_BASELINE」都会把**判官自己的测试**
// 砸红 —— 2026-09-20 实测：批次 24 把 468 提到 475，本文件两条用例当场 FAIL（而工具本身一点没错）。
// 这个数字本来就是「跟着真报告走」的东西，测试该钉的是**行为**（够 → exit 0、少一大截 → KEYS-DROP），
// 不是那个具体的数。
const BASELINE = (() => {
  const m = /const KEYS_BASELINE = (\d+)/.exec(fs.readFileSync(TOOL, 'utf8'));
  if (!m) throw new Error('读不到 tools/check-e2e.js 的 KEYS_BASELINE —— 常量改名了？本测试的判据跟着它走。');
  return Number(m[1]);
})();
const REL_DEFAULT = path.relative(root, TMP_DEFAULT).replace(/\\/g, '/');

let pass = 0;
let fail = 0;
let skip = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra).slice(0, 400))); console.error('FAIL ' + name); }
};
const skipNote = (name) => { skip++; console.log('  SKIP ' + name); };

const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: root, encoding: 'utf8' });
const runCopy = (args) => spawnSync(process.execPath, [TMP_TOOL, ...args], { cwd: root, encoding: 'utf8' });
const ok = (r) => r.status === 0;
const out = (r) => (r.stdout || '') + (r.stderr || '');
let n = 0;
const mkFile = (name, text) => { const f = path.join(TMP, name); fs.writeFileSync(f, text, 'utf8'); return f; };
const json = (obj) => JSON.stringify(obj, null, 1);

// 真产物（默认路径那两个文件）的指纹与状态。⑧/⑨ 从前默认了「上一次真跑是绿的」，于是**产物是红的时候**
// 它们会以「判官坏了」的样子报红（2026-09-23 实测：真报告里是 env-throttled，判官照契约走 E2E-FAIL 分支、
// 不打印 keys= —— 于是 ⑧ 取不到数）。处理：没测到就说没测到（显式 SKIP），而「本测试没碰过真产物」这条
// 主张改用**字节比对**去钉（那件事与那次 e2e 绿不绿无关）。
const sha = (p) => require('crypto').createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const REAL_REPORT = path.join(root, 'test', '_e2e_report.json');
const REAL_RAW = path.join(root, 'test', '_e2e_raw.txt');
const realHash0 = fs.existsSync(REAL_REPORT) ? sha(REAL_REPORT) : null;
const realRawHash0 = fs.existsSync(REAL_RAW) ? sha(REAL_RAW) : null;
const REAL_RED = (() => {
  if (!realHash0) return '';
  try { const o = JSON.parse(fs.readFileSync(REAL_REPORT, 'utf8')); return o && o.__e2eFail ? String(o.__e2eFail) : ''; } catch { return ''; }
})();

try {
  fs.mkdirSync(path.join(TMP, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(TMP, 'test'), { recursive: true });
  fs.copyFileSync(TOOL, TMP_TOOL);

  /* ---------- ① JSON（传参）：绿的一份要真是绿的 ---------- */
  const good = { alpha: true, beta: 'ok', gamma: 3, afterDelete: 0, flashInfoFlashed: false };
  const g1 = run([mkFile('good.json', json(good))]);
  check('① 全真 + 白名单里的 0/false → exit 0', ok(g1), { code: g1.status, out: out(g1).slice(0, 300) });
  check('① 打印 source=explicit json（人一眼看出这份是谁判的）', /source=explicit json/.test(g1.stdout), g1.stdout.split('\n')[0]);
  check('① keys= 报的是真键数（夹具 5 个键，不是「一条没查」）', /keys=5\b/.test(g1.stdout) || /keys=5 /.test(g1.stdout), g1.stdout.split('\n').find((l) => /keys=/.test(l)));
  check('① 白名单里的两个假值不算红（falsy 与 fail 两行都干净）',
    /unexpected falsy: \(none\)/.test(g1.stdout) && /unexpected fail: \(none\)/.test(g1.stdout),
    g1.stdout.split('\n').filter((l) => /unexpected/.test(l)));

  /* ---------- ② JSON：不在白名单的假值必须红 ---------- */
  const g2 = run([mkFile('bad-falsy.json', json(Object.assign({}, good, { freshThing: false })))]);
  check('② 新假值 → exit 1', g2.status === 1, g2.status);
  check('② 点名是哪一个键（freshThing=false）', /unexpected falsy: freshThing=false/.test(g2.stdout), g2.stdout.split('\n').filter((l) => /unexpected/.test(l)));
  const g2b = run([mkFile('bad-zero.json', json(Object.assign({}, good, { someCount: 0 })))]);
  check('② 值是 0 也算红（0 与 false 同等对待）', g2b.status === 1 && /someCount=0/.test(g2b.stdout), g2b.stdout.split('\n').filter((l) => /unexpected/.test(l)));

  /* ---------- ③ 值是以 ERR 开头的字符串 → 红（新判据） ----------
     场景脚本在 catch 里写 report.X = 'ERR ' + e.message。字符串是**真值**：不专门认它，
     「这一步抛了异常、但报告里一个假值都没有」就成了一份看着全绿的报告。 */
  const g3 = run([mkFile('err.json', json(Object.assign({}, good, { stampUnknownOnLegacy: 'ERR x is not a function' })))]);
  check('③ ERR 前缀的字符串 → exit 1（不认它的话这条假绿没人管）', g3.status === 1, { code: g3.status, out: out(g3).slice(0, 200) });
  check('③ 它出现在 failed 名单里（unexpected fail），不在 falsy 名单里（那行语义不变）',
    /unexpected fail: stampUnknownOnLegacy=ERR /.test(g3.stdout) && /unexpected falsy: \(none\)/.test(g3.stdout),
    g3.stdout.split('\n').filter((l) => /unexpected/.test(l)));
  const g3b = run([mkFile('err-like.json', json(Object.assign({}, good, { notAnError: 'ERROR: something' })))]);
  check('③ 但 ERROR/… 这种**不是** ERR 词的值不红（别把普通文案当红）', ok(g3b) && /unexpected fail: \(none\)/.test(g3b.stdout), { code: g3b.status, out: g3b.stdout.split('\n').filter((l) => /unexpected/.test(l)) });

  /* ---------- ④ JSON：__e2eFail（主进程 catch 到场景抛错时写的）---------- */
  const g4 = run([mkFile('fail.json', json({ __e2eFail: 'timeout: () => roundDone(3)', partial: '{}' }))]);
  check('④ 带 __e2eFail → exit 1，并把失败原因打出来',
    g4.status === 1 && /E2E FAILED \(report carries __e2eFail\): timeout/.test(g4.stdout),
    { code: g4.status, out: out(g4).slice(0, 300) });

  /* ---------- ⑤ 缺文件 / 坏文件 ---------- */
  const g5 = run([path.join(TMP, 'does-not-exist.json')]);
  check('⑤ 报告不存在 → exit 2（缺文件绝不给「看起来没事」）', g5.status === 2 && /REPORT MISSING/.test(g5.stdout), { code: g5.status, out: out(g5).slice(0, 200) });
  const g5b = run([mkFile('broken.json', '{ not json at all')]);
  check('⑤ 坏 JSON → exit 2（读不了就说读不了，不许当空报告）', g5b.status === 2 && /REPORT UNREADABLE \(json\)/.test(g5b.stdout), { code: g5b.status, out: out(g5b).slice(0, 200) });

  /* ---------- ⑥ 默认路径：只对「默认那份」查键数基线 ----------
     为什么必须走复制品：默认路径写死在工具里（`__dirname/../test/_e2e_report.json`），
     而真仓库里那份是上一次真跑的取证 —— 测试绝不能去改它。 */
  check('⑥ 夹具前提成立：复制品的默认路径落在临时树里（不是真报告）',
    !path.resolve(TMP_DEFAULT).startsWith(path.resolve(root, 'test', '_e2e_report.json')) && REL_DEFAULT.startsWith('test/_tmp-checke2e'),
    REL_DEFAULT);
  const g6 = runCopy([]);
  check('⑥ 复制品的默认路径上没有报告 → exit 2（不是 exit 0）', g6.status === 2 && /REPORT MISSING/.test(g6.stdout), { code: g6.status, out: out(g6).slice(0, 200) });

  const full = {};
  for (let i = 0; i < BASELINE; i++) full['k' + i] = true; // 恰好等于基线 → 该绿（边界这一侧也得钉住）
  fs.writeFileSync(TMP_DEFAULT, json(full), 'utf8');
  const g6b = runCopy([]);
  check('⑥ 默认路径 + 键数够 → exit 0，并报出基线',
    ok(g6b) && g6b.stdout.includes('keys=' + BASELINE + '  (基线 ' + BASELINE + ')'),
    { code: g6b.status, out: g6b.stdout.split('\n').slice(0, 4) });

  const short = { alpha: true, beta: true, gamma: true, delta: true, eps: true };
  fs.writeFileSync(TMP_DEFAULT, json(short), 'utf8');
  const g6c = runCopy([]);
  check('⑥ **键数少一大截 → exit 1（KEYS-DROP）**：报告全绿、每一条都真，唯独少一截 —— 这就是假绿',
    g6c.status === 1 && g6c.stdout.includes('KEYS-DROP: 本次 5 键，基线 ' + BASELINE),
    { code: g6c.status, out: g6c.stdout.split('\n').filter((l) => /KEYS|unexpected/.test(l)) });
  check('⑥ 且它明确告诉人怎么改（同步 KEYS_BASELINE）', /同步 tools\/check-e2e\.js 的 KEYS_BASELINE/.test(g6c.stdout), g6c.stdout.split('\n').find((l) => /KEYS_BASELINE/.test(l)));

  // 传参的那份键数同样少，但**不许**套基线（blobs 报告 24 键、retention 更少，砸它们就是冤假错案）
  const g6d = run([mkFile('short-explicit.json', json(short))]);
  check('⑥ 传参校验时**不套**基线（24 键的 blobs 报告不能被基线砸红）',
    ok(g6d) && /传参校验，不套基线/.test(g6d.stdout) && !/KEYS-DROP/.test(g6d.stdout),
    { code: g6d.status, out: g6d.stdout.split('\n').slice(0, 4) });

  /* ---------- ⑦ txt（显式传参）：能读，但工具自己要说清它会少算键 ----------
     这条兜底读法是给「拿构造文件做自检」用的；真报告一律以 main.js 写的 JSON 为准。
     实测（2026-09-20 批次 24 真报告）：JSON 475 键 vs 文本正则 456 键 —— 值里带反斜杠/转义引号的条目
     （更早一次是 468 vs 450；这两个数每批都会长，是**快照**，不是判据）
     会把紧跟其后的几对一起吞掉。这里钉两件：**转义先归一**（否则连这里这份构造文件都会少算），
     以及工具**自己承认这件事**（不许让一次「少 22 个键的绿」被当成绿）。 */
  const txtBody = '{"withEsc":"a \\"quoted\\" word","afterEsc":false,"plain":true,"withBack":"C:\\\\Users\\\\x","tail":false}';
  const txtFile = mkFile('sample.txt', 'noise before\nE2E-REPORT ' + txtBody + '\nnoise after\n');
  const g7 = run([txtFile]);
  check('⑦ 显式 txt：能读出报告块，source=explicit txt', /source=explicit txt/.test(g7.stdout), g7.stdout.split('\n')[0]);
  check('⑦ 值里带转义引号之后紧跟的键**没被吞**（withEsc 之后的 afterEsc 要在）',
    /keys=5\b/.test(g7.stdout) || /keys=5 /.test(g7.stdout),
    g7.stdout.split('\n').find((l) => /keys=/.test(l)));
  check('⑦ 那条 false 被看出来了 → exit 1（少算键就可能漏掉一条红，所以这里必须看得见）',
    g7.status === 1 && /afterEsc=false/.test(g7.stdout),
    { code: g7.status, out: g7.stdout.split('\n').filter((l) => /unexpected/.test(l)) });
  check('⑦ 工具自己承认这层读法会少算键（stdout 上有 txt-fallback 那行）',
    /txt-fallback: 这层读法\*\*会少算键\*\*/.test(g7.stdout), g7.stdout.split('\n').filter((l) => /txt-fallback/.test(l)));
  check('⑦ 并且往 stderr 也警告一遍（脚本管道里 stderr 常被单独看）',
    /WARNING: 用 latin1 读 txt 报告/.test(g7.stderr), g7.stderr.split('\n').slice(0, 2));

  const g7b = run([mkFile('fail.txt', 'E2E-FAIL timeout: roundDone\n')]);
  // 工具打的是「含 E2E-FAIL 的那一整行」（原样留证据，不做二次解析）—— 断言就按那个形状写，
  // 别按「我以为它只打 : 后面那段」写（第一版就是这么写红的：my 期望 ≠ 它的行为，工具没错）。
  check('⑦ txt 里的 E2E-FAIL → exit 1（老形状不能被丢掉）', g7b.status === 1 && /E2E FAILED: E2E-FAIL timeout: roundDone/.test(g7b.stdout), { code: g7b.status, out: out(g7b).slice(0, 200) });
  const g7c = run([mkFile('noreport.txt', 'nothing here\n')]);
  check('⑦ txt 里没有 E2E-REPORT 块 → exit 1（NO REPORT FOUND，不是绿）', g7c.status === 1 && /NO REPORT FOUND/.test(g7c.stdout), { code: g7c.status, out: out(g7c).slice(0, 200) });

  /* ---------- ⑩ 环境红（批次 41）：winOnScreen=false / env- 前缀 → exit 3，不是 0、不算产品红 ----------
     为什么这条必须有：用户最小化 e2e 窗口去干别的活时，Chromium 把 rAF 压到 ~1fps（实测
     frames=5 maxFrameGap=1017ms），靠绘制的断言必然红 —— 上一轮这种红被当成产品 bug 追了整整一轮
     （1f7b012 甚至写成「判据在数学上互斥」，见 bcda97d 的更正）。判官要把这两种红分开，且这个分流
     本身也得被测过，否则就是「守卫从没被测过」（陷阱 69）。 ---------- */
  const envOnly = Object.assign({}, good, { winOnScreen: false, winFactsInfo: 'minEver=1 offSamples=9/12' });
  const g10 = run([mkFile('env-only.json', json(envOnly))]);
  check('⑩ winOnScreen=false 单独出现 → exit 3（不是 0：没测到不许洗成通过）', g10.status === 3, { code: g10.status, out: out(g10).slice(0, 300) });
  check('⑩ 打出 ENV-RED 并带上主进程事实（minEver=1 那句）',
    /ENV-RED: winOnScreen=false/.test(g10.stdout) && /facts: minEver=1 offSamples=9\/12/.test(g10.stdout),
    g10.stdout.split("\n").filter((l) => /ENV-RED|facts:/.test(l)));
  check('⑩ 它**不**算产品红：unexpected fail 仍是 (none)（否则有人会去修一个不存在的 bug）',
    /unexpected fail: \(none\)/.test(g10.stdout) && /unexpected falsy: \(none\)/.test(g10.stdout),
    g10.stdout.split("\n").filter((l) => /unexpected/.test(l)));
  const g10b = run([mkFile('env-plus-falsy.json', json(Object.assign({}, envOnly, { freshThing: false })))]);
  check('⑩ 产品红 + 环境红同时存在 → exit 1（产品红优先，不许被 env 掩掉）', g10b.status === 1, { code: g10b.status, out: out(g10b).slice(0, 200) });
  check('⑩ 但 ENV-RED 照旧打出来（给人「这次也不完全算数」的上下文）', /ENV-RED: winOnScreen=false/.test(g10b.stdout) && /freshThing=false/.test(g10b.stdout), g10b.stdout.split("\n").filter((l) => /ENV-RED|unexpected fail/.test(l)));
  const g10c = run([mkFile('env-ok.json', json(Object.assign({}, good, { winOnScreen: true, winFactsInfo: 'minEver=0' })))]);
  check('⑩ winOnScreen=true → exit 0（事实键为真时不该拖累一次真绿）', ok(g10c) && !/ENV-RED/.test(g10c.stdout), { code: g10c.status, out: g10c.stdout.split("\n").slice(0, 3) });
  const g10d = run([mkFile('env-fail.json', json({ __e2eFail: 'env-window-offscreen: timeout: () => roundDone(3)', winOnScreen: false, winFactsInfo: 'minEver=2' }))]);
  check('⑩ __e2eFail 以 env- 开头 → exit 3（沿用 e2e-scenario 的 env-throttled 同一个词表）', g10d.status === 3, { code: g10d.status, out: out(g10d).slice(0, 300) });
  check('⑩ 它把 winFactsInfo 也打出来（WIN: 那行）', /WIN: minEver=2/.test(g10d.stdout), g10d.stdout.split("\n").filter((l) => /WIN:/.test(l)));
  const g10e = run([mkFile('env-fail-far.json', json({ __e2eFail: 'envoy: 这不是 env- 前缀' }))]);
  check('⑩ 但只是字母 e-n-v 开头的普通词（envoy:）不算环境红 → exit 1（别把普通文案当 env）', g10e.status === 1, { code: g10e.status, out: out(g10e).slice(0, 200) });

  // ⑩f 环境红成立时，靠绘制的断言（smooth*）要被摘进 ENV-TAINTED —— 这张真报告里就是这么红的
  // （2026-10-19 runP：用户最小化窗口，smoothAnswerNoClump 等 4 条全红）。
  const g10f = run([mkFile('env-tainted.json', json(Object.assign({}, envOnly, { smoothAnswerNoClump: false, smoothLagBounded: false })))]);
  check('⑩ env 成立 + smooth* 红 → exit 3（不再冒充产品红）', g10f.status === 3, { code: g10f.status, out: out(g10f).slice(0, 300) });
  check('⑩ 但逐条点名进 ENV-TAINTED（不许静默忽略）',
    /ENV-TAINTED \(未测到，不计产品红\): smoothAnswerNoClump, smoothLagBounded/.test(g10f.stdout),
    g10f.stdout.split("\n").filter((l) => /ENV-TAINTED/.test(l)));
  check('⑩ 且它们不进 unexpected fail（那行是产品红名单）', /unexpected fail: \(none\)/.test(g10f.stdout), g10f.stdout.split("\n").filter((l) => /unexpected/.test(l)));

  // ⑩g 环境红成立，但红的是**非绘制类**断言（freshThing）→ 照旧产品红 exit 1，不许被 env 连带赦免
  const g10g = run([mkFile('env-tainted-mixed.json', json(Object.assign({}, envOnly, { smoothAnswerNoClump: false, freshThing: false })))]);
  check('⑩ env 只赦免绘制类：freshThing=false 仍算产品红 → exit 1', g10g.status === 1 && /unexpected fail: freshThing=false/.test(g10g.stdout), { code: g10g.status, out: g10g.stdout.split("\n").filter((l) => /unexpected fail/.test(l)) });

  // ⑩h **挡箭牌护栏**（这条最重要）：窗口全程在屏幕上时，smooth* 红一条都不许摘 ——
  // 否则以后任何真产品回归只要「顺手把窗口最小化」就能被洗成环境红，判官就废了。
  const g10h = run([mkFile('on-desk-smooth-red.json', json(Object.assign({}, good, { winOnScreen: true, smoothAnswerNoClump: false, smoothLagBounded: false })))]);
  check('⑩h winOnScreen=true 时 smooth* 红 → exit 1（env 不许当挡箭牌）', g10h.status === 1, { code: g10h.status, out: out(g10h).slice(0, 300) });
  check('⑩h 它们出现在 unexpected fail 里、且没有 ENV-TAINTED（一条都没摘）',
    /unexpected fail: smoothAnswerNoClump=false, smoothLagBounded=false/.test(g10h.stdout) && !/ENV-TAINTED/.test(g10h.stdout),
    g10h.stdout.split("\n").filter((l) => /unexpected fail|ENV-/.test(l)));

  // ⑩i winHeadless 是**模式事实**（2026-12 补登记）：普通上屏跑里它本来就是 false ——
  // 不登记的话每次普通跑都被它砸成产品红（实测发生过）。它也不许触发 ENV-TAINTED：
  // headless 档隐藏窗口照样产帧，绘制类断言测得到；真没产帧由场景 env-throttled 抛错兜着。
  const g10i = run([mkFile('headless-fact.json', json(Object.assign({}, good, { winOnScreen: true, winHeadless: false })))]);
  check('⑩i winHeadless=false（普通上屏跑）→ exit 0，不进产品红也不进 ENV-RED',
    ok(g10i) && !/ENV-RED/.test(g10i.stdout) && /unexpected fail: \(none\)/.test(g10i.stdout),
    { code: g10i.status, out: out(g10i).slice(0, 300) });
  const g10j = run([mkFile('headless-plus-red.json', json(Object.assign({}, good, { winOnScreen: true, winHeadless: false, smoothAnswerNoClump: false })))]);
  check('⑩j winHeadless=false 不许当挡箭牌：smooth* 红照旧 exit 1（一条都不摘）',
    g10j.status === 1 && /unexpected fail: smoothAnswerNoClump=false/.test(g10j.stdout) && !/ENV-TAINTED/.test(g10j.stdout),
    { code: g10j.status, out: out(g10j).slice(0, 300) });

  /* ---------- ⑧ 真产物（可选）：txt 路径到底少算多少，钉在真实文件上 ----------
     这条依赖上一次真跑留下的产物（`_*` 是忽略文件，干净 checkout 里不存在）→ 没有就**显式记 SKIP**，
     不许静默当通过（陷阱：没测到 ≠ 通过）。 */
  const RAW = path.join(root, 'test', '_e2e_raw.txt');
  const REP = path.join(root, 'test', '_e2e_report.json');
  if (fs.existsSync(RAW) && fs.existsSync(REP) && !REAL_RED) {
    const jk = Object.keys(JSON.parse(fs.readFileSync(REP, 'utf8'))).length;
    const r8 = run([RAW]);
    const m8 = /keys=(\d+)/.exec(r8.stdout);
    const tk = m8 ? Number(m8[1]) : -1;
    check('⑧ 真 raw 文件：txt 读法抽到的键数 ≤ JSON 的键数（它只会少算、不会多算）',
      tk > 0 && tk <= jk, { txt: tk, json: jk });
    check('⑧ 真 raw 文件：工具把那句「会少算键」打出来了（免得有人拿它当真绿）',
      /txt-fallback: 这层读法\*\*会少算键\*\*/.test(r8.stdout), r8.stdout.split('\n').filter((l) => /txt-fallback/.test(l)).slice(0, 1));
    console.log('       （实测读数：JSON ' + jk + ' 键 / 文本正则 ' + tk + ' 键）');
  } else if (REAL_RED) {
    skipNote('⑧ 真产物在，但那份报告是**红的**（__e2eFail=' + REAL_RED.slice(0, 70) + '）：判官照契约走 E2E-FAIL 分支、'
      + '不打印 keys=，所以「txt 读法少算多少键」在这份产物上取不到数 —— 这是**产物形状**的限制，不是判官坏了。'
      + (/^env-/.test(REAL_RED) ? '这是环境红（陷阱 75）。' : '⚠ 它不是 env- 开头：那份红是**产品红**，值得单独看一眼（本测试不替它下结论）。'));
  } else {
    skipNote('⑧ 真产物（test/_e2e_raw.txt + _e2e_report.json）不在 —— 这条没测到（跑一次 e2e 再跑本测试即可）');
  }

  /* ---------- ⑨ 默认路径那份**真报告**没被这个测试碰过 ----------
     原版这条钉的是「它还是绿的」，于是**产物是红的时候**它会以「判官好像坏了」的样子报红（2026-09-23 实测）。
     可它要主张的原文是「本测试全程没碰它」—— 那件事与那次 e2e 绿不绿**无关**，所以正题换成**字节未变**
     （开跑前先记 sha256），「仍是绿的」降级成 ⑨b：只在产物本来就绿时做。 */
  const real = path.join(root, 'test', '_e2e_report.json');
  if (fs.existsSync(real)) {
    const r9 = run([]);
    const rawSame = realRawHash0 === null ? true : (fs.existsSync(REAL_RAW) && sha(REAL_RAW) === realRawHash0);
    check('⑨ 真报告与真 raw 逐字节未变（本测试全程没碰它们）',
      sha(real) === realHash0 && rawSame,
      { before: String(realHash0).slice(0, 12), after: sha(real).slice(0, 12), rawSame });
    if (REAL_RED) {
      skipNote('⑨b 真报告仍是绿的 —— 没测到：它现在是**红的**（__e2eFail 在）。绿那一路要等一次真 e2e 跑出来才有得测。');
    } else {
      check('⑨b 真报告仍是绿的（默认路径读它不报错、不丢键）',
        /keys=\d+/.test(r9.stdout) && !/REPORT MISSING/.test(r9.stdout) && !/KEYS-DROP/.test(r9.stdout),
        r9.stdout.split('\n').slice(0, 4));
    }
  } else {
    skipNote('⑨ 真报告不在（本 checkout 还没跑过 e2e）');
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log('');
console.log(`CHECK-E2E-TOOL pass=${pass} fail=${fail} skip=${skip}`);
process.exitCode = fail ? 1 : 0;
