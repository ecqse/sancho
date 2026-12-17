// typing-scenario.js — 一次性**只读手感探针**：「流式中打字」的每键延迟（对照：流式停了打同样的字）
//
// 由 main.js 在 MINICHAT_E2E=<本文件> 时注入渲染层执行（与 perf-scenario.js 同一套路），
// 结果打成 E2E-REPORT 一行 JSON。跑法见 tools/typing-probe.js（那个是跑它的壳）。
//
// 它回答一个问题：**边流式边打字，每一键排了多久队**。做法：
//   · 在内存里造一条会话（历史轮数当自变量），挂一条**合成流**（不走网络、不发 IPC）：
//     st.buf 一次性灌满整篇回答，节拍器（smoothRelease）按真实帧间隔匀速释放 —— 与真流
//     在渲染层的负载形状一致（每帧 updateStreamingNode → renderStreamingMarkdown → marked/DOMPurify）。
//   · 每 ~45ms 往 #input 追加一个汉字并派发 input 事件（走真实的 input 监听：
//     autoResize / syncComposerLine / updateSendState），t0 = 派发前，t1 = 下一次 rAF 回调
//     （排在 tick 之后 ⇒ t1-t0 ≈ 这一键等同帧渲染 + 排队的总账），t2 = 再下一次 rAF
//     （t2-t1 ≈ 帧间隔，用来分辨「帧被拉长」还是「排队」）。
//   · 同一篇文本、同样的键序，在**无流**状态再打一遍作对照。两组分布之差 = 流式抢主线程的净成本。
//   · PerformanceObserver 收 longtask（>50ms 的主线程长任务），对齐到实验窗口。
//
// 三条纪律（照 perf-scenario.js）：
//   · 只读：会话只活在内存 state.sessions，流只挂在 state.streams，跑完原样还回去；
//     不碰 store.json、不发任何 IPC（scheduleSave 只在消息变更路径上，本探针不走那些路径）。
//   · 真实路径：打字走 dispatchEvent('input')，让产品自己的监听跑；不 mock autoResize。
//   · 分布不取最小：手感是分布问题（p50/p90/max），不是「这条路径本身多快」——
//     与 perf-probe 的 best-of 口径刻意不同，别拿两边的数字直接互比。
(async () => {
  const R = { ok: true, device: {}, cases: [], notes: [] };
  const nowMs = () => performance.now();
  const r1 = (x) => Math.round(x * 10) / 10;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
  function stats(a) {
    if (!a.length) return null;
    const s = [...a].sort((x, y) => x - y);
    const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    return { n: s.length, p50: r1(q(0.5)), p90: r1(q(0.9)), max: r1(s[s.length - 1]), mean: r1(s.reduce((x, y) => x + y, 0) / s.length) };
  }

  R.device = {
    dpr: window.devicePixelRatio, w: window.innerWidth, h: window.innerHeight,
    cores: navigator.hardwareConcurrency || 0, vis: document.visibilityState,
  };

  const box = document.querySelector('#messages');
  const ta = document.querySelector('#input');
  if (!box || !ta) return { ok: false, error: 'no #messages / #input（必须在渲染层应用页里跑）' };

  /* ---------- 语料：照 perf-scenario 的形状（长文 + 表 + 代码块 + 列表） ---------- */
  let seed = 20261219;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const WORDS = ['渲染', '重画', '会话', '工具', '确认条', '节拍', '增量', '锚点', '闸门', '断言', '气泡', '折叠',
    '小地图', '隐私', '权限', '模型', '路由', '预算', '快照', '滚动', '光标', '帧循环'];
  const word = () => WORDS[Math.floor(rnd() * WORDS.length)];
  function sentence(n) { const a = []; for (let i = 0; i < n; i++) a.push(word()); return a.join('') + '。'; }
  function para(n) { const a = []; for (let i = 0; i < 3; i++) a.push(sentence(n)); return a.join(''); }
  function aiText(i) {
    return [
      '## 第 ' + i + ' 轮的结论',
      para(18), para(16),
      '- 第一条：' + sentence(10),
      '- 第二条：**' + sentence(8) + '**',
      '| 项 | 值 | 说明 |\n| --- | --- | --- |\n| 渲染 | ' + Math.round(rnd() * 900) + 'ms | 整条重画 |\n| 解析 | ' + Math.round(rnd() * 900) + 'ms | marked + DOMPurify |',
      '```js\nfunction renderMessages(keepScroll) {\n  const box = $(\'#messages\');\n  // ' + sentence(6) + '\n  return keepScroll;\n}\n```',
      '收尾一句：' + sentence(12),
    ].join('\n\n');
  }
  const BASE = Date.now() - 3600 * 1000;
  function makeSession(id, rounds) {
    const messages = [];
    for (let i = 1; i <= rounds; i++) {
      messages.push({ id: id + '-u' + i, role: 'user', content: '第 ' + i + ' 轮：' + para(10), createdAt: BASE + i * 2000 });
      messages.push({ id: id + '-a' + i, role: 'assistant', content: aiText(i), createdAt: BASE + i * 2000 + 800, model: 'typing-probe' });
    }
    return { id, title: '手感探针 ' + rounds + ' 轮', messages, createdAt: BASE, updatedAt: BASE + rounds * 2000 };
  }

  /* ---------- longtask 观察（对齐到每个实验窗口） ---------- */
  let longTasks = [];
  let obs = null;
  try {
    obs = new PerformanceObserver((list) => { for (const e of list.getEntries()) longTasks.push({ start: e.startTime, dur: e.duration }); });
    obs.observe({ entryTypes: ['longtask'] });
  } catch (e) { R.notes.push('longtask 观察不可用：' + e.message); }

  /* ---------- 合成流：字段照 beginStream 的 st 形状，只填渲染泵会读的 ---------- */
  function makeStream(sess, aiMsgId, fullText) {
    return addStream({
      requestId: 'tp-' + aiMsgId, sessionId: sess.id, messageId: aiMsgId,
      buf: fullText, shown: '', thinkBuf: '', thinkShown: '', phase: 'answer', dirty: true, lastHl: 0,
      ansRate: 0, thinkRate: 0, ansAcc: 0, thinkAcc: 0, arrTs: 0, arrKind: '',
      lastReleaseAt: 0, starveShown: false, startTs: 0, lastSec: -1,
      isContinue: false, follow: true,
      toolCalls: [], toolRound: 0, toolMaxRounds: 48, toolRun: null, usageRounds: null,
      estTokens: 0, fixedTokens: 0, reqModel: 'typing-probe', reqProviderId: '', route: null,
    });
  }

  /* ---------- 打字段：KEYS 个汉字，每 ~45ms 一键，量 t1-t0（排队+同帧）与 t2-t1（帧间隔） ---------- */
  const KEYS = 50, PACE = 45;
  const CHARS = '流式期间打字手感的对照实验逐键延迟分布采样';
  async function typeKeys(tag) {
    const lat = [], gap = [], handler = [];
    const t0s = [];
    // 监听器耗时单独量：挂在产品监听**之后**（同事件晚绑晚跑），tH-t0 ≈ 产品 input 监听的同步成本
    const probe = () => { handler.push(nowMs() - t0s[t0s.length - 1]); };
    ta.addEventListener('input', probe);
    try {
      for (let i = 0; i < KEYS; i++) {
        await sleep(PACE);
        ta.value += CHARS[i % CHARS.length];
        const t0 = nowMs(); t0s.push(t0);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        const t1 = await nextFrame();
        const t2 = await nextFrame();
        lat.push(t1 - t0); gap.push(t2 - t1);
      }
    } finally { ta.removeEventListener('input', probe); }
    return { tag, keys: stats(lat), frameGap: stats(gap), handlerMs: stats(handler) };
  }

  const saved = { sessions: state.sessions, activeId: state.activeId, draft: state.draft, inputValue: ta.value };
  const streamsMade = [];
  try {
    // 热身：marked / DOMPurify / JIT 跑掉冷启动
    state.draft = null;
    state.sessions = [makeSession('tp-warm', 4)];
    state.activeId = 'tp-warm';
    renderMessages(); renderMessages();

    for (const rounds of [0, 30, 120]) {
      const sess = makeSession('tp-' + rounds, rounds);
      // 正在流的那条 assistant：正文空、无 model 章（有章会被 paintLagSweep 判成 STREAM_LEAK）
      const aiMsgId = sess.id + '-live';
      sess.messages.push({ id: sess.id + '-live-u', role: 'user', content: '请写一篇长回答', createdAt: Date.now() });
      sess.messages.push({ id: aiMsgId, role: 'assistant', content: '', createdAt: Date.now() });
      state.sessions = [sess];
      state.activeId = sess.id;
      state.draft = null;
      renderMessages();

      const full = aiText(900) + '\n\n' + aiText(901) + '\n\n' + aiText(902) + '\n\n' + aiText(903);
      const caseR = { rounds, historyNodes: box.querySelectorAll('*').length, streamChars: full.length };

      // A：流式中打字（buf 一次灌满，节拍器按 maxAnswer 满速释放 ≈ 23 字/帧，负载上界形状）
      ta.value = '';
      const st = makeStream(sess, aiMsgId, full);
      streamsMade.push(st);
      await sleep(300); // 让流先跑起来（doc-card / 摘要路径都进入稳态）
      const ltA0 = longTasks.length;
      caseR.streaming = await typeKeys('streaming');
      caseR.streamingLongTasks = longTasks.slice(ltA0).map((x) => r1(x.dur));
      caseR.shownAtEnd = st.shown.length;
      removeStream(st);
      // 把这条消息补成收尾形状（内容=已画部分，盖 model 章），避免残留半截流形态干扰对照
      const m = sess.messages.find((x) => x.id === aiMsgId);
      m.content = st.shown; m.model = 'typing-probe';
      renderMessages();
      await sleep(200);

      // B：无流对照（同一篇历史、同样的键序）
      ta.value = '';
      const ltB0 = longTasks.length;
      caseR.idle = await typeKeys('idle');
      caseR.idleLongTasks = longTasks.slice(ltB0).map((x) => r1(x.dur));

      R.cases.push(caseR);
      R.notes.push('rounds=' + rounds + ' 流式 p50=' + caseR.streaming.keys.p50 + 'ms p90=' + caseR.streaming.keys.p90 +
        'ms max=' + caseR.streaming.keys.max + 'ms ｜ 无流 p50=' + caseR.idle.keys.p50 + 'ms p90=' + caseR.idle.keys.p90 + 'ms');
    }
  } catch (e) {
    R.ok = false;
    R.error = String((e && e.stack) || e);
  } finally {
    for (const st of streamsMade) { try { removeStream(st); } catch { /* 已删 */ } }
    if (obs) { try { obs.disconnect(); } catch { /* 忽略 */ } }
    state.sessions = saved.sessions;
    state.activeId = saved.activeId;
    state.draft = saved.draft;
    ta.value = saved.inputValue;
    try { renderSidebar(); renderMessages(); autoResize(true); } catch { /* 还原失败不影响结论 */ }
  }
  return R;
})()
