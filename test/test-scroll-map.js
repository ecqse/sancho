// test-scroll-map.js — 滚动控制（拆 app.js 第十二刀搬入 scroll-map.js）的单测
// （纯 node：node test/test-scroll-map.js）
//
// 测的是**模块本体**（require 直调，不经 app.js）。这一族此前只有 e2e/perf 覆盖，而它背着
// 实锤事故（「每帧重启缓动 = 界面钉死」），这里钉的全是「错法不报错、但用户拿到的东西不对」的语义：
//   · maybeScroll(false) 走跟随（指数趋近 + 整像素 + 24px 吸附），**绝不启动缓动动画** ——
//     旧 tick 把 pinned 当 force 每帧重启动画，easeInOutCubic 第 16ms 只走万分之几 = 钉死；
//   · maybeScroll(true) 才走缓动 + 重夺跟随权（st.follow=true）；
//   · 动画进行中 followBottom 交出控制权（两路写 scrollTop 互相拉扯 = 发颤）；
//   · isPinned 的 80px 判据同时服务跟随权与「回到底部」按钮显隐。
// （原 [5][6] 组钉小地图「先量后改/留用/阅读位高亮」；小地图 2026-12 应用户要求整族删除，
//   两组随之移除 —— 那两条教训本身仍写在 CODEMAP 陷阱区，不随功能删除而作废。）
const path = require('path');
const SM = require(path.join(__dirname, '..', 'src', 'renderer', 'scroll-map.js'));

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line); // 红行同时写 stderr（陷阱 19）
  }
}

/* ---------------- 可控 DOM 桩 ----------------
   教训（第十/十一刀）：innerHTML='' 必须真清空 children；桩要造出模块真用的 API
   （insertBefore / firstChild / nextSibling / getBoundingClientRect / dataset / style）。 */
function el(tag) {
  const node = {
    tagName: tag, children: [], parentNode: null, hidden: false, textContent: '',
    className: '', dataset: {}, style: {}, _attrs: {}, _handlers: {}, _html: '',
    offsetHeight: 40, clientHeight: 300, scrollTop: 0, scrollHeight: 1000,
    _rectTop: 0,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, force) {
        const want = force === undefined ? !this._set.has(c) : force;
        want ? this._set.add(c) : this._set.delete(c);
      },
    },
    setAttribute(k, v) { this._attrs[k] = v; if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v; },
    getAttribute(k) { return this._attrs[k]; },
    get firstChild() { return node.children[0] || null; },
    get lastChild() { return node.children[node.children.length - 1] || null; },
    get nextSibling() {
      if (!node.parentNode) return null;
      const i = node.parentNode.children.indexOf(node);
      return node.parentNode.children[i + 1] || null;
    },
    appendChild(ch) { ch.parentNode = node; node.children.push(ch); return ch; },
    insertBefore(ch, ref) {
      ch.parentNode = node;
      const i = ref ? node.children.indexOf(ref) : -1;
      if (i >= 0) node.children.splice(i, 0, ch); else node.children.push(ch);
      return ch;
    },
    removeChild(ch) { const i = node.children.indexOf(ch); if (i >= 0) node.children.splice(i, 1); ch.parentNode = null; return ch; },
    remove() { if (node.parentNode) node.parentNode.removeChild(node); },
    addEventListener(type, fn) { (node._handlers[type] = node._handlers[type] || []).push(fn); },
    fire(type, ev) { (node._handlers[type] || []).forEach((fn) => fn.call(node, ev || {})); },
    getBoundingClientRect() { return { top: node._rectTop }; },
    // scrollHeight 可写成定值（老测试用）；没写时 = 自然高 _baseH + 垫片高（[9]+ 组用：
    // 垫片必须真的撑高 max，否则「预留余量」测的是假绿）。
    get scrollHeight() {
      if (node._sh !== undefined) return node._sh;
      const sp = node.children.find((c) => c._attrs.id === 'anchor-spacer');
      return (node._baseH || 0) + (sp ? parseFloat(sp.style.height) || 0 : 0);
    },
    set scrollHeight(v) { node._sh = v; },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => { for (const c of n.children) { if (matchSel(c, sel)) out.push(c); walk(c); } };
      walk(node);
      return out;
    },
    set innerHTML(v) { node._html = v; node.children.length = 0; },
    get innerHTML() { return node._html; },
  };
  return node;
}
function match(n, sel) {
  if (sel.startsWith('.')) return n.className.split(/\s+/).includes(sel.slice(1)) || n.classList.contains(sel.slice(1));
  if (sel.startsWith('[data-mid')) return n.dataset.mid !== undefined;
  if (sel.startsWith('#')) return n._attrs.id === sel.slice(1);
  return n.tagName === sel;
}
// 复合选择器（[8] 锚定维持的 `#messages [data-mid="…"]`）：祖先链 + 末段，够桩用即可。
// 带值的属性段按**精确值**匹配（'ghost' 找不到就是找不到，不许「有 data-mid 就算命中」假绿）。
function matchSel(n, sel) {
  const parts = sel.trim().split(/\s+/);
  if (!match(n, parts[parts.length - 1])) return false;
  const am = parts[parts.length - 1].match(/^\[data-mid="(.+)"\]$/);
  if (am && n.dataset.mid !== am[1]) return false;
  let cur = n.parentNode;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !match(cur, parts[i])) cur = cur.parentNode;
    if (!cur) return false;
    cur = cur.parentNode;
  }
  return true;
}
function makeDom() {
  const messages = el('div'); messages.setAttribute('id', 'messages');
  const scrollBottom = el('button'); scrollBottom.setAttribute('id', 'scroll-bottom');
  const byId = { messages, 'scroll-bottom': scrollBottom };
  const doc = {
    createElement: (t) => el(t),
    querySelector(sel) {
      if (sel.indexOf(' ') < 0 && byId[sel.slice(1)]) return byId[sel.slice(1)];
      return messages.querySelectorAll(sel)[0] || null;
    },
  };
  return { doc, messages, scrollBottom, byId };
}
// 可控 rAF：排队不自动跑，flushRaf() 手动推进（缓动动画的每一步都要能单独验）
function makeRaf() {
  const q = [];
  let id = 0;
  let now = 0;
  return {
    raf: (fn) => { q.push({ id: ++id, fn }); return id; },
    caf: (i) => { const k = q.findIndex((x) => x.id === i); if (k >= 0) q.splice(k, 1); },
    flush(t) { now = t === undefined ? now + 16 : t; const batch = q.splice(0); batch.forEach((x) => x.fn(now)); },
    pending: () => q.length,
    perf: { now: () => now },
    setNow: (t) => { now = t; },
  };
}
function wire(dom, clock, st) {
  SM.configure({
    document: dom.doc, raf: clock.raf, caf: clock.caf, perf: clock.perf,
    $: (sel) => dom.doc.querySelector(sel),
    streaming: () => st.stream,
  });
}

