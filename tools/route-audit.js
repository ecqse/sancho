// tools/route-audit.js — ⚡ 选型标定只读复算（P0.5-5）
//
// 为什么需要它：2026-09-15 那次标定（结论 = 「0.15 / 0.6 都别动，真正在做决定的是窗口硬过滤与同档决胜」）
// 是一次性脚本算出来的、没入库 —— 于是那些数字（143 轮判死 / 89 个同价并列 / 30 个非对话模型 /
// 37 轮发给 `MiniMax/speech-02-hd`）既不能复现，也没法在改完 P0.5-1~4 之后重算一遍看结论变没变。
// 本工具把那次复算**固化**下来：读真 store.json + 真 `/models`，输出四张表：
//
//   [A] 门槛扫描        optimize 门槛（0.02~0.40）与 confidenceThreshold（0.30~0.90）各扫一遍，
//                       看「改这个数到底换掉了哪几轮的模型」——标定的核心结论（0.10 与 0.15 逐轮相同）
//                       就是这张表读出来的。门槛是最后才轮到的东西，改它之前先看这张表。
//   [B] 同档决胜对拍    偏好序（P0.5-2，现）vs 名字代码单元序（旧）逐轮对拍：有多少轮的赢家其实是在
//                       「成本/延迟全同」的一堆并列里决出来的，以及这两种决胜法各换掉了哪些轮。
//   [C] 非对话模型入选  [C1] 池子里被剔掉什么（证明 /models 确实脏）；[C2] **不筛会怎样**（模拟 P0.5-1
//                       之前：哪些轮会真的把聊天请求发给 TTS/嵌入/图像生成 —— 那会让请求直接报错）；
//                       [C3] 告警：名字认不出（落 default 家族）却**真会被选中**的模型（残余风险）。
//   [D] 精简后仍超窗    按当前口径（本地精简后那份）复算：哪些轮次连「首轮 + 最近 3 轮」都装不下，
//                       再用**真 truncateHistory**（同一函数、同一窗口，含「丢首轮」退路）逐轮裁决它们最后落到哪一档：
//                       真超窗（会被拒收）/ 丢首轮救回（发得出去，但第一轮没了）/ 单轮闸门会拦（当场拦下）。
//                       ⚠ 2026-09-20 订正：这一节原先只比 estTrim 就下结论「会被截断后照旧发出去」，
//                       漏掉了产品的第二级退路（truncateHistory 的 droppedFirstRound）。真库实测：
//                       193 轮进 [D]，其中 **110 轮被「丢首轮」救回**、真超窗只有 **83** 轮（旧口径高报 2.3 倍）。
//                       数字随 store 漂（跑一次就变），只作量级参考 —— 要钉的是机制。「一间屋一把尺」。
//
// 只读保证（这个工具的立身之本，改它之前先想清楚）：
//   · 不写 store.json、不写 debug 日志、不碰 blobs；唯一会写盘的是 `--json <路径>`（你显式要的那份）；
//   · 不发 chat/completions（不烧钱）；联网只可能是 `GET <baseUrl>/models`（拉候选池）；
//   · 不改产品代码、不改产品行为 —— 门槛扫描是**在内存里**改 `router.TOLERANCES[optimize]`
//     （导出的是同一个对象引用），跑完立刻还原；进程退出后一切照旧。
//
// 用法（在仓库根目录）：
//   node tools/route-audit.js                        # 真 store + 联网拉 /models（拉不到自动回落价目表代用池）
//   node tools/route-audit.js --offline              # 完全不联网：候选池 = 你价目表里列过的模型
//     （⚠ 2026-09-15/16 标定表里那些数就是按这个池子算的 —— 想对账老数字用它）
//   node tools/route-audit.js --models models.json   # 池子来源指定文件：/models 原始响应或 ["id",…]
//   node tools/route-audit.js --store <store.json>   # 指定 store（冒烟测试/复制品都靠它）
//   node tools/route-audit.js --provider deepseek    # 只复算某条线（id / 名字子串 / 1 起的序号）
//   node tools/route-audit.js --cal auto             # 校准系数：auto = 用历史真实 usage 反推（见下）
//   node tools/route-audit.js --top 30 --json out.json
//
// 退出码（给脚本 gate 用，与 tools/replay-route.js 同一套纪律）：
//   0 = 跑完、无告警 / 1 = 有告警（见报告末尾「告警」段：名字认不出的模型真被选中、某条线没算成）
//   2 = 数据不足，什么都没跑成（store 读不到 / 解析失败 / 没有任何可用候选池）
//   3 = 用法错
//
// 口径与限制（引用本工具的数字时必须一起带上 —— 2026-09-15 标定节的方法学限制仍然成立）：
//   ① **反事实**：真机 `settings.autoRoute.enabled` 通常是 `false`（⚡ 默认关），本工具一律**假设开着**
//      复算（本工具会明确打印「反事实」）。⚡ 没在真机跑过，所以没有一条真日志可对账。
//   ② **ctxCalibration 默认取 1**（真应用按上一轮真实 usage 自适应、clamp 0.5~3）—— 最大不确定项。
//      `--cal auto` 用历史真实 `usage.prompt_tokens` 反推一个建议值（中位数），报告里会单独打出来。
//   ③ **成本是家族代理值**（cheap 0.08 / default 0.30 / strong 0.45 / reason 0.85 / frontier 1.00）：
//      价目表的真单价**从不参与选型**，所以「均值相对成本」是相对刻度、不是钱。
//   ④ 候选池是**你此刻**接口返回的快照（真列表随接口变）；结论按「长平台 + 两道闸门」这类结构性读法用。
//   ⑤ 回放顺序：按消息 `createdAt` 全局时间序（同 app 里 `state.lastRoute` 是全局串行的那样）；
//      历史缺 createdAt 时退回「会话序 + 消息原序」并在报告里注明。
//
// 复用而非重抄（本项目的老纪律：别造第二把会漂移的尺）：
//   · 判定本身 = `src/shared/router.js`（本工具一行判定规则都不写，只喂入参、收结论）；
//   · 上下文估算 / 窗口 / 候选池构造 = **真 app.js**（vm + DOM 桩装载，手法同 test-context-guard.js /
//     test-autoroute-glue.js——它们各自带测试专用探针，所以各留一份桩；本文件这份只做装载）。
//     `routeCandidates` / `routeEstTokens` / `ctxBudget` / `declaredVision` 因此都是**产品里跑的那几个函数**。
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const R = require(path.join(ROOT, 'src', 'shared', 'router.js'));
const P = require(path.join(ROOT, 'src', 'shared', 'pricing.js'));
// 复用主进程的 fetchModels（`GET <baseUrl>/models` + Bearer 头只有那一处实现，别再抄一份）
const cs = require(path.join(ROOT, 'src', 'main', 'chat-service.js'));

