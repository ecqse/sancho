// tools/retention-disk-probe.js — e2e-retention.ps1 的「磁盘真源」探针（纯 node，node:sqlite 内置模块）
//
// 为什么需要它（2026-12 修）：ps1 原来拿 Get-Content 匹配 store.json 的字节判「会话删没删」。
// 但全新 profile 上启动后台迁移直接切 db 真源（main.js 的 startBackgroundMigration），JSON 分支
// 一次都没跑 —— store.json **从头就不存在**（实测 profile 里只有 store.db）。于是那五条磁盘断言
// 对着一个不存在的文件断言，全红，而产品其实是对的（进程内断言全绿）。
//
// 为什么不能改成「匹配 store.db 的字节」：SQLite 删行只标记空闲页，旧 payload 字节可能残留在
// 主文件/-wal 里 —— 字节匹配会把「已删」读成「还在」（假红）。必须走 SQL 查活行。
//
// 纪律：
//   · **只读打开**（readOnly:true）：探针绝不写用户的库；WAL 库只读打开需要 -shm 可读，e2e profile 满足。
//   · **查不到库 = 红**（exit 2 + 说原因）：不许静默返回「全 false」让 ps1 把「没测到」读成「删干净了」。
//   · 输出纯 ASCII 的 KEY=VALUE 行（ps1 按行解析；PS 5.1 的 GBK 解码坑同陷阱 13）。
//   · settings 行里的 retention 用 JSON.parse 取真值，不做正则猜格式。
// 用法：node tools/retention-disk-probe.js <userDataDir>
'use strict';
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
if (!dir) { console.log('PROBE-ERROR=no userDataDir argument'); process.exit(2); }
const dbPath = path.join(dir, 'store.db');
if (!fs.existsSync(dbPath)) { console.log('PROBE-ERROR=store.db missing (truth source absent)'); process.exit(2); }

let db;
try {
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(dbPath, { readOnly: true });
} catch (e) {
  console.log('PROBE-ERROR=open failed: ' + (e && e.message));
  process.exit(2);
}

try {
  const ids = db.prepare('SELECT id FROM sessions').all().map((r) => String(r.id));
  const has = (id) => ids.includes(id);
  // 布尔输出大写 True/False：与 ps1 侧 Write-Host 的 PowerShell 布尔串同款（Probe-Flag 匹配 '=True'）
  const tf = (b) => (b ? 'True' : 'False');
  let tier = '';
  try {
    const row = db.prepare('SELECT payload FROM settings WHERE id = 1').get();
    if (row && row.payload) tier = String((JSON.parse(row.payload) || {}).retention || '');
  } catch (e) { tier = 'PARSE-ERROR'; }
  const metaSource = (() => {
    try { const r = db.prepare("SELECT v FROM meta WHERE k = 'source'").get(); return r ? String(r.v) : ''; }
    catch (e) { return 'QUERY-ERROR'; }
  })();
  console.log('HAS-STALE=' + tf(has('stale-1')));
  console.log('HAS-FRESH=' + tf(has('fresh-1')));
  console.log('HAS-LONGLIVED=' + tf(has('longlived-1')));
  console.log('HAS-UNDATED=' + tf(has('undated-1')));
  console.log('TIER-7D=' + tf(tier === '7d'));
  console.log('ROW-COUNT=' + ids.length);
  console.log('META-SOURCE=' + metaSource);
  console.log('PROBE-OK');
} catch (e) {
  console.log('PROBE-ERROR=query failed: ' + (e && e.message));
  process.exitCode = 2;
} finally {
  try { db.close(); } catch (e) { /* 只读句柄关不掉也不影响已打印的事实 */ }
}
