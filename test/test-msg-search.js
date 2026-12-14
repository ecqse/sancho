// test-msg-search.js — 问题目录（2026-12）的单测（纯 node：node test/test-msg-search.js）
//
// 需求两轮：①「单个对话很长，不好检索里面的相关问题」→ 关键词检索；
// ②「我不要对话框，很多时候我自己都忘记当时问的是什么了」→ 默认形态改成问题目录：
// 点开即列每轮问题（空查询 = 全量目录），过滤框可留空。
//
// 测的是**模块本体**（require 直调，不经 app.js），同 test-scroll-map 先例。钉的语义：
//   · 取词/归一与 shared/session-search 同一份口径（只认 text part，不许 String 糊假命中）；
//   · 过滤范围比侧栏宽一档是有意的：reasoning / tool_results 也搜，且各带 kind 标签；
//   · 命中片段以第一处命中为中心、三段返回（渲染层 textContent，不过 innerHTML）；
//   · 列表封顶 200 但计数如实报全量；空查询 = 每轮一条目录（不是「无命中」）；
//   · 跳转：临时展开经 setExpandRound 注入（不写偏好）、高亮只挂 wrap 的 class 且定时摘、
//     换会话列表作废/目录就地重算（syncMsgSearch）、Enter/Shift+Enter 与 ↑↓ 循环、Esc 关闭、
//     Ctrl+F 在学习视图 / dialog 打开时让路。
const path = require('path');
const MS = require(path.join(__dirname, '..', 'src', 'renderer', 'msg-search.js'));
const SS = require(path.join(__dirname, '..', 'src', 'shared', 'session-search.js'));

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

/* ---------------- 可控 DOM 桩（同 test-scroll-map 的教训：innerHTML='' 真清空 children） ---------------- */
function el(tag) {
  const node = {
    tagName: tag, children: [], parentNode: null, hidden: false, textContent: '',
    className: '', dataset: {}, style: {}, _attrs: {}, _handlers: {}, _html: '',
    value: '', isConnected: true,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c, force) { const w = force === undefined ? !this._set.has(c) : force; w ? this._set.add(c) : this._set.delete(c); },
    },
    setAttribute(k, v) { this._attrs[k] = v; if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v; },
    getAttribute(k) { return this._attrs[k]; },
    get firstChild() { return node.children[0] || null; },
    appendChild(ch) { ch.parentNode = node; node.children.push(ch); return ch; },
    contains(n) { for (let p = n; p; p = p.parentNode) if (p === node) return true; return false; },
    remove() { if (node.parentNode) { const i = node.parentNode.children.indexOf(node); if (i >= 0) node.parentNode.children.splice(i, 1); node.parentNode = null; } },
    addEventListener(type, fn) { (node._handlers[type] = node._handlers[type] || []).push(fn); },
    fire(type, ev) { (node._handlers[type] || []).forEach((fn) => fn.call(node, ev || {})); },
    focus() { node._focused = true; },
    select() { node._selected = true; },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => { for (const c of n.children) { if (match(c, sel)) out.push(c); walk(c); } };
      walk(node);
      return out;
    },
    set innerHTML(v) { node._html = v; node.children.length = 0; },
    get innerHTML() { return node._html; },
    set className(v) { node._class = v; node.classList._set = new Set(String(v).split(/\s+/).filter(Boolean)); },
    get className() { return node._class || ''; },
  };
  return node;
}
function match(n, sel) {
  // 支持 .cls / #id / .msg-wrap[data-mid="x"] / dialog[open] 四种够用的形状
  const m = /^\.([\w-]+)\[data-mid="([^"]+)"\]$/.exec(sel);
  if (m) return n.className.split(/\s+/).includes(m[1]) && n.dataset.mid === m[2];
  if (sel === 'dialog[open]') return n.tagName === 'dialog' && n._attrs.open !== undefined;
  if (sel.startsWith('.')) return n.className.split(/\s+/).includes(sel.slice(1)) || n.classList.contains(sel.slice(1));
  if (sel.startsWith('#')) return n._attrs.id === sel.slice(1);
  return n.tagName === sel;
}
function makeDom() {
  const byId = {};
  const mk = (tag, id) => { const n = el(tag); n.setAttribute('id', id); byId[id] = n; return n; };
  const bar = mk('div', 'msg-search'); bar.hidden = true;
  const input = mk('input', 'msg-search-input');
  const count = mk('span', 'msg-search-count');
  const closeBtn = mk('button', 'msg-search-close');
  const panel = mk('div', 'msg-search-panel'); panel.hidden = true;
  const list = mk('div', 'msg-search-list');
  const messages = mk('div', 'messages');
  const openBtn = mk('button', 'open-msg-search');
  const body = el('body');
  // 挂树：contains() 沿 parentNode 走，点外收起的判定靠它（同真 DOM 结构）
  body.appendChild(openBtn); body.appendChild(bar); body.appendChild(messages);
  bar.appendChild(input); bar.appendChild(count); bar.appendChild(closeBtn);
  bar.appendChild(panel); panel.appendChild(list);
  const doc = {
    body,
    createElement: (t) => el(t),
    createTextNode: (t) => { const n = el('#text'); n.textContent = t; return n; },
    _handlers: {},
    addEventListener(type, fn) { (doc._handlers[type] = doc._handlers[type] || []).push(fn); },
    fire(type, ev) { (doc._handlers[type] || []).forEach((fn) => fn(ev || {})); },
    querySelector(sel) {
      if (sel.startsWith('#')) return byId[sel.slice(1)] || null;
      return body.querySelectorAll(sel)[0] || null;
    },
  };
  return { doc, byId, bar, input, count, closeBtn, panel, list, messages, openBtn, body };
}
// 可控定时器：排队不自动跑
function makeTimers() {
  const q = new Map();
  let id = 0;
  return {
    setTimeout: (fn) => { q.set(++id, fn); return id; },
    clearTimeout: (i) => q.delete(i),
    flush() { const batch = [...q.values()]; q.clear(); batch.forEach((fn) => fn()); },
    pending: () => q.size,
  };
}

