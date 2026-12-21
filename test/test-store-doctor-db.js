// test/test-store-doctor-db.js — store-doctor 的「真源感知」单测（纯 node）
//
// 背景（2026-12「用一会就卡」批次）：真库早已切 SQLite 真源（store.db），但 store-doctor 的
// 全部命令只读/只写 store.json —— 那是切真源那一刻的旧快照，应用根本不读它。后果两种，都很贵：
//   ① report 量的是三周前的旧库 → **读数撒谎**（拿它判「瘦身有没有生效」必然判错）；
//   ② trim 写的是应用不读的快照 → **白改**（这就是「档案里 trim 过、库还在涨」的原因）。
//
// 手法与 test-store-doctor-trim.js 同族：APPDATA 指到临时目录（假 userData），写操作从仓库副本跑
// （副本里没有 electron → ensureClosed 闸门放行，写盘路径才真被执行到）。差别只有一处：这里的
// 夹具**同时**摆一份陈旧的 store.json 和一份 meta.source='db' 的 store.db，然后断言
// 「被读/被写的一定是 db，快照逐字节不动」。
//
// 钉住的判据：
//   ① report 读真源（会话数来自 db，旧快照里的会话不得出现），且明说 json snapshot 是旧快照；
//   ② trim-reasoning 写真源：db 行被截、**快照逐字节不动**、备份是 .db 且在 userData 下；
//   ③ 二次运行幂等（不空写 db 行）；
//   04 trim-tools 同比（反向那一半：绝不动 reasoning）；
//   ⑤ export 读真源（导出的是 db 里的会话，不是快照里的）；
//   ⑥ 加密态（sessionsEnc 非空）直接拒绝：一个字不写；
//   ⑦ 其余写命令（archive / set-workspace / fix-tools / redact-secrets）db 真源下明确拒绝，
//      且 db 行与快照都不动 —— 宁可拒绝也不静默白改；
//   ⑧ 有 store.db 但 meta.source≠'db'（JSON 真源机器）→ 仍按老路走 store.json，语义一字不变。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const DOCTOR = path.join(root, 'tools', 'store-doctor.js');
const storeDb = require(path.join(root, 'src', 'main', 'store-db'));

let pass = 0, fail = 0;
const tmpDirs = [];
function check(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) {
    console.log('FAIL ' + name + ' -> ' + e.message);
    console.error('FAIL ' + name + ' -> ' + e.message); // 陷阱 19：只回显 stderr 的运行器也必须能看到
    fail++;
  }
}

const LONG = 6000;      // 超 4KB 档的正文
const LIMIT = 4 * 1024;
const rep = (ch, n) => ch.repeat(n);

/* 真源里的会话（id 与快照完全不同：谁被读到一眼可辨） */
function dbSessions() {
  return [{
    id: 'truth-1', title: 'truth-session', createdAt: 1000, updatedAt: 2000,
    messages: [
      {
        id: 'm1', role: 'assistant', content: 'answer-body',
        reasoning: rep('R', LONG),
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
        tool_results: [{ tool_call_id: 'c1', content: rep('T', LONG) }],
      },
      { id: 'm2', role: 'assistant', content: 'short', reasoning: rep('S', 100) },
    ],
  }];
}
const staleSnapshot = () => ({
  version: 3, settings: { workspace: '' },
  sessions: [{ id: 'stale-1', title: 'stale-snapshot', updatedAt: 1, messages: [{ id: 'x', role: 'user', content: 'old' }] }],
});

