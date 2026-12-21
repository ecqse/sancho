// tools/solve-cache-price.js — 用「账单金额 + 本机 usage」反算缓存命中单价（纯 node 只读，不写库）
//
// 为什么需要：列表定价页没有缓存列（同步解析器也不采），但**模型广场卡片页有**：
// 2026-12-21 用户截图 qwen4-max 输入(缓存命中)=0.5、显式缓存命中同价 0.5 —— 已入内置价目表
// （store.js DEFAULT_PRICING + LEGACY 一次性订正）。本工具退居**复核/标定其他模型**：
// 拿真账单反推 cacheInput，与官方卡片页互证。
//
//   账单金额(元) = [未命中输入×input + 命中输入×cacheInput + 输出×output] / 1e6
//   ⇒ cacheInput = (账单×1e6 − 未命中×input − 输出×output) / 命中输入
//
// 用法：node tools/solve-cache-price.js --model qwen4-max --bill 1.23 [--provider ds]
//         [--file 路径(可多次,默认 %APPDATA%\sancho\store.json,mini-chat 兜底)]
//         [--since YYYY-MM-DD] [--until YYYY-MM-DD]   ← 账单周期窗口，按消息 createdAt 的本地日期过滤
//
// 真源感知（与 store-doctor 同一把尺）：store.db meta.source='db' 时直接读活库（只读，应用开着也安全），
// store.json 只是切真源那一刻的旧快照（重启也不会刷新它）；--file 显式指定时才走 JSON 路。
//
// ⚠ 口径警告（输出里也会再说一遍）：
//   · 读 JSON 快照时它可能滞后于活库；窗口内请求数对不上账单条数就是口径错了。
//   · 账单若含别的模型/别的服务的费用，--bill 必须只填**该模型该周期**的金额，否则反算无意义。
//     控制台「金额」柱状图是**账户日总额**：2026-12-21 实测混着 qwen4-max / deepseek-flash /
//     一条 model 缺失三路用量，拿总额单模型反算必错。工具现在会点名窗口内别模型用量（口径护栏）。
//   · **标定用已关账的周期**（昨天及更早）：当天的活库还在被正在进行的会话写新请求（开发会话自己
//     就是大头），而控制台账单有 lag —— 两边 token 集合不相等，当天窗口反算出的任何数都不可信。
//     2026-12-21 实测（表价 input 10 / output 30）：全窗口解 0.536；按时间前缀枚举 x_k 从 ~241
//     单调漂到 0.27，**没有任何前缀落在干净两位小数**（k=17~18 ≈2.37–2.39，最接近 2.4 但不等）
//     ⇒ 账单的 token 集合 ≠ 本地 usage 的任何前缀（控制台 lag + 进行中会话续写）。
//     且单日账单还混着**显式缓存创建费**（官方口径 125% 输入价，usage 里没有这个字段），
//     单方程两个未知数（命中价 x 与创建量）拆不开。结论：单日反算只能给候选值，**真值以控制台
//     定价页/账单明细的 cached_token 单价列为准**；多日联立也拆不开（创建量无 usage 记录）。
//   · 命中输入为 0（该周期没命中过缓存）时数学上无解，工具明说而不是编一个数。
//   · 反算值为负 = 账单比「全按未命中价」还低 → 窗口/金额/模型对错了，或官方 input/output 价过期。
//   · 反算值 > 未命中价 = 负折扣，不可能 → 账单含 usage 外计费项或口径错。12-07/12-08 两张
//     已关账单日（纯 qwen4-max）账单≈全价上限 1.9 倍即此形状；官方命中价 0.5 确认后，超出部分
//     只能是 usage 记不到的计费项（sancho 不发 cache_control，显式创建费不该有 → 待账单明细核实）。
//     12-20 反算 ≈0.5 与官方 0.5 吻合 —— 干净窗口反算可信，脏窗口护栏拦。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolvePrice } = require('../src/shared/pricing.js'); // 查价键规则唯一真源（pk → 裸键回落）

