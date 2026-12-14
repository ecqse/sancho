// test-composer.js — 输入区一族（拆 app.js 第十刀搬入 composer.js）的单测（纯 node：node test/test-composer.js）
//
// 测的是**模块本体**（require 直调，不经 app.js）：警告条、发送钮、附件流水线、✕ 删除、
// 拖放四事件、问候语。app.js 侧的接线（别名 + configure 喂活引用）由 test-attach 的 vm 装载
// 与 e2e 兜底；这里钉的是「搬出来的东西自己是对的」，两边合起来才是完整防线。
//
// 为什么这些值得单测（错法全是「用户拿到的东西不对」且都不报错）：
//   · ✕ 按下标删 → 重渲染后旧闭包攥着老下标，删掉的是别人（批次 22 修过的真缺陷，不许搬回去）；
//   · 一张写失败把整批丢掉 → 前面写成的字节已在盘上，界面却一张不显示（孤儿 + 界面骗人）；
//   · 拖放少一个 preventDefault → 「拖进来没反应」；不判 Files → 吃掉输入框自己的拖字语义；
//   · 问候语池空回退多于一句 → 空态每天换内置话术（用户没配过，凭空出现）；
//   · 指定日不优先于池 / 年份不匹配也命中 → 生日祝福出现在错误的日子。
const path = require('path');
const C = require(path.join(__dirname, '..', 'src', 'renderer', 'composer.js'));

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

/* ---------------- 可控 DOM 桩：只造这一族真正碰的那几个节点 ---------------- */
function el(tag) {
  return {
    tagName: tag, children: [], hidden: false, textContent: '', value: '',
    disabled: false, className: '', _attrs: {}, _handlers: {},
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    setAttribute(k, v) { this._attrs[k] = v; },
    getAttribute(k) { return this._attrs[k]; },
    appendChild(ch) { this.children.push(ch); return ch; },
    // innerHTML='' 在真 DOM 里清空子节点 —— 桩必须同语义，否则「重画」后旧缩略图还挂着，
    // 数出来的张数是历史累计（本测试第一版就栽在这：桩骗了尺子）
    set innerHTML(v) { this._html = v; if (v === '') this.children.length = 0; },
    get innerHTML() { return this._html || ''; },
    addEventListener(type, fn) { (this._handlers[type] = this._handlers[type] || []).push(fn); },
    fire(type, ev) { (this._handlers[type] || []).forEach((fn) => fn(ev || {})); },
  };
}
function makeDom() {
  const nodes = {
    '#composer-warn': el('div'), '#send-btn': el('button'), '#attach-row': el('div'),
    '#composer': el('div'), '#input': el('textarea'),
  };
  const docHandlers = {};
  const doc = {
    createElement: (t) => el(t),
    addEventListener(type, fn) { (docHandlers[type] = docHandlers[type] || []).push(fn); },
    fire(type, ev) { (docHandlers[type] || []).forEach((fn) => fn(ev || {})); },
  };
  return { nodes, doc };
}

