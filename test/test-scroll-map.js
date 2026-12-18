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
    /* scrollTop 钳制（2026-12 抽搐修配套，真 DOM 语义）：写入钳到 [0, scrollHeight-clientHeight]。
       旧桩不钳，「贴底收尾 box.scrollTop = box.scrollHeight」在桩里存成 3000（真浏览器钳 2600），
       跨帧复核链的收敛判定（|a - scrollTop|）随之失真 —— 桩失真不是产品 bug（[4] 组同款教训）。 */
    get scrollTop() { return node._st || 0; },
    set scrollTop(v) {
      const max = Math.max(0, node.scrollHeight - node.clientHeight);
      node._st = Math.max(0, Math.min(max, v));
    },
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

/* ---------------- [4b] 移动靶缓动（reanchor）：每帧重取 + 收尾吸真底 + 流恰好收尾补差 ----------------
   2026-12 e2e followOptInWorks 两次实锤（gap=249 / gap=192 follow=ended）：
   ① 流式期间内容还在长，固定靶缓动终点停在旧底部 → reanchor 每帧重取；
   ② 缓动走完那一刻内容又长一截 → p=1 收尾直接吸到此刻真底；
   ③ 流恰好在缓动里收尾：finalize「一像素不动」+ followBottom 只认活流 → gap 永远没人补，
     所以收尾吸附后无流且未贴底要再排一帧 followBottom 补差（几帧指数收敛）。 */
