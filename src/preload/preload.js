// preload.js — 最小 IPC 桥：渲染进程只通过 window.api 访问主进程能力
const { contextBridge, ipcRenderer } = require('electron');

function on(channel) {
  return (cb) => {
    const listener = (_e, payload) => cb(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  };
}

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('app:get-state'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  saveSessions: (sessions) => ipcRenderer.invoke('sessions:save', { sessions }),
  // 单条会话（批次 34 A）：热路径只递这一条，别把整库搬过 IPC（见 CODEMAP 陷阱 82）
  saveOneSession: (id, session) => ipcRenderer.invoke('sessions:save-one', { id, session }),
  // 单条会话删除（2026-12-01「整库写摘出热路径」）：撤销窗口到点的真删只递一个 id，
  // 别把整库（真机 133MB）搬过 IPC 再全量重写。主进程按 id 摘行 + 删 db 行（store.removeSession）。
  deleteSession: (id) => ipcRenderer.invoke('sessions:delete-one', { id }),
  /* 从磁盘回拽当前会话（把「Ctrl+R」自动化，2026-10-18）：
     digest 只回每条的 id + 字数 + 章（几百字节，可 5 秒一次轮询）；
     真发现渲染层内存比盘上旧，再拉 load 那一整条会话。 */
  sessionDigest: (id) => ipcRenderer.invoke('app:session-digest', { id }),
  sessionLoad: (id) => ipcRenderer.invoke('app:session-load', { id }),
  // 侧栏搜索下沉（2026-11-30）：正文命中判定在主进程，只回 id 列表；
  // 渲染层拿它过滤列表，IPC 失败时回落本地判定（同一份 shared/session-search）。
  sessionSearch: (query) => ipcRenderer.invoke('app:session-search', { query }),

  fetchModels: (opts) => ipcRenderer.invoke('models:fetch', opts),
  fetchBalance: (opts) => ipcRenderer.invoke('balance:fetch', opts),
  chatStart: (params) => ipcRenderer.invoke('chat:start', params),
  chatStop: (requestId) => ipcRenderer.invoke('chat:stop', { requestId }),
  // 生成通道（2026-12 批次 A：图片/视频生成）：与 chatStart/chatStop 同形状 ——
  // 只递请求描述与 providerId，密钥由主进程从设置里取（明文钥匙不下渲染层，隐私批次 8 那条）。
  genStart: (params) => ipcRenderer.invoke('gen:start', params),
  genStop: (requestId) => ipcRenderer.invoke('gen:stop', { requestId }),
  // 崩溃对账快照认领（2026-12「刷新丢流」最小档）：finalizeStream 收尾后摘掉主进程那份快照
  chatSnapshotDone: (requestId) => ipcRenderer.invoke('chat:snapshot-done', { requestId }),
  flashAttention: (stop) => ipcRenderer.invoke('attention:flash', { stop: !!stop }),
  // 写系统剪贴板（批次 15）：渲染层**没有**剪贴板能力（隐私批次 8 把窗口权限一律拒了，那是特性），
  // 而 Chromium 的 navigator.clipboard.writeText 要的正是其中一项 → 一律 NotAllowedError。
  // 于是复制走主进程 clipboard 模块：只递字符串、只回 {ok}，剪贴板内容永不进渲染层。
  copyText: (text) => ipcRenderer.invoke('app:copy-text', { text }),
  // 读剪贴板文字（2026-12「输入框右键没有粘贴」）：只在用户点右键「粘贴」那一下 invoke，
  // 权限清单 clipboardRead 单独管（读写分项）；回 {ok,text} 或 {ok:false,error}。
  readClipboard: () => ipcRenderer.invoke('app:read-clipboard'),
  // 复制图片（2026-12「右键直接复制图片」）：同一条纪律 —— 只递 blobRef / 内联 dataUrl，
  // 主进程解码成位图写系统剪贴板，只回 {ok,bytes}；剪贴板内容永不进渲染层。
  copyImage: (payload) => ipcRenderer.invoke('app:copy-image', payload),
  // 图文整条复制（2026-12「点问题只能复制文字不能复制图片」）：同一条纪律 —— 只递 text +
  // blobRef/dataUrl 列表，主进程一次原子写入 text/plain + text/html（内嵌全部图）+ 首图位图，
  // 只回 {ok,missing,bytes}；图片字节与剪贴板内容永不进渲染层。
  copyMessage: (payload) => ipcRenderer.invoke('app:copy-message', payload),
  // 主题模式（批次 17）：'light'|'dark'|'system' 交给主进程设 nativeTheme.themeSource ——
  // 那是 Windows 窗体**标题栏**深浅的唯一开关（只改页面 CSS 的话，深色界面顶一条白色标题栏）。
  setThemeSource: (source) => ipcRenderer.invoke('app:set-theme', { source }),

  // 权限清单（清单第 11 条）：开关**立即生效**（不走 settings:save）。只递能力名与布尔，
  // 判定与落盘都在主进程 —— 渲染层没有「直接写 store」这条路。
  setPermission: (key, on) => ipcRenderer.invoke('app:set-permission', { key, on }),
  toolRespond: (requestId, approve, results) => ipcRenderer.invoke('chat:tool-respond', { requestId, approve, results }),
  pickImage: (opts) => ipcRenderer.invoke('dialog:pick-image', opts),
  // 文件附件（2026-12「📎 传文件」）：只回 {name,path,bytes} 引用，内容不经过渲染层；
  // 预览只认本轮登记簿里的路径（判定与 read_file 同一套闸门，主进程做）。
  pickFile: () => ipcRenderer.invoke('dialog:pick-file'),
  filePreview: (payload) => ipcRenderer.invoke('file:preview', payload),
  blobsPut: (payload) => ipcRenderer.invoke('blobs:put', payload),
  blobsAsDataUrl: (payload) => ipcRenderer.invoke('blobs:as-data-url', payload),
  externalizeSessions: (sessions) => ipcRenderer.invoke('sessions:externalize', { sessions }),
  // 选择工作目录 / 文档目录（第二根批次 36 曾是「资料目录」，2026-12 取消并入文档目录）：同一条通道，只多一个标题参数 —— 渲染层拿不到文件系统的真实路径，
  // 所以「选文件夹」这件事必须由主进程的对话框做（Electron 44 起 File.path 已移除，见 webUtils）
  pickWorkspace: (opts) => ipcRenderer.invoke('dialog:pick-workspace', opts),
  getLastDebugLog: () => ipcRenderer.invoke('debug:getLastLog'),
  // 自诊断留痕（2026-10-16）：渲染层**没有写文件的能力**，而「屏上比数据短」「渲染路径抛异常」这两类
  // 证据以前只进 DevTools 控制台 —— 用户看不到控制台，等于没有证据。只递两个短字符串，判定与落盘都在主进程。
  note: (event, detail) => ipcRenderer.invoke('app:note', { event, detail }),
  // 本地数据总览与清理（隐私批次 3）：四个动作各自一个通道，渲染层不做任何判定
  dataSummary: () => ipcRenderer.invoke('data:summary'),
  dataOpenDir: (key) => ipcRenderer.invoke('data:open-dir', key),
  // 出网台账查看器（2026-12）：只递卷号（0=活卷），路径与解析都在主进程 egress
  egressVolumes: () => ipcRenderer.invoke('egress:volumes'),
  egressRead: (vol) => ipcRenderer.invoke('egress:read', vol),
  dataClearDebug: () => ipcRenderer.invoke('data:clear-debug'),
  dataClearToolOutputs: () => ipcRenderer.invoke('data:clear-tool-outputs'),
  dataOrphanBlobs: () => ipcRenderer.invoke('data:orphan-blobs'),
  dataGcOrphans: () => ipcRenderer.invoke('data:gc-orphans'),
  dataClearBackups: () => ipcRenderer.invoke('data:clear-backups'),
  dataClearLogs: () => ipcRenderer.invoke('data:clear-logs'),
  dataClearKeys: () => ipcRenderer.invoke('data:clear-keys'),
  dataClearAll: () => ipcRenderer.invoke('data:clear-all'),
  quitApp: () => ipcRenderer.invoke('app:quit'),
  // 退出确认 v3（2026-12）：主进程拦下点 × 后推 app:quit-ask；渲染层弹 #quit-dialog，
  // 接管与决定都走 app:quit-confirm（只递布尔，判定在主进程）。
  onQuitAsk: on('app:quit-ask'),
  quitConfirm: (payload) => ipcRenderer.invoke('app:quit-confirm', payload),
  getUsageStats: () => ipcRenderer.invoke('usage:getStats'),
  updatePricing: (pricing) => ipcRenderer.invoke('pricing:update', pricing),
  syncPricing: () => ipcRenderer.invoke('pricing:sync'),
  onChunk: on('chat:chunk'),
  onThink: on('chat:think'),
  onDone: on('chat:done'),
  onError: on('chat:error'),
  onToolCall: on('chat:tool-call'),
  onToolRun: on('chat:tool-run'),
  onToolProgress: on('chat:tool-progress'),
  onToolResults: on('chat:tool-results'),
  // 生成的收尾两事件（批次 A）：done 带 blobRef 列表（base64 不进渲染层状态），error 带人话原因
  onGenDone: on('gen:done'),
  onGenError: on('gen:error'),
  onSessionTitle: on('session:title'),
  summarizeTitle: (sessionId) => ipcRenderer.invoke('session:summarize', { sessionId }),
});
