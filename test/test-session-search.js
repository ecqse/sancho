// test-session-search.js — 侧栏搜索下沉（SQLite 阶段 3 前置刀）：取词/判定单一真源 + 主进程通道 + 渲染层接线
//
// 为什么有这一族（此前搜索只有 test-ui-surfaces 组 1 的渲染层断言 + e2e 一条）：
//   下沉后「主进程搜」与「渲染层兜底搜」必须是同一份判定 —— 本文件把纯函数本体、
//   ipc 通道的行为（含失败要说话）、sidebar 的异步接线（乱序/失败回落/草稿本地）逐条钉住。
//   纪律照旧：断言读真函数的结果，不 mock 被测函数本身；正反两向都验。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const SS = require(path.join(root, 'src', 'shared', 'session-search.js'));
const Sidebar = require(path.join(root, 'src', 'renderer', 'sidebar.js'));

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail !== undefined ? '  → ' + JSON.stringify(detail) : '')); }
}

// node 24：顶层 await + require 会拒绝判定模块格式（ERR_AMBIGUOUS_MODULE_SYNTAX）——
// 全部断言收进 async main（同 test-ui-surfaces 先例）。
async function main() {

const sess = (id, title, msgs, extra) => Object.assign({ id, title, updatedAt: 1, messages: msgs }, extra || {});
const txt = (t) => ({ id: 'm' + Math.random().toString(36).slice(2, 8), role: 'user', content: t });
const multi = (t) => ({ id: 'mm', role: 'user', content: [{ type: 'text', text: t }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] });

/* ======================= [1] 纯函数本体：取词口径 ======================= */
console.log('\n[1] textOf / sessionText / matches / searchIds（单一真源，主进程与渲染层共用）');
{
  check('字符串原样', SS.textOf('你好') === '你好');
  check('part 数组只取 text（\\n 连接）', SS.textOf([{ type: 'text', text: 'a' }, { type: 'image_url' }, { type: 'text', text: 'b' }]) === 'a\nb');
  check('脏 part（null/无 text）不炸也不混入', SS.textOf([null, { type: 'text' }, { type: 'text', text: 'x' }]) === 'x');
  check('非字符串非数组 → 空串（不许 String 糊出 [object Object]）', SS.textOf({ a: 1 }) === '' && SS.textOf(null) === '' && SS.textOf(42) === '');
  check('sessionText：标题 + 全部消息，小写、消息间空格',
    SS.sessionText(sess('s', 'ABC', [txt('Def'), txt('GHI')])) === 'abc def ghi');
  check('sessionText：脏会话 → 空串不抛', SS.sessionText(null) === '' && SS.sessionText({}) === ' ');
  check('matches：标题命中', SS.matches(sess('s', '红烧肉', []), '红烧') === true);
  check('matches：正文命中（标题里没有）', SS.matches(sess('s', 'T', [txt('先把糖色炒出来')]), '糖色') === true);
  check('matches：大小写不管 + 查询 trim', SS.matches(sess('s', 'T', [txt('router 测试')]), '  ROUTER ') === true);
  check('matches：多模态消息里的文字也命中', SS.matches(sess('s', 'T', [multi('多模态正文')]), '多模态') === true);
  check('matches：搜 object 不命中多模态会话（假命中比搜不到更坏）', SS.matches(sess('s', 'T', [multi('x')]), 'object') === false);
  check('matches：空查询 → false（空=全列是调用方的事）', SS.matches(sess('s', 'T', [txt('x')]), '') === false && SS.matches(sess('s', 'T', [txt('x')]), '   ') === false);
  check('matches：查不到 → false', SS.matches(sess('s', 'T', [txt('x')]), '不存在') === false);
  const list = [sess('a', '红烧肉', [txt('糖色')]), sess('b', '重构', [txt('router')]), sess('c', '旅行', [multi('多模态')])];
  check('searchIds：命中按传入顺序回 id', JSON.stringify(SS.searchIds(list, '糖色')) === '["a"]');
  check('searchIds：多词各自命中', JSON.stringify(SS.searchIds(list, 'router')) === '["b"]');
  check('searchIds：空查询 → []（不是「全部 id」—— 那会让调用方把空查询误当过滤）', SS.searchIds(list, '').length === 0);
  check('searchIds：脏数组/null 不抛', SS.searchIds(null, 'x').length === 0 && SS.searchIds([null, {}, { id: 'z', title: 'x' }], 'x').join() === 'z');
}

/* ======================= [2] 主进程通道：ipc.js 的 handler 行为 ======================= */
// ipc.js 顶层 require electron，纯 node 里用 vm + 桩把它装起来，只取注册到的 handler 来调。
console.log('\n[2] app:session-search 通道：真 handler（store 桩喂数据），失败要说话、绝不静默空列表');
{
  const handlers = new Map();
  const ipcMainStub = { handle: (ch, fn) => handlers.set(ch, fn) };
  const electronStub = {
    ipcMain: ipcMainStub,
    dialog: {}, app: { getPath: () => '', getVersion: () => '0' },
    shell: {}, clipboard: {}, nativeTheme: {},
  };
  let storeData = { sessions: [], settings: {} };
  const storeStub = {
    get: () => storeData,
    /* 阶段④：搜索是全正文消费方，经 sessionsFull 取（占位行先读回，绝不拿占位 [] 搜）。
       桩照实模拟：正常回真源数组；store.get 被换成抛错的桩时它也抛（失败要说话那条断言）。 */
    sessionsFull: () => ({ ok: true, sessions: storeStub.get().sessions || [] }),
    isSecure: () => true, isSessionsLocked: () => false, lockedReason: () => '',
    lastSaveError: () => '', getMigrationStatus: () => null,
  };
  const req = (p) => {
    if (p === 'electron') return electronStub;
    if (p === './store') return storeStub;
    if (p === './session-search' || p === '../shared/session-search') return SS;
    // 其余模块（balance/fresh/localdata/…）：给个不炸的空壳 —— 本组只调搜索 handler
    return new Proxy(function () {}, { get: () => () => ({}), apply: () => ({}) });
  };
  const sandbox = { require: req, module: { exports: {} }, exports: {}, console, process, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, __dirname: path.join(root, 'src', 'main'), __filename: path.join(root, 'src', 'main', 'ipc.js') };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  let loadOk = true, loadErr = '';
  try {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', 'main', 'ipc.js'), 'utf8'), ctx, { filename: 'ipc.js' });
    // register 在 module.exports 上（ipc.js 末尾 module.exports = { register }）——
    // 沙箱里 module 是我们喂的对象，直接从它上面取，别猜全局名字。
    const reg = sandbox.module.exports && sandbox.module.exports.register;
    if (typeof reg !== 'function') throw new Error('register 未导出：' + Object.keys(sandbox.module.exports || {}));
    reg(() => null);
  } catch (e) { loadOk = false; loadErr = String((e && e.stack) || e); }
  check('ipc.js 在桩下装载并 register 成功（搜索 handler 真的注册了）', loadOk && handlers.has('app:session-search'), loadErr);
  const h = handlers.get('app:session-search');
  if (h) {
    storeData = { sessions: [sess('a', '红烧肉', [txt('糖色')]), sess('b', '重构', [txt('router')])], settings: {} };
    const r1 = h(null, { query: '糖色' });
    check('命中回 {ok:true, ids:[…]}', r1 && r1.ok === true && JSON.stringify(r1.ids) === '["a"]', r1);
    const r2 = h(null, { query: '  ROUTER ' });
    check('查询 trim + 大小写不管（与渲染层同一份判定）', r2.ok === true && JSON.stringify(r2.ids) === '["b"]', r2);
    const r3 = h(null, { query: '' });
    check('空查询回 ok:true + 空 ids（调用方据此走全列，不是错误）', r3.ok === true && Array.isArray(r3.ids) && r3.ids.length === 0, r3);
    const r4 = h(null, { query: '不存在' });
    check('查不到回 ok:true + 空 ids（与「出错」必须可区分）', r4.ok === true && r4.ids.length === 0, r4);
    const r5 = h(null, null);
    check('payload 缺失不抛（回空查询语义）', r5 && r5.ok === true, r5);
    // 失败要说话：store.get 抛错时回 {ok:false,error}，绝不回 ok:true+空列表（那等于「搜不到」的假象）
    const boom = { get: () => { throw new Error('盘坏了'); } };
    const origGet = storeStub.get;
    storeStub.get = boom.get;
    const r6 = h(null, { query: 'x' });
    storeStub.get = origGet;
    check('store 抛错 → {ok:false, error}（静默空列表 = 搜索在骗人）', r6 && r6.ok === false && /盘坏了/.test(String(r6.error)), r6);
  }
}

/* ======================= [3] 渲染层接线：sidebar 的异步搜索 ======================= */
console.log('\n[3] sidebar 搜索接线：草稿本地判、乱序丢弃、失败回落本地、空查询全列');
{
  // 最小 DOM 桩：只够 renderSidebar 用（#session-search / #session-list / createElement）
  function miniDom() {
    const byId = new Map();
    const mk = (tag) => {
      const n = {
        tagName: String(tag).toUpperCase(), children: [], parentNode: null, dataset: {}, attrs: {},
        style: {}, hidden: false, _text: '', _value: '', _classes: new Set(), listeners: {},
        appendChild(c) { c.parentNode = n; n.children.push(c); return c; },
        append(...ns) { ns.forEach((x) => n.appendChild(x)); },
        addEventListener(t, f) { (n.listeners[t] = n.listeners[t] || []).push(f); },
        setAttribute(k, v) { n.attrs[k] = String(v); },
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 20 }),
        querySelector: () => null, querySelectorAll: () => [],
        classList: null,
      };
      Object.defineProperties(n, {
        className: { get: () => [...n._classes].join(' '), set: (v) => { n._classes = new Set(String(v).split(/\s+/).filter(Boolean)); } },
        classList: { get: () => ({ add: (...c) => c.forEach((x) => n._classes.add(x)), remove: (...c) => c.forEach((x) => n._classes.delete(x)), contains: (c) => n._classes.has(c), toggle: (c, f) => { const on = f === undefined ? !n._classes.has(c) : !!f; if (on) n._classes.add(c); else n._classes.delete(c); return on; } }) },
        textContent: { get: () => n._text + n.children.map((c) => c.textContent).join(''), set: (v) => { n._text = String(v); n.children.length = 0; } },
        value: { get: () => n._value, set: (v) => { n._value = String(v); } },
        innerHTML: { get: () => n._text, set: (v) => { n._text = String(v); n.children.length = 0; } },
        id: { get: () => n.attrs.id || '', set: (v) => { n.attrs.id = String(v); } },
      });
      return n;
    };
    const nodeById = (id) => { if (!byId.has(id)) { const n = mk('div'); n.id = id; byId.set(id, n); } return byId.get(id); };
    const body = mk('body');
    return {
      mk, nodeById, body,
      document: { createElement: mk, querySelector: (s) => (String(s).startsWith('#') ? nodeById(String(s).slice(1)) : null), querySelectorAll: () => [], body, addEventListener() {} },
    };
  }

  const sessions = [
    sess('s1', '红烧肉做法', [txt('先把糖色炒出来')], { updatedAt: 300 }),
    sess('s2', '重构计划', [txt('看看 router 的测试')], { updatedAt: 200 }),
  ];
  const draft = sess('d1', '新对话', [], { updatedAt: 999 });

  function setup(searchImpl, debounceMs) {
    const dom = miniDom();
    Sidebar.configure({
      document: dom.document,
      $: (s) => dom.document.querySelector(s),
      sessions: () => sessions,
      draftGet: () => draft,
      activeIdGet: () => 's2',
      streamsGet: () => new Map(),
      textOfContent: (c) => SS.textOf(c),
      sessionSearch: searchImpl,
      // 防抖喂 0 = 不合并但保持「晚一拍」时序（与本文件既有微任务假设一致）；
      // 真界面默认 150ms，防抖行为单独在 3g 组用小值验，别跟真 150ms 赌机器忙不忙。
      searchDebounceMs: debounceMs == null ? 0 : debounceMs,
    });
    return dom;
  }
  const shown = (dom) => dom.nodeById('session-list').children.map((c) => c.dataset.sid);
  const setQ = (dom, q) => { dom.nodeById('session-search').value = q; };
  // 等一拍：防抖上线后请求走 setTimeout —— flush 必须也用 setTimeout(0)（定时器按调度顺序触发，
  // 保证排在防抖定时器之后）。别用 setImmediate：200 个连续 immediate 可能全在几毫秒内跑完，
  // 跑不赢 5ms 的防抖定时器（2026-12-01 真踩过：gates 攒不够、失败留痕断言抢跑）。
  // 微任务（sessionSearch 调用在 Promise.resolve().then 里）总在下个定时器前跑空，不用另等。
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const waitGates = async (gates, n) => { for (let i = 0; i < 200 && gates.length < n; i++) await flush(); };

  // 3a. 空查询：全列（草稿最前），零 IPC
  {
    let calls = 0;
    const dom = setup(async () => { calls++; return { ok: true, ids: [] }; });
    setQ(dom, '');
    Sidebar.renderSidebar();
    check('空查询 → 草稿+全部，且不走 IPC', shown(dom).join(',') === 'd1,s1,s2' && calls === 0, shown(dom));
  }

  // 3b. 有查询：先画本地结果（不等 IPC），IPC 回来后按主进程 ids 重画
  {
    let resolveIt;
    const gate = new Promise((r) => { resolveIt = r; });
    let gotQuery = '';
    const dom = setup(async (q) => { gotQuery = q; await gate; return { ok: true, ids: ['s2'] }; });
    setQ(dom, '糖色');
    Sidebar.renderSidebar();
    check('IPC 未回时先画本地判定（糖色 → s1），界面不空等', shown(dom).join(',') === 's1', shown(dom));
    resolveIt();
    await flush(); await flush();
    check('IPC 回来后按主进程结果重画（s2）', shown(dom).join(',') === 's2', shown(dom));
    check('递给主进程的是 trim 后的查询', gotQuery === '糖色', gotQuery);
  }

  // 3c. 乱序：旧查询的迟到结果不许盖掉新查询。
  // ⚠ 防抖上线后「同一 tick 连发两键」会被合并成一发（那是 3g 验的事）——
  // 真正的乱序场景是**第一发已在飞**、第二键才进来，这里照那个形状搭。
  {
    const gates = [];
    const dom = setup((q) => new Promise((r) => gates.push({ q, r })));
    setQ(dom, '糖色'); Sidebar.renderSidebar();       // 请求 1
    await waitGates(gates, 1);                        // 等它真的在飞
    setQ(dom, 'router'); Sidebar.renderSidebar();     // 请求 2
    await waitGates(gates, 2);
    check('两次查询各发了一次请求（乱序测试的前提）', gates.length === 2, gates.map((g) => g.q));
    gates[1].r({ ok: true, ids: ['s2'] });            // 请求 2 先回
    await flush(); await flush();
    check('新查询的结果先画出来', shown(dom).join(',') === 's2', shown(dom));
    gates[0].r({ ok: true, ids: ['s1'] });            // 请求 1 迟到
    await flush(); await flush();
    check('旧查询迟到 → 丢弃，不许把列表改回去', shown(dom).join(',') === 's2', shown(dom));
  }

  // 3d. 失败回落：IPC 拒绝/抛错 → 用本地判定，且留痕（不静默）
  {
    const notes = [];
    const dom = setup(async () => ({ ok: false, error: '盘坏了' }));
    Sidebar.configure({ note: (ev, d) => notes.push(ev + ':' + d) });
    setQ(dom, '糖色'); Sidebar.renderSidebar();
    await flush(); await flush();
    check('IPC 失败 → 回落本地判定（糖色 → s1），不是空列表', shown(dom).join(',') === 's1', shown(dom));
    check('失败留痕（SEARCH_FALLBACK），不静默', notes.some((n) => n.startsWith('SEARCH_FALLBACK')), notes);
  }
  {
    const dom = setup(async () => { throw new Error('通道炸了'); });
    setQ(dom, '重构'); Sidebar.renderSidebar();
    await flush(); await flush();
    check('IPC 抛错同样回落本地（重构 → s2）', shown(dom).join(',') === 's2', shown(dom));
  }

  // 3e. 草稿永远本地判（它还没落盘，主进程不认识它）
  {
    const dom = setup(async () => ({ ok: true, ids: [] })); // 主进程说「一条都没有」
    setQ(dom, '新对话'); Sidebar.renderSidebar();
    await flush(); await flush();
    check('草稿命中本地判定 → 仍在列表里（主进程 ids 不含它也不许丢）', shown(dom).join(',') === 'd1', shown(dom));
  }

  // 3g. 防抖（2026-12-01）：连打合并成最后一发；本地首帧不等防抖；清空撤单；在飞旧请求作废
  {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const sent = [];
    const dom = setup(async (q) => { sent.push(q); return { ok: true, ids: q === 'router' ? ['s2'] : ['s1'] }; }, 25);
    setQ(dom, '糖'); Sidebar.renderSidebar();
    setQ(dom, '糖色'); Sidebar.renderSidebar();
    setQ(dom, 'router'); Sidebar.renderSidebar();
    check('防抖期间本地首帧照旧即时画（router → s2，不等 IPC）', shown(dom).join(',') === 's2', shown(dom));
    check('防抖期间一发都没出去（连打三键只该发最后一次）', sent.length === 0, sent);
    await sleep(60); await flush(); await flush();
    check('静默期过后只发最后一发（router）', sent.join(',') === 'router', sent);
    check('最后一发的结果照常重画', shown(dom).join(',') === 's2', shown(dom));
    // 清空撤单：防抖窗口内把查询清空 → 那发未发的请求不许再出去
    sent.length = 0;
    setQ(dom, '糖色'); Sidebar.renderSidebar();
    setQ(dom, ''); Sidebar.renderSidebar();
    await sleep(60); await flush();
    check('防抖窗口内清空 → 撤单，零 IPC，列表回全列', sent.length === 0 && shown(dom).join(',') === 'd1,s1,s2', { sent, shown: shown(dom) });
    // 在飞作废：第一发已出去还没回，第二键进来 → 第一发迟到结果不许盖新列表
    const gates = [];
    const dom2 = setup((q) => new Promise((r) => gates.push({ q, r })), 5);
    setQ(dom2, '糖色'); Sidebar.renderSidebar();
    await waitGates(gates, 1);
    setQ(dom2, 'router'); Sidebar.renderSidebar();   // seq 递增：第一发立刻作废
    await waitGates(gates, 2);
    gates[0].r({ ok: true, ids: ['s1'] });           // 旧查询迟到
    await flush(); await flush();
    check('防抖下在飞旧请求的结果同样被丢弃（先回也不许画）', shown(dom2).join(',') === 's2', shown(dom2));
    gates[1].r({ ok: true, ids: ['s2'] });
    await flush(); await flush();
    check('新查询结果照常画', shown(dom2).join(',') === 's2', shown(dom2));
    // 非法防抖值拒收（configure 只认有限非负数字）：喂 -1 / NaN 后行为不变（仍是上一合法值）
    Sidebar.configure({ searchDebounceMs: -1 });
    Sidebar.configure({ searchDebounceMs: NaN });
    const sent2 = [];
    const dom3 = setup(async (q) => { sent2.push(q); return { ok: true, ids: [] }; }, 10);
    setQ(dom3, '糖色'); Sidebar.renderSidebar();
    await sleep(40); await flush();
    check('非法防抖值不炸也不生效（合法 10ms 照常发）', sent2.join(',') === '糖色', sent2);
  }

  // 3f. 未接线（sessionSearch 没喂）：行为与旧版完全一致（本地判，零 IPC）。
  // 注意 configure 的语义是「null 不覆盖」（deps[k] != null 才收）—— 想表达「未接线」
  // 得用 undefined 之外的办法：这里直接不喂 sessionSearch（新 configure 只喂别的键），
  // 但模块是单例、前面喂过 —— 所以显式喂一个「永远拒绝的通道」不对，正确做法是
  // 重新 require 一份干净模块（node require 缓存里删掉再拿），模拟「app.js 没接这条线」的旧世界。
  {
    const sbPath = path.join(root, 'src', 'renderer', 'sidebar.js');
    delete require.cache[require.resolve(sbPath)];
    const FreshSidebar = require(sbPath);
    const dom = miniDom();
    FreshSidebar.configure({
      document: dom.document, $: (s) => dom.document.querySelector(s),
      sessions: () => sessions, draftGet: () => draft, activeIdGet: () => 's2',
      streamsGet: () => new Map(), textOfContent: (c) => SS.textOf(c),
    });
    setQ(dom, '糖色'); FreshSidebar.renderSidebar();
    await flush();
    check('未接线 → 纯本地判定（旧行为兜底）', shown(dom).join(',') === 's1', shown(dom));
    // 后续组不受影响：把缓存里那份换回接线版（本文件后面不再用 Sidebar，但保险起见）
    delete require.cache[require.resolve(sbPath)];
    require(sbPath);
  }
}

