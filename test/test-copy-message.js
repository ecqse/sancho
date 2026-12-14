// test/test-copy-message.js — 「图文整条复制」主进程通道（2026-12 用户报障
// 「点问题只能复制我的文字，不能复制我的图片」）的单测（纯 node：node test/test-copy-message.js）
//
// 新增 app:copy-message：渲染层只递 text + blobRef/dataUrl 列表，主进程用
// clipboard.write([new ClipboardItem({...})]) 一次原子写入 text/plain + text/html（内嵌全部图）+ 首图位图。
// ⚠ 桩必须照**真机报错的形状**造（真机原话 "clipboard.write expects an array of ClipboardItem"）：
//   write 只认 ClipboardItem[] 数组，item 的值只收 string|Buffer —— 最初失败真凶是 image/png 塞了
//   Blob（浏览器形状）；中途照旧文档改成 {text,html,image} 普通对象又被打脸。两轮教训同一条：
//   桩把真 API 形状造错 = 测试测的是桩不是产品，假绿比红更贵。
//
// 被测的是 ipc.js 里 app:copy-message 的**真 handler**（vm + 桩装载，同 test-copy-image 先例）：
//   · 权限清单 clipboard 关掉 → 拒收且把理由带回去（陷阱 53：静默失败=「按钮坏了」）；
//   · 图 + 文 → 三种格式一次写入：plain 逐字原文 / html 文字转义 + 全部图 base64 内嵌 / 首图位图；
//   · 纯图（无文字）也收；纯文字（无图）也收（plain+html，不写位图）；
//   · 悬空引用 / 非白名单 dataUrl → 跳过并计入 missing（**缺图必须说话**，静默丢图正是本功能要修的病）；
//   · 全部图缺且无文字 → ok:false；什么都不递 → ok:false（不写空剪贴板）；
//   · html 转义：文字里的 <script> 不许原样进 html（粘到富文本目标就是注入面）。
// 渲染层那半（ctxCopyItems 的 copyMessage 项 / copyMessageToClipboard 形状归一）钉在
// test-ctx-menu.js 组 2¾ 与 test-image-viewer.js [7]。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const os = require('os');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : '');
    console.log(line);
    console.error(line); // 红行同时写 stderr（陷阱 19）
  }
}

const root = path.join(__dirname, '..');
const blobs = require(path.join(root, 'src', 'main', 'blobs.js'));

