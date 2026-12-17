// chat-service.js — 流式请求与 SSE 解析（全部在主进程，无 CORS 问题）。
// 协议（2026-12 改善批次）：内部统一说 OpenAI 方言；anthropic / gemini 由 shared/protocol.js
// 在出网前翻译请求、收流时翻译回 OpenAI chunk —— 重试/中止/空闲计时/工具循环/台账全部零改动。
// params.protocol 缺省 = 'openai' = 恒等变换（老用户逐字节同旧，test-protocol [1] 钉住）。
// 出网一律过 http-fetch.js（2026-12）：Electron 主进程走 net.fetch（Chromium 网络栈，吃系统代理/PAC）；
// 纯 node（单测/工具）回落全局 fetch，行为与从前逐字相同。别再在这里裸调 fetch —— test-http-fetch [7] 会红。
const { httpFetch } = require('./http-fetch');
const protocolLib = require('../shared/protocol'); // 纯函数、无状态（UMD）：顶层 require 不破坏 fresh.js 热更前提

// 名字别叫 tools：startChat 里 `const { tools } = params` 是「工具 schema 数组」，会把这个模块整个遮蔽掉
// （踩过：调 tools.annotateRedirectWarnings 报 is not a function）
const fresh = require('./fresh');
const streamLog = require('./stream-log'); // 开发期取证：START/STOP/RESUME/ABORT_ALL 写 <userData>/logs/streams.log
// 惰性取 tools：tools.js 无状态，改磁盘即刻生效；名字仍叫 toolLib（别叫 tools，会遮蔽 startChat 里的 params.tools）
const toolLib = () => fresh.loadFresh('./tools'); // 落点校验：重定向目标是否越界（随 chat:tool-call 下发，确认条标红）
const blobs = require('./blobs'); // 图片外置（v3）：blobRef → dataUrl 的 hydrate 在这里做（发送前一步）
const egress = require('./egress'); // 出网台账（批次 31）：**每一次真发出去的 HTTP 调用**一行（只记形状，不记正文）
const permissions = require('./permissions'); // 权限清单（清单第 11 条）：工具名 → 能力（判「只读」用它的表，别另写一套）
const sensitive = require('../shared/sensitive'); // 敏感路径真源（批次 31）：只读工具读到 .env/*.pem 之类 → 随 chat:tool-call 下发
/* 敏感只读（批次 31）：判定在**主进程**（真源 src/shared/sensitive.js），随 chat:tool-call 下发。
   形状与 redirectWarnings 一致 —— 按 tool_call_id 索引的 map，渲染层只认这一位（不再自己写正则）：
   原先那份内联正则只在渲染层（app.js），既是全仓唯一一处「主进程没参与」的隐私判定，
   又是一条断言都没有的位置（见 shared/sensitive.js 文件头）。

   两个「为什么这么写」：
     · 「只读」的判据用 permissions.TOOL_CAP（capOfTool(name) === 'readFiles'）而不在这里再列一遍
       工具名：那张表是「工具名 → 能力」的唯一真源，且 test-permissions 有一条跨模块护栏钉着
       「tools.js 里每个工具名都必须在表里」——新加工具忘了登记，那边就红。
     · **不就地往 calls 上挂字段**：calls 随后会被写进下一轮的 tool_calls
       （resumeChat 里 `{ role:'assistant', tool_calls: ctx.toolCalls }`），多出来的字段会跟着进
       发给服务端的请求体。渲染层能读的位必须与出网协议分两条路走。
   判定坏掉时退回「不标记」= 与升级前逐条相同（不许因为一次正则异常把工具循环拦死）。 */
function sensitiveReadsOf(calls) {
  const out = {};
  try {
    for (const c of (Array.isArray(calls) ? calls : [])) {
      const name = c && c.function && c.function.name;
      if (permissions.capOfTool(name) !== 'readFiles') continue;
      if (sensitive.looksSensitiveArgs(c.function && c.function.arguments) && c.id) out[c.id] = true;
    }
  } catch { /* 见上：退回「不标记」 */ }
  return out;
}
const controllers = new Map(); // requestId -> AbortController
const toolContexts = new Map(); // requestId -> { params, toolCalls, round }（工具调用暂停点上下文）
/* 崩溃对账快照（2026-12「刷新丢流」最小档）：每条流在主进程留一份**跨轮累计**的正文/思考/账。
   为什么必须有：正文的唯一保管者一直是渲染层（finalizeStream 才写 msg.content + saveNow），
   渲染层一死（Ctrl+R / 崩溃 / 开发期热重载）这一轮就静默蒸发 —— 而工具副作用已经发生、
   tokens 已经烧掉。「付了钱的内容 + 干过的事」不能押在随时会死的那一层上。
   生命周期与流严格对齐：startChat 首轮登记（round>1 的续轮**不重置**），done/error/stop 摘除。
   快照只活在内存：进程整个死掉时盘上本来就没有这一轮（渲染层没来得及写），对账无从谈起也无需谈起；
   它救的是「主进程还活着、渲染层死了」这一档 —— 恰好是刷新/崩溃/热重载的全部。
   消费方：ipc.js 的 app:get-state（lean 下发前对账写回 store）与 chat:recover（重挂续看，第二档）。 */
const liveStreams = new Map(); // requestId -> { sessionId, messageId, round, answer, think, usageRounds, usage, model, reqModel, providerId, isContinue, phase }
const cancelled = new Set(); // requestId：已点风车停止。工具执行在途时 abort 打不到 fetch，
// 靠这个标记拦住 resumeChat 发起的下一次请求——否则停止后服务器仍会再跑一整轮（烧钱僵尸流）
// 空闲上限分两档（批次 33 拆的，判据见陷阱 81）：首字前 120s（别误杀排队中的慢线）、
// 出内容后 45s（「回答到一半卡死」就是这一档）。`params.idleTimeoutMs` 是**测试/命令行钩子**
// ——今天没有任何产品调用方传它（旧注释把它写得像用户可调，实测是个死旋钮）。
const IDLE_FIRST_MS = 120000;
const IDLE_MID_MS = 45000;
// 纯函数（单测直接喂用例）：这一档该用哪个窗口
function idleWindowMs(hasPayload, override) {
  const o = Number(override);
  if (Number.isFinite(o) && o > 0) return o;
  return hasPayload ? IDLE_MID_MS : IDLE_FIRST_MS;
}
const MAX_TOOL_ROUNDS = 48; // 工具调用循环上限，防止模型陷入死循环（8→16→48：16 轮仍常被长施工链截断，改代码类任务尤其不够）
const MAX_ROUNDS_CEILING = 200; // 设置里可调，但封顶于此：再高只会让失控循环烧钱烧到失控

// 本次请求的轮次上限：设置里给了合法值就用，否则回落默认 48
function roundLimit(params) {
  const n = parseInt(params && params.maxToolRounds, 10);
  if (!Number.isFinite(n) || n <= 0) return MAX_TOOL_ROUNDS;
  return Math.min(n, MAX_ROUNDS_CEILING);
}

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

// 悬空 tool_call 的占位结果：宁可给一句"无结果"，也不能让请求被服务端整条拒掉
const TOOL_PLACEHOLDER = '（该工具调用未执行完成，无结果）';

/* 历史区工具结果折叠预算（P1-5「tool_calls 累积化」的配套护栏，判定见 toWireMessages 内注释）
   · 只压**内容**不破**配对**：tool_call_id 一个不少，服务端的「每个 call 必须有响应」照样满足；
   · 当前轮（最后一个 user 之后）绝不折叠 —— 模型正靠那些结果干活；
   · 完整内容仍在 store.json 落盘，审计走 tools/tool-audit.js，不依赖 wire。 */
const HIST_TOOL_MAX = 2048; // 单条历史 tool 结果上限：够看清「跑了什么命令 + 关键输出」，不吞预算
const HIST_TOOL_BUDGET = 49152; // 整个历史区总预算 48KB ≈ 1.6 万 tokens；超出的一律压成一行
const FOLD_MARK = '\n…【历史工具结果已折叠，完整内容见 store.json / tools/tool-audit.js】…\n';
const FOLD_ALL = '（历史工具结果已折叠，完整内容见 store.json / tools/tool-audit.js）';

