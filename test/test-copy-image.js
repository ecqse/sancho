// test/test-copy-image.js — 「右键直接复制图片」主进程通道（2026-12 用户报障）的单测
//（纯 node：node test/test-copy-image.js）
//
// 报障原文：「复制图片太傻了，为什么我不能右键直接复制图片，复制图片只会复制我的文字」。
// 根因：此前右键菜单只有文本复制（copyTextToClipboard），图片没有自己的复制出口。
// 新增 app:copy-image：渲染层只递 blobRef / 内联 dataUrl，主进程解码成位图写系统剪贴板。
//
// 被测的是 ipc.js 里 app:copy-image 的**真 handler**（vm + 桩装载，同 test-session-search [2] 先例）：
//   · 权限清单 clipboard 关掉 → 拒收且把理由带回去（静默失败会被当成「按钮坏了」，陷阱 53）；
//   · blobRef 来路：白名单 + 盘上真有那份才写（读不到 → ok:false，不抛）；
//   · 内联 dataUrl 来路：过 blobs.parseDataUrl 同一把尺（非白名单 → 拒）；
//   · JPEG 先 toPNG 再写（系统位图剪贴板认 PNG 最稳）；PNG 原样写；
//   · 解码失败（nativeImage 空图）→ ok:false 要说话；
//   · 什么都不递 → ok:false（不写空剪贴板）。
// 渲染层那半（ctxCopyItems 的 copyImage 项 / copyImageToClipboard 形状归一）钉在
// test-ctx-menu.js 组 2½ 与 test-image-viewer.js [5][6]。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const os = require('os');
const crypto = require('crypto');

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

// 最小真 PNG（1x1，手写 IHDR/IDAT/IEND 太脆 —— 用 blobs 自己的白名单造一份合法字节）
// 8 字节签名 + IHDR(1x1,8bit RGBA) + 空 IDAT + IEND；CRC 用 zlib.crc32（node 24 有）
function crc32(buf) {
  if (typeof require('zlib').crc32 === 'function') return require('zlib').crc32(buf) >>> 0;
  // 回落：逐位算（只跑一次，性能无所谓）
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
ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6; // 1x1 RGBA
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', Buffer.from([0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01])), // zlib 空流
  chunk('IEND', Buffer.alloc(0)),
]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x02, 0x00, 0x00, 0x01]); // JPEG 魔数头（够 sniffExt 认）

