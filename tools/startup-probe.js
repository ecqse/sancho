// tools/startup-probe.js — 量具：开机那一下到底花在哪（2026-12-01，给 SQLite 阶段 ③ 拍板攒证据）
//
// 为什么要有它：2026-11-21 拍板案底说「阶段 ③（启动懒加载）收益要真库实测后才值得做」，
// 但仓库里**没有任何启动耗时的实测数字** —— perf-probe 量的是交互路径（重画/解析/切会话），
// 不是开机。没有数字，「值不值得做」永远是拍脑袋。本量具把开机拆成可测的段：
//   主进程：readyMs（electron 就绪）/ storeInitMs（load+migrateImages+db.open）/ createWindowMs / didFinishLoadMs
//   渲染层：getStateMs（整库过 IPC+clone+掩码）/ sidebarMs / messagesMs / searchLocalMs（搜索首帧全量拼串）
//   壳：墙钟（含 electron 二进制冷启动，与主进程脚本起点那截分开说）
//
// 它做什么：造一个**一次性合成库**（形状照 perf-scenario 的语料：长文+表+代码块），起独立 profile
// 的 electron 实例跑 test/startup-scenario.js，收报告排成表。默认三档规模 + 一个「开机落在最长会话」
// 的形状（startupMode=last，量 messagesMs 的真实负载）。**只读真实库**：只 stat 一下体积当参照，
// 不读正文、不写任何东西。
//
// 跑法：
//   node tools/startup-probe.js            # 表 + 判词
//   node tools/startup-probe.js --json     # 原始 JSON
//   node tools/startup-probe.js --keep     # 保留 test/userdata-startup-*
//
// 退出码：0 = 全部跑通；1 = 有档位跑不起来/报告残缺；2 = 参数不认。
// **刻意不进 npm test**（同 perf-probe/fps-probe）：量的是这台机器此刻的表现，不是代码正确性。
'use strict';
const path = require('path');
const fs = require('fs');
const cp = require('child_process');

const electronPath = require('electron');
if (typeof electronPath !== 'string') {
  console.error('STARTUP-PROBE-ERROR: 必须在纯 node 下跑：node tools/startup-probe.js');
  process.exit(2);
}

const ROOT = path.join(__dirname, '..');
let AS_JSON = false, KEEP = false;
for (const a of process.argv.slice(2)) {
  if (a === '--json') AS_JSON = true;
  else if (a === '--keep') KEEP = true;
  else if (a === '--help' || a === '-h') {
    console.log('用法：node tools/startup-probe.js [--json] [--keep]');
    process.exit(0);
  } else { console.error('不认的参数：' + a); process.exit(2); }
}

/* ---------- 合成库：形状照 perf-scenario（长文+表+代码块），规模按「会话数 × 每会话轮数」 ---------- */
let seed = 20261201;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const WORDS = ['渲染', '重画', '会话', '工具', '确认条', '节拍', '增量', '锚点', '闸门', '断言', '气泡', '折叠',
  '小地图', '隐私', '权限', '模型', '路由', '预算', '快照', '旁路', '滚动', '光标', '帧循环'];
const word = () => WORDS[Math.floor(rnd() * WORDS.length)];
const sentence = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(word()); return a.join('') + '。'; };
const para = (n) => { const a = []; for (let i = 0; i < 3; i++) a.push(sentence(n)); return a.join(''); };
function aiText(i) {
  return ['## 第 ' + i + ' 轮的结论', para(18), para(16),
    '- 第一条：' + sentence(10), '- 第二条：**' + sentence(8) + '**',
    '| 项 | 值 | 说明 |\n| --- | --- | --- |\n| 渲染 | ' + Math.round(rnd() * 900) + 'ms | 整条重画 |',
    '```js\nfunction renderMessages(keepScroll) {\n  // ' + sentence(6) + '\n  return keepScroll;\n}\n```',
    '收尾一句：' + sentence(12)].join('\n\n');
}
const BASE = Date.now() - 86400 * 1000;
function makeSession(id, rounds) {
  const messages = [];
  for (let i = 1; i <= rounds; i++) {
    messages.push({ id: id + '-u' + i, role: 'user', content: '第 ' + i + ' 轮：' + para(10), createdAt: BASE + i * 2000 });
    messages.push({ id: id + '-a' + i, role: 'assistant', content: aiText(i), createdAt: BASE + i * 2000 + 800, model: 'startup-probe' });
  }
  return { id, title: '启动探针 ' + id + '（' + rounds + ' 轮）', messages, createdAt: BASE, updatedAt: BASE + rounds * 2000 };
}

// 档位：小（10 会话×10 轮）/ 中（60×30）/ 大（150×60）/ 特大（300×120，≈ 真库 133MB 量级）
// + 特大库落在最长会话（startupMode=last，量 messagesMs 的真实负载）。
// ⚠ 13.5MB 档全段 <250ms 不代表真库没事 —— 真库参照 133MB，外推必须实测到那个量级才算数。
const CASES = [
  { name: 'small', sessions: 10, rounds: 10, startupMode: 'new' },
  { name: 'medium', sessions: 60, rounds: 30, startupMode: 'new' },
  { name: 'large', sessions: 150, rounds: 60, startupMode: 'new' },
  { name: 'xlarge', sessions: 300, rounds: 120, startupMode: 'new' },
  { name: 'xlarge-last', sessions: 300, rounds: 120, startupMode: 'last' },
];

