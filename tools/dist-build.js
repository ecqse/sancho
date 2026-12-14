// tools/dist-build.js — 在受限执行环境里安全地跑打包（`npm run dist:bg`）
//
// 为什么需要（前身 _dist-spawn.js，2026-11-21 固化）：agent 的 run_command 60s 超时会杀**整棵
// 进程树**，而 electron-builder 要跑几分钟 —— 被切在写 app.asar 中间会把 dist/ 从「过期」变成
// 「损坏」。解法不是「不打」，是 detached + 轮询产物。**完成判据看产物侧**：`node tools/dist-check.js`
// exit 0（asar 与工作区逐字节一致）才算打完；日志可能静默变空，只作参考。
//
// 三个实测坑（都在 2026-11-21 踩过）：
//   ① Node 24 对 .cmd/.bat 不带 shell 一律 EINVAL（CVE-2024-27980 后的收紧）→ 不能 spawn npm.cmd；
//      带 shell 又会把 cmd 壳拉回进程树。直接用 node 跑 electron-builder 的 JS 入口，等价 npm run dist。
//   ② GitHub 直连超时是常态 → 先跑 `node tools/dist-precache.js` 预置 Electron zip（binaries 镜像
//      变量管不到 Electron 本体，详见该文件头）；builder-binaries 走 npmmirror。
//      ⚠ 2026-11-21 第二轮实测：electron-builder 26.15.3 的 ElectronFramework.unpack 走
//      downloadElectronArtifactZip → @electron/get **ReadOnly**，缓存没命中时**不回退下载**，
//      而是去 GitHub 拉 SHASUMS256.txt 校验 → 600s 超时（日志停在 downloaded label=electron
//      progress=100% 那一行，其实是 SHASUMS 小文件的进度条，不是 zip）。precache 预置的 zip
//      若没被 ReadOnly 命中（键/校验路径差异），照样卡死。**治本**：ELECTRON_DIST 指向本机
//      已校验的 zip 所在目录 → builder 走 electronDist 分支，完全绕开 @electron/get 的网络路径
//      （ElectronFramework.unpack 开头就 return selectElectron(electronDist)）。
//      zip 的合法性由 dist-precache 的官方 SHASUMS 校验背书；这里只找文件、不校验内容。
//      electronDist 不是环境变量，是 builder 配置项 —— 用 CLI 的 --config.electronDist=<dir>
//      传（builder.js 的 dot-notation 合并进 package.json 的 build 字段）。
//   ③ detached 子进程日志落 test/_dist_out.txt / _dist_err.txt（`_*` 不入库），pid 落 _dist_pid.txt。
//
// 本工具只负责「起进程 + 留痕」，不等待、不判成败 —— 判成败的是 dist-check（产物侧唯一判官）。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const root = path.join(__dirname, '..');
const cli = path.join(root, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
if (!fs.existsSync(cli)) {
  console.error('electron-builder 未安装（npm install 先）');
  process.exit(2);
}
const out = fs.openSync(path.join(root, 'test', '_dist_out.txt'), 'w');
const err = fs.openSync(path.join(root, 'test', '_dist_err.txt'), 'w');
// Electron 本体：优先用本机已校验的 zip（electronDist 分支，零网络）。找不到就退回原路
// （@electron/get + ELECTRON_MIRROR），并明说可能卡 —— 不静默。
const precache = require('./dist-precache.js');
const version = require('electron/package.json').version;
const fileName = precache.artifactFileName(version);
const zipCandidates = [
  precache.findLocalZip(path.join(os.homedir(), 'AppData', 'Local', 'electron', 'Cache'), fileName),
  precache.findLocalZip(path.join(os.homedir(), 'AppData', 'Local', 'electron-builder', 'Cache', 'downloads'), fileName),
].filter(Boolean);
const env = Object.assign({}, process.env, {
  ELECTRON_BUILDER_BINARIES_MIRROR: 'https://npmmirror.com/mirrors/electron-builder-binaries/',
  ELECTRON_MIRROR: 'https://npmmirror.com/mirrors/electron/',
});
// 目标可传参（2026-12 安装包批次）：`node tools/dist-build.js [portable|nsis|...]`，缺省 portable。
// 判官 dist-check 只认 win-unpacked/app.asar —— 两个目标共用同一份 unpacked，判据不变。
const targets = process.argv.slice(2).filter((a) => /^[a-z0-9-]+$/i.test(a));
const args = [cli, '--win', ...(targets.length ? targets : ['portable'])];
if (zipCandidates.length) {
  const distDir = path.dirname(zipCandidates[0]);
  args.push('--config.electronDist=' + distDir);
  console.log('electronDist = ' + distDir + '（本机 zip，绕开 @electron/get 网络路径）');
} else {
  console.log('本机没有 ' + fileName + ' —— 先跑 node tools/dist-precache.js；否则走镜像下载（可能慢）');
}
const child = spawn(process.execPath, args, {
  cwd: root, detached: true, stdio: ['ignore', out, err], shell: false, windowsHide: true, env,
});
child.unref();
fs.writeFileSync(path.join(root, 'test', '_dist_pid.txt'), String(child.pid));
console.log('dist spawned pid=' + child.pid);
console.log('完成判据（别看日志）：node tools/dist-check.js  → DIST-OK 才算打完');