console.log('\n[4b] 移动靶缓动 reanchor');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: true };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  // 4b-1. 每帧重取：缓动途中 scrollHeight 长高，终点跟着挪
  m.scrollHeight = 1000; m.clientHeight = 400; m.scrollTop = 0; // max 600
  clock.setNow(0); // ⚠ 先归零再发起：t0 在发起时取 perf.now()，上一组遗留的时钟会让 p 直接 ≥1
  SM.smoothScrollTo(600, 320, () => m.scrollHeight);
  clock.flush(160); // p=0.5，走到一半
  m.scrollHeight = 1400; // 内容长了 400（max 1000）
  for (let i = 0; i < 30 && clock.pending(); i++) clock.flush(200 + i * 40);
  check('reanchor：内容长高后终点跟到新底（1000 而非旧底 600）', m.scrollTop === 1000, m.scrollTop);
  check('动画结束 isAnimating=false', SM.isAnimating() === false);
  // 4b-2. 收尾吸真底：最后一帧 p=1 之前内容又长（reanchor 在帧首取的是旧值，帧内再长）
  m.scrollHeight = 1000; m.scrollTop = 0;
  clock.setNow(0);
  SM.smoothScrollTo(600, 320, () => m.scrollHeight);
  // 推进到 p>=1 的那帧：帧首 reanchor 取 1000，但**写入后**内容再长 —— 用最后一帧前的 flush 模拟：
  clock.flush(300); // p≈0.94，尚未收尾
  m.scrollHeight = 1600; // 收尾前内容又长 600（max 1200）
  clock.flush(340); // p=1：帧首 reanchor 已取 1600 → 直接落 1200
  check('收尾吸到此刻真底（1200，不是缓动发起时的 600）', m.scrollTop === 1200, m.scrollTop);
  // 4b-3. 流恰好在缓动里收尾：无流且未贴底 → 再排一帧 followBottom 补差
  m.scrollHeight = 1000; m.scrollTop = 0;
  clock.setNow(0);
  SM.smoothScrollTo(600, 320, () => m.scrollHeight);
  clock.flush(300);
  st.stream = null; // 流收尾（finalize 契约：一像素不动，不会有人补 gap）
  m.scrollHeight = 1400; // 收尾同拍内容最后长一截（max 1000，落点 600 → gap 400）
  clock.flush(340); // p=1：吸真底 1000？—— 不：reanchor 帧首取 1400 → to=1000，落 1000 贴底
  check('流收尾 + 收尾吸附后已贴底 → 不多排帧', clock.pending() === 0, clock.pending());
  // 真「没人补」的形状（e2e follow=ended gap=192 的时序）：缓动收尾时流还活着、reanchor 取的是
  // 旧底（600），落点 600 距真底（max 1000）还差 400 → 未贴底 → 排探针；探针执行前流 finalize。
  // 桩：reanchor 恒返回旧底 600，m.scrollHeight=1400（真 max 1000）。
  m.scrollHeight = 1400; m.scrollTop = 0;
  clock.setNow(0);
  st.stream = stream; // 收尾时流还活着
  SM.smoothScrollTo(600, 320, () => 600); // reanchor 恒返回旧底 600 → 落 600，gap 400 未贴底
  clock.flush(160);
  clock.flush(300);
  clock.flush(340); // p=1：落 600（gap 400）→ 未贴底 → 排探针
  check('收尾未贴底 → 排了探针（不管流态，下一帧验）', clock.pending() === 1, clock.pending());
  st.stream = null; // 探针执行前流收尾
  clock.flush(360); // 探针：流没了 → followBottom 一步 600+400*0.3=720
  check('探针发现流已收尾 → 接管补差（720）', m.scrollTop === 720, m.scrollTop);
  check('未贴底 → 链式续排（不是一帧就撒手）', clock.pending() === 1, clock.pending());
  for (let i = 0; i < 30 && clock.pending(); i++) clock.flush(400 + i * 16);
  check('补差链收敛到真底（1000）', m.scrollTop === 1000, m.scrollTop);
  check('收敛后不再排帧', clock.pending() === 0, clock.pending());
  SM.cancelScrollAnim();
  // 对照：探针执行时流还活着 → 撤掉不抢（advanceStream 管 followBottom）
  st.stream = stream;
  m.scrollHeight = 1400; m.scrollTop = 0;
  clock.setNow(0);
  SM.smoothScrollTo(600, 320, () => 600);
  clock.flush(160); clock.flush(300); clock.flush(340); // 落 600 未贴底 → 排探针
  clock.flush(360); // 探针：流还在 → 撤，不动 scrollTop
  check('流还活着 → 探针撤掉不抢（scrollTop 不动、不再排帧）', m.scrollTop === 600 && clock.pending() === 0, [m.scrollTop, clock.pending()]);
  SM.cancelScrollAnim();
  // 4b-4. 流还活着：收尾吸附后不多排（advanceStream 每帧驱动 followBottom，多排 = 两路拉扯）
  st.stream = stream;
  m.scrollHeight = 1000; m.scrollTop = 0;
  clock.setNow(0);
  SM.smoothScrollTo(600, 320, () => m.scrollHeight);
  for (let i = 0; i < 30 && clock.pending(); i++) clock.flush(i * 40);
  check('流活着 → 收尾不多排帧（followBottom 归 advanceStream 管）', clock.pending() === 0, clock.pending());
  SM.cancelScrollAnim();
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

/* ---------------- [8] 发送落点 ensureQuestionVisible（2026-12 五修「立马到顶部太突兀」） ----------------
   新契约：发送那一拍**只做最小滚动** —— 提问已完整可见就一像素不动；底边被输入条遮住才补
   gap（只向下补、绝不往上拽、钳到 max）。旧「置顶 64px 线 + 垫片」整族退役（[10] 钉 no-op 壳）。
   几何桩：盒 rect.top=0、clientHeight=400 ⇒ visibleBottom=304（下缘留 96 给悬浮输入条）；
   提问文档位置 500、高 60（rect 随 scrollTop 反向移动，同 [4] 的动态桩纪律）。 */