async function main() {
  // 真 blobs + 临时目录：putBuffer 落盘 → readBuffer 读回，全走真函数（不 mock 被测对象）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sancho-copyimg-'));
  blobs.init(tmp);
  const putPng = blobs.putBuffer(PNG, 'png');
  const putJpg = blobs.putBuffer(JPG, 'jpg');
  check('夹具：PNG/JPG 真落盘（后面读的就是盘上那份）', putPng.ok && putJpg.ok, [putPng, putJpg]);

  /* ---------------- 真 handler：vm + 桩装载 ipc.js ---------------- */
  const handlers = new Map();
  const writes = [];   // clipboard.writeImage 收到的图
  const pngCalls = []; // toPNG 被调过几次（JPEG 转码判据）
  // ⚠ 计数断言一律记**调用前基线**再比增量：vm 沙箱里数组/对象跨 realm，
  // 宿主侧 .length 读沙箱数组不可靠（实测恒 undefined）——普通值（数字）跨 realm 没问题。
  let wCount = 0, pCount = 0;
  let clipboardOff = false;
  const mkImg = (empty) => ({ isEmpty: () => empty, toPNG: () => { pngCalls.push(1); pCount++; return Buffer.from('png-transcoded'); } });
  const electronStub = {
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    dialog: {}, app: { getPath: () => '', getVersion: () => '0' },
    shell: {}, nativeTheme: {},
    clipboard: {
      writeImage: async (img) => { writes.push(img); wCount++; },
      readImage: async () => mkImg(false),
      writeText: async () => {}, readText: async () => '',
    },
    nativeImage: {
      // createFromBuffer：真 PNG/JPG 魔数 → 可解码；转码产物 'png-transcoded' → 可解码；其余 → 空图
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
    if (p === './blobs') return blobs; // 真模块（临时目录已 init）
    if (p === './permissions') return require(path.join(root, 'src', 'main', 'permissions.js')); // 真判定（纯函数无状态）：权限闸那条断言不许被空壳桩洗绿
    return new Proxy(function () {}, { get: () => () => ({}), apply: () => ({}) });
  };
  const sandbox = { require: req, module: { exports: {} }, exports: {}, console, process, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, __dirname: path.join(root, 'src', 'main'), __filename: path.join(root, 'src', 'main', 'ipc.js') };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  let loadOk = true, loadErr = '';
  try {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', 'main', 'ipc.js'), 'utf8'), ctx, { filename: 'ipc.js' });
    const reg = sandbox.module.exports && sandbox.module.exports.register;
    if (typeof reg !== 'function') throw new Error('register 未导出');
    reg(() => null);
  } catch (e) { loadOk = false; loadErr = String((e && e.stack) || e); }
  check('ipc.js 桩下装载成功，app:copy-image 真注册了', loadOk && handlers.has('app:copy-image'), loadErr);
  const h = handlers.get('app:copy-image');
  if (!h) { finish(); return; }

  /* ---------------- [1] 权限闸 ---------------- */
  console.log('\n[1] 权限清单 clipboard 那一项管这条路');
  {
    clipboardOff = true;
    const r = await h(null, { ref: putPng.ref });
    check('关掉 → ok:false 且带理由（不静默），一次都不写', r.ok === false && !!r.error && wCount === 0, r);
    clipboardOff = false;
  }

  /* ---------------- [2] blobRef 来路 ---------------- */
  console.log('\n[2] blobRef：盘上那份 → 位图');
  {
    const r = await h(null, { ref: putPng.ref });
    check('PNG 引用 → ok:true + bytes 如实 + 真写了位图', r.ok === true && r.bytes === PNG.length && wCount === 1, r);
    check('PNG 原样写（不转码）', pCount === 0);
    const rj = await h(null, { ref: putJpg.ref });
    check('JPEG 引用 → 先 toPNG 再写（系统位图剪贴板认 PNG 最稳）', rj.ok === true && pCount === 1 && wCount === 2, rj);
    const bad = await h(null, { ref: { hash: 'zz', ext: 'png' } });
    check('引用不合规（白名单外）→ ok:false 要说话，不写', bad.ok === false && /读取失败/.test(bad.error) && wCount === 2, bad);
    const gone = await h(null, { ref: { hash: 'f'.repeat(64), ext: 'png' } });
    check('引用合规但文件不在 → ok:false（悬空引用不抛）', gone.ok === false && wCount === 2, gone);
  }

  /* ---------------- [3] 内联 dataUrl 来路 ---------------- */
  console.log('\n[3] 内联 dataUrl（临时会话）：同一把尺');
  {
    const url = 'data:image/png;base64,' + PNG.toString('base64');
    const r = await h(null, { dataUrl: url });
    check('合法 dataUrl → ok:true 真写', r.ok === true && wCount === 3, r);
    const bad = await h(null, { dataUrl: 'data:text/html;base64,AAAA' });
    check('非白名单 mime → 拒（parseDataUrl 同一把尺，不另造判定）', bad.ok === false && wCount === 3, bad);
    const corrupt = await h(null, { dataUrl: 'data:image/png;base64,AAAA' });
    check('mime 对但字节解不出图 → ok:false 要说话（nativeImage 空图）', corrupt.ok === false && /解码失败/.test(corrupt.error) && wCount === 3, corrupt);
  }

  /* ---------------- [4] 什么都不递 ---------------- */
  console.log('\n[4] 空载荷');
  {
    const r = await h(null, {});
    check('缺数据 → ok:false（不写空剪贴板）', r.ok === false && wCount === 3, r);
    const r2 = await h(null, null);
    check('payload=null 不抛', r2 && r2.ok === false, r2);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  finish();
}

function finish() {
  console.log('\nCOPY-IMAGE-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
