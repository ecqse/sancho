// tools.js — 内置工具定义与路径校验
// 所有文件操作约束在「工作目录 + 文档目录」两个根内，越界直接拒绝
// （第二根 批次 36 曾是「资料目录」，2026-12 取消 —— 与文档目录能力完全重叠）
// run_command 的命令行只认工作目录（cwd 与重定向落点都不看文档目录，见 rootsOf）

const path = require('path');
const fs = require('fs');
// 占位符闸门（隐私批次 11）用：只回答「这段文本里有几处我们自己的 «redacted:kind»」，不回原文。
// 顶层 require 是安全的：secrets.js 无 IO、无模块级可变状态（test-reload 的静态护栏管的是
// tools / chat-service 那两个），本文件因此仍然满足「可 loadFresh 热更」的前提。
const secrets = require('./secrets');
// 「哪些路径一律不读」的唯一真源（工作文档 / 软件本体 / 系统与程序目录）。同样是纯函数、无 IO、无状态，
// 所以放顶层不会破坏「本文件可 loadFresh 热更」的前提（见 test-reload 的静态护栏）。
const doctypeGuard = require('../shared/doctype-guard');
// 「这条路径是不是用户的钥匙」唯一真源（第二刀：run_command 点名敏感路径硬拒，与 read_file 的
// 降级确认共用同一份表）。纯函数、无 IO、无状态，顶层 require 不破坏热更前提。
const sensitive = require('../shared/sensitive');
// 「命令文本里出现了哪些绝对路径」的唯一真源（run_command 边界三刀，与 tools/tool-audit.js 共用一把尺）。
// 纯函数、无 IO、无状态 —— 顶层 require 不破坏「本文件可 loadFresh 热更」的前提（同 secrets/doctype-guard）。
const commandPaths = require('../shared/command-paths');
// 「用户点名不许碰的位置」唯一真源（禁碰名单，2026-12）：与 sensitive 的形态启发式刻意分开 ——
// 这份是用户明确意志，命中硬拒（读也拒），无豁免。纯函数、无 IO、无状态，顶层 require 不破坏热更前提。
const denylist = require('../shared/denylist');
// 大工具输出外置（安全批次第 4 步）：根目录由 main.js whenReady 里 localdata.init 给。
// 顶层 require 安全：localdata 的模块级状态只有 root（init 赋值），热更后重新 require 拿到的是
// 同一个已初始化实例；未 init（纯 node 单测）时 spillDir() 为 null → 外置整条静默跳过，行为同旧。
const localdata = require('./localdata');
// 文档目录（2026-12 方案 B）：OOXML → 纯文本提取器。顶层 require 安全：doc-extract 无模块级
// 可变状态（只有常量表），不碰 electron —— 与 doctype-guard 同款前提，不破坏 loadFresh 热更。
const docExtract = require('./doc-extract');
// 工具字节账本（2026-12 token 降本批次）：只记数不记内容，状态在它自己的 Map 里，
// 本文件仍无模块级可变状态（test-reload 静态护栏）。未 init / 打包版 → stream-log 静默 no-op。
const toolBytes = require('./tool-bytes');
// 「search_text 目录递归扫哪些、跳哪些」唯一真源（2026-12：e2e profile 缓存/探针归档/调研抓页
// 吃光 2000 文件预算 → 真文件没被扫到的静默漏检）。纯函数、无 IO、无状态，顶层 require 不破坏热更前提。
const searchScope = require('../shared/search-scope');

// 工具 schema（OpenAI function calling 格式）
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: '读取文件内容（大文件自动分页：默认从第 1 行起最多 400 行，单页上限 32KB；返回里的 next_start_line 给出下一页起点）。【何时不用】回答不依赖本目录具体文件的问题（概念解释/通用知识/方案讨论）时不要调用，直接回答。【写死规则】Office/WPS/PDF 等工作文档、图片/音视频、可执行程序、系统与程序目录一律不读 —— 会被拒绝，并告诉你该怎么办。唯一例外：用户设置了「文档目录」时，该目录内的 docx/xlsx/pptx（新格式）与 PDF（文本层；扫描件/加密不行）可提取正文读取（有损，仅文本；老格式 doc/xls 仍不支持）。大工具输出会外置：结果里出现 spill_ref 时用本工具传 path=spill_ref 读回完整内容（同样分页）',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' },
          start_line: { type: 'number', description: '起始行号（1 开始，默认 1）。配合返回的 next_start_line 翻页读完大文件' },
          max_lines: { type: 'number', description: '本页最多读取的行数（默认 400，上限 2000）' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出目录内容。【何时不用】仅当任务需要定位/确认本目录中的具体文件时使用；概念解释、通用知识、闲聊等不依赖目录内容的问题一律不要调用，直接回答。【写死规则】系统目录、程序安装目录一律不列',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '目录路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_text',
      description: '在文件或目录中按字面量搜索文本（不区分大小写）；目录递归，自动跳过 node_modules/.git 等构建目录与 e2e profile 缓存/_scratch 等本机临时产物（跳过会在 note 里计数；要搜它们就直接指定那个目录/文件）。【何时不用】仅当需要查找本目录文件里的具体内容时使用；通用知识/概念问题不要靠搜目录来回答。【写死规则】工作文档（Office/WPS/PDF…）、图片/音视频与软件本体一律跳过。唯一例外：用户设置的「文档目录」内的 docx/xlsx/pptx 与 PDF（文本层）会提取正文参与搜索',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '要搜索的文本（按字面量匹配，非正则）' },
          path: { type: 'string', description: '文件或目录路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' }
        },
        required: ['pattern', 'path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '写入文件内容。【写死规则】Office/WPS/PDF 等工作文档与图片拒绝写入（按文本写会把用户的文件写坏）',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' },
          content: { type: 'string', description: '文件内容' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: '编辑文件（精确替换）。【写死规则】Office/WPS/PDF 等工作文档与图片拒绝编辑',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '文件路径：相对路径按工作目录解析；绝对路径须落在工作目录或文档目录内' },
          old_string: { type: 'string', description: '要替换的文本' },
          new_string: { type: 'string', description: '新文本' }
        },
        required: ['path', 'old_string', 'new_string']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '运行命令。【写死规则】命令里点名工作文档（Office/PDF…）、图片或系统/程序目录时，直接拒绝执行。【默认拒】装包命令（pip/npm install 等）与即席脚本（node -e / python -c 等）默认被拒，需用户在确认条上核对后勾选一次性豁免；别用脚本文件包装来绕。【别绕道】读文件用 read_file、找文本用 search_text、验语法用 check_syntax、跑测试用 run_tests、git 查状态/暂存/提交用 git 工具 —— 不要用脚本代劳：脚本没有分页与写死规则护栏，确认条上也难核对',
      parameters: {
        type: 'object',
        properties: {
          cmd: { type: 'string', description: '命令' }
        },
        required: ['cmd']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'check_syntax',
      description: '检查 JS 文件语法（等价 node --check，只解析不执行、只读免确认）。批量传路径，逐个返回 ok/error。改完代码验语法用这个，别用 node -e / run_command 代劳',
      parameters: {
        type: 'object',
        properties: {
          files: { type: 'array', items: { type: 'string' }, description: '要检查的 .js/.mjs/.cjs 文件路径（相对路径按工作目录解析；一次最多 50 个）' }
        },
        required: ['files']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_tests',
      description: '跑本仓测试（只认白名单入口）：默认全量单测（tools/run-tests.js）；filter 传子串只跑名字匹配的入口（如 "tools" / "doctype"）；e2e=true 改跑 e2e 全链路（e2e-run.ps1，需要构建产物与 mock server，耗时数分钟）。别用 run_command 拼 npm test 代劳',
      parameters: {
        type: 'object',
        properties: {
          filter: { type: 'string', description: '可选：只跑名字里含这个子串的测试入口（拼错=一个都没跑，会明确报错而不是假绿）' },
          e2e: { type: 'boolean', description: '可选：true 时跑 e2e（e2e-run.ps1）而不是单测；默认 false' }
        },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run_script',
      description: '跑一段脚本（参数化：code + lang，不是自由命令）。lang 只认 node / python；脚本原文随确认条给人核对，执行不经 shell（args 是字面实参）。同一会话里你批准过的**逐字节相同**的脚本再跑不重复问（改一个字节就重新问；用户可随时撤销）。【默认拒】脚本里明写敏感路径（.ssh/.env/私钥…）直接拒；装包（pip/npm install）走 run_command 的安装闸，别用脚本绕。【别绕道】读文件用 read_file、找文本用 search_text、验语法用 check_syntax、跑测试用 run_tests —— 脚本没有分页与写死规则护栏，确认条上也难核对',
      parameters: {
        type: 'object',
        properties: {
          lang: { type: 'string', description: '脚本语言：node / python' },
          code: { type: 'string', description: '脚本原文（上限 64KB；确认条上可展开全文核对）' },
          args: { type: 'array', items: { type: 'string' }, description: '可选：传给脚本的参数（字面实参，不经 shell；不许 - 开头混选项进解释器）' }
        },
        required: ['lang', 'code']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'git',
      description: 'Git 操作（参数化：op + 参数，不是自由命令）。只收 status / diff / log / show / add / commit：查状态、看改动、暂存、提交。push / pull / fetch / clone / reset / checkout / clean 等一律不收 —— 出网的（push/pull/fetch/clone）与毁工作区的（reset/checkout/clean）请用 run_command 走确认条。commit 必须给 message；add 不给 paths 时只暂存已跟踪文件的改动（不含新文件）。别用 run_command 拼 git 代劳',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', description: '操作：status / diff / log / show / add / commit' },
          paths: { type: 'array', items: { type: 'string' }, description: 'add/diff 可选：限定文件路径（相对工作目录；不许带 - 开头，那不是路径）' },
          message: { type: 'string', description: 'commit 必填：提交说明' },
          staged: { type: 'boolean', description: 'diff 可选：true 看已暂存的改动（默认看未暂存的）' },
          n: { type: 'number', description: 'log 可选：看最近几条（默认 10，上限 100）' },
          ref: { type: 'string', description: 'show 可选：看哪个提交（默认 HEAD；只认哈希/HEAD~N 形状，不收选项）' }
        },
        required: ['op']
      }
    }
  }
];

// 路径校验：确保解析后的路径落在**可访问的根**内（有两个根：工作目录 + 文档目录）
//
// 两层校验：
//   ① 字符串层：path.resolve + 前缀比较（挡住 ../../ 与绝对路径这类纯文本越界，不碰磁盘）
//   ② realpath 层：把两侧都解析成真实路径再比一次 —— 软链 / Windows junction 的目标在根之外时，
//      字符串拼出来仍在根下，只有 realpath 能识破。
// 不存在的路径 → 对「最近的已存在父目录」做 realpath 再拼余下段（不存在的部分不可能含软链，
// 除父目录本身是软链的情况，那种情况父目录已被解析）。
// 任何一步抛错（权限、路径畸形等）一律按越界保守拒绝，并在 error 里说明原因。
//
// **两个根各自判、绝不合并成一个共同祖先**：`C:\ws` 与 `D:\讲义` 是两个独立的封闭区，
// 合并等于把两者中间那一段也一并放开（那是本次改动最容易顺手写出的错，症状是「越界不再被拦」）。
//
function realPathOf(p) {
  try {
    const resolved = path.resolve(p);
    if (fs.existsSync(resolved)) return fs.realpathSync(resolved);
    const rest = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return null; // 一路走到根仍不存在
      rest.unshift(path.basename(cur));
      if (fs.existsSync(parent)) return path.resolve(fs.realpathSync(parent), ...rest);
      cur = parent;
    }
  } catch {
    return null;
  }
}

function isInside(p, ws) {
  return p === ws || p.startsWith(ws + path.sep);
}

/* 允许工具碰的根：工作目录 + 文档目录，**顺序即优先级**（相对路径落在第一个根里）。
   为什么文档目录是一个独立字段，而不是「第二个 workspace」：run_command 的当前目录只认 workspace
   （cwd 那一处），两者一合并，`npm test` 就会在文档目录里跑起来 —— 命令的落点与文件工具的落点不是一件事。
   空数组 = 两个都没设（调用方据此说「未设置工作目录」，与升级前同一句话）。 */
/* 文件附件登记簿（2026-12「📎 传文件」）：会话级、只存绝对路径字符串。
   来源只有一条：dialog:pick-file（用户亲手在系统对话框里点的那一下 = 许可）。
   消费点两处：read_file 的 validatePathIn 落空后查它（登记过的路径视同授权，软链仍复核）；
   chat-service 把它随 params 带进每一轮（resumeChat 沿用同一份，工具轮天然覆盖）。
   登记路径 → read_file 可用的 {ok,resolved}：授权按**真身**对账 ——
   登记的是 A，A 是软链指向 B：读 A 视同读 B，而用户授权的是 A 这个名字背后的内容，
   所以拿 realpath(A) 与登记簿逐条 realpath 比对；B 又命中禁碰/敏感/写死规则时，
   下面的既有闸门照拒（授权不豁免任何一道内容闸）。解析失败保守拒。 */
function attachedFileResolve(p, opts) {
  const list = opts && Array.isArray(opts.attachedFiles) ? opts.attachedFiles : [];
  if (!list.length || typeof p !== 'string' || !p.trim()) return null;
  const resolved = path.resolve(p.trim());
  const real = realPathOf(resolved);
  if (!real) return null;
  const hit = list.some((f) => {
    if (typeof f !== 'string' || !f) return false;
    const fr = realPathOf(f);
    return fr && fr === real;
  });
  return hit ? { ok: true, resolved, root: path.dirname(resolved) } : null;
}

function rootsOf(workspace, docDir) {
  const out = [];
  // 第二根：文档目录。第 2 参可选 —— 旧调用点不传时行为逐字不变。
  for (const r of [workspace, docDir]) {
    // 两边都**裁空白**再收：设置页保存时已经 trim 过，但盘上的旧值 / 手改过的 store.json 可能带着
    // 空格，而 `path.resolve('C:\\ws ')` 与用户心里的那个目录不是同一个 —— 那样的症状是
    // 「目录明明设了，工具却说越界」，看起来像这个功能坏了。
    if (typeof r === 'string' && r.trim()) out.push(r.trim());
  }
  return out;
}

/* 只读会话里**不执行**的工具（原 STUDY_BLOCKED_TOOLS，2026-12 学习功能整体砍掉后
   只服务「只读会话」这一个开关，改名 READONLY_BLOCKED_TOOLS）。
   为什么连 run_command / run_tests 也收掉：它们比文件工具宽 —— 能读、能改、能发出去，
   一条「只读」会话握着它，等于限制形同虚设（一个 copy 就绕出去了）。
   check_syntax 不在表里：它只解析不执行、路径走同一套 validatePathIn，与 read_file 同一性质。 */
const READONLY_BLOCKED_TOOLS = new Set(['write_file', 'edit_file', 'run_command', 'run_tests', 'run_script', 'git']);

