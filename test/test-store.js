// test-store.js — store 持久化测试（用 electron 的 node 跑：npx electron test/test-store.js）
// 断言失败必须走非零退出码；全过要显式退出——electron 主进程不会自己结束，
// 留着会有一串 electron 进程继续占住 userData/临时目录（历史上出现过「跑完不退出、锁住文件」）。
//
// 作业 3 Phase B 第 2 步：v2 → v3 图片外置迁移。这里钉住的都是「不可逆操作」的硬约束：
//   ① 版本号取自文件本身（旧实现硬编码 version:2 → 迁移标记被吞掉，每次启动重迁）；
//   ② 备份 = 本次迁移前一刻的老格式字节（T1：覆盖写，只留一份）；
//   ③ 迁移前后每张图「逐字节」相等（读回 blob 的 base64 == 原 dataUrl 的 payload）；
//   ④ 二次 init 幂等（store 字节与 blob 文件数都不变）；
//   ⑤ 失败注入（写/rename 抛错）→ 磁盘 store.json 逐字节不变 + ok=false + 下次 init 自动重试；
//   ⑥ 只认结构化 image_url part：工具结果/纯文本里的 "data:image" 字样一个字都不许改。
process.on('uncaughtException', (e) => {
  console.error('STORE TESTS FAIL: ' + (e && e.message));
  process.exit(1);
});
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const store = require('../src/main/store');
const secrets = require('../src/main/secrets'); // 写库掩码那组（[22]）要把写出的文件交回它扫一遍，才算「真干净」

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-test-'));
const file = path.join(dir, 'store.json');

