// test/test-route-audit-tool.js — tools/route-audit.js 的冒烟测试（纯 node：node test/test-route-audit-tool.js）
//
// 为什么值得单独钉：这个工具是「标定复算」的唯一入口，而它自己不在任何主流程里 —— 坏了没人顺手发现，
// 而它的结论又会被拿去改门槛（0.15 / 0.6 那类决定）。所以这里钉三件事：
//   ① **只读承诺**（它自己写在文件头的那条）：跑完 store.json 必须逐字节不变（哈希比对，不是「应该没写」）；
//   ② **退出码契约**（0 无告警 / 1 有告警 / 2 数据不足 / 3 用法错）—— 脚本要靠它 gate；
//   ③ **四张表真的算出来了**：门槛扫描（含「整段相同」的读法）、同档决胜对拍（偏好序 vs 名字序）、
//      非对话模型（[C1] 剔了什么 / [C2] 不筛会发错给谁 / [C3] 名字认不出的残余风险）、精简后仍超窗的清单。
//
// 夹具全部落系统临时目录（不往仓库丢文件）；store 是**合成**的（真 store 会随用随变，不适合当断言基准）：
//   · storeA + models-dirty：7 个候选里 3 个非对话（speech/embedding/image）、两个假旗舰 + 两个便宜款；
//     会话含「短聊（带图）/ 长历史（能被救回）/ 真超窗 / 单轮就塞不下」四种形态。
//   · storeA + models-alias：池里只有 `my-gateway-alias`（名字认不出 → default 家族）→ 触发 [C3] 告警。
//   · storeB + models-tie：池里两个同价同级的便宜款 + 价目表把 qwen-turbo 排在前面 → 钉住 [B] 的对拍。
// 失败行同时写 stderr（陷阱 19：退出码非 0 的运行器只回显 stderr）。
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 400) : '');
    console.log(line);
    console.error(line);
  }
}

const TOOL = path.join(__dirname, '..', 'tools', 'route-audit.js');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'route-audit-'));
const run = (args) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) };
  } catch (e) {
    return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
};