/* ---------------- [1] isPinned：80px 判据 ---------------- */
console.log('\n[1] isPinned');
{
  const dom = makeDom(); const clock = makeRaf(); const st = { sess: null, stream: null };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 1000; m.clientHeight = 400; // max = 600
  m.scrollTop = 600;
  check('贴底 → pinned', SM.isPinned() === true);
  m.scrollTop = 521; // gap 79 < 80
  check('距底 79px → 仍 pinned（80 是开区间）', SM.isPinned() === true);
  m.scrollTop = 520; // gap 80
  check('距底恰好 80px → 不 pinned（判据是 <80）', SM.isPinned() === false);
}

/* ---------------- [2] followBottom：指数趋近 + 整像素 + 吸附 ---------------- */
console.log('\n[2] followBottom');
{
  const dom = makeDom(); const clock = makeRaf(); const st = { sess: null, stream: null };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 1000; m.clientHeight = 400; m.scrollTop = 0; // max 600, gap 600
  SM.followBottom();
  check('每帧滑行剩余距离的 30%（600→180）', m.scrollTop === 180, m.scrollTop);
  SM.followBottom();
  check('第二帧继续趋近（420→126，整像素）', m.scrollTop === 306, m.scrollTop);
  check('结果是整数（亚像素滚动 = 文字每帧重采样发颤）', Number.isInteger(m.scrollTop));
  m.scrollTop = 580; // gap 20 ≤ 24
  SM.followBottom();
  check('距底 24px 内直接吸住（画面要有静止时刻）', m.scrollTop === 600);
  m.scrollTop = 600;
  SM.followBottom();
  check('已贴底不动（gap≤0 早退）', m.scrollTop === 600);
}

