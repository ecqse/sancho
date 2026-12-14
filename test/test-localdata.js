// test-localdata.js — 本地数据总览与清理单测（纯 node：node test/test-localdata.js）
//
// 这个模块能删东西，所以测试的重点不是「删得掉」，而是**只删该删的**：
//   ① 只枚举与删除，不读会话正文 —— 清理孤儿图片靠结构化 blobRef，字符串里的 "data:image" 不算引用；
//   ② 删除只碰「明确归属本应用的文件名模式」——同目录下的无关文件一个字都不许动；
//   ③ 护栏与 store-doctor 对齐：store 里 0 条引用而磁盘上成堆的图 = 拒绝清空（宁可让用户去敲 --force）；
//   ④ 保留期只有**一个**旋钮（保存期限档位，2026-12 合并）：判据只有「够旧才删」，
//      非法/缺失档位一律回落永久 —— 最坏情况是少删，不是误删。
// 全程在临时目录里造假的 userData，绝不碰真实库（与 test-blobs-gc 同一纪律）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const localdata = require('../src/main/localdata');
const blobs = require('../src/main/blobs');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line); // 退出码非 0 的运行器只回显 stderr（CODEMAP 陷阱 19）
  }
}
function sec(name, body) {
  console.log('\n' + name);
  try { body(); } catch (e) {
    fail++;
    const line = 'FAIL  ' + name + ' 抛错中断 :: ' + (e && e.message ? e.message : String(e));
    console.log(line);
    console.error(line);
  }
}

const DAY = 86400000;
const tmp = [];
function mkProfile() {
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'localdata-'));
  tmp.push(ud);
  fs.mkdirSync(path.join(ud, 'debug'), { recursive: true });
  fs.mkdirSync(path.join(ud, 'logs'), { recursive: true });
  localdata.init(ud);
  blobs.init(ud);
  return ud;
}
function blobPath(ud, hash, ext) {
  return path.join(ud, 'blobs', hash.slice(0, 2), hash + '.' + (ext || 'png'));
}
// 造一张图：hash 可显式指定（桶目录随之确定）+ 可按内容算（真实路径）
function putBlob(ud, seed, bytes, fixedHash) {
  const hash = fixedHash || crypto.createHash('sha256').update('seed-' + seed).digest('hex');
  const p = blobPath(ud, hash);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(bytes || 64, 7));
  return hash + '.png';
}
// 半成品 .tmp（putBuffer 崩在中途的残留）：名字里带规范 hash，但后缀不是白名单扩展
function putTmp(ud, hash, bytes) {
  const p = path.join(ud, 'blobs', hash.slice(0, 2), hash + '.png.deadbeef.tmp');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(bytes || 30, 1));
  return p;
}
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_KEEP = 'd'.repeat(64);

