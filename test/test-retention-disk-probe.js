// test/test-retention-disk-probe.js — tools/retention-disk-probe.js 冒烟（纯 node，node:sqlite 内置）
//
// 为什么值得测：这个探针是 e2e-retention.ps1「磁盘真源」那五条断言的**唯一眼睛**。
// 它判错的两个方向都很难被当场发现：
//   · 判宽（假绿）：库打不开/查不了时静默返回「全 false」→ ps1 把「没测到」读成「删干净了」；
//   · 判窄（假红）：拿字节匹配判「删没删」→ SQLite 空闲页/-wal 里残留的旧 payload 被读成「还在」。
// 所以四条判据各一条用例：活行事实 / 字节残留但 SQL 已删 / 缺库=红 / 坏库=红。
// 夹具用 node:sqlite 现建（与产品 store-db 同一个内置模块，不引原生依赖）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const root = path.join(__dirname, '..');
const PROBE = path.join(root, 'tools', 'retention-disk-probe.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-probe-'));

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''); console.log(line); console.error(line); }
}
function run(dir) {
  const r = spawnSync(process.execPath, [PROBE, dir], { encoding: 'utf8', timeout: 30000 });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
function flag(out, key) { return new RegExp('^' + key + '=(.*)$', 'm').exec(out); }
function mkdb(dir, ids, tier) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'store.db'));
  db.exec('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT); CREATE TABLE settings (id INTEGER PRIMARY KEY, payload TEXT); CREATE TABLE sessions (id TEXT PRIMARY KEY, ord INTEGER, payload TEXT);');
  db.prepare("INSERT INTO meta (k, v) VALUES ('source', 'db')").run();
  db.prepare('INSERT INTO settings (id, payload) VALUES (1, ?)').run(JSON.stringify({ retention: tier }));
  const ins = db.prepare('INSERT INTO sessions (id, ord, payload) VALUES (?, ?, ?)');
  ids.forEach((id, i) => ins.run(id, i, JSON.stringify({ id, title: id, messages: [{ role: 'user', content: 'body-' + id }] })));
  db.close();
}

console.log('\n[1] 活行事实：该删的不在、该留的在、档位取真值');
{
  const d = path.join(TMP, 'live');
  mkdb(d, ['fresh-1', 'longlived-1', 'undated-1'], '7d');
  const r = run(d);
  check('exit 0 + PROBE-OK', r.status === 0 && /PROBE-OK/.test(r.out), r);
  check('HAS-STALE=False（已删）', flag(r.out, 'HAS-STALE')[1] === 'False', r.out);
  check('三个 keeper 全 True', ['HAS-FRESH', 'HAS-LONGLIVED', 'HAS-UNDATED'].every((k) => flag(r.out, k)[1] === 'True'), r.out);
  check('TIER-7D=True（JSON.parse 取真值）', flag(r.out, 'TIER-7D')[1] === 'True', r.out);
  check('ROW-COUNT=3', flag(r.out, 'ROW-COUNT')[1] === '3', r.out);
  check('META-SOURCE=db', flag(r.out, 'META-SOURCE')[1] === 'db', r.out);
}

console.log('\n[2] 字节残留但 SQL 已删：不许假红（探针存在的理由）');
{
  const d = path.join(TMP, 'residue');
  mkdb(d, ['stale-1', 'fresh-1'], '7d');
  // 删行：SQLite 只标记空闲页，payload 字节仍留在主文件里
  const db = new DatabaseSync(path.join(d, 'store.db'));
  db.prepare("DELETE FROM sessions WHERE id = 'stale-1'").run();
  db.close();
  const bytes = fs.readFileSync(path.join(d, 'store.db'));
  check('前提：stale-1 的字节确实还在文件里（否则本用例空转）', bytes.includes(Buffer.from('body-stale-1')));
  const r = run(d);
  check('SQL 判已删（HAS-STALE=False），不被残留字节骗', r.status === 0 && flag(r.out, 'HAS-STALE')[1] === 'False', r.out);
  check('keeper 不受影响', flag(r.out, 'HAS-FRESH')[1] === 'True', r.out);
}

console.log('\n[3] 缺库 = 红（不许静默全 false 洗成绿）');
{
  const d = path.join(TMP, 'missing');
  fs.mkdirSync(d, { recursive: true });
  const r = run(d);
  check('exit 2 + PROBE-ERROR', r.status === 2 && /PROBE-ERROR=store.db missing/.test(r.out), r);
  check('不打印任何 HAS-* 事实（没测到就不许摆事实）', !/HAS-STALE=/.test(r.out), r.out);
}

console.log('\n[4] 坏库 = 红（打不开/查不了都说原因）');
{
  const d = path.join(TMP, 'corrupt');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'store.db'), 'this is not a sqlite database at all');
  const r = run(d);
  check('exit 2 + PROBE-ERROR（open failed）', r.status === 2 && /PROBE-ERROR=/.test(r.out), r);
}
{
  // 库能开但表缺（半份库）：查询失败也要红，不许返回半套事实
  const d = path.join(TMP, 'half');
  fs.mkdirSync(d, { recursive: true });
  const db = new DatabaseSync(path.join(d, 'store.db'));
  db.exec('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);');
  db.close();
  const r = run(d);
  check('exit 2 + PROBE-ERROR（query failed）', r.status === 2 && /PROBE-ERROR=query failed/.test(r.out), r);
}

console.log('\n[5] 档位不是 7d 时如实 False（不猜格式）');
{
  const d = path.join(TMP, 'tier');
  mkdb(d, ['fresh-1'], 'forever');
  const r = run(d);
  check('TIER-7D=False', r.status === 0 && flag(r.out, 'TIER-7D')[1] === 'False', r.out);
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\nRETENTION-DISK-PROBE-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
