// test-attach-file.js — 文件附件（2026-12「📎 可以传文件」）的单测（纯 node：node test/test-attach-file.js）
//
// 一个文件测三层（与 test-attach.js 同一个理由：规则的两半属于同一个单元）：
//   A. 主进程判定（tools.attachFileProblem / attachedFileResolve / attachPreviewGate）——
//      登记闸（禁碰/钥匙/空文件/超限）与「登记过的越界路径 read_file 放行、内容闸门一道不少」；
//   B. 渲染层纯函数（attachmentPart 的 file 分支 / attachedFilesOf 提取）—— vm + DOM 桩装载 app.js；
//   C. composer.attachFile / previewAttachment 的编排（模块本体直测，同 test-composer 先例）。
//
// 为什么这些值得单测（错法全是「用户拿到的东西不对」且都不报错）：
//   · 登记闸漏了钥匙形状 → 点错到 id_rsa 也能发出去（run_command 第二刀挡的正是这类事故）；
//   · attachedFileResolve 不做真身对账 → 软链 A→B 授权 A 却读到 B 之外的东西；
//   · 登记簿放行时绕过了禁碰/写死规则 → 「用户授权」变成内容闸门的旁路；
//   · attachedFilesOf 认正文里随便一句「📎 已附加文件：」→ 模型说的话能给自己发授权；
//   · attachFile 不去重 → 双击选择同一个文件收两份，发送时模型读两遍。
'use strict';
const fs = require('fs');
const os = require('os');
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

const root = path.join(__dirname, '..');
const T = require(path.join(root, 'src', 'main', 'tools.js'));