// user 消息 content 转 wire 格式：含图片 part 才用数组，否则压成字符串（兼容非视觉端点）
// 会话消息 → OpenAI wire 格式；assistant 的 tool_calls 后紧跟对应 tool 结果，保持协议成对
//
// 协议护栏（事故教训）：assistant 带 tool_calls 时，每个 tool_call_id 都必须有紧跟的 tool 消息，
// 否则服务端直接 400：「An assistant message with 'tool_calls' must be followed by tool messages
// responding to each 'tool_call_id'」。悬空调用的来源很多：工具待决期报错/停止/关窗/删会话、
// 全部拒绝的旧分支不回传结果、渲染层与主进程的结果竞态。这里做最后一道兜底：
// ① 缺结果的 tool_call_id 补占位 tool 消息；② 没有对应 assistant 的孤儿 tool 消息丢弃；
// ③ 全部调用都缺 id（畸形增量）时退化成普通 assistant 文本，不发 tool_calls；
// ④ **按 tool_call_id 去重**（P1-5 落盘累积化之后）：同 id 出现两次 = wire 上两条 call 配一条 tool 结果，
//    服务端按「每个 id 只能被响应一次」判为配平失败 → 400。渲染层已按 id 去重，这里是第二道尺：
//    store.json 可能被 store-doctor / 手工编辑 / 别的写入路径改过，协议护栏不该指望上游永远干净。
function toWireMessages(messages) {
  const out = [];
  let open = null; // { ids:Set, answered:Set }：刚发出的 assistant tool_calls，等待配平

  const closeOpen = () => {
    if (!open) return;
    for (const id of open.ids) {
      if (!open.answered.has(id)) out.push({ role: 'tool', tool_call_id: id, content: TOOL_PLACEHOLDER });
    }
    open = null;
  };

  // 折叠决策：先扫一遍历史区，按「越近越优先」分配总预算；结果存 budgetOf['mi:ti'] = 允许字节数
  const lastUserIdx = (() => { let i = -1; for (let k = 0; k < messages.length; k++) { if (messages[k] && messages[k].role === 'user') i = k; } return i; })();
  const budgetOf = {};
  {
    const cands = [];
    for (let mi = 0; mi <= lastUserIdx; mi++) {
      const mm = messages[mi];
      if (!mm) continue;
      if (mm.role === 'tool') { cands.push({ mi, ti: 'sole', len: mm.content == null ? 0 : String(mm.content).length }); continue; }
      if (mm.role !== 'assistant' || !Array.isArray(mm.tool_calls) || !mm.tool_calls.length) continue;
      const trs = Array.isArray(mm.tool_results) ? mm.tool_results : [];
      for (let ti = 0; ti < trs.length; ti++) {
        const tr = trs[ti];
        if (!tr || !tr.tool_call_id) continue;
        cands.push({ mi, ti, len: tr.content == null ? 0 : String(tr.content).length });
      }
    }
    let budget = HIST_TOOL_BUDGET;
    for (let i = cands.length - 1; i >= 0; i--) { // 从最近往最远分配：近的保命，远的压成一行
      const c = cands[i];
      const want = Math.min(c.len, HIST_TOOL_MAX);
      let allow = 0;
      if (budget > 0) { allow = Math.min(want, budget); budget -= allow; }
      budgetOf[c.mi + ':' + c.ti] = allow;
    }
  }
  // 保头保尾（错误信息常在尾部）；allow 太小就整条压成一行，不留半截噪音
  const foldText = (raw, mi, ti) => {
    if (mi > lastUserIdx) return raw; // 当前轮：原样
    const key = mi + ':' + ti;
    if (!(key in budgetOf)) return raw;
    const allow = budgetOf[key];
    if (raw.length <= allow) return raw;
    if (allow <= FOLD_MARK.length + 40) return FOLD_ALL;
    const head = Math.ceil((allow - FOLD_MARK.length) * 0.6);
    const tail = Math.max(0, allow - FOLD_MARK.length - head);
    return raw.slice(0, head) + FOLD_MARK + raw.slice(raw.length - tail);
  };

  for (let mi = 0; mi < messages.length; mi++) {
    const m = messages[mi];
    if (!m) continue;
    if (m.role === 'tool') {
      const id = m.tool_call_id;
      // 孤儿 tool 消息（前面没有声明该 id 的 assistant）同样会被服务端拒收
      if (!open || !id || !open.ids.has(id) || open.answered.has(id)) continue;
      open.answered.add(id);
      out.push({ role: 'tool', tool_call_id: id, content: foldText(m.content == null ? '' : String(m.content), mi, 'sole') });
      continue;
    }
    closeOpen();
    if (Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const seenIds = new Set(); // 同 id 只留第一条：见函数头 ④
      const calls = m.tool_calls.filter((c) => c && c.id && c.function && !seenIds.has(c.id) && seenIds.add(c.id));
      if (!calls.length) {
        if ((m.content || '').trim()) out.push({ role: m.role, content: m.content });
        continue;
      }
      out.push({ role: 'assistant', content: m.content || '', tool_calls: calls });
      const ids = new Set(calls.map((c) => c.id));
      const answered = new Set();
      const trsAll = Array.isArray(m.tool_results) ? m.tool_results : [];
      for (let ti = 0; ti < trsAll.length; ti++) {
        const tr = trsAll[ti];
        if (!tr || !tr.tool_call_id || !ids.has(tr.tool_call_id) || answered.has(tr.tool_call_id)) continue;
        answered.add(tr.tool_call_id);
        out.push({ role: 'tool', tool_call_id: tr.tool_call_id, content: foldText(tr.content == null ? '' : String(tr.content), mi, ti) });
      }
      open = { ids, answered };
      continue;
    }
    if (m.role !== 'user' || typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    const hasImage = Array.isArray(m.content) && m.content.some((p) => p && p.type === 'image_url');
    if (!hasImage) {
      out.push({ role: m.role, content: (Array.isArray(m.content) ? m.content : []).filter((p) => p && p.type === 'text').map((p) => p.text).join('\n') });
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  closeOpen(); // 历史末尾的悬空调用也要配平
  return out;
}

/* ---------------- 图片 hydrate（作业 3 第 3 步：v3 的 blobRef → dataUrl） ----------------
   store v3 里图片只留引用 `{ type:'image_url', blobRef:{hash,ext,mime,bytes,w,h} }`，
   而 wire 格式要的是 `image_url.url` 里的 dataUrl。发送前一步把引用读回 base64，其它一律不动：

     · 幂等：已是 dataUrl 的 part（v2 老格式 / 上一轮 hydrate 过的）原样返回，不重复读盘；
     · 悬空引用（引用在、blob 文件没了）：降级成文本 part `[图片缺失：<hash8>]`。
       **绝不把 blobRef 对象当 url 发出去**（服务端会 400），也绝不抛错把整条请求带崩；
     · 不改入参：渲染层/暂停点上下文里的原始消息保持 blobRef（避免 base64 在内存里留一份）。

   resumeChat 复用 startChat → 每一轮都自动 hydrate，无需另设调用点。 */
function hydratePart(part) {
  if (!part || part.type !== 'image_url') return part;
  const url = part.image_url && part.image_url.url;
  if (typeof url === 'string' && url) return part; // 老格式 dataUrl / 已 hydrate：幂等
  if (!part.blobRef) return part; // 畸形 part（既无 url 也无引用）：交给 toWireMessages 原样处理
  const dataUrl = blobs.readDataUrl(part.blobRef);
  if (dataUrl) {
    const next = { type: 'image_url', image_url: { url: dataUrl } };
    if (part.name) next.name = part.name;
    return next;
  }
  const h = String(part.blobRef.hash || '');
  const hash8 = /^[0-9a-f]{8}/i.test(h) ? h.slice(0, 8) : '未知'; // 畸形引用不把 '../' 之类回显进正文
  return { type: 'text', text: `[图片缺失：${hash8}]` };
}

function hydrateMessages(messages) {
  if (!Array.isArray(messages)) return messages;
  return messages.map((m) => {
    if (!m || !Array.isArray(m.content)) return m;
    let changed = false;
    const content = m.content.map((p) => {
      const q = hydratePart(p);
      if (q !== p) changed = true;
      return q;
    });
    return changed ? Object.assign({}, m, { content }) : m;
  });
}

/* 出网台账的形状字段（egress 的 `imgs=` 一列）：**图片 part 数**。
   只数结构化 part、绝不扫字符串正文 —— 与 store 的 v3 迁移同一条纪律：read_file 出来的源码正文里
   本身含 "data:image" 字样（debug 里就有），扫它等于把工具输出当成图片计数。
   口径是「**真的出网的那份 body**」：hydrate 把悬空引用降级成文本 part 之后才轮到它，所以缺图的
   那一张不算（对上 egress.js 文件头写的「图片 part 数」）。纯函数、对任何输入都不抛。 */
function countImageParts(messages) {
  let n = 0;
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m || !Array.isArray(m.content)) continue;
    for (const p of m.content) if (p && p.type === 'image_url') n++;
  }
  return n;
}

/* 台账兜底（批次 31 收口；**本批改正**）：护栏搬到 `egress.safeNote(thunk)` —— 只有它真的包住实参求值。
   原先这里是 `noteEgress(fields)`（收一个对象字面量）：`egress.note` 自己绝不抛错，但**实参是在调用点
   求值**的，`noteEgress({ imgs: countImageParts(...) })` 与在调用点直接写成对象字面量喂给 note 在这一点上
   完全相同 —— 那一层只是**看起来**盖住了这个洞，一个字节都没罩住。教训见 CODEMAP 陷阱 76 与本批的更正。
   调用点现在一律写 `egress.safeNote(() => ({ … }))`：对象字面量（连同里面每一次计算）在 try 内部才求值，
   台账只许少一列，绝不许把请求带走。（实锤见 test/test-egress.js 的 [B] 组 + 「thunk 里抛错也吞掉」。） */

// 调试日志里的图片 url 截断（风险 10）：base64 原样落盘会让 debug JSON 一次涨几 MB，
// 光打开调试面板就把渲染层拖垮。截到 80 字符 + 标出原长；引用未 hydrate 时原样保留（别把引用信息抹掉）
const DEBUG_URL_MAX = 80;
// 正文（字符串 content / 数组里的 text part / tool_calls 的 arguments）截断上限，可由设置项覆盖
// （ipc.js 把 settings.debugTextLimit 注入 params）。
const DEBUG_TEXT_MAX = 200;
// 响应原文的截断上限。实测口径：writeDebugResponse 收到的 buf 是**SSE 消费之后的剩余**
// （走到 [DONE] 时基本为空串），所以这一格今天几乎总是空的 —— 上限是给「哪天有人把整段流塞进来」
// 留的闸门，不是当下最大的泄漏面。当下最大的是请求体（见 trimDebugMessage）。
const DEBUG_RESPONSE_MAX = 8000;

// 上限归一：非法/负数 → 默认值；0 = 用户显式要求不截断（Infinity 让下面的比较恒假）
function debugLimitOf(v, dflt) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 0) return dflt;
  return n === 0 ? Infinity : n;
}

