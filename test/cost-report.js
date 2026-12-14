// 一次性成本体检：直接读 store.json，按天/模型/会话聚合 tokens 与费用，
// 并抓出"历史雪球"元凶（工具结果长文本、超长会话）。只打印摘要，不打印原文。
const fs = require('fs');
const path = require('path');
const os = require('os');

const STORE = process.argv[2] || path.join(os.homedir(), 'AppData', 'Roaming', 'mini-chat', 'store.json');
const st = JSON.parse(fs.readFileSync(STORE, 'utf8'));
const P = st.settings.pricing || {};
const cur = st.settings.model || '';

function price(m) { return P[m] || { input: 0, output: 0 }; }
function cost(m, i, o) { const p = price(m); return i / 1e6 * p.input + o / 1e6 * p.output; }

const byDay = {}, byModel = {}, bySess = [];
let ti = 0, to = 0, tc = 0, nMsg = 0, nUsage = 0;
let toolBlob = 0, toolBlobBytes = 0, bigBlob = [];

for (const s of st.sessions || []) {
  let si = 0, so = 0, sc = 0, sn = 0, sTools = 0, sToolBytes = 0, last = 0;
  for (const m of s.messages || []) {
    const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
    const bytes = txt.length;
    if (m.role === 'tool') { sTools++; sToolBytes += bytes; toolBlob++; toolBlobBytes += bytes; }
    else if (bytes > 8000) bigBlob.push({ s: s.title, role: m.role, kb: +(bytes / 1024).toFixed(1) });
    if (!m.usage) continue;
    nUsage++;
    const i = m.usage.prompt_tokens || 0, o = m.usage.completion_tokens || 0;
    const model = m.model || cur;
    const c = cost(model, i, o);
    const d = new Date(m.createdAt || Date.now()).toISOString().slice(0, 10);
    byDay[d] = byDay[d] || { i: 0, o: 0, c: 0, n: 0 };
    byDay[d].i += i; byDay[d].o += o; byDay[d].c += c; byDay[d].n++;
    byModel[model] = byModel[model] || { i: 0, o: 0, c: 0, n: 0 };
    byModel[model].i += i; byModel[model].o += o; byModel[model].c += c; byModel[model].n++;
    si += i; so += o; sc += c; sn++; last = Math.max(last, i);
    ti += i; to += o; tc += c; nMsg++;
  }
  bySess.push({ title: (s.title || '?').slice(0, 22), n: sn, i: si, o: so, c: sc, msgs: (s.messages || []).length, tools: sTools, toolKB: +(sToolBytes / 1024).toFixed(0), maxIn: last });
}

const f = n => '¥' + n.toFixed(2);
const k = n => (n / 1000).toFixed(1) + 'k';

console.log('== 当前模型:', cur, '| 会话数:', (st.sessions || []).length, '| 带 usage 消息:', nUsage);
console.log('\n== 按天 ==');
for (const d of Object.keys(byDay).sort()) {
  const x = byDay[d];
  console.log(`${d}  in ${k(x.i).padStart(8)}  out ${k(x.o).padStart(7)}  ${f(x.c).padStart(9)}  请求 ${x.n}`);
}
console.log('\n== 按模型 ==');
for (const m of Object.keys(byModel).sort((a, b) => byModel[b].c - byModel[a].c)) {
  const x = byModel[m], p = price(m);
  console.log(`${m.padEnd(28)} in ${k(x.i).padStart(8)} out ${k(x.o).padStart(7)}  ${f(x.c).padStart(9)}  (${x.n} 次, 单价 ${p.input}/${p.output})`);
}
console.log('\n== 按会话 Top12（费用） ==');
for (const s of bySess.sort((a, b) => b.c - a.c).slice(0, 12)) {
  console.log(`${s.title.padEnd(24)} ${f(s.c).padStart(9)}  请求${String(s.n).padStart(4)}  峰值in ${String(s.maxIn).padStart(7)}  工具结果 ${s.toolKB}KB/${s.tools}条`);
}
console.log('\n== 合计 ==', `in ${k(ti)}  out ${k(to)}  ${f(tc)}  请求 ${nMsg}`);
console.log('== 历史雪球指标 ==');
console.log('tool 消息总数', toolBlob, '累计', (toolBlobBytes / 1024).toFixed(0) + 'KB（这些每轮都随历史重发）');
console.log('>8KB 的单条消息:', bigBlob.length, bigBlob.slice(0, 8).map(b => `${b.role}:${b.kb}KB`).join(' '));
const avg = bySess.filter(s => s.n).reduce((a, s) => a + s.maxIn, 0) / Math.max(1, bySess.filter(s => s.n).length);
console.log('平均峰值输入 tokens/请求:', avg.toFixed(0), '（>15000 说明历史没截断或工具结果没瘦身）');
console.log('带 usage 的请求数:', nMsg, '| 平均每请求 in:', nMsg ? (ti / nMsg).toFixed(0) : 0, 'out:', nMsg ? (to / nMsg).toFixed(0) : 0);
