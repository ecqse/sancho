// tools/typing-probe.js — 量具：「边流式边打字」的每键延迟（对照：无流打同样的字）
//
// 为什么另立一个壳而不并进 perf-probe：perf-probe 量的是**离散动作的成本**（best-of 取最小），
// 这里量的是**手感的分布**（p50/p90/max）——两种口径刻意不同，混在一张表里会互相污染判词。
//
// 它做什么：起一次性 profile 的 electron（test/userdata-typing），注入 test/typing-scenario.js，
// 那份脚本在内存里造会话 + 合成流（不走网络），逐键派发 input 事件量延迟，结果 JSON 打回来。
// **只读**：不碰真实 store.json、不改任何产品文件。
//
// 跑法：node tools/typing-probe.js [--json] [--keep]
// 退出码：0 = 跑通且流式 p90 未超线；1 = 跑通但超线（打字被流式拖慢到可感知）；2 = 跑不起来。
// 刻意不进 npm test（同 perf-probe：量的是这台机器此刻的表现，不是代码正确性）。
'use strict';
const path = require('path');
const fs = require('fs');
const cp = require('child_process');

const electronPath = require('electron');
if (typeof electronPath !== 'string') {
  console.error('TYPING-PROBE-ERROR: 必须在纯 node 下跑：node tools/typing-probe.js');
  process.exit(2);
}

const ROOT = path.join(__dirname, '..');
const P90_LINE = 50;  // 每键 p90 超 50ms = 3 帧，手感上「顿」
const MAX_LINE = 100; // 单键超 100ms = 6 帧，看得见的卡

let AS_JSON = false, KEEP = false;
for (const a of process.argv.slice(2)) {
  if (a === '--json') AS_JSON = true;
  else if (a === '--keep') KEEP = true;
  else { console.error('不认的参数：' + a + '（只认 --json / --keep）'); process.exit(2); }
}

const profile = path.join(ROOT, 'test', 'userdata-typing');
const reportFile = path.join(ROOT, 'test', '_typing_report.json');
try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 被占用就原地用 */ }
try { fs.rmSync(reportFile, { force: true }); } catch { /* 同上 */ }

const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;
env.MINICHAT_E2E = path.join('test', 'typing-scenario.js');
env.MINICHAT_E2E_REPORT = reportFile;

const t0 = Date.now();
const r = cp.spawnSync(electronPath, ['.', '--user-data-dir=' + profile], {
  cwd: ROOT, env, encoding: 'utf8', timeout: 180000,
});
const wall = Date.now() - t0;
if (r.error) { console.error('TYPING-PROBE-ERROR: 起不来 electron：' + r.error.message); process.exit(2); }

let report = null;
try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')); } catch { /* 下面按没报告处理 */ }
if (!report) {
  const m = /E2E-REPORT (\{[\s\S]*?\})\r?\n/.exec((r.stdout || '') + '\n');
  if (m) { try { report = JSON.parse(m[1]); } catch { /* 落空 */ } }
}
if (!report) {
  console.error('TYPING-PROBE-ERROR: 没拿到报告。electron 退出码=' + r.status + '，耗时 ' + wall + 'ms');
  console.error('--- stdout 尾部 ---\n' + String(r.stdout || '').slice(-2000));
  console.error('--- stderr 尾部 ---\n' + String(r.stderr || '').slice(-1000));
  process.exit(2);
}
if (report.ok === false) {
  console.error('TYPING-PROBE-ERROR: 探针自己失败：' + (report.error || '未知'));
  process.exit(2);
}
if (!KEEP) { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 删不掉不影响结论 */ } }

const lines = [];
const bad = [];
lines.push('TYPING-PROBE 环境：' + report.device.w + 'x' + report.device.h + ' @' + report.device.dpr + 'x，' +
  report.device.cores + ' 核，vis=' + report.device.vis + (report.winOnScreen === false ? '（⚠ 窗口不在屏上，rAF 可能被限速，数字作废）' : ''));
lines.push('');
lines.push('每键延迟 = input 派发 → 下一次 rAF（含同帧流式渲染 + 排队）；帧间隔 = 相邻两次 rAF 之差');
lines.push('  历史轮数   节点数   流式 p50/p90/max        无流 p50/p90/max        流式帧间隔 p90   监听器同步成本 p90');
for (const c of report.cases) {
  const s = c.streaming.keys, i = c.idle.keys;
  lines.push('  ' + String(c.rounds).padStart(6) + '  ' + String(c.historyNodes).padStart(7) +
    ('  ' + s.p50 + '/' + s.p90 + '/' + s.max + 'ms').padEnd(24) +
    ('  ' + i.p50 + '/' + i.p90 + '/' + i.max + 'ms').padEnd(24) +
    String(c.streaming.frameGap.p90 + 'ms').padStart(10) +
    String(c.streaming.handlerMs.p90 + 'ms').padStart(16));
  if (report.winOnScreen !== false) {
    if (s.p90 > P90_LINE) bad.push(c.rounds + ' 轮流式中每键 p90=' + s.p90 + 'ms（超 ' + P90_LINE + 'ms 线）');
    if (s.max > MAX_LINE) bad.push(c.rounds + ' 轮流式中单键 max=' + s.max + 'ms（超 ' + MAX_LINE + 'ms 线）');
  }
}
lines.push('');
for (const c of report.cases) {
  const lt = c.streamingLongTasks || [];
  lines.push('  ' + c.rounds + ' 轮：流式窗口 longtask ' + lt.length + ' 次' + (lt.length ? '（最长 ' + Math.max(...lt) + 'ms）' : '') +
    '；无流窗口 ' + (c.idleLongTasks || []).length + ' 次；流到 ' + c.shownAtEnd + '/' + c.streamChars + ' 字');
}
lines.push('');
lines.push('判词（p90 线 ' + P90_LINE + 'ms = 3 帧；单键线 ' + MAX_LINE + 'ms = 6 帧）：');
lines.push('  ' + (bad.length ? '⛔ ' + bad.join('；') : '✅ 流式中打字未超线（p90 ≤ ' + P90_LINE + 'ms 且 max ≤ ' + MAX_LINE + 'ms）'));
if (report.winOnScreen === false) lines.push('  ⚠ 本次窗口不在屏上：只记事实不下判词（同 check-e2e 的环境红纪律）');

if (AS_JSON) console.log(JSON.stringify(Object.assign({ wallMs: wall, overLine: bad }, report), null, 2));
else console.log(lines.join('\n'));

process.exit(bad.length ? 1 : 0);