/* ---------------- 参数 ---------------- */
const KNOWN = ['store', 'models', 'provider', 'cal', 'top', 'json', 'offline', 'no-live', 'live', 'quiet', 'help', 'h'];
const argv = process.argv.slice(2);
function has(n) { return argv.includes('--' + n); }
function opt(name, def) {
  const i = argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
function usage(code) {
  console.log([
    '用法：node tools/route-audit.js [--store <store.json>] [--models <models.json>] [--provider <id|名字|序号>]',
    '                                   [--cal <数字|auto>] [--offline] [--live] [--top <n>] [--json <out.json>] [--quiet]',
    '',
    '  默认          真 store.json（%APPDATA%/sancho/store.json，老目录 mini-chat 兜底）+ 联网拉 /models',
    '  --offline     完全不联网：候选池 = 价目表里列过的模型（2026-09-15/16 标定表用的就是这个池子）',
    '  --models f    /models 原始响应或 ["id",…]',
    '  --cal auto    用历史真实 usage.prompt_tokens 反推建议校准系数（默认 1，与老标定同口径）',
    '  --quiet       只打口径头 + 告警段 + 摘要（表全打会很长）',
    '退出码：0 无告警 / 1 有告警 / 2 数据不足 / 3 用法错（详见文件头）',
  ].join('\n'));
  process.exit(code);
}
const VALUED = ['store', 'models', 'provider', 'cal', 'top', 'json']; // 这些要吃掉后面那个值（校验时别把它当位置参数）
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) { console.error('多余的位置参数：' + argv[i]); usage(3); }
  const n = argv[i].slice(2);
  if (KNOWN.indexOf(n) < 0) { console.error('未知参数：' + argv[i]); usage(3); }
  if (VALUED.indexOf(n) >= 0) {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) { console.error('--' + n + ' 缺少值'); usage(3); }
    i++;
  }
}
if (has('help') || has('h')) usage(0);

// sancho 优先（2026-12-15 目录改名），mini-chat 兜底 = 搬迁回退期/老机器
const APPDATA_DIR = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const STORE_DEFAULT = ['sancho', 'mini-chat'].map((n) => path.join(APPDATA_DIR, n, 'store.json'))
  .find((p) => fs.existsSync(p)) || path.join(APPDATA_DIR, 'sancho', 'store.json');
const STORE_PATH = String(opt('store', STORE_DEFAULT));
const MODELS_FILE = opt('models', '');
const PROV_FILTER = opt('provider', '');
const CAL_OPT = String(opt('cal', '1'));
const TOP = Math.max(0, parseInt(opt('top', '12'), 10) || 12);
const OFFLINE = has('offline');
const NO_LIVE = OFFLINE || has('no-live');
const QUIET = has('quiet');
const JSON_OUT = opt('json', '');

/* ---------------- 显示工具（中文标签占两格，直接 padEnd 会错位） ---------------- */
const W = 100;
const dw = (s) => String(s == null ? '' : s).replace(/[\u2e80-\u9fff\uff00-\uffef\u3040-\u30ff]/g, 'xx').length;
const pad = (s, n) => String(s == null ? '' : s) + ' '.repeat(Math.max(0, n - dw(s)));
const lpad = (s, n) => ' '.repeat(Math.max(0, n - dw(s))) + String(s == null ? '' : s);
const num = (v, n) => (typeof v === 'number' && isFinite(v) ? v.toFixed(n) : '-');
const group = (v) => (typeof v === 'number' ? String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',') : '-');
const cut = (s, n) => { const t = String(s == null ? '' : s).replace(/\s+/g, ' '); return t.length > n ? t.slice(0, n) + '…' : t; };
// 按**显示宽度**截断（中文占两格）：pad 用的是 dw，若用 cut（按字符数）截，中英混排的表格列会错位
const cutw = (s, n) => {
  let out = '', w = 0;
  for (const ch of String(s == null ? '' : s).replace(/\s+/g, ' ')) {
    const cw = dw(ch);
    if (w + cw > n) return out + '…';
    out += ch; w += cw;
  }
  return out;
};
const line = (s) => { if (!MUTE) console.log(s === undefined ? '' : s); };
let MUTE = false; // --quiet：只静音_report 的输出（表），告警/口径头/摘要照打；机读结果（--json）不受影响
const hr = (c) => line(String(c || '═').repeat(W));

