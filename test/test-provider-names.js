// test/test-provider-names.js — 模型服务「显示名」规则（src/shared/provider-names.js）纯 node 单测
//   node test/test-provider-names.js
//
// 为什么单独一个文件：名字从「用户随手敲的文本框」改成「由 Base URL 推」之后，
// 它就不再是装饰 —— 模型钮上的服务商名、模型下拉的分组标题、余额看板、用量台账、报错文案
// 全靠它区分「这一条发给谁」。三件坏法都是**静默**的：
//   ① 老说法没兜住（dashscope 认不出来 → 显示域名 → 用户看不出这是阿里云百炼，正是这次要改的东西）；
//   ② 撞名不处理（同一家配了两个账号 → 两节标题一模一样 → 又回到「分不清」，等于白改）；
//   ③ 名字乱编（空地址/写错的地址硬推一个好听的名字 → 用户以为配好了，其实是拼错的主机）。
// 纪律（陷阱 19）：FAIL 行同时写 stderr —— 退出码非 0 的运行器只回显 stderr。
const path = require('path');
const N = require(path.join(__dirname, '..', 'src', 'shared', 'provider-names.js'));

let pass = 0;
const fails = [];
const ok = (cond, name, extra) => {
  if (cond) { pass++; return; }
  const line = 'FAIL ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '');
  fails.push(line);
  console.error(line); // 陷阱 19：镜像到 stderr
};

