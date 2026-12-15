// userdata-migrate.js — userData 目录改名搬迁（mini-chat → sancho，2026-12-15 四修）
//
// 为什么单独成模块：main.js 顶层有 process.versions.electron 闸，纯 node 单测 require 不进去；
// 搬迁逻辑必须能被单测用**假 appData 目录**实测全部分支（三修就是没测「有残留」翻的车）。
// 本模块零 Electron 依赖：appData 路径由调用方传入，日志走可选 log/warn 回调。
//
// 案底（三次翻车，规则全是从里面长出来的）：
//   一修（12-04）：复制迁移 → 两个活库 + lockfile 互斥 + WAL 搬丢。规则：**绝不复制，只 renameSync**
//     （同分区原子改名，WAL/SHM 跟着目录走，任何时刻只有一个库）。
//   二修（12-04）：钉死 mini-chat 保平安。
//   三修（12-15）：「sancho 不存在才 rename」→ 一修留下的残留目录（24KB 空 store.db）骗过判定，
//     开发版钉进空库，用户看到「什么都没有了」。规则：**目标存在必须显式分类**（空壳→挪走备份；
//     疑似真库→停手），且**搬完验指纹**（store.db / store.json 字节数逐一相等），不能只看目录存在。
//
// 分类规则（保守，宁可停手交给人，绝不自动并库/覆盖）：
//   · 目标不存在 → 直接搬。
//   · 目标是空壳（store.json 无会话；store.db 无会话行且 meta 无 sessionsEnc 密文）→ 改名挪走
//     （sancho.residual-<时间戳>，不删），再搬真库。判不出（db 打不开/表都没有）→ 一律当疑似真库。
//   · 目标疑似有真数据 → 停手，本次沿用源目录并打日志，交给人处理（并库要处理行冲突，是另一件事）。
//   · 源不存在 → 目标在就用目标（新装/已搬过），都不在就用目标（首次启动，Electron 会自建）。
//   · rename 抛错（被占用等）→ 本次退回源目录，下次启动再试；绝不硬搬、绝不复制兜底。
'use strict';
const fs = require('fs');
const path = require('path');

// 真库指纹文件：搬迁前后字节数必须逐一相等（存在哪个验哪个；一个都没有 = 空库，无从验，放行）
const FINGERPRINT_FILES = ['store.db', 'store.json'];

function sizeOf(p) {
  try { return fs.statSync(p).size; } catch { return null; }
}

function fingerprint(dir) {
  const out = {};
  for (const name of FINGERPRINT_FILES) {
    const s = sizeOf(path.join(dir, name));
    if (s !== null) out[name] = s;
  }
  return out;
}

// store.json 里有没有会话（含加密态 sessionsEnc —— 密文也是数据，不能当空壳）
function jsonHasData(file) {
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return true; } // 读不动/解析不了 → 保守当真库
  if (!j || typeof j !== 'object') return true;
  if (typeof j.sessionsEnc === 'string' && j.sessionsEnc) return true;
  return Array.isArray(j.sessions) && j.sessions.length > 0;
}

// store.db 是不是空壳。返回 true=确认空壳 / false=有数据或判不出（一律保守）。
// 只读打开（readonly），绝不写用户库；表结构对齐 store-db.js（meta/settings/sessions）。
function dbIsShell(file) {
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    // 连表都没有 = 不是本应用的库（别的软件残留/损坏文件）→ 不敢当空壳，停手交给人
    if (!tables.includes('sessions') || !tables.includes('meta')) return false;
    const n = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
    if (n > 0) return false;
    // 加密态：sessions 表空但 meta.sessionsEnc 存整份密文 —— 那是全部历史，不是空壳
    const enc = db.prepare("SELECT v FROM meta WHERE k='sessionsEnc'").get();
    if (enc && enc.v) return false;
    return true;
  } catch { return false; } // 打不开/查不动 → 保守
  finally { try { if (db) db.close(); } catch {} }
}

// target 目录分类：'shell'（确认空壳，可挪走）/ 'data'（疑似真库，停手）
function classifyTarget(target) {
  const json = path.join(target, 'store.json');
  if (fs.existsSync(json) && jsonHasData(json)) return 'data';
  const db = path.join(target, 'store.db');
  if (fs.existsSync(db) && !dbIsShell(db)) return 'data';
  return 'shell';
}

// 挪走空壳：改名备份不删（sancho.residual-<ISO 时间戳>；撞名再加序号）。失败抛错由调用方兜底。
function stashShell(appData, target) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let dst = path.join(appData, path.basename(target) + '.residual-' + stamp);
  for (let i = 2; fs.existsSync(dst); i++) dst = path.join(appData, path.basename(target) + '.residual-' + stamp + '-' + i);
  fs.renameSync(target, dst);
  return dst;
}

/**
 * 决定 userData 并（必要时）搬迁。返回最终 userData 路径。
 * opts: { appData, log?, warn? }；不抛错 —— 任何失败都退回一个能用的目录。
 */
function resolveUserData(opts) {
  const appData = opts.appData;
  const log = opts.log || (() => {});
  const warn = opts.warn || (() => {});
  const target = path.join(appData, 'sancho');
  const legacy = path.join(appData, 'mini-chat');

  const hasTarget = fs.existsSync(target);
  const hasLegacy = fs.existsSync(legacy);
  if (!hasLegacy) return target; // 新装/已搬过：直接用 sancho（首次启动 Electron 自建）
  if (hasTarget && classifyTarget(target) === 'data') {
    warn('[userdata] ' + target + ' 里疑似有真数据（非空壳），不自动并库；本次沿用 ' + legacy + '，请人工处理');
    return legacy;
  }
  const before = fingerprint(legacy);
  try {
    if (hasTarget) {
      const dst = stashShell(appData, target);
      log('[userdata] 空壳残留已挪走备份：' + target + ' → ' + dst);
    }
    fs.renameSync(legacy, target); // 同分区原子改名：WAL/SHM 跟目录走，任何时刻只有一个库
  } catch (e) {
    warn('[userdata] 搬迁失败（' + (e && e.message) + '），本次沿用 ' + legacy + '，下次启动再试');
    return legacy;
  }
  // 验指纹：真库文件字节数逐一相等才算搬成；不等 = 出了不可解释的事，立刻搬回去
  const after = fingerprint(target);
  const ok = Object.keys(before).length === Object.keys(after).length &&
    Object.keys(before).every((k) => before[k] === after[k]);
  if (!ok) {
    warn('[userdata] 搬迁后指纹不符（前 ' + JSON.stringify(before) + ' / 后 ' + JSON.stringify(after) + '），回退');
    try { fs.renameSync(target, legacy); } catch (e) { warn('[userdata] 回退也失败：' + (e && e.message) + '（目录现状请人工核查）'); }
    return legacy;
  }
  log('[userdata] 数据目录已改名搬迁：' + legacy + ' → ' + target + '（指纹 ' + JSON.stringify(after) + '）');
  return target;
}

module.exports = { resolveUserData, classifyTarget, dbIsShell };