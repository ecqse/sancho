// test/test-view-window.js — 渲染视口分页单测（纯 node：node test/test-view-window.js）
//
// 背景（2026-12「用久了卡」）：真库 182 轮会话冷开 ~400ms，全在「建 DOM + 整页布局」。
// 分页只做**视图层**：sess.messages 全量在内存（send 拼上下文 / save-one 落盘 / 问题目录
// 读的都是它），DOM 只建最近 VIEW_PAGE_ROUNDS 轮 + 顶部「加载更早」钮。
//
// 手法同 test-ui-surfaces（vm 加载真 app.js + 记录式 DOM 桩 —— 断言要读回「真渲染出什么」，
// 宽松 Proxy 桩数不出节点）。钉的语义：
//   [1] 默认窗：75 轮只建最近 30 轮（60 个 wrap），窗外一轮的节点都不许在屏上；
//   [2] 「加载更早」钮：文案带剩余轮数；点一次向前扩一页（30→60 轮），节点是**复用**不是重建；
//       翻到头按钮消失；翻页保位走 scrollHeight 差值（无锚路径）；
//   [3] 窗随会话记：切走再切回，翻过的页不丢（sessViewFrom）；短会话（<30 轮）无按钮全量渲染；
//   [4] 问题目录跳窗外命中：expandRoundForSearch 把窗扩到包含命中轮，renderMessages 后节点找得到；
//       窗内命中不动窗（别把用户翻过的历史无谓抽走）；
//   [5] 数据层零影响的静态钉：renderMessages 不许改 sess.messages（渲染前后引用与长度逐字不变）。
// 失败行同时写 stderr（陷阱 19）。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const nodeCrypto = require('crypto');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line); // 陷阱 19
  }
}

/* ---------------- 记录式 DOM 桩（同 test-ui-surfaces 的教训：innerHTML='' 真清空 children；
   浅解析 innerHTML 够 msg-tools 这类一层结构用，深结构不断言） ---------------- */