// 单段正文截断：带「原文共 N 字符」的尾巴。**不带尾巴的静默截断是最坏的**——
// 读日志的人会把截断处当成模型的真实输出（这坑在图片 url 那条上已经踩过一次）。
function clipDebugText(s, max) {
  const t = String(s == null ? '' : s);
  if (!(t.length > max)) return t;
  return t.slice(0, max) + `…(截断：原文 ${t.length} 字符)`;
}

// 响应原文截断（原始 SSE 整段）
function clipDebugBody(s, limit) {
  const t = String(s == null ? '' : s);
  const max = debugLimitOf(limit, DEBUG_RESPONSE_MAX);
  if (!(t.length > max)) return t;
  return t.slice(0, max) + `\n…[调试日志截断：原始 SSE 共 ${t.length} 字符，只保留前 ${max} 字符。完整内容不进日志]`;
}

// 请求体里的一条消息：content 走 trimDebugContent；**tool_calls 的 arguments 也要截**——
// 否则 write_file 的整份文件内容（就是 arguments 那个 JSON 字符串）会原样落进 debug JSON。
function trimDebugMessage(m, limit) {
  const max = debugLimitOf(limit, DEBUG_TEXT_MAX);
  const out = Object.assign({}, m, { content: trimDebugContent(m.content, max) });
  if (Array.isArray(m.tool_calls)) {
    out.tool_calls = m.tool_calls.map((c) => (c && c.function)
      ? Object.assign({}, c, { function: Object.assign({}, c.function, { arguments: clipDebugText(c.function.arguments, max) }) })
      : c);
  }
  return out;
}
function trimDebugContent(content, limit) {
  const max = debugLimitOf(limit, DEBUG_TEXT_MAX);
  if (typeof content === 'string') return clipDebugText(content, max);
  if (!Array.isArray(content)) return content;
  return content.map((p) => {
    if (!p) return p;
    // 数组里的 text part 以前**原样落盘**（只处理了 image_url）—— 用户带文字+图片发一条长消息，
    // 正文就整段进了 debug JSON。字符串 content 截了、数组里的没截，这个不对称就是缺口本身。
    if (p.type === 'text') return p.text == null ? p : Object.assign({}, p, { text: clipDebugText(p.text, max) });
    if (p.type !== 'image_url') return p;
    const url = String((p.image_url && p.image_url.url) || '');
    if (!url) return p;
    const shown = url.length > DEBUG_URL_MAX ? url.slice(0, DEBUG_URL_MAX) + `…(共 ${url.length} 字符)` : url;
    return { type: 'image_url', image_url: { url: shown } };
  });
}

// 调试模式：把响应写进**本次请求那份**日志（请求侧在发 fetch 前已写好）。
// 为什么必须独立成函数：它原先只挂在「流结束但未收到 [DONE]」的兜底分支后面，而 OpenAI 兼容服务端
// 必定发 [DONE] —— 那个分支先 return 了，于是响应**从来没被记下来**（debug JSON 里永远只有 request，
// 「决策 vs 实际发出 vs 服务器盖章」三方对账少了最后一角）。现在三条收尾路径都显式调用它。
// 整块包 try：调试日志失败绝不能给用户弹错误气泡。
// 调试日志文件名里的 requestId 段：它只用来**配对**，不是安全边界，所以把可能出现的
// 路径分隔符/空白一律换掉（requestId 现在是 crypto.randomUUID()，但别把文件名结构押在它不变上）。
function debugRid(requestId) {
  return requestId ? String(requestId).replace(/[^\w.-]/g, '_') : '';
}

// 请求侧与响应侧共用同一份命名（**一份真源**）：`<ISO时间戳>-<requestId>.json`。
// 为什么必须带 requestId：响应侧原先靠「目录里最新那份 .json」找回自己的请求文件 —— 只要在
// 「请求写盘」与「响应写盘」之间插进另一条写盘（并行会话、工具轮的下一轮），响应就落到**别人的文件**上，
// 而本条自己的 response 永远空着（对账少了「服务器盖章」那最后一角，还污染了另一条日志）。
// 带上 requestId 后按 rid 精确配对；没带 rid 时仍退回旧命名（旧文件与老调用点照旧能用）。
function debugFileName(timestamp, requestId) {
  const rid = debugRid(requestId);
  return rid ? `${timestamp}-${rid}.json` : `${timestamp}.json`;
}

function writeDebugResponse(params, res, buf, respModel) {
  if (!params || !params.debugMode) return;
  try {
    const fs = require('fs');
    const path = require('path');
    // 调试目录收敛到 localdata（单一真源）：保留期清理、设置页「清除调试日志」、总览都在那边，
    // 这里各写各的 userData/debug 迟早会漂成两个目录。未初始化 = 主进程还没 ready = 不可能有请求，
    // 直接放弃记日志（宁可少一份取证，也不写到一个猜出来的路径上）。
    const debugDir = require('./localdata').debugDir();
    if (!debugDir) return;
    const files = fs.readdirSync(debugDir).filter((f) => f.endsWith('.json')).sort();
    if (!files.length) return;
    // 首选与本请求 requestId 配对的那份。files 已按名排序（= 按时间戳排序），所以同 rid 会命中多份
    // （工具轮每轮一个新时间戳、同一个 rid → 上一轮的请求文件也带这个 rid），末位即最新那轮；
    // 找不到才退回「目录里最新那份」= 升级前的老行为（旧日志、渲染层没带 rid 时照旧能记上）。
    const rid = debugRid(params.requestId);
    const mine = rid ? files.filter((f) => f === `${rid}.json` || f.endsWith(`-${rid}.json`)) : [];
    const logPath = path.join(debugDir, mine.length ? mine[mine.length - 1] : files[files.length - 1]);
    const log = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    log.response = {
      status: res.status,
      model: respModel || '', // 服务器盖章（网关可能改路由）：记账与对账都以它为准，请求那个不算
      headers: Object.fromEntries(res.headers.entries()),
      body: clipDebugBody(buf, params.debugResponseLimit),
    };
    fs.writeFileSync(logPath, JSON.stringify(log, null, 2));
  } catch {}
}

/* 推理模型判定（`docs/fix-deepseek-api.md` 提案 1 的落地前提）。
   2026-10 那阵 body 里凭空多了一行 `temperature: 0.8, frequency_penalty: 0.6, presence_penalty: 0.6`
   —— **对所有服务商、所有模型一律发**。问题是这几个参数不是谁都收：
     · OpenAI o 系（o1/o3/o4…）与 gpt-5 系：`temperature` / `frequency_penalty` 直接 400
       「Unsupported parameter」——用户在设置里填了温度也一样炸；
     · DeepSeek-R1 / `*-reasoner`：官方不支持这几个参数（设了不生效，部分兼容端点会拒）；
     · 用户自己填的 OpenAI 兼容端点：对不认识的字段回 400 的并不罕见。
   所以按**模型名**分档（这里拿不到服务商的模型元数据，只能认名字）。这正是一个必须有断言的地方：
   只钉「普通模型带上了」的话，哪天它又变成对 reasoner 也发，测试照样绿（test/test-sse.js 组 8 钉了两个分支）。 */
function isReasoningModel(model) {
  const m = String(model || '').toLowerCase();
  if (!m) return false;
  return /reasoner/.test(m)                       // deepseek-reasoner
    || /(^|[-_/])r1([-.@]|$)/.test(m)             // deepseek-r1 / *-r1
    || /(^|[-_/])o[1345]([-.]|$)/.test(m)         // o1 / o3-mini / o4-mini
    || /gpt-5/.test(m)                            // gpt-5 系（同样只收默认温度）
    || /qwq/.test(m) || /[-_]thinking$/.test(m);  // QwQ / *-thinking 系
}

