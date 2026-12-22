// test/test-privacy-usage.js — 隐私与本地数据 + 用量看板（拆 app.js 第十四刀搬入 privacy-usage.js）的单测
// （纯 node：node test/test-privacy-usage.js）
//
// 测的是**模块本体**（require 直调，不经 app.js）。这一族此前只有 test-ui-surfaces 的
// openUsageDialog/formatTokens 几条与 test-localdata 的主进程侧；渲染层这半（十一个动作 +
// 总览 + 价目表编辑器）全仓 0 条断言。它背着的语义全是「错法不报错、但用户的东西没了/账不对」：
//   · **确认先于动作**：每个破坏性动作都先 confirm 再调主进程（主进程不设二次确认——它分不清
//     「用户点了确认」与「渲染层被改坏」）；取消 = 一个 IPC 都不许发；
//   · **判定不在渲染层重算**：孤儿/备份清点的结论一律来自主进程（两边各写一套迟早分叉，分叉=删错东西）；
//   · **拒绝要说话**：refused/ok:false 必须显示原因，静默失败=用户以为清掉了；
//   · **clearAllSessions 的顺序**：掐流 → commitPendingDelete（否则 10 秒后撤销条把旧会话 splice 回来）
//     → 清状态 → saveNow 立即落盘（不走防抖）；
//   · **clearEverythingAndQuit 不动 store.json**（那是「删除全部会话」的事），部分失败不退出；
//   · **clearSavedKeys 同步内存态**（否则界面还按「已保存」显示，用户以为没删掉）；
//   · **savePricing 按文档顺序读**（顺序=同档决胜偏好序），价目行删除/新增/空模型不加；
//   · **intOr 的 0 是合法值**（不能用 || 兜底）；fmtBytes 与 text-bits 的 formatBytes 是两份口径，别合并。
const path = require('path');
const PU = require(path.join(__dirname, '..', 'src', 'renderer', 'privacy-usage.js'));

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

/* ---------------- 记录式 DOM 桩（同 test-settings-core，教训沿用） ----------------
   · innerHTML 按开/闭标签栈建真嵌套（closest/querySelector 依赖）；parseShallow 已挂子节点，
     setter 别再 appendChild（重复=假红）
   · append(...nodes) 要支持（renderDataSummary 用 row.append(n1,n2,n3,n5)）
   · 断言顺着模块真实行为写，别把「我以为的行为」当尺子 */