/* ---------------- [1] 总览：份数与体积对得上 ---------------- */
sec('[1] summary：各类文件的份数与体积', () => {
  const ud = mkProfile();
  const keep = putBlob(ud, 'keep', 100);
  putBlob(ud, '', 200, HASH_B);
  putTmp(ud, HASH_A, 30); // 半成品（内容 30 字节）

  const sessions = [{ id: 's1', messages: [
    { id: 'm1', role: 'user', content: [{ type: 'image_url', blobRef: { hash: keep.slice(0, 64), ext: 'png' } }, { type: 'text', text: '正文里恰好提到 data:image/png;base64,AAA' }] },
    { id: 'm2', role: 'assistant', content: 'ok' },
  ] }];
  fs.writeFileSync(path.join(ud, 'store.json'), JSON.stringify({ version: 3, settings: {}, sessions }));
  fs.writeFileSync(path.join(ud, 'debug', 'a.json'), JSON.stringify({ x: 1 }));
  fs.writeFileSync(path.join(ud, 'debug', 'b.json'), JSON.stringify({ x: 2 }));
  fs.writeFileSync(path.join(ud, 'debug', 'notes.txt'), 'x'.repeat(50)); // 异物：不算调试日志
  fs.writeFileSync(path.join(ud, 'logs', 'streams.log'), 'y'.repeat(120));
  fs.writeFileSync(path.join(ud, 'store.json.bak'), 'z'.repeat(10));
  fs.writeFileSync(path.join(ud, 'store.json.bak-pre-blobs'), 'z'.repeat(20));
  fs.writeFileSync(path.join(ud, 'store.backup-2026-09-16T00-00-00.json'), 'z'.repeat(30));
  fs.writeFileSync(path.join(ud, 'models-cache.json'), 'c'.repeat(40));
  fs.writeFileSync(path.join(ud, '别动我.txt'), 'not mine');

  const s = localdata.summary(sessions);
  check('[1] store：1 个会话 / 2 条消息 / 文件存在且体积 > 0',
    s.store.sessions === 1 && s.store.messages === 2 && s.store.exists && s.store.bytes > 0, s.store);
  check('[1] blobs：2 张真图 + 1 个 .tmp', s.blobs.files === 2 && s.blobs.tmp === 1, s.blobs);
  check('[1] blobs：被引用 1 张、孤儿 1 张（100/200 字节各归各位）',
    s.blobs.referenced === 1 && s.blobs.orphans === 1 && s.blobs.orphanBytes === 200, s.blobs);
  check('[1] debug：只数 *.json（notes.txt 不算），2 份且给出最近时间',
    s.debug.files === 2 && s.debug.bytes > 0 && Number.isFinite(s.debug.newest) && s.debug.newest > 0, s.debug);
  check('[1] logs：1 份 120 字节', s.logs.files === 1 && s.logs.bytes === 120, s.logs);
  check('[1] backups：三份共 60 字节（.bak / .bak-pre-blobs / store.backup-*.json），不含 models-cache',
    s.backups.files === 3 && s.backups.bytes === 60, s.backups);
  check('[1] backups：名字列出来（设置页要用它做确认文案）',
    s.backups.names.length === 3 && s.backups.names.indexOf('store.json.bak') >= 0
    && s.backups.names.indexOf('store.json.bak-pre-blobs') >= 0
    && s.backups.names.some((n) => /^store\.backup-.*\.json$/.test(n)),
    s.backups.names);
  check('[1] cache：单独一格，不与备份混在一起', s.cache.exists && s.cache.bytes === 40, s.cache);
  check('[1] 正文里的 "data:image" 不算引用（只认结构化 blobRef）',
    localdata.referencedBlobNames([{ content: 'x "url":"data:image/png;base64,AAAA' }]).size === 0);
});

/* ---------------- [1b] 总览的轻量口径（2026-12「开设置慢」第三刀） ----------------
   data:summary 不再 materializeAll（整库正文读回 = 秒级停摆）：计数由调用方从派生列拿
   （opts.counts），引用集未知时（opts.refsKnown=false）**绝不拿空引用集算孤儿** ——
   那会把在用的图全报成孤儿，用户照着点「清理」就是删图库。null ≠ 0，界面显示「待清点」。 */
sec('[1b] summary(opts)：计数外来 + 引用未知不编孤儿', () => {
  const ud = mkProfile();
  putBlob(ud, 'keep', 100);
  putBlob(ud, '', 200, HASH_B);
  // 占位行形状：messages=[]（正文没读回）——老口径会把条数数成 0、把两张图全判成孤儿
  const placeholders = [{ id: 's1', messages: [], metaOnly: true }, { id: 's2', messages: [], metaOnly: true }];
  const s = localdata.summary(placeholders, { counts: { sessions: 2, messages: 9 }, refsKnown: false });
  check('[1b] 计数用调用方给的（不拿占位 [] 数成 0）', s.store.sessions === 2 && s.store.messages === 9, s.store);
  check('[1b] 引用未知：referenced/orphans/orphanBytes 都是 null（不是 0）',
    s.blobs.referenced === null && s.blobs.orphans === null && s.blobs.orphanBytes === null, s.blobs);
  check('[1b] 文件份数/体积照数（目录清点不依赖正文）', s.blobs.files === 2 && s.blobs.bytes === 300, s.blobs);
  // 老调用（不带 opts）语义一字不变。引用必须指向**真造出来的那张图**（putBlob 的返回值），
  // 拿别的常量当 hash = 引用悬空，两张图都成孤儿（第一版夹具就这么假红过）。
  const keepName = putBlob(ud, 'keep2', 100);
  const sessions = [{ id: 's1', messages: [{ role: 'user', content: [{ type: 'image_url', blobRef: { hash: keepName.slice(0, 64), ext: 'png' } }] }] }];
  const s2 = localdata.summary(sessions);
  check('[1b] 老调用：条数照数、引用照算', s2.store.messages === 1 && s2.blobs.referenced === 1 && s2.blobs.orphans === 2, { store: s2.store, blobs: s2.blobs });
  // refsKnown=true + counts：计数外来但引用照算（全真行的快路径形状）
  const s3 = localdata.summary(sessions, { counts: { sessions: 5, messages: 50 }, refsKnown: true });
  check('[1b] refsKnown=true：计数外来、引用仍从正文算', s3.store.sessions === 5 && s3.store.messages === 50 && s3.blobs.referenced === 1 && s3.blobs.orphans === 2, { store: s3.store, blobs: s3.blobs });
});