async function startChat(win, params) {
  const { requestId, baseUrl, apiKey, model, temperature, frequencyPenalty, presencePenalty,
    systemPrompt, messages, tools, tool_choice } = params;
  streamLog.log('START', 'rid=' + requestId + ' sid=' + (params.sessionId || '-') + ' round=' + (params.round || 1) + ' model=' + (model || '-') + ' inFlight=' + controllers.size);
  // 停止守卫：风车已点过而工具执行才刚落地——不再发起新 fetch（含 resumeChat 续跑与轮次上限收尾）
  if (cancelled.has(requestId)) {
    cancelled.delete(requestId);
    return;
  }
  const send = (channel, payload) => {
    if (win && !win.isDestroyed()) win.webContents.send(channel, Object.assign({ requestId }, payload));
    /* 对账快照与推送同路（2026-12「刷新丢流」最小档）：正文/思考的累计已在 SSE 循环里做，
       这里收「轮界与收尾」三件：
       · tool-call 暂停：本轮 usage 按 round 记账（与渲染层 onToolCall 同一份口径，崩溃时前 N-1 轮不丢）
         + 轮间空行（渲染层 onToolCall 会往 buf 补 \n\n，快照不补 = 恢复出来的正文轮与轮黏连）；
       · done / error：流寿终正寝 —— 渲染层活着时它自己 finalize + saveNow，快照使命完成，摘除。
         渲染层死了（win destroyed / 刷新后无人认领）快照留着，boot 对账（ipc.js）据此写回。 */
    const snap = liveStreams.get(requestId);
    if (!snap) return;
    if (channel === 'chat:tool-call') {
      const round = (payload && payload.round) || 1;
      if (payload && payload.usage && payload.usage.total_tokens != null) {
        if (!snap.usageRounds) snap.usageRounds = {};
        if (!snap.usageRounds[round]) snap.usageRounds[round] = payload.usage;
      }
      if (snap.answer && !/\n\n$/.test(snap.answer)) snap.answer += '\n\n';
      if (snap.think && !/\n\n$/.test(snap.think)) snap.think += '\n\n';
      snap.phase = 'tool';
      snap.toolCalls = payload && payload.toolCalls; // 待决调用：对账时补配平结果用（悬空 id 会让下轮 400）
    } else if (channel === 'chat:done' || channel === 'chat:error') {
      if (payload && payload.usage) snap.usage = payload.usage;
      if (payload && payload.model) snap.model = payload.model;
      /* 流寿终正寝：只**标记**不摘除（2026-12 三思后改）。原先想在「窗口没了」时留、
         「窗口在」时摘 —— 但刷新不销毁 win，isDestroyed 判不出「渲染层已换了一茬」，
         摘早了 = 恰好在要救的那一档把证据销毁。现在统一留快照 + ended 标记：
         · 渲染层活着 → finalizeStream 末尾经 chat:snapshot-done 认领摘除（正常路径，秒级）；
         · 渲染层死了/刷新了 → boot 对账（app:get-state）认领写回后摘除。
         两条认领路都有主；泄漏只剩「窗口销毁但进程不退」（macOS 关窗）一档，
         由 ipc.js 在窗口销毁时 dropSnapshot 兜（那里知道 win 真没了）。 */
      snap.ended = true;
      snap.aborted = !!(payload && payload.aborted);
      snap.errorMessage = channel === 'chat:error' ? String((payload && payload.message) || '') : '';
      snap.synthetic = !!(payload && payload.synthetic);
    }
  };

  if (!baseUrl || !apiKey) {
    send('chat:error', { message: '尚未配置 API：请点击左下角「设置」填写 Base URL 和 API Key' });
    return;
  }
  if (!model) {
    send('chat:error', { message: '尚未配置模型：请在「设置」中填写模型 ID 或用「获取模型列表」选择' });
    return;
  }

  const ctrl = new AbortController();
  controllers.set(requestId, ctrl);
  /* 崩溃对账快照登记（见 liveStreams 注释）：首轮建、续轮（resumeChat 重建历史后再进 startChat）
     只推进 round —— answer/think/usageRounds 是**整条消息跨轮累计**的，续轮重置会把前 N-1 轮
     已生成的正文和账全部丢掉（正是用量看板修过的「只记最后一轮」同款事故）。
     messageId 渲染层没传时留空：对账写回找不到锚就只记账不动消息（宁可少写不许写错条）。 */
  {
    const round = params.round || 1;
    let snap = liveStreams.get(requestId);
    if (!snap) {
      snap = {
        sessionId: params.sessionId || '', messageId: params.messageId || '',
        round, answer: '', think: '', usageRounds: null, usage: null,
        model: '', reqModel: model || '', providerId: params.providerId || '',
        isContinue: !!params.isContinue, phase: 'ind',
        ended: false, aborted: false, errorMessage: '', synthetic: false,
      };
      liveStreams.set(requestId, snap);
    } else {
      snap.round = round;
    }
  }
  // 真·空闲超时：每收到一段**真载荷**就重置计时（心跳/注释不算，见 SSE 循环那条），且分两档（批次 33）：
  //   · 首字之前给足 120s —— 服务商排队/冷启动时「60s 不出首字」是正常的，别误杀慢线；
  //   · 一旦开始出内容，中途静默 45s 就判挂死 —— 用户实测的「回答到一半卡死，等很久没反应」正是这一档，
  //     而旧实现两档都用 120s（且心跳还在不停重置它 ⇒ 永不超时）。
  let gotPayload = false;                                  // 用哪一档看这个（见 idleWindowMs）
  let idleUsedMs = idleWindowMs(false, params.idleTimeoutMs); // 记下**当下这一档**：超时文案要报得准
  let idleTimedOut = false;
  let idleTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleUsedMs = idleWindowMs(gotPayload, params.idleTimeoutMs);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      ctrl.abort();
    }, idleUsedMs);
  };
  const disarmIdle = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };
  armIdle();

  const wire = toWireMessages(hydrateMessages(messages));
  if (systemPrompt) wire.unshift({ role: 'system', content: systemPrompt });
  let body = { model, messages: wire, stream: true, stream_options: { include_usage: true } }; // let：协议翻译会整体换掉（openai 恒等不换）
  /* 温度兜底（`docs/fix-deepseek-api.md` 提案 1，用户 2026-10 报「回答内容重复」）。
     边界三句话：0.8 只在「设置里没填」时兜底（下面那行有值就覆盖）；**推理模型一条都不带**
     （见 isReasoningModel：对 o 系是 400，对 reasoner 是不生效）；罚项已改为默认不发，见下面那段。 */
  /* 防重复罚项：**默认一条都不发**（2026-10-26 修，原状是无条件发 0.6 / 0.6）。
     为什么要收掉：这两个值来自当年治「回答重复」的提案，没有做过 A/B，却对所有非推理模型一律发。
     实测代价是「重复惩罚退化」—— 罚项按 token 出现次数加价，而 Markdown 表格、分隔行、代码缩进
     恰恰靠合法的高重复结构撑着；模型为躲罚项逃向没出现过的稀罕符号，于是出现
     「表格尾巴变成一坨 ↑↓★◇◆🔄」「整张表挤成一条竖线」「行内塞省略号海洋」。
     散文不靠逐 token 重复，所以不受影响 —— 症状看着像渲染 bug，其实是采样参数病。
     现在：设置里显式填了值才发（未填 = undefined = 不发），能力保留、默认伤害去掉。
     推理模型仍然一律不发（o 系 400「Unsupported parameter」、reasoner 不生效），判据见 isReasoningModel。
     断言在 test/test-sse.js 组 8（8a 默认不发 / 8b 温度 / 8c·8d 推理模型 / 8e 填了才发）。 */
  const reasoning = isReasoningModel(model);
  if (!reasoning) {
    body.temperature = 0.8;
    if (typeof frequencyPenalty === 'number' && !Number.isNaN(frequencyPenalty)) body.frequency_penalty = frequencyPenalty;
    if (typeof presencePenalty === 'number' && !Number.isNaN(presencePenalty)) body.presence_penalty = presencePenalty;
  }
  if (!reasoning && typeof temperature === 'number' && !Number.isNaN(temperature)) body.temperature = temperature;
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = tool_choice || 'auto';
  }

  /* 协议翻译（2026-12）：openai = 恒等（oaBody === body，下面所有 delete/降级照旧作用在同一个对象上）；
     anthropic/gemini = 翻成方言（400 降级删的是方言字段，OpenAI 形状只活在翻译之前）。
     端点与鉴权头同出一处（protocol.endpoint）—— 台账、调试日志、真 fetch 三方用同一个 url，
     不许各拼各的（gemini 的 url 带 key query：台账 hostOf 只留 host，key 不进账，见 egress.js）。 */
  const proto = protocolLib.normalize(params.protocol);
  const ep = protocolLib.endpoint(proto, normalizeBaseUrl(baseUrl), model, true, apiKey);
  const oaBody = protocolLib.buildBody(proto, body);
  if (oaBody.dropped) streamLog.log('PROTO_DROP', 'rid=' + requestId + ' proto=' + proto + ' dropped=' + oaBody.dropped);
  body = oaBody.body;
  const streamState = protocolLib.newStreamState(proto); // anthropic 跨事件累积 tool index / promptTokens；openai 用不到

  const doFetch = (b) => {
    /* 出网台账（批次 31）：记账落在 **doFetch 本身**，不在「请求前那一处」——于是重试与
       「400 之后降级重发」各自留下自己那一行（同一个 rid 的行数 = 这个请求真发出去几次）。
       纪律：绝不抛错、绝不记正文（body 只用来算字节数与内容指纹），见 egress.js 文件头。 */
    const payload = JSON.stringify(b);
    egress.safeNote(() => ({
      kind: 'chat',
      requestId,
      sessionId: params.sessionId,
      providerId: params.providerId,
      url: ep.url,
      model: b && b.model,
      round: params.round || 1,
      // msgs/imgs 数的是**方言里**的条数（anthropic 把 system 提出去了、gemini 叫 contents）——
      // 台账记「真发出去的形状」，不记翻译前的；两家形状对不上时按各自字段数。
      msgs: Array.isArray(b && b.messages) ? b.messages.length : (Array.isArray(b && b.contents) ? b.contents.length : undefined),
      imgs: countImageParts(b && b.messages),
      tools: Array.isArray(b && b.tools) ? b.tools.length : undefined,
      body: payload,
      // 那一刻「工具输出进会话」的掩码开关：台账据此能回答「这一轮出网的内容有没有被掩过」
      maskToolOutput: params.maskSecretsInToolOutput !== false,
    }));
    return httpFetch(ep.url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, ep.headers),
      body: payload,
      signal: ctrl.signal,
    });
  };

  // 重试配置：429/5xx/网络错误自动重试 2 次，指数退避
  const MAX_RETRIES = 2;
  const RETRY_DELAYS = [1000, 3000]; // ms

  // 调试模式：记录请求
  if (params.debugMode) {
    try {
      const fs = require('fs');
      const path = require('path');
      const debugDir = require('./localdata').debugDir(); // 同上：调试目录只认 localdata 这一处
      // ⚠ 这里**不能**用 return 跳过：本块位于 startChat 体内，return 会把整条对话一起掐掉
      // （调试日志写不进去是小事，把用户的请求吞掉是大事）。抛给外层那个「什么都吞」的 catch。
      if (!debugDir) throw new Error('localdata 未初始化：跳过调试日志');
      if (!fs.existsSync(debugDir)) fs.mkdirSync(debugDir, { recursive: true });
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const debugLog = {
        requestId: requestId || '', // 与文件名里那段同一个值（命名见 debugFileName）：配对出意外时也能从文件内部认领
        timestamp,
        request: {
          url: ep.url,
          headers: Object.assign({ 'Content-Type': 'application/json' }, Object.fromEntries(Object.keys(ep.headers).map((k) => [k, '***']))), // 鉴权头一律打码（Bearer/x-api-key/x-goog-api-key 都是钥匙）
          body: JSON.parse(JSON.stringify(body)) // deep copy
        }
      };
      // 判定取证：与请求落**同一份** JSON（记录由渲染层的 router.routeRecord 产出，主进程只负责搬运）。
      // 缺了它，日志里只有「发了什么」，没有「为什么是它」——门槛（balanced 0.15 / 置信度 0.6）调不调得动
      // 就无从判断；「实际发出去的模型」就在同一份文件的 request.body.model 里，取来即对账。
      if (params.routeDebug) debugLog.route = params.routeDebug;
      // 隐藏 API key + 截断图片 base64（T4：否则 debug JSON 一次几 MB）
      if (debugLog.request.body.messages) {
        debugLog.request.body.messages = debugLog.request.body.messages.map((m) => trimDebugMessage(m, params.debugTextLimit));
      }
      // 0600（隐私批次 8）：调试 JSON 是「第二个明文库」（请求体 + 响应原文），别让同机其他用户可读
      const logFile = path.join(debugDir, debugFileName(timestamp, requestId));
      try { fs.chmodSync(logFile, 0o600); } catch {}
      fs.writeFileSync(logFile, JSON.stringify(debugLog, null, 2));
    } catch {}
  }

  // 服务器在响应里回填的 model（网关/路由可能改成真实模型）：首个非空即记。
  // 声明在 try 外——中止分支（catch）要把它随 chat:done 一起上报
  let respModel = null;
  // usage 同理声明在 try 外（2026-12 对账修复）：中止/出错分支要把**已收到的** usage 随收尾
  // 事件下发 —— 那是真烧掉的 tokens，旧实现声明在 try 内，catch 里够不着，点一次停止就丢一整轮的账。
  let usage = null; // 服务端在末尾 chunk 返回 {prompt_tokens, completion_tokens}
  /* 源侧静默取证（2026-09-24，用户报「回答到一半卡死」）：只记**最长一次没有真载荷的间隔**，
     收尾时写一行 `SILENCE max=Ns`。为什么必须有它：界面上的「卡死」有两种完全不同的成因
     （① 服务商不再给内容 ② 数据在到、渲染层没吐出来），而两者在屏上长得一模一样（都只是一个
     不动的光标）。主进程这一行能一口断定「源到底有没有停过」。 */
  let lastPayloadAt = Date.now();
  let maxSilenceMs = 0;
  try {
    let res = null;
    let lastError = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        res = await doFetch(body);

        // 400 错误：尝试修复请求体后重试一次
        if (res.status === 400) {
          const t = await res.text();
          let shouldRetry = false;

          if (/stream_options/.test(t)) {
            delete body.stream_options;
            shouldRetry = true;
          } else if (tools && tools.length > 0 && /tools|tool_calls/i.test(t)) {
            // 服务端不支持 tools：自动降级，去掉 tools 重试
            delete body.tools;
            delete body.tool_choice;
            shouldRetry = true;
          }

          if (shouldRetry) {
            res = await doFetch(body);
            if (res.ok) break; // 重试成功
          }

          // 400 且无法修复
          let msg = `HTTP 400`;
          try {
            const j = JSON.parse(t);
            if (j && j.error && j.error.message) msg = j.error.message;
          } catch {}
          send('chat:error', { message: msg, status: 400 });
          return;
        }

        // 429/5xx：自动重试（指数退避）
        if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
          lastError = { status: res.status, message: `HTTP ${res.status}` };
          await new Promise(r => setTimeout(r, RETRY_DELAYS[attempt]));
          continue; // 重试
        }

        // 其他错误或重试耗尽
        if (!res.ok) {
          let msg = `HTTP ${res.status} ${res.statusText || ''}`.trim();
          try {
            const j = await res.json();
            if (j && j.error && j.error.message) msg = j.error.message;
          } catch {}
          const retryable = res.status === 429 || res.status >= 500;
          send('chat:error', {
            message: retryable ? `${msg}（已重试 ${MAX_RETRIES} 次仍失败）` : msg,
            status: res.status,
            retryable
          });
          return;
        }

        break; // 成功
      } catch (e) {
        /* 用户中止（点风车 / 空闲超时）**不是**网络错误：绝不重试（2026-09-24 修）。
           旧实现把 AbortError 一并当网络错误 → 你按了停止，同一个 rid 还会再发两次（1s + 3s 退避）。
           实证（真库 egress.log 2026-09-24T03:41）：START 后 54ms 你点了 STOP，而那个 rid 在
           29.287 / 31.642 / 34.652 各留一行、bytes 与 sha 完全相同 —— 停止没停住出网。
           判据取两样：AbortError 名（fetch 被掐）+ cancelled 标记（覆盖「退避 sleep 期间才点的停止」）。 */
        if ((e && e.name === 'AbortError') || cancelled.has(requestId)) throw e;
        // 网络错误：自动重试
        if (attempt < MAX_RETRIES) {
          lastError = e;
          await new Promise(r => setTimeout(r, RETRY_DELAYS[attempt]));
          continue;
        }
        throw e; // 重试耗尽，抛出
      }
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder(); // stream:true 解码，防中文多字节被截断
    let buf = '';
    let dataLines = [];
    let finishReason = null;
    /* ⚠ usage 必须随 chat:tool-call 一起下发（三处下发点都带）：工具循环的前 N-1 轮以 tool-call
       暂停收尾，不走 chat:done —— 旧实现只让 done 带 usage，于是几十轮的工具请求只记了最后一轮
       的零头，用量看板对主力干活模型（qwen-max 这类）严重少计。渲染层按 round 去重累加
       （app.js onToolCall / finalizeStream），停止/出错时已烧掉的轮次也照记。 */
    let toolCalls = []; // 累积的 tool_calls
    let answerBuf = ''; // 累积本回答正文，供自动总结标题取材

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      /* ⚠ 这里**不能**无条件 armIdle()（2026-09-24 修）：
         走到这一行的字节里包含 SSE 注释/心跳（`: ping`）。旧实现见字节就重置空闲计时 ⇒ 服务商只要
         一直发心跳、一个 token 都不给，空闲上限**永不触发**，界面就这么永久冻住（用户报的
         「等很久都没反应」正是这一档）。现在只有真载荷（下面的 `data:` 行）才算「服务商还活着」。 */
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line === '') {
          // 空行 = SSE 事件边界
          if (!dataLines.length) continue;
          const payload = dataLines.join('\n');
          dataLines = [];
          if (payload === '[DONE]') {
            writeDebugResponse(params, res, buf, respModel); // 调试模式：记录响应（含服务器盖章的模型）
            // 如果有 tool_calls，发送工具调用事件并暂停等待结果
            if (finishReason === 'tool_calls' && toolCalls.length > 0) {
              // answer：**本轮**的正文（answerBuf 是 startChat 的局部量，天然只装这一轮）——续跑时随
              // assistant 消息回填给服务端。旧实现一律写 `content: ''`，于是模型**看不见自己上一轮说过什么**：
              // 每轮都重新播报一遍同一批事实（真库实测一条消息里同一批读数被说了 48 遍，见 CODEMAP 陷阱 84）。
              toolContexts.set(requestId, { params, toolCalls: toolCalls.filter(Boolean), round: params.round || 1, answer: answerBuf });
              const calls = toolCalls.filter(Boolean);
              // 越界落点只告警不拦截：确认条会把「输出将写到工作目录之外」摊给用户看；
              // 未设置工作目录时改为 noWorkspace 标记（run_command/run_script 执行侧硬拒，黄字预告「点允许也会被拒」）
              send('chat:tool-call', { toolCalls: calls, round: params.round || 1, maxRounds: roundLimit(params), usage, redirectWarnings: toolLib().annotateRedirectWarnings(calls, params.workspace), commandPaths: toolLib().annotateCommandPaths(calls, params.workspace), outsideCommandWarnings: toolLib().annotateOutsideCommandWarnings(calls, params.workspace), netWarnings: toolLib().annotateNetWarnings(calls), installWarnings: toolLib().annotateInstallWarnings(calls), adhocWarnings: toolLib().annotateAdhocWarnings(calls), noWorkspace: !params.workspace, sensitiveReads: sensitiveReadsOf(calls), scriptApprovals: toolLib().annotateScriptApprovals(calls, params.trustedScripts) });
              return; // 暂停，等待 resumeChat
            }
            if (params.autoTitle && params.sessionId) maybeGenerateTitle(win, params, answerBuf);
            send('chat:done', { aborted: false, finishReason, usage, model: respModel || '' });
            return;
          }
          try {
            /* 协议翻译（2026-12）：openai 恒等（j === 解析结果，逐字节同旧）；anthropic/gemini 翻成
               OpenAI chunk 后再走下面**同一段**累积逻辑。两个控制事件：
               · __done  = anthropic 的 message_stop（它没有 [DONE] 字面量）→ 走与 [DONE] 相同的收尾；
               · __error = 流内错误事件（HTTP 200 但流里报错）→ **就地**发 chat:error 并 return。
                 为什么不 throw：本 try 的 catch{} 是为「单个脏 chunk 不许弄死整条流」存在的，
                 throw 会被它吞掉（test-protocol-wire [D] 实证过：界面永久转圈）。
               翻译产出 null（ping/content_block_stop 等元数据）→ 跳过，但空闲计时已在 data: 行重置过。 */
            const raw = JSON.parse(payload);
            const j = proto === 'openai' ? raw : protocolLib.translateStreamEvent(proto, raw, streamState);
            if (!j) continue;
            if (j.__error) {
              writeDebugResponse(params, res, buf, respModel);
              send('chat:error', { message: String(j.__error), usage, model: respModel || '' });
              return; // finally 会 disarmIdle + 清 controllers
            }
            if (j.__done) {
              writeDebugResponse(params, res, buf, respModel);
              if (finishReason === 'tool_calls' && toolCalls.length > 0) {
                toolContexts.set(requestId, { params, toolCalls: toolCalls.filter(Boolean), round: params.round || 1, answer: answerBuf });
                const calls = toolCalls.filter(Boolean);
                send('chat:tool-call', { toolCalls: calls, round: params.round || 1, maxRounds: roundLimit(params), usage, redirectWarnings: toolLib().annotateRedirectWarnings(calls, params.workspace), commandPaths: toolLib().annotateCommandPaths(calls, params.workspace), outsideCommandWarnings: toolLib().annotateOutsideCommandWarnings(calls, params.workspace), netWarnings: toolLib().annotateNetWarnings(calls), installWarnings: toolLib().annotateInstallWarnings(calls), noWorkspace: !params.workspace, sensitiveReads: sensitiveReadsOf(calls), scriptApprovals: toolLib().annotateScriptApprovals(calls, params.trustedScripts) });
                return;
              }
              if (params.autoTitle && params.sessionId) maybeGenerateTitle(win, params, answerBuf);
              send('chat:done', { aborted: false, finishReason, usage, model: respModel || '' });
              return;
            }
            if (j.usage && j.usage.total_tokens != null) {
              usage = normalizeUsage(j.usage);
              // 对账快照同步记（崩溃时这一轮的账也是真烧掉的 tokens）
              const snap = liveStreams.get(requestId);
              if (snap) snap.usage = usage;
            }
            // 服务器盖章：与我们请求的 model 未必相同（网关改路由），记账以它为准
            if (!respModel && typeof j.model === 'string' && j.model.trim()) {
              respModel = j.model;
              const snap = liveStreams.get(requestId);
              if (snap) snap.model = respModel;
            }
            const choice = j.choices && j.choices[0];
            if (choice) {
              if (choice.finish_reason) finishReason = choice.finish_reason;
              // 推理模型的思考内容（Qwen/DeepSeek-R1 等用 reasoning_content 或 reasoning 字段）
              const rd = choice.delta && (choice.delta.reasoning_content || choice.delta.reasoning);
              if (rd) {
                send('chat:think', { delta: rd });
                const snap = liveStreams.get(requestId);
                if (snap) { snap.think += rd; snap.phase = 'think'; }
              }
              const delta = choice.delta && choice.delta.content;
              if (delta) {
                answerBuf += delta; send('chat:chunk', { delta });
                const snap = liveStreams.get(requestId);
                if (snap) { snap.answer += delta; snap.phase = 'answer'; }
              }
              // 累积 tool_calls（增量 JSON 碎片）
              const tc = choice.delta && choice.delta.tool_calls;
              if (tc && Array.isArray(tc)) {
                for (const t of tc) {
                  const idx = t.index;
                  if (!toolCalls[idx]) {
                    toolCalls[idx] = { index: idx, id: t.id || '', type: t.type || 'function', function: { name: '', arguments: '' } };
                  }
                  if (t.id) toolCalls[idx].id = t.id;
                  if (t.type) toolCalls[idx].type = t.type;
                  if (t.function) {
                    if (t.function.name) toolCalls[idx].function.name += t.function.name;
                    if (t.function.arguments) toolCalls[idx].function.arguments += t.function.arguments;
                  }
                }
              }
            }
          } catch {}
          continue;
        }
        if (line.startsWith(':')) continue; // 注释/keep-alive（**不续命**：见 for 循环顶部那条）
        if (line.startsWith('data:')) {
          // 真载荷 = 「服务商还活着」的唯一判据：重置空闲计时（并切到「出内容后」那一档，
          // 所以 gotPayload 必须在 armIdle **之前**置位）+ 记这次静默的间隔（收尾写 SILENCE 行）
          gotPayload = true;
          armIdle();
          const now = Date.now();
          if (now - lastPayloadAt > maxSilenceMs) maxSilenceMs = now - lastPayloadAt;
          lastPayloadAt = now;
          dataLines.push(line.slice(5).replace(/^ /, ''));
          continue;
        }
        // event:/id:/retry: 忽略
      }
    }
    // 流结束但未收到 [DONE]
    if (finishReason === 'tool_calls' && toolCalls.length > 0) {
      toolContexts.set(requestId, { params, toolCalls: toolCalls.filter(Boolean), round: params.round || 1, answer: answerBuf });
      const calls = toolCalls.filter(Boolean);
      // 越界落点只告警不拦截：确认条会把「输出将写到工作目录之外」摊给用户看（无 workspace 走 noWorkspace 标记：命令/脚本硬拒，黄字预告）
      send('chat:tool-call', { toolCalls: calls, round: params.round || 1, maxRounds: roundLimit(params), usage, redirectWarnings: toolLib().annotateRedirectWarnings(calls, params.workspace), commandPaths: toolLib().annotateCommandPaths(calls, params.workspace), outsideCommandWarnings: toolLib().annotateOutsideCommandWarnings(calls, params.workspace), netWarnings: toolLib().annotateNetWarnings(calls), installWarnings: toolLib().annotateInstallWarnings(calls), noWorkspace: !params.workspace, sensitiveReads: sensitiveReadsOf(calls) });
      return;
    }
    if (params.autoTitle && params.sessionId) maybeGenerateTitle(win, params, answerBuf);
    send('chat:done', { aborted: false, finishReason, usage, model: respModel || '' });

    writeDebugResponse(params, res, buf, respModel); // 调试模式：记录响应（正常收尾走 [DONE] 分支，这里只兜「服务端不发 [DONE]」的少数派）
  } catch (e) {
    if (e && e.name === 'AbortError') {
      if (idleTimedOut) {
        send('chat:error', { message: `请求超时：${Math.round(idleUsedMs / 1000)} 秒内未收到任何数据，请检查网络或服务商状态后重试` });
      } else {
        // 真流被用户中止：服务端已给的章照记，没有则交渲染层按「发起时锁定的模型」回落
        // usage 照带（2026-12「用量和费用合计和官方界面的出入很大」）：中止前服务端已回的
        // usage 是真烧掉的 tokens，旧实现丢掉它 —— 点一次停止就少记一整轮的账。
        send('chat:done', { aborted: true, usage, model: respModel || '' });
      }
    } else {
      const raw = e && e.message ? e.message : String(e);
      const zh = /fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(raw)
        ? `无法连接服务器：请检查网络、Base URL 是否正确（${raw}）`
        : raw;
      // 出错也带上已收到的 usage（同上）：断流前服务端给过的账照记，渲染层 finalizeStream 合并。
      send('chat:error', { message: zh, usage, model: respModel || '' });
    }
  } finally {
    // 源侧静默取证：≥5s 才记（低于这个数不值得写一行）；这一行是「卡死到底怪谁」的第一判据
    if (maxSilenceMs >= 5000) streamLog.log('SILENCE', 'rid=' + requestId + ' max=' + Math.round(maxSilenceMs / 1000) + 's');
    disarmIdle();
    controllers.delete(requestId);
  }
}

