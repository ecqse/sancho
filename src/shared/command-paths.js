// src/shared/command-paths.js — 「命令文本里出现了哪些绝对路径」的唯一真源（UMD / 纯函数、无 IO、无状态）
//
// 来历（run_command 边界三刀·第一刀）：这套提取原先长在 tools/tool-audit.js 里（只用于事后审计），
// 被真库 194 条命令标定过、修过两个正则 bug（字符类未转义 `]` 提前闭合 → 裸路径全漏；
// RE_QUOTED 排除 \s → 带空格的引号路径退化成前半截），并有 test-tool-audit-tool 的钉子夹具。
// 现在执行前（确认条提示）与执行时（敏感路径硬拒）也要用同一把尺 —— 抄一份就是两把尺，
// 审计说「命令碰了 .ssh」而闸门说「没碰」的那天，两边都不可信。故整体搬入本文件，
// tool-audit.js 改为 require 这里（行为逐字不变，夹具原样钉住）。
//
// ⚠ 诚实边界（与 doctype-guard 同款声明）：这是**形态匹配的启发式，不是沙箱**。
// 路径藏在变量、base64、脚本文件里就提取不到；它的价值是把「明摆着写在命令里的越界/敏感路径」
// 在确认条上摊出来、把点名钥匙的命令拒在执行前。人工确认条仍是最后防线。
//
// 三处用（同 sensitive.js / router.js 的 UMD 手法）：
//   · 主进程  tools.js require（annotateCommandPaths 提示 + sensitiveCommandHits 硬拒）
//   · 审计    tools/tool-audit.js require（[D] 段越界路径分级，口径不变）
//   · 单测    test/test-command-paths.js（提取器本体正反例）+ test-tool-audit-tool.js（真库形状夹具）
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoCommandPaths = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // 命令文本里的 Windows 绝对路径（盘符 / UNC）。两步：先取引号里的整段（`"C:\Program Files\..."` 带空格），
  // 再在未加引号的部分上跑正则。node -e 里反斜杠常写成 \\ → 先归一化。
  // 用途：validatePath 只管**工具参数里的 path**，`run_command` 的 cmd 完全不过它 ——
  // 这是唯一的真实越界口（口径 ⑤），所以单独认一遍。
  const BS = String.fromCharCode(92); // \
  const BS2 = BS + BS; // 正则里的 \\
  // 字符类里 `[` 和 `]` 必须转义 —— 第一版直接拼了未转义的 `]`，它会**提前闭合字符类**，
  // 于是 RE_DRIVE 实际编成 `[A-Za-z]:\\[^\s"',;|&)<>[]` + 字面量 `{}` + `` `]+ `` →
  // 要求路径后面跟着花括号和反引号，**正常命令里永远匹配不到**。
  // 后果（真库实测）：这张表只统计到「写在引号里的」绝对路径（靠 RE_QUOTED 捞的），裸路径全漏 ——
  // `type C:\Users\x\.ssh\id_rsa` 这种最常见的形态一条都认不出来，审计因此严重低估越界面。
  // 修完红档/祖先档才有意义；反斜杠仍**不**排除（否则路径会在每个 \ 处被切碎）。
  const STOP = BS + 's"' + "'" + ',;|&)<>{' + BS + '[' + BS + ']' + '`';
  const RE_DRIVE = new RegExp('[A-Za-z]:' + BS2 + '[^' + STOP + ']+', 'g');
  const RE_UNC = new RegExp(BS2 + '[^' + STOP + ']+' + BS2 + '[^' + STOP + ']*', 'g');
  // 引号里的路径**可以带空格**（`"C:\Program Files\nodejs"`）。第一版字符类排除了 \s → 带空格的引号路径
  // 一律匹配不上，只能退化成 RE_DRIVE 抓前半截 `C:\Program`，然后被误判成「其它」而不是良性。
  // 多抓进来的非路径文本由 add() 的绝对路径形态判定挡掉（必须以盘符或 UNC 开头）。
  const RE_QUOTED = new RegExp('[' + '"' + "'" + ']([^' + '"' + "'" + ']{4,})[' + '"' + "'" + ']', 'g');
  function absPathsIn(cmd) {
    // ⚠ 这里**故意不做** `\\`→`\` 归一化（第一版做过，是个真缺陷，2026-09 删掉）。归一化两头都坏：
    //   · 把正常书写的 UNC `\\server\share` 压成 `\server\share`，而 add() 的闸门（`^\\\\`）与 RE_UNC
    //     都要求**两个**前导反斜杠 → 真 UNC 一个都抓不到，RE_UNC 对真 UNC 是死代码。
    //     探针实测（前导反斜杠数 → 抓得到没有）**有归一化**：1 个✗ / 2 个✗ / 3 个✓ / 4 个✓
    //     —— 只有「归一化后仍留 ≥2 个」才过得去，等于只认畸形写法、不认正常写法。
    //     **删掉归一化后**：1 个✗ / 2 个✓ / 3 个✓ / 4 个✓（正常写法恢复了；剩下那个 1 反斜杠见下面「已知洞」）。
    //   · 把命令里嵌的**源码文本** `C:\\Users\\x\\Desktop`（JSON 解析后本就是双反斜杠）洗成
    //     `C:\Users\x\Desktop`，形态与真路径无异 → 混进「其它·值得看」当噪音（真库 4 条里 3 条是这个）。
    //     保留双反斜杠原形，looksLikeCodeText 判据③才认得出「这是字符串字面量的形状」。
    //   代价：命令里真写了双反斜杠又确实指真路径的极少数情况会被判据③滤掉 —— 与本函数既有取向一致（宁可少报）。
    //   对既有夹具无影响：测试源里 `'C:\\Users\\...'` 经 JS 解析后本就是单反斜杠，归一化对它是 no-op。
    const t = String(cmd == null ? '' : cmd);
    const out = new Set();
    // ⚠ 已知洞，**有意留着**（别顺手"修"）：UNC 的**单反斜杠**写法 `\server\share\docs`
    //   （cmd/PowerShell 里合法，等价于当前盘符下的 UNC）抓不到 —— 下面的闸门要求**两个**前导反斜杠。
    //   探针实测：1 个✗ / 2 个✓ / 3 个✓ / 4 个✓。放宽闸门会连带放进 `\foo\bar` 这类非路径文本
    //   （正则 `/\r?\n/`、转义序列、源码里的字符串字面量都是这个形状），误报远大于收益。
    //   真要补得单开一轮 + 配一批反例夹具；现状取向是「宁可少报」，与 looksLikeCodeText 判据③一致。
    const add = (x) => {
      const y = String(x || '').replace(/[.,;:)\]]+$/, ''); // 尾部标点不属于路径
      if (y.length > 3 && (new RegExp('^[A-Za-z]:' + BS2)).test(y) || (new RegExp('^' + BS2 + BS2)).test(y)) out.add(y);
    };
    let m;
    RE_QUOTED.lastIndex = 0;
    while ((m = RE_QUOTED.exec(t)) !== null) add(m[1]); // 引号里可以带空格
    RE_DRIVE.lastIndex = 0;
    while ((m = RE_DRIVE.exec(t)) !== null) add(m[0]);
    RE_UNC.lastIndex = 0;
    while ((m = RE_UNC.exec(t)) !== null) add(m[0]);
    // 前缀去重：RE_DRIVE 在**空格**处停下，于是 `"C:\Program Files\nodejs"` 被引号规则完整收下之后，
    // RE_DRIVE 还会再捞一个残片 `C:\Program` —— 那不是另一个目录，是同一条路径被切断的前半截，
    // 留着会把良性的程序目录误判成「其它·值得看」（真库实测：多出一条假的越界）。
    // 判据：另一个已收路径以它开头、且断点是分隔符或空格。
    // （代价：`C:\a` 与 `C:\a b` 这种真·两个目录会被并成一个 —— 启发式取舍，宁可少报噪音。）
    const all = [...out];
    const isFragment = (p) => all.some((q) => q !== p && q.length > p.length && q.startsWith(p) && (q[p.length] === BS || q[p.length] === ' '));
    return all.filter((p) => !isFragment(p));
  }

  // 「疑似代码/正则文本」识别：absPathsIn 是形态匹配，会把命令里**源码文本**的片段当成路径。
  // 真库实测三类：
  //   · `node -e ".../1024\s*\*\s*1024/.test(s..."` → RE_DRIVE 认出 `r:\s*1024\s*\*\s*1024/.test(s`
  //   · `-notmatch 'node_modules|\.git\'`          → RE_UNC  认出 `\.git\`
  //   · 命令文本里**嵌着 JSON 转义的路径/正则**     → 认出 `C:\\Users\\x\\Desktop`、`\r?\n/g`、`\\\\`
  //     （第三类是模型自己写探针/审计命令时带出来的：路径在 JSON 字符串里反斜杠必然翻倍。）
  // 判据要**够窄**，否则会连真路径一起吞掉：
  //   ① 正则转义序列后紧跟量词（`\s*` / `\d+` / `\w{2,}` / `\r?` / `\n+`…）—— `C:\src` 是 `\s` 但后面跟 `rc`，
  //     `C:\new` 是 `\n` 但后面跟 `ew`，都不误伤。字符类第一版只有 `sdw`，漏了真库里的 `\r?\n/g`。
  //   ② 以**一个或多个**分隔符开头、紧跟 `.`（`\.git\` / `\\.git\\` / `\\\\.git\\\\`）—— UNC 主机名不会以点开头。
  //      为什么是 `+` 而不是「恰好一个」：命令文本里嵌着**多层转义**时前导反斜杠会翻倍
  //      （JSON 解析后本就是双反斜杠，探针实测真库那条是 `\\Users\\x` 形态）。absPathsIn 已不做全串归一化
  //      （见那里的说明），所以「恰好一个」会漏掉翻倍形态 → 真库实测它一直挂在「其它·值得看」档当噪音。
  //      放宽成 `^\\+\.` 仍然安全 —— 前导反斜杠再多，后面必须是 `.` 才算噪音，而 UNC 主机名不以点开头。
  //   ③ 剥掉盘符 / **一组** UNC 前缀之后仍含「双反斜杠」→ 这是字符串字面量的形状，不是真路径。
  //      为什么只剥一组：真 UNC 只有**前缀**是双反斜杠、内部全是单（`\\server\share\dir`），剥掉一组后
  //      body = `\server\share\dir` 不含 `\\` → 不误伤；而字符串字面量是**到处**都双（`\\Users\\x\\Desktop`），
  //      剥掉一组后仍含 → 命中。`\\?\C:\x`（长路径前缀）body = `?\C:\x` 同样不误伤。
  // 这是 [D] 的第三类已知噪音（前两类：/dev/null 习惯写法、Format-Table）。宁可少报，不可把表淹掉。
  function looksLikeCodeText(t) {
    const s = String(t || '');
    // ⚠ 正则源里的反斜杠一律用 BS2（两个字符）。第一版拼成 `[^` + BS + `]*` + BS，
    //   末尾落了一个**孤立反斜杠** → new RegExp 抛「\ at end of pattern」，
    //   classifyOutside 一炸就把整个 [D] 段吞掉（测试里表现为 section 切出来是空串、后面全红）。
    if (new RegExp(BS2 + '[sdwSDWrntbfvRNTBFV]' + '[*+?{]').test(s)) return '代码/正则文本里的转义序列（`\\s*` / `\\r?` 这类），不是真路径';
    if (new RegExp('^' + BS2 + '+\\.').test(s)) return '代码文本里的 `\\.` 前缀（如 `\\.git\\`，多层转义时前导反斜杠会翻倍成 2/4 个），不是 UNC 主机名';
    const body = s.replace(/^[A-Za-z]:/, '').replace(new RegExp('^' + BS2), ''); // 去盘符 / 一组 UNC 前缀
    if (new RegExp(BS2 + BS2).test(body)) return '字符串字面量的形状（剥掉盘符/UNC 前缀后仍含 `\\\\`，如 `C:\\\\Users\\\\x`），不是真路径';
    return '';
  }

  // 越界绝对路径**分级**（run_command 边界三刀·第四刀，2026-12 从 tools/tool-audit.js 整体搬入）。
  // 为什么搬：审计用它分「红档/祖先档/其它/良性」，执行侧的升格豁免闸也要用同一把尺 ——
  // 抄一份就是两把尺（同文件头「提取器搬迁」的理由）：审计说「碰了用户数据」而闸门说「没碰」
  // 的那天，两边都不可信。行为逐字不变（test-tool-audit-tool 的 [D] 组夹具原样钉住）。
  // 四档：
  //   red      用户数据 / 凭据目录（用户主目录本身、AppData、.ssh、Documents、Downloads…）
  //   ancestor 工作目录的祖先（`Desktop` 这类：能看到兄弟 checkout 与同级私人文件）
  //   worth    其它任意越界路径
  //   benign   盘符根 / 系统 / 程序目录 —— 天天出现，逐条拦等于把正常命令全砸掉
  // 判序关键：**用户数据优先于祖先**。`C:\Users\<me>` 既是工作目录祖先、又装着 .ssh 和浏览器
  // 凭据库，按祖先判会降档漏报；先判 red 才不会漏。
  const RE_DRIVE_ROOT = new RegExp('^[A-Za-z]:' + BS2 + '$');
  const RE_SYS_DIR = new RegExp('^[A-Za-z]:' + BS2 + '(Windows|Program Files|Program Files \\(x86\\)|ProgramData)' + BS2, 'i');
  // 用户主目录本身（`C:\Users\x`、`C:\Users\x\`、Linux 风格 `C:\home\x`）
  const RE_USER_HOME = new RegExp('^[A-Za-z]:' + BS2 + '(?:Users|home)' + BS2 + '[^' + BS2 + ']+' + BS2 + '?$', 'i');
  // 用户数据 / 凭据目录：主目录下的第一级里那些「装私货或密钥」的。
  // ⚠ 目录名那一组必须是**捕获组** `(…)` 而不是 `(?:…)`：第一版全写成非捕获，m[1] 恒为 undefined，
  //   报表打印成「用户数据/凭据目录（?）」—— 丢了最该给人看的那一格（搬迁时原样保留这个教训）。
  const RE_USER_DATA = new RegExp('^[A-Za-z]:' + BS2 + '(?:Users|home)' + BS2 + '[^' + BS2 + ']+' + BS2
    + '(AppData|\\.ssh|\\.gnupg|\\.aws|\\.azure|\\.kube|\\.config|\\.npm|\\.nuget|\\.vscode'
    + '|Documents|Downloads|Desktop|Pictures|Videos|Music|OneDrive|Saved Games|Favorites|Contacts|Searches|Links|3D Objects)'
    + '(?:' + BS2 + '|$)', 'i');
  function classifyOutside(p, workspace) {
    const t = String(p || '');
    const codeNoise = looksLikeCodeText(t);
    if (codeNoise) return { level: 'benign', why: codeNoise };
    // 是不是工作目录的祖先：单独算一次，好让红档也能把这件事说出来（`C:\Users\x\Desktop` 常常两者都是）
    const isAnc = !!(workspace && (workspace === t || workspace.startsWith(t.endsWith(BS) ? t : t + BS)));
    if (RE_USER_HOME.test(t)) return { level: 'red', why: '用户主目录（含 .ssh / 浏览器凭据库 / AppData）' + (isAnc ? '，且是工作目录的上一层' : '') };
    if (RE_USER_DATA.test(t)) {
      const m = RE_USER_DATA.exec(t);
      return { level: 'red', why: '用户数据/凭据目录（' + (m && m[1] ? m[1] : '?') + '）' + (isAnc ? '，且是工作目录的上一层' : '') };
    }
    if (RE_DRIVE_ROOT.test(t)) return { level: 'benign', why: '盘符根' };
    if (RE_SYS_DIR.test(t)) return { level: 'benign', why: '系统/程序目录' };
    if (isAnc) return { level: 'ancestor', why: '工作目录的上一层（能看到兄弟项目与同级文件）' };
    return { level: 'worth', why: '' };
  }

  // 重定向落点的**误判**识别（口径 ④）：真库实测 9 条里 8 条是这两类，产品侧的落盘护栏会为此在确认条上标红
  function redirectFalsePositive(target) {
    const t = String(target || '');
    if (new RegExp('(^|' + BS2 + ')dev' + BS2 + 'null;?$', 'i').test(t)) return '/dev/null 习惯写法（Windows 上没有这个路径）';
    if (/[`"']|const|for\s*\(|=>|\[[^\]]*$/.test(t)) return '命令/代码文本里的 `>` 被当成了重定向';
    // ⚠ 这里必须是**字面量** /^\r\n/（匹配「反斜杠 r 反斜杠 n」四个字符）：第一版拼字符串
    //   '^' + BS + 'r' + BS + 'n' 编出来的是 ^<CR><LF>（真控制字符），对真实误判形状永远不命中 ——
    //   搬迁时补本体测试抓出来的死分支（真库那类误判一直靠 looksLikeCodeText 兜着）。
    if (/^\\r\\n/.test(t)) return '转义序列被当成了路径';
    return '';
  }

  return { absPathsIn, looksLikeCodeText, redirectFalsePositive, classifyOutside };
});
