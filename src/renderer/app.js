/* app.js — 渲染层：会话管理、聊天渲染管线、流式更新、设置对话框 */
/* 经典 script（file:// 下不能用 ES module），依赖全局 marked / DOMPurify / hljs */

const $ = (sel) => document.querySelector(sel);

/* 纯文本加工小函数集（2026-11-21 拆 app.js 第三刀）：实现住在 text-bits.js（UMD，index.html 里
   在 app.js 之前加载）。别名挂 globalThis —— vm 沙箱测试靠 ctx[fn] 取函数（陷阱 93 三件套；
   这一族没有可变状态，无 configure、无读写代理）。成员与各自兜底测试见那个文件的头注释。 */
Object.assign(globalThis, {
  makeSummary: TextBits.makeSummary,
  tailLines: TextBits.tailLines,
  liveThinkTail: TextBits.liveThinkTail,
  contextNoticeText: TextBits.contextNoticeText,
  hasContextNotice: TextBits.hasContextNotice,
  formatBytes: TextBits.formatBytes,
  planAttach: TextBits.planAttach,
  attachProblemLine: TextBits.attachProblemLine,
  attachSummaryText: TextBits.attachSummaryText,
});

// 内置工具定义（与主进程 tools.js 保持一致）
const TOOLS = [
  { type: 'function', function: { name: 'read_file', description: '读取文件内容（大文件自动分页：默认从第 1 行起最多 400 行，单页上限 32KB；返回里的 next_start_line 给出下一页起点）。【何时不用】回答不依赖本目录具体文件的问题（概念解释/通用知识/方案讨论）时不要调用，直接回答。【写死规则】Office/WPS/PDF 等工作文档、图片/音视频、可执行程序、系统与程序目录一律不读 —— 会被拒绝，并告诉你该怎么办。唯一例外：用户设置了「文档目录」时，该目录内的 docx/xlsx/pptx（新格式）与 PDF（文本层；扫描件/加密不行）可提取正文读取（有损，仅文本；老格式 doc/xls 仍不支持）。大工具输出会外置：结果里出现 spill_ref 时用本工具传 path=spill_ref 读回完整内容（同样分页）', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' }, start_line: { type: 'number', description: '起始行号（1 开始，默认 1）。配合返回的 next_start_line 翻页读完大文件' }, max_lines: { type: 'number', description: '本页最多读取的行数（默认 400，上限 2000）' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'list_dir', description: '列出目录内容。【何时不用】仅当任务需要定位/确认本目录中的具体文件时使用；概念解释、通用知识、闲聊等不依赖目录内容的问题一律不要调用，直接回答。【写死规则】系统目录、程序安装目录一律不列', parameters: { type: 'object', properties: { path: { type: 'string', description: '目录路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'search_text', description: '在文件或目录中按字面量搜索文本（不区分大小写）；目录递归，自动跳过 node_modules/.git 等构建目录与 e2e profile 缓存/_scratch 等本机临时产物（跳过会在 note 里计数；要搜它们就直接指定那个目录/文件）。【何时不用】仅当需要查找本目录文件里的具体内容时使用；通用知识/概念问题不要靠搜目录来回答。【写死规则】工作文档（Office/WPS/PDF…）、图片/音视频与软件本体一律跳过。唯一例外：用户设置的「文档目录」内的 docx/xlsx/pptx 与 PDF（文本层）会提取正文参与搜索', parameters: { type: 'object', properties: { pattern: { type: 'string', description: '要搜索的文本（按字面量匹配，非正则）' }, path: { type: 'string', description: '文件或目录路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' } }, required: ['pattern', 'path'] } } },
  { type: 'function', function: { name: 'write_file', description: '写入文件内容。【写死规则】Office/WPS/PDF 等工作文档与图片拒绝写入（按文本写会把用户的文件写坏）', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' }, content: { type: 'string', description: '文件内容' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'edit_file', description: '编辑文件（精确替换）。【写死规则】Office/WPS/PDF 等工作文档与图片拒绝编辑', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' }, old_string: { type: 'string', description: '要替换的文本' }, new_string: { type: 'string', description: '新文本' } }, required: ['path', 'old_string', 'new_string'] } } },
  { type: 'function', function: { name: 'run_command', description: '运行命令。【写死规则】命令里点名工作文档（Office/PDF…）、图片或系统/程序目录时，直接拒绝执行。【默认拒】装包命令（pip/npm install 等）与即席脚本（node -e / python -c 等）默认被拒，需用户在确认条上核对后勾选一次性豁免；别用脚本文件包装来绕。【别绕道】读文件用 read_file、找文本用 search_text、验语法用 check_syntax、跑测试用 run_tests、git 查状态/暂存/提交用 git 工具 —— 不要用脚本代劳：脚本没有分页与写死规则护栏，确认条上也难核对', parameters: { type: 'object', properties: { cmd: { type: 'string', description: '命令' } }, required: ['cmd'] } } },
  { type: 'function', function: { name: 'check_syntax', description: '检查 JS 文件语法（等价 node --check，只解析不执行、只读免确认）。批量传路径，逐个返回 ok/error。改完代码验语法用这个，别用 node -e / run_command 代劳', parameters: { type: 'object', properties: { files: { type: 'array', items: { type: 'string' }, description: '要检查的 .js/.mjs/.cjs 文件路径（相对路径按工作目录解析；一次最多 50 个）' } }, required: ['files'] } } },
  { type: 'function', function: { name: 'run_tests', description: '跑本仓测试（只认白名单入口）：默认全量单测（tools/run-tests.js）；filter 传子串只跑名字匹配的入口（如 "tools" / "doctype"）；e2e=true 改跑 e2e 全链路（e2e-run.ps1，需要构建产物与 mock server，耗时数分钟）。别用 run_command 拼 npm test 代劳', parameters: { type: 'object', properties: { filter: { type: 'string', description: '可选：只跑名字里含这个子串的测试入口（拼错=一个都没跑，会明确报错而不是假绿）' }, e2e: { type: 'boolean', description: '可选：true 时跑 e2e（e2e-run.ps1）而不是单测；默认 false' } }, required: [] } } },
  { type: 'function', function: { name: 'run_script', description: '跑一段脚本（参数化：code + lang，不是自由命令）。lang 只认 node / python；脚本原文随确认条给人核对，执行不经 shell（args 是字面实参）。同一会话里你批准过的**逐字节相同**的脚本再跑不重复问（改一个字节就重新问；用户可随时撤销）。【默认拒】脚本里明写敏感路径（.ssh/.env/私钥…）直接拒；装包（pip/npm install）走 run_command 的安装闸，别用脚本绕。【别绕道】读文件用 read_file、找文本用 search_text、验语法用 check_syntax、跑测试用 run_tests —— 脚本没有分页与写死规则护栏，确认条上也难核对', parameters: { type: 'object', properties: { lang: { type: 'string', description: '脚本语言：node / python' }, code: { type: 'string', description: '脚本原文（上限 64KB；确认条上可展开全文核对）' }, args: { type: 'array', items: { type: 'string' }, description: '可选：传给脚本的参数（字面实参，不经 shell；不许 - 开头混选项进解释器）' } }, required: ['lang', 'code'] } } },
  { type: 'function', function: { name: 'git', description: 'Git 操作（参数化：op + 参数，不是自由命令）。只收 status / diff / log / show / add / commit：查状态、看改动、暂存、提交。push / pull / fetch / clone / reset / checkout / clean 等一律不收 —— 出网的（push/pull/fetch/clone）与毁工作区的（reset/checkout/clean）请用 run_command 走确认条。commit 必须给 message；add 不给 paths 时只暂存已跟踪文件的改动（不含新文件）。别用 run_command 拼 git 代劳', parameters: { type: 'object', properties: { op: { type: 'string', description: '操作：status / diff / log / show / add / commit' }, paths: { type: 'array', items: { type: 'string' }, description: 'add/diff 可选：限定文件路径（相对工作目录；不许带 - 开头，那不是路径）' }, message: { type: 'string', description: 'commit 必填：提交说明' }, staged: { type: 'boolean', description: 'diff 可选：true 看已暂存的改动（默认看未暂存的）' }, n: { type: 'number', description: 'log 可选：看最近几条（默认 10，上限 100）' }, ref: { type: 'string', description: 'show 可选：看哪个提交（默认 HEAD；只认哈希/HEAD~N 形状，不收选项）' } }, required: ['op'] } } },
];

/* ---------- 工具确认条一族（2026-11-21 拆 app.js 第十一刀） ----------
   实现（READONLY_TOOLS / WRITE_TOOLS 两张表 + 自身源码树闸门四函数 appSourceRoot /
   normPathForCompare / workspaceInsideAppSource / rootsInsideAppSource + sensitiveReadOf +
   stillUndecided + renderToolRunBar / clearToolRunUI + renderToolConfirmBar / decideTool /
   submitToolDecisions / clearToolConfirmUI / revokeEditTrust / confirmBarWatchdog /
   renderToolConfirmBarSafely）整体搬进 tool-confirm.js（UMD，同 Composer 先例，
   index.html 里在 app.js 之前加载）—— 「decision 三态与唯一归一点」「后台到达 undefined
   三处判据集体装瞎」「只读免确认/敏感降级/信任不覆盖 run_command」「源码树闸门是减风险
   不是沙箱、算不出根宁可收紧」「全只读直接提交不闪一帧」「keepPending 保待决防僵尸流」
   「toolRespond 抛错也必须释放」「TDZ 兜底三件事 + finally 无条件解锁」「撤销只回退
   byTrustRule」的论证随实现住在那个文件的头注释里，这里只留指针。
   别名形状照陷阱 93/94/95 三件套：函数挂 globalThis（onToolCall/finalizeStream/
   switchSession/tick/Sidebar.configure 等调用点不动）；两张表走顶层 const 别名
   （同 SMOOTH_PACE 先例）；state.streaming 是 getter 经 configure 喂（当前视图那条流），
   sessions/settings 活引用；disableInput/scheduleSave/showToast/flashAttention/escapeHtml
   走箭头别名层；window.api.toolRespond 包成依赖；window.SanchoSensitive 经 sensitive()
   喂（vm 沙箱里 window 桩到不了模块闭包）；location 喂引用（appSourceRoot 反推源码根）；
   document 喂引用（陷阱 95）。 */
Object.assign(globalThis, {
  appSourceRoot: ToolConfirm.appSourceRoot,
  normPathForCompare: ToolConfirm.normPathForCompare,
  workspaceInsideAppSource: ToolConfirm.workspaceInsideAppSource,
  rootsInsideAppSource: ToolConfirm.rootsInsideAppSource,
  sensitiveReadOf: ToolConfirm.sensitiveReadOf,
  stillUndecided: ToolConfirm.stillUndecided,
  renderToolRunBar: ToolConfirm.renderToolRunBar,
  clearToolRunUI: ToolConfirm.clearToolRunUI,
  renderToolConfirmBar: ToolConfirm.renderToolConfirmBar,
  decideTool: ToolConfirm.decideTool,
  submitToolDecisions: ToolConfirm.submitToolDecisions,
  clearToolConfirmUI: ToolConfirm.clearToolConfirmUI,
  revokeEditTrust: ToolConfirm.revokeEditTrust,
  revokeScriptMemory: ToolConfirm.revokeScriptMemory,
  confirmBarWatchdog: ToolConfirm.confirmBarWatchdog,
  renderToolConfirmBarSafely: ToolConfirm.renderToolConfirmBarSafely,
});
const READONLY_TOOLS = ToolConfirm.READONLY_TOOLS;
const WRITE_TOOLS = ToolConfirm.WRITE_TOOLS;
ToolConfirm.configure({
  document: typeof document !== 'undefined' ? document : null, // 陷阱 95
  location: typeof location !== 'undefined' ? location : null,
  streaming: () => state.streaming, // getter：当前视图那条流（顶部兼容层）
  sessions: () => state.sessions,
  settings: () => state.settings,
  sensitive: () => (typeof window !== 'undefined' ? window.SanchoSensitive : null),
  disableInput: (d) => disableInput(d),
  scheduleSave: (sess) => scheduleSave(sess),
  showToast: (t, k) => showToast(t, k),
  flashAttention: () => flashAttention(),
  escapeHtml: (s) => escapeHtml(s),
  toolRespond: (id, all, results) => window.api.toolRespond(id, all, results),
  // 说人话翻译层（2026-12）：tool-human.js 在本页先于 tool-confirm.js 加载；
  // 纯 node 沙箱里没有它 → 喂 null，模块回落旧显示（与 sensitive 同一条回落方向）
  human: typeof ToolHuman !== 'undefined' ? ToolHuman : null,
  // 即席脚本判据（安全批次第 2 步）：真源在 shared/doctype-guard.js（index.html 先于本页加载）；
  // 纯 node 沙箱里没有它 → 喂 null，确认条不画那行警示（回落方向与 human/sensitive 同款）
  adhocOf: typeof SanchoDoctypeGuard !== 'undefined' ? SanchoDoctypeGuard.adhocScriptOf : null,
});

const state = {
  settings: null,
  sessions: [], // 已持久化会话
  draft: null, // 尚未发出第一条消息的新会话（不落盘）
  activeId: null,
  // 多任务并行：每个会话各自一条流，互不打断。
  // streams 按 sessionId 索引（视图判定用），streamsById 按 requestId 索引（事件路由用）
  streams: new Map(),
  streamsById: new Map(),
  attachments: [], // [{ name, ref }]：图片已外置到 userData/blobs，附件只留引用（不留 base64）
  modelList: null, // 缓存的模型 ID 列表，供输入框 pill 下拉复用
  providerModels: {}, // { providerId: [modelId, ...] }：按 provider 缓存模型列表
  secureStorage: false, // 密钥是否已用系统钥匙串加密落盘（app:get-state 告知）
};

// 停止时缓存 sessionId/messageId，防止 onToolResults 竞态（流已移除但工具结果稍后到来）丢失结果
const stoppedStreamInfo = new Map(); // requestId -> { sessionId, messageId }

// 兼容层：老代码里的 state.streaming 一律解读为「当前视图会话的那条流」。
// 这样守卫（send 前判空）、风车模式、滚动跟随等逻辑天然按会话隔离，
// 无需逐处改写；真正需要跨会话的地方（事件路由/tick）走 streamsById 显式查。
Object.defineProperty(state, 'streaming', {
  configurable: true,
  get() {
    const sid = state.draft ? state.draft.id : state.activeId;
    return (sid && state.streams.get(sid)) || null;
  },
  set(v) {
    if (!v) return; // 清理由 removeStream 负责；置 null 的老写法在此忽略
    addStream(v);
  },
});

function addStream(st) {
  state.streams.set(st.sessionId, st);
  state.streamsById.set(st.requestId, st);
  lateDeltas.delete(st.requestId); // 同一 rid 重新开流：旧的丢弃计数作废
  return st; // 调用方可直接在流对象上挂字段（如 estTokens）
}

function removeStream(st) {
  if (!st) return;
  if (state.streams.get(st.sessionId) === st) state.streams.delete(st.sessionId);
  state.streamsById.delete(st.requestId);
  /* 流跑完 = 这条会话的正文变长了（msg.content 在收尾那一刻才一次写进 messages）。
     记账必须按新长度重算：账偏小 → 预算永不超 → 卸载不触发 → 又变回「用久了卡」。
     但这里**只记账、绝不卸载**：收尾的 scheduleSave 还没跑，此刻卸掉就是拿盘上的旧正文
     覆盖刚生成的那条（新内容静默丢失）。卸载只在 ensureLoaded 里做 —— 那时待落盘队列
     已经把这条例外 pin 住了（pinned 三条纪律的第一条）。 */
  refreshBodyChars(st.sessionId);
}

/* 迟到的分片：流已经收尾（removeStream 跑过了）、源还在发。
   旧实现在 onThink/onChunk 里各写一句 `if (!st) return;` —— **一个字的痕迹都不留**，而屏上
   正好会停在收尾那一刻的半句话上（2026-10-16 用户第三次截到它）。这里把静默丢弃变成可查的：
   每个 rid 记一次总数，首片打一行 console.warn（DevTools 里能看见，事后也搜得到）。
   注意它只解释「收尾之后」的那一段；收尾**之前**没画上的那一截见 finalizeStream 那一支的注释。 */
const lateDeltas = new Map(); // requestId → 已丢弃字数
function dropLateDelta(requestId, n, kind) {
  const total = (lateDeltas.get(requestId) || 0) + (n || 0);
  lateDeltas.set(requestId, total);
  if (total !== (n || 0)) return; // 只报第一次，别把控制台刷爆
  console.warn('[stream] 收尾后仍收到 ' + kind + ' 分片，已丢弃 ' + (n || 0) +
    ' 字（屏上会停在收尾那一刻的半句话上；rid=' + requestId + '）');
}

// 当前视图会话 id（与 activeSession() 同源）
function activeSessionId() {
  return state.draft ? state.draft.id : state.activeId;
}

/* 程序性滚动登记（2026-12 阅读优先；同日二修：单槽 → 队列）：renderMessages 落底 / ScrollMap 的
   followBottom / 缓动动画都会写 scrollTop，真 DOM 随后派发 scroll 事件 —— bind() 的跟随权判定
   必须能把「程序滚的」与「用户滚的」分开。所有**程序性**落点都经这里登记。
   为什么是队列不是单值（_scratch/follow-yank-probe.js B 场景实锤）：同一帧里两次程序写入
   （renderMessages 落点 + followBottom），单槽的第二次登记会覆盖第一次 —— 第一条 scroll 事件
   对不上号，落进用户判定分支污染 follow。队列按 FIFO 对账：每条 scroll 事件消费一个登记值，
   对得上 = 程序滚的（跳过判定）；对不上 = 不是我们写的（浏览器钳制/用户），只刷基线不判跟随权
   （跟随权的交出/重夺**只认手势监听**，见 bind()）。上限 16 防事件丢失时队列无界。
   住模块级而不是 bind() 闭包：renderMessages / ScrollMap.configure 都要喂它（陷阱 95 同款）。
   ⚠ 名字刻意与 ScrollMap.noteProgScroll **不同**：经典脚本里顶层函数声明就是全局绑定，
   若同名，下面 Object.assign(globalThis, …) 的别名会把它覆盖成模块版 —— configure 回调
   按名字解析到的就是被覆盖后的那个，自己调自己 = 无限递归（首次程序滚动即栈溢出）。 */
const progScrollTops = [];
function noteProgScrollTop(top) {
  progScrollTops.push(top);
  if (progScrollTops.length > 16) progScrollTops.shift();
}

/* 摘要重建的节流判据（纯函数：单测直接喂用例，见 test/test-idle.js [K]）。
   为什么需要它：`makeSummary(st.shown)` 是 O(全文)，而调用点在**每一帧**里（updateStreamingNode），
   并且每次都要写一个大文本节点 —— 在 214 条消息 / ~1.7 万节点这种会话上，一帧几十毫秒起，
   主线程被喂满之后：节拍器（rAF）不推进、看门狗（定时器）也迟到 ⇒ 屏上停住不动，
   而数据其实一路都到了（用户「重启后输出完整」即此证）。判据只掐这一个昂贵点，正文照旧逐帧更新。 */
function summaryDue(shownLen, lastLen, lastAt, now, stepChars, stepMs) {
  if (!lastAt) return true;                         // 第一次：必须建
  if ((shownLen - (lastLen || 0)) >= (stepChars || 400)) return true; // 长够一截
  return (now - lastAt) >= (stepMs || 300);         // 或过了这么久（长尾也要刷）
}

/* ---------------- 持久化 ----------------
   流式期间的落盘节流（批次 34，2026-09-24）：一次保存的真实代价是**量过的**（真库 91.8MB /
   43 会话 / 1749 条消息）：`structuredClone` 348ms + `JSON.stringify` 578ms + 同步写 466ms
   ≈ **1.7s**，而且全在**主进程同步**跑 —— 这 1.7s 里 SSE 读取与 IPC 投递一起停摆，渲染层看到的就是
   「服务商不给内容」+ 一个闪动的光标（用户报的「回答到一半卡死」）。
   而下面的 600ms 防抖会被**每一个 chunk 重置**：源头连续输出时永不落盘，一旦出现 ≥600ms 的间隙
   （思考停顿、工具轮之间、网络抖动）就立刻来一发 ⇒ 每几秒冻一次。
   所以流式期间把窗口拉长（收尾 `finalizeStream` 会调 `saveNow()`，一轮最多只多一次写）。 */
const SAVE_IDLE_MS = 600;
const SAVE_STREAM_MS = 5000;
// 纯函数（单测直接喂用例，见 test/test-idle.js [I]）：这一刻该等多久才落盘
function saveDelayFor(streaming) {
  return streaming ? SAVE_STREAM_MS : SAVE_IDLE_MS;
}

let saveTimer = null;
let savePendingSess = null; // 这一轮该落盘的**那一条会话**（null = 整库）
/* 待落盘会话队列（2026-12-01「整库写摘出热路径」）：一个防抖窗口里可能标脏**多条**会话
   （开机补标孤儿、两条后台流先后收尾…）。旧实现只有一个 savePendingSess 槽位 —— 后一条把前一条
   顶掉，前一条的改动就静默丢了；这也是各处「明明只改一条会话却调无参 scheduleSave()」的根因
   （无参 = 整库，真库一次 5–11s）。现在按 id 记一队列，到期逐条 save-one，谁也不顶谁。 */
const savePendingMany = new Map();

/* 落盘出口（2026-09-24，批次 34 A）：给了会话就只递这一条（`sessions:save-one`），
   没给就整库递（结构性操作：删除/排序/导入/新建）。为什么要分两条路 —— 真机库 92MB，
   整库走一次 IPC + 全量重写是 3s 级停摆（量法见 CODEMAP 陷阱 82），而热路径只改一条会话。 */
function sendSave(sess) {
  /* 瞬时/隐藏会话（2026-12「关闭慢」第三刀）：ephemeral 会话（临时对话）
     磁盘上连 id 都不留 —— 递 save-one 会让主进程把它 push 进 state.sessions，而
     sessionRowJson 对 ephemeral 返回 null ⇒ 行不落盘、内存里却多出一条 ⇒ 退出时
     flushIncremental 的 rowsMatchSet 永远对不上账 ⇒ 回落整库重写（真库实测 13–17s，
     streams.log 里 SAVE mode=db 正是它）。这里直接不递：它们本来就不该进主进程的账。 */
  if (sess && sess.ephemeral) return;
  /* 未加载行（阶段③，2026-12-01）：摘要行的 messages 是占位 []，直接递过去 = 用空历史覆盖真行。
     但侧栏的置顶/重命名/提示词/撤销信任**只改元数据**，也可能落在未加载行上 —— 拒收会让这些
     改动静默丢。所以先 ensureLoaded 把正文取回来再走同一条 save-one（一行读，毫秒级；
     in-flight 去重，连点不重复读）。读失败就不落盘并说话 —— 宁可不存，不许拿占位 [] 覆盖。 */
  if (sess && sess.loaded === false) {
    ensureLoaded(sess).then((ok) => { if (ok) sendSave(sess); });
    return;
  }
  if (sess && sess.id && typeof window.api.saveOneSession === 'function') {
    window.api.saveOneSession(sess.id, sess);
    return;
  }
  /* 整库出口（结构性操作）：把**没加载过的行**从载荷里摘掉 —— 它们的 messages 是占位 []，
     递过去会被主进程当成「这条会话空了」整行重写。主进程 sessions:save 对缺席的 id 保留原行
     （见 ipc.js），两边合起来 = 结构照改、未加载行的内容一个字节不动。
     空载荷保护：state.sessions 非空却滤成 [] = 全是未加载行，这不是「清空」的语义，不发。 */
  const list = (state.sessions || []).filter((s) => s && s.loaded !== false && !s.ephemeral);
  if (!list.length && (state.sessions || []).length) return;
  window.api.saveSessions(list);
}

/* 单条会话的真删出口（2026-12-01）：撤销窗口到点只递 id（sessions:delete-one）。
   旧实现 saveNow() 无参 = 整库过 IPC + 全量重写，而磁盘上真正要变的只有「这一行没了」。
   老 preload 没有 deleteSession 时回落整库（语义不变，只是慢）——升级期两半截版本错位也不丢数据。 */
function sendDelete(id) {
  if (id && typeof window.api.deleteSession === 'function') {
    window.api.deleteSession(id);
    return;
  }
  window.api.saveSessions((state.sessions || []).filter((s) => s && s.loaded !== false && !s.ephemeral)); // 未加载行/临时会话不进整库载荷（同 sendSave，阶段③ + 关闭慢第三刀）
}

/* 会话正文懒加载（SQLite 阶段③，2026-12-01）：getState 只下发摘要行（messages 是占位 []，
   loaded:false），正文经 app:session-load（api.sessionLoad，批次 34 就有的单条读通道）按需取。为什么：真库 133MB / 110 会话，整库
   structuredClone + 掩码 + IPC 在启动路径上是秒级（探针 54MB 档 getState 已 721–814ms）。
   纪律：
   · **就地填、不换对象**：savePendingMany 队列、侧栏、流状态都指着这个引用，换对象 = 上一批
     刚修过的「标脏丢会话」原样复发；
   · 同 id 并发去重（in-flight Map）：快速连点两次切换不许发两次 load 互相覆盖；
   · 失败**必须说话**且返回 false —— 调用方（send/导出/切换）据此停手，绝不拿占位 [] 当真历史。
   老库/老主进程下发的行没有 loaded 字段（undefined ≠ false）→ 视为已加载，逐字走旧行为。 */
const sessionLoadInflight = new Map();
function ensureLoaded(sess) {
  if (!sess || sess.loaded !== false) return Promise.resolve(true);
  if (sessionLoadInflight.has(sess.id)) return sessionLoadInflight.get(sess.id);
  const p = (async () => {
    try {
      const r = await window.api.sessionLoad(sess.id);
      if (!r || !r.ok || !r.session || !Array.isArray(r.session.messages)) {
        // 行没了（别的窗口删了）：按空会话收编，但要说出来；读失败则保持未加载，调用方停手
        if (r && r.missing) { sess.loaded = true; return true; }
        showComposerWarn('⚠ 这条会话的历史没能从磁盘读出来 —— 先别发送/导出，稍后再试（内容还在盘上，没有丢）');
        return false;
      }
      sess.messages = r.session.messages; // 就地填：引用不换
      sess.loaded = true;
      markOrphanAssistants(sess); // 补标跟着正文走：加载到哪条、标到哪条（全库遍历已不存在）
      noteBodyResident(sess); // 常驻正文记账 + LRU 触碰（见 sessBodyChars）
      evictBodies(sess.id); // 取回来的同时按预算卸最久没看的（只卸别的会话，本条 pinned）
      return true;
    } catch (e) {
      showComposerWarn('⚠ 读这条会话的历史失败：' + ((e && e.message) || e));
      return false;
    } finally {
      sessionLoadInflight.delete(sess.id);
    }
  })();
  sessionLoadInflight.set(sess.id, p);
  return p;
}

function scheduleSave(sess) {
  /* 流式期间**只标脏、不落盘**（2026-09-24，批次 34 收尾；判据是真库量到的 1.7s/发，见陷阱 82）：
     主进程每次落盘要 clone + stringify + 同步写整份 92MB ⇒ 一次 1.7s 的停摆。
     旧行为是「5s 窗口，被每个 chunk 重置」⇒ 流式期间**每出现 ≥5s 的间隙就来一发**，
     而工具轮（run_command 几十秒）一轮能来十几发 ⇒ 累计几十秒的顿，用户看到的就是「等很久没反应」。
     现在：热路径（带会话）在流式期间只记引用；**收尾 `finalizeStream` 的 `saveNow(sess)` 必落一次**
     ⇒ 一轮恰好一发，且那一发发生在「生成结束」这个用户看得懂的时刻。
     代价（写明的取舍）：硬杀进程会丢这一轮**正在生成**的内容 —— 它本来也不完整。 */
  if (sess) {
    /* 瞬时/隐藏会话不记账（2026-12「关闭慢」第三刀）：ephemeral 会话磁盘上不留 id，
       进队列只会让退出前的 closeQuitDialog 白递一发、主进程白记一条对不上账的行。 */
    if (sess.ephemeral) return;
    /* 队列无条件记（2026-12-01）：流式期间也进队列。旧实现流式只记 savePendingSess 单槽位 ——
       并流时 A 先收尾（saveNow(A) 清槽位），B 仍在流只标在槽位里；此后任何一次「显式 saveNow(别的会话)」
       或防抖到期都会把槽位换成别人，B 的标脏就静默丢了（B 自己收尾时 sendSave(B) 能救回大部分，
       但「B 收尾前进程退出」这条路上 B 已生成的内容没有兜底）。队列按 id 记，谁也不顶谁；
       流式期间仍不 arm 定时器（落盘时机不变：收尾 saveNow(sess) 必落一次，见上方取舍）。 */
    savePendingMany.set(sess.id, sess);
    if (state.streams.size > 0) {
      savePendingSess = sess;
      return;
    }
    savePendingSess = sess; // 记引用即可：会话对象是就地改的，到期时拿到的是最新内容
  } else {
    savePendingSess = null; // 结构性改动（无会话参数：删除/排序/导入/新建）→ 必须整库，别被上一条会话顶掉
    savePendingMany.clear(); // 整库保存涵盖所有单条：队列留着只会白写一遍
  }
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const s = savePendingSess;
    savePendingSess = null;
    /* 队列优先（2026-12-01）：只要窗口里标脏过会话，就逐条 save-one —— savePendingSess 只是
       「最后一条」的旧槽位，队列是它的超集。旧写法 `if (!s && queue.size)` 在「两条会话先后标脏」时
       s=B 非空 ⇒ 只落 B，A 静默丢（test-idle [J] 行为级断言抓到的真 bug）。 */
    if (savePendingMany.size) {
      const list = [...savePendingMany.values()];
      savePendingMany.clear();
      for (const x of list) sendSave(x);
      return;
    }
    sendSave(s);
  }, saveDelayFor(state.streams.size > 0));
}

function saveNow(sess) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const s = sess || savePendingSess;
  savePendingSess = null;
  if (sess) {
    /* 显式落这一条（finalizeStream / 撤销放回）：把它从队列摘掉，**别的标脏会话不许被清掉** ——
       并流时 A 先收尾、B 还在流，B 的标脏留在队列里等 B 自己收尾或下一次防抖/无参 saveNow。
       旧实现这里 savePendingMany.clear() 会把 B 静默丢掉。 */
    savePendingMany.delete(sess.id);
    sendSave(sess);
    return;
  }
  if (savePendingMany.size) {
    // 无参 saveNow：把窗口里标脏过的都落掉，谁也不丢
    const list = [...savePendingMany.values()];
    savePendingMany.clear();
    for (const x of list) sendSave(x);
    return;
  }
  sendSave(s);
}

/* ---------------- 工具 ---------------- */

const uid = () => crypto.randomUUID();

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function userParts(msg) {
  if (typeof msg.content === 'string') return [{ type: 'text', text: msg.content }];
  return msg.content || [];
}

function firstText(msg) {
  const p = userParts(msg).find((x) => x.type === 'text');
  return p ? p.text : '';
}

function makeTitle(msg) {
  const t = firstText(msg).replace(/\s+/g, ' ').trim();
  if (t) return t.length > 20 ? t.slice(0, 20) + '…' : t;
  return userParts(msg).some((p) => p.type === 'image_url') ? '[图片]' : '新对话';
}

/* ---------------- 问候语：按天轮换 + 指定日 ----------------
   2026-11-21 第十刀起 DEFAULT_GREETINGS / parseGreetings / pickGreeting 住在 composer.js
   （「池空回退只有一句『你好』——池长 1 时 dayOfYear % 1 恒为 0」的论证在那边头注释），
   经 globalThis 别名调用（renderMessages 空态那一处）。 */

function activeSession() {
  if (state.draft) return state.draft;
  return state.sessions.find((s) => s.id === state.activeId) || null;
}

/* ---------------- Markdown 渲染 ---------------- */

marked.setOptions({ gfm: true, breaks: true });

function decorateCodeBlocks(container) {
  container.querySelectorAll('pre').forEach((pre) => {
    if (pre.parentElement && pre.parentElement.classList.contains('code-block')) return;
    const wrap = document.createElement('div');
    wrap.className = 'code-block';
    pre.replaceWith(wrap);
    const head = document.createElement('div');
    head.className = 'code-head';
    const langEl = document.createElement('span');
    const code = pre.querySelector('code');
    const m = code && code.className.match(/language-([\w-]+)/);
    langEl.textContent = m ? m[1] : '';
    const btn = document.createElement('button');
    btn.className = 'copy-btn';
    btn.textContent = '复制';
    head.append(langEl, btn);
    wrap.append(head, pre);
  });
}

function highlightIn(container) {
  container.querySelectorAll('pre code').forEach((el) => hljs.highlightElement(el));
}

// 排版后处理：标题序号染色 + 表格外套滚动容器 + 选项芯片
// （加粗通胀治理 2026-12 退役，用户拍板「颜色去掉还是用加粗标识重点」：每段第 2 个起的加粗
//   曾降为赭橙 mark，现全部加粗原样保留、统一走 .md strong 的 500 字重，正文不再出现彩色强调字）
function refineMarkdown(container) {
  // 选项芯片：```choices 围栏块 → 可点 chip 组（点击=直接发送该选项）；流式期间也渲染但点击被守卫
  container.querySelectorAll('.code-block').forEach((blk) => {
    const code = blk.querySelector('pre code.language-choices');
    if (!code) return;
    let opts = (code.textContent || '').split('\n').map((s) => s.trim()).filter(Boolean);
    if (!opts.length) return;
    const box = document.createElement('div');
    box.className = 'choices-box';
    // 首行 multi = 多选组：复选框 + 组底发送钮；其余组保持单击即发
    let multi = false;
    if (opts[0].toLowerCase() === 'multi') { multi = true; opts = opts.slice(1); box.classList.add('multi'); }
    opts.forEach((t) => {
      const b = document.createElement('button');
      b.className = 'choice-chip';
      b.textContent = t;
      b.addEventListener('click', () => (multi ? toggleChoice(box, b) : pickChoice(box, b, t)));
      box.appendChild(b);
    });
    if (multi) {
      const sb = document.createElement('button');
      sb.className = 'choices-send';
      sb.textContent = '发送所选 0 项';
      sb.disabled = true;
      sb.addEventListener('click', () => sendPickedChoices(box));
      box.appendChild(sb);
    }
    blk.replaceWith(box);
  });
  container.querySelectorAll('table').forEach((t) => {
    if (t.parentElement && t.parentElement.classList.contains('table-wrap')) return;
    const w = document.createElement('div');
    w.className = 'table-wrap';
    t.replaceWith(w);
    w.appendChild(t);
  });
  container.querySelectorAll('h1, h2, h3, h4').forEach((h) => {
    const first = h.firstChild;
    if (!first || first.nodeType !== 3) return;
    const m = first.textContent.match(/^\s*(\d+(?:\.\d+)*)/);
    if (!m) return;
    const span = document.createElement('span');
    span.className = 'h-num';
    span.textContent = m[1];
    first.textContent = first.textContent.slice(m[1].length);
    h.insertBefore(span, first);
  });
}

// 选项芯片点击：把选项文本直接作为用户消息发送；流式期间禁点防误触；点后置灰其余选项
function pickChoice(box, btn, text) {
  if (state.streaming) return;
  box.classList.add('picked');
  box.querySelectorAll('.choice-chip').forEach((c) => { c.disabled = true; c.classList.toggle('chosen', c === btn); });
  // 选中态随消息落盘：finalize 整条重渲染后按 msg.choicePicked 恢复，历史里也看得见当时选了什么
  const mid = (box.closest('[data-mid]') || {}).dataset?.mid;
  const sess = mid && state.sessions.find((s) => s.messages.some((m) => m.id === mid));
  const msg = sess && sess.messages.find((m) => m.id === mid);
  if (msg) {
    msg.choicePicked = [text];
    scheduleSave(sess); // 只动这一条会话：save-one，不整库（2026-12-01）
  }
  $('#input').value = text;
  send();
}

// 多选组（choices 首行 multi）：点击只切换勾选态，不发送；组底「发送所选」合并成一条消息发出
function toggleChoice(box, btn) {
  if (state.streaming) return;
  btn.classList.toggle('checked');
  const n = box.querySelectorAll('.choice-chip.checked').length;
  const sendBtn = box.querySelector('.choices-send');
  if (sendBtn) {
    sendBtn.disabled = n === 0;
    sendBtn.textContent = `发送所选 ${n} 项`;
  }
}

function sendPickedChoices(box) {
  if (state.streaming) return;
  const picked = Array.from(box.querySelectorAll('.choice-chip.checked')).map((c) => c.textContent);
  if (!picked.length) return;
  const text = picked.join(' + ');
  box.classList.add('picked');
  box.querySelectorAll('.choice-chip').forEach((c) => {
    c.disabled = true;
    c.classList.toggle('chosen', c.classList.contains('checked'));
  });
  const sb = box.querySelector('.choices-send');
  if (sb) sb.disabled = true;
  const mid = (box.closest('[data-mid]') || {}).dataset?.mid;
  const sess = mid && state.sessions.find((s) => s.messages.some((m) => m.id === mid));
  const msg = sess && sess.messages.find((m) => m.id === mid);
  if (msg) {
    msg.choicePicked = picked; // 数组落盘：历史里按数组逐项高亮
    scheduleSave(sess); // 只动这一条会话：save-one，不整库（2026-12-01）
  }
  $('#input').value = text;
  send();
}

function renderMarkdown(container, text, highlight) {
  const fx = typeof TableRepair === 'undefined' ? { text: text || '', warnings: [] } : TableRepair.repair(text || ''); // 先修表格：marked 只对分隔行严格，少一条 --- 整表就静默塌成 <p>（见 table-repair.js）
  container.innerHTML = DOMPurify.sanitize(marked.parse(fx.text));
  decorateCodeBlocks(container); refineMarkdown(container);
  if (highlight) highlightIn(container); showTableWarn(container, fx.warnings); // 丢列必须说出来（函数在文件末尾）
}

// 长文摘要：先给结论（首段净化后截断）
/* makeSummary / tailLines / liveThinkTail：2026-11-21 拆 app.js 第三刀，搬进 text-bits.js
   （纯文本加工小函数集，UMD 同 ContextGuard 先例；liveThinkTail「两头封口」的完整论证
   —— 批次 25 的抖动实测与为什么行数那一半不够 —— 随实现住在那个文件里，见陷阱 72）。
   这里经 globalThis 别名调用（见下方 TextBits 的 Object.assign）。 */

/* 复制到系统剪贴板（批次 15）：渲染层**唯一**的复制出口。
   为什么不用 navigator.clipboard：隐私批次 8 把本窗口的系统能力权限一律拒了（那是特性），而
   writeText() 要的正是其中一项 → 永远 NotAllowedError；旧调用点又没有 .catch，于是完全静默
   （症状 = 「复制按钮点了没反应」，探针实测见陷阱 53）。现在走主进程 clipboard 模块。
   失败一律回 false —— **调用方必须把失败显示出来**：静默的失败下一个人还会当成「按钮坏了」。 */
async function copyTextToClipboard(text) {
  try {
    const r = await window.api.copyText(text);
    return !!(r && r.ok);
  } catch {
    return false; // 老 preload（改了主进程还没重启）没有 copyText：也走失败分支，不许静默
  }
}

/* 复制图片到系统剪贴板（2026-12「为什么我不能右键直接复制图片」）：图片的复制出口，
   与 copyTextToClipboard 同一条纪律 —— 走主进程（app:copy-image），渲染层只递 part 的
   blobRef / 内联 dataUrl，失败一律回 false，**调用方必须把失败显示出来**（陷阱 53）。 */
async function copyImageToClipboard(part) {
  if (!part) return false;
  const payload = part.blobRef ? { ref: part.blobRef }
    : (part.image_url && typeof part.image_url.url === 'string') ? { dataUrl: part.image_url.url }
      : null;
  if (!payload) return false;
  try {
    const r = await window.api.copyImage(payload);
    return !!(r && r.ok);
  } catch {
    return false; // 老 preload 没有 copyImage：也走失败分支，不许静默
  }
}

/* 图文整条复制（2026-12「点问题只能复制文字不能复制图片」）：文字 + 全部图片一起进剪贴板。
   与上面两条同一条纪律 —— 走主进程（app:copy-message），渲染层只递 text + blobRef/dataUrl
   （形状归一与 composerFromMessage / copyImageToClipboard 同口径），图片字节永不进渲染层。
   回 {ok, missing, bytes, error}；missing = 有几张图读不到（悬空引用）——**缺图必须说话**，
   静默丢图正是这条功能要修的病。失败/老 preload 一律回 {ok:false, error:原因}——
   **原因必须透传**（2026-12「复制失败」红字只说没进剪贴板不说为什么，用户没法报障、我也没法
   定位）：主进程拒收带 error、老 preload 没有通道也给出人话，调用方把原因原样显示（陷阱 53）。 */
async function copyMessageToClipboard(text, parts) {
  const images = [];
  for (const p of Array.isArray(parts) ? parts : []) {
    if (!p || p.type !== 'image_url') continue;
    if (p.blobRef) images.push({ ref: p.blobRef });
    else if (p.image_url && typeof p.image_url.url === 'string') images.push({ dataUrl: p.image_url.url });
  }
  if (!(typeof text === 'string' && text.trim()) && !images.length) {
    return { ok: false, error: '没有可复制的内容' };
  }
  if (!window.api || typeof window.api.copyMessage !== 'function') {
    return { ok: false, error: '应用版本过旧（没有图文复制通道）——重启应用或重新打包后再试' };
  }
  try {
    const r = await window.api.copyMessage({ text: typeof text === 'string' ? text : '', images });
    // warn：主进程读回校验的**软警告**（第七层：Windows 多格式写入后立刻读回常拿空串，
    // 字其实在）—— 复制算成功，但警告要透传到界面，不许吞也不许升成红字失败。
    if (r && r.ok) return { ok: true, missing: r.missing || 0, warn: r.warn || '' };
    return { ok: false, error: (r && r.error) || '主进程未给出原因' };
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

/* 原生复制拦截（2026-12「左键全选图片和文字，图片变成了图片2个字」）：
   划选 + Ctrl+C 走的是**浏览器默认复制** —— 缩略图 <img alt="图片"> 的 alt 文本会被当文字
   序列化进 text/plain，粘出来图片就成了「图片」两个字，图本体一个字节都没带上。
   修法：#messages 上拦 copy 事件，选区**碰到的那些消息**若带图 → preventDefault，
   把选区文字 + 那些消息的全部图走 copyMessageToClipboard（与右键「复制我发的这条（含图片）」
   同一条主进程路，plain+html+首图位图一次写入）。选区没碰图 → 不拦，默认行为原样。
   已知取舍（说清不藏）：① 选区只盖住半条消息时，图仍带**整条消息的全部图**（剪贴板 html
   没法精确到「半张选区」，宁多勿丢）；② 跨多条消息划选时文字取选区原文、图取各条的并集。 */
function onMessagesCopy(e) {
  const sel = window.getSelection ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return; // 没选区：不管
  const range = sel.getRangeAt(0);
  const sess = activeSession();
  if (!sess) return;
  const parts = [];
  let touched = false;
  for (const wrap of document.querySelectorAll('#messages .msg-wrap')) {
    if (!range.intersectsNode(wrap)) continue;
    touched = true;
    const msg = sess.messages.find((m) => m.id === wrap.dataset.mid);
    if (msg && Array.isArray(msg.content)) {
      for (const p of msg.content) if (p && p.type === 'image_url') parts.push(p);
    }
  }
  if (!touched || !parts.length) return; // 选区没碰任何带图消息：默认复制原样（纯文字/代码块不受影响）
  e.preventDefault(); // 拦下默认序列化 —— 否则 alt「图片」两个字就进剪贴板了
  const text = String(sel);
  copyMessageToClipboard(text, parts).then((r) => {
    const ok = !!(r && r.ok);
    const missing = ok && r.missing ? r.missing : 0;
    // 失败/缺图必须说话（陷阱 53）：Ctrl+C 没有按钮可以变字，走 toast 这条唯一的非模态短提示出口。
    // **原因原样带上**（2026-12 红字只说「没能进剪贴板」不说为什么 —— 用户没法报障、没法自查权限开关）。
    if (!ok) showToast('复制失败：' + ((r && r.error) || '未知原因'), 'err');
    else if (missing) showToast(`已复制文字和图片（${missing} 张图缺失）`, 'err');
    else if (r.warn) showToast('已复制文字和图片（' + r.warn + '）');
    else showToast('已复制文字和图片');
  });
}

/* ---------------- 消息渲染 ---------------- */

function dayLabel(ts) {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = (a, b) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, now)) return '今天';
  if (sameDay(d, new Date(now.getTime() - 86400000))) return '昨天';
  const md = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`;
}

function timeLabel(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// 上下文截断提示条：告诉用户「这条回复的请求已省略最早的 N 轮对话」。
// 必须挂在消息对象上（buildMessageNode 渲染）+ 发送时立刻插进 DOM 两条路都走：
// 只插 DOM 的话，流收尾的整条重渲染（renderMessages 会 innerHTML=''）会把它抹掉，用户根本看不到。
// 文案 contextNoticeText 与该不该挂 hasContextNotice：2026-11-21 第三刀起住在 text-bits.js
// （三种说法、「0 轮超窗」不许说「已省略 0 轮」的论证都在那边；单测 test-context-guard 组 10，陷阱 42）。
function buildContextNotice(info) {
  const notice = document.createElement('div');
  notice.className = 'context-notice';
  notice.textContent = contextNoticeText(info);
  return notice;
}

// 输入区警告条（showComposerWarn / clearComposerWarn）：2026-11-21 第十刀起住在 composer.js，
// 经 globalThis 别名调用（论证见那边头注释：挂 #composer 里输入条正上方，红字只用于报错/危险）。

/* ---------------- 图片显示取址（作业 4「显示双读」） ----------------
   同一条消息里可能有两种图片形态：老格式（image_url.url 内嵌 dataUrl）与新格式（blobRef 引用）。
   显示取址统一走 displaySrcOfPart：blobRef → sancho-blob://<hash>.<ext>（主进程协议流式返回），
   老 dataUrl 原样用。引用不合规（hash/ext 白名单外）返回 ''，调用方直接落灰占位——绝不把可疑串塞进 src。 */
function blobUrlFor(ref) {
  const h = String((ref && ref.hash) || '');
  const e = String((ref && ref.ext) || '');
  return /^[0-9a-f]{64}$/.test(h) && /^(png|jpg|jpeg|webp|gif)$/.test(e) ? `sancho-blob://${h}.${e}` : '';
}

function displaySrcOfPart(part) {
  if (!part) return '';
  if (part.blobRef) return blobUrlFor(part.blobRef);
  const u = part.image_url && part.image_url.url;
  return typeof u === 'string' ? u : '';
}

/* 临时会话（隐私批次 8）：本会话的图片**不进 userData/blobs**，消息里直接内联 dataUrl，
   图片随会话一起只活在内存里（主进程的 diskPayload 会把整条会话从落盘副本里摘掉）。
   判定对象是「输入框现在归谁」：有草稿就是草稿，否则是当前会话 —— 与 send() 里选 sess 的次序一致。 */
function isEphemeralSession(s) {
  // 宽松判定，且**松的方向是安全的那一侧**：把普通会话误当临时，代价是「图不落盘」（用户少了一张在盘上的图）；
  // 把临时会话误当普通，代价是**图片与正文写进 store.json**（不可逆）。所以这里认任何真值 ——
  // 只在 newChat 的**入参**上严格（那里第一个参数是 event 对象，宽松判定会让每个新对话都变成临时的）。
  return !!(s && s.ephemeral);
}

function isEphemeralContext() {
  return isEphemeralSession(activeSession());
}

/* 主区里的「临时会话」标记（清单第 20 条「临时对话界面区分」）。

   为什么侧栏那个 `.eph-badge` 不够：新建对话会 `body.rail-only` **把面板收起来**（那是沉浸阅读的本意），
   于是「临时」两个字正好被藏进收起的面板里 —— 用户点完 🕶 就只剩一个 rail 加问候语，主区看不到任何
   提示，而这条对话退出即弃（贴的图也只活在内存里）。等到发现，对话已经没了。

   所以标记挂在**主区**（输入条上方那条 #eph-note），判定跟 isEphemeralContext 走同一个函数
   （`isEphemeralSession`）—— 两处各写一遍 `s.ephemeral` 就是陷阱 60 的形状：规则分叉，
   一边改了另一边不知道，而这里分叉的后果是「界面说它是临时的、实际不是」或反过来。 */
function ephMarkerFor(sess) {
  if (!isEphemeralSession(sess)) return { show: false, text: '' };
  return { show: true, text: '🕶 临时会话 · 不写入磁盘，退出即弃' };
}

// 把标记刷到界面上（**唯一出口**）：文案来自 ephMarkerFor（纯函数，单测钉着，见 test/test-eph-ui.js）。
// 类挂在 body 上是为了让 CSS 也参与（输入条改虚线）—— 只有一行小字的话，它被人忽略、或滚出视线时就没了。
function syncEphemeralMark() {
  const m = ephMarkerFor(activeSession());
  document.body.classList.toggle('is-ephemeral', m.show);
  const el = $('#eph-note');
  if (!el) return;
  el.hidden = !m.show;
  if (m.show) el.textContent = m.text;
}

// 附件 → 消息 part（按目标会话形态归一；见 send() 里的调用点注释）
//   临时会话：得是内联 dataUrl（图不许落盘）；
//   普通会话：得是 blobRef（store.json 不背 base64）。
// 转换失败时回落到原样 store 形态并 console.warn：宁可这一张的存法与常规不同，也不静默丢用户的图。
//
// 返回值是**数组**（同步）或 **Promise**（需要跨进程转换时）—— send() 必须按形态分流，不许直接 await：
// 「零附件」是最常见的路径，直接 await 会让它多一次微任务让位，把「点发送 → 当场切停止态 /
// 当场弹单轮超窗警告」这条同步契约推迟一拍（实测：e2e 里 5 条同步读 DOM 的断言因此变红，
// 另有 8 条「等按钮变成 ↑ 再断言」的断言因为按钮此刻**还没**变而提前通过，读到的是上一轮的画面）。
function attachmentPartsFor(ephemeral) {
  const needsConvert = (a) => !!(a && (ephemeral ? a.ref : a.dataUrl));
  if (!state.attachments.some(needsConvert)) return state.attachments.map(attachmentPart); // 同步快路：一字节都不转换
  return (async () => {
    const out = [];
    for (const a of state.attachments) {
      if (ephemeral && a.ref) {
        const r = await window.api.blobsAsDataUrl({ ref: a.ref, name: a.name });
        if (r && r.ok) { out.push({ type: 'image_url', image_url: { url: r.dataUrl }, name: a.name }); continue; }
        console.warn('临时会话内联失败，保留原引用：', (r && r.error) || '');
        out.push(attachmentPart(a));
      } else if (!ephemeral && a.dataUrl) {
        const r = await window.api.blobsPut({ dataUrl: a.dataUrl, name: a.name });
        if (r && r.ok) { out.push({ type: 'image_url', blobRef: r.ref, name: a.name }); continue; }
        console.warn('外置失败，保留内联：', (r && r.error) || '');
        out.push(attachmentPart(a));
      } else {
        out.push(attachmentPart(a));
      }
    }
    return out;
  })();
}

// 附件（输入框预览）→ 消息 part：新格式带 ref，老格式带 dataUrl（迁移/导入进来的历史附件）
// 文件附件（2026-12「📎 传文件」）：kind:'file' → 文本 part「📎 已附加文件：<绝对路径>（体积）」。
// 刻意用 text part 而不是新 part 类型：全部既有管线（wire/估算/搜索/复制/标题）天然认识它，
// 内容不内联（零 token 成本），模型按路径用 read_file 去读；主进程按「📎 已附加文件：」前缀
// 提取登记簿（ipc chat:start），read_file 据此放行登记过的越界路径。
function attachmentPart(a) {
  if (!a) return null;
  if (a.kind === 'file') {
    const size = a.bytes ? '（' + formatBytes(a.bytes) + '）' : '';
    return { type: 'text', text: '📎 已附加文件：' + a.path + size + '（用 read_file 读取；这是用户亲手选择附加的文件）' };
  }
  if (a.ref) return { type: 'image_url', blobRef: a.ref, name: a.name };
  return { type: 'image_url', image_url: { url: a.dataUrl }, name: a.name };
}

/* 文件附件登记簿的提取（2026-12「📎 传文件」）：扫消息里的 text part，
   认「📎 已附加文件：<路径>（…）」这一行（attachmentPart 写进去的同一份前缀）。
   只认**行首**前缀 + 到第一个「（」或行尾为止的路径段 —— 用户正文里提到这句话不算。
   纯函数：history 是本轮真发出去的那份（含续写 prefix），登记簿与它同源。 */
const ATTACH_FILE_LINE = /^📎 已附加文件：(.+?)(?:（|$)/;
function attachedFilesOf(messages) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.role !== 'user') continue;
    const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (Array.isArray(m.content) ? m.content : []);
    for (const p of parts) {
      if (!p || p.type !== 'text' || typeof p.text !== 'string') continue;
      for (const line of p.text.split('\n')) {
        const hit = ATTACH_FILE_LINE.exec(line.trim());
        if (!hit) continue;
        const fp = hit[1].trim();
        if (fp && !seen.has(fp)) { seen.add(fp); out.push(fp); }
      }
    }
  }
  return out;
}

// 缺失占位：虚线框 + 「图片缺失」，title 带引用前 12 位便于对账（老格式无引用则不带）
// box（可选，2026-12 首开闪动修）：传入原 img 时占位框**继承它的显示尺寸** ——
// 否则宽图（560×200）加载失败换成 84×84 小框，气泡矮一截、下方内容上移 = 首开「移了一下」。
function makeImgMissing(part, box) {
  const ref = part && part.blobRef;
  const h = ref && ref.hash ? String(ref.hash).slice(0, 12) : '';
  const ph = document.createElement('div');
  ph.className = 'img-missing';
  ph.textContent = '图片缺失';
  ph.setAttribute('title', h ? `图片缺失（引用 ${h}…）` : '图片缺失');
  if (box && box.w > 0 && box.h > 0) {
    ph.style.width = Math.round(box.w) + 'px';
    ph.style.height = Math.round(box.h) + 'px';
    ph.style.display = 'flex';
    ph.style.margin = '6px 6px 0 0';
  }
  return ph;
}

// img.onerror：先把 src 解绑（否则某些路径下会自触发成重试死循环），再把节点换成占位框；只处理一次
function onImgError(img, part) {
  img.addEventListener('error', () => {
    const box = { w: img.offsetWidth, h: img.offsetHeight }; // 换节点前量显示尺寸（占位框继承，防高度跳）
    img.removeAttribute('src');
    if (img.parentNode) img.parentNode.replaceChild(makeImgMissing(part, box), img);
  }, { once: true });
}

/* 缩略图显示尺寸（纯函数，test-thumb 钉着）：与 styles.css 的 max 约束同一把尺 ——
   普通图 220×160、宽图（宽高比 ≥ 2.5）560×高不限，等比缩到框内。
   为什么要在建节点时就定死尺寸：img 走 sancho-blob:// 自定义协议**异步**取字节，
   不预设尺寸就是「加载前 0 高 → 解码后撑开」—— 首开量到的真高账是错的（偏小），
   图到位后该条消息长高，下方内容被推走 = 用户报的「第一次打开移了一下/闪了一下」。
   尺寸用 blobRef 里现成的 w/h（存图时主进程已解析），不等加载、不闪动。 */
function thumbDisplaySize(br, wide) {
  if (!br || !(br.w > 0) || !(br.h > 0)) return null;
  const maxW = wide ? 560 : 220, maxH = wide ? Infinity : 160;
  const k = Math.min(1, maxW / br.w, maxH / br.h);
  return { w: Math.round(br.w * k), h: Math.round(br.h * k) }; // 取整与 inline px 同口径（亚像素差 <1px 不产生布局跳）
}

function buildMessageNode(msg, sid) {
  const wrap = document.createElement('div');
  wrap.className = 'msg-wrap ' + (msg.role === 'user' ? 'msg-user' : 'msg-ai');
  wrap.dataset.mid = msg.id;
  /* 真高账恢复（2026-12 抽搐二修①）：这条消息若量过真高，占位直接用真高 ——
     切会话/重画不再从估值 420px 起步（地形逐片变 = 抽搐源，见 cvHeightLedger 头注）。
     内容重建（takeOrBuild sig 不等）走不到这里的旧账：重建前已 cvForgetHeight 销账。
     会话 id 由调用方显式递（repaintFinishedMessage 收尾的是**后台**会话，activeSession
     拿的是用户正看着的那条 —— 用错账本比不用更糟）。 */
  if (sid) cvApplyLedger(sid, wrap);

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  wrap.appendChild(bubble);

  // 上下文被截断的回复：提示条常驻在气泡上方（重渲染也还在）。
  // 判定走 hasContextNotice（removedRounds > 0 **或** overBudget）：只认前者的旧写法会让
  // 「精简后仍超窗」那一档一闪就没 —— 而那一档说的正是「这一轮会被服务端拒收」，最不能丢。
  if (msg.role === 'assistant' && hasContextNotice(msg)) {
    // 传整个对象：提示条要能说出「连首轮也丢了」「精简后仍超窗」两件事（P0.5-6）
    wrap.insertBefore(buildContextNotice(msg.contextTrim), bubble);
  }

  if (msg.role === 'user') {
    for (const part of userParts(msg)) {
      if (part.type === 'text' && part.text) {
        const span = document.createElement('span');
        span.className = 'msg-text';
        span.textContent = part.text;
        bubble.appendChild(span);
      } else if (part.type === 'image_url') {
        // 缩略图节点的实现收敛在 makeImagePartNode（生成结果走同一个：同一套取址/宽图/尺寸/占位）
        bubble.appendChild(makeImagePartNode(part));
      }
    }
  } else {
    // 超 800 字入文稿卡 + 置顶折叠摘要（先给结论）
    if ((msg.content || '').length > 800) {
      bubble.classList.add('doc-card');
      const det = document.createElement('details');
      det.className = 'doc-summary';
      det.innerHTML = `<summary>${ICON_LINES}摘要</summary><div class="doc-summary-body"></div>`;
      det.querySelector('.doc-summary-body').textContent = makeSummary(msg.content);
      bubble.appendChild(det);
    }
    if (msg.reasoning) bubble.appendChild(makeThinkingDetails(msg.reasoning));
    const md = document.createElement('div');
    md.className = 'md';
    bubble.appendChild(md);
    renderMarkdown(md, msg.content, true);
    appendGenImages(bubble, msg); // 生成结果（批次 A）：图挂在 msg.images 上，不混进正文
    // 记账：这条消息的正文块画的是**哪一版数据**（字数）—— 「屏上比数据短」自检唯一的尺子（paintLagSweep）。
    // 屏上那份与数据那份之间只有这一个可比量：渲染会吃掉 markdown 记号，拿 textContent 的长度比必然误报。
    md.dataset.paintedLen = String(String(msg.content || '').length);
    // 恢复选项芯片的选中态（点击时已落盘 msg.choicePicked）
    if (msg.choicePicked) {
      const pickedList = Array.isArray(msg.choicePicked) ? msg.choicePicked : String(msg.choicePicked).split(' + ');
      md.querySelectorAll('.choices-box').forEach((bx) => {
        bx.classList.add('picked');
        bx.querySelectorAll('.choice-chip').forEach((c) => {
          c.disabled = true;
          c.classList.toggle('chosen', pickedList.includes(c.textContent));
        });
        const sb = bx.querySelector('.choices-send');
        if (sb) sb.disabled = true; // 历史里的多选组：发送钮一并置灰
      });
    }
    if (msg.stopped) {
      const s = document.createElement('div');
      s.className = 'msg-stopped';
      // 孤儿（stoppedOrphan）：空正文、没 error、也没人按过停止 —— 收尾压根没跑到。
      // 这时候还说「已手动停止 / 以上内容不完整」就是栽赃：用户没停，且上面什么都没有。
      // 崩溃恢复（stoppedRecover，2026-12「刷新丢流」）：有内容但连接断了 —— 说「已保留到断点」，
      // 既不是「你按了停止」也不是「没有产生内容」。
      s.textContent = msg.stoppedRecover ? ' 连接中断 · 已保留生成到断点的内容'
        : msg.stoppedOrphan ? ' 已中断 · 这条没有产生内容' : ' 已手动停止 · 以上内容不完整';
      bubble.appendChild(s);
    }
    /* 撞上工具轮上限的那一条：在这里说，不写进 content（CODEMAP 陷阱 84）。
       判据 `toolRound >= toolMax` 就是「上限这一跳被走过」—— chat-service 的 `round > cap` 分支
       上一跳必定是 `chat:tool-call{round: cap}`，而 toolMax 正是那一步随 maxRounds 落盘的，
       两者不可能一个有一个没。所以这里不必（也不该）再开一条 IPC 通道去问主进程。
       为什么不写进 content：正文是模型说的话；混进主机播报会让它随 msg.content 落盘、进历史、
       被「复制全文」一起复制走（真库 65 条实测，有一条同句出现 4 次）。 */
    if (msg.toolRound && msg.toolMax && msg.toolRound >= msg.toolMax) {
      const c = document.createElement('div');
      c.className = 'msg-roundcap';
      c.textContent = ` 已达 ${msg.toolMax} 轮工具上限 · 基于已有结果收尾`;
      bubble.appendChild(c);
    }
    // 继续生成：length 截断或手动停止后都挂按钮，从断点续写追加到同一条（P4.5）
    if (msg.truncated || msg.stopped) {
      const btn = document.createElement('button');
      btn.className = 'msg-continue';
      btn.textContent = '继续生成';
      btn.addEventListener('click', () => continueGeneration(msg.id));
      bubble.appendChild(btn);
    }
    if (msg.error) {
      const e = document.createElement('div');
      e.className = 'msg-error';
      e.innerHTML = `<span>请求失败：${escapeHtml(msg.error)}</span>`;
      if (msg.retryable !== false) {
        const btn = document.createElement('button');
        btn.className = 'msg-error-retry';
        btn.textContent = '重试';
        btn.addEventListener('click', () => {
          e.remove();
          msg.error = null;
          msg.retryable = undefined;
          // 重新发起流式请求
          const sess = sessionOfMessage(msg.id); // 会话按消息 id 现查（buildMessageNode 只拿到 msg；早先这里用了不存在的 sess → 点「重试」必抛 ReferenceError）
          if (!sess) return;
          // 重试：⚡ 选型已退役（2026-12），直接用手选模型重发；模式跟着会话走（beginStream 里读）
          beginStream(sess, msg.id, undefined, undefined);
        });
        e.appendChild(btn);
      }
      bubble.appendChild(e);
    }
  }

  // hover 工具条：助手=复制+删除本轮；用户=编辑+删除本轮
  const tools = document.createElement('div');
  tools.className = 'msg-tools';
  tools.innerHTML =
    (msg.role === 'assistant' ? `<button class="tool-copy" aria-label="复制全文">${ICON_COPY}</button>` : '') +
    (msg.role === 'user' ? `<button class="tool-edit" aria-label="编辑重发">${ICON_EDIT}</button>` : '') +
    `<button class="tool-del" aria-label="删除这轮问答">${ICON_TRASH}</button>`;
  wrap.appendChild(tools);

  // 工具调用卡片（assistant 消息携带 tool_calls）
  // 卡片头收成一行摘要（工具轮 n/上限 · 各工具 ×次数 · 状态），点它才摊开每个调用：一个施工轮连着
  // 十几次调用时，每个调用三行外壳能把正文挤出屏幕（2026-09-18 批次 12）。
  // 与「工具轮不参与折叠」那条的关系：那条不许的是**整轮**收进目录行（卡片连同证据一起消失），
  // 不是「每次调用都得铺开」—— 这里只压密度：默认收着，一点就有。
  if (msg.tool_calls) {
    const card = document.createElement('div');
    card.className = 'tool-card';
    const key = msg.id; // 展开态记在「这条 assistant 消息」上；轮次折叠那两套 Set 按 user.id 记，互不干涉
    const openSet = roundSet(activeSessionId(), 'toolCardOpen');
    // 不跟着流自动摊开：长会话里几乎每一轮都是「本轮流出来的」，一旦自动摊开就等于没收起来
    //（用户实测的症状正是「滑很久才看到正文」）。要看参数与结果，点卡片头或点某个调用。
    // 收起来也不丢进度反馈：执行期有确认条/执行进度条挡在上面（批次 14 更正：卡片头**不在执行期重画** —— 整条消息只在收尾重渲染一次，「卡片头 ✓/… 也在实时变」那句当年写错了）。
    const cardHead = document.createElement('button');
    cardHead.type = 'button';
    cardHead.className = 'tool-card-head';
    cardHead.innerHTML = '<span class="tc-caret"></span><span class="tc-sum"></span>';
    cardHead.querySelector('.tc-sum').textContent = toolRoundSummary(msg);
    const cardBody = document.createElement('div');
    cardBody.className = 'tool-card-body';
    const paintCard = (isOpen) => {
      cardBody.hidden = !isOpen;
      cardHead.querySelector('.tc-caret').textContent = isOpen ? '▾' : '▸';
      cardHead.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      cardHead.setAttribute('aria-label', (isOpen ? '收起' : '展开') + toolRoundSummary(msg));
    };
    cardHead.addEventListener('click', () => {
      const s = roundSet(activeSessionId(), 'toolCardOpen');
      const next = cardBody.hidden; // 展开态的真源就是 DOM 本身；只重画这张卡（整段重渲染会顶掉滚动位置）
      if (next) s.add(key); else s.delete(key);
      paintCard(next);
    });
    paintCard(openSet.has(key));
    card.appendChild(cardHead);
    for (const tc of msg.tool_calls) {
      const tr = (msg.tool_results || []).find((r) => r.tool_call_id === tc.id);
      const rejected = tr && /用户拒绝/.test(tr.content || '');
      const status = rejected ? 'rejected' : tr ? 'completed' : 'running';
      const item = document.createElement('div');
      item.className = 'tool-item';
      item.innerHTML = `
        <details class="tool-details">
          <summary><span class="tool-name${typeof ToolHuman !== 'undefined' && ToolHuman ? ' human' : ''}">${escapeHtml(typeof ToolHuman !== 'undefined' && ToolHuman && ToolHuman.actionOf ? ToolHuman.actionOf(tc.function?.name) : (tc.function?.name || 'unknown'))}</span><span class="tool-brief">${escapeHtml(toolBrief(tc))}</span><span class="tool-status status-${status}">${status === 'completed' ? '✓' : status === 'rejected' ? '✗' : '…'}</span></summary>
          <div class="tool-args"><strong>参数：</strong><pre>${escapeHtml(prettyArgs(tc.function?.arguments))}</pre></div>
          <div class="tool-result"><strong>结果：</strong><pre>${escapeHtml(tr ? tr.content : '')}</pre></div>
        </details>
      `;
      cardBody.appendChild(item);
    }
    card.appendChild(cardBody);
    wrap.appendChild(card);
  }

  // 元信息：消息下方一行小字；时间 + token 常显（不用原生 title，避免系统小方框）
  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  /* 流式期间整行让位（2026-12「文字后面跟着时间签跳动」）：这行小字是**收尾才齐**的账 ——
     时间是发起时刻（不是完成时刻）、模型收尾才盖章、tokens 收尾才有。输出期间它挂在
     生长中的正文正下方，每吐一行就被往下推一格，用户看到的就是「时间签跟着字跳」。
     判据用 state.streamsById（与 finalizeStream 同一把尺）：这条消息有流在跑 → 先不挂；
     收尾 renderMessages / repaintFinishedMessage 重建节点时流已摘 ⇒ 自然补上，无需另写恢复路。 */
  if (msg.role === 'assistant' && state.streamsById && state.streamsById.size) {
    for (const s of state.streamsById.values()) {
      if (s.messageId === msg.id) { meta.hidden = true; break; }
    }
  }
  const t = document.createElement('span');
  t.className = 'meta-time';
  t.textContent = timeLabel(msg.createdAt || Date.now());
  meta.appendChild(t);
  if (msg.role === 'assistant') {
    // 回复模型小字：显示这条是谁答的。三态 —— 服务器盖章 / 推断回落（带「(推)」标记）/ 未知（不回填猜测值）
    const id = String(msg.model || '').trim();
    const inferred = !!id && !!msg.modelInferred;
    const mdl = document.createElement('span');
    mdl.className = 'meta-model' + (id ? (inferred ? ' is-inferred' : '') : ' is-unknown');
    mdl.textContent = ` · ${id ? prettyModel(id) + (inferred ? ' (推)' : '') : '未知'}`;
    const label = !id
      ? '回复模型未知（该消息早于模型记账功能，或本次收尾由程序自造）'
      : (inferred ? `回复模型：${id}；服务器未盖章，显示请求模型` : `回复模型：${id}`);
    mdl.setAttribute('aria-label', label);
    mdl.setAttribute('title', label);
    meta.appendChild(mdl);
    // 自动选型小字：说明这条是自动挑的模型、按什么任务类型挑的；完整理由放悬停里
    if (msg.route) {
      const LABELS = (window.SanchoRouter && window.SanchoRouter.TASK_LABELS) || {};
      const rt = document.createElement('span');
      rt.className = 'meta-route';
      rt.textContent = ` · 自动选型（${LABELS[msg.route.task] || msg.route.task || '未分类'}）`;
      rt.setAttribute('title', msg.route.reason || '');
      rt.setAttribute('aria-label', msg.route.reason || '');
      meta.appendChild(rt);
    }
  }
  if (msg.role === 'assistant' && msg.usage) {
    const tok = document.createElement('span');
    tok.className = 'meta-tok';
    tok.textContent = ` · tokens 入 ${msg.usage.prompt_tokens ?? '?'} / 出 ${msg.usage.completion_tokens ?? '?'}`;
    meta.appendChild(tok);
  }
  /* 生成这一轮请求的规格（批次 B）：事后看得见「要了几张、多大」—— 不写这一行，
     用户选了 2 张却只回来 1 张时，屏上没有任何东西能对照。 */
  if (msg.role === 'assistant' && msg.genReq) {
    const g = document.createElement('span');
    g.className = 'meta-gen';
    const n = Number(msg.genReq.n) > 0 ? Number(msg.genReq.n) : 1;
    const sz = msg.genReq.size ? ' · ' + String(msg.genReq.size).replace('x', '×') : '';
    g.textContent = ` · 生成 ${n} 张${sz}`;
    g.setAttribute('title', '这一轮请求的尺寸与张数（档位由服务端说了算）');
    meta.appendChild(g);
  }
  wrap.appendChild(meta);
  return wrap;
}

// 工具卡片：一行摘要用到的四个小函数（批次 12）。摘要与状态只在这里算 —— 卡片头算一遍、每个调用行各算一遍，
// 两处各写一份「状态怎么算」就会打架（卡片头 ✓、里面一行 ✗ 那种自相矛盾）。
function clipBrief(s, n) {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// 参数摘要：一行里看清「这次调用动了什么」。截断处留 … 是有意的 —— 不留，用户会以为参数本来就这么短。
// 2026-12 说人话：翻译层在场 → 整句人话（动作 + 哪个文件夹里的哪个文件，与确认条同一张嘴）；
// 缺席/抛错 → 回落旧的键值摘要（不许因为翻译层没了把摘要整行干掉）。
function toolBrief(tc) {
  if (typeof ToolHuman !== 'undefined' && ToolHuman && typeof ToolHuman.describe === 'function') {
    try {
      const s = state.settings || {};
      const d = ToolHuman.describe(tc, { workspace: s.workspace, docDir: s.docDir });
      if (d && d.text) return clipBrief(d.text, 76);
    } catch { /* 回落键值摘要 */ }
  }
  const raw = tc && tc.function ? tc.function.arguments : null;
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return clipBrief(raw, 72); }
  }
  if (!obj || typeof obj !== 'object') return clipBrief(obj, 72);
  const keys = Object.keys(obj);
  if (!keys.length) return '(无参数)';
  const one = keys.slice(0, 2).map((k) => k + '=' + clipBrief(obj[k], 30));
  return clipBrief(one.join(' ') + (keys.length > 2 ? ' …' : ''), 76);
}

// 「这个调用还没被决定」的唯一判据（stillUndecided）：2026-11-21 第十一刀起住在 tool-confirm.js
// （「后台到达 undefined → 三处判据集体装瞎」的 2026-09-19 实锤事故论证在那边头注释），
// 经 globalThis 别名调用（Sidebar.configure / confirmBarWatchdog 等）。

// 卡片头那行：工具轮 n/上限 · 各工具 ×次数 · 状态。状态 = 有调用没结果 → …；有拒绝 → ✗；其余 ✓，
// 与每个调用行同源（都查 tool_results 里有没有这条 tool_call_id）。
function toolRoundSummary(msg) {
  const calls = (msg && msg.tool_calls) || [];
  const results = (msg && msg.tool_results) || [];
  const counts = new Map();
  for (const tc of calls) {
    const n = (tc.function && tc.function.name) || 'unknown';
    counts.set(n, (counts.get(n) || 0) + 1);
  }
  const kinds = [];
  // 种类名说人话（2026-12）：read_file ×2 → 读文件 ×2；翻译层缺席回落英文工具名
  const humanKind = (n, c) => {
    if (typeof ToolHuman !== 'undefined' && ToolHuman && typeof ToolHuman.kindLabel === 'function') {
      try { return ToolHuman.kindLabel(n, c); } catch { /* 回落 */ }
    }
    return c > 1 ? n + ' ×' + c : n;
  };
  for (const [n, c] of counts) kinds.push(humanKind(n, c));
  const head = '工具轮 ' + (msg.toolRound || 1) + (msg.toolMax ? '/' + msg.toolMax : '');
  const body = kinds.length > 3 ? kinds.slice(0, 3).join(' · ') + ' 等 ' + counts.size + ' 种' : kinds.join(' · ');
  const st = calls.some((tc) => !results.find((r) => r.tool_call_id === tc.id)) ? '…'
    : results.some((r) => /用户拒绝/.test(r.content || '')) ? '✗' : '✓';
  return head + ' · ' + (body || '无调用') + ' · ' + st;
}

// wire 上的 arguments 是 JSON **字符串**：对字符串再 JSON.stringify 会多一层转义（老代码就是这样，
// 用户看到的是 "{\"path\":\"…\"}"）。这里拆开再缩进打印，读起来才是参数的样子；解析不了就原样显示。
function prettyArgs(raw) {
  if (raw == null) return '{}';
  if (typeof raw === 'string') {
    try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; }
  }
  return JSON.stringify(raw, null, 2);
}

// 思考过程折叠块：紧凑单行（箭头 + 字数），展开看全文
// 长思考怎么收（用户实测反馈：一段几万字的思考展开后，想收回去得先滑回顶上 —— 滑的那段路比内容还长）：
//   ① 展开时 summary **吸顶**（`.thinking-details[open] > summary`，见 styles.css）—— 滑到中段也点得到；
//   ② 正文末尾再挂一颗「收起」—— 读到尾就地收，不必回滑。
// 两条路是同一件事（`det.open = false`），归一在 collapseThinking 里；互不依赖：末尾那颗不在（旧 DOM、
// 别处造的同名块）吸顶那颗照旧管用，反之亦然。
function makeThinkingDetails(text) {
  const det = document.createElement('details');
  det.className = 'thinking-details';
  det.innerHTML = `<summary>${ICON_LINES}思考过程<span class="think-count"></span></summary>`
    + '<div class="thinking-body"></div>'
    + '<div class="think-foot"><button type="button" class="think-collapse">收起</button></div>';
  det.querySelector('.thinking-body').textContent = text;
  det.querySelector('.think-count').textContent = ` · ${text.length} 字`;
  det.querySelector('.think-collapse').addEventListener('click', () => collapseThinking(det));
  return det;
}

// 收起一段思考，并把标题带回可视区：从末尾那颗「收起」点下去时，标题早已滑出屏幕上方 ——
// 就地收掉会让人一下失去「刚才在读哪一段」的锚点（正文可能还剩好几屏，折叠块跑哪去了也说不清）。
// 只上滑、不下移：从吸顶那颗点的常规路径（标题还在屏内）一个字都不动。
function collapseThinking(det) {
  const sum = det.querySelector('summary');
  const box = $('#messages');
  det.open = false;
  if (!sum || !box) return;
  const off = sum.getBoundingClientRect().top - box.getBoundingClientRect().top;
  if (off < 0) smoothScrollTo(box.scrollTop + off - 24, 240);
}

function updateNavTitle() {
  const s = activeSession();
  /* 阶段③：摘要行 messages 是占位 []，判「有没有对话」不能只看它，
     否则切到未加载会话的一瞬 nav-bar 藏掉、问候语闪一下（屏上撒谎：明明有 110 轮）。
     ⚠ 白屏十修：loaded===false 一律按「有」——阶段④懒路 msgCount 恒 -1（条数未知），
     旧判据 msgCount>0 把它漏成「没对话」；真空会话读回后 loaded:true + [] 自然回「没」。 */
  const has = !!(s && (s.messages.length || s.loaded === false));
  /* 空态藏顶带（老语义「只留问候语」）在自绘标题栏时代必须让位：nav-bar 现在**是标题栏**
     （frame:false，三键/品牌字/拖拽区都住这条带里）——整条 hidden = 空态下窗口关不掉拖不动。
     新口径：带子恒在，空态只藏「会话相关」的两件（标题 + 问题目录钮），品牌字与三键照常驻。
     原生框平台（body.native-frame）没有这层职责，保留老语义整条藏。 */
  if (document.body.classList.contains('native-frame')) {
    $('#nav-bar').hidden = !has;
  } else {
    $('#nav-bar').hidden = false;
    $('#nav-title').hidden = !has;
    const oms = $('#open-msg-search'); if (oms) oms.hidden = !has;
  }
  if (has) $('#nav-title').textContent = s.title;
  // 临时会话标记跟着「输入框现在归谁」走（清单第 20 条）：renderMessages 会调本函数，
  // 而新建 / 切换 / 发送 / 改标题都经由 renderMessages —— 挂在这里就不必在五处各加一遍。
  syncEphemeralMark();
  // 会话模式钮同理（2026-12）：模式按会话记，切会话/新建/发送都经 renderMessages → 这里，
  // 不必在每条路径各刷一遍（与 syncEphemeralMark 同一条挂法）。
  updateModeButton();
}

// 轮次折叠功能已整体退役（2026-12，用户原话「整个按钮加功能删」）：nav-bar 那颗一键收起钮、
// 逐轮目录行、按会话的收起偏好、单轮开合记忆全部移除（静态钉 test-msg-search 按字面量查
// 旧标识符，故这里不写它们的名字）。历史默认全展开；「忘了问过什么」由问题目录（Ctrl+F）负责。
// groupRounds / roundHasTools / roundPreview 仍被渲染与问题目录共用，保留。

function groupRounds(messages) {
  const rounds = [];
  for (const m of messages) {
    if (m.role === 'user') rounds.push({ user: m, ai: null });
    else if (rounds.length) rounds[rounds.length - 1].ai = m;
  }
  return rounds;
}

// 工具轮恒展开的旧规矩随折叠功能一起退役（2026-12）：现在所有轮都恒展开，
// roundHasTools 只留给问题目录/渲染侧判「这轮有没有工具痕迹」用。
function roundHasTools(r) {
  return !!(r && r.ai && r.ai.tool_calls && r.ai.tool_calls.length);
}

function roundPreview(userMsg) {
  for (const part of userParts(userMsg)) {
    if (part.type === 'text' && part.text) return part.text.replace(/\s+/g, ' ');
  }
  return '(图片)';
}

function roundSet(sid, kind) {
  state[kind] = state[kind] || {};
  if (!state[kind][sid]) state[kind][sid] = new Set();
  return state[kind][sid];
}

/* 输入条「一条线 ⇄ 对话框」（2026-12 终版口径，用户原话「默认状态下它还是看着是个框，
   而且我输入完发送内容后，它不会变回线的状态」—— 前一版把「发送后收回」拆掉是理解反了）：
   **默认一条线（新对话主页也是线）→ 点线成框 → 发送完收回成线**。
   状态只有 composerOpen 一个布尔（视图态，不进 store）：
     · 收起态：#composer-row 隐藏，只剩 #composer-line 那颗线钮；
     · 展开态：原有 #composer-row 原样浮出（同一批 DOM/监听器，零重写）。
   三条硬规矩（syncComposerLine 是唯一出口，别处不许直接改 hidden）：
     ① 流式中**也收回成线**（2026-12 用户原话「它在思考的时候也应该变成线」—— 旧口径「流式强制展开保停止钮」退役）。
        停止钮不能藏的安全底线换了个住法：线尾那颗风车（.cl-stop，与 #send-btn 同一张 SVG、同一套旋转），
        点它 = 点停止（stopSend），点线身 = 展开成框（框里那颗风车照旧）。流收尾经重渲染摘风车；
     ② 待确认条/警告条挂着时强制展开 —— 那是正在等用户处理的事，不能藏进线里；
        **有草稿（文字或附件）也强制展开**（2026-12 用户拍板「框里有内容时点外面还要保持输入形态」——
        旧口径「草稿不强制展开、收回留字点开即见」退役：草稿在，框就在，Esc/点空白都收不动）；
     ③ 发送成功后收回（send() 里显式 setComposerOpen(false)，那时输入已清空）。
   Escape 也收回、点框外空白处也收回 —— **但只在没草稿时**（有草稿 = 保持输入形态，见②）。 */
let composerOpen = false; // 默认线态：打开/切到一条会话，不输入时就是一条线（用户原话「输入框在不输入时还是常在的」—— 初值 true 等于永远先见到框）
function setComposerOpen(open) {
  const wasOpen = composerOpen;
  composerOpen = !!open;
  syncComposerLine();
  if (composerOpen) {
    // 线→框那一次扫线（用户原话「线到框可以给个动画吗，生硬」）：只在 false→true 沿挂
    // 260ms 的 .just-opened，底线从左扫到右一次；随后 :focus-within 接管点亮，摘类无跳变。
    // 几何恒定（两态同 50px 槽），动画只动材质 —— 高度动画会牵动底部避让，「你好」跟着挪（v3 实测）。
    if (!wasOpen) {
      const row = $('#composer-row');
      row.classList.add('just-opened');
      setTimeout(() => row.classList.remove('just-opened'), 260);
    }
    const el = $('#input');
    if (el && !el.disabled) el.focus();
    // 收起时 textarea 内联 height 被复位成单行（syncComposerLine），展开这一刻按草稿恢复 ——
    // 两态几何同值的前提是「收起态不含草稿高度」，恢复只发生在展开沿，不产生开合位移。
    autoResize();
  }
}
function syncComposerLine() {
  const row = $('#composer-row');
  const line = $('#composer-line');
  if (!row || !line) return;
  // 强制展开的现场只剩：待确认条挂着 / 本地警告条挂着 —— 那是等用户处理的事。
  // 执行进度条（.tool-run-bar）2026-12 二修起**悬浮不占流**（styles.css），不再强制展开：
  // 它只是状态播报，线态下风车照转、进度条悬在线上方，输入区几何零变化（跳位修复）。
  const streaming = !!state.streaming;
  const busy = !!document.querySelector('.tool-confirm-bar');
  const warn = $('#composer-warn');
  const warned = !!warn && !warn.hidden;
  const hasDraft = !!($('#input') && $('#input').value.trim()) || state.attachments.length > 0;
  // 有草稿就保持输入形态（2026-12 用户拍板「框里有内容的话，点外面我还是想保持它是输入的形态」）：
  // 与 busy/warned 同档进 open —— Esc/点空白只是把 composerOpen 置 false，这里照样撑着不收。
  const open = composerOpen || busy || warned || hasDraft;
  // 同值不写（2026-12 打字路径小刀）：本函数在打字/流式对账里高频走到，hidden/height/class
  // 逐项先比后写 —— 值没变就一个字节都不碰 DOM。旧版每次全量重写，把布局标脏之后
  // 下游任何几何读（fitMessagesPadding 的 offsetHeight）都变成整页强制重排。
  if (row.hidden !== !open) row.hidden = !open;
  if (line.hidden !== open) line.hidden = open;
  // 2026-12「无感」：收起态把 textarea 内联 height 复位成单行（**值不动**，草稿留着）。
  // 不复位的话长草稿会把流内的 row 撑到 200px，线钮 inset:0 跟着铺满 → 文案飘半空、橙线掉页底
  // （上一轮 bug）；复位后收起态自然高 = 展开态空框自然高 ⇒ 开合零位移。展开沿由 autoResize 恢复。
  if (!open) {
    const ta = $('#input');
    if (ta && ta.style.height !== '') { ta.style.height = ''; invalidateInputFit(); }
  }
  // 线尾风车：流式中且收起态才亮（展开态有自己的 #send-btn 风车，别转两颗）。
  // 停流/收尾/切会话都经重渲染或 disableInput 走到这里，不用另挂时钟。
  const stopBtn = line.querySelector('.cl-stop');
  if (stopBtn) {
    const wantStopHidden = !(streaming && !open);
    if (stopBtn.hidden !== wantStopHidden) stopBtn.hidden = wantStopHidden;
  }
  // 小圆点退役（2026-12 用户「右边有个点很污染」）：草稿信号不再画点。
  // hasDraft 现在**强制展开**（上面 open 那一行）—— 有草稿时根本收不起来，线态自然看不到草稿，
  // 不需要额外信号；这个 class 只在「草稿刚被清空、线态露出来」那一拍短暂为假，留着不碍事。
  if (line.classList.contains('has-draft') !== hasDraft) line.classList.toggle('has-draft', hasDraft);
}

/* 渲染的节点复用 / 最小 DOM 变更（性能批次 32）。这一整块是**量出来的结论**，不是猜的：
   `node tools/perf-probe.js`（量具随本批落地）在你 182 轮那条会话的规模上给出：

     · 旧写法（每次 box.innerHTML='' 整条重建）        ≈ 380ms / 次
     · 只把节点留用、仍旧逐个 appendChild 搬动          ≈ 93ms  ← 第一版复用只做到这里，不够
     · 其中「只搬节点、一个字都不建」就占 84ms
     · renderMinimap 12ms、JSON.stringify 全部消息 0.4ms、innerHTML='' 4.7ms、DOM 没被改动时强制布局 0ms

   ⇒ **贵的不是「建」，是「碰 DOM」**：任何一次插入/移除都把这一大片内容标记成要重新布局，
   8600 个节点重新排一遍就要 80ms 起。所以「留用节点」本身不解决问题 —— 只有当这一轮**一个节点都不用碰**
   时才是真的省。于是这里做成三段：
     ① 先按 plan 把该有的节点**备好**（消息节点按整体签名留用，见下）；
     ② 轮容器**留在原位**，变了的那条消息只在容器**内部**换（回答收尾 = 只替最后那一条）；
     ③ 顶层再比对一遍孩子序列：**逐个同一就一个节点都不碰**（fast path）；否则才走最小插入/删除。

   三个「为什么这么写」：
     · 签名取**整条消息**的 JSON，不挑字段。挑字段就得维护「哪些字段影响渲染」这张表，漏一个就是
       **静默过期**（屏上留着旧内容、点击却对着新数据）。多留用不了、少留用会错 ⇒ 取保守。
       实测全部消息 stringify 一遍 0.4ms，比它省下来的重建便宜两个数量级。
     · **日期分隔条也要留用**：它每次新建看着不要钱，但新建=一次插入=整片内容重新布局
       —— 省了 380ms 又在这上面花掉 80ms，白干。所以它按「第几条」+ 文本留用（见 dayIdx）。
     · **陈旧节点必须在收尾对账之前清干净**：搬运期 box 里可能同时留着新旧两份，按 [data-mid]
       查节点（问题目录跳转/高亮）可能命中要删的那份。（原教训来自小地图量刻度，小地图已删，
       但「先清陈旧再查节点」这条对任何按 mid 定位的功能都成立。） */
// **节点缓存按会话留存**（批次 33，清单第 18 条那串「反应迟钝」里最后没治的那半条）。
// 上一批把「一条没变就一个节点都不碰」做出来了（重画 120 轮 105→2.1ms），但**换会话**那一下仍在
// 整条重建：缓存只有一个，换会话就整棵作废。实测（tools/perf-probe.js，120 轮）换一次 155ms，
// 拆开是「解析下界 35ms + 建/插 ~30ms + **一次整页布局 90ms**」。
// 留用之后回来再切不再重建任何节点，省掉的是中间那一段；**布局那 90ms 省不掉**（内容真变了，
// 该重排就得重排）—— 所以别把这条读成「换会话会变快很多」，下界在布局那儿。
// 代价是内存：每条会话留一整棵 DOM 子树（最长那条 ~180 轮 ≈ 1.3 万节点），所以只留最近
// SESS_CACHE_MAX 条，超出的按「最久没渲染」淘汰。淘汰掉的节点早被摘出 document，引用一断就回收。
/* 2026-12 视口分页同批 3→8：每棵缓存树现在只装视口窗那几十轮（见 sessViewFrom），
   内存代价比整条会话时代低一个量级，8 条足够覆盖侧栏常用切换（热切不再整棵重建）。 */
const SESS_CACHE_MAX = 8;
const sessNodeCaches = new Map(); // sessId → { msg, round, div }（插入序即 LRU 序）

// 轮容器内部的对齐：只在**节点身份**变了才动 DOM（回答收尾就只换那一条），
// 顺序对不上就换、多出来的摘掉 —— 三种情况都收在这里，别在外面再写一套。
/* 一轮只允许 [用户, 回答] 两个节点 —— 多出来的必须摘掉。
   为什么单独一条：`syncRoundChildren` 只对齐 children[0] / children[1]，第三个孩子**谁也不碰**。
   而 `rd` 是**跨轮复用的元素**（prevRound 命中就整块搬回屏上，见批次 33 的节点缓存），
   所以只要有任何一条路径在 round 里多插了一个「同一条消息」的节点，它就会**一直留在屏上**：
   屏上出现同一段回答两遍，而 `document.querySelector('[data-mid=…]')` 永远只取**第一个** ⇒
   自检层（paintLagSweep）和 repaintFinishedMessage 全都只看第一份，第二份（往往是流式中途的半句）
   谁也修不到。真机 2026-10-18 17:13 那条 2401 字的回答就是这样：整段显示两遍、第二遍尾部缺字
   （盘上只有一份 —— 所以它是**屏上重复**，不是数据重复；Ctrl+R 重建整棵树就好了，这也印证了这点）。 */
function extraChildCount(childCount, hasAi) {
  const want = hasAi ? 2 : 1;
  return childCount > want ? childCount - want : 0;
}

function noteDupWrap(where, detail) {
  try { console.warn('[render] 重复节点：' + where + ' :: ' + detail); } catch { /* 取证不许打断渲染 */ }
  try { if (window.api && window.api.note) window.api.note('DUP_NODE', where + ' :: ' + detail); } catch { /* 同上 */ }
}

/* ---------- 产房留痕：在「插入那一刻」记下调用方 ----------
   上面两条（syncRoundChildren 摘多余的、paintLagSweep 去重）都是**事后**清理，清得掉但答不了
   「谁插的」。2026-10-18 那两轮我查了 48 次工具调用也没找到来路，就是因为证据只有「结果」。
   所以这里在**真正长歪的那一下**同步取栈：
     · round 长出第 3 个孩子 —— 只可能来自 `rd.appendChild/insertBefore`（全仓仅 syncRoundChildren 两处
       直调，其余路径都得经过它），谁绕过去了，栈会指名；
     · `#messages` 下冒出第二条同 data-mid 的 wrap —— 那是「同一轮被画了两遍」的另一种形状
       （不是 3 个孩子，而是两个 round 各带一份），靠上面的孩子数判不出来。
   为什么挂**逐元素**而不是 patch `Node.prototype`：只有 round 与 #messages 两处需要盯，
   挂原型等于给全应用的每次 DOM 操作加分支；而且测试用的是手写 DOM（没有 Node.prototype），
   逐元素挂法在测试里同样成立，不会变成一条「测试永远走不到」的代码。 */
const armedNodes = new WeakSet();
/* 什么时候算「长歪了」：round 的孩子数第一次变成 3 —— 就是多插的那一下。
   （2 = 正常一轮；1 = 只有用户、还没有回答；4+ 是摘手之前的历史残留，不该再重复报） */
function shouldNoteSurplus(label, count) {
  return label === 'round' && count === 3;
}
function noteSurplus(el, label, method, count) {
  let stack = '';
  try {
    stack = String(new Error().stack || '').split('\n').slice(2, 8).join(' | ').replace(/\s+/g, ' ');
  } catch { /* 取不到栈就不留栈，别把留痕本身搞挂 */ }
  noteDupWrap(label + ' 经 ' + method + ' 长出第 ' + count + ' 个节点', '调用栈：' + (stack || '(取不到)'));
}
function watchInsert(el, label) {
  if (!el || armedNodes.has(el)) return;
  armedNodes.add(el);
  for (const method of ['appendChild', 'insertBefore']) {
    const orig = el[method];
    if (typeof orig !== 'function') continue; // 手写 DOM / 桩里没这个方法就跳过
    el[method] = function (...args) {
      const r = orig.apply(this, args);
      try {
        if (shouldNoteSurplus(label, this.children ? this.children.length : 0)) {
          noteSurplus(this, 'round', method, this.children.length);
        } else if (label === 'messages') {
          const added = args[0];
          // 只对「直接插进 #messages 的消息气泡」做检查：正常路径下 wrap 永远在 round 里，
          // 所以这条分支平时一次都不跑（折叠行的 data-mid 是轮 key，不是消息，不必查）
          const mid = added && added.classList && added.classList.contains('msg-wrap')
            && added.dataset && added.dataset.mid;
          if (mid) {
            const same = this.querySelectorAll(`.msg-wrap[data-mid="${mid}"]`);
            if (same && same.length > 1) noteSurplus(this, '#messages 同 data-mid', method, same.length);
          }
        }
      } catch { /* 取证不许打断渲染 */ }
      return r;
    };
  }
}

function syncRoundChildren(rd, userNode, aiNode) {
  const k0 = rd.children[0];
  if (k0 !== userNode) { if (k0) rd.replaceChild(userNode, k0); else rd.appendChild(userNode); }
  const k1 = rd.children[1];
  if (aiNode) { if (k1 !== aiNode) { if (k1) rd.replaceChild(aiNode, k1); else rd.appendChild(aiNode); } }
  else if (k1) k1.remove();
  // 多出来的（第三个起）：上面那两个分支都管不到，必须在这里摘干净
  const extra = extraChildCount(rd.children.length, !!aiNode);
  if (extra) {
    noteDupWrap('round 里多出 ' + extra + ' 个节点', '已摘掉；该轮只允许 [用户, 回答] 两个子节点' +
      (aiNode ? '，回答 data-mid=' + String(aiNode.getAttribute && aiNode.getAttribute('data-mid') || '').slice(0, 8) : ''));
    for (let i = 0; i < extra; i++) {
      const last = rd.lastChild;
      if (!last) break;
      last.remove();
    }
  }
}

/* 上一帧画的是谁、什么形态（2026-12 阅读优先三修）：renderMessages 的落点判据 ——
   同会话 full→full 保位（输出期间/收尾/对账都不许拽人）；换会话或 empty/pending→full 落底一次。
   视图态，不进 store（同 composerOpen 先例）。 */
let lastPaint = { sid: null, kind: 'empty' };

/* 切会话阅读位快照（2026-12 白屏二修）：sid → {mid, off, pinned}。存节点锚不存裸
   scrollTop —— cv 假总高下裸值跨会话必漂（论证在 scroll-map.js captureAnchor 头注）。
   上限与 SESS_CACHE_MAX 同量级即可：快照是几十字节的小对象，32 条足够覆盖侧栏常用切换。 */
const sessScrollSnaps = new Map();

/* ---------- 渲染视口分页（2026-12「用久了卡」的正解） ----------
   只分页**视图**，不分页数据：sess.messages 全量在内存 —— send() 拼模型上下文、
   sendSave/save-one 落盘、问题目录、对账读的都是它。在数据层截断轻则模型失忆，
   重则拿截断历史覆盖磁盘真行（同阶段③「占位 [] 不许覆盖真行」一类事故）。
   DOM 只建最近 VIEW_PAGE_ROUNDS 轮；「加载更早」每次向前扩一页（显式按钮，不做
   滚到顶自动加载 —— 自动加载与跟随权/锚定泵抢 scrollTop，正是抽搐史的老雷区）。
   sessViewFrom：sid → 窗起点（轮下标，0 = 全量）。视图态不进 store（同 composerOpen
   先例）；上限 64 条 —— 记的是个数字，覆盖常用切换绰绰有余。 */
const VIEW_PAGE_ROUNDS = 30;
const sessViewFrom = new Map();
function viewFromOf(sid, total) {
  const v = sessViewFrom.get(sid);
  if (v === undefined) return Math.max(0, total - VIEW_PAGE_ROUNDS); // 首访：只看最近一页
  return Math.max(0, Math.min(v, Math.max(0, total - 1))); // 至少渲染最后一轮（流式豁免/真底判据都指着它）
}
function rememberViewFrom(sid, from) {
  if (!sid) return;
  sessViewFrom.delete(sid);
  sessViewFrom.set(sid, from);
  while (sessViewFrom.size > 64) sessViewFrom.delete(sessViewFrom.keys().next().value);
}
/* ---------- 正文常驻预算 + LRU 卸载（2026-12「用久了卡」另一半，与上面的视口分页成对）----------
   启动时所有会话都是摘要行（messages: []、loaded:false），正文按需取（ensureLoaded）。但取回来的
   正文**没有放回去的路**：用户见过一条，那条就永久留在渲染进程里。视口分页把 DOM 封到 30 轮，
   内存这一半却仍是「访问过的会话全集」—— 真库 239 条会话 / trim 后 113MB 正文，用一会儿就是
   几百 MB 的堆，V8 大 GC 一停就是几十毫秒的顿（本批读数：工具输出 73MB + 思考 8.5MB，正文只有
   5MB —— 堆里的大头正是那些早就不看的旧会话）。
   做法：按字符预算卸掉**最久没看**的正文，退回启动时的摘要行形态（messages: []、loaded:false、
   msgCount 留真数）。盘上就是真源、正文一个字节不动；切回去由 ensureLoaded 原路取回。
   纪律（少一条就是丢数据或白卸）：
   · 只卸 loaded===true 的行 —— 老库行 loaded===undefined（没有 sessionLoad 通道）一律不碰，
     卸完没人能把它读回来；
   · pinned 一律不卸：当前会话 / 草稿 / 待落盘队列（savePendingMany）/ 正在流的会话（state.streams）。
     待落盘这条是数据安全的根：内存里改过、还没写盘的会话不许从手上拿走（本函数从不 scheduleSave，
     所以没进队列 = 没有未落盘的改动）；
   · 就地改不换对象（同 ensureLoaded 的引用纪律：savePendingMany、侧栏、流状态都指着这个对象）；
   · 节点缓存同步摘掉 —— DOM 那棵树也是正文的一份渲染拷贝，留着等于只卸了一半；
   · 账只记视图态（sessBodyChars），不进 store、不外发（同 sessViewFrom）。
   预算 32M 字符（与 store-doctor report 同一把尺：中文 1 字 ≈ 3 字节）：真库最大单条会话 10M
   字符，预算必须明显大于它，否则来回切两条大会话就变成反复读盘。 */
const BODY_BUDGET_CHARS = 32 * 1024 * 1024;
const sessBodyChars = new Map(); // sid → 常驻正文字符数（键序 = LRU 序：先删再插 = 触碰）

/* 正文估算：与 store-doctor report 的四个字段同一把尺（content / reasoning / tool_results / tool_calls）。
   串长取 .length 是 O(1)，整会话扫一遍只是几百次取值 —— 加载与切会话时付得起。 */
function bodyCharsOf(sess) {
  let n = 0;
  const msgs = (sess && sess.messages) || [];
  for (const m of msgs) {
    if (!m) continue;
    n += String(m.content == null ? '' : m.content).length;
    n += String(m.reasoning == null ? '' : m.reasoning).length;
    if (Array.isArray(m.tool_results)) for (const r of m.tool_results) n += String((r && r.content) == null ? '' : r.content).length;
    if (Array.isArray(m.tool_calls)) for (const c of m.tool_calls) n += String((c && c.function && c.function.arguments) == null ? '' : c.function.arguments).length;
  }
  return n;
}

/* 记账 + 触碰（加载到位 / 切到该会话时调）。只记 loaded===true 的行：账是卸载的输入，
   记进来却不能卸的行只会白占预算（见上面第一条纪律）。 */
function noteBodyResident(sess) {
  if (!sess || !sess.id || sess.loaded !== true) return;
  const n = sessBodyChars.has(sess.id) ? sessBodyChars.get(sess.id) : bodyCharsOf(sess);
  sessBodyChars.delete(sess.id);
  sessBodyChars.set(sess.id, n); // 先删再插 = LRU 触碰
}

/* 按当前正文重算账（流收尾后调：那一条的正文刚变长，旧账偏小）。只算不卸 —— 调用方
   removeStream 那一刻还没落盘，卸载会丢内容（论证在 removeStream 里的注释）。
   找不到行（草稿/临时会话/已删）→ 清账，别让一条不存在的记录永远占着预算。 */
function refreshBodyChars(sid) {
  if (!sid) return;
  const s = (state.sessions || []).find((x) => x && x.id === sid);
  if (!s || s.loaded !== true) { sessBodyChars.delete(sid); return; }
  sessBodyChars.delete(sid);
  sessBodyChars.set(sid, bodyCharsOf(s));
}

/* 卸载一条：退回摘要行形态。不算"删数据"—— 正文真源在盘上，这里只是不留内存副本。 */
function unloadSessionBody(sess) {
  if (!sess || sess.loaded !== true) return false;
  sess.msgCount = (sess.messages || []).length; // 占位文案要说真数（不许退成「条数未知」）
  sess.messages = [];
  sess.loaded = false;
  sessNodeCaches.delete(sess.id); // DOM 树同样带正文，留着等于只卸一半
  sessBodyChars.delete(sess.id);
  return true;
}

/* 按预算卸载（keepId = 刚加载的那条：本轮的因，不许被本轮卸掉）。返回卸载掉的字符数。 */
function evictBodies(keepId) {
  const pinned = new Set();
  const act = activeSession();
  if (act) pinned.add(act.id);
  if (state.draft && state.draft.id) pinned.add(state.draft.id);
  if (keepId) pinned.add(keepId);
  for (const id of savePendingMany.keys()) pinned.add(id); // 未落盘的改动不许从手上拿走
  if (state.streams && typeof state.streams.keys === 'function') for (const id of state.streams.keys()) pinned.add(id);
  let total = 0;
  for (const n of sessBodyChars.values()) total += n;
  if (total <= BODY_BUDGET_CHARS) return 0;
  let freed = 0, dropped = 0;
  for (const [id, n] of Array.from(sessBodyChars)) { // 键序 = LRU 序：排在前面的最久没用
    if (total <= BODY_BUDGET_CHARS) break;
    if (pinned.has(id)) continue;
    const s = (state.sessions || []).find((x) => x && x.id === id);
    if (!s || s.loaded !== true) { // 行没了/已不在可卸态：账清掉，别永远占着预算
      sessBodyChars.delete(id);
      total -= n;
      continue;
    }
    if (unloadSessionBody(s)) { total -= n; freed += n; dropped++; }
  }
  if (dropped) {
    try { if (window.api && window.api.note) window.api.note('BODY_UNLOAD', 'sessions=' + dropped + ' freed=' + Math.round(freed / 1024) + 'KB resident=' + Math.round(total / 1024) + 'KB of ' + Math.round(BODY_BUDGET_CHARS / 1024) + 'KB'); } catch { /* 留痕失败绝不影响卸载 */ }
  }
  return freed;
}

/* 「加载更早」：向前扩一页 + 锚定保位。锚 = 当前视口跨顶线那条消息（captureAnchor，
   与切会话快照同一把尺）—— prepend 后按节点钉回原阅读位，免疫 cv 假总高；
   拿不到锚（贴底/桩）退化为 scrollHeight 差值补偿。 */
function loadEarlierRounds() {
  const sess = activeSession();
  if (!sess) return;
  const total = groupRounds(sess.messages).length;
  const from = viewFromOf(sess.id, total);
  if (from <= 0) return;
  const box = $('#messages');
  const prevH = box ? box.scrollHeight : 0;
  const prevTop = box ? box.scrollTop : 0;
  const snap = captureAnchor();
  rememberViewFrom(sess.id, Math.max(0, from - VIEW_PAGE_ROUNDS));
  renderMessages(true); // 保位分支：先钉回旧 scrollTop，再由下面的锚/差值接管
  if (!box) return;
  if (snap && restoreAnchor(snap)) return;
  box.scrollTop = prevTop + (box.scrollHeight - prevH);
  noteProgScrollTop(box.scrollTop);
}
/* 问题目录跳转的「让命中轮进窗」注入点（msg-search.js 经 setExpandRound 喂，接线形状
   沿用折叠时代）：命中轮在窗外时把窗扩到包含它，jumpToHit 随后的 renderMessages(true)
   才找得到节点。窗内命中不动窗 —— 别把用户翻过的历史无谓抽走。 */
function expandRoundForSearch(sid, roundKey) {
  const sess = state.sessions.find((s) => s && s.id === sid) || (state.draft && state.draft.id === sid ? state.draft : null);
  if (!sess) return;
  const rounds = groupRounds(sess.messages);
  const idx = rounds.findIndex((r) => r.user.id === roundKey);
  if (idx < 0) return;
  if (idx < viewFromOf(sid, rounds.length)) rememberViewFrom(sid, idx);
}

function rememberScrollSnap(sid) {
  if (!sid) return;
  const snap = captureAnchor();
  if (!snap) return;
  sessScrollSnaps.delete(sid);
  sessScrollSnaps.set(sid, snap);
  while (sessScrollSnaps.size > 32) sessScrollSnaps.delete(sessScrollSnaps.keys().next().value);
}

/* ---------------- cv 占位估值按会话校准（2026-12 sj-probe：首滚「一顿一顿」） ----------------
   症状与实锤：content-visibility:auto 的冷区（没见过真高的 wrap）用 --cv-est 占位，首滚每进
   一轮就把占位换成真高 —— 一次整页布局，帧被拉成 33ms 双倍帧（sj-probe：冷区 150 帧掉 12 帧，
   同区第二遍只掉 1 帧；scrollHeight 缩水 2.4% = 滚动条总长边滚边变，thumb 跟着跳步）。
   处置：把「屏外轮的真实高度」在**空闲时**分批付掉，首滚时占位≈真高，布局账已结清。
   手法：给 wrap 挂 .cv-measure（content-visibility:visible 豁免，见 styles.css），挂一批 →
   读一次 offsetHeight（一批只付一趟布局）→ 摘类。cv:auto 的「auto 记忆」在可见态量到的真高
   会留下，摘类后占位即用真值。每帧至多 CV_BATCH 个、只在 requestIdleCallback 的空闲片里跑，
   滚动/流式进行中让路（deadline.timeRemaining 不够就下一片）。
   纪律：
   ① 只量**当前会话**的 wrap，切会话即作废重来（WeakSet 记见过的节点，LRU 缓存复用的节点不重付）；
   ② 末轮/展开思考的 wrap 本来就豁免 cv（styles.css），跳过不量；
   ③ 量完顺手把均高写进 --cv-est（inline 在 #messages，子 wrap 继承）：**没来得及量的**冷区
      占位也接近真高 —— 这是「估值校准」那一半，量真高是「预热」那一半，两半都收敛首滚掉帧。
   ④ 只读几何 + 挂摘一个 class，不碰 scrollTop、不碰消息数据；渲染重画换掉的节点自然重进队列。 */
const CV_BATCH = 6;               // 每空闲片最多量几个 wrap（一批一趟布局，实测 240 轮均高 ~800px，
                                  // 6 个 ≈ 半屏内容，单片布局成本与一次滚轮帧同量级）
const CV_SCAN_MAX = 48;           // 每片最多**看**多少个 wrap（找没量过的也要走查询，别把整会话扫穿）
const cvMeasured = new WeakSet(); // 量过真高的 wrap（节点级记忆，随节点销毁自动消失）
const cvWarmCursors = new WeakMap(); // box → 扫描游标（量到第几个孩子；LRU 缓存换树也不从头扫）
/* 真高样本账与已写估值按**会话**记（2026-12 切会话抽搐修）：旧版按 box 记 —— #messages 是
   同一个盒子，A 会话（代码块多、均高上千 px）校准出的 --cv-est 直接套给 B 会话（短问答、
   真高一两百 px）的冷区，占位差好几倍：切会话恢复落点/滚动条总长边滚边漂，预热泵还在
   restoreAnchor 复核窗里改高度（视口上方突变 → 浏览器锚定 + 复核链各补一次 = 切完来回弹）。
   处置：换会话即清账 + 摘 inline 估值（回退 CSS 兜底 420px），本会话攒够样本再校准自己的。 */
const cvEstAcc = new Map();          // sid → { sum, n } 真高样本账（校准用，跨片累计）
const cvEstSid = new WeakMap();      // box → 估值当前归属的会话（换会话时清账/摘值的判据）
const CV_ACC_MAX = 32;               // 与 SESS_CACHE_MAX 同量级：账是几十字节小对象，LRU 封顶
/* ---------------- 真高持久账（2026-12 切会话抽搐二修，real-switch-probe 真库实锤） ----------------
   症状：真库副本回放（213 会话 / 234MB）冷切最大会话 7 次帧间大跳（单帧 +55548px）、
   scrollHeight 累计抖 15.4 万 px、连续 10 帧视口无文字（白屏）；快切落定后每 ~33ms 一次
   dSh=-812/dSt=-385 的规律锯齿持续几十帧；上滚阅读→切走→切回落点偏 -12729px。
   病灶：预热泵每空闲片量 3 个 wrap，**每片都改一次 scrollHeight**（估值 420 ↔ 真高几千 px
   的差逐批兑现），而切会话落点复核链（restoreAnchor settle）同时在跑 —— 泵改地形 → 链补
   位移 → 泵下一片又改 → 再补 = 抽搐；视口落在没量过的冷区 = 白屏；快照锚在估值坐标系里，
   切回时预热进度不同 = 读回漂移。上一批「按会话清账」只治了 A 会话估值污染 B 会话，
   没治「泵在链活着时持续改地形」—— 合成探针（短会话无冷区）全绿、真库照抽的原因。
   处置（三件一体，缺一抽搐就回来）：
   ① **量过的真高按 mid 持久记账**（cvHeightLedger，跨切会话存活），建节点/换屏时把账写进
      wrap 的 inline contain-intrinsic-size（`auto <真高>px`：auto 记忆优先，账是兜底）——
      热切占位即真高，地形不再逐片变，链不用追；
   ② **估值校准只在首片落一次**（见 calibrateCvEst 头注）：旧版每片重写 --cv-est，
      没量过的冷区占位跟着逐片变 = 泵自己制造的第二路地形抖动；
   ③ 落点复核窗内泵照旧让路（isAnimating / is-scrolling，原有闸不动）。
   失效纪律（账是「当前排版下的真高」，排版变了账就是错的）：
   · 窗 resize / 侧栏开合（栏宽变 → 折行变）→ invalidateCvHeights 全清（inline 一并摘）；
   · 流式帧改的是末轮（CSS 恒豁免 cv，inline 占位不参与），不逐帧动账；
     **收尾**（repaintFinishedMessage / finalizeStream）与内容重建（takeOrBuild 重建节点）
     按 mid 销账 —— 新内容新高度，下一轮预热重量；
   · 展开思考的 wrap 恒豁免 cv，量它无意义 → 跳过且不记账（原有纪律不变）。
   上限：每会话账 ≤ CV_LEDGER_MAX 条（超长会话只记前 N 条，其余靠 ② 的会话均高兜底），
   会话数 ≤ CV_ACC_MAX（与样本账同量级，LRU）。 */
const cvHeightLedger = new Map();    // sid → Map(mid → 真高 px)，LRU 封顶 CV_ACC_MAX
const CV_LEDGER_MAX = 600;           // 每会话最多记几条真高（一条 ≈ 十几字节，600 条 ≈ 10KB 级）
function cvLedgerOf(sid) {
  let m = cvHeightLedger.get(sid);
  if (!m) {
    m = new Map();
    cvHeightLedger.delete(sid); cvHeightLedger.set(sid, m); // 先删再插 = LRU 触碰
    while (cvHeightLedger.size > CV_ACC_MAX) cvHeightLedger.delete(cvHeightLedger.keys().next().value);
  }
  return m;
}
// 记账 + 当场写 inline（量完即生效：本会话后续重画/切回都直接用真高占位）
function cvNoteHeight(sid, w, h) {
  if (!sid || !w || !w.dataset || !w.dataset.mid || !(h > 0)) return;
  const m = cvLedgerOf(sid);
  if (!m.has(w.dataset.mid) && m.size >= CV_LEDGER_MAX) return; // 超长会话封顶：不无限长账
  m.set(w.dataset.mid, Math.round(h));
  w.style.containIntrinsicSize = 'auto ' + Math.round(h) + 'px';
}
// 销账（内容变了：收尾/重建）：账 + inline 一起清，下一轮预热重量
function cvForgetHeight(sid, mid) {
  const m = sid && cvHeightLedger.get(sid);
  if (m) m.delete(mid);
}
/* 切走前把屏上**已量过**的真高收进账（2026-12 抽搐三修）：cv:auto 的「auto 记忆」
   在用户滚过的 wrap 上已存了真高，但那是浏览器内部账 —— 节点缓存 LRU 淘汰（只留 3 条）
   或换屏重建后就丢了，切回来又从估值 420 起步 = 再抖一遍。这里把「浏览器已见过真高」
   的 wrap（cvMeasured 记着）的 offsetHeight 收进持久账：只读几何不写 DOM，
   且只读**屏上这棵**（离屏缓存子树读几何会强制整页布局，不碰）。
   未量过的 wrap 不读（读它 = 替浏览器付整页布局，正是预热要摊掉的成本）。
   ⚠ 快切时本函数会在一条会话还没画完（ensureLoaded 未回）就又被切走 —— 屏上只有
   占位/半棵子树，量到的不是那条会话的真高。所以只收「屏上确实是这条会话」的账：
   判据 = 屏上第一个 wrap 的 data-mid 属于 cur.messages（占位态 messages=[] 自然跳过）。 */
function cvHarvestOnLeave(sid) {
  if (!sid) return;
  const box = $('#messages');
  if (!box) return;
  const sess = state.sessions.find((s) => s && s.id === sid);
  if (!sess || !sess.messages || !sess.messages.length) return;
  const first = box.querySelector('.msg-wrap');
  if (!first || !sess.messages.some((m) => m.id === first.dataset.mid)) return;
  for (const w of box.querySelectorAll('.msg-wrap')) {
    if (!cvMeasured.has(w) || !w.dataset.mid) continue;
    if (w.querySelector('.thinking-details[open]')) continue; // 豁免 cv 的高度不是占位高
    const h = w.offsetHeight;
    if (h > 0) cvNoteHeight(sid, w, h);
  }
}
/* 冷切同步量高（2026-12 抽搐四修）：第一次切进一条会话时持久账是空的，上百个 wrap 全从
   420px 估值起步 —— 落点钉在假地形上，预热泵边量边改、复核链边追边补 = 白屏 + 横跳
   （真库回放 cold blankMax=15 帧实锤）。换屏分支在落点**之前**把整屏一次量完：
   全挂 cv-measure → 纯读一遍 offsetHeight（只付一趟布局）→ 记账写 inline → 统一摘类。
   代价是冷切那一下的整页渲染（百毫秒级，一次性），换掉的是随后一秒多的抽搐 + 白屏；
   热切账全在，这个函数只补 inline 不付布局。展开思考的 wrap 恒豁免 cv，量它无意义 → 跳过。 */
function cvColdMeasureNow(box, sess) {
  if (!box || !sess || !sess.messages || !sess.messages.length) return;
  const ledger = cvHeightLedger.get(sess.id);
  let acc = cvEstAcc.get(sess.id);
  if (!acc) {
    acc = { sum: 0, n: 0 };
    cvEstAcc.delete(sess.id); cvEstAcc.set(sess.id, acc); // 先删再插 = LRU 触碰
    while (cvEstAcc.size > CV_ACC_MAX) cvEstAcc.delete(cvEstAcc.keys().next().value);
  }
  const pending = [];
  for (const w of box.querySelectorAll('.msg-wrap')) {
    if (!w.dataset || !w.dataset.mid) continue;
    if (w.querySelector('.thinking-details[open]')) { cvMeasured.add(w); continue; }
    const known = ledger && ledger.get(w.dataset.mid);
    if (known > 0) { // 账里有：只补 inline（LRU 复用节点可能带别会话的旧值），不付布局
      cvMeasured.add(w);
      if (w.style.containIntrinsicSize !== 'auto ' + known + 'px') w.style.containIntrinsicSize = 'auto ' + known + 'px';
      acc.sum += known; acc.n++;
      continue;
    }
    pending.push(w);
  }
  if (pending.length) {
    for (const w of pending) w.classList.add('cv-measure');
    const heights = pending.map((w) => w.offsetHeight); // 纯读阶段：首个读付一趟布局，其余命中缓存
    pending.forEach((w, k) => {
      cvMeasured.add(w);
      const h = heights[k];
      if (h > 0) { acc.sum += h; acc.n++; cvNoteHeight(sess.id, w, h); } // 写阶段：可见态写 inline 不改几何
    });
    for (const w of pending) w.classList.remove('cv-measure'); // 摘类后占位=真高（auto 记忆 + inline 兜底）
  }
  calibrateCvEst(box, sess.id, acc);
}
// 建节点/换屏时按账恢复 inline 占位（一个 wrap 一次查账，O(1)）
function cvApplyLedger(sid, wrap) {
  const m = sid && cvHeightLedger.get(sid);
  const h = m && wrap.dataset && m.get(wrap.dataset.mid);
  if (h > 0) wrap.style.containIntrinsicSize = 'auto ' + h + 'px';
}
// 排版失效（窗 resize / 侧栏开合）：全部账作废 + 屏上 inline 全摘 + 预热游标归零重扫。
// 不做「按新宽度折算」的聪明账 —— 折行是非线性的，折算就是新一轮假高度。
// ⚠ 缓存里**离屏**的会话子树也要摘 inline（2026-12 抽搐三修）：只摘屏上那棵，
//    切回缓存会话时旧宽度真高又原样上屏（账已清、inline 还在 = 假地形复活）。
function invalidateCvHeights() {
  cvHeightLedger.clear();
  cvEstAcc.clear();
  const strip = (root) => {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('.msg-wrap').forEach((w) => {
      if (w.style.containIntrinsicSize) w.style.removeProperty('contain-intrinsic-size');
    });
  };
  const box = $('#messages');
  if (box) {
    if (box.style.getPropertyValue('--cv-est')) box.style.removeProperty('--cv-est');
    cvWarmCursors.delete(box);
    strip(box);
  }
  for (const cache of sessNodeCaches.values()) {
    for (const entry of cache.msg.values()) strip(entry.node);
  }
  scheduleCvWarm();
}
let cvWarmRaf = 0;
/* 流式让路窗（白屏七修②③）：当前会话有流时，泵每片之间至少歇 120ms。
   记时刻而不是排 timer —— cvWarmSchedule 的「已有排队就 return」闸会把让路 timer 吞掉/续期。 */
let cvStreamYieldUntil = 0;
function calibrateCvEst(box, sid, samples) {
  // 均高只认真高样本（预热时顺手采的 offsetHeight）。**不在这里读几何** ——
  // 对没量过的 wrap 读 offsetHeight 正是本函数要摊掉的整页布局，校准自己再付一遍就白干了。
  if (!samples || samples.n < 8) return; // 样本太少不校准（短会话/刚开屏，420 兜底够用）
  /* 只落一次（2026-12 抽搐二修②）：旧版每片都重写 --cv-est —— 均高随样本累计逐片漂，
     **没量过的冷区**占位跟着逐片变 = 预热泵自己制造的第二路地形抖动（真库快切实锤
     每 ~33ms 一次 dSh 突变）。首片够样本就定值，之后不再动：占位稳定比占位精确更重要
     （量过的 wrap 已有真高账兜着，见 cvHeightLedger；没量过的用首片均高，误差一次性付清）。 */
  if (cvEstSid.get(box) === sid && box.style.getPropertyValue('--cv-est')) return;
  const est = Math.max(120, Math.min(2400, Math.round(samples.sum / samples.n)));
  const want = est + 'px';
  if (box.style.getPropertyValue('--cv-est') !== want) box.style.setProperty('--cv-est', want);
  cvEstSid.set(box, sid);
}
// 换会话对账（renderMessages 换屏分支 + cvWarmPump 开头都走它）：估值不是本会话的 → 摘 inline。
// 样本账**不清**（2026-12 抽搐二修）：cvEstAcc 按 sid 记账本就不会串会话，清掉反而让热切
// 重新攒样本、--cv-est 迟迟落不下来（冷区占位退回 420 兜底 = 又一路地形抖动）。
// 同会话重画不动（LRU 复用节点时本片可能 0 新样本，校准仍要用历史账）。
function resetCvEstOnSwitch(box, sid) {
  if (cvEstSid.get(box) === sid) return;
  cvEstSid.set(box, sid);
  if (box.style.getPropertyValue('--cv-est')) box.style.removeProperty('--cv-est');
}
function cvWarmPump(deadline) {
  cvWarmRaf = 0;
  const box = $('#messages');
  if (!box || !box.isConnected) return;
  const sess = activeSession();
  if (!sess || document.body.classList.contains('no-msgs')) return;
  /* 流式进行中让路，但**只让当前会话的流、且让路必须真能到期**（2026-12 白屏七修，blank7-probe 实锤）：
     旧闸 `if (state.streams.size) { cvWarmSchedule(1200); return; }` 有三宗病：
     ① 全局判据 —— 后台会话在跑（并行生成是常驻形态），用户正看的会话冷区**永远**不预热：
        上百个 wrap 停在估值占位上，视口落在没量过的冷区 = 白屏；字数账全对 ⇒ paintLagSweep
        判不出救不了；切走再切回走 cvColdMeasureNow 整屏量高才复活 —— 正是用户
        「输出过程中白屏，滑滚轮没字，切别的对话再回来才有」的形状（探针 bg 场景 0/80 实锤）。
     ② 1200ms 长让路 + 流式期间每帧重渲染路径反复 scheduleCvWarm —— 泵几乎不跑
        （探针 fg 场景 3s 0/82 实锤），长流 + 上滚阅读照样落冷区白屏。
     ③ 让路若走 cvWarmSchedule 的 timer，会被「已有排队就 return」的闸吞掉/续期，永远到不了期。
     处置：后台流不占本屏布局预算，照常预热；当前会话有流时**每片之间歇 120ms**（≈7 帧，
     吐字帧优先）—— 让路用「记时刻」而不是排 timer：窗内被调度到就直接 return（不重置时刻），
     窗到点后的第一次调度照常量。泵本来就是分片带预算的（CV_BATCH + timeRemaining<3 即停），
     与吐字帧互让靠片内预算，不是整段饿死。落点复核/用户滚动/缓动的让路闸在下面，原样不动。 */
  if (state.streams.has(sess.id)) {
    const now = performance.now();
    if (now < cvStreamYieldUntil) { cvWarmSchedule(120); return; } // 让路窗内：排一片到点再来（不重置时刻）
    cvStreamYieldUntil = now + 120;       // 本片放行，下一片至少歇 120ms
  } else {
    cvStreamYieldUntil = 0;
  }
  /* 让路闸（2026-12 抽搐二修后重写）：
     ① 缓动动画在飞（ScrollMap.isAnimating）—— 预热改视口上方高度，恰和缓动落点互拽；
     ② 用户正在滚（is-scrolling 由 bind 的 wheel/touch 淡出挂摘，停手 1s 才摘）；
     ③ 落点复核链在飞（ScrollMap.settleActive，2026-12 抽搐二修新增）——
        real-switch-probe 真库回放实锤：旧分工「复核窗互拽交给 scroll-map 侧管」守不住，
        落定后泵仍每 ~33ms 改一次 scrollHeight（dSh=-675 锯齿 ×36 帧），settle 链逐片
        追补 = 用户看到的抽搐。冷会话首跑的量高片（账上没数、地形真会变）绝不与落点链
        同帧；真高账（cvHeightLedger）热后补量片地形变化≈0，这道闸几乎不拦 ——
        旧禁令「拿落点窗当闸会饿死预热」（sw-probe 六跑）的前提是每片都改地形，
        真高账 + 估值只落一次把那个前提拆了，饿死的只是冷区首次量高该让路的那几百毫秒。
     ⚠ isAnimating/settleActive 不挂全局别名（陷阱 93/94/95）：只经 ScrollMap.* 读。 */
  if (ScrollMap.isAnimating() || document.body.classList.contains('is-scrolling')) { cvWarmSchedule(300); return; }
  if (ScrollMap.settleActive && ScrollMap.settleActive()) { cvWarmSchedule(120); return; }
  resetCvEstOnSwitch(box, sess.id); // 换会话：旧会话的估值/样本账不许污染本会话（见 resetCvEstOnSwitch 头注）
  const kids = box.children;
  let i = cvWarmCursors.get(box) || 0;
  // 样本账按会话累计（LRU 缓存复用节点时本片可能 0 新样本，校准仍要用历史账）
  let acc = cvEstAcc.get(sess.id);
  if (!acc) {
    acc = { sum: 0, n: 0 };
    cvEstAcc.delete(sess.id); cvEstAcc.set(sess.id, acc); // 先删再插 = LRU 触碰
    while (cvEstAcc.size > CV_ACC_MAX) cvEstAcc.delete(cvEstAcc.keys().next().value);
  }
  let done = 0, scanned = 0, stopped = false;
  /* 两段式量高（2026-12 抽搐三修，real-switch-probe 二跑实锤 dSt≈dSh 锯齿仍在）：
     旧版「挂类→读高→摘类」逐个串行 —— 每读一次 offsetHeight 都强制一趟**全量**布局
     （cv-measure 把屏外 wrap 强制可见，整页几何重算），且摘类后该 wrap 的占位从估值换真高，
     **下一个** wrap 的强制布局又把这个高度变化兑现进 scrollHeight ⇒ 一片 6 个 = 6 次地形突变，
     浏览器锚定/复核链逐次追补 = 抽搐。改成：先给本片全部待量 wrap 挂类 → **只读一次**
     offsetHeight（一趟布局量完全部）→ 统一摘类 + 记账。一片只改一次地形，且改在
     settleActive 闸外的空闲片里，锚定一次补完。 */
  const batch = [];
  while (i < kids.length && scanned < CV_SCAN_MAX && batch.length < CV_BATCH && !stopped) {
    const rd = kids[i]; scanned++;
    if (!rd.classList || !rd.classList.contains('round')) { i++; continue; }
    for (const w of rd.children) {
      if (!w.classList.contains('msg-wrap') || cvMeasured.has(w)) continue;
      if (w.querySelector('.thinking-details[open]')) { cvMeasured.add(w); continue; } // 豁免 cv 的不用量
      /* 账里已有真高（上次会话量过，inline 已按账恢复）→ 不重付布局，样本照进账
         （均高账跨切会话累计，热切时首片就有足够样本落 --cv-est）。 */
      const known = cvHeightLedger.get(sess.id) && cvHeightLedger.get(sess.id).get(w.dataset.mid);
      if (known > 0) {
        cvMeasured.add(w); acc.sum += known; acc.n++;
        /* inline 兜底恢复：LRU 复用的节点可能带着**别的会话**的 inline 真高（账按 sid 记、
           节点按会话缓存复用，两条线不重合）—— 不重写就是拿 A 的真高占 B 的位。 */
        if (w.style.containIntrinsicSize !== 'auto ' + known + 'px') w.style.containIntrinsicSize = 'auto ' + known + 'px';
        continue;
      }
      if (deadline && deadline.timeRemaining && deadline.timeRemaining() < 3 && batch.length > 0) { stopped = true; break; }
      w.classList.add('cv-measure');
      batch.push(w);
      if (batch.length >= CV_BATCH) break;
    }
    if (!stopped) i++; // 预算中断时游标停在本轮：下片重扫它（已量的 cvMeasured 跳过，不重付）
  }
  if (batch.length) {
    /* 纯读→写两段（2026-12 抽搐四修）：旧版读一个就 cvNoteHeight 写一次 inline ——
       style 写使布局失效，下一个 offsetHeight 又强制重算，「一片一趟布局」是假的。
       先把高度全读完（首个读付一趟布局，其余命中同帧缓存），再统一记账。 */
    const heights = batch.map((w) => w.offsetHeight);
    /* 视口上方地形补偿（2026-12 白屏七修④，用户「来回切 + 滚轮看，原对话位置有些会变」）：
       本片把估值占位换成真高，视口**上方**的 wrap 高度一变，下方内容整体位移。浏览器
       overflow-anchor 只锚**屏内可见**节点 —— 视口落在没量过的冷区（整屏跳过绘制）时
       没有可锚节点，这一跳没人补；maintainReadAnchor 只在「当前会话有流且 follow=false」
       时才跑，无流会话同样没人补。旧闸「有流就整段不预热」顺带掩盖了这条缝，泵恢复
       干活后露出来。处置：摘类前记每个待量 wrap 的视口相对位置，摘类后对**顶线上方**
       的 wrap 累加高度差，一次性补回 scrollTop（经 ScrollMap.noteProgScroll 登记，
       scroll 监听不误判成用户上滚）。屏内/屏下的 wrap 不补（屏内交给 overflow-anchor，
       屏下不影响视口）。只读几何不写 DOM 的两段式纪律不变：读在摘类前、补在摘类后。 */
    const boxTop = box.getBoundingClientRect().top;
    const aboveTops = batch.map((w) => w.getBoundingClientRect().top - boxTop);
    batch.forEach((w, k) => {
      cvMeasured.add(w);
      const h = heights[k];
      if (h > 0) { acc.sum += h; acc.n++; cvNoteHeight(sess.id, w, h); } // 真高持久账（抽搐二修①）
    });
    for (const w of batch) w.classList.remove('cv-measure'); // 统一摘类：占位换真高只在这一刻发生一次
    let shift = 0;
    batch.forEach((w, k) => {
      if (aboveTops[k] < 0) shift += (w.getBoundingClientRect().top - boxTop) - aboveTops[k];
    });
    if (Math.abs(shift) >= 2) {
      box.scrollTop = Math.max(0, box.scrollTop + shift);
      ScrollMap.noteProgScroll(box.scrollTop);
    }
    done = batch.length;
  }
  cvWarmCursors.set(box, i);
  calibrateCvEst(box, sess.id, acc);
  if (i < kids.length) cvWarmSchedule(0); // 没量完：下一空闲片从游标继续
}
let cvWarmTimer = 0;
function cvWarmSchedule(delayMs) {
  if (cvWarmRaf || cvWarmTimer) return;
  const go = () => {
    cvWarmTimer = 0;
    if (typeof requestIdleCallback === 'function') cvWarmRaf = requestIdleCallback(cvWarmPump, { timeout: 800 });
    else cvWarmRaf = requestAnimationFrame(() => cvWarmPump(null));
  };
  if (delayMs > 0) cvWarmTimer = setTimeout(go, delayMs);
  else go();
}
/* 入口：renderMessages 画完真身后调（空态/占位不调）。不立即量 —— 排进空闲片，
   把「首滚前的布局账」摊到用户还没开始滚的那几百毫秒里。 */
function scheduleCvWarm() { cvWarmSchedule(180); }

function renderMessages(keepScroll) {
  const box = $('#messages');
  watchInsert(box, 'messages'); // 产房留痕：同一条消息若绕过 round 直接插进来，这里能抓到栈
  const prevTop = box.scrollTop;
  updateNavTitle();
  syncComposerLine(); // 线/框形态对账：流式起止、确认条挂摘都经重渲染走到这里
  const sess = activeSession();
  /* 阶段③：未加载的摘要行不许走「空态问候语」——那是对着一条百轮会话说「你好，开始新对话」。
     画一行加载占位，ensureLoaded 到位后重画。
     ⚠ 白屏十修（2026-12 用户「切换对话部分短暂白屏约 1 秒然后有回复」）：判据不再要求
     msgCount>0 —— 阶段④懒路占位行 msgCount 恒 -1（条数未知，store.js loadFromDb），
     旧判据把它漏进空态问候语：切到这类会话先白屏/问候语 ~读盘时长，正文到位才跳出来。
     loaded===false 一律画占位；真空会话由 ensureLoaded 读回后（messages=[] 且 loaded:true）
     走问候语，逐字不变。老库行 loaded===undefined 同样不受影响。 */
  const pendingLoad = !!(sess && sess.loaded === false);
  // 空态：输入框上移与问候语成组；有消息后回底部常驻
  document.body.classList.toggle('no-msgs', !sess || (!sess.messages.length && !pendingLoad));
  if (!sess || (!sess.messages.length && !pendingLoad)) {
    box.innerHTML = '';
    lastPaint = { sid: sess ? sess.id : null, kind: 'empty' }; // 下一帧真身进来要落底（占位→真身同一条规矩）
    /* 空态也是「换了一屏内容」：上一会话的落点复核链/阅读位补偿锚必须立刻作废 ——
       不清的话，切到空会话后的 ≤8 帧里旧链还拿着已离树的锚节点逐帧写 scrollTop（代际闸
       只在 cancelScrollAnim 时递增，这里不调它，靠 isConnected 闸兜底；补偿锚则靠这里作废）。 */
    invalidateReadAnchor();
    if (sess) sessNodeCaches.delete(sess.id); // 空会话不留节点：留着就是一棵跟当前内容无关的树
    syncMsgSearch(); // 空态早退也要对账（切到空会话时旧检索列表必须作废）
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    /* 启动画已整体退役（2026-12 用户拍板 A 案：按钮退回字符后手写「你好」成了孤儿风格，
       「为啥突然手写体看着有点怪」→ 全界面统一回标准字体风）。greet-art.js 同批删除，
       问候语一律走下面的逐字彩文本 —— 包括内置那句「你好」，不再有图形特例。 */
    const h = document.createElement('h1');
    const g = pickGreeting(state.settings); // 按天轮换 + 指定日优先；格式见 parseGreetings
    if (g.brand) {
      const sp = document.createElement('span');
      sp.className = 'brand';
      sp.textContent = g.brand;
      h.appendChild(sp);
    }
    /* 逐字彩（2026-12 用户点名「你好…一个字一个色」）：正文逐字包 span.greet-ch，
       配色全住 styles.css（.greet-ch:nth-child 六色轮转），这里只切字不管色。
       Array.from 按码点切（emoji/生僻字不被劈成两半）；空白字符走文本节点 ——
       不占 nth-child 位次，色轮只在可见字上转。包一层 .greet-body：brand 那颗 span
       也是 h1 的孩子，不隔离的话它会占掉一个 nth-child 位次、色轮随有没有 brand 漂移。 */
    const bodyWrap = document.createElement('span');
    bodyWrap.className = 'greet-body';
    for (const ch of Array.from(g.body)) {
      if (/\s/.test(ch)) { bodyWrap.appendChild(document.createTextNode(ch)); continue; }
      const sp = document.createElement('span');
      sp.className = 'greet-ch';
      sp.textContent = ch; // textContent：配置内容不经 innerHTML（与旧版同一条安全线）
      bodyWrap.appendChild(sp);
    }
    h.appendChild(bodyWrap);
    empty.appendChild(h);
    box.appendChild(empty);
    return;
  }
  if (pendingLoad) {
    // 加载占位：只说事实（有多少条、正在读），不画假消息。ensureLoaded 失败时它留在屏上，
    // 与 composer 警告条一起把「读不出来」说清楚 —— 比空态问候语诚实。
    box.innerHTML = '';
    lastPaint = { sid: sess.id, kind: 'pending' }; // 真身到位后的重画要落底一次
    sessNodeCaches.delete(sess.id);
    syncMsgSearch();
    const ph = document.createElement('div');
    ph.className = 'empty-state';
    const h = document.createElement('h1');
    // msgCount=-1（阶段④懒路：条数未知）不编假数，只说「正在读取」
    h.textContent = sess.msgCount > 0
      ? `正在读取这条会话的 ${sess.msgCount} 条消息…`
      : '正在读取这条会话…';
    ph.appendChild(h);
    box.appendChild(ph);
    return;
  }
  // 旧缓存按**会话**取（批次 33）：换会话不再 `box.innerHTML = ''` 把上一棵整没了，而是让它留在
  // 自己的缓存里 —— 它会被下面那句「不在 plan 里的摘掉」摘出 document 但**不销毁**，切回去直接复用。
  // 注意这里读的必须是**本条会话**那份：拿别人的 Map 当 prev，命中的是陌生 id（无害），
  // 但真正会出事的是**覆盖写**（把 A 的节点记进 B 的账，切回 A 时节点身份对不上）。
  const cached = sessNodeCaches.get(sess.id);
  // 目标会话**没有**缓存（从没渲染过 / 已被 LRU 淘汰）：上一条的节点反正一个都不会被复用，整块清掉
  // 比让下面那段 diff 逐个 remove 便宜（上一批实测 120 轮 `innerHTML=''` 只要 5.8ms，逐个摘是上百次
  // DOM 操作）。注意清掉的是**树**不是节点 —— 上一条会话的缓存仍引用着它们，切回去照样捡得回来。
  if (!cached) box.innerHTML = '';
  const prevMsg = cached ? cached.msg : new Map();
  const prevRound = cached ? cached.round : new Map();
  const prevDiv = cached ? cached.div : new Map();
  const nextMsg = new Map(), nextRound = new Map(), nextDiv = new Map();
  const cur = Array.from(box.children);

  // 消息节点：签名没变就把上一轮那个整个搬来，否则新建
  /* 缓存命中的前置判据：**节点自己记着它画了多少字**（`.md` 的 dataset.paintedLen，两条渲染路径都写）。
     签名相同只说明「数据没变」，不说明「屏上跟得上」—— 流式期间那个节点是一路**直接画**上去的，
     签名可能与数据一致，却只画到一半 ⇒ 复用就等于把半句话搬回屏上。
     实测（test/_probe-half2.js 的 B 段，真库快照 + 真渲染层）：把节点退回 2200/2740，
     切走再切回来，`renderMessages` 命中缓存，屏上**仍是 2200、尾巴不在** —— 也就是说上一轮我教用户的
     「切走再切回」那一招在这条路上根本不成立。判据只治「屏上比数据短」：没记账（NaN）、没有正文块
     （图片消息 / 纯工具轮 / 用户消息）一律当作「够」，不许顺手改别的。 */
  function nodePaintsShort(node, msg) {
    if (!node || !msg) return false;
    const md = node.querySelector('.md');
    if (!md) return false;
    const painted = Number(md.dataset.paintedLen);
    if (!Number.isFinite(painted)) return false;
    return painted < String(msg.content || '').length;
  }
  function takeOrBuild(msg) {
    const sig = JSON.stringify(msg);
    const hit = prevMsg.get(msg.id);
    if (hit && hit.sig === sig && !nextMsg.has(msg.id) && !nodePaintsShort(hit.node, msg)) {
      nextMsg.set(msg.id, hit); return hit.node;
    }
    /* 真高账销账只认「内容真变了」（2026-12 抽搐四修，真库回放 warm jumps=19 的根）：
       旧版只要走重建就销账 —— 但**缓存缺席 ≠ 内容变了**：节点缓存 LRU 只留 3 条，
       切回被淘汰的会话整棵重建，hit=undefined 把持久账逐条销光，cvApplyLedger 拿不到数，
       上百个 wrap 全回 420 估值 ⇒ 热切地形照样逐片变（账白记了）。
       现在只有 hit 在且 sig 不等（内容真改）才销；缓存缺席/重复节点/画短了重建都保留账。 */
    if (hit && hit.sig !== sig) {
      const s = activeSession();
      if (s) cvForgetHeight(s.id, msg.id);
    }
    const node = buildMessageNode(msg, sess.id);
    // 同一条消息本轮出现两次（畸形数据）时不覆盖缓存：留下第一次那个，第二次每轮现建，
    // 免得两处共用同一个节点（appendChild 会把第一处搬走，屏上少一条）
    if (!nextMsg.has(msg.id)) nextMsg.set(msg.id, { node, sig });
    return node;
  }

  const rounds = groupRounds(sess.messages);
  /* 视口分页（见 sessViewFrom 头注）：分组按全量算（纯数据，微秒级），**建 DOM 只建窗内**。
     日期分隔线按全量轮序编号再切片 —— 按窗内序编号的话，翻页会让同一条分隔线换 key 重建
     （批次 33 的教训：新建分隔条 = 一次插入 = 整片重布局）。 */
  /* 换屏沿按阅读位快照扩窗（2026-12 用户实锤「切回会话位置变了」）：快照 LRU 32 条、窗 LRU
     64 条、节点缓存 LRU 3 条 —— 三本账不同步，「快照活着而窗忘了」完全可能（窗被驱逐/进程
     重启后重置为最近一页）。锚轮在窗外时 restoreAnchor 找不到节点只能跳底，用户上次读老
     历史的落点就丢了。数据全量在内存，轮下标一查就知道 —— 扩窗到包含锚轮（expandRoundForSearch
     同款先例），再建 DOM、再恢复。只在换屏沿做：同会话重画不扩，免得旧快照把窗反复撑大。 */
  if (lastPaint.sid !== sess.id) {
    const snap0 = sessScrollSnaps.get(sess.id);
    if (snap0 && snap0.mid) {
      const idx = rounds.findIndex((r) => (r.user && r.user.id === snap0.mid) || (r.ai && r.ai.id === snap0.mid));
      if (idx >= 0 && idx < viewFromOf(sess.id, rounds.length)) rememberViewFrom(sess.id, idx);
    }
  }
  const viewFrom = viewFromOf(sess.id, rounds.length);
  rememberViewFrom(sess.id, viewFrom);
  const plan = [];
  if (viewFrom > 0) {
    // 「加载更早」钮：keyed 复用（同分隔线的留用纪律），文案变了只改 textContent 不重建节点
    const mk = 'earlier';
    const label = '加载更早的消息（还有 ' + viewFrom + ' 轮）';
    const hit = prevDiv.get(mk);
    let el;
    if (hit && hit.label === label) { el = hit.el; nextDiv.set(mk, hit); }
    else if (hit) { el = hit.el; el.textContent = label; nextDiv.set(mk, { el, label }); }
    else {
      el = document.createElement('button');
      el.type = 'button';
      el.className = 'load-earlier';
      el.textContent = label;
      el.addEventListener('click', () => loadEarlierRounds());
      nextDiv.set(mk, { el, label });
    }
    plan.push(el);
  }
  let lastDay = null, dayIdx = 0;
  rounds.forEach((r, ri) => {
    const day = dayLabel(r.user.createdAt || Date.now());
    const isNewDay = day !== lastDay;
    const dk = 'day#' + dayIdx;
    if (isNewDay) { dayIdx++; lastDay = day; }
    if (ri < viewFrom) return; // 窗外：只推进日期账，不建任何节点
    if (isNewDay) {
      const hit = prevDiv.get(dk);
      let el;
      if (hit && hit.label === day) { el = hit.el; nextDiv.set(dk, hit); }
      else {
        el = document.createElement('div');
        el.className = 'day-divider';
        el.textContent = day;
        nextDiv.set(dk, { el, label: day });
      }
      plan.push(el);
    }
    const key = r.user.id;
    const rk = 'r:' + key;
    // 折叠功能退役（2026-12）：所有轮恒展开。问题目录跳转不再需要「临时展开」那一档。
    {
      const hit = prevRound.get(rk);
      const rd = (hit && hit.kind === 'round') ? hit.el : document.createElement('div');
      if (!rd.className) rd.className = 'round';
      watchInsert(rd, 'round'); // 产房留痕：这一轮再长出第 3 个孩子时，栈会指名是谁插的
      syncRoundChildren(rd, takeOrBuild(r.user), r.ai ? takeOrBuild(r.ai) : null);
      nextRound.set(rk, { el: rd, kind: 'round' });
      plan.push(rd);
    }
  });
  // 顶层：孩子序列与 plan **逐个同一**就是一个节点都不碰（这个分支才是本批的收益所在：
  // 回答收尾、折叠态没变的重画都落在这里）。否则按顺序 insertBefore（已在树里的节点=移动），
  // 再把不在 plan 里的摘掉。
  let identical = cur.length === plan.length;
  if (identical) for (let i = 0; i < plan.length; i++) if (cur[i] !== plan[i]) { identical = false; break; }
  if (!identical) {
    const want = new Set(plan);
    let next = box.firstChild;
    for (const el of plan) {
      if (next === el) { next = el.nextSibling; continue; }
      box.insertBefore(el, next);
    }
    for (const el of cur) if (!want.has(el)) el.remove();
  }
  retainSessionCache(sess.id, nextMsg, nextRound, nextDiv);
  // cv 冷区预热：换了一屏内容（切会话/首次加载）游标归零重扫 + 估值账换会话对账
  // （旧会话的 --cv-est 不许套在新会话冷区上，见 resetCvEstOnSwitch 头注）；同会话重画
  // 节点多半复用，游标接着走（新节点若插在游标前，下次换屏重扫兜住；cvMeasured 按节点记，不重付）
  if (lastPaint.sid !== sess.id || lastPaint.kind !== 'full') {
    cvWarmCursors.delete(box);
    resetCvEstOnSwitch(box, sess.id);
    /* 冷切同步量高（抽搐四修）：落点之前把地形钉成真高 —— 首访整屏量一次，
       热切只按账补 inline。落在假地形上再让泵边量边追 = 白屏 + 横跳的根。 */
    cvColdMeasureNow(box, sess);
  }
  scheduleCvWarm(); // 首滚掉帧治理，见 calibrateCvEst 头注
  syncMsgSearch(); // 检索列表对账：换会话作废 + 高亮节点被换掉摘引用（O(1)，见 msg-search.js）
  if (keepScroll) { box.scrollTop = prevTop; noteProgScrollTop(box.scrollTop); }
  else {
    /* 落点纪律（2026-12 三修，用户拍板「输出时界面留在对话的开始，不用每次输出完再返回第一段」）：
       不带 keepScroll 的重画**默认原地不动**。跳底只保留「换了一屏内容」的时刻：
       切会话 / 启动加载 / 占位→真身（ensureLoaded 到位）—— 那些时刻「看最新」才是默认。
       发送后的落点不走这里：send() 用 renderMessages(true) 保位 + anchorToRound 最小滚动兜底（五修）。
       为什么不再按 follow 分流跳底：旧规矩「流已收尾 → 无条件跳底」正是两宗报障的共同根 ——
       · 用户上滚阅读时输出恰好收尾：这一跳绕过跟随权把人拽回底部（阅读位被抢）；
       · 收尾/对账/滞后重锤那一刻新节点 cv 只有 420px 占位高，scrollHeight 是**假底**，
         scrollTop 钉上去落在估值撑出的空白区 = 用户报的「思考完输出完，屏幕是白的」。
       原地不动对这两宗都免疫：不写 scrollTop 就不会钉到假底；内容在下方生长，阅读位一像素不动。
       lastPaint 记「上一帧画的是谁、什么形态」：同会话 full→full 才保位；空态/占位→真身仍落底。 */
    const jump = !cur.length || lastPaint.sid !== sess.id || lastPaint.kind !== 'full';
    lastPaint = { sid: sess.id, kind: 'full' };
    /* 切会话优先按阅读位快照恢复（白屏二修）：有锚 → 节点迭代钉靶，免疫 cv 假总高；
       无锚（首次打开/启动加载/占位→真身）才落底 —— 落底前最后一轮已被 CSS 豁免 cv
       （styles.css `.round:nth-last-child(1 of .round) .msg-wrap` visible），真底可信。 */
    const snap = jump ? sessScrollSnaps.get(sess.id) : null;
    if (snap && restoreAnchor(snap)) { /* 落点已由锚恢复接管（含跨帧复核） */ }
    else if (jump) { box.scrollTop = box.scrollHeight; noteProgScrollTop(box.scrollTop); }
    else { box.scrollTop = prevTop; noteProgScrollTop(box.scrollTop); }
  }
  /* 流式气泡必补绘（2026-12「白 1-2 秒自己好」实锤：logs/streams.log pid=9548 08:44:44.918
     `PAINT_LAG streaming dom=0 data=302 → repaint-ok`）：
     流式正文只进 st.buf / st.shown，msg.content 要收尾才写 ⇒ 本函数现搭出来的是一个**空气泡**；
     而 advanceStream 只在 hasPending（还有没吐完的字）时才调 updateStreamingNode —— shown 已是
     全长时帧循环**根本不补绘**，要等下一块数据到才被填上，于是屏上白 1~2 秒。
     切会话分支（switchSession 末尾那段补绘）早有这一手，但「整条重渲染」重锤、工具轮收尾、
     落点回写、自愈重建走的都是本函数 ⇒ 一律漏补。所以补绘必须长在这儿，而不是散在各调用点。 */
  const liveSt = state.streams.get(sess.id);
  if (liveSt && liveSt.messageId) {
    liveSt.liveText = null; // 缓存键必清：新节点 + 旧 liveText = 尾段被整段跳过
    liveSt.tailPaintAt = 0; // 节流窗清零：补绘必须当帧全量
    liveSt.dirty = true;    // 兜底：下一帧帧循环再走一遍（本帧没补上也不会一直空着）
    try { updateStreamingNode(liveSt); } catch (e) { noteRenderError('renderMessages.updateStreamingNode', e); }
  }
  /* 落点后必验一次绘制（白屏十二修，真机 logs/streams.log pid=16452）：
     scheduleBlankCheck 原先只挂在 switchSession 开场那一拍，可正文是**异步读库**回来的 ——
     真正落底发生在 ensureLoaded 回来之后（以及工具轮收尾 / 重锤重建 / 对账重画之后），
     那一拍没人验过 ⇒ 白屏只能等 500ms 一跳的兜底看门狗、再等 BLANK_MIN_MS 才出手（真机
     实测白 1.5~2s）。挂在本函数末尾 = 每一次「内容重画并落点」都会在 300ms 后被验一次，
     没画立刻走自愈快路。成本就是三次 elementFromPoint，且同一时刻只留一个定时器。 */
  scheduleBlankCheck();
}

// 按会话留存节点缓存 + LRU 淘汰（批次 33）。只留最近 SESS_CACHE_MAX 条：
// 每条会话是一整棵 DOM 子树，留多了就是内存换时间，得有个上限。
function retainSessionCache(sessId, msg, round, div) {
  sessNodeCaches.delete(sessId);          // 先删再插：Map 的插入序就是 LRU 序
  sessNodeCaches.set(sessId, { msg, round, div });
  while (sessNodeCaches.size > SESS_CACHE_MAX) {
    const oldest = sessNodeCaches.keys().next().value;
    if (oldest === sessId) break;         // 当前会话永不淘汰（它的节点正在屏上）
    sessNodeCaches.delete(oldest);
  }
}

/* ---------------- 滚动控制（2026-11-21 拆 app.js 第十二刀） ----------
   实现（cancelScrollAnim / smoothScrollTo / smoothScrollToNode / isPinned / followBottom /
   maybeScroll + 状态 scrollAnimId）整体搬进 scroll-map.js（UMD，同 ToolConfirm 先例，
   index.html 里在 app.js 之前加载）—— 「流式跟随与离散跳转彻底分开（每帧重启缓动 =
   钉死事故）」「整像素 + 24px 吸附」「跟随权 st.follow」的论证随实现住在那个文件的
   头注释里，这里只留指针。（原同模块的小地图一族 2026-12 应用户「旁边这栏删了吧」整族
   删除，导航由问题目录 msg-search.js 接管。）
   2026-12 阅读优先（用户实锤「输出时界面自然跟着向下，但我阅读时还是要向上滑到开头」）：
   force 跳转尊重阅读意图（follow===false 不拽）+ 程序性落点登记 noteProgScrollTop ——
   论证在 scroll-map.js maybeScroll / app.js renderMessages 落点分支。
   ⚠ ScrollMap.noteProgScroll **不挂全局别名**：app.js 侧登记函数若与它同名会被别名覆盖
   （经典脚本顶层函数 = 全局绑定），configure 回调自己调自己 = 无限递归。两侧名字必须不同。
   别名形状照陷阱 93/94/95 三件套：函数挂 globalThis（renderMessages/tick/bind 等调用点
   不动）；$ / state.streaming（getter）经 configure 喂；document /
   requestAnimationFrame / cancelAnimationFrame / performance 喂引用（陷阱 95）；
   bind() 的 scroll 监听经 isAnimating() 读动画态（不直接摸 scrollAnimId）。 */
Object.assign(globalThis, {
  captureAnchor: ScrollMap.captureAnchor,
  restoreAnchor: ScrollMap.restoreAnchor,
  cancelScrollAnim: ScrollMap.cancelScrollAnim,
  smoothScrollTo: ScrollMap.smoothScrollTo,
  smoothScrollToNode: ScrollMap.smoothScrollToNode,
  isPinned: ScrollMap.isPinned,
  followBottom: ScrollMap.followBottom,
  maybeScroll: ScrollMap.maybeScroll,
  resumeFollow: ScrollMap.resumeFollow,
  maintainAnchor: ScrollMap.maintainAnchor,
  maintainReadAnchor: ScrollMap.maintainReadAnchor,
  invalidateReadAnchor: ScrollMap.invalidateReadAnchor, // 空态/换屏对账用（renderMessages 空态早退分支）
  reserveAnchorRoom: ScrollMap.reserveAnchorRoom,
  maintainSpacer: ScrollMap.maintainSpacer,
  reclaimSpacer: ScrollMap.reclaimSpacer,
  ensureQuestionVisible: ScrollMap.ensureQuestionVisible,
  maintainStickyQuestion: ScrollMap.maintainStickyQuestion,
  removeSticky: ScrollMap.removeSticky,
});
ScrollMap.configure({
  document: typeof document !== 'undefined' ? document : null, // 陷阱 95
  raf: typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame : null,
  caf: typeof cancelAnimationFrame !== 'undefined' ? cancelAnimationFrame : null,
  perf: typeof performance !== 'undefined' ? performance : null,
  $: (sel) => $(sel),
  streaming: () => state.streaming, // getter：当前视图那条流（顶部兼容层）
  // 程序性落点 → 模块级 progScrollTop（scroll 监听据此不把程序滚动误判成用户上滚）。
  // 回调必须点名 noteProgScrollTop（app.js 侧），不能与 ScrollMap.noteProgScroll 同名（见上）。
  onProgScroll: (top) => noteProgScrollTop(top),
});

/* ---------- 问题目录（2026-12，「单个对话很长」→「我不要对话框，我自己都忘记当时问的是什么了」） ----------
   实现整体在 src/renderer/msg-search.js（UMD，同 ScrollMap 先例，index.html 里在 app.js
   之前加载）：findHits / snippetOf / hitsOfMessage（纯判定，取词复用 shared/session-search；
   空查询 = 每轮一条的问题目录，有词 = 四类过滤命中）+ openMsgSearch / closeMsgSearch /
   runSearch / jumpToHit / stepHit / syncMsgSearch / bindMsgSearch（视图一族）。
   取词/判定单一真源、纯视图态不进 store、临时展开不写偏好、
   高亮只挂 wrap 的 class 不碰 .md（paintLagSweep 盯着气泡内容）四条取舍在模块头注释。
   别名形状照陷阱 93/94/95 三件套：函数挂 globalThis；跨族函数走箭头别名层；
   document / setTimeout / clearTimeout 喂引用；window.SessionSearch 经 search() getter 喂。
   模块本体单测 test/test-msg-search.js。 */
Object.assign(globalThis, {
  findHits: MsgSearch.findHits,
  openMsgSearch: MsgSearch.openMsgSearch,
  closeMsgSearch: MsgSearch.closeMsgSearch,
  runMsgSearch: MsgSearch.runSearch,
  syncMsgSearch: MsgSearch.syncMsgSearch,
  bindMsgSearch: MsgSearch.bindMsgSearch,
});
// 目录/过滤命中轮的跳转：折叠退役后注入点改由**视口分页**接管（2026-12）——
// expandRoundForSearch 实现在 sessViewFrom 一族里（命中轮在窗外时扩窗），接线形状不变。
MsgSearch.configure({
  document: typeof document !== 'undefined' ? document : null, // 陷阱 95
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
  $: (sel) => $(sel),
  activeSession: () => activeSession(),
  search: () => (typeof window !== 'undefined' ? window.SessionSearch : null), // getter：热加载途中可能换
  groupRounds: (msgs) => groupRounds(msgs),
  roundPreview: (m) => roundPreview(m),
  timeLabel: (ms) => timeLabel(ms),
  smoothScrollToNode: (node) => smoothScrollToNode(node),
  renderMessages: (keep) => renderMessages(keep),
});
MsgSearch.setExpandRound(expandRoundForSearch);

/* CPA 备考做题视图已整体退役（2026-12 用户拍板「先去掉，有时间再做」）：
   cpa-view.js / cpa-core.js / cpa-bank.js、rail 入口、cpa:* 通道同批清走；
   工作目录 cpa/ 的题库与作答 JSONL 原样保留。 */

/* ---------- 思考期 live 块：挂载/卸载由「阶段机事件」驱动，不由 rAF 帧驱动 ----------
   旧实现只在 updateStreamingNode（rAF 帧内）里创建 .thinking-block.live。渲染层被长任务/抢资源
   饿死时，mock 那 8 个 reasoning 事件会整批落在同一个任务里：phase 从 ind→think→answer 全程
   没有任何一帧停在 think → 块从未插入（e2e 等 .thinking-block.live 20s 超时，而收尾后
   thinking-details 明明有内容，证明思考确实来过；「实时思考」在慢机器上等于不存在）。
   所以「进入 think」「离开 think」这两个时刻必须在事件处理里落下 DOM，帧只负责往里填字。 */
function mountThinkLive(st) {
  const wrap = document.querySelector(`[data-mid="${st.messageId}"]`);
  if (!wrap) return null; // 消息节点尚未渲染：下一帧 updateStreamingNode 仍保留创建分支，会补上
  let think = wrap.querySelector('.thinking-block.live');
  if (!think) {
    think = document.createElement('div');
    think.className = 'thinking-block live';
    wrap.querySelector('.msg-bubble').prepend(think);
  }
  return think;
}

function unmountThinkLive(st) {
  const wrap = document.querySelector(`[data-mid="${st.messageId}"]`);
  const think = wrap && wrap.querySelector('.thinking-block.live');
  if (think) think.remove();
}

function updateStreamingNode(stArg) {
  const st = stArg || state.streaming;
  if (!st) return;
  const wrap = document.querySelector(`[data-mid="${st.messageId}"]`);
  if (!wrap) return;

  // 离开等待期：移除跳动指示器（创建与走秒由 tick 的 paintThinkingInd 负责）
  // gen 那一档同理不许摘（它自己的指示由 paintGenInd 管，见该函数头注）
  const ind = wrap.querySelector('.thinking-ind');
  if (st.phase !== 'ind' && st.phase !== 'gen' && ind) ind.remove();

  // 思考内容：实时只展示最新 4 行（其余隐去）—— **两头封口**（liveThinkTail 限字数 + CSS max-height
  // 钉死块高），理由与实测数字见 liveThinkTail 的注释；
  // 离开思考期（进正文 / 进工具确认）就收进折叠块
  let think = wrap.querySelector('.thinking-block');
  if (st.phase === 'think' && st.thinkShown) {
    if (!think) {
      think = document.createElement('div');
      think.className = 'thinking-block live';
      wrap.querySelector('.msg-bubble').prepend(think);
    }
    think.textContent = liveThinkTail(st.thinkShown);
  } else if (think && think.classList.contains('live')) {
    think.remove();
  }
  // 流式中超 800 字切换文稿卡 + 置顶摘要
  const bubble = wrap.querySelector('.msg-bubble');
  if (st.shown.length > 800) {
    if (!bubble.classList.contains('doc-card')) {
      bubble.classList.add('doc-card');
      const det = document.createElement('details');
      det.className = 'doc-summary';
      det.innerHTML = `<summary>${ICON_LINES}摘要</summary><div class="doc-summary-body"></div>`;
      bubble.prepend(det);
    }
    // 摘要重建是 O(全文)：**每帧都做会把主线程喂满**（214 条消息 / ~1.7 万节点的会话上，一帧几十毫秒起
    // ⇒ 界面「卡住」，而数据其实一直到位 —— 用户「重启后输出是完整的」正是这条的证据：冻的是渲染，
    // 不是主进程、不是服务商）。节流成「长够 400 字或过了 300ms 才重建」；正文文本本身仍逐帧更新。
    const nowTs = performance.now();
    if (summaryDue(st.shown.length, st.summaryLen, st.summaryAt, nowTs, 400, 300)) {
      st.summaryLen = st.shown.length;
      st.summaryAt = nowTs;
      bubble.querySelector('.doc-summary-body').textContent = makeSummary(st.shown);
    }
  } else {
    bubble.classList.remove('doc-card');
    const det = bubble.querySelector('.doc-summary');
    if (det) det.remove();
  }
  // 折叠思考的判据是「不在思考期」而不是「已进回答」：工具确认相位（'tool'）也得折 ——
  // 只摘掉 live 块而不折，那一整段思考就从屏上整段消失（'ind' 相位 thinkBuf 必为空串，短路在 && 之后）
  if (st.phase !== 'think' && st.thinkBuf) {
    let det = wrap.querySelector('details.thinking-details');
    if (!det) {
      wrap.querySelector('.msg-bubble').prepend(makeThinkingDetails(st.thinkBuf));
      st.thinkFoldLen = st.thinkBuf.length; // 折叠块记账：同内容不重写（见下）
    } else {
      /* 只在内容真变了才重写（2026-12「干活时输出顿顿的」）：多轮工具会话 thinkBuf 累积到
         几万字后不再变，旧实现**每帧**把整个 textContent 重写一遍 —— 白烧主线程 + 展开态
         每帧重排。缓存键 = 长度 + 挂在节点上的内容引用：长度防「每帧全量串比对」，引用防
         「切会话/自愈重建的新节点内容不同但长度恰好相同」被缓存误跳过（新 det 无标记必补写）。 */
      const body = det.querySelector('.thinking-body');
      if (st.thinkFoldLen !== st.thinkBuf.length || body.__thinkSrc !== st.thinkBuf) {
        body.textContent = st.thinkBuf;
        body.__thinkSrc = st.thinkBuf;
        det.querySelector('.think-count').textContent = ` · ${st.thinkBuf.length} 字`;
        st.thinkFoldLen = st.thinkBuf.length;
      }
    }
  }

  const node = wrap.querySelector('.md');
  if (node) renderStreamingMarkdown(node, st);
}

// 按空行切块（代码围栏内不切）；已完成块的文字此后不再变化
function splitBlocks(text) {
  const lines = text.split('\n');
  const blocks = [];
  let cur = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && line.trim() === '') {
      if (cur.length) {
        blocks.push(cur.join('\n'));
        cur = [];
      }
    } else cur.push(line);
  }
  if (cur.length) blocks.push(cur.join('\n'));
  if (!blocks.length) blocks.push('');
  return blocks;
}

/* 尾段全量重画的节流窗（2026-12 sj2-probe）：非纯散文尾段每帧 marked+DOMPurify 全量重建，
   是流式期间滚动掉帧的主负载之一（150 帧掉 8 帧）。90ms ≈ 5~6 帧一档：结构尾段（标题/围栏/
   表格）的视觉更新本来就以「块」为粒度，90ms 内的中间态人眼分辨不出；纯散文快路不经此窗。
   上限纪律：必须远小于 paintLagSweep 的 PAINT_LAG_MIN_MS(1000)，欠账才轮不到自愈层出手。 */
const TAIL_REBUILD_MS = 90;

/* 尾段「追加式快路」的准入判定（纯函数，test-stream-append 直测）。
   为什么要有这条快路（2026-12「Word 的就是看着丝滑」）：旧实现尾段每变一次就
   marked.parse + DOMPurify + innerHTML 整段重建 —— 断行点每帧重算，长段落每帧全量重排，
   屏上文字「微微抖」；Word 打字是往已有 text run 里**插入**，已排好的行永远不动。
   快路就是那个「插入」：新文本是旧文本的纯延长、且整段是**单行纯散文**时，
   只往末位文本节点追加增量（nodeValue +=），不 parse、不 sanitize、不重建节点。
   准入必须保守（宁可回落全量，不许画错）：
   · 旧/新任一含 markdown 结构记号（围栏/表格/标题/列表/引用/强调/链接/反引号/HTML 尖括号/换行）
     → 不走快路。marked 对单行散文的输出恒为 <p>原文</p>（无行内记号时），追加文本节点与
     全量重渲染逐字等价；有记号就可能出现「半个 ** / 未闭合围栏」这类中间态，必须交给全量路径。
   · 空串不走（首帧要建 <p> 骨架）；非纯延长不走（看门狗补绘/切会话后 liveText 置 null 也落这里）。 */
function canFastAppend(prev, next) {
  if (typeof prev !== 'string' || typeof next !== 'string') return false;
  if (!prev.length || next.length <= prev.length || !next.startsWith(prev)) return false;
  // 结构记号黑名单：任何一个出现都回落全量。反引号/星号/下划线连「单个」都拦 ——
  // 半个强调记号的中间态正是全量路径存在的意义。
  if (/[\\`*_#|<>~\[\]\n\r]/.test(next)) return false;
  if (/^\s*[-+]/.test(next) || /^\s*\d+\./.test(next)) return false;
  // marked 会把「行尾 ≥2 空格」画成 <br>、「4 空格起头」画成代码块 —— 追加文本节点表达不了，回落
  if (/[ \t]{2,}$/.test(next) || /^\s{4,}/.test(next)) return false;
  return true;
}

/* 纯散文骨架：一个 <p> 一个文本节点 —— 与 renderMarkdown 对「无记号单行散文」的输出逐字一致
   （marked 输出 <p>原文</p>，sanitize/decorate/refine 对纯文本都不动手）。
   全量路径画完后若文本是纯散文，就用这个骨架**替换**刚画的 DOM：下一帧起快路才进得去
   （首帧全量建骨架、第二帧起纯追加，正是 Word「插入」的形状）。 */
function isPlainProse(text) {
  return typeof text === 'string' && !!text.length && canFastAppend(text, text + 'x');
}

/* 「行内加粗列表项」快路的准入判定（2026-12「列表处顿一下」，纯函数，test-stream-append g9 直测）。
   病根：`- **第一站**：……` 这类列表项含 ** 与换行，canFastAppend 一票否决 ⇒ 整个列表尾块
   每 90ms marked+DOMPurify 全量重建（90ms ≈ 5~6 帧才长一次字，节拍器匀速吐的字在屏上变成
   一顿一顿；纯散文段落走快路逐帧追加，所以「大部分丝滑、到列表就顿」）。
   Word 的「插入」语义在这里同样成立：新文本是旧文本的纯延长、且旧文本的**最后一行**是
   「- **加粗**：正文」形状（正文无记号）时，只往那个 li 的末位文本节点追加增量 ——
   已画好的 li / strong 一个不动。准入必须保守（宁可回落全量，不许画错）：
   · 只认 `- ` 起头的无序列表项（* / + 起头与黑名单记号纠缠，有序列表的编号会随内容变，都不走）；
   · 末行必须**完整匹配** `- **加粗**：正文`（加粗已闭合；正文里再有任何结构记号 → 回落）；
   · 增量里出现任何结构记号 → 回落（半个 ** 的中间态必须交给全量路径，下一帧全量重建
     列表后，新 li 又成为可追加的末行，快路自动续上）；换行只放行「单个 \n 收尾」这一种
     （marked 对尾随单换行的列表输出不变，见函数内注释），其余一律回落；
   · prev 整体允许含换行与列表记号（前面的 li 已画好，不再触碰），但围栏/表格/标题/引用
     这类**块级**记号一律拒 —— 它们的中间态会改变整块的解析结果。 */
function canFastAppendList(prev, next) {
  if (typeof prev !== 'string' || typeof next !== 'string') return false;
  if (!prev.length || next.length <= prev.length || !next.startsWith(prev)) return false;
  // 块级记号：整块任何位置出现都回落（会改变 marked 对整个尾块的解析）
  if (/[`|<>~#]/.test(next)) return false;
  // prev 以单个 \n 收尾 = 上一帧「换行帧」的合法形状（见下方 nlOnly）：剥掉再逐行验，
  // 否则 split 出的空尾行过不了列表项形状、下一帧 `- ` 前的空档全落节流窗（又是一顿）
  const lines = prev.replace(/\n$/, '').split('\n');
  // 前面的行必须全是**同形状**的列表项（- **加粗**：正文）—— marked 才会把整块画成一个 UL、
  // 末行恰好是末位 li；混进散文/引用/有序项都可能改变整块解析，一律回落。
  // 「行尾 ≥2 空格 → <br>」逐行拦：追加文本节点表达不了，且 DOM 基线会对不上
  for (const ln of lines) {
    const mm = /^- \*\*[^*\n]+\*\*[:：]/.exec(ln);
    if (!mm) return false;
    if (/[\\`*_~\[\]]/.test(ln.slice(mm[0].length))) return false;
    if (/[ \t]{2,}$/.test(ln)) return false;
  }
  const last = lines[lines.length - 1];
  // 末行正文必须已有字：冒号后还没有字时末位文本节点可能不存在，交给全量建骨架
  // （末行形状与正文无记号已在上面的逐行校验里钉过）
  const m = /^- \*\*[^*\n]+\*\*[:：]/.exec(last);
  const body = last.slice(m[0].length);
  if (!body.length) return false;
  const delta = next.slice(prev.length);
  /* 增量恰为**单个换行**且 prev 尚未以换行收尾 → 准入（必须在黑名单**之前**判，
     黑名单含 \n，放后面永远轮不到 —— g9pure.nlOnlyDelta 实锤）：marked 对「列表块
     尾随一个 \n」的输出与不带时逐字一致（li 不增不减），DOM 侧照追加、基线把 \n 一起
     带上，下一帧 `- ` 一到就是「新 li 中间态」回落全量画新项 —— 真实流式的逐字形状。
     两个换行（空行 = 块边界）不满足 delta === '\n'，落黑名单拒。 */
  if (delta === '\n' && !/\n$/.test(prev)) return true;
  // 增量：任何行内记号/换行都回落（半个 ** / 新 li / 新块必须全量画）
  if (/[\\`*_#|<>~\[\]\n\r]/.test(delta)) return false;
  // 列表项续行陷阱：增量以 ≥2 空格结尾（<br>）或 prev 以 4 空格起头（代码块）不走
  if (/[ \t]{2,}$/.test(next) || /^\s{4,}/.test(prev)) return false;
  return true;
}

/* 列表快路的 DOM 侧（与 canFastAppendList 的文本准入配对）：liveEl 里必须是
   「恰好一个 UL、末位 li 的末孩子是文本节点、且该文本节点的值 === prev 末行「：正文」」
   的骨架（上一次全量渲染留下的）。光标对 UL 走 placeCursor 的容器块回落（挂 .md 直下，
   不进 li），这里的跳过光标只是防御性兜底。对得上 → 只改那个文本节点的 nodeValue
   （li/strong 一个不动），回 true；任何形状不符回 false，调用方回落全量。 */
function appendToBoldListTail(liveEl, prev, next) {
  if (!liveEl) return false;
  /* marked 的输出带块间换行 ⇒ liveEl 里有匿名文本节点（"\n"），childElementCount 才是
     元素计数；光标可能挂在 .md-block 直下（placeCursor 对 UL 回落块外），也要跳过。 */
  let ul = null;
  for (const c of liveEl.children) {
    if (c.classList && c.classList.contains('stream-cursor')) continue;
    if (ul) return false; // 第二个元素孩子：不是单 UL 骨架
    ul = c;
  }
  if (!ul || ul.tagName !== 'UL' || !ul.lastElementChild || ul.lastElementChild.tagName !== 'LI') return false;
  const li = ul.lastElementChild;
  /* marked 默认非 loose 列表：单个 li 的内容是**内联直挂**（li.firstChild 就是 strong，
     没有 <p> 包层）；loose 列表才有 li > p。两种形状都认，取「行内容器」的末位文本节点。 */
  let host = li;
  if (li.childElementCount === 1 && li.firstElementChild && li.firstElementChild.tagName === 'P') host = li.firstElementChild;
  let tn = host.lastChild;
  if (tn && tn.nodeType === 1 && tn.classList && tn.classList.contains('stream-cursor')) tn = tn.previousSibling;
  if (!tn || tn.nodeType !== 3) return false;
  /* prev 可能以单个 \n 收尾（准入放行的「换行帧」）：剥掉它取末行 —— marked 对尾随
     单换行的列表输出不变，DOM 基线仍是那一行的「：正文」，增量（含那个 \n）照追加。 */
  const lines = prev.replace(/\n$/, '').split('\n');
  const last = lines[lines.length - 1];
  const m = /^- \*\*[^*\n]+\*\*[:：]/.exec(last);
  if (!m) return false;
  // 正则匹配**含冒号**，但 marked 把冒号画在 </strong> 后的文本节点里（「：正文」）——
  // 基线退一格把冒号留下，否则 tn.nodeValue !== body 恒真、快路一帧都进不去（g9 实锤）
  const body = last.slice(m[0].length - 1);
  if (tn.nodeValue !== body) return false; // DOM 与文本基线对不上：不猜，回落全量
  tn.nodeValue = body + next.slice(prev.length);
  return true;
}

/* 「结构尾段纯延长」快路（2026-12「干活时输出顿顿的」）：带记号的尾段（行内代码/加粗/列表/
   标题 —— 干活输出的常态）进不了上面两条快路，同块长字全落 90ms 节流窗 ⇒ 屏上每 90ms 才
   蹦一次字（≈11Hz），纯聊天（无记号散文走 canFastAppend 逐帧追加）顺、一干活就顿。
   这条快路把 Word「插入」语义推广到任意结构：**已画好的 DOM 一个节点不动**，只往「末位
   行内容器」的末位文本节点追加增量。正确性不靠形状枚举，靠**逐帧等价校验**：
     追加前记下末位容器的 innerHTML 基线；追加后拿 marked+DOMPurify 全量解析一遍 next，
     取同一位置的容器比对 —— 逐字节相等才保留追加，不等（解析结果变了：半个 ** 闭合、
     懒延续转正、表格成形…）立即回滚基线、回落全量重画。画错一帧都不可能。
   准入（文本侧，全部保守拒入走老路）：
   · 纯延长且同块；prev 剥掉尾随单换行后非空（换行帧的合法形状，同列表快路）；
   · prev 无奇数个 ``` / ~~~ 围栏记号 —— 未闭合围栏里 marked 的解析随内容整体变，交给全量；
   · prev 无表格候选行（行首/行尾 |，TableRepair 会改写这类文本，等价校验兜不住它的改写）；
   · prev 末行无奇数个 ` —— 半个行内代码的中间态交给全量；
   · delta 只许「无记号纯文本」或「单个换行」（新 li / 新块 / 半个记号一律回落全量）；
   · 行尾 ≥2 空格（<br>）/ 4 空格起头（代码块）照旧拒。
   DOM 侧（appendToStructTail）：末位块级元素须是 P/LI/H1–H6（refine/decorate 不动它们的
   内联结构；PRE/UL/TABLE 等容器回落全量），末位孩子是文本节点（光标跳过）——
   「行内代码后接散文」「- 普通项」「- **加粗**：正文」都命中这个形状。 */
function canFastAppendStruct(prev, next) {
  if (typeof prev !== 'string' || typeof next !== 'string') return false;
  if (!prev.length || next.length <= prev.length || !next.startsWith(prev)) return false;
  const core = prev.replace(/\n$/, '');
  if (!core.length) return false;
  const fences = core.match(/^\s*(```|~~~)/gm);
  if (fences && fences.length % 2 === 1) return false; // 未闭合围栏：解析随内容整体变
  if (core.split('\n').some((ln) => /^\s*\|/.test(ln) || /\|\s*$/.test(ln))) return false; // 表格候选：TableRepair 的地盘
  const lastLine = core.split('\n').pop();
  const ticks = lastLine.match(/`/g);
  if (ticks && ticks.length % 2 === 1) return false; // 半个行内代码
  const delta = next.slice(prev.length);
  if (delta !== '\n' && /[\\`*_#|<>~\[\]\n\r]/.test(delta)) return false;
  if (/[ \t]{2,}$/.test(next) || /^\s{4,}/.test(core)) return false;
  return true;
}

/* 结构快路的 DOM 侧 + 等价校验（与 canFastAppendStruct 的文本准入配对）。
   回 true = 已追加且校验通过；回 false = 没碰或已回滚，调用方回落全量。
   校验用的 parse+sanitize 与全量路径同一套（marked 配置同源），只是不做 innerHTML 重建
   —— 成本从「重建+重排」降到「解析+字符串比对」，DOM 零 churn（光标动画不重启、已排好的行不动）。 */
function appendToStructTail(liveEl, prev, next) {
  if (!liveEl) return false;
  // 末位块级元素（跳过光标）：只认 refine/decorate 不改内联结构的行内容器
  let host = null;
  for (const c of liveEl.children) {
    if (c.classList && c.classList.contains('stream-cursor')) continue;
    host = c; // 取最后一个
  }
  if (!host || !/^(P|LI|H1|H2|H3|H4|H5|H6)$/.test(host.tagName)) return false;
  let tn = host.lastChild;
  if (tn && tn.nodeType === 1 && tn.classList && tn.classList.contains('stream-cursor')) tn = tn.previousSibling;
  if (!tn || tn.nodeType !== 3) return false;
  const baseVal = tn.nodeValue;
  tn.nodeValue = baseVal + next.slice(prev.length);
  // 等价校验：全量解析 next，取同一位置容器的 innerHTML 与追加后的比 —— 不等立即回滚。
  // 比对两侧都摘掉光标（光标可能已入行挂在 host 里，全量解析那份天然没有它）；
  // refine 改过内联结构的容器（如数字标题的 h-num）在这里天然不等 → 回滚走全量，保守正确。
  const fx = typeof TableRepair === 'undefined' ? { text: next } : TableRepair.repair(next);
  const tmp = document.createElement('div');
  tmp.innerHTML = DOMPurify.sanitize(marked.parse(fx.text));
  let ref = null;
  for (const c of tmp.children) ref = c;
  const cl = host.cloneNode(true);
  const cc = cl.querySelector('.stream-cursor');
  if (cc) cc.remove();
  if (!ref || ref.tagName !== host.tagName || ref.innerHTML !== cl.innerHTML) {
    tn.nodeValue = baseVal; // 回滚：这一帧交给全量路径画对
    return false;
  }
  return true;
}

/* 光标入行（2026-12 P0-3）：把常驻光标塞进末块的**行尾** —— 沿「最后一个元素孩子」下钻
   （p / strong / li / h1…），钻到没有元素孩子为止，append 在那个容器末尾（末位文本节点之后）。
   Word 的光标贴着最后一个字随字走；挂块外则被块级排版挤到下一行（用户实锤「不像 Word」）。
   下钻路上撞见 UL/OL/TABLE/… 这类「span 进去不合法或会另起行」的容器 → 回落挂 .md 直下（块外），
   宁可单独一行也不画坏 HTML。
   ⚠ 位置已对就**绝不动 DOM**：appendChild 一个已在正确位置的节点也会触发「移动」，
   CSS 动画随之重启 —— 每帧重挂 = 又造一根僵竖条（P0-1 的病根换个姿势复发）。 */
function placeCursor(node, liveEl, cur) {
  let host = liveEl;
  let guard = 0;
  while (host && guard++ < 64) {
    let last = null;
    for (const c of host.children) if (c !== cur) last = c;
    if (!last) break; // 没有元素孩子了：host 就是行尾容器（p 里只剩文本节点）
    if (/^(UL|OL|TABLE|THEAD|TBODY|TR|TD|TH|HR|BR|IMG|PRE)$/.test(last.tagName)) { host = null; break; }
    host = last;
  }
  if (!host) host = node; // 容器块回落：挂 .md 直下、所有块之后
  if (cur.parentNode === host && host.lastChild === cur) return; // 已在行尾：零 DOM 操作
  host.appendChild(cur);
}

// 增量渲染：已完成块只渲染一次不再触碰；每帧只重渲染最后一段
// → 每帧成本与尾段成正比、与全文长度无关，长回答也稳 60fps
// 2026-12 追加式快路：尾段是纯散文延长时只 append 文本（见 canFastAppend），
// 每帧成本进一步降到 O(增量)；光标由 placeCursor 挂在末块行尾（贴末字、同 line），
// 常驻节点不随 innerHTML 重建（P0-1 治僵竖条、P0-3 治「光标吊在段落下一行」）。
function renderStreamingMarkdown(node, st) {
  /* 找光标必须在**一切 innerHTML 重建之前**并持有引用（2026-12 P0-3 补刀，g2 实锤）：
     光标住在尾块 <p> 里；跨段落那一帧旧尾块变 done 块，renderMarkdown 重建它的 innerHTML
     ⇒ 光标作为子孙被一起销毁（MutationObserver 的 removedNodes 是那个 <p> 不是 span，极误导）。
     事后再找只能找到 null ⇒ 每跨段新建节点 ⇒ 身份断言红 + 每段闪烁重置一次。
     先持引用：节点哪怕离树，帧末 appendChild 即**同节点复活**。树只十几个节点，遍历可忽略。 */
  let cur = null;
  {
    const stack = [node];
    while (stack.length && !cur) {
      const el = stack.pop();
      for (const c of el.children) {
        if (c.classList.contains('stream-cursor')) { cur = c; break; }
        stack.push(c);
      }
    }
  }
  const blocks = splitBlocks(st.shown);
  /* 块孩子按位置取、跳过光标（光标可能挂在 .md 直下，也可能在末块**里面**——
     后者不是 node 的孩子，天然不占位）。不许用 filter 重建数组再按下标取：
     块数变少那一帧 filter 结果与真实孩子错位，会拿错节点。 */
  const blockKids = () => Array.prototype.filter.call(node.children, (c) => !c.classList.contains('stream-cursor'));
  while (blockKids().length > blocks.length) {
    const kids = blockKids();
    node.removeChild(kids[kids.length - 1]);
  }
  while (blockKids().length < blocks.length) {
    const d = document.createElement('div');
    d.className = 'md-block';
    const cur0 = node.querySelector(':scope > .stream-cursor');
    if (cur0) node.insertBefore(d, cur0); else node.appendChild(d); // 光标挂块外时新块插它之前
  }
  const kids = blockKids();
  for (let i = 0; i < blocks.length - 1; i++) {
    const el = kids[i];
    if (!el.dataset.done) {
      renderMarkdown(el, blocks[i], false);
      el.dataset.done = '1';
    }
  }
  const liveEl = kids[blocks.length - 1];
  const liveText = blocks[blocks.length - 1];
  if (st.liveText !== liveText) {
    const prev = st.liveText;
    /* 尾段重画降频（2026-12 sj2-probe 实锤：带标题/围栏的尾段进不了纯散文快路，每帧
       marked+DOMPurify 全量重建，流式期间上滚阅读 150 帧掉 8 帧）：非快路的重画至多
       每 TAIL_REBUILD_MS 一次，跳过的帧只欠账不画。四条纪律：
       ① 纯散文快路不受节流（Word 手感逐帧保留，g3/g7 断言钉着）；
       ② **块边界帧必画**（blocks.length 变了）：新块当帧建骨架、旧尾块当帧转 done ——
          节流只作用于「同一尾块内长字」，块结构与全量路径逐帧一致；节流窗内跨过块边界时
          prev 是旧尾块文本，新尾块首帧 prev 不匹配 → 必走全量建骨架，正确性不依赖前缀；
       ③ 节流只在「纯延长」时生效：文本被改写（看门狗补绘/重试回退）必须当帧重画，
          不许拿旧画面欠账；
       ④ 欠账兜底：paintedLen 只在真画后写，paintLagSweep 的 1s 门槛远大于节流窗；
          收尾走 finalize 整条重画，最后一笔不会丢。
       ⚠ 本块只决定「画不画」，**不写 st.liveText** —— 缓存键在下面真画的分支里记，
       必须只记「画上去的」，否则下一帧 prev=没画过的文本，快路 tn.nodeValue === prev
       恒假、全量路径拿错基线。 */
    const nowTs = performance.now();
    const isExtend = typeof prev === 'string' && liveText.startsWith(prev);
    /* 列表块内的「新 li 中间态」必画（2026-12「列表处顿一下」第二刀）：prev 剥掉尾随
       单换行后是**纯加粗列表块**（每行都是 `- **…**：正文` 形状，与 canFastAppendList
       同一把尺）、增量以换行起头且换行后已出现 `- ` 列表头 → 这是**列表项边界**，
       与块边界同级（纪律②），不吃 90ms 节流 —— 否则真实 rAF 下整条新 li 的十几个
       中间态帧全被吞掉，屏上「停一下再蹦出一整行」（g9 实锤：隐藏窗里帧间隔 >90ms
       掩盖了它，真 60fps 才现形）。
       ⚠ 三个实锤过的坑：① 判据是 `- `（带空格）不是裸 `-`：marked 对「\n-」仍画成旧 li
       的懒延续（DOM 不变，欠账无害），列表头带空格成形那一帧才真的长出新 li；
       ② 必须验 prev **整块**而不是只看末行：「散文\n- 项」这类混排块 marked 的解析
       随内容变，末行像列表不代表整块是列表，只看末行会放错豁免；
       ③ 豁免必须覆盖新 li 的**全部**中间态帧（「\n- 」空 li → 半个 ** → 闭合 → 正文），
       不能只豁免「列表头刚成形」那一帧：头帧全量画出空 li 后，后续帧 prev 已含新 li
       中间态，若只看 prev 形状就进不了豁免 ⇒ 空 li 挂 90ms 才长字（g9e 实锤）。
       所以 prev 允许「整块加粗列表 + 末行是**未闭合的加粗列表头中间态**」。
       只放行「同块内新 li」：增量含空行（\n\n）= 块边界，走原有块数判据，不在此列。 */
    /* 剥「\n + 未成形的列表头残尾」再验整块：i=1 帧全量画过「…\n-」后，prev 末行是
       裸「-」（无空格），只剥 \n 会让 prevAllBoldList 恒假、后续帧全落节流（g9 实锤）。 */
    const prevCore = typeof prev === 'string' ? prev.replace(/\n-?\*{0,2}$/, '') : '';
    const prevLines = prevCore ? prevCore.split('\n') : [];
    const prevAllBoldList = prevLines.length > 0 && prevLines.every((ln) => {
      const mm = /^- \*\*[^*\n]+\*\*[:：]/.exec(ln);
      return !!mm && ln.length > mm[0].length && !/[\\`*_~\[\]|<>~#]/.test(ln.slice(mm[0].length));
    });
    /* 新 li 的「头几帧」：prev 还是纯加粗列表，增量把新行从「-」逐字长到列表头成形
       （「\n-」「\n- 」「\n- *」…）——这些帧 marked 要么画懒延续要么画空 li，DOM 变化
       小，豁免节流让它逐帧画；头成形（「- 」）那一帧全量画出空 li 后，prev 已含新 li
       中间态，改由下面的 midState 豁免接力。 */
    const deltaText = isExtend ? liveText.slice(prev.length) : '';
    const headFrames = prevAllBoldList && /^\n-( \*{0,2}[^*\n]*)?$/.test(deltaText);
    /* prev 已含尾随 \n（上一帧换行帧快路画过）时，新行头长在 **prev 内部**、delta 只是
       续字（「*」「第」…）—— 同样豁免：prev 剥 \n 后是纯加粗列表、liveText 末行是
       「- + 至多 2 星 + 无其他记号」的新头中间态。g9f 实锤：漏了它 i≥2 全被节流吞掉。 */
    const lastLiveLine = liveText.split('\n').pop() || '';
    const headInPrev = prevAllBoldList && /\n-/.test(prev.slice(-3)) &&
      /^-( \*{0,2}[^*\n]*)?$/.test(lastLiveLine) && !/[\\`_~\[\]|<>~#]/.test(lastLiveLine);
    /* 新 li 的「中间态帧」：prev 末行是新 li 的**未完成态**（「- 」「- *」「- **第二站*」
       「- **第二站**」「- **第二站**：」——加粗未闭合，或闭合了但冒号后还没有正文），
       增量是纯延长且不含换行/块级记号 —— 每帧全量重画（marked 对半个 ** 的中间态
       输出不稳定，快路表达不了），直到冒号后正文首字出现，canFastAppendList 重新准入、
       快路接力。只认「前面全是完整加粗列表项 + 末行是未完成态」的 prev。
       ⚠ 末行判据必须含「已闭合但无正文」：canFastAppendList 对空正文拒入（骨架里还没有
       末位文本节点），这一帧若也进不了豁免，新 li 的正文首字会晚 90ms（g9 实锤）。 */
    const lastPrevLine = prevLines[prevLines.length - 1] || '';
    /* 末行「未完成态」判定：- 起头，星号至多 4 个（一对 ** 的开/闭），无其他行内记号，
       且「加粗已闭合 + 冒号 + 正文首字」的完整态除外（那归 canFastAppendList 管）。
       用数星号而不是正则形状：半个 ** 的中间态（「- **第二站*」3 个星）正则很难写对，
       数数 + 黑名单简单且保守（星号 >4 = 多个强调纠缠，回落节流窗，正确性不受影响）。 */
    const lastIncomplete = /^-( \*{0,2}[^*\n]*\*{0,2}[:：]?)?$/.test(lastPrevLine) &&
      !/[\\`_~\[\]|<>~#]/.test(lastPrevLine) && !/^- \*\*[^*\n]+\*\*[:：]./.test(lastPrevLine);
    const midState = prevLines.length > 1 && prevLines.slice(0, -1).every((ln) => {
      const mm = /^- \*\*[^*\n]+\*\*[:：]/.exec(ln);
      return !!mm && ln.length > mm[0].length && !/[\\`*_~\[\]|<>~#]/.test(ln.slice(mm[0].length));
    }) && lastIncomplete && !/[\\`_~\[\]|<>~#\n]/.test(deltaText) && deltaText.length > 0;
    const newListItem = isExtend && st.tailBlocks === blocks.length && (headFrames || headInPrev || midState);
    if (isExtend && st.tailBlocks === blocks.length && !canFastAppend(prev, liveText) &&
        !canFastAppendList(prev, liveText) && !newListItem &&
        !canFastAppendStruct(prev, liveText) &&
        st.tailPaintAt && nowTs - st.tailPaintAt < TAIL_REBUILD_MS) {
      /* 欠账帧：尾段 DOM 一律不碰（光标也不挪 —— 它钉在「已画文字的末尾」才诚实，
         挪进旧文本的行尾反而悬在字中间）。paintedLen 不写，paintLagSweep 的账照旧。 */
      return;
    }
    st.tailPaintAt = nowTs;
    st.tailBlocks = blocks.length;
    st.liveText = liveText;
    /* 快路：单行纯散文的纯延长 → 只追加末位文本节点。liveEl 里必须是「恰好一个 <p>、
       p 里恰好一个文本节点」的骨架（上一次全量渲染留下的）；形状对不上就回落全量。
       光标若已入行（p 的末孩子），p.childNodes.length===2 且 firstChild 仍是文本节点 ——
       准入形状要认这两种（见下）。st.fastAppends 是命中计数（尺子：改前恒 0）。 */
    const p = liveEl.childElementCount === 1 && liveEl.firstElementChild;
    const tn = p && p.tagName === 'P' && p.firstChild;
    const shapeOk = tn && tn.nodeType === 3 &&
      (p.childNodes.length === 1 || (p.childNodes.length === 2 && p.lastChild.classList && p.lastChild.classList.contains('stream-cursor')));
    if (canFastAppend(prev, liveText) && shapeOk && tn.nodeValue === prev) {
      tn.nodeValue = liveText; // 光标是 tn 的兄弟，nodeValue 赋值不碰它 → 不重排光标、动画不重启
      st.fastAppends = (st.fastAppends || 0) + 1;
    } else if (canFastAppendList(prev, liveText) && appendToBoldListTail(liveEl, prev, liveText)) {
      /* 列表快路（2026-12「列表处顿一下」）：`- **加粗**：正文` 的纯延长 → 只往末位 li 的
         末位文本节点追加增量，已画好的 li/strong 一个不动、不受 90ms 节流 —— 与散文快路
         同一种 Word「插入」语义。形状对不上（DOM 不是预期骨架）时函数回 false，回落全量。 */
      st.fastAppends = (st.fastAppends || 0) + 1;
    } else if (canFastAppendStruct(prev, liveText) && appendToStructTail(liveEl, prev, liveText)) {
      /* 结构快路（2026-12「干活时输出顿顿的」）：带记号尾段的纯延长 → 末位行内容器追加文本
         + 逐帧等价校验（appendToStructTail 内做，校验不过已回滚、落到下面的全量分支）。
         已画好的节点一个不动、不受 90ms 节流 —— 干活输出（行内代码/加粗/列表）与聊天同帧率。 */
      st.fastAppends = (st.fastAppends || 0) + 1;
    } else {
      renderMarkdown(liveEl, liveText, false);
      st.tailRebuilds = (st.tailRebuilds || 0) + 1;
      // 纯散文 → 换成可追加骨架（见 isPlainProse）；有记号的中间态原样留给下一帧全量重画
      if (isPlainProse(liveText)) {
        liveEl.textContent = '';
        const np = document.createElement('p');
        np.textContent = liveText;
        liveEl.appendChild(np);
      }
    }
  }
  /* 流式光标：仅正文期挂载（思考期的思考文字本身即活信号，挂光标属重复）；
     静默三点指示在场时光标让位隐藏——任何时刻屏上只保留一种活信号。
     挂载位置见 placeCursor：末块行尾贴末字（Word 式），容器块回落块外。
     cur 是函数开头（重建前）持有的引用；被 innerHTML 销毁离树也同节点复活。 */
  if (st.phase === 'answer' && !document.querySelector('.stall-ind')) {
    if (!cur) {
      cur = document.createElement('span');
      cur.className = 'stream-cursor';
    }
    placeCursor(node, liveEl, cur);
    // 入行后 .md 直下不留匿名行盒（否则表格/代码块回落后再入行会多一条空行）
    for (const c of Array.from(node.childNodes)) {
      if (c.nodeType === 3 && !c.nodeValue.trim()) node.removeChild(c);
    }
  } else if (cur) {
    cur.remove();
  }
  /* 记账：这条消息的正文块**画上去了多少字**（见 paintLagSweep）。只在真画完之后写 ——
     上面任何一步抛了就不写，那一帧本来也没画上，账不能记。 */
  node.dataset.paintedLen = String(st.shown.length);
}

/* ---------------- 滚动控制（2026-11-21 第十二刀起住在 scroll-map.js） ----------------
   cancelScrollAnim / smoothScrollTo / smoothScrollToNode / isPinned / followBottom / maybeScroll
   经 globalThis 别名调用；bind() 的 scroll 监听经 ScrollMap.isAnimating() 读动画态。 */

/* ---------------- 会话侧栏 ---------------- */

// isSessionPinned / sidebarOrder（批次 30；2026-11-21 第八刀起在 sidebar.js，论证随实现住头注释）：
// 别名见下方侧栏块的接线。sidebarOrder 是侧栏顺序唯一判定，softDelete 挑「接着显示哪条」也走它。
// 学习会话一族（批次 43–56：mode:'study' / studyPrompt / applyStudyMode / clearStudyMode /
// studyPaths / studyMarkerFor / syncStudyMark）2026-12 整体退役（用户拍板「学习功能是个半残功能
// 我想砍了」）：入口、视图、IPC、模块全删；老库的 mode:'study' 由 store.migrateStudyMode 启动时
// 摘标降级，那段学习规矩逐字保留为会话自定义提示词。

// 用户在「本会话的系统提示词」框里写下 / 清掉的那一份。**纯函数**：
// 空 = 回到「只用全局」（删字段，不在库里留空串）。
function setSessionPromptText(sess, text) {
  if (!sess) return;
  const t = String(text == null ? '' : text).trim();
  if (t) { sess.systemPrompt = t; return; }
  delete sess.systemPrompt;
}

// sessionBadges（徽标唯一判定；第八刀起在 sidebar.js，「空名头不挂」论证随实现住头注释）。
/* ---------- 侧栏与会话菜单（2026-11-21 拆 app.js 第八刀） ----------
   实现（isSessionPinned / sidebarOrder / sessionBadges / renderSidebar / closeSessionMenu /
   showSessionMenu / togglePin / startRename + openMenu 状态）整体搬进 sidebar.js（UMD，同
   DeleteUndo 先例，index.html 里在 app.js 之前加载）—— 「isPinned 重名静默覆盖」「sidebarOrder
   唯一判定」「徽标只许照实说」「搜索取词走 textOfContent」「置顶只改顺序不改过滤」的论证随实现
   住在那个文件的头注释里，这里只留指针。
   别名形状照陷阱 93/94/95 三件套：函数挂 globalThis（test-ui-surfaces 的 ctx.renderSidebar /
   ctx.showSessionMenu 全走 ctx.x）；碰 app.js 真源的一律经 configure 走箭头别名层（sessions 活引用 /
   draft 与 activeId 走 getter / streamsGet 读 Map / textOfContent 真源 route-wire.js /
   stillUndecided 真源在本文件不搬 / summarizeTitle 包 window.api 保持可测）；document 喂引用（陷阱 95）。
   openMenu 是跨文件共享的可变状态：收编进模块后经 Sidebar.openMenu() getter 暴露，
   下面「点空白收面板」与「菜单外点击关闭」两处都改走 getter，不造第二份状态。 */
Object.assign(globalThis, {
  isSessionPinned: Sidebar.isSessionPinned,
  sidebarOrder: Sidebar.sidebarOrder,
  sessionBadges: Sidebar.sessionBadges,
  renderSidebar: Sidebar.renderSidebar,
  closeSessionMenu: Sidebar.closeSessionMenu,
  showSessionMenu: Sidebar.showSessionMenu,
  togglePin: Sidebar.togglePin,
  startRename: Sidebar.startRename,
});
Sidebar.configure({
  document: typeof document !== 'undefined' ? document : null, // 陷阱 95
  $: (sel) => $(sel),
  sessions: () => state.sessions, // 活引用
  draftGet: () => state.draft,
  activeIdGet: () => state.activeId,
  streamsGet: () => state.streams,
  switchSession: (id) => switchSession(id),
  softDelete: (sess) => softDelete(sess),
  openPromptDialog: (sess) => openPromptDialog(sess),
  exportSession: (sess) => exportSession(sess),
  revokeEditTrust: (sess) => revokeEditTrust(sess),
  revokeScriptMemory: (sess) => revokeScriptMemory(sess),
  updateNavTitle: () => updateNavTitle(),
  scheduleSave: (sess) => scheduleSave(sess),
  saveNow: (sess) => saveNow(sess),
  textOfContent: (c) => textOfContent(c),
  // 搜索下沉（2026-11-30）：主进程通道 + 失败留痕 + 本地判定真源（shared/session-search，
  // 与 ipc.js require 的是同一份文件 —— 浏览器里 index.html 已先加载，vm 沙箱里经这条喂）。
  sessionSearch: (q) => window.api.sessionSearch(q),
  note: (ev, d) => { try { if (window.api && window.api.note) window.api.note(ev, d); } catch {} },
  localSearch: (typeof SessionSearch !== 'undefined' && SessionSearch) || null,
  stillUndecided: (tc) => stillUndecided(tc),
  summarizeTitle: (id) => window.api.summarizeTitle(id),
});

// 菜单外点击关闭（openMenu 经 getter 读，状态唯一一份在 sidebar.js）
document.addEventListener('click', (e) => {
  const m = Sidebar.openMenu();
  if (m && !m.contains(e.target)) closeSessionMenu();
});
let openPromptDlg = null; // 同一时刻只开一个（连点两次 ⋯ 里那一项不该叠出两个框）

// 每会话系统提示词（批次 30）。为什么不做进设置页：设置页那格是**全局**的，
// 会话级的塞在一起，「我改的到底是哪一份」就说不清了。
// 这里必须把「全局那份会拼在前面」写在用户眼前 —— 否则他只是往一个看不见的上下文里追加。
function openPromptDialog(sess) {
  if (!sess || openPromptDlg) return;
  const g = (state.settings && state.settings.systemPrompt) || '';
  const dlg = document.createElement('dialog');
  dlg.id = 'prompt-dialog';
  dlg.className = 'prompt-dialog';
  dlg.innerHTML =
    '<h3 class="prompt-title">本会话的系统提示词</h3>' +
    '<p class="prompt-hint">' + (g
      ? '设置里的全局提示词（' + g.length + ' 字）会拼在这一段前面，先全局、后本会话，中间空一行。'
      : '设置里的全局提示词是空的：这一段就是本会话的全部提示词。') + '</p>' +
    '<textarea class="prompt-text" rows="6" placeholder="本任务的要求，例如：只动 src/ 下的文件，别说客套话"></textarea>' +
    '<div class="prompt-actions">' +
    '<button type="button" class="prompt-clear">清除（回到只用全局）</button>' +
    '<button type="button" class="prompt-cancel">取消</button>' +
    '<button type="button" class="prompt-save">保存</button>' +
    '</div>';
  document.body.appendChild(dlg);

  const ta = dlg.querySelector('.prompt-text');
  ta.value = sess.systemPrompt || '';
  const close = () => {
    openPromptDlg = null;
    dlg.close();
    dlg.remove();
  };
  // 保存 / 清除都只写一处：`sess.systemPrompt`（落盘、导出导入、整树克隆都跟着走）。
  // 具体改哪些字段在 setSessionPromptText 里（纯函数、单测钉着）：清空还会**一并退出学习形态** ——
  // 否则徽标继续挂「学习」、规矩却已经没了，而这条「清除」正是已有消息的学习会话唯一的退出出口。
  const commit = (v) => {
    setSessionPromptText(sess, v);
    scheduleSave(sess); // 只动这一条会话的 systemPrompt/mode：save-one，不整库（2026-12-01）
    renderSidebar(); // 侧栏那枚徽标要跟着变（学习会话被清空时连「学习」一起退掉）
    close();
  };
  dlg.querySelector('.prompt-save').addEventListener('click', () => commit(ta.value));
  dlg.querySelector('.prompt-clear').addEventListener('click', () => commit(''));
  dlg.querySelector('.prompt-cancel').addEventListener('click', close);
  dlg.addEventListener('cancel', close); // Esc 关窗也得把 openPromptDlg 松掉，否则这个框再也开不出来
  dlg.showModal();
  ta.focus();
  openPromptDlg = dlg;
}

// 一条消息 → 「能填回输入框的那份」（批次 30；2026-11-21 第七刀起在 delete-undo.js，
// 论证随实现住在那个文件的头注释）：composerFromMessage 纯函数，取词经 configure 走
// textOfContent 别名层（真源 route-wire.js，不造第二把尺）。别名见下方删除撤销块的接线。
// 点击空白处收起悬浮会话面板（面板/图标栏/主题钮/⋯菜单内部除外）
document.addEventListener('click', (e) => {
  if (document.body.classList.contains('rail-only')) return;
  const om = Sidebar.openMenu();
  if (om && om.contains(e.target)) return;
  if ($('#session-panel').contains(e.target) || $('#rail').contains(e.target)) return;
  if (e.target.closest('#theme-toggle')) return;
  document.body.classList.add('rail-only');
});

// 导出会话为 JSON 文件
async function exportSession(sess) {
  /* 阶段③硬闸门：摘要行的 messages 是占位 []，直接导出 = 导出空文件还告诉用户「成功了」。
     先把正文取回来；取不回来就停手（ensureLoaded 已说话），绝不导出假内容。 */
  if (!(await ensureLoaded(sess))) return;
  const data = {
    version: 1,
    exportedAt: new Date().toISOString(),
    session: sess
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${sess.title || 'session'}-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

// 导入会话
async function importSession() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.multiple = true; // 一次可以选多个文件（批量导出 / 迁移脚本常常是一批）
  // 选文件这一步只负责弹原生对话框；**可测的那一段**搬到 importSessionFiles ——
  // 原生对话框驱动不了，于是把「选中之后」的全部逻辑拆出去，e2e 直接喂 File 对象。
  input.onchange = (e) => importSessionFiles(e.target.files);
  input.click();
}

// startRename（行内重命名，titleAuto=false；第八刀起在 sidebar.js，别名见上方侧栏块接线）。

/* ---------- 删除与撤销（2026-11-21 拆 app.js 第七刀） ----------
   实现（composerFromMessage / hideUndoToast / commitPendingDelete / showUndoToast / undoDelete /
   imageNote / softDelete / deleteRound + pendingDelete）整体搬进 delete-undo.js（UMD，同
   Feedback 先例，index.html 里在 app.js 之前加载）—— 「10 秒窗口内不落盘」的契约、
   「删会话不立刻删图」的论证、composerFromMessage「文字与图一起回填」的论证随实现住在
   那个文件的头注释里，这里只留指针。
   别名形状照陷阱 93/94/95 三件套：函数挂 globalThis（test-ui-surfaces 收尾靠
   ctx.commitPendingDelete() 收 10 秒计时器）；碰 app.js 真源的一律经 configure 走箭头别名层
   （streaming 是 getter 必须每次现读；sessions 是活引用；draft/activeId 可整体换所以 get/set
   成对；cancelPendingSave 收编 saveTimer 的取消 —— 窗口内磁盘必须保持删除前状态）；
   textOfContent 也走别名层（真源 route-wire.js，不造第二把尺）。 */
Object.assign(globalThis, {
  composerFromMessage: DeleteUndo.composerFromMessage,
  hideUndoToast: DeleteUndo.hideUndoToast,
  commitPendingDelete: DeleteUndo.commitPendingDelete,
  showUndoToast: DeleteUndo.showUndoToast,
  undoDelete: DeleteUndo.undoDelete,
  imageNote: DeleteUndo.imageNote,
  softDelete: DeleteUndo.softDelete,
  deleteRound: DeleteUndo.deleteRound,
});
DeleteUndo.configure({
  $: (sel) => $(sel),
  activeSession: () => activeSession(),
  streaming: () => state.streaming, // getter：每次现读「当前视图会话的那条流」
  sessions: () => state.sessions, // 活引用：splice 的就是它
  draftGet: () => state.draft,
  draftSet: (v) => { state.draft = v; },
  activeIdGet: () => state.activeId,
  activeIdSet: (v) => { state.activeId = v; },
  streamsGet: () => state.streams,
  removeStream: (st) => removeStream(st),
  chatStop: (id) => window.api.chatStop(id),
  renderSidebar: () => renderSidebar(),
  renderMessages: () => renderMessages(),
  saveNow: (sess) => saveNow(sess),
  sendDelete: (id) => sendDelete(id), // 真删只递 id（sessions:delete-one），见 sendDelete 定义处
  ensureLoaded: (sess) => ensureLoaded(sess), // 阶段③：删摘要行前先取正文（imageNote 数图/撤销落盘），见 ensureLoaded 定义处
  cancelPendingSave: () => { if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } },
  textOfContent: (c) => textOfContent(c),
});
// 第一个参数是 ephemeral，且是 `=== true` 严格判定 —— 本函数直接绑在 ＋ 号上，第一个实参是 event 对象。
// （第二个入参 mode='study' 随学习功能 2026-12 退役。）
function newChat(ephemeral) {
  /* 离开当前会话去新对话主页，也是「换了一屏内容」——阅读位必须存下来，否则用户
     「滑到中间某处 → 点＋ → 再点回那条会话」就回到底部了（switchSession 早就存，
     这条路径此前漏了：两个入口只有一个记账 = 位置时灵时不灵）。
     判据与 switchSession 同款：未加载行（占位 []）没有可信几何，不存。 */
  {
    const cur = activeSession();
    if (cur && cur.loaded !== false && cur.messages.length) rememberScrollSnap(cur.id);
  }
  if (state.draft) {
    // 已有草稿：不新建 —— 但**把它的形态改成用户要的那个**。
    // 旧实现这里是 `return`，于是「开着普通空草稿时点 🕶」什么都不发生：用户以为进了临时会话，
    // 其实还在普通草稿里 —— 而两者最坏的差别正是「退出即弃」与「写进磁盘」，界面看不出来。
    // 只改**空**草稿：带消息的草稿改成临时，里面已有的 blobRef 会变成「临时会话里写着磁盘引用」
    // 那种半吊子状态（把它们内联回来是另一件事，不在这条清单里顺手做）。
    if (!state.draft.messages.length) {
      if (ephemeral === true) state.draft.ephemeral = true;
      else delete state.draft.ephemeral;
    }
    renderSidebar();
    syncEphemeralMark(); // 形态可能刚变（标记必须当场跟着变，不能等下一次重绘）
    return;
  }
  state.draft = { id: uid(), title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
  // 临时会话（隐私批次 8）：ephemeral 标记让 store.diskPayload 把它过滤掉（磁盘上连 id 都不留）。
  // 用 `=== true` 严格判定：本函数是直接绑到 #new-chat 的 click handler，第一个参数是 event 对象 ——
  // 宽松判定会让**每一个**新对话都变成临时会话（那是个静默的灾难）。
  if (ephemeral === true) state.draft.ephemeral = true;
  document.body.classList.add('rail-only'); // 新建对话时收起面板，专注内容
  // 并行：新草稿没有任何流，发送钮/输入锁必须从「上一个会话的状态」同步回来，
  // 否则在 A 会话生成中点新对话会留下一个停不掉的风车 + 锁死的输入框
  clearToolConfirmUI(true); // 保留离开会话的待决工具：切回去补弹确认条，风车也始终能本地收尾
  setSendMode('send');
  disableInput(false);
  renderSidebar();
  renderMessages();
  setComposerOpen(false); // 新对话主页也必须是**线态**（2026-12 终版口径：默认看着就是条线）——
  // 旧版这里 true + focus，开机/点＋永远先见到框，「默认是线」等于没生效。要打字点一下线即可。
}

function switchSession(id) {
  blankReset(); // 换屏 = 新的一屏：看门狗熔断态/步进计数/强制可见账全部归零（见 blankSweep 阶梯）
  const cur = activeSession();
  if (cur && cur.id === id) {
    /* 阶段③重试路径：这条会话上次 ensureLoaded 失败（loaded 仍 false），屏上挂着「正在读取」
       占位 + 警告条。用户再点同一条 = 最自然的重试手势 —— 不能被 early-return 挡死。 */
    if (cur.loaded === false) {
      ensureLoaded(cur).then((ok) => {
        if (ok && !state.draft && state.activeId === id) { renderMessages(); syncMsgSearch(); }
      });
    }
    return;
  }
  // 并行改造：切走不再打断生成——原会话在后台继续跑，跑完侧栏指示熄灭并闪任务栏
  // 切走前存阅读位（节点锚，非裸 scrollTop）：切回来按锚恢复，不落底、不钉假总高
  if (cur && cur.loaded !== false) { cvHarvestOnLeave(cur.id); rememberScrollSnap(cur.id); }
  clearToolConfirmUI(true); // 只摘掉确认条 DOM，不动后台流自己的待决项
  if (state.draft && state.draft.messages.length === 0) state.draft = null; // 空草稿丢弃
  state.draft = null;
  state.activeId = id;
  renderSidebar();
  /* 阶段③：目标会话可能还是摘要行（正文未加载）。先画占位（renderMessages 对 [] 走空态），
     ensureLoaded 就地填正文后**再画一次** —— 只有 activeId 仍停在这条时才重画（用户又切走了
     就别抢屏）。读失败 ensureLoaded 已说话，屏上留空态但输入被 send() 的硬闸门拦着，不会拿
     占位 [] 当历史发出去。老库行 loaded===undefined → ensureLoaded 同步 resolve，不多画。 */
  const target = state.sessions.find((s) => s && s.id === id);
  if (target && target.loaded === false) {
    ensureLoaded(target).then((ok) => {
      if (ok && !state.draft && state.activeId === id) { renderMessages(); syncMsgSearch(); }
    });
  } else if (target) {
    noteBodyResident(target); // 切到已加载的会话 = LRU 触碰（卸载顺序按「最近看过」排）
  }
  renderMessages();
  scheduleBlankCheck(); // 白屏九修快路：落点收敛后主动验一次绘制，没画立刻自愈（见 blankSweep 头注）
  const st = state.streaming;
  if (st) {
    // 切回来必须「补绘 + 秒数归零」（并行回归）：
    //   ① 流式正文只进 st.buf，msg.content 要等收尾才写，而 DOM 是 renderMessages 现搭的 ——
    //      不补绘就是一个空气泡，要等下一个字节才被帧填上。补绘前还得清 st.liveText：
    //      renderStreamingMarkdown 拿它当「尾段要不要重画」的缓存键，新搭的空节点会因缓存命中
    //      被整段跳过（最后一截永远不显示）；
    //   ② stallTs 是每条流自己的字段、离开期间不更新：不清零的话，切回后第一帧就按「离开前那一刻」
    //      算静默时长 —— 屏上立刻蹦出「仍在接收 · 47s」，而模型其实一直在跑。
    st.stallTs = 0; // 秒数从这一刻重新起算（真有静默，2s 后照样会提示，只是从 0 开始）
    /* ③ 另一路时钟同样要重基（批次 46）：`lastReleaseAt` 是「画面最后一次真吐字」的时刻，它同时喂给
       advanceStream 的「渲染侧饥饿」判定与 renderDogStreams 的补绘量/提示秒数。离开期间窗口被遮挡、
       rAF 被压到 1fps 时这路时钟不前进 ⇒ 切回后第一帧算出的 `since` 是「离开前那一刻」，
       屏上直接蹦「画面没跟上 · 47s」，而用户只是去看了另一个会话。上面 ② 早就重基了，漏的正是这一路
       —— 两路时钟、只重基一路，症状就是 e2e 那条 noStallRightAfterSwitchBack 时红时绿。 */
    st.lastReleaseAt = performance.now();
    st.lastSec = -1; // 等待期走秒的节流键：置 -1 让下一帧重画一次
    st.liveText = null;
    st.tailPaintAt = 0; // 尾段节流窗一并清零：新搭的节点第一帧必须全量画（别拿旧时钟欠账）
    updateStreamingNode(st); // 按 st.shown / st.thinkBuf / st.phase 把气泡补绘出来
  }
  // 切到一个正等你点确认的会话：立刻补弹确认条（它之前只在侧栏亮着标记）。
  // 判据必须是 stillUndecided、不能只认 null：工具调用在后台到达的那一次不走 renderToolConfirmBar，
  // decision 停在 undefined —— 只认 null 就成了「侧栏亮着待确认、切回去却没有条」，正是本次事故的形状。
  if (st && st.toolCalls && st.toolCalls.some(stillUndecided)) {
    disableInput(true);
    renderToolConfirmBar();
  } else {
    setSendMode(st ? 'stop' : 'send');
    disableInput(false);
    // 切到一个「工具正在跑」的会话：把执行进度条补挂回来（批次 14 收尾，与上面确认条同形）。
    // 进度条是全局单例，切走时被 confirmBarWatchdog 摘掉；而 chat:tool-run 是**逐条推**的 ——
    // 那一条推完就不再推，切回来时不会有任何事件把它重新挂上，于是「在跑却看不见」。
    if (st && st.toolRun) renderToolRunBar(st);
  }
}

/* ---------------- 发送与流式 ---------------- */

// 单色细线图标（与风车同一几何语言：1.8 描边、圆头端点）
const SVG_OPEN = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
const ICON_COPY = SVG_OPEN + '<rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15H4.5A2.5 2.5 0 0 1 2 12.5v-8A2.5 2.5 0 0 1 4.5 2h8A2.5 2.5 0 0 1 15 4.5V5"/></svg>';
const ICON_CHECK = SVG_OPEN + '<polyline points="20 6 9 17 4 12"/></svg>';
const ICON_CROSS = SVG_OPEN + '<line x1="6" y1="6" x2="18" y2="18"/><line x1="18" y1="6" x2="6" y2="18"/></svg>';
const ICON_LINES = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="16" y2="12"/><line x1="4" y1="17" x2="12" y2="17"/></svg>';
const ICON_TRASH = SVG_OPEN + '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>';
const ICON_EDIT = SVG_OPEN + '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>';

// 风车 spinner：与应用图标同几何（四叶渐窄后掠 + 圆形负空间 hub），单色 currentColor
// 与图标同几何：四片圆角矩形帆偏置贴辐条（风车排布）+ 圆形负空间 hub
const WINDMILL_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">' +
  '<mask id="wm-hub"><rect width="24" height="24" fill="#fff"/><circle cx="12" cy="12" r="1.68" fill="#000"/></mask>' +
  '<g mask="url(#wm-hub)" fill="currentColor">' +
  [45, 135, 225, 315]
    .map((a) => `<g transform="rotate(${a} 12 12)"><rect x="12.36" y="0.96" width="3.12" height="10.2" rx="1.2"/></g>`)
    .join('') +
  '</g></svg>';
// 模型幽灵钮的小 caret：与图标同一几何语言（细描边圆头），暗示"可点开下拉"
// 下拉菜单在输入条上方弹出，箭头必须朝上（▴），朝下的 ▾ 会让箭头方向与菜单位置对不上
const ICON_CARET = '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 15 12 9 18 15"/></svg>';

function setSendMode(mode) {
  const btn = $('#send-btn');
  if (mode === 'stop') {
    btn.innerHTML = WINDMILL_SVG; // 旋转的风车
    btn.setAttribute('aria-label', '停止生成');
    btn.classList.add('stop', 'spinning');
  } else {
    btn.textContent = '↑';
    btn.setAttribute('aria-label', '发送');
    btn.classList.remove('stop', 'spinning');
  }
  updateSendState();
}

// 空输入且无附件时禁用发送钮（置灰 + not-allowed），避免实心按钮暗示可点
function updateSendState() {
  Composer.updateSendBtn(); // 第十刀：真身在 composer.js（读 streaming/input/attachments 经 configure）
}

// 模型显示名：抹掉日期/版本编号，只留安静的人话名字；完整 ID 留给悬停提示
// 简化为只去日期后缀和换横线，保留版本号和代际数字以区分同类模型
function prettyModel(id) {
  let s = String(id || '').trim();
  s = s.replace(/[-_:](?:19|20)\d{2}(?:[-_.]\d{1,2}){0,2}$/, ''); // 结尾日期：-0902、-2024-07-18
  s = s.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s || id;
}

function activeProvider() {
  const s = state.settings;
  if (!s) return null;
  return (s.providers || []).find(p => p.id === s.activeProviderId) || null;
}

/* ---------- 会话级模型服务绑定（2026-12 A 方案） ----------
   要解决的问题：多 provider 配置早就有、多会话并行流早就有，但「这一条会话发给哪一家」只能靠
   全局 activeProviderId 手动切 —— 切完再切回来，发错地方也没痕迹（并行时最容易串）。
   绑在**会话**上而不是再开「第二条连接」：连接能力本来就够，缺的是「会话钉死谁」这件事本身。
   · 空 / 缺字段 = 跟随全局激活项（老会话零迁移，行为逐字节同旧）；
   · 指向已删除的模型服务 = 同样回落（挂着的绑定静默失效，方向安全：不会把正文发给一家不存在的模型服务，
     也不会发给另一家 —— 回落目标就是全局激活项，是用户此刻在设置里能看见的那家）；
   · 落盘/导出导入跟着走（会话字段，与 mode/readOnly 同一类，不另开存储通道）。 */
function boundProvider(sess) {
  const s = state.settings;
  if (!s || !sess || !sess.providerId) return null;
  return (s.providers || []).find((p) => p.id === sess.providerId) || null;
}

// 这个会话实际会用哪一家模型服务：绑定优先，回落全局激活项（null = 一个模型服务都没配）
function sessionProvider(sess) {
  return boundProvider(sess) || activeProvider();
}

// 这个会话实际会用哪个模型：绑定了模型服务就必须用它自己那个 model —— 拿全局模型的 id 去请求
// 别家模型服务 = 句柄对不上，轻则 400，重则静默换个同名的便宜模型（串号）。
function sessionModel(sess) {
  const p = sessionProvider(sess);
  // 每个模型服务各记各的模型：模型服务存在时只认它自己的 model，
  // 为空就显示「选择模型」，绝不再回退全局 settings.model（那是上一个模型服务的旧模型，回退=串号）
  if (p) return p.model || '';
  return (state.settings && state.settings.model) || '';
}

// 当前应使用的模型：模型、截断窗口、请求、记账四处读的都是这一个口径
function activeModel() {
  return sessionModel(activeSession());
}

/* 模型服务的**显示名**（2026-12 用户拍板：「模型服务的名称不要给用户自己输了」）：
   一律由 Base URL 推（真源 src/shared/provider-names.js）—— 内置服务商给规范名（dashscope → 阿里云百炼）、
   本机回环给「本机[:端口]」、其余给域名；同一份清单里撞名才追加 #2 #3。
   这里只是**唯一入口**（含「模块没加载时回落 name||id」那一支），免得每处各写一遍。
   传整份 providers 进去才认得出撞名 —— 调用点都在设置/下拉那一带，手里都有。 */
function providerLabel(p, all) {
  const lib = (typeof SanchoProviderNames !== 'undefined' && SanchoProviderNames) || null;
  const provs = all || (state.settings && state.settings.providers) || [];
  if (lib && lib.labelOf) return lib.labelOf(p, provs);
  return p ? String(p.name || p.id || '') : '';
}

/* 会话绑定的**写**只有一处：pickModel（模型下拉里选中某家的某只模型 = 同时选定这一家）。
   没有第二个「模型服务」设置入口 —— 之前会话菜单里那一组已经撤掉（2026-12 用户拍板：
   「用哪个模型」和「发给哪家」本来就该一次点完、一眼看清）。 */

/* ---------- 价目表查键（pk：providerId::model） ----------
   模型 id 只在**一个 Provider 内**唯一：阿里线与 DeepSeek 线都叫 deepseek-chat，单价却不同。
   所以查价一律走「先 providerId::model、再裸模型」这条回落链（真源 src/shared/pricing.js）；
   老价目表、老消息（没有 providerId 章）落裸键，行为与升级前逐分相同。 */
function priceHit(id, providerId) {
  const P = window.SanchoPricing;
  const table = (state.settings && state.settings.pricing) || {};
  const pid = providerId === undefined ? ((state.settings && state.settings.activeProviderId) || '') : providerId;
  if (P && P.resolvePrice) return P.resolvePrice(table, id, pid);
  return table[id] ? { key: id, price: table[id] } : null; // 脚本没加载 → 退化成裸键（旧行为）
}

function modelNote(id, providerId) {
  const hit = priceHit(id, providerId);
  return (hit && hit.price && hit.price.note) || '';
}

// 价目表偏好序已随 ⚡ 自动选型退役（2026-12 用户拍板「没一次用过」→ 整块换成会话模式选择器）。
// pricing.js 的 prefOrder 保留（离线标定工具还在用），产品里不再有消费方。

/* ---------- 会话模式（聊天 / 工作目录 / 文档目录，单色线稿图标见 MODE_ICON_PATHS） ----------
   2026-12 顶替 ⚡ 自动选型（用户拍板：「默认会去找工作目录，很多活跟工作目录没关系」）。
   ⚡ 的五层猜测式决策整块退役（router.js 文件保留：离线标定工具与视觉声明解析还在用它）；
   这里换成**确定性开关**：模式是会话级的（sess.mode，落盘/导出导入跟着走），
   聊天 = 请求根本不带 tools 字段（模型没有工具可调，物理上不会去翻目录，还省掉每轮
   工具 schema 那笔固定 token）；工作目录/文档目录 = 带工具，但只认对应那一个根。
   缺字段 = 聊天（新默认，用户拍板）；老会话要干活就点一下模式钮 —— 行为变更是明说的。 */
const SESSION_MODES = ['chat', 'work', 'docs'];
function sessionMode(sess) {
  const m = sess && sess.mode;
  return SESSION_MODES.indexOf(m) >= 0 ? m : 'chat';
}
const MODE_META = {
  chat: { label: '聊天', tip: '纯聊天：不带文件/命令工具，模型不会去翻目录' },
  work: { label: '工作目录', tip: '带工具干活：文件/命令只认工作目录' },
  docs: { label: '文档目录', tip: '带工具读文档：只认文档目录（Word/Excel/PPT/PDF 可提取正文）' },
};
// 模式图标：单色描边 SVG，与 ICON_CARET / 回形针同一几何语言（24 viewBox、currentColor、
// 圆头圆角）。2026-12 用户原话「把这几个丑陋的图标去掉，或者换成符合这个软件的图标」——
// 第一版用 💬🛠📄 emoji：彩色贴图混进整套单色线稿里，风格断裂（截图里像三张贴纸）。
// 形状取通用语义：气泡=聊天、扳手=带工具干活、带字行的文档=读文档。静态字符串，innerHTML 安全。
const MODE_ICON_PATHS = {
  chat: '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>',
  work: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  docs: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
};
function modeIcon(m, size) {
  return '<svg class="mode-icon" viewBox="0 0 24 24" width="' + size + '" height="' + size +
    '" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    MODE_ICON_PATHS[m] + '</svg>';
}
function updateModeButton() {
  const el = $('#composer-mode');
  if (!el) return;
  const m = sessionMode(activeSession());
  const meta = MODE_META[m];
  // 与模型 pill 同构：label span + caret（菜单开合时箭头翻转）。重建后 caret 回默认朝上 = 菜单已关。
  el.innerHTML = `<span class="mode-label">${modeIcon(m, 13)}${escapeHtml(meta.label)}</span><span class="mode-caret">${ICON_CARET}</span>`;
  // 干活模式不再加常驻高亮（.on 底色+加粗，2026-12 用户反馈「不协调」已撤）：
  // 图标+文字本身已表明当前模式；底色只在 hover / 菜单展开（aria-expanded）时出现。
  const tip = meta.tip + ' · 点击选择模式';
  el.setAttribute('title', tip);
  el.setAttribute('aria-label', tip);
}
// 下拉三选一（2026-12 用户拍板「我要的是个下拉菜单」—— 第一版做成点击轮换，理解错了）。
// 选到没配置的目录就地黄条说话（不静默换成一个空根让模型对着「未设置工作目录」报错），
// 但**模式照切**：用户看得见自己选了什么，补配置的路径黄条里说了 ——
// 与 send() 的「配置不完整就地说话」同一套方式。
async function pickSessionMode(next) {
  const sess = activeSession();
  if (!sess || SESSION_MODES.indexOf(next) < 0) return;
  if (next === 'chat') delete sess.mode; else sess.mode = next;
  updateModeButton();
  closeModeMenu();
  scheduleSave(sess); // 只动这一条会话的 mode：save-one，不整库
  const s = state.settings || {};
  if (next === 'work' && !String(s.workspace || '').trim()) {
    showComposerWarn('⚠ 工作目录还没设置 —— 工具会拒绝执行。点侧栏齿轮（API 设置）→ 文件目录 → 工作目录，选一个文件夹。');
  } else if (next === 'docs' && !String(s.docDir || '').trim()) {
    showComposerWarn('⚠ 文档目录还没设置 —— 工具会拒绝执行。点侧栏齿轮（API 设置）→ 文件目录 → 文档目录，选一个文件夹。');
  } else {
    clearComposerWarn();
  }
}
// 模式菜单：与模型下拉同族（#composer-row 为定位锚，向上弹出），右缘对齐模式钮右缘。
// 每项两行：图标+名字 / 一句话说明（三档语义差别大，光名字不够 —— 悬停 title 在触屏上摸不到）。
let modeMenuItems = [];
let modeMenuActive = -1;
function closeModeMenu() {
  const menu = $('#mode-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  modeMenuItems = [];
  modeMenuActive = -1;
  $('#composer-mode').setAttribute('aria-expanded', 'false');
  const caret = document.querySelector('#composer-mode .mode-caret');
  if (caret) caret.classList.remove('open');
}
function openModeMenu() {
  const menu = $('#mode-menu');
  if (!menu) return;
  if (!menu.hidden) { closeModeMenu(); return; }
  closeModelMenu(); // 两个下拉不同时开（互斥，同 📎 菜单的口径）
  const cur = sessionMode(activeSession());
  menu.innerHTML = '';
  modeMenuItems = [];
  modeMenuActive = -1;
  SESSION_MODES.forEach((m, i) => {
    const meta = MODE_META[m];
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mode-item';
    b.dataset.mode = m;
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `<span class="mode-item-name">${modeIcon(m, 15)}${escapeHtml(meta.label)}</span><span class="mode-item-tip">${escapeHtml(meta.tip)}</span>`;
    if (m === cur) { b.classList.add('selected'); modeMenuActive = i; }
    b.addEventListener('click', () => pickSessionMode(m));
    menu.appendChild(b);
    modeMenuItems.push(b);
  });
  if (modeMenuActive < 0) modeMenuActive = 0;
  paintModeMenuActive();
  const btnRect = $('#composer-mode').getBoundingClientRect();
  const rowRect = $('#composer-row').getBoundingClientRect();
  menu.style.right = Math.max(0, Math.round(rowRect.right - btnRect.right)) + 'px';
  menu.hidden = false;
  $('#composer-mode').setAttribute('aria-expanded', 'true');
  const caret = document.querySelector('#composer-mode .mode-caret');
  if (caret) caret.classList.add('open');
}
function paintModeMenuActive() {
  modeMenuItems.forEach((b, i) => b.classList.toggle('active', i === modeMenuActive));
}

// 视觉能力声明的解析/回写（设置窗那格 textarea）仍走 router.js 的 parseVisionCaps /
// formatVisionCaps（一份真源）；产品侧的消费方已随 ⚡ 退役 —— 声明字段保留在设置里，
// 离线标定工具（tools/route-audit.js）还在用，日后若做「看图自动换模型」也从这里接。

/* 「本轮真会发出去的那份消息」一族（textOfContent / wireHistoryOf / routeMessagesOf /
   routeMessagesFor / routeEstTokens / routeEstTokensFull）：2026-11-21 拆 app.js 第四刀，
   搬进 route-wire.js（UMD，同前三刀）。「两处必须同源」「为什么不估全量」「prefix 必须算进」
   的完整论证随实现住在那个文件的头注释与各函数上方（P0.5-3 / P0.5-6 ①）。
   这里经 globalThis 别名调用（见下方 RouteWire 的 Object.assign + configure 接线）。
   ⚡ 退役后 routeEstTokens* 的产品消费方没了（截断/闸门走 context-guard 那条路），
   模块与别名保留：离线标定工具与 vm 沙箱测试还按这个形状取。 */

// 按消息 id 反查它所在的会话（含尚未落盘的草稿）：消息节点上没存会话引用，
// 「从一条既有消息重新发起请求」（重试 / 续写）这类路径只能现查。
function sessionOfMessage(mid) {
  if (state.draft && state.draft.messages.some((m) => m.id === mid)) return state.draft;
  return state.sessions.find((x) => x.messages.some((m) => m.id === mid)) || null;
}

function updateComposerModel() {
  const m = activeModel();
  const el = $('#composer-model');
  const label = prettyModel(m) || '选择模型';
  /* 服务商作为模型名的限定词**常驻**（2026-12 用户拍板）：模型 id 只在一家之内唯一 ——
     deepseek-v3 在 DeepSeek 官方与阿里云百炼上都有，价格、限流、数据条款都不一样。
     光看模型名分不清「这条发给谁 / 花的谁的钱」，所以「哪一家」必须印在钮上，不靠 hover。
     只有一个服务商时不摆（没得选的东西不加噪音）。 */
  const provs = (state.settings && state.settings.providers) || [];
  const prov = sessionProvider(activeSession());
  const provName = prov ? providerLabel(prov, provs) : '';
  const showProv = provs.length > 1 && !!provName;
  el.innerHTML = `<span class="model-label">${escapeHtml(label)}</span>` +
    (showProv ? `<span class="model-provider">· ${escapeHtml(provName)}</span>` : '') +
    `<span class="model-caret">${ICON_CARET}</span>`;
  el.setAttribute('aria-label', m ? (showProv ? `${label} · ${provName}` : label) : '点击选择模型');
  // 悬停给全称（组里那行可能被 max-width 截断）与完整 id —— 同名模型靠这里分得清
  el.title = m ? (provName ? `${provName} · ${m}` : m) : '点击选择模型';
  updateModeButton(); // 模式钮跟着会话走：切会话/新建/发送都经这里刷新
  updateGenPill();    // 生成选项钮只在图片模型下摆（随模型切换显隐）
}

// 下拉箭头随菜单开合翻转：菜单在输入条上方弹出，闭合时箭头朝上（指向菜单将出现的方向），
// 打开时箭头朝下（提示点击收回）。updateComposerModel 重建节点后会恢复默认朝上，正好对应菜单已关闭。
function updateModelCaret(open) {
  const caret = document.querySelector('#composer-model .model-caret');
  if (caret) caret.classList.toggle('open', !!open);
}

/* ---------- 账户余额：设置内查询（按当前 Provider 走阿里云 AccessKey 或 DeepSeek API Key） ----------
   2026-12 一度按「不用的功能就删了」删掉，用户当场要回（「不然我怎么看余额，每次等着用完才发现」）
   → 原样恢复，界面挪到「模型服务」卡尾部（余额跟着模型服务走，比埋在高级区更顺）。 */
async function queryBalanceInSettings() {
  const out = $('#balance-result');
  out.className = 'hint';
  out.textContent = '查询中…';
  syncFieldsToProvider(); // 把正在填写的 Base URL/API Key 先写回 state，查询用未保存的表单值也能拿到
  const r = await window.api.fetchBalance({
    providerId: SettingsCore.getActiveSettingsProviderId(),
    baseUrl: $('#set-baseurl').value.trim(),
    apiKey: $('#set-apikey').value.trim(),
    akId: $('#set-akid').value.trim(),
    akSecret: $('#set-aksecret').value.trim(),
  });
  if (!r.ok) {
    out.className = 'hint err';
    out.textContent = r.needAk ? '需先填写上方 AccessKey' : r.error;
    return;
  }
  const cur = r.currency === 'CNY' ? '¥' : r.currency + ' ';
  out.className = 'hint';
  out.textContent = `可用 ${cur}${r.available}（现金 ${cur}${r.cash || '-'}）`;
}

// 按当前 Provider 显示/隐藏余额区与 AccessKey 字段：
// DeepSeek → 用 API Key 查余额，隐藏 AccessKey；阿里云/百炼 → 用 AccessKey 查；其他 → 整个隐藏
function updateBalanceUI() {
  const pid = SettingsCore.getActiveSettingsProviderId();
  const provider = (state.settings.providers || []).find(p => p.id === pid);
  // 优先看输入框当前值：用户填了一半还没保存，显示也应即时反应
  const baseUrl = ($('#set-baseurl').value || ((provider && provider.baseUrl) || ''));
  const section = $('#balance-section');
  const akFields = $('#balance-aliyun-fields');
  const out = $('#balance-result');
  // 「查不查得了官方余额、走哪条路」= 一份真源 shared/balance-kind.js（这里不再是第二份 includes）：
  // 同一把尺还管着计量面板刷新查哪几家、主进程 balance:fetch 走哪条路、看板快照留谁。
  // 认不出的地址两边都假 → 整个余额区隐藏（当阿里云查会查回**全局那家**的余额，2026-12 事故）。
  const BK = (typeof SanchoBalanceKind !== 'undefined' && SanchoBalanceKind)
    || (typeof window !== 'undefined' && window.SanchoBalanceKind) || null;
  const kind = BK ? BK.balanceKindOf(baseUrl) : '';
  const isDeepSeek = kind === 'deepseek';
  const isAliyun = kind === 'aliyun';
  section.hidden = !(isDeepSeek || isAliyun);
  akFields.hidden = !isAliyun;
  // label 文本只改承载文案的 span，不动整行结构
  const textEl = $('#balance-label-text');
  if (textEl) textEl.textContent = isDeepSeek ? 'DeepSeek 账户余额（用 API Key 查询）' : '阿里云账户余额（用 AccessKey 查询）';
  out.className = 'hint';
  out.textContent = '';
}

/* ---------- 输入框内模型 pill 下拉（方向键可选） ----------
   2026-12 用户拍板「按服务商分组」：模型 id 只在**一家之内**唯一 —— deepseek-v3 在 DeepSeek 官方
   与阿里云百炼上都有，单价/限流/数据条款都不一样，光列模型名分不清发给谁。所以这一处下拉摆的是
   **全部服务商的模型**、按服务商分节，选一只模型 = 同时选定这一家（会话绑定随之写回）。
   「发给哪一家」不再有藏在会话菜单里的第二处设置：同一个动作、同一个地方、一眼看清。
   —— 原先那组「模型服务 / 跟随全局（某家）/ …」已整组撤掉（用户原话「这个功能放在这里不是好方法」
   「太乱了，开始我都找不到这个切换模型的功能在哪里」）。 */
let modelMenuItems = [];
let modelMenuActive = -1;
let modelMenuFetching = {}; // { pid: true }：这一家的模型清单正在拉
let modelMenuErrors = {}; // { pid: 文案 }：这一家拉清单失败的原因（只影响那一节，不静默吞掉）

function closeModelMenu() {
  $('#model-menu').hidden = true;
  modelMenuItems = [];
  modelMenuActive = -1;
  updateModelCaret(false);
}

function openModelMenu() {
  const menu = $('#model-menu');
  if (!menu) return;
  if (!menu.hidden) {
    closeModelMenu();
    return;
  }
  closeModeMenu(); // 两个下拉互斥（模式下拉在左、模型下拉在右，同时开着会叠在一起）
  const provs = (state.settings && state.settings.providers) || [];
  // 「一家都没有」与「只有没填完的空壳」是同一个处境（都没得选）→ 同一句话，别让用户对着空菜单猜
  if (!provs.some((p) => !isBlankProviderShell(p))) {
    // 同 send() 的口径（2026-12）：不弹设置大窗，就地说话（模型 pill 点击与发送共用这条路）
    showComposerWarn('⚠ 还没有可用的模型服务 —— 点侧栏齿轮（API 设置）添加一家后再选模型。');
    return;
  }
  $('#model-menu-filter').value = '';
  modelMenuShowNonChat = {}; // 非对话模型的展开状态每次开菜单重来（上次为了找一只展开的，不该一直摊着）
  renderModelMenuList();
  // 菜单右缘对齐 pill 右缘：箭头在 pill 里，菜单必须正好从箭头正上方弹出，
  // 否则箭头指着的位置和菜单出现的位置错开，观感=箭头位置怪
  const pillRect = $('#composer-model').getBoundingClientRect();
  const rowRect = $('#composer-row').getBoundingClientRect();
  menu.style.right = Math.max(0, Math.round(rowRect.right - pillRect.right)) + 'px';
  menu.hidden = false;
  updateModelCaret(true);
  $('#model-menu-filter').focus(); // 打开即可输入过滤
  /* 缺清单的那几家就地拉：菜单本身不等网络 —— 先摆缓存/已知模型，回来再重画。
     配不全（缺 Base URL 或 Key）的那家不去撞 401，那一节照实写「还没配全」。 */
  const todo = provs.filter((p) => p && !modelMenuFetching[p.id]
    && !Array.isArray(state.providerModels[p.id]) && p.baseUrl && providerHasKey(p));
  if (todo.length) {
    todo.forEach((p) => { modelMenuFetching[p.id] = true; delete modelMenuErrors[p.id]; });
    renderModelMenuList(); // 立刻显示「获取模型列表…」
    todo.forEach((p) => {
      window.api.fetchModels({ providerId: p.id }).then((r) => {
        modelMenuFetching[p.id] = false;
        if (r && r.ok) state.providerModels[p.id] = r.models || [];
        else modelMenuErrors[p.id] = (r && r.error) || '未知原因';
        if (!$('#model-menu').hidden) renderModelMenuList();
      }).catch((e) => {
        modelMenuFetching[p.id] = false;
        modelMenuErrors[p.id] = (e && e.message) || '请求失败';
        if (!$('#model-menu').hidden) renderModelMenuList();
      });
    });
  }
}

/* 菜单底栏那一行副信息：服务商全称 · 上下文 · 单价（元/百万 tokens）。
   真能区分同名模型（两家的 deepseek-v3）的不是名字而是「这次花的谁的钱、窗口多大」——
   只放在悬停提示里等于藏起来（触屏摸不到、也不常驻）。 */
function modelMenuFoot(p, id) {
  const foot = $('#model-menu-foot');
  if (!foot) return;
  if (!id) { foot.textContent = ''; return; }
  const bits = [p ? providerLabel(p) + ' · ' + id : String(id)];
  const ctx = (typeof ContextGuard !== 'undefined' && ContextGuard && ContextGuard.contextWindowFor)
    ? ContextGuard.contextWindowFor(id) : 0;
  if (ctx) bits.push('上下文 ' + (ctx >= 1000 ? Math.round(ctx / 1000) + 'K' : String(ctx)));
  const hit = priceHit(id, p ? String(p.id) : undefined);
  const pr = hit && hit.price;
  if (pr) {
    const cur = (!pr.currency || pr.currency === 'CNY') ? '¥' : String(pr.currency) + ' ';
    bits.push(cur + (pr.input == null ? '-' : pr.input) + ' / ' + cur + (pr.output == null ? '-' : pr.output)
      + ' 每百万 tokens（入/出）');
  } else {
    bits.push('价目表里没有它 —— 用量照记，费用算不出');
  }
  foot.textContent = bits.join(' · ');
}

/* ---------- 模型下拉的三条降噪（2026-12 用户报障「千问的模型太多了，这里我要翻一大半才能找到我要的模型」）----------
   /models 返回的是接口的**全量**清单：用户配一家阿里云百炼，回来的是几百只 —— 千问全系 + 万相（图像/视频）
   + cosyvoice/sambert（语音）+ embedding/rerank + 它代卖的第三方（xiaomi/*、vanchin/*、z image turbo…），
   按字母序一铺，能用的那几只被埋在最底下。三条改动，各自对应一种「找不到」：
   ① **最近用过**置顶（RECENT_MODEL_MAX 条，settings.recentModels 里记，pickModel 写入）——
      「我要的那只」多半就是上一两次用过的那只，不该靠翻列表找；
   ② **非对话模型折起来**：主列表只摆能对话的，其余收进组末尾一行「还有 N 只非对话模型 · 点开」。
      判定用的是 shared/router.js 的 isChatModel（**同一把尺**，不在这里另写一份索引）；
      折叠而不是删除：那把尺是子串匹配，会误伤 gpt-4o-audio-preview 这类名字像语音的真对话模型，
      而且用户偶尔就是要手动选一只（比如故意点一只 embedding 看它报错）→ 点开就在；
   ③ 过滤框一有字就**不看折叠**（命中即列出）—— 那时候用户是在找东西，不该再多点一次展开。 */
const RECENT_MODEL_MAX = 5;
let modelMenuShowNonChat = {}; // { pid: true }：这一组的非对话模型已展开（每次开菜单重来，不留跨次记忆）

// 记着的「最近用过」：只要带 pid + id 的条目（老库没这个字段 = 空数组，零迁移）
function recentModelList() {
  const arr = (state.settings && Array.isArray(state.settings.recentModels)) ? state.settings.recentModels : [];
  return arr.filter((r) => r && r.pid && r.id);
}

// 记一笔「刚用了这只」：最近的在最前、同一只不重复、封顶 RECENT_MODEL_MAX 条
function noteRecentModel(pid, id) {
  if (!state.settings || !pid || !id) return;
  const rest = recentModelList()
    .filter((r) => !(String(r.pid) === String(pid) && String(r.id) === String(id)));
  rest.unshift({ pid: String(pid), id: String(id) });
  state.settings.recentModels = rest.slice(0, RECENT_MODEL_MAX);
}

// 这只模型能不能对话：认 router.js 那一把尺（热加载途中模块没了 → 一律当能对话：宁可多列，
// 不许把能用的藏进折叠里）。取模块的口径同 providerLabel：先认裸全局（index.html 里那条 <script>
// 建的就是它，单测沙箱也只喂裸全局），再回落 window 上那份。
function isChatModelId(id) {
  const R = (typeof SanchoRouter !== 'undefined' && SanchoRouter)
    || ((typeof window !== 'undefined' && window.SanchoRouter) || null);
  if (!R || typeof R.isChatModel !== 'function') return true;
  return R.isChatModel(id);
}

/* 这只模型是不是生成类（2026-12 批次 A：图片/视频生成）。
   取模块的口径同 isChatModelId（先认裸全局、再回落 window），拿不到模块一律当「不是生成类」
   —— 回落方向是**老行为**（走对话），绝不因为模块加载失败把请求发去另一条通道。 */
function genKindOf(id) {
  const R = (typeof SanchoRouter !== 'undefined' && SanchoRouter)
    || ((typeof window !== 'undefined' && window.SanchoRouter) || null);
  if (!R || typeof R.genKindOf !== 'function') return '';
  return R.genKindOf(id) || '';
}

/* ---------- 生成选项：尺寸 / 张数（2026-12 批次 B） ----------
   为什么摆这个入口：gen-protocol.buildBody 从批次 A 起就支持 n / size，但渲染层从来没递过 ——
   用户想要 1024×1536 的竖图、或者一次出 2 张，产品里没地方选（只能改请求）。
   ⚠ 边界（如实写，不假装兼容）：尺寸/张数**由服务端说了算**，各家档位互不相同
   （dall-e-3 不收 n>1、gpt-image-1 的尺寸档与 dall-e 不同、阿里万相是 1024*1024 带星号那套）。
   所以这里只给「默认（不传，交给服务端）+ 三个常用档」，选到模型不支持的档位会直接 400，
   **服务端原文照显示在气泡里** —— 不猜、不静默改写用户的选择、也不假装全都支持。
   取值落 settings.genOpts（全局一份，不按会话/模型分：用户挑的是「我要多大的图」）。 */
const GEN_SIZES = [
  { v: '', label: '默认尺寸（不传，由模型决定）' },
  { v: '1024x1024', label: '1024×1024 · 方形' },
  { v: '1024x1536', label: '1024×1536 · 竖图' },
  { v: '1536x1024', label: '1536×1024 · 横图' },
];
const GEN_COUNTS = [1, 2, 4];
/* 读回时**逐个验档**：settings 是用户能手改的，脏值（size:'999x999' / n:9）一律回落默认 ——
   宁可用默认档，也不把一个谁都认不得的尺寸发给服务端。 */
function genOpts() {
  const g = (state.settings && state.settings.genOpts) || {};
  const size = GEN_SIZES.some((s) => s.v === String(g.size || '')) ? String(g.size || '') : '';
  const n = GEN_COUNTS.indexOf(Number(g.n)) >= 0 ? Number(g.n) : 1;
  return { size, n };
}
function genOptsLabel() {
  const o = genOpts();
  return (o.size ? o.size.replace('x', '×') : '默认尺寸') + ' · ' + o.n + ' 张';
}
/* 入口只在**图片模型**下摆（视频/对话下这个钮没有意义；视频那一档本来也还不支持） */
function updateGenPill() {
  const el = $('#composer-gen');
  if (!el) return;
  const isImg = genKindOf(activeModel()) === 'image';
  el.hidden = !isImg;
  if (!isImg) return;
  const label = genOptsLabel();
  el.innerHTML = `<span class="gen-label">${escapeHtml(label)}</span><span class="gen-caret">${ICON_CARET}</span>`;
  const tip = '生成选项：尺寸 / 张数。不同模型支持的档位不同，选到不支持的会由服务端报错';
  el.setAttribute('title', tip);
  el.setAttribute('aria-label', tip + ' · 当前 ' + label);
}
function closeGenMenu() {
  const menu = $('#gen-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  const btn = $('#composer-gen');
  if (btn) btn.setAttribute('aria-expanded', 'false');
  const caret = document.querySelector('#composer-gen .gen-caret');
  if (caret) caret.classList.remove('open');
}
function openGenMenu() {
  const menu = $('#gen-menu');
  if (!menu) return;
  if (!menu.hidden) { closeGenMenu(); return; }
  closeModelMenu(); // 三个下拉互斥（同 📎 菜单的口径）
  closeModeMenu();
  const cur = genOpts();
  menu.innerHTML = '';
  const head = (t) => {
    const h = document.createElement('div');
    h.className = 'gen-head';
    h.textContent = t;
    menu.appendChild(h);
  };
  const item = (label, on, pick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'gen-item' + (on ? ' selected' : '');
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.textContent = label;
    b.addEventListener('click', pick);
    menu.appendChild(b);
  };
  head('尺寸');
  for (const s of GEN_SIZES) item(s.label, s.v === cur.size, () => setGenOpt({ size: s.v }));
  head('张数');
  for (const n of GEN_COUNTS) item(n + ' 张' + (n > 1 ? '（部分模型只支持 1 张）' : ''), n === cur.n, () => setGenOpt({ n }));
  const tip = document.createElement('div');
  tip.className = 'gen-tip';
  tip.textContent = '档位由服务端说了算：选到模型不支持的直接报错，错误原文会显示在气泡里。';
  menu.appendChild(tip);
  menu.hidden = false;
  $('#composer-gen').setAttribute('aria-expanded', 'true');
  const caret = document.querySelector('#composer-gen .gen-caret');
  if (caret) caret.classList.add('open');
}
function setGenOpt(patch) {
  const next = Object.assign({}, genOpts(), patch || {});
  state.settings.genOpts = { size: next.size, n: next.n };
  closeGenMenu();
  updateGenPill();
  try {
    const r = window.api.saveSettings(state.settings);
    if (r && typeof r.catch === 'function') r.catch(() => { /* 存不上：这次选择仍生效，下次重启回落默认 */ });
  } catch { /* 同左：不许因为落盘失败把入口点崩 */ }
}

/* ---------- 生成通道（2026-12 批次 A：图片生成） ----------
   为什么单独一条路：对话主干发的是 /chat/completions，生成模型在那边必然报错（见 router.js 那张
   筛子的头注）；而生成没有增量、没有 tool_calls，硬塞进流式状态机只会把它污染。于是发送口按
   router.genKindOf 分流，收尾走 genPending（requestId → 落到哪条消息），与流式那条互不干扰。
   仍然共用、不另造：state.streams 里那条 kind:'gen' 的登记（挡住重复发送、点亮线尾风车、
   切会话不串）、blobs 的 blobRef 取址（图不落 base64）、scheduleSave（落盘同一条路）。
   ⚠ 边界（如实写）：本批次只做 OpenAI 兼容的 /images/generations（同步请求-响应）；
   图生图、视频、以及 DashScope 那套「提交 → 轮询」还没做（视频那一档当场明说，不假装发出去）。 */
const genPending = new Map(); // requestId -> { sessionId, messageId }

/* 图片 part → 缩略图节点：用户附件与生成结果**共用这一份**（取址、宽图自适应、尺寸预设、失败占位）。
   两条路各写一遍的话，生成出来的图会缺用户附件早就有的那几样（尺寸预设、失败占位、宽图判定）。 */
function makeImagePartNode(part) {
  const src = displaySrcOfPart(part);
  const br = part.blobRef;
  // 宽图自适应（2026-12）：UI 截图这类横条图（宽高比 ≥ 2.5）压进 220px 缩略图后小字全糊。
  const wide = !!(br && br.w > 0 && br.h > 0 && br.w / br.h >= 2.5);
  const size = thumbDisplaySize(br, wide); // 显示尺寸建节点时定死（首开闪动修，见 thumbDisplaySize 头注）
  if (!src) return makeImgMissing(part, size); // 引用畸形：直接占位，不塞进 src
  const img = document.createElement('img');
  img.className = 'thumb';
  if (wide) img.classList.add('is-wide');
  if (size) { img.style.width = Math.round(size.w) + 'px'; img.style.height = Math.round(size.h) + 'px'; }
  img.src = src;
  img.alt = '图片';
  onImgError(img, part);
  return img;
}

/* 生成结果挂在 assistant 消息的 msg.images 上，**绝不进 msg.content**：content 是模型说的话，
   混进去就会随「复制全文」被复制走、进历史、下轮被当正文喂回模型（与 toolRound 播报同一条纪律，
   见 CODEMAP 陷阱 84）。部分失败（几张成了几张没成）用 msg.genNote 如实说，不假装全成。 */
function appendGenImages(bubble, msg) {
  const list = Array.isArray(msg.images) ? msg.images : [];
  if (list.length) {
    const box = document.createElement('div');
    box.className = 'gen-images';
    for (const part of list) box.appendChild(makeImagePartNode(part));
    bubble.appendChild(box);
  }
  if (msg.genNote) {
    const note = document.createElement('div');
    note.className = 'gen-note';
    note.textContent = msg.genNote;
    bubble.appendChild(note);
  }
}

/* 生成类模型的发送分流（beginStream 开头调它）。kind 来自 router.genKindOf：
   'image' 走主进程 gen-service；'video' **这一版还不支持** —— 当场把话说清，不假装发出去
   （陷阱 66：给用户看的解释不能比机制说得更宽）。 */
function beginGen(sess, aiMsgId, model, kind) {
  const msg = sess.messages.find((m) => m.id === aiMsgId);
  if (kind !== 'image') {
    if (msg) msg.error = '视频生成这一版还不支持（目前只接了图片生成）—— 换一只图片模型或对话模型再发。';
    renderMessages();
    scheduleSave(sess);
    return;
  }
  const idx = sess.messages.findIndex((m) => m.id === aiMsgId);
  // 提示词 = 最后一条 user 消息的正文（生成的输入不是整个会话）。带参考图 = 图生图，这一版不支持：
  // 判据递到主进程、由它明说（这里不猜、也不静默把图丢掉就发）。
  let lastUser = null;
  for (let i = idx - 1; i >= 0; i--) {
    const m = sess.messages[i];
    if (m && m.role === 'user') { lastUser = m; break; }
  }
  const requestId = uid();
  const go = genOpts(); // 尺寸/张数（批次 B）：默认档 = 不传，交给服务端自己的默认
  if (msg) msg.genReq = { size: go.size, n: go.n }; // 记在消息上：事后看得见这轮要的多大、几张
  addStream({
    requestId, sessionId: sess.id, messageId: aiMsgId, kind: 'gen', phase: 'gen',
    model, buf: '', shown: '', thinkBuf: '', thinkShown: '', dirty: false,
    startTs: 0, lastTs: 0, lastReleaseAt: 0, starveShown: false,
  });
  genPending.set(requestId, { sessionId: sess.id, messageId: aiMsgId });
  setSendMode('stop');
  syncComposerLine(); // 线尾风车当场亮（与 beginStream 同一时刻）
  renderSidebar();
  if (typeof window.api.genStart !== 'function') { // 老预加载（热更途中/测试桩）：明说，不静默空转
    finalizeGen({ requestId, aborted: false, error: '当前预加载脚本没有生成通道（gen:start）—— 重启应用后再试。' }, true);
    return;
  }
  window.api.genStart({
    requestId,
    sessionId: sess.id,
    messageId: aiMsgId,
    providerId: (sessionProvider(sess) || {}).id || '', // 会话绑定优先，空 = 主进程回落全局激活项
    model,
    prompt: lastUser ? firstText(lastUser) : '',
    hasImage: !!(lastUser && userParts(lastUser).some((p) => p && p.type === 'image_url')),
    // 空串 = 不传（buildBody 只发有值的字段）；n 恒为正整数（genOpts 已验过档）
    size: go.size,
    n: go.n,
  });
}

/* 生成收尾（gen:done / gen:error / 用户点停止 三条路共用一处）。
   ⚠ 与 finalizeStream 分开：那边会把 st.buf 写进 msg.content、还要配平工具轮 usage ——
   生成这一轮没有正文、没有工具轮，硬走那条路等于往正文里塞空气。 */
function finalizeGen(payload, isError) {
  const p = payload || {};
  const info = genPending.get(p.requestId);
  if (!info) return; // 已本地收尾过（点停止后主进程又推来 aborted 那一档）：不重复落盘
  genPending.delete(p.requestId);
  const st = state.streamsById.get(p.requestId);
  const wasActive = info.sessionId === activeSessionId();
  const sess = state.sessions.find((x) => x.id === info.sessionId);
  const msg = sess && sess.messages.find((m) => m.id === info.messageId);
  if (msg) {
    if (isError) {
      // 用户点停止：走「已手动停止」那一行（msg.stopped），不叠一条红色报错 —— 他自己按的
      if (p.aborted) msg.stopped = true;
      else msg.error = p.error || '生成失败';
    } else {
      msg.images = (Array.isArray(p.images) ? p.images : [])
        .filter((it) => it && it.blobRef)
        .map((it) => ({ type: 'image_url', blobRef: it.blobRef, name: it.name || '生成图片' }));
      if (Array.isArray(p.partial) && p.partial.length) msg.genNote = '有 ' + p.partial.length + ' 张没落盘：' + p.partial.join('；');
      msg.model = p.model || (st && st.model) || '';
      msg.modelInferred = false; // 模型名是服务端回填的（与 chat:done 的盖章口径一致）
      if (p.usage) msg.usage = p.usage;
    }
  }
  if (st) removeStream(st);
  if (wasActive) { setSendMode('send'); syncComposerLine(); }
  if (sess && msg) { repaintFinishedMessage(sess, msg); scheduleSave(sess); }
  renderSidebar();
}

// 生成中点火风车：abort 主进程那条 fetch + **当场**本地收尾（与 chat 侧 stopSend 同一条纪律：
// 不等主进程回话 —— 它可能正好处在「请求已发出、响应还没回」的空档，等了就是「点了没反应」）
function stopGenStream(st) {
  try { window.api.genStop(st.requestId); } catch { /* 主进程取不到活实例：本地照样收尾 */ }
  finalizeGen({ requestId: st.requestId, aborted: true }, true);
}

/* 空壳条目：点了 ＋「添加模型服务」却**什么都没填**（没地址、没钥匙、没模型）。
   这类条目在下拉里只会长成一节「未填写 Base URL」+「还没配全（缺 Base URL 或 API Key）——
   到设置里补上」，用户认不出那是谁（2026-12 报障原话：「这两个是什么」）。
   处置 = 模型菜单里不摆它（设置里那一条还在 —— 不替用户删条目，他要删自己点 🗑）；
   半配的（有地址缺钥匙）照旧摆出来，那才是「补一步就好」的真问题。 */
function isBlankProviderShell(p) {
  if (!p || typeof p !== 'object') return true;
  return !String(p.baseUrl || '').trim() && !String(p.model || '').trim()
    && !p.apiKey && !p.hasApiKey;
}

// 组末尾那一行「还有 N 只非对话模型 · 点开」：不是菜单项（不进 modelMenuItems，键盘 ↑↓ 不落在它上面）
function modelMenuToggleRow(p, n, open) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'pick-more' + (open ? ' open' : '');
  b.textContent = open ? `收起这 ${n} 只非对话模型`
    : `还有 ${n} 只非对话模型（图片/语音/向量…）· 点开`;
  b.addEventListener('click', (e) => {
    // 别让 document 那层「点空白关菜单」把它当空白：这一下会重画整份列表，
    // 点击目标已经从树上摘掉了，冒泡上去时 e.target.closest('#model-menu') 会得 null → 菜单自己关掉。
    if (e && e.stopPropagation) e.stopPropagation();
    if (open) delete modelMenuShowNonChat[p.id];
    else modelMenuShowNonChat[p.id] = true;
    renderModelMenuList();
  });
  return b;
}

// 下拉列表：按服务商分组的全量模型；输入文字过滤（命中模型 id 或服务商名都算）
function renderModelMenuList() {
  const list = $('#model-menu-list');
  list.innerHTML = '';
  modelMenuItems = [];
  const cur = activeModel();
  const prov = sessionProvider(activeSession());
  const curPid = prov ? String(prov.id) : '';
  const filter = ($('#model-menu-filter').value || '').trim().toLowerCase();
  const provs = (state.settings && state.settings.providers) || [];

  // 每家的清单先算好：「最近用过」那段也要按它核对（换过服务商/清单里没有的条目静默不列，不留悬空项）
  const sections = [];
  provs.forEach((p) => {
    if (!p) return;
    if (isBlankProviderShell(p)) return; // 空壳不摆（见 isBlankProviderShell 头注）
    // 这一节的清单 = 拉回来的全量 + 这一家当前记着的那只（可能是手填的、/models 不返回的别名）
    const ids = Array.isArray(state.providerModels[p.id]) ? state.providerModels[p.id].slice() : [];
    if (p.model && ids.indexOf(p.model) < 0) ids.unshift(p.model);
    sections.push({ p, pname: providerLabel(p, provs), ids });
  });

  let selectedBtn = null;
  const addItem = (p, pname, id, withPname) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mini-item';
    const note = modelNote(id, p.id);
    // 「最近用过」那一段没有服务商分组标题压着 → 每条自己挂服务商名（同名不同家要分得清）
    b.innerHTML = `<span class="pick-name">${escapeHtml(prettyModel(id))}</span>` +
      (withPname ? `<span class="pick-note">${escapeHtml(pname)}</span>`
        : (note ? `<span class="pick-note">${escapeHtml(note)}</span>` : ''));
    b.dataset.id = id;
    b.dataset.pid = String(p.id);
    // 同名模型（两家的 deepseek-v3）靠 aria-label 里的服务商名 + 完整 id 区分
    b.setAttribute('aria-label', pname + ' · ' + id);
    // 同名同家可能出现两次（最近用过置顶一次、分组里一次）：键盘起始位取**靠前**那一条，
    // 这样开菜单时视口停在最上面那段（置顶区），而不是留着不动滚到下面去
    if (String(p.id) === curPid && id === cur) { b.classList.add('selected'); if (!selectedBtn) selectedBtn = b; }
    b.addEventListener('click', () => pickModel(id, p.id));
    b.addEventListener('mouseenter', () => modelMenuFoot(p, id));
    b.addEventListener('focus', () => modelMenuFoot(p, id));
    list.appendChild(b);
    modelMenuItems.push(b);
  };
  const addHead = (text) => {
    const head = document.createElement('div'); // 标题不可点（它只是限定词，不是菜单项）
    head.className = 'pick-group';
    head.textContent = text;
    list.appendChild(head);
  };

  let hitAny = false;
  // ① 最近用过置顶（过滤框有字时不摆：那时用户是在搜别的东西，置顶区只会挡路）
  if (!filter) {
    const recent = [];
    recentModelList().forEach((r) => {
      const sec = sections.find((s) => String(s.p.id) === String(r.pid));
      if (sec && sec.ids.indexOf(r.id) >= 0) recent.push({ sec, id: r.id });
    });
    if (recent.length) {
      hitAny = true;
      addHead('最近用过');
      recent.forEach(({ sec, id }) => addItem(sec.p, sec.pname, id, true));
    }
  }

  // ② 按服务商分节（非对话模型折在每节末尾）
  sections.forEach(({ p, pname, ids }) => {
    const provHit = !!filter && pname.toLowerCase().includes(filter);
    const shown = (filter && !provHit) ? ids.filter((id) => String(id).toLowerCase().includes(filter)) : ids;
    if (filter && !provHit && !shown.length) return; // 这一节整节被过滤掉（不留空标题）
    hitAny = true;
    addHead(pname);
    if (!shown.length) {
      const note = document.createElement('div');
      note.className = 'pick-empty';
      note.textContent = modelMenuFetching[p.id] ? '获取模型列表…'
        : modelMenuErrors[p.id] ? '获取失败：' + modelMenuErrors[p.id] + '（可到设置里检查配置，或手动填模型名）'
        : (!p.baseUrl || !providerHasKey(p)) ? '还没配全（缺 Base URL 或 API Key）—— 到设置里补上'
        : '还没有模型 —— 到设置里点「获取列表」';
      list.appendChild(note);
      return;
    }
    // 主列表 = 能对话的 + 当前选中的那只（正在用的东西不许藏起来，哪怕它是非对话模型）
    const selId = String(p.id) === curPid ? cur : '';
    const main = [];
    const others = [];
    shown.forEach((id) => { ((id === selId || isChatModelId(id)) ? main : others).push(id); });
    main.forEach((id) => addItem(p, pname, id, false));
    if (!others.length) return;
    const open = !!filter || modelMenuShowNonChat[p.id] === true; // 过滤中一律摊开（命中即见）
    if (open) others.forEach((id) => addItem(p, pname, id, false));
    if (!filter) list.appendChild(modelMenuToggleRow(p, others.length, open));
  });

  if (!hitAny) list.innerHTML = '<div class="pick-empty">无匹配模型</div>';
  const selIdx = selectedBtn ? modelMenuItems.indexOf(selectedBtn) : -1; // 键盘起始位 = 当前选中那只
  modelMenuActive = selIdx >= 0 ? selIdx : 0;
  paintModelMenuActive(); // 底栏那一行也由它同步（打开就说当前选中那只，无项时清空）
}

function paintModelMenuActive() {
  modelMenuItems.forEach((b, i) => b.classList.toggle('active', i === modelMenuActive));
  const b = modelMenuItems[modelMenuActive];
  if (b) b.scrollIntoView({ block: 'nearest' });
  const provs = (state.settings && state.settings.providers) || [];
  modelMenuFoot(b ? provs.find((x) => x && String(x.id) === b.dataset.pid) : null, b ? b.dataset.id : '');
}

/* 选中一只模型 = 同时选定它属于哪一家服务商（「模型服务」不再有第二处设置）。
   · 模型记在这一家自己头上（p.model）—— 切走再回来各自记得；不这样，绑定的会话会拿着 A 的
     模型名去发 B（轻则 400，重则静默换个同名的便宜模型 = 串号）；
   · 选的就是全局激活那一家 → 不写会话绑定（等同跟随全局，老会话零迁移，行为逐字节同旧）；
   · 选的是另一家 → sess.providerId 钉死这一条会话。下一条消息才生效：在途的流用发起时锁定的
     那一家收尾，账与价目键仍记它发起时那一家（见 send() 的 reqProviderId）；
   · 允许选到「配了一半」的那一家（用户可能正要去设置里填），但当场把话说清 —— 不静默等发送时才发现。 */
async function pickModel(id, pid) {
  const sess = activeSession();
  const provs = (state.settings && state.settings.providers) || [];
  const p = provs.find((x) => x && String(x.id) === String(pid)) || sessionProvider(sess);
  if (!p) return;
  p.model = id;
  const activeId = String((state.settings && state.settings.activeProviderId) || '');
  const isGlobal = String(p.id) === activeId;
  if (isGlobal) state.settings.model = id; // 全局那份只在选的就是全局激活那家时同步（老行为）
  /* 会话绑定**先**落地、再刷钮（顺序有讲究）：钮上的服务商名读的就是 sessionProvider(sess)，
     先刷后绑会印出上一家的名字（正是「点了 B 家、钮上还写着 A 家」那种残影）——单测里
     这条顺序是被「点完立刻读 model-provider」的断言钉住的。 */
  if (sess) {
    if (isGlobal) {
      if (sess.providerId !== undefined) { delete sess.providerId; scheduleSave(sess); } // 收回绑定：不留空串
    } else if (sess.providerId !== p.id) {
      sess.providerId = p.id;
      scheduleSave(sess); // 只动这一条会话：save-one，不整库
    }
  }
  noteRecentModel(p.id, id); // 「最近用过」置顶（模型下拉顶部那一节）—— 随这份 settings 一起落盘
  await window.api.saveSettings(state.settings);
  updateComposerModel();
  closeModelMenu();
  const cur = sessionProvider(sess);
  if (cur && (!cur.baseUrl || !providerHasKey(cur))) {
    showComposerWarn(`⚠ 「${providerLabel(cur)}」还没配全（缺 Base URL 或 API Key）—— 先在设置里补上，不然这条会话发不出去。`);
  } else {
    clearComposerWarn();
  }
  $('#composer-model').focus();
}

// 「这个模型服务配过密钥了吗」——渲染层不再持有明文（隐私批次 8，见 ipc.js 的 maskSecrets），
// 所以判据是 hasApiKey 布尔；本会话里刚手填、还没保存的那份也算（syncFieldsToProvider 会补上标记）。
// ⚠ 发送前那道闸门必须用它，不能直接看 p.apiKey：那个字段在渲染层恒为空串，
//   照旧写 `!provider.apiKey` 会把**每一次发送**都拦成「请先去设置里填 Key」—— 这是补丁引入的真回归，
//   只有跑起真实界面才看得见（单测、文档守卫、语法检查全绿）。由 e2e 的发送步骤守着。
function providerHasKey(p) {
  return !!p && (!!p.apiKey || p.hasApiKey === true);
}

async function send() {
  if (state.streaming) return;
  const text = $('#input').value.trim();
  if (!text && !state.attachments.length) return;

  const s = state.settings;
  // 权限清单（清单第 11 条）：联网被关掉时在**这里**先拦一次。主进程那道闸门才是权威
  // （渲染层不算可信），但只靠它的话，chat:start 的 {ok:false} 没人接 —— 用户看到的是
  // 「点了发送、什么也没发生」+ 一条永远停在「未完成 · 仍在接收」的空消息。
  // 拦在「建会话 / 清空输入框」之前：被拦下时不留下空会话，输入框里的字原样保留。
  if (s.permissions && s.permissions.network === false) {
    showComposerWarn('⚠ 权限清单里「联网请求」已关闭 —— 这一条没有发出去。要发就先到设置的「权限」里打开它。');
    return;
  }
  // 「这一条发给谁」= 会话绑定的服务商（绑定为空回落全局激活项，见 sessionProvider）。
  // 判据与请求走同一处取值 —— 前置闸门说 A 家的 Key 齐了、请求却发给 B 家，是最难查的一类串线。
  const provider = sessionProvider(activeSession());
  if (!provider || !provider.baseUrl || !providerHasKey(provider)) {
    // 「点发送弹设置」修复（2026-12 用户报）：配置**不完整**不再把人拽进设置大窗 ——
    // 就地黄条说清缺哪一样（与联网关闭/单轮超窗同一套说话方式），设置窗只从齿轮钮进。
    // 真没配过任何服务商的新用户：黄条同样指路，不再未经点击就弹一整面设置。
    const why = !provider ? '还没有可用的模型服务'
      : !provider.baseUrl ? '当前模型服务没填 Base URL'
      : '当前模型服务没保存 API Key';
    showComposerWarn(`⚠ ${why} —— 这一条没有发出去。点侧栏齿轮（API 设置）补全后再发。`);
    return;
  }
  if (!activeModel()) {
    // 缺模型：就地弹输入框上方的模型下拉让你选（拉取失败时内部会回落到设置窗并显示错误），
    // 不再直接把人拽进设置大窗——「点发送键跳出设置界面」的突兀体验就来自旧实现
    openModelMenu();
    return;
  }

  const parts = [];
  if (text) parts.push({ type: 'text', text });
  // ⚠ 不能写成 `await attachmentPartsFor(...)`：那会给「零附件」这条最常见的路径也插一个微任务，
  //    把「点发送 → 当场切到停止态 / 当场弹单轮超窗警告」这条**同步契约**推迟一拍 —— 微任务先跑完，
  //    调用方才接着执行，于是「点完立刻看 DOM」的调用方（e2e 有 5 条这样的断言）会看到旧画面。
  //    函数只在**真有转换需求**时才返回 Promise（见 attachmentPartsFor），这里按返回值形态分流。
  const attParts = attachmentPartsFor(isEphemeralContext());
  for (const a of (Array.isArray(attParts) ? attParts : await attParts)) parts.push(a);
  const userContent = parts.length === 1 && text ? text : parts;

  // 单轮超窗闸门（作业 1.5）：放在「建会话 / 清空输入框」之前——被拦下时不留下空会话，
  // 输入框与附件原样保留（不静默丢用户内容）。想让历史去腾地方也腾不出来：这一轮就是最新一轮。
  /* 阶段③硬闸门（数据安全的关键一处）：目标会话可能还是摘要行（messages 是占位 []）。
     不先取回正文，push 会把百轮历史覆盖成只剩这一轮 —— 最坏的静默丢内容。
     所以闸门放在**单轮闸门之前**（它要读真历史）。老库/草稿 loaded!==false →
     ensureLoaded 同步 resolve(true)，await 一个已决议 Promise 只让出一拍微任务，
     「点发送 → 当场切停止态」的同步契约对 DOM 的可见时序不变（e2e 的断言在事件循环下一拍读 DOM）。 */
  let sess = activeSession();
  if (!sess) {
    newChat();
    sess = state.draft;
  }
  if (!(await ensureLoaded(sess))) return;
  // ⚡ 自动选型已退役（2026-12）：模型就是你手选的那个，不再有人替你换。
  const useModel = activeModel();

  const gate = singleRoundGuard(userContent, useModel);
  if (!gate.ok) {
    showComposerWarn(`⚠ 这一条消息超出可用上下文（约 ${gate.est} tokens > 可用 ${gate.budget} tokens = 窗口 ${gate.limit} 的 90%，需为回复留空间），请拆分发送`);
    return;
  }
  clearComposerWarn();
  warnInsecureTransport(provider); // 明文 http 出网：每次运行、每条线路只提醒一次（隐私批次 5）

  if (state.draft) {
    state.sessions.push(state.draft);
    state.draft = null;
    state.activeId = sess.id;
  }

  const userMsg = { id: uid(), role: 'user', createdAt: Date.now(), content: userContent };
  const aiMsg = { id: uid(), role: 'assistant', createdAt: Date.now(), content: '', stopped: false, error: null };
  if (sess.title === '新对话') sess.title = makeTitle(userMsg);
  if (sess.titleAuto === undefined) sess.titleAuto = true; // 自动总结开关：手动重命名置 false 永久退出
  sess.messages.push(userMsg, aiMsg);
  sess.updatedAt = Date.now();

  state.attachments = [];
  renderAttachRow();
  $('#input').value = '';
  autoResize();
  setComposerOpen(false); // 发送后自动收回成线（用户拍板的终版口径）；流式中也保持线态（2026-12「思考时也变成线」），停止走线尾风车 .cl-stop，流收尾经重渲染摘风车

  renderSidebar();
  renderMessages(true); // 发送保位：提问留在原位（五修「立马到顶部太突兀」），不跳底也不置顶

  // model 显式带上闸门算过的那一个（同一把尺：闸门 / 截断 / 请求 / 记账都用 useModel）
  beginStream(sess, aiMsg.id, undefined, { model: useModel });
  // ⚠ 必须在 beginStream **之后**（2026-12 四修教训保留）：questionMid 挂在流上、
  //   吸顶条也读 streaming() —— beginStream 之前 state.streaming 是 null，挂上去全是死接线。
  anchorToRound(userMsg); // 五修：最小滚动兜底 + 挂吸顶条身份；答案由 followBottom 带着平滑下移
  scheduleSave(sess); // 新建/续写都只动这一条：save-one 对不存在的 id 会追加行（store.upsertSession），不必整库
}

/* 发送后的落点（2026-12 五修，用户「问题立马就到页面顶部，看着有点突兀」+「长答案时提问
   别滚出屏幕上缘」）：不再把提问钉到顶部 —— 发送那一拍只做**最小滚动**（提问被输入条遮住
   下半截才补到完整可见，否则一像素不动）；答案在下方生长，followBottom 每帧指数趋近底部，
   提问随内容从底部缓缓升到顶部；即将滚出上缘时收成一行吸顶条（maintainStickyQuestion）。
   旧「置顶 + 垫片」三件（maintainAnchor/reserveAnchorRoom/maintainSpacer）随本批退役。 */
function anchorToRound(userMsg) {
  const st = state.streaming;
  if (st) {
    st.questionMid = userMsg.id;
    st.questionAnchorMid = userMsg.id; // 常驻副本：yieldFollow 交权清 questionMid 后，resumeFollow 靠它接回吸顶条身份
    st.questionText = firstText(userMsg).replace(/\s+/g, ' ').trim().slice(0, 120) || '（图片提问）';
  }
  ensureQuestionVisible(userMsg.id);
}

// 发起一次流式请求：history 截止到指定助手消息之前
// 上下文护栏：按「模型窗口」估算 tokens，超限时自动截断最旧轮次。
// 2026-11-21 拆 app.js 第一刀：估算/窗口/裁剪/闸门/校准的**实现**搬进 context-guard.js（UMD，
// 同 TableRepair 先例），这里只留三样：① 顶层别名（本文件与 vm 沙箱测试的调用形状一字不改）；
// ② 三个要读渲染层状态的接线函数（effectiveSystemPrompt / fixedOverheadTokens / estimateCtxTokens
// 的固定开销经 configure 回调喂给模块 —— 真源仍在这里，不造第二把尺）；③ ctxCalibration 的
// 读写代理（存放收编进模块，finalizeStream 的公式走 ContextGuard.calibrate）。
// 估算三处修正（超窗事故根因，注释随实现搬进 context-guard.js）：
//  ① 窗口按模型取，不再所有模型共用 128K  ② 中文 ≈1 token/字、图片按 base64 体积
//  ③ 计入 tools schema / systemPrompt / tool_calls / tool_results，并用真实 prompt_tokens 校准
// ⚠ 别名必须挂 globalThis：顶层 const 是词法绑定，vm 沙箱测试靠 ctx[fn] 取函数（函数声明才挂全局），
// 解构成 const 会让十几个测试入口静默取不到。挂全局后浏览器与沙箱两侧形状都与拆分前一致。
Object.assign(globalThis, {
  parseContextWindow: ContextGuard.parseContextWindow,
  contextWindowFor: ContextGuard.contextWindowFor,
  estimateTextTokens: ContextGuard.estimateTextTokens,
  imageBytesOf: ContextGuard.imageBytesOf,
  estimateImageTokens: ContextGuard.estimateImageTokens,
  estimateTokens: ContextGuard.estimateTokens,
  estimateMessageTokens: ContextGuard.estimateMessageTokens,
  ctxBudget: ContextGuard.ctxBudget,
  trimmedMessagesOf: ContextGuard.trimmedMessagesOf,
  singleRoundGuard: ContextGuard.singleRoundGuard,
  truncateHistory: ContextGuard.truncateHistory,
});
// 常量仍走顶层 const（测试经 vm.runInContext 读词法绑定，与拆分前同形）
const DEFAULT_CONTEXT_LIMIT = ContextGuard.DEFAULT_CONTEXT_LIMIT;
const MIN_KEEP_ROUNDS = ContextGuard.MIN_KEEP_ROUNDS;
const CONTEXT_WINDOWS = ContextGuard.CONTEXT_WINDOWS;
const CTX_WINDOW_MIN = ContextGuard.CTX_WINDOW_MIN;
const CTX_WINDOW_MAX = ContextGuard.CTX_WINDOW_MAX;
// 校准系数：住在 ContextGuard 里（唯一存放处）。这对顶层访问器让「读 ctxCalibration / 写
// ctxCalibration = x」的老写法（本文件 + vm 沙箱测试 + route-audit）继续成立，读写的都是同一份。
function getCtxCalibration() { return ContextGuard.getCalibration(); }
function setCtxCalibration(v) { ContextGuard.setCalibration(v); }
Object.defineProperty(globalThis, 'ctxCalibration', {
  configurable: true,
  get: getCtxCalibration,
  set: setCtxCalibration,
});

// 系统提示词**只有一个出口**（批次 30）：设置页那格（全局 = 角色设定）+ 本会话那一格（本任务要求）。
// 拼接规则就一条、且只写在这里：全局在前、空行分隔、本会话在后；两份都空则 undefined（请求里不带这个字段）。
// 为什么必须同源：「估算用的那份」与「真发出去的那份」若各拼一次，就成了「预算按 A 算、请求发的是 B」
// —— 那正是 P0.5-3 口径分叉的形状（路由与截断会对同一轮给出两个答案）。
// 估算那一侧没有「哪条会话」这个入参，所以按**当前会话**算：发送路径上 activeSession() 就是即将发出的
// 那一条（send() 里草稿转正是 push 同一个对象，估算与发送看的是同一条，不会错位）。
function effectiveSystemPrompt(sess) {
  const g = (state.settings && state.settings.systemPrompt) || '';
  const p = (sess && sess.systemPrompt) || '';
  if (!g) return p || undefined;
  if (!p) return g;
  return g + '\n\n' + p;
}

// 每次请求都带的固定开销：系统提示 + 工具 schema（原来全漏算）+ 会话结构开销。
// 截断与单轮闸门必须用同一个口径，否则两边对「这一轮塞不塞得下」的判断会打架。
// 它留在 app.js（要读 state / activeSession / TOOLS），经 configure 喂给 ContextGuard ——
// 模块里的 estimateCtxTokens 用的就是这一份，不另拼第二份（P0.5-3 的口径分叉禁忌）。
// 会话模式（2026-12）：聊天模式不带 tools 字段 → schema 那笔开销也不该算进来，
// 否则「预算按带工具算、请求发的是不带」又是口径分叉（与 beginStream 的 tools 判据同一份 sessionMode）。
function fixedOverheadTokens() {
  const toolsCost = sessionMode(activeSession()) === 'chat' ? 0 : estimateTextTokens(JSON.stringify(TOOLS));
  return estimateTextTokens(effectiveSystemPrompt(activeSession()) || '') + toolsCost + 16;
}

// 接线：模块的估算/窗口经这两个回调读渲染层真源。estimateCtxTokens 也走别名（三处估算的唯一入口
// 仍是同一个函数，只是实现住在 context-guard.js）。ctxBudget / trimmedMessagesOf / singleRoundGuard /
// truncateHistory 的实现与纪律注释都在模块里，这里不再重复。
ContextGuard.configure({
  fixedOverhead: fixedOverheadTokens,
  contextOverride: () => state.settings && state.settings.contextWindow,
});
globalThis.estimateCtxTokens = ContextGuard.estimateCtxTokens; // 同上：沙箱测试经 ctx[fn] 取

/* 「本轮真会发出去的那份消息」一族（2026-11-21 拆 app.js 第四刀）：实现住在 route-wire.js
   （UMD，index.html 里在 app.js 之前加载）。别名挂 globalThis（陷阱 93）；两个估算函数要读
   渲染层的固定开销与轮次裁剪，经 configure 喂真源 —— estimateCtxTokens / trimmedMessagesOf
   仍是同一个函数（实现住在 context-guard.js），不造第二把尺（P0.5-3 的口径分叉禁忌）。 */
Object.assign(globalThis, {
  textOfContent: RouteWire.textOfContent,
  wireHistoryOf: RouteWire.wireHistoryOf,
  routeMessagesOf: RouteWire.routeMessagesOf,
  routeMessagesFor: RouteWire.routeMessagesFor,
  routeEstTokens: RouteWire.routeEstTokens,
  routeEstTokensFull: RouteWire.routeEstTokensFull,
});
RouteWire.configure({
  estimateCtxTokens: ContextGuard.estimateCtxTokens,
  trimmedMessagesOf: ContextGuard.trimmedMessagesOf,
  // 组消息出口走别名层（不直呼模块内实现）：vm 沙箱测试靠换全局绑定钉 prefix 传递（组 2b）
  routeMessagesFor: (h, c, p) => routeMessagesFor(h, c, p),
});

// 继续生成：length 截断/手动停止后从断点续写，追加到同一条消息
function continueGeneration(aiMsgId) {
  const sess = activeSession();
  if (!sess || state.streaming) return;
  const msg = sess.messages.find((m) => m.id === aiMsgId);
  if (!msg) return;
  msg.truncated = false;
  msg.stopped = false;
  renderMessages();
  // 续写：⚡ 选型已退役（2026-12），直接用手选模型；模式跟着会话走（beginStream 里读）
  beginStream(sess, aiMsgId, msg.content || '', undefined);
}

// opts.model —— 本轮实际使用的模型（用户手选；⚡ 自动选型 2026-12 已退役）。
//   模型一换窗口就换：截断 / 超窗提示 / 请求 / 记账四处必须同一个值，
//   所以这里定一次 useModel，下面一路用它，别再各自去调 activeModel()（那样中途切模型会串账）。
function beginStream(sess, aiMsgId, prefix, opts) {
  const s = state.settings;
  const o = opts || {};
  const useModel = o.model || sessionModel(sess);
  // 生成类模型（图片/视频）：走生成通道，不进对话主干 —— 拿 /chat/completions 发它必然报错。
  // 分流放在这里（而不是 send()）是因为「重试 / 继续生成」也经 beginStream，同一把尺只判一次。
  const gk = genKindOf(useModel);
  if (gk) { beginGen(sess, aiMsgId, useModel, gk); return; }
  const idx = sess.messages.findIndex((m) => m.id === aiMsgId);
  /* 销旧章（2026-12-04）：重试/续写复用同一条 aiMsgId，上一轮 finalize 盖的 model 章还挂着。
     自检层（sweepDataLen / paintLagSweep）拿「有章 + state.streams 里还有这条」当「收尾跑过但流残留」
     ⇒ 把**新一轮的活流**误判成 STREAM_LEAK（三次 e2e 真跑都留痕：同会话 1.35s 内两条 START、
     217ms 后 STREAM_LEAK），还会拿上一轮的 msg.content 当数据去「修」正在吐字的屏。
     章的语义是「这条消息当前这一轮收尾跑过」——开新轮就销章，收尾时 finalizeStream 重新盖。
     不动 content/stopped/error：续写要拿旧半截当 prefix，stopped/error 由各自路径清。 */
  const reMsg = idx >= 0 ? sess.messages[idx] : null;
  if (reMsg) { reMsg.model = ''; reMsg.modelInferred = false; }
  const requestId = uid();
  // phase: ind(等待首字) → think(输出思考中) → answer(正式回答) / tool(等你点工具确认)
  const st = addStream({
    requestId, sessionId: sess.id, messageId: aiMsgId,
    buf: prefix || '', shown: prefix || '', thinkBuf: '', thinkShown: '', phase: 'ind', dirty: false, lastHl: 0,
    // 吐字节拍器（批次 26）：ansRate/thinkRate = 源速率估计（字/秒），ansAcc/thinkAcc = 攒下的小数，
    // arrTs/arrKind = 上一次到货的时刻与路径（估速率只认「同一路、相邻两次」，见 noteArrival）
    ansRate: 0, thinkRate: 0, ansAcc: 0, thinkAcc: 0, arrTs: 0, arrKind: '',
    // 渲染侧饥饿判据（2026-09-24）：lastReleaseAt = 上一次真吐出去字的时刻（0 = 还没吐过），
    // starveShown = 屏上那条「画面没跟上」是不是本流挂的（恢复时只撤自己那条，见 clearStallIndFor）
    lastReleaseAt: 0, starveShown: false,
    startTs: 0, lastSec: -1,
    isContinue: !!prefix, // 续写模式：finalize 时合并 usage，不覆盖前半截计数
    follow: true, // 五修（2026-12「问题立马到顶部太突兀」）：默认**跟底** —— 发送后提问留在原位，
    // 答案在下方生长、视口每帧指数趋近底部，提问随内容从底部缓缓升到顶部（吸顶条兜底不出上缘）。
    // 旧默认 false + 置顶锚定是「一步位移 + 立刻一大片空白」的直接来源。用户上滚阅读仍走
    // yieldFollow 交权（follow=false 不拽），点「回到底部」resumeFollow 重夺 —— 两条老路不变。
    toolCalls: [], // 本条流的待确认工具（并行时各会话互不干扰）
    toolRound: 0, toolMaxRounds: 48, toolRun: null, // 本轮执行进度（批次 14）：{index,total,name,approve}
    usageRounds: null, // 工具轮 usage 按 round 去重攒（onToolCall），finalizeStream 合并进 msg.usage —— 看板不再丢前 N-1 轮
    estTokens: 0, // 本次请求的上下文估算值，供 finalizeStream 校准
    fixedTokens: 0, // 本次请求的本地固定开销估算（批③：calibrate 要先扣它，cal 只学内容侧偏差）
    reqModel: useModel, // 发起时锁定的模型：收尾记账用它，避免生成期间切模型导致记错
    // 发起时锁定的模型服务：与 reqModel 同理，收尾按 pk 查价要用。
    // 跟随**会话绑定**（绑定为空/指向已删模型服务 → 回落全局激活项）；生成期间把会话改绑另一家，
    // 这一条流的账与价目键仍记它发起时那一家 —— 中途换绑不许把已发出去的正文改记到别家名下。
    reqProviderId: (sessionProvider(sess) || {}).id || '',
  });
  setSendMode('stop');
  syncComposerLine(); // 线尾风车当场亮（2026-12 流式线态）：重试/续写不经 send() 的收回，这里自己对账
  renderSidebar(); // 侧栏立刻亮起该会话的运行指示
  /* meta 小字流式让位（2026-12「时间签跟着字跳」）：send() 路径建节点时流已登记、天然隐藏；
     重试/续写复用旧节点（上一轮收尾时 meta 是可见的），这里补一刀。收尾重建自然恢复，无需对称摘。 */
  {
    const w = document.querySelector(`[data-mid="${aiMsgId}"] .msg-meta`);
    if (w) w.hidden = true;
  }

  // 历史带工具痕迹；滤空回合与字段映射都走 wireHistoryOf —— 与 routeEstTokens 同一份口径：
  // 路由器判「窗口装不装得下」用的就是这个列表，两边各写一遍 = 两把尺（P0.5-3 的根因）。
  const rawHistory = wireHistoryOf(sess.messages.slice(0, idx));
  // 续写模式：把已有的半截内容接回历史，模型看到自己的输出后会从断点续写
  if (prefix) {
    rawHistory.push({ role: 'assistant', content: prefix });
  }
  const { messages: history, truncated, removedRounds, estTokens, overBudget, overBy, droppedFirstRound } =
    truncateHistory(rawHistory, useModel);
  // 记下本次估算值，流结束时用真实 prompt_tokens 校准（见 finalizeStream）
  st.estTokens = estTokens;
  // 固定开销与 estTokens 同一时刻取（同一份系统提示/工具表）：校准公式要先扣它（批③口径）
  st.fixedTokens = fixedOverheadTokens();

  // 发生了截断：提示条两条路都要走，缺一不可
  //   ① 记在消息对象上（contextTrim）→ 之后每次整条重渲染（流收尾等）都还在，不会一闪就没
  //   ② 立刻插进 DOM → 用户按下发送那一刻就能看到，不必等收尾重渲染
  if (truncated) {
    const aiMsg = sess.messages.find((m) => m.id === aiMsgId);
    // 三个事实一起记在消息上：掉了几轮 / 有没有丢首轮 / 丢了之后还装不装得下
    // （少了后两个，界面就只会说「已省略 N 轮」，把「这一轮可能被拒收」瞒下来）
    if (aiMsg) aiMsg.contextTrim = { removedRounds, limit: contextWindowFor(useModel), overBudget, overBy, droppedFirstRound };
    const msgWrap = document.querySelector(`[data-mid="${aiMsgId}"]`);
    // ⚠ 必须插进**气泡那一层（msg-wrap 内部、气泡之前）**，与 buildMessageNode 里那个分支同一位置
    //   （app.js:708 `wrap.insertBefore(buildContextNotice(...), bubble)`）。
    //   2026-10-18 真机取证：早先这句插的是 `msgWrap.parentNode`（= round 容器）⇒ 那一轮变成
    //   [用户, 提示条, 回答] 三个子节点，于是两处都把它当成「多余的第三个孩子」：
    //     · 新的产房留痕报 DUP_NODE「round 经 insertBefore 长出第 3 个节点」——我查了两轮才认出是自己人；
    //     · syncRoundChildren 拿 children[1] 当回答位，直接 replaceChild 把提示条顶掉
    //       ⇒ 用户按下发送那一刻看到的「已省略 N 轮 / 精简后仍超窗」，在下一次整条重渲染时消失。
    if (msgWrap && !msgWrap.querySelector('.context-notice')) {
      msgWrap.insertBefore(buildContextNotice({ removedRounds, overBudget, overBy, droppedFirstRound }), msgWrap.firstChild);
    }
  }

  // ⚡ 粘性记账已退役（2026-12）：不再记「上一轮用了谁」，模型永远是你手选的那个。

  window.api.chatStart({
    requestId,
    sessionId: sess.id,
    // 会话模式（2026-12 顶替 ⚡）：聊天 = 不带工具；工作目录/文档目录 = 带工具、只认对应那一个根。
    // 主进程按它收窄 rootsOf/cwd（ipc.js），这里再按它决定带不带 tools 字段 —— 两处同一个值。
    sessionMode: sessionMode(sess),
    // 崩溃对账锚（2026-12「刷新丢流」最小档）：主进程快照据此知道「这条流在写哪条消息」。
    // 不传 = 渲染层刷新后对账找不到落点，只能记账不能把已生成内容写回（功能残废）。
    messageId: aiMsgId,
    // 仅首轮、未被手动重命名、且设置里的总开关开着：主进程在回答结束后静默求标题并推回。
    // 主进程还会再与一次 settings.autoSummarizeTitle（ipc.js）——这里先判一次是为了「关掉后连参数都不带」，
    // 免得日后有人看日志以为还在发（真正的权威在主进程）。
    autoTitle: state.settings.autoSummarizeTitle !== false && sess.titleAuto !== false
      && sess.messages.filter((m) => m.role === 'user').length === 1,
    providerId: (sessionProvider(sess) || {}).id || '', // 会话绑定优先（空 = 主进程回落全局激活项，同一口径）
    model: useModel,
    temperature: typeof s.temperature === 'number' ? s.temperature : undefined,
    // 防重复罚项（2026-10-26）：默认 undefined = 主进程不发。原因见 chat-service 那段注释：
    // 无条件发 0.6/0.6 会让模型躲重复 → 表格/分隔行/代码块被挤成符号垃圾（「重复惩罚退化」）。
    // 只有用户在设置里显式填了数才传；留空 = 完全不带这两个字段。
    frequencyPenalty: typeof s.frequencyPenalty === 'number' ? s.frequencyPenalty : undefined,
    presencePenalty: typeof s.presencePenalty === 'number' ? s.presencePenalty : undefined,
    systemPrompt: effectiveSystemPrompt(sess),
    messages: history,
    // 文件附件登记簿（2026-12「📎 传文件」）：从**本轮真发出去的那份消息**里提取
    // 「📎 已附加文件：<路径>」行（与 attachmentPart 写进去的前缀同一份口径）。
    // 主进程 read_file 据此放行登记过的越界路径；内容闸门一道不少。
    attachedFiles: attachedFilesOf(history),
    // 聊天模式根本不带 tools 字段：模型没有工具可调，物理上不会去翻目录（用户痛点
    // 「很多活跟工作目录没关系，模型默认去找」），还省掉每轮工具 schema 那笔固定 token。
    // chat-service 的 `if (tools && tools.length > 0)` 天然认 undefined = 不带。
    tools: sessionMode(sess) === 'chat' ? undefined : TOOLS,
    tool_choice: sessionMode(sess) === 'chat' ? undefined : 'auto',
    // 工具轮次上限：设置里填了就用，没填走主进程默认（chat-service.roundLimit 内兜底并封顶）
    maxToolRounds: s.maxToolRounds || undefined,
  });
}

function stopSend() {
  const st = state.streaming; // 当前视图会话的流：风车只停你正在看的这一条
  if (st.kind === 'gen') { stopGenStream(st); return; } // 生成通道：abort fetch + 本地收尾（见 stopGenStream）
  if (!st) return;
  // 先登记流身份：主进程的工具结果可能晚于本地收尾到达（stopChat 是 invoke，结果推送是 send），
  // 流已从索引里摘掉时 onToolResults 仍能按 requestId 找回该写进哪条消息，不丢结果
  stoppedStreamInfo.set(st.requestId, { sessionId: st.sessionId, messageId: st.messageId });
  window.api.chatStop(st.requestId); // 主进程：abort 活 fetch（若有）+ 删工具暂停点防续跑
  if (st.toolCalls && st.toolCalls.length) {
    const sess = state.sessions.find((x) => x.id === st.sessionId);
    const msg = sess && sess.messages.find((m) => m.id === st.messageId);
    if (msg && msg.tool_calls) {
      // 取消也配平历史：每个未决调用补一条取消结果，防止下轮协议报 tool_call_id 无响应
      reconcileToolResults(msg, '用户取消了此操作');
    }
  }
  // 一律本地收尾，不等 chat:done：主进程可能正处在两次 fetch 的间隙（工具执行中、暂停点等待期），
  // 那里没有活请求，abort 打不到任何东西，done 事件永远不会来——旧实现只在确认期本地收尾，
  // 间隙里点风车=空操作，留下转个不停、「仍在接收」走秒的僵尸流（2026 停不下来事故）
  finalizeStream({ requestId: st.requestId, aborted: true }, false);
}

// 工具结果配平：assistant 的每个 tool_call_id 都必须有一条 tool 结果，否则下次请求被服务端整条拒收
// （报错原文：An assistant message with 'tool_calls' must be followed by tool messages responding to each 'tool_call_id'）
// 停止/报错/删会话/关窗都会留下悬空调用，这里统一补占位结果
function reconcileToolResults(msg, text) {
  if (!msg || !Array.isArray(msg.tool_calls) || !msg.tool_calls.length) return 0;
  const done = new Set((msg.tool_results || []).map((r) => r && r.tool_call_id));
  const missing = msg.tool_calls.filter((c) => c && c.id && !done.has(c.id));
  if (!missing.length) return 0;
  msg.tool_results = (msg.tool_results || []).concat(
    missing.map((c) => ({ tool_call_id: c.id, content: text || '（该工具调用未执行完成，无结果）' }))
  );
  return missing.length;
}

// 统一释放工具确认态（clearToolConfirmUI）：2026-11-21 第十一刀起住在 tool-confirm.js
// （「任何流结束/切会话路径都必须走到」「keepPending 保待决防僵尸流」论证在那边），
// 经 globalThis 别名调用。

// 任务栏图标闪烁：用户可能在干别的事，需要「该你点了」/「答完了」的信号
// 三重门槛：设置开着 + 页面没焦点 + 窗口不在前台（后两者由主进程 isFocused 兜底判一次）
function flashAttention() {
  if (state.settings.attentionFlash === false) return;
  if (document.hasFocus()) return;
  try { window.api.flashAttention(false); } catch {}
}

/* 收尾那一跳必须把**屏上这一条**对齐到 msg.content —— 不管用户此刻看的是不是这个会话。
   为什么要有这一支（2026-10-16，用户第三次截到「半句话」+ 小字「未知」）：

     · 正文的唯一来源是渲染层的 `msg.content`：主进程从不写正文（`src/main` 里没有一处
       `msg.content =`），`chat:done` 的载荷只有 `{aborted, finishReason, usage, model}`，
       落盘走的也是渲染层递过去的会话（`sessions:save-one`）⇒ 「盘上全、屏上短」只可能是
       **没重画**，不是没收到；
     · 流式期间 `updateStreamingNode` 是**直接往节点上画** `st.shown`（`st.buf` 的一个前缀），
       而它**不写 meta 小字**：时间/模型只在 `buildMessageNode` 里写一次 ⇒ 一条**已经收尾**的
       消息上还显示「未知」，就是「这个节点建出来之后再没被重画过」的直接证据 —— 和「半句话」
       是同一个原因（用户第三次的截图里两个症状同时在：半句 + `15:45 · 未知`）；
     · 而收尾时的重画原先只有 `if (wasActive)` 那一支：后台会话跑完只剩人工清三样残留
       （live 思考块 / 多余的 .md / stall 条），正文谁都不管。

   这里按**数据**重建这一条（只这一条，不是整条会话）：残留三样随新节点一起消失，正文与 meta
   对齐到 msg.content。幂等 —— 重复调用只是再建一个同样的节点。
   缓存记账必须一起改：`takeOrBuild` 命中缓存的条件是 `JSON.stringify(msg)` 与建节点时那份快照
   相等，不改就会在**下一次** renderMessages 里把刚被换下来的旧节点又搬回屏上（半句话复现）。 */
function repaintFinishedMessage(sess, msg) {
  if (!sess || !msg) return;
  const old = document.querySelector(`[data-mid="${msg.id}"]`);
  if (!old || !old.parentNode) return; // 不在屏上（折叠 / 别的会话）：交给下一次 renderMessages
  /* 收尾重建：真高账销掉（2026-12 抽搐二修）—— 流式期间画的是 st.shown 前缀，
     收尾按 msg.content 重建，高度变了；旧账/旧 inline 留着就是假占位。 */
  cvForgetHeight(sess.id, msg.id);
  if (old.style && old.style.containIntrinsicSize) old.style.removeProperty('contain-intrinsic-size');
  let node;
  try { node = buildMessageNode(msg, sess.id); } catch { return; } // 建不出来就不动它，别把好节点弄没
  old.parentNode.replaceChild(node, old);
  const cached = sessNodeCaches.get(sess.id);
  if (cached && cached.msg && cached.msg.has(msg.id)) {
    cached.msg.set(msg.id, { node, sig: JSON.stringify(msg) });
  }
}

function finalizeStream(payload, isError) {
  // 并行改造：事件按 requestId 路由到对应流，与「用户此刻在看哪个会话」无关
  const st = state.streamsById.get(payload.requestId);
  if (!st) return;
  const wasActive = st.sessionId === activeSessionId();
  if (wasActive) { clearToolConfirmUI(); reclaimSpacer(); removeSticky(); } // 流一旦结束（含异常），确认态必须释放；吸顶条同刻摘（reclaimSpacer 五修后为 no-op 兼容壳）
  clearToolRunUI(); // 执行进度条同理：流结束（含异常/停止）就不该再挂着
  const sess = state.sessions.find((x) => x.id === st.sessionId);
  const msg = sess && sess.messages.find((m) => m.id === st.messageId);
  if (msg) {
    msg.content = st.buf;
    if (st.thinkBuf) msg.reasoning = st.thinkBuf;
    if (isError) msg.error = payload.message;
    else if (payload.aborted) msg.stopped = true;
    else if (payload.finishReason === 'length') msg.truncated = true;
    // 用量记账：工具轮（st.usageRounds，onToolCall 按 round 去重攒的）+ 收尾这一份，逐轮累加。
    // 旧实现只记 chat:done 那份 → 工具循环前 N-1 轮全丢（看板对 qwen-max 这类主力严重少计）。
    // 续写（isContinue）再叠上 msg 里已有的前半截计数（P4.5 口径不变）；停止/出错时收尾没有
    // usage，但已烧掉的工具轮照记 —— 那也是真花出去的 tokens。
    {
      const parts = [];
      if (st.isContinue && msg.usage) parts.push(msg.usage);
      if (st.usageRounds) for (const k of Object.keys(st.usageRounds).sort((a, b) => a - b)) parts.push(st.usageRounds[k]);
      if (payload.usage) parts.push(payload.usage);
      if (parts.length) {
        msg.usage = parts.reduce((a, b) => ({
          prompt_tokens: (a.prompt_tokens || 0) + (b.prompt_tokens || 0),
          completion_tokens: (a.completion_tokens || 0) + (b.completion_tokens || 0),
          total_tokens: (a.total_tokens || 0) + (b.total_tokens || 0),
          // 缓存命中数逐轮累加（2026-12 计量第二刀）：丢掉它 = 命中部分全按未命中价计，费用虚高几倍
          cache_prompt_tokens: (a.cache_prompt_tokens || 0) + (b.cache_prompt_tokens || 0),
        }), { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cache_prompt_tokens: 0 });
      }
    }
    // 消息级模型盖章：来源三态，猜的不许冒充真的
    //   stamped  —— 服务器返回的 model（网关/路由可能把请求的模型改写成真实模型），正常显示
    //   inferred —— 服务器没给章（含真流被切断）时回落「发起时锁定的模型」，界面上加「(推)」标记
    //               （不是结束那一刻的当前选择，中途切模型不会串账）
    //   unknown  —— 主进程自造的收尾（ipc.js 全部拒绝分支，synthetic）或压根没有模型 → 显示「未知」，不回填猜测值
    const srvModel = String((payload && payload.model) || '').trim();
    if (payload.synthetic) {
      msg.model = '';
      msg.modelInferred = false;
    } else if (srvModel) {
      msg.model = srvModel;
      msg.modelInferred = false;
    } else {
      msg.model = st.reqModel || '';
      msg.modelInferred = !!msg.model;
    }
    // 模型服务盖章：费用按「哪个模型服务的哪个模型」查价（同名模型在两条模型服务上是两个价，见 src/shared/pricing.js）。
    // 取**发起时锁定**的那个模型服务，不是收尾这一刻的当前选择——生成期间切模型服务不会串账。
    msg.providerId = st.reqProviderId || '';
    // ⚡ 选型留痕已退役（2026-12）：不再写 msg.route。老消息上已有的 route 字段照旧渲染
    // （buildMessageNode 的 meta-route 分支保留 = 历史如实），新消息不再产生。
    // 上下文校准：用服务端返回的真实 prompt_tokens / 本次本地估算，修正后续估算的固定偏差。
    // 公式（EMA 各半 + clamp 0.5~3）收编在 ContextGuard.calibrate —— 存放与更新都在模块里，
    // 这里只把真实用量递过去；没有 usage / 没记估算值时它一个字节都不改。
    // 第三参 = 本次请求的本地固定开销（批③）：cal 只学内容侧偏差，fixed 不乘 cal 也不进 ratio。
    if (payload.usage) ContextGuard.calibrate(payload.usage.prompt_tokens, st.estTokens, st.fixedTokens);
    // 协议护栏：收尾时把悬空的 tool_call 补上结果，否则这条会话之后每次发送都被服务端整条拒收
    reconcileToolResults(msg, isError || payload.aborted ? '（该工具调用未完成：' + (isError ? '请求失败' : '已停止') + '）' : '（该工具调用未执行完成，无结果）');
    if (sess) sess.updatedAt = Date.now();
  }
  removeStream(st);
  // 停止登记只用于接住晚到的工具结果，保留一小段后清掉（防止 Map 长期增长）
  if (stoppedStreamInfo.has(st.requestId)) setTimeout(() => stoppedStreamInfo.delete(st.requestId), 30000);
  renderSidebar(); // 运行指示熄灭
  /* 收尾前把**这条流的残留**清干净（2026-09-24 修「显示两个思考过程、两个回答」）。
     实测现场（F12）：静止时 `wraps=214 uniq=214`、助手消息是 `:0:1`（一个正文块、零个 live 思考块）
     ⇒ 重复**不是**节点重复，而是**收尾那一瞬间**的残留：live 思考块还没被换成折叠块、
     或气泡里多出一个 `.md`（复用节点时多插一个）。而这条路径原先**一处清理都没有** ——
     `unmountThinkLive` 只在「离开思考期」那次相位转换里被调过；且 `renderMessages()` 只在
     `wasActive` 时才跑 ⇒ 后台会话跑完，残留会一直挂在 DOM 里直到用户切过去。
     这里按 messageId **幂等**清三样，只动这一条消息的容器（不碰别人、不碰渲染逻辑）：
       · `.thinking-block.live` —— 临时思考块（正常路径由 unmountThinkLive 清，这里兜残留）；
       · 多余的 `.md` —— 正文块只该有一个（保第一个，删后面的）；
       · `.stall-ind` —— 「未完成 · 仍在接收」条（流都结束了，它不该在）。 */
  const doneWrap = document.querySelector(`[data-mid="${st.messageId}"]`);
  if (doneWrap) {
    const liveBlocks = doneWrap.querySelectorAll('.thinking-block.live');
    for (let i = 0; i < liveBlocks.length; i++) liveBlocks[i].remove();
    const mdBlocks = doneWrap.querySelectorAll('.md');
    for (let i = 1; i < mdBlocks.length; i++) mdBlocks[i].remove();
    const stallInd = doneWrap.querySelector('.stall-ind');
    if (stallInd) stallInd.remove();
  }
  if (wasActive) {
    setSendMode('send');
    syncComposerLine(); // 线尾风车当场摘（2026-12 流式线态）：下面 renderMessages 若抛错，风车也不能留着转
    // 收尾这一跳的重画必须留痕：它是「屏上停在半句 + 未知」唯一的现场。
    // 10-18 16:53 那次（8f3d0d9c…）盘上 2478 字、章已盖，屏上却停在 2002 字、小字「未知」——
    // 说明这一跳的重画**没有生效**（新节点带了模型章，屏上那个没有），而当时这条路径外面没有 try/catch，
    // 一旦抛异常就只剩「屏冻住」这一个结果，连证据都没有。这里包住，抛了就记一笔（RENDER_ERROR）。
    try {
      /* 收尾落点（2026-12 三修，用户拍板「输出时界面留在对话的开始」）：收尾**一像素不动**。
         历史两版都在这写 scrollTop：v1 无条件 maybeScroll(true) 抢阅读位；v2 按 follow 分流 +
         逐帧钉真底 —— 但「钉底」本身就是用户不要的行为，且 cv 占位态下 scrollHeight 是假底，
         钉上去落在估值撑出的空白区 = 「思考完输出完屏幕是白的」。现在重画走 keepScroll，
         不做任何落点动作：想看结尾的用户自己滚（或流式中点过「回到底部」，那时视口本来就在底部，
         内容替换后仍停在底部附近）。白屏与「拽人」两宗一起免疫。 */
      renderMessages(true); // 整条重渲染：此时统一做代码高亮（流式期间不做）；视口原地不动
    } catch (e) { noteRenderError('finalize.renderMessages', e); }
  } else if (msg) {
    // 后台会话跑完：整条会话不重画（不打扰用户在看的那一屏），但**这一条**必须对齐
    // ——否则屏上永远停在 st.shown 那个前缀上，见上面 repaintFinishedMessage 的注释
    try { repaintFinishedMessage(sess, msg); } catch (e) { noteRenderError('finalize.repaintFinished', e); }
  }
  // 手动停止的不闪（用户刚按过键，人就在屏幕前）；正常完成与出错都闪，提醒正在干别的事的用户
  // 并行下后台会话跑完同样要提醒——用户可能正在 Sancho 里看另一个会话，也可能在干别的
  if (!payload.aborted) flashAttention();
  saveNow(sess); // 只落这一条会话（批次 34 A）：整库 92MB 的全量重写是 3s 级停摆，见陷阱 82
  /* 认领对账快照（2026-12「刷新丢流」最小档）：这条流的收尾已由本函数做完（正文/账/配平/落盘），
     主进程那份崩溃快照使命完成，摘掉 —— 不摘的话下次 boot 对账会把同一条消息再写一遍
     （stopped 标记盖掉正常收尾）。fire-and-forget：摘失败最多留一条快照等 boot 对账兜，不许打断收尾。 */
  try { window.api.chatSnapshotDone(payload.requestId); } catch { /* 快照认领失败不致命 */ }
}

window.api.onThink((p) => {
  const st = state.streamsById.get(p.requestId);
  if (!st) { dropLateDelta(p.requestId, String(p.delta || '').length, '思考'); return; }
  if (st.phase === 'ind') {
    st.phase = 'think';
    // 进入 think 就落 DOM（见 mountThinkLive 注释）：等帧会让整段思考期被长任务吞掉
    if (st.sessionId === activeSessionId()) mountThinkLive(st);
  }
  noteArrival(st, 'think', (p.delta || '').length, performance.now()); // 节拍器的输入：源的节奏
  st.thinkBuf += p.delta;
  st.dirty = true;
});
window.api.onChunk((p) => {
  const st = state.streamsById.get(p.requestId);
  if (!st) { dropLateDelta(p.requestId, String(p.delta || '').length, '正文'); return; }
  if (st.phase !== 'answer') {
    st.phase = 'answer';
    st.thinkShown = st.thinkBuf; // 思考阶段结束，剩余思考内容立即补全
    // 阶段独占：离开 think 立刻撤块（进出成对，同一任务内也得成对，否则留下一个空思考块）
    if (st.sessionId === activeSessionId()) unmountThinkLive(st);
  }
  noteArrival(st, 'answer', (p.delta || '').length, performance.now()); // 同上：正文那条路的到货登记
  st.buf += p.delta;
  st.dirty = true;
});
window.api.onDone((p) => finalizeStream(p, false));
window.api.onError((p) => finalizeStream(p, true));
// 生成通道（批次 A）：两条收尾事件与 chat 的 done/error 同形状，但落到 finalizeGen
// （生成这一轮没有正文、没有工具轮 —— 见 finalizeGen 头注）。取不到通道就跳过：
// 老预加载/测试桩不该因为缺这两个钩子整个 app.js 加载失败。
if (typeof window.api.onGenDone === 'function') window.api.onGenDone((p) => finalizeGen(p, false));
if (typeof window.api.onGenError === 'function') window.api.onGenError((p) => finalizeGen(p, true));
window.api.onToolCall((p) => {
  const st = state.streamsById.get(p.requestId);
  if (!st) return;
  // 源头归一：每项补 `decision: null`（未决）。三处「它在等你点」的判据都读这个字段，而**后台到达**的
  // 这一次确认不走 renderToolConfirmBar（唯一做归一的地方）—— 只在那边归一，后台那条就永远停在
  // undefined 上，三处判据集体装瞎（见 stillUndecided 注释）。
  // 就地改、不另建副本：msg.tool_calls 与这里共用同一批对象引用，decision 才随下一笔 scheduleSave 落盘
  // （审计口径：[A1] 请求侧 tool_calls 是 decision 的孤本，见 tools/tool-audit.js）。
  st.toolCalls = p.toolCalls || [];
  for (const tc of st.toolCalls) if (tc && tc.decision === undefined) tc.decision = null;
  /* 轮间断开（CODEMAP 陷阱 84 的显示层一半）：一条消息 = 若干工具轮的正文首尾相连，
     而模型的轮间前言与上一轮结尾之间**一个分隔符都没有** —— 真库实测出 `…insertion points.`
     紧跟 `Technical work is done (…)`（`.T` 之间零空白，模型自己不会这么写，因为那是两轮）。
     这里补一个空行：轮与轮在排版上断开，但**一个字都不删**（正文仍是这条消息的完整累积 ——
     e2e 的 `allMd[last]` 与「复制全文」都按这个口径读，见 HANDOFF 的「一条消息 = 整轮」）。
     只补在真有正文、且当前没有生效中的轮间空行时：连撞两轮的中间轮不会叠出连续空行；
     工具轮本身没写正文（只发了 tool_calls）时 st.buf 为空，守卫直接跳过 —— 简单工具流一个字不变。 */
  if (st.buf && !/\n\n$/.test(st.buf)) st.buf += '\n\n';
  // 思考面板同理：48 轮的思考在一条消息里累加（截图那条 66426 字），轮与轮之间补空行便于折叠阅读。
  // 同样只补空行、不删内容（reasoning 是证据链，见 HANDOFF；这里只让它可读）。
  if (st.thinkBuf && !/\n\n$/.test(st.thinkBuf)) st.thinkBuf += '\n\n';
  // 相位推进：工具调用到达 = 这一轮输出结束、界面进入「等你点」的第三相位。两件事都要做：
  //   ① 思考收进折叠块（updateStreamingNode 的判据放宽成 phase !== 'think'）—— 只摘掉 live 块而不折，
  //      那一整段思考会从屏上消失；
  //   ② 'tool' 相位既不挂流式光标、也不挂「未完成·仍在接收」（光标只认 phase !== 'tool'；
//      指示的判据自批次 33 起是 answer/think **两相**，'tool' 仍排除 —— 那是在等人点，不是等数据）。
  //      那两条都是「还有数据要来」的暗示，而此刻是在**等人**：旧实现相位停在 'answer'，屏上于是留着一根
  //      跳动的光标暗示「还在输出」—— 等人等成了等数据，这是本次事故第二个病（可见性）的根。
  st.phase = 'tool';
  st.thinkShown = st.thinkBuf; // 思考阶段结束：剩余思考内容立即补全（与 onChunk 里同一条）
  // 节拍器的锚点也一起清掉（批次 26）：工具轮要等你点确认 + 真跑完，下一轮到货可能隔几十秒，
  // 拿那个空档算「瞬时速率」会把估计砸到地板，之后整条流都吐得死慢（见 noteArrival 注释）。
  st.arrTs = 0;
  st.arrKind = '';
  // 立刻补绘一次：tool 相位下 advanceStream 没有 pending 数据就不会调 updateStreamingNode，
  // 光靠帧循环这里既折不了思考、也摘不掉那根光标。
  if (st.sessionId === activeSessionId()) updateStreamingNode(st);
  st.toolRun = null; // 新一轮确认开始：上一轮的执行进度到此为止（进度条随即由确认条接替）
  st.redirectWarnings = p.redirectWarnings || {}; // 越界落点告警（主进程判定），确认条标红用
  st.installWarnings = (p.installWarnings && typeof p.installWarnings === 'object') ? p.installWarnings : {}; // 安装闸（2026-12 安全批次）：主进程判定「包名/版本/来源」，确认条列字段 + 一次性豁免勾选
  st.adhocWarnings = (p.adhocWarnings && typeof p.adhocWarnings === 'object') ? p.adhocWarnings : {}; // 即席脚本闸（安全批次第 3 步升格）：主进程判定（与执行闸门同一份判据），确认条警示 + 一次性豁免勾选
  st.commandPaths = (p.commandPaths && typeof p.commandPaths === 'object') ? p.commandPaths : {}; // 命令里提到的越界绝对路径（run_command 边界三刀·第一刀，主进程判定，确认条提示用）
  st.outsideCommandWarnings = (p.outsideCommandWarnings && typeof p.outsideCommandWarnings === 'object') ? p.outsideCommandWarnings : {}; // 第四刀（2026-12 审计立项）：红档/祖先档越界路径默认拒 + 一次性豁免（主进程判定，与审计同一把尺）
  st.sensitiveReads = (p.sensitiveReads && typeof p.sensitiveReads === 'object') ? p.sensitiveReads : null; // 敏感只读（批次 31）：主进程按同一份表判定后下发（按 tool_call_id 索引）
  st.scriptApprovals = (p.scriptApprovals && typeof p.scriptApprovals === 'object') ? p.scriptApprovals : null; // run_script 会话记忆（批③）：主进程按内容哈希判定「本会话批准过」后下发（按 tool_call_id 索引）
  st.noWorkspace = !!p.noWorkspace; // 未设置工作目录：run_command/run_script 执行侧硬拒，确认条黄字预告（不逐条判越界，避免泛红噪音）
  st.toolRound = p.round || 1; // 工具轮次可视化：确认条与卡片显示 n/上限
  st.toolMaxRounds = p.maxRounds || 48; // 兜底值需与 chat-service.js MAX_TOOL_ROUNDS 一致
  /* 工具轮记账（用量看板少计修复）：这一轮的 usage 随 tool-call 下发（chat-service 三处都带），
     在这里累进流状态 —— 旧实现只有收尾 chat:done 那份进 msg.usage，前 N-1 轮全丢，
     qwen-max 这类干工具活的主力模型在看板上只剩最后一轮的零头。
     按 round 去重：主进程重推同一轮（确认条提交撞车）时不许双计；round 是 resumeChat 递增的，
     同一条消息内单调。finalizeStream 收尾时把 st.usageRounds 合并进 msg.usage（含停止/出错：
     已烧掉的 tokens 也是账）。 */
  if (p.usage && p.usage.total_tokens != null) {
    if (!st.usageRounds) st.usageRounds = {};
    if (!st.usageRounds[st.toolRound]) st.usageRounds[st.toolRound] = p.usage;
  }
  // 落盘 tool_calls：否则工具轮在历史里是空 assistant 回合，下轮模型会困惑并复述。
  // **累积、不是覆盖**（P1-5）：原来这里是 `msg.tool_calls = p.toolCalls`，每轮把上一轮冲掉，
  // 库里只剩「最后一轮的想做 + 全部轮次的做了」——命令文本/路径/你批没批(decision) 丢了 96%，
  // 「模型在这台电脑上干了什么」根本无法审计（真库实测 257 条调用 vs 6,613 条结果）。
  // 代价已量过：参数文本只占工具结果的 1/144，累积后 store +7%、上下文预算 +18%，可接受。
  // 去重按 tool_call_id：确认条提交与主进程重推若撞上同一轮，重复项既白占预算，
  // 也会让 wire 端出现两条同 id 的 tool 消息（服务端按「每个 id 只能响应一次」拒收 → 400）。
  const sess = state.sessions.find((x) => x.id === st.sessionId);
  const msg = sess && sess.messages.find((m) => m.id === st.messageId);
  if (msg) {
    const seenIds = new Set((msg.tool_calls || []).map((c) => c && c.id).filter(Boolean));
    const freshCalls = (p.toolCalls || []).filter((c) => c && c.id && !seenIds.has(c.id));
    msg.tool_calls = (msg.tool_calls || []).concat(freshCalls);
    msg.toolRound = st.toolRound;
    msg.toolMax = st.toolMaxRounds;
  }
  scheduleSave(sess);
  // 并行：只有该会话正在被看着才弹确认条；后台会话转为「待确认」标记 + 任务栏提醒
  if (st.sessionId === activeSessionId()) {
    disableInput(true); // 先锁；renderToolConfirmBar 全只读时会立即提交并释放
    renderToolConfirmBarSafely(st); // 渲染路径异常不许静默停摆（解锁 + 报错上屏 + 提交收尾，实现见文件末尾）
  } else {
    renderSidebar();
    flashAttention();
  }
});

// 工具执行结果回传：随消息落盘，保证历史里 tool_calls 与结果成对
window.api.onToolResults((p) => {
  const st = state.streamsById.get(p.requestId);
  // 流已收尾（停止/出错）时结果仍可能到达：按停止时登记的身份找回消息，
  // 否则结果被丢弃 → 该会话历史留下悬空 tool_call_id → 之后每次发送都 400
  const where = st || stoppedStreamInfo.get(p.requestId);
  if (!where) return;
  const sess = state.sessions.find((x) => x.id === where.sessionId);
  const msg = sess && sess.messages.find((m) => m.id === where.messageId);
  if (!msg || !Array.isArray(p.results) || !p.results.length) return;
  msg.tool_results = (msg.tool_results || []).concat(p.results);
  // 这一轮的执行到此为止：结果一到就撤进度条（紧跟着不是下一轮的确认条，就是收尾）
  if (st) st.toolRun = null;
  if (where.sessionId === activeSessionId()) clearToolRunUI();
  scheduleSave(sess);
});

// 工具执行进度（批次 14）：主进程每开始跑一个调用就推一条（见 ipc.js 的 chat:tool-run）。
// 这句原来写的是 chat:tool-respond —— 那是渲染层→主进程提交决策的 handle，方向正好相反，
// 按注释去翻会翻到错的函数（2026-09-19 批次 15 顺手改）。
// 为什么需要它：确认条一提交就撤、结果又只在最后一并回传，中间那整段时间界面上是**完全静默**的 ——
// run_command 跑几分钟时，用户分不出「在跑」与「卡死」（与「等待首字」的跳动圆点同一条理由）。
window.api.onToolRun((p) => {
  const st = state.streamsById.get(p.requestId);
  if (!st) return;
  st.toolRun = p; // {index, total, name, approve}
  if (st.sessionId === activeSessionId()) renderToolRunBar(st);
});

// 工具执行活体信号（2026-12「一半天不动」）：run_command / run_tests 收齐才回，长命令期间
// chat:tool-run 只推过一次 —— 主进程每 2s 推一条 chat:tool-progress（秒数/字节数），这里并进
// st.toolRun 再重画进度条。只认**当前正在执行的那一项**（index 对得上才收：上一条命令的
// 迟到心跳不许污染下一条的显示）；只更新内存态不落盘（活体信号是瞬态，重启后无意义）。
window.api.onToolProgress((p) => {
  const st = state.streamsById.get(p.requestId);
  if (!st || !st.toolRun || st.toolRun.index !== p.index) return;
  st.toolRun.elapsedMs = p.elapsedMs;
  st.toolRun.outBytes = p.outBytes;
  st.toolRun.errBytes = p.errBytes;
  if (st.sessionId === activeSessionId()) renderToolRunBar(st);
});

// 自动总结标题推送：侧栏与 nav-bar 同步替换；titleAuto=false（手动重命名过）的会话永久忽略
// 例外：manual=true（会话菜单「总结标题」手动触发）无视 titleAuto，用户主动要的就给
window.api.onSessionTitle((p) => {
  const sess = state.sessions.find((s) => s.id === p.sessionId);
  if (!sess || !p.title) return;
  /* 标题请求的账（2026-12「用量和费用合计和官方界面的出入很大」）：自动/手动总结标题是一次
     真实计费调用，主进程随 session:title 把 usage 递过来，记在会话级 titleUsage（不混进消息
     列表——它不是一条对话消息）。手动「总结标题」可多次：**累加**而不是覆盖（每次都是真花的钱）。
     store.getUsageStats 会把它聚进总账/按天/按会话/按模型。
     ⚠ 记账在 titleAuto 闸**之前**：titleAuto=false 只是「标题不采用」，那次请求的钱已经花了——
     闸后记账会把这笔真账静默丢掉（正是本次对不上的口径之一）。 */
  if (p.usage && p.usage.total_tokens != null) {
    const prev = sess.titleUsage;
    sess.titleUsage = {
      prompt_tokens: ((prev && prev.prompt_tokens) || 0) + (p.usage.prompt_tokens || 0),
      completion_tokens: ((prev && prev.completion_tokens) || 0) + (p.usage.completion_tokens || 0),
      total_tokens: ((prev && prev.total_tokens) || 0) + (p.usage.total_tokens || 0),
      cache_prompt_tokens: ((prev && prev.cache_prompt_tokens) || 0) + (p.usage.cache_prompt_tokens || 0),
      model: p.model || (prev && prev.model) || '',
      providerId: p.providerId || (prev && prev.providerId) || '',
      at: Date.now(),
    };
    scheduleSave(sess); // 标题不采用也要把账落盘（下面 titleAuto 闸可能直接 return）
  }
  if (sess.titleAuto === false && !p.manual) return;
  sess.title = p.title;
  renderSidebar();
  updateNavTitle();
  scheduleSave(sess);
});

/* 防误关 v3（2026-12，用户原话「那个提醒关闭窗口的ui也太无语了」）：确认框回到渲染层 ——
   系统 MessageBox 与应用是两种视觉语言。主进程拦下点 × 后推 app:quit-ask，这里弹 #quit-dialog
   （与设置窗同款几何）；「接管」立刻回报（取消主进程 800ms 回落系统框的定时器），
   用户点按钮再回报决定。Escape/点遮罩 = 取消（dialog 的 cancel 事件 + 遮罩 click）。
   默认焦点在「取消」：误触 × 之后再误触回车，两次误触不叠加成退出（与 v2 同纪律）。 */
window.api.onQuitAsk(() => {
  const d = $('#quit-dialog');
  if (!d || d.open) return; // 已开着：不叠第二个（主进程 closeAskOpen 闸之外的第二道）
  window.api.quitConfirm({ tookOver: true }); // 先接管：页面活着，别让系统框再弹出来
  d.showModal();
  $('#quit-cancel').focus(); // 默认焦点在取消
});
function closeQuitDialog(confirm) {
  const d = $('#quit-dialog');
  if (d && d.open) d.close();
  /* 退出前递完待落盘队列（2026-12「关闭慢」配套）：防抖窗口里标脏的会话（savePendingMany）
     此刻可能还没到点 —— 主进程 before-quit 的 flush 只补「主进程内存里已知的脏行」，
     渲染层这边改了内存但还没递上去的那几条，不递就丢。逐条 saveNow(sess)（save-one 毫秒级），
     再回报决定。取消路径不递（用户没要退出，防抖照常）。 */
  if (confirm && savePendingMany.size) {
    const list = [...savePendingMany.values()];
    savePendingMany.clear();
    for (const x of list) { try { saveNow(x); } catch { /* 单条失败不挡退出：主进程 flush 兜底 */ } }
  }
  window.api.quitConfirm({ confirm: !!confirm });
}
$('#quit-confirm').addEventListener('click', () => closeQuitDialog(true));
$('#quit-cancel').addEventListener('click', () => closeQuitDialog(false));
// Escape = 取消（不退出）；点遮罩空白处 = 取消。与设置窗「Escape 不关」不同 ——
// 这里 Escape 的语义是「取消退出」，正是用户期望的安全方向。
$('#quit-dialog').addEventListener('cancel', (e) => { e.preventDefault(); closeQuitDialog(false); });
$('#quit-dialog').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeQuitDialog(false); });

/* 工具执行进度条（renderToolRunBar / clearToolRunUI）+ 确认条一族（renderToolConfirmBar /
   decideTool / submitToolDecisions）：2026-11-21 第十一刀起住在 tool-confirm.js，
   经 globalThis 别名调用（批次 14「共 N 个」「拒了也占位次」、TDZ 事故原型等论证在那边）。 */

// 撤销会话级信任（revokeEditTrust）：2026-11-21 第十一刀起住在 tool-confirm.js
// （「只回退 byTrustRule 自动放行的、手点过的不动」论证在那边），经 globalThis 别名调用
// （两个入口：确认条徽标 + 会话菜单 Sidebar.configure）。

// 禁用/启用输入区；风车=停止，流式与工具确认期始终可点（否则转着却点不动=假死观感）
function disableInput(disabled) {
  const input = document.querySelector('#input');
  const sendBtn = document.querySelector('#send-btn');
  if (input) input.disabled = disabled;
  if (sendBtn) sendBtn.disabled = disabled && !state.streaming;
  syncComposerLine(); // 锁/解锁常与确认条挂摘同拍：线/框形态当场对账，不等下一次重渲染
}

/* ---------------- 吐字的节拍器（批次 26「用延迟换平滑」；2026-11-21 拆 app.js 第二刀） ----------------
   实现（SMOOTH_PACE 参数表 / smoothRelease / noteArrival / stallText）整体搬进 smooth-pace.js
   （UMD，同 ContextGuard 先例，index.html 里在 app.js 之前加载）—— 批次 26 的完整设计论证
   （为什么不是「泵太慢」、R = clamp(max(源速率, 积压/deadlineSec), minRate, maxRate)、
   用延迟换平滑的代价与离线模拟数据）随实现住在那个文件的头注释里，这里只留指针。
   留在 app.js 的是**泵**：advanceStream / catchUpStream / tick / paintStallInd —— 它们碰
   state.streams / DOM / rAF；泵调用模块，不另写一套节拍（看门狗补吐也走同一个 smoothRelease）。
   别名形状照陷阱 93 三件套：函数挂 globalThis（vm 沙箱靠 ctx[fn] 取）、常量走顶层 const
   （test-smooth-pace 用 runInContext 读词法绑定）。 */
Object.assign(globalThis, {
  smoothRelease: SmoothPace.smoothRelease,
  noteArrival: SmoothPace.noteArrival,
  stallText: SmoothPace.stallText,
});
const SMOOTH_PACE = SmoothPace.SMOOTH_PACE;

// 单一 rAF 循环：只重渲染流式那条消息
// 吐字：chunk 只进缓冲池 buf，由**节拍器**（上面 SMOOTH_PACE / smoothRelease）匀速释放到 shown。
// 顺带记一笔：这几行注释原来写的是「约 900 字/秒」，而代码是 1200（思考）/ 1400（正文）——
// 注释与代码各说各话；批次 26 起速率不再是常数（跟着源走），这句话也就一起改掉了。
// 流式期间不做代码高亮（结束时统一上色），避免高亮重排造成的每 300ms 一次卡顿。
// 等待首字期的活体指示：跳动圆点 + 走秒计时，证明软件在等而不是卡死
function paintThinkingInd(st, sec) {
  const wrap = st && document.querySelector(`[data-mid="${st.messageId}"]`);
  if (!wrap) return;
  let ind = wrap.querySelector('.thinking-ind');
  if (!ind) {
    ind = document.createElement('div');
    ind.className = 'thinking-ind';
    ind.innerHTML =
      '<span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="thinking-label"></span>';
    wrap.querySelector('.msg-bubble').prepend(ind);
  }
  const label = sec >= 30 ? '模型响应较慢，仍在等待' : sec >= 10 ? '深度思考中' : '正在思考';
  ind.querySelector('.thinking-label').textContent = `${label} · ${sec}s`;
}

/* 生成期的活体指示（2026-12 批次 A）：与等待首字同一套圆点与走秒，但说的是另一件事 ——
   它不是「模型在想」，是「图还没回来」。类名单独一个 .gen-ind：updateStreamingNode 会摘
   .thinking-ind（那是离开等待期的动作），共用类名会让生成中的指示被无端摘掉。 */
function paintGenInd(st, sec) {
  const wrap = st && document.querySelector(`[data-mid="${st.messageId}"]`);
  if (!wrap) return;
  let ind = wrap.querySelector('.gen-ind');
  if (!ind) {
    ind = document.createElement('div');
    ind.className = 'thinking-ind gen-ind';
    ind.innerHTML =
      '<span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="thinking-label"></span>';
    wrap.querySelector('.msg-bubble').appendChild(ind);
  }
  /* 不确定进度条（2026-12 批次 B）：/images/generations 是**同步请求**，服务端中途一个字都不回 ——
     所以这里绝不画百分比（"80%" 挂一小时就是撒谎）。一条来回滑动的光带只回答「还活着」，
     aria-valuetext 也如实写「不回报进度」。gen:done 一到，整个 .gen-ind 随节点重建消失。 */
  if (!ind.querySelector('.gen-bar')) {
    const bar = document.createElement('div');
    bar.className = 'gen-bar';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuetext', '生成中，服务端不回报进度');
    ind.appendChild(bar);
  }
  // 三档判词：出图比对话慢是常态，别让用户在 12 秒时就以为卡死了
  const label = sec >= 30 ? '仍在生成（有的模型要一两分钟）' : sec >= 10 ? '模型在出图，请稍等' : '正在生成图片';
  ind.querySelector('.thinking-label').textContent = `${label} · ${sec}s`;
}

// 看门狗（confirmBarWatchdog）：2026-11-21 第十一刀起住在 tool-confirm.js
// （「确认条只允许活在存在未决项期间、孤儿条每帧清除」论证在那边），经 globalThis 别名调用（tick 每帧）。

// 并行 tick：所有会话的流同时推进。
// 吐字缓冲（shown/thinkShown）对所有流都推进——这是纯字符串切片，成本极低；
// 但 DOM 更新与滚动跟随只对「当前看着的那条」做，后台流切回来时内容已是最新，无需补渲染。
function tick(ts) {
  /* 泵的下一帧排在 finally 里，每条流再各包一层（2026-10-16）：
     原来 `requestAnimationFrame(tick)` 是函数体**最后一行**，而 advanceStream 这条链（updateStreamingNode
     → renderStreamingMarkdown → marked/DOMPurify）没有任何 try —— 那里抛一次，整个 rAF 链就断了，
     从那一刻起**所有会话**的画面一起冻住（节点停在上一次画上去的那半句、小字停在建节点时的「未知」），
     而数据层照常收尾、盘上照样完整。这正是「盘全屏短、重启就全」最省事的成因，所以这里必须堵死：
     一次异常最多让「这一帧这一条流」少画一次，不许升级成全局停摆。 */
  try {
    confirmBarWatchdog();
    if (state.streams.size) {
      const actId = activeSessionId();
      for (const st of state.streams.values()) {
        try { advanceStream(st, ts, st.sessionId === actId); }
        catch (e) { noteRenderError('advanceStream', e); }
      }
    }
  } finally {
    requestAnimationFrame(tick);
  }
}

function advanceStream(st, ts, isActive) {
  /* 生成通道（2026-12 批次 A）：没有增量可放，但**不能什么都不画** —— 从点发送到 gen:done
     之间气泡是空的，用户能看到的只有发送钮那只风车（正是「点完了没反应」的形状，而图片模型
     通常要十几秒到一分钟）。这里只做一件事：走秒 + 一句人话，证明它在等；真正的图由
     finalizeGen 一次性画。startTs / lastSec 与等待首字那一档同一套节流（同一秒不重画）。 */
  if (st.phase === 'gen') {
    if (!st.startTs) st.startTs = ts;
    const sec = Math.floor((ts - st.startTs) / 1000);
    if (sec !== st.lastSec) {
      st.lastSec = sec;
      if (isActive) paintGenInd(st, sec);
    }
    return;
  }
  if (!st.startTs) st.startTs = ts;
  if (st.phase === 'ind') {
    const sec = Math.floor((ts - st.startTs) / 1000);
    if (sec !== st.lastSec) {
      st.lastSec = sec;
      if (isActive) paintThinkingInd(st, sec);
    }
    return;
  }
  /* 帧间隔**按真实经过时间算，只在 deadlineSec（1s）处封顶** —— 这一步决定「屏上那半句话会不会挂住」。
     旧口径是「帧间隔封顶在 50ms」：帧被限速到 1fps（被遮挡/隐藏的窗口，陷阱 75）时，
     1 秒的真实时间被当成 50ms 花 ⇒ 每个真实秒最多吐 maxAnswer×0.05 ≈ 70 字，积压越滚越大；
     屏上就是「最后半句话挂在那儿不动」——而光标是 CSS 动画、照旧闪，看着更像卡死。
     批次 34 的看门狗本该兜住这一档，兜不住：它的判据是 `now - lastReleaseAt ≥ 800ms`，可**这些迟到的帧
     自己每帧都吐一点、每帧都把 lastReleaseAt 推新** ⇒ 门限永远够不着（相位被自己的小释放刷掉），
     「画面没跟上」用的又是同一个时钟 ⇒ 这一档既治不了也看不见（用户截图里正是：积压 > 0 却没那条提示）。
     所以补救不能只靠外面那一层：`smoothRelease` 里的 `avail / SMOOTH_PACE.deadlineSec` 这条**契约**
     （积压必须在 deadlineSec 秒内放完）必须拿真实时间兑现。封顶留在 deadlineSec 处而不是取消：
     一帧最多补 1 秒的量，冻结再久也不会一次倒出几屏字。
     实测（2026-10-16，真库快照 + 真渲染层，见 test/_probe-render.js）：流式逐帧绘制 1~3ms、
     收尾那一跳 94~107ms、整会话冷重画 330ms ⇒ 屏上滞后不是「画不动」，是这里把时间算少了。 */
  const dt = st.lastTs ? Math.min(SMOOTH_PACE.deadlineSec * 1000, Math.max(0, ts - st.lastTs)) : 16;
  st.lastTs = ts;
  const hasPending = st.dirty || st.shown.length < st.buf.length || st.thinkShown.length < st.thinkBuf.length;
  if (hasPending) {
    if (st.stallTs) { st.stallTs = 0; if (isActive) removeStallInd(); } // 数据恢复：撤掉"仍在接收"指示
    st.dirty = false;
    // 吐字节拍器（批次 26，见 SMOOTH_PACE）：两个方向各算各的速率、各留各的小数余额。
    // 上一版是 `Math.max(2, round(dt/1000*1400))`，即「有多少立刻吐多少」——那才是「不流畅」的根。
    const tRemain = st.thinkBuf.length - st.thinkShown.length;
    let released = 0; // 这一帧真吐出去的字数（两路合计）—— 「画面还在动」的唯一判据（见 stallText）
    if (tRemain > 0) {
      const rel = smoothRelease(tRemain, st.thinkRate, dt, st.thinkAcc, SMOOTH_PACE.maxThink);
      st.thinkAcc = rel.acc;
      if (rel.n > 0) { st.thinkShown = st.thinkBuf.slice(0, st.thinkShown.length + rel.n); released += rel.n; }
    }
    const remaining = st.buf.length - st.shown.length;
    if (remaining > 0) {
      const rel = smoothRelease(remaining, st.ansRate, dt, st.ansAcc, SMOOTH_PACE.maxAnswer);
      st.ansAcc = rel.acc;
      if (rel.n > 0) { st.shown = st.buf.slice(0, st.shown.length + rel.n); released += rel.n; }
    }
    if (released > 0) {
      st.lastReleaseAt = ts;
      if (st.starveShown) { st.starveShown = false; if (isActive) clearStallIndFor(st); } // 画面恢复：撤掉「没跟上」
    }
    if (isActive) {
      updateStreamingNode(st);
      maintainStickyQuestion(); // 提问吸顶条：即将滚出上缘时收成一行（五修「长答案别丢提问」）
      maybeScroll(false); // 流式跟随：指数趋近底部，不走缓动动画；阅读态（follow=false）走 maintainReadAnchor 补阅读位
      /* 渲染侧饥饿（2026-09-24）：**有积压、但已经 ≥2s 一个字都没吐出去** —— 这就是「数据在到、
         画面没跟上」的形状（rAF 被限流/停帧；光标是 CSS 动画，照旧在闪，所以它最容易被误读成
         「服务商卡了」）。旧实现这里什么都不挂：hasPending 为真就永远进不了下面的静默分支，
         于是两种成因在屏上**一模一样**（都只是一个不动的光标 + 冻住的字数）。
         判据落在这里而不是相位上：它与「阶段独占」不冲突（饿了才挂），且思考期同样生效。 */
      const backlog = (st.buf.length - st.shown.length) + (st.thinkBuf.length - st.thinkShown.length);
      const starved = st.lastReleaseAt ? Math.floor((ts - st.lastReleaseAt) / 1000) : 0;
      if (backlog > 0 && st.lastReleaseAt && starved >= 2) { st.starveShown = true; paintStallInd(st, starved, true); }
      else if (st.starveShown) { st.starveShown = false; clearStallIndFor(st); }
    }
  } else if (isActive && (st.phase === 'answer' || st.phase === 'think')) {
    // 无新字（积压已吐空）＝ 等的是服务商：静默超 2s 挂「未完成 · 仍在接收」，防止把卡顿误认为输出完毕。
    /* ⚠ 判据从「只认 answer」放开到 think（批次 33，2026-09-24）：
       旧理由写的是「阶段独占：思考期屏上已经有思考文字这一种活信号，别叠第二种」。那条理由的**前提**是
       「活信号真的在动」—— 而用户实测的现场恰恰是它不动了：思考期服务商停发，屏上只剩一块不动的思考文字
       加一个闪动的光标（光标是 CSS 动画，与数据无关），用户读完只有一个结论：「卡死了，等很久没反应」。
       所以思考期现在也挂这条 —— 'tool' 相位仍然不挂：那条是「等你点确认」，不是等数据
       （与 paintStallInd 里「三点接管、光标让位」同一条规矩：屏上不许同时有两种活信号）。 */
    if (!st.stallTs) st.stallTs = ts;
    const quiet = Math.floor((ts - st.stallTs) / 1000);
    if (quiet >= 2) paintStallInd(st, quiet, false);
  }
}

/* 静默/饥饿的判词 stallText：纯函数，2026-11-21 起住在 smooth-pace.js（三档互斥的判词设计与
   「前缀不许改」的纪律注释都在那边；单测 test-idle [D] 直接 require 那个模块取真身）。
   这里经 globalThis 别名调用（见上方节拍器段的 Object.assign）。 */

// 静默期指示：与等待圆点同形但文案明确说"未完成"；确认条在场时不显示（那是等点击不是等数据）
function paintStallInd(st, sec, starved) {
  if (!st || document.querySelector('.tool-confirm-bar')) return;
  const wrap = document.querySelector(`[data-mid="${st.messageId}"]`);
  if (!wrap) return;
  let ind = wrap.querySelector('.stall-ind');
  if (!ind) {
    ind = document.createElement('div');
    ind.className = 'thinking-ind stall-ind';
    ind.innerHTML =
      '<span class="dot"></span><span class="dot"></span><span class="dot"></span><span class="thinking-label"></span>';
    wrap.querySelector('.msg-bubble').appendChild(ind);
  }
  wrap.querySelectorAll('.stream-cursor').forEach((c) => c.remove()); // 三点接管：光标让位，屏上只留一种活信号
  const backlog = (st.buf.length - st.shown.length) + (st.thinkBuf.length - st.thinkShown.length);
  ind.querySelector('.thinking-label').textContent = stallText(st.phase, sec, backlog, !!starved, st.dogLateSec || 0);
}

/* ---------------- 渲染看门狗（批次 34）：rAF 停/限速时，屏上不该只剩一个闪动的光标 ----------------
   两条成因、屏上一模一样：① Chromium 把「被遮挡/隐藏」窗口的 rAF 压到 ~1fps 甚至**暂停**；
   ② **主线程被长任务占住**（这一条连定时器也会迟到）。而节拍器是**按帧放字**的，且 advanceStream 里
   dt 被 `Math.min(50, …)` 封顶 ⇒ 真帧间隔 1000ms 时它以为只过了 50ms ⇒ 每个真实秒最多吐
   `maxAnswer×0.05 ≈ 70 字`；源比这快时积压只会越长 —— 用户看到的就是「卡死」。
   为什么必须另起一层：饥饿判据原先写在 rAF 帧里 ⇒ 帧停了它**自己也不跑**，于是这一档既看不见、也治不了。
   这一层不依赖 rAF：每 RENDER_DOG_MS 跑一次，① 发现「距上次吐字 ≥800ms 且手里有积压」就按**真实经过
   时间**把该吐的补上（走同一个 smoothRelease，不另写一套节拍）；② 顺手量本次定时器**迟到**了多少 ——
   迟到 ≥1s 就是「主线程被占住」的指纹（rAF 限速不会让定时器迟到），写进 st.dogLateSec 由屏上说出来。 */
const RENDER_DOG_MS = 500;
let renderDogAt = 0;
function catchUpStream(st, dtMs) {
  const tRemain = st.thinkBuf.length - st.thinkShown.length;
  if (tRemain > 0) {
    const rel = smoothRelease(tRemain, st.thinkRate, dtMs, st.thinkAcc, SMOOTH_PACE.maxThink);
    st.thinkAcc = rel.acc;
    if (rel.n > 0) st.thinkShown = st.thinkBuf.slice(0, st.thinkShown.length + rel.n);
  }
  const remaining = st.buf.length - st.shown.length;
  if (remaining > 0) {
    const rel = smoothRelease(remaining, st.ansRate, dtMs, st.ansAcc, SMOOTH_PACE.maxAnswer);
    st.ansAcc = rel.acc;
    if (rel.n > 0) st.shown = st.buf.slice(0, st.shown.length + rel.n);
  }
  st.lastReleaseAt = performance.now(); // 账要记在真实时刻上（不看帧有没有来）
}
function renderDog() {
  const now = performance.now();
  const lateMs = renderDogAt ? Math.max(0, now - renderDogAt - RENDER_DOG_MS) : 0; // 定时器迟到量
  renderDogAt = now;
  /* 这一层自己必须绝不外抛：它是「rAF 停了」的唯一兜底，它再抛出去，屏上就真只剩一个闪动的光标了
     （而光标是 CSS 动画，与数据无关 —— 正是最容易被误读成「服务商卡了」的那一幕）。 */
  try { if (state.streams.size) renderDogStreams(now, lateMs); }
  catch (e) { noteRenderError('renderDogStreams', e); }
  // 「屏上比数据短」自检：不依赖 rAF，所以帧停了它照样能发现、照样能就地补上（含已收尾的消息）
  try { paintLagSweep(now); } catch (e) { noteRenderError('paintLagSweep', e); }
  // 「视口整块没绘制」巡检（白屏九修）：字数账全对但屏上没字的那一族，见 blankSweep 头注
  try { blankSweep(now); } catch (e) { noteRenderError('blankSweep', e); }
}

function renderDogStreams(now, lateMs) {
  const actId = activeSessionId();
  for (const st of state.streams.values()) {
    if (st.phase === 'ind') continue; // 等待首字那一段由 paintThinkingInd 走秒，别叠第二种信号
    if (st.phase === 'gen') continue; // 生成通道同理（没有积压可补，收尾一次性画）
    const backlog = (st.buf.length - st.shown.length) + (st.thinkBuf.length - st.thinkShown.length);
    if (!backlog) continue;
    const since = st.lastReleaseAt ? now - st.lastReleaseAt : 0;
    if (since < 800) continue; // 帧在跑：正常路径归 advanceStream，别插手
    catchUpStream(st, since);  // 帧停了：按真实经过时间把该吐的补上（这是「卡死」的正解）
    /* 补完再量一次积压（批次 46）：**补上了就不该挂「画面没跟上」** —— 它已经跟上了。
       旧实现按补前的 backlog 无条件 paint，而 paintStallInd 内部用的是补后的数据（backlog=0），
       于是判词落到兜底那一档「服务商已 Ns 没给新内容」—— 一句**当场就是假的**话（数据刚到过），
       而且它正是切回会话那一帧最容易画出来的东西（那时 lastReleaseAt 往往已经很旧）。
       注意**重绘与滚动不能跟着这个条件走**：补绘成功后 st.shown 已经变长，不重绘就是「数据补进内存、
       屏上还是旧的」—— 正是陷阱 42 那条「盘全屏短」的形状。判词只影响那行小字。 */
    const stillBacklog = (st.buf.length - st.shown.length) + (st.thinkBuf.length - st.thinkShown.length);
    if (st.sessionId === actId) {
      st.dogLateSec = lateMs >= 1000 ? Math.round(lateMs / 1000) : 0;
      try { updateStreamingNode(st); } catch (e) { noteRenderError('renderDog.updateStreamingNode', e); }
      maybeScroll(false);
      if (stillBacklog > 0) {
        /* 还剩积压（smoothRelease 按速率没吐完）才算「没跟上」；`starveShown` 必须一起置上 ——
           advanceStream 里撤这块牌的**两处**都以它为条件，只画不置就是「牌挂着没人撤」（旧写法就是这样）。 */
        st.starveShown = true;
        paintStallInd(st, Math.round(since / 1000), true);
      } else if (st.starveShown) {
        st.starveShown = false;
        clearStallIndFor(st);
      }
    }
  }
}

/* ---------------- 「屏上比数据短」自检 · 自愈 · 留痕（2026-10-16） ----------------
   事故形状（用户第四次截到，四次同一个形状）：屏上停在半句话上 + 小字「未知」，而盘上那条消息是
   完整的 2740 字、模型已盖章（deepseek-flash）。三件事钉在一起只剩一种解释：**这条消息的节点自收尾
   之后再也没有被重画过** —— 「未知」只会出现在收尾之前建出来的节点上（model 是收尾才盖章的：
   app.js 的 `msg.model = srvModel`），而收尾时的重画原先只有 `if (wasActive)` 一支。
   成因这一轮没能复现（前缀模糊测试：3546 个前缀、31 个块、所有半截块，一次都没抛；收尾那一跳在探针里
   是好的），所以这里不猜成因，改成一**判据 + 自愈**：
     · 每条消息的正文块自己记「画上去多少字」（`.md` 的 dataset.paintedLen，由两条渲染路径写）；
     · 每 RENDER_DOG_MS（500ms，**不依赖 rAF** —— 帧停了它照样跑）与「应该有多少字」比一次：
       流式期间 = st.shown.length，收尾之后 = msg.content.length；
     · 短了且**持续** ≥PAINT_LAG_MIN_MS → 就地重画（流式清 memo 重画；已收尾走 repaintFinishedMessage），
       再持续 → 整条 renderMessages()；每一步都发一笔到主进程写进运行日志（PAINT_LAG 行）。
   为什么值得单立一层：这类「数据全、屏短」以前只有一条修复路 —— 切走再切回来，或者重启。 */
const PAINT_LAG_MIN_MS = 1000;      // 滞后多久才算真滞后（正常追字每帧都在涨，必须有时长门槛）
const PAINT_LAG_MAX_PER_SWEEP = 3;  // 一轮最多补几条（防雪崩）
const PAINT_LAG_NOTE_MS = 30000;    // 同一处留痕节流（别把日志刷爆）
const paintLagSince = new Map();    // id → 首次发现「屏上短」的时刻
const paintLagNotedAt = new Map();  // id → 上次留痕时刻
const leakedNoted = new Set();      // id → 已为「收尾跑过但流状态残留」留过一笔（每条只报一次）

/* 纯函数判据（单测直接喂用例，见 test/test-idle.js [N]）：
     domLen     —— 这条消息正文块里**已经画上去**的字数
     dataLen    —— **应该**画上去的字数（流式 = st.shown.length；已收尾 = msg.content.length）
     staleSince —— 首次发现 domLen < dataLen 的时刻（0/undefined = 这一轮才第一次发现）
   第一轮只记时刻、不动作：正常追字（每帧都在涨）也会瞬时满足 domLen < dataLen，
   **只有持续短下去才是「没跟上」** —— 这个时长门槛是这一层的防误报主力。 */
function paintLagStale(domLen, dataLen, staleSince, now, minStaleMs) {
  if (!Number.isFinite(domLen) || !Number.isFinite(dataLen)) return false; // 没记账的节点：宁可不动作
  if (dataLen <= 0) return false;      // 空消息（纯工具轮 / 刚落地的空气泡）不算滞后
  if (domLen >= dataLen) return false; // 画够了
  if (!staleSince) return false;       // 第一次发现：只记时刻，下一轮才算
  return (now - staleSince) >= (minStaleMs || 1000);
}

/* 留痕节流判据（纯函数，单测见 test/test-idle.js [N]）。
   为什么单立：写成 `now - (上次 || 0) < 窗` 是错的 —— performance.now() 在刚启动的几十秒里
   **本来就小于节流窗**（实测 5000 < 30000），那样「开机后头一笔」会被整个吞掉，而这恰恰是最该留下的
   那一笔（用户开机 → 第一条回答就冻住，正是本类事故的形状）。判据只看「有没有上一笔」。 */
function noteDue(lastAt, now, minMs) {
  if (!lastAt) return true;
  return (now - lastAt) >= (minMs || 0);
}

function notePaintLag(key, kind, domLen, dataLen, action) {
  const now = performance.now();
  if (!noteDue(paintLagNotedAt.get(key), now, PAINT_LAG_NOTE_MS)) return;
  paintLagNotedAt.set(key, now);
  const detail = kind + ' dom=' + domLen + ' data=' + dataLen + ' gap=' + (dataLen - domLen) + ' → ' + action;
  try { console.warn('[paint] 屏上比数据短：' + detail); } catch { /* 取证不许反过来打断渲染 */ }
  try { if (window.api && window.api.note) window.api.note('PAINT_LAG', detail); } catch { /* 同上 */ }
}

/* 渲染路径抛异常也要留痕 + 记在 window.__renderErrors 里（探针与 e2e 直接读）。
   为什么必须留痕：这些异常以前只进 DevTools 控制台，而用户看不到控制台 ⇒ 屏上只剩「卡住」这一个信息。 */
function noteRenderError(where, e) {
  const msg = (e && e.message) ? e.message : String(e || '');
  const stack = String((e && e.stack) || '').split('\n').slice(0, 3).join(' | ').slice(0, 300);
  try { console.error('[render] ' + where + ' 抛出：' + msg); } catch { /* 同上 */ }
  try {
    const ring = (window.__renderErrors = window.__renderErrors || []);
    ring.push({ at: Date.now(), where, msg: msg.slice(0, 200), stack });
    if (ring.length > 40) ring.shift();
  } catch { /* 同上 */ }
  try {
    if (window.api && window.api.note) {
      window.api.note('RENDER_ERROR', where + ' :: ' + msg.slice(0, 160) + ' :: ' + stack);
    }
  } catch { /* 同上 */ }
}

/* 自检层的「数据应该有多少字」（纯函数，单测见 test/test-idle.js [O]）。
   为什么要单立一道判据而不是随手 `st ? st.shown.length : msg.content.length`：
   `msg.model` 只在 finalizeStream 里盖章，盖了章就说明**收尾跑过**。如果收尾在 removeStream 之前抛
   （或中途 return），这条 id 会一直留在 state.streams 里 ⇒ 自检层永远拿 st.shown 当「数据」，
   而 st.shown 和屏上画的本来就是同一份 ⇒ 自我印证，永远判不出滞后 ⇒ 除 Ctrl+R 没有出路。
   这正是「每次都要按 Ctrl+R」唯一可能被代码解释的路径，所以这里堵死：盖了章就只认 msg.content。
   不变量的另一半在 beginStream：重试/续写复用同一条消息 id，开新轮前**销旧章** —— 否则新一轮的
   活流会被这里误判成「收尾跑过但流残留」（2026-12-04 三次 e2e 真跑的 STREAM_LEAK 即此，非泄漏）。 */
function sweepDataLen(msg, st) {
  if (msg && String(msg.model || '').length) return String(msg.content || '').length; // 已盖章：数据说了算
  if (st) return st.shown.length;                                                     // 还在流：屏该跟着它涨
  if (msg && msg.role === 'assistant') return String(msg.content || '').length;       // 收尾但无章（synthetic）：也比
  return null;
}

/* 自检主体：只看**当前会话已经渲染出来的**那些消息（一次 querySelectorAll，不逐条查属性选择器）。 */
function paintLagSweep(now) {
  /* 窗口不可见时**只放掉流式那一条**（不整层 return）。
     原先第一行是 `if (document.visibilityState !== 'visible') return;`，理由是「被遮挡/最小化时 rAF 被限速、
     画面本来就该滞后（陷阱 75 的正常形状）」—— 这条对**正在流的那条**成立（它每次可见都会补绘）。
     但**已经收尾的消息**不一样：没有下一帧会来纠正它，账就那么歪着，用户切回来看到的还是半句 + 未知。
     实测（test/_probe-half2.js A 段）：把窗口置为 hidden、节点退回 2200/2740，6 秒内一动不动；
     同一份数据在可见窗口里 517ms 就被修好（C 段）。长工具轮跑着、窗口在后面，正是这台机器最常见的形状。 */
  const hidden = document.visibilityState !== 'visible';
  const sess = activeSession();
  if (!sess || !sess.messages.length) return;
  const wraps = document.querySelectorAll('#messages .msg-wrap[data-mid]');
  if (!wraps.length) return;
  /* 先摘重复节点：同一条消息在屏上出现两次时，下面所有按 `[data-mid=…]` 的定位（本层、
     repaintFinishedMessage、继续生成按钮、工具确认条）都只看见**第一个**，第二个谁也修不到 ——
     真机 2026-10-18 17:13：2401 字的回答整段显示两遍、第二遍尾部缺字（盘上只有一份）。 */
  const byMid = new Map();
  for (const w of wraps) {
    const id = w.dataset.mid;
    if (!byMid.has(id)) byMid.set(id, []);
    byMid.get(id).push(w);
  }
  for (const [id, list] of byMid) {
    if (list.length < 2) continue;
    // 留画得最多的那份（多的那份才是收尾后重建的）；一样多就留最后一个（新插的通常在后面）
    let keep = list[list.length - 1];
    let keepLen = -1;
    for (const w of list) {
      const m = w.querySelector('.md');
      const n = m ? Number(m.dataset.paintedLen) : NaN;
      const v = Number.isFinite(n) ? n : -1;
      if (v > keepLen) { keepLen = v; keep = w; }
    }
    for (const w of list) if (w !== keep) w.remove();
    noteDupWrap('同一条消息重复渲染', 'data-mid=' + String(id).slice(0, 8) + ' × ' + list.length +
      ' → 保留画了 ' + (keepLen >= 0 ? keepLen + ' 字' : '（未记账）') + ' 的那份，其余已摘');
  }
  const byId = new Map();
  for (const m of sess.messages) byId.set(m.id, m);
  const live = new Set();
  for (const s of state.streams.values()) if (s.messageId) live.add(s.messageId);
  let fixed = 0;
  for (const wrap of wraps) {
    if (fixed >= PAINT_LAG_MAX_PER_SWEEP) break;
    const id = wrap.dataset.mid;
    const md = wrap.querySelector('.md');
    if (!md) continue;                       // 用户消息 / 没有正文块的消息：不归这一层管
    const domLen = Number(md.dataset.paintedLen);
    if (!Number.isFinite(domLen)) continue;  // 没记账：不猜、不碰
    const msg = byId.get(id);
    const key = 'm:' + id;
    let st = null;
    if (live.has(id)) {
      if (hidden) continue; // 流式那条在不可见窗口里跳过：rAF 被限速是正常形状，可见时会补绘
      for (const s of state.streams.values()) if (s.messageId === id) { st = s; break; }
    }
    // 残留流状态：盖了章却还在 state.streams 里（收尾跑过、removeStream 没跑到）。
    // 这时把 st 丢掉，让屏按 msg.content 对齐 —— 否则自检层拿 st.shown 自我印证，永远看不见这条歪账。
    if (st && msg && String(msg.model || '').length) {
      st = null;
      if (!leakedNoted.has(id)) {
        leakedNoted.add(id);
        try { if (window.api && window.api.note) window.api.note('STREAM_LEAK', 'finalize 跑过但流状态残留 id=' + id.slice(0, 8)); } catch { /* 留痕不许打断渲染 */ }
      }
    }
    const dataLen = sweepDataLen(msg, st);
    if (dataLen === null) continue;
    if (!paintLagStale(domLen, dataLen, paintLagSince.get(key), now, PAINT_LAG_MIN_MS)) {
      if (domLen >= dataLen || dataLen <= 0) paintLagSince.delete(key); // 追上了 / 是本就不该画的：清账
      else if (!paintLagSince.has(key)) paintLagSince.set(key, now);    // 第一次发现：只记时刻
      continue;
    }
    // 真滞后：先就地重画。流式那一侧必须清 liveText —— renderStreamingMarkdown 拿它当尾段缓存键，
    // 不清的话「同一段文字」会命中缓存被整段跳过（switchSession 的补绘踩过同一个坑）。
    if (st) {
      st.liveText = null;
      st.tailPaintAt = 0; // 节流窗清零：自愈重画必须当帧全量（欠账不能欠到自愈头上）
      try { updateStreamingNode(st); } catch (e) { noteRenderError('paintLagSweep.updateStreamingNode', e); }
    } else if (msg) {
      try { repaintFinishedMessage(sess, msg); } catch (e) { noteRenderError('paintLagSweep.repaintFinishedMessage', e); }
    }
    // 就地重画有没有真的补上？（节点可能刚被整个换掉，所以重新从文档里取）
    const node2 = document.querySelector(`#messages .msg-wrap[data-mid="${id}"] .md`);
    const domAfter = node2 ? Number(node2.dataset.paintedLen) : NaN;
    const since0 = paintLagSince.get(key) || now;
    if (Number.isFinite(domAfter) && domAfter >= dataLen) {
      paintLagSince.delete(key);
      notePaintLag(key, st ? 'streaming' : 'finished', domLen, dataLen, 'repaint-ok');
    } else if (now - since0 >= PAINT_LAG_MIN_MS * 3) {
      // 就地重画都补不上：整条重渲染（重锤，最后手段），并重新计时
      paintLagSince.set(key, now);
      try { renderMessages(); } catch (e) { noteRenderError('paintLagSweep.renderMessages', e); }
      notePaintLag(key, st ? 'streaming' : 'finished', domLen, dataLen, 'rebuild');
    } else {
      notePaintLag(key, st ? 'streaming' : 'finished', domLen, dataLen, 'repaint');
    }
    fixed++;
  }
}

/* 渲染层的任何未捕获异常都要留痕（含 promise 拒绝）：这是被冻住的屏最缺的那条线索。 */
try {
  window.addEventListener('error', (e) => noteRenderError('window.error', (e && (e.error || e.message)) || e));
  window.addEventListener('unhandledrejection', (e) => noteRenderError('unhandledrejection', e && e.reason));
} catch { /* 环境不支持就算了，别让取证代码自己把启动搞挂 */ }

/* 窗口重新可见的那一下就把账对齐：不等下一跳 500ms，更不等用户「切走再切回」——
   那一招实测无效（缓存会把陈旧节点原样搬回去，见 takeOrBuild 的 nodePaintsShort）。 */
try {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    try { paintLagSweep(performance.now()); } catch (e) { noteRenderError('visibilitychange', e); }
  });
} catch { /* 同上 */ }

/* ---------------- 白屏看门狗（2026-12 九修，用户实锤「内容本来在，点会话列表切过去整屏空白，
   滑一下滚轮字才出来」） ----------------
   病族与 blank7/8 同（cv:auto 冷区跳过绘制），但触发点是**切会话落点那一拍**：换屏 DOM +
   程序写 scrollTop 在同一个任务里完成，cv 的「视口相关性」要等绘制帧才重算；落点复核链收敛后
   不再写 scrollTop，若那几帧的相关性停在旧位置，视口就整块停在跳过绘制区 —— 数据/字数账全对
   （paintLagSweep 判不出），直到用户滚轮带来新滚动事件才重算（= 「滑鼠标能出来」的形状）。
   判据**不能**拿「rect 相交 + textContent 字数」：冷区 wrap 的 rect 是估值盒、字也在 DOM 里，
   量出来「有字」是假绿（blank7 探针的 visTextOf 只够量「视口落在哪」，不够量「画没画」）。
   这里用**命中测试**问绘制真相：cv 跳过绘制的子树不可命中 —— elementFromPoint 落进
   .msg-bubble 里 = 真画了；落到 wrap 的后代（.msg-tools/.tool-card/.msg-meta）= 也画了
   （cv 跳过时整棵子树不可命中，只拿得到 wrap 自己）；落在 wrap 自己且 cv:auto = 没画
   （gap9/10 探针同口径）。另外三种**不是白**的形状（2026-12 真机 245 份留痕分诊，
   全是旧判据造出来的假警报）：① 采样点全落在 #messages 之外 = 被设置页/退出确认/工具确认条
   盖住（判不了就不判）；② 命中 wrap 自己但 cv:visible（末轮豁免/采样点落空区）；
   ③ 短会话内容不足一屏（无滚动空间 + 有内容，采样点落在内容下方空白）。
   ⚠ ③ 必须带「有高度>0 的 wrap」那半条判据：n=0/hm=0 时同样是 hits=box，那才是真白。
   两层处置：
   ① 快路：switchSession 落点后 300ms 主动验一次（settle ≤8 帧 ≈133ms 已收敛），没画立刻自愈；
   ② 兜底：renderDog 每 500ms 巡检（不依赖 rAF），持续 ≥1s 没画即自愈。
   自愈 = 整屏量高（账热时只补 inline）+ 按阅读位快照/真底重落 + 1px 往返逼相关性重算
   （滚轮能治就是因为它带来了新滚动事件，这里人工造一个）；连自愈两次仍没画 → 整条重渲染
   （重锤，同 paintLagSweep 纪律）。留痕 BLANK_SWEEP（同 PAINT_LAG：不许打断渲染）。
   视图态不进 store；blankSweepStats 挂全局供探针行为级断言（blank9-probe ③）。 */
const BLANK_MIN_MS = 1000;
/* healsSinceOk：连续自愈次数（见到一帧真绘制即清零）——升级重锤的判据。
   stats.heals 是累计取证账（只增不清），两者别混（blank9 三跑实锤：拿累计账当连续判据，
   第一拍自愈就把 heals 顶到 ≥2，第二拍直接跳重锤，自愈路永远走不满两次）。 */
const blankSweepStats = { checks: 0, heals: 0, rebuilds: 0, forces: 0, bailouts: 0, lastWhy: '' };
let blankSince = 0;
let blankHealsSinceOk = 0;
let blankCheckTimer = 0;
/* 熔断态（2026-12「看门狗空转」）：阶梯走完仍没画就不再自愈，免得每 1.5s 刷一笔日志 +
   反复量高重排。复位口只有两个：看到一帧真绘制（blankSweep 自己）与换会话（blankReset）。 */
let blankBailed = false;
/* 白屏取证的账（见 blankSnap / blankNoteEnd）：这次白屏从哪一刻开始、最后是哪一级拍好的。
   blankOpenAt=0 表示此刻没在病中。声明放在这儿（别挪到 blankSnap 那块旁边）—— blankReset 要用。 */
const blankSnaps = (window.__blankSnaps = window.__blankSnaps || []);
let blankOpenAt = 0;
let blankOpenFix = '';
/* 被「强制可见」过的 wrap（收口时按这本账摘类，别把 cv 虚拟化永久关掉）。 */
const blankForced = new Set();
function blankReset() {
  blankSince = 0;
  blankHealsSinceOk = 0;
  blankBailed = false;
  blankOpenAt = 0; // 换屏 = 旧的那次白屏记账作废（不许把上一条会话的白屏时长算到这一屏上）
  blankOpenFix = '';
  blankReleaseForce();
}
/* 重新武装（2026-12「熔断后用户滚一下就该再试一轮」）：用户手势（滚轮/触摸/拖滚动条）是
   新的一次机会 —— 只把熔断与步进计数归零，**不动** 强制可见账（那些 wrap 还是它强制可见的，
   屏上真画出来时由 blankSweep 的绘制成功分支统一摘）。别挂 scroll 事件：程序性落点每帧
   都派发 scroll，挂上去等于熔断永远不生效（= 又回到真机那种 heals=76 的空转）。 */
function blankRearm() {
  blankSince = 0;
  blankHealsSinceOk = 0;
  blankBailed = false;
}
function blankReleaseForce() {
  if (!blankForced.size) return;
  for (const w of blankForced) {
    try { w.classList.remove('cv-measure'); } catch { /* 节点已离树也无妨 */ }
  }
  blankForced.clear();
}
/* ③ 级动作：把**视口相交**的 wrap 挂 .cv-measure（styles.css: content-visibility:visible）。
   这是唯一能直接掐断「cv 相关性停摆」的手法 —— 前两级（量高重落 / 1px 往返 / 整条重渲染）
   都不改落点，cv 照样把这块当屏外跳过，于是量出来永远是「没画」。 */
function blankForceVisible() {
  const box = $('#messages');
  if (!box) return 0;
  if (blankForced.size > 200) blankReleaseForce(); // 兜底：账不清空会随长会话越攒越大
  const r = box.getBoundingClientRect();
  let n = 0;
  for (const w of box.querySelectorAll('.msg-wrap')) {
    const wr = w.getBoundingClientRect();
    if (wr.bottom <= r.top || wr.top >= r.bottom) continue; // 只强制屏内那几个，屏外不付布局
    if (!w.classList.contains('cv-measure')) { w.classList.add('cv-measure'); blankForced.add(w); n++; }
  }
  return n;
}
function blankNote(msg) {
  try {
    if (window.api && window.api.note) window.api.note('BLANK_SWEEP', msg + '（heals=' + blankSweepStats.heals + '）');
  } catch { /* 留痕不许打断渲染 */ }
}
/* ---------------- 白屏自动取证（2026-12 用户「白 1-2 秒，来不及按 Ctrl+Shift+I」） ----------------
   手动抓现场这条路走不通：白屏只有一两秒，等 DevTools 打开画面早回来了。所以判据一发现
   「视口没绘制」就**自己**抓一份现场，事后随时可看：
     · streams.log 两笔：BLANK_SNAP（发现那一刻的现场）+ BLANK_END（恢复时：白了多久、哪一级拍好的）
       —— app:note 单笔 ≤400 字是硬闸，所以拆两笔、只带分诊关键字段；
     · 内存留最近 3 份 window.__blankSnaps（真要 DevTools 时能看到完整对象）。
   字段都是「一眼分诊」用的：落点命中什么（bub / wrap / box / 被谁盖住）、视口内 wrap 有几块被 cv
   跳过、流式气泡的账（paintedLen / dataLen / 相位 / 在不在树里）、DOM 轮数与 viewFrom。 */
function blankSnap(tag) {
  try {
    const box = $('#messages');
    const sess = activeSession();
    if (!box || !sess) return null;
    const r = box.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const hits = [];
    for (const f of [0.3, 0.5, 0.7]) {
      const h = document.elementFromPoint(x, Math.round(r.top + r.height * f));
      if (!h) { hits.push('none'); continue; }
      if (h.closest && h.closest('.msg-bubble')) hits.push('bub');
      else if (h.closest && h.closest('.msg-wrap')) {
        const wEl = h.closest('.msg-wrap');
        /* wrap 自己 vs 它的后代（.msg-tools / .tool-card / .msg-meta …）必须分得开：
           前者可能是 cv 跳过绘制（真白），后者命中得上就说明那块画出来了。2026-12 分诊实测：
           49 份 wrap 命中里 20 份带 w=x/0（视口 wrap 的 cv 已 visible）却仍判白 —— 就是后代命中
           被旧记账一律写成 'wrap' 遮住了。 */
        hits.push(h === wEl ? 'wrap' : 'w:' + String(h.className || h.tagName).split(' ')[0].slice(0, 12));
      }
      else if (h.closest && h.closest('#messages')) hits.push('box');
      else hits.push('cov:' + (h.id || String(h.className || '').split(' ')[0] || h.tagName));
    }
    /* 视口里有没有 wrap（vis/cold）之外，还要记**内容到底结束在哪**（end）与**一共几个 wrap**（n）：
       真机 pid=16452 那两次 w=0/0 + hits=box + rd=4/4 + 落点正好最底（5209+763=5972），
       可全量布局总高与正常态逐字相同 —— 「视口空」与「总高对」只能靠这两个字段分辨：
       end<scrollTop = 内容在上方、下面是被撑出来的空（落点在假底）；
       n=0 或 hm=0 = 那几轮压根没有 wrap / wrap 是零高（DOM 壳在、内容没建）。 */
    let vis = 0, cold = 0, wN = 0, end = 0, hMax = 0;
    for (const w of box.querySelectorAll('.msg-wrap')) {
      const wr = w.getBoundingClientRect();
      wN++;
      const bot = wr.bottom - r.top + box.scrollTop;
      if (bot > end) end = bot;
      if (wr.height > hMax) hMax = wr.height;
      if (wr.bottom <= r.top || wr.top >= r.bottom) continue;
      vis++;
      if (getComputedStyle(w).contentVisibility !== 'visible') cold++;
    }
    /* 最胖的那个直接孩子（round / empty-state …）：撑出 scrollHeight 的到底是谁。 */
    let kid = '-', kidH = 0;
    for (const el of box.children) {
      const h = el.getBoundingClientRect().height;
      if (h > kidH) { kidH = h; kid = String(el.className || el.tagName).split(' ')[0]; }
    }
    let liveTxt = '-';
    const live = state.streams.get(sess.id);
    if (live) {
      const node = live.messageId ? box.querySelector('.msg-wrap[data-mid="' + live.messageId + '"] .md') : null;
      const painted = node ? Number(node.dataset.paintedLen) : NaN;
      let dataLen = null;
      try { dataLen = sweepDataLen(sess.messages.find((m) => m && m.id === live.messageId), live); } catch { /* 判不出就留空 */ }
      liveTxt = (Number.isFinite(painted) ? painted : '?') + '/' + (dataLen === null ? '?' : dataLen) +
        '@' + String(live.phase || '') + (node ? '' : '+离树');
    }
    const roundsTotal = groupRounds(sess.messages).length;
    const snap = {
      tag, sid: String(sess.id).slice(0, 8),
      scroll: Math.round(box.scrollTop) + '/' + box.scrollHeight + '/' + Math.round(r.height),
      wraps: vis + '/' + cold, hits: hits.join(','), live: liveTxt,
      wN, end: Math.round(end), hMax: Math.round(hMax), kid: kid + ':' + Math.round(kidH),
      rounds: box.querySelectorAll('.round').length + '/' + roundsTotal,
      from: viewFromOf(sess.id, roundsTotal), err: (window.__renderErrors || []).length,
    };
    blankSnaps.push(snap);
    while (blankSnaps.length > 3) blankSnaps.shift();
    try {
      if (window.api && window.api.note) {
        window.api.note('BLANK_SNAP', tag + ' sid=' + snap.sid + ' st=' + snap.scroll + ' w=' + snap.wraps +
          ' n=' + snap.wN + ' end=' + snap.end + ' hm=' + snap.hMax + ' kid=' + snap.kid +
          ' hits=' + snap.hits + ' live=' + snap.live + ' rd=' + snap.rounds + ' from=' + snap.from + ' err=' + snap.err);
      }
    } catch { /* 取证不许打断渲染 */ }
    return snap;
  } catch { return null; }
}
function blankNoteEnd() {
  const dur = blankOpenAt ? Math.round(performance.now() - blankOpenAt) : 0;
  try {
    if (window.api && window.api.note) {
      window.api.note('BLANK_END', 'dur=' + dur + 'ms fix=' + (blankOpenFix || 'self') + '（heals=' + blankSweepStats.heals + '）');
    }
  } catch { /* 同上 */ }
  blankOpenAt = 0;
  blankOpenFix = '';
}
function viewportPainted() {
  const box = $('#messages');
  if (!box) return false;
  const r = box.getBoundingClientRect();
  if (r.height <= 0 || r.width <= 0) return false;
  // 判不了就当「画好了」：vm 沙箱桩没有 elementFromPoint（test-view-window 实锤——本函数
  // 现在会被 renderMessages 末尾的 scheduleBlankCheck 定时器调到），此时报白只会去白跑
  // 一趟 healBlankViewport（量高 1px 往返），纯误伤。真机 Chromium 恒有这个 API。
  if (typeof document.elementFromPoint !== 'function') return true;
  const x = r.left + r.width / 2;
  // 三个采样点避开顶部标题带与底部输入区浮层（它们不在 #messages 流内，命中它们不算正文）
  let judged = 0; // 真落在 #messages 里、可以据此判「画没画」的采样点数
  for (const f of [0.3, 0.5, 0.7]) {
    const h = document.elementFromPoint(x, r.top + r.height * f);
    if (!h) continue; // 这点上没元素（在窗口外/被裁掉）：判不了，看下一个采样点
    if (h.closest && h.closest('.msg-bubble')) return true;
    /* 命中 .msg-wrap 的**后代**（.msg-tools 悬浮工具条 / .tool-card 工具卡片 / .msg-meta）＝ 这块真画出来了：
       cv:auto 跳过绘制时整棵子树不可命中（只能拿到 wrap 自己，见 styles.css ④ 的 cv-verify 实锤），
       所以「后代能命中」本身就是「没被跳过」。2026-12 真机 49 份 hits=wrap,wrap,wrap 的 BLANK_SNAP
       里有 20 份 w=x/0（视口 wrap 的 cv 已是 visible，根本不可能被跳过）—— 全是这一类：屏上有内容，
       看门狗却判空白，白跑量高 + 重落 + 整条重渲染。 */
    const wEl = h.closest ? h.closest('.msg-wrap') : null;
    if (wEl) {
      if (h !== wEl) return true;
      /* 命中 wrap 自己：cv 为 visible（末轮豁免 / cv-measure / 展开的思考块）⇒ 内容可见，只是
         采样点落在空区（用户气泡右对齐 + max-width:70%，左半屏就是 wrap 的空地）＝ 不算白。
         只有 cv:auto（可能被跳过绘制）才继续当「可疑」走后面的判定。 */
      let cv = '';
      try { cv = getComputedStyle(wEl).contentVisibility; } catch { cv = ''; }
      if (cv === 'visible') return true;
    }
    /* 命中点在 #messages 里却不在任何 .msg-wrap 的 rect 内（= #messages 自己 / .round 容器）：
       2026-12 真机 4 份 hits=box,box,box 全是「短会话、内容不足一屏」——st=0/763/763、
       end=216、n=2、hm=55：内容只占上面 216px，三个采样点自然落在内容下方的空白区，
       屏上是画着的（旧判据把这一形状也当白，白跑自愈阶梯）。
       判据要带上「有内容」那一半：n=0 / hm=0（正文压根没建出来）时同样是 hits=box，
       那才是真白 —— 所以「有高度>0 的 wrap」与「无滚动空间」必须同时成立才算「不算白」；
       有滚动空间却全落空 = 落进假底，仍算可疑。 */
    if (box.contains && box.contains(h)) {
      if (box.scrollHeight <= box.clientHeight + 1) {
        let anyH = 0;
        for (const w of box.querySelectorAll('.msg-wrap')) {
          const hh = w.getBoundingClientRect().height;
          if (hh > anyH) anyH = hh;
        }
        if (anyH > 0) return true;
      }
      judged++;
    }
  }
  /* 三点全被盖住（judged=0）→ 判不了就当「画好了」，绝不进自愈阶梯：
     2026-12 真机 94 份 BLANK_SNAP 里 13 份是这一形状（hits = cov:set-row / cov:quit-dialog /
     cov:tool-confirm-bar 三连），旧判据把「被设置页盖住」当成「视口没绘制」⇒ 量高 + 重落 +
     1px 往返 + 强制可见 + 整条重渲染全走一遍（屏上本来就没东西可白），是纯白色假警报。
     同上面 vm 沙箱那条口径：**判不了就不判**，只放行「有采样点真落在 #messages 里且不是气泡」。 */
  if (judged === 0) return true;
  return false;
}
function healBlankViewport(why) {
  const box = $('#messages');
  const sess = activeSession();
  if (!box || !sess || !sess.messages.length) return false;
  blankSweepStats.heals++;
  blankSweepStats.lastWhy = why;
  /* 自愈必须**真补绘**：流式那一屏的空白是空气泡（msg.content 收尾才写、DOM 是 renderMessages
     现搭的），量高 / 重落 / 1px 往返一个都不写字 —— 治不了它。清缓存键再补绘，口径同 paintLagSweep。 */
  const liveSt = state.streams.get(sess.id);
  if (liveSt && liveSt.messageId) {
    liveSt.liveText = null;
    liveSt.tailPaintAt = 0;
    liveSt.dirty = true;
    try { updateStreamingNode(liveSt); } catch (e) { noteRenderError('healBlankViewport.updateStreamingNode', e); }
  }
  try { cvColdMeasureNow(box, sess); } catch (e) { noteRenderError('blankSweep.cvColdMeasureNow', e); }
  /* 重落的目标必须是**用户此刻在读的位置**（2026-12 用户实锤「有些对话不白屏，但位置还是变了」）：
     sessScrollSnaps 只在切走那一刻写（rememberScrollSnap），拿它当自愈目标 = 把正在读历史的用户
     拽回「上次离开时」的旧位置；旧快照的 pinned 还会误交/误留跟随权。现抓当前视口锚优先
     （冷区 wrap 的 rect 虽是估值盒，但跨顶线那条 mid 仍是正在读的轮，节点钉靶免疫假总高）；
     现抓不到（视口全落在估值空白区、无 wrap 跨线）才退旧快照，再退真底。 */
  const snap = captureAnchor() || sessScrollSnaps.get(sess.id);
  if (!(snap && restoreAnchor(snap))) {
    box.scrollTop = box.scrollHeight; // 无快照：真底（末轮恒豁免 cv，真底可信）
    noteProgScrollTop(box.scrollTop);
  }
  // 1px 往返：逼 cv 视口相关性重算（等价于用户滚一下滚轮，但阅读位一像素不丢）
  const t = box.scrollTop;
  box.scrollTop = t + 1;
  void box.offsetHeight;
  box.scrollTop = t;
  noteProgScrollTop(box.scrollTop);
  try {
    if (window.api && window.api.note) {
      window.api.note('BLANK_SWEEP', why + ' 视口无绘制 → 量高+重落+1px 往返（heals=' + blankSweepStats.heals + '）');
    }
  } catch { /* 留痕不许打断渲染 */ }
  return true;
}
function blankSweep(now) {
  const sess = activeSession();
  const box = $('#messages');
  /* 屏上没有这块（切到设置/学习页、窗被收起、布局还没铺开）不算「白屏」：旧判据只看
     messages 有没有正文，别的页面把 #messages 收起后 rect.height=0 ⇒ viewportPainted 恒 false
     ⇒ 看门狗照样每 1.5s 记一笔自愈（真机 pid=3728 那 62 秒长跑全程没有 RENDER_ERROR，
     日志只剩 BLANK_SWEEP 刷屏，就是这一形状里的一种）。 */
  const rect = box ? box.getBoundingClientRect() : null;
  if (!sess || !box || !sess.messages.length || sess.loaded === false ||
      document.body.classList.contains('no-msgs') ||
      !rect || rect.height <= 0 || rect.width <= 0) { blankSince = 0; return; }
  blankSweepStats.checks++;
  if (viewportPainted()) {
    blankSince = 0; blankHealsSinceOk = 0; blankBailed = false; blankReleaseForce();
    if (blankOpenAt) blankNoteEnd(); // 画回来了：记一笔「白了多久 + 哪一级拍好的」
    return;
  }
  if (blankBailed) return; // ⑤ 熔断：不再自愈，等换会话 / 重新画出内容来复位
  /* 第一次发现：只记时刻（瞬态空帧不算病）；顺手抓现场 —— 手动抓不可能（白屏一两秒就过去了）。 */
  if (!blankSince) { blankSince = now; blankOpenAt = now; blankOpenFix = ''; blankSnap('dog'); return; }
  if (now - blankSince < BLANK_MIN_MS) return;
  blankSince = now; // 重新计时：自愈后仍没画，下一轮升级
  /* 阶梯（步进，不再归零重来 —— 旧版 rebuild 分支把计数清零，于是「自愈两次→重渲染」可以
     无限循环，真机 heals 冲到 76、重渲染 20 多次而屏上一分钟没变）：
       0/1 量高 + 重落 + 1px 往返（原自愈）
       2   整条重渲染
       3   视口 wrap 强制 content-visibility:visible（唯一能治 cv 停摆的动作）
       4   兜底落真底（末轮恒豁免 cv，必可见）
       5+  熔断：停手 + 留一笔账 */
  const step = blankHealsSinceOk++;
  if (step === 2) {
    blankSweepStats.rebuilds++;
    blankOpenFix = 'rebuild';
    try { renderMessages(); } catch (e) { noteRenderError('blankSweep.renderMessages', e); }
    blankNote('自愈两次仍无绘制 → 整条重渲染');
  } else if (step === 3) {
    blankSweepStats.forces++;
    blankOpenFix = 'force';
    const n = blankForceVisible();
    try { cvColdMeasureNow(box, sess); } catch (e) { noteRenderError('blankSweep.cvColdMeasureNow', e); }
    blankNote('整条重渲染仍无绘制 → 视口 wrap 强制可见（' + n + ' 个）');
  } else if (step === 4) {
    blankOpenFix = 'bottom';
    box.scrollTop = box.scrollHeight; // 无快照：真底（末轮恒豁免 cv，这一落点必可见）
    noteProgScrollTop(box.scrollTop);
    blankForceVisible();
    blankNote('强制可见仍无绘制 → 兜底落真底');
  } else if (step >= 5) {
    blankBailed = true;
    blankOpenFix = 'bail';
    blankSweepStats.bailouts++;
    blankNote('四级阶梯走完仍无绘制 → 熔断：不再自愈，等换屏/交互复位');
  } else {
    blankOpenFix = 'heal';
    healBlankViewport('dog');
  }
}
function scheduleBlankCheck() {
  if (blankCheckTimer) clearTimeout(blankCheckTimer);
  blankCheckTimer = setTimeout(() => {
    blankCheckTimer = 0;
    const sess = activeSession();
    if (!sess || !sess.messages.length || sess.loaded === false) return;
    if (document.body.classList.contains('no-msgs')) return;
    const box = $('#messages');
    const rect = box ? box.getBoundingClientRect() : null;
    if (!rect || rect.height <= 0 || rect.width <= 0) return; // 屏上没这块：不算白
    if (!viewportPainted()) {
      blankSince = 0;
      blankOpenAt = performance.now(); blankOpenFix = 'heal'; // 快路自愈也算一次白屏（记时长用）
      blankSnap('switch');
      healBlankViewport('switch');
    }
  }, 300);
}
Object.assign(globalThis, { viewportPainted, blankSweep, healBlankViewport, scheduleBlankCheck, blankSweepStats, blankReset, blankForceVisible });

/* ---------------- 从磁盘回拽当前会话：把「Ctrl+R」自动化 ----------------
   为什么必须另起一层：上面的 paintLagSweep 比的是「屏上 vs **渲染层内存里**的 msg」。如果内存本身就旧
   （收尾那条 done 没到手 / 分片丢在后台节流里 / 收尾那跳恰好抛了），两边一起旧 ⇒ 自检判不出差异 ⇒
   屏上永远是半句 + 未知，除 Ctrl+R 没有任何出路。真库现场（10-18 16:53，8f3d0d9c…）：
   盘上 2478 字 + deepseek-flash，屏上 2002 字 + 「未知」，Ctrl+R 后立刻变全 —— 正是这一种。
   所以这一层的判据**完全不看流、不看事件**，只问主进程要一份摘要（每条 id + 字数 + 章），
   对不上才把这条会话整条拉回来，并留一笔 RECONCILE。
   代价纪律：摘要几百字节、5 秒一次；只有真不一致才搬整条会话（一次），并只重画当前这一屏。 */
const RECONCILE_MS = 5000;
let reconcileBusy = false;

/* 纯函数（单测 test/test-idle.js [P]）：渲染层内存 vs 盘上摘要，要不要回拽？
   只认「盘上更全」这一个方向 —— 内存更长是流式中的正常形状（盘上落盘可能滞后），不许拿它覆盖。 */
function needsReconcile(memMsgs, diskMsgs) {
  if (!Array.isArray(diskMsgs) || !diskMsgs.length) return false;
  const mem = new Map();
  for (const m of memMsgs || []) if (m && m.id) mem.set(m.id, m);
  for (const d of diskMsgs) {
    if (!d || !d.id) continue;
    const x = mem.get(d.id);
    if (!x) return true;                                    // 盘上多一条：渲染层压根没收到
    const len = String(x.content || '').length;
    if (Number(d.len) > len) return true;                    // 盘上更长：屏上一定停在半句
    if (d.model && String(x.model || '') !== String(d.model)) return true; // 章没盖上（「未知」）
  }
  return false;
}

async function reconcileVisible() {
  if (reconcileBusy) return;
  if (state.draft) return;                       // 草稿还没落盘：盘上没有它，没得对
  const id = state.activeId;
  if (!id) return;
  if (state.streams.has(id)) return;             // 还在流：屏故意落后，别跟节拍器抢
  const sess = state.sessions.find((s) => s && s.id === id);
  if (!sess || !window.api || !window.api.sessionDigest) return;
  if (sess.loaded === false) return; // 阶段③：摘要行的 [] 是占位不是「盘上比内存新」，别拿它去对账（ensureLoaded 负责取正文）
  reconcileBusy = true;
  try {
    const d = await window.api.sessionDigest(id);
    if (!d || !d.ok || !Array.isArray(d.messages)) return;
    if (!needsReconcile(sess.messages || [], d.messages)) return;
    const r = await window.api.sessionLoad(id);
    if (!r || !r.ok || !r.session || !Array.isArray(r.session.messages)) return;
    const memLen = (sess.messages || []).reduce((a, m) => a + String((m && m.content) || '').length, 0);
    // 原地替换（保持这个对象在 state.sessions 里的身份：侧栏、流状态都指着它）
    sess.messages = r.session.messages;
    sess.updatedAt = r.session.updatedAt || sess.updatedAt;
    sess.title = r.session.title || sess.title;
    const diskLen = sess.messages.reduce((a, m) => a + String((m && m.content) || '').length, 0);
    // 只在它正显示时重画（后台会话只把数据换掉，等用户切过去自然就是新的）
    const showing = (state.draft ? state.draft.id : state.activeId) === id;
    if (showing) {
      try { renderMessages(); } catch (e) { noteRenderError('reconcileVisible.renderMessages', e); }
    }
    try {
      if (window.api && window.api.note) {
        window.api.note('RECONCILE', '会话 ' + id.slice(0, 8) + ' 内存 ' + memLen + ' 字 → 盘上 ' + diskLen +
          ' 字（' + sess.messages.length + ' 条）' + (showing ? ' 已重画' : ' 仅换数据'));
      }
    } catch { /* 留痕不许打断 */ }
  } catch (e) {
    noteRenderError('reconcileVisible', e);
  } finally {
    reconcileBusy = false;
  }
}

try { window.addEventListener('focus', () => { reconcileVisible(); }); } catch { /* 同上 */ }

/* 只清**这一条流**的指示。removeStallInd() 是全局的（querySelectorAll('.stall-ind')）——多会话并流时
   会把别人那格的也抹掉；「饥饿恢复」是每秒都可能发生的常规路径，不能借它动全局。 */
function clearStallIndFor(st) {
  if (!st) return;
  const wrap = document.querySelector(`[data-mid="${st.messageId}"]`);
  const ind = wrap && wrap.querySelector('.stall-ind');
  if (ind) ind.remove();
}

function removeStallInd() {
  document.querySelectorAll('.stall-ind').forEach((el) => el.remove());
}

/* ---------------- 输入区 ---------------- */

/* 打字路径去强制布局（2026-12 掉帧第三线，「打字路径」小刀）。旧版 autoResize 每个 input
   事件都「写 height:auto → 读 scrollHeight → 写 height」：读夹在两次写中间 = 每次按键两趟
   强制同步布局，长会话里这一趟要重排整页（~90ms 下界，perf-probe 批次 33）。改法：
   ① **只在行数可能变时量高**：缓存「上次量高时的值/高/宽」。值没变 → 不动；
      **纯尾部追加且不带换行**（打字的主形状）→ 行数只可能因「末行折行」而变，问一句
      scrollHeight ≤ 现高（装得下 = 没折行；此刻布局是干净的，读不触发重排）就零写入返回；
      已顶到 200px 封顶的追加连问都不用（高度钳死，追加不可能缩）。
      删字/中间编辑/带换行的粘贴 → 行数真可能变，走重量路。
   ② 宽度/开合等外因不逐键核对（clientWidth 也是几何读）：窗 resize / 开合输入条
      （syncComposerLine）把缓存作废，下次必重量 —— 宽度变了折行数就变了。
      侧栏开合这类不改窗宽的事件靠「装得下」判定兜住：真折行了 scrollHeight > 现高，必进重量路。
   ③ 重量路仍是「auto → 量 → 写」那对读写（行数真变了，这趟省不掉）。
      发送钮状态（updateSendState）不依赖几何，留在事件当拍。
   ⚠ 别把「装得下」快路放宽到删字/中间编辑：内容变**短**时 scrollHeight ≤ 现高恒真，
      放行 = 盒子永不缩回（下方留一截空白）。快路只认纯追加，方向是安全的。
   ⚠ 快路命中后若随后发生**非 autoResize 路径**的高度复位（收起态复位 ''），缓存必须作废
      （invalidateInputFit）—— 否则下次追加对着一个已不存在的现高做判定。 */
let inputFit = { value: null, height: 0, valid: false };
function invalidateInputFit() { inputFit.valid = false; }
function autoResize(force) {
  const el = $('#input');
  if (!el) return;
  updateSendState();
  const v = el.value;
  if (!v) { // 空值复位 ''（自然高 37.5 与收起态同参，开合零位移）；已是 '' 就不写
    if (el.style.height !== '') el.style.height = '';
    inputFit = { value: '', height: 0, valid: inputFit.valid };
    return;
  }
  if (!force && inputFit.valid && inputFit.value !== null) {
    const prev = inputFit.value;
    if (v === prev) return; // 值没变（程序化 input 事件）：高度不可能变
    const pureAppend = v.length > prev.length && v.startsWith(prev) && v.indexOf('\n', prev.length) < 0;
    if (pureAppend) {
      if (inputFit.height >= 200) { inputFit.value = v; return; } // 封顶态：追加只会更满，高度恒 200
      if (el.scrollHeight <= inputFit.height) { inputFit.value = v; return; } // 装得下 = 没折行
    }
  }
  el.style.height = 'auto';
  // 2026-12「无感」：空内容时**不写内联 height**（留 ''）—— 自然高 37.5 与收起态复位后的值同参，
  // 开合零位移。旧版把 scrollHeight 取整成 38 写进去，比自然高多 0.5px，点开那一下整条长 0.5（探针实锤）。
  const h = Math.min(el.scrollHeight, 200);
  el.style.height = h + 'px';
  inputFit = { value: v, height: h, valid: true };
}

/* 附件预览与三条来路（renderAttachRow / maxImageBytes / onPasteImage / attachImage）：
   2026-11-21 第十刀起住在 composer.js（「✕ 按对象删不按下标删」「上限由主进程下发」
   「putAttachment 并进 addFiles 的三个动机」论证在那边头注释），经 globalThis 别名调用。 */

/* ---------------- 主题 ---------------- */

// 主题**模式**：'light' | 'dark' | 'system'（跟随系统）。注意「模式」与「实际生效的深浅」是两件事：
// system 得去问系统。渲染层用 matchMedia 问；主进程按同一个模式设 nativeTheme.themeSource ——
// 那是 Windows **窗体标题栏**深浅的唯一开关（只改页面 CSS 的话，深色界面会顶一条白色标题栏）。
const THEME_MODES = ['light', 'dark', 'system'];

function systemPrefersDark() {
  try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch { return false; }
}

// 模式 → 实际生效的深浅
function resolvedTheme(mode) {
  if (mode === 'dark' || mode === 'light') return mode;
  return systemPrefersDark() ? 'dark' : 'light';
}

// 把模式落到界面：页面 dataset（CSS 看它）/ 高亮主题 / 侧栏图标 / 同步设置里的分段控件 /
// 把模式告诉主进程（窗体标题栏）。**纯展示**：不写 state.settings，落盘由调用点决定
// （点侧栏钮会存盘；boot 只读）。老 preload 没有 setThemeSource 也不能因此抛错。
/* 主题钮三态图标（2026-12 字符→SVG 线性版）：规格与 rail 其余钮一致（24 / 1.8 / round）。
   半圆 half = 跟随系统（原 ◐ 的语义原样：左半实心=暗、右半描线=亮）。
   data-icon 是观测点（e2e 从逐字 textContent 断言改钉它）；innerHTML 只进这三个常量，无用户输入。 */
const THEME_ICONS = {
  light: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.5M12 19v2.5M2.5 12H5M19 12h2.5M5 5l1.8 1.8M17.2 17.2L19 19M19 5l-1.8 1.8M6.8 17.2L5 19"/></svg>',
  dark: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13.5A8 8 0 0 1 10.5 4 8 8 0 1 0 20 13.5Z"/></svg>',
  system: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 0 0 16Z" fill="currentColor" stroke="none"/></svg>',
};

function applyTheme(mode) {
  const m = THEME_MODES.indexOf(mode) >= 0 ? mode : 'system';
  const eff = resolvedTheme(m);
  /* 主题真的变了才挂「一瞬到位」窗口（2026-12，用户实锤「黑切白，思考过程那几个字会跳动、不丝滑」）：
     带 color 过渡的控件（summary/会话标题…）比瞬变的正文/底色慢 120ms 到位，错拍读成「闪/跳」。
     挂 .theme-switching 把这一窗口内的过渡/动画钉到 0.01ms（styles.css），两帧后摘掉 ——
     第一帧让新主题色以 ~0 时长落位，第二帧摘类，之后的悬停/展开动效原样。
     同值重入（boot 回写 / 系统事件没变档）不挂：不产生无谓的全局样式重算。 */
  const root = document.documentElement;
  const changed = root.dataset.theme !== eff;
  if (changed) root.classList.add('theme-switching');
  root.dataset.theme = eff;
  root.dataset.themeMode = m; // 「当前档位」观测点（mask 线条图已随「不要手绘风」退役，字符直接可见）
  if (changed) {
    /* 强制一次同步样式/布局重算：0.01ms 过渡在**本帧内**走到终值。
       不这么做的话，摘类若赶在首次重算前发生，浏览器只看到「旧值→新值、过渡 120ms」，
       错拍原样复发（探针实测：双 rAF 摘类版 bodyColor 第一帧仍是旧值）。 */
    void root.offsetHeight;
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-switching')));
  }
  $('#hljs-dark').disabled = eff !== 'dark';
  $('#hljs-light').disabled = eff !== 'light';
  const btn = $('#theme-toggle');
  if (btn) {
    // 半圆 = 跟随系统（原 ◐ 语义），日/月与原来一致；一档轮换比两个开关少一次「我这是哪一档」的心算。
    // 字符版退役（2026-12 SVG 化）：innerHTML 换整颗图标 + dataset.icon 供观测（e2e 钉它，不再逐字比）。
    const icon = m === 'system' ? 'system' : m === 'dark' ? 'dark' : 'light';
    if (btn.dataset.icon !== icon) { btn.dataset.icon = icon; btn.innerHTML = THEME_ICONS[icon]; }
    btn.setAttribute('aria-label', m === 'system' ? '主题：跟随系统（点击切到浅色）'
      : m === 'dark' ? '主题：深色（点击切到跟随系统）' : '主题：浅色（点击切到深色）');
  }
  syncThemeSeg();
  try { if (window.api && window.api.setThemeSource) window.api.setThemeSource(m); } catch {}
}

// 三档轮换：浅色 → 深色 → 跟随系统 → 浅色
function nextThemeMode(cur) {
  return cur === 'light' ? 'dark' : cur === 'dark' ? 'system' : 'light';
}

/* ---------------- 设置对话框 + 分段控件 + 权限清单 + 导航 + 明文告警（2026-11-30 拆 app.js 第十三刀） ----------------
   实现整体搬进 settings-core.js（UMD，同 ToolConfirm 先例，index.html 里在 app.js 之前加载）：
   renderProviderSelect / closeProviderMenu / switchSettingsProvider / syncProviderToFields /
   syncFieldsToProvider / persistProviderChanges + 四份分段配置与通用实现（批次 19）+
   renderRetentionNote / renderPermissionList / permRowOf / paintPermRow / bindPermissions /
   bindSettingsNav / openSettings / renderKeySecurityNote / checkBaseUrlHint /
   insecureBaseUrl / warnInsecureTransport + activeSettingsProviderId / insecureWarned 两个状态。
   「切模型服务串号」「留空=不改动」「增删立即落盘+拒绝要说话」「分段值语义一致+对不上当场喊」
   「权限失败弹回+只重画一行」「回环不警告+每 URL 只提示一次」论证随实现住那个文件的头注释。
   别名形状照陷阱 93/94/95 三件套：函数挂 globalThis（bind()/boot/e2e 调用点不动）；
   state 活引用 / $ / document / requestAnimationFrame / window.api / THEME_MODES / ICON_CARET
   经 configure 喂；跨族函数走箭头别名层；window.SanchoRouter 经 router() 喂。
   模块本体单测 test/test-settings-core.js（89 断言，此前这一族全仓 0 条）。 */
Object.assign(globalThis, {
  renderProviderSelect: SettingsCore.renderProviderSelect,
  closeProviderMenu: SettingsCore.closeProviderMenu,
  switchSettingsProvider: SettingsCore.switchSettingsProvider,
  syncProviderToFields: SettingsCore.syncProviderToFields,
  syncFieldsToProvider: SettingsCore.syncFieldsToProvider,
  persistProviderChanges: SettingsCore.persistProviderChanges,
  segValuesOf: SettingsCore.segValuesOf, segValueOf: SettingsCore.segValueOf,
  syncSeg: SettingsCore.syncSeg, bindSeg: SettingsCore.bindSeg,
  bindThemeSeg: SettingsCore.bindThemeSeg, syncThemeSeg: SettingsCore.syncThemeSeg,
  bindStartupSeg: SettingsCore.bindStartupSeg, syncStartupSeg: SettingsCore.syncStartupSeg,
  // bindAutorouteSeg / syncAutorouteSeg 已随 ⚡ 退役（2026-12）：设置窗不再有取向分段控件
  bindRetentionSeg: SettingsCore.bindRetentionSeg, syncRetentionSeg: SettingsCore.syncRetentionSeg,
  renderRetentionNote: SettingsCore.renderRetentionNote,
  renderPermissionList: SettingsCore.renderPermissionList,
  permRowOf: SettingsCore.permRowOf, paintPermRow: SettingsCore.paintPermRow,
  bindPermissions: SettingsCore.bindPermissions,
  bindSettingsNav: SettingsCore.bindSettingsNav,
  openSettings: SettingsCore.openSettings,
  renderKeySecurityNote: SettingsCore.renderKeySecurityNote,
  checkBaseUrlHint: SettingsCore.checkBaseUrlHint,
  insecureBaseUrl: SettingsCore.insecureBaseUrl,
  warnInsecureTransport: SettingsCore.warnInsecureTransport,
  revealModelPicker: SettingsCore.revealModelPicker,
  renderModelPicker: SettingsCore.renderModelPicker,
  fetchModelList: SettingsCore.fetchModelList,
  clampPenalty: SettingsCore.clampPenalty,
  saveSettings: SettingsCore.saveSettings,
});
/* ---------------- 隐私与本地数据 + 用量看板（2026-11-30 拆 app.js 第十四刀，拆 app.js 收口） ----------------
   实现整体搬进 privacy-usage.js（UMD，同 SettingsCore 先例，index.html 里在 app.js 之前加载）：
   intOr / fmtBytes / fmtWhen / renderSessionEncNote / setDataStatus / renderDataSummary /
   renderDataDescribe / openDataDir / clearDebugLogs / gcOrphanBlobs / clearDataBackups /
   clearRunLogs / clearSavedKeys / clearEverythingAndQuit / clearAllSessions +
   openUsageDialog / formatTokens / bindPricingRow / pricingRow / renderPricingEditor / savePricing。
   「判定一律在主进程（渲染层不重算孤儿/备份）」「确认先于动作（取消=零 IPC）」
   「clearAllSessions 先掐流+commitPendingDelete 再清状态+saveNow」「一键清干净不动 store.json」
   「清密钥同步内存态」「savePricing 按文档顺序=偏好序」「intOr 的 0 合法」「fmtBytes 与
   text-bits 的 formatBytes 两份口径别合并」论证随实现住那个文件的头注释。
   别名形状照陷阱 93/94/95 三件套：函数挂 globalThis（bind() 调用点不动）；
   state 活引用 / $ / document / confirm / setTimeout 经 configure 喂；window.api 十三个通道包成依赖；
   跨族函数（escapeHtml/syncProviderToFields/commitPendingDelete/clearToolConfirmUI/setSendMode/
   disableInput/renderAttachRow/renderSidebar/renderMessages/saveNow）走箭头别名层。
   **反向接缝**：下面 SettingsCore.configure 的 intOr/fmtBytes/fmtWhen/renderSessionEncNote/
   setDataStatus/renderDataSummary 六个改喂本模块别名（第十三刀留的占位就是等这一刀）。
   模块本体单测 test/test-privacy-usage.js（73 断言，此前这一族渲染层全仓 0 条）。 */
Object.assign(globalThis, {
  intOr: PrivacyUsage.intOr,
  fmtBytes: PrivacyUsage.fmtBytes,
  fmtWhen: PrivacyUsage.fmtWhen,
  renderSessionEncNote: PrivacyUsage.renderSessionEncNote,
  setDataStatus: PrivacyUsage.setDataStatus,
  renderDataSummary: PrivacyUsage.renderDataSummary,
  renderDataDescribe: PrivacyUsage.renderDataDescribe,
  openDataDir: PrivacyUsage.openDataDir,
  clearDebugLogs: PrivacyUsage.clearDebugLogs,
  clearToolOutputs: PrivacyUsage.clearToolOutputs,
  gcOrphanBlobs: PrivacyUsage.gcOrphanBlobs,
  clearDataBackups: PrivacyUsage.clearDataBackups,
  clearRunLogs: PrivacyUsage.clearRunLogs,
  clearSavedKeys: PrivacyUsage.clearSavedKeys,
  clearEverythingAndQuit: PrivacyUsage.clearEverythingAndQuit,
  clearAllSessions: PrivacyUsage.clearAllSessions,
  openUsageDialog: PrivacyUsage.openUsageDialog,
  formatTokens: PrivacyUsage.formatTokens,
  bindPricingRow: PrivacyUsage.bindPricingRow,
  pricingRow: PrivacyUsage.pricingRow,
  renderPricingEditor: PrivacyUsage.renderPricingEditor,
  savePricing: PrivacyUsage.savePricing,
  syncOfficialPricing: PrivacyUsage.syncOfficialPricing,
});
PrivacyUsage.configure({
  document: typeof document !== 'undefined' ? document : null, // 陷阱 95
  $: (sel) => $(sel),
  state, // 活引用（boot 里 Object.assign(state, …) 不换对象；clearAllSessions 的重新赋值也写回同一对象）
  confirm: (m) => confirm(m),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  api: { // window.api 包成依赖（只包本族用到的十三个）
    dataSummary: () => window.api.dataSummary(),
    dataOpenDir: (k) => window.api.dataOpenDir(k),
    egressVolumes: () => window.api.egressVolumes(),
    egressRead: (v) => window.api.egressRead(v),
    dataClearDebug: () => window.api.dataClearDebug(),
    dataClearToolOutputs: () => window.api.dataClearToolOutputs(),
    dataOrphanBlobs: () => window.api.dataOrphanBlobs(),
    dataGcOrphans: () => window.api.dataGcOrphans(),
    dataClearBackups: () => window.api.dataClearBackups(),
    dataClearLogs: () => window.api.dataClearLogs(),
    dataClearKeys: () => window.api.dataClearKeys(),
    dataClearAll: () => window.api.dataClearAll(),
    quitApp: () => window.api.quitApp(),
    chatStop: (id) => window.api.chatStop(id),
    getUsageStats: () => window.api.getUsageStats(),
    updatePricing: (p) => window.api.updatePricing(p),
    syncPricing: () => window.api.syncPricing(),
    fetchBalance: (opts) => window.api.fetchBalance(opts), // 官方余额刷新（2026-12 计量面板重做）
  },
  escapeHtml: (s) => escapeHtml(s),
  syncProviderToFields: (pid) => syncProviderToFields(pid),
  commitPendingDelete: () => commitPendingDelete(),
  clearToolConfirmUI: (keep) => clearToolConfirmUI(keep),
  setSendMode: (m) => setSendMode(m),
  disableInput: (d) => disableInput(d),
  renderAttachRow: () => renderAttachRow(),
  renderSidebar: () => renderSidebar(),
  renderMessages: () => renderMessages(),
  saveNow: (sess) => saveNow(sess),
});
SettingsCore.configure({
  document: typeof document !== 'undefined' ? document : null, // 陷阱 95
  raf: typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame : null,
  $: (sel) => $(sel),
  state, // 活引用（boot 里 Object.assign(state, …) 不换对象）
  api: { // window.api 包成依赖（只包本族用到的三个）
    saveSettings: (p) => window.api.saveSettings(p),
    fetchModels: (p) => window.api.fetchModels(p),
    setPermission: (k, v) => window.api.setPermission(k, v),
  },
  themeModes: THEME_MODES,
  iconCaret: ICON_CARET,
  escapeHtml: (s) => escapeHtml(s),
  prettyModel: (id) => prettyModel(id),
  modelNote: (id, pid) => modelNote(id, pid),
  activeProvider: () => activeProvider(),
  // autoRoutePolicy 接线已随 ⚡ 退役（2026-12）
  parseContextWindow: (v) => parseContextWindow(v),
  applyTheme: (m) => applyTheme(m),
  updateComposerModel: () => updateComposerModel(),
  updateBalanceUI: () => updateBalanceUI(),
  renderMessages: () => renderMessages(),
  showComposerWarn: (m) => showComposerWarn(m),
  // 第十四刀反向接缝：这六个的真源已搬进 privacy-usage.js（第十三刀留的占位就是等这一刀）
  fmtWhen: (ms) => PrivacyUsage.fmtWhen(ms), fmtBytes: (n) => PrivacyUsage.fmtBytes(n),
  intOr: (raw, d, min, max) => PrivacyUsage.intOr(raw, d, min, max),
  renderSessionEncNote: () => PrivacyUsage.renderSessionEncNote(),
  setDataStatus: (m, e) => PrivacyUsage.setDataStatus(m, e),
  renderDataSummary: () => PrivacyUsage.renderDataSummary(),
  // 第四刀（2026-12「设置还是很卡」）：总览改分区懒加载 —— 开设置只重置，进「隐私与数据」才清点
  resetDataSummary: () => PrivacyUsage.resetDataSummary(),
  ensureDataSummary: () => PrivacyUsage.ensureDataSummary(),
  router: () => (typeof window !== 'undefined' ? window.SanchoRouter : null), // getter：热加载途中可能换
  // 显示名真源（2026-12）：设置页的服务商下拉与「显示名」那一行都走它（index.html 在 app.js 之前加载）
  providerNames: (typeof window !== 'undefined' ? window.SanchoProviderNames : null) || null,
});

/* ---------------- 模型列表 + 罚项解析 + 保存（2026-11-30 第十三刀起住在 settings-core.js） ----------------
   fetchedModels / pickerEmptyMsg 两个状态与 revealModelPicker / renderModelPicker /
   fetchModelList / clampPenalty / saveSettings 经 globalThis 别名调用（接线见上面 configure）。
   「获取即清空框但选择不丢」「失败也摊开列表写明原因」「罚项 clamp 而不是丢弃」
   「空框回落默认」「保存成功抹内存明文 Key」「加密被拒勾选框退回」「visionCaps 保留原值」
   论证在模块头注释与 test-settings-core。 */

/* ---------- 学习目录 + 随堂答疑（原第九刀 study-view.js / study-format.js） ----------
   2026-12 整体退役（用户拍板「学习功能是个半残功能我想砍了」）：模块、接线、bind 绑定段、
   index.html 的 🎓 入口与 #study-view/#study-ask markup、主进程 library:tree / library:read /
   study:ask 三通道与 library.js / chat-service.askOnce 全部删除。老库 mode:'study' 会话由
   store.migrateStudyMode 启动时摘标降级（学习规矩逐字保留为会话自定义提示词）。
   历史论证见 git log（批次 48–56）；此处只留退役指针，防止后人按旧 CODEMAP 找回来。 */
/* ---------- 输入区一族（2026-11-21 拆 app.js 第十刀） ----------
   实现（showComposerWarn / clearComposerWarn / updateSendBtn（原 updateSendState）/
   renderAttachRow / maxImageBytes / appendAttachments / reportAttachProblems / addFiles /
   onPasteImage / attachImage / bindDropUpload + 问候语 DEFAULT_GREETINGS / parseGreetings /
   pickGreeting）整体搬进 composer.js（UMD，同 Sidebar 先例，index.html 里在 app.js 之前加载）
   —— 「三条来路一条流水线」「失败只有一处说法（不用 alert）」「一张坏图不牵连整批」
   「✕ 按对象删不按下标删」「拖放三个 preventDefault/Files 判定/计数高亮」「上限由主进程下发」
   「池空回退只有一句」的论证随实现住在那个文件的头注释里，这里只留指针。
   别名形状照陷阱 93/94/95 三件套：函数挂 globalThis（bind() 里 $('#attach-btn') 直接绑
   attachImage、paste 绑 onPasteImage；send()/clearAllSessions 调 renderAttachRow）；
   state.attachments 是共享可变数组，经 attachments() getter 拿活引用就地 push/splice，
   两处「清空」是重新赋值：send 后那处留在 app.js 原地；clearAllSessions 里那处第十四刀起随函数住在 privacy-usage.js；
   updateSendState 名字保留成薄壳（全文件 20+ 调用点不动），真身在模块里叫 updateSendBtn；
   图片显示取址一族（attachmentPart/displaySrcOfPart/onImgError/makeImgMissing）留在 app.js
   （消息渲染也用），经 configure 喂；四个纯判定真源在 text-bits.js，经 configure 喂；
   window.api 两通道（blobsPut/pickImage）包成依赖保持可测；document 喂引用（陷阱 95）。 */
Object.assign(globalThis, {
  showComposerWarn: Composer.showComposerWarn,
  clearComposerWarn: Composer.clearComposerWarn,
  renderAttachRow: Composer.renderAttachRow,
  maxImageBytes: Composer.maxImageBytes,
  appendAttachments: Composer.appendAttachments,
  reportAttachProblems: Composer.reportAttachProblems,
  addFiles: Composer.addFiles,
  onPasteImage: Composer.onPasteImage,
  attachImage: Composer.attachImage,
  attachFile: Composer.attachFile,
  previewAttachment: Composer.previewAttachment,
  bindDropUpload: Composer.bindDropUpload,
  parseGreetings: Composer.parseGreetings,
  pickGreeting: Composer.pickGreeting,
});
Composer.configure({
  document: typeof document !== 'undefined' ? document : null, // 陷阱 95
  $: (sel) => $(sel),
  attachments: () => state.attachments,
  blobsMaxBytes: () => state.blobsMaxBytes,
  isStreaming: () => !!state.streaming,
  inputValue: () => ($('#input') ? $('#input').value : ''),
  updateSendState: () => updateSendState(),
  onWarnChange: () => syncComposerLine(),
  isEphemeralContext: () => isEphemeralContext(),
  attachmentPart: (a) => attachmentPart(a),
  displaySrcOfPart: (p) => displaySrcOfPart(p),
  onImgError: (img, part) => onImgError(img, part),
  makeImgMissing: (part) => makeImgMissing(part),
  planAttach: (list, opt) => planAttach(list, opt),
  formatBytes: (n) => formatBytes(n),
  attachProblemLine: (bad) => attachProblemLine(bad),
  attachSummaryText: (list) => attachSummaryText(list),
  blobsPut: (payload) => window.api.blobsPut(payload),
  pickImage: (opt) => window.api.pickImage(opt),
  pickFile: () => window.api.pickFile(),
  filePreview: (payload) => window.api.filePreview(payload),
  openFilePreview: (info) => openFilePreview(info),
});

/* ---------------- 事件绑定与启动 ---------------- */

function bind() {
  $('#rail-toggle').addEventListener('click', () => {
    document.body.classList.toggle('rail-only');
  });
  // 「收起对话」钮已删（2026-12）：这里原来绑它的一键折叠，现改绑输入条的线钮 —— 点线展开成对话框
  // 线尾风车灌同一张 SVG（与 #send-btn 的风车同形同转；index.html 里留空 span，图形统一住 app.js）
  const lineStop = $('#composer-line .cl-stop');
  if (lineStop) lineStop.innerHTML = WINDMILL_SVG;
  $('#composer-line').addEventListener('click', (e) => {
    // 线尾风车 = 停止生成（2026-12「思考时也变成线」）：不展开、直接停，与框里那颗风车同一个 stopSend。
    // stopPropagation：别让这次点击再冒到 document 的「点框外收回」上（无实害但语义干净）。
    const stop = e.target instanceof Element && e.target.closest('.cl-stop');
    if (stop) { e.stopPropagation(); stopSend(); return; }
    setComposerOpen(true);
  });
  // 键盘可达：线钮本体是 <button>（Enter/空格原生触发 click），风车是嵌在里面的 span[role=button]，
  // 原生 button 不派发嵌套激活 —— 这里补 Enter/空格两键（与原生按钮同语义）。
  $('#composer-line').addEventListener('keydown', (e) => {
    if (!(e.target instanceof Element) || !e.target.closest('.cl-stop')) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    e.stopPropagation();
    stopSend();
  });
  // 点框外空白处 → 收回成线（2026-12 用户原话「我点空白地方它不会回弹到一条线」）。
  // **收回不清草稿**（与 Esc 同口径，线尾小圆点提示「有未发送内容」）—— 旧版怕误触丢字才不收回，
  // 现在收回只是视图态，字一直在，误触零代价。排除区：输入条本体 / 图标栏 / 会话面板 / ⋯菜单 /
  // 任何 dialog 及其内部（设置窗、确认窗里的点击不算「框外」）/ toast（点撤销不该收框）。
  // 待确认条/警告条挂着时 syncComposerLine 会强制展开，这里收不动 —— 安全规矩不变。
  // （2026-12 修订：流式中**不再**强制展开 —— 思考时也保持线态，停止走线尾风车；
  //   待确认条/警告条仍强制展开，那两类收不动的规矩不变。）
  document.addEventListener('click', (e) => {
    if (!composerOpen) return;
    const t = e.target;
    if (!(t instanceof Element)) return;
    if (t.closest('#composer, #rail, #session-panel, dialog, #toast, #undo-toast')) return;
    const om = Sidebar.openMenu();
    if (om && om.contains(t)) return;
    setComposerOpen(false);
  });
  // 轮次上限：失焦即夹回 200，让 9999 这类手滑值在保存前就变成可见的 200。
  // 不用原生 min/max 属性——它们会在提交时拦下整个表单，saveSettings 的 JS 夹取永远执行不到
  // （症状：点保存没反应、重开对话框变回旧值）
  $('#set-maxrounds').addEventListener('change', (e) => {
    const n = parseInt(e.target.value, 10);
    if (Number.isFinite(n) && n > 200) e.target.value = '200';
  });
  $('#composer-mode').addEventListener('click', (e) => { e.stopPropagation(); openModeMenu(); });
  // 点菜单与钮之外的空白处关闭；Esc 关闭并把焦点还给钮；↑↓/Enter 键盘导航（同模型下拉）
  document.addEventListener('click', (e) => {
    const menu = $('#mode-menu');
    if (!menu || menu.hidden) return;
    if (e.target.closest('#mode-menu') || e.target.closest('#composer-mode')) return;
    closeModeMenu();
  });
  document.addEventListener('keydown', (e) => {
    const menu = $('#mode-menu');
    if (!menu || menu.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      modeMenuActive = (modeMenuActive + (e.key === 'ArrowDown' ? 1 : -1) + modeMenuItems.length) % modeMenuItems.length;
      paintModeMenuActive();
    } else if (e.key === 'Enter') {
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (modeMenuItems[modeMenuActive]) pickSessionMode(modeMenuItems[modeMenuActive].dataset.mode);
    } else if (e.key === 'Escape') {
      closeModeMenu();
      $('#composer-mode').focus();
    }
  });
  $('#new-chat').addEventListener('click', newChat);
  $('#theme-toggle').addEventListener('click', async () => {
    // 三档轮换（批次 17）：浅色 → 深色 → 跟随系统 → 浅色。**必须走 nextThemeMode** ——
    // 这里原来是两档（dark ↔ light），只改 applyTheme 不接这条，侧栏钮就永远进不到「跟随系统」
    // （e2e 实测 themeCycleOk=false：第二次点击期望 ◐、实得 ☀）。
    const next = nextThemeMode(state.settings.theme || 'system');
    state.settings.theme = next;
    applyTheme(next);
    await window.api.saveSettings(state.settings);
  });
  $('#open-settings').addEventListener('click', () => openSettings());
  bindSettingsNav(); // 设置窗左分区导航：点击定位 + 滚动反向高亮
  // ⚡ 取向分段控件已退役（2026-12）：模式选择器在输入条上（#composer-mode），不进设置窗
  bindThemeSeg(); // 主题三档：浅色 / 深色 / 跟随系统（批次 17）
  renderPermissionList(); // 权限清单（清单第 11 条）：行由主进程下发的清单渲染
  bindPermissions();      // 开关点一下立即生效（走 app:set-permission，不等「保存」）
  bindStartupSeg(); // 启动落点：新对话 / 上次的对话（批次 17）
  bindRetentionSeg(); // 保存期限四档（清单第 5 条）
  // 跟随系统：系统深浅色**变了**要立刻跟着切（Windows 到点自动切换时不该等到重启才变）
  try {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq && mq.addEventListener) mq.addEventListener('change', () => {
      if ((state.settings.theme || 'system') === 'system') applyTheme('system');
    });
  } catch {}
  $('#open-usage').addEventListener('click', openUsageDialog);
  $('#close-usage').addEventListener('click', () => $('#usage-dialog').close());
  $('#save-pricing').addEventListener('click', savePricing);
  $('#sync-pricing').addEventListener('click', syncOfficialPricing);
  $('#set-debug').addEventListener('change', (e) => {
    $('#debug-panel').hidden = !e.target.checked;
    if (e.target.checked) {
      window.api.getLastDebugLog().then(log => {
        $('#debug-content').textContent = log ? JSON.stringify(log, null, 2) : '暂无调试日志';
      });
    }
  });
  $('#set-plaintext').addEventListener('change', (e) => {
    // 只影响底栏那行小字（真正的落盘在「保存」时，由主进程闸门把关）
    renderKeySecurityNote(e.target.checked);
  });
  // 本地数据的四个动作（批次 3）：全部是 type=button，不触发表单提交；
  // 每个动作都先 confirm 再调主进程 —— 主进程那边不设二次确认，因为它分不清「用户点了确认」与「渲染层被改坏」。
  $('#data-refresh').addEventListener('click', renderDataSummary);
  $('#data-open-dir').addEventListener('click', () => openDataDir('root')); // 打开 userData 本体
  // 破坏性按钮统一走 PrivacyUsage.bindDataActions()（两段式防误删，2026-12「我怕手滑点错」）：
  // 第一次点只武装（变红说话），4 秒内再点同一下才执行；点别处/超时自动解除。
  // 逐个 addEventListener 的老接线已撤 —— 护栏与动作住在一起，加新按钮不会漏包。
// 临时会话（隐私批次 8）：只在内存里活着的对话 —— 不写盘（落盘过滤在 store.diskPayload），退出即弃。
// 与普通会话只差一个 ephemeral 标记：并行流、工具、图片、记账全部照旧。
// 2026-12 入口已砍（用户拍板「很少去点」，方案 A：砍入口留管线）：#new-ephemeral 按钮退役，
// 管线（newChat(true)/落盘过滤/inline 图/eph-note）原样保留。恢复入口时补这一行即可：
// $('#new-ephemeral').addEventListener('click', () => newChat(true));
  PrivacyUsage.bindDataActions();
  $('#set-encrypt-sessions').addEventListener('change', renderSessionEncNote);
  $('#settings-cancel').addEventListener('click', () => $('#settings-dialog').close());
  // 说明文字默认收两行（styles.css .set-desc）：点说明本身钉住展开（.open），再点收回。
  // 委托在表单上：权限清单那几行是 innerHTML 重渲染的，逐行绑会丢。
  $('#settings-form').addEventListener('click', (e) => {
    const d = e.target.closest ? e.target.closest('.set-desc') : null;
    if (d) d.classList.toggle('open');
  });
  // 设置对话框只能通过「保存」或「取消」按钮关闭：
  // 点击遮罩空白处不关闭（防止用户误触丢失填写内容），Escape 键也不关闭
  $('#settings-dialog').addEventListener('cancel', (e) => e.preventDefault());
  $('#settings-form').addEventListener('submit', saveSettings);
  // 填写 API 信息时，在单行输入框里按回车不应触发表单提交——否则对话框会保存并关闭，
  // 用户只是在填字段，观感=窗口莫名关闭。让回车只用于明确点击「保存」按钮时提交。
  $('#settings-form').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const t = e.target;
    if (t && t.tagName === 'INPUT' && ['text', 'password', 'number', 'url'].includes(t.type)) {
      e.preventDefault();
    }
  });
  $('#fetch-models').addEventListener('click', fetchModelList);
  // 显示名是**边打边变**的（由 Base URL 推，2026-12）：敲地址的那一刻名字就该跟着走，
  // 而不是点保存之后才改 —— 后者等于让用户猜「保存后它叫什么」。
  $('#set-baseurl').addEventListener('input', () => { checkBaseUrlHint(); updateBalanceUI(); SettingsCore.refreshProviderNameField(); });
  // 协议下拉（2026-12 多协议）：切换即刷新两条提示（/v1 提示只对 openai 有意义；官方协议给填法提示）
  $('#set-protocol').addEventListener('change', () => { SettingsCore.checkProtocolHint(); checkBaseUrlHint(); });
  // 模型框：触碰（聚焦/输入）时展开已缓存的列表；点选后列表自动收起（renderModelPicker 的点击分支）
  $('#set-model').addEventListener('focus', () => {
    if (SettingsCore.getFetchedModels().length || SettingsCore.getPickerEmptyMsg()) $('#model-picker').hidden = false;
    renderModelPicker();
  });
  $('#set-model').addEventListener('input', () => {
    if (SettingsCore.getFetchedModels().length || SettingsCore.getPickerEmptyMsg()) $('#model-picker').hidden = false;
    renderModelPicker();
  });
  // Provider 管理：自定义下拉（.mini-select），与输入框模型下拉同一套视觉语言
  $('#provider-select').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('#provider-menu');
    if (menu.hidden) {
      menu.hidden = false;
      $('#provider-select').classList.add('open');
    } else {
      closeProviderMenu();
    }
  });
  document.addEventListener('click', (e) => {
    if ($('#provider-menu').hidden) return;
    if (e.target.closest('#provider-menu') || e.target.closest('#provider-select')) return;
    closeProviderMenu();
  });
  $('#add-provider').addEventListener('click', async () => {
    syncFieldsToProvider(); // 先写回旧 provider 的编辑
    const id = 'p' + Date.now();
    // name 只是老库里的遗留字段（2026-12 起显示名由 Base URL 推，见 shared/provider-names.js）：
    // 新加的这家先留空，等用户填了 Base URL，界面上自然就有名字了（不编一个「新建」当名字）。
    state.settings.providers.push({ id, name: '', baseUrl: '', apiKey: '', model: '', protocol: 'openai' });
    state.settings.activeProviderId = id;
    SettingsCore.setFetchedModels([]);
    syncProviderToFields(id); // 显式传入新 id：编辑目标已是新模型服务
    renderModelPicker();
    updateComposerModel();
    await persistProviderChanges(); // 立即落盘：新增后即使直接点取消，provider 也不会丢
  });
  $('#del-provider').addEventListener('click', async () => {
    if (state.settings.providers.length <= 1) return;
    const idx = state.settings.providers.findIndex(p => p.id === state.settings.activeProviderId);
    if (idx < 0) return;
    const goneId = state.settings.providers[idx].id; // 删前记下：后面要靠它数「哪些会话绑着它」
    const goneName = providerLabel(state.settings.providers[idx], state.settings.providers);
    state.settings.providers.splice(idx, 1);
    /* 会话级服务商绑定：被删掉的服务商上可能还挂着会话的绑定。
       回落方向是安全的（boundProvider 认不出 id → 当没绑 → 回落全局激活项，不会发给一家
       已不存在的服务商），但「这条会话发给谁」被悄悄改了 —— 所以要报一声，不能静默。
       **不改写那些会话**：save-one 要求带正文，清一条未加载会话的绑定就得把它的正文读回来，
       代价远大于留一个惰性字段（它已经不起作用，模型签上照实显示回落后的那一家）。 */
    const orphanCount = (state.sessions || []).filter((s) => s && s.providerId === goneId).length;
    if (orphanCount) {
      showToast(`「${goneName}」已删除：${orphanCount} 个会话的服务商绑定已回落默认`);
    }
    state.settings.activeProviderId = state.settings.providers[0].id;
    SettingsCore.setFetchedModels([]);
    syncProviderToFields(state.settings.activeProviderId); // 显式传入回退后的 id
    renderModelPicker();
    updateComposerModel();
    await persistProviderChanges(); // 立即落盘：删除后即使点取消/重启也不会复活（3 个千问复活 bug 的根因）
  });

  // 余额查询：设置对话框内的安静动作（2026-12 恢复，用户明确要）
  $('#balance-query').addEventListener('click', queryBalanceInSettings);
  // 工作目录 / 文档目录：同一个对话框、同一套「填进表单」的动作（第二根批次 36 曾是「资料目录」，
  // 2026-12 取消 —— 与文档目录能力重叠）。点选**不等于保存** —— 路径要先经过 settings:save 才落盘。
  const bindPickDir = (btnSel, inputSel, title) => {
    $(btnSel).addEventListener('click', async () => {
      const r = await window.api.pickWorkspace({ title });
      if (r.ok && r.path) $(inputSel).value = r.path;
    });
  };
  bindPickDir('#pick-workspace', '#set-workspace', '选择工作目录');
  bindPickDir('#pick-docdir', '#set-docdir', '选择文档目录');
  $('#undo-btn').addEventListener('click', undoDelete);
  // 会话内检索（2026-12）：nav-bar「问过的」/ Ctrl+F 唤出，Esc 关闭；输入与命中行的绑定在模块里。
  // 按钮是开关：再点一下收起（用户原话「再点一下这个按钮不会把对话框回收回去」）；Ctrl+F 仍只开不关。
  $('#open-msg-search').addEventListener('click', () => MsgSearch.toggleMsgSearch());
  bindMsgSearch();
  $('#session-search').addEventListener('input', renderSidebar);
  $('#import-session').addEventListener('click', importSession);

  $('#composer-model').addEventListener('click', openModelMenu);
  $('#composer-gen').addEventListener('click', (e) => { if (e && e.stopPropagation) e.stopPropagation(); openGenMenu(); });
  document.addEventListener('click', (e) => {
    if ($('#gen-menu').hidden) return;
    if (e.target.closest('#gen-menu') || e.target.closest('#composer-gen')) return;
    closeGenMenu();
  });
  $('#model-menu-filter').addEventListener('input', renderModelMenuList);
  // 点击菜单与 pill 之外的空白处关闭下拉
  document.addEventListener('click', (e) => {
    if ($('#model-menu').hidden) return;
    if (e.target.closest('#model-menu') || e.target.closest('#composer-model')) return;
    closeModelMenu();
  });
  // 模型下拉键盘导航：↑↓ 移动、Enter 选中、Esc 关闭
  document.addEventListener('keydown', (e) => {
    if ($('#model-menu').hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      // 空列表保护（2026-12 分组重做后可有 0 项：全空/全被过滤掉/各家都还没拉到清单）：
      // `% 0` 得 NaN → modelMenuActive 变 NaN → 之后 Enter 再也选不中（静默坏掉）。
      if (!modelMenuItems.length) return;
      modelMenuActive = (modelMenuActive + (e.key === 'ArrowDown' ? 1 : -1) + modelMenuItems.length) % modelMenuItems.length;
      paintModelMenuActive(); // 底栏的副信息也在里面同步（键盘走到哪只，底栏就说哪只）
    } else if (e.key === 'Enter') {
      if (e.isComposing || e.keyCode === 229) return; // 输入法回车确认候选词，不触发选中
      e.preventDefault();
      if (modelMenuItems[modelMenuActive]) pickModel(modelMenuItems[modelMenuActive].dataset.id, modelMenuItems[modelMenuActive].dataset.pid);
    } else if (e.key === 'Escape') {
      closeModelMenu();
      $('#composer-model').focus();
    }
  });

  initCtxMenu(); // 右键菜单（批次 21）：消息区与输入框的 contextmenu 都在里面绑
  // 原生复制拦截（2026-12「全选图片文字，图片变成图片2个字」）：划选 Ctrl+C 碰到带图消息时
  // 接管成图文整条复制（onMessagesCopy），不碰图的选区一律放行默认行为。
  $('#messages').addEventListener('copy', onMessagesCopy);
  bindDropUpload(); // 拖放上传（批次 22）：document 级 dragenter/over/leave/drop
  initToast(); // 提示面（批次 23）：点掉 / Esc / 鼠标停上去先别消失
  // 📎（2026-12「可以传文件」）：弹小菜单二选一 —— 图片走老路（缩略图），文件走新路（引用+预览）。
  // 不直接把按钮改成选文件：老用户肌肉记忆是「📎=贴截图」，静默换语义比多一次点击更糟。
  $('#attach-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAttachMenu();
  });
  $('#attach-menu-image').addEventListener('click', () => { closeAttachMenu(); attachImage(); });
  $('#attach-menu-file').addEventListener('click', () => { closeAttachMenu(); attachFile(); });
  document.addEventListener('click', (e) => {
    const menu = $('#attach-menu');
    if (menu && !menu.hidden && !(e.target instanceof Element && e.target.closest('#attach-menu'))) closeAttachMenu();
  });
  initFilePreview();
  $('#send-btn').addEventListener('click', () => (state.streaming ? stopSend() : send()));
  $('#input').addEventListener('input', (e) => {
    // 2026-12「bug还在」：收起态打字（IME 候选/程序化 input/焦点漏到隐藏框）必须**当场展开**。
    // 旧版只 autoResize 把 textarea 撑高、row 却仍 hidden ⇒ 文案飘顶/风车居中/橙线掉底的分离态。
    // 有字就开框，让草稿永远落在看得见的框里，而不是撑高一个隐藏的槽。
    if ($('#input').value && !composerOpen) setComposerOpen(true);
    // Word 手感批：IME 组合中（拼音候选未上屏）**不量几何**。候选串每拍都变，逐拍读
    // scrollHeight 会在流式脏布局上强制整页重排；且候选长度来回抖 ⇒ 框高跟着抖（Word 里
    // 候选窗浮动、页面几何纹丝不动）。组合中只刷发送钮（不碰几何），上屏那拍统一量。
    if (e.isComposing) { updateSendState(); return; }
    autoResize(); syncComposerLine();
  });
  // 上屏沿补量：compositionend 后 Chromium 还会派一条 isComposing=false 的 input，
  // 两条路都走 autoResize（幂等、同值不写），谁先到谁量，后到的被 inputFit 快路挡掉。
  $('#input').addEventListener('compositionend', () => { autoResize(); syncComposerLine(); });
  $('#input').addEventListener('paste', onPasteImage);
  $('#input').addEventListener('keydown', (e) => {
    // Escape 收回成线，但**保留草稿**（线上小圆点提示有未发送内容，再点开原样还在）。
    // 模型下拉开着时先让那边关菜单（它的 keydown 先绑、先跑），这里不抢。
    if (e.key === 'Escape') {
      if (!$('#model-menu').hidden) return;
      setComposerOpen(false);
      return;
    }
    if (e.key !== 'Enter') return;
    if (e.isComposing || e.keyCode === 229) return; // 中文输入法回车确认候选词，不发送
    if (e.shiftKey) return; // 换行
    e.preventDefault();
    state.streaming ? stopSend() : send();
  });

  /* 跟随权判定（2026-12 二修，_scratch/follow-yank-probe.js A/C 场景实锤后重做）：
     scroll 事件**不再参与跟随权的交出/重夺**，只刷基线 + 管「回到底部」按钮显隐。
     旧写法 `if (isPinned()) st.follow = true` 分不清滚动是谁造成的：
       · 底部内容收缩（工具条撤除/思考块折叠/底部避让变化）→ 浏览器钳制 scrollTop →
         scroll 事件落点 gap≈0 → 被误判成「用户回到底部」→ 阅读中的 follow=false 被强行重夺（A 场景）；
       · 用户小幅上滚 <80px 仍在吸附区 → wheel 刚交出、同拍 scroll 立刻重夺（C 场景）。
     新口径：**交出/重夺只认真用户手势** —— wheel 向上 / 触摸 / 拖滚动条（pointerdown）交出；
     wheel 向下且已贴底 / 点「回到底部」重夺。程序性落点经 progScrollTops 队列对账（见模块级注释）。 */
  $('#messages').addEventListener('scroll', () => {
    const el = $('#messages');
    if (progScrollTops.length) {
      const expect = progScrollTops.shift();
      // 对得上 = 程序滚的；对不上 = 布局钳制等外因：作废登记。两种都**不判跟随权**（只认手势）
      if (Math.abs(el.scrollTop - expect) >= 2) progScrollTops.length = 0;
    }
    $('#scroll-bottom').hidden = isPinned();
  });
  /* 队列清扫（rAF，隔帧清）：同一帧内多次程序写入只派发**一条** scroll 事件（浏览器按帧合并），
     逐条消费会让登记积压、后续事件对账错位。每两帧把更早留下的登记清掉 —— 留一帧宽限是因为
     scroll 事件可能比写入晚一拍到达（探针 Q 场景实锤：同帧清会把还没对账的登记误杀）。
     挂独立 rAF 链（不碰 tick 泵），无流时也跑（成本 O(1)）。 */
  let progDrainTick = 0;
  (function drainProgScroll() {
    if (++progDrainTick % 2 === 0) progScrollTops.length = 0;
    requestAnimationFrame(drainProgScroll);
  })();
  // 用户主动滚轮/触摸 = 打断缓动动画；向上滚 = 交出跟随权；向下滚且已贴底 = 重夺（真手势才配重夺）
  // 交权统一走 yieldFollow：follow=false 即「不拽」（五修后无锚定维持，清 questionMid 让吸顶条退位）
  const yieldFollow = () => {
    const st = state.streaming;
    if (st) {
      st.follow = false; st.questionMid = '';
      // 滚轮跳修（2026-12）：交权**之前**先停掉在跑的缓动 —— resumeFollow 的 reanchor 缓动
      // 不认 follow（每帧重取 scrollHeight 往底拽），用户滚轮向上时若它还在跑，wheel 交权后
      // 下一帧照样把人拽回底部 = 「一跳一下」的另一半根因（另一半是 cv 高度突变，走锚定）。
      cancelScrollAnim();
    }
  };
  $('#messages').addEventListener('wheel', (e) => {
    cancelScrollAnim();
    blankRearm(); // 用户手势 = 白屏看门狗的新一次机会（熔断后滚一下要能再试一轮）
    if (!state.streaming) return;
    if (e.deltaY < 0) yieldFollow();
    else if (e.deltaY > 0 && isPinned()) state.streaming.follow = true;
    // 用户自己滚了 = 锚的视口位置变了，不是内容漂了：作废阅读锚，下一帧按新位置重立基线
    ScrollMap.invalidateReadAnchor();
  }, { passive: true });
  $('#messages').addEventListener('touchstart', () => {
    cancelScrollAnim();
    blankRearm();
    yieldFollow();
    ScrollMap.invalidateReadAnchor();
  }, { passive: true });
  // 拖滚动条/点滚动槽 = 阅读手势：先交出（scroll 事件不再重夺，拖回底部想恢复跟随走 wheel 向下或「回到底部」）
  $('#messages').addEventListener('pointerdown', () => {
    cancelScrollAnim();
    blankRearm();
    yieldFollow();
    ScrollMap.invalidateReadAnchor();
  });
  /* 滚动条淡出（2026-12 细线式重设计的第②态）：滚轮/触摸阅读时 body.is-scrolling → thumb 更淡。
     只认 wheel/touchmove 这两个**用户手势**，不挂 scroll 事件 —— 流式自动滚底每帧都派发 scroll，
     挂上去会让细线在整段输出期间常驻淡态、静止后还闪一下（且与跟随权判定层无关，别搅进去）。
     停手 1s 摘类；鼠标进滑轨的显形态走纯 CSS :hover，优先级压过淡态，互不打架。
     捕获阶段挂 document：侧栏/设置窗/学习视图里的滚动同样吃到淡出，不用逐容器接线。 */
  let sbFadeTimer = null;
  const sbFade = () => {
    document.body.classList.add('is-scrolling');
    clearTimeout(sbFadeTimer);
    sbFadeTimer = setTimeout(() => document.body.classList.remove('is-scrolling'), 1000);
  };
  document.addEventListener('wheel', sbFade, { passive: true, capture: true });
  document.addEventListener('touchmove', sbFade, { passive: true, capture: true });
  /* 滚动条第③态（进槽带平滑变粗）已迁去 src/renderer/sb.js 的自绘 DOM 滚动条：
     原生伪元素上「平滑变粗」是 Chromium 死路（border/width 状态切换不重绘 + Fluent overlay
     满槽跳变，像素探针实锤，见 styles.css 滚动条段注释）。这里只留第②态的 wheel/touch 淡出。 */
  // 键盘阅读手势（焦点在消息区/正文时）：向上类按键交出跟随权
  document.addEventListener('keydown', (e) => {
    if (!state.streaming) return;
    const inMsgs = $('#messages').contains(document.activeElement) || document.activeElement === document.body;
    if (!inMsgs) return;
    if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') { yieldFollow(); ScrollMap.invalidateReadAnchor(); }
  });
  $('#scroll-bottom').addEventListener('click', () => resumeFollow()); // 主动回底 = 显式恢复跟随权（maybeScroll(true) 现在尊重阅读意图，见 scroll-map.js）

  // 代码复制与消息工具条：委托监听，整体重渲染不丢
  $('#messages').addEventListener('click', async (e) => {
    const btn = e.target.closest('.copy-btn');
    if (btn) {
      const code = btn.closest('.code-block').querySelector('pre code');
      if (!code) return; // async 处理器里不能靠同步抛错收场：抛出去只会变成一条没人看的 unhandled rejection
      // 复制走主进程（copyTextToClipboard / 陷阱 53）：**失败必须有形** —— 旧写法只有 .then，
      // promise 一 reject 界面上一个字都不变，看起来就是「这个按钮坏了」。
      const ok = await copyTextToClipboard(code.innerText);
      btn.textContent = ok ? '已复制' : '复制失败';
      btn.classList.toggle('copy-failed', !ok);
      setTimeout(() => {
        btn.textContent = '复制';
        btn.classList.remove('copy-failed');
      }, ok ? 1500 : 2500); // 失败多留一秒：一闪而过的「复制失败」等于没说
      return;
    }
    const tool = e.target.closest('.msg-tools button');
    if (tool) {
      const wrap = tool.closest('.msg-wrap');
      const mid = wrap.dataset.mid;
      const sess = activeSession();
      const msg = sess && sess.messages.find((m) => m.id === mid);
      if (!msg) return;
      if (tool.classList.contains('tool-copy')) {
        // 与代码块那颗同一个出口、同一条纪律：成功打勾，失败要有形（红 × + 悬停说明），
        // 不许再出现「点了没反应」（陷阱 53）。
        copyTextToClipboard(msg.content || '').then((ok) => {
          if (ok) {
            tool.innerHTML = ICON_CHECK;
            setTimeout(() => (tool.innerHTML = ICON_COPY), 1500);
            return;
          }
          tool.innerHTML = ICON_CROSS;
          tool.classList.add('copy-failed');
          tool.title = '复制失败：没写进系统剪贴板';
          setTimeout(() => {
            tool.innerHTML = ICON_COPY;
            tool.classList.remove('copy-failed');
            tool.removeAttribute('title');
          }, 2500);
        });
      } else if (tool.classList.contains('tool-edit')) {
        // 编辑重发：把这一轮放回输入框（文字 + 图），再把那一轮删掉（删除有 10 秒撤销窗口）。
        // 文字与图一起回填，所以「重发」是真整条重发；只回文字不回图 = 静默丢图（见 composerFromMessage）。
        const back = composerFromMessage(msg);
        $('#input').value = back.text;
        appendAttachments(back.attachments); // 唯一的 push 点：push 与重画成对（没有图时它什么都不做）
        autoResize();
        deleteRound(mid);
        setComposerOpen(true); // 回填的草稿必须看得见：线态下 focus 一个 hidden 输入框等于没聚焦
        $('#input').focus();
      } else if (tool.classList.contains('tool-del')) {
        deleteRound(mid);
      }
      return;
    }
    const thumb = e.target.closest('img.thumb');
    if (thumb) openImageViewer(thumb);
  });

  // 消息容器底部避让 = 输入框实际高度 + 8，末行永不被压住。
  // 2026-12 二修：只量**流内几何**（offsetHeight 会把悬浮的工具进度条/回到底部排除在外吗？
  // 不会 —— absolute 子元素本就不进 offsetHeight；但确认条/警告条/附件行是流内的，必须进）。
  // 2026-12 四修（用户「输出框和输出内容有很大缝隙空白」，gap9/10 探针逐段归因）：余量 24→8。
  // 落底时可见空白 = 本余量 + .msg-ai 轮间呼吸 28px（margin 不计入 rect，旧探针看不见它），
  // 24+28=52px 读起来像断开；8+28=36px 与轮间节奏同档。避让语义不变：末行仍在输入条上方 8px。
  // 挂到 globalThis：tool-confirm.js 挂确认条后要当场对账一次（不等 ResizeObserver 下一帧）。
  // 2026-12 打字路径小刀：读（offsetHeight）与写（paddingBottom）合进 rAF，一帧至多一次 ——
  // ResizeObserver / resize / 确认条挂摘可能同拍触发多次，旧写法每次都「读→写」，
  // 第二次起读到的都是被前一次写脏的布局 = 每次一趟整页强制重排。合并后一帧只付一次；
  // 同值不写：padding 没变就不碰 style（不标脏布局，scroll-map 的几何读跟着受益）。
  let fitRaf = 0;
  const fitMessagesPaddingNow = () => {
    const want = $('#composer').offsetHeight + 8 + 'px';
    const box = $('#messages');
    if (box.style.paddingBottom !== want) box.style.paddingBottom = want;
  };
  const fitMessagesPadding = () => {
    if (fitRaf) return;
    // rAF 缺席（vm 沙箱桩）时同步落：语义退回旧版「当场对账」，不许静默丢一次避让
    if (typeof requestAnimationFrame !== 'function') { fitMessagesPaddingNow(); return; }
    fitRaf = requestAnimationFrame(() => { fitRaf = 0; fitMessagesPaddingNow(); });
  };
  globalThis.fitMessagesPadding = fitMessagesPadding;
  new ResizeObserver(fitMessagesPadding).observe($('#composer'));
  window.addEventListener('resize', () => { invalidateInputFit(); fitMessagesPadding(); });
  // ↑ 原地形作废（invalidateCvHeights）已挪给下面那只按**宽度**判的 ResizeObserver：
  //   resize 也含「只改高度」的缩放，那时折行一变不变、账本来还是对的，白作废一次就是一次白屏（十三修）。
  /* 白屏十三修（2026-12，用户「开始不会，我一点这个按钮（☰）就开始白了一下，然后又好了」）：
     这个钮只切 body.rail-only，而 #rail / #session-panel 都是 position:absolute、#main 是 inset:0
     ⇒ **消息列宽度一像素都不变**（railtoggle 探针实锤：点前点后 w=1186 / wrapW=880 同值）。
     旧代码按「侧栏开合 → 栏宽变 → 折行变」的假设在这儿调 invalidateCvHeights()，代价是把
     已经量好的真高账（cvHeightLedger）全清、所有 wrap 的 inline contain-intrinsic-size 全摘、
     --cv-est 也摘掉 ⇒ 屏外 Wrap 一律跌回 CSS 兜底 420px（真均高 703px），地形当场塌成假高度，
     视口落进空白区 = 白屏。**同一构建 A/B 实锤**（_scratch/railtoggle-ab-probe.js，真库副本
     bc7714fa，每相 14×50ms 采样）：只 toggle ⇒ 14/14 采样 painted 真、--cv-est 恒 703px；
     点完再补一句 invalidateCvHeights()（= 复刻旧 click）⇒ 14/14 全白、--cv-est 703px→(none)、
     整段 700ms 未见恢复。病根就是那半句。
     所以：宽度没变就绝不作废 —— 真宽度变化交给下面那只 ResizeObserver 判（量出来的才算数）。 */
  $('#rail-toggle').addEventListener('click', () => { invalidateInputFit(); });
  /* 地形账的唯一作废判据（宽度）：只有消息列**真的**变宽/变窄（窗 resize、栏拖宽、未来的布局改动）
     才作废真高账。内容增长只改高不改宽 ⇒ 这里不会误触发作废。 */
  {
    const box0 = $('#messages');
    let lastW = 0;
    if (box0 && typeof ResizeObserver === 'function') {
      new ResizeObserver((entries) => {
        const w = Math.round(entries[entries.length - 1].contentRect.width); // 不读几何：RO 自带，零强制布局
        if (lastW && Math.abs(w - lastW) > 1) invalidateCvHeights();
        lastW = w;
      }).observe(box0);
    }
  }
  fitMessagesPaddingNow(); // 首帧同步垫好：boot 后第一次 renderMessages 的落底判定要用真避让值
  initImageViewer(); // 大图查看器：翻页钮/底栏/键盘（←/→/Esc）都在里面绑

}

/* ---------------- 图片大图查看器（2026-12「发了很多图只能一张张开关看」） ----------------
   点开一张缩略图 → 收集**当前会话全部消息里的图片**（按消息顺序、消息内按 part 顺序）成列表，
   ←/→ 键或两侧箭头翻页，Esc / ✕ / 点遮罩空白关闭。列表是打开那一刻的快照（数据 part 不是
   DOM 节点 —— 浏览期间流式重渲染不会把攥着的节点换没）；「引用到输入框」把当前这张收进附件区
   （与右键引用同一条路：appendAttachments 唯一 push 点 + setComposerOpen(true)）。
   点图本身**不关**（旧版点哪都关，翻页浏览时误触最恼人）；关闭只认 ✕ / Esc / 遮罩空白。 */
const imageViewer = { parts: [], index: 0 };

// 别名挂 globalThis（陷阱 93 三件套：vm 沙箱测试靠 ctx[fn] 取；本文件内直呼不受影响）
Object.assign(globalThis, {
  collectSessionImageParts,
  openImageViewer,
  viewerStep,
  closeImageViewer,
  initImageViewer,
  quoteImagePart,
  copyImageToClipboard,
});

function collectSessionImageParts() {
  const sess = activeSession();
  const out = [];
  for (const m of (sess && sess.messages) || []) {
    if (!Array.isArray(m.content)) continue;
    for (const p of m.content) {
      if (p && p.type === 'image_url' && displaySrcOfPart(p)) out.push(p);
    }
  }
  return out;
}

function paintImageViewer() {
  const n = imageViewer.parts.length;
  const i = imageViewer.index;
  const part = imageViewer.parts[i];
  $('#image-overlay-img').src = part ? displaySrcOfPart(part) : '';
  $('#image-overlay-count').textContent = n > 1 ? `${i + 1} / ${n}` : '';
  // 单张时箭头藏掉（不是灰掉）：没有「下一张」就不该摆一颗按不动的钮
  $('#image-overlay-prev').hidden = n <= 1;
  $('#image-overlay-next').hidden = n <= 1;
  $('#image-overlay-prev').disabled = i <= 0;
  $('#image-overlay-next').disabled = i >= n - 1;
}

function openImageViewer(thumb) {
  const parts = collectSessionImageParts();
  // 按 src 对回 part（取址确定性：同一 part 两次取址必得同一串）；对不回就单张兜底 ——
  // 大图永远打得开，翻页列表只是增益，不许因为对不上而把「看图」本身弄坏。
  let idx = parts.findIndex((p) => displaySrcOfPart(p) === thumb.src);
  if (idx < 0) { imageViewer.parts = [{ type: 'image_url', image_url: { url: thumb.src } }]; idx = 0; }
  else imageViewer.parts = parts;
  imageViewer.index = idx;
  paintImageViewer();
  $('#image-overlay').hidden = false;
}

function viewerStep(d) {
  const next = imageViewer.index + d;
  if (next < 0 || next >= imageViewer.parts.length) return;
  imageViewer.index = next;
  paintImageViewer();
}

function closeImageViewer() {
  $('#image-overlay').hidden = true;
  $('#image-overlay-img').removeAttribute('src'); // 解绑大图：留着 src 会让下一张打开前闪一帧旧图
  imageViewer.parts = [];
  imageViewer.index = 0;
}

function initImageViewer() {
  const ov = $('#image-overlay');
  ov.addEventListener('click', () => closeImageViewer()); // 遮罩空白 = 关（图/箭头/底栏各自拦冒泡）
  $('#image-overlay-img').addEventListener('click', (e) => e.stopPropagation());
  $('#image-overlay-bar').addEventListener('click', (e) => e.stopPropagation());
  $('#image-overlay-prev').addEventListener('click', (e) => { e.stopPropagation(); viewerStep(-1); });
  $('#image-overlay-next').addEventListener('click', (e) => { e.stopPropagation(); viewerStep(1); });
  $('#image-overlay-close').addEventListener('click', (e) => { e.stopPropagation(); closeImageViewer(); });
  $('#image-overlay-copy').addEventListener('click', async (e) => {
    e.stopPropagation();
    const part = imageViewer.parts[imageViewer.index];
    if (!part) return;
    const btn = e.currentTarget;
    const ok = await copyImageToClipboard(part); // 失败必须有形（陷阱 53）：按钮自己说「复制失败」
    btn.textContent = ok ? '已复制 ✓' : '复制失败';
    setTimeout(() => { btn.textContent = '复制图片'; }, ok ? 1200 : 2000);
    // 复制完**不关**查看器：用户可能还要接着翻下一张（与「引用」不同 —— 引用的下一步在输入框）
  });
  $('#image-overlay-quote').addEventListener('click', (e) => {
    e.stopPropagation();
    const part = imageViewer.parts[imageViewer.index];
    if (!part) return;
    const ok = quoteImagePart(part);
    const btn = e.currentTarget;
    btn.textContent = ok ? '已引用 ✓' : '引用失败';
    setTimeout(() => { btn.textContent = '引用到输入框'; }, ok ? 1200 : 2000);
    if (ok) closeImageViewer(); // 收进附件区就关查看器：用户的下一步在输入框（图已展开可见）
  });
  // 键盘：只在查看器开着时接管（←/→ 翻页、Esc 关）。绑 document 且先于其它 keydown 判断 ——
  // 查看器开着时它是全屏遮罩，输入框的 Esc/方向键语义不该同时生效。
  document.addEventListener('keydown', (e) => {
    if ($('#image-overlay').hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeImageViewer(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); viewerStep(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); viewerStep(1); }
  }, true); // capture：抢在输入框/菜单的 keydown 之前
}

/* 图片 part → 附件区（右键「引用到输入框」与大图底栏共用的一条路）。
   形状归一与 composerFromMessage 同一口径：blobRef → {ref} / 内联 dataUrl → {dataUrl}；
   push 走唯一入口 appendAttachments（push 与重画成对），展开输入框让图看得见。 */
function quoteImagePart(part) {
  if (!part) return false;
  const a = part.blobRef ? { ref: part.blobRef, name: part.name }
    : (part.image_url && typeof part.image_url.url === 'string') ? { dataUrl: part.image_url.url, name: part.name }
      : null;
  if (!a) return false;
  appendAttachments([a]);
  setComposerOpen(true); // 线态下收进来的图必须看得见（与编辑重发同一条纪律）
  return true;
}

/* ---------------- 📎 菜单 + 文件预览浮层（2026-12「可以传文件」） ---------------- */
function toggleAttachMenu() {
  const menu = $('#attach-menu');
  if (!menu) return;
  menu.hidden = !menu.hidden;
}
function closeAttachMenu() {
  const menu = $('#attach-menu');
  if (menu) menu.hidden = true;
}

/* 文件预览：点附件 chip 开浮层，主进程读前 8KB（file:preview，判定与 read_file 同一套闸门）。
   防误传的核心一环 —— 文件名会骗人（合同_最终版.pdf vs 合同_最终版2.pdf），内容不会。
   失败也开浮层把原因说出来（静默 = 用户以为按钮坏了）；Esc / ✕ / 点遮罩空白关闭。 */
function openFilePreview(info) {
  const ov = $('#file-preview');
  if (!ov) return;
  $('#file-preview-name').textContent = info.name || '文件';
  $('#file-preview-path').textContent = info.path || '';
  const body = $('#file-preview-body');
  body.textContent = info.ok ? (info.text || '（空文件）') : ('⚠ 无法预览：' + (info.error || '未知原因'));
  body.classList.toggle('fp-error', !info.ok);
  const note = $('#file-preview-note');
  note.textContent = info.ok && info.note ? info.note : '';
  note.hidden = !(info.ok && info.note);
  ov.hidden = false;
}
function closeFilePreview() {
  const ov = $('#file-preview');
  if (ov) ov.hidden = true;
}
function initFilePreview() {
  const ov = $('#file-preview');
  if (!ov) return;
  ov.addEventListener('click', () => closeFilePreview()); // 遮罩空白 = 关
  $('#file-preview-box').addEventListener('click', (e) => e.stopPropagation());
  $('#file-preview-close').addEventListener('click', (e) => { e.stopPropagation(); closeFilePreview(); });
  document.addEventListener('keydown', (e) => {
    if (ov.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeFilePreview(); }
  }, true); // capture：抢在输入框的 Esc 之前（与图片查看器同款）
}

/* 会话历史锁定态（隐私批次 6）：磁盘上的历史是密文，这台机器/这个用户解不开（换机/换用户/钥匙串被重置）。
   与迁移黄条同款，但说的是更重的事 —— 那个状态下主进程**拒绝写盘**（宁可这次改动不落盘，也不能把用户
   攒了很久的历史覆盖成空）。输入框同时锁死，免得用户白写一堆再发现没保存。
   可以点「知道了」关掉（横幅留在这儿反而挡视线），设置页加密开关旁会一直写着当前状态。 */
function showSessionsLockedNotice(reason) {
  if (document.getElementById('sessions-locked-notice')) return;
  const bar = document.createElement('div');
  bar.id = 'sessions-locked-notice';
  bar.className = 'migration-notice';
  bar.setAttribute('role', 'alert');
  const span = document.createElement('span');
  span.textContent = '会话历史暂时打不开：' + (reason || '解密失败') + '。磁盘上那份加密历史原样保留，本窗口不会写入任何东西。';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '知道了';
  btn.setAttribute('aria-label', '关闭提示');
  btn.addEventListener('click', () => bar.remove());
  bar.append(span, btn);
  document.body.appendChild(bar);
}

// 图片外置迁移失败的黄色提示条：只提示不阻断（老格式照常可用、下次启动自动重试）。
// 关掉只作用于本次会话（删掉 DOM 节点即可，不新增任何持久字段）；迁移成功/无需迁移则不出现。
function showMigrationNotice(mig) {
  if (!mig || mig.ok !== false) return;
  if (document.getElementById('migration-notice')) return;
  const bar = document.createElement('div');
  bar.id = 'migration-notice';
  bar.className = 'migration-notice';
  bar.setAttribute('role', 'status');
  const span = document.createElement('span');
  span.textContent = `图片外置未完成：${mig.reason || '未知原因'}。老图片仍能正常显示，下次启动会自动重试。`;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '知道了';
  btn.setAttribute('aria-label', '关闭提示');
  btn.addEventListener('click', () => bar.remove());
  bar.append(span, btn);
  document.body.appendChild(bar);
}

/* ---------------- 右键菜单（批次 21；2026-11-21 拆 app.js 第五刀） ----------------
   实现（ctxCopyItems / ctxInputItems / ctxMenuEl / closeCtxMenu / openCtxMenu / activateCtxItem /
   initCtxMenu + ctxState）整体搬进 ctx-menu.js（UMD，同 ContextGuard 先例，index.html 里在
   app.js 之前加载）—— 批次 21 的三条纪律（唯一写出口 / 失败必须有形 / 不为空弹菜单）与
   「故意不做粘贴」的论证随实现住在那个文件的头注释里，这里只留指针。
   别名形状照陷阱 93 三件套：函数挂 globalThis（vm 沙箱靠 ctx[fn] 取，test-ctx-menu 就靠它）；
   碰 app.js 真源的三样（$ / activeSession / copyTextToClipboard）经 configure 喂进模块 ——
   箭头函数在沙箱里求值、读沙箱全局，spy 换得掉（陷阱 94）。ctxState 收编进模块（无第二引用点）。 */
Object.assign(globalThis, {
  ctxCopyItems: CtxMenu.ctxCopyItems,
  ctxInputItems: CtxMenu.ctxInputItems,
  ctxMenuEl: CtxMenu.ctxMenuEl,
  closeCtxMenu: CtxMenu.closeCtxMenu,
  openCtxMenu: CtxMenu.openCtxMenu,
  activateCtxItem: CtxMenu.activateCtxItem,
  initCtxMenu: CtxMenu.initCtxMenu,
});
CtxMenu.configure({
  $: (sel) => $(sel),
  activeSession: () => activeSession(),
  copyTextToClipboard: (t) => copyTextToClipboard(t),
  // 引用图片（2026-12「发出去的图引用不了」）：消息里的 image_url part → 附件区。
  // 真身 quoteImagePart（大图底栏共用同一条路），此处只走箭头别名层（陷阱 94）。
  quoteImage: (part) => quoteImagePart(part),
  // 复制图片（2026-12「为什么我不能右键直接复制图片」）：真身 copyImageToClipboard
  // （→ 主进程 app:copy-image，位图进系统剪贴板；大图底栏共用同一条路）。
  copyImage: (part) => copyImageToClipboard(part),
  // 图文整条复制（2026-12「点问题只能复制文字不能复制图片」）：真身 copyMessageToClipboard
  // （→ 主进程 app:copy-message，text/plain + text/html + 首图位图一次原子写入）。
  copyMessage: (text, parts) => copyMessageToClipboard(text, parts),
  // 粘贴（2026-12 用户点名「输入框右键没有粘贴」）：读一次剪贴板文字，走主进程
  // app:read-clipboard（渲染层唯一的读剪贴板出口，权限清单 clipboardRead 单独管）。
  // canPaste：权限项开着才摆「粘贴」——不摆一条注定失败的菜单项（老纪律）。
  // 判据与 settings-core 的权限行同一份口径：缺字段算开（主进程归一化的那份）。
  readClipboard: () => window.api.readClipboard(),
  canPaste: () => ((state.settings && state.settings.permissions) || {}).clipboardRead !== false,
  textOfContent: (c) => textOfContent(c), // 真源 route-wire：part 数组不许糊成 [object Object]
  displaySrcOfPart: (p) => displaySrcOfPart(p), // 右键缩略图按 src 对回 part 用同一把取址尺
  document: typeof document !== 'undefined' ? document : null,
  window: typeof window !== 'undefined' ? window : null,
  Event: typeof Event !== 'undefined' ? Event : null, // DOM 全局必须喂引用：模块闭包在 node realm，裸写 document 在 vm 测试里必抛（见模块头注释）；typeof 守卫 = 宽松桩缺 Event 也不在装载期抛
});

/* ---------------- 附件统一入口（批次 22，清单第 12 条「上传文件/图片统一管理」）----------------
   2026-11-21 第十刀起 appendAttachments / reportAttachProblems / addFiles / bindDropUpload
   整体住在 composer.js（「三条来路一条流水线」四条纪律、「这一批没做的：非图片文件三条路」
   的论证都在那边头注释），经 globalThis 别名调用。
   四个纯函数（formatBytes / planAttach / attachProblemLine / attachSummaryText）真源在
   text-bits.js（第三刀），composer.js 经 configure 喂。
   ⚠ 设置窗那个 fmtBytes（隐私批次 2/3）是**另一份口径**，不在这一族里 —— 别顺手合并。 */

/* ---------------- 提示面（批次 23；2026-11-21 拆 app.js 第六刀） ----------------
   实现（toastMs / hideToast / showToast / initToast + toastTimer/toastKind +
   normalizeImported / importOutcomeText / importSessionFiles）整体搬进 feedback.js
   （UMD，同 CtxMenu 先例，index.html 里在 app.js 之前加载）—— 批次 23 的「七面分工表」、
   两条纪律（模态只许破坏性操作 / 不回话一律非模态）与导入会话「部分成功必须说出来」的论证
   随实现住在那个文件的头注释里，这里只留指针。
   别名形状照陷阱 93/94/95 三件套：函数挂 globalThis（test-feedback 全走 ctx.x）；
   碰 app.js 真源的四样（api / sessions / saveNow / renderSidebar / uid）经 configure 走
   箭头函数别名层 —— test-feedback 用 saveNow = spy 换全局绑定钉「零成功不惊动磁盘」，
   直呼闭包会让 spy 静默失效（陷阱 94）；document 喂引用（陷阱 95，typeof 守卫）。
   sessions 喂的是 state.sessions 的活引用（导入 push 的就是它）。 */
Object.assign(globalThis, {
  toastMs: Feedback.toastMs,
  hideToast: Feedback.hideToast,
  showToast: Feedback.showToast,
  initToast: Feedback.initToast,
  normalizeImported: Feedback.normalizeImported,
  importOutcomeText: Feedback.importOutcomeText,
  importSessionFiles: Feedback.importSessionFiles,
});
Feedback.configure({
  document: typeof document !== 'undefined' ? document : null, // 陷阱 95：模块闭包在 node realm，DOM 全局必须喂引用
  api: () => window.api,
  sessions: () => state.sessions,
  saveNow: (sess) => saveNow(sess),
  renderSidebar: () => renderSidebar(),
  uid: () => uid(),
});

/* 孤儿 assistant：空正文、无工具、无 error、也没盖 stopped —— 说明**收尾该跑到的地方一个都没跑到**
   （渲染层重载 / 硬杀进程时正生成）。真库实测（2026-10-18）：33 条空 assistant，其中 23 条是这个形状，
   用户当天按过很多次 Ctrl+R，而 Ctrl+R 会重建渲染层、把 state.streams 整条丢掉 ⇒ 那条流再也没人收尾。
   为什么必须标：屏上只剩一个空白气泡，既不说「没成功」也不给「继续生成」，用户只能重发一遍 ——
   于是历史里又多一条空的，而他始终不知道发生过什么。
   只在**真改了东西**时落一次盘（首次启动一次，之后每次都是 0 条，不产生额外写盘）。 */
function isOrphanAssistant(m) {
  if (!m || m.role !== 'assistant') return false;
  if (String(m.content || '').length) return false;              // 有正文：正常回答，不归这条管
  if (m.tool_calls && m.tool_calls.length) return false;         // 工具轮：正文本来就可能空着
  if (m.error || m.stopped || m.truncated) return false;         // 已经有人给它盖过章（失败/停止/截断）
  return true;
}

function markOrphanAssistants(onlySess) {
  let n = 0;
  const touched = [];
  /* 阶段③（2026-12-01）：只标**已加载**的会话 —— 摘要行的 messages 是占位 []，遍历它
     是静默空转（不崩不红、功能消失）。未加载行的补标由 ensureLoaded 在正文到位那一刻做，
     开机全库补标由主进程 lean 下发前做（ipc.js）—— 三处合起来覆盖面与旧全库遍历相同。 */
  const list = onlySess ? [onlySess] : (state.sessions || []).filter((s) => s && s.loaded !== false);
  for (const sess of list) {
    let hit = false;
    for (const m of sess.messages || []) {
      if (!isOrphanAssistant(m)) continue;
      m.stopped = true;
      m.stoppedOrphan = true; // 渲染层据此改文案：不许把「没收尾」说成「你按了停止」
      n++;
      hit = true;
    }
    if (hit) touched.push(sess);
  }
  if (n) {
    try { if (window.api && window.api.note) window.api.note('ORPHAN_EMPTY', '空 assistant 补标 stopped ' + n + ' 条'); } catch { /* 留痕不许打断启动 */ }
    // 锁定态主进程拒收写盘，别去撞（屏上照样标，只是这次存不下）。
    // 逐条 save-one（2026-12-01）：开机补标只动了这几条会话，无参 scheduleSave() 是整库 ——
    // 真库上一次 5–11s，恰好落在启动窗口里（用户报「开启时间长」的其中一刀）。
    if (!state.sessionsLocked) { for (const sess of touched) scheduleSave(sess); }
  }
  return n;
}

(async function boot() {
  const s = await window.api.getState();
  state.settings = s.settings;
  // 权限清单（清单第 11 条）：清单本体由主进程下发（名字/说明的真源在 src/main/permissions.js），
  // 开关状态用主进程归一化过的那份 —— 渲染层不自己实现「缺字段算开」，免得出现第二份真源。
  state.permissionCaps = Array.isArray(s.permissionCaps) ? s.permissionCaps : [];
  // 保存期限（清单第 5 条）：四档的名字/说明同样由主进程下发（界面不抄文案），
  // 外加**上次启动清理的结果** —— 界面据此说「这次开机擦掉了什么」，而不是让用户猜它到底生效没有。
  state.retentionTiers = Array.isArray(s.retentionTiers) ? s.retentionTiers : [];
  state.retentionReport = s.retentionReport || null;
  state.sessions = s.sessions || [];
  state.secureStorage = !!s.secureStorage; // 主进程告知密钥落盘是否已用系统加密（设置页据此显示状态）
  state.blobsMaxBytes = Number(s.blobsMaxBytes) || 0; // 图片体积上限由主进程下发（渲染层不再写 8MB 字面量）
  state.sessionsLocked = !!s.sessionsLocked; // 会话历史锁定态（隐私批次 6）：主进程拒绝写盘，界面必须说话
  state.sessionsLockedReason = s.sessionsLockedReason || '';
  markOrphanAssistants(); // 先把「收尾没跑到」的空回答标成已中断（屏上不许出现既无失败提示又无继续按钮的空气泡）
  showMigrationNotice(s.blobsMigration); // 迁移失败 → 一次性黄条（成功/无迁移不出现）
  if (state.sessionsLocked) {
    showSessionsLockedNotice(state.sessionsLockedReason);
    disableInput(true); // 发出去也存不下（主进程拒绝覆盖那份密文），先别让用户白写
  }
  // 最近一次保存失败（含「加密失败」这种不该静默的情况）：开机就在输入条上方说一次
  if (s.storeSaveError) showComposerWarn('⚠ 上一次改动没能写入磁盘：' + s.storeSaveError);
  applyTheme(state.settings.theme || 'system');
  // 启动落点（批次 17）：默认落在**新对话主页** —— 不替用户挑一条会话（老行为是自动选中最近的
  // 那条，一打开就是上次的上下文）。想回到上次那个，在设置里选「上次的对话」。
  // 这里直接造空草稿而不是调 newChat()：newChat 会抢焦点、且它的「已有草稿就返回」守卫
  // 会在后续点 ＋ 时早退（草稿空着本来就该复用，这里是**首次**建，走同一条数据形状）。
  // 草稿不落盘（store.diskPayload 过滤 ephemeral/draft），退出即弃。
  if (state.settings.startupMode === 'last' && state.sessions.length) {
    state.activeId = [...state.sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0].id;
    /* 阶段③：启动落点是「上次的对话」时，那条会话还是摘要行 —— 先画占位再异步取正文，
       到位后只有落点没变才重画（与 switchSession 同一条纪律）。默认落点（新对话草稿）
       不预取任何正文：开机零正文 IPC，这正是这一刀的收益来源。 */
    const lastSess = state.sessions.find((s) => s && s.id === state.activeId);
    if (lastSess && lastSess.loaded === false) {
      ensureLoaded(lastSess).then((ok) => {
        if (ok && !state.draft && state.activeId === lastSess.id) { renderMessages(); syncMsgSearch(); }
      });
    }
  } else {
    state.draft = { id: uid(), title: '新对话', createdAt: Date.now(), updatedAt: Date.now(), messages: [] };
  }
  document.body.classList.add('rail-only'); // 默认沉浸式：会话面板收起，点 ☰ 展开
  bind();
  updateComposerModel();
  updateSendState();
  renderSidebar();
  renderMessages();
  requestAnimationFrame(tick);
  setInterval(renderDog, RENDER_DOG_MS); // 渲染看门狗（批次 34）：这条不依赖 rAF —— 帧停了它照样跑
  /* 从磁盘回拽当前会话（把「Ctrl+R」自动化）：定时器放在这个 IIFE 里，与 renderDog 同一条纪律 ——
     顶层再起一个 repeating timer 会让**跑 app.js 的测试**（test-smooth-pace / test-ui-surfaces 用的是
     真 Node 定时器）永远退不出进程（实测：摘要都打完了，命令还在挂）。 */
  setInterval(() => { reconcileVisible(); }, RECONCILE_MS);
  // 启动失败防线收口（boot-fail.js）：boot 走到这里 = 渲染层完整活着，此后运行时错误
  // 归错误条/toast 体系管，不再触发「没能完整加载」横幅（缺席时静默跳过，单测沙箱没有它）。
  if (window.SanchoBootFail && typeof window.SanchoBootFail.markBootOk === 'function') window.SanchoBootFail.markBootOk();
})();

// 工具确认条渲染的安全边界（renderToolConfirmBarSafely）：2026-11-21 第十一刀起住在
// tool-confirm.js（TDZ 事故原型 + 兜底三件事 + finally 无条件解锁的论证在那边头注释），
// 经 globalThis 别名调用（onToolCall / revokeEditTrust）。

/* 表格有内容没能显示出来时，在界面上说一句话（2026-10-20「同一个表格 prompt，千问那边总是塌」排查）。
   为什么必须有：marked 对「行比表头多一格」是**静默丢最后一列**，界面上看起来只是一张少了一列的
   卡片 —— 比整表塌成 <p> 更难发现；用户不会知道自己的备注被吞了。
   提示挂在正文里、跟警告色走（.md-warn），不打断阅读。重复渲染不会叠加：renderMarkdown 每帧
   先整体重置 innerHTML，本函数只是在末尾补一个节点。 */
function showTableWarn(container, warnings) {
  const list = warnings || [];
  if (container.dataset) {
    if (list.length) container.dataset.tableWarn = list.map((w) => `${w.kind}@${w.line}`).join(',');
    else delete container.dataset.tableWarn;
  }
  if (!list.length) return;
  console.warn('[table] 有内容没能显示出来：', list);
  const lost = list.filter((w) => w.kind === 'extra-cells').length;
  const note = document.createElement('div');
  note.className = 'md-warn';
  note.textContent = lost
    ? `这张表有 ${lost} 行的格子数比表头多，多出来的内容没能显示（原文里还在，可选中消息复制）`
    : '这张表的格式有问题，可能有内容没能显示';
  container.appendChild(note);
}
