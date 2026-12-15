// tools/replay-route.js — 离线回放对账：拿主进程写的 debug JSON，重跑一遍选型，把「谁被卡掉、差多少」摊开
//
//   node tools/replay-route.js <debug.json>       指定一份
//   node tools/replay-route.js --last [dir]       目录里最新的一份（默认 %APPDATA%/sancho/debug，老目录 mini-chat 兜底）
//   node tools/replay-route.js --scan [dir]       批量：只打「决策 ≠ 实际发出」或「回放 ≠ 决策」的可疑文件
//
// 为什么需要它（而不是把记录写进文件就够了）：门槛（balanced 0.15 / 置信度 0.6）定得对不对，
// 盯着一句 reason 是看不出来的——要看的是**分数与门槛的距离**：「离门槛差 0.02 所以没换」和
// 「差 0.3」是两回事。routeRecord 记的是入参不是结论，所以这里能用**当前**的路由表重跑当时那批候选，
// 把每一行的能力/成本/可行性/差距一次列清；顺带也能看出「表改了之后，这批老日志的结论会不会变」
// （变了 = 回放 ≠ 决策，对账时以回放为准，文件名里的时间戳才是当时）。
//
// 退出码：0 一致 / 1 有可疑（回放或对账不一致）/ 2 这份日志没有判定记录（老日志或当时没开 debugMode）/ 3 用法或读文件错
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require(path.join(__dirname, '..', 'src', 'shared', 'router.js'));

const argv = process.argv.slice(2);
const mode = argv[0] && argv[0].startsWith('--') ? argv[0].replace(/^--/, '') : 'file'; // file | last | scan
const arg = mode === 'file' ? argv[0] : argv[1];

function defaultDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  // 与 main.js 钉死的 userData（sancho）对齐；mini-chat 兜底 = 搬迁回退期/老机器
  for (const n of ['sancho', 'mini-chat']) {
    const d = path.join(appData, n, 'debug');
    if (fs.existsSync(d)) return d;
  }
  return path.join(appData, 'sancho', 'debug');
}
function debugDir() {
  const d = arg || defaultDir();
  if (!fs.existsSync(d)) {
    console.error('debug 目录不存在：' + d + '\n（e2e 的日志在 test/userdata-e2e/debug）');
    process.exit(3);
  }
  return d;
}
function filesSorted(dir) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); // 文件名是 ISO 时间戳 → 字典序即时间序
}
function load(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.error('读不了 / 解析不了：' + file + ' — ' + e.message);
    process.exit(3);
  }
}

// 显示宽度对齐：全角字（中文标签）占两格，直接用 padEnd 会让表头与数据行错开
const dw = (s) => String(s == null ? '' : s).replace(/[\u2e80-\u9fff\uff00-\uffef\u3040-\u30ff]/g, 'xx').length;
const pad = (s, n) => String(s == null ? '' : s) + ' '.repeat(Math.max(0, n - dw(s)));
const num = (v, n) => (typeof v === 'number' ? v.toFixed(n) : '-');

// 一行的诊断：能力/成本/硬约束/与最高能力的差距/是否进择优池
function diagnose(rec) {
  const inputs = rec.inputs;
  const policy = R.DEFAULT_POLICY ? Object.assign({}, R.DEFAULT_POLICY, inputs.policy || {}) : inputs.policy;
  const task = (rec.decision && rec.decision.task) || 'chat';
  const tol = R.TOLERANCES[policy.optimize] != null ? R.TOLERANCES[policy.optimize] : R.TOLERANCES.balanced;
  const rows = inputs.candidates.map((c) => {
    const cap = R.capabilityOf(c.model, task);
    const cost = R.costOf(c.model);
    // 硬约束：与 router 的 L2 同一套判定（visionOk / ctxOk 直接复用；costOk 只有一行，照抄语义）
    const why = !R.visionOk(c, inputs.hasImage) ? '看图能力不达标'
      : !R.ctxOk(c, inputs.estTokens) ? '窗口装不下本轮上下文（已按本地精简后估算）'
        : (policy.maxCost != null && cost > policy.maxCost) ? '超出成本上限 ' + policy.maxCost : '';
    return { model: c.model, family: R.familyNameOf(c.model), cap, cost, latency: R.latencyOf(c.model), feasible: !why, why };
  });
  const feasible = rows.filter((r) => r.feasible);
  const best = feasible.reduce((m, r) => Math.max(m, r.cap), 0);
  for (const r of rows) {
    r.gap = best - r.cap;
    r.eligible = r.feasible && r.gap <= tol;
  }
  // 择优池的真实排名用 rankPool 算（别再手写一遍排序——那正是「两套会漂移的智能」）；
  // 「同档沿用上一轮」是排序之后单独一步（pickWinner），所以名单首位未必是最终选中那个。
  const lastModel = (inputs.last && inputs.last.model) || null;
  const pool = R.rankPool(feasible.map((r) => ({ providerId: '', model: r.model })), task, policy);
  const winner = R.pickWinner(pool, lastModel);
  const ranked = pool.eligible.map((r) => r.model);
  // 偏好列（价目表里的位次，从 1 数；'-' = 没列过）：同档并列时决定胜负的就是它，调它得看得见
  const prefer = Array.isArray(policy.prefer) ? policy.prefer : [];
  for (const r of rows) {
    const i = prefer.indexOf(r.model);
    r.prefLabel = i < 0 ? '-' : '#' + (i + 1);
  }
  return { rows, tol, pool, ranked, winner, prefer };
}

