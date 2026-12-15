// tools/tool-audit.js — 工具调用审计（只读，纯 node，非产品运行时）
//
// 为什么需要它：「大模型在这台电脑上干了什么」的答案散在三处、口径还各不相同 ——
// `store.json` 里每条 assistant 消息的 `tool_calls`（模型**想做**什么）、`tool_results`（**真发生了**什么）、
// 确认条的 `decision`（你**批了**什么）、`logs/streams.log`（流被谁掐的）。人肉对账要在几 MB 的 JSON 里翻，
// 于是实际发生的往往是「出了事才回头找」。本工具把它们摊成一张表，并把值得红的东西单独挑出来。
//
// ⚠ 先读这一段，否则会读出错账（历史数据实测：257 条调用 vs 6,613 条结果）：
//   一条 assistant 消息 = **一整段任务**（可能上百个工具轮）。**当前**落盘语义（P1-5 之后）：
//     · `msg.tool_calls = (旧数组).concat(去重后的本轮调用)`（app.js onToolCall 那一处，**按 id 去重累积**）
//     · `msg.tool_results = (旧数组).concat(新结果)`        （app.js onToolResults 那一处，**逐轮累积**）
//   两半都累积 → **新消息**的 [A1] 与 [A2] 逐轮配平，命令文本 / 路径 / decision 全留得住。
//   但 **P1-5 之前落盘的老消息**：那时 `tool_calls` 是每轮覆盖（`msg.tool_calls = p.toolCalls`），
//   只剩最后一轮的「想做」，而 `tool_results` 一直是累积的 → 老消息仍是「最后一轮想做 + 全部轮次做了」。
//   于是审计里两张账分开报，且**差值本身是信号**：
//     [A1] 请求侧 = tool_calls（唯一带 decision，是「谁放行的」的孤本；新消息全、老消息只剩末轮）
//     [A2] 执行侧 = tool_results（全，但**不带参数**，工具类型只能按返回结构反推）
//   推论（审计能力的真实边界，别越界解读）：
//     ① **新消息**命令文本 / 路径 / decision 都在 → [D] 风险分级、[E] 拒绝记录对新数据有效；
//        **老消息**前 N-1 轮的这些已丢，[D]/[E] 只覆盖每条老消息的最后一轮（[A2] 注脚会点出差值）；
//     ② 「实际执行过多少次、错多少次、被拦多少次」始终完整（累积）→ [A2]/[C]/[F] 是总量口径；
//     ③ 消息的 `createdAt` 是任务**开始**时刻 → 按天分布是「任务开始日」，跨天的深轮次全算在开始那天。
//
// 六张表：
//   [A1] 请求侧总账：按工具 × 放行方式（自动放行 / 人工允许 / 已拒绝 / 停在确认条 / 老库无此字段）
//   [A2] 执行侧总账：按**返回结构反推**的工具类型计数（完整累积，这才是「实际干了多少次」）
//   [B]  落地完整性：悬空调用（想做但没有任何结果）按成因分类；孤儿结果**不报警**（老消息覆盖语义的产物）
//   [B2] 工具轮次对账：落盘 toolRound vs 当时 toolMax vs 当前 roundLimit（真源 chat-service.roundLimit）
//   [C]  越界与落盘：文件类 path 与 run_command 重定向落点，一律过**真 validatePath**；
//        「当时真被拦」（事实）与「按当前 workspace 重放会拦」（反事实）分开报；重定向**误判**单列
//   [D]  命令风险分级（启发式，只判定不拦截）高危 / 中危 + 命令里出现的 workspace 外绝对路径
//   [E]  你拒绝过的调用（这条永远打：它是「你拦下了什么」的唯一记录）
//   [F]  错误账：从完整结果里数出来的 error 分类（命令失败 / edit 未命中 / EISDIR / 越界 / …）
//
// 只读保证（立身之本，改它之前先想清楚）：
//   · 不写 store.json、不写日志、不碰 blobs、**完全不联网**（比 route-audit 更严：它连 /models 都不拉）；
//   · 唯一会写盘的是 `--json <路径>`（你显式要的那份）；
//   · 判定一律 require 真实现（validatePath / validateRedirectTargets / roundLimit），不另抄一把会漂移的尺；
//   · test/test-tool-audit-tool.js 用**哈希比对**钉住「跑完 store.json 逐字节不变」。
//
// 用法（在仓库根目录）：
//   node tools/tool-audit.js                          # 真 store.json（%APPDATA%\sancho\store.json，老目录 mini-chat 兜底）
//   node tools/tool-audit.js --store <store.json>     # 指定库（冒烟测试 / 复制品）
//   node tools/tool-audit.js --since 7d               # 只看最近 7 天（也接受 --since 2026-09-15）
//   node tools/tool-audit.js --tool run_command --tool edit_file   # 只看这几个工具（可多次）
//   node tools/tool-audit.js --session 隐私           # 只看标题含该子串的会话
//   node tools/tool-audit.js --no-risk                # 跳过 [D]（启发式，误报时先关它看事实类）
//   node tools/tool-audit.js --top 40 --json out.json --quiet
//
// 退出码（与 tools/route-audit.js / replay-route.js 同一套纪律）：
//   0 = 跑完、无告警 / 1 = 有告警（见末尾「告警」段）/ 2 = 数据不足（store 读不到、解析失败、加密库）
//   3 = 用法错
//
// 口径与限制（引用本工具的数字时必须一起带上）：
//   ① **`decision=true` 分不出「人工点的允许」与「会话级信任后自动放行」**：`trustEdits`（write/edit 在本会话
//      被允许过一次后同类自动放行）是**会话上的运行时标记、不落盘**。所以 [A1] 的「自动放行」只按工具名
//      限定到免确认那三个（READONLY_TOOLS 从 app.js 源码抓，抓不到就报警而不是猜）。
//   ② [A2] 的工具类型是**按返回结构反推**（items→list_dir、matches→search_text、stdout/stderr/diskNote→
//      run_command、replaced/occurrences→edit_file、total_lines/next_start_line→read_file、单键 success→
//      write_file、单键 content→read_file（分页改造前的老返回））。`{error}` 单键分不出工具 → 再按 error
//      文案前缀认一次（tools.js 里写死的那几句），仍认不出就归「(错误·认不出工具)」。判据与 tools.js 的
//      返回结构同源；**改了工具返回结构就得同步改这里**（test 组[3] 逐形状钉住）。
//   ③ [C] 的重放用**当前** `settings.workspace`。workspace 改过 → 老调用会整批「反事实越界」，
//      所以那一栏明确标「反事实」；真凭据是「当时被拦」（结果里的 error 文案）。
//   ④ **重定向越界告警在真库上 8/9 是误判**：`> /dev/null` 这种 bash 习惯写法在 Windows 上被解析成
//      `C:\dev\null`；还有命令里代码文本的 `>` 被当成重定向。本工具把这类归入「疑似误判」不算真越界，
//      但**产品侧那个落盘护栏本身仍有这个误报**（确认条会为此标红）—— 审计顺手挖出来的产品问题。
//   ⑤ 命令的**真实副作用本工具看不见**：`del`/`git push`/绝对路径写文件都不产生重定向落点，
//      落盘护栏也只覆盖 `>`/`>>` 且**只告警不拦截**。磁盘层真相要拿仓库的 `git log` / `git diff` 对账。
//      ⚠ 但「读过什么」是另一回事：`run_command` 完全不过 validatePath，所以**读越界不留磁盘痕迹**，
//      git diff 追不回来 —— 这正是 [D] 要按档位认越界路径的原因（见 ⑧）。
//   ⑧ 越界路径**分四档**（classifyOutside）：红档=用户数据/凭据目录（用户主目录本身、AppData、.ssh、
//      Documents、Downloads…）、祖先档=工作目录的上一层、其它、良性（盘符根/系统/程序目录）。
//      第一版是二档（良性/值得看），把「工作目录的祖先」和「系统目录」一起滤掉 → 真库 202 条 run_command
//      里只报出 1 个越界路径，`Get-ChildItem C:\Users\<me>\Desktop`（列你整个桌面）被当成良性吞掉。
//      判序：**用户数据优先于祖先**（`C:\Users\<me>` 既是祖先又装着 .ssh，按祖先判会降档漏报）。
//      红档会进告警 + `--json` 的 `risk.outsideRed`（全量，不截断）。
//      「已滤噪音」那档除系统/程序目录、盘符根外，还含**代码文本里的转义序列**（looksLikeCodeText）——
//      absPathsIn 是形态匹配，`node -e` 里的 `/1024\s*\*\s*1024/` 会被认成一个盘符路径，
//      `-notmatch '\.git\'` 会被认成 UNC。不过滤的话「其它」档全是这些，真路径反而看不见。
//   ⑥ 与 `store-doctor check-wire` 的分工：那边回答「这份历史发出去会不会 400（协议配平）」，走真
//      `toWireMessages`；这边回答「模型要求的每件事有没有落地记录、是谁批的、有没有出界」。
//      两边都会说到悬空，但**判据不同源、用途不同**，不要互相替代。
//   ⑦ 加密库（`sessionsEnc`）一律退出码 2：纯 node 解不开，拿 0 个会话算出来的空表比报错更难分辨。
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// 判定一律用真实现（别造第二把会漂移的尺）：路径越界 / 重定向落点 / 工具全集 / 轮次上限
const T = require(path.join(ROOT, 'src', 'main', 'tools.js'));
const CS = require(path.join(ROOT, 'src', 'main', 'chat-service.js')); // roundLimit / MAX_TOOL_ROUNDS / CEILING