/* ---------------- [2] 调试日志的保留期：只由「保存期限」一个档位管 ----------------
   2026-12 用户拍板：「能合并成一个吗，不然每次找要找 2 个地方」。原来这里另有一套
   pruneDebug({keepFiles,keepDays}) 细档（份数 + 天数取交集），与 pruneCopies 同时管同一批
   debug/*.json，还要「取更严的那个」—— 用户想收敛得去两个地方找。细档已整个拆掉。
   这一组钉两件事：① 细档真的没了（函数不再导出，老字段不再有人读）；
   ② 调试日志确实跟着**那一个**档位走，且默认（永久）一份都不删。 */
sec('[2] 调试日志保留期：合并进保存期限，只剩一个旋钮', () => {
  const ud = mkProfile();
  const files = ['n1.json', 'n2.json', 'o8.json', 'o40.json'].map((n) => path.join(ud, 'debug', n));
  const age = { 'n1.json': 0, 'n2.json': 0, 'o8.json': 8, 'o40.json': 40 };
  const reset = () => files.forEach((p) => {
    fs.writeFileSync(p, 'x'.repeat(10));
    const t = (Date.now() - age[path.basename(p)] * DAY) / 1000;
    fs.utimesSync(p, t, t);
  });

  // ① 细档已拆：函数不再导出（留着就会有人再调，两套规则又长回来）
  check('[2] pruneDebug 已不再导出（保留期细档整个拆掉）',
    typeof localdata.pruneDebug === 'undefined', typeof localdata.pruneDebug);

  // ② 默认（永久档）：四份一个字节不动，含 40 天前那份。
  // 这是「默认永久」的正面断言 —— 没有它，把默认改回 7d 也照样绿。
  reset();
  const rF = localdata.pruneCopies({ tier: 'forever' });
  check('[2] 永久档（默认）：skipped=true、removed=0', rF.ok === true && rF.skipped === true && rF.removed === 0, rF);
  check('[2] 永久档：四份全都还在（含 40 天前那份）', files.every((p) => fs.existsSync(p)));
  // 不传档位（老调用方 / 手改库缺字段）同样回落永久 —— 失败方向朝「少删」
  const rF2 = localdata.pruneCopies({});
  check('[2] 空入参也当永久：skipped 且一份不删', rF2.skipped === true && rF2.removed === 0 && files.every((p) => fs.existsSync(p)), rF2);
  const rF3 = localdata.pruneCopies({ tier: '30d' }); // 认不得的档位
  check('[2] 非法档位回落永久（不是回落最短档）：一份不删',
    rF3.skipped === true && rF3.removed === 0 && files.every((p) => fs.existsSync(p)), rF3);

  // ③ 7 天档：8 天前与 40 天前两份走，两份新的留 —— 判据只有「够旧」这一条，没有份数条件了
  reset();
  const r7 = localdata.pruneCopies({ tier: '7d' });
  check('[2] 7 天档：debug 删 2 份（8/40 天前），两份新的一律不动',
    r7.buckets.debug.removed === 2 && fs.existsSync(files[0]) && fs.existsSync(files[1])
    && !fs.existsSync(files[2]) && !fs.existsSync(files[3]), r7.buckets.debug);

  // ④ 1 个月档：只清 40 天前那份（8 天那份还没到期）—— 档位真的在管 debug
  reset();
  const r30 = localdata.pruneCopies({ tier: '1m' });
  check('[2] 1 个月档：只清 40 天前那份（8 天那份还没到期）',
    r30.buckets.debug.removed === 1 && fs.existsSync(files[2]) && !fs.existsSync(files[3]), r30.buckets.debug);

  // ⑤ 幂等：同一档再跑一次不再删（只删更旧的）
  const again = localdata.pruneCopies({ tier: '1m' });
  check('[2] 幂等：第二次跑 debug 桶 removed=0', again.buckets.debug.removed === 0, again.buckets.debug);
});