/* ---------------- 夹具会话 ---------------- */
function msg(id, role, content, extra) { return Object.assign({ id, role, content, createdAt: 1700000000000 }, extra || {}); }
function makeSess() {
  return {
    id: 's1', title: '测试会话',
    messages: [
      msg('u1', 'user', '帮我看看 SQLite 迁移的对账逻辑'),
      msg('a1', 'assistant', '对账按原样字节比较，不解析再 stringify。', { reasoning: '先想想要不要读 readRowRaw', tool_calls: [{ id: 't1', function: { name: 'read_file', arguments: '{"path":"src/main/store-db.js"}' } }], tool_results: [{ tool_call_id: 't1', content: 'readRowRaw 的实现原文……' }] }),
      msg('u2', 'user', [{ type: 'text', text: '那掩码呢？' }, { type: 'image_url', image_url: { url: 'x' } }]),
      msg('a2', 'assistant', '掩码只替换字符串内容，占位符幂等。'),
      msg('u3', 'user', 'sqlite 切真源之后呢'),
      msg('a3', 'assistant', '单行写只动那一行。'),
    ],
  };
}
function groupRounds(messages) {
  const rounds = [];
  for (const m of messages) {
    if (m.role === 'user') rounds.push({ user: m, ai: null });
    else if (rounds.length) rounds[rounds.length - 1].ai = m;
  }
  return rounds;
}