// 工具调用后继续对话：从暂停点上下文重建完整历史（assistant tool_calls + tool 结果），循环上限 MAX_TOOL_ROUNDS
async function resumeChat(win, requestId, toolResults) {
  const ctx = toolContexts.get(requestId);
  streamLog.log('RESUME', 'rid=' + requestId + ' ctx=' + !!ctx + ' tools=' + (toolResults || []).length);
  if (!ctx) return;
  toolContexts.delete(requestId);
  const round = ctx.round + 1;
  const send = (channel, payload) => {
    if (win && !win.isDestroyed()) win.webContents.send(channel, Object.assign({ requestId }, payload));
  };
  const messages = [
    ...ctx.params.messages,
    // 上一轮正文**回填**（见 toolContexts.set 处注释）：主机把它当「自己刚说过的话」。
    // 空串 = 老行为（那正是每轮复述同一批事实的根因），所以这里只在真有内容时才带上。
    { role: 'assistant', content: ctx.answer || '', tool_calls: ctx.toolCalls },
    ...toolResults.map((r) => ({ role: 'tool', tool_call_id: r.tool_call_id, content: r.content })),
  ];
  const cap = roundLimit(ctx.params);
  if (round > cap) {
    // 达到上限：收回工具，让模型基于已有工具结果直接收尾回答，而不是抛错死胡同。
    // ⚠ 这里**不再**往 chat:chunk 里塞那句「已达 N 轮上限…」：正文是模型说的话，混进主机的
    //   播报会让它落进 msg.content（真库实测 65 条，其中一条同一句出现 4 次），而收尾重渲染
    //   之后它就跟正文一起出现在对话里，用户复制全文会把它一起复制走。
    //   现在这条事实由**渲染层自己算**：`msg.toolRound >= msg.toolMax` 恰好等价于撞了上限
    //   （`round > cap` 这条路的上一跳必然是 `chat:tool-call{round: cap}`，而 toolMax 就是那一步
    //   随 maxRounds 落盘的）—— 不需要为此新开一条 IPC 通道，也不许把它写进 content。
    //   见 app.js buildMessageNode 里的 `.msg-roundcap` 备注与 CODEMAP 陷阱 84。
    messages.push({ role: 'user', content: '（系统）工具调用轮数已达上限。请基于以上工具结果直接给出最终回答，不要再调用工具。' });
    const p = { ...ctx.params, messages, round };
    delete p.tools;
    delete p.tool_choice;
    await startChat(win, p);
    return;
  }
  await startChat(win, { ...ctx.params, messages, round });
}

