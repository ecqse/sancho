// test-blobs-gc.js — store-doctor blobs-gc 单测（纯 node，不需要 electron，也不碰真实 userData）
//
// 手法：store-doctor.js 的 userData 取自 `process.env.APPDATA + /mini-chat`，
// 于是把子进程的 APPDATA 指到一个临时目录即可做全链路测试（假 store.json + 假 blobs/），
// 既验证「孤儿判定」也验证「三道护栏」，且绝不会动到用户真实图库。
//
// 三道护栏（CODEMAP 陷阱 20 的正面写法）：
//   ① 预览默认不删（DRY-RUN）；
//   ② store 里 0 条引用、磁盘上却有一堆图（store 回落 DEFAULTS 的签名）→ 拒绝删，要求 --force；
//   ③ 真删之前要求应用已完全退出（ensureClosed）——本测试跑在被 Sancho 拉起的终端里时这一步会被
//      BLOCKED（本仓库有 electron 在跑），此时打印 SKIP 原因并以 0 退出，不伪绿也不假红。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const DOCTOR = path.join(root, 'tools', 'store-doctor.js');

let pass = 0, fail = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
    pass++;
  } catch (e) {
    console.log('FAIL ' + name + ' -> ' + e.message);
    console.error('FAIL ' + name + ' -> ' + e.message); // 陷阱 19：退出码非 0 的运行器只回显 stderr
    fail++;
  }
}

const HEX = (n) => n.toString(16).padStart(64, '0').slice(0, 64);
const IMG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'); // 只要有字节数就够了，gc 不解码

// 造一个假的 userData：APPDATA/<tmp>/mini-chat/{store.json,blobs/**}
function makeProfile(storeObj, blobNames, opts) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blobs-gc-'));
  const ud = path.join(tmp, 'mini-chat');
  const dir = path.join(ud, 'blobs');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of blobNames) {
    const p = path.join(dir, name.slice(0, 2), name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.concat([IMG, Buffer.alloc((opts && opts.size) || 64)]));
  }
  if (opts && opts.tmpFiles) {
    for (const t of opts.tmpFiles) fs.writeFileSync(path.join(dir, t.slice(0, 2), t), IMG);
  }
  fs.writeFileSync(path.join(ud, 'store.json'), JSON.stringify(storeObj, null, 2), 'utf8');
  return { tmp, ud, dir };
}