/* ================= [1] 纯判定 ================= */
console.log('[1] 纯判定：归一 / 片段 / 命中');
check('normQuery trim+小写', MS.normQuery('  SQLite ') === 'sqlite');
check('normQuery null 安全', MS.normQuery(null) === '' && MS.normQuery(undefined) === '');
{
  const s = MS.snippetOf('前面一段话 SQLite 对账按原样字节比较 后面一段话', 'sqlite');
  check('片段三段且命中词原样大小写', s.hit === 'SQLite' && s.pre.includes('前面') && s.post.includes('对账'));
  const none = MS.snippetOf('完全不相干', 'sqlite');
  check('无命中片段 hit 为空', none.hit === '');
  const long = MS.snippetOf('x'.repeat(500) + 'NEEDLE' + 'y'.repeat(500), 'needle');
  check('长文片段带前后省略号', long.pre.startsWith('…') && long.post.endsWith('…') && long.hit === 'NEEDLE');
  const flat = MS.snippetOf('a\n\nb\tNEEDLE c', 'needle');
  check('换行压成空格', !flat.pre.includes('\n') && !flat.post.includes('\t'));
}
{
  const sess = makeSess();
  const r = MS.findHits(sess, 'sqlite', { search: SS, groupRounds });
  check('sqlite 命中 2 处（u1 + u3，大小写不敏感）', r.total === 2, r);
  check('命中带 roundKey/mid/kind', r.hits[0].roundKey === 'u1' && r.hits[0].mid === 'u1' && r.hits[0].kind === 'q');
  // 「的实现原文」只在 tool_results 里（侧栏的 sessionText 不含它 —— 那正是要补的那档）
  const r2 = MS.findHits(sess, '的实现原文', { search: SS, groupRounds });
  check('工具输出可搜（侧栏搜不到的那档）', r2.total === 1 && r2.hits[0].kind === 'tool' && r2.hits[0].mid === 'a1');
  check('同一词侧栏真搜不到（口径差是有意的那一档）', !SS.matches(sess, '的实现原文'));
  const r3 = MS.findHits(sess, '要不要读', { search: SS, groupRounds });
  check('思考可搜且 kind=think', r3.total === 1 && r3.hits[0].kind === 'think');
  const r4 = MS.findHits(sess, '掩码', { search: SS, groupRounds });
  check('数组 content 只认 text part', r4.total === 2 && r4.hits[0].mid === 'u2' && r4.hits[1].kind === 'a');
  check('空查询 = 问题目录：每轮一条（3 问），不是无命中', (() => { const r = MS.findHits(sess, '   ', { search: SS, groupRounds }); return r.total === 3 && r.hits.length === 3 && r.hits.every((h) => h.kind === 'q' && h.snip === null); })());
  check('目录条目 mid 指向问题本身、roundKey 同源', (() => { const r = MS.findHits(sess, '', { search: SS, groupRounds }); return r.hits[1].mid === 'u2' && r.hits[1].roundKey === 'u2' && r.hits[2].roundIdx === 2; })());
  check('脏会话不炸', MS.findHits(null, 'x', { search: SS, groupRounds }).total === 0 && MS.findHits({ messages: null }, 'x', { search: SS, groupRounds }).total === 0);
  check('脏会话空查询也不炸', MS.findHits(null, '', { search: SS, groupRounds }).total === 0);
  // 假命中防线：content 是 part 数组时不许 String 糊出 [object Object]
  const objSess = { id: 's2', messages: [msg('u9', 'user', [{ type: 'image_url', image_url: { url: 'x' } }])] };
  check('object 不假命中', MS.findHits(objSess, 'object', { search: SS, groupRounds }).total === 0);
  // 封顶：250 条命中消息 → 列表 200、计数 250
  const many = { id: 's3', messages: [] };
  for (let i = 0; i < 250; i++) many.messages.push(msg('m' + i, 'user', 'needle ' + i));
  const rm = MS.findHits(many, 'needle', { search: SS, groupRounds });
  check('列表封顶 200 计数如实 250', rm.hits.length === 200 && rm.total === 250);
  const rd = MS.findHits(many, '', { search: SS, groupRounds });
  check('目录也封顶 200 计数如实 250', rd.hits.length === 200 && rd.total === 250);
}

