// tools/solve-cache-price.js — 用「账单金额 + 本机 usage」反算缓存命中单价（纯 node 只读，不写库）
//
// 为什么需要：百炼对 qwen4-max 等模型**不公布** cached_token 单价（context-cache 页明说
// 「不是 input_token 单价的 20%，具体价格请参见百炼控制台」；explicit-cache-qwen4 的计费表
// 「读取缓存」一栏写「见模型定价」，而定价页没有缓存列 —— 三页互指成闭环，数字只在控制台/账单里）。
// 价目表 cacheInput 留空时记账按 input 全价计（估高不估低），要填准只能拿真账单反推：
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
//   · **标定用已关账的周期**（昨天及更早）：当天的活库还在被正在进行的会话写新请求（开发会话自己
//     就是大头），而控制台账单有 lag —— 两边 token 集合不相等，当天窗口反算出的任何数都不可信。
//     2026-12-21 实测：全窗口解漂移；按时间前缀枚举在 k=24 落 2.40（=输入价 20%），
//     但 12-20 关账日同法解出 ≈0.5 —— 单日账单还混着**显式缓存创建费**（125% 输入价，usage 里没有
//     这个字段），单方程拆不开两个未知数。结论：单日反算只能给候选值，**真值以控制台定价页/
//     账单明细的 cached_token 单价列为准**；多日联立也拆不开（创建量无 usage 记录）。
//   · 命中输入为 0（该周期没命中过缓存）时数学上无解，工具明说而不是编一个数。
//   · 反算值为负 = 账单比「全按未命中价」还低 → 窗口/金额/模型对错了，或官方 input/output 价过期。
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
const sources = dbView ? [dbView] : files.map((f) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { die('读不了 ' + f + '：' + e.message); }
});
for (const data of sources) {
  if (!pricing) pricing = (data.settings && data.settings.pricing) || {};
  for (const s of data.sessions || []) {
    for (const m of s.messages || []) {
      if (m.role !== 'assistant' || m.model !== model) continue;
      if (provider && (m.providerId || '') !== provider) continue;
      if (!m.usage) { skippedNoUsage++; continue; }
      if (m.createdAt) {
        const d = dayOf(m.createdAt);
        if (since && d < since) continue;
        if (until && d > until) continue;
        t0 = Math.min(t0, m.createdAt); t1 = Math.max(t1, m.createdAt);
      }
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
if (!cached) die('该窗口命中输入为 0：账单里没有缓存折扣成分，数学上反算不出 cacheInput。换一个有命中的周期。');
if (solved < 0) die('反算值为负（' + solved.toFixed(4) + '）：账单比全按未命中价还低 → --bill/--since/--until/--model 对错了，或官方 input/output 价已过期。不填负价。');
console.log('─'.repeat(60));
console.log('反算分子（账单×1e6 − 未命中×input − 输出×output）= ' + (bill * 1e6 - miss * p.input - output * p.output).toLocaleString() + ' ；分母（命中输入）= ' + cached.toLocaleString());
console.log('反算 cacheInput ≈ ' + solved.toFixed(4) + ' 元/百万 tokens（= 输入价的 ' + (100 * solved / p.input).toFixed(1) + '%）');
console.log('填法：设置 → 价目表 → ' + hit.key + ' → 缓存命中，填 ' + solved.toFixed(2) + '（官方价通常两位小数，先按四舍五入填，再对下一期账单验证）。');
console.log('⚠ 账单金额必须只含该模型该周期；请求数对不上账单条数 = 窗口/口径错了，别填。');