/* ======================= [4] 接线静态护栏：名字对得上 ======================= */
console.log('\n[4] 静态护栏：preload / ipc / sidebar / app.js / index.html 的接线名字');
{
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const pre = read('src/preload/preload.js');
  const ipc = read('src/main/ipc.js');
  const app = read('src/renderer/app.js');
  const sb = read('src/renderer/sidebar.js');
  const html = read('src/renderer/index.html');
  check('preload 暴露 sessionSearch → app:session-search', /sessionSearch:\s*\(query\)\s*=>\s*ipcRenderer\.invoke\('app:session-search'/.test(pre));
  check('ipc 注册 app:session-search 且 require 共享真源', /ipcMain\.handle\('app:session-search'/.test(ipc) && /require\('\.\.\/shared\/session-search'\)/.test(ipc));
  check('ipc 的 handler 用 searchIds（不另写判定）', /sessionSearch\.searchIds\(/.test(ipc));
  check('sidebar 经 configure 收 sessionSearch（不直接碰 window.api）', /sessionSearch:\s*\(v\)\s*=>\s*\(sessionSearch\s*=\s*v\)/.test(sb));
  check('app.js 把 window.api.sessionSearch 喂给 Sidebar', /sessionSearch:\s*\(q\)\s*=>\s*window\.api\.sessionSearch\(q\)/.test(app));
  check('index.html 在 app.js 之前加载 shared/session-search.js', /<script src="\.\.\/shared\/session-search\.js"><\/script>[\s\S]*?<script src="app\.js">/.test(html));
  check('sidebar 本地兜底走共享真源（不抄第二份取词）', /SessionSearch/.test(sb) || /sessionSearchLocal/.test(sb));
}

console.log('\n' + (fail ? 'FAIL' : 'PASS') + '  ' + pass + '/' + (pass + fail));
process.exit(fail ? 1 : 0);
}
main();
