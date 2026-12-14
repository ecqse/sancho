// test/e2e-blobs-restart.js — 作业 4 的 e2e 启动#2（**同一个 profile**，接 e2e-blobs-paste 的结果）
// 覆盖：重启后老图（迁移来的）与新图（粘贴后落盘的引用）都还能显示（naturalWidth>0、src 都是 sancho-blob:）
//      → 没有灰占位 → get-state 里仍无 data:image → 已是 v3，迁移不再重跑
//      → 仅图片消息的会话标题走「[图片]」兜底且不崩
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const report = {};
  window.__report = report;
  const wait = async (pred, ms = 15000) => {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > ms) {
        report.__timeout = { target: pred.toString().slice(0, 240), elapsedMs: Date.now() - t0, limitMs: ms };
        throw new Error('timeout: ' + pred.toString());
      }
      await sleep(50);
    }
  };
  const thumbLoaded = (img) => new Promise((res) => {
    if (!img) return res(false);
    if (img.naturalWidth > 0) return res(true);
    img.addEventListener('load', () => res(img.naturalWidth > 0), { once: true });
    img.addEventListener('error', () => res(false), { once: true });
    setTimeout(() => res(img.naturalWidth > 0), 8000);
  });

  await wait(() => document.querySelectorAll('.msg-user img.thumb').length >= 2 || document.querySelectorAll('.img-missing').length > 0);
  const imgs = [...document.querySelectorAll('.msg-user img.thumb')];
  report.thumbCount = imgs.length;
  report.allSrcBlob = imgs.length > 0 && imgs.every((i) => i.src.startsWith('sancho-blob:'));
  const loaded = [];
  for (const i of imgs) loaded.push(await thumbLoaded(i));
  report.allLoaded = loaded.length > 0 && loaded.every(Boolean);
  report.loadedFlags = loaded.join(',');
  report.noMissingPlaceholder = document.querySelectorAll('.img-missing').length === 0;

  const st = await window.api.getState();
  // ⚠ 不能直接找字符串 "data:image"：fixture 的工具结果正文里就带着这个字样（用户数据，逐字不动）。
  //   要断言的是**结构化图片 dataUrl** 没了：/"url"\s*:\s*"data:image/
  report.getStateNoImageDataUrl = (JSON.stringify(st).match(/"url"\s*:\s*"data:image/g) || []).length === 0;
  report.migrationNotRerun = !(st.blobsMigration && st.blobsMigration.migrated);
  report.sidebarHasImageTitle = document.querySelector('#session-list').textContent.indexOf('[图片]') >= 0;
  return report;
})()