const ARGV = process.argv.slice(2);
const files = [];
let model = '', provider = '', bill = null, since = '', until = '';
for (let i = 0; i < ARGV.length; i++) {
  const a = ARGV[i];
  if (a === '--file') files.push(ARGV[++i]);
  else if (a === '--model') model = ARGV[++i] || '';
  else if (a === '--provider') provider = ARGV[++i] || '';
  else if (a === '--bill') bill = Number(ARGV[++i]);
  else if (a === '--since') since = ARGV[++i] || '';
  else if (a === '--until') until = ARGV[++i] || '';
}
function die(msg) { console.error(msg); process.exit(1); }
if (!model) die('用法：node tools/solve-cache-price.js --model <模型id> --bill <该模型该周期账单金额(元)> [--provider <id>] [--since/--until YYYY-MM-DD] [--file 路径]');
if (!(bill > 0)) die('--bill 必须是正数（元）。只填该模型该账单周期的金额，混入别的费用反算无意义。');
// —— 真源感知：db 真源读活库，否则 JSON（--file 显式指定 = 用户要的就是那份 JSON）——
const USERDATA = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'sancho');
const DBFILE = path.join(USERDATA, 'store.db');
let dbView = null;
if (!files.length && fs.existsSync(DBFILE)) {
  const storeDb = require('../src/main/store-db');
  if (storeDb.open(USERDATA) && storeDb.getMeta('source') === 'db') {
    const rows = storeDb.readAllRows();
    if (!rows) die('store.db 读失败：' + storeDb.lastError());
    const sessions = [];
    for (const r of rows) {
      let s = null;
      try { s = JSON.parse(r.payload); } catch { /* 下面统一 die */ }
      if (!s || typeof s !== 'object') die('store.db 行 payload 不是明文 JSON（id=' + r.id + '）——加密或损坏，不猜。');
      sessions.push(s);
    }
    let settings = {};
    try { settings = JSON.parse(storeDb.readSettingsRaw() || '{}'); } catch { settings = {}; }
    dbView = { settings, sessions };
    storeDb.close();
  }
}
if (!dbView && !files.length) {
  const cand = ['sancho', 'mini-chat'].map((n) => path.join(process.env.APPDATA, n, 'store.json'));
  files.push(cand.find((p) => fs.existsSync(p)) || cand[0]);
}

// 命中数回落链与 count-tokens.js / store 记账同一条：归一字段 → DeepSeek → OpenAI 系；钳住 ≤ 总输入
function cachedOf(usage, inp) {
  const raw = usage.cache_prompt_tokens != null ? usage.cache_prompt_tokens
    : (usage.prompt_cache_hit_tokens != null ? usage.prompt_cache_hit_tokens
      : ((usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0));
  return Math.min(inp, Number(raw) || 0);
}
const dayOf = (ts) => { const d = new Date(ts); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };

let pricing = null, req = 0, input = 0, output = 0, cached = 0, t0 = Infinity, t1 = 0, skippedNoUsage = 0;
let otherReq = 0, otherIn = 0; const otherModels = {}; // 口径护栏：窗口内别的模型的用量（账单若是账户总额，单模型反算无效）
const sources = dbView ? [dbView] : files.map((f) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { die('读不了 ' + f + '：' + e.message); }
});
for (const data of sources) {
  if (!pricing) pricing = (data.settings && data.settings.pricing) || {};
  for (const s of data.sessions || []) {
    for (const m of s.messages || []) {
      if (m.role !== 'assistant' || !m.usage) { if (m.role === 'assistant' && m.model === model && !m.usage) skippedNoUsage++; continue; }
      if (m.createdAt) {
        const d = dayOf(m.createdAt);
        if (since && d < since) continue;
        if (until && d > until) continue;
      }
      if (m.model !== model || (provider && (m.providerId || '') !== provider)) {
        otherReq++; otherIn += m.usage.prompt_tokens || 0;
        const k = m.model || '(model 字段缺失)';
        otherModels[k] = (otherModels[k] || 0) + 1;
        continue;
      }
      if (m.createdAt) { t0 = Math.min(t0, m.createdAt); t1 = Math.max(t1, m.createdAt); }
      const inp = m.usage.prompt_tokens || 0, out = m.usage.completion_tokens || 0;
      req++; input += inp; output += out; cached += cachedOf(m.usage, inp);
    }
  }
}
if (!req) die('窗口内没有 ' + model + (provider ? '（provider=' + provider + '）' : '') + ' 的带 usage 请求'
  + (skippedNoUsage ? '（另有 ' + skippedNoUsage + ' 条无 usage 的老消息被跳过）' : '')
  + '。检查 --model/--since/--until，或先重启应用让快照落盘。');