// 最小真 PNG（同 test-copy-image 的夹具造法）
function crc32(buf) {
  if (typeof require('zlib').crc32 === 'function') return require('zlib').crc32(buf) >>> 0;
  let c, table = [];
  for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', Buffer.from([0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01])),
  chunk('IEND', Buffer.alloc(0)),
]);
const PNG2 = Buffer.concat([PNG, Buffer.from([0x00])]); // 第二张：字节不同 → hash 不同（sniffExt 仍认 png）
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x00, 0x00, 0x01]);

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sancho-copymsg-'));
  blobs.init(tmp);
  const putPng = blobs.putBuffer(PNG, 'png');
  const putPng2 = blobs.putBuffer(PNG2, 'png');
  const putJpg = blobs.putBuffer(JPG, 'jpg');
  check('夹具：三张图真落盘', putPng.ok && putPng2.ok && putJpg.ok, [putPng, putPng2, putJpg]);

  /* ---------------- 真 handler：vm + 桩装载 ipc.js ---------------- */
  const handlers = new Map();
  const writes = []; // clipboard.write 收到的 ClipboardItem[] 数组（真机形状）
  let wCount = 0, pCount = 0;
  let clipboardOff = false;
  let dropText = false; // 模拟平台吞掉 text/plain（读回校验必须当场红，不许 ok:true 假绿）
  let crlfText = false; // 模拟 Windows：写入时把 \n 规范成 \r\n（真机误报根因，归一后不许错杀）
  let flakyReads = 0; // 前 N 次读回空串（剪贴板被别的进程短暂占用），重试后应读到真值
  let staleText = null; // 非 null 时 readText 恒回这串「别的字」（写入被顶掉/真吞字的形状）
  const mkImg = (empty) => ({ isEmpty: () => empty, toPNG: () => { pCount++; return Buffer.from('png-transcoded'); } });
  // 照真机造的 ClipboardItem：值只收 string|Buffer，Blob/nativeImage/对象一律当场抛
  class ClipboardItemStub {
    constructor(items) {
      if (!items || typeof items !== 'object') throw new TypeError('ClipboardItem 要一个 {mime: string|Buffer} 对象');
      for (const [k, v] of Object.entries(items)) {
        if (typeof v !== 'string' && !Buffer.isBuffer(v)) {
          throw new TypeError(`ClipboardItem['${k}'] 只收 string|Buffer，收到 ${v && v.constructor && v.constructor.name}`);
        }
      }
      this.items = items; this.types = Object.keys(items);
    }
  }
  const electronStub = {
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    dialog: {}, app: { getPath: () => '', getVersion: () => '0' },
    shell: {}, nativeTheme: {},
    ClipboardItem: ClipboardItemStub,
    clipboard: {
      write: async (data) => {
        // 真机原话钉死：不是数组 / 元素不是 ClipboardItem → 当场抛（照旧文档写普通对象在这就红）
        if (!Array.isArray(data) || !data.every((it) => it instanceof ClipboardItemStub)) {
          throw new TypeError('clipboard.write expects an array of ClipboardItem');
        }
        writes.push(data); wCount++;
      },
      read: async () => [],
      writeImage: async () => {}, readImage: () => mkImg(false),
      writeText: async () => {},
      // 读回校验用：照最近一次写入的 text/plain 回（dropText=true 模拟平台吞掉文字格式；
      // crlfText=true 模拟 Windows 换行规范化；flakyReads 模拟占用期读空）
      readText: () => {
        if (staleText !== null) return staleText;
        if (flakyReads > 0) { flakyReads--; return ''; }
        if (dropText || !writes.length) return '';
        const t = writes[writes.length - 1][0].items['text/plain'] || '';
        return crlfText ? t.replace(/\n/g, '\r\n') : t;
      },
      readHTML: () => '',
    },
    nativeImage: {
      createFromBuffer: (buf) => {
        const isPng = buf[0] === 0x89 && buf[1] === 0x50;
        const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
        const isTrans = buf.toString('latin1') === 'png-transcoded';
        return mkImg(!(isPng || isJpg || isTrans));
      },
    },
  };
  const storeStub = {
    get: () => ({ sessions: [], settings: clipboardOff ? { permissions: { clipboard: false } } : {} }),
    sessionsFull: () => ({ ok: true, sessions: [] }),
    isSecure: () => true, isSessionsLocked: () => false, lockedReason: () => '',
    lastSaveError: () => '', getMigrationStatus: () => null,
  };
  const req = (p) => {
    if (p === 'electron') return electronStub;
    if (p === './store') return storeStub;
    if (p === './blobs') return blobs;
    if (p === './permissions') return require(path.join(root, 'src', 'main', 'permissions.js'));
    return new Proxy(function () {}, { get: () => () => ({}), apply: () => ({}) });
  };
  const sandbox = { require: req, module: { exports: {} }, exports: {}, console, process, Buffer, Blob, setTimeout, clearTimeout, setInterval, clearInterval, __dirname: path.join(root, 'src', 'main'), __filename: path.join(root, 'src', 'main', 'ipc.js') };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  let loadOk = true, loadErr = '';
  try {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', 'main', 'ipc.js'), 'utf8'), ctx, { filename: 'ipc.js' });
    const reg = sandbox.module.exports && sandbox.module.exports.register;
    if (typeof reg !== 'function') throw new Error('register 未导出');
    reg(() => null);
  } catch (e) { loadOk = false; loadErr = String((e && e.stack) || e); }
  check('ipc.js 桩下装载成功，app:copy-message 真注册了', loadOk && handlers.has('app:copy-message'), loadErr);
  const h = handlers.get('app:copy-message');
  if (!h) { finish(); return; }
  const lastEntries = () => writes[writes.length - 1][0].items;

  /* ---------------- [1] 权限闸 ---------------- */
  console.log('\n[1] 权限清单 clipboard 那一项管这条路');
  {
    clipboardOff = true;
    const r = await h(null, { text: '问题', images: [{ ref: putPng.ref }] });
    check('关掉 → ok:false 且带理由，一次都不写', r.ok === false && !!r.error && wCount === 0, r);
    clipboardOff = false;
  }

  /* ---------------- [2] 图 + 文：三种格式一次原子写入 ---------------- */
  console.log('\n[2] 图 + 文 → plain + html + 首图位图');
  {
    const r = await h(null, { text: '看这两张图\n第二行', images: [{ ref: putPng.ref }, { ref: putPng2.ref }] });
    check('ok:true + missing=0 + 真写了一次（原子）', r.ok === true && r.missing === 0 && wCount === 1, r);
    const e = lastEntries();
    check('text/plain 逐字原文（换行不丢）', e['text/plain'] === '看这两张图\n第二行', e['text/plain']);
    const html = e['text/html'];
    check('html：换行成 <br> + 两张图都内嵌（base64 逐字节对得上）',
      typeof html === 'string' && html.includes('看这两张图<br>第二行') &&
      html.includes('data:image/png;base64,' + PNG.toString('base64')) &&
      html.includes('data:image/png;base64,' + PNG2.toString('base64')), html && html.slice(0, 120));
    check('image/png **不写**（有文字时位图会让微信等粘贴端只贴图丢字 —— 2026-12「还是没有文字」第四层根因）',
      !('image/png' in e), Object.keys(e));
  }

  /* ---------------- [3] 纯图 / 纯文字 / JPEG 首图 ---------------- */
  console.log('\n[3] 边界形态');
  {
    const r = await h(null, { text: '', images: [{ ref: putPng.ref }] });
    const e = lastEntries();
    check('纯图（无文字）也收：无 text/plain、html 只有 <img>', r.ok === true && !('text/plain' in e) && /^<img /.test(e['text/html']), r);
    check('纯图才写位图（粘画图/只认位图的目标靠它；值是 Buffer）',
      Buffer.isBuffer(e['image/png']) && e['image/png'].length > 0, e['image/png']);
    const before = pCount;
    const rj = await h(null, { text: '', images: [{ ref: putJpg.ref }, { ref: putPng.ref }] });
    // JPEG 转码路调两次 toPNG：一次转 PNG 字节、一次取位图载荷（PNG 原样路只调后一次）
    check('纯图 + JPEG 首图 → 先 toPNG 再进位图（与 app:copy-image 同一条转码路）', rj.ok === true && pCount === before + 2, { rj, before, pCount });
    check('html 里 JPEG 保持原 mime（不转码，粘富文本目标拿原图）', lastEntries()['text/html'].includes('data:image/jpeg;base64,'));
    const rj2 = await h(null, { text: 'jpg 在前', images: [{ ref: putJpg.ref }, { ref: putPng.ref }] });
    check('图 + 文：即使首图是 JPEG 也不写位图（有字就不给粘贴端「只贴图」的机会）',
      rj2.ok === true && !('image/png' in lastEntries()), lastEntries() && Object.keys(lastEntries()));
    const rt = await h(null, { text: '只有文字', images: [] });
    const et = lastEntries();
    check('纯文字也收：plain + html、不写位图', rt.ok === true && et['text/plain'] === '只有文字' && !('image/png' in et), rt);
  }

  /* ---------------- [4] 缺图必须说话 ---------------- */
  console.log('\n[4] 悬空引用 / 非白名单 dataUrl → missing 计数');
  {
    const gone = { hash: 'f'.repeat(64), ext: 'png' };
    const r = await h(null, { text: '带一张丢了的图', images: [{ ref: putPng.ref }, { ref: gone }, { dataUrl: 'data:text/html;base64,AAAA' }] });
    check('好图照写 + missing=2 如实上报（不静默丢）', r.ok === true && r.missing === 2 && lastEntries()['text/html'].includes(PNG.toString('base64')), r);
    const all = await h(null, { text: '  ', images: [{ ref: gone }] });
    check('全部图缺且无文字 → ok:false 要说话，不写空剪贴板', all.ok === false && !!all.error, all);
  }

  /* ---------------- [5] 转义与空载荷 ---------------- */
  console.log('\n[5] html 转义 / 空载荷');
  {
    const r = await h(null, { text: '<script>alert(1)</script> & 正文', images: [] });
    const html = lastEntries()['text/html'];
    check('文字里的 < > & 转义（粘到富文本目标不是注入面）',
      r.ok === true && html.includes('&lt;script&gt;') && html.includes('&amp;') && !html.includes('<script>'), html);
    const wBefore = wCount;
    const r0 = await h(null, {});
    const r1 = await h(null, null);
    check('什么都不递 / null → ok:false 不抛不写', r0.ok === false && r1.ok === false && wCount === wBefore, [r0, r1]);
  }

  /* ---------------- [6] 读回校验：读回「别的字」才红；读回空只软警告 ---------------- */
  console.log('\n[6] 读回校验（硬失败=读回别的字；读回始终空=软警告不判失败）');
  {
    staleText = '剪贴板里是别人的旧字';
    const r = await h(null, { text: '这段字必须真在剪贴板里', images: [{ ref: putPng.ref }] });
    check('读回是别的字（写入被顶掉/真吞字）→ ok:false 带人话（不假绿）',
      r.ok === false && /读回校验/.test(r.error || ''), r);
    staleText = null;
    dropText = true;
    const rw = await h(null, { text: '读回始终为空的字', images: [{ ref: putPng.ref }] });
    check('读回始终为空（延迟渲染/占用）→ ok:true + warn 软警告（第七层：不许红字说失败）',
      rw.ok === true && typeof rw.warn === 'string' && rw.warn.length > 0, rw);
    dropText = false;
    const r2 = await h(null, { text: '这段字必须真在剪贴板里', images: [{ ref: putPng.ref }] });
    check('正常写入 → 读回一致 → ok:true 且无 warn', r2.ok === true && !r2.warn, r2);
  }

  /* ---------------- [7] 真机形状：CRLF 规范化 / 读回占用不许错杀 ---------------- */
  console.log('\n[7] Windows 换行规范化 / 剪贴板占用（2026-12 真机误报「读回校验不一致」）');
  {
    crlfText = true;
    const r = await h(null, { text: '第一行\n第二行\n第三行', images: [{ ref: putPng.ref }] });
    check('Windows 把 LF 写成 CRLF → 归一换行后比对，不许误报（字其实在）', r.ok === true && !r.warn, r);
    crlfText = false;
    flakyReads = 4;
    const r2 = await h(null, { text: '占用期读空测试', images: [] });
    check('前四次读回空串（占用比旧重试窗更长）→ 5 次重试内读到真值，ok 且无 warn', r2.ok === true && !r2.warn, r2);
    staleText = '别的字';
    const r3 = await h(null, { text: '真被吞的字', images: [] });
    check('归一 + 重试后读回仍是别的字 → 照样红（保险丝没被重试松掉）', r3.ok === false && /读回校验/.test(r3.error || ''), r3);
    staleText = null;
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  finish();
}

function finish() {
  console.log('\nCOPY-MESSAGE-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
