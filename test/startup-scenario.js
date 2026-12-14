// startup-scenario.js — 启动路径的渲染层探针（2026-12-01，startup-probe 量具的场景脚本）
//
// 由 main.js 在 MINICHAT_E2E=<本文件> 时注入执行（与 perf-scenario 同一套路）。
// 它回答：**开机那一下，渲染层花了多少**。主进程那半截（store.init / createWindow / did-finish-load）
// 由 main.js 的 bootMarks 记，随报告 startup 键合并 —— 两边各量各的，别混成一个数。
//
// 三条纪律（照 perf-scenario 的先例）：
//   · 只读：不碰真实 store.json（profile 是壳造的一次性合成库），不改任何产品文件。
//   · 强制布局：每个计时块结尾读 offsetHeight 把 style/layout 逼进区间，不读数字会好看到骗人。
//   · 诚实口径：getState 往返量的是「注入时刻再调一次」的热路径（boot 那次已经跑完）——
//     它 ≈ boot 那次的 IPC+clone+掩码成本（同一份数据同一条路），但**不含**首次 JIT 冷启动。
//     首画（renderSidebar/renderMessages）boot 已画过，这里量的是「再画一遍」的成本，同理偏热。
//     真正的冷启动全貌看壳的墙钟 + 主进程 bootMarks，这份只补渲染层那几段的刻度。
(async () => {
  const R = { ok: true, renderer: {}, notes: [] };
  const nowMs = () => performance.now();
  const r1 = (x) => Math.round(x * 10) / 10;
  const flush = () => { void document.body.offsetHeight; };

  // ① getState 往返（热）：IPC + 主进程 structuredClone + maskSecrets + 序列化。
  //    阶段 ③ 若只下发摘要行，省的就是这段里「整库正文过 IPC」的部分。
  try {
    const t0 = nowMs();
    const s = await window.api.getState();
    R.renderer.getStateMs = r1(nowMs() - t0);
    R.renderer.sessions = (s.sessions || []).length;
    R.renderer.messages = (s.sessions || []).reduce((n, x) => n + ((x.messages || []).length), 0);
  } catch (e) { R.renderer.getStateMs = -1; R.notes.push('getState 失败：' + e.message); }

  // ② 侧栏重画（会话条数的函数）：boot 里 renderSidebar 已跑过，这里量热路径。
  try {
    const t0 = nowMs();
    renderSidebar(); flush();
    R.renderer.sidebarMs = r1(nowMs() - t0);
  } catch (e) { R.renderer.sidebarMs = -1; R.notes.push('renderSidebar 失败：' + e.message); }

  // ③ 当前视图重画：默认启动落点是空草稿（startupMode 默认 new），这段 ≈ 0 是**预期**，
  //    不是没量到 —— 想量「开机落在最长会话」的形状，壳会造 startupMode=last 的库再跑一遍。
  try {
    const t0 = nowMs();
    renderMessages(); flush();
    R.renderer.messagesMs = r1(nowMs() - t0);
  } catch (e) { R.renderer.messagesMs = -1; R.notes.push('renderMessages 失败：' + e.message); }

  // ④ 搜索首帧本地判定（阶段 ③ 的另一半阻塞）：往搜索框塞一个词再 renderSidebar，
  //    量 localMatches 全量拼串那一下。防抖的 IPC 腿不在计时里（150ms 后才发，这里只量同步段）。
  try {
    const box = document.querySelector('#session-search');
    if (box) {
      box.value = '渲染';
      const t0 = nowMs();
      renderSidebar(); flush();
      R.renderer.searchLocalMs = r1(nowMs() - t0);
      box.value = '';
      renderSidebar(); // 还原，别让探针把界面留在过滤态
    }
  } catch (e) { R.renderer.searchLocalMs = -1; R.notes.push('搜索首帧失败：' + e.message); }

  R.renderer.navTiming = (() => {
    try {
      const n = performance.getEntriesByType('navigation')[0];
      return n ? { domContentLoadedMs: r1(n.domContentLoadedEventEnd), loadMs: r1(n.loadEventEnd) } : null;
    } catch { return null; }
  })();
  return R;
})();
