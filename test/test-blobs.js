// test-blobs.js — 图片外置（blobs）基础设施单测（纯 node：node test/test-blobs.js）
//
// 背景（作业 3 Phase B 第 1 步）：图片目前以 base64 内嵌在 store.json 的 image_url.url 里，
// 每次保存全量重写整个 store。外置方案 = 图片按「内容 sha256」存到 userData/blobs/<hash[0:2]>/<hash>.<ext>，
// 消息里只留引用 { type:'image_url', blobRef:{hash,ext,mime,bytes,w,h}, name }。
//
// 本文件钉住 blobs.js 的纯逻辑：① 图片头解析（PNG/JPEG/GIF/WebP 取 w/h，坏头不崩）；
// ② 落盘布局（分桶、文件名 = sha256）、按内容去重；③ 引用白名单校验（协议 URL 是新增攻击面，
// 必须挡 ../ 、大写 hex、白名单外扩展）；④ dataUrl 往返一致、缺失文件的「悬空引用」可识别；
// ⑤ 真实老库 fixture（store.backup-before-slim.json，只读）里 7 张图全部可外置且逐字节可还原。
//    那份 fixture 被 .gitignore 挡着（真实老库快照、含对话正文，故意不进仓库）→ 它不在盘上时 [9] 打印
//    SKIP 原因并跳过，**不计红**（见该组注释：静默跳过与「全新 checkout 必红」两种错法都要避开）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

let B = null;
let loadErr = null;
try {
  B = require('../src/main/blobs');
} catch (e) {
  loadErr = e;
}

let pass = 0;
let fail = 0;
// 环境不满足导致的跳过（那份 fixture 不在盘上）：必须显式打印原因，不许静默跳过，也不许算红。
// 与 test-tools.js 的 skips 同一套做法（含 `SKIP=n` 摘要 + 镜像 stderr）。
const skips = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line); // 红行同时写 stderr：只显示 stderr 的运行器/管道里也能看见红在哪（见文件头注释）
  }
}

// 缺导出时不静默跳过：每条断言各自真红（哨兵让调用方拿到「明显不合理」的返回值）
const SENTINEL = Object.freeze({ ok: false, error: 'SENTINEL', length: -1, hash: '', count: -1, bytes: -1 });
function fn(name) {
  const f = B && B[name];
  check(name + ' 已导出', typeof f === 'function');
  return typeof f === 'function' ? f : () => SENTINEL;
}
// 每组独立跑：模块缺失/实现抛错时该组的断言已经逐条真红，这里只保证「不把后面的组一起带走」
function sec(name, bodyFn) {
  console.log('\n' + name);
  try { bodyFn(); } catch (e) {
    fail++;
    console.log('FAIL  ' + name + ' 抛错中断 :: ' + (e && e.message ? e.message : String(e)));
  }
}

if (loadErr) {
  console.log('FAIL  src/main/blobs.js 无法加载：' + loadErr.message);
  fail++;
}

/* ---------------- fixture 构造 ---------------- */