function makeNode(tag) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(), children: [], parentNode: null,
    dataset: {}, attrs: {}, style: {}, hidden: false, disabled: false, checked: false,
    value: '', placeholder: '', textContent: '', _cls: '', id: '', title: '', type: '',
    _html: '', _text: '', _listeners: {}, _shown: 0, _closed: 0,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, force) {
        const want = force === undefined ? !this._set.has(c) : force;
        want ? this._set.add(c) : this._set.delete(c);
      },
    },
    setAttribute(k, v) {
      node.attrs[k] = String(v);
      if (k === 'id') node.id = String(v);
      if (k === 'class') node.className = String(v); // 走 setter：classList/attrs 一起同步（只写 attrs 会漏 classList）
      if (k.startsWith('data-')) node.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(v);
    },
    // className 赋值与 classList 同步重建（真 DOM 语义）：badge.className='data-badge warn'
    // 之后 classList.contains('warn') 必须为真。注意走的是**属性赋值**不是 setAttribute ——
    // 模块里 badge.className=… 不经过 setAttribute，只改那边等于没改（假红根源）
    set className(v) {
      node._cls = String(v);
      node.attrs.class = String(v); // querySelector('.x') 的 attrs 回退路径也要认（parseShallow 走 setAttribute）
      node.classList._set = new Set(String(v).split(/\s+/).filter(Boolean));
    },
    get className() { return node._cls || ''; },
    getAttribute(k) { return node.attrs[k]; },
    get firstChild() { return node.children[0] || null; },
    appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
    append(...nodes) { for (const n of nodes) node.appendChild(n); },
    insertBefore(c, ref) {
      c.parentNode = node;
      const i = ref ? node.children.indexOf(ref) : -1;
      if (i >= 0) node.children.splice(i, 0, c); else node.children.push(c);
      return c;
    },
    removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; return c; },
    remove() { if (node.parentNode) node.parentNode.removeChild(node); },
    addEventListener(t, fn) { (node._listeners[t] = node._listeners[t] || []).push(fn); },
    fire(t, ev) { (node._listeners[t] || []).slice().forEach((fn) => fn.call(node, ev || {})); },
    closest(sel) { let n = node; while (n) { if (match(n, sel)) return n; n = n.parentNode; } return null; },
    // 真 DOM 的 dialog.showModal() 会把 open 置真（重复调用打已开的窗外会抛 InvalidStateError）——
    // 桩必须跟上，否则「已开着就别再 showModal」这条护栏在测试里永远测不到
    showModal() { node._shown++; node.open = true; },
    close() { node._closed++; node.open = false; },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const parts = String(sel).trim().split(/\s+/);
      const walk = (n) => {
        for (const c of n.children) {
          if (matchChain(c, parts)) out.push(c);
          walk(c);
        }
      };
      walk(node);
      return out;
    },
    set innerHTML(v) {
      node._html = String(v);
      node._text = ''; // innerHTML 覆盖文本（真 DOM 语义）
      node.children.length = 0;
      if (v) parseShallow(String(v), node);
      // 无标签的纯文本赋值（badge.textContent 之外的 innerHTML='文字' 路径）也要能读回
      if (v && !/[<>]/.test(String(v))) node._text = String(v);
    },
    get innerHTML() {
      if (node._html) return node._html;
      if (node._text) return node._text;
      // 程序化构建的节点（createElement+appendChild，从没赋过 innerHTML）：从子树序列化。
      // 不补这条的话「读 createElement 出来的行的 innerHTML」恒为空串 —— 断言全假红
      const ser = (n) => {
        const cls = n.className ? ` class="${n.className}"` : '';
        const ttl = n.title ? ` title="${n.title}"` : '';
        const sty = n.style && n.style.cssText ? ` style="${n.style.cssText}"` : '';
        const inner = n._text || n.children.map(ser).join('');
        return `<${n.tagName.toLowerCase()}${cls}${ttl}${sty}>${inner}</${n.tagName.toLowerCase()}>`;
      };
      return node.children.map(ser).join('');
    },
    // textContent 与 children 互斥（真 DOM 语义）：el.textContent='正在清点…' 会清掉子节点，
    // 读 textContent 要能读回直接赋的值 —— 否则「先赋文本再 appendChild」的桩会两头骗人
    set textContent(v) { node._text = String(v); node._html = ''; node.children.length = 0; },
    // 读：直接赋的值优先；程序化构建的节点（createElement+append，从没赋过 textContent）
    // 递归拼子树 —— 真 DOM 的 textContent 是整棵子树的文本。不补这条的话
    // 「读 createElement 出来的行的 textContent」恒为空串（台账查看器断言全假红）。
    get textContent() {
      if (node._text) return node._text;
      const walk = (n) => n._text || n.children.map(walk).join('');
      return node.children.map(walk).join('');
    },
  };
  return node;
}
function match(n, sel) {
  sel = String(sel).trim();
  if (sel.startsWith('#')) return n.id === sel.slice(1) || n.attrs.id === sel.slice(1);
  // .pricing-row[data-model] / input[data-perm="x"] 形状
  const m = sel.match(/^(\.[a-zA-Z-]+)?([a-zA-Z]+)?(?:\[([a-zA-Z-]+)(?:="([^"]*)")?\])?$/);
  if (m && (m[1] || m[2] || m[3])) {
    if (m[1] && !n.classList.contains(m[1].slice(1)) && !n.className.split(/\s+/).includes(m[1].slice(1))) return false;
    if (m[2] && n.tagName !== m[2].toUpperCase()) return false;
    if (m[3]) {
      const k = m[3];
      const got = k.startsWith('data-') ? n.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] : n.attrs[k];
      if (got === undefined) return false;
      if (m[4] !== undefined && got !== m[4]) return false;
    }
    return true;
  }
  if (sel.startsWith('.')) return n.classList.contains(sel.slice(1)) || n.className.split(/\s+/).includes(sel.slice(1));
  return n.tagName === sel.toUpperCase();
}
function matchChain(n, parts) {
  if (!match(n, parts[parts.length - 1])) return false;
  let i = parts.length - 2, p = n.parentNode;
  while (i >= 0 && p) { if (match(p, parts[i])) i--; p = p.parentNode; }
  return i < 0;
}
function parseShallow(html, parent) {
  const root = parent || makeNode('div');
  const stack = [root];
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*?)(\/?)>/g;
  let m;
  while ((m = re.exec(html))) {
    const closing = m[1] === '/';
    const tag = m[2];
    const attrs = m[3] || '';
    const selfClose = m[4] === '/' || /^(input|br|img|hr)$/i.test(tag);
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tagName === tag.toUpperCase()) { stack.length = i; break; }
      }
      continue;
    }
    const n = makeNode(tag);
    const are = /([a-zA-Z-]+)="([^"]*)"/g;
    let a;
    while ((a = are.exec(attrs))) {
      n.setAttribute(a[1], a[2]);
      if (a[1] === 'value') n.value = a[2]; // 属性 value → 当前值（真 DOM 的 defaultValue 语义够用）
      if (a[1] === 'title') n.title = a[2];
      if (a[1] === 'style') n.style.cssText = a[2]; // 序列化 innerHTML 时要带回去（柱高断言）
    }
    stack[stack.length - 1].appendChild(n);
    if (!selfClose) {
      // 抓开/闭标签之间的纯文本（badge/柱 title 断言要读 textContent）。
      // 用「下一个 < 之前」截断：嵌套子标签的 inner 含 <>，不能拿它当文本
      const rest = html.slice(re.lastIndex);
      const nextTag = rest.indexOf('<');
      const inner = nextTag >= 0 ? rest.slice(0, nextTag) : rest;
      if (inner && !/[<>]/.test(inner)) n.textContent = inner;
      stack.push(n);
    }
  }
  return root.children.slice();
}
function makeDom() {
  const byId = new Map();
  const root = makeNode('body');
  const reg = (id, tag) => { const n = makeNode(tag || 'div'); n.id = id; byId.set(id, n); root.appendChild(n); return n; };
  const IDS = ['data-status', 'data-summary', 'data-describe', 'session-enc-note', 'set-encrypt-sessions',
    'usage-dialog', 'usage-total-input', 'usage-total-output', 'usage-total-cost', 'usage-total-cost-label', 'usage-chart', 'usage-top', 'usage-models', 'usage-error',
    'usage-balance', 'usage-balance-refresh',
    'pricing-editor', 'pricing-status',
    // 防误删（2026-12）：八个破坏性按钮都要在替身里存在，bindDataActions 才包得上
    'data-clear-debug', 'data-clear-tool-outputs', 'data-gc-blobs', 'data-clear-backups',
    'data-clear-sessions', 'data-clear-logs', 'data-clear-keys', 'data-clear-all', 'data-refresh',
    // 出网台账查看器（2026-12）：三个控件 + 两个面（bindDataActions 会顺带 bindEgressViewer）
    'egress-vol', 'egress-kind', 'egress-refresh', 'egress-view', 'egress-status'];
  for (const id of IDS) reg(id, id === 'usage-dialog' ? 'dialog' : (id === 'set-encrypt-sessions' ? 'input' : (id === 'egress-vol' || id === 'egress-kind' ? 'select' : (id.startsWith('data-') || id === 'egress-refresh' ? 'button' : 'div'))));
  const docListeners = [];
  const doc = {
    createElement: (t) => makeNode(t),
    addEventListener: (t, fn, cap) => docListeners.push([t, fn, cap]),
    fireDoc: (t, ev) => docListeners.filter((l) => l[0] === t).forEach((l) => l[1](ev)),
    getElementById: (id) => byId.get(id) || root.querySelector('#' + id),
    querySelector(sel) {
      if (sel.startsWith('#')) return byId.get(sel.slice(1)) || root.querySelector(sel);
      return root.querySelector(sel);
    },
    querySelectorAll(sel) { return root.querySelectorAll(sel); },
  };
  return { doc, root, byId, $: (sel) => doc.querySelector(sel), docListeners };
}
function baseState() {
  return {
    settings: { providers: [{ id: 'p1', apiKey: '', hasApiKey: true }], aliyunAkSecret: 'x', hasAkSecret: true, pricing: {} },
    sessions: [{ id: 's1' }, { id: 's2' }],
    draft: { messages: [{}] },
    streams: new Map([['r1', { requestId: 'req-1' }]]),
    streamsById: new Map([['req-1', {}]]),
    activeId: 's1', attachments: [{}],
    sessionsLocked: false, sessionsLockedReason: '', secureStorage: true,
  };
}
function summaryFixture() {
  return {
    ok: true,
    describe: [
      { name: '会话库', openKey: 'store', sensitive: true, what: '全部对话正文', when: '每次改动', how: '删除全部会话' },
      { name: '调试日志', openKey: 'debug', sensitive: false, what: '请求体', when: '调试模式', how: '清除调试日志' },
    ],
    summary: {
      store: { sessions: 2, messages: 9, bytes: 4096, exists: true, path: 'C:/ud/store.json' },
      blobs: { files: 5, referenced: 4, bytes: 2048, orphans: 1, orphanBytes: 512, dir: 'C:/ud/blobs' },
      debug: { files: 3, bytes: 1024, newest: 1700000000000, dir: 'C:/ud/debug' },
      // 安全批次第 4 步（大工具输出外置）新增的一格：夹具必须跟上真 summary 的形状，
      // 否则 renderDataSummary 读 s.toolOutputs.files 直接 TypeError（2026-12 全量实测红）。
      toolOutputs: { files: 2, bytes: 4096, dir: 'C:/ud/tool-outputs' },
      logs: { files: 0, bytes: 0, dir: 'C:/ud/logs' },
      backups: { files: 2, bytes: 8192, names: ['store.bak', 'store.backup-1.json'] },
      cache: { exists: true, bytes: 256, path: 'C:/ud/models.json' },
      root: 'C:/ud',
    },
  };
}
function wire(dom, st, api, extra) {
  const calls = [];
  const confirms = [];
  const timers = [];
  const wrapped = {};
  for (const k of Object.keys(api || {})) {
    wrapped[k] = (...a) => { calls.push([k, ...a]); return api[k](...a); };
  }
  PU.configure(Object.assign({
    document: dom.doc,
    $: dom.$,
    state: st,
    api: wrapped,
    confirm: (msg) => { confirms.push(msg); return true; },
    setTimeout: (fn, ms) => { timers.push([fn, ms]); return timers.length; },
    escapeHtml: (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    syncProviderToFields: () => calls.push(['syncProviderToFields']),
    commitPendingDelete: () => calls.push(['commitPendingDelete']),
    clearToolConfirmUI: (keep) => calls.push(['clearToolConfirmUI', keep]),
    setSendMode: (m) => calls.push(['setSendMode', m]),
    disableInput: (d) => calls.push(['disableInput', d]),
    renderAttachRow: () => calls.push(['renderAttachRow']),
    renderSidebar: () => calls.push(['renderSidebar']),
    renderMessages: () => calls.push(['renderMessages']),
    saveNow: () => calls.push(['saveNow']),
  }, extra || {}));
  return { calls, confirms, timers };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const names = (calls) => calls.map((c) => c[0]);

/* ---------------- [1] intOr / fmtBytes / fmtWhen / formatTokens ---------------- */
console.log('\n[1] 数字与格式');
{
  check('intOr：0 是合法值（不能用 || 兜底）', PU.intOr('0', 7, 0, 100) === 0);
  check('intOr：空/非法 → 默认', PU.intOr('', 7, 0, 100) === 7 && PU.intOr('abc', 7, 0, 100) === 7 && PU.intOr(null, 7, 0, 100) === 7);
  check('intOr：clamp 到 [min,max]', PU.intOr('-5', 7, 0, 100) === 0 && PU.intOr('999', 7, 0, 100) === 100);
  check('fmtBytes：B/KB/MB 三档', PU.fmtBytes(512) === '512 B' && PU.fmtBytes(2048) === '2.0 KB' && PU.fmtBytes(3 * 1024 * 1024) === '3.00 MB');
  check('fmtBytes：非法 → 0 B', PU.fmtBytes(undefined) === '0 B');
  check('fmtWhen：0/非法 → —', PU.fmtWhen(0) === '—' && PU.fmtWhen(NaN) === '—');
  check('fmtWhen：补零格式', /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(PU.fmtWhen(1700000000000)));
  check('formatTokens：K/M 分档', PU.formatTokens(999) === '999' && PU.formatTokens(1500) === '1.5K' && PU.formatTokens(2500000) === '2.50M');
}

/* ---------------- [2] renderSessionEncNote 四态 / setDataStatus ---------------- */
console.log('\n[2] 加密说明 / 状态行');
{
  const dom = makeDom(); const st = baseState();
  wire(dom, st, {});
  const el = dom.byId.get('session-enc-note');
  const box = dom.byId.get('set-encrypt-sessions');
  box.checked = true;
  PU.renderSessionEncNote();
  check('开启：说明密文与换机打不开', /只有密文/.test(el.textContent) && el.className === 'hint');
  box.checked = false;
  PU.renderSessionEncNote();
  check('未开启：明说正文是明文', /明文/.test(el.textContent));
  st.secureStorage = false; box.checked = true;
  PU.renderSessionEncNote();
  check('加密不可用+勾选：拒绝保存警告', /会被拒绝保存/.test(el.textContent) && /err/.test(el.className));
  st.sessionsLocked = true; st.sessionsLockedReason = '换了用户';
  PU.renderSessionEncNote();
  check('锁定态优先：解不开+不写入+原因', /解不开/.test(el.textContent) && /换了用户/.test(el.textContent) && /不会写入/.test(el.textContent));
  PU.setDataStatus('出错了', true);
  check('setDataStatus：错误标红', dom.byId.get('data-status').textContent === '出错了' && /err/.test(dom.byId.get('data-status').className));
  PU.setDataStatus('');
  check('setDataStatus：空串清掉', dom.byId.get('data-status').textContent === '' && !/err/.test(dom.byId.get('data-status').className));
}

/* ---------------- [3] renderDataSummary / renderDataDescribe ---------------- */
console.log('\n[3] 总览与说明');
(async () => {
  {
    const dom = makeDom(); const st = baseState();
    const { calls } = wire(dom, st, {
      dataSummary: () => Promise.resolve(summaryFixture()),
      dataOpenDir: (k) => Promise.resolve({ ok: true, path: 'C:/ud/' + k }),
    });
    await PU.renderDataSummary();
    const el = dom.byId.get('data-summary');
    check('总览七行（store/blobs/debug/toolOutputs/logs/backups/cache）', el.children.length === 7, el.children.length);
    check('行是 type=button（设置页是 form，默认 submit 会顺手保存关窗）', el.children.every((r) => r.tagName === 'BUTTON' && r.type === 'button'));
    check('行带 data-open key 与悬停路径', el.children[0].dataset.open === 'store' && /store\.json/.test(el.children[0].title));
    check('孤儿数与字节摆出来', /孤儿 1 张/.test(el.children[1].innerHTML) || el.children[1].children.some((c) => /孤儿 1 张/.test(c.textContent)));
    check('说明区同一次 IPC 一起画（两行）', dom.byId.get('data-describe').children.length === 2);
    const badge = dom.byId.get('data-describe').children[0].querySelector('.data-badge');
    check('敏感徽标由 sensitive 布尔决定（不靠人肉写标题）', badge.textContent === '含对话正文' && badge.classList.contains('warn'), badge && { text: badge.textContent, cls: badge.className });
    const badge2 = dom.byId.get('data-describe').children[1].querySelector('.data-badge');
    check('不敏感行徽标不带 warn', badge2.textContent === '不含对话正文' && !badge2.classList.contains('warn'), badge2 && { text: badge2.textContent, cls: badge2.className });
    /* CSS 把 .data-note 收成一行（line-clamp:1），而这几条 how 常常两行都放不下 ——
       被切掉的尾巴必须有地方能读回来：全文挂在 .data-note 自己的 title 上。
       ⚠ 挂在整行上是没用的：整行 <button> 的 title 是「打开目录」，tooltip 取 closest
       只会摸到它（现场截图：how 被切在「…store.json 之外一…」，怎么悬停都读不到后半句）。 */
    const noteSpan = dom.byId.get('data-describe').children[0].querySelector('.data-note');
    check('说明行 note 自带全文 title（clamp 掉的尾巴有路读）',
      noteSpan.title === noteSpan.textContent && /什么时候写：/.test(noteSpan.title) && /怎么清：/.test(noteSpan.title),
      noteSpan && noteSpan.title);
    check('整行 title 仍是「打开目录」（两件事不互相顶掉）',
      /打开/.test(dom.byId.get('data-describe').children[0].title), dom.byId.get('data-describe').children[0].title);
    const sumNote = el.children[5].querySelector('.data-note');
    check('总览行 note 同样自带 title（备份文件名那一格也可能长到被切）',
      sumNote.title === sumNote.textContent, sumNote && sumNote.title);
    // 点行 → 只递 key（渲染层不拼路径）
    el.children[2].fire('click');
    await tick();
    check('点行开目录只递 key', calls.some((c) => c[0] === 'dataOpenDir' && c[1] === 'debug'), calls);
    check('成功显示路径', /已在资源管理器中打开/.test(dom.byId.get('data-status').textContent));
  }
  {
    // 2026-12「开设置慢」第三刀：懒路下引用集未知（referenced/orphans = null）——
    // null ≠ 0：不许显示「无孤儿」（那会让用户以为真没有），要明说「待清点」。
    // 独立块：wire 会重喂 PU 的模块级依赖，插进上面那块会把它的 dom/calls 换掉（假红）。
    const dom = makeDom(); const st = baseState();
    const fx = summaryFixture();
    fx.summary.blobs.referenced = null; fx.summary.blobs.orphans = null; fx.summary.blobs.orphanBytes = null;
    wire(dom, st, { dataSummary: () => Promise.resolve(fx) });
    await PU.renderDataSummary();
    const row = dom.byId.get('data-summary').children[1];
    const txt = row.children.map((c) => c.textContent).join(' ');
    check('引用未知：显示「待清点」而不是「无孤儿」', /待清点/.test(txt) && !/无孤儿/.test(txt), txt);
    check('引用未知：份数照摆、不编「被引用 null」', /5 张/.test(txt) && !/null/.test(txt), txt);
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { dataSummary: () => Promise.resolve({ ok: false, error: '磁盘读不了' }) });
    await PU.renderDataSummary();
    check('清点失败写明原因（不静默）', /清点失败：磁盘读不了/.test(dom.byId.get('data-summary').textContent));
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { dataSummary: () => Promise.reject(new Error('ipc-down')) });
    await PU.renderDataSummary();
    check('IPC 抛错也走失败文案', /ipc-down/.test(dom.byId.get('data-summary').textContent));
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { dataOpenDir: () => Promise.resolve({ ok: false, error: '目录不存在' }) });
    await PU.openDataDir('debug');
    check('开目录失败照原样显示（不掩盖）', /打开失败：目录不存在/.test(dom.byId.get('data-status').textContent));
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { dataOpenDir: () => Promise.resolve({ ok: true, opened: false, path: 'C:/ud' }) });
    await PU.openDataDir('root');
    check('e2e 模式未真开要说明', /未真开/.test(dom.byId.get('data-status').textContent));
  }

  /* ---------------- [4] 破坏性动作：确认先于动作 / 取消零 IPC ---------------- */
  console.log('\n[4] 清除动作');
  {
    const dom = makeDom(); const st = baseState();
    let confirmYes = false;
    const { calls, confirms } = wire(dom, st, {
      dataClearDebug: () => Promise.resolve({ ok: true, removed: 3, bytes: 1024 }),
      dataSummary: () => Promise.resolve(summaryFixture()),
    }, { confirm: (m) => { confirms.push(m); return confirmYes; } });
    await PU.clearDebugLogs();
    check('取消 → 一个 IPC 都不发', confirms.length === 1 && !names(calls).includes('dataClearDebug'), names(calls));
    confirmYes = true;
    await PU.clearDebugLogs();
    check('确认 → 清除+报数+重刷总览', names(calls).includes('dataClearDebug') && /已清除 3 份/.test(dom.byId.get('data-status').textContent) && names(calls).includes('dataSummary'));
    check('确认文案说明里面是什么（完整请求体）', /完整请求体/.test(confirms[1]));
  }
  {
    const dom = makeDom(); const st = baseState();
    const { calls } = wire(dom, st, {
      dataOrphanBlobs: () => Promise.resolve({ ok: true, report: { refused: true, reason: '会话库读不了，拒绝清点' } }),
      dataGcOrphans: () => Promise.resolve({ ok: true }),
    });
    await PU.gcOrphanBlobs();
    check('主进程拒绝 → 显示原因且绝不删（判定不在渲染层重算）', /已拒绝：会话库读不了/.test(dom.byId.get('data-status').textContent) && !names(calls).includes('dataGcOrphans'));
  }
  {
    const dom = makeDom(); const st = baseState();
    const { calls, confirms } = wire(dom, st, {
      dataOrphanBlobs: () => Promise.resolve({ ok: true, report: { orphans: [], tmp: [], orphanBytes: 0, tmpBytes: 0 } }),
      dataGcOrphans: () => Promise.resolve({ ok: true }),
    });
    await PU.gcOrphanBlobs();
    check('没有孤儿 → 不弹确认不删', confirms.length === 0 && !names(calls).includes('dataGcOrphans') && /无需清理/.test(dom.byId.get('data-status').textContent));
  }
  {
    const dom = makeDom(); const st = baseState();
    const { calls, confirms } = wire(dom, st, {
      dataOrphanBlobs: () => Promise.resolve({ ok: true, report: { orphans: ['a', 'b'], tmp: ['c.tmp'], orphanBytes: 1024, tmpBytes: 512 } }),
      dataGcOrphans: () => Promise.resolve({ ok: true, removed: 3, bytes: 1536, failed: 1 }),
      dataSummary: () => Promise.resolve(summaryFixture()),
    });
    await PU.gcOrphanBlobs();
    check('确认文案含孤儿数+半成品数+字节', /2 张孤儿图片/.test(confirms[0]) && /1 个半成品/.test(confirms[0]) && /1.5 KB/.test(confirms[0]));
    check('删除结果含失败数（可能被占用）', /3 个文件/.test(dom.byId.get('data-status').textContent) && /1 个失败/.test(dom.byId.get('data-status').textContent));
  }
  {
    const dom = makeDom(); const st = baseState();
    const { calls, confirms } = wire(dom, st, {
      dataSummary: () => Promise.resolve(summaryFixture()),
      dataClearBackups: () => Promise.resolve({ ok: true, removed: 2, bytes: 8192 }),
    });
    await PU.clearDataBackups();
    check('备份确认列出文件名+说明是完整明文快照', /store\.bak/.test(confirms[0]) && /完整明文快照/.test(confirms[0]));
    check('删除报数', /已删除 2 个备份/.test(dom.byId.get('data-status').textContent));
  }
  {
    const dom = makeDom(); const st = baseState();
    const empty = summaryFixture(); empty.summary.backups.names = []; empty.summary.backups.files = 0;
    const { calls, confirms } = wire(dom, st, {
      dataSummary: () => Promise.resolve(empty),
      dataClearBackups: () => Promise.resolve({ ok: true }),
    });
    await PU.clearDataBackups();
    check('没有备份 → 不弹确认不删', confirms.length === 0 && !names(calls).includes('dataClearBackups'));
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { dataClearLogs: () => Promise.resolve({ ok: true, removed: 0, bytes: 0 }) });
    await PU.clearRunLogs();
    check('运行日志 0 份 → 说没有可删', /没有运行日志可删/.test(dom.byId.get('data-status').textContent));
  }
  {
    const dom = makeDom(); const st = baseState();
    const { calls } = wire(dom, st, {
      dataClearKeys: () => Promise.resolve({ ok: true, count: 2 }),
      dataSummary: () => Promise.resolve(summaryFixture()),
    });
    await PU.clearSavedKeys();
    check('清密钥后同步内存态（hasApiKey/hasAkSecret 置 false，界面不再显示已保存）',
      st.settings.providers[0].hasApiKey === false && st.settings.providers[0].apiKey === '' && st.settings.hasAkSecret === false && st.settings.aliyunAkSecret === '');
    check('清密钥后重填表单+报数', names(calls).includes('syncProviderToFields') && /已清除 2 处密钥/.test(dom.byId.get('data-status').textContent));
  }
  {
    const dom = makeDom(); const st = baseState();
    let confirmYes = false;
    const { calls, confirms, timers } = wire(dom, st, {
      dataClearAll: () => Promise.resolve({ ok: true, debug: { bytes: 1024 }, logs: { bytes: 512 }, backups: { bytes: 2048 }, blobs: { bytes: 256 } }),
      quitApp: () => {},
    }, { confirm: (m) => { confirms.push(m); return confirmYes; } });
    await PU.clearEverythingAndQuit();
    check('取消 → 不清不退', !names(calls).includes('dataClearAll') && timers.length === 0);
    confirmYes = true;
    await PU.clearEverythingAndQuit();
    check('确认文案明说 store.json 不会被删', /store\.json）不会被删除/.test(confirms[1]));
    check('成功 → 报总回收+延迟退出', /3.8 KB/.test(dom.byId.get('data-status').textContent) && timers.length === 1 && timers[0][1] === 600);
    timers[0][0]();
    check('计时器到点真调 quitApp', names(calls).includes('quitApp'));
  }
  {
    const dom = makeDom(); const st = baseState();
    const { calls, timers } = wire(dom, st, {
      dataClearAll: () => Promise.resolve({ ok: false, errors: ['debug 被占用', 'blobs 被占用'] }),
      dataSummary: () => Promise.resolve(summaryFixture()),
      quitApp: () => {},
    });
    await PU.clearEverythingAndQuit();
    check('部分失败 → 列出全部原因+不退出+重刷总览', /debug 被占用；blobs 被占用/.test(dom.byId.get('data-status').textContent) && timers.length === 0 && !names(calls).includes('quitApp') && names(calls).includes('dataSummary'));
  }

  /* ---------------- [5] clearAllSessions：顺序与落盘 ---------------- */
  console.log('\n[5] 删除全部会话');
  {
    const dom = makeDom(); const st = baseState();
    const { calls, confirms } = wire(dom, st, {
      chatStop: () => {},
      dataSummary: () => Promise.resolve(summaryFixture()),
    });
    await PU.clearAllSessions();
    check('确认含总数（含草稿）+不可撤销', /全部 3 个会话/.test(confirms[0]) && /不可撤销/.test(confirms[0]));
    const seq = names(calls);
    check('先掐全部在途流（孤儿流会往已删会话里写）', seq[0] === 'chatStop' && calls[0][1] === 'req-1');
    check('commitPendingDelete 在清状态之前（否则撤销条把旧会话 splice 回来）', seq.indexOf('commitPendingDelete') < seq.indexOf('renderSidebar'));
    check('状态清干净', st.sessions.length === 0 && st.draft === null && st.activeId === null && st.attachments.length === 0 && st.streams.size === 0 && st.streamsById.size === 0);
    check('确认条释放+发送态复位+输入解锁', seq.includes('clearToolConfirmUI') && calls.find((c) => c[0] === 'clearToolConfirmUI')[1] === false && seq.includes('setSendMode') && seq.includes('disableInput'));
    check('saveNow 立即落盘（不走防抖）', seq.includes('saveNow'));
    check('报数+重刷总览', /已删除全部 3 个会话/.test(dom.byId.get('data-status').textContent) && seq.includes('dataSummary'));
  }
  {
    const dom = makeDom(); const st = baseState();
    st.sessions = []; st.draft = null;
    const { calls, confirms } = wire(dom, st, { chatStop: () => {} });
    await PU.clearAllSessions();
    check('没有会话 → 不弹确认不动状态', confirms.length === 0 && !names(calls).includes('chatStop') && /当前没有会话/.test(dom.byId.get('data-status').textContent));
  }
  {
    const dom = makeDom(); const st = baseState();
    const { calls } = wire(dom, st, { chatStop: () => {} }, { confirm: () => false });
    await PU.clearAllSessions();
    check('取消 → 会话原样', st.sessions.length === 2 && !names(calls).includes('chatStop'));
  }

  /* ---------------- [6] 用量看板 ---------------- */
  console.log('\n[6] openUsageDialog');
  {
    /* 2026-12「点开要等」：showModal 原先压在函数最后一行 —— await getUsageStats 的每一毫秒，
       用户看到的是「点了没反应」。现在窗先开，数据回来只填字段。
       这一块必须是本段第一个用例：占位（「正在统计…」）只在**还没画过数据**时摆，
       跑过别的用例之后 usageRendered 已经是 true，就只剩「亮旧数」这条路可测了。 */
    const dom = makeDom(); const st = baseState();
    let release; const gate = new Promise((r) => { release = r; });
    wire(dom, st, { getUsageStats: () => gate });
    const dl = dom.byId.get('usage-dialog');
    const p = PU.openUsageDialog(); // 故意不 await：钉「点了」到「统计回来」之间那一刻
    check('点了立刻有窗（统计还没回来，showModal 已经发生）', dl._shown === 1 && dl.open === true, dl._shown);
    check('窗先出来时摆人话占位（不是空白也不是 0）',
      dom.byId.get('usage-total-cost').textContent === '…' && dom.byId.get('usage-total-cost-label').textContent === '正在统计…'
      && /正在统计/.test(dom.byId.get('usage-chart').innerHTML), dom.byId.get('usage-total-cost-label').textContent);
    release({ totalInput: 2500000, totalOutput: 1500, totalCost: 12.345, byDay: {}, bySession: {}, byModel: {}, pricing: {} });
    await p;
    check('数据回来只填字段（总量三格照旧）', dom.byId.get('usage-total-input').textContent === '2.50M' && dom.byId.get('usage-total-output').textContent === '1.5K' && dom.byId.get('usage-total-cost').textContent === '¥12.35', dom.byId.get('usage-total-input').textContent);
    check('数据回来不再重复 showModal（窗已开着 → 不会抛 InvalidStateError）', dl._shown === 1, dl._shown);
  }
  {
    const dom = makeDom(); const st = baseState();
    const byDay = {};
    for (let i = 1; i <= 20; i++) byDay['2026-11-' + String(i).padStart(2, '0')] = { cost: i * 0.1, input: 1000 * i, output: 500 * i };
    wire(dom, st, {
      getUsageStats: () => Promise.resolve({
        totalInput: 2500000, totalOutput: 1500, totalCost: 12.345, byDay,
        bySession: {
          a: { title: '贵会话', cost: 5, input: 100, output: 50 },
          b: { title: '零价会话', cost: 0, input: 999, output: 999 },
          c: { title: '<script>x</script>', cost: 2, input: 10, output: 5 },
        },
        pricing: { 'm-one': { input: 1, output: 2, note: '注解' } },
      }),
    });
    await PU.openUsageDialog();
    check('总量三格（M 分档/两位小数）', dom.byId.get('usage-total-input').textContent === '2.50M' && dom.byId.get('usage-total-output').textContent === '1.5K' && dom.byId.get('usage-total-cost').textContent === '¥12.35');
    const cols = dom.byId.get('usage-chart').children;
    check('每日柱只取最近 14 天', cols.length === 14, cols.length);
    check('最高日柱高 88%', /height:88%/.test(cols[13].innerHTML), cols[13] && cols[13].innerHTML);
    check('柱 title 含日期与花费', /2026-11-20/.test(cols[13].title) && /¥2.00/.test(cols[13].title), cols[13] && cols[13].title);
    const top = dom.byId.get('usage-top').children;
    // 2026-12「计量面板一点也不准」改口径：有账就列（tokens>0），零价沉底但不消失；
    // 排序 = 花费降序 → tokens 降序：贵会话(5) → <script>(2) → 零价会话(0, 1998 tokens)
    check('Top 有账就列 + 花费降序（零价沉底不藏账）', top.length === 3 && /贵会话/.test(top[0].innerHTML) && /零价会话/.test(top[2].innerHTML), top.map((t) => t.innerHTML));
    check('零价行写「未配价」而不是 ¥0.00', /未配价/.test(top[2].innerHTML) && !/¥0\.00/.test(top[2].innerHTML), top[2] && top[2].innerHTML);
    check('标题走 escapeHtml（注入不落地）', /&lt;script&gt;/.test(top[1].innerHTML) && !/<script>/.test(top[1].innerHTML), top[1] && top[1].innerHTML);
    check('价目表编辑器渲染+状态清空+弹窗', dom.byId.get('pricing-editor').children.length === 2 && dom.byId.get('pricing-status').textContent === '' && dom.byId.get('usage-dialog')._shown === 1);
  }
  {
    /* 连点两下：两个 await 都在飞 —— 后到的**旧**结果不许覆盖新结果 */
    const dom = makeDom(); const st = baseState();
    const resolvers = [];
    wire(dom, st, { getUsageStats: () => new Promise((r) => resolvers.push(r)) });
    const dl = dom.byId.get('usage-dialog');
    const p1 = PU.openUsageDialog();
    const p2 = PU.openUsageDialog();
    check('两次调用只 showModal 一次（已开着就不再 show）', dl._shown === 1, dl._shown);
    resolvers[0]({ totalInput: 100, totalOutput: 10, totalCost: 0.1, byDay: {}, bySession: {}, byModel: {}, pricing: {} });
    resolvers[1]({ totalInput: 2500000, totalOutput: 1500, totalCost: 12.345, byDay: {}, bySession: {}, byModel: {}, pricing: {} });
    await Promise.all([p1, p2]);
    check('旧结果晚到不覆盖新结果（画的是第二次的数）', dom.byId.get('usage-total-input').textContent === '2.50M', dom.byId.get('usage-total-input').textContent);
  }
  {
    /* 统计读不出来：窗已经开了，错必须说在窗里（#usage-error）—— 设置页那条 #data-status 被 modal 盖着 */
    const dom = makeDom(); const st = baseState();
    let fail = true;
    wire(dom, st, {
      getUsageStats: () => Promise.resolve(fail
        ? { ok: false, error: '占位行读回失败（id=s1）' }
        : { totalInput: 10, totalOutput: 1, totalCost: 0, byDay: {}, bySession: {}, byModel: {}, pricing: {} }),
    });
    await PU.openUsageDialog();
    const err = dom.byId.get('usage-error');
    check('失败：窗内错误条现形 + 说清原因 + 声明数据没丢',
      err.hidden === false && /占位行读回失败/.test(err.textContent) && /会话内容仍在盘上/.test(err.textContent), err.textContent);
    check('失败：设置页那条状态行照旧说话（双重说话，不丢诊断）', /用量统计读不出来/.test(dom.byId.get('data-status').textContent), dom.byId.get('data-status').textContent);
    fail = false;
    await PU.openUsageDialog();
    check('下次成功：错误条收回去（不留在窗里吓人）', err.hidden === true && err.textContent === '', err.textContent);
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { getUsageStats: () => Promise.resolve({ totalInput: 0, totalOutput: 0, totalCost: 0, byDay: {}, bySession: {}, pricing: {} }) });
    await PU.openUsageDialog();
    check('空态三处文案', /还没有用量记录/.test(dom.byId.get('usage-chart').innerHTML) && /还没有用量记录/.test(dom.byId.get('usage-top').innerHTML) && /还没有用量记录/.test(dom.byId.get('usage-models').innerHTML));
  }
  {
    // 按模型一览（2026-12「计量面板一点也不准，千问的数据一点也没在里面」）：
    // 每个用过的模型一行；没配价的照实列 tokens + 「未配价」，绝不整行消失。
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {
      getUsageStats: () => Promise.resolve({
        totalInput: 3000, totalOutput: 900, totalCost: 5, byDay: {},
        bySession: {},
        byModel: {
          'p1::qwen3.8-max': { model: 'qwen3.8-max', providerId: 'p1', input: 2000, output: 600, cost: 5, messages: 3, priced: true },
          'qwen4-max': { model: 'qwen4-max', providerId: 'p2', input: 1000, output: 300, cost: 0, messages: 2, priced: false },
        },
        pricing: {},
      }),
    });
    await PU.openUsageDialog();
    const rows = dom.byId.get('usage-models').children;
    check('按模型两行都在（没配价的千问也不许消失）', rows.length === 2, rows.map((r) => r.innerHTML));
    check('花钱的排最前 + 显示金额', /qwen3\.8-max/.test(rows[0].innerHTML) && /¥5\.00/.test(rows[0].innerHTML), rows[0] && rows[0].innerHTML);
    check('没配价的照实列 tokens + 「未配价」标记', /qwen4-max/.test(rows[1].innerHTML) && /未配价/.test(rows[1].innerHTML) && /1\.0K/.test(rows[1].innerHTML), rows[1] && rows[1].innerHTML);
    check('pk 键带接口小注（同名模型分接口时认得出是哪条线）', /p1/.test(rows[0].innerHTML), rows[0] && rows[0].innerHTML);
  }
  {
    // 对账口径（2026-12「用量和费用合计和官方界面的出入很大」）：总费用标签必须说清
    // 「只是已计价部分的估算」；有未配价账时把算不出钱的 tokens 数摆出来，不冒充总费用。
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {
      getUsageStats: () => Promise.resolve({
        totalInput: 3000, totalOutput: 900, totalCost: 5, byDay: {}, bySession: {}, byModel: {},
        unpricedInput: 1000, unpricedOutput: 300, pricing: {},
      }),
    });
    await PU.openUsageDialog();
    const label = dom.byId.get('usage-total-cost-label').textContent;
    check('有未配价账 → 标签明说「已计价部分」+ 未配价 tokens 数', /已计价部分/.test(label) && /1\.3K/.test(label) && /未配价/.test(label), label);
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {
      getUsageStats: () => Promise.resolve({ totalInput: 100, totalOutput: 50, totalCost: 1, byDay: {}, bySession: {}, byModel: {}, unpricedInput: 0, unpricedOutput: 0, pricing: {} }),
    });
    await PU.openUsageDialog();
    const label = dom.byId.get('usage-total-cost-label').textContent;
    check('全部已计价 → 标签写明估算口径（阶梯/缓存折扣未计）', /估算总费用/.test(label) && /阶梯/.test(label), label);
  }

  /* ---------------- [7] 价目表编辑器 ---------------- */
  console.log('\n[7] 价目表');
  {
    const dom = makeDom(); const st = baseState();
    const { calls, timers } = wire(dom, st, { updatePricing: (p) => { st._saved = p; return Promise.resolve({ ok: true }); } });
    PU.renderPricingEditor({ 'm-a': { input: 1, output: 2, note: 'n1' }, 'm-b': { input: 3, output: 4, note: '' } });
    const editor = dom.byId.get('pricing-editor');
    check('两行+末行新增', editor.children.length === 3 && editor.children[2].classList.contains('add'), editor.children.map((c) => c.className));
    // 删除第一行
    editor.children[0].querySelector('.pricing-del').fire('click');
    check('删除钮真删行', editor.querySelectorAll('.pricing-row[data-model]').length === 1);
    // 新增：空模型不加
    const addRow = editor.children[editor.children.length - 1];
    addRow.querySelector('[data-field="new-model"]').value = '  ';
    addRow.querySelector('.pricing-add').fire('click');
    check('空模型不加行', editor.querySelectorAll('.pricing-row[data-model]').length === 1);
    addRow.querySelector('[data-field="new-model"]').value = 'm-new';
    addRow.querySelector('.pricing-add').fire('click');
    check('新增插在末行之前+输入框清空', editor.querySelectorAll('.pricing-row[data-model]').length === 2 && editor.children[1].dataset.model === 'm-new' && addRow.querySelector('[data-field="new-model"]').value === '');
    // 保存：按文档顺序（m-b 在前 m-new 在后）
    editor.children[0].querySelector('[data-field="input"]').value = '9';
    editor.children[0].querySelector('[data-field="note"]').value = '  改过的注解  ';
    await PU.savePricing();
    const keys = Object.keys(st._saved);
    check('保存按文档顺序（顺序=同档决胜偏好序）', keys[0] === 'm-b' && keys[1] === 'm-new', keys);
    check('数值读回+注解 trim+currency CNY', st._saved['m-b'].input === 9 && st._saved['m-b'].note === '改过的注解' && st._saved['m-b'].currency === 'CNY');
    check('新行默认 0 价', st._saved['m-new'].input === 0 && st._saved['m-new'].output === 0);
    check('state.settings.pricing 同步', st.settings.pricing === st._saved);
    check('底行小字确认（不用 alert）+1.6s 自灭计时器', dom.byId.get('pricing-status').textContent === '已保存' && timers.some((t) => t[1] === 1600));
    timers.find((t) => t[1] === 1600)[0]();
    check('自灭只在文案仍是「已保存」时清（期间被别的消息覆盖就不动）', dom.byId.get('pricing-status').textContent === '');
    dom.byId.get('pricing-status').textContent = '别的消息';
    timers.find((t) => t[1] === 1600)[0]();
    check('文案被覆盖 → 自灭不碰', dom.byId.get('pricing-status').textContent === '别的消息');
  }

  /* ---------------- [7b] 官方余额卡 + 价目排序（2026-12 计量面板重做） ----------------
     钉：① 快照秒显（成功/失败/空态三态）；② 刷新逐 provider 查 + 重读快照重画；
     ③ 价目编辑器用过的排前、没用过的沉底但不删；④ 不传 byModel 保持原序（老调用方不变）。 */
  console.log('\n[7b] 官方余额卡 + 价目排序');
  {
    const dom = makeDom(); const st = baseState();
    st.settings.providers = [
      { id: 'ali', name: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      { id: 'ds', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
    ];
    wire(dom, st, {});
    // 成功 + 失败混合快照
    PU.renderUsageBalance({
      ali: { ok: true, available: '12.34', currency: 'CNY', cash: '10.00', at: 1700000000000 },
      ds: { ok: false, error: 'API Key 无效', at: 1700000000000 },
    });
    const html = dom.byId.get('usage-balance').innerHTML;
    check('余额卡：成功行显示 provider 名 + ¥金额 + 现金', /阿里云百炼/.test(html) && /¥12\.34/.test(html) && /现金 ¥10\.00/.test(html), html);
    check('余额卡：失败行明说原因（不冒充有余额）', /DeepSeek/.test(html) && /查询失败：API Key 无效/.test(html), html);
    check('余额卡：带查询时间（fmtWhen）', /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(html), html);
    // 空态
    PU.renderUsageBalance({});
    check('余额卡：空态指路「点刷新」（不空白）', /还没有官方余额记录/.test(dom.byId.get('usage-balance').innerHTML) && /刷新/.test(dom.byId.get('usage-balance').innerHTML));
    PU.renderUsageBalance(null);
    check('余额卡：null 快照也走空态（不炸）', /还没有官方余额记录/.test(dom.byId.get('usage-balance').innerHTML));
  }
  {
    // 刷新：逐 provider 调 fetchBalance，查完重读 getUsageStats 拿新快照重画
    const dom = makeDom(); const st = baseState();
    st.settings.providers = [
      { id: 'ali', name: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      { id: 'ds', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
    ];
    const fetched = [];
    let snap = { ali: { ok: true, available: '1.00', currency: 'CNY', at: 1 } };
    const { calls } = wire(dom, st, {
      fetchBalance: (opts) => { fetched.push(opts.providerId); return Promise.resolve({ ok: true, available: '2.00' }); },
      getUsageStats: () => Promise.resolve({ totalInput: 0, totalOutput: 0, totalCost: 0, byDay: {}, bySession: {}, byModel: {}, pricing: {}, usageBalance: snap }),
    });
    PU.bindDataActions();
    dom.byId.get('usage-balance-refresh').fire('click');
    await tick(); await tick();
    check('刷新：每个 provider 各查一次（ali + ds）', fetched.length === 2 && fetched.includes('ali') && fetched.includes('ds'), fetched);
    check('刷新：查完重读快照重画（余额卡有内容）', /阿里云百炼/.test(dom.byId.get('usage-balance').innerHTML), dom.byId.get('usage-balance').innerHTML);
    check('刷新：按钮复原（可再点）', dom.byId.get('usage-balance-refresh').disabled === false && dom.byId.get('usage-balance-refresh').textContent === '刷新');
  }
  {
    /* 刷新范围 = 一份真源（shared/balance-kind.js）：**只查查得了官方余额的**那几家。
       旧实现遍历全部 providers 且主进程「/deepseek/ 匹配不上就走阿里云」+ baseUrl 缺省回落全局 ——
       于是一个点了 ＋ 却没填的空壳被拿**阿里云的地址与 AccessKey** 查了一轮，看板上就此长出一行
       「未填写 Base URL ¥14.28」（与「阿里云百炼」那行一模一样，2026-12 用户报障）。 */
    const dom = makeDom(); const st = baseState();
    st.settings.providers = [
      { id: 'ali', name: '阿里云百炼', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      { id: 'ds', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' },
      { id: 'zp', name: '智谱', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }, // 查不了官方余额
      { id: 'shell', name: '', baseUrl: '', apiKey: '', model: '' },              // 空壳（点了 ＋ 没填）
    ];
    const fetched = [];
    const { calls } = wire(dom, st, {
      fetchBalance: (opts) => { fetched.push(opts.providerId); return Promise.resolve({ ok: true, available: '3.00', currency: 'CNY' }); },
      getUsageStats: () => Promise.resolve({ totalInput: 0, totalOutput: 0, totalCost: 0, byDay: {}, bySession: {}, byModel: {}, pricing: {}, usageBalance: {} }),
    });
    PU.bindDataActions();
    dom.byId.get('usage-balance-refresh').fire('click');
    await tick(); await tick();
    check('[7b] 刷新只查查得了的两家（自建网关与空壳都不查）',
      fetched.length === 2 && fetched.includes('ali') && fetched.includes('ds'), fetched);
    check('[7b] 查不了的空壳连一次 fetchBalance 都不发（不许把别家的余额记到它名下）',
      !fetched.includes('shell') && !fetched.includes('zp'), fetched);
    // 一家都查不了 → 明说「还没有能查官方余额的模型服务」，不说成「Key 填错了」
    const dom2 = makeDom(); const st2 = baseState();
    st2.settings.providers = [{ id: 'shell', name: '', baseUrl: '', apiKey: '', model: '' }];
    const w2 = wire(dom2, st2, {
      fetchBalance: () => Promise.resolve({ ok: true, available: '9.99' }),
      getUsageStats: () => Promise.resolve({ totalInput: 0, totalOutput: 0, totalCost: 0, byDay: {}, bySession: {}, byModel: {}, pricing: {}, usageBalance: {} }),
    });
    PU.bindDataActions();
    PU.renderUsageBalance({}); // 复位这张卡（真实场景里快照已被 pruneBalanceSnapshots 摘干净）
    dom2.byId.get('usage-balance-refresh').fire('click');
    await tick(); await tick();
    const html2 = dom2.byId.get('usage-balance').innerHTML;
    check('[7b] 一家都查不了 → 一个请求都不发', !names(w2.calls).includes('fetchBalance'), names(w2.calls));
    check('[7b] 一家都查不了 → 明说只支持哪两家（不误导成 Key 填错）',
      /还没有能查官方余额的模型服务/.test(html2) && /阿里云百炼与 DeepSeek 官方/.test(html2), html2);
  }
  {
    // 价目排序：用过的排前（按 tokens 降序），没用过的沉底但不删
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {});
    const pricing = {
      'never-used': { input: 1, output: 1, note: '' },
      'qwen-plus': { input: 2, output: 6, note: '' },
      'deepseek-chat': { input: 1, output: 2, note: '' },
    };
    const byModel = {
      'deepseek-chat': { input: 5000000, output: 1000000 },   // 6M → 第一
      'ali::qwen-plus': { input: 1000000, output: 500000 },   // 1.5M（pk 键以 ::qwen-plus 结尾）→ 第二
    };
    PU.renderPricingEditor(pricing, byModel);
    const rows = dom.byId.get('pricing-editor').querySelectorAll('.pricing-row[data-model]');
    const order = rows.map((r) => r.dataset.model);
    check('价目排序：用过的排前（deepseek-chat 6M 第一，qwen-plus 1.5M 第二）', order[0] === 'deepseek-chat' && order[1] === 'qwen-plus', order);
    check('价目排序：没用过的沉底但不删（never-used 还在，第三）', order[2] === 'never-used' && rows.length === 3, order);
    // 不传 byModel：保持原插入序（老调用方/单测行为不变）
    PU.renderPricingEditor(pricing);
    const order2 = dom.byId.get('pricing-editor').querySelectorAll('.pricing-row[data-model]').map((r) => r.dataset.model);
    check('价目排序：不传 byModel 保持原序（never-used/qwen-plus/deepseek-chat）', order2[0] === 'never-used' && order2[1] === 'qwen-plus' && order2[2] === 'deepseek-chat', order2);
    // pricingUsageRank 纯函数：pk 双向匹配
    const rank = PU.pricingUsageRank({ 'qwen-plus': {}, 'x': {} }, { 'ali::qwen-plus': { input: 100, output: 0 } });
    check('pricingUsageRank：pk 键（ali::qwen-plus）匹配裸键 qwen-plus → 排前', rank[0] === 'qwen-plus' && rank[1] === 'x', rank);
  }

  /* ---------------- [7c] 计量第二刀（2026-12「一样的卡和废」） ----------------
     钉：① 开看板自动查余额（快照旧/无才查，新鲜不查 —— 反复开关不反复出网）；
     ② 刷新后不整库重读（getUsageStats 只调一次）；③ 价目三价（命中价可空=回落输入价，填 0 合法）；
     ④ 费用标签明说缓存命中账。 */
  console.log('\n[7c] 自动余额 + 三价 + 命中标签');
  {
    // 无快照 → 开看板自动查（不等用户手点）
    const dom = makeDom(); const st = baseState();
    st.settings.providers = [{ id: 'ds', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }];
    const { calls } = wire(dom, st, {
      getUsageStats: () => Promise.resolve({ totalInput: 0, totalOutput: 0, totalCost: 0, byDay: {}, bySession: {}, byModel: {}, pricing: {}, usageBalance: {} }),
      fetchBalance: () => Promise.resolve({ ok: true, available: '8.88', currency: 'CNY' }),
    });
    await PU.openUsageDialog();
    await tick(); await tick();
    check('自动余额：无快照开看板即查（不废）', names(calls).includes('fetchBalance'), names(calls));
    check('自动余额：查完余额卡有数（¥8.88）', /8\.88/.test(dom.byId.get('usage-balance').innerHTML), dom.byId.get('usage-balance').innerHTML);
    check('自动余额：不整库重读（getUsageStats 只调一次 —— 刷卡不连坐全库）', calls.filter((c) => c[0] === 'getUsageStats').length === 1, calls.filter((c) => c[0] === 'getUsageStats').length);
  }
  {
    // 快照新鲜（5 分钟内）→ 不查（反复开关看板不反复出网）
    const dom = makeDom(); const st = baseState();
    st.settings.providers = [{ id: 'ds', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }];
    const { calls } = wire(dom, st, {
      getUsageStats: () => Promise.resolve({ totalInput: 0, totalOutput: 0, totalCost: 0, byDay: {}, bySession: {}, byModel: {}, pricing: {},
        usageBalance: { ds: { ok: true, available: '1.00', currency: 'CNY', at: Date.now() - 60000 } } }),
      fetchBalance: () => Promise.resolve({ ok: true }),
    });
    await PU.openUsageDialog();
    await tick(); await tick();
    check('自动余额：快照新鲜（1 分钟前）不查', !names(calls).includes('fetchBalance'), names(calls));
    check('自动余额：新鲜快照秒显', /1\.00/.test(dom.byId.get('usage-balance').innerHTML));
  }
  {
    // 快照旧（>5 分钟）→ 查
    const dom = makeDom(); const st = baseState();
    st.settings.providers = [{ id: 'ds', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }];
    const { calls } = wire(dom, st, {
      getUsageStats: () => Promise.resolve({ totalInput: 0, totalOutput: 0, totalCost: 0, byDay: {}, bySession: {}, byModel: {}, pricing: {},
        usageBalance: { ds: { ok: true, available: '1.00', currency: 'CNY', at: Date.now() - 10 * 60000 } } }),
      fetchBalance: () => Promise.resolve({ ok: true, available: '2.00', currency: 'CNY' }),
    });
    await PU.openUsageDialog();
    await tick(); await tick();
    check('自动余额：快照旧（10 分钟前）→ 查', names(calls).includes('fetchBalance'), names(calls));
    check('自动余额：查完显示新数（2.00 覆盖旧快照 1.00）', /2\.00/.test(dom.byId.get('usage-balance').innerHTML), dom.byId.get('usage-balance').innerHTML);
  }
  {
    // 三价编辑器：渲染带命中价、保存读第三格（空=不写字段，0 合法）
    const dom = makeDom(); const st = baseState();
    const { calls } = wire(dom, st, { updatePricing: (p) => { st._saved = p; return Promise.resolve({ ok: true }); } });
    PU.renderPricingEditor({
      'm-a': { input: 2, cacheInput: 0.2, output: 3, note: 'n' },
      'm-b': { input: 1, output: 2, note: '' },
    });
    const rows = dom.byId.get('pricing-editor').querySelectorAll('.pricing-row[data-model]');
    const ciA = rows[0].querySelector('[data-field="cacheInput"]');
    const ciB = rows[1].querySelector('[data-field="cacheInput"]');
    check('三价：有 cacheInput 的行第三格显示 0.2', ciA && ciA.value === '0.2', ciA && ciA.value);
    check('三价：没配的行第三格空（回落输入价）', ciB && ciB.value === '', ciB && ciB.value);
    // 保存：m-a 带 cacheInput，m-b 不带；再给 m-b 填 0（合法价）
    ciB.value = '0';
    await PU.savePricing();
    check('三价保存：m-a 的 cacheInput 0.2 落表', st._saved['m-a'].cacheInput === 0.2, st._saved['m-a']);
    check('三价保存：m-b 填 0 是合法价（免费命中）', st._saved['m-b'].cacheInput === 0, st._saved['m-b']);
    // 清空第三格 → 不写字段（老口径）。注意：保存后编辑器重画（第三刀新语义），
    // 旧行引用已脱离 DOM —— 必须重取活行再改，改孤儿节点等于没改。
    const ciA2 = dom.byId.get('pricing-editor').querySelectorAll('.pricing-row[data-model]')[0].querySelector('[data-field="cacheInput"]');
    ciA2.value = '';
    await PU.savePricing();
    check('三价保存：清空第三格 → 不写 cacheInput 字段（回落输入价）', !('cacheInput' in st._saved['m-a']), st._saved['m-a']);
  }
  {
    // 费用标签：有缓存命中账时明说（含多少命中、按折扣价计）
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {
      getUsageStats: () => Promise.resolve({ totalInput: 1000000, totalOutput: 500000, totalCost: 3.56, byDay: {}, bySession: {}, byModel: {},
        unpricedInput: 0, unpricedOutput: 0, cacheHitInput: 800000, pricing: {}, usageBalance: { ds: { ok: true, available: '1', at: Date.now() } } }),
    });
    await PU.openUsageDialog();
    const label = dom.byId.get('usage-total-cost-label').textContent;
    check('命中标签：明说含 800K 缓存命中输入（按折扣价计）', /800\.0K/.test(label) && /缓存命中/.test(label) && /折扣价/.test(label), label);
  }

  /* ---------------- [7d] 价目折叠（2026-12 计量第三刀「不还是一堆我用都没用过的模型摆着」） ----------------
     钉：① 没用过的键收进折叠区（主列表只留用过的）；② 用过的快照键照摆（用户真在用的账）；
     ③ 折叠区的行仍在 DOM（savePricing 全量读，账本一分不丢）；④ 保存后重画（删掉的键立即消失）；
     ⑤ 不传 byModel 不折叠（老调用方行为逐字不变）。 */
  console.log('\n[7d] 价目折叠：没用过的收进「其他模型」');
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { updatePricing: (p) => { st._saved = p; return Promise.resolve({ ok: true }); } });
    const pricing = {
      'qwen-plus': { input: 0.8, output: 2, note: '' },
      'qwen-plus-2025-01-25': { input: 0.8, output: 2, note: '' },
      'qwen-plus-2025-07-14': { input: 0.8, output: 2, note: '' },
      'qwen-max': { input: 2.4, output: 9.6, note: '' },
    };
    const byModel = {
      'ali::qwen-plus': { input: 1000, output: 500 },
      'ali::qwen-plus-2025-07-14': { input: 100, output: 50 }, // 用过的快照：照摆
    };
    PU.renderPricingEditor(pricing, byModel);
    const editor = dom.byId.get('pricing-editor');
    const det = editor.children.find((c) => c.tagName === 'DETAILS');
    const mainRows = editor.children.filter((c) => c.classList.contains('pricing-row') && c.dataset.model);
    check('折叠：主列表只留用过的 2 个（含用过的快照）', mainRows.length === 2 && mainRows.some((r) => r.dataset.model === 'qwen-plus-2025-07-14'), mainRows.map((r) => r.dataset.model));
    check('折叠：存在「其他模型」折叠区', !!det && /其他模型/.test(det.children[0].textContent), det && det.children[0].textContent);
    check('折叠：摘要报数（2 个没用过，含 1 个快照）', /2 个没用过/.test(det.children[0].textContent) && /1 个带日期/.test(det.children[0].textContent), det.children[0].textContent);
    const foldedRows = det.querySelectorAll('.pricing-row[data-model]');
    check('折叠：没用过的 2 个在折叠区里（不删，账本还在）', foldedRows.length === 2 && foldedRows.some((r) => r.dataset.model === 'qwen-plus-2025-01-25') && foldedRows.some((r) => r.dataset.model === 'qwen-max'), foldedRows.map((r) => r.dataset.model));
    // 保存：折叠区的行也要进表（querySelectorAll 全量读，账本一分不丢）
    await PU.savePricing();
    check('折叠：保存把折叠区的键也落表（4 个键一个不少）', Object.keys(st._saved).length === 4 && st._saved['qwen-max'].input === 2.4, Object.keys(st._saved));
    // 删掉折叠区里的一行再保存 → 重画后该键从界面消失。
    // 保存后编辑器重画，foldedRows 里的引用已脱离 DOM —— 重取活行再删。
    const maxRow = dom.byId.get('pricing-editor').querySelectorAll('.pricing-row[data-model]').find((r) => r.dataset.model === 'qwen-max');
    maxRow.remove();
    await PU.savePricing();
    check('折叠：删除+保存后键从表里消失', !('qwen-max' in st._saved) && Object.keys(st._saved).length === 3, Object.keys(st._saved));
    const allRowsAfter = dom.byId.get('pricing-editor').querySelectorAll('.pricing-row[data-model]');
    check('折叠：保存后重画，删掉的行立即从界面消失（不摆着骗人）', !allRowsAfter.some((r) => r.dataset.model === 'qwen-max'), allRowsAfter.map((r) => r.dataset.model));
  }
  {
    // 不传 byModel：不折叠（老调用方/单测行为逐字不变）
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {});
    PU.renderPricingEditor({ 'm-a': { input: 1, output: 2, note: '' }, 'm-b': { input: 3, output: 4, note: '' } });
    const editor = dom.byId.get('pricing-editor');
    check('折叠：不传 byModel 不折叠（原序全摆，老行为）', !editor.children.some((c) => c.tagName === 'DETAILS') && editor.querySelectorAll('.pricing-row[data-model]').length === 2);
  }
  {
    // isSnapshotKey 判定（与主进程同一份真源）
    check('isSnapshotKey：日期尾巴认快照', PU.isSnapshotKey('qwen-plus-2025-01-25') === true && PU.isSnapshotKey('ali::qwen3.6-plus-2026-04-02') === true);
    check('isSnapshotKey：主力型号/-latest/preview 不误伤', PU.isSnapshotKey('qwen-plus') === false && PU.isSnapshotKey('qwen-plus-latest') === false && PU.isSnapshotKey('qwen3.7-max-preview') === false);
  }

  /* ---------------- [7] 防误删：两段式确认（2026-12「我怕手滑点错」） ----------------
     钉五件事：① 第一次点零 IPC 且按钮变红说话；② 4 秒内再点同一下才执行（confirm 仍是第二道）；
     ③ 超时自动复原（复原后再点=重新武装，不是执行）；④ 点别处立刻解除；⑤ 同时只武装一个按钮。 */
  console.log('\n[7] 防误删两段式');
  {
    const dom = makeDom(); const st = baseState();
    let clock = 1000;
    const { calls, confirms } = wire(dom, st, {
      dataClearDebug: () => Promise.resolve({ ok: true, removed: 3, bytes: 1024 }),
      dataSummary: () => Promise.resolve(summaryFixture()),
    }, { now: () => clock, clearTimeout: () => {} });
    PU.bindDataActions();
    const btn = dom.byId.get('data-clear-debug');
    btn.textContent = '清除调试日志';
    btn.fire('click'); await tick();
    check('第一次点：一个 IPC 都不发、不弹 confirm', !names(calls).includes('dataClearDebug') && confirms.length === 0, names(calls));
    check('第一次点：按钮变红说话（arming + 再点一次）', btn.classList.contains('arming') && /再点一次/.test(btn.textContent), btn.textContent);
    check('第一次点：状态行说明怎么取消', /点别处或等 4 秒/.test(dom.byId.get('data-status').textContent));
    clock += 1000; // 4 秒内
    btn.fire('click'); await tick();
    check('4 秒内再点同一下：真执行（confirm 第二道仍在）', names(calls).includes('dataClearDebug') && confirms.length === 1 && /已清除 3 份/.test(dom.byId.get('data-status').textContent), names(calls));
    check('执行后按钮复原（不留热按钮）', !btn.classList.contains('arming') && btn.textContent === '清除调试日志', btn.textContent);
  }
  {
    const dom = makeDom(); const st = baseState();
    let clock = 1000; const fired = [];
    const { calls } = wire(dom, st, {
      dataClearDebug: () => Promise.resolve({ ok: true, removed: 1, bytes: 1 }),
      dataSummary: () => Promise.resolve(summaryFixture()),
    }, {
      now: () => clock,
      setTimeout: (fn, ms) => { fired.push([fn, ms]); return fired.length; },
      clearTimeout: () => {},
    });
    PU.bindDataActions();
    const btn = dom.byId.get('data-clear-debug');
    btn.textContent = '清除调试日志';
    btn.fire('click'); await tick();
    check('武装挂的是 4 秒定时器', fired.some((t) => t[1] === 4000), fired.map((t) => t[1]));
    clock += 4001;
    fired.find((t) => t[1] === 4000)[0](); // 过期回调
    check('超时自动复原', !btn.classList.contains('arming') && btn.textContent === '清除调试日志', btn.textContent);
    btn.fire('click'); await tick();
    check('复原后再点 = 重新武装（不是执行）', !names(calls).includes('dataClearDebug') && btn.classList.contains('arming'), names(calls));
  }
  {
    const dom = makeDom(); const st = baseState();
    const { calls } = wire(dom, st, {
      dataClearDebug: () => Promise.resolve({ ok: true, removed: 1, bytes: 1 }),
      dataClearLogs: () => Promise.resolve({ ok: true, removed: 1, bytes: 1 }),
      dataSummary: () => Promise.resolve(summaryFixture()),
    }, { clearTimeout: () => {} });
    PU.bindDataActions();
    const a = dom.byId.get('data-clear-debug'); const b = dom.byId.get('data-clear-logs');
    a.textContent = '清除调试日志'; b.textContent = '清除运行日志';
    a.fire('click'); await tick();
    check('捕获阶段监听已挂（点别处解除的前提）', dom.docListeners.some((l) => l[0] === 'click' && l[2] === true));
    dom.doc.fireDoc('click', { target: dom.byId.get('data-refresh') });
    check('点别处立刻解除武装', !a.classList.contains('arming') && a.textContent === '清除调试日志', a.textContent);
    a.fire('click'); await tick();
    b.fire('click'); await tick();
    check('同时只武装一个：武装 B 解除 A', !a.classList.contains('arming') && b.classList.contains('arming'), [a.className, b.className]);
    b.fire('click'); await tick();
    check('B 第二下执行的是 B 的动作（不是 A 的）', names(calls).includes('dataClearLogs') && !names(calls).includes('dataClearDebug'), names(calls));
  }
  {
    // 直调（无 DOM 元素）不拦：防误删是 UI 护栏，不该把功能本身挡死
    const dom = makeDom(); const st = baseState();
    const { calls } = wire(dom, st, { dataClearDebug: () => Promise.resolve({ ok: true, removed: 1, bytes: 1 }), dataSummary: () => Promise.resolve(summaryFixture()) });
    await PU.clearDebugLogs();
    check('直调函数不受两段式影响（confirm 仍把关）', names(calls).includes('dataClearDebug'), names(calls));
  }

  /* ---------------- [16] 出网台账查看器（2026-12「为什么我自己不可以读」） ----------------
     钉的语义：只递卷号不递路径 / 读不到要说话（空表≠读不到）/ 不丢行（解析不出的行照画）/
     筛选只影响显示 / 点行展开原始记录 / 整个查看器零破坏性 IPC。 */
  console.log('\n[16] 出网台账查看器');
  const egRow = (time, kind, host, extra) => ({
    time, fields: Object.assign({ kind, host }, extra || {}),
    raw: time + ' EGRESS kind=' + kind + ' host=' + host,
  });
  {
    const dom = makeDom(); const st = baseState();
    const { calls } = wire(dom, st, {
      egressVolumes: () => Promise.resolve({ ok: true, volumes: [{ vol: 0, name: 'egress.log', bytes: 900 }, { vol: 1, name: 'egress.log.1', bytes: 524288 }] }),
      egressRead: (v) => Promise.resolve({ ok: true, vol: v, total: 2, truncated: false, rows: [
        egRow('2026-12-05T10:00:00.000Z', 'chat', 'api.example.com', { model: 'm1', bytes: '2048', imgs: '2' }),
        egRow('2026-12-05T09:00:00.000Z', 'balance', 'business.aliyuncs.com'),
      ] }),
    });
    await PU.refreshEgress();
    PU.bindEgressViewer(); // 接线：换卷/筛选的 change 监听（刷新钮本块直调 refreshEgress，不靠它）
    check('刷新只调两个只读通道（零破坏性 IPC）', names(calls).join(',') === 'egressVolumes,egressRead', names(calls));
    check('egressRead 只递整数卷号（默认当前卷 0）', calls[1][1] === 0, calls[1]);
    const volSel = dom.byId.get('egress-vol');
    check('卷下拉列出活卷与封卷', volSel.children.length === 2 && /当前卷/.test(volSel.children[0].textContent) && /第 1 卷/.test(volSel.children[1].textContent), volSel.children.map((c) => c.textContent));
    const view = dom.byId.get('egress-view');
    const wraps = view.querySelectorAll('.egress-row-wrap');
    check('两行都画出来（新→旧顺序来自主进程，这里不重排）', wraps.length === 2 && /api\.example\.com/.test(wraps[0].textContent), wraps.length);
    check('行是 type=button（设置页是 form，默认 submit 会顺手保存关窗）', wraps[0].querySelector('.egress-row').type === 'button');
    check('种类说人话（chat→聊天）', /聊天/.test(wraps[0].textContent) && /余额/.test(wraps[1].textContent));
    check('字节数走 fmtBytes、带图行标图数', /2\.0 KB/.test(wraps[0].textContent) && /2 图/.test(wraps[0].textContent), wraps[0].textContent);
    const raw0 = wraps[0].querySelector('.egress-raw');
    check('原始行默认收起', raw0.hidden === true);
    wraps[0].querySelector('.egress-row').fire('click');
    check('点行展开原始记录（取证字段可见）', raw0.hidden === false && /EGRESS kind=chat/.test(raw0.textContent));
    wraps[0].querySelector('.egress-row').fire('click');
    check('再点收起', raw0.hidden === true);
    check('状态行报总条数', /共 2 条/.test(dom.byId.get('egress-status').textContent), dom.byId.get('egress-status').textContent);
    // 筛选：只影响显示，不清数据
    dom.byId.get('egress-kind').value = 'balance';
    PU.renderEgressRows();
    check('按种类筛选只剩余额行', view.querySelectorAll('.egress-row-wrap').length === 1 && /business\.aliyuncs\.com/.test(view.textContent));
    dom.byId.get('egress-kind').value = '';
    PU.renderEgressRows();
    check('换回全部种类两行都在（筛选不丢数据）', view.querySelectorAll('.egress-row-wrap').length === 2);
    // 换卷：change 事件只递所选卷号
    volSel.value = '1';
    volSel.fire('change'); await tick(); await tick();
    check('换卷递的是所选卷号 1', calls.some((c) => c[0] === 'egressRead' && c[1] === 1), calls.filter((c) => c[0] === 'egressRead'));
  }
  {
    // 读不到要说话：ok:false 原样显示原因，绝不静默画空表
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {
      egressVolumes: () => Promise.resolve({ ok: true, volumes: [] }),
      egressRead: () => Promise.resolve({ ok: false, vol: 0, error: '还没有台账（本机还没发过请求，或台账被关了）' }),
    });
    await PU.refreshEgress();
    check('读不到显示原因（不是空表装没事）', /还没有台账/.test(dom.byId.get('egress-view').textContent), dom.byId.get('egress-view').textContent);
    check('无卷时下拉给「尚无文件」占位', /尚无文件/.test(dom.byId.get('egress-vol').children[0].textContent));
  }
  {
    // 不丢行：主进程解析不出的行（fields 空）在「全部种类」下照画，raw 原文可见
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {
      egressVolumes: () => Promise.resolve({ ok: true, volumes: [{ vol: 0, name: 'egress.log', bytes: 10 }] }),
      egressRead: () => Promise.resolve({ ok: true, vol: 0, total: 1, truncated: false, rows: [{ time: '', fields: {}, raw: '一行怪东西（外部工具写的）' }] }),
    });
    await PU.refreshEgress();
    const wrap = dom.byId.get('egress-view').querySelector('.egress-row-wrap');
    check('解析不出的行不吞（未知种类照画）', !!wrap && /未知/.test(wrap.textContent));
    wrap.querySelector('.egress-row').fire('click');
    check('怪行的原文可展开核对', /一行怪东西/.test(wrap.querySelector('.egress-raw').textContent));
  }
  {
    // IPC 抛错也要说话（渲染层 catch 兜底），且截断要明说
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {
      egressVolumes: () => Promise.reject(new Error('通道炸了')),
      egressRead: () => Promise.resolve({ ok: true, vol: 0, total: 9000, truncated: true, rows: [egRow('2026-12-05T10:00:00.000Z', 'chat', 'h')] }),
    });
    await PU.refreshEgress();
    check('卷列表失败显示原因', /通道炸了/.test(dom.byId.get('egress-status').textContent), dom.byId.get('egress-status').textContent);
    check('截断明说（共 9000 条只显示最新 N 条）', /共 9000 条/.test(dom.byId.get('egress-status').textContent) && /只显示最新 1 条/.test(dom.byId.get('egress-status').textContent), dom.byId.get('egress-status').textContent);
  }
  {
    // 接线静态护栏：html 三控件两面 + preload 两通道 + app.js 喂依赖 + ipc 注册（改接线必红）
    const fsx = require('fs');
    const read = (p) => fsx.readFileSync(path.join(__dirname, '..', p), 'utf8');
    const html = read('src/renderer/index.html');
    check('html：卷/种类选择 + 刷新钮 + 视图 + 状态行都在', ['egress-vol', 'egress-kind', 'egress-refresh', 'egress-view', 'egress-status'].every((id) => html.includes('id="' + id + '"')));
    const pre = read('src/preload/preload.js');
    check('preload：两条只读通道已桥接', pre.includes("invoke('egress:volumes')") && pre.includes("invoke('egress:read', vol)"));
    const ipc = read('src/main/ipc.js');
    check('ipc：两条 handler 已注册且走 egress 模块（不在 ipc 里拼路径）', ipc.includes("ipcMain.handle('egress:volumes'") && ipc.includes("ipcMain.handle('egress:read'") && ipc.includes('egress.readVolume(vol)'));
    const app = read('src/renderer/app.js');
    check('app.js：api 依赖已喂（egressVolumes/egressRead）', app.includes('egressVolumes: () => window.api.egressVolumes()') && app.includes('egressRead: (v) => window.api.egressRead(v)'));
  }

  /* ---------------- CSS 反向钉：数据行按钮不许被 dialog button 的胶囊皮吃掉 ----------------
     现场（用户截图，「明文备份快照」那一行）：字上浮着一个巨大的透明胶囊。
     不是渲染层写错了文案，也不是 tooltip：hover 的整行高亮被画成了药丸。
     成因：行是 <button>（可点开目录），而 `dialog button { … }` 里的 border-radius: 999px
     属于「本规则没声明就挡不住的属性」—— .data-row.openable 复位了 border / background /
     padding / white-space，**唯独漏了圆角**（它 (0,2,0) 只压得住自己写了的那些属性）。
     行越高越像胶囊，只有一行字时活脱脱就是「一枚巨大的透明按钮」。
     钉两件事：① 漏源还在（dialog button 确实给 999px —— 否则这条护栏是空转）；
              ② 两族行按钮（.data-row.openable / .egress-row）自己写了 border-radius: 0。 */
  {
    const fsx = require('fs');
    const css = fsx.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'styles.css'), 'utf8');
    // 同一个选择器在文件里可能有多条规则（.data-row.openable 还有一条 transition 白名单）—— 全捞出来拼上
    const blocksOf = (sel) => {
      const out = [];
      let i = 0;
      while ((i = css.indexOf(sel + ' {', i)) >= 0) {
        const j = css.indexOf('}', i);
        if (j < 0) break;
        out.push(css.slice(i, j));
        i = j + 1;
      }
      return out.join('\n');
    };
    check('漏源还在：dialog button 给的是 999px 胶囊（护栏不是空转）',
      /border-radius:\s*999px/.test(blocksOf('dialog button')), blocksOf('dialog button'));
    check('数据行复位了圆角（hover 高亮是直角行，不是巨大药丸）',
      /border-radius:\s*0/.test(blocksOf('.data-row.openable')), blocksOf('.data-row.openable'));
    check('出网台账行同样复位（同一层皮，同一个错法）',
      /border-radius:\s*0/.test(blocksOf('.egress-row')), blocksOf('.egress-row'));
  }

  console.log('\nPRIVACY-USAGE-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})();
