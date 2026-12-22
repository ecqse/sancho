// store.js — 设置与会话的本地持久化：userData/store.json 单文件
// 原子写（tmp + rename）+ 防抖保存 + 退出前 flush；文件损坏时改名 .bak 而非删除
//
// v4 形状追加（隐私批次 6）：会话历史可选加密 —— 开启后磁盘上是 `sessionsEnc: 'enc:v1:…'` + `sessions: []`，
// 内存里仍是明文数组（渲染层、路由、记账都不用改）。这是**可选**开关（默认关），且解不开时进只读锁定态、
// **绝不回落成空数组**（回落 + 下一次 saveNow 就等于把用户的历史写没了）。
//
// v3（作业 3）：图片外置。老库里图片是 content[i].image_url.url 里的 base64，单文件每次全量重写
// → 这里把 base64 搬进 userData/blobs/（见 blobs.js），消息里只留 blobRef。启动时（init）同步迁移，
// 迁移期间「磁盘只有两种状态」：完整老格式 或 完整新格式（写新文件 + rename，绝不原地改）。
const fs = require('fs');
const path = require('path');
const blobs = require('./blobs');
const priceBook = require('../shared/pricing'); // 价目表键规则（pk）的唯一真源，见 getUsageStats
const balanceKind = require('../shared/balance-kind'); // 谁能查官方余额的唯一真源（余额快照留谁，见 pruneBalanceSnapshots）
const secrets = require('./secrets'); // 写库掩码（隐私批次 10）用的模式表：与 store-doctor 的两个命令共用一份
const storeDb = require('./store-db'); // SQLite 影子库（迁移阶段 1）：saveNow 成功后镜像同一份 diskPayload，失败不影响主路径
const streamLog = require('./stream-log'); // 落盘耗时取证（陷阱 82 判据①：一次保存要多久必须先量）：非 electron / 打包版下静默

const SCHEMA_VERSION = 3;          // 顶层 version：2 = 图片内嵌 base64；3 = 图片外置（blobRef）
const BACKUP_SUFFIX = '.bak-pre-blobs'; // 迁移前的老格式副本（只留一份，见 migrateImages）

/* ---------------- 密钥落盘加密 ----------------
   只在「写盘那一刻」把密钥加密；内存里始终是明文，所以渲染层读写、余额查询、请求注入都不用改。
   优先用系统钥匙串：Windows = DPAPI（当前用户绑定，换用户/换机器都解不开）。macOS 走 Keychain。
   系统不支持（精简 Linux 无 keyring、DPAPI 异常）时自动回落明文，并由 isSecure() 告知界面显示警示。
   密文带 'enc:v1:' 前缀：解密时据此区分「已加密」与「历史明文」，实现无感迁移（旧库照样能读）。 */
const ENC_PREFIX = 'enc:v1:';
let safeStorage = null;
try { ({ safeStorage } = require('electron')); } catch { safeStorage = null; }
let cryptoReady = false;

// 惰性判定并缓存：store.init 在 app ready 之后才调，但单测可能在 ready 前加载本模块，
// 所以「不可用」不锁死，下次调用再试一次。
function encryptionAvailable() {
  if (cryptoReady) return true;
  try {
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()) {
      cryptoReady = true;
      return true;
    }
  } catch {}
  return false;
}

function encryptSecret(v) {
  if (typeof v !== 'string' || !v) return '';
  if (v.startsWith(ENC_PREFIX)) return v; // 已是密文，避免二次加密
  if (!encryptionAvailable()) return v; // 回落明文
  try { return ENC_PREFIX + safeStorage.encryptString(v).toString('base64'); } catch { return v; }
}

function decryptSecret(v) {
  if (typeof v !== 'string' || !v) return '';
  if (!v.startsWith(ENC_PREFIX)) return v; // 历史明文：原样读，下次落盘自动加密
  if (!encryptionAvailable()) return ''; // 有密文却解不开（换机/换用户）：当作未配置，不要把密文当 key 发出去
  try { return safeStorage.decryptString(Buffer.from(v.slice(ENC_PREFIX.length), 'base64')); } catch { return ''; }
}

/* ---------------- 明文保存闸门（隐私批次 4） ----------------
   系统加密不可用时（精简 Linux 无 keyring、DPAPI 异常），encryptSecret 会**静默**把密钥原文写进
   store.json —— 旧实现只在设置页底栏留一行小字。现在反过来：默认拒绝保存，除非用户在设置里显式勾选
   settings.allowPlaintextKeys（界面写明「不推荐」）。
   判据是「这次要落盘的这份 settings 里到底有没有真密钥」：只改主题、只动价目表的保存一律照常，
   不会被这条闸门误伤；有密钥又没有用户明确同意 → 拒绝，并把出路写进 error（渲染层直接显示）。 */
function hasAnySecret(s) {
  if (!s) return false;
  const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
  if (nonEmpty(s.apiKey) || nonEmpty(s.aliyunAkSecret)) return true;
  return Array.isArray(s.providers) && s.providers.some((p) => p && nonEmpty(p.apiKey));
}

// 纯判定（不看全局状态、不碰系统接口）：要摆出「加密不可用」那个分支只能靠它 ——
// 真去 mock safeStorage 走不通：本模块的加密可用性判定结果是**缓存**的（cryptoReady 一旦为真就不再复查）。
function plaintextRefusal(hasSecrets, allowPlaintext, secure) {
  if (secure || allowPlaintext || !hasSecrets) return '';
  return '系统加密不可用（Windows DPAPI / macOS Keychain 都取不到），已拒绝保存：'
    + 'API Key 会以明文写进 store.json。可在「高级设置」里勾选「允许明文保存（不推荐）」后重试。';
}

// 唯一入口：settings:save（ipc.js）在写盘前调它。放这里而不是塞进 saveNow —— 退出路径上的 flush
// 不该抛异常（防抖窗口里的数据比一次保存失败重要）。
function checkSecretsStorable(patch) {
  const allow = (patch && typeof patch.allowPlaintextKeys === 'boolean')
    ? patch.allowPlaintextKeys                                  // 本次带着明确选择（勾选/取消）
    : !!(state && state.settings && state.settings.allowPlaintextKeys); // 增量补丁（如只改 provider）沿用已存的
  const err = plaintextRefusal(hasAnySecret(patch), allow, encryptionAvailable());
  return err ? { ok: false, error: err } : { ok: true };
}

/* ---------------- 会话历史落盘加密（隐私批次 6，可选、默认关） ----------------
   与上面那三个密钥字段同一套钥匙（safeStorage：Windows DPAPI / macOS Keychain），但语义要重得多：
   密钥解不开只是「要重填一次」，**历史解不开是用户攒了很久的东西**。所以这里比密钥多两道保险：
     ① 解不开时进「锁定」态（`sessionsLocked`）：不回落空数组、不落盘、把原因告诉界面；
     ② 落盘失败（加密抛错）时 saveNow 返回 false 并记 lastSaveError ——**绝不静默回落明文**（那等于悄悄降级）。
   锁定态下磁盘上那份密文一字不动（磁盘 payload 也会把原始密文原样放回去，双保险）。 */
let sessionsLocked = false; // 有密文但解不开：只读「锁定」态
let lockedReason = '';
let lockedCipher = ''; // 解不开的那份原始密文（锁定态下原样写回，不猜内容）
let lastSaveError = ''; // 最近一次 saveNow 失败原因（get-state 下发给界面）
// 最近一次落盘掩掉了多少处（隐私批次 10）。不写进 store（会被 saveNow 带脏）：只当诊断读数用，
// 也是「开关有出口」的那一半 —— 测试与将来的界面照它说话，不必去扫盘重新数一遍。
let lastMask = { total: 0, byKind: {} };
/* 最近一次落盘的耗时账（陷阱 82 判据①：「一次保存要多久」必须先量，再和「多久发生一次」摆在一起）。
   **不写进 store**（会被下一次 saveNow 带脏），只当诊断读数 + streams.log 一行。
   为什么连 mirrorMs 也单列：影子镜像与 JSON 是**两份**全量写，只报总时长会把「谁贵」这件事糊掉。 */
let lastSave = { ms: 0, bytes: 0, mirrorMs: 0, at: null, mode: '' };

// 纯判定：要摆出「加密不可用」那一格只能靠它（理由同 plaintextRefusal：cryptoReady 是缓存的，mock 不回来）
function sessionsEncryptRefusal(on, secure) {
  if (!on || secure) return '';
  return '系统加密不可用（Windows DPAPI / macOS Keychain 都取不到），无法开启「加密会话历史」：'
    + '开了也只会把历史写成明文，那比不开更危险（用户以为已经加密）。请先修好系统钥匙串再试。';
}
function checkSessionsEncryptable(patch) {
  const on = (patch && typeof patch.encryptSessions === 'boolean')
    ? patch.encryptSessions
    : !!(state && state.settings && state.settings.encryptSessions);
  const err = sessionsEncryptRefusal(on, encryptionAvailable());
  return err ? { ok: false, error: err } : { ok: true };
}

// 密文 → 会话数组。**不返回空数组冒充成功**：三种失败各有各的说法（界面要照着说话）
function decryptSessions(v) {
  const s = String(v == null ? '' : v);
  if (!s.startsWith(ENC_PREFIX)) return { ok: false, error: '会话密文格式不认识（缺少 enc:v1: 前缀）' };
  if (!encryptionAvailable()) return { ok: false, error: '系统加密不可用（DPAPI / Keychain 取不到）' };
  let text = '';
  try { text = safeStorage.decryptString(Buffer.from(s.slice(ENC_PREFIX.length), 'base64')); }
  catch (e) { return { ok: false, error: '解密失败（换了用户/换了机器/钥匙串被重置都会这样）：' + errText(e) }; }
  try {
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) return { ok: false, error: '解密出来的内容不是会话数组' };
    return { ok: true, sessions: arr };
  } catch (e) { return { ok: false, error: '解密出来的内容不是 JSON：' + errText(e) }; }
}

function encryptSessionsForDisk(sessions) {
  if (!encryptionAvailable()) return { ok: false, error: '系统加密不可用，会话无法加密落盘' };
  try {
    const text = JSON.stringify(Array.isArray(sessions) ? sessions : []);
    return { ok: true, value: ENC_PREFIX + safeStorage.encryptString(text).toString('base64') };
  } catch (e) { return { ok: false, error: '会话加密失败：' + errText(e) }; }
}

// 价格单位：元 / 百万 tokens（输入/输出）；note = 优点注解，填了注解的模型进入精选模型列表。
// 2026-12 瘦身（用户「不要列那么多我根本不用的模型价格，有什么意义」）：内置表只留
// **千问 + DeepSeek 两家的常用档**（用户实际在用的两条线）。gpt/claude/gemini/glm/moonshot/kimi
// 整批退役 —— 那些价是拍脑袋的人民币折算，用户根本不用，列在看板上只是噪音。
// 老库快照里已存在的键**不主动删**（那是用户账本的一部分，删键=毁账）；只是不再内置补齐。
// 千问新模型不往这张表里加 —— 走「同步官方价」（price-sync，只补缺键）；DeepSeek 官方价变动改这里。
const DEFAULT_PRICING = {
  /* 缓存命中价 1.5 来自官方定价页（2026-12-21 用户截图：输入 12 / 输入(缓存命中) 1.5 / 输出 36）。
     与 qwen4-max 同一条理由：长对话输入大头是命中，不列就按 12 全价计、虚高近八倍。 */
  'qwen3.8-max': { input: 12, cacheInput: 1.5, output: 36, currency: 'CNY', note: '综合推理最强，复杂任务与长链思考；官方 12/1.5/36（入未命中/入命中/出）' },
  'qwen-plus': { input: 2, output: 6, currency: 'CNY', note: '均衡性价比，日常通用' },
  'qwen-flash': { input: 0, output: 0, currency: 'CNY', note: '响应极快近乎免费，简单问答' },
  /* DeepSeek 官方价订正（2026-12 计量面板重做第二刀，用户「一样的卡和废」的「废」）：
     旧值 1/2、2/8 是拍的 —— 官方价目（api-docs.deepseek.com/quick_start/pricing，元/百万 tokens）
     两个模型同价：输入缓存命中 0.2 / 未命中 2 / 输出 3。缓存命中价必须单列：agent 长对话的
     输入大头是命中（约为未命中 1/10），全按未命中计费用直接虚高几倍 —— 那数就没有参考价值。
     cacheInput 只对**带缓存计数的新消息**生效（usage.cache_prompt_tokens，chat-service 记）；
     老消息没这个字段，仍按 input 全价计（估高不估低，看板标签明说）。 */
  'deepseek-chat': { input: 2, cacheInput: 0.2, output: 3, currency: 'CNY', note: 'DeepSeek V3，官方 2/0.2/3（入未命中/入命中/出）' },
  'deepseek-reasoner': { input: 2, cacheInput: 0.2, output: 3, currency: 'CNY', note: 'DeepSeek R1，官方与 V3 同价 2/0.2/3' },
  /* 2026-12 补：用户主力模型 deepseek-flash（DeepSeek-V4.1-Flash-1214）不在表里 → 那条线
     523 次请求全记 0 元（价目表缺价，费用账本失真，优化效果无法归因）。
     官方价分时段（api-docs.deepseek.com/zh-cn/quick_start/pricing，元/百万 tokens）：
     高峰（北京时间工作日 9:00-12:00、14:00-18:00，不含法定节假日）入未命中 2 / 入命中 0.04 / 出 8；
     空闲时段一律半价（1 / 0.02 / 4）。口径与 deepseek-chat 同一条：**取高峰价**（估高不估低 ——
     写空闲价会低估；程序不感知请求时刻，不能按时段选价）。缓存命中价必须单列（同 deepseek-chat 的
     理由：长对话输入大头是命中，全按未命中计费用虚高）。注意别与阿里云百炼部署的同系列混：
     百炼 deepseek-v4.1-flash 是 2/8 且无缓存折扣，走 api.deepseek.com 才是这份价。 */
  'deepseek-flash': { input: 2, cacheInput: 0.04, output: 8, currency: 'CNY', note: 'DeepSeek V4.1-Flash，高峰 2/0.04/8（入未命中/入命中/出）；空闲时段半价 1/0.02/4' },
  'qwen3.8-max-prime': { input: 24, output: 72, currency: 'CNY', note: '' },
  'qwen3.7-max': { input: 12, output: 36, currency: 'CNY', note: '' },
  'qwen-turbo': { input: 0.3, output: 0.6, currency: 'CNY', note: '' },
  /* 2026-12 补：用户主力模型不在表里 → 看板整片「未配价」。单价取自阿里云百炼官方定价页
     （help.aliyun.com/zh/model-studio/model-pricing，华北2北京，元/百万 tokens）。
     口径：取**原价首档**（阶梯计价按 ≤256K/≤1M 首档；限时折扣/Batch 半价/缓存折扣不掺——
     折扣会过期，写死折扣价过期后就是错账；估高不估低，note 里说清）。
     qwen4-plus / qwen4-flash 官方页查无此 ID（疑似接口别名），不编价，留给用户自配。 */
  /* 缓存命中价 0.5 来自模型广场卡片页（2026-12-21 用户截图：输入(缓存命中) 0.5、显式缓存命中同价；
     列表页同步解析器不采缓存列，这格只能手填/订正）。长对话输入大头是命中，不列就虚高近十倍。 */
  'qwen4-max': { input: 10, cacheInput: 0.5, output: 30, currency: 'CNY', note: '千问4旗舰，官方 10/0.5/30（入未命中/入命中/出；≤1M 档）' },
  'qwen3.7-plus': { input: 2, output: 8, currency: 'CNY', note: '官方原价 2/8（≤256K 档，思考/非思考同价；现有限时8折未计）' },
  'qwen3.6-plus': { input: 2, output: 12, currency: 'CNY', note: '官方 2/12（≤256K 档，超档 8/48）' },
  'qwen3.8-27b': { input: 3, output: 12, currency: 'CNY', note: '开源 27B，官方 3/12（≤1M 档）' },
  'qwen3.5-omni-plus': { input: 7, output: 40, currency: 'CNY', note: '全模态：按文本/图/视频入 7、多模态文本出 40 计；音频另价（入53/出213）未计' },
};

