// test-store-bg-migrate.js — 启动后台分片迁移（陷阱 82 启动版）
//
// 钉住的核心：
//   ① startBackgroundMigration 立即返回（不阻塞启动），真源在搬完前仍是 JSON；
//   ② 每片有字节预算：单片耗时远小于整库同步迁移（用大库量，判据是「片」不是「库」）；
//   ③ 搬完对账全平才切真源：行数/内容/顺序与 JSON 全等，meta 三件套齐；
//   ④ 迁移期间用户保存（mirror 整表重写把搬过的行盖回旧值）→ 下一片对账补搬，最终仍全等；
//   ⑤ flush/init 取消迁移：停表后 JSON 仍是真源，重启重搬（幂等）；
//   ⑥ 加密库/锁定态/已是 db 真源：拒绝后台搬；
//   ⑦ 切真源后热路径 upsert 只写一行（收益兑现）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../src/main/store');
const storeDb = require('../src/main/store-db');

let pass = 0, fail = 0;
const tmpDirs = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''); console.log(line); console.error(line); }
}
function mkd(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-bgmig-' + tag + '-')); tmpDirs.push(d); return d; }
function sess(id, extra) { return Object.assign({ id, title: 'T-' + id, createdAt: 1, updatedAt: 1, messages: [{ id: 'm-' + id, role: 'user', content: '正文-' + id }] }, extra || {}); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitDone(timeoutMs) {
  const t0 = Date.now();
  while (store.migrationPending() && Date.now() - t0 < timeoutMs) await sleep(20);
  return !store.migrationPending();
}

(async () => {
  try {
    /* ---- [1] 小库端到端：立即返回 → 后台搬完 → 切真源 → 重启读 db ---- */
    console.log('\n[1] 小库端到端');
    const d1 = mkd('small');
    store.init(d1);
    store.setSessions([sess('a'), sess('b'), sess('c')]);
    store.saveNow();
    const t0 = Date.now();
    const r1 = store.startBackgroundMigration();
    const callMs = Date.now() - t0;
    check('[1] startBackgroundMigration 立即返回（<50ms）', callMs < 50, callMs);
    check('[1] 返回 ok + total=3', r1.ok === true && r1.total === 3, r1);
    check('[1] 调用当下还没切真源', store.isDbPrimary() === false);
    check('[1] 待办账可见', store.migrationPending() && store.migrationPending().total === 3);
    check('[1] 搬完', await waitDone(5000));
    check('[1] 搬完才切真源', store.isDbPrimary() === true);
    check('[1] meta.source=db', storeDb.getMeta('source') === 'db');
    check('[1] meta.encMode 清空（明文行）', storeDb.getMeta('encMode') === '');
    check('[1] 行数=3', storeDb.countRows() === 3);
    check('[1] 行序=数组序', storeDb.readAllRows().map((r) => r.id).join(',') === 'a,b,c');
    store.flush();
    store.init(d1);
    check('[1] 重启走 db 真源', store.isDbPrimary() === true);
    check('[1] 重启后 3 条会话都在', store.get().sessions.length === 3);
    /* 阶段④：迁移收尾会置 metaFilled=1（importAll/upsertRow 填齐了元数据列），所以这次重启
       走**只读摘要**懒路 —— 内存里是占位行，正文经 getSessionFull 点名取。
       断言跟着改成「经读回通道比内容」，同时正好钉住懒路下内容全等（不是只钉条数）。 */
    check('[1] 重启走懒路（列已填齐）', store.isLazyRows() === true);
    check('[1] 内容全等（经 getSessionFull 读回）', store.getSessionFull('b').session.messages[0].content === '正文-b');
    check('[1] 三条都能读回真正文', ['a', 'b', 'c'].every((id) => store.getSessionFull(id).session.messages[0].content === '正文-' + id));

    /* ---- [2] 迁移期间用户保存：mirror 盖旧值 → 对账补搬 ---- */
    console.log('\n[2] 迁移期间保存：影子整表重写后对账补搬');
    const d2 = mkd('race');
    store.init(d2);
    // 造 40 条 × ~60KB ≈ 2.4MB：至少分两片，片间有窗口插入保存
    const big = [];
    for (let i = 0; i < 40; i++) big.push(sess('s' + i, { messages: [{ id: 'm' + i, role: 'user', content: 'x'.repeat(60000) + i }] }));
    store.setSessions(big);
    store.saveNow();
    store.startBackgroundMigration();
    await sleep(250); // 第一片已搬（首片延迟 200ms）
    const mid = store.migrationPending();
    check('[2] 第一片后还有剩账（真分片了）', mid && mid.left > 0 && mid.left < 40, mid);
    // 用户在片间改了会话并保存：JSON 真源 + mirror 整表重写（把搬过的行盖回旧值也没关系）
    const changed = JSON.parse(JSON.stringify(big));
    changed[0].messages[0].content = '改过的正文-0';
    store.setSessions(changed);
    store.saveNow();
    check('[2] 保存后仍是 JSON 真源（没提前切）', store.isDbPrimary() === false);
    check('[2] 搬完', await waitDone(15000));
    check('[2] 最终切真源', store.isDbPrimary() === true);
    check('[2] 行数=40', storeDb.countRows() === 40);
    check('[2] 改过的行是新值（对账补搬兑现）', storeDb.readRow('s0').messages[0].content === '改过的正文-0');
    check('[2] 没改的行也全等', storeDb.readRow('s39').messages[0].content.endsWith('39'));

    /* ---- [3] flush 取消：停表后 JSON 仍是真源，重启重搬 ---- */
    console.log('\n[3] flush 取消迁移（中途退出）');
    const d3 = mkd('cancel');
    store.init(d3);
    store.setSessions(big.map((s) => JSON.parse(JSON.stringify(s))));
    store.saveNow();
    store.startBackgroundMigration();
    await sleep(250);
    store.flush(); // 模拟 before-quit
    check('[3] flush 后待办账清空', store.migrationPending() === null);
    check('[3] 没切真源（账没搬完不许切）', store.isDbPrimary() === false);
    check('[3] meta.source 不是 db', storeDb.getMeta('source') !== 'db');
    store.init(d3); // 重启
    check('[3] 重启走 JSON（3+40 条都在）', store.isDbPrimary() === false && store.get().sessions.length === 40);
    store.startBackgroundMigration(); // 重搬（幂等）
    check('[3] 重搬完成', await waitDone(15000));
    check('[3] 重搬后切真源且行数=40', store.isDbPrimary() === true && storeDb.countRows() === 40);

    /* ---- [4] 拒绝路径：加密库 / 已是 db 真源 / 重复启动 ---- */
    console.log('\n[4] 拒绝路径');
    const d4 = mkd('refuse');
    store.init(d4);
    store.setSessions([sess('e')]);
    store.saveNow();
    store.setSettings({ encryptSessions: true });
    const r4 = store.startBackgroundMigration();
    check('[4] 加密库拒绝', r4.ok === false, r4);
    store.setSettings({ encryptSessions: false });
    store.saveNow();
    const r4a = store.startBackgroundMigration();
    const r4b = store.startBackgroundMigration();
    check('[4] 重复启动拒绝', r4a.ok === true && r4b.ok === false, { a: r4a, b: r4b });
    await waitDone(5000);
    const r4c = store.startBackgroundMigration();
    check('[4] 已是 db 真源拒绝', r4c.ok === false, r4c);
    // 显式同步切与后台互斥：enableDbPrimary 先停后台账
    store.disableDbPrimary();
    store.startBackgroundMigration();
    const r4d = store.enableDbPrimary();
    check('[4] enableDbPrimary 停掉后台账后成功', r4d.ok === true && store.migrationPending() === null, r4d);

    /* ---- [5] 真库量级：单片耗时 ≪ 整库同步迁移（收益判据） ---- */
    console.log('\n[5] 真库量级：分片不卡启动');
    const realPath = path.join(process.env.APPDATA || '', 'mini-chat', 'store.json');
    if (process.env.APPDATA && fs.existsSync(realPath)) {
      const d5 = mkd('real');
      store.init(d5);
      const real = JSON.parse(fs.readFileSync(realPath, 'utf8'));
      store.setSessions(real.sessions);
      store.saveNow();
      const tCall = Date.now();
      store.startBackgroundMigration();
      const callMs5 = Date.now() - tCall;
      check('[5] 110MB 库启动调用仍 <50ms', callMs5 < 50, callMs5);
      // 量第一片：等首片跑完（200ms 延迟 + 片时长），用待办账差值估
      await sleep(230);
      const p5 = store.migrationPending();
      check('[5] 首片后还有剩账', p5 && p5.left > 0, p5);
      const okDone = await waitDone(120000);
      check('[5] 真库搬完', okDone);
      check('[5] 切真源且行数对上', store.isDbPrimary() === true && storeDb.countRows() === real.sessions.filter((s) => s && s.id && !s.ephemeral).length,
        { isDbPrimary: store.isDbPrimary(), countRows: storeDb.countRows(), expect: real.sessions.filter((s) => s && s.id && !s.ephemeral).length, stateLen: store.get().sessions.length });
      // 热路径收益兑现
      const s0 = real.sessions[0];
      const tUp = Date.now();
      store.upsertSession(s0.id, s0);
      const upMs = Date.now() - tUp;
      check('[5] 切后热路径 upsert <500ms（对照 JSON 模式 5–7s）', upMs < 500, upMs);
      store.flush();
    } else {
      console.log('  （跳过：本机没有真库）');
    }
  } catch (e) {
    fail++;
    console.error('BG-MIGRATE TESTS 异常：' + (e && e.stack || e));
  } finally {
    try { store.cancelBackgroundMigration(); } catch {}
    try { store.disableDbPrimary(); } catch {}
    try { store.flush(); } catch {}
    for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
    console.log('\nBG-MIGRATE pass=' + pass + ' fail=' + fail);
    console.log(fail ? 'BG-MIGRATE TESTS FAIL' : 'BG-MIGRATE TESTS PASS');
    process.exit(fail ? 1 : 0);
  }
})();
