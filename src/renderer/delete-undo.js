/* delete-undo.js — 删除与撤销（2026-11-21 拆 app.js 第七刀整体搬入）
 *
 * 核心契约：**10 秒窗口内不落盘，关软件也不会真删**。
 * 删除（整会话 softDelete / 一轮问答 deleteRound）先把东西从内存里摘掉、开撤销条；
 * 窗口到点 commitFn 才真落盘；中途反悔 undoFn 把东西原样放回去。
 * 期间挂起的防抖保存必须取消（saveTimer）—— 否则窗口内磁盘已经被防抖写过了，
 * 「关软件也不会真删」就成了假话。这就是本模块要 configure 一个 cancelPendingSave 的原因。
 *
 * 与 #toast（feedback.js）的分工（批次 23 七面分工表）：撤销条**到点会真的执行删除**，
 * 本质是待办不是提示 —— 所以它不走 showToast，有自己的窗口与 commit/undo 语义。
 *
 * 删会话时提示「含 N 张图」（imageNote）：图片是内容寻址、去重共享的，且删除有撤销窗口 ——
 * 这里**不立刻删图**（撤销后还要用，同一张图也可能被别的会话引用）。只是把「它们仍在磁盘上」
 * 说出来，免得用户以为删了会话图片就没了（清理在「隐私与数据 → 清理孤儿图片」，那里有护栏）。
 *
 * composerFromMessage（批次 30）：一条消息 → 「能填回输入框的那份」{text, attachments}。
 * **纯函数**：图到底回得来吗、回填成什么形状，这类判定要能单测，交互那半只剩「把结果塞进去」。
 * 取词按 part 归一（textOfContent，经 configure 走别名层 —— 真源在 route-wire.js）：
 * `msg.content || ''` 对 part 数组会给出「[object Object],[object Object]」，那是坏得看得见；
 * 而只修文字不修图，用户会以为整条（含图）都要重发 ⇒ 改完再发，图是静默丢的，比前者更坏
 * （陷阱 42 ①）。所以两件事一起做。
 *
 * 接缝（陷阱 93/94/95 三件套）：
 * · app.js 侧 Object.assign(globalThis, …) 挂 9 个函数别名（test-ui-surfaces 收尾靠
 *   ctx.commitPendingDelete() 收掉 10 秒计时器，不然 node 进程白等满 10 秒才退）；
 * · 碰 app.js 真源的一律经 configure 走**箭头别名层**（陷阱 94）：$ / activeSession /
 *   streaming（state.streaming 是 getter，必须每次现读）/ sessions（活引用）/
 *   draftGet / draftSet（state.draft 可整体换）/ activeIdGet / activeIdSet /
 *   streamsGet（softDelete 要掐掉被删会话的后台流）/ removeStream / chatStop /
 *   renderSidebar / renderMessages / saveNow / cancelPendingSave / textOfContent；
 * · pendingDelete 收编进模块（app.js 内外无第二引用点，拆分前 grep 过）；
 * · document 经 configure 喂引用 + typeof 守卫（陷阱 95）。本模块只经 $ 碰 DOM，
 *   不裸写 document/window/Event —— configure 清单里那一项是给默认兜底用的。
 * 加载：index.html 里 <script src="delete-undo.js"> 在 app.js **之前**（同 Feedback 先例）；
 * node 侧 require 得到同一个 factory 产物。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DeleteUndo = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 接缝默认值：没 configure 时纯函数（composerFromMessage / imageNote）也能跑；
  // 真删除路径必须 configure（app.js 装载即接线，浏览器里不存在未接线的路）。
  let $ = (sel) => (typeof document !== 'undefined' ? document.querySelector(sel) : null);
  let activeSession = () => null;
  let streaming = () => null;
  let sessions = () => [];
  let draftGet = () => null;
  let draftSet = () => {};
  let activeIdGet = () => null;
  let activeIdSet = () => {};
  let streamsGet = () => new Map();
  let removeStream = () => {};
  let chatStop = () => {};
  let renderSidebar = () => {};
  let renderMessages = () => {};
  let saveNow = () => {};
  // 单条真删出口（2026-12-01）：只递 id，不整库。未接线（老宿主/单测桩）回落 saveNow() —— 语义不变，只是慢。
  let sendDelete = (id) => saveNow();
  // 正文懒加载闸门（阶段③）：删除前把摘要行的正文取回来（imageNote 数图 / 撤销落盘都靠它）。
  // 未接线默认 resolve(true)：老宿主/单测桩行为逐字同旧。
  let ensureLoaded = () => Promise.resolve(true);
  let cancelPendingSave = () => {};
  let textOfContent = (c) => (typeof c === 'string' ? c : '');
  function configure(deps) {
    if (!deps) return;
    const setters = {
      $: (v) => ($ = v), activeSession: (v) => (activeSession = v), streaming: (v) => (streaming = v),
      sessions: (v) => (sessions = v), draftGet: (v) => (draftGet = v), draftSet: (v) => (draftSet = v),
      activeIdGet: (v) => (activeIdGet = v), activeIdSet: (v) => (activeIdSet = v),
      streamsGet: (v) => (streamsGet = v), removeStream: (v) => (removeStream = v), chatStop: (v) => (chatStop = v),
      renderSidebar: (v) => (renderSidebar = v), renderMessages: (v) => (renderMessages = v),
      saveNow: (v) => (saveNow = v), cancelPendingSave: (v) => (cancelPendingSave = v),
      sendDelete: (v) => (sendDelete = v),
      ensureLoaded: (v) => (ensureLoaded = v),
      textOfContent: (v) => (textOfContent = v),
    };
    for (const k of Object.keys(setters)) if (typeof deps[k] === 'function') setters[k](deps[k]);
  }

  // 一条消息 → 「能填回输入框的那份」：文字 + 图片附件（批次 30，纯函数，论证见文件头）
  function composerFromMessage(msg) {
    const text = textOfContent(msg && msg.content);
    const attachments = [];
    const parts = msg && Array.isArray(msg.content) ? msg.content : [];
    for (const p of parts) {
      if (!p || p.type !== 'image_url') continue;
      // 新格式带 blobRef（普通会话），老格式内联 dataUrl（临时会话 / 老库里的历史附件）——
      // 两种都收成附件区认识的形状（{ref} 或 {dataUrl}，与 addFiles 收进来的那两种一模一样）。
      if (p.blobRef) attachments.push({ ref: p.blobRef, name: p.name });
      else if (p.image_url && typeof p.image_url.url === 'string') attachments.push({ dataUrl: p.image_url.url, name: p.name });
    }
    return { text, attachments };
  }

  /* ---------- 删除与撤销：10 秒窗口内不落盘，关软件也不会真删 ---------- */
  let pendingDelete = null; // { timer, undo(), commit() }

  function hideUndoToast() {
    $('#undo-toast').hidden = true;
  }

  function commitPendingDelete() {
    if (!pendingDelete) return;
    clearTimeout(pendingDelete.timer);
    const commit = pendingDelete.commit;
    pendingDelete = null;
    hideUndoToast();
    commit();
  }

  function showUndoToast(text, undoFn, commitFn) {
    commitPendingDelete(); // 上一次的删除先落地
    cancelPendingSave(); // 取消挂起的防抖保存：窗口内磁盘保持删除前状态
    pendingDelete = {
      timer: setTimeout(() => {
        pendingDelete = null;
        hideUndoToast();
        commitFn(); // 窗口结束才真正落盘删除
      }, 10000),
      undo: undoFn,
      commit: commitFn,
    };
    $('#undo-text').textContent = text;
    $('#undo-toast').hidden = false;
  }

  function undoDelete() {
    if (!pendingDelete) return;
    clearTimeout(pendingDelete.timer);
    const undo = pendingDelete.undo;
    pendingDelete = null;
    hideUndoToast();
    undo();
  }

  // 删会话时提示「含 N 张图」（论证见文件头：不立刻删图，只把「仍在磁盘上」说出来）
  function imageNote(sess) {
    const names = new Set();
    const walk = (v) => {
      if (!v || typeof v !== 'object') return;
      if (Array.isArray(v)) { for (const x of v) walk(x); return; }
      if (v.blobRef) names.add(v.blobRef);
      for (const k of Object.keys(v)) walk(v[k]);
    };
    walk((sess && sess.messages) || []);
    return names.size ? `（含 ${names.size} 张图，仍在磁盘上，可在「隐私与数据」里清理）` : '';
  }

  function softDelete(sess) {
    // 并行：删会话要连带停掉它的后台流，否则孤儿流跑完往已删会话里写
    const run = streamsGet().get(sess.id);
    if (run) { chatStop(run.requestId); removeStream(run); }
    const isDraft = !!(draftGet() && draftGet().id === sess.id);
    const list = sessions();
    const index = list.findIndex((s) => s.id === sess.id);
    /* 阶段③（2026-12-01）：删的可能是**未加载的摘要行**（messages 是占位 []）。两件事必须做：
       ① imageNote 数的是正文里的图 —— 占位 [] 会数出 0 张，把「含 N 张图仍在磁盘上」说成没有；
       ② 撤销把 sess 原样放回后 saveNow(sess) 会撞上 sendSave 的未加载闸门 → 先取正文再落盘。
       所以删除前就把正文取回来（一行读，毫秒级；失败也照删 —— 真删只递 id，不依赖正文）。 */
    const pre = ensureLoaded(sess); // 未接线（老宿主/单测桩）默认 resolve(true)，行为逐字同旧
    if (isDraft) draftSet(null);
    else if (index >= 0) list.splice(index, 1);
    if (activeIdGet() === sess.id) {
      activeIdSet(list.length ? [...list].sort((a, b) => b.updatedAt - a.updatedAt)[0].id : null);
    }
    renderSidebar();
    renderMessages();
    pre.then(() => {
      showUndoToast(
        `已删除「${sess.title}」` + imageNote(sess),
        () => {
          if (isDraft) draftSet(sess);
          else list.splice(index < 0 ? list.length : Math.min(index, list.length), 0, sess);
          renderSidebar();
          renderMessages();
          saveNow(sess); // 撤销 = 把这条会话原样放回去：save-one 就够，不整库（2026-12-01）
        },
        () => { if (isDraft) return; sendDelete(sess.id); } // 真删只递 id（草稿本来就不在盘上，无需落盘）
      );
    });
  }

  // 删除一轮问答：问题与它的回答成对移除
  function deleteRound(mid) {
    if (streaming()) return;
    const sess = activeSession();
    if (!sess) return;
    const idx = sess.messages.findIndex((m) => m.id === mid);
    if (idx < 0) return;
    const removed = [];
    if (sess.messages[idx].role === 'assistant') {
      if (idx > 0 && sess.messages[idx - 1].role === 'user') removed.push({ msg: sess.messages[idx - 1], index: idx - 1 });
      removed.push({ msg: sess.messages[idx], index: idx });
    } else {
      removed.push({ msg: sess.messages[idx], index: idx });
      if (idx + 1 < sess.messages.length && sess.messages[idx + 1].role === 'assistant') {
        removed.push({ msg: sess.messages[idx + 1], index: idx + 1 });
      }
    }
    [...removed].sort((a, b) => b.index - a.index).forEach((r) => sess.messages.splice(r.index, 1));
    sess.updatedAt = Date.now();
    renderMessages();
    showUndoToast(
      '这轮问答已删除',
      () => {
        removed.sort((a, b) => a.index - b.index).forEach((r) => sess.messages.splice(r.index, 0, r.msg));
        renderMessages();
        saveNow(sess); // 只动这一条会话的消息数组：save-one，不整库（2026-12-01）
      },
      () => saveNow(sess) // 真删也只删这条会话里的几行消息：行集合没变，save-one 就够
    );
  }

  return { configure, composerFromMessage, hideUndoToast, commitPendingDelete, showUndoToast, undoDelete, imageNote, softDelete, deleteRound };
});
