// make-icon.js — Sancho 风车图标生成器
// 几何：方形画布；四叶 La Mancha 风帆状渐窄（带后掠成风车动势），整体旋 45° 免读成医疗十字；
//       hub 为负空间圆点（叶内缘伸过圆心再被圆孔挖出，直径≈画布 12%）。只实心、不描边、不渐变、不第三色。
// 色彩：light 纸白底+赭橙叶；trans 透明底+赭橙叶（Windows ico，亮暗任务栏通吃，无黑底）；
//       mono 透明底+纯墨（打印/mono favicon）。
// 尺寸梯 16/24/32/48/64/128/256/512；16px 简化版（叶加粗≥2px、取消渐窄）。
// 另出 maskable（80% 安全区）；icon.ico = trans 套多尺寸。
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const PAPER = [247, 244, 239];
const OCHRE = [168, 107, 60];
const INK = [23, 24, 26];

// 叶片 = 圆角矩形帆：偏置贴在辐条一侧（风车/纸风车排布），不是对称尖镖 → 不读成飞镖
function bladeSDFs(C, o = {}) {
  const k = o.scale || 1;
  const simplified = o.simplified;
  const hubR = 0.07 * C * k;
  const v0 = hubR * 0.5; // 径向起止
  const v1 = 0.46 * C * k;
  const w = simplified ? Math.max(2.0, 0.17 * C) : 0.13 * C * k; // 帆宽
  const u0 = 0.015 * C * k; // 切向偏置 → 风车动势
  const r = Math.min(w * 0.45, 0.05 * C * k); // 圆角
  const sdf = [];
  for (let i = 0; i < 4; i++) {
    const th = ((45 + i * 90) * Math.PI) / 180;
    sdf.push({ th, cu: u0 + w / 2, cv: (v0 + v1) / 2, hu: w / 2, hv: (v1 - v0) / 2, r });
  }
  return { sdf, hubR };
}

