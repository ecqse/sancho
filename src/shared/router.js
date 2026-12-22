// src/shared/router.js — 智能模型路由核心（纯函数：无 IO、无状态、不读配置）
//
// 一份真源三处用：
//   · 渲染层  index.html <script src="../shared/router.js"> → window.SanchoRouter
//             （发送前的决策必须在渲染层做：truncateHistory / singleRoundGuard 都在那里算，
//              主进程若偷偷把模型换成窗口更小的那个，渲染层算出来的「装得下」就成了谎话）
//   · 主进程  require('./router')（无界面路径 / 后续批量任务复用）
//   · 单测    test/test-router.js（纯 node，不需要 electron）
//
// 决策顺序（命中即返回，短路）：
//   L0 钉住模型（用户手动选的）              → source: explicit
//   L1 用户自定义规则（正则 → 指定模型）      → source: rule
//   L2 硬约束过滤（要看图 / 上下文装不下）    → 出局，不参与排序
//   L3 粘性 / 防抖（同任务沿用上一轮模型）    → source: sticky
//   L4 能力门槛 + 成本择优                  → source: heuristic
//
// L4 为什么不用「加权求和打分」：quality 与 cost 量纲不同（能力差通常只有 0.05~0.25，
// 而相对成本能差 10 倍），权重一调结论就翻，且没法跟用户解释。
// 改成就地可读的字典序：先看能力（门槛内），再挑最便宜/最快的——
//   optimize=quality  门槛 0.02（几乎只要最强的）
//   optimize=balanced 门槛 0.15（够用就行，省下的钱是真的）
//   optimize=cost     门槛 0.35（能吃下这活的最便宜模型）
// 同档（成本+延迟相同）再往下怎么分？旧实现是排序末位 a.model < b.model（名字的代码单元序）
// —— 确定但**无语义**：最便宜那一档常常几十个模型并列（标定实测阿里线 89 个），谁赢全看字母表。
// 现在换成语义明确的**价目表偏好序**（policy.prefer：你在价目表里列过的模型优先、按表中先后）；
// 「同档沿用上一轮」则从比较器里挪出来，成为排序之后的一个显式步骤（见 pickWinner）。
//
// 另两条安全网：① 显式 supportsVision 永远压过「模型名的猜测」（声明来自设置窗那几行，见 parseVisionCaps）；
// ② 硬约束全部落空时返回 ok:false（调用方保持当前模型），绝不赌一个更不合适的模型顶上。
// 上下文窗口只做硬过滤，不去「挑窗口」：真源是渲染层 CONTEXT_WINDOWS，不重复实现第二把尺。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoRouter = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 一、任务类型与信号表
   * ------------------------------------------------------------------ */

  const TASK_TYPES = ['vision', 'debug', 'code', 'math', 'reasoning', 'writing', 'translate', 'summarize', 'extract', 'agent', 'chat'];

  const TASK_LABELS = {
    vision: '看图',
    debug: '故障排查',
    code: '写代码',
    math: '数学计算',
    reasoning: '推理分析',
    writing: '写作',
    translate: '翻译',
    summarize: '摘要总结',
    extract: '信息抽取',
    agent: '多步执行',
    chat: '闲聊',
  };

  // 同分时的取舍顺序：越靠前越「专」——宁可把一条带报错的消息当 debug，也别当闲聊。
  const TASK_PRIORITY = TASK_TYPES;

  // 每个任务类型的信号：正则 + 权重（权重 = 这个词有多专指；2 分就算「一眼看出」）。
  // 只做字面特征判断，不调模型：路由本身不能变成又一层延迟和成本。
  const SIGNALS = [
    {
      task: 'debug', w: 1.0,
      pats: [
        /\b(traceback|stack ?trace|typeerror|referenceerror|syntaxerror|rangeerror|exception|nullpointer|segfault|error:)\b/i,
        /报错|错误信息|异常|堆栈|崩溃|闪退|不生效|没反应|跑不起来|为什么失败|排查|定位问题/,
      ],
    },
    {
      task: 'code', w: 0.9,
      pats: [
        /```/,
        /\b(function|class|import|export|const|let|var|def|public|private|interface|async|await)\b/,
        /写(个|一个|一段)?(函数|脚本|正则|sql|组件|接口|类|方法|接口)/i,
        /重构|代码|实现一下|补丁|单元测试/i,
        /\.(js|ts|tsx|jsx|py|java|go|rs|cs|cpp|c|h|css|html|json|ya?ml|sh|ps1|sql)\b/i,
      ],
    },
    {
      task: 'math', w: 1.0,
      pats: [
        /\d\s*[+\-*/^=]\s*\d/,
        /证明|求解|求导|积分|方程|矩阵|概率|排列组合|通项|不等式/,
        /\$[^$\n]{2,}\$/,
      ],
    },
    {
      task: 'reasoning', w: 0.9,
      pats: [
        /为什么|推理|推导|论证|逻辑|因果/,
        /分析一下|权衡|怎么选|如何选择|利弊|优劣|区别在哪/,
      ],
    },
    {
      task: 'writing', w: 0.9,
      pats: [
        /写(一篇|一段|一份|一则|条)?(短文|作文|文案|文章|邮件|报告|演讲稿|周报|日报|介绍|故事|诗|朋友圈|小红书|公众号)/,
        /写(一)?(篇|段|份|则)/, // 「写一篇关于秋天的短文」这类：光看名词抓不住，量词才是信号
        /润色|改写|起(个|一个)?(名字|标题)|拟(个|一个)?标题/,
      ],
    },
    {
      task: 'translate', w: 1.2, // 专指度最高：看到「翻译」基本不用猜别的
      pats: [/翻译|译成|中译英|英译中|translate|用(英语|英文|日语|中文|韩语)怎么说/i],
    },
    {
      task: 'summarize', w: 1.2,
      pats: [/总结|摘要|概括|提炼|划重点|tl;?dr|summar/i],
    },
    {
      task: 'extract', w: 1.2,
      pats: [/提取|抽取|筛出|转成\s*(json|表格|csv)|结构化|字段(抽|提)/i],
    },
    {
      task: 'agent', w: 0.9,
      pats: [
        /帮我(查|跑|搜|看|打开|下载|执行|装|部署)/,
        /先.{0,12}再.{0,12}(然后|最后)?/,
        /\d+\s*步(走|骤)|多步|整个流程|一套流程/,
      ],
    },
    {
      task: 'chat', w: 0.8,
      pats: [/^(你好|您好|hi|hello|在吗|谢谢|多谢|辛苦了|嗯|好的|哈哈|早|晚上好|再见)/i],
    },
  ];

  const LONG_TEXT_CHARS = 4000; // 超长输入：没有别的强信号时按「摘要/问答」处理
  const STRENGTH_FULL = 2;      // 2 分 = 强度满格（约等于两条信号同时命中）

  /* ------------------------------------------------------------------ *
   * 二、模型家族能力表（按模型名正则映射）
   * ------------------------------------------------------------------ */

  // 顺序即优先级：先匹配到的家族胜出（reason > frontier > strong > cheap > default）。
  // 设计成「家族」而不是逐个模型：新增模型通常落在已知家族里，不用改代码。
  const FAMILIES = [
    {
      name: 'reason', cost: 0.85, latency: 1.0, // 慢而贵，但数学/推理最强
      re: /(^|[-_/])(o1|o3|o4)([-_]|$)|deepseek-?r1|qwq|thinking|reasoner/i,
      caps: { code: 0.90, debug: 0.85, math: 0.98, reasoning: 0.98, writing: 0.60, translate: 0.60, summarize: 0.70, extract: 0.70, agent: 0.75, chat: 0.50, vision: 0.40 },
    },
    {
      name: 'frontier', cost: 1.00, latency: 0.90,
      // 代际数字必须容忍：旧正则 `qwen-?max` 撞上 `qwen3.8-max` 就在版本号处断掉 → 旗舰掉进 default，
      // code 0.60 反而**低于**便宜一个数量级的 qwen-plus（strong 0.92）——「写代码」的答案与用户的付费
      // 行为相反（CODEMAP ⚡ 标定结论）。所以让版本段 [\w.-]* 被吃掉：
      //   qwen-max / qwen2.5-max / qwen3-max / qwen3.8-max
      //   deepseek-v3 / deepseek-v3.1 / deepseek-v4-pro（子串命中即可，-pro 不必单列）
      //   glm-4-plus / glm-5.3-plus、gemini-2.5-pro / gemini-3-pro
      // 注意**别**放宽成裸 `max`：MiniMax 整族会被吸进 frontier（它现在落在 cheap，是标定里同价档的主力）。
      re: /opus|sonnet|gpt-5|gpt-4\.5|gemini[\w.-]*pro|qwen[\w.-]*max|glm[\w.-]*plus|deepseek-v[0-9][0-9.]*/i,
      caps: { code: 0.97, debug: 0.96, math: 0.92, reasoning: 0.95, writing: 0.95, translate: 0.93, summarize: 0.92, extract: 0.93, agent: 0.95, chat: 0.90, vision: 0.93 },
    },
    {
      name: 'strong', cost: 0.45, latency: 0.55,
      // 同理容忍代际：qwen-plus / qwen2.5-plus / **qwen3-coder-plus**（coder 款列在 plus 档，不该掉进 default）
      re: /gpt-4o(?!-mini)|gpt-4-turbo|gpt-4\.1(?!-nano)|qwen[\w.-]*plus|glm-4(?!-plus)|deepseek-chat|kimi|moonshot|ernie-4/i,
      caps: { code: 0.92, debug: 0.90, math: 0.86, reasoning: 0.88, writing: 0.90, translate: 0.90, summarize: 0.90, extract: 0.90, agent: 0.88, chat: 0.88, vision: 0.80 },
    },
    {
      name: 'cheap', cost: 0.08, latency: 0.20, // 便宜快；翻译/摘要这类「确定性任务」用它最划算
      re: /mini|nano|haiku|flash|air|lite|small|turbo|\b[1-9]b\b|qwen-turbo/i,
      caps: { code: 0.80, debug: 0.72, math: 0.70, reasoning: 0.72, writing: 0.80, translate: 0.85, summarize: 0.85, extract: 0.83, agent: 0.70, chat: 0.85, vision: 0.50 },
    },
    {
      name: 'default', cost: 0.30, latency: 0.45, re: null, // 名字认不出来（自建网关 / 中转别名 / mock）：不吹不黑
      caps: { code: 0.60, debug: 0.55, math: 0.55, reasoning: 0.55, writing: 0.60, translate: 0.70, summarize: 0.70, extract: 0.65, agent: 0.55, chat: 0.70, vision: 0.40 },
    },
  ];

  // 名字里带视觉字样的，视觉能力直接抬到 0.9——不管它落在哪个家族
  const VISION_NAME_RE = /vl|vision|omni|multimodal|多模态/i;
  const VISION_MIN = 0.6; // 低于这条线又没显式声明 supportsVision 的，看图任务一律不选

  const capsCache = new Map();

  function familyOf(modelId) {
    const id = String(modelId || '');
    for (const f of FAMILIES) if (f.re && f.re.test(id)) return f;
    return FAMILIES[FAMILIES.length - 1];
  }

  // 返回能力表副本（带缓存）：调用方改不坏内部状态
  function capsOf(modelId) {
    const id = String(modelId || '');
    let caps = capsCache.get(id);
    if (!caps) {
      const f = familyOf(id);
      caps = Object.assign({}, f.caps);
      if (VISION_NAME_RE.test(id)) caps.vision = Math.max(caps.vision, 0.90);
      capsCache.set(id, caps);
    }
    return Object.assign({}, caps);
  }

  function costOf(modelId) { return familyOf(modelId).cost; }
  function latencyOf(modelId) { return familyOf(modelId).latency; }
  function familyNameOf(modelId) { return familyOf(modelId).name; }
  function capabilityOf(modelId, task) {
    const c = capsOf(modelId)[task];
    return c != null ? c : 0.5;
  }

  /* ------------------------------------------------------------------ *
   * 二·四、视觉能力显式声明（设置窗那几行字 ↔ 结构化表）
   * ------------------------------------------------------------------ */
  // 名字能看出视觉能力的（vl|vision|omni|multimodal）不必声明 —— 但「看名字」终究是猜，两头都会猜错：
  //   · 猜漏：旗舰名字里没有视觉线索 → 带图那一轮被 L2 硬约束换掉（标定实测 94/485 张图的轮次全被换走）；
  //   · 猜多：名字像多模态、实际收不了图的（自建网关只挂了文本栈）被顶上去 → chat/completions 直接报错。
  // 所以开一条**显式**通道。键是**模型名**不是 pk：视觉能力是模型自身的属性（同一个模型换条线路，
  // 能收图的还是能收图），而 providerId 是自动生成的（p1789…），用户根本敲不出来。
  //   模型名      = 它支持看图（supportsVision: true）
  //   !模型名     = 它不支持看图（supportsVision: false，名字再像多模态也不选它；全角 ！ 同样认）
  // 键有两种粒度（P0.5-6）：`模型名` = 全局；`providerId::模型名` = 只对那一条接口生效
  // （pk 优先于裸名）。同名模型在两条线上一条能看图、一条不能时，只有按 pk 才说得清 ——
  // 与「按 pk 计价」是同一条优先级。
  // 未出现在表里的模型 = 没有声明 → 调用方不给候选加 supportsVision → 判定层照旧按名字猜（升级前后逐轮相同）。
  // 一行写错（只有 ! / 只有空白）静默跳过、同名后写的覆盖先写的：不因一行写错拦掉整个保存 —— 与 parseRuleText 同一纪律。
  function parseVisionCaps(text) {
    const out = {};
    for (const raw of String(text == null ? '' : text).split('\n')) {
      let line = raw.trim();
      if (!line) continue;
      let yes = true;
      if (line[0] === '!' || line[0] === '！') { yes = false; line = line.slice(1).trim(); }
      if (!line) continue;
      out[line] = yes; // 同名后写的覆盖先写的（最后一行说了算）
    }
    return out;
  }

  // 结构化表 → 设置窗文本。非布尔值一律不写出去（脏表不许在设置窗里显示成 "undefined"）
  function formatVisionCaps(caps) {
    if (!caps || typeof caps !== 'object') return '';
    return Object.keys(caps)
      .filter((k) => k && typeof caps[k] === 'boolean')
      .map((k) => (caps[k] ? k : '!' + k))
      .join('\n');
  }

  // 声明表 → 「这个模型（在这一条接口上）到底支不支持看图」。查键顺序：pk（providerId::模型）→ 裸模型名
  // —— 越具体的说法越优先，与 pricing.keysFor 的优先级一致；都查不到 → undefined（调用方不加
  // supportsVision = 判定层按名字猜，那正是升级前的行为）。大小写不敏感兜底放最后：手敲的键与
  // /models 返回的常常对不上大小写。
  // ⚠ 分隔符必须与 pricing.SEP 一致，但路由层**不 require** pricing.js（共享模块之间不许有依赖方向），
  //   一致性靠 test-router 组 14 钉住。
  const VISION_PK_SEP = '::';
  function visionCapFor(caps, model, providerId) {
    const table = caps && typeof caps === 'object' ? caps : {};
    const m = String(model == null ? '' : model).trim();
    if (!m) return undefined;
    const pid = String(providerId == null ? '' : providerId).trim();
    const keys = (pid ? [pid + VISION_PK_SEP + m] : []).concat([m]);
    for (const k of keys) if (typeof table[k] === 'boolean') return table[k];
    const lows = keys.map((k) => k.toLowerCase());
    for (const k of Object.keys(table)) {
      if (typeof table[k] === 'boolean' && lows.indexOf(k.toLowerCase()) >= 0) return table[k];
    }
    return undefined;
  }

  /* ------------------------------------------------------------------ *
   * 二·五、对话 / 非对话：候选池的第一道筛子
   * ------------------------------------------------------------------ */

  // `/models` 返回的是接口的**全量**清单：语音合成/识别、图像生成、向量化、重排都在列，
  // 它们混进候选池的代价有两层 ——
  //   ① 打分不区分：名字含 mini/flash 的语音模型照样落进 cheap 家族，与对话模型同价并列，
  //      排序末位是 `a.model < b.model`（代码单元序）→ 谁被选中纯看名字排列顺序
  //      （实测：阿里线最便宜档 89 个并列里 30 个是非对话模型，现在没被选中纯属字母表靠后）；
  //   ② 真被选中时**请求直接报错**：chat/completions 收不了 tts / embedding 模型。
  // 所以剔在「进池之前」，判定层一个字都不改（L0~L4 的语义不变，只换了喂进去的池子）。
  //
  // 匹配**子串**而不是整段：`wanx2.1-t2i-turbo` 的版本号贴在标记后面，`qwen-image-edit`
  // 的 image 在中间 —— 按整段比对会漏掉一半。代价是**误伤**：`gpt-4o-audio-preview`
  // 这类名字像语音、实际能对话的模型也会被剔掉。
  // 逃生口 = 用户手选的那个模型永远进池（渲染层 routeCandidates 负责补回），
  // 名字里认不出来的（如万相的 `wan2.2-i2v-plus`）一律留给「显式声明通道」去解决，见 CODEMAP P0.5-4。
  const NON_CHAT_MARKERS = [
    'tts', 'asr', 'stt', 'speech', 'voice', 'audio', 'whisper', 'paraformer', 'sensevoice',
    'cosyvoice', 'sambert', 'embedding', 'embed', 'rerank', 'reranker',
    'image', 'video', 'wanx', 'flux', 'dall-e', 'dalle', 'stable-diffusion', 'kolors', 'sora',
    // 2026-12 生成通道批次 A：下面这批是「只产出图/视频」的厂商名，早先没进本表（名字里不含 image/video），
    // 于是它们既在生成类表里、又在对话候选池里 —— 池子把视频模型当对话模型列出来是说谎（用户手选它之后
    // 请求必然报错）。补进本表只做一件事：模型菜单里它们归到「其他非对话模型」那一节，手选逃生口照旧
    // （选中项永远进池）。两张表的一致性由 test-gen-protocol [2] 钉住。
    'kling', 'veo', 'vidu', 'seedance', 'hailuo', 'pixverse',
    'midjourney', 'cogview', 'recraft', 'seedream', 'sdxl',
  ];

  // 生成类任务的形态特征（图像/视频的 t2i、i2v、t2v 之类），子串匹配兜不住的走这里
  const NON_CHAT_RES = [
    /(^|[-_/])(i2v|t2i|t2v|v2v|image2image|text2image|text2video)([-_/]|$)/i,
    /(^|[-_/])wan[0-9]/i, // 通义万相：wanx2.1 / wan2.2（图像/视频生成，版本号直接贴在 wan 后面）
  ];

  // 命中的原因（给 UI / 日志解释「它为什么不在候选里」）；是对话模型则返回 ''
  function nonChatMarker(modelId) {
    const id = String(modelId == null ? '' : modelId).toLowerCase();
    if (!id) return '';
    for (const m of NON_CHAT_MARKERS) if (id.includes(m)) return m;
    for (const re of NON_CHAT_RES) if (re.test(id)) return String(re);
    return '';
  }

  function isChatModel(modelId) { return !nonChatMarker(modelId); }

  /* ---------- 二·六、生成类：这只模型该走哪条通道（2026-12，生成通道批次 A） ----------
     上面那把筛子只回答「能不能进对话候选池」，这里回答「它到底是干什么的」——
     发送口据此分流：'image' / 'video' 走 gen-service（各自的端点与协议），'' = 照旧走对话。
     · 为什么单独一张表：NON_CHAT_MARKERS 判的是布尔，而生成类要分图/视频（端点与参数不同）。
     · **只认生成类**这条边界是有意的：'tts'/'embedding' 一律返回 ''（照旧走对话、由服务端报错）——
       黑名单有误伤（`gpt-4o-audio-preview` 名字像语音、实际能对话），把它们也拦下来等于把
       用户手选的逃生口堵死；只有误判成生成类才会把请求发去 /images/generations（真报错）。
     · 判序视频先于图像：名字同时含两者的（`wan2.2-i2v`）按视频算 —— i2v/t2v 的产物是视频。 */
  const VIDEO_GEN_MARKERS = ['video', 'sora', 'veo', 'kling', 'vidu', 'seedance', 'hailuo', 'pixverse'];
  const IMAGE_GEN_MARKERS = [
    'image', 'wanx', 'flux', 'dall-e', 'dalle', 'stable-diffusion', 'sdxl', 'kolors',
    'seedream', 'imagen', 'recraft', 'midjourney', 'cogview',
  ];
  const VIDEO_GEN_RES = [/(^|[-_/])(i2v|t2v|v2v|text2video|image2video|video2video)([-_/]|$)/i];
  const IMAGE_GEN_RES = [/(^|[-_/])(t2i|text2image|image2image)([-_/]|$)/i];

  // 返回 '' | 'image' | 'video'（'' = 不是生成类，走对话那条路）
  function genKindOf(modelId) {
    const id = String(modelId == null ? '' : modelId).toLowerCase();
    if (!id) return '';
    for (const m of VIDEO_GEN_MARKERS) if (id.includes(m)) return 'video';
    for (const re of VIDEO_GEN_RES) if (re.test(id)) return 'video';
    for (const m of IMAGE_GEN_MARKERS) if (id.includes(m)) return 'image';
    for (const re of IMAGE_GEN_RES) if (re.test(id)) return 'image';
    return '';
  }

  // 过滤候选清单（保持原顺序、剔掉空项）。**不做去重**：同名模型在不同接口是两个候选，
  // 去重正是「按 pk 记账」要避免的事（见 src/shared/pricing.js）。
  function filterChatModels(list) {
    return (Array.isArray(list) ? list : []).filter((m) => m && isChatModel(m));
  }

  /* ------------------------------------------------------------------ *
   * 三、任务分类
   * ------------------------------------------------------------------ */

  function classifyTask(text, opts) {
    const o = opts || {};
    const t = String(text == null ? '' : text);
    // 带图 → 直接是视觉任务（硬约束由调用方再确认一次，这里先定标签）
    if (o.hasImage) return { task: 'vision', confidence: 0.95, hits: { vision: 4 } };

    const hits = {};
    for (const sg of SIGNALS) {
      let n = 0;
      for (const re of sg.pats) if (re.test(t)) n++;
      if (n) hits[sg.task] = (hits[sg.task] || 0) + n * sg.w;
    }
    if (t.length > LONG_TEXT_CHARS) hits.summarize = (hits.summarize || 0) + 1;

    const entries = Object.keys(hits).map((k) => [k, hits[k]]);
    if (!entries.length) return { task: 'chat', confidence: 0.3, hits: {} }; // 没特征：当闲聊，置信度低到会走粘性

    entries.sort((a, b) => (b[1] - a[1]) || (TASK_PRIORITY.indexOf(a[0]) - TASK_PRIORITY.indexOf(b[0])));
    const top = entries[0][1];
    const total = entries.reduce((s, e) => s + e[1], 0);
    // 置信度 = 强度（分够不够高）× 纯度（最高分占比：多路信号打架就低）。
    // 刻度按「敢不敢为了它换模型」定：2 分（如报错+堆栈）≈ 0.95，(翻译) 1.2 ≈ 0.6，
    // 光一句「嗯」0.8 → 0.4 —— 低于阈值就不切模型（见 L3）。
    const strength = Math.min(1, top / STRENGTH_FULL);
    const purity = total ? top / total : 0;
    const confidence = Math.round(Math.min(0.95, strength * (0.5 + 0.5 * purity)) * 100) / 100;
    return { task: entries[0][0], confidence, hits };
  }

  /* ------------------------------------------------------------------ *
   * 四、排序：能力门槛 + 成本择优（字典序 + 同档决胜，都可解释）
   * ------------------------------------------------------------------ */

  const TOLERANCES = { quality: 0.02, balanced: 0.15, cost: 0.35 };

  /* ---------- 4.1 偏好序（policy.prefer）：价目表里列过的模型优先 ----------
     为什么需要它：家族表只给得出「同价同级」，而最便宜那一档常常是**几十个模型并列**
     （标定实测：阿里线 251 个候选里 89 个同价，其中 30 个还是非对话模型——那一批已由
     filterChatModels 在池子层面剔掉）。同价里再比什么？旧实现是排序末位 a.model < b.model
     —— 名字的代码单元序：确定，但**无语义**，谁被选中只看字母表（真机今天没把聊天发给
     TTS，纯粹因为 MiniMax-M2.1 恰好排在 MiniMax/speech-* 前面）。
     换成语义明确的偏好序：**你在价目表里列过的模型 = 你点名过、愿意花钱用的清单**（那张表
     的顺序就是设置窗里从上到下的顺序），列了多个就按表中先后。不在表里的排最后、仍按名字定序
     —— 这一层不能删：排序必须是全序，才能「同输入同输出、且与候选传入顺序无关」（组 7）。
     边界：① 偏好序只参与同档决胜，**不参与能力门槛**（表里列了弱模型也顶不掉够不着的任务）；
     ② 不传 / 空表 = 与升级前逐轮相同（没填过价目表的用户不受影响）；
     ③ pk 键（p1::qwen-plus）由调用方拆成模型名（pricing.prefOrder），路由器只认模型名。 */
  const NO_PREF = Number.MAX_SAFE_INTEGER; // 「不在价目表里」= 排最后。用它做减法不会出 NaN（Infinity-Infinity 会）
  function prefRankOf(row) { return row.pref >= 0 ? row.pref : NO_PREF; }

  function prefMapOf(prefer) {
    const m = new Map();
    if (!Array.isArray(prefer)) return m;
    for (const id of prefer) {
      const k = String(id == null ? '' : id).trim();
      if (k && !m.has(k)) m.set(k, m.size); // 去重：同一个模型在两条接口上各有一行价（pk），偏好序里只算一个位次
    }
    return m;
  }

  /* ---------- 4.2 排序：纯的、全序的 ---------- */
  function rowOf(cand, task, prefMap) {
    const id = String(cand.model);
    return {
      model: cand.model,
      providerId: cand.providerId || '',
      capability: capabilityOf(cand.model, task),
      cost: costOf(cand.model),
      latency: latencyOf(cand.model),
      family: familyNameOf(cand.model),
      pref: prefMap && prefMap.has(id) ? prefMap.get(id) : -1, // 价目表里的位次；-1 = 没列过
    };
  }

  // 最便宜 → 最快 → 偏好序 → 名字。比较器**不看外部状态**：它排出来的是「这批候选的客观优劣」，
  // 谁来问都一样。「上一轮用的谁」这种与人有关的事挪到 pickWinner 里显式处理（4.3）。
  function compareRows(a, b) {
    return (a.cost - b.cost) || (a.latency - b.latency) ||
      (prefRankOf(a) - prefRankOf(b)) || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0);
  }

  function rankPool(pool, task, policy) {
    const p = policy || {};
    const tol = TOLERANCES[p.optimize] != null ? TOLERANCES[p.optimize] : TOLERANCES.balanced;
    const prefMap = prefMapOf(p.prefer);
    const rows = (pool || []).map((c) => rowOf(c, task, prefMap));
    const bestCapability = rows.reduce((m, r) => Math.max(m, r.capability), 0);
    const eligible = rows
      .filter((r) => r.capability >= bestCapability - tol)
      .sort(compareRows);
    // top = 纯排序的第一名（不含「同档沿用」）。要不要沿用上一轮由 pickWinner 决定 ——
    // 所以这里刻意**不叫 winner**：叫 winner 会诱人跳过 4.3 那一层。
    return { eligible, rows, tol, bestCapability, top: eligible[0] || null };
  }

  /* ---------- 4.3 同档沿用上一轮（从比较器里挪出来的一步） ----------
     原来「上一轮那个模型」是塞在 sort 里的第三个比较键（a.model === lastModel ? -1 : …），
     两个毛病：① 比较器本是客观优劣，却要看外部状态，排出来的数组也没了稳定语义；
     ② 这条规则藏在排序末位，读代码根本看不出来。
     现在它是显式的一步：最优行选出来后，若上一轮那个模型落在**同一档**（成本/延迟/偏好序
     全相同 —— 也就是「没有任何实质理由换掉它」），就沿用它。逐轮语义与旧实现相同（旧实现也是
     成本+延迟都相同时才轮到它），但读得出来、也测得住（组 12）。
     不同档不沿用：上一轮贵一个档、或不在这批候选里，就不留住它 —— 省钱与偏好优先于「懒得换」。 */
  function tierKey(row) { return row.cost + '|' + row.latency + '|' + row.pref; }

  // 入参：rankPool 的返回对象，或直接是（已排好序的）可择优行数组。返回选中的那一行（空池 → null）。
  function pickWinner(rankOrRows, lastModel) {
    const list = Array.isArray(rankOrRows) ? rankOrRows : ((rankOrRows && rankOrRows.eligible) || []);
    const top = list[0] || null;
    if (!top || !lastModel) return top;
    const tier = tierKey(top);
    return list.find((r) => r.model === lastModel && tierKey(r) === tier) || top;
  }

  /* ------------------------------------------------------------------ *
   * 五、路由
   * ------------------------------------------------------------------ */

  const DEFAULT_POLICY = {
    enabled: true,
    optimize: 'balanced',      // quality | balanced | cost
    sticky: true,
    confidenceThreshold: 0.6,  // 分类低于这条线就不换模型（防抖）
    rules: [],                 // [{ match: '^翻译', model: 'gpt-4.1-nano', task: 'translate' }]
    maxCost: null,             // 0..1：相对成本的硬上限（只放行不比它贵的候选）
    prefer: [],                // 价目表偏好序（模型名数组，越靠前越优先）：同档决胜用，由调用方从价目表派生注入。
                               // 缺省空 = 与升级前逐轮相同；不是落盘设置，见 src/shared/pricing.js 的 prefOrder
  };

  function lastUserText(messages) {
    const list = Array.isArray(messages) ? messages : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m || m.role !== 'user') continue;
      const c = m.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) {
        // 结构化 part：只取文本部分（图片由 hasImage 单独表达）
        return c.filter((p) => p && p.type === 'text' && p.text).map((p) => p.text).join('\n');
      }
      return '';
    }
    return '';
  }

  function visionOk(cand, hasImage) {
    if (!hasImage) return true;
    if (typeof cand.supportsVision === 'boolean') return cand.supportsVision; // 显式声明压过名字猜测
    return capsOf(cand.model).vision >= VISION_MIN;
  }

  // 上下文硬过滤：与渲染层同一把尺（可用预算 = floor(窗口 × 0.9)，得给回复留地方）。
  // **floor 不能少**：渲染层那边 truncateHistory / singleRoundGuard 用的都是 Math.floor(窗口 × 0.9)
  // （app.js 的 ctxBudget），写成裸 × 0.9 时最后一个 token 上会分岔 —— 路由器说「装得下」、
  // 截断说「装不下」，于是用户看到「已自动省略最早的 N 轮」而日志里写着这轮本不该截。
  // 同一个公式在渲染层**有意重复一份**（router 是共享模块，依赖方向不能反），
  // 两者边界永远相等由 test-autoroute-glue.js 第 10 组钉住。
  // 调用方没给 contextWindow 就不判——宁可不判，也不假装知道窗口有多大。
  function ctxOk(cand, estTokens) {
    if (!cand.contextWindow || !estTokens) return true;
    return estTokens <= Math.floor(cand.contextWindow * 0.9);
  }

  function costOk(cand, policy) {
    if (policy.maxCost == null) return true;
    return costOf(cand.model) <= policy.maxCost;
  }

  function labelOf(task) { return TASK_LABELS[task] || task; }

  function makeDecision(chosen, cls, source, note, policy, pool) {
    const task = cls.task;
    const ranked = rankPool(pool, task, policy);
    const prefN = Array.isArray(policy.prefer) ? policy.prefer.length : 0;
    const cap = capabilityOf(chosen.model, task);
    const head = '任务=' + labelOf(task) + '(置信度 ' + cls.confidence + ') → 选 ' + chosen.model +
      '（' + labelOf(task) + '能力 ' + cap.toFixed(2) + '，相对成本 ' + costOf(chosen.model).toFixed(2) +
      '；' + (policy.optimize || 'balanced') + ' 策略：能力门槛 ' + ranked.tol + ' 内挑最便宜的' +
      (prefN ? '，同档按价目表偏好序（' + prefN + ' 个）' : '') + '）';
    // 候选清单给 UI 用：选中的排最前，其余按能力降序（「为什么不是它」一眼能看出）
    const ordered = ranked.rows.slice().sort((a, b) =>
      (a.model === chosen.model ? -1 : b.model === chosen.model ? 1 : 0) ||
      (b.capability - a.capability) || (a.cost - b.cost) || (a.model < b.model ? -1 : 1));
    return {
      ok: true,
      model: chosen.model,
      providerId: chosen.providerId || '',
      task,
      confidence: cls.confidence,
      source,                       // explicit | rule | sticky | heuristic
      reason: note ? note + '；' + head : head,
      candidates: ordered.map((r) => ({
        model: r.model, providerId: r.providerId, capability: r.capability, cost: r.cost, family: r.family,
      })),
    };
  }

  function noop(reason, extra) {
    return Object.assign({ ok: false, model: '', providerId: '', task: '', confidence: 0, source: 'none', reason, candidates: [] }, extra || {});
  }

  /**
   * 智能路由。入参：
   *   text         当前这轮用户输入（不传就从 messages 里取最后一条 user）
   *   messages     历史消息（取最后一条 user 的文本）
   *   hasImage     本轮是否带图
   *   candidates   [{ providerId, model, contextWindow?, supportsVision? }]，由调用方按「可用凭证」筛过、
   *                并用 filterChatModels 剔掉非对话模型（tts/embedding/图像生成…）
   *   estTokens    本轮上下文估算（渲染层已有，直接传进来，别在这儿重算）。
   *                **口径 = 本地精简后真会发出去的那份历史**（渲染层 routeEstTokens：去掉空助手回合、
   *                裁到「首轮 + 最近 3 轮」再估）—— 截断是确定会发生的，拿未裁剪的全量来判
   *                「窗口装不装得下」会把长对话里所有候选都判死（⚡ 开着也不决策）。
   *                它是下限：候选窗口够大时不会截断，真发出去的是全量。
   *   estTokensFull 未裁剪的全量估算：**不参与判定**，只由 routeRecord 落盘供对账
   *   policy       settings.autoRoute（缺省项自动补齐），外加派生项 prefer = 价目表偏好序
   *                （同档决胜时优先选表里列过的模型；由渲染层从 settings.pricing 派生，见 pricing.prefOrder）
   *   last         { model, providerId, task } 上一轮的路由结果
   *   pinnedModel  用户钉住的模型（L0，最高优先级）。**当前无人接线**（P0.5-6 收口）：
   *                渲染层刻意不传 —— 传了就等于 ⚡ 失效（手选的那个模型恰好也在候选里，L0 会永远
   *                命中它，自动选型再也不换人）。真要接线得先有独立的「钉住」开关，而不是拿
   *                「当前手选的模型」当钉子。保留为对外接口的逃生口，见 CODEMAP 陷阱 34。
   * 返回 { ok, model, providerId, task, confidence, source, reason, candidates }
   */
  function route(req) {
    const r = req || {};
    const policy = Object.assign({}, DEFAULT_POLICY, r.policy || {});
    if (policy.enabled === false) return noop('自动路由已关闭');

    const candidates = (Array.isArray(r.candidates) ? r.candidates : []).filter((c) => c && c.model);
    if (!candidates.length) return noop('没有可用候选模型');

    const text = r.text != null ? String(r.text) : lastUserText(r.messages);
    const hasImage = !!r.hasImage;
    const est = Number(r.estTokens) || 0;
    const last = r.last || null;
    const lastModel = last && last.model ? last.model : null;
    const cls = classifyTask(text, { hasImage });

    // L0 钉住：调用方显式传 pinnedModel 时永不被覆盖。
    // ⚠ 渲染层**不传**这个字段（手选模型 ≠ 钉住，传了 ⚡ 就成哑的）—— 见 route() 入参说明与陷阱 34。
    if (r.pinnedModel) {
      const hit = candidates.find((c) => c.model === r.pinnedModel);
      if (hit) return makeDecision(hit, cls, 'explicit', '已手动指定模型', policy, candidates);
    }

    // L1 用户自定义规则（正则 → 指定模型）：规则是用户的显式意志，先于启发式
    for (const rule of policy.rules || []) {
      if (!rule || !rule.match) continue;
      let re = null;
      try { re = new RegExp(rule.match, rule.flags || 'i'); } catch { continue; } // 坏正则不炸整条发送路径
      if (!re.test(text)) continue;
      const want = String(rule.model || '');
      const hit = candidates.find((c) => c.model === want) ||
        candidates.find((c) => want && c.model.toLowerCase().includes(want.toLowerCase()));
      if (hit) {
        const sub = { task: rule.task || cls.task, confidence: 0.99, hits: {} };
        return makeDecision(hit, sub, 'rule', '命中自定义规则 ' + rule.match, policy, candidates);
      }
    }

    // L2 硬约束：看图要视觉模型、上下文装得下、成本不越界
    const feasible = candidates.filter((c) => visionOk(c, hasImage) && ctxOk(c, est) && costOk(c, policy));
    if (!feasible.length) {
      // 一条都不满足 → 明确说「我不决定」，让调用方保持原模型（不许挑个更不合适的顶上）
      const why = hasImage && !candidates.some((c) => visionOk(c, true)) ? '没有确认支持看图的候选模型'
        : est && !candidates.some((c) => ctxOk(c, est)) ? '没有装得下本轮上下文的候选模型'
          : '没有满足成本上限的候选模型';
      return noop(why + '，保持当前模型');
    }

    // L3 粘性 / 防抖：同任务沿用上一轮；分类没把握时也不换（避免来回跳、毁掉前缀缓存）
    if (policy.sticky !== false && lastModel) {
      const same = feasible.find((c) => c.model === lastModel);
      if (same) {
        const taskSame = last.task === cls.task;
        const confident = cls.confidence >= policy.confidenceThreshold;
        if (taskSame) return makeDecision(same, cls, 'sticky', '任务类型未变，沿用上一轮模型', policy, feasible);
        if (!confident) return makeDecision(same, cls, 'sticky', '分类置信度 ' + cls.confidence + ' 低于阈值 ' + policy.confidenceThreshold + '，沿用上一轮模型避免抖动', policy, feasible);
      }
    }

    // L4 能力门槛 + 成本择优（同档再按价目表偏好序 / 沿用上一轮 —— 见 4.2 与 pickWinner）
    const ranked = rankPool(feasible, cls.task, policy);
    const winner = pickWinner(ranked, lastModel);
    return makeDecision(winner, cls, 'heuristic', null, policy, feasible);
  }

  /* ------------------------------------------------------------------ *
   * 六、判定取证（routeRecord：一份可离线回放的快照）
   * ------------------------------------------------------------------ */

  // 为什么记「入参」而不是只记「结论」：
  //   门槛（balanced 0.15 / 置信度 0.6）定得对不对，靠盯着一句 reason 是调不出来的——
  //   要看的是**分数与门槛的距离**：「离门槛差 0.02 所以没换」和「差 0.3」是两回事。
  //   route() 是纯函数，把入参原样记下来 ⇒ 拿它再喂一次 route() 就该逐字段还原当时的判定
  //   （test-router.js 第 10 组就是这么验的），所以「可回放」不是承诺而是可测的性质。
  // 刻意不记 capability/cost 这类**算出来的**值：那些由家族表现算，记下来等于把结论冻进文件。
  //   表改了以后历史日志的回放结果会变——这正是对账时想知道的事（见 tools/replay-route.js）。
  const RECORD_TEXT_MAX = 8000; // 唯一的上限：单轮最长可到窗口的 90%（十几万字），原样落盘会撑出几 MB 的 JSON

  function routeRecord(req, decision) {
    const r = req || {};
    const text = r.text == null ? '' : String(r.text);
    const d = decision || null;
    const cands = (Array.isArray(r.candidates) ? r.candidates : []).filter((c) => c && c.model);
    return {
      v: 1,
      inputs: {
        text: text.slice(0, RECORD_TEXT_MAX),
        textLen: text.length,
        textTruncated: text.length > RECORD_TEXT_MAX,
        hasImage: !!r.hasImage,
        estTokens: Number(r.estTokens) || 0, // 决策用的那个（= 本地精简后那份）
        estTokensFull: Number(r.estTokensFull) || 0, // 全量：只为看出「本来有多大、会被砍掉多少」，不参与判定
        // 策略记「补齐默认值后」的那份：回放要用同一份，否则缺项时两边默认值一漂就白对账
        policy: Object.assign({}, DEFAULT_POLICY, r.policy || {}),
        last: r.last || null,
        candidates: cands.map((c) => {
          const o = { providerId: c.providerId || '', model: c.model };
          if (c.contextWindow) o.contextWindow = c.contextWindow;
          if (typeof c.supportsVision === 'boolean') o.supportsVision = c.supportsVision; // 显式声明必须留：丢了回放会把视觉候选判出局
          return o;
        }),
      },
      // 没做决策（ok:false / 根本没调 route）也要留一份「为什么没做」，否则日志里查无此事
      decision: d ? {
        ok: !!d.ok, model: d.model || '', providerId: d.providerId || '',
        task: d.task || '', confidence: d.confidence || 0, source: d.source || '',
        reason: d.reason || '', candidates: d.candidates || [],
      } : null,
    };
  }

  /* ------------------------------------------------------------------ *
   * 七、规则文本 ↔ 结构化（设置窗的 textarea 只负责搬运，解析留在这里以便单测）
   * ------------------------------------------------------------------ */

  // 一行一条「正则 = 模型」。按**第一个** '=' 切分，正则里出现 '=' 也能活。
  // 坏行（没有 '=' / 左侧右侧为空）静默跳过：不因为一行写错就拦掉整个保存。
  // 正则本身能不能编译，交给 route 里逐条 try/catch —— 一条坏正则不该炸整条发送路径。
  function parseRuleText(text) {
    const out = [];
    for (const raw of String(text == null ? '' : text).split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const i = line.indexOf('=');
      if (i <= 0) continue;
      const match = line.slice(0, i).trim();
      const model = line.slice(i + 1).trim();
      if (match && model) out.push({ match, model });
    }
    return out;
  }

  function formatRuleText(rules) {
    return (Array.isArray(rules) ? rules : [])
      .filter((r) => r && r.match && r.model)
      .map((r) => r.match + ' = ' + r.model)
      .join('\n');
  }

  return {
    TASK_TYPES, TASK_LABELS, TASK_PRIORITY, SIGNALS, FAMILIES, TOLERANCES, DEFAULT_POLICY,
    VISION_MIN, VISION_NAME_RE, STRENGTH_FULL, RECORD_TEXT_MAX, FAMILY_NAMES: FAMILIES.map((f) => f.name),
    NON_CHAT_MARKERS, NON_CHAT_RES,
    classifyTask, familyOf, familyNameOf, capsOf, costOf, latencyOf, capabilityOf,
    isChatModel, nonChatMarker, filterChatModels,
    genKindOf, VIDEO_GEN_MARKERS, IMAGE_GEN_MARKERS,
    rankPool, pickWinner, route, routeRecord, lastUserText, visionOk, ctxOk, parseRuleText, formatRuleText,
    parseVisionCaps, formatVisionCaps, visionCapFor, VISION_PK_SEP,
  };
});
