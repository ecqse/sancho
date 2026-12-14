// test/test-pricing.js — 价目表键规则（src/shared/pricing.js）纯 node 单测
//   node test/test-pricing.js
//
// 为什么单独一个文件：这一层管的是**钱**。模型 id 只在一个 Provider 内唯一，阿里线与
// DeepSeek 线都叫 `deepseek-chat` —— 旧实现用裸 `pricing[model]` 查价，两条线的同名模型
// 共用一份价：费用算错，而且错得无声无息（总额看着很正常，只有跨接口用同名模型才露馅）。
// 本文件钉两件事：
//   ① 键升级成 `providerId::model` 后，**同名模型真的能是两个价**（pk 优先）；
//   ② 老价目表（只有裸键）、老消息（没有 providerId 章）走回落链，行为与升级前逐分相同
//      —— 没有这一条，升级就等于把用户已有的价目表全部作废。
// 纪律（陷阱 19）：FAIL 行同时写 stderr —— 退出码非 0 的运行器只回显 stderr，只写 stdout 会被吞。
const path = require('path');
const P = require(path.join(__dirname, '..', 'src', 'shared', 'pricing.js'));

let pass = 0;
const fails = [];
const ok = (cond, name, extra) => {
  if (cond) { pass++; return; }
  const line = 'FAIL ' + name + (extra !== undefined ? ' — ' + JSON.stringify(extra) : '');
  fails.push(line);
  console.error(line); // 陷阱 19：镜像到 stderr
};

/* ---------------- [1] 拼键 / 拆键 ---------------- */
ok(P.pkOf('p1', 'deepseek-chat') === 'p1::deepseek-chat', 'pkOf: providerId::model', P.pkOf('p1', 'deepseek-chat'));
ok(P.pkOf('', 'deepseek-chat') === 'deepseek-chat', 'pkOf: 没有 providerId → 裸模型键（老键）', P.pkOf('', 'deepseek-chat'));
ok(P.pkOf('  p1  ', ' m ') === 'p1::m', 'pkOf: 两侧空白剪掉（设置窗里手敲的键带空格不该变成另一个价）', P.pkOf('  p1  ', ' m '));
ok(P.pkOf('p1', '') === '' && P.pkOf(null, 'm') === 'm' && P.pkOf(undefined, undefined) === '', 'pkOf: 缺一半就退化成裸键，绝不造 undefined::x', [P.pkOf('p1', ''), P.pkOf(null, 'm')]);

{
  const a = P.splitKey('p1::deepseek-chat');
  ok(a.providerId === 'p1' && a.model === 'deepseek-chat', 'splitKey: pk → {providerId, model}', a);
  const b = P.splitKey('deepseek-chat');
  ok(b.providerId === '' && b.model === 'deepseek-chat', 'splitKey: 裸键 → providerId 为空串', b);
  const c = P.splitKey('p1::a::b');
  ok(c.providerId === 'p1' && c.model === 'a::b', 'splitKey: 按第一个分隔符切（模型别名里带 :: 也不切错 pid）', c);
  ok(P.splitKey('') .model === '', 'splitKey: 空键不炸', P.splitKey(''));
  ok(P.pkOf(P.splitKey('p1::m').providerId, P.splitKey('p1::m').model) === 'p1::m', 'splitKey → pkOf 往返稳定');
}

/* ---------------- [2] 查键顺序：pk 优先，裸键兜底 ---------------- */
ok(JSON.stringify(P.keysFor('m', 'p1')) === JSON.stringify(['p1::m', 'm']), 'keysFor: 先 pk 后裸键', P.keysFor('m', 'p1'));
ok(JSON.stringify(P.keysFor('m', '')) === JSON.stringify(['m']), 'keysFor: 无 providerId 时只剩裸键（= 升级前行为）', P.keysFor('m', ''));
ok(JSON.stringify(P.keysFor('m')) === JSON.stringify(['m']), 'keysFor: 不传 providerId 也只剩裸键', P.keysFor('m'));

/* ---------------- [3] 计价：同名模型分接口是两个价（本模块存在的理由） ---------------- */
const TABLE = {
  'deepseek-chat': { input: 1, output: 2, currency: 'CNY', note: '裸键注解' },
  'ali::deepseek-chat': { input: 3, output: 6, currency: 'CNY', note: '阿里线注解' },
  'ds::deepseek-chat': { input: 0.5, output: 1, currency: 'CNY' },
};
{
  const ali = P.resolvePrice(TABLE, 'deepseek-chat', 'ali');
  const ds = P.resolvePrice(TABLE, 'deepseek-chat', 'ds');
  ok(ali && ali.key === 'ali::deepseek-chat' && ali.price.input === 3, 'pk 命中：阿里线取 3/6', ali);
  ok(ds && ds.price.input === 0.5, 'pk 命中：DeepSeek 线取 0.5/1（同名模型两个价）', ds);
  ok(ali.price.input !== ds.price.input, '同名模型确实分接口计价（旧实现这里必然相等 = 算错）');

  const bare = P.resolvePrice(TABLE, 'deepseek-chat', 'unknown-provider');
  ok(bare && bare.key === 'deepseek-chat' && bare.price.input === 1, '该接口没配 pk → 回落裸键（老价目表照样能用）', bare);
  ok(P.resolvePrice(TABLE, 'deepseek-chat', '') !== null && P.resolvePrice(TABLE, 'deepseek-chat').key === 'deepseek-chat', '没有 providerId 的老消息 → 裸键');

  // 优先级：两个键都在时 pk 必须赢（否则分接口计价根本生效不了）
  ok(P.resolvePrice(TABLE, 'deepseek-chat', 'ali').price.input === 3, 'pk 与裸键同时存在时 pk 优先');

  ok(P.resolvePrice(TABLE, '没这个模型', 'ali') === null, '查不到 → null（不编一个 0 价，由调用方决定回落什么）');
  ok(P.resolvePrice({}, 'm', 'p') === null, '空表 → null');
}