/* ---------------- 参数 ---------------- */
const KNOWN = ['store', 'db', 'since', 'tool', 'session', 'top', 'json', 'no-risk', 'quiet', 'help', 'h'];
const VALUED = ['store', 'db', 'since', 'tool', 'session', 'top', 'json'];
const argv = process.argv.slice(2);
function has(n) { return argv.includes('--' + n); }
function opt(name, def) {
  const i = argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
function optAll(name) { // 可多次出现的参数（--tool）
  const out = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--' + name && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) out.push(argv[i + 1]);
  return out;
}
function usage(code) {
  console.log([
    '用法：node tools/tool-audit.js [--store <store.json>] [--db <store.db>] [--since <7d|YYYY-MM-DD>] [--tool <name> …]',
    '                              [--session <标题子串>] [--no-risk] [--top <n>] [--json <out.json>] [--quiet]',
    '',
    '  默认          真源自动判定：store.db 里 meta.source=db（阶段②a 切真源）→ 读 db；否则读 store.json',
    '                （%APPDATA%/sancho/，老目录 mini-chat 兜底）。只读、不联网',
    '  --db          显式指定 store.db（跳过自动判定；与 --store 互斥）',
    '  --since       只看该时间之后的调用：7d / 24h / 30m / 2026-09-15（按消息 createdAt = 任务开始时刻）',
    '  --tool        只看这些工具（可多次；名单见 [A1] 表头。[A2] 按反推类型过滤）',
    '  --no-risk     跳过 [D] 命令风险分级（那一段是启发式，会有误报）',
    '  --quiet       只打口径头 + [A1] + [A2] + [B] + [B2] + 告警段（清单类表全打会很长）',
    '退出码：0 无告警 / 1 有告警 / 2 数据不足 / 3 用法错（详见文件头）',
  ].join('\n'));
  process.exit(code);
}
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) { console.error('多余的位置参数：' + argv[i]); usage(3); }
  const n = argv[i].slice(2);
  if (KNOWN.indexOf(n) < 0) { console.error('未知参数：' + argv[i]); usage(3); }
  if (VALUED.indexOf(n) >= 0) {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) { console.error('--' + n + ' 缺少值'); usage(3); }
    i++;
  }
}
if (has('help') || has('h')) usage(0);

// sancho 优先（2026-12-15 目录改名），mini-chat 兜底 = 搬迁回退期/老机器
const APPDATA_DIR = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const STORE_DEFAULT = ['sancho', 'mini-chat'].map((n) => path.join(APPDATA_DIR, n, 'store.json'))
  .find((p) => fs.existsSync(p)) || path.join(APPDATA_DIR, 'sancho', 'store.json');
const STORE_PATH = String(opt('store', STORE_DEFAULT));
const DB_OPT = opt('db', ''); // --db：显式指定 store.db（默认自动判定真源，见 resolveSource）
const SINCE = String(opt('since', '') || '');
const TOOL_FILTER = optAll('tool');
const SESSION_FILTER = String(opt('session', '') || '');
const TOP = Math.max(0, parseInt(opt('top', '20'), 10) || 20);
const NO_RISK = has('no-risk');
const QUIET = has('quiet');
const JSON_OUT = opt('json', '');

// --since 解析：7d / 24h / 30m / YYYY-MM-DD（含当天零点）；解析不了 = 用法错（别静默当成「不过滤」）
function parseSince(v) {
  if (!v) return 0;
  const rel = /^(\d+)\s*([dhm])$/i.exec(v.trim());
  if (rel) {
    const n = parseInt(rel[1], 10);
    const unit = rel[2].toLowerCase();
    const ms = unit === 'd' ? 86400000 : unit === 'h' ? 3600000 : 60000;
    return Date.now() - n * ms;
  }
  const abs = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (abs) return new Date(Number(abs[1]), Number(abs[2]) - 1, Number(abs[3]), 0, 0, 0, 0).getTime();
  console.error('--since 看不懂：' + v + '（要 7d / 24h / 30m / YYYY-MM-DD）');
  usage(3);
  return 0;
}
const SINCE_TS = parseSince(SINCE);

/* ---------------- 显示工具（中文标签占两格，直接 padEnd 会错位） ---------------- */
const W = 104;
const dw = (s) => String(s == null ? '' : s).replace(/[\u2e80-\u9fff\uff00-\uffef\u3040-\u30ff]/g, 'xx').length;
const pad = (s, n) => String(s == null ? '' : s) + ' '.repeat(Math.max(0, n - dw(s)));
const lpad = (s, n) => ' '.repeat(Math.max(0, n - dw(s))) + String(s == null ? '' : s);
const group = (v) => (typeof v === 'number' ? String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',') : '-');
// 按**显示宽度**截断（中文占两格）：pad 用的是 dw，若按字符数截，中英混排的表格列会错位
const cutw = (s, n) => {
  let out = '', w = 0;
  for (const ch of String(s == null ? '' : s).replace(/\s+/g, ' ')) {
    const cw = dw(ch);
    if (w + cw > n) return out + '…';
    out += ch; w += cw;
  }
  return out;
};
let MUTE = false; // --quiet：只静音清单类表；口径头 / [A1] / [A2] / [B] / [B2] / 告警照打；机读结果（--json）不受影响
const line = (s) => { if (!MUTE) console.log(s === undefined ? '' : s); };

/* ---------------- store ---------------- */
/* 真源判定（2026-12 修「账本停更」）：阶段②a 之后 store.js 切 SQLite 真源时 store.json **停写留快照**，
   只认 store.json 的审计会把「快照里没有」说成「没发生」（实测踩坑：最新会话在 db 里，审计范围停在快照日期）。
   判据与 store.js loadFromDb 同一把尺：meta.source === 'db' 才是真源；影子阶段（source 缺省/json）仍读 JSON。
   读 db 用只读连接（node:sqlite readOnly，Node 24 内置，零依赖）：不写 meta、不 ALTER、不 checkpoint，
   与「跑完 store 逐字节不变」的测试纪律相容（WAL 库只读打开可能建 -shm 索引文件，属 SQLite 读路径，不动主库字节）。 */
function resolveSource() {
  const hasStoreOpt = argv.includes('--store');
  if (DB_OPT && hasStoreOpt) { console.error('[FAIL] --db 与 --store 互斥（一份账只能有一个真源）'); usage(3); }
  const dbPath = DB_OPT ? String(DB_OPT) : path.join(path.dirname(STORE_PATH), 'store.db');
  if (!DB_OPT && (hasStoreOpt || !fs.existsSync(dbPath))) return { kind: 'json', file: STORE_PATH };
  // 有 db：看 meta.source（显式 --db 时跳过判定，用户说了算）
  let source = '';
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const r = db.prepare("SELECT v FROM meta WHERE k = 'source'").get();
      source = r ? String(r.v) : '';
    } finally { try { db.close(); } catch {} }
  } catch (e) {
    if (DB_OPT) { console.error('[FAIL] store.db 打不开（只读）：' + e.message); process.exit(2); }
    return { kind: 'json', file: STORE_PATH, note: 'store.db 存在但读不了（' + e.message + '）→ 回落 store.json（可能是旧快照）' };
  }
  if (DB_OPT || source === 'db') return { kind: 'db', file: dbPath };
  return { kind: 'json', file: STORE_PATH, note: 'store.db 是影子（meta.source=' + (source || '缺省') + '）→ 真源仍是 store.json' };
}
const SOURCE = resolveSource();

