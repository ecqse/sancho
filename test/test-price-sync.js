// test/test-price-sync.js — 「同步官方价」全链路单测（2026-12「每次新出的模型都要手动改」）
//   node test/test-price-sync.js
//
// 三段分工各测各的，但口径必须一致：
//   [1] shared/aliyun-pricing 纯解析：喂**照官方页结构缩写的 HTML 夹具**（rowspan/colspan/
//       原价+限时折扣/思考列/Omni 多模态列/北京·国际双表），钉「首档、原价、非思考、只北京」；
//   [2] main/price-sync 拉取+合并：桩 fetch（不出网），钉「只补缺键、用户价不动、失败要说话、
//       超时/改版不假成功」；
//   [3] renderer privacy-usage.syncOfficialPricing：记录式 DOM 桩（同 test-privacy-usage 手法），
//       钉「失败不清草稿、成功重画、防连点、状态行说话」。
// 纪律（陷阱 19）：FAIL 行同时写 stderr。
const path = require('path');
const AP = require(path.join(__dirname, '..', 'src', 'shared', 'aliyun-pricing.js'));
const PS = require(path.join(__dirname, '..', 'src', 'main', 'price-sync.js'));

let pass = 0;
const fails = [];
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log('  ok  ' + name); return; }
  const line = 'FAIL ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '');
  fails.push(line);
  console.log(line);
  console.error(line);
};

/* ---------------- [1] 纯解析 ---------------- */
console.log('\n[1] 官方定价页解析（HTML 夹具，不出网）');

// 照官方页结构缩写：北京小节 id=华北2-北京-N；表头两行（rowspan/colspan）；
// qwen4-max 首档 10/30 + 超档行（不许覆盖首档）；qwen3.7-plus「原价2元 限时8折」；
// 思考/非思考双输出列；国际表同名模型不同价（不许进账）。
const FIXTURE = `
<div>页面杂项 <table><tr><td>不在北京小节里的表</td><td>999元</td></tr></table></div>
<section id="华北2-北京" class="section"><h4>华北2（北京）</h4>
<table><colgroup></colgroup><thead>
<tr><th rowspan="2"><p>模型 ID（Model ID）</p></th><th rowspan="2"><p>服务部署范围</p></th><th rowspan="2"><p>单次请求的输入<span>Token</span>范围</p></th><th rowspan="2"><p>输入单价（每百万<span>Token</span>）</p></th><th colspan="2"><p>输出单价（每百万<span>Token</span>）</p></th><th rowspan="2"><p>免费额度</p></th></tr>
<tr><th><p>非思考模式</p></th><th><p>思考模式（思维链+回答）</p></th></tr>
</thead><tbody>
<tr><td rowspan="2"><p>qwen4-max</p><blockquote><p>上下文缓存享有折扣</p></blockquote></td><td rowspan="2"><p>中国内地</p></td><td><p>0&lt;Token≤1M</p></td><td><p>10<span></span>元</p></td><td><p>30<span></span>元</p></td><td><p>30<span></span>元</p></td><td><p>100万Token</p></td></tr>
<tr><td><p>1M&lt;Token≤4M</p></td><td><p>20元</p></td><td><p>60元</p></td><td><p>60元</p></td><td><p>-</p></td></tr>
<tr><td><p>qwen3.7-plus</p><blockquote><p>当前能力等同于 qwen3.7-plus-2026-05-26</p></blockquote></td><td><p>中国内地</p></td><td><p>0&lt;Token≤256K</p></td><td><p>原价<span></span>2<span></span>元<strong>限时8折</strong></p></td><td><p>原价8元 限时8折</p></td><td><p>原价8元</p></td><td><p>100万Token</p></td></tr>
<tr><td><p>qwen-free</p></td><td><p>中国内地</p></td><td><p>0&lt;Token≤1M</p></td><td><p>0元</p></td><td><p>0元</p></td><td><p>0元</p></td><td><p>-</p></td></tr>
<tr><td><p>qwen-broken</p></td><td><p>中国内地</p></td><td><p>0&lt;Token≤1M</p></td><td><p>见控制台</p></td><td><p>见控制台</p></td><td><p>-</p></td><td><p>-</p></td></tr>
</tbody></table></section>
<section id="华北2-北京-5"><h4>华北2（北京）</h4>
<table><thead>
<tr><th rowspan="2"><strong>模型 ID（Model ID）</strong></th><th colspan="2"><strong>输入单价（每百万Token）</strong></th><th colspan="2"><strong>输出单价（每百万Token）</strong></th></tr>
<tr><th><strong>文本/图片/视频</strong></th><th><strong>音频</strong></th><th><strong>文本</strong></th><th><strong>音频</strong></th></tr>
</thead><tbody>
<tr><td><p>qwen3.5-omni-plus</p></td><td><p>7元</p></td><td><p>53元</p></td><td><p>40元</p></td><td><p>213元</p></td></tr>
</tbody></table></section>
<section id="国际-新加坡"><table><thead>
<tr><th>模型 ID（Model ID）</th><th>输入单价（每百万Token）</th><th>输出单价（每百万Token）</th></tr>
</thead><tbody>
<tr><td><p>qwen4-max</p></td><td><p>15.74元</p></td><td><p>47.22元</p></td></tr>
<tr><td><p>qwen-intl-only</p></td><td><td><p>9元</p></td><td><p>9元</p></td></tr>
</tbody></table></section>`;