/* 内置价目表增量补齐（2026-12「为什么没有价格」）：老用户的 settings.pricing 是**存过的快照**，
   加载时整表覆盖默认值 —— 只往 DEFAULT_PRICING 加新键，老库永远看不到（新装机才有）。
   两条加载路（db 真源 / JSON）合并 settings 后都要调它：只补**表里没有的键**，
   用户改过价的键一概不动（改过的价是用户的账，不许被内置价冲掉）。
   语义边界：用户「删掉内置键」与「老快照没有该键」在数据上分不开，删了下次加载还会补回来 ——
   所以内置键的语义是**删不掉、只能改价**；不想计价把两栏改 0（0 是合法价，显示 ¥0.00）。 */
/* 旧内置错价的一次性订正（2026-12）：deepseek 两键的旧内置值（1/2、2/8）是拍的，官方是 2/0.2/3。
   只认「与旧内置逐字段全等」的快照值 —— 用户改过任何一个字段都不动（改过的价是用户的账）。
   订正后与 DEFAULT_PRICING 不再全等 → 天然幂等，不需要迁移标记。 */
const LEGACY_BUILTIN_PRICING = {
  'deepseek-chat': { input: 1, output: 2, currency: 'CNY', note: 'DeepSeek V3，代码与中文写作高性价比' },
  'deepseek-reasoner': { input: 2, output: 8, currency: 'CNY', note: 'DeepSeek R1，深度推理' },
  /* qwen4-max 旧内置缺缓存命中价（官方 0.5，模型广场卡片页 2026-12-21）：与旧内置逐字段全等的
     快照一次性订正成 10/0.5/30；用户改过任何字段（含 note）都不动。订正后不再全等 → 幂等。 */
  'qwen4-max': { input: 10, output: 30, currency: 'CNY', note: '千问4旗舰，官方 10/30（≤1M 档）' },
};
/* qwen3.8-max 旧快照缺缓存命中价（官方 1.5，定价页 2026-12-21 用户截图）：老内置/早期快照是
   12/36 且 note 空。与旧形状逐字段全等才订正；用户改过任何字段都不动。订正后不再全等 → 幂等。 */
LEGACY_BUILTIN_PRICING['qwen3.8-max'] = { input: 12, output: 36, currency: 'CNY', note: '' };
function samePriceEntry(a, b) {
  return !!a && typeof a === 'object' && a.input === b.input && a.output === b.output
    && (a.currency || 'CNY') === b.currency && (a.note || '') === b.note && a.cacheInput == null;
}
function fillBuiltinPricing(settings) {
  const table = settings && settings.pricing;
  if (!table || typeof table !== 'object') return; // 没表不造表（pricing 缺字段走 DEFAULTS 整表）
  for (const key of Object.keys(DEFAULT_PRICING)) {
    if (!Object.prototype.hasOwnProperty.call(table, key)) { table[key] = { ...DEFAULT_PRICING[key] }; continue; }
    const legacy = LEGACY_BUILTIN_PRICING[key];
    if (legacy && samePriceEntry(table[key], legacy)) table[key] = { ...DEFAULT_PRICING[key] };
  }
}

const DEFAULTS = {
  version: SCHEMA_VERSION,
  settings: {
    activeProviderId: '',
    providers: [],
    model: '',
    temperature: null,
    // 防重复罚项（2026-10-26）：默认 null = 不发。曾经在 chat-service 里硬编码 0.6/0.6 无条件发，
    // 代价是「重复惩罚退化」：模型躲重复 → 表格/分隔行/代码块被挤成符号垃圾。见 chat-service 注释。
    frequencyPenalty: null,
    presencePenalty: null,
    systemPrompt: '',
    aliyunAkId: '',
    aliyunAkSecret: '',
    workspace: '',
    // 文档目录（2026-12 方案 B，用户拍板）：用户明确指定的一个目录，**只有这里面的**
    // OOXML（docx/xlsx/pptx 及宏/模板变体）允许 read_file / search_text 提取正文读
    // （提取器 src/main/doc-extract.js，判定豁免 doctype-guard.docDirExempt）。
    // 默认空 = 不启用，升级后行为逐字不变。刻意收窄：
    //   · 只放读，write/edit/命令/脚本不吃豁免（按文本写 docx 仍是写坏文件）；
    //   · pdf / 老格式 doc/xls / WPS 专有格式 / 图片 / 软件本体照旧全拦；
    //   · 禁碰名单优先级更高（用户点名不许碰的位置，文档目录救不了）。
    // 它同时是**第二个可访问根**（rootsOf，与工作目录同权）。原来的「资料目录」2026-12 已取消 ——
    // 两个根同权时那份设置是多出来的：Office/PDF 的读豁免只有这里认，普通文件这里一样能读写。
    docDir: '',
    // 禁碰名单（2026-12，用户拍板「不想让它碰的不要碰，哪怕是读」）：用户点名不许工具碰的位置。
    // 与敏感表（shared/sensitive.js）刻意分开：那份是「看起来像钥匙」的形态启发式（读降级确认）；
    // 这份是用户的明确意志 —— 命中一律硬拒（读/写/列/搜/命令/脚本），**没有任何豁免通道**，
    // 解除只有用户自己来设置里删规则这一条路。判定真源 src/shared/denylist.js（前缀+分隔符边界）。
    // 默认空 = 不启用，升级后行为逐字不变。相对路径按工作目录解析。
    denyPaths: [],
    // 系统加密（DPAPI / Keychain）不可用时，是否允许把密钥**明文**写进 store.json。
    // 默认 false：宁可这次保存失败并说明，也不静默把 API Key 摊在磁盘上（隐私批次 4）。
    allowPlaintextKeys: false,
    hideFromScreenShare: false, // 屏幕共享遮挡（隐私批次 8）：默认关（Windows 下连用户自己的截图一起挡）
    debugMode: false,
    // 调试日志截断上限（隐私批次 2）：调试 JSON 是「第二个明文库」，请求体里 write_file 的整份文件内容
    // 会随 tool_calls.arguments 原样落进去。这两项就是它的闸门；0 = 不截断（用户显式选择，不推荐）。
    debugTextLimit: 200,       // 单段正文（字符串 content / 数组里的 text part / tool_calls.arguments）最多留多少字
    debugResponseLimit: 8000,  // 响应原文那一格最多留多少字（实测口径见 chat-service 的 DEBUG_RESPONSE_MAX）
    // 调试日志的保留期**没有独立旋钮**（2026-12 用户拍板：「能合并成一个吗，不然每次找要找 2 个地方」）：
    // 它跟工具输出副本、明文备份一样，只由下面那个 `retention` 档位管（默认 forever = 永久）。

    // 老字段 debugKeepFiles / debugKeepDays 已停用：DEFAULTS 不再兜、界面不再读写、主进程不再读 ——
    // 老库里存着的 20/7 从此是死字段，**不需要迁移**就等效永久（这正是合并的附带好处）。
    // 自动总结标题（隐私批次 7）：首轮回答后主进程会**额外发一次请求**（最后一条用户消息 400 字 + 回答 400 字）
    // 生成 20 字标题。默认保持现状（开），但用户现在能在设置里关掉；关掉后那次隐藏请求不再发出。
    autoSummarizeTitle: true,
    // 会话历史落盘加密（隐私批次 6）：默认 false —— 它改变的是「换用户/换机器就打不开历史」这件事，
    // 属于用户要自己拍板的取舍（密钥已经是这个语义，但历史是用户真正舍不得丢的东西）。
    // 开关只影响**落盘副本**：内存里始终是明文数组，渲染层/路由/记账一个字都不用改。
    encryptSessions: false,
    // 写库掩码（隐私批次 10）：会话正文里「像 API Key 的串」在**落盘那一刻**换成 «redacted:<kind>»。
    // 默认 **true** —— 与上一项相反，这里的默认值是「保护」：凭证一旦落盘，就进了备份、进了同步盘、
    // 进了任何能读这个文件的东西，而用户根本看不见它（本仓就是这么攒下 30 余处真钥匙的）。
    // 代价只有一条：**重启后**模型读到的历史是占位符、窗口里那段文字也显示成占位符（当轮照旧是明文）。
    // 要明文回磁盘得显式关掉；判据用 `!== false`，缺字段当开（老库里没这个字段）。
    maskSecretsOnSave: true,
    // 工具输出进会话那一刻掩（隐私批次 11）：工具输出（命令 stdout、读到的文件正文…）是凭证最常
    // 进来的地方 —— 本仓那把真 key 就是这么进的库。默认 **true**：掩在这里，同一条串既不会进
    // 内存历史、也不会随下一轮请求出网（写库掩码只管磁盘，这两条它挡不住，包括用户换了服务商之后）。
    // 代价与写库掩码同一个：模型看到的是 «redacted:kind»；它若把这份内容写回文件，tools.js 会
    // **拒绝写**并说明（否则等于让模型用占位符把真实凭证抹掉）。要看原文就让用户显式关掉这一项。
    // 只掩**工具输出**，不掩用户自己打的字 —— 后者是用户的选择（「帮我把这把钥匙写进配置」），
    // 掩掉它会把一个正当用法变成不可能。
    maskSecretsInToolOutput: true,
    attentionFlash: true, // 需你点击或回答完成时闪任务栏图标（仅窗口在后台时闪）
    // 防误关（2026-12-01）：点 × 默认最小化到任务栏而不是退出，5 秒内再点一次 × 才真关。
    // 默认 **true** —— 用户原话「经常不小心关闭了」，默认值站在「保护」那侧（同 maskSecretsOnSave）；
    // 判据 `!== false`，老库缺字段当开。关掉即恢复旧行为（点 × 直接退出）。
    closeGuard: true,
    maxToolRounds: 48, // 工具调用轮次上限；长施工链（改多个文件+跑测试）常超 16，故给足并允许在设置里调
    contextWindow: null, // 上下文窗口 override（tokens）；null = 按 provider×model 自动判断（见 renderer contextWindowFor）
    // ⚡ autoRoute 已退役（2026-12 用户拍板「没一次用过」→ 换成会话模式选择器 sess.mode）。
    // 新库不再落 autoRoute；老库已有的原样留着（不主动删用户数据），只是没有消费方了。
    pricing: DEFAULT_PRICING,
    theme: 'light', // 'light' | 'dark' | 'system'（跟随系统）—— 批次 17
    // 启动落点（批次 17）：'new' = 打开软件落在新对话主页；'last' = 回到上次那个对话
    startupMode: 'new',

    // 权限清单（清单第 11 条）：只存用户**关掉**的那几项 —— 显式 false 才算关，缺字段一律当开
    // （老库里没有这个字段，升级时读不到就关掉用户已有的能力，比不做这个功能更糟）。
    // 名字/说明/判定全在 src/main/permissions.js（一份真源），这里不重复，也不做校验 ——
    // 写入口只有 app:set-permission（它会先过一遍 permissions.has）。
    permissions: {},

    // 保存期限（清单第 5 条）：'forever' | '1y' | '1m' | '7d'。
    // **默认永久** —— 期限一旦落到用户自己的对话上就不可恢复，默认值不能替用户删任何东西；
    // 档位与分界线在 src/main/retention.js（一份真源），落盘的删除在 localdata.pruneCopies。
    retention: 'forever',
    // 对话历史是否也交给这个期限（默认关）。副本（调试日志/运行日志/明文备份）与对话不是一回事：
    // 前者是同一份内容的第二份、用户不点开就永远看不见，后者是用户自己的东西 —— 所以要单独点头。
    retentionSessions: false,
    // baseUrl/apiKey 保留用于旧格式迁移，新格式用 providers
    baseUrl: '',
    apiKey: '',
  },
  sessions: [],
};

let filePath = null;
let state = null;
let timer = null;
let diskVersion = null; // 磁盘那份 store.json 的 version（迁移判定：< SCHEMA_VERSION 才迁）
// 阶段 ②a：SQLite 是否为真源（opt-in，默认 false = 仍走 store.json，零行为变化）。
// 只有「未加密 + 显式开 dbPrimary」才切；加密库一律不切（整数组一份密文与单行写互斥，留作 ②b）。
let dbPrimary = false;
/* 「这次防抖落盘只是设置变了」标记：setSettings 置 true，任何会话写入口（setSessions/upsertSession）
   置 false —— 防抖窗口里设置+会话一起变时自然回落全量路径，不会漏写会话。
   saveNow 消费它：db 真源 + 未加密 → 只写 settings 行（3ms），不整库重写（切主题卡 4.7s 的根治）。
   直接调 saveNow()（flush/结构性操作）不带这个标记 = 照旧全量，语义不变。 */
let settingsOnlySave = false;
/* ---------------- 退出 flush 增量化（2026-12「关闭慢」） ----------------
   before-quit 的 flush 原走 saveNow 全量：materializeAll 把懒路占位行**全部**从 db 读回 +
   整库 clone/掩码/stringify + importAll DELETE 全部行重插 —— 启动省下的读回成本在退出这一刻
   一次性全还回去（真库全量写实测 5–11s，用户看到「点了退出进程还挂着」）。
   db 真源 + 未加密下，热路径全是单行写（save-one → saveSessionRow 当场落盘），盘上未动过的行
   本来就是对的。所以这里给每个写入口记一笔「落盘状态」：
   · dirtyRows：改过但**还没成功落盘**的行（save-one 失败 / JSON 老路防抖窗口内）；
   · pendingFull：结构性改动（setSessions 行集合变了 / 加密开关翻转）→ flush 必须走全量老路；
   · settingsDirty：setSettings 后防抖窗口内的设置改动。
   flush 只补这三类；占位行（metaOnly）**不读回不重写**（盘上字节原样）。
   任何一步失败 → 回落 saveNow 全量（宁可慢，不可漏）。加密库 / JSON 老路 / 锁定态零行为变化。 */