/* ---------------- [3] 清空调试日志 / 删除备份：只碰自己的文件 ---------------- */
sec('[3] clearDebug / clearBackups：无关文件一个字都不动', () => {
  const ud = mkProfile();
  fs.writeFileSync(path.join(ud, 'debug', 'a.json'), 'x'.repeat(10));
  fs.writeFileSync(path.join(ud, 'debug', 'keep.txt'), 'y'.repeat(10));
  fs.writeFileSync(path.join(ud, 'store.json'), '{}');
  fs.writeFileSync(path.join(ud, 'store.json.bak'), 'z'.repeat(10));
  fs.writeFileSync(path.join(ud, 'models-cache.json'), 'c'.repeat(10));
  fs.writeFileSync(path.join(ud, 'other.dat'), 'o'.repeat(10));
  // 活库三件（db 真源）：名字以 store. 开头但**不是备份** —— 删了等于把真源删了（e2e 实测抓到过）
  fs.writeFileSync(path.join(ud, 'store.db'), 'L'.repeat(10));
  fs.writeFileSync(path.join(ud, 'store.db-wal'), 'W'.repeat(10));
  fs.writeFileSync(path.join(ud, 'store.db-shm'), 'S'.repeat(10));

  const d = localdata.clearDebug();
  check('[3] 清除调试日志：删掉 1 份 json（10 字节）', d.ok && d.removed === 1 && d.bytes === 10, d);
  check('[3] 清除调试日志：同目录的 .txt 不动', fs.existsSync(path.join(ud, 'debug', 'keep.txt')));

  const b = localdata.clearBackups();
  check('[3] 删除备份：只删 store.json.bak', b.ok && b.removed === 1 && b.names.join() === 'store.json.bak', b);
  check('[3] 删除备份：store.json / models-cache.json / other.dat 一个字都没动',
    fs.existsSync(path.join(ud, 'store.json')) && fs.existsSync(path.join(ud, 'models-cache.json'))
    && fs.existsSync(path.join(ud, 'other.dat')));
  check('[3] 删除备份：活库三件 store.db / -wal / -shm 一个都不许碰（它们是真源不是备份）',
    fs.existsSync(path.join(ud, 'store.db')) && fs.existsSync(path.join(ud, 'store.db-wal'))
    && fs.existsSync(path.join(ud, 'store.db-shm')));
  check('[3] isStoreCopy：活库三件判 false，真备份判 true',
    localdata.isStoreCopy('store.db') === false && localdata.isStoreCopy('store.db-wal') === false
    && localdata.isStoreCopy('store.db-shm') === false && localdata.isStoreCopy('store.json.bak') === true);
});

/* ---------------- [4] 孤儿图片：清点 / 护栏 / 真删 ---------------- */
sec('[4] orphanReport / removeOrphans / gcOrphans', () => {
  const ud = mkProfile();
  putBlob(ud, '', 100, HASH_KEEP);   // 被引用
  putBlob(ud, '', 200, HASH_B);      // 孤儿
  putBlob(ud, '', 300, HASH_C);      // 孤儿
  putTmp(ud, HASH_A, 50); // 半成品 .tmp（50 字节）

  const sessions = [{ id: 's', messages: [{ id: 'm', role: 'user', content: [{ type: 'image_url', blobRef: { hash: HASH_KEEP, ext: 'png' } }] }] }];
  const rep = localdata.orphanReport(sessions);
  check('[4] 清点：引用 1 / 磁盘 3 / 孤儿 2', rep.referenced === 1 && rep.files === 3 && rep.orphans.length === 2, rep);
  check('[4] 清点：半成品 .tmp 单列（与孤儿分开计）', rep.tmp.length === 1 && rep.tmpBytes === 50, rep);
  check('[4] 清点：引用 1 条 → 不触发护栏', rep.refused === false && rep.reason === '');

  const r = localdata.removeOrphans(rep);
  check('[4] 真删：2 孤儿 + 1 个 .tmp = 3 个文件、550 字节', r.ok && r.removed === 3 && r.bytes === 550, r);
  check('[4] 真删：被引用的那张还在（且桶目录也留着）', blobs.exists({ hash: HASH_KEEP, ext: 'png' }));
  check('[4] 真删：孤儿与 .tmp 所在的空桶目录被收走',
    !fs.existsSync(path.join(ud, 'blobs', 'bb')) && !fs.existsSync(path.join(ud, 'blobs', 'cc')) && !fs.existsSync(path.join(ud, 'blobs', 'aa')),
    fs.readdirSync(path.join(ud, 'blobs')));

  // 护栏：一条引用都没有、孤儿 > 3 → 拒绝（这是 store 回落 DEFAULTS 的签名）
  const wipe = mkProfile();
  for (let i = 0; i < 5; i++) putBlob(wipe, '', 10, String(i).repeat(64));
  const wiped = localdata.orphanReport([]);
  check('[4] 护栏：0 引用 + 5 张孤儿 → refused=true，且理由里给出出路（store-doctor --force）',
    wiped.refused === true && /store-doctor/.test(wiped.reason), wiped);
  const gc = localdata.gcOrphans([]);
  check('[4] 护栏：gcOrphans 被拒 → ok=false / refused=true', gc.ok === false && gc.refused === true);
  check('[4] 护栏：被拒后磁盘上的图一张都没少（护栏有意义的前提）',
    blobs.listFiles().files.length === 5, blobs.listFiles().files.length);

  // 少量孤儿 + 0 引用（用户刚删光会话）：>3 才拦，这里正常清
  const cd = mkProfile();
  putBlob(cd, '', 10, HASH_A);
  const r2 = localdata.gcOrphans([]);
  check('[4] 只有 1 张孤儿且 0 引用：不拦（护栏是给「成堆」用的），正常删掉', r2.ok === true && r2.removed === 1, r2);
});

