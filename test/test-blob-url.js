// test/test-blob-url.js — 图片「显示双读」单测（纯 node：node test/test-blob-url.js）
// 覆盖：渲染层取址 displaySrcOfPart（blobRef → sancho-blob:// / 老 dataUrl 原样 / 畸形引用 → ''）
//       + 主进程协议 URL 反解（白名单、URI 解码、穿越拒绝）——两端必须是同一套规则，否则「能显示」与
//       「读得到盘」会各说各话。
// 失败行同时写 stderr（陷阱 19：退出码非 0 的运行器只回显 stderr）。
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const nodeCrypto = require('crypto');
const blobs = require('../src/main/blobs');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line);
  }
}

/* ---------------- 沙箱：把 app.js 当经典 script 加载（同 test-context-guard.js 的手法） ---------------- */
function loadApp() {
  function anyEl() {
    const fn = function () { return anyEl(); };
    return new Proxy(fn, {
      get(t, p) {
        if (p === 'style') return {};
        if (p === 'classList') return { add() {}, remove() {}, toggle() {}, contains() { return false; } };
        if (p === 'dataset') return {};
        if (p === 'children' || p === 'childNodes') return [];
        if (p === 'querySelectorAll') return () => [];
        if (p === 'hidden') return true;
        if (p === 'value' || p === 'textContent' || p === 'innerHTML') return '';
        if (p === Symbol.toPrimitive) return () => '';
        if (p === 'removeAttribute' || p === 'setAttribute' || p === 'appendChild' || p === 'addEventListener') return () => {};
        return anyEl();
      },
      set() { return true; },
      apply() { return anyEl(); },
    });
  }
  const documentStub = new Proxy({}, {
    get(t, p) {
      if (p === 'querySelector') return () => anyEl();
      if (p === 'querySelectorAll') return () => [];
      if (p === 'createElement') return () => anyEl();
      if (p === 'hasFocus') return () => false;
      if (p === 'body') return anyEl();
      if (p === 'addEventListener') return () => {};
      return anyEl();
    },
  });
  const neverResolve = new Promise(() => {});
  const api = new Proxy({}, { get: (t, prop) => (...a) => (prop === 'getState' ? neverResolve : undefined) });
  const sandbox = {
    window: new Proxy({ api }, { get: (t, p) => (p === 'api' ? api : t[p]) }),
    document: documentStub,
    console,
    crypto: { randomUUID: () => nodeCrypto.randomUUID() },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 0,
    setTimeout, clearTimeout, setInterval, clearInterval,
    marked: { parse: (s) => s, setOptions() {}, use() {} },
    DOMPurify: { sanitize: (s) => s },
    hljs: { highlight: () => ({ value: '' }), highlightElement() {} },
    localStorage: { getItem: () => null, setItem() {} },
    navigator: { platform: 'win' },
  };
  sandbox.ContextGuard = require(path.join(__dirname, '..', 'src', 'renderer', 'context-guard.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.SmoothPace = require(path.join(__dirname, '..', 'src', 'renderer', 'smooth-pace.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.TextBits = require(path.join(__dirname, '..', 'src', 'renderer', 'text-bits.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.RouteWire = require(path.join(__dirname, '..', 'src', 'renderer', 'route-wire.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.CtxMenu = require(path.join(__dirname, '..', 'src', 'renderer', 'ctx-menu.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.Feedback = require(path.join(__dirname, '..', 'src', 'renderer', 'feedback.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.DeleteUndo = require(path.join(__dirname, '..', 'src', 'renderer', 'delete-undo.js')); // app.js 的前置 <script>（index.html 同序）
  sandbox.SessionSearch = require(path.join(__dirname, '..', 'src', 'shared', 'session-search.js')); // sidebar 本地搜索判定真源（index.html 同序，2026-11-30 搜索下沉）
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
  return ctx;
}

const ctx = loadApp();
const call = (expr) => vm.runInContext(`(${expr})`, ctx);

const H = 'a'.repeat(64);          // 合法 sha256（64 位小写 hex）
const ref = { hash: H, ext: 'png', mime: 'image/png', bytes: 1024, w: 8, h: 8 };
const DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';

/* ---- 组[1] 渲染层取址 ---- */
console.log('组[1] displaySrcOfPart');
check('blobRef → sancho-blob://<hash>.<ext>', call(`displaySrcOfPart({type:'image_url',blobRef:${JSON.stringify(ref)}})`).toString() === `sancho-blob://${H}.png`, call(`displaySrcOfPart({type:'image_url',blobRef:${JSON.stringify(ref)}})`).toString());
check('老 dataUrl 原样返回', call(`displaySrcOfPart({type:'image_url',image_url:{url:${JSON.stringify(DATA_URL)}}})`).toString() === DATA_URL);
check('空 part → 空串', call('displaySrcOfPart(null)').toString() === '' && call('displaySrcOfPart({})').toString() === '');
check('大写 hex 被拒（白名单只认小写）', call(`displaySrcOfPart({type:'image_url',blobRef:{hash:${JSON.stringify(H.toUpperCase())},ext:'png'}})`).toString() === '');
check('白名单外扩展名被拒', call(`displaySrcOfPart({type:'image_url',blobRef:{hash:${JSON.stringify(H)},ext:'svg'}})`).toString() === '');
check('hash 里塞 ../ 被拒', call(`displaySrcOfPart({type:'image_url',blobRef:{hash:'../'.repeat(32),ext:'png'}})`).toString() === '');
check('jpeg/jpg/webp/gif 都在白名单内', ['jpg', 'jpeg', 'webp', 'gif'].every((e) => call(`displaySrcOfPart({type:'image_url',blobRef:{hash:${JSON.stringify(H)},ext:${JSON.stringify(e)}}})`).toString() === `sancho-blob://${H}.${e}`));

/* ---- 组[2] 主进程协议 URL 反解（与渲染层同一套规则） ---- */
console.log('组[2] blobs.resolveUrl（协议侧）');
blobs.init(path.join(require('os').tmpdir(), 'sancho-blob-url-test'));
check('渲染层拼的 URL 主进程反解得出磁盘路径', String(blobs.resolveUrl(`sancho-blob://${H}.png`)) === String(blobs.pathForRef(`${H}.png`)), String(blobs.resolveUrl(`sancho-blob://${H}.png`)));
check('穿越串被拒', blobs.resolveUrl('sancho-blob://../../etc/passwd') === null);
check('URI 编码的穿越（%2e%2e）解码后仍被拒', blobs.resolveUrl('sancho-blob://%2e%2e%2f%2e%2e%2fetc%2fpasswd') === null);
check('非白名单扩展被拒', blobs.resolveUrl(`sancho-blob://${H}.svg`) === null);
check('大写 hex 被拒', blobs.resolveUrl(`sancho-blob://${H.toUpperCase()}.png`) === null);
check('查询串/片段被剥掉后仍能反解', String(blobs.resolveUrl(`sancho-blob://${H}.png?v=1#x`)) === String(blobs.pathForRef(`${H}.png`)));
check('Electron standard scheme 规范化的尾斜杠能吃下', String(blobs.resolveUrl(`sancho-blob://${H}.png/`)) === String(blobs.pathForRef(`${H}.png`)));
check('多出来的 path 段被丢弃（不 join 用户输入）', String(blobs.resolveUrl(`sancho-blob://${H}.png/../../etc/x`)) === String(blobs.pathForRef(`${H}.png`)));
check('空 URL / 别家 scheme 被拒', blobs.resolveUrl('') === null && blobs.resolveUrl('file:///etc/passwd') === null);

/* ---- 组[3] 附件 part 双读 ---- */
console.log('组[3] attachmentPart');
check('新格式（ref）→ blobRef part', JSON.stringify(call(`attachmentPart({name:'a.png',ref:${JSON.stringify(ref)}})`)) === JSON.stringify({ type: 'image_url', blobRef: ref, name: 'a.png' }));
check('老格式（dataUrl）→ image_url part', JSON.stringify(call(`attachmentPart({name:'b.png',dataUrl:${JSON.stringify(DATA_URL)}})`)) === JSON.stringify({ type: 'image_url', image_url: { url: DATA_URL }, name: 'b.png' }));
check('空附件 → null', call('attachmentPart(null)') === null);

console.log(`\nBLOB-URL pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;
