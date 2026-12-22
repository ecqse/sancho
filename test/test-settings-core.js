// test/test-settings-core.js — 设置窗核心一族（拆 app.js 第十三刀搬入 settings-core.js）的单测
// （纯 node：node test/test-settings-core.js）
//
// 测的是**模块本体**（require 直调，不经 app.js）。这一族此前全仓 0 条断言（只有 e2e 走真路径），
// 而它背着三个实锤事故/语义，这里钉的全是「错法不报错、但用户拿到的东西不对」：
//   · **切接口串号**（switchSettingsProvider）：select 刚切换时表单还装着旧接口数据，
//     syncFieldsToProvider 必须写回 activeSettingsProviderId（切换前记录的 id），
//     用 select 当前值会把旧数据灌进新接口；
//   · **留空 = 不改动**（apiKey / akSecret / 模型框）：主进程只下发 hasApiKey 布尔，
//     空框写回会把已保存的 Key/模型静默冲掉；
//   · **立即落盘 + 拒绝要说话**（persistProviderChanges）：增删接口不依赖「保存」按钮，
//     被拒（加密不可用又不许明文）静默 = 用户以为加上了、重启后不见；
//   · 分段控件值语义（批次 19）：白名单外回落默认、按钮数对不上当场喊、⚡ 取向真源是隐藏输入；
//   · 权限开关失败弹回 + 只重画一行（整段 innerHTML 丢焦点/委托失效，e2e 实测抓过）；
//   · 明文 http 告警：回环不警告（噪音化 = 被无视）、每 URL 只提示一次；
//   · saveSettings 载荷归一：罚项 clamp [-2,2]、空框 null、上限回落默认、保存成功抹内存明文 Key、
//     加密被拒勾选框退回原样。
const path = require('path');
const SC = require(path.join(__dirname, '..', 'src', 'renderer', 'settings-core.js'));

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

/* ---------------- 记录式 DOM 桩（教训沿用 test-scroll-map / test-ui-surfaces） ----------------
   · innerHTML='' 必须真清空 children；innerHTML=html 浅解析开标签建一层平铺节点（够查按钮/行）
   · .id 属性赋值与 setAttribute('id') 都要认（test-scroll-map 桩教训②）
   · clientHeight/几何每组显式设，不吃默认（test-scroll-map 桩教训①） */