console.log('\n[8] ensureQuestionVisible 最小滚动');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: true, questionMid: 'u1' };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 1000; m.clientHeight = 400; m.scrollTop = 300; m._rectTop = 0;
  const node = el('div'); node.dataset.mid = 'u1';
  node.getBoundingClientRect = () => ({ top: 500 - m.scrollTop, bottom: 560 - m.scrollTop });
  m.appendChild(node);
  // 8a. 已完整可见（scrollTop=300 ⇒ bottom=260 < 304）：一像素不动、不排 rAF
  SM.ensureQuestionVisible('u1');
  check('提问已完整可见时一像素不动（不置顶、不跳）', m.scrollTop === 300, m.scrollTop);
  check('…不排任何 rAF（最小滚动直写，不走缓动）', clock.pending() === 0 && SM.isAnimating() === false);
  // 8b. 底边被遮（scrollTop=200 ⇒ bottom=360，gap=56）：只补 gap
  const noted = [];
  SM.configure({ onProgScroll: (top) => noted.push(top) });
  m.scrollTop = 200;
  SM.ensureQuestionVisible('u1');
  check('底边被输入条遮住时补最小滚动（200→256，只补 gap）', m.scrollTop === 256, m.scrollTop);
  check('…程序性落点登记（不被 scroll 对账当外因）', noted.length === 1 && noted[0] === 256, noted);
  // 8c. 钳到 max：路不够宽不越界（max=250-400<0 ⇒ 0）
  m.scrollHeight = 250; m.scrollTop = 0;
  SM.ensureQuestionVisible('u1');
  check('内容不足一屏时钳到 max 不越界（0）', m.scrollTop === 0, m.scrollTop);
  // 8d. 无节点 / 无流：不抛不动
  m.scrollHeight = 1000; m.scrollTop = 77;
  SM.ensureQuestionVisible('ghost');
  check('节点不在 DOM 时不动不抛', m.scrollTop === 77, m.scrollTop);
}

/* ---------------- [9] 提问吸顶条 maintainStickyQuestion（五修「长答案别丢提问」） ----------------
   提问顶边越过标题带下沿（56px）且流在跑 → 挂一行吸顶条（textContent=提问文本、点击跳回）；
   回到视口内（>64 滞后）/ 无流 / 无节点 → 摘。条挂 #main 下 absolute 悬浮，不占 #messages 流内高度。 */
console.log('\n[9] maintainStickyQuestion 吸顶条');
{
  const dom = makeDom(); const clock = makeRaf();
  // #main 容器：getStickyEl 查 #main 挂条；doc.querySelector 补认 #main / #sticky-question
  const main = el('div'); main.setAttribute('id', 'main');
  const origQS = dom.doc.querySelector.bind(dom.doc);
  dom.doc.querySelector = (sel) => {
    if (sel === '#main') return main;
    if (sel === '#sticky-question') return main.children.find((c) => c.getAttribute('id') === 'sticky-question') || null;
    return origQS(sel);
  };
  const stream = { follow: true, questionMid: 'u1', questionText: '这是本轮提问的文本' };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 2000; m.clientHeight = 400; m.scrollTop = 0; m._rectTop = 0;
  const node = el('div'); node.dataset.mid = 'u1';
  node.getBoundingClientRect = () => ({ top: 500 - m.scrollTop, bottom: 560 - m.scrollTop });
  m.appendChild(node);
  // 9a. 提问在视口中部（top=500 > 64）：不挂条
  SM.maintainStickyQuestion();
  check('提问在视口中部时不挂吸顶条', dom.doc.querySelector('#sticky-question') === null);
  // 9b. 滚到顶边越过 56（scrollTop=460 ⇒ top=40）：挂条 + 文案 + 挂 #main 不占流高
  m.scrollTop = 460;
  SM.maintainStickyQuestion();
  const bar = dom.doc.querySelector('#sticky-question');
  check('提问即将滚出上缘时挂吸顶条', bar !== null);
  check('…文案 = 提问文本（textContent 无注入面）', !!bar && bar.textContent === '这是本轮提问的文本', bar && bar.textContent);
  check('…挂 #main 下（absolute 悬浮，不进 #messages 流）', !!bar && bar.parentNode === main && m.children.indexOf(bar) < 0);
  check('…不占 #messages 流内高度（scrollHeight 不变）', m.scrollHeight === 2000, m.scrollHeight);
  check('…挂 onclick（点击跳回原问题）', !!bar && typeof bar.onclick === 'function');
  // 9c. 回到视口内（scrollTop=400 ⇒ top=100 > 64）：摘条
  m.scrollTop = 400;
  SM.maintainStickyQuestion();
  check('提问回到视口内时摘吸顶条', dom.doc.querySelector('#sticky-question') === null);
  // 9d. 流收尾（无流）：摘条不抛
  m.scrollTop = 460; SM.maintainStickyQuestion(); // 先挂上
  st.stream = null;
  SM.maintainStickyQuestion();
  check('流收尾后吸顶条摘除', dom.doc.querySelector('#sticky-question') === null);
  SM.removeSticky();
  check('removeSticky 幂等不抛', true);
}