/* ---------------- store ---------------- */
function loadStore() {
  if (!fs.existsSync(STORE_PATH)) { console.error('[FAIL] store.json 不存在：' + STORE_PATH); process.exit(2); }
  let s = null;
  try { s = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')); }
  catch (e) { console.error('[FAIL] store.json 解析失败（只读工具，绝不修）：' + e.message); process.exit(2); }
  // 会话历史加密（隐私批次 6）：sessionsEnc 里的东西解不开 —— 硬报「数据不足」（退出码 2），
  // 而不是拿 0 个会话去算一张全是空值的表（那比报错更难分辨）。
  if (s && typeof s.sessionsEnc === 'string' && s.sessionsEnc) {
    console.error('[FAIL] 这份 store.json 的会话历史是加密的（只有应用能解），纯 node 复算不了：'
      + '请在应用里「设置 → 隐私与本地数据 → 取消加密会话历史」并保存后再跑。');
    process.exit(2);
  }
  return s;
}

/* ---------------- app.js 沙箱（装载真渲染层） ---------------- */
function makeSandbox() {
  function anyEl() {
    const fn = function () { return anyEl(); };
    return new Proxy(fn, {
      get(t, p) {
        if (p === 'style') return {};
        if (p === 'classList') return { add() {}, remove() {}, toggle() {}, contains() { return false; } };
        if (p === 'dataset') return {};
        if (p === 'children' || p === 'childNodes') return [];
        if (p === 'querySelectorAll') return () => [];
        if (p === 'hidden') return true;
        if (p === 'value' || p === 'textContent' || p === 'innerHTML') return '';
        if (p === Symbol.toPrimitive) return () => '';
        return anyEl();
      },
      set() { return true; },
      apply() { return anyEl(); },
    });
  }
  const documentStub = new Proxy({}, {
    get(t, p) {
      if (p === 'querySelector') return () => anyEl();
      if (p === 'querySelectorAll') return () => [];
      if (p === 'createElement') return () => anyEl();
      if (p === 'hasFocus') return () => false;
      if (p === 'body') return anyEl();
      if (p === 'addEventListener') return () => {};
      return anyEl();
    },
  });
  const neverResolve = new Promise(() => {}); // boot() 卡在首个 await：DOM 初始化那段永不执行
  const api = new Proxy({}, { get: (t, prop) => () => (prop === 'getState' ? neverResolve : undefined) });
  const sandbox = {
    window: new Proxy({ api }, { get: (t, p) => (p === 'api' ? api : t[p]) }),
    document: documentStub,
    console,
    crypto: { randomUUID: () => crypto.randomUUID() },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    setTimeout, clearTimeout, setInterval, clearInterval,
    marked: { parse: (s) => s, setOptions() {}, use() {} },
    DOMPurify: { sanitize: (s) => s },
    hljs: { highlight: () => ({ value: '' }), highlightElement() {} },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { platform: 'win' },
    __R: R,
    __P: P,
  };
  sandbox.ContextGuard = require(path.join(ROOT, 'src', 'renderer', 'context-guard.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.SmoothPace = require(path.join(ROOT, 'src', 'renderer', 'smooth-pace.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.TextBits = require(path.join(ROOT, 'src', 'renderer', 'text-bits.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.RouteWire = require(path.join(ROOT, 'src', 'renderer', 'route-wire.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.CtxMenu = require(path.join(ROOT, 'src', 'renderer', 'ctx-menu.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.Feedback = require(path.join(ROOT, 'src', 'renderer', 'feedback.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.DeleteUndo = require(path.join(ROOT, 'src', 'renderer', 'delete-undo.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.Sidebar = require(path.join(ROOT, 'src', 'renderer', 'sidebar.js')); // app.js 的前置 <script>（index.html 同序）
sandbox.Composer = require(path.join(ROOT, 'src', 'renderer', 'composer.js')); // app.js 的前置 <script>（index.html 同序，第十刀）
sandbox.ToolConfirm = require(path.join(ROOT, 'src', 'renderer', 'tool-confirm.js')); // app.js 的前置 <script>（index.html 同序，第十一刀）
sandbox.ScrollMap = require(path.join(ROOT, 'src', 'renderer', 'scroll-map.js')); // app.js 的前置 <script>（index.html 同序，第十二刀）
sandbox.MsgSearch = require(path.join(ROOT, 'src', 'renderer', 'msg-search.js')); // app.js 的前置 <script>（index.html 同序，2026-12 会话内检索）
sandbox.SettingsCore = require(path.join(ROOT, 'src', 'renderer', 'settings-core.js')); // app.js 的前置 <script>（index.html 同序，第十三刀）
sandbox.PrivacyUsage = require(path.join(ROOT, 'src', 'renderer', 'privacy-usage.js')); // app.js 的前置 <script>（index.html 同序，第十四刀）
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  // 渲染层就是从 index.html 的两个 <script> 拿到它们的（顺序也一致：pricing 在 app 之前）
  vm.runInContext('window.SanchoRouter = __R; window.SanchoPricing = __P;', ctx);
  return ctx;
}

/* ---------------- 候选池 ---------------- */
function modelsFromFile(f) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { console.error('[FAIL] --models 文件读不了/解析不了：' + f + ' — ' + e.message); process.exit(2); }
  const list = Array.isArray(raw) ? raw
    : Array.isArray(raw && raw.data) ? raw.data
      : Array.isArray(raw && raw.models) ? raw.models : null;
  if (!list) { console.error('[FAIL] --models 文件格式不认识（要 /models 原始响应或 ["id",…]）：' + f); process.exit(2); }
  return list.map((m) => (typeof m === 'string' ? m : m && m.id)).filter(Boolean);
}

// 池来源优先级：--models > 联网 /models > 价目表代用（最后这条会改变结论的范围，必须显眼说出来）
async function acquirePool(prov, store) {
  if (MODELS_FILE) return { models: modelsFromFile(MODELS_FILE), source: 'file（--models ' + MODELS_FILE + '）', note: '' };
  if (!NO_LIVE && prov.baseUrl) {
    const r = await cs.fetchModels(prov.baseUrl, prov.apiKey);
    if (r.ok && r.models.length) return { models: r.models, source: '/models（联网实测）', note: '' };
    const why = r.ok ? '接口返回 0 个模型' : r.error;
    const fallback = pricingPool(store);
    const encKey = /^enc:v1:/.test(String(prov.apiKey || ''));
    if (fallback.length) {
      return {
        models: fallback, source: '价目表代用（联网失败）',
        note: '⚠ /models 拉取失败：' + cutw(why, 90) + '\n' +
          '          → 候选池回落到你价目表里列过的 ' + fallback.length + ' 个模型（比真池小得多，真池常有 200+ 个）。' +
          (encKey ? '\n          根因多半是密钥：store.json 里的 API Key 是**系统加密后的密文**（enc:v1:…），纯 node 读不出明文，' +
            '所以这个纯 node 工具发不出带密钥的 /models 请求。\n          要拿真池：把 /models 的原始响应存成文件，用 --models <file> 喂进来（格式：{\"data\":[{\"id\":…}]} 或 [\"id\",…]）。' : ''),
      };
    }
    return { models: [], source: '（空）', note: '⚠ /models 拉取失败：' + cutw(why, 90) + '，且价目表里也没有模型可代用。' };
  }
  const fallback = pricingPool(store);
  return {
    models: fallback, source: '价目表代用（--offline 或没配 baseUrl）',
    note: fallback.length ? '口径：候选池 = 价目表里列过的模型（2026-09-15/16 标定表用的就是这个池子，便于对账老数字）。' : '',
  };
}
function pricingPool(store) {
  return P.prefOrder((store.settings && store.settings.pricing) || {}).filter(Boolean);
}

/* ---------------- 轮次（一轮 = 一条 user 消息） ---------------- */
function collectRounds(store) {
  const sessions = Array.isArray(store.sessions) ? store.sessions : [];
  const flat = [];
  for (const s of sessions) {
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (!m || m.role !== 'user') continue;
      flat.push({
        sid: s.id, title: s.title || '(无题)', msgs, idx: i, content: m.content,
        ts: Number(m.createdAt) || Number(s.createdAt) || Number(s.updatedAt) || 0,
      });
    }
  }
  const orderedByTs = flat.length > 0 && flat.every((r) => r.ts > 0);
  if (orderedByTs) flat.sort((a, b) => a.ts - b.ts);
  return { rounds: flat, orderedByTs, sessions: sessions.length };
}

/* ---------------- 单条线的复算上下文 ---------------- */
// ⚡ 产品侧退役（2026-12 用户拍板「没一次用过」→ 会话模式选择器）：routeCandidates / autoRoutePolicy /
// pricingPrefOrder 已从 app.js 删除。本工具是**离线反事实复算**（假设 ⚡ 开着，看门槛/决胜会怎样），
// 这三个函数改为工具自备 —— 判定规则仍全部来自 shared/router.js 与 shared/pricing.js（一份真源），
// 这里只补「候选池怎么摆」「策略怎么拼」这两件产品侧的胶水，不复制任何判定逻辑。
// 估算/截断/预算（routeEstTokens* / truncateHistory / ctxBudget）仍走真 app.js —— 那几把尺没退役。
function auditCandidates(ctx, store, provId, pool) {
  const raw = (pool || []).slice();
  const list = R.filterChatModels ? R.filterChatModels(raw) : raw;
  const hand = ((store.settings.providers || []).find((p) => p && p.id === provId) || {}).model || '';
  if (hand && list.indexOf(hand) < 0) list.unshift(hand); // 手选永远补回（逃生口，同旧 routeCandidates）
  const caps = (store.settings.visionCaps && typeof store.settings.visionCaps === 'object') ? store.settings.visionCaps : {};
  return list.filter(Boolean).map((m) => {
    const c = { providerId: provId, model: m, contextWindow: ctx.contextWindowFor(m) };
    const v = R.visionCapFor ? R.visionCapFor(caps, m, provId) : undefined;
    if (typeof v === 'boolean') c.supportsVision = v;
    return c;
  });
}
function auditCandidatesUnfiltered(ctx, store, provId, pool) {
  // [C2]「不筛会怎样」：旧实现靠摘掉路由器让 routeCandidates 走不过滤分支；工具自备版直接不筛
  // （同一份候选摆法，只是跳过 filterChatModels —— 不是第二套过滤规则）。
  const raw = (pool || []).slice();
  const hand = ((store.settings.providers || []).find((p) => p && p.id === provId) || {}).model || '';
  if (hand && raw.indexOf(hand) < 0) raw.unshift(hand);
  const caps = (store.settings.visionCaps && typeof store.settings.visionCaps === 'object') ? store.settings.visionCaps : {};
  return raw.filter(Boolean).map((m) => {
    const c = { providerId: provId, model: m, contextWindow: ctx.contextWindowFor(m) };
    const v = R.visionCapFor ? R.visionCapFor(caps, m, provId) : undefined;
    if (typeof v === 'boolean') c.supportsVision = v;
    return c;
  });
}
function auditPolicy(store) {
  return Object.assign({}, R.DEFAULT_POLICY || {}, (store.settings && store.settings.autoRoute) || {},
    { enabled: true, prefer: P.prefOrder((store.settings && store.settings.pricing) || {}) });
}

// setSandbox：把 state 摆成「这条线是活跃接口」的样子（escape hatch 用的是该 provider 自己的 model）
function setSandbox(ctx, store, prov, pool, cal) {
  const settings = Object.assign({}, store.settings || {}, { activeProviderId: prov.id });
  vm.runInContext('state.settings = ' + JSON.stringify(settings) + ';', ctx);
  vm.runInContext('state.providerModels = ' + JSON.stringify({ [prov.id]: pool }) + ';', ctx);
  // ⚡ 退役后固定开销按会话模式算（聊天不算工具 schema）。本工具复算的是「带工具干活」那套口径
  // （TOOLS schema 一直计入），所以摆一条 work 草稿会话 —— 不摆的话估算比旧口径少一笔 schema，
  // [D] 的派生数字会整体漂移（那把尺必须与产品干活模式同源）。
  vm.runInContext('state.draft = { id: "__audit", title: "audit", messages: [], mode: "work" }; state.activeId = null;', ctx);
  vm.runInContext('ctxCalibration = ' + JSON.stringify(cal) + ';', ctx);
}

function buildRounds(ctx, store, prov, pool, cal) {
  setSandbox(ctx, store, prov, pool, cal);
  // 候选池摆法 = 工具自备（见上），判定/声明解析仍走 shared 真源
  const cands = auditCandidates(ctx, store, prov.id, pool);
  const candsUnfiltered = auditCandidatesUnfiltered(ctx, store, prov.id, pool);

  const handModel = ctx.activeModel() || '';
  const { rounds, orderedByTs, sessions } = collectRounds(store);
  const rows = [];
  for (const r of rounds) {
    const hist = r.msgs.slice(0, r.idx);
    const hasImage = Array.isArray(r.content) && r.content.some((p) => p && p.type === 'image_url');
    const text = R.lastUserText([{ role: 'user', content: r.content }]); // 任务文本的取法走判定层自己的函数
    rows.push({
      r,
      text, hasImage,
      // 三个估算都走真 app.js：精简后（判定用）/ 全量（旧口径 = 现在只进取证的那个）/ 单轮（闸门用）
      estTrim: ctx.routeEstTokens(hist, r.content),
      estFull: ctx.routeEstTokensFull(hist, r.content),
      selfEst: ctx.estimateCtxTokens([{ role: 'user', content: r.content }]),
      // 「真截断」那一档裁决要用它：这份数组与 beginStream 交给 truncateHistory 的是**同一份**
      // （wireHistoryOf(slice) + 本轮 = routeMessagesOf(hist, content)）—— 复刻一份就是第二把尺。
      // 只在 [D] 里对超窗的那些轮用得到，但 rows 全程在内存里，先备着（字符串是共享引用，不复制正文）。
      appMsgs: ctx.routeMessagesOf(hist, r.content),
      cands, candsUnfiltered,
    });
  }
  return { rows, handModel, cands, candsUnfiltered, orderedByTs, sessions, roundCount: rounds.length };
}

// 单轮自己塞不塞得下（闸门口径）：给不出候选窗口就按最大的那个算 —— [D] 的分类要用
function maxBudgetPick(ctx, cands) {
  let best = { budget: 0, model: '' };
  for (const c of cands) {
    if (!c.contextWindow) continue;
    const b = ctx.ctxBudget(c.contextWindow);
    if (b > best.budget) best = { budget: b, model: c.model };
  }
  return best;
}
function maxBudget(ctx, cands) {
  return maxBudgetPick(ctx, cands).budget;
}

/* ---------------- 回放一遍（喂真 route()，不写任何判定规则） ---------------- */
function recount(rows, policy, handModel) {
  let last = null;
  const out = [];
  for (const row of rows) {
    const req = {
      text: row.text, hasImage: row.hasImage, candidates: row.cands,
      estTokens: row.estTrim, estTokensFull: row.estFull, policy, last,
    };
    const dec = R.route(req);
    // 与 app.js beginStream 写 state.lastRoute 同语义：**没做决策时记的是手选那个 + task ''**
    // （那正是「首轮兜底 + 粘性把整段会话锁在一个模型上」的机制，写错了粘性链就全错）
    last = { model: dec.ok ? dec.model : handModel, providerId: '', task: dec.ok ? dec.task : '' };
    out.push({ row, dec });
  }
  return out;
}

function stats(rounds) {
  const s = { decided: 0, undecided: 0, switches: 0, models: {}, costSum: 0, costN: 0, bySource: {} };
  const perSess = new Map();
  for (const x of rounds) {
    if (x.dec.ok) {
      s.decided++;
      s.models[x.dec.model] = (s.models[x.dec.model] || 0) + 1;
      s.costSum += R.costOf(x.dec.model); s.costN++;
      s.bySource[x.dec.source] = (s.bySource[x.dec.source] || 0) + 1;
      const prev = perSess.get(x.row.r.sid);
      if (prev && prev !== x.dec.model) s.switches++; // 抖动 = 同一会话内相邻决策换模型
      perSess.set(x.row.r.sid, x.dec.model);
    } else {
      s.undecided++;
    }
  }
  s.modelCount = Object.keys(s.models).length;
  s.meanCost = s.costN ? s.costSum / s.costN : 0;
  return s;
}

// 两条决策序列的差异（看「改这个数到底换掉了哪几轮」）
function diffCount(a, b) {
  let n = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i].dec, y = b[i].dec;
    if (x.ok !== y.ok || x.model !== y.model || x.source !== y.source) n++;
  }
  return n;
}
function sameDecisions(a, b) { return diffCount(a, b) === 0; }

// 差异的两个来源必须分开报，否则「改了 0.15 → 344 轮不同」看着像门槛无处不在，其实是粘性在传导：
//   · direct  = 走到 L4 的那几轮本身换了人（`source === 'heuristic'`）—— 只有这种是门槛的直接作用
//     （rankPool 不看 last，所以 heuristic 轮的分歧只可能来自门槛/偏好序）
//   · cascade = 粘性/规则轮跟着漂（首轮换了人 → 整段会话沿用另一个模型）
// 这条读法就是 `sticky` 的真实份量：同一份差异，两个数差一个数量级。
function diffBreakdown(a, b) {
  const o = { direct: 0, cascade: 0 };
  for (let i = 0; i < a.length; i++) {
    const x = a[i].dec, y = b[i].dec;
    if (x.ok === y.ok && x.model === y.model && x.source === y.source) continue;
    if (x.source === 'heuristic') o.direct++; else o.cascade++;
  }
  return o;
}

/* ---------------- 报告 ---------------- */
const TOL_GRID = [0.02, 0.05, 0.10, 0.15, 0.20, 0.25, 0.30, 0.35, 0.40];
const CONF_GRID = [0.30, 0.40, 0.50, 0.55, 0.60, 0.65, 0.70, 0.80, 0.90];

// 内存里改 router 的门槛表（导出的是同一个对象引用），跑完立刻还原；产品代码一个字没动
function withTol(name, value, fn) {
  const old = R.TOLERANCES[name];
  R.TOLERANCES[name] = value;
  try { return fn(); } finally { if (old === undefined) delete R.TOLERANCES[name]; else R.TOLERANCES[name] = old; }
}

function gridCols(vals, cur, fmt) {
  return vals.map((v) => lpad(fmt ? fmt(v) : String(v), 9) + (v === cur ? ' ←' : '  ')).join('');
}

function reportThresholds(rows, policy, base) {
  const optimize = R.TOLERANCES[policy.optimize] != null ? policy.optimize : 'balanced';
  const curTol = R.TOLERANCES[optimize];
  const curConf = policy.confidenceThreshold;

  line('[A] 门槛扫描（改这个数到底换掉了哪几轮 —— 标定结论的读法：整段相同 = 这个数被前面的闸门挡在门外）');
  line('    ' + pad('optimize 门槛', 20) + gridCols(TOL_GRID, curTol));
  const tolStats = [];
  for (const v of TOL_GRID) {
    const rs = withTol(optimize, v, () => recount(rows, policy, base.handModel));
    // 直接分歧的**样例**：只有 baseline 那一轮本身是 L4（heuristic）时才算直接 —— 顺手记住是谁换成了谁、
    // 干的是什么活。没这一行，「0.10 与 0.15 差 344 轮」只能看出一个裸数字，看不出换人换在哪儿。
    const samples = [];
    for (let i = 0; i < rs.length && samples.length < 3; i++) {
      const b = base.rounds[i].dec, r = rs[i].dec;
      if (!b.ok || !r.ok || b.source !== 'heuristic' || b.model === r.model) continue;
      samples.push({ title: rows[i].r.title, idx: rows[i].r.idx, task: b.task, from: b.model, to: r.model });
    }
    tolStats.push({ v, s: stats(rs), diff: diffCount(base.rounds, rs), bd: diffBreakdown(base.rounds, rs), same: sameDecisions(base.rounds, rs), samples });
  }
  line('    ' + pad('作出决策的轮次', 20) + tolStats.map((x) => lpad(x.s.decided, 9) + (x.v === curTol ? ' ←' : '  ')).join(''));
  line('    ' + pad('未决（硬约束全落空）', 20) + tolStats.map((x) => lpad(x.s.undecided, 9) + (x.v === curTol ? ' ←' : '  ')).join(''));
  line('    ' + pad('抖动（会话内换模型）', 20) + tolStats.map((x) => lpad(x.s.switches, 9) + (x.v === curTol ? ' ←' : '  ')).join(''));
  line('    ' + pad('用到的模型数', 20) + tolStats.map((x) => lpad(x.s.modelCount, 9) + (x.v === curTol ? ' ←' : '  ')).join(''));
  line('    ' + pad('均值相对成本', 20) + tolStats.map((x) => lpad(num(x.s.meanCost, 3), 9) + (x.v === curTol ? ' ←' : '  ')).join(''));
  line('    ' + pad('与当前门槛差异', 20) + tolStats.map((x) => lpad(x.diff, 9) + (x.v === curTol ? ' ←' : '  ')).join(''));
  line('    ' + pad('  ↳ 其中直接分歧', 20) + tolStats.map((x) => lpad(x.bd.direct, 9) + (x.v === curTol ? ' ←' : '  ')).join(''));
  line('    ' + pad('  ↳ 其余粘性连锁', 20) + tolStats.map((x) => lpad(x.bd.cascade, 9) + (x.v === curTol ? ' ←' : '  ')).join(''));
  const sameTol = tolStats.filter((x) => x.same).map((x) => x.v);
  line('      ↳ 与当前（' + curTol + '）**逐轮完全相同**的门槛值：' +
    (sameTol.filter((v) => v !== curTol).length ? sameTol.filter((v) => v !== curTol).join(' / ') : '（无：这个数一动就换人）'));
  line('        读法：整段相同 = 这个数被前面的闸门挡在门外（改了没产品效果）；有差异时看「直接分歧」那行 ——');
  line('        那才是门槛自己的作用，「粘性连锁」是它的放大器（首轮换人 → 整段会话跟着换）。');
  // 最接近当前值的两侧各给一组样例：改门槛前要看的正是「会换成谁、换在什么活上」
  for (const nb of [tolStats.filter((x) => x.v < curTol).pop(), tolStats.find((x) => x.v > curTol)]) {
    if (!nb || !nb.samples.length) continue;
    line('        · 门槛 ' + nb.v + ' 的直接分歧样例：' + nb.samples.map((s) =>
      (R.TASK_LABELS[s.task] || s.task || '?') + ' · ' + s.from + ' → ' + s.to).join('；'));
  }

  line('');
  line('    ' + pad('confidenceThreshold', 20) + gridCols(CONF_GRID, curConf, (v) => v.toFixed(2)));
  const confStats = [];
  for (const v of CONF_GRID) {
    const rs = recount(rows, Object.assign({}, policy, { confidenceThreshold: v }), base.handModel);
    confStats.push({ v, s: stats(rs), diff: diffCount(base.rounds, rs), bd: diffBreakdown(base.rounds, rs), same: sameDecisions(base.rounds, rs) });
  }
  line('    ' + pad('作出决策的轮次', 20) + confStats.map((x) => lpad(x.s.decided, 9) + (x.v === curConf ? ' ←' : '  ')).join(''));
  line('    ' + pad('未决', 20) + confStats.map((x) => lpad(x.s.undecided, 9) + (x.v === curConf ? ' ←' : '  ')).join(''));
  line('    ' + pad('抖动（会话内换模型）', 20) + confStats.map((x) => lpad(x.s.switches, 9) + (x.v === curConf ? ' ←' : '  ')).join(''));
  line('    ' + pad('用到的模型数', 20) + confStats.map((x) => lpad(x.s.modelCount, 9) + (x.v === curConf ? ' ←' : '  ')).join(''));
  line('    ' + pad('与当前阈值差异', 20) + confStats.map((x) => lpad(x.diff, 9) + (x.v === curConf ? ' ←' : '  ')).join(''));
  line('    ' + pad('  ↳ 其中直接分歧', 20) + confStats.map((x) => lpad(x.bd.direct, 9) + (x.v === curConf ? ' ←' : '  ')).join(''));
  line('    ' + pad('  ↳ 其余粘性连锁', 20) + confStats.map((x) => lpad(x.bd.cascade, 9) + (x.v === curConf ? ' ←' : '  ')).join(''));
  const sameConf = confStats.filter((x) => x.same).map((x) => x.v);
  line('      ↳ 与当前（' + curConf + '）逐轮完全相同的阈值：' +
    (sameConf.filter((v) => v !== curConf).length ? sameConf.filter((v) => v !== curConf).join(' / ') : '（无）'));
  return { tolStats, confStats };
}

function reportTieBreak(rows, policy, base) {
  const pref = Array.isArray(policy.prefer) ? policy.prefer : [];
  const oldRounds = recount(rows, Object.assign({}, policy, { prefer: [] }), base.handModel); // 旧口径：无偏好序 → 名字定序
  const nowRounds = base.rounds;
  const diff = [];
  let tied = 0, tiedRounds = 0, heuristic = 0, direct = 0, cascade = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], dec = nowRounds[i].dec, old = oldRounds[i].dec;
    if (!dec.ok) continue;
    if (dec.source === 'heuristic') {
      heuristic++;
      const t = tierInfo(row, dec.task, policy);
      if (t && t.size > 1) { tiedRounds++; tied += t.size; }
    }
    if (old.ok === dec.ok && old.model === dec.model && old.source === dec.source) continue;
    // 差异归因按**来源**分，不按「两个模型同不同档」分：粘性轮换人也常常是同档的两个模型
    // （旧链沿用 gpt-4o-mini、新链沿用 qwen-turbo，两者同价同级），那样会把连锁误记成直接分歧。
    // 只有 `source === 'heuristic'` 的轮次是 L4 自己排出来的（rankPool 不看 last），那才是决胜键的直接作用。
    const kind = dec.source === 'heuristic' ? 'L4直接' : '粘性连锁';
    if (kind === 'L4直接') direct++; else cascade++;
    const sameTier = old.ok && R.costOf(old.model) === R.costOf(dec.model) && R.latencyOf(old.model) === R.latencyOf(dec.model);
    diff.push({ row, dec, old, tier: tierInfo(row, dec.task, policy), kind, sameTier });
  }
  line('[B] 同档决胜对拍（价目表偏好序 = 现；名字代码单元序 = 旧）');
  line('    偏好序 ' + pref.length + ' 个：' + (pref.slice(0, 8).join(' > ') || '(空：价目表没列过模型 → 与升级前逐轮相同)') +
    (pref.length > 8 ? ' …' : ''));
  line('    现口径走到 L4 择优（heuristic）的轮次 ' + heuristic + '；其中赢家出自「成本+延迟全同」并列 ≥2 的 ' + tiedRounds +
    ' 轮（' + (heuristic ? Math.round((tiedRounds / heuristic) * 100) : 0) + '%，并列共 ' + tied + ' 个次）' +
    '  ← 这一块就是「靠末位键决胜」的地盘');
  line('    旧 vs 现：' + (diff.length ? diff.length + ' 轮决策不同（L4 直接 ' + direct + ' 轮 / 粘性连锁 ' + cascade + ' 轮）'
    : '逐轮完全相同（0 轮差异：偏好序没起作用）'));
  for (const d of diff.slice(0, TOP)) {
    line('      ' + pad(cutw(d.row.r.title, 18), 20) + pad('#' + d.row.r.idx, 5) +
      pad(d.old.ok ? d.old.model : '(未决)', 24) + ' → ' + pad(d.dec.model, 24) +
      pad(d.kind, 10) + (d.sameTier ? '同档' : '跨档') + ' · 并列 ' + (d.tier ? d.tier.size : '-') + ' 个' + (d.row.hasImage ? ' · 带图' : ''));
  }
  if (diff.length > TOP) line('      … 其余 ' + (diff.length - TOP) + ' 轮略（改 --top 看全）');
  if (direct) line('    注：「L4 直接」= 那一轮自己比出来的赢家换了（同价同级，仅决胜键不同 —— P0.5-2 的直接效果，旧 = 名字的代码单元序）；');
  if (direct) line('        「粘性连锁」= 上游换了人、后面整段跟着沿用另一个模型（`sticky` 的放大器，不是决胜键本身在动）。');
  return { diff: diff.length, direct, cascade, tiedRounds, heuristic, pref };
}

// 赢家所在的那一档有多大（成本 + 延迟全同 = 没有任何实质理由区分它们）
function tierInfo(row, task, policy) {
  const feasible = row.cands.filter((c) =>
    R.visionOk(c, row.hasImage) && R.ctxOk(c, row.estTrim) &&
    (policy.maxCost == null || R.costOf(c.model) <= policy.maxCost));
  const rk = R.rankPool(feasible, task, policy);
  const top = rk.top;
  if (!top) return null;
  const same = rk.eligible.filter((x) => x.cost === top.cost && x.latency === top.latency);
  return { size: same.length, top: top.model, names: same.map((x) => x.model) };
}

function reportNonChat(base, policy) {
  const raw = base.candsUnfiltered.map((c) => c.model);
  const kept = base.cands.map((c) => c.model);
  const dropped = raw.filter((m) => kept.indexOf(m) < 0);
  const byMarker = {};
  for (const m of dropped) {
    const k = R.nonChatMarker(m) || '(未知标记)';
    byMarker[k] = (byMarker[k] || 0) + 1;
  }
  line('[C] 非对话模型');
  line('    [C1] 池子 ' + raw.length + ' 个 → 进池 ' + kept.length + ' 个（剔掉 ' + dropped.length + ' 个）' +
    (dropped.length ? '；按标记：' + Object.keys(byMarker).sort((a, b) => byMarker[b] - byMarker[a]).slice(0, 8)
      .map((k) => k + '×' + byMarker[k]).join(' · ') : ''));
  if (dropped.length && !QUIET) {
    line('         例：' + dropped.slice(0, 6).map((m) => cut(m, 24)).join(' · '));
  }
  // [C2] 不筛会怎样：**用未过滤池跑一遍**（模拟 P0.5-1 之前），看聊天请求会被发给谁
  const unfilteredRows = base.rows.map((x) => Object.assign({}, x, { cands: x.candsUnfiltered }));
  const rs = recount(unfilteredRows, policy, base.handModel);
  const bad = {};
  for (const x of rs) {
    if (!x.dec.ok) continue;
    const mk = R.nonChatMarker(x.dec.model);
    if (mk) bad[x.dec.model] = (bad[x.dec.model] || 0) + 1;
  }
  const badList = Object.keys(bad).sort((a, b) => bad[b] - bad[a]);
  const badRounds = badList.reduce((s, k) => s + bad[k], 0);
  line('    [C2] 不筛会怎样（拿**未过滤**池重放一遍 = 模拟 P0.5-1 之前）：' +
    (badRounds ? badRounds + ' 轮会把聊天请求发给非对话模型 —— ' +
      badList.slice(0, 5).map((m) => m + ' ' + bad[m] + ' 轮').join(' / ') +
      '（真发出去 = chat/completions 直接报错）' : '0 轮（本池里非对话模型没有胜出）'));
  if (badRounds) line('         ↳ 这 ' + badRounds + ' 轮就是 P0.5-1（进池前先 filterChatModels）的实物价值；' +
    '删掉那道筛子会立刻退回这里。');
  // [C3] 告警：名字认不出（落 default）却真被选中 —— 过滤器的残余风险
  const sel = {};
  for (const x of base.rounds) {
    if (!x.dec.ok) continue;
    if (R.nonChatMarker(x.dec.model)) continue; // 已被筛/被声明放行的手选模型，另说
    if (R.familyNameOf(x.dec.model) !== 'default') continue;
    sel[x.dec.model] = (sel[x.dec.model] || 0) + 1;
  }
  const selList = Object.keys(sel).sort((a, b) => sel[b] - sel[a]);
  line('    [C3] 名字认不出（default 家族）却**真会被选中**的模型：' +
    (selList.length ? selList.slice(0, 6).map((m) => m + '(' + sel[m] + '轮)').join(' · ') : '（无）'));
  if (selList.length) {
    line('         ⚠ 按名字猜的能力表认不出它们 ⇒ 两条风险同时存在：① 若它其实是生成类（tts/图像/嵌入），');
    line('           过滤器也认不出（同样靠名字），选中一次就是请求直接报错；② 若它是新旗舰，能力被按 default（0.30/0.55）');
    line('           低估 ⇒ 会被更便宜的老模型挤掉。认得出是生成类的，把标记补进 router.NON_CHAT_MARKERS（test-router 组 11 是它的护栏）。');
  }
  return { pool: raw.length, kept: kept.length, dropped: dropped.length, badRounds, badList, selList, sel };
}

function reportOverBudget(ctx, base) {
  const pick = maxBudgetPick(ctx, base.cands);
  const budget = pick.budget;
  const rows = base.rows;
  let deadOld = 0, saved = 0, over = 0;
  const overRows = [];
  for (const x of rows) {
    const oldDead = x.estFull > budget; // 旧口径（全量）判死
    const nowDead = x.estTrim > budget; // 入榜门槛 = 「首轮 + 最近 3 轮」这把尺仍装不下
    if (oldDead) deadOld++;
    if (oldDead && !nowDead) saved++;
    if (!nowDead) continue;
    over++;
    // ⚠ 入榜 ≠ 真会超窗发出去。旧版这里只比 estTrim 就写「会被截断后照旧发出去」，
    // 漏掉了产品的**第二级退路**（truncateHistory 里的 droppedFirstRound：丢掉第一轮后可能就装下了）。
    // 现在改成调**真函数**（同一份数组 appMsgs、同一把窗口尺 pick.model）逐轮裁决 —— 「一间屋一把尺」。
    const gated = x.selfEst > budget; // 单轮闸门先拦下，根本走不到截断
    const tr = gated ? null : ctx.truncateHistory(x.appMsgs, pick.model);
    const kind = gated ? '单轮闸门会拦'
      : (tr.overBudget ? '真超窗（服务端可能拒收）'
        : (tr.droppedFirstRound ? '丢首轮救回' : '仅精简即装下'));
    overRows.push({
      x, budget,
      overBy: x.estTrim - budget,
      realOverBy: tr ? tr.overBy : null,
      droppedFirst: tr ? tr.droppedFirstRound === true : false,
      removedRounds: tr ? tr.removedRounds : null,
      kind,
    });
  }
  const count = (k) => overRows.filter((o) => o.kind === k).length;
  const nReal = count('真超窗（服务端可能拒收）'), nDrop = count('丢首轮救回'), nGate = count('单轮闸门会拦');
  line('[D] 路由器视角装不下（「首轮 + 最近 3 轮」都超）—— 但**入榜 ≠ 真会超窗发出去**：');
  line('    下面用真 truncateHistory（同一函数、同一把窗口尺）逐轮裁决，落到三档；「单轮闸门会拦」那档根本走不到截断。');
  line('    最大可用预算（池里窗口最大的候选）' + group(budget) + ' tokens · 裁决窗口按它取（' + (pick.model || '—') + '）');
  line('    旧口径（未裁剪全量）判死 ' + deadOld + ' 轮 → 其中 **' + saved + ' 轮被 P0.5-3 救回**、' +
    '**' + over + ' 轮进 [D]**（真截断裁决 → 真超窗 ' + nReal + ' · 丢首轮救回 ' + nDrop + ' · 单轮闸门会拦 ' + nGate + '）');
  if (!overRows.length) { line('    （本 store 没有这一种轮次）'); return { budget, deadOld, saved, over, overRows, realOver: 0, savedByDropFirst: 0, gated: 0 }; }
  line('    ' + pad('会话', 20) + pad('轮', 5) + lpad('精简后', 10) + lpad('全量', 12) + lpad('单轮', 10) + lpad('溢出', 9) + '  真截断裁决 / 开头');
  overRows.sort((a, b) => b.overBy - a.overBy);
  for (const o of overRows.slice(0, TOP)) {
    line('    ' + pad(cutw(o.x.r.title, 18), 20) + pad('#' + o.x.r.idx, 5) +
      lpad(group(o.x.estTrim), 10) + lpad(group(o.x.estFull), 12) + lpad(group(o.x.selfEst), 10) + lpad(group(o.overBy), 9) +
      '  ' + o.kind + (o.droppedFirst ? '（省 ' + o.removedRounds + ' 轮，含第一轮）' : '') +
      (o.x.hasImage ? ' · 带图' : '') + ' · ' + cutw(o.x.text, 30));
  }
  if (overRows.length > TOP) line('    … 其余 ' + (overRows.length - TOP) + ' 轮略（改 --top 看全）');
  line('    注：真超窗这一档既不报错也不静默丢内容 —— 它会照旧把超预算的历史发出去（服务端可能整条拒收）；');
  line('        自 2026-09-16（9cedddf）起界面上会挂提示条说清楚（hasContextNotice / contextNoticeText），');
  line('        但**尚未阻止发送**。✓ 已复核（2026-09-20）：overBudget === true ⇒ hasContextNotice 为真 ⇒');
  line('        提示条挂得上、文案含「仍装不下 / 可能被服务端拒收」（真函数实例见 test-context-guard 组 12）。');
  line('        所以 P0.5-3 的欠账只剩一条取舍：要不要在本地连这一种也拦下（拦 = 用户拿不到回复；不拦 = 可能被整条拒收）。');
  return { budget, deadOld, saved, over, overRows, realOver: nReal, savedByDropFirst: nDrop, gated: nGate };
}

/* ---------------- 校准系数：用历史真实 usage 反推（可选项，默认仍是 1） ---------------- */
function suggestCal(ctx, store, prov, pool, cal) {
  setSandbox(ctx, store, prov, pool, cal);
  const ratios = [];
  for (const s of (Array.isArray(store.sessions) ? store.sessions : [])) {
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    for (let i = 1; i < msgs.length; i++) {
      const ai = msgs[i], usr = msgs[i - 1];
      if (!ai || ai.role !== 'assistant' || !usr || usr.role !== 'user') continue;
      if (ai.tool_calls && ai.tool_calls.length) continue;   // 工具轮：usage 与「一轮一请求」对不上
      const used = Number(ai.usage && ai.usage.prompt_tokens);
      if (!used || !ai.model) continue;
      const hist = msgs.slice(0, i - 1).concat([usr]);       // 那一轮真发出去的历史（含本轮 user）
      const est = ctx.routeEstTokens(msgs.slice(0, i - 1), usr.content);
      if (est > 0) ratios.push(used / est);
    }
  }
  if (ratios.length < 3) return { n: ratios.length, median: null };
  ratios.sort((a, b) => a - b);
  return { n: ratios.length, median: ratios[Math.floor(ratios.length / 2)] };
}

/* ---------------- 主流程 ---------------- */
(async function main() {
  const t0 = Date.now();
  const store = loadStore();
  const settings = store.settings || {};
  const providers = (Array.isArray(settings.providers) ? settings.providers : [])
    .filter((p) => p && p.id && p.baseUrl !== undefined);

  // 选线：--provider 支持 id / 名字子串 / 1 起序号
  let chosen = providers;
  if (PROV_FILTER !== '') {
    const f = String(PROV_FILTER).toLowerCase();
    const idx = parseInt(f, 10);
    chosen = providers.filter((p, i) =>
      String(p.id).toLowerCase() === f || String(p.name || '').toLowerCase().includes(f) || (Number.isInteger(idx) && idx === i + 1));
  }
  if (!chosen.length) {
    console.error('[FAIL] 没有可复算的接口（--provider 没匹配上，或设置里没有 Provider）');
    process.exit(2);
  }

  const ctx = makeSandbox();
  const calAuto = CAL_OPT === 'auto';
  const calFixed = calAuto ? 1 : Number(CAL_OPT);
  if (!calAuto && (!isFinite(calFixed) || calFixed <= 0)) { console.error('[FAIL] --cal 只能是正数或 auto'); process.exit(3); }

  line('');
  hr('═');
  line('⚡ 选型标定复算（只读）· ' + new Date().toISOString());
  line('store    ' + STORE_PATH + '（version ' + (store.version == null ? '?' : store.version) + '，' + (Array.isArray(store.sessions) ? store.sessions.length : 0) + ' 会话）');
  line('接口     ' + chosen.length + ' 条' + (PROV_FILTER === '' ? '（全部）' : '（--provider ' + PROV_FILTER + '）'));
  const ar = settings.autoRoute || {};
  // 反推校准系数：**固定按 cal=1 反推**（比值 = 真实 usage ÷ 本地估算，估算必须是 cal=1 那份才有意义）
  const cf = suggestCal(ctx, store, chosen[0], [], 1);
  const calShow = calAuto && cf.median != null ? num(cf.median, 2) + '（--cal auto：历史反推中位比值）' : String(calFixed);
  line('真机设置 ⚡ autoRoute.enabled=' + (ar.enabled === true ? 'true' : 'false') + '（本工具**一律假设开着**复算 = 反事实：' +
    (ar.enabled === true ? '真机也开着' : '真机没开过，⚡ 上线至今零真日志') + '）' +
    ' · debugMode=' + (settings.debugMode === true ? 'true' : 'false') +
    ' · contextWindow override=' + (settings.contextWindow == null ? '无' : settings.contextWindow));
  line('校准系数 ctxCalibration=' + calShow +
    '（真应用按 usage 自适应 clamp 0.5~3 —— 这是最大不确定项；历史 ' + cf.n + ' 轮有真实 usage，' +
    (cf.median != null ? '反推中位比值 ' + num(cf.median, 2) : '不足 3 轮，反推不出') + '）');
  line('成本口径 家族代理值（cheap 0.08 / default 0.30 / strong 0.45 / reason 0.85 / frontier 1.00）—— 价目表真单价不参与选型');
  line('只读保证 不写 store.json / 不写日志 / 不发 chat/completions；联网只会 GET /models');

  const alerts = [];
  const results = [];
  for (const prov of chosen) {
    const poolAcq = await acquirePool(prov, store);
    line('');
    hr('─');
    line('接口  ' + (prov.name || '(无名)') + '（' + prov.id + '）  ' + String(prov.baseUrl || '(无 baseUrl)').replace(/\?.*$/, ''));
    line('手选  ' + (prov.model || '(未设)') + '    候选池来源：' + poolAcq.source);
    if (poolAcq.note) line('      ' + poolAcq.note);
    if (!poolAcq.models.length) {
      line('  ⚠ 这条线没有可用候选池 → 未复算');
      alerts.push('接口「' + (prov.name || prov.id) + '」没有可用候选池（/models 拉不到、价目表也空）→ 该线未复算');
      continue;
    }
    const calUse = calAuto && cf.median != null ? cf.median : calFixed;
    const base = buildRounds(ctx, store, prov, poolAcq.models, calUse);
    if (!base.rows.length) { line('  （这个 store 里没有 user 消息 → 无可复算的轮次）'); continue; }
    const policy = auditPolicy(store);
    const rounds = recount(base.rows, policy, base.handModel);
    base.rounds = rounds;
    const st = stats(rounds);
    const budget = maxBudget(ctx, base.cands);

    line('轮次  ' + base.roundCount + ' 轮 / ' + base.sessions + ' 会话（回放顺序：' +
      (base.orderedByTs ? 'createdAt 全局时间序，lastRoute 全局串行 —— 同 app' : '**历史缺 createdAt** → 退回会话序 + 消息原序') + '）');
    line('池子  ' + base.candsUnfiltered.length + ' 个 → 进池 ' + base.cands.length +
      ' 个 · 窗口预算 ' + group(budget) + ' tokens');
    line('策略  optimize=' + policy.optimize + '（门槛 ' + R.TOLERANCES[policy.optimize] + '） · sticky=' +
      (policy.sticky !== false ? '开' : '关') + ' · confidenceThreshold=' + policy.confidenceThreshold +
      ' · 规则 ' + ((policy.rules || []).length) + ' 条 · 偏好序 ' + ((policy.prefer || []).length) + ' 个');
    line('结果  作出决策 ' + st.decided + ' 轮 / 未决 ' + st.undecided + ' 轮（' +
      Math.round((st.undecided / base.roundCount) * 100) + '%） · 抖动 ' + st.switches +
      ' 次 · 用到 ' + st.modelCount + ' 个模型 · 均值相对成本 ' + num(st.meanCost, 3) +
      '（来源：' + Object.keys(st.bySource).sort().map((k) => k + ' ' + st.bySource[k]).join(' / ') + '）');
    line('');

    // --quiet 只静音这两张表的**打印**：表照样算（--json 的机读结果要完整），只是不刷屏
    MUTE = QUIET;
    const th = reportThresholds(base.rows, policy, base);
    line('');
    const tie = reportTieBreak(base.rows, policy, base);
    MUTE = false;
    line('');
    const nc = reportNonChat(base, policy);
    line('');
    const ov = reportOverBudget(ctx, base);

    if (nc.selList.length) {
      alerts.push('接口「' + (prov.name || prov.id) + '」：' + nc.selList.length + ' 个 default 家族（名字认不出）的模型真被选中：' +
        nc.selList.slice(0, 4).join(' / '));
    }
    results.push({ prov: { id: prov.id, name: prov.name || '', baseUrl: String(prov.baseUrl || '').replace(/\?.*$/, '') },
      poolSource: poolAcq.source, pool: base.candsUnfiltered.length, kept: base.cands.length,
      rounds: base.roundCount, sessions: base.sessions, budget, cal: calUse,
      result: st, thresholdSweep: th, tiebreak: tie, nonChat: nc, overBudget: { budget: ov.budget, deadOld: ov.deadOld, saved: ov.saved, over: ov.over, realOver: ov.realOver, savedByDropFirst: ov.savedByDropFirst, gated: ov.gated } });
  }

  line('');
  hr('═');
  line('告警   ' + (alerts.length ? alerts.length + ' 条' : '无'));
  for (const a of alerts) line('  ⚠ ' + a);
  if (!alerts.length) line('  （无「名字认不出的模型真被选中」、无「某条线没算成」）');
  line('用时   ' + ((Date.now() - t0) / 1000).toFixed(1) + 's' + (alerts.length ? '' : ' · 退出码 0'));

  if (JSON_OUT && typeof JSON_OUT === 'string') {
    const out = { generatedAt: new Date().toISOString(), store: STORE_PATH, cal: calFixed, calAutoSuggested: cf.median, alerts, results };
    fs.writeFileSync(JSON_OUT, JSON.stringify(out, null, 2), 'utf8');
    line('机读结果已写：' + JSON_OUT);
  }
  process.exit(alerts.length ? 1 : 0);
})().catch((e) => {
  console.error('[FAIL] ' + (e && e.stack ? e.stack : e));
  process.exit(2);
});