/* ---------------- 断言脚手架 ---------------- */
let pass = 0;
let fail = 0;
const skips = []; // fixture 缺失等跳过：必须显式打印原因，不许静默跳过也不许算绿
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line); // FAIL 行同时写 stderr（退出码非 0 时有的运行器只回显 stderr，见 CODEMAP 陷阱 19）
  }
}
function migrationStatus() {
  return typeof store.getMigrationStatus === 'function' ? store.getMigrationStatus() : {};
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/* ---------------- 迁移用例脚手架 ---------------- */
const BIG_FIXTURE = path.join(__dirname, '..', 'store.backup-before-slim.json'); // 本机真实老库（.gitignore 忽略，缺失则 SKIP）
const SMALL_FIXTURE = path.join(__dirname, 'fixtures', 'store-v2-1img.json');    // 仓库自带：1 张图的 v2 老库
const tmpDirs = [];

// fixture → 独立临时 userData 目录里的 store.json 副本（仓库里的 fixture 始终只读）
function mkCase(fixturePath, tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-mig-' + tag + '-'));
  tmpDirs.push(d);
  const f = path.join(d, 'store.json');
  fs.writeFileSync(f, fs.readFileSync(fixturePath));
  return { dir: d, file: f };
}
// 结构化图片 part（type === 'image_url' 才认；不下钻它的内容）
function collectImageParts(o, prefix, out) {
  if (o == null) return;
  if (Array.isArray(o)) { o.forEach((v, i) => collectImageParts(v, prefix + '[' + i + ']', out)); return; }
  if (typeof o !== 'object') return;
  if (o.type === 'image_url') { out.push({ path: prefix, part: o }); return; }
  for (const k of Object.keys(o)) collectImageParts(o[k], prefix + '.' + k, out);
}
// 图片 part 之外的**全部字符串**（含工具结果正文、纯文本消息）：迁移后必须逐字节不变
function collectTextOutsideImages(o, out) {
  if (o == null) return;
  if (Array.isArray(o)) { o.forEach((v) => collectTextOutsideImages(v, out)); return; }
  if (typeof o !== 'object') { if (typeof o === 'string') out.push(o); return; }
  if (o.type === 'image_url') return; // 结构化图片 part 整体跳过（这里就是要排除它）
  for (const k of Object.keys(o)) collectTextOutsideImages(o[k], out);
}
// 'data:image' 出现位置统计：index 0 = 内嵌 dataUrl；> 0 = 正文里恰好提到（工具结果/纯文本）
function dataImageStats(o, st) {
  if (o == null) return;
  if (Array.isArray(o)) { o.forEach((v) => dataImageStats(v, st)); return; }
  if (typeof o === 'object') { for (const k of Object.keys(o)) dataImageStats(o[k], st); return; }
  if (typeof o !== 'string') return;
  let i = -1;
  while ((i = o.indexOf('data:image', i + 1)) >= 0) {
    if (i === 0) st.at0++; else st.middle++;
  }
}
function statsOf(tree) {
  const st = { at0: 0, middle: 0 };
  dataImageStats(tree, st);
  return st;
}
function blobFiles(dirPath) {
  const root = path.join(dirPath, 'blobs');
  const out = [];
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(root);
  return out;
}

/* ---------------- 现有回归（v3 起 version 是 3；其余行为不变） ---------------- */

// 1. 全新目录 → 默认值（无老数据可迁：不写备份、不建 blobs）
store.init(dir);
assert.deepStrictEqual(store.get().sessions, []);
assert.strictEqual(store.get().settings.theme, 'light'); // 默认浅色主题
check('全新库：version = 3 且不产生迁移', store.get().version === 3 && migrationStatus().migrated === false, migrationStatus());
check('全新库：不写 .bak-pre-blobs（没有老格式可备份）', !fs.existsSync(file + '.bak-pre-blobs'));
check('全新库：不建 blobs 目录', !fs.existsSync(path.join(dir, 'blobs')));

// 2. 写入 → 原子落盘 → 重新 init 读回
store.setSettings({ baseUrl: 'https://example.com/v1', theme: 'light' });
store.setSessions([{ id: 'a', title: 't', createdAt: 1, updatedAt: 1, messages: [] }]);
store.saveNow();
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.strictEqual(raw.settings.baseUrl, 'https://example.com/v1');
assert.strictEqual(raw.sessions.length, 1);
store.init(dir);
assert.strictEqual(store.get().sessions[0].id, 'a');
assert.strictEqual(store.get().settings.theme, 'light');

// 3. 损坏文件 → 备份为 .bak 且回落到默认值，不抛异常
fs.writeFileSync(file, '{ broken json', 'utf8');
store.init(dir);
assert.deepStrictEqual(store.get().sessions, []);
assert.ok(fs.existsSync(file + '.bak'), 'corrupt file should be renamed to .bak');
check('损坏库：不当作「待迁移老库」（不会拿损坏文件去写 .bak-pre-blobs）', !fs.existsSync(file + '.bak-pre-blobs'));

// 4. 防抖：scheduleSave 后未 flush 不落盘，flush 后落盘
store.saveNow(); // 步骤 3 已把文件改名 .bak，先落一份基线
store.setSessions([{ id: 'b', title: 't2', createdAt: 2, updatedAt: 2, messages: [] }]);
const before = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.ok(!before.sessions.some((s) => s.id === 'b'), 'debounced write should not hit disk yet');
store.flush();
const after = JSON.parse(fs.readFileSync(file, 'utf8'));
assert.ok(after.sessions.some((s) => s.id === 'b'), 'flush should write pending state');

/* ---------------- 迁移用例（小/大 fixture 同一套断言） ---------------- */
function runMigrationCase(groupTag, label, fixturePath, opts) {
  console.log('\n[' + groupTag + '] ' + label);
  if (!fs.existsSync(fixturePath)) {
    const why = label + '：fixture 缺失 → ' + fixturePath;
    skips.push(why);
    console.log('  SKIP  ' + why);
    return null;
  }
  const c = mkCase(fixturePath, groupTag);
  const rawBefore = fs.readFileSync(c.file);
  const before = JSON.parse(rawBefore.toString('utf8'));
  const partsBefore = [];
  collectImageParts(before, '', partsBefore);
  // 正文比对只取 sessions：settings 会被 load() 补默认字段（pricing 表等），那是既有行为、与本迁移无关
  const textBefore = [];
  collectTextOutsideImages(before.sessions || [], textBefore);
  const stBefore = statsOf(before);
  const imgChars = partsBefore.reduce((a, p) => {
    const u = p.part.image_url && p.part.image_url.url;
    return a + (typeof u === 'string' ? u.length : 0);
  }, 0);

  check(label + ' 迁移前：磁盘 version = 2（读文件原值）', before.version === 2, before.version);
  check(label + ' 迁移前：内嵌图 ' + opts.expectImages + ' 张 / base64 共 ' + imgChars + ' 字符',
    partsBefore.length === opts.expectImages && imgChars > 0, { parts: partsBefore.length, imgChars });

  const t0 = Date.now();
  store.init(c.dir);
  const wallMs = Date.now() - t0;
  const st = migrationStatus();

  check(label + ' 迁移后：ok=true 且 migrated=true', st.ok === true && st.migrated === true, st);
  check(label + ' 迁移后：内存态 version = 3', store.get().version === 3, store.get().version);
  check(label + ' 迁移后：status.count = ' + opts.expectImages, st.count === opts.expectImages, st);
  check(label + ' status.to = 3 / from = 2', st.to === 3 && st.from === 2, st);

  const rawAfter = fs.readFileSync(c.file);
  const after = JSON.parse(rawAfter.toString('utf8'));
  check(label + ' 迁移后：磁盘 version = 3', after.version === 3, after.version);

  // ① 无内嵌 dataUrl（只看「以 data:image 开头」的字符串：结构化 part 里的 url）
  const stAfter = statsOf(after);
  check(label + ' 迁移后：没有任何内嵌 dataUrl（index0 = 0）', stAfter.at0 === 0, stAfter);
  check(label + ' 迁移后：正文里的 data:image 字样数量不变（' + stBefore.middle + ' 处，未被误改）',
    stAfter.middle === stBefore.middle, { before: stBefore.middle, after: stAfter.middle });

  // ② 图片 part 全部换成 blobRef，且逐张「逐字节」可还原
  const partsAfter = [];
  collectImageParts(after, '', partsAfter);
  check(label + ' 迁移后：图片 part 数量不变（' + opts.expectImages + '）', partsAfter.length === partsBefore.length, partsAfter.length);
  let samePath = true;
  let allRef = true;
  let allBytes = true;
  let allHash = true;
  let allSize = true;
  let verified = 0; // 真正读盘逐字节比对过的张数（防止上面某个 flag 因 continue 而「空过」）
  for (let i = 0; i < Math.min(partsAfter.length, partsBefore.length); i++) {
    if (partsAfter[i].path !== partsBefore[i].path) samePath = false;
    const pAfterPart = partsAfter[i].part;
    const ref = pAfterPart.blobRef;
    if (!ref || pAfterPart.image_url !== undefined) { allRef = false; continue; }
    const p = path.join(c.dir, 'blobs', ref.hash.slice(0, 2), ref.hash + '.' + ref.ext);
    let buf = null;
    try { buf = fs.readFileSync(p); } catch { allBytes = false; continue; }
    const url = partsBefore[i].part.image_url && partsBefore[i].part.image_url.url;
    const payload = typeof url === 'string' ? url.slice(url.indexOf(',') + 1) : '';
    if (buf.toString('base64') !== payload) allBytes = false;       // ← 逐字节相等
    if (sha256(buf) !== ref.hash) allHash = false;                  // ← 文件名 = 内容 hash
    if (ref.bytes !== buf.length) allBytes = false;
    if (!(ref.w > 0 && ref.h > 0)) allSize = false;                 // E2：w/h 进了 ref
    verified++;
  }
  check(label + ' 图片 part 的位置/路径未变', samePath);
  check(label + ' 每张图都换成了 blobRef 且不再带 image_url（消息里没有 base64）', allRef);
  check(label + ' 每张图：读回 blob 的 base64 与原 dataUrl payload 逐字节相等', allBytes);
  check(label + ' 每张图：文件名 == sha256(文件内容)（可自校验）', allHash);
  check(label + ' 每张图：ref 带 w/h（E2 分辨率）', allSize);
  check(label + ' 每张图都真正读盘校验过（' + verified + ' 张，无空过）', verified === partsAfter.length && verified === opts.expectImages, verified);

  // ③ 备份（T1）：内容 == 本次迁移前一刻的老格式字节
  const bak = c.file + '.bak-pre-blobs';
  check(label + ' 备份存在：store.json.bak-pre-blobs', fs.existsSync(bak));
  check(label + ' 备份内容 == 本次迁移前一刻的 store.json 字节',
    fs.existsSync(bak) && Buffer.compare(fs.readFileSync(bak), rawBefore) === 0);
  check(label + ' 备份 == 迁移后不再是同一份（version 写入的是 3）',
    fs.existsSync(bak) && JSON.parse(fs.readFileSync(bak, 'utf8')).version === 2);

  // ④ 只认结构化 part：图片 part 之外的字符串逐字节不变（工具结果/纯文本一个字都不许改）
  const textAfter = [];
  collectTextOutsideImages(after.sessions || [], textAfter);
  check(label + ' 图片 part 之外的字符串逐字节未变（' + textBefore.length + ' 条：正文/工具结果不被改写）',
    JSON.stringify(textBefore) === JSON.stringify(textAfter),
    { beforeCount: textBefore.length, afterCount: textAfter.length });

  // ⑤ 体积：无绝对阈值，只给相对式并打印实测
  const beforeCompact = JSON.stringify(before.sessions);
  const afterCompact = JSON.stringify(after.sessions);
  console.log('     ' + label + ' 实测：store.json 文件 ' + rawBefore.length + ' → ' + rawAfter.length + ' 字节；'
    + 'sessions 紧凑序列化 ' + beforeCompact.length + ' → ' + afterCompact.length + ' 字符；'
    + '图片 base64 ' + imgChars + ' 字符 / ' + partsAfter.length + ' 张；省下 ' + (beforeCompact.length - afterCompact.length) + ' 字符');
  const literalOk = afterCompact.length <= beforeCompact.length - imgChars * 0.95;   // T2 字面式
  const generalOk = afterCompact.length <= beforeCompact.length - imgChars + partsAfter.length * 200; // 通用式（含 ref 开销）
  if (opts.strictT2) {
    check(label + ' 体积（T2 字面式）：sessions 紧凑序列化 ≤ 迁移前 − 图片 base64 字符数 × 0.95', literalOk);
  } else {
    const why = label + '：图片 ' + imgChars + ' 字符 / ' + partsAfter.length + ' 张，ref 开销约 ' + (179 * partsAfter.length)
      + ' 字符 —— 单张 1x1 图的 base64 比一个 ref 还短，字面式（×0.95）在数学上不可能成立（实测 literalOk=' + literalOk + '）';
    skips.push(why + ' → 改用通用式断言');
    console.log('  SKIP  ' + why);
    check(label + ' 体积（通用式）：sessions 紧凑序列化 ≤ 迁移前 − base64 字符数 + ref 数 × 200', generalOk);
  }
  check(label + ' 体积：迁移后 store.json 里没有内嵌 dataUrl（stAfter.at0 === 0）', stAfter.at0 === 0);

  // ⑥ 幂等：二次 init 不写盘、不重迁、blob 文件数不变
  const bytes1 = fs.readFileSync(c.file);
  const blobs1 = blobFiles(c.dir).length;
  store.init(c.dir);
  const bytes2 = fs.readFileSync(c.file);
  const st2 = migrationStatus();
  check(label + ' 二次 init 幂等：store.json 字节不变', Buffer.compare(bytes1, bytes2) === 0);
  check(label + ' 二次 init 幂等：blob 文件数不变（' + blobs1 + '）', blobFiles(c.dir).length === blobs1);
  check(label + ' 二次 init 幂等：不再重迁（migrated=false）', st2.migrated === false, st2);

  // ⑦ 耗时（实测报数；阈值按裁决放宽到 5000ms）
  console.log('     MIGRATE-MS=' + st.ms + '（' + label + '）；init 整体耗时=' + wallMs + 'ms');
  check(label + ' MIGRATE-MS 实测 ' + st.ms + ' < 5000', Number.isFinite(st.ms) && st.ms >= 0 && st.ms < 5000, st.ms);

  return { c, before, after, st };
}

runMigrationCase('9', '小 fixture（test/fixtures/store-v2-1img.json，1 张图，仓库自带）', SMALL_FIXTURE, { expectImages: 1, strictT2: false });
runMigrationCase('10', '大 fixture（store.backup-before-slim.json，本机真实老库，7 张图）', BIG_FIXTURE, { expectImages: 7, strictT2: true });

/* ---------------- [11] 迁移失败注入：磁盘一个字都不许动 ---------------- */
function injectCase(kind, tag) {
  console.log('\n[11] 迁移失败注入（' + kind + ' 抛错）：磁盘 store.json 必须逐字节不变');
  const c = mkCase(SMALL_FIXTURE, tag);
  const rawBefore = fs.readFileSync(c.file);
  const realWrite = fs.writeFileSync;
  const realRename = fs.renameSync;
  const boom = new Error('injected-' + kind + '-failure');
  if (kind === 'write') {
    fs.writeFileSync = function (p, ...a) {
      if (String(p) === c.file + '.tmp') throw boom; // 只打 payload 的 tmp（备份走 .bak-pre-blobs.tmp）
      return realWrite.apply(fs, [p, ...a]);
    };
  } else {
    fs.renameSync = function (from, to) {
      if (String(to) === c.file) throw boom; // 只打「盖上 store.json」这一步
      return realRename.apply(fs, [from, to]);
    };
  }
  let threw = false;
  try {
    store.init(c.dir);
  } catch (e) {
    threw = true;
    console.error('  （init 抛错：' + (e && e.message) + '）');
  } finally {
    fs.writeFileSync = realWrite;
    fs.renameSync = realRename;
  }
  const st = migrationStatus();
  check('注入 ' + kind + ' 失败：init 不抛错（失败要被收住，不能把窗口创建带崩）', threw === false);
  check('注入 ' + kind + ' 失败：磁盘 store.json 与原文件逐字节相等', Buffer.compare(fs.readFileSync(c.file), rawBefore) === 0);
  check('注入 ' + kind + ' 失败：ok=false 且 reason 非空', st.ok === false && typeof st.reason === 'string' && st.reason.length > 0, st);
  check('注入 ' + kind + ' 失败：migrated=false', st.migrated === false, st);
  check('注入 ' + kind + ' 失败：内存态没半迁移（version 仍 2）', store.get().version === 2, store.get().version);
  const inMem = [];
  collectImageParts(store.get(), '', inMem);
  check('注入 ' + kind + ' 失败：内存态图片 part 仍带 image_url（没被换掉）',
    inMem.length === 1 && !!(inMem[0].part.image_url && inMem[0].part.image_url.url), inMem.length);
  check('注入 ' + kind + ' 失败：不留 .tmp 半成品', !fs.existsSync(c.file + '.tmp'));
  check('注入 ' + kind + ' 失败：备份仍写了（回滚靠它）', fs.existsSync(c.file + '.bak-pre-blobs'));

  // 下次启动自动重试（磁盘还是老格式 → 重跑一遍）
  store.init(c.dir);
  const st2 = migrationStatus();
  check('注入 ' + kind + ' 失败后重试：自动重迁成功（migrated=true / version=3）',
    st2.migrated === true && store.get().version === 3, st2);
  const after2 = JSON.parse(fs.readFileSync(c.file, 'utf8'));
  check('注入 ' + kind + ' 失败后重试：图片已外置（1 张 blobRef，无 image_url）',
    (() => { const p = []; collectImageParts(after2, '', p); return p.length === 1 && !!p[0].part.blobRef && p[0].part.image_url === undefined; })(), after2.version);
  check('注入 ' + kind + ' 失败后重试：blob 文件恰好 1 个（重复的图按内容 hash 复用，没留第二份）',
    blobFiles(c.dir).length === 1, blobFiles(c.dir).length);
  check('注入 ' + kind + ' 失败后重试：备份已按 T1 覆盖为「本次重试前一刻」的字节',
    fs.existsSync(c.file + '.bak-pre-blobs') && JSON.parse(fs.readFileSync(c.file + '.bak-pre-blobs', 'utf8')).version === 2);
}
injectCase('write', 'injwrite');
injectCase('rename', 'injrename');

/* ---------------- [12] 只认结构化 part：仓库里那段 styles.css 正文 ---------------- */
{
  console.log('\n[12] 只认结构化 image_url part：纯文本消息 / 工具结果里的 "data:image" 一个字都不许改');
  const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
  const at = css.indexOf('data:image');
  check('前置：仓库里的 styles.css 正文确实含 "data:image" 字样（真实反例素材）', at > 0, at);
  const excerpt = css.slice(Math.max(0, at - 200), at + 200);
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  const synthetic = {
    version: 2,
    settings: { theme: 'light' },
    sessions: [{
      id: 's-syn', title: '反例', createdAt: 1, updatedAt: 1,
      messages: [
        { id: 's1', role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: png1x1 } }] },
        // 纯文本消息，正文里恰好含一个 dataUrl 字面量（旧版把图片塞进字符串的可能形态）：不许被搬走
        { id: 's2', role: 'user', content: '这是我粘的原始文本：' + png1x1 },
        // 工具结果：read_file 读到的 styles.css 正文（含 data:image），不许被改写
        { id: 's3', role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }], tool_results: [{ tool_call_id: 'c1', content: excerpt }] },
      ],
    }],
  };
  const c = mkCase(SMALL_FIXTURE, 'syn'); // 只借它的临时目录，下面覆写 store.json
  fs.writeFileSync(c.file, JSON.stringify(synthetic, null, 2), 'utf8');
  const rawBefore = fs.readFileSync(c.file);
  store.init(c.dir);
  const afterTree = JSON.parse(fs.readFileSync(c.file, 'utf8'));
  const st = migrationStatus();
  check('迁移成功且只搬了 1 张结构化图片', st.ok === true && st.migrated === true && st.count === 1, st);
  check('blob 只落了 1 个文件（字符串里的 dataUrl 没被当成图片）', blobFiles(c.dir).length === 1, blobFiles(c.dir).length);
  check('纯文本消息正文逐字未变（含 dataUrl 字面量）', afterTree.sessions[0].messages[1].content === synthetic.sessions[0].messages[1].content);
  check('工具结果正文逐字未变（styles.css 摘录）', afterTree.sessions[0].messages[2].tool_results[0].content === excerpt);
  check('正文里的 data:image 字样数量不变（2 处：纯文本 + 工具结果）', statsOf(afterTree).middle === 2, statsOf(afterTree));
  check('结构化图片 part 已外置（无 image_url）', afterTree.sessions[0].messages[0].content[1].image_url === undefined && !!afterTree.sessions[0].messages[0].content[1].blobRef);
  check('备份写了', fs.existsSync(c.file + '.bak-pre-blobs') && Buffer.compare(fs.readFileSync(c.file + '.bak-pre-blobs'), rawBefore) === 0);
}

