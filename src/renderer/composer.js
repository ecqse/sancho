/* composer.js — 输入区一族（2026-11-21 拆 app.js 第十刀整体搬入）
 *
 * 本模块 = 输入条的「本地行为」：警告条、发送钮可用性、附件统一入口（批次 22）、
 * 问候语（按天轮换 + 指定日）。论证随实现搬入（原注释一字未删），要点：
 * · 附件三条来路（粘贴 / 拖放 / 选择对话框）一条流水线：addFiles → planAttach（纯函数，
 *   真源在 text-bits.js）→ blobsPut 逐张 → appendAttachments；判定、落盘、报错各只有一份；
 * · 失败只有一处说法：#composer-warn（showComposerWarn），不用 alert —— 模态框挡界面、
 *   一次粘 3 张坏图要连点三次确定，而且 e2e 一碰就卡死（这条错误路径以前根本没法测）；
 * · 一张坏图不牵连整批：合格的照常进来，不合格的合成一句话报出来（主进程 putPaths 同语义）；
 * · ✕ 按**对象**删不按下标删（批次 22 修的缺陷）：下标是渲染那一刻的快照，重渲染后旧节点
 *   闭包攥着老下标，再点删掉的是别人；对一批 ✕ 连着点时最后一个附件永远删不掉；
 * · 拖放三个必须写对：dragover preventDefault（否则 drop 根本不来）、drop preventDefault
 *   （否则拿 file:// 去导航被 will-navigate 拦掉，用户看到「拖进来没反应」）、只接管
 *   types 含 'Files' 的拖拽（拖选中文字进来不动它）；高亮用计数不用布尔（子元素 leave/enter 会闪）；
 * · 图片体积上限由主进程下发（blobsMaxBytes），拿不到就把判断交给主进程，渲染层不写死字面量；
 * · 问候语池空回退 DEFAULT_GREETINGS 只有一句「你好」——池长 1 时 dayOfYear % 1 恒为 0，
 *   空态永远同一句（机制一字未动：设置里自己写多行照样按天换）。
 *
 * 接缝（陷阱 93/94/95 三件套）：
 * · app.js 侧 Object.assign(globalThis, …) 挂函数别名（bind() 里 $('#attach-btn') 直接绑
 *   attachImage、$('#input') paste 绑 onPasteImage；send()/clearAllSessions 调 renderAttachRow）；
 * · state.attachments 是**共享可变数组**：模块经 configure 的 attachments() getter 拿活引用，
 *   push/splice 就地改（不造第二份）；两处「清空」是**重新赋值**，留在 app.js 原地
 *   （send 后 / clearAllSessions），清空后照旧调 renderAttachRow() —— 唯一 push 点纪律不变；
 * · 碰 app.js 真源的一律经 configure 走箭头别名层：$ / updateSendState（读 state.streaming）/
 *   isEphemeralContext（读 draft/activeId）/ attachmentPart / displaySrcOfPart / onImgError /
 *   makeImgMissing（图片显示取址一族留在 app.js，消息渲染也用它）；
 * · window.api 两通道（blobsPut/pickImage）包成依赖保持可测（同 Sidebar.summarizeTitle 先例）；
 *   四个纯判定（planAttach/formatBytes/attachProblemLine/attachSummaryText）真源在 text-bits.js，
 *   经 configure 喂（vm 沙箱里 app.js 的 globalThis 别名到不了模块闭包）；
 * · document 经 configure 喂引用 + typeof 守卫（陷阱 95）：bindDropUpload 绑 document 级拖放。
 * 加载：index.html 里 <script src="composer.js"> 在 app.js **之前**（同 StudyView 先例）；
 * node 侧 require 得到同一个 factory 产物。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Composer = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  let doc = typeof document !== 'undefined' ? document : null;
  let $ = (sel) => (doc ? doc.querySelector(sel) : null);
  let attachments = () => [];
  let blobsMaxBytes = () => 0;
  let isStreaming = () => false;
  let inputValue = () => '';
  let updateSendState = () => {};
  let onWarnChange = () => {}; // app.js 喂 syncComposerLine：警告条挂摘时线/框形态当场对账
  let isEphemeralContext = () => false;
  let attachmentPart = () => null;
  let displaySrcOfPart = () => '';
  let onImgError = () => {};
  let makeImgMissing = () => (doc ? doc.createElement('div') : null);
  let planAttach = () => ({ ok: [], bad: [] });
  let formatBytes = (n) => String(n);
  let attachProblemLine = () => '';
  let attachSummaryText = () => '';
  let blobsPut = () => Promise.resolve({ ok: false, error: 'blobsPut 未接线' });
  let pickImage = () => Promise.resolve({ ok: false, error: 'pickImage 未接线' });
  // 文件附件（2026-12「📎 传文件」）：三条新依赖 —— 选文件对话框 / 预览通道 / 打开预览的 UI 回调。
  // 未接线时 attachFile 说话（不静默），previewAttachment 回落「预览不可用」。
  let pickFile = () => Promise.resolve({ ok: false, error: 'pickFile 未接线' });
  let filePreview = () => Promise.resolve({ ok: false, error: 'filePreview 未接线' });
  let openFilePreview = null; // app.js 喂：把 {name,path,text,error} 画进预览浮层
  function configure(deps) {
    if (!deps) return;
    const setters = {
      document: (v) => (doc = v), $: (v) => ($ = v),
      attachments: (v) => (attachments = v), blobsMaxBytes: (v) => (blobsMaxBytes = v),
      isStreaming: (v) => (isStreaming = v), inputValue: (v) => (inputValue = v),
      updateSendState: (v) => (updateSendState = v),
      onWarnChange: (v) => (onWarnChange = v),
      isEphemeralContext: (v) => (isEphemeralContext = v),
      attachmentPart: (v) => (attachmentPart = v), displaySrcOfPart: (v) => (displaySrcOfPart = v),
      onImgError: (v) => (onImgError = v), makeImgMissing: (v) => (makeImgMissing = v),
      planAttach: (v) => (planAttach = v), formatBytes: (v) => (formatBytes = v),
      attachProblemLine: (v) => (attachProblemLine = v), attachSummaryText: (v) => (attachSummaryText = v),
      blobsPut: (v) => (blobsPut = v), pickImage: (v) => (pickImage = v),
      pickFile: (v) => (pickFile = v), filePreview: (v) => (filePreview = v),
      openFilePreview: (v) => (openFilePreview = v),
    };
    for (const k of Object.keys(deps)) if (setters[k]) setters[k](deps[k]);
  }

  // 输入区警告条：发送前的本地拦截（单轮超窗）要在这里说话。
  // 挂在 #composer 里、输入条正上方——用户刚按发送，视线就在那儿；红字（视觉体系里红只用于报错/危险）。
  function showComposerWarn(text) {
    const box = $('#composer-warn');
    if (!box) return;
    box.textContent = text;
    box.hidden = false;
    // 警告条挂着时输入条必须展开（syncComposerLine 的 warned 档）：警告紧贴输入条上方，
    // 收起态下它孤零零悬在线上面，用户不知道说的是哪一条。经 app.js 喂的回调对账（不直接碰 hidden）。
    if (onWarnChange) onWarnChange();
  }
  function clearComposerWarn() {
    const box = $('#composer-warn');
    if (!box) return;
    box.hidden = true;
    box.textContent = '';
    if (onWarnChange) onWarnChange();
  }

  function updateSendBtn() {
    const btn = $('#send-btn');
    if (isStreaming()) {
      btn.disabled = false;
      return;
    }
    btn.disabled = !inputValue().trim() && !attachments().length;
  }

  function renderAttachRow() {
    const list = attachments();
    const row = $('#attach-row');
    row.innerHTML = '';
    row.hidden = !list.length;
    updateSendBtn();
    list.forEach((a) => {
      // 文件附件（2026-12）：chip 形态 —— 图标 + 文件名 + 体积，点名字开预览（防误传第一层：
      // 文件名会骗人「合同_最终版.pdf vs 合同_最终版2.pdf」，内容预览才救得了）。
      if (a && a.kind === 'file') {
        const chip = doc.createElement('div');
        chip.className = 'attach-file';
        chip.setAttribute('title', (a.name || '文件') + (a.bytes ? ' · ' + formatBytes(a.bytes) : '') + ' · 点击预览');
        const nameBtn = doc.createElement('button');
        nameBtn.className = 'attach-file-name';
        nameBtn.type = 'button';
        const icon = doc.createElement('span');
        icon.className = 'attach-file-icon';
        icon.textContent = '📄';
        const label = doc.createElement('span');
        label.className = 'attach-file-label';
        label.textContent = a.name || '文件';
        const meta = doc.createElement('span');
        meta.className = 'attach-file-meta';
        meta.textContent = a.bytes ? formatBytes(a.bytes) : '';
        nameBtn.append(icon, label, meta);
        nameBtn.addEventListener('click', () => previewAttachment(a));
        chip.appendChild(nameBtn);
        const fx = doc.createElement('button');
        fx.className = 'attach-file-x';
        fx.type = 'button';
        fx.textContent = '✕';
        fx.setAttribute('aria-label', '移除 ' + (a.name || '文件'));
        fx.addEventListener('click', () => {
          const cur = attachments();
          const i = cur.indexOf(a); // 按对象删（批次 22 同一条纪律，见下）
          if (i < 0) return;
          cur.splice(i, 1);
          renderAttachRow();
          if (onWarnChange) onWarnChange();
        });
        chip.appendChild(fx);
        row.appendChild(chip);
        return;
      }
      const box = doc.createElement('div');
      box.className = 'attach-thumb';
      // 名字与体积写在 title 上（批次 22）：缩略图看不出「这是哪张、多大」，而传错文件时
      // 最先要问的就是这两个数
      box.setAttribute('title', (a.name || '图片') + (a.bytes ? ' · ' + formatBytes(a.bytes) : ''));
      const part = attachmentPart(a);
      const src = displaySrcOfPart(part);
      if (src) {
        const img = doc.createElement('img');
        img.src = src;
        img.alt = a.name || '图片';
        onImgError(img, part);
        box.appendChild(img);
      } else {
        box.appendChild(makeImgMissing(part));
      }
      const x = doc.createElement('button');
      x.textContent = '✕';
      x.setAttribute('aria-label', '移除 ' + (a.name || '图片'));
      // 按**对象**删，不按下标删（批次 22 修的缺陷）：下标是渲染那一刻的快照 ——
      // 一次重渲染之后，旧节点上的闭包还攥着老下标，再点一下删掉的是**别人**。
      // 能实测到的情形：对一批 ✕ 连着点（NodeList 是点之前取的），最后一个附件永远删不掉。
      x.addEventListener('click', () => {
        const cur = attachments();
        const i = cur.indexOf(a);
        if (i < 0) return; // 已经不在列表里了：什么都不做（splice(-1) 会误删最后一个）
        cur.splice(i, 1);
        renderAttachRow();
        if (onWarnChange) onWarnChange(); // 删到零附件时线/框形态对账（与 appendAttachments 同一条纪律）
      });
      box.appendChild(x);
      row.appendChild(box);
    });
    // 两个以上才报「几个 · 多大」：只有一个时 title 里已经写着名字与体积了
    const sum = attachSummaryText(list);
    if (sum) {
      const sp = doc.createElement('span');
      sp.className = 'attach-sum-meta';
      sp.textContent = sum;
      row.appendChild(sp);
    }
  }

  // 图片体积上限由主进程下发（get-state.blobsMaxBytes）；拿不到就把判断交给主进程，渲染层不写死字面量
  function maxImageBytes() {
    const n = blobsMaxBytes();
    return typeof n === 'number' && n > 0 ? n : 0;
  }

  // 收进附件区（**唯一**的 push 点：push 与重画必须成对，否则界面上少一张图谁也不知道）
  function appendAttachments(items) {
    if (!items || !items.length) return 0;
    attachments().push(...items);
    renderAttachRow();
    if (onWarnChange) onWarnChange(); // 有附件 = 有未发送内容：线/框形态当场对账（收起态不许藏图）
    return items.length;
  }

  // 不合格的统一从这里说话（唯一出口）
  function reportAttachProblems(bad) {
    const line = attachProblemLine(bad);
    if (line) showComposerWarn('⚠ ' + line);
  }

  // 一条流水线（粘贴 / 拖放）：File[] → 逐张写 blob → 收进附件区。**不抛**（每张各自 try/catch）
  async function addFiles(files, source) {
    const list = Array.from(files || []);
    if (!list.length) return 0;
    // 文件附件（2026-12）：planAttach 仍只收图 —— 粘贴/拖放来的 File **没有真实路径**
    // （Electron 44 起 File.path 已移除），进不了「文件引用」通道。非图片在这里照旧被拒，
    // 但话术改了指路：用 📎 选文件（那条路有路径、有预览、有闸门）。
    const plan = planAttach(list, { maxBytes: maxImageBytes() });
    const bad = plan.bad.slice();
    let added = 0;
    for (const f of plan.ok) {
      const name = f.name || '剪贴板图片';
      try {
        const bytes = await f.arrayBuffer();
        // inline：临时会话只回 dataUrl（隐私批次 8，一个字节都不写盘）；
        // ext 只是提示，主进程按文件头优先（sniffExt）
        const r = await blobsPut({ bytes, name, ext: f.type, inline: isEphemeralContext() });
        if (!r || !r.ok) { bad.push({ name, why: (r && r.error) || '写入失败' }); continue; }
        appendAttachments([r.dataUrl ? { name, dataUrl: r.dataUrl, bytes: f.size } : { name, ref: r.ref, bytes: f.size }]);
        added++; // 逐张收：一张写失败，前面写成的那几张留在界面上
      } catch (err) {
        bad.push({ name, why: (err && err.message) || '读取失败' });
      }
    }
    reportAttachProblems(bad);
    return added;
  }

  // 从 html 里提内嵌图（2026-12「复制整条消息」第六层：为防微信等目标抢位图，
  // 有文字时剪贴板只写 text/plain + text/html，图内嵌 data:URL —— 自家输入框若只认
  // image/* 文件项，粘回来就「只有文字没有图」。这里把 html 里的图还原成 File 形状，
  // 走同一条 addFiles 流水线；坏 base64 单张跳过不牵连整批）。
  function htmlPasteImages(html) {
    const out = [];
    const re = /<img\b[^>]*\bsrc\s*=\s*["']data:(image\/(?:png|jpe?g|gif|webp|bmp));base64,([A-Za-z0-9+/=\s]+)["']/gi;
    let m;
    while ((m = re.exec(String(html || '')))) {
      try {
        const bin = atob(m[2].replace(/\s+/g, ''));
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const ext = m[1].split('/')[1].replace('jpeg', 'jpg');
        out.push({ name: '粘贴图片-' + (out.length + 1) + '.' + ext, type: m[1], size: bytes.length, arrayBuffer: async () => bytes.buffer });
      } catch { /* 坏 base64：这张跳过 */ }
    }
    return out;
  }

  // 剪贴板粘贴图片：截图/复制的图 → arrayBuffer → 主进程写 blob → 只把引用收进附件（不留 base64）
  function onPasteImage(e) {
    const cd = e.clipboardData;
    if (!cd || !cd.items) return;
    const files = [];
    for (const it of cd.items) {
      if (it.type && it.type.startsWith('image/')) {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
    const text = cd.getData ? (cd.getData('text/plain') || '') : '';
    // 没有位图文件时从 html 提内嵌图（「复制整条消息」的图 + 文那条路）
    if (!files.length && cd.getData) files.push(...htmlPasteImages(cd.getData('text/html') || ''));
    if (!files.length) return; // 纯文字：不拦，textarea 默认粘贴自己插字
    e.preventDefault();
    // 拦了默认粘贴就得**自己把字插进去**（否则复制来的文字被吞）：插在当前选区/光标处
    if (text) {
      const el = $('#input');
      if (el) {
        const s = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
        const t = typeof el.selectionEnd === 'number' ? el.selectionEnd : s;
        el.value = el.value.slice(0, s) + text + el.value.slice(t);
        el.selectionStart = el.selectionEnd = s + text.length;
        updateSendState(); // 字变了，发送钮当场对账
      }
    }
    addFiles(files, 'paste'); // 统一入口（批次 22）：这一层只负责「把剪贴板里的图挑出来」
  }

  // 注：原来这里是 putAttachment（单张：自己校验 → blobs:put → push → 失败 alert）。
  // 批次 22（清单第 12 条）把它并进了 addFiles —— 三条来路（粘贴 / 拖放 / 选择对话框）共用
  // 同一套判定和同一处报错。三个具体动机：
  //   ① alert 是**模态**的：e2e 一碰到就卡死，于是这条错误路径以前根本没法测；
  //   ② 一次粘 3 张坏图 → 3 个 alert，得连点三次「确定」，而后面的图还在排队；
  //   ③ 判定散在两处（这里一遍、主进程 pick-image 里又一遍），两边的上限说法迟早走样。

  async function attachImage() {
    const r = await pickImage({ inline: isEphemeralContext() }); // inline：临时会话取回的 file 只有 dataUrl（不落盘）
    if (!r || !r.ok) { // 硬失败（对话框本身出错）：这一批整体不成立，没什么可收的
      showComposerWarn('⚠ 选择图片失败：' + ((r && r.error) || '未知原因'));
      return;
    }
    appendAttachments(r.files); // 合格的已经在盘上了（主进程直写 blob），先收进来
    // 不合格的逐张报（批次 22 修的缺陷）：旧实现碰到第一张超限就 `return { ok:false }`，
    // 于是「一次选 5 张、第 3 张太大」= 输入区一张都不加，而前两张的字节**已经写进 blobs/** 了
    // —— 盘上凭空多出两个没人引用的文件（界面与事实不一致），只有 GC 能收拾。
    // 主进程现在逐张回 {name, error}，这里把两边的字段名接上（主进程说 error，界面说 why）。
    reportAttachProblems((r.failed || []).map((f) => ({ name: f.name, why: f.error })));
  }

  /* 拖放上传：绑在 document 上（拖到窗口哪儿都算），高亮落在输入区。
     三个必须写对的地方：
     ① dragover 里必须 preventDefault —— 否则 Chromium 不认为这里能放，drop 事件根本不来；
     ② drop 里也要 preventDefault —— 不然它会拿这个 file:// 去导航（被 will-navigate 拦掉），
        而用户看到的是「拖进来了、什么都没发生」；
     ③ 只接管**文件**拖拽（types 里有 'Files'）—— 拖一段选中的文字进来时不动它，
        否则输入框自己的拖放插字 / 选区语义会被我们吃掉。
     高亮用计数：拖过子元素时会先 leave 再 enter，只看布尔量会闪。 */
  function bindDropUpload() {
    const area = $('#composer');
    const hasFiles = (e) => !!(e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0);
    let depth = 0;
    doc.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      depth++;
      area.classList.add('drop-on');
    });
    doc.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      area.classList.add('drop-on'); // 幂等：有些环境下 dragenter 可能没来过
    });
    doc.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) area.classList.remove('drop-on');
    });
    doc.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      area.classList.remove('drop-on');
      addFiles(Array.from((e.dataTransfer && e.dataTransfer.files) || []), 'drop');
    });
  }

  /* ---------------- 文件附件（2026-12「📎 可以传文件」，防误传设计） ----------------
     当年「三条路等一个决定」的拍板结果：路 ① 的收窄版 —— **不复制、不内联、不写盘**，
     只登记引用。消息里留一行「📎 已附加文件：<绝对路径>（体积）」，模型用 read_file 去读，
     读的那一刻照常过全部闸门（禁碰/敏感/写死规则/文档目录提取/分页）。
     防误传分层（方案讨论的落地）：
       · 选完**不直接发**：进附件区 chip（名字+体积+✕），发送前随时可撤 —— 选文件 ≠ 发文件；
       · 点 chip 开**内容预览**（file:preview，主进程读前 8KB）：文件名会骗人，内容不会；
       · 选择时就过滤：dialog:pick-file 在主进程过禁碰名单 + 钥匙形状（点错到 id_rsa 连进都进不来）；
       · 发出去了也能救：消息本身有「删除一轮（10 秒撤销）」，文件本体一个字节没动过。
     为什么只认对话框这一条来路：粘贴/拖放的 File 没有真实路径（Electron 44 起 File.path
     已移除），拿不到路径就没有「登记引用」可言 —— 那条路上的非图片仍走 planAttach 拒收并指路。 */

  async function attachFile() {
    const r = await pickFile();
    if (!r || !r.ok) {
      showComposerWarn('⚠ 选择文件失败：' + ((r && r.error) || '未知原因'));
      return;
    }
    // 去重：同名同体积同路径的已在附件区 → 不重复收（点错双击/重复选择最常见）
    const cur = attachments();
    const fresh = (r.files || []).filter((f) => f && f.path &&
      !cur.some((a) => a && a.kind === 'file' && a.path === f.path));
    const dup = (r.files || []).length - fresh.length;
    appendAttachments(fresh.map((f) => ({ kind: 'file', name: f.name, path: f.path, bytes: f.bytes })));
    const bad = (r.failed || []).map((f) => ({ name: f.name, why: f.error }));
    if (dup > 0) bad.push({ name: dup + ' 个文件', why: '已在附件区，未重复添加' });
    reportAttachProblems(bad);
  }

  // 点 chip → 主进程读前 8KB → 预览浮层。失败也要开浮层把原因说出来（静默 = 用户以为按钮坏了）。
  async function previewAttachment(a) {
    if (!a || a.kind !== 'file' || !a.path) return;
    const paths = attachments().filter((x) => x && x.kind === 'file' && x.path).map((x) => x.path);
    let r;
    try { r = await filePreview({ path: a.path, attachedFiles: paths }); }
    catch (err) { r = { ok: false, error: String((err && err.message) || err) }; }
    if (typeof openFilePreview === 'function') {
      openFilePreview({ name: a.name, path: a.path, ok: !!(r && r.ok), text: (r && r.text) || '', note: (r && r.note) || '', error: (r && r.error) || '' });
    } else if (!(r && r.ok)) {
      showComposerWarn('⚠ 预览失败：' + ((r && r.error) || '未知原因'));
    }
  }

  /* ---------------- 问候语：按天轮换 + 指定日 ---------------- */
  // 池行：`brand|正文` 或 `正文`；指定日行前缀 `MM-DD|` 或 `YYYY-MM-DD|`（指定日优先于池）
  // 池空回退内置 DEFAULT_GREETINGS：**只有一句**「你好」—— 池长 1 时 `dayOfYear % 1` 恒为 0，空态永远同一句
  //（「按天轮换 + 指定日」的机制一字未动：设置里自己写多行照样按天换；这里不写 `brand|` 那半句，
  //  是因为只有一句问候时拆成两截反而更花 —— 写法与 `brand|正文` 完全兼容，日后想加回着色仍是同一处改）
  const DEFAULT_GREETINGS = ['你好'];
  function parseGreetings(raw) {
    const dated = [];
    const pool = [];
    String(raw || '').split('\n').forEach((line) => {
      const t = line.trim();
      if (!t) return;
      let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\|(.+)$/);
      if (m) { dated.push({ y: +m[1], mo: +m[2], d: +m[3], rest: m[4] }); return; }
      m = t.match(/^(\d{1,2})-(\d{1,2})\|(.+)$/);
      if (m) { dated.push({ y: null, mo: +m[1], d: +m[2], rest: m[3] }); return; }
      pool.push(t);
    });
    return { dated, pool };
  }
  function pickGreeting(settings) {
    const { dated, pool } = parseGreetings(settings && settings.greetings);
    const now = new Date();
    const hit = dated.find((x) => (x.y == null || x.y === now.getFullYear()) && x.mo === now.getMonth() + 1 && x.d === now.getDate());
    const effPool = pool.length ? pool : DEFAULT_GREETINGS;
    const dayOfYear = Math.floor((now - new Date(now.getFullYear(), 0, 0)) / 86400000);
    const line = hit ? hit.rest : effPool[dayOfYear % effPool.length];
    const i = line.indexOf('|');
    return i >= 0 ? { brand: line.slice(0, i).trim(), body: line.slice(i + 1).trim() } : { brand: '', body: line };
  }

  return {
    configure,
    showComposerWarn, clearComposerWarn,
    updateSendBtn,
    renderAttachRow, maxImageBytes, appendAttachments, reportAttachProblems,
    addFiles, onPasteImage, htmlPasteImages, attachImage, bindDropUpload,
    attachFile, previewAttachment,
    DEFAULT_GREETINGS, parseGreetings, pickGreeting,
  };
});