/* ---------------- [3] maybeScroll：跟随与离散跳转彻底分开（钉死事故不许复发） ---------------- */
console.log('\n[3] maybeScroll');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: true };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 1000; m.clientHeight = 400; m.scrollTop = 0;
  // 3a. 流式跟随：绝不启动缓动动画
  SM.maybeScroll(false);
  check('maybeScroll(false) 走跟随（指数趋近一步）', m.scrollTop === 180, m.scrollTop);
  check('**没有排任何 rAF**（每帧重启动画 = 界面钉死，两次实锤事故）', clock.pending() === 0 && SM.isAnimating() === false);
  // 3b. 交出跟随权后不动
  stream.follow = false;
  const before = m.scrollTop;
  SM.maybeScroll(false);
  check('follow=false → 不跟随（用户上滚后不许拽回去）', m.scrollTop === before);
  // 3c. 离散跳转：缓动 + 重夺跟随权。
  //     2026-12 新契约：force 尊重阅读意图（follow===false 不拽，见 [5]）——
  //     所以这里先回到「用户在底部」的状态（follow=true）再测 force 的旧行为。
  stream.follow = true;
  SM.maybeScroll(true);
  check('force → 重夺跟随权 st.follow=true', stream.follow === true);
  check('force → 启动缓动动画（排了 rAF）', clock.pending() === 1 && SM.isAnimating() === true);
  // 3d. 动画进行中 followBottom 交出控制权
  const during = m.scrollTop;
  SM.followBottom();
  check('动画进行中 followBottom 不动（两路写 scrollTop 互相拉扯 = 发颤）', m.scrollTop === during);
  // 3e. 动画推进到终点
  clock.setNow(0);
  SM.maybeScroll(true); // 重启动画，t0=0
  for (let i = 0; i < 30 && clock.pending(); i++) clock.flush(i * 40);
  check('缓动终点贴底（320ms 后）', m.scrollTop === 600, m.scrollTop);
  check('动画结束 isAnimating=false', SM.isAnimating() === false);
  // 3f. 回到底部按钮显隐跟着 isPinned
  check('贴底 → #scroll-bottom 隐藏', dom.scrollBottom.hidden === true);
  m.scrollTop = 0;
  SM.maybeScroll(false); // follow=true 但 gap 大，走一步后仍不 pinned
  check('不贴底 → #scroll-bottom 显示', dom.scrollBottom.hidden === false);
}

/* ---------------- [4] smoothScrollTo / cancel / 节点跳转 ---------------- */
console.log('\n[4] smoothScrollTo');
{
  const dom = makeDom(); const clock = makeRaf(); const st = { sess: null, stream: null };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 1000; m.clientHeight = 400; m.scrollTop = 0;
  SM.smoothScrollTo(600, 320);
  check('启动动画', SM.isAnimating() === true);
  SM.cancelScrollAnim();
  check('cancel 后动画态清掉（用户滚轮打断）', SM.isAnimating() === false && clock.pending() === 0);
  // 距离 <2px 直接落位不启动画
  m.scrollTop = 599;
  SM.smoothScrollTo(600, 320);
  check('距离 <2px 直接落位、不排 rAF（不值得为 1px 开动画）', m.scrollTop === 600 && clock.pending() === 0);
  // 目标钳制在 [0, max]
  m.scrollTop = 0;
  SM.smoothScrollTo(99999, 320);
  clock.setNow(0);
  for (let i = 0; i < 30 && clock.pending(); i++) clock.flush(i * 40);
  check('目标超过 max 钳到底（不许滚出内容）', m.scrollTop === 600);
  // smoothScrollToNode：节点位置 → 视口上部留 64px
  // ⚠ 桩必须用**动态 rect**（2026-12-07 两段式配套）：真实 DOM 里节点 rect 随 scrollTop 反向移动、
  // 「文档位置」不变；旧静态 _rectTop=500 在预跳后重锚时会把滚动增量重复计入（终点 600≠536，
  // 是桩失真不是产品 bug —— [7] 组的动态桩已钉住两段式语义）。文档位置 600 = 原 rect 500 + scrollTop 100。
  m.scrollTop = 100;
  m._rectTop = 0;
  const node = el('div');
  node.getBoundingClientRect = () => ({ top: 600 - m.scrollTop });
  SM.smoothScrollToNode(node, 320);
  clock.setNow(0);
  for (let i = 0; i < 30 && clock.pending(); i++) clock.flush(i * 40);
  check('节点跳转 = 节点顶 - 容器顶 + scrollTop - 64（500-0+100-64=536）', m.scrollTop === 536, m.scrollTop);
  SM.smoothScrollToNode(null);
  check('null 节点不抛不动', m.scrollTop === 536);
}

/* ---------------- [5] 小地图一族已删（2026-12「旁边这栏删了吧，感觉没什么用」） ----------------
   原 [5] renderMinimap（先量后改/留用/fast path/悬停浮层/<3 轮隐藏）与 [6] updateMinimapActive
   （阅读位高亮/rAF 节流）随功能整族移除；「先量后改」「监听认当前数据」两条教训留档 CODEMAP 陷阱区。 */

/* ---------------- [5] 阅读优先（2026-12 用户实锤「输出时界面自然跟着向下，但我阅读时还是要向上滑到开头」） ----------------
   病根：收尾 finalize 也走 maybeScroll(true)，无条件重夺跟随权 + 缓动拽底 ——
   用户上滚阅读时 follow 已交出，回答一完成人正读的那几行被抢走。
   新契约：force 尊重阅读意图（follow===false 不拽）；主动回底走 resumeFollow 显式恢复。 */