/* ---------------- [1] 内置服务商 → 规范名（这次要改的正事） ---------------- */
{
  ok(N.canonical({ baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }) === '阿里云百炼',
    'dashscope 兼容模式 → 阿里云百炼（用户口里的「阿里」就是这个）', N.canonical({ baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }));
  ok(N.canonical({ baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' }) === '阿里云百炼',
    '国际站同属一家（两个 host 一个名字）');
  ok(N.canonical({ baseUrl: 'https://api.deepseek.com/v1' }) === 'DeepSeek 官方',
    'api.deepseek.com → DeepSeek 官方', N.canonical({ baseUrl: 'https://api.deepseek.com/v1' }));
  // 只认 host 不认路径：同一家换个路径（/v1、/compatible-mode/v1、空路径）还是同一个名字
  ok(N.canonical({ baseUrl: 'https://api.deepseek.com' }) === 'DeepSeek 官方'
    && N.canonical({ baseUrl: 'https://api.deepseek.com/v1?x=1' }) === 'DeepSeek 官方',
    '只认 host：路径/查询串不影响名字（路径一变就认不出 = 没有表）');
  ok(N.canonical({ baseUrl: 'https://api.openai.com/v1' }) === 'OpenAI 官方'
    && N.canonical({ baseUrl: 'https://api.anthropic.com' }) === 'Anthropic 官方'
    && N.canonical({ baseUrl: 'https://generativelanguage.googleapis.com' }) === 'Google Gemini',
    '另外三家官方也是规范名');
  // 大小写与首尾空白不该让表失效（用户可能从别处粘过来）
  ok(N.canonical({ baseUrl: '  https://API.DeepSeek.com/v1  ' }) === 'DeepSeek 官方',
    '大小写/空白归一（粘贴来的地址不该认不出）');
}

/* ---------------- [2] 表外与本机：照实说，不替它编 ---------------- */
{
  ok(N.canonical({ baseUrl: 'https://relay.example.com/v1' }) === 'relay.example.com',
    '表外主机 → 域名本身（中转站叫什么只有它自己知道）', N.canonical({ baseUrl: 'https://relay.example.com/v1' }));
  ok(N.canonical({ baseUrl: 'https://www.example.com/v1' }) === 'example.com',
    '去掉 www.（名字要短到能印在模型钮上）');
  ok(N.canonical({ baseUrl: 'http://127.0.0.1:8791/v1' }) === '本机:8791',
    '本机回环 → 本机:端口（本机:11434 与 本机:8791 是两家）', N.canonical({ baseUrl: 'http://127.0.0.1:8791/v1' }));
  ok(N.canonical({ baseUrl: 'http://localhost:11434/v1' }) === '本机:11434', 'localhost 同口径');
  ok(N.canonical({ baseUrl: 'http://[::1]:1234/v1' }) === '本机:1234', 'IPv6 回环也认（方括号要摘掉）');
  // 不编名字：空 / 写错的地址各有各的说法，且两者不同（成因不同）
  ok(N.canonical({ baseUrl: '' }) === N.EMPTY && N.canonical(null) === N.EMPTY && N.canonical({}) === N.EMPTY,
    '空地址 → 未填写 Base URL（不编一个好听的名字）', [N.canonical({ baseUrl: '' }), N.canonical(null)]);
  ok(N.canonical({ baseUrl: 'not a url' }) === N.INVALID && N.canonical({ baseUrl: 'ftp://x' }) !== N.INVALID,
    '不是 URL → Base URL 无效；但 http(s) 之外的协议**不算**无效（协议由保存闸门另说）', N.canonical({ baseUrl: 'not a url' }));
  ok(N.EMPTY !== N.INVALID, '两种「没名字」的说法不同（空 vs 写错）');
}

/* ---------------- [3] 撞名：同一份清单里第二次出现就加 #2 ---------------- */
{
  const a = { id: 'a', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' };
  const b = { id: 'b', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' };
  const c = { id: 'c', baseUrl: 'https://api.deepseek.com/v1' };
  const all = [a, b, c];
  ok(N.labelOf(a, all) === '阿里云百炼' && N.labelOf(b, all) === '阿里云百炼 #2',
    '同一家两个账号 → 阿里云百炼 / 阿里云百炼 #2（不加后缀 = 两节标题一样 = 分不清）',
    [N.labelOf(a, all), N.labelOf(b, all)]);
  ok(N.labelOf(c, all) === 'DeepSeek 官方', '别人的名字不受影响');
  // 三家同名：按清单顺序 #2 #3
  const d = { id: 'd', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' };
  ok(N.labelOf(d, [a, b, d]) === '阿里云百炼 #3', '三家同名按清单顺序 #2 #3', N.labelOf(d, [a, b, d]));
  // 单独一家（没有清单）→ 不带后缀
  ok(N.labelOf(a) === '阿里云百炼', '只查一家时不带后缀');
  // 传的是**草稿副本**（设置窗边打边变时传的就是这个）：按 id 认人，认得出自己是第几家
  const draft = { id: 'b', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' };
  ok(N.labelOf(draft, all) === '阿里云百炼 #2', '草稿副本按 id 认位置（而不是对象身份）', N.labelOf(draft, all));
  // 认不出是谁（没 id / id 不在清单里）→ 宁可不加后缀，也别乱加一个 #3
  ok(N.labelOf({ baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }, all) === '阿里云百炼',
    '认不出自己是第几项 → 不加后缀（宁可不加，不许乱加）');
  // labelsOf：一次算全表，id → 名
  const m = N.labelsOf(all);
  ok(m.a === '阿里云百炼' && m.b === '阿里云百炼 #2' && m.c === 'DeepSeek 官方',
    'labelsOf: 一次算全表（下拉分组/服务商选单直接用）', m);
  ok(Object.keys(N.labelsOf([{ baseUrl: 'https://x.example' }])).length === 0, 'labelsOf: 没 id 的行不进表（不造 undefined 键）');
}

/* ---------------- [4] 名字不再来自 provider.name ---------------- */
{
  // 老库里那个用户自取的 name 一律**不参与**：同一个「阿里」配 dashscope，现在显示阿里云百炼
  ok(N.canonical({ name: '阿里', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }) === '阿里云百炼',
    '旧的自取 name（阿里）不再影响显示');
  ok(N.canonical({ name: '我的中转', baseUrl: 'https://relay.example.com/v1' }) === 'relay.example.com',
    '自取 name 也不用来兜底（否则同一家三种写法又回来了）');
  ok(N.labelOf({ id: 'x', name: '随便写的', baseUrl: '' }) === N.EMPTY,
    '只有 name 没有 baseUrl → 未填写 Base URL（不是把那个名字顶上来）');
}

/* ---------------- [5] 预设表自身的一致性（表坏了是静默的） ---------------- */
{
  const names = N.PRESETS.map((p) => p.name);
  ok(new Set(names).size === names.length, '预设名互不重复（重名 = 一上手就自己撞名）', names);
  ok(N.PRESETS.every((p) => Array.isArray(p.hosts) && p.hosts.length && p.hosts.every((h) => /^[a-z0-9.-]+$/.test(h))),
    '每条预设都有 host 且是裸域名（不带协议/路径 —— 带了就永远匹配不上）');
  ok(N.PRESETS.some((p) => p.name === '阿里云百炼') && N.PRESETS.some((p) => p.name === 'DeepSeek 官方'),
    '这次点名的两家在表里');
}

console.log('\nPROVIDER-NAMES-TEST pass=' + pass + ' fail=' + fails.length);
if (fails.length) {
  console.error('FAILED CASES:\n' + fails.join('\n'));
  process.exit(1);
}
process.exit(0);