/* ---------------- [13] 无图老库：版本照样升到 3，不建 blobs、不报错 ---------------- */
{
  console.log('\n[13] 无图老库（v2，纯文本）：version 升 3、不建 blobs 目录、不报错');
  const c = mkCase(SMALL_FIXTURE, 'noimg');
  const tree = { version: 2, settings: { theme: 'light' }, sessions: [{ id: 'x', title: 't', createdAt: 1, updatedAt: 1, messages: [{ id: 'm', role: 'user', content: '纯文本' }] }] };
  fs.writeFileSync(c.file, JSON.stringify(tree, null, 2), 'utf8');
  store.init(c.dir);
  const st = migrationStatus();
  check('无图老库：迁移完成（migrated=true, count=0）', st.ok === true && st.migrated === true && st.count === 0, st);
  check('无图老库：version 升到 3', store.get().version === 3 && JSON.parse(fs.readFileSync(c.file, 'utf8')).version === 3);
  check('无图老库：不建 blobs 目录（惰性创建，没图就不落目录）', !fs.existsSync(path.join(c.dir, 'blobs')));
  check('无图老库：备份仍写（口径统一：任何 v2 库迁移前都留一份）', fs.existsSync(c.file + '.bak-pre-blobs'));
}

/* ---------------- [14] blobsMigration：get-state 下发给渲染层黄条的字段 ---------------- */
{
  console.log('\n[14] getMigrationStatus（get-state.blobsMigration 的来源）');
  const shapeOk = (m) => !!m && typeof m.ok === 'boolean' && typeof m.reason === 'string' && typeof m.count === 'number' && 'migratedAt' in m;
  if (!fs.existsSync(SMALL_FIXTURE)) {
    skips.push('[14] SMALL_FIXTURE 缺失 → ' + SMALL_FIXTURE);
    console.log('  SKIP [14] fixture 缺失');
  } else {
    const c = mkCase(SMALL_FIXTURE, 'migshape'); // v2 + 1 张图 → 真迁一次
    store.init(c.dir);
    const st = migrationStatus();
    check('字段形状：ok / reason / count / migratedAt 都在', shapeOk(st), st);
    check('迁移成功：ok=true、count=1、migratedAt 是有效数字', st.ok === true && st.count === 1 && typeof st.migratedAt === 'number' && st.migratedAt > 0, st);

    const copy = store.getMigrationStatus();
    copy.ok = false;
    check('返回的是副本（渲染层改不到主进程状态）', store.getMigrationStatus().ok === true);

    const b = mkCase(SMALL_FIXTURE, 'migblank');
    fs.rmSync(b.file, { force: true }); // 全新库：没有 store.json
    store.init(b.dir);
    const st2 = migrationStatus();
    check('全新库：ok=true、migratedAt=null、count=0（不弹黄条）', shapeOk(st2) && st2.ok === true && st2.migratedAt === null && st2.count === 0, st2);
  }
}