console.log('\n[5] 阅读优先：force 不抢阅读位');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: false }; // 用户已上滚阅读
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 1000; m.clientHeight = 400; m.scrollTop = 100; // 人在第 100px 处阅读
  // 5a. 收尾 force：不拽、不重夺、不开动画
  SM.maybeScroll(true);
  check('follow=false 时 force 不拽底（收尾不抢阅读位）', m.scrollTop === 100, m.scrollTop);
  check('…跟随权也不重夺（下一轮流式仍尊重阅读）', stream.follow === false);
  check('…没排任何缓动动画', clock.pending() === 0 && SM.isAnimating() === false);
  check('…「回到底部」按钮亮着（人不在底部，这是唯一的回底入口）', dom.scrollBottom.hidden === false);
  // 5b. 流式帧同样不动
  SM.maybeScroll(false);
  check('follow=false 时流式帧也不动', m.scrollTop === 100);
  // 5c. 主动回底：resumeFollow 显式恢复跟随权 + 缓动到底
  SM.resumeFollow();
  check('resumeFollow → 跟随权恢复', stream.follow === true);
  check('resumeFollow → 启动缓动（这是用户自己的手势，可以拽）', clock.pending() === 1);
  clock.setNow(0);
  for (let i = 0; i < 30 && clock.pending(); i++) clock.flush(i * 40);
  check('缓动终点贴底', m.scrollTop === 600, m.scrollTop);
  // 5d. 恢复后收尾 force 照常落底（follow 已回 true）
  m.scrollTop = 300;
  SM.maybeScroll(true);
  check('follow=true 时 force 照常走缓动（发送/收尾的旧行为不变）', clock.pending() === 1);
  SM.cancelScrollAnim();
  // 5e. 没有流时 force 照常（切会话/启动落底不受影响）
  st.stream = null;
  m.scrollTop = 0;
  SM.maybeScroll(true);
  check('无流时 force 照常缓动落底（切会话/启动不受伤）', clock.pending() === 1);
  SM.cancelScrollAnim();
  // 5f. resumeFollow 无流不抛
  SM.resumeFollow();
  check('无流时 resumeFollow 不抛（仍走 force 落底）', clock.pending() === 1);
  SM.cancelScrollAnim();
}

/* ---------------- [6] 程序性落点登记：程序滚动不许被误判成用户上滚 ---------------- */
console.log('\n[6] noteProgScroll 登记');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: true };
  const st = { sess: null, stream };
  const noted = [];
  wire(dom, clock, st);
  SM.configure({ onProgScroll: (top) => noted.push(top) });
  const m = dom.messages;
  m.scrollHeight = 1000; m.clientHeight = 400; m.scrollTop = 0;
  SM.followBottom();
  check('followBottom 每次写入都登记落点（180）', noted.length === 1 && noted[0] === 180, noted);
  SM.maybeScroll(true);
  clock.setNow(0);
  for (let i = 0; i < 30 && clock.pending(); i++) clock.flush(i * 40);
  check('缓动动画每帧都登记（最后一笔 = 终点 600）', noted[noted.length - 1] === 600, noted);
  const n0 = noted.length;
  m.scrollTop = 599;
  SM.smoothScrollTo(600, 320); // <2px 直接落位
  check('<2px 直接落位也登记（否则那 1px 会被当成用户滚动）', noted.length === n0 + 1 && noted[noted.length - 1] === 600, noted);
  // 没喂 onProgScroll 也不抛（configure 之前的启动帧）
  SM.configure({ onProgScroll: null });
  m.scrollTop = 0;
  SM.followBottom();
  check('没喂回调时静默跳过（启动那几帧没有判定，丢了无妨）', m.scrollTop === 180);
}

/* ---------------- [7] 节点跳转两段式（2026-12-07 长会话容器化配套） ----------------
   .msg-wrap content-visibility:auto 后，屏外子树用估值占位；跨多轮的**缓动**会在滚动途中
   因「估值→真值」替换而漂靶（cv-probe 实锤 1690px）。新契约：远跳先 instant 钉到目标 ±120px
   邻域（逼 cv 布局出真高度）→ 重锚 → 只做短缓动。这里钉：
   · 远跳（>160px）：第一跳 instant 落点钳在 [want-120, want]（往下）/ [want, want+120]（往上）；
   · 重锚用**第一跳之后**的 rect（桩里让 rect 随 scrollTop 变，模拟 cv 估值→真值的修正）；
   · 近跳（≤160px）：行为与旧版逐字一致（不预跳，直接缓动）；
   · null 节点不抛。 */