/* ---------------- [9b] 吸顶条点击 = 主动阅读手势（2026-12 e2e stickyClickReturns 实锤后钉） ----------------
   点条跳回提问必须**先交出跟随权**（follow=false + 清 questionMid），否则同帧 followBottom
   把视口拽回底部，提问瞬间再被推出上缘（e2e 3s 内等不到「回到视口内」）。
   交权后点「回到底部」（resumeFollow）要能经 questionAnchorMid 把吸顶条身份接回 —— 闭环。 */
console.log('\n[9b] 吸顶条点击交权 + resumeFollow 接回');
{
  const dom = makeDom(); const clock = makeRaf();
  const main = el('div'); main.setAttribute('id', 'main');
  const origQS = dom.doc.querySelector.bind(dom.doc);
  dom.doc.querySelector = (sel) => {
    if (sel === '#main') return main;
    if (sel === '#sticky-question') return main.children.find((c) => c.getAttribute('id') === 'sticky-question') || null;
    return origQS(sel);
  };
  const stream = { follow: true, questionMid: 'u1', questionAnchorMid: 'u1', questionText: '这是本轮提问的文本' };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 2000; m.clientHeight = 400; m.scrollTop = 460; m._rectTop = 0;
  const node = el('div'); node.dataset.mid = 'u1';
  node.getBoundingClientRect = () => ({ top: 500 - m.scrollTop, bottom: 560 - m.scrollTop });
  m.appendChild(node);
  SM.maintainStickyQuestion();
  const bar = dom.doc.querySelector('#sticky-question');
  check('先挂上条（前提）', bar !== null);
  bar.onclick(); // 用户点条
  check('点条交出跟随权（follow=false，followBottom 不再拽）', stream.follow === false);
  check('…清 questionMid（条退位，交权期间不再挂）', stream.questionMid === '');
  SM.maintainStickyQuestion();
  check('交权后 maintain 不挂条', dom.doc.querySelector('#sticky-question') === null);
  // 用户点「回到底部」：接回身份 + 恢复跟随权
  SM.resumeFollow();
  check('resumeFollow 接回 questionMid（经 questionAnchorMid）', stream.questionMid === 'u1');
  check('…跟随权恢复', stream.follow === true);
  SM.cancelScrollAnim();
  m.scrollTop = 460;
  SM.maintainStickyQuestion();
  check('接回后提问再被推出上缘 → 条能再挂（不是永久失踪）', dom.doc.querySelector('#sticky-question') !== null);
  SM.removeSticky();
  // 没有 questionAnchorMid 的旧流（字段缺省）：resumeFollow 不抛、不瞎接
  const stream2 = { follow: false, questionText: 'x' };
  st.stream = stream2;
  SM.resumeFollow();
  check('无 questionAnchorMid 时不瞎接（questionMid 保持空）', !stream2.questionMid && stream2.follow === true);
  SM.cancelScrollAnim();
}

/* ---------------- [10] 旧置顶/垫片四件退役为 no-op 兼容壳（五修） ----------------
   reserveAnchorRoom/maintainSpacer/maintainAnchor/reclaimSpacer 全 no-op（老调用点不炸）。
   钉「调了不抛、不建垫片、不动 scrollTop」—— 旧字段 anchorMid 还在也不许复活旧行为。 */
