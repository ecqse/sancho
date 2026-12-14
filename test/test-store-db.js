// test-store-db.js — SQLite 影子库对账（迁移阶段 1）
//
// 钉住的核心不变量：影子库读回 == store.json 落盘副本（逐会话 / settings / sessionsEnc 全等）。
//   为什么这条就够：store.js 的 saveNow 把**同一份** diskPayload 副本既写 JSON 又镜像进影子，
//   所以「两库一致」等价于「镜像没把三件套（临时会话过滤/掩码/加密）的结果改坏」。
//   不另造一套掩码/加密断言（那是 test-store [22]/[19] 的事）——这里只验「同源副本被原样搬进 SQLite」。
//
// 纯 node 可跑（node 24 有 node:sqlite；store.js 的 electron require 有 try/catch 兜底）。
//   刻意不依赖 safeStorage：加密态用「锁定态」路径验（解不开的密文 → 锁定 → saveNow 不写 → 影子也不动），
//   真加密往返留给 test-store（它要 Electron app ready）。
//
// 失败隔离单独验：猴补 storeDb.mirror 让它抛/返回 false，saveNow 仍须返回 true（影子不许把主路径带走）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../src/main/store');
const storeDb = require('../src/main/store-db');

// 占位符形状拆两半拼（写回闸门看运行时值；这里只是断言「影子里有它」，不是要把凭证写回）
const REDACTED_SK = '«redacted:' + 'openai-sk»';

