// tools/fps-probe.js — 量具：这个桌面现在能不能产帧（跑 e2e 之前花 2 秒问一句，别拿五分钟赌）
//
// 为什么需要它（CODEMAP 陷阱 75 + HANDOFF「e2e 的窗口必须真的在渲染」那几条）：主 e2e 有三类断言靠 rAF 绘制
// （吐字节拍、光标、跟随滚动）。窗口被完全盖住 / 桌面不合成（锁屏、显示器休眠、远程会话最小化）时，Chromium
// 会停掉 rAF、把手气定时器压到 ~1s —— 那几条会红成「未完成 · 仍在接收」，报告里写成
// `env-throttled: rAF 只有 1 fps`。**这类红与产品缺陷在报告里长得几乎一样**，只有先知道「桌面本身能不能产帧」
// 才分得开。而跑一次 e2e 要 ~47s（红的时候 100s+），还会先把旧产物删掉、把 profile 重建 ⇒
// 这个判断应该在**跑之前**做，不是跑完之后去复盘。
//
// 跑法（两种都行）：
//   node tools/fps-probe.js          # 纯 node 下 require('electron') 返回的是**可执行文件路径字符串**、不是模块
//                                    # ⇒ 下面那段 shim 自己换乘到 electron 再跑一遍，并把退出码原样转出来
//   npx electron tools/fps-probe.js  # 直接让 electron 跑（等价，少一层换乘）
//
// 它做什么：开一个前台小窗（480x260、置顶、关后台节流 —— 与 main.js 在 MINICHAT_E2E 下的处置一致），
// 等 700ms 让窗口真的上屏，按 rAF 计帧 1.5s，再量一段 800ms 静默（节流最典型的症状就是静默期 0 帧）。
// 打印一行 JSON + 一行判词，然后退出。
//
// 退出码：0 = 在产帧（≥50fps，`--min N` 可改）⇒ 现在跑 e2e 有意义；
//         1 = 被节流 / 不产帧（或换乘失败）⇒ 现在跑大概率复现那条环境红，别跑（等桌面真的在前台）；
//         2 = 参数不认。
// 只读契约：不开产品实例、不碰 store.json、不写任何文件。**刻意不进 `npm test`** —— 它量的是环境、不是代码，
// 放进套件等于给套件装一条「桌面没在前台就红」的假红（同陷阱 75 的取向：判据的前提条件不该被当成被测对象）。
'use strict';
const path = require('path');
const electronMod = require('electron');

// 换乘：纯 node 下拿到的是一段路径字符串（electron 的约定），此时把本文件交给那个可执行文件再跑一遍。
// ⚠ 两个坑：① 宿主可能残留 ELECTRON_RUN_AS_NODE=1 —— 那会让 electron 退化成纯 node，于是它那边拿到的又是
// 字符串、无限换乘（test/tools 里踩过同一个坑）；② 所以下面先清掉它，并带一个一次性标记，真换乘不动了就
// 明确报错退出，而不是转圈。
if (typeof electronMod === 'string') {
  if (process.env.MINICHAT_FPS_PROBE_REEXEC === '1') {
    console.error('FPS-PROBE-ERROR: 换乘之后仍然拿到路径字符串 —— electron 退化成纯 node 了（ELECTRON_RUN_AS_NODE？）');
    process.exit(1);
  }
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  env.MINICHAT_FPS_PROBE_REEXEC = '1';
  const r = require('child_process').spawnSync(electronMod, [path.join(__dirname, path.basename(__filename))].concat(process.argv.slice(2)),
    { stdio: 'inherit', env: env });
  process.exit(r.status === null ? 1 : r.status);
}

const { app, BrowserWindow } = electronMod;

let MIN = 50;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--min' && argv[i + 1]) MIN = Math.max(1, parseInt(argv[++i], 10) || 50);
  else if (a === '--help' || a === '-h') {
    console.log('用法：node tools/fps-probe.js [--min N]    # 默认门槛 50fps');
    console.log('  exit 0 = 桌面在产帧（现在跑 e2e 有意义）；exit 1 = 被节流/不产帧（先别跑）；exit 2 = 参数不认');
    process.exit(0);
  } else {
    console.error('不认的参数：' + a + '（只认 --min N 与 --help）');
    process.exit(2);
  }
}

app.commandLine.appendSwitch('disable-renderer-backgrounding');

// in-page 测量。⚠ rAF 完全停掉时 requestAnimationFrame 的回调**一次都不来** ⇒ 没有那个 setTimeout 兜底，
// 这个 Promise 永不 resolve、进程会一直挂着（要 Ctrl+C）—— 而那恰好是最需要它给出结论的一种情况。
function measure(wc, ms) {
  return wc.executeJavaScript(`new Promise(function (resolve) {
    var n = 0, t0 = performance.now(), done = false;
    function finish(rafStopped) {
      if (done) return; done = true;
      var dt = performance.now() - t0;
      resolve({ frames: n, ms: Math.round(dt), fps: Math.round(n / (dt / 1000)),
                rafStopped: !!rafStopped, hidden: document.hidden,
                vis: document.visibilityState, focus: document.hasFocus() });
    }
    function f() { n++; if (performance.now() - t0 < ${ms}) requestAnimationFrame(f); else finish(false); }
    requestAnimationFrame(f);
    setTimeout(function () { finish(true); }, ${ms} + 400);
  })`);
}

app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 480, height: 260, show: true, backgroundColor: '#222222' });
  w.setAlwaysOnTop(true);
  w.webContents.setBackgroundThrottling(false);
  try {
    await w.loadURL('data:text/html,<body style="background:%23222;color:%23eee;font:16px sans-serif">fps probe</body>');
    w.show();
    w.focus();
    await new Promise((r) => setTimeout(r, 700)); // 等窗口真上屏：否则量到的是「还没合成」而不是「被节流」
    const a = await measure(w.webContents, 1500);
    const b = await measure(w.webContents, 800);
    const dead = a.frames === 0 || a.rafStopped;         // rAF 一次都没来 = 窗口压根没被合成
    const painting = !dead && a.fps >= MIN;
    console.log('FPS-PROBE ' + JSON.stringify({ probe: a, quiet: { frames: b.frames, ms: b.ms }, min: MIN, painting: painting }));
    // 判词分两句是因为「没过线」有**两种**成因，混在一句里会读成同一件事（而这工具的全部价值就是把它们分开）：
    // 默认门槛 50 下的不达标 = 陷阱 75 那条环境红；而 `--min 1000` 这种自己抬高的门槛只是没过你设的线。
    console.log(painting
      ? 'FPS-PROBE-VERDICT: 桌面在产帧（' + a.fps + 'fps ≥ 门槛 ' + MIN + '，静默期 ' + b.frames + ' 帧）→ 现在跑 e2e 有意义'
      : 'FPS-PROBE-VERDICT: 不达标 —— '
        + (dead ? '1.5s 内 rAF 一次都没触发（窗口没被合成）' : '只有 ' + a.fps + 'fps')
        + '，静默期 ' + b.frames + ' 帧'
        + (MIN > 50
          ? '（⚠ 门槛被你抬到 ' + MIN + '：这条只是「没过你设的线」，不是环境红）'
          : ' ⇒ 现在跑 e2e 大概率复现陷阱 75 那条 env-throttled 环境红，先别跑'));
    w.destroy();
    app.exit(painting ? 0 : 1);
  } catch (e) {
    console.error('FPS-PROBE-ERROR: ' + (e && e.message ? e.message : e));
    app.exit(1);
  }
});
