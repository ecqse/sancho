// tools/perf-probe.js — 量具：卡顿到底在哪儿（清单第 18 条「很多地方反应迟钝」）
//
// 为什么要有它：第 18 条原话是「指针从三角形到确认键有延迟」，但用户复述时是「不光指针，很多地方反应
// 迟钝」，还猜了一句「软件臃肿」。**「臃肿」不是判据** —— 这个仓的规矩是「先量再改」，所以先把
// 「迟钝」拆成可测的四条路径（全量重画 / 解析 / 侧栏 / 切会话），拿你自己的会话规模量一遍。
//
// 它做什么：起一个**一次性 profile** 的 electron 实例（`test/userdata-perf`），把 test/perf-scenario.js
// 注入渲染层，那份脚本在**内存**里造出 N 轮会话、量 5 条路径，然后把结果 JSON 打回来。本文件只负责
// 跑它 + 把数字排成表 + 给判词。**只读**：不碰真实 store.json（只读它数一下轮数当参照）、不改任何产品文件。
//
// 跑法：
//   node tools/perf-probe.js            # 表 + 判词
//   node tools/perf-probe.js --json     # 只有原始 JSON（给脚本吃）
//   node tools/perf-probe.js --keep     # 保留 test/userdata-perf（默认跑完删）
//
// 退出码：0 = 跑通且没超线；1 = 跑通但有超线（**有可感知卡顿**）；2 = 参数不认 / 跑不起来。
// 与 tools/fps-probe.js 同理，**刻意不进 `npm test`**：它量的是这台机器此刻的表现，不是代码的正确性，
// 放进套件等于给套件装一条「机器忙就红」的假红。
'use strict';
const path = require('path');
const fs = require('fs');
const cp = require('child_process');

const electronPath = require('electron'); // 纯 node 下这是**可执行文件路径字符串**（electron 的约定）
if (typeof electronPath !== 'string') {
  console.error('PERF-PROBE-ERROR: 本文件必须在**纯 node** 下跑（它会自己起 electron 子进程）：node tools/perf-probe.js');
  process.exit(2);
}

const ROOT = path.join(__dirname, '..');
const JANK_MS = 100;   // 一次离散动作（点一下 / 收尾重画）超过它 = 60fps 下 6 帧，看得见的卡
const HEAVY_MS = 50;   // 50ms 以上 = 3 帧，手感上已经「顿一下」

let AS_JSON = false, KEEP = false;
for (const a of process.argv.slice(2)) {
  if (a === '--json') AS_JSON = true;
  else if (a === '--keep') KEEP = true;
  else if (a === '--help' || a === '-h') {
    console.log('用法：node tools/perf-probe.js [--json] [--keep]');
    console.log('  --json  只打原始 JSON；--keep  保留 test/userdata-perf');
    console.log('  exit 0 = 没超线；1 = 有超线（可感知卡顿）；2 = 参数不认 / 跑不起来');
    process.exit(0);
  } else { console.error('不认的参数：' + a + '（只认 --json / --keep / --help）'); process.exit(2); }
}

// 真实会话库只读参照：拿「你实际最长的那条会话有多少轮」去查曲线，否则量出来的数字没有刻度。
// 只读、只数数（轮数/条数/标题），不打印任何正文。
function realStoreStats() {
  // sancho 优先（2026-12-15 目录改名），mini-chat 兜底 = 搬迁回退期/老机器
  const p = ['sancho', 'mini-chat'].map((n) => path.join(process.env.APPDATA || '', n, 'store.json'))
    .find((c) => fs.existsSync(c));
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const sessions = j.sessions || [];
    let maxRounds = 0, maxTitle = '', totalMsgs = 0;
    for (const s of sessions) {
      const msgs = s.messages || [];
      totalMsgs += msgs.length;
      const rounds = msgs.filter((m) => m.role === 'user').length;
      if (rounds > maxRounds) { maxRounds = rounds; maxTitle = String(s.title || '(无题)').slice(0, 24); }
    }
    return { sessions: sessions.length, totalMsgs, maxRounds, maxTitle };
  } catch { return null; }  // 没有/读不动都不算错：参照物而已
}