function makeNode(tag) {
  const node = {
    tagName: String(tag || 'div').toUpperCase(), children: [], parentNode: null,
    dataset: {}, attrs: {}, style: {}, hidden: false, disabled: false, checked: false, open: false,
    value: '', placeholder: '', textContent: '', className: '', id: '',
    scrollTop: 0, scrollHeight: 0, clientHeight: 300, offsetHeight: 40, _rectTop: 0,
    _html: '', _listeners: {}, _shown: 0, _closed: 0, _scrollTo: [],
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
      if (k === 'class') { node.className = String(v); String(v).split(/\s+/).forEach((c) => c && node.classList._set.add(c)); }
      if (k.startsWith('data-')) node.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(v);
    },
    getAttribute(k) { return node.attrs[k]; },
    get firstChild() { return node.children[0] || null; },
    appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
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
    getBoundingClientRect() { return { top: node._rectTop }; },
    scrollTo(o) { node._scrollTo.push(o); if (o && typeof o.top === 'number') node.scrollTop = o.top; },
    scrollBy(o) { if (o && typeof o.top === 'number') node.scrollTop += o.top; },
    scrollIntoView() {},
    showModal() { node._shown++; },
    close() { node._closed++; },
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
      node.children.length = 0;
      if (v) parseShallow(String(v), node); // parseShallow 已把子节点挂到 node，别再 appendChild（会重复）
    },
    get innerHTML() { return node._html; },
  };
  return node;
}
function match(n, sel) {
  sel = String(sel).trim();
  if (sel.startsWith('#')) return n.id === sel.slice(1) || n.attrs.id === sel.slice(1);
  if (sel.startsWith('.')) return n.classList.contains(sel.slice(1)) || n.className.split(/\s+/).includes(sel.slice(1));
  // input[data-perm="x"] 形状
  const m = sel.match(/^([a-zA-Z]+)?\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/);
  if (m) {
    if (m[1] && n.tagName !== m[1].toUpperCase()) return false;
    const k = m[2];
    const got = k.startsWith('data-') ? n.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] : n.attrs[k];
    if (got === undefined) return false;
    return m[3] === undefined || got === m[3];
  }
  return n.tagName === sel.toUpperCase();
}
function matchChain(n, parts) {
  if (!match(n, parts[parts.length - 1])) return false;
  let i = parts.length - 2, p = n.parentNode;
  while (i >= 0 && p) { if (match(p, parts[i])) i--; p = p.parentNode; }
  return i < 0;
}
function parseShallow(html, parent) {
  // 按开/闭标签栈建**真嵌套**（test-ui-surfaces 的平铺桩在这里不够用：
  // paintPermRow 走 el.closest('.perm-row')，input 必须真挂在 label 下，否则全是假红）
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
    while ((a = are.exec(attrs))) n.setAttribute(a[1], a[2]);
    if (/\bchecked\b/.test(attrs) && !/checked="/.test(attrs)) n.checked = true;
    stack[stack.length - 1].appendChild(n);
    if (!selfClose) stack.push(n);
  }
  return root.children.slice();
}
function makeDom() {
  const byId = new Map();
  const root = makeNode('body');
  const reg = (id, tag) => { const n = makeNode(tag || 'div'); n.id = id; byId.set(id, n); root.appendChild(n); return n; };
  // 设置窗核心用到的全部 id（侦察清单 55 个 + 分段控件 4 个 + 导航）
  const IDS = ['settings-dialog', 'provider-select', 'provider-select-label', 'provider-menu', 'del-provider',
    'set-provider-name', 'set-baseurl', 'set-apikey', 'set-model', 'baseurl-hint', 'baseurl-warn',
    'set-protocol', 'protocol-hint', // 2026-12 多协议：协议下拉 + 官方协议填法提示（index.html 真 DOM 里有）
    'settings-status', 'model-picker', 'model-picker-list', 'fetch-models',
    'set-temp', 'set-system', 'set-greetings',
    // 罚项 set-fpen/set-ppen 已删（2026-12）；余额查询保留（用户明确要），两框仍在
    'set-akid', 'set-aksecret',
    'set-workspace', 'set-docdir', 'set-deny-paths', 'set-debug', 'set-plaintext', 'set-content-protect', 'set-close-guard',
    'set-autotitle', 'set-encrypt-sessions', 'set-mask-secrets', 'set-mask-tool-out',
    'session-enc-note', 'set-debug-text', 'set-debug-resp',
    'data-status', 'data-summary', 'data-describe', 'debug-panel', 'set-flash', 'set-maxrounds',
    'set-context-window', 'set-vision',
    'set-retention', 'set-retention-sessions', 'retention-note', 'perm-list', 'perm-status', 'perm-reset',
    'key-security', 'set-theme', 'set-startup', 'theme-seg', 'startup-seg', 'retention-seg'];
  // set-provider-name 是 **span**（2026-12：名称不再让用户输入 —— 它现在是「由 Base URL 推出来的
  // 显示名」那一行，index.html 里就是 span）。桩里若还当 input，断言就会去读一个不存在的 .value，
  // 那样「名字由地址推」这条永远测不到（值恒为 undefined）。
  for (const id of IDS) reg(id, id === 'settings-dialog' ? 'dialog' : (id === 'set-provider-name' ? 'span' : (/^set-/.test(id) ? 'input' : 'div')));
  // provider-select 里要有 caret 子节点（renderProviderSelect 查 .mini-select-caret）
  const caret = makeNode('span'); caret.className = 'mini-select-caret'; caret.classList.add('mini-select-caret');
  byId.get('provider-select').appendChild(caret);
  // 四个分段控件各造按钮（data-* 与白名单对齐）
  const segBtns = (segId, attr, vals) => {
    const seg = byId.get(segId);
    for (const v of vals) {
      const b = makeNode('button');
      b.className = 'seg-btn'; b.classList.add('seg-btn');
      b.dataset[attr] = v;
      seg.appendChild(b);
    }
  };
  segBtns('theme-seg', 'themeOpt', ['light', 'dark', 'system']);
  segBtns('startup-seg', 'startupOpt', ['new', 'last']);
  segBtns('retention-seg', 'retentionOpt', ['7d', '30d', '90d', 'forever']);
  // 导航：.settings-body + 两个 .setnav-item + 两个分区
  const body = makeNode('div'); body.className = 'settings-body'; body.classList.add('settings-body'); root.appendChild(body);
  const secA = makeNode('section'); secA.id = 'sec-api'; body.appendChild(secA);
  const secB = makeNode('details'); secB.id = 'sec-privacy'; body.appendChild(secB);
  const navBtns = [];
  for (const goto of ['sec-api', 'sec-privacy']) {
    const b = makeNode('button'); b.className = 'setnav-item'; b.classList.add('setnav-item');
    b.dataset.goto = goto; root.appendChild(b); navBtns.push(b);
  }
  const nav = makeNode('div'); nav.className = 'settings-nav'; nav.classList.add('settings-nav'); root.appendChild(nav);
  const foot = makeNode('div'); foot.className = 'settings-foot'; foot.classList.add('settings-foot'); root.appendChild(foot);
  const doc = {
    createElement: (t) => makeNode(t),
    getElementById: (id) => byId.get(id) || root.querySelector('#' + id),
    querySelector(sel) {
      if (sel.startsWith('#')) return byId.get(sel.slice(1)) || root.querySelector(sel);
      return root.querySelector(sel);
    },
    querySelectorAll(sel) { return root.querySelectorAll(sel); },
  };
  return { doc, root, byId, body, navBtns, nav, foot, $: (sel) => doc.querySelector(sel) };
}
function makeRaf() {
  const q = [];
  return {
    raf: (fn) => { q.push(fn); return q.length; },
    flush() { const b = q.splice(0); b.forEach((fn) => fn()); },
    pending: () => q.length,
  };
}
function baseState() {
  return {
    settings: {
      activeProviderId: 'p1',
      providers: [
        { id: 'p1', name: '接口一', baseUrl: 'https://a.example/v1', model: 'm-one', hasApiKey: true },
        { id: 'p2', name: '接口二', baseUrl: 'https://b.example/v1', model: 'm-two', hasApiKey: false },
      ],
      theme: 'system', startupMode: 'new', retention: 'forever', permissions: {},
    },
    providerModels: {}, retentionTiers: [
      { key: '7d', name: '7 天', days: 7 }, { key: '30d', name: '30 天', days: 30 },
      { key: '90d', name: '90 天', days: 90 }, { key: 'forever', name: '永久', days: 0 },
    ],
    retentionReport: null, permissionCaps: [
      { key: 'net', name: '联网请求', desc: '允许发出网络请求' },
      { key: 'clip', name: '写剪贴板', desc: '允许复制' },
    ],
    secureStorage: true, sessionsLocked: false,
  };
}
function wire(dom, st, api, extra) {
  const clock = makeRaf();
  const warns = [];
  const errors = [];
  SC.configure(Object.assign({
    document: dom.doc, raf: clock.raf,
    $: dom.$,
    state: st,
    api: api || {},
    themeModes: ['light', 'dark', 'system'],
    iconCaret: '<svg id="caret"></svg>',
    escapeHtml: (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    prettyModel: (id) => id,
    modelNote: () => '',
    activeProvider: () => (st.settings.providers || []).find((p) => p.id === st.settings.activeProviderId),
    parseContextWindow: (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 4096 && n <= 2000000 ? n : null; },
    applyTheme: () => {}, updateComposerModel: () => {}, updateBalanceUI: () => {},
    renderMessages: () => {}, showComposerWarn: (m) => warns.push(m),
    fmtWhen: (ms) => (ms ? 'T' + ms : '—'), fmtBytes: (n) => n + 'B',
    intOr: (raw, d, min, max) => { const n = parseInt(String(raw == null ? '' : raw).trim(), 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; },
    renderSessionEncNote: () => {}, setDataStatus: () => {}, renderDataSummary: () => {},
    router: null,
    // 显示名真源（2026-12）：设置页的服务商下拉与「显示名」那一行都走它。
    // 不喂进去 = 回落老的 p.name||p.id，那这一批的断言就等于没测（所以这里喂真身）。
    providerNames: require(path.join(__dirname, '..', 'src', 'shared', 'provider-names.js')),
    console: { error: (m) => errors.push(m) },
  }, extra || {}));
  return { clock, warns, errors };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

/* ---------------- [1] 切接口串号（实锤事故） ---------------- */
console.log('\n[1] switchSettingsProvider / sync 双向');
{
  const dom = makeDom(); const st = baseState();
  wire(dom, st, {});
  SC.openSettings();
  /* 显示名（2026-12 用户拍板「模型服务的名称不要给用户自己输了」）：那一行现在是**只读的 span**，
     内容由 Base URL 推（src/shared/provider-names.js）。所以这里量的是 textContent，不是 .value。 */
  check('打开后从已保存的活跃接口开始编辑（Base URL 是 p1 的）',
    dom.byId.get('set-baseurl').value === 'https://a.example/v1', dom.byId.get('set-baseurl').value);
  check('显示名 = 由 Base URL 推出来的那个（a.example），且是只读的 span 不是输入框',
    dom.byId.get('set-provider-name').textContent === 'a.example' && dom.byId.get('set-provider-name').tagName === 'SPAN',
    [dom.byId.get('set-provider-name').textContent, dom.byId.get('set-provider-name').tagName]);
  check('apiKey 框留空 + placeholder 说明「留空即不修改」', dom.byId.get('set-apikey').value === '' && /留空/.test(dom.byId.get('set-apikey').placeholder));
  // 用户把接口一的地址改成阿里云百炼，然后切到接口二
  dom.byId.get('set-baseurl').value = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
  SC.switchSettingsProvider('p2');
  check('切换把编辑写回**旧**接口（串号 bug 的正向）',
    st.settings.providers[0].baseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1', st.settings.providers[0].baseUrl);
  check('新接口没被旧数据灌入', st.settings.providers[1].baseUrl === 'https://b.example/v1', st.settings.providers[1].baseUrl);
  check('表单换成新接口的数据（Base URL 换 + 显示名跟着换）',
    dom.byId.get('set-provider-name').textContent === 'b.example' && dom.byId.get('set-baseurl').value === 'https://b.example/v1',
    [dom.byId.get('set-provider-name').textContent, dom.byId.get('set-baseurl').value]);
  check('activeProviderId 即时更新', st.settings.activeProviderId === 'p2');
  /* 老库里的 name 是用户自取的（「接口一」），这一行钉两件事：
     ① 切换/写回**不再改**它（否则用户数据被静默重写）；
     ② 显示**不再读**它（否则「阿里/百炼/通义」三种写法又回来了——这一批要消灭的就是它）。 */
  check('写回不改 provider.name（用户自取的那个字段原样留着，不做数据迁移）',
    st.settings.providers[0].name === '接口一' && st.settings.providers[1].name === '接口二',
    [st.settings.providers[0].name, st.settings.providers[1].name]);
  // 边打边变：改地址的那一刻名字就该跟着走（不是点保存之后才变，那是让用户猜）
  dom.byId.get('set-baseurl').value = 'https://api.deepseek.com/v1';
  SC.refreshProviderNameField();
  check('显示名边打边变（改 Base URL 即改名字，不用点保存）',
    dom.byId.get('set-provider-name').textContent === 'DeepSeek 官方', dom.byId.get('set-provider-name').textContent);
  dom.byId.get('set-baseurl').value = 'https://b.example/v1'; // 还原：下面几条还要用这个地址
  SC.refreshProviderNameField();
  // 留空 = 不改动：模型框清空后写回不许冲掉已保存模型
  dom.byId.get('set-model').value = '';
  SC.syncFieldsToProvider();
  check('模型框空 → 保留接口原有模型（获取列表会清空框）', st.settings.providers[1].model === 'm-two');
  // apiKey 留空不写、填了才写
  dom.byId.get('set-apikey').value = '';
  SC.syncFieldsToProvider();
  check('apiKey 留空 → 不动 provider', st.settings.providers[1].apiKey === undefined);
  dom.byId.get('set-apikey').value = 'sk-new';
  SC.syncFieldsToProvider();
  check('填了新 Key → 写入 + hasApiKey=true（本会话即可发送）', st.settings.providers[1].apiKey === 'sk-new' && st.settings.providers[1].hasApiKey === true);
  // 重复切同一接口：不重复写回
  const before = st.settings.providers[1].baseUrl;
  dom.byId.get('set-baseurl').value = 'https://x.example/v1';
  SC.switchSettingsProvider('p2');
  check('切到当前接口 → 早退不写回', st.settings.providers[1].baseUrl === before, st.settings.providers[1].baseUrl);
}

/* ---------------- [2] persistProviderChanges：立即落盘 + 拒绝要说话 ---------------- */
console.log('\n[2] persistProviderChanges');
(async () => {
  {
    const dom = makeDom(); const st = baseState();
    const calls = [];
    wire(dom, st, { saveSettings: (p) => { calls.push(p); return Promise.resolve({ ok: true }); } });
    const r = await SC.persistProviderChanges();
    check('增删立即落盘（不等「保存」按钮）', calls.length === 1 && r.ok === true);
    check('载荷只带 providers + activeProviderId', calls[0].providers === st.settings.providers && calls[0].activeProviderId === 'p1' && Object.keys(calls[0]).length === 2);
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { saveSettings: () => Promise.resolve({ ok: false, error: '系统加密不可用' }) });
    const r = await SC.persistProviderChanges();
    const status = dom.byId.get('settings-status');
    check('被拒必须显式说话（静默=重启后接口复活）', r.ok === false && status.textContent === '系统加密不可用' && status.className === 'hint err');
  }

  /* ---------------- [3] 分段控件（批次 19 值语义） ---------------- */
  console.log('\n[3] 分段控件');
  {
    const dom = makeDom(); const st = baseState();
    const { errors } = wire(dom, st, {});
    SC.bindThemeSeg(); SC.syncThemeSeg();
    const btns = dom.byId.get('theme-seg').children;
    check('同步：当前值高亮 + aria-pressed + 隐藏输入三处一致',
      btns[2].classList.contains('on') && btns[2].attrs['aria-pressed'] === 'true' && dom.byId.get('set-theme').value === 'system');
    btns[0].fire('click');
    check('点一下：state + 隐藏输入 + 高亮一起动', st.settings.theme === 'light' && dom.byId.get('set-theme').value === 'light' && btns[0].classList.contains('on') && !btns[2].classList.contains('on'));
    // 非法值回落默认
    st.settings.theme = 'bogus';
    SC.syncThemeSeg();
    check('白名单外的值回落默认（system）', dom.byId.get('set-theme').value === 'system');
    // ⚡ 取向分段已退役（2026-12）：设置窗不再有 autoroute-seg / 隐藏输入
    // 按钮数对不上要当场喊（哑失败会躺在那里）
    dom.byId.get('startup-seg').children.pop();
    SC.bindStartupSeg();
    check('按钮数与白名单不一致 → console.error 喊出来', errors.some((m) => /startup-seg/.test(m) && /不一致/.test(m)), errors);
    // 保存期限：值来自 boot 下发的 tiers
    SC.bindRetentionSeg();
    const v = SC.syncRetentionSeg();
    check('保存期限同步返回当前档（forever）', v === 'forever' && dom.byId.get('set-retention').value === 'forever');
  }

  /* ---------------- [4] renderRetentionNote：承诺与事实分两句 ---------------- */
  console.log('\n[4] renderRetentionNote');
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {});
    SC.renderRetentionNote();
    const note = dom.byId.get('retention-note');
    check('永久档：承诺「不会自动删」+ 事实「还没执行过」', /永久/.test(note.textContent) && /还没有执行过/.test(note.textContent));
    st.settings.retention = '30d';
    // logs 桶恒 0 且 protected：运行日志与出网台账是审计资料，任何档位都不清（2026-12 用户拍板）
    st.retentionReport = { at: 123, tier: '30d', copies: { buckets: { debug: { removed: 2 }, logs: { removed: 0, protected: true }, toolOutputs: { removed: 4 }, backups: { removed: 0 } }, bytes: 2048 }, sessions: { removed: 3, keptNoTime: 1 } };
    st.settings.retentionSessions = true;
    SC.renderRetentionNote();
    check('有报告：事实句含各类份数与对话历史', /调试日志 2 份/.test(note.textContent) && /对话历史 3 条/.test(note.textContent) && /没有时间戳/.test(note.textContent));
    // 事实句必须报**真的那三桶**（debug / toolOutputs / backups），并明说审计资料没参与 ——
    // 旧文案报的是「运行日志 N 份」，而那一桶现在恒 0：照着念等于告诉用户「台账被清过」。
    check('事实句报工具输出副本的份数（那一桶真的会被清）', /工具输出副本 4 份/.test(note.textContent), note.textContent);
    check('事实句明说运行日志与出网台账永久保存、没有参与',
      /运行日志与出网台账永久保存/.test(note.textContent) && !/运行日志 \d+ 份/.test(note.textContent), note.textContent);
    check('承诺句说明对话历史在不在其中', /对话历史也在其中/.test(note.textContent));
    st.retentionReport = { at: 456, forever: true };
    SC.renderRetentionNote();
    check('上次按永久执行：一份都没删', /一份都没删/.test(note.textContent));
  }

  /* ---------------- [5] 权限清单：失败弹回 + 只重画一行 ---------------- */
  console.log('\n[5] 权限清单');
  {
    const dom = makeDom(); const st = baseState();
    const calls = [];
    let failNext = false;
    wire(dom, st, {
      setPermission: (key, want) => {
        calls.push([key, want]);
        if (failNext) return Promise.resolve({ ok: false, error: '主进程拒绝' });
        st.settings.permissions[key] = want;
        return Promise.resolve({ ok: true, permissions: st.settings.permissions });
      },
    });
    SC.renderPermissionList();
    SC.bindPermissions();
    const host = dom.byId.get('perm-list');
    check('清单按下发渲染（两行 label，input 嵌在行内）', host.children.length === 2 && host.querySelectorAll('input[data-perm]').length === 2, host.children.map((c) => c.tagName));
    const netInput = host.querySelector('input[data-perm="net"]');
    check('开关初始勾选（未显式关=开）', netInput.checked === true);
    // 关掉 net：委托 change
    netInput.checked = false;
    host.fire('change', { target: netInput });
    await tick();
    check('点一下立即存（不走表单提交）', calls.length === 1 && calls[0][0] === 'net' && calls[0][1] === false);
    check('成功后行内重画：.off + 名字后缀 + 勾选态', netInput.closest('.perm-row').classList.contains('off') && /已关闭/.test(netInput.closest('.perm-row').querySelector('.set-name').textContent) && netInput.checked === false);
    check('状态行说话', /已关闭，立即生效/.test(dom.byId.get('perm-status').textContent));
    // 失败：开关弹回 + 显示原因
    failNext = true;
    netInput.checked = true;
    host.fire('change', { target: netInput });
    await tick();
    check('失败把开关弹回原样（静默失败=「开关坏了」）', netInput.checked === false);
    check('失败显示原因', /没能改/.test(dom.byId.get('perm-status').textContent) && /主进程拒绝/.test(dom.byId.get('perm-status').textContent));
    // 全部打开
    failNext = false;
    dom.byId.get('perm-reset').fire('click');
    await tick(); await tick();
    check('重置逐行打开（不整段重渲染）', st.settings.permissions.net === true && st.settings.permissions.clip === true && /2 项都已打开/.test(dom.byId.get('perm-status').textContent));
  }

  /* ---------------- [6] 明文 http 告警（隐私批次 5） ---------------- */
  console.log('\n[6] insecureBaseUrl / warnInsecureTransport');
  {
    const dom = makeDom(); const st = baseState();
    const { warns } = wire(dom, st, {});
    check('https 不警告', SC.insecureBaseUrl('https://a.example/v1') === false);
    check('外网 http 警告', SC.insecureBaseUrl('http://api.example.com/v1') === true);
    check('回环 localhost 不警告（Ollama 等合理用法）', SC.insecureBaseUrl('http://localhost:11434/v1') === false);
    check('回环 127.0.0.1 不警告', SC.insecureBaseUrl('http://127.0.0.1:8080') === false);
    check('回环 ::1 不警告', SC.insecureBaseUrl('http://[::1]:8080') === false);
    check('.localhost 子域不警告', SC.insecureBaseUrl('http://foo.localhost:1234') === false);
    check('非法串不抛不警告', SC.insecureBaseUrl('not a url') === false);
    SC.warnInsecureTransport({ baseUrl: 'http://api.example.com/v1' });
    SC.warnInsecureTransport({ baseUrl: 'http://api.example.com/v1' });
    check('每条 URL 只提示一次（每次弹=必然被无视的噪音）', warns.length === 1, warns);
    SC.warnInsecureTransport({ baseUrl: 'http://other.example.com/v1' });
    check('另一条 URL 再提示', warns.length === 2);
    SC.warnInsecureTransport({ baseUrl: 'https://safe.example/v1' });
    check('https 不提示', warns.length === 2);
    // checkBaseUrlHint：/v1 结尾不提示补尾；明文出警告条
    dom.byId.get('set-baseurl').value = 'https://a.example';
    SC.checkBaseUrlHint();
    check('缺 /v1 → 提示条显示', dom.byId.get('baseurl-hint').hidden === false);
    dom.byId.get('set-baseurl').value = 'http://api.example.com/v1';
    SC.checkBaseUrlHint();
    check('明文 http → 警告条显示且说明 Key 明文过网', dom.byId.get('baseurl-warn').hidden === false && /明文/.test(dom.byId.get('baseurl-warn').textContent));
  }

  /* ---------------- [7] renderKeySecurityNote 三态 ---------------- */
  console.log('\n[7] renderKeySecurityNote');
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, {});
    const el = dom.byId.get('key-security');
    SC.renderKeySecurityNote();
    // 🔒 2026-12 已删（用户「丑陋的锁图标删了」）：钉文案 + 反向钉 emoji 不复活
    check('系统加密可用：文案无锁 emoji', /系统加密/.test(el.textContent) && !/🔒/.test(el.textContent) && !el.classList.contains('warn') && !/warn/.test(el.className));
    st.secureStorage = false;
    SC.renderKeySecurityNote();
    check('不可用且未允许明文：说明会被拒绝', /会被拒绝/.test(el.textContent) && /warn/.test(el.className));
    SC.renderKeySecurityNote(true);
    check('勾选允许明文的当下立即改文案（override 参数）', /你已允许明文保存/.test(el.textContent));
    check('aria-label 同步（不用原生 title）', /允许明文保存/.test(el.attrs['aria-label'] || ''));
  }

  /* ---------------- [8] 模型列表：获取/过滤/点选/空态 ---------------- */
  console.log('\n[8] renderModelPicker / fetchModelList');
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { fetchModels: () => Promise.resolve({ ok: true, models: ['m-one', 'm-two', 'other-x'] }) });
    SC.openSettings();
    await SC.fetchModelList();
    check('获取成功：按接口缓存', st.providerModels.p1.length === 3);
    check('获取即清空模型框（旧选择不会当过滤词）', dom.byId.get('set-model').value === '');
    check('列表摊开（失败/成功都要可见，不许只改状态栏）', dom.byId.get('model-picker').hidden === false);
    const items = dom.byId.get('model-picker-list').children;
    check('全量展示 3 个', items.length === 3);
    check('按已保存模型高亮（框被清空后仍看得见在用哪个）', items[0].classList.contains('selected'));
    // 点选：写框 + 立即同步进 provider + 收起
    items[2].fire('click');
    check('点选写框 + 立即进 provider.model', dom.byId.get('set-model').value === 'other-x' && st.settings.providers[0].model === 'other-x');
    check('点选即收起（选完列表就消失）', dom.byId.get('model-picker').hidden === true);
    // 过滤（'m-' 匹配 m-one/m-two，不匹配 other-x）
    dom.byId.get('model-picker').hidden = false;
    dom.byId.get('set-model').value = 'm-';
    SC.renderModelPicker();
    check('输入文字过滤', dom.byId.get('model-picker-list').children.length === 2, dom.byId.get('model-picker-list').children.length);
    dom.byId.get('set-model').value = 'zzz';
    SC.renderModelPicker();
    check('无匹配空态文案', /无匹配模型/.test(dom.byId.get('model-picker-list').innerHTML));
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { fetchModels: () => Promise.resolve({ ok: false, error: '401 Unauthorized' }) });
    SC.openSettings();
    await SC.fetchModelList();
    check('失败也摊开列表并写明原因（旧实现观感=点了没反应）', dom.byId.get('model-picker').hidden === false && /获取失败：401/.test(dom.byId.get('model-picker-list').innerHTML));
    check('失败清缓存与框', st.providerModels.p1.length === 0 && dom.byId.get('set-model').value === '');
    check('按钮恢复可用（finally）', dom.byId.get('fetch-models').disabled === false);
  }
  {
    const dom = makeDom(); const st = baseState();
    wire(dom, st, { fetchModels: () => Promise.reject(new Error('net-down')) });
    SC.openSettings();
    dom.byId.get('set-model').value = ''; // catch 分支不清框（模块真实行为）：框里有值会当过滤词，先清掉再验空态文案
    await SC.fetchModelList();
    check('抛错也走空态文案 + 按钮恢复', /net-down/.test(dom.byId.get('model-picker-list').innerHTML) && dom.byId.get('fetch-models').disabled === false, dom.byId.get('model-picker-list').innerHTML);
  }

  /* ---------------- [9] clampPenalty / saveSettings 载荷归一 ----------------
     罚项输入框已删（2026-12），clampPenalty 函数保留（老调用方/纯函数语义仍钉住）；
     保存链路改为恒 null，断言跟着改。 */
  console.log('\n[9] clampPenalty / saveSettings');
  {
    check('空框 → null（= 不发）', SC.clampPenalty('') === null && SC.clampPenalty(null) === null);
    check('非法 → null', SC.clampPenalty('abc') === null);
    check('越界 clamp 而不是丢弃（填 3 得 2 比不发更可预期）', SC.clampPenalty('3') === 2 && SC.clampPenalty('-5') === -2);
    check('合法值原样', SC.clampPenalty('0.5') === 0.5);
  }
  {
    const dom = makeDom(); const st = baseState();
    const payloads = [];
    wire(dom, st, { saveSettings: (p) => { payloads.push(p); return Promise.resolve({ ok: true }); } });
    SC.openSettings();
    dom.byId.get('set-temp').value = '3';
    dom.byId.get('set-maxrounds').value = '99999';
    dom.byId.get('set-debug-text').value = '';
    dom.byId.get('set-retention').value = 'bogus';
    dom.byId.get('set-apikey').value = 'sk-typed';
    await SC.saveSettings({ preventDefault() {} });
    const p = payloads[0];
    check('温度 clamp [0,2]', p.temperature === 2);
    check('罚项已删：保存一律 null = 不发（老库存过的值也归一掉）', p.frequencyPenalty === null && p.presencePenalty === null);
    check('轮次上限封顶 200（防失控循环烧钱）', p.maxToolRounds === 200);
    check('空框上限回落默认（两种「没填」在磁盘上长得一样）', p.debugTextLimit === 200);
    check('保存期限白名单外回落 forever', p.retention === 'forever');
    check('保存成功抹掉内存明文 Key（hasApiKey 记住配过没有）',
      st.settings.providers[0].apiKey === '' && st.settings.providers[0].hasApiKey === true);
    check('状态「已保存」', dom.byId.get('settings-status').textContent === '已保存');
  }
  {
    const dom = makeDom(); const st = baseState();
    st.settings.encryptSessions = false;
    wire(dom, st, { saveSettings: () => Promise.resolve({ ok: false, error: '系统加密不可用，无法开启' }) });
    SC.openSettings();
    dom.byId.get('set-encrypt-sessions').checked = true;
    await SC.saveSettings({ preventDefault() {} });
    check('加密被拒：勾选框退回原样（界面不许显示成已开启）', dom.byId.get('set-encrypt-sessions').checked === false);
    check('被拒显示错误', /系统加密不可用/.test(dom.byId.get('settings-status').textContent));
    check('被拒不写 state', st.settings.encryptSessions === false);
  }

  /* ---------------- [10] 导航：点击定位 + 滚动反向高亮 + 滚轮转发 ---------------- */
  console.log('\n[10] bindSettingsNav');
  {
    const dom = makeDom(); const st = baseState();
    const { clock } = wire(dom, st, {});
    SC.bindSettingsNav();
    const [b1, b2] = dom.navBtns;
    const secB = dom.doc.getElementById('sec-privacy');
    secB._rectTop = 500; dom.body._rectTop = 0; dom.body.scrollTop = 0;
    b2.fire('click');
    check('目标是折叠区先展开（否则滚到闭着的横线）', secB.open === true);
    check('定位在下一帧（展开后布局才稳定）', clock.pending() === 1 && dom.body._scrollTo.length === 0);
    clock.flush();
    check('滚到分区顶部留 14px（相对 body 自己算，不用 scrollIntoView）', dom.body._scrollTo.length === 1 && dom.body._scrollTo[0].top === 486, dom.body._scrollTo);
    check('点击高亮当前项', b2.classList.contains('active') && !b1.classList.contains('active'));
    // 滚动反向高亮：sec-privacy 滚进判定带。
    // 掉帧收口（2026-12）后高亮合帧：scroll 事件只排队，rAF 里才算 —— flush 后才见高亮。
    dom.body.scrollTop = 480; secB._rectTop = 10;
    dom.body.fire('scroll');
    check('滚动中挂 .scrolling（CSS 冻结 hover 展开 = 不重排）', dom.body.classList.contains('scrolling'));
    check('高亮合帧：事件当下不算（一帧最多一次）', clock.pending() === 1);
    clock.flush();
    check('滚动反向高亮（始终知道自己在哪段）', b2.classList.contains('active'));
    // 一帧内连发 5 个 scroll 事件 → 只排 1 次 rAF（旧版每事件 6 次 getBoundingClientRect 的收口）
    dom.body.fire('scroll'); dom.body.fire('scroll'); dom.body.fire('scroll');
    check('连发多事件只合一次帧', clock.pending() === 1);
    clock.flush();
    // 滚轮转发：nav 上滚 → body 位移 + preventDefault
    let prevented = false;
    dom.nav.fire('wheel', { deltaY: 120, preventDefault() { prevented = true; } });
    check('左导航滚轮转给正文（那两块不可滚）', dom.body.scrollTop === 600 && prevented === true);
  }

  /* ---------------- [11] openSettings 回填口径 ---------------- */
  console.log('\n[11] openSettings');
  {
    const dom = makeDom(); const st = baseState();
    st.settings.temperature = 0.7;
    st.settings.autoSummarizeTitle = undefined; // 老库缺字段
    st.settings.maskSecretsOnSave = undefined;
    st.providerModels.p1 = ['m-one', 'other-b']; // 框里装着 provider.model='m-one' 会当过滤词（模块真实行为），缓存名要含它
    wire(dom, st, {});
    SC.openSettings('上次保存失败');
    check('缺字段按默认回填（自动总结默认开）', dom.byId.get('set-autotitle').checked === true);
    check('写库掩码缺字段当开（显式关才算关）', dom.byId.get('set-mask-secrets').checked === true);
    check('模型缓存已装载（重开不用重点获取；列表收起态，展开由获取/点输入框触发）', dom.byId.get('model-picker').hidden === true && dom.byId.get('model-picker-list').children.length === 1 && /暂未获取/.test(dom.byId.get('model-picker-list').innerHTML) === false, dom.byId.get('model-picker-list').innerHTML);
    SC.revealModelPicker();
    check('展开后按框里当前值过滤展示（m-one 匹配 1 个）', dom.byId.get('model-picker-list').children.length === 1);
    dom.byId.get('set-model').value = '';
    SC.renderModelPicker();
    check('清框后全量展示 2 个', dom.byId.get('model-picker-list').children.length === 2);
    dom.byId.get('model-picker').hidden = true;
    check('状态行带传入消息且标红', dom.byId.get('settings-status').textContent === '上次保存失败' && /err/.test(dom.byId.get('settings-status').className));
    check('showModal 真调了', dom.byId.get('settings-dialog')._shown === 1);
    check('重开回到顶部 + 导航第一项高亮', dom.body.scrollTop === 0 && dom.navBtns[0].classList.contains('active'));
  }

  console.log('\nSETTINGS-CORE-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})();