console.log('\n[7] smoothScrollToNode 两段式（cv 容器化防漂靶）');
{
  const dom = makeDom(); const clock = makeRaf(); const st = { sess: null, stream: null };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 100000; m.clientHeight = 400; m.scrollTop = 0; m._rectTop = 0;
  // 桩：节点「文档位置」= 50000，但 cv 估值阶段 rect 报的是 48000（差 2000 = 估值漂）；
  // 第一跳把 scrollTop 带进邻域后（>47000），rect 切换成真值 50000 —— 模拟 cv 布局修正。
  const node = el('div');
  let laidOut = false;
  node.getBoundingClientRect = () => ({ top: (laidOut ? 50000 : 48000) - m.scrollTop });
  const origScrollTop = { v: 0 };
  Object.defineProperty(m, 'scrollTop', {
    get() { return origScrollTop.v; },
    set(v) { origScrollTop.v = v; if (v > 47000) laidOut = true; },
  });
  SM.smoothScrollToNode(node, 320);
  // 迭代钉靶（桩里真值一步到位）：第一跳 47816（估值锚 47936-120）逼出真值 → 重锚 49936，
  // 还差 2120 → 第二跳 49816（49936-120）→ 重锚仍 49936（锚点不再动）⇒ 停，剩 120px 交给短缓动。
  // 钉「instant 已进目标 ±120 邻域」（49816），而非某个中间值。
  check('远跳迭代钉靶：instant 已进目标 ±120 邻域（49816）', m.scrollTop === 49816, m.scrollTop);
  check('…第一跳后 cv 已布局（桩：laidOut）', laidOut === true);
  check('…重锚后缓动已排队（want=49936，用真值而非估值 47936）', clock.pending() === 1);
  clock.setNow(0);
  for (let i = 0; i < 40 && clock.pending(); i++) clock.flush(i * 40);
  check('终点 = 真值锚点 50000-64=49936（旧写法会停在估值 47936，漂 2000px）', m.scrollTop === 49936, m.scrollTop);
  // 近跳：≤160px 不预跳（旧行为）
  const dom2 = makeDom(); const clock2 = makeRaf();
  wire(dom2, clock2, st);
  const m2 = dom2.messages;
  m2.scrollHeight = 1000; m2.clientHeight = 400; m2.scrollTop = 100; m2._rectTop = 0;
  const n2 = el('div'); n2._rectTop = 200; // want = 200+100-64 = 236，距 136 ≤160
  SM.smoothScrollToNode(n2, 320);
  check('近跳不预跳（scrollTop 仍在缓动起点，未 instant 落位）', m2.scrollTop === 100, m2.scrollTop);
  clock2.setNow(0);
  for (let i = 0; i < 30 && clock2.pending(); i++) clock2.flush(i * 40);
  check('近跳终点与旧版一致（236）', m2.scrollTop === 236, m2.scrollTop);
}

/* ---------------- [8] 锚定维持 maintainAnchor（2026-12 用户截图「还是不会到顶」） ----------------
   病根：anchorToRound 只在发送那一拍跑，那一刻回答是空的 —— scrollTop 钳制在当时的 max，
   提问只能升到半屏；内容长出来后没人补推。新契约：流式每帧把提问钉到 64px 线，
   只向下补（绝不把用户往上拽）、指数趋近、钳到 max；follow!==false / 无锚 / 无流都不动；
   与发送缓动**接力不互斥**（二修：互斥会让提问在钳制位干等 320ms）。 */