(async () => {
/* ---------------- [1] 警告条：show / clear ---------------- */
console.log('\n[1] showComposerWarn / clearComposerWarn');
{
  const { nodes, doc } = makeDom();
  C.configure({ document: doc, $: (s) => nodes[s] || null });
  C.showComposerWarn('⚠ 超过 8MB');
  check('show：文字进条、hidden=false', nodes['#composer-warn'].textContent === '⚠ 超过 8MB' && nodes['#composer-warn'].hidden === false);
  C.clearComposerWarn();
  check('clear：hidden=true 且文字清空（留着旧字下次 show 前会闪一帧旧话）',
    nodes['#composer-warn'].hidden === true && nodes['#composer-warn'].textContent === '');
  C.configure({ $: () => null });
  let threw = false;
  try { C.showComposerWarn('x'); C.clearComposerWarn(); } catch { threw = true; }
  check('节点不在（$ 回 null）不抛', !threw);
}

/* ---------------- [2] 发送钮：streaming / 文字 / 附件 ---------------- */
console.log('\n[2] updateSendBtn');
{
  const { nodes, doc } = makeDom();
  let streaming = false, input = '', atts = [];
  C.configure({
    document: doc, $: (s) => nodes[s] || null,
    isStreaming: () => streaming, inputValue: () => input, attachments: () => atts,
  });
  C.updateSendBtn();
  check('无字无图 → 禁用', nodes['#send-btn'].disabled === true);
  input = '你好';
  C.updateSendBtn();
  check('有字 → 可用', nodes['#send-btn'].disabled === false);
  input = '   ';
  C.updateSendBtn();
  check('纯空白不算字', nodes['#send-btn'].disabled === true);
  atts = [{ name: 'a.png' }];
  C.updateSendBtn();
  check('无字有图 → 可用（只发图是合法消息）', nodes['#send-btn'].disabled === false);
  streaming = true; input = ''; atts = [];
  C.updateSendBtn();
  check('streaming → 恒可用（那颗钮此刻是「停止」）', nodes['#send-btn'].disabled === false);
}

/* ---------------- [3] 附件流水线：addFiles 逐张收、坏图一句话 ---------------- */
console.log('\n[3] addFiles / appendAttachments / reportAttachProblems');
{
  const { nodes, doc } = makeDom();
  const atts = [];
  const warns = [];
  let putCalls = [];
  C.configure({
    document: doc, $: (s) => nodes[s] || null,
    attachments: () => atts, blobsMaxBytes: () => 8 * 1024 * 1024,
    isStreaming: () => false, inputValue: () => '',
    attachmentPart: (a) => ({ type: 'image_url', blobRef: a.ref, name: a.name }),
    displaySrcOfPart: () => '', makeImgMissing: () => el('div'), onImgError: () => {},
    planAttach: (list) => ({ ok: list.filter((f) => f.size > 0), bad: list.filter((f) => !(f.size > 0)).map((f) => ({ name: f.name, why: '空文件' })) }),
    formatBytes: (n) => n + 'B', attachProblemLine: (bad) => bad.length ? bad.map((b) => b.name + '：' + b.why).join('；') : '',
    attachSummaryText: () => '',
    blobsPut: async (p) => { putCalls.push(p); return p.name === 'bad.png' ? { ok: false, error: '写入失败' } : { ok: true, ref: { hash: 'h', ext: 'png' } }; },
    isEphemeralContext: () => false,
  });
  const file = (name, size) => ({ name, size, type: 'image/png', arrayBuffer: async () => new ArrayBuffer(size) });
  const added = await C.addFiles([file('ok1.png', 10), file('bad.png', 10), file('empty.png', 0), file('ok2.png', 10)], 'paste');
  check('一张写失败不牵连整批：2 张收进、返回 2', added === 2 && atts.length === 2, { added, atts: atts.map((a) => a.name) });
  check('失败的合成一句话进警告条（不 alert）', /bad\.png：写入失败/.test(nodes['#composer-warn'].textContent), nodes['#composer-warn'].textContent);
  check('空文件在 plan 层就被拦（不进 blobsPut；bad.png 是写入层失败，会进）',
    putCalls.length === 3 && !putCalls.some((p) => p.name === 'empty.png'), putCalls.map((p) => p.name));
  check('appendAttachments 是唯一 push 点且 push 与重画成对（row 里有 2 个缩略图）',
    nodes['#attach-row'].children.filter((c) => c.className === 'attach-thumb').length === 2);
  check('空入参返回 0、不动列表', (await C.addFiles([], 'paste')) === 0 && atts.length === 2);
  // inline（临时会话）：blobsPut 带 inline:true，回 dataUrl 时收 dataUrl 不收 ref
  let inlineSeen = null;
  C.configure({
    isEphemeralContext: () => true,
    blobsPut: async (p) => { inlineSeen = p.inline; return { ok: true, dataUrl: 'data:image/png;base64,x' }; },
  });
  await C.addFiles([file('eph.png', 5)], 'paste');
  check('临时会话：inline:true 下发、收的是 dataUrl 不是 ref（一个字节不写盘）',
    inlineSeen === true && atts[atts.length - 1].dataUrl && !atts[atts.length - 1].ref);
}

/* ---------------- [4] ✕ 按对象删（批次 22 修过的缺陷，不许搬回去） ---------------- */
console.log('\n[4] renderAttachRow 的 ✕');
{
  const { nodes, doc } = makeDom();
  const atts = [{ name: 'a.png', ref: { hash: 'h1', ext: 'png' } }, { name: 'b.png', ref: { hash: 'h2', ext: 'png' } }];
  C.configure({
    document: doc, $: (s) => nodes[s] || null,
    attachments: () => atts, isStreaming: () => false, inputValue: () => '',
    attachmentPart: (a) => ({ type: 'image_url', blobRef: a.ref, name: a.name }),
    displaySrcOfPart: () => '', makeImgMissing: () => el('div'), onImgError: () => {},
    formatBytes: (n) => n + 'B', attachSummaryText: () => '',
  });
  C.renderAttachRow();
  const thumbs = nodes['#attach-row'].children.filter((c) => c.className === 'attach-thumb');
  const xOf = (t) => t.children.find((c) => c.tagName === 'button');
  // 先取两个 ✕（模拟「NodeList 是点之前取的」），再连点：按下标删的旧实现这里会删错人
  const x0 = xOf(thumbs[0]), x1 = xOf(thumbs[1]);
  x0.fire('click');
  x1.fire('click');
  check('对一批 ✕ 连着点：两个都删干净（按对象删；按下标删时最后一个永远删不掉）', atts.length === 0, atts.map((a) => a.name));
  // 已不在列表里的对象再点：什么都不做（splice(-1) 会误删最后一个）
  atts.push({ name: 'c.png' });
  C.renderAttachRow();
  x0.fire('click'); // 旧节点、旧对象
  check('陈旧 ✕ 再点不误删别人（indexOf<0 早退）', atts.length === 1 && atts[0].name === 'c.png');
}

/* ---------------- [5] 拖放四事件 ---------------- */
console.log('\n[5] bindDropUpload');
{
  const { nodes, doc } = makeDom();
  let dropped = null;
  C.configure({
    document: doc, $: (s) => nodes[s] || null,
    attachments: () => [], blobsMaxBytes: () => 0, isStreaming: () => false, inputValue: () => '',
    planAttach: (list) => ({ ok: [], bad: [] }), attachProblemLine: () => '', attachSummaryText: () => '',
    formatBytes: (n) => String(n), attachmentPart: () => null, displaySrcOfPart: () => '',
    makeImgMissing: () => el('div'), onImgError: () => {}, isEphemeralContext: () => false,
    blobsPut: async () => ({ ok: true, ref: { hash: 'h', ext: 'png' } }),
  });
  C.bindDropUpload();
  const area = nodes['#composer'];
  const filesEv = (files) => {
    let prevented = false;
    return { dataTransfer: { types: ['Files'], files: files || [], dropEffect: '' }, preventDefault() { prevented = true; }, get _prevented() { return prevented; } };
  };
  const enter = filesEv();
  doc.fire('dragenter', enter);
  check('dragenter（Files）→ 高亮', area.classList.contains('drop-on'));
  const over = filesEv();
  doc.fire('dragover', over);
  check('dragover 必须 preventDefault（否则 drop 根本不来）+ dropEffect=copy', over._prevented && over.dataTransfer.dropEffect === 'copy');
  doc.fire('dragleave', {});
  check('计数归零 → 高亮灭', !area.classList.contains('drop-on'));
  const drop = filesEv([{ name: 'd.png', size: 3, type: 'image/png', arrayBuffer: async () => new ArrayBuffer(3) }]);
  doc.fire('drop', drop);
  check('drop 必须 preventDefault（否则拿 file:// 去导航，用户看到「拖进来没反应」）', drop._prevented);
  // 文字拖拽不接管
  const textEv = { dataTransfer: { types: ['text/plain'], files: [] }, preventDefault() { this._p = true; } };
  doc.fire('dragover', textEv);
  check('只接管 Files：拖选中文字进来不 preventDefault（不吃输入框自己的拖字语义）', !textEv._p);
}

/* ---------------- [6] 问候语：按天轮换 + 指定日 ---------------- */
console.log('\n[6] parseGreetings / pickGreeting');
{
  const now = new Date();
  const mm = now.getMonth() + 1, dd = now.getDate(), yy = now.getFullYear();
  const p = C.parseGreetings('01-01|新年好\n' + yy + '-' + mm + '-' + dd + '|今天快乐\nbrand|正文甲\n正文乙');
  check('指定日两种前缀都认（MM-DD 与 YYYY-MM-DD），池行不进 dated', p.dated.length === 2 && p.pool.length === 2, p);
  const g = C.pickGreeting({ greetings: mm + '-' + dd + '|今天快乐\n池甲\n池乙' });
  check('指定日优先于池（今天命中）', g.body === '今天快乐', g);
  const g2 = C.pickGreeting({ greetings: (yy + 1) + '-' + mm + '-' + dd + '|明年才说\n池甲' });
  check('年份不匹配不命中（明年那句今天不说）', g2.body === '池甲', g2);
  const g3 = C.pickGreeting({ greetings: '' });
  check('池空回退内置且只有一句「你好」（池长 1 → 每天同一句，不凭空换话术）',
    C.DEFAULT_GREETINGS.length === 1 && g3.body === '你好' && g3.brand === '', g3);
  const g4 = C.pickGreeting({ greetings: 'Sancho|你好呀' });
  check('brand|正文 拆两截（着色写法兼容）', g4.brand === 'Sancho' && g4.body === '你好呀', g4);
  const g5 = C.pickGreeting(null);
  check('settings 为 null 不抛（首帧 settings 还没到）', g5.body === '你好');
}

/* ---------------- [7] 粘贴：html 内嵌图 + 文字一起收（「复制整条消息」第六层） ---------------- */
console.log('\n[7] onPasteImage：html 内嵌图还原 + 文字不吞');
{
  const { nodes, doc } = makeDom();
  const atts = [];
  let sendCalls = 0;
  C.configure({
    document: doc, $: (s) => nodes[s] || null,
    attachments: () => atts, blobsMaxBytes: () => 8 * 1024 * 1024,
    isStreaming: () => false, inputValue: () => nodes['#input'].value,
    updateSendState: () => { sendCalls++; },
    attachmentPart: (a) => ({ type: 'image_url', blobRef: a.ref, name: a.name }),
    displaySrcOfPart: () => '', makeImgMissing: () => el('div'), onImgError: () => {},
    planAttach: (list) => ({ ok: list.filter((f) => f.size > 0), bad: [] }),
    formatBytes: (n) => n + 'B', attachProblemLine: () => '', attachSummaryText: () => '',
    blobsPut: async () => ({ ok: true, ref: { hash: 'h', ext: 'png' } }),
    isEphemeralContext: () => false,
  });
  const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
  const html = '<div>文字部分</div><img src="data:image/png;base64,' + PNG_B64 + '" alt="图1">' +
    '<img src="data:image/jpeg;base64,' + PNG_B64 + '">';
  // 纯函数：两张都提出来、mime/体积对、坏 base64 单张跳过
  const got = C.htmlPasteImages(html + '<img src="data:image/png;base64,!!!">');
  check('html 里两张内嵌图都还原成 File 形状（第三张坏 base64 跳过不牵连）',
    got.length === 2 && got[0].type === 'image/png' && got[1].type === 'image/jpeg' && got[0].size === 7, got.map((f) => [f.name, f.type, f.size]));
  // 整条粘贴：无位图项、只有 text/plain + text/html —— 字进输入框、图进附件、默认粘贴被拦
  const input = nodes['#input'];
  input.value = '前缀'; input.selectionStart = input.selectionEnd = 2;
  let prevented = false;
  const ev = {
    clipboardData: {
      items: [{ type: 'text/plain' }, { type: 'text/html' }],
      getData: (t) => (t === 'text/plain' ? '我文字呢' : t === 'text/html' ? html : ''),
    },
    preventDefault() { prevented = true; },
  };
  C.onPasteImage(ev);
  await new Promise((r) => setTimeout(r, 0)); // addFiles 是 async
  check('有图 → preventDefault（接管这次粘贴）', prevented === true);
  check('文字插进输入框光标处（拦了默认粘贴不许吞字）', input.value === '前缀我文字呢' && input.selectionStart === 6, input.value);
  check('字变了发送钮当场对账（updateSendState 被调）', sendCalls > 0, sendCalls);
  check('html 里的两张图走 addFiles 收进附件区', atts.length === 2, atts.map((a) => a.name));
  // 纯文字：不拦（textarea 默认粘贴自己插字），附件不动
  let prevented2 = false;
  C.onPasteImage({
    clipboardData: { items: [{ type: 'text/plain' }], getData: (t) => (t === 'text/plain' ? '只有字' : '') },
    preventDefault() { prevented2 = true; },
  });
  check('纯文字粘贴不接管（默认行为插字）、附件不动', prevented2 === false && atts.length === 2);
  // 有位图文件（截图粘贴）：照旧走文件路，不去 html 里重复提图
  let prevented3 = false;
  const shot = { name: 'image.png', size: 5, type: 'image/png', arrayBuffer: async () => new ArrayBuffer(5) };
  C.onPasteImage({
    clipboardData: {
      items: [{ type: 'image/png', getAsFile: () => shot }],
      getData: (t) => (t === 'text/html' ? html : ''),
    },
    preventDefault() { prevented3 = true; },
  });
  await new Promise((r) => setTimeout(r, 0));
  check('位图优先：有 image/* 文件就不再从 html 提（同一张图不许收两遍）', prevented3 === true && atts.length === 3, atts.length);
}

console.log('\nCOMPOSER-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
})();