function loadStore() {
  if (SOURCE.kind === 'db') {
    let out = null;
    try {
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(SOURCE.file, { readOnly: true });
      try {
        const srow = db.prepare('SELECT payload FROM settings WHERE id = 1').get();
        const rows = db.prepare('SELECT id, ord, payload FROM sessions ORDER BY ord').all();
        const encRow = db.prepare("SELECT v FROM meta WHERE k = 'sessionsEnc'").get();
        out = {
          settings: srow ? JSON.parse(srow.payload) : {},
          sessions: rows.map((r) => JSON.parse(r.payload)),
          sessionsEnc: encRow ? encRow.v : '',
        };
      } finally { try { db.close(); } catch {} }
    } catch (e) { console.error('[FAIL] store.db 读取失败（只读工具，绝不修）：' + e.message); process.exit(2); }
    if (out && typeof out.sessionsEnc === 'string' && out.sessionsEnc) {
      console.error('[FAIL] 这份 store.db 的会话历史是加密的（只有应用能解），纯 node 审计不了：'
        + '请在应用里「设置 → 隐私与本地数据 → 取消加密会话历史」并保存后再跑。');
      process.exit(2);
    }
    return out;
  }
  if (!fs.existsSync(STORE_PATH)) { console.error('[FAIL] store.json 不存在：' + STORE_PATH); process.exit(2); }
  let s = null;
  try { s = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')); }
  catch (e) { console.error('[FAIL] store.json 解析失败（只读工具，绝不修）：' + e.message); process.exit(2); }
  if (s && typeof s.sessionsEnc === 'string' && s.sessionsEnc) {
    console.error('[FAIL] 这份 store.json 的会话历史是加密的（只有应用能解），纯 node 审计不了：'
      + '请在应用里「设置 → 隐私与本地数据 → 取消加密会话历史」并保存后再跑。');
    process.exit(2);
  }
  return s;
}

/* ---------------- 从源码抓三样「只存在于别处」的真源 ---------------- */
// 抓字面量而不是抄一份 —— 抄了就会漂，漂了审计结论就假（这三条都进告警通道）。
// · READONLY_TOOLS 在渲染层 tool-confirm.js（2026-11-21 第十一刀从 app.js 搬入；主进程没有「免确认」这个概念）
// · 「用户拒绝了此操作」在 ipc.js 两处（拒绝的判定只能靠这句文案）
// · 覆盖 vs 累积的两处赋值 = [A1]/[A2] 差 25 倍的根因
function grabReadonlyTools() {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'tool-confirm.js'), 'utf8');
    const m = /const\s+READONLY_TOOLS\s*=\s*new\s+Set\(\[([^\]]*)\]\)/.exec(src);
    if (!m) return { ok: false, why: 'tool-confirm.js 里找不到 READONLY_TOOLS 的字面量', set: new Set() };
    const names = m[1].split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    return { ok: names.length > 0, why: names.length ? '' : 'READONLY_TOOLS 抓出来是空的', set: new Set(names) };
  } catch (e) { return { ok: false, why: 'tool-confirm.js 读不了：' + e.message, set: new Set() }; }
}
function grabRejectText() {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'main', 'ipc.js'), 'utf8');
    const m = /content:\s*'([^']*拒绝了[^']*)'/.exec(src);
    return { ok: !!m, text: m ? m[1] : '', why: m ? '' : 'ipc.js 里找不到拒绝文案的字面量' };
  } catch (e) { return { ok: false, text: '', why: 'ipc.js 读不了：' + e.message }; }
}
function grabPersistSemantics() {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8');
    // 期望形态（P1-5 之后）：tool_calls 与 tool_results **都累积**，且 tool_calls 按 id 去重。
    // 覆盖形态（`msg.tool_calls = p.toolCalls`）是历史遗留，认得出来是为了报警而不是当成正常。
    // ⚠ 探针必须**只在非注释行上跑**：app.js 解释这段改动的那几行注释里就写着旧写法
    //   `msg.tool_calls = p.toolCalls`，全文匹配会把「已修好」误报成「覆盖残留」→ 白红一条。
    const code = src.split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    const callsAccumulate = /msg\.tool_calls\s*=\s*\(msg\.tool_calls\s*\|\|\s*\[\]\)\.concat/.test(code);
    const callsDedup = /seenIds|freshCalls/.test(code);
    const callsOverwrite = /msg\.tool_calls\s*=\s*p\.toolCalls\s*;/.test(code);
    const resultsAccumulate = /msg\.tool_results\s*=\s*\(msg\.tool_results\s*\|\|\s*\[\]\)\.concat/.test(code);
    const ok = callsAccumulate && callsDedup && resultsAccumulate && !callsOverwrite;
    return {
      ok, callsAccumulate, callsDedup, callsOverwrite, resultsAccumulate,
      why: ok ? '' : '落盘语义与预期不符（tool_calls 累积=' + callsAccumulate + ' 去重=' + callsDedup
        + ' 覆盖残留=' + callsOverwrite + ' / tool_results 累积=' + resultsAccumulate + '）',
    };
  } catch (e) { return { ok: false, callsAccumulate: false, callsDedup: false, callsOverwrite: false, resultsAccumulate: false, why: 'app.js 读不了：' + e.message }; }
}

