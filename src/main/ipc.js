// ipc.js — 渲染→主 的全部 invoke 通道注册
const { ipcMain, dialog, app, shell, clipboard, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const store = require('./store');
const sessionSearch = require('../shared/session-search'); // 侧栏搜索取词/判定单一真源（渲染层兜底共用同一份，谁也不许抄第二份）
const providerNames = require('../shared/provider-names'); // 模型服务显示名真源（2026-12：名字由 Base URL 推，主进程报错也要说同一个名字）
const balanceKind = require('../shared/balance-kind'); // 谁能查官方余额的唯一真源（2026-12：别把别家的余额记到这家名下）
const balance = require('./balance');
const priceSync = require('./price-sync'); // 同步官方价（2026-12）：拉定价页+只补缺键，解析在 shared/aliyun-pricing
const fresh = require('./fresh');
const localdata = require('./localdata'); // 本地数据总览与清理 + 调试日志目录（隐私批次 2/3）
const secrets = require('./secrets');     // 工具输出进会话那一刻掩（隐私批次 11）：纯函数、无状态
const streamLog = require('./stream-log'); // 取证日志：掩到了几处只写 kind 与计数（绝不回显明文）
const toolBytes = require('./tool-bytes'); // 工具字节账本（token 降本批次）：流收尾清本批累计，防 Map 泄漏
const permissions = require('./permissions'); // 权限清单（清单第 11 条）：判定唯一入口，纯函数无状态
const retention = require('./retention'); // 保存期限（清单第 5 条）：档位/分界线，纯函数 + 上次清理结果；清理动作在 main.js 启动时做
const egress = require('./egress'); // 出网台账查看器（2026-12「为什么我自己不可以读」）：只读解析在主进程，渲染层只递卷号

// 开发期热加载（改主进程模块免重启）：
//   · tools.js —— 无模块级可变状态，每次取最新，磁盘一改即刻生效
//   · chat-service.js —— 有 controllers / toolContexts 在途状态，只在空闲时换实例，避免打断在途流
const tools = () => fresh.loadFresh('./tools');
const chat = () => fresh.loadHot('./chat-service', (m) => typeof m.isIdle !== 'function' || m.isIdle());
// 生成通道（2026-12 批次 A）：与 chat 同一条热更纪律（有在途请求就不换实例，别把正在生成的
// AbortController 连同旧实例一起丢掉 —— 那时 gen:stop 就打不到它了）
const gen = () => fresh.loadHot('./gen-service', (m) => typeof m.inFlight !== 'function' || m.inFlight() === 0);
const MAX_IMAGE_BYTES = require('./blobs').MAX_IMAGE_BYTES; // 常量收敛：8MB 只留 blobs.js 一处真源（作业 4）

function register(getWin) {
  // 根据 providerId 查找 provider 配置；未传时使用活跃 provider
  function getProvider(id) {
    const st = store.get().settings;
    const providers = st.providers || [];
    const findId = id || st.activeProviderId;
    return providers.find(p => p.id === findId) || null;
  }

  /* 权限清单（清单第 11 条）：判定只在主进程做 —— 渲染层那份只用来画开关与提前劝一句。
     两个小助手只读当前设置，不改任何状态；每次调用现读，所以开关是**立即生效**的（不必重启、不必重开会话）。 */
  const permOff = (cap) => !permissions.allowed(store.get().settings, cap);
  const permErr = (cap) => permissions.denyReason(store.get().settings, cap);

  /* 密钥不出主进程（隐私批次 8）：下发给渲染层的 state 里**不含任何明文密钥**。
     为什么：隐私批次 1 的整个前提就是「导航闸门一旦被绕开，远端页里的脚本可以直接调
     window.api.getState()，拿到的正是明文 API Key + 全部会话」——闸门补住了，钥匙却还在屋里
     （app.js 把明文填进 #set-apikey，type=password 只是视觉遮挡，任何能读到 DOM/JS 上下文的
     代码都能取到）。现在只下发「有没有」这个事实：
       · providers[].apiKey  → ''  + hasApiKey: bool
       · settings.aliyunAkSecret → '' + hasAkSecret: bool
     渲染层表单里留空 = 「不改动」（保留语义见 settings:save），要清空走显式 clearApiKey 标记。
     真值只在主进程用：chat:start 注入、models:fetch / balance:fetch 回落、余额查询。 */
  function maskSecrets(st) {
    if (st && st.settings) {
      if (Array.isArray(st.settings.providers)) {
        for (const p of st.settings.providers) {
          if (!p || typeof p !== 'object') continue;
          p.hasApiKey = !!p.apiKey;
          p.apiKey = '';
        }
      }
      st.settings.hasAkSecret = !!st.settings.aliyunAkSecret;
      st.settings.aliyunAkSecret = '';
      // 旧格式顶层字段（迁移期残留）同样不下发
      st.settings.hasLegacyApiKey = !!st.settings.apiKey;
      st.settings.apiKey = '';
    }
    return st;
  }

  /* 从磁盘回拽当前会话（2026-10-18，把「Ctrl+R」自动化）。
     为什么需要它：渲染层的自检（paintLagSweep）比的是「屏上 vs 渲染层内存里的 msg」。如果**内存本身就旧**
     （收尾那条 done 没到手、或分片丢在后台节流里），两边一起旧 ⇒ 自检判不出差异 ⇒ 用户除了按 Ctrl+R 没出路。
     真库：10-18 16:53 那条盘上 2478 字、渲染层停在 2002 字，Ctrl+R 后立刻变全 —— 就是这一种。
     digest 只回 id/字数/章（几百字节，可轮询）；只有真不一致时才走 load 拉整条会话。 */
  ipcMain.handle('app:session-digest', (_e, payload) => {
    try {
      const id = String((payload && payload.id) || '');
      const r = store.getSessionFull(id); // 阶段④：占位行先读回（拿占位 [] 对账 = 判反「盘上比内存新」）
      if (!r.ok) return r;
      const s = r.session;
      const messages = (s.messages || []).map((m) => ({
        id: m && m.id,
        len: String((m && m.content) || '').length,
        model: (m && m.model) || '',
      }));
      return { ok: true, updatedAt: s.updatedAt || 0, messages };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  /* 侧栏搜索下沉（2026-11-30，SQLite 阶段 3 前置刀）：正文命中判定挪进主进程。
     为什么：渲染层旧实现对每会话每消息拼全文再 includes —— 真库几十万消息时每敲一个字
     就把整库字符串化一遍；而且懒加载（阶段 3）只加载摘要行时正文不在内存，搜索会静默失效。
     判定走 shared/session-search 的 searchIds（与渲染层兜底同一份，两把尺 = 搜索在骗人）。
     只回命中 id 列表（几百字节），不回会话正文 —— 渲染层拿 id 过滤自己那份列表。
     失败回 {ok:false,error}：渲染层据此回落本地判定并留痕，绝不把出错装成「搜不到」。 */
  ipcMain.handle('app:session-search', (_e, payload) => {
    try {
      const query = String((payload && payload.query) || '');
      const full = store.sessionsFull(); // 阶段④：占位行先读回（拿占位 [] 搜 = 一条都搜不出，静默失效）
      if (!full.ok) return { ok: false, error: full.error };
      return { ok: true, ids: sessionSearch.searchIds(full.sessions, query) };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  ipcMain.handle('app:session-load', (_e, payload) => {
    try {
      const id = String((payload && payload.id) || '');
      /* 阶段④：主进程内存里可能也是占位行（启动只读摘要）—— getSessionFull 从 db 读回并
         就地填真源（非占位行零开销直通）。读失败回 {ok:false,error}，渲染层保持未加载并说话。 */
      const r = store.getSessionFull(id);
      if (!r.ok) return r;
      return { ok: true, session: maskSecrets(structuredClone(r.session)) };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  ipcMain.handle('app:get-state', () => {
    /* 阶段③（2026-12-01）：会话只下发**摘要行** —— messages 是占位 []，loaded:false，
       正文经 app:session-load（批次 34 就有的单条读通道）按需取（渲染层 ensureLoaded）。真库 133MB/110 会话，
       整库 structuredClone+掩码+IPC 是启动路径上的秒级停摆（探针 54MB 档 getState 721–814ms）。
       纪律：
       · 只 clone 元数据，**不碰 messages**（clone 整库再删字段 = 白付一次整库 clone，刀就白挨了）；
       · 孤儿 assistant 补标挪到这里（渲染层 markOrphanAssistants 只标已加载行）：
         在真源对象上就地标 + 逐行落盘（saveSessionRow 毫秒级），覆盖面与旧渲染层全库遍历相同；
         锁定态只标内存不落盘（与渲染层旧纪律逐字对齐）。首次启动标一次，之后每次 0 条 0 写。
       · settings/权限清单/期限等小对象照旧全量（它们不是体积来源）。 */
    const live = store.get();
    const st = maskSecrets(structuredClone({ settings: live.settings }));
    let orphanN = 0;
    st.sessions = (live.sessions || []).map((s) => {
      if (!s || typeof s !== 'object') return s;
      /* 阶段④：主进程侧也是占位行（启动只读摘要）—— 元数据已在列里（title/时间戳/徽标），
         直接下发，不遍历占位 []（空转）、不 upsert（metaOnly 闸门拒收）。
         msgCount=-1（条数未知）：渲染层 loaded:false 的行一律 ensureLoaded，不拿它判有无内容。 */
      if (s.metaOnly === true) {
        const { messages, metaOnly, ...meta } = s;
        return { ...meta, messages: [], loaded: false };
      }
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      let hit = false;
      for (const m of msgs) {
        if (!m || m.role !== 'assistant') continue;
        if (String(m.content || '').length) continue;
        if (m.tool_calls && m.tool_calls.length) continue;
        if (m.error || m.stopped || m.truncated) continue;
        m.stopped = true;
        m.stoppedOrphan = true; // 渲染层据此改文案：不许把「没收尾」说成「你按了停止」
        orphanN++;
        hit = true;
      }
      if (hit && !store.isSessionsLocked()) store.upsertSession(s.id, s); // 只写这一行（db 真源毫秒级；JSON 老路防抖整库，语义同旧）
      const { messages, ...meta } = s;
      return { ...meta, messages: [], msgCount: msgs.length, loaded: false };
    });
    /* 崩溃对账（2026-12「刷新丢流」最小档）：渲染层刷新/崩溃后，主进程快照里还留着已生成的
       正文/思考/账/待决调用 —— 写回盘上那条 assistant（reconcileSnapshot 纯函数：只写空正文、
       配平悬空 tool_calls、标 stoppedRecover），然后摘快照（使命完成）。
       **只认领 ended 的快照**：活流（!ended）不碰 —— 它的正文还在增长，写回是旧账；
       渲染层若还活着会继续流式并 finalize（盖掉一切），若已刷新则流继续跑、done 时 ended=true，
       下一次 get-state（用户再刷新/重启）才认领。活流的重挂续看是第二档，这里不做。
       锁定态只改内存不落盘（与孤儿补标同纪律）。找不到锚的 ended 快照也摘（只记账不动消息）。 */
    try {
      const snaps = chat().snapshots();
      let recN = 0;
      for (const snap of snaps) {
        if (!snap.ended) continue; // 活流不碰（见上）
        if (!snap.sessionId) { chat().dropSnapshot(snap.requestId); continue; }
        const fr = store.getSessionFull(snap.sessionId);
        if (fr.ok && fr.session) {
          const r = chat().reconcileSnapshot(fr.session, snap);
          if (r.changed) {
            if (!store.isSessionsLocked()) store.upsertSession(fr.session.id, fr.session);
            if (r.recovered) recN++;
            // 内存真源改了，lean 摘要行的 msgCount/updatedAt 也要对齐（渲染层 ensureLoaded 会读真行，
            // 但侧栏徽标/排序看的是摘要行 —— 不对齐 = 屏上「0 条」盘上「有内容」）
            const leanRow = st.sessions.find((x) => x && x.id === fr.session.id);
            if (leanRow) { leanRow.updatedAt = fr.session.updatedAt; }
          }
        }
        chat().dropSnapshot(snap.requestId);
      }
      if (recN) { try { streamLog.log('STREAM_RECOVER', '刷新对账救回 ' + recN + ' 条流的已生成内容'); } catch {} }
    } catch (e) { try { streamLog.log('STREAM_RECOVER_FAIL', String((e && e.message) || e)); } catch {} }
    if (orphanN) { try { streamLog.log('ORPHAN_EMPTY', '空 assistant 补标 stopped ' + orphanN + ' 条（lean 下发前）'); } catch { /* 留痕不许打断启动 */ } }
    // 权限清单（清单第 11 条）：清单本体 + **归一化过**的那份开关状态一起下发。
    // 为什么要在主进程归一化：渲染层若自己实现一套「缺字段算开」的判法，就出现了第二份真源 ——
    // 两处各写一遍，迟早会演成「界面显示开着、主进程按关着办」（本仓的老毛病，见陷阱 55）。
    st.permissionCaps = permissions.list();
    // 保存期限（清单第 5 条）：四档的名字与说明也由主进程下发（界面不抄一份文案，与权限清单同一条纪律），
    // 外加**上次启动清理的结果** —— 界面据此说「这次开机擦掉了什么」，而不是让用户自己猜有没有生效。
    st.retentionTiers = retention.listForUi();
    st.retentionReport = retention.lastRunReport();
    if (st.settings) st.settings.permissions = permissions.normalize(st.settings.permissions);
    return Object.assign({
      secureStorage: store.isSecure(),
      blobsMaxBytes: MAX_IMAGE_BYTES, // 渲染层的体积上限由主进程下发：app.js 不再写 8MB 字面量
      blobsMigration: store.getMigrationStatus(), // 迁移失败 → 渲染层一次性黄条（成功不出现）
      // 会话历史加密（隐私批次 6）：锁定态与「最近一次保存失败」都要让界面能说话 ——
      // 这两种状态下界面看着「一切正常」，而磁盘上的历史其实没在更新（甚至根本读不出来）。
      sessionsLocked: store.isSessionsLocked(),
      sessionsLockedReason: store.lockedReason(),
      storeSaveError: store.lastSaveError(),
    }, st);
  });

  ipcMain.handle('settings:save', (_e, settings) => {
    const s = Object.assign({}, settings);
    // 验证 providers 数组中的 baseUrl
    if (Array.isArray(s.providers)) {
      for (const p of s.providers) {
        if (typeof p.baseUrl === 'string') {
          const t = p.baseUrl.trim().replace(/\/+$/, '');
          if (t) {
            let u;
            // 报错里说人话：名字与界面上显示的那个一致（由 Base URL 推，2026-12），不再回显用户胡写的旧 name
            try { u = new URL(t); } catch { return { ok: false, error: `模型服务「${providerNames.labelOf(p, s.providers)}」: 无效的 Base URL` }; }
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: `模型服务「${providerNames.labelOf(p, s.providers)}」: Base URL 必须是 http(s) 地址` };
          }
          p.baseUrl = t;
        }
        // 协议字段（2026-12 多协议）：只认三个名字，脏值/缺省一律归一成 openai（= 老行为）。
        // 归一化放主进程这一处（设置的唯一写入口），渲染层下拉只是它的影子。
        if (Object.prototype.hasOwnProperty.call(p, 'protocol')) {
          const v = String(p.protocol || '').toLowerCase().trim();
          p.protocol = (v === 'anthropic' || v === 'gemini') ? v : 'openai';
        }
      }
    }
    // 明文保存闸门（隐私批次 4）：系统加密不可用、用户也没明确同意时，宁可不保存也不把密钥摊在磁盘上。
    // 这是设置的唯一写入口，所以闸门放在这里（store.saveNow 还服务退出 flush，那里不该抛）。
    // 密钥保留语义（隐私批次 8）：渲染层拿到的是**空串 + hasApiKey 布尔**（见 maskSecrets），
    // 所以「空」不能当「清空」—— 否则用户只要打开设置点一下保存，已存的 Key 就被抹掉了。
    // 真正要清空走「隐私与数据 → 清除已保存的密钥」（store.clearSecrets，绕过这条保留语义）。
    const prev = store.get().settings;
    if (Array.isArray(s.providers)) {
      const prevById = new Map((prev.providers || []).map((p) => [p.id, p]));
      for (const p of s.providers) {
        if (!p || typeof p !== 'object') continue;
        const old = prevById.get(p.id);
        if (!p.apiKey && old && old.apiKey) p.apiKey = old.apiKey;
        delete p.hasApiKey;
      }
    }
    if (s.aliyunAkSecret === '' && prev.aliyunAkSecret) s.aliyunAkSecret = prev.aliyunAkSecret;
    // 旧格式顶层 Key（迁移期残留）走同一条保留语义；要清空同样只走 store.clearSecrets 那条显式专线
    if (s.apiKey === '' && prev.apiKey) s.apiKey = prev.apiKey;
    // 只存在于「下发给渲染层的那一份」里的标记，绝不许回写进 store.json：pickModel 等地方是**整份**
    // state.settings 回传的，这些布尔会跟着进来（不是密钥，但没理由落盘，落了一次就永远带着）。
    delete s.hasAkSecret;
    delete s.hasLegacyApiKey;
    // 保存期限（清单第 5 条）：只认四档，其余（脏数据/未知值）回落永久。
    // ⚠ **只在字段真的存在时才归一化** —— persistProviderChanges 之类的「部分保存」（只带 providers）
    // 走的也是这条通道；无脑补一个默认值等于「加个模型服务」顺手把用户的保存期限改成永久。
    // 同一个坑在本文件里已有一处先例：「空 Key 不等于清空」（见下面那段密钥保留语义）。
    if (Object.prototype.hasOwnProperty.call(s, 'retention')) s.retention = retention.normalize(s.retention);
    if (Object.prototype.hasOwnProperty.call(s, 'retentionSessions')) s.retentionSessions = s.retentionSessions === true;
    // 禁碰名单（2026-12）：只在字段真的存在时才归一（部分保存不许顺手清掉用户的名单）。
    // 归一 = 字符串数组、去空/去首尾空白/大小写不敏感去重；判定真源在 shared/denylist.js，这里只管形状。
    if (Object.prototype.hasOwnProperty.call(s, 'denyPaths')) {
      const seen = new Set(); const out = [];
      for (const r of (Array.isArray(s.denyPaths) ? s.denyPaths : [])) {
        const t = String(r == null ? '' : r).trim();
        if (!t) continue;
        const k = t.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k); out.push(t);
      }
      s.denyPaths = out;
    }
    /* 模型下拉「最近用过」（2026-12 降噪：用户报障「千问的模型太多了，要翻一大半才能找到我要的模型」）。
       同样**只在字段真的存在时**才归一（部分保存不许顺手把用户的记录清空）；只挡形状，不动语义：
       形状 = [{ pid, id }]，去空/去首尾空白/同一条不重复，封顶 5 条（与渲染层 app.js 的
       RECENT_MODEL_MAX 同一个数 —— 渲染层那份是行为真源，这里只是「渲染层不算可信」的那道门）。 */
    if (Object.prototype.hasOwnProperty.call(s, 'recentModels')) {
      const seen = new Set(); const out = [];
      for (const r of (Array.isArray(s.recentModels) ? s.recentModels : [])) {
        const pid = String((r && r.pid != null) ? r.pid : '').trim();
        const id = String((r && r.id != null) ? r.id : '').trim();
        if (!pid || !id) continue;
        const k = pid + '\u0000' + id;
        if (seen.has(k)) continue;
        seen.add(k); out.push({ pid, id });
      }
      s.recentModels = out.slice(0, 5);
    }
    const guard = store.checkSecretsStorable(s);
    if (!guard.ok) return { ok: false, error: guard.error };
    // 会话历史加密（隐私批次 6）的闸门：系统加密不可用时**拒绝开启** ——
    // 开了也只会写成明文，那比不开更糟（用户以为已经加密了）。同一个入口、同一套说法。
    const encGuard = store.checkSessionsEncryptable(s);
    if (!encGuard.ok) return { ok: false, error: encGuard.error };
    store.setSettings(s);
    /* 孤儿余额快照清理（2026-12）：删掉模型服务后 usageBalance 里那一行没人再刷新（刷新只遍历现存
       providers），时间戳停在删除前，看板却照画 —— 用户看到一行「名字是 p1797335720912 的 ¥31.53」，
       根本认不出是什么服务商。设置是唯一写入口，清理就挂在这条路上：写完立刻按「现存模型服务白名单」摘。 */
    try { store.pruneBalanceSnapshots(); } catch { /* 清理失败不影响本次保存 */ }
    // 屏幕共享遮挡（隐私批次 8）：即时生效，不必重启
    try {
      const w = getWin();
      if (w && !w.isDestroyed()) w.setContentProtection(!!store.get().settings.hideFromScreenShare);
    } catch {}
    return { ok: true };
  });

  ipcMain.handle('sessions:save', (_e, payload) => {
    /* 阶段③（2026-12-01）：渲染层可能只持有摘要行（正文未加载），整库载荷里**缺席的 id
       不等于删除** —— 渲染层 sendSave 已把未加载行摘掉，这里对「主进程有、载荷里没有」的行
       原样保留（内容一个字节不动，位置也不动）。真删走 sessions:delete-one（显式 id），
       不靠缺席表达。载荷为空数组 = 显式清空（clearAllSessions 是唯一递 [] 的路径，
       渲染层侧另有「全未加载不发空载荷」的保护，见 sendSave）。
       合并保序：按主进程现有行序走，见过的换成载荷版（渲染层是内容真源），没见过的原位保留；
       载荷里的新行（导入）按载荷序追加 —— 未加载行不会被挤到末尾（ord 不churn，
       saveStructureIfUnchanged 的快路径才继续成立）。 */
    const incoming = (payload && Array.isArray(payload.sessions)) ? payload.sessions : [];
    if (!incoming.length) { store.setSessions([]); return { ok: true }; }
    /* 阶段④闸门（与 save-one 的 upsertSession 同一条纪律）：载荷里的**占位行/缺正文行**
       不许当真行 —— 渲染层 sendSave 已把未加载行摘掉，正常路径不会递上来；漏网/旧渲染层/
       手写 IPC 递上来时，若照收就会把主进程真行换成「messages:[] 的摘要壳」，全量写把正文写没。
       判据两条：metaOnly===true（明确自称占位）、messages 不是数组（没有正文的整行替换）。
       被滤掉的 id 走下面「主进程有、载荷没有」那条 → 原样保留（内容一个字节不动）。 */
    /* 事故修复 v3：骨架载荷（有正文却空标题/零时间戳）同样不许当真行 —— 与 upsertSession
       的骨架闸门同一条纪律。被滤掉的 id 走「原样保留」，盘上元数据一个字节不动。 */
    const notSkeleton = (s) => !(s.messages.length > 0
      && (!String(s.title || '').trim() || !(Number(s.updatedAt) > 0) || !(Number(s.createdAt) > 0)));
    const byId = new Map(incoming.filter((s) => s && s.id && s.metaOnly !== true && Array.isArray(s.messages) && notSkeleton(s)).map((s) => [s.id, s]));
    const existing = store.get().sessions || [];
    const seen = new Set();
    const merged = [];
    for (const s of existing) {
      if (s && s.id && byId.has(s.id)) { merged.push(byId.get(s.id)); seen.add(s.id); }
      else merged.push(s);
    }
    for (const s of incoming) { if (s && s.id && !seen.has(s.id)) merged.push(s); }
    store.setSessions(merged);
    return { ok: true };
  });

  // 单条会话的增量保存（2026-09-24，批次 34 A）：渲染层热路径（收尾 / 工具调用 / 工具结果 / 自动标题）
  // 只改一条会话，没必要把整库（真机 92MB）搬过 IPC 再全量重写一遍。结构性操作仍走 sessions:save。
  ipcMain.handle('sessions:save-one', (_e, payload) => {
    const p = payload || {};
    return { ok: store.upsertSession(p.id, p.session) };
  });

  // 单条会话删除（2026-12-01「整库写摘出热路径」）：撤销窗口到点的真删走这里 ——
  // 只递 id，主进程摘内存行 + 删 db 行（db 真源）或防抖整库（JSON 老路，语义不变）。
  // 渲染层内存里的 splice 早已发生（softDelete），这里只是让磁盘跟上，不回传数组。
  ipcMain.handle('sessions:delete-one', (_e, payload) => {
    const id = String((payload && payload.id) || '');
    return { ok: store.removeSession(id) };
  });

  /* 本会话批准过的脚本哈希（run_script 记忆，批③）。**必须真身化后再取**：
     懒路占位行只照列（storeDb.META_KEYS）构造，trustedScripts 不在列里、只活在 payload，
     直接读占位行会拿到 undefined ⇒ 记忆永不命中（详见 chat:start 里那段注释）。
     读失败一律返回 []（= 按需确认，方向安全）：宁可多问一次，绝不凭一份读不出来的记忆放行。
     不抛：这条路上「读不到记忆」不该让整次发送失败。 */
  const trustedScriptsOf = (sessionId) => {
    try {
      const r = store.getSessionFull(String(sessionId || ''));
      const list = r && r.ok && r.session && r.session.trustedScripts;
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  };

  ipcMain.handle('chat:start', (_e, params) => {
    // 权限清单（清单第 11 条）：联网这一项挡住整条发送链路（含自动总结那次隐藏请求 —— 它由
    // 本通道的 params.autoTitle 带下去，所以在这里拦一次就够）。
    // 渲染层在 send() 里也先拦一次：这里的 {ok:false} 它不 await，只靠这道闸门的话，
    // 用户看到的是「点了发送、什么也没发生」+ 一条永远停在「未完成」的空消息。
    if (permOff('network')) return { ok: false, error: permErr('network') };
    const provider = getProvider(params.providerId);
    const st = store.get().settings;
    // protocol（2026-12 多协议）：与 baseUrl/apiKey 同一套解析 —— provider 优先、settings 兜底。
    // 放 cred 里而不是信 params.protocol：方言选择是「这个模型服务是谁」这件事的一部分，真源在设置。
    const cred = provider
      ? { baseUrl: provider.baseUrl, apiKey: provider.apiKey, protocol: provider.protocol }
      : { baseUrl: st.baseUrl, apiKey: st.apiKey, protocol: st.protocol };
    // 工作目录注入：重定向落点是否越界由主进程判定（tools.validateRedirectTargets），
    // 随 chat:tool-call 下发给确认条标红；渲染层不重复实现一套路径逻辑。
    // debugMode 同理由主进程从设置注入：它属于「主进程要不要留档」这件事，不该要求渲染层每次发送都带一份。
    // （旧实现只在 chat-service 里读 params.debugMode，而渲染层从未传过 → 整块调试日志是死代码，
    //   判定取证也就无处可落；热加载下的 resumeChat 沿用同一份 params，工具轮同样带着它。）
    // 自动总结标题（隐私批次 7）：settings.autoSummarizeTitle 是总闸门，关掉后**连那一次隐藏请求都不发**。
    // 放在主进程而不是只信渲染层带过来的 params.autoTitle：设置项是「要不要悄悄多出一次出网请求」这件事的
    // 唯一真源，主进程这里再与一次，渲染层的旧缓存/漏传都翻不了案（手动「总结标题」走 session:summarize，不经过这里）。
    // debugTextLimit / debugResponseLimit 同理：调试日志截多少是主进程的事，不该要求渲染层每次发送都带。
    // 生效模型服务 id 注入（批次 31 收尾）：台账里的 prov= 必须是**真正生效的那一个**。
    // 渲染层报上来的 params.providerId 可能失效、可能漏传（未传时 getProvider 用 activeProviderId），
    // 所以在这里用解析结果覆盖一次：解析到了就是它的 id，没解析到（回落 settings 的 baseUrl/apiKey）
    // 就老实写 '(settings)'，绝不写一个「渲染层以为生效」的 id 去骗对账的人。
    // 只读会话（学习功能 2026-12 砍掉后，工具层只读边界只剩这一个开关）：**取两处、显式优先**：
    //   · params.readOnly —— 渲染层在发送那一刻的即时真值；
    //   · 主进程内存里的会话记录 —— 兜底：渲染层的 saveSessions / save-one 可能还没跟上。
    // 渲染层明确给了布尔值就听它；没给（老渲染层 / 漏传 / 手写 IPC）才回落到会话记录。
    // 它只影响工具层「写/命令执不执行」，不影响读 —— 用户问「这段代码在干什么」时不用改任何设置。
    const roFromUi = typeof params.readOnly === 'boolean' ? params.readOnly : null;
    const roSess = (st.sessions || []).find((x) => x && x.id === params.sessionId);
    const readOnly = roFromUi === null ? !!(roSess && roSess.readOnly) : roFromUi;

    chat().startChat(getWin(), Object.assign({}, cred, params, {
      workspace: st.workspace,
      readOnly,
      // 会话模式（2026-12 顶替 ⚡）：渲染层发送那一刻带的即时真值（chat / work / docs）。
      // 与 readOnly 同一条纪律：主进程握着它（toolContexts → resumeChat 沿用同一份 params），
      // 工具执行时据此收窄根（tools.js 的 docsOnly）。缺省/陌生值 = 老行为（两根都收）。
      sessionMode: typeof params.sessionMode === 'string' ? params.sessionMode : '',
      // 文件附件登记簿（2026-12「📎 传文件」）：渲染层把本轮消息里 file part 的绝对路径
      // 汇总带来（只认字符串数组、去重、上限 64 条）。它是「用户亲手在对话框里点过」的清单，
      // read_file 据此放行登记过的越界路径；内容闸门（禁碰/敏感/写死规则）一道不少。
      attachedFiles: Array.isArray(params.attachedFiles)
        ? Array.from(new Set(params.attachedFiles.filter((x) => typeof x === 'string' && x.trim()))).slice(0, 64)
        : [],
      // run_script 会话记忆（批③）：批准过的脚本哈希列表，主进程从会话记录读（同 readOnly 兜底先例：
      // 渲染层的 save-one 可能还没跟上）。chat-service 随 chat:tool-call 下发 scriptApprovals，
      // 确认条据此对「逐字节相同的已批准脚本」免问；判定权威在主进程，渲染层只认下发的那一位。
      // ⚠ 必须经 getSessionFull 取**真身**，不能直接读占位行（2026-12 e2e 抓到的真 bug）：
      //   懒路占位行只从**列**（storeDb.META_KEYS）构造元数据，而 trustedScripts 不在列里、只活在
      //   payload ⇒ 占位行上压根没这个键 ⇒ 这里递 [] ⇒ annotateScriptApprovals 首行 !set.size 直接
      //   返回空 ⇒ 记忆**永不命中**：同一段脚本每次都重新问，且 gatedScript 要求下发位为真，
      //   连「为什么没自动放行」那条说明也不画（静默失效，方向安全所以没人报警）。
      //   盘上其实有值：session-load 走 getSessionFull → materializeSession 会补非列键，所以
      //   「读盘看得见、聊天时读不到」—— 两条路不是同一份，正是这类 bug 的典型形状。
      //   与 session:summarize / app:session-load 同一条纪律：消费会话内容前先真身化。
      trustedScripts: trustedScriptsOf(params.sessionId),
      providerId: provider ? provider.id : '(settings)',
      debugMode: !!st.debugMode,
      autoTitle: !!st.autoSummarizeTitle && !!params.autoTitle,
      debugTextLimit: st.debugTextLimit,
      debugResponseLimit: st.debugResponseLimit,
    }));
    return { ok: true };
  });

  ipcMain.handle('chat:stop', (_e, payload) => {
    chat().stopChat(payload && payload.requestId);
    return { ok: true };
  });

  /* 生成通道（2026-12 批次 A：图片/视频生成）。三条纪律与 chat:start 逐个对齐：
     ① 权限清单的「联网」在这里再拦一次（渲染层那道只用来提前劝一句，主进程这道才是权威）；
     ② 密钥在这一层注入 —— 渲染层递来的 providerId 只用来查设置，**明文 key 不下发到渲染层**；
     ③ baseUrl/apiKey/protocol 的取值链同一份（provider 优先、settings 兜底），
        绝不出现「渲染层以为发给 A 家、请求实际发到 B 家」那种串线。 */
  ipcMain.handle('gen:start', (_e, params) => {
    if (permOff('network')) return { ok: false, error: permErr('network') };
    const prov = getProvider(params && params.providerId);
    const st = store.get().settings;
    const cred = prov
      ? { baseUrl: prov.baseUrl, apiKey: prov.apiKey, protocol: prov.protocol }
      : { baseUrl: st.baseUrl, apiKey: st.apiKey, protocol: st.protocol };
    Promise.resolve(gen().startGen(getWin(), Object.assign({}, cred, params, {
      providerId: prov ? prov.id : '(settings)',
    }))).catch(() => { /* startGen 自己会把失败推成 gen:error；这里只兜「连推送都没来得及」那一档 */ });
    return { ok: true };
  });

  ipcMain.handle('gen:stop', (_e, payload) => {
    gen().stopGen(payload && payload.requestId);
    return { ok: true };
  });

  /* 崩溃对账快照认领（2026-12「刷新丢流」最小档）：渲染层 finalizeStream 收尾后调 ——
     正文/账/配平/落盘都已由它做完，快照使命完成。不认领的快照留给 boot 对账（app:get-state）。 */
  ipcMain.handle('chat:snapshot-done', (_e, payload) => {
    try { chat().dropSnapshot(payload && payload.requestId); } catch { /* 热更间隙取不到实例：快照随旧实例走，不致命 */ }
    return { ok: true };
  });

  // 任务栏图标闪烁：需用户点击工具确认 / 回答输出完毕时，提醒正在干别的事的用户
  // 窗口已在前台则不闪（人在看着，闪了是打扰）；stop=true 立即停
  // 显式退出（隐私批次 8）：设置页「清除全部副本并退出」用。走 app.quit → before-quit（abortAll + flush），
  // 不绕开正常退出路径 —— 否则在途流与防抖窗口里的数据就丢了。
  ipcMain.handle('app:quit', () => {
    try { app.quit(); return { ok: true }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // 退出确认 v3（2026-12）：渲染层 #quit-dialog 的两个回报 ——
  //   took-over：页面已接管（取消主进程的系统框回落定时器）；
  //   decide：用户点了「退出/取消」（confirm 布尔）。判定与执行都在主进程（win.__closeGuardAsk），
  //   渲染层只递一个布尔 —— 与「渲染层没有直接写 store 的路」同一条纪律。
  ipcMain.handle('app:quit-confirm', (_e, payload) => {
    const win = getWin();
    const ask = win && !win.isDestroyed() && win.__closeGuardAsk;
    if (!ask) return { ok: false, error: 'no-pending-ask' };
    if (payload && payload.tookOver) { ask.takeOver(); return { ok: true }; }
    ask.decide(!!(payload && payload.confirm));
    return { ok: true };
  });

  ipcMain.handle('attention:flash', (_e, payload) => {
    const win = getWin();
    if (!win || win.isDestroyed()) return { ok: false };
    if (payload && payload.stop) {
      win.flashFrame(false);
      return { ok: true, flashed: false };
    }
    if (win.isFocused()) return { ok: true, flashed: false, reason: 'window-focused' };
    try {
      win.flashFrame(true);
      return { ok: true, flashed: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  /* 主题模式（批次 17）：渲染层把 'light'|'dark'|'system' 交上来，由主进程设 nativeTheme.themeSource。
     为什么必须绕主进程：页面 CSS 只能改**内容**的深浅，而 Windows 窗体那条**标题栏**是系统画的，
     唯一开关就是 nativeTheme（不设 → 深色界面顶一条白条，用户原话「窗体换成黑色时，窗体上端还是白色」）。
     返回值带 shouldUseDarkColors，让渲染层能拿它当「system 到底解析成什么」的第二把尺（与 matchMedia 对拍）。 */
  ipcMain.handle('app:set-theme', (_e, payload) => {
    const src = payload && payload.source;
    const source = ['light', 'dark', 'system'].indexOf(src) >= 0 ? src : 'system';
    try { nativeTheme.themeSource = source; } catch { return { ok: false, error: 'nativeTheme unavailable' }; }
    return { ok: true, source, dark: nativeTheme.shouldUseDarkColors };
  });


  /* 权限清单的写入口（清单第 11 条）：**开关点一下立即生效**，不跟设置窗的「保存」走。
     为什么要单独一个通道：用户要的是「随时能关」，而「先展开分区、再点保存」在最该用它的时候
     （发现不对劲、想立刻停手）往往来不及。所以 settings:save 的 payload 里**不含** permissions ——
     一个字段只有一个写入口，不会出现两个入口互相覆盖。
     只认清单里的键、值只认布尔：未知键一律拒收，不给「用这个通道塞任意设置字段」留口子。 */
  ipcMain.handle('app:set-permission', (_e, payload) => {
    const key = payload && payload.key;
    const on = payload && payload.on;
    if (!permissions.has(key)) return { ok: false, error: '未知的权限名：' + String(key) };
    if (typeof on !== 'boolean') return { ok: false, error: '权限值必须是布尔' };
    const cur = permissions.normalize(store.get().settings.permissions);
    cur[key] = on;
    store.setSettings({ permissions: cur });
    // 取证：关开过哪一项，事后在 logs 里查得到（这一类改动的价值全在「事后能说清」）
    streamLog.log('PERMISSION', 'key=' + key + ' on=' + on);
    return { ok: true, key, on, permissions: cur };
  });

  /* 复制到系统剪贴板（批次 15）：渲染层唯一的写剪贴板出口。
     为什么不在渲染层直接 navigator.clipboard.writeText()：隐私批次 8 把本窗口的系统能力权限
     **一律拒绝**（那是特性，不是 bug），而 writeText() 要的正是其中一项（clipboard-sanitized-write）
     → 永远 NotAllowedError；旧调用点又只有 .then 没有 .catch，于是症状是「复制按钮点了没反应」，
     界面上一个字都不变（e2e 那条断言也只记不断言，注释还把成因误归成「无焦点环境」—— 见陷阱 53）。
     两条路里选「主进程 clipboard 模块」而不是「放行那一项权限」：
       · 主进程 clipboard **不经过渲染层的权限层**，剪贴板权限得以继续全拒 ——
         放行写权限等于给这个窗口留一条「静默改写用户剪贴板」的路（导航闸门防的就是远端页进来）；
       · 渲染层只递字符串、只回 {ok, bytes}：剪贴板内容永不进渲染层（与「密钥不出主进程」同一纪律）。
     ⚠ Electron 44 主进程的 clipboard 是 **Promise 式**（electron.d.ts：readText(): Promise<string> /
     writeText(text: string): Promise<void>）—— 必须 await。不 await 会把 Promise 当内容塞进去，
     报 "conversion failure from"，而且一个字都写不进去（本机实测过）。 */
  ipcMain.handle('app:copy-text', async (_e, payload) => {
    // 权限清单（清单第 11 条）：剪贴板这一项关掉后**不写**，并把理由回给渲染层显示
    //（静默失败会被当成「复制按钮坏了」，陷阱 53 的教训）。
    if (permOff('clipboard')) return { ok: false, error: permErr('clipboard') };
    const text = payload && typeof payload.text === 'string' ? payload.text : '';
    if (!text) return { ok: false, error: 'empty' }; // 空串不进剪贴板：粘出来是空的远比写失败难查
    try {
      // e2e 照旧**真写**（这条断言要验的正是「真写到了系统剪贴板」；只回 {ok:true} 的假实现等于空转），
      // 但跑测机器不该被顶掉剪贴板 —— 先存后还（与 openExternalSafely / data:open-dir 的「不污染跑测机器」
      // 同一条纪律）。同时往 stdout 记一行，让 e2e 的运行日志里留着「主进程真写过」的证据。
      let restore = null;
      if (process.env.MINICHAT_E2E) {
        console.log('E2E-COPY-TEXT bytes=' + text.length);
        try { restore = await clipboard.readText(); } catch { restore = null; }
      }
      await clipboard.writeText(text);
      // 判据是 `!== null` 而不是真值：原剪贴板**本来就是空**才是最常见的情况，而空串是 falsy ——
      // 写成 `if (restore)` 会让「先存后还」整条失效（实测：e2e 跑完剪贴板里留着 mock 代码 44 字节）。
      if (restore !== null) { try { await clipboard.writeText(restore); } catch { /* 还不上就算了，别把复制判成失败 */ } }
      return { ok: true, bytes: text.length };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  /* 读剪贴板文字（2026-12 用户点名「输入框右键没有粘贴」）：渲染层唯一的**读**剪贴板出口。
     与 app:copy-text 同一条架构路：主进程 clipboard 模块（不经渲染层权限层，隐私批次 8 的全拒照旧），
     权限清单单独一项 clipboardRead（读与写分开授权，见 permissions.js）。
     与「剪贴板内容永不进渲染层」那条老纪律的关系：那条防的是**静默**读（页面脚本随时偷看剪贴板）；
     这里是用户显式点「粘贴」才 invoke 一次、内容只进输入框 —— 与 Ctrl+V 的原生 paste 同等信息流，
     用户已拍板要做。没有轮询、没有焦点/定时触发；关掉权限项 = 菜单项消失 + 通道拒绝双保险。
     ⚠ Electron 44 主进程 clipboard 是 Promise 式（readText(): Promise<string>），必须 await。 */
  ipcMain.handle('app:read-clipboard', async () => {
    if (permOff('clipboardRead')) return { ok: false, error: permErr('clipboardRead') };
    try {
      const text = await clipboard.readText();
      return { ok: true, text: typeof text === 'string' ? text : '' };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  /* 复制图片到系统剪贴板（2026-12「为什么我不能右键直接复制图片」）：与 app:copy-text 同一条纪律 ——
     渲染层没有剪贴板能力（隐私批次 8 一律拒），主进程 clipboard 不经渲染层权限层；渲染层只递
     blobRef（盘上已有的那份）或内联 dataUrl（临时会话），只回 {ok,bytes}，剪贴板内容永不进渲染层。
     两种来路都过 blobs 的同一把尺（引用白名单 / parseDataUrl 白名单 + magic 嗅探），不另造判定。
     剪贴板写的是**位图**（clipboard.writeImage）而不是文件路径：粘到微信/QQ/画图/Word 里直接是图；
     JPEG/WebP/GIF 先经 nativeImage 解码再 toPNG()（系统位图剪贴板认 PNG 最稳，动图取首帧）。
     权限清单 clipboard 那一项同样管这条路：关掉即拒并把理由带回去（静默失败会被当成「按钮坏了」）。 */
  ipcMain.handle('app:copy-image', async (_e, payload) => {
    if (permOff('clipboard')) return { ok: false, error: permErr('clipboard') };
    const p = payload || {};
    const blobs = require('./blobs');
    let buf = null;
    if (p.ref) {
      buf = blobs.readBuffer(p.ref); // 引用白名单 + 文件在盘上；不合规/已不在 → null（不抛）
      if (!buf) return { ok: false, error: '图片读取失败（引用不合规或文件已不在）' };
    } else if (typeof p.dataUrl === 'string') {
      const parsed = blobs.parseDataUrl(p.dataUrl);
      if (!parsed) return { ok: false, error: '无法识别的图片数据（非白名单 base64 dataUrl）' };
      buf = parsed.buf;
    } else {
      return { ok: false, error: '缺少图片数据' };
    }
    try {
      const { nativeImage } = require('electron');
      let img = nativeImage.createFromBuffer(buf);
      if (img.isEmpty()) return { ok: false, error: '图片解码失败（数据损坏或格式不支持）' };
      if (blobs.sniffExt(buf) !== 'png') img = nativeImage.createFromBuffer(img.toPNG());
      if (img.isEmpty()) return { ok: false, error: '图片转码失败' };
      // e2e「先存后还」与 app:copy-text 同一条纪律：跑测机器不该被顶掉剪贴板。
      // 判据 `!== null`：原剪贴板本来就是空才是最常见的情况（见上面那条通道的注释）。
      let restore = null;
      if (process.env.MINICHAT_E2E) {
        console.log('E2E-COPY-IMAGE bytes=' + buf.length);
        try { restore = await clipboard.readImage(); } catch { restore = null; }
      }
      await clipboard.writeImage(img);
      if (restore !== null) { try { await clipboard.writeImage(restore); } catch { /* 还不上就算了，别把复制判成失败 */ } }
      return { ok: true, bytes: buf.length };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  /* 图文整条复制到系统剪贴板（2026-12「点问题只能复制文字不能复制图片」）：
     一条消息 = 文字 + 若干图，右键「复制我发的这条（含图片）」走这里。与上面两条同一条纪律 ——
     渲染层只递 text + blobRef/dataUrl 列表（图片字节永不进渲染层），主进程用本机 Electron 的
     clipboard.write([new ClipboardItem({...})]) **一次原子写入**三种格式：
       · text/plain —— 文字原文（粘到记事本/输入框得到的就是它，与纯文本复制逐字相同）；
       · text/html  —— 文字 + 全部图片内嵌 base64 <img>（粘到 Word/邮件/微信输入框 = 图文都有）；
       · image/png  —— 首图位图（粘到画图/只认位图的目标至少拿到第一张；系统位图剪贴板只放得下一张）。
     图片来路过 blobs 同一把尺（引用白名单 / parseDataUrl 白名单），不另造判定。
     **缺图必须说话**：读不到的图跳过并计入 missing 回给渲染层（菜单项自己说「N 张图缺失」）——
     静默丢图正是这条功能要修的病，不许换个地方再犯。全部图都缺且没文字 → ok:false。
     权限清单 clipboard 那一项同样管这条路；e2e 先存后还（read()/write() 整份还原）。 */
  ipcMain.handle('app:copy-message', async (_e, payload) => {
    if (permOff('clipboard')) return { ok: false, error: permErr('clipboard') };
    const p = payload || {};
    const text = typeof p.text === 'string' ? p.text : '';
    const list = Array.isArray(p.images) ? p.images : [];
    const blobs = require('./blobs');
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const imgs = []; // { mime, b64, buf }：mime/b64 进 html，buf 留给首图位图
    let missing = 0;
    for (const it of list) {
      let buf = null, mime = null;
      if (it && it.ref) {
        buf = blobs.readBuffer(it.ref); // 引用白名单 + 盘上真有；不合规/悬空 → null（不抛）
        if (buf) mime = blobs.MIME_BY_EXT[blobs.sniffExt(buf)] || null;
      } else if (it && typeof it.dataUrl === 'string') {
        const parsed = blobs.parseDataUrl(it.dataUrl);
        if (parsed) { buf = parsed.buf; mime = parsed.mime; }
      }
      if (!buf || !mime) { missing++; continue; } // 缺图计数，不静默
      imgs.push({ mime, b64: buf.toString('base64'), buf });
    }
    if (!text.trim() && !imgs.length) return { ok: false, error: '没有可复制的内容（文字为空且图片都读不到）' };
    try {
      // ⚠ 本机 Electron 的 clipboard.write **只认 ClipboardItem[] 数组**（真机报错原话：
      // "clipboard.write expects an array of ClipboardItem"）——不是老文档里 {text,html,image}
      // 普通对象那套（2026-12 我照旧文档改反过一次，真机当场打脸）。ClipboardItem 的值只收
      // **string | Buffer**：最初失败的真凶是 image/png 塞了 Blob（浏览器形状），整次写入炸。
      // 教训：桩必须照真机报错的形状造，别照记忆里的文档造（桩造错 = 测的是桩不是产品）。
      const { nativeImage, ClipboardItem } = require('electron');
      const html = (text ? `<p>${esc(text).replace(/\r\n|\r|\n/g, '<br>')}</p>` : '')
        + imgs.map((im) => `<img src="data:${im.mime};base64,${im.b64}">`).join('');
      const entries = {};
      if (text) entries['text/plain'] = text;
      entries['text/html'] = html;
      // 位图只在**纯图消息**时写（2026-12「还是没有文字」第四层根因：剪贴板里同时有
      // image/png 位图时，微信输入框等一大票粘贴目标**优先取位图、无视 text/html**——
      // 文字明明写进去了，粘贴端却只贴图。有文字就不放位图，图走 html 内嵌那条路；
      // 纯图消息才需要位图（粘画图/只认位图的目标）。与 app:copy-image 同一条转码路。
      if (imgs.length && !text.trim()) {
        try {
          let img = nativeImage.createFromBuffer(imgs[0].buf);
          if (!img.isEmpty() && blobs.sniffExt(imgs[0].buf) !== 'png') img = nativeImage.createFromBuffer(img.toPNG());
          if (!img.isEmpty()) {
            // image/png 的值要 **Buffer**（PNG 字节）—— ClipboardItem 只收 string|Buffer，
            // Blob 是浏览器 ClipboardItem 的形状，塞进来整次写入炸（最初失败的真凶）。
            entries['image/png'] = img.toPNG();
          }
        } catch { /* 位图这半失败不带走图文那半 */ }
      }
      // e2e「先存后还」与 app:copy-text / app:copy-image 同一条纪律：跑测机器不该被顶掉剪贴板。
      // 整份 read()/write() 还原（read 回的就是 ClipboardItem[]，与 write 同形状；只还 text 会把图抹掉）。
      let restore = null;
      if (process.env.MINICHAT_E2E) {
        console.log('E2E-COPY-MESSAGE imgs=' + imgs.length + ' missing=' + missing + ' textBytes=' + text.length);
        try { restore = await clipboard.read(); } catch { restore = null; }
      }
      await clipboard.write([new ClipboardItem(entries)]);
      // 读回校验（2026-12 连修三层还丢字后的保险丝）：要了文字就读回来对一遍——
      // 平台/版本若把 text 格式吞了，当场报错，绝不许「ok:true 但字没在」的静默半败。
      // ⚠ 比对前**两边归一换行**（2026-12 真机误报：Windows 剪贴板写入时把 \n 规范成 \r\n，
      // 多行文字逐字节比对必不一致 —— 字其实在，校验错杀）。另加短重试：剪贴板被
      // 微信/输入法/剪贴板管理器短暂占用时 readText 回空串，也不该错杀。
      // ⚠ 第七层（2026-12「复制成功了还是红字」）：Windows 上多格式一次写入后**立刻**
      // readText 会拿到旧值/空串（延迟渲染/占用），3×40ms 不够 —— 重试放宽到 5×60ms；
      // 且**只有读回非空且确实不同**才算真吞字（硬失败）；读回始终为空/始终没对上但
      // 写入没抛 → 降级 verifyWarn 软警告（复制照常 ok:true，渲染层黄字提示，不许红字说失败）。
      let verifyErr = '';
      let verifyWarn = '';
      if (text) {
        const norm = (s) => String(s).replace(/\r\n?/g, '\n');
        let got = '';
        let matched = false;
        for (let i = 0; i < 5; i++) {
          try { got = clipboard.readText(); } catch { got = ''; }
          if (norm(got) === norm(text)) { matched = true; break; }
          if (i < 4) await new Promise((r) => setTimeout(r, 60));
        }
        if (!matched) {
          if (got && norm(got) !== norm(text)) {
            // 读回了**别的字**：写入被顶掉/真吞字，这才配红
            verifyErr = '文字没写进剪贴板（读回校验不一致）——请重试，或划选后 Ctrl+C';
          } else {
            // 读回始终为空：多半是延迟渲染/占用，字大概率在 —— 软警告，不判失败
            verifyWarn = '剪贴板读回暂时为空（可能被其他程序占用）；若粘贴缺字请重试';
          }
        }
      }
      if (restore !== null) { try { await clipboard.write(restore); } catch { /* 还不上就算了，别把复制判成失败 */ } }
      if (verifyErr) return { ok: false, error: verifyErr, missing };
      return { ok: true, missing, warn: verifyWarn || undefined, bytes: text.length + imgs.reduce((n, im) => n + im.buf.length, 0) };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  // 工具调用响应：用户允许/拒绝后，执行工具并继续对话
  ipcMain.handle('chat:tool-respond', async (_e, payload) => {
    const { requestId, approve, results } = payload;
    const win = getWin();
    const st = store.get().settings;

    // 只看每项决策：全部拒绝才走终止分支；混合决策逐项执行/回传拒绝
    const allRejected = Array.isArray(results) && results.length > 0 && results.every((r) => r.approve === false);
    if (allRejected) {
      const send = (channel, p) => {
        if (win && !win.isDestroyed()) win.webContents.send(channel, Object.assign({ requestId }, p));
      };
      // 全部拒绝也要把拒绝结果回传落盘：assistant 的 tool_calls 若没有对应 tool 消息，
      // 下一次请求会被服务端整条拒收（400：must be followed by tool messages responding to each 'tool_call_id'）
      send('chat:tool-results', {
        results: results.map((r) => ({ tool_call_id: r.tool_call_id, content: '用户拒绝了此操作' })),
      });
      send('chat:chunk', { delta: '\n\n[用户拒绝了此工具调用]' });
      // synthetic：这条收尾是主进程自造的，没有真实响应可盖章 → 显式空 model，渲染层显示「未知」
      send('chat:done', { aborted: false, finishReason: 'stop', model: '', synthetic: true });
      return { ok: true };
    }

    // 按每项的 approve 分别处理：拒绝项不执行，回传拒绝消息给模型
    // 每开始一个就推一条 chat:tool-run（批次 14）：确认条一提交就撤、结果又只在最后一并回传，
    // 于是「工具在跑」这整段时间界面上是**完全静默**的 —— run_command 跑几分钟时，用户分不出
    // 是在跑还是卡死（与「等待首字」那条活体指示同一个理由）。只推进度、不带结果；
    // index/total 覆盖本轮**全部**调用（含被拒绝的：它们在序列里占位，编号不许跳号）。
    const sendRun = (index, r) => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('chat:tool-run', { requestId, index, total: results.length, name: r.name || '', arguments: r.arguments || '{}', approve: r.approve !== false });
      }
    };
    // 只读会话：从主进程握着的这一轮 params 读一次，整批工具共用（渲染层现报的不算数）。
    // 必须在 resumeChat 之前读：那个函数会把 toolContexts 里的这一条删掉。
    const roNow = !!(chat().paramsOf(requestId) || {}).readOnly;
    const toolResults = [];
    let runIdx = 0;
    for (const r of results) {
      sendRun(++runIdx, r);
      if (r.approve === false) {
        toolResults.push({ tool_call_id: r.tool_call_id, content: '用户拒绝了此操作' });
        continue;
      }
      let args = {};
      try {
        args = typeof r.arguments === 'string' ? JSON.parse(r.arguments || '{}') : (r.arguments || {});
      } catch {
        args = {};
      }
      // 权限清单（清单第 11 条）：这一类工具被关掉时**不执行**，把拒绝当成工具结果回给模型 ——
      // 那一轮对话因此还能继续（模型可以改用别的办法，或者把「做不了」转告用户）。
      // 形状刻意与工具自己的失败一致（{ok:false,error}），所以渲染层的工具卡片、落盘、审计
      // 三条路都不用改一行。注意这一层与「逐次确认」是**两道**闸门，同时通过才会执行。
      const cap = permissions.capOfTool(r.name);
      if (cap && permOff(cap)) {
        toolResults.push({ tool_call_id: r.tool_call_id, content: JSON.stringify({ ok: false, error: permErr(cap) }) });
        continue;
      }
      // 第 4 参 = opts 对象（2026-12 起旧的「资料目录」位置参数已删）：第二根走 opts.docDir；
      // run_command 的 cwd 仍只看 st.workspace（tools.js 内部）
      // allowOutsideRedirect（第三刀）：确认条上「本次允许写到工作目录外」的勾选，**一次性、绑定这一条**——
      // 只从这一项的载荷里取，不看会话/全局状态；不勾就是 undefined → tools.js 默认拒。
      // allowInstallCommand（安装闸，2026-12 安全批次）：同款一次性豁免，管「引入新代码」——
      // 与 allowNetCommand（全局权限开关）刻意分开：允许出网 ≠ 允许装包。
      // allowAdhocCommand（即席脚本闸，安全批次第 3 步升格）：同款一次性豁免，管「不透明脚本」——
      // node -e / python -c 默认拒（checkCommand 第五道），用户核对脚本原文后勾选才放行这一条。
      // allowOutsideCommand（第四刀，2026-12 审计立项）：同款一次性豁免，管「命令点名红档/祖先档
      // 越界路径」（用户数据/凭据目录、工作目录上一层）—— 与 allowOutsideRedirect（只管 >/>> 落点）
      // 刻意分开：读越界不留磁盘痕迹，是另一条路，各闸各管各的。
      // onProgress（2026-12「一半天不动」）：长命令/测试执行期间的活体信号 —— exec/spawn 收齐才回，
      // 中途界面只有一行静止的「执行中…」。tools 每 2s 回调一次，这里转成 chat:tool-progress 推给
      // 进度条（只推 UI、不进模型上下文/不落盘；节流在 tools 侧，这里不再重复节流）。
      const sendProgress = (info) => {
        if (win && !win.isDestroyed()) {
          win.webContents.send('chat:tool-progress', { requestId, index: runIdx, elapsedMs: info.elapsedMs, outBytes: info.outBytes, errBytes: info.errBytes });
        }
      };
      // attachedFiles（2026-12「📎 传文件」）：本轮登记簿从**主进程握着的 params** 取
      // （chat:start 注入，resumeChat 沿用同一份）—— 不信渲染层现报，与 readOnly 同一条纪律。
      const attachedNow = (chat().paramsOf(requestId) || {}).attachedFiles;
      // 会话模式同理从主进程握着的 params 取（不信渲染层现报）：docs 模式在 tools.js 里
      // 把根收窄到文档目录、命令类工具硬拒。
      const modeNow = (chat().paramsOf(requestId) || {}).sessionMode;
      const result = await tools().executeTool(r.name, args, st.workspace, { requestId, readOnly: roNow, sessionMode: typeof modeNow === 'string' ? modeNow : '', denyPaths: Array.isArray(st.denyPaths) ? st.denyPaths : [], docDir: typeof st.docDir === 'string' ? st.docDir : '', attachedFiles: Array.isArray(attachedNow) ? attachedNow : [], allowNetCommand: permissions.allowed(st, 'commandNetwork'), allowInstallCommand: r.allowInstallCommand === true, allowAdhocCommand: r.allowAdhocCommand === true, allowOutsideRedirect: r.allowOutsideRedirect === true, allowOutsideCommand: r.allowOutsideCommand === true, onProgress: sendProgress });
      toolResults.push({
        tool_call_id: r.tool_call_id,
        content: JSON.stringify(result)
      });
    }

    // 工具输出进会话那一刻掩（隐私批次 11）：**必须在主进程这一层**，而且必须在「回传渲染层」
    // 与「resumeChat」之前 —— 掩在这一处，同一条串既不会进内存历史（也就不会在下一轮被重发给
    // 服务商，包括用户换了模型服务/模型之后的那一家），也不必指望写库掩码兜住。
    // 只掩工具输出，**不掩用户自己打的字**：那是用户的选择（「帮我把这把钥匙写进配置」），
    // 掩掉它会把一个正当用法变成不可能 —— 而工具输出是机器替你看的内容，本来就不该由你替它兜底。
    if (st.maskSecretsInToolOutput !== false) {
      const masked = secrets.maskToolResults(toolResults);
      // 取证只写 kind 与计数（纪律见 secrets.js 文件头）：能回答「这个开关真在工作吗」，也不回显明文。
      if (masked.total) streamLog.log('TOOLMASK', 'rid=' + requestId + ' hits=' + masked.total + ' kinds=' + JSON.stringify(masked.byKind));
    }

    // 结果回传渲染层落盘：保证历史里 tool_calls 与结果成对，下轮模型不再困惑
    if (win && !win.isDestroyed()) {
      win.webContents.send('chat:tool-results', { requestId, results: toolResults });
    }
    // 继续对话：从主进程的暂停点上下文重建历史（多轮循环上限在 chat-service 内）
    await chat().resumeChat(win, requestId, toolResults);
    toolBytes.forget(requestId); // 本批字节账已逐条落 streams.log，累计器不留（防 Map 泄漏）
    return { ok: true };
  });

  // 手动总结标题：会话菜单「总结标题」；不受 titleAuto 限制，结果经 session:title(manual) 推回
  ipcMain.handle('session:summarize', (_e, payload) => {
    if (permOff('network')) return { ok: false, error: permErr('network') }; // 手动「总结标题」也是出网请求
    const sid = payload && payload.sessionId;
    const st = store.get();
    const fr = store.getSessionFull(sid); // 阶段④：占位行先读回（拿占位 [] 总结 = 对着空历史编标题）
    if (!fr.ok) return { ok: false, error: fr.error || '会话不存在' };
    const sess = fr.session;
    if (!sess || !sess.messages || !sess.messages.length) return { ok: false };
    /* 模型服务跟着**会话绑定**走（2026-12 A 方案）：这条通道原先裸调 getProvider() 拿全局激活项 ——
       用户绑了 DeepSeek 的会话点「总结标题」，正文会悄悄发给另一个模型服务；台账 `prov=` 对得上，
       但用户预期对不上（隐私承诺是「每一步出网都有账可查」，可查的前提是发给了你以为的那家）。
       绑定为空/指向已删模型服务时 getProvider 回落激活项，与渲染层 sessionProvider 同一口径。 */
    const provider = getProvider(sess.providerId);
    const cred = provider
      ? { baseUrl: provider.baseUrl, apiKey: provider.apiKey, protocol: provider.protocol }
      : { baseUrl: st.settings.baseUrl, apiKey: st.settings.apiKey, protocol: st.settings.protocol };
    const model = (provider && provider.model) || st.settings.model;
    let answer = '';
    for (let i = sess.messages.length - 1; i >= 0; i--) {
      const m = sess.messages[i];
      if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim()) { answer = m.content; break; }
    }
    chat().summarizeTitle(getWin(), Object.assign({ sessionId: sid, model, messages: sess.messages, providerId: provider ? provider.id : '(settings)' }, cred), answer);
    return { ok: true };
  });

  // 模型列表缓存（P0.5-6）：设置窗「获取列表」成功时把 /models 的清单落到 userData/models-cache.json。
  // 为什么必须放在主进程：只有这里能拿到**明文密钥** —— store.json 里存的是 DPAPI 密文，
  // 纯 node 工具解不开，所以「真池」只有在应用跑过一次获取之后才存在于磁盘上。
  // 消费方是只读工具 tools/route-audit.js（--cache 或 store.json 旁边的默认路径）：它因此能
  // 不联网、不解密地复算**真池**（在此之前只能拿价目表代用，比真池小一个数量级）。
  // 写失败一律吞掉：缓存是便利设施，不该影响「获取模型」本身。
  function writeModelsCache(providerId, r) {
    try {
      if (!r || !r.ok || !Array.isArray(r.models) || !r.models.length) return;
      const file = path.join(app.getPath('userData'), 'models-cache.json');
      let cur = {};
      try { cur = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch { cur = {}; }
      const providers = Object.assign({}, cur.providers || {});
      providers[providerId || '(no-provider)'] = { at: Date.now(), models: r.models };
      fs.writeFileSync(file, JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), providers }, null, 1), 'utf8');
    } catch { /* 缓存写不进去不是错误 */ }
  }

  ipcMain.handle('models:fetch', async (_e, opts) => {
    if (permOff('network')) return { ok: false, error: permErr('network') };
    const o = opts || {};
    // 如果传了 providerId，用该 provider 的 creds；否则用显式传的 baseUrl/apiKey 或旧兜底
    if (o.providerId) {
      const provider = getProvider(o.providerId);
      if (provider) {
        const r = await chat().fetchModels(provider.baseUrl, provider.apiKey, { providerId: provider.id, protocol: provider.protocol });
        writeModelsCache(o.providerId, r);
        return r;
      }
    }
    const st = store.get().settings;
    const baseUrl = o.baseUrl != null ? o.baseUrl : st.baseUrl;
    // 按 baseUrl 认一次「生效的是哪个 provider」：既为了渲染层没带 Key 时回落到已存的那把
    // （隐私批次 8：表单留空 = 不改动，不回落就会带空凭证去请求、表现为 401，看着像 Key 丢了），
    // 也为了台账里的 prov= 写得准。**认一次，两处都用**（批次 31 收尾）。
    // 上一版把这次 find 藏在 `if (!apiKey)` 里：于是「渲染层带了 Key」时 hit 恒为 null、
    // prov= 恒为空 —— e2e 台账里 `kind=models host=127.0.0.1:9` 那行就是这么来的。
    const hit = (st.providers || []).find((p) => p && p.baseUrl && p.baseUrl === baseUrl);
    let apiKey = o.apiKey != null ? o.apiKey : st.apiKey;
    if (!apiKey) apiKey = (hit && hit.apiKey) || apiKey;
    // 认不出（用的就是 settings 顶层的地址与钥匙）→ 老实写 '(settings)'。**永不写空串**：
    // 台账里「没有 prov=」与「这段代码忘了注入」长得一模一样，对账的人分不出来。
    const r = await chat().fetchModels(baseUrl, apiKey, { providerId: (hit && hit.id) || '(settings)', protocol: o.protocol != null ? o.protocol : (hit && hit.protocol) });
    writeModelsCache('', r);
    return r;
  });

  ipcMain.handle('balance:fetch', async (_e, opts) => {
    if (permOff('network')) return { ok: false, error: permErr('network') };
    const o = opts || {};
    const s = store.get().settings;
    // 渲染层把正在编辑的 Provider / 表单值一并带来：查询余额不该强制用户先点保存
    const named = !!o.providerId;
    const provider = named ? getProvider(o.providerId) : getProvider();
    // 点了名却查不到这家（它已被删）→ 老实说找不到。不许拿全局那家顶替：
    // 那正是「把别人家的余额记在一个认不出是谁的 pid 名下」的老毛病（无 pid 可认时就是这么发生的）。
    if (named && !provider) {
      return { ok: false, unsupported: true, error: '找不到这家模型服务（可能已被删除）' };
    }
    // 只有**一家 provider 都没有**的老单配置库（provider === null）才回落 settings.baseUrl/apiKey；
    // 有 provider 对象（哪怕它什么都没填）就只认它的字段 —— 活跃那家是空壳时不借全局的地址与钥匙。
    /* 点名了哪家就**只认那家**的配置：它没填 Base URL 时绝不回落全局 —— 那样查回来的是全局那家
       （阿里云）的余额，却记在这个空壳的 pid 名下（2026-12 报障：看板上「未填写 Base URL ¥14.28」
       与「阿里云百炼」那行一模一样）。只有没点名的老单配置路才回落 settings.baseUrl/apiKey。 */
    const legacy = !provider; // 老单配置库：一家 provider 都没有
    const baseUrl = o.baseUrl || (provider && provider.baseUrl) || (legacy ? s.baseUrl : '');
    const apiKey = o.apiKey || (provider && provider.apiKey) || (legacy ? s.apiKey : '');
    /* 官方余额快照（2026-12 计量面板重做）：查完顺手落一份快照（store.setBalanceSnapshot），
       看板开屏秒显上次查到的官方数，不用每次等网络。设置页的手动查询也走这条 —— 同一份快照。
       快照只存余额数字/时间戳，不存密钥；失败也记（error + at），看板能明说「上次查询失败」。 */
    const pid = (provider && provider.id) || (named ? String(o.providerId) : '(settings)');
    // 走哪条路 = 一份真源 shared/balance-kind.js（旧实现「/deepseek/ 匹配不上就走阿里云」＝乱认）
    const kind = balanceKind.balanceKindOf(baseUrl);
    if (!kind) {
      /* 查不了就说查不了，且**不记快照**：看板上不该长出一行永远查不了、数字还不是它自己的余额
         （那条空条目那行就是这么来的）。注意这里与上面「查询失败也记」的区别：
         那条是「查了、让人拒了」，这条是「根本没得查」。 */
      return {
        ok: false, unsupported: true,
        error: String(baseUrl || '').trim()
          ? '这家的官方余额查不了（目前只支持阿里云百炼与 DeepSeek 官方）'
          : '这家还没填 Base URL，查不了官方余额',
      };
    }
    let r;
    if (kind === 'deepseek') {
      r = await balance.queryDeepSeek(baseUrl, apiKey, { providerId: pid });
    } else {
      const akId = o.akId != null ? o.akId : s.aliyunAkId;
      const akSecret = o.akSecret || s.aliyunAkSecret; // 空串 = 渲染层没持有明文（隐私批次 8）→ 回落已存的那把
      // 同上：认不出 provider 就写 '(settings)'，绝不空着（空着与「忘了注入」不可区分）
      r = await balance.queryBalance(akId, akSecret, { providerId: pid });
    }
    try { store.setBalanceSnapshot(pid, r); } catch { /* 快照写失败不影响查询结果本身 */ }
    return r;
  });

  /* 选择图片（批次 22 改）：逐张处理 —— **一张不合格不牵连整批**。
     旧实现在循环里碰到第一张超限就 `return { ok:false }`，可前两张的字节**已经写进 blobs/** 了：
     界面把它们一起丢掉，盘上却凭空多出两个没人引用的文件（界面与事实不一致，且只有 GC 能收拾）。
     现在回 { ok:true, files, failed }；语义由 blobs.putPaths 一份保证（纯 node，能被单测钉住）。
     主进程仍然直写 blob、只把引用交回渲染层：base64 不经过 UI 状态（作业 4「新图直落 blobs」）。 */
  ipcMain.handle('dialog:pick-image', async (_e, opts) => {
    const inline = !!(opts && opts.inline === true); // 临时会话：只回 dataUrl（见 blobs:put 的 inline）
    const win = getWin();
    const r = await dialog.showOpenDialog(win, {
      title: '选择图片',
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }],
      properties: ['openFile', 'multiSelections'],
    });
    if (r.canceled || !r.filePaths.length) return { ok: true, files: [], failed: [] };
    const out = require('./blobs').putPaths(r.filePaths, { inline });
    return { ok: true, files: out.ok, failed: out.failed };
  });

  /* 选择文件（2026-12「📎 可以传文件」）：与 pick-image 同一形状（逐张、一张不合格不牵连整批），
     但**不读内容、不写盘** —— 只回 {name,path,bytes}，消息里留一行引用，模型用 read_file 去读。
     判定真源在 tools 模块的 attachFileProblem（纯 node 可单测）：禁碰名单与钥匙形状在这里就拒
     （用户点错到 .ssh/id_rsa 时，连「发出去」这一步都不该发生）；写死规则不在这拦 ——
     PDF/docx 正是用户要传的，拦在读的那一刻（read_file 的既有闸门会指路）。 */
  ipcMain.handle('dialog:pick-file', async (_e, _opts) => {
    const st = store.get().settings;
    const win = getWin();
    const r = await dialog.showOpenDialog(win, {
      title: '选择要附加的文件',
      properties: ['openFile', 'multiSelections'],
    });
    if (r.canceled || !r.filePaths.length) return { ok: true, files: [], failed: [] };
    const ok = [];
    const failed = [];
    for (const p of r.filePaths) {
      const name = path.basename(String(p));
      const why = tools().attachFileProblem(p, st.workspace, { denyPaths: Array.isArray(st.denyPaths) ? st.denyPaths : [] });
      if (why) { failed.push({ name, error: why }); continue; }
      let bytes = 0;
      try { bytes = fs.statSync(p).size; } catch { /* 上面已判过存在性，这里只为体积展示 */ }
      ok.push({ name, path: p, bytes });
    }
    return { ok: true, files: ok, failed };
  });

  /* 文件预览（2026-12「📎 传文件」防误传第一层：点 chip 看内容再决定发不发）。
     只认**登记簿里的路径**（渲染层递本轮 attachedFiles + 要看的那条）—— 这不是新的读文件通道：
     判定与 read_file 完全同一套（登记对账 → 禁碰 → 文档目录提取 → 写死规则），只是读的是
     前 8KB 而不是分页正文，且**只回给界面、不进模型上下文**。二进制/超限如实说话，不猜内容。 */
  ipcMain.handle('file:preview', async (_e, payload) => {
    const p = payload || {};
    const st = store.get().settings;
    const target = typeof p.path === 'string' ? p.path : '';
    const attachedFiles = Array.isArray(p.attachedFiles) ? p.attachedFiles.filter((x) => typeof x === 'string') : [];
    const av = tools().attachedFileResolve(target, { attachedFiles });
    if (!av) return { ok: false, error: '这个文件不在本轮附件里（只有 📎 选过的文件能预览）' };
    const gate = tools().denyGate(av.resolved, { denyPaths: Array.isArray(st.denyPaths) ? st.denyPaths : [] }, st.workspace);
    if (gate) return { ok: false, error: gate.error };
    // 类型判定收在 tools 模块的 attachPreviewGate（与 read_file 同一套顺序：文档目录豁免 → 写死规则）——
    // ipc 不直接 require 规则表（test-doctype-guard [13a] 的消费者白名单护栏）。
    const gate2 = tools().attachPreviewGate(av.resolved, { docDir: typeof st.docDir === 'string' ? st.docDir : '' });
    if (gate2 && gate2.docEx) {
      const r = require('./doc-extract').extract(av.resolved);
      if (!r.ok) return { ok: false, error: r.error };
      const text = r.text.length > 8192 ? r.text.slice(0, 8192) + '\n…（预览截断，完整内容发送后由模型读取）' : r.text;
      return { ok: true, kind: 'text', text, note: r.note };
    }
    if (gate2 && gate2.blocked) return { ok: false, error: gate2.blocked.message };
    try {
      const fd = fs.openSync(av.resolved, 'r');
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, 8192, 0);
      fs.closeSync(fd);
      const head = buf.slice(0, n);
      // 二进制判定：前 8KB 里有 NUL 字节 → 按二进制说话（utf8 硬读会把乱码当正文骗人）
      if (head.includes(0)) return { ok: false, error: '这是二进制文件，没有可预览的文本。发送后模型也无法按文本读取它。' };
      const size = fs.statSync(av.resolved).size;
      const text = head.toString('utf8');
      return { ok: true, kind: 'text', text: size > n ? text + '\n…（预览截断，完整内容发送后由模型读取）' : text };
    } catch (e) {
      return { ok: false, error: '读取失败：' + ((e && e.message) || '未知原因') };
    }
  });

  // 新图直落 blobs（渲染层粘贴路径）：ArrayBuffer / Uint8Array → userData/blobs/<sha256>.<ext>。
  // 返回的 ref 才是消息与附件里该存的东西——base64 一步都不进渲染层状态，更不进 store.json。
  ipcMain.handle('blobs:put', (_e, payload) => {
    const p = payload || {};
    let r;
    if (typeof p.dataUrl === 'string' && p.dataUrl) {
      const parsed = require('./blobs').parseDataUrl(p.dataUrl);
      if (!parsed) return { ok: false, error: '无法识别的图片数据（非白名单 base64 dataUrl）' };
      r = p.inline === true
        ? require('./blobs').dataUrlForBuffer(parsed.buf, parsed.ext)
        : require('./blobs').putBuffer(parsed.buf, parsed.ext);
    } else if (p.bytes) {
      const buf = Buffer.from(p.bytes instanceof Uint8Array ? p.bytes : new Uint8Array(p.bytes));
      r = p.inline === true
        ? require('./blobs').dataUrlForBuffer(buf, p.ext)
        : require('./blobs').putBuffer(buf, p.ext);
    } else {
      return { ok: false, error: '缺少图片数据' };
    }
    if (!r.ok) return r;
    // inline（隐私批次 8 收尾）：临时会话的图只回 dataUrl，**一个字节都不写盘**。
    // 校验仍是上面那一套（同一个 dataUrlForBuffer → 同一个 refForBuffer），这里只改「交回什么」。
    if (p.inline === true) return { ok: true, name: p.name || '', dataUrl: r.dataUrl, inline: true };
    return { ok: true, name: p.name || '', ref: r.ref, created: r.created };
  });

  /* 引用 → dataUrl（隐私批次 8 收尾）：只在「图先存进了 blobs/，之后又被发进临时会话」这一种
     跨会话顺序下用到（先粘图再切会话）。读的**就是盘上已经存在的那份**，这一步不产生新的落盘。
     内联之后消息不再引用它 → 该 blob 成为孤儿，交给「清理孤儿图片 / 启动时的 GC」回收。
     这里**不顺手删**：blob 名是内容 sha256，同一张图完全可能还被别的会话引用着。 */
  ipcMain.handle('blobs:as-data-url', (_e, payload) => {
    const p = payload || {};
    const dataUrl = require('./blobs').readDataUrl(p.ref); // 引用不合规 / 文件已不在 → null（不抛）
    if (!dataUrl) return { ok: false, error: '图片读取失败（引用不合规或文件已不在）' };
    return { ok: true, dataUrl, name: p.name || '' };
  });

  // 导入会话：渲染层不能碰磁盘，内嵌图片的外置只能由主进程做（store.externalizeForImport）
  ipcMain.handle('sessions:externalize', (_e, payload) => store.externalizeForImport(payload && payload.sessions));

  /* 选择工作目录 / 文档目录（第二根批次 36 曾是「资料目录」，2026-12 取消并入文档目录）：同一条通道、同一个契约（只回一个路径字符串）。
     为什么不为第二根再开一条通道：多一条就要在 CODEMAP 的 IPC 速查里多记一行，
     而这两件事的**后果**完全一样 —— 都只是往表单里填一个路径，真正的判定在 tools 模块里（validatePathIn）。
     ⚠ 块注释的**续行**里别写「模块名紧跟一个点」这种字面量：test-reload 的惰性 getter 护栏
     按字面量扫它，而且只放过以双斜杠开头的行 —— 块注释续行会被当成真的成员访问。本行就是踩过之后改的。
     标题由渲染层给，只为让人看清自己正在选哪一个；60 字封顶（对话框标题是系统画的，
     不该由调用方塞一整段话进去）。 */
  ipcMain.handle('dialog:pick-workspace', async (_e, opts) => {
    const o = opts || {};
    const title = (typeof o.title === 'string' && o.title.trim()) ? o.title.trim().slice(0, 60) : '选择工作目录';
    const win = getWin();
    const r = await dialog.showOpenDialog(win, {
      title,
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return { ok: true, path: '' };
    return { ok: true, path: r.filePaths[0] };
  });

  // 调试日志
  ipcMain.handle('debug:getLastLog', async () => {
    const debugDir = localdata.debugDir(); // 调试目录只认 localdata 这一处（保留期清理/总览/清空都在那边）
    if (!debugDir) return null;
    try {
      const files = fs.readdirSync(debugDir).filter(f => f.endsWith('.json')).sort();
      if (files.length === 0) return null;
      const lastFile = files[files.length - 1];
      const content = fs.readFileSync(path.join(debugDir, lastFile), 'utf8');
      return JSON.parse(content);
    } catch {
      return null;
    }
  });

  // 渲染层的自诊断留痕（2026-10-16）：屏上比数据短 / 渲染路径抛异常 —— 这两类证据以前只能靠 DevTools
  // 看，而用户看不到 DevTools，等于没有证据（第四次「半句 + 未知」就是这么查不动的）。走同一个 stream-log
  // （打包版自动关、清理入口已有）写进 logs/streams.log，下次复现按时间戳与 START/RESUME 对齐即可。
  // 纪律：只收两个字符串、只写前 400 字，绝不回传渲染层数据，绝不抛回渲染层。
  ipcMain.handle('app:note', (_e, payload) => {
    try {
      const evt = String((payload && payload.event) || 'NOTE').slice(0, 32);
      const detail = String((payload && payload.detail) || '').slice(0, 400);
      streamLog.log(evt, detail);
      if (process.env.MINICHAT_E2E) console.log('E2E-NOTE ' + evt + ' ' + detail.slice(0, 120));
      return { ok: true };
    } catch { return { ok: false }; }
  });

  // 用量统计
  ipcMain.handle('usage:getStats', async () => {
    /* 阶段④：占位行先读回再聚合（getUsageStats 内部 materializeAll）；读不回抛 → 这里收住说话，
       绝不拿占位 [] 把用量算成 0（撒谎）。 */
    try { return store.getUsageStats(); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  // 更新价目表
  ipcMain.handle('pricing:update', async (_e, pricing) => {
    store.setSettings({ pricing });
    return { ok: true };
  });

  // 同步官方价（2026-12「每次新出的模型都要手动改」）：拉阿里云定价页 → 只补缺键。
  // 判定与合并全在主进程（price-sync），渲染层只转按钮 + 摆结果；失败要说话（ok:false 带原因）。
  ipcMain.handle('pricing:sync', async () => {
    try { return await priceSync.syncPricing(store); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  });

  /* ---------------- 本地数据（隐私批次 3） ----------------
     设置页那份「本地数据总览 + 一键清理」。四件事的取舍：
       · 总览：只读，随时可看（store.json / blobs / debug / logs / 备份 / 缓存 各多少份、多大）；
       · 清除调试日志：第二个明文库（原始 SSE + 请求体）—— 一键清零；
       · 清理孤儿图片：先清点（data:orphan-blobs）再删（data:gc-orphans），护栏见 localdata.orphanReport；
       · 删除迁移备份：.bak / .bak-pre-blobs / store.backup-*.json 都是**完整明文快照**，永不自动过期。
     会话数组一律取主进程内存态（store.get().sessions）：渲染层可能还没把最新一次改动 saveSessions 上来，
     拿它判「哪些图还被引用」会漏判 → 把在用的图当孤儿删掉。 */
  ipcMain.handle('data:summary', () => {
    // describe 与 summary 一起回去：数字回答「多大」，describe 回答「这里面到底是什么」（清单第 4 条），
    // 两者的真源都在 localdata（单测钉着「每个 summary 位置都被 describe 覆盖」）。
    try {
      /* 2026-12「开设置慢」第三刀：总览只要「几个会话、几条消息 + 目录清点」，不需要整库正文。
         原路 sessionsFull() → materializeAll 把全部占位行读回 + JSON.parse（真库 136MB =
         秒级同步读，主进程停摆 → 设置窗「开启时很慢才能点」）。先试 sessionCountsLite：
         · 拿到计数 → 不读正文；图片引用集未知（refsKnown:false），孤儿数回 null 由界面
           显示「点开清理时清点」—— 真正的孤儿判定仍在 data:orphan-blobs（sessionsFull 真引用）。
         · 拿不到（加密/锁定/脏行/条数未知）→ 回落 sessionsFull 老路，语义一字不变。 */
      const lite = store.sessionCountsLite();
      if (lite) return { ok: true, summary: localdata.summary(store.get().sessions, { counts: lite, refsKnown: lite.refsKnown }), describe: localdata.describe() };
      const full = store.sessionsFull(); // 阶段④：占位行先读回（消息数/图片引用都要真正文）
      if (!full.ok) return { ok: false, error: full.error };
      return { ok: true, summary: localdata.summary(full.sessions), describe: localdata.describe() };
    }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  /* 「打开目录」出口（批次 13）：总览的每一行都可点开看一眼 —— 只数份数与体积却打不开，
     等于「有数字没出口」（与批次 2 的「有开关没出口」同形，缺的是「看」而不是「清」）。
     **渲染层只递 key**（root/store/blobs/debug/logs），key → 路径的映射与存在性判断都在 localdata
     （OPEN_DIRS）：收 path 就等于给渲染层一个「打开任意目录」的原语，而渲染层在威胁模型里不算可信。
     shell.openPath 走系统默认程序（Windows = 资源管理器），**不经过 will-navigate/外链闸门** ——
     那条闸门管的是页面内导航与 window.open，shell 调用不沾边（这里的目标路径全是 userData 下的固定
     目录，且打开文件夹不可能执行任何东西）。
     MINICHAT_E2E 下**不真去开资源管理器**（会污染跑测的机器，与 openExternalSafely 同一条纪律），
     只往控制台记一行 E2E-OPEN-DIR —— e2e 于是能点它并断言这条路真的通到了主进程。 */
  ipcMain.handle('data:open-dir', async (_e, key) => {
    let info = null;
    try { info = localdata.dataDir(key); }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
    if (!info.ok) return info;
    if (process.env.MINICHAT_E2E) {
      console.log('E2E-OPEN-DIR', info.key, info.path);
      return { ok: true, key: info.key, path: info.path, opened: false };
    }
    try {
      const err = await shell.openPath(info.path); // 成功回空串，失败回错误描述（不抛）
      if (err) return { ok: false, key: info.key, path: info.path, error: String(err) };
      return { ok: true, key: info.key, path: info.path, opened: true };
    } catch (e) { return { ok: false, key: info.key, path: info.path, error: localdata.errText(e) }; }
  });

  ipcMain.handle('data:clear-debug', () => {
    try { return Object.assign({ ok: true }, localdata.clearDebug()); }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  /* 出网台账查看器（2026-12）：补「读」这一层 —— 批次 13 的「打开目录」只到文件夹，
     用户想读还得靠记事本开生文件、甚至让 agent 读给他总结（审计工具自己制造审计对象）。
     与 data:open-dir 同一条纪律：**渲染层只递卷号**（0=活卷，n≥1=封卷），路径由 egress 拼；
     只读、解析不丢行、读不到要说话（判定全在 egress.readVolume，这里不重算）。 */
  ipcMain.handle('egress:volumes', () => {
    try { return { ok: true, volumes: egress.volumes() }; }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });
  ipcMain.handle('egress:read', (_e, vol) => {
    try { return egress.readVolume(vol); }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  // 工具输出副本的出口（安全批次第 4 步）：与 clear-debug 同款 —— 总览数了它的份数与体积，
  // 就得有对应的「清」按钮（「有数字没出口」是本仓反复栽的形状，见 localdata 文件头）。
  ipcMain.handle('data:clear-tool-outputs', () => {
    try { return Object.assign({ ok: true }, localdata.clearToolOutputs()); }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  ipcMain.handle('data:orphan-blobs', () => {
    try {
      const full = store.sessionsFull(); // 阶段④：占位 [] 的空引用会把在用图判成孤儿
      if (!full.ok) return { ok: false, error: full.error };
      return { ok: true, report: localdata.orphanReport(full.sessions) };
    }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  ipcMain.handle('data:gc-orphans', () => {
    try {
      const full = store.sessionsFull(); // 阶段④：读不回就拒删（绝不拿占位 [] 的空引用去清图库）
      if (!full.ok) return { ok: false, error: full.error };
      return localdata.gcOrphans(full.sessions);
    }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  // 清除已保存的密钥（隐私批次 8）：显式「我不要了」，与 settings:save 的「留空 = 不改动」保留语义
  // 分开两条路（否则用户点一次保存就可能把 Key 抹掉，或者反过来永远清不掉）。写空不需要过明文闸门。
  ipcMain.handle('data:clear-keys', () => {
    try { return store.clearSecrets(); }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  // 运行日志的出口（隐私批次 8）：总览数了 logs 的份数与体积，却没有对应按钮 ——
  // 与批次 2 的教训（「有开关没出口」）是同一个形状，所以补上。
  ipcMain.handle('data:clear-logs', () => {
    try { return Object.assign({ ok: true }, localdata.clearLogs()); }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  // 「一键清干净并退出」（隐私批次 8）：副本全清（调试日志 / 运行日志 / 备份与半成品 / 孤儿图片），
  // **不动 store.json 本体**（那是数据，由「删除全部会话」管）。交给调用方决定清完是否退出。
  ipcMain.handle('data:clear-all', () => {
    try {
      const full = store.sessionsFull(); // 阶段④：clearAll 里的孤儿清点同样要真正文
      if (!full.ok) return { ok: false, error: full.error };
      return localdata.clearAll(full.sessions);
    }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  ipcMain.handle('data:clear-backups', () => {
    try { return localdata.clearBackups(); }
    catch (e) { return { ok: false, error: localdata.errText(e) }; }
  });

  // CPA 备考模块已整体退役（2026-12 用户拍板「先去掉，有时间再做」）：
  // cpa:* 七条通道、cpa-bank / cpa-core / cpa-view 三个模块、rail 入口与视图 markup/CSS 同批清走。
  // 工作目录 cpa/ 下的题库与作答 JSONL 是用户数据，原样保留，模块回来时直接续用。
}

module.exports = { register };
