/* context-guard.js — 上下文护栏的估算与截断层（纯函数为主，不碰 DOM，可单测）
 *
 * 为什么抽出来（2026-11-21，拆 app.js 的第一刀）：
 *   app.js 7200+ 行是本项目最大的结构债（评价原话「用流程补偿结构」）。拆分按 table-repair.js /
 *   study-format.js 的既有先例走：UMD、无新依赖、零行为变化、测试全绿才算数。选这一段开刀是因为
 *   它内聚（估算→预算→截断一条链）、纯函数占比最高、且已有 test-context-guard.js 全套断言兜底。
 *
 * 职责边界（哪些搬进来、哪些刻意留在 app.js）：
 *   · 搬进来：窗口表/override 解析、文本/图片/消息估算、ctxBudget、轮次裁剪、单轮闸门、truncateHistory，
 *     以及校准系数 ctxCalibration 的**存放与更新**（calibrate() 把 finalizeStream 里那三行公式原样收编，
 *     读写各有唯一出口：getCalibration / setCalibration / calibrate）。
 *   · 留在 app.js：effectiveSystemPrompt / fixedOverheadTokens / estimateCtxTokens 三个**接线函数** ——
 *     它们要读 state.settings / activeSession() / TOOLS 这些渲染层状态，搬进来就得把 state 传进传出，
 *     反而制造第二份口径。本模块通过 configure() 收两个回调（fixedOverhead / contextOverride），
 *     估算与截断用的仍是 app.js 那一份真源（P0.5-3 的纪律：一间屋一把尺）。
 *
 * 三条硬约束（与 table-repair 同款，test-context-guard.js 钉住）：
 *   ① 一间屋一把尺：ctxBudget = floor(窗口 × 0.9)，单轮闸门 / 截断 / 路由器 ctxOk 共用；
 *      router.js 那份**有意重复**的公式边界必须相等（test-autoroute-glue 第 10 组）。
 *   ② override 非法/越界一律视同留空，绝不夹到边界（手滑多打一个 0 比不填更危险）。
 *   ③ 校准 clamp [0.5, 3]、EMA 各半；没有 usage / 没记估算值时一个字节都不改（不瞎猜）。
 *
 * 加载方式：index.html 里 <script src="context-guard.js"> 在 app.js **之前**（同 TableRepair）；
 * node 侧 require 得到同一个 factory 产物。app.js 顶部把顶层名字接回词法作用域（const 别名），
 * 于是 app.js 内部与 vm 沙箱测试的调用形状一个字不用改。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ContextGuard = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULT_CONTEXT_LIMIT = 32000; // 未知模型保守取 32K：宁可提前精简（界面有提示）也不要超窗被拒
  var MIN_KEEP_ROUNDS = 3; // 至少保留最近 3 轮

  // 模型 → 窗口表：按小写子串匹配，命中即用。设置里的 contextWindow（数字）可整体覆盖。
  var CONTEXT_WINDOWS = [
    [/gemini/, 1000000],
    [/claude/, 200000],
    [/gpt-/, 128000],
    [/moonshot-v1-8k/, 8000],
    [/moonshot-v1-32k/, 32000],
    [/moonshot/, 128000],
    [/kimi/, 128000],
    [/deepseek/, 64000],
    [/glm-/, 128000],
    [/qwen|qwq/, 128000],
  ];

  // 上下文窗口 override（设置里的手填值，tokens）：合法区间 [MIN, MAX]。
  // 优先级 override > 模型名正则表 > 保守默认；非法/超界一律视同留空（回落自动），
  // 绝不「夹到边界」——手滑多打一个 0 被静默改成 2M 窗口，比不填更危险。
  var CTX_WINDOW_MIN = 4096;
  var CTX_WINDOW_MAX = 2000000;

  function parseContextWindow(raw) {
    var t = String(raw == null ? '' : raw).trim();
    if (!t) return null;
    var n = Number(t);
    if (!Number.isFinite(n)) return null;
    var i = Math.round(n);
    if (i < CTX_WINDOW_MIN || i > CTX_WINDOW_MAX) return null;
    return i;
  }

  // 接线（app.js 启动时调一次）：两个回调都是「读渲染层真源」的薄壳，本模块不持有第二份状态。
  //   fixedOverhead()   → 系统提示 + 工具 schema + 结构开销（app.js 的 fixedOverheadTokens）
  //   contextOverride() → state.settings.contextWindow 的原始值（解析仍走 parseContextWindow）
  // 没接线时：开销按 0、override 按空 —— 纯函数单测可以不接线直接喂数字。
  var hooks = { fixedOverhead: function () { return 0; }, contextOverride: function () { return null; } };
  function configure(h) {
    if (h && typeof h.fixedOverhead === 'function') hooks.fixedOverhead = h.fixedOverhead;
    if (h && typeof h.contextOverride === 'function') hooks.contextOverride = h.contextOverride;
  }

  function contextWindowFor(model) {
    // 只管「设置里手填的 override」这一层；越界/脏值也走同一个校验，视同没填
    var override = parseContextWindow(hooks.contextOverride());
    if (override) return override;
    var id = String(model || '').toLowerCase();
    for (var k = 0; k < CONTEXT_WINDOWS.length; k++) {
      if (CONTEXT_WINDOWS[k][0].test(id)) return CONTEXT_WINDOWS[k][1];
    }
    return DEFAULT_CONTEXT_LIMIT;
  }

  // 校准系数：吸收「模型自带系统提示」等**内容侧**固定偏差。
  // 每次流结束用真实用量更新，clamp 到 [0.5, 3]，防止个别异常值把护栏带跑偏。
  // 存放收编进本模块（原 app.js 顶层 let）：读 getCalibration / 写 setCalibration / 更新 calibrate，
  // 三个出口都在下面，app.js 与测试经由别名访问的仍是这同一份。
  // ⚠ 口径（批③，2026-12）：cal **只乘内容，不乘本地固定开销**（系统提示 + 工具 schema + 结构开销）。
  //   那几样是我们自己逐字拼的 ASCII/中文文本，estimateTextTokens 对它们的估算本就准；旧口径
  //   (fixed + 内容) × cal 把这份准确估算也乘上去 = 双重惩罚 —— 4096 窗 + cal 2 + 工具表 ~1951
  //   时固定开销 ×2 ≈ 3902 独自超预算 3686，**连 1 个字都发不出去**（批②加 git 实锤）。
  //   配套：calibrate 的 ratio 必须先把 fixed 从真实用量里扣掉（见下），否则 cal 会把 fixed 的
  //   偏差再吸收一遍，内容侧被双重放大 —— 估算与校准是同一把尺的两面，必须一起改。
  var ctxCalibration = 1;
  function getCalibration() { return ctxCalibration; }
  function setCalibration(v) { ctxCalibration = v; }
  // finalizeStream 的校准公式（EMA 各半 + clamp）：没有 usage / 估算值为 0 时不动。
  // 第三参 fixedTokens = 本次请求的本地固定开销估算（app.js 的 fixedOverheadTokens，经 st.fixedTokens
  // 递来）。ratio = (真实 prompt_tokens − fixed) / (估算 − fixed)：cal 只学**内容侧**的偏差。
  // 不传（老调用形状 / 纯函数单测）按 fixed=0，与旧公式逐字相同。
  // 真实用量比 fixed 还小（服务端没把工具 schema 计进 prompt_tokens 等）→ 内容侧 ratio 无意义，
  // 这一轮不更新（不瞎猜，与「没有 usage 不动」同一条纪律）。
  function calibrate(promptTokens, estTokens, fixedTokens) {
    if (!promptTokens || !estTokens) return ctxCalibration;
    var fixed = Number(fixedTokens) || 0;
    if (fixed < 0) fixed = 0;
    var realContent = promptTokens - fixed;
    var estContent = estTokens - fixed;
    if (realContent <= 0 || estContent <= 0) return ctxCalibration;
    var ratio = realContent / estContent;
    if (Number.isFinite(ratio) && ratio > 0) {
      ctxCalibration = Math.min(3, Math.max(0.5, ctxCalibration * 0.5 + ratio * 0.5));
    }
    return ctxCalibration;
  }

  function estimateTextTokens(text) {
    if (typeof text !== 'string' || !text) return 0;
    var cjk = 0;
    var other = 0;
    for (var ch of text) {
      var c = ch.codePointAt(0);
      if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff) ||
          (c >= 0x3040 && c <= 0x30ff) || (c >= 0xac00 && c <= 0xd7a3) ||
          (c >= 0xff00 && c <= 0xffef)) cjk++;
      else other++;
    }
    return Math.ceil(cjk + other / 3.5);
  }

  // 图片的「解码后字节数」：两种形态必须算出同一个值，否则同一张图换个存法就换一份预算。
  //   · 外置（blobRef.bytes）—— 落盘时算的就是原字节数；
  //   · 内嵌（dataUrl）—— 按 base64 长度换算并扣掉 '=' 填充，才能与 blobRef.bytes 逐字节对齐；
  //   · 外链拿不到字节 → 0（由调用方给固定小值）。
  function imageBytesOf(part) {
    if (!part) return 0;
    var ref = part.blobRef;
    if (ref && Number.isFinite(ref.bytes) && ref.bytes > 0) return ref.bytes;
    var url = part.image_url && part.image_url.url;
    var m = /^data:[^;]+;base64,([A-Za-z0-9+/]*={0,2})$/.exec(String(url || ''));
    if (!m) return 0;
    var pad = m[1].endsWith('==') ? 2 : m[1].endsWith('=') ? 1 : 0;
    return Math.floor(m[1].length * 3 / 4) - pad;
  }

  // 图片：按「解码后字节数 / 750」估（≈ OpenAI 的像素/750 量级），小图保底 85。
  // w/h 只供占位比例用、不参与估算（外置后字节数是已知量，不必解像素；像素级视觉估算进 backlog）。
  function estimateImageTokens(part) {
    var bytes = imageBytesOf(part);
    if (!bytes) return 500;
    return Math.max(85, Math.ceil(bytes / 750));
  }

  function estimateTokens(content) {
    if (typeof content === 'string') return estimateTextTokens(content);
    if (Array.isArray(content)) {
      return content.reduce(function (sum, part) {
        if (!part) return sum;
        if (part.type === 'text') return sum + estimateTextTokens(part.text);
        if (part.type === 'image_url') return sum + estimateImageTokens(part);
        return sum;
      }, 0);
    }
    return 0;
  }

  // 单条消息完整开销：正文 + tool_calls 参数 + 工具结果 + 每条固定结构开销
  function estimateMessageTokens(m) {
    var sum = estimateTokens(m.content) + 4;
    if (Array.isArray(m.tool_calls)) {
      for (var i = 0; i < m.tool_calls.length; i++) {
        var tc = m.tool_calls[i];
        sum += estimateTextTokens(tc.function && tc.function.name) +
               estimateTextTokens(tc.function && tc.function.arguments) + 8;
      }
    }
    if (Array.isArray(m.tool_results)) {
      for (var j = 0; j < m.tool_results.length; j++) {
        var tr = m.tool_results[j];
        sum += estimateTextTokens(typeof tr === 'string' ? tr : JSON.stringify(tr));
      }
    }
    return sum;
  }

  // 可用上下文预算：窗口 × 0.9（得给回复留地方）。**一间屋一把尺**：单轮闸门 / 截断 /
  // 路由器的窗口硬过滤（router.js 的 ctxOk）都按这个数比，谁都不许自己再写一遍 × 0.9。
  // ⚠ router.js 是共享模块（渲染层反过来依赖它，方向不能反），所以那条公式在它那里**有意重复一份**；
  //   两者边界必须永远相等 —— 由 test-autoroute-glue.js 第 10 组钉住（连 floor 的小数位差一起）。
  function ctxBudget(limit) {
    return Math.floor(limit * 0.9);
  }

  // 一份「按请求形态组织的」消息数组要花多少上下文（含固定开销与校准系数）。
  // 固定开销经 hooks.fixedOverhead 读 app.js 那份真源（effectiveSystemPrompt + TOOLS schema），
  // 本模块不另拼一份 —— 估算与发送共用同一个出口（P0.5-3）。
  // 口径（批③）：est = fixed + ceil(内容 × cal)。fixed 不乘 cal（理由见 ctxCalibration 注释）；
  // 三处估算（单轮闸门 / 截断 / 路由 routeEstTokens）都经本函数，天然同一把尺。
  function estimateCtxTokens(msgs) {
    var fixed = hooks.fixedOverhead();
    var sum = 0;
    var list = msgs || [];
    for (var i = 0; i < list.length; i++) sum += estimateMessageTokens(list[i]);
    return fixed + Math.ceil(sum * ctxCalibration);
  }

  // 截断策略里**与窗口无关**的那一半：顺序配对（user 开新轮，assistant 并入当前轮；不按固定步长——
  // 历史可能因过滤空回合而错位），保留「首轮 + 最近 MIN_KEEP_ROUNDS 轮」，用索引集合拼接，
  // 避免首轮与保留轮重叠时重复。
  // 抽出来的理由：窗口只决定「要不要用它」，不决定「用成什么样」——于是 routeEstTokens 能在
  // **还不知道会用哪个模型**的时候，先算出本地精简后那份有多大（那就是它的窗口门槛）。
  function trimmedMessagesOf(messages, opts) {
    var o = opts || {};
    var rounds = [];
    for (var i = 0; i < messages.length; i++) {
      var m = messages[i];
      if (m.role === 'user') rounds.push([m]);
      else if (rounds.length) rounds[rounds.length - 1].push(m);
    }
    var keepFrom = Math.max(0, rounds.length - MIN_KEEP_ROUNDS);
    var kept = [];
    var keptRounds = 0;
    for (var r = 0; r < rounds.length; r++) {
      // dropFirst：不保首轮（只留最近 MIN_KEEP_ROUNDS 轮）—— 留给「连首轮 + 最近几轮都装不下」那条
      // 退路，见 truncateHistory。默认 false = 与升级前逐轮相同。
      if ((r === 0 && !o.dropFirst) || r >= keepFrom) {
        for (var k = 0; k < rounds[r].length; k++) kept.push(rounds[r][k]);
        keptRounds++;
      }
    }
    return { kept: kept, totalRounds: rounds.length, keptRounds: keptRounds };
  }

  // 单轮超窗闸门（作业 1.5）：发送前只估算「最新一轮 + 固定开销」。阈值口径与 truncateHistory 统一：
  // 可用预算 = ctxBudget（要留空间给回复）——一间屋一把尺，否则两边对「塞不塞得下」的判断会打架。
  // 截断策略保住首轮 + 最近 MIN_KEEP_ROUNDS 轮，可这一轮自己就塞不下时它救不回来——它就是「最近一轮」，
  // 照样原样发出去 → 服务端整条拒收（用户看到「莫名发不出去」）。所以这一种要在本地当场拦下，
  // 让用户拆分发送，而不是等服务器拒。
  function singleRoundGuard(content, model) {
    var limit = contextWindowFor(model);
    var budget = ctxBudget(limit);
    var est = estimateCtxTokens([{ role: 'user', content: content }]);
    return { ok: est <= budget, est: est, limit: limit, budget: budget };
  }

  function truncateHistory(messages, model) {
    var limit = contextWindowFor(model);
    var budget = ctxBudget(limit);
    var estTokens = estimateCtxTokens(messages);

    if (estTokens <= budget) {
      return { messages: messages, truncated: false, estTokens: estTokens, limit: limit, budget: budget, overBudget: false, overBy: 0, droppedFirstRound: false };
    }

    var t = trimmedMessagesOf(messages);
    // estTokens 返回「实际发出去的那份历史」的估算值：流结束要拿它跟真实 prompt_tokens 比来校准，
    // 若拿截断前的全量估算去比，比例会被系统性地压低，把系数带跑偏（见 finalizeStream）
    var sent = t.kept;
    var sentTokens = estimateCtxTokens(sent);
    // removedRounds = 真正被省略的轮数（提示条文案「已自动省略最早的 N 轮」靠它说话）。
    // 用「总轮数 - 留下的轮数」算：旧公式 rounds.length - keepFrom - 1 会低报
    // （30 轮只留 4 轮时它算成 2 轮，等于告诉用户「几乎没省略」）
    var removedRounds = Math.max(0, t.totalRounds - t.keptRounds);
    var droppedFirstRound = false;

    // 下限本身仍超窗（「首轮 + 最近几轮」合计超预算，或最新一轮自己就超）：再试一次「不保首轮」。
    // 只在它**真的变小**时才采用 —— 否则这里等于凭空多丢一轮内容（首轮是用户的原始意图，
    // 丢它比丢中间轮贵）。换来的好处很实在：本来这一轮会被服务端整条拒收，现在至少发得出去。
    if (sentTokens > budget) {
      var alt = trimmedMessagesOf(messages, { dropFirst: true });
      var altTokens = estimateCtxTokens(alt.kept);
      if (altTokens < sentTokens) {
        droppedFirstRound = true;
        sent = alt.kept;
        sentTokens = altTokens;
        removedRounds = Math.max(0, t.totalRounds - alt.keptRounds);
      }
    }

    var overBy = Math.max(0, sentTokens - budget);
    return {
      messages: sent, truncated: true, estTokens: sentTokens, limit: limit, budget: budget,
      removedRounds: removedRounds, overBudget: overBy > 0, overBy: overBy, droppedFirstRound: droppedFirstRound,
    };
  }

  return {
    DEFAULT_CONTEXT_LIMIT: DEFAULT_CONTEXT_LIMIT,
    MIN_KEEP_ROUNDS: MIN_KEEP_ROUNDS,
    CONTEXT_WINDOWS: CONTEXT_WINDOWS,
    CTX_WINDOW_MIN: CTX_WINDOW_MIN,
    CTX_WINDOW_MAX: CTX_WINDOW_MAX,
    configure: configure,
    parseContextWindow: parseContextWindow,
    contextWindowFor: contextWindowFor,
    getCalibration: getCalibration,
    setCalibration: setCalibration,
    calibrate: calibrate,
    estimateTextTokens: estimateTextTokens,
    imageBytesOf: imageBytesOf,
    estimateImageTokens: estimateImageTokens,
    estimateTokens: estimateTokens,
    estimateMessageTokens: estimateMessageTokens,
    ctxBudget: ctxBudget,
    estimateCtxTokens: estimateCtxTokens,
    trimmedMessagesOf: trimmedMessagesOf,
    singleRoundGuard: singleRoundGuard,
    truncateHistory: truncateHistory,
  };
});
