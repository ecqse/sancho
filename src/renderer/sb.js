// sb.js — 自绘 DOM 滚动条（2026-12 三修：用户原话「一下变大一下变小太突兀」）
//
// 为什么自绘：原生 ::-webkit-scrollbar 上「平滑变粗」是 Chromium 死路（像素探针实锤，
// 死路清单见 styles.css 滚动条段注释 a–e）：状态切换改 border/width 不重绘；Win11 Fluent
// overlay 的原生 hover 满槽扩张无过渡 = 跳变根因。自绘 = 普通 DOM，宽/色走 CSS transition。
//
// 三态（与 styles.css .sb-bar/.sb-thumb 段配套）：
//   ① 静止 4px 细线 --sb-idle；② body.is-scrolling（app.js bind 挂摘）→ --sb-scrolling；
//   ③ 鼠标进右缘槽带 → .sb-near：4→8px + --sb-hover（160ms ease-out）；拖动 .sb-drag 最深。
//
// 几何纪律：接管前量下容器**原生槽宽**（offsetWidth−clientWidth），接管后 scrollbar-width:none
// 会让内容变宽 —— 用 padding-right 补回同一槽宽，内容几何零变化（主区 --msg-gutter 对齐补偿
// 依赖这条）。槽宽记录在 rec.gutter，条宽/槽带判定都用它，不另写死。
//
// 加载即自启动（index.html 在 app.js 之前引）；node 下 module.exports 供测试。
'use strict';

const SB_MIN_THUMB = 40; // 与旧原生 min-height 同：长文里也抓得住
const SB_MAX_THUMB = 160; // 上限（2026-12 四修，用户「滑块也太长了吧」）：纯比例 ch²/sh 在
// 稍长会话（sh≈2.5ch）给出 ~215px 长条（sb-thumb-len-probe 实锤）。封顶后长会话统一短滑块；
// 拖拽手感不受损：映射用同一份 h，拖满轨道仍走完全程（探针 [5]）。
// ⚠ measure 与 onMove 两处必须同一份算法 —— 只封一处 = 拖动脱靶（显示位置与映射比例对不上）。
const thumbHOf = (ch, sh) => Math.min(SB_MAX_THUMB, Math.max(SB_MIN_THUMB, Math.round(ch * ch / sh)));