console.log('\n[8] maintainAnchor 锚定维持');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: false, anchorMid: 'u1' };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 1000; m.clientHeight = 400; m.scrollTop = 0; m._rectTop = 0;
  // 提问节点：文档位置 500（rect 随 scrollTop 反向移动，同 [4] 的动态桩纪律）
  const node = el('div'); node.dataset.mid = 'u1';
  node.getBoundingClientRect = () => ({ top: 500 - m.scrollTop });
  m.appendChild(node);
  // 8a. 路已够宽（max 600 ≥ want 436）：指数趋近 436*0.3=131
  SM.maintainAnchor();
  check('内容长出余量后把提问往 64px 线补推（0→131，趋近 30%）', m.scrollTop === 131, m.scrollTop);
  check('…不排任何 rAF（每帧直写，钉死事故不许换个函数复发）', clock.pending() === 0 && SM.isAnimating() === false);
  // 8b. 连续推进收敛到 want=436（500-64），24px 内吸附
  for (let i = 0; i < 40; i++) SM.maintainAnchor();
  check('逐帧收敛钉在提问-64（436）', m.scrollTop === 436, m.scrollTop);
  const n0 = m.scrollTop;
  SM.maintainAnchor();
  check('钉住后一像素不动（gap≤1 早退）', m.scrollTop === n0);
  // 8c. 路还不够宽：钳到 max，等下一帧内容再长
  m.scrollTop = 0; m.scrollHeight = 500; // max=100 < want 436
  SM.maintainAnchor();
  check('滚动余量不足时钳到 max（100），不滚出内容', m.scrollTop === 30, m.scrollTop); // min(436,100)=100, 100*0.3=30
  for (let i = 0; i < 40; i++) SM.maintainAnchor();
  check('…收敛停在 max（100），内容再长再继续补', m.scrollTop === 100, m.scrollTop);
  // 8d. 用户在更下方（gap<0）：绝不往上拽
  m.scrollHeight = 1000; m.scrollTop = 550; // want 436 < 550
  SM.maintainAnchor();
  check('用户在锚点下方时不动（只向下补，不往上拽）', m.scrollTop === 550);
  // 8e. 交权/显式跟随/动画中/无流/无锚：全部退位
  m.scrollTop = 0;
  stream.follow = true; // resumeFollow / wheel 向下贴底
  SM.maintainAnchor();
  check('follow=true（显式跟随）→ 锚定退位', m.scrollTop === 0);
  stream.follow = false; stream.anchorMid = ''; // yieldFollow：真手势交权同时清锚
  SM.maintainAnchor();
  check('anchorMid 已清（真手势交权）→ 不动', m.scrollTop === 0);
  stream.anchorMid = 'u1';
  SM.smoothScrollTo(300, 320); // 开一个缓动动画（target 300 < want 436，两路同向）
  SM.maintainAnchor();
  check('缓动进行中补推接力不互斥（0→131，同向不拉扯）', m.scrollTop === 131, m.scrollTop);
  SM.cancelScrollAnim();
  st.stream = null;
  m.scrollTop = 0;
  SM.maintainAnchor();
  check('无流（收尾后）不抛不动 —— 「收尾不拽」契约不变', m.scrollTop === 0);
  // 8f. 锚节点找不到（畸形数据/换会话）：不抛不动，不猜
  st.stream = stream; stream.anchorMid = 'ghost';
  SM.maintainAnchor();
  check('锚节点不在 DOM 时静默跳过（不猜位置）', m.scrollTop === 0);
  // 8g. 程序性落点登记（否则补推会被 scroll 对账当成外因）
  const noted = [];
  SM.configure({ onProgScroll: (top) => noted.push(top) });
  stream.anchorMid = 'u1'; m.scrollTop = 0;
  SM.maintainAnchor();
  check('每次补推都登记程序性落点（131）', noted.length === 1 && noted[0] === 131, noted);
}

/* ---------------- [9] 滚动余量垫片 reserveAnchorRoom（2026-12 二修「还是不会到顶」） ----------------
   病根：补推治不了「物理没路」—— 提问下方不足一屏时 max < want，钳制下永远到不了顶。
   契约：发送锚定即垫空白预留余量（总高 = want + clientHeight），缓动那一拍就有路；
   路已够宽不垫；无锚/无节点不垫。 */
console.log('\n[9] reserveAnchorRoom 预留余量');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: false, anchorMid: 'u1' };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m._baseH = 600; m.clientHeight = 400; m.scrollTop = 0; m._rectTop = 0;
  const node = el('div'); node.dataset.mid = 'u1';
  node.getBoundingClientRect = () => ({ top: 500 - m.scrollTop });
  m.appendChild(node);
  // want=436，自然总高 600 → 缺 236
  SM.reserveAnchorRoom();
  const sp = dom.doc.querySelector('#anchor-spacer');
  check('缺路时垫空白（600→836 = want436+client400）', !!sp && sp.style.height === '236px', sp && sp.style.height);
  check('垫片挂在 #messages 末尾（不插进消息中间）', m.lastChild === sp);
  check('垫完 max=436 ≥ want —— 缓动那一拍就有路', m.scrollHeight - m.clientHeight === 436, m.scrollHeight);
  // 垫完立刻补推：不再被钳在半屏
  SM.maintainAnchor();
  check('有余量后补推直达趋近（0→131，不再钳旧 max=200 半屏路）', m.scrollTop === 131, m.scrollTop);
  for (let i = 0; i < 40; i++) SM.maintainAnchor();
  check('…收敛钉在 64px 线（436）—— 发送即置顶的承诺', m.scrollTop === 436, m.scrollTop);
  // 路已够宽：不垫
  const dom2 = makeDom(); const clock2 = makeRaf();
  wire(dom2, clock2, st);
  const m2 = dom2.messages;
  m2._baseH = 2000; m2.clientHeight = 400; m2.scrollTop = 0; m2._rectTop = 0;
  const n2 = el('div'); n2.dataset.mid = 'u1';
  n2.getBoundingClientRect = () => ({ top: 500 - m2.scrollTop });
  m2.appendChild(n2);
  SM.reserveAnchorRoom();
  check('路已够宽（max1600 ≥ want436）不垫', dom2.doc.querySelector('#anchor-spacer') === null);
  // 无锚 / 无节点：不垫不抛
  stream.anchorMid = '';
  SM.reserveAnchorRoom();
  check('无锚不垫', dom2.doc.querySelector('#anchor-spacer') === null);
  stream.anchorMid = 'ghost';
  SM.reserveAnchorRoom();
  check('锚节点不在 DOM 不垫不抛', dom2.doc.querySelector('#anchor-spacer') === null);
}