/* ---------------- [15] getUsageStats：按 pk（providerId::model）计价 ---------------- */
// 模型 id 只在一个 Provider 内唯一：阿里线与 DeepSeek 线都叫 deepseek-chat，单价却不同。
// 旧实现用裸 `pricing[model]` 查价 → 两条线的同名模型共用一份价，费用算错且无声无息。
// 本组钉住三件事：① 有接口章 → pk 计价（同名模型两个价）；② 没章 / 该接口没配 pk → 裸键回落
// （老价目表、既有老消息与升级前逐分相同）；③ 一个字段都不少地聚合到总额。
{
  console.log('\n[15] 用量计费：同名模型分接口计价（pk）');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-usage-'));
  tmpDirs.push(d);
  const PRICING = {
    'deepseek-chat': { input: 1, output: 2, currency: 'CNY' },      // 裸键（老价目表的样子）
    'ali::deepseek-chat': { input: 3, output: 6, currency: 'CNY' }, // 阿里线：同一个模型，另一个价
    'ds::deepseek-chat': { input: 0.5, output: 1, currency: 'CNY' },
  };
  // 每条消息 1M 入 + 1M 出 → 单条成本 = input + output（好读好算）
  const msg = (id, model, providerId) => ({
    id, role: 'assistant', content: 'x', createdAt: Date.UTC(2026, 0, 2),
    model, providerId, usage: { prompt_tokens: 1000000, completion_tokens: 1000000, total_tokens: 2000000 },
  });

  store.init(d);
  store.setSettings({ pricing: PRICING, model: 'deepseek-chat', activeProviderId: 'ali' });
  store.setSessions([{
    id: 's-usage', title: '计价', createdAt: 1, updatedAt: 1,
    messages: [
      msg('m1', 'deepseek-chat', 'ali'),       // pk 命中 → 3 + 6 = 9
      msg('m2', 'deepseek-chat', 'ds'),        // 同名模型另一个价 → 0.5 + 1 = 1.5
      msg('m3', 'deepseek-chat', ''),          // 老消息（没有接口章）→ 裸键 1 + 2 = 3
      msg('m4', 'deepseek-chat', 'unknown'),   // 该接口没配 pk → 回落裸键 → 3
      msg('m5', '', ''),                       // 连模型章都没有 → 当前全局设置 → 裸键 → 3
    ],
  }]);
  const st = store.getUsageStats();
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  check('[15] 总额 = 9 + 1.5 + 3 + 3 + 3 = 19.5（pk 与裸键各按各的价）', near(st.totalCost, 19.5), st.totalCost);
  check('[15] 同名模型两条接口算出不同成本（旧实现这里必然相等 = 算错）', near(9, 1.5) === false && st.totalCost !== 5 * 3, st.totalCost);
  check('[15] 按天聚合也按 pk 计价', near(st.byDay['2026-01-02'].cost, 19.5), st.byDay['2026-01-02']);
  check('[15] 按会话聚合一致', near(st.bySession['s-usage'].cost, 19.5) && st.bySession['s-usage'].messages === 5, st.bySession['s-usage']);
  check('[15] tokens 聚合不受计价改动影响', st.totalInput === 5000000 && st.totalOutput === 5000000, [st.totalInput, st.totalOutput]);
  check('[15] stats.pricing 仍把价目表原样给渲染层（编辑器要用）', st.pricing === PRICING, !!st.pricing);
  /* 按模型分桶（2026-12「计量面板一点也不准，千问的数据一点也没在里面」）：
     键与查价同一条回落链（pk 命中用 pk、回落用裸键、无模型章归「(未知模型)」）；
     没配价的模型**必须还在账上**（priced:false + tokens 照记），不许因为算不出钱整桶消失。 */
  check('[15] byModel：pk 命中的按 pk 分桶（ali 线 1M/1M/9 元）',
    st.byModel['ali::deepseek-chat'] && st.byModel['ali::deepseek-chat'].input === 1000000 && near(st.byModel['ali::deepseek-chat'].cost, 9) && st.byModel['ali::deepseek-chat'].priced === true, st.byModel['ali::deepseek-chat']);
  check('[15] byModel：同名模型另一条线各自成桶（ds 线 1.5 元，不与 ali 混账）',
    st.byModel['ds::deepseek-chat'] && near(st.byModel['ds::deepseek-chat'].cost, 1.5), st.byModel['ds::deepseek-chat']);
  check('[15] byModel：回落裸键的三条聚进同一桶（m3/m4/m5 → 3M 入 9 元）',
    st.byModel['deepseek-chat'] && st.byModel['deepseek-chat'].input === 3000000 && near(st.byModel['deepseek-chat'].cost, 9) && st.byModel['deepseek-chat'].messages === 3, st.byModel['deepseek-chat']);
  check('[15] byModel：各桶之和 = 总额（分桶不丢账也不双计）',
    Object.values(st.byModel).reduce((a, b) => a + b.input, 0) === st.totalInput && near(Object.values(st.byModel).reduce((a, b) => a + b.cost, 0), st.totalCost), st.byModel);

  // 只有裸键的老价目表 + 带接口章的新消息 → 必须回落，不能变成 0（否则升级等于把老价目表作废）
  store.setSettings({ pricing: { 'deepseek-chat': { input: 1, output: 2, currency: 'CNY' } } });
  store.setSessions([{ id: 's-legacy', title: '老价目表', createdAt: 1, updatedAt: 1, messages: [msg('n1', 'deepseek-chat', 'brand-new-provider')] }]);
  const st2 = store.getUsageStats();
  check('[15] 老价目表（只有裸键）+ 新消息的接口章 → 回落裸键，照旧计价', near(st2.totalCost, 3), st2.totalCost);

  // 倒过来：价目表只有 pk、消息没有章 → 查不到就是 0（不编价格；用户看得见「没配价」）
  store.setSettings({ pricing: { 'ali::deepseek-chat': { input: 3, output: 6, currency: 'CNY' } } });
  store.setSessions([{ id: 's-pkonly', title: '只有 pk 键', createdAt: 1, updatedAt: 1, messages: [msg('p1', 'deepseek-chat', ''), msg('p2', 'deepseek-chat', 'ali')] }]);
  const st3 = store.getUsageStats();
  check('[15] 只有 pk 键时：带章的那条计价 9，没章的那条 0（宁可不计价也不编价）', near(st3.totalCost, 9), st3.totalCost);
  check('[15] byModel：没配价的模型还在账上（priced:false + tokens 照记 —— 看板据此显示「未配价」而不是藏行）',
    st3.byModel['deepseek-chat'] && st3.byModel['deepseek-chat'].priced === false && st3.byModel['deepseek-chat'].input === 1000000 && st3.byModel['deepseek-chat'].cost === 0, st3.byModel['deepseek-chat']);
  check('[15] byModel：同键混有带章/不带章时，查到过价就不算未计价（ali 桶 priced:true）',
    st3.byModel['ali::deepseek-chat'] && st3.byModel['ali::deepseek-chat'].priced === true, st3.byModel['ali::deepseek-chat']);

  // 未配价的新模型（用户报障的形状：千问4max 不在价目表里）→ 账必须在，钱算不出照实说
  store.setSettings({ pricing: PRICING, model: 'deepseek-chat', activeProviderId: 'ali' });
  store.setSessions([{ id: 's-qwen', title: '千问干活', createdAt: 1, updatedAt: 1, messages: [msg('q1', 'qwen4-max', 'ali'), msg('q2', 'qwen4-max', 'ali')] }]);
  const st4 = store.getUsageStats();
  check('[15] byModel：价目表没有的模型（qwen4-max）tokens 照记 2M/2M、priced:false、cost 0（不编价也不丢账）',
    st4.byModel['qwen4-max'] && st4.byModel['qwen4-max'].input === 2000000 && st4.byModel['qwen4-max'].output === 2000000 && st4.byModel['qwen4-max'].priced === false && st4.byModel['qwen4-max'].cost === 0 && st4.byModel['qwen4-max'].messages === 2, st4.byModel);
  check('[15] 无模型章的老消息归「(未知模型)」桶（不冒充当前设置的模型 —— 那是猜的账）',
    (() => {
      store.setSessions([{ id: 's-nostamp', title: '老消息', createdAt: 1, updatedAt: 1, messages: [{ id: 'x1', role: 'assistant', content: 'x', createdAt: Date.UTC(2026, 0, 2), usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }] }]);
      store.setSettings({ pricing: PRICING, model: '', activeProviderId: '' });
      const s5 = store.getUsageStats();
      return s5.byModel['(未知模型)'] && s5.byModel['(未知模型)'].input === 5;
    })(), 'see byModel');

  /* 内置价目表增量补齐（2026-12「为什么没有价格」）：老库快照缺的新内置键要在加载时补进来，
     用户改过的价一分不许动。走真加载路（写 JSON → init 读回）钉住接线，不只测纯函数。 */
  {
    const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-fillprice-'));
    tmpDirs.push(d2);
    const f2 = path.join(d2, 'store.json');
    // 老快照：只有两个键，其中 qwen4-max 是用户**改过的价**（99/99，故意离谱好认）
    fs.writeFileSync(f2, JSON.stringify({ version: 3, settings: { pricing: {
      'qwen4-max': { input: 99, output: 99, currency: 'CNY', note: '用户自配' },
      'my-custom-model': { input: 1, output: 1, currency: 'CNY' },
    } }, sessions: [] }), 'utf8');
    store.init(d2);
    const p = store.get().settings.pricing;
    check('[15] 加载补齐：老快照缺的内置键补进来了（qwen3.7-plus 官方 2/8）',
      p['qwen3.7-plus'] && p['qwen3.7-plus'].input === 2 && p['qwen3.7-plus'].output === 8, p['qwen3.7-plus']);
    check('[15] 加载补齐：用户改过的价原样保留（99/99 不许被内置 10/30 冲掉）',
      p['qwen4-max'].input === 99 && p['qwen4-max'].output === 99 && p['qwen4-max'].note === '用户自配', p['qwen4-max']);
    check('[15] 加载补齐：用户自定义键不受影响', p['my-custom-model'] && p['my-custom-model'].input === 1, p['my-custom-model']);
    check('[15] 补齐后老账立即有价：qwen4-max 按用户价 99/99 计（历史账重算，不用重发消息）',
      (() => {
        store.setSessions([{ id: 's-fill', title: 't', createdAt: 1, updatedAt: 1, messages: [msg('f1', 'qwen4-max', '')] }]);
        const s = store.getUsageStats();
        return s.byModel['qwen4-max'] && s.byModel['qwen4-max'].priced === true && Math.abs(s.byModel['qwen4-max'].cost - 198) < 1e-9;
      })(), 'expect 198');
    check('[15] 官方查无此 ID 的模型不编价（qwen4-plus/qwen4-flash 不在内置表）',
      !Object.prototype.hasOwnProperty.call(p, 'qwen4-plus') && !Object.prototype.hasOwnProperty.call(p, 'qwen4-flash'), Object.keys(p).filter((k) => k.startsWith('qwen4')));
  }

  /* qwen4-max 缓存命中价订正（2026-12-21 模型广场卡片页 0.5）：旧内置快照（10/30 无 cacheInput）
     加载时一次性补成 10/0.5/30；用户改过的价（上面 99/99 那块）不许被冲。 */
  {
    const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-q4cache-'));
    tmpDirs.push(d3);
    const f3 = path.join(d3, 'store.json');
    fs.writeFileSync(f3, JSON.stringify({ version: 3, settings: { pricing: {
      'qwen4-max': { input: 10, output: 30, currency: 'CNY', note: '千问4旗舰，官方 10/30（≤1M 档）' },
    } }, sessions: [] }), 'utf8');
    store.init(d3);
    const q = store.get().settings.pricing['qwen4-max'];
    check('[15] 旧内置 qwen4-max 快照订正：cacheInput 补 0.5（官方卡片页），input/output 不动',
      q && q.cacheInput === 0.5 && q.input === 10 && q.output === 30, q);
  }

  /* 用量聚合缓存（2026-12 计量面板重做「卡」那半截）：第二次开看板不重聚合；
     会话写入口（setSessions/upsertSession/removeSession）作废缓存；pricing 现取不缓存。 */
  {
    store.setSettings({ pricing: { 'm-cache': { input: 1, output: 2, currency: 'CNY' } }, model: 'm-cache', activeProviderId: '' });
    store.setSessions([{ id: 's-cache', title: '缓存', createdAt: 1, updatedAt: 1, messages: [msg('c1', 'm-cache', '')] }]);
    const a = store.getUsageStats();
    const b = store.getUsageStats();
    check('[15] 缓存命中：两次聚合结果逐字段相等（总额/分桶）',
      a.totalInput === b.totalInput && a.totalCost === b.totalCost && a.byModel['m-cache'].input === b.byModel['m-cache'].input, { a: a.totalInput, b: b.totalInput });
    check('[15] 缓存命中：返回的是新对象（渲染层改不到缓存本体）', a !== b && a.byDay !== b.byDay);
    // pricing 现取：改价后即使会话没动，费用也要按新价（缓存里不存 pricing）
    store.setSettings({ pricing: { 'm-cache': { input: 10, output: 20, currency: 'CNY' } } });
    const c = store.getUsageStats();
    check('[15] pricing 现取：改价后费用立即按新价（10+20=30，不被旧缓存锁住）', Math.abs(c.totalCost - 30) < 1e-9, c.totalCost);
    // upsertSession 作废：改一条会话内容后总额必须变
    store.upsertSession('s-cache', { id: 's-cache', title: '缓存', createdAt: 1, updatedAt: 2, messages: [msg('c1', 'm-cache', ''), msg('c2', 'm-cache', '')] });
    const d = store.getUsageStats();
    check('[15] upsertSession 作废缓存：加一条消息后总额翻倍（1M→2M 入）', d.totalInput === 2000000, d.totalInput);
    // removeSession 作废
    store.removeSession('s-cache');
    const e = store.getUsageStats();
    check('[15] removeSession 作废缓存：删会话后总额归零', e.totalInput === 0 && e.totalCost === 0, e.totalInput);
    // setSessions 作废（整库替换）
    store.setSessions([{ id: 's-cache2', title: '新', createdAt: 1, updatedAt: 1, messages: [msg('c3', 'm-cache', '')] }]);
    const f = store.getUsageStats();
    check('[15] setSessions 作废缓存：整库替换后按新库聚合', f.totalInput === 1000000 && f.bySession['s-cache2'], f.totalInput);
  }

  /* 缓存 v2（2026-12 计量第二刀「一样的卡」）：按会话增量 —— upsert 一条不连坐全库。
     钉法：两条会话，upsert 其中一条后另一条的桶必须原样（v1 会整体作废重算，结果虽同但全库重读）。
     这里用「另一条会话对象被就地改坏也不影响缓存桶」来证明它没被重读 —— 桶命中=不读正文。 */
  {
    store.setSettings({ pricing: { 'm-inc': { input: 1, output: 1, currency: 'CNY' } }, model: 'm-inc', activeProviderId: '' });
    const sA = { id: 's-inc-a', title: 'A', createdAt: 1, updatedAt: 1, messages: [msg('ia1', 'm-inc', '')] };
    const sB = { id: 's-inc-b', title: 'B', createdAt: 1, updatedAt: 1, messages: [msg('ib1', 'm-inc', '')] };
    store.setSessions([sA, sB]);
    const g1 = store.getUsageStats();
    check('[15] 增量前置：两条各 1M 入', g1.totalInput === 2000000, g1.totalInput);
    // upsert A（加一条消息）：B 的桶不许被连坐重算 —— 把 B 的内存正文改坏，若 B 被重读账就变
    store.upsertSession('s-inc-a', { id: 's-inc-a', title: 'A', createdAt: 1, updatedAt: 2, messages: [msg('ia1', 'm-inc', ''), msg('ia2', 'm-inc', '')] });
    sB.messages[0].usage.prompt_tokens = 999999999; // 故意改坏：桶命中就不该读到它
    const g2 = store.getUsageStats();
    check('[15] 增量：upsert A 后总额 3M（A 2M + B 1M）', g2.totalInput === 3000000, g2.totalInput);
    check('[15] 增量：B 的桶原样（没被连坐重读 —— 改坏的内存正文没进账）', g2.bySession['s-inc-b'].input === 1000000, g2.bySession['s-inc-b']);
    // 改价不作废桶：钱现算（B 的桶仍是缓存那份，价按新表）
    store.setSettings({ pricing: { 'm-inc': { input: 10, output: 10, currency: 'CNY' } } });
    const g3 = store.getUsageStats();
    check('[15] 增量：改价后钱按新价（3M 入×10 + 3M 出×10 = 60），桶不作废', Math.abs(g3.totalCost - 60) < 1e-9, g3.totalCost);
  }

  /* 缓存命中价（2026-12 计量第二刀「数据不准」最大来源）：DeepSeek 输入大头是缓存命中
     （官方价约为未命中 1/10）。usage.cache_prompt_tokens 拆「命中×cacheInput + 未命中×input」。 */
  {
    store.setSettings({ pricing: { 'm-hit': { input: 2, cacheInput: 0.2, output: 3, currency: 'CNY' } }, model: 'm-hit', activeProviderId: '' });
    const mHit = { id: 'h1', role: 'assistant', content: 'x', createdAt: Date.UTC(2026, 0, 2), model: 'm-hit', providerId: '',
      usage: { prompt_tokens: 1000000, completion_tokens: 1000000, total_tokens: 2000000, cache_prompt_tokens: 800000 } };
    store.setSessions([{ id: 's-hit', title: '命中', createdAt: 1, updatedAt: 1, messages: [mHit] }]);
    const h = store.getUsageStats();
    // 未命中 0.2M×2 + 命中 0.8M×0.2 + 出 1M×3 = 0.4 + 0.16 + 3 = 3.56
    check('[15] 缓存命中价：0.2M×2 + 0.8M×0.2 + 1M×3 = 3.56（全按未命中算是 5 —— 虚高 40%）', Math.abs(h.totalCost - 3.56) < 1e-9, h.totalCost);
    check('[15] 缓存命中价：cacheHitInput 单列（看板明说）', h.cacheHitInput === 800000, h.cacheHitInput);
    check('[15] 缓存命中价：totalInput 仍是总输入 1M（含命中，与官方 usage 语义一致）', h.totalInput === 1000000, h.totalInput);
    // 没配 cacheInput 的表：命中也按 input 价（老行为逐分相同）
    store.setSettings({ pricing: { 'm-hit': { input: 2, output: 3, currency: 'CNY' } } });
    const h2 = store.getUsageStats();
    check('[15] 没配 cacheInput → 命中按 input 价（1M×2+1M×3=5，老口径）', Math.abs(h2.totalCost - 5) < 1e-9, h2.totalCost);
    // 老消息没有 cache_prompt_tokens → 全按 input 价（估高不估低）
    store.setSettings({ pricing: { 'm-hit': { input: 2, cacheInput: 0.2, output: 3, currency: 'CNY' } } });
    store.setSessions([{ id: 's-old', title: '老', createdAt: 1, updatedAt: 1, messages: [msg('o1', 'm-hit', '')] }]);
    const h3 = store.getUsageStats();
    check('[15] 老消息无缓存字段 → 全按 input 价（1M×2+1M×3=5）', Math.abs(h3.totalCost - 5) < 1e-9 && h3.cacheHitInput === 0, { c: h3.totalCost, ch: h3.cacheHitInput });
    // 命中数钳住：cache > prompt 时按 prompt 计（脏数据不造负钱）
    const mBad = { id: 'h2', role: 'assistant', content: 'x', createdAt: Date.UTC(2026, 0, 2), model: 'm-hit', providerId: '',
      usage: { prompt_tokens: 100, completion_tokens: 0, total_tokens: 100, cache_prompt_tokens: 999 } };
    store.setSessions([{ id: 's-bad', title: '脏', createdAt: 1, updatedAt: 1, messages: [mBad] }]);
    const h4 = store.getUsageStats();
    check('[15] 命中数钳住（cache 999 > prompt 100 → 按 100 计，不造负钱）', h4.cacheHitInput === 100 && h4.totalCost >= 0, { ch: h4.cacheHitInput, c: h4.totalCost });
  }

  /* 内置 DeepSeek 价订正（2026-12）：旧内置 1/2、2/8 是拍的，官方 2/0.2/3。
     只订正「与旧内置逐字段全等」的快照值；用户改过的价一分不动。走真加载路。 */
  {
    const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-dsprice-'));
    tmpDirs.push(d3);
    fs.writeFileSync(path.join(d3, 'store.json'), JSON.stringify({ version: 3, settings: { pricing: {
      'deepseek-chat': { input: 1, output: 2, currency: 'CNY', note: 'DeepSeek V3，代码与中文写作高性价比' }, // 旧内置原样 → 订正
      'deepseek-reasoner': { input: 5, output: 5, currency: 'CNY', note: '用户自配' }, // 用户改过 → 不动
    } }, sessions: [] }), 'utf8');
    store.init(d3);
    const p3 = store.get().settings.pricing;
    check('[15] DeepSeek 价订正：旧内置 1/2 → 官方 2/0.2/3', p3['deepseek-chat'].input === 2 && p3['deepseek-chat'].cacheInput === 0.2 && p3['deepseek-chat'].output === 3, p3['deepseek-chat']);
    check('[15] DeepSeek 价订正：用户改过的 reasoner 5/5 原样（不被官方价冲掉）', p3['deepseek-reasoner'].input === 5 && p3['deepseek-reasoner'].output === 5 && p3['deepseek-reasoner'].note === '用户自配', p3['deepseek-reasoner']);
    // 幂等：再 init 一次，订正过的值不再变（与 DEFAULT 全等 → 不匹配 legacy）
    store.init(d3);
    const p4 = store.get().settings.pricing;
    check('[15] DeepSeek 价订正幂等：二次加载值不变', p4['deepseek-chat'].input === 2 && p4['deepseek-chat'].cacheInput === 0.2, p4['deepseek-chat']);
  }

  /* 官方余额快照（2026-12 计量面板重做「把官网数据统计下来」）：setBalanceSnapshot 落 settings.usageBalance，
     getUsageStats 带出；只存余额数字/时间戳，不存密钥；失败也记（error+at）。 */
  {
    store.setBalanceSnapshot('ali', { ok: true, available: '12.34', currency: 'CNY', cash: '10.00' });
    const s = store.getUsageStats();
    check('[15] 余额快照：成功落盘 + getUsageStats 带出（available/cash/currency）',
      s.usageBalance.ali && s.usageBalance.ali.ok === true && s.usageBalance.ali.available === '12.34' && s.usageBalance.ali.cash === '10.00' && s.usageBalance.ali.currency === 'CNY', s.usageBalance.ali);
    check('[15] 余额快照：带时间戳 at（看板显示「何时查的」）', typeof s.usageBalance.ali.at === 'number' && s.usageBalance.ali.at > 0, s.usageBalance.ali.at);
    store.setBalanceSnapshot('ds', { ok: false, error: 'API Key 无效' });
    const s2 = store.getUsageStats();
    check('[15] 余额快照：失败也记（ok:false + error，看板明说上次查询失败）',
      s2.usageBalance.ds && s2.usageBalance.ds.ok === false && /API Key 无效/.test(s2.usageBalance.ds.error), s2.usageBalance.ds);
    check('[15] 余额快照：多 provider 共存（ali 成功 + ds 失败互不覆盖）',
      s2.usageBalance.ali.ok === true && s2.usageBalance.ds.ok === false, Object.keys(s2.usageBalance));
    check('[15] 余额快照：不存密钥（快照对象里没有 apiKey/akSecret 字段）',
      !('apiKey' in s2.usageBalance.ali) && !('akSecret' in s2.usageBalance.ali), Object.keys(s2.usageBalance.ali));
    store.setBalanceSnapshot('', { ok: true, available: '1' });
    store.setBalanceSnapshot('x', null);
    const s3 = store.getUsageStats();
    check('[15] 余额快照：空 pid / 非对象 snap 一律忽略（不造脏键）',
      !('' in s3.usageBalance) && !('x' in s3.usageBalance), Object.keys(s3.usageBalance));
  }

  /* 孤儿快照清理（2026-12）：删接口只改 providers，快照键没人清 → 看板上留一行「名字是 id」的
     僵尸余额（现场 p1797335720912 ¥31.53，时间戳停在删除前）。清理 = 按「现存接口白名单」摘键。 */
  {
    const prevProviders = store.get().settings.providers;
    const prevActive = store.get().settings.activeProviderId;
    store.setSettings({ providers: [{ id: 'p1', name: '深度求索', baseUrl: 'https://api.deepseek.com' }], activeProviderId: 'p1' });
    store.setBalanceSnapshot('p1', { ok: true, available: '5.00' });
    store.setBalanceSnapshot('p1797335720912', { ok: true, available: '31.53' });
    const removed = store.pruneBalanceSnapshots();
    const u = store.get().settings.usageBalance || {};
    check('[15] 孤儿快照清理：不在 providers 里的键被摘掉（删接口留下的那行）',
      removed.includes('p1797335720912') && !('p1797335720912' in u), { removed, keys: Object.keys(u) });
    check('[15] 孤儿快照清理：现存接口的快照原样留着', !!u.p1 && u.p1.available === '5.00', u.p1);
    check('[15] 孤儿快照清理：没有接口时 (settings) 那条回落槽才留（有接口 = 它也成了孤儿）',
      !('(settings)' in u), Object.keys(u));
    // 幂等：再摘一次什么都不动（返回空数组 = 没有可清的，不该反复写盘）
    const again = store.pruneBalanceSnapshots();
    check('[15] 孤儿快照清理：第二次调用无键可摘（幂等）', again.length === 0, again);
    // 一个接口都没有时，"(settings)" 是 balance:fetch 的 pid 回落槽（见 ipc.js）→ 那时它不算孤儿
    store.setSettings({ providers: [], usageBalance: { '(settings)': { ok: true, available: '9.99' }, ghost: { ok: true, available: '1' } } });
    const removed2 = store.pruneBalanceSnapshots();
    const u2 = store.get().settings.usageBalance || {};
    check('[15] 孤儿快照清理：没有接口时 (settings) 留着，别的脏键照摘',
      removed2.includes('ghost') && ('(settings)' in u2) && !('ghost' in u2), { removed2, keys: Object.keys(u2) });
    // 收拾现场：别的用例还指望 providers 是它原来的样子
    store.setSettings({ providers: prevProviders, activeProviderId: prevActive, usageBalance: {} });
  }
}

