// test-store-db-primary.js — 阶段 ②a：SQLite 切真源（未加密路径，opt-in）
//
// 钉住的核心：
//   ① 默认不切（dbPrimary=false）——升级零行为变化，store.json 仍是真源；
//   ② enableDbPrimary 迁移后行数校验通过才算成功，store.json 原样留快照（不删不改）；
//   ③ 切真源后 upsertSession 只写那一行，别的行**逐字节不动**（热路径收益的前提）；
//   ④ 单行写复用同款掩码（钥匙进库是占位符，没命中的正文逐字节不变）；
//   ⑤ 加密库 / 锁定态一律拒绝切（绝不静默切）；
//   ⑥ 回滚 disableDbPrimary 后 saveNow 重新写 JSON（快照一直在）。
//
// 纯 node 可跑（不依赖 safeStorage；加密拒绝那条用 settings.encryptSessions=true 触发判定，
//   不需要真加密能力——enableDbPrimary 在读 settings 时就拒了）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../src/main/store');
const storeDb = require('../src/main/store-db');

const REDACTED_SK = '«redacted:' + 'openai-sk»';
let pass = 0, fail = 0;
const tmpDirs = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''); console.log(line); console.error(line); }
}
function mkd(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-dbprim-' + tag + '-')); tmpDirs.push(d); return d; }
function readJson(d) { return JSON.parse(fs.readFileSync(path.join(d, 'store.json'), 'utf8')); }
const KEY = 'sk-' + '4'.repeat(32);
const PLAIN = '切真源正文-PLAIN-5d2b';
function sess(id, extra) {
  return Object.assign({ id, title: 't-' + id, createdAt: 1, updatedAt: 1,
    messages: [{ id: 'm-' + id, role: 'user', content: PLAIN }] }, extra || {});
}

(async () => {
try {
  /* ---- [1] 默认不切：init 后 dbPrimary=false，saveNow 仍写 JSON ---- */
  console.log('\n[1] 默认不切（opt-in）：升级零行为变化');
  const d1 = mkd('default');
  store.init(d1);
  check('[1] init 后 isDbPrimary=false', store.isDbPrimary() === false);
  store.setSessions([sess('a'), sess('b')]);
  store.saveNow();
  check('[1] 默认仍写 store.json', fs.existsSync(path.join(d1, 'store.json')));
  check('[1] JSON 里有两条会话', readJson(d1).sessions.length === 2);

  /* ---- [2] 迁移：enableDbPrimary 成功 + 行数校验 + 快照原样 ---- */
  console.log('\n[2] 迁移：行数校验通过才切，store.json 留快照');
  const jsonBefore = fs.readFileSync(path.join(d1, 'store.json'), 'utf8');
  const r2 = store.enableDbPrimary();
  check('[2] enableDbPrimary 成功', r2.ok === true, r2.error);
  check('[2] 迁移条数=2', r2.count === 2, r2);
  check('[2] 切后 isDbPrimary=true', store.isDbPrimary() === true);
  check('[2] meta.source=db', storeDb.getMeta('source') === 'db');
  check('[2] db 行数=2', storeDb.countRows() === 2);
  check('[2] store.json 快照逐字节未动', fs.readFileSync(path.join(d1, 'store.json'), 'utf8') === jsonBefore);
  check('[2] db 读回与 JSON 会话全等', JSON.stringify(storeDb.readBack().sessions) === JSON.stringify(readJson(d1).sessions));

  /* ---- [3] 单行写：upsert 只动那一行，别的行逐字节不动 ---- */
  console.log('\n[3] 单行写：热路径只写一条，别的行一个字节不动');
  const rowBBefore = JSON.stringify(storeDb.readRow('b'));
  store.upsertSession('a', sess('a', { title: '改过的A', messages: [{ id: 'm-a', role: 'user', content: PLAIN }, { id: 'm-a2', role: 'assistant', content: '新回答' }] }));
  check('[3] upsert 后 isDbPrimary 仍 true', store.isDbPrimary() === true);
  const rowA = storeDb.readRow('a');
  check('[3] A 的新内容真进库了', rowA && rowA.title === '改过的A' && rowA.messages.length === 2);
  check('[3] B 行逐字节未动', JSON.stringify(storeDb.readRow('b')) === rowBBefore);
  check('[3] 单行写不触发整库（store.json 快照仍不变）', fs.readFileSync(path.join(d1, 'store.json'), 'utf8') === jsonBefore);
  check('[3] db 行数仍=2（不堆行）', storeDb.countRows() === 2);

  /* ---- [4] 掩码同源：单行写复用同款掩码 ---- */
  console.log('\n[4] 掩码同源：钥匙进库是占位符，没命中的正文逐字节不变');
  store.upsertSession('a', sess('a', { messages: [{ id: 'mk', role: 'assistant', content: '配好了 ' + KEY }] }));
  const rowMask = storeDb.readRow('a');
  check('[4] 库里搜不到钥匙', rowMask.messages[0].content.indexOf(KEY) < 0, rowMask.messages[0].content);
  check('[4] 占位符真在库里', rowMask.messages[0].content.indexOf(REDACTED_SK) >= 0);
  store.upsertSession('b', sess('b')); // 没命中钥匙的会话
  check('[4] 没命中的正文逐字节不变', storeDb.readRow('b').messages[0].content === PLAIN);

  /* ---- [5] 临时会话：单行写也不落库 ---- */
  console.log('\n[5] 临时会话：ephemeral 单行写也不留');
  store.upsertSession('ghost', sess('ghost', { ephemeral: true }));
  check('[5] ghost 不在库里', storeDb.readRow('ghost') === null);

  /* ---- [6] 结构性操作：saveNow 全量行写（删除/清空） ---- */
  console.log('\n[6] 结构性操作走 saveNow 全量行写');
  store.setSessions([sess('a')]); // 删掉 b
  store.saveNow();
  check('[6] 删除后 db 只剩 a', storeDb.countRows() === 1 && storeDb.readRow('a') !== null && storeDb.readRow('b') === null);
  check('[6] 结构性操作也不写 JSON（快照仍不变）', fs.readFileSync(path.join(d1, 'store.json'), 'utf8') === jsonBefore);

  /* ---- [7] 回滚：disableDbPrimary 后 saveNow 重新写 JSON ---- */
  console.log('\n[7] 回滚：切回 JSON 真源');
  store.disableDbPrimary();
  check('[7] disable 后 isDbPrimary=false', store.isDbPrimary() === false);
  check('[7] meta.source=json', storeDb.getMeta('source') === 'json');
  store.setSessions([sess('a'), sess('c')]);
  store.saveNow();
  const j7 = readJson(d1);
  check('[7] 回滚后 JSON 重新被写（含新会话 c）', j7.sessions.some((x) => x.id === 'c'));
  check('[7] 回滚后 upsert 走整库（JSON 追上）', (() => { store.upsertSession('c', sess('c', { title: 'C改' })); store.saveNow(); return readJson(d1).sessions.find((x) => x.id === 'c').title === 'C改'; })());

  /* ---- [8] 加密库：②b 起可切（逐会话密文）；纯 node 无 safeStorage → 必须拒绝且绝不落明文 ---- */
  console.log('\n[8] 加密库：无加密能力时拒绝切（②b 正向路径在 test-store-db-enc.js，需 Electron）');
  const d8 = mkd('enc');
  store.init(d8);
  store.setSettings({ encryptSessions: true });
  const r8 = store.enableDbPrimary();
  const noCrypto = !store.isSecure();
  if (noCrypto) {
    check('[8] 无加密能力时 enableDbPrimary 拒绝', r8.ok === false, r8);
    check('[8] 拒绝后 isDbPrimary 仍 false', store.isDbPrimary() === false);
    check('[8] 拒绝文案说清原因（加密不可用）', /加密/.test(r8.error || ''), r8.error);
  } else {
    check('[8] 有加密能力时 enableDbPrimary 成功（②b）', r8.ok === true, r8);
    check('[8] 切后 isDbPrimary=true', store.isDbPrimary() === true);
    store.disableDbPrimary();
  }
  store.setSettings({ encryptSessions: false });

  /* ---- [9] 锁定态拒绝切 ---- */
  console.log('\n[9] 锁定态拒绝切真源');
  const d9 = mkd('locked');
  fs.writeFileSync(path.join(d9, 'store.json'), JSON.stringify({
    version: 3, settings: { theme: 'light' }, sessions: [], sessionsEnc: 'enc:v1:NOT-DECRYPTABLE',
  }, null, 2), 'utf8');
  store.init(d9);
  check('[9] 进入锁定态', store.isSessionsLocked() === true);
  const r9 = store.enableDbPrimary();
  check('[9] 锁定态 enableDbPrimary 拒绝', r9.ok === false, r9);
  check('[9] 拒绝后 isDbPrimary 仍 false', store.isDbPrimary() === false);

  /* ---- [10] 迁移幂等：已切后再 enable 不报错、行数不变 ---- */
  console.log('\n[10] 迁移幂等');
  const d10 = mkd('idem');
  store.init(d10);
  store.setSessions([sess('x'), sess('y')]);
  store.saveNow();
  const r10a = store.enableDbPrimary();
  const r10b = store.enableDbPrimary(); // 再切一次
  check('[10] 两次都成功', r10a.ok === true && r10b.ok === true, { a: r10a, b: r10b });
  check('[10] 行数仍=2（不堆行）', storeDb.countRows() === 2);

  /* ---- [11] encMode 残留：明文写入口必须清掉「行里是密文」那个读端标记 ----
     这一组的存在理由（实测复现过的真 bug）：importEncryptedRows 会设 meta.encMode='per-session'，
     而 importAll / mirror 写的是**明文行**却不清它 ⇒ 下次启动 loadFromDb 拿明文 JSON 走解密分支
     → 「密文格式不认识」→ **整库锁定、会话读成 0 条**。两个写入口各自看都返回成功，
     症状只在「关掉加密开关后重启，历史全没了」这一刻显形（同族：陷阱 64「一条不可能为真的断言」）。
     这里不依赖 safeStorage：直接把标记按上去，验的是**明文写入口有没有把它清掉**。 */
  console.log('\n[11] encMode 残留：明文行 + per-session 标记 = 下次启动整库锁定');
  const d11 = mkd('encmode');
  store.init(d11);
  store.setSessions([sess('p'), sess('q')]);
  store.saveNow();
  check('[11] enableDbPrimary 成功', store.enableDbPrimary().ok === true);
  storeDb.setMeta('encMode', 'per-session'); // 模拟「上一轮是逐会话密文库」留下的标记
  store.setSessions([sess('p'), sess('q'), sess('r')]); // 结构性操作 → saveNow → importAll（明文行）
  store.saveNow();
  check('[11] importAll 后 encMode 已清空', storeDb.getMeta('encMode') === '', storeDb.getMeta('encMode'));
  check('[11] 行确实是明文 JSON', storeDb.readAllRows().every((r) => r.payload.startsWith('{')));
  store.flush();
  store.init(d11);
  check('[11] 重启不锁定', store.isSessionsLocked() === false, store.lockedReason());
  check('[11] 重启后 3 条会话都在（不是读成 0 条）', store.get().sessions.length === 3, store.get().sessions.length);
  check('[11] 仍走 db 真源', store.isDbPrimary() === true);
  // 影子写入口同一条纪律（mirror 也写明文行）
  storeDb.setMeta('encMode', 'per-session');
  store.disableDbPrimary();
  store.saveNow(); // JSON 真源 → writeAtomic + mirror
  check('[11] mirror 后 encMode 也清空', storeDb.getMeta('encMode') === '', storeDb.getMeta('encMode'));

  /* ---- [12] settings-only 快路径：切主题不许整库重写（实测 4663ms → 3ms） ----
     存在理由（真 bug）：db 真源下 setSettings 也走 diskPayload()+importAll —— 改一个 theme 字段
     DELETE+重插全部会话行。用户报「切黑色模式卡」，日志里却一条 SAVE 都没有（db 分支不记取证）。
     判据三条：① 快路径只写 settings 行，会话行**逐字节不动**；② 防抖窗口里设置+会话一起变 →
     回落全量，会话不许漏写；③ 重启读回 theme 生效。 */
  console.log('\n[12] settings-only 快路径：切主题只写 settings 行');
  const d12 = mkd('settings-only');
  store.init(d12);
  store.setSessions([sess('x'), sess('y'), sess('z')]);
  store.saveNow();
  check('[12] enableDbPrimary 成功', store.enableDbPrimary().ok === true);
  const rowsBefore = storeDb.readAllRows().map((r) => r.id + '|' + r.ord + '|' + r.payload);
  store.setSettings({ theme: 'dark' });
  store.saveNow();
  check('[12] 走 db-settings 快路径', store.lastSaveStats().mode === 'db-settings', store.lastSaveStats());
  const rowsAfter = storeDb.readAllRows().map((r) => r.id + '|' + r.ord + '|' + r.payload);
  check('[12] 会话行逐字节不动', JSON.stringify(rowsBefore) === JSON.stringify(rowsAfter));
  check('[12] settings 行 theme=dark', JSON.parse(storeDb.readSettingsRaw()).theme === 'dark');
  // 防抖窗口混合（**不手动 saveNow**——dbPrimary 下 upsertSession 当场单行写，手动 saveNow 会走全量
  // 把标记消费掉，测不到快路径）：setSettings 后 upsertSession，再让防抖落盘自己跑 ——
  // 若 upsert 没把 settings-only 标记作废，这次落盘只写 settings 行，**新加的会话 w 就丢了**。
  store.setSettings({ theme: 'light' });
  store.upsertSession('w', sess('w')); // 新会话：单行写已进库，但 settings 行还没落
  await new Promise((r) => setTimeout(r, 450)); // 防抖 300ms + 余量：让 scheduleSave 自己触发
  check('[12] 防抖落盘没走快路径（会话变了）', store.lastSaveStats().mode !== 'db-settings', store.lastSaveStats());
  check('[12] settings 行 theme=light 落盘了（没被快路径跳过）', JSON.parse(storeDb.readSettingsRaw()).theme === 'light');
  check('[12] 新会话 w 在库里', storeDb.readRow('w') !== null);
  // setSessions 同样作废标记（结构性操作走全量）
  store.setSettings({ theme: 'system' });
  store.setSessions([sess('x'), sess('y')]); // 删掉 z/w
  check('[12] setSessions 后行数=2（全量路径生效）', storeDb.countRows() === 2, storeDb.countRows());
  // 重启读回
  store.flush();
  store.init(d12);
  check('[12] 重启 theme=system 生效', store.get().settings.theme === 'system');
  check('[12] 重启后 2 条会话都在', store.get().sessions.length === 2);
  // JSON 真源不受影响：setSettings 仍走全量 JSON 写（快路径只在 db 真源）
  store.disableDbPrimary();
  store.setSettings({ theme: 'dark' });
  store.saveNow();
  check('[12] JSON 真源仍走 mode=json', store.lastSaveStats().mode === 'json', store.lastSaveStats());
  check('[12] JSON 里 theme=dark', readJson(d12).settings.theme === 'dark');

  /* ---- [13] 结构性对账（2026-12-01「整库写摘出热路径」）：行集合没变 ⇒ 不整库重写 ----
     存在理由：渲染层的整库保存多数只是把 getState 下发的数组原样递回来（置顶/重命名/发送
     都只改一条会话的内容）。旧实现 setSessions 一律 importAll DELETE+重插全部行 ——
     真库 110 会话实测 5–11s，这就是用户报的「有时卡顿」。 */
  console.log('\n[13] setSessions 行集合没变 → db-structure 快路径（会话行逐字节不动）');
  const d13 = mkd('struct');
  store.init(d13);
  store.setSessions([sess('a'), sess('b'), sess('c')]);
  store.saveNow();
  const r13 = store.enableDbPrimary();
  check('[13] 切真源成功', r13.ok === true, r13);
  const rows13Before = storeDb.readAllRows().map((r) => r.id + '|' + r.ord + '|' + r.payload);
  // 只改 b 的内容（模拟「重命名后整库递回来」）：行集合与顺序都没变
  const list13 = store.get().sessions.slice();
  list13[1] = sess('b', { title: '改名B' });
  store.setSessions(list13);
  check('[13] 走 db-structure（不 importAll）', store.lastSaveStats().mode === 'db-structure', store.lastSaveStats());
  const rows13After = storeDb.readAllRows().map((r) => r.id + '|' + r.ord + '|' + r.payload);
  check('[13] 会话行逐字节不动（内容由 save-one 负责，这里不碰）', JSON.stringify(rows13Before) === JSON.stringify(rows13After));
  check('[13] 内存态已替换（渲染层递什么内存就是什么）', store.get().sessions[1].title === '改名B');
  // 行集合变了（真删一条）→ 必须走全量，不许被快路径吞掉
  store.setSessions([sess('a'), sess('c')]);
  check('[13] 删行后走全量（mode=db）', store.lastSaveStats().mode === 'db', store.lastSaveStats());
  check('[13] b 行真没了', storeDb.countRows() === 2 && storeDb.readRow('b') === null);
  // 顺序变了（置顶排序）→ 也必须全量（ord 是读回顺序的真源）
  store.setSessions([sess('c'), sess('a')]);
  check('[13] 换序后走全量', store.lastSaveStats().mode === 'db', store.lastSaveStats());
  check('[13] 读回顺序=新数组序', storeDb.readAllRows().map((r) => r.id).join(',') === 'c,a');
  // ephemeral 过滤同源：临时会话不算行集合成员
  store.setSessions([sess('c'), sess('a'), sess('ghost', { ephemeral: true })]);
  check('[13] 追加临时会话不算结构变化（db-structure）', store.lastSaveStats().mode === 'db-structure', store.lastSaveStats());
  check('[13] ghost 不进库', storeDb.readRow('ghost') === null);

  /* ---- [14] removeSession：真删只递 id（sessions:delete-one 的主进程那半） ---- */
  console.log('\n[14] removeSession：摘内存行 + 删 db 行，不整库');
  const okDel = store.removeSession('a');
  check('[14] 删除成功', okDel === true);
  check('[14] 走 db-delete（不 importAll）', store.lastSaveStats().mode === 'db-delete', store.lastSaveStats());
  check('[14] db 里 a 没了、c 还在', storeDb.readRow('a') === null && storeDb.readRow('c') !== null);
  check('[14] 内存里也摘了', store.get().sessions.every((s) => s.id !== 'a'));
  check('[14] 重复删/不存在的 id → false（幂等不谎报）', store.removeSession('a') === false && store.removeSession('') === false);
  // 重启读回：删掉的行不许复活
  store.flush();
  store.init(d13);
  check('[14] 重启后只剩 c', store.get().sessions.length === 1 && store.get().sessions[0].id === 'c');
  // JSON 老路：摘行 + 防抖整库（语义与旧 setSessions 相同）
  store.disableDbPrimary();
  store.setSessions([sess('a'), sess('b')]);
  store.saveNow();
  check('[14] JSON 路 removeSession 返回 true', store.removeSession('a') === true);
  store.saveNow();
  check('[14] JSON 落盘后 a 没了', readJson(d13).sessions.every((s) => s.id !== 'a'));
} catch (e) {
  fail++;
  console.error('DB-PRIMARY TESTS 异常：' + (e && e.stack || e));
} finally {
  try { store.disableDbPrimary(); } catch {}
  try { storeDb.close(); } catch {}
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}

console.log('\nDB-PRIMARY TESTS pass=' + pass + ' fail=' + fail);
if (fail) { console.error('DB-PRIMARY TESTS FAIL'); process.exit(1); }
console.log('DB-PRIMARY TESTS PASS');
process.exit(0);
})();