const dirtyRows = new Set();
let pendingFull = false;
let settingsDirty = false;
/* ---------------- 阶段④：启动只读摘要（2026-12-01，「开启慢」的 storeInit 那半截） ----------------
   db 真源 + 未加密 + v3（图片已外置）时，loadFromDb 只读行元数据（readRowMeta：id/ord/length），
   **不拉 136MB payload、不逐行 JSON.parse** —— 真库 storeInit 从 ~2s 降到几十 ms。
   内存里的会话行是**占位**（messages: []，loaded:false，metaOnly:true），正文由 getSessionFull(id)
   点名取（渲染层 ensureLoaded → app:session-load，阶段③那条通道原样复用）。
   纪律（这一刀最大的坑 = 拿占位 [] 写盘把历史写没，所以**先立闸后开闸**）：
   · 占位行**绝不许落盘**：diskPayload / migrateToDb / migrateSlice 见 metaOnly 一律先
     materializeSession（从 db 读回真行、就地填回真源对象）再走原路；读不回就抛/放弃这次写；
   · upsertSession 收到 metaOnly 载荷（渲染层占位行漏过闸）→ 拒收 + lastSaveError，绝不写；
   · 加密库（encMode=per-session）不走懒路：解不开要进锁定态，必须逐行验（老路原样）；
   · 图片没外置的老库（storeVersion<3）不走懒路：migrateImages 要扫全部正文（老路原样）；
   · JSON 老路（source!=db）不走懒路：快照整读，语义一字不变；
   · 要读**全部正文**的消费方（搜索/用量/总览/孤儿清点/对账）经 sessionsFull() 取：
     有占位行才逐行 materialize，没有就原样返回（零开销）—— 绝不拿占位 [] 冒充「没有内容」。 */
let lazyRows = false; // 本次 load 是否走了「只读摘要」（init 归零；materialize 判据之一）
// 迁移状态给界面用（黄色提示条）：**不写进 store**（会被 saveNow 带脏），只走 getMigrationStatus()
let migration = { ok: true, migrated: false, reason: '', count: 0, chars: 0, bytes: 0, ms: 0, migratedAt: null, from: null, to: SCHEMA_VERSION };

function errText(e) {
  return e && e.message ? e.message : String(e);
}

function init(userDataDir) {
  filePath = path.join(userDataDir, 'store.json');
  blobs.init(userDataDir); // 图片外置根目录 = <userData>/blobs
  // 每次 init 都先把「锁定 / 上次保存失败」清干净：这几个标记说的是「刚才那份库」的状态，
  // 而 load() 有两条提前返回的路径（全新库 / 损坏库）根本走不到重置点 —— 不清的话会把上一份库
  // 解不开的标记带到下一份上，让应用在一切都正常时永久拒绝落盘（test-store [19] 抓到的真 bug）。
  sessionsLocked = false;
  lockedReason = '';
  lockedCipher = '';
  lastSaveError = '';
  settingsOnlySave = false; // 设置-only 标记同理：属于「刚才那份库」的待办，换库归零
  invalidateUsageCache(); // 用量聚合同理：属于「刚才那份库」，换库归零
  dirtyRows.clear(); pendingFull = false; settingsDirty = false; // 退出增量账同理：属于「刚才那份库」
  lazyRows = false; // 阶段④：懒加载标记属于「这份库」，换库归零（loadFromDb 走懒路时再置真）
  dbPrimary = false; // 真源标记属于「这份库」，换库必须归零（否则上一份库的 dbPrimary 会带进新库）
  cancelBackgroundMigration(); // 后台迁移的账也属于「刚才那份库」：换库/退出前必须停表（否则定时器往新库搬旧账）
  cancelMetaBackfill(); // 阶段④：元数据回填同理（属于「这份库」的待办）
  lastSave = { ms: 0, bytes: 0, mirrorMs: 0, at: null, mode: '' }; // 耗时账同理：属于「刚才那份库」
  storeDb.open(userDataDir); // 开库提前到 load 之前：②b 启动读 db 需要句柄；失败只记诊断不阻断（load 回落 JSON）
  state = load();
  migrateImages(); // 在 ipc.register / createWindow 之前跑完 → 与渲染层保存天然串行（见 main.js）
  migrateStudyMode(); // 学习功能退役：老库 mode:'study' 摘标降级（提示词逐字保留），同上串行
  pruneBalanceSnapshots(); // 孤儿余额快照开库即摘并落盘（删接口留下的那行）：看板不再画「名字是 id」的僵尸行
  if (dbPrimary && migration.ok && migration.migrated) storeDb.setMeta('storeVersion', String(SCHEMA_VERSION)); // ②b：migrateImages 已把外置结果写进 db，格式版本随之推进（否则下次启动重迁）
  // （storeDb.open 已提前到 load 之前 —— ②b 启动读 db 需要句柄）
}

/* ②b：启动读 db（meta.source==='db' 才走）。返回与 load() 的 JSON 分支同形状的 state。
   任何一步不对（库没开/settings 行缺/行读失败）返回 null → load() 回落 JSON 加载（快照一直在）。
   解密失败**绝不回落空数组**：进锁定态（saveNow 拒写），与 JSON 分支的 sessionsEnc 语义逐字对齐。 */
function loadFromDb() {
  if (!storeDb.isOpen() || storeDb.getMeta('source') !== 'db') return null;
  const sraw = storeDb.readSettingsRaw();
  /* 阶段④：未加密 + v3（图片已外置）→ 只读行元数据（id/ord/length），正文按需取（getSessionFull）。
     加密库要逐行验解密（锁定态语义）、v2 老库要 migrateImages 扫正文 —— 都走整库老路，一字不变。 */
  const encMode0 = storeDb.getMeta('encMode') === 'per-session';
  const mv0 = parseInt(storeDb.getMeta('storeVersion'), 10);
  const metaFilled = storeDb.getMeta('metaFilled') === '1'; // 阶段④：元数据列填齐了才敢只读摘要（老库/密文库=0 → 整库老路）
  /* 事故修复（2026-12「关客户端丢标题」）：metaFilled=1 还不够 —— upsertRow 的密文/脏 payload
     分支曾把元数据列清成 DEFAULT 而 metaFilled 仍是 1（真库 110 行侧栏全变「新对话」）。
     任何一行 payloadValid=0 → 整库老路，从 payload 读真行（标题/时间戳都在 payload 里）。 */
  /* 事故修复 v3（2026-12「关客户端丢标题」第二形态）：metaFilled=1 + payloadValid=1 还不够 ——
     退出 flush 的整库写曾把「title=''/时间戳 0 的骨架」当完整真行写回（payloadValid=1、
     metaFilled=1 双双成立），两道闸全绿放行，懒路照信空列 → 侧栏又全变「新对话」。
     第三道闸：**有消息却空标题/零时间戳的行 = 元数据不可信**（正常写入口不可能产出这种行：
     渲染层建会话必带 title/createdAt/updatedAt），存在任何一行 → 整库老路从 payload 读真行。
     真空会话（0 条消息、无标题无时间）不在此列 —— 那是合法形状，不许误伤懒路。 */
  /* v4c：hasBlankMetaRows 不再拦懒路 —— 骨架行由读端占位标题（不递 ''）+ 写端底层合并闸
     （mergeMetaFromDisk 从盘上真值/正文推导）两头自愈；整库回落反而把 payload 里的 '' 递给渲染层。
     hasInvalidPayloadRows（payloadValid=0：列被清零但 payload 完好）仍拦 —— 那种行必须从 payload 读。 */
  const canLazy = !encMode0 && metaFilled && Number.isInteger(mv0) && mv0 >= SCHEMA_VERSION
    && !storeDb.hasInvalidPayloadRows();
  const rows = canLazy ? storeDb.readRowMeta() : storeDb.readAllRows();
  if (sraw === null || rows === null) return null; // db 残缺：回落 JSON（不锁定——JSON 快照可能完好）
  let parsedSettings;
  try { parsedSettings = JSON.parse(sraw); } catch { return null; }
  const settings = { ...DEFAULTS.settings, ...parsedSettings };
  fillBuiltinPricing(settings); // 老库快照缺的新内置价键补进来（只补缺键，用户改过的价不动）
  settings.aliyunAkSecret = decryptSecret(settings.aliyunAkSecret);
  settings.apiKey = decryptSecret(settings.apiKey);
  if (Array.isArray(settings.providers)) for (const p of settings.providers) p.apiKey = decryptSecret(p.apiKey);
  if (settings.baseUrl && (!settings.providers || !settings.providers.length)) {
    settings.providers = [{ id: 'default', name: '默认', baseUrl: settings.baseUrl, apiKey: settings.apiKey || '' }];
    settings.activeProviderId = 'default';
  }
  if (Array.isArray(settings.providers)) {
    for (const p of settings.providers) { if (typeof p.model !== 'string') p.model = ''; }
    if (settings.model) { const a = settings.providers.find(p => p.id === settings.activeProviderId); if (a && !a.model) a.model = settings.model; }
  }
  // 版本号从 meta 取（migrateToDb 落库时写）：db 真源也可能由 v2 老库迁来（图片还没外置），
  // 硬编码 3 会吞掉 migrateImages 的触发条件 —— 与 JSON 分支「版本号必须取自库本身」同一条纪律。
  const mv = parseInt(storeDb.getMeta('storeVersion'), 10);
  diskVersion = Number.isInteger(mv) && mv > 0 ? mv : SCHEMA_VERSION;
  const encMode = storeDb.getMeta('encMode') === 'per-session';
  const sessions = [];
  if (canLazy) {
    /* 占位行：只有元数据骨架，messages 是占位 []（loaded:false / metaOnly:true 双标记）。
       msgCount 给 -1 = 「条数未知」（length(payload) 是字符数不是条数，不拿它编一个假条数）；
       渲染层 loaded:false 的行一律 ensureLoaded 取正文，不依赖 msgCount 判有无内容。
       行坏了（len 为 0/null）不在这判 —— getSessionFull 读回时 JSON.parse 失败会说话。 */
    for (const r of rows) {
      /* 元数据从列里来（metaFilled=1 才走到这）：标题/时间戳/置顶/学习/只读/临时 ——
         侧栏首画与徽标、retention 的年龄判定、ephemeral 过滤都靠它们，一个都不能是编的。 */
      /* v4c：骨架行（有正文却空标题/零时间戳 = 被写坏的元数据）不许把 ''/0 递给渲染层 ——
         渲染层「title==='新对话' 才自动起名」「updatedAt||旧值」都会把空值当真，
         再经 save-one 写回就是放大器（真库 115 行反复清零的根）。这里给**如实的占位**：
         标题「新对话」（= 待起名，渲染层下次发送会按首问补真名）；时间戳从 len 推不出真值，
         留 0 但 hasBody 行在 materialize/写端会从 payload/正文补 —— 屏上排序暂按 0，不编时间。 */
      const skel = r.hasBody === 1 && (!String(r.title || '').trim() || !(Number(r.updatedAt) > 0));
      const s = { id: String(r.id), title: skel ? '新对话' : String(r.title || ''),
        createdAt: Number(r.createdAt) || 0, updatedAt: Number(r.updatedAt) || 0,
        messages: [], loaded: false, metaOnly: true, msgCount: -1 };
      if (r.pinned) s.pinned = true;
      if (r.mode) s.mode = String(r.mode);
      if (r.readOnly) s.readOnly = true;
      if (r.ephemeral) s.ephemeral = true;
      if (r.titleAuto === 0) s.titleAuto = false;
      if (r.trustEdits) s.trustEdits = true;
      if (r.systemPrompt) s.systemPrompt = String(r.systemPrompt);
      if (r.providerId) s.providerId = String(r.providerId); // 会话绑定的接口（空 = 跟随全局）
      sessions.push(s);
    }
    dbPrimary = true;
    lazyRows = true;
    return { version: diskVersion, settings, sessions };
  }
  for (const r of rows) {
    if (encMode) {
      const d = decryptSessionRow(r.payload);
      if (!d.ok) {
        // 锁定：会话留空 + 拒写。lockedCipher 存第一条解不开的行密文（诊断用；整库回滚靠 JSON 快照）
        sessionsLocked = true;
        lockedReason = d.error;
        lockedCipher = String(r.payload || '');
        dbPrimary = true; // 锁定态也认 db 是真源：saveNow 见 sessionsLocked 直接拒写，两边磁盘都不动
        return { version: diskVersion, settings, sessions: [] };
      }
      sessions.push(d.session);
    } else {
      try { const s = JSON.parse(r.payload); if (s && typeof s === 'object') sessions.push(s); }
      catch { return null; } // 明文行坏了：回落 JSON 快照（它可能完好）
    }
  }
  dbPrimary = true;
  return { version: diskVersion, settings, sessions };
}

/* ---- 阶段④：占位行 → 真行（materialize）与按需取正文 ----
   就地填、不换对象：state.sessions 里的引用被 saveStructureIfUnchanged/渲染层队列指着，
   换对象 = 「标脏丢会话」老 bug 复发（与渲染层 ensureLoaded 同一条纪律）。
   读不回（行没了/JSON 坏了）抛错 —— 调用方（diskPayload/migrateSlice）据此放弃这次写，
   绝不拿占位 [] 继续走（那正是这一刀要防的「把历史写没」）。 */
function materializeSession(s) {
  if (!s || s.metaOnly !== true) return s;
  const obj = storeDb.readRow(s.id);
  if (!obj || typeof obj !== 'object') throw new Error('占位行读回失败（id=' + s.id + '）：' + (storeDb.lastError() || '行不存在或已损坏'));
  /* 只补**正文**，标量以内存为准：占位行的元数据来自列（= 上次落盘的值），而用户可能在
     未加载行上刚改过 title/pinned/systemPrompt…（侧栏那些入口只改标量、不取正文）。
     全量覆盖 = 拿盘上旧值把用户那次改动静默吞掉。内存里的标量就是最新意图，正文才是缺的那块。
     例外：内存里**没有**的字段（老库行缺 createdAt 之类）仍从盘上补 —— 只补缺，不夺已有。 */
  s.messages = Array.isArray(obj.messages) ? obj.messages : [];
  /* 列覆盖的标量（META_KEYS）一律**以内存为准，缺也不补**：占位行是照列如实构造的
     （列 falsy → 键不存在），所以「现在没有」= 盘上本来没有，或用户刚删掉
     （清除会话提示词走 delete sess.systemPrompt、清学习提示词连带 delete sess.mode）。
     从盘上补 = 把用户那次清除复活。列没覆盖的字段（老库遗留字段等）才「缺则补」。 */
  const colKeys = new Set(storeDb.META_KEYS || []);
  for (const k of Object.keys(obj)) {
    if (k === 'messages' || k === 'id' || colKeys.has(k)) continue;
    if (!Object.prototype.hasOwnProperty.call(s, k)) s[k] = obj[k];
  }
  /* v4c：列键「以内存为准」的前提是内存值可信。骨架行（列被写坏成 ''/0）的内存值不可信 ——
     有正文的行，title=''/时间戳 0 不是用户意图（用户清标题的入口不存在），从盘上 payload 补。
     只补「内存空/0 而盘上有值」；盘上 payload 也空（事故第二形态）则由写端 mergeMetaFromDisk
     的正文推导兜底。用户真改过的值（非空）一律不夺。 */
  if (s.messages.length) {
    if (!String(s.title || '').trim() && String(obj.title || '').trim()) s.title = obj.title;
    if (!(Number(s.createdAt) > 0) && Number(obj.createdAt) > 0) s.createdAt = obj.createdAt;
    if (!(Number(s.updatedAt) > 0) && Number(obj.updatedAt) > 0) s.updatedAt = obj.updatedAt;
  }
  delete s.metaOnly;
  delete s.loaded;
  delete s.msgCount;
  return s;
}
// 全部占位行读回（diskPayload/migrateToDb 的全量写前闸）。没有占位行 = 零开销直通。
function materializeAll() {
  if (!Array.isArray(state.sessions)) return;
  let any = false;
  for (const s of state.sessions) { if (s && s.metaOnly === true) { materializeSession(s); any = true; } }
  if (any && !state.sessions.some((s) => s && s.metaOnly === true)) lazyRows = false; // 全部真行化之后不再付读回成本
}
/* 单条会话的真身（app:session-load 的懒路那半截）：占位行从 db 读回并就地填，返回真源对象。
   非占位行原样返回（零开销）。读失败返回 { ok:false, error }（调用方回给渲染层，它保持未加载并说话）。
   只在 db 真源 + 未加密下被调到（loadFromDb 的 canLazy 准入），所以这里不必再验加密。 */