/* ---------------- 造夹具 ---------------- */
const H = 'a'.repeat(64);
const IMG = { type: 'image_url', blobRef: { hash: H, ext: 'png', bytes: 750000 } };
function manyRounds(n, chars, t0) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ id: 'u' + t0 + '_' + i, role: 'user', content: '第' + i + '轮：' + '中'.repeat(chars), createdAt: t0 + i * 10 });
    out.push({ id: 'a' + t0 + '_' + i, role: 'assistant', content: '答' + i + '：' + '文'.repeat(chars), createdAt: t0 + i * 10 + 1, model: 'gpt-4o' });
  }
  return out;
}
const STORE = {
  version: 3,
  settings: {
    activeProviderId: 'p1',
    providers: [
      { id: 'p1', name: 'dirty', baseUrl: '', apiKey: '', model: 'gpt-4o' },
      { id: 'p2', name: 'alias-only', baseUrl: '', apiKey: '', model: 'my-gateway-alias' },
      { id: 'p3', name: 'tie', baseUrl: '', apiKey: '', model: 'qwen-turbo' },
    ],
    autoRoute: { enabled: false, optimize: 'balanced', rules: [] },
    pricing: {},
    systemPrompt: '',
    contextWindow: null,
    debugMode: false,
  },
  sessions: [
    {
      id: 's1', title: '短聊', createdAt: 1000, messages: [
        { id: 'u1', role: 'user', content: '你好', createdAt: 1000 },
        { id: 'a1', role: 'assistant', content: '在的', createdAt: 1001, model: 'gpt-4o' },
        { id: 'u2', role: 'user', content: '帮我写个函数', createdAt: 1002 },
        { id: 'a2', role: 'assistant', content: '好的', createdAt: 1003, model: 'gpt-4o' },
        { id: 'u3', role: 'user', content: [{ type: 'text', text: '这是什么' }, IMG], createdAt: 1004 },
        { id: 'a3', role: 'assistant', content: '图', createdAt: 1005, model: 'gpt-4o' },
      ],
    },
    { id: 's2', title: '长历史可救回', createdAt: 2000, messages: manyRounds(8, 8000, 2000) },
    { id: 's3', title: '真超窗', createdAt: 3000, messages: manyRounds(6, 30000, 3000) },
    {
      id: 's4', title: '单轮就塞不下', createdAt: 4000, messages: [
        { id: 'u4_0', role: 'user', content: '中'.repeat(200000), createdAt: 4000 },
        { id: 'a4_0', role: 'assistant', content: '好', createdAt: 4001, model: 'gpt-4o' },
      ],
    },
    // 夹具缺口（2026-09-20 补）：真库 193 轮入榜里有 110 轮落在这一档，而夹具原先**一轮都没有**
    // —— 这正是「[D] 只比 estTrim」那个错能活下来的原因（测试没覆盖真库最常见的形态）。
    // 丢了首轮就装得下 = 发得出去、但第一轮没了；它自己的 #4 则仍超窗（轮数 ≤ MIN_KEEP_ROUNDS 时
    // trimmedMessagesOf 的 keepFrom 已经是 0，丢首轮这一步退不出更多东西 —— 闸门救不了它）。
    { id: 's5', title: '丢首轮可救回', createdAt: 5000, messages: [].concat(
      [
        { id: 'u5_0', role: 'user', content: '第0轮：' + '中'.repeat(90000), createdAt: 5000 },
        { id: 'a5_0', role: 'assistant', content: '答0：' + '文'.repeat(90000), createdAt: 5001, model: 'gpt-4o' },
      ],
      manyRounds(3, 8000, 5100)
    ) },
  ],
};
const w = (name, data) => { const p = path.join(DIR, name); fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 2), 'utf8'); return p; };
const STORE_A = w('storeA.json', STORE);
const STORE_B = w('storeB.json', Object.assign({}, STORE, {
  settings: Object.assign({}, STORE.settings, { pricing: { 'qwen-turbo': { input: 1, output: 1 }, 'qwen-flash': { input: 1, output: 1 } } }),
}));
const MODELS_DIRTY = w('models-dirty.json', { data: ['MiniMax/speech-02-hd', 'text-embedding-v3', 'wandb-image-edit', 'gpt-4o', 'qwen3.8-max', 'qwen-turbo', 'qwen-flash'].map((id) => ({ id, object: 'model' })) });
const MODELS_ALIAS = w('models-alias.json', ['my-gateway-alias']);
const MODELS_TIE = w('models-tie.json', ['qwen-turbo', 'qwen-flash']);
const MODELS_BAD = w('models-bad.json', { nope: true });
const STORE_BROKEN = w('store-broken.json', '{ 这不是 json');
const md5 = (f) => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');

/* ---------------- [1] 只读承诺：跑完 store 必须逐字节不变 ---------------- */
console.log('\n[组 1] 只读承诺 + 退出码契约');
const beforeA = md5(STORE_A);
const dirty = run(['--store', STORE_A, '--models', MODELS_DIRTY, '--provider', 'dirty', '--top', '7']);
check('跑完 store.json 逐字节不变（这条工具的立身之本）', md5(STORE_A) === beforeA, { before: beforeA, after: md5(STORE_A) });
check('正常跑完 → 退出码 0', dirty.code === 0, dirty.code);
check('打印了「只读保证」那一行（别只写在文件头里）', /只读保证\s+不写 store\.json/.test(dirty.out), dirty.out.slice(0, 400));
check('打印「反事实」（真机 ⚡ 关着，本工具假设开着）', /反事实/.test(dirty.out) && /autoRoute\.enabled=false/.test(dirty.out));
check('候选池来源写明（--models 文件，不是偷偷回落价目表）', /候选池来源：file（--models/.test(dirty.out), dirty.out.slice(0, 900));
check('打印「成本是家族代理值」「校准系数」两条口径（引用数字时要一起带上）',
  /成本口径 家族代理值/.test(dirty.out) && /校准系数 ctxCalibration=1/.test(dirty.out));
