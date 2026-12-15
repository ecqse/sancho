// test/test-userdata-migrate.js — userData 改名搬迁（2026-12-15 四修）：假 appData 实测全部分支
//
// 三修翻车案底：「目标不存在才搬」被一修留下的残留空壳骗过 → 开发版进空库，「什么都没有了」。
// 本测试用**真文件 + 真 SQLite**（node:sqlite，与 store-db.js 同引擎）造场景，不 mock fs：
//   [A] 无残留：mini-chat → sancho 原子改名，指纹相等，老目录消失
//   [B] 有残留空壳（三修事故现场）：空 store.db 被挪走备份（不删），真库搬成
//   [C] 目标有真数据（db 有会话行）：停手沿用 mini-chat，两个目录都原样
//   [C2] 目标 db 表空但 meta.sessionsEnc 有密文：那是加密的全部历史，不是空壳 → 停手
//   [C3] 目标 store.json 有会话：停手
//   [D] 源不存在：直接用 sancho（新装/已搬过）
//   [E] rename 被占用（Windows 上持着目录内文件句柄）：退回 mini-chat，下次再试，绝不复制
//   [F] 残留是「别的软件的 db」（无本应用表）：判不出 → 保守停手
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { resolveUserData, classifyTarget } = require('../src/main/userdata-migrate');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('ok   ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra !== undefined ? '  got: ' + JSON.stringify(extra) : '')); }
}

function mkAppData() { return fs.mkdtempSync(path.join(os.tmpdir(), 'udm-test-')); }
function mkdir(p) { fs.mkdirSync(p, { recursive: true }); return p; }
// 造一个本应用形状的库（表结构对齐 store-db.js）；rows=会话行数，enc=meta.sessionsEnc 密文
function mkDb(dir, rows, enc) {
  const db = new DatabaseSync(path.join(dir, 'store.db'));
  db.exec('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT); CREATE TABLE settings (id INTEGER PRIMARY KEY, payload TEXT); CREATE TABLE sessions (id TEXT PRIMARY KEY, ord INTEGER, payload TEXT);');
  for (let i = 0; i < rows; i++) db.prepare('INSERT INTO sessions VALUES (?,?,?)').run('s' + i, i, '{"id":"s' + i + '"}');
  if (enc) db.prepare('INSERT INTO meta VALUES (?,?)').run('sessionsEnc', enc);
  db.close();
}
const quiet = { log() {}, warn() {} };

/* [A] 无残留：整体改名 + 指纹 */
{
  const root = mkAppData();
  const legacy = mkdir(path.join(root, 'mini-chat'));
  mkDb(legacy, 3);
  fs.writeFileSync(path.join(legacy, 'store.db-wal'), 'wal-bytes'); // WAL 必须跟着目录走
  const use = resolveUserData({ appData: root, ...quiet });
  check('[A] 无残留 → 用 sancho', use === path.join(root, 'sancho'), use);
  check('[A] 老目录已消失（rename 不是 copy）', !fs.existsSync(legacy));
  check('[A] WAL 跟着目录走', fs.existsSync(path.join(use, 'store.db-wal')));
  const db = new DatabaseSync(path.join(use, 'store.db'), { readOnly: true });
  check('[A] 会话一行不少', db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n === 3);
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
}

/* [B] 三修事故现场：残留空壳（空 store.db）+ 真库在 mini-chat */
{
  const root = mkAppData();
  mkdir(path.join(root, 'sancho')); mkDb(path.join(root, 'sancho'), 0); // 一修留下的 24KB 空壳
  const legacy = mkdir(path.join(root, 'mini-chat'));
  mkDb(legacy, 5);
  const use = resolveUserData({ appData: root, ...quiet });
  check('[B] 残留空壳不挡道 → 用 sancho', use === path.join(root, 'sancho'), use);
  const db = new DatabaseSync(path.join(use, 'store.db'), { readOnly: true });
  check('[B] 真库 5 个会话都在（没进空壳）', db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n === 5);
  db.close();
  const stashed = fs.readdirSync(root).filter((n) => n.startsWith('sancho.residual-'));
  check('[B] 空壳挪走备份而非删除', stashed.length === 1 && fs.existsSync(path.join(root, stashed[0], 'store.db')), stashed);
  check('[B] 老目录已消失', !fs.existsSync(legacy));
  fs.rmSync(root, { recursive: true, force: true });
}

