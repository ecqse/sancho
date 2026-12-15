/* text-bits.js — 渲染层「纯文本加工」小函数集（不碰 DOM，可单测）
 *
 * 为什么抽出来（2026-11-21，拆 app.js 的第三刀）：
 *   前两刀（context-guard.js / smooth-pace.js）各拆一条内聚的链；这一刀收的是**散在 app.js 各处的
 *   纯文本小函数** —— 它们彼此无调用关系，但共享同一条性质：只吃普通值、只吐普通值，
 *   不碰 DOM / state / IPC。散着放时每个都要靠「vm 装载整个 app.js」才测得动；收进一个模块后
 *   node 直接 require 真身。选这九个是因为每一个都已有单测钉着（见下），零行为变化可自证。
 *
 * 成员与各自的兜底测试（改之前先看对应测试里的契约）：
 *   · makeSummary        —— 侧栏/文档卡摘要：首段 140 字封顶（test-idle [K] 的节流判据围着它转）
 *   · tailLines          —— 按逻辑行留尾（liveThinkTail 的行数那一半）
 *   · liveThinkTail      —— live 思考块的文字：行数 + 字数**两头封口**（test-live-think 16 断言；
 *                           它 prepend 在正文正上方，高度一抖正文就跟着抖 —— 批次 25 / 陷阱 72）
 *   · contextNoticeText  —— 截断提示条文案：「0 轮超窗」不许说「已省略最早的 0 轮」（test-context-guard
 *                           组 10 / 陷阱 42）；三种说法越靠后越严重，overBudget 必须说
 *   · hasContextNotice   —— 该不该挂提示条 = removedRounds > 0 || overBudget（只认前者会漏掉
 *                           「轮次太少、超出的量在本轮内部」那一档 —— 恰恰最该说的一种）
 *   · formatBytes        —— 体积说人话：0/非数/负数一律 '0 B'（test-attach 组 A1）
 *   · planAttach         —— 附件该不该收：非图片/空文件/超限各说清；**没带 MIME 的放行**，
 *                           真格式由主进程按文件头认（test-attach 组 A2 / 批次 22）
 *   · attachProblemLine  —— 一批不合格 → 一句话：名字最多点三个（test-attach 组 A3）
 *   · attachSummaryText  —— ≥2 个才报「N 个附件 · 合计体积」（test-attach 组 A4）
 *
 * 刻意不搬（留在 app.js）：
 *   · buildContextNotice（建 DOM 节点）、appendAttachments / reportAttachProblems（碰 state / 警告条）；
 *   · copyTextToClipboard（走 window.api）；
 *   · 设置窗那个 fmtBytes（4935 附近）—— 与 formatBytes 是**两份口径**（小数位/单位不同），
 *     合并属于行为变更，不在「零行为变化」的拆分里做（要并的话另开一批，先补对照测试）。
 *
 * 加载方式：index.html 里 <script src="text-bits.js"> 在 app.js **之前**（同 ContextGuard / SmoothPace）；
 * node 侧 require 得到同一个 factory 产物。app.js 顶部把函数挂 globalThis 别名
 * （vm 沙箱测试靠 ctx[fn] 取函数 —— 陷阱 93 三件套；这一刀没有可变状态，无 configure、无读写代理）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TextBits = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  function makeSummary(text) {
    const firstPara = (text.split(/\n{2,}/)[0] || '').replace(/[#*`>]/g, '').trim();
    return firstPara.length > 140 ? firstPara.slice(0, 140) + '…' : firstPara;
  }

  function tailLines(s, n) {
    const lines = s.split('\n');
    return lines.length <= n ? s : '…\n' + lines.slice(-n).join('\n');
  }

  /* live 思考块往 DOM 里塞的那段文字（清单第 8 条：思考出字时正文会跟着思考的长短来回动）。

     用户实测反馈（2026-09-20，千问那边最明显、DeepSeek 不抖）：思考出字时正文被顶着走。
     读代码找到的形状：`tailLines(s, 4)` 是**按逻辑行**裁的 —— 整段没有换行时（千问那种一整段）
     它走 `lines.length <= 4` 那一支，返回的是**整段**，一个字符都没裁（那一行的注释写着「只展示最新
     4 行」，可这一支根本不裁）。于是块高随思考字数一路长；有换行时更细一层：尾巴每滑一格，
     折出来的渲染行数会在 4/5/6 之间变 → 高度上下跳。而这块是 prepend 在 `.msg-bubble` 的
     第一个孩子，**正文 .md 就在它正下方** —— 上面高度一动，正文就跟着动。

     实测（批次 25 的抖动量具，40ms 采样）：修之前 live 块高度 33→199px（span 166）、
     **方向反转 5 次**，同一段时间里正文 .md 的视口位置走了 167px。

     两头封口：**盒子**由 CSS 的 max-height 钉住（那才是保证：不管文字怎么变，块高不再变），
     这里再把**字符串**钉住 —— 盒子裁切了，为一个几千字的文本每帧重排的成本还在。 */
  function liveThinkTail(s, maxChars) {
    const cap = maxChars || 320;
    const tail = s.length > cap ? s.slice(-cap) : s;
    const body = tailLines(tail, 4);
    // 只按字数截了才自己加省略号（按行截时 tailLines 已经加过，别叠两个）
    return tail === s ? body : '…\n' + body;
  }

  // 截断提示条：三种说法（P0.5-6），越靠后越严重 ——
  //   ① 只裁了中间几轮：老文案一字不改（升级前后观感相同）；
  //   ② 连首轮也丢了（droppedFirstRound）：用户最该知道的是「你的第一轮被丢了」；
  //   ③ 精简后仍超窗（overBudget）：**必须**说 —— 这一种会被服务端拒收，而旧实现只显示 ①，等于骗人。
  // 文案抽成纯函数（contextNoticeText）是为了能单测钉住一句话：**轮次为 0 时不许说「已省略最早的 0 轮」**。
  // 那种情况不是「省略了 0 轮」，而是「可省的旧轮根本不存在」——超出的量就在最新这一轮内部
  // （工具结果、整份读进来的文件），自动省略对它无能为力。旧文案读起来像故障，还把真因瞒住了。
  // 入参兼容老的「直接给个数字」写法（消息上的 contextTrim 是对象，见 renderMessages）。
  function contextNoticeText(info) {
    const it = typeof info === 'number' ? { removedRounds: info } : (info || {});
    const n = it.removedRounds || 0;
    if (it.overBudget) {
      const over = it.overBy ? `（仍超出约 ${Number(it.overBy).toLocaleString()} tokens）` : '';
      // n > 0：确实是「省略之后还装不下」；n === 0：一轮都没被省略（本会话轮次太少，可裁的旧轮不存在）
      // —— 两种事实必须分开说，否则「已省略最早的 0 轮」是个自相矛盾的句子。
      const why = n > 0
        ? `已省略最早的 ${n} 轮${it.droppedFirstRound ? '（含第一轮）' : ''}后仍装不下`
        : '本会话的轮次太少，没有可省略的旧轮；超出的量就在最新这一轮里（工具结果、整份读进来的文件最占地方），自动省略帮不上忙';
      return `⚠ 上下文超出模型窗口${over}：${why} —— 这一轮可能被服务端拒收。` +
        '建议换窗口更大的模型，或新开一个会话、把长内容拆开发。';
    }
    if (it.droppedFirstRound) {
      return `⚠ 上下文过长，已省略最早的 ${n} 轮对话（含第一轮）：模型窗口装不下「第一轮 + 最近几轮」`;
    }
    return `⚠ 上下文过长，已自动省略最早的 ${n} 轮对话`;
  }

  // 这条回复该不该挂上下文提示条。旧实现只认 removedRounds > 0 —— 于是「精简后仍超窗」那一档
  // （轮次太少、超出的量在本轮内部，恰恰是最该说的一种）removedRounds 正好是 0：
  // 发送那一刻插进 DOM 的提示条会被收尾的整条重渲染抹掉，重启后更是永远看不到（真话只写进了 store）。
  function hasContextNotice(msg) {
    const t = msg && msg.contextTrim;
    return !!(t && (t.removedRounds > 0 || t.overBudget));
  }

  // 体积说人话（纯函数）：1843 → '1.8 KB'。0 / 非数 / 负数一律 '0 B'（不显示 -1 B 这种谎话）
  function formatBytes(n) {
    const v = typeof n === 'number' && isFinite(n) && n > 0 ? Math.round(n) : 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    return (v / 1024 / 1024).toFixed(1) + ' MB';
  }

  // 该不该收（纯函数）：只吃普通值（name / size / type），只吐普通值。
  // 没带 type（空串）的**放行** —— 剪贴板里的图有时不带 MIME，真格式由主进程按文件头认
  // （blobs.sniffExt）；在这里按 type 拦掉，反而会把正常的图挡在门外。
  // ⚠ 这条流水线只管**图片**（粘贴/拖放/选图三条来路）。文件附件走另一条路
  // （composer.attachFile → dialog:pick-file）：那条路有真实路径、有预览、有主进程闸门；
  // 粘贴/拖放来的 File 没有路径（Electron 44 起 File.path 已移除），进不了文件通道。
  function planAttach(list, opt) {
    const max = (opt && typeof opt.maxBytes === 'number' && opt.maxBytes > 0) ? opt.maxBytes : 0;
    const ok = [];
    const bad = [];
    for (const f of list || []) {
      const name = (f && f.name) || '剪贴板图片';
      const size = f && typeof f.size === 'number' ? f.size : 0;
      const type = (f && f.type) || '';
      if (type && !/^image\//.test(type)) { bad.push({ name, why: '不是图片' }); continue; }
      if (!size) { bad.push({ name, why: '空文件' }); continue; } // 主进程也会以「空的图片数据」拒收，先说清楚
      if (max && size > max) { bad.push({ name, why: '超过 ' + Math.round(max / 1024 / 1024) + 'MB' }); continue; }
      ok.push(f);
    }
    return { ok, bad };
  }

  // 不合格的一批 → **一句话**（纯函数）。名字最多点三个，其余只报个数：
  // 那条警告只有一行宽，铺十个文件名等于什么都没说。
  // 出现「不是图片」时补一句正路（2026-12 改）：粘贴/拖放只收图，文件走 📎 选择 ——
  // 那条路有真实路径与内容预览，模型发送后用 read_file 去读。
  function attachProblemLine(bad) {
    const list = (bad || []).filter(Boolean);
    if (!list.length) return '';
    const head = list.slice(0, 3).map((b) => (b.name || '附件') + '（' + (b.why || '没能加入') + '）').join('、');
    const more = list.length > 3 ? ' 等 ' + list.length + ' 个' : '';
    const nonImage = list.some((b) => b.why === '不是图片');
    return '这些没有加进来：' + head + more +
      (nonImage ? '。粘贴/拖放只收图片 —— 传文件请点 📎 选择（可预览内容再发送），模型用 read_file 去读' : '');
  }

  // 「一共几个 · 多大」（纯函数）。**两个以上才说**：只有一个时 title 里已经写着名字与体积了
  function attachSummaryText(list) {
    const n = (list || []).length;
    if (n < 2) return '';
    const total = (list || []).reduce((s, a) => s + (a && typeof a.bytes === 'number' ? a.bytes : 0), 0);
    return n + ' 个附件' + (total ? ' · ' + formatBytes(total) : '');
  }

  return {
    makeSummary, tailLines, liveThinkTail,
    contextNoticeText, hasContextNotice,
    formatBytes, planAttach, attachProblemLine, attachSummaryText,
  };
});
