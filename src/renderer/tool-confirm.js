/* tool-confirm.js — 工具确认条一族（2026-11-21 拆 app.js 第十一刀整体搬入）
 *
 * 本模块 = 「AI 想在这台电脑上动手，先问人」的那道界面闸门：确认条渲染 / 单项决策 /
 * 批量提交 / 统一释放 / 执行进度条 / 看门狗 / 渲染安全边界 / 会话级信任的撤销，
 * 以及它依赖的四份判定（只读表、写类表、自身源码树闸门、敏感只读）。论证随实现搬入
 * （原注释一字未删），要点：
 * · decision 三态 null/true/false，**唯一归一点**在 renderToolConfirmBar（undefined→null）；
 *   「它在等你点」的判据是 stillUndecided（null 或 undefined），不能只认 null ——
 *   后台到达的调用不走渲染归一，三处判据（侧栏 needs-you / 切回补弹 / 看门狗）会集体装瞎
 *   （2026-09-19 实锤事故）；decision===false 是已拒绝不是未决，判据不能写 !t.decision；
 * · 只读免确认、敏感只读降级为需确认（判定真源 src/shared/sensitive.js，主进程下发的那一位
 *   优先）、write/edit 会话级信任（run_command 永远每次问）；
 * · 自身源码树闸门：工作目录/资料目录落在应用自己的源码树里时信任**有意不生效**（那是唯一
 *   一条「AI 改自己正在跑的代码」的路，热加载会把改动送进正在用的实例）——这是减风险闸门
 *   不是沙箱，真拦阻在确认条上的人；算不出根时宁可收紧，不许静默消失（陷阱 53）；
 * · 全部已决（纯只读/信任批次）→ 直接提交不入 DOM：确认条闪一帧又消失比不闪更糟；
 * · 释放（clearToolConfirmUI）在**任何**流结束/切会话路径都必须走到：输入锁残留曾跟着用户
 *   跨会话；keepPending=true 只摘 DOM 保留待决 —— 主进程暂停点还在等，清掉待决 = 停不掉的僵尸流；
 * · toolRespond 抛错也必须释放（确认条卡死比丢一次工具结果严重）；
 * · 渲染安全边界（renderToolConfirmBarSafely）：TDZ 回归曾让条子没插进 DOM + 先锁的输入区
 *   没人解锁 + 零提示 —— 兜底三件事（异常画到消息上 / 落 msg.error / 按拒绝提交收尾），
 *   finally 无条件解锁（看门狗救不了「条子压根没进 DOM」：它开头 if(!bar) return）；
 * · 看门狗每帧清孤儿条：确认条只允许活在「存在未决项」期间，进度条只允许活在「真有在执行的
 *   调用」期间；
 * · 撤销信任只回退 byTrustRule 自动放行的项，用户手点过的决定不动（否则条上留着谁也不认的
 *   「✓ 已允许」）；自身源码目录里不落 trustEdits 标记（记一个永不兑现的「已信任」是撒谎）。
 *
 * 接缝（陷阱 93/94/95 三件套）：
 * · app.js 侧 Object.assign(globalThis, …) 挂函数别名（onToolCall/finalizeStream/switchSession/
 *   tick 等 20+ 调用点不动）；两张表走顶层 const 别名（同 SMOOTH_PACE 先例）；
 * · state.streaming 是 getter（当前视图那条流）、state.sessions/settings 活引用，经 configure 喂；
 * · disableInput / scheduleSave / showToast / flashAttention / escapeHtml 碰 app.js 真源，
 *   走箭头别名层；window.api 两通道（toolRespond/flashAttention）包成依赖保持可测；
 * · window.SanchoSensitive 经 sensitive() 依赖喂（vm 沙箱里 window 桩到不了模块闭包）；
 *   location 经 configure 喂（appSourceRoot 从本页 URL 反推源码根，纯 node 沙箱没有 location）；
 * · document 经 configure 喂引用 + typeof 守卫（陷阱 95）。
 * 加载：index.html 里 <script src="tool-confirm.js"> 在 app.js **之前**（同 Composer 先例）；
 * node 侧 require 得到同一个 factory 产物。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ToolConfirm = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 只读工具（免确认）。check_syntax（安全批次第 3 步）只解析不执行（node --check），
  // 路径走主进程同一套双根校验 + doctype 闸门 —— 与 read_file 同性质，进这张表。
  // ⚠ run_tests 刻意**不**进：它起子进程跑测试（归 runCommands 权限），每次确认。
  const READONLY_TOOLS = new Set(['read_file', 'list_dir', 'search_text', 'check_syntax']);
  // git（安全批次批②）：按 op 分 —— status/diff/log/show 只读免确认；add/commit 写 .git，每次确认
  //（不进 WRITE_TOOLS：会话级写信任只覆盖 write/edit 两个文件工具，git commit 不在信任范围内）。
  // op 读不出（脏参数/老载荷）→ 按需确认处理（宁可多问，方向是安全的）。
  const GIT_READONLY_OPS = new Set(['status', 'diff', 'log', 'show']);
  function isReadonlyCall(name, rawArgs) {
    if (READONLY_TOOLS.has(name)) return true;
    if (name === 'git') {
      try {
        const a = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {});
        return GIT_READONLY_OPS.has(String(a.op || '').trim().toLowerCase());
      } catch { return false; }
    }
    return false;
  }
  // 写类工具（会话级信任只覆盖这两个；run_command 永远每次问）
  const WRITE_TOOLS = new Set(['write_file', 'edit_file']);
  // run_script（安全批次批③）：会话级**内容哈希**记忆 —— 批准过的逐字节相同脚本免问。
  // 与 WRITE_TOOLS 的「同类信任」不同：这里信任的是**这一份脚本**（lang+code+args 的 sha256），
  // 改一个字节哈希就变、重新问。判定权威在主进程（annotateScriptApprovals 随 chat:tool-call
  // 下发 scriptApprovals，同 sensitiveReads 先例）；自身源码树闸门照样压住（ownRepoSrc）。
  const TRUSTED_SCRIPTS_CAP = 64; // 与 tools.js 同值（FIFO 上限；两份各写一处是 UMD 边界，测试钉同值）
  function scriptHashOf(args) {
    const a = args || {};
    const lang = String(a.lang == null ? '' : a.lang).trim().toLowerCase();
    const code = String(a.code == null ? '' : a.code);
    const argv = Array.isArray(a.args) ? a.args.map((x) => String(x == null ? '' : x)) : [];
    const text = lang + '\0' + code + '\0' + JSON.stringify(argv);
    // 渲染层没有 node:crypto —— 用同步 SHA-256 纯实现（下方 sha256Hex）。
    return sha256Hex(text);
  }
  // 记忆命中判定：只认主进程下发的那一位（st.scriptApprovals[tc.id]）。
  // 载荷缺席（老主进程/单测桩）→ 不标记 = 按需确认（方向安全，同 sensitiveReadOf 回落取向）。
  function scriptApprovedOf(st, tc) {
    try {
      const m = st && st.scriptApprovals;
      return !!(m && tc && tc.id && m[tc.id] === true);
    } catch { return false; }
  }
  // 批准后记进会话（sess.trustedScripts，随会话落盘；FIFO 上限）。返回是否真加了新条目。
  function rememberScript(sess, args) {
    if (!sess) return false;
    const h = scriptHashOf(args);
    if (!Array.isArray(sess.trustedScripts)) sess.trustedScripts = [];
    if (sess.trustedScripts.includes(h)) return false;
    sess.trustedScripts.push(h);
    while (sess.trustedScripts.length > TRUSTED_SCRIPTS_CAP) sess.trustedScripts.shift();
    return true;
  }
  /* 同步 SHA-256（纯 JS，无依赖）：只给 scriptHashOf 用。
     为什么不用 crypto.subtle：它是异步的，而确认条渲染是同步路径（decision 归一在 forEach 里），
     等一个 Promise 会把「全已决直接提交」的时序打散。脚本哈希不是安全边界（真判定在主进程
     用 node:crypto 算同一份），这里只求**与主进程逐字节同值** —— 标准 SHA-256，实现可对照。 */
  function sha256Hex(ascii) {
    // 输入按 UTF-8 编码（脚本里可能有中文）
    const bytes = [];
    for (let i = 0; i < ascii.length; i++) {
      let c = ascii.charCodeAt(i);
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) { bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f)); }
      else if (c < 0xd800 || c >= 0xe000) { bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f)); }
      else { // 代理对
        i++;
        c = 0x10000 + (((c & 0x3ff) << 10) | (ascii.charCodeAt(i) & 0x3ff));
        bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    const K = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
    let H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const l = bytes.length;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    const bitLen = l * 8;
    // 64 位大端长度（脚本远小于 2^32 位，高 32 位按 0 处理足够；仍写全 8 字节保持标准形状）
    // ⚠ 字节序（两版都错过，test-tool-confirm [11] 与主进程 node:crypto 对照当场抓住）：
    //   大端 = 高字节先 push。循环 i=7→0 倒着走，所以 i=7 该是最高字节、i=0 是最低字节（>>>0，最后 push）
    //   → 移位量就是 i*8。第一版 (3-i)、第二版 (7-i) 都把低 4 字节写成了小端 —— 且 JS 的 >>>
    //   移位量按 mod 32 算（>>>32 等于 >>>0），(7-i) 在 i=3 时移位 32 悄悄变 0，错得毫无声响。
    for (let i = 7; i >= 0; i--) bytes.push(i >= 4 ? 0 : (bitLen >>> (i * 8)) & 0xff);
    const rr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < bytes.length; off += 64) {
      const w = new Array(64);
      for (let i = 0; i < 16; i++) w[i] = (bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3];
      for (let i = 16; i < 64; i++) {
        const s0 = rr(w[i - 15], 7) ^ rr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        const s1 = rr(w[i - 2], 17) ^ rr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const S1 = rr(e, 6) ^ rr(e, 11) ^ rr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
        const S0 = rr(a, 2) ^ rr(a, 13) ^ rr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H = [(H[0] + a) | 0, (H[1] + b) | 0, (H[2] + c) | 0, (H[3] + d) | 0, (H[4] + e) | 0, (H[5] + f) | 0, (H[6] + g) | 0, (H[7] + h) | 0];
    }
    return H.map((x) => ('00000000' + (x >>> 0).toString(16)).slice(-8)).join('');
  }

  let doc = typeof document !== 'undefined' ? document : null;
  let loc = typeof location !== 'undefined' ? location : null;
  let streaming = () => null;
  let sessions = () => [];
  let settings = () => null;
  let sensitive = () => null;
  let disableInput = () => {};
  let scheduleSave = () => {};
  let showToast = () => {};
  let flashAttention = () => {};
  let escapeHtml = (s) => String(s == null ? '' : s);
  let toolRespond = () => {};
  // 说人话翻译层（2026-12，tool-human.js）：经 configure 喂引用（vm 沙箱里 window 桩
  // 到不了模块闭包，陷阱 95 同款）。没喂 → 回落旧的「工具名 + 键值参数」显示，
  // 不许因为翻译层缺席把确认条整条干掉（与 sensitiveReadOf 同一条回落方向）。
  let human = null;
  // 即席脚本判据（安全批次第 3 步升格为默认拒+豁免，doctype-guard.adhocScriptOf）：经 configure 喂引用
  // （陷阱 95 同款：vm 沙箱里 window 桩到不了模块闭包）。没喂 → 不画警示行，其余照旧。
  let adhocOf = null;
  function configure(deps) {
    if (!deps) return;
    const setters = {
      document: (v) => (doc = v), location: (v) => (loc = v),
      streaming: (v) => (streaming = v), sessions: (v) => (sessions = v), settings: (v) => (settings = v),
      sensitive: (v) => (sensitive = v),
      disableInput: (v) => (disableInput = v), scheduleSave: (v) => (scheduleSave = v),
      showToast: (v) => (showToast = v), flashAttention: (v) => (flashAttention = v),
      escapeHtml: (v) => (escapeHtml = v), toolRespond: (v) => (toolRespond = v),
      human: (v) => (human = v),
      adhocOf: (v) => (adhocOf = v),
    };
    for (const k of Object.keys(deps)) if (setters[k]) setters[k](deps[k]);
  }

  /* ---------- 应用自身源码树闸门 ----------
     要挡的是什么：会话级信任（「允许过一次写类工具 → 本会话同类免问」）恰好落在唯一一条
     「AI 改自己正在跑的代码」的路上 —— 工作目录设成这个仓库时（形如
     C:\Users\<user>\Desktop\sancho），write/edit 能改 src/ 下任何文件，而 app.isPackaged=false 时
     主进程的改动会被热加载进**正在运行的那个实例**：写错一行，坏的是用户此刻正在用的软件。
     那条路上会话级信任是唯一的自动放行，所以在它上面把信任压住，逐次问。
     边界（诚实说明，别当安全边界用）：这是**减风险闸门**，不是沙箱 —— 边界在主进程的
     validatePath（越界/软链由它拒）。软链、8.3 短名、junction 绕过这里都做得到；这里只负责
     「别让一路自动放行直接落到自己的源码上」，真拦阻在确认条上的人。
     为什么在渲染层算：工作目录是渲染层手里的设置值（state.settings.workspace），源码根能从
     本页 URL 反推 —— 两样都在手边，不必为一道闸门再加一条 IPC 通道。 */
  function appSourceRoot() {
    try {
      if (!loc || loc.protocol !== 'file:') return '';
      let p = decodeURIComponent(loc.pathname || '');
      if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1); // file:///C:/… 的 pathname 是 /C:/… → 去掉前导斜杠
      p = p.replace(/\\/g, '/');
      const i = p.lastIndexOf('/src/renderer/');
      if (i > 0) return p.slice(0, i);
      // 兜底：本页不在 <root>/src/renderer/ 下（布局变了）时**宁可收紧**，退成「往上三层」。
      // 反过来的失败方向（算不出根 → 闸门静默消失）绝不能接受：那会在没人知道的情况下把它
      // 变成死代码 —— 与「静默失败会被当成开关坏了」是同一条纪律（陷阱 53）。
      const seg = p.split('/');
      return seg.length > 3 ? seg.slice(0, -3).join('/') : '';
    } catch { return ''; }
  }

  // 比较用归一：统一分隔符、去尾斜杠、去 file:// 带出的前导斜杠、不分大小写
  // （Windows 路径不区分大小写；大小写不敏感只会**多问**几次，方向是安全的）
  function normPathForCompare(p) {
    let s = String(p || '').trim().replace(/\\/g, '/');
    if (/^\/[A-Za-z]:/.test(s)) s = s.slice(1);
    return s.replace(/\/+$/, '').toLowerCase();
  }

  // 某个目录是否落在应用自己的源码树里（等于根、或是根的子孙 —— test/ 也算：那里面是 e2e 夹具，
  // 改夹具等于改「验什么算通过」，与改源码是同一类事）
  function workspaceInsideAppSource(ws) {
    const root = normPathForCompare(appSourceRoot());
    const w = normPathForCompare(ws);
    if (!root || !w) return false;
    return w === root || w.startsWith(root + '/');
  }

  /* 自身源码树闸门在批次 36 就多了一个要问的对象：**任何一个可写根**落在源码树里吗？
     只按工作目录判会漏掉资料目录 —— 用户把资料目录指进仓库，那条路上写工具就能改 src/，
     而会话级信任在资料目录这一根上照样生效（= 一路自动放行直接落到正在跑的代码上，
     正是这道闸门存在的理由）。判据按**根**、不按被写的那个文件（见 CODEMAP 里那条「别改成
     按被写的文件判」：那是把精确判据换成近似，还会丢掉 test/ 那边）。 */
  function rootsInsideAppSource(st) {
    const s = st || {};
    return workspaceInsideAppSource(s.workspace) || workspaceInsideAppSource(s.materialsDir);
  }

  /* 敏感只读（隐私批次 8 起，批次 31 收口）：**判定真源只有一份** src/shared/sensitive.js
     （UMD：主进程 require，渲染层 <script> 取到 window.SanchoSensitive），这里不再自己写一套正则。
     为什么：read_file / list_dir / search_text **免确认**自动执行，而它们的结果会原样进请求体发给模型服务。
     工作目录设成仓库或家目录时（很常见），`.env`、`*.pem`、`id_rsa`、`.git/config`（remote URL 里可能带
     token）、`.aws/credentials` 就跟着工具循环出了网。validatePath 只保证「不越界」，它不区分「越界」与
     「敏感」。这里**只降级、不禁止**（用户确实可能想看 .env，那就点一下允许），也**不接** write/edit 的
     会话级信任（那信任的是「本会话允许写」，不是「允许外发」—— 两件事）。
     三个「为什么这么写」：
       · 判定权威在**主进程**：渲染层在威胁模型里不算可信（模型输出、会话标题都会流进 DOM）。主进程按同一份
         表算出结论、随 chat:tool-call 以 `sensitiveReads`（按 tool_call_id 索引，形状与 redirectWarnings
         一致）下发，本页**只认这一位**；
       · 那一位没到（老版本主进程 / 单测桩）时退回本页 <script> 进来的 `window.SanchoSensitive`，仍走同一份
         表；两样都没有（纯 node 沙箱）→ 不标记；
       · 判定坏掉不许把确认条整条干掉：整块 try/catch，异常一律当「不标记」—— 与 chat-service 的
         `sensitiveReadsOf` 同一条回落方向（退回「不标记」= 与升级前逐条相同）。 */
  function sensitiveReadOf(st, tc) {
    try {
      const id = tc && tc.id;
      const m = st && st.sensitiveReads;
      if (m && id && Object.prototype.hasOwnProperty.call(m, id)) return !!m[id];
      const S = sensitive();
      if (S && typeof S.looksSensitiveArgs === 'function') {
        return !!S.looksSensitiveArgs(tc && tc.function && tc.function.arguments);
      }
    } catch { /* 见上：退回「不标记」 */ }
    return false;
  }

  // 「这个调用还没被决定」的唯一判据（decision: null 未决 / true 允许 / false 拒绝）。
  // 为什么不直接写 `=== null`：工具调用在**后台**到达时（用户此刻正看着别的会话）根本不走
  // renderToolConfirmBar —— 那是唯一把 decision 从 undefined 归一成 null 的地方 —— 于是那几项停在
  // undefined 上。而「它在等你点」的三个判据（侧栏 needs-you / 切回来补弹确认条 / 看门狗）若只认 null，
  // 就会对这条流集体装瞎：侧栏照样写「正在生成」、切回去不补弹确认条、看门狗每帧把孤儿条清掉 ——
  // 屏上只剩一段不动的思考 + 一张工具卡，与「已经跑完」在画面上几乎一样（2026-09-19 实锤事故）。
  // 注意 `decision === false` 是「已拒绝」不是「未决」，所以判据不能写成 `!t.decision`。
  // onToolCall 现在也会在源头补 null（见那里注释），这里再兜一层 undefined 是为了不依赖那一步。
  function stillUndecided(tc) {
    return tc.decision === null || tc.decision === undefined;
  }

  // 工具执行进度条（批次 14）：确认条一提交就撤、结果最后一批才到，中间那段本来完全静默。
  // 主进程每开始一个调用推一条 chat:tool-run，这里照它更新一行 —— 与确认条同一套外形（同一件事的第三阶段）。
  // 只活在「本条流真有在执行的调用」期间：结果到达、收尾、或留在 DOM 里没人认领，都由
  // clearToolRunUI 与 confirmBarWatchdog 收口（孤儿条每帧清除，与确认条同一条纪律）。
  function renderToolRunBar(st) {
    const r = st && st.toolRun;
    const row = doc.querySelector('#composer-row');
    if (!r || !row) return;
    let bar = doc.querySelector('.tool-run-bar');
    if (!bar) {
      bar = doc.createElement('div');
      bar.className = 'tool-run-bar';
      const head = doc.createElement('div');
      head.className = 'tool-card-head';
      // 圆点是活体指示：静止的一行字与「卡死」在屏幕上没有区别
      head.innerHTML = '<span class="run-dot"></span><span class="tc-sum"></span>';
      bar.appendChild(head);
      row.parentNode.insertBefore(bar, row);
    }
    // 两态措辞：真在跑 vs 你拒了。拒了也占本轮一个位次 —— 不显示就会让编号跳号
    const tail = r.approve === false ? '（已拒绝，跳过）' : '执行中…';
    // 活体信号（2026-12「一半天不动」）：长命令/测试收齐才回，一行静止的「执行中…」与卡死
    // 在屏幕上没有区别。chat:tool-progress 每 2s 把已运行秒数/输出字节数并进 st.toolRun ——
    // 有 elapsedMs 就画出来（秒数在走 = 真在跑）；没有（老主进程/短命令）保持原措辞。
    let live = '';
    if (r.approve !== false && typeof r.elapsedMs === 'number' && r.elapsedMs >= 0) {
      const secs = Math.floor(r.elapsedMs / 1000);
      const kb = Math.round(((r.outBytes || 0) + (r.errBytes || 0)) / 1024);
      live = `已运行 ${secs}s` + (kb > 0 ? ` · 已收到输出 ${kb} KB` : ' · 暂无输出（命令可能收齐才回）');
    }
    // 说人话（2026-12）：主进程随 chat:tool-run 带了 arguments → 翻成「动作 + 哪个文件」；
    // 翻译层缺席/老主进程没带参数 → 回落旧的工具名显示（不许整条消失）。
    let what = r.name || 'unknown';
    if (human && typeof human.describe === 'function') {
      try {
        const s = settings() || {};
        const d = human.describe({ name: r.name, arguments: r.arguments }, { workspace: s.workspace, materialsDir: s.materialsDir });
        if (d && d.text) what = d.text;
      } catch { /* 回落工具名 */ }
    }
    bar.querySelector('.tc-sum').textContent = `工具执行 · 第 ${r.index}/${r.total} 个：${what} ${tail}` + (live ? `（${live}）` : '');
  }

  function clearToolRunUI() {
    const bar = doc.querySelector('.tool-run-bar');
    if (bar) bar.remove();
  }

  // 渲染工具调用确认条：每项独立决策（decision: null/true/false），全部决定后批量提交
  function renderToolConfirmBar() {
    const old = doc.querySelector('.tool-confirm-bar');
    if (old) old.remove();

    const st = streaming();
    const calls = (st && st.toolCalls) || [];
    if (!calls.length) return;

    const bar = doc.createElement('div');
    bar.className = 'tool-confirm-bar';

    const barHead = doc.createElement('div');
    barHead.className = 'tool-card-head';
    // 「共 N 个」是长轮里最缺的那半句（批次 14）：只报「第几轮」没法知道这一轮要跑几个、还剩几个
    barHead.textContent = `工具调用 · 第 ${(st && st.toolRound) || 1}${st && st.toolMaxRounds ? '/' + st.toolMaxRounds : ''} 轮 · 共 ${calls.length} 个`;
    bar.appendChild(barHead);

    const trustSess = st && sessions().find((x) => x.id === st.sessionId);
    // 应用自身源码树闸门：一次算好逐项复用 —— 只取决于工作目录，与这一轮调了什么工具无关
    const ownRepoRoot = appSourceRoot();
    const ownRepoSrc = rootsInsideAppSource(settings());
    calls.forEach((tc, idx) => {
      if (tc.decision === undefined) tc.decision = null;
      const tName = tc.function?.name;
      const isReadonly = isReadonlyCall(tName, tc.function?.arguments);
      // 敏感只读（隐私批次 8 起，批次 31 收口）：判定真源在 src/shared/sensitive.js —— 主进程按同一份表随 chat:tool-call 下发 → 从「自动」降级为「需确认」
      const isSensitive = isReadonly && sensitiveReadOf(st, tc);
      // 会话级信任：write/edit 在本会话被允许过一次后，后续同类自动放行（run_command 仍每次问）
      // **但工作目录落在应用自己的源码树里时有意不生效**（ownRepoSrc，见 appSourceRoot）：
      // 那是唯一一条「AI 改自己正在跑的代码」的路，改 src/ 会被热加载进当前这个实例。
      const isTrustedEdit = !isReadonly && WRITE_TOOLS.has(tName) && trustSess && trustSess.trustEdits && !ownRepoSrc;
      if (isTrustedEdit) tc.byTrustRule = true; // 撤销只回退「信任规则自动放行的」，不动用户手点过的
      // run_script 会话记忆（批③）：主进程判定「这份脚本本会话批准过」（scriptApprovals 下发）。
      // 自身源码树闸门照样压住：脚本能改 src/、能被热加载进正在跑的实例 —— 那条路上逐次问。
      // 无工作目录也压住（2026-12）：执行侧硬拒，记忆若自动放行 = 静默批准一条必被拒的脚本。
      const isTrustedScript = !isReadonly && tName === 'run_script' && scriptApprovedOf(st, tc) && !ownRepoSrc && !(st && st.noWorkspace);
      if (isTrustedScript) tc.byScriptMemory = true; // 撤销记忆时只回退这类自动放行
      // 被闸门挡住的写类工具：条子上必须把原因说出来（静默收紧会被读成「信任功能坏了」，陷阱 53 同族）
      const gatedWriteTool = !isReadonly && WRITE_TOOLS.has(tName) && ownRepoSrc;
      // 被源码树闸门压住的脚本记忆：同样摊在条子上（不许静默收紧）
      const gatedScript = !isReadonly && tName === 'run_script' && scriptApprovedOf(st, tc) && ownRepoSrc;
      if ((isReadonly && !isSensitive) || isTrustedEdit || isTrustedScript) tc.decision = true;
      const args = tc.function?.arguments || '{}';
      let argsPreview = '';
      try {
        const parsed = JSON.parse(args);
        argsPreview = Object.entries(parsed).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ');
      } catch {
        argsPreview = args;
      }
      // 说人话（2026-12，用户「不是程序员的人读不懂」）：主行 = 动作 + 哪个文件夹里的哪个文件；
      // 原始参数降级为可展开的兜底行（确认条是安全闸门，真参数永远在，翻译只是导读）。
      // 翻译层缺席/抛错 → 回落旧显示（工具名 + 键值参数），不许整条消失。
      let humanLine = '';
      let nameLabel = tc.function?.name || 'unknown';
      if (human && typeof human.describe === 'function') {
        try {
          const s = settings() || {};
          const d = human.describe(tc, { workspace: s.workspace, materialsDir: s.materialsDir });
          if (d && d.text) { humanLine = d.text; nameLabel = d.action || nameLabel; }
        } catch { /* 回落旧显示 */ }
      }

      // 重定向落点在工作目录之外：红字标出目标路径（不是静默拒绝 —— 执行前本来就有确认条兜底，
      // 重点是让人看见）。**同时把白话也说清楚**（清单第 4 条）：原文只有「重定向目标在工作目录外」
      // 六个字，而用户要问的是「那会怎样」—— 外面那些文件本应用管不到：不会帮你删，也不进
      // 「隐私与数据」的清点与清理。所以要顺手把工作目录是谁也摊出来，让他能对着看。
      // ⚠ wsNow 必须在**所有**用到它的提示块之前声明：cmdOutsideHtml / warnHtml 都是定义时立即求值的
      //   模板串，声明放在后面就是 TDZ（本仓库有案底的那类事故）——第一版把它留在 warnHtml 上方，
      //   4i 一喂非空 commandPaths 就 ReferenceError 炸穿整个测试脚本（连 pass= 行都没打出来）。
      const wsNow = (settings() && settings().workspace) || '';
      const outsidePaths = (st && st.redirectWarnings && st.redirectWarnings[tc.id]) || [];
      // 命令里提到的工作目录外绝对路径（run_command 边界三刀·第一刀）：与越界落点分开一行 ——
      // 落点只覆盖 `>`/`>>`，而 `type C:\Users\x\...` 这种**读**越界不留磁盘痕迹，确认条是唯一能看见它的地方。
      // 判定真源在主进程（tools.annotateCommandPaths → shared/command-paths，与审计同一把尺），这里只画。
      const cmdOutside = (st && st.commandPaths && st.commandPaths[tc.id]) || [];
      // 第四刀（2026-12 审计立项）：红档/祖先档越界路径 → 默认拒 + 一次性豁免（第三刀同款机制）。
      // 判定真源在主进程（tools.annotateOutsideCommandWarnings → shared/command-paths.classifyOutside，
      // 与审计同一把尺）。与第一刀的全量提示分开：那边管「让人看见」，这边管「不勾就拒」。
      // worth/benign 档不进这里（正常命令不许被闸砸掉），第一刀的提示行照旧画。
      const outsideCmdHits = (st && st.outsideCommandWarnings && st.outsideCommandWarnings[tc.id]) || [];
      const outsideCmdHtml = outsideCmdHits.length
        ? `<div class="tool-confirm-warn">⚠ 这条命令点名了工作目录之外的<strong>私人位置</strong>：`
          + outsideCmdHits.map((h) => escapeHtml(h.path) + (h.why ? '（' + escapeHtml(h.why) + '）' : '')).join('、')
          + '。这些目录装着你的数据与凭据 —— read_file 对它们一律拒绝，命令这条路不能更宽。'
          + '<strong>不勾下面的豁免直接点允许，这条命令会被拒绝执行</strong>（第四刀：私人位置默认拒）。</div>'
        : '';
      const outsideCmdWaiveHtml = outsideCmdHits.length
        ? `<label class="tool-confirm-waive"><input type="checkbox" class="allow-outside-command" data-idx="${idx}"> `
          + '本次允许碰工作目录外的私人位置（只放行这一次、这一条命令；我已核对上面列出的路径）</label>'
        : '';
      const cmdOutsideHtml = cmdOutside.length
        ? `<div class="tool-confirm-warn">⚠ 这条命令提到了工作目录之外的路径：${cmdOutside.map(escapeHtml).join('、')}`
          + `${wsNow ? '（工作目录是 ' + escapeHtml(wsNow) + '）' : ''}。命令不像文件工具那样被限制在工作目录内 —— `
          + '它能读到这些位置的内容，请确认这是你要它做的事。</div>'
        : '';
      // 出网提示（与越界落点分开的两行）：判据在主进程（doctype-guard.netToolOf），随 chat:tool-call 下发。
      // 「能不能执行」与「这条命令要往外发东西」是两件事，都要写在条子上 —— 只标红越界落点，
      // 用户会以为「输出写在目录里」就等于「没出这台电脑」。
      const netHit = (st && st.netWarnings && st.netWarnings[tc.id]) || null;
      const netCapOn = !!(settings() && settings().permissions && settings().permissions.commandNetwork === true);
      const netHtml = netHit
        ? `<div class="tool-confirm-warn">⚠ 这条命令会出网（${escapeHtml(netHit.name)}${netHit.why ? '：' + escapeHtml(netHit.why) : ''}）。`
          + '它能把工作目录里读到的东西发到本机之外 —— 这一步在你的确认条上只是一行字。'
          + (netCapOn
            ? '（「允许命令访问网络」是开着的，点允许就会真发出去。）'
            : '（「允许命令访问网络」现在是关的：点允许也会被权限清单拒绝。要出网请先去设置的「权限」里打开。）')
          + '</div>'
        : '';
      // 应用自身源码树闸门压住了会话级信任：把「为什么这次没自动放行」摊在条子上（不许静默收紧）
      const ownRepoNoteHtml = gatedWriteTool
        ? `<div class="tool-confirm-note own-repo">工作目录或资料目录落在应用自己的源码目录里（${escapeHtml(ownRepoRoot)}）：这条路上写类工具**逐次确认** —— `
          + '改这里有两层后果：主进程的 tools.js / chat-service.js 是热加载的，改完立刻生效、可能进到正在用的这个实例里（其余源码要刷新或重启）；test/ 里是「验什么算通过」的夹具，改它等于改考卷。所以这里不吃「本会话已信任」。</div>'
        : '';
      // 脚本记忆被源码树闸门压住：把「为什么这次没自动放行」摊出来（同 ownRepoNoteHtml 取向）
      const gatedScriptNoteHtml = gatedScript
        ? `<div class="tool-confirm-note own-repo">这段脚本本会话批准过，但工作目录或资料目录落在应用自己的源码目录里（${escapeHtml(ownRepoRoot)}）：脚本能改这里的代码、可能被热加载进正在用的实例 —— 所以不吃「已批准记忆」，逐次确认。</div>`
        : '';
      const warnHtml = outsidePaths.length
        ? `<div class="tool-confirm-warn">⚠ 这条命令会把输出写到工作目录外面：${outsidePaths.map(escapeHtml).join('、')}`
          + `${wsNow ? '（工作目录是 ' + escapeHtml(wsNow) + '）' : ''}。外面那些文件本应用管不到 —— `
          + '不会帮你删，也不在「隐私与数据」的清点与清理范围内。'
          + '<strong>不勾下面的豁免直接点允许，这条命令会被拒绝执行</strong>（第三刀：越界落点默认拒）。</div>'
        : '';
      // 第三刀（方案 A）：越界落点的**逐次豁免**勾选框。一次性、绑定这一条命令 ——
      // 不落会话、不跨命令复用、不是全局开关；勾选状态只活在这条确认条的 DOM 里，
      // 提交时随这一项的载荷带走（submitToolDecisions 读 .checked）。默认不勾 = 默认拒。
      const waiveHtml = outsidePaths.length
        ? `<label class="tool-confirm-waive"><input type="checkbox" class="allow-outside-redirect" data-idx="${idx}"> `
          + '本次允许写到工作目录外（只放行这一次、这一条命令；下一条越界命令仍会重新问）</label>'
        : '';
      // 安装闸（2026-12 安全批次）：判据在主进程（doctype-guard.installToolOf），随 chat:tool-call 下发。
      // 给人看的不是那行命令，是**包名/版本/来源**三个字段 —— 审一行命令很难，审三个字段容易。
      // 版本未固定/非官方源要标出来（幻觉包名 + 抢注挂马是真实攻击链）；豁免与第三刀同款：一次性、绑定这一条。
      const instHit = (st && st.installWarnings && st.installWarnings[tc.id]) || null;
      const instHtml = instHit
        ? `<div class="tool-confirm-warn">⚠ 这条命令要安装软件包（${escapeHtml(instHit.name)}）—— 安装在下载完成那一刻就会执行包里的代码，`
          + '而模型给的包名可能是编造的。请核对：'
          + (instHit.packages && instHit.packages.length
            ? '包：' + instHit.packages.map((p) => escapeHtml(p.name) + (p.version ? '==' + escapeHtml(p.version) : '<strong>（版本未固定）</strong>')).join('、') + '；'
            : '')
          + '来源：' + (instHit.source ? escapeHtml(instHit.source) : '默认官方源')
          + (instHit.pinned === false ? '。<strong>有包未固定版本</strong> —— 建议让模型改成 pkg==x.y.z 再装' : '')
          + '。<strong>不勾下面的豁免直接点允许，这条命令会被拒绝执行</strong>（安装闸默认拒）。</div>'
        : '';
      const instWaiveHtml = instHit
        ? `<label class="tool-confirm-waive"><input type="checkbox" class="allow-install-command" data-idx="${idx}"> `
          + '本次允许安装（只放行这一次、这一条命令；我已核对包名/版本/来源）</label>'
        : '';
      // 即席脚本闸（安全批次第 3 步升格：警示 → 默认拒 + 一次性豁免，用户拍板）。
      // `node -e` / `python -c` 占真库留存命令的 32.9%，样例几乎全是「读文件数行数/查符号」——
      // 本该走 read_file / search_text 的活。第 2 步曾只警示（怕砸正当用途）；升格理由：
      // 警示依赖人肉读懂一段脚本，而即席脚本恰恰是最难人肉审的。现在 checkCommand 第五道
      // 默认拒，正当用途（算哈希/一次性数据处理）核对脚本原文后勾选豁免放行这一条。
      // 验语法/跑测试已有参数化工具（check_syntax / run_tests）接走，硬拒不再砸活。
      // 判据与执行闸门同一份（主进程 doctype-guard.adhocScriptOf），随 chat:tool-call 下发
      // （与 net/install 同形 —— 它现在连着豁免回程，不再是渲染层现算的纯警示）。
      // 载荷缺席 → 回落 configure 喂的 adhocOf 现算（旧载荷/测试桩兼容）；两者都没有 →
      // 不画这一行，其余照旧。执行侧的硬拒**不依赖**这里画没画（主进程自己判），
      // 这行只是把「为什么会被拒」说在前面。
      let adhocHit = (st && st.adhocWarnings && st.adhocWarnings[tc.id]) || null;
      if (!adhocHit && tName === 'run_command' && typeof adhocOf === 'function') {
        try {
          const parsedCmd = JSON.parse(args).cmd;
          if (parsedCmd) adhocHit = adhocOf(parsedCmd);
        } catch { /* 不画 */ }
      }
      const adhocHtml = adhocHit
        ? `<div class="tool-confirm-warn">⚠ 这条命令是一段即席脚本（${escapeHtml(adhocHit.name)}），不是「读某个文件」这种一眼能核对的动作。`
          + (adhocHit.readsFiles
            ? '它在用脚本读文件 —— 读文件本该用 read_file（有分页与写死规则护栏）、找文本用 search_text，脚本绕开了这些，也绕开了确认条上的路径核对。'
            : '脚本内容只有原文可核对（下方展开），请确认它做的事就是你要的。')
          + '验语法用 check_syntax、跑测试用 run_tests。'
          + '<strong>不勾下面的豁免直接点允许，这条命令会被拒绝执行</strong>（即席脚本闸默认拒）。</div>'
        : '';
      const adhocWaiveHtml = adhocHit
        ? `<label class="tool-confirm-waive"><input type="checkbox" class="allow-adhoc-command" data-idx="${idx}"> `
          + '本次允许这段即席脚本（只放行这一次、这一条命令；我已核对脚本原文）</label>'
        : '';
      // 未设置工作目录：run_command / run_script 执行侧一律硬拒（2026-12 用户拍板）。
      // 黄字提示改为「点允许也会被拒」的预告（与出网/安装闸同一句式），不再是「会在启动目录里跑」。
      const noWsNoteHtml = (st && st.noWorkspace && (tc.function?.name === 'run_command' || tc.function?.name === 'run_script'))
        ? `<div class="tool-confirm-note">没有设置工作目录：这条${tc.function?.name === 'run_script' ? '脚本' : '命令'}不知道会在哪个文件夹里运行，`
          + '<strong>点允许也会被拒绝执行</strong>。想让工具干活，先去「高级设置 → 工作目录」选一个文件夹。</div>'
        : '';
      const item = doc.createElement('div');
      item.className = 'tool-confirm-item';
      // 2026-12 重排（用户原话「按钮就是单纯放大了一下，极其的丑」）：决策钮从「参数下面独占一行」
      // 挪进头行右侧 —— 工具名+徽标在左、允许/拒绝在右，一眼一条；参数/警告整宽留在下面。
      // 已决态同样收进头行（原来也占一整行）。按钮本体仍是 .btn-allow/.btn-reject + data-idx，
      // 绑定/提交链路一字未动；e2e 的「全部允许与逐项钮同族」判据取的是 computed style，不依赖位置。
      const headActions = tc.decision !== null
        ? `<span class="tool-decided ${tc.decision ? 'ok' : 'no'}">${tc.decision ? '✓ 已允许' : '✗ 已拒绝'}</span>`
        : `<span class="tool-confirm-actions">
            <button class="btn-allow" data-idx="${idx}">允许</button>
            <button class="btn-reject" data-idx="${idx}">拒绝</button>
          </span>`;
      item.innerHTML = `
        <div class="tool-confirm-header">
          <span class="tool-confirm-name${humanLine ? ' human' : ''}" title="${escapeHtml(tc.function?.name || 'unknown')}">${escapeHtml(nameLabel)}</span>
          ${isSensitive ? '<span class="tool-confirm-badge manual">敏感文件·需确认</span>' : isReadonly ? '<span class="tool-confirm-badge auto">自动</span>' : isTrustedEdit ? '<button type="button" class="tool-confirm-badge auto revocable" title="点一下撤销本会话的写类工具信任">本会话已信任 · 点此撤销</button>' : isTrustedScript ? '<button type="button" class="tool-confirm-badge auto revocable-script" title="点一下撤销本会话的脚本批准记忆（之后每段脚本都重新问）">本会话已批准 · 点此撤销</button>' : '<span class="tool-confirm-badge manual">需确认</span>'}
          ${headActions}
        </div>
        ${humanLine ? `<div class="tool-confirm-human">${escapeHtml(humanLine)}</div>` : ''}
        <div class="tool-confirm-args${humanLine ? ' raw' : ''}" title="${humanLine ? '原始参数（点击展开/收起）' : '点击展开全文'}">${humanLine ? '原始参数：' : ''}${escapeHtml(argsPreview)}</div>
        ${netHtml}
        ${adhocHtml}
        ${adhocWaiveHtml}
        ${warnHtml}
        ${waiveHtml}
        ${instHtml}
        ${instWaiveHtml}
        ${cmdOutsideHtml}
        ${outsideCmdHtml}
        ${outsideCmdWaiveHtml}
        ${noWsNoteHtml}${ownRepoNoteHtml}${gatedScriptNoteHtml}
      `;
      bar.appendChild(item);
    });

    bar.querySelectorAll('.btn-allow').forEach(btn => {
      btn.addEventListener('click', () => decideTool(parseInt(btn.dataset.idx), true));
    });
    bar.querySelectorAll('.btn-reject').forEach(btn => {
      btn.addEventListener('click', () => decideTool(parseInt(btn.dataset.idx), false));
    });
    // 多条待决时给「全部允许」：一键批完，消掉同轮连点（追加在逐项绑定之后，避免被误绑 decideTool）
    if (calls.filter((t) => t.decision === null).length > 1) {
      const all = doc.createElement('button');
      all.className = 'btn-allow btn-allow-all';
      all.textContent = '全部允许';
      all.addEventListener('click', () => {
        calls.forEach((t) => { if (t.decision === null) t.decision = true; });
        submitToolDecisions();
      });
      bar.appendChild(all);
    }
    // 信任徽标可点撤销：它是「本会话已允许写」的宽免，一旦放开就再没人复核 —— 必须能收回
    bar.querySelectorAll('.tool-confirm-badge.revocable').forEach(btn => {
      btn.addEventListener('click', () => revokeEditTrust());
    });
    // 脚本记忆徽标同款可点撤销（批③）：收回后每段脚本重新问
    bar.querySelectorAll('.tool-confirm-badge.revocable-script').forEach(btn => {
      btn.addEventListener('click', () => revokeScriptMemory());
    });
    // 参数默认三行截断，点击展开全文（批准前可看全），再点收起
    bar.querySelectorAll('.tool-confirm-args').forEach(el => {
      el.addEventListener('click', () => el.classList.toggle('expanded'));
    });
    // 第三刀：豁免勾选变化当场存回调用对象 —— 单项决策会重渲染（innerHTML 重建），
    // 只活在 DOM 上的 .checked 会被抹掉；存回 tc 上才活得过重渲染，提交时以它为准。
    // 它仍是一次性的：tc 随这批 toolCalls 走，条子撤了这批就没了，不落会话、不跨命令。
    bar.querySelectorAll('.allow-outside-redirect').forEach(box => {
      box.addEventListener('change', () => {
        const t = calls[parseInt(box.dataset.idx)];
        if (t) t.allowOutsideRedirect = !!box.checked;
      });
    });
    // 安装闸豁免：同款「当场存回 tc」（重渲染会抹掉 DOM 上的 .checked，见上方注释）
    bar.querySelectorAll('.allow-install-command').forEach(box => {
      box.addEventListener('change', () => {
        const t = calls[parseInt(box.dataset.idx)];
        if (t) t.allowInstallCommand = !!box.checked;
      });
    });
    // 即席脚本闸豁免：同款「当场存回 tc」，一次性、绑定这一条命令（不落会话、不跨命令）
    bar.querySelectorAll('.allow-adhoc-command').forEach(box => {
      box.addEventListener('change', () => {
        const t = calls[parseInt(box.dataset.idx)];
        if (t) t.allowAdhocCommand = !!box.checked;
      });
    });
    // 第四刀豁免（私人位置）：同款「当场存回 tc」（重渲染会抹掉 DOM 上的 .checked）
    bar.querySelectorAll('.allow-outside-command').forEach(box => {
      box.addEventListener('change', () => {
        const t = calls[parseInt(box.dataset.idx)];
        if (t) t.allowOutsideCommand = !!box.checked;
      });
    });

    // 全部已决（纯只读/会话信任批次）→ 直接提交、不入 DOM：避免确认条一帧闪现（闪一下又消失比不闪更糟）
    if (calls.every((t) => t.decision !== null)) {
      submitToolDecisions();
      return;
    }

    // 插入到输入区容器内、输入行上方（与撤销提示条同层）；
    // 放在 #composer 外面会被绝对定位的输入区盖住。
    // ⚠ 必须插在 **.composer-stack 之前**（2026-12 三修，用户截图「这个bug还是没修好」）：
    // 槽是叠槽（line absolute inset:0 + z-index:1 + 不透明 --bg 底铺满**整槽**）。条子只要是槽的
    // 流内孩子（无论排第几），槽高就被撑到条高，line 铺满整槽 ⇒ 不透明线底把条子拦腰盖住
    // （截图：头截半、参数行穿过「说点什么…」；探针实锤槽高 51→281）。
    // 插到槽**外**上方（#composer 的流内、stack 之前）= 条子独立占流，槽高恒定 51，三者互不侵占。
    const row = doc.querySelector('#composer-row');
    const stack = row.parentNode;
    stack.parentNode.insertBefore(bar, stack);
    // 2026-12 二修：确认条挂上 = 输入区几何变了（强制展开 + 条子占流）。把「新底部」纳入
    // 底部避让，否则条子盖住最后几行正文；跟随权在手的流顺势跟到新底（阅读中的流不受影响：
    // maybeScroll(false) 尊重 follow===false）。摘除侧由 ResizeObserver 自动收回避让。
    if (typeof globalThis.fitMessagesPadding === 'function') globalThis.fitMessagesPadding();
    if (typeof globalThis.maybeScroll === 'function') globalThis.maybeScroll(false);
    // 确认真的出现且需要用户点（纯只读批次在上面已 return），才闪任务栏
    flashAttention();
  }

  // 单项决策：标记后重渲染；全部决定才提交，避免"点一项、其余静默执行"
  function decideTool(idx, approve) {
    const st = streaming();
    const calls = (st && st.toolCalls) || [];
    const tc = calls[idx];
    if (!tc || tc.decision !== null) return;
    tc.decision = approve;
    if (calls.every((t) => t.decision !== null)) submitToolDecisions();
    else renderToolConfirmBar();
  }

  function submitToolDecisions() {
    const st = streaming();
    if (!st) return;
    const results = (st.toolCalls || []).map((t, i) => {
      // 第三刀：豁免勾选只活在这条确认条的 DOM 里，提交时按 data-idx 读回 ——
      // 一次性、绑定这一条；条子一撤状态即灭，天然不跨命令复用。
      // ⚠ 单项决策会重渲染（innerHTML 重建子节点），DOM 上的 .checked 会被抹掉 ——
      //   所以勾选变化必须**当场存回 tc.allowOutsideRedirect**（见下方 change 绑定），
      //   提交时以它为准、DOM 只作回落。探针实证：只读 DOM 的写法在「勾了再逐项点允许」时丢豁免。
      const waiveBox = doc.querySelector('.allow-outside-redirect[data-idx="' + i + '"]');
      const instBox = doc.querySelector('.allow-install-command[data-idx="' + i + '"]');
      const adhocBox = doc.querySelector('.allow-adhoc-command[data-idx="' + i + '"]');
      const outsideCmdBox = doc.querySelector('.allow-outside-command[data-idx="' + i + '"]');
      return {
        tool_call_id: t.id,
        name: t.function?.name,
        arguments: t.function?.arguments || '{}',
        approve: t.decision === true,
        allowOutsideRedirect: t.allowOutsideRedirect === true || !!(waiveBox && waiveBox.checked),
        allowInstallCommand: t.allowInstallCommand === true || !!(instBox && instBox.checked),
        allowAdhocCommand: t.allowAdhocCommand === true || !!(adhocBox && adhocBox.checked),
        allowOutsideCommand: t.allowOutsideCommand === true || !!(outsideCmdBox && outsideCmdBox.checked),
      };
    });
    // 回传失败/流已不在也必须释放界面：确认条卡死比丢一次工具结果严重
    try {
      if (st) toolRespond(st.requestId, results.every((r) => r.approve), results);
    } catch {}
    // 允许过 write/edit → 本会话记住信任，后续同类免问（随会话落盘，关软件即清零）
    // 应用自身源码目录里**不落这个标记**：那条路上信任从不生效（见 appSourceRoot），
    // 记一个「已信任」而永远不兑现是撒谎 —— 还会让会话菜单冒出一条撤销了个寂寞的入口。
    const ownRepoSrcNow = rootsInsideAppSource(settings());
    if (!ownRepoSrcNow && results.some((r) => r.approve && WRITE_TOOLS.has(r.name))) {
      const sess = st && sessions().find((x) => x.id === st.sessionId);
      if (sess && !sess.trustEdits) {
        sess.trustEdits = true;
        scheduleSave(sess); // 只动这一条会话的 trustEdits：save-one，不整库（2026-12-01）
      }
    }
    // run_script 会话记忆（批③）：批准过的脚本按内容哈希记住，逐字节相同再跑免问。
    // 与 trustEdits 同一条纪律：自身源码目录里**不落记忆**（那条路上记忆从不生效，
    // 记一个永不兑现的「已批准」是撒谎）；只记**用户手点允许**的（byScriptMemory 自动放行的
    // 本来就在记忆里，不重复记）；FIFO 上限 TRUSTED_SCRIPTS_CAP。
    if (!ownRepoSrcNow) {
      const sess = st && sessions().find((x) => x.id === st.sessionId);
      let remembered = false;
      for (const r of results) {
        if (!r.approve || r.name !== 'run_script') continue;
        const tc = (st.toolCalls || []).find((t) => t.id === r.tool_call_id);
        if (tc && tc.byScriptMemory) continue; // 记忆命中自动放行的，不重复记
        let a = {};
        try { a = JSON.parse(r.arguments || '{}'); } catch { continue; }
        if (rememberScript(sess, a)) remembered = true;
      }
      if (remembered && sess) scheduleSave(sess); // 只动这一条会话：save-one，不整库
    }
    clearToolConfirmUI();
  }

  // 统一释放工具确认态：移除确认条、清空待决列表、解锁输入区。
  // 任何流结束/会话切换路径都必须调用，防止输入锁残留（历史上锁跟着用户跨会话）
  // keepPending=true（切会话/新对话）：只摘条 DOM + 解锁，保留流上的待决列表——主进程暂停点还在等响应，
  // 清掉待决会让切回去补弹不了确认条、风车也走不到本地收尾，变成停不掉的僵尸流
  function clearToolConfirmUI(keepPending) {
    const bar = doc.querySelector('.tool-confirm-bar');
    if (bar) bar.remove();
    const st = streaming();
    if (!keepPending && st) st.toolCalls = [];
    disableInput(false);
  }

  // 撤销会话级信任：它是「本会话允许写」的一次性宽免，一旦放开就再没人复核 —— 必须能收回。
  // 两个入口：①确认条上那颗徽标（只在混批里露面）②会话菜单（稳定可达的那个）。
  // 收回时把**由信任规则自动放行**的那几项退回未决（用户手点过的决定不动）—— 否则条子上会留着
  // 一条谁也不认的「✓ 已允许」。
  function revokeEditTrust(sess) {
    const st = streaming(); // 当前视图会话的那条流（getter，见 app.js 顶部兼容层）
    const target = sess || (st && sessions().find((x) => x.id === st.sessionId));
    if (!target || !target.trustEdits) return false;
    target.trustEdits = false;
    scheduleSave(target); // 只动这一条会话的 trustEdits：save-one，不整库（2026-12-01）
    // 徽标那条入口按的就是当前视图这条流：只在这一条会话上回退，别去动别人的待决项
    const isCurrent = !!(st && st.sessionId === target.id);
    let reopened = 0;
    if (isCurrent) {
      (st.toolCalls || []).forEach((t) => {
        if (t.byTrustRule) { t.decision = null; t.byTrustRule = false; reopened++; }
      });
      if (reopened) renderToolConfirmBarSafely(st); // 已经挂着的条子要当场改口
    }
    showToast('已撤销本会话的写类工具信任：接下来的写类工具会逐次问你', 'ok');
    return true;
  }

  // 撤销脚本批准记忆（批③）：与 revokeEditTrust 同形 —— 清空 sess.trustedScripts，
  // 把**由记忆自动放行**的待决项退回未决（用户手点过的不动）。两个入口：确认条徽标 + 会话菜单。
  function revokeScriptMemory(sess) {
    const st = streaming();
    const target = sess || (st && sessions().find((x) => x.id === st.sessionId));
    if (!target || !Array.isArray(target.trustedScripts) || !target.trustedScripts.length) return false;
    target.trustedScripts = [];
    scheduleSave(target); // 只动这一条会话：save-one，不整库
    const isCurrent = !!(st && st.sessionId === target.id);
    let reopened = 0;
    if (isCurrent) {
      (st.toolCalls || []).forEach((t) => {
        if (t.byScriptMemory) { t.decision = null; t.byScriptMemory = false; reopened++; }
      });
      if (reopened) renderToolConfirmBarSafely(st);
    }
    showToast('已撤销本会话的脚本批准记忆：之后每段脚本都会重新问你', 'ok');
    return true;
  }

  // 看门狗：确认条只允许活在"存在未决项"期间；孤儿条（流结束/无待决/全部已决但提交异常）每帧清除
  function confirmBarWatchdog() {
    // 执行进度条同理：只允许活在「本条流真有在执行的调用」期间（孤儿条每帧清除）
    const runBar = doc.querySelector('.tool-run-bar');
    if (runBar && (!streaming() || !streaming().toolRun)) runBar.remove();
    const bar = doc.querySelector('.tool-confirm-bar');
    if (!bar) return;
    const st = streaming();
    const calls = (st && st.toolCalls) || [];
    const hasUndecided = calls.some(stillUndecided);
    if (!st || !calls.length || !hasUndecided) clearToolConfirmUI();
  }

  // 工具确认条渲染的安全边界：渲染路径抛异常绝不允许静默停摆。
  // 事故原型（隐私批次 8 的 TDZ 回归）：renderToolConfirmBar 在 `const args` 声明之前引用 args → 抛
  // ReferenceError → 条子压根没插进 DOM、先锁的 disableInput(true) 没人解锁、屏幕上零提示，
  // 用户只能看着「不动」然后强行中断（中断后系统侧还会记成「用户取消了此操作」）。兜底三件事：
  //   ① 立刻把异常画到这条消息上 —— 无声失败是最坏的形态，用户连「出错了」都不知道；
  //   ② 落进 msg.error —— 流收尾时 renderMessages 整条重渲染，只挂 DOM 的提示会被一起冲掉，
  //      落进消息的那份才留得住，还复用既有的错误样式与「重试」按钮；
  //   ③ 走一次正常提交收尾 —— 主进程的暂停点在等响应，不响应就留下停不掉的僵尸流；
  //      submitToolDecisions 内部会 clearToolConfirmUI，输入区随之解锁。
  function renderToolConfirmBarSafely(st) {
    try {
      renderToolConfirmBar();
    } catch (err) {
      // 兜底动作本身再包一层 try —— 护栏绝不允许再抛出去，否则就退化成它要防的那种静默停摆。
      const info = '工具确认条渲染失败：' + ((err && err.message) || String(err)) + '（未决工具已按「拒绝」提交，可重试）';
      try {
        const wrap = doc.querySelector(`[data-mid="${st.messageId}"]`);
        const bubble = wrap && wrap.querySelector('.msg-bubble');
        if (bubble && !bubble.querySelector('.msg-render-error')) {
          const e = doc.createElement('div');
          e.className = 'msg-error msg-render-error';
          e.innerHTML = `<span>${escapeHtml(info)}</span>`;
          bubble.appendChild(e);
        }
        const sess = sessions().find((x) => x.id === st.sessionId);
        const msg = sess && sess.messages.find((m) => m.id === st.messageId);
        if (msg) { msg.error = info; scheduleSave(sess); } // 只动这一条会话：save-one，不整库
      } catch (e2) {
        console.error('渲染失败兜底提示也没画上：', e2);
      }
      console.error('renderToolConfirmBar 失败：', err);
      // 提交收尾：主进程暂停点在等响应，不响应就留下停不掉的僵尸流。
      // 但 submitToolDecisions 开头有 `if (!st) return` 早退分支，早退时它不解锁 —— 解锁另设无条件保底（finally）。
      try {
        submitToolDecisions();
      } catch (e3) {
        console.error('提交未决工具失败：', e3);
      } finally {
        // 最后一道，无条件：输入区绝不允许被这次异常一直锁着。
        // 看门狗救不了这个场景 —— confirmBarWatchdog 开头 `if (!bar) return`，
        // 而「条子压根没插进 DOM」正是本次异常的产物，它一帧都不会动。
        disableInput(false);
      }
    }
  }

  return {
    configure,
    READONLY_TOOLS, WRITE_TOOLS, GIT_READONLY_OPS, isReadonlyCall,
    appSourceRoot, normPathForCompare, workspaceInsideAppSource, rootsInsideAppSource,
    sensitiveReadOf, stillUndecided,
    renderToolRunBar, clearToolRunUI,
    renderToolConfirmBar, decideTool, submitToolDecisions, clearToolConfirmUI,
    revokeEditTrust, revokeScriptMemory, confirmBarWatchdog, renderToolConfirmBarSafely,
    scriptHashOf, scriptApprovedOf, rememberScript, TRUSTED_SCRIPTS_CAP,
  };
});