function makeDom() {
  const byId = new Map();
  const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  function parseShallow(html) {
    const out = [];
    const tagRe = /<([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
    let m;
    while ((m = tagRe.exec(html))) {
      const n = makeNode(m[1]);
      const attrs = m[2] || '';
      const cls = /class="([^"]*)"/.exec(attrs);
      if (cls) n.className = cls[1];
      const attrRe = /([a-zA-Z-]+)="([^"]*)"/g;
      let a;
      while ((a = attrRe.exec(attrs))) {
        if (a[1] === 'class') continue;
        if (a[1].startsWith('data-')) n.dataset[camel(a[1].slice(5))] = a[2];
        else n.attrs[a[1]] = a[2];
      }
      out.push(n);
    }
    return out;
  }
  function matchCompound(node, one) {
    if (!node) return false;
    const re = /(^[a-zA-Z][a-zA-Z0-9]*)|(\.[A-Za-z0-9_-]+)|(\[[^\]]+\])/g;
    let m, touched = false;
    while ((m = re.exec(one))) {
      touched = true;
      if (m[1]) { if (node.tagName !== m[1].toUpperCase()) return false; }
      else if (m[2]) { if (!node._classes.has(m[2].slice(1))) return false; }
      else {
        const body = m[3].slice(1, -1);
        const eq = body.indexOf('=');
        if (eq < 0) {
          const k = body.trim();
          const got = k.startsWith('data-') ? node.dataset[camel(k.slice(5))] : node.attrs[k];
          if (got === undefined) return false;
        } else {
          const k = body.slice(0, eq).trim();
          const v = body.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          const got = k.startsWith('data-') ? node.dataset[camel(k.slice(5))] : node.attrs[k];
          if (got !== v) return false;
        }
      }
    }
    return touched;
  }
  function matchesSel(node, sel) {
    const parts = String(sel).trim().split(/\s+/);
    if (!matchCompound(node, parts[parts.length - 1])) return false;
    let i = parts.length - 2, p = node.parentNode;
    while (i >= 0 && p) { if (matchCompound(p, parts[i])) i--; p = p.parentNode; }
    return i < 0;
  }
  function makeNode(tag) {
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      children: [], parentNode: null,
      dataset: {}, attrs: {}, style: { setProperty(k, v) { this[k] = v; }, getPropertyValue(k) { return this[k]; }, removeProperty(k) { delete this[k]; } },
      hidden: false, _value: '', disabled: false, open: false,
      scrollTop: 0, scrollHeight: 0, offsetHeight: 40,
      _classes: new Set(), _text: '', _html: '', listeners: {},
      appendChild(c) { if (c.parentNode) c.remove(); c.parentNode = node; node.children.push(c); return c; },
      append(...nodes) { for (const n of nodes) node.appendChild(n); },
      insertBefore(c, ref) {
        if (c.parentNode) c.remove();
        c.parentNode = node;
        const i = ref ? node.children.indexOf(ref) : -1;
        node.children.splice(i < 0 ? node.children.length : i, 0, c);
        return c;
      },
      replaceChild(nu, old) { const i = node.children.indexOf(old); if (i >= 0) { old.parentNode = null; nu.parentNode = node; node.children[i] = nu; } return old; },
      replaceWith(nu) { if (node.parentNode) node.parentNode.insertBefore(nu, node); node.remove(); },
      removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; return c; },
      remove() { if (node.parentNode) node.parentNode.removeChild(node); },
      addEventListener(t, h) { (node.listeners[t] = node.listeners[t] || []).push(h); },
      removeEventListener() {},
      setAttribute(k, v) { node.attrs[k] = String(v); if (k.startsWith('data-')) node.dataset[camel(k.slice(5))] = String(v); },
      getAttribute(k) { return node.attrs[k] === undefined ? null : node.attrs[k]; },
      removeAttribute(k) { delete node.attrs[k]; },
      focus() {}, blur() {},
      click() { return fire(node, 'click'); },
      getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }; },
      contains(n) { for (let p = n; p; p = p.parentNode) if (p === node) return true; return false; },
      closest(sel) { let p = node; while (p) { if (matchesSel(p, sel)) return p; p = p.parentNode; } return null; },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        (function walk(n) { for (const c of n.children) { if (matchesSel(c, sel)) out.push(c); walk(c); } })(node);
        return out;
      },
      get firstChild() { return node.children[0] || null; },
      get lastChild() { return node.children[node.children.length - 1] || null; },
      get nextSibling() {
        if (!node.parentNode) return null;
        const sib = node.parentNode.children;
        return sib[sib.indexOf(node) + 1] || null;
      },
    };
    Object.defineProperties(node, {
      className: {
        get: () => [...node._classes].join(' '),
        set: (v) => { node._classes = new Set(String(v).split(/\s+/).filter(Boolean)); },
      },
      classList: {
        get: () => ({
          add: (...c) => c.forEach((x) => node._classes.add(x)),
          remove: (...c) => c.forEach((x) => node._classes.delete(x)),
          contains: (c) => node._classes.has(c),
          toggle: (c, force) => {
            const on = force === undefined ? !node._classes.has(c) : !!force;
            if (on) node._classes.add(c); else node._classes.delete(c);
            return on;
          },
        }),
      },
      textContent: {
        get: () => node._text + node.children.map((c) => c.textContent).join(''),
        set: (v) => { node._text = String(v); node.children.length = 0; },
      },
      value: { get: () => node._value, set: (v) => { node._value = String(v); } },
      innerHTML: {
        get: () => node._html,
        set: (v) => {
          node._html = String(v);
          node.children.length = 0;
          for (const c of parseShallow(node._html)) { c.parentNode = node; node.children.push(c); }
        },
      },
      id: { get: () => node.attrs.id || '', set: (v) => { node.attrs.id = String(v); } },
    });
    return node;
  }
  function fire(node, type, evt) {
    const hs = (node.listeners[type] || []).slice();
    const e = evt || { type, target: node, preventDefault() {}, stopPropagation() {} };
    return Promise.all(hs.map((h) => h(e)));
  }
  function nodeById(id) {
    if (!byId.has(id)) { const n = makeNode('div'); n.id = id; byId.set(id, n); }
    return byId.get(id);
  }
  const body = makeNode('body');
  const document = {
    createElement: (t) => makeNode(t),
    createTextNode: (t) => { const n = makeNode('#text'); n._text = String(t); return n; },
    querySelector: (sel) => {
      const s = String(sel).trim();
      if (s.startsWith('#') && !s.includes(' ')) return nodeById(s.slice(1));
      return body.querySelectorAll(s)[0] || null;
    },
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    getElementById: (id) => (byId.has(id) ? byId.get(id) : null),
    addEventListener() {}, listeners: {},
    body, documentElement: makeNode('html'),
    hasFocus: () => false,
  };
  // #messages 挂进 body：captureAnchor / querySelectorAll('.msg-wrap') 这类全树查询要能走到
  body.appendChild(nodeById('messages'));
  return { document, makeNode, fire, nodeById };
}