/* [C] 目标有真数据：停手，两边原样 */
{
  const root = mkAppData();
  mkdir(path.join(root, 'sancho')); mkDb(path.join(root, 'sancho'), 2);
  const legacy = mkdir(path.join(root, 'mini-chat')); mkDb(legacy, 5);
  const use = resolveUserData({ appData: root, ...quiet });
  check('[C] 目标有真数据 → 停手沿用 mini-chat', use === legacy, use);
  check('[C] 两个目录都原样（不并库不覆盖）', fs.existsSync(legacy) && fs.existsSync(path.join(root, 'sancho')));
  fs.rmSync(root, { recursive: true, force: true });
}

/* [C2] 加密态：sessions 表空但 meta.sessionsEnc 有密文 = 全部历史，不是空壳 */
{
  const root = mkAppData();
  mkdir(path.join(root, 'sancho')); mkDb(path.join(root, 'sancho'), 0, 'DPAPI-CIPHERTEXT');
  const legacy = mkdir(path.join(root, 'mini-chat')); mkDb(legacy, 5);
  const use = resolveUserData({ appData: root, ...quiet });
  check('[C2] 加密态目标不算空壳 → 停手', use === legacy, use);
  fs.rmSync(root, { recursive: true, force: true });
}

/* [C3] 目标 store.json 有会话：停手 */
{
  const root = mkAppData();
  mkdir(path.join(root, 'sancho'));
  fs.writeFileSync(path.join(root, 'sancho', 'store.json'), JSON.stringify({ version: 3, sessions: [{ id: 'x' }] }));
  const legacy = mkdir(path.join(root, 'mini-chat')); mkDb(legacy, 5);
  const use = resolveUserData({ appData: root, ...quiet });
  check('[C3] 目标 store.json 有会话 → 停手', use === legacy, use);
  fs.rmSync(root, { recursive: true, force: true });
}

/* [D] 源不存在：直接用 sancho */
{
  const root = mkAppData();
  const use = resolveUserData({ appData: root, ...quiet });
  check('[D] 全新机器 → 用 sancho（首启自建）', use === path.join(root, 'sancho'), use);
  mkdir(path.join(root, 'sancho')); mkDb(path.join(root, 'sancho'), 7);
  const use2 = resolveUserData({ appData: root, ...quiet });
  check('[D] 已搬过（只有 sancho）→ 继续用 sancho', use2 === path.join(root, 'sancho'), use2);
  fs.rmSync(root, { recursive: true, force: true });
}

/* [E] rename 被占用：Windows 上持着源目录内文件句柄 → renameSync 抛 EPERM/EBUSY */
{
  const root = mkAppData();
  const legacy = mkdir(path.join(root, 'mini-chat')); mkDb(legacy, 4);
  const fd = fs.openSync(path.join(legacy, 'store.db'), 'r'); // 持句柄模拟「另一实例/杀毒占用」
  let use;
  try { use = resolveUserData({ appData: root, ...quiet }); }
  finally { fs.closeSync(fd); }
  check('[E] 被占用 → 退回 mini-chat（不硬搬不复制）', use === legacy, use);
  check('[E] 真库原地未动', fs.existsSync(path.join(legacy, 'store.db')) && !fs.existsSync(path.join(root, 'sancho', 'store.db')));
  // 占用解除后下次启动能搬成
  const use2 = resolveUserData({ appData: root, ...quiet });
  check('[E] 解除占用后下次启动搬成', use2 === path.join(root, 'sancho'), use2);
  fs.rmSync(root, { recursive: true, force: true });
}

/* [F] 残留 db 不是本应用的（无表）：判不出 → 保守停手 */
{
  const root = mkAppData();
  mkdir(path.join(root, 'sancho'));
  const other = new DatabaseSync(path.join(root, 'sancho', 'store.db'));
  other.exec('CREATE TABLE someone_else (x)'); other.close();
  const legacy = mkdir(path.join(root, 'mini-chat')); mkDb(legacy, 5);
  check('[F] classifyTarget 对陌生库判 data（保守）', classifyTarget(path.join(root, 'sancho')) === 'data');
  const use = resolveUserData({ appData: root, ...quiet });
  check('[F] 陌生残留 → 停手沿用 mini-chat', use === legacy, use);
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('\nUSERDATA-MIGRATE TESTS ' + (fail ? 'FAIL' : 'PASS') + ' pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);