// test-image-viewer.js — 图片大图查看器 + 引用到输入框（2026-12 用户两条报障）的单测
//（纯 node：node test/test-image-viewer.js）
//
// 报障原文：①「我发出去的图片，如果我要引用复制到输出框，复制引用不了」②「发了很多图片，
// 不可以在图片显示的窗口向左向右浏览，只可以打开一张看完关闭窗口看另外一张」。
//
// 被测的是 app.js 里的查看器一族（vm + 可控 DOM 桩装载，同 test-ctx-menu 先例）：
//   · collectSessionImageParts：跨消息收图、只认 image_url part、坏引用（取址为空）不进列表；
//   · openImageViewer：按 src 对回 part、定位到点的那张；对不回单张兜底（看图永远打得开）；
//   · viewerStep：左右翻页、两端钳住不越界；
//   · quoteImagePart：blobRef → {ref} / 内联 → {dataUrl}（与 composerFromMessage 同口径）、
//     push 走 appendAttachments 唯一入口、展开输入框；坏 part 回 false 不 push；
//   · closeImageViewer：关 + 解绑 src（下一张打开前不闪旧图）。
// 右键菜单那半（ctxCopyItems 的 onImage 项）钉在 test-ctx-menu.js 组 2½。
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

/* ---------------- 可控 DOM 桩：只造查看器真正碰的那几个节点 ---------------- */
function el(tag) {
  return {
    tagName: tag, children: [], hidden: false, textContent: '', value: '', src: '',
    disabled: false, className: '', _attrs: {}, _handlers: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    style: {},
    dataset: {},
    setAttribute(k, v) { this._attrs[k] = v; },
    getAttribute(k) { return this._attrs[k]; },
    removeAttribute(k) { delete this._attrs[k]; if (k === 'src') this.src = ''; },
    appendChild(ch) { this.children.push(ch); return ch; },
    append(...chs) { chs.forEach((c) => this.children.push(c)); },
    addEventListener(type, fn) { (this._handlers[type] = this._handlers[type] || []).push(fn); },
    fire(type, ev) { (this._handlers[type] || []).forEach((fn) => fn(ev || {})); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    contains() { return false; },
    closest() { return null; },
    focus() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    set innerHTML(v) { this._html = v; if (v === '') this.children.length = 0; },
    get innerHTML() { return this._html || ''; },
  };
}

function makeSandbox() {
  // 宽松桩：任何没显式造过的选择器都回一个可操作节点（app.js 顶层绑着几十个控件，
  // 逐个枚举永远追不完）；查看器那几个节点显式造，断言读它们的真实状态。
  const nodes = {};
  const ids = ['image-overlay', 'image-overlay-img', 'image-overlay-prev', 'image-overlay-next',
    'image-overlay-bar', 'image-overlay-count', 'image-overlay-quote', 'image-overlay-close',
    'messages', 'composer', 'composer-row', 'composer-line', 'input', 'attach-row',
    'composer-warn', 'send-btn', 'model-menu', 'composer-model'];
  ids.forEach((id) => { nodes['#' + id] = el('div'); });
  nodes['#image-overlay'].hidden = true;
  nodes['#model-menu'].hidden = true;
  const docHandlers = {};
  const documentStub = {
    querySelector: (s) => nodes[s] || (nodes[s] = el('div')),
    querySelectorAll: () => [],
    getElementById: (id) => nodes['#' + id] || null,
    createElement: (t) => el(t),
    createTextNode: (t) => ({ textContent: t }),
    addEventListener(type, fn) { (docHandlers[type] = docHandlers[type] || []).push(fn); },
    body: el('body'),
    activeElement: null,
    hasFocus: () => false,
  };
  documentStub.body.classList = { add() {}, remove() {}, toggle() {}, contains() { return false; } };
  const neverResolve = new Promise(() => {});
  // api 桩必须**可换**：window 代理的 get 原来写死回闭包里的 api，测试换 window.api.copyImage
  // 换不进去（app.js 读到的还是老桩）——改成每次现读 t.api，spy 才换得掉。
  const api = new Proxy({}, { get: (t, prop) => (...a) => (prop === 'getState' ? neverResolve : undefined) });
  const sandbox = {
    window: new Proxy({ api }, { get: (t, p) => (p === 'api' ? t.api : t[p]) }),
    document: documentStub,
    console,
    crypto: { randomUUID: () => nodeCrypto.randomUUID() },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
    setTimeout, clearTimeout, setInterval, clearInterval,
    marked: { parse: (s) => s, setOptions() {}, use() {} },
    DOMPurify: { sanitize: (s) => s },
    hljs: { highlight: () => ({ value: '' }), highlightElement() {} },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { platform: 'win' },
    location: { href: 'file:///renderer/index.html' },
  };
  const R = (rel) => require(path.join(__dirname, '..', 'src', rel));
  sandbox.ContextGuard = R('renderer/context-guard.js');
  sandbox.SmoothPace = R('renderer/smooth-pace.js');
  sandbox.TextBits = R('renderer/text-bits.js');
  sandbox.RouteWire = R('renderer/route-wire.js');
  sandbox.CtxMenu = R('renderer/ctx-menu.js');
  sandbox.Feedback = R('renderer/feedback.js');
  sandbox.DeleteUndo = R('renderer/delete-undo.js');
  sandbox.SessionSearch = R('shared/session-search.js');
  sandbox.Sidebar = R('renderer/sidebar.js');
  sandbox.Composer = R('renderer/composer.js');
  sandbox.ToolConfirm = R('renderer/tool-confirm.js');
  sandbox.ScrollMap = R('renderer/scroll-map.js');
  sandbox.MsgSearch = R('renderer/msg-search.js');
  sandbox.SettingsCore = R('renderer/settings-core.js');
  sandbox.PrivacyUsage = R('renderer/privacy-usage.js');
  sandbox.globalThis = sandbox;
  const c = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8'), c, { filename: 'app.js' });
  return { c, nodes, docHandlers };
}

const { c: sandbox, nodes } = makeSandbox();
// const state 是词法绑定不进沙箱全局（同 test-ui-surfaces 先例）：读写一律经 runInContext
const inCtx = (code) => vm.runInContext(code, sandbox);
const ctx = {
  collectSessionImageParts: () => inCtx('collectSessionImageParts()'),
  openImageViewer: (t) => inCtx(`openImageViewer(${JSON.stringify(t)})`),
  viewerStep: (d) => inCtx(`viewerStep(${d})`),
  closeImageViewer: () => inCtx('closeImageViewer()'),
  quoteImagePart: (p) => inCtx(`quoteImagePart(${JSON.stringify(p)})`),
  get attachments() { return inCtx('state.attachments'); },
  CtxMenu: sandbox.CtxMenu,
};

// 造一条带图的会话（activeSession 读 state.draft / state.sessions + activeId）
const H1 = 'a'.repeat(64), H2 = 'b'.repeat(64), H3 = 'c'.repeat(64);
const partRef = (h, name) => ({ type: 'image_url', blobRef: { hash: h, ext: 'png' }, name });
const partInline = (name) => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' }, name });
inCtx('state.draft = ' + JSON.stringify({
  id: 's1', title: 't', createdAt: 1, updatedAt: 1, messages: [
    { id: 'm1', role: 'user', content: [{ type: 'text', text: '第一张' }, partRef(H1, 'one.png')] },
    { id: 'm2', role: 'assistant', content: '回答' },
    { id: 'm3', role: 'user', content: [partRef(H2, 'two.png'), partInline('three.png'), { type: 'image_url', blobRef: { hash: 'zz', ext: 'png' } }] },
  ],
}));
inCtx("state.activeId = 's1'");

/* ---------------- [1] 收图：跨消息、按顺序、坏引用不进 ---------------- */
console.log('\n[1] collectSessionImageParts');
{
  const parts = ctx.collectSessionImageParts();
  check('跨消息收齐 3 张（m1 一张 + m3 两张），顺序 = 消息序 × part 序',
    parts.length === 3 && parts[0].name === 'one.png' && parts[1].name === 'two.png' && parts[2].name === 'three.png', parts.map((p) => p.name));
  check('坏引用（hash 不合规 → 取址为空）不进列表', !parts.some((p) => p.blobRef && p.blobRef.hash === 'zz'));
}

/* ---------------- [2] 打开与翻页 ---------------- */
console.log('\n[2] openImageViewer / viewerStep');
{
  ctx.openImageViewer({ src: `sancho-blob://${H2}.png` });
  check('遮罩 hidden=false、src 是点的那张（第二张）', nodes['#image-overlay'].hidden === false && nodes['#image-overlay-img'].src === `sancho-blob://${H2}.png`);
  check('计数 2 / 3、两侧箭头都可用', nodes['#image-overlay-count'].textContent === '2 / 3' &&
    nodes['#image-overlay-prev'].disabled === false && nodes['#image-overlay-next'].disabled === false);
  ctx.viewerStep(1);
  check('→ 翻到第三张（内联 dataUrl 原样显示）', nodes['#image-overlay-img'].src === 'data:image/png;base64,AAAA' &&
    nodes['#image-overlay-count'].textContent === '3 / 3');
  check('末页 next 禁用', nodes['#image-overlay-next'].disabled === true);
  ctx.viewerStep(1);
  check('末页再 → 钳住不动', nodes['#image-overlay-count'].textContent === '3 / 3');
  ctx.viewerStep(-1); ctx.viewerStep(-1);
  check('← 翻回头张，prev 禁用', nodes['#image-overlay-count'].textContent === '1 / 3' && nodes['#image-overlay-prev'].disabled === true);
  ctx.viewerStep(-1);
  check('头张再 ← 钳住不动', nodes['#image-overlay-count'].textContent === '1 / 3');
}
{
  ctx.openImageViewer({ src: 'data:image/png;base64,UNKNOWN' });
  check('src 对不回任何 part → 单张兜底（看图永远打得开），箭头藏掉',
    nodes['#image-overlay'].hidden === false && nodes['#image-overlay-img'].src === 'data:image/png;base64,UNKNOWN' &&
    nodes['#image-overlay-prev'].hidden === true && nodes['#image-overlay-next'].hidden === true);
}

/* ---------------- [3] 引用到输入框 ---------------- */
console.log('\n[3] quoteImagePart');
{
  inCtx('state.attachments.length = 0');
  const ok = ctx.quoteImagePart(partRef(H1, 'one.png'));
  const atts = ctx.attachments;
  check('blobRef part → 附件收 {ref}（不留 base64），回 true',
    ok === true && atts.length === 1 && atts[0].ref && atts[0].ref.hash === H1 && atts[0].name === 'one.png', atts);
  const ok2 = ctx.quoteImagePart(partInline('inline.png'));
  check('内联 part → 附件收 {dataUrl}（临时会话形态），回 true',
    ok2 === true && ctx.attachments.length === 2 && typeof ctx.attachments[1].dataUrl === 'string');
  const before = ctx.attachments.length;
  check('坏 part（无 ref 无 url）→ false 且不 push', ctx.quoteImagePart({ type: 'image_url' }) === false && ctx.attachments.length === before);
  check('null → false 不抛', ctx.quoteImagePart(null) === false);
}

/* ---------------- [4] 关闭 ---------------- */
console.log('\n[4] closeImageViewer');
{
  ctx.openImageViewer({ src: `sancho-blob://${H1}.png` });
  ctx.closeImageViewer();
  check('关：hidden=true、src 解绑（下一张打开前不闪旧图）',
    nodes['#image-overlay'].hidden === true && !nodes['#image-overlay-img'].src);
}

/* ---------------- [5] 右键菜单接线：copyImage / quote 各自分流 ---------------- */
console.log('\n[5] ctx-menu 的 copyImage / quote 分流');
(async () => {
  const CM = ctx.CtxMenu;
  const items = CM.ctxCopyItems({ role: 'user', text: '', codeText: '', selection: '', onImage: true });
  check('图上右键摆「复制图片」+「引用到输入框」', items.length === 2 && items[0].op === 'copyImage' && items[1].op === 'quote');
  // 失败必须有形：没记 quotePart（菜单不是从图上开的）→ 两条都不调接线、按钮说失败
  let gotQ = null, gotC = null;
  CM.configure({ quoteImage: (p) => { gotQ = p; return true; }, copyImage: (p) => { gotC = p; return true; } });
  const bQ = el('button'), bC = el('button');
  await CM.activateCtxItem(items[1], bQ);
  await CM.activateCtxItem(items[0], bC);
  check('没记 quotePart → 不调 quoteImage、按钮说「引用失败」', gotQ === null && bQ.textContent === '引用失败');
  check('没记 quotePart → 不调 copyImage、按钮说「复制失败」', gotC === null && bC.textContent === '复制失败');

  /* ---------------- [6] copyImageToClipboard：payload 形状与失败口径 ---------------- */
  console.log('\n[6] copyImageToClipboard');
  const calls = [];
  // api 是 Proxy 且没有 set 陷阱：直接赋值会被静默吞掉（陷阱 94 的变体）——整个换一个 api 对象
  // （window 代理的 get 现读 t.api），copyImage 走真函数、其余照旧兜底。
  sandbox.window.api = new Proxy({
    copyImage: (p) => { calls.push(p); return Promise.resolve({ ok: true, bytes: 1 }); },
  }, { get: (t, prop) => (prop in t ? t[prop] : () => undefined) });
  const r1 = await inCtx(`copyImageToClipboard(${JSON.stringify(partRef(H1, 'one.png'))})`);
  check('blobRef part → 只递 {ref}（不留 base64），主进程回 ok → true',
    r1 === true && calls.length === 1 && calls[0].ref && calls[0].ref.hash === H1 && !('dataUrl' in calls[0]), calls);
  const r2 = await inCtx(`copyImageToClipboard(${JSON.stringify(partInline('inline.png'))})`);
  check('内联 part → 只递 {dataUrl}（临时会话形态）', r2 === true && typeof calls[1].dataUrl === 'string' && !('ref' in calls[1]));
  check('坏 part / null → false 且不调主进程',
    (await inCtx(`copyImageToClipboard({type:'image_url'})`)) === false &&
    (await inCtx('copyImageToClipboard(null)')) === false && calls.length === 2);
  sandbox.window.api = { copyImage: () => Promise.resolve({ ok: false, error: '权限已关' }) };
  check('主进程拒收（权限关）→ false（调用方必须把失败显示出来）',
    (await inCtx(`copyImageToClipboard(${JSON.stringify(partRef(H1, 'one.png'))})`)) === false);
  sandbox.window.api = { copyImage: () => Promise.reject(new Error('no channel')) };
  check('通道抛错（老 preload）→ false 不静默',
    (await inCtx(`copyImageToClipboard(${JSON.stringify(partRef(H1, 'one.png'))})`)) === false);

  /* ---------------- [7] copyMessageToClipboard：图文整条复制的 payload 形状与失败口径 ---------------- */
  console.log('\n[7] copyMessageToClipboard');
  const mcalls = [];
  sandbox.window.api = new Proxy({
    copyMessage: (p) => { mcalls.push(p); return Promise.resolve({ ok: true, missing: 0, bytes: 1 }); },
  }, { get: (t, prop) => (prop in t ? t[prop] : () => undefined) });
  const parts7 = [partRef(H1, 'one.png'), partInline('inline.png'), { type: 'text', text: 'x' }, { type: 'image_url' }];
  const m1 = await inCtx(`copyMessageToClipboard('看图', ${JSON.stringify(parts7)})`);
  check('text + parts → 只递 {text, images:[{ref},{dataUrl}]}（text part / 坏图 part 不进 images）',
    m1 && m1.ok === true && mcalls.length === 1 && mcalls[0].text === '看图' && mcalls[0].images.length === 2 &&
    mcalls[0].images[0].ref && mcalls[0].images[0].ref.hash === H1 && typeof mcalls[0].images[1].dataUrl === 'string', mcalls);
  const m2 = await inCtx(`copyMessageToClipboard('', ${JSON.stringify([partRef(H1, 'one.png')])})`);
  check('纯图（无文字）也发（空串闸是给纯文本通道定的）', m2 && m2.ok === true && mcalls.length === 2);
  check('空文字 + 无图 → {ok:false} 带原因且不调主进程',
    (await inCtx("copyMessageToClipboard('  ', [])")).ok === false &&
    (await inCtx('copyMessageToClipboard(null, null)')).ok === false && mcalls.length === 2);
  sandbox.window.api = { copyMessage: () => Promise.resolve({ ok: true, missing: 2 }) };
  const m3 = await inCtx(`copyMessageToClipboard('文', ${JSON.stringify([partRef(H1, 'one.png')])})`);
  check('缺图如实带回（missing 透传，菜单项自己说话）', m3 && m3.ok === true && m3.missing === 2, m3);
  sandbox.window.api = { copyMessage: () => Promise.resolve({ ok: false, error: '权限已关' }) };
  const m4 = await inCtx(`copyMessageToClipboard('文', ${JSON.stringify([partRef(H1, 'one.png')])})`);
  check('主进程拒收 → {ok:false, error:原因} 透传（红字必须说得出为什么）',
    m4 && m4.ok === false && m4.error === '权限已关', m4);
  sandbox.window.api = { copyMessage: () => Promise.reject(new Error('no channel')) };
  const m5 = await inCtx(`copyMessageToClipboard('文', ${JSON.stringify([partRef(H1, 'one.png')])})`);
  check('通道抛错 → {ok:false, error:异常原文} 不静默',
    m5 && m5.ok === false && /no channel/.test(m5.error), m5);
  sandbox.window.api = {};
  const m6 = await inCtx(`copyMessageToClipboard('文', ${JSON.stringify([partRef(H1, 'one.png')])})`);
  check('老 preload（没有 copyMessage 通道）→ {ok:false} 说人话「版本过旧」',
    m6 && m6.ok === false && /版本过旧/.test(m6.error), m6);

  /* ---------------- [8] ctx-menu copyMessage 项：分流与反馈 ---------------- */
  console.log('\n[8] activateCtxItem(copyMessage)');
  {
    const CM = ctx.CtxMenu;
    const items = CM.ctxCopyItems({ role: 'user', text: '看图', codeText: '', selection: '', hasImages: true });
    let got = null;
    CM.configure({ copyMessage: (t, ps) => { got = { t, ps }; return { ok: true, missing: 0 }; } });
    // msgParts 是模块私有状态：走真 contextmenu 接线太重，这里经 openCtxMenu 前置不了 ——
    // 用 activateCtxItem 的失败路钉「没记 parts 不调接线」，成功路在 e2e（ctx* 键）覆盖。
    const b = el('button');
    await CM.activateCtxItem(items[0], b);
    check('没记 msgParts → 不调 copyMessage、按钮说「复制失败」（失败必须有形）',
      got === null && b.textContent === '复制失败');
    // 无原因不编 title：parts 为空的失败路没有 error，title 必须保持空（不许编一句「未知错误」挂上去）。
    // 有 error 时挂 title 的正路在真接线（contextmenu 记 msgParts）之后才走得到，e2e 覆盖；
    // toast 那半的「原因透传」由 [9] ④ 钉死。
    CM.configure({ copyMessage: () => ({ ok: false, error: '剪贴板权限已关闭' }) });
    const b2 = el('button');
    await CM.activateCtxItem(items[0], b2);
    check('无 parts 失败路不挂空 title（没原因就不编）', !b2.title);
  }

  /* ---------------- [9] onMessagesCopy：划选 Ctrl+C 的原生复制拦截 ---------------- */
  // （2026-12「左键全选图片和文字，图片变成了图片2个字」：默认复制把 img.alt 序列化进
  //   text/plain，图本体没带上。选区碰到带图消息 → 拦下走图文整条复制；没碰图 → 放行默认。）
  console.log('\n[9] onMessagesCopy');
  {
    const mcalls9 = [];
    sandbox.window.api = new Proxy({
      copyMessage: (p) => { mcalls9.push(p); return Promise.resolve({ ok: true, missing: 0, bytes: 1 }); },
    }, { get: (t, prop) => (prop in t ? t[prop] : () => undefined) });
    // 造两条消息：一条带图（u1）、一条纯文字（u2）；wrap 桩带 dataset.mid
    inCtx(`state.sessions = [{ id: 's9', messages: [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: '看图' }, ${JSON.stringify(partRef(H1, 'one.png'))}] },
      { id: 'u2', role: 'user', content: '纯文字' },
    ] }]; state.activeId = 's9'; state.draft = null;`);
    const w1 = el('div'); w1.dataset.mid = 'u1';
    const w2 = el('div'); w2.dataset.mid = 'u2';
    const origQSA = sandbox.document.querySelectorAll;
    const mkSel = (hits, text) => ({
      rangeCount: 1, isCollapsed: false, toString: () => text,
      getRangeAt: () => ({ intersectsNode: (w) => hits.includes(w) }),
    });
    const mkEv = () => { let prevented = false; return { preventDefault() { prevented = true; }, get prevented() { return prevented; } }; };
    const flush = () => new Promise((r) => setTimeout(r, 0));

    // ① 选区盖住带图消息 → 拦默认 + 走 copyMessage（text=选区原文，images=那条消息的图）
    sandbox.document.querySelectorAll = (s) => (s === '#messages .msg-wrap' ? [w1, w2] : []);
    sandbox.window.getSelection = () => mkSel([w1], '看图 图片');
    let ev = mkEv();
    inCtx('onMessagesCopy')(ev);
    await flush();
    check('选区碰到带图消息 → preventDefault + copyMessage（选区原文 + 该条的图）',
      ev.prevented && mcalls9.length === 1 && mcalls9[0].text === '看图 图片' &&
      mcalls9[0].images.length === 1 && mcalls9[0].images[0].ref.hash === H1, mcalls9);

    // ② 选区只盖纯文字消息 → 不拦、不调（默认复制原样，代码块/纯文字不受影响）
    sandbox.window.getSelection = () => mkSel([w2], '纯文字');
    ev = mkEv();
    inCtx('onMessagesCopy')(ev);
    await flush();
    check('选区没碰图 → 不 preventDefault、不调 copyMessage', !ev.prevented && mcalls9.length === 1);

    // ③ 没选区 / 折叠选区 → 直接放行
    sandbox.window.getSelection = () => ({ rangeCount: 0, isCollapsed: true });
    ev = mkEv();
    inCtx('onMessagesCopy')(ev);
    check('无选区 → 放行', !ev.prevented && mcalls9.length === 1);

    // ④ 失败必须说话：主进程拒收 → toast 报错（Ctrl+C 没有按钮可变字）
    sandbox.window.api = { copyMessage: () => Promise.resolve({ ok: false, error: '权限已关' }) };
    sandbox.window.getSelection = () => mkSel([w1], '看图');
    ev = mkEv();
    inCtx('onMessagesCopy')(ev);
    await flush();
    const toastEl = sandbox.document.querySelector('#toast');
    check('复制失败 → preventDefault 已拦 + toast 红字**带原因**（不静默、不吞为什么）',
      ev.prevented && toastEl.hidden === false && /复制失败/.test(toastEl.textContent) &&
      /权限已关/.test(toastEl.textContent), toastEl.textContent);

    // ⑤ 缺图也要说话
    sandbox.window.api = { copyMessage: () => Promise.resolve({ ok: true, missing: 2 }) };
    ev = mkEv();
    inCtx('onMessagesCopy')(ev);
    await flush();
    check('缺图 → toast 报「N 张图缺失」', /2 张图缺失/.test(toastEl.textContent), toastEl.textContent);

    sandbox.document.querySelectorAll = origQSA;
    delete sandbox.window.getSelection;
  }

  /* ---------------- [10] 缩略图显示尺寸（2026-12 首开闪动修） ----------------
     报障：「第一次打开时对话框内容移了一下/闪了一下」—— img 走 sancho-blob:// 异步取字节，
     不预设尺寸就是「加载前 0 高 → 解码后撑开」，首开真高账量到偏小值、图到位后长高推走下方内容。
     修法：thumbDisplaySize 建节点时定死显示尺寸（blobRef 现成 w/h，与 CSS max 约束同一把尺）；
     makeImgMissing 继承原图显示尺寸（宽图失败不再缩成 84×84 小框拽动布局）。 */
  console.log('\n[10] thumbDisplaySize / makeImgMissing 尺寸继承');
  {
    const size = (w, h, wide) => inCtx(`thumbDisplaySize(${JSON.stringify({ w, h })}, ${!!wide})`);
    check('普通图 220×160 框内等比：440×320 → 220×160', JSON.stringify(size(440, 320, false)) === '{"w":220,"h":160}');
    check('普通竖图 1000×2000 → 80×160（高先顶框）', JSON.stringify(size(1000, 2000, false)) === '{"w":80,"h":160}');
    check('小图 100×80 不放大（k≤1）', JSON.stringify(size(100, 80, false)) === '{"w":100,"h":80}');
    check('宽图 2000×400 → 560×112（高不限）', JSON.stringify(size(2000, 400, true)) === '{"w":560,"h":112}');
    check('宽图小图 300×100 不放大', JSON.stringify(size(300, 100, true)) === '{"w":300,"h":100}');
    check('无尺寸（老内嵌 dataUrl）→ null（走 CSS 兜底）', size(0, 0, false) === null && inCtx('thumbDisplaySize(null, false)') === null);

    const ph = inCtx('makeImgMissing({ blobRef: { hash: "' + H1 + '", ext: "png" } }, { w: 560, h: 112 })');
    check('缺失占位继承显示尺寸（560×112，flex 块级）',
      ph.style.width === '560px' && ph.style.height === '112px' && ph.style.display === 'flex', ph.style);
    const ph2 = inCtx('makeImgMissing({ blobRef: { hash: "' + H1 + '", ext: "png" } })');
    check('不传尺寸 → 老形状（84×84 由 CSS min 兜底，不写 inline）', !ph2.style.width && !ph2.style.height);

    // onImgError：换节点前量显示尺寸 → 占位框继承（宽图失败不拽动布局）
    // ⚠ 节点必须**在沙箱内**造并 fire：vm 跨 realm 的对象从外面改属性/调方法，
    //    沙箱里的函数读不到（实测 style={} / handler 不触发）—— 一律 runInContext 串起来。
    inCtx(`
      var __img = document.createElement('img');
      __img.offsetWidth = 560; __img.offsetHeight = 112;
      var __parent = document.createElement('div');
      __parent.appendChild(__img);
      __parent.replaceChild = function (nw, old) { this.children[this.children.indexOf(old)] = nw; return old; };
      __img.parentNode = __parent; // DOM 桩不自动维护 parentNode（真 DOM 有）—— 不补上 handler 走不到 replaceChild
      onImgError(__img, { blobRef: { hash: '${H1}', ext: 'png' } });
      __img.fire('error');
    `);
    // ⚠ 断言也在沙箱内算完再取回布尔/字符串：跨 realm 对象 JSON.stringify 成 {}（不可枚举），
    //    拿回外面读属性不可靠 —— 只取原始值。
    const phOk = inCtx(`(function(){ var s = __parent.children[0].style;
      return __parent.children[0].className === 'img-missing' && s.width === '560px' && s.height === '112px'; })()`);
    const phDump = inCtx(`__parent.children[0].className + '|' + __parent.children[0].style.width + '|' + __parent.children[0].style.height`);
    check('error → 占位框继承 560×112（不是 84×84 小框）', phOk === true, phDump);
    check('error 后 src 已解绑（防重试死循环）', inCtx('__img.src') === '' && inCtx('!__img._attrs.src'));
  }

  console.log('\nIMAGE-VIEWER-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})();
