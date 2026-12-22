// main.js — 应用入口与窗口生命周期
// 启动计时原点（2026-12-01，startup-probe 量具）：模块第一行就取，量「进程脚本起点 → 各里程碑」。
// 不含 electron 二进制自身的冷启动（那截在壳的墙钟里），两份数字各说各的，别混。
const BOOT_T0 = Date.now();

/* 断管免疫（2026-12 用户截图实锤「A JavaScript error occurred in the main process:
   Error: EPIPE: broken pipe, write … at console.error … at replyWithError」）：
   启动方的 stdout/stderr 管道先关（脚本拉起后父进程退出 / 终端被关 / 探针壳收工）时，
   主进程任何 console.*（含 Electron 内部 replyWithError 那条）写出去就抛 EPIPE；
   流上没有 error 监听 ⇒ 升级成 uncaughtException ⇒ 系统错误框砸用户脸上。
   日志写不出去不该炸应用：给两条流挂 error 监听 —— EPIPE/ERR_STREAM_DESTROYED
   静默吞（管道没了，喊也没人听），其它错误留痕 stream-log（不静默丢真问题）。
   位置纪律：必须是本文件**第一段可执行代码**（第一处 console.error 在下方自检里，
   挂晚了那条先炸；test-epipe-guard 静态钉住这个顺序）。 */
for (const stream of [process.stdout, process.stderr]) {
  try {
    stream.on('error', (err) => {
      const code = err && err.code;
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') return;
      try { require('./stream-log').log('STDOUT_ERR', String(code || err)); } catch {}
    });
  } catch {}
}

// 宿主环境可能残留 ELECTRON_RUN_AS_NODE=1（会让 electron 以纯 Node 模式运行、app 为 undefined），启动即自检
if (!process.versions.electron) {
  console.error('Sancho 必须以 Electron 启动：请在项目目录运行 npm start（若终端设置了 ELECTRON_RUN_AS_NODE，请先清除）');
  process.exit(1);
}

const { app, BrowserWindow, protocol, shell, nativeTheme, dialog } = require('electron');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');

// 整屏白·可自愈（2026-12 用户报障「有时全部白，点一下或过一会儿自己好」）：
// Chromium 在 Windows 上的原生窗口遮挡计算（CalculateNativeWinOcclusion）会把明明在眼前的窗口
// 误判成「被完全盖住」——透明浮层/输入法候选窗/远程桌面/多显示器切换都可能触发。误判后合成器
// 停止产帧，画面冻结在白帧上（DOM 内容其实都在）；点击唤回焦点或遮挡态重算后恢复 ⇒「自己好了」。
// 探针痕迹：blank2 报告里 winFactsInfo 的 visNow=false（窗口被判不可见）。
// 这里在 app ready 之前禁用该特性：代价只是窗口真被盖住时多耗一点电，换来永不误判停帧。
// 「底部大片白区」大概率同源：停帧时画面冻结在当时的滚动位置，整屏白与下半截白是同一根因的两种表现。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');

// e2e 报告在 console.log 之外再以 UTF-8 写一份 JSON：
// 控制台输出经 Out-String + check-e2e 的 latin1 读法会把中文值读成乱码，乱码里的引号会吞掉相邻键值对
// → 检查器少算键（实测漏掉了紧跟在中文值后面的几个 true/false）。JSON 文件按 UTF-8 读写，无此问题。
// e2e 报告路径：默认 test/_e2e_report.json；e2e-blobs 用 MINICHAT_E2E_REPORT 指到自己的文件，
// 免得覆盖主 e2e 的报告（两份都要留证，check-e2e 分别校验）
function e2eReportPath() {
  return process.env.MINICHAT_E2E_REPORT || path.join(__dirname, '..', '..', 'test', '_e2e_report.json');
}

function writeE2eJson(file, obj) {
  try {
    fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
  } catch (e) {
    console.log('E2E-REPORT-JSON-WRITE-FAIL', e.message);
  }
}

// e2e 超时诊断（裁R2）：mock 端口是否仍被占用（连得上=有进程在听）
function portBusy(port, timeout = 400) {
  return new Promise((resolve) => {
    const net = require('net');
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(timeout, () => done(false));
  });
}

