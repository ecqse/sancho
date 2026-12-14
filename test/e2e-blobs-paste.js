// test/e2e-blobs-paste.js — 作业 4 的 e2e 启动#1（新 profile；profile 里预置 v2 老库 fixture）
// 覆盖：启动迁移生效 → 老的内嵌图迁移成 blobRef 后仍能显示（src=sancho-blob: 且 naturalWidth>0）
//      → 粘贴一张图（走 onPasteImage → arrayBuffer → blobsPut）→ 附件里没有 base64
//      → 同一张图再贴一次（内容去重；磁盘上仍只有 1 个 blob 文件，由 e2e-blobs.ps1 数）
//      → 再贴一张 ~0.5MB 的真图并落盘成消息：store.json 只说引用，体积不随图片大小走
//      → get-state 里不再有「结构化图片 dataUrl」→ 供启动#2 验证持久化
//
// ⚠ get-state/store.json 里仍会出现 "data:image" 字样：fixture 的工具结果正文本身就是
//   styles.css 的一小段（含 "data:image"）——那是用户数据、迁移纪律要求逐字不动。
//   所以这里断言的是**结构化形态**：/"url"\s*:\s*"data:image/ 必须为 0。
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
  // 与 fixture 里的图**逐字节相同**：这样「粘贴」应与迁移时已落盘的那份内容 hash 撞上（去重）
  const FIXTURE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  const STRUCTURED = /"url"\s*:\s*"data:image/g;
  const structuredCount = (v) => (JSON.stringify(v).match(STRUCTURED) || []).length;
  const hashOfSrc = (src) => {
    const m = /^sancho-blob:\/\/([0-9a-f]{64})\.(png|jpg|jpeg|webp|gif)\/?$/.exec(src || '');
    return m ? m[1] : '';
  };
  const thumbLoaded = (img) => new Promise((res) => {
    if (!img) return res(false);
    if (img.naturalWidth > 0) return res(true);
    img.addEventListener('load', () => res(img.naturalWidth > 0), { once: true });
    img.addEventListener('error', () => res(false), { once: true });
    setTimeout(() => res(img.naturalWidth > 0), 8000);
  });
  const paste = (file) => {
    const dt = new DataTransfer();
    dt.items.add(file);
    document.querySelector('#input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, cancelable: true }));
  };
  const fileOfB64 = (b64, name) => new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type: 'image/png' });

  const st0 = await window.api.getState();
  report.migrationOk = !!(st0.blobsMigration && st0.blobsMigration.ok);
  report.migrationCount = st0.blobsMigration ? st0.blobsMigration.count : -1;
  report.migrationMigratedAt = !!(st0.blobsMigration && st0.blobsMigration.migratedAt);
  report.noYellowBarOnSuccess = !document.querySelector('#migration-notice');
  report.getStateMaxBytes = st0.blobsMaxBytes || 0;
  report.getStateNoImageDataUrl = structuredCount(st0) === 0;
  report.appStateReachable = (typeof state === 'object' && !!state);

  // 1) 老会话里那张内嵌图：迁移后由协议取图，必须真的解出像素
  await wait(() => document.querySelector('.msg-user img.thumb') || document.querySelector('.img-missing'));
  const oldImg = document.querySelector('.msg-user img.thumb');
  report.oldImgSrcBlob = !!oldImg && oldImg.src.startsWith('sancho-blob:');
  report.oldImgLoaded = await thumbLoaded(oldImg);
  report.noMissingPlaceholder = document.querySelectorAll('.img-missing').length === 0;
  const migratedRef = (st0.sessions && st0.sessions[0] && st0.sessions[0].messages[0].content[1] || {}).blobRef || null;
  report.migratedRefPresent = !!migratedRef;
  report.oldImgHashMatchesServerRef = !!oldImg && hashOfSrc(oldImg.src) === (migratedRef ? migratedRef.hash : '');

  // 2) 粘贴：ClipboardEvent 携带真 PNG File → onPasteImage → blobsPut → 附件只留引用
  paste(fileOfB64(FIXTURE_PNG, 'paste.png'));
  await wait(() => document.querySelectorAll('#attach-row img').length === 1);
  const att1 = document.querySelectorAll('#attach-row img')[0];
  report.attSrcBlob = att1.src.startsWith('sancho-blob:');
  report.attLoaded = await thumbLoaded(att1);
  report.attNoBase64 = !att1.src.includes('data:') && !document.querySelector('#attach-row').innerHTML.includes('data:image');
  report.attHashEqMigrated = hashOfSrc(att1.src) === (migratedRef ? migratedRef.hash : '');

  // 3) 同一张图再贴一次：附件两个、内容 hash 相同（磁盘文件数由 ps1 数，应仍是 1）
  paste(fileOfB64(FIXTURE_PNG, 'paste.png'));
  await wait(() => document.querySelectorAll('#attach-row img').length === 2);
  const two = [...document.querySelectorAll('#attach-row img')];
  report.sameHashTwice = hashOfSrc(two[0].src) === hashOfSrc(two[1].src) && !!hashOfSrc(two[0].src);

  // 4) 大的真图（512x512 噪声 PNG，几百 KB）：落盘成消息后，store 里只说引用
  const bigBlob = await new Promise((res) => {
    const c = document.createElement('canvas');
    c.width = 512; c.height = 512;
    const g = c.getContext('2d');
    const px = g.createImageData(512, 512);
    for (let i = 0; i < px.data.length; i++) px.data[i] = (Math.random() * 256) | 0; // 真随机噪声：PNG 压不动，体积才有说服力
    g.putImageData(px, 0, 0);
    c.toBlob((b) => res(b), 'image/png');
  });
  report.bigImageBytes = bigBlob ? bigBlob.size : -1;
  paste(new File([bigBlob], 'big.png', { type: 'image/png' }));
  await wait(() => document.querySelectorAll('#attach-row img').length === 3);
  const bigImg = document.querySelectorAll('#attach-row img')[2];
  report.bigImgLoaded = await thumbLoaded(bigImg);
  const bigRef = (report.appStateReachable && state.attachments[2] && state.attachments[2].ref) || null;
  report.bigRefBytes = bigRef ? bigRef.bytes : -1;
  report.bigRefMatchesFileSize = !!bigRef && bigRef.bytes === report.bigImageBytes;
  report.bigRefHasWH = !!bigRef && bigRef.w === 512 && bigRef.h === 512;

  // 5) 落盘两条「带引用」的消息（供启动#2 验证持久化）+ 一条仅图片消息验标题兜底
  if (!migratedRef || !bigRef) throw new Error('缺少可用 blobRef，无法构造持久化用例');
  const now = Date.now();
  const sess = st0.sessions[0];
  sess.messages.push({
    id: 'e2e-pasted-msg', role: 'user', createdAt: now,
    content: [{ type: 'text', text: '粘贴的新图（引用）' }, { type: 'image_url', blobRef: migratedRef, name: 'paste.png' }],
  });
  sess.messages.push({
    id: 'e2e-big-msg', role: 'user', createdAt: now + 1,
    content: [{ type: 'image_url', blobRef: bigRef, name: 'big.png' }],
  });
  sess.updatedAt = now + 1;
  report.onlyImageTitle = typeof makeTitle === 'function'
    ? makeTitle({ role: 'user', content: [{ type: 'image_url', blobRef: migratedRef }] }) : null;
  st0.sessions.push({
    id: 'e2e-only-img', title: report.onlyImageTitle || '?', createdAt: 1, updatedAt: 1, // 故意更旧 → 不抢活跃会话
    messages: [{ id: 'oi1', role: 'user', createdAt: 1, content: [{ type: 'image_url', blobRef: migratedRef, name: 'paste.png' }] }],
  });
  await window.api.saveSessions(st0.sessions);
  await sleep(300);
  const st2 = await window.api.getState();
  report.getStateNoImageDataUrlAfterSave = structuredCount(st2) === 0;
  return report;
})()