const profile = path.join(ROOT, 'test', 'userdata-perf');
const reportFile = path.join(ROOT, 'test', '_perf_report.json');
try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 被占用就原地用，不值得为它中断 */ }
try { fs.rmSync(reportFile, { force: true }); } catch { /* 同上 */ }

const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;              // 残留它会让 electron 退化成纯 node（fps-probe 里记过同一个坑）
env.MINICHAT_E2E = path.join('test', 'perf-scenario.js');
env.MINICHAT_E2E_REPORT = reportFile;         // 别覆盖 test/_e2e_report.json：那是真 e2e 的报告

const t0 = Date.now();
const r = cp.spawnSync(electronPath, ['.', '--user-data-dir=' + profile], {
  cwd: ROOT, env, encoding: 'utf8', timeout: 180000,
});
const wall = Date.now() - t0;
if (r.error) { console.error('PERF-PROBE-ERROR: 起不来 electron：' + r.error.message); process.exit(2); }

let report = null;
try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')); } catch { /* 下面按「没报告」处理 */ }
if (!report) {
  const m = /E2E-REPORT (\{[\s\S]*?\})\r?\n/.exec((r.stdout || '') + '\n');
  if (m) { try { report = JSON.parse(m[1]); } catch { /* 落空 */ } }
}
if (!report) {
  console.error('PERF-PROBE-ERROR: 没拿到报告。electron 退出码=' + r.status + '，耗时 ' + wall + 'ms');
  console.error('--- stdout 尾部 ---\n' + String(r.stdout || '').slice(-2000));
  console.error('--- stderr 尾部 ---\n' + String(r.stderr || '').slice(-1000));
  process.exit(2);
}
if (report.ok === false) {
  console.error('PERF-PROBE-ERROR: 探针自己失败：' + (report.error || report.__e2eFail || '未知'));
  process.exit(2);
}

if (!KEEP) { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } }

const store = realStoreStats();
const lines = [];
const bad = [];
// 曲线：取「离你真实最长会话最近且不小于它」的那一行当判据（量具的刻度必须对着你自己的用法）
const targetRounds = store ? Math.max(store.maxRounds, 1) : 0;
let ref = report.curves[report.curves.length - 1];
for (const c of report.curves) if (targetRounds && c.rounds >= targetRounds) { ref = c; break; }

lines.push('PERF-PROBE 环境：' + report.device.w + 'x' + report.device.h + ' @' + report.device.dpr + 'x，' + report.device.cores + ' 核');
lines.push('');
lines.push('① 整条重画 renderMessages()（离屏计时；含强制布局。首次/重画/收尾三种形状分开量，见探针注释）');
lines.push('   轮数   消息   节点数    首次(冷会话)   重画(无变化)   收尾(一条变了)   解析下界(逐条 marked+DOMPurify)');
for (const c of report.curves) {
  const worst = Math.max(c.firstMs, c.tailMs);
  const flag = worst > JANK_MS ? '  ← 超卡顿线' : worst > HEAVY_MS ? '  ← 偏重' : '';
  lines.push('   ' + String(c.rounds).padStart(4) + '  ' + String(c.messages).padStart(6) + '  ' +
    String(c.nodes).padStart(7) + '  ' + (c.firstMs + 'ms').padStart(12) + '  ' + (c.warmMs + 'ms').padStart(12) + '  ' +
    (c.tailMs + 'ms').padStart(14) + '  ' + (c.parseMs + 'ms').padStart(28) + flag);
}
lines.push('');
lines.push('② 侧栏 renderSidebar()          ③ 切会话 switchSession()（= 侧栏 + 全量重画 + 补绘，120 轮来回切）');
for (const k of Object.keys(report.sidebar)) {
  const s = report.sidebar[k];
  lines.push('   ' + String(k).padStart(4) + ' 条会话: ' + (s.totalMs + 'ms').padStart(8));
}
lines.push('   切到 120 轮会话: ' + report.switchMs.fwd + 'ms    切回: ' + report.switchMs.back + 'ms' +
  (report.switchMs.cold != null ? '    冷（切到没渲染过的）: ' + report.switchMs.cold + 'ms' : ''));
