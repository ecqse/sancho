// test/test-dist-precache-tool.js — tools/dist-precache.js 的冒烟（纯 node，不联网、不碰真缓存）
//
// 这个工具的全部价值押在一个事实上：**键算法与 @electron/get 的 Cache.getCacheDirectory 逐字符一致**。
// 它一变（升级 @electron/get / builder 改 URL 形状），预置就命中不了，打包又去 GitHub 超时 ——
// 而且症状与「没预置过」一模一样，最难查。所以这里不抄一份算法当期望值（抄的那份也会跟着错），
// 而是**拿依赖本体当判官**：动态 import @electron/get 的 Cache，两边对同一批 URL 算键必须相等。
//
// 三组断言：
//   ① 键算法一致性：真依赖 vs 我们的 cacheKeyOf，多个 URL 形状（含 query/hash/嵌套路径/大小写 host）。
//   ② URL/文件名形状：builderUrl 与 ElectronFramework.unpack 的拼法一致（BASE_URL + 'v'+version + 文件名）。
//   ③ findLocalZip：夹具目录里找得到/找不到/根目录不存在 → null（不许抛）。
//   ④ 端到端（离线）：用真 Cache.getCachePath 算出目的路径，预置夹具 zip，确认 getPathForFileInCache 命中。
const fs = require('fs');
const path = require('path');
const os = require('os');
const { cacheKeyOf, artifactFileName, builderUrl, findLocalZip } = require('../tools/dist-precache.js');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ok ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? '  → ' + detail : '')); }
}

(async () => {
  // Cache 类没有从 index 导出，且包的 exports 白名单挡子路径 import（ERR_PACKAGE_PATH_NOT_EXPORTED）。
  // 从已解析的 index 位置拼出 dist/Cache.js 的文件 URL 再 import —— 判官仍是依赖本体，不是抄本。
  // 升级依赖时文件挪了这里会抛 → 红得响亮，正是要的效果。
  const { pathToFileURL } = require('url');
  const cacheJs = path.join(path.dirname(require.resolve('@electron/get')), 'Cache.js');
  const { Cache } = await import(pathToFileURL(cacheJs).href);

  // ① 键算法一致性：拿依赖本体当判官
  const urls = [
    builderUrl('44.3.0'),
    'https://github.com/electron/electron/releases/download/v31.7.7/electron-v31.7.7-win32-x64.zip',
    'https://npmmirror.com/mirrors/electron/44.3.0/electron-v44.3.0-win32-x64.zip',
    'https://example.com/a/b/c.zip?token=x#frag', // query/hash 必须被剥掉
    'https://example.com/deep/nested/dir/file.zip',
    'https://EXAMPLE.com/Case/Path/file.zip', // host 小写化、path 保留大小写（URL 规范化语义）
  ];
  for (const u of urls) {
    check('键一致 ' + u.slice(0, 70), cacheKeyOf(u) === Cache.getCacheDirectory(u),
      cacheKeyOf(u) + ' vs ' + Cache.getCacheDirectory(u));
  }
  // 反向：不同目录的 URL 键必须不同（别退化成常数）
  check('不同 URL 键不同', cacheKeyOf(urls[0]) !== cacheKeyOf(urls[2]));
  // query/hash 不影响键（同目录同键）
  check('query/hash 不进键', cacheKeyOf(urls[3]) === cacheKeyOf('https://example.com/a/b/c.zip'));

  // ② URL/文件名形状（ElectronFramework.unpack: `electron-v${version}-${platformName}-${arch}.zip`）
  const v = require('electron/package.json').version;
  check('文件名形状', artifactFileName(v) === `electron-v${v}-win32-x64.zip`);
  check('builder URL 形状', builderUrl(v) === `https://github.com/electron/electron/releases/download/v${v}/${artifactFileName(v)}`);

  // ③ findLocalZip：夹具目录（临时目录，不碰真缓存）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-precache-test-'));
  try {
    const fname = artifactFileName(v);
    const keyDir = path.join(tmp, 'somehash');
    fs.mkdirSync(keyDir);
    const zipPath = path.join(keyDir, fname);
    fs.writeFileSync(zipPath, 'fake-zip-bytes');
    check('找得到（一层 hash 目录下）', findLocalZip(tmp, fname) === zipPath);
    check('找不到 → null', findLocalZip(tmp, 'electron-v0.0.0-win32-x64.zip') === null);
    check('根目录不存在 → null（不抛）', findLocalZip(path.join(tmp, 'no-such-dir'), fname) === null);

    // ④ 端到端（离线）：按真依赖的 getCachePath 预置，getPathForFileInCache 必须命中
    const cacheRoot = path.join(tmp, 'builder-cache');
    const url = builderUrl(v);
    const dest = new Cache(cacheRoot).getCachePath(url, fname);
    // 我们的键算法给出的路径必须与真依赖完全一致（①的路径级复验）
    check('目的路径一致', dest === path.resolve(cacheRoot, cacheKeyOf(url), fname));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(zipPath, dest);
    check('预置后命中', new Cache(cacheRoot).getPathForFileInCache(url, fname) === dest);
    // 镜像 URL 的键命中不了 builder 键位 —— 这正是当初「有文件也超时」的根因，钉住它别再被误读
    const mirrorUrl = `https://npmmirror.com/mirrors/electron/${v}/${fname}`;
    check('镜像键 ≠ builder 键（根因复现）', new Cache(cacheRoot).getPathForFileInCache(mirrorUrl, fname) === null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nDIST-PRECACHE TESTS ${fail ? 'FAIL' : 'PASS'} pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试自身抛错：' + (e && e.stack || e)); process.exit(1); });