function report(file, log, opts) {
  const rec = log.route;
  const inputs = rec.inputs;
  const dec = rec.decision || {};
  const d = diagnose(rec);
  const replay = R.route(inputs);
  const sent = (log.request && log.request.body && log.request.body.model) || '';
  const stamped = (log.response && log.response.model) || '';

  // 对账口径：
  //   · 决策为空（ok:false）= 这轮没换模型（⚡ 关 / 硬约束全落空），实际发的就是手选那个 → 不算异常
  //   · 服务器盖章与请求不同 = 网关改了路由（正常，但要看得见）
  const choseNone = !dec.ok;
  const replayMatch = replay.model === dec.model && replay.task === dec.task && replay.source === dec.source && replay.confidence === dec.confidence;
  const decisionVsSent = choseNone ? true : dec.model === sent;
  const suspect = !replayMatch || !decisionVsSent;

  if (opts.scanOnly && !suspect) return { suspect: false };

  const W = 92;
  const line = (s) => console.log(s);
  line('─'.repeat(W));
  line('文件    ' + file);
  line('时间    ' + (log.timestamp || '-'));
  line('任务    ' + (dec.task ? R.TASK_LABELS[dec.task] + '(' + dec.task + ')' : '(未判定)') + '  置信度 ' + num(dec.confidence, 2) +
    '  来源 ' + (dec.source || '-') + '  文本 ' + inputs.textLen + ' 字' + (inputs.textTruncated ? '（记录已截到 ' + R.RECORD_TEXT_MAX + '）' : ''));
  line('策略    ' + (inputs.policy.optimize || 'balanced') + '（能力门槛 ' + d.tol + '）· 粘性 ' + (inputs.policy.sticky !== false ? '开' : '关') +
    ' · 置信度阈值 ' + inputs.policy.confidenceThreshold + ' · 自定义规则 ' + ((inputs.policy.rules || []).length) + ' 条' +
    ' · 上下文估算 ' + inputs.estTokens + (inputs.estTokensFull > inputs.estTokens
      ? '（全量 ' + inputs.estTokensFull + '，超窗的轮次会被本地精简）' : '') + ' tokens' + (inputs.hasImage ? ' · 带图' : '') +
    ' · 价目表偏好序 ' + d.prefer.length + ' 个');
  line('文本    ' + JSON.stringify(inputs.text.slice(0, 110)) + (inputs.text.length > 110 ? '…' : ''));
  line('理由    ' + (dec.reason || '(无)'));
  line('');
  line('候选 ' + inputs.candidates.length + ' 个（可 = 过硬约束；✓ = 门槛内参与择优）' +
    (dec.task ? '' : '  ← 本轮未判定任务类型，下表能力列按 chat 算'));
  line('  ' + pad('模型', 26) + pad('家族', 10) + pad('能力', 7) + pad('成本', 7) + pad('偏好', 6) + pad('差最高', 8) + pad('状态', 12) + '说明');
  const order = d.rows.slice().sort((a, b) => (b.eligible - a.eligible) || (b.cap - a.cap) || (a.cost - b.cost));
  // 「谁本该被选中」= 纯排序首位；最终选中那个若不同，就是同档沿用上一轮（这一步不再藏在比较器里）
  const pickNote = (r) => {
    if (!r.eligible) return '超出门槛 ' + num(r.gap, 2) + '，不参与择优';
    if (d.winner && r.model === d.winner.model) {
      return d.ranked.indexOf(r.model) === 0 ? '择优首选' : '择优首选（同档沿用上一轮）';
    }
    return d.ranked.indexOf(r.model) === 0 ? '纯序首位，但同档沿用了上一轮' : '门槛内，比首选贵/慢';
  };
  for (const r of order) {
    const state = r.feasible ? (r.eligible ? '可行 ✓' : '可行 ·') : '出局 ✗';
    const note = !r.feasible ? r.why
      : r.model === dec.model ? '← 本轮选中（来源 ' + dec.source + '）'
        : pickNote(r);
    line('  ' + pad(r.model, 26) + pad(r.family, 10) + pad(num(r.cap, 2), 7) + pad(num(r.cost, 2), 7) + pad(r.prefLabel, 6) + pad(num(r.gap, 2), 8) + pad(state, 12) + note);
  }
  line('');
  line('对账');
  line('  回放判定   ' + (replay.ok ? replay.model : '(未做决策)') + ' / ' + (replay.task || '-') + ' / ' + replay.source +
    '   ' + (replayMatch ? '✓ 与记录一致' : '⚠ 与记录不一致（路由表已变？以回放为准、以文件名时间为当时）'));
  if (!replayMatch) {
    line('  记录判定   ' + (dec.ok ? dec.model : '(未做决策)') + ' / ' + (dec.task || '-') + ' / ' + (dec.source || '-') + '  ' + dec.reason);
  }
  line('  实际发出   ' + (sent || '(请求体没记到模型)') + (choseNone ? '（本轮未做决策 → 用手选模型）' : decisionVsSent ? '  ✓ 与决策一致' : '  ⚠ 与决策不一致'));
  line('  服务器盖章 ' + (stamped || '(未返回/无盖章)') + (stamped && sent && stamped !== sent ? '（网关改写了路由，记账以它为准）' : ''));
  line('  择优排名   ' + (d.ranked.length ? d.ranked.slice(0, 3).join(' > ') : '(没有可行候选)') +
    (d.winner && d.ranked[0] && d.winner.model !== d.ranked[0] ? '（同档沿用 → ' + d.winner.model + '）' : '') +
    '   ← 只有「不走规则/不钉住」时才轮到它');
  return { suspect };
}

