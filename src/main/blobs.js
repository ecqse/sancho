// blobs.js — 图片外置存储：userData/blobs/<sha256[0:2]>/<sha256>.<ext>（作业 3）
//
// 为什么要有它：图片目前以 base64 内嵌在 store.json 的 image_url.url 里，而 store 是「单文件全量重写」，
// 于是每次保存都要把整个图库序列化一遍（老库 4.8MB 里 1.4MB 是 base64），app:get-state 也把全量 base64
// structuredClone 给渲染层。外置后消息里只留引用：{ type:'image_url', blobRef:{hash,ext,mime,bytes,w,h}, name }。
//
// 三条纪律：
//   ① 文件名 = 内容 sha256（小写 hex）→ 同图天然去重，且可校验「文件确实是这份内容」；
//   ② 先写 blob 再落引用（绝不反序）：宁可留孤儿文件，也不让消息引用一个不存在的图；
//   ③ 引用是白名单：只接受 `^[0-9a-f]{64}\.(png|jpg|jpeg|webp|gif)$`。协议 URL（sancho-blob://）是
//      新增的攻击面——渲染层可控的字符串会变成磁盘路径，所以 `../`、大写 hex、白名单外扩展一律拒绝。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 与 ipc.js / app.js 的 8MB 同值（三处必须一致）
const MIME_BY_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const EXT_BY_MIME = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const REF_RE = /^([0-9a-f]{64})\.(png|jpg|jpeg|webp|gif)$/;
const SCHEME = 'sancho-blob:';

let root = null;

// store.init 时同步调用；blobs 目录惰性创建（第一次写图才 mkdir）
function init(userDataDir) {
  root = path.join(userDataDir, 'blobs');
  return root;
}
function rootDir() {
  return root;
}
function mimeForExt(ext) {
  return MIME_BY_EXT[String(ext || '').toLowerCase()] || null;
}
function extForMime(mime) {
  return EXT_BY_MIME[String(mime || '').toLowerCase()] || null;
}
// 扩展名归一：'PNG' / '.png' / 'image/jpeg' / 'jpeg' → 'png' / 'jpg'；白名单外一律 null
function normalizeExt(v) {
  let e = String(v == null ? '' : v).trim().toLowerCase();
  if (!e) return null;
  if (e.includes('/')) return extForMime(e);
  if (e.startsWith('.')) e = e.slice(1);
  if (e === 'jpeg') e = 'jpg';
  return Object.prototype.hasOwnProperty.call(MIME_BY_EXT, e) ? e : null;
}

/* ---------------- 图片头解析（E2：ref 里带 w/h，供 token 估算优先用分辨率） ----------------
   只读头部字段，不解码像素；任何一个格式不认识 / 头部截断 / 宽高为 0 都返回 null（不抛错），
   调用方据此把 w/h 记为 null，估算器再回落到按字节数估。 */
