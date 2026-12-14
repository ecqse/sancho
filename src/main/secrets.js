// src/main/secrets.js — 会话正文里的「疑似凭证」扫描与掩码（隐私批次 9）
//
// 为什么单独一个模块：同一张模式表要被**两个**消费方用 —— store-doctor 的 scan-secrets（只读列清单）
// 与 redact-secrets（写盘清洗）。两处各写一套模式，迟早分叉：**「扫描说干净、清洗却漏掉一种」**
// 正是这类工具最坏的失败方式。所以模式表只留这一份（这个仓库的一贯做法：判据只许有一处）。
//
// 起因（2026-09-18 收口会话的只读勘察）：真库 store.json 里躺着一段 provider dump 的**明文** apiKey。
// settings.providers[].apiKey 是 `enc:v1:`（DPAPI）—— 隐私批次 4/6 的防线是**有效**的；缺口在
// **会话正文**这一层：正文整体是明文，而**工具输出会被整段存进历史**（那一段大概是某轮诊断把 store
// 的内容 dump 了出来），于是凭证跟着进了历史，还随每轮请求重新发出去。
//
// 三条纪律：
//   ① **只认形状，不做网络校验**。这里判的是「像不像一把钥匙」，不是「这把钥匙还有没有效」。
//      误报的代价是「多报一行 / 多掩一处」；漏报才是真泄漏 —— 所以模式表宁可宽一点。
//   ② **不提供「把命中的明文交出去」的接口**：scan 只返回 kind 与计数，mask 只返回替换后的文本。
//      本仓库真踩过这个坑：一次诊断把库里的 sk-... 原样打印，于是它被写进了这场对话自己的历史里
//      （掩码扫描的命中从 1 处涨到 9 处）。要报就报 kind + 计数，**绝不回显**。
//   ③ 占位符必须**不再命中任何模式**（否则二次清洗会越掩越乱）—— `«redacted:<kind>»` 满足，
//      并有 test-secrets 的幂等断言钉住。
//
// 已知假阳（写在这儿免得下次当产品 bug 修）：Windows SID `S-1-5-21-…` 挂在 `Task-s` 这类词尾时，
// 早期没有 `\b` 的正则会把它当成 `sk-` 钥匙。现在模式串一律带 `\b`：`Task-s` 处**没有词边界**，
// 天然不命中（test-secrets 有断言）。这也是「不维护例外表」的做法 —— 用词的边界，不用白名单。
//
// 应用里的用法：**三处**，位置都是「数据要离开这里」的那一刻，而不是「用户打开某个界面」的那一刻 ——
// ① `store.diskPayload()`：落盘前掩会话正文（隐私批次 10，写库掩码）。
// ② `ipc.js` 的 `chat:tool-respond`：工具输出**进会话那一刻**掩（隐私批次 11）—— 这是这批
//    「源头掩码」的落点：掩在这里，同一条串既不会进内存历史、也不会随下一轮请求出网。
// ③ 只读清点与清洗（`tools/store-doctor.js` 的 scan-secrets / redact-secrets，CLI）。
// 设置页**不做全库自动扫**（见 index.html + CODEMAP 陷阱 49）：真库 59MB × 9 条模式，在「打开设置」
// 时扫一遍会把主进程卡住一下，而卡片上只多一个数字 —— 不值；要那个数字走 CLI。
// 注意 ①② 的代价都是 O(新内容)，与「全库扫一遍」不是一个量级（这正是它们能进热路径的原因）。
//
// 无 IO、无状态、纯函数：两处消费方（CLI 与将来的界面）各自负责读写盘。

// 模式表：`re` 必须带 `g`（replace/exec 都要靠它走完全串）；`kind` 会原样出现在报告与占位符里，
// 所以**不能含**能反过来命中别的模式的片段（纪律③）。
const PATTERNS = [
  { kind: 'openai-sk', re: /\bsk-[A-Za-z0-9][A-Za-z0-9_-]{19,}/g }, // OpenAI / DeepSeek / 一票兼容网关
  { kind: 'aws-akid', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { kind: 'aliyun-ak', re: /\bLTAI[0-9A-Za-z]{12,}\b/g },
  { kind: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/g },
  { kind: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { kind: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { kind: 'bearer-token', re: /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{24,}/g },
  { kind: 'private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
];

const REDACTED = (kind) => '«redacted:' + kind + '»';

function kindNames() { return PATTERNS.map((p) => p.kind); }

/* 命中位置表：**唯一的判定处**，scan 与 mask 都走它 ——
   这条是踩出来的：早先 mask 是「逐个模式 replace 一遍」，于是 `Authorization: Bearer sk-…`
   被两种模式同时命中，而第一个模式换完占位符后第二个模式就再也匹配不上了 →
   **扫描报 2 处、清洗只换 1 处**。那正是这份模块要防的「扫描与清洗分叉」，只不过发生在自己身上。
   现在的规则：一条串里**同一段字符只算一处命中**；重叠时按**模式表的先后**决定谁认领
   （越具体的形状排越前面：`Bearer sk-…` 归 openai-sk，`Bearer ` 那截前缀不入账也不被替换）。
   于是 scanText 的 total 与 maskText 的 total **恒等**——有断言钉着。 */
function findHits(text) {
  const claimed = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text))) {
      if (m.index === p.re.lastIndex) p.re.lastIndex++; // 零宽守卫：模式表改坏时不许死循环
      const start = m.index;
      const end = start + m[0].length;
      let overlap = false;
      for (const c of claimed) {
        if (start < c.end && end > c.start) { overlap = true; break; }
      }
      if (!overlap) claimed.push({ kind: p.kind, start, end });
    }
  }
  claimed.sort((a, b) => a.start - b.start);
  return claimed;
}

