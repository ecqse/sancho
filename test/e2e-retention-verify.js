// test/e2e-retention-verify.js — 保存期限（清单第 5 条）e2e **启动#2：验收**
//
// 接 e2e-retention-seed.js 摆好的那份 profile。这一启动的 app.whenReady() 里跑了 applyRetention，
// 于是本场景要验的是**真删这条路径**（批次 19 交付时唯一的缺口 —— 当时只有纯函数单测，
// 「启动 → 读档位 → 真删会话 → 落盘 → 回收孤儿图」整条链子没跑过）。
//
// 分三层验，缺一层都不算数：
//   ① **进程内的真相**：getState().sessions 里 stale-1 没了，另外三条都在；
//   ② **报告的形状**：retentionReport 说的数字要和真删的一致（界面那句「上次启动清掉了什么」就是照它说的，
//      报告错 = 用户被误导，而这是不可恢复的事，所以它自己也得验）；
//   ③ **界面上的字**：侧栏里那条会话真的不在了、设置里那句「事实」真的说对了。
// 磁盘上的真相（store.db 活行 / debug / logs / backups / blobs 文件）由 e2e-retention.ps1 在进程外验 ——
// 渲染层看不到文件系统，而「落盘了没有」恰恰是这条链子最容易断的一环（防抖 → 退出 flush）。
(async () => {
  const report = {};
  window.__report = report;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const st = await window.api.getState();
  const ids = (st.sessions || []).map((s) => s.id);
  report.sessionsAfter = ids.slice().sort().join(',');
  report.staleGone = ids.indexOf('stale-1') < 0;
  report.keepersAlive = ids.indexOf('fresh-1') >= 0 && ids.indexOf('undated-1') >= 0
    && ids.indexOf('longlived-1') >= 0;
  report.removedExactlyOne = ids.length === 3;

  const rr = st.retentionReport;
  report.reportRanAtStartup = !!(rr && typeof rr.at === 'number' && Date.now() - rr.at < 120000);
  report.reportTier7d = !!(rr && rr.tier === '7d' && rr.days === 7 && rr.forever === false);
  // 报告里的会话那一半：删 1 条、留 3 条、其中 1 条是「没有时间戳所以留着」
  report.reportSessionsNumbers = !!(rr && rr.sessions && rr.sessions.removed === 1
    && rr.sessions.kept === 3 && rr.sessions.keptNoTime === 1);
  report.reportSessionsInfo = JSON.stringify(rr && rr.sessions);
  // keptNoTime 是**单独回报**的：这个数字大起来说明时间戳在某个环节丢了，那是另一件事，
  // 不该被混进「用户没有旧会话」里（见 retention.js 的注释）。所以它也必须有数。
  report.reportKeptNoTimeVisible = !!(rr && rr.sessions && rr.sessions.keptNoTime === 1);
  // 副本桶：ps1 摆了三份 8 天前的文件（debug json / 运行日志 / 明文备份）。
  // debug 与 backup 各该被清掉 1 份；**运行日志那份必须还在**（审计资料永久保存，2026-12 用户拍板）——
  // 磁盘上的那一半由 e2e-retention.ps1 验（渲染层看不到文件系统）。
  report.copiesDebug = !!(rr && rr.copies && rr.copies.buckets.debug.removed === 1);
  report.copiesLogs = !!(rr && rr.copies && rr.copies.buckets.logs.removed === 0
    && rr.copies.buckets.logs.protected === true);
  report.copiesBackups = !!(rr && rr.copies && rr.copies.buckets.backups.removed === 1);
  report.copiesFailed = !!(rr && rr.copies && rr.copies.failed === 0);
  report.copiesInfo = JSON.stringify(rr && rr.copies);
  // 孤儿图：stale-1 那张图是本次唯一的孤儿，必须被顺手回收
  report.gcRan = !!(rr && rr.sessions && rr.sessions.gc && rr.sessions.gc.ok === true
    && rr.sessions.gc.removed === 1);
  report.gcInfo = JSON.stringify(rr && rr.sessions && rr.sessions.gc);

  const sum = await window.api.dataSummary();
  const blobs = sum && sum.summary && sum.summary.blobs;
  report.blobsLeftNone = !!(blobs && blobs.files === 0 && blobs.orphans === 0);
  report.blobsInfo = JSON.stringify(blobs);
  // 「这些东西都在哪儿」那句话也得跟着事实走：store 那份现在只剩 3 条会话
  report.summarySessions3 = !!(sum && sum.summary && sum.summary.store && sum.summary.store.sessions === 3);

  // 界面：侧栏里那条会话真的不在了（不是只在内存里没了）
  const bar = document.querySelector('#session-list');
  report.sidebarNoStale = !!bar && bar.querySelector('[data-sid="stale-1"]') === null;
  report.sidebarHasKeepers = !!bar && !!bar.querySelector('[data-sid="fresh-1"]')
    && !!bar.querySelector('[data-sid="undated-1"]') && !!bar.querySelector('[data-sid="longlived-1"]');

  // 设置里那两句话：**承诺**（这一档会做什么）+ **事实**（上次启动实际擦掉了什么）
  document.querySelector('#open-settings').click();
  await sleep(400);
  const note = document.querySelector('#retention-note');
  const noteText = note ? note.textContent : '';
  report.noteShown = noteText.length > 20;
  report.notePromise7d = /7 天前的副本/.test(noteText);
  report.notePromiseSessionsOn = /对话历史也在其中/.test(noteText);
  report.noteFactCounts = /调试日志 1 份/.test(noteText) && /工具输出副本 0 份/.test(noteText)
    && /明文备份 1 份/.test(noteText);
  // 界面不许说「运行日志 N 份」：那一桶恒 0，照着念等于告诉用户台账被清过
  report.noteSaysLogsForever = /运行日志与出网台账永久保存/.test(noteText) && !/运行日志 \d+ 份/.test(noteText);
  report.noteFactSessions = /对话历史 1 条/.test(noteText);
  report.noteInfo = noteText.slice(0, 240);
  report.settingsOpened = !!document.querySelector('#settings-dialog') && document.querySelector('#settings-dialog').open;
  return report;
})()