function parseImageSize(input) {
  const b = Buffer.isBuffer(input) ? input : null;
  if (!b || b.length < 10) return null;

  // PNG：签名 + 第一个 chunk 必须是 IHDR（宽高在 16/20 偏移，大端 u32）
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    if (b.toString('latin1', 12, 16) !== 'IHDR') return null;
    const w = b.readUInt32BE(16);
    const h = b.readUInt32BE(20);
    return (w > 0 && h > 0) ? { w, h } : null;
  }

  // GIF：GIF87a/GIF89a + 逻辑屏幕宽高（小端 u16）
  const sig6 = b.length >= 6 ? b.toString('latin1', 0, 6) : '';
  if (sig6 === 'GIF87a' || sig6 === 'GIF89a') {
    const w = b.readUInt16LE(6);
    const h = b.readUInt16LE(8);
    return (w > 0 && h > 0) ? { w, h } : null;
  }

  // WebP：RIFF....WEBP + 具体 chunk（VP8X 扩展 / VP8 有损 / VP8L 无损）
  if (b.length >= 16 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const fourcc = b.toString('latin1', 12, 16);
    if (fourcc === 'VP8X') {
      if (b.length < 30) return null;
      return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) }; // 存的是 w-1/h-1，24 位小端
    }
    if (fourcc === 'VP8 ') {
      if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null; // 起始码
      const w = b.readUInt16LE(26) & 0x3fff;
      const h = b.readUInt16LE(28) & 0x3fff;
      return (w > 0 && h > 0) ? { w, h } : null;
    }
    if (fourcc === 'VP8L') {
      if (b.length < 25 || b[20] !== 0x2f) return null;
      const b0 = b[21], b1 = b[22], b2 = b[23], b3 = b[24];
      const w = 1 + (b0 | ((b1 & 0x3f) << 8)); // 14 位宽 + 14 位高，各自存 w-1/h-1
      const h = 1 + (((b1 >> 6) & 0x03) | (b2 << 2) | ((b3 & 0x0f) << 10));
      return { w, h };
    }
    return null;
  }

  // JPEG：SOI 后按段长跳，SOFn 段里 高(u16) 在前、宽(u16) 在后
  if (b[0] === 0xff && b[1] === 0xd8) {
    const SOF = [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf];
    let i = 2;
    while (i + 3 < b.length) {
      if (b[i] !== 0xff) { i++; continue; } // 填充字节
      const marker = b[i + 1];
      if (marker === 0xff) { i++; continue; }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; } // 无长度段
      const len = b.readUInt16BE(i + 2);
      if (len < 2) return null;
      if (SOF.includes(marker)) {
        if (i + 9 >= b.length) return null;
        const h = b.readUInt16BE(i + 5);
        const w = b.readUInt16BE(i + 7);
        return (w > 0 && h > 0) ? { w, h } : null;
      }
      if (marker === 0xda) return null; // SOS：压缩数据开始，之前没遇到 SOF
      i += 2 + len;
    }
    return null;
  }
  return null;
}

// 按 magic 嗅探格式（可信度高于扩展名/客户端声称的 mime）
function sniffExt(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  const sig6 = buf.length >= 6 ? buf.toString('latin1', 0, 6) : '';
  if (sig6 === 'GIF87a' || sig6 === 'GIF89a') return 'gif';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'jpg';
  return null;
}

// dataUrl → { mime, ext, buf }；非白名单格式 / 非法 base64 / 空数据一律 null
function parseDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(dataUrl.trim());
  if (!m) return null;
  const mime = m[1].toLowerCase();
  const ext = extForMime(mime);
  if (!ext) return null;
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch { return null; }
  if (!buf.length) return null;
  return { mime, ext, buf };
}

// 纯函数：内容 → 引用（不落盘）
function refForBuffer(buf, extHint) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  const ext = sniffExt(buf) || normalizeExt(extHint);
  if (!ext) return null;
  const size = parseImageSize(buf);
  return {
    hash: crypto.createHash('sha256').update(buf).digest('hex'),
    ext,
    mime: MIME_BY_EXT[ext],
    bytes: buf.length,
    w: size ? size.w : null,
    h: size ? size.h : null,
  };
}

// 落盘（tmp + rename；目标已存在即视为命中，不重写）
function putBuffer(buf, extHint) {
  if (!root) return { ok: false, error: 'blobs 未初始化：缺少 userData 目录' };
  if (!Buffer.isBuffer(buf) || !buf.length) return { ok: false, error: '空的图片数据' };
  if (buf.length > MAX_IMAGE_BYTES) {
    return { ok: false, error: `图片超过 8MB（${(buf.length / 1024 / 1024).toFixed(1)}MB）` };
  }
  const ref = refForBuffer(buf, extHint);
  if (!ref) return { ok: false, error: '不支持的图片格式（只支持 PNG / JPEG / WebP / GIF）' };
  const p = path.join(root, ref.hash.slice(0, 2), `${ref.hash}.${ref.ext}`);
  try {
    if (fs.existsSync(p)) return { ok: true, ref, created: false };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, p);
    return { ok: true, ref, created: true };
  } catch (e) {
    return { ok: false, error: `图片写入失败：${e && e.message ? e.message : String(e)}` };
  }
}

// 先写 blob 再落引用（唯一入口，禁止反序）
function putDataUrl(dataUrl, extHint) {
  const p = parseDataUrl(dataUrl);
  if (!p) return { ok: false, error: '无法识别的图片数据（非白名单 base64 dataUrl）' };
  return putBuffer(p.buf, p.ext);
}