/* ---------------- [16] 密钥明文保存闸门（隐私批次 4） ----------------
   为什么测「纯判定 + 一个入口」而不是真去 mock safeStorage：本模块的加密可用性判定结果是**缓存**的
   （cryptoReady 一旦为真就不再复查），跑过前面那些用例之后已经没法把它掰回「不可用」。
   所以分支判定被拆成 plaintextRefusal(hasSecrets, allowPlaintext, secure) —— 三个入参摆得开四种组合；
   真机上的那一路（加密可用 → 放行）另用 checkSecretsStorable 现场验一次。 */
console.log('\n[16] 密钥明文保存闸门：系统加密不可用时默认拒绝保存');
{
  check('[16] hasAnySecret: 全是空串 = 没有密钥（只改主题/价目表不该被拦）',
    store.hasAnySecret({ apiKey: '', aliyunAkSecret: '', providers: [{ apiKey: '' }] }) === false);
  check('[16] hasAnySecret: provider 里的密钥也算',
    store.hasAnySecret({ apiKey: '', providers: [{ apiKey: '' }, { apiKey: 'sk-live' }] }) === true);
  check('[16] hasAnySecret: 阿里云 AccessKey Secret 也算',
    store.hasAnySecret({ aliyunAkSecret: 'ak-secret' }) === true);
  check('[16] hasAnySecret: 脏数据不炸（null / 非数组 providers / 非字符串 apiKey）',
    store.hasAnySecret(null) === false && store.hasAnySecret({ providers: 'nope' }) === false &&
    store.hasAnySecret({ apiKey: 123 }) === false);

  // 四个格子：加密可用 / 不可用 × 勾选 / 不勾选
  check('[16] 加密可用 → 放行（与勾没勾无关）',
    store.plaintextRefusal(true, false, true) === '' && store.plaintextRefusal(true, true, true) === '');
  check('[16] 加密不可用 + 有密钥 + 没勾选 → 拒绝，且说明里给出出路（勾选框 + 不推荐）',
    /明文/.test(store.plaintextRefusal(true, false, false)) &&
    /允许明文保存/.test(store.plaintextRefusal(true, false, false)),
    store.plaintextRefusal(true, false, false));
  check('[16] 加密不可用 + 有密钥 + 勾选了 → 放行（用户已明确同意）',
    store.plaintextRefusal(true, true, false) === '');
  check('[16] 加密不可用 + 没有密钥 → 放行，不误伤「只改主题」这类保存',
    store.plaintextRefusal(false, false, false) === '');

  // 现场那一路：本机 DPAPI 可用 → 带密钥的保存照常放行（闸门不误拦正常机器）
  const guard = store.checkSecretsStorable({ apiKey: 'sk-test', providers: [{ apiKey: 'sk-test2' }] });
  check('[16] 真机上带密钥的保存与 isSecure() 一致（加密可用 → ok）',
    guard.ok === store.isSecure(), { ok: guard.ok, secure: store.isSecure() });
  check('[16] 增量补丁（只有 providers、没有 allowPlaintextKeys）也算得出结论，不抛',
    typeof store.checkSecretsStorable({ providers: [{ apiKey: 'sk-x' }] }).ok === 'boolean');
}

