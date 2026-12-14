/* msg-search.js — 问题目录：长对话里「我当时问过什么」一眼翻到（2026-12）
 *
 * 为什么需要（用户原话，两轮）：
 *   第一轮「单个对话很长，不好检索里面的相关问题」→ 做成了关键词检索条；
 *   第二轮「我不要对话框，很多时候我自己都忘记当时问的是什么了」→ 点破真需求：
 *   **忘了问过什么的时候，关键词搜索帮不上忙** —— 它 presupposes 你还记得当时用的词。
 *   所以默认形态改成「问题目录」：点开（nav-bar「问过的」/ Ctrl+F）直接列出本会话
 *   你问过的每一轮（序号 + 问题预览 + 时间），扫一眼认出来点一下就跳过去；
 *   过滤框留着但**可留空**，想起来某个词时再收窄。它不是必须先打字的对话框。
 *
 * 四条刻意的取舍（与第一版相同，一条没变）：
 * · 取词与判定**复用 shared/session-search**（textOf / 归一 includes），谁也不许抄第二份 ——
 *   同一条消息侧栏说命中、会话内说不命中（或反过来），搜索就在骗人（那份头注释的原话）。
 *   过滤范围比侧栏宽一档是**有意的**：额外搜 reasoning（思考）与 tool_results（工具输出），
 *   因为「当时那个报错/那段代码」多半躺在工具结果里；每处命中带 kind 标签，用户分得清。
 * · 纯视图态：目录 / 过滤词 / 高亮全在内存，不进 store、不进 IPC、不改 chat 协议 ——
 *   翻目录是「看」的方式，不是会话数据的一部分（同已删小地图的先例）。
 * · 展开命中轮**不写** roundOpen/roundClosed 偏好集合：临时看一眼不该把用户的折叠布局改掉；
 *   代价是下一次全量重渲染（切会话回来等）会按原偏好折回去 —— 可接受，高亮本来就是一次性的。
 * · 高亮走 .msg-wrap 上的 class + 一次性 setTimeout 摘除，**不碰消息节点内部结构** ——
 *   renderMessages 的签名缓存与 paintLagSweep 都盯着气泡内容，往 .md 里插 <mark> 会被
 *   「屏上比数据短」自检当事故修掉。class 挂外层 wrap，节点被缓存复用也无害（定时器照摘）。
 *
 * 接缝（陷阱 93/94/95 三件套，同 ScrollMap 先例）：
 * · $ / activeSession / groupRounds / roundPreview / timeLabel / smoothScrollToNode /
 *   renderMessages 经 configure 喂（箭头别名层）；expandRoundForSearch 经 setExpandRound 喂；
 * · window.SessionSearch 经 search() getter 喂（热加载途中可能换）；
 * · document / setTimeout / clearTimeout 喂引用（vm 沙箱里这些全局到不了模块闭包）；
 * · 键盘监听由 bind() 调 bindMsgSearch() 挂 document（Escape 分支自己 stopPropagation，
 *   免得连带关掉右键菜单）；Ctrl+F 只在对话视图生效（对话框打开时让路；学习视图已退役）。
 * 加载：index.html 里 <script src="msg-search.js"> 在 scroll-map.js 之后、app.js 之前；
 * node 侧 require 得到同一个 factory 产物。模块本体单测 test/test-msg-search.js。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MsgSearch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  let doc = typeof document !== 'undefined' ? document : null;
  let setTimeoutFn = typeof setTimeout !== 'undefined' ? setTimeout : null;
  let clearTimeoutFn = typeof clearTimeout !== 'undefined' ? clearTimeout : null;
  let $ = () => null;
  let activeSession = () => null;
  let search = () => null; // window.SessionSearch（取词/归一判定的单一真源）
  let groupRounds = () => [];
  let roundPreview = () => '';
  let timeLabel = () => '';
  let smoothScrollToNode = () => {};
  let renderMessages = () => {};
  function configure(deps) {
    if (!deps) return;
    const setters = {
      document: (v) => (doc = v), setTimeout: (v) => (setTimeoutFn = v), clearTimeout: (v) => (clearTimeoutFn = v),
      $: (v) => ($ = v), activeSession: (v) => (activeSession = v),
      search: (v) => (search = v),
      groupRounds: (v) => (groupRounds = v),
      roundPreview: (v) => (roundPreview = v), timeLabel: (v) => (timeLabel = v),
      smoothScrollToNode: (v) => (smoothScrollToNode = v), renderMessages: (v) => (renderMessages = v),
    };
    for (const k of Object.keys(deps)) if (setters[k]) setters[k](deps[k]);
  }

  /* ---------------- 纯判定：一条会话里哪些消息命中 ---------------- */

  const KIND_LABEL = { q: '问', a: '答', think: '思考', tool: '工具' };
  const HITS_MAX = 200; // 列表封顶：条目再多也只列前 200 条（计数如实报全量），防一次塞几千行 DOM

  // 归一与侧栏同一份口径：trim + 小写；空查询 = 不过滤（目录全量，「空 = 全列」是调用方的语义）
  function normQuery(q) { return String(q == null ? '' : q).trim().toLowerCase(); }

  // 命中片段：以第一处命中为中心截一段（前后各留 ~24 字），换行压成空格。
  // 返回 {pre, hit, post} 三段而不是拼好的串 —— 渲染层各段 textContent，命中词不必过 innerHTML。
  function snippetOf(text, q, span) {
    const flat = String(text == null ? '' : text).replace(/\s+/g, ' ');
    const lower = flat.toLowerCase();
    const at = lower.indexOf(q);
    if (at < 0) return { pre: flat.slice(0, (span || 48) * 2), hit: '', post: '' };
    const radius = span || 24;
    const from = Math.max(0, at - radius);
    const to = Math.min(flat.length, at + q.length + radius);
    return {
      pre: (from > 0 ? '…' : '') + flat.slice(from, at),
      hit: flat.slice(at, at + q.length),
      post: flat.slice(at + q.length, to) + (to < flat.length ? '…' : ''),
    };
  }

  // 一条消息里按「问 / 答 / 思考 / 工具」四类取词并判命中。每类只记第一处（一条消息一行足够定位）；
  // 工具类把「工具名 + 参数 + 结果」拼一起搜 —— 用户记得的常是报错文本或文件名，不是调用结构。
  // 取词只认 text part（SessionSearch.textOf），不许 String 糊出 [object Object] 假命中。
  function hitsOfMessage(msg, q, SS) {
    const out = [];
    if (!msg || !q) return out;
    const textOf = SS && SS.textOf ? SS.textOf : () => '';
    const body = textOf(msg.content);
    if (body && body.toLowerCase().includes(q)) out.push({ kind: msg.role === 'user' ? 'q' : 'a', text: body });
    if (msg.role === 'assistant') {
      const think = typeof msg.reasoning === 'string' ? msg.reasoning : '';
      if (think && think.toLowerCase().includes(q)) out.push({ kind: 'think', text: think });
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      const results = Array.isArray(msg.tool_results) ? msg.tool_results : [];
      const parts = [];
      for (const tc of calls) {
        const f = tc && tc.function;
        if (f && f.name) parts.push(String(f.name));
        if (f && f.arguments != null) parts.push(String(f.arguments));
      }
      for (const tr of results) if (tr && typeof tr.content === 'string') parts.push(tr.content);
      const joined = parts.join('\n');
      if (joined && joined.toLowerCase().includes(q)) out.push({ kind: 'tool', text: joined });
    }
    return out;
  }

  // 整条会话 → 条目列表（消息原序 = 时间序）。两种形态：
  //   空查询 = 问题目录：每轮一条（问题预览 + 轮号），「忘了问过什么」时靠它认；
  //   有查询 = 过滤命中：问/答/思考/工具四类各记第一处（同第一版）。
  // 每项带 roundKey（该轮 user.id，供展开/跳转）与 mid（目标消息自己的 id，供 DOM 定位）。
  // 轮次结构与 renderMessages 的 groupRounds 同源。
  function findHits(sess, query, deps) {
    const q = normQuery(query);
    if (!sess || !Array.isArray(sess.messages)) return { q, hits: [], total: 0 };
    const SS = deps && deps.search;
    const rounds = (deps && deps.groupRounds ? deps.groupRounds : () => [])(sess.messages);
    const hits = [];
    let total = 0;
    if (!q) {
      // 目录：每轮一条，mid 指向问题本身（点它就落在你当时打字的那条上）
      rounds.forEach((r, idx) => {
        if (!r || !r.user) return;
        total++;
        if (hits.length < HITS_MAX) hits.push({ roundIdx: idx, roundKey: r.user.id, mid: r.user.id, kind: 'q', snip: null });
      });
      return { q, hits, total };
    }
    rounds.forEach((r, idx) => {
      for (const m of [r.user, r.ai]) {
        if (!m) continue;
        for (const h of hitsOfMessage(m, q, SS)) {
          total++;
          if (hits.length < HITS_MAX) hits.push({ roundIdx: idx, roundKey: r.user.id, mid: m.id, kind: h.kind, snip: snippetOf(h.text, q) });
        }
      }
    });
    return { q, hits, total };
  }

  /* ---------------- 视图态与 DOM ---------------- */

  let cur = { sid: null, q: '', hits: [], total: 0 }; // 当前列表（sid 对不上 = 换会话，作废）
  let activeIdx = -1;                                 // 键盘循环游标（Enter / Shift+Enter）
  let flashTimer = 0;
  let flashedNode = null;

  function els() {
    return { bar: $('#msg-search'), input: $('#msg-search-input'), panel: $('#msg-search-panel'), count: $('#msg-search-count'), list: $('#msg-search-list') };
  }

  function clearFlash() {
    if (flashTimer) { clearTimeoutFn(flashTimer); flashTimer = 0; }
    if (flashedNode) { flashedNode.classList.remove('msg-flash'); flashedNode = null; }
  }

  // 面板重画：计数 + 条目行。行内容全部 textContent（查询词与正文都不过 innerHTML）。
  // 目录行 = 轮号 + 问题预览 + 时间（认出来靠问题原文，不靠命中片段）；
  // 过滤行 = kind 标签 + 所属问题预览 + 时间 + 命中片段（第一版形状，未动）。
  function renderPanel() {
    const { panel, count, list } = els();
    if (!panel || !list) return;
    const sess = activeSession();
    if (!sess || sess.id !== cur.sid) { panel.hidden = true; list.innerHTML = ''; if (count) count.textContent = ''; return; }
    panel.hidden = false;
    if (count) {
      count.textContent = !cur.q
        ? (cur.total > cur.hits.length ? `前 ${cur.hits.length} / ${cur.total} 问` : `${cur.total} 问`)
        : cur.total
          ? (cur.total > cur.hits.length ? `前 ${cur.hits.length} / ${cur.total} 处` : `${cur.total} 处`)
          : '无命中';
    }
    list.innerHTML = '';
    const rounds = groupRounds(sess.messages);
    cur.hits.forEach((h, i) => {
      const r = rounds[h.roundIdx];
      const row = doc.createElement('button');
      row.type = 'button';
      row.className = 'ms-hit' + (cur.q ? ' ms-filtered' : '') + (i === activeIdx ? ' active' : '');
      const head = doc.createElement('span');
      head.className = 'ms-head';
      const badge = doc.createElement('span');
      if (!cur.q) {
        badge.className = 'ms-idx';
        badge.textContent = '#' + (h.roundIdx + 1);
      } else {
        badge.className = 'ms-kind ms-kind-' + h.kind;
        badge.textContent = KIND_LABEL[h.kind] || h.kind;
      }
      const rq = doc.createElement('span');
      rq.className = 'ms-q';
      rq.textContent = r ? roundPreview(r.user) : '';
      const tm = doc.createElement('span');
      tm.className = 'ms-time';
      tm.textContent = r ? timeLabel(r.user.createdAt || Date.now()) : '';
      head.appendChild(badge); head.appendChild(rq); head.appendChild(tm);
      row.appendChild(head);
      if (cur.q && h.snip) {
        const snip = doc.createElement('span');
        snip.className = 'ms-snip';
        snip.appendChild(doc.createTextNode(h.snip.pre));
        if (h.snip.hit) {
          const mark = doc.createElement('mark');
          mark.textContent = h.snip.hit;
          snip.appendChild(mark);
        }
        snip.appendChild(doc.createTextNode(h.snip.post));
        row.appendChild(snip);
      }
      row.addEventListener('click', () => jumpToHit(i));
      list.appendChild(row);
    });
    if (!cur.total) {
      const none = doc.createElement('div');
      none.className = 'ms-none';
      none.textContent = cur.q
        ? '这条会话里没有「' + cur.q + '」（问题 / 回答 / 思考 / 工具输出都找过了）'
        : '这条会话还没有问题 —— 问一句，这里就会列出来';
      list.appendChild(none);
    }
  }

  // 输入变化（或打开时）→ 重算 + 重画。换会话时旧结果作废（sid 判据），防「列表指着上一条会话的消息」。
  function runSearch() {
    const { input } = els();
    const sess = activeSession();
    const raw = input ? input.value : '';
    const res = findHits(sess, raw, { search: search(), groupRounds });
    cur = { sid: sess ? sess.id : null, q: res.q, hits: res.hits, total: res.total };
    activeIdx = -1;
    renderPanel();
  }

  // 跳到第 i 条：折叠态先临时展开那一轮（不写偏好集合，见头注释）→ 全量重渲染 →
  // 按 mid 找节点 → 平滑滚过去 + 高亮 1.6s。流式中的会话不拦（跟随权由 smoothScrollTo 的
  // 动画互斥管着，用户一滚轮就交还，同原小地图点击先例）。
  // 「该轮折没折」已不存在（2026-12 折叠功能退役）：所有轮恒展开，expandRoundForSearch 是 no-op 壳，
  // 接线保留只为模块侧形状不变。跳转直接重渲染 → 按 mid 找节点 → 滚过去 + 高亮。
  function jumpToHit(i) {
    const h = cur.hits[i];
    const sess = activeSession();
    if (!h || !sess || sess.id !== cur.sid) return;
    activeIdx = i;
    if (expandRoundForSearch) expandRoundForSearch(sess.id, h.roundKey);
    renderMessages(true);
    const box = $('#messages');
    const node = box ? box.querySelector(`.msg-wrap[data-mid="${h.mid}"]`) : null;
    clearFlash();
    if (node) {
      smoothScrollToNode(node);
      node.classList.add('msg-flash');
      flashedNode = node;
      flashTimer = setTimeoutFn(() => { flashTimer = 0; if (flashedNode) { flashedNode.classList.remove('msg-flash'); flashedNode = null; } }, 1600);
    }
    renderPanel(); // 只刷 active 行
  }
  // 临时展开的注入点（app.js 喂；不喂则折叠轮跳不过去 —— 宁可不动也不写用户偏好）
  let expandRoundForSearch = null; // app.js 喂：折叠退役后是 no-op 壳（恒展开），接线形状保留

  function stepHit(dir) {
    if (!cur.hits.length) return;
    const n = cur.hits.length;
    jumpToHit(activeIdx < 0 ? (dir > 0 ? 0 : n - 1) : (activeIdx + dir + n) % n);
  }

  // 打开 = 直接给目录（空查询也列全量问题），不是「先打字的对话框」。
  // 焦点仍进输入框：想起来某个词可以直接打；想不起来就 ↑↓/Enter 翻，或鼠标点。
  function openMsgSearch() {
    const bar = $('#msg-search');
    const { input } = els();
    if (!bar || !input) return;
    bar.hidden = false;
    runSearch(); // 每次打开都重算：会话可能已换/已长出新轮（带着上次的过滤词回来也成立）
    input.focus();
    input.select();
  }

  function closeMsgSearch() {
    const bar = $('#msg-search');
    const { panel } = els();
    if (bar) bar.hidden = true;
    if (panel) panel.hidden = true;
    clearFlash();
    activeIdx = -1;
  }

  function isOpen() { const bar = $('#msg-search'); return !!(bar && !bar.hidden); }

  // 「问过的」按钮 = 开关（用户原话「再点一下这个按钮不会把对话框回收回去」）：
  // 开着 → 收起；关着 → 打开。判定只此一份，app.js 按钮与单测都走它，不各抄一个 if。
  // Ctrl+F 仍走 openMsgSearch（开着时=重算+聚焦，不 toggle —— 快捷键语义是「找」不是「收」）。
  function toggleMsgSearch() {
    if (isOpen()) closeMsgSearch();
    else openMsgSearch();
  }

  // 会话切换 / 全量重渲染后的对账：列表还指着旧会话就清掉；高亮节点被换掉就摘引用。
  // 由 renderMessages 末尾调（经别名），代价 O(1)。
  // 目录开着时换会话：输入清空 + 就地重算新会话的目录（面板不收起 —— 用户正在翻，别抽走）。
  function syncMsgSearch() {
    const sess = activeSession();
    if (cur.q && (!sess || sess.id !== cur.sid)) {
      cur = { sid: null, q: '', hits: [], total: 0 };
      activeIdx = -1;
      const { input, panel, list, count } = els();
      if (input) input.value = '';
      if (panel) panel.hidden = true;
      if (list) list.innerHTML = '';
      if (count) count.textContent = '';
    } else if (!cur.q && isOpen() && sess && sess.id !== cur.sid) {
      const { input } = els();
      if (input) input.value = '';
      runSearch();
    }
    if (flashedNode && !flashedNode.isConnected) flashedNode = null;
  }

  // 键盘与输入绑定（bind() 调一次）。Ctrl+F 只在对话视图接管：学习视图 / 任何 <dialog>
  // 打开时让路（那两处有自己的滚动与焦点语义）；Esc 只在本面板开着时消费并 stopPropagation。
  // ↑↓ 在目录/过滤列表里移动并跳转（忘了词的时候，键盘也能翻）。
  function bindMsgSearch() {
    const { input, bar } = els();
    if (!input || !bar) return;
    input.addEventListener('input', runSearch);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (e.isComposing || e.keyCode === 229) return; // 输入法确认候选词不算「下一处」
        e.preventDefault();
        stepHit(e.shiftKey ? -1 : 1);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!cur.hits.length) return;
        e.preventDefault();
        stepHit(e.key === 'ArrowDown' ? 1 : -1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeMsgSearch();
      }
    });
    const closeBtn = $('#msg-search-close');
    if (closeBtn) closeBtn.addEventListener('click', closeMsgSearch);
    // 点面板外任意处收起（用户原话「不能空白处点击隐藏」）。三条边界：
    // · 用 mousedown 不用 click：跳转行在 click 里会 renderMessages(true) 全量重渲染，
    //   若事件起点节点被换掉，click 会改派到共同祖先（可能是 body）—— 按 click 的 target
    //   判「内外」会把面板内的一次跳转误判成点外面，刚跳过去就关。mousedown 时 DOM 还没动。
    // · target 已脱离文档（isConnected=false）不算外面：同上，重渲染摘掉的节点不该当「空白」。
    // · 点「问过的」按钮不算外面：否则 mousedown 先关、随后的 click 又 openMsgSearch，按钮永远关不上。
    doc.addEventListener('mousedown', (e) => {
      if (!isOpen()) return;
      const t = e.target;
      if (!t || t.isConnected === false) return;
      if (bar.contains(t)) return;
      const openBtn = $('#open-msg-search');
      if (openBtn && (openBtn === t || openBtn.contains(t))) return;
      closeMsgSearch();
    });
    doc.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.key !== 'f') return;
      const dlg = doc.querySelector('dialog[open]');
      if (dlg) return;
      e.preventDefault();
      openMsgSearch();
    });
  }

  return {
    configure,
    normQuery, snippetOf, hitsOfMessage, findHits,
    setExpandRound: (fn) => { expandRoundForSearch = fn; },
    openMsgSearch, closeMsgSearch, toggleMsgSearch, isOpen, runSearch, jumpToHit, stepHit, syncMsgSearch, bindMsgSearch,
    _state: () => ({ cur, activeIdx }), // 单测读态用（只读快照，别拿它改状态）
  };
});
