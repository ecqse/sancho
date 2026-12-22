/* sidebar.js — 侧栏与会话菜单（2026-11-21 拆 app.js 第八刀整体搬入）
 *
 * 本模块 = 侧栏那一列的「画」与「点」：排序/徽标两个纯判定 + renderSidebar +
 * ⋯ 会话菜单（showSessionMenu / closeSessionMenu / openMenu）+ 置顶 + 行内重命名。
 * 论证随实现搬入（原注释一字未删）：
 * · isSessionPinned **不能叫 isPinned** —— 滚动那处已有同名无参函数，顶层声明会静默互相覆盖
 *   （CHANGELOG 批次 30 真踩过；搬进模块后两边不同作用域，这条坑在模块内仍照写，防再犯）；
 * · sidebarOrder 是侧栏顺序的**唯一一处**判定 —— softDelete 挑「接着显示哪条」也走它
 *   （经 configure 别名层，不造第二把尺）；
 * · sessionBadges 是徽标的**唯一判定**：徽标只许照实说（陷阱 42 ①）。
 *   「学习」徽标已随学习功能 2026-12 整体退役 —— 老库 mode:'study' 由 store.migrateStudyMode
 *   摘标降级，那段规矩保留为普通自定义提示词，侧栏照实挂「提示词」；
 * · renderSidebar 搜索取词走 textOfContent（part 数组归一，别抄第三种写法）；
 *   2026-11-30 搜索下沉：有查询时先画本地判定（shared/session-search 同一份真源），
 *   再经 configure 喂的 sessionSearch 问主进程，回来按 ids 重画 —— 乱序丢弃（只认最新查询）、
 *   失败回落本地并留痕（SEARCH_FALLBACK，不静默）、草稿永远本地判（它还没落盘）；
 *   未接线 sessionSearch 时行为与旧版逐字一致（纯本地，零 IPC）；
 *   并行指示的「待你点确认」判据走 stillUndecided（undefined 也算未决，陷阱 54）；
 * · togglePin 不设数量上限、**只改顺序不改过滤**；
 * · startRename 手动重命名 = titleAuto=false（该会话永久关闭自动总结）。
 *
 * 接缝（陷阱 93/94/95 三件套）：
 * · app.js 侧 Object.assign(globalThis, …) 挂 7 个函数别名（test-ui-surfaces 的
 *   ctx.sessionBadges / ctx.renderSidebar / ctx.showSessionMenu 全走 ctx.x）；
 * · openMenu 是**跨文件共享的可变状态**（app.js 的「点空白收面板」handler 要读它）——
 *   收编进模块后经 openMenu() getter 暴露，app.js 那处改走 getter，不造第二份状态；
 * · 碰 app.js 真源的一律经 configure 走箭头别名层：$ / sessions（活引用）/ draftGet /
 *   activeIdGet / streamsGet（Map，读 .get）/ switchSession / softDelete / openPromptDialog /
 *   exportSession / revokeEditTrust / updateNavTitle / scheduleSave / saveNow /
 *   textOfContent / stillUndecided /
 *   summarizeTitle（包 window.api，模块不直接碰 window.api，保持可测，同 DeleteUndo.chatStop 先例）；
 * · document 经 configure 喂引用 + typeof 守卫（陷阱 95）：renderSidebar / showSessionMenu /
 *   startRename 都 createElement，模块体裸写 document 在 vm 测试里会 ReferenceError。
 * 加载：index.html 里 <script src="sidebar.js"> 在 app.js **之前**（同 DeleteUndo 先例）；
 * node 侧 require 得到同一个 factory 产物。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Sidebar = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  let doc = typeof document !== 'undefined' ? document : null;
  let $ = (sel) => (doc ? doc.querySelector(sel) : null);
  let sessions = () => [];
  let draftGet = () => null;
  let activeIdGet = () => null;
  let streamsGet = () => new Map();
  let switchSession = () => {};
  let softDelete = () => {};
  let openPromptDialog = () => {};
  let exportSession = () => {};
  let revokeEditTrust = () => {};
  let revokeScriptMemory = () => {};
  let updateNavTitle = () => {};
  let scheduleSave = () => {};
  let saveNow = () => {};
  let textOfContent = (c) => (typeof c === 'string' ? c : '');
  // 搜索下沉（2026-11-30）：主进程搜索通道（app.js 包 window.api.sessionSearch 喂进来，
  // 模块不直接碰 window.api，保持可测，同 summarizeTitle 先例）。null = 未接线 → 纯本地旧行为。
  let sessionSearch = null;
  let note = () => {}; // 失败留痕（app.js 包 window.api.note）；未接线时静默是桩的产物，真界面必须接
  // 本地判定真源：shared/session-search（主进程通道用的同一份，谁也不许抄第二份）。
  // 浏览器里 index.html 先加载它（SessionSearch 全局）；node 侧 require 本模块时走下面这条。
  // vm 沙箱里两条都没有 → 经 configure 喂（app.js 与 11 个 vm 测试都喂同一份文件）。
  // 取不到就**抛在明处**（localMatches 里 null.matches 会 TypeError）——静默回落另一套判定
  // 才是真危险：两把尺会让主进程与渲染层对同一条消息给出两种答案。
  let localSearch = (typeof SessionSearch !== 'undefined' && SessionSearch)
    || (typeof require === 'function' ? require('../shared/session-search') : null);
  let searchSeq = 0; // 乱序丢弃：只认最新一次查询的结果（旧查询迟到不许盖掉新列表）
  // 防抖（2026-12-01，搜索下沉的毛边）：本地首帧照旧即时画（手感零变化），只把 **IPC 那条腿**
  // 延后 150ms —— 连续敲字时中间那些查询白跑进程间往返，合并成最后一次。
  // 为什么经 configure 可喂：测试要确定性（喂 0 = 旧行为逐字一致；喂小值验合并），
  // 别跟真 150ms 赌机器忙不忙。configure 的收值规则只认函数/document，这个键是唯一的数字例外。
  let searchDebounceMs = 150;
  let searchTimer = null;
  let stillUndecided = (tc) => tc && tc.decision == null;
  let summarizeTitle = () => {};
  /* 会话级接口绑定（2026-12 A 方案）：菜单只负责「摆出来 + 报回选择」，改 state 与落盘在 app.js
     （bindSessionProvider）。同 summarizeTitle 先例：模块不直接碰 state.settings，保持可测。 */
  let providersGet = () => [];
  let activeProviderIdGet = () => '';
  let onBindProvider = () => {};
  function configure(deps) {
    if (!deps) return;
    const setters = {
      document: (v) => (doc = v), $: (v) => ($ = v), sessions: (v) => (sessions = v),
      draftGet: (v) => (draftGet = v), activeIdGet: (v) => (activeIdGet = v),
      streamsGet: (v) => (streamsGet = v), switchSession: (v) => (switchSession = v),
      softDelete: (v) => (softDelete = v), openPromptDialog: (v) => (openPromptDialog = v),
      exportSession: (v) => (exportSession = v), revokeEditTrust: (v) => (revokeEditTrust = v),
    revokeScriptMemory: (v) => (revokeScriptMemory = v),
      updateNavTitle: (v) => (updateNavTitle = v), scheduleSave: (v) => (scheduleSave = v),
      saveNow: (v) => (saveNow = v), textOfContent: (v) => (textOfContent = v),
      sessionSearch: (v) => (sessionSearch = v), note: (v) => (note = v),
      localSearch: (v) => (localSearch = v),
      searchDebounceMs: (v) => { if (typeof v === 'number' && v >= 0 && isFinite(v)) searchDebounceMs = v; },
      stillUndecided: (v) => (stillUndecided = v),
      summarizeTitle: (v) => (summarizeTitle = v),
      providersGet: (v) => (providersGet = v),
      activeProviderIdGet: (v) => (activeProviderIdGet = v),
      onBindProvider: (v) => (onBindProvider = v),
    };
    // searchDebounceMs 是唯一的非函数依赖（数字）：非法值在 setter 里拒收，这里放行让它进 setter 判。
    for (const k of Object.keys(setters)) if (deps[k] != null && (k === 'document' || k === 'searchDebounceMs' || typeof deps[k] === 'function')) setters[k](deps[k]);
  }

  // 会话置顶（批次 30）：`pinned` 只是会话对象上的布尔标记 —— 落盘、导出/导入、整树克隆都自动带走，
  // 不另开存储通道（与 `ephemeral`、`titleAuto` 同一类字段）。
  // ⚠ 名字**不能**叫 isPinned：滚动那一处已经有个无参的 isPinned（判断「要不要露出回底按钮」）——
  // 同名顶层函数声明会**静默互相覆盖**（后写的那份赢），症状会出现在八竿子打不着的地方（回底按钮再也不消失）。
  // 本批真踩过：先写成 isPinned，靠「顶层函数重名」这条自查才发现（CHANGELOG 批次 30 记着）。
  function isSessionPinned(s) { return !!(s && s.pinned === true); }

  // 侧栏顺序 = **唯一一处**判定：置顶的整批在前（各自内部仍按 updatedAt），其余按 updatedAt。
  // 为什么抽成函数：删掉当前会话后要挑「接着显示哪条」（softDelete），那里若自己写一遍
  // 「按 updatedAt 取第一条」，删完跳到的会话与侧栏最上面那条就**不是同一条**了。
  function sidebarOrder(list) {
    return [...(list || [])].sort((a, b) => (isSessionPinned(b) - isSessionPinned(a)) || (b.updatedAt - a.updatedAt));
  }

  // 侧栏那一列小徽标的**唯一判定**（临时 / 置顶 / 提示词）：返回数组，渲染层照抄。
  // 为什么抽成纯函数：这一层的错法是**静默**的（少挂一个徽标，界面上看不出是 bug），
  // 而直接验 DOM 得搬一整套记录式桩；抽出来就能在 node 里逐条钉。
  // 「学习」徽标已随学习功能 2026-12 退役：老库 mode:'study' 由 store.migrateStudyMode
  // 启动时摘标（规矩逐字保留为自定义提示词）→ 这里只看 systemPrompt，照实挂「提示词」。
  function sessionBadges(s) {
    const out = [];
    if (!s) return out;
    if (s.ephemeral) {
      out.push({ cls: 'eph-badge', text: '临时', label: '临时会话：不写入磁盘，退出即弃', title: '临时会话：不写入磁盘，退出即弃' });
    }
    if (isSessionPinned(s)) {
      out.push({ cls: 'pin-badge', text: '置顶', label: '已置顶：排在列表最上面', title: '已置顶：排在列表最上面' });
    }
    // 徽标只许照实说（陷阱 42 ①）：空提示词不挂空名头。
    if (s.systemPrompt) {
      out.push({ cls: 'prompt-badge', text: '提示词', label: '这个会话有自定义系统提示词', title: '这个会话有自定义系统提示词（在 ⋯ 菜单里改）' });
    }
    return out;
  }

  // 本地判定（兜底 + 首帧）：真源只有一份 —— shared/session-search（主进程通道用的同一份）。
  // 浏览器里 index.html 先加载它（SessionSearch 全局）；node 直 require 本模块时经下面的
  // require 拿同一份文件。**不许**在这里用 textOfContent 另拼一套判定：那就是第二把尺
  // （主进程说命中、渲染层说不命中 = 搜索在骗人）。textOfContent 仍经 configure 喂，
  // 供 localMatches 之外的老调用点用，但搜索判定一律走 localSearch。
  function localMatches(s, q) {
    return localSearch.matches(s, q);
  }

  function renderSidebar() {
    const list = $('#session-list');
    list.innerHTML = '';
    const all = sidebarOrder(sessions());
    const draft = draftGet();
    if (draft) all.unshift(draft);

    // 搜索过滤
    const query = ($('#session-search').value || '').trim().toLowerCase();
    // 取词必须按 part 归一：content 可能是字符串，也可能是 part 数组（**带过图的用户消息**都长这样，
    // 见 userParts）。旧写法 `typeof m.content === 'string' ? m.content : ''` 让数组整条等于空串 ——
    // 用户搜自己带图那条里写过的字，一条都搜不出来，界面还不给任何提示（2026-09-22 修；
    // 断言在 test/test-ui-surfaces.js 组 1）。也别用 String(content) 糊：那会拼出
    // 「[object Object],[object Object]」，搜「object」命中一片 = 搜索在骗人。
    // 归一只有一个出口：textOfContent（同族先例：roundPreview 走 userParts，别再抄第三种写法）。
    // 2026-11-30 下沉：有查询时**先画本地判定**（界面不空等 IPC），再问主进程按 ids 重画。
    // 草稿永远本地判 —— 它还没落盘，主进程不认识它；主进程 ids 不含它也不许把它滤掉。
    const filtered = query ? all.filter((s) => localMatches(s, query)) : all;
    paintSessionList(list, filtered, draft);
    // 防抖：每次重画先撤掉上一发未发的 IPC（查询清空时也走这里 —— 空查询不该再发请求）。
    // 注意撤的是**定时器**；已经在飞的请求靠 searchSeq 丢弃，两层各管各的。
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    if (query && typeof sessionSearch === 'function') {
      const seq = ++searchSeq; // 调度时就递增：上一发在飞的立刻作废，不必等新的真发出去
      const draftId = draft ? draft.id : null;
      const fire = () => {
        searchTimer = null;
        Promise.resolve()
          .then(() => sessionSearch(query))
          .then((r) => {
            if (seq !== searchSeq) return; // 乱序丢弃：用户已经改了查询，旧结果不许盖新列表
            // 查询在 IPC 期间被清空/改走：同样丢弃（重画交给那次 renderSidebar）
            const nowQ = ($('#session-search').value || '').trim().toLowerCase();
            if (nowQ !== query) return;
            if (!r || r.ok !== true || !Array.isArray(r.ids)) {
              // 失败要说话：回落本地判定（首帧已经画了），留痕不静默 —— 空列表装「搜不到」是骗人
              try { note('SEARCH_FALLBACK', '主进程搜索失败，已用本地判定：' + String((r && r.error) || '无结果')); } catch {}
              return;
            }
            const ids = new Set(r.ids);
            const again = all.filter((s) => (s.id === draftId && localMatches(s, query)) || ids.has(s.id));
            const listNow = $('#session-list');
            listNow.innerHTML = '';
            paintSessionList(listNow, again, draftGet());
          })
          .catch((e) => {
            if (seq !== searchSeq) return;
            try { note('SEARCH_FALLBACK', '主进程搜索抛错，已用本地判定：' + String((e && e.message) || e)); } catch {}
          });
      };
      // 0ms = 不防抖（测试喂的确定性值 / 未来想关掉的退路），仍走 setTimeout(0) 保持
      // 「调用晚一拍」的时序与旧版一致 —— 直接同步调会让 test-session-search 的微任务假设变掉。
      searchTimer = setTimeout(fire, searchDebounceMs);
    }
  }

  // 画列表（从 renderSidebar 抽出：首帧与 IPC 回来后的重画共用同一份画法，不许各写一遍）
  function paintSessionList(list, filtered, draft) {
    for (const s of filtered) {
      const item = doc.createElement('div');
      item.className = 'session-item' + (s.id === (draft ? draft.id : activeIdGet()) ? ' active' : '')
        + (isSessionPinned(s) ? ' pinned' : '');
      item.dataset.sid = s.id;
      item.textContent = s.title || '新对话';
      // 截断的标题悬浮看全（用户原话「部分文字被隐藏了看不见」）：原生 title 足够，不另造浮层
      item.title = s.title || '新对话';
      // 徽标（临时 / 置顶 / 学习 或 提示词）走 sessionBadges 这一个出口 —— 见该函数注释。
      for (const b of sessionBadges(s)) {
        const badge = doc.createElement('span');
        badge.className = b.cls;
        badge.textContent = b.text;
        badge.setAttribute('aria-label', b.label);
        badge.title = b.title;
        item.appendChild(badge);
      }
      // 并行指示：待你点确认 > 正在跑。收起面板只留 rail 时靠这个知道哪个会话在动。
      // 判据走 stillUndecided：后台到达的那次确认 decision 停在 undefined，只认 null 会漏（见该函数注释）
      const run = streamsGet().get(s.id);
      if (run) {
        const waiting = (run.toolCalls || []).some(stillUndecided);
        const dot = doc.createElement('span');
        dot.className = waiting ? 'run-dot wait' : 'run-dot';
        dot.setAttribute('aria-label', waiting ? '等待你确认工具调用' : '正在生成');
        item.appendChild(dot);
        if (waiting) item.classList.add('needs-you');
      }
      item.addEventListener('click', () => {
        switchSession(s.id);
        doc.body.classList.add('rail-only'); // 选中会话后收起面板，回到沉浸内容
      });

      const menuBtn = doc.createElement('button');
      menuBtn.className = 'menu-btn';
      menuBtn.textContent = '⋯';
      menuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        showSessionMenu(menuBtn, s);
      });
      item.appendChild(menuBtn);
      list.appendChild(item);
    }
  }

  let openMenu = null;
  function closeSessionMenu() {
    if (!openMenu) return;
    const m = openMenu;
    openMenu = null;
    m.classList.add('closing'); // 退出动画 120ms 后移除节点
    setTimeout(() => m.remove(), 120);
  }

  function showSessionMenu(anchor, sess) {
    closeSessionMenu();
    const menu = doc.createElement('div');
    menu.className = 'session-menu';
    const r = anchor.getBoundingClientRect();
    menu.style.left = r.right - 90 + 'px';
    menu.style.top = r.bottom + 4 + 'px';

    const rename = doc.createElement('button');
    rename.textContent = '重命名';
    rename.addEventListener('click', () => {
      closeSessionMenu();
      startRename(sess);
    });
    // 手动总结标题：旧会话/被永久关闭自动总结的会话也能随时补一次
    const sumBtn = doc.createElement('button');
    sumBtn.textContent = '总结标题';
    sumBtn.addEventListener('click', () => {
      closeSessionMenu();
      summarizeTitle(sess.id);
    });
    const pinBtn = doc.createElement('button');
    pinBtn.textContent = isSessionPinned(sess) ? '取消置顶' : '置顶';
    pinBtn.addEventListener('click', () => {
      closeSessionMenu();
      togglePin(sess);
    });
    // 每会话系统提示词（批次 30）：设置页那格是全局的角色设定，这一格是「本任务的要求」；
    // 发送时**全局在前、本会话在后**（空行分隔），判定只有 effectiveSystemPrompt 一处。
    const promptBtn = doc.createElement('button');
    promptBtn.textContent = '系统提示词…';
    promptBtn.addEventListener('click', () => {
      closeSessionMenu();
      openPromptDialog(sess);
    });
    const exportBtn = doc.createElement('button');
    exportBtn.textContent = '导出';
    exportBtn.addEventListener('click', () => {
      closeSessionMenu();
      exportSession(sess);
    });
    const del = doc.createElement('button');
    del.className = 'danger';
    del.textContent = '删除';
    del.addEventListener('click', () => {
      closeSessionMenu();
      softDelete(sess);
    });
    // 撤销写类工具信任：那颗「本会话已信任」徽标只在混批的确认条上露面（纯信任批次压根不入 DOM），
    // 拿它当唯一入口等于没有入口 —— 收回这种一次性宽免必须是稳定可达的
    const extraBtns = [];
    if (sess.trustEdits) {
      const untrustBtn = doc.createElement('button');
      untrustBtn.textContent = '撤销写类工具信任';
      untrustBtn.addEventListener('click', () => {
        closeSessionMenu();
        revokeEditTrust(sess);
      });
      extraBtns.push(untrustBtn);
    }
    // 撤销脚本批准记忆（批③）：同款稳定可达入口 —— 徽标只在混批确认条上露面，
    // 纯记忆批次（全已决直接提交）压根不入 DOM，会话菜单才是收得回的地方。
    if (Array.isArray(sess.trustedScripts) && sess.trustedScripts.length) {
      const unscriptBtn = doc.createElement('button');
      unscriptBtn.textContent = '撤销脚本批准记忆';
      unscriptBtn.addEventListener('click', () => {
        closeSessionMenu();
        revokeScriptMemory(sess);
      });
      extraBtns.push(unscriptBtn);
    }
    /* 会话级接口绑定（2026-12 A 方案）：只有一个接口时不摆这一组 —— 没得选的东西不该占一行。
       当前生效的那家打勾；「跟随全局」那项后面写着它此刻落到谁头上（全局会变，勾不能骗人）。
       指向已删除接口的绑定照「跟随全局」显示：它确实就是回落全局，勾要照实说。 */
    const provs = providersGet() || [];
    const bindBtns = [];
    if (provs.length > 1) {
      const bound = provs.some((p) => p.id === sess.providerId) ? String(sess.providerId) : '';
      const activeId = String(activeProviderIdGet() || '');
      const activeName = ((provs.find((p) => p.id === activeId) || {}).name) || '';
      const label = doc.createElement('div');
      label.className = 'menu-label';
      label.textContent = '接口';
      bindBtns.push(label);
      const mkBind = (text, pid) => {
        const b = doc.createElement('button');
        const on = (pid === '') ? !bound : bound === pid;
        b.textContent = (on ? '✓ ' : '') + text;
        if (on) b.classList.add('on');
        b.addEventListener('click', () => {
          closeSessionMenu();
          onBindProvider(sess, pid);
        });
        return b;
      };
      bindBtns.push(mkBind('跟随全局' + (activeName ? '（' + activeName + '）' : ''), ''));
      provs.forEach((p) => bindBtns.push(mkBind(p.name || p.id, String(p.id))));
    }
    menu.append(rename, pinBtn, promptBtn, ...bindBtns, sumBtn, ...extraBtns, exportBtn, del);
    doc.body.appendChild(menu);
    openMenu = menu;
  }

  // 置顶 / 取消置顶（批次 30）：不设数量上限（这是用户自己的列表，替他定一个「最多钉 3 个」既没依据也烦人）；
  // 置顶**只改顺序、不改过滤** —— 搜索时该出现的都出现，只是置顶的仍排前面。
  function togglePin(sess) {
    if (!sess) return;
    sess.pinned = !sess.pinned;
    scheduleSave(sess); // 只动这一条会话的 pinned：save-one，不整库（2026-12-01）
    renderSidebar();
  }

  function startRename(sess) {
    const items = doc.querySelectorAll('.session-item');
    for (const item of items) {
      if (item.dataset.sid !== sess.id) continue;
      const input = doc.createElement('input');
      input.value = sess.title;
      input.style.cssText = 'width:100%;background:var(--card);color:var(--ink);border:1px solid var(--dim);border-radius:6px;padding:2px 6px;font:inherit';
      item.textContent = '';
      item.appendChild(input);
      input.focus();
      input.select();
      const commit = () => {
        const t = input.value.trim();
        if (t && t !== sess.title) {
          sess.title = t;
          sess.titleAuto = false; // 手动重命名：该会话永久关闭自动总结
        }
        renderSidebar();
        updateNavTitle();
        saveNow(sess); // 只动这一条会话的 title/titleAuto：save-one，不整库（2026-12-01）
      };
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') commit();
        if (e.key === 'Escape') renderSidebar();
      });
      input.addEventListener('blur', commit);
      break;
    }
  }

  return {
    configure, isSessionPinned, sidebarOrder, sessionBadges, renderSidebar,
    closeSessionMenu, showSessionMenu, togglePin, startRename,
    openMenu: () => openMenu, // app.js「点空白收面板」handler 经它读（唯一一份状态）
  };
});