{
  const p = AP.parseAliyunPricing(FIXTURE);
  ok(p['qwen4-max'] && p['qwen4-max'].input === 10 && p['qwen4-max'].output === 30, 'rowspan 展开 + 首档：qwen4-max 10/30（超档 20/60 不许覆盖）', p['qwen4-max']);
  ok(p['qwen4-max'].tier.indexOf('1M') >= 0 && p['qwen4-max'].note.indexOf('原价') >= 0, 'tier/note 说清口径（首档+原价+折扣未计）', p['qwen4-max']);
  ok(p['qwen3.7-plus'] && p['qwen3.7-plus'].input === 2 && p['qwen3.7-plus'].output === 8, '「原价2元 限时8折」取原价 2/8（折扣会过期，写死就是错账）', p['qwen3.7-plus']);
  ok(p['qwen-free'] && p['qwen-free'].input === 0 && p['qwen-free'].output === 0, '0 元是合法价（免费模型），不是解析失败', p['qwen-free']);
  ok(!p['qwen-broken'], '价格列解析不出（「见控制台」）→ 跳过不编价', p['qwen-broken']);
  ok(p['qwen3.5-omni-plus'] && p['qwen3.5-omni-plus'].input === 7 && p['qwen3.5-omni-plus'].output === 40, 'Omni 多模态表：取文本入 7 / 文本出 40（音频 53/213 不掺）', p['qwen3.5-omni-plus']);
  ok(!p['qwen-intl-only'], '国际小节的模型不进账（部署范围不同价不同）', Object.keys(p));
  ok(Object.keys(p).length === 4, '恰好 4 个模型（小节外的表/坏行/国际行都不算）', Object.keys(p));
  const empty = AP.parseAliyunPricing('<html><body>改版了，什么表都没有</body></html>');
  ok(Object.keys(empty).length === 0, '页面改版 → 空表（调用方据此报错，不假成功）', empty);
  ok(Object.keys(AP.parseAliyunPricing('')).length === 0 && Object.keys(AP.parseAliyunPricing(null)).length === 0, '空/坏输入不炸');
}
{
  ok(AP.priceOf('原价 2 元 限时8折') === 2 && AP.priceOf('12元') === 12 && AP.priceOf('0.3元') === 0.3, 'priceOf：第一个「数字+元」');
  ok(AP.priceOf('100万Token') === null && AP.priceOf('-') === null && AP.priceOf('') === null, 'priceOf：免费额度/占位符不是价');
  ok(AP.modelIdOf('qwen4-max 上下文缓存享有折扣') === 'qwen4-max', 'modelIdOf：快照说明跟在后面也取得出 id');
  ok(AP.modelIdOf('模型 ID（Model ID）') === null && AP.modelIdOf('') === null, 'modelIdOf：中文表头/空串不认');
  ok(AP.cellText('<p>2<span class="x"></span>元</p>') === '2元' && AP.cellText('0&lt;Token≤1M') === '0<Token≤1M', 'cellText：剥标签+解实体+压空白');
}