console.log('\n[10] 旧置顶/垫片四件退役 no-op');
{
  const dom = makeDom(); const clock = makeRaf();
  const stream = { follow: false, anchorMid: 'u1' };
  const st = { sess: null, stream };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 600; m.clientHeight = 400; m.scrollTop = 100; m._rectTop = 0;
  const node = el('div'); node.dataset.mid = 'u1';
  node.getBoundingClientRect = () => ({ top: 500 - m.scrollTop });
  m.appendChild(node);
  SM.reserveAnchorRoom();
  check('reserveAnchorRoom 退役：不建垫片', dom.doc.querySelector('#anchor-spacer') === null);
  SM.maintainSpacer();
  check('maintainSpacer 退役：不建垫片不动 scrollTop', dom.doc.querySelector('#anchor-spacer') === null && m.scrollTop === 100, m.scrollTop);
  SM.maintainAnchor();
  check('maintainAnchor 退役：不再补钉置顶（scrollTop 不动）', m.scrollTop === 100, m.scrollTop);
  SM.reclaimSpacer();
  check('reclaimSpacer 退役 no-op 不抛', m.scrollTop === 100, m.scrollTop);
}

/* ---------------- [11] 切会话阅读位快照：captureAnchor / restoreAnchor ----------------
   钉的语义（白屏二修）：存节点锚不存裸 scrollTop；恢复迭代钉靶免疫 cv 假总高；
   锚丢了宁回真底不猜；贴底快照收尾吸真底。 */
console.log('\n[11] captureAnchor / restoreAnchor');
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

/* ---------------- [11b] 每会话阅读位独立（用户：「滑到某处→去别的会话→回来位置变了」） ----------------
   钉的是**切回正在生成的会话**这一支：恢复非贴底阅读位必须交出跟随权，否则下一帧
   followBottom 把刚恢复好的位置拽回底部，而 restoreAnchor 的跨帧复核还在往锚上钉
   = 两路写 scrollTop 互相拉扯（老事故「界面发颤」的同款形状）。 */
console.log('\n[11b] 恢复阅读位与流式跟随不打架');
{
  const dom = makeDom(); const clock = makeRaf();
  const stt = { sess: null, stream: { follow: true } };
  wire(dom, clock, stt);
  const m = dom.messages;
  m._baseH = 3000; m.clientHeight = 400; m._rectTop = 0;
  [0, 900, 1800].forEach((abs, i) => {
    const w = el('div'); w.className = 'msg-wrap'; w.dataset.mid = 'm' + i; w.isConnected = true;
    w.getBoundingClientRect = () => ({ top: abs - m.scrollTop, bottom: abs + 900 - m.scrollTop });
    m.appendChild(w);
  });
  // 用户在 m1 中段（非贴底）
  m.scrollTop = 1000;
  const snapMid = SM.captureAnchor();
  check('[11b] 前置：快照非贴底', snapMid && snapMid.pinned === false, snapMid);

  // 切回来：流还在跑且 follow=true（离开期间它一直在跟随）
  m.scrollTop = 0;
  stt.stream.follow = true;
  SM.restoreAnchor(snapMid);
  check('[11b] 恢复后落回阅读位（1000）', m.scrollTop === 1000, m.scrollTop);
  check('[11b] **交出跟随权**（否则下一帧被拽回底部）', stt.stream.follow === false, stt.stream.follow);

  // 下一帧的流式帧：follow=false ⇒ 不许把人拽走
  const before = m.scrollTop;
  SM.maybeScroll(false);
  clock.flush(); clock.flush();
  check('[11b] 流式帧不抢阅读位（仍 1000）', m.scrollTop === before, m.scrollTop);

  // 贴底快照**不动** follow：用户本来就在跟着看，跟随要继续
  m.scrollTop = 2600;
  const snapBot = SM.captureAnchor();
  check('[11b] 前置：贴底快照 pinned=true', snapBot && snapBot.pinned === true, snapBot);
  stt.stream.follow = true;
  m.scrollTop = 0;
  SM.restoreAnchor(snapBot);
  check('[11b] 贴底恢复不交权（跟随继续）', stt.stream.follow === true, stt.stream.follow);
}

