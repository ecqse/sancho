/* privacy-usage.js — 隐私与本地数据 + 用量看板（2026-11-30 拆 app.js 第十四刀整体搬入）
 *
 * 范围：设置页「隐私与本地数据」的渲染与动作（intOr / fmtBytes / fmtWhen /
 * renderSessionEncNote / setDataStatus / renderDataSummary / renderDataDescribe / openDataDir /
 * clearDebugLogs / gcOrphanBlobs / clearDataBackups / clearRunLogs / clearSavedKeys /
 * clearEverythingAndQuit / clearAllSessions）+ 用量看板（openUsageDialog / formatTokens /
 * bindPricingRow / pricingRow / renderPricingEditor / savePricing）。
 * 设置窗核心（模型服务编辑/分段控件/权限/导航/模型列表/保存）在 settings-core.js（第十三刀）。
 *
 * 论证随实现搬入（原注释一字未删），要点：
 * · **判定一律在主进程（localdata.js）**：渲染层只「把主进程说的话摆出来、把用户点的按钮转过去」，
 *   不重算孤儿/备份 —— 两边各写一套判定迟早分叉，分叉的代价是删错东西。
 * · **确认先于动作**：每个破坏性动作先 confirm 再调主进程；主进程不设二次确认，
 *   因为它分不清「用户点了确认」与「渲染层被改坏」。取消 = 一个 IPC 都不发。
 * · **拒绝/失败要说话**：refused / ok:false 显示原因并重刷总览，静默失败=用户以为清掉了。
 * · **clearAllSessions 的顺序**：掐全部在途流（孤儿流会往已删会话里写）→ commitPendingDelete
 *   （否则 10 秒后撤销条把旧会话 splice 回来）→ 清状态 → saveNow 立即落盘（不走防抖）。
 * · **clearEverythingAndQuit 不动 store.json**（那是「删除全部会话」的事）；部分失败不退出。
 * · **clearSavedKeys 同步内存态**（hasApiKey/hasAkSecret 置 false + 重填表单），
 *   否则界面还按「已保存」显示，用户以为没删掉。
 * · **intOr 的 0 是合法值**（不能用 || 兜底）；fmtBytes 与 text-bits 的 formatBytes 是
 *   **两份口径**，别顺手合并（app.js 附件区注释明示）。
 * · **savePricing 按文档顺序读**（querySelectorAll 就是文档序）—— 顺序立即成为同档决胜偏好序；
 *   确认用底行小字 1.6s 自灭（不用 alert），自灭只在文案仍是「已保存」时清。
 * · **总览行是 type=button**：设置页整个是 <form>，默认 submit 会顺手保存并关掉对话框；
 *   「打开目录」只递 key（root/store/blobs/debug/logs），路径由主进程决定，渲染层连拼都不拼。
 *
 * 接缝（陷阱 93/94/95 三件套）：
 * · app.js 侧 Object.assign(globalThis, …) 挂函数别名（bind()/boot 调用点不动）；
 * · state 活引用 / $ / document 经 configure 喂；confirm / setTimeout 喂引用（可测）；
 * · window.api 包成 api 依赖（dataSummary/dataOpenDir/dataClearDebug/dataOrphanBlobs/dataGcOrphans/
 *   dataClearBackups/dataClearLogs/dataClearKeys/dataClearAll/quitApp/chatStop/getUsageStats/updatePricing）；
 * · 跨族函数（escapeHtml/syncProviderToFields/commitPendingDelete/clearToolConfirmUI/setSendMode/
 *   disableInput/renderAttachRow/renderSidebar/renderMessages/saveNow）走箭头别名层；
 * · **反向接缝**：settings-core.js 的 configure 里 intOr/fmtBytes/fmtWhen/renderSessionEncNote/
 *   setDataStatus/renderDataSummary 六个改喂本模块（经 globalThis 别名）——第十三刀留的占位
 *   就是等这一刀；app.js 里 SettingsCore.configure 在本模块别名段**之后**执行。
 * 加载：index.html 里 <script src="privacy-usage.js"> 在 app.js **之前**（同 SettingsCore 先例）；
 * node 侧 require 得到同一个 factory 产物。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PrivacyUsage = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  let doc = typeof document !== 'undefined' ? document : null;
  let $ = () => null;
  let state = null;
  let api = {};
  let confirmFn = typeof confirm !== 'undefined' ? confirm : () => false;
  let setTimeoutFn = typeof setTimeout !== 'undefined' ? setTimeout : () => 0;
  let escapeHtml = (s) => String(s);
  let syncProviderToFields = () => {};
  let commitPendingDelete = () => {};
  let clearToolConfirmUI = () => {};
  let setSendMode = () => {};
  let disableInput = () => {};
  let renderAttachRow = () => {};
  let renderSidebar = () => {};
  let renderMessages = () => {};
  let saveNow = () => {};
  function configure(deps) {
    if (!deps) return;
    const setters = {
      document: (v) => (doc = v), $: (v) => ($ = v),
      state: (v) => (state = v), api: (v) => (api = v || {}),
      confirm: (v) => (confirmFn = v), setTimeout: (v) => (setTimeoutFn = v),
      now: (v) => (nowFn = v), clearTimeout: (v) => (clearTimeoutFn = v),
      escapeHtml: (v) => (escapeHtml = v),
      syncProviderToFields: (v) => (syncProviderToFields = v),
      commitPendingDelete: (v) => (commitPendingDelete = v),
      clearToolConfirmUI: (v) => (clearToolConfirmUI = v),
      setSendMode: (v) => (setSendMode = v),
      disableInput: (v) => (disableInput = v),
      renderAttachRow: (v) => (renderAttachRow = v),
      renderSidebar: (v) => (renderSidebar = v),
      renderMessages: (v) => (renderMessages = v),
      saveNow: (v) => (saveNow = v),
    };
    for (const k of Object.keys(deps)) if (setters[k]) setters[k](deps[k]);
  }

  /* ---------------- 防误删：两段式确认（2026-12 用户拍板「我怕手滑点错」） ----------------
     破坏性按钮第一次点**不执行**：只把按钮变成「确认清除？再点一次」并标红，4 秒内再点同一下才真走动作。
     为什么不用「只靠系统 confirm」：手滑的典型形状是「点错按钮 + 顺手回车/点确定」——
     系统方框的默认焦点常常就在确定上，一路回车就删了。两段式把「点错」与「确认」拆成两次**同一个按钮**的
     点击：点错的那一下只会让按钮变红说话，什么都不会删；要真删必须看着红字再点一次。
     四条纪律：
       · **武装态会自己过期**（4s）且**点别处立刻解除** —— 不许留一个「下次随手一点就删」的陷阱按钮；
       · **同一时刻只武装一个按钮**：武装 B 会解除 A（否则两个红按钮并存，用户不知道哪个是热的）；
       · 系统 confirm 保留作**第二道**（两段式防手滑，confirm 防「看着红字还是想删错东西」）；
       · 判定仍在主进程：这里只拦「点击」，不重算任何「该不该删」。
     可测性：now / clearTimeout 经 configure 喂（同 setTimeout 先例）；单测用假时钟推进过期。 */
  const ARM_MS = 4000;
  let nowFn = () => Date.now();
  let clearTimeoutFn = typeof clearTimeout !== 'undefined' ? clearTimeout : () => {};
  let armed = null; // { el, label, at, timer }
  function disarm() {
    if (!armed) return;
    const a = armed;
    armed = null;
    try { clearTimeoutFn(a.timer); } catch {}
    try {
      a.el.textContent = a.label;
      a.el.classList.remove('arming');
      delete a.el.dataset.armed;
    } catch {}
  }
  // 点别处 = 立刻解除（捕获阶段：先于目标自己的 click，免得「点另一个破坏按钮」时旧武装还活着）
  function onDocClickCapture(e) {
    if (!armed) return;
    const t = e && e.target;
    if (t && (t === armed.el || (t.closest && t.closest('button') === armed.el))) return;
    disarm();
  }
  /* 包装一个破坏性动作：返回「第一次点只武装、第二次点才执行」的函数。
     el 取不到（单测直调 / 元素还没建）时**不拦**——防误删是 UI 护栏，不该把功能本身挡死。 */
  function armGuard(id, fn) {
    return async function guarded() {
      const el = $ ? $(id) : null;
      if (!el) return fn.apply(this, arguments);
      const label = el.dataset.label || el.textContent;
      el.dataset.label = label;
      if (armed && armed.el === el && (nowFn() - armed.at) < ARM_MS) {
        disarm();
        return fn.apply(this, arguments);
      }
      disarm(); // 换按钮武装：先解除上一个
      el.textContent = '确认清除？再点一次';
      el.classList.add('arming');
      el.dataset.armed = '1';
      const timer = setTimeoutFn(() => { if (armed && armed.el === el) disarm(); }, ARM_MS);
      armed = { el, label, at: nowFn(), timer };
      setDataStatus('防误删：再点一次同一个按钮才会执行；点别处或等 4 秒自动取消。');
      return undefined;
    };
  }

  /* ---------------- 隐私与本地数据（隐私批次 2 / 3） ----------------
     设置页那一块「隐私与本地数据」的渲染与四个动作。判定一律在主进程（localdata.js）：
     这里只负责「把主进程说的话摆出来、把用户点的按钮转过去」，不在渲染层重算一遍孤儿/备份——
     两边各写一套判定，迟早会在某次改动后分叉，而分叉的代价是删错东西。 */
  // 数字框的统一读法：空/非法 → 默认值；再夹到 [min, max]（0 常常是合法值，所以不能用 `||` 兜底）
  function intOr(raw, dflt, min, max) {
    const n = parseInt(String(raw == null ? '' : raw).trim(), 10);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(max, Math.max(min, n));
  }
  function fmtBytes(n) {
    const b = Number(n) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1024 / 1024).toFixed(2) + ' MB';
  }
  function fmtWhen(ms) {
    if (!Number.isFinite(ms) || !ms) return '—';
    const d = new Date(ms);
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // 加密开关旁那行小字：把「现在是什么状态、勾上会发生什么」写清楚。
  // 锁定态（磁盘上是密文但解不开）也在这里说 —— 那个状态下应用不会写任何东西，用户有权知道。
  function renderSessionEncNote() {
    const el = $('#session-enc-note');
    if (!el) return;
    const on = $('#set-encrypt-sessions').checked;
    if (state.sessionsLocked) {
      el.className = 'hint err';
      el.textContent = '⚠ 磁盘上的会话历史是加密的，但这台机器/这个用户解不开：' + (state.sessionsLockedReason || '解密失败')
        + '。历史仍原样保留在磁盘上，本窗口不会写入任何东西。';
    } else if (!state.secureStorage && on) {
      el.className = 'hint err';
      el.textContent = '⚠ 系统加密不可用：开启会被拒绝保存（开了也只会写成明文）。';
    } else {
      el.className = 'hint';
      el.textContent = on
        ? '已开启：store.json 里只有密文，换用户/换机器将打不开历史（密钥同理）。'
        : '当前未开启：store.json 里的会话正文是明文（本机任何进程/备份都能读到）。';
    }
    el.hidden = false;
  }

  function setDataStatus(msg, isErr) {
    const el = $('#data-status');
    if (!el) return;
    el.className = 'hint' + (isErr ? ' err' : '');
    el.textContent = msg || '';
  }

  // 总览：只读；所有数字都来自主进程（它才知道 userData 在哪）。
  // 2026-12「设置还是很卡」第四刀：**不再随 openSettings 自动清点**（每次开设置一趟
  // data:summary IPC + 主进程目录枚举，加密/锁定库还会回落 sessionsFull 整库读）——
  // 改为进入「隐私与数据」分区时懒加载（settings-core 导航经 ensureDataSummary 调），
  // 「刷新」按钮与清理动作后的重刷照旧。每次开设置重置 loaded（openSettings 调
  // resetDataSummary）：上次开窗的旧数字不该冒充本次的。
  let dataSummaryLoaded = false;
  function resetDataSummary() {
    dataSummaryLoaded = false;
    const el = $('#data-summary');
    if (el) { el.innerHTML = ''; el.textContent = '进入本分区自动清点，或点右上「刷新」。'; }
    const d = $('#data-describe');
    if (d) d.innerHTML = '';
  }
  function ensureDataSummary() {
    if (dataSummaryLoaded) return;
    dataSummaryLoaded = true; // 先置位：清点失败也算「已尝试」，失败原因摆在行里，重试走「刷新」
    renderDataSummary();
  }
  async function renderDataSummary() {
    const el = $('#data-summary');
    if (!el) return;
    dataSummaryLoaded = true; // 显式刷新/清理后重刷也算已加载（分区懒加载不再重复清点）
    el.textContent = '正在清点…';
    let r = null;
    try { r = await api.dataSummary(); } catch (e) { r = { ok: false, error: String(e && e.message ? e.message : e) }; }
    if (!r || !r.ok || !r.summary) { el.textContent = '清点失败：' + ((r && r.error) || '未知原因'); return; }
    renderDataDescribe(r.describe); // 「这些东西都在哪儿」：与清点同一次 IPC 回来，一起画
    const s = r.summary;
    // 每一行都带「打开它所在目录」的 key 与悬停路径（批次 13）：数字来自主进程，看一眼也该有路。
    // 只递 key —— 路径由主进程的 localdata（OPEN_DIRS）决定，渲染层连拼都不拼。
    // 2026-12「开设置慢」第三刀：懒路下 referenced/orphans 可能是 null（引用集未知，主进程
    // 没读正文就不算孤儿 —— 拿空引用集算会把在用的图全报成孤儿）。null ≠ 0：显示「待清点」，
    // 真正的判定在点「清理孤儿图片」时（那条路读真引用）。
    const refsKnown = s.blobs.referenced !== null && s.blobs.referenced !== undefined;
    const blobsMeta = refsKnown ? `${s.blobs.files} 张（被引用 ${s.blobs.referenced}）` : `${s.blobs.files} 张`;
    const blobsNote = refsKnown
      ? (s.blobs.orphans ? `孤儿 ${s.blobs.orphans} 张 · ${fmtBytes(s.blobs.orphanBytes)}` : '无孤儿')
      : '孤儿数待清点（点「清理孤儿图片」时精确判定）';
    const rows = [
      ['会话库 store.json', `${s.store.sessions} 个会话 · ${s.store.messages} 条消息`, fmtBytes(s.store.bytes), s.store.exists ? '' : '（尚无文件）', 'store', s.store.path],
      ['图片 blobs/', blobsMeta, fmtBytes(s.blobs.bytes), blobsNote, 'blobs', s.blobs.dir],
      ['调试日志 debug/', `${s.debug.files} 份`, fmtBytes(s.debug.bytes), s.debug.files ? '最近 ' + fmtWhen(s.debug.newest) : '（无）', 'debug', s.debug.dir],
      ['工具输出副本 tool-outputs/', `${s.toolOutputs.files} 份`, fmtBytes(s.toolOutputs.bytes), '大工具结果的完整原文（对话里只留预览）', 'toolOutputs', s.toolOutputs.dir],
      ['运行日志 logs/', `${s.logs.files} 份`, fmtBytes(s.logs.bytes), '打包版不写运行日志', 'logs', s.logs.dir],
      ['迁移/损坏备份', `${s.backups.files} 份`, fmtBytes(s.backups.bytes), s.backups.names.length ? s.backups.names.join('、') : '（无）', 'root', s.root],
      ['模型列表缓存', s.cache.exists ? '1 份' : '无', fmtBytes(s.cache.bytes), '可安全删除，下次「获取列表」会重建', 'store', s.cache.path],
    ];
    el.innerHTML = '';
    for (const [name, meta, size, note, key, dirPath] of rows) {
      // 行体是 <button>：可点、可 Tab 到、回车可触发（键盘用户不必先学会用鼠标）。
      // type 必须写 button —— 设置页整个是 <form>，默认的 submit 会顺手保存并关掉对话框。
      const row = doc.createElement('button');
      row.type = 'button';
      row.className = 'data-row openable';
      row.dataset.open = key;
      row.title = dirPath ? `在资源管理器里打开：${dirPath}` : '在资源管理器里打开它所在的目录';
      const n1 = doc.createElement('span'); n1.className = 'data-name'; n1.textContent = name;
      const n2 = doc.createElement('span'); n2.className = 'data-meta'; n2.textContent = meta;
      const n3 = doc.createElement('span'); n3.className = 'data-size'; n3.textContent = size;
      const n5 = doc.createElement('span'); n5.className = 'data-open-hint'; n5.textContent = '↗ 打开';
      row.append(n1, n2, n3, n5);
      // 同一个理由给总览行也挂上：备份文件名那一格（names.join('、')）也可能长到被切
      if (note) { const n4 = doc.createElement('span'); n4.className = 'data-note'; n4.textContent = note; n4.title = note; row.appendChild(n4); }
      row.addEventListener('click', () => openDataDir(key));
      el.appendChild(row);
    }
  }

  /* 「这些东西都在哪儿」（清单第 4 条）：每行一句「里面是什么」+「什么时候写 · 怎么清」，行本身可点开。
     文案由主进程下发（真源在 localdata 的 DATA_PLACES），界面只排版 —— 与权限清单同一条纪律：
     界面不抄一份文案，否则「说明写着不含对话正文、实际含」这种走样没人查得出来。
     徽标（含/不含对话正文）由 sensitive 这个布尔直接决定，不靠人肉在标题里写 —— 它正是用户
     决定「先清哪几份」的依据。 */
  function renderDataDescribe(list) {
    const el = $('#data-describe');
    if (!el) return;
    el.innerHTML = '';
    for (const p of (Array.isArray(list) ? list : [])) {
      const row = doc.createElement('button');
      row.type = 'button';
      row.className = 'data-row openable';
      row.dataset.open = p.openKey;
      row.title = '在资源管理器里打开它所在的目录';
      const n1 = doc.createElement('span');
      n1.className = 'data-name';
      n1.textContent = p.name;
      const badge = doc.createElement('span');
      badge.className = 'data-badge' + (p.sensitive ? ' warn' : '');
      badge.textContent = p.sensitive ? '含对话正文' : '不含对话正文';
      const n2 = doc.createElement('span');
      n2.className = 'data-meta';
      n2.textContent = p.what;
      const n3 = doc.createElement('span');
      n3.className = 'data-note';
      n3.textContent = '什么时候写：' + p.when + '　·　怎么清：' + p.how;
      /* CSS 把 .data-note 收成一行（-webkit-line-clamp: 1），这条文案却常常两行都放不下
         （「明文备份快照」那条的 how 就是被切在「…之外一…」）。原先只有样式注释里写着「悬停有
         title 气泡兜底」，实际谁也没挂：整行 <button> 的 title 被「打开目录」占着，被切掉的尾巴
         在任何地方都读不到。所以把全文挂到 note 自己身上 —— tooltip.js 取 closest('[title]')，
         最近的就是它，悬停读出整句；整行还是「打开目录」。 */
      n3.title = n3.textContent;
      const hint = doc.createElement('span');
      hint.className = 'data-open-hint';
      hint.textContent = '↗ 打开';
      row.append(n1, badge, n2, n3, hint);
      row.addEventListener('click', () => openDataDir(p.openKey));
      el.appendChild(row);
    }
  }

  // 「打开目录」出口（批次 13）：总览的数字来自主进程，看一眼也得有路。
  // 只递 key（root/store/blobs/debug/logs）—— 路径由主进程决定，渲染层拿不到「打开任意目录」的能力；
  // 目录不存在时主进程回 ok:false + 原因（debug/ 在没开调试模式时就是不存在），这里照原样显示，不掩盖。
  async function openDataDir(key) {
    let r = null;
    try { r = await api.dataOpenDir(key); }
    catch (e) { r = { ok: false, error: String(e && e.message ? e.message : e) }; }
    if (!r || !r.ok) { setDataStatus('打开失败：' + ((r && r.error) || '未知原因'), true); return; }
    setDataStatus(r.opened === false ? `（e2e 模式：未真开）已定位到：${r.path}` : `已在资源管理器中打开：${r.path}`);
  }

  /* ---------------- 出网台账查看器（2026-12「为什么我自己不可以读」） ----------------
     台账（egress.log）一直在记，但此前用户唯一的读法是打开目录拿记事本开生文件 ——
     或者让 agent 读给他总结：一个为了「让你知道数据去了哪」而建的账本，读它最顺手的
     方式竟是把内容再喂一次模型，又制造一次出网。这里补「读」这一层。
     纪律与本族一致：
       · **判定与解析在主进程**（egress.volumes / readVolume）：这里只递卷号（整数）、
         把回来的行摆出来；不拼路径、不自己解析生文件。
       · **只读**：整个查看器零写零删零出网 —— 读台账这个动作本身不该出现在台账里。
       · **读不到要说话**：ok:false 原样显示原因；「空表」与「读不到」绝不混为一谈。
       · **不丢行**：主进程解析不出的行也回（fields 空），这里照画（显示原始行），
         筛选时「全部种类」下永远可见 —— 审计查看器悄悄吞行比没有更糟。
     渲染全部走 textContent（台账值虽经 safe() 压平，渲染层在威胁模型里仍不算可信）。 */
  const EGRESS_KIND_LABEL = { chat: '聊天', title: '标题', models: '模型列表', balance: '余额' };
  let egressRows = []; // 当前卷的行（主进程已按新→旧排好）
  let egressVol = 0;

  function setEgressStatus(msg, isErr) {
    const el = $('#egress-status');
    if (!el) return;
    el.className = 'hint' + (isErr ? ' err' : '');
    el.textContent = msg || '';
  }

  // 卷下拉：0=当前卷，封卷按号排。读不到卷列表要说话，不静默空下拉。
  async function renderEgressVolumes() {
    const sel = $('#egress-vol');
    if (!sel) return;
    let r = null;
    try { r = await api.egressVolumes(); }
    catch (e) { r = { ok: false, error: String(e && e.message ? e.message : e) }; }
    if (!r || !r.ok) { egressVolListFailed = true; setEgressStatus('台账卷列表读取失败：' + ((r && r.error) || '未知原因'), true); return; }
    egressVolListFailed = false;
    const vols = Array.isArray(r.volumes) ? r.volumes : [];
    sel.innerHTML = '';
    if (!vols.length) {
      const opt = doc.createElement('option');
      opt.value = '0';
      opt.textContent = '当前卷（尚无文件）';
      sel.appendChild(opt);
      return;
    }
    for (const v of vols) {
      const opt = doc.createElement('option');
      opt.value = String(v.vol);
      opt.textContent = (v.vol === 0 ? '当前卷' : '第 ' + v.vol + ' 卷') + '（' + fmtBytes(v.bytes) + '）';
      sel.appendChild(opt);
    }
    // 保住用户当前选择（刷新后别跳回当前卷）；选中的卷没了（被清除）才回落 0
    const keep = vols.some((v) => v.vol === egressVol) ? egressVol : 0;
    sel.value = String(keep);
    egressVol = keep;
  }

  // 一行台账 → 一个可点的行按钮：时间/种类/主机/模型/字节/图片；点开在行下展开原始记录。
  function egressRowEl(row) {
    const f = row.fields || {};
    const btn = doc.createElement('button');
    btn.type = 'button'; // 设置页是 <form>：默认 submit 会顺手保存并关掉对话框（本族老纪律）
    btn.className = 'egress-row';
    const cells = [
      ['egress-time', row.time ? row.time.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '（无时间戳）'],
      ['egress-kind', EGRESS_KIND_LABEL[f.kind] || f.kind || '（未知）'],
      ['egress-host', f.host || '—'],
      ['egress-model', f.model || '—'],
      ['egress-bytes', f.bytes ? fmtBytes(parseInt(f.bytes, 10)) : '—'],
      ['egress-imgs', f.imgs && f.imgs !== '0' ? f.imgs + ' 图' : ''],
    ];
    for (const [cls, text] of cells) {
      const sp = doc.createElement('span');
      sp.className = cls;
      sp.textContent = text;
      btn.appendChild(sp);
    }
    const raw = doc.createElement('div');
    raw.className = 'egress-raw';
    raw.hidden = true;
    raw.textContent = row.raw || ''; // 原始行照登：rid/sid/sha/toolmask 等取证字段都在这
    btn.addEventListener('click', () => { raw.hidden = !raw.hidden; });
    const wrap = doc.createElement('div');
    wrap.className = 'egress-row-wrap';
    wrap.append(btn, raw);
    return wrap;
  }

  function renderEgressRows() {
    const el = $('#egress-view');
    if (!el) return;
    const kindSel = $('#egress-kind');
    const kind = kindSel ? kindSel.value : '';
    el.innerHTML = '';
    // 筛选只影响显示；「全部种类」下每一行（含解析不出的）都可见 —— 不许悄悄吞行
    const rows = kind ? egressRows.filter((r) => r.fields && r.fields.kind === kind) : egressRows;
    if (!rows.length) {
      const hint = doc.createElement('div');
      hint.className = 'hint';
      hint.textContent = egressRows.length ? '这一卷里没有「' + (EGRESS_KIND_LABEL[kind] || kind) + '」种类的记录（共 ' + egressRows.length + ' 行，换「全部种类」可见）。' : '这一卷是空的。';
      el.appendChild(hint);
      return;
    }
    for (const row of rows) el.appendChild(egressRowEl(row));
  }

  // 读当前选中的卷。vol 只递整数；解析/排序/封顶都在主进程。
  async function loadEgressVolume(vol) {
    const el = $('#egress-view');
    const n = Number.isInteger(vol) ? vol : parseInt(vol, 10) || 0;
    egressVol = n;
    if (el) el.textContent = '正在读取…';
    let r = null;
    try { r = await api.egressRead(n); }
    catch (e) { r = { ok: false, error: String(e && e.message ? e.message : e) }; }
    if (!r || !r.ok) {
      egressRows = [];
      if (el) { el.innerHTML = ''; const hint = doc.createElement('div'); hint.className = 'hint err'; hint.textContent = (r && r.error) || '读取失败：未知原因'; el.appendChild(hint); }
      setEgressStatus('');
      return;
    }
    egressRows = Array.isArray(r.rows) ? r.rows : [];
    renderEgressRows();
    const summary = '共 ' + r.total + ' 条' + (r.truncated ? '（只显示最新 ' + egressRows.length + ' 条，更早的在本卷文件里）' : '') + ' · 新→旧 · 点行展开原始记录（rid/sha 等取证字段）';
    // 卷列表刚失败过：原因留在状态行，条数并进同一行 —— 不许「共 N 条」把失败盖掉
    if (egressVolListFailed) {
      const el2 = $('#egress-status');
      const prev = el2 ? el2.textContent : '';
      setEgressStatus(prev + ' · ' + summary, true);
    } else {
      setEgressStatus(summary);
    }
  }

  async function refreshEgress() {
    await renderEgressVolumes();
    await loadEgressVolume(egressVol);
  }

  // 卷列表失败的旗子：renderEgressVolumes 失败时已把原因写进状态行，
  // loadEgressVolume 成功收尾时**不许把它盖掉**（否则用户只看到「共 N 条」，以为一切正常）。
  let egressVolListFailed = false;

  // 接线（app.js 的 bind 调 bindDataActions 时一并接上）：非破坏性动作，不走两段式确认。
  function bindEgressViewer() {
    const btn = $('#egress-refresh');
    if (btn && btn.addEventListener) btn.addEventListener('click', () => refreshEgress());
    const volSel = $('#egress-vol');
    if (volSel && volSel.addEventListener) volSel.addEventListener('change', () => loadEgressVolume(parseInt(volSel.value, 10) || 0));
    const kindSel = $('#egress-kind');
    if (kindSel && kindSel.addEventListener) kindSel.addEventListener('change', () => renderEgressRows());
  }

  // 清除调试日志：debug/ 是「第二个明文库」（完整请求体 + 原始响应）。删它不影响会话与图片。
  async function clearDebugLogs() {
    if (!confirmFn('清除 userData\\debug 下的全部调试日志？\n\n里面有完整请求体（含工具调用的参数），删掉不影响会话与图片。')) return;
    const r = await api.dataClearDebug();
    if (!r || !r.ok) { setDataStatus('清除失败：' + ((r && r.error) || '未知原因'), true); return; }
    setDataStatus(`已清除 ${r.removed} 份调试日志（回收 ${fmtBytes(r.bytes)}）`);
    renderDataSummary();
  }

  // 清除工具输出副本（安全批次第 4 步）：tool-outputs/ 是大工具结果的完整原文（未掩码）。
  // 清掉后旧对话里的 spill 引用读不到全文（预览仍在）—— 确认文案把这句说出来，不许静默。
  async function clearToolOutputs() {
    if (!confirmFn('清除 userData\\tool-outputs 下的全部工具输出副本？\n\n里面是超大工具结果的完整原文。清掉后，旧对话里那些「已外置」的结果只剩首尾预览，读不回全文；会话与图片不受影响。')) return;
    const r = await api.dataClearToolOutputs();
    if (!r || !r.ok) { setDataStatus('清除失败：' + ((r && r.error) || '未知原因'), true); return; }
    setDataStatus(`已清除 ${r.removed} 份工具输出副本（回收 ${fmtBytes(r.bytes)}）`);
    renderDataSummary();
  }

  // 清理孤儿图片：先让主进程清点（含同款护栏），再拿它的结论去删 —— 中间不在渲染层重算
  async function gcOrphanBlobs() {
    const pre = await api.dataOrphanBlobs();
    if (!pre || !pre.ok) { setDataStatus('清点失败：' + ((pre && pre.error) || '未知原因'), true); return; }
    const rep = pre.report;
    if (rep.refused) { setDataStatus('已拒绝：' + rep.reason, true); return; }
    const n = rep.orphans.length + rep.tmp.length;
    if (!n) { setDataStatus('没有孤儿图片，无需清理'); return; }
    const more = rep.tmp.length ? ` 与 ${rep.tmp.length} 个半成品 .tmp` : '';
    if (!confirmFn(`删除 ${rep.orphans.length} 张孤儿图片${more}（共 ${fmtBytes(rep.orphanBytes + rep.tmpBytes)}）？\n\n「孤儿」= 没有任何会话引用它们。`)) return;
    const r = await api.dataGcOrphans();
    if (!r || !r.ok) { setDataStatus('清理失败：' + ((r && r.error) || '未知原因'), true); return; }
    setDataStatus(`已删除 ${r.removed} 个文件（回收 ${fmtBytes(r.bytes)}${r.failed ? '，' + r.failed + ' 个失败（可能被占用）' : ''}）`);
    renderDataSummary();
  }

  // 删除迁移备份：.bak / .bak-pre-blobs / store.backup-*.json —— 都是**完整明文快照**，永不自动过期
  async function clearDataBackups() {
    const pre = await api.dataSummary();
    const names = (pre && pre.ok && pre.summary && pre.summary.backups.names) || [];
    if (!names.length) { setDataStatus('没有迁移备份可删'); return; }
    if (!confirmFn(`删除这 ${names.length} 个备份文件？\n\n${names.join('\n')}\n\n它们是完整明文快照（老格式 / 损坏时的副本），删掉不影响当前会话。`)) return;
    const r = await api.dataClearBackups();
    if (!r || !r.ok) { setDataStatus('删除失败：' + ((r && r.error) || '未知原因'), true); return; }
    setDataStatus(`已删除 ${r.removed} 个备份（回收 ${fmtBytes(r.bytes)}）`);
    renderDataSummary();
  }

  // 清除运行日志：logs/（streams.log 与它的轮转档 .1）。开发期取证用，删它不影响会话与图片。
  async function clearRunLogs() {
    const r = await api.dataClearLogs();
    if (!r || !r.ok) { setDataStatus('清除失败：' + ((r && r.error) || '未知原因'), true); return; }
    if (!r.removed) { setDataStatus('没有运行日志可删'); return; }
    setDataStatus(`已清除 ${r.removed} 份运行日志（回收 ${fmtBytes(r.bytes)}）`);
    renderDataSummary();
  }

  // 清除已保存的密钥（隐私批次 8）：把各 provider 的 apiKey 与阿里云 akSecret 从 store.json 里抹掉。
  // 与「留空 = 不改动」的保存语义互相独立 —— 这是显式的「我不要了」，走主进程专线。
  async function clearSavedKeys() {
    if (!confirmFn('清除已保存的全部 API Key 与 AccessKey Secret？\n\n它们会从 store.json 里被抹掉，不可恢复（要重新填写才能继续对话）。\n会话、图片、日志不受影响。')) return;
    const r = await api.dataClearKeys();
    if (!r || !r.ok) { setDataStatus('清除失败：' + ((r && r.error) || '未知原因'), true); return; }
    // 主进程已改并落盘 → 同步内存态，免得界面还按「已保存」显示，用户以为没删掉
    for (const p of state.settings.providers || []) { p.apiKey = ''; p.hasApiKey = false; }
    state.settings.aliyunAkSecret = '';
    state.settings.hasAkSecret = false;
    syncProviderToFields();
    setDataStatus(`已清除 ${r.count} 处密钥（模型服务 API Key + 阿里云 Secret）`);
    renderDataSummary();
  }

  // 一键清干净并退出（隐私批次 8）：副本全清（调试日志 / 运行日志 / 备份与半成品 / 孤儿图片）后退出应用。
  // **不动 store.json 本体** —— 那是用户的数据，管它的按钮是「删除全部会话」。
  async function clearEverythingAndQuit() {
    if (!confirmFn('清除本应用在 userData 里留下的全部副本？\n\n· 调试日志（完整请求体 + 响应原文）\n· 运行日志\n· 备份与半成品（完整明文快照）\n· 孤儿图片\n\n会话内容本身（store.json）不会被删除 —— 要删它请用「删除全部会话」。\n清完后应用会退出。')) return;
    setDataStatus('正在清除…');
    const r = await api.dataClearAll();
    if (!r || !r.ok) {
      const detail = (r && r.errors && r.errors.length) ? r.errors.join('；') : ((r && r.error) || '未知原因');
      setDataStatus('清除未全部成功：' + detail, true);
      renderDataSummary();
      return;
    }
    const bytes = ((r.debug && r.debug.bytes) || 0) + ((r.logs && r.logs.bytes) || 0)
      + ((r.backups && r.backups.bytes) || 0) + ((r.blobs && r.blobs.bytes) || 0);
    setDataStatus(`已清除全部副本（回收 ${fmtBytes(bytes)}），正在退出…`);
    setTimeoutFn(() => { try { api.quitApp(); } catch {} }, 600);
  }

  // 删除全部会话：**不走软删除的撤销条**（十个会话要弹十次、且 10 秒窗口里还留着旧数据），
  // 但确认条要把话说全：不可撤销、图片与日志不受影响（各有各的按钮）。
  async function clearAllSessions() {
    const n = state.sessions.length + (state.draft && state.draft.messages.length ? 1 : 0);
    if (!n) { setDataStatus('当前没有会话'); return; }
    if (!confirmFn(`删除全部 ${n} 个会话？\n\n这一步不可撤销（撤销条对「全部删除」不适用）。\n图片与调试日志不受影响，可用上面的按钮另行清理。`)) return;
    // 在途流必须先掐掉：孤儿流跑完会往已删会话里写（与 softDelete 同一个理由，这里要一次性掐全部）
    for (const st of state.streams.values()) { try { api.chatStop(st.requestId); } catch {} }
    state.streams.clear();
    state.streamsById.clear();
    commitPendingDelete(); // 有挂起的撤销条先落地，否则 10 秒后它会把旧会话再 splice 回来
    state.sessions = [];
    state.draft = null;
    state.activeId = null;
    state.attachments = [];
    clearToolConfirmUI(false);
    setSendMode('send');
    disableInput(false);
    renderAttachRow();
    renderSidebar();
    renderMessages();
    saveNow(); // 显式动作，立刻落盘（不走 600ms 防抖）
    setDataStatus(`已删除全部 ${n} 个会话`);
    renderDataSummary();
  }

  /* ---------------- 用量看板 ---------------- */

  let usageOpenSeq = 0;      // 并发闸门：连点两下时只让最后那次的结果落屏（旧结果晚到不覆盖新结果）
  let usageRendered = false; // 画过一次没有：画过就亮旧数（不闪屏），没画过才摆「正在统计…」

  /* 占位（只在还没画过数据时用）：数字格与柱区各说一句人话 —— 窗已经弹出来了，别让用户对着空白猜。 */
  function setUsagePlaceholder(txt, label) {
    const setText = (sel, v) => { const el = $(sel); if (el) el.textContent = v; };
    setText('#usage-total-input', txt);
    setText('#usage-total-output', txt);
    setText('#usage-total-cost', txt);
    setText('#usage-total-cost-label', label);
    const chart = $('#usage-chart');
    if (chart) chart.innerHTML = '<div class="usage-empty">' + label + '</div>';
    const top = $('#usage-top');
    if (top) top.innerHTML = '';
    const models = $('#usage-models');
    if (models) models.innerHTML = '';
  }
  /* 窗内错误条：窗已经开了（见 openUsageDialog 第一段），错误就必须说在窗里 ——
     setDataStatus 那行在设置页的「本地数据」区，被 modal 盖着，用户根本看不到。 */
  function setUsageError(msg) {
    const el = $('#usage-error');
    if (!el) return;
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  async function openUsageDialog() {
    /* 2026-12「用量面板点开要等」第一刀（渲染层）：showModal 原来压在函数最后一行 ——
       await getUsageStats 的每一毫秒，用户看到的都是「点了没反应」。现在先开窗（画过就亮旧数，
       没画过摆「正在统计…」），数据回来只填字段。
       顺手修掉一个真 bug：慢的时候用户会连点两次，第二次 showModal 打在**已打开**的 dialog 上
       会抛 InvalidStateError —— 所以这里必须判 open（面板先开之后这事更容易发生）。 */
    const dlg = $('#usage-dialog');
    if (dlg && !dlg.open) dlg.showModal();
    const seq = ++usageOpenSeq;
    if (!usageRendered) setUsagePlaceholder('…', '正在统计…');
    setUsageError('');
    const stats = await api.getUsageStats();
    if (seq !== usageOpenSeq) return; // 期间又点了一次：这次结果已过期，让最新那次说话
    /* 阶段④：主进程可能回 {ok:false,error}（占位行读不回时 getUsageStats 抛，ipc 收住）。
       不验形状的话下一行 stats.totalInput 是 undefined → formatTokens 里 TypeError，
       用户看到的是「点了用量看板没反应」。失败要说话（与 setDataStatus 同一条纪律）。 */
    if (!stats || stats.ok === false || typeof stats.totalInput !== 'number') {
      const msg = '用量统计读不出来：' + String((stats && stats.error) || '主进程没有返回有效数据') + '（会话内容仍在盘上，没有丢）';
      setDataStatus(msg, true);             // 设置页那份状态行照旧（有历史可查）
      setUsageError(msg);                   // 窗里也说一份 —— 用户眼前的是窗
      if (!usageRendered) setUsagePlaceholder('—', '统计失败'); // 别让「正在统计…」永远停在那
      return;
    }

    $('#usage-total-input').textContent = formatTokens(stats.totalInput);
    $('#usage-total-output').textContent = formatTokens(stats.totalOutput);
    $('#usage-total-cost').textContent = `¥${stats.totalCost.toFixed(2)}`;
    /* 对账口径明说（2026-12「用量和费用合计和官方界面的出入很大」）：
       ① 总费用只是**已计价部分**的估算 —— 有未配价的账时明说有多少 tokens 算不出钱；
       ② 官方账单按阶梯价/缓存折扣/思考模式计费，本地按价目表单价估，长上下文/缓存命中会有出入。
       这两句不说，用户拿估算值对官方账单必然困惑（旧标签「估算总费用」四个字担不起这个解释）。 */
    const costLabel = $('#usage-total-cost-label');
    if (costLabel) {
      const unpriced = (stats.unpricedInput || 0) + (stats.unpricedOutput || 0);
      const cacheHit = stats.cacheHitInput || 0;
      const cacheNote = cacheHit > 0 ? ` · 含 ${formatTokens(cacheHit)} 缓存命中输入（按折扣价计）` : '';
      costLabel.textContent = (unpriced > 0
        ? `已计价部分估算（元）· 另有 ${formatTokens(unpriced)} tokens 未配价`
        : '估算总费用（元）· 按单价估，阶梯折扣未计') + cacheNote;
    }

    // 每日花费柱：只看最近 14 天，柱高 = 当日花费 / 最高日。看板要一眼看出「最近在不在花钱」，
    // 不是让人读逐日台账（旧版按天表几十行，真正有用的信息被淹掉）
    const days = Object.keys(stats.byDay).sort().slice(-14);
    const maxCost = days.length ? Math.max(1e-9, ...days.map((d) => stats.byDay[d].cost)) : 1;
    $('#usage-chart').innerHTML = days.length
      ? days.map((d) => {
        const v = stats.byDay[d];
        const h = Math.max(3, Math.round((v.cost / maxCost) * 88));
        return `<div class="bar-col" title="${d}　¥${v.cost.toFixed(2)}　入 ${formatTokens(v.input)} / 出 ${formatTokens(v.output)}"><span class="bar" style="height:${h}%"></span><span class="bar-day">${d.slice(5)}</span></div>`;
      }).join('')
      : '<div class="usage-empty">还没有用量记录</div>';

    // 花费 Top5 会话：有账就列（tokens>0），按花费降序、同花费按 tokens 降序。
    // 旧实现只列 cost>0 —— 价目表里没配的模型整行消失，用户看到的就是「我的千问数据一点也没在里面」。
    // 没配价的照实列出来、费用栏写「未配价」：账的存在性与计价是两件事，不许因为没配价把账藏掉。
    // 「未配价」与「¥0.00」分得开：会话级 priced 由主进程按查价命中聚合（免费模型配了 0 价也算已计价）；
    // 老主进程没这个字段时回落 cost>0 判（升级期两半截版本错位也不撒谎）。
    const top = Object.values(stats.bySession).filter((s) => (s.input + s.output) > 0)
      .sort((a, b) => (b.cost - a.cost) || ((b.input + b.output) - (a.input + a.output))).slice(0, 5);
    $('#usage-top').innerHTML = top.length
      ? top.map((s, i) => {
        const priced = s.priced !== undefined ? !!s.priced : s.cost > 0;
        return `<div class="top-row"><span class="top-rank">${i + 1}</span><span class="top-title">${escapeHtml(s.title)}</span>` +
          `<span class="top-tokens">${formatTokens(s.input + s.output)} tokens</span><span class="top-cost">${priced ? '¥' + s.cost.toFixed(2) : '未配价'}</span></div>`;
      }).join('')
      : '<div class="usage-empty">还没有用量记录</div>';

    // 按模型一览（2026-12「计量面板一点也不准」）：每个用过的模型一行，tokens 常显、
    // 费用只在真查到价时显示金额（未配价的写明「未配价」并指路下面的价目表）。
    // 排序与 Top 会话同一条：花费降序 → tokens 降序（没配价的沉底但**不消失**）。
    const byModel = stats.byModel || {};
    const models = Object.keys(byModel).map((k) => Object.assign({ key: k }, byModel[k]))
      .sort((a, b) => (b.cost - a.cost) || ((b.input + b.output) - (a.input + a.output)));
    const modelEl = $('#usage-models');
    if (modelEl) {
      modelEl.innerHTML = models.length
        ? models.map((m) => {
          const label = m.model || '(未知模型)';
          const pidNote = m.key.indexOf('::') >= 0 ? ` <span class="model-prov">${escapeHtml(m.key.slice(0, m.key.indexOf('::')))}</span>` : '';
          return `<div class="model-row"><span class="model-name" title="${escapeHtml(m.key)}">${escapeHtml(label)}${pidNote}</span>` +
            `<span class="model-tokens">入 ${formatTokens(m.input)} / 出 ${formatTokens(m.output)}</span>` +
            `<span class="model-cost">${m.priced ? '¥' + m.cost.toFixed(2) : '<span class="model-unpriced">未配价</span>'}</span></div>`;
        }).join('')
        : '<div class="usage-empty">还没有用量记录</div>';
    }

    lastByModel = stats.byModel || null;
    renderPricingEditor(stats.pricing, stats.byModel);
    const st = $('#pricing-status');
    if (st) st.textContent = '';
    renderUsageBalance(stats.usageBalance);
    usageRendered = true; // 从这一刻起：再开面板先亮旧数，不擦成「正在统计…」（showModal 在函数开头已做）
    /* 自动查余额（2026-12 计量第二刀，用户「一样的废」：余额卡要手点刷新才有数=废）。
       开看板即后台查一轮，但**快照新鲜（5 分钟内）就不查** —— 反复开关看板不该反复出网。
       不 await：看板先开（快照秒显），查完只重画余额卡。失败要说话（refreshUsageBalance 内建）。 */
    const snaps = stats.usageBalance || {};
    const newest = Math.max(0, ...Object.values(snaps).map((s) => (s && s.at) || 0));
    if (Date.now() - newest > 5 * 60 * 1000) refreshUsageBalance();
  }

  /* ---------------- 官方账户余额（2026-12 计量面板重做） ----------------
     用户「能不能把 deepseek 或者千问等官网的数据统计下来」：看板顶部摆官网真数。
     · 快照秒显（stats.usageBalance，主进程 setBalanceSnapshot 落盘），开看板不等网络；
     · 「刷新」向官网查一次（api.fetchBalance，走 balance:fetch 同一条出网路 + 台账），
       查完主进程已落快照，这里只重画；失败要说话，不清已有快照。
     · 只读余额数字，不碰密钥；每个 provider 一行（DeepSeek 用 API Key、阿里云用 AccessKey，
       主进程按 baseUrl 自动分流，渲染层不重判）。 */
  function balanceProviderName(pid) {
    const all = (state && state.settings && state.settings.providers) || [];
    const p = all.find((x) => x && x.id === pid);
    // 显示名由 Base URL 推（shared/provider-names.js，2026-12）：看板上的名字要和模型钮、下拉分组一致，
    // 不能一边写「阿里」一边写「阿里云百炼」。模块缺席（node/vm 测试）回落老口径 p.name。
    const lib = (typeof window !== 'undefined' && window.SanchoProviderNames) || null;
    if (p) return (lib && lib.labelOf) ? lib.labelOf(p, all) : String(p.name || p.id || '');
    if (pid === '(settings)') return '当前模型服务';
    if (pid === '(unknown)' || pid === '') return '已删除的模型服务';
    return pid;
  }
  /* 快照键判定与主进程共用 shared/pricing.js（2026-12 计量第三刀）：
     浏览器走 window.SanchoPricing（index.html 先加载）；node require 本模块时走 require；
     vm 沙箱测试（test-send-anchor 等）两者都没有 —— 回落一份同正则的本地判定。
     正则只有一行，与 shared 的 SNAPSHOT_RE 逐字相同（test-privacy-usage [7d] 钉着
     PU.isSnapshotKey 与 shared 判定一致，分叉会红）。 */
  const pricingLib = (typeof window !== 'undefined' && window.SanchoPricing)
    ? window.SanchoPricing
    : (typeof require === 'function' ? require('../shared/pricing') : { isSnapshotKey: (k) => /-\d{4}-\d{2}-\d{2}$/.test(String(k).split('::').pop()) });

  /* 谁查得了官方余额（DeepSeek 官方 / 阿里云百炼）= 一份真源 shared/balance-kind.js：
     浏览器走 window.SanchoBalanceKind（index.html 先加载），node 直测走 require；
     两样都没有（vm 沙箱）时一律 ''（= 一家都不查）—— 宁可这张卡空着，也**不许**再退回
     「不认识就当阿里云」那条老路（那正是「未填写 Base URL ¥14.28」的成因）。 */
  const balanceKindLib = (typeof window !== 'undefined' && window.SanchoBalanceKind)
    ? window.SanchoBalanceKind
    : (typeof require === 'function' ? require('../shared/balance-kind') : null);
  const balanceKindOf = (u) => (balanceKindLib ? balanceKindLib.balanceKindOf(u) : '');

  let lastByModel = null; // 开看板时的用量分桶（保存价目后重画编辑器的折叠判定用）
  let lastBalanceSnaps = {}; // 最近一次画过的快照（刷新后本地合并用，不整库重读）
  function renderUsageBalance(snaps) {
    const box = $('#usage-balance');
    if (!box) return;
    lastBalanceSnaps = snaps || {};
    const entries = Object.entries(snaps || {});
    if (!entries.length) {
      box.innerHTML = '<div class="usage-empty">还没有官方余额记录 —— 点「刷新」向官网查一次（DeepSeek 用 API Key，阿里云用 AccessKey）</div>';
      return;
    }
    box.innerHTML = entries.map(([pid, s]) => {
      const name = escapeHtml(balanceProviderName(pid));
      if (!s || s.ok !== true) {
        const err = escapeHtml((s && s.error) || '查询失败');
        const when = s && s.at ? '（' + fmtWhen(s.at) + '）' : '';
        return `<div class="balance-row"><span class="balance-name">${name}</span><span class="balance-val balance-err">查询失败：${err}${when}</span></div>`;
      }
      const cur = s.currency === 'CNY' ? '¥' : (s.currency || '') + ' ';
      const cash = s.cash ? ` <span class="balance-cash">现金 ${cur}${escapeHtml(s.cash)}</span>` : '';
      const when = s.at ? `<span class="balance-when">${fmtWhen(s.at)}</span>` : '';
      return `<div class="balance-row"><span class="balance-name">${name}</span><span class="balance-val">${cur}${escapeHtml(s.available)}${cash}</span>${when}</div>`;
    }).join('');
  }
  async function refreshUsageBalance() {
    const btn = $('#usage-balance-refresh');
    const box = $('#usage-balance');
    if (btn && btn.disabled) return;
    if (btn) { btn.disabled = true; btn.textContent = '查询中…'; }
    /* 逐个 provider 查（主进程按 baseUrl 分流 DeepSeek/阿里云）；一家都没配的老库才查「当前模型服务」。
       **只查查得了官方余额的**（shared/balance-kind.js 一份真源）：空条目 / 自建网关 / 本机那些
       原先被当阿里云查，把**全局那家**的余额记到它们自己名下 —— 看板上长出一行认不出是谁的
       假余额（2026-12 报障：「未填写 Base URL ¥14.28」，与「阿里云百炼」那行一模一样）。 */
    const providers = (state && state.settings && state.settings.providers) || [];
    const pids = providers.length
      ? providers.filter((p) => p && balanceKindOf(p.baseUrl)).map((p) => p.id)
      : [''];
    let anyOk = false;
    const results = [];
    for (const pid of pids) {
      let r;
      try { r = await api.fetchBalance({ providerId: pid }); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      results.push(r || { ok: false, error: '主进程没有返回有效数据' });
      if (r && r.ok) anyOk = true;
    }
    if (btn) { btn.disabled = false; btn.textContent = '刷新'; }
    /* 查完只重画余额卡：主进程 balance:fetch 已把快照落盘，但这里**不再整库重读**
       （getUsageStats 在 v1 是整库重聚合 —— 刷个余额卡把全库读一遍正是「卡」的来源之一）。
       快照形状与 fetchBalance 返回值一致（ok/available/currency/cash/error），本地拼 at 即可；
       失败要说话，不清已有快照。 */
    const merged = Object.assign({}, lastBalanceSnaps);
    for (let i = 0; i < pids.length; i++) {
      const pid = pids[i] || '(settings)';
      const r = results[i];
      merged[pid] = Object.assign({}, r, { at: Date.now() });
    }
    renderUsageBalance(merged);
    if (box && !anyOk && !Object.keys(merged).length) {
      // 一家都没查 = 没有查得了官方余额的服务商（空条目/自建网关/本机）或老库连一家都没配 ——
      // 别把「没得查」说成「Key 填错了」（那是两回事，用户会去反复检查一把没问题的钥匙）
      box.innerHTML = providers.length
        ? '<div class="usage-empty">还没有能查官方余额的模型服务 —— 目前只支持阿里云百炼与 DeepSeek 官方</div>'
        : '<div class="usage-empty balance-err">余额查询失败，请检查模型服务的 API Key / AccessKey 是否已填</div>';
    }
  }

  function formatTokens(n) {
    if (n >= 1000000) return `${(n / 1000000).toFixed(2)}M`;
    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
    return n.toString();
  }

  // 价目表编辑器 v2：撤掉「上移/下移/逐格灰框」——顺序仍是要保存的数据（同档决胜偏好序），
  // 但调序这件低频事不值得常驻两个钮：删除保留，新增走末行；顺序调整靠删除后重加（价目表
  // 通常十几行，真需要精调顺序时重加一次比盯着 ↑↓ 快）。行内输入平时透明，视觉重量降到最低。
  function bindPricingRow(row) {
    const del = row.querySelector('.pricing-del');
    if (del) del.addEventListener('click', () => row.remove());
  }

  function pricingRow(model, inp, out, note, cacheInp) {
    const row = doc.createElement('div');
    row.className = 'pricing-row';
    row.dataset.model = model;
    /* 三价（2026-12 计量第二刀）：输入（缓存未命中）/ 输入（缓存命中，可空=按输入价计）/ 输出。
       DeepSeek 命中价约为未命中 1/10 —— 没有这一格，命中账全按全价计，费用虚高几倍。 */
    const ci = cacheInp != null ? cacheInp : '';
    row.innerHTML =
      `<span class="pricing-model">${escapeHtml(model)}</span>` +
      `<span class="pricing-nums"><input type="number" step="0.01" value="${inp}" data-field="input" aria-label="输入价（缓存未命中）" title="输入价（缓存未命中），元/百万 tokens" /><span class="slash">/</span><input type="number" step="0.01" value="${ci}" data-field="cacheInput" aria-label="输入价（缓存命中）" title="输入价（缓存命中），留空=按输入价计" placeholder="命中" /><span class="slash">/</span><input type="number" step="0.01" value="${out}" data-field="output" aria-label="输出价" title="输出价，元/百万 tokens" /></span>` +
      `<input type="text" value="${escapeHtml(note)}" data-field="note" placeholder="一句话注解（可选）" />` +
      `<button class="pricing-del" type="button" aria-label="删除此模型">✕</button>`;
    bindPricingRow(row);
    return row;
  }

  /* 价目编辑器排序（2026-12 计量面板重做，用户「不要列那么多我根本不用的模型价格」）：
     用过的模型排最前（按 tokens 降序），没用过的沉底但**不删**（那是账本，删键=毁账）。
     byModel 的键是 pk（providerId::model）或裸键 —— 价目表键可能是任一种，
     所以「用过」判定要双向匹配：价目键 k 命中 byModel[k]，或某个 byModel 键以 ::k 结尾。
     不传 byModel（老调用方/单测）时保持原插入序，行为逐字不变。 */
  function pricingUsageRank(pricing, byModel) {
    const keys = Object.keys(pricing || {});
    if (!byModel || typeof byModel !== 'object') return keys;
    const usedTokens = (k) => {
      let sum = 0;
      for (const [mk, mv] of Object.entries(byModel)) {
        if (mk === k || mk.endsWith('::' + k)) sum += (mv.input || 0) + (mv.output || 0);
      }
      return sum;
    };
    return keys
      .map((k, i) => ({ k, i, used: usedTokens(k) }))
      .sort((a, b) => (b.used - a.used) || (a.i - b.i)) // 用过的按量降序；同量/都没用过保持原序（稳定）
      .map((x) => x.k);
  }

  function renderPricingEditor(pricing, byModel) {
    const editor = $('#pricing-editor');
    editor.innerHTML = '';
    /* 折叠（2026-12 计量第三刀，用户「不还是一堆我用都没用过的模型摆着，什么用的都没有」）：
       上一刀只做「用过的排前、没用过的沉底」—— 几十个没用过的键还是全摆着，等于没治。
       这一刀：没用过的键收进「其他模型」折叠区（默认收起），主列表只留用过的。
       **不删任何键**：折叠区的行仍在 DOM 里，savePricing 按文档序全量读 —— 账本一分不丢。
       没有 byModel（老调用方/单测）时不折叠，行为逐字不变。 */
    const ranked = pricingUsageRank(pricing, byModel);
    let main = ranked, folded = [];
    if (byModel && typeof byModel === 'object') {
      const usedTokens = (k) => {
        let sum = 0;
        for (const [mk, mv] of Object.entries(byModel)) {
          if (mk === k || mk.endsWith('::' + k)) sum += (mv.input || 0) + (mv.output || 0);
        }
        return sum;
      };
      main = ranked.filter((k) => usedTokens(k) > 0);
      folded = ranked.filter((k) => usedTokens(k) === 0);
    }
    for (const model of main) {
      const p = pricing[model];
      editor.appendChild(pricingRow(model, p.input, p.output, p.note || '', p.cacheInput));
    }
    if (folded.length) {
      const snapN = folded.filter((k) => pricingLib.isSnapshotKey(k)).length;
      const det = doc.createElement('details');
      det.className = 'pricing-fold';
      const sum = doc.createElement('summary');
      sum.textContent = `其他模型 · ${folded.length} 个没用过${snapN ? `（含 ${snapN} 个带日期的历史快照版本）` : ''} —— 点开可改价/删除`;
      det.appendChild(sum);
      for (const model of folded) {
        const p = pricing[model];
        det.appendChild(pricingRow(model, p.input, p.output, p.note || '', p.cacheInput));
      }
      editor.appendChild(det);
    }
    const add = doc.createElement('div');
    add.className = 'pricing-row add';
    add.innerHTML =
      '<input type="text" data-field="new-model" placeholder="添加模型：模型 ID（分模型服务计价写 providerId::模型ID）" />' +
      '<button class="pricing-add" type="button" aria-label="添加">＋ 添加</button>';
    add.querySelector('.pricing-add').addEventListener('click', () => {
      const model = add.querySelector('[data-field="new-model"]').value.trim();
      if (!model) return;
      editor.insertBefore(pricingRow(model, 0, 0, ''), add);
      add.querySelector('[data-field="new-model"]').value = '';
    });
    editor.appendChild(add);
  }

  // 保存：按**文档顺序**读（querySelectorAll 就是文档序）—— 那一列顺序立即成为新一轮同档决胜的偏好序
  async function savePricing() {
    const pricing = {};
    doc.querySelectorAll('#pricing-editor .pricing-row[data-model]').forEach(row => {
      const model = row.dataset.model;
      const input = parseFloat(row.querySelector('[data-field="input"]').value) || 0;
      const output = parseFloat(row.querySelector('[data-field="output"]').value) || 0;
      const note = (row.querySelector('[data-field="note"]').value || '').trim();
      const entry = { input, output, currency: 'CNY', note };
      /* 缓存命中价：留空 = 不写字段（记账回落输入价，与老行为逐分相同）；填 0 是合法价（免费） */
      const ciEl = row.querySelector('[data-field="cacheInput"]');
      const ciRaw = ciEl ? String(ciEl.value).trim() : '';
      if (ciRaw !== '' && isFinite(parseFloat(ciRaw))) entry.cacheInput = parseFloat(ciRaw);
      pricing[model] = entry;
    });
    await api.updatePricing(pricing);
    state.settings.pricing = pricing;
    /* 保存后重画（2026-12 计量第三刀）：删掉的键立即从界面消失 —— 否则用户点了 ✕ 又保存，
       行还摆着，以为没删掉。lastByModel 是开看板时那份用量（保存不动用量，无需重读整库）。 */
    renderPricingEditor(pricing, lastByModel);
    // 不用 alert（系统方框）：底行小字确认，1.6 秒后自灭
    const st = $('#pricing-status');
    if (st) {
      st.textContent = '已保存';
      setTimeoutFn(() => { if (st.textContent === '已保存') st.textContent = ''; }, 1600);
    }
  }

  /* 同步官方价（2026-12「每次新出的模型都要手动改真的麻烦」）：
     拉阿里云定价页 → 主进程只补缺键 → 回读统计重画整个看板（历史账立即按新价重算）。
     纪律：
       · **合并/落盘全在主进程**（price-sync.syncPricing）——渲染层不碰「哪个键该补」的判定，
         更不拿编辑器里**未保存的草稿**去合并（那会把用户还没想好的改动一起落盘）；
       · 同步成功后 openUsageDialog 重读重画：编辑器草稿被官方合并后的**已落盘表**替换 ——
         这是有意的：同步本身就是「落盘」动作，草稿若还在，界面上显示的表和账上的表就不是同一份；
       · 失败要说话且**不清草稿**（ok:false 只写状态行，编辑器原样保留）；
       · 转圈期间禁用按钮（防连点并发拉两次页面）。 */
  async function syncOfficialPricing() {
    const btn = $('#sync-pricing');
    const st = $('#pricing-status');
    if (btn && btn.disabled) return;
    if (btn) { btn.disabled = true; btn.textContent = '同步中…'; }
    if (st) st.textContent = '正在拉取阿里云官方定价页…';
    let res;
    try {
      res = await api.syncPricing();
    } catch (e) {
      res = { ok: false, error: String((e && e.message) || e) };
    }
    if (btn) { btn.disabled = false; btn.textContent = '同步官方价'; }
    if (!res || res.ok === false) {
      if (st) st.textContent = '同步失败：' + String((res && res.error) || '主进程没有返回有效数据');
      return;
    }
    const n = Array.isArray(res.added) ? res.added.length : 0;
    await openUsageDialog(); // 重读统计 + 重画编辑器（历史账按新价重算）；openUsageDialog 会清状态行
    const st2 = $('#pricing-status');
    const snapNote = res.skippedSnapshots ? `；跳过 ${res.skippedSnapshots} 个带日期的历史快照版本（不往表里灌没用的键）` : '';
    if (st2) st2.textContent = (n
      ? `已补 ${n} 个模型的官方价（华北2原价首档；你已有的价一分未动），历史账已重算`
      : '官方价都已在表里，没有新增（你已有的价一分未动）') + snapNote;
  }

  /* 破坏性按钮的接线入口（app.js 的 bind 调它）：每个 id 包一层两段式确认。
     放在模块里而不是 app.js：护栏与它保护的动作住在一起，加新按钮时不会漏包。 */
  const GUARDED = {
    '#data-clear-debug': clearDebugLogs,
    '#data-clear-tool-outputs': clearToolOutputs,
    '#data-gc-blobs': gcOrphanBlobs,
    '#data-clear-backups': clearDataBackups,
    '#data-clear-sessions': clearAllSessions,
    '#data-clear-logs': clearRunLogs,
    '#data-clear-keys': clearSavedKeys,
    '#data-clear-all': clearEverythingAndQuit,
  };
  function bindDataActions() {
    if (doc && doc.addEventListener) doc.addEventListener('click', onDocClickCapture, true);
    for (const id of Object.keys(GUARDED)) {
      const el = $ ? $(id) : null;
      if (el && el.addEventListener) el.addEventListener('click', armGuard(id, GUARDED[id]));
    }
    bindEgressViewer(); // 台账查看器：只读动作，不走两段式确认（护栏只包破坏性按钮）
    // 官方余额刷新（2026-12 计量面板重做）：只读查询，不走两段式确认
    const balBtn = $ ? $('#usage-balance-refresh') : null;
    if (balBtn && balBtn.addEventListener) balBtn.addEventListener('click', refreshUsageBalance);
  }

  return {
    configure,
    bindDataActions, armGuard, disarm,
    intOr, fmtBytes, fmtWhen,
    renderSessionEncNote, setDataStatus, renderDataSummary, renderDataDescribe, openDataDir,
    resetDataSummary, ensureDataSummary,
    clearDebugLogs, clearToolOutputs, gcOrphanBlobs, clearDataBackups, clearRunLogs, clearSavedKeys,
    clearEverythingAndQuit, clearAllSessions,
    openUsageDialog, formatTokens, bindPricingRow, pricingRow, renderPricingEditor, savePricing, syncOfficialPricing,
    renderUsageBalance, refreshUsageBalance, pricingUsageRank, isSnapshotKey: pricingLib.isSnapshotKey,
    bindEgressViewer, refreshEgress, loadEgressVolume, renderEgressRows, renderEgressVolumes, egressRowEl, setEgressStatus,
  };
});
