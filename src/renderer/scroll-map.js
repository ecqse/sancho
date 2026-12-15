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
 * · **锚定维持 maintainAnchor**（2026-12 用户截图「还是不会到顶」）：发送那一拍回答是空的，
 *   anchorToRound 的缓动被 scrollTop 钳制只能把提问带到半屏；流式每帧把提问补钉到 64px 线
 *   （只向下补、指数趋近、钳到 max），follow=false 且有 st.anchorMid 才动 —— 真手势交权
 *   （app.js yieldFollow 同时清 anchorMid）/ resumeFollow / 流收尾都退位；与发送缓动接力不互斥。
 * · **滚动余量垫片 #anchor-spacer**（2026-12 二修，用户再截图「还是不会到顶」）：补推治不了
 *   「物理上没路」—— 提问下方内容不足一屏时 max < want，钳制下提问永远到不了顶。修法：
 *   发送锚定时在 #messages 末尾垫一块空白，把「提问能钉到 64px 线」的余量**预留**出来；
 *   内容每长一寸垫片缩一寸（总高恒定 ⇒ 不跳屏、max 不缩 ⇒ 不钳制拽人）；真手势交权/显式
 *   回底时垫片逐帧指数缩零（只缩不涨，缩零移除）；finalize 回收（clamp 防拽）。垫片是
 *   纯空白 div，无 data-mid、不进任何遍历/计数；回收只许发生在「用户已授权离开锚点」或
 *   「流收尾」—— 锚定活着时垫片只增不减，这是「置顶承诺」的物理基础。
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

  function cancelScrollAnim() {
    if (scrollAnimId) {
      caf(scrollAnimId);
      scrollAnimId = 0;
    }
  }

  // 缓动跳转：easeInOutCubic，用户滚轮/触摸可随时打断
  function smoothScrollTo(target, dur = 420) {
    const el = $('#messages');
    cancelScrollAnim();
    const from = el.scrollTop;
    const max = el.scrollHeight - el.clientHeight;
    const to = Math.max(0, Math.min(max, target));
    const dist = to - from;
    if (Math.abs(dist) < 2) {
      el.scrollTop = to;
      noteProgScroll(el.scrollTop);
      return;
    }
    const t0 = perf.now();
    const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const step = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      el.scrollTop = from + dist * ease(p);
      noteProgScroll(el.scrollTop);
      scrollAnimId = p < 1 ? raf(step) : 0;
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
      // 跨帧复核：同帧不动点可能停在假锚上（见头注），逐帧重锚修正，稳了才缓动收尾
      let calm = 0, tries = 0;
      const settle = () => {
        const a = anchor();
        if (Math.abs(a - box.scrollTop) >= 2) {
          box.scrollTop = a;
          noteProgScroll(box.scrollTop);
          void box.offsetHeight;
          calm = 0;
        } else calm++;
        if (calm >= 2 || ++tries >= 8) { smoothScrollTo(anchor(), dur); return; }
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
      smoothScrollTo(el.scrollHeight, 320);
    } else if (st && st.follow) {
      followBottom();
    }
    $('#scroll-bottom').hidden = isPinned();
  }

  /* ---------------- 滚动余量垫片（2026-12 二修「还是不会到顶」） ----------------
     病根：锚定补推被 scrollTop 钳制 —— 提问下方内容不足一屏时，max < want，物理上没路。
     垫片把余量预留出来：height = max(0, want - (scrollHeight - 现有垫片 - 64))，即
     「提问钉到 64px 线还差多少路」就垫多少。内容生长时同量缩减，总高恒定不跳屏。
     三条纪律：① 锚定活着**总高恒定**（内容长一寸垫片缩一寸、内容缩一寸垫片补一寸 ——
     置顶承诺的物理基础，max 不缩就不钳制拽人）；② 交权/回底只缩不涨（用户已授权离开
     锚点，空白该退场），逐帧指数缩零防硬跳；③ finalize 回收 + clamp 防拽。 */
  function getSpacer(create) {
    const box = $('#messages');
    if (!box) return null;
    let sp = doc && doc.querySelector('#anchor-spacer');
    if (!sp && create && doc) {
      sp = doc.createElement('div');
      sp.setAttribute('id', 'anchor-spacer');
      sp.style.height = '0px';
      sp.style.flexShrink = '0';
      box.appendChild(sp);
    }
    return sp;
  }
  function spacerH(sp) { return sp ? (parseFloat(sp.style.height) || 0) : 0; }
  function setSpacerH(sp, h) { sp.style.height = Math.max(0, Math.round(h)) + 'px'; }

  // 发送锚定时调（app.js anchorToRound）：先量「还差多少路」再垫，垫完 total 恰好够 want。
  // 放在 smoothScrollToNode 之前 —— 缓动那一拍就有路可走，不用等下一帧补推。
  function reserveAnchorRoom() {
    const st = streaming();
    if (!st || !st.anchorMid) return;
    const box = $('#messages');
    const node = doc && doc.querySelector(`#messages [data-mid="${st.anchorMid}"]`);
    if (!node || !box) return;
    const want = node.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 64;
    // 目标总高 = want + clientHeight（提问钉 64px 线时 scrollTop=want 所需的 max）
    const deficit = want + box.clientHeight - box.scrollHeight;
    if (deficit <= 0) return; // 路已够宽：不垫（连 0px 空壳都不留，「不垫」要能被看见）
    const sp = getSpacer(true);
    setSpacerH(sp, spacerH(sp) + deficit);
  }

  // 流式每帧（advanceStream isActive）：锚定活着 → 总高恒定（内容长垫片缩、内容缩垫片补，
  // 缩到 0 移除、再缺再垫）；锚已退位但垫片还在 → 逐帧指数缩零（≤24px 吸附），缩完移除。
  function maintainSpacer() {
    const st = streaming();
    const box = $('#messages');
    if (!box) return;
    const node = st && st.anchorMid && st.follow === false
      ? doc.querySelector(`#messages [data-mid="${st.anchorMid}"]`) : null;
    let sp = getSpacer(false);
    if (node) {
      const want = node.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 64;
      const deficit = want + box.clientHeight - box.scrollHeight; // 含现有垫片 ⇒ h+deficit 即目标垫片高
      const nh = Math.max(0, spacerH(sp) + deficit);
      if (nh > 0) { if (!sp) sp = getSpacer(true); setSpacerH(sp, nh); }
      else if (sp) sp.remove(); // 内容已够一屏：空白退场，承诺由真内容兑现
      return;
    }
    if (!sp) return;
    const h = spacerH(sp);
    if (h <= 0) { sp.remove(); return; }
    setSpacerH(sp, h <= 24 ? 0 : h * 0.7);
    if (spacerH(sp) <= 0) sp.remove();
  }

  // finalize 回收（app.js）：垫片是流式期间的临时物，收尾必须退场。
  // 移除会缩 max → 浏览器钳制 scrollTop 可能拽人：先记 top，移除后钳回 min(top, max) 并登记。
  function reclaimSpacer() {
    const sp = getSpacer(false);
    if (!sp) return;
    const box = $('#messages');
    const top = box.scrollTop;
    sp.remove();
    const max = box.scrollHeight - box.clientHeight;
    if (top > max) { box.scrollTop = max; noteProgScroll(box.scrollTop); }
  }

  // 显式恢复跟随权（2026-12）：用户点「↓ 回到底部」这类**主动手势**专用 ——
  // maybeScroll(true) 现在尊重阅读意图（见上），主动回底必须先经这里把 st.follow 置回，
  // 否则「点了回到底部却只到一次底、下一帧又不跟」或「根本不动」。
  // 回底 = 用户授权离开锚点：清锚，垫片交给 maintainSpacer 逐帧缩零。
  function resumeFollow() {
    const st = streaming();
    if (st) { st.follow = true; st.anchorMid = ''; }
    maybeScroll(true);
  }

  // 锚定维持（2026-12 用户截图「还是不会到顶」）：anchorToRound 只在发送那一拍跑一次，
  // 而那一刻回答还是空的 —— scrollTop 被浏览器钳制在当时的 max（提问只能升到半屏）；
  // 内容随后在下方长出来、路变宽了，却没人再把提问补推到顶，观感就是「没锚」。
  // 修法：流式每帧（advanceStream，isActive 才调）把提问钉在 64px 线上 —— 只向下补
  // （gap>0 才写，绝不把用户往上拽），指数趋近与 followBottom 同一手感；钳到 max 天然
  // 处理「路还不够宽」的帧。交权与 follow 同一套纪律：任何真手势（app.js bind 里统一
  // 置 follow=false）或 resumeFollow（置 true）都让这里退位；缓动动画进行中也交权。
  // 收尾即停（流没了自然不再调）——「收尾不拽」契约不受影响。
  // ⚠ 不与缓动互斥（2026-12 二修）：发送缓动与补推是**接力**不是竞争 —— 缓动被钳制停在
  // 半屏时，补推同帧接着往 64px 线趋近（缓动下一帧从 from+dist*ease 继续，两路同向不拉扯）；
  // 若互斥，提问会在钳制位干等缓动 320ms 跑完才动，观感就是「卡一下」。
  function maintainAnchor() {
    const st = streaming();
    if (!st || !st.anchorMid || st.follow !== false) return;
    const box = $('#messages');
    const node = doc && doc.querySelector(`#messages [data-mid="${st.anchorMid}"]`);
    if (!node) return;
    const want = node.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 64;
    const max = box.scrollHeight - box.clientHeight;
    const target = Math.min(want, max);
    const gap = target - box.scrollTop;
    if (gap <= 1) return; // 已钉住 / 路还没长够 / 用户在更下方 —— 都不动
    box.scrollTop = gap <= 24 ? target : Math.round(box.scrollTop + gap * 0.3);
    noteProgScroll(box.scrollTop);
  }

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
    cancelScrollAnim(); // 切会话瞬间旧缓动必须死，否则下一帧按旧落点拽人
    const node = box.querySelector(`[data-mid="${snap.mid}"]`);
    if (!node) { // 锚不在了（消息被删/畸形）：回真底，绝不按假 scrollHeight 猜位置
      box.scrollTop = box.scrollHeight;
      noteProgScroll(box.scrollTop);
      return false;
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
    // 跨帧复核：同帧收敛可能停在假锚上（cv 可见性要跨渲染帧才更新，见 smoothScrollToNode 头注）
    let calm = 0, tries = 0;
    const settle = () => {
      const a = anchor();
      if (Math.abs(a - box.scrollTop) >= 2) {
        box.scrollTop = a;
        noteProgScroll(box.scrollTop);
        void box.offsetHeight;
        calm = 0;
      } else calm++;
      if (calm >= 2 || ++tries >= 8) {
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
    isAnimating, cancelScrollAnim, smoothScrollTo, smoothScrollToNode,
    captureAnchor, restoreAnchor,
    isPinned, followBottom, maybeScroll, resumeFollow, maintainAnchor,
    reserveAnchorRoom, maintainSpacer, reclaimSpacer, noteProgScroll,
  };
});