/* ---------------- [5] 未初始化：说清楚，不抛 ---------------- */
sec('[5] 未初始化时全部接口都不抛', () => {
  const saved = localdata.rootDir();
  localdata.init(null);
  check('[5] debugDir 返回 null', localdata.debugDir() === null);
  check('[5] pruneCopies 返回 ok=false + 原因（唯一的自动清理入口）',
    (() => { const r = localdata.pruneCopies({ tier: '7d' }); return r.ok === false && !!r.error && r.removed === 0; })());
  check('[5] clearDebug / clearBackups 返回 ok=false',
    localdata.clearDebug().ok === false && localdata.clearBackups().ok === false);
  check('[5] dataDir 返回 ok=false（未初始化时「打开目录」没有可给的东西）', localdata.dataDir('root').ok === false);
  localdata.init(saved);
});

/* ---------------- [6] 「打开目录」出口：只认 key，不收路径 ---------------- */
sec('[6] dataDir：认识的 key 给出真路径，别的一律拒绝', () => {
  const ud = mkProfile(); // 里面有 debug/ 与 logs/ 两个目录

  const dbg = localdata.dataDir('debug');
  check('[6] debug：ok + 绝对路径 + exists', dbg.ok === true && dbg.key === 'debug'
    && path.resolve(dbg.path) === path.resolve(path.join(ud, 'debug')) && dbg.exists === true, dbg);
  check('[6] root / store 都指 userData 本体（store.json 是单文件，它的所在目录就是根）',
    localdata.dataDir('root').path === ud && localdata.dataDir('store').path === ud, localdata.dataDir('store'));
  check('[6] logs 指到 <userData>/logs', localdata.dataDir('logs').path === path.join(ud, 'logs'));
  check('[6] blobs 与别处同一份真源（blobs.rootDir）', localdata.dataDir('blobs').path === blobs.rootDir());

  // 关键护栏：渲染层递进来的任何东西都不能变成「打开任意目录」的原语。
  // 这条要是漏了，用户点一下自己的数据卡片就能把 C:\Windows\System32 摊在资源管理器里。
  for (const bad of ['../../', '..\\..\\Windows', 'C:\\Windows\\System32', '/', '..', '', null, 0, {}, ['debug'],
    'constructor', '__proto__', 'toString', 'DEBUG', ' debug']) {
    const r6 = localdata.dataDir(bad);
    check('[6] 拒收非 key 入参（' + JSON.stringify(bad) + '）',
      r6.ok === false && !!r6.error && r6.path === undefined, r6);
  }

  // 目录不存在时不回落到上层目录：明说「还没有」，而不是打开一个看着像是对的地方
  // （debug/ 在没开调试模式时就是不存在 —— 真实世界里的常态，不是构造出来的边界）
  fs.rmSync(path.join(ud, 'debug'), { recursive: true, force: true });
  const miss = localdata.dataDir('debug');
  check('[6] 目录不存在：ok=false / exists=false / path 仍是它自己的路径（不是上层目录）',
    miss.ok === false && miss.exists === false && miss.path === path.join(ud, 'debug'), miss);
  // 但 root 还在 → 出口本身没坏，只是这一个 key 暂时没有实物
  check('[6] 同一时刻 root 仍然可打开（缺的只是 debug 一个）', localdata.dataDir('root').ok === true);
});