/* ================= [2] 视图接线 ================= */
console.log('[2] 视图：开合 / 输入 / 跳转 / 循环 / 对账');
{
  const dom = makeDom();
  const timers = makeTimers();
  const sess = makeSess();
  let expandCalls = [];
  let renderCalls = 0;
  let scrolledTo = null;
  // 消息节点桩：jumpToHit 按 .msg-wrap[data-mid] 找
  const wrapByMid = {};
  for (const m of sess.messages) {
    const w = el('div'); w.className = 'msg-wrap'; w.dataset.mid = m.id;
    wrapByMid[m.id] = w; dom.messages.appendChild(w);
  }
  MS.configure({
    document: dom.doc,
    setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
    $: (sel) => dom.doc.querySelector(sel),
    activeSession: () => sess,
    search: () => SS,
    groupRounds,
    roundPreview: (m) => (typeof m.content === 'string' ? m.content : '(图片)'),
    timeLabel: () => '12:00',
    smoothScrollToNode: (n) => { scrolledTo = n; },
    renderMessages: () => { renderCalls++; },
  });
  MS.setExpandRound((sid, key) => expandCalls.push([sid, key]));
  MS.bindMsgSearch();

  MS.openMsgSearch();
  check('打开：bar 可见 + 输入框聚焦', !dom.bar.hidden && dom.input._focused);
  // 目录是默认形态：没打一个字，面板就列出全部问题（用户「忘了问过什么」时靠它认）
  check('打开即目录：面板可见 + 计数 3 问', !dom.panel.hidden && dom.count.textContent === '3 问');
  check('目录行 3 条，轮号 #1/#2/#3', dom.list.children.length === 3 && dom.list.children[0].querySelectorAll('.ms-idx')[0].textContent === '#1' && dom.list.children[2].querySelectorAll('.ms-idx')[0].textContent === '#3');
  check('目录行无过滤标记（.ms-filtered 只在有词时挂）', dom.list.children.every((r) => !r.className.split(/\s+/).includes('ms-filtered')));
  check('目录行不带命中片段（认出来靠问题预览）', dom.list.children[0].querySelectorAll('.ms-snip').length === 0);
  // 目录行点击：跳到问题本身（mid = user.id）
  dom.list.children[1].fire('click');
  check('目录行点击：展开该轮 + 滚到问题节点', expandCalls.length === 1 && expandCalls[0][1] === 'u2' && scrolledTo === wrapByMid.u2 && renderCalls === 1);
  timers.flush();
  expandCalls = []; renderCalls = 0;

  dom.input.value = 'sqlite';
  dom.input.fire('input');
  check('输入即过滤：面板可见 + 计数 2 处', !dom.panel.hidden && dom.count.textContent === '2 处');
  check('命中行 2 条', dom.list.children.length === 2);
  const row0 = dom.list.children[0];
  check('过滤行挂 .ms-filtered + kind 标签', row0.className.split(/\s+/).includes('ms-filtered') && row0.querySelectorAll('.ms-kind-q').length === 1);
  check('行内容 textContent（无 innerHTML 注入面）', row0.querySelectorAll('mark').length === 1 && row0.querySelectorAll('mark')[0].textContent === 'SQLite');

  row0.fire('click');
  check('点击跳转：临时展开被调 + 重渲染 + 滚到该节点', expandCalls.length === 1 && expandCalls[0][1] === 'u1' && renderCalls === 1 && scrolledTo === wrapByMid.u1);
  check('高亮挂 wrap 的 class', wrapByMid.u1.classList.contains('msg-flash'));
  check('高亮定时摘（1.6s）', timers.pending() === 1);
  timers.flush();
  check('定时到点摘高亮', !wrapByMid.u1.classList.contains('msg-flash'));

  // ↑↓ 翻目录（忘了词的时候键盘也能翻）：先清空过滤回到目录
  dom.input.value = '';
  dom.input.fire('input');
  check('清空过滤回到目录（3 问）', dom.count.textContent === '3 问' && dom.list.children.length === 3);
  dom.input.fire('keydown', { key: 'ArrowDown', preventDefault() {} });
  check('ArrowDown 跳第一问', MS._state().activeIdx === 0 && scrolledTo === wrapByMid.u1);
  dom.input.fire('keydown', { key: 'ArrowDown', preventDefault() {} });
  dom.input.fire('keydown', { key: 'ArrowUp', preventDefault() {} });
  check('ArrowDown/ArrowUp 移动游标', MS._state().activeIdx === 0);
  timers.flush();

  // Enter 循环：先回到过滤态（2 处），activeIdx 从 0 → 1 → 0；Shift+Enter 反向
  dom.input.value = 'sqlite';
  dom.input.fire('input');
  MS.jumpToHit(0); // 先把游标钉在 0（目录段翻过 ↑↓，游标可能不在 -1）
  dom.input.fire('keydown', { key: 'Enter', preventDefault() {}, shiftKey: false });
  check('Enter 下一处', MS._state().activeIdx === 1 && scrolledTo === wrapByMid.u3);
  dom.input.fire('keydown', { key: 'Enter', preventDefault() {}, shiftKey: false });
  check('Enter 循环回头', MS._state().activeIdx === 0);
  dom.input.fire('keydown', { key: 'Enter', preventDefault() {}, shiftKey: true });
  check('Shift+Enter 上一处', MS._state().activeIdx === 1);
  // 输入法回车不算
  const before = MS._state().activeIdx;
  dom.input.fire('keydown', { key: 'Enter', isComposing: true, preventDefault() {} });
  check('输入法确认候选词不跳', MS._state().activeIdx === before);

  // Esc 关闭 + 清高亮
  wrapByMid.u3.classList.add('msg-flash'); // 模拟当前高亮
  MS.jumpToHit(1);
  dom.input.fire('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  check('Esc 关闭面板', dom.bar.hidden && dom.panel.hidden);
  check('Esc 清高亮与定时器', !wrapByMid.u3.classList.contains('msg-flash') && timers.pending() === 0);

  // 无命中文案
  MS.openMsgSearch();
  dom.input.value = '不存在的词';
  dom.input.fire('input');
  check('无命中：计数 + 说明行', dom.count.textContent === '无命中' && dom.list.querySelectorAll('.ms-none').length === 1);

  // 换会话对账：过滤态列表作废、输入清空
  dom.input.value = 'sqlite';
  dom.input.fire('input');
  const other = { id: 's2', title: '别的', messages: [] };
  MS.configure({ activeSession: () => other });
  MS.syncMsgSearch();
  check('换会话：列表作废 + 输入清空 + 面板收起', dom.input.value === '' && dom.panel.hidden && MS._state().cur.q === '');
  MS.configure({ activeSession: () => sess });

  // 目录开着时换会话：就地重算新会话的目录（面板不收起 —— 用户正在翻，别抽走）
  MS.openMsgSearch(); // 空输入 → 目录（sess 3 问）
  check('重开回到目录', dom.count.textContent === '3 问');
  const other2 = { id: 's3', title: '另一条', messages: [msg('v1', 'user', '新问题'), msg('b1', 'assistant', '新回答')] };
  MS.configure({ activeSession: () => other2 });
  MS.syncMsgSearch();
  check('目录态换会话：就地重算（1 问）+ 面板仍开', dom.count.textContent === '1 问' && !dom.panel.hidden && MS._state().cur.sid === 's3');
  MS.configure({ activeSession: () => sess });
  MS.syncMsgSearch();
  check('切回原会话：目录重算回 3 问', dom.count.textContent === '3 问');

  // Ctrl+F：对话视图接管；dialog 打开让路（学习视图已退役）
  MS.closeMsgSearch();
  let prevented = 0;
  dom.doc.fire('keydown', { key: 'f', ctrlKey: true, preventDefault() { prevented++; } });
  check('Ctrl+F 打开检索', !dom.bar.hidden && prevented === 1);
  MS.closeMsgSearch();

  dom.body.classList.remove('in-study');
  const dlg = el('dialog'); dlg.setAttribute('open', ''); dom.body.appendChild(dlg);
  dom.doc.fire('keydown', { key: 'f', ctrlKey: true, preventDefault() { prevented++; } });
  check('dialog 打开 Ctrl+F 让路', dom.bar.hidden && prevented === 1);
  dlg.remove();

  // 关闭按钮
  MS.openMsgSearch();
  dom.closeBtn.fire('click');
  check('✕ 关闭', dom.bar.hidden);

  // 「问过的」按钮 = 开关（用户原话「再点一下这个按钮不会把对话框回收回去」）：
  // 真事件序 mousedown→click 走一遍 —— mousedown 那条「点按钮不算外面」的豁免仍在，
  // 收起只发生在 click 的 toggle 里（豁免与 toggle 各管一段，谁也不许抢对方的活）。
  MS.openMsgSearch();
  dom.doc.fire('mousedown', { target: dom.openBtn });
  check('按钮 mousedown 不抢先收起（豁免仍在）', !dom.bar.hidden);
  MS.toggleMsgSearch(); // = app.js 按钮 click 接线的那一下
  check('开着再点按钮 → 收起（面板/高亮一并清）', dom.bar.hidden && dom.panel.hidden);
  MS.toggleMsgSearch();
  check('关着点按钮 → 打开（目录重算）', !dom.bar.hidden && dom.count.textContent === '3 问');
  MS.closeMsgSearch();

  // 点空白处收起（用户原话「不能空白处点击隐藏」）：mousedown 判据，三条边界见模块注释
  MS.openMsgSearch();
  dom.doc.fire('mousedown', { target: dom.messages });
  check('点面板外空白收起', dom.bar.hidden);
  MS.openMsgSearch();
  dom.doc.fire('mousedown', { target: dom.input });
  check('点输入框（面板内）不收起', !dom.bar.hidden);
  dom.doc.fire('mousedown', { target: dom.list });
  check('点目录列表（面板内）不收起', !dom.bar.hidden);
  const detached = el('div'); detached.isConnected = false; // 重渲染摘掉的起点节点不算「外面」
  dom.doc.fire('mousedown', { target: detached });
  check('脱离文档的 target 不算点外', !dom.bar.hidden);
  dom.doc.fire('mousedown', { target: dom.openBtn });
  check('点「问过的」按钮不算点外（否则按钮永远关不上）', !dom.bar.hidden);
  MS.closeMsgSearch();
  dom.doc.fire('mousedown', { target: dom.messages });
  check('关着时点空白 no-op', dom.bar.hidden);
}

/* ================= [3] 静态接线护栏 ================= */
console.log('[3] 接线：html / app.js / 加载顺序');
{
  const fs = require('fs');
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
  check('index.html 有目录五件套', ['msg-search', 'msg-search-input', 'msg-search-count', 'msg-search-panel', 'msg-search-list'].every((id) => html.includes('id="' + id + '"')));
  // 2026-12：可见文字标签删掉（用户原话「问过的这几个字太丑陋了」）——入口仍在（图标钮），
  // 语义靠 aria-label/title 保住（读屏与悬停都还能知道它是干什么的），这里钉这两件。
  check('index.html 有 nav 入口（图标钮 + title/aria 语义）', html.includes('id="open-msg-search"') && /id="open-msg-search"[^>]*title="问过的/.test(html) && /id="open-msg-search"[^>]*aria-label="问题目录/.test(html));
  check('可见文字标签已删（不再是图标+文字并排）', !/<span>问过的<\/span>/.test(html));
  check('msg-search.js 在 app.js 之前、session-search 之后加载', html.indexOf('src="msg-search.js"') > html.indexOf('session-search.js') && html.indexOf('src="msg-search.js"') < html.indexOf('src="app.js"'));
  check('app.js 接线：configure + setExpandRound + bindMsgSearch', app.includes('MsgSearch.configure(') && app.includes('MsgSearch.setExpandRound(') && app.includes('bindMsgSearch();'));
  check('nav 按钮接的是 toggle（再点收起），不是只开不关的 open', app.includes("$('#open-msg-search').addEventListener('click', () => MsgSearch.toggleMsgSearch())"));
  check('renderMessages 两条路径都对账（空态早退 + 正常收尾）', (app.match(/syncMsgSearch\(\);/g) || []).length >= 2);
  check('展开链已随折叠功能退役（恒展开，不再有 allCollapsed 档）', !app.includes('sess.allCollapsed') && !app.includes('round-line'));
}

console.log(`\nmsg-search: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
