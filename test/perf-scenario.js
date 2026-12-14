// perf-scenario.js — 一次性**只读性能探针**（清单第 18 条「很多地方反应迟钝」的量具）
//
// 由 main.js 在 MINICHAT_E2E=<本文件> 时注入渲染层执行（与 test/probe-scenario.js 同一套路），
// 结果被打成 E2E-REPORT 一行 JSON。跑法见 tools/perf-probe.js 的头部注释（那个是跑它的壳）。
//
// 它回答一个问题：**卡在哪儿**。做法是把「消息条数」当自变量，分别量四条路径的墙钟耗时：
//   ① renderMessages() 全量重画      —— 离散动作（回答收尾 / 切会话 / 折叠轮次 / 改设置）都走它，14 个调用点
//   ② marked.parse + DOMPurify 单算  —— ① 的**理论下界**：① 减 ② = 建 DOM + hljs 高亮 + refineMarkdown + 布局
//   ③ renderSidebar()                —— 侧栏条数增长后的每次重画
//   ④ switchSession()                —— 用户真正按的那一下（= ③ + ① + 补绘）
// 外加 ⑤ 滚动：连续派发 scroll 事件，量小地图/回底按钮那些 scroll 监听的总耗时。
//
// 三条纪律（都是这个仓已经写死过的）：
//   · **只读**：不碰真实 store.json、不改任何文件；造出来的会话只活在**内存**的 state.sessions 里，
//     跑完原样还回去。e2e profile 本身就是一次性的，但这条纪律不靠它兜底。
//   · **强制布局**：同步计时默认不含 style/layout（浏览器等真需要时才做），而用户感知的「卡」恰恰含这一下
//     —— 每个计时块结尾读一次 document.body.offsetHeight 把它逼出来。不读，数字会好看到骗人。
//   · **多次取最小**：GC/调度抖动只会把数字**推大**，最小值最接近「这条路径本身的成本」。
(async () => {
  const R = { ok: true, device: {}, curves: [], parse: {}, sidebar: {}, sidebarOnly: {}, switchMs: null, scroll: {}, notes: [] };
  const nowMs = () => performance.now();
  const r1 = (x) => Math.round(x * 10) / 10;
  const flush = () => { void document.body.offsetHeight; };   // 见上：把 style/layout 逼进计时区间
  function timeIt(fn) { const t0 = nowMs(); fn(); flush(); return nowMs() - t0; }
  function best(fn, reps) { let m = Infinity; for (let i = 0; i < reps; i++) m = Math.min(m, timeIt(fn)); return m; }

  R.device = {
    dpr: window.devicePixelRatio, w: window.innerWidth, h: window.innerHeight,
    cores: navigator.hardwareConcurrency || 0, mem: navigator.deviceMemory || 0,
  };

  const box = document.querySelector('#messages');
  if (!box) return { ok: false, error: 'no #messages（本探针必须在渲染层的应用页里跑）' };

  /* ---------- 造语料：形状照着这个仓自己的回答来（长文 + 表 + 代码块 + 列表），否则量出来的不是真实负载 ---------- */
  let seed = 20260919;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const WORDS = ['渲染', '重画', '会话', '工具', '确认条', '节拍', '增量', '锚点', '闸门', '断言', '气泡', '折叠',
    '小地图', '隐私', '权限', '模型', '路由', '预算', '快照', '旁路', '快照', '滚动', '光标', '帧循环'];
  const word = () => WORDS[Math.floor(rnd() * WORDS.length)];
  function sentence(n) { const a = []; for (let i = 0; i < n; i++) a.push(word()); return a.join('') + '。'; }
  function para(n) { const a = []; for (let i = 0; i < 3; i++) a.push(sentence(n)); return a.join(''); }

  function aiText(i) {
    return [
      '## 第 ' + i + ' 轮的结论',
      para(18),
      para(16),
      '- 第一条：' + sentence(10),
      '- 第二条：**' + sentence(8) + '** —— 加粗通胀治理只留每段首个。',
      '| 项 | 值 | 说明 |\n| --- | --- | --- |\n| 渲染 | ' + Math.round(rnd() * 900) + 'ms | 整条重画 |\n| 解析 | ' + Math.round(rnd() * 900) + 'ms | marked + DOMPurify |',
      '```js\nfunction renderMessages(keepScroll) {\n  const box = $(\'#messages\');\n  box.innerHTML = \'\';\n  // ' + sentence(6) + '\n  return keepScroll;\n}\n```',
      '收尾一句：`st.liveText` 置空，' + sentence(12),
    ].join('\n\n');
  }
  const userText = (i) => '第 ' + i + ' 轮：' + para(10) + '（按上面的口径核对）';

  const BASE = Date.now() - 3600 * 1000;
  function makeSession(id, rounds) {
    const messages = [];
    for (let i = 1; i <= rounds; i++) {
      messages.push({ id: id + '-u' + i, role: 'user', content: userText(i), createdAt: BASE + i * 2000 });
      messages.push({ id: id + '-a' + i, role: 'assistant', content: aiText(i), createdAt: BASE + i * 2000 + 800, model: 'perf-probe' });
    }
    return { id, title: '性能探针 ' + rounds + ' 轮', messages, createdAt: BASE, updatedAt: BASE + rounds * 2000 };
  }

  const saved = { sessions: state.sessions, activeId: state.activeId, draft: state.draft };
  const nodesIn = () => box.querySelectorAll('*').length;

  try {
    /* ---------- 热身：让 marked / DOMPurify / hljs 的首次代码路径与 JIT 都跑掉，别把冷启动算进曲线 ---------- */
    state.draft = null;
    state.sessions = [makeSession('perf-warm', 6)];
    state.activeId = 'perf-warm';
    renderMessages();
    renderMessages();

    /* ---------- ①② 曲线：渲染耗时 vs 消息条数 ---------- */
    for (const rounds of [10, 30, 60, 120, 240]) {
      const sess = makeSession('perf-' + rounds, rounds);
      state.sessions = [sess];
      state.activeId = sess.id;
      const reps = rounds >= 120 ? 2 : 3;
      // 三种「重画」要分开量，混成一个平均数是这张表最容易骗人的地方（性能批次 32 前后差别正在这里）：
      //   firstMs 缓存里没有这个会话的节点 = 换会话/换内容那一下（复用帮不上，量的是真实下界）
      //   warmMs  节点全在缓存、一条都没变 = 折叠轮次/改设置那类「其实什么都没变的重画」
      //   tailMs  只改最后一条 assistant 的正文 = **回答说完那一刻**（最常按、也最该快的那一下）
      // three 形状分开量（见上），把「其实什么都没变的重画」与「回答收尾」区分开；
      // 首次是**冷**的：换个会话 id，缓存里那些 id 全不命中 —— 还要再量一次取最小，机器噪声不小
      const firstMs = r1(Math.min(timeIt(() => renderMessages()), (() => {
        const alt = makeSession('perf-' + rounds + '-cold', rounds);
        state.sessions = [alt]; state.activeId = alt.id;
        return timeIt(() => renderMessages());
      })()));
      // 上面那次把视图换成了 alt，切回来再量热路径
      state.sessions = [sess]; state.activeId = sess.id;
      const warmMs = r1(best(() => renderMessages(), reps));
      sess.messages[sess.messages.length - 1].content += '\n\n补一句。';
      const tailMs = r1(timeIt(() => renderMessages()));
      const aiMsgs = sess.messages.filter((m) => m.role === 'assistant');
      const parseMs = r1(best(() => { for (const m of aiMsgs) DOMPurify.sanitize(marked.parse(m.content)); }, reps));
      R.curves.push({
        rounds, messages: sess.messages.length, nodes: nodesIn(),
        firstMs, warmMs, tailMs,
        renderMs: warmMs, parseMs,
        domMs: r1(warmMs - parseMs),                            // 建 DOM + hljs + refineMarkdown + 布局
        perMsgMs: r1((firstMs / sess.messages.length) * 100) / 100,
        chars: sess.messages.reduce((n, m) => n + String(m.content || '').length, 0),
      });
      R.notes.push('rounds=' + rounds + ' 首次=' + firstMs + 'ms 重画=' + warmMs + 'ms 收尾=' + tailMs + 'ms 解析=' + parseMs + 'ms');
    }

    /* ---------- 分解：warm 重画那点开销到底花在哪儿（不猜，逐项量） ---------- */
    for (const bdRounds of [120, 240]) {
      const sess = makeSession('perf-bd' + bdRounds, bdRounds);
      state.sessions = [sess];
      state.activeId = sess.id;
      renderMessages();   // 建起来
      renderMessages();   // 再跑一次：缓存全命中（warm）
      const stringifyMs = r1(timeIt(() => { for (const m of sess.messages) JSON.stringify(m); }));
      const navBtnMs = r1(best(() => { updateNavTitle(); }, 3)); // updateCollapseBtn 已随折叠功能删除（2026-12）
      const flushOnlyMs = r1(best(() => flush(), 5));            // DOM 没被改过时，强制一次布局要多少
      const warmMs = r1(best(() => renderMessages(), 3));
      // 「只搬节点」：把每个轮容器整体挪进 fragment 再挪回来（内容一个字没变），把「搬」与「建」分开。
      // 这条是批次 32 的动机本身：搬也一样贵 —— 任何 DOM 变更都要整片重新布局。
      const moveOnlyMs = r1(timeIt(() => {
        const frag = document.createDocumentFragment();
        for (const rd of Array.from(box.children)) if (rd.classList && rd.classList.contains('round')) frag.appendChild(rd);
        box.appendChild(frag);
      }));
      const htmlBlankMs = r1(timeIt(() => { box.innerHTML = ''; }));   // 旧写法第一行的成本（含拆整棵树）
      renderMessages();
      (R.breakdown = R.breakdown || []).push({
        rounds: bdRounds, messages: sess.messages.length, nodes: nodesIn(),
        stringifyMs, navBtnMs, flushOnlyMs, warmMs, moveOnlyMs, htmlBlankMs,
      });
    }

    /* ---------- ③ 侧栏：条数增长后每次 renderSidebar ---------- */
    for (const count of [20, 60, 120]) {
      const list = [];
      for (let i = 0; i < count; i++) list.push(makeSession('perf-sb-' + i, 4));
      state.sessions = list;
      state.activeId = list[0].id;
      R.sidebar[count] = { totalMs: r1(best(() => renderSidebar(), 3)) };
    }

    /* ---------- ④ 切会话：用户真正按的那一下（两条各 120 轮的大会话来回切） ---------- */
    {
      const a = makeSession('perf-sw-a', 120), b = makeSession('perf-sw-b', 120);
      state.sessions = [a, b];
      state.activeId = a.id;
      state.draft = null;
      renderMessages();
      const fwd = [], back = [];
      for (let i = 0; i < 3; i++) { fwd.push(timeIt(() => switchSession(b.id))); back.push(timeIt(() => switchSession(a.id))); }
      // ⚠ 冷热必须分开记（批次 33 起「节点按会话留存」）：同一对会话来回切，第二趟起缓存全命中，
      // 于是上面那两行的 min 落到的是**热**的那一趟。拿它当「换会话的成本」会凭空变好 ——
      // 热 = 来回切已访问过的（用户真正在做的事），冷 = 切到一条从没渲染过的（下界，留用帮不上）。
      const cold = [];
      for (let i = 0; i < 3; i++) {
        const c = makeSession('perf-sw-cold-' + i, 120);
        state.sessions.push(c);
        cold.push(timeIt(() => switchSession(c.id)));
      }
      R.switchMs = { fwd: r1(Math.min(...fwd)), back: r1(Math.min(...back)), cold: r1(Math.min(...cold)), rounds: 120, msgs: 240 };
    }

    /* ---------- ⑤ 滚动：把小地图/回底按钮那些 scroll 监听一起压出来 ---------- */
    {
      const sess = makeSession('perf-scroll', 240);
      state.sessions = [sess];
      state.activeId = sess.id;
      renderMessages();
      box.scrollTop = 0;
      const N = 40;
      const t0 = nowMs();
      for (let i = 0; i < N; i++) { box.scrollTop = Math.round((i / N) * (box.scrollHeight - box.clientHeight)); box.dispatchEvent(new Event('scroll')); flush(); }
      const total = nowMs() - t0;
      R.scroll = { events: N, totalMs: r1(total), perEventMs: r1((total / N) * 100) / 100 };
    }
  } catch (e) {
    R.ok = false;
    R.error = String((e && e.stack) || e);
  } finally {
    // 内存还原：探针不许在应用里留下一条假会话（用户若正开着窗，看到的就是还原后的样子）
    state.sessions = saved.sessions;
    state.activeId = saved.activeId;
    state.draft = saved.draft;
    try { renderSidebar(); renderMessages(); } catch { /* 还原失败不影响结论 */ }
  }
  return R;
})()