/* ---------------- [10] maintainSpacer 每帧对账 ----------------
   锚活着：内容长了垫片同量缩（总高恒定不跳屏）、内容缩了补回（承诺不破）、只增不减；
   锚退位：逐帧指数缩零（≤24 吸附）缩完移除；无垫片 O(1) 早退。 */
console.log('\n[10] maintainSpacer 每帧对账');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: false, anchorMid: 'u1' };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m._baseH = 600; m.clientHeight = 400; m.scrollTop = 0; m._rectTop = 0;
  const node = el('div'); node.dataset.mid = 'u1';
  node.getBoundingClientRect = () => ({ top: 500 - m.scrollTop });
  m.appendChild(node);
  SM.reserveAnchorRoom(); // sp=236, total=836
  const sp = dom.doc.querySelector('#anchor-spacer');
  // 内容长 100：垫片同量缩，总高恒定
  m._baseH = 700;
  SM.maintainSpacer();
  check('内容长 100 垫片缩 100（236→136，总高恒定不跳屏）', sp.style.height === '136px', sp.style.height);
  check('…总高仍 836（max 不缩 ⇒ 不钳制拽人）', m.scrollHeight === 836, m.scrollHeight);
  // 内容缩 50（思考折叠等）：补回，承诺不破
  m._baseH = 650;
  SM.maintainSpacer();
  check('内容缩 50 垫片补回（136→186）', sp.style.height === '186px', sp.style.height);
  // 锚退位（真手势交权清锚）：逐帧缩零
  stream.anchorMid = '';
  SM.maintainSpacer();
  check('锚退位后垫片指数缩（186→130，×0.7 四舍五入）', sp.style.height === '130px', sp.style.height);
  for (let i = 0; i < 20; i++) SM.maintainSpacer();
  check('缩零即移除（空白不该留在收尾后的会话里）', dom.doc.querySelector('#anchor-spacer') === null);
  check('移除后总高回到自然高（650）', m.scrollHeight === 650, m.scrollHeight);
  SM.maintainSpacer();
  check('无垫片时 O(1) 早退不抛', true);
  // follow=true（显式回底）也算退位：垫片缩
  stream.anchorMid = 'u1'; stream.follow = true;
  SM.reserveAnchorRoom(); // follow=true 时 reserve 仍垫？reserve 只看 anchorMid —— 垫了就该缩
  const sp2 = dom.doc.querySelector('#anchor-spacer');
  const h0 = parseFloat(sp2.style.height);
  SM.maintainSpacer();
  check('follow=true 时垫片退位缩零（回底=授权离开锚点）', parseFloat(sp2.style.height) < h0 || sp2.parentNode === null);
}

/* ---------------- [11] reclaimSpacer 收尾回收 ----------------
   finalize 回收垫片；移除缩 max 时钳回 min(top,max) 并登记（防拽）；不碰阅读位。 */
console.log('\n[11] reclaimSpacer 收尾回收');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: false, anchorMid: 'u1' };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m._baseH = 600; m.clientHeight = 400; m.scrollTop = 436; m._rectTop = 0;
  const node = el('div'); node.dataset.mid = 'u1';
  node.getBoundingClientRect = () => ({ top: 500 - m.scrollTop });
  m.appendChild(node);
  SM.reserveAnchorRoom(); // sp=236, total=836, max=436
  const noted = [];
  SM.configure({ onProgScroll: (top) => noted.push(top) });
  // 用户正钉在锚点（top=436=max）：回收后 max=200，钳回 200 并登记
  SM.reclaimSpacer();
  check('收尾垫片移除', dom.doc.querySelector('#anchor-spacer') === null);
  check('移除缩 max 时钳回 min(top,max)（436→200，不滚出内容）', m.scrollTop === 200, m.scrollTop);
  check('钳制落点登记（不被 scroll 对账当外因）', noted.length === 1 && noted[0] === 200, noted);
  // 用户在自然 max 内阅读：回收不碰 scrollTop
  const dom2 = makeDom(); const clock2 = makeRaf();
  wire(dom2, clock2, st);
  const m2 = dom2.messages;
  m2._baseH = 2000; m2.clientHeight = 400; m2.scrollTop = 1000; m2._rectTop = 0;
  const n2 = el('div'); n2.dataset.mid = 'u1';
  n2.getBoundingClientRect = () => ({ top: 500 - m2.scrollTop });
  m2.appendChild(n2);
  // 手工塞垫片模拟「流式期间垫过、收尾时用户已滚回自然区」
  const sp2 = dom2.doc.createElement('div'); sp2.setAttribute('id', 'anchor-spacer'); sp2.style.height = '300px';
  m2.appendChild(sp2);
  SM.reclaimSpacer();
  check('阅读位在自然 max 内时回收不拽（1000 不动）', m2.scrollTop === 1000, m2.scrollTop);
  SM.reclaimSpacer();
  check('无垫片回收不抛', true);
}