// 一处文本里的命中：只给 kind 与计数（纪律②：调用方拿不到明文，也就没法顺手打到控制台里）
function scanText(text) {
  const byKind = {};
  let total = 0;
  if (typeof text !== 'string' || !text) return { total, byKind };
  for (const h of findHits(text)) {
    byKind[h.kind] = (byKind[h.kind] || 0) + 1;
    total++;
  }
  return { total, byKind };
}

// 把命中换成占位符，计数与 scanText **同一个来源**（findHits），所以两边永远对得上。
// 从后往前拼（`at` 指针），不碰命中之外的任何字符 —— 包括没被认领的重叠片段。
function maskText(text) {
  const byKind = {};
  let total = 0;
  if (typeof text !== 'string' || !text) return { text, total, byKind };
  const hits = findHits(text);
  if (!hits.length) return { text, total, byKind };
  let out = '';
  let at = 0;
  for (const h of hits) {
    out += text.slice(at, h.start) + REDACTED(h.kind);
    at = h.end;
    byKind[h.kind] = (byKind[h.kind] || 0) + 1;
    total++;
  }
  out += text.slice(at);
  return { text: out, total, byKind };
}

// 会话是任意深的对象树，而凭证可能躺在任何一个字符串里（content / reasoning / tool_results[].content /
// tool_calls[].function.arguments / 将来新加的字段）。所以遍历**所有字符串值**，而不是逐个字段点名 ——
// 「枚举已知字段」的写法在下次加字段时就会静默漏掉一整类位置。
// 只替换字符串内容，形状一个字节都不动（数字/布尔/数组长度/对象键都不碰）。
function walkStrings(node, label, visit) {
  if (typeof node === 'string') return visit(label, node);
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) node[i] = walkStrings(node[i], label, visit);
    return node;
  }
  if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) node[k] = walkStrings(node[k], label, visit);
    return node;
  }
  return node;
}

// label = 消息上的**顶层字段名**（content / reasoning / tool_results / tool_calls / 其它）。
// 报告里那一列要回答的是「这是正文里的，还是某个工具的输出带进来的」—— 后者才是这次泄漏的来源。
// 顶层系统提示词排最前：它是「会话级字段」里最可能被粘凭证的一处（批次 30 起纳入遍历）。
const WHERE_ORDER = ['systemPrompt', 'content', 'reasoning', 'tool_results', 'tool_calls'];

function eachSessionString(sess, visit) {
  // 会话**顶层**的字符串也要过一遍（批次 30 起有 `sess.systemPrompt` 这个字段）：提示词恰恰是用户
  // 最爱粘凭证的地方，而它原先整个在射程外（这个函数只遍历 messages[*]，顶层字段没人管）。
  if (sess && typeof sess.systemPrompt === 'string') sess.systemPrompt = visit('systemPrompt', sess.systemPrompt);
  const msgs = sess && Array.isArray(sess.messages) ? sess.messages : [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    for (const k of Object.keys(m)) m[k] = walkStrings(m[k], k, visit);
  }
}

function newAcc() { return { total: 0, byKind: {}, where: {} }; }

function accumulate(acc, r) {
  acc.total += r.total;
  for (const k of Object.keys(r.byKind)) {
    acc.byKind[k] = (acc.byKind[k] || 0) + r.byKind[k];
  }
}

function whereOf(label) { return WHERE_ORDER.indexOf(label) >= 0 ? label : 'other'; }

// 逐会话清点。**不写任何东西**；`index` 与 store-doctor report 的会话序号一致（好让人对着找）。
function scanSessions(sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  const rows = [];
  const byKind = {};
  let total = 0;
  let scannedChars = 0;
  let sessionsWithHits = 0;
  for (let i = 0; i < list.length; i++) {
    const acc = newAcc();
    eachSessionString(list[i], (label, text) => {
      scannedChars += text.length;
      const r = scanText(text);
      if (!r.total) return text; // 只读：原样返回，不改树
      accumulate(acc, r);
      const w = whereOf(label);
      acc.where[w] = (acc.where[w] || 0) + r.total;
      return text;
    });
    total += acc.total;
    if (acc.total) sessionsWithHits++;
    for (const k of Object.keys(acc.byKind)) byKind[k] = (byKind[k] || 0) + acc.byKind[k];
    rows.push({
      index: i,
      id: (list[i] && list[i].id) || '',
      title: (list[i] && list[i].title) || '(untitled)',
      hits: acc.total, byKind: acc.byKind, where: acc.where,
    });
  }
  return { sessions: rows, sessionsWithHits, total, byKind, scannedChars };
}