function getSessionFull(id) {
  const s = (state.sessions || []).find((x) => x && x.id === id);
  if (!s) return { ok: false, missing: true };
  if (s.metaOnly !== true) return { ok: true, session: s };
  try { materializeSession(s); }
  catch (e) { return { ok: false, error: errText(e) }; }
  return { ok: true, session: s };
}
/* 要读全部正文的消费方（搜索/用量/总览/孤儿清点）经它取：有占位行才逐行读回，没有原样返回。
   读失败返回 { ok:false, error } —— 调用方必须说话，绝不拿占位 [] 冒充「没有内容」
   （孤儿清点拿空引用去删图 = 把图库当孤儿清掉，localdata.orphanReport 的护栏防的就是这个）。 */
function sessionsFull() {
  try { materializeAll(); return { ok: true, sessions: state.sessions || [] }; }
  catch (e) { return { ok: false, error: errText(e) }; }
}

/* 设置页总览的轻量计数（2026-12「开设置慢」第三刀）：只要「几个会话、几条消息」。
   原路 data:summary → sessionsFull() → materializeAll：把全部占位行逐行读回 + JSON.parse
   （真库 136MB = 秒级同步读，主进程停摆、设置窗「开启时很慢才能点」），而总览只要两个数字。
   快路径条件（不满足一律 null → 调用方回落 sessionsFull 老路，宁可慢不可撒谎）：
   · db 真源 + 未加密 + 未锁定（与懒路准入同口径）；
   · 没有占位行 = 内存全是真行，直接数（零盘读）；
   · 有占位行时条数从 msgCount 派生列取（statsLite），任何一行条数未知（-1）它自己回 null；
   · 没有脏行/待全量写（dirtyRows/pendingFull）：内存比盘新时列里的数还没落盘，不可信。
     （upsertSession 的 db 路径当场落盘、失败进 dirtyRows —— 拦住脏行后列与内存一致。） */
function sessionCountsLite() {
  if (!dbPrimary || sessionsLocked || state.settings.encryptSessions) return null;
  const list = Array.isArray(state.sessions) ? state.sessions : [];
  if (!list.some((s) => s && s.metaOnly === true)) {
    let messages = 0;
    for (const s of list) if (s && Array.isArray(s.messages)) messages += s.messages.length;
    return { sessions: list.length, messages, refsKnown: true }; // 全是真行：条数与引用集都以内存为准
  }
  /* 有占位行：只有「内存与盘完全同账」才敢信列 —— dirtyRows（save-one 失败 / setSessions
     快路径记脏的已加载行）或 pendingFull（结构性待全量写）非空时，内存比盘新，列里的数
     落后于事实，回落老路（宁可慢，不可撒谎）。同账时占位行没被打开就改不了正文，
     真行也已落盘（upsertSession 的 db 路径当场写行）—— 列与内存一致，直接全信 statsLite。 */
  if (dirtyRows.size || pendingFull) return null;
  const lite = storeDb.statsLite();
  return lite ? { sessions: lite.sessions, messages: lite.messages, refsKnown: false } : null;
}

function load() {
  const fromDb = loadFromDb();
  if (fromDb) return fromDb;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const settings = { ...DEFAULTS.settings, ...(parsed.settings || {}) };
    fillBuiltinPricing(settings); // 与 db 真源路同一条补齐规则（两条加载路不许分叉）
    // 先把密钥解回明文，再做旧格式迁移（迁移会从 settings.apiKey 复制到 provider）
    settings.aliyunAkSecret = decryptSecret(settings.aliyunAkSecret);
    settings.apiKey = decryptSecret(settings.apiKey);
    if (Array.isArray(settings.providers)) for (const p of settings.providers) p.apiKey = decryptSecret(p.apiKey);
    // 旧格式迁移：有 baseUrl 但无 providers → 自动创建默认 provider
    if (settings.baseUrl && (!settings.providers || !settings.providers.length)) {
      settings.providers = [{ id: 'default', name: '默认', baseUrl: settings.baseUrl, apiKey: settings.apiKey || '' }];
      settings.activeProviderId = 'default';
    }
    // 模型归属迁移：旧版所有 Provider 共用 settings.model，把它归到活跃 Provider；
    // 其余 Provider 初始化空 model（设置里切换时不会再串到上一个接口的模型）
    if (Array.isArray(settings.providers)) {
      for (const p of settings.providers) {
        if (typeof p.model !== 'string') p.model = '';
      }
      if (settings.model) {
        const active = settings.providers.find(p => p.id === settings.activeProviderId);
        if (active && !active.model) active.model = settings.model;
      }
    }
    // 版本号必须取自文件本身：迁移靠它判断「这份库是否已外置」。
    //（旧实现硬编码 version:2 → 迁移标记被吞掉，每次启动都会重迁）
    diskVersion = Number.isInteger(parsed.version) ? parsed.version : 1; // 没有 version 的老库按 1 处理
    // 会话历史加密（隐私批次 6）：磁盘上是 sessionsEnc（DPAPI），内存里仍是明文数组。
    // 解不开**绝不回落成空数组**：那份空数组一旦落盘（saveNow / 退出 flush）就把用户历史写没了 ——
    // 于是这里改成锁定：会话留空 + sessionsLocked=true + saveNow 直接不写（见下）。
    let sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
    sessionsLocked = false;
    lockedReason = '';
    lockedCipher = '';
    if (typeof parsed.sessionsEnc === 'string' && parsed.sessionsEnc) {
      const r = decryptSessions(parsed.sessionsEnc);
      if (r.ok) sessions = r.sessions;
      else {
        sessions = [];
        sessionsLocked = true;
        lockedCipher = parsed.sessionsEnc;
        lockedReason = r.error;
      }
    }
    return {
      version: diskVersion,
      settings,
      sessions,
    };
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      diskVersion = SCHEMA_VERSION; // 全新库：没有老数据要迁
      return structuredClone(DEFAULTS);
    }
    try {
      fs.renameSync(filePath, filePath + '.bak');
    } catch {}
    diskVersion = SCHEMA_VERSION; // 损坏库已改名存证：内存从默认值起，别拿它的版本号判迁移
    return structuredClone(DEFAULTS);
  }
}

function get() {
  return state;
}

function setSettings(patch) {
  const encFlip = dbPrimary && patch && typeof patch.encryptSessions === 'boolean' && patch.encryptSessions !== !!state.settings.encryptSessions; // ②b：db 真源下加密开关翻转 = 行格式变更，当场全量重写（不等防抖）
  // 用量缓存 v2：改价不用作废 —— 桶里只有 tokens，钱每次按现表现算（改价立即生效）
  state.settings = { ...state.settings, ...patch };
  if (encFlip) { settingsOnlySave = false; saveNow(); return; } // ②b：加密开关翻转当场落盘
  settingsOnlySave = true; settingsDirty = true; // 只动了设置：防抖走 settings-only 快路径；退出增量账记一笔（flush 必须补 settings 行）
  scheduleSave();
}

function setSessions(list) {
  state.sessions = Array.isArray(list) ? list : [];
  invalidateUsageCache(); // 会话集合变了：用量聚合作废
  settingsOnlySave = false; // 会话变了：不许走 settings-only 快路径
  if (dbPrimary) {
    if (saveStructureIfUnchanged()) return; // 行集合没变（只改了内容/设置）：不整库重写，见函数头
    pendingFull = true; saveNow(); return; // 真删/排序/导入：行集合变了，全量行写（saveNow 成功会清账；失败 flush 仍走全量补）
  }
  scheduleSave();
}

/* 结构性保存的对账（2026-12-01，「整库写摘出热路径」）：db 真源 + 未加密时，先比行集合与顺序。
   为什么：渲染层的整库保存（sessions:save）多数只是把 getState 下发的数组原样递回来 ——
   置顶/重命名/发送这些「只改一条会话内容」的动作也曾走这条路，于是每一下都 diskPayload 整库
   clone+掩码+stringify（~1.2s）再 importAll DELETE+重插全部行（真库 110 会话实测 5–11s）。
   行集合与 ord 全一致 ⇒ 表结构已经是对的：只写 settings 行（3ms），会话行一个字节不动。
   内容一致性由单行写（save-one → saveSessionRow）负责；这里若比内容就又造了第二把尺（陷阱 32）。
   ②b 加密态不走这条：encMode/行格式语义由整库路径统一管（与 settings-only 快路径同一条边界）。
   返回 true=已处理（含失败：lastSaveError 已记）；false=行集合变了，调用方走全量。 */
function saveStructureIfUnchanged() {
  if (!dbPrimary || state.settings.encryptSessions) return false;
  const ids = (state.sessions || []).filter((s) => s && s.id && !s.ephemeral).map((s) => String(s.id));
  if (!storeDb.rowsMatchOrder(ids)) return false;
  const t0 = Date.now();
  /* 退出增量账（2026-12「关闭慢」回归闸）：这条快路径只写 settings 行、会话行一字节不动 ——
     但载荷是渲染层递上来的**内容真源**，里面可能有「只改了内存、没走 save-one」的行。
     旧的全量 flush 会顺手把这些行补上；增量 flush 若账是空的就 noop → 那次改动静默丢盘。
     所以这里把载荷中**已加载的非临时行**全部记脏（占位行 metaOnly 没有未落盘改动，不记）。
     代价有界：sendSave 已把未加载行摘掉，正常载荷就是「这次动过的那几条 + 已加载行」。 */
  for (const s of (state.sessions || [])) {
    if (s && s.id && !s.ephemeral && s.metaOnly !== true) dirtyRows.add(String(s.id));
  }
  const ok = saveSettingsRow();
  lastSave = { ms: Date.now() - t0, bytes: 0, mirrorMs: 0, at: Date.now(), mode: 'db-structure' };
  streamLog.log('SAVE', 'mode=db-structure ms=' + lastSave.ms + ' rows=' + ids.length);
  if (ok) lastSaveError = '';
  if (ok) settingsDirty = false; // settings 行已落盘：退出增量账销账（会话行没动，dirtyRows 照旧）
  return true;
}

/* 单条会话的增量落盘（2026-09-24，批次 34 A）：只替换这一条，别的会话一个字不动。
   为什么要它：整份 sessions 走一次 IPC（92MB 的结构化克隆）+ 一次全量重写，在这台机器的真库上是
   **3s 级停摆**（主进程 clone 348ms + stringify 578ms + 同步写 466ms，再加 IPC 两侧的序列化；
   量法与判据见 CODEMAP 陷阱 82）。热路径（收尾 / 工具调用 / 工具结果 / 自动标题）只改**一条**会话，
   所以那些路径改走它；结构性操作（删除 / 排序 / 导入 / 新建）仍走 setSessions 整库保存 —— 不动的路不碰。 */
function upsertSession(id, session) {
  if (!id || !session || typeof session !== 'object') return false;
  /* 阶段④闸门：metaOnly 占位行的 messages 是 []（正文还在 db 里没读）——拿它写行 = 把历史写没。
     渲染层 sendSave 对未加载行会先 ensureLoaded（loaded:false 那半截），这里防的是漏网/手写 IPC：
     拒收 + 说话，绝不静默落盘。真源里那行占位对象原样保留（内容一个字节没动）。 */
  if (session.metaOnly === true) {
    lastSaveError = '拒收未加载的会话占位行（id=' + id + '）：正文还在库里，先读回再保存';
    return false;
  }
  /* 阶段④：载荷必须带 messages 数组 —— 缺它 = 「这条会话没有正文」的断言，而调用方
     （save-one）的语义是「整行替换」。渲染层 sendSave 对未加载行先 ensureLoaded 才递，
     所以正常路径一定带；缺了就是漏网/手写 IPC，拒收（宁可这次不存，不许把正文写没）。 */
  if (!Array.isArray(session.messages)) {
    lastSaveError = '拒收缺 messages 的会话载荷（id=' + id + '）：整行替换必须带正文';
    return false;
  }
  /* 事故修复 v3（2026-12「关客户端丢标题」第二形态）：骨架载荷闸门。
     真库事故形状：某条写路把「title=''/时间戳 0、正文还在」的会话当完整真行递进来，
     metaOnly 没标、messages 是数组 —— 上面两道闸全放行，整行 REPLACE 把元数据写没。
     有正文的会话不可能没有标题/时间戳（渲染层建会话必带；自动标题只增不清），
     见到就是骨架/漏网：拒收 + 说话，盘上那行原样保留。空会话（0 条消息）不在此列。 */
  if (session.messages.length > 0
    && (!String(session.title || '').trim() || !(Number(session.updatedAt) > 0) || !(Number(session.createdAt) > 0))) {
    lastSaveError = '拒收骨架会话载荷（id=' + id + '）：有正文却没有标题/时间戳，元数据不可信，盘上原行保留';
    return false;
  }
  if (!Array.isArray(state.sessions)) state.sessions = [];
  const i = state.sessions.findIndex((s) => s && s.id === id);
  if (i >= 0) state.sessions[i] = session;
  else {
    /* 新行（2026-12「关闭慢」第二刀）：不再置 pendingFull。db 真源下 saveSessionRow 会当场
       INSERT 这一行（ord=数组下标），行集合随即与盘一致 —— 这不是「必须整库重写」的结构性
       改动（真库退出全量写 15–17s 的主要来源就是每次新建会话都置 pendingFull）。
       ord 可能与既有行并列/留洞：读端 ORDER BY ord 取相对顺序无妨（removeSession 同一条论证），
       flushIncremental 的 compactOrd 会在退出时压实。JSON 老路没有单行写，仍须全量对账。 */
    state.sessions.push(session);
    if (!dbPrimary) pendingFull = true;
  }
  // 用量缓存 v2：不整体作废 —— 这条会话的指纹（对象身份/行 len）变了自然失效，
  // 其余会话的桶照用（每发一条消息不再连坐全库重读，这正是治「卡」的关键）。
  settingsOnlySave = false; // 会话变了：防抖窗口里的 settings-only 标记作废（否则快路径会漏写这条会话）
  if (dbPrimary) { const okRow = saveSessionRow(id, session); if (okRow) dirtyRows.delete(String(id)); else dirtyRows.add(String(id)); return true; } // ②a：只写这一行（6ms 级）；退出增量账：落盘失败的那行 flush 必须补
  scheduleSave();
  return true;
}