let pass = 0, fail = 0;
const tmpDirs = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line); console.error(line);
  }
}
function mkd(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-sdb-' + tag + '-')); tmpDirs.push(d); return d; }
function readJson(d) { return JSON.parse(fs.readFileSync(path.join(d, 'store.json'), 'utf8')); }

const KEY = 'sk-' + '3'.repeat(32);
const PLAIN = '影子对账正文-PLAIN-9c1e';
function sess(id, extra) {
  return Object.assign({ id, title: 't-' + id, createdAt: 1, updatedAt: 1,
    messages: [{ id: 'm-' + id, role: 'user', content: PLAIN }] }, extra || {});
}

try {
  /* ---- [1] 基本对账：多会话落盘后，影子逐会话 == JSON ---- */
  console.log('\n[1] 基本对账：影子读回 == store.json 落盘副本');
  const d1 = mkd('basic');
  store.init(d1);
  check('[1] 影子库已打开', storeDb.isOpen() === true, storeDb.lastError());
  check('[1] 影子库文件落在 userData/store.db', storeDb.file() === path.join(d1, 'store.db'), storeDb.file());
  store.setSessions([sess('a'), sess('b'), sess('c')]);
  check('[1] saveNow 成功', store.saveNow() === true, store.lastSaveError());
  const j1 = readJson(d1);
  const s1 = storeDb.readBack();
  check('[1] 影子读回非 null', !!s1, storeDb.lastError());
  check('[1] 会话条数一致', s1.sessions.length === j1.sessions.length, { db: s1.sessions.length, json: j1.sessions.length });
  check('[1] 逐会话 payload 全等（含顺序）', JSON.stringify(s1.sessions) === JSON.stringify(j1.sessions));
  check('[1] settings 全等', JSON.stringify(s1.settings) === JSON.stringify(j1.settings));
  check('[1] 影子无 lastError', storeDb.lastError() === '', storeDb.lastError());

  /* ---- [2] 掩码同源：钥匙在两条库里都是占位符，且两库仍全等 ---- */
  console.log('\n[2] 掩码同源：影子不重算掩码，搬的是同一份已掩副本');
  store.setSessions([sess('mask', { messages: [
    { id: 'mm', role: 'assistant', content: '配好了 ' + KEY },
  ] })]);
  store.saveNow();
  const j2 = readJson(d1);
  const s2 = storeDb.readBack();
  // 不读 store.db 原始字节：WAL 模式下新数据在 -wal 里，主库文件可能还没有它（读解析值才是真账）
  const dbContent = s2.sessions[0].messages[0].content;
  check('[2] JSON 里搜不到钥匙', j2.sessions[0].messages[0].content.indexOf(KEY) < 0);
  check('[2] 影子里也搜不到钥匙（同源已掩）', dbContent.indexOf(KEY) < 0, dbContent);
  check('[2] 占位符真在影子里', dbContent.indexOf(REDACTED_SK) >= 0, dbContent);
  check('[2] 两库会话仍全等', JSON.stringify(s2.sessions) === JSON.stringify(j2.sessions));
  check('[2] 没命中的正文逐字节不变（在另一条会话里）', (() => {
    store.setSessions([sess('mask', { messages: [{ id: 'mm', role: 'assistant', content: '配好了 ' + KEY }] }), sess('plain')]);
    store.saveNow();
    const sb = storeDb.readBack();
    return sb.sessions.some((x) => x.id === 'plain' && x.messages[0].content === PLAIN);
  })());

  /* ---- [3] 临时会话过滤同源：ephemeral 两条库都不留 ---- */
  console.log('\n[3] 临时会话过滤同源：ephemeral 在 JSON 与影子里都不落');
  store.setSessions([sess('keep'), sess('ghost', { ephemeral: true })]);
  store.saveNow();
  const j3 = readJson(d1);
  const s3 = storeDb.readBack();
  check('[3] JSON 里没有 ghost', !j3.sessions.some((x) => x.id === 'ghost'));
  check('[3] 影子里也没有 ghost', !s3.sessions.some((x) => x.id === 'ghost'));
  check('[3] 两库都只剩 keep', j3.sessions.length === 1 && s3.sessions.length === 1 && s3.sessions[0].id === 'keep');

  /* ---- [4] 增量 upsert 后影子追上（结构性删除也一致） ---- */
  console.log('\n[4] upsert / 删除后两库仍一致');
  store.upsertSession('keep', sess('keep', { title: '改过的标题' }));
  store.saveNow();
  check('[4] upsert 后两库全等', JSON.stringify(storeDb.readBack().sessions) === JSON.stringify(readJson(d1).sessions));
  store.setSessions([]); // 清空（结构性）
  store.saveNow();
  check('[4] 清空后影子也空', storeDb.readBack().sessions.length === 0 && readJson(d1).sessions.length === 0);

  /* ---- [5] 失败隔离：影子抛错/返回 false，saveNow 仍 true ---- */
  console.log('\n[5] 失败隔离：影子坏了不许把主路径带走');
  store.setSessions([sess('iso')]);
  const realMirror = storeDb.mirror;
  storeDb.mirror = () => { throw new Error('注入：影子炸了'); };
  let threw = false, ret;
  try { ret = store.saveNow(); } catch { threw = true; }
  check('[5] mirror 抛错时 saveNow 不抛', threw === false);
  check('[5] mirror 抛错时 saveNow 仍返回 true', ret === true, store.lastSaveError());
  check('[5] JSON 真落盘了（主路径没被影子拖累）', readJson(d1).sessions.some((x) => x.id === 'iso'));
  storeDb.mirror = () => false; // 返回 false 也不许影响
  check('[5] mirror 返回 false 时 saveNow 仍 true', store.saveNow() === true);
  storeDb.mirror = realMirror; // 还原
  store.saveNow();
  check('[5] 还原后影子追上', JSON.stringify(storeDb.readBack().sessions) === JSON.stringify(readJson(d1).sessions));

  /* ---- [6] 锁定态：解不开的密文 → saveNow 不写 → 影子一字不动 ---- */
  console.log('\n[6] 锁定态：影子绝不把空数组当成「用户没有历史」落库');
  const d6 = mkd('locked');
  const fakeCipher = 'enc:v1:THIS-IS-NOT-DECRYPTABLE';
  fs.writeFileSync(path.join(d6, 'store.json'), JSON.stringify({
    version: 3, settings: { theme: 'light' }, sessions: [], sessionsEnc: fakeCipher,
  }, null, 2), 'utf8');
  store.init(d6);
  check('[6] 进入锁定态', store.isSessionsLocked() === true, store.lockedReason());
  const before = storeDb.readBack(); // 刚开库，sessions 表空
  store.setSessions([sess('should-not-persist')]);
  const lockedRet = store.saveNow();
  check('[6] 锁定态 saveNow 返回 false', lockedRet === false);
  const after = storeDb.readBack();
  check('[6] 影子 sessions 仍空（没把新会话写进去）', after.sessions.length === 0, after.sessions);
  check('[6] 影子未发生镜像（与 before 一致）', JSON.stringify(before) === JSON.stringify(after));
  const j6 = readJson(d6);
  check('[6] JSON 里密文原样保留', j6.sessionsEnc === fakeCipher);

  /* ---- [7] 幂等：同一份重复 saveNow，影子不重复堆行 ---- */
  console.log('\n[7] 幂等：重复保存影子不堆行');
  const d7 = mkd('idem');
  store.init(d7);
  store.setSessions([sess('x'), sess('y')]);
  store.saveNow(); store.saveNow(); store.saveNow();
  check('[7] 三次保存后仍是 2 行', storeDb.readBack().sessions.length === 2);
  check('[7] 与 JSON 全等', JSON.stringify(storeDb.readBack().sessions) === JSON.stringify(readJson(d7).sessions));

  /* ---- [8] 收口：flush 关库后 isOpen=false，再开能读回 ---- */
  console.log('\n[8] flush 收口 + 重开读回');
  store.flush();
  check('[8] flush 后影子已关', storeDb.isOpen() === false);
  check('[8] 关库后 readBack 返回 null（不抛）', storeDb.readBack() === null);
  storeDb.open(d7);
  check('[8] 重开后读回上次数据', storeDb.readBack().sessions.length === 2);
  store.flush();
} catch (e) {
  fail++;
  console.error('STORE-DB TESTS 异常：' + (e && e.stack || e));
} finally {
  try { storeDb.close(); } catch {}
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}

console.log('\nSTORE-DB TESTS pass=' + pass + ' fail=' + fail);
if (fail) { console.error('STORE-DB TESTS FAIL'); process.exit(1); }
console.log('STORE-DB TESTS PASS');
process.exit(0);