/* ---------------- [17] 隐私批次 2/7 的新设置项：默认值必须由 DEFAULTS 兜住 ----------------
   老库里没有这几个字段：如果 load() 不把 DEFAULTS 合进来，它们会读成 undefined —— 
   调试日志截断会「默认关」（0/undefined 走哪条路都可能），自动总结标题也会被当成「用户关过」。
   这一组钉的就是「缺字段 = 用默认」，以及「改一个不碰另一个」（增量补丁不吃掉别的默认值）。 */
console.log('\n[17] 隐私设置默认值（debug 截断 / 保存期限 / 自动总结标题）');
{
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-defaults-'));
  tmpDirs.push(d);
  store.init(d);
  const s = store.get().settings;
  check('[17] debugTextLimit 默认 200（不是 undefined：截断不能默认关）', s.debugTextLimit === 200, s.debugTextLimit);
  check('[17] debugResponseLimit 默认 8000', s.debugResponseLimit === 8000, s.debugResponseLimit);
  // 保留期**合并成一个旋钮**（2026-12 用户拍板：「不然每次找要找 2 个地方」）：
  // 调试日志跟其它副本一样只由 retention 管，DEFAULTS 里不再有 debugKeepFiles/debugKeepDays。
  // 这条断言钉的是「字段真的没了」——留着它们就会有人再去读，两套规则又长回来。
  check('[17] 保留期细档字段已停用（DEFAULTS 不再兜 debugKeepFiles / debugKeepDays）',
    s.debugKeepFiles === undefined && s.debugKeepDays === undefined, [s.debugKeepFiles, s.debugKeepDays]);
  check('[17] 唯一的副本清理旋钮是 retention，默认 forever（永久，一份都不删）',
    s.retention === 'forever', s.retention);
  check('[17] autoSummarizeTitle 默认 true（保持现状：不悄悄改用户已有的行为）', s.autoSummarizeTitle === true, s.autoSummarizeTitle);

  // 老库（磁盘上没有新字段）→ 读回来仍是默认值
  fs.writeFileSync(path.join(d, 'store.json'), JSON.stringify({ version: 3, settings: { theme: 'dark' }, sessions: [] }), 'utf8');
  store.init(d);
  const s2 = store.get().settings;
  check('[17] 老库缺字段：全部按默认值兜住（theme 仍是用户那份 dark）',
    s2.debugTextLimit === 200 && s2.autoSummarizeTitle === true && s2.theme === 'dark', s2.debugTextLimit);

  // 增量补丁：只改 autoSummarizeTitle，不许把 debug* 一起抹掉
  store.setSettings({ autoSummarizeTitle: false });
  store.saveNow();
  store.init(d);
  const s3 = store.get().settings;
  check('[17] 只关自动总结：debug 截断与保存期限一个字没动（增量补丁语义）',
    s3.autoSummarizeTitle === false && s3.debugTextLimit === 200 && s3.retention === 'forever', s3);
  check('[17] 落盘后磁盘上能看到这个开关（重启后不丢）',
    JSON.parse(fs.readFileSync(path.join(d, 'store.json'), 'utf8')).settings.autoSummarizeTitle === false);
}

/* ---------------- [18] 会话历史加密：判定与「解不开」这条路（隐私批次 6） ----------------
   加密本身要等 app ready 之后 safeStorage 才可用（见 [19]），所以这一组只钉两件与环境无关的事：
     ① 纯判定四格（加密不可用时**拒绝开启**：开了也只会写成明文，那比不开更糟）；
     ② **解不开时的锁定态** —— 不回落成空数组、不落盘、磁盘逐字节不变。
   解不开这一格用「密文是垃圾」来模拟（同用户同机器没法真的让 DPAPI 解不开一份有效密文）。 */
console.log('\n[18] 会话历史加密：判定 + 解不开（锁定态）');
{
  check('[18] 加密可用 → 开或关都放行', store.sessionsEncryptRefusal(true, true) === '' && store.sessionsEncryptRefusal(false, true) === '');
  check('[18] 加密不可用 + 不开 → 放行（这件事与它无关）', store.sessionsEncryptRefusal(false, false) === '');
  check('[18] 加密不可用 + 要开 → 拒绝，理由写明「开了也只会写成明文」',
    /系统加密不可用/.test(store.sessionsEncryptRefusal(true, false)) && /明文/.test(store.sessionsEncryptRefusal(true, false)));

  const le = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-locked-'));
  tmpDirs.push(le);
  const lf = path.join(le, 'store.json');
  const fakeCipher = 'enc:v1:' + Buffer.from('这不是一份能解开的密文').toString('base64');
  fs.writeFileSync(lf, JSON.stringify({ version: 3, settings: { theme: 'light', encryptSessions: true }, sessions: [], sessionsEnc: fakeCipher }, null, 2), 'utf8');
  const rawLocked = fs.readFileSync(lf);
  store.init(le);
  check('[18] 解不开 → 锁定态', store.isSessionsLocked() === true);
  check('[18] 解不开 → 理由非空（界面要照着它说话）', typeof store.lockedReason() === 'string' && store.lockedReason().length > 0, store.lockedReason());
  check('[18] 解不开 → 会话为空，但界面能靠 sessionsLocked 分辨「读不出来」与「本来就没有」', Array.isArray(store.get().sessions) && store.get().sessions.length === 0);
  check('[18] 解不开 → saveNow 返回 false（不静默）', store.saveNow() === false);
  check('[18] 解不开 → lastSaveError 写明保存已跳过', /跳过/.test(store.lastSaveError()), store.lastSaveError());
  check('[18] 解不开 → 磁盘 store.json 逐字节不变（那份密文是用户仅剩的历史）', Buffer.compare(fs.readFileSync(lf), rawLocked) === 0);
  store.setSessions([{ id: 'brand-new', title: '锁定态下新建的会话', createdAt: 9, updatedAt: 9, messages: [] }]);
  store.saveNow();
  check('[18] 锁定态下即使新建了会话也不落盘（数据只留在内存里）', Buffer.compare(fs.readFileSync(lf), rawLocked) === 0);
  check('[18] 锁定态下磁盘上仍是那份原密文（diskPayload 也会把密文原样放回，双保险）',
    JSON.parse(fs.readFileSync(lf, 'utf8')).sessionsEnc === fakeCipher);
  store.setSettings({ theme: 'dark' });
  check('[18] 锁定态不阻塞内存态改动（界面照常可用，只是不写盘）', store.get().settings.theme === 'dark');
}

