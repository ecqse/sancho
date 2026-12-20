// count-tokens.js —— 统计 store.json 里服务端真实回传的 usage，按会话/按天/按模型汇总 token 与费用
// 用法：node tools/count-tokens.js [--file 路径] [--chars]
//   --file  指定 store.json（可多次）；默认读 %APPDATA%\sancho\store.json（老目录 mini-chat 兜底）
//   --chars 附带对没有 usage 记录的消息按字符数做 token 粗估（下限补充）
// 注意：usage 是 P3 用量看板上线后才开始记录的，之前的会话没有该字段，统计只是下限。
const fs = require('fs');
const path = require('path');

const ARGV = process.argv.slice(2);
const files = [];
for (let i = 0; i < ARGV.length; i++) {
  if (ARGV[i] === '--file') files.push(ARGV[++i]);
}
const wantChars = ARGV.includes('--chars');
if (!files.length) {
  // 2026-12-15 目录改名 sancho；mini-chat 兜底 = 搬迁失败回退期/老机器还能读
  const cand = ['sancho', 'mini-chat'].map((n) => path.join(process.env.APPDATA, n, 'store.json'));
  files.push(cand.find((p) => fs.existsSync(p)) || cand[0]);
}

// 粗估：中文≈1 token/字，代码英文≈0.3 token/字符 → 混合取 0.4
const CHARS_PER_TOKEN = 2.5;

const pad = (s, w) => {
  let n = 0;
  for (const c of String(s)) n += c.charCodeAt(0) > 255 ? 2 : 1;
  return String(s) + ' '.repeat(Math.max(0, w - n));
};
const num = n => (n ? n.toLocaleString('en-US') : '-');
const M = n => (n / 1e6).toFixed(2) + 'M';

let grand = { req: 0, input: 0, output: 0, cached: 0, reason: 0, cost: 0, msgs: 0, estMsgs: 0, estChars: 0 };
const byDay = {}, byModel = {};
const rows = [];

for (const file of files) {
  if (!fs.existsSync(file)) { console.log('跳过（文件不存在）：' + file); continue; }
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { console.log('解析失败 ' + file + '：' + e.message); continue; }
  // 会话历史加密（隐私批次 6）：纯 node 解不开 → 明确跳过并说明，别把它当成「这个库没有会话」
  if (data && typeof data.sessionsEnc === 'string' && data.sessionsEnc) {
    console.log('跳过（会话历史已加密，纯 node 解不开；请在应用里取消「加密会话历史」后再跑）：' + file);
    continue;
  }
  const pricing = (data.settings && data.settings.pricing) || {};

  for (const s of data.sessions || []) {
    const r = { title: s.title || '未命名', msgs: 0, req: 0, input: 0, output: 0, cached: 0, cost: 0, imgs: 0, estChars: 0, estMsgs: 0, span: '-' };
    let t0 = Infinity, t1 = 0;

    for (const m of s.messages || []) {
      r.msgs++;
      const len = typeof m.content === 'string' ? m.content.length : (m.content ? JSON.stringify(m.content).length : 0);
      if (m.role === 'user' && Array.isArray(m.content) && m.content.some(c => c.type === 'image_url')) r.imgs++;

      if (m.usage) {
        r.req++;
        const inp = m.usage.prompt_tokens || 0, out = m.usage.completion_tokens || 0;
        r.input += inp; r.output += out;
        // 缓存命中口径与 chat-service.normalizeUsage / store 记账同一条回落链：
        // 归一后的 cache_prompt_tokens 优先，其次 DeepSeek 的 prompt_cache_hit_tokens，
        // 最后 OpenAI 系 prompt_tokens_details.cached_tokens。只认最后一种会把 DeepSeek 线整个记成 0。
        const rawHit = m.usage.cache_prompt_tokens != null ? m.usage.cache_prompt_tokens
          : (m.usage.prompt_cache_hit_tokens != null ? m.usage.prompt_cache_hit_tokens
            : ((m.usage.prompt_tokens_details && m.usage.prompt_tokens_details.cached_tokens) || 0));
        const cached = Math.min(inp, Number(rawHit) || 0); // 钳住：命中不可能超过总输入
        r.cached += cached;
        const p = pricing[m.model] || { input: 0, output: 0 };
        // 费用与 store.priceUsageRaws 同口径：命中×cacheInput + 未命中×input + 输出×output。
        // cacheInput 缺失回落全价（估高不估低）；全按未命中价算会把 DeepSeek 线虚高几倍。
        const ci = p.cacheInput != null ? p.cacheInput : (p.input || 0);
        const costOf = ((inp - cached) * (p.input || 0) + cached * ci + out * (p.output || 0)) / 1e6;
        r.cost += costOf;
        const mk = m.model || 'unknown';
        byModel[mk] = byModel[mk] || { req: 0, input: 0, output: 0, cached: 0, cost: 0 };
        byModel[mk].req++; byModel[mk].input += inp; byModel[mk].output += out;
        byModel[mk].cached = (byModel[mk].cached || 0) + cached;
        byModel[mk].cost += costOf;
        if (m.createdAt) {
          const d = new Date(m.createdAt).toISOString().slice(0, 10);
          byDay[d] = byDay[d] || { req: 0, input: 0, output: 0 };
          byDay[d].req++; byDay[d].input += inp; byDay[d].output += out;
          t0 = Math.min(t0, m.createdAt); t1 = Math.max(t1, m.createdAt);
        }
      } else if (len) {
        // 无 usage 记录的历史消息：按字符粗估输出量（输入量无法反推，不计）
        r.estChars += len; r.estMsgs++;
      }
    }
    if (t0 < Infinity) {
      const f = t => new Date(t).toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5);
      r.span = new Date(t0).toISOString().slice(5, 10) + ' ' + f(t0) + '~' + f(t1);
    }
    rows.push(r);
    grand.req += r.req; grand.input += r.input; grand.output += r.output;
    grand.cached += r.cached; grand.cost += r.cost; grand.msgs += r.msgs;
    grand.estChars += r.estChars; grand.estMsgs += r.estMsgs;
  }
}