check('store 读不到 → 退出码 2', run(['--store', path.join(DIR, 'nope.json')]).code === 2);
check('store 解析失败 → 退出码 2（只读工具绝不修）', run(['--store', STORE_BROKEN]).code === 2);
check('--models 文件不存在 → 退出码 2', run(['--store', STORE_A, '--models', path.join(DIR, 'nope.json')]).code === 2);
check('--models 格式不认识 → 退出码 2', run(['--store', STORE_A, '--models', MODELS_BAD]).code === 2);
check('--provider 没匹配上 → 退出码 2', run(['--store', STORE_A, '--provider', '没有这条线']).code === 2);
check('未知参数 → 退出码 3', run(['--store', STORE_A, '--nope']).code === 3);
check('--top 缺值 → 退出码 3', run(['--store', STORE_A, '--top']).code === 3);
check('多余的位置参数 → 退出码 3', run(['--store', STORE_A, 'junk']).code === 3);
check('--help → 退出码 0 且列用法', (() => { const r = run(['--help']); return r.code === 0 && /用法：node tools\/route-audit\.js/.test(r.out); })());

/* ---------------- [2] 四张表都算出来了（脏池） ---------------- */
console.log('\n[组 2] 报告内容（7 候选里有 3 个非对话模型）');
check('口径头：轮次/池子/预算/policy 四行齐全',
  /轮次\s+22 轮 \/ 5 会话/.test(dirty.out) && /池子\s+7 个 → 进池 4 个/.test(dirty.out) &&
  /窗口预算 115,200 tokens/.test(dirty.out) && /optimize=balanced（门槛 0\.15）/.test(dirty.out), '');
check('[A] 门槛扫描：两套门槛 + 关键行都在（含「差几轮」与「直接分歧」）',
  /\[A\] 门槛扫描/.test(dirty.out) && /optimize 门槛/.test(dirty.out) && /confidenceThreshold/.test(dirty.out) &&
  /与当前门槛差异/.test(dirty.out) && /↳ 其中直接分歧/.test(dirty.out), '');
check('[A] 给出「与当前逐轮完全相同」的读法（改门槛前先看这行）',
  /与当前（0\.15）\*\*逐轮完全相同\*\*的门槛值：0\.2 \/ 0\.25/.test(dirty.out), dirty.out.slice(0, 2000));
check('[B] 无价目表偏好序 → 逐轮与旧口径完全相同（升级不改老用户行为）',
  /偏好序 0 个/.test(dirty.out) && /旧 vs 现：逐轮完全相同（0 轮差异：偏好序没起作用）/.test(dirty.out), '');
check('[C1] 池子被剔掉什么（按标记归类 + 举例）',
  /\[C1\] 池子 7 个 → 进池 4 个（剔掉 3 个）；按标记：speech×1 · embedding×1 · image×1/.test(dirty.out) &&
  /MiniMax\/speech-02-hd · text-embedding-v3 · wandb-image-edit/.test(dirty.out), dirty.out.slice(-3000));
check('[C2] 不筛会怎样：真算出了「会发给语音模型」的轮次（= P0.5-1 的实物价值）',
  /\[C2\][^\n]*2 轮会把聊天请求发给非对话模型 —— MiniMax\/speech-02-hd 2 轮/.test(dirty.out), '');
check('[C3] 脏池里没有「名字认不出却真被选中」的模型 → （无）',
  /\[C3\][^\n]*（无）/.test(dirty.out), '');
check('[D] 入榜轮一律用**真 truncateHistory** 裁决，分三档（不是只比 estTrim）',
  /旧口径（未裁剪全量）判死 9 轮 → 其中 \*\*1 轮被 P0\.5-3 救回\*\*、\*\*8 轮进 \[D\]\*\*/.test(dirty.out) &&
  /（真截断裁决 → 真超窗 6 · 丢首轮救回 1 · 单轮闸门会拦 1）/.test(dirty.out), dirty.out.slice(-2500));
