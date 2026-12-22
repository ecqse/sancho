// test/test-ui-surfaces.js — 三个「坏了也静默」的界面接线的单测（纯 node，记录式 DOM 桩）
//
// 为什么单开一个文件：会话搜索、编辑重发、用量看板这三处**已经能用**，但全仓一条断言都没有
// （2026-09-20 只读勘察：`#session-search` / `.tool-edit` 的命中全在 src 里、`open-usage` 只在
// src 与 CODEMAP 的证据表里）。这三处的坏法全都是**静默**的 ——
//   · 搜索框打不出结果 → 看起来就像「这功能没做」，没有任何报错；
//   · 编辑重发的内容没回输入框（或那一轮没删）→ 用户以为点了没反应，只能自己重打一遍；
//   · 看板数字不对 / 点了不弹 → 用户拿错的账，或者以为按钮坏了。
// 静默失败是最坏的形态：没有报错可看，用户看到的是「功能就这样」（陷阱 42 ①、53）。
//
// 手法与 test-ctx-menu / test-eph-ui 同一套（vm 加载 app.js 直调顶层函数），但**桩不一样**：
// 那几处测的是纯函数，宽松 Proxy 桩就够；这三处测的是「真渲染出什么」，必须能**读回结构**，
// 所以这里写了个记录式小 DOM（元素树 + classList/dataset/innerHTML 浅解析 + 事件派发）。
// 它是**浅**的：innerHTML 只按开标签建一层平铺节点，不管嵌套与文本节点 —— 断言因此只落在
// 「有几个 .bar-col」「某行的文本是什么」这一层，不依赖深结构。桩自身先用组 0 自检一遍：
// 桩若是坏的，这里的断言会**假绿**（量具自己会骗人，陷阱 75）。
//
// 与 e2e 的分工：这里钉「判定与接线」（点了谁、算出什么），真窗口里的像素与真点击仍归 e2e
// （e2e-scenario.js 的 `.tool-del` 那条是同族先例）。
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
    console.error(line); // 红行同时写 stderr（陷阱 19）
  }
}

/* ======================= 记录式 DOM 桩 ======================= */

function makeDom() {
  const byId = new Map();
  const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

  // 浅解析：只认开标签，建一层平铺节点（不管嵌套/文本节点）。够 querySelector 找 `.pricing-add`、
  // 数 `.bar-col` 用；不够的地方（深结构）不要拿它断言。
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

  // 选择器只实现用得到的那几形状：单复合（tag / .cls / [attr] / [attr="v"]）与后代组合（'A B'）
  function matchCompound(node, one) {
    if (!node) return false;
    const re = /(^[a-zA-Z][a-zA-Z0-9]*)|(\.[A-Za-z0-9_-]+)|(\[[^\]]+\])/g;
    let m;
    let touched = false;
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
    let i = parts.length - 2;
    let p = node.parentNode;
    while (i >= 0 && p) { if (matchCompound(p, parts[i])) i--; p = p.parentNode; }
    return i < 0;
  }

  function makeNode(tag) {
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      children: [], parentNode: null,
      dataset: {}, attrs: {}, style: { setProperty(k, v) { this[k] = v; }, getPropertyValue(k) { return this[k]; } },
      hidden: false, _value: '', disabled: false, checked: false, open: false, src: '',
      focusCount: 0, scrollTop: 0, scrollHeight: 0, offsetHeight: 40, childElementCount: 0,
      selectionStart: 0, selectionEnd: 0,
      _classes: new Set(), _text: '', _html: '', listeners: {},
      appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
      // append(…nodes)：真 DOM 的 Element.append 就是「挨个 appendChild」。
      // 加它是因为 2026-09-22 的组 4 要读会话菜单（app.js 里 menu.append(rename, pinBtn, …)）——
      // 桩缺这个方法，被测代码会在**桩上**抛（真窗口里不会），那就成了量具自己造出的失败。
      append(...nodes) { for (const n of nodes) node.appendChild(n); },
      insertBefore(c, ref) { c.parentNode = node; const i = node.children.indexOf(ref); node.children.splice(i < 0 ? node.children.length : i, 0, c); return c; },
      removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; return c; },
      remove() { if (node.parentNode) node.parentNode.removeChild(node); },
      addEventListener(t, h) { (node.listeners[t] = node.listeners[t] || []).push(h); },
      removeEventListener() {},
      setAttribute(k, v) { node.attrs[k] = String(v); },
      getAttribute(k) { return node.attrs[k] === undefined ? null : node.attrs[k]; },
      removeAttribute(k) { delete node.attrs[k]; },
      focus() { node.focusCount++; },
      blur() {},
      click() { return fire(node, 'click'); }, // app.js 的 click() 就是派发 click 事件
      showModal() { node.open = true; },
      close() { node.open = false; },
      scrollTo() {}, scrollBy() {},
      // 真 DOM 上每个元素都有它；模型下拉的键盘高亮靠它把当前项滚进视野（组 6 读的就是这条路径）。
      // 桩缺它 → paintModelMenuActive 在桩上抛，那是量具自己造出来的失败（陷阱 75）。
      scrollIntoView() {},
      getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }; },
      contains: () => false,
      closest(sel) { let p = node; while (p) { if (matchesSel(p, sel)) return p; p = p.parentNode; } return null; },
      querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        (function walk(n) { for (const c of n.children) { if (matchesSel(c, sel)) out.push(c); walk(c); } })(node);
        return out;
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
        // 近似：自己的文字 + 子节点文字（真实 DOM 也是这个形状）
        get: () => node._text + node.children.map((c) => c.textContent).join(''),
        set: (v) => { node._text = String(v); node.children.length = 0; },
      },
      innerText: { get: () => node._text + node.children.map((c) => c.textContent).join('') },
      // value 是 **DOMString**：真 DOM 上赋什么都会先 ToString —— `input.value = [{},{}]` 得到
      // '[object Object],[object Object]'，绝不会把数组留在 value 上。桩若不转，被测代码里的
      // `.value.trim()` 就会在桩上抛、而真窗口里不抛：量具自己造出一种不存在的失败，
      // 反过来也会让「输入框里到底是什么」这类断言失去意义（陷阱 75：量具自己会骗人）。
      value: {
        get: () => node._value,
        set: (v) => { node._value = String(v); },
      },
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
  const documentElement = makeNode('html');
  const document = {
    createElement: (t) => makeNode(t),
    createElementNS: (ns, t) => makeNode(t), // 空态启动画（greet-art）造 SVG 用；桩不分命名空间
    createTextNode: (t) => { const n = makeNode('#text'); n._text = String(t); return n; },
    // 只认 id 选择器：产品代码里那几处类选择器（如 $('.settings-body')）自己带 null 守卫
    querySelector: (sel) => (String(sel).trim().startsWith('#') ? nodeById(String(sel).trim().slice(1)) : null),
    querySelectorAll: () => [],
    getElementById: (id) => (byId.has(id) ? byId.get(id) : null),
    addEventListener(t, h) { (document.listeners[t] = document.listeners[t] || []).push(h); },
    listeners: {},
    body, documentElement,
    hasFocus: () => false,
    execCommand: () => true,
  };
  return { document, makeNode, fire, nodeById, matchesSel, parseShallow };
}

/* ======================= 沙箱 ======================= */

// 每个沙箱都留个引用：真 app.js 里「删一轮」会开一个 **10 秒的撤销窗口**（showUndoToast 的
// setTimeout(…, 10000)），测试跑完不收掉它，node 进程就会白等满 10 秒才退 —— 那样每次 npm test
// 都白等 10 秒，而且看 run-tests 的耗时表会以为「这个文件很重」。收尾统一 commitPendingDelete()。
const SANDBOXES = [];