/* ---------------- [12] 阅读位补偿（2026-12 滚轮跳修） ---------------- */
console.log('\n[12] maintainReadAnchor');
{
  const dom = makeDom(); const clock = makeRaf(); const st = { sess: null, stream: null };
  wire(dom, clock, st);
  const m = dom.messages;
  m.scrollHeight = 3000; m.clientHeight = 400;
  // 造三条 wrap：m1 在视口上方、m2 跨顶线、m3 在下方
  const wraps = [];
  for (let i = 0; i < 3; i++) {
    const w = el('div'); w.className = 'msg-wrap'; w.dataset.mid = 'w' + i;
    w.isConnected = true;
    m.appendChild(w); wraps.push(w);
  }
  // 位置模型：w0 顶 = -500 - scrollTop + 1000；w1 顶 = 1000 - scrollTop；w2 顶 = 1600 - scrollTop
  // scrollTop=1050 时：w0 顶=-550 底=-150（全上方）、w1 顶=-50 底=550（跨线）、w2 顶=550（下方）
  let layoutShift = 0; // 模拟「视口上方高度突变」：所有 rect 整体平移
  wraps[0].getBoundingClientRect = () => ({ top: 500 - m.scrollTop + layoutShift, bottom: 900 - m.scrollTop + layoutShift });
  wraps[1].getBoundingClientRect = () => ({ top: 1000 - m.scrollTop + layoutShift, bottom: 1600 - m.scrollTop + layoutShift });
  wraps[2].getBoundingClientRect = () => ({ top: 1600 - m.scrollTop + layoutShift, bottom: 2200 - m.scrollTop + layoutShift });
  m.getBoundingClientRect = () => ({ top: 0 });
  m.scrollTop = 1050;

  st.stream = { follow: true };
  SM.maintainReadAnchor();
  check('follow=true 不动手（跟随期间写 scrollTop 的是 followBottom）', m.scrollTop === 1050);

  st.stream = { follow: false };
  /* 本组测的是「无手势的稳态守位」：前面组可能刚开过手势宽限窗（restoreAnchor 切会话也开窗，
     2026-12 抽搐修），把时钟拨出窗再立锚 —— 不拨的话前三条断言量的是窗内「只观察」，假红。 */
  clock.setNow(clock.perf.now() + 200);
  SM.maintainReadAnchor(); // 首帧立锚（w1 跨线，基线 -50）
  check('首帧只立锚不补偿', m.scrollTop === 1050);

  layoutShift = 120; // 视口上方 cv 估值→真值：内容整体下移 120（用户看到「一跳」）
  SM.maintainReadAnchor();
  check('上方高度突变 120px → 补回阅读位（1050→1170）', m.scrollTop === 1170, m.scrollTop);
  SM.maintainReadAnchor();
  check('补偿后稳态不再动', m.scrollTop === 1170);

  layoutShift = 121; // 1px 亚像素漂移
  SM.maintainReadAnchor();
  check('<2px 漂移不追（追了就是发颤）', m.scrollTop === 1170);

  // 用户自己滚了：invalidate 后重立基线，不许把用户滚动当漂移补回去
  m.scrollTop = 900;
  SM.invalidateReadAnchor();
  SM.maintainReadAnchor(); // 重选锚重立基线
  SM.maintainReadAnchor();
  check('用户滚动后重立基线，不拽回（900 不动）', m.scrollTop === 900, m.scrollTop);

  /* [12b] 手势宽限窗（2026-12 用户「输出时滚轮阻力很大」）：wheel 事件与 scrollTop 落值
     之间隔一拍（合成器异步滚动/平滑滚动），旧口径「作废锚→下一帧立基线→再下一帧就敢补」
     恰好在这个窗口里把用户自己的位移当漂移补回去 = 每格滚轮被拽回一截。
     新口径：invalidate 开 160ms 宽限窗，窗内逐帧重立基线、绝不动 scrollTop。 */
  layoutShift = 0;
  m.scrollTop = 1050;
  SM.invalidateReadAnchor();          // t=now：开窗
  SM.maintainReadAnchor();            // 窗内：立基线（w1 顶 -50）
  m.scrollTop = 950;                  // 用户滚轮的位移这才落值（晚一拍）——旧口径下一帧会把它当 +100 漂移补回
  SM.maintainReadAnchor();
  check('宽限窗内：晚到的用户滚动不被补回（950 不动）', m.scrollTop === 950, m.scrollTop);
  clock.setNow(clock.perf.now() + 200); // 出窗
  SM.maintainReadAnchor();            // 按 950 重立基线
  layoutShift = 120;                  // 出窗后上方真突变：守位职责必须还在
  SM.maintainReadAnchor();
  check('出窗后恢复守位：真漂移 120 照补（950→1070）', m.scrollTop === 1070, m.scrollTop);
  // 连续滚轮：每格都续窗（惯性长尾靠新 wheel 续），整段都不拽
  m.scrollTop = 1000; SM.invalidateReadAnchor(); SM.maintainReadAnchor();
  for (let i = 0; i < 5; i++) {
    m.scrollTop -= 40;                // 每格滚 40px
    clock.setNow(clock.perf.now() + 50);
    SM.invalidateReadAnchor();        // 新手势续窗
    SM.maintainReadAnchor();
  }
  check('连续滚轮 5 格全程不拽（1000→800 保住）', m.scrollTop === 800, m.scrollTop);

  // 缓动动画进行中不动手
  layoutShift = 300;
  st.stream = { follow: false };
  SM.smoothScrollTo(2000, 320);
  const before = m.scrollTop;
  SM.maintainReadAnchor();
  check('缓动进行中不抢 scrollTop', m.scrollTop === before);
  SM.cancelScrollAnim();

  // 无流不动手
  st.stream = null;
  m.scrollTop = 500;
  SM.maintainReadAnchor();
  check('无流不动手', m.scrollTop === 500);
}

