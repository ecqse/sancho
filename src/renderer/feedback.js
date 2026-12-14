/* feedback.js — 提示面（批次 23，清单第 7 条「提示框统一」；2026-11-21 拆 app.js 第六刀整体搬入）
 *
 * 动手前先把「谁该用哪一面」写清楚 —— 这一批要解决的正是「同一个应用里有七种跟用户说话的通道，
 * 彼此没有规则，于是随手写一处 alert 谁也不会觉得不对」。
 *
 * | 面 | 什么时候用 | 在哪 |
 * |---|---|---|
 * | #composer-warn | 与**这一条消息**直接相关、发送前被本地拦下来 | 输入条正上方（红字） |
 * | #toast（本批新增） | **短、不需要用户回话**的结果：成功几个、失败为什么 | 输入区底部，4s / 失败 8s 自动消失 |
 * | #undo-toast | 删除的 10 秒撤销窗口 —— 它**到点会真的执行删除**，本质是待办不是提示 | 同上（与 #toast 同一条 CSS 规则） |
 * | .migration-notice | 启动期的一次性状况（迁移失败 / 历史锁定），要用户知道但不必回话 | 窗口顶部黄条，可关 |
 * | .context-notice | 这条消息被裁剪过（常驻说明，跟着消息走） | 消息内 |
 * | #data-status | 设置·隐私与数据页里那几下操作的结果 | 按钮旁的小字 |
 * | confirm() | **破坏性**操作要一次明确的「我确认」 | 六处（删全部会话 / 清密钥 / 删备份 / 清日志 / 删孤儿图 / 清全部副本） |
 *
 * 两条纪律（写在这儿，免得下次再加一处随手写 alert）：
 * ① **模态框只允许出现在破坏性操作上** —— 那六处 confirm 不动，它们要的就是一次明确回话。
 * ② 「不需要用户回话」的消息一律非模态。原来「导入会话」那四处 alert 是唯一违规，三个坏处：
 *    · 连成功提示（「已导入 N 个会话」）也要点一次「确定」—— 比它说的那句话还重；
 *    · 失败时挡住整个界面，用户想看着列表决定下一步都做不到；
 *    · **alert 一弹，渲染层就停住 —— 于是「导入会话」这条路至今一条断言都没有**。
 *      不可测的界面 = 没有判据的界面：改坏了也没人知道。这一批之后它有十几条（test/test-feedback.js）。
 *
 * 导入会话（清单第 7 条的另一半）也在本模块：逐**文件**处理、逐文件说结果
 * （原来只取 files[0]；部分成功必须说出来 —— 陷阱 60 的同族）。
 * 结论与文案是纯函数（normalizeImported / importOutcomeText），最该被单测钉住的那一部分。
 *
 * 接缝（陷阱 93/94/95 三件套，第五刀踩全了）：
 * · app.js 侧 Object.assign(globalThis, …) 挂 7 个函数别名（vm 沙箱靠 ctx[fn] 取，
 *   test-feedback.js 的 toastMs / normalizeImported / importOutcomeText / showToast / hideToast /
 *   importSessionFiles 全走 ctx.x）；
 * · 碰 app.js 真源的四样经 configure 喂进来：api（window.api，externalizeSessions）、
 *   sessions（state.sessions 的**活引用**，导入 push 的就是它）、saveNow / renderSidebar / uid
 *   —— 全部走箭头函数别名层：test-feedback 用 `saveNow = spy` 换**全局绑定**钉
 *   「一个都没进来就不惊动磁盘与侧栏」，直呼闭包会让 spy 静默失效（陷阱 94）；
 * · **document 经 configure 喂引用**（陷阱 95）：UMD 经 node require 装载时闭包在 node realm，
 *   裸写 document 在 vm 测试里 ReferenceError → initToast 抛 → bind() 中途断掉。
 *   本模块不碰 window / Event（Esc 走 document keydown），configure 清单就这一项 DOM 全局；
 * · toastTimer / toastKind 收编进模块（app.js 内外无第二引用点，拆分前 grep 过）。
 * 加载：index.html 里 <script src="feedback.js"> 在 app.js **之前**（同 CtxMenu 先例）；
 * node 侧 require 得到同一个 factory 产物。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Feedback = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 接缝默认值：没 configure 时也不抛（node require 只取纯函数时走不到 DOM / IPC 路径）。
  // sessions 默认空数组：真导入路径必须 configure（未接线时 push 进孤儿数组 = 静默丢，
  // 但 app.js 装载即接线，浏览器里不存在这条路；测试全都经 app.js 沙箱走）。
  let doc = typeof document !== 'undefined' ? document : null;
  let api = () => null;
  let sessions = () => [];
  let saveNow = () => {};
  let renderSidebar = () => {};
  let uid = () => String(Date.now()) + Math.random().toString(36).slice(2);
  function configure(deps) {
    if (!deps) return;
    if (deps.document) doc = deps.document;
    if (typeof deps.api === 'function') api = deps.api;
    if (typeof deps.sessions === 'function') sessions = deps.sessions;
    if (typeof deps.saveNow === 'function') saveNow = deps.saveNow;
    if (typeof deps.renderSidebar === 'function') renderSidebar = deps.renderSidebar;
    if (typeof deps.uid === 'function') uid = deps.uid;
  }

  // 提示条停留多久（纯函数）：**失败留得更久**（陷阱 53 —— 一闪而过的失败等于没说）
  function toastMs(kind) {
    return kind === 'err' ? 8000 : 4000;
  }

  let toastTimer = null;
  let toastKind = 'ok';

  function hideToast() {
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    const el = doc.querySelector('#toast');
    if (el) el.hidden = true;
  }

  /* 说一句短话（**唯一**的非模态短提示出口；撤销条不走这里 —— 它有窗口与待办语义）。
     单例：新的换掉旧的。两条提示叠在一起会互相盖住，而且谁也不知道哪条是新来的。 */
  function showToast(text, kind) {
    const el = doc.querySelector('#toast');
    if (!el) return;
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    toastKind = kind === 'err' ? 'err' : 'ok';
    el.textContent = text || '';
    el.className = toastKind === 'err' ? 'toast-err' : '';
    el.setAttribute('role', toastKind === 'err' ? 'alert' : 'status'); // 失败用 alert：读屏会立刻念出来
    el.hidden = false;
    toastTimer = setTimeout(() => { toastTimer = null; hideToast(); }, toastMs(toastKind));
  }

  /* 绑定（boot 里跑一次）：点掉 / Esc 关 / 鼠标停上去先别消失。
     停上去只是「取消计时」，移开**按当前这条的档位重新计时**（不精确扣掉已经过的那点时间 ——
     那不是用户会去数的东西，而少一份计时状态就少一处可能算错的地方）。 */
  function initToast() {
    const el = doc.querySelector('#toast');
    if (!el) return;
    el.addEventListener('click', hideToast);
    el.addEventListener('mouseenter', () => {
      if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
    });
    el.addEventListener('mouseleave', () => {
      if (!el.hidden && !toastTimer) toastTimer = setTimeout(() => { toastTimer = null; hideToast(); }, toastMs(toastKind));
    });
    doc.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideToast(); });
  }

  // 导入文件的形状 → 会话数组（纯函数）：单个 {session:{...}} / 裸数组 /（迁移脚本产出的批量数组）。
  // 裸数组**原样返回**（不复制）—— 复制发生在主进程 externalizeForImport 里，渲染层多一层没有意义。
  function normalizeImported(data) {
    const list = Array.isArray(data) ? data : (data && data.session && data.session.id ? [data.session] : null);
    if (!list || !list.length) return null;
    if (!list.every((s) => s && Array.isArray(s.messages))) return null;
    return list;
  }

  // 逐文件结果 → 一句话（纯函数）。⚠ 那两条兜底是「不许说假话」：一个都没进来时绝不能输出
  // 「已导入 0 个会话」（陷阱 42 那个形状 —— 把内部量直接端给用户看）
  function importOutcomeText(results) {
    const list = (results || []).filter(Boolean);
    const added = list.reduce((n, r) => n + (r.added || 0), 0);
    const bad = list.filter((r) => r.error);
    if (!list.length) return { kind: 'err', text: '没有读到任何会话文件' };
    if (!added && !bad.length) return { kind: 'err', text: '没有读到可导入的会话' };
    const names = bad.slice(0, 2).map((r) => (r.name || '会话文件') + '（' + r.error + '）').join('、');
    const more = bad.length > 2 ? ' 等 ' + bad.length + ' 个' : '';
    if (!bad.length) return { kind: 'ok', text: '已导入 ' + added + ' 个会话' };
    // 有好有坏：算 err（红字 + 留 8 秒）—— 它比单纯的「成功」更需要读完
    if (!added) return { kind: 'err', text: '导入失败：' + names + more };
    return { kind: 'err', text: '已导入 ' + added + ' 个会话；' + bad.length + ' 个文件没成功：' + names + more };
  }

  // 选中文件之后的一切（**可测的那一段**：e2e 直接喂 File 对象，原生对话框驱动不了）
  async function importSessionFiles(files) {
    const list = Array.from(files || []);
    if (!list.length) return;
    const results = [];
    for (const f of list) {
      const name = f.name || '会话文件';
      try {
        const text = await f.text();
        let data = null;
        try {
          data = JSON.parse(text);
        } catch (e) {
          // 「连 JSON 都不是」与「形状不对」分开说：解析器的原话带**位置**（第几行第几列），
          // 而位置是用户唯一能据以修文件的东西 —— 但先把它包在我们的说法里（原话是英文 jargon）
          results.push({ name, added: 0, error: '不是有效的 JSON：' + ((e && e.message) || '解析失败') });
          continue;
        }
        const imported = normalizeImported(data);
        if (!imported) { results.push({ name, added: 0, error: '无效的会话文件' }); continue; }
        // 内嵌 base64 的老格式：先让主进程外置成 blobRef 再收（渲染层碰不到磁盘；
        // 与启动迁移走同一个 externalizeImages，不许有第二套逻辑）
        const ex = await api().externalizeSessions(imported);
        if (!ex || !ex.ok) { results.push({ name, added: 0, error: (ex && ex.error) || '图片外置失败' }); continue; }
        for (const s of ex.sessions) sessions().push({ ...s, id: uid() }); // 新 ID 避免冲突
        results.push({ name, added: ex.sessions.length, error: '' });
      } catch (err) {
        results.push({ name, added: 0, error: (err && err.message) || '读取失败' });
      }
    }
    const added = results.reduce((n, r) => n + r.added, 0);
    if (added) { saveNow(); renderSidebar(); } // 一个都没进来就不必惊动磁盘与侧栏
    const out = importOutcomeText(results);
    showToast(out.text, out.kind);
  }

  return { configure, toastMs, hideToast, showToast, initToast, normalizeImported, importOutcomeText, importSessionFiles };
});