/* 单条会话删除（2026-12-01「整库写摘出热路径」）：撤销窗口到点的真删只递一个 id。
   为什么不走 setSessions：渲染层 softDelete 早已把会话从自己内存里 splice 掉，到点再整库递回来
   = 133MB 过一次 IPC + 全量重写（db 真源实测 5–11s），而磁盘上真正要变的只有「这一行没了」。
   db 真源：摘内存行 + deleteRow + settings 行不动（会话删除不改设置）；ord 留下的空洞无妨
   （readAllRows 按 ord 排序，相对顺序不变；下次结构性全量写自然压实）。
   JSON 老路：摘行后走防抖整库（与旧 setSessions 语义逐字相同 —— 那条路没有单行写可用）。
   找不到 id 返回 false（幂等：重复删/已删不报错，但也别谎称删了）。 */
function removeSession(id) {
  if (!id || !Array.isArray(state.sessions)) return false;
  const i = state.sessions.findIndex((s) => s && s.id === id);
  if (i < 0) return false;
  state.sessions.splice(i, 1);
  // 用量缓存 v2：不整体作废 —— getUsageStats 的 liveIds 对账会把这条的桶清掉
  settingsOnlySave = false;
  if (sessionsLocked) return true; // 锁定态：内存摘了（界面已经删了），磁盘一字不动（saveNow 同款纪律）
  if (dbPrimary) {
    const t0 = Date.now();
    const ok = storeDb.deleteRow(id);
    if (!ok) { lastSaveError = storeDb.lastError(); pendingFull = true; return false; } // 删行失败：flush 走全量对账（内存已摘行，盘上还在）
    dirtyRows.delete(String(id)); // 行没了：增量账里若有它的旧脏账一并销掉
    lastSave = { ms: Date.now() - t0, bytes: 0, mirrorMs: 0, at: Date.now(), mode: 'db-delete' };
    streamLog.log('SAVE', 'mode=db-delete ms=' + lastSave.ms);
    lastSaveError = '';
    return true;
  }
  scheduleSave();
  return true;
}

function scheduleSave(delay = 300) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    saveNow();
  }, delay);
}

// 落盘副本：只在这里加密密钥，内存态保持明文（见文件头「密钥落盘加密」）
/* ---------------- 阶段 ②a：SQLite 真源（未加密路径，opt-in） ----------------
   设计岔路（务必先读）：现有加密把**整个会话数组**加密成一份密文（sessionsEnc）。
   要拿到「upsert 一条 6ms」就必须单行写，而单行写与「整数组一份密文」互斥 ——
   所以 ②a 只切**未加密**库（每会话一行已掩码明文 JSON）；加密库的逐会话密文格式变更留作 ②b。
   纪律：单行写复用 diskPayload 同款掩码（secrets.maskSessions）与密钥加密（encryptSecret），
   绝不另造一套（陷阱 32：两把尺）。 */
function sessionRowJson(session) {
  if (!session || typeof session !== 'object' || session.ephemeral) return null;
  const clone = structuredClone(session);
  if (state.settings.maskSecretsOnSave !== false) secrets.maskSessions([clone]);
  const json = JSON.stringify(clone);
  // ②b：加密开启时每行存**单会话密文**（enc:v1: 前缀与整数组密文同款）。
  // 加密不可用/失败一律抛 → saveSessionRow 记 lastSaveError 返回 false，**绝不静默回落明文行**
  // （与 diskPayload 的「加密失败什么都不写」同一条纪律）。
  if (state.settings.encryptSessions) {
    if (!encryptionAvailable()) throw new Error('系统加密不可用（DPAPI / Keychain 取不到），拒绝把会话明文写进 SQLite');
    try { return ENC_PREFIX + safeStorage.encryptString(json).toString('base64'); }
    catch (e) { throw new Error('会话加密失败：' + errText(e)); }
  }
  return json;
}
// ②b：单行密文 → 会话对象。格式不认识/解不开返回 null（调用方进锁定态，绝不冒充空会话）。
function decryptSessionRow(payload) {
  const s = String(payload == null ? '' : payload);
  if (!s.startsWith(ENC_PREFIX)) return { ok: false, error: '会话密文格式不认识（缺少 enc:v1: 前缀）' };
  if (!encryptionAvailable()) return { ok: false, error: '系统加密不可用（DPAPI / Keychain 取不到）' };
  try {
    const obj = JSON.parse(safeStorage.decryptString(Buffer.from(s.slice(ENC_PREFIX.length), 'base64')));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: '解密出来的内容不是会话对象' };
    return { ok: true, session: obj };
  } catch (e) { return { ok: false, error: '解密失败（换了用户/换了机器/钥匙串被重置都会这样）：' + errText(e) }; }
}
function saveSessionRow(id, session) {
  let json;
  try { json = sessionRowJson(session); }
  catch (e) { lastSaveError = errText(e); return false; } // ②b：加密失败 = 这行不写（内存态还在，下次保存重试）
  if (json === null) { storeDb.deleteRow(id); return true; } // 临时会话：库里也不留
  const ord = state.sessions.findIndex((s) => s && s.id === id);
  const ok = storeDb.upsertRow(id, ord >= 0 ? ord : state.sessions.length, json);
  if (!ok) lastSaveError = storeDb.lastError();
  return ok;
}
function saveSettingsRow() {
  const s = structuredClone(state.settings);
  if (s.maskSecretsOnSave !== false) {
    const g = secrets.maskText(s.systemPrompt || '');
    if (g.total) s.systemPrompt = g.text;
  }
  s.aliyunAkSecret = encryptSecret(s.aliyunAkSecret);
  s.apiKey = encryptSecret(s.apiKey);
  if (Array.isArray(s.providers)) for (const p of s.providers) p.apiKey = encryptSecret(p.apiKey);
  const ok = storeDb.writeSettingsRow(JSON.stringify(s));
  if (!ok) lastSaveError = storeDb.lastError();
  return ok;
}
/* 迁移：store.json → store.db。照 migrateImages 三纪律：备份原字节 → 克隆上转换 → 全部成功才标记。
   store.json 原样保留为快照（回滚保险），不删不改。返回 { ok, migrated, reason, count }。
   ②a：未加密库 → 每行已掩码明文 JSON。
   ②b：加密库 → **逐会话密文**（先过 diskPayload 的临时会话过滤+掩码，再逐条加密——不另造掩码）。
   备份：首次迁移前把 store.json 原字节存成 store.json.bak-pre-db（只留一份，与 bak-pre-blobs 同款）。 */
function migrateToDb() {
 materializeAll(); // 阶段④闸门：占位行先读回真行（加密分支直接 clone state，不经 diskPayload）
  const encOn = !!state.settings.encryptSessions;
  if (encOn && !encryptionAvailable()) return { ok: false, migrated: false, reason: '系统加密不可用，拒绝迁移（绝不把明文写进 SQLite）', count: 0 };
  // ① 备份原字节（幂等：已有备份不覆盖——那份是「第一次迁移前一刻」的库，比后来的快照更有回滚价值）
  try {
    const bak = filePath + '.bak-pre-db';
    if (!fs.existsSync(bak)) writeAtomicRaw(fs.readFileSync(filePath), bak);
  } catch (e) { return { ok: false, migrated: false, reason: '备份 store.json 失败：' + errText(e), count: 0 }; }
  // ② 转换。未加密走 diskPayload 现成三件套；加密取「过滤+掩码后、整数组加密前」的同一份副本逐条加密。
  let ok = false, count = 0;
  if (!encOn) {
    const out = diskPayload();
    if (out.sessionsEnc) return { ok: false, migrated: false, reason: '库处于加密/锁定态但未开加密设置，拒绝迁移', count: 0 };
    ok = storeDb.importAll(out.sessions, out.settings, '');
    count = out.sessions.length;
  } else {
    const masked = structuredClone(state);
    if (Array.isArray(masked.sessions)) masked.sessions = masked.sessions.filter((x) => !(x && x.ephemeral));
    if (masked.settings.maskSecretsOnSave !== false) secrets.maskSessions(masked.sessions);
    const rows = [];
    for (const s of masked.sessions) {
      if (!s || typeof s !== 'object' || !s.id) continue;
      let cipher;
      try { cipher = ENC_PREFIX + safeStorage.encryptString(JSON.stringify(s)).toString('base64'); }
      catch (e) { return { ok: false, migrated: false, reason: '会话加密失败：' + errText(e), count: 0 }; }
      rows.push({ id: String(s.id), payload: cipher });
    }
    // settings 行的密钥加密与 diskPayload 同款
    const st = masked.settings;
    if (st.maskSecretsOnSave !== false) { const g = secrets.maskText(st.systemPrompt || ''); if (g.total) st.systemPrompt = g.text; }
    st.aliyunAkSecret = encryptSecret(st.aliyunAkSecret);
    st.apiKey = encryptSecret(st.apiKey);
    if (Array.isArray(st.providers)) for (const p of st.providers) p.apiKey = encryptSecret(p.apiKey);
    ok = storeDb.importEncryptedRows(rows, st);
    count = rows.length;
  }
  if (!ok) return { ok: false, migrated: false, reason: storeDb.lastError(), count: 0 };
  const n = storeDb.countRows();
  if (n !== count) return { ok: false, migrated: false, reason: '行数校验失败：db=' + n + ' 期望=' + count, count: 0 };
  storeDb.setMeta('source', 'db');
  storeDb.setMeta('storeVersion', String(state.version || diskVersion || SCHEMA_VERSION)); // 库本身的格式版本：loadFromDb 靠它决定要不要跑图片外置迁移
  storeDb.setMeta('migratedAt', String(Date.now()));
  return { ok: true, migrated: true, reason: '', count: n };
}
/* 分片迁移的「待办账」（陷阱 82 的启动版）：整库迁移实测 5.3s（备份 0.5s + 全库 clone/掩码 ~1s +
   importAll ~4s），同步做会把开机卡死 5 秒。改成后台一片一片搬：每片按字节预算凑（2MB ≈ 几十 ms），
   片间 setTimeout 让出主进程（IPC/窗口消息照常处理）。
   **对账靠内容不靠进度**：db 在迁移期间仍是影子（saveNow 的 mirror 会整表重写、把搬过的行盖回旧值），
   所以每片开搬前逐条比「db 行 payload === sessionRowJson(内存会话)」——不等就重搬，等就跳过。
   影子重写把账弄脏没关系：下一片自然会补。最后一片全等 + 行数对上才切真源，绝不带着脏账切。
   迁移期间真源仍是 store.json（dbPrimary 不切），落盘/回滚语义与迁移前一字不差。 */
let pendingMigration = null; // { ids: [待对账的会话 id，按库内顺序], total, timer }
const MIGRATE_SLICE_BYTES = 2 * 1024 * 1024; // 每片预算：按行 JSON 字节数凑，实测 2MB ≈ 60–120ms
const MIGRATE_SLICE_GAP_MS = 200;            // 片间歇：给 IPC / 渲染留呼吸窗口

/* 搬一片：队首起逐条对账，不等的重搬（upsert 单行），等的跳过；凑够字节预算收工。
   绝不改内存态、绝不触发落盘 —— 只读内存 → sessionRowJson（与 saveSessionRow 同一份掩码实现，
   陷阱 32：不造第二把尺）→ storeDb.upsertRow。ord 给库内下标（readAllRows 按 ord 排序，顺序=数组序）。 */
function migrateSlice() {
  if (!pendingMigration) return { done: true, moved: 0, ms: 0 };
  const t0 = Date.now();
  const ids = pendingMigration.ids;
  let moved = 0, bytes = 0;
  // 预算按**整片处理量**算（含对账跳过的行）：影子镜像刚把行填好时全是跳过，
  // 若只算搬过的字节，一片会扫完全库（110MB 的 clone+掩码+stringify ≈ 1.5s）——分片就白分了。
  while (ids.length && bytes < MIGRATE_SLICE_BYTES) {
    const id = ids[0];
    const idx = (state.sessions || []).findIndex((x) => x && x.id === id);
    if (idx < 0) { ids.shift(); continue; } // 会话已被删：跳过（mirror 整表重写时它也没了，账自然平）
    materializeSession(state.sessions[idx]); // 阶段④闸门：占位行先读回（读不回抛 → 整片放弃，JSON 老路照常）
    const payload = sessionRowJson(state.sessions[idx]); // null = ephemeral/脏行：不落库（与 diskPayload 过滤同源）
    if (payload === null) { ids.shift(); continue; }
    const cur = storeDb.readRowRaw(id); // 原样字节对账（不解析再 stringify：键序/空白会造假差异）
    if (cur !== payload) {
      if (!storeDb.upsertRow(String(id), idx, payload)) throw new Error(storeDb.lastError() || 'upsertRow 失败');
      moved++;
    }
    bytes += payload.length;
    ids.shift();
  }
  return { done: ids.length === 0, moved, ms: Date.now() - t0 };
}

/* 启动后台迁移：main.js 在 store.init 之后调（未加密库才调，判定在调用方）。立即返回，不阻塞启动。
   最后一片对账全平才切真源；失败/对不上账留在 JSON 老路（照 migrateImages「磁盘未动下次重试」纪律）。
   收尾**不走 enableDbPrimary**（它会再跑一次全量 migrateToDb = 又同步 4s，白搬了）：
   账平了只补 settings 行 + meta 三件套（与 migrateToDb 收尾同一套），然后 dbPrimary=true。 */
