/* smooth-pace.js — 吐字节拍器与「卡住」判词（纯函数层，不碰 DOM，可单测）
 *
 * 为什么抽出来（2026-11-21，拆 app.js 的第二刀）：
 *   第一刀（context-guard.js）验证了「UMD + globalThis 别名 + 零行为变化」这套拆法，这一刀照抄形状。
 *   选这一段是因为它**全是纯函数**（只吃数、不碰 DOM）：smoothRelease 每一帧每条流都跑，
 *   noteArrival 是它的输入（源速率估计），stallText 是「卡住」的三档判词 —— 一条内聚的链，
 *   且已有 test-smooth-pace（37 断言 + 三契约模拟）与 test-idle [D]/[L] 兜底。
 *
 * 职责边界：
 *   · 搬进来：SMOOTH_PACE 参数表、smoothRelease（这一帧该吐几个字）、noteArrival（到货登记/EMA）、
 *     stallText（静默/饥饿/主线程被占 三档判词）。
 *   · 留在 app.js：advanceStream / catchUpStream / tick / paintStallInd / paintThinkingInd ——
 *     它们要碰 state.streams / DOM / rAF，是渲染层的泵；泵**调用**本模块，不另写一套节拍
 *     （看门狗补吐也走同一个 smoothRelease，见 app.js catchUpStream 注释）。
 *
 * 设计原文（批次 26「用延迟换平滑」的完整论证、批次 34 看门狗为什么另起一层）随实现搬在这里，
 * app.js 那段泵注释只留指针。三条契约（test-smooth-pace 钉住）：
 *   ① 不许一簇一簇地蹦（40ms 窗里不许整簇进来）；② 不许为了平滑吐得比源慢；
 *   ③ 滞后有界：积压永远在 deadlineSec 秒内放完（安全阀，也是收尾那一跳的幅度）。
 *
 * 加载方式：index.html 里 <script src="smooth-pace.js"> 在 app.js **之前**（同 ContextGuard）；
 * node 侧 require 得到同一个 factory 产物。app.js 顶部把函数挂 globalThis 别名、常量走顶层 const
 * （vm 沙箱测试靠 ctx[fn] 取函数、靠 runInContext 读词法绑定 —— 陷阱 93 的三件套）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SmoothPace = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------------- 吐字的节拍器（清单第 8 条「不流畅」那一半，批次 26） ----------------

     用户原话（2026-09-20）：「千问的出字速度慢、感觉不流畅，DeepSeek 还是很流畅的」。
     批次 25 修的是同一句话里的另一半（「思考出字，然后正文的内容会跟着思考的长短震动」）；
     这一批修「不流畅」本身（用户 2026-09-21 拍板：「做」= 用延迟换平滑）。

     先读代码，再动手。这批不是「泵太慢」—— 泵压根**不制造节奏，只搬运节奏**：
     上一版每帧 `shown += Math.max(2, round(dt/1000 * 1400))`（思考 1200），即「有多少立刻吐多少」，
     只有源超过 1400 字/秒时才限速；而服务商比这慢得多（几十字/秒是常态）。于是
     **屏上的节奏 = 服务商的推送节奏**：它一小撮一小撮地推，屏上就一簇一簇地蹦、中间空着 ——
     这就是「不流畅」。本来就匀的服务商（用户说顺的那条）看不出差别，所以症状只在慢而分片的那条上显形。

     改法：给吐字加一个**节拍器**。速率不再取「剩余量」，而取**源的平均到达速率**
     （`noteArrival` 的 EMA 估计）：源一小撮一小撮地推，屏幕匀速地吐；手里攥着的那一段就是缓冲，
     用来填平推送的间歇。速率公式（纯函数 `smoothRelease`，单测直接喂用例）：

         R = clamp( max(源速率估计, 积压 / deadlineSec), minRate, maxRate )

     · 源速率估计 = 相邻两次到货之间的**瞬时速率**（这一段多少字 ÷ 这一段多久）的 EMA。
       瞬时速率就是源的节奏本身；EMA 只是抗单次抖动。还没估出来时用 startRate ——
       **不能用满速**：离线模拟里第一簇按满速放掉之后，屏上立刻空一整个间隔，等于没平滑。
     · `积压 / deadlineSec` = 安全阀：估计失准（源突然快了十倍、或工具轮隔了几十秒）时不许无限落后，
       手上的积压永远在 deadlineSec 秒内放完。稳态下它就是「屏上比源晚 deadlineSec 秒的字」。
     · minRate 兜住「源慢到 1 字/秒」这种估计；maxRate 沿用原泵速（正文 1400 / 思考 1200）。

     代价（写在这里，免得日后被当成 bug）：屏上会比服务商晚一点点（稳态 ≈ deadlineSec 秒的字）。
     这笔钱花在哪：① 首字不延迟（还没有估计 → 按 startRate 起步，先出字再说）；
     ② **结尾不拖** —— 收尾时 finalizeStream 整条重渲染、剩余的字一次补全；
     ③ 代价是那一刻会跳一下，跳的幅度 = 当时的积压（e2e 里作为 lastLag/maxLag 记着）。

     改之前先量过（离线模拟 test/_sim26.js，非提交物；把几种源节奏 × 几种泵各跑一遍）：
       源「24 字 / 380ms」：单帧蹦出 22 → 1~2，最长静止 368ms → 32ms；
       源「1 字 / 25ms」（本来就匀）：前后一模一样（单帧 1 字）—— 不该被这次改动碰坏的正是它。

     到货时间戳用 performance.now()，与 rAF 的 ts 同一条时间轴 —— 别混用两种时钟。 */
  const SMOOTH_PACE = {
    startRate: 45,   // 还没估出源速率时的起步速率（字/秒）：只影响第一簇，宁慢勿蹦
    minRate: 20,     // 释放速率下限（字/秒）
    deadlineSec: 1,  // 积压必须在这么多秒内放完（安全阀，也是稳态滞后的上界）
    emaAlpha: 0.25,  // 源速率估计的 EMA 系数：约 4 次到货之后跟住
    minSampleMs: 8,  // 两次到货间隔短于它就跳过估计更新（同一批 TCP 分包的噪声，不是源的节奏）
    maxAnswer: 1400, // 正文满速（沿用批次 26 之前的值）
    maxThink: 1200,  // 思考满速（同上）
  };

  // 这一帧该吐几个字 —— 纯函数（只吃数、不碰 DOM），单测直接喂用例
  //   avail   缓冲里还没吐出去的字数
  //   rate    源速率估计（字/秒；0 = 还没估出来）
  //   dtMs    这一帧的时长（毫秒）
  //   acc     上一帧攒下的小数 —— 一帧 0.7 个字这种不攒住就永远吐不出来（floor 恒为 0）
  //   maxRate 这一路的满速上限（正文 / 思考不同）
  // 返回 { n, acc }：n = 这一帧吐几个字，acc = 留给下一帧的小数（封在 1 以内，防积欠越滚越大）。
  function smoothRelease(avail, rate, dtMs, acc, maxRate) {
    const S = SMOOTH_PACE;
    if (!(avail > 0) || !(dtMs > 0)) return { n: 0, acc: 0 };
    const base = rate > 0 ? Math.min(rate, maxRate) : Math.min(S.startRate, maxRate);
    const r = Math.min(maxRate, Math.max(S.minRate, base, avail / S.deadlineSec));
    const sum = (acc || 0) + (r * dtMs) / 1000;
    const n = Math.min(avail, Math.floor(sum));
    return { n, acc: Math.min(sum - n, 1) };
  }

  // 到货登记：更新「源速率估计」（字/秒）—— 节拍器的输入。now 由调用方给（performance.now()）。
  // 只认**同一条路**（思考 / 正文）的相邻两次到货：换相位时那一段间隔是两个相位之间的空档
  // （思考吐完到正文第一字之间可能空好几秒），拿它算速率会把估计砸到地板。
  function noteArrival(st, kind, n, now) {
    if (!st || !(n > 0)) return;
    const S = SMOOTH_PACE;
    const key = kind === 'think' ? 'thinkRate' : 'ansRate';
    const maxRate = kind === 'think' ? S.maxThink : S.maxAnswer;
    const prevTs = st.arrTs;
    const prevKind = st.arrKind;
    st.arrTs = now;
    st.arrKind = kind;
    if (!prevTs || prevKind !== kind) return; // 第一次到货 / 刚换相位：只记锚点，先按 startRate 走
    const gap = now - prevTs;
    if (gap < S.minSampleMs) return; // 同一批分包：不更新（是噪声，不是源的节奏）
    const inst = Math.min(maxRate, (n / gap) * 1000);
    const old = st[key] || 0;
    st[key] = old > 0 ? old * (1 - S.emaAlpha) + inst * S.emaAlpha : inst;
  }

  /* 静默/饥饿的判词（纯函数：单测直接喂用例，见 test/test-idle.js [D]）。
     把用户看到的「卡住」分成**三种互不混淆**的解释，并把它写进屏上那行字：
       · 定时器迟到（dogLateSec ≥1）→ **主线程被长任务占住**（rAF 限速不会让定时器迟到）；
       · 渲染侧饥饿（积压 > 0 且最近 ≥2s 一个字没吐）→ 数据一直在到，等的是画面；
       · 源侧静默（积压已吐空）→ 等的是服务商。
     为什么必须写进界面：这几种在屏上原本长得一模一样（一个不动的光标 + 冻住的字数），
     而处置完全不同 —— 主线程被占只能等它自己跑完；画面没跟上切一下窗口/等一帧就恢复；源侧只能等或换线。
     ⚠ 前缀「未完成 · 仍在接收」不许改：e2e 与文档按这几个字认这条信号（见批次 27 那几条）。 */
  function stallText(phase, sec, backlog, starved, dogLateSec) {
    const what = phase === 'think' ? '思考' : '回答';
    if (dogLateSec >= 1) return `未完成 · 界面被卡住 ${dogLateSec}s（定时器迟到：主线程被长任务占住，不是服务商的问题）`;
    if (backlog > 0 && starved) return `未完成 · 画面没跟上 · ${what}已静默 ${sec}s · 还有 ${backlog} 字在缓冲区没吐出来`;
    if (backlog > 0) return `未完成 · 仍在接收 · 还剩 ${backlog} 字在吐`;
    // 源侧静默：思考期要点名「思考期」—— 用户看到的那块「不动的思考文字」正是这一档
    return `未完成 · 仍在接收 · ${phase === 'think' ? '思考期：' : ''}服务商已 ${sec}s 没给新内容`;
  }

  return { SMOOTH_PACE, smoothRelease, noteArrival, stallText };
});
