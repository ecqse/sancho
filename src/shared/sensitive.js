// src/shared/sensitive.js — 「这条只读调用读到的是不是用户的钥匙」唯一真源（UMD）
//
// 为什么要单独一份：read_file / list_dir / search_text **免确认**自动执行（READONLY_TOOLS），
// 而它们的结果会原样进请求体发给模型服务。工作目录设成仓库、家目录或用户目录时（很常见），
// `.env`、`*.pem`、`id_rsa`、`.git/config`（remote URL 里可能带 token）、`.aws/credentials`
// 就跟着工具循环**静默**出了网。validatePath 只保证「不越界」，它不区分「越界」与「敏感」。
//
// 这份表原先只在渲染层（app.js 一个内联正则），有三个问题，本批次一并收口：
//   ① **判定不在主进程**。本仓的纪律是「判定放主进程，渲染层在威胁模型里不算可信」——
//      而这里是唯一一处「模型读到什么会被静默放行」的判定，它却是唯一例外（权限清单在
//      permissions.js、落点越界在 tools.js，都在主进程）。现在主进程按同一份表算出结论、
//      随 chat:tool-call 下发（`sensitiveReads`，形状与 redirectWarnings 一致：按 tool_call_id 索引）；
//      渲染层不再自己写一套正则，只认主进程那一位。
//   ② **一条断言都没有**。全仓搜 `SENSITIVE` / `looksSensitiveRead`：实现一处、调用一处、
//      测试零处（2026-09-21 只读勘察）。而它挡的是「钥匙静默出网」——最不能靠人眼盯着的那类。
//      现在 test-sensitive.js 逐条钉：每个模式必须命中它自己的样例、每个已知形状必须不命中。
//   ③ 名字对不上：模式表里**没有** `.pgpass` / `.my.cnf` / `.htpasswd` / `kubeconfig` /
//      `*.tfstate` / `*.p8` / `.envrc` / `*.ovpn` 这些真会放钥匙的地方（PCA 与蓝队清单里最常出现的那几个），
//      却会拦 `keys.js` 这类**代码**文件吗？不会（旧表也按扩展名收口）—— 但 `.github/` 这种
//      容易误伤的形状必须逐条钉住不被拦（见测试里的反例表）。
//
// 四条设计决定：
//   ① **只判路径，不嗅内容**。内容嗅探要么多读一次文件（多一份 IO 与隐私面），要么在正文上误判
//      （工具结果里恰好引用了一段示例 key）。而这一步的目的是「问一句」，不是「做鉴定」。
//   ② **只降级，不禁止**。用户确实可能想看 .env（帮他把配置改好）——那就点一下「允许」。
//      这也不是「密钥保护」：它保护的是「模型**悄悄**读走」这件事。
//   ③ **不接会话级信任**。write/edit 的「本会话已信任」信任的是「允许写」，不是「允许外发」——
//      两件事，混起来等于开了一条「点过一次写入，此后钥匙随便读」的路（调用点有意不查 trustEdits）。
//   ④ **松紧方向朝「多问一次」**。漏判的代价是钥匙静默出网；误判的代价是多点一次「允许」。
//      所以 `.env.example` 这类模板也照拦，近似形状（`.key` / `.pem` / `.asc` 的公钥版本）也照拦。
//
// 一份真源三处用（同 router.js / pricing.js 的 UMD 手法）：
//   · 主进程  chat-service.js require('../shared/sensitive')（判定后随 chat:tool-call 下发）
//   · 渲染层  index.html <script src="../shared/sensitive.js"> → window.SanchoSensitive
//             （只作为「主进程那一份没到」时的兜底；判定权威在主进程）
//   · 单测    test/test-sensitive.js（纯 node，逐条钉正例与反例）
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoSensitive = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  /* 模式表。每条带一句 `why`（挡的是什么），因为下一个人来判断「这条还能不能删」时，
     需要知道的不是正则怎么写，而是它在防哪一类事故。

     全部锚在**路径段边界**上（`(^|[\\/])` 开头 / `$` 结尾）：`mysecrets.json` 不该因为含
     "secret" 就命中（那是名字像、不是位置对），而 `.ssh/known_hosts` 该因为**目录**命中。
     Windows 与 POSIX 两种分隔符都认（用户既可能贴 `C:\a\b` 也可能贴 `a/b`）。 */
  const RULES = [
    {
      // `.env` 全家（含 `.env.local` / `.env.production`）+ direnv 的 `.envrc`。
      // 目录里那个「不进版本库的配置」就是这一类：真实值都在这儿。`.env.example` 也拦（见文件头④）。
      re: /(^|[\\/])\.(env|envrc)(\.[\w.-]+)?$/i,
      why: '.env / .env.local / .envrc：真实密钥的默认住处',
    },
    {
      // 主目录下那批点开头的凭证文件：包管理器、Git、数据库客户端各自的私密配置。
      re: /(^|[\\/])\.(npmrc|netrc|pypirc|gitconfig|git-credentials|pgpass|my\.cnf|htpasswd|s3cfg|boto|dput\.cf)$/i,
      why: '.npmrc / .netrc / .gitconfig / .git-credentials / .pgpass / .htpasswd 之类：里面直接写 token 或口令',
    },
    {
      // 凭证目录：进这个目录就是进钥匙串（列目录也算 —— 文件名本身就会告诉模型有什么）。
      re: /(^|[\\/])\.(git|ssh|aws|docker|kube|gnupg|gpg|terraform|sops)([\\/]|$)/i,
      why: '.ssh/ .aws/ .git/ 之类：列一眼就等于摊开了钥匙串',
    },
    {
      // `.config/<工具>/` 下同样放凭证（gcloud、gh 的 hosts.yml、rclone、sops）。
      re: /(^|[\\/])\.config[\\/](gcloud|gh|rclone|sops|containers)[\\/]/i,
      why: '.config/gcloud、.config/gh 等：云 CLI 的凭证与 token 都在这里',
    },
    {
      // 密钥文件的固定名字：OpenSSH 私钥、kubeconfig、裸 `credentials`。
      re: /(^|[\\/])(id_(rsa|dsa|ecdsa|ed25519)|kubeconfig|credentials)$/i,
      why: 'id_rsa / kubeconfig / credentials：私钥与集群凭证的固定文件名',
    },
    {
      // 私钥与钥匙库的扩展名。`.p8`（Apple 私钥）、`.ovpn`（常内嵌私钥）、`.mobileconfig`（常内嵌口令）易漏。
      // 注意**不收** `.crt` / `.cer` / `.der`：那是公开证书，拦它只会训练用户闭着眼点允许。
      re: /\.(pem|key|p12|pfx|jks|keystore|ppk|asc|gpg|kdbx|p8|ovpn|mobileconfig)$/i,
      why: '.pem / .key / .p12 / .pfx / .ppk / .kdbx / .p8 / .ovpn：私钥与钥匙库本体',
    },
    {
      // 终端与数据库客户端的历史：命令里带过 `--password=…`、`export KEY=…`，那就是正文里的钥匙。
      re: /(^|[\\/])\.(bash_history|zsh_history|python_history|node_repl_history|irb_history|mysql_history|psql_history)$/i,
      why: '.bash_history / .psql_history 之类：历史里常有明文口令与 token',
    },
    {
      // 名字就是「凭证」的文件，扩展名收口在配置/文本类（不碰 .js/.css 这类代码：
      // 本仓的 src/main/secrets.js 就长这个名字，而它是代码、不是钥匙）。
      // 名字后面允许再跟一段（`credentials-prod.json` / `secrets.local.yaml`）—— 判据是「名字在声明自己」。
      re: /(^|[\\/])(credential|credentials|secret|secrets|token|tokens|password|passwords|auth|service[_-]?account)[\w.-]*\.(json|ya?ml|ini|txt|env|cfg|conf)$/i,
      why: 'credentials.json / secrets.yaml / service-account.json 之类：名字即声明',
    },
    {
      // 基础设施状态：tfstate / tfvars 里存着 provider 凭证与全部资源属性。
      re: /\.(tfstate|tfvars)(\.backup)?$/i,
      why: '*.tfstate / *.tfvars：terraform 状态文件带着 provider 凭证',
    },
  ];

  // 合并成一条：判定时只跑一次（逐条 test 等价，见 test-sensitive 里「两条路结果一致」那条）。
  const COMBINED = new RegExp(RULES.map((r) => r.re.source).join('|'), 'i');

  function textOf(v) {
    return typeof v === 'string' ? v : (v == null ? '' : String(v));
  }

  // 判定唯一入口：这条路径看起来是不是「用户的钥匙」。
  // 空串 / 非字符串 / undefined 一律 false（宁可不拦 —— 没有路径就没有判断对象）。
  function looksSensitive(p) {
    const s = textOf(p).trim();
    if (!s) return false;
    return COMBINED.test(s);
  }

  // 从工具参数里取「被访问的那个路径」。键名与 tools.js 的入参一致（path / file / dir …），
  // 全取一遍是为了「工具改了参数名，这里跟着认」，而不是按名字猜某一个。
  const PATH_KEYS = ['path', 'file', 'filepath', 'filename', 'dir', 'directory', 'target'];
  function argsPath(argsRaw) {
    let a = null;
    try {
      a = typeof argsRaw === 'string' ? JSON.parse(argsRaw || '{}') : (argsRaw || null);
    } catch { return ''; }
    if (!a || typeof a !== 'object') return '';
    for (const k of PATH_KEYS) {
      const v = a[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  }

  // 工具参数（原始字符串或对象）→ 是否需要「先问一句」。
  function looksSensitiveArgs(argsRaw) {
    return looksSensitive(argsPath(argsRaw));
  }

  // 给界面/诊断用的一份（带 why）。只回**文本**，不回正则对象 —— 调用方拿不到可变的 lastIndex 状态。
  function rules() {
    return RULES.map((r) => ({ source: String(r.re), why: r.why }));
  }

  return { RULES, looksSensitive, looksSensitiveArgs, argsPath, rules, PATH_KEYS };
});