// 消息 part 形态（老格式 dataUrl → 新格式 blobRef；不含任何 base64）
/* 内联 dataUrl（**不落盘**）：临时会话的图片走这条路（隐私批次 8 收尾）。
   为什么需要它：临时会话不写盘，但消息里既不能带 blobRef（那会把图留在 blobs/ 里 —— 总览之外的一份
   图像副本，且会话本身不落盘，下次启动这些 blob 就成了没人认领的孤儿），也不能一点都不带（图整个丢了）。
   校验口径与 putBuffer **逐条相同**（空数据 / 8MB 上限 / 格式白名单 / 头解析），只有最后一步不写文件；
   两处各写一遍校验就会走样，所以这里复用 refForBuffer 这同一个纯函数。 */
function dataUrlForBuffer(buf, extHint) {
  if (!Buffer.isBuffer(buf) || !buf.length) return { ok: false, error: '空的图片数据' };
  if (buf.length > MAX_IMAGE_BYTES) {
    return { ok: false, error: `图片超过 8MB（${(buf.length / 1024 / 1024).toFixed(1)}MB）` };
  }
  const ref = refForBuffer(buf, extHint);
  if (!ref) return { ok: false, error: '不支持的图片格式（只支持 PNG / JPEG / WebP / GIF）' };
  return { ok: true, dataUrl: `data:${ref.mime};base64,${buf.toString('base64')}`, ext: ref.ext, bytes: ref.bytes };
}

function partFromDataUrl(dataUrl, name) {
  const r = putDataUrl(dataUrl);
  if (!r.ok) return r;
  const part = { type: 'image_url', blobRef: r.ref };
  if (name) part.name = name;
  return { ok: true, ref: r.ref, created: r.created, part };
}

/* ---------------- 引用白名单 ---------------- */
function fileNameOf(ref) {
  if (typeof ref === 'string') return REF_RE.test(ref) ? ref : null;
  if (!ref || typeof ref !== 'object') return null;
  const name = `${String(ref.hash || '')}.${String(ref.ext || '')}`;
  return REF_RE.test(name) ? name : null;
}
function isInside(dir, p) {
  const d = path.resolve(dir) + path.sep;
  const t = path.resolve(p);
  return t.startsWith(d);
}
// 引用 → 磁盘路径；任何不合规（穿越、大写 hex、白名单外扩展、未初始化）返回 null
function pathForRef(ref) {
  if (!root) return null;
  const name = fileNameOf(ref);
  if (!name) return null;
  const p = path.join(root, name.slice(0, 2), name);
  return isInside(root, p) ? p : null; // 白名单已足够，这里再比一次前缀做双保险
}
// 渲染层 <img src> 用的 URL（主进程协议按同一规则反解）
function urlFor(ref) {
  const name = fileNameOf(ref);
  return name ? `${SCHEME}//${name}` : null;
}
// 协议 URL → 磁盘路径；URI 解码后再过白名单（%2e%2e 之类解码后就露出 ../ 被拒）
// 注意：sancho-blob 是 standard scheme，Chromium 会把 `sancho-blob://<name>` 规范化成
// `sancho-blob://<name>/`（name 当 host、path 补成空）。所以引用名只取 scheme 之后到第一个
// `/`、`?`、`#` 为止的那一段；多出来的 path 段一律**丢弃**（绝不 join，避免引入用户输入段）。
function resolveUrl(url) {
  const s = String(url == null ? '' : url);
  if (!/^sancho-blob:\/\//i.test(s)) return null;
  let rest = s.slice('sancho-blob://'.length);
  const q = rest.search(/[/?#]/);
  if (q >= 0) rest = rest.slice(0, q);
  try { rest = decodeURIComponent(rest); } catch { return null; }
  return pathForRef(rest);
}

function exists(ref) {
  const p = pathForRef(ref);
  return p ? fs.existsSync(p) : false;
}
function readBuffer(ref) {
  const p = pathForRef(ref);
  if (!p) return null;
  try { return fs.readFileSync(p); } catch { return null; }
}
// 悬空引用（引用在、文件没了）返回 null：调用方据此显示占位/降级，不许崩
function readDataUrl(ref) {
  const name = fileNameOf(ref);
  if (!name) return null;
  const buf = readBuffer(ref);
  if (!buf) return null;
  return `data:${mimeForExt(name.split('.').pop()) || 'image/png'};base64,${buf.toString('base64')}`;
}

/* ---------------- blobs/ 目录清单（两个消费方共用一份） ----------------
   两类文件：合规范（内容 sha256 命名，REF_RE）与半成品 `.tmp`（putBuffer 崩在中途留下的）。
   **单一真源**：store-doctor 的 `blobs-gc` 与主进程的「清理孤儿图片」（localdata.js / 设置页）都走它 ——
   孤儿判定错一次就是误删用户的图库，这种逻辑不许有第二份实现（test-blobs-gc 会把它整份复制到临时仓库跑全链路）。 */
function listFiles() {
  const out = { files: [], tmp: [] };
  if (!root) return out;
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; } // 桶目录（hash 前两位）
      let size = 0;
      try { size = fs.statSync(p).size; } catch {}
      if (REF_RE.test(e.name)) out.files.push({ name: e.name, path: p, size });
      else if (e.name.endsWith('.tmp')) out.tmp.push({ name: e.name, path: p, size });
      // 其余异物既不算图也不算半成品：不列入、更不删（不是本应用写的东西）
    }
  };
  walk(root);
  return out;
}