function sdRoundRect(u, v, cu, cv, hu, hv, r) {
  const qx = Math.abs(u - cu) - hu + r;
  const qy = Math.abs(v - cv) - hv + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function bladeDist(blades, px, py, C) {
  const dx = px - C / 2;
  const dy = py - C / 2;
  let best = Infinity;
  for (const b of blades.sdf) {
    const u = -dx * Math.sin(b.th) + dy * Math.cos(b.th); // 切向
    const v = dx * Math.cos(b.th) + dy * Math.sin(b.th); // 径向
    const d = sdRoundRect(u, v, b.cu, b.cv, b.hu, b.hv, b.r);
    if (d < best) best = d;
  }
  return { d: best, hubR: blades.hubR };
}

function render(C, variant, o = {}) {
  const blades = bladeSDFs(C, o);
  // light: 纸白底+赭橙；trans: 透明底+赭橙；mono: 透明底+墨
  const bg = variant === 'light' ? PAPER : null;
  const fg = variant === 'mono' ? INK : OCHRE;
  const img = new Float64Array(C * C * 4);
  for (let y = 0; y < C; y++) {
    for (let x = 0; x < C; x++) {
      let cov = 0;
      for (const sy of [0.25, 0.75]) {
        for (const sx of [0.25, 0.75]) {
          const px = x + sx, py = y + sy;
          const { d, hubR } = bladeDist(blades, px, py, C);
          const inHub = Math.hypot(px - C / 2, py - C / 2) < hubR;
          if (d < 0 && !inHub) cov += 0.25;
        }
      }
      const i = (y * C + x) * 4;
      if (bg) {
        img[i] = bg[0] + (fg[0] - bg[0]) * cov;
        img[i + 1] = bg[1] + (fg[1] - bg[1]) * cov;
        img[i + 2] = bg[2] + (fg[2] - bg[2]) * cov;
        img[i + 3] = 255;
      } else {
        img[i] = fg[0];
        img[i + 1] = fg[1];
        img[i + 2] = fg[2];
        img[i + 3] = cov * 255;
      }
    }
  }
  return img;
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePNG(img, C) {
  const raw = Buffer.alloc(C * (C * 4 + 1));
  for (let y = 0; y < C; y++) {
    raw[y * (C * 4 + 1)] = 0;
    for (let x = 0; x < C * 4; x++) raw[y * (C * 4 + 1) + 1 + x] = Math.round(img[y * C * 4 + x]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(C, 0);
  ihdr.writeUInt32BE(C, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function encodeICO(entries) {
  const head = Buffer.alloc(6);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  let offset = 6 + entries.length * 16;
  const dir = [];
  const body = [];
  for (const e of entries) {
    const rec = Buffer.alloc(16);
    rec[0] = e.size >= 256 ? 0 : e.size;
    rec[1] = e.size >= 256 ? 0 : e.size;
    rec.writeUInt16LE(1, 4);
    rec.writeUInt16LE(32, 6);
    rec.writeUInt32LE(e.png.length, 8);
    rec.writeUInt32LE(offset, 12);
    offset += e.png.length;
    dir.push(rec);
    body.push(e.png);
  }
  return Buffer.concat([head, ...dir, ...body]);
}

const outDir = path.join(__dirname, '..', 'assets', 'icons');
fs.mkdirSync(outDir, { recursive: true });
const assets = path.join(__dirname, '..', 'assets');

for (const variant of ['light', 'trans', 'mono']) {
  for (const s of SIZES) {
    fs.writeFileSync(
      path.join(outDir, `${variant}-${s}.png`),
      encodePNG(render(s, variant, { simplified: s === 16 }), s)
    );
  }
}
fs.writeFileSync(
  path.join(outDir, 'light-maskable-512.png'),
  encodePNG(render(512, 'light', { scale: 0.8 }), 512)
);
const fav = encodePNG(render(32, 'mono'), 32);
fs.writeFileSync(path.join(assets, 'favicon-mono.png'), fav);
fs.writeFileSync(
  path.join(assets, 'favicon.ico'),
  encodeICO([
    { size: 16, png: encodePNG(render(16, 'mono', { simplified: true }), 16) },
    { size: 32, png: fav },
  ])
);
// Windows 窗口/任务栏/快捷方式：透明底赭橙风车，无黑底
fs.writeFileSync(
  path.join(assets, 'icon.ico'),
  encodeICO(SIZES.filter((s) => s <= 256).map((s) => ({ size: s, png: encodePNG(render(s, 'trans', { simplified: s === 16 }), s) })))
);
fs.copyFileSync(path.join(outDir, 'light-256.png'), path.join(assets, 'icon.png'));

// 验收预览：16/32px × [纸白底 / 透明底置纸白 / 透明底置墨黑(模拟暗任务栏) / 灰度]
function gray(img, C) {
  const g = new Float64Array(img.length);
  for (let i = 0; i < C * C; i++) {
    const l = 0.2126 * img[i * 4] + 0.7152 * img[i * 4 + 1] + 0.0722 * img[i * 4 + 2];
    g[i * 4] = g[i * 4 + 1] = g[i * 4 + 2] = l;
    g[i * 4 + 3] = img[i * 4 + 3];
  }
  return g;
}
function over(img, C, bgc) {
  const o = new Float64Array(img.length);
  for (let i = 0; i < C * C; i++) {
    const a = img[i * 4 + 3] / 255;
    o[i * 4] = img[i * 4] * a + bgc[0] * (1 - a);
    o[i * 4 + 1] = img[i * 4 + 1] * a + bgc[1] * (1 - a);
    o[i * 4 + 2] = img[i * 4 + 2] * a + bgc[2] * (1 - a);
    o[i * 4 + 3] = 255;
  }
  return o;
}
const CELL = 160;
const cols = ['light', 'trans-paper', 'trans-ink', 'gray'];
const rows = [16, 32];
const W = CELL * cols.length, H = CELL * rows.length;
const sheet = new Float64Array(W * H * 4).fill(255);
rows.forEach((src, ry) => {
  cols.forEach((name, cx) => {
    let img;
    if (name === 'light') img = render(src, 'light', { simplified: src === 16 });
    else if (name === 'trans-paper') img = over(render(src, 'trans', { simplified: src === 16 }), src, PAPER);
    else if (name === 'trans-ink') img = over(render(src, 'trans', { simplified: src === 16 }), src, INK);
    else img = gray(render(src, 'trans', { simplified: src === 16 }), src);
    const scale = CELL / src;
    for (let y = 0; y < CELL; y++) {
      for (let x = 0; x < CELL; x++) {
        const sx = Math.min(src - 1, Math.floor(x / scale));
        const sy = Math.min(src - 1, Math.floor(y / scale));
        const si = (sy * src + sx) * 4;
        const di = ((ry * CELL + y) * W + cx * CELL + x) * 4;
        for (let c = 0; c < 4; c++) sheet[di + c] = img[si + c];
      }
    }
  });
});
function sheetPng(img, W, H) {
  const raw = Buffer.alloc(H * (W * 4 + 1));
  for (let y = 0; y < H; y++) {
    raw[y * (W * 4 + 1)] = 0;
    for (let x = 0; x < W * 4; x++) raw[y * (W * 4 + 1) + 1 + x] = Math.round(img[y * W * 4 + x]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
fs.writeFileSync(path.join(outDir, 'preview.png'), sheetPng(sheet, W, H));
console.log('WINDMILL ICONS (no black bg) WRITTEN');