/* ---------------- [2] 拉取 + 合并（桩 fetch，不出网） ---------------- */
console.log('\n[2] price-sync：只补缺键 / 失败要说话');

const resOf = (body, status) => ({ ok: (status || 200) < 400, status: status || 200, text: async () => body });
const fetchOk = async () => resOf(FIXTURE);

function fakeStore(pricing) {
  const s = { settings: { pricing }, saved: 0 };
  return {
    get: () => s,
    setSettings(patch) { Object.assign(s.settings, patch); s.saved++; },
    state: s,
  };
}

(async () => {
  {
    const st = fakeStore({
      'qwen4-max': { input: 99, output: 99, currency: 'CNY', note: '用户自配（中转价）' },
      'my-alias': { input: 1, output: 1, currency: 'CNY' },
    });
    const r = await PS.syncPricing(st, fetchOk);
    ok(r.ok === true && r.added.length === 3 && r.skipped === 1, '补 3 缺键（3.7-plus/free/omni），qwen4-max 已存在跳过', r);
    ok(st.state.settings.pricing['qwen4-max'].input === 99 && st.state.settings.pricing['qwen4-max'].note === '用户自配（中转价）', '用户改过的价一分不动（99/99 不许被官方 10/30 冲掉）', st.state.settings.pricing['qwen4-max']);
    ok(st.state.settings.pricing['my-alias'] && st.state.settings.pricing['qwen3.7-plus'].input === 2, '自定义键保留 + 新键进表落盘', Object.keys(st.state.settings.pricing));
    ok(st.state.saved === 1, '有新增才落盘（一次 setSettings）', st.state.saved);
  }
  {
    const st = fakeStore({ 'qwen4-max': { input: 99, output: 99 }, 'qwen3.7-plus': { input: 2, output: 8 }, 'qwen-free': { input: 0, output: 0 }, 'qwen3.5-omni-plus': { input: 7, output: 40 } });
    const r = await PS.syncPricing(st, fetchOk);
    ok(r.ok === true && r.added.length === 0 && r.skipped === 4, '全都在表里 → ok 且零新增（「没有新增」不是失败）', r);
    ok(st.state.saved === 0, '零新增不落盘（不空写一遍 settings）', st.state.saved);
  }
  {
    /* 快照过滤（2026-12 计量第三刀，用户「不还是一堆我用都没用过的模型摆着」）：
       官方页把每个主力型号的历史快照全列出来，旧「只补缺键」把它们全灌进用户表。
       新纪律：带日期的快照键默认不补；用户表里已有的快照键（真在用）一分不动。 */
    const SNAP_FIXTURE = FIXTURE.replace('<tr><td><p>qwen-free</p>',
      '<tr><td><p>qwen-plus-2025-01-25</p></td><td><p>中国内地</p></td><td><p>0&lt;Token≤1M</p></td><td><p>0.8元</p></td><td><p>2元</p></td><td><p>2元</p></td><td><p>-</p></td></tr>\n<tr><td><p>qwen-free</p>');
    const st = fakeStore({ 'qwen-plus-2025-07-14': { input: 0.8, output: 2, currency: 'CNY', note: '我真在用这个快照' } });
    const r = await PS.syncPricing(st, async () => resOf(SNAP_FIXTURE));
    ok(r.ok === true && !r.added.includes('qwen-plus-2025-01-25'), '带日期的快照键默认不补（不往表里灌没用的键）', r.added);
    ok(r.skippedSnapshots === 1, 'skippedSnapshots 单列报数（状态行要说话）', r);
    ok(r.added.includes('qwen4-max') && r.added.includes('qwen3.7-plus'), '主力型号照补（过滤只认日期尾巴，不误伤）', r.added);
    ok(st.state.settings.pricing['qwen-plus-2025-07-14'].note === '我真在用这个快照', '表里已有的快照键一分不动（用户真在用的账）', st.state.settings.pricing['qwen-plus-2025-07-14']);
    ok(!st.state.settings.pricing['qwen-plus-2025-01-25'], '没补的快照键确实没进表', Object.keys(st.state.settings.pricing));
  }
  {
    const st = fakeStore({});
    const r = await PS.syncPricing(st, async () => { throw new Error('fetch failed'); });
    ok(r.ok === false && /fetch failed/.test(r.error) && st.state.saved === 0, '网络错 → ok:false 带原因，价目表一字不动', r);
  }
  {
    const st = fakeStore({});
    const r = await PS.syncPricing(st, async () => resOf('', 503));
    ok(r.ok === false && /503/.test(r.error), 'HTTP 503 → 报状态码', r);
  }
  {
    const st = fakeStore({});
    const r = await PS.syncPricing(st, async () => resOf('<html>改版了</html>'));
    ok(r.ok === false && /改版/.test(r.error) && st.state.saved === 0, '解析出 0 个模型 → 报「可能已改版」，绝不假成功', r);
  }
  {
    // 超时：真等 20s 不现实，这里只钉两件事——①超时常量存在且合理；②AbortError 走「超时」文案。
    // 真·20s 到点触发 abort 的路径留给 e2e（AbortController 接线在 fetchOfficialPricing 源码里）。
    ok(PS.TIMEOUT_MS === 20000, '超时常量 20s（有超时，不无限等）', PS.TIMEOUT_MS);
    const r2 = await PS.fetchOfficialPricing(async () => { const e = new Error('x'); e.name = 'AbortError'; throw e; });
    ok(r2.ok === false && /超时/.test(r2.error), 'AbortError → 说「超时」而不是裸报错', r2);
  }

  /* ---------------- [3] 渲染层 syncOfficialPricing ---------------- */
  console.log('\n[3] 看板按钮：失败不清草稿 / 成功重画 / 防连点');
  const PU = require(path.join(__dirname, '..', 'src', 'renderer', 'privacy-usage.js'));

  // 最小 DOM 桩：只造这条链路摸到的节点（状态行/按钮/看板五格/编辑器）。
  function miniDom() {
    const nodes = new Map();
    function el(tag) {
      const n = {
        tagName: (tag || 'div').toUpperCase(), children: [], dataset: {}, style: {}, value: '', textContent: '',
        disabled: false, _cls: new Set(), _html: '', _listeners: {},
        classList: { add: (c) => n._cls.add(c), remove: (c) => n._cls.delete(c), contains: (c) => n._cls.has(c) },
        set className(v) { n._cls = new Set(String(v).split(/\s+/).filter(Boolean)); },
        get className() { return [...n._cls].join(' '); },
        set innerHTML(v) { n._html = String(v); n.children.length = 0; },
        get innerHTML() { return n._html; },
        appendChild(c) { n.children.push(c); c.parentNode = n; return c; },
        insertBefore(c, ref) { const i = n.children.indexOf(ref); i >= 0 ? n.children.splice(i, 0, c) : n.children.push(c); c.parentNode = n; return c; },
        removeChild(c) { const i = n.children.indexOf(c); if (i >= 0) n.children.splice(i, 1); return c; },
        remove() { if (n.parentNode) n.parentNode.removeChild(n); },
        querySelector() { return el('input'); }, // pricingRow 内部接线用；本组不深究行内结构
        querySelectorAll() { return []; },
        addEventListener(t, fn) { (n._listeners[t] = n._listeners[t] || []).push(fn); },
        setAttribute() {}, showModal() { n._shown = (n._shown || 0) + 1; }, close() {},
      };
      return n;
    }
    for (const id of ['sync-pricing', 'pricing-status', 'usage-dialog', 'usage-total-input', 'usage-total-output', 'usage-total-cost', 'usage-chart', 'usage-top', 'usage-models', 'pricing-editor']) nodes.set(id, el('div'));
    const doc = { createElement: el, getElementById: (id) => nodes.get(id) || null, querySelector: (s) => nodes.get(String(s).replace(/^#/, '')) || null, querySelectorAll: () => [], addEventListener: () => {} };
    return { doc, nodes, $: (s) => doc.querySelector(s) };
  }
  const stats = (pricing) => ({ totalInput: 100, totalOutput: 50, totalCost: 1, byDay: {}, bySession: {}, byModel: {}, pricing });
  const tick = () => new Promise((r) => setTimeout(r, 0));

  {
    const d = miniDom();
    const st = { settings: { pricing: {} } };
    let calls = 0;
    PU.configure({ document: d.doc, $: d.$, state: st, api: {
      syncPricing: () => { calls++; return Promise.resolve({ ok: false, error: '拉取官方定价页失败：fetch failed' }); },
      getUsageStats: () => Promise.resolve(stats({})),
    }, escapeHtml: (s) => String(s) });
    await PU.syncOfficialPricing();
    ok(calls === 1 && /同步失败：.*fetch failed/.test(d.nodes.get('pricing-status').textContent), '失败 → 状态行说原因', d.nodes.get('pricing-status').textContent);
    ok(d.nodes.get('sync-pricing').disabled === false && d.nodes.get('sync-pricing').textContent === '同步官方价', '失败后按钮复原（可重试）');
    ok(d.nodes.get('usage-dialog')._shown === undefined, '失败不重画看板（草稿/编辑器原样保留）');
  }
  {
    const d = miniDom();
    const st = { settings: { pricing: {} } };
    const merged = { 'qwen4-max': { input: 10, output: 30, note: '官方同步' } };
    PU.configure({ document: d.doc, $: d.$, state: st, api: {
      syncPricing: () => Promise.resolve({ ok: true, added: ['qwen4-max'], skipped: 3, total: 4 }),
      getUsageStats: () => Promise.resolve(stats(merged)),
    }, escapeHtml: (s) => String(s) });
    await PU.syncOfficialPricing();
    ok(/已补 1 个模型/.test(d.nodes.get('pricing-status').textContent) && /一分未动/.test(d.nodes.get('pricing-status').textContent), '成功 → 报新增数 + 声明已有价未动', d.nodes.get('pricing-status').textContent);
    ok(d.nodes.get('usage-dialog')._shown === 1, '成功后重画看板（历史账按新价重算）');
    ok(d.nodes.get('pricing-editor').children.length >= 1, '编辑器按已落盘表重画（草稿被替换是有意语义）');
  }
  {
    const d = miniDom();
    const st = { settings: { pricing: {} } };
    let release;
    const gate = new Promise((r) => { release = r; });
    let calls = 0;
    PU.configure({ document: d.doc, $: d.$, state: st, api: {
      syncPricing: () => { calls++; return gate.then(() => ({ ok: true, added: [], skipped: 4, total: 4 })); },
      getUsageStats: () => Promise.resolve(stats({})),
    }, escapeHtml: (s) => String(s) });
    const p1 = PU.syncOfficialPricing();
    await tick();
    ok(d.nodes.get('sync-pricing').disabled === true && /同步中/.test(d.nodes.get('sync-pricing').textContent), '在途：按钮禁用+转圈文案');
    await PU.syncOfficialPricing(); // 连点
    ok(calls === 1, '连点不并发（第二次直接返回）', calls);
    release(); await p1;
    ok(/都已在表里/.test(d.nodes.get('pricing-status').textContent), '零新增也是成功（「没有新增」不是失败）', d.nodes.get('pricing-status').textContent);
  }

  console.log('\nPRICE-SYNC-TEST pass=' + pass + ' fail=' + fails.length);
  if (fails.length) { process.exitCode = 1; fails.forEach((l) => console.error(l)); }
})();