rows.sort((a, b) => (b.input + b.output) - (a.input + a.output));
console.log('='.repeat(116));
console.log('数据源：' + files.join(' , '));
console.log('-'.repeat(116));
console.log(pad('会话', 36) + pad('消息', 6) + pad('请求', 6) + pad('输入token', 13) + pad('输出', 10) + pad('缓存命中', 12) + pad('费用', 10) + '时间');
for (const r of rows) {
  console.log(pad(r.title.slice(0, 17), 36) + pad(r.msgs, 6) + pad(r.req || '-', 6) + pad(num(r.input), 13) + pad(num(r.output), 10) + pad(num(r.cached), 12) + pad(r.cost ? r.cost.toFixed(2) + '元' : '0', 10) + r.span + (r.imgs ? ' 图' + r.imgs : ''));
}
console.log('-'.repeat(116));
console.log('总计：请求 ' + grand.req + ' 次 | 输入 ' + num(grand.input) + ' | 输出 ' + num(grand.output)
  + ' | 合计 ' + num(grand.input + grand.output) + ' (' + M(grand.input + grand.output) + ')'
  + ' | 缓存 ' + num(grand.cached) + ' (' + (grand.input ? Math.round(100 * grand.cached / grand.input) : 0) + '%)'
  + ' | 费用 ' + grand.cost.toFixed(2) + ' 元');
console.log('平均每请求：输入 ' + Math.round(grand.input / (grand.req || 1)).toLocaleString() + ' / 输出 ' + Math.round(grand.output / (grand.req || 1)).toLocaleString());

console.log('-'.repeat(116));
console.log('按模型：');
for (const [k, v] of Object.entries(byModel).sort((a, b) => b[1].input - a[1].input)) {
  console.log('  ' + pad(k, 30) + pad(v.req + '次', 7) + 'in ' + pad(M(v.input), 9) + 'out ' + pad(M(v.output), 8)
    + '缓存 ' + pad((v.input ? Math.round((v.cached || 0) / v.input * 100) : 0) + '%', 6) + '≈ ' + v.cost.toFixed(2) + ' 元');
}
console.log('按天：');
for (const [d, v] of Object.entries(byDay).sort()) {
  console.log('  ' + d + '  ' + pad(v.req + '次', 7) + 'in ' + pad(M(v.input), 9) + 'out ' + pad(M(v.output), 8) + '合计 ' + M(v.input + v.output));
}

if (wantChars && grand.estChars) {
  console.log('-'.repeat(116));
  console.log('未记录 usage 的消息（usage 功能上线前 / 导入的会话）：' + grand.estMsgs + ' 条，'
    + grand.estChars.toLocaleString() + ' 字符 ≈ ' + Math.round(grand.estChars / CHARS_PER_TOKEN).toLocaleString()
    + ' token（仅输出侧下限，输入侧重复上下文无法反推）');
}
console.log('='.repeat(116));