const hit = resolvePrice(pricing, model, provider);
if (!hit || !(hit.price.input > 0) || !(hit.price.output > 0)) die('价目表里 ' + model + ' 缺 input/output 单价，先配上再反算。');
const p = hit.price;
const miss = input - cached;
const solved = (bill * 1e6 - miss * p.input - output * p.output) / cached;

console.log('数据源：' + (dbView ? DBFILE + '（db 真源，活库只读）' : files.join(' , ')));
console.log('模型：' + model + (provider ? '（provider=' + provider + '）' : '') + '  查价键：' + hit.key);
console.log('窗口：' + (since || '不限') + ' ~ ' + (until || '不限') + '  实际请求时间 ' + new Date(t0).toLocaleString('zh-CN') + ' ~ ' + new Date(t1).toLocaleString('zh-CN'));
console.log('请求 ' + req + ' 次 | 输入 ' + input.toLocaleString() + '（命中 ' + cached.toLocaleString() + ' / 未命中 ' + miss.toLocaleString() + '）| 输出 ' + output.toLocaleString());
console.log('已知单价：input ' + p.input + ' / output ' + p.output + '（元/百万 tokens）' + (p.cacheInput != null ? '；表里现有 cacheInput ' + p.cacheInput : '；cacheInput 未配（现按全价估高）'));
if (otherReq) console.log('⚠ 口径护栏：窗口内还有别的模型 ' + otherReq + ' 次请求 / 输入 ' + otherIn.toLocaleString() + ' tokens（'
  + Object.entries(otherModels).map(([k, n]) => k + '×' + n).join('、') + '）。'
  + '若 --bill 是账户日总额而非该模型份额，反算无效 —— 先去账单明细按模型拆出该模型金额，或直接看控制台 cached_token 单价列。');
if (!cached) die('该窗口命中输入为 0：账单里没有缓存折扣成分，数学上反算不出 cacheInput。换一个有命中的周期。');
if (solved < 0) die('反算值为负（' + solved.toFixed(4) + '）：账单比全按未命中价还低 → --bill/--since/--until/--model 对错了，或官方 input/output 价已过期。不填负价。');
if (solved > p.input) die('反算值（' + solved.toFixed(4) + '）比未命中价 ' + p.input + ' 还贵：命中是折扣，不可能负折扣 → '
  + '价目表 input/output 与真实账单价不符，或账单含 usage 之外的计费项（显式缓存创建 125%/存储费等）。'
  + '先去控制台定价页核对该模型真实单价，别把这个数填进价目表。');
console.log('─'.repeat(60));
console.log('反算分子（账单×1e6 − 未命中×input − 输出×output）= ' + (bill * 1e6 - miss * p.input - output * p.output).toLocaleString() + ' ；分母（命中输入）= ' + cached.toLocaleString());
console.log('反算 cacheInput ≈ ' + solved.toFixed(4) + ' 元/百万 tokens（= 输入价的 ' + (100 * solved / p.input).toFixed(1) + '%）');
console.log('填法：设置 → 价目表 → ' + hit.key + ' → 缓存命中，填 ' + solved.toFixed(2) + '（官方价通常两位小数，先按四舍五入填，再对下一期账单验证）。');
console.log('⚠ 账单金额必须只含该模型该周期；请求数对不上账单条数 = 窗口/口径错了，别填。');
