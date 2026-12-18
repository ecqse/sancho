// tools/hshift-probe.js — 跑 _scratch/hshift-probe.js 的壳（首开横移取证，2026-12）
// 手法照 tools/sw-probe.js：一次性 profile 起 electron，MINICHAT_E2E 注入场景脚本，收 E2E-REPORT。
// 只读：不碰真实 store（场景内存造会话跑完还原）。
// 跑法：node tools/hshift-probe.js [--keep]
'use strict';
const path = require('path');
const fs = require('fs');
const cp = require('child_process');
const electronPath = require('electron');
if (typeof electronPath !== 'string') {
  console.error('HSHIFT-PROBE-ERROR: 必须纯 node 跑：node tools/hshift-probe.js');
  process.exit(2);
}
const ROOT = path.join(__dirname, '..');
const KEEP = process.argv.includes('--keep');
const profile = path.join(ROOT, 'test', 'userdata-hshift');
const reportFile = path.join(ROOT, 'test', '_hshift_report.json');
try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
try { fs.rmSync(reportFile, { force: true }); } catch {}
const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;
env.MINICHAT_E2E = path.join('_scratch', 'hshift-probe.js');
env.MINICHAT_E2E_REPORT = reportFile;
const r = cp.spawnSync(electronPath, ['.', '--user-data-dir=' + profile], {
  cwd: ROOT, env, encoding: 'utf8', timeout: 120000,
});
if (r.error) { console.error('HSHIFT-PROBE-ERROR: 起不来 electron：' + r.error.message); process.exit(2); }
let report = null;
try { report = JSON.parse(fs.readFileSync(reportFile, 'utf8')); } catch {}
if (!report) {
  const m = /E2E-REPORT (\{[\s\S]*?\})\r?\n/.exec((r.stdout || '') + '\n');
  if (m) { try { report = JSON.parse(m[1]); } catch {} }
}
if (!report) {
  console.error('HSHIFT-PROBE-ERROR: 没拿到报告。exit=' + r.status);
  console.error('--- stdout 尾部 ---\n' + String(r.stdout || '').slice(-2000));
  console.error('--- stderr 尾部 ---\n' + String(r.stderr || '').slice(-1000));
  process.exit(2);
}
if (!KEEP) { try { fs.rmSync(profile, { recursive: true, force: true }); } catch {} }
console.log(JSON.stringify(report, null, 2));
// 判词：内容左缘（anchorAbsLeft）逐帧 range ≤1px = 无横移；>1px = 实锤，打印跳变帧。
const bad = [];
if (report.ok === false) bad.push('探针失败：' + report.error);
for (const [name, ph] of Object.entries(report.phases || {})) {
  if (ph && ph.anchor && ph.anchor.range > 1) {
    bad.push(name + ' 内容左缘横移 ' + ph.anchor.range + 'px（' + ph.anchor.first + '→' + ph.anchor.last + '）跳变帧=' + JSON.stringify(ph.jumps));
  }
}
console.log(bad.length ? '⛔ ' + bad.join('；') : '✅ 无横移：各阶段内容左缘 range ≤1px');
process.exit(bad.length ? 1 : 0);