/* ---------------- [7] describe：说人话清单（清单第 4 条） ----------------
  summary() 给数字，describe() 回答「这里面到底是什么」。这里的判据有两条，第二条才是关键：
   ① 每条都写全了（名字/里面是什么/什么时候写/怎么清），没有 undefined；
   ② **覆盖面**：summary() 报的每个位置都必须被这份清单解释到 —— 新加一处数据存放点却忘了
      解释它，测试就要红。用户要的正是「这些都在哪儿」，而漏掉的那一处恰恰是他看不见的那份。 */
sec('[7] describe：文案齐全 + 覆盖每个数据位置', () => {
  const ud = mkProfile();
  putBlob(ud, 'x', 10);
  const d = localdata.describe();
  check('[7] 七条（对应 summary 的七个位置）', d.length === 7, d.length);
  for (const it of d) {
    check('[7] ' + it.name.slice(0, 12) + ' 四段文案齐全且无漏值',
      ['name', 'what', 'when', 'how'].every((k) => typeof it[k] === 'string' && it[k].trim().length >= 6)
      && /[\u4e00-\u9fa5]/.test(it.name)
      && !/undefined|NaN|\[object/.test(it.name + it.what + it.when + it.how));
  }
  check('[7] 每条都标了「含不含对话正文」（用户判断哪几份必须清的依据）',
    d.every((it) => typeof it.sensitive === 'boolean')
    && d.filter((it) => it.sensitive).length === 5 && d.filter((it) => !it.sensitive).length === 2,
    d.map((it) => it.name.slice(0, 6) + ':' + it.sensitive).join(' '));
  check('[7] 含对话正文的是 store/blobs/debug/toolOutputs/backups 五处（logs 与 cache 不含）',
    /调试日志/.test(d[2].name) && d[2].sensitive === true
    && /运行日志/.test(d[3].name) && d[3].sensitive === false
    && /工具输出/.test(d[4].name) && d[4].sensitive === true
    && /备份/.test(d[5].name) && d[5].sensitive === true
    && /缓存/.test(d[6].name) && d[6].sensitive === false);
  // 界面可见的文案是**纯文本**（renderDataDescribe 用 textContent 贴上去，不解析 markdown）：
  // 所以这里不许出现 ** 这类标记 —— 它会原样显示成一串星号。这道护栏是血换来的：本批次先在
  // renderRetentionNote 里踩过一次（** 当粗体再 split/join 抹掉），又在 describe 的六条 what 里
  // 留了十来个 ** —— 两次都是「眼睛不盯着界面就看不见」的错。
  const marked = d.filter((it) => /\*\*|`|~~/.test(it.name + it.what + it.when + it.how));
  check('[7] 四段文案里没有 markdown 标记（** 会原样显示成星号）', marked.length === 0,
    marked.map((it) => it.name).join('、'));
  // 覆盖面：summary 里**每个数据位置**（值为对象的那几个：store/blobs/debug/logs/backups/cache）
  // == describe 认领的键集合（多认领少认领都算错）。
  // 顶层那两个标量（ready / root）不是「位置」，是这份总览自己的元信息 —— 所以按类型筛、不按名字写死：
  // 将来 summary 多一个位置，它会自动进这张表，忘了解释它的那一刻测试才红（这正是本节的意义）。
  const sum = localdata.summary([]);
  const sumKeys = Object.keys(sum).filter((k) => sum[k] && typeof sum[k] === 'object').sort();
  const cov = new Set();
  for (const p of localdata.DATA_PLACES) for (const k of p.sumKeys) cov.add(k);
  check('[7] describe 覆盖 summary 的每一个位置（不多不少）',
    JSON.stringify([...cov].sort()) === JSON.stringify(sumKeys), { cov: [...cov].sort(), sumKeys });
  // openKey 必须是 dataDir 认得的 key（否则界面上的「打开」点了报「未知的目录名」）
  for (const it of d) {
    const r = localdata.dataDir(it.openKey);
    check('[7] ' + it.openKey + ' 是 dataDir 认得的 key', !/未知的目录名/.test(String(r.error || '')), r);
  }
  // 渲染层拿到的是副本：改它不影响下一次（describe 不是可写账本）
  d[0].name = '被改过了';
  check('[7] 返回的是副本（改它不污染下一份）', localdata.describe()[0].name !== '被改过了');
});

/* ---------------- [8] pruneCopies：保存期限只删该删的（清单第 5 条） ----------------
  这一节钉的四件事，每件都对应一条「错了就没有症状」的失败：
   ① 永久档**一条都不碰**（而且回报 skipped，界面才分得清「没找到旧文件」与「没让它删」）；
   ② 只删够旧的：界线内侧留着、外侧删掉；
   ③ 只认那三类文件：store.json 本体、models-cache.json、别处的东西、debug 里的非 .json 一律不动；
   ④ 幂等：再跑一次不会继续删；
   ⑤ **logs/（运行日志 + 出网台账）任何档位都不碰**（2026-12 用户拍板：审计与 agent 行为轨迹资料
      全部永久保存）。这一条是本节最硬的断言：它错了不会有任何症状 —— 台账安静地少几卷，
      而用户正是靠那几卷回答「这应用到底往外发过什么」。 */
sec('[8] pruneCopies：按档位删副本，别的一律不动', () => {
  const NOW = Date.now();
  const ud = mkProfile();
  const put = (rel, bytes, ageMs) => {
    const p = path.join(ud, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.alloc(bytes, 3));
    if (ageMs != null) { const t = (NOW - ageMs) / 1000; fs.utimesSync(p, t, t); }
    return p;
  };
  const OLDD = 40 * DAY, NEWD = 1 * DAY, JUST = 6 * DAY;   // 40 天前 / 1 天前 / 6 天前
  const debugOld = put('debug/old.json', 100, OLDD);
  const debugNew = put('debug/new.json', 200, NEWD);
  const debugTxt = put('debug/notes.txt', 300, OLDD);       // 非 .json：不动
  // logs/ 全是审计资料：**任何档位都不许删**，所以这里故意把每一卷都摆成「够旧」的
  const logOld = put('logs/streams.log', 400, OLDD);
  const logNew = put('logs/streams.log.1', 500, OLDD);
  const logVol2 = put('logs/streams.log.2', 550, OLDD);
  const egressOld = put('logs/egress.log', 450, OLDD);
  const egressVol1 = put('logs/egress.log.1', 460, OLDD);
  const LOGS = [logOld, logNew, logVol2, egressOld, egressVol1];
  // 工具输出副本（大工具结果外置）：这一桶**跟着档位走**，与 logs 相反
  const toOld = put('tool-outputs/' + 'a'.repeat(64) + '.json', 150, OLDD);
  const toNew = put('tool-outputs/' + 'b'.repeat(64) + '.json', 250, NEWD);
  const toTxt = put('tool-outputs/notes.txt', 350, OLDD);   // 不是内容哈希名：不动
  const bakOld = put('store.json.bak-11245', 600, OLDD);
  const bakOld2 = put('store.backup-before-slim.json', 700, OLDD);
  const bakNew = put('store.json.bak', 800, NEWD);
  const mainFile = put('store.json', 900, OLDD);            // **本体：永远不动**
  const cache = put('models-cache.json', 1000, OLDD);       // 不是 store. 开头：不动
  const other = put('lockfile', 1100, OLDD);                // 无关文件：不动

  // ① 永久档：什么都不删
  const forever = localdata.pruneCopies({ tier: 'forever', now: NOW });
  check('[8] 永久档：skipped=true 且一条都没删',
    forever.ok === true && forever.skipped === true && forever.removed === 0 && forever.cutoff === null, forever);
  check('[8] 永久档：磁盘上原样都在', fs.existsSync(debugOld) && fs.existsSync(bakOld2) && fs.existsSync(logOld));
  // 非法档同样回落永久（朝「少删」的方向错）
  check('[8] 非法档（"30d"）也当永久：一条不删',
    localdata.pruneCopies({ tier: '30d', now: NOW }).removed === 0);
  check('[8] 未初始化：ok=false 且不动任何东西（先说清楚，不抛）', (() => {
    const saved = localdata.rootDir();
    localdata.init(null);
    const r = localdata.pruneCopies({ tier: '7d', now: NOW });
    localdata.init(saved);
    return r.ok === false && !!r.error && r.removed === 0;
  })());

  // ②③ 7 天档：只有 40 天前的 debug 旧档该走
  const p7 = localdata.pruneCopies({ tier: '7d', now: NOW });
  check('[8] 7 天档：debug 删 1 份（40 天前那份）',
    p7.buckets.debug.removed === 1 && p7.buckets.debug.files === 2, p7.buckets.debug);
  check('[8] 7 天档：被删的正是旧的那份，新的一份还在',
    !fs.existsSync(debugOld) && fs.existsSync(debugNew));
  check('[8] 7 天档：debug 里的非 .json 不动', fs.existsSync(debugTxt));
  // ⑤ 审计资料：7 天档下 logs/ 一份都不许少（含所有封卷与出网台账）
  check('[8] 7 天档：logs 桶 removed=0 且标 protected（审计资料永久保存）',
    p7.buckets.logs.removed === 0 && p7.buckets.logs.protected === true, p7.buckets.logs);
  check('[8] 7 天档：运行日志与出网台账的每一卷都还在（40 天前也不删）',
    LOGS.every((p) => fs.existsSync(p)), LOGS.filter((p) => !fs.existsSync(p)));
  check('[8] 7 天档：工具输出副本删 1 份（旧的），新的与非哈希名文件还在',
    p7.buckets.toolOutputs.removed === 1 && !fs.existsSync(toOld) && fs.existsSync(toNew) && fs.existsSync(toTxt),
    p7.buckets.toolOutputs);
  check('[8] 7 天档：明文备份删 2 份（两种命名都认），新的那份还在',
    p7.buckets.backups.removed === 2 && fs.existsSync(bakNew) && !fs.existsSync(bakOld) && !fs.existsSync(bakOld2));
  check('[8] **store.json 本体一个字都没动**', fs.existsSync(mainFile));
  check('[8] 模型缓存与无关文件不动（它们不是 store. 开头的副本）',
    fs.existsSync(cache) && fs.existsSync(other));
  check('[8] 各桶合计与总数对得上（debug 1 + toolOutputs 1 + backups 2 = 4，logs 0）',
    p7.removed === 4 && p7.buckets.debug.removed + p7.buckets.toolOutputs.removed
      + p7.buckets.backups.removed + p7.buckets.logs.removed === 4, p7.buckets);
  check('[8] 字节数按删掉的那些算（100+150+600+700，logs 的字节一个都没算进去）', p7.bytes === 1550, p7.bytes);

  check('[8] 失败数为 0（三种都在同一目录里，权限正常）', p7.failed === 0);
  check('[8] 报出来的档位与天数与请求一致', p7.tier === '7d' && p7.days === 7 && p7.cutoff === NOW - 7 * DAY);

  // ④ 幂等：再跑一次不再删
  const again = localdata.pruneCopies({ tier: '7d', now: NOW });
  check('[8] 幂等：第二次跑 removed=0', again.removed === 0 && again.failed === 0, again.removed);

  // 内侧界线：1 个月档不该动 6 天前的东西，但 40 天前的该走
  const ud2 = mkProfile();
  const mid = (() => {
    const p = path.join(ud2, 'debug/just.json');
    fs.writeFileSync(p, Buffer.alloc(50, 1));
    const t = (NOW - JUST) / 1000;
    fs.utimesSync(p, t, t);
    return p;
  })();
  check('[8] 1 个月档不碰 6 天前的文件（界线内侧留着）',
    localdata.pruneCopies({ tier: '1m', now: NOW }).removed === 0 && fs.existsSync(mid));
  check('[8] 7 天档同样不碰 6 天前的（判据是「更旧才删」，不是「不够新就删」）',
    localdata.pruneCopies({ tier: '7d', now: NOW }).removed === 0 && fs.existsSync(mid));

  // ⑤ 逐档扫一遍：logs/ 的保护与档位无关（不是「永久档才保护」）。
  // 为什么逐档而不是只测 7d：把 logs 重新塞回 jobs 时，最可能的写法是「只在短档清」——
  // 只测一档的话那种回归照样绿。
  for (const tier of ['7d', '1m', '1y', 'forever']) {
    const r = localdata.pruneCopies({ tier, now: NOW });
    check('[8] ' + tier + ' 档：logs 桶 removed=0 且 protected',
      r.buckets.logs.removed === 0 && r.buckets.logs.protected === true, r.buckets.logs);
    check('[8] ' + tier + ' 档：审计资料每一卷都还在', LOGS.every((p) => fs.existsSync(p)));
  }
  // 显式按钮仍然是唯一出口：用户点「清除运行日志」时全部卷一起清掉（保护的是**自动**清理）。
  // 先把根目录指回 ud —— 上面「内侧界线」那组把 localdata 初始化到了 ud2。
  localdata.init(ud);
  const cl = localdata.clearLogs();
  check('[8] 显式 clearLogs：全部卷一起清掉（5 份），保护只针对自动清理',
    cl.ok === true && cl.removed === 5 && LOGS.every((p) => !fs.existsSync(p)), cl);
});

for (const d of tmp) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }

console.log('\nLOCALDATA-TEST pass=' + pass + ' fail=' + fail);
if (fail) console.error('LOCALDATA-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