/* 假 userData：陈旧 store.json + 真 store.db（meta.source='db'） */
function makeDbProfile(over) {
  const o = over || {};
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-db-'));
  tmpDirs.push(tmp);
  const ud = path.join(tmp, 'mini-chat');
  fs.mkdirSync(ud, { recursive: true });
  const file = path.join(ud, 'store.json');
  fs.writeFileSync(file, JSON.stringify(staleSnapshot(), null, 2), 'utf8');
  if (!storeDb.open(ud)) throw new Error('夹具建库失败：' + storeDb.lastError());
  if (!storeDb.importAll(o.sessions || dbSessions(), { workspace: '' }, '')) throw new Error('importAll 失败：' + storeDb.lastError());
  storeDb.setMeta('storeVersion', '3');
  storeDb.setMeta('source', o.source || 'db'); // ⑧ 用 o.source='json' 造「有 db 但 JSON 才是真源」的机器
  if (o.sessionsEnc) storeDb.setMeta('sessionsEnc', o.sessionsEnc);
  storeDb.close();
  return { tmp, ud, file, dbFile: path.join(ud, 'store.db') };
}

/* 只造 store.json 的假 userData（无 store.db → JSON 真源） */
function makeJsonProfile() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-json-'));
  tmpDirs.push(tmp);
  const ud = path.join(tmp, 'mini-chat');
  fs.mkdirSync(ud, { recursive: true });
  const file = path.join(ud, 'store.json');
  fs.writeFileSync(file, JSON.stringify(staleSnapshot(), null, 2), 'utf8');
  return { tmp, ud, file };
}