async function main() {
/* ---------------- A. 主进程判定（真落盘，全程在临时目录里） ---------------- */
console.log('\n[组 A1] attachFileProblem：登记闸');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sancho-attach-file-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws);
try {
  const good = path.join(tmp, 'report.md');
  fs.writeFileSync(good, '# 报告\n正文');
  const empty = path.join(tmp, 'empty.txt');
  fs.writeFileSync(empty, '');
  const dir = path.join(tmp, 'somedir');
  fs.mkdirSync(dir);
  const key = path.join(tmp, '.env');
  fs.writeFileSync(key, 'SECRET=1');
  const priv = path.join(tmp, 'private');
  fs.mkdirSync(priv);
  const inPriv = path.join(priv, 'a.txt');
  fs.writeFileSync(inPriv, 'x');

  check('正常文件 → 无问题（空串）', T.attachFileProblem(good, ws, {}) === '', T.attachFileProblem(good, ws, {}));
  check('相对路径 → 拒（登记只认绝对路径）', /绝对路径/.test(T.attachFileProblem('report.md', ws, {})));
  check('空文件 → 拒', T.attachFileProblem(empty, ws, {}) === '空文件');
  check('目录 → 拒', /不是文件/.test(T.attachFileProblem(dir, ws, {})));
  check('不存在 → 拒（读不到）', /读不到/.test(T.attachFileProblem(path.join(tmp, 'ghost.md'), ws, {})));
  check('钥匙形状（.env）→ 拒且说清为什么', /密钥|凭据/.test(T.attachFileProblem(key, ws, {})), T.attachFileProblem(key, ws, {}));
  check('禁碰名单命中 → 拒且带规则原文', /禁碰名单/.test(T.attachFileProblem(inPriv, ws, { denyPaths: [priv] })), T.attachFileProblem(inPriv, ws, { denyPaths: [priv] }));
  check('禁碰名单不命中 → 照常收', T.attachFileProblem(good, ws, { denyPaths: [priv] }) === '');
  // 超限：造一个比上限大 1 字节的稀疏文件（不真写 20MB 数据）
  const big = path.join(tmp, 'big.bin');
  const fd = fs.openSync(big, 'w');
  fs.ftruncateSync(fd, T.ATTACH_FILE_MAX_BYTES + 1);
  fs.closeSync(fd);
  check('超限 → 拒且话术带「超过 20MB」', /超过 20MB/.test(T.attachFileProblem(big, ws, {})), T.attachFileProblem(big, ws, {}));

  console.log('\n[组 A2] attachedFileResolve：登记簿对账（真身）');
  check('登记过 → 放行（返回 resolved）', (() => { const r = T.attachedFileResolve(good, { attachedFiles: [good] }); return !!(r && r.ok && r.resolved === path.resolve(good)); })());
  check('没登记 → null（不猜）', T.attachedFileResolve(good, { attachedFiles: [] }) === null && T.attachedFileResolve(good, {}) === null);
  check('登记的是别人 → null', T.attachedFileResolve(good, { attachedFiles: [empty] }) === null);
  check('空串/非字符串 → null 不抛', T.attachedFileResolve('', { attachedFiles: [good] }) === null && T.attachedFileResolve(null, { attachedFiles: [good] }) === null);
  check('登记簿里的脏条目（数字/null）不炸', T.attachedFileResolve(good, { attachedFiles: [42, null, good] }) !== null);

  console.log('\n[组 A3] read_file 接线：登记放行 + 内容闸门一道不少');
  { // 组 A3 起是异步断言：直接 await（main 本身是 async；别再包 IIFE —— return promise 会让 finally 先删临时目录）
    // 越界但登记过 → 读得到（这是本功能的核心：用户亲手挑的文件视同授权）
    const r1 = await T.executeTool('read_file', { path: good }, ws, '', { attachedFiles: [good] });
    check('越界 + 登记过 → read_file 读得到正文', !r1.error && /报告/.test(r1.content || ''), r1);
    // 越界没登记 → 照旧拒
    const r2 = await T.executeTool('read_file', { path: good }, ws, '', {});
    check('越界 + 没登记 → 照旧拒（升级不扩权）', !!r2.error && /越界|只允许/.test(r2.error), r2);
    // 登记过但命中禁碰 → 仍拒（授权不豁免内容闸）
    const r3 = await T.executeTool('read_file', { path: inPriv }, ws, '', { attachedFiles: [inPriv], denyPaths: [priv] });
    check('登记过 + 禁碰命中 → 仍拒（用户意志优先）', !!r3.error && /禁碰名单/.test(r3.error), r3);
    // 登记过但是写死规则类型（.exe）→ 仍拒
    const exe = path.join(tmp, 'app.exe');
    fs.writeFileSync(exe, 'MZ');
    const r4 = await T.executeTool('read_file', { path: exe }, ws, '', { attachedFiles: [exe] });
    check('登记过 + 写死规则（.exe）→ 仍拒（授权不是旁路）', !!r4.error && /禁止/.test(r4.error), r4);
    // 工作目录内的文件：不登记也照旧读得到（老行为零变化）
    const inWs = path.join(ws, 'note.txt');
    fs.writeFileSync(inWs, 'ws note');
    const r5 = await T.executeTool('read_file', { path: 'note.txt' }, ws, '', {});
    check('工作目录内 + 不登记 → 老行为不变', !r5.error && /ws note/.test(r5.content || ''), r5);

    console.log('\n[组 A4] attachPreviewGate：与 read_file 同一套顺序');
    check('普通文本 → null（可按文本读）', T.attachPreviewGate(good, {}) === null);
    check('写死规则（.exe）→ blocked 带文案', (() => { const g = T.attachPreviewGate(exe, {}); return !!(g && g.blocked && g.blocked.message); })());
    check('文档目录里的 docx → docEx（提取通道）', (() => {
      const docx = path.join(tmp, 'doc.docx');
      fs.writeFileSync(docx, 'PK');
      const g = T.attachPreviewGate(docx, { docDir: tmp });
      return !!(g && g.docEx);
    })());
    check('文档目录外的 docx → 仍 blocked（豁免不越界）', (() => {
      const docx = path.join(tmp, 'doc.docx');
      const g = T.attachPreviewGate(docx, { docDir: path.join(tmp, 'elsewhere') });
      return !!(g && g.blocked);
    })());

    /* ---------------- B. 渲染层纯函数（vm + DOM 桩，与 test-attach 同一套） ---------------- */
    console.log('\n[组 B] attachmentPart / attachedFilesOf');
    const ctx = makeSandbox();
    const part = ctx.attachmentPart({ kind: 'file', name: 'report.md', path: 'C:\\docs\\report.md', bytes: 2048 });
    check('file 附件 → text part，带「📎 已附加文件：」前缀与路径', part.type === 'text' && /^📎 已附加文件：C:\\docs\\report\.md/.test(part.text), part);
    check('file 附件 → 体积说人话（2.0 KB）', /2\.0 KB/.test(part.text), part.text);
    check('file 附件 → 指路 read_file（模型知道怎么读）', /read_file/.test(part.text), part.text);
    const imgPart = ctx.attachmentPart({ name: 'a.png', ref: { hash: 'h', ext: 'png' } });
    check('图片附件 → 仍是 image_url + blobRef（老行为不变）', imgPart.type === 'image_url' && !!imgPart.blobRef, imgPart);

    const hist = [
      { role: 'user', content: [{ type: 'text', text: '看这个' }, { type: 'text', text: '📎 已附加文件：C:\\docs\\report.md（2.0 KB）（用 read_file 读取）' }] },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: [{ type: 'text', text: '📎 已附加文件：D:\\other\\b.txt（1 B）' }] },
    ];
    const reg = ctx.attachedFilesOf(hist);
    check('提取：两条 user 消息里的登记行都认，路径段到「（」为止', JSON.stringify(reg) === JSON.stringify(['C:\\docs\\report.md', 'D:\\other\\b.txt']), reg);
    check('提取：assistant 的话不算（模型不能给自己发授权）', ctx.attachedFilesOf([{ role: 'assistant', content: '📎 已附加文件：C:\\x\\y.txt' }]).length === 0);
    check('提取：正文里提到这句话（非行首）不算', ctx.attachedFilesOf([{ role: 'user', content: '我说 📎 已附加文件：C:\\x\\y.txt 行不行' }]).length === 0);
    check('提取：同路径去重', ctx.attachedFilesOf([
      { role: 'user', content: '📎 已附加文件：C:\\a.txt（1 B）' },
      { role: 'user', content: '📎 已附加文件：C:\\a.txt（1 B）' },
    ]).length === 1);
    check('提取：空入参/畸形不炸', ctx.attachedFilesOf(null).length === 0 && ctx.attachedFilesOf([{ role: 'user', content: [null, { type: 'text' }] }]).length === 0);

    /* ---------------- C. composer 编排（模块本体直测） ---------------- */
    console.log('\n[组 C] attachFile / previewAttachment');
    const C = require(path.join(root, 'src', 'renderer', 'composer.js'));
    const atts = [];
    const warns = [];
    const previews = [];
    const nodes = {
      '#composer-warn': { textContent: '', hidden: true },
      '#send-btn': { disabled: false },
      '#attach-row': { children: [], hidden: true, appendChild(c) { this.children.push(c); }, set innerHTML(v) { if (v === '') this.children.length = 0; }, get innerHTML() { return ''; } },
    };
    const docStub = { createElement: () => ({ children: [], className: '', textContent: '', setAttribute() {}, appendChild(c) { this.children.push(c); }, addEventListener() {}, append(...c) { this.children.push(...c); } }) };
    C.configure({
      document: docStub, $: (s) => nodes[s] || null,
      attachments: () => atts, isStreaming: () => false, inputValue: () => '',
      attachmentPart: (a) => a, displaySrcOfPart: () => '', makeImgMissing: () => ({}), onImgError: () => {},
      formatBytes: (n) => n + 'B', attachProblemLine: (bad) => bad.length ? bad.map((b) => b.name + '：' + b.why).join('；') : '',
      attachSummaryText: () => '',
      pickFile: async () => ({ ok: true, files: [{ name: 'report.md', path: 'C:\\docs\\report.md', bytes: 100 }], failed: [{ name: 'id_rsa', error: '疑似密钥' }] }),
      filePreview: async (p) => { previews.push(p); return { ok: true, text: '# 报告' }; },
      openFilePreview: (info) => { warns.push(info); },
    });
    await C.attachFile();
    check('attachFile：合格的收成 kind:file 附件（带 path）', atts.length === 1 && atts[0].kind === 'file' && atts[0].path === 'C:\\docs\\report.md', atts);
    check('attachFile：不合格的进警告条（不静默）', /id_rsa：疑似密钥/.test(nodes['#composer-warn'].textContent), nodes['#composer-warn'].textContent);
    await C.attachFile();
    check('attachFile：同路径再来一次 → 去重不重复收', atts.length === 1, atts.length);
    check('attachFile：去重要说出来（「已在附件区」）', /已在附件区/.test(nodes['#composer-warn'].textContent), nodes['#composer-warn'].textContent);
    await C.previewAttachment(atts[0]);
    check('previewAttachment：把本轮全部 file 路径递给主进程（登记簿同源）', previews.length === 1 && previews[0].path === 'C:\\docs\\report.md' && JSON.stringify(previews[0].attachedFiles) === JSON.stringify(['C:\\docs\\report.md']), previews[0]);
    check('previewAttachment：结果交给 openFilePreview 画浮层', warns.length === 1 && warns[0].ok === true && warns[0].text === '# 报告', warns[0]);
    // 预览失败也要开浮层说话
    C.configure({ filePreview: async () => ({ ok: false, error: '二进制文件' }) });
    await C.previewAttachment(atts[0]);
    check('previewAttachment：失败也开浮层把原因说出来（静默=按钮坏了）', warns.length === 2 && warns[1].ok === false && /二进制/.test(warns[1].error), warns[1]);
    // 对话框本身失败
    C.configure({ pickFile: async () => ({ ok: false, error: '对话框出错' }) });
    await C.attachFile();
    check('attachFile：对话框硬失败 → 警告条说话', /选择文件失败/.test(nodes['#composer-warn'].textContent), nodes['#composer-warn'].textContent);

    console.log('\nATTACH-FILE-TEST pass=' + pass + ' fail=' + fail);
    process.exitCode = fail ? 1 : 0;
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
}
main().catch((e) => { console.error(e); process.exitCode = 1; });

