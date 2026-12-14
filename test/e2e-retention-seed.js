// test/e2e-retention-seed.js — 保存期限（清单第 5 条）e2e **启动#1：摆数据**
//
// 为什么这件事必须分成两次启动才测得到：清理**只在启动时跑一次**（这是它的设计 —— 清理不该发生在
// 用户正看着那条会话的时候，见 src/main/retention.js 文件头第 ② 条）。于是「真删会话 → 落盘 →
// 回收孤儿图」这条编排路径在单进程里根本走不到：它发生在那之后的**下一次** app.whenReady() 里。
// 两段式与 e2e-blobs.ps1（图片迁移/重启）是同一套办法，由 e2e-retention.ps1 编排。
//
// 摆进去的四条会话，每条钉一条「不能删错」的判据（判据本身在 test-retention.js 里单测过，
// 这里钉的是「它们接在真实的启动清理上仍然成立」）：
//   stale-1     updatedAt 8 天前                        → **该删**（本次唯一该删的，档位 7d）
//   longlived-1 updatedAt 1 小时前 / createdAt 400 天前  → **该留**（用了半年的长会话不该在第 8 天被删）
//   fresh-1     updatedAt 1 天前                        → **该留**
//   undated-1   一个时间戳都没有                         → **该留**（读不出年龄 = 不知道它多大）
// 另给 stale-1 挂一张**真落盘**的图（走 blobs:put 真路径，不是伪造文件）：会话删掉后它成为孤儿，
// 启动清理必须顺手把它一起收掉 —— 否则就是「删了会话、图还留在盘上」。
//
// 这一场景**不碰 UI**（一次点击都没有）：随便点一下就可能触发渲染层的防抖回写，而它回写的是
// 渲染层手里那份旧 state.sessions → 会把我们刚摆的数据冲掉，而症状是「下一次启动什么都没发生」，
// 看着像产品 bug。摆完自己读回来验一遍（见 seedSticksAfterWait），摆不上就当场红。
(async () => {
  const report = {};
  window.__report = report;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const DAY = 86400000;
  const now = Date.now();

  // 1x1 PNG（真图，走 blobs:put 的 dataUrl 白名单路径）
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  const put = await window.api.blobsPut({ dataUrl: PNG, name: 'seed.png' });
  report.seedBlobOk = !!(put && put.ok && put.ref);
  report.seedBlobInfo = JSON.stringify(put && put.ref);

  const textMsg = (id, role, text, ts) => ({ id: id + '-m1', role, content: text, createdAt: ts });
  // 带图的用户消息：content 是 part 数组（app.js 的 userParts / 渲染路径都认这个形状）
  const imgMsg = (id, ts, ref, name) => ({
    id: id + '-m1', role: 'user', createdAt: ts,
    content: [{ type: 'text', text: 'seed image' }, { type: 'image_url', blobRef: ref, name }],
  });

  const stale = {
    id: 'stale-1', title: 'stale-1', createdAt: now - 9 * DAY, updatedAt: now - 8 * DAY,
    messages: [imgMsg('stale-1', now - 8 * DAY, put && put.ref, 'seed.png')],
  };
  const longLived = {
    id: 'longlived-1', title: 'longlived-1', createdAt: now - 400 * DAY, updatedAt: now - 3600000,
    messages: [textMsg('longlived-1', 'user', 'a session opened long ago but used an hour ago', now - 3600000)],
  };
  const fresh = {
    id: 'fresh-1', title: 'fresh-1', createdAt: now - DAY, updatedAt: now - DAY,
    messages: [textMsg('fresh-1', 'user', 'fresh', now - DAY)],
  };
  // 完全没有时间戳：老库/夹具/某次迁移丢字段就是这个形状。它必须被留下。
  const undated = {
    id: 'undated-1', title: 'undated-1',
    messages: [{ id: 'undated-1-m1', role: 'user', content: 'no timestamps at all' }],
  };

  const saved = await window.api.saveSessions([stale, longLived, fresh, undated]);
  report.seedSessionsSaved = !!(saved && saved.ok);
  const setRes = await window.api.saveSettings({ retention: '7d', retentionSessions: true });
  report.seedSettingsSaved = !!(setRes && setRes.ok);
  report.seedSettingsInfo = JSON.stringify(setRes);

  // 等过渲染层的防抖窗口（600ms）再看一眼：摆上去的东西还在不在
  await sleep(1200);
  const st = await window.api.getState();
  const ids = (st.sessions || []).map((s) => s.id).sort().join(',');
  report.seedSticksAfterWait = ids === 'fresh-1,longlived-1,stale-1,undated-1';
  report.seedIds = ids;
  report.seedTierSticks = !!(st.settings && st.settings.retention === '7d' && st.settings.retentionSessions === true);
  // 启动#1 的清理报告：那时 profile 是全新的、档位还是默认的「永久」，报告必须说「永久、什么都没删」。
  // 这条顺带钉住一件事：清理只跟**启动**走，不会因为「设置刚改」就触发 —— 用户按下 7 天后
  // 什么都不会当场发生，下一次启动才动（界面上那句话写的也是「在下次启动时清掉」）。
  const rr1 = st.retentionReport;
  report.seedRunReportForever = !!(rr1 && rr1.forever === true && rr1.copies === null);
  report.seedRunReportInfo = JSON.stringify(rr1);
  return report;
})()