// 体检用：文件数 / 总字节（store-doctor report）
function stats() {
  const out = { count: 0, bytes: 0 };
  if (!root) return out;
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!REF_RE.test(e.name)) continue; // 半成品 .tmp / 异物不计入
      try { out.count++; out.bytes += fs.statSync(p).size; } catch {}
    }
  };
  walk(root);
  return out;
}

/* 一批磁盘路径 → 引用（批次 22，清单第 12 条）：**逐张处理，一张不合格不牵连整批**。
   这是「一次选 5 张图、第 3 张太大」那个缺陷的修法：旧实现（ipc.js 的 dialog:pick-image）
   在循环里碰到第一张超限就 `return { ok:false }`，可前两张的字节**已经写进 blobs/** 了 —— 界面
   把它们一起丢掉，盘上却凭空多出两个没人引用的文件（界面与事实不一致，且只有 GC 能收拾）。
   语义钉在这里而不是 ipc 里，是因为 ipc.js 要 electron、测不了；本文件是纯 node，能被单测钉住
   （test/test-attach.js 组 B）。返回值与入参**同序**：ok 与 failed 各自保持原顺序。 */
function putPaths(paths, opt) {
  const inline = !!(opt && opt.inline === true);
  const max = (opt && typeof opt.maxBytes === 'number' && opt.maxBytes > 0) ? opt.maxBytes : MAX_IMAGE_BYTES;
  const ok = [];
  const failed = [];
  for (const p of paths || []) {
    const name = path.basename(String(p == null ? '' : p));
    try {
      const stat = fs.statSync(p);
      if (stat.size > max) { failed.push({ name, error: `超过 ${Math.round(max / 1024 / 1024)}MB` }); continue; }
      const buf = fs.readFileSync(p);
      const put = inline ? dataUrlForBuffer(buf, path.extname(p).slice(1)) : putBuffer(buf, path.extname(p).slice(1));
      if (!put.ok) { failed.push({ name, error: put.error }); continue; }
      ok.push(inline ? { name, dataUrl: put.dataUrl, bytes: buf.length } : { name, ref: put.ref, bytes: buf.length });
    } catch (e) {
      failed.push({ name, error: '读不到这个文件（' + ((e && e.message) || '未知原因') + '）' });
    }
  }
  return { ok, failed };
}

module.exports = {
  MAX_IMAGE_BYTES, MIME_BY_EXT, EXT_BY_MIME, REF_RE, SCHEME,
  init, rootDir, mimeForExt, extForMime, normalizeExt,
  sniffExt, parseImageSize, parseDataUrl,
  refForBuffer, putBuffer, putDataUrl, dataUrlForBuffer, partFromDataUrl,
  fileNameOf, pathForRef, urlFor, resolveUrl, listFiles,
  exists, readBuffer, readDataUrl, stats, putPaths,
};
