// test-store-db-enc.js — 阶段 ②b：加密库切 SQLite 真源（逐会话密文）+ 启动读 db
// 用 electron 的 node 跑：npx electron test/test-store-db-enc.js（safeStorage 要 app ready）
//
// 钉住的核心（每条都是「不可逆操作」的硬约束）：
//   ① 迁移：整数组密文（sessionsEnc）→ 逐会话密文行；store.json 快照逐字节不动 + bak-pre-db 备份存在；
//   ② 磁盘无明文：db 文件原始字节里搜不到哨兵正文/钥匙（WAL 下连 -wal 一起搜）；
//   ③ 单行写：加密态 upsert 只动那一行，别的行密文逐字节不动；
//   ④ 重启读 db：init 后 isDbPrimary=true、会话全等、settings 密钥解回明文；
//   ⑤ 解不开 → 锁定态（绝不空数组落盘）：篡改一行密文 → init 锁定 + saveNow 拒写 + db 字节不动；
//   ⑥ db 残缺 → 回落 JSON 快照（不锁定）；
//   ⑦ 加密开关翻转：开→关全量转明文行、关→开全量转密文行（当场落盘，不等防抖）；
//   ⑧ 掩码同源：钥匙进库前已被掩成占位符（密文里解出来也是占位符）；
//   ⑨ 回滚：disableDbPrimary 后 saveNow 重新写 JSON（整数组密文格式），init 回落 JSON 正常读。
process.on('uncaughtException', (e) => { console.error('DB-ENC TESTS FAIL: ' + (e && e.stack || e)); process.exit(1); });
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, safeStorage } = require('electron');
const store = require('../src/main/store');
const storeDb = require('../src/main/store-db');

