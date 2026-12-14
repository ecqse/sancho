// tools/dist-precache.js — 打包前预置 Electron zip 进 electron-builder 的下载缓存（`node tools/dist-precache.js`）
//
// 为什么需要（2026-11-21 实测，前身是 _dist-precache.js，现固化成正式工具）：
// `npm run dist` 在 packaging 阶段 ETIMEDOUT（GitHub Releases 直连超时是常态）。三个容易走弯的事实：
//   ① `ELECTRON_BUILDER_BINARIES_MIRROR` **只管 builder-binaries**（nsis/7zip/winCodeSign），
//      **管不到 Electron 本体** —— 带上它照样超时。
//   ② 本机 %LOCALAPPDATA%\electron\Cache 里往往已有这份 zip（npm install electron 时从镜像拉的），
//      但 @electron/get 的缓存键 = sha256(下载 URL 去掉文件名)，builder 走 GitHub URL 算出的键
//      ≠ 镜像键 → **有文件也命中不了**。
//   ③ 管 Electron 本体的变量是 `ELECTRON_MIRROR`（@electron/get artifact-utils 的 mirrorVar），
//      本工具没命中缓存时的退路就是它。
//
// 做法：按 builder 实际会用的 URL（ElectronFramework.unpack → mirrorOptions 全空 →
// BASE_URL + 'v' + version）算出键位，把本机已有 zip 复制过去；再用 @electron/get 自己的
// downloadArtifact 走一遍 ReadOnly 验证（含官方 SHASUMS256.txt 校验，那个文件 <1MB，镜像可达）。
// **不改 node_modules、不改 package.json、不碰 dist；对缓存只增不删。**
//
// 退出码：0 = 预置且官方校验通过；2 = 本机缓存没有这份 zip（走 ELECTRON_MIRROR 下载那条路）；
//         1 = 校验失败（zip 损坏/被篡改，别拿去打包）。
// 纯函数（cacheKeyOf / findLocalZip）挂 exports 供单测钉住 —— 键算法必须与 @electron/get 的
// Cache.getCacheDirectory 逐字符一致，它一变（升级依赖）test-dist-precache-tool.js 会红。
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// 与 @electron/get Cache.getCacheDirectory 同一套算法：去 hash/search、pathname 取目录、sha256。
// 注意 pathname 用 path.posix.dirname（URL 的 path 永远是 posix 风格，Windows 上也不能用 win32）。
function cacheKeyOf(downloadUrl) {
  const parsed = new URL(downloadUrl);
  parsed.hash = '';
  parsed.search = '';
  parsed.pathname = path.posix.dirname(parsed.pathname);
  return crypto.createHash('sha256').update(parsed.toString()).digest('hex');
}

function artifactFileName(version) {
  return `electron-v${version}-win32-x64.zip`;
}

function builderUrl(version) {
  return `https://github.com/electron/electron/releases/download/v${version}/${artifactFileName(version)}`;
}

// 在 @electron/get 的本机缓存（一层 hash 目录）里找同名 zip；没有返回 null。
function findLocalZip(srcRoot, fileName) {
  if (!fs.existsSync(srcRoot)) return null;
  for (const d of fs.readdirSync(srcRoot)) {
    const p = path.join(srcRoot, d, fileName);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

async function main() {
  const version = require('electron/package.json').version; // 与实装一致，不写死
  const fileName = artifactFileName(version);
  const key = cacheKeyOf(builderUrl(version));
  const cacheRoot = path.join(os.homedir(), 'AppData', 'Local', 'electron-builder', 'Cache', 'downloads');
  const dest = path.join(cacheRoot, key, fileName);
  const srcRoot = path.join(os.homedir(), 'AppData', 'Local', 'electron', 'Cache');
  const src = findLocalZip(srcRoot, fileName);
  if (!src) {
    console.error('本机缓存里没有 ' + fileName + '，此路不通。退路：');
    console.error('  set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/  然后再 npm run dist');
    process.exit(2);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (!fs.existsSync(dest)) {
    fs.copyFileSync(src, dest);
    console.log('copied: ' + src + ' -> ' + dest);
  } else {
    console.log('already there: ' + dest);
  }
  // builder 同款配置走 ReadOnly：命中缓存 + 官方 SHASUMS 校验（checksums 不传 → 拉真 SHASUMS256.txt）。
  // mirrorOptions 只影响 SHASUMS 小文件的取处；zip 本体命中缓存后不联网取大文件。
  const get = await import('@electron/get');
  const p = await get.downloadArtifact({
    version, platform: 'win32', arch: 'x64', artifactName: 'electron',
    cacheRoot, cacheMode: get.ElectronDownloadCacheMode.ReadOnly,
    mirrorOptions: { mirror: 'https://npmmirror.com/mirrors/electron/' },
  });
  console.log('VALIDATED (official SHASUMS256.txt): ' + p);
}

module.exports = { cacheKeyOf, artifactFileName, builderUrl, findLocalZip };

if (require.main === module) {
  main().catch((e) => { console.error('validate failed: ' + e.message); process.exit(1); });
}
