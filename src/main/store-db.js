// store-db.js — SQLite 影子库（迁移阶段 1：双写影子，零风险攒信心）
//
// 定位（务必先读这一段再改）：
//   · 本阶段 store.json 仍是**唯一真源**。store.db 只是它的影子：saveNow 成功落盘 JSON 之后，
//     把**同一份** diskPayload 副本（已过「临时会话过滤 → 掩码 → 加密」三件套）镜像进来。
//   · 影子写失败**绝不影响主路径**：只记 lastShadowError + 可选诊断回调，saveNow 照常返回 true。
//     理由与 fresh.js 的失败回滚同源——影子是「攒信心」用的，不是运行前提；它坏了不该把用户的保存带走。
//   · 不重算 diskPayload（陷阱 32：两把尺）。store.js 把它算好的 out 递进来，本模块只负责拆行落库。
//     这样「掩码/加密/临时会话过滤」永远只有一份实现，影子与 JSON 逐字节同源。
//
// 引擎：Electron 44 内置 Node 24 的 node:sqlite（DatabaseSync），零新依赖（探针 test/_probe-sqlite.js 实测）。
//   纯 node 24 同样可用 ⇒ 单测不需要 Electron。API 只用最稳的子集：DatabaseSync / prepare / exec / close。
//
// 形状（与 docs/sqlite-migration-plan.md 第三节一致）：
//   meta(k,v)            —— version / sessionsEnc（加密态时整份密文原样存这里）
//   settings(id=1,payload) —— 2.5KB 整存整取
//   sessions(id,ord,payload) —— 每会话一行 JSON（刻意不拆消息级：收益边际、迁移风险翻倍）
//   PRAGMA journal_mode=WAL —— 崩溃安全交给 SQLite；失败回落 DELETE 并记诊断（不静默）。
//
// 锁定态语义（与 store.js 逐字对齐）：sessionsLocked 时 store.js 的 saveNow 根本不写（提前 return false），
//   所以影子也不会被调到。万一被调到（防御），payload.sessions 为空 + sessionsEnc 有值 →
//   清空 sessions 表、把密文存进 meta，绝不把空数组当成「用户没有历史」落库。
'use strict';
const fs = require('fs');
const path = require('path');

const SHADOW_VERSION = 1; // 影子库自己的 schema 版本（与 store.json 的 version 无关）

let db = null;
let dbPath = '';
let lastShadowError = '';
let diag = null;          // 可选诊断回调 (msg) => void；不接 console，避免污染测试输出
let journalMode = '';     // 实际生效的日志模式（wal / delete），供诊断与测试读

function setDiag(fn) { diag = typeof fn === 'function' ? fn : null; }
function note(msg) { try { if (diag) diag(msg); } catch {} }