/* 这次请求当初带着什么 params（批次 45）：工具层要据此知道「这条会话只读」。
   为什么从 toolContexts 读而不是让渲染层在每次工具批准时现报一个标记：
   同一轮的多个工具调用会各报一次，只要有一处漏传或缓存旧值，限制就会静默失效；
   而 params 在 startChat 时就已落在主进程内存里，续轮也从同一份 `{...ctx.params}` 重建 —— 只有一个真源。
   返回 null 表示没有暂停点（已结束/已停止），调用方按「不是只读会话」处理，与升级前一致。 */
function paramsOf(requestId) {
  const c = toolContexts.get(requestId);
  return c ? c.params : null;
}

/* 崩溃对账（2026-12「刷新丢流」最小档）：把主进程快照里已生成的内容写回盘上那条 assistant。
   纯函数（不碰 store/IPC），单测直测；调用方（app:get-state）负责读行/落盘/摘快照。
   返回 { changed, recovered }：changed=这行要不要写盘；recovered=是否真救回了内容（留痕用）。
   纪律（每条都是静默错法）：
   · 只写**空正文**的消息 —— 盘上已有内容 = 渲染层收尾过了（或用户续写过），快照是旧账，
     盖上去 = 把新内容写没。宁可少写不许写错。
   · 找不到锚（messageId 空/消息不在）→ 一个字不动，只回 changed:false（调用方摘快照记账）。
   · 悬空 tool_calls 必须配平（补占位结果）—— 否则这条会话之后每次发送都被服务端 400 整条拒收。
   · 标记用 stopped + stoppedRecover（不是 stoppedOrphan）：有内容，文案必须说「已保留到断点」，
     不许说「没有产生内容」也不许说「你按了停止」。 */