function startBackgroundMigration(onDone) {
  if (pendingMigration) return { ok: false, error: '已有迁移在跑' };
  if (dbPrimary) return { ok: false, error: '已是 db 真源' };
  if (sessionsLocked) return { ok: false, error: '锁定态不迁' };
  if (state.settings.encryptSessions) return { ok: false, error: '加密库不走后台分片（②b 语义留显式切换）' };
  const ids = (state.sessions || []).filter((s) => s && s.id && !s.ephemeral).map((s) => s.id);
  pendingMigration = { ids, total: ids.length, timer: null };
  const finish = (r) => { pendingMigration = null; try { if (onDone) onDone(r); } catch {} };
  const step = () => {
    if (!pendingMigration) return; // flush/init 已取消
    pendingMigration.timer = null;
    let r;
    try { r = migrateSlice(); }
    catch (e) { // 单片失败：整个迁移放弃，JSON 老路照常（影子坏不该把用户的保存带走）
      streamLog.log('DB_BG_MIGRATE', 'slice-fail ' + errText(e));
      finish({ ok: false, error: errText(e) });
      return;
    }
    if (!r.done) { pendingMigration.timer = setTimeout(step, MIGRATE_SLICE_GAP_MS); return; }
    // 最后一片：行数对账（db 里可能还有 mirror 留下的已删会话行 → 不等就放弃，下次启动重来）
    const expect = (state.sessions || []).filter((s) => s && s.id && !s.ephemeral).length;
    const n = storeDb.countRows();
    if (n !== expect) {
      streamLog.log('DB_BG_MIGRATE', 'recount-mismatch db=' + n + ' expect=' + expect + ' → 留 JSON 老路');
      finish({ ok: false, error: '行数对账失败' });
      return;
    }
    const okSettings = saveSettingsRow();
    if (!okSettings) {
      streamLog.log('DB_BG_MIGRATE', 'settings-row-fail ' + (lastSaveError || ''));
      finish({ ok: false, error: 'settings 行写入失败' });
      return;
    }
    storeDb.setMeta('source', 'db');
    storeDb.setMeta('storeVersion', String(state.version || diskVersion || SCHEMA_VERSION));
    storeDb.setMeta('migratedAt', String(Date.now()));
    storeDb.setMeta('encMode', ''); // 明文行：读端标记跟着格式走（同 importAll 那条纪律）
    dbPrimary = true;
    streamLog.log('DB_BG_MIGRATE', 'ok count=' + n);
    finish({ ok: true, count: n });
  };
  pendingMigration.timer = setTimeout(step, MIGRATE_SLICE_GAP_MS); // 首片也让出启动窗口
  return { ok: true, total: ids.length };
}
/* ---- 阶段④：元数据列的一次性回填（老库升级路径） ----
   问题：老库 ALTER 补列后 metaFilled=0，读端走整库老路；要等**一次全量写**才把列填上 ——
   而热路径全是单行写（save-one），用户可能几天都碰不到全量写 ⇒ 「装了新版还是慢」。
   所以启动后台把列补齐：逐行读 payload → metaOf → UPDATE 只动元数据列（payload 一个字节不动），
   分片让出主进程（与 startBackgroundMigration 同款节拍），全部成功才置 metaFilled=1。
   纪律：① 只在 db 真源 + 未加密 + metaFilled!=1 时跑；② 绝不改 payload（正文真源不动）；
   ③ 任何一行失败就整体放弃、metaFilled 留 0（下次启动重试）—— 半填的列比不填更危险。 */
let metaBackfill = null; // { ids, timer }
const META_BACKFILL_ROWS = 8;   // 每片行数（一行 = 一次 readRow + UPDATE，真库大行 ~10ms）
const META_BACKFILL_GAP_MS = 120;
function startMetaBackfill(onDone) {
  if (metaBackfill) return { ok: false, error: '已有回填在跑' };
  if (!dbPrimary || sessionsLocked || state.settings.encryptSessions) return { ok: false, error: '不适用' };
  if (!storeDb.isOpen() || storeDb.getMeta('metaFilled') === '1') return { ok: false, error: '列已填齐' };
  const ids = (state.sessions || []).filter((s) => s && s.id).map((s) => String(s.id));
  metaBackfill = { ids, timer: null };
  const finish = (r) => { metaBackfill = null; try { if (onDone) onDone(r); } catch {} };
  const step = () => {
    if (!metaBackfill) return;
    metaBackfill.timer = null;
    try {
      let n = 0;
      while (metaBackfill.ids.length && n < META_BACKFILL_ROWS) {
        const id = metaBackfill.ids[0];
        // 从**内存**取（可能已被用户改过/已 materialize）：列是内存态的派生副本，与写入口同源。
        // 占位行则从 db 读回 payload 拆（不 materialize 进内存 —— 回填不该把整库拉进内存）。
        const s = (state.sessions || []).find((x) => x && String(x.id) === id);
        if (!s) { metaBackfill.ids.shift(); continue; } // 已被删：跳过
        const isPlaceholder = s.metaOnly === true;
        const obj = isPlaceholder ? storeDb.readRow(id) : s;
        /* 读不回**绝不回落内存占位行**：占位行的 title=''/messages=[] 是骨架不是内容，
           拿它填列 = 把元数据列清零（下次启动侧栏全变「新对话」、时间戳归零让 retention 误判年龄）。
           抛 → 整体放弃、metaFilled 留 0，下次启动重试（半填的列比不填更危险）。 */
        if (!obj || typeof obj !== 'object' || (isPlaceholder && !Array.isArray(obj.messages))) {
          throw new Error('回填读行失败 id=' + id + '（绝不拿占位骨架填列）');
        }
        if (!storeDb.fillRowMeta(id, obj)) throw new Error(storeDb.lastError() || 'fillRowMeta 失败');
        metaBackfill.ids.shift(); n++;
      }
    } catch (e) {
      streamLog.log('DB_META_BACKFILL', 'fail ' + errText(e) + ' → metaFilled 留 0，下次启动重试');
      finish({ ok: false, error: errText(e) });
      return;
    }
    if (metaBackfill.ids.length) { metaBackfill.timer = setTimeout(step, META_BACKFILL_GAP_MS); return; }
    storeDb.setMeta('metaFilled', '1');
    streamLog.log('DB_META_BACKFILL', 'ok → 下次启动走只读摘要');
    finish({ ok: true });
  };
  metaBackfill.timer = setTimeout(step, META_BACKFILL_GAP_MS);
  return { ok: true, total: ids.length };
}
function cancelMetaBackfill() {
  if (metaBackfill && metaBackfill.timer) clearTimeout(metaBackfill.timer);
  metaBackfill = null;
}

function migrationPending() { return pendingMigration ? { left: pendingMigration.ids.length, total: pendingMigration.total } : null; }
// 取消后台迁移（flush/init 调）：账没搬完就切真源/关库会带脏账，一律先停表
function cancelBackgroundMigration() {
  if (pendingMigration && pendingMigration.timer) clearTimeout(pendingMigration.timer);
  pendingMigration = null;
}

/* opt-in 激活（②a/②b）：把当前库迁进 SQLite 并切真源。默认不调 = 零行为变化。
   锁定态一律拒绝（绝不静默切）；加密库走逐会话密文（②b），加密不可用拒绝。
   成功后 store.json 停写留快照。回滚：disableDbPrimary() 置回 false，下次 saveNow 重新写 JSON。 */
function enableDbPrimary() {
  cancelBackgroundMigration(); // 显式同步切与后台分片互斥：两套账同时写一张表会互相盖（先停后台那份）
  if (!storeDb.isOpen()) return { ok: false, error: '影子库未打开（init 之后才能切）' };
  if (sessionsLocked) return { ok: false, error: '会话历史锁定态，不能切真源' };
  const r = migrateToDb();
  if (!r.ok) return { ok: false, error: r.reason };
  dbPrimary = true;
  return { ok: true, count: r.count };
}
function disableDbPrimary() { dbPrimary = false; storeDb.setMeta('source', 'json'); }
function isDbPrimary() { return dbPrimary; }
function diskPayload() {
  /* 阶段④闸门（先于 clone）：占位行先 materialize 回真行，再走原路三件套。
     读不回就抛 → saveNow 记 lastSaveError 什么都不写（与加密失败同一条纪律：宁可不存，不许写没）。 */
  materializeAll();
  const out = structuredClone(state);
  // 临时会话（隐私批次 8）：只在内存里活着的对话**绝不写盘**（磁盘上连 id 都不留）。
  // 放在主进程这一层而不是渲染层过滤：落盘是主进程的事，渲染层的旧缓存/漏传都翻不了案。
  if (Array.isArray(out.sessions)) out.sessions = out.sessions.filter((x) => !(x && x.ephemeral));
  /* 写库掩码（隐私批次 10）：会话正文里的疑似凭证换成 «redacted:<kind>»，**只在落盘副本上做**
     （与上一项的加密同一条规矩：内存里始终是明文，渲染层/路由/记账一个字都不用改）。
     为什么必须钉在主进程这一层：渲染层每次 saveSessions 都回传**它自己那份明文**（落盘副本它拿不到），
     所以掩码只有在这儿才「翻不了案」—— 与临时会话过滤、密钥加密是同一个理由（见陷阱 49 第 ③ 条）。
     顺序要紧：**先掩码再加密**（下面 encryptSessions 那一支会把 out.sessions 换成密文）。
     掩码抛错一律不吞（与加密失败同一套：由 saveNow 收住 → 记 lastSaveError、什么都不写）——
     宁可这次不落盘，也不静默把凭证写进磁盘。 */
  if (out.settings.maskSecretsOnSave !== false) {
    const r = secrets.maskSessions(out.sessions);
    /* 设置里的**全局**系统提示词同样会落盘、也同样会被粘进凭证（批次 30）：与正文同一条规矩 ——
       只掩落盘副本，内存态照旧明文（发送链路一个字都不用改）。
       代价说清楚：提示词里真写了 key，重启后读到的是那个占位符（设置页看得见）——
       宁可用户看见「这里被换掉了」，也不把凭证留在磁盘上（这正是写库掩码存在的理由）。 */
    const g = secrets.maskText(out.settings.systemPrompt || '');
    if (g.total) {
      out.settings.systemPrompt = g.text;
      r.total += g.total;
      for (const k of Object.keys(g.byKind)) r.byKind[k] = (r.byKind[k] || 0) + g.byKind[k];
    }
    lastMask = { total: r.total, byKind: r.byKind };
  } else {
    lastMask = { total: 0, byKind: {} }; // 关掉时归零：别报一个没发生的数
  }
  const s = out.settings;
  s.aliyunAkSecret = encryptSecret(s.aliyunAkSecret);
  s.apiKey = encryptSecret(s.apiKey);
  if (Array.isArray(s.providers)) for (const p of s.providers) p.apiKey = encryptSecret(p.apiKey);
  // 会话历史加密（隐私批次 6）：开着就把数组换成密文，并**把明文字段清空**（否则等于没加密）。
  // 加密失败一律抛（由 saveNow 收住 → 记 lastSaveError、什么都不写）：**绝不静默回落明文**，
  // 那会让用户以为历史是加密的。锁定态下反而要把原始密文原样放回（双保险，正常情况下 saveNow 根本不写）。
  if (sessionsLocked) {
    out.sessions = [];
    out.sessionsEnc = lockedCipher;
  } else if (s.encryptSessions) {
    const r = encryptSessionsForDisk(out.sessions);
    if (!r.ok) throw new Error(r.error);
    out.sessions = [];
    out.sessionsEnc = r.value;
  }
  return out;
}

// 原子写：tmp + rename；失败时清掉 tmp（别把半成品留在磁盘上）
function writeAtomic(payload, target = filePath) {
  const tmp = target + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    // 0600（隐私批次 8）：store.json 含全部对话正文，默认 umask（022）下同机其他用户可读。
    // Windows 忽略 mode（无副作用）；Linux/macOS 上这一句就是「别人读不到我的聊天记录」。
    // 改的是 tmp、rename 后权限保留 —— 每次原子写都重新钉一次，不会因为某条路径漏设而退回去。
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

// 返回 true/false（不抛）：调用方有防抖定时器、退出 flush、迁移写盘三处，
// 谁都不该因为一次保存失败而把整条路径带崩（退出路径尤其如此，见 main.js 的 before-quit）。
function saveNow() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (sessionsLocked) {
    // 锁定态：磁盘上那份加密历史**一字不动**。宁可这次改动不落盘，也不能把历史写没。
    lastSaveError = '会话历史处于锁定态，本次保存已跳过（磁盘上的加密历史原样保留）。原因：' + lockedReason;
    return false;
  }
  const tSave0 = Date.now();
  try {
    if (dbPrimary) {
      /* 设置-only 快路径（切主题/改开关卡 4.7s 的根治）：db 真源下会话行由 upsertSession 单行写维护、
         结构性操作走 setSessions 全量行写 —— setSettings 根本不动会话。可原来这里照样 diskPayload()
         整库 clone+掩码+stringify（~1.2s）再 importAll DELETE+重插全部行（~3.4s）：改一个 theme 字段
         重写 110MB，实测 4663ms。会话行没变就不许碰它们 —— 只写 settings 行（3ms）。
         掩码纪律不破：saveSettingsRow 自带 systemPrompt 掩码 + 密钥加密（与 diskPayload 同一套实现）。
         ②b 加密态不走这条：行格式/encMode 语义由整库路径统一管（加密开关翻转本来就要全量重写）。 */
      if (settingsOnlySave && !state.settings.encryptSessions) {
        settingsOnlySave = false;
        const tS = Date.now();
        const okS = saveSettingsRow();
        if (!okS) return false; // lastSaveError 已由 saveSettingsRow 记好
        settingsDirty = false; // settings 行已落盘：退出增量账销账
        lastSave = { ms: Date.now() - tS, bytes: 0, mirrorMs: 0, at: Date.now(), mode: 'db-settings' };
        streamLog.log('SAVE', 'mode=db-settings ms=' + lastSave.ms);
        lastSaveError = '';
        return true;
      }
      settingsOnlySave = false;
      const out = diskPayload(); let ok; if (out.sessionsEnc) { /* ②b 加密态：diskPayload 已把明文数组清空，逐会话密文从内存态重走「过滤+掩码+逐条加密」（与 migrateToDb 同一套，加密失败抛 → 外层 catch 什么都不写） */ const masked = structuredClone(state); masked.sessions = (masked.sessions || []).filter((x) => !(x && x.ephemeral)); if (masked.settings.maskSecretsOnSave !== false) secrets.maskSessions(masked.sessions); const rows = masked.sessions.filter((s) => s && s.id).map((s) => ({ id: String(s.id), payload: ENC_PREFIX + safeStorage.encryptString(JSON.stringify(s)).toString('base64') })); ok = storeDb.importEncryptedRows(rows, out.settings); } else { ok = storeDb.importAll(out.sessions, out.settings, ''); } if (!ok) { lastSaveError = storeDb.lastError(); return false; }
      /* db 全量路径也记一行取证（原来只有 JSON 分支记 —— 切主题卡 4.7s 时日志里一条 SAVE 都没有，
         「谁卡」只能靠猜。陷阱 82 判据①：先量。mode=db 的 ms 就是 diskPayload+importAll 的总账） */
      lastSave = { ms: Date.now() - tSave0, bytes: 0, mirrorMs: 0, at: Date.now(), mode: 'db' };
      streamLog.log('SAVE', 'mode=db ms=' + lastSave.ms);
      lastSaveError = '';
      dirtyRows.clear(); pendingFull = false; settingsDirty = false; // 全量写成功 = 盘上与内存全等：退出增量账清零
      return true;
    } // ②a/②b 真源：结构性操作全量行写，store.json 停写留快照
    const out = diskPayload();
    /* 落盘耗时取证（陷阱 82 判据①：一次保存要多久必须先量）。JSON 全量重写 + 影子镜像是
       **两份**同步全量写，只报总时长会把「谁贵」糊掉 —— 所以 writeMs / mirrorMs 分开计。
       取证自己绝不许把主路径带走：streamLog 内部全 try/catch，非 electron / 打包版静默。 */
    const t0 = Date.now();
    writeAtomic(out);
    const writeMs = Date.now() - t0;
    const t1 = Date.now();
    try { storeDb.mirror(out); } catch (e) { /* 影子绝不许把主路径带走：即使 mirror 自身漏吞了异常，也只管 JSON 已落盘这件事 */ }
    const mirrorMs = Date.now() - t1;
    let bytes = 0;
    try { bytes = fs.statSync(filePath).size; } catch {}
    lastSave = { ms: Date.now() - t0, bytes, mirrorMs, at: Date.now(), mode: 'json' };
    streamLog.log('SAVE', 'mode=json ms=' + lastSave.ms + ' writeMs=' + writeMs + ' mirrorMs=' + mirrorMs + ' bytes=' + bytes);
    dirtyRows.clear(); pendingFull = false; settingsDirty = false; // JSON 全量写成功：退出增量账清零（flush 的 JSON 路仍走全量，账只是诊断）
    lastSaveError = '';
    return true;
  } catch (e) {
    lastSaveError = errText(e);
    return false;
  }
}