/* ---------------- [19] 会话历史加密：真机往返（必须在 app ready 之后） ----------------
   `safeStorage.isEncryptionAvailable()` 在 ready 之前恒为 false（实测探针），而本文件是同步脚本 ——
   所以这一段要等 ready 才跑，且**不把它伪装成「本机没有加密能力」**（那会让这一组永远测不到东西）。
   要钉住的：① 开了之后磁盘上真的搜不到明文正文（不是只加了个字段）；② 关掉能明文回来（不是单向门）；
   ③ 密钥那三个字段与历史用的是同一套钥匙、两个开关互不影响。 */
function sessionEncRoundTrip() {
  console.log('\n[19] 会话历史加密：开启 / 关闭 / 重启读回（app ready 之后）');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-sessenc-'));
  tmpDirs.push(d);
  const sf = path.join(d, 'store.json');
  store.init(d);
  const SECRET_TEXT = '这是一段只应该活在内存里的正文-9f3a';
  store.setSessions([{ id: 'se1', title: '加密用例', createdAt: 1, updatedAt: 1, messages: [{ id: 'm1', role: 'user', content: SECRET_TEXT }] }]);
  store.setSettings({ apiKey: 'sk-enc-test' });
  store.saveNow();
  check('[19] 前置：默认关 → 磁盘上确实是明文（这条不成立的话下面全都没意义）',
    fs.readFileSync(sf, 'utf8').indexOf(SECRET_TEXT) >= 0 && JSON.parse(fs.readFileSync(sf, 'utf8')).sessionsEnc === undefined);
  check('[19] 此时 safeStorage 真的可用（否则这一组等于没测）', store.isSecure() === true);

  const gate = store.checkSessionsEncryptable({ encryptSessions: true });
  check('[19] 加密可用 → 允许开启', gate.ok === true, gate);
  store.setSettings({ encryptSessions: true });
  check('[19] 开启后 saveNow 返回 true', store.saveNow() === true, store.lastSaveError());
  const rawOn = fs.readFileSync(sf, 'utf8');
  const onObj = JSON.parse(rawOn);
  check('[19] 磁盘上出现 sessionsEnc 且带 enc:v1: 前缀', typeof onObj.sessionsEnc === 'string' && onObj.sessionsEnc.startsWith('enc:v1:'), String(onObj.sessionsEnc || '').slice(0, 12));
  check('[19] 明文字段被清空（sessions: []）—— 只加字段不清空等于没加密', Array.isArray(onObj.sessions) && onObj.sessions.length === 0, onObj.sessions);
  check('[19] 整份文件里搜不到正文原文（这一组的存在理由）', rawOn.indexOf(SECRET_TEXT) < 0);
  check('[19] 密钥那三个字段照旧加密（同一套钥匙，两个开关互不影响）', String(onObj.settings.apiKey).startsWith('enc:v1:'), onObj.settings.apiKey);

  store.init(d);
  check('[19] 重启后不是锁定态（真能解开）', store.isSessionsLocked() === false, store.lockedReason());
  check('[19] 重启后会话逐字段相同',
    JSON.stringify(store.get().sessions) === JSON.stringify([{ id: 'se1', title: '加密用例', createdAt: 1, updatedAt: 1, messages: [{ id: 'm1', role: 'user', content: SECRET_TEXT }] }]),
    JSON.stringify(store.get().sessions));
  check('[19] 内存态仍是明文数组（渲染层/路由/记账一个字都不用改）', store.get().sessions[0].messages[0].content === SECRET_TEXT);

  store.setSettings({ encryptSessions: false });
  store.saveNow();
  const rawOff = fs.readFileSync(sf, 'utf8');
  const offObj = JSON.parse(rawOff);
  check('[19] 关掉后 sessionsEnc 字段消失（不是只把开关当成忽略）', offObj.sessionsEnc === undefined);
  check('[19] 关掉后明文回来了（不是单向门）', rawOff.indexOf(SECRET_TEXT) >= 0 && offObj.sessions.length === 1);
  store.init(d);
  check('[19] 关掉后重启读回一致', store.get().sessions[0].messages[0].content === SECRET_TEXT);
}
/* ---------------- [20] 临时会话（隐私批次 8）：磁盘上连 id 都不留 ----------------
   临时会话的兑现方式只有一处：store.diskPayload 落盘前把带 ephemeral 标记的会话摘掉。
   这一组钉住「摘掉的是整条会话」——正文没了、id 没了、普通会话照旧在。 */
function ephemeralRoundTrip() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-eph-'));
  tmpDirs.push(d);
  store.init(d);
  const sf = path.join(d, 'store.json');
  store.setSessions([
    { id: 'keep-me', title: '普通会话', createdAt: 1, updatedAt: 1, messages: [{ id: 'k1', role: 'user', content: 'PUBLIC_TEXT' }] },
    { id: 'eph-id-9f3c', title: '临时会话', ephemeral: true, createdAt: 2, updatedAt: 2, messages: [{ id: 'e1', role: 'user', content: 'EPHEMERAL_SECRET_TEXT' }] },
  ]);
  check('[20] saveNow 返回 true', store.saveNow() === true, store.lastSaveError());
  const raw = fs.readFileSync(sf, 'utf8');
  check('[20] 磁盘上没有临时会话的正文', raw.indexOf('EPHEMERAL_SECRET_TEXT') < 0);
  check('[20] 磁盘上连临时会话的 id 都没有（不是只藏正文）', raw.indexOf('eph-id-9f3c') < 0);
  const obj = JSON.parse(raw);
  check('[20] 普通会话照旧落盘（不是把 sessions 整个清空）', Array.isArray(obj.sessions) && obj.sessions.length === 1 && obj.sessions[0].id === 'keep-me', obj.sessions && obj.sessions.map((s) => s.id));
  check('[20] 内存态仍是两条：界面/侧栏/流式/记账都不受影响', store.get().sessions.length === 2, store.get().sessions.length);
  store.init(d); // 重启
  check('[20] 重启后只剩普通会话（临时会话确实只活在内存里）',
    store.get().sessions.length === 1 && store.get().sessions[0].id === 'keep-me', store.get().sessions.map((s) => s.id));
  check('[20] 重启后磁盘上仍然一个字都没有', fs.readFileSync(sf, 'utf8').indexOf('EPHEMERAL_SECRET_TEXT') < 0);
}

/* ---------------- [21] 落盘权限（隐私批次 8）：同机其他用户读不到 ----------------
   Windows 没有 POSIX 权限位（chmod 是 no-op，stat 也不会回报 0600），所以这里显式跳过 ——
   跳过要说话（进 skips），不许静默当成通过（与 fixture 缺失同一条纪律）。 */
function permsRoundTrip() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-perm-'));
  tmpDirs.push(d);
  store.init(d);
  store.setSessions([{ id: 'p1', title: '权限', createdAt: 1, updatedAt: 1, messages: [{ id: 'm1', role: 'user', content: 'x' }] }]);
  store.saveNow();
  const sf = path.join(d, 'store.json');
  if (process.platform === 'win32') {
    skips.push('[21] 落盘权限 0600 只在 POSIX 上有意义（Windows 的 chmod 是 no-op），本机跳过');
    return;
  }
  const mode = fs.statSync(sf).mode & 0o777;
  check('[21] store.json 权限 = 0600（其他用户不可读）', mode === 0o600, mode.toString(8));
}

/* ---------------- [22] 写库掩码（隐私批次 10）：落盘副本里的凭证换成占位符 ----------------
   兑现的是「源头防复发」的前半：**别让凭证留在磁盘上**（批次 9 只做了事后清点与清洗）。
   五条断言各对应一个具体的坏结果，缺一条这组就没意义：
     ① 落盘副本真干净了 —— 判据不是「加了个开关」，而是把写出的那份文件**交回 secrets 扫一遍得 0 命中**；
     ② 内存态一个字没改（当前窗口照旧看得见、当轮请求照旧读得到）—— 掩码不是「把用户数据改坏」；
     ③ 没命中的正文**逐字节不变**（改错数据比漏掩更糟）—— 这是「只替换字符串内容」的兑现；
     ④ 关掉开关 → 明文回磁盘（不是单向门）；缺字段 → 当开（老库不会被当成「用户关过」）；
     ⑤ 与「加密会话历史」能叠，且**顺序是先掩后加密**（重启后读到的是占位符版，不是原文）。
   另外钉一条容易忽略的：tool_calls.arguments 掩完**仍是合法 JSON**（模型下一轮还得读得懂它）。 */