function makeSandbox(apiImpl) {
  const dom = makeDom();
  const never = new Promise(() => {});
  const api = new Proxy({}, {
    get(t, prop) {
      if (prop === 'getState') return () => never; // boot 停在等状态的 await 上：本测试自己摆 state
      if (Object.prototype.hasOwnProperty.call(apiImpl, prop)) return apiImpl[prop];
      return () => undefined;
    },
  });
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
    ResizeObserver: class { constructor(cb) { this.cb = cb; } observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    setTimeout, clearTimeout, setInterval, clearInterval,
    marked: { parse: (s) => s, setOptions() {}, use() {} },
    DOMPurify: { sanitize: (s) => s },
    // 渲染前的表格修复层（2026-10-20）：真身原样注入，组 5 验「有内容没能显示时必须说话」
    TableRepair: require(path.join(__dirname, '..', 'src', 'renderer', 'table-repair.js')),
    ContextGuard: require(path.join(__dirname, '..', 'src', 'renderer', 'context-guard.js')), // app.js 的前置 <script>
    hljs: { highlight: () => ({ value: '' }), highlightElement() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { platform: 'win', clipboard: { writeText: async () => {} } },
    Image: class { constructor() { this.onload = null; this.onerror = null; } set src(v) { this._src = v; } get src() { return this._src || ''; } },
  };
  sandbox.SmoothPace = require(path.join(__dirname, '..', 'src', 'renderer', 'smooth-pace.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.TextBits = require(path.join(__dirname, '..', 'src', 'renderer', 'text-bits.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.RouteWire = require(path.join(__dirname, '..', 'src', 'renderer', 'route-wire.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.CtxMenu = require(path.join(__dirname, '..', 'src', 'renderer', 'ctx-menu.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.Feedback = require(path.join(__dirname, '..', 'src', 'renderer', 'feedback.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.DeleteUndo = require(path.join(__dirname, '..', 'src', 'renderer', 'delete-undo.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.SessionSearch = require(path.join(__dirname, '..', 'src', 'shared', 'session-search.js')); // sidebar 本地搜索判定真源（index.html 同序，2026-11-30 搜索下沉）
  sandbox.SanchoPricing = require(path.join(__dirname, '..', 'src', 'shared', 'pricing.js')); // 价目表键规则真源（index.html 同序）
  /* 模型服务**显示名**真源（2026-12）：名字由 Base URL 推 —— 模型钮上的服务商名 / 下拉分组标题 /
     底栏副信息 / 提示语都读它。不喂进去，本组那些「分组标题写的是谁」的断言就会量到回落口径
     （p.name），等于把这一批改动整个测空。 */
  sandbox.SanchoProviderNames = require(path.join(__dirname, '..', 'src', 'shared', 'provider-names.js'));
  /* 模型「能不能对话」那把尺（2026-12 模型下拉降噪）：app.js 的 isChatModelId 读 window.SanchoRouter。
     不喂进来，本组那条「非对话模型折起来」的断言就量到回落口径（一律当能对话）= 把改动测空。 */
  sandbox.SanchoRouter = require(path.join(__dirname, '..', 'src', 'shared', 'router.js'));
sandbox.Sidebar = require(path.join(__dirname, '..', 'src', 'renderer', 'sidebar.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.Composer = require(path.join(__dirname, '..', 'src', 'renderer', 'composer.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.ToolConfirm = require(path.join(__dirname, '..', 'src', 'renderer', 'tool-confirm.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.ScrollMap = require(path.join(__dirname, '..', 'src', 'renderer', 'scroll-map.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.MsgSearch = require(path.join(__dirname, '..', 'src', 'renderer', 'msg-search.js')); // app.js 的前置 <script>（index.html 同序，2026-12 会话内检索）
  sandbox.SettingsCore = require(path.join(__dirname, '..', 'src', 'renderer', 'settings-core.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.PrivacyUsage = require(path.join(__dirname, '..', 'src', 'renderer', 'privacy-usage.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'), ctx, { filename: 'app.js' });
  const made = { ctx, dom, api };
  SANDBOXES.push(made); // 收尾要把它们留下的定时器清掉（见文件末尾）
  return made;
}

const setState = (ctx, js) => vm.runInContext('state.' + js + ';', ctx);
// state / settings 都是 app.js 里的顶层 const（不挂到沙箱全局），读写都得在沙箱里跑
const BASE_SETTINGS = { theme: 'light', providers: [], activeProviderId: '', pricing: {} };
const setSettings = (ctx, obj) => vm.runInContext('state.settings = ' + JSON.stringify(obj) + ';', ctx);
const inCtx = (ctx, code) => vm.runInContext(code, ctx);

// bind() 里的分段控件会自检「按钮数 vs 允许值」：真界面上这些按钮写在 index.html 里，桩里没有 →
// 它会打三行 console.error。那是**桩的产物**（不补就白白给读报告的人一个假线索），先按真按钮补齐。
function prepSegs(dom) {
  const add = (id, values, attr) => {
    const seg = dom.nodeById(id);
    for (const v of values) {
      const b = dom.makeNode('span');
      b.className = 'seg-btn';
      b.dataset[attr] = v;
      seg.appendChild(b);
    }
  };
  add('theme-seg', ['light', 'dark', 'system'], 'themeOpt');
  add('startup-seg', ['new', 'last'], 'startupOpt');
  add('autoroute-seg', ['quality', 'balanced', 'cost'], 'opt');
}

/* 每条断言都从「真 renderSidebar / 真 bind / 真 openUsageDialog」的结果里读 —— 不 mock 被测函数本身 */

/* ======================= 组 0：桩自检（桩坏了会让后面的断言假绿） ======================= */
// 全部断言收在一个 async 函数里：node 24 见到「顶层 await + require」会拒绝判定模块格式
// （ERR_AMBIGUOUS_MODULE_SYNTAX），而这里必须 await 那几个 async 处理器（点击委托、看板）。
async function main() {
console.log('\n[组 0] DOM 桩自检：后面的断言靠这几样，先证明它们真能用');
{
  const d = makeDom();
  const row = d.makeNode('div');
  row.innerHTML = '<span class="pricing-model">gpt-4o</span><input type="number" data-field="input" value="10" /><button class="pricing-del">✕</button>';
  check('浅解析建出了节点，querySelector 找得到 .pricing-del', !!row.querySelector('.pricing-del'));
  check('属性选择器 [data-field="input"] 也找得到（价目表编辑器靠它读回填值）', !!row.querySelector('[data-field="input"]'));
  check('找不到时返回 null（不许拿「随便一个节点」冒充，否则 null 守卫的代码永远测不到）', row.querySelector('.not-here') === null);
  const wrap = d.makeNode('div'); wrap.className = 'msg-wrap'; wrap.dataset.mid = 'u2';
  const tools = d.makeNode('div'); tools.className = 'msg-tools';
  const btn = d.makeNode('button'); btn.className = 'tool-edit';
  wrap.appendChild(tools); tools.appendChild(btn);
  check("后代选择器 '.msg-tools button' 命中（编辑重发的委托分支全靠它）", d.matchesSel(btn, '.msg-tools button') === true);
  check("closest 沿父链上溯到 .msg-wrap，并带出 dataset.mid", btn.closest('.msg-wrap') === wrap && btn.closest('.msg-wrap').dataset.mid === 'u2');
  check('classList.contains/toggle 与 className 同源', (btn.classList.contains('tool-edit') === true) && (btn.className === 'tool-edit'));
  const numberish = d.makeNode('input');
  numberish.value = [{ type: 'text', text: 'a' }, { type: 'image_url' }];
  check('value 是 DOMString：赋数组也先 ToString（真 DOM 如此；不转的话桩会替产品造出一种抛错）',
    numberish.value === '[object Object],[object Object]', numberish.value);
  // append(…)：组 4 要读会话菜单，而 app.js 用 menu.append(a, b, c) 建它 ——
  // 桩少了这个方法，被测代码会在桩上抛（真窗口里不会）：量具自己造出的失败。
  const box = d.makeNode('div');
  box.append(d.makeNode('span'), d.makeNode('b'));
  check('append(…nodes) 与 appendChild 同源（顺序与 parentNode 都对）',
    box.children.length === 2 && box.children[0].tagName === 'SPAN' && box.children[1].tagName === 'B' &&
    box.children[1].parentNode === box, box.children.length);
  let fired = 0;
  btn.addEventListener('click', () => { fired++; });
  d.fire(btn, 'click');
  check('事件派发真的调到监听器', fired === 1);
}

/* ======================= 组 1：侧栏搜索（#session-search → renderSidebar） ======================= */
console.log('\n[组 1] 侧栏搜索：标题与**正文**都算、大小写不管、查不到就是空列表');
{
  const { ctx, dom } = makeSandbox({
    saveSessions: () => undefined,
    copyText: async () => ({ ok: true }),
  });
  setSettings(ctx, BASE_SETTINGS);
  setState(ctx, 'sessions = ' + JSON.stringify([
    { id: 's1', title: '红烧肉做法', updatedAt: 300, messages: [{ id: 'm1', role: 'user', content: '怎么做' }, { id: 'm2', role: 'assistant', content: '先把糖色炒出来' }] },
    { id: 's2', title: '重构计划', updatedAt: 200, messages: [{ id: 'm3', role: 'user', content: '看看 router 的测试' }] },
    { id: 's3', title: '旅行清单', updatedAt: 100, messages: [{ id: 'm4', role: 'user', content: [{ type: 'text', text: '多模态正文在这里' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] },
  ]));
  setState(ctx, 'activeId = "s2"');
  setState(ctx, 'draft = ' + JSON.stringify({ id: 'd1', title: '新对话', updatedAt: 999, messages: [] }));

  const search = () => dom.nodeById('session-search');
  const list = () => dom.nodeById('session-list');
  const shown = () => list().children.map((c) => c.dataset.sid);
  const render = (q) => { search().value = q; ctx.renderSidebar(); return shown(); };

  check('空查询 → 全都在：草稿排最前，其余按 updatedAt 降序', render('').join(',') === 'd1,s1,s2,s3', shown());
  check('**正文**命中（「糖色」只在消息里，不在标题里）—— 这一半最容易以为没做', render('糖色').join(',') === 's1', shown());
  check('标题命中', render('重构').join(',') === 's2', shown());
  check('大小写不管：输入大写 ROUTER 也命中正文里的 router', render('ROUTER').join(',') === 's2', shown());
  check('查询串前后带空格照样命中（trim）', render('  重构  ').join(',') === 's2', shown());
  check('草稿也在搜索范围内（搜「新对话」找得到它）', render('新对话').join(',') === 'd1', shown());
  check('**查不到 → 空列表**，绝不是「没过滤＝全部」（否则搜索失灵时看起来像搜到了）', render('压根不存在的词').length === 0, shown());
  let multiOk = true;
  try { render('多模态'); } catch (e) { multiOk = false; console.log('      抛了：' + e.message); }
  check('多模态消息（content 是数组）不会把整条侧栏渲染炸掉', multiOk);
  // 2026-09-22 修（这里原先留的是「【已知缺口】多模态正文搜不到」那条见证）：取词改成按 part 归一 ——
  //   content 是数组的那种消息（**带过图的用户消息**都长这样，见 userParts）也要能搜到里面的文字。
  //   旧写法 `typeof m.content === 'string' ? m.content : ''` 让它整条等于空串：用户搜自己带图那条里
  //   写过的字，一条都搜不出来，界面还不给任何提示（静默失败，陷阱 42 ①）。
  check('多模态消息里的文字也搜得到（content 是数组 ⇒ 按 part 取 text，不是整条当空串）',
    render('多模态').join(',') === 's3', shown());
  // 反向：不许用 `String(content)` / `JSON.stringify(content)` 糊过去 —— 那样数组会被拼成
  //   「[object Object],[object Object]」，搜「object」会命中每一个多模态会话（假命中比原缺口更坏：
  //   用户搜一个不相干的词，列表里冒出一堆，等于搜索在骗人）。
  check('数组里的非 text 部分不许带进取词（String(content) 那种糊法会让搜「object」命中一片）',
    render('object').length === 0, shown());

  // 高亮：草稿在时它才是「当前」，草稿一去就轮到 activeId 那条（判定顺序与 activeSessionId 一致）
  check('有草稿时活动高亮在草稿上（input 现在归草稿）',
    render('').length === 4 && list().children[0].classList.contains('active') === true &&
    list().children[1].classList.contains('active') === false);
  setState(ctx, 'draft = null');
  check('草稿没了 → 高亮落到 activeId 那条（s2）上，别的都不亮',
    render('').length === 3 &&
    list().children.find((c) => c.dataset.sid === 's2').classList.contains('active') === true &&
    list().children.find((c) => c.dataset.sid === 's1').classList.contains('active') === false);
  setState(ctx, 'draft = ' + JSON.stringify({ id: 'd1', title: '新对话', updatedAt: 999, messages: [] }));

  // 接线：搜索框的 input 事件必须真的驱动重渲染（只写判定、忘了绑事件 = 打字没有任何反应）
  prepSegs(dom); let boundOk = true;
  try { ctx.bind(); } catch (e) { boundOk = false; console.log('      bind() 抛了：' + e.message); }
  check('bind() 跑完没抛（启动绑定路径本身是干净的）', boundOk);
  check('搜索框上真的挂了监听（否则下面的「打字 → 列表变」不可能成立）',
    (search().listeners.input || []).length >= 1, Object.keys(search().listeners));
  search().value = '糖色';
  dom.fire(search(), 'input');
  check('往搜索框里打「糖色」→ 列表真的只剩那一条（判定与接线两头都在）', shown().join(',') === 's1', shown());
  search().value = '';
  dom.fire(search(), 'input');
  check('清空 → 又回到全部', shown().length === 4, shown());
}

/* ======================= 组 2：编辑重发（.tool-edit 的委托点击） ======================= */
console.log('\n[组 2] 编辑重发：内容回输入框 + 那一轮真删掉（且不许跟「删除这轮」串味）');
{
  const copied = [];
  const { ctx, dom } = makeSandbox({
    saveSessions: () => undefined,
    copyText: async (text) => { copied.push(text); return { ok: true }; },
  });
  setSettings(ctx, BASE_SETTINGS);
  const fixture = () => ({
    id: 's1', title: 'T', updatedAt: 1, messages: [
      { id: 'u1', role: 'user', content: '第一个问题', createdAt: 1 },
      { id: 'a1', role: 'assistant', content: '第一个回答', createdAt: 2 },
      { id: 'u2', role: 'user', content: '第二个问题', createdAt: 3 },
      { id: 'a2', role: 'assistant', content: '第二个回答', createdAt: 4 },
    ],
  });
  setState(ctx, 'sessions = ' + JSON.stringify([fixture()]));
  setState(ctx, 'activeId = "s1"');
  setState(ctx, 'draft = null');

  prepSegs(dom); let boundOk = true;
  try { ctx.bind(); } catch (e) { boundOk = false; console.log('      bind() 抛了：' + e.message); }
  check('bind() 跑完没抛', boundOk);
  const msgClicks = () => (dom.nodeById('messages').listeners.click || []);
  // 措辞订正：**每条消息上最多两颗**（用户 = 编辑 + 删除本轮；助手 = 复制 + 删除本轮），
  // 合起来才三种 —— 不是「三颗钮挂在同一条消息上」。
  check('#messages 上挂了 click 委托（消息工具条的三种钮全走它）', msgClicks().length >= 1);

  // 造一条真实的「.msg-wrap > .msg-tools > button.tool-edit」链，然后派发 click 到委托监听器上
  const clickTool = (cls, mid) => {
    const wrap = dom.makeNode('div'); wrap.className = 'msg-wrap'; wrap.dataset.mid = mid;
    const tools = dom.makeNode('div'); tools.className = 'msg-tools';
    const btn = dom.makeNode('button'); btn.className = cls;
    wrap.appendChild(tools); tools.appendChild(btn);
    return dom.fire(dom.nodeById('messages'), 'click', { target: btn, preventDefault() {}, stopPropagation() {} });
  };
  const ids = () => setState(ctx, 'sessions[0].messages').map((m) => m.id).join(',');

  await clickTool('tool-edit', 'u2');

  check('内容回到了输入框（用户能直接改了重发）', dom.nodeById('input').value === '第二个问题', dom.nodeById('input').value);
  check('**那一轮真的删掉了**（提问 + 它的回答一起走）', ids() === 'u1,a1', ids());
  check('前面的轮次一根汗毛没动', ids().startsWith('u1,a1'));
  check('输入框拿到了焦点（内容回来了但用户还要点一下才看得见，等于没回）', dom.nodeById('input').focusCount >= 1, dom.nodeById('input').focusCount);

  // 兄弟钮不许串味：删除这轮**只删不填**
  setState(ctx, 'sessions = ' + JSON.stringify([fixture()]));
  dom.nodeById('input').value = '用户自己打了一半的字';
  await clickTool('tool-del', 'u2');
  check('点「删除这轮」不往输入框里塞东西（串味会把用户打了一半的字冲掉）',
    dom.nodeById('input').value === '用户自己打了一半的字', dom.nodeById('input').value);
  check('「删除这轮」照样真删', ids() === 'u1,a1', ids());

  // 第三颗钮（复制）走的是另一支：点它必须去写剪贴板，且**不许**删东西
  setState(ctx, 'sessions = ' + JSON.stringify([fixture()]));
  await clickTool('tool-copy', 'a2');
  check('点「复制全文」把这条的内容交给剪贴板', copied[copied.length - 1] === '第二个回答', copied);
  check('复制不许顺手删轮次', ids() === 'u1,a1,u2,a2', ids());

  // 批次 30：这条路原先挂着「【已知缺口 · 留作见证】带图消息 → 输入框里两坨 [object Object]」的断言
  // （上面那条注释记着当时为什么不顺手修：图回不来，只修取词会从「坏得看得见」变成「坏得看不见」）。
  // 现在两件一起做了 —— 取词按 part 归一 **且** 图回填附件区，于是「编辑重发」是真整条重发。
  // 两种图片形态都要回得来：新格式 blobRef（普通会话）与老格式内联 dataUrl（临时会话 / 老库）。
  const REF30 = { hash: 'a'.repeat(64), ext: 'png' };
  setState(ctx, 'sessions = ' + JSON.stringify([{
    id: 's1', title: 'T', updatedAt: 1, messages: [
      { id: 'u1', role: 'user', content: [
        { type: 'text', text: '这张图里的配置' },
        { type: 'image_url', blobRef: REF30, name: 'a.png' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' }, name: 'b.png' },
      ] },
      { id: 'a1', role: 'assistant', content: '看见了' },
    ],
  }]));
  setState(ctx, 'attachments = []');
  await clickTool('tool-edit', 'u1');
  check('带图消息点「编辑重发」→ 输入框里是**文字**（不再是把数组塞进 value 的 [object Object]）',
    dom.nodeById('input').value === '这张图里的配置', dom.nodeById('input').value);
  const backAtts = setState(ctx, 'attachments');
  check('新格式（blobRef）那张回到了附件区，且引用原样（换个形状就等于换了张图）',
    backAtts.length === 2 && !!backAtts[0].ref && backAtts[0].ref.hash === REF30.hash && backAtts[0].name === 'a.png',
    backAtts.map((a) => a.name));
  check('老格式（内联 dataUrl）也带回 —— 不带的话它就成了「编辑一次丢一张」',
    backAtts[1].dataUrl === 'data:image/png;base64,AAAA' && backAtts[1].name === 'b.png', backAtts[1]);
  check('附件区真的重画了（收进 state 却不画 = 用户看不见那两张图，重发时才发现图没了）',
    dom.nodeById('attach-row').children.length >= 2 && dom.nodeById('attach-row').hidden === false,
    dom.nodeById('attach-row').children.length);
  check('那一轮照样删掉（「放回输入框」与「删掉这一轮」是一件事，缺一半就成了复制）', ids() === '', ids());
  // 纯文字那条路不许被图片逻辑带坏（没有 part 数组时 text 就是原文、附件一个都不加）
  setState(ctx, 'sessions = ' + JSON.stringify([{
    id: 's1', title: 'T', updatedAt: 1,
    messages: [{ id: 'u1', role: 'user', content: '只有文字' }, { id: 'a1', role: 'assistant', content: '好' }],
  }]));
  setState(ctx, 'attachments = []');
  await clickTool('tool-edit', 'u1');
  check('纯文字消息照旧：文字回填、附件区一个都不加',
    dom.nodeById('input').value === '只有文字' && setState(ctx, 'attachments').length === 0,
    [dom.nodeById('input').value, setState(ctx, 'attachments').length]);
}

/* ======================= 组 3：用量看板（openUsageDialog 渲染 + 入口接线） ======================= */
console.log('\n[组 3] 用量看板：最近 14 天 / 只列花了钱的 Top5 / 空态要说人话 / 点了真要弹');
{
  const day = (n, cost) => ['2026-09-' + String(n).padStart(2, '0'), { input: 1000 * n, output: 100 * n, cost }];
  const days = {};
  for (let n = 1; n <= 20; n++) { const [k, v] = day(n, n / 10); days[k] = v; }
  const bySession = {};
  // 6 个花了钱的 + 1 个零价：Top5 应当恰好 5 行、第一行最贵、零价那条不出现
  for (let i = 1; i <= 6; i++) bySession['s' + i] = { title: '会话' + i, input: 10, output: 5, cost: i, messages: 1 };
  bySession.zero = { title: '零价会话', input: 999, output: 999, cost: 0, messages: 2 };
  const stats = {
    byDay: days, bySession,
    totalInput: 1500000, totalOutput: 20000, totalCost: 12.345,
    pricing: { 'gpt-4o': { input: 10, output: 30, currency: 'CNY', note: '' } },
  };
  const { ctx, dom } = makeSandbox({ saveSessions: () => undefined, getUsageStats: async () => stats });
  setSettings(ctx, BASE_SETTINGS);

  await ctx.openUsageDialog();

  check('总额三格按 formatTokens 说话（1.50M / 20.0K / ¥12.35）',
    dom.nodeById('usage-total-input').textContent === '1.50M' &&
    dom.nodeById('usage-total-output').textContent === '20.0K' &&
    dom.nodeById('usage-total-cost').textContent === '¥12.35',
    [dom.nodeById('usage-total-input').textContent, dom.nodeById('usage-total-output').textContent, dom.nodeById('usage-total-cost').textContent]);
  const bars = dom.nodeById('usage-chart').querySelectorAll('.bar-col');
  check('20 天数据只画 14 根柱（看板要一眼看出最近在不在花钱，不是逐日台账）', bars.length === 14, bars.length);
  check('切的是**最近** 14 天（第一根是 09-07、最后一根是 09-20），不是最早那 14 天',
    bars.length === 14 && /09-07/.test(bars[0].attrs.title || '') && /09-20/.test(bars[13].attrs.title || ''),
    bars.map((b) => (b.attrs.title || '').slice(0, 10)));
  // 柱套柱（.bar-col > .bar）在浅桩里是平铺的兄弟：高度从**产品真产出的那段 HTML** 里按顺序读，
  // 数量与日期仍走结构断言（上面的 .bar-col）。
  const heights = [...dom.nodeById('usage-chart').innerHTML.matchAll(/height:(\d+)%/g)].map((m) => Number(m[1]));
  check('每根柱都有高度、且最高的那天是满刻度的 88%（0 高 = 一排看不见的柱子）',
    heights.length === 14 && heights.every((h) => h > 0 && h <= 100) && Math.max(...heights) === 88, heights);
  const top = dom.nodeById('usage-top').querySelectorAll('.top-row');
  check('Top5 恰好 5 行（7 个会话里有 6 个花了钱，也不许铺满）', top.length === 5, top.length);
  const topTitles = [...dom.nodeById('usage-top').innerHTML.matchAll(/top-title">([^<]*)</g)].map((m) => m[1]);
  check('按花费降序：第一行是 6 元的「会话6」，末尾是 2 元那条（顺序反了等于把最贵的藏起来）',
    topTitles.join(',') === '会话6,会话5,会话4,会话3,会话2', topTitles);
  // 2026-12「计量面板一点也不准」改口径：有账就列（tokens>0），零价不再整行藏掉 ——
  // 价目表没配的模型此前在看板上完全消失，用户看到的就是「我的千问数据一点也没在里面」。
  // 这里零价会话 tokens 最小，仍排在 5 个花钱会话之后（排序：花费降序 → tokens 降序）。
  check('零花费的会话沉底但不消失（账的存在性与计价是两件事）',
    /零价会话/.test(dom.nodeById('usage-top').innerHTML) === false, // Top5 被 5 个花钱会话占满，零价第 6 名截断
    dom.nodeById('usage-top').innerHTML.slice(0, 80));
  check('价目表编辑器 = 1 行模型 + 1 行「添加」（表里没有的模型按 0 元计，要给用户改的地方）',
    dom.nodeById('pricing-editor').children.length === 2, dom.nodeById('pricing-editor').children.length);
  check('弹窗真的 showModal 了（点了不弹 = 静默失败）', dom.nodeById('usage-dialog').open === true);

  // 入口接线：菜单上那颗「用量」钮必须指向同一个函数
  prepSegs(dom); let boundOk = true;
  try { ctx.bind(); } catch (e) { boundOk = false; console.log('      bind() 抛了：' + e.message); }
  check('bind() 跑完没抛', boundOk);
  check('「用量」入口上挂了监听', (dom.nodeById('open-usage').listeners.click || []).length >= 1);
  dom.nodeById('usage-dialog').open = false;
  dom.nodeById('open-usage').click();
  await new Promise((r) => setTimeout(r, 0));
  check('点「用量」→ 看板真的弹出来（同一份数字也真的填进去了）',
    dom.nodeById('usage-dialog').open === true && dom.nodeById('usage-total-input').textContent === '1.50M');

  // 空态：一条用量都没有时不许留一屏空白（用户会以为界面坏了）
  const empty = makeSandbox({ getUsageStats: async () => ({ byDay: {}, bySession: {}, totalInput: 0, totalOutput: 0, totalCost: 0, pricing: {} }), saveSessions: () => undefined });
  setSettings(empty.ctx, BASE_SETTINGS);
  await empty.ctx.openUsageDialog();
  check('没有任何用量 → 柱图上说「还没有用量记录」，不是空白',
    /还没有用量记录/.test(empty.dom.nodeById('usage-chart').innerHTML), empty.dom.nodeById('usage-chart').innerHTML.slice(0, 60));
  check('没有任何计价会话 → 列表上说明白「还没有用量记录」，不是空白',
    /还没有用量记录/.test(empty.dom.nodeById('usage-top').innerHTML), empty.dom.nodeById('usage-top').innerHTML.slice(0, 60));

  console.log('\n[组 3b] formatTokens 边界（看板上的数字全从它出来）');
  check('999 → 原样', ctx.formatTokens(999) === '999', ctx.formatTokens(999));
  check('1000 → 1.0K（到 K 就该换单位，不然一屏数字长得一样）', ctx.formatTokens(1000) === '1.0K', ctx.formatTokens(1000));
  check('1000000 → 1.00M', ctx.formatTokens(1000000) === '1.00M', ctx.formatTokens(1000000));
  check('0 / 负数不抛也不写出 NaN', ctx.formatTokens(0) === '0' && ctx.formatTokens(-5) === '-5', [ctx.formatTokens(0), ctx.formatTokens(-5)]);

  // 2026-12「计量面板一点也不准」改口径：不足 5 个花钱会话时，零价会话**必须补进来**
  // （旧实现只列 cost>0 —— 价目表没配的模型整行消失，用户看到的就是「我的千问数据不在里面」）。
  // 排序：花费降序 → tokens 降序；零价行费用栏写「未配价」而不是 ¥0.00（0 元与算不出是两件事）。
  const few = makeSandbox({
    saveSessions: () => undefined,
    getUsageStats: async () => ({
      byDay: { '2026-09-20': { input: 10, output: 5, cost: 1 } },
      bySession: {
        a: { title: '花过钱的', input: 10, output: 5, cost: 1, messages: 1 },
        b: { title: '也花过', input: 10, output: 5, cost: 0.5, messages: 1 },
        c: { title: '零价甲', input: 999, output: 999, cost: 0, messages: 1 },
        d: { title: '零价乙', input: 999, output: 999, cost: 0, messages: 1 },
        e: { title: '零价丙', input: 999, output: 999, cost: 0, messages: 1 },
      },
      totalInput: 10, totalOutput: 5, totalCost: 1.5, pricing: {},
    }),
  });
  setSettings(few.ctx, BASE_SETTINGS);
  await few.ctx.openUsageDialog();
  const fewRows = few.dom.nodeById('usage-top').querySelectorAll('.top-row');
  check('2 个花钱 + 3 个零价 → 5 行全列（零价沉底但不许消失）', fewRows.length === 5, fewRows.length);
  check('零价会话真的出现在表里（旧口径这里一个都没有 = 账被藏掉）', /零价甲/.test(few.dom.nodeById('usage-top').innerHTML) && /零价丙/.test(few.dom.nodeById('usage-top').innerHTML));
  check('零价行费用栏写「未配价」（不是 ¥0.00 —— 0 元与算不出是两件事）', /未配价/.test(few.dom.nodeById('usage-top').innerHTML));
  const fewTitles = [...few.dom.nodeById('usage-top').innerHTML.matchAll(/top-title">([^<]*)</g)].map((m) => m[1]);
  check('花钱的仍排最前（花费降序不被零价行搅乱）', fewTitles[0] === '花过钱的' && fewTitles[1] === '也花过', fewTitles);

  // 同步官方价按钮的**真接线**（2026-12「api.syncPricing is not a function」回归）：
  // privacy-usage 的 api 是 app.js configure 喂的**白名单包装**——只加 preload 不加包装那层，
  // 单测（直接 configure 假 api）全绿、真应用一点就炸。这条必须走真 app.js + bind() 点真按钮。
  const sync = makeSandbox({
    saveSessions: () => undefined,
    getUsageStats: async () => ({ byDay: {}, bySession: {}, totalInput: 0, totalOutput: 0, totalCost: 0, pricing: { 'qwen4-max': { input: 10, output: 30 } } }),
    syncPricing: async () => ({ ok: true, added: ['qwen4-max'], skipped: 2, total: 3 }),
  });
  setSettings(sync.ctx, BASE_SETTINGS);
  await sync.ctx.openUsageDialog();
  sync.ctx.bind();
  check('「同步官方价」按钮上挂了监听', (sync.dom.nodeById('sync-pricing').listeners.click || []).length >= 1);
  sync.dom.nodeById('sync-pricing').click();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  check('点「同步官方价」→ 走通全链（白名单包装里有 syncPricing，不再 is not a function）',
    /已补 1 个模型/.test(sync.dom.nodeById('pricing-status').textContent),
    sync.dom.nodeById('pricing-status').textContent);
  check('同步失败也要说话（ok:false → 状态行带原因，不静默）', await (async () => {
    const bad = makeSandbox({
      saveSessions: () => undefined,
      getUsageStats: async () => ({ byDay: {}, bySession: {}, totalInput: 0, totalOutput: 0, totalCost: 0, pricing: {} }),
      syncPricing: async () => ({ ok: false, error: '拉取官方定价页超时（20 秒）' }),
    });
    setSettings(bad.ctx, BASE_SETTINGS);
    await bad.ctx.openUsageDialog();
    bad.ctx.bind();
    bad.dom.nodeById('sync-pricing').click();
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    return /同步失败：.*超时/.test(bad.dom.nodeById('pricing-status').textContent);
  })());
}

/* ======================= 组 4：会话置顶 + 每会话系统提示词（批次 30） ======================= */
console.log('\n[组 4] 会话置顶（排序/菜单/徽标）与每会话系统提示词（拼接口径/对话框/徽标）');
{
  const { ctx, dom } = makeSandbox({ saveSessions: () => undefined });
  setSettings(ctx, Object.assign({}, BASE_SETTINGS, { systemPrompt: '你是审稿人' }));
  setState(ctx, 'sessions = ' + JSON.stringify([
    { id: 's1', title: '最近的', updatedAt: 300, messages: [] },
    { id: 's2', title: '早但置顶', updatedAt: 200, pinned: true, messages: [] },
    { id: 's3', title: '最旧', updatedAt: 100, messages: [] },
  ]));
  setState(ctx, 'draft = null');
  const list = () => dom.nodeById('session-list');
  const shown = () => list().children.map((c) => c.dataset.sid);
  const itemOf = (sid) => list().children.find((c) => c.dataset.sid === sid);
  const sessOf = (sid) => inCtx(ctx, 'state.sessions.find((s) => s.id === ' + JSON.stringify(sid) + ')');
  const menuOf = (sid) => {
    ctx.showSessionMenu(dom.makeNode('button'), sessOf(sid));
    const menu = dom.document.body.children[dom.document.body.children.length - 1]; // 新菜单总是最后 append 的那个
    return { menu, texts: menu.children.map((c) => c.textContent) };
  };

  ctx.renderSidebar();
  check('置顶的排在整批前面（哪怕它 updatedAt 更旧）', shown().join(',') === 's2,s1,s3', shown());
  check('置顶条目标了 .pinned 与「置顶」徽标（用户得看得出它为什么在最上面）',
    itemOf('s2').classList.contains('pinned') === true &&
    itemOf('s2').children.some((c) => c.classList.contains('pin-badge') && c.textContent === '置顶') === true,
    itemOf('s2').children.map((c) => c.textContent));
  check('没置顶的没这枚徽标', itemOf('s1').children.some((c) => c.classList.contains('pin-badge')) === false);
  check('置顶不改「非置顶那几条之间」的顺序（仍按 updatedAt 降序）',
    shown().indexOf('s1') < shown().indexOf('s3'), shown());

  const m1 = menuOf('s1');
  check('未置顶的会话，菜单那颗钮写「置顶」', m1.texts.indexOf('置顶') >= 0, m1.texts);
  dom.fire(m1.menu.children.find((c) => c.textContent === '置顶'), 'click');
  check('点「置顶」→ 标记真落在会话对象上', sessOf('s1').pinned === true);
  check('点完当场重排（不用等下一次渲染）', shown().join(',') === 's1,s2,s3', shown());
  const m2 = menuOf('s1');
  const unpin = m2.menu.children.find((c) => c.textContent === '取消置顶');
  check('已置顶的会话，按钮翻成「取消置顶」（文案不跟状态走 = 用户不知道点下去是加还是减）', !!unpin, m2.texts);
  dom.fire(unpin, 'click');
  check('点「取消置顶」→ 回到按 updatedAt（它仍是 300，所以还在 s2 后面）',
    sessOf('s1').pinned === false && shown().join(',') === 's2,s1,s3', shown());
  check('菜单里有「系统提示词…」入口', menuOf('s1').texts.indexOf('系统提示词…') >= 0, menuOf('s1').texts);

  // ---- 每会话系统提示词 ----
  const dlgOf = () => dom.document.body.children.find((c) => c.attrs.id === 'prompt-dialog');
  ctx.openPromptDialog(sessOf('s2'));
  const dlg = dlgOf();
  check('对话框开出来了（点了没反应 = 静默失败）', !!dlg && dlg.open === true, !!dlg);
  check('框里写明「全局那份会拼在前面」（用户得知道自己写的东西追加在什么后面）',
    /全局提示词（\d+ 字）会拼在这一段前面/.test(dlg.innerHTML), dlg.innerHTML.slice(0, 120));
  check('输入框预填当前值（没设过就是空的）', dlg.querySelector('.prompt-text').value === '', dlg.querySelector('.prompt-text').value);
  dlg.querySelector('.prompt-text').value = '  只说结论  ';
  dom.fire(dlg.querySelector('.prompt-save'), 'click');
  check('保存 → 落在会话对象上，且去掉首尾空白', sessOf('s2').systemPrompt === '只说结论', sessOf('s2').systemPrompt);
  check('保存后对话框关掉并移除（不移除的话它也留着一份旧值）', dlgOf() === undefined && dlg.open === false);
  check('侧栏出现「提示词」徽标', itemOf('s2').children.some((c) => c.classList.contains('prompt-badge')) === true);
  ctx.openPromptDialog(sessOf('s2'));
  check('再开一次时预填刚保存的值', dlgOf().querySelector('.prompt-text').value === '只说结论', dlgOf().querySelector('.prompt-text').value);
  dom.fire(dlgOf().querySelector('.prompt-clear'), 'click');
  check('「清除」= 回到只用全局（字段整个删掉，不在库里留空串）',
    sessOf('s2').systemPrompt === undefined && !('systemPrompt' in sessOf('s2')));
  check('清除后徽标也消失', itemOf('s2').children.some((c) => c.classList.contains('prompt-badge')) === false);

  // 拼接口径（唯一出口）：三档都要对，且不许凭空多出空行
  check('全局 + 空行 + 本会话',
    ctx.effectiveSystemPrompt({ systemPrompt: '本任务要求' }) === '你是审稿人\n\n本任务要求',
    ctx.effectiveSystemPrompt({ systemPrompt: '本任务要求' }));
  check('只有全局那份 → 原样（不留尾巴空行）', ctx.effectiveSystemPrompt({}) === '你是审稿人', ctx.effectiveSystemPrompt({}));
  setSettings(ctx, Object.assign({}, BASE_SETTINGS, { systemPrompt: '' }));
  check('全局为空 → 本会话那份就是全部', ctx.effectiveSystemPrompt({ systemPrompt: 'P' }) === 'P');
  // 全局为空时，框里那句话得换成另一种说法（两种情况都不能含糊）—— 读的还是产品写出的那段 HTML：
  // 浅桩不留文本节点，所以断言落在 innerHTML 上（与组 3 读柱子高度同一手法）。
  ctx.openPromptDialog(sessOf('s3'));
  check('全局为空时那句话换成「这一段就是本会话的全部提示词」',
    /全局提示词是空的/.test(dlgOf().innerHTML), dlgOf().innerHTML.slice(0, 140));
  dom.fire(dlgOf().querySelector('.prompt-cancel'), 'click');
  check('「取消」不写任何东西、也不留框（点错了不该留下痕迹）',
    sessOf('s3').systemPrompt === undefined && dlgOf() === undefined);
  check('两份都空 → undefined（请求里干脆不带这个字段，与升级前一致）',
    ctx.effectiveSystemPrompt({}) === undefined, ctx.effectiveSystemPrompt({}));
}

/* ======================= 组 5：表格渲染前的修复与「有内容没显示就说出来」（2026-10-20） ======================= */
console.log('\n[组 5] 表格：坏表要救回来，救不回来的部分必须在界面上说出来');
{
  /* 这一组补的是前一轮的缺口：修表格那层已经落地（test-table-repair.js 16 条），但**用户看不见**
     —— 警告只进了 console 和 data 属性。丢列在界面上的样子只是「一张少了一列的卡片」，
     比整表塌成 <p> 更难发现，所以必须有一条可见提示。这里验的是**接线**（真的画出节点），
     判定本身归 test-table-repair.js。 */
  const { ctx, dom } = makeSandbox({});
  const render = (text) => {
    const el = dom.makeNode('div');
    ctx.renderMarkdown(el, text);
    return el;
  };
  const badExtra = '| 资产编号 | 使用人 |\n| --- | --- |\n| A-1 | 张三 | 3F |';
  const badNoDelim = '| 资产编号 | 使用人 | 存放地点 |\n| A-1 | 张三 | 3F |\n| A-2 | 李四 | 2F |';
  const good = '| 资产编号 | 使用人 |\n| --- | --- |\n| A-1 | 张三 |';

  check('renderMarkdown 在桩里跑得通（否则下面几条是空心的）', typeof ctx.renderMarkdown === 'function');

  const e1 = render(badExtra);
  const note1 = e1.querySelector('.md-warn');
  check('行比表头多一格 → 界面上多出一条 .md-warn（不再只写 console）', !!note1);
  check('提示里点名「多出来的内容没能显示」+ 说明原文还在',
    !!note1 && /2 行|1 行/.test(note1.textContent) && /没能显示/.test(note1.textContent) && /原文里还在/.test(note1.textContent),
    note1 && note1.textContent);
  check('提示不夸大成「表格坏了/没了」（表其实还在，只是少格子）',
    !!note1 && !/塌|消失|失败/.test(note1.textContent), note1 && note1.textContent);
  check('同时挂 data-table-warn 供排查（kind@行号）',
    /extra-cells@3/.test(e1.dataset.tableWarn || ''), e1.dataset.tableWarn);

  const e2 = render(badNoDelim);
  check('少分隔行 → 自动补上（救回来），且**不**弹提示（表已经完整，提示只会是噪音）',
    !e2.querySelector('.md-warn') && !e2.dataset.tableWarn, e2.dataset.tableWarn);

  const e3 = render(good);
  check('好表 → 没有提示节点、也没有 data-table-warn',
    !e3.querySelector('.md-warn') && e3.dataset.tableWarn === undefined, e3.dataset.tableWarn);

  // 流式每帧都会重渲染同一个容器：提示不许越叠越多，也不许该消失时留着
  const e4 = dom.makeNode('div');
  ctx.renderMarkdown(e4, badExtra);
  ctx.renderMarkdown(e4, badExtra);
  check('同一容器连渲染两次（流式每帧都调）→ 仍然只有一条提示', e4.querySelectorAll('.md-warn').length === 1,
    e4.querySelectorAll('.md-warn').length);
  ctx.renderMarkdown(e4, good);
  check('同一容器从坏表改成好表 → 提示消失（不留上一帧的残影）',
    !e4.querySelector('.md-warn') && e4.dataset.tableWarn === undefined, e4.dataset.tableWarn);
}

/* ======================= 组 6：会话级服务商绑定 + 模型下拉按服务商分组 =======================
   这一组的坏法同样是**静默**的：绑定存不住 / 存住了但发送时还读全局 / 读到了 B 家却拿 A 家的
   模型名去发 —— 三种都表现为「界面看着绑了，包发去了别处」。所以断言落在三处：
   ① 取值链（send() 那一刻真正读的东西：sessionProvider / sessionModel）；
   ② 模型下拉的分组与「选一只模型 = 选定这一家」这个唯一写入口（同名模型分属两家也不许混）；
   ③ 常驻可见的凭据（模型钮上的服务商名 + 菜单底栏副信息）—— 只有 hover 才能看见 = 又回到分不清。 */
console.log('\n[组 6] 会话级服务商绑定：绑定优先 / 不绑回落全局 / 指向已删也回落 / 模型不串号 / 下拉按服务商分组 / 钮上常驻服务商名');
{
  // saveSettings 是给「删接口」那半组的：persistProviderChanges 会 api.saveSettings(...).then(...)，
  // 桩缺它就是一个 undefined.then 的 TypeError（桩自己造出来的失败，不是产品的问题）
  const { ctx, dom } = makeSandbox({
    saveOneSession: () => true,
    saveSessions: () => undefined,
    saveSettings: async () => ({ ok: true }),
  });
  /* ⚠ 夹具里的 name('A家'/'B家') **不再决定界面上显示什么**（2026-12 用户拍板「模型服务的名称不要
     给用户自己输了」）：显示名由 Base URL 推 —— a.example / b.example（src/shared/provider-names.js）。
     name 字段只是老库里那个遗留字段（原样留着、不再有显示消费方），所以下面所有断言量的都是
     「推导出来的那个名字」，而不是夹具里写的 A家/B家。 */
  const PROVS = [
    { id: 'pa', name: 'A家', baseUrl: 'https://a.example/v1', apiKey: 'sk-a', model: 'a-model', protocol: 'openai' },
    { id: 'pb', name: 'B家', baseUrl: 'https://b.example/v1', apiKey: 'sk-b', model: 'b-model', protocol: 'openai' },
  ];
  setSettings(ctx, Object.assign({}, BASE_SETTINGS, { providers: PROVS, activeProviderId: 'pa', model: 'a-model' }));
  setState(ctx, 'sessions = ' + JSON.stringify([
    { id: 's1', title: '跟随全局', updatedAt: 300, messages: [] },
    { id: 's2', title: '绑了 B 家', updatedAt: 200, providerId: 'pb', messages: [] },
  ]));
  // 注意：setState 只给**一句**加 state. 前缀 —— 两句要写成 inCtx（写成 setState(…'draft = null; activeId = …')
  // 的话第二句会赋成沙箱全局变量，state.activeId 仍是 undefined，本组的模型签断言就会假红）
  inCtx(ctx, 'state.draft = null; state.activeId = "s1";');
  const sessOf = (sid) => inCtx(ctx, 'state.sessions.find((s) => s.id === ' + JSON.stringify(sid) + ')');

  // ---- 取值链：发送那一刻读的就是这三只手 ----
  check('没绑 → boundProvider 为 null（模型钮上写的是全局激活那一家，不另挂一段绑定文案）',
    inCtx(ctx, 'boundProvider(state.sessions[0])') === null);
  check('没绑 → 落回全局激活项', inCtx(ctx, 'sessionProvider(state.sessions[0]).id') === 'pa');
  check('没绑 → 模型就是全局那份', inCtx(ctx, 'sessionModel(state.sessions[0])') === 'a-model');
  check('绑了 B 家 → 取 B 家（不看全局激活项是谁）', inCtx(ctx, 'sessionProvider(state.sessions[1]).id') === 'pb');
  check('绑了 B 家 → 模型取 B 自己那份（拿 A 的模型名去发 B = 400 或静默换模型）',
    inCtx(ctx, 'sessionModel(state.sessions[1])') === 'b-model', inCtx(ctx, 'sessionModel(state.sessions[1])'));
  check('绑了 B 家 → boundProvider 报的就是 B 家', inCtx(ctx, 'boundProvider(state.sessions[1]).name') === 'B家');

  // 指向已删接口：回落全局（方向安全 —— 不发给一家不存在的接口，也不发给别的用户没看见的那家）
  setState(ctx, 'sessions[1].providerId = "p-deleted"');
  check('绑定指向已删接口 → boundProvider 为 null', inCtx(ctx, 'boundProvider(state.sessions[1])') === null);
  check('绑定指向已删接口 → 回落全局激活项', inCtx(ctx, 'sessionProvider(state.sessions[1]).id') === 'pa');
  check('绑定指向已删接口 → 模型也一起回落（不留下悬空的 b-model）',
    inCtx(ctx, 'sessionModel(state.sessions[1])') === 'a-model', inCtx(ctx, 'sessionModel(state.sessions[1])'));
  setState(ctx, 'sessions[1].providerId = "pb"');

  // ---- 会话菜单里**不再**有「接口」那一组（2026-12 用户拍板撤掉：选模型即选定服务商，入口只留一个）----
  const menuOf = (sid) => {
    ctx.showSessionMenu(dom.makeNode('button'), sessOf(sid));
    const menu = dom.document.body.children[dom.document.body.children.length - 1]; // 新菜单总是最后 append 的那个
    return { menu, texts: menu.children.map((c) => c.textContent) };
  };
  const m1 = menuOf('s1');
  check('会话菜单里没有「接口」小节，也没有「跟随全局（某家）」这一项（那一组整组撤掉了）',
    m1.texts.indexOf('接口') < 0 && !m1.texts.some((t) => /跟随全局/.test(t)), m1.texts);
  check('会话菜单里也不再拿服务商名当菜单项（「发给哪一家」只剩模型下拉一个入口）',
    m1.texts.indexOf('a.example') < 0 && m1.texts.indexOf('b.example') < 0, m1.texts);

  /* ---- 模型下拉：按服务商分组（组标题 = 服务商全称），选一只模型 = 同时选定它属于哪一家 ----
     这是「同名不同货」的正解：deepseek-v3 在两家都有，光列模型名分不清发给谁 / 花的谁的钱。 */
  setState(ctx, 'providerModels = ' + JSON.stringify({ pa: ['a-model'], pb: ['b-model'] }));
  const menuNodes = () => {
    inCtx(ctx, 'renderModelMenuList()');
    return dom.nodeById('model-menu-list').children;
  };
  const heads = menuNodes().filter((n) => n.className === 'pick-group');
  check('两家服务商 → 两个分组标题，各写自家显示名（由 Base URL 推：a.example / b.example）',
    heads.map((n) => n.textContent).join('|') === 'a.example|b.example', heads.map((n) => n.textContent));
  check('分组标题是不可点的小字（div 不是 button —— 它只是限定词，不是菜单项）',
    heads.every((n) => n.tagName === 'DIV'), heads.map((n) => n.tagName));
  const itemsOf = () => menuNodes().filter((n) => n.tagName === 'BUTTON');
  const items = itemsOf();
  check('每只模型都带着自己那一家的 pid（选了才知道往哪一家落）',
    items.length === 2 && items[0].dataset.pid === 'pa' && items[1].dataset.pid === 'pb',
    items.map((b) => b.dataset.pid));
  check('当前该用的那一只打勾：会话 s1 跟随全局 → a.example 的 a-model',
    items[0].classList.contains('selected') && !items[1].classList.contains('selected'),
    items.map((b) => b.dataset.id + ':' + b.classList.contains('selected')));

  // 同名模型分属两家：两条选项、各带各的 pid、选中只勾当前的这一家（不能两家都勾）
  setSettings(ctx, Object.assign({}, BASE_SETTINGS, {
    providers: [
      Object.assign({}, PROVS[0], { model: 'deepseek-v3' }),
      Object.assign({}, PROVS[1], { model: 'deepseek-v3' }),
    ],
    activeProviderId: 'pa', model: 'deepseek-v3',
  }));
  setState(ctx, 'providerModels = ' + JSON.stringify({ pa: ['deepseek-v3'], pb: ['deepseek-v3'] }));
  const same = itemsOf();
  check('两家的同名模型各占一条（pid 不同 → 不会互相顶掉）',
    same.length === 2 && same[0].dataset.id === same[1].dataset.id && same[0].dataset.pid !== same[1].dataset.pid,
    same.map((b) => b.dataset.pid + '/' + b.dataset.id));
  check('aria-label 里带着服务商显示名 + 完整 id（读屏与悬停都分得清是哪一家）',
    /a\.example · deepseek-v3/.test(same[0].getAttribute('aria-label')) &&
    /b\.example · deepseek-v3/.test(same[1].getAttribute('aria-label')),
    same.map((b) => b.getAttribute('aria-label')));
  check('同名两只里只有当前那一家打勾（两家都勾 = 告诉用户「两家都行」）',
    same[0].classList.contains('selected') && !same[1].classList.contains('selected'),
    same.map((b) => b.classList.contains('selected')));
  // 底栏副信息：真正区分同名模型的是「谁家 + 哪个 id」（单价/上下文另说，无价目表时不编造）
  inCtx(ctx, 'modelMenuFoot(state.settings.providers[1], "deepseek-v3")');
  const foot = dom.nodeById('model-menu-foot').textContent;
  check('底栏副信息写明「服务商 · 完整 id」', /b\.example · deepseek-v3/.test(foot), foot);
  check('价目表里没有它 → 照实说，不凭空编一个价（估高估低都是错账）',
    /价目表里没有/.test(foot), foot);

  // ---- 点一下某只模型：模型记在这一家头上，会话绑定随之写回（唯一写入口）----
  setSettings(ctx, Object.assign({}, BASE_SETTINGS, { providers: PROVS, activeProviderId: 'pa', model: 'a-model' }));
  setState(ctx, 'providerModels = ' + JSON.stringify({ pa: ['a-model'], pb: ['b-model'] }));
  await dom.fire(itemsOf()[1], 'click');
  check('点 b.example 的模型 → 模型记在它自己头上（各自记住，切走再回来不串号）',
    inCtx(ctx, 'state.settings.providers[1].model') === 'b-model', inCtx(ctx, 'state.settings.providers[1].model'));
  check('点 b.example 的模型 → 这条会话钉死 B 家（providerId 落在会话对象上，发送就读它）',
    sessOf('s1').providerId === 'pb', sessOf('s1').providerId);
  check('选的不是全局激活那一家 → **不动**全局 settings.model（全局是 a.example 的账）',
    inCtx(ctx, 'state.settings.model') === 'a-model', inCtx(ctx, 'state.settings.model'));
  const pill = dom.nodeById('composer-model');
  check('模型钮上常驻服务商名（不点开也看得出「这条发给谁」）',
    /model-provider/.test(pill.innerHTML) && /b\.example/.test(pill.innerHTML), pill.innerHTML);
  // 选回全局激活那一家：等同收回绑定（老会话零迁移、行为与旧版一致），全局 model 跟着变
  await inCtx(ctx, 'pickModel("a-model", "pa")');
  check('选回全局激活那一家 → 会话绑定整个删掉（不在库里留空串，与「清除提示词」同一纪律）',
    sessOf('s1').providerId === undefined && !('providerId' in sessOf('s1')), sessOf('s1').providerId);
  check('选回全局激活那一家 → 全局 settings.model 跟着同步', inCtx(ctx, 'state.settings.model') === 'a-model');
  check('模型钮上的服务商名换成回落后的那一家（不留上一帧的残影）',
    /model-provider/.test(dom.nodeById('composer-model').innerHTML) &&
    /a\.example/.test(dom.nodeById('composer-model').innerHTML), dom.nodeById('composer-model').innerHTML);

  // 只有一个服务商：钮上不摆服务商名（没得选的东西不加噪音），下拉也只剩一节
  setSettings(ctx, Object.assign({}, BASE_SETTINGS, { providers: [PROVS[0]], activeProviderId: 'pa', model: 'a-model' }));
  inCtx(ctx, 'updateComposerModel()');
  check('只有一个服务商 → 模型钮上不写服务商名（没得选就没歧义）',
    !/model-provider/.test(dom.nodeById('composer-model').innerHTML), dom.nodeById('composer-model').innerHTML);
  check('只有一个服务商（且没绑）→ 会话照旧用那唯一一家', inCtx(ctx, 'sessionProvider(state.sessions[0]).id') === 'pa');

  /* ---- 模型下拉降噪（2026-12 用户报障「千问的模型太多了，这里我要翻一大半才能找到我要的模型」）----
     三条：① 最近用过置顶 ② 非对话模型折到组末尾一行 ③ 过滤框有字就不看折叠。
     百炼一家的 /models 就是**几百只**（千问全系 + 万相图像/视频 + 语音 + 向量 + 它代卖的第三方），
     按字母序一铺，能用的那几只被埋在最底下 —— 所以这里的夹具照真形状摆。 */
  const BAILIAN = {
    id: 'pbl', name: '百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: 'sk-x', model: 'qwen3-max', protocol: 'openai',
  };
  const setBailian = (extra) => setSettings(ctx, Object.assign({}, BASE_SETTINGS, {
    providers: [Object.assign({}, BAILIAN, (extra && extra.prov) || {})],
    activeProviderId: 'pbl', model: (extra && extra.model) || 'qwen3-max',
  }, (extra && extra.top) || {}));
  setBailian();
  setState(ctx, 'providerModels = ' + JSON.stringify({
    pbl: ['qwen3-max', 'text-embedding-v4', 'wan2.7-image', 'z-image-turbo'],
  }));
  inCtx(ctx, 'state.draft = null; state.activeId = "s1";');
  const headsOf = () => menuNodes().filter((n) => n.className === 'pick-group').map((n) => n.textContent);
  // 只数**菜单项**（.mini-item）：折叠行也是个 <button>，但它不是菜单项（dataset.id 是 undefined），
  // 数进来会多出一个 null —— 那会把「折叠行不进 modelMenuItems」这条断言测反。
  const namesOf = () => itemsOf().filter((b) => /\bmini-item\b/.test(' ' + b.className + ' ')).map((b) => b.dataset.id);
  const moreRow = () => menuNodes().find((n) => /\bpick-more\b/.test(' ' + n.className + ' ')) || null;

  check('非对话模型不进主列表：主列表只剩能对话的那只（向量/图像那三只没占一行）',
    namesOf().join('|') === 'qwen3-max', namesOf());
  const more = moreRow();
  check('组末尾留一行折叠项，写明还剩几只（要点开就在，不是删掉）',
    !!more && /还有 3 只非对话模型/.test(more.textContent) && /点开/.test(more.textContent),
    more && more.textContent);
  check('折叠行**不是菜单项**：不进 modelMenuItems（↑↓ 键盘不落在它上面，Enter 也不会误选）',
    inCtx(ctx, 'modelMenuItems.length') === 1, inCtx(ctx, 'modelMenuItems.length'));

  let stopped = false;
  await dom.fire(more, 'click', {
    type: 'click', target: more, preventDefault() {}, stopPropagation() { stopped = true; },
  });
  check('点折叠行 → 那三只逐条列出来', namesOf().length === 4 && namesOf().indexOf('wan2.7-image') >= 0, namesOf());
  check('点折叠行要 stopPropagation（否则 document 那层「点空白关菜单」会把刚展开的菜单关掉 —— 这一下会重画整份列表，点击目标已经不在树上了）',
    stopped);
  const more2 = moreRow();
  check('展开后那一行改成「收起」（同一颗钮来回切，不另开一个入口）',
    !!more2 && /收起这 3 只非对话模型/.test(more2.textContent), more2 && more2.textContent);
  await dom.fire(more2, 'click', { type: 'click', target: more2, preventDefault() {}, stopPropagation() {} });
  check('再点一下收回折叠', namesOf().join('|') === 'qwen3-max', namesOf());

  // ③ 过滤框一有字就不看折叠（那时候用户是在找东西，不该再多点一次）
  dom.nodeById('model-menu-filter').value = 'wan';
  check('过滤框打「wan」→ 命中的非对话模型照列，且不留折叠行（不用先点开）',
    namesOf().join('|') === 'wan2.7-image' && !moreRow(), namesOf());
  dom.nodeById('model-menu-filter').value = '';
  check('过滤框清空 → 回到折叠状态（过滤那一下摊开不留痕）',
    namesOf().join('|') === 'qwen3-max' && !!moreRow(), namesOf());

  // 正在用的那只哪怕是非对话模型也不许藏（否则钮上写着 embedding、列表里却找不到它）
  // 模型记在**服务商自己头上**（sessionModel 只认 p.model，不回退全局 settings.model）→ 两处都摆上
  setBailian({ model: 'text-embedding-v4', prov: { model: 'text-embedding-v4' } });
  const keptSel = namesOf();
  check('当前选中的非对话模型仍留在主列表（正在用的东西不许被折叠藏起来）',
    keptSel.indexOf('text-embedding-v4') >= 0 && keptSel.indexOf('qwen3-max') >= 0, keptSel);

  // ① 最近用过置顶
  setBailian();
  await inCtx(ctx, 'pickModel("qwen3-max", "pbl")');
  await inCtx(ctx, 'pickModel("qwen3-max", "pbl")'); // 再选一次：同一只不许记两条
  check('选过一只 → 记进 settings.recentModels（随 settings 一起落盘，老库没这字段 = 空数组）',
    JSON.stringify(inCtx(ctx, 'state.settings.recentModels')) === JSON.stringify([{ pid: 'pbl', id: 'qwen3-max' }]),
    inCtx(ctx, 'state.settings.recentModels'));
  const heads2 = headsOf();
  check('再开菜单 → 最上面第一段就是「最近用过」（不用翻）', heads2[0] === '最近用过', heads2);
  const recentBtn = itemsOf()[0];
  check('「最近用过」里那条自己挂着服务商名（那一段没有分组标题压着，同名不同家要分得清）',
    /阿里云百炼/.test(recentBtn.innerHTML), recentBtn.innerHTML);
  check('同一只模型排两次：置顶区一次 + 它自己那一组里一次（选中态两边都亮，不是二选一）',
    namesOf().filter((x) => x === 'qwen3-max').length === 2 &&
    itemsOf().filter((b) => b.classList.contains('selected')).length === 2, namesOf());

  // 记录里的那只被删了/换了服务商 → 静默不列（不留悬空项，连标题也不留）
  setBailian({ top: { recentModels: [{ pid: 'p-gone', id: 'gone-model' }, { pid: 'pbl', id: 'no-such-model' }] } });
  check('最近用过的条目在服务商/清单里找不到了 → 静默不列（连「最近用过」那一节标题都不留）',
    headsOf().indexOf('最近用过') < 0, headsOf());
  // 封顶 5 条、最近的在最前
  inCtx(ctx, 'for (let i = 0; i < 8; i++) noteRecentModel("pbl", "m" + i)');
  const rec = inCtx(ctx, 'state.settings.recentModels');
  check('最近用过封顶 5 条，最近的在最前',
    rec.length === 5 && rec[0].id === 'm7' && rec[4].id === 'm3', rec.map((r) => r.id));

  /* ---- 删接口：绑着它的会话要报数（回落方向安全，但「发给谁」被改了不能静默） ----
     这里两半都要钉：一半是「有绑定 → 必须说话」（否则用户只会发现回复换了家/换了模型）；
     另一半是「没绑定 → 不许喊狼来了」（一条空提示和一条假提示同样坏）。 */
  // ⚠ bind() 是真 boot 里 await getState() **之后**才跑的，而桩的 getState 永不返回 ⇒
  // 不手动绑这一次，#del-provider 上根本没有监听器，点下去什么都不发生（那两条断言就会
  // 变成「测了个空」——本组第一次就是这么红的，三条全红正是它暴露出来的）。
  let delBindOk = true;
  try { ctx.bind(); } catch (e) { delBindOk = false; console.log('      bind() 抛了：' + e.message); }
  check('bind() 跑完没抛（删接口这条路要先真的挂上监听器）', delBindOk);
  setSettings(ctx, Object.assign({}, BASE_SETTINGS, { providers: PROVS, activeProviderId: 'pb', model: 'b-model' }));
  setState(ctx, 'sessions = ' + JSON.stringify([
    { id: 's1', title: '跟随全局', updatedAt: 300, messages: [] },
    { id: 's2', title: '绑了 B 家', updatedAt: 200, providerId: 'pb', messages: [] },
    { id: 's3', title: '也绑了 B 家', updatedAt: 100, providerId: 'pb', messages: [] },
  ]));
  const toastEl = dom.nodeById('toast');
  toastEl.textContent = '';
  await dom.fire(dom.nodeById('del-provider'), 'click');
  check('删掉「b.example」→ toast 报出受影响的会话数（2 个绑着它）与后果（已回落跟随全局）',
    /b\.example/.test(toastEl.textContent) && /2 个会话/.test(toastEl.textContent) && /回落/.test(toastEl.textContent),
    toastEl.textContent);
  check('删掉「b.example」→ 模型服务真没了、激活项落到剩下那家',
    inCtx(ctx, 'state.settings.providers.length') === 1 && inCtx(ctx, 'state.settings.activeProviderId') === 'pa');
  check('删掉「B家」→ **不**改写那些会话（惰性字段留着：save-one 要带正文，代价不该付）',
    inCtx(ctx, 'state.sessions.filter((s) => s.providerId === "pb").length') === 2);
  check('删掉「B家」→ 取值链当场回落全局（provider 与 model 一起，不留悬空）',
    inCtx(ctx, 'boundProvider(state.sessions[1])') === null &&
    inCtx(ctx, 'sessionProvider(state.sessions[1]).id') === 'pa' &&
    inCtx(ctx, 'sessionModel(state.sessions[1])') === 'a-model');
  // 没人绑着它：删了不该弹提示（空提示与假提示同样坏）
  setSettings(ctx, Object.assign({}, BASE_SETTINGS, { providers: PROVS, activeProviderId: 'pb', model: 'b-model' }));
  setState(ctx, 'sessions = ' + JSON.stringify([{ id: 's1', title: '跟随全局', updatedAt: 300, messages: [] }]));
  toastEl.textContent = '';
  await dom.fire(dom.nodeById('del-provider'), 'click');
  check('删掉没人绑的接口 → 不弹 toast（不喊狼来了）',
    toastEl.textContent === '', toastEl.textContent);
  try { inCtx(ctx, 'Feedback.hideToast()'); } catch { /* 收起 toast 的 4s 定时器，别让进程白等 */ }
  try { ctx.saveNow(); } catch { /* 落盘出口在桩上是空转，这里只为不留着 600ms 的定时器 */ }
}

// 收掉「撤销窗口」那 10 秒的定时器：删一轮会先挂起 10 秒（等用户点撤销），不 commit 掉它就
// 会一直攥着事件循环 —— 断言早就跑完了，进程却要白等满 10 秒才退。
for (const s of SANDBOXES) { try { s.ctx.commitPendingDelete(); } catch { /* 没挂起的就没事 */ } }

console.log('\nUI-SURFACES-TEST pass=' + pass + ' fail=' + fail);
if (fail) process.exitCode = 1;
}

main().catch((e) => {
  // 抛在断言之外（桩没兜住的地方）也要响：静默退化成 exit 0 就等于这个文件白写
  console.error('FAIL  UI-SURFACES-TEST 崩了：' + ((e && e.stack) || e));
  process.exitCode = 1;
});
