// tools/run-tests.js — 一键全量测试（`npm test`，纯 node 跑，不需要外部终端）
//
// 为什么需要：测试入口原先有 10+ 个，全靠人肉记（HANDOFF 里一大串 node/npx 命令行），
// 漏跑一个就是「以为绿了」。这里把全部入口收成一处，逐条跑、逐条报。
//
// 两条纪律（陷阱 19）：
//   ① 需要 electron 的测试（test-store / test-sse）输出可能 >10KB，某些运行器有 stdout 上限，
//      **超限时连 exit code 都拿不到** → 统一走 runHidden 壳（spawn+windowsHide+detached，
//      2026-12 起后台跑不弹控制台窗），全量输出落 test/_<name>.log
//      （`_*` 被 .gitignore 忽略），控制台只打一行概要。
//   ② 失败时把子进程的 stdout/stderr **尾部**原样打出来——断言红行在 stdout 里，别让它被吞。
//
// `npm test` 不跑 e2e（要 mock server + 清 profile，见 `npm run e2e`）：e2e 报告校验单独用
// `node tools/check-e2e.js`（无报告时它 exit 2，不该拖垮单测总闸门）。
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const testDir = path.join(root, 'test');

// 纯 node 单测：直接在 node 里跑
const NODE_TESTS = [
  'test-tools.js', // validatePath 越界/realpath + 重定向落点识别
  'test-http-fetch.js', // 主进程出网唯一入口（2026-12 系统代理）：纯 node 回落逐字同旧 + ready 才走 net.fetch + 回落说话只说一次 + 网络错误原样上抛不重试 + 静态护栏（chat-service/balance 无裸 fetch）
  'test-tool-bytes.js', // 工具字节账本（2026-12 token 降本批次）：TOOLBYTES 行累计/forget/只记数不记内容/日志炸了不带走执行 + executeTool 真调接线（read_file 也记账）+ ipc requestId/forget 静态护栏
  'test-protocol.js', // 多协议翻译纯函数（2026-12）：openai 恒等自证 + anthropic/gemini 请求/流事件/响应/模型列表 + 脏数据 dropped 计数 + 往返配平（改 shared/protocol.js 必跑）
  'test-gen-protocol.js', // 生成通道（2026-12 批次 A）：router.genKindOf 分类表 + 老筛子行为不变的回归 + buildBody 不发 response_format + promptOf 取最后一条 user + translateResult 两形态与 dropped（改 shared/gen-protocol.js 必跑）
  'test-gen-service.js', // 生成通道主进程半边跑真链路（本地 http 当服务端）：b64/url 两形态落 blobs + 事件里不许含 base64 + 部分失败报 partial + 400 原文 + 带图与空提示词当场停（零请求）+ stopGen/abortAll 收尾（改 main/gen-service.js 必跑）
  'test-gen-ui.js', // 生成通道渲染层接线（vm 装真 app.js + 记录式 DOM 桩）：genKindOf 回落 + beginGen 分流（视频当场停 / 图片真发载荷） + finalizeGen 三路（done/error/aborted）与幂等 + 图不进 msg.content + stopGenStream 当场收尾 + appendGenImages 渲染与畸形引用占位（改 app.js 生成段必跑）
  'test-wire.js', // toWireMessages 配平 + 图片 hydrate/降级 + 标题取材
  'test-model.js', // SSE model 采集 → chat:done 上报
  'test-context-guard.js', // 上下文护栏 + 单轮超窗闸门（vm + DOM 桩加载 app.js）
  'test-blobs.js', // 图片外置存储（sha256 命名/白名单/头解析）
  'test-permissions.js', // 权限清单（清单第 11 条）：判定语义（缺字段=开/脏数据不关/原型链键）+ 拒绝文案说清三件事 + 工具→能力映射无遗漏
  'test-retention.js',   // 保存期限（清单第 5 条）：四条「必须不删」（非法档回落永久/时间戳读不出就留/正好在界线留/按最后活动时间算）
  'test-retention-disk-probe.js', // retention e2e 的磁盘真源探针（2026-12 修：store.json 在全新 profile 上从不创建，真源是 store.db）：活行事实 + **字节残留但 SQL 已删不许假红** + 缺库/坏库/半份库=红（不许静默全 false 洗成绿）+ 档位取 JSON 真值
  'test-ctx-menu.js',    // 右键菜单（清单第 15 条）「该摆哪几条」的纯函数：顺序/去重/空串不进菜单/全空不弹/剪切带的是选区原文 + 图上右键「引用到输入框」（2026-12）
  'test-image-viewer.js', // 图片大图查看器 + 引用到输入框（2026-12 两条报障）：跨消息收图/翻页两端钳住/单张兜底/quoteImagePart 形状归一与唯一 push 点/关闭解绑 src/quote 未记 part 安全路 + copyImageToClipboard payload 形状与失败口径
  'test-copy-image.js', // 「右键直接复制图片」主进程通道（2026-12 报障「复制图片只会复制我的文字」）：app:copy-image 真 handler（vm 桩装载）——权限闸/blobRef 白名单与悬空引用/JPEG 先 toPNG/内联 dataUrl 同一把尺/解码失败要说话/空载荷不写
  'test-copy-message.js', // 「图文整条复制」主进程通道（2026-12 报障「点问题只能复制文字不能复制图片」）：app:copy-message 真 handler（vm 桩装载）——权限闸/plain+html+首图位图一次原子写入/纯图纯文字都收/缺图 missing 如实上报/html 转义/空载荷不写
  'test-attach.js',      // 附件统一入口（清单第 12 条）：渲染层「该不该收/怎么说话」的纯函数 + 主进程侧 putPaths「一张不合格不牵连整批」（一个文件测规则的两半）
  'test-attach-file.js', // 文件附件（2026-12「📎 传文件」）：登记闸/真身对账/授权不豁免内容闸/提取防伪造/去重/预览失败说话（主进程判定 + 渲染层纯函数 + composer 编排三层）
  'test-composer.js',    // 输入区一族（拆 app.js 第十刀，composer.js 模块本体直测）：警告条 show/clear + 发送钮三态 + addFiles 逐张收坏图一句话 + ✕ 按对象删（批次 22 缺陷不许搬回去）+ 拖放四事件（两个 preventDefault / 只接管 Files / 计数高亮）+ 问候语按天轮换与指定日优先
  'test-tool-confirm.js', // 工具确认条一族（拆 app.js 第十一刀，tool-confirm.js 模块本体直测；此前只有 e2e 覆盖）：stillUndecided 三态（undefined 未决/false 已拒绝）+ 源码树闸门（URL 反推/宁可收紧/资料目录也算）+ 敏感只读三级回落 + 渲染（归一/只读自动/信任/闸门压信任原因上条/敏感降级/三种提示）+ toolRespond 抛错也释放 + keepPending 保待决 + 撤销只回退 byTrustRule + 看门狗孤儿条 + TDZ 兜底三件事 finally 解锁
  'test-tool-human.js',  // 工具操作说人话（2026-12「不是程序员的人读不懂」，tool-human.js 纯函数直测）：六工具动作词 + 路径不猜（两根内说相对位置/外面全路径/相对路径按工作目录/没喂根不瞎说）+ 写文件必须说「同名覆盖」+ 命令不逐字翻只给地点与原文 + 解析失败/未知工具回落不硬翻 + kindLabel 与逐条描述同一张嘴 + Windows 大小写/分隔符归一
  'test-scroll-map.js',  // 滚动控制（拆 app.js 第十二刀，scroll-map.js 模块本体直测；此前只有 e2e/perf 覆盖）：isPinned 80px 开区间 + followBottom 指数趋近/整像素/24px 吸附 + maybeScroll(false) 绝不排 rAF（每帧重启缓动=钉死事故正反两向）+ 动画中 followBottom 交权 + 缓动钳制/打断/<2px 直落（原小地图两组断言随功能 2026-12 删除）
  'test-send-anchor.js', // 发送接线级（2026-12 四修，用户三报「还是不会到顶」的真根因）：真跑 send()，锚挂上流 + 垫片垫出余量；负例复现旧顺序「锚定时流未出生」现场，证明判据对该病敏感
  'test-sb-sweep.js',    // 自绘滚动条收编扫描（2026-12 gap13~17 探针链：500ms 周期长任务=向上滑卡顿）：候选选择器收编/正文标签零 computed/裸 div 诚实边界/分片跨帧收齐/定向扫子树+根/静态护栏不许写回 querySelectorAll('*') + 读写分批（2026-12 掉帧第三线：一帧内所有几何读先于所有 style 写，measure/apply 两遍不许写回旧 sync）
  'test-typing-path.js', // 打字路径去强制布局（2026-12 掉帧第三线）：autoResize 只在行数可能变时量高（值没变/纯追加装得下/封顶态零几何读写，删字/换行/装不下必重量）+ syncComposerLine 同值不写 + fitMessagesPadding 读写合并进 rAF 一帧一次/同值不写/rAF 缺席回落同步
  'test-cv-exemption.js', // 末轮 cv 豁免选择器（2026-12 白屏回归钉，blank5-probe 实锤）：真 Chromium 加载真 styles.css，[round×3, sb-bar] 事故现场断言豁免只命中末轮 + 旧 :last-child 变异对照必须红 + 额外非 round 兄弟/单轮不回归 + 静态护栏（不许写回 :last-child/:last-of-type）
  'test-stream-append.js', // 流式尾段追加式快路 + 光标常驻（2026-12「Word 丝滑」P0）：真 Chromium 切真函数跑 —— 光标节点身份跨帧不变（旧病根=每帧重建动画重启）+ 快路文本节点身份不变/与全量渲染逐字等价 + 结构记号回落全量画对 + 看门狗清缓存不画错 + CSS 末块 margin 光标两形状收口 + 静态护栏（光标不许挂回 liveEl）
  'test-msg-search.js', // 会话内检索（2026-12「单个对话很长不好检索」，msg-search.js 模块本体直测）：取词/归一与 shared/session-search 同源（只认 text part 不假命中）+ 思考/工具输出可搜且带 kind + 片段三段 textContent 无注入面 + 封顶 200 计数如实 + 跳转临时展开不写偏好/高亮挂 wrap 定时摘 + Enter/Shift+Enter 循环（输入法回车不算）+ Esc 关闭清高亮 + 换会话列表作废 + Ctrl+F dialog 让路 + html/app.js 接线静态护栏
  'test-view-window.js', // 渲染视口分页（2026-12「用久了卡」：182 轮冷开 ~400ms 全在建 DOM+整页布局）：默认只建最近 30 轮 + 「加载更早」扩窗复用节点/保位/到头钮消失 + 窗按会话记切回不丢 + 目录跳窗外命中经 expandRoundForSearch 扩窗 + 数据层零影响（messages 引用/长度逐字不变）+ LRU 8 静态钉
  'test-body-lru.js', // 正文常驻预算 + LRU 卸载（2026-12「用久了卡」另一半）：预算内不卸 + 超预算按 LRU 卸到预算内（loaded=false/messages=[]/msgCount 留真数）+ 卸载后 ensureLoaded 原路取回 + pinned 三类不卸（当前会话/待落盘/正在流）+ 老库行 loaded===undefined 不碰不记账 + 节点缓存同步摘 + 整库载荷不含未加载行 & save-one 先取正文（绝不拿 [] 覆盖）+ 占位文案说真数 + 流收尾账重算但只记账不卸载
  'test-settings-core.js', // 设置窗核心（拆 app.js 第十三刀，settings-core.js 模块本体直测；此前全仓 0 条断言只有 e2e）：切接口串号（写回旧 id）+ 留空=不改动（Key/模型）+ 增删立即落盘拒绝说话 + 分段控件值语义（白名单回落/隐藏输入真源/对不上当场喊）+ 期限承诺与事实两句 + 权限失败弹回只重画一行 + 明文 http 回环不警告每 URL 一次 + 密钥三态 + 模型获取/过滤/点选/空态 + clampPenalty + saveSettings 载荷归一（clamp/默认/封顶/抹 Key/被拒退回）+ 导航定位/反向高亮/滚轮转发 + openSettings 回填口径
  'test-privacy-usage.js', // 隐私与本地数据+用量看板（拆 app.js 第十四刀收口，privacy-usage.js 模块本体直测；此前渲染层这半全仓 0 条）：intOr 的 0 合法/fmtBytes 三档/加密说明四态/总览六行 type=button 只递 key/敏感徽标由布尔决定/确认先于动作取消零 IPC/拒绝要说话绝不删/清密钥同步内存态/一键清干净不动 store.json 部分失败不退/clearAllSessions 掐流→commitPendingDelete→清状态→saveNow/看板 14 天柱 Top5 过滤零价 escapeHtml/价目表删除新增空模型不加/保存按文档顺序=偏好序/自灭只清「已保存」
  'test-feedback.js',    // 提示面（清单第 7 条「提示框统一」）：导入结果 → 一句话的纯函数（**部分成功必须说出来**）+ 三种导入形状 + 失败比成功留得久
  'test-eph-ui.js',      // 临时会话标记（清单第 20 条「临时对话界面区分」）：判定与文案（松的方向必须是安全的那一侧，且与 isEphemeralContext 同一个函数）
  'test-live-think.js',  // 思考出字的 live 块（清单第 8 条）：塞进 DOM 的那段文字**两个方向都封口**（行数 + 字数）—— 它 prepend 在正文上面，高度一抖正文就跟着抖
  'test-smooth-pace.js', // 吐字的节拍器（清单第 8 条「不流畅」那一半）：`smoothRelease` 的逐条算术 + `noteArrival` 的三条「什么时候不许更新估计」+ 三条契约跑成模拟（分片源不许蹦 / 匀源不许被改坏 / 滞后有界）
  'test-table-repair.js', // 渲染前表格修复层（2026-10-20「千问那边表格总是塌」）：坏表修完**必须真被 marked 解析成 <table>**（验的是渲染结果不是字符串）+ 好表逐字不变 + 围栏内不动 + 幂等 + 多一列不裁只报警
  'test-ui-surfaces.js', // 三个「坏了也静默」的界面接线（会话搜索 / 编辑重发 / 用量看板）：记录式 DOM 桩（真渲染出什么就读回什么）+ bind() 真注册的委托点击 + 变异测试逐条验过会红
  'test-session-search.js', // 侧栏搜索下沉（SQLite 阶段 3 前置刀，2026-11-30）：shared/session-search 取词/判定单一真源（主进程通道与渲染层兜底共用，两把尺=搜索在骗人）+ ipc 真 handler（vm 桩装载，失败回 ok:false 绝不静默空列表）+ sidebar 异步接线（先画本地不空等/乱序丢弃/失败回落留痕/草稿永远本地判/未接线=旧行为）+ preload·ipc·app·html 接线静态护栏
  'test-egress.js', // 出网台账（批次 31）：countImageParts 纯函数 + **台账抛错也不许把请求带走**（猴补 note 的行为断言）+ egress 三条纪律 + **safeNote 包住实参求值**（thunk 里的计算抛错也吞掉）+ 调用点静态护栏（别再裸调 egress.note；四个 kind 各有记账点）
  'test-idle.js', // 「卡死」三条通路（批次 33）：心跳不许续命（SSE 注释不重置空闲计时）/ 真载荷必须续命 / 停止就是停止（AbortError 不再当网络错误重试）/ stallText 把「源侧静默」与「渲染侧饥饿」分开 + 源侧最长静默的 SILENCE 取证行
  'test-sensitive.js', // 敏感只读真源（src/shared/sensitive.js，批次 31 收口）：逐条钉正例/反例 + 「合并成一条 == 逐条跑 RULES」一致性 + argsPath 取路径口径
  'test-doctype-guard.js', // 「哪些路径一律不读」写死规则（src/shared/doctype-guard.js）：工作文档/软件本体/系统目录该拦、本仓真实文件与 %TEMP% 不许误伤、run_command 启发式只拦点名的、文案说清三件事 + 六个工具真调 executeTool 都被挡住
  'test-doc-extract.js', // 「文档目录」方案 B（写死规则唯一例外通道）：合成 zip 夹具钉 docx/xlsx/pptx 提取正确性（store/deflate 双压缩法）+ 拒绝面（加密 CFB/zip 炸弹/改后缀老格式）+ 截断不静默 + 豁免边界（write/edit 不吃豁免、禁碰名单优先、提取只读）
  'test-userdata-pin.js', // userData 目录钉死（2026-12-04「开发版接口全缺失/打包版打不开」事故）：开发期与打包版共用 sancho 一个库（钉死不分 isPackaged）+ --user-data-dir 豁免（e2e profile）+ 目录搬迁/复制不许出现（两个活库的根因；曾配套的 mini-chat→sancho 搬迁模块已在公开前删除）


  'test-window-security.js', // 窗口安全基线（隐私批次 12）：webPreferences 四层防线（sandbox:true 显式钉死 + contextIsolation/nodeIntegration/spellcheck）+ preload 只用 electron 桥（沙箱前提）+ 打包版不给 DevTools（DEVTOOLS_ALLOWED 真源在 vm 里求值：打包/开发/显式开关/脏值四向）+ 全文件不许裸 openDevTools
  'test-blob-url.js', // 渲染层取址 displaySrcOfPart 双读 + 主进程反解
  'test-import-blobs.js', // 导入路径先外置再落盘
  'test-blobs-gc.js', // store-doctor blobs-gc：孤儿判定 + 三道护栏（假 userData，不碰真实图库）
  'test-localdata.js', // 本地数据总览与清理：保留期取交集 + 只删自己的文件 + 孤儿护栏（假 userData）
  'test-secrets.js', // 会话正文里的疑似凭证：模式表（含假阳）+ store-doctor 的 scan-secrets（只读且不回显明文）/ redact-secrets（默认 DRY-RUN、--yes 才写）
  'test-store-doctor-trim.js', // store-doctor 的两条截断命令（trim-tools / trim-reasoning）：保留头 N KB + 标记 + 原字节数留档、恰好等于档位的不截（> 才截）、**二次运行幂等**（不重贴标记、不把原字节数改小）、写盘前的备份与改动前逐字节相同、脏数据（数字/null）不被改写、加密库直接拒绝、**本仓库直跑被 ensureClosed 挡住**
  'test-store-doctor-db.js', // store-doctor 真源感知（2026-12「用一会就卡」批次）：db 真源下 report 量的是 store.db 不是旧快照、trim 逐行写真源（快照逐字节不动 + 备份是 .db + 二次幂等）、export 读真源、加密态拒绝、其余写命令明确拒绝不静默白改、source=json 机器语义一字不变
  'test-store-db.js', // SQLite 影子库对账（迁移阶段 1）：影子读回 == store.json 落盘副本（同源 diskPayload，不重算三件套）+ 掩码/临时会话过滤同源 + 锁定态影子一字不动 + **失败隔离**（mirror 抛错/返回 false 都不许把 saveNow 带走）+ 幂等不堆行 + flush 收口重开读回
  'test-store-db-primary.js', // SQLite 切真源（迁移阶段 ②a，未加密 opt-in）：默认不切零行为变化 + 迁移行数校验 + store.json 留快照逐字节不动 + **单行写只动那一行别的行逐字节不动** + 掩码同源 + 临时会话不落 + 结构性操作全量行写 + 回滚切回 JSON + 加密库/锁定态拒绝切 + 迁移幂等
  'test-store-bg-migrate.js', // 启动后台分片迁移（陷阱 82 启动版）：startBackgroundMigration 立即返回不卡开机 + 每片字节预算（含对账跳过的行）+ 搬完对账全平才切真源 + 迁移期间保存（mirror 盖旧值）对账补搬 + flush/init 停表后 JSON 仍是真源重启重搬 + 加密库/重复启动/已切拒绝 + 真库量级单片 ≪ 整库同步
  'test-store-lazy.js', // 阶段④启动只读摘要：懒路准入与元数据来自列 + 占位行形状（msgCount=-1 不编假数）+ getSessionFull 就地填不换对象 + **写侧闸门**（metaOnly/缺 messages 载荷拒收，真行逐字节不动）+ 全量写前 materialize（占位 [] 绝不进库）+ 读不回放弃写 + **未加载行上用户改动不许被吞/清除的提示词不许复活** + 全正文消费方不许拿占位 [] 撒谎 + 老库/密文/v2 回落整库老路 + 一次性回填只动列（payload 逐字节不动）坏行留 0 + JSON 老路零变化 + 端到端重启
  'test-store-quit-flush.js', // 退出 flush 增量化（2026-12「关闭慢」）：无账 noop 全行逐字节不动 + 脏行补写只动那行 + settings 防抖窗口补写 + **setSessions 快路径内容改动不许被吞（回归闸）** + 结构性改动走全量 + JSON 老路零变化 + 占位行不读回不重写 + 空正文覆盖闸 + 端到端重启
  'test-close-guard.js', // 防误关（点 × 先最小化，5s 内再点才真退出）：closeGuardDecision 全分支（e2e/quitting/设置关/双击窗口/脏值）+ 接线（DEFAULTS 默认开 / HTML 开关 / settings-core 读写同口径 / preload 通道 / app.js 提示 / main.js preventDefault+minimize）
  'test-epipe-guard.js', // 断管免疫（2026-12 用户截图 EPIPE 错误框）：stdout/stderr 挂 error 监听、EPIPE/ERR_STREAM_DESTROYED 静默吞、其它错误留痕 stream-log、免疫块早于第一处 console.*
  'test-boot-fail.js', // 启动失败要说话不许白屏（2026-12 崩溃事故防线）：捕获阶段抓脚本加载失败/boot 抛错/异步拒绝 → #boot-fail 横幅（textContent、只画一次、说清数据不受影响）+ markBootOk 后退役 + body 未就绪补画 + 接线（第一个脚本 / HTML 初始 hidden / CSS 兜底）
  'test-reload.js', // 主进程热加载（fresh.js）与「别又写成顶层 require」静态护栏
  'test-title-timeout.js', // 标题生成 10s 超时
  'test-roundlimit.js', // 工具轮次上限解析与封顶
  'test-router.js', // 智能模型路由：任务分类 + 硬约束/打分/粘性 + 判定取证（routeRecord 必须够回放）+ 非对话模型过滤
  'test-pricing.js', // 价目表键规则（pk）：同名模型分接口计价 + 老价目表/老消息的裸键回落
  'test-provider-names.js', // 模型服务显示名规则（2026-12「名称不要给用户自己输了」）：内置服务商规范名（dashscope→阿里云百炼）+ 只认 host 不认路径 + 本机:端口 + 表外显示域名 + 空/无效各有说法 + 撞名 #2 #3（草稿副本按 id 认位置）+ 旧 name 不再参与显示 + 预设表自身一致性
  'test-balance-kind.js', // 「官方余额查不查得了、走哪条路」唯一真源（2026-12 报障「未填写 Base URL ¥14.28」）：DeepSeek/阿里云认得出、其余为空串 + 空壳条目/认不出的服务商不查不记快照 + 点名了就不回落全局（含活跃=空壳与已删 pid 两个洞）+ 两家照旧各走各路 + 老单配置库回落 settings + 「只有一份判定」静态护栏
  'test-price-sync.js', // 同步官方价：定价页解析（rowspan/原价折扣/首档/只北京）+ 只补缺键用户价不动 + 失败要说话 + 看板按钮防连点
  'test-solve-cache-price.js', // 账单反算缓存命中单价（2026-12 qwen4-max 官方不公布 cached_token 价）：反算算术全等 + 命中钳住 + pk 查价 + 窗口过滤 + 无命中/负值/缺价/缺参四条拒填护栏
  'test-autoroute-glue.js', // ⚡ 选型胶水层：sessionOfMessage / decideRouteForAssistant（重试·续写也带模型）+ 取证随 chat:start 下发
  'test-replay-tool.js', // tools/replay-route.js 冒烟：离线回放的退出码契约（0 一致 / 1 可疑 / 2 无记录 / 3 用法错）
  'test-route-audit-tool.js', // tools/route-audit.js 冒烟：标定复算的**只读承诺**（store 逐字节不变）+ 退出码契约 + 四张表真算出来了
  'test-tool-audit-tool.js', // tools/tool-audit.js 冒烟：工具调用审计的只读承诺 + 退出码契约 + 两本账（decision 分格 / 返回结构反推）+ 事实与启发式不串味
  'test-readable-audit-tool.js', // tools/readable-audit.js 冒烟：三条硬约束实测（哨兵串 + 写盘桩 + 变异验桩）+ 判定口径 + 退出码语义
  'test-fix-codemap-lines-tool.js', // tools/fix-codemap-lines.js 冒烟（2026-12 行号退役后）：--strip 删三种行号形状 + 区间/内联引用、styles 散文数字一个字不动（白名单纪律）、版本号/陷阱引用不碰、幂等、--dry 不写盘、默认/--sizes 只重算清单 ~N
  'test-check-codemap-tool.js', // tools/check-codemap.js 冒烟（2026-12 行号退役后）：I 防回流各形状抓得到、符号名绿、styles 散文不误报、G 通道漏记/改名、H 清单漏行、E4 陷阱编号缺号、J 体积闸（索引超限/单行超长抓得到）
  'test-note-tool.js', // tools/note.js 冒烟（2026-12 文档瘦身批次）：`陷阱 N` 只回那一条（到下一编号行为止）、关键词按段取回、--file 限定、无命中 exit 1 不假绿、单段/总预算超限明说不静默截断、--list
  'test-check-e2e-tool.js', // tools/check-e2e.js 冒烟：**判官自己**没被测过 —— 绿要真绿（白名单 0/false 不算红）、红要真红（新假值 / ERR 前缀串 / __e2eFail / 默认报告的键数基线）、别冤枉（传参校验 blobs 24 键不许套 468 基线）、缺文件 exit 2、txt 兜底读法自己承认会少算键
  'test-dist-check-tool.js', // tools/dist-check.js 冒烟：产物 vs 源码三个方向的红（漂/漏打包/幽灵）都点名到文件 + package.json 不冤红 + 真 asar 那条只在构建过时跑
  'test-dist-precache-tool.js', // tools/dist-precache.js 冒烟：缓存键算法**拿 @electron/get 本体当判官**逐 URL 对（升级依赖键一变就红）+ 镜像键≠builder键的根因复现 + findLocalZip 三态 + 离线端到端命中（不联网、不碰真缓存）
  'test-e2e-run-verdict.js', // e2e-run.ps1 的退出码语义（批次 47）：桩掉 electron 与判官，逐条钉 0/1/3/4 —— 绿就是绿、产品红 exit 1、环境红 exit 3 且**重试一次后仍是 3**、只有 txt 时 exit 4 且判官一次都不叫；另钉「引号串全 ASCII」（PS 5.1 按 GBK 读无 BOM 的 .ps1，中文串会吃掉引号）
  'test-verify-commits-tool.js', // tools/verify-commits.js 冒烟：逐个提交验锚点（夹具里故意造一个坏提交 → 必须分成 PASS/FAIL 且非零退出，worktree 收干净）
  'test-stage-hunks-tool.js', // tools/stage-hunks.js 冒烟：按签名精确暂存 hunk（签名不唯一必须拒绝）+ 不变量「索引+全部 hunk == 工作区」
  'test-upload-audit-tool.js', // tools/upload-audit.js 冒烟（上传前审核，用户 2026-12-20 定的规矩）：真 git 夹具钉五道判据的正反两向（-f 塞进 pdf / 源码里的钥匙 shape / 本机真实用户名 / 名字像私人文档 → 红；test/ 夹具区哨兵 → 黄不误伤）+ **历史面**（误提交后删掉再提交照样红；干净 / 普通改名 / 没提交三路不误伤；--revs 只审要推的那个 ref；pre-push 钩子端到端真 push 拦截）+ **不回显明文** + release 模式（二进制只能人工过目 / 别的版本残留 / 说明正文带钥匙 → 红）+ 退出码 0·1·2 + 在真仓库上跑一遍必须绿
];