/* ---------------- [4] 注解走同一套键 ---------------- */
ok(P.noteOf(TABLE, 'deepseek-chat', 'ali') === '阿里线注解', 'noteOf: pk 注解优先', P.noteOf(TABLE, 'deepseek-chat', 'ali'));
ok(P.noteOf(TABLE, 'deepseek-chat', 'ds') === '', 'noteOf: 该接口没填注解就空着（不去拿裸键的注解冒充）', P.noteOf(TABLE, 'deepseek-chat', 'ds'));
ok(P.noteOf(TABLE, 'deepseek-chat', 'other') === '裸键注解', 'noteOf: 回落裸键');
ok(P.noteOf(TABLE, '没有的', 'p') === '', 'noteOf: 查不到 → 空串');

/* ---------------- [5] 脏数据不炸（它挂在记账链路上，抛异常 = 用量看板整个打不开） ---------------- */
ok(P.resolvePrice(null, 'm', 'p') === null && P.resolvePrice(undefined, 'm') === null, 'pricing 为 null/undefined 不炸');
ok(P.resolvePrice({ 'p::m': null, 'm': { input: 1, output: 1 } }, 'm', 'p').key === 'm', '键存在但值是 null → 跳到下一个键（不把 null 当价格）');
ok(P.resolvePrice({ 'p::m': 'oops' }, 'm', 'p') === null && P.resolvePrice({ 'p::m': 42 }, 'm', 'p') === null, '值是字符串/数字 → 不认（宁可不计价，也不拿垃圾当价格）');
ok(P.noteOf({ 'p::m': { input: 1, output: 1, note: '  ' } }, 'm', 'p') === '  ', 'note 原样返回（是否 trim 由调用方决定）');

/* ---------------- [6] 偏好序：选型的同档决胜读它（顺序即偏好） ---------------- */
// 为什么在这里：最便宜那一档常常几十个模型同价同级并列（标定实测阿里线 89 个），
// 家族表分不出高下。路由器要的是一份**有语义**的次序 —— 「用户在价目表里点名过的模型，按表中先后」。
// prefOrder 的全部职责就是把那张表翻译成这份次序（拆 pk、去重、跳空），见 router.rankPool。
{
  const ORDERED = {
    'qwen3.8-max': { input: 12, output: 36 },
    'qwen-flash': { input: 0, output: 0 },
    'ali::qwen-plus': { input: 2, output: 6 }, // pk 键：拆出模型名
    'qwen-plus': { input: 2, output: 6 },      // 同名的裸键再来一行 → 去重（同一个模型的另一个价钱）
    '  ': { input: 1, output: 1 },             // 空白键 → 跳过
    '': { input: 1, output: 1 },
  };
  ok(JSON.stringify(P.prefOrder(ORDERED)) === JSON.stringify(['qwen3.8-max', 'qwen-flash', 'qwen-plus']),
    'prefOrder: 按键序、拆 pk、去重、跳空', P.prefOrder(ORDERED));
  ok(P.prefOrder({ 'p1::m': { input: 1, output: 1 } })[0] === 'm', 'prefOrder: 只有 pk 键也认（取 :: 后半段）', P.prefOrder({ 'p1::m': {} }));
  ok(P.prefOrder({ 'p1::m': {}, 'p2::m': {} }).length === 1, 'prefOrder: 同一模型分接口两行 → 只算一个位次');
  ok(P.prefOrder({}).length === 0 && P.prefOrder(null).length === 0 && P.prefOrder(undefined).length === 0, 'prefOrder: 空表/null → []（老库没这个字段也不炸）');
  ok(P.prefOrder('oops').length === 0 && P.prefOrder(42).length === 0,
    'prefOrder: 非对象不炸（字符串会被 Object.keys 拆成 0/1/2 这种假模型）', P.prefOrder('oops'));
  // 顺序即偏好：换表里的插入序，偏好序跟着换（选型结果也随之变）
  ok(P.prefOrder({ x: {}, y: {} })[0] === 'x' && P.prefOrder({ y: {}, x: {} })[0] === 'y',
    'prefOrder: 表里的先后 = 偏好先后（换序即换偏好）');
}

console.log('\nPRICING-TEST pass=' + pass + ' fail=' + fails.length);
if (fails.length) {
  console.error('FAILED CASES:\n' + fails.join('\n'));
  process.exit(1);
}
process.exit(0);