// 打开（或复用）影子库。失败返回 false 并记 lastShadowError，绝不抛到调用方。
function open(userDataDir) {
  try {
    if (db && dbPath === path.join(userDataDir, 'store.db')) return true;
    close(); // 换目录（测试里多个临时 userData）先关旧的
    const { DatabaseSync } = require('node:sqlite');
    dbPath = path.join(userDataDir, 'store.db');
    db = new DatabaseSync(dbPath);
    // WAL：崩溃安全 + 读写不互锁。个别环境（同步盘/杀毒锁文件）可能拒绝 → 回落 DELETE，记诊断不静默。
    try {
      db.exec('PRAGMA journal_mode = WAL');
      journalMode = (db.prepare('PRAGMA journal_mode').get() || {}).journal_mode || '';
    } catch (e) {
      journalMode = 'delete';
      note('WAL 不可用，回落 DELETE：' + (e && e.message));
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta     (k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, ord INTEGER, payload TEXT);
    `);
    /* 阶段④（2026-12-01）：会话元数据列（title/createdAt/updatedAt/pinned/mode/readOnly/ephemeral）。
       为什么加列：启动只读摘要（readRowMeta）不拉 payload，侧栏要画的标题/排序时间/徽标
       必须从列里来 —— 没有它们，占位行只能显示「新对话」，置顶/学习徽标全丢（屏上撒谎）。
       老库没有这几列 → ALTER 补上（默认值），metaFilled=0：读端见 0 走整库老路，
       下一次全量写（importAll/mirror/upsertRow）自然把列填上并置 1，再下次启动才走懒路。
       纪律：列是 payload 的**派生副本**（写入口同一处拆出来），读端只在 metaFilled=1 时信它。 */
    try {
      const cols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
      const wantCols = [
        ['title', "TEXT NOT NULL DEFAULT ''"], ['createdAt', 'INTEGER NOT NULL DEFAULT 0'],
        ['updatedAt', 'INTEGER NOT NULL DEFAULT 0'], ['pinned', 'INTEGER NOT NULL DEFAULT 0'],
        ['mode', "TEXT NOT NULL DEFAULT ''"], ['readOnly', 'INTEGER NOT NULL DEFAULT 0'],
        ['ephemeral', 'INTEGER NOT NULL DEFAULT 0'], ['titleAuto', 'INTEGER NOT NULL DEFAULT 1'],
        ['trustEdits', 'INTEGER NOT NULL DEFAULT 0'], ['systemPrompt', "TEXT NOT NULL DEFAULT ''"],
        // 会话级接口绑定（2026-12 A 方案）：空串 = 跟随全局激活项（老会话零迁移，行为逐字节同旧）。
        // 必须是列：懒路占位行只从列构造元数据，不进列的键在占位行上不存在 —— 「读盘看得见、
        // 聊天时读不到」（同 trustedScripts 那个真 bug 的形状）。绑定是元数据不是正文，进列名正言顺。
        ['providerId', "TEXT NOT NULL DEFAULT ''"],
        // 2026-12「开设置慢」第三刀：消息条数派生列。老库补列默认 -1（未知）——
        // statsLite 见 -1 回落整库老路；下一次任何整库写/单行写自然填上真值（metaOf 同一处拆）。
        ['msgCount', 'INTEGER NOT NULL DEFAULT -1'],
      ];
      let added = false;
      for (const [name, decl] of wantCols) {
        if (cols.includes(name)) continue;
        db.exec('ALTER TABLE sessions ADD COLUMN ' + name + ' ' + decl);
        added = true;
      }
      if (added) db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('metaFilled', '0');
      /* 事故修复（2026-12「关客户端丢标题」）：payloadValid 列 = 「这行 payload 是完整真行」的标记。
         为什么需要它：upsertRow 的密文/脏 payload 分支只写 id/ord/payload 三列，其余列走 DEFAULT
         （title=''、时间戳 0），而 INSERT OR REPLACE 把旧行整行换掉 —— 元数据列被清零，
         metaFilled 却仍是 1，下次启动懒路照信空列 → 侧栏全变「新对话」、retention 拿 0 当年龄。
         老库没有这列 → 补上并默认 1（历史行都是整库写出来的完整 payload，如实）；
         新写入的行由 upsertRow 显式给值（m!==null → 1，否则 0）。
         读端（store.js loadFromDb）见任何一行 0 → 整库老路，从 payload 读真行，不信列。 */
      if (!cols.includes('payloadValid')) {
        db.exec('ALTER TABLE sessions ADD COLUMN payloadValid INTEGER NOT NULL DEFAULT 1');
      }
    } catch (e) { note('meta 列补齐失败（读端走整库老路）：' + (e && e.message)); }
    db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('version', String(SHADOW_VERSION));
    try { fs.chmodSync(dbPath, 0o600); } catch {} // 与 store.json 同一条 0600 纪律（Windows 忽略）
    lastShadowError = '';
    return true;
  } catch (e) {
    lastShadowError = '影子库打开失败：' + (e && e.message);
    note(lastShadowError);
    db = null;
    return false;
  }
}

function close() {
  if (!db) return;
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {} // 退出前把 -wal 收进主库
  try { db.close(); } catch {}
  db = null;
}

/* 把 store.js 算好的 diskPayload 副本镜像进影子库。
   payload 形状 = { version, settings, sessions:[...], sessionsEnc?:string }（已掩码/加密）。
   全程一个事务：要么整份镜像成功，要么一行不动（绝不落半份）。
   返回 true/false；失败记 lastShadowError，调用方（saveNow）忽略它。 */
function mirror(payload) {
  if (!db) { lastShadowError = '影子库未打开'; return false; }
  if (!payload || typeof payload !== 'object') { lastShadowError = '影子镜像收到非法 payload'; return false; }
  try {
    const sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
    const enc = typeof payload.sessionsEnc === 'string' ? payload.sessionsEnc : '';
    db.exec('BEGIN');
    try {
      // settings：整存整取（含已加密的密钥字段，与 JSON 同源）
      db.prepare('INSERT OR REPLACE INTO settings (id, payload) VALUES (1, ?)')
        .run(JSON.stringify(payload.settings || {}));
      // sessions：全量替换（影子阶段图简单与正确；增量行写是阶段 2 的事）。
      // 加密态：sessions 为空 + enc 有值 → 清表 + 密文进 meta（与 store.js 锁定/加密语义对齐）。
      db.exec('DELETE FROM sessions');
      const ins = db.prepare(UPSERT_SQL);
      sessions.forEach((s, i) => {
        if (!s || typeof s !== 'object' || !s.id) return; // 与 diskPayload 的临时会话过滤同源：脏行不落
        const healed = mergeMetaFromDisk(s.id, s); // v4 合并闸：影子也不许把元数据写没
        ins.run(String(s.id), i, JSON.stringify(healed), ...metaOf(healed));
      });
      const setMeta = db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)');
      setMeta.run('metaFilled', '1'); // 阶段④：影子全量写同样填齐元数据列
      setMeta.run('sessionsEnc', enc);
      setMeta.run('encMode', ''); // 同 importAll：影子写的是明文行，残留的 per-session 会让下次启动误判成密文库而整库锁定
      setMeta.run('sessionCount', String(sessions.length));
      setMeta.run('mirroredAt', String(Date.now()));
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
    lastShadowError = '';
    return true;
  } catch (e) {
    lastShadowError = '影子镜像失败：' + (e && e.message);
    note(lastShadowError);
    return false;
  }
}

/* 读回影子库（对账用，test-store-db 拿它与 JSON 逐会话比）。返回 { settings, sessions, sessionsEnc }。
   未打开/读失败返回 null。这是只读路径，不写任何东西。 */
function readBack() {
  if (!db) return null;
  try {
    const srow = db.prepare('SELECT payload FROM settings WHERE id = 1').get();
    const rows = db.prepare('SELECT id, ord, payload FROM sessions ORDER BY ord').all();
    const encRow = db.prepare("SELECT v FROM meta WHERE k = 'sessionsEnc'").get();
    return {
      settings: srow ? JSON.parse(srow.payload) : {},
      sessions: rows.map((r) => JSON.parse(r.payload)),
      sessionsEnc: encRow ? encRow.v : '',
    };
  } catch (e) {
    lastShadowError = '影子读回失败：' + (e && e.message);
    return null;
  }
}

function isOpen() { return !!db; }
function lastError() { return lastShadowError; }
function mode() { return journalMode; }
function file() { return dbPath; }

/* ===================== 阶段 ②a：切真源（未加密路径）的原语 =====================
   与 mirror 的区别：mirror 是「整份替换」的影子写法（阶段 1）；下面这些是**单行**写法，
   供热路径只写一条会话（6ms 级，不再整库 diskPayload）。全部走同一个 db 句柄、同一套表。
   纪律不变：调用方（store.js）递进来的 payload 必须**已过三件套**，本模块不重算掩码/加密。 */

// meta 读写（source 开关 / migrated 标记 / sessionCount 等）。getMeta 缺键返回 ''。
function setMeta(k, v) {
  if (!db) return false;
  try { db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run(String(k), String(v)); return true; }
  catch (e) { lastShadowError = 'setMeta 失败：' + (e && e.message); return false; }
}
function getMeta(k) {
  if (!db) return '';
  try { const r = db.prepare('SELECT v FROM meta WHERE k = ?').get(String(k)); return r ? r.v : ''; }
  catch { return ''; }
}

// 单行 upsert（ord 由调用方给 = 该会话在数组里的下标）。payload 是**单条会话**的 JSON 字符串（已掩码）。
/* 阶段④：元数据列从 payload 拆（同一份已掩码 JSON，不另造第二把尺）。
   拆失败（payload 不是对象 JSON）不阻断行写 —— 列留旧值 + metaFilled 置 0，读端回落整库老路。 */
/* 元数据列覆盖的会话级标量键（顺序 = metaOf 返回数组的顺序 = UPSERT_SQL 的列序）。
   阶段④：store.js 的 materialize 合并要靠它区分「列如实代表的字段」与「列没覆盖的字段」——
   前者内存说了算（含**删除**：用户清除提示词走 delete sess.systemPrompt），后者缺则从盘上补。
   清单只有这一份（与 metaOf/UPSERT_SQL 同处），别在 store.js 抄第二遍（陷阱 32）。 */
const META_KEYS = ['title', 'createdAt', 'updatedAt', 'pinned', 'mode', 'readOnly', 'ephemeral', 'titleAuto', 'trustEdits', 'systemPrompt', 'providerId'];
function metaOf(s) {
  return [
    String((s && s.title) || ''),
    Number(s && s.createdAt) || 0,
    Number(s && s.updatedAt) || 0,
    s && s.pinned ? 1 : 0,
    String((s && s.mode) || ''),
    s && s.readOnly ? 1 : 0,
    s && s.ephemeral ? 1 : 0,
    s && s.titleAuto === false ? 0 : 1,
    s && s.trustEdits ? 1 : 0,
    String((s && s.systemPrompt) || ''),
    String((s && s.providerId) || ''), // 会话绑定的接口 id（空 = 跟随全局激活项）
    // 消息条数（2026-12「开设置慢」第三刀）：payload 的派生列，供 statsLite 不拉正文报总览数字。
    // 拆不出（messages 不是数组 = 密文/脏 payload）记 -1「未知」，读端见 -1 回落整库老路。
    // ⚠ 不进 META_KEYS：那份清单是 materialize「列键以内存为准」的判据，msgCount 只是统计副本。
    (s && Array.isArray(s.messages)) ? s.messages.length : -1,
  ];
}
/* 事故修复 v4（2026-12「关客户端丢标题」第三形态·底层合并闸）：
   上层闸（upsertSession 拒骨架 / ipc notSkeleton / 读端 hasBlankMetaRows）都防不住
   「flush 的 importAll 把骨架写进 payload」——因为 importAll 不验骨架，且 materializeSession
   对「空列启动的占位行」只补正文不补列键（列键以内存为准，内存是 ''/0/0）→ 写出的 payload
   就是「正文在 + title:''/0/0」。读端闸只能防「列空但 payload 好」，防不了「payload 也空」。
   所以闸必须下沉到**最底层写入口**：任何要落盘的会话，若「有正文却空标题/零时间戳」，
   拿盘上同 id 已有的真元数据补回（正文以递进来的为准）。盘上无同 id = 新会话，无旧值可补，
   原样返回（上层闸负责拒收新会话骨架）。
   纪律：只补「递进来为空/0 而盘上有值」的字段；盘上也为空则不补（不编值）。 */
function mergeMetaFromDisk(id, obj, oldMetaSnapshot) {
  if (!db || !obj || typeof obj !== 'object') return obj;
  const msgs = Array.isArray(obj.messages) ? obj.messages : [];
  if (!msgs.length) return obj; // 空会话不在此列（合法形状；空正文覆盖真行由 upsertRow 另一闸拒）
  const hasTitle = String(obj.title || '').trim().length > 0;
  const hasC = Number(obj.createdAt) > 0;
  const hasU = Number(obj.updatedAt) > 0;
  if (hasTitle && hasC && hasU) return obj; // 元数据齐全：零开销直通
  let old = null;
  if (oldMetaSnapshot) { old = oldMetaSnapshot.get(String(id)) || null; }
  else { try { const r = db.prepare('SELECT payload FROM sessions WHERE id = ?').get(String(id)); if (r) old = JSON.parse(r.payload); } catch { old = null; } }
  if (!old || typeof old !== 'object') old = null; // 新会话/盘上无行：没有旧值可抄
  if (old) {
    if (!hasTitle && String(old.title || '').trim()) obj.title = old.title;
    if (!hasC && Number(old.createdAt) > 0) obj.createdAt = old.createdAt;
    if (!hasU && Number(old.updatedAt) > 0) obj.updatedAt = old.updatedAt;
    // 其余标量：递进来缺失（undefined）而盘上有 → 补（与 materialize「缺则补」同纪律；不夺已有）
    for (const k of ['pinned', 'mode', 'readOnly', 'titleAuto', 'trustEdits', 'systemPrompt', 'providerId']) {
      if (obj[k] === undefined && old[k] !== undefined) obj[k] = old[k];
    }
  }
  /* v4c 兜底推导：盘上也没有真元数据（事故已把 payload 写成骨架 / 全新行）时，
     从**正文自带的事实**推 —— 消息有 createdAt、首条用户消息有文字，这不是编值。
     没有这一步，「盘上已是骨架」的库会永远修不好：合并闸抄不到旧值 → 骨架原样写回 → 下次更骨架。
     标题规则与渲染层 makeTitle 同形（首条用户消息前 20 字 + …，见 app.js）。 */
  if (!String(obj.title || '').trim()) {
    const fu = msgs.find((m) => m && m.role === 'user');
    const c = fu && fu.content;
    const text = typeof c === 'string' ? c : (Array.isArray(c) ? ((c.find((x) => x && x.type === 'text') || {}).text || '') : '');
    const t = String(text).replace(/\s+/g, ' ').trim();
    if (t) obj.title = t.length > 20 ? t.slice(0, 20) + '…' : t;
  }
  const ts = msgs.map((m) => Number(m && m.createdAt) || 0).filter(Boolean);
  if (ts.length) {
    if (!(Number(obj.createdAt) > 0)) obj.createdAt = Math.min.apply(null, ts);
    if (!(Number(obj.updatedAt) > 0)) obj.updatedAt = Math.max.apply(null, ts);
  }
  return obj;
}
/* 空正文覆盖闸：递进来 messages:[] 但盘上同 id 有正文 → 这是「拿摘要壳覆盖真行」，拒收。
   合法清空（用户删光消息）走 setSessions([])/deleteRow，不走单行 upsert；
   渲染层 ensureLoaded 失败时不该递 save-one（sendSave 已拦），漏网到这里一律拒。 */
function isEmptyOverwrite(id, obj) {
  if (!db || !obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj.messages) && obj.messages.length) return false; // 有正文：不是空覆盖
  try {
    const r = db.prepare('SELECT length(payload) AS len FROM sessions WHERE id = ?').get(String(id));
    if (!r) return false; // 盘上无行：新建空会话，合法
    // 盘上行 payload 长度 > 一个空会话骨架（{"id":"x","title":"","createdAt":0,"updatedAt":0,"messages":[]} ≈ 60+）
    // 用「盘上 payload 里 messages 非空」判更准，但 length 粗判足够（空会话 payload 极短）
    return r.len > 120;
  } catch { return false; }
}
const UPSERT_SQL = 'INSERT OR REPLACE INTO sessions (id, ord, payload, title, createdAt, updatedAt, pinned, mode, readOnly, ephemeral, titleAuto, trustEdits, systemPrompt, providerId, payloadValid, msgCount) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)';
function upsertRow(id, ord, payloadJson) {
  if (!db) { lastShadowError = '影子库未打开'; return false; }
  try {
    let parsed = null;
    try { parsed = JSON.parse(payloadJson); } catch { /* 密文行/脏 payload：列不填，metaFilled 置 0 */ }
    /* v4 空正文覆盖闸：messages:[] 但盘上有正文 → 拒收（不许拿摘要壳覆盖真行） */
    if (parsed && isEmptyOverwrite(id, parsed)) {
      lastShadowError = '拒收空正文覆盖（id=' + id + '）：盘上该行有正文，不许用 messages:[] 写没';
      return false;
    }
    /* v4 合并闸：有正文却空标题/零时间戳 → 拿盘上真元数据补回（正文以递进来的为准） */
    if (parsed) { parsed = mergeMetaFromDisk(id, parsed); payloadJson = JSON.stringify(parsed); }
    let m = null;
    if (parsed) { try { m = metaOf(parsed); } catch { m = null; } }
    else { try { m = metaOf(JSON.parse(payloadJson)); } catch { m = null; } /* 密文/脏 payload：解不开 → m=null → 三列分支 */ }
    if (m) {
      db.prepare(UPSERT_SQL).run(String(id), ord | 0, payloadJson, ...m);
      db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('metaFilled', '1');
    } else {
      /* 事故修复（2026-12「关客户端丢标题」）：这条分支原来只写三列，INSERT OR REPLACE
         把旧行的元数据列全部换成 DEFAULT（title=''、时间戳 0）——「列留旧值」的注释是错的，
         REPLACE 不保留旧列。真库 110 行就是这么被清零的（payload 正文还在，列没了）。
         现在显式 payloadValid=0：读端见 0 走整库老路从 payload 读真行，空列不再被当真。 */
      db.prepare('INSERT OR REPLACE INTO sessions (id, ord, payload, payloadValid, msgCount) VALUES (?, ?, ?, 0, -1)').run(String(id), ord | 0, payloadJson);
      db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('metaFilled', '0');
    }
    lastShadowError = '';
    return true;
  } catch (e) { lastShadowError = 'upsertRow 失败：' + (e && e.message); return false; }
}
/* 阶段④：只回填元数据列（payload **一个字节不动**）。老库升级路径用：
   ALTER 补列后列是默认值，读端不敢信（metaFilled=0）；后台逐行把列填上，全部成功才置 1。
   与 upsertRow 的区别：那个连 payload 一起写（热路径），这个只动派生列（回填）。
   元数据从同一份 metaOf 拆（不造第二把尺）。 */
function fillRowMeta(id, sessionObj) {
  if (!db) { lastShadowError = '影子库未打开'; return false; }
  try {
    const m = metaOf(sessionObj);
    db.prepare('UPDATE sessions SET title=?, createdAt=?, updatedAt=?, pinned=?, mode=?, readOnly=?, ephemeral=?, titleAuto=?, trustEdits=?, systemPrompt=?, providerId=?, msgCount=? WHERE id=?')
      .run(...m, String(id));
    lastShadowError = '';
    return true;
  } catch (e) { lastShadowError = 'fillRowMeta 失败：' + (e && e.message); return false; }
}
function deleteRow(id) {
  if (!db) return false;
  try { db.prepare('DELETE FROM sessions WHERE id = ?').run(String(id)); return true; }
  catch (e) { lastShadowError = 'deleteRow 失败：' + (e && e.message); return false; }
}
function writeSettingsRow(payloadJson) {
  if (!db) return false;
  try { db.prepare('INSERT OR REPLACE INTO settings (id, payload) VALUES (1, ?)').run(payloadJson); return true; }
  catch (e) { lastShadowError = 'writeSettingsRow 失败：' + (e && e.message); return false; }
}

/* 退出 flush 的增量收尾（2026-12「关闭慢」）：只写脏行 + settings + meta，一个事务。
   为什么需要：flush 原走 saveNow 全量 = materializeAll（把懒路占位行全部读回）+ 整库 clone/掩码/
   stringify + importAll DELETE 全部行重插 —— 同一份数据退出瞬间写两遍全量（真库 5–11s 级）。
   而 db 真源下热路径全是单行写（save-one），盘上未动过的行本来就是对的：退出只该补**没落盘的那几行**。
   rows 由 store.js 用 sessionRowJson 算好（掩码/临时会话过滤同一套实现，不造第二把尺——陷阱 32）；
   本模块只做行写（upsertRow 的空覆盖/合并闸原样生效）与 meta 对账。
   sessionCount 照实写（与 importAll 同款）：读端以行表为准，这个数只是诊断参照。
   任何一行失败 → ROLLBACK 一行不动，调用方回落全量老路（宁可慢，不可漏）。 */
function flushRows(rows, settingsJson) {
  if (!db) { lastShadowError = '影子库未打开'; return false; }
  try {
    db.exec('BEGIN');
    try {
      const ins = db.prepare(UPSERT_SQL);
      for (const r of (Array.isArray(rows) ? rows : [])) {
        if (!r || !r.id) continue;
        let parsed = null;
        try { parsed = JSON.parse(r.payload); } catch { /* 密文行不该走到这（调用方只递未加密库）；解不开列不填 */ }
        if (parsed && isEmptyOverwrite(r.id, parsed)) throw new Error('拒收空正文覆盖（id=' + r.id + '）：盘上该行有正文');
        if (parsed) { parsed = mergeMetaFromDisk(r.id, parsed); r.payload = JSON.stringify(parsed); }
        let m = null;
        try { m = metaOf(parsed || JSON.parse(r.payload)); } catch { m = null; }
        if (m) ins.run(String(r.id), Number(r.ord) || 0, r.payload, ...m);
        else db.prepare('INSERT OR REPLACE INTO sessions (id, ord, payload, payloadValid, msgCount) VALUES (?, ?, ?, 0, -1)').run(String(r.id), Number(r.ord) || 0, r.payload);
      }
      db.prepare('INSERT OR REPLACE INTO settings (id, payload) VALUES (1, ?)').run(settingsJson);
      db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('sessionCount', String(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n));
      /* metaFilled 与 upsertRow 同纪律：写出的行元数据列填齐了才置 1，有一行 payloadValid=0 就置 0
         （读端 hasInvalidPayloadRows 见 0 走整库老路）。不写这个键 = 沿用旧值，可能把「列没填齐」
         的库误标成填齐 → 下次启动懒路拿空列当真。 */
      const bad = db.prepare('SELECT 1 AS x FROM sessions WHERE payloadValid = 0 LIMIT 1').get();
      db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)').run('metaFilled', bad ? '0' : '1');
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    lastShadowError = '';
    return true;
  } catch (e) { lastShadowError = 'flushRows 失败：' + (e && e.message); return false; }
}

/* 整体导入（迁移那一次 / 结构性操作）：一个事务里清表 + 逐行写 + settings + meta。
   sessions 是**已掩码**的会话数组（明文路径）；enc 非空表示加密态（②a 不迁加密库，这里只兜底）。
   返回 true/false；失败 ROLLBACK，一行不动。 */
function importAll(sessions, settingsObj, enc) {
  if (!db) { lastShadowError = '影子库未打开'; return false; }
  try {
    db.exec('BEGIN');
    try {
      /* v4b：DELETE 会清掉旧行 → 合并闸读不到旧元数据。先把「id → 旧 payload 对象」快照进内存。 */
      const oldMetaSnapshot = new Map();
      try { for (const r of db.prepare('SELECT id, payload FROM sessions').all()) { try { oldMetaSnapshot.set(String(r.id), JSON.parse(r.payload)); } catch {} } } catch {}
      db.exec('DELETE FROM sessions');
      const ins = db.prepare(UPSERT_SQL);
      (Array.isArray(sessions) ? sessions : []).forEach((s, i) => {
        if (!s || typeof s !== 'object' || !s.id) return;
        /* v4b 空正文保留：递进来 messages:[] 而旧行有正文 → 用旧正文（lean 漏网不许写没历史）。
           真清空走「整库递 []」（clearAllSessions）或 deleteRow，不走「单行 messages:[] 留在载荷里」。 */
        const oldObj = oldMetaSnapshot.get(String(s.id));
        if ((!Array.isArray(s.messages) || !s.messages.length) && oldObj && Array.isArray(oldObj.messages) && oldObj.messages.length) {
          s.messages = oldObj.messages;
        }
        /* v4 合并闸：骨架（有正文却空标题/零时间戳）拿快照里的真元数据补回，绝不把元数据写没 */
        const healed = mergeMetaFromDisk(s.id, s, oldMetaSnapshot);
        ins.run(String(s.id), i, JSON.stringify(healed), ...metaOf(healed));
      });
      db.prepare('INSERT OR REPLACE INTO settings (id, payload) VALUES (1, ?)').run(JSON.stringify(settingsObj || {}));
      const setM = db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)');
      setM.run('metaFilled', '1'); // 阶段④：全量写把元数据列填齐了，读端下次启动可走懒路
      setM.run('sessionsEnc', typeof enc === 'string' ? enc : '');
      // encMode 必须**显式清掉**：它是「行里装的是逐会话密文」的读端开关（loadFromDb 靠它决定解不解密）。
      // importAll 写的是明文行，若留着上一轮 importEncryptedRows 设的 'per-session'，下次启动就会
      // 拿明文 JSON 去走解密分支 → 「密文格式不认识」→ **整库锁定、会话读成 0 条**（实测复现）。
      // 症状是「关掉加密开关后重启，历史全没了」，而两个写入口各自看都「成功」——
      // 与 importEncryptedRows 里显式清 sessionsEnc 是同一条纪律：**格式标记要跟着格式一起换，不能只换一半**。
      setM.run('encMode', '');
      setM.run('sessionCount', String((sessions || []).length));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    lastShadowError = '';
    return true;
  } catch (e) { lastShadowError = 'importAll 失败：' + (e && e.message); return false; }
}

// 读单条会话（懒加载/对账用）。返回解析后的对象；不存在/失败返回 null。
function readRow(id) {
  if (!db) return null;
  try { const r = db.prepare('SELECT payload FROM sessions WHERE id = ?').get(String(id)); return r ? JSON.parse(r.payload) : null; }
  catch { return null; }
}
// 行 payload 原样字符串（不解析）：分片迁移对账用 —— 比的是「将要写的字节」，
// 解析再 stringify 会因键序/空白造出假差异（陷阱 32 的对账版：两把尺量不出「相等」）。
function readRowRaw(id) {
  if (!db) return null;
  try { const r = db.prepare('SELECT payload FROM sessions WHERE id = ?').get(String(id)); return r ? r.payload : null; }
  catch { return null; }
}
function countRows() {
  if (!db) return -1;
  try { return db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n; } catch { return -1; }
}

/* 设置页总览的轻量统计（2026-12「开设置慢」第三刀）：只要「几行、共几条消息」，
   **不拉 payload**。data:summary 原走 store.sessionsFull() → materializeAll：把全部占位行
   逐行读回 + JSON.parse（真库 136MB = 秒级同步读，主进程停摆、设置窗点不动），而总览
   只需要两个数字。msgCount 是 payload 的**派生列**（metaOf 同一处拆出，不造第二把尺）。
   任何一行条数未知（-1：密文/脏 payload/老库列没填）→ 返回 null，调用方回落
   sessionsFull 整库老路 —— 宁可慢，不可拿不完整的数报账。查询失败同样 null。 */
function statsLite() {
  if (!db) return null;
  try {
    const r = db.prepare('SELECT COUNT(*) AS n, SUM(CASE WHEN msgCount >= 0 THEN msgCount ELSE 0 END) AS msgs, SUM(CASE WHEN msgCount < 0 THEN 1 ELSE 0 END) AS unknown FROM sessions').get();
    if (!r || Number(r.unknown) > 0) return null;
    return { sessions: Number(r.n) || 0, messages: Number(r.msgs) || 0 };
  } catch (e) { lastShadowError = 'statsLite 失败：' + (e && e.message); return null; }
}

/* 结构性对账（2026-12-01，「整库写摘出热路径」）：只比**行集合与顺序**，不比内容。
   setSessions 的 db 路径靠它决定「要不要全量重写」：渲染层的整库保存多数只是把 getState 下发的
   同一份数组原样递回来（置顶/重命名/发送都只改一条会话的内容，行集合没变）——
   集合与 ord 全一致 ⇒ 表结构已经是对的，一行都不用动（真库 110 会话实测全量 importAll 5–11s）。
   内容一致性由单行写（save-one）负责，这里不重复量（陷阱 32：不造第二把尺）。
   返回 true/false；读失败返回 false（调用方走全量重写 —— 宁可慢，不可漏）。 */
function rowsMatchOrder(idsInOrder) {
  if (!db) return false;
  try {
    const rows = db.prepare('SELECT id FROM sessions ORDER BY ord').all();
    const ids = Array.isArray(idsInOrder) ? idsInOrder : [];
    if (rows.length !== ids.length) return false;
    for (let i = 0; i < rows.length; i++) if (rows[i].id !== String(ids[i])) return false;
    return true;
  } catch { return false; }
}

/* 行集合对账（2026-12「关闭慢」第二刀）：只比**集合**（id 都在、无多余），不比顺序。
   rowsMatchOrder 的松一档版本，给退出增量 flush 用：新建行 upsertSession 已当场 INSERT
   （ord=数组下标）、删除留 ord 空洞 —— 行集合其实已经对了，读端一律 ORDER BY ord
   取相对顺序，空洞/并列无妨（removeSession 头注同一条论证）。新建/删除不该被当成
   「必须整库重写」的结构性改动（真库 15–17s 的退出全量写就是这么来的）。
   真结构性（重排/导入/清空）仍走 rowsMatchOrder 严格对账 + compactOrd 压实。失败返回 false（宁可慢）。 */
function rowsMatchSet(ids) {
  if (!db) return false;
  try {
    const rows = db.prepare('SELECT id FROM sessions').all();
    const want = new Set((Array.isArray(ids) ? ids : []).map(String));
    if (rows.length !== want.size) return false;
    for (const r of rows) if (!want.has(r.id)) return false;
    return true;
  } catch { return false; }
}

/* ord 压实（2026-12「关闭慢」第二刀）：按给定 id 顺序把 ord 重写为 0..n-1。
   只动 ord 列，payload/元数据列一个字节不动。给 flushIncremental 用：新建/删除留下的
   ord 空洞在这里压实（读端 ORDER BY ord 的相对顺序与内存数组一致），不必整库重插。
   一个事务；失败 ROLLBACK 返回 false（调用方回落全量老路）。 */
function compactOrd(idsInOrder) {
  if (!db) return false;
  try {
    db.exec('BEGIN');
    try {
      const upd = db.prepare('UPDATE sessions SET ord = ? WHERE id = ?');
      (Array.isArray(idsInOrder) ? idsInOrder : []).forEach((id, i) => upd.run(i, String(id)));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    return true;
  } catch (e) { lastShadowError = 'compactOrd 失败：' + (e && e.message); return false; }
}

/* ---- 阶段 ②b：启动读 db / 逐会话密文需要的原语 ---- */

// 按 ord 序读全部行（payload 原样字符串，不解密不解析——那是 store.js 的事，本模块不碰加密）。
// 失败返回 null（调用方必须回落 JSON 加载，绝不把 null 当「没有会话」）。
/* 阶段④（2026-12-01，「启动只读摘要」）：只读 id/ord/length，**不拉 payload**。
   为什么：readAllRows 把 136MB payload 全拉进内存再逐行 JSON.parse（真库 storeInit ~2s），
   而启动只需要「有哪些会话、什么顺序、多大」——正文等渲染层 ensureLoaded 点名要时再取。
   length(payload) 是 SQLite 内建（字符数），够做摘要行的体积参照与「行空了」的粗检。
   失败返回 null（调用方回落 readAllRows 整库老路，绝不把 null 当「没有会话」）。 */
function readRowMeta() {
  if (!db) return null;
  try { return db.prepare('SELECT id, ord, length(payload) AS len, CASE WHEN length(payload) > 120 THEN 1 ELSE 0 END AS hasBody, title, createdAt, updatedAt, pinned, mode, readOnly, ephemeral, titleAuto, trustEdits, systemPrompt, providerId FROM sessions ORDER BY ord').all(); }
  catch (e) { lastShadowError = 'readRowMeta 失败：' + (e && e.message); return null; }
}
/* 用量指纹专用的极轻查询（2026-12「用量面板点开要等」第二刀）：只要 id + 行长，别的列一列不碰。
   为什么不复用 readRowMeta —— 三条实测（55MB / 110 会话的合成库，真库 136MB 按比例放大）：
     · readRowMeta 要的 title/updatedAt/… 在表列序里都排在 payload **后面**，SQLite 拿它们
       必须走完这一行 payload 的 overflow 页链：275ms。开一次看板付一次，只为算「这行变了没」；
     · length(payload) 是**字符**数，UTF-8 得逐字节数：330ms —— 就是用户感觉到的「点开卡一下」；
     · octet_length(payload) 取 value 的字节长（sqlite3_value_bytes，O(1)）：同一张表 **0.3ms**。
   指纹只要求「行变了就跟着变」：字节长与字符长同样称职；缓存桶只活在本进程内存里、不跨版本
   比较，换口径没有副作用（老口径是 meta:<字符数>，新口径是 meta:<字节数>）。
   老 SQLite（<3.43）没有 octet_length：只探一次并回落 length（慢但不撒谎，也不静默换个假数）。
   失败返回 null —— 调用方据此「这次全部重算」，绝不把 null 当成「没有会话」。 */
let octetLenUsable = null; // null = 没探过；false = 这个运行时认不了 octet_length
function readRowStamps() {
  if (!db) return null;
  if (octetLenUsable !== false) {
    try {
      const rows = db.prepare('SELECT id, octet_length(payload) AS len FROM sessions').all();
      octetLenUsable = true;
      return rows;
    } catch (e) {
      // 探过能用还失败 = 真错（不是能力问题）：报出去，别悄悄换慢路径把问题糊过去
      if (octetLenUsable === true) { lastShadowError = 'readRowStamps 失败：' + (e && e.message); return null; }
      octetLenUsable = false;
    }
  }
  try { return db.prepare('SELECT id, length(payload) AS len FROM sessions').all(); }
  catch (e) { lastShadowError = 'readRowStamps 失败：' + (e && e.message); return null; }
}

/* 事故修复配套：有没有「payload 不是完整真行」的行（payloadValid=0）。
   读端（loadFromDb）拿它决定敢不敢走懒路 —— 有任何一行 0 就整库老路，从 payload 读真行。
   查询失败返回 true（宁可慢，不可信错列）。老库没这列（ALTER 失败）也返回 true。 */
function hasInvalidPayloadRows() {
  if (!db) return true;
  try {
    const r = db.prepare('SELECT 1 AS x FROM sessions WHERE payloadValid = 0 LIMIT 1').get();
    return !!r;
  } catch { return true; }
}
/* 事故修复 v3 配套：有没有「有正文、元数据列却是空/零」的行（骨架行）。
   判据 = payload 里有消息（length>2 排除 '[]' 与 null）且（title='' 或 updatedAt=0 或 createdAt=0）。
   正常写入口产不出这种行（建会话必带标题/时间戳），见到就是被骨架写盖过 —— 列不可信，
   读端（loadFromDb）必须整库老路从 payload 读真行。查询失败返回 true（宁可慢，不可信错列）。 */
function hasBlankMetaRows() {
  if (!db) return true;
  try {
    const r = db.prepare("SELECT 1 AS x FROM sessions WHERE length(payload) > 2 AND (title = '' OR updatedAt = 0 OR createdAt = 0) LIMIT 1").get();
    return !!r;
  } catch { return true; }
}
function readAllRows() {
  if (!db) return null;
  try { return db.prepare('SELECT id, ord, payload FROM sessions ORDER BY ord').all(); }
  catch (e) { lastShadowError = 'readAllRows 失败：' + (e && e.message); return null; }
}
// settings 行原样字符串（密钥仍是密文，解密在 store.js）。无行/失败返回 null。
function readSettingsRaw() {
  if (!db) return null;
  try { const r = db.prepare('SELECT payload FROM settings WHERE id = 1').get(); return r ? r.payload : null; }
  catch (e) { lastShadowError = 'readSettingsRaw 失败：' + (e && e.message); return null; }
}
// 整体导入的密文变体：rows = [{id, payload}]，payload 是**每会话一份** enc:v1: 密文（store.js 加密好递进来）。
// 与 importAll 同一条纪律：一个事务、失败 ROLLBACK 一行不动；本模块不加密（陷阱 32）。
// meta.sessionsEnc 清空（逐会话密文模式下没有整数组密文），encMode='per-session' 让读端知道行里是密文。
function importEncryptedRows(rows, settingsObj) {
  if (!db) { lastShadowError = '影子库未打开'; return false; }
  try {
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM sessions');
      const ins = db.prepare('INSERT INTO sessions (id, ord, payload, msgCount) VALUES (?, ?, ?, -1)'); // 密文行拆不出条数：-1 未知，statsLite 见之回落老路
      (Array.isArray(rows) ? rows : []).forEach((r, i) => {
        if (!r || !r.id || typeof r.payload !== 'string') return;
        ins.run(String(r.id), i, r.payload);
      });
      db.prepare('INSERT OR REPLACE INTO settings (id, payload) VALUES (1, ?)').run(JSON.stringify(settingsObj || {}));
      const setM = db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)');
      setM.run('metaFilled', '0'); // 阶段④：密文行拆不出元数据列，读端必须走整库逐行解密老路
      setM.run('sessionsEnc', '');
      setM.run('encMode', 'per-session');
      setM.run('sessionCount', String((rows || []).length));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
    lastShadowError = '';
    return true;
  } catch (e) { lastShadowError = 'importEncryptedRows 失败：' + (e && e.message); return false; }
}

module.exports = { readRowRaw, open, close, mirror, readBack, isOpen, lastError, mode, file, setDiag, SHADOW_VERSION,
  setMeta, getMeta, upsertRow, fillRowMeta, deleteRow, writeSettingsRow, flushRows, importAll, readRow, countRows, rowsMatchOrder, rowsMatchSet, compactOrd, META_KEYS,
  readAllRows, readRowMeta, readRowStamps, readSettingsRaw, importEncryptedRows, hasInvalidPayloadRows, hasBlankMetaRows, statsLite };