/* ---------------- [13] 跨帧复核链的生死（2026-12 切会话抽搐修） ----------------
   病根（静态实锤 + 本组钉死）：restoreAnchor / smoothScrollToNode 的跨帧复核链原先裸
   raf(settle)，不占 scrollAnimId —— cancelScrollAnim 杀得掉缓动却杀不掉它。快速 A→B→C
   切换时旧链拿着已离树的锚节点逐帧算落点（rect 全 0 = 垃圾落点），与新链互拽 = 抽搐。
   修法：settleGen 代际闸（cancelScrollAnim 递增即全灭）+ isConnected===false 离树闸。 */
console.log('\n[13] 复核链代际闸 / 离树闸');
{
  // 13a. restoreAnchor 的链：cancelScrollAnim 之后一帧都不许再写
  const dom = makeDom(); const clock = makeRaf();
  wire(dom, clock, { sess: null, stream: null });
  const m = dom.messages;
  m._baseH = 3000; m.clientHeight = 400; m._rectTop = 0;
  const w = el('div'); w.className = 'msg-wrap'; w.dataset.mid = 'x1'; w.isConnected = true;
  let xabs = 1200;
  w.getBoundingClientRect = () => ({ top: xabs - m.scrollTop, bottom: xabs + 600 - m.scrollTop });
  m.appendChild(w);
  m.scrollTop = 0;
  SM.restoreAnchor({ mid: 'x1', off: -100, pinned: false }); // 落 1300，排跨帧复核
  check('[13a] 复核链已排（pending>0）', clock.pending() > 0);
  SM.cancelScrollAnim(); // = 用户切走 / 新手势打断
  const stBefore = m.scrollTop;
  xabs = 2400; // 若旧链还活着，它会按新几何再拽一把
  clock.flush(); clock.flush(); clock.flush();
  check('[13a] cancel 后旧链一帧不写（代际闸）', m.scrollTop === stBefore && clock.pending() === 0, m.scrollTop);

  // 13b. 没人调 cancel、但锚节点被换掉（isConnected=false）：链自灭，不拿离树锚拽新屏
  m.scrollTop = 0;
  SM.restoreAnchor({ mid: 'x1', off: -100, pinned: false });
  w.isConnected = false; // renderMessages 换树：旧锚离树（真 DOM 里 rect 会变全 0）
  const st2 = m.scrollTop;
  w.getBoundingClientRect = () => ({ top: 0, bottom: 0 }); // 离树节点的真 DOM 形状
  clock.flush(); clock.flush(); clock.flush();
  check('[13b] 锚离树链自灭（不往垃圾落点拽）', m.scrollTop === st2 && clock.pending() === 0, m.scrollTop);

  // 13c. smoothScrollToNode 的长距离链：同款代际闸
  w.isConnected = true;
  w.getBoundingClientRect = () => ({ top: 2000 - m.scrollTop, bottom: 2600 - m.scrollTop });
  m.scrollTop = 0; // 距靶 1936 > 160 ⇒ 走迭代钉靶 + 跨帧复核
  SM.smoothScrollToNode(w, 120);
  SM.cancelScrollAnim();
  const st3 = m.scrollTop;
  clock.flush(); clock.flush(); clock.flush();
  check('[13c] 节点跳转复核链 cancel 后不写', m.scrollTop === st3 && clock.pending() === 0, m.scrollTop);

  // 13d. 快速 A→B：第二次 restore 顶掉第一条链（cancelScrollAnim 在 restore 开头）
  w.getBoundingClientRect = () => ({ top: 1200 - m.scrollTop, bottom: 1800 - m.scrollTop });
  m.scrollTop = 0;
  SM.restoreAnchor({ mid: 'x1', off: -100, pinned: false }); // 链 1
  const w2 = el('div'); w2.className = 'msg-wrap'; w2.dataset.mid = 'x2'; w2.isConnected = true;
  w2.getBoundingClientRect = () => ({ top: 600 - m.scrollTop, bottom: 900 - m.scrollTop });
  m.appendChild(w2);
  SM.restoreAnchor({ mid: 'x2', off: 0, pinned: false }); // 链 2（应顶掉链 1）
  for (let i = 0; i < 12 && clock.pending(); i++) clock.flush();
  check('[13d] 两条 restore 只剩最后一条的落点（600，不被旧锚拽回 1300）', m.scrollTop === 600, m.scrollTop);
}