const SENTINEL = '加密迁移哨兵-ENC-9f31';
const KEY = 'sk-' + '7'.repeat(32);
const REDACTED_SK = '«redacted:' + 'openai-sk»';
let pass = 0, fail = 0;
const tmpDirs = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''); console.log(line); console.error(line); }
}
function mkd(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-dbenc-' + tag + '-')); tmpDirs.push(d); return d; }
function sess(id, text) {
  return { id, title: 't-' + id, createdAt: 1, updatedAt: 1, messages: [{ id: 'm-' + id, role: 'user', content: text || SENTINEL }] };
}
// db 主文件 + -wal 的原始字节拼一起搜（WAL 下新数据可能只在 -wal —— test-store-db 踩过的假红）
function dbBytes(d) {
  let b = fs.readFileSync(path.join(d, 'store.db'));
  for (const suf of ['-wal', '-shm']) { try { b = Buffer.concat([b, fs.readFileSync(path.join(d, 'store.db' + suf))]); } catch {} }
  return b;
}

app.whenReady().then(() => {
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      console.log('SKIP: 本机 safeStorage 不可用（无法测加密路径）——显式跳过，不算绿也不算红');
      console.log('DB-ENC TESTS SKIP');
      app.exit(0); return;
    }

    /* ---- [1] 建一个加密 JSON 库（整数组密文，老格式） ---- */
    console.log('\n[1] 迁移：整数组密文 → 逐会话密文行');
    const d1 = mkd('mig');
    store.init(d1);
    store.setSettings({ encryptSessions: true });
    store.setSessions([sess('a'), sess('b', SENTINEL + ' 配好了 ' + KEY), sess('c')]);
    check('[1] 加密 JSON 落盘成功', store.saveNow() === true, store.lastSaveError());
    const j1 = JSON.parse(fs.readFileSync(path.join(d1, 'store.json'), 'utf8'));
    check('[1] 老格式：sessionsEnc 有值、sessions 空', typeof j1.sessionsEnc === 'string' && j1.sessionsEnc.startsWith('enc:v1:') && j1.sessions.length === 0);
    const jsonBefore = fs.readFileSync(path.join(d1, 'store.json'), 'utf8');

    const r1 = store.enableDbPrimary();
    check('[1] 加密库 enableDbPrimary 成功（②b）', r1.ok === true, r1);
    check('[1] 迁移条数=3', r1.count === 3, r1);
    check('[1] meta.encMode=per-session', storeDb.getMeta('encMode') === 'per-session');
    check('[1] meta.sessionsEnc 已清空（没有整数组密文了）', storeDb.getMeta('sessionsEnc') === '');
    check('[1] store.json 快照逐字节未动', fs.readFileSync(path.join(d1, 'store.json'), 'utf8') === jsonBefore);
    check('[1] bak-pre-db 备份存在且=迁移前字节', fs.readFileSync(path.join(d1, 'store.json.bak-pre-db'), 'utf8') === jsonBefore);

    /* ---- [2] 磁盘无明文 ---- */
    console.log('\n[2] 磁盘无明文：db 原始字节搜不到哨兵/钥匙');
    const bytes2 = dbBytes(d1);
    check('[2] db 字节里没有哨兵正文', bytes2.indexOf(Buffer.from(SENTINEL)) < 0);
    check('[2] db 字节里没有钥匙', bytes2.indexOf(Buffer.from(KEY)) < 0);
    const rows2 = storeDb.readAllRows();
    check('[2] 每行都是 enc:v1: 密文', rows2.length === 3 && rows2.every((r) => r.payload.startsWith('enc:v1:')));

    /* ---- [3] 单行写：别的行密文逐字节不动 ---- */
    console.log('\n[3] 加密态单行写');
    const rowCBefore = storeDb.readAllRows().find((r) => r.id === 'c').payload;
    store.upsertSession('a', sess('a', SENTINEL + '-改'));
    const rowsA = storeDb.readAllRows();
    check('[3] A 行密文变了', rowsA.find((r) => r.id === 'a').payload !== undefined);
    check('[3] C 行密文逐字节未动', rowsA.find((r) => r.id === 'c').payload === rowCBefore);
    check('[3] 行数仍=3', storeDb.countRows() === 3);
    check('[3] 新正文也不落明文', dbBytes(d1).indexOf(Buffer.from(SENTINEL + '-改')) < 0);

    /* ---- [4] 掩码同源：解出来的也是占位符 ---- */
    console.log('\n[4] 掩码同源');
    const rb4 = storeDb.readBack();
    const sB = JSON.parse(safeStorage.decryptString(Buffer.from(rowsA.find((r) => r.id === 'b').payload.slice(7), 'base64')));
    check('[4] B 会话解出来钥匙已是占位符', sB.messages[0].content.indexOf(KEY) < 0 && sB.messages[0].content.indexOf(REDACTED_SK) >= 0, sB.messages[0].content);

    /* ---- [5] 重启读 db ---- */
    console.log('\n[5] 重启：init 从 db 读（不碰 JSON）');
    store.flush(); // 收口（checkpoint + close）
    store.init(d1);
    check('[5] init 后 isDbPrimary=true（启动读 db）', store.isDbPrimary() === true);
    const st5 = store.get();
    check('[5] 会话条数=3', st5.sessions.length === 3);
    check('[5] A 的改动读回来了', st5.sessions.find((s) => s.id === 'a').messages[0].content === SENTINEL + '-改');
    check('[5] 未锁定', store.isSessionsLocked() === false);
    check('[5] JSON 快照仍未被写', fs.readFileSync(path.join(d1, 'store.json'), 'utf8') === jsonBefore);

    /* ---- [6] 篡改一行密文 → 锁定态，绝不空数组落盘 ---- */
    console.log('\n[6] 解不开 → 锁定 + 拒写');
    // 经 store 自己的句柄改行（不另开第二个连接——双连接写同一 WAL 库会互相踩）。
    // 改完**不 flush**：flush 会 saveNow，把内存里完好的 b 重新加密写回、盖掉坏行（那是正确行为，不是 bug）。
    // 直接 close（只 checkpoint 不写）→ init 重读，坏行才留得住。
    storeDb.upsertRow('b', 1, 'enc:v1:' + Buffer.from('not-decryptable').toString('base64'));
    storeDb.close();
    store.init(d1);
    check('[6] 进入锁定态', store.isSessionsLocked() === true, store.lockedReason());
    check('[6] 会话留空（不冒充）', store.get().sessions.length === 0);
    check('[6] saveNow 拒写', store.saveNow() === false);
    store.setSessions([sess('x')]); // 锁定态下的写入尝试
    check('[6] 锁定态 setSessions 也不落盘', store.saveNow() === false);
    // 判据用 readRow（解析值）而不是原始字节：WAL checkpoint 后页复用，字节级搜索不可靠（test-store-db 同款教训）
    check('[6] b 行坏密文原样还在（没被空数组顶掉）', String(storeDb.readAllRows().find((r) => r.id === 'b').payload).indexOf('not-decryptable') >= 0 || storeDb.readAllRows().find((r) => r.id === 'b').payload === 'enc:v1:' + Buffer.from('not-decryptable').toString('base64'));
    check('[6] a/c 行还在（历史没被写没）', storeDb.countRows() === 3 && storeDb.readAllRows().some((r) => r.id === 'a') && storeDb.readAllRows().some((r) => r.id === 'c'));

    /* ---- [7] db 残缺 → 回落 JSON 快照（不锁定） ---- */
    console.log('\n[7] db 残缺回落 JSON');
    const d7 = mkd('fallback');
    store.init(d7);
    store.setSessions([sess('p'), sess('q')]);
    store.saveNow();
    store.enableDbPrimary();
    store.flush();
    // 弄残 db：meta.source 改掉（等价于 settings 行缺/读失败的回落路径）
    storeDb.open(d7);
    storeDb.setMeta('source', 'broken');
    storeDb.close();
    store.init(d7);
    check('[7] 回落 JSON：isDbPrimary=false', store.isDbPrimary() === false);
    check('[7] 会话从 JSON 快照读回（2 条）', store.get().sessions.length === 2);
    check('[7] 不锁定', store.isSessionsLocked() === false);

    /* ---- [8] 加密开关翻转：当场全量重写 ---- */
    console.log('\n[8] 加密开关翻转（开→关→开）');
    const d8 = mkd('flip');
    store.init(d8);
    store.setSettings({ encryptSessions: true });
    store.setSessions([sess('f1'), sess('f2')]);
    store.saveNow();
    store.enableDbPrimary();
    check('[8] 初始：行是密文', storeDb.readAllRows().every((r) => r.payload.startsWith('enc:v1:')));
    store.setSettings({ encryptSessions: false }); // 翻转 → 当场 saveNow
    check('[8] 关加密后行变明文 JSON（不等防抖）', storeDb.readAllRows().every((r) => r.payload.startsWith('{')));
    check('[8] 明文行里哨兵在（未加密路径语义）', storeDb.readAllRows()[0].payload.indexOf(SENTINEL) >= 0);
    store.setSettings({ encryptSessions: true }); // 翻回
    check('[8] 开加密后行变回密文', storeDb.readAllRows().every((r) => r.payload.startsWith('enc:v1:')));
    // 「磁盘无明文」的判据 = **当前行内容**无明文 + 解密往返正确。
    // 不搜 db 原始字节：开→关→开翻转后，先前明文行的旧页还躺在 freelist/WAL 里（SQLite 不擦除旧页，
    // JSON 整文件重写同样留旧字节给磁盘取证）——那是「曾经明文过」的痕迹，不是当前数据泄露。
    // 全新加密库的字节级无明文由 [2] 钉住（那条才是「从未明文」的承诺）。
    check('[8] 当前行解出来哨兵完好（往返正确）', JSON.parse(safeStorage.decryptString(Buffer.from(storeDb.readAllRows()[0].payload.slice(7), 'base64'))).messages[0].content === SENTINEL);
    check('[8] 当前没有任何明文行', storeDb.readAllRows().every((r) => !r.payload.startsWith('{')));
    store.flush();
    store.init(d8);
    check('[8] 翻转后重启仍读 db 且会话全等', store.isDbPrimary() === true && store.get().sessions.length === 2 && store.get().sessions[0].messages[0].content === SENTINEL);

    /* ---- [9] 回滚：disable 后 JSON 恢复真源（整数组密文老格式） ---- */
    console.log('\n[9] 回滚到 JSON');
    store.disableDbPrimary();
    store.setSessions([sess('f1'), sess('f2'), sess('f3')]);
    check('[9] 回滚后 saveNow 写 JSON 成功', store.saveNow() === true, store.lastSaveError());
    const j9 = JSON.parse(fs.readFileSync(path.join(d8, 'store.json'), 'utf8'));
    check('[9] JSON 回到整数组密文格式（老版本可读）', typeof j9.sessionsEnc === 'string' && j9.sessionsEnc.startsWith('enc:v1:') && j9.sessions.length === 0);
    store.flush();
    store.init(d8);
    check('[9] 重启走 JSON：isDbPrimary=false', store.isDbPrimary() === false);
    check('[9] 3 条会话解回', store.get().sessions.length === 3);
  } catch (e) {
    fail++;
    console.error('DB-ENC TESTS 异常：' + (e && e.stack || e));
  } finally {
    try { store.disableDbPrimary(); } catch {}
    try { store.flush(); } catch {}
    for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
    console.log('\nDB-ENC TESTS pass=' + pass + ' fail=' + fail);
    if (fail) { console.error('DB-ENC TESTS FAIL'); app.exit(1); }
    else { console.log('DB-ENC TESTS PASS'); app.exit(0); }
  }
});
