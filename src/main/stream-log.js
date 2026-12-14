// stream-log.js — 开发期「谁停了谁」取证日志（默认开，打包版自动关）
//
// 为什么需要：Sancho 支持多会话并行流（state.streams 按 sessionId 各自一条）。但界面上
// 「两个对话同时停住」有三种成因，结果长得一模一样（spinner 停、消息标「已停止·内容不完整」）：
//   (a) 用户在某会话点了风车 —— 只该停那一个（stopChat 单点）；
//   (b) 应用被正常关闭 —— before-quit → chat().abortAll()，会一次性掐掉所有在途流；
//   (c) 主进程被外部强杀 —— restart.ps1 的 Stop-Process -Name electron 等，日志会直接断在半截。
// 静态代码读不出是哪一种，本模块把主进程侧的生命周期按时间线写进
//   <userData>/logs/streams.log，下次复现时对照时间戳即可判定。
//
// 纪律：只增不改、**旧卷永不覆盖**（到 512KB 封卷另起 .1/.2/…，审计资料永久保存）、绝不抛错
//（取证代码自己崩掉比没有更糟，全部 try/catch 吞掉）。
// 关掉：设 MINICHAT_STREAM_LOG=0；打包版（app.isPackaged）默认关；非 electron 环境（单测）静默。
const fs = require('fs');
const path = require('path');

let on = true;
let logDir = null;
try {
  const { app } = require('electron'); // 打包版/非 electron 下会拿到 undefined 或字符串
  if (!app || app.isPackaged) on = false;
  else logDir = path.join(app.getPath('userData'), 'logs');
} catch {
  on = false;
}
if (process.env.MINICHAT_STREAM_LOG === '0') on = false;

const LOG_FILE = logDir ? path.join(logDir, 'streams.log') : null;
const MAX_BYTES = 512 * 1024; // 超了封卷另起新卷（.1、.2、…），旧卷永不覆盖

/* 封卷：找第一个空卷号再挪（审计资料永久保存，2026-12 用户拍板）。
   旧实现 rename 到固定 .1 会覆盖上一份 —— 「只增不改」的纪律在轮转那一步破掉了。
   只认纯数字卷号；找不到空位（异常）就不挪、继续往当前文件追加（宁可长一点，不丢历史）。 */
function rotateIfBig(file) {
  if (fs.statSync(file).size <= MAX_BYTES) return;
  for (let n = 1; n < 100000; n++) {
    const target = file + '.' + n;
    if (!fs.existsSync(target)) { fs.renameSync(file, target); return; }
  }
}

function log(evt, detail) {
  if (!on || !LOG_FILE) return;
  try {
    fs.mkdirSync(logDir, { recursive: true });
    try { rotateIfBig(LOG_FILE); } catch {}
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} pid=${process.pid} ${evt}${detail ? ' ' + detail : ''}\n`);
  } catch {}
}

module.exports = { log, enabled: () => on, logPath: () => LOG_FILE };