function runGc(profile, args) {
  const env = Object.assign({}, process.env, { APPDATA: profile.tmp });
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(process.execPath, [DOCTOR, 'blobs-gc'].concat(args || []), {
    cwd: root, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

// 走「仓库副本」跑同一条命令：ensureClosed 的判据是「本仓库路径下的 electron 进程」，
// 副本目录下没有 electron → 闸门放行，删除路径才真被执行到（本仓库里有 Sancho 在跑时，
// 直跑 --yes 必然被 BLOCKED，删除逻辑就永远测不到——那不是「通过」，是「没测」）。
function runGcFromCopy(profile, args) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'blobs-gc-copy-'));
  fs.mkdirSync(path.join(copy, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(copy, 'src', 'main'), { recursive: true });
  fs.copyFileSync(DOCTOR, path.join(copy, 'tools', 'store-doctor.js'));
  fs.copyFileSync(path.join(root, 'src', 'main', 'blobs.js'), path.join(copy, 'src', 'main', 'blobs.js'));
  // 工具新加的 require 要跟着搬（否则副本里 MODULE_NOT_FOUND，整条写盘路径测不到）——
  // 2026-09-18 就因漏搬 secrets.js 红过一次（隐私批次 9）；2026-12 真源感知批次新增 store-db.js
  fs.copyFileSync(path.join(root, 'src', 'main', 'secrets.js'), path.join(copy, 'src', 'main', 'secrets.js'));
  fs.copyFileSync(path.join(root, 'src', 'main', 'store-db.js'), path.join(copy, 'src', 'main', 'store-db.js'));
  const env = Object.assign({}, process.env, { APPDATA: profile.tmp });
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(process.execPath, [path.join(copy, 'tools', 'store-doctor.js'), 'blobs-gc'].concat(args || []), {
    cwd: copy, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const blocked = (r) => r.code === 2 && /\[BLOCKED\]/.test(r.out);

// 一条引用某图的会话（结构照真实消息：结构化 part 里的 blobRef）
const sessWith = (refs) => ({
  version: 3,
  settings: { workspace: '' },
  sessions: [{
    id: 's1', title: 't', messages: [{
      id: 'm1', role: 'user', content: refs.map((r) => ({ type: 'image_url', blobRef: { hash: r.slice(0, 64), ext: 'png', mime: 'image/png', bytes: 80, w: 1, h: 1 } })),
    }],
  }],
});

const imgFile = (n) => HEX(n) + '.png';

/* ---- ① 预览：报告孤儿，但一个字都不删 ---- */
check('dry-run 列出孤儿与总量，且不删任何文件', () => {
  const keep = imgFile(1), orph1 = imgFile(2), orph2 = imgFile(3);
  const p = makeProfile(sessWith([keep]), [keep, orph1, orph2]);
  const r = runGc(p, []);
  assert.strictEqual(r.code, 0, 'dry-run 应正常退出：' + r.out);
  assert.ok(/referenced\s+: 1 file/.test(r.out), 'referenced 计数不对：\n' + r.out);
  assert.ok(/orphan\s+: 2 file/.test(r.out), 'orphan 计数不对：\n' + r.out);
  assert.ok(/DRY-RUN/.test(r.out), '缺少 DRY-RUN 提示');
  assert.ok(r.out.includes(orph1.slice(0, 16)), '孤儿没被列出：\n' + r.out);
  for (const n of [keep, orph1, orph2]) {
    assert.ok(fs.existsSync(path.join(p.dir, n.slice(0, 2), n)), 'dry-run 竟然删了文件 ' + n);
  }
  // 字符串正文里的 data:image 不该被当成引用（反面：扫正文的实现会把 keep 之外的全判孤儿）
});

check('字符串正文里的 data:image 不产生引用（只认结构化 blobRef）', () => {
  const keep = imgFile(1), orph = imgFile(2);
  const s = sessWith([keep]);
  s.sessions[0].messages.push({ id: 'm2', role: 'tool', content: 'x'.repeat(10) + '"url":"data:image/png;base64,AAAA' });
  const p = makeProfile(s, [keep, orph]);
  const r = runGc(p, []);
  assert.ok(/referenced\s+: 1 file/.test(r.out), '正文里的 data:image 被当引用了：\n' + r.out);
  assert.ok(/orphan\s+: 1 file/.test(r.out), 'orphan 计数不对：\n' + r.out);
});

/* ---- ② 护栏：store 引用数为 0 而磁盘有图 → 拒绝（这条不需要过 ensureClosed 闸门） ---- */
check('护栏：store 引用 0 条 + 磁盘多张图 → --yes 也拒绝，要求 --force', () => {
  const files = [1, 2, 3, 4, 5].map(imgFile);
  const wiped = { version: 3, settings: {}, sessions: [] }; // DEFAULTS 回落后的签名
  const p = makeProfile(wiped, files);
  const r = runGc(p, ['--yes']);
  assert.notStrictEqual(r.code, 0, '这种情况必须非零退出：\n' + r.out);
  assert.ok(/REFUSING/.test(r.out), '没看到 REFUSING：\n' + r.out);
  for (const n of files) assert.ok(fs.existsSync(path.join(p.dir, n.slice(0, 2), n)), '护栏失效，文件被删了：' + n);
});

check('护栏放行口：--force 时不再拒绝（store 引用 0 条也照删）', () => {
  const files = [1, 2, 3, 4, 5].map(imgFile);
  const p = makeProfile({ version: 3, settings: {}, sessions: [] }, files);
  const r = runGcFromCopy(p, ['--yes', '--force']);
  assert.ok(!/REFUSING/.test(r.out), '--force 之后不该再拒绝：\n' + r.out);
  assert.strictEqual(r.code, 0, '应正常退出：\n' + r.out);
  assert.ok(/\[OK\] deleted 5 file/.test(r.out), '删除计数不对：\n' + r.out);
  for (const n of files) assert.ok(!fs.existsSync(path.join(p.dir, n.slice(0, 2), n)), '没删掉 ' + n);
});

/* ---- ③ 真删：只删孤儿，保留被引用的，且不动 store.json ---- */
check('真删：孤儿与 .tmp 清掉、被引用的保留、store.json 逐字节不变', () => {
  const keep = imgFile(1), orph = imgFile(2);
  const p = makeProfile(sessWith([keep]), [keep, orph], { tmpFiles: [HEX(9) + '.png.1234.abcd.tmp'] });
  const storeBefore = fs.readFileSync(path.join(p.ud, 'store.json'));
  const r = runGcFromCopy(p, ['--yes']);
  assert.strictEqual(r.code, 0, '应正常退出：\n' + r.out);
  assert.ok(/\[OK\] deleted 2 file/.test(r.out), '应为 1 孤儿 + 1 .tmp：\n' + r.out);
  assert.ok(fs.existsSync(path.join(p.dir, keep.slice(0, 2), keep)), '被引用的图被误删了');
  assert.ok(!fs.existsSync(path.join(p.dir, orph.slice(0, 2), orph)), '孤儿没删掉');
  assert.ok(fs.readFileSync(path.join(p.ud, 'store.json')).equals(storeBefore), 'store.json 被改动了（gc 不该写 store）');
});

check('在本仓库直跑 --yes 会被 ensureClosed 挡住（有 Sancho 在跑时的正确行为）', () => {
  const files = [1, 2, 3, 4, 5].map(imgFile);
  const p = makeProfile({ version: 3, settings: {}, sessions: [] }, files);
  const r = runGc(p, ['--yes', '--force']);
  if (!blocked(r)) {
    console.log('      SKIP：当前本仓库没有 electron 在跑，闸门无从触发（非失败）');
    return;
  }
  assert.strictEqual(r.code, 2, '闸门应 exit 2：\n' + r.out);
  for (const n of files) assert.ok(fs.existsSync(path.join(p.dir, n.slice(0, 2), n)), '被挡住却删了文件？');
});

check('没有孤儿时明确说「无可删」，不空转', () => {
  const keep = imgFile(1);
  const p = makeProfile(sessWith([keep]), [keep]);
  const r = runGc(p, ['--yes']);
  if (blocked(r)) {
    console.log('      SKIP：ensureClosed 闸门生效（预期行为）');
    return;
  }
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(/no orphan blobs; nothing to delete/.test(r.out), '缺「无可删」提示：\n' + r.out);
});

/* ---- ④ 会话历史加密（隐私批次 6）：直接拒绝，不许「看到 0 个会话就照常跑」 ----
   store.json 里是 sessionsEnc（DPAPI 密文）+ sessions: []，纯 node 解不开。若照常跑，只读命令会谎报
   「没有会话」，写命令更会把加密历史覆盖成空的明文版 —— 所以 readStore() 直接拒绝（die → exit 1）。 */
check('加密库：blobs-gc 直接拒绝（连 dry-run 都不跑），并给出出路提示', () => {
  const keep = imgFile(1), orph = imgFile(2);
  const encStore = { version: 3, settings: {}, sessions: [], sessionsEnc: 'enc:v1:' + Buffer.from('ciphertext').toString('base64') };
  const p = makeProfile(encStore, [keep, orph]);
  const r = runGc(p, []);
  assert.notStrictEqual(r.code, 0, '这种情况必须非零退出：\n' + r.out);
  assert.ok(/ENCRYPTED/.test(r.out), '没看到 ENCRYPTED 提示：\n' + r.out);
  assert.ok(/privacy batch 6|encrypted/i.test(r.out), '提示里要说明原因：\n' + r.out);
  assert.ok(!/DRY-RUN/.test(r.out), '拒绝时不该继续跑（连预览都不跑）：\n' + r.out);
  for (const n of [keep, orph]) assert.ok(fs.existsSync(path.join(p.dir, n.slice(0, 2), n)), '拒绝时竟然动了文件：' + n);
});

console.log('\nBLOBS-GC-TEST pass=' + pass + ' fail=' + fail);
if (fail) console.error('BLOBS-GC-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