function maskOnSaveRoundTrip() {
  console.log('\n[22] 写库掩码（隐私批次 10）：落盘副本里的疑似凭证换成 «redacted:<kind>»');
  const KEY = 'sk-' + '3'.repeat(32);   // 明显编造：形状对（会被命中），值不可能是谁的钥匙
  const KEY2 = 'LTAI' + 'Q'.repeat(14);
  const PLAIN = '这段正文一个字都不该被动-PLAIN-7f2a';
  const mkSessions = () => ([{
    id: 'mask-1', title: '掩码用例', createdAt: 1, updatedAt: 1,
    messages: [
      { id: 'm1', role: 'user', content: PLAIN },
      {
        id: 'm2', role: 'assistant', content: '配好了：{"apiKey":"' + KEY + '"}', reasoning: '我读到 ' + KEY2,
        tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"' + KEY + '"}' } }],
        tool_results: [{ tool_call_id: 't1', content: '文件里有 ' + KEY }],
      },
    ],
  }]);

  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-mask-'));
  tmpDirs.push(d);
  const sf = path.join(d, 'store.json');
  store.init(d);
  check('[22] 新库默认开（DEFAULTS 里 maskSecretsOnSave 为真）', store.get().settings.maskSecretsOnSave !== false, store.get().settings.maskSecretsOnSave);
  store.setSessions(mkSessions());
  check('[22] saveNow 返回 true（掩码不许把保存路径带崩）', store.saveNow() === true, store.lastSaveError());

  const raw = fs.readFileSync(sf, 'utf8');
  check('[22] 磁盘上搜不到那两把钥匙', raw.indexOf(KEY) < 0 && raw.indexOf(KEY2) < 0);
  check('[22] 占位符真的落盘了（不是「什么都没写」）', raw.indexOf('«redacted:openai-sk»') >= 0 && raw.indexOf('«redacted:aliyun-ak»') >= 0);
  check('[22] 没命中的正文逐字节不变（改数据比漏掩更糟）', raw.indexOf(PLAIN) >= 0);
  const onDisk = JSON.parse(raw);
  const rescanned = secrets.scanSessions(onDisk.sessions);
  check('[22] 把写出的这份文件交回 secrets 扫一遍 = 0 命中（这一组的存在理由）', rescanned.total === 0, rescanned.byKind);
  const savedArgs = onDisk.sessions[0].messages[1].tool_calls[0].function.arguments;
  check('[22] tool_calls.arguments 掩完仍是合法 JSON，值是占位符', (() => { try { return JSON.parse(savedArgs).path === '«redacted:openai-sk»'; } catch { return false; } })(), savedArgs);
  check('[22] 结构一个字节没动（消息条数 / id / tool_call_id）',
    onDisk.sessions[0].messages.length === 2 && onDisk.sessions[0].messages[1].id === 'm2' && onDisk.sessions[0].messages[1].tool_results[0].tool_call_id === 't1');
  check('[22] 掩码处数报得出来：3 处 openai-sk + 1 处 aliyun-ak（开关有出口，不必扫盘重数）',
    store.maskedOnDisk().total === 4 && store.maskedOnDisk().byKind['openai-sk'] === 3 && store.maskedOnDisk().byKind['aliyun-ak'] === 1, store.maskedOnDisk());
  check('[22] 内存态仍是明文（当前窗口照旧看得见、当轮请求照旧读得到）',
    store.get().sessions[0].messages[1].content.indexOf(KEY) >= 0 && store.get().sessions[0].messages[0].content === PLAIN);
  store.saveNow();
  check('[22] 幂等：再存一次，磁盘上仍只有那 4 个占位符、没有明文',
    (() => { const r2 = fs.readFileSync(sf, 'utf8'); return r2.indexOf(KEY) < 0 && (r2.match(/«redacted:/g) || []).length === 4; })());
  store.init(d);
  check('[22] 重启后读到的是干净版（凭证确实没留在磁盘上）',
    store.get().sessions[0].messages[1].content.indexOf(KEY) < 0 && store.get().sessions[0].messages[0].content === PLAIN);

  // ③b 批次 30：**提示词**两处（会话顶层 + 设置里的全局那份）同样会落盘、同样会被粘进凭证。
  //     这两处以前整个在掩码射程外（eachSessionString 只遍历 messages[*]）—— 而提示词恰恰是
  //     用户最常粘 key 的地方，等于掩码边上留了一道侧门。
  {
    const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-mask-prompt-'));
    tmpDirs.push(d3);
    const sf3 = path.join(d3, 'store.json');
    const PH_SK = '«re' + 'dacted:openai-sk»'; // 运行时拼：整段照抄这个形状会被写盘闸门拦下
    const PH_AK = '«re' + 'dacted:aliyun-ak»';
    store.init(d3);
    store.setSettings({ systemPrompt: '角色设定，别外传。key=' + KEY });
    store.setSessions([{ id: 'p1', title: '带提示词的会话', systemPrompt: '这次用 key=' + KEY2, messages: [{ id: 'm1', role: 'user', content: PLAIN }] }]);
    check('[22] 提示词里有凭证时保存仍然成功', store.saveNow() === true, store.lastSaveError());
    const raw3 = fs.readFileSync(sf3, 'utf8');
    const onDisk3 = JSON.parse(raw3);
    check('[22] 磁盘上搜不到会话级提示词与全局提示词里那两把钥匙', raw3.indexOf(KEY) < 0 && raw3.indexOf(KEY2) < 0);
    check('[22] 两处都被换成占位符（漏一处 = 提示词成了凭证的侧门）',
      (raw3.match(/«redacted:/g) || []).length === 2, (raw3.match(/«redacted:/g) || []).length);
    check('[22] 掩码计数把这两处算在内（开关有出口，不必扫盘重数）', store.maskedOnDisk().total === 2, store.maskedOnDisk());
    check('[22] 把写出的这两份提示词交回 secrets 各扫一遍 = 0 命中',
      secrets.scanSessions(onDisk3.sessions).total === 0 && secrets.scanText(onDisk3.settings.systemPrompt).total === 0);
    check('[22] 内存态两份提示词仍是明文（当轮请求照旧发得出去）',
      store.get().settings.systemPrompt.indexOf(KEY) >= 0 && store.get().sessions[0].systemPrompt.indexOf(KEY2) >= 0);
    check('[22] 掩码只换命中的那一截：提示词其余部分逐字不变（两份各自只换自己那把钥匙的形状）',
      onDisk3.settings.systemPrompt === '角色设定，别外传。key=' + PH_SK &&
      onDisk3.sessions[0].systemPrompt === '这次用 key=' + PH_AK,
      [onDisk3.settings.systemPrompt, onDisk3.sessions[0].systemPrompt]);
  }

  // ④ 缺字段当开（老库）：显式写一份没有这个字段的 store.json
  fs.writeFileSync(sf, JSON.stringify({ version: 3, settings: { theme: 'dark' }, sessions: mkSessions() }, null, 2), 'utf8');
  store.init(d);
  check('[22] 老库缺字段 → 当**开**（不会被当成「用户关过」）', store.get().settings.maskSecretsOnSave === true, store.get().settings.maskSecretsOnSave);
  check('[22] 老库里已经躺着的凭证，下一次保存就被掩掉（这就是存量清理那一步）',
    store.saveNow() === true && fs.readFileSync(sf, 'utf8').indexOf(KEY) < 0);

  // ④ 关掉开关 → 明文回磁盘（不是单向门）
  store.init(d);
  store.setSettings({ maskSecretsOnSave: false });
  store.setSessions(mkSessions());
  store.saveNow();
  check('[22] 关掉开关 → 磁盘上明文回来（不是单向门）', fs.readFileSync(sf, 'utf8').indexOf(KEY) >= 0);
  check('[22] 关掉时 maskedOnDisk() 归零（别报一个没发生的数）', store.maskedOnDisk().total === 0, store.maskedOnDisk());

  // ⑤ 与加密会话历史叠用（要 safeStorage：ready 之后才有；没有就显式记 SKIP，不许静默当通过）
  if (!store.isSecure()) {
    skips.push('[22] 掩码 × 加密会话历史叠用没测（本机 safeStorage 不可用）');
    return;
  }
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-mask-enc-'));
  tmpDirs.push(d2);
  const sf2 = path.join(d2, 'store.json');
  store.init(d2);
  store.setSessions(mkSessions());
  store.setSettings({ encryptSessions: true });
  check('[22] 掩码 + 加密同时开：saveNow 仍返回 true', store.saveNow() === true, store.lastSaveError());
  const raw2 = fs.readFileSync(sf2, 'utf8');
  const o2 = JSON.parse(raw2);
  check('[22] 两件事能叠：磁盘上是密文，且整份文件里搜不到钥匙（顺序：先掩后加密）',
    typeof o2.sessionsEnc === 'string' && o2.sessionsEnc.startsWith('enc:v1:') && raw2.indexOf(KEY) < 0, String(o2.sessionsEnc || '').slice(0, 10));
  check('[22] 掩码在加密之前跑：明文数组已清空（否则等于把占位符也塞进密文里，白忙）', Array.isArray(o2.sessions) && o2.sessions.length === 0);
  store.init(d2);
  check('[22] 重启后解出来的是占位符版（不是原文）',
    store.isSessionsLocked() === false && store.get().sessions[0].messages[1].content.indexOf('«redacted:openai-sk»') >= 0,
    store.get().sessions[0].messages[1].content.slice(0, 40));
}

/* ---------------- 清理与汇总 ---------------- */
// ⚠ 新断言 / 新清理都加在上面 —— 这里是收尾（[19] 要等 app ready，所以收尾也被挪进回调里）
function summarizeAndExit() {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
  if (fail) {
    console.log('\nSTORE TESTS fail=' + fail + ' pass=' + pass);
    console.error('STORE TESTS fail=' + fail + ' pass=' + pass);
    if (skips.length) {
      console.log('STORE TESTS SKIP=' + skips.length + ' :: ' + skips.join(' | '));
      console.error('STORE TESTS SKIP=' + skips.length + ' :: ' + skips.join(' | '));
    }
    console.log('STORE TESTS FAIL');
    console.error('STORE TESTS FAIL');
    process.exit(1);
  }
  console.log('\nSTORE TESTS pass=' + pass + ' fail=0');
  if (skips.length) console.log('STORE TESTS SKIP=' + skips.length + ' :: ' + skips.join(' | '));
  console.log('STORE TESTS PASS');
  process.exit(0); // 显式退出：别让 electron 主进程留在后台占住临时目录（exit 之后的代码不会执行）
}

// [19] 必须在 app ready 之后：ready 之前 safeStorage 一律报告不可用（实测），那不是「本机没有加密能力」
const electronApp = require('electron').app;
if (electronApp && typeof electronApp.whenReady === 'function' && !electronApp.isReady()) {
  electronApp.whenReady().then(() => {
    try { sessionEncRoundTrip(); } catch (e) { fail++; console.error('STORE TESTS FAIL', e && e.stack || e); }
    try { ephemeralRoundTrip(); permsRoundTrip(); maskOnSaveRoundTrip(); } catch (e) { fail++; console.error('STORE TESTS FAIL', e && e.stack || e); }
    summarizeAndExit();
  });
} else {
  try { sessionEncRoundTrip(); } catch (e) { fail++; console.error('STORE TESTS FAIL', e && e.stack || e); }
  try { ephemeralRoundTrip(); permsRoundTrip(); maskOnSaveRoundTrip(); } catch (e) { fail++; console.error('STORE TESTS FAIL', e && e.stack || e); }
  summarizeAndExit();
}