// 需要 electron 的：走壳，输出落 test/_<name>.log
const ELECTRON_TESTS = [
  'test-store.js', // safeStorage 加密 + store 原子写 + v3 图片外置迁移
  'test-store-db-enc.js', // SQLite ②b：加密库逐会话密文迁移 + 启动读 db + 锁定/回落/开关翻转/回滚（safeStorage 要 app ready）
  'test-sse.js', // SSE 解析 / 超时 / 中止
  'test-protocol-wire.js', // 多协议真路径（2026-12）：anthropic/gemini 方言请求 + __done/__error 接缝 + 工具循环配平 + openai 恒等回归（改协议接线必跑）
];

const only = process.argv.slice(2).filter((a) => !a.startsWith('-')); // 可选：只跑名字里含这些子串的
const want = (name) => !only.length || only.some((s) => name.includes(s));

function electronBin() {
  // 纯 node 进程里 require('electron') 返回可执行文件路径（不是模块导出）
  const p = require('electron');
  return typeof p === 'string' ? p : process.execPath;
}

function cleanEnv() {
  const env = Object.assign({}, process.env);
  // 宿主可能残留 ELECTRON_RUN_AS_NODE=1：会让 electron 退化成纯 node（app undefined），测试全挂
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/* 后台起子进程并收齐输出（2026-12 用户要求「测试调到后台，不必要的时候不弹窗」）。
   病灶：execFileSync 不带 windowsHide —— Windows 上每个测试文件都弹一个控制台黑框，
   全量 69 个入口一路闪；electron 那几个还会往任务栏蹦图标。
   对策：spawn + windowsHide（Windows 映射 CREATE_NO_WINDOW：控制台程序不弹窗；
   electron 那几个本来就不开窗口）。完成判据不变：退出码 + stdout/stderr 原文；
   超时照旧杀**整棵树**（taskkill /T，与 tools.js killProcessTree 同款；
   POSIX 侧 detached 建进程组，杀 -pid）。
   语义对齐 execFileSync：正常回 stdout 字符串；非零退出/超时/起不来抛错，
   e.stdout/e.stderr/e.status/e.signal 与原来同形（runOne 的 catch 不用改）。 */
function runHidden(bin, args, opts) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    /* 输出落盘不走管道（2026-12 实测坑）：detached + pipe 在 Windows 上偶发**孙进程继承句柄**
       —— 子进程退了、管道还开着，'close' 永不来（全量跑两次 exit 0 空输出正是它）。
       改成 stdio 直写临时文件：'exit'（进程本体退出）即完成判据，读文件拿全量输出，
       与 dist-build.js「完成判据看产物侧」同一条纪律。 */
    const os = require('os');
    const tag = 'minichat-test-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
    const outFile = path.join(os.tmpdir(), tag + '.out');
    const errFile = path.join(os.tmpdir(), tag + '.err');
    let outFd, errFd;
    try {
      outFd = fs.openSync(outFile, 'w');
      errFd = fs.openSync(errFile, 'w');
    } catch (e) { reject(e); return; }
    /* Windows 上 detached 会映射 CREATE_NEW_PROCESS_GROUP —— 副作用是子树里 Ctrl+C 被禁用，
       而 spawnSync 的 timeout 杀子进程正是靠 Ctrl+C（实测：detached 后一批工具冒烟测试的
       spawnSync 超时全变 0xC000013A 空输出）。所以 Windows 只用 windowsHide（CREATE_NO_WINDOW，
       控制台程序不弹窗；electron 那几个本来就不开窗口）；detached 只给 POSIX（那边靠它建
       进程组好杀树，且没有 Ctrl+C 副作用）。 */
    const detach = process.platform !== 'win32';
    let child;
    try {
      child = spawn(bin, args, {
        cwd: opts.cwd, env: opts.env, windowsHide: true, detached: detach,
        stdio: ['ignore', outFd, errFd],
      });
    } catch (e) {
      try { fs.closeSync(outFd); fs.closeSync(errFd); } catch {}
      reject(e); return;
    }
    let timedOut = false, settled = false;
    const CAP = opts.maxBuffer || 64 * 1024 * 1024;
    const readOut = () => {
      let out = '', err = '', over = false;
      try {
        const st = fs.statSync(outFile);
        over = st.size > CAP;
        const fd = fs.openSync(outFile, 'r');
        const len = Math.min(st.size, CAP);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, 0);
        fs.closeSync(fd);
        out = buf.toString('utf8');
      } catch {}
      try { err = fs.readFileSync(errFile, 'utf8').slice(0, 64 * 1024); } catch {}
      return { out, err, over };
    };
    const cleanup = () => {
      try { fs.closeSync(outFd); } catch {}
      try { fs.closeSync(errFd); } catch {}
      try { fs.unlinkSync(outFile); } catch {}
      try { fs.unlinkSync(errFile); } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      }
    }, opts.timeout || 10 * 60 * 1000);
    const finish = (code, signal, spawnErr) => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      const { out, err, over } = readOut();
      cleanup();
      if (spawnErr) { spawnErr.stdout = out; spawnErr.stderr = err; reject(spawnErr); return; }
      if (timedOut) { const e = new Error('测试超时，已终止整棵进程树'); e.signal = 'SIGTERM'; e.status = null; e.stdout = out; e.stderr = err; reject(e); return; }
      if (over) { const e = new Error('stdout maxBuffer exceeded'); e.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'; e.stdout = out; e.stderr = err; reject(e); return; }
      if (code !== 0) { const e = new Error('Command failed: ' + bin + ' ' + args.join(' ')); e.status = code; e.signal = signal; e.stdout = out; e.stderr = err; reject(e); return; }
      resolve(out);
    };
    child.on('error', (e) => finish(null, null, e));
    child.on('exit', (code, signal) => finish(code, signal, null));
  });
}