/* ---------------- 入口 ---------------- */
if (mode === 'file' && !arg) {
  console.error('用法：node tools/replay-route.js <debug.json> | --last [dir] | --scan [dir]');
  process.exit(3);
}

if (mode === 'file') {
  const log = load(arg);
  if (!log.route || !log.route.inputs) {
    console.error('这份日志没有判定记录：' + arg);
    console.error('可能原因：日志早于本功能 / 当时 debugMode 没开（设置里打开后再发一轮即可）。');
    process.exit(2);
  }
  const r = report(arg, log, {});
  process.exit(r.suspect ? 1 : 0); // 一致 → 0、可疑 → 1：退出码是给脚本用的契约（见文件头）
}

const dir = debugDir();
const list = filesSorted(dir);
if (!list.length) {
  console.error('目录里没有 debug JSON：' + dir);
  process.exit(3);
}
let n = 0;
let suspect = 0;
let noRec = 0;
if (mode === 'last') {
  // 从**最新**往回找第一份带判定记录的（末尾那几份可能是别的路径写的、或是老日志）——
  // 正序遍历会在第一份老日志上就停住，报出来的根本不是「最新一次请求」。
  for (let i = list.length - 1; i >= 0; i--) {
    const full = path.join(dir, list[i]);
    const log = load(full);
    if (!log.route || !log.route.inputs) { noRec++; continue; }
    n++;
    const r = report(full, log, {});
    process.exit(r.suspect ? 1 : 0);
  }
  console.error('目录里 ' + list.length + ' 份日志都没有判定记录（debugMode 是否开着？）：' + dir);
  process.exit(2);
}
for (const f of list) {
  const full = path.join(dir, f);
  const log = load(full);
  if (!log.route || !log.route.inputs) { noRec++; continue; }
  n++;
  const r = report(full, log, { scanOnly: true });
  if (r.suspect) suspect++;
}
console.log('─'.repeat(92));
console.log('扫描 ' + list.length + ' 份：带判定记录 ' + n + ' 份，可疑 ' + suspect + ' 份，无判定记录 ' + noRec + ' 份');
process.exit(suspect ? 1 : 0);