/* 清除已保存的密钥（隐私批次 8）：把所有 apiKey / akSecret 抹成空并立即落盘。
   为什么需要一条专线：渲染层现在拿不到明文，保存时「空 = 不改动」（见 ipc.js settings:save 的保留语义），
   于是「我就是要删掉它」必须有个显式入口 —— 否则密钥一旦存进去就再也清不掉了（只能手改 store.json）。
   写空不需要过明文闸门（hasAnySecret 随即变假）。返回 count = 实际抹掉的处数（界面据此说话）。 */
function clearSecrets() {
  const st = state.settings;
  let count = 0;
  if (Array.isArray(st.providers)) {
    for (const p of st.providers) {
      if (!p || typeof p !== 'object') continue;
      if (p.apiKey) { p.apiKey = ''; count++; }
      delete p.hasApiKey;
    }
  }
  if (st.aliyunAkSecret) { st.aliyunAkSecret = ''; count++; }
  if (st.apiKey) { st.apiKey = ''; count++; } // 旧格式顶层字段（迁移期残留）
  const ok = saveNow();
  return { ok, count, error: ok ? '' : (lastSaveError || '落盘失败') };
}

// before-quit 时同步落盘，防止防抖窗口内的数据丢失
function flush() {
  cancelBackgroundMigration(); // 账没搬完就关库 = 带脏账退出；停表后 JSON 仍是真源，下次启动重搬（幂等）
  cancelMetaBackfill(); // 阶段④：回填没跑完就关库 = 半填的列；停表后 metaFilled 留 0，下次启动重来
  if (filePath) {
    /* 退出增量收尾（2026-12「关闭慢」）：db 真源 + 未加密 + 无结构性待办 → 只补脏行/settings，
       不 materializeAll、不整库 clone/掩码/stringify、不 importAll 重插全部行。
       占位行（metaOnly）盘上字节原样 —— 启动只读摘要省下的成本不再在退出这一刻全还回去。
       任何一步不对（行读不到/写失败/账对不上）→ 回落 saveNow 全量老路（宁可慢，不可漏）。
       加密库 / JSON 老路 / 锁定态 / pendingFull：逐字走旧路，零行为变化。 */
    if (!(dbPrimary && !sessionsLocked && !state.settings.encryptSessions && !pendingFull && flushIncremental())) saveNow();
  }
  storeDb.close(); // 影子库退出前 checkpoint + close（WAL 不 checkpoint 就 close 会留 -wal）；未开则 no-op
}

/* flush 的增量那半截（2026-12「关闭慢」）。返回 true=已处理（含「本来就无账可补」的零开销直通）；
   false=调用方回落 saveNow 全量。只在 db 真源 + 未加密 + 未锁定 + 无结构性待办时被调。
   三道闸（与 upsertSession 同一条纪律，不另造判据）：
   · 脏行必须还在内存里且不是占位（metaOnly）——占位行没有「没落盘的改动」可言，盘上原样；
     脏行从内存里消失了（被删/被换）而行还在盘上 → 对不上账，回落全量；
   · 行**集合**必须与盘上一致（rowsMatchSet）——不一致说明有结构性改动漏记账，回落全量；
     顺序不逐位比（新建/删除的 ord 空洞无妨），退出时 compactOrd 按内存序压实；
   · 掩码/临时会话过滤复用 sessionRowJson（与 save-one 同一套实现，陷阱 32：不造第二把尺）。 */
function flushIncremental() {
  const t0 = Date.now();
  const ids = (state.sessions || []).filter((s) => s && s.id && !s.ephemeral).map((s) => String(s.id));
  /* 三道闸松紧分工（2026-12「关闭慢」第二刀）：
     · 行**集合**必须与盘一致（rowsMatchSet）—— 有行没落盘（新建 INSERT 失败）/盘上多行（删除失败）
       都对不上账，回落全量；
     · **顺序**不再要求逐位相等：新建行 ord=数组下标、删除留 ord 空洞，读端 ORDER BY ord 的
       相对顺序仍对（removeSession 头注同一条论证）。顺序真变了（重排/导入）由下面 compactOrd
       按内存序压实 —— 只动 ord 列，payload 一个字节不动。旧版 rowsMatchOrder 把「新建一条」
       也判成对不上 → 整库重写 15–17s，正是用户报的「关闭慢」。 */
  if (!storeDb.rowsMatchSet(ids)) return false; // 行集合对不上：有结构性改动漏记账，全量兜底
  const rows = [];
  for (const id of dirtyRows) {
    const s = (state.sessions || []).find((x) => x && String(x.id) === id);
    if (!s) return false; // 脏行不在内存里了（被删/被换）：对不上账，全量兜底
    if (s.metaOnly === true) { dirtyRows.delete(id); continue; } // 占位行没有未落盘改动：盘上原样（销账）
    let json;
    try { json = sessionRowJson(s); } catch { return false; } // 掩码/序列化失败：全量兜底（那边会记 lastSaveError）
    if (json === null) { // 临时会话：库里也不留（与 saveSessionRow 同款）
      if (!storeDb.deleteRow(id)) return false;
      dirtyRows.delete(id);
      continue;
    }
    rows.push({ id, ord: state.sessions.indexOf(s), payload: json });
  }
  if (!rows.length && !settingsDirty) {
    /* 无账可补也要对一次顺序：新建/删除留下的 ord 空洞/并列在这里压实（只动 ord 列）。
       顺序本来就对 = 零开销直通（这正是「关闭慢」的根治点）。 */
    if (!storeDb.rowsMatchOrder(ids) && !storeDb.compactOrd(ids)) return false;
    lastSave = { ms: Date.now() - t0, bytes: 0, mirrorMs: 0, at: Date.now(), mode: 'db-flush-noop' };
    streamLog.log('QUIT_FLUSH', 'mode=noop ms=' + lastSave.ms + ' rows=' + ids.length);
    return true;
  }
  // settings 行：与 saveSettingsRow 同一套（掩码 + 密钥加密），不另造
  const st = structuredClone(state.settings);
  if (st.maskSecretsOnSave !== false) { const g = secrets.maskText(st.systemPrompt || ''); if (g.total) st.systemPrompt = g.text; }
  st.aliyunAkSecret = encryptSecret(st.aliyunAkSecret);
  st.apiKey = encryptSecret(st.apiKey);
  if (Array.isArray(st.providers)) for (const p of st.providers) p.apiKey = encryptSecret(p.apiKey);
  const ok = storeDb.flushRows(rows, JSON.stringify(st));
  if (!ok) { lastSaveError = storeDb.lastError(); return false; } // 写失败：全量兜底
  if (!storeDb.rowsMatchOrder(ids) && !storeDb.compactOrd(ids)) return false; // ord 压实失败：全量兜底（宁可慢，不可漏）
  dirtyRows.clear(); settingsDirty = false;
  lastSave = { ms: Date.now() - t0, bytes: 0, mirrorMs: 0, at: Date.now(), mode: 'db-flush' };
  streamLog.log('QUIT_FLUSH', 'mode=incremental ms=' + lastSave.ms + ' dirty=' + rows.length + ' rows=' + ids.length);
  lastSaveError = '';
  return true;
}