// e2e 超时诊断（裁R2）：当前 electron 进程数（Windows tasklist；查不到返回 -1）
function electronProcCount() {
  try {
    const { execSync } = require('child_process');
    const out = execSync('tasklist /fi "imagename eq electron.exe" /fo csv /nh', { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return (out.match(/electron\.exe/gi) || []).length;
  } catch { return -1; }
}

// 打包版与开发期必须共用同一个库：Electron 的 userData 默认取 app.getName()，
// 而打包配置里 productName=Sancho → 打包版会落到 %APPDATA%\Sancho（大写 S，另一个目录），
// 于是同一个人的同一份 store.json / blobs 被拆成两个库。
// 这里在**没人显式指定 --user-data-dir 时一律钉住 %APPDATA%\sancho**（开发期也钉，不分 isPackaged）。
//   · e2e（--user-data-dir=test\userdata-e2e）必须保留那个 profile，绝不能被这里覆盖回真实库。
// 历史注记：曾有过 mini-chat → sancho 的一次性搬迁（userdata-migrate），公开前已完成使命删除 ——
// 不存在需要搬迁的老用户。教训留在 test-userdata-pin.js：绝不复制迁移（两个活库），钉死不分叉。
if (!process.argv.some((a) => a.startsWith('--user-data-dir'))) {
  app.setPath('userData', path.join(app.getPath('appData'), 'sancho'));
}

const { Readable } = require('stream');
const store = require('./store');
const ipc = require('./ipc');
// 惰性取 chat-service：它可能被热更过（ipc.js 空闲时换实例），退出时要把 abortAll 打到当前实例上
const fresh = require('./fresh');
const streamLog = require('./stream-log');
const chat = () => fresh.loadHot('./chat-service', (m) => typeof m.isIdle !== 'function' || m.isIdle());
// 生成通道（2026-12 批次 A）：同一条热更纪律 —— 有在途请求时不换实例
const gen = () => fresh.loadHot('./gen-service', (m) => typeof m.inFlight !== 'function' || m.inFlight() === 0);
const blobs = require('./blobs');
const localdata = require('./localdata'); // 本地数据的根目录（调试目录/总览/清理）与保留期（隐私批次 2/3）
const egress = require('./egress'); // 出网台账（批次 31）：一次真发出去的请求一行，与调试模式解耦
const permissions = require('./permissions'); // 权限清单（清单第 11 条）：外链闸门也走同一份判定
const retention = require('./retention'); // 保存期限（清单第 5 条）：档位/分界线 + 上次清理结果（ipc 读它下发）

// 热加载只在开发期开：打包版（app.isPackaged）走普通 require —— 那是开发期便利，不该变成生产依赖
// （每次工具调用/开流都会 statSync；「代码可以在运行中变」也不该是打包版的运行前提）。
// 手工覆盖：MINICHAT_HOT_RELOAD=1 强制开 / =0 强制关（两个方向都留口子，便于 e2e 与打包版自查）。
const HOT_ENV = process.env.MINICHAT_HOT_RELOAD;
fresh.setEnabled(HOT_ENV ? HOT_ENV === '1' : !(app && app.isPackaged)); // app 缺失（非 electron）按开发期处理

// sancho-blob:// —— 图片外置（v3）后渲染层的取图协议。
// registerSchemesAsPrivileged 必须在 app ready 之前调用（Electron 硬性要求），故放在模块顶层。
// standard=true：让 sancho-blob://<hash>.<ext> 按标准 URL 解析（host 即文件名）；
// secure=true：视作安全源（不这样会被当成不安全源拦下）；stream 配合 protocol.handle 流式返回。
protocol.registerSchemesAsPrivileged([
  { scheme: 'sancho-blob', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// ELECTRON_RUN_AS_NODE=1 时 electron 退化为纯 Node，require('electron') 拿不到 app
if (!app) {
  console.error('Sancho 未能以 Electron 模式启动：若当前终端设置了 ELECTRON_RUN_AS_NODE，请先执行 Remove-Item Env:ELECTRON_RUN_AS_NODE 再运行 npm start');
  process.exit(1);
}

// 单实例：重复双击快捷方式时聚焦已有窗口，而不是开第二个
// e2e 需与主实例并行跑（独立 userData），用 MINICHAT_E2E 环境变量旁路锁
if (!process.env.MINICHAT_E2E && !app.requestSingleInstanceLock()) {
  app.quit();
}

let win = null;
/* 防误关（2026-12-01 v2，用户原话「弹出个窗口让我确认是否关」）：点 × 弹**系统确认框**，
   确认才退出，取消/关掉对话框 = 什么都不发生（窗口保持原样，不再最小化）。设置 closeGuard（默认开）可关。
   v1 的「先最小化、5 秒内再点 ×」被用户否了（「好傻」）——误触时窗口突然消失本身就是惊吓，
   确认框把决定权还给用户。纪律不变：① e2e / headless 一律旁路（探针靠关窗收口，拦了它 = 每跑挂死）；
   ② app.quit()/系统注销走 before-quit 置 quitting=true 放行 —— 只拦「用户点 ×」这一种 close；
   ③ 判定函数独立成 pure（closeGuardDecision），单测钉住全部分支，不靠人肉点 × 验证；
   ④ 对话框开着时再点 × 只把已有对话框带到前面（closeAskOpen 闸），不叠第二个。 */
let quitting = false; // before-quit 置位：此后的 close 是退出流程的一部分，不拦
let closeAskOpen = false; // 确认框开着：重复的 close 不再弹第二个
// 纯判定（可单测）：返回 'ask'（拦下并弹确认框）| 'quit'（放行去关窗）
function closeGuardDecision(o) {
  // o: { guardOn, quitting, isE2E, destroyed }
  if (!o || o.destroyed || o.quitting || o.isE2E || o.guardOn === false) return 'quit';
  return 'ask';
}

// sancho-blob:// → blobs.resolveUrl（URI 解码 → 引用白名单 → 用 hash 拼桶目录，绝不 join 任何用户输入段）
// → 流式读盘。URL 不合规 / 文件不存在一律 4xx：渲染层 <img onerror> 落灰占位，不白屏、不重试。
function registerBlobProtocol() {
  protocol.handle('sancho-blob', async (req) => {
    let p = null;
    try { p = blobs.resolveUrl(req.url); } catch { p = null; }
    if (!p || !fs.existsSync(p)) return new Response('', { status: 404 });
    try {
      const ext = p.slice(p.lastIndexOf('.') + 1).toLowerCase();
      const body = Readable.toWeb(fs.createReadStream(p));
      return new Response(body, {
        status: 200,
        // no-store（隐私批次 8）：不加响应头时 Chromium 可能把图片写进自己的 http 磁盘缓存 ——
        // 那就是总览之外的又一份图像副本（总览只数 userData 下那几格，数不到它，用户会以为已清干净）。
        // 图片本来就是本地文件，每次从盘上流式读一遍即可，「缓存」在这一格没有收益。
        headers: { 'content-type': blobs.mimeForExt(ext) || 'application/octet-stream', 'cache-control': 'no-store' },
      });
    } catch {
      return new Response('', { status: 500 });
    }
  });
}

/* ---------------- 外链与导航闸门（隐私批次 1） ----------------
   渲染层显示的是模型的 Markdown，里面的 <a href="https://…"> 是可点的；而 Electron 的默认行为是
   **在同一窗口导航过去**，且 preload 对随后加载的任何页面都生效 —— 那个远端页面的脚本可以直接调
   window.api.getState()，拿到的正是 structuredClone(store.get())：**明文 API Key + 全部会话**。
   一条注释里的、模型给的、用户顺手点的链接就足以把这两样交出去，所以这里上三道闸门：
     ① 新窗口（target=_blank / window.open）一律不开 Electron 窗口，http(s) 交给系统浏览器；
     ② 同窗口导航只放行本应用自己的页面（file:// 且落在 renderer/ 内），其余交给系统浏览器；
        非 http(s) 的怪 scheme（file:///C:/…、自定义协议）**只拦不转** —— 不给可疑串任何落地机会；
     ③ <webview> 挂载一律拒绝。
   注意 will-navigate 只在「用户或页面发起」的导航时触发：本文件里的 loadFile 与程序化加载不受影响。 */
const RENDERER_DIR = path.join(__dirname, '..', 'renderer');
function isInternalPage(u) {
  try {
    const url = new URL(String(u));
    if (url.protocol !== 'file:') return false;
    const rel = path.relative(RENDERER_DIR, path.resolve(fileURLToPath(url)));
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch { return false; }
}
// 「交给系统浏览器」这一步在 e2e 下跳过：真去调起浏览器会污染跑测的机器，而闸门逻辑一字不差
// （deny 照样返回、导航照旧被拦）；e2e 断言的是「本窗口没导航、也没开新窗」。
function openExternalSafely(url) {
  // 权限清单（清单第 11 条）：外链这一项也挡在主进程 —— 渲染层那个开关只画界面，绕过去仍然打不开。
  // store 还没 init 的极早调用读不到设置时按「开着」办（与本模块其它判定同一条：缺字段=开）。
  let allowed = true;
  try { allowed = permissions.allowed(store.get().settings, 'externalLinks'); } catch {}
  if (!allowed) {
    console.log('EXTERNAL-LINK-BLOCKED-BY-PERMISSION', url); // 留痕：事后能看见「被清单拦下的那次点击」
    return;
  }
  if (process.env.MINICHAT_E2E) { console.log('E2E-EXTERNAL-LINK', url); return; }
  try { shell.openExternal(url); } catch {}
}
function applyNavigationGate(w) {
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) openExternalSafely(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e, url) => {
    if (isInternalPage(url)) return;
    e.preventDefault();
    if (/^https?:/i.test(url)) openExternalSafely(url);
  });
  w.webContents.on('will-attach-webview', (e) => e.preventDefault());
}

/* ---------------- DevTools：窗口级按键（隐私批次 1）+ 打包版不给（隐私批次 12） ----------------
   批次 1（旧实现是 globalShortcut.register('F12' / 'Ctrl+Shift+I')）：那是**系统级**注册 ——
   在任何程序里按 F12 都会 toggle 本窗口的 DevTools，既抢了别的程序（浏览器/编辑器）的调试键，
   也会在窗口不可见时被意外打开（DevTools 里能跑任意脚本 = 这个窗口的全部能力）。改成只在本窗口
   收到按键时响应。

   批次 12 补的是**同一个风险的另一半**：批次 1 只管「在哪按」，没管「打包版能不能按」。
   DevTools 的 Console 能在**当前页面**里跑任意脚本，而这个页面挂着 window.api ——
   全部会话内容、设置的读写、工具调用的确认通道都在它后面。于是：
     · 「按 F12 把这段贴进去」是远程协助类诈骗的标准话术，不需要任何技术门槛；
     · 人离开座位时，碰电脑的人不必懂 hacking，按个 F12 就能翻完全部聊天记录；
     · 页面里一旦有 XSS，DevTools 的存在让某些手法多一条落地路径。
   浏览器里开 DevTools 只拿到那个网页的权限，这个窗口的权限大得多 —— 不能照搬「浏览器也开着」。
   判据（DEVTOOLS_ALLOWED）：打包版（app.isPackaged）一律不给，开发期照旧（要调试）。
   排障要在打包版开就显式设 MINICHAT_DEVTOOLS=1（=0 强制关，与 MINICHAT_HOT_RELOAD 同一手法）；
   判法在**主进程这一处**，渲染层与菜单都没有第二份口径（陷阱 55）。 */
const DEVTOOLS_ALLOWED = (() => {
  const v = process.env.MINICHAT_DEVTOOLS;
  if (v === '1') return true;
  if (v === '0') return false;
  return !(app && app.isPackaged); // app 缺失（非 electron 环境）按开发期处理，与 fresh.setEnabled 同一条
})();
function applyDevToolsKeys(w) {
  // 打包版连按键都不挂：devTools:false 已让任何入口失效（见 createWindow 的 webPreferences），
  // 这里只是少一条监听 + 少一个「万一顺手改成 openDevTools」的落点。
  if (!DEVTOOLS_ALLOWED) return;
  w.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    const k = String(input.key || '').toLowerCase();
    if (k !== 'f12' && !((input.control || input.meta) && input.shift && k === 'i')) return;
    e.preventDefault();
    try { w.webContents.toggleDevTools(); } catch {}
  });
}

/* ---------------- 保存期限（清单第 5 条：永久 / 1 年 / 1 个月 / 7 天） ----------------
   **一个旋钮管全部副本**（2026-12 用户拍板：「能合并成一个吗，不然每次找要找 2 个地方」）：
   调试日志此前另有一套「份数 + 天数」细档（pruneDebug / debugKeepFiles / debugKeepDays），
   两套规则同时管同一份文件、还要「取更严的那个」—— 用户要收敛得去两个地方找。现在细档整个拆掉，
   调试日志与工具输出副本、明文备份一样只跟这一个档位走。老库里的 20/7 成了死字段，自动等效永久。
   四条纪律：
     · **只在启动时擦一次地**：清理不该发生在用户正看着那条会话（或那个日志面板）的时候。
     · **副本与对话分开**：副本（调试日志 / 工具输出副本 / 明文备份）跟着档位走；**对话历史要用户另外点头**
       （settings.retentionSessions，默认 false）—— 一个开关同时删掉两类不可逆内容，
       是「点了一下、没想到删的是这个」的经典成因。
     · **永久档什么都不做**（档位回落也朝永久，见 retention.normalize），并且把「没删」这件事也记下来，
       界面才分得清「没找到旧文件」与「根本没让它删」。
     · **运行日志与出网台账（logs/）永久保存**（2026-12 用户拍板）：pruneCopies 的任何档位都不碰它们。
   会话被删掉之后它的图片会变成孤儿，顺手用同一套护栏清一次 —— orphanReport 的「一条引用都没有、
   磁盘上却有一堆图」判定仍然生效，那正是「store 回落 DEFAULTS 顺手把图库清空」的挡板。
   整块兜底：清理失败绝不能挡住窗口创建。 */
function applyRetention() {
  try {
    const s = (store.get() && store.get().settings) || {};
    const tier = retention.normalize(s.retention);
    const now = Date.now();
    const cutoff = retention.cutoffOf(tier, now);
    const report = { at: now, tier, days: retention.daysOf(tier), forever: cutoff === null, copies: null, sessions: null };
    if (cutoff !== null) {
      report.copies = localdata.pruneCopies({ tier, now });
      if (s.retentionSessions === true) {
        const cur = Array.isArray(store.get().sessions) ? store.get().sessions : [];
        const f = retention.filterSessions(cur, cutoff);
        let gc = null;
        if (f.removed.length) {
          store.setSessions(f.kept); // 真删：落盘由 store 的防抖写负责
          try { gc = localdata.gcOrphans(store.get().sessions); }
          catch (e2) { gc = { ok: false, error: String((e2 && e2.message) || e2) }; }
        }
        report.sessions = { removed: f.removed.length, kept: f.kept.length, keptNoTime: f.keptNoTime, gc };
      }
    }
    retention.noteRun(report); // 供 ipc 的 app:get-state 下发（界面要能说「这次开机擦掉了什么」）
    const c = report.copies;
    streamLog.log('RETENTION', 'tier=' + tier + ' forever=' + report.forever
      + (c ? ' debug=' + c.buckets.debug.removed + ' logs=' + c.buckets.logs.removed
        + ' backups=' + c.buckets.backups.removed + ' bytes=' + c.bytes + ' failed=' + c.failed : '')
      + (report.sessions ? ' sessions=' + report.sessions.removed + ' keptNoTime=' + report.sessions.keptNoTime : ''));
  } catch (e) {
    streamLog.log('RETENTION_FAIL', String((e && e.message) || e));
  }
}

function createWindow() {
  /* 后台模式（2026-12，用户原话「烦死了每次，每次打包各种跳窗口，我在干着其它事呢」）：
     MINICHAT_E2E_HEADLESS=1 时窗口**建而不上屏** —— e2e / perf / startup 探针照跑，但不再
     跳出来抢焦点。可见模式（开发期 / 打包版 / 不设这个变量的旧跑法）行为一字不变。
     为什么 show:false 而不是「建完再 hide」：后者仍会闪一帧 + 抢一次焦点，用户烦的就是那一闪。
     为什么敢不上屏：下面 backgroundThrottling 在 MINICHAT_E2E 下本就关着，隐藏窗口 rAF 照产帧
     （fps-probe 的 disable-renderer-backgrounding 同一机制）；判官那侧认 winHeadless 事实键
     （tools/check-e2e.js：「设计上不上屏」是合法测量前提，与「跑着跑着离开屏幕」的环境红分开）。
     置顶（setAlwaysOnTop）只在可见 e2e 模式保留 —— 后台模式没有「被盖住」这回事，也不需要抢。 */
  const headless = !!process.env.MINICHAT_E2E_HEADLESS;
  // 窗体标题栏与底色（批次 17）：Windows 下标题栏深浅由 nativeTheme.themeSource 决定 ——
  // 只改页面 CSS 的话，深色界面顶上会留一条**白色标题栏**。开窗前先按设置设好（含 system），
  // 底色也跟着主题走，免得深色下先闪一下白。
  let themeMode = 'system';
  try { themeMode = (store.get().settings && store.get().settings.theme) || 'system'; } catch {}
  try { nativeTheme.themeSource = themeMode; } catch {}
  const darkFrame = nativeTheme.shouldUseDarkColors;
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 760,
    minHeight: 520,
    /* 窗口横向上限（批次 17 的 `maxWidth: 1200`）已于批次 42 撤掉 —— 它连**全屏**一起锁住了：
       Windows 上是 WM_GETMINMAXINFO 级的硬上限，最大化按钮点下去窗口只变成 1200×屏高
       （看起来像「点了没反应」），`setFullScreen(true)` 也一样被夹成 1200 宽。
       实测（同一次探针、同一台机器，工作区 1536×816）：
         有 maxWidth → maximize 后 bounds=1201×816、全屏后 1201×864
         无 maxWidth → maximize 后 bounds=1552×832（= 整屏）
       批次 17 真正的诉求是「正文别被拉成一条长到没法读的行」，那个上限**本来就在渲染层**：
       `.msg-wrap` 与 `#composer-row` 都是 max-width 880px、居中 —— 窗口再宽也只是两侧留白变多，
       阅读栏宽度不变；对话框是定宽（`width: min(680px, 94vw)` / usage-dialog 同理），也不会跟着摊开。
       所以这里只留「默认开多大」，不限制「最大能多大」：想全屏就全屏，是用户的事。 */
    backgroundColor: darkFrame ? '#17191c' : '#f5f6f8', // 防白闪，与 CSS --bg 逐字一致（旧浅色 #f7f8fa 与 --bg #f5f6f8 差一档=启动闪色差）
    /* 2026-12 回退：自绘标题栏（无边框 + 页面自绘三键）整批撤掉 —— 用户「越改越丑，我之前的挺好看的」。
       原生框恢复（系统标题栏 + 原生三键）；顶带色差随之回到原状，不再动它（好看优先）。 */
    show: !headless, // 后台模式：建而不上屏（见 createWindow 头注释）；可见模式照旧默认 show
    autoHideMenuBar: true,
    title: 'Sancho',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      /* 沙箱（隐私批次 12）：给渲染进程一道 **OS 级**牢笼。
         contextIsolation / nodeIntegration:false 只挡 JS 层的越界 —— 渲染进程本身仍是个能
         require('fs') 的完整 Node 进程。sandbox:true 之后它关进 Chromium 沙箱（没有 fs /
         child_process），想干任何事只能走 window.api 这条受控 IPC。
         与 CSP（防注入）、导航闸门（防外带）同一个方向：这两道管「别被注入/别把东西送出去」，
         沙箱管「万一被注入了，能走多远」。
         为什么写死这一行：Electron ≥20 的缺省本来就是 true（本项目 electron ^44），但不写出来
         等于把安全属性交给缺省值 —— 将来谁动一下组合（比如开 nodeIntegration 的调试分支），
         「默认沙箱」会静默失效而没人看得见。test-window-security.js 静态钉住这一行。
         preload 只用 require('electron') 的 contextBridge/ipcRenderer，沙箱下照常可用（已核）。 */
      sandbox: true,
      // e2e：流式画面（吐字/光标/跟随滚动）全靠 rAF 绘制，而 Chromium 会把「被完全遮挡/隐藏」的窗口的
      // rAF 暂停、顺手把定时器压到 ~1s → 断言会看到一屏未绘制（看着像产品 bug，其实是环境没渲染）。
      // 2026-12 起**恒关**（不再只 e2e 关）：本应用的吐字节拍器/看门狗/对账全由 rAF 驱动，
      // 「画面必须跟上数据」是产品契约，生产窗口被节流 = 整条停摆（与上面遮挡开关同一次报障修复）。
      // 后台模式（headless）靠这一条保证隐藏窗口也产帧 —— 不置顶、不上屏、不抢焦点。
      backgroundThrottling: false,
      // 拼写检查显式关掉：本应用没有「编辑文字」的场景（输入框里是写给模型的话，红波浪线纯干扰），
      // 顺带少一条会去碰系统词典 / 下载词典数据的 Chromium 通道（隐私批次 1）。
      spellcheck: false,
      /* DevTools（隐私批次 12）：**打包版一律不给**（判据与理由见 DEVTOOLS_ALLOWED 的注释）。
         这是最硬的一处闸门：devTools:false 之后 F12、默认菜单里的 Toggle Developer Tools、
         以及脚本化的 webContents.openDevTools() 全部失效 —— 不依赖「别处记得不要调」这种约定。 */
      devTools: DEVTOOLS_ALLOWED,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  applyNavigationGate(win); // 外链/导航闸门（隐私批次 1）
  // 系统能力一律拒绝（隐私批次 8）：本应用不需要摄像头/麦克风/通知/定位/剪贴板读取等任何权限。
  // Electron 在**没有** handler 时沿用默认行为 = 不表态（等于留着一条「申请系统能力」的通道）；
  // 显式 cb(false) 才是「少一条通道」，与批次 1 同一个理由。session 是共享的，重复设置会覆盖，无害。
  try { win.webContents.session.setPermissionRequestHandler((_wc, _perm, cb) => cb(false)); } catch {}
  try { win.webContents.session.setPermissionCheckHandler(() => false); } catch {}
  // 屏幕共享遮挡（隐私批次 8）：默认关（Windows 下 setContentProtection 会连用户自己的截图一起挡住，
  // 那是它的语义，不该替用户默默打开）。开了之后由系统侧遮挡内容 —— 会议投屏/录屏时不再带出聊天正文。
  try { win.setContentProtection(!!store.get().settings.hideFromScreenShare); } catch {}
  applyDevToolsKeys(win);   // F12 / Ctrl+Shift+I 只在本窗口生效；打包版整块不挂（DEVTOOLS_ALLOWED）
  // e2e 窗口必须真在渲染：被别的窗口完全盖住时 Chromium 会停 rAF（画面停在最后一帧），而这次跑
  // 断言的正是「边流边画」。置顶后只有另一个置顶窗口盖得住它。仅**可见** e2e 生效，不影响开发期窗口行为；
  // 后台模式不置顶（窗口根本不上屏，「被盖住」无从谈起，节流已由 backgroundThrottling:false 关掉）。
  if (process.env.MINICHAT_E2E && !headless) win.setAlwaysOnTop(true);
  /* 启动置前（2026-12 用户诉求「启动的时候在窗口最前面」）：Windows 有前台锁 —— 启动那几秒
     用户正操作别的窗口时，show:true 的新窗口可能开在别的窗口**后面**（只有任务栏图标闪）。
     标准解法：首帧就绪后 moveTop + focus，再「短暂置顶立刻放开」绕开前台锁 —— 窗口到最前，
     但不永久置顶（之后用户切走它就该被盖住，正常窗口行为）。
     只在普通启动生效：headless 建而不上屏不许抢；可见 e2e 的永久置顶（上一行）不能被放开。 */
  if (!headless && !process.env.MINICHAT_E2E) {
    win.once('ready-to-show', () => {
      try {
        win.moveTop();
        win.focus();
        win.setAlwaysOnTop(true);
        win.setAlwaysOnTop(false);
      } catch {}
    });
  }
  // 任务栏闪烁：点回窗口即停（发起方在渲染层，见 app.js flashAttention）
  win.on('focus', () => {
    try { win.flashFrame(false); } catch {}
  });
  win.on('closed', () => {
    win = null;
    /* 崩溃对账快照兜底（2026-12「刷新丢流」最小档）：窗口真没了（macOS 关窗不退进程 /
       渲染进程崩溃后窗口被销毁），ended 的快照再没人认领 —— 在这里写回 + 摘除，
       否则它们留在内存里直到进程退出（泄漏）且内容没落盘（白留）。
       活流（!ended）不碰：abortAll 会在 before-quit 统一清；macOS 关窗后流还在跑，
       用户重新开窗（activate → createWindow）时 get-state 会认领 ended 的那些。 */
    try {
      const snaps = chat().snapshots();
      for (const snap of snaps) {
        if (!snap.ended) continue;
        if (snap.sessionId) {
          const fr = store.getSessionFull(snap.sessionId);
          if (fr.ok && fr.session) {
            const r = chat().reconcileSnapshot(fr.session, snap);
            if (r.changed && !store.isSessionsLocked()) store.upsertSession(fr.session.id, fr.session);
          }
        }
        chat().dropSnapshot(snap.requestId);
      }
    } catch { /* 兜底路径不许把窗口关闭流程打断 */ }
  });
  /* 防误关 v2：用户点 × → 弹系统确认框，确认才退出；取消 = 保持原样（不最小化）。
     设置里可关（closeGuard=false 恢复「点 × 直接退出」）。e2e/headless 旁路见 closeGuardDecision。 */
  win.on('close', (e) => {
    let guardOn = true;
    try { guardOn = store.get().settings.closeGuard !== false; } catch {}
    const act = closeGuardDecision({
      guardOn, quitting,
      isE2E: !!process.env.MINICHAT_E2E,
      destroyed: win.isDestroyed(),
    });
    if (act === 'quit') return; // 放行：真关窗 → window-all-closed → quit
    e.preventDefault();
    if (closeAskOpen) { try { win.focus(); } catch {} return; } // 确认框已开着：不叠第二个
    closeAskOpen = true;
    streamLog.log('CLOSE_GUARD', 'asking（渲染层确认框）');
    /* v3（2026-12，用户原话「那个提醒关闭窗口的ui也太无语了」）：系统 MessageBox 与应用是
       两种视觉语言 → 改渲染层 #quit-dialog（与设置窗同款几何）。v2 选系统框的顾虑依然正当
       （渲染层可能被流式渲染/模态 dialog 占着，确认必须弹得出来）—— 用**超时回落**保住它：
       800ms 内渲染层没接管（页面卡死/脚本炸了）→ 回落系统 MessageBox，绝不把用户锁死。
       渲染层接管后由 app:quit-confirm 通道回报决定（确认 → app.quit；取消 → 什么都不发生）。 */
    let tookOver = false;
    const fallback = setTimeout(() => {
      if (tookOver || !win || win.isDestroyed()) return;
      streamLog.log('CLOSE_GUARD', 'renderer 未接管 → 回落系统确认框');
      /* defaultId=1（取消）：误触 × 之后再误触回车，落在「取消」上 —— 两次误触不叠加成退出。
         noLink：按钮横排（Windows 默认竖排命令链接，和确认语义不搭）。 */
      dialog.showMessageBox(win, {
        type: 'question',
        buttons: ['退出 Sancho', '取消'],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: '退出确认',
        message: '要退出 Sancho 吗？',
        detail: '正在生成的回答会中断；对话历史已保存的部分不受影响。',
      }).then((r) => {
        closeAskOpen = false;
        if (r.response === 0) {
          streamLog.log('CLOSE_GUARD', 'confirmed → quit');
          app.quit(); // before-quit 置 quitting=true → 下一次 close 放行（掐流/落盘都在那条路上）
        } else {
          streamLog.log('CLOSE_GUARD', 'cancelled（窗口保持原样）');
        }
      }).catch((err) => {
        closeAskOpen = false;
        // 对话框都弹不出来（极罕见）：不静默困死用户 —— 放行这次关闭，宁可关也别锁死
        streamLog.log('CLOSE_GUARD', 'ask failed → quit：' + String((err && err.message) || err));
        app.quit();
      });
    }, 800);
    // 渲染层接管/回报的入口（ipc.js 注册）：tookOver 置位 + 决定执行。挂 win 上供 ipc 取用。
    win.__closeGuardAsk = {
      // 渲染层收到 app:quit-ask 后立刻调：取消回落定时器
      takeOver: () => { tookOver = true; clearTimeout(fallback); },
      // 渲染层用户点了按钮：confirm=true → 退出；false → 保持原样
      decide: (confirm) => {
        tookOver = true; clearTimeout(fallback);
        closeAskOpen = false;
        if (confirm) {
          streamLog.log('CLOSE_GUARD', 'confirmed → quit');
          app.quit();
        } else {
          streamLog.log('CLOSE_GUARD', 'cancelled（窗口保持原样）');
        }
      },
    };
    try {
      win.webContents.send('app:quit-ask');
    } catch (err) {
      // send 都失败（窗口正在销毁等）：走回落定时器那条路（800ms 后系统框/或窗口已没了）
      streamLog.log('CLOSE_GUARD', 'send quit-ask failed：' + String((err && err.message) || err));
    }
  });

  // 开发自检：MINICHAT_SELFTEST=1 启动时把渲染层关键全局打印到主进程 stdout
  if (process.env.MINICHAT_SELFTEST) {
    win.webContents.once('did-finish-load', async () => {
      try {
        const report = await win.webContents.executeJavaScript(
          `JSON.stringify({api: typeof window.api, marked: typeof marked, hljs: typeof hljs, purify: typeof DOMPurify, emptyState: !!document.querySelector('.empty-state'), sessionItems: document.querySelectorAll('.session-item').length, theme: document.documentElement.dataset.theme, overlayHidden: getComputedStyle(document.querySelector('#image-overlay')).display === 'none', attachRowHidden: getComputedStyle(document.querySelector('#attach-row')).display === 'none'})`
        );
        console.log('SELFTEST', report);
      } catch (e) {
        console.log('SELFTEST-ERROR', e.message);
      }
    });
    win.webContents.on('console-message', (_e, level, message) => {
      console.log('RENDERER-CONSOLE', level, message);
    });
  }

  // 端到端自检：MINICHAT_E2E=<场景脚本路径> 时注入渲染层执行并打印结果
  if (process.env.MINICHAT_E2E) {
    /* e2e 环境事实（批次 41，2026-10-19）：把「窗口还在不在屏幕上」记成**主进程侧的事实键**。
       为什么必须记在主进程：渲染层看不见这件事 —— 窗口被最小化 / 被系统判成遮挡时，
       `document.visibilityState` 仍报 visible、`document.hidden` 仍是 false。实测（runN）：
       主进程这边 `isMinimized()=true` 的同一秒，渲染层记的是 `vis=visible`，于是那几条
       「这一刻在不在」的断言红成产品 bug 的样子，而真相是**一帧都没画**。
       实证链：runJ/runK/runL/runM 四跑的 smoothTraceInfo 都是 `frames=5 maxFrameGap=1017ms`
       （精确到毫秒一致 = 1fps 节流的指纹，不是随机遮挡）。用户最小化窗口去干别的活时，
       Chromium 把 rAF 压到 ~1fps，节拍器攥着字不放 ⇒ maxStall≈1s、maxBurst 翻倍。
       处置取向（同陷阱 75：判据的前提条件不该被当成被测对象）：
         · 这里只**记录事实**，绝不自动 restore —— 窗口是用户的，e2e 不许跟用户抢；
         · 判官（tools/check-e2e.js）看到 `winOnScreen=false` 就报**环境红**、exit 3，
           既不报产品红（exit 1），也绝不 exit 0（把「没测到」洗成「通过」比假红更糟）。
       MINICHAT_E2E_AUTOMIN=1：4 秒后自己最小化一次，专门用来验这条事实键真的会亮
       （陷阱 69 的取向：守卫自己也得被测过；不必求人手动最小化窗口来复现）。 */
    const winWatch = (() => {
      let minEver = 0;
      let hideEver = 0;
      let restoreEver = 0;
      let firstOffAt = -1;
      let samples = 0;
      let offSamples = 0;
      let seenOnScreen = false;
      const t0 = Date.now();
      const off = () => {
        try { return win.isMinimized() || !win.isVisible(); } catch { return true; }
      };
      const markOff = () => { if (firstOffAt < 0) firstOffAt = Date.now() - t0; };
      win.on('minimize', () => { minEver++; markOff(); });
      win.on('hide', () => { hideEver++; markOff(); });
      win.on('restore', () => { restoreEver++; });
      // 只在「先看见它在屏幕上」之后才开始记 offSamples：否则开窗那一瞬的 isVisible()=false
      // 会被记成「全程离屏」，把每跑都判成环境红（那就成了新的假红源）。
      const timer = setInterval(() => {
        if (!win || win.isDestroyed()) return;
        samples++;
        if (!off()) seenOnScreen = true;
        else if (seenOnScreen) offSamples++;
      }, 500);
      win.on('closed', () => clearInterval(timer));
      if (process.env.MINICHAT_E2E_AUTOMIN) {
        setTimeout(() => {
          try { win.minimize(); console.log('E2E-AUTOMIN: minimized at 4s（只为验 winOnScreen 事实键）'); } catch (e) { console.log('E2E-AUTOMIN-FAIL', e.message); }
        }, 4000);
      }
      return {
        // 后台模式：「设计上不上屏」是合法测量前提（rAF 不节流，见 createWindow），不算「离开屏幕」。
        // 判官那侧同时认 winHeadless 事实键；这里若仍报 false，每跑都会被误判环境红。
        onScreen: () => headless || (seenOnScreen && offSamples === 0 && minEver === 0 && hideEver === 0),
        text: () => {
          let throttling = 'n/a';
          try { throttling = String(win.webContents.getBackgroundThrottling()); } catch {}
          return 'minEver=' + minEver + ' hideEver=' + hideEver + ' restoreEver=' + restoreEver
            + ' offSamples=' + offSamples + '/' + samples
            + ' firstOffAt=' + (firstOffAt < 0 ? 'never' : (firstOffAt / 1000).toFixed(1) + 's')
            + ' minNow=' + (() => { try { return win.isMinimized(); } catch { return 'n/a'; } })()
            + ' visNow=' + (() => { try { return win.isVisible(); } catch { return 'n/a'; } })()
            + ' focNow=' + (() => { try { return win.isFocused(); } catch { return 'n/a'; } })()
            + ' throttling=' + throttling;
        },
      };
    })();
    console.log('E2E-WIN-WATCH armed');
    const scenario = fs.readFileSync(process.env.MINICHAT_E2E, 'utf8');
    win.webContents.once('did-finish-load', async () => {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const report = await win.webContents.executeJavaScript(scenario);
        // 主进程侧事实并进报告：渲染层拿不到「窗口在不在屏幕上」（vis 恒报 visible）。
        report.winOnScreen = winWatch.onScreen();
        report.winHeadless = headless; // 事实键：这次是不是「设计上不上屏」的后台跑（判官认它，见 check-e2e.js）
        report.winFactsInfo = winWatch.text();
        // 启动计时（2026-12-01）：主进程里程碑 + 库规模。渲染层那份（getState 往返/首画）由场景脚本自己量。
        try {
          const st = store.get();
          const sess = st.sessions || [];
          report.startup = Object.assign({}, app.__bootMarks || {}, {
            didFinishLoadMs: Date.now() - BOOT_T0,
            storeBytes: (() => { try { return fs.statSync(path.join(app.getPath('userData'), 'store.json')).size; } catch { return 0; } })(),
            sessions: sess.length,
            messages: sess.reduce((n, s) => n + ((s.messages || []).length), 0),
            chars: sess.reduce((n, s) => n + (s.messages || []).reduce((m, x) => m + String((x && x.content) || '').length, 0), 0),
          });
        } catch (e) { report.startup = { error: String((e && e.message) || e) }; }
        console.log('E2E-WIN ' + report.winFactsInfo);
        console.log('E2E-REPORT', JSON.stringify(report));
        writeE2eJson(e2eReportPath(), report);
      } catch (e) {
        let partial = '';
        try {
          partial = await win.webContents.executeJavaScript(
            `JSON.stringify(Object.assign({}, window.__report || {}, {dom: {live: document.querySelectorAll('.thinking-block.live').length, ind: document.querySelectorAll('.thinking-ind').length, details: document.querySelectorAll('.thinking-details').length, aiMsgs: document.querySelectorAll('.msg-ai').length, lastMdLen: (document.querySelectorAll('.msg-ai .md')[document.querySelectorAll('.msg-ai .md').length-1]||{textContent:''}).textContent.length, btn: document.querySelector('#send-btn').textContent}}))`
          );
        } catch {}
        // 超时诊断（裁R2）：wait() 超时会把「等什么/等多久」写进 __report.__timeout（在 partial 里）；
        // 这里再补环境侧证据——mock 端口是否还占着、有几个 electron 进程，便于分辨「偶发抢资源」还是「真挂」。
        const diag = { wait: null, mockPort8791Busy: await portBusy(8791), electronProcs: electronProcCount() };
        try { const p = JSON.parse(partial); if (p && p.__timeout) diag.wait = p.__timeout; } catch {}
        console.log('E2E-FAIL', e.message, 'PARTIAL', partial, 'DIAG', JSON.stringify(diag), 'WIN', winWatch.text());
        // 窗口在跑的过程中离开过屏幕 ⇒ 这条红是**环境红**，按既有约定写成 'env-' 前缀
        // （CODEMAP:1394 / e2e-scenario.js:1113 的 env-throttled 同一个词表；判官认这个前缀）。
        const envPrefix = winWatch.onScreen() ? '' : 'env-window-offscreen: ';
        writeE2eJson(e2eReportPath(), {
          __e2eFail: envPrefix + String(e.message),
          partial, diag,
          winOnScreen: winWatch.onScreen(),
          winHeadless: headless,
          winFactsInfo: winWatch.text(),
        });
      }
      // MINICHAT_SHOT=<路径前缀>：截聊天页与设置页两张图供视觉检查
      if (process.env.MINICHAT_SHOT) {
        try {
          const img1 = await win.webContents.capturePage();
          fs.writeFileSync(process.env.MINICHAT_SHOT + '-chat.png', img1.toPNG());
          await win.webContents.executeJavaScript(`document.querySelector('#open-settings').click()`);
          await new Promise((r) => setTimeout(r, 400));
          const img2 = await win.webContents.capturePage();
          fs.writeFileSync(process.env.MINICHAT_SHOT + '-settings.png', img2.toPNG());
          console.log('SHOT-SAVED');
        } catch (e) {
          console.log('SHOT-FAIL', e.message);
        }
      }
      setTimeout(() => app.quit(), 1500);
    });
  }
}

app.on('second-instance', () => {
  // 后台模式不抢焦点：探针实例的窗口是「建而不上屏」的，第二实例来了也不许把它拽到用户脸上
  if (win && !process.env.MINICHAT_E2E_HEADLESS) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(() => {
  /* 启动计时（2026-12-01，startup-probe）：只记事实不改行为。给阶段 ③（启动懒加载）的
     拍板攒证据 —— 此前「启动到底花在哪」没有任何实测数字（perf-probe 量的是交互路径不是开机）。
     每段耗时随 E2E-REPORT 的 startup 键进报告；非 e2e 跑也记（开销 = 几次 Date.now()）。 */
  const bootMarks = { readyMs: Date.now() - BOOT_T0 };
  const tInit = Date.now();
  store.init(app.getPath('userData')); // userData 路径只能在 whenReady 之后取（blobs.init 也在这里面）
  bootMarks.storeInitMs = Date.now() - tInit; // load + migrateImages + storeDb.open 全在内（阶段 ③ 要拆的就是它）
  localdata.init(app.getPath('userData')); // 本地数据模块要先拿到根目录，后面几个才谈得上「哪份日志该清」
  egress.init(app.getPath('userData')); // 出网台账（批次 31）：与 localdata 同一处拿根目录（<userData>/logs/egress.log）
  const tMaint = Date.now();
  applyRetention(); // 保存期限（清单第 5 条）：**唯一的**副本清理旋钮（调试日志也归它管）；勾了「对话历史也清理」时才动会话
  bootMarks.maintenanceMs = Date.now() - tMaint; // 清副本+保存期限：合成库量不到它（profile 里没有旧副本），真库上可能不小
  const tProto = Date.now();
  registerBlobProtocol(); // 必须等 store.init 之后：协议处理器要靠 blobs 根目录把 URL 反解成磁盘路径
  bootMarks.protocolMs = Date.now() - tProto;
  /* SQLite 真源接线（陷阱 82 的「B 那半截」）：②a/②b 的实现与测试早就齐了，但**生产代码零调用点** ——
     enableDbPrimary 全仓只有 store.js 自己的定义和单测在调，于是 dbPrimary 永远是 false，
     批次 34 的「热路径只递一条会话」到了主进程仍被 diskPayload() 整库重写吃掉。
     真库实测（110MB / 110 会话）：JSON 模式一次 saveNow **5–7 秒**（writeMs 2.5s + mirrorMs 2.9s + clone/掩码 ~1s），
     切 db 真源后单行 upsert **45ms**。这就是用户报的「卡一下卡一下」。
     纪律：① 只在**未加密**库上自动切（②a 的准入条件；加密库留给用户显式决定，不替他改历史的可读性语义）；
     ② 失败**绝不阻断启动** —— 回落 JSON 老路（照 migrateImages「磁盘未动下次重试」同一条），只留一行取证；
     ③ 已经是 db 真源的库（loadFromDb 认 meta.source=db）不必再迁，跳过。
     回滚：store.disableDbPrimary() 置回 false，store.json 快照一直在（migrateToDb 另存 bak-pre-db）。 */
  const tMig = Date.now();
  if (!store.isDbPrimary() && !store.isSessionsLocked() && !store.get().settings.encryptSessions) {
    /* 分片后台搬（陷阱 82 启动版）：整库同步迁移实测 5.3s 会卡死开机 —— 改成 setTimeout 一片一片搬
       （每片 2MB ≈ 几十 ms，片间 200ms 让出主进程），搬完对账全平才切真源。立即返回，启动零阻塞。
       迁移期间真源仍是 store.json（落盘/回滚语义不变）；中途退出 = 停表，下次启动重搬（幂等）。 */
    const t0 = Date.now();
    const r = store.startBackgroundMigration((res) => {
      streamLog.log('DB_PRIMARY', (res.ok ? 'ok count=' + res.count : 'fail ' + (res.error || '')) + ' bg-ms=' + (Date.now() - t0));
    });
    streamLog.log('DB_PRIMARY', r.ok ? 'bg-start total=' + r.total : 'bg-skip ' + (r.error || ''));
  }
  bootMarks.bgMigrateStartMs = Date.now() - tMig; // 后台迁移**调度**耗时（应立即返回≈0；真搬在片间异步跑）
  /* 阶段④：老库元数据列的一次性回填。ALTER 补列后 metaFilled=0 ⇒ 读端仍走整库老路，
     而热路径全是单行写（save-one），用户可能几天碰不到一次全量写 —— 「装了新版还是慢」。
     所以这里后台把列补齐（只动派生列，payload 一个字节不动），全部成功才置 metaFilled=1，
     **下次启动**才走只读摘要。同一条纪律：立即返回不阻塞启动、失败留 0 下次重试、不阻断任何事。 */
  if (store.isDbPrimary() && !store.isSessionsLocked() && !store.get().settings.encryptSessions) {
    const rb = store.startMetaBackfill((res) => {
      streamLog.log('DB_META_BACKFILL', res.ok ? 'ok' : 'fail ' + (res.error || ''));
    });
    if (rb.ok) streamLog.log('DB_META_BACKFILL', 'start total=' + rb.total);
  }
  const tIpc = Date.now();
  ipc.register(() => win);
  bootMarks.ipcRegisterMs = Date.now() - tIpc;
  const tWin = Date.now();
  createWindow();
  bootMarks.createWindowMs = Date.now() - tWin;
  bootMarks.toCreateWindowMs = Date.now() - BOOT_T0;
  // 挂到 app 上给 e2e 报告段取（同进程对象，不开第二份状态）；量具只读它。
  app.__bootMarks = bootMarks;

  // DevTools 按键不在这里注册：globalShortcut 是系统级注册（见 applyDevToolsKeys 的注释），
  // 现在由窗口自己的 before-input-event 处理。

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// chat() 是惰性热更 getter：chat-service.js 被改坏时它取不到活实例（见 fresh.js「失败回滚」；首次加载就坏仍会抛）。
// 退出路径上的两件事（掐流 / 落盘）因此必须各自兜底——abortAll 的异常绝不能把 store.flush() 一起带走，
// 否则防抖窗口里的数据（刚发的消息、刚改的设置）就真丢了。
app.on('before-quit', () => {
  quitting = true; // 防误关：此后的 close 属于退出流程，放行（只拦用户点 ×，不拦 app.quit/注销）
  streamLog.log('APP_BEFORE_QUIT');
  try { chat().abortAll(); } catch (e) { streamLog.log('ABORT_ALL_FAIL', String((e && e.message) || e)); }
  try { gen().abortAll(); } catch (e) { streamLog.log('GEN_ABORT_ALL_FAIL', String((e && e.message) || e)); }
  try { store.flush(); } catch (e) { streamLog.log('FLUSH_FAIL', String((e && e.message) || e)); } // 防抖窗口内的数据同步落盘（各自兜底，见上）
});

app.on('window-all-closed', () => {
  streamLog.log('WINDOW_ALL_CLOSED');
  if (process.platform !== 'darwin') app.quit();
});

process.on('exit', (code) => streamLog.log('PROCESS_EXIT', 'code=' + code));
