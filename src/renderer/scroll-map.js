/* scroll-map.js — 滚动控制：长会话里怎么移动（2026-11-21 拆 app.js 第十二刀整体搬入）
 *
 * 历史注记：本模块原是「滚动控制 + 会话小地图」两族（同一件事的两半「怎么移动、怎么知道
 * 自己在哪」）。2026-12 用户原话「旁边这栏删了吧，感觉没什么用」—— 小地图整族删除
 * （renderMinimap / showMinimapTip / hideMinimapTip / updateMinimapActive + #minimap DOM/CSS），
 * 导航职责由问题目录（msg-search.js）接管。滚动这一族原样保留，论证一字未删：
 *
 * 滚动（歌词式丝滑跟随，两次实锤事故的产物）：
 * · **流式跟随与离散跳转彻底分开**（maybeScroll(false) vs maybeScroll(true)）：旧 tick 每帧调
 *   maybeScroll(pinned)，pinned=true 被当成 force → 每帧重启一个 320ms 缓动动画，easeInOutCubic
 *   第 16ms 只走万分之几 → 动画永远死在第一步，界面钉死（用户两次报「不跟随」才定位到）。
 * · 跟随 = 每帧指数趋近（滑行剩余距离的 30%），换行突增变缓坡；**整像素 + 24px 底部吸附**：
 *   亚像素滚动让文字每帧重采样抗锯齿 = 发颤；吸附区给画面静止时刻。
 * · 跟随权是流上的 st.follow：代码块/表格一次性增高几百 px 也不掉队；交出/重夺**只认真用户手势**
 *   （2026-12 二修：wheel 向上/触摸/拖滚动条交出；wheel 向下且贴底/点「回到底部」重夺）。
 *   旧口径「scroll 事件落点 isPinned 就重夺」被探针实锤误判：底部内容收缩时浏览器钳制 scrollTop，
 *   scroll 落点 gap≈0 被当成用户回底，阅读中的 follow=false 被强行抢回（A 场景）；小幅上滚 <80px
 *   仍在吸附区，wheel 刚交出同拍又被重夺（C 场景）。bind() 里的手势监听留在 app.js，经 configure 喂。
 * · 缓动动画与跟随互斥：动画进行中 followBottom 交出控制权，避免两路写 scrollTop 互相拉扯。
 * · **发送落点 anchorToRound**（2026-12 五修，用户「问题立马就到页面顶部，看着有点突兀」）：
 *   旧版发送即把提问钉到 64px 线 + 底部垫一大片空白等答案长 —— 一步位移 + 立刻出现的大空白
 *   就是突兀感的两个来源。新契约：发送那一拍**只做最小滚动**（提问已完整可见就一像素不动），
 *   答案在下方生长、视口由 followBottom 每帧指数趋近底部（st.follow 默认 true），提问随内容
 *   **从底部缓缓升到顶部**，空白垫片只在答案还没长够时兜底、长出来同量缩掉。
 * · **提问吸顶 maintainStickyQuestion**（同批，用户「长答案时提问会不会滚出屏幕上缘」）：
 *   「跟到答案结尾」与「提问不出上缘」物理上不能同时成立（答案超一屏必推走提问）。解法 =
 *   提问即将滚出上缘时收成一行吸顶条（#sticky-question，钉在标题带下、单行省略、点击跳回
 *   原问题）。每帧量提问 rect：top < 56（标题带高）且流在跑 → 挂条；提问回到视口内 / 流收尾 /
 *   换会话 → 摘条。吸顶条是**视图态**（不进 store、不占 #messages 流内高度，absolute 悬浮），
 *   文案取提问首段文本（textContent，无注入面）。
 * · 旧「锚定维持 maintainAnchor / 余量垫片 reserveAnchorRoom / maintainSpacer」三件
 *   （2026-12 二~四修「还是不会到顶」的产物）**随五修整族退役**：它们服务的是「发送即置顶」
 *   承诺，新契约不再置顶，垫片/补推失去存在理由。reclaimSpacer 保留为 no-op 兼容壳
 *   （finalizeStream 仍调它，老调用点不炸）；captureAnchor/restoreAnchor（切会话阅读位快照）
 *   与置顶无关，原样保留。
 *
 * 接缝（陷阱 93/94/95 三件套）：
 * · app.js 侧 Object.assign(globalThis, …) 挂函数别名（renderMessages/tick/bind 等调用点不动）；
 * · $ / state.streaming（getter）经 configure 喂；
 * · document / requestAnimationFrame / cancelAnimationFrame / performance 喂引用（陷阱 95，
 *   vm 沙箱里这些全局到不了模块闭包）；
 * · scrollAnimId 住模块内，app.js 的 scroll 监听经 isAnimating() 读动画态（不直接摸 id）。
 * 加载：index.html 里 <script src="scroll-map.js"> 在 app.js **之前**（同 ToolConfirm 先例）；
 * node 侧 require 得到同一个 factory 产物。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ScrollMap = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  let doc = typeof document !== 'undefined' ? document : null;
  let raf = typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame : null;
  let caf = typeof cancelAnimationFrame !== 'undefined' ? cancelAnimationFrame : null;
  let perf = typeof performance !== 'undefined' ? performance : null;
  let $ = () => null;
  let streaming = () => null;
  function configure(deps) {
    if (!deps) return;
    const setters = {
      document: (v) => (doc = v), raf: (v) => (raf = v), caf: (v) => (caf = v), perf: (v) => (perf = v),
      $: (v) => ($ = v), streaming: (v) => (streaming = v),
      onProgScroll: (v) => (progScrollNote = v),
    };
    for (const k of Object.keys(deps)) if (setters[k]) setters[k](deps[k]);
  }

  /* ---------------- 滚动控制：歌词式丝滑跟随 ---------------- */

  let scrollAnimId = 0;
  /* 程序性落点登记（2026-12）：followBottom / 缓动动画每帧写 scrollTop，真 DOM 随后派发 scroll
     事件；app.js 的跟随权判定拿「top 比上次小」当用户上滚 —— 程序自己滚出来的位移会被误判。
     这里每次程序写入都经 noteProgScroll 登记落点，app.js 的 scroll 监听据此跳过判定。
     住在模块内（与 scrollAnimId 同一条纪律：app.js 不直接摸内部状态，经 configure 喂的出口读）。 */
  let progScrollNote = null;
  function noteProgScroll(top) { if (progScrollNote) progScrollNote(top); }
  // bind() 的 scroll 监听要读「缓动动画进行中吗」（动画中不判跟随权）—— 经这个 getter，不直接摸 id
  function isAnimating() { return !!scrollAnimId; }

  /* 落点链代际（2026-12 切会话抽搐修，用户「切其他的对话框后有些抽搐」）：
     restoreAnchor / smoothScrollToNode 的跨帧复核链原先裸 raf(settle)，不占 scrollAnimId ——
     cancelScrollAnim 杀得掉缓动动画却杀不掉它。快速 A→B→C 切换时旧链还拿着 A 会话的锚节点
     逐帧算落点：节点已离树 rect 全 0 ⇒ 每帧往垃圾位置拽，与新会话自己的复核链互相打架
     （= 抽搐）；它还绕过 maintainReadAnchor 的 `|| scrollAnimId` 互斥闸，与阅读位补偿
     同帧各写各的 scrollTop（= 互拽）。
     处置：settleGen 代际号 —— 每条链捕获出生代际，cancelScrollAnim 递增代际即全部作废。
     **刻意不占 scrollAnimId**：复核期 isAnimating() 保持 false，app.js 的 scroll 监听 /
     followBottom 语义与旧版逐字一致（占 id 会改「动画进行中」的对外口径）；与
     maintainReadAnchor 的互斥改走 restoreAnchor 开头的手势宽限窗（见彼处）。 */
  let settleGen = 0;
  /* 在飞复核链计数（2026-12 抽搐二修）：app.js 的 cv 预热泵要避让「落点链活着」的窗口
     （ScrollMap.settleActive）—— 冷会话首跑的量高片会真改地形，与复核链同帧 = 互拽。
     计数只在**本代际**的链上增减：出生 +1，退出（收敛/超试/代际作废/离树）-1；
     代际作废的旧链退出时不减新链的账（gen 不符只 return，不减 —— 它的 +1 记在旧代际，
     cancelScrollAnim 递增代际时统一清零重记）。 */
  let settleLive = 0;
  function settleActive() { return settleLive > 0; }
  function cancelScrollAnim() {
    settleGen++; // 在飞的跨帧复核链下一帧自灭（捕获代际不符即退出，不再写 scrollTop）
    settleLive = 0; // 旧代际的账一笔勾销（旧链退出时 gen 不符、不会再减）
    if (scrollAnimId) {
      caf(scrollAnimId);
      scrollAnimId = 0;
    }
  }

  // 缓动跳转：easeInOutCubic，用户滚轮/触摸可随时打断。
  // reanchor（可选函数，2026-12 e2e 实锤 followOptInWorks gap=249 后加）：**移动靶**专用 ——
  // 流式期间内容还在长，发起时算好的 to 一拍之后就过期（缓动终点停在旧底部，与新底部差一截）。
  // 给了 reanchor 就每帧重取目标（如「此刻的 scrollHeight」）；不给 = 固定靶，老调用点逐字不变。
  // 每帧重算 dist/to 而不是重启动画：t0 不动，ease 曲线照走，只是终点跟着内容挪。
  function smoothScrollTo(target, dur = 420, reanchor = null) {
    const el = $('#messages');
    cancelScrollAnim();
    const from = el.scrollTop;
    const clampTo = (t) => Math.max(0, Math.min(el.scrollHeight - el.clientHeight, t));
    let to = clampTo(target);
    if (Math.abs(to - from) < 2 && !reanchor) {
      el.scrollTop = to;
      noteProgScroll(el.scrollTop);
      return;
    }
    const t0 = perf.now();
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const step = (now) => {
      if (reanchor) to = clampTo(reanchor());
      const dist = to - from;
      const p = Math.min(1, (now - t0) / dur);
      el.scrollTop = from + dist * ease(p);
      noteProgScroll(el.scrollTop);
      /* 移动靶收尾（2026-12 e2e 实锤 followOptInWorks gap=192 后加）：缓动走完那一刻内容可能
         又长了一截（源比缓动快）——固定 p=1 落点是「最后一帧算的 to」，与新底部还差 gap。
         有 reanchor 且收尾时仍差 ≥2px → 直接吸到此刻的真底（一次到位，不再排帧：动画已结束，
         followBottom 下一帧起接管）。无 reanchor 的老调用点不走这支，行为逐字不变。 */
      if (p >= 1 && reanchor) {
        /* 收尾再取一次真底（不是复用帧首那份 to）：e2e gap=192 的形状是「最后一帧算完 to 之后、
           动画结束之前内容又长了」——帧首 reanchor 的值到收尾时已过期。这里现取现吸。 */
        const finalTo = clampTo(reanchor());
        if (Math.abs(finalTo - el.scrollTop) >= 2) {
          el.scrollTop = finalTo;
          noteProgScroll(el.scrollTop);
        }
        scrollAnimId = 0; // 动画本体到此结束（下面的探针/补差链另排，别被尾部的 p<1 分支覆盖）
        /* 收尾后的「gap 没人补」兜底（2026-12 e2e followOptInWorks follow=ended gap=192 实锤）：
           finalize 契约是「收尾一像素不动」（app.js），followBottom 又只认活流 —— 缓动结束后
           若流没了（或下一帧才没），最后一截内容长出来的 gap 就永远没人补。
           所以**只要收尾时未贴底**就排一帧探针（不区分流态：流活着时探针下一帧验一次，
           还在就撤 —— advanceStream 管；没了就接管）。贴底则不排（没有 gap 可补）。
           探针/补差都用 settle 链：一帧 followBottom 只走 30%，链式排帧直到贴底（≤24px 吸附）。 */
        const settle = () => {
          scrollAnimId = 0;
          if (streaming()) return; // 流还活着：advanceStream 每帧驱动 followBottom，这里不抢
          followBottom();
          /* 续排判据用 gap>0 不用 isPinned（<80）：followBottom 自带 ≤24px 吸附，gap∈(24,80)
             时 isPinned 已判真、链会提前撒手留下一截（单测实锤停在 933/1000）。gap>0 才续排，
             吸附那步把最后 ≤24px 一口吃掉，收敛到真底。 */
          const box = $('#messages');
          if (box.scrollHeight - box.scrollTop - box.clientHeight > 0) scrollAnimId = raf(settle);
        };
        if (!isPinned()) {
          scrollAnimId = raf(settle);
        } else {
          scrollAnimId = 0;
        }
      } else {
        scrollAnimId = p < 1 ? raf(step) : 0;
      }
      $('#scroll-bottom').hidden = isPinned();
    };
    scrollAnimId = raf(step);
  }

  // 把某节点滚到视口上部（留出标题区），丝滑过渡。
  // ⚠ 长会话容器化（2026-12-07，.msg-wrap content-visibility:auto）后的**迭代钉靶**：
  // 屏外子树用估值占位，跨多轮的缓动会在滚动途中因「估值→真值」替换而漂靶（cv-probe 实锤 1690px）。
  // 第一版「预跳一次 ±120px 再重锚」不够：真高与估值的差**逐轮累积**，预跳 120px 只逼出 1 轮的真高，
  // 前面几百轮的估值差还在（cv-verify 生产 CSS 实锤：落点 -56px，目标被顶出视口上缘）。
  // 所以改成**迭代**：instant 跳 → 强制布局 → 用此刻 rect 重锚 → 还差 ≥2px 就再跳，
  // 每趟把途经子树的真高逼出来、锚点单调收敛（上限 8 趟防死循环；真 DOM 一两趟即收敛）。
  // 收敛后只做 ≤120px 的短缓动（观感与旧版一致）；无 cv 时第一趟重锚即 <2px，行为与旧版等价。
  // ⚠ 2026-12 白屏修连带（cvv 回归实锤 jumpLands -96px）：同帧迭代有**收敛不动点** ——
  // cv 可见性判定要跨渲染帧才更新，同帧 flush 逼不出途经轮真高，锚点停在假值上不再动
  // （trace：8 趟全 set 157326、off 恒 -56）。所以同帧循环收敛后**再跨帧复核 ≤8 帧**：
  // 每帧重锚一次，差 ≥2px 就 instant 修正；连续两帧 <2px 才放行短缓动。真 DOM 首帧即过。
  function smoothScrollToNode(node, dur) {
    if (!node) return;
    const box = $('#messages');
    const anchor = () => node.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 64;
    let want = anchor();
    if (Math.abs(want - box.scrollTop) > 160) {
      cancelScrollAnim();
      for (let i = 0; i < 8; i++) {
        const from = box.scrollTop;
        // 方向感知：往下跳宁少勿过（钳 want-120），往上跳钳 want+120 —— 落点邻域逼 cv 布局
        const near = want > from ? Math.max(from, want - 120) : Math.min(from, want + 120);
        box.scrollTop = near;
        noteProgScroll(box.scrollTop);
        void box.offsetHeight; // 强制布局：让 cv 把途经轮的真高度算出来再重锚
        const next = anchor();
        if (Math.abs(next - box.scrollTop) < 2 || next === want) break; // 收敛 / 锚点不再动（原地跳防死循环）
        want = next;
      }
      // 跨帧复核：同帧不动点可能停在假锚上（见头注），逐帧重锚修正，稳了才缓动收尾。
      // 代际闸（见 cancelScrollAnim 头注）：被 cancel / 新链顶替 / 锚节点离树（换会话）即自灭。
      let calm = 0, tries = 0;
      const gen = settleGen;
      settleLive++;
      const settle = () => {
        // isConnected 严格 true 才判离树（undefined = 宿主没提供该键，如单测桩，不据此自灭）
        if (gen !== settleGen || node.isConnected === false) return; // 代际作废：账已在 cancel 清零，不减
        const a = anchor();
        if (Math.abs(a - box.scrollTop) >= 2) {
          box.scrollTop = a;
          noteProgScroll(box.scrollTop);
          void box.offsetHeight;
          calm = 0;
        } else calm++;
        if (calm >= 2 || ++tries >= 8) { settleLive--; smoothScrollTo(anchor(), dur); return; }
        raf(settle);
      };
      raf(settle);
      return;
    }
    smoothScrollTo(anchor(), dur);
  }

  function isPinned() {
    const el = $('#messages');
    return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }

  // 流式跟随：每帧指数趋近底部（滑行剩余距离的 30%），换行突增变成缓坡而非硬跳
  // 与缓动动画互斥：动画进行中交出控制权，避免两路写 scrollTop 互相拉扯
  // 整像素 + 底部吸附区：亚像素滚动会让文字每帧重采样抗锯齿 = 发颤；
  // 距底 24px 内直接吸住，画面有静止时刻，不是一直在微动
  function followBottom() {
    const el = $('#messages');
    if (scrollAnimId) return;
    const max = el.scrollHeight - el.clientHeight;
    const gap = max - el.scrollTop;
    if (gap <= 0) return;
    el.scrollTop = gap <= 24 ? max : Math.round(el.scrollTop + gap * 0.3);
    noteProgScroll(el.scrollTop);
  }

  /* 阅读位补偿（2026-12 滚轮跳修，用户「滑动滚轮有时会一跳一下」）：
     视口**上方**的高度变了（cv 估值→真值替换、收尾换节点、避让 padding 对账、思考块折叠），
     scrollTop 数值没变但屏上内容整体平移 = 用户看到的「一跳」。浏览器自带滚动锚定
     （overflow-anchor:auto，styles.css）兜大部分；这里是**阅读态**的第二道保险：
     流式期间用户已交出跟随权（follow=false）时，每帧量「锚条顶边相对视口」的漂移，
     ≥2px 就补回 scrollTop —— 正在读的那几行钉死不动。
     纪律：
     · 只在 follow===false 且非缓动动画中动手（跟随/动画期间写 scrollTop 的是别人，别抢）；
     · 锚 = 跨视口顶线的那条 .msg-wrap（与 captureAnchor 同一选法），量 rect 不量 scrollHeight
       （cv 假总高下裸 scrollTop 不可信，节点锚天然免疫）；
     · **用户滚动必须重立基线**：wheel/touch/键盘/拖条都会动 scrollTop，锚的视口位置跟着变 ——
       那不是「内容漂了」而是「人自己滚了」，不重立基线就会把用户的滚动当漂移补回去（拽人）。
       所以手势监听调 invalidateReadAnchor() 作废锚 + 开 160ms 宽限窗（见下），窗后按新位置重选重立；
     · 补偿走 noteProgScroll 登记（scroll 监听不把它误判成用户滚动）；
     · 每帧至多一次、只补 ≥2px（亚像素抖动不追，追了就是发颤）。 */
  let readAnchorEl = null;
  let readAnchorTop = 0;
  /* 手势宽限窗（2026-12 用户「输出时滑动滚轮阻力很大」实锤后加）：
     invalidateReadAnchor 只作废锚，**下一帧**重立基线 —— wheel 事件与 scrollTop 真正落值
     之间隔着一拍（Chromium 滚轮走合成器线程异步滚动；平滑滚动/触控板惯性更是持续多帧）。
     旧口径下补偿恰好在「用户滚了、基线还没重立」的窗口里跑：把用户自己的位移当漂移补回去
     = 每一格滚轮都被拽回一截，手感就是「阻力大」。所以手势作废锚的同时开一个短宽限窗，
     窗内**只观察不补偿**：每帧重选锚、重立基线，等滚动落定后才恢复守位。
     160ms ≈ 10 帧：盖住事件→落值的一两拍与平滑滚动的收尾；惯性长尾靠每次新 wheel 续窗。
     窗内上方真发生 cv 突变会漏补一次 —— 浏览器 overflow-anchor 兜底，且下一窗帧即重立，
     宁可漏补一跳也不许拽用户的滚轮（两害相权：跳是偶发，拽是每格必现）。 */
  let readAnchorQuietUntil = 0;
  function invalidateReadAnchor() {
    readAnchorEl = null;
    readAnchorQuietUntil = (perf ? perf.now() : 0) + 160;
  }
  function maintainReadAnchor() {
    const st = streaming();
    const el = $('#messages');
    if (!el || !st || st.follow !== false || scrollAnimId) { readAnchorEl = null; return; }
    // 宽限窗内：滚动可能还在落值，逐帧重立基线，绝不动 scrollTop
    if (perf && perf.now() < readAnchorQuietUntil) { readAnchorEl = null; }
    const boxTop = el.getBoundingClientRect().top;
    if (!readAnchorEl || !readAnchorEl.isConnected) {
      // 选锚：跨顶线的那条（顶 ≤0 且底 >0）；全在顶线上方取最后一条。与 captureAnchor 同口径。
      const wraps = el.querySelectorAll('.msg-wrap');
      let pick = null;
      for (const w of wraps) {
        const r = w.getBoundingClientRect();
        if (r.top - boxTop > 0) break;
        pick = w;
        if (r.bottom - boxTop > 0) break;
      }
      readAnchorEl = pick;
      readAnchorTop = pick ? pick.getBoundingClientRect().top - boxTop : 0;
      return;
    }
    const now = readAnchorEl.getBoundingClientRect().top - boxTop;
    const drift = now - readAnchorTop;
    if (Math.abs(drift) >= 2) {
      el.scrollTop = Math.max(0, el.scrollTop + drift);
      noteProgScroll(el.scrollTop);
    }
    readAnchorTop = readAnchorEl.getBoundingClientRect().top - boxTop;
  }

  // force = 离散跳转（发送/回到底部/结束流）：走缓动动画并重夺跟随权
  // 流式期间用粘性跟随（st.follow）：代码块/表格一次性增高几百 px 也不会掉队；
  // 只有用户主动上滚（滚轮/触摸/拖滚动条）才交出控制权
  function maybeScroll(force) {
    const el = $('#messages');
    const st = streaming();
    if (force) {
      /* 「force」只该来自**用户自己的动作**（发送/点回到底部）。2026-12 用户实锤：
         「输出时界面自然跟着向下，但我阅读时还是要向上滑到开头」—— 根因是收尾 finalize 也走
         maybeScroll(true)：用户上滚阅读时 follow 已交出，回答一完成这里就无条件重夺跟随权 +
         缓动拽到底部，人正读的那几行被抢走。所以 force 尊重阅读意图：follow===false 时不拽
         （用户点「回到底部」仍到底 —— 那条路走 resumeFollow 先恢复跟随权；发送不受影响：
         beginStream 新建的流 follow 天生是 true，force 照常落底）。 */
      if (st && st.follow === false) {
        $('#scroll-bottom').hidden = isPinned();
        return;
      }
      if (st) st.follow = true;
      // 流还在跑 = 移动靶：每帧重取「此刻的底部」，否则缓动终点停在发起时的旧底部
      // （e2e 实锤：resumeFollow 后 gap=249 —— 内容在 320ms 缓动里又长了一截，固定靶追不上）。
      // 无流（切会话/启动落底）内容不动，固定靶即可，不排多余的每帧重取。
      smoothScrollTo(el.scrollHeight, 320, st ? () => el.scrollHeight : null);
    } else if (st && st.follow) {
      followBottom();
    } else if (st && st.follow === false) {
      maintainReadAnchor(); // 阅读态：视口上方高度突变时补回阅读位（滚轮跳修）
    }
    $('#scroll-bottom').hidden = isPinned();
  }

  /* ---------------- 发送落点：最小滚动（2026-12 五修「问题立马到顶部太突兀」） ----------------
     旧 reserveAnchorRoom/maintainSpacer 服务「发送即置顶」：垫一大片空白把提问钉到 64px 线。
     新契约不置顶 —— 提问发送后留在原位（它本来就在底部、完整可见），答案往下长、followBottom
     带着视口平滑下移，提问自然升上去。所以这里**不垫任何垫片**；唯一要做的兜底是「提问被输入条
     遮住下半截」时补最小滚动让它完整可见（只向下补、绝不往上拽）。垫片三件退役，reclaimSpacer
     留 no-op 壳兼容 finalizeStream 的老调用点。 */
  function reserveAnchorRoom() { /* 五修退役：不再预留置顶余量。保留函数名 = 老调用点不炸 */ }
  function maintainSpacer() { /* 五修退役：无垫片可对账 */ }
  function reclaimSpacer() { /* 五修退役：无垫片可回收（no-op 兼容壳） */ }

  // 发送那一拍的最小滚动：提问底边若被视口下缘（输入条悬浮遮住的那段）盖住，补到完整可见。
  // 只向下补（gap>0 才写），指数趋近与 followBottom 同一手感；提问已完整可见 → 一像素不动。
  function ensureQuestionVisible(userMsgId) {
    const box = $('#messages');
    const node = doc && doc.querySelector(`#messages [data-mid="${userMsgId}"]`);
    if (!node || !box) return;
    const r = node.getBoundingClientRect();
    const boxR = box.getBoundingClientRect();
    // 视口下缘留 96px：输入条（线态 ~51 + 底 padding 32）悬浮在底部，提问贴到它下面会被遮
    const visibleBottom = boxR.top + box.clientHeight - 96;
    const gap = r.bottom - visibleBottom;
    if (gap <= 1) return; // 已完整可见 / 在更上方 —— 不动
    const max = Math.max(0, box.scrollHeight - box.clientHeight); // 内容不足一屏时 max=0，不许写负值
    const target = Math.min(box.scrollTop + gap, max);
    box.scrollTop = target;
    noteProgScroll(box.scrollTop);
  }

  /* ---------------- 提问吸顶条（2026-12 五修「长答案时提问别滚出上缘」） ----------------
     每帧量本轮提问 rect：顶边越过标题带下沿（56px）且流还在跑 → 挂一行吸顶条；提问回到
     视口内 / 流收尾 / 换会话 → 摘。条是 absolute 悬浮（不占 #messages 流内高度 ⇒ 不影响
     scrollHeight/跟随判据），文案 = 提问首段文本（textContent 无注入面），点击跳回原问题。
     视图态不进 store；节点懒建、单例（#sticky-question），摘除即 remove。 */
  let stickyEl = null;
  let stickyMid = '';
  function getStickyEl() {
    if (stickyEl && stickyEl.parentNode) return stickyEl;
    if (!doc) return null;
    stickyEl = doc.createElement('button');
    stickyEl.setAttribute('id', 'sticky-question');
    stickyEl.setAttribute('type', 'button');
    stickyEl.setAttribute('title', '回到这个问题');
    stickyEl.className = 'sticky-question';
    const main = doc.querySelector('#main') || doc.body;
    if (main) main.appendChild(stickyEl);
    return stickyEl;
  }
  function removeSticky() {
    if (stickyEl && stickyEl.parentNode) stickyEl.parentNode.removeChild(stickyEl);
    stickyEl = null; stickyMid = '';
  }
  // 每帧调（advanceStream isActive）：st.questionMid = 本轮提问 id（send 挂上）。
  function maintainStickyQuestion() {
    const st = streaming();
    const box = $('#messages');
    if (!st || !st.questionMid || !box) { removeSticky(); return; }
    const node = doc && doc.querySelector(`#messages [data-mid="${st.questionMid}"]`);
    if (!node) { removeSticky(); return; }
    const r = node.getBoundingClientRect();
    const boxR = box.getBoundingClientRect();
    const top = r.top - boxR.top;
    // 提问顶边越过标题带下沿（56）= 即将/已经滚出上缘 → 吸顶；回到 56 以下（含滞后 8px 防抖）→ 摘
    if (top < 56) {
      const el = getStickyEl();
      if (!el) return;
      if (stickyMid !== st.questionMid || !el.textContent) {
        stickyMid = st.questionMid;
        el.textContent = st.questionText || '';
        el.onclick = () => {
          // 点条 = 用户主动上滚阅读（与 wheel 向上同一语义）：交出跟随权 + 清 questionMid 让条退位。
          // 不交权的话（2026-12 e2e stickyClickReturns 实锤）：跳回提问的同一帧 advanceStream 的
          // followBottom 又把视口拽回底部，提问瞬间再被推出上缘 → 3s 内永远等不到「回到视口内」。
          // 交权后 resumeFollow（点「回到底部」）经 questionAnchorMid 把吸顶条身份接回，闭环不破。
          const st = streaming();
          if (st) { st.follow = false; st.questionMid = ''; }
          const n = doc && doc.querySelector(`#messages [data-mid="${stickyMid}"]`);
          if (n) smoothScrollToNode(n);
        };
      }
      el.hidden = false;
    } else if (top > 64) {
      removeSticky();
    }
  }

  // 显式恢复跟随权（2026-12）：用户点「↓ 回到底部」这类**主动手势**专用 ——
  // maybeScroll(true) 现在尊重阅读意图（见上），主动回底必须先经这里把 st.follow 置回，
  // 否则「点了回到底部却只到一次底、下一帧又不跟」或「根本不动」。
  // questionMid 一并接回（2026-12 e2e stickyClickReturns 实锤后加）：yieldFollow 交权时清了它
  // （吸顶条退位），重夺跟随权 = 用户回到「跟着答案走」的状态，提问再被推出上缘时吸顶条必须
  // 还能挂回来 —— 不接回的话交权一次吸顶条就永久失踪（st.questionText 还在，接回是零成本的）。
  function resumeFollow() {
    const st = streaming();
    if (st) {
      st.follow = true;
      if (!st.questionMid && st.questionText && st.questionAnchorMid) st.questionMid = st.questionAnchorMid;
    }
    maybeScroll(true);
  }

  // 锚定维持（五修退役）：旧版把提问补钉到 64px 线，服务「发送即置顶」承诺。
  // 新契约不置顶（提问随内容自然升顶 + 吸顶条兜底），此函数留 no-op 壳兼容老调用点。
  function maintainAnchor() { /* 五修退役：不再补钉置顶 */ }

  /* ---------------- [10] 切会话阅读位快照（2026-12 白屏二修） ----------------
     病根同白屏一族：cv 屏外子树按 420px 估值占位，scrollHeight 是**假总高** ——
     裸 scrollTop 存/恢复跨会话必漂（缓存 LRU 淘汰后整树重建，估值差逐轮累积），
     钉到 scrollHeight 则可能落进估值撑出的空白区（= 切回来白屏）。
     契约：存「视口顶部是哪条消息（data-mid）+ 节点内偏移」，恢复按节点迭代钉靶
     （与 smoothScrollToNode 同一套：同帧 ≤8 趟 + 跨帧 ≤8 帧复核，逼出途经轮真高）。
     节点定位不依赖假总高，天然免疫占位漂移。找不到锚（畸形数据）宁回真底不猜。 */
  function captureAnchor() {
    const box = $('#messages');
    if (!box) return null;
    const wraps = box.querySelectorAll('.msg-wrap');
    if (!wraps.length) return null;
    const boxTop = box.getBoundingClientRect().top;
    let pick = null;
    // 锚 = 跨顶线的那条（顶 ≤0 且底 >0，正被阅读的消息）；全在顶线之上（贴底）取最后一条。
    // 不能取「顶线之下第一条」：跨线消息上半截才是用户在读的内容，锚下一条会整条跳丢。
    for (const w of wraps) {
      const r = w.getBoundingClientRect();
      if (r.top - boxTop > 0) break; // 已越过顶线，前面那条就是跨线者
      if (r.bottom === undefined || r.bottom - boxTop > 0) { pick = w; break; }
      pick = w; // 有真实底高且整条在顶线上方 → 继续找
    }
    const mid = pick && pick.dataset ? pick.dataset.mid : '';
    if (!mid) return null;
    const off = pick.getBoundingClientRect().top - boxTop; // 可为负：锚条上半截在视口上方
    return { mid, off, pinned: isPinned() };
  }

  function restoreAnchor(snap) {
    const box = $('#messages');
    if (!box || !snap) return false;
    cancelScrollAnim(); // 切会话瞬间旧缓动/旧复核链必须死，否则下一帧按旧落点拽人
    /* 切会话 = 换了一屏内容，阅读位补偿的旧锚/旧基线全部作废，并开手势宽限窗（与 wheel 同款）：
       下面的跨帧复核链不占 scrollAnimId（见 cancelScrollAnim 头注），maintainReadAnchor 的
       `|| scrollAnimId` 闸拦不住它 —— 不开窗的话，切回一条**正在生成**的会话（上面刚把
       follow 交成 false）时，补偿与复核链同帧各写各的 scrollTop 互拽。160ms 窗恰好盖住
       复核期（≤8 帧 ≈ 133ms），窗内只观察不补偿，链收敛后补偿再按新位置立基线。 */
    invalidateReadAnchor();
    const node = box.querySelector(`[data-mid="${snap.mid}"]`);
    if (!node) { // 锚不在了（消息被删/畸形）：回真底，绝不按假 scrollHeight 猜位置
      box.scrollTop = box.scrollHeight;
      noteProgScroll(box.scrollTop);
      return false;
    }
    /* 恢复非贴底阅读位 = 「用户上次在这条会话里读中间某处」，必须同时**交出跟随权**。
       否则切回一条**正在生成**的会话时（st.follow 仍是 true），下一帧 advanceStream 的
       maybeScroll(false) → followBottom 就把刚恢复好的位置拽回底部，而本函数的跨帧复核
       还在往锚上钉 —— 两路写 scrollTop 互相拉扯，正是「切回来位置变了 / 发颤」的形状。
       贴底快照不动 follow：那种情况用户本来就在跟着看，跟随继续才对。 */
    if (!snap.pinned) {
      const st = streaming();
      if (st && st.follow) st.follow = false;
    }
    const anchor = () => node.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - snap.off;
    let want = anchor();
    for (let i = 0; i < 8; i++) {
      box.scrollTop = want;
      noteProgScroll(box.scrollTop);
      void box.offsetHeight; // 强制布局：逼 cv 把途经轮真高算出来再重锚
      const next = anchor();
      if (Math.abs(next - box.scrollTop) < 2 || next === want) break;
      want = next;
    }
    // 跨帧复核：同帧收敛可能停在假锚上（cv 可见性要跨渲染帧才更新，见 smoothScrollToNode 头注）。
    // 代际闸 + 离树闸（见 cancelScrollAnim 头注）：再切会话 / 锚节点被换掉即自灭，绝不拿旧锚拽新屏。
    let calm = 0, tries = 0;
    const gen = settleGen;
    settleLive++;
    const settle = () => {
      // isConnected 严格 true 才判离树（undefined = 宿主没提供该键，如单测桩，不据此自灭）
      if (gen !== settleGen || node.isConnected === false) return; // 代际作废：账已在 cancel 清零，不减
      const a = anchor();
      if (Math.abs(a - box.scrollTop) >= 2) {
        box.scrollTop = a;
        noteProgScroll(box.scrollTop);
        void box.offsetHeight;
        calm = 0;
      } else calm++;
      if (calm >= 2 || ++tries >= 8) {
        settleLive--;
        // 贴底快照收尾吸到真底：锚条真高与离开时可能差几像素，不吸就「差一口气没到底」
        if (snap.pinned && isPinned()) { box.scrollTop = box.scrollHeight; noteProgScroll(box.scrollTop); }
        return;
      }
      raf(settle);
    };
    raf(settle);
    return true;
  }

  return {
    configure,
    isAnimating, cancelScrollAnim, smoothScrollTo, smoothScrollToNode, settleActive,
    captureAnchor, restoreAnchor,
    isPinned, followBottom, maybeScroll, resumeFollow, maintainAnchor, maintainReadAnchor, invalidateReadAnchor,
    reserveAnchorRoom, maintainSpacer, reclaimSpacer, noteProgScroll,
    ensureQuestionVisible, maintainStickyQuestion, removeSticky,
  };
});
