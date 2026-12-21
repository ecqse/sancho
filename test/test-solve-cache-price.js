// test/test-solve-cache-price.js — 账单反算缓存命中单价（tools/solve-cache-price.js）纯 node 单测
// 夹具：临时 store.json，qwen4-max 两条带 usage 的请求（一条命中一条不命中）+ 一条窗口外 + 一条无 usage。
// 钉：反算算术全等 / 命中钳住 / pk 查价 / 窗口过滤 / 无命中=无解 / 负值=拒 / 缺价=拒 / 缺参=拒。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const tool = path.join(root, 'tools', 'solve-cache-price.js');
let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ok ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : '')); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sancho-solve-'));
const storeFile = path.join(tmp, 'store.json');
// 2026-01-02 本地中午：两条窗口内；2025-12-01：窗口外
const D = (y, mo, d) => new Date(y, mo - 1, d, 12, 0, 0).getTime();
const msg = (id, ts, usage, providerId) => ({ id, role: 'assistant', model: 'qwen4-max', providerId: providerId || '', createdAt: ts, usage });
fs.writeFileSync(storeFile, JSON.stringify({
  version: 3,
  settings: { pricing: { 'qwen4-max': { input: 10, output: 30, currency: 'CNY' } } },
  sessions: [{ id: 's1', messages: [
    msg('a', D(2026, 1, 2), { prompt_tokens: 1000000, completion_tokens: 100000, cache_prompt_tokens: 900000 }),
    msg('b', D(2026, 1, 3), { prompt_tokens: 500000, completion_tokens: 50000, prompt_tokens_details: { cached_tokens: 999999 } }), // 命中钳住 → 500000
    msg('c', D(2025, 12, 1), { prompt_tokens: 7777777, completion_tokens: 7777777 }), // 窗口外
    { id: 'd', role: 'assistant', model: 'qwen4-max', createdAt: D(2026, 1, 2) }, // 无 usage 跳过
    { id: 'e', role: 'assistant', model: 'deepseek-flash', createdAt: D(2026, 1, 2), usage: { prompt_tokens: 100, completion_tokens: 10 } }, // 窗口内别的模型 → 口径护栏
  ] }],
}), 'utf8');
// 窗口内合计：input 1.5M（命中 1.4M / 未命中 0.1M）out 0.15M
// 真 cacheInput=1 时账单 = (0.1*10 + 1.4*1 + 0.15*30) = 1+1.4+4.5 = 6.9 元
function run(args) {
  const r = spawnSync(process.execPath, [tool, '--file', storeFile, ...args], { encoding: 'utf8', windowsHide: true });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
{
  const r = run(['--model', 'qwen4-max', '--bill', '6.9', '--since', '2026-01-01', '--until', '2026-01-31']);
  check('[1] 反算全等：6.9 元 → cacheInput ≈ 1.0000', r.code === 0 && /cacheInput ≈ 1\.0000/.test(r.out), r.out.slice(-300));
  check('[1] 窗口过滤生效：请求 2 次（窗口外/无 usage 不算）', /请求 2 次/.test(r.out), r.out);
  check('[1] 命中钳住：命中 1,400,000', /命中 1,400,000/.test(r.out), r.out);
  check('[1] 占比说话：= 输入价的 10.0%', /输入价的 10\.0%/.test(r.out), r.out);
  check('[1] 口径护栏：窗口内别模型被点名（deepseek-flash×1）', /口径护栏/.test(r.out) && /deepseek-flash×1/.test(r.out), r.out);
}
{
  const r = run(['--model', 'qwen4-max', '--bill', '6.9']); // 不开窗 → 窗口外 7.7M 那条混进来 → 6.9 元账单对不上 → 负值护栏必须拦
  check('[2] 窗口/金额对不上（混入窗口外请求）→ 负值护栏拦住不瞎填', r.code === 1 && /请求 3 次/.test(r.out) && /反算值为负/.test(r.out), r.out.slice(-200));
}
{
  const r = run(['--model', 'qwen4-max', '--bill', '0.01', '--since', '2026-01-01']);
  check('[3] 账单过低 → 负值拒填', r.code === 1 && /反算值为负/.test(r.out), r.out.slice(-200));
}
{
  const r = run(['--model', 'qwen4-max', '--bill', '6.9', '--since', '2025-12-01', '--until', '2025-12-31']);
  check('[4] 窗口内只有无命中请求？该窗口只有 c（无命中）→ 无解明说', r.code === 1 && /命中输入为 0/.test(r.out), r.out.slice(-200));
}
{
  const r = run(['--model', 'no-such-model', '--bill', '1']);
  check('[5] 没请求 → 明说没有', r.code === 1 && /没有 no-such-model/.test(r.out), r.out.slice(-200));
}
{
  const r = run(['--model', 'qwen4-max']);
  check('[6] 缺 --bill → 拒', r.code === 1 && /--bill 必须是正数/.test(r.out), r.out.slice(-200));
}
{
  const r = run([]);
  check('[7] 缺 --model → 用法', r.code === 1 && /用法/.test(r.out), r.out.slice(-200));
}
{
  // pk 查价：ds::qwen4-max 配了另一份价，--provider ds 必须用它
  const f2 = path.join(tmp, 'store2.json');
  const data = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  data.settings.pricing['ds::qwen4-max'] = { input: 20, output: 60, currency: 'CNY' };
  data.sessions[0].messages[0].providerId = 'ds';
  fs.writeFileSync(f2, JSON.stringify(data), 'utf8');
  // ds 那条：input 1M 命中 0.9M out 0.1M → 账单 = 0.1*20 + 0.9*x + 0.1*60；x=2 → 2+1.8+6=9.8
  const r = spawnSync(process.execPath, [tool, '--file', f2, '--model', 'qwen4-max', '--provider', 'ds', '--bill', '9.8', '--since', '2026-01-01'], { encoding: 'utf8', windowsHide: true });
  const out = (r.stdout || '') + (r.stderr || '');
  check('[8] pk 查价：--provider ds 用 ds:: 键且反算 ≈ 2.0000', r.status === 0 && /查价键：ds::qwen4-max/.test(out) && /cacheInput ≈ 2\.0000/.test(out), out.slice(-300));
}
{
  // 账单 20 元 > 全价上限 19.5（1.5*10+0.15*30）→ 反算 ≈10.36 > input 10 → 负折扣护栏必须拦
  const r = run(['--model', 'qwen4-max', '--bill', '20', '--since', '2026-01-01', '--until', '2026-01-31']);
  check('[9] 反算比未命中价还贵（负折扣）→ 拒填并提示核对真实单价', r.code === 1 && /还贵/.test(r.out), r.out.slice(-250));
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log('SOLVE-CACHE-PRICE TEST pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