function copyRepo() {
  if (copyRepo._dir) return copyRepo._dir;
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-db-copy-'));
  tmpDirs.push(copy);
  fs.mkdirSync(path.join(copy, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(copy, 'src', 'main'), { recursive: true });
  fs.copyFileSync(DOCTOR, path.join(copy, 'tools', 'store-doctor.js'));
  // 工具 require 的模块必须跟着搬（漏一个 = 副本里 MODULE_NOT_FOUND，整条写盘路径「没测」）
  for (const m of ['blobs.js', 'secrets.js', 'store-db.js']) {
    fs.copyFileSync(path.join(root, 'src', 'main', m), path.join(copy, 'src', 'main', m));
  }
  copyRepo._dir = copy;
  return copy;
}

// inCopy 默认 true（写命令必须从副本跑才过得了 ensureClosed 闸门）；只读命令可传 false 直跑本仓库
function run(cmd, args, profile, inCopy) {
  const env = Object.assign({}, process.env, { APPDATA: profile.tmp });
  delete env.ELECTRON_RUN_AS_NODE;
  const cwd = inCopy === false ? root : copyRepo();
  const r = spawnSync(process.execPath, [path.join(cwd, 'tools', 'store-doctor.js'), cmd].concat(args || []), {
    cwd, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

/* 读 db 真源（测试进程自己的句柄；读完即关，避免 Windows 上锁住临时目录） */
function readDb(profile) {
  if (!storeDb.open(profile.ud)) throw new Error('读库失败：' + storeDb.lastError());
  const rows = storeDb.readAllRows();
  storeDb.close();
  assert.ok(rows, 'readAllRows 失败：' + storeDb.lastError());
  return rows.map((r) => ({ id: r.id, ord: r.ord, payload: r.payload, obj: JSON.parse(r.payload) }));
}

const msgOf = (sess, id) => sess.messages.find((m) => m.id === id);

/* ---- ① report 只读真源：量的是 db，不是三周前的旧快照 ---- */
check('report：读 db 真源（旧快照里的会话不得出现），且标明快照日期', () => {
  const p = makeDbProfile();
  const r = run('report', [], p, false);
  assert.strictEqual(r.code, 0, 'report 应正常退出：\n' + r.out);
  assert.ok(/== store\.db \(source of truth\) ==/.test(r.out), 'report 没认 db 真源：\n' + r.out);
  assert.ok(/^sessions\s+: 1$/m.test(r.out), '会话数应来自 db（1 条）：\n' + r.out);
  assert.ok(!/stale-snapshot/.test(r.out), 'report 把旧快照里的会话算进来了：\n' + r.out);
  assert.ok(/json snapshot/.test(r.out), '没提示 store.json 是旧快照：\n' + r.out);
  assert.ok(/payload total/.test(r.out), '缺 payload total（db 含空闲页，别只报文件大小）：\n' + r.out);
});

/* ---- ② trim-reasoning 写真源 + 快照逐字节不动 + 备份是 .db ---- */
check('trim-reasoning：截的是 db 行、store.json 快照逐字节不动、备份是 .db', () => {
  const p = makeDbProfile();
  const snapBefore = fs.readFileSync(p.file);
  const r = run('trim-reasoning', [], p);
  assert.strictEqual(r.code, 0, '应正常退出：\n' + r.out);
  assert.ok(/\[OK\] trimmed 1 reasoning trace\(s\)/.test(r.out), 'db 里只有 m1 超档，应截 1 条：\n' + r.out);
  const rows = readDb(p);
  const m1 = msgOf(rows[0].obj, 'm1');
  assert.ok(m1.reasoning.startsWith(rep('R', LIMIT)), '应保留头 4KB');
  assert.strictEqual(m1.reasoningTrimmedFrom, LONG, 'reasoningTrimmedFrom 应为原始字节数');
  assert.strictEqual(m1.tool_results[0].content, rep('T', LONG), 'trim-reasoning 竟然动了 tool_results');
  assert.strictEqual(msgOf(rows[0].obj, 'm2').reasoning, rep('S', 100), '短 reasoning 被动了');
  assert.ok(fs.readFileSync(p.file).equals(snapBefore), '改的竟然是 store.json 快照（= 白改）');
  const bks = fs.readdirSync(p.ud).filter((f) => /^store\.backup-.*\.db$/.test(f));
  assert.strictEqual(bks.length, 1, '应留一份 .db 备份：' + JSON.stringify(fs.readdirSync(p.ud)));
});

/* ---- ③ 幂等：第二遍无可截，且 db 行逐字节不变（不许空写） ---- */
check('幂等：第二遍报无可截，db 行逐字节不变', () => {
  const p = makeDbProfile();
  assert.strictEqual(run('trim-reasoning', [], p).code, 0);
  const before = readDb(p).map((r) => r.payload);
  const r2 = run('trim-reasoning', [], p);
  assert.strictEqual(r2.code, 0, '第二遍应正常退出：\n' + r2.out);
  assert.ok(/nothing to trim/.test(r2.out), '第二遍应报无可截：\n' + r2.out);
  assert.deepStrictEqual(readDb(p).map((r) => r.payload), before, '第二遍竟然改了 db 行');
});

/* ---- ④ trim-tools 同比（反向那一半） ---- */
check('trim-tools：截 db 里的工具结果、绝不动 reasoning', () => {
  const p = makeDbProfile();
  const r = run('trim-tools', [], p);
  assert.strictEqual(r.code, 0, '应正常退出：\n' + r.out);
  assert.ok(/\[OK\] trimmed 1 tool_result bodies/.test(r.out), r.out);
  const m1 = msgOf(readDb(p)[0].obj, 'm1');
  assert.ok(m1.tool_results[0].content.startsWith(rep('T', LIMIT)), '应保留头 4KB');
  assert.strictEqual(m1.tool_results[0].trimmedFrom, LONG, 'trimmedFrom 应为原始字节数');
  assert.strictEqual(m1.reasoning.length, LONG, 'trim-tools 竟然动了 reasoning');
});

/* ---- ⑤ export 读真源（否则导出的「备份」是三周前的历史） ---- */
check('export：导出的是 db 里的会话，落在临时 HOME 下（不碰真实桌面）', () => {
  const p = makeDbProfile();
  fs.mkdirSync(path.join(p.tmp, 'Desktop'), { recursive: true }); // 临时 HOME 下没有桌面目录，工具按约定写 <home>/Desktop
  const env = Object.assign({}, process.env, { APPDATA: p.tmp, USERPROFILE: p.tmp, HOME: p.tmp });
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(process.execPath, [DOCTOR, 'export', 'truth-1'], {
    cwd: root, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  assert.strictEqual(r.status, 0, 'export 应正常退出：\n' + out);
  assert.ok(/truth-session/.test(out), '导出的不是 db 里的会话：\n' + out);
  const dst = path.join(p.tmp, 'Desktop', 'minichat-export-truth-session.json');
  assert.ok(fs.existsSync(dst), '导出文件没落在临时 HOME：\n' + out);
  assert.strictEqual(JSON.parse(fs.readFileSync(dst, 'utf8')).id, 'truth-1', '导出内容不是真源会话');
});

/* ---- ⑥ 加密态拒绝（纯 node 解不开密文，宁可拒绝也不猜） ---- */
check('加密库：trim-reasoning 直接拒绝，db 行与快照都不动', () => {
  const p = makeDbProfile({ sessionsEnc: 'cipher-blob' });
  const dbBefore = readDb(p).map((r) => r.payload);
  const snapBefore = fs.readFileSync(p.file);
  const r = run('trim-reasoning', [], p);
  assert.notStrictEqual(r.code, 0, '加密库竟然放行：\n' + r.out);
  assert.ok(/ENCRYPTED/i.test(r.out), '应明说 ENCRYPTED：\n' + r.out);
  assert.deepStrictEqual(readDb(p).map((r) => r.payload), dbBefore, '拒绝时竟然写了 db');
  assert.ok(fs.readFileSync(p.file).equals(snapBefore), '拒绝时竟然写了快照');
});

/* ---- ⑦ 其余写命令：db 真源下明确拒绝（不静默白改旧快照） ---- */
check('archive / set-workspace / fix-tools / redact-secrets：db 真源下全部拒绝且不写盘', () => {
  const p = makeDbProfile();
  const dbBefore = readDb(p).map((r) => r.payload);
  const snapBefore = fs.readFileSync(p.file);
  for (const [cmd, args] of [['archive', ['truth-1']], ['set-workspace', [p.tmp]], ['fix-tools', []], ['redact-secrets', ['--yes']]]) {
    const r = run(cmd, args, p);
    assert.notStrictEqual(r.code, 0, cmd + ' 在 db 真源下竟然放行了：\n' + r.out);
    assert.ok(/source of truth/i.test(r.out), cmd + ' 的拒绝理由没说明真源：\n' + r.out);
  }
  assert.deepStrictEqual(readDb(p).map((r) => r.payload), dbBefore, '拒绝时竟然写了 db');
  assert.ok(fs.readFileSync(p.file).equals(snapBefore), '拒绝时竟然写了快照');
  const bks = fs.readdirSync(p.ud).filter((f) => /^store\.backup-/.test(f));
  assert.strictEqual(bks.length, 0, '拒绝的命令不该先造备份：' + JSON.stringify(bks));
});

/* ---- ⑧ 有 store.db 但 meta.source='json' → 仍按老路走快照（语义一字不变） ---- */
check('db 非真源（source=json）：report 看 store.json，trim 也只写快照', () => {
  const p = makeDbProfile({ source: 'json', sessions: [{ id: 'db-only', title: 'db-not-truth', updatedAt: 5, messages: [] }] });
  const dbBefore = readDb(p).map((r) => r.payload);
  const r = run('report', [], p, false);
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(/== store\.json ==/.test(r.out), 'source=json 时应报 store.json：\n' + r.out);
  assert.ok(/stale-snapshot/.test(r.out), '应读到快照里的会话：\n' + r.out);
  // 无 db 的纯 JSON 机器：trim 仍正常写快照（老路不能因为本次改动而坏掉）
  const j = makeJsonProfile();
  const rt = run('trim-reasoning', [], j);
  assert.strictEqual(rt.code, 0, rt.out);
  assert.deepStrictEqual(readDb(p).map((r) => r.payload), dbBefore, 'JSON 真源机器上竟然改了 db');
});

/* 收尾：关句柄 + 清临时目录（Windows 上 SQLite 句柄不释放会 EPERM） */
for (const d of tmpDirs) {
  try { storeDb.close(); } catch {}
  try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
}

console.log('\nDOCTOR-DB-TEST pass=' + pass + ' fail=' + fail);
if (fail) console.error('DOCTOR-DB-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