// 只写图片头的 fixture（下面要断言的是「尺寸字段解析」，不测像素解码）
function pngHeaderOnly(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b[24] = 8; b[25] = 6; b[26] = 0; b[27] = 0; b[28] = 0;
  return b; // CRC 保持 0：解析器只读尺寸字段，不校 CRC（真实 1x1 PNG 用例在下面）
}
function gifHeaderOnly(w, h) {
  const b = Buffer.alloc(13);
  b.write('GIF89a', 0, 'latin1');
  b.writeUInt16LE(w, 6);
  b.writeUInt16LE(h, 8);
  return b;
}
function jpegHeaderOnly(w, h) {
  const seg = Buffer.alloc(2 + 15);
  seg.writeUInt16BE(17, 0); // 段长（含自身 2 字节）
  seg[2] = 8; // 精度
  seg.writeUInt16BE(h, 3);
  seg.writeUInt16BE(w, 5);
  seg[7] = 3; // 分量数
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0]), seg]);
}
function webpVp8x(w, h) {
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(22, 4); b.write('WEBP', 8, 'latin1');
  b.write('VP8X', 12, 'latin1'); b.writeUInt32LE(10, 16);
  const W = w - 1, H = h - 1;
  b[24] = W & 0xff; b[25] = (W >> 8) & 0xff; b[26] = (W >> 16) & 0xff;
  b[27] = H & 0xff; b[28] = (H >> 8) & 0xff; b[29] = (H >> 16) & 0xff;
  return b;
}
function webpVp8(w, h) { // 有损：起始码 + 14 位宽高
  const b = Buffer.alloc(30);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(22, 4); b.write('WEBP', 8, 'latin1');
  b.write('VP8 ', 12, 'latin1'); b.writeUInt32LE(10, 16);
  b[23] = 0x9d; b[24] = 0x01; b[25] = 0x2a;
  b.writeUInt16LE(w & 0x3fff, 26);
  b.writeUInt16LE(h & 0x3fff, 28);
  return b;
}
function webpVp8l(w, h) { // 无损：28 位打包（前 14 位宽、后 14 位高）
  const W = w - 1, H = h - 1;
  const b = Buffer.alloc(25);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(17, 4); b.write('WEBP', 8, 'latin1');
  b.write('VP8L', 12, 'latin1'); b.writeUInt32LE(13, 16);
  b[20] = 0x2f;
  b[21] = W & 0xff;
  b[22] = ((W >> 8) & 0x3f) | ((H & 0x03) << 6);
  b[23] = (H >> 2) & 0xff;
  b[24] = (H >> 10) & 0x0f;
  return b;
}
// 真实图片（真实像素数据，用来交叉验证解析器不是「自己编自己解」）
const REAL = {
  png1x1: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64'),
  gif1x1: Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
  webp1x1: Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64'),
  jpeg1x1: Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==', 'base64'),
};
const b64 = (buf) => buf.toString('base64');
const dataUrlOf = (mime, buf) => `data:${mime};base64,${b64(buf)}`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blobs-test-'));
try {
  const blobs = B || {};
  // init(userDataDir) 的约定是「传 userData 目录、内部拼 blobs」，这里统一收口
  const DIRS = {};
  function useDir(name) {
    const ud = path.join(tmp, name);
    if (B) B.init(ud);
    DIRS[name] = { ud, root: path.join(ud, 'blobs') };
    return DIRS[name];
  }

  /* ---------------- [1] 图片头解析 ---------------- */
  sec('[1] parseImageSize：PNG / JPEG / GIF / WebP 取宽高，坏头不崩', () => {
    const parseImageSize = fn('parseImageSize');
    const cases = [
      ['PNG 640x480（手写 IHDR）', pngHeaderOnly(640, 480), 640, 480],
      ['JPEG 320x200（手写 SOF0）', jpegHeaderOnly(320, 200), 320, 200],
      ['GIF 160x120（手写逻辑屏幕）', gifHeaderOnly(160, 120), 160, 120],
      ['WebP 800x600（VP8X 扩展头）', webpVp8x(800, 600), 800, 600],
      ['WebP 512x256（VP8 有损）', webpVp8(512, 256), 512, 256],
      ['WebP 300x100（VP8L 无损）', webpVp8l(300, 100), 300, 100],
      ['真实 PNG 1x1', REAL.png1x1, 1, 1],
      ['真实 GIF 1x1', REAL.gif1x1, 1, 1],
      ['真实 WebP 1x1', REAL.webp1x1, 1, 1],
      ['真实 JPEG 1x1', REAL.jpeg1x1, 1, 1],
    ];
    for (const [name, buf, w, h] of cases) {
      const got = parseImageSize(buf);
      check(name + ' → ' + w + 'x' + h, got && got.w === w && got.h === h, got);
    }
    const bad = [
      ['空 buffer', Buffer.alloc(0)],
      ['随机字节', Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])],
      ['PNG 头截断（只有签名）', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
      ['RIFF 但非 WEBP', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI '), Buffer.alloc(16)])],
      ['GIF 签名错（GIF88a）', Buffer.concat([Buffer.from('GIF88a'), Buffer.alloc(7)])],
      ['JPEG 只有 SOI', Buffer.from([0xff, 0xd8])],
      ['PNG 宽度为 0', pngHeaderOnly(0, 10)],
    ];
    for (const [name, buf] of bad) {
      const got = parseImageSize(buf);
      check('坏头返回 null 不抛错：' + name, got === null, got);
    }
  });

  /* ---------------- [2] dataUrl 解析 ---------------- */
  sec('[2] parseDataUrl：mime/ext 映射与非法输入', () => {

    const parseDataUrl = fn('parseDataUrl');
    const p = parseDataUrl(dataUrlOf('image/png', pngHeaderOnly(10, 10)));
    check('data:image/png;base64 → mime=image/png', p && p.mime === 'image/png', p && p.mime);
    check('dataUrl → ext=png', p && p.ext === 'png', p && p.ext);
    check('dataUrl → 字节数与 base64 长度一致', p && p.buf && p.buf.length === 33, p && p.buf && p.buf.length);
    const jpeg = parseDataUrl('data:image/jpeg;base64,' + b64(jpegHeaderOnly(2, 2)));
    check('image/jpeg → ext=jpg（统一到 jpg，避免同名两份）', jpeg && jpeg.ext === 'jpg', jpeg && jpeg.ext);
    const webp = parseDataUrl('data:image/webp;base64,' + b64(webpVp8x(4, 4)));
    check('image/webp → ext=webp', webp && webp.ext === 'webp', webp && webp.ext);
    check('非 dataUrl 返回 null', parseDataUrl('https://example.com/a.png') === null);
    check('空值返回 null', parseDataUrl('') === null && parseDataUrl(null) === null);
    check('非法 base64 返回 null 或抛错？→ 不得崩', (() => { try { parseDataUrl('data:image/png;base64,@@@@'); return true; } catch { return false; } })());
  });

  /* ---------------- [3] putBuffer：布局 / 命名 / 去重 ---------------- */
  sec('[3] putBuffer：blobs/<hash[0:2]>/<sha256>.<ext> + 按内容去重', () => {

    const putBuffer = fn('putBuffer');
    const pathForRef = fn('pathForRef');
    const rootDir = fn('rootDir');
    fn('init');
    const { root } = useDir('d3');
    check('rootDir() 指向 <userData>/blobs', rootDir() === root, rootDir());

    const buf = pngHeaderOnly(640, 480);
    const wantHash = crypto.createHash('sha256').update(buf).digest('hex');
    const r1 = putBuffer(buf, 'png');
    check('首次 put 成功', r1 && r1.ok === true, r1);
    check('ref.hash = sha256(内容)', r1 && r1.ref && r1.ref.hash === wantHash, r1 && r1.ref && r1.ref.hash);
    check('ref.ext = png', r1 && r1.ref && r1.ref.ext === 'png', r1 && r1.ref && r1.ref.ext);
    check('ref.mime = image/png', r1 && r1.ref && r1.ref.mime === 'image/png', r1 && r1.ref && r1.ref.mime);
    check('ref.bytes = 字节数', r1 && r1.ref && r1.ref.bytes === buf.length, r1 && r1.ref && r1.ref.bytes);
    check('ref 带 w/h（E2：解图片头）', r1 && r1.ref && r1.ref.w === 640 && r1.ref.h === 480, r1 && r1.ref);
    const p = pathForRef(r1.ref);
    check('落盘路径 = blobs/<hash[0:2]>/<hash>.png', p === path.join(root, wantHash.slice(0, 2), wantHash + '.png'), p);
    check('文件确实存在', typeof p === 'string' && fs.existsSync(p));
    check('文件内容与输入逐字节相等', typeof p === 'string' && Buffer.compare(fs.readFileSync(p), buf) === 0);

    const r2 = putBuffer(buf, 'png');
    check('同图第二次 put：同 hash', r2 && r2.ref && r2.ref.hash === wantHash);
    check('同图第二次 put：created=false（没有重写）', r2 && r2.created === false, r2 && r2.created);
    const files = fs.readdirSync(path.join(root, wantHash.slice(0, 2)));
    check('同图只落 1 个文件（去重）', files.length === 1, files);

    // 同内容但谎报扩展名：以 magic 嗅探为准，不产生第二份文件
    const r3 = putBuffer(buf, 'jpg');
    check('谎报 ext=jpg 仍按真实格式落 png（不会出现两份同内容文件）', r3 && r3.ref && r3.ref.ext === 'png' && r3.ref.hash === wantHash, r3 && r3.ref && r3.ref.ext);
    check('谎报扩展名后目录里仍只有 1 个文件', fs.readdirSync(path.join(root, wantHash.slice(0, 2))).length === 1);

    // 不同内容 → 不同文件（含小图）
    const small = REAL.png1x1;
    const r4 = putBuffer(small, 'png');
    check('另一张图落到自己的 hash 名', r4 && r4.ref && r4.ref.hash === crypto.createHash('sha256').update(small).digest('hex'));
    check('小图 w/h = 1x1', r4 && r4.ref && r4.ref.w === 1 && r4.ref.h === 1, r4 && r4.ref);

    // 坏头但扩展名已知：仍可外置，w/h 为 null（估算回落 bytes）
    const bad = putBuffer(Buffer.from('not-an-image-at-all'), 'png');
    check('坏头图片仍可落盘（w/h = null，不阻塞）', bad && bad.ok === true && bad.ref.w === null && bad.ref.h === null, bad && bad.ref);
    // 未知格式且无扩展名：拒绝
    const unknown = putBuffer(Buffer.from('not-an-image-at-all'));
    check('既无 magic 又无扩展名 → 拒绝', unknown && unknown.ok === false && !!unknown.error, unknown);
    check('空 buffer → 拒绝', putBuffer(Buffer.alloc(0), 'png').ok === false);
    check('非 Buffer（字符串）→ 拒绝', putBuffer('data:image/png;base64,AAAA', 'png').ok === false);
  });

  /* ---------------- [4] putDataUrl：上限 / 格式白名单 ---------------- */
  sec('[4] putDataUrl：8MB 上限 + 只收白名单格式', () => {

    const putDataUrl = fn('putDataUrl');
    const okOne = putDataUrl(dataUrlOf('image/png', pngHeaderOnly(20, 10)));
    check('正常 dataUrl 外置成功', okOne && okOne.ok === true, okOne);
    check('dataUrl 外置后 ref.bytes 对得上', okOne && okOne.ref && okOne.ref.bytes === 33, okOne && okOne.ref && okOne.ref.bytes);

    const MAX = B && B.MAX_IMAGE_BYTES;
    check('MAX_IMAGE_BYTES 已导出且 = 8MB', MAX === 8 * 1024 * 1024, MAX);

    const big = Buffer.concat([pngHeaderOnly(10, 10), Buffer.alloc(8 * 1024 * 1024)]);
    const rBig = putDataUrl(dataUrlOf('image/png', big));
    check('> 8MB → 拒绝且 error 提到 8MB', rBig && rBig.ok === false && /8\s*MB/i.test(rBig.error || ''), rBig && rBig.error);
    const bigHash = crypto.createHash('sha256').update(big).digest('hex');
    check('被拒的超大图没有落盘（不留下半份文件）', !fs.existsSync(path.join(DIRS.d3.root, bigHash.slice(0, 2), bigHash + '.png')));

    const bmp = putDataUrl('data:image/bmp;base64,' + b64(Buffer.from('BMxxxxxx')));
    check('白名单外格式（bmp）→ 拒绝', bmp && bmp.ok === false && !!bmp.error, bmp && bmp.error);
    const badData = putDataUrl('data:image/png;base64,@@@@@@');
    check('坏 dataUrl → 拒绝（不抛错）', badData && badData.ok === false, badData && badData.error);

    const partFromDataUrl = fn('partFromDataUrl');
    const part = partFromDataUrl(dataUrlOf('image/png', pngHeaderOnly(20, 10)), 'a.png');
    check('partFromDataUrl 产出 blobRef part（无 image_url 字段 = 消息里不含 base64）',
      !!(part && part.ok === true && part.part && part.part.type === 'image_url' && part.part.blobRef &&
         part.part.image_url === undefined && part.part.name === 'a.png'), part && part.part);
  });

  /* ---------------- [4b] dataUrlForBuffer：临时会话内联（隐私批次 8 收尾） ---------------- */
  sec('[4b] dataUrlForBuffer：校验与 putBuffer 同口径，但一个字节都不写盘', () => {
    const dataUrlForBuffer = fn('dataUrlForBuffer');
    const buf = pngHeaderOnly(37, 41); // 这一节专属的尺寸：d3 目录里没有它
    const ref = B.refForBuffer(buf, 'png');
    // 「没写盘」的强断言：动作前后把整棵 blobs 树的文件名+大小列一遍，必须逐条相同
    const snapshot = () => {
      const out = [];
      const walk = (d) => {
        let ents = [];
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else out.push(e.name + ':' + fs.statSync(p).size);
        }
      };
      walk(DIRS.d3.root);
      return out.sort().join('|');
    };
    const before = snapshot();

    const r = dataUrlForBuffer(buf, 'png');
    check('正常图片 → 返回内联 dataUrl', !!(r && r.ok === true && /^data:image\/png;base64,/.test(r.dataUrl || '')), r && r.ok);
    check('bytes / ext 与落盘口径一致', !!(r && r.ok && r.bytes === buf.length && r.ext === 'png'), r);
    const back = B.parseDataUrl(r.dataUrl);
    check('内联结果可被 parseDataUrl 读回，字节逐一致', !!(back && back.ext === 'png' && Buffer.compare(back.buf, buf) === 0));
    check('blobs 目录一个文件都没多出来（真的没写盘）', snapshot() === before);
    check('按内容 hash 反查也不存在', !fs.existsSync(path.join(DIRS.d3.root, ref.hash.slice(0, 2), ref.hash + '.png')));

    check('空数据 → 拒绝', dataUrlForBuffer(Buffer.alloc(0), 'png').ok === false);
    check('非 Buffer → 拒绝', dataUrlForBuffer('data:image/png;base64,AAAA', 'png').ok === false);
    check('既无 magic 又无扩展名 → 拒绝', dataUrlForBuffer(Buffer.from('not-an-image-at-all')).ok === false);
    const big = Buffer.concat([pngHeaderOnly(10, 10), Buffer.alloc(8 * 1024 * 1024)]);
    const rBig = dataUrlForBuffer(big, 'png');
    check('> 8MB → 拒绝（与 putBuffer 同一个上限）', !!(rBig && rBig.ok === false && /8\s*MB/i.test(rBig.error || '')), rBig && rBig.error);
    check('被拒的超大图同样没落盘', snapshot() === before);
  });

  /* ---------------- [5] 引用白名单（协议 URL 是新增攻击面） ---------------- */
  sec('[5] pathForRef：只接受 <64位小写hex>.<白名单扩展>，任何穿越都返回 null', () => {

    const pathForRef = fn('pathForRef');
    const root = DIRS.d3.root;
    const h = 'a'.repeat(64);
    check('合法引用 → 路径在 root 下', pathForRef({ hash: h, ext: 'png' }) === path.join(root, h.slice(0, 2), h + '.png'));
    check('字符串形式引用同样接受', pathForRef(h + '.png') === path.join(root, h.slice(0, 2), h + '.png'));
    const bads = [
      ['../ 穿越', '../' + h + '.png'],
      ['..\\ 穿越', '..\\' + h + '.png'],
      ['同名目录穿越', h.slice(0, 2) + '/../../x.png'],
      ['绝对路径', 'C:\\Windows\\win.ini'],
      ['大写 hex', 'A'.repeat(64) + '.png'],
      ['hex 长度不足', 'abc.png'],
      ['非 hex 字符', 'g'.repeat(64) + '.png'],
      ['白名单外扩展（exe）', h + '.exe'],
      ['白名单外扩展（svg）', h + '.svg'],
      ['无扩展名', h],
      ['空引用', ''],
      ['null', null],
      ['%2e%2e 编码穿越', '%2e%2e/' + h + '.png'],
      ['查询串夹带', h + '.png?x=1'],
    ];
    for (const [name, ref] of bads) {
      check('拒绝：' + name, pathForRef(ref) === null, pathForRef(ref));
    }
  });

  /* ---------------- [6] 协议 URL 解析 ---------------- */
  sec('[6] resolveUrl：sancho-blob://<hash>.<ext> → 磁盘路径（只允许 root 内）', () => {

    const resolveUrl = fn('resolveUrl');
    const root = DIRS.d3.root;
    const h = 'b'.repeat(64);
    check('合法 URL → 磁盘路径', resolveUrl('sancho-blob://' + h + '.png') === path.join(root, h.slice(0, 2), h + '.png'));
    check('未知 scheme → null', resolveUrl('file:///etc/passwd') === null);
    check('http URL → null', resolveUrl('https://example.com/' + h + '.png') === null);
    check('穿越 URL → null', resolveUrl('sancho-blob://../../etc/passwd') === null);
    check('编码穿越 URL → null', resolveUrl('sancho-blob://%2e%2e%2f' + h + '.png') === null);
    check('大写 hex URL → null', resolveUrl('sancho-blob://' + 'C'.repeat(64) + '.png') === null);
    check('白名单外扩展 URL → null', resolveUrl('sancho-blob://' + h + '.exe') === null);
    check('无扩展 URL → null', resolveUrl('sancho-blob://' + h) === null);
    const urlFor = fn('urlFor');
    check('urlFor：ref → sancho-blob://<hash>.<ext>', urlFor({ hash: h, ext: 'png' }) === 'sancho-blob://' + h + '.png', urlFor({ hash: h, ext: 'png' }));
    check('urlFor：非法 ref → null（不给渲染层喂可疑字符串）', urlFor('../x') === null);
  });

  /* ---------------- [7] 读回与悬空引用 ---------------- */
  sec('[7] readDataUrl：往返一致；文件缺失（悬空引用）返回 null 而不是抛错', () => {

    const putDataUrl = fn('putDataUrl');
    const readDataUrl = fn('readDataUrl');
    const exists = fn('exists');
    const buf = jpegHeaderOnly(640, 480);
    const url = dataUrlOf('image/jpeg', buf);
    const r = putDataUrl(url);
    const back = readDataUrl(r.ref);
    check('读回的 dataUrl 与原始逐字节一致', typeof back === 'string' && back === url, back);
    check('exists(ref) = true', exists(r.ref) === true);
    check('不存在的引用 exists = false', exists({ hash: 'c'.repeat(64), ext: 'png' }) === false);
    check('悬空引用 readDataUrl = null（不抛错）', readDataUrl({ hash: 'c'.repeat(64), ext: 'png' }) === null);
    check('非法引用 readDataUrl = null', readDataUrl('../../etc/passwd') === null);
    // 内容被外部删除（用户手删 blobs 目录）→ 引用还在但读不到
    const p = B && B.pathForRef(r.ref);
    if (typeof p === 'string') fs.rmSync(p);
    check('把文件删掉后 readDataUrl = null（悬空引用可识别）', readDataUrl(r.ref) === null);
  });

  /* ---------------- [8] stats（store-doctor report 用） ---------------- */
  sec('[8] stats：文件数 / 总字节（供 store-doctor report）', () => {

    const init = fn('init');
    const putBuffer = fn('putBuffer');
    const stats = fn('stats');
    useDir('d8');
    const a = pngHeaderOnly(10, 10);
    const b = gifHeaderOnly(10, 10);
    putBuffer(a, 'png');
    putBuffer(b, 'gif');
    putBuffer(a, 'png'); // 重复：不应重复计数
    const s = stats();
    check('count = 2（按内容去重）', s && s.count === 2, s);
    check('bytes = 两个文件字节和', s && s.bytes === a.length + b.length, s);
    init(path.join(tmp, 'd8', 'empty-ud'));
    const s0 = stats();
    check('目录不存在时 stats = {count:0,bytes:0}（不抛错）', s0 && s0.count === 0 && s0.bytes === 0, s0);
  });

  /* ---------------- [9] 真实老库 fixture（只读） ---------------- */
  sec('[9] 真实老库（store.backup-before-slim.json）：7 张图全部可外置且逐字节可还原', () => {

    fn('init');
    const putDataUrl = fn('putDataUrl');
    const readDataUrl = fn('readDataUrl');
    const parseImageSize = fn('parseImageSize');
    useDir('d9');
    const fixture = path.join(__dirname, '..', 'store.backup-before-slim.json');
    if (!fs.existsSync(fixture)) {
      // 这份 fixture 被 .gitignore 挡着（`store.backup-*.json`）—— 真实老库快照、含对话正文，故意不进仓库。
      // 所以「新鲜 checkout 里没有它」是**环境不满足**，不是缺陷：打印 SKIP 原因并跳过，不计红。
      // 两种错法都要避开：静默跳过（「没跑」长得跟「跑过且绿」一模一样）；留着 FAIL（一条在任何新机器上
      // 都红的断言，会让整个 `npm test` 读数失去意义 —— 红久了就没人看了）。
      skips.push('[9] 真实老库 fixture 不在盘上（store.backup-before-slim.json 被 .gitignore 挡着，属环境不满足）');
      console.log('  SKIP  [9] fixture store.backup-before-slim.json 不在盘上：' + fixture);
    } else {
      const before = fs.readFileSync(fixture); // 只读：不改动仓库里的 fixture
      const st = JSON.parse(before.toString('utf8'));
      const urls = [];
      for (const s of st.sessions || []) {
        for (const m of s.messages || []) {
          if (Array.isArray(m.content)) for (const p of m.content) {
            if (p && p.type === 'image_url' && p.image_url && p.image_url.url) urls.push(p.image_url.url);
          }
        }
      }
      check('fixture 里有 7 张内嵌图', urls.length === 7, urls.length);
      let okAll = true;
      let bytesSum = 0;
      const hashes = new Set();
      for (const u of urls) {
        const r = putDataUrl(u);
        if (!r || !r.ok) { okAll = false; console.log('    外置失败：' + (r && r.error)); continue; }
        hashes.add(r.ref.hash);
        bytesSum += r.ref.bytes;
        const back = readDataUrl(r.ref);
        if (back !== u) { okAll = false; console.log('    往返不一致：' + r.ref.hash.slice(0, 12)); }
        const size = parseImageSize(Buffer.from(u.slice(u.indexOf(',') + 1), 'base64'));
        if (!size || !(size.w > 0 && size.h > 0)) { okAll = false; console.log('    尺寸解析失败：' + r.ref.hash.slice(0, 12)); }
        const p = B.pathForRef(r.ref);
        if (typeof p !== 'string' || !fs.existsSync(p)) { okAll = false; console.log('    落盘缺失：' + r.ref.hash.slice(0, 12)); }
      }
      check('7 张全部外置成功、落盘存在、读回与原文逐字节一致、宽高可解析', okAll);
      check('7 张互不相同（hash 去重后仍 7 份）', hashes.size === 7, hashes.size);
      const st2 = B.stats();
      check('stats 与逐张累加一致（' + bytesSum + ' 字节）', st2 && st2.count === 7 && st2.bytes === bytesSum, st2);
      check('fixture 文件本身未被改动（只读）', Buffer.compare(fs.readFileSync(fixture), before) === 0);
      // 老库里的图片体积参考值（写死会让后续 fixture 变更时红得莫名其妙，这里只报数）
      console.log('     实测：7 张图共 ' + bytesSum + ' 字节，最大单张 ' + Math.max(...urls.map((u) => Math.floor((u.length - u.indexOf(',') - 1) * 3 / 4))) + ' 字节');
    }
  });
} finally {
  // 清理必须写在 process.exit 之前（process.exit 之后的代码不会执行）
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log('\nBLOBS-TEST pass=' + pass + ' fail=' + fail + (skips.length ? ' skip=' + skips.length : ''));
// SKIP 必须留下名字与原因，并镜像一份到 stderr：只读摘要的人也要看得出「有几条没跑」。
if (skips.length) {
  const line = 'BLOBS-TEST SKIP=' + skips.length + ' :: ' + skips.join(' | ');
  console.log(line);
  console.error(line);
}
// 用 exitCode 而不是 process.exit()：本文件是纯 node、没有未关闭的句柄，自然退出会把 stdout 刷干净。
// （踩坑：退出码非 0 的运行器可能只回显 stderr —— 所以 FAIL 行同时也写 stderr，红才看得见。）
process.exitCode = fail ? 1 : 0;