/* 「没有工作目录」的拒绝文案（四个命令类工具共用一份）。
   两种成因必须分开说，否则**拒绝理由会把模型指到错的方向**：
   · 真没设 → 老话逐字不变（tool-audit 的 RE_BLOCKED / readable-audit 分档 / 历史落盘结果都按它读）；
   · 文档目录会话（docsOnly 把 workspace 置空）→ 工作目录明明设着，是这条会话主动收窄的。
     照抄「请让用户先选一个文件夹」会让模型去劝用户改设置，而真正该做的是切会话模式。
   「拒绝要说清三件事：为什么、能做什么、怎么办」（同 permissions.js 的 denyReason）。 */
function noWorkspaceError(docsOnly, why) {
  if (docsOnly) {
    return '文档目录会话：' + why + '。这条会话只认文档目录里的文件，命令类工具（run_command / run_tests / git / run_script）一律不执行。'
      + '看文档请用 read_file / list_dir / search_text（相对路径按文档目录解析）；'
      + '确实要跑命令或改代码，请让用户把这条会话的模式切到「工作目录」再试 —— '
      + '工作目录本身是设好的，不用去改设置；也不要换个工具名或换个写法重试同一个动作，结果一样。';
  }
  return '未设置工作目录：' + why + '。请让用户先在「高级设置 → 工作目录」选一个文件夹再重试；不要换个写法重试同一个动作。';
}

/* git（安全批次批②·参数化工具族）：把「查状态/看改动/暂存/提交」从 run_command 接走。
   参数化的本质：op 是白名单枚举、路径过 validatePathIn、message 走 execFile 实参（不经 shell，
   引号/元字符都只是字面量）—— 与自由命令的区别是可核对、可拒绝。
   刻意不收的 op：push/pull/fetch/clone（出网，commandNetwork 权限管的是 run_command 那条路，
   这里不给旁路）、reset/checkout/clean/rm（毁工作区）。要用它们走 run_command 确认条。 */
const GIT_OPS = new Set(['status', 'diff', 'log', 'show', 'add', 'commit']);

/* 路径实参的形状闸门：`-` 开头的一律不收 —— git 会把它当选项（`--output=x` 能把 diff 写成
   任意文件，`-c core.pager=…` 能带出命令执行）。路径要限定就传真实相对路径，过 validatePathIn。 */
function gitPathArgProblem(p) {
  const s = String(p == null ? '' : p);
  if (!s.trim()) return '空路径';
  if (s.startsWith('-')) return '路径不许以 - 开头（git 会把它当选项）：' + s;
  return '';
}

/* ref 白名单（show 用）：哈希 / HEAD / HEAD~N / HEAD^N / 标签分支名（字母数字._/-，但不得 - 开头）。
   不收任意字符串 —— `--output=…` 这类选项混进来就是上面那个洞。 */
function gitRefOk(ref) {
  const s = String(ref == null ? '' : ref).trim();
  if (!s || s.startsWith('-')) return false;
  return /^[0-9a-fA-F]{4,40}$/.test(s) || /^HEAD([~^]\d{1,3})*$/.test(s) || /^[A-Za-z0-9_][A-Za-z0-9._\/-]*$/.test(s);
}

// git 可执行文件探测：PATH 里找 git（win 上 git.exe / git.cmd 都认）。找不到给一句能照着做的话。
function findGitExe() {
  const names = process.platform === 'win32' ? ['git.exe', 'git.cmd'] : ['git'];
  const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const n of names) {
      try {
        const cand = path.join(d, n);
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
      } catch { /* 这个目录读不了就跳过 */ }
    }
  }
  return '';
}

/* op + args → git argv（纯函数，单测直调）。返回 { argv } 或 { error }。
   纪律：所有 argv 元素都是**定死的字面量或校验过的参数**，没有一处把用户/模型文本拼进 shell。
   -c core.quotepath=false：中文文件名不被转成八进制（确认条与结果里要能读）。
   --no-pager 防分页器挂住；status/diff/log 全是只读，add/commit 只动 .git 与工作区索引。 */
function gitArgvOf(args, roots) {
  const op = String(args.op == null ? '' : args.op).trim().toLowerCase();
  if (!GIT_OPS.has(op)) {
    return { error: 'git 只收这些操作：status / diff / log / show / add / commit（收到「' + op + '」）。'
      + 'push/pull/fetch/clone 出网、reset/checkout/clean 会毁工作区 —— 确实要用请走 run_command 让用户在确认条上核对。' };
  }
  const base = ['--no-pager', '-c', 'core.quotepath=false'];
  const paths = Array.isArray(args.paths) ? args.paths : (typeof args.paths === 'string' && args.paths ? [args.paths] : []);
  const checkedPaths = [];
  for (const p of paths) {
    const shape = gitPathArgProblem(p);
    if (shape) return { error: shape };
    const v = validatePathIn(roots, String(p));
    if (!v.ok) return { error: v.error };
    checkedPaths.push(v.resolved);
  }
  switch (op) {
    case 'status':
      return { argv: base.concat(['status', '--porcelain=v1', '-b']) };
    case 'diff': {
      const a = base.concat(['diff']);
      if (args.staged === true) a.push('--staged');
      a.push('--stat'); // 先给概要；全文 diff 可能巨大，模型要看某个文件的全文再传 paths 限定
      if (checkedPaths.length) a.push('--', ...checkedPaths);
      return { argv: a };
    }
    case 'log': {
      const nArg = parseInt(args.n, 10);
      const n = Number.isFinite(nArg) && nArg > 0 ? Math.min(nArg, 100) : 10;
      return { argv: base.concat(['log', '--oneline', '--decorate', '-n', String(n)]) };
    }
    case 'show': {
      const ref = args.ref == null || String(args.ref).trim() === '' ? 'HEAD' : String(args.ref).trim();
      if (!gitRefOk(ref)) return { error: 'ref 形状不对（只认提交哈希 / HEAD~N / 分支标签名，不收 - 开头的选项）：' + ref };
      return { argv: base.concat(['show', '--stat', '--format=medium', ref]) };
    }
    case 'add': {
      // 不给 paths：`add -u` 只暂存**已跟踪文件**的改动（不含新文件）——
      // 静默把未跟踪的一锅端进暂存区是「参数化」最不该有的意外。
      if (!checkedPaths.length) return { argv: base.concat(['add', '-u']) };
      return { argv: base.concat(['add', '--', ...checkedPaths]) };
    }
    case 'commit': {
      const msg = typeof args.message === 'string' ? args.message.trim() : '';
      if (!msg) return { error: 'commit 必须给 message（提交说明）' };
      if (msg.length > 2000) return { error: 'message 过长（上限 2000 字符）：提交说明写要点，细节放正文文档' };
      const gate = placeholderGate(msg);
      if (gate) return gate;
      return { argv: base.concat(['commit', '-m', msg]) };
    }
  }
  return { error: '未知 git 操作：' + op };
}

/* run_script（安全批次批③·参数化工具族）：把「跑一段脚本」从 run_command 的即席脚本豁免接走。
   与 git 同款本质：lang 是白名单枚举、code 是**完整原文**（确认条上可展开核对，不是 node -e 那种
   藏在引号里的半行）、args 是字面实参（spawn 不经 shell）。
   会话级记忆：用户批准过的脚本按**内容哈希**记住（sess.trustedScripts，随会话落盘），逐字节相同
   再跑不重复问；改一个字节哈希就变、重新问。判定权威在主进程（annotateScriptApprovals 随
   chat:tool-call 下发，同 sensitiveReads 先例）；自身源码树闸门照样压住自动放行（tool-confirm）。 */
const SCRIPT_LANGS = new Set(['node', 'python']);
const SCRIPT_CODE_CAP = 64 * 1024; // 脚本原文上限：确认条要能展开读完，64KB 已是极长脚本
const SCRIPT_ARGS_MAX = 32;
const TRUSTED_SCRIPTS_CAP = 64;    // 每会话记忆上限（FIFO 淘汰最旧；哈希列表随会话落盘，别让它无限长）

/* 内容哈希 = sha256(lang + '\0' + code)。lang 进哈希：同一段文本换解释器是另一件事，必须重新问。
   args **不进**哈希？——进。args 是脚本行为的一部分（`node x.js --delete` 与 `node x.js` 不是一件事），
   所以哈希覆盖 lang + code + args 三者（见 scriptHashOf）。 */
function scriptHashOf(args) {
  const lang = String(args && args.lang == null ? '' : args.lang).trim().toLowerCase();
  const code = String(args && args.code == null ? '' : args.code);
  const argv = Array.isArray(args && args.args) ? args.args.map((a) => String(a == null ? '' : a)) : [];
  return require('crypto').createHash('sha256').update(lang + '\0' + code + '\0' + JSON.stringify(argv)).digest('hex');
}

/* 参数形状闸门（纯函数，单测直调）。返回 { lang, code, argv } 或 { error }。
   纪律与 gitArgvOf 同款：所有进 spawn 的元素都是校验过的参数，没有一处拼 shell。 */
function scriptArgsOf(args) {
  const lang = String(args && args.lang == null ? '' : args.lang).trim().toLowerCase();
  if (!SCRIPT_LANGS.has(lang)) {
    return { error: 'run_script 只认 node / python（收到「' + lang + '」）。别的解释器请走 run_command 让用户在确认条上核对。' };
  }
  const code = args && args.code;
  if (typeof code !== 'string' || !code.trim()) return { error: 'code 不能为空：要跑的脚本原文' };
  if (code.length > SCRIPT_CODE_CAP) return { error: '脚本过长（上限 ' + SCRIPT_CODE_CAP + ' 字符）：拆小或写成文件用 run_command 跑' };
  const gate = placeholderGate(code); // 不许把掩码占位符当代码跑（与 write_file 同一条纪律）
  if (gate) return gate;
  const rawArgs = args && args.args;
  const argv = [];
  if (rawArgs != null) {
    if (!Array.isArray(rawArgs)) return { error: 'args 必须是字符串数组（字面实参，不经 shell）' };
    if (rawArgs.length > SCRIPT_ARGS_MAX) return { error: 'args 过多（上限 ' + SCRIPT_ARGS_MAX + ' 个）' };
    for (const a of rawArgs) {
      const s = String(a == null ? '' : a);
      // - 开头的一律不收：spawn 不经 shell，但解释器自己会把 -x 当选项（node --eval=… 能再套一层脚本，
      // 等于把「完整原文可核对」这个前提掏空）。要传选项请写进 code 里让人看见。
      if (s.startsWith('-')) return { error: 'args 不许以 - 开头（解释器会把它当选项，绕开原文核对）：' + s };
      argv.push(s);
    }
  }
  return { lang, code, argv };
}

/* 脚本里的敏感路径硬拒（与 run_command 第二刀同一份表、同一条取向）：
   脚本能读能改能发出去，钥匙一旦进了 stdout 就跟着工具结果出了网。
   ⚠ 诚实边界：提取是启发式（绝对路径明写才抓得到）；相对路径/变量/base64 抓不到 ——
   确认条上的人仍是最后防线，这道闸挡的是最常见形态。 */
function scriptSensitiveHits(code) {
  const out = [];
  for (const p of commandPaths.absPathsIn(code)) {
    if (commandPaths.looksLikeCodeText(p)) continue;
    if (sensitive.looksSensitive(p)) {
      const rule = sensitive.RULES.find((r) => r.re.test(p));
      out.push({ path: p, why: rule ? rule.why : '敏感路径' });
    }
  }
  return out;
}

/* 给一批待确认的调用附上「这段脚本本会话已批准过」标记（按 tool_call_id 索引，同 sensitiveReads 形状）。
   trusted = 会话上的哈希数组（sess.trustedScripts）。判定权威在主进程：渲染层只认下发的这一位。
   非 run_script / 脏参数一律跳过（不标记 = 按需确认，方向安全）。 */
function annotateScriptApprovals(calls, trusted) {
  const out = {};
  const set = new Set(Array.isArray(trusted) ? trusted : []);
  if (!set.size) return out;
  for (const c of calls || []) {
    if (!c || !c.function || c.function.name !== 'run_script') continue;
    let args = {};
    try { args = JSON.parse(c.function.arguments || '{}'); } catch { continue; }
    if (set.has(scriptHashOf(args))) out[c.id] = true;
  }
  return out;
}

/* 会话记忆写入（纯函数）：批准过的脚本哈希进 sess.trustedScripts（FIFO，上限 TRUSTED_SCRIPTS_CAP）。
   返回是否真加了新条目（调用方据此决定要不要 scheduleSave）。已存在不重复记（也不刷新位置 ——
   刷新会让「最旧」永远淘汰不掉，FIFO 就名存实亡）。 */
function rememberScript(sess, args) {
  if (!sess) return false;
  const h = scriptHashOf(args);
  if (!Array.isArray(sess.trustedScripts)) sess.trustedScripts = [];
  if (sess.trustedScripts.includes(h)) return false;
  sess.trustedScripts.push(h);
  while (sess.trustedScripts.length > TRUSTED_SCRIPTS_CAP) sess.trustedScripts.shift();
  return true;
}

/* 单个根的完整校验（就是上面那两层）。返回里多带一个 root = 命中哪个根：
   **search_text 需要它** —— 命中的文件可能落在文档目录里，拿工作目录去算 path.relative
   会得到一串 `..\..\`，模型据此拼不出能用的路径（那是「报了个位置、但位置没用」的静默劣化）。
   label 只用于错误文案：单根时必须逐字保持「工作目录」那句老话 ——
   tools/tool-audit.js 的 RE_BLOCKED、readable-audit 的分档、以及历史上落盘的工具结果都按它读。 */
function checkInsideRoot(root, relativePath, label) {
  const who = label || '工作目录';
  const rootResolved = path.resolve(root);
  const resolved = path.resolve(rootResolved, relativePath);
  if (!isInside(resolved, rootResolved)) {
    return { ok: false, error: '路径越界：不允许访问' + who + '外的文件' };
  }
  const realTarget = realPathOf(resolved);
  const realRoot = realPathOf(rootResolved);
  if (!realTarget || !realRoot) {
    return { ok: false, error: '路径越界：无法解析真实路径（realpath 失败），保守拒绝' };
  }
  if (!isInside(realTarget, realRoot)) {
    return { ok: false, error: '路径越界：软链/目录联接指向' + who + '之外' };
  }
  return { ok: true, resolved, root: rootResolved };
}

/* 单根校验（工作目录）——**签名与文案一个字未改**，因为还有一批老调用点在按它读：
   run_command 的重定向落点（tools.js 内）、tools/tool-audit.js 与 tools/readable-audit.js 的重放/分档、
   以及 store.json 里已经落盘的那些工具结果。文档目录**不参与**「命令的输出落到哪儿算越界」这一判：
   命令比文件工具宽（能读、能改、能发出去），落到文档目录同样值得多问一句。 */
function validatePath(workspace, relativePath) {
  if (!workspace) {
    return { ok: false, error: '未设置工作目录' };
  }
  return checkInsideRoot(workspace, relativePath, '工作目录');
}