function createSb(doc, win) {
  const recs = new Map(); // el → rec
  const now = () => (win.performance && win.performance.now ? win.performance.now() : Date.now());
  let mouse = { x: -1, y: -1 };
  let raf = 0;
  let drag = null; // { rec, startY, startTop }

  const isScrollableY = (el) => {
    const oy = win.getComputedStyle(el).overflowY;
    return (oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1;
  };

  function adopt(el) {
    if (recs.has(el)) return recs.get(el);
    // 槽宽同源：主区 = --msg-gutter（与输入区右补偿同一个数）；其他容器 = 旧全局原生槽宽 12。
    // 不量 offsetWidth−clientWidth：全局 ::-webkit-scrollbar{width:0} 兜底已把原生槽归零，量不到。
    const gutter = el.id === 'messages'
      ? (parseFloat(win.getComputedStyle(doc.documentElement).getPropertyValue('--msg-gutter')) || 14)
      : 12;
    const cs = win.getComputedStyle(el);
    const rec = {
      el, gutter,
      padR: parseFloat(cs.paddingRight) || 0,
      posStatic: cs.position === 'static',
      bar: null, thumb: null, lastTop: -1, lastH: -1,
    };
    // 槽宽补偿：内容几何不变（border-box 全局成立，padding 吃进 offsetWidth）。
    // ⚠ #messages 例外（2026-12 首开横移修，hshift-probe 实锤）：它的 scrollbar-width:none +
    //    右 padding 补槽已在 styles.css 里**从第一帧**做好（几何最终态），这里再叠加一次补偿
    //    会把 padR 62→76、内容左缘再左移 7px。所以主区只设 scrollbarWidth（同值幂等）不动 padding；
    //    其他容器没有 CSS 预设，照旧叠加补偿。
    el.style.scrollbarWidth = 'none';
    if (el.id !== 'messages') el.style.paddingRight = (rec.padR + gutter) + 'px';
    if (rec.posStatic) el.style.position = 'relative';
    const bar = doc.createElement('div');
    bar.className = 'sb-bar';
    bar.style.width = gutter + 'px';
    const thumb = doc.createElement('div');
    thumb.className = 'sb-thumb';
    bar.appendChild(thumb);
    el.appendChild(bar);
    rec.bar = bar; rec.thumb = thumb;
    // 拖动：thumb 上按下 → 全文档 move/up（pointer capture 保证出界也收得到）
    thumb.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      drag = { rec, startY: e.clientY, startTop: el.scrollTop };
      bar.classList.add('sb-drag');
      try { thumb.setPointerCapture(e.pointerId); } catch (_) { /* 老引擎兜底靠 document 监听 */ }
    });
    // 点轨道（thumb 之外）= 翻页：与原生槽点击同语义。
    // 方向判定全用**视口坐标**（thumb rect vs 点击点）——rec.lastTop 是条内 translate 值，混用会恒判向上。
    bar.addEventListener('pointerdown', (e) => {
      if (e.target !== bar) return;
      const tr = rec.thumb.getBoundingClientRect();
      const dir = e.clientY < tr.top + tr.height / 2 ? -1 : 1;
      el.scrollTop += dir * el.clientHeight * 0.9;
    });
    el.addEventListener('scroll', () => schedule(), { passive: true });
    recs.set(el, rec);
    return rec;
  }

  function release(rec) {
    rec.el.style.scrollbarWidth = '';
    rec.el.style.paddingRight = '';
    if (rec.posStatic) rec.el.style.position = '';
    rec.bar.remove();
    recs.delete(rec.el);
  }

  /* 读写分批（2026-12 掉帧第三线）：旧版 sync 是「读几何 → 写 style → 再读 rect」交错 ——
     写把布局标脏后，下一次读（本容器的 getBoundingClientRect / 下一个容器的 scrollHeight）
     都变成强制同步重排，N 个收编容器 = N 趟。现在拆成 measure（只读）/ apply（只写），
     schedule 里先把所有容器读完，再统一写 —— 一帧至多一趟布局。几何/三态/拖动算法一字未动。 */

  // 只读：量出这一帧该画什么（不碰任何 style/class）
  function measure(rec) {
    const el = rec.el;
    const visible = isScrollableY(el) && el.clientHeight > 0;
    if (!visible) return { rec, visible: false };
    const ch = el.clientHeight, sh = el.scrollHeight;
    const h = thumbHOf(ch, sh);
    const maxTop = ch - h;
    const st = el.scrollTop;
    const top = sh > ch ? Math.round((st / (sh - ch)) * maxTop) : 0;
    // ③ 槽带判定（含条自身宽度；鼠标在 thumb 上时 target 是 thumb，rect 用容器右缘算不受影响）
    const r = el.getBoundingClientRect();
    const inV = mouse.x >= r.right - rec.gutter && mouse.x <= r.right && mouse.y >= r.top && mouse.y <= r.bottom;
    return { rec, visible: true, ch, st, h, top, near: inV || !!(drag && drag.rec === rec) };
  }

  // 只写：把 measure 的结果落到 DOM（同值不写 —— 不标脏布局，别的读家跟着受益）
  function apply(m) {
    const rec = m.rec;
    const wantDisplay = m.visible ? '' : 'none';
    if (rec.bar.style.display !== wantDisplay) rec.bar.style.display = wantDisplay;
    if (!m.visible) return;
    // 条钉可视盒：**top 恒 0 + 整条 transform 抵消 scrollTop**。
    // 探针实锤两条死路：absolute 子元素包含块 = 内容顶 padding box（top:0 会随内容滚出屏）；
    // 而改 top 跟随 scrollTop 又会让**命中区停在滚前布局位**（paint 与 hit 脱节，点不到）。
    // transform 是唯一 paint/hit 同步跟随的形状。thumb 自己的 translateY 在条内坐标系，比例映射不变。
    if (rec.bar.style.top !== '0px') rec.bar.style.top = '0px';
    const barTf = 'translateY(' + m.st + 'px)';
    if (rec.bar.style.transform !== barTf) rec.bar.style.transform = barTf;
    const barH = m.ch + 'px';
    if (rec.bar.style.height !== barH) rec.bar.style.height = barH;
    if (rec.bar.style.right !== '0px') rec.bar.style.right = '0px';
    if (m.h !== rec.lastH) { rec.thumb.style.height = m.h + 'px'; rec.lastH = m.h; }
    if (m.top !== rec.lastTop) { rec.thumb.style.transform = 'translateY(' + m.top + 'px)'; rec.lastTop = m.top; }
    if (rec.bar.classList.contains('sb-near') !== m.near) rec.bar.classList.toggle('sb-near', m.near);
  }

  function schedule() {
    if (raf) return;
    raf = win.requestAnimationFrame(() => {
      raf = 0;
      // 第一遍：结构对账（补挂/释放是 DOM 增删，必须先于几何读做完）+ 只读量几何
      const ms = [];
      recs.forEach((rec) => {
        if (!rec.el.isConnected) { release(rec); return; }
        // 宿主 innerHTML='' 会把条一起抹掉（renderMessages 切会话 / renderSidebar 重画都是这形状），
        // 而 el 还连在文档上、recs 还认着它 → sweep 永远跳过 = 条永不回来（sb-wipe-probe 实锤）。
        // 这里发现条不在宿主里就原位补挂（监听器都在 bar/thumb 上，跟着节点走，无需重绑）。
        if (rec.bar.parentNode !== rec.el) { rec.el.appendChild(rec.bar); rec.lastTop = -1; rec.lastH = -1; }
        ms.push(measure(rec));
      });
      // 第二遍：统一写。读全部做完才开始写 ⇒ 写脏的布局不会在本帧再被读到
      for (const m of ms) apply(m);
    });
  }

  /* 新容器收编（2026-12 掉帧修复）：全树扫描从**每帧路径**挪到**低频路径**。
     旧实现把 querySelectorAll('*') + 逐元素 getComputedStyle 放在 schedule 的 rAF 里，
     而 schedule 被 scroll / mousemove（双份）/ 全 body MutationObserver 触发 ——
     流式吐字每帧改 DOM ⇒ 每帧全树扫。探针实锤（_scratch/sb-jank-probe.js，240 轮 1.5 万节点）：
     扫一遍 11.8ms；mousemove 触发的帧中位 13.9ms / 最大 26.1ms；模拟流式 40 帧里 8 帧超 16.7ms
     —— 这就是「用着掉帧」的主因。滚动容器的出现是低频事件（切会话/开弹层/学习视图），
     不配每帧找一遍。三条低频入口：
       ① MutationObserver 只对**新增元素子树**做定向扫（querySelectorAll 限定在 addedNodes 内，
          流式追加的是文本节点 ⇒ 零扫描）；attributes 变更不再触发扫描（apply 自己写 style
          引发的自激风暴就此断根），只 schedule 同步已收编容器；
       ② 500ms 兜底轮询：抓「内容后来才长高」的容器（childList 看不见 textContent 撑高），
          全树扫每 500ms 至多一次，且只在没有定向扫覆盖时做；
       ③ resize 照旧。
     几何/三态/拖动逻辑一字未动。 */
  let sweepTimer = 0;
  /* 全树扫描的**候选选择器 + 分片**（2026-12 gap13/15/16/17 探针链实锤：80 轮长会话静止时
     每 500ms 一个 60~140ms 长任务，滚动/静止同形 —— 兜底轮询这一扫。逐层点名：
     gap15：getComputedStyle 6.5 万次/500ms ≈ 全树节点（hljs span 全带 class）；
     gap16：标签白名单后 gcs 降到 1385 次/1~3ms，长任务只降到 ~60ms；
     gap17：querySelectorAll(48 支选择器) 自己 43~47ms/次（6.7 万节点逐支匹配）—— 选择器再窄，
     **匹配成本与全树节点数成正比**，这是引擎侧的下界。
     所以兜底轮询改**分片**：选择器按标签拆成 12 条（每条 4 支属性），取列表每帧至多 2 条、
     逐元素 computed+几何检查每帧 ≤2ms（SWEEP_SLICE_MS），都排进 rAF —— 长任务从
     「每 500ms 一刀 60~140ms」变成「若干 ≤2ms 小片摊在几帧里」。修后 gap14 复验：
     滚动/静止各 4s，longtask=0、帧中位 16.7ms、最大 17.2ms（修前同形状 8~16 个长任务/8s）。
     定向扫（MO addedNodes）与 resize 走同一条分片路：新增子树通常很小，一片就完。
     漏网诚实边界：无 id/class/style/hidden 的裸容器、或给正文标签加 overflow:auto 会漏收 ——
     本仓 styles.css 的 12 条 overflow-y:auto 规则逐条核对过全落在候选形状上。加滚动容器时想起这条。 */
  const SWEEP_TAGS = ['div', 'main', 'section', 'aside', 'nav', 'article', 'form', 'ul', 'ol', 'table', 'dialog', 'textarea'];
  const SWEEP_ATTRS = ['[id]', '[class]', '[style]', '[hidden]'];
  // 12 标签 × 4 属性 = 48 支；拆成 12 次查询（每标签 4 支合一条），单次匹配成本 ≈ 全树的 1/12
  const SWEEP_SELS = SWEEP_TAGS.map((t) => SWEEP_ATTRS.map((a) => t + a).join(','));
  let sweepQueue = [];      // 待检查元素
  let sweepCollectAt = 0;   // 取列表分片的游标（下一条选择器）
  let sweepCollectRoot = null; // 全树兜底时的查询根（doc）；定向扫不入此路
  let sweepRaf = 0;
  const SWEEP_SLICE_MS = 2; // 每帧最多花 2ms 在候选检查上

  function sweepCheck(el) {
    if (recs.has(el) || el.classList.contains('sb-bar') || el.classList.contains('sb-thumb')) return;
    const oy = win.getComputedStyle(el).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1) adopt(el);
  }
  function sweepPump() {
    sweepRaf = 0;
    const t0 = now();
    // ① 先把候选列表取齐（每帧至多取 2 条选择器，摊平匹配成本）
    while (sweepCollectRoot && sweepCollectAt < SWEEP_SELS.length && now() - t0 < SWEEP_SLICE_MS) {
      const sel = SWEEP_SELS[sweepCollectAt++];
      for (const el of sweepCollectRoot.querySelectorAll(sel)) sweepQueue.push(el);
    }
    if (sweepCollectRoot && sweepCollectAt >= SWEEP_SELS.length) { sweepCollectRoot = null; sweepCollectAt = 0; }
    // ② 再逐元素检查（每帧 ≤2ms）
    while (sweepQueue.length && now() - t0 < SWEEP_SLICE_MS) sweepCheck(sweepQueue.shift());
    if (sweepCollectRoot || sweepQueue.length) sweepRaf = win.requestAnimationFrame(sweepPump);
  }
  function sweep(root) {
    if (root && root !== doc && root.querySelectorAll) {
      // 定向扫：新增子树通常很小，直接查完入队（子树根自己也可能就是容器）
      for (const sel of SWEEP_SELS) for (const el of root.querySelectorAll(sel)) sweepQueue.push(el);
      if (root.nodeType === 1 && root.matches) for (const sel of SWEEP_SELS) if (root.matches(sel)) { sweepQueue.push(root); break; }
    } else {
      sweepCollectRoot = doc; // 全树兜底：从头分片取
      sweepCollectAt = 0;
    }
    if (!sweepRaf) sweepRaf = win.requestAnimationFrame(sweepPump);
  }

  function onMove(e) {
    // 同一次物理移动会派发 mousemove + pointermove 两条（兼容双监听）：坐标没变就不重复 schedule。
    // ⚠ 但**首次**（mouse 还是 -1 哨兵）必须放行：页面加载后鼠标没动过时，第一条真实事件
    // 若恰与哨兵同值会被吞掉（验收探针 [3] 实锤过形状：near 判定依赖 mouse 已更新）。
    const first = mouse.x < 0;
    if (!first && mouse.x === e.clientX && mouse.y === e.clientY && !drag) return;
    mouse = { x: e.clientX, y: e.clientY };
    if (drag) {
      const el = drag.rec.el;
      const ch = el.clientHeight, sh = el.scrollHeight;
      const h = thumbHOf(ch, sh);
      const maxTop = ch - h;
      const dy = e.clientY - drag.startY;
      el.scrollTop = drag.startTop + (maxTop > 0 ? dy * (sh - ch) / maxTop : 0);
    }
    schedule();
  }
  function onUp() {
    if (!drag) return;
    drag.rec.bar.classList.remove('sb-drag');
    drag = null;
    schedule();
  }

  function start() {
    doc.addEventListener('mousemove', onMove, { passive: true, capture: true });
    doc.addEventListener('pointermove', onMove, { passive: true, capture: true });
    doc.addEventListener('pointerup', onUp, { capture: true });
    doc.addEventListener('pointercancel', onUp, { capture: true });
    // DOM 增删 → 定向扫新增子树（见 schedule 上方注释）；attributes 只同步不扫描
    new win.MutationObserver((muts) => {
      let added = false;
      for (const m of muts) {
        if (m.type !== 'childList') continue;
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue; // 文本节点（流式吐字的主形状）不扫
          if (n.classList && (n.classList.contains('sb-bar') || n.classList.contains('sb-thumb'))) continue;
          sweep(n); added = true;
        }
      }
      if (added) sweepTimer = now(); // 定向扫过了，兜底轮询这一拍可跳过
      schedule();
    }).observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    win.addEventListener('resize', () => { sweep(doc); schedule(); });
    // 兜底轮询：内容后来才长高的容器（textContent 撑高不产生 childList 记录）
    sweepTimer = now();
    win.setInterval(() => {
      if (now() - sweepTimer < 450) return;
      sweepTimer = now();
      sweep(doc);
      schedule();
    }, 500);
    sweep(doc);
    schedule();
  }

  return { start, schedule, adopt, recs, SB_MIN_THUMB, SB_MAX_THUMB, thumbHOf };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { createSb, SB_MIN_THUMB, SB_MAX_THUMB, thumbHOf };
if (typeof document !== 'undefined' && typeof window !== 'undefined' && document.body) {
  createSb(document, window).start();
}
