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
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => { for (const c of n.children) { if (match(c, sel)) out.push(c); walk(c); } };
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
function makeDom() {
  const messages = el('div'); messages.setAttribute('id', 'messages');
  const scrollBottom = el('button'); scrollBottom.setAttribute('id', 'scroll-bottom');
  const byId = { messages, 'scroll-bottom': scrollBottom };
  const doc = {
    createElement: (t) => el(t),
    querySelector(sel) { return byId[sel.slice(1)] || messages.querySelectorAll(sel)[0] || null; },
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

console.log('\nSCROLL-MAP-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