function reconcileSnapshot(sess, snap) {
  if (!sess || !snap || !Array.isArray(sess.messages)) return { changed: false, recovered: false };
  const msg = snap.messageId ? sess.messages.find((m) => m && m.id === snap.messageId) : null;
  if (!msg || msg.role !== 'assistant') return { changed: false, recovered: false };
  if (String(msg.content || '').length) return { changed: false, recovered: false }; // 已有内容：快照是旧账
  const answer = String(snap.answer || '');
  const think = String(snap.think || '');
  const calls = Array.isArray(snap.toolCalls) ? snap.toolCalls.filter(Boolean) : [];
  if (!answer && !think && !calls.length && !snap.errorMessage) return { changed: false, recovered: false };
  if (answer) msg.content = answer;
  if (think) msg.reasoning = think;
  if (calls.length && !Array.isArray(msg.tool_calls)) msg.tool_calls = calls;
  // 配平：每个 tool_call_id 补一条占位结果（与渲染层 reconcileToolResults 同一形状）
  if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
    const done = new Set((msg.tool_results || []).map((r) => r && r.tool_call_id));
    const missing = msg.tool_calls.filter((c) => c && c.id && !done.has(c.id));
    if (missing.length) {
      msg.tool_results = (msg.tool_results || []).concat(
        missing.map((c) => ({ tool_call_id: c.id, content: '（连接中断：该工具调用未执行完成，无结果）' }))
      );
    }
  }
  // 账：工具轮（按 round 去重攒的）+ 收尾那份，逐轮累加；续写再叠 msg 已有的前半截（与 finalizeStream 同口径）
  {
    const parts = [];
    if (snap.isContinue && msg.usage) parts.push(msg.usage);
    if (snap.usageRounds) for (const k of Object.keys(snap.usageRounds).sort((a, b) => a - b)) parts.push(snap.usageRounds[k]);
    if (snap.usage) parts.push(snap.usage);
    if (parts.length) {
      msg.usage = parts.reduce((a, b) => ({
        prompt_tokens: (a.prompt_tokens || 0) + (b.prompt_tokens || 0),
        completion_tokens: (a.completion_tokens || 0) + (b.completion_tokens || 0),
        total_tokens: (a.total_tokens || 0) + (b.total_tokens || 0),
        cache_prompt_tokens: (a.cache_prompt_tokens || 0) + (b.cache_prompt_tokens || 0),
      }), { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cache_prompt_tokens: 0 });
    }
  }
  // 模型章：服务器盖的 > 发起时锁定的（标 inferred）> 空（synthetic 不猜）
  if (!snap.synthetic) {
    if (snap.model) { msg.model = snap.model; msg.modelInferred = false; }
    else if (snap.reqModel) { msg.model = snap.reqModel; msg.modelInferred = true; }
    msg.providerId = snap.providerId || msg.providerId || '';
  }
  if (snap.errorMessage) msg.error = snap.errorMessage;
  else { msg.stopped = true; msg.stoppedRecover = true; } // 有内容的中断：文案「已保留到断点」
  sess.updatedAt = Date.now();
  return { changed: true, recovered: !!(answer || think) };
}