/* 多根校验：文件工具用（read_file / list_dir / search_text / write_file / edit_file）。
   相对路径按**第一个根（工作目录）**解析 —— 工具表里那句「相对路径按工作目录解析」就是这一行；
   要用文档目录就给绝对路径（path.resolve 遇到绝对路径直接返回它本身）。
   全落空时的文案把根**摊出来**：模型只有知道能写到哪儿，才会去纠正自己那条路径；
   否则它只会换个写法重试同一个越界位置（「拒绝要说清三件事」，见 permissions.js 的 denyReason）。 */
function validatePathIn(roots, relativePath, label) {
  if (!roots || !roots.length) {
    return { ok: false, error: '未设置工作目录' };
  }
  // label：单根时那个根叫什么（默认「工作目录」，老调用点逐字不变）。
  // 文档目录会话把它改成「文档目录」—— 否则模型看到「不允许访问工作目录外的文件」，
  // 会以为该回工作目录去写，而这条会话根本不许碰那里。
  const single = label || '工作目录';
  for (const r of roots) {
    const v = checkInsideRoot(r, relativePath, roots.length > 1 ? '可访问目录' : single);
    if (v.ok) return v;
  }
  return { ok: false, error: '路径越界：只允许访问这些目录内的文件：' + roots.join('、') };
}

// --- run_command 落盘护栏辅助 ---

function safeSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

// 智能单位：避免 7 字节显示成 "0MB" 这种无信息量的结果
function fmtSize(bytes) {
  if (bytes < 1024) return bytes + 'B';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + 'KB';
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(2) + 'MB';
  return (bytes / 1073741824).toFixed(2) + 'GB';
}

// --- run_command 输出截断 ---
// 两个旋钮必须分开，别混成一个：
//   · maxBuffer（Node 侧捕获上限）：超了 exec 直接杀进程、stdout 全丢 —— 原 bug 的病灶。
//   · TOOL_OUTPUT_CAP（返回给模型的上限）：受上下文窗口约束（16KB ≈ 4.6K token），与 maxBuffer 无关；
//     不能把 1MB 原样丢回模型（按 3.5 字符/token 约 285K token，会击穿 128K 窗口）。
// 只截头部对 run_command 近乎无用（npm test / 报错栈的有用信息都在尾部），故首尾加权保留。
const TOOL_OUTPUT_CAP = 16 * 1024;
function truncateOutput(s, cap = TOOL_OUTPUT_CAP) {
  if (typeof s !== 'string' || s.length <= cap) {
    return { truncated: false, text: typeof s === 'string' ? s : '' };
  }
  const head = Math.floor(cap * 0.25);
  const tail = cap - head;
  const omitted = s.length - head - tail;
  return {
    truncated: true,
    text: s.slice(0, head)
      + `\n…[输出已截断：共 ${s.length} 字节，省略中间 ${omitted}，保留首 ${head}+尾 ${tail}。完整输出请重定向到文件后用 read_file 分页查看，或用 head/tail/限定路径缩小范围]…\n`
      + s.slice(s.length - tail),
  };
}

// Windows 设备名（nul/con/prn/aux/com1-9/lpt1-9）不是文件落点：`>nul` 是最常见的「丢弃输出」写法，
// 把它当落点只会在确认条上泼噪音（误报）。大小写不敏感。
function isDeviceName(t) {
  return /^(nul|con|prn|aux|com[1-9]|lpt[1-9])$/i.test(t);
}

