/* settings-core.js — 设置窗核心一族（2026-11-30 拆 app.js 第十三刀整体搬入）
 *
 * 范围：设置对话框的「模型服务编辑 + 分段控件 + 权限清单 + 导航 + 模型列表 + 保存」——
 * renderProviderSelect / closeProviderMenu / switchSettingsProvider / syncProviderToFields /
 * syncFieldsToProvider / persistProviderChanges + 四份分段配置与通用实现（批次 19）+
 * renderRetentionNote / renderPermissionList / permRowOf / paintPermRow / bindPermissions /
 * bindSettingsNav / openSettings / renderKeySecurityNote / checkBaseUrlHint /
 * insecureBaseUrl / warnInsecureTransport + fetchedModels / pickerEmptyMsg /
 * revealModelPicker / renderModelPicker / fetchModelList / clampPenalty / saveSettings。
 * 隐私与本地数据（批次 2/3）+ 用量看板是第十四刀的范围，不在这里。
 *
 * 论证随实现搬入（原注释一字未删），要点：
 * · **切模型服务串号**（实锤 bug）：select 刚切换时表单还装着旧模型服务数据，syncFieldsToProvider
 *   必须写回 activeSettingsProviderId（切换前记录的 id），用 select 当前值会把旧数据灌进新模型服务。
 * · **留空 = 不改动**（隐私批次 8）：apiKey/akSecret 主进程只下发 hasApiKey 布尔，表单空框
 *   写回会把已保存的 Key 静默冲掉；模型框被「获取列表」清空后写回也不许冲掉已保存选择。
 * · **增删模型服务立即落盘**：不依赖「保存」按钮，否则删完点取消/重启就复活；被拒必须显式说话。
 * · **分段控件一处实现**（批次 19，陷阱 55）：四处的值语义必须一致（点一下写隐藏输入、
 *   高亮与 aria-pressed 一起动、非法值回落默认）；按钮数与白名单对不上**当场喊**——
 *   那种手滑的症状是「点了没反应」，会被当成「这个设置没用」（陷阱 53）。
 * · **权限开关点一下立即存**：不走表单提交；失败显示出来**并把开关弹回原样**；
 *   成功只重画**这一行**（整段 innerHTML 丢焦点 + 委托失效，e2e 实测抓过第二次拨不动）。
 * · **明文 http 只警示不拦**（隐私批次 5）：回环地址是合理用法不该警告（噪音化=被无视）；
 *   每条 URL 只提示一次（记内存不落盘）。
 * · **saveSettings 载荷归一**：罚项 clamp [-2,2]（填 3 得 2 比不发更可预期）、空框 null、
 *   上限空框回落默认（两种「没填」在磁盘上长得一样）、轮次封顶 200、保存成功抹内存明文 Key、
 *   加密被拒勾选框退回原样。visionCaps 路由器没加载时**保留原值**（不许悄悄清掉逃生口）。
 *
 * 接缝（陷阱 93/94/95 三件套）：
 * · app.js 侧 Object.assign(globalThis, …) 挂函数别名（bind()/boot/e2e 调用点不动）；
 * · state 活引用经 configure 喂；$ / document / requestAnimationFrame 喂引用（陷阱 95）；
 * · window.api 包成 api 依赖（saveSettings/fetchModels/setPermission）；
 * · 跨族函数（escapeHtml/prettyModel/modelNote/activeProvider/applyTheme/
 *   updateComposerModel/updateBalanceUI/renderMessages/showComposerWarn/parseContextWindow/
 *   fmtWhen/fmtBytes/intOr/renderSessionEncNote/setDataStatus/renderDataSummary）走箭头别名层；
 * · THEME_MODES / ICON_CARET 经 configure 喂值；window.SanchoRouter 经 router() 喂；
 * · activeSettingsProviderId / fetchedModels / pickerEmptyMsg / insecureWarned 四个状态住模块内
 *   （app.js 无直接读点，侦察确认）；console 喂引用（分段控件的「当场喊」要能被测试捕获）。
 * 加载：index.html 里 <script src="settings-core.js"> 在 app.js **之前**（同 ToolConfirm 先例）；
 * node 侧 require 得到同一个 factory 产物。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SettingsCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  let doc = typeof document !== 'undefined' ? document : null;
  let raf = typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame : null;
  let $ = () => null;
  let state = null;
  let api = {};
  let THEME_MODES = ['light', 'dark', 'system'];
  let ICON_CARET = '';
  let escapeHtml = (s) => String(s);
  let prettyModel = (id) => id;
  let modelNote = () => '';
  let activeProvider = () => null;
  // autoRoutePolicy 依赖已随 ⚡ 退役（2026-12）：设置窗不再有取向/规则控件
  let parseContextWindow = () => null;
  let applyTheme = () => {};
  let updateComposerModel = () => {};
  let updateBalanceUI = () => {};
  let renderMessages = () => {};
  let showComposerWarn = () => {};
  let fmtWhen = () => '—';
  let fmtBytes = (n) => String(n);
  let intOr = (raw, d) => d;
  let renderSessionEncNote = () => {};
  let setDataStatus = () => {};
  let renderDataSummary = () => {};
  // 「隐私与数据」总览懒加载（2026-12「设置还是很卡」第四刀）：开设置只重置（不 IPC），
  // 进入该分区才真清点。真源在 privacy-usage（经 configure 喂别名，缺席回落 noop 不炸）。
  let resetDataSummary = () => {};
  let ensureDataSummary = () => {};
  let router = () => null;
  // 服务商**显示名**真源（src/shared/provider-names.js，index.html 在 app.js 之前加载）。
  // 名字不再由用户输入：一律由 Base URL 推（内置服务商给规范名、其余显示域名）。
  // 没喂进来（老测试/热加载途中）就回落老的 name||id —— 绝不因为模块缺席而显示空白。
  let providerNames = null;
  let con = typeof console !== 'undefined' ? console : { error() {} };
  function configure(deps) {
    if (!deps) return;
    const setters = {
      document: (v) => (doc = v), raf: (v) => (raf = v), $: (v) => ($ = v),
      state: (v) => (state = v), api: (v) => (api = v || {}),
      themeModes: (v) => (THEME_MODES = v), iconCaret: (v) => (ICON_CARET = v),
      escapeHtml: (v) => (escapeHtml = v), prettyModel: (v) => (prettyModel = v),
      modelNote: (v) => (modelNote = v), activeProvider: (v) => (activeProvider = v),
      parseContextWindow: (v) => (parseContextWindow = v),
      applyTheme: (v) => (applyTheme = v), updateComposerModel: (v) => (updateComposerModel = v),
      updateBalanceUI: (v) => (updateBalanceUI = v), renderMessages: (v) => (renderMessages = v),
      showComposerWarn: (v) => (showComposerWarn = v),
      fmtWhen: (v) => (fmtWhen = v), fmtBytes: (v) => (fmtBytes = v), intOr: (v) => (intOr = v),
      renderSessionEncNote: (v) => (renderSessionEncNote = v), setDataStatus: (v) => (setDataStatus = v),
      renderDataSummary: (v) => (renderDataSummary = v),
      resetDataSummary: (v) => (resetDataSummary = v),
      ensureDataSummary: (v) => (ensureDataSummary = v),
      router: (v) => (router = typeof v === 'function' ? v : () => v),
      providerNames: (v) => (providerNames = v || null),
      console: (v) => (con = v),
    };
    for (const k of Object.keys(deps)) if (setters[k]) setters[k](deps[k]);
  }

  /* ---------------- 设置对话框 ---------------- */

  const dlg = () => $('#settings-dialog');

  // 服务商显示名：一律走 shared/provider-names.js 的 labelOf（含同名冲突的 #2 后缀）。
  // 传整份 providers 进去才认得撞名 —— 所以这里统一从 state 取，不要求调用方各传一份。
  function provLabel(p) {
    const all = (state && state.settings && state.settings.providers) || [];
    if (providerNames && providerNames.labelOf) return providerNames.labelOf(p, all);
    return p ? String(p.name || p.id || '') : '';
  }

  // Provider UI 工具函数
  function renderProviderSelect() {
    const box = $('#provider-select');
    const caret = box.querySelector('.mini-select-caret');
    if (caret && !caret.innerHTML) caret.innerHTML = ICON_CARET; // 与输入框 pill 同一 caret 几何
    const providers = state.settings.providers || [];
    const active = activeSettingsProviderId || state.settings.activeProviderId;
    const cur = providers.find(p => p.id === active);
    $('#provider-select-label').textContent = cur ? provLabel(cur) : '选择模型服务';
    // 自定义下拉（替代原生 select）：面板与输入框模型下拉共用 .mini-menu 语言，
    // caret 随开合翻转——原生 select 箭头恒朝下不动、列表是 OS 风格，与应用视觉体系不统一
    const menu = $('#provider-menu');
    menu.innerHTML = '';
    providers.forEach(p => {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'mini-item' + (p.id === active ? ' selected' : '');
      b.textContent = provLabel(p);
      b.dataset.id = p.id;
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        switchSettingsProvider(p.id);
      });
      menu.appendChild(b);
    });
    $('#del-provider').disabled = providers.length <= 1;
  }

  /* 「显示名」那一行（只读）：名字由 Base URL 推，**边打边变** ——
     用户敲 baseUrl 时就该看到名字跟着变，而不是点保存之后才改（那是「猜」不是「看」）。
     所以读的是**正在编辑的框里的地址**，不是已保存那份；同时传 id 出去，好让撞名的 #2 认得出自己。 */
  function refreshProviderNameField() {
    const el = $('#set-provider-name');
    if (!el) return;
    const pid = activeSettingsProviderId || (state && state.settings && state.settings.activeProviderId);
    const all = (state && state.settings && state.settings.providers) || [];
    const cur = all.find((p) => p.id === pid) || null;
    const draft = Object.assign({}, cur || { id: pid }, { baseUrl: ($('#set-baseurl').value || '').trim() });
    el.textContent = provLabel(draft);
  }

  // 模型服务下拉开合：caret 随 .open 类翻转
  function closeProviderMenu() {
    if ($('#provider-menu').hidden) return;
    $('#provider-menu').hidden = true;
    $('#provider-select').classList.remove('open');
  }
  function switchSettingsProvider(pid) {
    closeProviderMenu();
    if (pid === activeSettingsProviderId) return;
    syncFieldsToProvider(); // 写回旧模型服务的编辑（activeSettingsProviderId 仍是切换前的 id）
    state.settings.activeProviderId = pid;
    fetchedModels = (state.providerModels[pid] || []).slice(); // 有缓存即展示该模型服务的列表
    syncProviderToFields(pid);
    renderModelPicker();
    updateComposerModel(); // 输入框模型 pill 立即跟随新模型服务
  }

  // 设置对话框当前正在编辑的 provider id。syncFieldsToProvider 必须写回这个 id，而不是 select 的当前值：
  // select 刚切换时，表单里还装着旧 provider 的数据（syncProviderToFields 尚未运行），
  // 用 select 当前值会把旧数据写进新 provider——这正是「切模型服务后模型/信息还是上个模型服务」的串号 bug。
  let activeSettingsProviderId = null;

  function syncProviderToFields(pid) {
    const id = pid || activeSettingsProviderId || state.settings.activeProviderId;
    activeSettingsProviderId = id; // 记录「现在在编辑谁」，供下次 syncFieldsToProvider 回写
    const provider = (state.settings.providers || []).find(p => p.id === id);
    if (!provider) {
      $('#set-baseurl').value = '';
      $('#set-apikey').value = '';
      $('#set-model').value = '';
      $('#set-protocol').value = 'openai';
    } else {
      $('#set-baseurl').value = provider.baseUrl || '';
      $('#set-protocol').value = provider.protocol || 'openai';
      // 隐私批次 8：apiKey 不再下发（主进程只给 hasApiKey 布尔）。表单里**留空 = 不改动**，
      // 用 placeholder 把这件事说出来（不然用户看着空框会以为 Key 丢了）。真清空走
      // 「隐私与数据 → 清除已保存的密钥」，不是「把框清空再保存」。
      $('#set-apikey').value = '';
      $('#set-apikey').placeholder = provider.hasApiKey ? '已保存（留空即不修改）' : 'sk-...';
      $('#set-model').value = provider.model || '';
    }
    refreshProviderNameField(); // 显示名 = 由 Base URL 推出来的那一个（只读，不存用户输入）
    renderProviderSelect(); // 下拉标签与选中项同步
    checkBaseUrlHint();
    checkProtocolHint();
    updateBalanceUI(); // 余额块随模型服务显隐（仅 DeepSeek / 阿里云可见）
  }

  function syncFieldsToProvider() {
    // 写回「当前正在编辑」的 provider（切换前由 syncProviderToFields 记录），
    // 防止 select 值已变、字段仍是旧数据时把旧数据灌进新 provider
    const pid = activeSettingsProviderId || state.settings.activeProviderId;
    const provider = (state.settings.providers || []).find(p => p.id === pid);
    if (!provider) return;
    // 名称不再写回（2026-12）：显示名由 Base URL 推（shared/provider-names.js），
    // 不是用户输入 —— provider.name 只是老库里那个遗留字段，原样留着不动，也不再有显示消费方。
    provider.baseUrl = $('#set-baseurl').value.trim();
    provider.protocol = $('#set-protocol').value || 'openai'; // 主进程 settings:save 还会归一化一次（唯一写入口）
    // 留空 = 不改动（主进程按 provider.id 沿用旧值，见 ipc.js settings:save 的保留语义）；
    // 只有真填了新 Key 才会覆盖它。
    const typedKey = $('#set-apikey').value.trim();
    if (typedKey) { provider.apiKey = typedKey; provider.hasApiKey = true; } // 填了新 Key：本会话内即可发送（见 providerHasKey）
    // 空框 = 被「获取模型列表」清空后尚未重新点选：保留模型服务原有模型，不能写空把选择冲掉
    const mv = $('#set-model').value.trim();
    if (mv) provider.model = mv;
  }

  // Provider 增删是明确动作，必须立即落盘，不能依赖用户之后点「保存」：
  // 否则用户删完点「取消」或直接重启，删除只发生在渲染层内存里，store.json 未动，下次启动又复活。
  function persistProviderChanges() {
    return api.saveSettings({
      providers: state.settings.providers,
      activeProviderId: state.settings.activeProviderId,
    }).then((r) => {
      // 保存被拒（例如系统加密不可用又不许明文）必须显式说话：这两个按钮是「立即落盘」语义，
      // 静默失败 = 用户以为模型服务加上了，重启后不见了（与「删掉的模型服务复活」同一个坑）。
      if (r && r.ok === false) {
        const status = $('#settings-status');
        if (status) { status.className = 'hint err'; status.textContent = r.error || '保存失败'; }
      }
      return r;
    });
  }

  /* ---------------- 分段控件：一处通用实现 + 四份配置（批次 19） ----------------
     DOM 语言始终是 .seg > .seg-btn[data-*-opt] + 一个隐藏输入。现在有四处（主题三档 / 启动落点 /
     ⚡ 取向 / 保存期限），原先四处各写一遍几乎逐字相同的十行 —— 合成一份不是为了好看，是因为这四处的
     **值语义必须一致**：点一下写隐藏输入（saveSettings 读的就是它）、高亮与 aria-pressed 一起动、
     非法值回落默认。抄第四遍的时候就是走样的开始（本仓的老毛病，见 CODEMAP 陷阱 55）。

     values 是**允许值的白名单**，而且是函数（保存期限那档的值要等 boot 里主进程下发才知道）。
     按钮数或 data-* 与白名单对不上时**当场喊出来**：那种手滑的症状是「点了没反应」，
     而「没反应」会被当成「这个设置没用」，不是「代码写错了」—— 哑失败会一直躺在那里（陷阱 53）。 */
  const THEME_SEG = {
    seg: '#theme-seg', attr: 'themeOpt', hidden: '#set-theme',
    values: () => THEME_MODES, fallback: 'system',
    get: () => (state.settings && state.settings.theme),
    set: (v) => { state.settings.theme = v; applyTheme(v); }, // 立即生效（applyTheme 内部会回写高亮）
  };
  const STARTUP_SEG = {
    seg: '#startup-seg', attr: 'startupOpt', hidden: '#set-startup',
    values: () => ['new', 'last'], fallback: 'new',
    get: () => (state.settings && state.settings.startupMode),
    set: (v) => { state.settings.startupMode = v; },
  };
  // AUTOROUTE_SEG 已随 ⚡ 退役（2026-12）：取向分段控件与隐藏输入都删了
  const RETENTION_SEG = {
    seg: '#retention-seg', attr: 'retentionOpt', hidden: '#set-retention',
    values: () => (state.retentionTiers || []).map((t) => t.key),
    fallback: 'forever',
    get: () => (state.settings && state.settings.retention),
    set: (v) => { state.settings.retention = v; renderRetentionNote(); },
  };

  function segValuesOf(cfg) {
    const v = typeof cfg.values === 'function' ? cfg.values() : cfg.values;
    return Array.isArray(v) && v.length ? v : [];
  }
  function segValueOf(cfg) {
    const vals = segValuesOf(cfg);
    const cur = cfg.get ? cfg.get() : null;
    return vals.indexOf(cur) >= 0 ? cur : cfg.fallback;
  }
  function syncSeg(cfg) {
    const v = segValueOf(cfg);
    const seg = $(cfg.seg);
    if (seg) seg.querySelectorAll('.seg-btn').forEach((b) => {
      const on = b.dataset[cfg.attr] === v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const hidden = $(cfg.hidden);
    if (hidden) hidden.value = v;
    return v;
  }
  function bindSeg(cfg) {
    const seg = $(cfg.seg);
    if (!seg) return;
    const btns = Array.from(seg.querySelectorAll('.seg-btn'));
    const vals = segValuesOf(cfg);
    if (vals.length && btns.length !== vals.length) {
      con.error('分段控件 ' + cfg.seg + ' 的按钮数（' + btns.length + '）与允许值（' + vals.length + '）不一致');
    }
    btns.forEach((b) => b.addEventListener('click', () => {
      const v = b.dataset[cfg.attr];
      if (!v) { con.error('分段控件 ' + cfg.seg + ' 的按钮缺 data-' + cfg.attr); return; }
      if (vals.length && vals.indexOf(v) < 0) { con.error('分段控件 ' + cfg.seg + ' 出现未知值：' + v); return; }
      if (cfg.set) cfg.set(v);
      syncSeg(cfg); // set 内部可能已经回写过高亮；再对齐一次无副作用（幂等）
    }));
  }
  // 旧调用名保留为薄壳：openSettings / boot / e2e 都按这些名字调，改名会牵动一大片（没必要）
  function bindThemeSeg() { bindSeg(THEME_SEG); }
  function syncThemeSeg() { syncSeg(THEME_SEG); }
  function bindStartupSeg() { bindSeg(STARTUP_SEG); }
  function syncStartupSeg() { syncSeg(STARTUP_SEG); }
  function bindRetentionSeg() { bindSeg(RETENTION_SEG); }
  function syncRetentionSeg() { return syncSeg(RETENTION_SEG); }

  /* 保存期限那行下面的一句话（清单第 5 条）：**承诺**与**事实**分成两句 ——
     「这一档会做什么」是承诺，「上次启动实际擦掉了什么」是事实。混成一句写，
     用户就没法判断它到底生效了没有（而这类开关最怕的正是「看着开了、其实没跑」）。 */
  function renderRetentionNote() {
    const el = $('#retention-note');
    if (!el) return;
    const cur = segValueOf(RETENTION_SEG);
    const t = (state.retentionTiers || []).find((x) => x.key === cur);
    const days = t ? t.days : 0;
    const on = !!(state.settings && state.settings.retentionSessions === true);
    const parts = [days
      ? '「' + (t ? t.name : cur) + '」会清掉 ' + days + ' 天前的副本' + (on ? '，对话历史也在其中' : '（对话历史不在其中）') + '。'
      : '「永久」：应用不会自动删任何东西。'];
    const r = state.retentionReport;
    if (!r || !r.at) {
      parts.push('还没有执行过清理 —— 它只在下次启动时跑。');
    } else if (r.forever) {
      parts.push('上次启动（' + fmtWhen(r.at) + '）按「永久」执行：一份都没删。');
    } else {
      const c = r.copies || {};
      const b = c.buckets || {};
      const n = (k) => (b[k] && b[k].removed) || 0;
      const name = r.tier === cur ? (t ? t.name : r.tier) : r.tier;
      let s2 = '上次启动（' + fmtWhen(r.at) + '）按「' + name + '」清掉：调试日志 ' + n('debug') + ' 份、工具输出副本 '
        + n('toolOutputs') + ' 份、明文备份 ' + n('backups') + ' 份' + (c.bytes ? '（共 ' + fmtBytes(c.bytes) + '）' : '')
        + '。运行日志与出网台账永久保存，没有参与。';
      if (r.sessions) {
        s2 += ' 对话历史 ' + r.sessions.removed + ' 条'
          + (r.sessions.keptNoTime ? '；另有 ' + r.sessions.keptNoTime + ' 条没有时间戳，按「留着」处理了' : '') + '。';
      } else {
        s2 += ' 对话历史没有参与（当时的开关是关着的）。';
      }
      parts.push(s2);
    }
    el.textContent = parts.join(' ');
  }

  /* 权限清单（清单第 11 条）：行由主进程下发的清单渲染，开关状态读 state.settings.permissions。
     为什么文案不写在 index.html 里：主进程拒绝时说的一句话与界面上写的一句话必须是同一件事
     （「界面写着关掉了、实际还通着」正是两处各写一遍的产物，见陷阱 55）。 */
  let permSig = null; // 上次渲染的「能力清单+开关态」签名（第四刀：没变就不重画）
  function renderPermissionList() {
    const host = $('#perm-list');
    if (!host) return;
    const caps = Array.isArray(state.permissionCaps) ? state.permissionCaps : [];
    const perms = (state.settings && state.settings.permissions) || {};
    // 开设置每次重画整段 innerHTML = 六行节点全换（焦点/委托风险见 paintPermRow 注释）。
    // 权限只在开关拨动时变，而那条路走 paintPermRow 单行重画 —— 签名没变就整段跳过。
    // 签名按 caps 的 key 序取开关态（不用 JSON.stringify(perms)：键序不稳会假 miss）。
    const sig = caps.map((c) => c.key + ':' + (perms[c.key] === false ? 0 : 1)).join('|');
    if (sig === permSig && host.children.length) return;
    permSig = sig;
    host.innerHTML = caps.map((c) => {
      const off = perms[c.key] === false;
      return '<label class="set-row perm-row' + (off ? ' off' : '') + '">'
        + '<div class="set-txt"><span class="set-name">' + escapeHtml(c.name) + (off ? '（已关闭）' : '') + '</span>'
        + '<span class="set-desc">' + escapeHtml(c.desc || '') + '</span></div>'
        + '<input type="checkbox" class="switch" data-perm="' + escapeHtml(c.key) + '"' + (off ? '' : ' checked') + ' />'
        + '</label>';
    }).join('');
  }

  // 单个开关的节点（**每次现查**，不许缓存：见下面 paintPermRow 的理由）
  function permRowOf(key) {
    return doc.querySelector('#perm-list input[data-perm="' + key + '"]');
  }

  // **只重画这一行**，不整段重渲染。为什么：整段 innerHTML 会把所有节点换掉 ——
  //   ① 键盘用户点一下开关就丢焦点（下一次 Tab 从列表开头重新走，而这份清单有六行）；
  //   ② 事件是**委托**在 #perm-list 上的，而**脱离文档的节点**派发的 change 到不了宿主 →
  //      外面按旧节点去拨第二次时，什么都不会发生（e2e 实测抓到的就是这一条：第二次拨不动）。
  // 一行之内要改三样：整行红字（.off）、名字后缀、开关自身的勾选态。
  function paintPermRow(key, off) {
    permSig = null; // 单行重画后旧签名作废：下次开设置整段重画一遍，保证与 state 一致
    const el = permRowOf(key);
    if (!el) return;
    const row = el.closest('.perm-row');
    if (row) {
      row.classList.toggle('off', off);
      const name = row.querySelector('.set-name');
      const cap = (state.permissionCaps || []).find((c) => c.key === key);
      if (name && cap) name.textContent = cap.name + (off ? '（已关闭）' : '');
    }
    el.checked = !off;
  }

  // 开关**点一下立即存**：不走 settings-form 的提交，也不进 saveSettings 的载荷（写入口只有
  // app:set-permission 一个，见 ipc.js）——「先展开分区、再点保存」在最该用它的时候往往来不及。
  function bindPermissions() {
    const host = $('#perm-list');
    const tip = $('#perm-status');
    const nameOf = (key) => {
      const c = (state.permissionCaps || []).find((x) => x.key === key);
      return c ? c.name : key;
    };
    if (host) {
      host.addEventListener('change', async (e) => {
        const el = e.target.closest('input[data-perm]');
        if (!el) return;
        const key = el.dataset.perm;
        const want = el.checked;
        let r = null;
        try { r = await api.setPermission(key, want); } catch { r = null; }
        if (!r || !r.ok) {
          // 失败要显示出来**并把开关弹回原样**：静默的失败下一个人只会当成「开关坏了」（陷阱 53）
          if (tip) tip.textContent = '没能改「' + nameOf(key) + '」：' + ((r && r.error) || '主进程没有回应');
          el.checked = !want;
          return;
        }
        state.settings.permissions = r.permissions || state.settings.permissions;
        if (tip) tip.textContent = '「' + nameOf(key) + '」已' + (want ? '打开' : '关闭') + '，立即生效。';
        // 以主进程回给的那份为准重画**这一行**（别整段重渲染，见 paintPermRow 那两条理由）
        paintPermRow(key, state.settings.permissions[key] === false);
      });
    }
    const reset = $('#perm-reset');
    if (reset) {
      reset.addEventListener('click', async () => {
        const caps = Array.isArray(state.permissionCaps) ? state.permissionCaps : [];
        let r = null;
        for (const c of caps) r = await api.setPermission(c.key, true);
        if (r && r.ok) {
          state.settings.permissions = r.permissions || state.settings.permissions;
          for (const c of caps) paintPermRow(c.key, false); // 逐行改，不整段重渲染
          if (tip) tip.textContent = caps.length + ' 项都已打开。';
        } else if (tip) {
          tip.textContent = '没能全部打开：' + ((r && r.error) || '主进程没有回应');
        }
      });
    }
  }

  /* 设置窗左分区导航（v2 布局）：
     - 点击 = 滚到对应分区；目标是折叠区就先展开再定位（否则会滚到一条闭着的横线，看着像没反应）
     - 滚动 = 反向高亮当前分区，让人始终知道自己在哪一段
     - 位置一律相对 .settings-body 自己算（不用 scrollIntoView：那会顺带滚外层，而 dialog 不该被滚）
     data-goto 必须是 .settings-body 内某个分区的 id，加新分区时两头一起加 */
  function bindSettingsNav() {
    const body = $('.settings-body');
    const btns = Array.from(doc.querySelectorAll('.setnav-item'));
    if (!body || !btns.length) return;
    const relTop = (el, br) => el.getBoundingClientRect().top - br.top + body.scrollTop;
    btns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const t = doc.getElementById(btn.dataset.goto);
        if (!t) return;
        // 2026-12 设置重设计：高级/隐私已是常开 section（不再是 details），没有「先展开」这道闸；
        // 留着这行守卫是给未来若再出现折叠区时兜底（section 上没有 open 属性，赋值无副作用）。
        if (t.tagName === 'DETAILS') t.open = true;
        // 总览懒加载：点导航进「隐私与数据」这一刻才清点（含 e2e/键盘路径；滚轮进入走 paintNav）
        if (btn.dataset.goto === 'settings-data') ensureDataSummary();
        raf(() => {
          body.scrollTo({ top: Math.max(0, relTop(t, body.getBoundingClientRect()) - 14), behavior: 'smooth' });
        });
        btns.forEach((b) => b.classList.toggle('active', b === btn));
      });
    });
    // 滚轮转发（批次 17）：光标停在左导航或底栏上时，wheel 不会落到 .settings-body（那两块不可滚），
    // 用户以为「设置里滚不到下面的隐私分区」（清单第 13 条）→ 把这两处的 wheel 转给正文。
    // passive:false 才允许 preventDefault；behavior:'instant' 绕开 .settings-body 的 scroll-behavior:smooth
    // （smooth 在这里只会让滚轮发黏，而且 e2e 派发的合成事件需要立刻看到位移）。
    const forwardWheel = (el) => {
      if (!el) return;
      el.addEventListener('wheel', (e) => {
        if (!e.deltaY) return;
        // 光标本来就在可滚正文里 → 交给原生滚动，转发会滚两遍（2026-12 补守卫）。
        // contains 防御：vm 测试桩的节点可能没这个方法，缺了就按「不在正文里」走转发（旧行为）。
        if (typeof body.contains === 'function' && body.contains(e.target)) return;
        body.scrollBy({ top: e.deltaY, behavior: 'instant' });
        e.preventDefault();
      }, { passive: false });
    };
    forwardWheel(doc.querySelector('.settings-nav'));
    forwardWheel(doc.querySelector('.settings-foot'));
    // 用户原话「高级/隐私用滚轮滑不到，必须点一下」：光标停在分区标题、对话框内边距/壳上时
    // wheel 不落正文。把整个 dialog 与两个分区也接进转发（contains 守卫保证不双滚）。
    // 2026-12：两区已改常开 section —— 内容本身就在滚动流里，转发只剩「光标停在标题/壳上」这一档。
    forwardWheel(doc.getElementById('settings-dialog'));
    forwardWheel(doc.getElementById('settings-advanced'));
    forwardWheel(doc.getElementById('settings-data'));

    // 掉帧收口（2026-12，用户原话「设置界面为什么会掉帧」）：
    // 旧版每个 scroll 事件做 6 次 getBoundingClientRect（body + 5 分区）—— 一帧内多个事件
    // 全量重量，叠上 hover 展开说明的反复重排，滚动就掉帧。三件一起治：
    //   ① 分区位置用 offsetTop 缓存（开设置/resize 时重建），滚动中零布局读取；
    //   ② 高亮合帧：一帧最多算一次（rAF），事件再多也不叠加；
    //   ③ 滚动期间给 body 挂 .scrolling：CSS 冻结 hover 展开说明（行高不再变 → 不重排、
    //      内容不在光标下跳）；停滚 160ms 解冻。点击钉住(.open)不受冻结影响。
    let tops = null; // [{btn, top}]：分区相对 body 的文档位置（offsetTop 链，不含滚动位移）
    const docTopOf = (el) => {
      if (!el) return NaN;
      // 主路径：offsetTop 链（零强制布局）。vm 测试桩没有 offsetParent/offsetTop ——
      // 回落旧版 getBoundingClientRect 口径（桩的 _rectTop 就是按它设的），真浏览器不走这支。
      if (typeof el.offsetTop !== 'number') {
        const br = body.getBoundingClientRect();
        return el.getBoundingClientRect().top - br.top + body.scrollTop;
      }
      let y = 0;
      for (let n = el; n && n !== body; n = n.offsetParent) y += n.offsetTop || 0;
      return y;
    };
    const rebuildTops = () => {
      tops = btns.map((b) => ({ btn: b, top: docTopOf(doc.getElementById(b.dataset.goto)) }))
        .filter((x) => Number.isFinite(x.top));
    };
    let hlPending = false;
    const paintNav = () => {
      hlPending = false;
      if (!tops) rebuildTops();
      const y = body.scrollTop + 40; // 上沿留 40px 判定带：刚滚过标题就算进新分区
      let cur = btns[0];
      for (const x of tops) if (x.top <= y) cur = x.btn;
      btns.forEach((b) => b.classList.toggle('active', b === cur));
      // 滚进「隐私与数据」同样触发懒加载（ensureDataSummary 自带 loaded 闸，重复调零开销）
      if (cur && cur.dataset.goto === 'settings-data') ensureDataSummary();
    };
    let settleTm = null;
    body.addEventListener('scroll', () => {
      body.classList.add('scrolling');
      if (settleTm) clearTimeout(settleTm);
      settleTm = setTimeout(() => { body.classList.remove('scrolling'); settleTm = null; }, 160);
      if (hlPending) return;
      hlPending = true;
      raf(paintNav);
    });
    // 开设置重算缓存（内容/展开态可能变了）；窗口 resize 同理。重复 bind 不叠监听（模块只 bind 一次，
    // 但 openSettings 每次都调 invalidate —— 幂等）。
    navInvalidate = rebuildTops;
    if (typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('resize', () => { tops = null; });
    }
  }
  // 供 openSettings 调用的缓存失效钩子（bindSettingsNav 之前 openSettings 先跑也不炸：null 守卫）
  let navInvalidate = null;

  /* ⚡ 取向分段控件已退役（2026-12）：绑定/同步/配置全删。撤掉原生 select 的理由（分段钮
     一眼三档、一次点击）由输入条上的会话模式钮继承 —— 那是三档轮换，连分段都不用。 */

  function openSettings(statusMsg) {
    const s = state.settings;
    closeProviderMenu(); // 上次离开时可能开着模型服务下拉，重开不能残留展开态
    activeSettingsProviderId = s.activeProviderId; // 每次打开都从「已保存的活跃模型服务」开始编辑
    // 模型列表有缓存就直接展示（输入框下拉或上次获取过），不用每次重开设置都重点「获取模型列表」
    fetchedModels = (state.providerModels[s.activeProviderId] || []).slice();
    pickerEmptyMsg = '';
    $('#model-picker').hidden = true; // 每次打开从收起态开始，列表由「获取列表」或点输入框再展开
    renderProviderSelect();
    syncProviderToFields();
    $('#set-temp').value = typeof s.temperature === 'number' ? s.temperature : '';
    // 罚项已删（2026-12）：不再回填；老库已存值保存时归一为 null（= 不发），见 saveSettings。
    // 余额查询保留（用户明确要）：AccessKey 两框在「模型服务」卡尾部，回填语义照旧。
    $('#set-akid').value = s.aliyunAkId || '';
    $('#set-aksecret').value = '';
    // 隐私批次 8：akSecret 同样不下发 → 留空 = 不改动（placeholder 说明），清空走「清除已保存的密钥」
    $('#set-aksecret').placeholder = s.hasAkSecret ? '已保存（留空即不修改）' : 'sk-...';
    $('#set-system').value = s.systemPrompt || '';
    $('#set-greetings').value = s.greetings || '';
    $('#set-workspace').value = s.workspace || '';
    $('#set-docdir').value = s.docDir || ''; // 文档目录（方案 B）：留空 = 不启用；2026-12 起也是第二可写根（原「资料目录」已取消）
    // 禁碰名单（2026-12）：一行一个路径回填；主进程真源是数组，界面是 textarea
    $('#set-deny-paths').value = (Array.isArray(s.denyPaths) ? s.denyPaths : []).join('\n');
    $('#set-debug').checked = !!s.debugMode;
    $('#set-plaintext').checked = !!s.allowPlaintextKeys; // 明文保存闸门（隐私批次 4）
    $('#set-content-protect').checked = !!s.hideFromScreenShare; // 屏幕共享遮挡（隐私批次 8）
    $('#set-close-guard').checked = s.closeGuard !== false; // 防误关（默认开，缺字段当开 —— 与主进程判据同口径）
    // 隐私与本地数据（批次 2/3/7）：四个上限 + 自动总结开关 + 总览。缺项一律按「默认值」回填，
    // 与主进程 DEFAULTS 同口径（老库里没有这些字段，不该因此显示成空框、更不能存成空覆盖掉默认）。
    $('#set-autotitle').checked = s.autoSummarizeTitle !== false;
    // 会话历史加密（隐私批次 6）：开关状态 + 锁定/解密失败的现场说明
    $('#set-encrypt-sessions').checked = !!s.encryptSessions;
    // 写库掩码（隐私批次 10）：默认开，所以判据是「显式关掉才算关」（缺字段当开，与主进程同一套判法）
    $('#set-mask-secrets').checked = s.maskSecretsOnSave !== false;
    $('#set-mask-tool-out').checked = s.maskSecretsInToolOutput !== false; // 工具输出掩码（批次 11）
    renderSessionEncNote();
    $('#set-debug-text').value = Number.isFinite(s.debugTextLimit) ? s.debugTextLimit : 200;
    $('#set-debug-resp').value = Number.isFinite(s.debugResponseLimit) ? s.debugResponseLimit : 8000;

    setDataStatus('');
    // 第四刀（2026-12「设置还是很卡」）：开设置不再自动清点（一趟 IPC + 主进程目录枚举，
    // 加密/锁定库还回落整库读）——只重置为待清点占位，进入「隐私与数据」分区才懒加载。
    resetDataSummary();
    $('#debug-panel').hidden = !s.debugMode;
    $('#set-flash').checked = s.attentionFlash !== false; // 未设置过的新老库都按「开」
    $('#set-maxrounds').value = s.maxToolRounds || 48;
    $('#set-context-window').value = typeof s.contextWindow === 'number' && s.contextWindow > 0 ? s.contextWindow : '';
    $('#set-vision').value = router() ? router().formatVisionCaps(s.visionCaps) : '';
    syncThemeSeg();     // 主题三档（浅色/深色/跟随系统，批次 17）
    syncStartupSeg();   // 启动落点（新对话 / 上次的对话，批次 17）
    // 保存期限（清单第 5 条）：勾选态与高亮分开回填；说明句每次开设置都重算一遍（它含「上次清理」的事实）
    const retSec = $('#set-retention-sessions');
    if (retSec) retSec.checked = !!(s.retentionSessions === true);
    syncRetentionSeg();
    renderRetentionNote();
    renderPermissionList(); // 权限清单（清单第 11 条）：每次开设置都按主进程那份重画一遍
    const status = $('#settings-status');
    status.textContent = statusMsg || '';
    status.className = 'hint' + (statusMsg ? ' err' : '');
    renderKeySecurityNote();
    renderModelPicker();
    // v2 布局：重开一律回到「模型服务」分区顶部，导航高亮同步归位（上次滚到哪儿不该被记住）
    const sb = $('.settings-body');
    if (sb) sb.scrollTop = 0;
    doc.querySelectorAll('.setnav-item').forEach((b, i) => b.classList.toggle('active', i === 0));
    dlg().showModal();
    if (navInvalidate) navInvalidate(); // 掉帧收口：showModal 后布局已定，重建分区位置缓存
  }

  // 密钥存储状态：一行小字（旧版是整句「明文保存在 %APPDATA%...」占掉底栏一行）
  function renderKeySecurityNote(allowPlainOverride) {
    const el = $('#key-security');
    if (!el) return;
    const secure = !!state.secureStorage;
    // 勾选「允许明文保存」时立即改文案：用户要能当场看见「我刚同意了什么」
    const allowPlain = allowPlainOverride === undefined ? !!state.settings.allowPlaintextKeys : !!allowPlainOverride;
    el.className = 'security-note' + (secure ? '' : ' warn');
    // 🔒 emoji 已删（2026-12 用户「这个丑陋的锁图标，那么就删了」）：系统 emoji 字体彩色块
    // 与应用单色线条语言两回事；安全语义靠文案本身 + warn 态红字，不靠图标。
    el.textContent = secure
      ? '密钥已由系统加密后保存在本机'
      : (allowPlain
        ? '⚠ 系统加密不可用：你已允许明文保存，密钥会以明文写入本机'
        : '⚠ 系统加密不可用：带密钥的保存会被拒绝（需勾选下面「允许明文保存」）');
    // 不用原生 title（项目约定：系统小方框一律换 aria-label）
    el.setAttribute('aria-label', secure
      ? '密钥已用系统钥匙串（Windows DPAPI）加密后写入 store.json，换用户或换机器都解不开'
      : (allowPlain
        ? '当前系统不支持安全存储，但你勾选了「允许明文保存（不推荐）」：API Key 会以明文写入 store.json'
        : '当前系统不支持安全存储：带密钥的保存会被主进程拒绝，直到你勾选「允许明文保存（不推荐）」'));
    el.hidden = false;
  }

  function checkBaseUrlHint() {
    const v = $('#set-baseurl').value.trim();
    // /v1 提示只对 OpenAI 兼容协议有意义（anthropic/gemini 的 base 不带 /v1 是正常的，见 protocol.endpoint）
    const proto = ($('#set-protocol') && $('#set-protocol').value) || 'openai';
    $('#baseurl-hint').hidden = proto !== 'openai' || !v || /\/v\d+$/.test(v);
    const warn = $('#baseurl-warn');
    if (!warn) return;
    const insecure = insecureBaseUrl(v);
    warn.hidden = !insecure;
    warn.textContent = insecure
      ? '⚠ 这是明文 http 地址：请求内容与 API Key 都会以明文经过网络。请改用 https（本机回环地址 http://127.0.0.1 或 localhost 除外）。'
      : '';
  }

  // 协议提示（2026-12 多协议）：选官方协议时把「Base URL 该填什么」说出来 ——
  // 用户最容易犯的错是拿着兼容网关的地址选官方协议（或反过来），400/404 看着像 Key 坏了。
  function checkProtocolHint() {
    const el = $('#protocol-hint');
    if (!el) return;
    const proto = ($('#set-protocol') && $('#set-protocol').value) || 'openai';
    if (proto === 'anthropic') {
      el.hidden = false;
      el.textContent = 'Base URL 填 https://api.anthropic.com（带不带 /v1 都认）；Key 是 sk-ant-… 的官方密钥。中转网关请选「OpenAI 兼容」。';
    } else if (proto === 'gemini') {
      el.hidden = false;
      el.textContent = 'Base URL 填 https://generativelanguage.googleapis.com；Key 是 AI Studio 的 API Key。中转网关请选「OpenAI 兼容」。';
    } else {
      el.hidden = true;
      el.textContent = '';
    }
  }

  /* ---------------- 明文传输告警（隐私批次 5） ----------------
     Base URL 写成 http:// 时，请求内容与 API Key 都是明文过网（CSP 只约束渲染层的加载与连接，
     管不到主进程 fetch 出去的东西）。这里只管「让用户至少看见一次」，**不拦发送**：
     本机回环地址（localhost / 127.0.0.1 / ::1）是常见且合理的用法（Ollama、llama.cpp、本地 mock），
     不该被一起当成危险线路，否则警告会因为噪音化而被无视。 */
  function insecureBaseUrl(u) {
    try {
      const url = new URL(String(u || '').trim());
      if (url.protocol !== 'http:') return false; // https / 非 http / 非法串一律不警告
      const h = String(url.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
      return !(h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost'));
    } catch { return false; }
  }

  // 每条 Base URL 只提示一次（记在本会话内存里，不落盘）：这类告警的价值在「你至少有一次机会意识到」，
  // 每次发送都弹就成了用户必然学会无视的噪音。
  const insecureWarned = new Set();
  function warnInsecureTransport(provider) {
    const url = String((provider && provider.baseUrl) || '').trim();
    if (!insecureBaseUrl(url) || insecureWarned.has(url)) return;
    insecureWarned.add(url);
    showComposerWarn(`⚠ 当前模型服务是明文 http（${url}）：请求内容与 API Key 会以明文经过网络。请改用 https，或把模型服务换成本机地址（http://127.0.0.1 / localhost）。`);
  }

  /* ---------------- 模型列表（设置窗内获取/点选） ---------------- */

  let fetchedModels = [];
  let pickerEmptyMsg = ''; // 列表区空态文案（获取失败/模型服务无模型时写明原因，不再只藏在下角状态栏）

  // 摊开列表并滚到可见处：单靠「底部状态栏一行小字」反馈太弱，用户观感=点了没反应
  function revealModelPicker() {
    const panel = $('#model-picker');
    panel.hidden = false;
    renderModelPicker();
    try { panel.scrollIntoView({ block: 'nearest' }); } catch {}
  }

  // 显示所有获取到的模型；输入文字过滤；点选后立即收起列表（选完不留列表挡在设置里）
  function renderModelPicker() {
    const list = $('#model-picker-list');
    const filter = $('#set-model').value.trim().toLowerCase();
    list.innerHTML = '';
    const shown = filter
      ? fetchedModels.filter((id) => id.toLowerCase().includes(filter))
      : fetchedModels;
    // 选中高亮：优先框里当前值；框被「获取模型列表」清空后按该模型服务已保存的模型高亮（仍看得见当前在用哪个）
    // 注解按**正在编辑的这个模型服务**查（它不一定是活跃模型服务）：同名模型在不同模型服务是两个价、两段注解
    const prov = (state.settings.providers || []).find((p) => p.id === activeSettingsProviderId);
    const cur = $('#set-model').value.trim() || (prov && prov.model) || '';
    for (const id of shown) {
      const b = doc.createElement('button');
      b.type = 'button';
      b.className = 'mini-item';
      const note = modelNote(id, activeSettingsProviderId);
      b.innerHTML = `<span class="pick-name">${escapeHtml(prettyModel(id))}</span>` +
        (note ? `<span class="pick-note">${escapeHtml(note)}</span>` : '');
      if (id === cur) b.classList.add('selected');
      b.addEventListener('click', () => {
        $('#set-model').value = id;
        syncFieldsToProvider(); // 选择立即生效进 provider.model：之后获取清空框也不会丢这次选择
        $('#model-picker').hidden = true; // 点选即收起：用户要的是「选完列表就消失」
        renderModelPicker();
      });
      list.appendChild(b);
    }
    // 空态文案分三种：有关键字→无匹配；获取失败→写明原因；从未获取→提示去点「获取列表」
    // （旧实现失败时列表区始终隐藏，用户以为「点了没反应」）
    if (!shown.length) {
      const msg = filter ? '无匹配模型' : (pickerEmptyMsg || '暂未获取模型列表，点右上「获取列表」拉取');
      list.innerHTML = `<div class="pick-empty">${escapeHtml(msg)}</div>`;
    }
    // 无缓存且无待展示文案时保持收起：用户没主动要列表，就别摊开占高度
    if (!fetchedModels.length && !pickerEmptyMsg) $('#model-picker').hidden = true;
  }

  async function fetchModelList() {
    syncFieldsToProvider(); // 先保存当前 provider 的编辑
    const btn = $('#fetch-models');
    const status = $('#settings-status');
    const btnLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = '获取中…';
    status.className = 'hint';
    status.textContent = '';
    pickerEmptyMsg = '';
    try {
      const r = await api.fetchModels({
        baseUrl: $('#set-baseurl').value.trim(),
        apiKey: $('#set-apikey').value.trim(),
        protocol: $('#set-protocol').value || 'openai'
      });
      if (!r.ok) {
        // 失败也要把列表区摊开并写明原因：旧实现只改底部状态文字，观感=点了没反应
        fetchedModels = [];
        state.providerModels[activeSettingsProviderId] = [];
        $('#set-model').value = '';
        pickerEmptyMsg = '获取失败：' + r.error;
        revealModelPicker();
        status.className = 'hint err';
        status.textContent = '获取模型列表失败';
        return;
      }
      fetchedModels = r.models || [];
      state.providerModels[activeSettingsProviderId] = fetchedModels; // 按模型服务缓存：设置重开/输入框下拉可直接复用
      // 获取即清空模型框：旧行为里框里的上次选择（如 3.8 max）会当过滤关键词，列表只剩含该关键词的模型；
      // 用户点「获取列表」要的是 API 的全量模型。选择不会丢——已同步在 provider.model，列表按它高亮
      $('#set-model').value = '';
      pickerEmptyMsg = fetchedModels.length ? '' : '该模型服务未返回任何模型（检查 Base URL 是否以 /v1 结尾）';
      revealModelPicker();
      status.textContent = fetchedModels.length ? `已获取 ${fetchedModels.length} 个模型，点选即用` : '';
    } catch (e) {
      fetchedModels = [];
      pickerEmptyMsg = '获取失败：' + (e && e.message ? e.message : String(e));
      revealModelPicker();
      status.className = 'hint err';
      status.textContent = '获取模型列表失败';
    } finally {
      btn.disabled = false;
      btn.textContent = btnLabel;
    }
  }

  /* 罚项输入解析（2026-10-26）：空框 / 非法值 / 越界一律回落 null（= 主进程不发）。
     OpenAI 口径范围是 [-2, 2]；这里越界时 clamp 而不是丢弃，让「填 3 的人得到 2」比「填 3 的人得到不发」更可预期。 */
  function clampPenalty(raw) {
    const t = String(raw == null ? '' : raw).trim();
    if (t === '') return null;
    const n = parseFloat(t);
    if (Number.isNaN(n)) return null;
    return Math.min(2, Math.max(-2, n));
  }

  async function saveSettings(e) {
    e.preventDefault();
    syncFieldsToProvider(); // 保存当前 provider 编辑
    // 主题与启动落点：分段控件写的隐藏输入是唯一真源（老库/夹具缺字段才回落 state）
    const themeSel = $('#set-theme');
    const theme = themeSel && THEME_MODES.indexOf(themeSel.value) >= 0 ? themeSel.value : (state.settings.theme || 'system');
    const tempRaw = $('#set-temp').value.trim();
    const temp = tempRaw === '' ? null : Math.min(2, Math.max(0, parseFloat(tempRaw)));
    const payload = {
      providers: state.settings.providers,
      activeProviderId: state.settings.activeProviderId, // 自定义下拉切换时已即时更新 state，以它为准
      // 模型以活跃模型服务已同步的 model 为准（框可能被获取清空，空框不代表清除选择）
      model: (activeProvider() && activeProvider().model) || $('#set-model').value.trim() || state.settings.model || '',
      temperature: Number.isNaN(temp) ? null : temp,
      // 罚项（2026-12 删）：界面已无入口，保存一律 null = 不发 —— 老库里存过的值也在这里
      // 一次性归一掉（主进程 chat-service 只认 number，null 天然不发）。clampPenalty 函数保留
      // 给老调用方/单测，但保存链路不再读任何输入框。
      frequencyPenalty: null,
      presencePenalty: null,
      systemPrompt: $('#set-system').value,
      greetings: $('#set-greetings').value,
      // 余额查询保留（2026-12 恢复，用户明确要）：AccessKey 两框在「模型服务」卡尾部。
      // akSecret 空串 = 主进程「留空不改动」；真要清走「隐私与数据 → 清除已保存的密钥」。
      aliyunAkId: $('#set-akid').value.trim(),
      aliyunAkSecret: $('#set-aksecret').value.trim(),
      workspace: $('#set-workspace').value.trim(),
      docDir: $('#set-docdir').value.trim(), // 文档目录（方案 B）：留空 = 不启用；第二可写根 + OOXML/PDF 读豁免（原「资料目录」2026-12 已取消）
      // 禁碰名单（2026-12）：textarea 一行一个 → 去空行/首尾空白/去重（大小写不敏感，Windows 语义）。
      // 判定真源在主进程 shared/denylist.js；这里只做形状归一，不做判定。
      denyPaths: (() => {
        const seen = new Set(); const out = [];
        for (const line of String($('#set-deny-paths').value || '').split(/\r?\n/)) {
          const t = line.trim();
          if (!t) continue;
          const k = t.toLowerCase();
          if (seen.has(k)) continue;
          seen.add(k); out.push(t);
        }
        return out;
      })(),
      debugMode: $('#set-debug').checked,
      allowPlaintextKeys: $('#set-plaintext').checked, // 隐私批次 4：默认关，只有显式勾选才放行明文
      hideFromScreenShare: $('#set-content-protect').checked, // 隐私批次 8：屏幕共享遮挡
      closeGuard: $('#set-close-guard').checked, // 防误关：点 × 弹退出确认框（默认开）
      // 隐私与本地数据（批次 2/3/7）：0 是合法值（= 不截断），但空框/非法值要给回默认，
      // 不能落成 null —— 主进程那边 debugLimitOf 会把非法值当默认，但保留期那两个（份数/天数）会走 clamp，
      // 语义上「空框」应当等于「用默认」，这里显式写出来，别让两种「没填」在磁盘上长得不一样。
      // 保存期限（清单第 5 条）：值从隐藏输入读（分段控件的唯一真源），只认四档，其余回落永久；
      // 主进程那边还会再归一化一次（它是权威），这里只保证不把垃圾写进设置对象。
      retention: (() => {
        const el = $('#set-retention');
        const v = el ? el.value : '';
        return (state.retentionTiers || []).some((t) => t.key === v) ? v : 'forever';
      })(),
      retentionSessions: !!($('#set-retention-sessions') || {}).checked,
      autoSummarizeTitle: $('#set-autotitle').checked,
      // 会话历史加密（隐私批次 6）：默认关；系统加密不可用时主进程会拒绝开启（回 {ok:false,error}）
      encryptSessions: $('#set-encrypt-sessions').checked,
      // 写库掩码（隐私批次 10）：无闸门（不像加密会话历史那样依赖系统钥匙串）—— 它只是字符串替换
      maskSecretsOnSave: $('#set-mask-secrets').checked,
      // 工具输出掩码（隐私批次 11）：无闸门（不需要系统钥匙串），只是字符串替换
      maskSecretsInToolOutput: $('#set-mask-tool-out').checked,
      debugTextLimit: intOr($('#set-debug-text').value, 200, 0, 100000),
      debugResponseLimit: intOr($('#set-debug-resp').value, 8000, 0, 10000000),

      attentionFlash: $('#set-flash').checked,
      // 轮次上限：非法/空值回落 48，超出封顶 200（防手滑填个天文数字让失控循环烧钱）
      maxToolRounds: (() => {
        const n = parseInt($('#set-maxrounds').value, 10);
        if (!Number.isFinite(n) || n <= 0) return 48;
        return Math.min(n, 200);
      })(),
      // 上下文窗口 override：留空/非法/超出 [4096, 2000000] → null（按模型自动判断，见 contextWindowFor）
      contextWindow: parseContextWindow($('#set-context-window').value),
      // ⚡ autoRoute 已退役（2026-12）：不再保存取向/规则；老库里的 autoRoute 字段原样留着不动
      // （不主动删用户数据 —— 与「余额查询被删」那次教训同一条纪律），只是没有任何消费方了。
      // 视觉能力声明（P0.5-4）：解析在 router.js（一份真源）。路由器没加载（热加载途中）时**保留原值** ——
      // 不能像「规则」那样落成空表，那等于把用户手写的逃生口悄悄清掉。
      visionCaps: router() ? router().parseVisionCaps($('#set-vision').value) : (state.settings.visionCaps || {}),
      theme,
      // 启动落点（批次 17）：'new' = 打开落到新对话主页；'last' = 回到上次那个对话
      startupMode: $('#set-startup') && $('#set-startup').value === 'last' ? 'last' : 'new',
    };
    const r = await api.saveSettings(payload);
    const status = $('#settings-status');
    if (!r.ok) {
      status.className = 'hint err';
      status.textContent = r.error;
      // 加密开关被闸门拒了：把勾选框退回原样，别让界面显示成「已开启」
      if (/系统加密不可用/.test(r.error || '')) {
        $('#set-encrypt-sessions').checked = !!state.settings.encryptSessions;
        $('#set-mask-secrets').checked = state.settings.maskSecretsOnSave !== false;
        $('#set-mask-tool-out').checked = state.settings.maskSecretsInToolOutput !== false;
        renderSessionEncNote();
      }
      return;
    }
    Object.assign(state.settings, payload);
    // 保存成功后把明文 Key 从渲染层内存里抹掉（隐私批次 8）：payload 里还带着用户刚敲进框里的那份，
    // 而 app:get-state 下发的本来就是脱敏版 —— 本地留着明文，等于把刚堵上的口子重新留在自己手里。
    // 「配过没有」改用 hasApiKey / hasAkSecret 记住（send() 靠 providerHasKey 放行）；这两个标记只活在
    // 下发给渲染层的那一份里，回传时由主进程 settings:save 删掉，不会落进 store.json。
    for (const p of state.settings.providers || []) {
      if (p.apiKey) { p.hasApiKey = true; p.apiKey = ''; }
    }
    if (state.settings.aliyunAkSecret) { state.settings.hasAkSecret = true; state.settings.aliyunAkSecret = ''; }
    applyTheme(theme);
    updateComposerModel();
    renderMessages(); // 问候语池等设置变更后立即刷新空态
    status.className = 'hint';
    status.textContent = '已保存';
    setTimeout(() => dlg().close(), 400);
  }

  // 三个状态住模块内，但 app.js 的 bind()（模型框 focus/input、增删模型服务）与余额区要读写它们
  // —— 经访问器，不直接摸变量（第十三刀接缝；侦察漏点，搬移后由残留引用扫描抓出）
  function getFetchedModels() { return fetchedModels; }
  function setFetchedModels(v) { fetchedModels = Array.isArray(v) ? v : []; }
  function getPickerEmptyMsg() { return pickerEmptyMsg; }
  function getActiveSettingsProviderId() { return activeSettingsProviderId; }

  return {
    configure,
    getFetchedModels, setFetchedModels, getPickerEmptyMsg, getActiveSettingsProviderId,
    renderProviderSelect, closeProviderMenu, switchSettingsProvider,
    syncProviderToFields, syncFieldsToProvider, persistProviderChanges, refreshProviderNameField,
    THEME_SEG, STARTUP_SEG, RETENTION_SEG,
    segValuesOf, segValueOf, syncSeg, bindSeg,
    bindThemeSeg, syncThemeSeg, bindStartupSeg, syncStartupSeg,
    bindRetentionSeg, syncRetentionSeg,
    renderRetentionNote, renderPermissionList, permRowOf, paintPermRow, bindPermissions,
    bindSettingsNav, openSettings, renderKeySecurityNote, checkBaseUrlHint, checkProtocolHint,
    insecureBaseUrl, warnInsecureTransport,
    revealModelPicker, renderModelPicker, fetchModelList, clampPenalty, saveSettings,
  };
});