function buildStore(c) {
  const sessions = [];
  for (let i = 0; i < c.sessions; i++) sessions.push(makeSession('sp-' + c.name + '-' + i, c.rounds));
  return { version: 3, settings: { startupMode: c.startupMode, theme: 'system' }, sessions };
}

// 真实库只读参照：只 stat 体积 + 数会话/消息条数（JSON.parse 一次，不打印任何正文）。
function realStoreRef() {
  // sancho 优先（2026-12-15 目录改名），mini-chat 兜底 = 搬迁回退期/老机器
  const p = ['sancho', 'mini-chat'].map((n) => path.join(process.env.APPDATA || '', n, 'store.json'))
    .find((c) => fs.existsSync(c));
  try {
    const size = fs.statSync(p).size;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const ss = j.sessions || [];
    return { bytes: size, sessions: ss.length, messages: ss.reduce((n, s) => n + ((s.messages || []).length), 0) };
  } catch { return null; }
}

const results = [];
let anyFail = false;
for (const c of CASES) {
  const profile = path.join(ROOT, 'test', 'userdata-startup-' + c.name);
  const reportFile = path.join(ROOT, 'test', '_startup_report_' + c.name + '.json');
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(reportFile, { force: true }); } catch {}
  fs.mkdirSync(profile, { recursive: true });
  const storeObj = buildStore(c);
  const storeBytes = Buffer.byteLength(JSON.stringify(storeObj));
  fs.writeFileSync(path.join(profile, 'store.json'), JSON.stringify(storeObj), 'utf8');

  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  env.MINICHAT_E2E = path.join('test', 'startup-scenario.js');
  env.MINICHAT_E2E_REPORT = reportFile;
  const t0 = Date.now();
  const r = cp.spawnSync(electronPath, ['.', '--user-data-dir=' + profile], { cwd: ROOT, env, encoding: 'utf8', timeout: 120000 });
  const wall = Date.now() - t0;
  let report = null;
  try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')); } catch {}
  const ok = !r.error && r.status === 0 && report && report.ok === true && report.startup && !report.startup.error;
  if (!ok) anyFail = true;
  results.push({
    case: c.name, ok, wallMs: wall, storeBytes,
    startup: report && report.startup || null,
    renderer: report && report.renderer || null,
    error: ok ? null : (r.error ? r.error.message : (report && report.__e2eFail) || ('exit=' + r.status + '（报告残缺或场景失败）')),
    stderrTail: ok ? undefined : String(r.stderr || '').slice(-400),
  });
  if (!KEEP) {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(reportFile, { force: true }); } catch {}
  }
}

const ref = realStoreRef();
if (AS_JSON) {
  console.log(JSON.stringify({ realStoreRef: ref, results }, null, 2));
  process.exit(anyFail ? 1 : 0);
}

const mb = (b) => (b / 1048576).toFixed(1) + 'MB';
console.log('启动探针（合成库，形状=长文+表+代码块；本机此刻的表现，不是代码正确性）');
if (ref) console.log('真实库参照（只读）：' + mb(ref.bytes) + ' / ' + ref.sessions + ' 会话 / ' + ref.messages + ' 消息');
console.log('');
console.log('档位        库体积   墙钟   ready  storeInit  maint  bgMig  ipcReg  createWin  didLoad  getState  sidebar  messages  searchLocal');
for (const x of results) {
  if (!x.ok) { console.log(x.case.padEnd(11) + ' FAIL: ' + x.error); if (x.stderrTail) console.log('  stderr: ' + x.stderrTail); continue; }
  const s = x.startup, rr = x.renderer || {};
  const f = (v) => (v == null ? '?' : String(Math.round(v))).padStart(6);
  console.log(x.case.padEnd(11) + mb(x.storeBytes).padStart(8) + f(x.wallMs) + f(s.readyMs) + f(s.storeInitMs) + f(s.maintenanceMs) + f(s.bgMigrateStartMs) + f(s.ipcRegisterMs) + f(s.createWindowMs) + f(s.didFinishLoadMs) + f(rr.getStateMs) + f(rr.sidebarMs) + f(rr.messagesMs) + f(rr.searchLocalMs));
}
console.log('');
console.log('口径提醒：墙钟含 electron 二进制冷启动；ready 之后各段是主进程脚本起点起算。');
console.log('renderer 各段是注入时刻的**热路径**（boot 已跑过一遍），偏乐观；冷启动全貌看墙钟+didLoad。');
console.log('xlarge-last 的 messagesMs 才是「开机落在最长会话」的真实首画负载；new 档 ≈0 是预期（空草稿）。');
console.log('判词：看**与真库同量级**的那档（对照上方真实库参照）——storeInitMs / getStateMs / searchLocalMs');
console.log('      >500ms ⇒ 阶段 ③ 有实测收益可谈；全段 <200ms ⇒ 「启动卡」没有数据背书，继续不排期（照 2026-11-21 案底）。');
console.log('      maint（清副本/保存期限）在合成库上 ≈0 是预期：profile 里没有旧副本，真库上它可能不小。');
process.exit(anyFail ? 1 : 0);