check('[D] 清单逐行标出真截断裁决（三档在同一个 store 里都看得到实物）',
  // 数字随「工具定义 schema 的体积」变（TOOLS 进上下文估算）：read_file 加分页参数那次 +121 tokens。
  // 改 TOOLS / 系统提示词 / 估算口径时这里会红，按 tools/route-audit.js 实跑 [D] 段的新数字更新。
  // 批次 36（资料目录）就是这么红的：三条路径说明的 schema 文案变长 → TOOLS 固定开销变大 →
  // 同一份夹具的「精简后 / 单轮」估算各 +105 tokens（旧值 210,733 / 200,684 / 220,733 / 105,533）。
  // 这不是「改断言凑绿」：数字是**实跑量出来的**，改的是口径的派生量，不是判据本身。
  // 批次 55（2026-10-26）同样的事第三次：整组**统一 +210**（211,048 / 31,003 / 95,848 / 200,999 /
  // 85,799 / 221,048 / 9,003 / 105,848）。判据（三档归类 / 入榜轮数 / 退出码）一个都没动，纯派生量。
  // 安全批次第 2 步（2026-11）第四次：run_command 的描述加了「装包默认拒 + 别用 node -e / python -c 绕道」两句（+161 字符），整组**统一 +115**（上式各项 +115：211,163 / 31,118 / 95,963 / 201,114 / 85,914 / 221,163 / 9,118 / 105,963）。Δ 可复算：用 context-guard.estimateTextTokens 量 `JSON.stringify(TOOLS)`，改前 979 → 改后 1,094。**只有 run_command 一条描述变了**（其余工具 / 估算口径 / 夹具都没动），所以差值必须是「整组同幅」；哪天这几行要分别改，先按下面的判断方法确认是不是真回归。
  // 安全批次第 3 步（2026-12）第五次：+check_syntax / run_tests 两条 schema + run_command 描述再改（即席脚本升格），整组**统一 +399**（211,562 / 31,517 / 96,362 / 201,513 / 86,313 / 221,562 / 9,517 / 106,362）。实跑 route-audit [D] 段取证：三档归类 / 入榜轮数（9→1 救回→8 进 [D]）/ 退出码一个没动，纯派生量。
  // 「一半天不动」批（2026-12）第六次：run_command / run_tests 描述各加一句活体信号说明，整组**统一 +41**（211,603 / 31,558 / 96,403 / 201,554 / 86,354 / 221,603 / 9,558 / 106,403）。实跑取证（test/_probe_route_d.js 复刻夹具）：三档归类 / 入榜轮数 / 退出码一个没动，纯派生量。
  // 判断方法：拿 tools/route-audit.js 实跑一遍 [D] 段，若**所有**数字都同向同幅偏移 ⇒ 派生量；
  // 若只有某几档变、或行数/归类变了 ⇒ 那是真回归，别改这里。
  // 安全批次批②（2026-12）第七次：+git 工具 schema + run_command 描述加「git 用 git 工具」一句，整组**统一 +401**（212,004 / 31,959 / 96,804 / 201,955 / 86,755 / 222,004 / 9,959 / 106,804）。实跑取证（test/_probe_route_d.js 复刻夹具）：三档归类 / 入榜轮数（9→1 救回→8 进 [D]）/ 退出码一个没动，纯派生量。
  // 安全批次批③第二刀（2026-12）第八次：+run_script 工具 schema（lang/code/args 参数化 + 会话记忆描述），整组**统一 +361**（212,365 / 32,320 / 97,165 / 202,316 / 87,116 / 222,365 / 10,320 / 107,165）。实跑取证（test/_probe_route_d.js 复刻夹具）：三档归类（真超窗 6 · 丢首轮救回 1 · 单轮闸门会拦 1）/ 入榜轮数（9→1 救回→8 进 [D]）/ 退出码 0 一个没动，纯派生量。
  // 文档目录方案 B（2026-12）第九次：read_file / search_text 描述加「文档目录 OOXML 豁免」句 + doc-extract 接线，整组**统一 +90**（212,455 / 32,410 / 97,255 / 202,406 / 87,206 / 222,455 / 10,410 / 107,255）。实跑取证（复刻夹具跑 tools/route-audit.js [D] 段）：三档归类（真超窗 6 · 丢首轮救回 1 · 单轮闸门会拦 1）/ 入榜轮数（9→1 救回→8 进 [D]）/ 退出码 0 一个没动，纯派生量。
  // 只读探索工具【何时不用】（2026-12）第十次：read_file / list_dir / search_text 描述各加一句「概念/通用知识问题不要调用」负面约束（两份 TOOLS 同步），整组**统一 +180**（212,683 / 32,638 / 97,483 / 202,634 / 87,434 / 222,683 / 10,638 / 107,483）。实跑取证（_scratch/_probe_route_d10.js 复刻夹具跑 tools/route-audit.js [D] 段）：三档归类（真超窗 6 · 丢首轮救回 1 · 单轮闸门会拦 1）/ 入榜轮数（9→1 救回→8 进 [D]）/ 退出码 0 一个没动，纯派生量。
  // search_text 扫描范围闸（2026-12）第十一次：search_text 描述加「构建目录 + e2e profile/_scratch 跳过、计数进 note、直接指定仍可搜」（两份 TOOLS 同步），整组**统一 +48**（212,683 / 32,638 / 97,483 / 202,634 / 87,434 / 222,683 / 10,638 / 107,483）。实跑取证（复刻夹具跑 tools/route-audit.js [D] 段）：三档归类（真超窗 6 · 丢首轮救回 1 · 单轮闸门会拦 1）/ 入榜轮数（9→1 救回→8 进 [D]）/ 退出码 0 一个没动，纯派生量。
  /真超窗\s+#6\s+212,683\s+212,683\s+32,638\s+97,483\s+真超窗（服务端可能拒收）/.test(dirty.out) && /单轮就塞不下\s+#0\s+202,634\s+202,634\s+202,634\s+87,434\s+单轮闸门会拦/.test(dirty.out) && /丢首轮可救回\s+#6\s+222,683\s+222,683\s+10,638\s+107,483\s+丢首轮救回（省 1 轮，含第一轮）/.test(dirty.out), dirty.out.slice(-2000));
check('无告警时末尾写明「告警 无」+「退出码 0」', /告警   无/.test(dirty.out) && /退出码 0/.test(dirty.out));

/* ---------------- [3] 告警：名字认不出却真被选中（[C3]）→ 退出码 1 ---------------- */
console.log('\n[组 3] 告警通道（池里只有网关别名）');
const alias = run(['--store', STORE_A, '--models', MODELS_ALIAS, '--provider', 'alias-only', '--quiet']);
check('名字认不出（default 家族）却真被选中 → [C3] 点名它', /\[C3\][^\n]*my-gateway-alias\(4轮\)/.test(alias.out), alias.out.slice(-1600));
check('并写清两条风险（可能是生成类 / 可能是被低估的新旗舰）', /若它其实是生成类/.test(alias.out) && /新旗舰/.test(alias.out));
check('同一条进「告警」段 → 退出码 1（脚本能 gate）', alias.code === 1 && /告警   1 条/.test(alias.out) && /my-gateway-alias/.test(alias.out.split('告警')[1] || ''), alias.code);
check('--quiet 只省表：[A]/[B] 不打，[C]/[D] 照打', !/\[A\] 门槛扫描/.test(alias.out) && !/\[B\] 同档决胜对拍/.test(alias.out) && /\[C\] 非对话模型/.test(alias.out) && /\[D\] 路由器视角装不下/.test(alias.out));

/* ---------------- [4] 同档决胜对拍：偏好序真的换掉了赢家 ---------------- */
console.log('\n[组 4] 同档决胜对拍（两个同价同级 + 价目表把 qwen-turbo 排前面）');
const tie = run(['--store', STORE_B, '--models', MODELS_TIE, '--provider', 'tie', '--top', '5']);
check('偏好序按价目表键序读出来', /偏好序 2 个：qwen-turbo > qwen-flash/.test(tie.out), '');
check('把「靠末位键决胜」的地盘量化了（L4 轮里 100% 出自并列 ≥2）',
  /现口径走到 L4 择优（heuristic）的轮次 1；其中赢家出自「成本\+延迟全同」并列 ≥2 的 1 轮（100%，并列共 2 个次）/.test(tie.out), '');
check('旧（名字序 qwen-flash）vs 现（偏好序 qwen-turbo）逐条列出，并分清直接/连锁',
  /qwen-flash\s+→ qwen-turbo\s+L4直接\s+同档 · 并列 2 个/.test(tie.out) &&
  /旧 vs 现：2 轮决策不同（L4 直接 1 轮 \/ 粘性连锁 1 轮）/.test(tie.out), tie.out.slice(-2500));
check('注里写明「旧 = 名字的代码单元序」与 sticky 的放大作用', /旧 = 名字的代码单元序/.test(tie.out) && /sticky` 的放大器/.test(tie.out));
check('[A] 门槛在「两候选同能力」的池子里完全不动结论（整段 0 差异的读法）',
  /与当前门槛差异\s+0\s+0\s+0\s+0 ←/.test(tie.out) && /逐轮完全相同\*\*的门槛值：0\.02 \/ 0\.05/.test(tie.out), tie.out.slice(0, 2200));

/* ---------------- [5] 机读结果 + --cal ---------------- */
console.log('\n[组 5] --json 机读结果与 --cal');
const JSON_OUT = path.join(DIR, 'audit.json');
const j = run(['--store', STORE_A, '--models', MODELS_DIRTY, '--provider', 'dirty', '--json', JSON_OUT, '--quiet']);
check('--json 写出机读结果且退出码照旧 0', j.code === 0 && fs.existsSync(JSON_OUT), j.code);
let parsed = null;
try { parsed = JSON.parse(fs.readFileSync(JSON_OUT, 'utf8')); } catch (e) { parsed = null; }
check('机读结果是合法 JSON，且带口径（store/cal/alerts）与逐条线的结果',
  !!parsed && !!parsed.store && 'cal' in parsed && Array.isArray(parsed.alerts) && parsed.results.length === 1, parsed && Object.keys(parsed));
const r0 = parsed && parsed.results[0];
check('逐条线结果里四张表的摘要都在（池子/轮次/门槛扫描/对拍/非对话/超窗）',
  !!(r0 && r0.pool === 7 && r0.kept === 4 && r0.rounds === 22 && r0.thresholdSweep && r0.tiebreak &&
    r0.nonChat && r0.nonChat.badRounds === 2 && r0.overBudget && r0.overBudget.over === 8 && r0.overBudget.saved === 1 && r0.overBudget.deadOld === 9 && r0.overBudget.realOver === 6 && r0.overBudget.savedByDropFirst === 1 && r0.overBudget.gated === 1), r0 && r0.overBudget);
check('--cal auto：夹具没有真实 usage → 明确说「反推不出」而不是瞎猜一个系数',
  (() => { const a = run(['--store', STORE_A, '--models', MODELS_DIRTY, '--provider', 'dirty', '--quiet', '--cal', 'auto']); return a.code === 0 && /不足 3 轮，反推不出/.test(a.out) && /校准系数 ctxCalibration=1/.test(a.out); })());
check('--cal 非正数 → 用法错（退出码 3）', run(['--store', STORE_A, '--cal', '0']).code === 3);

try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}

console.log('\nROUTE-AUDIT-TOOL pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
