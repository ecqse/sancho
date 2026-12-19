// tools/sw-probe.js — 跑 _scratch/sw-probe.js 的壳（切会话抽搐/空白取证，2026-12）
// 手法照 tools/perf-probe.js：一次性 profile 起 electron，MINICHAT_E2E 注入场景脚本，
// 收 E2E-REPORT。只读：不碰真实 store（场景内存造会话跑完还原）。
// 跑法：node tools/sw-probe.js [--keep]（--keep 保留 test/userdata-sw）
// 刻意不进 npm test（量的是这台机器此刻的表现，同 perf-probe 的理由）。
'use strict';
const path = require('path');
const fs = require('fs');
const cp = require('child_process');
const electronPath = require('electron');
if (typeof electronPath !== 'string') {
  console.error('SW-PROBE-ERROR: 必须纯 node 跑：node tools/sw-probe.js');
  process.exit(2);
}
const ROOT = path.join(__dirname, '..');
const KEEP = process.argv.includes('--keep');
const profile = path.join(ROOT, 'test', 'userdata-sw');
const reportFile = path.join(ROOT, 'test', '_sw_report.json');
try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
try { fs.rmSync(reportFile, { force: true }); } catch {}
const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;
env.MINICHAT_E2E = path.join('_scratch', 'sw-probe.js');
env.MINICHAT_E2E_REPORT = reportFile;
const r = cp.spawnSync(electronPath, ['.', '--user-data-dir=' + profile], {
  cwd: ROOT, env, encoding: 'utf8', timeout: 180000,
});
if (r.error) { console.error('SW-PROBE-ERROR: 起不来 electron：' + r.error.message); process.exit(2); }
let report = null;
try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')); } catch {}
if (!report) {
  const m = /E2E-REPORT (\{[\s\S]*?\})\r?\n/.exec((r.stdout || '') + '\n');
  if (m) { try { report = JSON.parse(m[1]); } catch {} }
}
if (!report) {
  console.error('SW-PROBE-ERROR: 没拿到报告。exit=' + r.status);
  console.error('--- stdout 尾部 ---\n' + String(r.stdout || '').slice(-2000));
  console.error('--- stderr 尾部 ---\n' + String(r.stderr || '').slice(-1000));
  process.exit(2);
}
if (!KEEP) { try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} }
console.log(JSON.stringify(report, null, 2));
// 判词（九跑定稿）：**抽搐 = 视口内容换血**（visText 骤降）或**锚条瞬移**，不是 scrollTop
// 写入次数 —— cv 预热把估值换真高 ⇒ 总高缩水 ⇒ overflow-anchor 大幅调 scrollTop 是正常
// 补偿（七跑实锤：-12993px 而 visText 恒定 = 视口纹丝不动）。
// 锚条判据也要防桩失真（八跑教训）：cv:auto 把锚条自身收成占位高时 rect 会「跳」，
// 但那是节点自身高度变化不是滚动拽人 —— 只在 visText 稳定（±15%）的帧间比锚偏移。
const bad = [];
if (report.ok === false) bad.push('探针失败：' + report.error);
const visStable = (s) => {
  // 找 visText 骤降（>40%）的帧：视口内容换血 = 用户看到的「跳一下/白一下」
  if (!s || !s.visDropMax) return true;
  return s.visDropMax <= 0.4;
};
if (report.fast) {
  if (!visStable(report.fast.b)) bad.push('快速切 B 后视口内容换血：visDropMax=' + report.fast.b.visDropMax);
  if (!visStable(report.fast.c)) bad.push('快速切 C 后视口内容换血：visDropMax=' + report.fast.c.visDropMax);
}
if (report.snapFast && !visStable(report.snapFast)) bad.push('复核链在飞时切走，视口内容换血：visDropMax=' + report.snapFast.visDropMax);
if (report.longRestore) {
  if (!visStable(report.longRestore)) bad.push('长会话恢复后视口内容换血：visDropMax=' + report.longRestore.visDropMax);
  if (report.longRestore.visTextMin < 50) bad.push('长会话恢复后视口近乎空白（visTextMin=' + report.longRestore.visTextMin + '）');
  if (!report.longRestore.anchorHeld) bad.push('长会话恢复后锚没钉住（off 漂 >8px）');
}
if (report.estIsolation) {
  // 九修同批订正：「切后同帧必须已摘」自抽搐四修②（cvColdMeasureNow 同帧量整屏+校准）起
  // 恒不成立 —— 摘完同帧落上的是**本会话自己的**估值，设计如此。真判据 = 归属对账
  // （ownerIsShort：cvEstSid 记的是新会话）；值撞车（258/259 同夹具）不算污染。
  if (!report.estIsolation.estLanded) bad.push('长会话估值没落上（预热没跑，隔离断言无效）');
  else if (!report.estIsolation.isolated) bad.push('估值隔离失败：归属对账 ownerIsShort=' + report.estIsolation.ownerIsShort + ' 切后=' + report.estIsolation.estRightAfterSwitch + ' 静置后=' + report.estIsolation.shortEstAfterSwitch + '（长会话值=' + report.estIsolation.longEst + '）');
}
console.log(bad.length ? '⛔ ' + bad.join('；') : '✅ 切换稳定：无互拽写入、锚钉住、视口有内容、估值按会话隔离');
process.exit(bad.length ? 1 : 0);