/* vm + 宽松 DOM 桩（与 test-attach.js 同一套，只保留装载 app.js 所需） */
function makeSandbox() {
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
  sandbox.ContextGuard = require(path.join(root, 'src', 'renderer', 'context-guard.js'));
  sandbox.SmoothPace = require(path.join(root, 'src', 'renderer', 'smooth-pace.js'));
  sandbox.TextBits = require(path.join(root, 'src', 'renderer', 'text-bits.js'));
  sandbox.RouteWire = require(path.join(root, 'src', 'renderer', 'route-wire.js'));
  sandbox.CtxMenu = require(path.join(root, 'src', 'renderer', 'ctx-menu.js'));
  sandbox.Feedback = require(path.join(root, 'src', 'renderer', 'feedback.js'));
  sandbox.DeleteUndo = require(path.join(root, 'src', 'renderer', 'delete-undo.js'));
  sandbox.SessionSearch = require(path.join(root, 'src', 'shared', 'session-search.js'));
  sandbox.Sidebar = require(path.join(root, 'src', 'renderer', 'sidebar.js'));
  sandbox.Composer = require(path.join(root, 'src', 'renderer', 'composer.js'));
  sandbox.ToolConfirm = require(path.join(root, 'src', 'renderer', 'tool-confirm.js'));
  sandbox.ScrollMap = require(path.join(root, 'src', 'renderer', 'scroll-map.js'));
  sandbox.MsgSearch = require(path.join(root, 'src', 'renderer', 'msg-search.js'));
  sandbox.SettingsCore = require(path.join(root, 'src', 'renderer', 'settings-core.js'));
  sandbox.PrivacyUsage = require(path.join(root, 'src', 'renderer', 'privacy-usage.js'));
  sandbox.globalThis = sandbox;
  const c = vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8'), c, { filename: 'app.js' });
  return c;
}