/* ---------------- [13b] 切会话与阅读位补偿不打架（抽搐的第二路） ----------------
   restoreAnchor 非贴底会把 follow 交成 false ⇒ maintainReadAnchor 从下一帧开始守位；
   而复核链不占 scrollAnimId，`|| scrollAnimId` 闸拦不住 ⇒ 两个钉锚人同帧互拽。
   修法：restore 开头 invalidateReadAnchor() 开 160ms 手势宽限窗，窗内只观察不补偿。 */
console.log('\n[13b] restore 开宽限窗，补偿不与复核链互拽');
{
  const dom = makeDom(); const clock = makeRaf();
  const stt = { sess: null, stream: { follow: true } };
  wire(dom, clock, stt);
  const m = dom.messages;
  m._baseH = 3000; m.clientHeight = 400; m._rectTop = 0;
  const w = el('div'); w.className = 'msg-wrap'; w.dataset.mid = 'y1'; w.isConnected = true;
  let yabs = 1200;
  w.getBoundingClientRect = () => ({ top: yabs - m.scrollTop, bottom: yabs + 600 - m.scrollTop });
  m.appendChild(w);
  m.scrollTop = 0;
  SM.restoreAnchor({ mid: 'y1', off: -100, pinned: false });
  check('[13b] 前置：恢复落位 + 交权', m.scrollTop === 1300 && stt.stream.follow === false);
  // 复核期上方高度突变（cv 预热/真高替换的形状）：窗内补偿只观察，不抢复核链的 scrollTop
  yabs = 1500;
  const stBefore = m.scrollTop;
  SM.maintainReadAnchor(); // 若无宽限窗，这里会立锚；再下一帧就会把链的修正当漂移补回
  clock.flush();           // 复核链修正 1300 → 1600
  SM.maintainReadAnchor(); // 窗内：仍只观察
  check('[13b] 复核期补偿不动手（scrollTop 只由链写）', m.scrollTop === 1600, m.scrollTop);
  // 出窗后守位职责必须还在（宽限窗是暂停不是退役）
  clock.setNow(clock.perf.now() + 200);
  SM.maintainReadAnchor(); // 立基线
  yabs = 1620;             // 真漂移 120
  SM.maintainReadAnchor();
  check('[13b] 出窗后守位恢复（真漂移照补）', m.scrollTop === 1720, m.scrollTop);
  void stBefore;
}

console.log('\nSCROLL-MAP-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