lines.push('');
lines.push('④ 滚动 40 次 scroll 事件（回底按钮那些监听）：共 ' + report.scroll.totalMs + 'ms，每次 ' + report.scroll.perEventMs + 'ms');
if (report.breakdown) {
  lines.push('');
  lines.push('⑤ 分解（warm 重画那点开销拆开看）');
  lines.push('   轮数/消息/节点         ' + report.breakdown.map((b) => String(b.rounds + '/' + b.messages + '/' + b.nodes).padStart(16)).join(''));
  const row = (label, key, unit) => lines.push('   ' + label.padEnd(22) + report.breakdown.map((b) => String(b[key] + (unit || 'ms')).padStart(16)).join(''));
  row('warm 重画(一条没变)', 'warmMs');
  row('  · nav 标题/收起按钮', 'navBtnMs');
  row('  · stringify 全部消息', 'stringifyMs');
  row('  · 空强制布局(地板价)', 'flushOnlyMs');
  row('旧写法第一行 innerHTML', 'htmlBlankMs');
  row('只搬节点(只挪不建)', 'moveOnlyMs');
}
lines.push('');
lines.push('判词（卡顿线 ' + JANK_MS + 'ms = 60fps 的 6 帧，偏重线 ' + HEAVY_MS + 'ms = 3 帧）：');

for (const c of report.curves) {
  if (c.firstMs > JANK_MS) bad.push('首次重画 ' + c.rounds + ' 轮 = ' + c.firstMs + 'ms（换会话/换内容，超卡顿线）');
  else if (c.firstMs > HEAVY_MS) bad.push('首次重画 ' + c.rounds + ' 轮 = ' + c.firstMs + 'ms（偏重）');
  if (c.tailMs > JANK_MS) bad.push('收尾重画 ' + c.rounds + ' 轮 = ' + c.tailMs + 'ms（回答说完那一刻，超卡顿线）');
  else if (c.tailMs > HEAVY_MS) bad.push('收尾重画 ' + c.rounds + ' 轮 = ' + c.tailMs + 'ms（偏重）');
}
if (report.switchMs.fwd > JANK_MS) bad.push('切会话（120 轮，热）= ' + report.switchMs.fwd + 'ms（超卡顿线）');
if (report.switchMs.cold != null && report.switchMs.cold > JANK_MS) bad.push('切会话（120 轮，冷）= ' + report.switchMs.cold + 'ms（超卡顿线）');
if (report.scroll.perEventMs > 8) bad.push('滚动每次 = ' + report.scroll.perEventMs + 'ms（>8ms 就可能掉帧）');

if (store) {
  lines.push('   参照：你的会话库 ' + store.sessions + ' 条会话 / ' + store.totalMsgs + ' 条消息，最长一条 ' +
    store.maxRounds + ' 轮（「' + store.maxTitle + '」）⇒ 对到曲线：首次 ' + ref.firstMs + 'ms / 重画 ' + ref.warmMs +
    'ms / 收尾 ' + ref.tailMs + 'ms');
}
lines.push('   ' + (bad.length ? '⛔ ' : '✅ ') + (bad.length
  ? '还有超线的点：' + bad.join('；')
  : '这个规模下没有超线的点（重画/收尾都已在 ' + HEAVY_MS + 'ms 以内）'));
if (ref.firstMs > JANK_MS) {
  lines.push('   ⇒ 首次渲染一条会话仍是 O(会话长度)（建整条 DOM + **一次整页布局**）。批次 33 已把节点缓存');
  lines.push('     做成「按会话留存」，所以**来回切**（热）只剩搬 + 布局；剩下的下界在 ⑤ 的 moveOnlyMs ——');
  lines.push('     那是「内容真变了、该重排就得重排」的价钱，再往下要走容器化 / 视口虚拟化（见陷阱 80）。');
}

if (AS_JSON) console.log(JSON.stringify(Object.assign({ wallMs: wall, store, refRounds: targetRounds, refRenderMs: ref.renderMs, overLine: bad }, report), null, 2));
else console.log(lines.join('\n'));

process.exit(bad.length ? 1 : 0);