/* ---------------- [10] 切会话阅读位快照：captureAnchor / restoreAnchor ----------------
   钉的语义（白屏二修）：存节点锚不存裸 scrollTop；恢复迭代钉靶免疫 cv 假总高；
   锚丢了宁回真底不猜；贴底快照收尾吸真底。 */
console.log('\n[10] captureAnchor / restoreAnchor');
{
  const dom = makeDom(); const clock = makeRaf();
  wire(dom, clock, { sess: null, stream: null });
  const m = dom.messages;
  m._baseH = 3000; m.clientHeight = 400; m._rectTop = 0;
  // 三条 wrap，绝对位置 0/900/1800，各高 900；rect 随 scrollTop 动（桩要模拟真几何）
  const wraps = [0, 900, 1800].map((abs, i) => {
    const w = el('div'); w.className = 'msg-wrap'; w.dataset.mid = 'm' + i;
    w.getBoundingClientRect = () => ({ top: abs - m.scrollTop, bottom: abs + 900 - m.scrollTop });
    m.appendChild(w);
    return w;
  });
  const noted = [];
  SM.configure({ onProgScroll: (top) => noted.push(top) });

  // 空容器 → null（没锚可存，调用方走落底）
  const domE = makeDom(); wire(domE, makeRaf(), { sess: null, stream: null });
  check('空容器 capture → null', SM.captureAnchor() === null);
  wire(dom, clock, { sess: null, stream: null });
  SM.configure({ onProgScroll: (top) => noted.push(top) });

  // 视口顶线在第二条中段（top=1000 → m1 顶在 -100）：锚=m1、off=-100、非贴底
  m.scrollTop = 1000;
  const snap = SM.captureAnchor();
  check('锚=顶线之下第一条（m1）', snap && snap.mid === 'm1', snap);
  check('off 记锚内偏移（-100）', snap && snap.off === -100, snap);
  check('非贴底 pinned=false', snap && snap.pinned === false, snap);

  // 恢复：scrollTop 被切会话弄丢（=0），按锚应回到 1000
  m.scrollTop = 0;
  check('restore 返回 true（找到锚）', SM.restoreAnchor(snap) === true);
  check('按节点锚恢复阅读位（0→1000）', m.scrollTop === 1000, m.scrollTop);
  check('程序落点已登记', noted.includes(1000), noted);
  clock.flush(); clock.flush(); clock.flush(); // 跨帧复核：稳态不再改 scrollTop
  check('跨帧复核稳态不拽（仍 1000）', m.scrollTop === 1000, m.scrollTop);

  // cv 漂靶：恢复途中锚的真位置变了（估值→真值），迭代必须追到新锚而不是停在第一趟落点
  const snap2 = { mid: 'm2', off: 50, pinned: false };
  let m2abs = 1800;
  wraps[2].getBoundingClientRect = () => ({ top: m2abs - m.scrollTop });
  m.scrollTop = 0;
  const origFlush = null;
  // 第一趟钉到 1750 后，布局逼出真高：m2 实际在 2600（估值差 800）
  const rect0 = wraps[2].getBoundingClientRect;
  wraps[2].getBoundingClientRect = () => { if (m.scrollTop > 100) m2abs = 2600; return rect0(); };
  SM.restoreAnchor(snap2);
  check('迭代钉靶追到真锚（2600-50=2550，不停在假值 1750）', m.scrollTop === 2550, m.scrollTop);

  // 锚丢了（消息被删）：回真底，返回 false，不按假 scrollHeight 猜
  m.scrollTop = 0;
  check('锚缺失 restore → false', SM.restoreAnchor({ mid: 'ghost', off: 0, pinned: false }) === false);
  check('锚缺失回真底（scrollHeight-clientHeight 由浏览器钳制，写入=scrollHeight）', m.scrollTop > 0, m.scrollTop);

  // 贴底快照：恢复后收尾吸到真底（差几像素也不留缝）
  m.scrollTop = 2600; // max=2600，贴底
  const snapB = SM.captureAnchor();
  check('贴底 capture pinned=true', snapB && snapB.pinned === true, snapB);
  m.scrollTop = 0;
  SM.restoreAnchor(snapB);
  clock.flush(); clock.flush(); clock.flush();
  check('贴底快照收尾吸真底（max=2600）', m.scrollTop === m.scrollHeight - m.clientHeight, m.scrollTop);

  // null 快照 / 空容器 restore 不抛
  check('null 快照 restore → false 不抛', SM.restoreAnchor(null) === false);
}

console.log('\nSCROLL-MAP-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