// 原字节备份（备份的是 JSON 文本，不能走 JSON.stringify 反序列化一遍）
// 放在使用点 migrateImages 之前：函数声明本来就会提升、行为不变，纯粹是「先因后果」好读（上上轮欠的账）
function writeAtomicRaw(buf, target) {
  const tmp = target + '.tmp';
  try {
    fs.writeFileSync(tmp, buf);
    try { fs.chmodSync(tmp, 0o600); } catch {} // 同上：迁移写回的老格式副本也是完整明文会话
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/* ---------------- 图片外置迁移（v2 → v3） ----------------
   只做一件事：把消息 content 里 image_url.url 的 base64 搬进 blobs/，part 换成 blobRef。

   三条纪律：
     ① 只认「结构化 part」（type === 'image_url' 且 image_url.url 是 dataUrl）。
        **绝不扫字符串正文**：工具结果里 read_file 出来的 styles.css 正文本身就含 "data:image"
        字样（老库里 3 处），扫它等于篡改工具输出 —— 那是用户的数据，不是图片。
     ② 先写 blob 再落引用：任何一张图外置失败就整体放弃，磁盘 store.json 一个字都不动
        （已落盘的 blob 变成孤儿文件，不影响正确性，只是白占点磁盘）。
     ③ 磁盘只有两种状态：完整老格式（迁移没成功）或完整新格式（写新文件 + rename）。
        中途断电/崩溃 → 下次启动看到老格式，重跑一遍即可；已写过的 blob 按内容 hash 命中，不重写。

   备份（T1）：**每次**迁移开始前覆盖写一份 store.json.bak-pre-blobs = 当前老格式字节。
   理由：迁移失败后用户可能继续用并加图，只留「第一次那份」会让回滚丢掉中间数据。
   迁移成功后 version = 3，下次启动不再进这个函数，所以备份不会被再碰。 */
function externalizeImages(sessions) {
  const out = { ok: true, count: 0, chars: 0, bytes: 0, error: '' };
  for (const s of sessions) {
    if (!s || !Array.isArray(s.messages)) continue;
    for (const m of s.messages) {
      if (!m || !Array.isArray(m.content)) continue;
      for (let i = 0; i < m.content.length; i++) {
        const part = m.content[i];
        if (!part || part.type !== 'image_url') continue;
        if (part.blobRef) continue; // 已是新格式（幂等；半新半老的导入也容错）
        const url = part.image_url && part.image_url.url;
        if (typeof url !== 'string' || !url.startsWith('data:')) continue;
        const r = blobs.partFromDataUrl(url, part.name);
        if (!r.ok) {
          out.ok = false;
          out.error = `图片外置失败：${r.error}`;
          return out;
        }
        m.content[i] = r.part; // 整个 part 换掉：新 part 不含 image_url（base64 就此离开 store）
        out.count++;
        out.chars += url.length;
        out.bytes += r.ref.bytes;
      }
    }
  }
  return out;
}

function migrateImages() {
  const t0 = Date.now();
  migration = { ok: true, migrated: false, reason: '', count: 0, chars: 0, bytes: 0, ms: 0, migratedAt: null, from: diskVersion, to: SCHEMA_VERSION };
  if (!(typeof diskVersion === 'number' && diskVersion < SCHEMA_VERSION)) return; // 已是新格式 / 全新库 / 损坏库

  // ① 备份「本次迁移前一刻」的老格式字节（tmp + rename 覆盖，只留一份）
  try {
    writeAtomicRaw(fs.readFileSync(filePath), filePath + BACKUP_SUFFIX);
  } catch (e) {
    migration.ok = false;
    migration.reason = '备份 store.json 失败：' + errText(e);
    return;
  }

  // ② 在克隆上做外置：中途失败时内存态仍是完整老格式（不会半迁移）
  let next;
  try {
    next = structuredClone(state.sessions);
  } catch (e) {
    migration.ok = false;
    migration.reason = '会话数据复制失败：' + errText(e);
    return;
  }
  const r = externalizeImages(next);
  if (!r.ok) {
    migration.ok = false;
    migration.reason = r.error;
    migration.count = r.count;
    return; // 磁盘未动 → 下次启动自动重试
  }

  // ③ 所有 blob 落地后才写 store.json（先写 blob 再落引用）；改成 v3 才算迁移完成
  const prevSessions = state.sessions;
  const prevVersion = state.version;
  state.sessions = next;
  state.version = SCHEMA_VERSION;
  try {
    if (dbPrimary) { const ok = saveNow(); if (!ok) throw new Error(lastSaveError || '写入 store.db 失败'); } else writeAtomic(diskPayload()); // ②b：db 真源时外置结果写 db（JSON 停写留快照）
  } catch (e) {
    state.sessions = prevSessions; // 回滚内存态：老格式照常可用，下次启动重试
    state.version = prevVersion;
    migration.ok = false;
    migration.migrated = false;
    migration.reason = '写入 store.json 失败：' + errText(e);
    return;
  }
  diskVersion = SCHEMA_VERSION;
  if (dbPrimary) storeDb.setMeta('storeVersion', String(SCHEMA_VERSION)); // ②b：外置完成后 db 格式版本推进到 3（否则下次启动重迁）
  migration = { ok: true, migrated: true, reason: '', count: r.count, chars: r.chars, bytes: r.bytes, ms: Date.now() - t0, migratedAt: Date.now(), from: prevVersion, to: SCHEMA_VERSION };
}

/* 学习功能退役迁移（2026-12，用户拍板「学习功能是个半残功能我想砍了」）：
   老库里的 mode:'study' 会话摘掉标记、降级成普通会话 —— 那段学习规矩**逐字保留**为
   会话自定义提示词（用户改过的追加也在里面，丢用户输入不可恢复）。不摘的话主进程/渲染层
   都不再认识这个标记，侧栏徽标与工具边界却还可能按老语义走，同一屏两种说法。
   只动 mode 一个字段：不碰正文、不碰时间戳（这不是一次用户编辑）。
   落盘走与 migrateImages 同一条纪律：db 真源 saveNow / JSON 老路 writeAtomic；写失败内存态保留、
   下次启动重试（幂等：摘过的行没有 mode，第二遍 0 条 0 写）。锁定态不写盘（saveNow 自己拒）。 */
function migrateStudyMode() {
  if (!Array.isArray(state.sessions)) return { count: 0 };
  const hit = state.sessions.filter((s) => s && s.mode === 'study');
  if (!hit.length) return { count: 0 };
  try {
    /* 懒路占位行的正文还在 db 里：逐行真身化再摘标（同 migrateToDb 的 materializeAll 先例）。
       读回失败 = 这次不摘（内存/盘上都保留老标记，下次启动重试），绝不拿占位 [] 写行。 */
    for (const s of hit) materializeSession(s);
    if (!state.sessions.some((s) => s && s.metaOnly === true)) lazyRows = false; // 全部真行化后不再付读回成本（同 materializeAll）
    for (const s of hit) delete s.mode;
    if (dbPrimary) saveNow(); else writeAtomic(diskPayload());
  } catch (e) {
    // 失败不阻断启动：盘上老标记下次启动再摘（幂等）
    console.error('[store] 学习标记退役落盘失败（下次启动重试）：', errText(e));
  }
  return { count: hit.length };
}

// 导入路径用：把渲染层读来的会话数组里的内嵌图片先外置，再把结果交回渲染层 push。
// 走和启动迁移同一个 externalizeImages（只认结构化 part、先写 blob 再落引用）——两条路不许有第二套逻辑。
function externalizeForImport(sessions) {
  if (!Array.isArray(sessions)) return { ok: false, error: '会话数据不是数组' };
  let clone;
  try {
    clone = structuredClone(sessions);
  } catch (e) {
    return { ok: false, error: '会话数据复制失败：' + errText(e) };
  }
  const r = externalizeImages(clone);
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, sessions: clone, count: r.count };
}

// 迁移状态（界面黄色提示条 / store-doctor 体检用）：ok=false 时 reason 必有内容
function getMigrationStatus() {
  return Object.assign({}, migration);
}

/* 官方余额快照（2026-12 计量面板重做，用户「能不能把 deepseek 或者千问等官网的数据统计下来」）：
   看板顶部摆「官方账户余额」—— 那是官网的真数，本地估算只是参考。快照存 settings.usageBalance
   （按 providerId 键），开看板先读快照秒显，后台刷新再更新。**只存余额数字与时间戳，不存任何密钥**。
   走 setSettings 同一条落盘路（settings-only 快路径），不另造写入口。 */
function setBalanceSnapshot(providerId, snap) {
  const pid = String(providerId || '').trim();
  if (!pid || !snap || typeof snap !== 'object') return;
  const table = Object.assign({}, state.settings.usageBalance || {});
  table[pid] = {
    ok: snap.ok === true,
    available: snap.ok ? String(snap.available == null ? '' : snap.available) : '',
    currency: String(snap.currency || 'CNY'),
    cash: snap.ok && snap.cash != null ? String(snap.cash) : '',
    error: snap.ok ? '' : String(snap.error || '').slice(0, 200),
    at: Date.now(),
  };
  setSettings({ usageBalance: table });
}

/* 孤儿余额快照清理（2026-12）：看板上会留一行「名字是一串 id」的僵尸余额（现场：p1797335720912 ¥31.53，
   时间戳停在删接口那天）。原因：快照按 providerId 存，删接口只改 providers、没人清快照键 ——
   那行再也不会被刷新（刷新只遍历现存 providers），却照样画出来，用户认不出它是什么服务商。
   判据 = 「现存接口 id 白名单」：不在名单里的键是孤儿，摘掉；'(settings)' 是 balance:fetch 在
   「一个接口都没有」时的 pid 回落槽（见 ipc.js balance:fetch），**只在真的没有接口时才留** ——
   有接口时它还留着就又是一个永不刷新的僵尸（显示成「当前接口」）。
   返回被摘掉的键（诊断/测试用）。落盘走 setSettings 同一条路；persist:false 时只收内存，
   留给下一次真保存一并写（调用方要「只收内存不落盘」时用）。
   2026-12 加严：留谁 = **查得到官方余额**的那些（一把尺见 shared/balance-kind.js），不再是「id 还在
   providers 里」。空条目 / 自建网关 / 本机那些键若是旧版本「不认识就当阿里云」查回来的，那数字是
   **别人家**的（报障现场：看板一行「未填写 Base URL ¥14.28」，与「阿里云百炼」那行一模一样）——
   留着就是一行认不出是谁的假余额，一并摘掉。 */
function pruneBalanceSnapshots(opts) {
  const table = state.settings.usageBalance;
  if (!table || typeof table !== 'object') return [];
  const providers = Array.isArray(state.settings.providers) ? state.settings.providers : [];
  const keep = new Set(providers.filter((p) => p && p.id && balanceKind.balanceKindOf(p.baseUrl)).map((p) => String(p.id)));
  if (!providers.some((p) => p && p.id)) keep.add('(settings)');
  const removed = Object.keys(table).filter((k) => !keep.has(k));
  if (!removed.length) return [];
  const next = {};
  for (const [k, v] of Object.entries(table)) if (keep.has(k)) next[k] = v;
  if (opts && opts.persist === false) state.settings.usageBalance = next;
  else setSettings({ usageBalance: next });
  return removed;
}

// 用量聚合缓存 v2（2026-12 计量面板重做第二刀，用户「一样的卡和废」）：
// v1 缓存**整库聚合结果**、任一会话写入就整体作废 —— 真实用法是「聊几句→开看板」，
// 每次打开都撞上作废 → 整库 486M tokens 的正文逐行借读重算，命中率≈0，等于没缓存。
// v2 改**按会话增量**：缓存每会话的 token 分桶（raw，不含钱）+ 行指纹；开看板只重读
// 「指纹变了的」那几条会话（通常=刚聊的那条），其余直接用缓存桶合并。
// · 钱不缓存：每次按现价目表现算（改价立即生效，历史账重算）；
// · 指纹 = 占位行 id:len（readRowStamps：只 id + octet_length(payload)，不拉正文也不读尾部列）；真行（已加载）用对象身份 ——
//   写入口一律整对象替换（upsertSession 的 state.sessions[i]=session），身份变了就是内容变了；
//   外部直接改 db 由 len 兜住（与 v1 同一条防线：读不回/删行要能说话，不掩盖损坏）；
// · setSessions/init 仍整体作废（整库替换/换库，旧桶不可信）；upsert/remove 不作废 ——
//   靠指纹自然失效，这正是治「卡」的关键（每发一条消息不再连坐全库）。
let usageSessionCache = null; // Map<sessionId, { sig, raw }>；raw = aggregateSessionRaw 的产物
function invalidateUsageCache() { usageSessionCache = null; }
/* 行指纹表：懒路用 readRowStamps（id → 行长，octet_length 极轻查询），真行没有占位行不需要 len。
   读不回返回 null → 本次不作任何命中（宁可重算，重算时借读会抛错说话）。 */
function usageRowLens() {
  if (!lazyRows) return new Map();
  const rows = storeDb.readRowStamps(); // 只 id+行长（octet_length，O(1)）——见 store-db 注释，别换回 readRowMeta
  if (!Array.isArray(rows)) return null;
  const m = new Map();
  for (const r of rows) m.set(String(r.id), r.len);
  return m;
}
function usageSigOf(session, lens) {
  if (session && session.metaOnly === true) return 'meta:' + (lens ? lens.get(String(session.id)) : '?');
  return session; // 真行：对象身份即指纹（写入口整对象替换；同对象=内容没经写入口变过）
}

// 用量聚合：按天/按会话统计 tokens 和估算费用（v2：按会话增量 + 现价重算）

function getUsageStats() {
  /* 占位行的 messages 是 []，直接聚合 = 把用量算成 0（撒谎）。指纹没变的会话用缓存桶
     （不读正文）；变了的才借读重算；读不回就抛给调用方（ipc 收住回 {ok:false}），绝不报假账。 */
  const table = state.settings.pricing || DEFAULT_PRICING;
  const lens = usageRowLens(); // null = 元数据读不回：本次全部重算（借读会抛错说话）
  if (!usageSessionCache) usageSessionCache = new Map();
  const cache = usageSessionCache;
  const liveIds = new Set();
  const raws = [];
  for (const placeholder of state.sessions) {
    if (!placeholder || !placeholder.id) continue;
    const id = String(placeholder.id);
    liveIds.add(id);
    const sig = usageSigOf(placeholder, lens);
    const hit = lens && cache.get(id);
    if (hit && hit.sig === sig) { raws.push(hit.raw); continue; } // 指纹没变：不读正文
    let session = placeholder;
    if (placeholder.metaOnly === true) {
      session = storeDb.readRow(placeholder.id);
      if (!session || typeof session !== 'object') throw new Error('占位行读回失败（id=' + placeholder.id + '）：' + (storeDb.lastError() || '行不存在或已损坏'));
      if (String(placeholder.title || '').trim()) session.title = placeholder.title;
    }
    const raw = aggregateSessionRaw(session);
    cache.set(id, { sig: usageSigOf(placeholder, lens), raw });
    raws.push(raw);
  }
  for (const id of cache.keys()) if (!liveIds.has(id)) cache.delete(id); // 删掉的会话不留桶
  return priceUsageRaws(raws, table);
}

/* 一条会话的原始账（raw，不含钱）：逐条 usage 记 {mkey, date, input, output, cache, isMsg}。
   钱每次现算（priceUsageRaws）—— 缓存桶里若存钱，改价就得作废全部桶（v1 的死法）。
   entries 是**唯一一份账**：天/会话/模型三个维度都从它投影，不另攒平行桶（两份迟早分叉）。
   cache = 缓存命中输入 tokens（usage.cache_prompt_tokens，chat-service 归一 DeepSeek
   prompt_cache_hit_tokens / OpenAI 系 prompt_tokens_details.cached_tokens）；老消息没有 → 0，
   全按 input 价计（估高不估低）。date 用本地时区（官方账单按北京时间自然日切）。 */
function aggregateSessionRaw(session) {
  const raw = { id: session.id, title: session.title || '未命名', entries: [] };
  const addEntry = (usage, model, pid, timestamp, isMsg) => {
    const input = usage.prompt_tokens || 0;
    const output = usage.completion_tokens || 0;
    if (!input && !output) return;
    const cache = Math.min(input, usage.cache_prompt_tokens || 0); // 钳住：命中不可能超过总输入
    const d = new Date(timestamp || 0);
    const date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    raw.entries.push({
      mkey: priceBook.pkOf(pid, model) || '(未知模型)',
      model: model || '', providerId: pid || '',
      modelFallback: !model, // 消息没模型章、回落了「当前设置的模型」：桶键不固化，计价时按现设置解析
      date, input, output, cache, isMsg: !!isMsg,
    });
  };
  for (const msg of (session.messages || [])) {
    if (!msg.usage) continue;
    addEntry(msg.usage, msg.model || state.settings.model || '', msg.providerId || '', msg.createdAt || 0, true);
  }
  /* 标题请求的账：真实计费调用，聚进全部维度但不算「消息数」。 */
  const tu = session.titleUsage;
  if (tu && (tu.prompt_tokens || tu.completion_tokens)) {
    addEntry(tu, tu.model || state.settings.model || '', tu.providerId || '', tu.at || session.updatedAt || 0, false);
  }
  return raw;
}

/* raw 账 + 现价目表 → 看板 stats。每次现算（改价立即生效，历史账重算）。
   查价键回落与旧口径逐分相同：有章查 pk、pk 没配回落裸键；没章只剩裸键。
   费用 = 未命中输入×input + 命中输入×cacheInput（没配 cacheInput 回落 input 价）+ 输出×output。
   每条 entry 的钱只算一次，天/会话/模型/总额四处记同一个数（不许各算各的）。 */
function priceUsageRaws(raws, table) {
  const stats = {
    byDay: {}, bySession: {}, byModel: {},
    totalInput: 0, totalOutput: 0, totalCost: 0,
    unpricedInput: 0, unpricedOutput: 0,
    cacheHitInput: 0, // 命中缓存的输入 tokens（看板明说：这部分按折扣价计）
    pricing: table,
    usageBalance: state.settings.usageBalance || {},
  };
  for (const raw of raws) {
    const sb = { title: raw.title, input: 0, output: 0, cost: 0, messages: 0, priced: false };
    stats.bySession[raw.id] = sb;
    for (const e of raw.entries) {
      /* 没模型章的老消息：桶键记的是聚合那一刻的回落值 —— 缓存桶若固化它，之后改
         settings.model 就对不上账（test-store-lazy [19] 抓到的真回归）。这里按现设置重解析，
         与旧实现（每次聚合现回落）逐字一致。有章的消息不受影响。 */
      const model = e.modelFallback ? (state.settings.model || '') : e.model;
      const mkey = e.modelFallback ? (priceBook.pkOf(e.providerId, model) || '(未知模型)') : e.mkey;
      const { providerId, model: km } = priceBook.splitKey(mkey);
      const hit = priceBook.resolvePrice(table, km, providerId);
      const price = (hit && hit.price) || { input: 0, output: 0, currency: 'CNY' };
      const ci = price.cacheInput != null ? price.cacheInput : (price.input || 0);
      const cost = ((e.input - e.cache) / 1000000) * (price.input || 0)
        + (e.cache / 1000000) * ci
        + (e.output / 1000000) * (price.output || 0);
      // 天
      if (!stats.byDay[e.date]) stats.byDay[e.date] = { input: 0, output: 0, cost: 0 };
      stats.byDay[e.date].input += e.input;
      stats.byDay[e.date].output += e.output;
      stats.byDay[e.date].cost += cost;
      // 会话
      sb.input += e.input; sb.output += e.output; sb.cost += cost;
      if (e.isMsg) sb.messages++;
      if (hit) sb.priced = true; // 查到价就算已计价（免费模型 0 价也算）
      // 模型（键与查价同一条回落链：命中 pk 用 pk，回落裸键用裸键，没模型归「(未知模型)」）
      const key = hit ? hit.key : (model || '(未知模型)');
      if (!stats.byModel[key]) stats.byModel[key] = { model, providerId: e.providerId, input: 0, output: 0, cost: 0, messages: 0, priced: false };
      const mb = stats.byModel[key];
      mb.input += e.input; mb.output += e.output; mb.cost += cost;
      if (e.isMsg) mb.messages++;
      if (hit) mb.priced = true;
      // 总额
      stats.totalInput += e.input; stats.totalOutput += e.output; stats.totalCost += cost;
      stats.cacheHitInput += e.cache;
      if (!hit) { stats.unpricedInput += e.input; stats.unpricedOutput += e.output; }
    }
  }
  return stats;
}

module.exports = { init, get, setSettings, setSessions, upsertSession, removeSession, scheduleSave, saveNow, flush, clearSecrets, getUsageStats, getMigrationStatus, externalizeForImport, isSecure: encryptionAvailable, hasAnySecret, plaintextRefusal, checkSecretsStorable,
  getSessionFull, sessionsFull, sessionCountsLite, // 阶段④：占位行按需读回（session-load 懒路 / 全正文消费方）；Lite = 总览计数快路径（2026-12「开设置慢」第三刀）
  isLazyRows: () => lazyRows, // 诊断/测试：本次 load 是否走了「只读摘要」
  startMetaBackfill, cancelMetaBackfill, // 阶段④：老库元数据列的一次性后台回填（main.js 启动后调）
  closeShadow: () => storeDb.close(), // 释放影子库句柄：init 过临时 userData 又要删目录的调用方（如 test-idle [J]）先调它，否则 Windows 上 SQLite 句柄锁住目录 → rmSync EPERM
  enableDbPrimary, disableDbPrimary, isDbPrimary, startBackgroundMigration, migrationPending, cancelBackgroundMigration, // 阶段 ②a：opt-in 切 SQLite 真源（未加密路径）+ 回滚开关
  // 会话历史加密（隐私批次 6）
  sessionsEncryptRefusal, checkSessionsEncryptable, decryptSessions, encryptSessionsForDisk,
  isSessionsLocked: () => sessionsLocked, lockedReason: () => lockedReason, lockedCipher: () => lockedCipher,
  lastSaveError: () => lastSaveError,
  // 落盘耗时账（陷阱 82 判据①）：{ ms, bytes, mirrorMs, at, mode }。只读诊断，不进 store
  lastSaveStats: () => Object.assign({}, lastSave),
  // 写库掩码（隐私批次 10）：最近一次落盘掩掉了几处（按 kind 分）。0 是真话（可能确实没命中）
  maskedOnDisk: () => lastMask,
  // 内置价目表增量补齐（2026-12）：导出给测试钉「只补缺键、用户价不动」的语义
  fillBuiltinPricing,
  setBalanceSnapshot,
  pruneBalanceSnapshots };
