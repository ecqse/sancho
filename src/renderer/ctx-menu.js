/* ctx-menu.js — 右键菜单（批次 21，清单第 15 条；2026-11-21 拆 app.js 第五刀整体搬入）
 *
 * 起因（清单第 15 条「右键复制」）：复制在这个应用里只有两条 hover 路 —— 代码块的「复制」钮、
 * 助手消息工具条的「复制全文」。**右键点哪儿都没有反应**：Electron 默认不提供上下文菜单
 * （那是浏览器/系统给的，不是 Electron 给的），于是「划一段 → 右键 → 复制」这条所有桌面软件
 * 都有的动作在这里是死的。
 *
 * 三条纪律，都是本仓已经付过学费的：
 * · **唯一的写出口**：右键复制照样走 copyTextToClipboard（→ 主进程 app:copy-text）。绝不另开
 *   navigator.clipboard（本窗口那条路被隐私批次 8 拒死），也绝不在这里写第二份「失败怎么办」。
 *   剪贴板权限关掉时主进程回 {ok:false} 并把理由带回来 —— 清单第 11 条那道闸门自动覆盖右键这条路。
 * · **失败必须有形**：复制失败时菜单项自己变红说「复制失败」，且**多留一秒**再关菜单。
 *   「点了没反应」正是陷阱 53 那个形状（静默的失败会被当成「这个按钮坏了」）。
 * · **不为空弹菜单**：一条可复制的都没有（右键落在空白处）就不开菜单、并把已开的那个关掉 ——
 *   弹一个「什么都没有」的框比不弹更让人困惑。
 *
 * 「粘贴」（2026-12 用户点名「复制了输出内容，输入框右键却没有粘贴」）：当年故意不做，
 * 因为要读系统剪贴板、而当时的纪律是剪贴板内容永不进渲染层。**用户已拍板要做**：
 * 权限清单长出「读系统剪贴板」（clipboardRead，与写分项），主进程开 app:read-clipboard
 * 通道 —— 只在用户点「粘贴」那一下读一次，内容只进输入框（与 Ctrl+V 的原生 paste 同等信息流，
 * 那条路本来就一直通着）。没有轮询/后台读；权限关掉 = 菜单项不摆 + 通道拒绝双保险。
 * 读的实现经 configure 喂 readClipboard（app.js 包 window.api.readClipboard），
 * 未接线（老宿主/单测桩）默认回 null → 菜单照摆「粘贴」但点了显示失败，绝不抛。
 *
 * 接缝（陷阱 93/94 三件套 + 第五刀新踩的一条）：
 * · app.js 侧 Object.assign(globalThis, …) 挂 7 个函数别名（vm 沙箱测试靠 ctx[fn] 取，
 *   test-ctx-menu.js 的 ctxCopyItems / ctxInputItems 就靠这个形状）；
 * · 碰 app.js 真源的三样经 configure 喂进来：$（DOM 选择器）、activeSession（当前会话）、
 *   copyTextToClipboard（唯一写剪贴板出口）。默认实现用模块自家兜底，configure 可换 ——
 *   测试换全局绑定的 spy 链在 app.js 的箭头函数层求值，读的是沙箱全局（陷阱 94 的正解）；
 * · **DOM 全局（document / window / Event）也必须经 configure 喂**：UMD 经 node require 装载时
 *   函数闭包在**模块 realm**，裸写 document 解析到 node 全局（没有）—— 浏览器里没事、
 *   vm 测试里 bind() 当场 ReferenceError 中断、后面所有委托静默没绑（第五刀当天实测，
 *   症状是「删除/复制/编辑全失效」而纯函数测试全绿）。configure 传的引用在 app.js 沙箱里求值，
 *   拿到的才是沙箱的桩。默认值仍指向真全局（浏览器不 configure 也能跑）；
 * · ctxState（el / returnFocus）收编进模块：app.js 内外都没有第二个引用点（拆分前 grep 过），
 *   不需要读写代理。
 * 加载：index.html 里 <script src="ctx-menu.js"> 在 app.js **之前**（同 ContextGuard 先例）；
 * node 侧 require 得到同一个 factory 产物。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.CtxMenu = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 接缝默认值：没 configure 时也不抛（node require 只取纯函数时根本走不到 DOM 路径）。
  // document/window/Event 是**引用**不是调用：configure 时 app.js 沙箱里有什么就喂什么。
  let $ = (sel) => document.querySelector(sel);
  let activeSession = () => null;
  let copyTextToClipboard = async () => false;
  let doc = typeof document !== 'undefined' ? document : null;
  let win = typeof window !== 'undefined' ? window : null;
  let Evt = typeof Event !== 'undefined' ? Event : null;
  // 图片动作（2026-12「发出去的图引用不了」+「为什么我不能右键直接复制图片」）：
  // 右键缩略图 → 复制图片（位图进系统剪贴板）/ 引用到输入框。
  // 未接线（老宿主/单测桩）默认 no-op —— 菜单项照摆，点了不动，绝不抛。
  let quoteImage = () => false;
  let copyImage = () => false;
  // 图文整条复制（2026-12「点问题只能复制文字不能复制图片」）：走 app.js 接线的
  // copyMessageToClipboard（→ 主进程 app:copy-message）。回 {ok,missing} 或 false。
  let copyMessage = async () => false;
  // 粘贴（2026-12）：读一次剪贴板文字，回 {ok,text} / {ok:false,error} / null（未接线）。
  // canPaste：宿主说「现在能不能粘」（权限项开着才摆菜单项 —— 不摆一条注定失败的）。
  let readClipboard = async () => null;
  let canPaste = () => false;
  let textOfContent = (c) => (typeof c === 'string' ? c : '');
  let displaySrcOfPart = () => '';
  function configure(deps) {
    if (!deps) return;
    if (typeof deps.$ === 'function') $ = deps.$;
    if (typeof deps.activeSession === 'function') activeSession = deps.activeSession;
    if (typeof deps.copyTextToClipboard === 'function') copyTextToClipboard = deps.copyTextToClipboard;
    if (typeof deps.quoteImage === 'function') quoteImage = deps.quoteImage;
    if (typeof deps.copyImage === 'function') copyImage = deps.copyImage;
    if (typeof deps.copyMessage === 'function') copyMessage = deps.copyMessage;
    if (typeof deps.readClipboard === 'function') readClipboard = deps.readClipboard;
    if (typeof deps.canPaste === 'function') canPaste = deps.canPaste;
    if (typeof deps.textOfContent === 'function') textOfContent = deps.textOfContent;
    if (typeof deps.displaySrcOfPart === 'function') displaySrcOfPart = deps.displaySrcOfPart;
    if (deps.document) doc = deps.document;
    if (deps.window) win = deps.window;
    if (deps.Event) Evt = deps.Event;
  }

  // 该摆哪几条（**纯函数**：只吃普通值、只吐普通值 —— 好单测，见 test/test-ctx-menu.js）
  // sel = { role, text, codeText, selection, onImage, hasImages }；顺序即显示顺序：图片 → 选中 → 代码 → 全文。
  // onImage：右键落在缩略图上时摆「复制图片」（位图进系统剪贴板，op='copyImage'）与
  // 「引用到输入框」（op='quote'）—— 图片不是文本，走不了 copyTextToClipboard 那条路，各自分流。
  // hasImages：整条消息带图（不管右键落在哪）→ 「复制我发的这条」升级为图文一起复制
  // （op='copyMessage'，2026-12「点问题只能复制文字不能复制图片」）：文本那条路只带得走
  // textOfContent 的文字，图片会静默丢掉 —— 标签必须说清「含图片」，不许复制完让用户自己发现少了图。
  function ctxCopyItems(sel) {
    const out = [];
    if (sel.onImage) {
      out.push({ id: 'copyImage', op: 'copyImage', label: '复制图片', text: '' });
      out.push({ id: 'quote', op: 'quote', label: '引用到输入框', text: '' });
    }
    const add = (id, label, val) => {
      if (!val || !String(val).trim()) return; // 空串不进菜单：主进程会以 'empty' 拒收，
      if (out.some((i) => i.text === val)) return; // 那会摆出一条**注定失败**的「复制失败」
      out.push({ id, op: 'copy', label, text: val });
    };
    add('sel', '复制选中', sel.selection);
    add('code', '复制代码', sel.codeText);
    if (sel.hasImages) {
      // 纯图消息（text 为空）也摆：主进程 app:copy-message 收「只有图」的载荷，
      // 不走 add() 的空串闸 —— 那条闸是给纯文本通道（'empty' 拒收）定的。
      // ⚠ text 必须带**消息真文字**（2026-12「我文字呢」：这里曾写死 ''，右键整条复制
      // 永远只带图不带字 —— 空串闸绕过去了，文字也跟着被绕没了。摆不摆看 hasImages，
      // 带什么字看 sel.text，两件事别搅在一个字段里）。
      out.push({
        id: 'all', op: 'copyMessage', text: sel.text || '',
        label: sel.role === 'user' ? '复制我发的这条（含图片）' : '复制全文（含图片）',
      });
    } else {
      add('all', sel.role === 'user' ? '复制我发的这条' : '复制全文', sel.text);
    }
    return out;
  }

  // 输入框右键：粘贴 / 剪切 / 复制 / 全选（纯函数，同样只吃普通值）。
  // 没有选区时不摆剪切/复制 —— 把一段空文字写进剪贴板是没有意义的动作，摆出来只会让人以为菜单坏了。
  // 粘贴放最前（桌面软件的惯例顺序），且只在宿主说能粘（clipboardRead 权限开着）时摆 ——
  // 「不为空弹菜单 / 不摆注定失败的项」两条老纪律都照旧。
  function ctxInputItems(st) {
    const out = [];
    const s = (st && st.selection) || '';
    if (st && st.canPaste) out.push({ id: 'paste', op: 'paste', label: '粘贴', text: '' });
    if (s) {
      out.push({ id: 'cut', op: 'cut', label: '剪切', text: s });
      out.push({ id: 'copy', op: 'copy', label: '复制', text: s });
    }
    out.push({ id: 'selectAll', op: 'selectAll', label: '全选', text: '' });
    return out;
  }

  // quotePart：这次右键对应的那个 image_url part（不是缩略图右键时为 null）。
  // 开菜单那一刻记下、activateCtxItem('quote') 时交给 quoteImage —— 菜单开着期间
  // 消息可能重渲染，攥 DOM 节点会失效，攥 part（数据对象）不会。
  // msgParts：整条消息的 image_url part 列表（copyMessage 图文整条复制用，同样攥数据不攥 DOM）。
  const ctxState = { el: null, returnFocus: null, quotePart: null, msgParts: null };

  function ctxMenuEl() {
    if (ctxState.el) return ctxState.el;
    const el = doc.createElement('div');
    el.id = 'ctx-menu';
    el.hidden = true;
    el.setAttribute('role', 'menu');
    el.setAttribute('aria-label', '操作菜单');
    // 菜单项自己的 mousedown 不冒泡到 document：外面那个监听器是「点别处就关」，
    // 不拦住的话第一下点菜单项就会被它关掉（点到的还是那片像素，但节点已经被摘了）。
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('keydown', (e) => {
      const btns = Array.from(el.querySelectorAll('.ctx-item'));
      if (!btns.length) return;
      const i = btns.indexOf(doc.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); closeCtxMenu(true); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const d = e.key === 'ArrowDown' ? 1 : -1;
        const at = i < 0 ? (d > 0 ? -1 : 0) : i;
        btns[(at + d + btns.length) % btns.length].focus();
        return;
      }
      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        (e.key === 'Home' ? btns[0] : btns[btns.length - 1]).focus();
      }
    });
    doc.body.appendChild(el);
    ctxState.el = el;
    return el;
  }

  function closeCtxMenu(restoreFocus) {
    const el = ctxState.el;
    const wasOpen = !!el && !el.hidden;
    if (el) { el.hidden = true; el.innerHTML = ''; }
    const back = ctxState.returnFocus;
    ctxState.returnFocus = null;
    // 键盘开的菜单要把焦点还回去。条件是「存在 + 还在文档里」：整体重渲染过的节点 isConnected 为假，
    // 那时 focus() 会把焦点丢给 body —— 键盘用户会发现自己被扔到了页面开头。
    if (restoreFocus && back && back.isConnected && typeof back.focus === 'function') back.focus();
    return wasOpen;
  }

  // 打开：贴指针放，但**钳在视口内** —— 右/下边缘越出去的那一截永远点不到
  function openCtxMenu(items, x, y) {
    if (!items || !items.length) { closeCtxMenu(false); return false; }
    const el = ctxMenuEl();
    el.innerHTML = '';
    const active = doc.activeElement;
    if (active && active !== doc.body && !el.contains(active)) ctxState.returnFocus = active;
    for (const it of items) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'ctx-item';
      b.setAttribute('role', 'menuitem');
      b.dataset.id = it.id;
      b.dataset.op = it.op;
      b.textContent = it.label;
      b.addEventListener('click', () => activateCtxItem(it, b));
      el.appendChild(b);
    }
    el.hidden = false;
    const r = el.getBoundingClientRect();
    const pad = 8;
    el.style.left = Math.round(Math.max(pad, Math.min(x, win.innerWidth - r.width - pad))) + 'px';
    el.style.top = Math.round(Math.max(pad, Math.min(y, win.innerHeight - r.height - pad))) + 'px';
    const first = el.querySelector('.ctx-item');
    if (first) first.focus();
    return true;
  }

  // 一条菜单项：写剪贴板 / 全选 / 复制图片 / 引用图片，各自的反馈
  async function activateCtxItem(item, btn) {
    if (item.op === 'copyImage') {
      // 复制图片：交给 app.js 接线的 copyImage（→ 主进程 app:copy-image，位图进系统剪贴板）。
      // 失败必须有形（同复制文本那条纪律）：回 false 时菜单项变红说「复制失败」多留一秒再关。
      const part = ctxState.quotePart;
      const ok = part ? await copyImage(part) : false;
      btn.textContent = ok ? '已复制' : '复制失败';
      btn.classList.toggle('copy-failed', !ok);
      setTimeout(() => closeCtxMenu(false), ok ? 400 : 1600);
      return;
    }
    if (item.op === 'copyMessage') {
      // 图文整条复制（2026-12「点问题只能复制文字不能复制图片」）：文字 + 全部图片一起进剪贴板。
      // 交给 app.js 接线的 copyMessage（→ 主进程 app:copy-message）。失败必须有形（陷阱 53）；
      // 缺图（引用悬空）不算失败但必须说话 —— 静默丢图正是这条功能要修的病，不许换个地方再犯。
      const parts = ctxState.msgParts;
      const r = Array.isArray(parts) && parts.length ? await copyMessage(item.text, parts) : false;
      const ok = !!(r && r.ok);
      const missing = ok && r.missing ? r.missing : 0;
      const warn = ok && r.warn ? r.warn : '';
      // 软警告（第七层）：复制成功但读回暂时为空 —— 菜单项照说「已复制」，警告挂 title 不吞，
      // 多留一会儿让人看见；**不许**升成红字「复制失败」（字其实在，红字是骗人）。
      btn.textContent = ok ? (missing ? `已复制（${missing} 张图缺失）` : '已复制') : '复制失败';
      // 失败原因挂 title（悬停可见）：菜单项就一行字放不下整句，但原因不能吞（陷阱 53）。
      if (!ok && r && r.error) btn.title = r.error;
      if (warn) btn.title = warn;
      btn.classList.toggle('copy-failed', !ok || missing > 0);
      setTimeout(() => closeCtxMenu(false), ok && !missing && !warn ? 400 : 1600);
      return;
    }
    if (item.op === 'quote') {
      // 引用图片：交给 app.js 接线的 quoteImage（附件区唯一 push 点 appendAttachments 在那边）。
      // 失败必须有形（同复制那条纪律）：quoteImage 回 false 时菜单项变红说「引用失败」再关。
      const part = ctxState.quotePart;
      const ok = part ? await quoteImage(part) : false;
      btn.textContent = ok ? '已引用' : '引用失败';
      btn.classList.toggle('copy-failed', !ok);
      setTimeout(() => closeCtxMenu(false), ok ? 400 : 1600);
      return;
    }
    if (item.op === 'paste') {
      // 粘贴：主进程读一次剪贴板（app:read-clipboard），插到输入框**当下的光标处**（替换选区）。
      // 菜单开着期间焦点在菜单项上，但 textarea 的 selectionStart/End 不会因此丢 —— 与剪切同一条路。
      // 失败必须有形（陷阱 53）：读失败/权限拒/剪贴板为空都变红说话，多留一秒再关。
      const r = await readClipboard();
      const el = $('#input');
      const text = r && r.ok && typeof r.text === 'string' ? r.text : '';
      if (text && el && typeof el.setRangeText === 'function') {
        el.setRangeText(text, el.selectionStart, el.selectionEnd, 'end');
        el.dispatchEvent(new Evt('input')); // autoResize / 发送钮状态跟着变（与剪切同一条路）
        el.focus();
        closeCtxMenu(false);
        return;
      }
      btn.textContent = !r || !r.ok ? '粘贴失败' : '剪贴板是空的';
      if (r && r.error) btn.title = r.error; // 原因挂 title 不吞（同 copyMessage 那条纪律）
      btn.classList.add('copy-failed');
      setTimeout(() => closeCtxMenu(false), 1600);
      return;
    }
    if (item.op === 'selectAll') {
      closeCtxMenu(false);
      const el = $('#input');
      el.focus();
      el.select();
      return;
    }
    const word = item.op === 'cut' ? '剪切' : '复制';
    const ok = await copyTextToClipboard(item.text);
    if (ok && item.op === 'cut') {
      // 剪切 = 先写进剪贴板、再把选中的那段从输入框里删掉。删的是**当下的选区**
      // （不依赖剪贴板读权限 —— 本窗口没有那条路，见文件头第 4 条）。
      const el = $('#input');
      const start = el.selectionStart;
      const end = el.selectionEnd;
      if (end > start && typeof el.setRangeText === 'function') {
        el.setRangeText('', start, end, 'end');
        el.dispatchEvent(new Evt('input')); // 让 autoResize / 发送钮状态跟着变
      }
    }
    btn.textContent = ok ? '已' + word : word + '失败';
    btn.classList.toggle('copy-failed', !ok);
    // 失败多留一秒：一闪而过的「复制失败」等于没说（与代码块那颗钮同一条纪律，见陷阱 53）
    setTimeout(() => closeCtxMenu(false), ok ? 400 : 1600);
  }

  // 绑定：消息区与输入框各一个 contextmenu；点别处 / 滚 / 缩放 / 失焦一律关掉浮层
  function initCtxMenu() {
    const messages = $('#messages');
    messages.addEventListener('contextmenu', (e) => {
      const wrap = e.target.closest ? e.target.closest('.msg-wrap') : null;
      const codeEl = e.target.closest ? e.target.closest('.code-block') : null;
      const code = codeEl ? codeEl.querySelector('pre code') : null;
      const thumbEl = e.target.closest ? e.target.closest('img.thumb') : null;
      const sess = activeSession();
      const msg = wrap && sess ? sess.messages.find((m) => m.id === wrap.dataset.mid) : null;
      // 右键落在哪张图上：同一条消息可能带多张，按 src 对回 part（显示取址是确定性的，
      // blobRef → sancho-blob:// / 老 dataUrl 原样，同一 part 两次取址必得同一串）。
      // 对不回（缺失占位不是 img.thumb，根本进不来）就不摆引用项 —— 不摆一条注定失败的。
      let imgPart = null;
      if (thumbEl && msg && Array.isArray(msg.content)) {
        imgPart = msg.content.find((p) => p && p.type === 'image_url' && displaySrcOfPart(p) === thumbEl.src) || null;
      }
      ctxState.quotePart = imgPart;
      // 整条消息的图（图文整条复制用）：只认结构化 image_url part，与 composerFromMessage 同口径。
      const imgParts = msg && Array.isArray(msg.content)
        ? msg.content.filter((p) => p && p.type === 'image_url')
        : [];
      ctxState.msgParts = imgParts.length ? imgParts : null;
      const items = ctxCopyItems({
        role: msg ? msg.role : '',
        // 取词走 textOfContent（真源 route-wire）：part 数组直接 || '' 会糊成 [object Object]
        text: msg ? textOfContent(msg.content) : '',
        codeText: code ? code.innerText : '',
        selection: win.getSelection ? String(win.getSelection()) : '',
        onImage: !!imgPart,
        hasImages: imgParts.length > 0,
      });
      e.preventDefault(); // 只有真要开菜单的路径才拦默认行为
      // 键盘唤出的 contextmenu（Shift+F10）clientX/Y 是 0 —— 那是窗口左上角，菜单会飞到一个跟
      // 操作对象毫无关系的地方；改锚到目标元素自己身上。
      let x = e.clientX;
      let y = e.clientY;
      if (!x && !y) {
        const r = (wrap || e.target).getBoundingClientRect();
        x = r.left + 12;
        y = r.top + 12;
      }
      openCtxMenu(items, x, y);
    });
    $('#input').addEventListener('contextmenu', (e) => {
      const el = $('#input');
      const items = ctxInputItems({ selection: el.value.slice(el.selectionStart, el.selectionEnd), canPaste: canPaste() });
      e.preventDefault();
      openCtxMenu(items, e.clientX, e.clientY);
    });
    doc.addEventListener('mousedown', () => closeCtxMenu(false));
    win.addEventListener('resize', () => closeCtxMenu(false));
    win.addEventListener('blur', () => closeCtxMenu(false));
    messages.addEventListener('scroll', () => closeCtxMenu(false), { passive: true });
    $('#input').addEventListener('scroll', () => closeCtxMenu(false), { passive: true });
  }

  return { configure, ctxCopyItems, ctxInputItems, ctxMenuEl, closeCtxMenu, openCtxMenu, activateCtxItem, initCtxMenu };
});