// 纯 node 测试用哪个解释器：正常 `npm test` 下 process.execPath 就是真 node，直接用。
// 但本入口也可能被 Sancho 的 run_tests 工具从 electron 主进程里以 RUN_AS_NODE 起 ——
// 那时 execPath 是 electron.exe，cleanEnv 删掉 RUN_AS_NODE 后内层就变回 GUI electron：
// 断言全绿、进程不退、挂满超时（2026-12 实测）。调用方（tools.js run_tests）会把真 node
// 路径经 npm_node_execpath 传下来 —— 有它且存在就优先用，没有则行为与旧版逐字相同。
function nodeBin() {
  const p = process.env.npm_node_execpath;
  if (p && /\.exe$/i.test(p) && fs.existsSync(p)) return p;
  return process.execPath;
}

async function runOne(file, useElectron) {
  const abs = path.join(testDir, file);
  if (!fs.existsSync(abs)) return { file, pass: false, note: '测试文件不存在' };
  const bin = useElectron ? electronBin() : nodeBin();
  const t0 = Date.now();
  try {
    const out = await runHidden(bin, [abs], {
      cwd: root,
      env: cleanEnv(),
      maxBuffer: 64 * 1024 * 1024,
      timeout: 10 * 60 * 1000,
    });
    return { file, pass: true, ms: Date.now() - t0, out };
  } catch (e) {
    const out = (e.stdout || '') + (e.stderr || '');
    return { file, pass: false, ms: Date.now() - t0, out, err: e.message, status: e.status, signal: e.signal, code: e.code };
  }
}

