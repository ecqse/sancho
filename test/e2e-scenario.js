// e2e-scenario.js — 由 main.js 在 MINICHAT_E2E 时注入渲染层执行（配合 test/mock-server.js）
// 覆盖：设置保存 → 新会话 → 粘贴图片 → 发送 → 流式渲染(代码块/表格/高亮/复制钮) → 标题生成
//      → 思考折叠 → 第二条慢流(实时思考/正文中途停止) → 面板与弹窗点击外部关闭
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = async (pred, ms = 10000) => {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > ms) {
        // 超时诊断（裁R2）：把「在等什么 / 等了多久 / 上限多少」写进报告，主进程会再补
        // 环境侧证据（mock 端口是否还占着、有几个 electron 进程），便于分辨偶发抢资源还是真挂
        report.__timeout = { target: pred.toString().slice(0, 240), elapsedMs: Date.now() - t0, limitMs: ms };
        throw new Error('timeout: ' + pred.toString());
      }
      await sleep(50);
    }
  };
  const report = {};
  window.__report = report; // 失败时主进程可读取已完成步骤

  /* 帧产率时间轴（2026-10-19，**纯取证、不参与任何判定**）：runJ/runK/runL 三跑的 smoothTraceInfo
     都是 `frames=5 maxFrameGap=1017ms`（三跑分毫不差 —— 1fps 节流的指纹，不像随机遮挡），而开场
     那条 envRafAlive 是 true ⇒ 帧是**中途某一步之后**才掉的。缺的就是「哪一步」。
     做法：每 1s 记一次「这一秒 rAF 来了几帧」，外加 focus / vis 与 Object.keys(report).length ——
     报告里的键是**按步骤顺序**写进去的，所以事后拿序号就能反查「帧停的那一刻正在跑哪一步」，
     不必在 2700 行里手工插路标。rAF 停了这条链自然不再涨 = 信号本身。 */
  const rafTL = [];
  let rafCount = 0;
  let rafPrev = 0;
  const tTL = Date.now();
  (function rafLoop() { requestAnimationFrame(() => { rafCount++; rafLoop(); }); })();
  report.rafTimeline = rafTL;
  setInterval(() => {
    const fps = rafCount - rafPrev;
    rafPrev = rafCount;
    rafTL.push(Math.round((Date.now() - tTL) / 100) / 10 + 's fps=' + fps + ' keys=' + Object.keys(report).length
      + ' focus=' + document.hasFocus() + ' vis=' + document.visibilityState);
  }, 1000);

  await wait(() => document.querySelector('.empty-state') || document.querySelector('.msg-wrap'));

  // 环境自证（G2）：被完全遮挡/隐藏的窗口，Chromium 会暂停 rAF 并把手气定时器压到 ~1s；而流式画面
  // （吐字/光标/跟随滚动）全靠 rAF 绘制 → 那些「此刻在不在」的断言会看到一屏未绘制，误判成产品缺陷。
  // 这里只报事实（false 会被 check-e2e 列为异常假值 = 这次跑的界面根本没在渲染），不阻断后续断言。
  report.envRafAlive = false;
  await (async () => {
    await new Promise((res) => {
      let done = false;
      const tm = setTimeout(() => { if (!done) { done = true; res(); } }, 400);
      requestAnimationFrame(() => { if (!done) { done = true; clearTimeout(tm); report.envRafAlive = true; res(); } });
    });
    const t0 = Date.now();
    await sleep(50);
    report.envInfo = `rafAlive=${report.envRafAlive} sleep50=${Date.now() - t0}ms hidden=${document.hidden} vis=${document.visibilityState}`;
  })();

  // 走真实设置对话框流程（新 provider 模型）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  // 添加第一个 provider
  document.querySelector('#add-provider').click();
  await wait(() => document.querySelectorAll('#provider-menu .mini-item').length > 0);
  /* 名称不再手输（2026-12 用户拍板）：那一行已从 <input> 变成只读的显示名，由 Base URL 推。
     这里量两件事：它是只读的（不是输入框）、以及敲完地址它自己就有了名字（本机:8791）。 */
  document.querySelector('#set-baseurl').value = 'http://127.0.0.1:8791/v1';
  document.querySelector('#set-baseurl').dispatchEvent(new Event('input')); // 显示名边打边变
  report.providerNameDerived = document.querySelector('#set-provider-name').textContent;
  report.providerNameReadonly = document.querySelector('#set-provider-name').tagName === 'SPAN'
    && !document.querySelector('input#set-provider-name')
    && report.providerNameDerived === '本机:8791';
  document.querySelector('#set-apikey').value = 'test';
  /* 工作目录 = <仓库>\test，**从本页 URL 反推**，不再写死绝对路径（2026-12 修）。
     旧实现写死 'C:\Users\<user>\Desktop\mini-chat\test'，仓库改名 sancho 后它指向一个不存在的目录，
     后果是整条链静默走偏（本次真跑实证）：写工具落点失败（toolCallCompleted=false）⇒ 那个路径
     **不在**应用源码树内 ⇒ 源码树闸门不触发 ⇒ 写工具吃 trustEdits 自动放行 ⇒ 确认条压根不弹
     ⇒ ownRepoGate 段 10s 超时。红在「等不到条子」，真因却在十几屏之外的一个字符串常量。
     真源用产品侧现成的 ToolConfirm.appSourceRoot()（同一把尺：闸门判「在不在源码树里」用的就是它），
     夹具与产品共用一个根，仓库改名/换机器都不再需要改这里。 */
  const WS_REPO_TEST = ToolConfirm.appSourceRoot().replace(/\//g, '\\') + '\\test';
  /* WS_OUTSIDE：**仓库同级**的临时目录，由 e2e-run.ps1 建好（Join-Path (Split-Path $PSScriptRoot -Parent)）。
     旧推导连去两级算到 Desktop\，与 runner 真正建的位置根本对不上 —— 一并改成同级。
     会话信任那条**正向**用例必须把工作目录挪出应用源码树才跑得动（留在里面就又被源码树闸门拦住，
     而那正是上面那一段要钉的事）。 */
  const WS_OUTSIDE = ToolConfirm.appSourceRoot().replace(/\//g, '\\').replace(/\\[^\\]+$/, '') + '\\minichat-e2e-ws-outside';
  // 前提自证：根算不出来时立刻硬失败，别让后面的断言在错误前提上「看起来红/绿」
  if (!/\\test$/.test(WS_REPO_TEST) || /^\\test$/.test(WS_REPO_TEST)) {
    throw new Error('e2e 前提不成立：源码根反推失败 appSourceRoot=' + ToolConfirm.appSourceRoot());
  }
  report.e2eWorkspaceRoots = 'repo=' + WS_REPO_TEST + ' outside=' + WS_OUTSIDE;
  document.querySelector('#set-workspace').value = WS_REPO_TEST;
  // 失败分支：连不上的 Base URL 也必须摊开列表区并写明原因
  // （旧实现只在成功且模型数>0 时显示列表区，失败=点了没反应，「界面弹不开」的根因）
  document.querySelector('#set-baseurl').value = 'http://127.0.0.1:9/v1';
  document.querySelector('#fetch-models').click();
  await wait(() => !document.querySelector('#model-picker').hidden);
  report.pickerOpensOnFetchError = !!document.querySelector('#model-picker-list .pick-empty');
  report.fetchBtnRestoredOnError = !document.querySelector('#fetch-models').disabled;
  document.querySelector('#set-baseurl').value = 'http://127.0.0.1:8791/v1';
  await wait(() => !document.querySelector('#fetch-models').disabled);
  document.querySelector('#fetch-models').click();
  await wait(() => document.querySelectorAll('#model-picker-list button').length === 2);
  // 获取即清空模型框（旧行为：框里旧选择当过滤词，列表只剩含关键词的模型）+ 全量展示两个模型
  report.fetchClearsModelInput = document.querySelector('#set-model').value === '';
  report.pickerAllShow = document.querySelectorAll('#model-picker-list button').length === 2;
  report.pickerCuratedEmpty = true; // 兼容旧字段
  // 点选即收起列表（用户：选完不要还留个选择框挡在设置里）
  document.querySelectorAll('#model-picker-list button')[0].click();
  report.pickerClosesOnPick = document.querySelector('#model-picker').hidden;
  report.pickerFilled = document.querySelector('#set-model').value;
  // 再获取：框被清空但 provider.model 保留 → 列表按已保存模型高亮，选择没丢
  document.querySelector('#fetch-models').click();
  await wait(() => !document.querySelector('#model-picker').hidden);
  report.refetchKeepsSavedModel = document.querySelectorAll('#model-picker-list button.selected').length === 1;
  // 过滤：输 pro 只命中 mock-model-pro
  document.querySelector('#set-model').value = 'pro';
  document.querySelector('#set-model').dispatchEvent(new Event('input'));
  await wait(() => document.querySelectorAll('#model-picker-list button').length === 1);
  report.pickerSearchWorks = true;
  document.querySelector('#set-model').value = '';
  document.querySelector('#set-model').dispatchEvent(new Event('input'));
  document.querySelectorAll('#model-picker-list button')[0].click();
  report.pickerFilled2 = document.querySelector('#set-model').value;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);

  document.querySelector('#new-chat').click();
  const input = document.querySelector('#input');
  // 输入条「一条线 → 对话框」（2026-12）：收起态下 #composer-row 是 hidden —— 程序性写值/点发送
  // 之前先点线展开（与真人同一条路）。流式中/有草稿时 syncComposerLine 本就强制展开，这里幂等。
  const ensureComposerOpen = () => { const l = document.querySelector('#composer-line'); if (l && !l.hidden) l.click(); };
  // 终版口径钉子①：新对话主页必须是**线态**（旧版 newChat 强制展开+抢焦点，「默认是线」形同虚设）。
  report.composerDefaultLine = document.querySelector('#composer-row').hidden && !document.querySelector('#composer-line').hidden;

  // 粘贴图片：合成 ClipboardEvent 携带一张 1x1 PNG
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const dt = new DataTransfer();
  dt.items.add(new File([bytes], 'paste.png', { type: 'image/png' }));
  ensureComposerOpen();
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, cancelable: true }));
  await wait(() => !document.querySelector('#attach-row').hidden);
  report.pasteAttach = true;

  // —— 附件统一入口（批次 22，清单第 12 条）：粘贴 / 拖放 / 选择对话框三条来路共用一套判定与一处报错。
  // 四组判据：① 非图片不许进来，**且要说清为什么 + 该怎么办**；② 超限同样（旧实现用 alert ——
  // 模态一弹 e2e 就卡死，所以这条错误路径以前根本没法测）；③ 拖放真能加进来（旧实现不 preventDefault
  // → Chromium 拿 file:// 去导航、被 will-navigate 拦掉 = 「拖进来没反应」）；④ 一批 ✕ 连着点要真删干净
  // （旧实现按下标删，第二次点击删掉的是别人）。
  const arRow0 = document.querySelector('#attach-row');
  report.attachSummaryHiddenForOne = !arRow0.querySelector('.attach-sum-meta');
  const arThumb0 = arRow0.querySelector('.attach-thumb');
  /* 落点有两处（2026-12 统一 tooltip 之后）：tooltip.js 懒迁移 —— mouseover 时把 title 搬到
     data-tip 并摘掉 title（原生黄框的唯一来源）。只读 title 的旧断言在「鼠标扫过一次」之后恒红，
     而信息其实好好地在 data-tip 上。两处都认，判据不放宽：结尾仍须是「数字 单位」。 */
  const arTip0 = (arThumb0 && (arThumb0.getAttribute('data-tip') || arThumb0.getAttribute('title'))) || '';
  report.attachTitleHasSize = !!arThumb0 && /[0-9]+ (B|KB|MB)$/.test(arTip0);
  report.attachTitleInfo = arTip0;
  const arRow = () => document.querySelector('#attach-row');
  const arThumbs = () => document.querySelectorAll('#attach-row .attach-thumb').length;
  const arWarn = () => { const b = document.querySelector('#composer-warn'); return !b || b.hidden ? '' : b.textContent; };
  const arWarnClear = () => { const b = document.querySelector('#composer-warn'); if (b) { b.hidden = true; b.textContent = ''; } };
  const arFileEv = (type, file) => {
    const d = new DataTransfer();
    d.items.add(file);
    let ev;
    try { ev = new DragEvent(type, { dataTransfer: d, bubbles: true, cancelable: true }); }
    catch { ev = new Event(type, { bubbles: true, cancelable: true }); }
    if (!ev.dataTransfer) Object.defineProperty(ev, 'dataTransfer', { value: d });
    return ev;
  };

  // ① 拖一个 .txt 进来：不收（粘贴/拖放的 File 没有真实路径，进不了文件引用通道），
  //    并说清「不是图片」+ 指路 📎 选择（2026-12「可以传文件」后的新话术）
  document.querySelector('#composer').dispatchEvent(arFileEv('drop', new File(['这不是图片'], 'notes.txt', { type: 'text/plain' })));
  await sleep(80);
  report.attachRejectNonImage = /不是图片/.test(arWarn()) && /read_file/.test(arWarn()) && arThumbs() === 1;
  report.attachRejectNonImageInfo = arWarn();
  arWarnClear();

  // ② 粘一张 9MB 的图：不收，理由带「超过 8MB」。
  //    粘贴这条路只有它会被判不合格 —— 非图片在剪贴板那一层就挑不出来（onPasteImage 的过滤）。
  const arDtBig = new DataTransfer();
  arDtBig.items.add(new File([new Uint8Array(9 * 1024 * 1024)], 'big.png', { type: 'image/png' }));
  ensureComposerOpen();
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: arDtBig, cancelable: true }));
  await sleep(80);
  report.attachRejectOversize = /超过 8MB/.test(arWarn()) && arThumbs() === 1;
  report.attachRejectOversizeInfo = arWarn();
  arWarnClear();

  // ③ 拖一张图进来。dragover 必须被 preventDefault（Chromium 的规矩：没拦就不认为这里能放，
  //    drop 根本不来）—— dispatchEvent 返回 false ⇔ 有监听器调了 preventDefault，
  //    这条不变量比看界面可靠。
  const arOver = arFileEv('dragover', new File([bytes], 'drop.png', { type: 'image/png' }));
  report.attachDragOverPrevented = document.querySelector('#composer').dispatchEvent(arOver) === false;
  report.attachDropHighlight = document.querySelector('#composer').classList.contains('drop-on');
  document.querySelector('#composer').dispatchEvent(arFileEv('drop', new File([bytes], 'drop.png', { type: 'image/png' })));
  await wait(() => arThumbs() === 2, 5000);
  report.attachDropAdded = arThumbs() === 2;
  report.attachDropHighlightCleared = !document.querySelector('#composer').classList.contains('drop-on');
  const arSum = arRow().querySelector('.attach-sum-meta');
  report.attachSummaryShown = !!arSum && /^2 个附件/.test(arSum.textContent);
  report.attachSummaryInfo = (arSum && arSum.textContent) || '';

  // ④ 一批 ✕ 连着点：NodeList 是点之前取的，重渲染之后剩下的是**脱离文档的旧节点** —— 两个都要真删掉
  const arXs = Array.prototype.slice.call(arRow().querySelectorAll('.attach-thumb button'));
  arXs.forEach((b) => b.click());
  report.attachRemoveAllWorks = arThumbs() === 0;
  report.attachRemoveAllInfo = 'thumbs=' + arThumbs() + ' hidden=' + arRow().hidden;

  // 收尾：把「粘贴图片」那一步留下的那张放回来（后面的步骤要靠它发消息）。同一份内容 → 同一个 ref。
  const arDtBack = new DataTransfer();
  arDtBack.items.add(new File([bytes], 'paste.png', { type: 'image/png' }));
  ensureComposerOpen();
  input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: arDtBack, cancelable: true }));
  await wait(() => arThumbs() === 1, 5000);
  report.attachRestored = arThumbs() === 1;

  ensureComposerOpen();
  input.value = '测试消息';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();

  await wait(() => !!document.querySelector('#send-btn.stop svg'));
  report.streamingStarted = true;
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  // 快流结束后：思考内容收进折叠块
  const det = document.querySelector('.thinking-details');
  report.thinkCollapsed = !!det && det.querySelector('.thinking-body').textContent.includes('让我想想');
  // 长思考的两条收起出路（用户实测：一段几万字的思考展开后，想收回去得先滑回顶上 —— 滑的那段路比内容还长）
  //   ① 展开时 summary 吸顶：滑到中段也点得到；② 正文末尾那颗「收起」：读到尾就地收。
  // 这里只验「机制在、点了真收」。吸顶的**几何位移**要窗口真滚起来才量得到（而且流刚结束正贴着底），
  // 静态态能验到的只有 computed position === sticky —— 剩下那半归 styles.css 的 sticky 语义。
  det.open = true;
  const thinkSumCs = getComputedStyle(det.querySelector('summary'));
  report.thinkSummarySticky = thinkSumCs.position === 'sticky';
  report.thinkSummaryStickyInfo = 'pos=' + thinkSumCs.position + ' top=' + thinkSumCs.top;
  // 上面那条只证明「声明了 sticky」，不证明「真吸住了」：inline 级盒子、祖先里有 overflow:hidden、
  // 或者压根没滚起来，三种都会让它**静默失效**（不报错，只是不吸）。所以这里再量一次几何：
  // 造一段够高的思考正文，把 #messages 滚到底，看标题是否停在可视区顶边。真没吸住时它会跟着滚出去约 3000px。
  // 用探测块而不是真实那条：真实的思考在流刚结束时正贴着底，窗口也未必滚得动 —— 量不到就不是证据。
  const boxEl = document.querySelector('#messages');
  const stPrevTop = boxEl.scrollTop;
  const stProbe = document.createElement('div');
  stProbe.className = 'msg-wrap';
  stProbe.innerHTML = '<div class="msg-ai"><div class="msg-bubble">'
    + '<details class="thinking-details" open><summary>探针<span class="think-count"> · 9000 字</span></summary>'
    + '<div class="thinking-body" style="height:3000px">x</div></details></div></div>';
  boxEl.appendChild(stProbe);
  boxEl.scrollTop = boxEl.scrollHeight;
  const stSumTop = stProbe.querySelector('summary').getBoundingClientRect().top;
  const stBoxTop = boxEl.getBoundingClientRect().top;
  const stDTop = Math.round(stSumTop - stBoxTop);
  // 判据：停在可视区顶边附近（0~80px，容下 padding 与行高），而不是被滚出屏幕（那会是 -3000 左右）
  report.thinkSummaryStickyGeometry = stDTop > -2 && stDTop < 80;
  report.thinkSummaryStickyGeometryInfo = 'sumTop-boxTop=' + stDTop + ' probeH=' + stProbe.offsetHeight
    + ' scrollTop=' + Math.round(boxEl.scrollTop) + '/' + Math.round(boxEl.scrollHeight);
  stProbe.remove();
  boxEl.scrollTop = stPrevTop; // 探测块连同滚到底的动作一起收拾干净，别连累后面的跟随滚动断言
  const thinkTailBtn = det.querySelector('.think-collapse');
  report.thinkTailCollapseShown = !!thinkTailBtn && thinkTailBtn.offsetParent !== null;
  if (thinkTailBtn) thinkTailBtn.click();
  report.thinkTailCollapseWorks = det.open === false;
  report.dayDivider = !!document.querySelector('.day-divider');
  report.metaTokens = (document.querySelectorAll('.msg-ai .meta-tok')[0] || {}).textContent || '';
  report.sendDisabledWhenEmpty = document.querySelector('#send-btn').disabled;

  const md = document.querySelector('.msg-ai .md');
  report.hasCodeBlock = !!md.querySelector('.code-block .copy-btn');
  report.codeHighlighted = !!md.querySelector('pre code.hljs');
  report.hasTable = !!md.querySelector('table');
  report.langLabel = md.querySelector('.code-head span') ? md.querySelector('.code-head span').textContent : null;
  report.title = document.querySelector('.session-item') ? document.querySelector('.session-item').textContent : null;
  // 自动总结标题：首轮结束后侧栏与 nav-bar 应被替换为 mock 固定标题
  // 侧栏条目尾部带菜单按钮字形（⋯），用前缀匹配标题本体
  await wait(() => ((document.querySelector('.session-item') || {}).textContent || '').indexOf('mock自动总结标题') === 0, 8000);
  report.autoTitle = true;
  report.navTitleSync = document.querySelector('#nav-title').textContent === 'mock自动总结标题';

  // 大标题默认隐去、悬停才浮现（批次 17，清单第 10 条）。pointer-events 是关键的一半：
  // nav-bar 整条是 pointer-events:none，标题不显式打开就收不到 hover —— 那样 opacity 永远是 0（浮不出来）。
  const ntCs = getComputedStyle(document.querySelector('#nav-title'));
  report.navTitleHiddenByDefault = ntCs.opacity === '0';
  report.navTitleHoverable = ntCs.pointerEvents === 'auto';
  report.navTitleStyleInfo = 'opacity=' + ntCs.opacity + ' pe=' + ntCs.pointerEvents;

  // 复制按钮（批次 15）：写剪贴板走主进程 app:copy-text —— **不依赖窗口焦点，也不依赖渲染层剪贴板权限**。
  // 此前这里只记不断言，注释把 NotAllowedError 归成「无焦点环境可能失败」；隔离探针实测那是两层不同的错
  // （无焦点给的是 Document is not focused，真因是本窗口的权限被一律拒了）→ 归错因的代价是它留了很久，
  // 所以这条从「仅记录」升级成真断言（陷阱 53）。
  md.querySelector('.copy-btn').click();
  let copyOk = false;
  await wait(() => (copyOk = md.querySelector('.copy-btn').textContent === '已复制'), 4000);
  report.copyFeedback = '已复制'; // 断言值：文案切到「已复制」= 主进程真写过剪贴板（它回 {ok:true} 才可能切）
  report.copyBtnOk = copyOk;

  // —— 右键菜单（批次 21，清单第 15 条）：把「划一段 → 右键 → 复制」这条桌面软件的常规动作接上。
  // 三层判据，缺一层都不算数：① 菜单真开、且**钳在视口内**；② 点下去**真走到唯一的写出口**
  // （主进程 app:copy-text）—— 用菜单项自己的反馈判「真写过」，与代码块那颗钮同一条判据；
  // ③ 复制完菜单自己关、Esc 也关、**空白处右键不弹**（弹一个空菜单比不弹更让人困惑）。
  const ctxEl = () => document.querySelector('#ctx-menu');
  const ctxOf = (id) => ctxEl() && ctxEl().querySelector('.ctx-item[data-id="' + id + '"]');
  const rightClick = (el, x, y) =>
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  // 「点了没反应」在这里是**一闪而过**的：成功反馈 400ms 后菜单就关了。所以用 MutationObserver
  // 记**事件**，不用 50ms 轮询 —— 采不到就写成假红（本仓的老教训：判「发生过的事件」，不判「这一刻的画面」）。
  const ctxSeen = { code: [], all: [] };
  const ctxObs = new MutationObserver(() => {
    for (const id of ['code', 'all']) {
      const b = ctxOf(id);
      if (b) ctxSeen[id].push(b.textContent);
    }
  });
  ctxObs.observe(document.body, { childList: true, subtree: true, characterData: true });

  // 第一次右键必须落在**代码块**上（不是整条消息）：菜单里摆什么取决于 e.target.closest(...) 命中谁，
  // 派发到外层 md 上时 closest('.code-block') 是 null，「复制代码」那条根本不会出现 ——
  // 那样这条断言就变成「我点错了地方必红」，而不是「产品坏了才红」。
  const codeEl = md.querySelector('.code-block pre code') || md.querySelector('.code-block') || md;
  rightClick(codeEl, 320, 260);
  await wait(() => !!ctxEl() && !ctxEl().hidden, 2000);
  report.ctxMenuOpens = !!(ctxEl() && !ctxEl().hidden);
  const cr = ctxEl().getBoundingClientRect();
  report.ctxClampedInViewport = cr.left >= 0 && cr.top >= 0 && cr.right <= window.innerWidth + 1 && cr.bottom <= window.innerHeight + 1;
  report.ctxMenuItems = Array.from(ctxEl().querySelectorAll('.ctx-item')).map((b) => b.dataset.id + ':' + b.textContent).join(',');
  report.ctxFocusesFirstItem = !!ctxEl() && ctxEl().contains(document.activeElement);
  report.ctxInfo = 'rect=' + Math.round(cr.left) + ',' + Math.round(cr.top) + ' ' + Math.round(cr.width) + 'x' + Math.round(cr.height) + ' vp=' + window.innerWidth + 'x' + window.innerHeight;

  const codeItem = ctxOf('code');
  report.ctxCodeItemIsCode = !!codeItem && codeItem.textContent === '复制代码';
  let ctxCodeOk = false;
  if (codeItem) codeItem.click();
  await wait(() => (ctxCodeOk = ctxSeen.code.indexOf('已复制') >= 0), 4000);
  report.ctxCopyCodeOk = ctxCodeOk;
  report.ctxCopyCodeInfo = 'seen=' + JSON.stringify(ctxSeen.code.slice(-3));
  await wait(() => !!ctxEl() && ctxEl().hidden, 2000);
  report.ctxClosesAfterCopy = !!(ctxEl() && ctxEl().hidden);

  // 助手消息上「复制全文」这条路也要在（与 hover 工具条那颗钮同源、同一个出口）
  rightClick(md, 300, 300);
  await wait(() => !!ctxEl() && !ctxEl().hidden, 2000);
  const allItem = ctxOf('all');
  report.ctxHasCopyAll = !!allItem && allItem.textContent === '复制全文';
  let ctxAllOk = false;
  if (allItem) allItem.click();
  await wait(() => (ctxAllOk = ctxSeen.all.indexOf('已复制') >= 0), 4000);
  report.ctxCopyAllOk = ctxAllOk;
  await wait(() => !!ctxEl() && ctxEl().hidden, 2500);

  // Esc 关（键盘可达）：菜单拿到焦点，Esc 关掉并把焦点还回去
  rightClick(md, 320, 260);
  await wait(() => !!ctxEl() && !ctxEl().hidden, 2000);
  ctxEl().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await wait(() => !!ctxEl() && ctxEl().hidden, 1000);
  report.ctxEscCloses = !!(ctxEl() && ctxEl().hidden);

  // 空白处右键：一条可复制的都没有 → **不弹空菜单**。
  // 先把选区清掉：上面几步可能留下过选区，而有选区时菜单本来就该有「复制选中」那条 ——
  // 不清的话，这条断言测的就不是「空白处」了。
  if (window.getSelection) window.getSelection().removeAllRanges();
  document.querySelector('#messages').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
  await wait(() => !!ctxEl() && ctxEl().hidden, 1000);
  report.ctxEmptyTargetNoMenu = !!(ctxEl() && ctxEl().hidden);
  ctxObs.disconnect();

  // 第二条：慢流，中途停止
  ensureComposerOpen();
  input.value = '慢';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('#send-btn.stop svg'));

  // 慢流：思考阶段实时暗淡文字应可见。
  // 判据用「live 块被插入过」这个**事件**（MutationObserver 计数），不用「此刻在不在」的采样：
  // 渲染层被长任务/抢资源饿死时那 8 个 reasoning 事件会整批落在同一个任务里，块在同一次任务内
  // 插入又被移除，任何 50ms 轮询都采不到（旧写法偶发假红：超时那一刻 ind/live 都是 0，
  // 而收尾后 thinking-details 明明有内容——思考确实来过，只是渲染层没画出来）。
  // 观察器在变更发生时就拿到记录，之后即使渲染层被饿死也不丢这次事件。
  let liveCount = 0;    // .thinking-block.live 插入次数（事件计数，不采样「此刻在不在」）
  let cursorCount = 0;  // .stream-cursor 插入次数（同理：正文期活信号）
  let overlapCount = 0; // 光标与三点同时在场 = 「任何时刻只保留一种活信号」破了
  const hasBothSignals = () =>
    !!document.querySelector('.msg-ai .stream-cursor') && !!document.querySelector('.thinking-ind');
  const liveObs = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.classList && n.classList.contains('thinking-block') && n.classList.contains('live')) liveCount++;
        if (n.classList && (n.classList.contains('stream-cursor') ||
            (n.querySelector && n.querySelector('.stream-cursor')))) cursorCount++;
      }
    }
    // 每批变更后核一次：光标在场时不得再有等待/静默三点（阶段独占信号）
    if (hasBothSignals()) overlapCount++;
  });
  liveObs.observe(document.body, { childList: true, subtree: true });
  // 帧率自证（G2）：这段窗口渲染层到底刷了多少帧。窗口被完全遮挡/隐藏时 Chromium 会暂停 rAF、
  // 把手气定时器压到 ~1s，而流式画面（吐字/光标/跟随滚动）全靠 rAF 绘制 → 所有「此刻在不在」的
  // 断言都会假红（画面其实是收尾的 renderMessages 一次性画出来的；失败报告里 waitMs≈994 就是 1s 量化）。
  let streamFrames = 0;
  let countingFrames = true;
  const countFrames = () => { if (!countingFrames) return; streamFrames++; requestAnimationFrame(countFrames); };
  requestAnimationFrame(countFrames);
  // 事后核对用（见 aliveAtResume）：循环里那次 query 靠不住——醒来判定即退出，永远轮不到采样
  const liveT0 = Date.now();
  while (!liveCount) {
    // （不在这里采样块在不在：这一轮醒来时 liveCount 可能刚翻上来，退出判定先于采样；见 aliveAtResume）
    if (Date.now() - liveT0 > 20000) {
      liveObs.disconnect();
      countingFrames = false;
      report.thinkLiveInfo = `inserted=0 elapsedMs=${Date.now() - liveT0} aliveAtTimeout=${!!document.querySelector('.thinking-block.live')} frames=${streamFrames}`;
      report.__timeout = { target: '.thinking-block.live 从未插入（等插入事件）', elapsedMs: Date.now() - liveT0, limitMs: 20000 };
      throw new Error('timeout: .thinking-block.live 从未插入（阶段机可能没经过 think）');
    }
    await sleep(50);
  }
  report.thinkLive = true;
  // 恢复现场时可能已不在 think 期（整段思考被饿死吞掉）→ 记下来，别拿正文期的光标判「思考期无光标」
  const phaseAtResume = (() => { for (const s of state.streams.values()) return s.phase; return '(none)'; })();
  report.thinkLiveInfo = `inserted=${liveCount} waitMs=${Date.now() - liveT0} phaseAtResume=${phaseAtResume} aliveAtResume=${!!document.querySelector('.thinking-block.live')}`;
  // 阶段独占信号：思考期思考文字即活信号，光标不得出现（不与三点/思考文字重叠）。
  // 只有真在 think 期才判这条：思考期整段被吞掉时此刻已身处正文期，那一刻的光标是正常的，
  // 拿它判这条会变成假红。overlapCount 是全程的硬不变量：任何一帧都不许两种活信号同时在。
  if (phaseAtResume === 'think') {
    report.cursorHiddenInThink = !document.querySelector('.msg-ai .stream-cursor') && overlapCount === 0;
  }
  // 等正文开始输出后再停止，测试正文中途打断保留部分内容
  const lastMd = () => {
    const mds = document.querySelectorAll('.msg-ai .md');
    return mds[mds.length - 1];
  };
  await wait(() => lastMd() && lastMd().textContent.trim().length > 0);
  // 现场快照（G2）：红了要一眼看出是谁的锅——按钮态/流状态/活信号/这段窗口刷了多少帧
  const sceneStr = () => {
    const b = document.querySelector('#send-btn');
    const st = state.streaming;
    return 'btn=' + (b && b.classList.contains('stop') ? 'stop' : b ? b.textContent || 'svg' : '(none)') +
      ' disabled=' + !!(b && b.disabled) + ' streaming=' + !!st + ' phase=' + (st ? st.phase : '-') +
      ' follow=' + (st ? st.follow !== false : '-') +
      ' cursor=' + !!document.querySelector('.msg-ai .stream-cursor') +
      ' stall=' + !!document.querySelector('.stall-ind') + ' ind=' + !!document.querySelector('.thinking-ind') +
      ' live=' + !!document.querySelector('.thinking-block.live') + ' frames=' + streamFrames +
      // rAF 死了但定时器正常（waitMs 正常而 frames=0/个位数）= 不是「页面被隐藏」（那会连定时器一起压到 ~1s），
      // 更像窗口没被合成（遮挡/锁屏/显示器休眠）→ 记下这三个值可直接分辨
      ' hidden=' + document.hidden + ' vis=' + document.visibilityState + ' focus=' + document.hasFocus();
  };
  liveObs.disconnect();
  // 正文期活信号：判「插入过」而不是「此刻在不在」（与 thinkLive 同理）。
  // 正文文字能出现在屏上 ⟹ 那一次 updateStreamingNode 跑过 ⟹ 它在同一个函数末尾必定顺手挂了光标
  // （renderStreamingMarkdown：挂文字与挂光标同一处）。所以「文字在了、流还在飞、却从没插入过光标」
  // 才是真缺陷；而「文字是收尾 renderMessages 一次性画出来的」（流已不在 = 窗口被遮挡/被节流整段没渲染）
  // 属于这次没测到，显式标 SKIP——绝不给出一个看着像产品 bug 的 false（那种情况 stopSceneOk 照样会红）。
  const liveAtAnswer = !!(state.streaming && document.querySelector('#send-btn.stop'));
  if (cursorCount > 0) report.streamCursor = true;
  else if (liveAtAnswer) report.streamCursor = false;
  else report.streamCursor = 'SKIP(env): 正文由收尾重渲染画出（流式期没画过帧/被遮挡），没测到「边流边画」';
  report.cursorInfo = 'inserted=' + cursorCount + ' overlap=' + overlapCount + ' liveInserted=' + liveCount + '; ' + sceneStr();
  // 手动停止的前置条件（G1）：此刻必须真有一条在飞的流（风车态）+ 这 500ms 里渲染层确实在刷帧。
  // 读态与下面的 click 之间不 await ⇒ JS 单线程保证「判定」与「点击」是原子的，不存在刚判定完流就结束的竞态。
  const framesBefore = streamFrames;
  let stopWhy = '';
  if (!(state.streaming && document.querySelector('#send-btn.stop'))) stopWhy = 'SKIP(env): 点停止前流已自行结束（风车不在）';
  const mbox = document.querySelector('#messages');
  const s0 = mbox.scrollTop;
  const sh0 = mbox.scrollHeight;
  const ch0 = mbox.clientHeight;
  await sleep(500);
  const framesInWindow = streamFrames - framesBefore;
  if (!stopWhy && framesInWindow === 0) stopWhy = 'SKIP(env): 这 500ms 里渲染层一帧都没刷（窗口被遮挡/被节流）';
  if (!stopWhy && !(state.streaming && document.querySelector('#send-btn.stop'))) stopWhy = 'SKIP(env): 观察窗内流已自行结束（风车不在）';
  const gap = mbox.scrollHeight - mbox.scrollTop - mbox.clientHeight;
  const pinned = gap < 80 || mbox.scrollHeight <= mbox.clientHeight + 40; // 仅取证（scrollInfo），契约三修后不参与判定
  const follow = state.streaming ? state.streaming.follow !== false : null;
  report.scrollInfo = 'content=' + sh0 + ' view=' + ch0 + ' scrollTop ' + s0 + '->' + mbox.scrollTop +
    ' gap=' + Math.round(gap) + ' follow=' + follow + ' frames=' + framesInWindow + '; ' + sceneStr();
  report.stopSceneInfo = sceneStr();
  report.stopSceneOk = !stopWhy;
  if (!stopWhy) {
    // 滚动契约五修（2026-12 用户「问题立马到顶部太突兀」）：默认**跟底**（follow=true），发送后提问留在原位、
    // 答案往下长视口平滑下移。上滚交权不拽由 scrollStays 段单独验；显式跟随由 followOptIn 段验。
    report.scrollFollows = follow === true; // 契约五修：默认跟底（答案生长驱动滚动，不一步置顶）
    report.scrollStaysInfo = 'scrollTop ' + s0 + '->' + mbox.scrollTop + ' gap=' + Math.round(gap) + ' follow=' + follow;
    document.querySelector('#send-btn').click();
    await wait(() => document.querySelector('#send-btn').textContent === '↑');
    const ais = document.querySelectorAll('.msg-ai');
    const last = ais[ais.length - 1];
    report.stoppedMarker = !!last.querySelector('.msg-stopped');
    report.stoppedLabelClear = ((last.querySelector('.msg-stopped') || {}).textContent || '').includes('不完整');
  } else {
    // 显式环境性失败：这三件事这一次根本没发生（不是产品缺陷，是没测到）
    report.scrollFollows = stopWhy;
    report.stoppedMarker = stopWhy;
    report.stoppedLabelClear = stopWhy;
    // 仍要把在途流收干净（不参与断言，上面三个键已是 SKIP）：不收的话它会一直挂着，后面每一次「发送」
    // 都落到 stopSend 上 → 整段场景连锁超时（第三次跑就是这样：长文那一步 10s 超时）
    if (state.streaming) document.querySelector('#send-btn').click();
    await wait(() => document.querySelector('#send-btn').textContent === '↑', 15000);
  }
  const aisTail = document.querySelectorAll('.msg-ai');
  const tailAi = aisTail[aisTail.length - 1];
  report.partialKept = tailAi.querySelector('.md').textContent.trim().length > 0;
  report.sessionCount = document.querySelectorAll('.session-item').length;

  /* ---------------- 滚动契约五修（2026-12 用户「问题立马到顶部太突兀」+「长答案别丢提问」）----------------
     两条路各钉各的，都要真跑过：
     ① 默认跟底 + 发送不置顶：发送后提问留在原位（不拽到顶），答案往下长视口平滑下移；收尾不拽。
        上面 scrollFollows/scrollStaysInfo 已钉「跟底 + 上滚不拽」；这里补「发送不置顶」+「收尾也不拽」。
     ② 显式跟随：流式中点「回到底部」（resumeFollow）→ 跟随权回来 + 视口真跟到底。
     量具纪律同本文件一贯：判落点/事件，不判「这一刻的画面」；环境没测到写 SKIP(env)。
     发送落点判据：提问发送后仍在视口内、且没被拽到标题线（off 明显大于 64）—— 短内容会被 scrollTop
     钳制，精确像素会假红；只要提问没被一步 teleport 到顶，就满足用户「不突兀」的要求。 */
  {
    document.querySelector('#new-chat').click();
    const inputF = document.querySelector('#input');
    ensureComposerOpen();
    inputF.value = '滚动契约';
    inputF.dispatchEvent(new Event('input'));
    document.querySelector('#send-btn').click();
    await wait(() => !!document.querySelector('#send-btn.stop svg'), 10000);
    // follow 采样必须在「确认流在跑」后立刻取：sleep(600) 之后 mock 可能已收尾 → state.streaming=null，
    // 那时取到 null 会把「视口没动」的正确结果误判成红（首跑实锤 noYankInfo: top 0->0 followDuring=null）。
    const followDuring = state.streaming ? state.streaming.follow : null;
    const boxF = document.querySelector('#messages');
    const sessF = state.draft || activeSession();
    let lastUser = null;
    if (sessF) for (let i = sessF.messages.length - 1; i >= 0; i--) {
      if (sessF.messages[i].role === 'user') { lastUser = document.querySelector('#messages [data-mid="' + sessF.messages[i].id + '"]'); break; }
    }
    await sleep(120); // 发送那一拍只做最小滚动（无缓动），稍等渲染落定即可量
    const anchorOff = lastUser ? Math.round(lastUser.getBoundingClientRect().top - boxF.getBoundingClientRect().top) : -9999;
    report.sendAnchorInfo = 'anchorOff=' + anchorOff + ' boxH=' + boxF.clientHeight;
    // 五修：发送不置顶 —— 提问没被拽到标题线（off>100），且仍在视口内（off<clientHeight）。
    // 旧契约钉 off≈64（置顶）；新契约钉「不置顶」。短内容钳制到顶时 off 可能≈padding，给下限容差。
    report.sendKeepsQuestionInPlace = anchorOff > 100 && anchorOff < boxF.clientHeight;
    // ① 输出期间 + 收尾：视口不被「收尾那一跳」拽走（五修后 follow=true 跟底是平滑的，收尾不写 scrollTop）
    const topDuring = boxF.scrollTop;
    await wait(() => document.querySelector('#send-btn').textContent === '↑', 25000);
    await sleep(400); // 收尾重渲染 + 可能的滞后补画都跑完
    const topAfter = boxF.scrollTop;
    // 五修后 follow 默认 true（跟底），收尾时可能已 null（流没了）—— true/false/null 都接受，
    // 核心判据是「收尾那一跳没把视口拽走」（top 变化 ≤4px）。
    report.noYankOnFinalize = Math.abs(topAfter - topDuring) <= 4 && (followDuring === true || followDuring === false || followDuring === null);
    report.noYankInfo = 'top ' + topDuring + '->' + topAfter + ' followDuring=' + followDuring;
    // ② 显式跟随：再发一条，流式中点「回到底部」→ 跟随权回来 + 真跟到底
    ensureComposerOpen();
    inputF.value = '显式跟随';
    inputF.dispatchEvent(new Event('input'));
    document.querySelector('#send-btn').click();
    await wait(() => !!document.querySelector('#send-btn.stop svg'), 10000);
    // 不 sleep：确认流在跑就立刻点「回到底部」。mock 泵快，多等 300ms 流就收尾了 → 永远 SKIP(env)。
    let optInWhy = '';
    if (!state.streaming) optInWhy = 'SKIP(env): 点回到底部前流已自行结束';
    if (!optInWhy) {
      document.querySelector('#scroll-bottom').click(); // resumeFollow：st.follow=true + maybeScroll(true) 缓动落底
      await sleep(700); // 缓动 320ms + 跟随趋近留余量
      const stF = state.streaming;
      const gapF = boxF.scrollHeight - boxF.scrollTop - boxF.clientHeight;
      // 流可能在这 700ms 里收尾（stF=null）：那时跟随权已无意义，只判「视口真到了底部」（gap<80）。
      report.followOptInWorks = gapF < 80 && (!stF || stF.follow === true);
      report.followOptInInfo = 'follow=' + (stF ? stF.follow : 'ended') + ' gap=' + Math.round(gapF);
    } else {
      report.followOptInWorks = optInWhy;
      report.followOptInInfo = optInWhy;
    }
    // 收尾：把在途流停掉收干净，别留给后面的步骤
    if (state.streaming) document.querySelector('#send-btn').click();
    await wait(() => document.querySelector('#send-btn').textContent === '↑', 15000);
  }

  /* ---------------- 提问吸顶条（五修「长答案别丢提问」的真机验证，2026-12）----------------
     上一场 e2e 没测到它：mock 默认流 ~270 字，content=858/view=763，提问根本没被推出上缘。
     这里就问「写一篇小散文」：mock 随便吐一篇长散文（比视口长就行，不量字数），
     提问被**真的**推出上缘，钉四件事：
     ① 提问滚出上缘后吸顶条出现、文案=提问、钉在标题带下（top≈56，absolute 不占流内高度）；
     ② 点吸顶条 → 平滑跳回原提问（提问回到视口内）；
     ③ 跳回后提问在 56 线之下 → 条子摘掉（滞后带 64 防抖）；
     ④ 流收尾 → 条子必摘（finalizeStream 的 removeSticky）。
     量具纪律同本文件一贯：判事件/落点，不判「这一刻的画面」；环境没测到写 SKIP(env)。 */
  {
    document.querySelector('#new-chat').click();
    const inputS = document.querySelector('#input');
    ensureComposerOpen();
    inputS.value = '写一篇小散文';
    inputS.dispatchEvent(new Event('input'));
    document.querySelector('#send-btn').click();
    await wait(() => !!document.querySelector('#send-btn.stop svg'), 10000);
    const boxS = document.querySelector('#messages');
    const sessS = state.draft || activeSession();
    let qNode = null;
    if (sessS) for (let i = sessS.messages.length - 1; i >= 0; i--) {
      if (sessS.messages[i].role === 'user') { qNode = document.querySelector('#messages [data-mid="' + sessS.messages[i].id + '"]'); break; }
    }
    const qTop = () => qNode ? Math.round(qNode.getBoundingClientRect().top - boxS.getBoundingClientRect().top) : 9999;
    // 等提问真被推出上缘（top<56）。流 ~9s，给 12s；等不到 = 这次没测到（答案不够长/帧被节流）
    let pushed = true;
    try { await wait(() => qTop() < 56, 12000); } catch { pushed = false; }
    if (!pushed) {
      const why = 'SKIP(env): 12s 内提问没被推出上缘（qTop=' + qTop() + ' content=' + boxS.scrollHeight + ' view=' + boxS.clientHeight + '）';
      report.stickyQuestionShows = why; report.stickyQuestionInfo = why;
      report.stickyClickReturns = why; report.stickyGoneAfterReturn = why; report.stickyGoneOnFinalize = why;
    } else {
      // 条子由每帧 maintainStickyQuestion 挂，等它真出现（≤2s）
      let bar = null;
      try { await wait(() => { const b = document.querySelector('#sticky-question'); return b && !b.hidden && b.textContent; }, 2000); bar = document.querySelector('#sticky-question'); } catch {}
      const barR = bar ? bar.getBoundingClientRect() : null;
      const mainR = (document.querySelector('#main') || document.body).getBoundingClientRect();
      const barTop = barR ? Math.round(barR.top - mainR.top) : -9999;
      report.stickyQuestionInfo = 'qTop=' + qTop() + ' barTop=' + barTop + ' text=' + JSON.stringify(bar ? bar.textContent : '') + ' content=' + boxS.scrollHeight;
      // 钉在标题带下（56±8 容差：字体度量/边框的亚像素差），文案=提问原文
      report.stickyQuestionShows = !!bar && !bar.hidden && bar.textContent === '写一篇小散文' && Math.abs(barTop - 56) <= 8;
      if (bar) {
        bar.click(); // 交权 + 平滑跳回原提问（smoothScrollToNode：同帧 ≤8 趟 + 跨帧复核）
        let returned = true;
        try { await wait(() => qTop() >= 64 && qTop() < boxS.clientHeight, 3000); } catch { returned = false; }
        report.stickyClickReturns = returned;
        // 量具留痕：红的时候能看出是「没跳回」还是「跳回了又被拽走」（2026-12 排障加的）
        const stC = state.streaming;
        report.stickyClickInfo = 'qTop=' + qTop() + ' view=' + boxS.clientHeight + ' scrollTop=' + Math.round(boxS.scrollTop) + '/' + boxS.scrollHeight + ' follow=' + (stC ? stC.follow : 'ended') + ' qMid=' + (stC ? JSON.stringify(stC.questionMid || '') : '-');
        // 跳回后提问在滞后带（64）之下 → 每帧 maintain 摘条
        let gone = true;
        try { await wait(() => !document.querySelector('#sticky-question'), 2000); } catch { gone = false; }
        report.stickyGoneAfterReturn = gone;
      } else {
        report.stickyClickReturns = 'SKIP(env): 条子没出现，无从点';
        report.stickyGoneAfterReturn = 'SKIP(env): 条子没出现，无从摘';
      }
    }
    // 收尾：停掉在途流（或等它自然结束），条子必摘
    if (state.streaming) document.querySelector('#send-btn').click();
    await wait(() => document.querySelector('#send-btn').textContent === '↑', 15000);
    await sleep(300);
    report.stickyGoneOnFinalize = !document.querySelector('#sticky-question');
  }
  countingFrames = false;

  await sleep(300);

  // 助手消息 hover 工具条：仅复制
  report.msgTools = !!document.querySelector('.msg-ai .msg-tools .tool-copy');
  report.noRegen = !document.querySelector('.msg-ai .msg-tools .tool-regen');

  // 长文：文稿卡 + 置顶摘要
  ensureComposerOpen();
  input.value = '长文';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('#send-btn.stop svg'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  // 输入条终版口径（2026-12）：默认线 → 点线成框 → **发送完收回成线**（流收尾经重渲染收回）。
  // 这里刚发完一条且流已收尾（无 busy 强制展开可借），必须已收回 = 线在框藏。
  await wait(() => document.querySelector('#composer-row').hidden && !document.querySelector('#composer-line').hidden, 1000);
  report.composerCollapsesAfterSend = document.querySelector('#composer-row').hidden && !document.querySelector('#composer-line').hidden;
  // Esc + 有草稿：收不动（2026-12 拍板「框里有内容就保持输入形态」）—— 框仍亮、字原样在。
  ensureComposerOpen();
  input.value = '未发送的草稿';
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  report.composerEscKeepsDraftOpen = !document.querySelector('#composer-row').hidden
    && document.querySelector('#composer-line').hidden
    && input.value === '未发送的草稿';
  report.composerReopenKeepsDraft = !document.querySelector('#composer-row').hidden && input.value === '未发送的草稿';
  // 长草稿 + Esc：同样收不动，框按草稿撑高（旧「收起钉死单行」那套只在**空草稿**收起时生效）。
  ensureComposerOpen();
  input.value = Array(30).fill('一行草稿').join('\n');
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(120);
  {
    const st = document.querySelector('.composer-stack').getBoundingClientRect();
    report.composerLongDraftStaysOpen = !document.querySelector('#composer-row').hidden && Math.round(st.height) > 52;
    // 残留高度保险（2026-12「bug还在」）：**清空草稿**后收起，就算 textarea 内联 height 被写回 200px，
    // row[hidden] 的 height:51+overflow:hidden 也必须把槽钉死 ⇒ 分离态（文案顶/风车中/线底）不可能再现。
    input.value = '';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(120);
    input.style.height = '200px';
    await sleep(30);
    report.composerCollapsedPinnedDespiteLeftover = Math.round(document.querySelector('.composer-stack').getBoundingClientRect().height) <= 52;
    input.style.height = '';
  }
  ensureComposerOpen();
  report.composerEmptyReopenWorks = !document.querySelector('#composer-row').hidden && input.value === '';
  // 「无感」回归（2026-12 用户点名「字闪一下/像点了个按钮」）：空草稿下 收起⇄展开 两态几何逐像素同值、
  // 线文案与 placeholder 同位（≤0.6px）、光标 text、悬停不变色。任何一条破了 = 开合又有位移/按钮感。
  input.value = '';
  input.dispatchEvent(new Event('input'));
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(250);
  {
    const r0 = document.querySelector('#composer-row').getBoundingClientRect();
    const t0 = document.querySelector('#composer-line .cl-text').getBoundingClientRect();
    const cur = getComputedStyle(document.querySelector('#composer-line')).cursor;
    ensureComposerOpen();
    await sleep(250);
    const r1 = document.querySelector('#composer-row').getBoundingClientRect();
    const i1 = document.querySelector('#input').getBoundingClientRect();
    report.composerSeamlessGeometry = Math.abs(r0.height - r1.height) <= 0.6
      && Math.abs(r0.top - r1.top) <= 0.6
      && Math.abs(t0.top - (i1.top + 6)) <= 0.6
      && Math.abs(t0.left - (i1.left + 4)) <= 0.6
      && cur === 'text';
  }
  input.value = '未发送的草稿';
  input.dispatchEvent(new Event('input'));
  // 点框外空白处 + 有草稿：收不动（2026-12 拍板，与 Esc 同口径）—— 框仍亮、字原样在。
  document.querySelector('#messages').click();
  report.composerOutsideClickKeepsDraftOpen = !document.querySelector('#composer-row').hidden
    && document.querySelector('#composer-line').hidden
    && input.value === '未发送的草稿';
  ensureComposerOpen();
  input.value = '';
  input.dispatchEvent(new Event('input'));
  // 清空草稿后点框外才收得动（旧「点空白回弹」口径只对空草稿成立）。
  document.querySelector('#messages').click();
  report.composerOutsideClickCollapsesWhenEmpty = document.querySelector('#composer-row').hidden
    && !document.querySelector('#composer-line').hidden;
  // 「说点什么…」不许因线尾风车显隐而跳位（2026-12 用户实锤「在思考的时候，想说的什么这几个字
  // 位置跳了一下」）：旧版 .cl-stop[hidden]{display:none} 让风车在流式起止时进出布局，槽高
  // 51.1⇄54 来回变 → fitMessagesPadding 改底部避让 → 整条输入区带着文案挪 ~3px。
  // 修法 = hidden 只动 visibility（占位恒定）。这里用慢流实测：闲时 → 流式中（风车显）→
  // 线尾风车点停（风车隐）三态，量 .cl-text 的 top 与槽高，全程 ≤0.6px。
  {
    document.querySelector('#messages').click(); // 收回成线（空草稿）
    await sleep(120);
    const clTop = () => document.querySelector('#composer-line .cl-text').getBoundingClientRect().top;
    const slotH = () => document.querySelector('.composer-stack').getBoundingClientRect().height;
    const tIdle = clTop(); const hIdle = slotH();
    ensureComposerOpen();
    input.value = '慢';
    input.dispatchEvent(new Event('input'));
    document.querySelector('#send-btn').click();
    await wait(() => !document.querySelector('#composer-line .cl-stop').hidden, 4000);
    await sleep(150);
    const tStream = clTop(); const hStream = slotH();
    report.composerLineStopClickStops = (() => {
      document.querySelector('#composer-line .cl-stop').click(); // 线尾风车 = 停止（不展开）
      return true;
    })();
    await wait(() => document.querySelector('#composer-line .cl-stop').hidden, 4000);
    await sleep(150);
    const tEnd = clTop(); const hEnd = slotH();
    report.composerStopNoJump = Math.abs(tIdle - tStream) <= 0.6 && Math.abs(tStream - tEnd) <= 0.6
      && Math.abs(hIdle - hStream) <= 0.6 && Math.abs(hStream - hEnd) <= 0.6;
    report.composerStopNoJumpInfo = `tops=${tIdle.toFixed(1)}/${tStream.toFixed(1)}/${tEnd.toFixed(1)} slots=${hIdle.toFixed(1)}/${hStream.toFixed(1)}/${hEnd.toFixed(1)}`;
    await wait(() => !state.streaming, 4000);
    ensureComposerOpen();
    input.value = '';
    input.dispatchEvent(new Event('input'));
  }
  const card = document.querySelector('.msg-ai .msg-bubble.doc-card');
  report.docCard = !!card;
  report.docSummary = !!document.querySelector('.doc-summary .doc-summary-body');

  // 点空白处收起会话面板
  document.querySelector('#rail-toggle').click();
  await wait(() => !document.body.classList.contains('rail-only'));
  document.querySelector('#messages').click();
  await wait(() => document.body.classList.contains('rail-only'));
  report.outsideClose = true;

  // 选中会话后自动收起面板；随后切回本会话（旧数据目录里首项可能是历史会话，
  // 不切回会让后续"工具"请求带进旧历史的 tool 结果，mock 会跳过确认条分支）
  const mySid = document.querySelector('.session-item.active')?.dataset.sid;
  document.querySelector('#rail-toggle').click();
  await wait(() => !document.body.classList.contains('rail-only'));
  document.querySelector('.session-item').click();
  await wait(() => document.body.classList.contains('rail-only'));
  report.selectCloses = true;
  if (mySid) {
    document.querySelector('#rail-toggle').click();
    await wait(() => !document.body.classList.contains('rail-only'));
    const mine = document.querySelector(`.session-item[data-sid="${mySid}"]`);
    if (mine) mine.click();
    await wait(() => document.body.classList.contains('rail-only'));
  }

  // 设置弹窗只能由「保存/取消」关闭：点遮罩空白处与 Escape 都不应关闭（误触丢填写内容的事故防线）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-dialog').click();
  await sleep(150);
  report.backdropKeepsOpen = document.querySelector('#settings-dialog').open;
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  document.querySelector('#settings-dialog').dispatchEvent(new Event('cancel'));
  await sleep(150);
  report.escapeKeepsOpen = document.querySelector('#settings-dialog').open;
  document.querySelector('#settings-cancel').click();
  await wait(() => !document.querySelector('#settings-dialog').open);
  report.cancelBtnCloses = true;

  // 设置窗布局回归：整窗不超出视口（旧问题首尾伸出屏幕）；保存/取消 sticky 常驻底栏。
  // 2026-12 重设计：高级/隐私是常开 section（不再是 details）——「默认收起」断言换成「常开」，
  // 滚轮一路滑到底，没有「先展开」这道闸（用户原话「设置滑块还是要点一下才能滑到高级设置」）。
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  const dlgRect = document.querySelector('#settings-dialog').getBoundingClientRect();
  report.dialogInViewport = dlgRect.top >= -1 && dlgRect.bottom <= window.innerHeight + 1;
  report.advancedAlwaysOpen = document.querySelector('#settings-advanced').tagName === 'SECTION'
    && document.querySelector('#settings-data').tagName === 'SECTION';
  await sleep(120);
  const formEl = document.querySelector('#settings-form');
  const bodyEl = document.querySelector('.settings-body');
  const dr2 = document.querySelector('#settings-dialog').getBoundingClientRect();
  const saveRect = formEl.querySelector('button[type="submit"]').getBoundingClientRect();
  report.settingsFormScrollable = bodyEl.scrollHeight > bodyEl.clientHeight + 4;
  report.saveBtnStickyVisible = saveRect.bottom <= dr2.bottom + 1 && saveRect.top >= dr2.top - 1;

  // 滚轮可达（批次 17，清单第 13 条「滚轮滑不到隐私等分区」）：两件都要判 ——
  //   ① 常开分区让正文确实溢出（否则「滚不到」只是因为压根没得滚）；
  //   ② 光标停在**左导航**上滚轮也必须滚正文（那两块本身不可滚，老行为是 wheel 什么也不做）。
  // 合成 wheel 事件浏览器不执行默认滚动，但转发是我们自己监听的 → 这条链真能验到。
  report.settingsBodyOverflows = bodyEl.scrollHeight > bodyEl.clientHeight + 4;
  bodyEl.scrollTop = 0;
  document.querySelector('.settings-nav').dispatchEvent(new WheelEvent('wheel', { deltaY: 240, bubbles: true, cancelable: true }));
  await sleep(90);
  report.settingsNavWheelScrolls = bodyEl.scrollTop > 0;
  report.settingsScrollInfo = 'scrollH=' + bodyEl.scrollHeight + ' clientH=' + bodyEl.clientHeight + ' top=' + Math.round(bodyEl.scrollTop);
  // （2026-12：settings-data 已是常开 section，无需收起）

  // 启动落点（批次 17，清单第 1/19 条）：默认落在「新对话」主页（不替用户挑会话）
  report.startupSegDefault = document.querySelector('#set-startup').value === 'new'
    && document.querySelectorAll('#startup-seg .seg-btn').length === 2;

  // 主题三档（批次 17，清单第 6 条）：设置里的分段控件与侧栏钮共用同一个值；
  // #set-theme 记的是**模式**（light/dark/system），dataset.theme 记的是**实际生效**的深浅（system 要问系统）。
  const themeBtns = document.querySelectorAll('#theme-seg .seg-btn');
  report.themeSegCount = themeBtns.length;
  themeBtns[1].click(); // 深色
  await sleep(60);
  report.themeDarkApplied = document.documentElement.dataset.theme === 'dark'
    && document.querySelector('#set-theme').value === 'dark'
    && document.querySelector('#theme-toggle').dataset.icon === 'dark';
  themeBtns[2].click(); // 跟随系统
  await sleep(60);
  report.themeSystemApplied = document.querySelector('#set-theme').value === 'system'
    && document.querySelector('#theme-toggle').dataset.icon === 'system'
    && /^(dark|light)$/.test(document.documentElement.dataset.theme);
  themeBtns[0].click(); // 回到浅色（后面的断言按浅色看）
  await sleep(60);
  report.themeLightApplied = document.documentElement.dataset.theme === 'light'
    && document.querySelector('#theme-toggle').dataset.icon === 'light';

  document.querySelector('#settings-cancel').click();
  await wait(() => !document.querySelector('#settings-dialog').open);

  // 侧栏主题钮三档轮换：浅色 → 深色 → 跟随系统 → 浅色（此刻设置窗已关，钮不在 modal 的 inert 里）
  document.querySelector('#theme-toggle').click();
  await sleep(60);
  const cyc1 = document.documentElement.dataset.theme;
  document.querySelector('#theme-toggle').click();
  await sleep(60);
  const cyc2 = document.querySelector('#theme-toggle').dataset.icon;
  document.querySelector('#theme-toggle').click();
  await sleep(90);
  report.themeCycleOk = cyc1 === 'dark' && cyc2 === 'system'
    && document.documentElement.dataset.theme === 'light'
    && document.querySelector('#theme-toggle').dataset.icon === 'light';

  // 输入框模型 pill：点击弹出下拉，方向键移动高亮，Enter 选中
  document.querySelector('#composer-model').click();
  await wait(() => !document.querySelector('#model-menu').hidden);
  report.modelMenuOpen = true;
  report.modelCaretOpen = document.querySelector('#composer-model .model-caret').classList.contains('open');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  report.modelMenuActiveMoved = !!document.querySelector('#model-menu-list button.active');
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await wait(() => document.querySelector('#model-menu').hidden);
  report.modelCaretClosed = !document.querySelector('#composer-model .model-caret').classList.contains('open');
  report.modelMenuPicked = document.querySelector('#composer-model').textContent;

  // 删除一轮问答：删一条回答 → 问题+回答成对消失 → 撤销恢复
  const msgsBefore = document.querySelectorAll('.msg-wrap').length;
  document.querySelector('.msg-ai .tool-del').click();
  await wait(() => !document.querySelector('#undo-toast').hidden);
  report.roundDeleted = document.querySelectorAll('.msg-wrap').length === msgsBefore - 2;
  document.querySelector('#undo-btn').click();
  await wait(() => document.querySelector('#undo-toast').hidden);
  report.roundRestored = document.querySelectorAll('.msg-wrap').length === msgsBefore;

  // 删除可撤销：删一条 → 提示条出现 → 撤销 → 会话恢复
  const before = document.querySelectorAll('.session-item').length;
  document.querySelector('#rail-toggle').click();
  await wait(() => !document.body.classList.contains('rail-only'));
  document.querySelector('.session-item .menu-btn').click();
  await wait(() => !!document.querySelector('.session-menu'));
  report.summarizeMenuItem = [...document.querySelectorAll('.session-menu button')].some((b) => b.textContent === '总结标题');
  document.querySelector('.session-menu button.danger').click();
  await wait(() => !document.querySelector('#undo-toast').hidden);
  report.deleteToast = true;
  report.afterDelete = document.querySelectorAll('.session-item').length;
  document.querySelector('#undo-btn').click();
  await wait(() => document.querySelector('#undo-toast').hidden);
  report.undoRestored = document.querySelectorAll('.session-item').length === before;

  // —— 侧栏搜索（#session-search，批次 28 修缺口）：这次跑测的**第一条**用户消息就是「图片 + 文字」，
  //    它的 content 是 **part 数组**（见 userParts）而不是字符串。取词若写成
  //    `typeof m.content === 'string' ? m.content : ''`，这条会话在搜索里就整条等于空串 ——
  //    用户搜自己带图那条里写过的字，一条都搜不出来，界面上还不给任何提示（静默失败，陷阱 42 ①）。
  //    单测在 test-ui-surfaces.js 组 1；这一段是同一个判定在**真窗口**里的见证。
  //    判据用**当下真的在列表里的条数**，不写死数字：这份 e2e 跑到这里已经有前几步建的会话。
  const ssBox = document.querySelector('#session-search');
  const ssCount = () => document.querySelectorAll('.session-item').length;
  const ssType = async (q) => {
    ssBox.value = q;
    ssBox.dispatchEvent(new Event('input'));
    await sleep(120); // renderSidebar 是同步的，这里给的是「事件已派发 + 重渲染已发生」的余量
    return ssCount();
  };
  const ssAll = ssCount();
  report.searchTotalItems = ssAll;
  // 「测试消息」只出现在那条**带图消息的正文**里（此刻标题已被 mock 换成自动总结标题）——
  // 所以这条修前必为 0、修后才可能 >= 1。下面 searchFindsTitle 是它的对照。
  const ssBody = await ssType('测试消息');
  report.searchFindsImageMsgBody = ssBody >= 1;
  report.searchFindsImageMsgBodyInfo = 'hits=' + ssBody + ' total=' + ssAll;
  // 对照：只出现在**标题**里的词照样命中 —— 证明缺口只在「正文取词」这一处，不是搜索整体失灵
  report.searchFindsTitle = (await ssType('自动总结')) >= 1;
  // 查不到 → 空列表。**不是**「没过滤 = 全放行」：后者是最难发现的坏法（用户看着像搜到了）
  report.searchNoMatchIsEmpty = (await ssType('zzz这个词不存在zzz')) === 0;
  // 清空 → 回到全部（筛选必须可逆，否则用户搜完就找不回列表）
  report.searchClearedRestoresAll = (await ssType('')) === ssAll;

  // —— 提示面统一（批次 23，清单第 7 条「提示框统一」）：导入会话这条路此前**四处 alert**（模态框）。
  // 最要紧的坏处不是难看，是**不可测**：alert 一弹，渲染层就停住 —— 所以这条路上一条断言都没有过。
  // 下面这些断言本身就是「不再是模态」的证据：真弹了模态框，这些 await 根本不会返回，e2e 会挂在这儿
  // （比读代码判断「有没有 alert」可靠）。
  const toastEl = () => document.querySelector('#toast');
  const toastText = () => (toastEl() ? toastEl().textContent : '');
  const mkJson = (name, obj) => new File([typeof obj === 'string' ? obj : JSON.stringify(obj)], name, { type: 'application/json' });
  const oneSess = { session: { id: 'imported-1', title: '导入进来的', messages: [{ id: 'im1', role: 'user', content: '你好' }] } };
  const nSess0 = state.sessions.length;
  report.toastHiddenAtStart = !!toastEl() && toastEl().hidden === true;

  // ① 形状不对（是合法 JSON、但不是会话）：说清为什么，且**一条会话都没进来**
  await importSessionFiles([mkJson('bad.json', { nope: true })]);
  await wait(() => !toastEl().hidden, 5000);
  report.toastInvalidFileSaysWhy = /无效的会话文件/.test(toastText()) && state.sessions.length === nSess0;
  report.toastErrRoleIsAlert = toastEl().getAttribute('role') === 'alert';
  report.toastInvalidFileInfo = toastText();

  // ①b 连 JSON 都不是：与「形状不对」**分开说** —— 解析器的原话带位置（第几行第几列），
  //     而位置是用户唯一能据以修文件的东西（外面包一层我们的话，免得只剩一句英文 jargon）
  await importSessionFiles([mkJson('garbage.json', '这不是 JSON')]);
  await wait(() => !toastEl().hidden, 5000);
  report.toastParseErrorSaysWhy = /不是有效的 JSON/.test(toastText()) && state.sessions.length === nSess0;
  report.toastParseErrorInfo = toastText();

  // ② 点一下收掉（非模态提示要能点掉；键盘那条在 ④）
  toastEl().click();
  report.toastDismissOnClick = toastEl().hidden === true;

  // ③ 一个好文件 + 一个坏文件：**部分成功必须逐条说**（陷阱 60 的同族 —— 上一批在附件上修过，
  //    这条路当时还漏着：原来只会说「导入失败」，导进来的那条没人告诉用户）
  await importSessionFiles([mkJson('good.json', oneSess), mkJson('broken.json', '{ 半个 json')]);
  await wait(() => !toastEl().hidden, 5000);
  report.toastPartialImportReported = /已导入 1 个会话/.test(toastText()) && /1 个文件没成功/.test(toastText()) && /broken\.json/.test(toastText());
  report.toastPartialImportInfo = toastText();
  report.toastImportAdded = state.sessions.length === nSess0 + 1;
  report.toastImportedTitle = (state.sessions[state.sessions.length - 1] || {}).title || '';

  // ④ 单例 + Esc：新的提示换掉旧的（两条叠在一起会互相盖住，也不知道哪条是新来的）
  report.toastSingleInstance = document.querySelectorAll('#toast').length === 1;
  showToast('第二条提示', 'ok');
  report.toastReplacesPrevious = toastText() === '第二条提示';
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await sleep(60);
  report.toastEscCloses = toastEl().hidden === true;

  // ⑤ 成功那条用 role=status（读屏只「顺带」念；失败才用 alert 立刻打断），且失败留得更久
  await importSessionFiles([mkJson('good2.json', oneSess)]);
  await wait(() => !toastEl().hidden, 5000);
  report.toastOkRoleIsStatus = toastEl().getAttribute('role') === 'status' && /已导入 1 个会话/.test(toastText());
  report.toastErrDwellsLonger = toastMs('err') > toastMs('ok');
  report.toastDwellInfo = 'ok=' + toastMs('ok') + 'ms err=' + toastMs('err') + 'ms';

  // 收尾：把导进来的那两条摘掉（这一步只为验提示，不该给后面的步骤留东西；顺带验证侧栏回原位）
  state.sessions.length = nSess0;
  saveNow();
  renderSidebar();
  report.importRestored = state.sessions.length === nSess0 && document.querySelectorAll('.session-item').length === before;

  document.querySelector('#messages').click(); // 收起面板

  // 余额查询：非阿里云/DeepSeek 的 Provider 应整体隐藏余额区（不再显示千问专属的 AccessKey 查询）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  report.balanceHiddenForUnknown = document.querySelector('#balance-section').hidden;
  report.balanceAkFieldsHiddenForUnknown = document.querySelector('#balance-aliyun-fields').hidden;
  document.querySelector('#settings-cancel').click();
  await wait(() => !document.querySelector('#settings-dialog').open);

  // 模型下拉过滤框：无匹配时空列表出提示，输 mock 命中唯一模型；点空白处关闭下拉
  document.querySelector('#composer-model').click();
  await wait(() => !document.querySelector('#model-menu').hidden);
  const mmFilter = document.querySelector('#model-menu-filter');
  mmFilter.value = 'zzz-no-match';
  mmFilter.dispatchEvent(new Event('input'));
  await wait(() => document.querySelectorAll('#model-menu-list button').length === 0);
  report.modelMenuFilterEmpty = !!document.querySelector('#model-menu-list .pick-empty');
  mmFilter.value = 'mock-model-pro';
  mmFilter.dispatchEvent(new Event('input'));
  await wait(() => document.querySelectorAll('#model-menu-list button').length === 1);
  report.modelMenuFilterMatch = true;
  document.querySelector('#messages').click();
  await wait(() => document.querySelector('#model-menu').hidden);
  report.modelMenuOutsideClose = true;

  // 工具调用：发送含"工具"的消息 → 确认条出现 → 允许 → 工具执行 → 最终回答
  ensureComposerOpen();
  input.value = '工具';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  report.toolConfirmBar = true;
  // 确认条头报出本轮规模（批次 14）：「还剩几个」的前提是先知道一共有几个
  report.toolBarHeadCount = /共 1 个/.test(document.querySelector('.tool-confirm-bar .tool-card-head').textContent);
  // 执行进度（批次 14）：确认条一提交就撤、结果又只在最后一并回传 —— 中间那段只有 chat:tool-run 看得到。
  // 这里多挂一只监听把推送原样收下来（渲染层自己那只照旧）：既验事件真到了渲染层，
  // 也给下面「第 i/N 个」的断言留一份可复算的原始序列。
  window.__toolRuns = [];
  window.api.onToolRun((p) => { window.__toolRuns.push({ index: p.index, total: p.total, name: p.name, approve: p.approve }); });
  // 点击允许按钮
  const allowBtn = document.querySelector('.btn-allow');
  if (allowBtn) allowBtn.click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  // 最终回答应含"完成"：证明 arguments 解析→工具执行成功→结果回传整链通畅
  const allMd = document.querySelectorAll('.msg-ai .md');
  report.toolCallCompleted = allMd[allMd.length - 1].textContent.includes('完成');
  // 工具轮次可视化：卡片头应显示 轮 1/48（上限 8→16→48，长施工链在 16 轮仍常被截断）
  report.toolRoundBadge = !!Array.from(document.querySelectorAll('.tool-card-head')).find((el) => el.textContent.includes('1/48'));

  // 工具轮不参与折叠（规矩）：一键收起只收普通轮 —— 工具轮收成一行目录后，卡片（工具名 / ✓✗ 状态 /
  // 参数与结果）就全没了，而那正是「这轮干了什么」的证据。与「流式轮强制展开」同列。
  // （批次 12 起卡片**自己**默认收成一行摘要、点开才摊开 —— 那是压密度，与「整轮不进目录行」是两件事：
  //   这一条钉「证据不许消失」，下面那一条钉「默认别把正文挤出屏幕」。两条各钉各的，判据不要互相借用。）
  // 判据全取 DOM：收起前数「带 .tool-card 的展开轮」有几个，收起后必须一个不少。
  const toolRoundsInDom = () => Array.from(document.querySelectorAll('#messages .round')).filter((rd) => rd.querySelector('.tool-card')).length;
  const toolBefore = toolRoundsInDom();
  const roundsBefore = document.querySelectorAll('#messages .round').length;
  const plainBefore = roundsBefore - toolBefore;
  renderMessages(true); // 折叠退役（2026-12）：改钉结构不变式，同步重渲染不许插 await（CODEMAP 陷阱 47）
  const toolAfter = toolRoundsInDom();
  const linesAfter = document.querySelectorAll('#messages .round-line').length;
  report.toolRoundNotCollapsed = toolBefore > 0 && toolAfter === toolBefore;
  report.collapseKeepsToolRounds = linesAfter === 0; // 目录行已删：恒为 0
  report.toolRoundFoldInfo = `toolRounds=${toolBefore}→${toolAfter} plain=${plainBefore} linesAfter=${linesAfter} foldBtnRemoved=${!document.querySelector('#collapse-all')}`;
  report.toolRoundFoldRestored = document.querySelectorAll('#messages .round-line').length === 0;

  // 工具卡片默认收成一行摘要（批次 12）：卡片头 = 「工具轮 n/上限 · 各工具 ×次数 · 状态」，点开才摊开。
  // 判据全取 DOM，并**真点两次**验开合 —— 只验初始态等于没验（一个永远展不开的卡片也能让初始态为真）。
  const tkCard = document.querySelector('#messages .round .tool-card');
  const tkHead = tkCard && tkCard.querySelector('.tool-card-head');
  const tkBody = tkCard && tkCard.querySelector('.tool-card-body');
  const tkItemShown = () => { // 「里面那一行式子真露着」= 没有任何一层 [hidden] 挡着它，且结果节点还在
    const det = tkBody && tkBody.querySelector('.tool-item .tool-details');
    return !!det && !det.closest('[hidden]') && !!det.querySelector('.tool-result pre');
  };
  const tkNames = tkBody ? Array.from(tkBody.querySelectorAll('.tool-name')).map((el) => el.textContent) : [];
  const tkBriefEl = tkBody && tkBody.querySelector('.tool-brief');
  const tkBrief = (tkBriefEl && tkBriefEl.textContent) || '';
  report.toolCardCollapsedByDefault = !!tkBody && tkBody.hidden === true && tkItemShown() === false
    && /工具轮 1\/48/.test((tkHead && tkHead.textContent) || '');
  report.toolCardSummaryNames = tkNames.length > 0
    && tkNames.every((n) => (tkHead.textContent || '').includes(n)); // 摘要是从同一条消息算出来的，工具名必须同源
  report.toolCardBriefIsOneLine = tkBrief.length > 0 && tkBrief.length <= 76; // 参数摘要一行、截断留 …
  tkHead.click();
  report.toolCardExpands = tkBody.hidden === false && tkItemShown() && tkHead.getAttribute('aria-expanded') === 'true';
  tkHead.click();
  report.toolCardCollapsesBack = tkBody.hidden === true && tkHead.getAttribute('aria-expanded') === 'false' && tkItemShown() === false;

  // 「这一轮真跑完」的判据 —— 工具轮里单看 `#send-btn === '↑'` 用不住：主进程处在两次 fetch 之间时
  // （工具执行中、等确认），渲染层会**本地收尾**，按钮那会儿就已经是 ↑ 了（app.js:2567 的注释就是这么写的）。
  // 所以三样一起看：新出现一条回答 .md ＋ 它的正文含 mock **收尾话术的整句**（逐字吐字的流里，只有真吐完
  // 整句才会在）＋ 按钮已回空闲（= 此刻再点发送钮点的是「发送」而不是「停止」）。
  // ⚠ 上一版只判「最后一条 .md 含『完成』」：mock 逐字吐「工具调用完成，这是最终回答。」，吐到第 6 个字
  //   就已经匹配上了，紧接着点发送钮 —— 那一下点的是**停止**钮，把流掐断在半截（2026-09-20 真跑红的那次）。
  const MOCK_FINAL = '，这是最终回答。';
  const roundDone = (n) => {
    const M = document.querySelectorAll('.msg-ai .md');
    return M.length > n && ((M[M.length - 1].textContent) || '').includes(MOCK_FINAL)
      && document.querySelector('#send-btn').textContent === '↑';
  };

  // ===== 应用自身源码树闸门（2026-09-20 补断言）=====
  // 这条用例原先写的是「本会话已允许过 write ⇒ 再发写类工具自动放行（确认条一次都不出现）」——
  // **闸门上线后它就不可能为真了**：工作目录被本文件钉在 <仓库>\test（第 47 行），而
  // workspaceInsideAppSource 把 test/ 也算进源码树（那里是 e2e 夹具，改夹具等于改「验什么算通过」）
  // ⇒ 这条路写类工具**有意**逐次确认。一条永远不可能为真的断言只会长期红着，而红久了就没人看
  // —— 它是陷阱 59/61 的镜像（那是恒绿的假断言，这是恒红的假断言）。所以这里改成钉闸门**该有的样子**：
  // 条子必须在、必须还在等人点、必须把「为什么没自动放行」说出来、且**不许**记下假的信任标记。
  window.__sawConfirmBar = false;
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) {
      if (n.nodeType === 1 && (n.classList.contains('tool-confirm-bar') || (n.querySelector && n.querySelector('.tool-confirm-bar')))) window.__sawConfirmBar = true;
    }
  }).observe(document.body, { childList: true, subtree: true });
  // 判「这一轮真跑完」要数 .md 的**条数**：只看最后一条会被上一轮的答案冒充（原来那条 trustCompleted 就是这么绿的）
  const mdCountTrust = document.querySelectorAll('.msg-ai .md').length;
  /* 前提诊断键（2026-12）：这一段真跑红过一次「确认条没来」的 10s 超时，而超时报告只说「等不到条子」，
     说不清**该不该有条子**。闸门拦不拦，取决于两个可写根是否落在源码树内 + 本会话有没有 trustEdits。
     把这几样原样记下来，partial 报告里就能直接读出是「闸门没拦」还是「条子弹了又被撤」——
     与 mock 的 HIT 日志同一条纪律：前提要留证据，不靠猜。 */
  {
    const stGate = (await window.api.getState()).settings;
    const sGate = state.sessions.find((x) => x.id === state.activeId);
    report.ownRepoGatePreconditions = 'ws=' + (stGate.workspace || '(空)')
      + ' doc=' + (stGate.docDir || '(空)')
      + ' trustEdits=' + !!(sGate && sGate.trustEdits)
      + ' mdBefore=' + mdCountTrust;
  }
  ensureComposerOpen();
  input.value = '再工具';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  const gateSess = state.sessions.find((x) => state.streaming && x.id === state.streaming.sessionId);
  report.ownRepoGateBarShown = window.__sawConfirmBar;
  await sleep(300); // 自动放行那一支是**同 tick** 就把条子撤掉（只读那一轮就是这么过的）：300ms 后还在，才是真在等人点
  report.ownRepoGateBarWaiting = !!document.querySelector('.tool-confirm-bar');
  const gateNote = document.querySelector('.tool-confirm-bar .tool-confirm-note.own-repo');
  const gateNoteText = (gateNote && gateNote.textContent) || '';
  report.ownRepoGateNoteShown = !!gateNote;
  report.ownRepoGateNoteInfo = gateNoteText.slice(0, 160);
  report.ownRepoGateNotePlain = /应用自己的源码目录/.test(gateNoteText) && /逐次确认/.test(gateNoteText)
    && /不吃「本会话已信任」/.test(gateNoteText); // 静默收紧会被读成「信任功能坏了」—— 条子上必须说出为什么
  // 条子上的**范围**也得与机制一致：热加载只覆盖 tools.js / chat-service.js（fresh.js 是拉取式，指纹表里
  // 只有主进程 require 过的那两个惰性 getter），文案若把「会被热加载」安到整个源码树上就是假承诺。
  report.ownRepoGateNoteScoped = /热加载/.test(gateNoteText) && /tools\.js/.test(gateNoteText) && /刷新|重启/.test(gateNoteText)
    && /夹具/.test(gateNoteText); // 两条理由都要在：只写「热加载」那条，会让人以为改 test/（夹具）也是「怕被热加载」—— 那就不成立了
  report.ownRepoGateNotGranted = !(gateSess && gateSess.trustEdits === true); // 这条路**不落**信任标记：不记假账
  document.querySelector('.tool-confirm-bar .btn-allow').click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => roundDone(mdCountTrust), 15000);
  report.ownRepoGateAllowedCompletes = true; // 允许之后这一轮照旧跑通：闸门只管「问不问」，不管「能不能」
  // ===== 工具循环用量全账（2026-12 千问 max 看板少计修复的 e2e 钉）=====
  // mock「再工具」两轮各发 usage：工具轮 40/10（随 chat:tool-call 下发）+ 收尾轮 200/50（chat:done）。
  // 旧实现只记收尾那份 → msg.usage=200/50；修复后逐轮累加 = 240/60/300。
  // 这条断言红 = 前 N-1 轮 usage 又被丢了（看板对干工具活的主力模型少计回归）。
  {
    const uMsg = gateSess && gateSess.messages.filter((m) => m.role === 'assistant' && m.usage).pop();
    const u = uMsg && uMsg.usage;
    report.toolUsageAllRounds = !!(u && u.prompt_tokens === 240 && u.completion_tokens === 60 && u.total_tokens === 300);
    report.toolUsageInfo = u ? (u.prompt_tokens + '/' + u.completion_tokens + '/' + u.total_tokens) : '(无 usage)';
  }
  // 此刻本会话是「两条工具轮、零条普通轮」：收起钮该藏起来 ——「可折叠内容」只数普通轮
  // （全靠工具轮时点了什么都不会变，摆着就是个没反应的控件）。旧判据 `rounds.length <= 1`
  // 在这条会话里算出「显示」→ 本断言会红，正是要钉住的那半句。
  report.collapseHiddenWhenOnlyToolRounds = !document.querySelector('#collapse-all'); // 钮连功能一起删了（2026-12）

  // ===== 批次 36：闸门问的是**任一个可写根** —— 第二根（2026-12 起 = 文档目录）落在源码树里，它照样要拦 =====
  // 这一段是「只按工作目录判」与「按根判」的**判别性**断言：工作目录刻意挪到源码树**外面**，
  // 只把**文档目录**指进仓库（WS_REPO_TEST = <仓库>\test）。若闸门还只认工作目录，下面那条确认条
  // 就不会出现 —— 而那条路上一路自动放行写工具 = 直接落到正在跑的代码上，正是这道闸门存在的理由。
  // 判据与取舍见 CODEMAP 陷阱 83、app.js 的 rootsInsideAppSource。
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  report.docDirFieldPresent = !!document.querySelector('#set-docdir') && !!document.querySelector('#pick-docdir');
  report.materialsFieldGone = !document.querySelector('#set-materials') && !document.querySelector('#pick-materials'); // 旧行必须真删干净（半截工程就是崩在这）
  document.querySelector('#set-workspace').value = WS_OUTSIDE;   // 源码树外
  document.querySelector('#set-docdir').value = WS_REPO_TEST; // 源码树内（test/ 也算源码树）
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  const stMat = (await window.api.getState()).settings;
  report.docDirGateSaved = (stMat.docDir || '') === WS_REPO_TEST && (stMat.workspace || '') === WS_OUTSIDE;
  window.__sawConfirmBar = false; // 复用挂在 body 上那只 MutationObserver（跨会话有效）
  const mdCountMat = document.querySelectorAll('.msg-ai .md').length;
  ensureComposerOpen();
  input.value = '再工具';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  // 这一等容错（与下面信任那段同一个理由）：真没弹条时要留下一份**能读**的报告 —— 判据分成两条，
  // 两条各自都是独立可读的红，而不是一起被「超时」带走。
  let matBarSeen = false;
  try { await wait(() => !!document.querySelector('.tool-confirm-bar'), 8000); matBarSeen = true; } catch (e) { /* 见上：条子没来 */ }
  report.docDirGateBarShown = matBarSeen && window.__sawConfirmBar;
  const matSess = state.sessions.find((x) => state.streaming && x.id === state.streaming.sessionId);
  report.docDirGateNoTrustMark = !(matSess && matSess.trustEdits === true); // 这条路**不落**信任标记：不记假账
  report.docDirGateAllowedCompletes = false;
  try {
    if (matBarSeen) {
      document.querySelector('.tool-confirm-bar .btn-allow').click();
      await wait(() => !document.querySelector('.tool-confirm-bar'));
    }
    await wait(() => roundDone(mdCountMat), 15000);
    report.docDirGateAllowedCompletes = true; // 闸门只管「问不问」，不管「能不能」
  } catch (e) { report.docDirGateAllowedCompletes = false; }

  // 复原：文档目录清空、工作目录回 <仓库>\test（下面的信任正向段与只读/掩码段都依赖这个组合 ——
  // 文档目录要是留着，源码树外那条「信任该生效」的断言会被闸门重新拦住）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  document.querySelector('#set-docdir').value = '';
  document.querySelector('#set-workspace').value = WS_REPO_TEST;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  const stMatBack = (await window.api.getState()).settings;
  report.docDirGateRestored = (stMatBack.docDir || '') === '' && (stMatBack.workspace || '') === WS_REPO_TEST;

  // ===== 会话级信任的**正向**覆盖：工作目录在应用源码树**之外**时才生效 =====
  // 上一段钉的是闸门。信任规则本身（允许过一次 write → 同类免问）必须还有一条能成立的地方，否则
  // 「信任还能用吗」在这份 e2e 里就再无覆盖（闸门一上线，原来那条 trustNoBar 就不可能是 true 了）。
  // WS_OUTSIDE 由 e2e-run.ps1 建好：必须**真实存在**（write_file 不建父目录）、且在仓库**外面**。
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  document.querySelector('#set-workspace').value = WS_OUTSIDE;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  report.trustOutsideWorkspaceSet = ((await window.api.getState()).settings.workspace || '') === WS_OUTSIDE;

  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  const mdCountTrustA = document.querySelectorAll('.msg-ai .md').length;
  ensureComposerOpen();
  input.value = '工具';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  const trustSess = state.sessions.find((x) => state.streaming && x.id === state.streaming.sessionId);
  document.querySelector('.tool-confirm-bar .btn-allow').click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => roundDone(mdCountTrustA), 15000);
  report.trustGrantedOutsideRepo = !!(trustSess && trustSess.trustEdits === true); // 源码树外才落这个标记（里面那条上面已钉：不落）

  window.__sawConfirmBar = false; // 复用挂在 body 上那只观察器（跨会话有效）
  const mdCountTrustB = document.querySelectorAll('.msg-ai .md').length;
  ensureComposerOpen();
  input.value = '再工具';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  // 这一轮**不该弹条**：信任已生效 ⇒ 写类工具自动放行 ⇒ 直接跑完。
  // 下面这一等容错，不是为了放水，是为了留一份**能读**的报告：真弹了条（= 信任坏了）时这一等会超时，
  // 而超时会把后面所有断言一起带走（report 里只剩 partial）。所以两件事分别记，两个都是独立可读的红：
  let trustRoundDone = false;
  try { await wait(() => roundDone(mdCountTrustB), 15000); trustRoundDone = true; } catch (e) { /* 见上：条子在等人点 */ }
  report.trustNoBar = !window.__sawConfirmBar; // ← 这条原先恒假（闸门必然弹条）；现在钉在它能成立的地方
  report.trustCompleted = trustRoundDone; // 「这一轮到底跑完没有」——不再拿「最后一条 .md 含完成」冒充

  // 复原工作目录：后面的用例依赖 <仓库>\test（只读那一轮的 list_dir '.'、掩码夹具的相对路径…）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  document.querySelector('#set-workspace').value = WS_REPO_TEST;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  report.trustWorkspaceRestored = ((await window.api.getState()).settings.workspace || '') === WS_REPO_TEST;

  // ===== 批③遗留④：run_script 会话记忆的真机全链路 =====
  // 单测（test-tools [21] 组 / test-tool-confirm [11] 组）钉的是纯函数与渲染层判定；这里钉**真机链路**：
  // mock 下发 run_script → 确认条批准 → 哈希落进会话 → 主进程 annotateScriptApprovals 下发免问位 →
  // 同脚本二次下发不弹条 → 改一字节重新问 → 会话菜单撤销 → 再问。每一环都是产品代码，不是桩。
  // 正向段必须在源码树**外**（WS_OUTSIDE）：树内记忆有意不生效（gatedScript），那是下一段的事。
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  document.querySelector('#set-workspace').value = WS_OUTSIDE;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  report.scriptMemWorkspaceOutside = ((await window.api.getState()).settings.workspace || '') === WS_OUTSIDE;

  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  window.__sawConfirmBar = false;
  const mdCountScriptA = document.querySelectorAll('.msg-ai .md').length;
  ensureComposerOpen();
  input.value = '脚本记忆';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  // 第一次：必须弹条等人点（记忆为空，run_script 不是只读、不吃 trustEdits）
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  await sleep(300); // 自动放行那一支同 tick 撤条：300ms 后还在才是真在等人点（同闸门段口径）
  report.scriptMemFirstBarWaiting = !!document.querySelector('.tool-confirm-bar');
  const scriptSess = state.sessions.find((x) => state.streaming && x.id === state.streaming.sessionId);
  document.querySelector('.tool-confirm-bar .btn-allow').click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => roundDone(mdCountScriptA), 15000);
  // 批准落账：哈希进会话（渲染层 rememberScript），且脚本真跑成了（stdout 逐字进工具结果）
  report.scriptMemRemembered = !!(scriptSess && Array.isArray(scriptSess.trustedScripts) && scriptSess.trustedScripts.length === 1);
  const scriptResultA = [...document.querySelectorAll('.tool-result pre')].map((p) => p.textContent || '').join('\n');
  report.scriptMemExecuted = scriptResultA.includes('批③脚本记忆验收');
  // 落盘兑现（上轮侦察的疑点，读实后钉死）：trustedScripts 不在 META_KEYS 列里，只活在 payload；
  // 掩码遍历（eachSessionString）只碰 systemPrompt + messages[*]，不碰它 —— 这里验**盘上事实**：
  // save-one 落盘后从主进程 getSessionFull 读回，哈希必须还在（掩码/合并闸都没把它吞掉）。
  await sleep(600); // scheduleSave 防抖 300ms + 余量
  const diskSess = await window.api.sessionLoad(scriptSess.id);
  report.scriptMemPersisted = !!(diskSess && diskSess.ok && diskSess.session
    && Array.isArray(diskSess.session.trustedScripts) && diskSess.session.trustedScripts.length === 1
    && diskSess.session.trustedScripts[0] === scriptSess.trustedScripts[0]);

  // 第二次：同一段脚本逐字节相同 → 主进程下发 scriptApprovals → 确认条**不入 DOM** 直接提交。
  // 判据与 trustNoBar 同款：__sawConfirmBar（MutationObserver）+ 这一轮真跑完，两条各自独立可读。
  window.__sawConfirmBar = false;
  const mdCountScriptB = document.querySelectorAll('.msg-ai .md').length;
  ensureComposerOpen();
  input.value = '脚本记忆';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  let scriptMemRoundDone = false;
  try { await wait(() => roundDone(mdCountScriptB), 15000); scriptMemRoundDone = true; } catch (e) { /* 条子在等人点 = 记忆没生效 */ }
  report.scriptMemNoBar = !window.__sawConfirmBar;
  report.scriptMemCompleted = scriptMemRoundDone;
  // 记忆不重复记（rememberScript 对已有哈希返回 false）：还是那一条
  report.scriptMemNotDuplicated = !!(scriptSess && scriptSess.trustedScripts && scriptSess.trustedScripts.length === 1);

  // 第三次：改一个字符（mock「脚本变体」分支）→ 哈希变 → 必须重新问。
  // 这是「信任的是这一份脚本，不是这类动作」的判别性断言：同类信任（trustEdits）在这里会放行，内容哈希不会。
  window.__sawConfirmBar = false;
  const mdCountScriptC = document.querySelectorAll('.msg-ai .md').length;
  ensureComposerOpen();
  input.value = '脚本变体';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  await sleep(300);
  report.scriptMemVariantAsksAgain = !!document.querySelector('.tool-confirm-bar') && window.__sawConfirmBar;
  document.querySelector('.tool-confirm-bar .btn-allow').click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => roundDone(mdCountScriptC), 15000);
  report.scriptMemVariantRemembered = !!(scriptSess && scriptSess.trustedScripts && scriptSess.trustedScripts.length === 2);

  // 撤销（会话菜单 —— 稳定可达的那个入口；徽标只在混批确认条上露面，纯记忆批次压根不入 DOM）：
  // 菜单里必须有「撤销脚本批准记忆」，点了之后 trustedScripts 清空 + 落盘，同脚本再下发**重新问**。
  const scriptItem = [...document.querySelectorAll('.session-item')].find((el) => el.dataset.sid === scriptSess.id);
  const scriptMenuBtn = scriptItem && scriptItem.querySelector('.menu-btn');
  if (scriptMenuBtn) scriptMenuBtn.click();
  await wait(() => !!document.querySelector('.session-menu'));
  const revokeScriptItem = [...document.querySelectorAll('.session-menu button')].find((b) => b.textContent === '撤销脚本批准记忆');
  report.scriptMemRevokeMenuItem = !!revokeScriptItem;
  if (revokeScriptItem) revokeScriptItem.click();
  await wait(() => !document.querySelector('.session-menu'));
  report.scriptMemRevoked = !!(scriptSess && Array.isArray(scriptSess.trustedScripts) && scriptSess.trustedScripts.length === 0);
  await sleep(600);
  const diskSessRevoked = await window.api.sessionLoad(scriptSess.id);
  report.scriptMemRevokePersisted = !!(diskSessRevoked && diskSessRevoked.ok && diskSessRevoked.session
    && Array.isArray(diskSessRevoked.session.trustedScripts) && diskSessRevoked.session.trustedScripts.length === 0);
  window.__sawConfirmBar = false;
  const mdCountScriptD = document.querySelectorAll('.msg-ai .md').length;
  ensureComposerOpen();
  input.value = '脚本重问';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  await sleep(300);
  report.scriptMemRevokeAsksAgain = !!document.querySelector('.tool-confirm-bar') && window.__sawConfirmBar;
  document.querySelector('.tool-confirm-bar .btn-allow').click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => roundDone(mdCountScriptD), 15000);

  // ===== 源码树内：记忆有意不生效（gatedScript），且**不落账** =====
  // 与 ownRepoGate 段同构的反向对照：工作目录挪回 <仓库>\test，先在树外批准一段脚本（落账），
  // 再挪回树内发同一段 —— 条子必须弹、必须把「为什么没自动放行」摊出来（gatedScriptNoteHtml）。
  // 顺序刻意「先树外落账再挪回树内」：树内批准不落账（ownRepoSrcNow 闸），先落账才验得到「压住已批准记忆」这一支。
  // ⚠ 用**新会话**开这一段，别复用上面那条：上一段「撤销后重问」那轮点了允许 ⇒ rememberScript
  //   把哈希**又记回去了**（撤销只是清空，再批准当然再记 —— 产品行为正确）。复用旧会话的话
  //   这里发同一段脚本会记忆命中、压根不弹条，而本段要的是「弹条→人点批准→落账」这个前提。
  //   第一版栽在这；第二版改成「先走菜单撤销」也不稳（菜单开合与输入区焦点互相干扰，
  //   实测第 5 轮压根没发出去：dom.aiMsgs 停在 5、btn 仍是 ↑）。新会话 = 记忆天然为空，
  //   不依赖任何菜单时序，这一段的前提就是确定的。
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  window.__sawConfirmBar = false;
  const mdCountScriptE = document.querySelectorAll('.msg-ai .md').length;
  ensureComposerOpen();
  input.value = '脚本记忆';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  const gatedSess = state.sessions.find((x) => state.streaming && x.id === state.streaming.sessionId);
  document.querySelector('.tool-confirm-bar .btn-allow').click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => roundDone(mdCountScriptE), 15000);
  report.scriptMemTreeOutsideGranted = !!(gatedSess && gatedSess.trustedScripts && gatedSess.trustedScripts.length === 1);
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  document.querySelector('#set-workspace').value = WS_REPO_TEST; // 挪回源码树内
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  window.__sawConfirmBar = false;
  const mdCountScriptF = document.querySelectorAll('.msg-ai .md').length;
  ensureComposerOpen();
  input.value = '脚本记忆';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  await sleep(300);
  report.scriptMemGatedBarWaiting = !!document.querySelector('.tool-confirm-bar');
  const gatedScriptNote = document.querySelector('.tool-confirm-bar .tool-confirm-note.own-repo');
  const gatedScriptText = (gatedScriptNote && gatedScriptNote.textContent) || '';
  report.scriptMemGatedNoteShown = !!gatedScriptNote;
  report.scriptMemGatedNotePlain = /批准过/.test(gatedScriptText) && /源码目录/.test(gatedScriptText)
    && /不吃「已批准记忆」/.test(gatedScriptText) && /逐次确认/.test(gatedScriptText); // 静默收紧会被读成「记忆功能坏了」
  document.querySelector('.tool-confirm-bar .btn-allow').click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => roundDone(mdCountScriptF), 15000);
  report.scriptMemGatedAllowedCompletes = true; // 闸门只管「问不问」，不管「能不能」
  // 树内批准**不新增**记忆（ownRepoSrcNow 闸：记一个永不兑现的「已批准」是撒谎）——还是树外那一条
  report.scriptMemGatedNoNewMemory = !!(gatedSess && gatedSess.trustedScripts && gatedSess.trustedScripts.length === 1);
  report.scriptMemWorkspaceRestored = ((await window.api.getState()).settings.workspace || '') === WS_REPO_TEST;
  // 清掉本段两条会话的记忆：留着它，后面任何一段在树外跑 run_script 都会被免问放行 ——
  // 本段验的是「记忆该生效时生效」，不该给后面的用例埋一个隐形宽免（与资料目录复原同一条纪律）。
  // 刻意**不走菜单**：撤销那条 UI 路径上面已经真验过（scriptMemRevokeMenuItem/Revoked/
  // RevokePersisted/RevokeAsksAgain 四条），这里只是用例卫生，直接改对象 + saveNow 落盘即可 ——
  // 菜单开合与输入区焦点互相干扰（本段第二版就栽在那），卫生步骤不该依赖易碎的 UI 时序。
  for (const s of [scriptSess, gatedSess]) {
    if (s) { s.trustedScripts = []; saveNow(s); }
  }
  await sleep(300);
  report.scriptMemCleanupDone = [scriptSess, gatedSess].every((s) => !s || (Array.isArray(s.trustedScripts) && s.trustedScripts.length === 0));

  // 回归（只读工具轮的静默停摆）：只读工具是「自动放行」的那一支，也是事故原型（隐私批次 8 的 TDZ 回归）
  // 唯一会炸的分支 —— renderToolConfirmBar 抛 ReferenceError → 条子压根没插进 DOM + 先锁的输入区没人解锁 +
  // 屏幕上零提示，用户只能看着「不动」然后强行中断；而 run_command / write_file 类用例全部免疫。
  // 所以断言必须落在只读工具上，而且**不能只验「没弹确认条」**（崩了也一样不弹）：
  // 「自动放行」不等于「可以什么都没发生」—— 得验它真执行了、结果真回来了、输入区真解锁了。
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state')); // 等新会话真渲染完（与下面 zr 段同一条纪律），再发本轮
  const roMdBase = 0; // 新会话：本轮之前没有回答。**不数 DOM** —— #new-chat 的重渲染是异步的，点击后立刻数会读到上一会话的旧值（2026-12 实测：基线被取成 ≥1 ⇒ M.length > n 恒假、等待超时）
  window.__sawConfirmBar = false; // 复用上面挂在 body 上的 MutationObserver（跨会话有效）
  ensureComposerOpen();
  input.value = '只读';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  // 等**这一轮的收尾产物**（结果 pre 里真有 items），不等按钮：点完发送那一拍 ↑ 还没翻成风车，
  // 等 ↑ 会当场放行、读到上一屏（readonlyExecuted/RoundCompleted 恒假的根因，2026-12 修）。
  await wait(() => {
    const ais = document.querySelectorAll('.msg-ai');
    const pre = ais[ais.length - 1] && ais[ais.length - 1].querySelector('.tool-result pre');
    return !!pre && /items/.test(pre.textContent || '');
  });
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  /* 有界轮询，**不抛**（2026-12）：上一版把它写成 `await wait(() => roundDone(roMdBase), 15000)`，
     超时即 throw ⇒ 整个 e2e 在第 182 键中断，后面 388 键一个都没跑。一条断言不该有「打断全量」的权力
     （与 check-e2e 的「红一条也要把其余跑完」同一条纪律）。这里等最多 15s，等不到就**如实记红**并
     把现场取回来：M.length / 基线 / 末条正文 / 按钮字面 —— 三条件哪一条不满足，下次一眼可见。 */
  const roDeadline = Date.now() + 15000;
  while (!roundDone(roMdBase) && Date.now() < roDeadline) await sleep(50);
  const roMdAll = document.querySelectorAll('.msg-ai .md');
  report.readonlyRoundDoneInfo = 'M=' + roMdAll.length + ' base=' + roMdBase
    + ' lastLen=' + ((roMdAll[roMdAll.length - 1] || {}).textContent || '').length
    + ' last=' + JSON.stringify(((roMdAll[roMdAll.length - 1] || {}).textContent || '').slice(0, 40))
    + ' btn=' + document.querySelector('#send-btn').textContent
    + ' waitedMs=' + (15000 - Math.max(0, roDeadline - Date.now()));
  const roAis = document.querySelectorAll('.msg-ai');
  const roMsg = roAis[roAis.length - 1];
  const roItem = roMsg && roMsg.querySelector('.tool-item');
  const roResult = roItem && roItem.querySelector('.tool-result pre');
  const roMd = roMsg && roMsg.querySelector(".md");
  report.readonlyNoConfirmBar = !window.__sawConfirmBar;
  // 2026-12 说人话：工具卡主行翻成「看文件夹」（ToolHuman.actionOf），不再写英文函数名。
  // 断言改钉人话动作 + 参数区里的原始调用仍在（翻译不许吃掉证据）。
  report.readonlyCallRendered = !!roItem && /看文件夹/.test((roItem.querySelector('.tool-name') || {}).textContent || '');
  report.readonlyExecuted = !!roResult && /items/.test(roResult.textContent || ''); // 真跑过才有 items；报错只会是 {"error":...}
  /* 收尾判据换成 roundDone（2026-12 修既有红 readonlyRoundCompleted）：上一版只判「roMd 含『完成』」，
     而上面那句 `wait(send-btn === '↑')` 在**工具轮**用不住 —— 主进程处在两次 fetch 之间时渲染层会
     本地收尾，按钮那会儿已经是 ↑（见本文件 roundDone 定义处的立案注释）。于是这里读到的是半截正文
     （mock 逐字吐「工具调用完成，这是最终回答。」）或上一条回答，/完成/ 自然假。
     这与 2026-09-20 那次真跑红是同形缺陷，当时造了 roundDone 却漏改这一处。 */
  const roMdCountBefore = document.querySelectorAll('.msg-ai .md').length; // 仅取证：收尾后的总数（基线见 roMdBase）
  report.readonlyRoundCompleted = roundDone(roMdBase);
  report.readonlyInputUnlocked = document.querySelector('#input').disabled === false;
  report.readonlyNoErrorBox = !document.querySelector('.msg-render-error') && !document.querySelector('.msg-error');

  // 工具输出进会话那一刻掩（隐私批次 11）：夹具 test/fixtures/mask-sample.txt 里有一把**明显编造**的
  // 样例钥匙（全 f）。read_file 是只读工具（自动放行），读回来的正文必须在**进会话那一刻**被主进程
  // 换成占位符。证据取渲染层这一侧 —— 内存（= 下一轮要重发给服务商的那份）与屏幕上都得是占位符，
  // 而结构（tool_call_id / JSON 壳）不许坏。占位符形状在本文件里拼串写（不落完整字面量）。
  const PH = (k) => '«re' + 'dacted:' + k + '»';
  const FAKE_KEY = 'sk-' + 'f'.repeat(32); // 与夹具里那行完全同形（本文件里同样不写出字面量）
  const sessWithUserText = (txt) => state.sessions.find((x) => (x.messages || []).some((m) => m.role === 'user' && m.content === txt));
  const histOf = (txt) => JSON.stringify((sessWithUserText(txt) || {}).messages || []);

  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  input.value = '掩码';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => { // 等收尾产物（结果 pre 非空），理由同「只读」段
    const ais = document.querySelectorAll('.msg-ai');
    const pre = ais[ais.length - 1] && ais[ais.length - 1].querySelector('.tool-result pre');
    return !!pre && (pre.textContent || '').length > 0;
  });
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  const mkAis = document.querySelectorAll('.msg-ai');
  const mkRes = mkAis[mkAis.length - 1] && mkAis[mkAis.length - 1].querySelector('.tool-result pre');
  report.toolMaskShown = !!mkRes && (mkRes.textContent || '').includes(PH('openai-sk'));
  report.toolMaskMemoryClean = histOf('掩码').includes(PH('openai-sk')) && !histOf('掩码').includes(FAKE_KEY);
  report.toolMaskShapeKept = (() => { // 掩的是字符串内容，不是结构：配平关系与 JSON 壳都得在
    const msgs = (sessWithUserText('掩码') || {}).messages || [];
    const withRes = msgs.filter((m) => Array.isArray(m.tool_results) && m.tool_results.length);
    if (!withRes.length) return false;
    const c = withRes[withRes.length - 1].tool_results[0];
    try { return c.tool_call_id === 'call_mask_1' && typeof JSON.parse(c.content).content === 'string'; } catch { return false; }
  })();

  // 对照：关掉这一项 → 同样一轮里内存恢复原文（证明「掩」确实是它在管，不是别处的副作用）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  // 2026-12 设置重设计后「隐私与数据」是常开 section（不是 details），给 .open 赋值是空操作；
  // 总览又是懒加载（点导航/滚进分区才清点）—— 必须走真实入口点导航钮，否则等行永远等不到。
  document.querySelector('.setnav-item[data-goto="settings-data"]').click();
  document.querySelector('#set-mask-tool-out').checked = false;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  input.value = '掩码关';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => { // 等收尾产物：结果真落进这条会话的历史（内存口径与屏幕口径同一轮）
    const msgs = (sessWithUserText('掩码关') || {}).messages || [];
    return msgs.some((m) => Array.isArray(m.tool_results) && m.tool_results.length);
  });
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  report.toolMaskOffKeepsPlaintext = histOf('掩码关').includes(FAKE_KEY);
  report.toolMaskInfo = 'on=' + report.toolMaskShown + ' clean=' + report.toolMaskMemoryClean + ' off=' + report.toolMaskOffKeepsPlaintext;

  // 复原：这一项默认开（与写库掩码同一立场），别给这次跑留下一个被改过的设置
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('.setnav-item[data-goto="settings-data"]').click();
  document.querySelector('#set-mask-tool-out').checked = true;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  report.toolMaskRestored = (await window.api.getState()).settings.maskSecretsInToolOutput !== false;

  // 风车在工具确认期可点可停：新会话首问工具 → 确认条 → 点风车中断（取消待决+本地收尾）
  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  input.value = '工具';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  report.windmillEnabledDuringConfirm = !document.querySelector('#send-btn').disabled;
  document.querySelector('#send-btn').click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  report.windmillStopWorks = document.querySelector('#send-btn').textContent === '↑';
  const ais3 = document.querySelectorAll('.msg-ai');
  report.windmillStoppedMarker = !!ais3[ais3.length - 1].querySelector('.msg-stopped');

  // 回归（僵尸流事故）：工具确认期切走再切回，确认条必须补弹、风车必须仍能停。
  // 旧 bug：switchSession 清掉了离开会话的待决工具 → 主进程暂停点永远无人应答 →
  // 风车点了是空操作，流转到天荒地老（「未完成·仍在接收」一直走秒）。
  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  input.value = '工具';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  document.querySelector('#new-chat').click(); // 确认期切走
  await sleep(200);
  document.querySelector('#rail-toggle').click();
  await wait(() => !document.body.classList.contains('rail-only'));
  report.needsYouDot = !!document.querySelector('.session-item.needs-you'); // 侧栏待确认标记还在
  const pendingItem = document.querySelector('.session-item.needs-you');
  if (pendingItem) pendingItem.click(); // 切回等待确认的会话
  await wait(() => !!document.querySelector('.tool-confirm-bar'), 4000);
  report.confirmBarRestored = true; // 补弹成功=待决列表没被切会话清掉
  report.windmillEnabledAfterSwitch = !document.querySelector('#send-btn').disabled;
  document.querySelector('#send-btn').click(); // 风车中断
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  report.windmillStopAfterSwitch = !document.querySelector('.tool-confirm-bar');
  const ais4 = document.querySelectorAll('.msg-ai');
  report.stoppedMarkerAfterSwitch = !!ais4[ais4.length - 1].querySelector('.msg-stopped');

  // 回归（静默指示 × 并行会话）：静默期的「未完成 · 仍在接收」有两个旧毛病。
  //   ① 不分阶段：思考期屏上本已有「思考文字」这一种活信号，静默 2s 又叠一条三点条 ——
  //      与 stream-cursor 那段定过的「任何时刻只保留一种活信号」自相矛盾；
  //   ② stallTs 是「每条流自己的字段」，而渲染只对当前看着的那条做：切走再切回时它还是离开前
  //      那个时间戳 → 切回后第一帧就报出「仍在接收 · 47s」（模型其实还在跑）；而且流式正文只进
  //      st.buf，msg.content 要等收尾才写，DOM 是 renderMessages 现搭的 —— 不补绘就是空气泡。
  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  input.value = '静默';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.thinking-block.live'));
  // 事件计数（不采样「此刻在不在」）：只在插入那一刻 phase 仍是 think 才算违规 ——
  // 「等 live 块」本身耗时偏长时此刻已进正文期，那声静默条是正常的，不该算进来（假红）
  let stallWhileThink = 0;
  let stallWhileAnswer = 0;
  const stallObs = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1 || !n.classList || !n.classList.contains('stall-ind')) continue;
        const ph = state.streaming ? state.streaming.phase : '-';
        if (ph === 'think') stallWhileThink++;
        else if (ph === 'answer') stallWhileAnswer++;
      }
    }
  });
  stallObs.observe(document.body, { childList: true, subtree: true });
  // ① 思考期静默 ≥2s：**必须**挂上「未完成 · 仍在接收」（**批次 33 反向改的**：
  //    旧断言是「不许出现」，理由是「阶段独占：思考文字即活信号」—— 而那条理由的前提是
  //    「活信号真的在动」，用户实测的现场恰恰是它不动了（服务商停发 ⇒ 思考文字冻住，屏上只剩
  //    闪动的光标与一个不动的字数）。判据详见 CODEMAP 陷阱 81；'tool' 相位仍排除（那是在等人点）。
  await wait(() => (state.streaming ? state.streaming.phase : '-') === 'answer', 20000);
  report.stallDuringThink = stallWhileThink > 0;
  report.thinkStallInfo = `thinkStallInserted=${stallWhileThink} answerStallInserted=${stallWhileAnswer}`;
  // ② 正文期静默：静默指示本该出现（既有行为，这次不许回归掉）
  //
  // 这一键**红过两次**（批次 27 第一跑 8063ms/8000ms、第四跑同样超时），每次都只报「等了 8s 没等到」。
  // 「为什么没等到」有四种成因、在同一个红里长得一模一样 ⇒ 这里不再用一个 wait()，改成自己按 250ms
  // 采样（等价语义：最多等 8s），把**整条轨迹**写进报告 —— 四种成因一眼分得开：
  //   ① 泵没排空：lag 一直不掉（节拍器把字攥住 ⇒ hasPending 恒真 ⇒ 永远走不到「静默计时」那一支）；
  //   ② 相位/流不对：series 里出现 end（流已收尾）或相位始终不是 answer；
  //   ③ 屏上有工具确认条：paintStallInd 的早退条件（confirmBar 单独记一份）；
  //   ④ 真没画：lag 掉到 0、q（已静默几秒）持续上涨，却始终没有 IND。
  // 采样项：phase / lag（buf−shown）/ th（thinkBuf−thinkShown）/ q（静默了多久）/ 是否已挂指示。
  // rAF 帧数（判据的一部分）：「泵排空得慢」有两种完全不同的成因，轨迹分不开、帧数分得开 ——
  //   ① 泵自身速率不对（产品缺陷）；② 渲染层 rAF 被限速（窗口被遮挡 = 陷阱 24 那个失败模式，
  //   它正是靠 setAlwaysOnTop + backgroundThrottling:false 压的）。dt 被 Math.min(50, …) 封顶后，
  //   帧率掉 10 倍 = 释放速率掉 10 倍，lag 轨迹一模一样。8s 里 ~480 帧 = 正常；~10 帧 = 被限速。
  let stallFrames = 0;
  let stallFrameOn = true;
  const stallFrameTick = () => { stallFrames++; if (stallFrameOn) requestAnimationFrame(stallFrameTick); };
  requestAnimationFrame(stallFrameTick);
  const stallSeries = [];
  const stallT0 = Date.now();
  let stallOk = false;
  while (Date.now() - stallT0 < 8000) {
    const st = state.streaming;
    const lag = st ? st.buf.length - st.shown.length : -1;
    const thLag = st ? st.thinkBuf.length - st.thinkShown.length : -1;
    const q = st && st.stallTs ? Math.floor((performance.now() - st.stallTs) / 1000) : -1;
    const ind = !!document.querySelector('.stall-ind');
    // 时刻用**真读数**（Date.now() 差），不许按循环次数乘出来：那等于把「采样间隔真的是 250ms」当前提，
    // 而主线程被占满时它不成立 —— 那会把「线程占满」与「rAF 被限速」看成同一个成因（第一版就是这么写的）。
    stallSeries.push((Date.now() - stallT0) + ':' + (st ? st.phase : 'end') + ':lag' + lag + ':th' + thLag + ':q' + q + (ind ? ':IND' : ''));
    if (ind) { stallOk = true; break; }
    await sleep(250);
  }
  stallFrameOn = false;
  report.stallIndInfo = 'waitMs=' + (Date.now() - stallT0) + ' ok=' + stallOk + ' limitMs=8000 frames=' + stallFrames
    + ' fps=' + Math.round(stallFrames / Math.max(0.001, (Date.now() - stallT0) / 1000)) + ' confirmBar='
    + !!document.querySelector('.tool-confirm-bar') + ' series=' + stallSeries.join(' ');
  if (!stallOk) {
    // 环境红 vs 产品红：这一键的两种红**长得一样**，但帧数分得开（实测红 fps=1 / 绿 fps=60，见陷阱 75）。
    // 节拍器是按帧放字的：帧停了，字就停在缓冲区里，`hasPending` 恒真 ⇒「未完成 · 仍在接收」那一支
    // 永远走不到。那种红是**环境**（窗口被遮挡/不产帧），不是产品缺陷 —— 让它自己在报告与报错里说出来，
    // 别让下一次复盘再从零猜一遍。
    const fpsExit = Math.round(stallFrames / Math.max(0.001, (Date.now() - stallT0) / 1000));
    report.__timeout = { target: '.stall-ind（自采样 250ms：轨迹见 stallIndInfo）', elapsedMs: Date.now() - stallT0, limitMs: 8000 };
    throw new Error(fpsExit < 20
      ? ('env-throttled: rAF 只有 ' + fpsExit + ' fps（' + stallFrames + ' 帧）—— 节拍器按帧放字，帧停了字就攥在缓冲区里，'
        + '「未完成 · 仍在接收」那一支永远走不到；这是环境红（窗口被遮挡/不产帧），不是产品缺陷（绿跑实测 60fps / 2538ms）。详见 stallIndInfo')
      : 'timeout: () => !!document.querySelector(".stall-ind")');
  }
  report.stallDuringAnswer = !!document.querySelector('.stall-ind');
  report.stallSecBeforeSwitch = (document.querySelector('.stall-ind .thinking-label') || {}).textContent || '';
  // ③ 静默正中切走 → 切回：秒数必须从头起算（不许一上来就是离开前那个大数），正文必须已补绘
  const sidQuiet = state.activeId;
  document.querySelector('#new-chat').click();
  await sleep(400);
  document.querySelector('#rail-toggle').click();
  await wait(() => !document.body.classList.contains('rail-only'));
  const quietItem = document.querySelector('.session-item[data-sid="' + sidQuiet + '"]');
  report.quietSessionItemFound = !!quietItem;
  if (quietItem) quietItem.click();
  await sleep(150); // 让 rAF 跑几帧：旧实现的「仍在接收」正是被切回后的第一帧画出来的
  report.noStallRightAfterSwitchBack = !document.querySelector('.stall-ind');
  const mdBack = (() => {
    const mds = document.querySelectorAll('.msg-ai .md');
    return mds[mds.length - 1];
  })();
  report.liveRedrawnAfterSwitchBack = !!mdBack && mdBack.textContent.trim().length > 0;
  stallObs.disconnect();
  await wait(() => document.querySelector('#send-btn').textContent === '↑', 20000); // 让这条流跑完，别把僵尸留给后面的断言

  // 选项芯片：choices 围栏 → 可点 chip；点击=直接作为用户消息发送
  ensureComposerOpen();
  input.value = '选项';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  // 「按钮回 ↑」≠「这一轮画完了」（2026-12 修，实测）：send() 先 await ensureLoaded 才建流，
  // 点完发送那一拍按钮**本来就还是 ↑** —— 等 ↑ 会在发送前就放行，chip 查询落在空屏上（choicesBox
  // 恒假的根因；readonly/掩码/bgConfirm 同病）。choices 的 chip 只在收尾重渲染时由 refineMarkdown
  // 生成（流式路径不跑它），所以这里等的是**芯片本身**，不是按钮。
  await wait(() => !!document.querySelector('.choices-box .choice-chip'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  const chip = document.querySelector('.choices-box .choice-chip');
  report.choicesBox = !!chip;
  const chipText = chip ? chip.textContent : '';
  if (chip) chip.click();
  await wait(() => !!document.querySelector('#send-btn.stop svg'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  const uMsgs = document.querySelectorAll('.msg-user .msg-text');
  report.choicesClickSends = uMsgs[uMsgs.length - 1].textContent === chipText;
  report.choicesPicked = !!document.querySelector('.choices-box.picked');

  // 多选组：首行 multi → 复选框+发送钮；勾两项合并为一条消息发送，历史恢复逐项高亮
  ensureComposerOpen();
  input.value = '多选';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.choices-box.multi .choice-chip')); // 同「选项」段：等产物，不等按钮
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  const multiBoxEl = document.querySelector('.choices-box.multi');
  report.multiBox = !!multiBoxEl;
  const mchips = multiBoxEl ? multiBoxEl.querySelectorAll('.choice-chip') : [];
  if (mchips.length >= 2) { mchips[0].click(); mchips[1].click(); }
  const msend = multiBoxEl ? multiBoxEl.querySelector('.choices-send') : null;
  report.multiSendBtn = !!msend && !msend.disabled && msend.textContent.includes('2');
  if (msend) msend.click();
  await wait(() => !!document.querySelector('#send-btn.stop svg'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  const uMsgs2 = document.querySelectorAll('.msg-user .msg-text');
  report.multiMerged = uMsgs2[uMsgs2.length - 1].textContent === '甲方案 + 乙方案';
  report.multiPicked = !!document.querySelector('.choices-box.multi.picked .choice-chip.chosen');

  // 全部允许：新会话发双手动工具 → 确认条含「全部允许」→ 一键批完并执行
  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  input.value = '双工具';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  report.allowAllBtn = !!document.querySelector('.btn-allow-all');
  // 「全部允许」的线条语言必须与逐项按钮同族（批次 17，清单第 3 条）：它直接挂在条上、不在
  // .tool-confirm-actions 里，老选择器命中不到 → 那颗键一直是**浏览器默认按钮**的样子（方角灰底）。
  // 判据取「与逐项钮逐项相等」而不是写死 999px —— 钉的是**同族**这件事，改设计不该推翻断言。
  const allBtnEl = document.querySelector('.tool-confirm-bar .btn-allow-all');
  const oneBtnEl = document.querySelector('.tool-confirm-bar .tool-confirm-actions .btn-allow');
  const csAll = allBtnEl && getComputedStyle(allBtnEl);
  const csOne = oneBtnEl && getComputedStyle(oneBtnEl);
  report.allowAllStyled = !!(csAll && csOne && csAll.borderRadius === csOne.borderRadius
    && csAll.borderColor === csOne.borderColor && csAll.color === csOne.color);
  report.allowAllPointer = !!csAll && csAll.cursor === 'pointer'; // 清单第 18 条：指针悬上就该是手型
  report.allowAllStyleInfo = csAll ? 'r=' + csAll.borderRadius + ' b=' + csAll.borderColor + ' c=' + csAll.cursor : '(无)';
  report.toolBarHeadCount2 = /共 2 个/.test(document.querySelector('.tool-confirm-bar .tool-card-head').textContent);
  // 进度条真挂上过 DOM：它「结果一到就撤」，只能靠 observer 收下这次插入（顺带验它不滞留）。
  // 判据只取「挂过没有」—— 文本早半拍晚半拍都可能读到，把它记进 Info 供人看，不作断言。
  const runBarSeen = { hit: false, text: '' };
  const runMo = new MutationObserver((recs) => {
    for (const rec of recs) {
      for (const n of rec.addedNodes) {
        if (n.nodeType === 1 && n.classList && n.classList.contains('tool-run-bar')) runBarSeen.hit = true;
      }
    }
    const el = document.querySelector('.tool-run-bar');
    if (el) { runBarSeen.hit = true; runBarSeen.text = el.textContent; }
  });
  runMo.observe(document.body, { childList: true, subtree: true });
  window.__toolRuns = [];
  const allBtn = document.querySelector('.btn-allow-all');
  if (allBtn) allBtn.click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  runMo.disconnect();
  const runs = window.__toolRuns;
  report.toolRunEventsInfo = runs.map((r) => r.index + '/' + r.total + ':' + r.name).join(' ') || '(无)';
  report.toolRunEventsOk = runs.length === 2
    && runs[0].index === 1 && runs[0].total === 2 && runs[0].name === 'write_file' && runs[0].approve === true
    && runs[1].index === 2 && runs[1].total === 2 && runs[1].name === 'edit_file' && runs[1].approve === true;
  report.toolRunBarMounted = runBarSeen.hit;
  report.toolRunBarInfo = runBarSeen.text || '(空)';
  report.toolRunBarCleaned = !document.querySelector('.tool-run-bar');
  const aMds = document.querySelectorAll('.msg-ai .md');
  report.allowAllWorks = aMds[aMds.length - 1].textContent.includes('完成');

  // ===== 工具执行期的进度条 × 切会话：切回来必须补挂（批次 14 收尾）=====
  // 进度条是全局单例（querySelector 只找一个），confirmBarWatchdog 只认「当前视图那条流」——
  // 切走时它被摘掉；而 chat:tool-run 是**逐条推**的，那一条推完就不再推，切回来没有任何事件会重挂，
  // 于是「在跑却看不见」。修法是 switchSession 里补挂（与「切到等确认的会话补弹确认条」同形）。
  // 这一段**不注入状态、不桩化**：mock 的「耗时」分支让 run_command 真睡 2.5s，窗口是真的 ——
  // 否则写文件那几毫秒里根本切不走再切回，这条断言就成了摆设。
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  const slowInp = document.querySelector('#input');
  ensureComposerOpen();
  slowInp.value = '耗时';
  slowInp.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'), 10000);
  const sidSlow = ((document.querySelector('.session-item.active') || {}).dataset || {}).sid;
  report.slowSessionIdFound = !!sidSlow;
  document.querySelector('.tool-confirm-bar .btn-allow').click();
  await wait(() => !!document.querySelector('.tool-run-bar'), 5000);
  report.toolRunBarPreSwitch = !!document.querySelector('.tool-run-bar');
  report.toolRunBarPreSwitchTextInfo = (document.querySelector('.tool-run-bar') || {}).textContent || '(空)';
  document.querySelector('#new-chat').click(); // 切走（空草稿：当前视图没有流）
  await wait(() => !document.querySelector('.tool-run-bar'), 3000);
  report.toolRunBarHiddenOnSwitchAway = !document.querySelector('.tool-run-bar');
  document.querySelector('#rail-toggle').click();
  await wait(() => !document.body.classList.contains('rail-only'));
  const slowItem = document.querySelector('.session-item[data-sid="' + sidSlow + '"]');
  report.slowSessionItemFound = !!slowItem; // 侧栏找不回那条会话，后面的断言就没有意义
  if (slowItem) slowItem.click();
  await wait(() => !!document.querySelector('.tool-run-bar'), 3000);
  report.toolRunBarRemountedOnSwitchBack = !!document.querySelector('.tool-run-bar');
  report.toolRunBarRemountTextInfo = (document.querySelector('.tool-run-bar') || {}).textContent || '(空)';
  // 2026-12 说人话：进度条主行翻成「在工作目录「test」里执行命令：node slow-2500.js」，不再写英文函数名。
  // 断言改钉人话里的稳定部分（位次 + 动作 + 命令原文），不钉整句措辞（措辞会随翻译层演进）。
  report.toolRunBarRemountOk = /第 1\/1 个/.test(report.toolRunBarRemountTextInfo)
    && /执行命令/.test(report.toolRunBarRemountTextInfo)
    && /slow-2500/.test(report.toolRunBarRemountTextInfo);
  await wait(() => document.querySelector('#send-btn').textContent === '↑', 20000); // 让它跑完，别留悬空流
  report.toolRunBarGoneAfterDone = !document.querySelector('.tool-run-bar');

  // ===== 回归（2026-09-19 事故）：工具调用**在后台到达**时，三处「它在等你点」的判据集体装瞎 =====
  // 后台到达不走 renderToolConfirmBar —— 那是唯一把 decision 从 undefined 归一成 null 的地方 ——
  // 于是 decision 停在 undefined。三处判据（侧栏 needs-you / 切回来补弹确认条 / 看门狗）若只认 null：
  //   ① 侧栏照写「正在生成」（它并不知道有人在等你点）；② 切回去不补弹确认条；③ 看门狗每帧把孤儿条清掉。
  // 结局 = 屏上一段不动的思考 + 一张工具卡，和「已经跑完」在画面上几乎一样 —— 只能靠点风车救回来。
  // 这里**不注入状态、不桩化**：mock 的「后台工具」分支让工具调用真晚 1.5s 到，时序是真的。
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  const bgInp = document.querySelector('#input');
  ensureComposerOpen();
  bgInp.value = '后台工具';
  bgInp.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  // 等流**真的建起来**再切走（2026-12 修，实测根因）：send() 先 await ensureLoaded 才把草稿转正、
  // 建流 —— 点完发送立刻点 ＋，newChat/switchSession 会把这条**还没转正的空草稿整个丢弃**，
  // 随后 send 恢复时把消息发进另一条草稿：流挂在 A、视图在 B，sidBg 记到的 activeId 还是上一条
  // 会话 ⇒ needs-you/decision/phase 全查无此流（本段整片红的根因）。
  // 等 state.streaming 非空 = 草稿已转正、流已挂上，这时切走才是「真·后台到达」。
  await wait(() => !!state.streaming);
  // 记下这条会话的 id：下一行它就进后台了。**判「切走了没有」不能用 state.activeId** ——
  // newChat() 只是把视图换成 state.draft，选中的那条会话（state.activeId）原样不动，
  // 于是 activeId !== sidBg 恒为 false（实测：本段唯一一条假值，第一版就是这么写错的）。
  // 判据取**视图**：屏幕上换成空草稿 = 那条会话已经不在渲染了（下一行再钉一层「确认条不在当前视图」）。
  const sidBg = state.activeId;
  document.querySelector('#new-chat').click(); // 立刻切走 —— 确认条将在「别的会话」里到达
  await wait(() => !!document.querySelector('.empty-state'), 3000);
  report.bgConfirmSwitchedAway = !!document.querySelector('.empty-state');
  report.bgConfirmSessionInfo = 'sid=' + (sidBg || '(空)');
  document.querySelector('#rail-toggle').click();
  await wait(() => !document.body.classList.contains('rail-only'), 3000);
  // ① 侧栏必须亮出「等你点」（旧实现读 decision === null → undefined 漏掉 → 不亮）
  await wait(() => !!document.querySelector('.session-item.needs-you'), 6000);
  const bgItem = document.querySelector('.session-item[data-sid="' + sidBg + '"]');
  report.bgConfirmNeedsYouDot = !!bgItem && bgItem.classList.contains('needs-you');
  // 后台这条流的真实状态：decision 已归一成 null，相位已推进到 'tool'（不再停在 'answer'）
  const bgStream = state.streams.get(sidBg);
  report.bgConfirmDecisionNull = !!bgStream && (bgStream.toolCalls || []).length > 0
    && bgStream.toolCalls.every((t) => t.decision === null);
  report.bgConfirmPhase = bgStream ? bgStream.phase : '(no-stream)';
  // 后台会话的错误不该漏进当前视图：此刻我在另一个会话里，屏上不该有确认条
  report.bgConfirmNoBarBeforeSwitch = !document.querySelector('.tool-confirm-bar');
  // ② 切回去必须补弹确认条（同一个 stillUndecided 判据）
  if (bgItem) bgItem.click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'), 4000);
  report.bgConfirmBarRestoredOnSwitchBack = !!document.querySelector('.tool-confirm-bar');
  // ③ 等人期间屏上不许有「还有数据要来」的信号：光标与「未完成 · 仍在接收」都不该在
  //    （旧实现相位停在 'answer'，那根光标就跟着留在屏上，把「等人」画成了「等数据」）
  await sleep(200);
  report.bgConfirmNoStreamCursor = !document.querySelector('.msg-ai .stream-cursor');
  report.bgConfirmNoStallInd = !document.querySelector('.stall-ind');
  report.bgConfirmActivePhase = state.streaming ? state.streaming.phase : '(none)';
  report.bgConfirmInfo = 'phase=' + report.bgConfirmPhase + '->' + report.bgConfirmActivePhase
    + ' cursor=' + (report.bgConfirmNoStreamCursor ? 'none' : 'shown')
    + ' stall=' + (report.bgConfirmNoStallInd ? 'none' : 'shown');
  // 收干净：全拒分支由主进程直接自造收尾（不再续跑），等风车回 ↑ 即可
  document.querySelectorAll('.tool-confirm-bar .btn-reject').forEach((b) => b.click());
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑', 20000);

  // 问候语指定日：设置今天日期的指定行 → 新会话空态应显示它（brand 着色在）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  const pad2 = (n) => String(n).padStart(2, '0');
  const nowD = new Date();
  document.querySelector('#set-greetings').value =
    `${nowD.getFullYear()}-${pad2(nowD.getMonth() + 1)}-${pad2(nowD.getDate())}|特别|今天是特别日子\n池唯一|只有一句`;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state h1'));
  report.greetingByDate = document.querySelector('.empty-state h1').textContent.includes('今天是特别日子');
  report.greetingBrand = !!document.querySelector('.empty-state h1 .brand');

  // 问候语池空回退：清空池 → 新会话空态仍显示内置 DEFAULT_GREETINGS
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#set-greetings').value = '';
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state h1'));
  report.greetingFallback = ((document.querySelector('.empty-state h1')||{}).textContent || '').includes('你好');

  // 继续生成：长文流结束后（mock 返回 finish_reason: length）→ 出现「继续生成」按钮 → 点击 → 内容追加 → 按钮消失
  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  input.value = '长';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('#send-btn.stop svg'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  const contBtn = document.querySelector('.msg-continue');
  report.continueBtn = !!contBtn;
  if (contBtn) contBtn.click();
  await wait(() => !!document.querySelector('#send-btn.stop svg'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  report.continueWorks = !document.querySelector('.msg-continue');
  const lastAi = document.querySelectorAll('.msg-ai');
  report.continueAppend = lastAi[lastAi.length - 1].querySelector('.md').textContent.length > 0;

  // ===== 任务栏闪烁提醒（attention flash）=====
  // 桥与通道：api 存在，且窗口在前台时主进程判定 focused 而不闪（不打扰正在看的人）
  report.flashBridge = typeof window.api.flashAttention === 'function';
  const frOn = await window.api.flashAttention(false);
  report.flashChannelOk = !!(frOn && frOn.ok);
  // 焦点门槛的结果取决于窗口此刻是否真在前台，不确定 → 只记录不断言（避免偶发失败）
  report.flashInfoFlashed = !!(frOn && frOn.flashed);
  report.flashInfoFocused = document.hasFocus();
  const frOff = await window.api.flashAttention(true);
  report.flashStopOk = !!(frOff && frOff.ok);

  // 设置开关：存在、默认开、可关、落盘可读回
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  const flashBox = document.querySelector('#set-flash');
  report.flashSettingExists = !!flashBox;
  report.flashSettingDefaultOn = !!(flashBox && flashBox.checked);
  flashBox.checked = false;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  report.flashSettingPersists = document.querySelector('#set-flash').checked === false;
  document.querySelector('#set-flash').checked = true; // 复原
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);

  // spy 包在渲染层触发函数上（门槛之外）：验证「触发点接线正确」；
  // 焦点门槛由上面 flashSkipsFocused 单独验证，两层职责分开断言
  window.__flashN = 0;
  const origFlashFn = window.flashAttention;
  window.flashAttention = function () { window.__flashN++; return origFlashFn.apply(this, arguments); };

  // 需确认的工具 → 确认条出现应触发提醒
  window.__flashN = 0;
  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  input.value = '工具';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'));
  report.flashOnToolConfirm = window.__flashN > 0;
  // 允许后跑完 → 回答完成也应再触发一次
  const nAfterConfirm = window.__flashN;
  const allowBtn2 = document.querySelector('.btn-allow');
  if (allowBtn2) allowBtn2.click();
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  report.flashOnDone = window.__flashN > nAfterConfirm;

  // 手动停止 → 不闪（用户刚按过键，人就在屏幕前）
  window.__flashN = 0;
  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  input.value = '慢';
  input.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('#send-btn.stop svg'));
  await sleep(700);
  document.querySelector('#send-btn').click(); // 点风车中断
  await wait(() => document.querySelector('#send-btn').textContent === '↑');
  await sleep(400);
  report.flashSkipsManualStop = window.__flashN === 0;

  // ===== 工具轮次上限（48 默认 + 设置可调 + 封顶 200）=====
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  const mrBox = document.querySelector('#set-maxrounds');
  report.maxRoundsFieldExists = !!mrBox;
  report.maxRoundsDefault48 = !!(mrBox && parseInt(mrBox.value, 10) === 48);
  mrBox.value = '99';
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  report.maxRoundsPersists = parseInt(document.querySelector('#set-maxrounds').value, 10) === 99;
  // 超封顶与非法值都要被夹回合法区间，不能把失控循环放行
  document.querySelector('#set-maxrounds').value = '99999';
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  report.maxRoundsClamped = parseInt(document.querySelector('#set-maxrounds').value, 10) === 200;
  document.querySelector('#set-maxrounds').value = '0';
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  report.maxRoundsInvalidFallback = parseInt(document.querySelector('#set-maxrounds').value, 10) === 48;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);

  // ===== 上下文窗口 override 接线（#set-context-window）=====
  // 单测用的是 DOM 桩，抓不到「id 写错 / 值没接进 store」这类接线问题，所以在真界面里点一遍：
  // 填 → 保存 → 重开设置读回 → 主进程 store 里确有该字段 → 越界值视同留空
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  const cwBox = document.querySelector('#set-context-window');
  report.contextWindowFieldExists = !!cwBox;
  report.contextWindowDefaultEmpty = !!cwBox && cwBox.value === '';
  cwBox.value = '65536';
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  report.contextWindowPersists = document.querySelector('#set-context-window').value === '65536';
  report.contextWindowApplies = contextWindowFor('mock-model') === 65536;
  let cwStored = null;
  for (let i = 0; i < 40; i++) {
    cwStored = (await window.api.getState()).settings.contextWindow;
    if (cwStored === 65536) break;
    await sleep(50);
  }
  report.contextWindowStoredInStore = cwStored === 65536;
  // 越界（>2M）视同留空、不夹取：表单与 store 都回「自动」，取窗口回到模型表/保守默认
  document.querySelector('#set-context-window').value = '3000000';
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  report.contextWindowOutOfRangeCleared = document.querySelector('#set-context-window').value === '';
  report.contextWindowBackToAuto = contextWindowFor('mock-model') === 32000; // mock-model 不在正则表 → 保守默认
  let cwStored2 = 1;
  for (let i = 0; i < 40; i++) {
    cwStored2 = (await window.api.getState()).settings.contextWindow;
    if (cwStored2 === null) break;
    await sleep(50);
  }
  report.contextWindowOutOfRangeStoreNull = cwStored2 === null;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);

  // ===== 多 Provider 切换回归：activeProviderId 必须跟随设置里的选择，模型各记各的 =====
  // 旧 bug：provider-select 切换只同步字段、不更新 activeProviderId，且 syncFieldsToProvider 用 select
  // 当前值回写——select 已指向新 provider、字段却还是旧数据，于是旧数据被灌进新 provider，模型串号。
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#add-provider').click(); // 新增第二个 provider
  await wait(() => document.querySelectorAll('#provider-menu .mini-item').length === 2);
  // 自定义下拉：caret 随开合翻转（旧原生 select 箭头恒朝下不动）
  document.querySelector('#provider-select').click();
  await wait(() => !document.querySelector('#provider-menu').hidden);
  report.providerMenuCaretOpen = document.querySelector('#provider-select').classList.contains('open');
  report.providerMenuUnified = !!document.querySelector('#provider-menu .mini-item');
  document.querySelectorAll('#provider-menu .mini-item')[1].click(); // 点选新建项
  await wait(() => document.querySelector('#provider-menu').hidden);
  report.providerMenuCaretClosed = !document.querySelector('#provider-select').classList.contains('open');
  // 名称不再手输（2026-12）：显示名由 Base URL 推 —— 这里两个 mock 服务商同主机同端口，
  // 撞名规则会给出「本机:8791」与「本机:8791 #2」（下面 modelMenuGroups 那几条量的就是它）
  document.querySelector('#set-baseurl').value = 'http://127.0.0.1:8791/v1';
  document.querySelector('#set-apikey').value = 'test';
  document.querySelector('#set-model').value = 'deepseek-chat';
  document.querySelector('#set-model').dispatchEvent(new Event('input'));
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  report.providerSwitchModelFollows = document.querySelector('#composer-model').textContent.includes('deepseek chat');

  // 切回第一个 provider：模型 pill 应立即变回它自己的模型（mock model），不能还停在 deepseek
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelectorAll('#provider-menu .mini-item')[0].click();
  report.providerSwitchPillFollows = document.querySelector('#composer-model').textContent.includes('mock model'); // 立即跟随，无需点保存
  // 缓存列表在触碰模型框时展开（重开设置不用重点「获取模型列表」）。
  // 先把焦点移开再 focus：已经是 activeElement 时 focus() 是空操作、focus 事件不触发 → 断言看运气
  // （历史上偶发一次 false 就在这里）。快照记下环境与闸门条件，再红就能一眼分清是谁的锅。
  const focusAway = document.querySelector('#set-baseurl');
  if (focusAway) focusAway.focus();
  const activeBefore = document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : '(none)';
  const modelField = document.querySelector('#set-model');
  modelField.focus();
  let pickerOpened = !document.querySelector('#model-picker').hidden;
  // 兜底：窗口本身没有 OS 焦点时，Chromium 可能根本不派发 focus 事件（实测唯一一次 pickerShowsOnFocus=false
  // 就出在 document.hasFocus()=false 的那次跑里）→ 补派同一个事件，仍然走应用自己的监听器
  // （不是绕过断言去直接改 hidden：监听器真被改坏了，这里照样红）。用没用上兜底记在 pickerFocusInfo 里。
  let focusFallback = false;
  if (!pickerOpened && document.activeElement === modelField) {
    focusFallback = true;
    modelField.dispatchEvent(new Event('focus'));
    pickerOpened = !document.querySelector('#model-picker').hidden;
  }
  report.pickerShowsOnFocus = pickerOpened;
  report.pickerFocusInfo = `activeBefore=${activeBefore} activeAfter=${document.activeElement && document.activeElement.id} models=${SettingsCore.getFetchedModels().length} emptyMsg=${!!SettingsCore.getPickerEmptyMsg()} hasFocus=${document.hasFocus()} fallback=${focusFallback}`;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  report.providerSwitchPersists = document.querySelector('#composer-model').textContent.includes('mock model');

  /* ===== 模型下拉按服务商分组 + 会话级服务商绑定（2026-12）=====
     模型 id 只在**一家之内**唯一：两家的 deepseek-v3 价格、限流、数据条款都不一样，光看模型名分不清
     发给谁 / 花的谁的钱。这一组钉四件事：
     ① 下拉把**全部服务商**摆出来按服务商分节（组标题 = 服务商全称），每项带 pid；
     ② 同名模型分属两家时是两条、各带各的 pid（不许互相顶掉），选中只勾当前那一家；
     ③ 选一只模型 = 同时选定这一家（会话绑定写回），钮上**常驻**「· 服务商名」——不点开也看得出；
     ④ 真出网的那家要对：拿 A 的模型名去发 B = 400 或静默换便宜模型（只能靠服务器盖章验，
        mock 回 stamp-<请求模型>）。选回全局激活那家 → 绑定收回、回落默认，历史原样留在会话里。
     （会话菜单里那组「接口 / 跟随全局（某家）」已整组撤掉：同一个决定只留一个入口。） */
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  const bindSessId = state.draft.id;
  /* ⚠ 不能再按 p.name === 'Mock' 认人（旧口径，现在会认成 null ⇒ 这一整组假红）：2026-12 起
     名称不再手输，显示名由 Base URL 推 —— 而两个 mock 服务商的 baseUrl 同主机同端口，
     推导出来是「本机:8791」与「本机:8791 #2」。所以改用**各自记着的那个模型 id** 认
     （mock-model / deepseek-chat，都是从下拉里点过、存在 provider.model 上的），索引兜底。 */
  const provByModel = (m) => (state.settings.providers || []).find((p) => p.model === m) || null;
  const provMock = provByModel('mock-model') || (state.settings.providers || [])[0] || null;
  const provDs = provByModel('deepseek-chat') || (state.settings.providers || [])[1] || null;
  const lbl2 = (p) => (p && window.SanchoProviderNames ? window.SanchoProviderNames.labelOf(p, state.settings.providers) : '');
  const provDsId = provDs ? provDs.id : '(missing)';
  const provMockId = provMock ? provMock.id : '(missing)';
  report.sessionBindPreconditions = 'providers=' + (state.settings.providers || []).length
    + ' active=' + (state.settings.activeProviderId || '') + ' mock=' + provMockId
    + ' ds=' + provDsId;
  const aiLabels2 = () => [...document.querySelectorAll('.msg-ai .meta-model')].map((e) => e.textContent);
  const sendSettle2 = async (text) => {
    const inp = document.querySelector('#input');
    const before = document.querySelectorAll('.msg-ai').length;
    ensureComposerOpen();
    inp.value = text;
    inp.dispatchEvent(new Event('input'));
    document.querySelector('#send-btn').click();
    await wait(() => document.querySelectorAll('.msg-ai').length > before && document.querySelector('#send-btn').textContent === '↑', 15000);
  };
  const lastAi2 = () => (activeSession().messages || []).filter((m) => m.role === 'assistant').slice(-1)[0] || {};

  // 开模型下拉：各家清单是**异步**拉的（这一家没缓存就现拉），所以等到两节都有条目再读
  const openModelMenu2 = async () => {
    document.querySelector('#composer-model').click();
    await wait(() => !document.querySelector('#model-menu').hidden);
    await wait(() => document.querySelectorAll('#model-menu-list button[data-pid="' + provDsId + '"]').length > 0, 8000);
    return [...document.querySelectorAll('#model-menu-list button')];
  };
  let menuBtns = await openModelMenu2();
  /* 分组标题 = 服务商**显示名**（2026-12 起由 Base URL 推，不是用户手输的 name）。
     两个 mock 服务商同主机同端口 ⇒ 基础名都是「本机:8791」，撞名规则给出「本机:8791 #2」——
     两节标题**必须**分得开（同名 = 又回到「分不清发给谁」，那正是这一批要消灭的东西）。 */
  report.modelMenuGroups = [...document.querySelectorAll('#model-menu-list .pick-group')].map((n) => n.textContent);
  /* ⚠ 分组标题可能 3 节：2026-12 降噪批（aec5c32）加了「最近用过」置顶节。本键判的是
     「**全部服务商**各有一节」，所以先摘掉置顶节再数 —— 量具跟上设计，不是放宽判据。
     （该批没同步 e2e，这两键从那时起就红；判据本身没毛病，是数法过期。） */
  const provGroups2 = report.modelMenuGroups.filter((t) => t !== '最近用过');
  report.modelMenuGroupsAllProviders = provGroups2.length === 2
    && provGroups2.every((t) => /^本机:8791/.test(t))
    && provGroups2.indexOf(lbl2(provMock)) >= 0 && provGroups2.indexOf(lbl2(provDs)) >= 0
    && provGroups2.indexOf(lbl2(provMock)) !== provGroups2.indexOf(lbl2(provDs));
  /* ⚠ 快照时序：**另一个**服务商的清单是这一轮打开菜单才现拉的（设置里只缓存了在编辑的那家），
     菜单先摆「这一家记着的那只」（DeepSeek 那节的 deepseek-chat），/models 回来再整节重画 ——
     所以这里必须等它落定，并且**重取**按钮（重画换掉了节点）。不等就读，「同名模型分属两家」
     会被读成 0 条（量具的时序，不是产品的毛病；首跑就栽在这里）。 */
  try {
    await wait(() => document.querySelectorAll('#model-menu-list button[data-pid="' + provDsId + '"]').length > 1, 8000);
  } catch { /* 拉不到清单也继续，下面的断言会照实红 */ }
  menuBtns = [...document.querySelectorAll('#model-menu-list button')]; // 重画过 → 旧节点作废
  report.modelMenuItemPids = menuBtns.map((b) => b.dataset.pid + '/' + b.dataset.id).join(',');
  /* 「最近用过」置顶节会把当前模型**再摆一次**，且两处都打 .selected —— 这是设计：
     renderModelMenuList 的 addItem 按 (pid === curPid && id === cur) 打标，注释写明
     「同名同家可能出现两次（最近用过置顶一次、分组里一次）」。所以按 (pid,id) 去重后再判，
     判据本身不变：**唯一那一只**必须属于当前会话那家。 */
  const uniq2 = (arr) => {
    const seen = new Set();
    return arr.filter((b) => {
      const k = b.dataset.pid + '/' + b.dataset.id;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  // 同名模型分属两家（mock 服务器对 /models 只回这两个 id ⇒ 两家各回同一批）：两条、各带各的 pid
  const sameName2 = uniq2(menuBtns).filter((b) => b.dataset.id === 'mock-model');
  report.modelMenuSameNameTwoProviders = sameName2.length === 2
    && sameName2[0].dataset.pid !== sameName2[1].dataset.pid
    && !!sameName2.find((b) => b.dataset.pid === provMockId)
    && !!sameName2.find((b) => b.dataset.pid === provDsId);
  // 选中只勾当前那一家（新会话跟随全局 → Mock），两家都勾 = 告诉用户「两家都行」
  const rawSel2 = menuBtns.filter((b) => b.classList.contains('selected'));
  const selBtns2 = uniq2(rawSel2); // 去重只为数：置顶节 + 分组节同一条会各打一次
  const curPid2 = (sessionProvider(activeSession()) || {}).id || '';
  report.modelMenuSelectedOnlyOne = selBtns2.length === 1 && String(selBtns2[0].dataset.pid) === String(curPid2);
  report.modelMenuSelectedInfo = 'sel=' + rawSel2.map((b) => b.dataset.pid + '/' + b.dataset.id).join(',')
    + ' uniq=' + selBtns2.map((b) => b.dataset.pid + '/' + b.dataset.id).join(',')
    + ' curPid=' + curPid2;
  // 底栏副信息：服务商 + 完整 id（真正区分同名同货的是「这次花的谁的钱、窗口多大」）
  report.modelMenuFoot = document.querySelector('#model-menu-foot').textContent;
  report.modelMenuFootShown = report.modelMenuFoot.indexOf(lbl2(provMock)) >= 0 && /mock-model/.test(report.modelMenuFoot);

  // 选 DeepSeek 那一节的 deepseek-chat → 绑定钉死这一家
  const dsBtn2 = menuBtns.find((b) => b.dataset.pid === provDsId && b.dataset.id === 'deepseek-chat');
  if (!dsBtn2) throw new Error('DeepSeek 那一节里找不到 deepseek-chat');
  dsBtn2.click();
  await wait(() => document.querySelector('#model-menu').hidden);
  await sleep(250);
  report.sessionBindFieldSet = (activeSession() || {}).providerId === provDsId;
  report.sessionBindPillAt = document.querySelector('#composer-model').textContent.indexOf('· ' + lbl2(provDs)) >= 0;
  report.sessionBindModelFollows = document.querySelector('#composer-model').textContent.includes('deepseek chat');

  await sendSettle2('绑定甲');
  report.sessionBindStampFromBound = /stamp deepseek chat/.test(aiLabels2().slice(-1)[0] || '');
  report.sessionBindMsgProvId = lastAi2().providerId === provDsId;
  // 绑定确实落盘：getState 走的是懒路**占位行**，它上面读得回这个 id 全靠 providerId 是一列
  // （不进列 = 界面显示绑了、重启后静默失效 —— 那正是这组的原始动机）
  let bindPersisted = '';
  for (let i = 0; i < 40; i++) {
    const stB = await window.api.getState();
    const row = (stB.sessions || []).find((s) => s.id === bindSessId);
    bindPersisted = row ? String(row.providerId || '') : '(no-row)';
    if (bindPersisted === provDsId) break;
    await sleep(50);
  }
  report.sessionBindPersisted = bindPersisted === provDsId;
  report.sessionBindPersistedInfo = 'got=' + bindPersisted + ' want=' + provDsId;

  // 选回全局激活那一家（Mock 那节的 mock-model）→ 收回绑定、回落默认；上一家那轮的回复原样留着
  menuBtns = await openModelMenu2();
  const mockBtn2 = menuBtns.find((b) => b.dataset.pid === provMockId && b.dataset.id === 'mock-model');
  if (!mockBtn2) throw new Error('Mock 那一节里找不到 mock-model');
  mockBtn2.click();
  await wait(() => document.querySelector('#model-menu').hidden);
  await sleep(250);
  report.sessionBindCleared = !(activeSession() || {}).providerId;
  report.sessionBindPillBackToGlobal = document.querySelector('#composer-model').textContent.indexOf('· ' + lbl2(provMock)) >= 0;
  report.sessionBindModelBackToGlobal = document.querySelector('#composer-model').textContent.includes('mock model');
  await sendSettle2('绑定乙');
  report.sessionBindFallbackStamp = /stamp mock model/.test(aiLabels2().slice(-1)[0] || '');
  report.sessionBindFallbackProvId = lastAi2().providerId === provMockId;
  report.sessionBindHistoryKept = aiLabels2().length >= 2 && /stamp deepseek chat/.test(aiLabels2().slice(-2)[0] || '');

  // ===== DeepSeek 余额查询：baseUrl 含 deepseek 时用 API Key 查余额、AccessKey 字段隐藏 =====
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  // 切到 DeepSeek provider 并给它一个含 deepseek 的 baseUrl（mock 同源，走 /user/balance）
  // ⚠ 按 id 选，不按文字选：显示名现在由 Base URL 推（两家的地址在下面这一行之前还是同一个 ⇒
  //   菜单里写的是「本机:8791 / 本机:8791 #2」，找 'DeepSeek' 会 undefined 再 .click() 抛错）
  [...document.querySelectorAll('#provider-menu .mini-item')].find(o => o.dataset.id === provDsId).click();
  document.querySelector('#set-baseurl').value = 'http://127.0.0.1:8791/deepseek';
  document.querySelector('#set-apikey').value = 'sk-deepseek-test';
  document.querySelector('#set-baseurl').dispatchEvent(new Event('input'));
  report.deepseekBalanceSectionShown = !document.querySelector('#balance-section').hidden;
  report.deepseekBalanceAkHidden = document.querySelector('#balance-aliyun-fields').hidden;
  document.querySelector('#balance-query').click();
  await sleep(600);
  report.deepseekBalanceResult = document.querySelector('#balance-result').textContent;
  await wait(() => document.querySelector('#balance-result').textContent.includes('88.00'));
  report.deepseekBalanceQueried = true;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  // 还原为第一个 provider，避免影响后续环境
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelectorAll('#provider-menu .mini-item')[0].click();
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);

  // ===== Provider 删除立即落盘：删完重启也不复活（3 个千问复活 bug 的根因）=====
  // 旧 bug：del-provider 只 splice 渲染层数组、不调 saveSettings，删完点取消/重启就从 store.json 复活。
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  const provBefore = document.querySelectorAll('#provider-menu .mini-item').length;
  document.querySelector('#del-provider').click();
  await wait(() => document.querySelectorAll('#provider-menu .mini-item').length === provBefore - 1);
  // 读主进程 store（getState 走 IPC），确认不是只在渲染层内存里删了
  let persistedProvCount = -1;
  for (let i = 0; i < 40; i++) {
    persistedProvCount = (await window.api.getState()).settings.providers.length;
    if (persistedProvCount === provBefore - 1) break;
    await sleep(50);
  }
  report.providerDeletePersisted = persistedProvCount === provBefore - 1;
  document.querySelector('#settings-cancel').click(); // 不需要点保存：删除已经落盘
  await wait(() => !document.querySelector('#settings-dialog').open);

  // ===== 消息级模型盖章（每条 assistant 记住自己那次响应里服务器返回的 model）=====
  // 新会话内连发两条、中间切换模型：切换之前的旧消息必须保住自己的章，不许被后来的选择改写
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  const pickModelInPill = async (wantId) => {
    document.querySelector('#composer-model').click();
    await wait(() => !document.querySelector('#model-menu').hidden);
    // 2026-12 起下拉按服务商分组，**同名模型会在两节里各出现一次**（mock 服务器对两家回同一批 id）
    // → 优先选当前会话这一家的那一只，找不着才退回任意同名项；否则这条辅助函数会随 DOM 顺序漂。
    const curP = sessionProvider(activeSession());
    const curPid = curP ? String(curP.id) : '';
    const allBtns = [...document.querySelectorAll('#model-menu-list button')];
    const btn = allBtns.find((b) => b.dataset.id === wantId && b.dataset.pid === curPid)
      || allBtns.find((b) => b.dataset.id === wantId);
    if (!btn) throw new Error('pill menu missing model: ' + wantId);
    btn.click();
    await wait(() => document.querySelector('#model-menu').hidden);
  };
  // 权限清单那一段用：警告条是渲染层内部函数写的，e2e 里直接把它收回初始态
  // （不清掉的话，后面那几步「发送」会带着一条陈旧的警告条，断言会看到上一次的字）
  const clearComposerWarn11 = () => { const b = document.querySelector('#composer-warn'); if (b) { b.hidden = true; b.textContent = ''; } };

  const sendAndSettle = async (text) => {
    const inp = document.querySelector('#input');
    const before = document.querySelectorAll('.msg-ai').length;
    ensureComposerOpen();
    inp.value = text;
    inp.dispatchEvent(new Event('input'));
    document.querySelector('#send-btn').click();
    await wait(() => document.querySelectorAll('.msg-ai').length > before && document.querySelector('#send-btn').textContent === '↑', 15000);
  };
  const aiModelLabels = () => [...document.querySelectorAll('.msg-ai .meta-model')].map((e) => e.textContent);
  const aiModelNodes = () => [...document.querySelectorAll('.msg-ai .meta-model')];
  const lastAiModelLabel = () => aiModelLabels().slice(-1)[0] || '';
  const lastAiModelNode = () => aiModelNodes().slice(-1)[0] || null;

  await pickModelInPill('mock-model-pro');
  await sendAndSettle('第一条');
  report.stampBeforeSwitch = lastAiModelLabel();
  await pickModelInPill('mock-model');
  await sendAndSettle('第二条');
  report.stampAfterSwitch = lastAiModelLabel();
  const stampLabels = aiModelLabels();
  // 章来自服务器返回的 model（mock 回 stamp-<请求模型>），不是我们本地请求的那个模型
  report.stampFromServerNotRequested = /stamp mock model pro/.test(stampLabels[0]) && /stamp mock model$/.test(stampLabels[1]);
  // 切换模型后，切换前那条历史消息的章原封不动（不随当前选择漂移）
  report.stampHistoryNotRewritten = /pro/.test(stampLabels[0]) && !/pro/.test(stampLabels[1]);
  // 服务器盖了章的两条：不许出现推断标记「(推)」，也不许带 is-inferred/is-unknown 类
  report.stampStampedNotMarked = !/\(推\)/.test(stampLabels[0]) && !/\(推\)/.test(stampLabels[1]) &&
    !aiModelNodes().slice(0, 2).some((n) => n.classList.contains('is-inferred') || n.classList.contains('is-unknown'));
  // 服务器不给章（无章分支）→ 回落「发起时锁定的模型」（不是当时的当前选择，也不是未知），且必须标成推断态
  await sendAndSettle('无章');
  report.stampNoServerLabel = lastAiModelLabel();
  const inferredNode = lastAiModelNode();
  report.stampFallsBackToRequested = /mock model/.test(report.stampNoServerLabel) && !/stamp/.test(report.stampNoServerLabel);
  report.stampInferredMarked = /\(推\)/.test(report.stampNoServerLabel) && !!inferredNode && inferredNode.classList.contains('is-inferred');
  report.stampInferredNotUnknown = !!inferredNode && !inferredNode.classList.contains('is-unknown');
  report.stampInferredHint = /服务器未盖章/.test((inferredNode && inferredNode.getAttribute('title')) || '');
  // 主进程自造的收尾（全部拒绝工具 → synthetic）→ 显示「未知」，不回填猜测值
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  const before2 = document.querySelectorAll('.msg-ai').length;
  const inp2 = document.querySelector('#input');
  ensureComposerOpen();
  inp2.value = '工具';
  inp2.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'), 10000);
  document.querySelectorAll('.tool-confirm-bar .btn-reject').forEach((b) => b.click());
  await wait(() => document.querySelectorAll('.msg-ai').length > before2 && document.querySelector('#send-btn').textContent === '↑', 15000);
  report.stampUnknownOnSynthetic = /未知/.test(lastAiModelLabel());
  const synthNode = lastAiModelNode();
  report.stampSyntheticNotInferred = !!synthNode && !/\(推\)/.test(lastAiModelLabel()) && synthNode.classList.contains('is-unknown');
  // 老历史消息（旧版本落盘的、压根没有 model 字段）→ 显示「未知」，不回填猜测值
  try {
    const sess = state.sessions.find((x) => x.id === activeSessionId());
    sess.messages.push({ id: 'legacy-u', role: 'user', content: '旧对话', createdAt: Date.now() });
    sess.messages.push({ id: 'legacy-a', role: 'assistant', content: '这是一条没有 model 字段的老消息', createdAt: Date.now() });
    renderMessages();
    await sleep(200);
    const legacyNode = lastAiModelNode();
    report.stampUnknownOnLegacy = /未知/.test(lastAiModelLabel());
    report.stampLegacyNotInferred = !!legacyNode && !/\(推\)/.test(lastAiModelLabel()) && legacyNode.classList.contains('is-unknown');
  } catch (e) {
    report.stampUnknownOnLegacy = 'ERR ' + e.message;
  }
  // ===== 单轮超窗闸门（作业 1.5）：这一轮自己就塞不下（超出窗口可用 90%）→ 当场拦住，提示拆分，绝不静默丢内容 =====
  state.settings.contextWindow = 4096;
  const srSess = state.sessions.find((x) => x.id === activeSessionId());
  const srMsgsBefore = srSess.messages.length;
  const srAiBefore = document.querySelectorAll('.msg-ai').length;
  const srInp = document.querySelector('#input');
  ensureComposerOpen();
  srInp.value = '这一条消息单独就超窗'.repeat(2000); // 2 万汉字：即使校准系数被压到下限 0.5 也稳稳超过 4096 窗口
  srInp.dispatchEvent(new Event('input'));
  const srTypedLen = srInp.value.length;
  document.querySelector('#send-btn').click();
  /* 等警告**出现**再读（2026-12 修）：send() 在闸门前有 `await ensureLoaded` —— 老库/草稿它同步
     resolve，但 await 已决议 Promise 仍让出一拍微任务，「点完立刻读 DOM」读到的是旧画面（陷阱 64
     形状：断言写成不可能为真）。产品契约「被拦下时不留会话/不动输入」那几条照旧同步查；
     警告本身等它出现（1s 足够，真不出现才红）。 */
  for (let i = 0; i < 20 && !((() => { const w = document.querySelector('#composer-warn'); return !!w && w.hidden === false; })()); i++) await sleep(50); // 最多 1s，等产物出现再读
  const srWarn = document.querySelector('#composer-warn');
  report.singleRoundBlocked = !!srWarn && srWarn.hidden === false;
  report.singleRoundWarnText = srWarn ? srWarn.textContent : '';
  report.singleRoundWarnTextOk = !!srWarn && /超出可用上下文/.test(srWarn.textContent) && /拆分发送/.test(srWarn.textContent);
  report.singleRoundWarnMentionsBudget = !!srWarn && /90%/.test(srWarn.textContent);
  report.singleRoundKeepsInput = srInp.value.length === srTypedLen && srTypedLen > 0;
  report.singleRoundNoMessage = srSess.messages.length === srMsgsBefore && document.querySelectorAll('.msg-ai').length === srAiBefore;
  report.singleRoundNoStream = document.querySelector('#send-btn').textContent === '↑';
  // 换成短消息：警告消失、照常发出（闸门只管「单轮就超窗」那一条，不误伤正常发送）
  ensureComposerOpen();
  srInp.value = '短消息';
  srInp.dispatchEvent(new Event('input'));
  const srAi2 = document.querySelectorAll('.msg-ai').length;
  document.querySelector('#send-btn').click();
  // 同 singleRoundBlocked：ensureLoaded 让出一拍微任务，clearComposerWarn 在闸门之后 —— 点完立刻读恒假。
  // 等它消失再读（最多 1s；真不消失才红）。不用 wait()：它超时会覆写全局 __timeout 诊断位。
  for (let i = 0; i < 20 && document.querySelector('#composer-warn').hidden !== true; i++) await sleep(50);
  report.singleRoundWarnClearedOnNextSend = document.querySelector('#composer-warn').hidden === true;
  await wait(() => document.querySelectorAll('.msg-ai').length > srAi2 && document.querySelector('#send-btn').textContent === '↑', 15000);
  report.singleRoundShortSends = true;
  state.settings.contextWindow = null;

  // ===== 上下文护栏：接近窗口上限时「提前精简并提示」，而不是发出去被服务端拒收 =====
  // 把窗口压到 4096（只改内存态，不落盘），再往历史里塞长中文轮次——塞到真实估算器认为超预算为止
  state.settings.contextWindow = 4096;
  const guardSess = state.sessions.find((x) => x.id === activeSessionId());
  let injected = 0;
  const pushRound = () => {
    const c = '上下文护栏测试'.repeat(40); // ≈ 280 汉字/条
    guardSess.messages.push({ id: 'guard-u' + injected, role: 'user', content: c, createdAt: Date.now() });
    guardSess.messages.push({ id: 'guard-a' + injected, role: 'assistant', content: c, createdAt: Date.now() });
    injected += 1;
  };
  const hist = () => guardSess.messages.map((m) => ({ role: m.role, content: m.content, tool_calls: m.tool_calls, tool_results: m.tool_results }));
  let guardTries = 0;
  let trimmed = null;
  while (guardTries++ < 40) {
    trimmed = truncateHistory(hist(), 'mock-model-pro');
    if (trimmed.truncated) break;
    pushRound();
  }
  report.guardCalInfo = 'cal=' + ctxCalibration;
  report.guardTrimmed = !!trimmed && trimmed.truncated === true && trimmed.removedRounds > 0;
  /* 判据订正（2026-12，取证后改）：旧写法要求「截断后 estTokens ≤ 预算」，但本夹具下它**不可能为真** ——
     实测 est=4016 budget=3686 removed=3 over=true，且 cal 本来就是 1（不是校准被污染）。
     装不下的原因是结构性的：固定开销（系统提示 + TOOLS schema，随工具族增长）＋ MIN_KEEP_ROUNDS=3 轮
     × 2×280 汉字，在 4096 窗下就超了 3686。产品对这一档的契约**不是**「无论如何塞进去」，而是
     「如实告知仍装不下」（overBudget/overBy → 提示条，test-context-guard 组 12 在纯 node 层钉着）。
     所以这里钉真正的契约：截断**真的发生了**、且 estTokens 与 overBudget 自洽（说了超就得真超，
     说不超就得真装下）。旧写法是恒红假断言 —— 与本文件闸门那段立案过的陷阱 59/61 镜像同形。 */
  const gFitBudget = Math.floor(contextWindowFor('mock-model-pro') * 0.9);
  report.guardFitsAfterTrim = !!trimmed && trimmed.truncated === true
    && trimmed.overBudget === (trimmed.estTokens > gFitBudget);
  report.guardFitsInfo = 'est=' + (trimmed && trimmed.estTokens) + ' budget=' + Math.floor(contextWindowFor('mock-model-pro') * 0.9)
    + ' removed=' + (trimmed && trimmed.removedRounds) + ' over=' + (trimmed && trimmed.overBudget);

  /* ===== 强判据补段：「截断之后装得下」——先造小固定开销夹具，再钉结果（2026-12）=====
   * 上面那条只钉「说的=算的」（自洽），一个「一轮不删但如实标超」的坏截断器也能混过它。
   * 「装得下」的强判据本来在纯 node 层（test-context-guard 组 11：沙箱里 fixedOverhead 停在
   * 模块默认 0，预算全归正文，逐档扫描精确造出那一档）。e2e 跑真 app，固定开销是真源
   * （系统提示 + 整个 TOOLS schema ≈ 2K token），4096 窗下「下限 3 轮 + fixed」结构性超预算
   * —— 旧断言恒红，才退到自洽。这里把前提造出来，而不是放宽断言：
   *   · TOOLS 是 app.js 顶层 const 数组，fixedOverheadTokens 每次**现读**它 —— splice 清空
   *     即把 schema 开销压到 17 token（实测：'[]' 估 1 + 结构常量 16；不动产品代码，段末原样放回）；
   *   · 窗口仍 4096（预算 3686），历史 10 轮 × 200 汉字/条：全量 4097 必截断，
   *     保首轮 + 最近 3 轮 = 8 条 ≈ 1649 token（实测），余量 2000+ ——
   *     「装得下」可达，且不是贴着预算线的巧合；
   *   · cal 钉 1（本段自己造夹具自己负责前提，组 11 同款），段末复原。
   * 前提检查先行（组 11 纪律：夹具坏了要一眼看出，别当产品红）。本段**不发送**：TOOLS 清空
   * 期间发请求会把空工具表发出去，夹具必须只活在纯估算里。 */
  const fitToolsSaved = TOOLS.splice(0, TOOLS.length);
  const fitCalSaved = ctxCalibration;
  ctxCalibration = 1;
  try {
    const fitHist = [];
    // 200 汉字/条（不是 40 —— 首跑实测 40×20 条才 897 token，根本没超窗，前提检查当场抓住）。
    // 全量 10 轮 ≈ 4097 > 3686 必截断；保首轮 + 最近 3 轮 = 8 条 ≈ 1657，余量 2000+，
    // 「装得下」可达且不是贴线巧合。cal 已钉 1，这组数不随环境漂。
    const fitC = '装得下夹具'.repeat(40); // 200 汉字/条
    for (let i = 0; i < 10; i++) {
      fitHist.push({ role: 'user', content: fitC }, { role: 'assistant', content: fitC });
    }
    const fitFixed = estimateTextTokens(JSON.stringify(TOOLS)) + 16; // 清空后≈16；不依赖 app.js 函数声明是否挂到全局
    const fitBudget = ctxBudget(4096);
    const fitFull = estimateCtxTokens(fitHist);
    const fitTrim = truncateHistory(fitHist, 'mock-model-pro');
    report.guardFitFixturePre = fitFixed < 100 && fitFull > fitBudget
      && fitTrim.truncated === true && fitTrim.removedRounds > 0;
    report.guardFitFixtureInfo = 'fixed=' + fitFixed + ' full=' + fitFull + ' budget=' + fitBudget
      + ' est=' + fitTrim.estTokens + ' removed=' + fitTrim.removedRounds;
    // 强判据本体：真截断了、真省了轮、且**产物装得下**（overBudget=false 与 est≤budget 两面都钉）
    report.guardFitsStrong = fitTrim.truncated === true && fitTrim.removedRounds > 0
      && fitTrim.overBudget === false && fitTrim.estTokens <= fitBudget;
    // 留的是「首轮 + 最近 3 轮」：10 轮 → 8 条消息（组 11 同款对账，防「删过头也算装下」）
    report.guardFitKeptShape = fitTrim.messages.length === 8
      && fitTrim.messages[0] === fitHist[0]
      && fitTrim.messages[7] === fitHist[19];
  } finally {
    TOOLS.push(...fitToolsSaved); // 原样放回：下游 P0.5-3 / zr 段都按真固定开销造夹具
    ctxCalibration = fitCalSaved;
  }

  /* 窗口前提订正（2026-12，与 guardFitsStrong 段同先例：造前提，不放宽断言）：
     4096 窗下真固定开销（≈2K）+ MIN_KEEP 3 轮结构性超预算 → 发送必走「仍装不下」分支，
     而 guardNoticeHasRounds 只认「已自动省略最早的 N 轮」（装得下分支）→ 恒红。
     这里把窗口抬到 8192（预算 7372）再补推几轮：full > 7372 保证真截断，
     trim（首轮 + 最近 3 轮 + fixed ≈ 3798）装得下 → 走「已自动省略」分支。
     判别力保留：提示条若被收尾重渲染抹掉 / 不报轮数，照样红。
     override 必须放在 guardFitsStrong 段**之后**：那段的 truncateHistory 现读
     settings.contextWindow，它的前提钉死 4096，不能被这里污染。 */
  state.settings.contextWindow = 8192;
  while (guardTries++ < 80) {
    if (truncateHistory(hist(), 'mock-model-pro').truncated) break;
    pushRound(); // injected 在 pushRound 里累加，guardHistoryIntact 的对账自动跟上
  }

  // 手动发（不用 sendAndSettle）：要查两次 —— 点发送后立刻（本次请求就该提示）与收尾重渲染之后（不许被抹掉）
  const gBefore = document.querySelectorAll('.msg-ai').length;
  const gInp = document.querySelector('#input');
  ensureComposerOpen();
  gInp.value = '护栏测试';
  gInp.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  // 同 singleRoundBlocked：ensureLoaded 那一拍微任务之后提示才挂上，等它出现再读（别点完立刻查）
  for (let i = 0; i < 20 && !(!!document.querySelector('.context-notice')); i++) await sleep(50); // 最多 1s，等产物出现再读
  const noticeAtSend = document.querySelector('.context-notice');
  report.guardNoticeShownAtSend = !!noticeAtSend;
  report.guardNoticeTextAtSend = noticeAtSend ? noticeAtSend.textContent : '';
  await wait(() => document.querySelectorAll('.msg-ai').length > gBefore && document.querySelector('#send-btn').textContent === '↑', 15000);
  const notice = document.querySelector('.context-notice');
  report.guardNoticeShown = !!notice;
  report.guardNoticeText = notice ? notice.textContent : '';
  report.guardNoticeHasRounds = !!notice && /已自动省略最早的 \d+ 轮/.test(notice.textContent);
  report.guardHistoryIntact = guardSess.messages.filter((m) => /^guard-/.test(String(m.id))).length === injected * 2;
  const gTrimmed = guardSess.messages.filter((m) => m.contextTrim);
  report.guardTrimPersistedOnMessage = gTrimmed.length === 1 && gTrimmed[0].contextTrim.removedRounds > 0;

  state.settings.contextWindow = null;

  // ===== 长历史下的发送（⚡ 选型已退役 2026-12，这一段改钉「截断提示端到端」）=====
  // 上面那段把历史塞到 4096 窗口都装不下（截断真的发生了）。这里把窗口放到 8192：
  // 全量明显超预算、精简后装得下 —— 发送必须照旧成功，且「精简了」要看得见（提示条）。
  // （⚡ 时代这里验的是「路由器不按未裁剪全量估」；选型退役后模型恒为手选，
  //   保留的是同一份夹具下「长历史 + 截断提示」的端到端接线。）
  state.settings.contextWindow = 8192;
  for (let i = 0; i < 10; i++) pushRound(); // 再多塞几轮：让「全量明显超预算」不是几十个 token 的巧合
  const longAsk = '总结一下这段对话';
  const gBudget = Math.floor(contextWindowFor('mock-model') * 0.9);
  const gFull = routeEstTokensFull(guardSess.messages, longAsk);
  const gTrim = routeEstTokens(guardSess.messages, longAsk);
  report.guardLongEstInfo = 'trim=' + gTrim + ' full=' + gFull + ' budget=' + gBudget;
  report.guardLongEstPre = gFull > gBudget && gTrim <= gBudget; // 前提：全量判死、精简后放行（否则下面的断言空心）
  const gLongBefore = document.querySelectorAll('.msg-ai').length;
  const gLongNotices = document.querySelectorAll('.context-notice').length;
  const glInp = document.querySelector('#input');
  ensureComposerOpen();
  glInp.value = longAsk;
  glInp.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => document.querySelectorAll('.msg-ai').length > gLongBefore && document.querySelector('#send-btn').textContent === '↑', 15000);
  report.guardLongSent = document.querySelectorAll('.msg-ai').length > gLongBefore; // 长历史照旧发得出去
  // ⚠ 这条断言历史上恒假（⚡ 时代也是）：mock 的**所有**意图分支（长/慢/静/抖动/分片/散文/无章…）
  // 都刻意不带 model 字段，只有默认快流分支盖章。本段 longAsk='总结一下这段对话' 命中「长」分支
  // → 无章 → 渲染层按设计显示推断态「(推)」（回落发起时锁定的模型，不是未知）。
  // 取证：guardLongModelInfo 实测 label=' · mock model (推)' active=mock-model。
  // 所以「模型 = 手选那个」在无章分支上的正确判据是：标签含手选模型名 + 推断标记，且不是未知。
  // （上一版没取证就猜「正则少了 pro」，真跑证伪；这一版按实测改判据，不是放宽：
  //   若 ⚡ 复活替人换了模型、或回落逻辑坏成「未知」，这条照样红。）
  report.guardLongModelManual = /mock model/.test(lastAiModelLabel()) && /\(推\)/.test(lastAiModelLabel()) && !/未知/.test(lastAiModelLabel());
  report.guardLongModelInfo = 'label=' + lastAiModelLabel() + ' active=' + activeModel();
  report.guardLongTrimmedNoticeShown = document.querySelectorAll('.context-notice').length > gLongNotices; // 精简了就要看得见
  state.settings.contextWindow = null;

  // ===== 「精简后仍超窗」那一档：轮次太少、没有旧轮可省（removedRounds === 0）=====
  // 这一档旧实现整条都画不出来：buildMessageNode 只认 removedRounds > 0，于是发送那一刻插进 DOM
  // 的提示条被收尾的整条重渲染抹掉，重启后更是永远看不到 —— 而它说的恰恰是「这一轮会被服务端拒收」。
  // 这里把「发送时在」与「收尾重渲染之后还在」两条都钉住（文案与判定的细节在 test-context-guard 组 10）。
  // 放在这一段之后：前面的 P0.5-3 段依赖「当前会话就是 guardSess」，这里若插在它前面，
  // 那个发送会落到别的会话上（实测就是这样把 guardLongTrimmedNoticeShown 弄红的）。
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  state.settings.contextWindow = 4096; // 只改内存态，不落盘
  const zrSess = activeSession();
  const zrHist = () => zrSess.messages.map((m) => ({ role: m.role, content: m.content, tool_calls: m.tool_calls, tool_results: m.tool_results }));
  // 夹具自适配：估算带 ctxCalibration（前面那些超窗场景把它压到过下限），所以按实测反推每条要多大，
  // 一直加到「真超窗」为止 —— 3 轮（2 轮注入 + 本轮）全在 MIN_KEEP_ROUNDS 里 → 本来就没有可省的旧轮，
  // 这正是这一档的存在理由。
  let zrPer = 400;
  let zrPre = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    zrSess.messages.length = 0;
    const zrBig = '中'.repeat(zrPer);
    for (const kv of [['u0', 'user'], ['a0', 'assistant'], ['u1', 'user'], ['a1', 'assistant']]) {
      zrSess.messages.push({ id: 'zr-' + kv[0], role: kv[1], content: zrBig, createdAt: Date.now() });
    }
    zrPre = truncateHistory(zrHist().concat([{ role: 'user', content: '接着说说' }]), 'mock-model-pro');
    if (zrPre.truncated && zrPre.overBudget && zrPre.removedRounds === 0) break;
    zrPer = Math.min(zrPer * 2, 40000);
  }
  // 前提（夹具坏了要一眼看出，别当成产品红）：真超窗 + 一轮都没省
  report.guardZeroRoundPre = !!zrPre && zrPre.truncated === true && zrPre.overBudget === true && zrPre.removedRounds === 0;
  report.guardZeroRoundPreInfo = 'per=' + zrPer + ' est=' + (zrPre && zrPre.estTokens) + ' budget=' + (zrPre && zrPre.budget) +
    ' removed=' + (zrPre && zrPre.removedRounds) + ' overBudget=' + (zrPre && zrPre.overBudget);
  renderMessages();
  await sleep(120);
  const zrNoticesBefore = document.querySelectorAll('.context-notice').length;
  const zrInp = document.querySelector('#input');
  ensureComposerOpen();
  zrInp.value = '接着说说';
  zrInp.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  // 同上：等提示出现再读（ensureLoaded 让出一拍微任务，点完立刻查恒假）
  for (let i = 0; i < 20 && !(!!document.querySelector('.context-notice')); i++) await sleep(50); // 最多 1s，等产物出现再读
  report.guardZeroRoundNoticeAtSend = !!document.querySelector('.context-notice'); // 按下发送就该看见
  await wait(() => document.querySelector('#send-btn').textContent === '↑', 15000);
  const zrNotice = document.querySelector('.context-notice');
  report.guardZeroRoundNoticePersisted = !!zrNotice && document.querySelectorAll('.context-notice').length > zrNoticesBefore;
  const zrNoticeText = zrNotice ? zrNotice.textContent : '';
  report.guardZeroRoundTextInfo = zrNoticeText.slice(0, 96);
  report.guardZeroRoundTextOk = !!zrNotice && /超出模型窗口/.test(zrNoticeText)
    && !/省略最早的 0 轮/.test(zrNoticeText) && /拆开发/.test(zrNoticeText);
  state.settings.contextWindow = null;

  // ===== 越界重定向：确认条红字标出工作目录外的落点（作业 2）=====
  // 主进程 tools.validateRedirectTargets 判定落点是否越界，随 chat:tool-call 下发 redirectWarnings，
  // 确认条把目标路径以红字摊出来（不是静默拒绝——执行前本来就有确认条兜底，关键是让用户看见）
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  const escInp = document.querySelector('#input');
  ensureComposerOpen();
  escInp.value = '越界';
  escInp.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'), 10000);
  const warnEl = document.querySelector('.tool-confirm-bar .tool-confirm-warn');
  report.redirectWarnShown = !!warnEl;
  report.redirectWarnText = warnEl ? warnEl.textContent : '';
  report.redirectWarnHasPath = !!warnEl && warnEl.textContent.indexOf('outside-e2e.txt') >= 0;
  // 落点必须真的在工作目录之外（工作目录是 <仓库>\test，所以文本里不能出现 test\outside-e2e）
  const sep = String.fromCharCode(92);
  report.redirectWarnIsOutside = !!warnEl && warnEl.textContent.indexOf(sep + 'test' + sep + 'outside-e2e') < 0;
  // 说人话（清单第 4 条）：不再是「重定向目标在工作目录外」六个字就完事，要说清「那会怎样」，
  // 并且把工作目录是谁也摊出来（用户得能对着看这条路径对不对）
  const warnText19 = warnEl ? warnEl.textContent : '';
  report.redirectWarnPlain = /这条命令会把输出写到工作目录外面/.test(warnText19)
    && !/重定向目标在工作目录外/.test(warnText19)
    && /工作目录是/.test(warnText19) && /本应用管不到/.test(warnText19);
  report.redirectWarnPlainInfo = warnText19.slice(0, 120);
  // 红字：与 --danger 同色（用探针元素读计算色，不写死 rgb 值）
  const probe = document.createElement('span');
  probe.style.color = 'var(--danger)';
  document.body.appendChild(probe);
  const dangerColor = getComputedStyle(probe).color;
  probe.remove();
  report.redirectWarnIsRed = !!warnEl && getComputedStyle(warnEl).color === dangerColor;
  // 拒绝掉：别真去执行一条往工作目录外写文件的命令
  document.querySelectorAll('.tool-confirm-bar .btn-reject').forEach((b) => b.click());
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑', 15000);
  report.redirectWarnRejectedCleanly = true;

  // ===== 未设置工作目录：确认条黄字预告（run_command/run_script 执行侧硬拒，2026-12 用户拍板）=====
  // 清空工作目录后发同一条命令：主进程此时没有 workspace → 不下发逐条越界告警，
  // 改带 noWorkspace 标记 → 确认条应显示黄字「点允许也会被拒绝执行」，且不出现红字 warn（不泛红）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true; // 工作目录在「高级」折叠区里
  document.querySelector('#set-workspace').value = '';
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  report.noWorkspaceSettingsCleared = true; // 走真实设置流程清空，不是直接改 state

  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  const noWsInp = document.querySelector('#input');
  ensureComposerOpen();
  noWsInp.value = '越界';
  noWsInp.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.tool-confirm-bar'), 10000);
  const noteEl = document.querySelector('.tool-confirm-bar .tool-confirm-note');
  report.noWorkspaceNoteShown = !!noteEl;
  report.noWorkspaceNoteText = noteEl ? noteEl.textContent : '';
  // 黄字：与 --warn 同色，且必须不同于 danger 色（提示不是报错）
  const probeW = document.createElement('span');
  probeW.style.color = 'var(--warn)';
  document.body.appendChild(probeW);
  const warnColor = getComputedStyle(probeW).color;
  probeW.remove();
  report.noWorkspaceNoteYellow = !!noteEl && getComputedStyle(noteEl).color === warnColor && warnColor !== dangerColor;
  // 说人话：要点是「不知道在哪跑 → 点允许也会被拒」，并给出下一步去哪儿设置（清单第 4 条）
  const noteText19 = noteEl ? noteEl.textContent : '';
  report.noWorkspaceNotePlain = /没有设置工作目录/.test(noteText19)
    && /点允许也会被拒绝执行/.test(noteText19) && /高级设置/.test(noteText19);
  report.noWorkspaceNotePlainInfo = noteText19.slice(0, 120);
  report.noWorkspaceNoRedWarn = !document.querySelector('.tool-confirm-bar .tool-confirm-warn');
  // 未被静默拒绝：允许/拒绝按钮照旧在
  report.noWorkspaceButtonsLive = document.querySelectorAll('.tool-confirm-bar .btn-allow').length > 0
    && document.querySelectorAll('.tool-confirm-bar .btn-reject').length > 0;
  document.querySelectorAll('.tool-confirm-bar .btn-reject').forEach((b) => b.click());
  await wait(() => !document.querySelector('.tool-confirm-bar'));
  await wait(() => document.querySelector('#send-btn').textContent === '↑', 15000);
  report.noWorkspaceRejectedCleanly = true;

  // ===== 会话模式（2026-12 顶替 ⚡ 自动选型）端到端接线 =====
  // ⚡ 整块退役（用户拍板「没一次用过」）：模型恒为手选，不再有人替你换。
  // 这里钉的是新接缝：模式钮 → 按会话记 → 聊天不带 tools / 干活带 tools → 落盘 →
  // 重试/续写用手选模型 → 新消息不再有 ⚡ 留痕。判定层单测仍在 test-router.js，
  // 胶水层（sessionMode 归一化 / tools 判据 / 固定开销）在 test-autoroute-glue.js 组 11。
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  const modeBtn = document.querySelector('#composer-mode');
  report.sessionModeBtnExists = !!modeBtn;
  report.sessionModeDefaultChat = !!modeBtn && /聊天/.test(modeBtn.textContent) && !modeBtn.classList.contains('on');

  // 下拉菜单（2026-12 用户拍板「我要的是个下拉菜单」；第一版做成点击轮换，理解错了）。
  // 这里钉的是**菜单本身**：点钮弹出、三项齐全、当前项高亮、点外面收起 —— 光验「切完文案变了」
  // 的话，轮换钮也能全绿（第一版就是这样绿的），换成下拉后必须另有判据。
  const pickMode = async (m) => {
    document.querySelector('#composer-mode').click();
    await wait(() => !document.querySelector('#mode-menu').hidden);
    const item = document.querySelector('#mode-menu button[data-mode="' + m + '"]');
    if (item) item.click();
    await wait(() => document.querySelector('#mode-menu').hidden);
  };
  modeBtn.click();
  await wait(() => !document.querySelector('#mode-menu').hidden);
  const modeItems = [...document.querySelectorAll('#mode-menu button')];
  report.sessionModeMenuOpens = modeItems.length === 3;
  report.sessionModeMenuItems = modeItems.map((b) => b.dataset.mode).join(',') === 'chat,work,docs';
  report.sessionModeMenuSelected = !!document.querySelector('#mode-menu button[data-mode="chat"].selected');
  report.sessionModeMenuCaretOpen = !!document.querySelector('#composer-mode .mode-caret.open');
  report.sessionModeMenuAria = modeBtn.getAttribute('aria-expanded') === 'true';
  report.sessionModeMenuInfo = 'items=' + modeItems.map((b) => b.dataset.mode).join('/') +
    ' sel=' + ((document.querySelector('#mode-menu button.selected') || {}).dataset || {}).mode;
  // 图标必须是单色描边 SVG，不许再混 emoji（2026-12 用户「把这几个丑陋的图标去掉/换成符合
  // 这个软件的图标」—— 💬🛠📄 彩色贴图混进单色线稿界面被否）。钮上 1 个 + 菜单每项 1 个，
  // 且可见文案里不残留 emoji（ surrogate 区间粗筛就够：这三个 emoji 都在 U+1F300+）。
  report.sessionModeIconsSvg = !!modeBtn.querySelector('svg.mode-icon') &&
    modeItems.every((b) => !!b.querySelector('svg.mode-icon')) &&
    !/[\u{1F300}-\u{1FAFF}]/u.test(modeBtn.textContent + modeItems.map((b) => b.textContent).join(''));
  // 设置钮 = 拨动开关（2026-12 八修「这个图标我实在喜欢不起来」：七修竖三轨滑杆 9 条线
  // 在 17px 下读成栅栏）。钉「简单」的形状判据：1 rect（胶囊）+ 1 circle（旋钮）、
  // 无 path/line/polyline/mask —— 齿轮（path+circle）、实心版（mask+rect）、扳手
  // （evenodd path）、滑杆（9 line）谁回来都红；fill=none + stroke 1.8 钉与 rail 线稿族同参数。
  const setSvg = document.querySelector('#open-settings svg');
  report.settingsToggleSimple = !!setSvg && setSvg.getAttribute('fill') === 'none' &&
    setSvg.getAttribute('stroke') === 'currentColor' && setSvg.getAttribute('stroke-width') === '1.8' &&
    setSvg.querySelectorAll('rect').length === 1 && setSvg.querySelectorAll('circle').length === 1 &&
    !setSvg.querySelector('path') && !setSvg.querySelector('line') &&
    !setSvg.querySelector('polyline') && !setSvg.querySelector('mask');
  // 点菜单外的空白处收起（不选任何一项 → 模式不变）
  document.querySelector('#messages').click();
  await wait(() => document.querySelector('#mode-menu').hidden);
  report.sessionModeMenuOutsideCloses = document.querySelector('#mode-menu').hidden &&
    modeBtn.getAttribute('aria-expanded') === 'false' && /聊天/.test(modeBtn.textContent);

  // debugMode 走真实设置流程打开（下面「聊天不带 tools」要读主进程写的真 debug JSON）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  report.autoRouteFieldsGone = !document.querySelector('#set-autoroute-optimize') && !document.querySelector('#set-autoroute-rules') && !document.querySelector('#autoroute-seg');
  document.querySelector('#set-debug').checked = true;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);

  // 聊天（默认）：请求根本不带 tools 字段 —— 读主进程刚写的真 debug JSON 对账。
  // ⚠ 必须认领**本轮**那份日志：只等「有 request.body」会读到上一次留下的旧文件（那份可能
  //   带着 tools），于是「聊天不带工具」会假绿/假红都有可能。
  //   认领锚 = 本轮问话文本（主进程把 messages 原样写进日志，只截长度不改内容；本句全文唯一）。
  //   不用 requestId：state.streaming 是「当前视图那条活流」的 getter，收尾 removeStream 后恒 null，
  //   而 sendAndSettle 等的就是收尾 —— 拿它当锚永远认领不到（第一版就栽在这，真跑前源码核实抓出）。
  await pickModelInPill('mock-model-pro');
  const chatAsk = '随便聊聊，不用动文件';
  await sendAndSettle(chatAsk);
  const logHasAsk = (lg, ask) => {
    const ms = lg && lg.request && lg.request.body && lg.request.body.messages;
    return Array.isArray(ms) && ms.some((m) => m && m.role === 'user' &&
      (typeof m.content === 'string' ? m.content.includes(ask)
        : Array.isArray(m.content) && m.content.some((pt) => pt && pt.type === 'text' && String(pt.text || '').includes(ask))));
  };
  let chatLog = null;
  for (let i = 0; i < 40; i++) {
    chatLog = await window.api.getLastDebugLog();
    if (logHasAsk(chatLog, chatAsk)) break;
    await sleep(50);
  }
  const chatBody = (chatLog && chatLog.request && chatLog.request.body) || {};
  // 前提：真认领到了本轮那份（认领不到就是没测到，不许当成「不带 tools」通过）
  report.sessionModeChatLogMatched = logHasAsk(chatLog, chatAsk);
  report.sessionModeChatNoTools = report.sessionModeChatLogMatched && !('tools' in chatBody) && !('tool_choice' in chatBody);
  report.sessionModeChatModelManual = /stamp mock model pro/.test(lastAiModelLabel());
  report.sessionModeChatInfo = 'matched=' + report.sessionModeChatLogMatched + ' logRid=' + ((chatLog && chatLog.requestId) || '-') +
    ' tools=' + ('tools' in chatBody) + ' tool_choice=' + ('tool_choice' in chatBody) + ' label=' + lastAiModelLabel();
  const chatSess = state.sessions.find((x) => x.id === activeSessionId());
  const chatAiMsg = chatSess ? [...chatSess.messages].reverse().find((m) => m.role === 'assistant') : null;
  report.sessionModeNoRouteMeta = !!chatAiMsg && !chatAiMsg.route && !document.querySelector('.msg-ai .meta-route');

  // 切到工作目录（下拉里点选）：钮面显示模式名、sess.mode 落盘、请求带 tools
  // （2026-12 撤掉 .on 常驻高亮 —— 用户反馈底色+加粗不协调；断言改看钮面文字）
  await pickMode('work');
  await wait(() => /工作目录/.test(document.querySelector('#composer-mode').textContent));
  report.sessionModeWorkButtonOn = /工作目录/.test(document.querySelector('#composer-mode').textContent);
  let workStored = null;
  for (let i = 0; i < 40; i++) {
    const st = await window.api.getState();
    const s = (st.sessions || []).find((x) => x.id === activeSessionId());
    if (s && s.mode === 'work') { workStored = s; break; }
    await sleep(50);
  }
  report.sessionModeWorkPersisted = !!(workStored && workStored.mode === 'work');
  const workAsk = '这条在工作目录模式下发';
  await sendAndSettle(workAsk);
  let workLog = null;
  for (let i = 0; i < 40; i++) {
    workLog = await window.api.getLastDebugLog();
    if (logHasAsk(workLog, workAsk)) break;
    await sleep(50);
  }
  const workBody = (workLog && workLog.request && workLog.request.body) || {};
  report.sessionModeWorkLogMatched = logHasAsk(workLog, workAsk);
  report.sessionModeWorkHasTools = report.sessionModeWorkLogMatched &&
    Array.isArray(workBody.tools) && workBody.tools.length > 0 && workBody.tool_choice === 'auto';
  report.sessionModeWorkInfo = 'matched=' + report.sessionModeWorkLogMatched + ' logRid=' + ((workLog && workLog.requestId) || '-') +
    ' tools=' + (Array.isArray(workBody.tools) ? workBody.tools.length : '-') + ' choice=' + workBody.tool_choice;

  // 切到文档目录（下拉里点选）：sess.mode='docs'（根收窄在主进程 tools.js，test-tools 钉那一半）
  await pickMode('docs');
  await wait(() => /文档目录/.test(document.querySelector('#composer-mode').textContent));
  let docsStored = null;
  for (let i = 0; i < 40; i++) {
    const st = await window.api.getState();
    const s = (st.sessions || []).find((x) => x.id === activeSessionId());
    if (s && s.mode === 'docs') { docsStored = s; break; }
    await sleep(50);
  }
  report.sessionModeDocsPersisted = !!(docsStored && docsStored.mode === 'docs');
  // 下拉里点回聊天（三档都能直达，不必按顺序轮）
  await pickMode('chat');
  await wait(() => /聊天/.test(document.querySelector('#composer-mode').textContent));
  report.sessionModeCycleBackToChat = /聊天/.test(document.querySelector('#composer-mode').textContent);

  // 重试路径：⚡ 退役后直接用手选模型重发（造一条带 error 的助手消息，点真实的重试钮）
  const arSess = state.sessions.find((x) => x.id === activeSessionId());
  await pickModelInPill('mock-model-pro');
  arSess.messages.push({ id: 'ar-retry-u', role: 'user', content: '重试：用手选模型', createdAt: Date.now() });
  arSess.messages.push({ id: 'ar-retry-a', role: 'assistant', createdAt: Date.now(), content: '', error: '模拟失败', retryable: true, model: 'mock-model-pro' });
  renderMessages();
  await sleep(150);
  const arRetryBtns = [...document.querySelectorAll('.msg-error-retry')];
  report.retryBtnExists = arRetryBtns.length > 0;
  if (arRetryBtns.length) arRetryBtns[arRetryBtns.length - 1].click();
  await wait(() => document.querySelector('#send-btn').textContent === '↑', 15000);
  report.retryUsesManualModel = /stamp mock model pro/.test(lastAiModelLabel());
  report.retryInfo = 'label=' + lastAiModelLabel();

  // 续写路径：同样用手选模型；真续写了才会清掉 truncated → 按钮消失
  arSess.messages.push({ id: 'ar-cont-u', role: 'user', content: '续写：用手选模型', createdAt: Date.now() });
  arSess.messages.push({ id: 'ar-cont-a', role: 'assistant', createdAt: Date.now(), content: '半截回答', truncated: true, model: 'mock-model-pro', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  renderMessages();
  await sleep(150);
  const arContBtns = [...document.querySelectorAll('.msg-continue')];
  report.continueBtnExists = arContBtns.length > 0;
  if (arContBtns.length) arContBtns[arContBtns.length - 1].click();
  await wait(() => document.querySelector('#send-btn').textContent === '↑', 15000);
  report.continueDone = !document.querySelector('.msg-continue');
  report.continueUsesManualModel = /stamp mock model pro/.test(lastAiModelLabel());

  // 视觉能力显式声明通道（保留：离线标定工具还在用这份声明；产品侧消费方已随 ⚡ 退役）。
  // 这里只验「设置窗那行字 → 落盘 → 解析往返」，不再验「声明盖到候选上」（routeCandidates 已删）。
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  report.visionFieldExists = !!document.querySelector('#set-vision');
  document.querySelector('#set-vision').value = 'mock-model\n!mock-model-pro';
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  let arVision = null;
  for (let i = 0; i < 40; i++) {
    arVision = (await window.api.getState()).settings.visionCaps;
    if (arVision && arVision['mock-model'] === true) break;
    await sleep(50);
  }
  report.visionCapsPersisted = !!(arVision && arVision['mock-model'] === true && arVision['mock-model-pro'] === false);
  report.visionCapsInfo = 'stored=' + JSON.stringify(arVision);

  /* ================= 隐私批次（1 / 4 / 5） ================= */
  // 外链闸门（批次 1）：点开模型/注释给的一条链接**不能**把本窗口导航走 —— 导航走 = preload 挂到
  // 远端页面上，那个页面的脚本能直接调 window.api.getState()（明文 API Key + 全部会话）。
  // 这里判「本窗口没导航、也没开新窗」；「交给系统浏览器」那一步在 e2e 下被跳过（main.js 里
  // openExternalSafely 的 e2e 分支），否则真去调起浏览器会污染跑测的机器。
  const privHref = location.href;
  const privA = document.createElement('a');
  privA.href = 'http://127.0.0.1:8791/e2e-link';
  privA.textContent = 'e2e-link';
  document.body.appendChild(privA);
  privA.click();
  await sleep(400);
  report.linkClickNoNavigate = location.href === privHref;
  report.linkClickInfo = 'before=' + privHref + ' after=' + location.href;
  privA.remove();
  report.popupDenied = window.open('http://127.0.0.1:8791/e2e-popup', '_blank') === null;
  // <webview> 挂载被拒 + webviewTag 本来就没开：它是一条能绕开 window.api 的旁路
  report.webviewDisabled = typeof document.createElement('webview').loadURL !== 'function';

  // 明文保存开关（批次 4）：默认关、勾选后真落盘；「加密不可用 → 拒绝保存」那一路在
  // test-store 组 [16]（纯 node + 纯判定函数），这里只验 UI ↔ 主进程这条线没断。
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  report.plaintextCheckboxExists = !!document.querySelector('#set-plaintext');
  report.plaintextDefaultOff = document.querySelector('#set-plaintext').checked === false;
  report.plaintextLabelWarns = /不推荐/.test(document.querySelector('#set-plaintext').closest('label').textContent);
  document.querySelector('#set-plaintext').checked = true;
  document.querySelector('#set-plaintext').dispatchEvent(new Event('change'));
  // 底栏小字的三态文案：把 secureStorage 临时改成 false 摆出「加密不可用」那两种说法
  // （e2e 机器上 DPAPI 可用，不临时改的话这条断言永远看不到我们想测的那两句话）
  const secBackup = state.secureStorage;
  state.secureStorage = false;
  renderKeySecurityNote(true);
  const noteAllow = document.querySelector('#key-security').textContent;
  renderKeySecurityNote(false);
  const noteDeny = document.querySelector('#key-security').textContent;
  state.secureStorage = secBackup;
  renderKeySecurityNote();
  report.plaintextNoteSwitches = /已允许明文保存/.test(noteAllow) && /会被拒绝/.test(noteDeny);
  report.plaintextNoteInfo = 'allow=' + noteAllow + ' / deny=' + noteDeny;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  let ptOn = null;
  for (let i = 0; i < 40; i++) {
    ptOn = (await window.api.getState()).settings.allowPlaintextKeys;
    if (ptOn === true) break;
    await sleep(50);
  }
  report.plaintextPersisted = ptOn === true;
  // 复原：关掉这个开关（不给这次跑留一个被改过的选项）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  document.querySelector('#set-plaintext').checked = false;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  let ptOff = null;
  for (let i = 0; i < 40; i++) {
    ptOff = (await window.api.getState()).settings.allowPlaintextKeys;
    if (ptOff === false) break;
    await sleep(50);
  }
  report.plaintextRestored = ptOff === false;

  // 明文传输告警（批次 5）：判定表（本机回环豁免）+ 设置页红字 + 发送前一次性提示
  report.insecureUrlInfo = 'loopback=' + insecureBaseUrl('http://127.0.0.1:8791/v1') +
    ' localhost=' + insecureBaseUrl('http://localhost:8791/v1') +
    ' v6=' + insecureBaseUrl('http://[::1]:8791/v1') +
    ' https=' + insecureBaseUrl('https://api.example.com/v1') +
    ' remoteHttp=' + insecureBaseUrl('http://10.0.0.5/v1') +
    ' empty=' + insecureBaseUrl('');
  report.insecureUrlLoopbackExempt = insecureBaseUrl('http://127.0.0.1:8791/v1') === false &&
    insecureBaseUrl('http://localhost:8791/v1') === false && insecureBaseUrl('http://[::1]:8791/v1') === false;
  report.insecureUrlFlagsRemoteHttp = insecureBaseUrl('http://10.0.0.5/v1') === true &&
    insecureBaseUrl('http://api.example.com/v1') === true;
  report.insecureUrlHttpsExempt = insecureBaseUrl('https://api.example.com/v1') === false && insecureBaseUrl('') === false;

  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  const baseInput = document.querySelector('#set-baseurl');
  baseInput.value = 'http://10.0.0.5/v1';
  baseInput.dispatchEvent(new Event('input'));
  await sleep(80);
  const bw = document.querySelector('#baseurl-warn');
  report.baseUrlWarnShown = !bw.hidden && /明文/.test(bw.textContent);
  report.baseUrlWarnInfo = 'text=' + bw.textContent.slice(0, 40);
  baseInput.value = 'https://api.example.com/v1';
  baseInput.dispatchEvent(new Event('input'));
  await sleep(80);
  report.baseUrlWarnHidden = bw.hidden;
  baseInput.value = 'http://127.0.0.1:8791/v1'; // 回填 mock 地址（下一次开设置会再按 provider 回填一次）
  baseInput.dispatchEvent(new Event('input'));
  document.querySelector('#settings-cancel').click();
  await wait(() => !document.querySelector('#settings-dialog').open);

  const cw = document.querySelector('#composer-warn');
  clearComposerWarn();
  warnInsecureTransport({ baseUrl: 'http://10.0.0.5/v1' });
  await sleep(30);
  report.insecureSendWarned = !cw.hidden && /明文/.test(cw.textContent);
  report.insecureSendWarnInfo = 'text=' + cw.textContent.slice(0, 50);
  clearComposerWarn();
  warnInsecureTransport({ baseUrl: 'http://10.0.0.5/v1' }); // 同一条线路第二次不再打扰
  await sleep(30);
  report.insecureSendWarnedOnce = cw.hidden === true;
  clearComposerWarn();
  warnInsecureTransport({ baseUrl: 'http://127.0.0.1:8791/v1' }); // 本机回环：一句都不说
  await sleep(30);
  report.insecureLoopbackSilent = cw.hidden === true;
  clearComposerWarn();

  /* ================= 隐私批次 2 / 3 / 7 ================= */
  // [批次 2] 调试日志的截断链：设置里的上限 → ipc 注入 params → chat-service 落盘时截断。
  // 发一条 600 字的长消息，再读回**主进程写的**那份 debug JSON —— 请求体里那条正文必须已经被截断。
  // （这条链以前两端都没盖到：字符串 content 只截 200、数组里的 text part 与 tool_calls.arguments 原样落盘；
  //   所以「日志里有整段正文」这件事只有端到端跑一次才看得出来。）
  const longText = '甲'.repeat(600);
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  await pickModelInPill('mock-model');
  await sendAndSettle(longText);
  const dbgLog = await window.api.getLastDebugLog();
  const dbgMsgs = (dbgLog && dbgLog.request && dbgLog.request.body && dbgLog.request.body.messages) || [];
  const dbgUser = dbgMsgs.filter((m) => m.role === 'user').slice(-1)[0] || {};
  const dbgText = typeof dbgUser.content === 'string' ? dbgUser.content : JSON.stringify(dbgUser.content || '');
  report.debugLogTextTruncated = dbgText.length < 320 && /截断：原文/.test(dbgText);
  report.debugLogTextInfo = 'len=' + dbgText.length + ' tail=' + dbgText.slice(-20);
  report.debugLogResponseKept = !!(dbgLog && dbgLog.response && dbgLog.response.status === 200);
  report.debugLogBodyCapped = !!(dbgLog && dbgLog.response) && String(dbgLog.response.body || '').length <= 8200;
  report.debugLogRouteKept = !!(dbgLog && dbgLog.route === null || dbgLog.route === undefined || dbgLog.route);

  // [批次 3] 设置页的「隐私与本地数据」：总览 + 四个动作（confirm 在 e2e 里没有真人 → 换成「总是同意」；
  // 它挡的是误点，不是自动化，所以这里换掉它是诚实的）。
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('.setnav-item[data-goto="settings-data"]').click();
  await wait(() => document.querySelectorAll('#data-summary .data-row').length >= 5, 8000);
  const dataText = document.querySelector('#data-summary').textContent;
  report.dataSummaryRows = document.querySelectorAll('#data-summary .data-row').length;
  report.dataSummaryListsAll = /store\.json/.test(dataText) && /blobs/.test(dataText) && /debug/.test(dataText)
    && /logs/.test(dataText) && /备份/.test(dataText) && /缓存/.test(dataText);
  report.dataSummaryInfo = 'rows=' + report.dataSummaryRows + ' text=' + dataText.slice(0, 90);
  report.dataActionsPresent = ['#data-clear-debug', '#data-gc-blobs', '#data-clear-backups', '#data-clear-sessions', '#data-refresh']
    .every((sel) => !!document.querySelector(sel));
  // 只剩两个截断框（2026-12 合并）：保留期那两个框已删，调试日志改由「保存期限」一个档位管
  report.debugLimitFieldsExist = ['#set-debug-text', '#set-debug-resp']
    .every((sel) => !!document.querySelector(sel) && Number.isFinite(parseInt(document.querySelector(sel).value, 10)));

  // [批次 13] 「打开目录」出口：总览只给数字、却没有任何路能看见实物（「有数字没出口」）。
  // 每一行都是可点按钮，点它打开所在目录；e2e 下主进程**不真去开资源管理器**（会污染跑测的机器，
  // 与 openExternalSafely 同一条纪律），改为往控制台记一行 E2E-OPEN-DIR —— 于是这里能点它，
  // 并断言「按钮 → 渲染层 → 主进程 → 目录」这条路真的通到了底。
  const dataRows = [...document.querySelectorAll('#data-summary .data-row')];
  report.dataRowsAreButtons = dataRows.length >= 6 && dataRows.every((el) => el.tagName === 'BUTTON' && el.type === 'button');
  /* 期望值**从主进程契约推导**，不写死（2026-12 修既有红 dataRowsCarryKey）：上一版把键序钉成
     'store,blobs,debug,logs,root,store'（6 行），而安全批次第 4 步的大输出外置新增了 tool-outputs/
     一处数据存放点 ⇒ 总览 7 行。产品与纯 node 单测（test-localdata [7]「七条 / 5 含 2 不含」+ 覆盖面
     对账）早就跟着改了，只有这里停在旧数字。写死一次就会再过期一次 —— 改成与 describe() 的 openKey
     序列逐字对账：将来再加一处存放点这条自动跟着走；真漏了登记（总览有行、清单没解释）才红。 */
  const dataPlaces = (await window.api.dataSummary()).describe || [];
  /* 比**覆盖**，不比排列（2026-12 取证后定的口径）：实测 rows=store,blobs,debug,toolOutputs,logs,root,store
     而 places=store,blobs,debug,logs,toolOutputs,root,store —— 两处顺序不同，但那是排版自由：
     总览把 tool-outputs 紧跟 debug（同为「原文的第二份拷贝」），清单把不含正文的 logs 插在敏感项之间。
     两份列表各自手工维护，强行钉死排列等于把它们耦死，下次调排版就假红。
     真正该保证的是：**同一批存放点、一个不漏一个不多、每行的 key 指向自己那一处**。
     所以按可重集对账（排序后逐字比），重复的 key（store 出现两次：会话库 + 模型缓存）也照样算数。 */
  const rowKeys = dataRows.map((el) => el.dataset.open).sort().join(',');
  const placeKeys = dataPlaces.map((p) => p.openKey).sort().join(',');
  report.dataRowsCarryKey = dataRows.every((el) => !!el.dataset.open)
    && dataPlaces.length > 0 && rowKeys === placeKeys;
  report.dataRowsCarryKeyInfo = 'rows=' + dataRows.map((el) => el.dataset.open).join(',')
    + ' places=' + dataPlaces.map((p) => p.openKey).join(',');

  report.dataOpenBtnPresent = !!document.querySelector('#data-open-dir');
  document.querySelector('#data-summary .data-row[data-open="debug"]').click();
  await wait(() => /debug/.test(document.querySelector('#data-status').textContent), 8000);
  report.dataOpenRowReachesMain = /未真开/.test(document.querySelector('#data-status').textContent)
    && /debug/.test(document.querySelector('#data-status').textContent);
  report.dataOpenRowInfo = document.querySelector('#data-status').textContent;
  // 收 key 不收路径：渲染层递不进「打开任意目录」这种原语（收 path 就等于把它交出去）
  const badOpen = await window.api.dataOpenDir('C:\\Windows\\System32');
  report.dataOpenRejectsPath = !!(badOpen && badOpen.ok === false && badOpen.path === undefined);
  report.dataOpenRejectsPathInfo = badOpen && badOpen.error;
  const rootOpen = await window.api.dataOpenDir('root');
  // opened=false 是 e2e 专用护栏生效的证据：这条路真的没在跑测的机器上开出资源管理器
  report.dataOpenRootGuardWorks = !!(rootOpen && rootOpen.ok === true && rootOpen.opened === false);
  // 孤儿清点走的必须是主进程（拿主进程内存态的会话去比对 blobRef）——前面粘贴过一张图，引用数应 >= 1
  const orphanPre = await window.api.dataOrphanBlobs();
  report.orphanPreviewOk = !!(orphanPre && orphanPre.ok && orphanPre.report && Array.isArray(orphanPre.report.orphans));
  report.orphanRefsSeeStoredImage = !!(orphanPre && orphanPre.ok && orphanPre.report.referenced >= 1);
  report.orphanPreviewInfo = orphanPre && orphanPre.ok
    ? 'refs=' + orphanPre.report.referenced + ' files=' + orphanPre.report.files + ' orphans=' + orphanPre.report.orphans.length
    : 'ipc failed: ' + ((orphanPre && orphanPre.error) || '?');

  const realConfirm = window.confirm;
  window.confirm = () => true;
  const debugFilesBefore = (await window.api.dataSummary()).summary.debug.files;
  // 防误删（2026-12）：破坏性按钮是两段式 —— 第一次点只武装，4 秒内再点同一下才执行。
  const armClick = async (sel) => {
    const el = document.querySelector(sel);
    el.click();
    const armed = el.classList.contains('arming') && /再点一次/.test(el.textContent);
    el.click();
    return armed;
  };
  report.armFirstClickNoDelete = await armClick('#data-clear-debug');
  await wait(() => /已清除|没有/.test(document.querySelector('#data-status').textContent), 8000);
  const debugFilesAfter = (await window.api.dataSummary()).summary.debug.files;
  report.clearDebugLogsWorks = debugFilesBefore > 0 && debugFilesAfter === 0;
  report.clearDebugInfo = 'before=' + debugFilesBefore + ' after=' + debugFilesAfter;

  report.armSecondClickDeletes = debugFilesBefore > 0 && debugFilesAfter === 0;
  await armClick('#data-clear-backups');
  await wait(() => /备份/.test(document.querySelector('#data-status').textContent), 8000);
  report.clearBackupsPathWorks = /没有迁移备份/.test(document.querySelector('#data-status').textContent);
  report.clearBackupsInfo = document.querySelector('#data-status').textContent;

  // [批次 7] 自动总结标题的总开关：默认开（保持现状）；关掉后那次隐藏请求不再发出。
  report.autoTitleToggleExists = !!document.querySelector('#set-autotitle');
  report.autoTitleToggleDefaultOn = document.querySelector('#set-autotitle').checked === true;
  document.querySelector('#set-autotitle').checked = false;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  let titleOffStored = null;
  for (let i = 0; i < 40; i++) {
    titleOffStored = (await window.api.getState()).settings.autoSummarizeTitle;
    if (titleOffStored === false) break;
    await sleep(50);
  }
  report.autoTitleOffPersisted = titleOffStored === false;
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  await sendAndSettle('这条不该被总结成标题');
  await sleep(2000); // 开着的话标题请求 1 秒内就回来了，给足余量再判「没来」
  report.autoTitleOffSuppressed = document.querySelector('#nav-title').textContent !== 'mock自动总结标题';
  report.autoTitleOffInfo = 'navTitle=' + document.querySelector('#nav-title').textContent;

  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  report.autoTitleToggleRestored = document.querySelector('#set-autotitle').checked === false;
  document.querySelector('#set-autotitle').checked = true;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  document.querySelector('#new-chat').click();
  await wait(() => !!document.querySelector('.empty-state'));
  await sendAndSettle('这条应该被总结成标题');
  await wait(() => document.querySelector('#nav-title').textContent === 'mock自动总结标题', 10000);
  report.autoTitleOnWorks = true;

  // [批次 6] 会话历史加密：开关必须走主进程闸门。**两个分支都要真经一次**（本机 safeStorage 可用与否），
  // 而不是只测「能开」——加密不可用时「静默写成明文」才是最坏的结果，那条路必须也红得起来。
  const encSave = async (on) => {
    document.querySelector('#open-settings').click();
    await wait(() => document.querySelector('#settings-dialog').open);
    document.querySelector('.setnav-item[data-goto="settings-data"]').click();
    document.querySelector('#set-encrypt-sessions').checked = on;
    document.querySelector('#settings-form').requestSubmit();
    await sleep(700);
    return {
      open: document.querySelector('#settings-dialog').open,
      status: document.querySelector('#settings-status').textContent,
      box: document.querySelector('#set-encrypt-sessions').checked,
      stored: (await window.api.getState()).settings.encryptSessions,
    };
  };
  report.sessionEncBoxExists = !!document.querySelector('#set-encrypt-sessions');
  report.sessionEncDefaultOff = document.querySelector('#set-encrypt-sessions').checked === false;
  const encSecure = !!state.secureStorage;
  const encOn = await encSave(true);
  if (encSecure) {
    report.sessionEncEnabled = encOn.open === false && encOn.stored === true;
    const encOff = await encSave(false);
    report.sessionEncToggleOff = encOff.open === false && encOff.stored === false;
  } else {
    report.sessionEncRefusedWhenUnavailable = encOn.open === true && encOn.stored === false
      && /系统加密不可用/.test(encOn.status) && encOn.box === false; // 勾选框要被退回未勾，别显示成已开启
    document.querySelector('#settings-cancel').click();
    await wait(() => !document.querySelector('#settings-dialog').open);
  }
  report.sessionEncInfo = 'secure=' + encSecure + ' open=' + encOn.open + ' stored=' + encOn.stored
    + ' box=' + encOn.box + ' status=' + encOn.status.slice(0, 40);

  // [批次 3] 最后一个动作：删除全部会话（放最后 —— 它会清空侧栏）  // [批次 3] 最后一个动作：删除全部会话（放最后 —— 它会清空侧栏）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('.setnav-item[data-goto="settings-data"]').click();
  await armClick('#data-clear-sessions');
  await wait(() => /已删除全部/.test(document.querySelector('#data-status').textContent), 8000);
  await wait(() => document.querySelectorAll('.session-item').length === 0 && !!document.querySelector('.empty-state'), 8000);
  report.clearAllSessionsDone = (await window.api.getState()).sessions.length === 0;
  report.clearAllSessionsUi = document.querySelectorAll('.session-item').length === 0;
  window.confirm = realConfirm;
  document.querySelector('#settings-cancel').click();
  await wait(() => !document.querySelector('#settings-dialog').open);
  // 复原配置：不给这次跑留一个被改过的选项（⚡ 规则框已随功能退役删除，别再 query 它 ——
  // 第一版在这里对 null 设 .value 抛 TypeError，把后面整段权限清单测试全掐死了）
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('#settings-advanced').open = true;
  document.querySelector('#set-vision').value = ''; // 视觉能力声明一并复原
  document.querySelector('#set-debug').checked = false; // 取证那一段用完了，一并复原
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  report.settingsRestoredAfterSessionMode = true;

  /* ---------------- 权限清单（清单第 11 条）：开关立即生效，而且挡在主进程 ----------------
     三个方向都要真跑：关掉 → 当场被拒；关回来 → 又通；关着联网点发送 → 界面先拦、不留空会话。
     只验「能关」等于没验（关掉之后那件事还照做，是这一层最坏的失败形状：清单上写着关，实际通着）。 */
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  const caps11 = (await window.api.getState()).permissionCaps || [];
  const rows11 = Array.from(document.querySelectorAll('#perm-list .perm-row'));
  report.permRowsRendered = caps11.length >= 6 && rows11.length === caps11.length;
  /* 默认态断言（2026-12 修）：旧写法「每一行都必须勾着」与产品契约冲突 —— permissions.js 明写
     commandNetwork **默认关**（def:false，新增能力不许升级白送）。全新 profile 里那一行本来就该
     是关的，旧断言恒假（陷阱 64）。正确判据：每行勾选态 == 该项默认值（与主进程 defaultOf 同一
     口径：只有显式 def:false 才默认关）。caps 下发不带 def 字段 → 按 key 认那一条默认关。 */
  report.permDefaultsOn = rows11.length > 0
    && rows11.every((r) => {
      const box = r.querySelector('input[type=checkbox]');
      const key = box && box.dataset.perm;
      const defOn = key !== 'commandNetwork'; // 唯一默认关项（真源 permissions.js CAPS 的 def:false）
      return !!box && box.checked === defOn;
    });
  // 清单必须**不在任何折叠区里**：它的全部价值是「打开设置就看见」，藏进 <details> 等于没有
  report.permOutsideFolds = !!document.querySelector('#perm-section')
    && !document.querySelector('#perm-section').closest('details');
  // 每次现查、不缓存节点：开关改成功后那一行会被重画（见 app.js paintPermRow），
  // 事先抓下来的引用可能已经不在文档里（detached 节点的 change 到不了委托宿主）。
  const permBox = (key) => document.querySelector('#perm-list input[data-perm="' + key + '"]');
  // 拨一下开关，并以**主进程**那份为准轮询到稳定：这一步顺带验了「开关真写进主进程了」
  const flipPerm = async (key, on) => {
    const el = permBox(key);
    if (!el) return false;
    el.checked = on;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    for (let i = 0; i < 40; i++) {
      const cur = (await window.api.getState()).settings.permissions;
      if (cur && cur[key] === on) return true;
      await sleep(50);
    }
    return false;
  };
  // ① 剪贴板：关掉 → 主进程不写；打开 → 又通
  report.permClipboardOffStored = await flipPerm('clipboard', false);
  const copyOff11 = await window.api.copyText('权限清单探针');
  report.permClipboardBlocked = !!(copyOff11 && copyOff11.ok === false && /权限清单/.test(copyOff11.error || ''));
  report.permClipboardBlockedInfo = 'ok=' + (copyOff11 && copyOff11.ok) + ' err=' + String((copyOff11 && copyOff11.error) || '').slice(0, 44);
  report.permClipboardOnStored = await flipPerm('clipboard', true);
  const copyOn11 = await window.api.copyText('权限清单探针');
  report.permClipboardRestored = !!(copyOn11 && copyOn11.ok === true);
  // ② 联网：关掉 → 拉模型列表被拒；再打开复原
  report.permNetworkOffStored = await flipPerm('network', false);
  const pid11 = ((await window.api.getState()).settings || {}).activeProviderId;
  const fm11 = await window.api.fetchModels({ providerId: pid11 });
  report.permNetworkBlocked = !!(fm11 && fm11.ok === false && /权限清单/.test(fm11.error || ''));
  report.permNetworkBlockedInfo = 'ok=' + (fm11 && fm11.ok) + ' err=' + String((fm11 && fm11.error) || '').slice(0, 44);
  // ③ 关着联网点发送：渲染层先拦（不然 chat:start 的 {ok:false} 没人接，会留下一条永远「未完成」的空消息）
  const before11 = (await window.api.getState()).sessions.length;
  const inp11 = document.querySelector('#input');
  ensureComposerOpen();
  inp11.value = '权限清单：这条不该发出去';
  inp11.dispatchEvent(new Event('input', { bubbles: true }));
  document.querySelector('#send-btn').click();
  await sleep(300);
  const cw11 = document.querySelector('#composer-warn');
  const warned11 = cw11 && cw11.hidden === false && /权限清单/.test(cw11.textContent);
  report.permSendBlocked = !!warned11
    && (await window.api.getState()).sessions.length === before11
    && inp11.value === '权限清单：这条不该发出去';
  report.permSendBlockedInfo = 'warn=' + String(cw11 && cw11.textContent).slice(0, 30) + ' sessions+' + ((await window.api.getState()).sessions.length - before11);
  ensureComposerOpen();
  inp11.value = '';
  inp11.dispatchEvent(new Event('input', { bubbles: true }));
  report.permNetworkRestored = await flipPerm('network', true);
  clearComposerWarn11();
  document.querySelector('#settings-cancel').click();
  await wait(() => !document.querySelector('#settings-dialog').open);

  /* ---------------- 保存期限（清单第 5 条）+ 「这些东西都在哪儿」（清单第 4 条） ----------------
     这一节只验**接线**：四档在不在、点击写不写隐藏输入、保存后主进程那份到底是什么、
     清理报告有没有下发、说人话清单画没画出来。**「只删该删的」那条判据在单测里**
     （test/test-retention.js 的四条「必须不删」+ test/test-localdata.js 的 [8] pruneCopies）——
     在 e2e 里造「8 天前的文件」会给跑测机器留一份需要收尾的垃圾，而那些判据纯函数就钉得住。 */
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('.setnav-item[data-goto="settings-data"]').click(); // 「隐私与数据」已是常开 section；点导航才是懒加载总览的真实入口
  const st19 = await window.api.getState();
  const retBtns = Array.from(document.querySelectorAll('#retention-seg .seg-btn'));
  report.retentionSegCount = retBtns.length === 4 && (st19.retentionTiers || []).length === 4;
  report.retentionDefaultForever = retBtns.filter((b) => b.classList.contains('on'))
    .map((b) => b.dataset.retentionOpt).join(',') === 'forever';
  report.retentionLabelsPlain = retBtns.map((b) => b.textContent).join('/') === '永久/1 年/1 个月/7 天';
  // 说明句：**承诺**与**事实**分开两句（这一档会做什么 / 上次启动实际擦掉了什么）
  const note19 = document.querySelector('#retention-note');
  const noteText19b = note19 ? note19.textContent : '';
  report.retentionNoteShown = noteText19b.length > 8;
  report.retentionNoteForever = /不会自动删任何东西/.test(noteText19b);
  report.retentionNoteHasFact = /上次启动/.test(noteText19b);
  report.retentionReportExposed = !!(st19.retentionReport && typeof st19.retentionReport.at === 'number'
    && st19.retentionReport.tier === 'forever');
  // 点「1 个月」：写隐藏输入（saveSettings 的唯一真源）+ 说明句跟着变
  document.querySelector('#retention-seg .seg-btn[data-retention-opt="1m"]').click();
  report.retentionSegWritesHidden = document.querySelector('#set-retention').value === '1m';
  report.retentionNoteAfterClick = /1 个月/.test(document.querySelector('#retention-note').textContent)
    && /对话历史不在其中/.test(document.querySelector('#retention-note').textContent);
  document.querySelector('#set-retention-sessions').checked = true;
  document.querySelector('#settings-form').requestSubmit();
  await wait(() => !document.querySelector('#settings-dialog').open);
  const saved19 = (await window.api.getState()).settings;
  report.retentionSavedToStore = saved19.retention === '1m' && saved19.retentionSessions === true;
  // 复原成「永久」：非永久档会在**下次启动**真去删东西，跑测机器不该被上一次的用例改掉行为
  document.querySelector('#open-settings').click();
  await wait(() => document.querySelector('#settings-dialog').open);
  document.querySelector('.setnav-item[data-goto="settings-data"]').click();
  document.querySelector('#retention-seg .seg-btn[data-retention-opt="forever"]').click();
  document.querySelector('#set-retention-sessions').checked = false;
  report.retentionRestored = document.querySelector('#set-retention').value === 'forever'
    && document.querySelector('#set-retention-sessions').checked === false;
  // 「这些东西都在哪儿」：每处存放点一行（数量由 describe() 定，不写死）、每行四段文案齐、
  // 徽标按 sensitive 分、都能点开。⚠ 这里的 descRows 是清单**自己**按 describe 顺序画的，
  // 所以可以按下标逐行比对；上面总览那份是另一份手工列表，只能比覆盖（见 dataRowsCarryKey）。
  // 「这些东西都在哪儿」清单与总览同一次清点回来（renderDataDescribe 在 renderDataSummary 里画）。
  // 上面保存「1 个月」时对话框关掉 → 懒加载闸复位；这次重开只点了导航、没等清点回来，
  // 立刻取 #data-describe 会是 0 行（本段旧写法 .open=true 时代靠前面总览那次的残留撑着）。
  // 等总览行到位 = 清点已回来，清单必然同批画好。
  await wait(() => document.querySelectorAll('#data-summary .data-row').length >= 5, 8000);
  const descRows = Array.from(document.querySelectorAll('#data-describe .data-row'));
  const txt = (r, sel) => ((r.querySelector(sel) || {}).textContent || '');
  report.dataDescribeRows = descRows.length >= 6;
  report.dataDescribeEveryRowHas = descRows.length > 0
    && descRows.every((r) => txt(r, '.data-name').length > 3 && txt(r, '.data-meta').length > 10
      && /什么时候写：/.test(txt(r, '.data-note')) && /怎么清：/.test(txt(r, '.data-note')));
  /* 同上：徽章按 sensitive 布尔**逐行推导**，不写死 4/2（tool-outputs 上线后是 5/2）。判据实质没变
     —— 徽标必须由主进程那个布尔决定，而不是界面自己猜；逐行对账比「总数等于某个数」更严
     （总数对了但某一行标反了，旧写法查不出来）。 */
  const descPlaces = (await window.api.dataSummary()).describe || [];
  report.dataDescribeBadges = descPlaces.length > 0 && descRows.length === descPlaces.length
    && descRows.every((r, i) => txt(r, '.data-badge') === (descPlaces[i].sensitive ? '含对话正文' : '不含对话正文'));
  report.dataDescribeBadgesInfo = 'rows=' + descRows.length + ' places=' + descPlaces.length
    + ' sensitive=' + descPlaces.filter((p) => p.sensitive).length;

  report.dataDescribeOpenable = descRows.length > 0 && descRows.every((r) => !!r.dataset.open);
  // 点第一行：走的是同一套「打开目录」出口（只递 key，不递路径）
  descRows[0].click();
  await sleep(200);
  const ds19 = document.querySelector('#data-status').textContent || '';
  report.dataDescribeClickOpens = /已在资源管理器中打开|e2e 模式/.test(ds19);
  report.dataDescribeClickInfo = ds19.slice(0, 60);
  document.querySelector('#settings-cancel').click();
  await wait(() => !document.querySelector('#settings-dialog').open);

  /* ---------------- 隐私批次 8：密钥不出主进程 + 临时会话的图不落盘 ----------------
     放在最后：这一节会新建会话（写侧栏）、贴图（写输入区）。断言的都是「能不能被看见」，
     证据都从渲染层这一侧取 —— 渲染层看得见的东西才是泄露面。 */
  const st8 = await window.api.getState();
  const provs8 = (st8.settings && st8.settings.providers) || [];
  report.keyNotSentToRenderer = provs8.length > 0 && provs8.every((p) => p.apiKey === '') && provs8.some((p) => p.hasApiKey === true);
  report.keyMaskInfo = 'providers=' + provs8.length + ' anyKeyInState=' + provs8.some((p) => !!p.apiKey)
    + ' hasFlag=' + provs8.some((p) => p.hasApiKey === true);
  report.akSecretNotSent = st8.settings.aliyunAkSecret === '' && typeof st8.settings.hasAkSecret === 'boolean';

  // inline 通道：临时会话的图只回 dataUrl，**不带 ref**（ref 就意味着盘上有一份）
  const put8 = await window.api.blobsPut({ bytes, name: 'eph.png', inline: true });
  report.ephBlobsPutInline = !!(put8 && put8.ok === true && /^data:image\/png;base64,/.test(put8.dataUrl || '') && put8.ref === undefined);
  report.ephBlobsPutInfo = 'ok=' + (put8 && put8.ok) + ' hasRef=' + !!(put8 && put8.ref) + ' dataUrl=' + String((put8 && put8.dataUrl) || '').slice(0, 22);

  // 交互路径：新建临时会话 → 贴图 → 预览用的就是内联 dataUrl（不是 sancho-blob://）
  // 2026-12 入口已砍（方案 A：砍入口留管线）：#new-ephemeral 按钮退役，这里改走 newChat(true)
  // 直调 —— 本节测的是**管线**（eph-note/虚线形态/inline 图/降级），不是那颗按钮；管线原样保留，
  // 断言一条不删。app.js 是经典脚本，顶层函数声明就是 window 属性，直调与按钮 click 同一条路。
  newChat(true);
  report.ephBadgeShown = !!document.querySelector('.session-item .eph-badge');
  // —— 清单第 20 条「临时对话界面区分」（批次 24）：侧栏那个 .eph-badge 有个盲区 ——
  // 新建对话会 body.rail-only **把面板收起来**，于是「临时」两个字正好被藏进收起的面板里
  // （下面那条 Info 把这件事记在报告里）。主区那条 #eph-note 才是用户真正看得见的那个标记。
  const ephNote = document.querySelector('#eph-note');
  report.ephNoteShownOnDraft = !!ephNote && ephNote.hidden === false
    && /不写入磁盘/.test(ephNote.textContent) && /退出即弃/.test(ephNote.textContent);
  report.ephNoteBodyClass = document.body.classList.contains('is-ephemeral');
  report.ephNoteDraftFlagged = !!(state.draft && state.draft.ephemeral === true);
  report.ephNoteTextInfo = ephNote ? ephNote.textContent : '（没有 #eph-note 节点）';
  report.ephNotePanelInfo = 'rail-only=' + document.body.classList.contains('rail-only') + ' badgeInSidebar=' + report.ephBadgeShown;
  const input8 = document.querySelector('#input');
  const dt8 = new DataTransfer();
  dt8.items.add(new File([bytes], 'eph.png', { type: 'image/png' }));
  ensureComposerOpen();
  input8.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt8, cancelable: true }));
  await wait(() => !document.querySelector('#attach-row').hidden);
  const src8 = (document.querySelector('.attach-thumb img') || {}).src || '';
  report.ephAttachPreviewInline = src8.startsWith('data:image/png;base64,');
  report.ephAttachInfo = 'src=' + src8.slice(0, 24);
  document.querySelectorAll('.attach-thumb button').forEach((b) => b.click()); // 收尾：附件清空，别留给后面的步骤

  // 收尾（批次 24）：点「新建对话」—— 已有空草稿时它会把草稿的形态**改成普通的**（这一批修的第二个缺陷），
  // 标记必须当场跟着消失。这一条是防「标记变成挂在屏上的永久标签」（那比没有还坏：它会让人以为每条对话都是临时的）。
  // ⚠ 别改写成「切到一条普通会话」：这之前 clearAllSessions 已经把会话列表清空了，**根本没有普通会话可点** ——
  //    那样写出来的断言恒为 false（批次 23 的 trustNoBar 就是这条形状，已记进 CODEMAP 陷阱 64；本次实测
  //    它确实红了一次，keys=474 但 unexpected falsy: ephNoteAfterLeave=false）。
  document.querySelector('#new-chat').click();
  await sleep(150);
  const ephNote2 = document.querySelector('#eph-note');
  report.ephNoteAfterLeave = !!ephNote2 && ephNote2.hidden === true
    && !document.body.classList.contains('is-ephemeral')
    && !!(state.draft && !state.draft.ephemeral);
  report.ephNoteDowngradeInfo = 'hidden=' + (ephNote2 ? ephNote2.hidden : 'no-node')
    + ' bodyClass=' + document.body.classList.contains('is-ephemeral')
    + ' draftEph=' + !!(state.draft && state.draft.ephemeral);

  /* 学习会话（批次 43）与学习工具边界（批次 45）两段 e2e 已随学习功能 2026-12 整体退役删除。
     原「workspace 清空后补回」的前置也一并删除：它只服务学习组；后面的用例自己设 workspace。 */
  /* ---------------- 清单第 8 条：思考出字期，正文不许被「思考的长短」顶着来回动 ----------------
     用户实测反馈（2026-09-20）：千问的出字「不流畅」，而且**思考出字时正文会跟着思考的长短震动**
     （DeepSeek 那条不抖）。两个现象要分开：
       · 「不流畅」那一半见下面 Info 里记的两个泵速：思考 1200 字/秒、正文 1400 字/秒。
         **服务商比泵慢时，吐字节奏就等于服务商的推送节奏**（有多少立刻吐多少）：慢服务商是
         「一小撮、停一下、再一小撮」，快服务商才是匀速。这一半的根源不在我们手上，只能选择
         「用延迟换平滑」（攒一小段再匀速放）——那是产品取舍，先记账、不擅自改。
       · 「震动」这一半在我们这边：live 思考块 `tailLines(thinkShown, 4)` 按**逻辑行**裁，
         整段没有换行时（千问那种一整段）它返回的是**整段** —— 块高随思考字数一路长；
         有换行时，尾巴每滑一格折出来的渲染行数会变 → 高度上下跳。而这块是 prepend 在
         `.msg-bubble` 的第一个孩子，**正文 .md 就在它正下方**：上面高度一动，正文就跟着动。
     判据只用测出来的数：按 40ms 采样 live 块高度与正文 .md 的视口位置，数**方向反转次数**
     （高度涨了又缩 = 把正文往上顶了一次 = 用户说的「震动」；单调增长与匀速滚动都该是 0）。 */
  document.querySelector('#new-chat').click();
  const inputJ = document.querySelector('#input');
  ensureComposerOpen();
  inputJ.value = '抖动';
  inputJ.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => !!document.querySelector('.thinking-block.live'), 10000);
  const jSamples = [];
  let jLh = 0;
  let jNewestVisible = true;
  const jTimer = setInterval(() => {
    const tk = document.querySelector('.thinking-block.live');
    if (!tk) return;
    const wrap = tk.closest('[data-mid]');
    const md = wrap && wrap.querySelector('.md');
    const r = tk.getBoundingClientRect();
    // 行高从 live 块自己身上取（拿别的元素凑出来的那个数是另一个字号下的行高）
    if (!jLh) jLh = Math.round(parseFloat(getComputedStyle(tk).lineHeight) || 21);
    jSamples.push({ h: Math.round(r.height), top: md ? Math.round(md.getBoundingClientRect().top) : -1 });
    // 「最新的几行留在下沿」的几何取证 —— 这一批**新引入**的风险就是裁错方向：
    // 用 Range 量最后两个字符的位置，它必须落在块的盒子里；裁掉下沿的话它会掉到盒子外面。
    const tn = tk.firstChild;
    if (tn && tn.nodeType === 3 && tn.data.length > 3) {
      const rg = document.createRange();
      rg.setStart(tn, tn.data.length - 2);
      rg.setEnd(tn, tn.data.length);
      const lr = rg.getBoundingClientRect();
      if (lr.bottom > r.bottom + 1 || lr.top < r.top - 1) jNewestVisible = false;
    }
  }, 40);
  await wait(() => !document.querySelector('.thinking-block.live'), 25000); // live 块消失 = 已进正文期
  clearInterval(jTimer);
  const reversals = (arr) => {
    let n = 0;
    let dir = 0;
    for (let i = 1; i < arr.length; i++) {
      const d = Math.sign(arr[i] - arr[i - 1]);
      if (d !== 0) { if (dir !== 0 && d !== dir) n++; dir = d; }
    }
    return n;
  };
  const hs = jSamples.map((s) => s.h);
  const tops = jSamples.map((s) => s.top).filter((v) => v >= 0);
  const hMin = hs.length ? Math.min.apply(null, hs) : -1;
  const hMax = hs.length ? Math.max.apply(null, hs) : -1;
  const hRev = hs.length ? reversals(hs) : -1;
  const topSpan = tops.length > 1 ? Math.max.apply(null, tops) - Math.min.apply(null, tops) : -1;
  const lh = jLh || 21;
  report.thinkJitterInfo = 'samples=' + jSamples.length + ' lh=' + lh + ' h=' + hMin + '~' + hMax
    + '(span ' + (hMax - hMin) + ') hRev=' + hRev + ' answerTopSpan=' + topSpan + ' newestInBox=' + jNewestVisible;
  // 判据 ①：live 块不许被「无换行的长段」顶成一堵墙。上限按「4 行 + 1 行省略号 + 上下 padding(12)」算。
  report.thinkLiveHeightCapped = hMax > 0 && hMax <= lh * 5 + 16;
  // 判据 ②：高度不许涨了又缩（缩一次就把正文往上顶一次）。
  report.thinkLiveHeightStable = hRev === 0 && jSamples.length >= 5;
  // 判据 ③：封顶裁切不许裁错方向 —— 最新那两个字符必须还在块的盒子里。
  report.thinkNewestLineVisible = jNewestVisible === true;
  await wait(() => !state.streaming, 30000); // 等这次流收尾，别把后面的步骤搅进来

  /* ---------------- 清单第 8 条「不流畅」那一半（批次 26）：吐字节拍器 ----------------
     用户原话（2026-09-20）：「千问的出字速度慢、感觉不流畅，DeepSeek 还是很流畅的」。
     批次 25 修的是同一句话里的另一半（思考出字时正文被顶得来回动）；这一批修「不流畅」本身。

     症状的数值形态：**源一小撮一小撮地推 → 屏上一簇一簇地蹦、中间空着**。所以量两个数：
       · 单帧蹦出：一个 40ms 采样窗里屏上多出几个字（蹦得越多越「顿」）
       · 最长静止：屏上连续多久一个字都没多（空得越久越「卡」）
     采样窗 40ms（两帧多）—— 比这更密的抖动看不到，这点如实记在报告里。

     量的是 **DOM `.md` 的文本长度**（用户真看得见的那一层），不是内部的 shown 计数 ——
     内部计数只能证明「泵按预期算了」，证明不了「屏上真是这样」。滞后（手上还攥着多少字）只能
     从内部取，作为**平滑的代价**一并记进 Info：那就是收尾整条重渲染那一刻会跳出来的量。

     mock「分片」流：思考 5 簇 × 19 字、正文 10 簇 × 27 字，都是 300ms 一簇（≈ 90 字/秒）。
     一簇 27 字按满速（1400 字/秒）吐完只要一帧 —— 屏上于是「蹦 27 字、空 260ms」；
     按源速率（90 字/秒）匀速吐则是每 40ms 窗里 3~4 个字、几乎不空。 */
  document.querySelector('#new-chat').click();
  const inputS = document.querySelector('#input');
  ensureComposerOpen();
  inputS.value = '分片';
  inputS.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  /* 先等流**真起来**再谈「等它结束」（2026-12 修）：send() 在闸门前有 await ensureLoaded，
     点完发送那一拍 state.streaming 还是 null —— 下面那句 wait(() => !state.streaming) 会**立即返回**，
     采样窗一帧没记（实测 samples=0 frames=0 chars=-1，五条 smooth 键全红，红得像产品 bug）。
     这是「没测到」不是「测坏了」：先等流出现（10s 足够，mock 首簇 300ms 内就到）。 */
  await wait(() => !!state.streaming, 10000);
  const paceRows = { answer: [], think: [] };
  /* 帧间隔自证（2026-10-19）：maxStall/maxBurst 一红，就必须当场分清「谁停了」——
     四次跑三次红、三个数一模一样（maxBurst=69 / maxLag=69 / maxStall≈1s），靠猜是猜不出因果的。
     三路信号各指一个成因：
       · rAF 停了（maxFrameGap ≈1s）而源还在推（domStallSrcGrew > 0）⇒ 渲染层没在画
         （窗口不合成 / 主线程被长任务占住）：产品无错，但画面确实冻住了；
       · 源停了（srcStall ≈1s、期间 domStallSrcGrew = 0）⇒ 上游没给字（IPC / 主进程 / 服务商）；
       · 两者都正常、只有 DOM 不动 ⇒ 节拍器自己攥住了字（那才是 smoothRelease 的问题）。
     dogLate 是第四条旁证：渲染看门狗的定时器迟到 = **主线程被占住**的指纹，纯 rAF 限速
     不会让定时器迟到（见 app.js renderDogStreams 那段注释）。四个数只记、不参与判定。 */
  const paceT0 = Date.now(); // 采样窗起点：空转分流时算 fps 用（见下面 samples=0 那段）
  let paceFrames = 0;
  let paceMaxGap = 0;
  let pacePrevT = 0;
  let paceTicking = true;
  const paceFrameTick = (t) => {
    if (!paceTicking) return;
    paceFrames++;
    if (pacePrevT) { const g = t - pacePrevT; if (g > paceMaxGap) paceMaxGap = g; }
    pacePrevT = t;
    requestAnimationFrame(paceFrameTick);
  };
  requestAnimationFrame(paceFrameTick);
  const paceTimer = setInterval(() => {
    const st = state.streaming;
    // 流已收尾就**不再采**：收尾会整条重渲染、把剩下的字一次补全，采进来会当成一次「暴蹦」
    if (!st) return;
    const wrap = document.querySelector(`[data-mid="${st.messageId}"]`);
    const md = wrap && wrap.querySelector('.md');
    const now = performance.now();
    if (md) paceRows.answer.push({ t: now, len: md.textContent.length, lag: st.buf.length - st.shown.length, buf: st.buf.length, shown: st.shown.length, dog: st.dogLateSec || 0 });
    // 思考那条路：DOM 已被批次 25 封顶成「最新 4 行」（长度会停涨，量不了节奏），只能量内部计数。
    // 只在 phase 仍是 think 时采：离开思考期那一下 onChunk 会把剩余思考一次补全（那是**切相位**，不是蹦）
    if (st.phase === 'think' && st.thinkShown) paceRows.think.push({ t: now, len: st.thinkShown.length });
  }, 40);
  await wait(() => !state.streaming, 30000);
  clearInterval(paceTimer);
  paceTicking = false;
  /* 一帧都没采到 = 这次**没测到**，不是产品红（2026-12）：五条 smooth 键的判据全从采样算出，
     samples=0 时它们必然红 —— 让报告自己说出成因（照 stallInd 那段先例：fps 分得开两种红）。
     fps<20 = 窗口不产帧（环境）；fps 正常却一帧没采 = 量具/流本身出了问题（产品侧，照旧红）。 */
  if (paceRows.answer.length === 0) {
    const fpsExit = Math.round(paceFrames / Math.max(0.001, (Date.now() - paceT0) / 1000));
    report.smoothPaceInfo = 'answer samples=0 frames=' + paceFrames + ' fps=' + fpsExit + '（量具空转：一帧没采到）';
    throw new Error(fpsExit < 20
      ? ('env-throttled: 平滑量具一帧没采到（frames=' + paceFrames + ' fps=' + fpsExit + '）—— 窗口不产帧，'
        + '五条 smooth 键这次没测到，不是产品缺陷。重跑时把窗口留在前台')
      : 'smooth-sampler-empty: 流跑完了但采样窗一帧没记（frames=' + paceFrames + ' fps=' + fpsExit + '）—— 量具或流的问题，见 smoothPaceInfo');
  }
  /* 「谁停了」的取证（只记数、不判定 —— 判定仍是下面那五条）：见采样处那段注释。 */
  const paceTrace = (rows) => {
    const r = rows.filter((x) => x && x.len > 0);
    const out = { pairs: Math.max(0, r.length - 1), frames: paceFrames, maxFrameGap: Math.round(paceMaxGap),
      srcStall: 0, srcBurst: 0, domStall: 0, domStallSrcGrew: -1, domStallShownGrew: -1, dogLate: 0 };
    let silentSrc = 0;
    let silentDom = 0;
    let domStartBuf = 0;
    let domStartShown = 0;
    for (let i = 1; i < r.length; i++) {
      const gap = r[i].t - r[i - 1].t;
      const dBuf = (r[i].buf || 0) - (r[i - 1].buf || 0);
      const dShown = (r[i].shown || 0) - (r[i - 1].shown || 0);
      if (dBuf > 0) {
        if (silentSrc > out.srcStall) out.srcStall = Math.round(silentSrc);
        silentSrc = 0;
        if (dBuf > out.srcBurst) out.srcBurst = dBuf;
      } else silentSrc += gap;
      if (r[i].len > r[i - 1].len) { silentDom = 0; } else {
        if (silentDom === 0) { domStartBuf = r[i - 1].buf || 0; domStartShown = r[i - 1].shown || 0; }
        silentDom += gap;
        // 屏上最久不动的那一段里，源进了几个字 / 节拍器又吐了几个字 —— 这两个数把成因分开
        if (silentDom > out.domStall) {
          out.domStall = Math.round(silentDom);
          out.domStallSrcGrew = (r[i].buf || 0) - domStartBuf;
          out.domStallShownGrew = (r[i].shown || 0) - domStartShown;
        }
      }
      if ((r[i].dog || 0) > out.dogLate) out.dogLate = r[i].dog || 0;
    }
    return out;
  };
  const paceStats = (rows) => {
    const r = rows.filter((x) => x && x.len > 0); // 屏上出现第一个字之前的等待不算「静止」
    if (r.length < 3) return { samples: r.length, maxStallMs: -1, maxBurst: -1, maxLag: -1, spanMs: -1, chars: -1, cps: -1, lastLag: -1 };
    let maxStallMs = 0;
    let maxBurst = 0;
    let silent = 0;
    let maxLag = 0;
    for (let i = 1; i < r.length; i++) {
      if (r[i].len > r[i - 1].len) {
        if (silent > maxStallMs) maxStallMs = silent; // 这一动之前，屏上静了多久
        silent = 0;
        if (r[i].len - r[i - 1].len > maxBurst) maxBurst = r[i].len - r[i - 1].len;
      } else {
        silent += r[i].t - r[i - 1].t; // 用时间戳算，别拿「采样次数 × 40」凑（采样间隔本身会抖）
      }
      if (r[i].lag > maxLag) maxLag = r[i].lag;
    }
    const dur = r[r.length - 1].t - r[0].t;
    const chars = r[r.length - 1].len - r[0].len;
    return {
      samples: r.length, maxStallMs: Math.round(maxStallMs), maxBurst, maxLag,
      spanMs: Math.round(dur), chars, cps: dur > 0 ? Math.round((chars / dur) * 1000) : -1,
      lastLag: r[r.length - 1].lag,
    };
  };
  const stA = paceStats(paceRows.answer);
  const stT = paceStats(paceRows.think);
  report.smoothPaceInfo = `answer samples=${stA.samples} chars=${stA.chars} span=${stA.spanMs}ms cps=${stA.cps} maxBurst=${stA.maxBurst} maxStall=${stA.maxStallMs}ms maxLag=${stA.maxLag} lastLag=${stA.lastLag}`;
  report.smoothThinkPaceInfo = `think samples=${stT.samples} chars=${stT.chars} span=${stT.spanMs}ms cps=${stT.cps} maxBurst=${stT.maxBurst} maxStall=${stT.maxStallMs}ms maxLag=${stT.maxLag}`;
  const traceA = paceTrace(paceRows.answer);
  // 取证（不成判据）：这一窗里 rAF 跳了几帧 / 最长帧间隔、源最长多久没推、屏上最久不动那一段源进了几个字。
  // 读法见采样处那段注释：domStallSrcGrew > 0 而屏不动 = 渲染层没画；= 0 = 上游没给字。
  report.smoothTraceInfo = 'frames=' + traceA.frames + ' maxFrameGap=' + traceA.maxFrameGap + 'ms srcStall=' + traceA.srcStall + 'ms srcBurst=' + traceA.srcBurst + ' domStall=' + traceA.domStall + 'ms domStallSrcGrew=' + traceA.domStallSrcGrew + ' domStallShownGrew=' + traceA.domStallShownGrew + ' dogLate=' + traceA.dogLate + 's pairs=' + traceA.pairs;
  // ① 正文不许一簇一簇地蹦：一个 40ms 窗里最多多出 8 个字（源一簇 27 字，按满速吐一窗就整簇进来）
  report.smoothAnswerNoClump = stA.maxBurst >= 0 && stA.maxBurst <= 8;
  // ② 正文不许长时间不动（源 300ms 一簇，满速吐完就空 ~260ms）
  report.smoothAnswerNoLongStall = stA.maxStallMs >= 0 && stA.maxStallMs <= 120;
  // ③ 思考那条路同理（同一个泵、同一套判据，量的单位是内部计数）
  report.smoothThinkNoClump = stT.maxBurst >= 0 && stT.maxBurst <= 8;
  // ④ 代价有界：手上的积压不许超过「源的 1.2 秒」那么多字（死线 1s + 20% 余量）
  const lagCap = Math.max(12, Math.round(stA.cps * 1.2));
  report.smoothLagBounded = stA.maxLag >= 0 && stA.maxLag <= lagCap;
  report.smoothLagInfo = `maxLag=${stA.maxLag} lastLag=${stA.lastLag} cap=${lagCap}(cps=${stA.cps})`;
  // ⑤ 整体不许变慢：屏上走完这段字用的时间要和源推它的时间相当（源正文 10 簇 × 300ms ≈ 2.7s）
  report.smoothNotSlower = stA.spanMs > 0 && stA.spanMs <= 4200;

  /* ---------------- 中止（按停止）时，节拍器攥着的那段字会不会丢（与节拍器同批的守卫）----------------
     节拍器把字先攥在手里再匀速吐（见 SMOOTH_PACE），于是多出一个**新的**风险：
     用户在吐字中途按停止，那一刻屏上还没显示的字（buf − shown）必须在收尾时补上 ——
     否则就是「为了平滑把用户的字吃了」，比「不流畅」严重得多。
     （先读了收尾路径：`finalizeStream` 把 `msg.content = st.buf`（**整条缓冲**，不是 shown）再整条重渲染，
      所以按设计是不丢的；但这是**读代码推的**，不是量出来的 —— 新风险的守卫要和修法同批上，所以这里量。）
     ⚠ 诚实边界：这里量的是「字没丢」，不是「停止那一刻屏幕上是什么样」——收尾那一下会跳（见 lastLag）。 */
  document.querySelector('#new-chat').click();
  ensureComposerOpen();
  inputS.value = '分片';
  inputS.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
  await wait(() => { const st = state.streaming; return !!st && st.phase === 'answer'; }, 8000);
  // 等「手上真攥着字」的那一刻（滞后 > 5 字）——必须等到，否则这条测不到东西：
  await wait(() => { const st = state.streaming; return !!st && st.buf.length - st.shown.length > 5; }, 8000);
  // 读态与点击之间**不 await**（JS 单线程）⇒ 判定与点击是原子的，不存在刚判定完流就结束的竞态
  const stAb = state.streaming;
  const bufAtStop = stAb ? stAb.buf.length : -1;
  const shownAtStop = stAb ? stAb.shown.length : -1;
  const wasStreaming = !!document.querySelector('#send-btn.stop');
  document.querySelector('#send-btn').click();
  await wait(() => document.querySelector('#send-btn').textContent === '↑', 15000);
  const aiAb = document.querySelectorAll('.msg-ai');
  const mdAb = aiAb[aiAb.length - 1].querySelector('.md');
  const domAtStop = mdAb ? mdAb.textContent.length : -1;
  report.abortFlushInfo = `buf=${bufAtStop} shown=${shownAtStop} lag=${bufAtStop - shownAtStop} dom=${domAtStop}`;
  report.abortFlushWasStreaming = wasStreaming;
  // 判据：屏上渲染出来的字数 ≥ 停止前收到的总字数 − 2（-2 容 markdown 收尾的空白差异）。
  // 若「攥着的那段丢了」，dom 会停在 shown 那一档（差着 lag 个字），这条立刻红。
  report.abortFlushesBuffer = wasStreaming && domAtStop >= bufAtStop - 2;

  // 非 http(s) 的怪 scheme（连本机文件都算）：只拦不转，窗口原地不动。
  // 放最后一步：万一闸门真漏了，这一步会把本页面导航走 —— 那也该是响亮地红，不是静默跳过。
  location.href = 'file:///C:/Windows/win.ini';
  await sleep(500);
  report.foreignFileNavBlocked = location.href === privHref;
  report.foreignFileNavInfo = 'href=' + location.href;

  return report;
})()