// 从命令行里识别 `>` / `>>` 重定向目标文件，解析为绝对路径。
// 返回 [] 表示无重定向（此时 stdout 走 maxBuffer，原护栏足够）。
function detectRedirectTargets(cmd, workspace) {
  if (!cmd) return [];
  const targets = [];
  // 匹配 > 或 >> 后面跟的目标（含带引号路径）。
  // `>` 前是 `=` 时不算（`=>` 是箭头/比较符，不是重定向）；`>` 后紧跟 `=` 时也不算（`>=` 是大于等于）。
  const re = /(?<!=)>>?(?!=)\s*("[^"]+"|'[^']+'|\S+)/g; // (?!=)：`>=` 不算重定向，见上
  let m;
  while ((m = re.exec(cmd)) !== null) {
    let t = m[1].replace(/^["']|["']$/g, '');
    // 过滤掉 2>&1、&> 之类的伪目标
    if (/^\d?&\d?$/.test(t) || t.startsWith('&')) continue;
    if (isDeviceName(t)) continue;
    if (/[|<>]/.test(t)) continue;
    try {
      targets.push(path.resolve(workspace || process.cwd(), t));
    } catch {}
  }
  return [...new Set(targets)];
}

// 重定向落点校验：把 detectRedirectTargets 的结果逐个过 validatePath，列出落在工作目录之外的目标。
// 只判定、不拦截——run_command 前面有确认条兜底，重点是让用户「看见」输出会被写到哪儿（渲染层据此标红）。
// 未设置工作目录时**不逐条判越界**（那种情况下 validatePath 一律失败，逐条判会让确认条泛红 = 噪音）：
// 2026-12 起 run_command / run_script 在无 workspace 时**执行侧硬拒**（不再是「提示后照跑」），
// 确认条的 noWorkspace 黄字改为「点允许也会被拒」的预告（chat:tool-call 仍下发该标记）。
function validateRedirectTargets(cmd, workspace) {
  const targets = detectRedirectTargets(cmd, workspace);
  if (!workspace) return { targets, outside: [] };
  const outside = targets.filter((p) => !validatePath(workspace, p).ok);
  return { targets, outside };
}

// 给一批待确认的工具调用附上「重定向落点越界」告警，供主进程随 chat:tool-call 下发给确认条标红。
// 返回 { [tool_call_id]: [越界目标, ...] }，只含确有越界的调用；非 run_command 一律跳过。
function annotateRedirectWarnings(calls, workspace) {
  const out = {};
  for (const c of calls || []) {
    if (!c || !c.function || c.function.name !== 'run_command') continue;
    let args = {};
    try { args = JSON.parse(c.function.arguments || '{}'); } catch {}
    const { outside } = validateRedirectTargets(args.cmd, workspace);
    if (outside.length) out[c.id] = outside;
  }
  return out;
}

// 给一批待确认的工具调用附上「命令里提到的工作目录外绝对路径」提示（run_command 边界三刀·第一刀）。
// 与 annotateRedirectWarnings 同形状（按 tool_call_id 索引），但口径不同：那边只认 `>`/`>>` 落点，
// 这边把命令文本里**任何**越界绝对路径摊出来（`type C:\Users\x\...` 这种读越界不留磁盘痕迹，
// 确认条是用户唯一能看见它的地方）。提取真源 src/shared/command-paths.js（与 tool-audit 同一把尺）；
// 代码/正则文本噪音（looksLikeCodeText）滤掉 —— 确认条泛红等于训练用户闭眼点允许。
// **只提示、不拦截**（第一刀零行为变化）；敏感路径的硬拒在第二刀（sensitiveCommandHits）。
function annotateCommandPaths(calls, workspace) {
  const out = {};
  if (!workspace) return out; // 无工作目录不逐条判（同 validateRedirectTargets 的取舍：避免泛红噪音）
  for (const c of calls || []) {
    if (!c || !c.function || c.function.name !== 'run_command') continue;
    let args = {};
    try { args = JSON.parse(c.function.arguments || '{}'); } catch {}
    const outside = commandPaths.absPathsIn(args.cmd)
      .filter((p) => !commandPaths.looksLikeCodeText(p))
      .filter((p) => !validatePath(workspace, p).ok);
    if (outside.length) out[c.id] = outside;
  }
  return out;
}

// 第四刀（2026-12，审计立项）：命令里提到的越界绝对路径**按档升格**。
// 案底：tool-audit 真库 [C2]/[D] 报出 13 条命令碰过用户数据/凭据目录（AppData\Roaming\mini-chat\store.db
// 本尊在列）—— 第一刀只提示不拦，红字依赖人肉认出「这不是我要它干的事」，而确认条泛红
// 等于训练用户闭眼点允许。升格口径与第三刀（越界落点）同款：**红档（用户数据/凭据目录）
// 与祖先档（工作目录的上一层）默认拒**，豁免一次性、绑定这一条命令（allowOutsideCommand）；
// worth（其它越界）与 benign（系统/程序目录、盘符根）**仍只提示** —— 天天出现的正常命令
// （node "C:\Program Files\..."、dir D:\）不许被闸砸掉。
// 分级真源 shared/command-paths.classifyOutside（与审计同一把尺，搬入论证见该文件）。
// ⚠ 诚实边界：与第一/二刀同 —— 形态启发式，变量/相对路径/base64 提取不到；这一刀挡的是
//   「私人目录明写在命令里」，人工确认条仍是最后防线。
// 返回 [{path, level, why}]（why 来自分级器，拒绝文案要说清挡的是哪一档）。
function outsideCommandHits(cmd, workspace) {
  const out = [];
  if (!workspace) return out; // 无 workspace 不逐条判（执行侧入口已硬拒，走不到这里）
  for (const p of commandPaths.absPathsIn(cmd)) {
    if (commandPaths.looksLikeCodeText(p)) continue;
    if (validatePath(workspace, p).ok) continue;
    const c = commandPaths.classifyOutside(p, workspace);
    if (c.level === 'red' || c.level === 'ancestor') out.push({ path: p, level: c.level, why: c.why });
  }
  return out;
}

// 给一批待确认的工具调用附上「红档/祖先档越界路径」标记（确认条据此画默认拒预告 + 豁免勾选框）。
// 与 annotateCommandPaths（第一刀，全量提示）分开下发：那边管「让人看见」，这边管「不勾就拒」。
function annotateOutsideCommandWarnings(calls, workspace) {
  const out = {};
  for (const c of calls || []) {
    if (!c || !c.function || c.function.name !== 'run_command') continue;
    let args = {};
    try { args = JSON.parse(c.function.arguments || '{}'); } catch {}
    const hits = outsideCommandHits(args.cmd, workspace);
    if (hits.length) out[c.id] = hits;
  }
  return out;
}

// 第二刀（run_command 边界三刀，2026-12 用户拍板）：命令文本里**明摆着写出的**敏感路径。
// 补的是两条通道的政策一致性：read_file 对钥匙是「降级为需确认」（sensitive.js 设计决定②），
// 而 run_command 一句 `type C:\Users\x\.ssh\id_rsa` 就绕过了那道确认 —— 同一份表，两条通道
// 松紧不同，宽的那条等于没拦。这里把 run_command 补成硬拒（与 doctype-guard.checkCommand 同级）。
// 提取用 shared/command-paths 同一把尺（与审计/确认条提示同源），判定用 shared/sensitive 同一份表。
// ⚠ 诚实边界：提取是启发式 —— 相对路径（type .ssh\id_rsa）、变量、base64 都提取不到；
//   这一刀挡的是「绝对路径明写在命令里」这一最常见形态，人工确认条仍是最后防线。
// 返回 [{path, why}]（why 来自敏感表，拒绝文案要说清挡的是哪类事故）。
function sensitiveCommandHits(cmd) {
  const out = [];
  for (const p of commandPaths.absPathsIn(cmd)) {
    if (commandPaths.looksLikeCodeText(p)) continue; // 代码/正则文本噪音不算点名
    if (sensitive.looksSensitive(p)) {
      const rule = sensitive.RULES.find((r) => r.re.test(p));
      out.push({ path: p, why: rule ? rule.why : '敏感路径' });
    }
  }
  return out;
}

// 出网提示（给确认条标红）：命中就返回 { [tool_call_id]: {name, why} }。与 annotateRedirectWarnings
// 同形状，但**故意不看权限开关**：开关管的是「能不能执行」，这一行管的是「这条命令会往外发东西」。
// 允许出网 ≠ 不用看见它在往外发什么 —— 用户要能对着那一行认出「我没让它干这个」。
function annotateNetWarnings(calls) {
  const out = {};
  for (const c of calls || []) {
    if (!c || !c.function || c.function.name !== 'run_command') continue;
    let args = {};
    try { args = JSON.parse(c.function.arguments || '{}'); } catch {}
    const hit = doctypeGuard.netToolOf(args.cmd);
    if (hit) out[c.id] = { name: hit.name, why: hit.why || '' };
  }
  return out;
}

// 安装提示（给确认条列「包名/版本/来源」三字段）：命中就返回 { [tool_call_id]: hit }。
// 与 annotateNetWarnings 同形状、同纪律：不看开关 —— 开关管「能不能执行」，这一行管
// 「这条命令要往机器里引入什么新代码」。审一行命令很难，审三个字段容易（安全批次的设计点）。
function annotateInstallWarnings(calls) {
  const out = {};
  for (const c of calls || []) {
    if (!c || !c.function || c.function.name !== 'run_command') continue;
    let args = {};
    try { args = JSON.parse(c.function.arguments || '{}'); } catch {}
    const hit = doctypeGuard.installToolOf(args.cmd);
    if (hit) out[c.id] = hit;
  }
  return out;
}

// 即席脚本（安全批次第 3 步升格）：与 net/install 同形状下发 —— 它现在连着执行闸门与豁免回程
// （checkCommand 第五道默认拒，确认条勾选 allowAdhocCommand 一次性放行），不再只是渲染层现算的警示。
function annotateAdhocWarnings(calls) {
  const out = {};
  for (const c of calls || []) {
    if (!c || !c.function || c.function.name !== 'run_command') continue;
    let args = {};
    try { args = JSON.parse(c.function.arguments || '{}'); } catch {}
    const hit = doctypeGuard.adhocScriptOf(args.cmd);
    if (hit) out[c.id] = hit;
  }
  return out;
}

// --- run_command 的子进程护栏：环境变量白名单 / 超时杀整棵树 ---

/* 子进程的**环境变量白名单**。为什么不是全继承：`exec` 不传 env 时会把 process.env 整个交给
   子进程，于是用户 shell 里的 OPENAI_API_KEY / AWS_SECRET_ACCESS_KEY / GH_TOKEN 对模型发出的
   每一条命令都是白送的 —— 模型让 `node -e "console.log(process.env)"` 跑一下就读到了，
   而这条命令在自己的确认条上看着完全无害（它不碰任何文件、也不在禁止名单里）。
   密钥的保护不能止步于「读不到 store.json」，否则「加密保存」只是换了个地方被读走。
   取舍：只放行「跑起来真需要」的那一批（路径 / 临时目录 / 家目录 / 语言与终端）。
   **凭证类变量一个都不许加进来**；某个工具链确实要的（JAVA_HOME 这类非凭证的）加在这里，
   并在注释里写清为什么它不是凭证。 */
const CHILD_ENV_KEEP = new Set([
  // 进程与系统
  'path', 'pathext', 'systemroot', 'windir', 'comspec', 'systemdrive', 'os',
  'processor_architecture', 'processor_identifier', 'number_of_processors',
  'programfiles', 'programfiles(x86)', 'programw6432', 'commonprogramfiles', 'commonprogramfiles(x86)',
  'programdata', 'allusersprofile',
  // 用户与家目录（git / npm / pip 都要）
  'userprofile', 'home', 'homedrive', 'homepath', 'appdata', 'localappdata', 'username', 'userdomain',
  // 临时目录与终端
  'temp', 'tmp', 'lang', 'lc_all', 'lc_ctype', 'tz', 'term', 'shell', 'psmodulepath',
  // 非凭证类的工具链（按需加；加之前先问一句「它会带出钥匙吗」）
  'java_home', 'gopath', 'goroot', 'cargo_home', 'rustup_home', 'pythonpath', 'pythonhome',
  'maven_home', 'm2_home', 'gradle_home', 'nvm_home', 'nvm_symlink', 'dotnet_root',
]);

function childEnv() {
  const out = {};
  const src = process.env || {};
  for (const k of Object.keys(src)) {
    if (CHILD_ENV_KEEP.has(k.toLowerCase())) out[k] = src[k];
  }
  return out;
}

/* 命令超时上限。默认 60 秒；测试用 MINICHAT_CMD_TIMEOUT_MS 压到几百毫秒
   （与 MINICHAT_EGRESS_LOG 同一手法：只给测试的旋钮，界面上不暴露）。 */
const CMD_TIMEOUT_MS = (() => {
  const v = parseInt(process.env.MINICHAT_CMD_TIMEOUT_MS, 10);
  return Number.isFinite(v) && v > 0 ? v : 60000;
})();

/* 杀掉**整棵**进程树。事故（2026-09-14）：exec 的 timeout 只杀外层 cmd.exe，它派出来的孙进程
   变成孤儿继续跑 —— 那次跑了 107 分钟、写出 6.89GB，而模型全程只看到「成功」。
   Windows 用 `taskkill /T /F`（/T 才是「连子树一起」）；其它平台尽量按进程组杀。
   这是本文件里唯一接近「沙箱」的东西，而且只管「别失控」，不管「能做什么」。 */
function killProcessTree(pid) {
  const n = Number(pid);
  if (!n || !Number.isFinite(n)) return false;
  try {
    if (process.platform === 'win32') {
      require('child_process').spawn('taskkill', ['/PID', String(n), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try { process.kill(-n, 'SIGKILL'); } catch { process.kill(n, 'SIGKILL'); }
    }
    return true;
  } catch { return false; }
}

/* ---------------- 大工具输出外置（安全批次第 4 步，「工具结果占位符化」） ----------------
   病灶：历史区折叠（chat-service 的 HIST_TOOL_*）只管「最后一个 user 之前」；**当前轮**的
   工具结果原样进 wire，而工具循环里每一轮都全量重发 —— 48 轮 × 16KB 截断上限 ≈ 768KB/请求，
   与 read_file 分页之前的「27 轮 ≈2.7M tokens」同形，只是换了个入口。
   对策：单条结果序列化后超过 SPILL_THRESHOLD 就整份落盘（<userData>/tool-outputs/<sha256>.json），
   上下文里只留「首尾预览 + spill_ref」。模型要全文时用 read_file 传 path=spill_ref 分页读回
   （与 read_file 同一套分页纪律：绝不静默截断）。
   四条纪律：
     · 先写盘再换引用（与 blobs 同序）：写失败 → 原样返回，绝不引用一个不存在的文件；
     · 文件名 = 内容 sha256 → 同输出天然去重；引用白名单 ^[0-9a-f]{64}\.json$（防 ../ 与大小写绕）；
     · 预览**绝不静默**：必须说清共多少字节、全文在哪、怎么读回 —— 否则模型会把预览当全文下结论；
     · 未 init（纯 node 单测 / 早期启动）→ 整条跳过，行为与升级前逐字相同。
   掩码时序：ipc 在 executeTool 之后才 maskToolResults —— 外置文件里是**未掩码**原文，
   与 debug/ 同一性质（localdata.DATA_PLACES 已按 sensitive:true 登记，总览/清理/保留期都管它）。 */
const SPILL_THRESHOLD = 8 * 1024; // 单条结果（JSON 序列化后）超过它就外置；8KB ≈ 2.3K token
const SPILL_PREVIEW_HEAD = 1200;
const SPILL_PREVIEW_TAIL = 600;
const SPILL_REF_RE = /^([0-9a-f]{64})\.json$/;

// 只认白名单形状；不合法返回 null（调用方按普通路径处理，绝不拼 ../）
function parseSpillRef(s) {
  const m = SPILL_REF_RE.exec(String(s == null ? '' : s).trim());
  return m ? m[0] : null;
}

// 外置一份工具结果。返回 null = 没外置（未超阈值 / 未 init / 写盘失败），调用方原样用。
function spillResult(result) {
  let text;
  try { text = JSON.stringify(result); } catch { return null; }
  if (typeof text !== 'string' || text.length <= SPILL_THRESHOLD) return null;
  const dir = localdata.toolOutputsDir();
  if (!dir) return null;
  const name = require('crypto').createHash('sha256').update(text).digest('hex') + '.json';
  try {
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) fs.writeFileSync(p, text, 'utf8'); // 内容哈希同名 = 同内容，不必重写
  } catch { return null; } // 写不进去就当没外置：宁可占上下文，也不许引用悬空
  const head = text.slice(0, SPILL_PREVIEW_HEAD);
  const tail = text.slice(text.length - SPILL_PREVIEW_TAIL);
  return {
    spilled: true,
    total_bytes: text.length,
    preview_head: head,
    preview_tail: tail,
    spill_ref: name,
    note: `结果共 ${text.length} 字节，超过单条上限（${SPILL_THRESHOLD}），完整内容已外置到本机（未发给模型）。`
      + `上面只是首 ${SPILL_PREVIEW_HEAD} + 尾 ${SPILL_PREVIEW_TAIL} 字节的预览，不是全文 —— 不要只凭预览下结论。`
      + `需要完整内容时用 read_file 传 path="${name}"（同样分页，next_start_line 续读）；`
      + `只找特定内容时对它用 search_text 更省 token。`,
  };
}

// read_file 的 spill 分支：白名单校验 → 读盘 → 与文件读取**同一套**分页（调用方复用下面的分页代码）。
// 返回 { ok, raw } 或 { ok:false, error }；不抛。
function readSpillRaw(ref) {
  const name = parseSpillRef(ref);
  if (!name) return { ok: false, error: 'spill_ref 形状不对（要 64 位小写十六进制 + .json）' };
  const dir = localdata.toolOutputsDir();
  if (!dir) return { ok: false, error: '外置存储未初始化（应用还没就绪）' };
  const p = path.join(dir, name);
  try {
    if (!fs.existsSync(p)) return { ok: false, error: '这份外置输出已不在本机（可能被「清除工具输出副本」或保留期清掉了）：' + name };
    return { ok: true, raw: fs.readFileSync(p, 'utf8') };
  } catch (e) { return { ok: false, error: '读取外置输出失败：' + e.message }; }
}

/* 按行分页（read_file 与 spill 读回共用一份 —— 两处分页逻辑必然走样，所以只此一处）。
   纪律：**绝不静默截断** —— 必须报 total_lines 与 next_start_line，否则模型会以为内容就这么长。
   label 只进 note 文案（「文件共 N 行」/「外置输出共 N 行」），判据与字段一个不变。 */
const READ_LINE_DEFAULT = 400;
const READ_LINE_MAX = 2000;
const READ_BYTE_CAP = 32 * 1024;
function pageText(raw, args, label) {
  const lines = raw.split('\n');
  const totalLines = lines.length;
  const startArg = parseInt(args.start_line, 10);
  const start = Number.isFinite(startArg) && startArg > 0 ? startArg : 1;
  if (start > totalLines) {
    return { error: `start_line=${start} 超出文件末尾（${label}共 ${totalLines} 行）` };
  }
  const maxArg = parseInt(args.max_lines, 10);
  const maxLines = Number.isFinite(maxArg) && maxArg > 0
    ? Math.min(maxArg, READ_LINE_MAX)
    : READ_LINE_DEFAULT;

  const from = start - 1;         // 转数组下标
  const taken = [];
  let bytes = 0;
  let i = from;
  let byteCut = false;            // 因字节预算提前收页（区别于「行数用满」）
  let lineCut = false;            // 单行超预算被硬截（这一行的尾部没给出来 —— truncated 必须为 true）
  for (; i < totalLines && taken.length < maxLines; i++) {
    const ln = lines[i];
    if (ln.length > READ_BYTE_CAP) {
      // 单行就超预算（压缩 bundle / 无换行的长 JSON）：硬截这一行，否则一行就能击穿窗口
      taken.push(ln.slice(0, READ_BYTE_CAP) + `…[本行共 ${ln.length} 字符，已截断]`);
      i++;
      byteCut = true;
      lineCut = true;
      break;
    }
    if (bytes + ln.length + 1 > READ_BYTE_CAP && taken.length > 0) { byteCut = true; break; }
    taken.push(ln);
    bytes += ln.length + 1;
  }
  // i 此时指向「第一个未返回的行」的下标；1-based 的下一页起点就是 i+1
  const nextStart = i < totalLines ? i + 1 : null;
  const out = {
    content: taken.join('\n'),
    // 单行硬截也是截断：哪怕它是最后一行（没有下一页），内容也没给全 —— 不许报 false
    truncated: nextStart !== null || lineCut,
    total_lines: totalLines,
    lines_returned: taken.length,
    start_line: start,
  };
  if (nextStart) {
    out.next_start_line = nextStart;
    out.note = byteCut
      ? `已返回第 ${start}–${i} 行（单页 ${READ_BYTE_CAP} 字节上限提前收页），${label}共 ${totalLines} 行。`
        + `续读传 start_line=${nextStart}；若只是找特定内容，用 search_text 更省 token。`
      : `已返回第 ${start}–${i} 行（每页最多 ${maxLines} 行），${label}共 ${totalLines} 行。`
        + `续读传 start_line=${nextStart}；若只是找特定内容，用 search_text 更省 token。`;
  } else if (lineCut) {
    out.note = `最后一行超过单页 ${READ_BYTE_CAP} 字节上限，已硬截（行内标记说了原长）。`
      + `这是${label}的最后一行，没有下一页；需要完整内容请让用户直接看原文件。`;
  }
  return out;
}

// 禁碰名单（2026-12）：命中 = 用户点名不许碰的位置 → 硬拒，读也拒，无豁免通道。
// 判定真源 shared/denylist.js；规则来自设置 denyPaths（ipc 经 opts 传入，主进程自己握着的设置）。
// 返回拒绝结果或 null。文案说清三件事：为什么、谁定的、怎么解除 —— 模型不许换写法重试。
function denyGate(p, opts, workspace) {
  const rules = opts && Array.isArray(opts.denyPaths) ? opts.denyPaths : [];
  if (!rules.length) return null;
  const rule = denylist.hitOf(p, rules, workspace);
  if (!rule) return null;
  return {
    error: '禁止访问：「' + p + '」命中用户设置的禁碰名单（规则：' + rule + '）。'
      + '这是用户点名不许碰的位置 —— 读、写、列目录、搜索、命令一律拒绝，没有本次豁免。'
      + '不要换个写法（相对路径、变量、软链、命令、脚本）重试同一个动作，结果一样。'
      + '确实需要访问时，请让用户自己到「设置 → 文件目录 → 禁碰名单」里删掉那条规则。',
  };
}

/* ---------------- 文件附件登记（2026-12「📎 可以传文件」） ----------------
   产品语义（composer.js 那段「三条路等一个决定」的拍板结果，路 ① 的收窄版）：
   附件**不复制、不内联**，只把「用户亲手挑的这个文件」登记成一条可读引用 ——
   消息里留一行「📎 已附加文件：<绝对路径>（体积）」，模型用自己的 read_file 去读，
   读的那一刻照常过全部闸门（禁碰名单 / 写死规则 / 文档目录提取 / 分页）。
   零 token 成本、零新增写盘面（不碰 writeFiles 那道闸），文件本体一个字节不动。

   安全边界（刻意收窄，改前必读）：
   · 登记只来自**系统选择对话框**（dialog:pick-file）—— 用户在对话框里点的那一下就是许可；
     粘贴 / 拖放来的 File 没有真实路径（Electron 44 起 File.path 已移除），进不了这条路。
   · 登记时仍过两道硬闸：禁碰名单（用户意志，无豁免）与 sensitive.looksSensitive（钥匙形状，
     无豁免 —— 与 run_command 第二刀同一口径：这类路径连降级确认都不给）。
   · 写死规则（doctype）**不在登记时拦**：PDF/docx 正是用户最想传的东西，拦在登记等于功能白做；
     拦在读的那一刻（read_file 的既有闸门），模型会拿到「该怎么办」的指路文案。
   · 登记簿是**会话级**的（chat:start 随 params 注入 → toolContexts → executeTool opts），
     别的会话读不到；validatePathIn 落空后先查登记簿再判越界 —— 登记过的绝对路径视同用户授权。
   · ⚠ 软链：read_file 对登记路径仍做 realpath 复核（realPathOf），链子指向禁碰/敏感位置照样拒。 */
/* 预览前的类型判定（file:preview 用，与 read_file 同一套顺序）：
   文档目录豁免 → {docEx}；写死规则命中 → {blocked}；都不是 → null（可按文本读）。
   收在 tools.js 是为了「doctype-guard 的消费者只有工具层」那条静态护栏成立 ——
   ipc 不直接 require 规则表，判定权威与 read_file 同住一处。 */
function attachPreviewGate(resolved, opts) {
  const docDir = opts && typeof opts.docDir === 'string' ? opts.docDir : '';
  const ex = doctypeGuard.docDirExempt(resolved, docDir);
  if (ex) return { docEx: ex };
  const blocked = doctypeGuard.checkPath(resolved);
  if (blocked) return { blocked };
  return null;
}

function attachFileProblem(p, workspace, opts) {
  const s = String(p == null ? '' : p).trim();
  if (!s || !path.isAbsolute(s)) return '不是绝对路径';
  const rules = opts && Array.isArray(opts.denyPaths) ? opts.denyPaths : [];
  const rule = denylist.hitOf(s, rules, workspace);
  if (rule) return '命中禁碰名单（规则：' + rule + '）—— 用户点名不许碰的位置，附加也不行';
  if (sensitive.looksSensitive(s)) return '疑似密钥/凭据文件（.env、私钥、credentials 这类）—— 这类文件不进对话，需要时请自己打开后把相关内容贴过来';
  let st;
  try { st = fs.statSync(s); } catch { return '读不到这个文件（不存在或无权限）'; }
  if (!st.isFile()) return '不是文件（目录不能附加）';
  if (!st.size) return '空文件';
  if (st.size > ATTACH_FILE_MAX_BYTES) return '超过 ' + Math.round(ATTACH_FILE_MAX_BYTES / 1024 / 1024) + 'MB';
  return '';
}
const ATTACH_FILE_MAX_BYTES = 20 * 1024 * 1024; // 登记上限：read_file 本来就分页，这里只挡「点错成整块磁盘镜像」这类事故

// 命令/脚本文本里的禁碰名单命中（与 sensitiveCommandHits 同款提取、同一诚实边界：
// 绝对路径明写才抓得到；这里额外把**相对路径 token**也按 cwd=workspace 解析判一遍 ——
// 命令的 cwd 定死是 workspace，`type private\a.txt` 这种直写形态抓得住；变量/base64 仍抓不到）。
function denyTextHits(text, opts, workspace) {
  const rules = opts && Array.isArray(opts.denyPaths) ? opts.denyPaths : [];
  if (!rules.length) return [];
  const hits = denylist.textHits(text, rules, workspace, commandPaths.absPathsIn);
  // 相对路径补扫：只对「以禁碰规则的**相对首段**开头」的 token 判（避免把整条命令每个词都当路径）。
  // 规则本身是相对路径时（按 workspace 归一后）取它相对 workspace 的首段做锚。
  const t = String(text == null ? '' : text);
  const relAnchors = [];
  for (const r of denylist.normalizeRules(rules, workspace)) {
    const ws = denylist.normalize(workspace, workspace);
    if (ws && r.toLowerCase().startsWith(ws.toLowerCase() + '\\')) {
      const rel = r.slice(ws.length + 1);
      const first = rel.split('\\')[0];
      if (first) relAnchors.push(first.toLowerCase());
    }
  }
  if (relAnchors.length) {
    // token 粗切：空白与引号；只认「像路径」的（含分隔符或以锚段开头的词）
    for (const tok of t.split(/[\s"'`]+/)) {
      if (!tok || /^[A-Za-z]:\\/.test(tok) || tok.startsWith('\\\\')) continue; // 绝对路径上面已判
      const norm = tok.replace(/\//g, '\\');
      const first = norm.split('\\')[0].toLowerCase();
      if (!relAnchors.includes(first)) continue;
      const rule = denylist.hitOf(norm, rules, workspace);
      if (rule && !hits.some((h) => h.path === tok)) hits.push({ path: tok, rule });
    }
  }
  return hits;
}

// 工具执行器
function placeholderGate(text) {
  const ph = secrets.findPlaceholders(text);
  if (!ph.total) return null;
  return {
    error: '拒绝写入：内容里有 ' + ph.total + ' 处被掩码的凭证占位符（' + Array.from(new Set(ph.kinds)).map((k) => '«redacted:' + k + '»').join('、')
      + '）。工具输出在进入会话时已被掩码，把这份内容写回文件会把那里的真实凭证抹掉 —— '
      + '而我手里没有原文（掩码是单向的）。请让用户自己改这个文件；确需我读写原文时，'
      + '先让用户关掉设置里「工具输出里的嫌疑凭证先掩码」并重新读取，再重试。'
      + '（若只是要在代码或文档里提到这个形状，把字面量拆成两半拼起来写即可，别整段照抄 —— '
      + '闸门看的是运行时的值，拆开拼出来的完整形状照样会被拦。）',
    placeholders: ph.total,
  };
}

/* 大工具输出外置（安全批次第 4 步）：executeTool 改名为 executeToolInner，这里包一层 ——
   所有 return 路径（含各闸门的拒绝）都经过它，单条结果超阈值就整份落盘、只回预览+引用。
   拒绝文案都很短，天然不会触发外置；真触发了也无害（read_file 读回即可）。
   学习会话同样外置：spill 读回走 read_file 的专用分支（白名单哈希，不碰讲义根）。 */
/* 第 4 参曾经是「资料目录」字符串（批次 36 → 2026-12 取消），现在只收 opts 对象。
   传字符串 = 旧调用点没跟着改：症状是 opts **悄悄失效**（docDir / readOnly / 各种豁免全丢），
   在单测里看着像「某个功能坏了」、在真机上就是权限判据悄悄变了。显式抛，不静默降级。 */
function assertOptsArg(opts) {
  if (typeof opts === 'string') {
    throw new Error('executeTool 第 4 参是 opts 对象（旧的「资料目录」位置参数 2026-12 已删），收到字符串：' + opts);
  }
}

async function executeTool(name, args, workspace, opts) {
  assertOptsArg(opts);
  const result = await executeToolInner(name, args, workspace, opts);
  // 字节账本（token 降本批次）：量的是**真发给模型的那份** —— spill 外置后按预览计。
  // 放在 read_file 豁免之前：read_file 单页 ≤32KB 也进上下文，不记它账就缺了最肥的一类。
  let out = result;
  if (name !== 'read_file') {
    // read_file 的结果**不外置**：它本来就是分页读取器（单页 ≤32KB 且带 next_start_line），
    // 再外置就是「读回一页 → 又变成引用 → 再读回」的套娃，模型永远拿不到内容。
    // spill 读回分支同样走 read_file，天然被这条豁免盖住。
    out = spillResult(result) || result;
  }
  try {
    toolBytes.note(opts && opts.requestId, name, Buffer.byteLength(JSON.stringify(out) || '', 'utf8'));
  } catch {} // 记账绝不把工具执行带走
  return out;
}

async function executeToolInner(name, args, workspace, opts) {
  // 允许碰的根：工作目录 + 文档目录。run_command 的 cwd **只取 workspace**（见下面那处）
  /* 只读会话（第 4 参 opts 上的开关；学习功能 2026-12 整体砍掉后它是这张禁止表唯一的服务对象）。
     opts 是**可选**的：旧调用点 / 旧测试不传 opts 时行为与升级前逐字一致（这条必须成立 ——
     tools 是被 replay / audit 重放的最热一层，改签名不许改变默认行为）。状态来自主进程自己
     握着的 params（chat-service 的 toolContexts），不是每次都信渲染层现报一个。
     它挡的不是「模型坏」，而是**注入**：注入的链路永远是「读到一段你看不见的文字 → 提议改名/
     发出去 → 你在确认条上点允许」，而人不可能每次都判对。把「我现在只想问，不许动东西」变成
     一个能一键打开的状态，比指望用户每次在那一眼里做对判断可靠得多。
     拒绝文案要说清三件事：为什么、能做什么、怎么办 —— 否则模型只会换个写法重试同一个动作。 */
  const readOnly = !!(opts && opts.readOnly === true);
  /* 会话模式（2026-12 顶替 ⚡ 自动选型）：'docs' = 这条会话只认文档目录。
     收窄在这里做（主进程握着的 opts，与 readOnly 同一条纪律）：
     · 文件工具的根只剩 docDir —— 相对路径也按它解析（rootsOf 的第一根就是它）；
     · workspace 置空 ⇒ run_command / run_tests / git / run_script 全部硬拒
       （它们各自开头就有 `if (!workspace)` 那道闸，不另造第二套判定）——
       「读文档」的会话不该握着能改代码、跑命令的工具。
     'work' / 缺省（老调用点/旧测试）：逐字走老行为（两根都收），这条必须成立。 */
  const docsOnly = !!(opts && opts.sessionMode === 'docs');
  if (docsOnly) { workspace = ''; }
  if (readOnly && READONLY_BLOCKED_TOOLS.has(name)) {
    return {
      error: '只读会话：' + name + ' 在只读会话里不执行。'
        + '看文件请用 read_file / list_dir / search_text（这三样照常能读）；'
        + '确实要改文件或跑命令，请让用户在界面上把这条会话的「只读」关掉再试 —— '
        + '不要换个工具名或换个写法重试同一个动作，结果一样。',
    };
  }
  const roots = rootsOf(workspace, opts && opts.docDir);
  // 文档目录模式：相对路径按**文档目录**解析（工具表那句「按工作目录解析」在这个模式下不适用，
  // 拒绝文案里把根摊出来，模型才知道该往哪儿写）。docsOnly 时 workspace 已置空，rootsOf 只收 docDir。
  // 单根时那个根的名字也跟着改（越界文案说「工作目录」会把模型指回它根本不许碰的地方）。
  const rootLabel = docsOnly ? '文档目录' : '';
  switch (name) {
    case 'read_file': {
      // 外置输出读回（安全批次第 4 步）：path 是 spill_ref（64 位哈希.json）时走专用分支 ——
      // 白名单校验 + 只认 tool-outputs 目录，不经过 validatePathIn（它不在两个可写根里，
      // 也不该在：那是应用自己的缓存，模型只能按引用读、不能写）。分页纪律与文件读取完全相同。
      const spillName = parseSpillRef(args.path);
      if (spillName) {
        const sr = readSpillRaw(spillName);
        if (!sr.ok) return { error: sr.error };
        return pageText(sr.raw, args, '外置输出 ' + spillName);
      }
      let v = validatePathIn(roots, args.path, rootLabel);
      // 文件附件（2026-12）：用户在 📎 对话框里亲手挑的文件，登记簿里有它 —— 视同授权。
      // 真身对账（软链两侧同一把尺），禁碰/写死规则/文档目录照常走下面的闸门。
      if (!v.ok) { const av = attachedFileResolve(args.path, opts); if (av) v = av; }
      if (!v.ok) return { error: v.error };
      // 禁碰名单（用户点名，读也拒）：判在越界之后、写死规则之前 —— 用户的意志优先于内置表
      { const gate = denyGate(v.resolved, opts, workspace); if (gate) return gate; }
      // 文档目录（方案 B）：用户明确指定的目录里的 OOXML → 提取正文再分页（有损提取，note 说明）。
      // 判在禁碰名单之后：用户点名不许碰的位置，文档目录也救不了。写/编辑/命令**没有**这条豁免。
      const docEx = doctypeGuard.docDirExempt(v.resolved, opts && opts.docDir);
      if (docEx) {
        const r = docExtract.extract(v.resolved);
        if (!r.ok) return { error: r.error };
        const paged = pageText(r.text, args, '提取文本（' + path.basename(v.resolved) + '）');
        if (!paged.error) paged.note = (paged.note ? paged.note + ' ' : '') + r.note;
        return paged;
      }
      // 写死规则（真源 src/shared/doctype-guard.js）：工作文档 / 图片 / 音视频字体 / 软件本体 / 系统与程序目录一律不读。
      // 判在 validatePathIn **之后**：越界先说越界（那是另一件事），进来再判「这类文件不能碰」。
      { const gate = doctypeGuard.checkPath(v.resolved); if (gate) return { error: gate.message }; }
      // --- 分页读取（事故教训 2026-09）---
      // 旧实现把整个文件原样塞回模型：一次读 154KB 的 app.js ≈ 4.4 万 token，永久留在历史里，
      // 之后**每一轮全量重发** → 27 轮累计 ≈2.7M prompt tokens（≈¥33），且 120s 空闲超时打不到它
      // （每轮都在流式输出，armIdle 不断重置）→ 表现为「思考 2 小时停不下来」。
      // 现在按行分页（pageText，与 spill 读回共用一份）：默认 400 行 / 单页 32KB 双闸门，
      // 返回 next_start_line 让模型自己决定要不要续读。
      // 关键纪律：**绝不静默截断** —— 必须告诉模型「共多少行、还剩多少没读」，否则它会以为文件就这么长，
      // 基于残缺内容改代码（比烧钱更糟：静默改错文件）。
      try {
        const st = fs.statSync(v.resolved);
        if (!st.isFile()) return { error: '不是文件：' + args.path };
        const raw = fs.readFileSync(v.resolved, 'utf8');
        return pageText(raw, args, '文件');
      } catch (e) {
        return { error: `读取失败：${e.message}` };
      }
    }
    case 'list_dir': {
      const v = validatePathIn(roots, args.path, rootLabel);
      if (!v.ok) return { error: v.error };
      { const gate = denyGate(v.resolved, opts, workspace); if (gate) return gate; }
      try {
        { const gate = doctypeGuard.checkPath(v.resolved); if (gate) return { error: gate.message }; }
        const entries = fs.readdirSync(v.resolved, { withFileTypes: true });
        // 禁碰名单：被禁子项从清单里**滤掉并计数**（列目录本身没被禁时）——
        // 名字也是信息：用户说不许碰，就不该让模型看见里面有什么。绝不静默：note 里说清跳过了几个。
        const rules = opts && Array.isArray(opts.denyPaths) ? opts.denyPaths : [];
        let deniedSkipped = 0;
        const items = [];
        for (const e of entries) {
          if (rules.length && denylist.isDenied(path.join(v.resolved, e.name), rules, workspace)) { deniedSkipped++; continue; }
          items.push({ name: e.name, type: e.isDirectory() ? 'directory' : 'file' });
        }
        const out = { items };
        if (deniedSkipped) out.note = `已隐藏 ${deniedSkipped} 个用户禁碰名单里的条目（不是不存在，是不许看）`;
        return out;
      } catch (e) {
        return { error: `列出目录失败：${e.message}` };
      }
    }
    case 'search_text': {
      // 外置输出搜索：spill 的 note 承诺「只找特定内容时对它用 search_text」，这里必须兑现 ——
      // 与 read_file 同一条专用分支（白名单校验 + 只认 tool-outputs 目录），命中行口径与文件搜索完全相同。
      const spillName = parseSpillRef(args.path);
      if (spillName) {
        const sr = readSpillRaw(spillName);
        if (!sr.ok) return { error: sr.error };
        let sre;
        try { sre = new RegExp(String(args.pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
        catch { return { error: 'pattern 无效' }; }
        const lines = sr.raw.split(/\r?\n/);
        const matches = [];
        let truncated = false;
        for (let i = 0; i < lines.length; i++) {
          if (!sre.test(lines[i])) continue;
          if (matches.length >= 100) { truncated = true; break; }
          matches.push({ file: spillName, line: i + 1, content: lines[i].slice(0, 200) });
        }
        return { matches, truncated, note: '搜索对象是外置输出 ' + spillName + '（共 ' + lines.length + ' 行）；要上下文用 read_file 传同一引用分页读。' };
      }
      const v = validatePathIn(roots, args.path, rootLabel);
      if (!v.ok) return { error: v.error };
      { const gate = denyGate(v.resolved, opts, workspace); if (gate) return gate; }
      const denyRules = opts && Array.isArray(opts.denyPaths) ? opts.denyPaths : [];
      const deniedPath = (p) => denyRules.length > 0 && denylist.isDenied(p, denyRules, workspace);

      // 写死规则（src/shared/doctype-guard.js）：直接指定一个工作文档 / 软件本体 / 程序目录 → 拒；
      // 指定正常目录则照常递归，只是遇到禁止文件时跳过并计数（见下面 walk 里的 skippedBlocked）。
      // 文档目录（方案 B）例外：直接指定目录里的 OOXML → 提取正文后搜索（与 read_file 同一条豁免）。
      { const gate = doctypeGuard.docDirExempt(v.resolved, opts && opts.docDir) ? null : doctypeGuard.checkPath(v.resolved); if (gate) return { error: gate.message }; }
      // pattern 按**字面量**匹配（不是正则）：工具名是 search_text 不是 grep，可预测性 > 表达力；
      // 模型真要正则可走 run_command。顺带修掉「pattern 含 ( [ * 等字符 → new RegExp 直接抛错」的硬失败。
      // 扫描范围真源在 search-scope.js（构建目录 + e2e profile/探针归档等本机状态目录 + 根层调研散件）。
      // 跳过必须计数进 note：预算被缓存吃光时「仅扫描前 2000 个」= 真文件可能没被扫到（静默漏检）。
      const MAX_FILES = 2000;    // 目录递归扫描的文件数上限
      const MAX_MATCHES = 100;   // 命中条数上限（保持原语义）
      const MAX_LINE_LEN = 200;  // 单条命中行的字符上限（防压缩 bundle 的单行炸上下文）
      const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

      let re;
      try { re = new RegExp(escapeRegExp(String(args.pattern)), 'i'); }
      catch { return { error: 'pattern 无效' }; }

      // 待搜清单：path 可以是文件（保持原行为），也可以是目录（递归）
      let st;
      try { st = fs.statSync(v.resolved); }
      catch (e) { return { error: `无法访问路径：${e.message}` }; }
      const files = [];
      let skippedBlocked = 0;    // 被写死规则跳过的文件数（工作文档 / 软件本体）—— 绝不静默，见返回的 note
      let skippedDenied = 0;     // 被用户禁碰名单跳过的文件数 —— 同样绝不静默
      let skippedScope = 0;      // 被扫描范围闸跳过的目录/散件数（profile 缓存/探针归档/调研抓页）—— 同样绝不静默
      let fileLimitHit = false;
      if (st.isDirectory()) {
        const walk = (dir, isRoot) => {
          let entries;
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
          for (const e of entries) {
            if (files.length >= MAX_FILES) { fileLimitHit = true; return; }
            const full = path.join(dir, e.name);
            if (deniedPath(full)) { skippedDenied++; continue; } // 禁碰名单：目录整棵跳过、文件不进清单
            if (e.isDirectory()) {
              if (searchScope.skipDir(e.name)) { skippedScope++; continue; }
              // 软链 / junction 穿透到两个根之外一律跳过（validatePathIn 兜底，绝不走出可访问目录）
              if (validatePathIn(roots, full).error) continue;
              walk(full, false);
            } else if (e.isFile()) {
              // 根层调研散件（抓页/数据备份/审计账）：只在根这一层认，子目录同名文件可能是真夹具
              if (isRoot && searchScope.skipRootFile(e.name)) { skippedScope++; continue; }
              // 文档目录（方案 B）：目录里的 OOXML 不跳过，进清单走提取搜索（见下面读取处）
              if (!doctypeGuard.docDirExempt(full, opts && opts.docDir) && doctypeGuard.checkPath(full)) { skippedBlocked++; continue; }
              files.push(full);
            }
          }
        };
        walk(v.resolved, true);
      } else if (st.isFile()) {
        files.push(v.resolved);
      } else {
        return { error: '不支持的路径类型：' + args.path };
      }

      const matches = [];
      let truncated = false;
      let docFailed = 0;
      for (const f of files) {
        let content;
        // 文档目录里的 OOXML/PDF：提取正文再搜。解析失败**记数不静默** —— 与二进制跳过同一待遇
        // （不炸整次搜索），但必须让模型知道「有 N 个文档没读成」，否则它以为搜遍了。
        if (doctypeGuard.docDirExempt(f, opts && opts.docDir)) {
          const r = docExtract.extract(f);
          if (!r.ok) { docFailed++; continue; }
          content = r.text;
        } else {
          try { content = fs.readFileSync(f, 'utf8'); } catch { continue; } // 二进制 / 不可读跳过
        }
        const rel = path.relative(v.root, f).replace(/\\/g, '/');
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (!re.test(lines[i])) continue;
          if (matches.length >= MAX_MATCHES) { truncated = true; break; }
          const raw = lines[i].trim();
          matches.push({
            file: rel,
            line: i + 1,
            content: raw.length > MAX_LINE_LEN ? raw.slice(0, MAX_LINE_LEN) + '…' : raw,
          });
        }
        if (truncated) break;
      }

      const note = [];
      if (truncated) note.push(`命中过多，已截断至前 ${MAX_MATCHES} 条（缩小目录或用更具体的 pattern）`);
      if (fileLimitHit) note.push(`目录文件过多，仅扫描了前 ${MAX_FILES} 个文件`);
      // 被写死规则跳过的文件**必须说出来**：不说的话，模型会把「跳过」读成「没有命中」，
      // 然后据此得出「这份文件里没有这个词」的结论（静默截断的同一个形状）。
      const skipNote = skippedBlocked
        ? `已跳过 ${skippedBlocked} 个工作文档/软件文件（本客户端写死规则，见 ${doctypeGuard.SOURCE}）`
        : '';
      const denyNote = skippedDenied
        ? `已跳过 ${skippedDenied} 个用户禁碰名单里的文件/目录（不是没有命中，是不许看）`
        : '';
      const scopeNote = skippedScope
        ? `已跳过 ${skippedScope} 个缓存/临时产物目录或调研散件（e2e profile、_scratch、抓页等；不是没有命中，是不在扫描范围。要搜它们：直接指定那个目录/文件）`
        : '';
      const result = note.length
        ? { matches, truncated: truncated || fileLimitHit, note: note.join('；') }
        : { matches, truncated: false };
      if (skipNote) result.note = result.note ? result.note + '；' + skipNote : skipNote;
      if (denyNote) result.note = result.note ? result.note + '；' + denyNote : denyNote;
      if (scopeNote) result.note = result.note ? result.note + '；' + scopeNote : scopeNote;
      if (docFailed) {
        const dn = `文档目录里有 ${docFailed} 个文档提取失败被跳过（不是没有命中 —— 加密/扫描件/损坏等，单独 read_file 可看具体原因）`;
        result.note = result.note ? result.note + '；' + dn : dn;
      }
      return result;
    }
    case 'write_file': {
      const v = validatePathIn(roots, args.path, rootLabel);
      if (!v.ok) return { error: v.error };
      { const gate = denyGate(v.resolved, opts, workspace); if (gate) return gate; }
      // 写死规则：Office/WPS/PDF 等工作文档拒绝写入 —— write_file 是按 utf8 整份覆盖写，
      // 落到 xlsx/docx 上就是把用户的文档写成一段乱码（文件还在、内容没了），比直接拒绝更糟。
      { const gate = doctypeGuard.checkPath(v.resolved); if (gate) return { error: gate.message }; }
      const gate = placeholderGate(args.content); // 不许把占位符写回工作区（见 placeholderGate）
      if (gate) return gate;
      try {
        fs.writeFileSync(v.resolved, args.content, 'utf8');
        return { success: true };
      } catch (e) {
        return { error: `写入失败：${e.message}` };
      }
    }
    case 'edit_file': {
      const v = validatePathIn(roots, args.path, rootLabel);
      if (!v.ok) return { error: v.error };
      { const gate = denyGate(v.resolved, opts, workspace); if (gate) return gate; }
      // 空串 / 仅空白：split 统计与 replace 的落点都不可预期，直接拒绝，绝不落盘
      if (typeof args.old_string !== 'string' || args.old_string.trim() === '') {
        return { error: 'old_string 不能为空' };
      }
      // 写死规则：工作文档拒绝编辑（理由同 write_file —— 真写下去是把用户的文档改坏）
      { const gate = doctypeGuard.checkPath(v.resolved); if (gate) return { error: gate.message }; }
      // 闸门只看 new_string：old_string 来自文件本身，若里面是占位符，真文件里那处是原文，
      // `includes` 本就匹配不上，会先落到「未找到要替换的文本」那条分支。
      const gate = placeholderGate(args.new_string);
      if (gate) return gate;
      try {
        let content = fs.readFileSync(v.resolved, 'utf8');
        if (!content.includes(args.old_string)) {
          return { error: '未找到要替换的文本' };
        }
        const occurrences = content.split(args.old_string).length - 1; // 替换前统计
        // 第二参必须是函数形式的返回值：传字符串时，钱符号开头的转义（与号 / 单引号 /
        // 反引号 / 数字 等）会被 String.replace 当作特殊替换模式，把用户文件改坏
        // （如「X + 钱符号与号 + Y」会被落成 'XOLDY'）而函数仍返回 success —— 静默篡改。
        content = content.replace(args.old_string, () => args.new_string);
        fs.writeFileSync(v.resolved, content, 'utf8');
        return { success: true, replaced: 1, occurrences };
      } catch (e) {
        return { error: `编辑失败：${e.message}` };
      }
    }
    case 'run_command': {
      // 无工作目录 = 硬拒（2026-12 用户拍板，推翻旧取舍「noWorkspace 黄字提示兜底、照跑」）：
      // 命令比文件工具宽（能读能改能发出去），落在「应用启动目录」= 落在用户没指定的地方，
      // 而启动目录常常就是应用自己的源码树。文件工具在无 workspace 时本来就一律拒（validatePath），
      // 命令这条最宽的路反而放行，等于边界上最宽的一条没有闸 —— 这里补齐成同一条纪律。
      if (!workspace) {
        return { error: noWorkspaceError(docsOnly, '命令不知道会在哪个文件夹里运行，拒绝执行') };
      }
      // 活体信号（2026-12「一半天不动」）：opts.onProgress 是 ipc 随 chat:tool-progress 下发的
      // 节流回调（只推 UI、不进模型上下文）。exec 是收齐才回，长命令中途一个字都看不见 ——
      // 每 2s 报一次「已运行 Ns · 已收到输出 X KB」，让「在跑」与「卡死」在画面上可区分。
      const prog = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
      // 写死规则（启发式，见 doctype-guard.js 的 checkCommand 注释）：命令里明显点名了工作文档 /
      // 系统与程序目录 → 拒绝执行。真沙箱不在这一步（run_command 本来就不受 validatePath 约束）。
      { const gate = doctypeGuard.checkCommand(args.cmd, { allowNetwork: !!(opts && opts.allowNetCommand), allowInstallCommand: !!(opts && opts.allowInstallCommand), allowAdhocCommand: !!(opts && opts.allowAdhocCommand) }); if (gate) return { error: gate.message }; }
      // 禁碰名单（用户点名，无豁免）：命令文本里明写的被禁位置 → 硬拒，一个字节不跑。
      // 排在敏感表之前：用户的明确意志优先于内置启发式；且这道闸**没有**任何 allow* 豁免。
      {
        const hits = denyTextHits(args.cmd, opts, workspace);
        if (hits.length) {
          return {
            error: '禁止执行：命令点名了用户禁碰名单里的位置（' + hits.map((h) => h.path + '（规则：' + h.rule + '）').join('、') + '）。'
              + '这是用户点名不许碰的位置，读也不行，没有本次豁免。请把命令改成不碰这些位置；'
              + '确实需要时请让用户自己到「设置 → 文件目录 → 禁碰名单」删掉那条规则。'
              + '不要换个写法（变量、base64、脚本文件）重试同一个动作。',
          };
        }
      }
      // 第二刀（run_command 边界三刀）：命令点名敏感路径（.ssh/.env/私钥…）→ 硬拒，一个字节不跑。
      // 与 read_file 的「降级确认」共用同一份敏感表，但这条通道没有确认条之外的豁免 ——
      // 命令能读能改能发出去，钥匙一旦进了 stdout 就跟着工具结果出了网。
      {
        const hits = sensitiveCommandHits(args.cmd);
        if (hits.length) {
          return {
            error: '禁止执行：命令点名了敏感路径（' + hits.map((h) => h.path).join('、') + '）。'
              + hits[0].why + '。'
              + '这类文件的内容会跟着命令输出发给模型服务。请把命令改成只碰工作目录内的文件；'
              + '用户确实要看这些文件时，请让用户自己打开查看后把需要的内容贴进来 —— '
              + '不要换个写法（变量、相对路径、base64）重试同一个动作。',
          };
        }
      }
      // 第四刀（2026-12，审计立项）：命令点名**红档/祖先档**越界路径（用户数据/凭据目录、
      // 工作目录的上一层）→ 默认拒，一个字节不跑。豁免一次性、绑定这一条命令
      // （确认条勾选 allowOutsideCommand → ipc 传 opts），与第三刀同款机制。
      // 排在第二刀之后：敏感路径（.ssh/.env）连豁免都没有，优先级更高；
      // worth/benign 档不进这道闸（第一刀的提示照旧）—— 正常命令不许被砸。
      const outsideCmdHits = outsideCommandHits(args.cmd, workspace);
      const outsideCmdWaived = !!(opts && opts.allowOutsideCommand === true);
      if (outsideCmdHits.length && !outsideCmdWaived) {
        return {
          error: '禁止执行：命令点名了工作目录之外的私人位置（' + outsideCmdHits.map((h) => h.path + '：' + h.why).join('；') + '）。'
            + '这些目录装着用户的数据与凭据 —— read_file 对它们一律拒绝，命令这条路不能更宽。'
            + '两条出路：① 把命令改成只碰工作目录内的文件（推荐）；② 用户确实要碰那里时，请用户在确认条上'
            + '勾选「本次允许碰工作目录外的私人位置」再允许 —— 那个豁免只放行这一条命令。'
            + '不要换个写法（变量、相对路径、base64、脚本文件）重试同一个动作。',
        };
      }
      // 命令执行需要额外安全检查（防止危险命令）
      const { exec } = require('child_process');

      // --- 落盘护栏 ---
      // 事故教训（2026-09-14）：诊断命令把输出 `>> _libs.txt` 重定向后，
      // stdout 为空 → maxBuffer(8KB) 不触发；60s 超时只杀外层 cmd，孙进程脱离继续跑
      // → 107 分钟写出 6.89GB。模型全程只看到「成功」，无从察觉。
      // 对策：①识别重定向目标 ②执行前后对比文件大小 ③超限时在结果里显式告警。
      const REDIRECT_SIZE_LIMIT = 10 * 1024 * 1024; // 单文件 10MB 视为异常
      const redirectTargets = detectRedirectTargets(args.cmd, workspace);
      const beforeSizes = redirectTargets.map(p => safeSize(p));
      // 重定向落点越界：第三刀起**默认拒**（见下方 outsideWaived 闸门）；豁免放行时结果里仍显式留痕，
      // 让模型与用户都知道输出被写到了工作目录之外。（无 workspace 走不到这里：入口已硬拒。）
      // ⚠ 这里**故意**用单根 validatePath（不看文档目录）：命令能读能改能发出去，提到文档目录
      //   也得让人看见（批次 36 的取舍：宽的那条路多问一句、不少问）。
      const outsideTargets = workspace
        ? redirectTargets.filter(p => !validatePath(workspace, p).ok)
        : [];

      // 第三刀（2026-12 用户拍板，陷阱 16 升格）：越界落点**默认拒**，一个字节不跑。
      // 豁免是**一次性、绑定这条命令**的：确认条勾选 → toolRespond 带 allowOutsideRedirect →
      // ipc 传 opts → 只对这一条放行；不落会话、不跨命令复用、不是全局开关。
      // 豁免后结果里仍留「已豁免」痕迹（不许静默）。（无 workspace 走不到这里：入口已硬拒。）
      const outsideWaived = !!(opts && opts.allowOutsideRedirect === true);
      if (outsideTargets.length && !outsideWaived) {
        return {
          error: '禁止执行：重定向落点在工作目录之外（' + outsideTargets.join('、') + '）。'
            + '外面那些文件本应用管不到 —— 不会帮你删，也不在「隐私与数据」的清点与清理范围内。'
            + '两条出路：① 把落点改到工作目录内（推荐）；② 用户确实要写到那里时，请用户在确认条上'
            + '勾选「本次允许写到工作目录外」再允许 —— 那个豁免只放行这一条命令。'
            + '不要换个写法（-OutFile、Set-Content、node -e 写文件）重试同一个动作。',
        };
      }

      return new Promise((resolve) => {
        let child = null;
        let timedOut = false;
        // 活体信号：exec 收齐才回 → 长命令全程零输出。每 2s 报一次已运行秒数与收到的字节数
        // （只推 UI，不进模型上下文；回调抛错不许把执行带走）。
        const t0 = Date.now();
        let liveOut = 0, liveErr = 0;
        let heartbeat = null;
        if (prog) {
          heartbeat = setInterval(() => {
            try { prog({ elapsedMs: Date.now() - t0, outBytes: liveOut, errBytes: liveErr }); } catch { /* UI 通道坏了不影响执行 */ }
          }, 2000);
        }
        const timer = setTimeout(() => { timedOut = true; killProcessTree(child && child.pid); }, CMD_TIMEOUT_MS);
        child = exec(args.cmd, { maxBuffer: 1024 * 1024, cwd: workspace, env: childEnv(), windowsHide: true }, (error, stdout, stderr) => {
          clearTimeout(timer); // 正常结束也要撤：否则 60 秒后会对着一个早就死掉的 pid 再 taskkill 一次
          if (heartbeat) clearInterval(heartbeat);

          // 执行后回读重定向目标体积（这是模型唯一的可见信号）
          const written = redirectTargets.map((p, i) => {
            const after = safeSize(p);
            const grew = after - beforeSizes[i];
            return { path: p, size: after, grew, overLimit: after > REDIRECT_SIZE_LIMIT };
          });
          const oversize = written.filter(w => w.overLimit || w.grew > REDIRECT_SIZE_LIMIT);
          const outsideNote = outsideTargets.length
            ? (outsideWaived ? `\n⚠️ 已豁免（用户在确认条上勾选，只放行这一条命令）：重定向落点在工作目录之外：${outsideTargets.join(', ')}` : `\n⚠️ 警告：重定向落点在工作目录之外：${outsideTargets.join(', ')}`)
            : '';
          // 第四刀豁免留痕（不许静默）：红档/祖先档路径被放行时，结果里明说「用户豁免了哪些私人位置」
          const outsideCmdNote = (outsideCmdHits.length && outsideCmdWaived)
            ? `\n⚠️ 已豁免（用户在确认条上勾选，只放行这一条命令）：命令碰了工作目录外的私人位置：${outsideCmdHits.map((h) => h.path).join(', ')}`
            : '';
          const diskNote = (written.length
            ? `\n[落盘护栏] 重定向写入 ${written.length} 个文件：` +
              written.map(w => `${path.basename(w.path)} 现 ${fmtSize(w.size)}(增 ${fmtSize(w.grew)})`).join(', ') +
              (oversize.length
                ? `\n⚠️ 警告：${oversize.map(w => path.basename(w.path)).join(', ')} 超过 10MB 阈值，疑似失控循环输出。请立即检查并清理，勿重复执行同一命令。`
                : '')
            : '') + outsideNote + outsideCmdNote;

          // 输出截断：maxBuffer(1MB) 命中时 Node 会把已捕获的部分挂在 error.stdout/error.stderr 上；
          // 优先用回调实参，为空再回退到 error 上的残留 —— 否则「超限 → stdout 全空 → 看起来没输出」重演。
          if (error && timedOut) { try { error.message = '命令执行超时（' + Math.round(CMD_TIMEOUT_MS / 1000) + ' 秒），已终止整棵进程树（含它派出来的子进程）：' + error.message; } catch { /* message 只读就原样用 */ } }
          const isBufErr = !!(error && /maxBuffer/i.test(String(error.message || '')));
          const rawOut = String(stdout ?? (error && error.stdout) ?? '');
          const rawErr = String(stderr ?? (error && error.stderr) ?? '');
          const o = truncateOutput(rawOut);
          const er = truncateOutput(rawErr);
          const truncated = o.truncated || er.truncated;
          const note = truncated
            ? `命令输出超过返回上限（${TOOL_OUTPUT_CAP} 字节），已截断；完整输出请重定向到文件后用 read_file 分页查看`
            : undefined;

          if (isBufErr) {
            // 仅因超限而失败：不算命令失败，返回正常结构 + 截断说明，让模型据此缩小命令输出范围
            resolve({ stdout: o.text, stderr: er.text, truncated: true, note: '命令输出超过 1MB 上限，已截断', diskNote, redirectOutside: outsideTargets });
          } else if (error) {
            // 真失败：保留原错误文案，但同样附上（截断后的）部分输出，别只给一句 error
            resolve({ error: `命令执行失败：${error.message}`, stdout: o.text, stderr: er.text, truncated, note, diskNote, redirectOutside: outsideTargets });
          } else {
            resolve({ stdout: o.text, stderr: er.text, truncated, note, diskNote, redirectOutside: outsideTargets });
          }
        });
        // 收字节数只为活体信号（exec 的回调仍拿全量 stdout/stderr，这里不接管数据流）
        if (child.stdout) child.stdout.on('data', (d) => { liveOut += d.length; });
        if (child.stderr) child.stderr.on('data', (d) => { liveErr += d.length; });
      });
    }
    /* check_syntax（安全批次第 3 步·参数化工具族）：node --check 的批量版。
       只解析不执行（--check 连顶层代码都不跑），所以与 read_file 同级免确认；
       路径走 validatePathIn 双根 + doctype 闸门（.exe 之类本来就不该验语法）。
       为什么不用 vm.Script 在本进程里验：那会把待验代码的编译产物留在本进程内存里，
       而且 ESM/CJS 判定与 node --check 不完全一致 —— 子进程一次一个，干净且判据同源。 */
    case 'check_syntax': {
      const files = Array.isArray(args.files) ? args.files : (typeof args.files === 'string' ? [args.files] : null);
      if (!files || !files.length) return { error: 'files 不能为空：传要检查的 .js/.mjs/.cjs 路径数组' };
      const MAX_FILES = 50;
      if (files.length > MAX_FILES) return { error: `一次最多检查 ${MAX_FILES} 个文件（收到 ${files.length} 个），分批传` };
      const { execFileSync } = require('child_process');
      const results = [];
      for (const f of files) {
        const v = validatePathIn(roots, String(f));
        if (!v.ok) { results.push({ file: String(f), ok: false, error: v.error }); continue; }
        const dGate = denyGate(v.resolved, opts, workspace);
        if (dGate) { results.push({ file: String(f), ok: false, error: dGate.error }); continue; }
        const gate = doctypeGuard.checkPath(v.resolved);
        if (gate) { results.push({ file: String(f), ok: false, error: gate.message }); continue; }
        if (!/\.(js|mjs|cjs)$/i.test(v.resolved)) {
          results.push({ file: String(f), ok: false, error: '只检查 .js/.mjs/.cjs（node --check 不认别的扩展名）' });
          continue;
        }
        try {
          // ⚠ 必须用**真 node** 而不是 process.execPath：本工具跑在 electron 主进程里，
          //   execPath 是 electron.exe —— 不设 ELECTRON_RUN_AS_NODE 时 --check 会被当成
          //   普通 argv，electron 把待验文件当 app 加载**执行**（实测：preload.js 报
          //   exposeInMainWorld undefined = 真跑了；GUI 子系统进程还会挂到超时）。
          //   设了 RUN_AS_NODE 它才是纯 node（run-tests.js 的 cleanEnv 反向印证同一机制）。
          execFileSync(process.execPath, ['--check', v.resolved], {
            cwd: workspace || undefined, env: Object.assign(childEnv(), { ELECTRON_RUN_AS_NODE: '1' }), windowsHide: true,
            timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
          });
          results.push({ file: String(f), ok: true });
        } catch (e) {
          // 语法错在 stderr 里（带行号与出错行原文）—— 那正是模型要看的，别只回一句 exit 1
          const detail = String((e && e.stderr) || (e && e.message) || e).trim();
          results.push({ file: String(f), ok: false, error: truncateOutput(detail, 2048).text });
        }
      }
      const bad = results.filter((r) => !r.ok).length;
      return { results, total: results.length, failed: bad, all_ok: bad === 0 };
    }
    /* run_tests（安全批次第 3 步·参数化工具族）：只认白名单入口，参数是「选哪个入口/过滤子串」
       而不是自由命令 —— 这是它与 run_command 的本质区别（确认条上可核对的是入口名，不是脚本）。
       免确认的理由：跑测试是本仓日常且入口封闭（run-tests.js / e2e-run.ps1 都是仓库自己的文件，
       改它们走 write/edit 的确认条）；只读会话照拒（READONLY_BLOCKED_TOOLS）。
       超时单独给 10 分钟（全量单测/e2e 远超 run_command 的 60s），超时杀整棵树。 */
    case 'run_tests': {
      // 活体信号（2026-12「一半天不动」）：全量单测几分钟、e2e 更久，收齐才回的话界面上
      // 只有一行静止的「执行中…」。每 2s 经 opts.onProgress 报一次秒数/字节数（只推 UI）。
      const progT = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
      if (!workspace) return { error: noWorkspaceError(docsOnly, '测试入口按工作目录解析（tools/run-tests.js / e2e-run.ps1）') };
      const e2e = args.e2e === true;
      const filter = typeof args.filter === 'string' ? args.filter.trim() : '';
      if (filter && /[&|<>;"'`$]/.test(filter)) return { error: 'filter 只认测试名子串，不许带命令符号' };
      const entryRel = e2e ? 'e2e-run.ps1' : path.join('tools', 'run-tests.js');
      const v = validatePath(workspace, entryRel);
      if (!v.ok) return { error: v.error };
      if (!fs.existsSync(v.resolved)) return { error: '测试入口不存在：' + entryRel + '（这个工作目录不是本仓？）' };
      const argv = e2e
        ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', v.resolved]
        : [v.resolved].concat(filter ? [filter] : []);
      // 同 check_syntax 的坑：electron 主进程里 execPath 是 electron.exe，跑测试入口必须
      // 设 ELECTRON_RUN_AS_NODE=1 退化成纯 node（否则 electron 把 run-tests.js 当 app 的
      // main 加载 —— 没有 app ready / GUI 消息循环，行为不可预期）。e2e 走 powershell 不受影响。
      // ⚠ 但 run-tests.js 的 cleanEnv 会**故意删掉**这个变量再用 execPath 起每个测试文件
      //   （它假设自己是 `npm test` 即真 node 起的）——于是内层又变回 GUI electron：断言全跑完、
      //   99/0 全绿，进程却不退出，挂满 10 分钟超时（2026-12 实测，_test-tool-confirm.log）。
      //   对策：给它一个**真 node.exe** 的路径（NODE_EXE：npm 跑脚本时注入的正是它；
      //   electron-as-node 下 process.env.NODE_EXE 通常也在）。拿到后 cleanEnv 删变量也无害 ——
      //   bin 本身已是纯 node。找不到真 node 时回落 execPath+RUN_AS_NODE（只对第一层有效，
      //   内层仍可能挂 —— 所以宁可在结果里说话，不许静默）。
      //   ⚠ NODE_EXE 不在 CHILD_ENV_KEEP 白名单里，必须从 process.env 直读（childEnv 会滤掉它）。
      //   ⚠ 光有真 node 还不够：run-tests.js 的 electronBin() 在「require('electron') 不是字符串」时
      //   回落 process.execPath —— 从 electron-as-node 里起它时 execPath 仍是 electron.exe，
      //   ELECTRON_TESTS（test-store/test-sse…）就会以 GUI electron 跑、挂到超时。
      //   npm 跑脚本时注入的 npm_node_execpath 正是真 node 路径，把它显式传下去，
      //   run-tests.js 那边优先用它（见该文件 nodeBin()）。
      const realNode = (process.env.NODE_EXE && /node\.exe$/i.test(process.env.NODE_EXE) && fs.existsSync(process.env.NODE_EXE)) ? process.env.NODE_EXE : '';
      // NODE_EXE 缺席（应用不是从 npm/终端起的，2026-12 实测正是这种）：从 PATH 里找真 node。
      // 只认文件名恰为 node.exe 的目录项 —— 不执行任何东西，纯 fs 探测。
      let foundNode = realNode;
      if (!foundNode && !e2e) {
        const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
        for (const d of dirs) {
          try {
            const cand = path.join(d, 'node.exe');
            if (fs.existsSync(cand) && fs.statSync(cand).isFile()) { foundNode = cand; break; }
          } catch { /* 这个目录读不了就跳过 */ }
        }
      }
      const nodeBin = e2e ? 'powershell.exe' : (foundNode || process.execPath);
      const testEnv = e2e ? childEnv() : Object.assign(childEnv(), foundNode ? { npm_node_execpath: foundNode } : { ELECTRON_RUN_AS_NODE: '1' });
      const TESTS_TIMEOUT_MS = 10 * 60 * 1000;
      return new Promise((resolve) => {
        const { spawn } = require('child_process');
        let child = null;
        let timedOut = false;
        let out = '', err = '';
        const t0 = Date.now();
        let heartbeat = null;
        if (progT) {
          heartbeat = setInterval(() => {
            try { progT({ elapsedMs: Date.now() - t0, outBytes: out.length, errBytes: err.length }); } catch { /* UI 通道坏了不影响测试 */ }
          }, 2000);
        }
        const timer = setTimeout(() => { timedOut = true; killProcessTree(child && child.pid); }, TESTS_TIMEOUT_MS);
        try {
          child = spawn(nodeBin, argv, { cwd: workspace, env: testEnv, windowsHide: true });
        } catch (e) {
          clearTimeout(timer);
          if (heartbeat) clearInterval(heartbeat);
          resolve({ error: '测试进程起不来：' + e.message });
          return;
        }
        const CAP = 8 * 1024 * 1024; // 捕获上限（全量测试输出可达几 MB；返回侧另有 16KB 截断）
        child.stdout.on('data', (d) => { if (out.length < CAP) out += d; });
        child.stderr.on('data', (d) => { if (err.length < CAP) err += d; });
        child.on('error', (e) => { clearTimeout(timer); if (heartbeat) clearInterval(heartbeat); resolve({ error: '测试进程失败：' + e.message }); });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (heartbeat) clearInterval(heartbeat);
          const o = truncateOutput(out);
          const er = truncateOutput(err);
          const base = { exit_code: code, stdout: o.text, stderr: er.text, truncated: o.truncated || er.truncated, entry: entryRel + (filter ? '（filter=' + filter + '）' : '') };
          // 没找到真 node.exe 时把隐患说出来（不许静默）：第一层靠 RUN_AS_NODE 是纯 node，
          // 但 run-tests.js 的 cleanEnv 会删掉它 —— 内层测试文件可能以 GUI electron 起、
          // 断言跑完进程不退（症状=挂到超时）。NODE_EXE 缺席（非 npm 环境）才会走到这里。
          if (!e2e && !foundNode) base.note = '本进程找不到真 node.exe（NODE_EXE 缺席、PATH 里也没有）：测试子进程可能以 GUI electron 启动、跑完不退出（表现为超时）。若真超时，请让用户在终端跑 npm test 对照。';
          if (timedOut) resolve(Object.assign(base, { error: '测试超时（10 分钟），已终止整棵进程树' }));
          else if (code !== 0) resolve(Object.assign(base, { error: '测试未全绿（exit ' + code + '）：红行在输出尾部，逐条看 FAIL' }));
          else resolve(base);
        });
      });
    }
    /* git（安全批次批②·参数化工具族）：status/diff/log/show/add/commit 白名单。
       执行走 execFile（不经 shell —— message/路径里的引号与元字符只是字面量）；
       cwd 只认 workspace（同 run_command 的取舍：git 仓库跟着工作目录走，不跟文档目录）。
       超时沿用 run_command 的 60s + 杀整棵树；输出走同一套 16KB 截断。
       确认条：add/commit 每次确认（写 .git），status/diff/log/show 只读免确认 —— 分表在 tool-confirm.js。 */
    case 'git': {
      if (!workspace) return { error: noWorkspaceError(docsOnly, 'git 仓库按工作目录解析') };
      const built = gitArgvOf(args, roots);
      if (built.error) return { error: built.error };
      // 禁碰名单：显式 paths 命中 → 硬拒；**不带 paths 的整仓操作**（status/diff/log/show/add -u/commit）
      // 在「仓库根本身或仓库内任一位置被禁」时也拒 —— 整仓输出会把被禁位置的内容一并带出去，
      // 不能靠「参数里没点名」绕过用户的意志。解除只有用户删规则一条路。
      {
        const rules = opts && Array.isArray(opts.denyPaths) ? opts.denyPaths : [];
        if (rules.length) {
          const paths = Array.isArray(args.paths) ? args.paths : (typeof args.paths === 'string' && args.paths ? [args.paths] : []);
          let hit = null;
          for (const p of paths) { hit = denyGate(String(p), opts, workspace); if (hit) break; }
          if (!hit && !paths.length) {
            // 整仓操作：规则落在仓库内（或仓库在规则内）就拒
            const ws = denylist.normalize(workspace, workspace);
            for (const r of denylist.normalizeRules(rules, workspace)) {
              const rl = r.toLowerCase(), wl = ws.toLowerCase();
              if (rl === wl || rl.startsWith(wl + '\\') || wl.startsWith(rl.endsWith('\\') ? rl : rl + '\\')) {
                hit = { error: '禁止执行：git ' + String(args.op) + ' 是整仓操作，而禁碰名单里的「' + r + '」覆盖了这个仓库（或其一部分）——'
                  + '整仓输出会把被禁位置的内容带出去。请用 paths 限定到允许的位置，或让用户到「设置 → 文件目录 → 禁碰名单」删掉那条规则。' };
                break;
              }
            }
          }
          if (hit) return hit;
        }
      }
      const gitExe = findGitExe();
      if (!gitExe) return { error: '这台电脑上找不到 git（PATH 里没有 git.exe）。请让用户安装 Git for Windows，或改用 run_command 写明 git 的完整路径。' };
      // 是不是 git 仓库：不是的话给一句能照着做的话，别把 git 的英文报错原样甩给用户
      try {
        const { execFileSync } = require('child_process');
        execFileSync(gitExe, ['rev-parse', '--is-inside-work-tree'], {
          cwd: workspace, env: childEnv(), windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
        });
      } catch {
        return { error: '工作目录不是 git 仓库（或 git 拒绝访问它）。要初始化仓库请让用户确认后走 run_command 执行 git init。' };
      }
      const op = String(args.op).trim().toLowerCase();
      return new Promise((resolve) => {
        const { execFile } = require('child_process');
        let child = null;
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; killProcessTree(child && child.pid); }, CMD_TIMEOUT_MS);
        child = execFile(gitExe, built.argv, {
          cwd: workspace, env: childEnv(), windowsHide: true, maxBuffer: 1024 * 1024,
        }, (error, stdout, stderr) => {
          clearTimeout(timer);
          const o = truncateOutput(String(stdout || ''));
          const er = truncateOutput(String(stderr || ''));
          const base = { op, stdout: o.text, stderr: er.text, truncated: o.truncated || er.truncated };
          if (timedOut) resolve(Object.assign(base, { error: 'git 超时（' + Math.round(CMD_TIMEOUT_MS / 1000) + ' 秒），已终止整棵进程树' }));
          else if (error) resolve(Object.assign(base, { error: 'git ' + op + ' 失败：' + String(er.text || error.message).trim().slice(0, 800) }));
          else resolve(base);
        });
      });
    }
    /* run_script（安全批次批③·参数化工具族）：lang 白名单 + 完整原文 + 字面实参，spawn 不经 shell。
       会话级记忆（批准过的逐字节相同脚本免问）在**确认条**那一层（tool-confirm 读主进程下发的
       scriptApprovals）——执行侧不信任渲染层的决定来源，只照常跑：能走到这里 = 人已批准（或记忆命中）。
       敏感路径硬拒与 run_command 第二刀同一份表；超时/杀树/截断/活体信号全沿用 run_command 那套。
       node 用真 node.exe（同 run_tests 的坑：electron 主进程里 execPath 是 electron.exe，
       不设 RUN_AS_NODE 会把脚本当 app 加载执行）；python 从 PATH 找（python.exe / python3.exe）。 */
    case 'run_script': {
      // 无工作目录 = 硬拒（与 run_command 同一条纪律，2026-12）：脚本的相对路径读写、
      // 子进程 cwd 全跟着工作目录走；没有它就是跑在用户没指定的地方。
      if (!workspace) {
        return { error: noWorkspaceError(docsOnly, '脚本不知道会在哪个文件夹里运行，拒绝执行') };
      }
      const progS = opts && typeof opts.onProgress === 'function' ? opts.onProgress : null;
      const built = scriptArgsOf(args);
      if (built.error) return { error: built.error };
      // 禁碰名单（用户点名，无豁免）：脚本原文里明写的被禁位置 → 硬拒，一个字节不跑
      {
        const dHits = denyTextHits(built.code, opts, workspace);
        if (dHits.length) {
          return {
            error: '禁止执行：脚本点名了用户禁碰名单里的位置（' + dHits.map((h) => h.path + '（规则：' + h.rule + '）').join('、') + '）。'
              + '这是用户点名不许碰的位置，读也不行，没有本次豁免。请把脚本改成不碰这些位置；'
              + '确实需要时请让用户自己到「设置 → 文件目录 → 禁碰名单」删掉那条规则。'
              + '不要换个写法（变量、base64）重试同一个动作。',
          };
        }
      }
      // 敏感路径硬拒（第二刀同款）：脚本里明写钥匙路径 → 一个字节不跑
      const hits = scriptSensitiveHits(built.code);
      if (hits.length) {
        return {
          error: '禁止执行：脚本点名了敏感路径（' + hits.map((h) => h.path).join('、') + '）。'
            + hits[0].why + '。'
            + '这类文件的内容会跟着脚本输出发给模型服务。请把脚本改成只碰工作目录内的文件；'
            + '用户确实要看这些文件时，请让用户自己打开查看后把需要的内容贴进来 —— '
            + '不要换个写法（变量、相对路径、base64）重试同一个动作。',
        };
      }
      // 解释器定位：node 走 run_tests 同款真 node 探测；python 从 PATH 找。找不到给能照着做的话。
      let bin = '';
      let binEnv = {};
      if (built.lang === 'node') {
        const realNode = (process.env.NODE_EXE && /node\.exe$/i.test(process.env.NODE_EXE) && fs.existsSync(process.env.NODE_EXE)) ? process.env.NODE_EXE : '';
        let foundNode = realNode;
        if (!foundNode) {
          const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
          for (const d of dirs) {
            try {
              const cand = path.join(d, 'node.exe');
              if (fs.existsSync(cand) && fs.statSync(cand).isFile()) { foundNode = cand; break; }
            } catch { /* 这个目录读不了就跳过 */ }
          }
        }
        if (foundNode) { bin = foundNode; }
        else { bin = process.execPath; binEnv = { ELECTRON_RUN_AS_NODE: '1' }; } // 回落：只对第一层有效，结果里说话
      } else {
        const names = process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
        const dirs = String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
        for (const d of dirs) {
          for (const n of names) {
            try {
              const cand = path.join(d, n);
              if (fs.existsSync(cand) && fs.statSync(cand).isFile()) { bin = cand; break; }
            } catch { /* 跳过 */ }
          }
          if (bin) break;
        }
        // PATH 扫不到 ≠ 没装（2026-12 本机实锤）：Windows 上 python 常以 AppExecLink 别名躺在
        // WindowsApps 里 —— 那是 reparse point，statSync 抛 EACCES、existsSync 回 false，
        // 逐目录扫永远看不见它；而 `py` 启动器在 PATH 里、能列出真身。所以补两条回落：
        //   ① py -0p 列出的安装路径里挑**普通文件**的真 python.exe（Store 真身也在 WindowsApps
        //      子目录里、同样 stat 不动，跳过它挑常规安装那份 —— 能 spawn 就行，版本不挑）；
        //   ② 连真身都挑不出时直接用 py.exe 当解释器（它自己转发给默认安装，argv[0] 仍是脚本路径）。
        // 诚实边界：py 也没有才报「找不到」；文案不再断言「没装」（可能只是别名形态扫不到）。
        if (!bin && process.platform === 'win32') {
          let pyLauncher = '';
          for (const d of dirs) {
            try {
              const cand = path.join(d, 'py.exe');
              if (fs.existsSync(cand) && fs.statSync(cand).isFile()) { pyLauncher = cand; break; }
            } catch { /* 跳过 */ }
          }
          if (pyLauncher) {
            try {
              const listing = require('child_process').execFileSync(pyLauncher, ['-0p'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
              // 行形如 ` -V:3.12          C:\...\Python312\python.exe`（* 标默认；路径可能带空格）
              for (const line of String(listing).split(/\r?\n/)) {
                const m = line.match(/-V:[\d.]+\s*\*?\s+(.*python\.exe)\s*$/i);
                if (!m) continue;
                const cand = m[1].trim();
                try { if (fs.existsSync(cand) && fs.statSync(cand).isFile()) { bin = cand; break; } } catch { /* Store 真身 stat 不动：跳过 */ }
              }
            } catch { /* py -0p 跑不了：走 ② */ }
            if (!bin) bin = pyLauncher; // ② 启动器转发：py script.py args… 与 python script.py 同形
          }
        }
        if (!bin) return { error: '这台电脑上找不到 python（PATH 里没有 python.exe / python3.exe，py 启动器也没有）。请让用户安装 Python，或改用 node。' };
      }
      // 脚本落临时文件再跑（不用 -c / -e：那会把原文藏回引号里，确认条核对的前提就没了；
      // 临时文件在系统 temp，跑完即删 —— 与「输出外置」同取向：内容不进工作区）。
      const os = require('os');
      const ext = built.lang === 'node' ? '.cjs' : '.py'; // .cjs：避免工作区 package.json type=module 把脚本当 ESM
      const tmp = path.join(os.tmpdir(), 'minichat-script-' + require('crypto').randomUUID() + ext);
      try { fs.writeFileSync(tmp, built.code, 'utf8'); }
      catch (e) { return { error: '脚本临时文件写不进去：' + e.message }; }
      const argv = [tmp].concat(built.argv);
      return new Promise((resolve) => {
        const { spawn } = require('child_process');
        let child = null;
        let timedOut = false;
        let out = '', err = '';
        const t0 = Date.now();
        let heartbeat = null;
        if (progS) {
          heartbeat = setInterval(() => {
            try { progS({ elapsedMs: Date.now() - t0, outBytes: out.length, errBytes: err.length }); } catch { /* UI 通道坏了不影响执行 */ }
          }, 2000);
        }
        const timer = setTimeout(() => { timedOut = true; killProcessTree(child && child.pid); }, CMD_TIMEOUT_MS);
        const cleanup = () => { try { fs.unlinkSync(tmp); } catch { /* 已删/占用：temp 自会清 */ } };
        try {
          child = spawn(bin, argv, { cwd: workspace, env: Object.assign(childEnv(), binEnv), windowsHide: true });
        } catch (e) {
          clearTimeout(timer);
          if (heartbeat) clearInterval(heartbeat);
          cleanup();
          resolve({ error: '脚本进程起不来：' + e.message });
          return;
        }
        const CAP = 8 * 1024 * 1024;
        child.stdout.on('data', (d) => { if (out.length < CAP) out += d; });
        child.stderr.on('data', (d) => { if (err.length < CAP) err += d; });
        child.on('error', (e) => { clearTimeout(timer); if (heartbeat) clearInterval(heartbeat); cleanup(); resolve({ error: '脚本进程失败：' + e.message }); });
        child.on('close', (code) => {
          clearTimeout(timer);
          if (heartbeat) clearInterval(heartbeat);
          cleanup();
          const o = truncateOutput(out);
          const er = truncateOutput(err);
          const base = { lang: built.lang, exit_code: code, stdout: o.text, stderr: er.text, truncated: o.truncated || er.truncated };
          if (built.lang === 'node' && binEnv.ELECTRON_RUN_AS_NODE) base.note = '本进程找不到真 node.exe：脚本以 electron-as-node 跑（第一层有效；脚本若再派生 node 子进程可能挂）。若真超时，请让用户在终端对照。';
          if (timedOut) resolve(Object.assign(base, { error: '脚本超时（' + Math.round(CMD_TIMEOUT_MS / 1000) + ' 秒），已终止整棵进程树' }));
          else if (code !== 0) resolve(Object.assign(base, { error: '脚本退出码 ' + code + '（非 0 = 没跑成功）：错误在 stderr 里，逐条看' }));
          else resolve(base);
        });
      });
    }
    default:
      return { error: `未知工具：${name}` };
  }
}

module.exports = { TOOLS, executeTool, validatePath, validatePathIn, rootsOf, READONLY_BLOCKED_TOOLS, detectRedirectTargets, validateRedirectTargets, annotateRedirectWarnings, annotateCommandPaths, outsideCommandHits, annotateOutsideCommandWarnings, sensitiveCommandHits, denyGate, denyTextHits, annotateNetWarnings, annotateInstallWarnings, annotateAdhocWarnings, truncateOutput, TOOL_OUTPUT_CAP, childEnv, killProcessTree, CMD_TIMEOUT_MS, CHILD_ENV_KEEP, spillResult, parseSpillRef, readSpillRaw, pageText, SPILL_THRESHOLD, GIT_OPS, gitArgvOf, gitPathArgProblem, gitRefOk, SCRIPT_LANGS, SCRIPT_CODE_CAP, TRUSTED_SCRIPTS_CAP, scriptHashOf, scriptArgsOf, scriptSensitiveHits, annotateScriptApprovals, rememberScript, attachFileProblem, attachedFileResolve, attachPreviewGate, ATTACH_FILE_MAX_BYTES };