// 只保留最后几行：跑通时没人看，跑挂时最需要看的就是这几行（断言红行在 stdout 尾部）
function tail(text, n) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  return lines.slice(-n).join('\n');
}

async function main() {
const results = [];
const skipped = [];
// 内部开发文档不随仓库公开（2026-12，见 .gitignore）：公开克隆没有 CODEMAP/HANDOFF，
// 依赖它们的入口明说 SKIP（不假装跑过，也不红 —— 陷阱 53 的形状）。本机文档都在时零变化。
const internalDocs = fs.existsSync(path.join(root, 'CODEMAP.md')) && fs.existsSync(path.join(root, 'HANDOFF.md'));
// test-note-tool 的夹具真源是 docs/notes/（论证档案，2026-12 瘦身批次起与 CODEMAP 同批不入库）
const notesDir = fs.existsSync(path.join(root, 'docs', 'notes'));
const DOC_TESTS = new Set(['test-verify-commits-tool.js', 'test-check-codemap-tool.js', 'test-note-tool.js']); // 夹具真源/判据依赖仓库里的 CODEMAP/HANDOFF/docs/notes
for (const file of NODE_TESTS) {
  if (!want(file)) continue;
  if ((!internalDocs || (file === 'test-note-tool.js' && !notesDir)) && DOC_TESTS.has(file)) { skipped.push(file); continue; }
  results.push(await runOne(file, false));
}
for (const file of ELECTRON_TESTS) {
  if (!want(file)) continue;
  results.push(await runOne(file, true));
}

for (const s of skipped) console.log(`SKIP  ${s}  （内部开发文档不入库，公开克隆属正常）`);
let fail = 0;
for (const r of results) {
  const secs = ((r.ms || 0) / 1000).toFixed(1);
  if (r.pass) {
    console.log(`PASS  ${r.file}  (${secs}s)`);
    // 概要行：测试自己打的 pass=/fail=（便于一眼看到断言条数，不刷屏）
    const summary = tail(r.out, 3).split('\n').filter((l) => /pass=|PASS\b/.test(l)).slice(-1)[0];
    if (summary && summary.length < 160) console.log(`      ${summary.trim()}`);
  } else {
    fail++;
    console.log(`FAIL  ${r.file}  (${secs}s)  ${r.note || r.err || ''}`);
    // 空输出 + 非正常退出码：把 signal/code 也打出来 —— 「Command failed」+ 空日志时，
    // 唯一能区分「断言红」与「进程被杀/崩溃」的就是这两个字段（2026-12 实锤：detached 全量跑
    // 偶发两个入口 0.4s 空输出挂掉，单跑与前台复现全绿，没有这两个字段根本无从查起）
    if (!String(r.out || '').trim()) {
      console.log(`      （无输出：status=${r.status} signal=${r.signal || '-'} code=${r.code || '-'} —— 进程没跑完就被终止/崩溃，不是断言红）`);
    }
    // 全量输出落盘（`_*` 被 .gitignore 忽略），控制台打尾部
    const logPath = path.join(testDir, '_' + r.file.replace(/\.js$/, '') + '.log');
    try { fs.writeFileSync(logPath, r.out || '', 'utf8'); } catch {}
    console.log('      ---- 输出尾部（全量见 ' + path.relative(root, logPath) + '）----');
    console.log(tail(r.out, 25).split('\n').map((l) => '      ' + l).join('\n'));
  }
}

// 过滤子串一个入口都没命中 → 这不是「全绿」，是**什么都没跑**。
// 实测（2026-09-19 批次 20）：`node tools/run-tests.js <拼错的子串>` 会打印 `TOTAL pass=0 fail=0 (0 个入口)`
// 并 exit 0 —— 与「全员通过」长得一模一样；我自己的一次 `npm test` 读数就是这么来的（调用层往 argv 里
// 带了东西，被 only 过滤吃掉），差一点把「什么都没跑」读成「全绿」（陷阱 53 的同一个形状）。
// 所以这里把它变成响亮的红：宁可让人去看一眼子串拼对没有，也不给出一份 0/0 的漂亮总数。
if (only.length && !results.length) {
  console.error(`NO-ENTRY-MATCHED: ${JSON.stringify(only)} 没有匹配到任何入口（这是拼错了，不是「全绿」）`);
  console.error('（可用入口见本文件顶部的 NODE_TESTS / ELECTRON_TESTS 两张表）');
  process.exitCode = 2;
} else {
  console.log('');
  console.log(`TOTAL pass=${results.length - fail} fail=${fail} (${results.length} 个入口${skipped.length ? `，另 SKIP ${skipped.length} 个` : ''})`);
  if (fail) console.error(`TOTAL pass=${results.length - fail} fail=${fail}`); // 陷阱 19：退出码非 0 时有的运行器只回显 stderr
  process.exitCode = fail ? 1 : 0;
}
}

main().catch((e) => {
  console.error('run-tests 自身出错：' + (e && e.stack || e));
  process.exitCode = 1;
});