/* ---------------- 沙箱（同 test-ui-surfaces：boot 卡在 getState，state 自己摆） ---------------- */
function makeSandbox() {
  const dom = makeDom();
  const never = new Promise(() => {});
  const api = new Proxy({}, { get: (t, prop) => (prop === 'getState' ? () => never : () => undefined) });
  const sandbox = {
    window: {
      api,
      addEventListener() {}, removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      getSelection: () => '',
      innerWidth: 1200, innerHeight: 800,
    },
    document: dom.document,
    console,
    crypto: { randomUUID: () => nodeCrypto.randomUUID() },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    performance: { now: () => Date.now() },
    marked: { parse: (s) => s, setOptions() {}, use() {} },
    DOMPurify: { sanitize: (s) => s },
    TableRepair: require(path.join(__dirname, '..', 'src', 'renderer', 'table-repair.js')),
    ContextGuard: require(path.join(__dirname, '..', 'src', 'renderer', 'context-guard.js')),
    hljs: { highlight: () => ({ value: '' }), highlightElement() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { platform: 'win' },
    Image: class { set src(v) { this._src = v; } get src() { return this._src || ''; } },
  };
  sandbox.SmoothPace = require(path.join(__dirname, '..', 'src', 'renderer', 'smooth-pace.js'));
  sandbox.TextBits = require(path.join(__dirname, '..', 'src', 'renderer', 'text-bits.js'));
  sandbox.RouteWire = require(path.join(__dirname, '..', 'src', 'renderer', 'route-wire.js'));
  sandbox.CtxMenu = require(path.join(__dirname, '..', 'src', 'renderer', 'ctx-menu.js'));
  sandbox.Feedback = require(path.join(__dirname, '..', 'src', 'renderer', 'feedback.js'));
  sandbox.DeleteUndo = require(path.join(__dirname, '..', 'src', 'renderer', 'delete-undo.js'));
  sandbox.SessionSearch = require(path.join(__dirname, '..', 'src', 'shared', 'session-search.js'));
  sandbox.Sidebar = require(path.join(__dirname, '..', 'src', 'renderer', 'sidebar.js'));
  sandbox.Composer = require(path.join(__dirname, '..', 'src', 'renderer', 'composer.js'));
  sandbox.ToolConfirm = require(path.join(__dirname, '..', 'src', 'renderer', 'tool-confirm.js'));
  sandbox.ScrollMap = require(path.join(__dirname, '..', 'src', 'renderer', 'scroll-map.js'));
  sandbox.MsgSearch = require(path.join(__dirname, '..', 'src', 'renderer', 'msg-search.js'));
  sandbox.SettingsCore = require(path.join(__dirname, '..', 'src', 'renderer', 'settings-core.js'));
  sandbox.PrivacyUsage = require(path.join(__dirname, '..', 'src', 'renderer', 'privacy-usage.js'));
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  return { ctx, dom };
}

const { ctx, dom } = makeSandbox();
const run = (code) => vm.runInContext(code, ctx);
const call = (fn, ...args) => ctx[fn](...args);

/* ---------------- 夹具：75 轮长会话 + 8 轮短会话 ---------------- */
function mkSess(id, n) {
  const messages = [];
  for (let i = 0; i < n; i++) {
    messages.push({ id: id + '-u' + i, role: 'user', content: '问题 ' + i, createdAt: 1700000000000 + i * 60000 });
    messages.push({ id: id + '-a' + i, role: 'assistant', content: '回答 ' + i, createdAt: 1700000000001 + i * 60000 });
  }
  return { id, title: '会话' + id, messages, updatedAt: 1700000000000 };
}
run('state.settings = { theme: "light", providers: [], activeProviderId: "", pricing: {} };');
run('state.sessions = ' + JSON.stringify([mkSess('s1', 75), mkSess('s2', 8)]) + ';');
run('state.activeId = "s1"; state.draft = null;');
const box = dom.nodeById('messages');
const wraps = () => box.querySelectorAll('.msg-wrap');
const earlierBtn = () => box.querySelector('.load-earlier');
const roundsOnScreen = () => box.querySelectorAll('.round').length;

/* ---------------- [1] 默认窗：只建最近 30 轮 ---------------- */
console.log('\n[组 1] 默认窗（75 轮 → 屏上 30 轮）');
run('state.__before = state.sessions[0].messages;'); // 数据层零影响的对照引用
call('renderMessages');
check('屏上只有 30 轮（60 个 wrap）', roundsOnScreen() === 30 && wraps().length === 60, { rounds: roundsOnScreen(), wraps: wraps().length });
check('窗外的轮一个节点都不在（u0 缺席）', !box.querySelector('.msg-wrap[data-mid="s1-u0"]'));
check('窗内最后一轮在（a74 在屏上）', !!box.querySelector('.msg-wrap[data-mid="s1-a74"]'));
check('窗起点那轮在（u45 在屏上）', !!box.querySelector('.msg-wrap[data-mid="s1-u45"]'));
check('「加载更早」钮在，文案带剩余轮数 45', !!earlierBtn() && earlierBtn().textContent.includes('45'), earlierBtn() && earlierBtn().textContent);

/* ---------------- [2] 翻页：扩窗 + 复用 + 保位 + 到头 ---------------- */
console.log('\n[组 2] 加载更早（点一次扩一页）');
const keepNode = box.querySelector('.msg-wrap[data-mid="s1-u45"]'); // 翻页前的窗顶节点：翻页后必须还是同一个
box.scrollTop = 500; box.scrollHeight = 10000; // 无锚路径的差值补偿要读这两个值
call('loadEarlierRounds');
check('扩到 60 轮（120 个 wrap）', roundsOnScreen() === 60 && wraps().length === 120, { rounds: roundsOnScreen() });
check('旧窗顶节点被复用（不重建）', box.querySelector('.msg-wrap[data-mid="s1-u45"]') === keepNode);
check('新窗起点 u15 进屏', !!box.querySelector('.msg-wrap[data-mid="s1-u15"]'));
check('钮文案更新为剩余 15 轮', !!earlierBtn() && earlierBtn().textContent.includes('15'), earlierBtn() && earlierBtn().textContent);
call('loadEarlierRounds');
check('翻到头：75 轮全量、按钮消失', roundsOnScreen() === 75 && !earlierBtn(), { rounds: roundsOnScreen() });
check('最早一轮 u0 进屏', !!box.querySelector('.msg-wrap[data-mid="s1-u0"]'));
// 保位（无锚路径）：重新收窄窗后，scrollTop 按 scrollHeight 差值补偿。
// 桩里 captureAnchor 拿跨线锚 —— wrap 的 rect 全为 top:0/bottom:20，锚=第一条 wrap，
// restoreAnchor 会走节点钉靶路径；这里只钉「翻页后 scrollTop 不是 0/没被甩到底」的保位下限。
run('sessViewFrom.set("s1", 45);');
call('renderMessages', true);
const topBefore = box.scrollTop;
box.scrollHeight = 20000; // 扩窗后总高变大（桩手工摆，真浏览器由布局给出）
call('loadEarlierRounds');
check('翻页不甩底不甩顶（scrollTop 保住或按差值补）', box.scrollTop >= topBefore, { topBefore, after: box.scrollTop });

/* ---------------- [3] 窗随会话记 + 短会话全量 ---------------- */
console.log('\n[组 3] 窗按会话记 / 短会话无按钮');
run('state.activeId = "s2";');
call('renderMessages');
check('短会话（8 轮）全量渲染、无按钮', roundsOnScreen() === 8 && !earlierBtn(), { rounds: roundsOnScreen() });
run('state.activeId = "s1";');
call('renderMessages');
// 不猜窗起点的具体数字（组 2 里翻过两次页又手动收窄过）：直接对 sessViewFrom 的账 ——
// 屏上轮数必须 = 全量 − 窗起点，且不是默认窗（证明切走再切回没把翻过的页丢掉）。
check('切回长会话：窗账与屏一致（翻过的页不丢）', roundsOnScreen() === 75 - run('sessViewFrom.get("s1")') && run('sessViewFrom.get("s1")') < 45, { from: run('sessViewFrom.get("s1")'), rounds: roundsOnScreen() });

/* ---------------- [4] 问题目录跳窗外命中：扩窗 ---------------- */
console.log('\n[组 4] expandRoundForSearch（目录命中在窗外）');
run('sessViewFrom.set("s1", 45);');
call('renderMessages');
check('前提：u3 在窗外', !box.querySelector('.msg-wrap[data-mid="s1-u3"]'));
call('expandRoundForSearch', 's1', 's1-u3');
call('renderMessages', true);
check('扩窗后命中轮进屏（jumpToHit 找得到节点）', !!box.querySelector('.msg-wrap[data-mid="s1-u3"]'));
const fromAfterJump = run('sessViewFrom.get("s1")');
check('窗起点 = 命中轮下标（3）', fromAfterJump === 3, fromAfterJump);
call('expandRoundForSearch', 's1', 's1-u50');
check('窗内命中不动窗', run('sessViewFrom.get("s1")') === 3);
call('expandRoundForSearch', 's1', '不存在的key');
check('查不到的 key 不动窗、不抛', run('sessViewFrom.get("s1")') === 3);
call('expandRoundForSearch', '不存在的会话', 's1-u3');
check('查不到的会话不抛', true);

/* ---------------- [5] 数据层零影响 ---------------- */
console.log('\n[组 5] 数据层零影响（视图分页不许碰 sess.messages）');
check('渲染前后 messages 引用逐字不变', run('state.sessions[0].messages === state.__before'));
check('长度仍是全量 150 条（75 轮 ×2）', run('state.sessions[0].messages.length') === 150);
check('groupRounds 仍按全量分组（75 轮）', call('groupRounds', run('state.sessions[0].messages')).length === 75);

/* ---------------- [6] 静态护栏 ---------------- */
console.log('\n[组 6] 接线静态钉');
const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
check('目录跳转注入点接的是扩窗实现（不是 no-op 壳）', app.includes('MsgSearch.setExpandRound(expandRoundForSearch)') && app.includes('function expandRoundForSearch(sid, roundKey)'));
check('「加载更早」钮有样式（styles.css .load-earlier）', fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8').includes('.load-earlier'));
check('LRU 上限已放宽到 8（视口窗后每棵缓存树变小）', app.includes('const SESS_CACHE_MAX = 8;'));

/* ---------------- [7] 换屏沿按阅读位快照扩窗（2026-12「切回会话位置变了」修） ----------------
   病形：快照 LRU 32 / 窗 LRU 64 / 节点缓存 LRU 3 三本账不同步 ——「快照活着而窗忘了」时
   restoreAnchor 找不到锚节点只能跳底，用户上次读老历史的落点丢。修：renderMessages 换屏沿
   （lastPaint.sid !== sess.id）查锚轮下标，窗外则扩窗到包含它；同会话重画不扩。 */
console.log('\n[组 7] 换屏沿快照扩窗');
run('state.activeId = "s2";');
call('renderMessages'); // 屏切到 s2（lastPaint.sid = s2）
run('sessViewFrom.set("s1", 45);'); // s1 的窗「忘了」：重置回最近一页
run('sessScrollSnaps.set("s1", { mid: "s1-a3", off: -10, pinned: false });'); // 快照活着：锚 = 老轮 3 的 ai
run('state.activeId = "s1";');
call('renderMessages');
check('锚轮（窗外老历史）被扩进屏', !!box.querySelector('.msg-wrap[data-mid="s1-a3"]'));
check('窗起点 = 锚轮下标（3）', run('sessViewFrom.get("s1")') === 3, run('sessViewFrom.get("s1")'));
// 同会话重画不扩：旧快照指向更老的轮，也不许把窗反复撑大
run('sessScrollSnaps.set("s1", { mid: "s1-u0", off: 0, pinned: false });');
call('renderMessages');
check('同会话重画不按旧快照扩窗', run('sessViewFrom.get("s1")') === 3 && !box.querySelector('.msg-wrap[data-mid="s1-u0"]'));
// 快照 mid 查无此轮（消息被删/畸形）：不动窗、不抛
run('state.activeId = "s2";');
call('renderMessages');
run('sessScrollSnaps.set("s1", { mid: "ghost", off: 0, pinned: false });');
run('state.activeId = "s1";');
call('renderMessages');
check('幽灵锚不动窗、不抛', run('sessViewFrom.get("s1")') === 3);
// 无快照的换屏：走默认窗，不受本修影响
run('state.activeId = "s2";');
call('renderMessages');
run('sessScrollSnaps.delete("s1"); sessViewFrom.delete("s1");');
run('state.activeId = "s1";');
call('renderMessages');
check('无快照换屏仍是默认窗（45）', run('sessViewFrom.get("s1")') === 45, run('sessViewFrom.get("s1")'));

/* ---------------- [8] 白屏自愈的目标 = 现抓锚，不是旧快照（2026-12「不白屏但位置变了」修） ----------------
   病形：healBlankViewport 拿 sessScrollSnaps（只在切走那一刻写）当重落目标 —— 用户切回后
   上滚读历史，快照不更新，自愈把人拽回「上次离开时」的旧位置。修：captureAnchor() 现抓优先。
   桩里 wrap rect 全为 top:0/bottom:20 ⇒ 现抓锚 = 屏上第一条 wrap；旧快照指向另一条 ——
   两路可区分：restoreAnchor 被调时收到的 mid 必须是现抓的，不是旧的。 */
console.log('\n[组 8] healBlankViewport 现抓锚优先');
run('sessScrollSnaps.set("s1", { mid: "s1-a74", off: 0, pinned: false });'); // 旧快照：末轮
run('state.__restored = [];');
run('restoreAnchor = (snap) => { state.__restored.push(snap.mid); return true; };'); // 记录桩：只认收到谁
call('healBlankViewport', 'test');
const restored = run('state.__restored');
const firstMid = wraps()[0] && wraps()[0].dataset.mid;
check('自愈重落用现抓锚（屏上跨线那条）', restored.length === 1 && restored[0] === firstMid, { restored, firstMid });
check('不是旧快照的 mid', restored[0] !== 's1-a74');
// 现抓不到（屏上无 wrap）→ 退旧快照
run('state.__restored = [];');
run('state.__wrapsBak = document.querySelector("#messages").children.slice();');
run('document.querySelector("#messages").children.length = 0;');
call('healBlankViewport', 'test');
check('无现抓锚退旧快照', run('state.__restored')[0] === 's1-a74', run('state.__restored'));
run('const b = document.querySelector("#messages"); state.__wrapsBak.forEach((c) => b.appendChild(c));');
run('restoreAnchor = ScrollMap.restoreAnchor;'); // 还原真实现，别污染后续组

/* ---------------- [9] 「被盖住」不是白屏（2026-12 真机 logs/streams.log 里的假警报） ----------------
   现场：94 份 BLANK_SNAP 里 13 份 hits 是 cov:set-row / cov:set-protocol / cov:quit-dialog /
   cov:tool-confirm-bar 三连 —— 三个采样点**全落在 #messages 之外**（设置页/退出确认/工具确认条
   压在消息区上）。旧 viewportPainted 只认「命中 .msg-bubble」，这一形状恒 false ⇒ blankSweep
   把「看不见」判成「没画」，白跑量高 + 重落 + 1px 往返 + 强制可见 + 整条重渲染（屏上本来就没
   东西可白）。修后口径：只放行「有采样点真落在 #messages 里且不是气泡」的判定；判不了一律
   按「画好了」处理（同 vm 沙箱无 elementFromPoint 那条既有口径）。 */
console.log('\n[组 9] 「被盖住」不是白屏（命中测试全落在 #messages 之外）');
check('桩里没有 elementFromPoint：判不了 ⇒ 判「画好了」（既有口径不破）', call('viewportPainted') === true);
run('state.__ov = document.createElement("div"); state.__ov.className = "set-row"; state.__ov.id = "set-view";');
run('document.elementFromPoint = () => state.__ov;');
check('三点全被覆盖层盖住（设置页）→ 不算白屏（旧判据这里返回 false，白跑一整轮阶梯）', call('viewportPainted') === true);
run('document.elementFromPoint = () => null;');
check('三点都没元素（落在窗口外/被裁掉）→ 判不了，也不算白屏', call('viewportPainted') === true);
run('document.elementFromPoint = () => document.querySelector("#messages");');
check('命中 #messages 自己（box，正文没建出来）→ 仍算白屏', call('viewportPainted') === false);
run('document.elementFromPoint = () => document.querySelector(".msg-wrap");');
check('命中 .msg-wrap（cv 冷区跳过绘制）→ 仍算白屏', call('viewportPainted') === false);
run('document.elementFromPoint = () => document.querySelector(".msg-bubble");');
check('命中 .msg-bubble → 画好了', call('viewportPainted') === true);
// 混合：一点落在 wrap、两点被覆盖层盖住 → 有可判定的点 ⇒ 仍算白屏（不因部分遮挡放过真白）
run('state.__seq = 0; state.__hits = [document.querySelector(".msg-wrap"), state.__ov, state.__ov];');
run('document.elementFromPoint = () => state.__hits[Math.min(state.__seq++, state.__hits.length - 1)];');
check('混合（一点 wrap + 两点被覆盖层盖住）→ 仍算白屏', call('viewportPainted') === false);
// cv:visible 的 wrap 被命中自己：内容可见（采样点落在空区，如用户气泡右对齐后左侧那片空地）⇒ 不算白
run('globalThis.getComputedStyle = () => ({ contentVisibility: "visible" });');
run('document.elementFromPoint = () => document.querySelector(".msg-wrap");');
check('命中 wrap 自己但 cv:visible（末轮豁免/落空区）→ 不算白屏', call('viewportPainted') === true);
run('globalThis.getComputedStyle = () => ({ contentVisibility: "auto" });');
check('命中 wrap 自己且 cv:auto（可能被跳过绘制）→ 仍算白屏', call('viewportPainted') === false);
// wrap 的后代（.msg-tools 悬浮工具条 / .tool-card 工具卡片）命中 ⇒ 没被 cv 跳过（跳过时子树不可命中）
run('state.__tc = document.createElement("div"); state.__tc.className = "msg-tools"; document.querySelector(".msg-wrap").appendChild(state.__tc);');
run('document.elementFromPoint = () => state.__tc;');
check('命中 .msg-tools（wrap 的后代，不是气泡）→ 画出来了，不算白屏', call('viewportPainted') === true);
run('if (state.__tc && state.__tc.parentNode) state.__tc.parentNode.removeChild(state.__tc); delete state.__tc; delete globalThis.getComputedStyle;');
/* 短会话内容不足一屏（2026-12 真机 4 份 hits=box,box,box 全是这一形状：st=0/763/763、end=216、
   n=2、hm=55）。内容只占视口上面一小块，三个采样点落在内容下方的空白区 ⇒ 屏上是画着的。
   判据必须带「有高度>0 的 wrap」那半条：n=0/hm=0 时同样是 hits=box，那才是「正文没建」的真白。 */
run('state.__bx = document.querySelector("#messages"); state.__bx.clientHeight = 763; state.__bx.scrollHeight = 763;');
run('document.elementFromPoint = () => state.__bx;');
check('命中 #messages 自己但无滚动空间且有内容（短会话不足一屏）→ 不算白屏', call('viewportPainted') === true);
run('state.__bx.clientHeight = 400; state.__bx.scrollHeight = 2255;'); // 有滚动空间：三点全落空 = 假底
check('命中 #messages 自己且有滚动空间（落进假底）→ 仍算白屏', call('viewportPainted') === false);
run('state.__bx.clientHeight = 763; state.__bx.scrollHeight = 763; state.__bk = state.__bx.children.slice(); state.__bk.forEach((c) => state.__bx.removeChild(c));');
check('命中 #messages 自己且压根没有 wrap（正文没建出来）→ 仍算白屏', call('viewportPainted') === false);
run('state.__bk.forEach((c) => state.__bx.appendChild(c)); delete state.__bk; delete state.__bx.clientHeight; delete state.__bx.scrollHeight; delete state.__bx;');
run('delete document.elementFromPoint; delete state.__ov; delete state.__hits; delete state.__seq;');

console.log('\nVIEW-WINDOW pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;