// 就地掩码（**会改传进来的树**）：调用方要么已经决定写盘、要么明确不要这份改动（DRY-RUN 打印完就丢）。
// 想保留原文就先 clone —— 这里不替调用方做决定，免得「以为只预览、其实已经改了内存态」。
function maskSessions(sessions) {
  const list = Array.isArray(sessions) ? sessions : [];
  const rows = [];
  const byKind = {};
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    const acc = newAcc();
    eachSessionString(list[i], (label, text) => {
      const r = maskText(text);
      if (!r.total) return text;
      accumulate(acc, r);
      const w = whereOf(label);
      acc.where[w] = (acc.where[w] || 0) + r.total;
      return r.text;
    });
    total += acc.total;
    for (const k of Object.keys(acc.byKind)) byKind[k] = (byKind[k] || 0) + acc.byKind[k];
    rows.push({
      index: i,
      id: (list[i] && list[i].id) || '',
      title: (list[i] && list[i].title) || '(untitled)',
      hits: acc.total, byKind: acc.byKind, where: acc.where,
    });
  }
  return { sessions: rows, total, byKind };
}

/* ---------------- 占位符识别：给「写回闸门」用（隐私批次 11） ----------------
   为什么需要它，而不是让调用方自己 indexOf('«redacted:')：
   掩码一旦生效，「我手里只有占位符、没有原文」这个事实就会沿着**工具循环**反过来伤到用户 ——
   模型读了含钥匙的文件（读到的是占位符），再被要求「把配置整体重写一遍」，于是它写回的是
   **占位符版**：真实凭证被悄悄抹掉，而且模型会回报 success（它确实写成功了）。这是「掩码」
   换来的新失败模式，属于必须堵掉的那一类（静默篡改 > 明确报错）。
   所以这里只回答「这段文本里有几处我们自己的占位符」，**不回答原文**（纪律②）；
   由 tools.js 的 write_file / edit_file 拿它当闸门：有占位符就拒绝写，把话说给模型和用户听。
   只认**模式表里有的 kind**（`«redacted:foo»` 这种手打的不算）：否则用户正文里恰好写了这个形状，
   就会莫名其妙写不进文件 —— 而这类「无判据的拦截」正是本仓库最讨厌的东西。 */
const REDACTED_RE = new RegExp('«redacted:(' + PATTERNS.map((p) => p.kind).join('|') + ')»', 'g');

function findPlaceholders(text) {
  const kinds = [];
  if (typeof text !== 'string' || !text) return { total: 0, kinds };
  REDACTED_RE.lastIndex = 0; // 共享正则：每次用前归零（与 findHits 同一条纪律）
  let m;
  while ((m = REDACTED_RE.exec(text))) kinds.push(m[1]);
  return { total: kinds.length, kinds };
}

/* ---------------- 工具输出进会话那一刻掩（隐私批次 11） ----------------
   形状固定：`toolResults` 是 `[{ tool_call_id, content }]`，`content` 是 executeTool 结果的
   `JSON.stringify`（见 ipc.js 的 chat:tool-respond）。就地掩 `content`，**只换字符串内容**，
   所以：① 仍是合法 JSON（占位符里没有引号/反斜杠，有断言钉着）；② tool_call_id 与数组长度
   一个字节不动（配平关系不能被掩码破坏，否则服务端会 400）。
   计数只回 kind（纪律②）。空串/无命中一律原样返回 —— 「没命中」是常态（绝大多数工具输出不含凭证），
   热路径上不该为它多分配。
   注意：这里**不做全库扫**（那是 CLI 的事），代价只与本轮工具输出的大小有关。 */
function maskToolResults(results) {
  const list = Array.isArray(results) ? results : [];
  const byKind = {};
  let total = 0;
  for (const r of list) {
    if (!r || typeof r !== 'object') continue;
    if (typeof r.content !== 'string' || !r.content) continue;
    const m = maskText(r.content);
    if (!m.total) continue;
    r.content = m.text;
    total += m.total;
    for (const k of Object.keys(m.byKind)) byKind[k] = (byKind[k] || 0) + m.byKind[k];
  }
  return { results: list, total, byKind };
}

module.exports = {
  PATTERNS, kindNames, REDACTED,
  scanText, maskText, scanSessions, maskSessions,
  findPlaceholders, maskToolResults,
};