function stopChat(requestId) {
  streamLog.log('STOP', 'rid=' + requestId + ' hasCtrl=' + controllers.has(requestId) + ' hasPause=' + toolContexts.has(requestId));
  const c = controllers.get(requestId);
  if (c) c.abort();
  toolContexts.delete(requestId); // 工具暂停点上也要清理，防止残留续跑
  cancelled.add(requestId); // 拦住执行在途工具的续跑请求；startChat 入口见标记即返回
  liveStreams.delete(requestId); // 用户主动停：渲染层 stopSend 自己本地收尾（不等 done），快照使命完成
}

function abortAll() {
  streamLog.log('ABORT_ALL', 'controllers=' + controllers.size + ' pauses=' + toolContexts.size);
  for (const c of controllers.values()) c.abort();
  controllers.clear();
  toolContexts.clear();
  cancelled.clear();
  liveStreams.clear(); // 进程要退了：快照是内存物，随进程走（盘上对账由退出路径的 store.flush 兜）
}

/* 对账快照的对外只读面（ipc.js 消费）：
   · snapshotOf(requestId)：单条（chat:snapshot-done 摘除前核对身份用）；
   · snapshots()：全量浅拷贝数组（boot 对账遍历用；快照对象本身不外泄——调用方拿到的是副本，
     改不坏在途流的账）；
   · dropSnapshot(requestId)：渲染层 finalize 后认领摘除（活流收尾的唯一正路）。 */
function snapshotOf(requestId) {
  const s = liveStreams.get(requestId);
  return s ? { requestId, ...s } : null;
}
function snapshots() {
  return [...liveStreams.entries()].map(([requestId, s]) => ({ requestId, ...s }));
}
function dropSnapshot(requestId) {
  return liveStreams.delete(requestId);
}

// 热加载 gate（ipc.js 的 loadHot 用）：没有任何在途请求时，换掉本模块实例才是安全的。
// cancelled 不参与判定——它是「已停止」的毒标记：工具执行在途时点停止，条目会一直留到该请求被清理，
// 拿它当条件就永远等不到热更窗口。真正代表在途的是 controllers（流在跑）与 toolContexts（工具暂停点待恢复）。
function isIdle() {
  return controllers.size === 0 && toolContexts.size === 0;
}

async function fetchModels(baseUrl, apiKey, meta) {
  if (!baseUrl) return { ok: false, error: '请先填写 Base URL' };
  const proto = protocolLib.normalize(meta && meta.protocol);
  const ep = protocolLib.modelsEndpoint(proto, normalizeBaseUrl(baseUrl), apiKey);
  const url = ep.url;
  /* 出网台账（批次 31 收尾）：拉模型列表也是一次真实出网（用户点「获取列表」那一刻发生），原先没被记。
     meta.providerId 由 ipc.js 注入 —— **解析后**那一个，不是渲染层报上来的。 */
  egress.safeNote(() => ({ kind: 'models', providerId: meta && meta.providerId, url }));
  try {
    const res = await httpFetch(url, { headers: ep.headers });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j && j.error && j.error.message) msg = j.error.message;
      } catch {}
      return { ok: false, error: msg };
    }
    const j = await res.json();
    const models = protocolLib.translateModels(proto, j).sort();
    return { ok: true, models };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

// 自动总结标题：首轮回答结束后静默发一次非流式请求；失败保留截断标题，不重试
const TITLE_SYSTEM = '你是标题生成器：用不超过20个字总结下面对话的主题。只输出标题本身，不要引号、结尾标点或解释。';
function wireText(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).filter((p) => p && p.type === 'text').map((p) => p.text).join('\n');
}
// 标题请求的取材（T3）：**只取文本，图片 part 一律丢弃**（这里不 hydrate，也不读 blob）。
// 理由：标题只用得到文字；为一次「生成 20 字标题」的远端请求搬 base64 既浪费 token 又徒增隐私面。
// blobRef part 因此天然被跳过 —— 仅图片消息的取材是空串，标题走渲染层 makeTitle 的「[图片]」兜底。
function titleExcerpt(messages, answer) {
  const msgs = Array.isArray(messages) ? messages : [];
  let lastUser = null;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i] && msgs[i].role === 'user') { lastUser = msgs[i]; break; }
  return `用户：${wireText(lastUser ? lastUser.content : '').slice(0, 400)}\n助手：${String(answer || '').slice(0, 400)}`;
}
async function maybeGenerateTitle(win, params, answer, manual) {
  try {
    const excerpt = titleExcerpt(params.messages, answer);
    const proto = protocolLib.normalize(params.protocol);
    const ep = protocolLib.endpoint(proto, normalizeBaseUrl(params.baseUrl), params.model, false, params.apiKey);
    const url = ep.url;
    const body = JSON.stringify(protocolLib.buildBody(proto, { model: params.model, stream: false, messages: [{ role: 'system', content: TITLE_SYSTEM }, { role: 'user', content: excerpt }] }).body);
    /* 出网台账（批次 31 收尾）：**这一次请求用户看不见**（自动总结标题是静默的，首轮回答结束后才发），
       而它恰恰是台账最该记下的一种 —— 用户的心智模型是「我发一次消息 = 一次请求」；漏了它，
       台账会对「这应用到底往外发过什么」这个问题**安静地**给出一个错的答案。
       title 不走网络重试，所以 rid 一并省掉（rid 的语义是「同一次请求重发了几次」，这里没有可重发的上层）。 */
    egress.safeNote(() => ({
      kind: 'title',
      sessionId: params.sessionId,
      providerId: params.providerId,
      url,
      model: params.model,
      msgs: 2, // system(标题规范) + user(取材)
      body,
    }));
    const res = await httpFetch(url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, ep.headers),
      body,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return;
    const j = protocolLib.translateResponse(proto, await res.json());
    let t = ((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').trim();
    t = t.replace(/^["'「《【]+|["'」》】]+$/g, '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    if (t.length > 20) t = t.slice(0, 20);
    /* 标题请求的账也要记（2026-12「用量和费用合计和官方界面的出入很大」）：这是一次真实的
       计费调用（非流式、几百 tokens），旧实现只取标题把 usage 扔了 —— 每个新会话漏一笔，
       官方账单里有、本地看板里没有。随 session:title 下发，渲染层记进 sess.titleUsage
       （会话级字段，不混进消息列表），store.getUsageStats 一并聚合。失败/无 usage 不带字段。 */
    const tu = (j.usage && j.usage.total_tokens != null) ? normalizeUsage(j.usage) : null;
    if (win && !win.isDestroyed()) win.webContents.send('session:title', { sessionId: params.sessionId, title: t, manual: !!manual, usage: tu, model: respModelOf(j, params), providerId: params.providerId || '' });
  } catch {} // 静默：失败保留截断标题，不重试
}

/* 缓存命中 tokens 归一（2026-12 计量面板重做第二刀，用户「数据不准」的最大来源）：
   DeepSeek 的 usage 带 prompt_cache_hit_tokens / prompt_cache_miss_tokens —— agent 长对话的
   输入大头是缓存命中（官方价约为未命中的 1/10），旧实现整个 usage 原样透传、记账只读
   prompt_tokens 全按未命中价计 → 费用虚高几倍。OpenAI 系（含千问兼容模式）在
   prompt_tokens_details.cached_tokens。这里归一成 cache_prompt_tokens 一个字段，
   store 记账按它拆「命中×折扣价 + 未命中×全价」。没有该字段的服务商 → 不加字段（老口径不变）。
   只加字段不改原值：prompt_tokens 仍是总输入（含命中），与官方 usage 语义一致。 */
function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return u;
  const hit = u.prompt_cache_hit_tokens != null ? u.prompt_cache_hit_tokens
    : (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens != null ? u.prompt_tokens_details.cached_tokens : null);
  if (hit == null || !(Number(hit) > 0)) return u;
  return Object.assign({}, u, { cache_prompt_tokens: Math.min(Number(u.prompt_tokens) || 0, Number(hit)) });
}

// 标题响应的模型章：服务器盖章优先（网关可能改写），没有回落发起时的模型（与 finalizeStream 同一条纪律）
function respModelOf(j, params) {
  const m = j && typeof j.model === 'string' ? j.model.trim() : '';
  return m || params.model || '';
}

// 手动入口：会话菜单「总结标题」；manual 标记让渲染层绕过 titleAuto 永久关闭
function summarizeTitle(win, params, answer) {
  return maybeGenerateTitle(win, params, answer, true);
}

module.exports = { startChat, resumeChat, stopChat, abortAll, isIdle, paramsOf, fetchModels, summarizeTitle, maybeGenerateTitle, roundLimit, toWireMessages, hydrateMessages, titleExcerpt, trimDebugContent, trimDebugMessage, clipDebugText, clipDebugBody, debugLimitOf, writeDebugResponse, debugFileName, normalizeUsage,
  countImageParts, idleWindowMs, IDLE_FIRST_MS, IDLE_MID_MS, DEBUG_TEXT_MAX, DEBUG_RESPONSE_MAX, DEBUG_URL_MAX, MAX_TOOL_ROUNDS, MAX_ROUNDS_CEILING,
  snapshotOf, snapshots, dropSnapshot, reconcileSnapshot }; // 崩溃对账快照只读面 + 写回纯函数（2026-12「刷新丢流」最小档，ipc.js 消费）