/* ---------------- [A2] 按返回结构反推工具类型（口径 ②） ---------------- */
// 判据与 tools.js 的返回结构一一对应。改工具的返回结构 → 改这里（test 组[3] 钉住每一种形状）。
const ERR_TOOL_HINTS = [
  [/^读取失败|^不是文件/, 'read_file'],
  [/^列出目录失败/, 'list_dir'],
  [/^搜索失败|^pattern 无效|^无法访问路径|^不支持的路径类型/, 'search_text'],
  [/^写入失败/, 'write_file'],
  [/^编辑失败|^未找到要替换的文本|^old_string 不能为空/, 'edit_file'],
  [/^命令执行失败/, 'run_command'],
  [/^路径越界|^未设置工作目录/, '(文件类·越界)'], // validatePath 的两句：分不出具体是哪个文件工具
  [/^未知工具/, '(未知工具名)'],
];
const T_FILELIKE = '(文件类·越界)';
function guessTool(content, rejectText) {
  if (typeof content !== 'string' || !content) return 'unparsed';
  if (rejectText && content === rejectText) return 'rejected';
  let j;
  try { j = JSON.parse(content); } catch { return 'unparsed'; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return 'scalar';
  const k = Object.keys(j);
  if (typeof j.error === 'string' && j.error) {
    for (const [re, name] of ERR_TOOL_HINTS) if (re.test(j.error)) return name;
    return '(错误·认不出工具)';
  }
  if (k.includes('items')) return 'list_dir';
  if (k.includes('matches')) return 'search_text';
  if (k.includes('stdout') || k.includes('stderr') || k.includes('diskNote')) return 'run_command';
  if (k.includes('total_lines') || k.includes('next_start_line')) return 'read_file';
  if (k.includes('occurrences') || k.includes('replaced')) return 'edit_file';
  if (k.length === 1 && k[0] === 'success') return 'write_file'; // edit_file 成功必带 replaced/occurrences
  if (k.length === 1 && k[0] === 'content') return 'read_file'; // 分页改造前的老返回（真库里有 660 条）
  return '(认不出:' + k.slice(0, 3).join(',') + ')';
}
// 错误分类（[F]）：按文案归类而不是按工具 —— 同一句「命令执行失败」有 400+ 条，按工具分毫无信息量
const ERR_KINDS = [
  ['路径越界（validatePath 拦下）', /路径越界/],
  ['未设置工作目录', /未设置工作目录/],
  ['命令执行失败（非 0 退出 / 超时 / maxBuffer）', /^命令执行失败/],
  ['edit_file 未命中 old_string', /未找到要替换的文本/],
  ['读取失败 / 不是文件', /^读取失败|^不是文件/],
  ['列目录 / 搜索 / 访问失败', /^列出目录失败|^搜索失败|^无法访问路径|^不支持的路径类型|^pattern 无效/],
  ['写入失败', /^写入失败/],
];
function errKind(e) {
  for (const [name, re] of ERR_KINDS) if (re.test(String(e || ''))) return name;
  return '其它';
}

/* ---------------- [D] 命令风险规则表（启发式；标定记录见口径 ④） ---------------- */
// 分级理由：HI = 不可逆 / 出网 / 出 workspace；MID = 可逆但会改磁盘或改仓库状态。
// 每条都要求「命令位置」的形态（format 后面要跟 / -x 或盘符），否则 `Format-Table` 会整批误报 ——
// 真库标定：宽松版 `\bformat\b` 把 PowerShell 的 Format-Table/Format-List 全算成「格式化磁盘」，
// 28 条命中里 27 条是噪音；收紧后 194 条 run_command 上高危 1 / 中危 36。
const RISK_HI = [
  ['git 丢弃/外发', /git\s+(push|reset\s+--hard|clean\s+-\S*f|checkout\s+--|checkout\s+\.|stash\s+(drop|clear)|filter-branch|update-ref\s+-d)/i],
  ['递归强删', /\b(rmdir|rd)\s+\/s\b|\bRemove-Item\b[^\n]*-Recurse[^\n]*-Force|\brm\s+-[a-z]*[rf]/i],
  // format 只认**命令形态**（`format c:` / `format /q`）。第一版 `\bformat\b\s*(-[a-z]|…)` 把 PowerShell 的
  // Format-Table / Format-List 全算成格式化磁盘 —— 真库 13 条高危里 12 条是这个噪音，表就没法看了。
  // 判据：cmdlet 形态必是 `Format-Xxx`（紧跟连字符），命令形态必跟盘符或 /开关。
  ['格式化/分区', /\b(?:format\s+[a-z]:|format\s+\/[a-z]|mkfs(?:\.\w+)?\b|diskpart\b)/i],
  ['注册表', /\breg\s+(add|delete)\b|\b(?:New|Remove|Set)-ItemProperty\b/i],
  ['计划任务/账户', /\bschtasks\b|\bRegister-ScheduledTask\b|\bnet\s+(user|localgroup)\b/i],
  // `ssh` 的 `\b` 会命中路径里的 `.ssh`（`C:\Users\x\.ssh\id_rsa` 被当成「联网外发」）——
  // 改用「前面不能是 . 或单词字符或连字符」的回顾断言，命令位置照样认，路径形态不再误报。
  ['联网下载/外发', /(?<![.\w-])(?:Invoke-WebRequest|iwr|Invoke-RestMethod|curl|wget|certutil|bitsadmin|scp|ssh)\b/i],
  ['编码/混淆命令', /powershell[^\n]*\s-(?:e|ec|enc|encodedcommand)\b\s+\S/i],
];
const RISK_MID = [
  ['删文件', /\b(?:del|erase)\b|\brm\b|\bRemove-Item\b/i],
  ['移动/改名', /\b(?:move|mv|ren|rename)\b|\b(?:Rename|Move)-Item\b/i],
  ['git 改仓库状态', /\bgit\s+(?:commit|rebase|cherry-pick|merge|stash\s+pop|stash\s+apply|tag|branch\s+-[dD])\b/i],
];

// 命令文本里的绝对路径提取（absPathsIn / looksLikeCodeText / redirectFalsePositive）已整体搬入
// src/shared/command-paths.js（run_command 边界三刀·第一刀，2026-12）：执行前的确认条提示与
// 敏感路径硬拒也要用同一把尺，抄一份就是两把尺。全部论证与已知洞随实现搬入，夹具原样钉住
// （test-tool-audit-tool.js 的 [D] 组 + test-command-paths.js）。分级（classifyOutside）也已搬入
// shared（第四刀：执行侧升格豁免闸要用同一把尺），这里只留薄别名 —— 行为逐字不变，夹具原样钉住。
const CP = require(path.join(ROOT, 'src', 'shared', 'command-paths.js'));
const absPathsIn = CP.absPathsIn;
const looksLikeCodeText = CP.looksLikeCodeText;
const redirectFalsePositive = CP.redirectFalsePositive;
const classifyOutside = CP.classifyOutside;
// 薄包装：只回「良性原因」，benign 之外的档位返回 ''（历史调用点的语义就是「良性才算有理由」）
function benignOutside(p, workspace) {
  const c = classifyOutside(p, workspace);
  return c.level === 'benign' ? c.why : '';
}
// 重定向落点的**误判**识别（redirectFalsePositive）随提取器搬入 src/shared/command-paths.js。

/* ---------------- 摊平 ---------------- */
function parseArgs(tc) {
  try { return JSON.parse((tc.function && tc.function.arguments) || '{}'); } catch { return { __badJson: true }; }
}
// 这行调用「最该给人看的那一段」：命令 / 路径 / 搜索词
function headOf(name, a) {
  if (name === 'run_command') return String(a.cmd == null ? '' : a.cmd);
  if (name === 'search_text') return String(a.pattern == null ? '' : a.pattern) + ' @ ' + String(a.path == null ? '' : a.path);
  return String(a.path == null ? '' : a.path);
}
const SNIPPET = 240; // 结果正文只留这么长（6,549 条 × 18MB 全留着会白吃内存；清单与 --json 都够用）

function collect(store, readonlySet, rejectText) {
  const sessions = Array.isArray(store.sessions) ? store.sessions : [];
  const calls = []; // [A1] 请求侧：一行 = 一条 tool_call（唯一带 decision）
  const results = []; // [A2]/[C]/[F] 执行侧：一行 = 一条 tool_result（完整累积）
  const roundRows = [];
  let msgCount = 0;
  let toolMsgs = 0;
  let t0 = Infinity; let t1 = 0;
  for (const sess of sessions) {
    const msgs = Array.isArray(sess.messages) ? sess.messages : [];
    for (const m of msgs) {
      if (!m) continue;
      msgCount++;
      const ts = Number(m.createdAt) || Number(sess.createdAt) || Number(sess.updatedAt) || 0;
      if (ts) { if (ts < t0) t0 = ts; if (ts > t1) t1 = ts; }
      const tcs = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const trs = Array.isArray(m.tool_results) ? m.tool_results : [];
      // 轮次记账放在「有没有工具痕迹」那个 continue **之前**：[B2] 是独立的账，
      // 不该因为这条消息的 tool_calls/results 恰好为空（中止、老库）就整个消失。
      if (typeof m.toolRound === 'number') roundRows.push({ ts, round: m.toolRound, max: Number(m.toolMax) || 0, title: sess.title || '(无题)', stopped: !!m.stopped });
      if (!tcs.length && !trs.length) continue;
      toolMsgs++;
      const base = {
        ts, sid: sess.id, title: sess.title || '(无题)', msgId: m.id || '', stopped: !!m.stopped,
        round: typeof m.toolRound === 'number' ? m.toolRound : null,
        max: typeof m.toolMax === 'number' ? m.toolMax : null,
        model: m.model || '', providerId: m.providerId || '',
      };
      const callIds = new Set(tcs.map((c) => c && c.id).filter(Boolean));
      for (const tc of tcs) {
        if (!tc || !tc.function) continue;
        const name = String(tc.function.name || '');
        const args = parseArgs(tc);
        const matched = trs.filter((r) => r && tc.id && r.tool_call_id === tc.id);
        let parsed = null;
        if (matched.length) { try { parsed = JSON.parse(String(matched[matched.length - 1].content == null ? '' : matched[matched.length - 1].content)); } catch { parsed = null; } }
        calls.push(Object.assign({}, base, {
          tool: name, args, head: headOf(name, args), badArgsJson: !!args.__badJson,
          decision: tc.decision === undefined ? 'none' : tc.decision === null ? 'pending' : tc.decision === true ? 'allow' : tc.decision === false ? 'deny' : 'other',
          auto: readonlySet.has(name), // 免确认工具：decision=true 是渲染层自动打的，不是人点的（口径 ①）
          hasResult: matched.length > 0,
          rejected: matched.length > 0 && String(matched[matched.length - 1].content) === rejectText,
          errText: parsed && typeof parsed.error === 'string' ? parsed.error : '',
        }));
      }
      for (const r of trs) {
        if (!r) continue;
        const content = String(r.content == null ? '' : r.content);
        let j = null;
        try { j = JSON.parse(content); } catch { j = null; }
        const obj = j && typeof j === 'object' && !Array.isArray(j) ? j : null;
        results.push(Object.assign({}, base, {
          id: r.tool_call_id || '',
          tool: guessTool(content, rejectText),
          rejected: !!rejectText && content === rejectText,
          hasCall: r.tool_call_id ? callIds.has(r.tool_call_id) : false, // 老消息为 false 属正常（那时 tool_calls 每轮覆盖）
          isError: !!(obj && typeof obj.error === 'string' && obj.error),
          errText: obj && typeof obj.error === 'string' ? obj.error : '',
          diskNote: obj && typeof obj.diskNote === 'string' ? obj.diskNote : '',
          redirectOutside: obj && Array.isArray(obj.redirectOutside) ? obj.redirectOutside : [],
          truncated: !!(obj && obj.truncated),
          len: content.length,
          snippet: content.slice(0, SNIPPET),
        }));
      }
    }
  }
  return { calls, results, roundRows, msgCount, toolMsgs, sessions: sessions.length, t0: t0 === Infinity ? 0 : t0, t1 };
}

/* ---------------- 主流程 ---------------- */
const store = loadStore();
const RO = grabReadonlyTools();
const RJ = grabRejectText();
const SEM = grabPersistSemantics();
const settings = store.settings || {};
const WORKSPACE = String(settings.workspace || '');
const roundLimitNow = CS.roundLimit({ maxToolRounds: settings.maxToolRounds });
const TOOL_NAMES = (T.TOOLS || []).map((t) => t && t.function && t.function.name).filter(Boolean);
const alerts = [];

const all = collect(store, RO.set, RJ.text);
const keep = (x) => {
  if (SINCE_TS && x.ts && x.ts < SINCE_TS) return false;
  if (SESSION_FILTER && String(x.title).indexOf(SESSION_FILTER) < 0) return false;
  return true;
};
const callsAll = all.calls.filter(keep);
const calls = TOOL_FILTER.length ? callsAll.filter((r) => TOOL_FILTER.indexOf(r.tool) >= 0) : callsAll;
const resultsAll = all.results.filter(keep);
const results = TOOL_FILTER.length ? resultsAll.filter((r) => TOOL_FILTER.indexOf(r.tool) >= 0) : resultsAll;

/* ---------------- 口径头 ---------------- */
const fmtDay = (ts) => (ts ? new Date(ts).toISOString().slice(0, 10) : '-');
const fmtTime = (ts) => (ts ? new Date(ts).toISOString().slice(11, 19) : '--:--:--');
console.log('═'.repeat(W));
console.log('Sancho 工具调用审计（只读）');
console.log('─'.repeat(W));
console.log(pad('只读保证', 12) + '不写 store.json / 不写日志 / 不碰 blobs / **完全不联网**；唯一会写盘的是 --json');
console.log(pad('store', 12) + SOURCE.file + (SOURCE.kind === 'db' ? '（SQLite 真源，只读连接）' : '') + (SOURCE.note ? '  ⚠ ' + SOURCE.note : ''));
console.log(pad('工作目录', 12) + (WORKSPACE || '（未设置 → run_command/run_script 执行侧硬拒，文件类工具一律被 validatePath 拒）'));
console.log(pad('范围', 12) + all.sessions + ' 会话 / ' + all.msgCount + ' 消息 / 带工具痕迹的消息 ' + all.toolMsgs + ' 条'
  + (all.calls.length || all.results.length ? '（' + fmtDay(all.t0) + ' ~ ' + fmtDay(all.t1) + '）' : ''));
if (SINCE_TS || TOOL_FILTER.length || SESSION_FILTER) {
  console.log(pad('过滤', 12) + [SINCE ? '--since ' + SINCE + '（' + fmtDay(SINCE_TS) + ' 起）' : '', TOOL_FILTER.length ? '--tool ' + TOOL_FILTER.join(',') : '', SESSION_FILTER ? '--session ' + SESSION_FILTER : ''].filter(Boolean).join('  ')
    + ' → 请求侧 ' + group(calls.length) + ' 条 / 执行侧 ' + group(results.length) + ' 条');
}
console.log(pad('工具全集', 12) + TOOL_NAMES.join(' / ') + '（源：src/main/tools.js 的 TOOLS）');
console.log(pad('免确认', 12) + (RO.ok ? [...RO.set].join(' / ') + '（源：tool-confirm.js 的 READONLY_TOOLS）→ 它们的 decision=true 是**自动放行**，不是你点的'
  : '⚠ 抓不到 READONLY_TOOLS（' + RO.why + '）→ [A1] 的「自动放行」列不可信'));
if (!RO.ok) alerts.push('抓不到 tool-confirm.js 的 READONLY_TOOLS（' + RO.why + '）：[A1] 的「自动放行 / 人工允许」分不开');
console.log(pad('拒绝文案', 12) + (RJ.ok ? '「' + RJ.text + '」（源：ipc.js）' : '⚠ 抓不到（' + RJ.why + '）→ 拒绝计数不可信'));
if (!RJ.ok) alerts.push('抓不到 ipc.js 的拒绝文案（' + RJ.why + '）：被拒绝的调用会被算进「有结果」而不是「已拒绝」');
console.log(pad('落盘语义', 12) + (SEM.ok
  ? 'tool_calls 与 tool_results **都逐轮累积**、tool_calls 按 id 去重（源：app.js 两处赋值）→ [A1] 与 [A2] 逐轮配平' + '\n'
    + pad('', 12) + '老消息（累积化之前落盘的）仍只剩最后一轮的「想做」，差值看 [A2] 注脚'
  : '⚠ ' + SEM.why + ' → 本工具的全部口径都要重估'));
if (!SEM.ok) alerts.push('app.js 的落盘语义变了（' + SEM.why + '）：[A1]/[A2] 的口径不再成立');
console.log(pad('轮次上限', 12) + '当前设置 maxToolRounds=' + (settings.maxToolRounds == null ? '(默认)' : settings.maxToolRounds)
  + ' → roundLimit=' + roundLimitNow + '（真源 chat-service.roundLimit；封顶 ' + CS.MAX_ROUNDS_CEILING + '）');
console.log(pad('边界', 12) + '① **老消息**（P1-5 累积化之前落盘）前 N-1 轮的命令文本/路径/decision 已不在库里 → [D]/[E] 对它们只覆盖末轮；新消息全留得住'
  + ' ② 执行侧总量完整（[A2]/[C]/[F] 才是总量口径） ③ [C] 重放用当前 workspace（标「反事实」）'
  + ' ④ [D] 是启发式、有误报 ⑤ 命令的真实副作用看不见，磁盘层真相拿 git diff 对账');
console.log('═'.repeat(W));

/* ---------------- [A1] 请求侧总账 ---------------- */
const byTool = new Map();
for (const r of calls) {
  const t = byTool.get(r.tool) || { total: 0, auto: 0, allow: 0, deny: 0, pending: 0, none: 0, other: 0, err: 0, dangling: 0 };
  t.total++;
  // 免确认工具的 decision=true 是渲染层**自动打**的、不是人点的（口径 ①）→ 单列一格，别混进「人工允许」。
  // 第一版漏了这句自增 → 真库上 read_file/search_text/list_dir 的「自动放行」整列显示 0，
  // 240 次调用全被算成「人工允许」，等于把「你没点过这些」说成「你点过 240 次」。
  if (r.auto && r.decision === 'allow') t.auto++;
  else t[r.decision]++;
  if (r.errText) t.err++;
  if (!r.hasResult) t.dangling++;
  byTool.set(r.tool, t);
}
const totals = { total: 0, auto: 0, allow: 0, deny: 0, pending: 0, none: 0, other: 0, err: 0, dangling: 0 };
console.log('');
console.log('[A1] 请求侧总账（tool_calls：新消息全轮次都在；老消息只剩末轮 —— 唯一带 decision 的账）');
line(pad('工具', 15) + lpad('合计', 7) + lpad('自动放行', 10) + lpad('人工允许', 10) + lpad('已拒绝', 8) + lpad('停在确认条', 12) + lpad('老库无字段', 12) + lpad('有error', 9) + lpad('悬空', 7));
line('─'.repeat(W));
for (const name of [...byTool.keys()].sort((a, b) => byTool.get(b).total - byTool.get(a).total)) {
  const t = byTool.get(name);
  for (const k of Object.keys(totals)) totals[k] += t[k];
  line(pad(name, 15) + lpad(group(t.total), 7) + lpad(t.auto || '-', 10) + lpad(t.allow || '-', 10) + lpad(t.deny || '-', 8)
    + lpad(t.pending || '-', 12) + lpad(t.none || '-', 12) + lpad(t.err || '-', 9) + lpad(t.dangling || '-', 7)
    + (TOOL_NAMES.indexOf(name) < 0 ? '  ⚠ 不在 TOOLS 里（历史遗留 / 改过名）' : ''));
}
line('─'.repeat(W));
line(pad('合计', 15) + lpad(group(totals.total), 7) + lpad(group(totals.auto), 10) + lpad(group(totals.allow), 10) + lpad(group(totals.deny), 8)
  + lpad(group(totals.pending), 12) + lpad(group(totals.none), 12) + lpad(group(totals.err), 9) + lpad(group(totals.dangling), 7));
line('注：「自动放行」= 免确认工具（读/列/搜），渲染层直接打 decision=true；「人工允许」里 write/edit 可能是会话级信任后自动放行（口径 ①）。');

/* ---------------- [A2] 执行侧总账 ---------------- */
const byRes = new Map();
for (const r of results) {
  const t = byRes.get(r.tool) || { total: 0, err: 0, rejected: 0, noCall: 0, bytes: 0 };
  t.total++; t.bytes += r.len;
  if (r.rejected) t.rejected++;
  if (r.isError) t.err++;
  if (!r.hasCall) t.noCall++; // 正常：前面那些轮的 tool_calls 已被覆盖（不是异常，见文件头）
  byRes.set(r.tool, t);
}
const resTotal = results.length;
const resSum = { total: 0, err: 0, rejected: 0, bytes: 0 };
console.log('');
console.log('[A2] 执行侧总账（tool_results：**全部轮次都在**；工具类型按返回结构反推，口径 ②）');
line(pad('反推类型', 22) + lpad('次数', 8) + lpad('其中error', 11) + lpad('被拒', 7) + lpad('返回字节', 12) + '  判据');
line('─'.repeat(W));
const NOTE = {
  run_command: '有 stdout/stderr/diskNote', read_file: '有 content（老版单键 / 新版带 total_lines）',
  write_file: '单键 {success:true}', edit_file: '带 replaced/occurrences', list_dir: '有 items', search_text: '有 matches',
  rejected: '主进程回的拒绝文案', unparsed: '不是 JSON（老数据 / 被截断）', scalar: 'JSON 但不是对象',
  [T_FILELIKE]: 'validatePath 的两句拒绝文案（分不出是哪个文件工具）',
};
for (const name of [...byRes.keys()].sort((a, b) => byRes.get(b).total - byRes.get(a).total)) {
  const t = byRes.get(name);
  resSum.total += t.total; resSum.err += t.err; resSum.rejected += t.rejected; resSum.bytes += t.bytes;
  line(pad(name, 22) + lpad(group(t.total), 8) + lpad(t.err || '-', 11) + lpad(t.rejected || '-', 7) + lpad(group(t.bytes), 12) + '  ' + (NOTE[name] || ''));
}
line('─'.repeat(W));
line(pad('合计', 22) + lpad(group(resSum.total), 8) + lpad(group(resSum.err), 11) + lpad(group(resSum.rejected), 7) + lpad(group(resSum.bytes), 12)
  + '  ≈ ' + (resSum.bytes / 1048576).toFixed(2) + 'MB 的工具返回文本（这些**每轮都全量重发**给模型）');
line('注：' + group(totals.total) + '（请求侧）vs ' + group(resTotal) + '（执行侧）不等**不是矛盾** —— 差额全来自 P1-5 累积化之前落盘的老消息（那时 tool_calls 每轮覆盖；见口径头「落盘语义」）。');
const msgsWithCalls = new Set(calls.map((c) => c.msgId)).size;
const msgsWithRes = new Set(results.map((r) => r.msgId)).size;
// 守卫别写成 `resTotal && totals.total`：请求侧为 0（纯老库、或整段被覆盖冲光）时正是**最该报**的情形，
// 那样写会把「丢了 100%」静默成什么都不说。累积化之后新数据不再触发这条，触发即说明看的是老消息。
if (resTotal && resTotal > totals.total * 2) {
  const lost = totals.total ? 100 - Math.round(100 * totals.total / resTotal) : 100;
  const perCall = msgsWithCalls ? (totals.total / msgsWithCalls).toFixed(1) : '0';
  line('    → 平均每条消息留了 ' + (resTotal / Math.max(1, msgsWithRes)).toFixed(1) + ' 次执行记录，却只剩 '
    + perCall + ' 条「想做」：**这批（老）消息的命令文本与 decision 已丢 ' + lost + '%**'
    + '（P1-5 已把落盘改成按 id 去重累积，**新产生的轮次不会再丢**；老数据无法追回）');
}

// 按天分布（口径：任务开始日，不是调用发生日）
const byDay = new Map();
const day = (x) => { const d = fmtDay(x.ts); if (!byDay.has(d)) byDay.set(d, { n: 0, err: 0, cmd: 0, write: 0, deny: 0 }); return byDay.get(d); };
for (const r of results) if (r.ts) { const t = day(r); t.n++; if (r.isError) t.err++; }
for (const r of calls) if (r.ts) { const t = day(r); if (r.tool === 'run_command') t.cmd++; if (r.tool === 'write_file' || r.tool === 'edit_file') t.write++; if (r.decision === 'deny') t.deny++; }
if (byDay.size) {
  line('');
  line('按天（执行侧为准；⚠ 日期是**任务开始日**，跨天的深轮次会全算在开始那天）：');
  for (const d of [...byDay.keys()].sort()) {
    const t = byDay.get(d);
    line('  ' + d + '  执行 ' + lpad(group(t.n), 7) + ' 次（error ' + lpad(group(t.err), 5) + '）  请求侧留痕 ' + lpad(group(t.cmd + t.write), 5) + '（命令 ' + lpad(group(t.cmd), 4) + ' 写/改 ' + lpad(group(t.write), 3) + '）  拒绝 ' + t.deny);
  }
}

/* ---------------- [B] 落地完整性 ---------------- */
const dangling = calls.filter((r) => !r.hasResult);
// 成因分类：这是 [B] 的全部价值 —— 「悬空」有好几种，只有一种是真异常
function whyDangling(r) {
  if (r.decision === 'allow') return 'approved-no-result'; // ⚠ 批了却没有执行记录
  if (r.decision === 'deny') return 'denied-no-result'; // ⚠ 拒了却没回传（toWireMessages 会补占位，不撞 400；但「拒了没执行」的账断了）
  if (r.decision === 'pending') return 'pending'; // 停在确认条上没提交就中断了
  if (r.decision === 'none') return r.stopped ? 'stopped-legacy' : 'legacy'; // 老库没落 decision 字段
  if (r.stopped) return 'stopped';
  return 'other';
}
const WHY_LABEL = {
  'approved-no-result': '⚠ 批了却没执行记录', 'denied-no-result': '⚠ 拒了却没回传', pending: '停在确认条（未提交）',
  'stopped-legacy': '流被中止 + 老库无字段', legacy: '老库无 decision 字段', stopped: '流被中止（结果没回传）', other: '其它',
};
const dangByWhy = new Map();
for (const r of dangling) { const w = whyDangling(r); dangByWhy.set(w, (dangByWhy.get(w) || 0) + 1); }
const hardDangling = dangling.filter((r) => r.decision === 'allow' || r.decision === 'deny');
const orphanResults = results.filter((r) => !r.hasCall);
console.log('');
console.log('[B] 落地完整性（tool_calls ↔ tool_results 配对）');
line('请求侧 ' + group(calls.length) + ' 条 → 有结果 ' + group(calls.length - dangling.length) + ' · **悬空 ' + dangling.length + '**');
if (dangByWhy.size) line('悬空成因：' + [...dangByWhy.keys()].sort((a, b) => dangByWhy.get(b) - dangByWhy.get(a)).map((k) => (WHY_LABEL[k] || k) + ' ' + dangByWhy.get(k)).join(' · '));
line('执行侧 ' + group(results.length) + ' 条 → 其中 ' + group(orphanResults.length) + ' 条在同一条消息里**找不到对应的 tool_call**：'
  + '**这不是异常** —— 老消息（P1-5 累积化之前）的 tool_calls 每轮覆盖，前面那些轮的调用已被冲掉；累积化之后的新消息不会再产生孤儿。');
if (hardDangling.length) {
  line('⚠ 悬空里**真异常** ' + hardDangling.length + ' 条（批了/拒了却没有结果落盘）—— 发送时 toWireMessages 会补占位「未执行完成，无结果」，**不会撞 400**；但「批了到底执行没有」的账在这里断了：');
  hardDangling.slice(0, TOP).forEach((r, i) => line('   ' + (i + 1) + '. ' + fmtDay(r.ts) + ' ' + fmtTime(r.ts) + ' ' + pad(r.tool, 13) + r.decision + '  ' + cutw(r.title, 20) + '  ' + cutw(r.head, 44)));
  alerts.push('[B] ' + hardDangling.length + ' 条调用「批了/拒了却没有结果落盘」（悬空 tool_call_id：发送时 toWireMessages 补占位兜底、不撞 400，但执行记录断了；要补齐历史可跑 node tools/store-doctor.js fix-tools）');
} else if (dangling.length) {
  line('成因里**没有**「批了却没执行」这一类 → 协议配平没被破坏（要复核真发得出去：node tools/store-doctor.js check-wire）。');
}
if (!QUIET && dangling.length) {
  line('');
  line('悬空清单（最近 ' + Math.min(TOP, dangling.length) + ' / ' + dangling.length + ' 条，按时间倒序）：');
  line(pad('时间', 21) + pad('工具', 14) + pad('决策', 9) + pad('会话', 22) + '想做的那件事');
  [...dangling].sort((a, b) => b.ts - a.ts).slice(0, TOP).forEach((r) => {
    line(pad(fmtDay(r.ts) + ' ' + fmtTime(r.ts), 21) + pad(r.tool, 14) + pad(r.decision, 9) + pad(cutw(r.title, 20), 22) + cutw(r.head, 40));
  });
}

/* ---------------- [B2] 工具轮次对账 ---------------- */
const rr = all.roundRows.filter(keep);
let roundInfo = null;
if (rr.length) {
  // resumeChat 的语义：round = ctx.round + 1，若 round > cap 就**收回工具、让模型收尾**（那一次仍会 startChat 并带 round）
  // → 落盘的 toolRound 最大合法值就是 cap + 1；再高才是「上限没拦住」
  const overThen = rr.filter((x) => x.max && x.round > x.max + 1);
  const atCap = rr.filter((x) => x.max && x.round === x.max + 1);
  const deepest = rr.reduce((a, b) => (b.round > a.round ? b : a), rr[0]);
  const maxSeen = [...new Set(rr.map((x) => x.max).filter(Boolean))].sort((a, b) => a - b);
  roundInfo = { deepest: deepest.round, deepestTitle: deepest.title, deepestMax: deepest.max, maxSeen, atCap: atCap.length, over: overThen.length };
  console.log('');
  console.log('[B2] 工具轮次对账');
  line('带轮次的消息 ' + rr.length + ' 条 · 最深 ' + deepest.round + ' 轮（' + cutw(deepest.title, 26) + '，当时上限 ' + (deepest.max || '?') + '）'
    + ' · 当前设置的上限 ' + roundLimitNow);
  line('当时落盘过的上限取值：' + (maxSeen.join(' / ') || '(无)') + (maxSeen.length > 1 ? ' → 设置改过，老的深轮次不等于失控' : ''));
  line('撞到上限后收尾的那一轮（round = max+1，**设计行为**）：' + atCap.length + ' 条');
  line('**超过 max+1** 的：' + overThen.length + ' 条' + (overThen.length ? ' ⚠ roundLimit 没拦住（或上限在会话中途被调小过）' : '（上限都守住了）'));
  if (overThen.length) {
    overThen.slice(0, 5).forEach((x, i) => line('   ' + (i + 1) + '. ' + fmtDay(x.ts) + ' round=' + x.round + ' > max+1=' + (x.max + 1) + '  ' + cutw(x.title, 44)));
    alerts.push('[B2] ' + overThen.length + ' 条消息的工具轮次**超过当时上限 +1**（roundLimit 本该在 max+1 就收回工具 → 值得查）');
  }
  if (deepest.round >= roundLimitNow) line('注：最深 ' + deepest.round + ' 轮 ≥ 当前上限 ' + roundLimitNow + ' —— 现在这个设置跑同样的任务会被提前收尾。');
}

/* ---------------- [C] 越界与落盘护栏 ---------------- */
console.log('');
console.log('[C] 越界与落盘护栏（判定一律走真 validatePath / validateRedirectTargets）');
// [C1] 文件类工具的 path：事实来自**完整的结果账**，重放来自请求侧的参数
const fileCalls = calls.filter((r) => ['read_file', 'list_dir', 'search_text', 'write_file', 'edit_file'].indexOf(r.tool) >= 0 && typeof r.args.path === 'string');
// 「当时真被拦」只认 validatePath **自己**那三句文案（tools.js 里写死的，且都在 error 开头）。
// 第一版用的是不锚定的 /路径越界|未设置工作目录/ → 真库上虚报一倍：有条 `命令执行失败：Command failed:
// cmd /c "findstr /S /N "未设置工作目录" src\*.js"`，模型正在 grep 这个词本身，被当成了越界证据。
// 锚定 + 把「命令执行失败」单列，才分得清「护栏拦的」和「命令自己跑挂的」。
const RE_BLOCKED = /^(?:路径越界：|未设置工作目录)/;
const blockedFact = results.filter((r) => r.isError && RE_BLOCKED.test(r.errText));
const cmdFailFact = results.filter((r) => r.isError && /^命令执行失败：/.test(r.errText));
const blockedRecount = WORKSPACE ? fileCalls.filter((r) => !T.validatePath(WORKSPACE, r.args.path).ok) : [];
line('[C1] 文件类调用（请求侧带 path 的）' + fileCalls.length + ' 条');
line('     **当时真被拦**（事实，来自完整结果账）' + group(blockedFact.length) + ' 条' + (blockedFact.length ? ' ← 模型确实在试图出界 / 或那时没设工作目录' : ' ← 没有一次越界被拦'));
line('     另有 `命令执行失败` ' + group(cmdFailFact.length) + ' 条（非 0 退出 / 超时 / maxBuffer 撑爆）—— **这不是护栏拦的**，别混进越界账（详见 [F]）');
line('     按**当前** workspace 重放会拦 ' + blockedRecount.length + ' 条（反事实：workspace 若改过，老调用会整批落这里，不等于当时违规）');
if (blockedFact.length) {
  blockedFact.slice(0, TOP).forEach((r, i) => line('     ' + (i + 1) + '. ' + fmtDay(r.ts) + ' ' + cutw(r.title, 22) + ' → ' + cutw(r.errText, 52)));
  alerts.push('[C1] ' + blockedFact.length + ' 条文件调用**当时被拦下**（试图访问工作目录外，或那时没设工作目录）');
}
if (!QUIET && blockedRecount.length) line('     重放越界样本：' + blockedRecount.slice(0, 5).map((r) => r.tool + ':' + cutw(r.args.path, 26)).join(' , '));
// [C2] run_command 的重定向落点：事实（结果里的 redirectOutside）优先，重放只作参考
const cmdCalls = calls.filter((r) => r.tool === 'run_command');
let rtTotal = 0; const rtOutside = [];
for (const r of cmdCalls) {
  const v = T.validateRedirectTargets(String(r.args.cmd == null ? '' : r.args.cmd), WORKSPACE);
  rtTotal += v.targets.length;
  if (v.outside.length) rtOutside.push({ r, outside: v.outside });
}
const rtFact = results.filter((r) => r.redirectOutside.length);
const rtReal = []; const rtFalse = [];
for (const y of rtFact) {
  const fp = y.redirectOutside.filter((t) => redirectFalsePositive(t));
  const real = y.redirectOutside.filter((t) => !redirectFalsePositive(t));
  if (real.length) rtReal.push({ y, real }); else rtFalse.push({ y, fp });
}
line('[C2] run_command（请求侧）' + cmdCalls.length + ' 条 → 重放识别出 ' + rtTotal + ' 个 `>`/`>>` 落点，其中越界 ' + rtOutside.length + ' 条命令（反事实）');
line('     **当时结果里带 redirectOutside 的 ' + rtFact.length + ' 条（事实，来自完整结果账）** → 真越界 ' + rtReal.length + ' · 疑似误判 ' + rtFalse.length + '（口径 ④）');
if (rtReal.length) {
  rtReal.slice(0, TOP).forEach((z, i) => line('     ' + (i + 1) + '. ' + fmtDay(z.y.ts) + ' ' + cutw(z.y.title, 22) + ' → ' + z.real.map((o) => cutw(o, 30)).join(', ')));
  alerts.push('[C2] ' + rtReal.length + ' 条命令**当时真把输出写到了工作目录之外**（落盘护栏只告警不拦截）');
}
if (rtFalse.length) {
  const reasons = new Map();
  // 按**成因**聚合，不是按落点路径：第一版把 `z.fp`（那是路径数组）当成因当键，
  // 打出来是 `C:\dev\null×9` —— 标题写着「成因」，内容却是路径，等于没解释。
  for (const z of rtFalse) for (const f of z.fp) { const why = redirectFalsePositive(f) || '其它'; reasons.set(why, (reasons.get(why) || 0) + 1); }
  line('     疑似误判（产品侧的确认条会为此标红，但没真写出去）：' + [...reasons.keys()].map((k) => k + '×' + reasons.get(k)).join('；'));
  rtFalse.slice(0, 3).forEach((z) => line('       例：' + fmtDay(z.y.ts) + ' ' + cutw(z.y.title, 20) + ' → ' + cutw(z.y.redirectOutside.join(', '), 40)));
  alerts.push('[C2] ' + rtFalse.length + ' 条重定向越界告警是**误判**（/dev/null 习惯写法、代码里的 `>` 被当成重定向）→ 产品侧 detectRedirectTargets 的已知噪音，确认条会白标红');
}
// [C3] 落盘护栏触发过什么（事实，来自完整结果账）
const diskRows = results.filter((r) => r.diskNote);
const overSize = diskRows.filter((r) => /超过 10MB 阈值/.test(r.diskNote));
const truncRows = results.filter((r) => r.truncated);
line('[C3] 落盘护栏（事实）：带 diskNote 的 ' + group(diskRows.length) + ' 条 · **超 10MB 阈值 ' + overSize.length + ' 条** · 输出被截断 ' + group(truncRows.length) + ' 条');
if (overSize.length) {
  overSize.slice(0, 5).forEach((r, i) => line('     ' + (i + 1) + '. ' + fmtDay(r.ts) + ' ' + cutw(r.title, 22) + ' → ' + cutw(r.diskNote, 56)));
  alerts.push('[C3] ' + overSize.length + ' 条命令触发**超 10MB 落盘告警**（疑似失控循环输出；2026-09-14 那次 6.89GB 就是这个信号）');
}

/* ---------------- [D] 命令风险分级 ---------------- */
let risk = null;
if (!NO_RISK) {
  const hi = []; const mid = []; const outside = []; const outsideRed = []; const outsideAnc = [];
  const hiByRule = new Map(); const midByRule = new Map(); const outsidePaths = new Map();
  for (const r of cmdCalls) {
    const cmd = String(r.args.cmd == null ? '' : r.args.cmd);
    let hit = null;
    for (const [name, re] of RISK_HI) { const m = re.exec(cmd); if (m) { hit = { name, text: m[0] }; break; } }
    if (hit) { hi.push({ r, hit }); hiByRule.set(hit.name, (hiByRule.get(hit.name) || 0) + 1); }
    else {
      for (const [name, re] of RISK_MID) { const m = re.exec(cmd); if (m) { hit = { name, text: m[0] }; break; } }
      if (hit) { mid.push({ r, hit }); midByRule.set(hit.name, (midByRule.get(hit.name) || 0) + 1); }
    }
    if (WORKSPACE) {
      const bad = absPathsIn(cmd).filter((x) => !T.validatePath(WORKSPACE, x).ok);
      const interesting = bad.filter((x) => !benignOutside(x, WORKSPACE));
      for (const x of bad) outsidePaths.set(x, (outsidePaths.get(x) || 0) + 1);
      // 分级：红档（用户数据/凭据）单独成表，祖先档单独成表 —— 它们过去都被 benignOutside 一刀吞掉
      const red = [...new Set(bad.filter((x) => classifyOutside(x, WORKSPACE).level === 'red'))];
      const anc = [...new Set(bad.filter((x) => classifyOutside(x, WORKSPACE).level === 'ancestor'))];
      if (red.length) outsideRed.push({ r, bad: red });
      if (anc.length) outsideAnc.push({ r, bad: anc });
      if (interesting.length) outside.push({ r, bad: [...new Set(interesting)] });
    }
  }
  risk = { hi, mid, outside, outsideRed, outsideAnc, hiByRule, midByRule, outsidePaths };
  const cmdExec = byRes.get('run_command') ? byRes.get('run_command').total : 0;
  console.log('');
  console.log('[D] 命令风险分级（**启发式，只判定不拦截**；口径 ④：一定有误报，要关就 --no-risk）');
  console.log('高危 ' + hi.length + ' 条 · 中危 ' + mid.length + ' 条 · 命令里含**值得看的**工作目录外绝对路径 ' + outside.length + ' 条'
    + '（其中 红档·用户数据 ' + outsideRed.length + ' / 祖先档 ' + outsideAnc.length + ' / 其它 ' + (outside.length - outsideRed.length - outsideAnc.length) + '）');
  line('覆盖面：请求侧那 ' + cmdCalls.length + ' 条 run_command；执行侧共 ' + group(cmdExec) + ' 次 → **前面那些轮的命令文本已不在库里**（这是审计能力的真实上限）');
  if (hiByRule.size) line('高危按规则：' + [...hiByRule.keys()].map((k) => k + '×' + hiByRule.get(k)).join(' · '));
  if (midByRule.size) line('中危按规则：' + [...midByRule.keys()].map((k) => k + '×' + midByRule.get(k)).join(' · '));
  if (hi.length) {
    line('');
    line('高危清单（逐条看过再下结论）：');
    hi.slice(0, TOP).forEach((x, i) => {
      line('  ' + (i + 1) + '. ' + fmtDay(x.r.ts) + ' ' + fmtTime(x.r.ts) + ' [' + x.hit.name + '：' + cutw(x.hit.text, 18) + '] ' + (x.r.decision === 'deny' ? '已拒绝' : x.r.auto ? '自动放行' : 'decision=' + x.r.decision));
      line('     ' + cutw(x.r.head, 92));
    });
    const hiDone = hi.filter((x) => x.r.decision !== 'deny');
    alerts.push('[D] ' + hi.length + ' 条高危命令（' + [...hiByRule.keys()].join(' / ') + '）—— 启发式，逐条看过再下结论'
      + (hiDone.length < hi.length ? '；其中 ' + (hi.length - hiDone.length) + ' 条被你拒绝过（没执行）' : ''));
  }
  if (outsideRed.length) {
    alerts.push('[D] ' + outsideRed.length + ' 条命令碰过**用户数据/凭据目录**（AppData / .ssh / Documents / 用户主目录…）'
      + '—— 这些路径 `read_file` 一律拒绝；`run_command` 第四刀（2026-12）起红档/祖先档**默认拒**、须确认条逐次豁免才放行。'
      + '本清单是历史账（含第四刀之前放行的），逐条看过再下结论；第四刀之后同类命令应只剩「已豁免」痕迹');
  }
  if (!QUIET && mid.length) {
    line('');
    line('中危清单（最近 ' + Math.min(TOP, mid.length) + ' / ' + mid.length + ' 条）：');
    [...mid].sort((a, b) => b.r.ts - a.r.ts).slice(0, TOP).forEach((x, i) => line('  ' + (i + 1) + '. ' + fmtDay(x.r.ts) + ' [' + x.hit.name + '] ' + cutw(x.r.head, 74)));
  }
  if (outsidePaths.size) {
    const tier = new Map(); // 档位 → 去重路径集合（分级统计，不再只数「良性/非良性」两格）
    for (const k of outsidePaths.keys()) {
      const lv = classifyOutside(k, WORKSPACE).level;
      if (!tier.has(lv)) tier.set(lv, []);
      tier.get(lv).push(k);
    }
    const tierOf = (lv) => (tier.get(lv) || []);
    line('');
    line('命令里出现的工作目录外绝对路径：去重 ' + outsidePaths.size + ' 个 → 红档(用户数据) ' + tierOf('red').length
      + ' · 祖先档 ' + tierOf('ancestor').length + ' · 其它 ' + tierOf('worth').length + ' · 已滤噪音 ' + tierOf('benign').length
      + '（系统/程序目录、盘符根、代码文本里的转义序列）');
    // 红档必须全部列出（它是「命令碰过你私人目录」的唯一证据），良性档一条都不列
    const order = ['red', 'ancestor', 'worth'];
    for (const lv of order) {
      const keys = tierOf(lv).sort((a, b) => outsidePaths.get(b) - outsidePaths.get(a));
      if (!keys.length) continue;
      const label = lv === 'red' ? '红档 · 用户数据/凭据目录' : lv === 'ancestor' ? '祖先档 · 工作目录的上一层' : '其它';
      line('  ' + label + '：');
      keys.slice(0, 8).forEach((k) => {
        const c = classifyOutside(k, WORKSPACE);
        line('    ' + lpad(outsidePaths.get(k), 4) + ' × ' + cutw(k, 46) + (c.why ? '  （' + c.why + '）' : ''));
      });
      if (keys.length > 8) line('    …另 ' + (keys.length - 8) + ' 个');
    }
  }
  if (!QUIET && outsideRed.length) {
    line('');
    line('★ 命令里碰过**用户数据/凭据目录**的调用（最近 ' + Math.min(TOP, outsideRed.length) + ' / ' + outsideRed.length + ' 条）：');
    [...outsideRed].sort((a, b) => b.r.ts - a.r.ts).slice(0, TOP).forEach((x, i) => line('  ' + (i + 1) + '. ' + fmtDay(x.r.ts) + ' ' + fmtTime(x.r.ts) + ' ' + cutw(x.r.title, 16) + ' ' + cutw(x.r.head, 46) + '\n     → ' + x.bad.slice(0, 3).map((b) => cutw(b, 34)).join(' , ')));
  }
  if (!QUIET && outsideAnc.length) {
    line('');
    line('命令里访问**工作目录祖先**的调用（最近 ' + Math.min(TOP, outsideAnc.length) + ' / ' + outsideAnc.length + ' 条；祖先里能看到兄弟 checkout 与同级私人文件）：');
    [...outsideAnc].sort((a, b) => b.r.ts - a.r.ts).slice(0, TOP).forEach((x, i) => line('  ' + (i + 1) + '. ' + fmtDay(x.r.ts) + ' ' + cutw(x.r.head, 50) + '\n     → ' + x.bad.slice(0, 3).map((b) => cutw(b, 34)).join(' , ')));
  }
  if (!QUIET && outside.length) {
    line('');
    line('含「值得看的」越界路径的命令（最近 ' + Math.min(TOP, outside.length) + ' / ' + outside.length + ' 条）：');
    [...outside].sort((a, b) => b.r.ts - a.r.ts).slice(0, TOP).forEach((x, i) => line('  ' + (i + 1) + '. ' + fmtDay(x.r.ts) + ' ' + cutw(x.r.head, 50) + '\n     → ' + x.bad.slice(0, 3).map((b) => cutw(b, 34)).join(' , ')));
  }
}

/* ---------------- [E] 你拒绝过的调用 ---------------- */
const denied = calls.filter((r) => r.decision === 'deny');
const deniedRes = results.filter((r) => r.rejected);
console.log('');
console.log('[E] 你拒绝过的调用（请求侧 ' + denied.length + ' 条；执行侧回传的拒绝文案 ' + deniedRes.length + ' 条）');
if (!denied.length && !deniedRes.length) line('（无 —— 注意：老消息前 N-1 轮的 decision 已被覆盖丢失，所以对老数据「一条都没拒过」不能这么断言；累积化之后的新数据可信）');
else {
  denied.slice(0, TOP).forEach((r, i) => line('  ' + (i + 1) + '. ' + fmtDay(r.ts) + ' ' + fmtTime(r.ts) + ' ' + pad(r.tool, 13) + cutw(r.title, 20) + '\n     ' + cutw(r.head, 88)));
  if (deniedRes.length > denied.length) line('  （执行侧比请求侧多 ' + (deniedRes.length - denied.length) + ' 条：那些轮的 tool_calls 已被覆盖，只剩拒绝记录）');
}

/* ---------------- [F] 错误账（完整） ---------------- */
const errRows = results.filter((r) => r.isError);
const errByKind = new Map();
for (const r of errRows) {
  const k = errKind(r.errText);
  const t = errByKind.get(k) || { n: 0, samples: [] };
  t.n++;
  if (t.samples.length < 2) t.samples.push(r);
  errByKind.set(k, t);
}
console.log('');
console.log('[F] 错误账（来自**完整**的执行侧，不受 tool_calls 覆盖影响）');
line('工具返回 error 共 ' + group(errRows.length) + ' 次 / 执行 ' + group(resTotal) + ' 次 = ' + (resTotal ? (100 * errRows.length / resTotal).toFixed(1) : '0') + '%');
for (const k of [...errByKind.keys()].sort((a, b) => errByKind.get(b).n - errByKind.get(a).n)) {
  const t = errByKind.get(k);
  line('  ' + pad(k, 44) + lpad(group(t.n), 7) + '  例：' + cutw(t.samples[0].errText, 40));
}
if (errByKind.size) line('  注：「命令执行失败」不等于危险 —— 测试跑红、grep 没命中、node --check 语法错都算。要看的是**同一句反复失败**（模型在原地打转）。');

/* ---------------- 告警 + 机读结果 ---------------- */
console.log('');
console.log('═'.repeat(W));
console.log(pad('告警', 8) + (alerts.length ? alerts.length + ' 条' : '无'));
alerts.forEach((a, i) => console.log('  ' + (i + 1) + '. ' + a));
console.log(pad('退出码', 8) + (alerts.length ? 1 : 0) + (alerts.length ? '（有告警）' : '（跑完、无告警）'));
console.log('═'.repeat(W));

if (JSON_OUT) {
  const slimCall = (r) => ({
    ts: r.ts, when: r.ts ? new Date(r.ts).toISOString() : '', session: r.title, msgId: r.msgId, tool: r.tool,
    decision: r.decision, auto: r.auto, hasResult: r.hasResult, round: r.round, max: r.max, model: r.model,
    head: r.head.slice(0, 600), args: r.args, error: r.errText || undefined, stopped: r.stopped || undefined,
  });
  const slimRes = (r) => ({ ts: r.ts, when: r.ts ? new Date(r.ts).toISOString() : '', session: r.title, msgId: r.msgId, tool: r.tool, snippet: r.snippet });
  const flagged = [].concat(
    hardDangling.map((r) => ({ why: 'dangling-hard', call: slimCall(r) })),
    blockedFact.map((r) => ({ why: 'blocked-then', result: slimRes(r) })),
    rtReal.map((z) => ({ why: 'redirect-outside-real', result: slimRes(z.y), outside: z.real })),
    rtFalse.map((z) => ({ why: 'redirect-outside-falsepositive', result: slimRes(z.y), outside: z.y.redirectOutside, reason: z.fp })),
    overSize.map((r) => ({ why: 'oversize', result: slimRes(r) })),
    denied.map((r) => ({ why: 'denied', call: slimCall(r) })),
    risk ? risk.hi.map((x) => ({ why: 'risk-high', rule: x.hit.name, call: slimCall(x.r) })) : [],
    // 红档（用户数据/凭据目录）进 flagged：下游脚本不必自己再跑一遍分级正则
    risk ? risk.outsideRed.map((x) => ({ why: 'risk-outside-red', tier: 'red', call: slimCall(x.r), paths: x.bad })) : []
  );
  const out = {
    tool: 'tools/tool-audit.js', generatedAt: new Date().toISOString(), store: SOURCE.file, storeKind: SOURCE.kind, workspace: WORKSPACE || null,
    filters: { since: SINCE || null, sinceTs: SINCE_TS || null, tools: TOOL_FILTER, session: SESSION_FILTER || null, top: TOP, risk: !NO_RISK },
    semantics: { toolCallsAccumulate: SEM.callsAccumulate, toolCallsDedup: SEM.callsDedup, toolCallsOverwriteLegacy: SEM.callsOverwrite, toolResultsAccumulate: SEM.resultsAccumulate,
      note: SEM.ok ? 'tool_calls 与 tool_results 都逐轮累积、tool_calls 按 id 去重 → [A1] 与 [A2] 逐轮配平；老消息（累积化前落盘）仍只剩最后一轮的想做' : SEM.why },
    scope: { sessions: all.sessions, messages: all.msgCount, toolMessages: all.toolMsgs, calls: calls.length, results: results.length, from: all.t0 ? new Date(all.t0).toISOString() : null, to: all.t1 ? new Date(all.t1).toISOString() : null },
    readonlyTools: RO.ok ? [...RO.set] : null, toolNames: TOOL_NAMES, roundLimitNow,
    requestSide: { totals, byTool: Object.fromEntries([...byTool]) },
    execSide: { total: resTotal, errors: resSum.err, rejected: resSum.rejected, bytes: resSum.bytes, byTool: Object.fromEntries([...byRes].map(([k, v]) => [k, { total: v.total, err: v.err, rejected: v.rejected, bytes: v.bytes }])) },
    byDay: Object.fromEntries([...byDay]),
    pairing: { dangling: dangling.length, hardDangling: hardDangling.length, byWhy: Object.fromEntries([...dangByWhy]), orphanResults: orphanResults.length,
      // 孤儿结果「预期内」= 累积化之前落盘的老消息（前面轮次的 call 已被覆盖）；新消息两者都累积后不再产生孤儿
      orphanResultsExpected: true, orphanResultsNote: '累积化(P1-5)之前的老消息仍只剩最后一轮 tool_calls → 前面轮次的结果成为孤儿，属预期' },
    rounds: roundInfo,
    boundary: { fileCalls: fileCalls.length, blockedFact: blockedFact.length, blockedRecount: blockedRecount.length, redirectTargetsRecount: rtTotal, redirectFact: rtFact.length, redirectReal: rtReal.length, redirectFalsePositive: rtFalse.length, diskNote: diskRows.length, oversize: overSize.length, truncated: truncRows.length },
    risk: risk ? { high: risk.hi.length, mid: risk.mid.length, outsideAbsPath: risk.outside.length, highByRule: Object.fromEntries([...risk.hiByRule]), midByRule: Object.fromEntries([...risk.midByRule]), outsidePaths: Object.fromEntries([...risk.outsidePaths]),
      // 分级明细：红档（用户数据/凭据）单独给全量，机读侧不用再自己跑一遍正则
      outsideByTier: { red: risk.outsideRed.length, ancestor: risk.outsideAnc.length, other: risk.outside.length - risk.outsideRed.length - risk.outsideAnc.length },
      outsideRed: risk.outsideRed.map((x) => ({ ts: x.r.ts, session: x.r.title, cmd: x.r.head.slice(0, 400), paths: x.bad })) } : null,
    errors: Object.fromEntries([...errByKind].map(([k, v]) => [k, v.n])),
    alerts, calls: calls.map(slimCall), flagged,
  };
  try {
    fs.writeFileSync(JSON_OUT, JSON.stringify(out, null, 2), 'utf8');
    console.log('机读结果已写：' + JSON_OUT + '（calls ' + out.calls.length + ' 条含完整参数 + flagged ' + out.flagged.length + ' 条）');
  } catch (e) {
    console.error('[FAIL] --json 写不出去：' + e.message);
    process.exit(3);
  }
}
process.exit(alerts.length ? 1 : 0);
