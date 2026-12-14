// test-retention.js — 保存期限（用户清单第 5 条）单测：纯 node（node test/test-retention.js）
//
// 为什么单独一个入口：这一层决定「什么会被永久删掉」。它错了没有任何症状 —— 用户只会在某天
// 发现自己半年的话没了，而那时已经不可恢复。所以这里钉的不是「删得掉」，而是**四条「必须不删」**：
//   ① 档位非法 / 缺失 → 回落永久（什么都不删），不是回落最短档；
//   ② 会话时间戳读不出来 → 保留；
//   ③ 还剩一口气（刚好在分界线上）→ 保留；
//   ④ 判据用「最后活动时间」而不是「创建时间」—— 一条用了半年的长会话不该在第 8 天被删。
//
// 纪律（与 test-tools.js 同一条，见 CODEMAP 陷阱 19）：FAIL 行同时写 stderr，摘要与失败也镜像一份 ——
// 有的运行器在退出码非 0 时只回显 stderr、整段丢掉 stdout，而红行恰好都在 stdout。
const r = require('../src/main/retention');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line);
  }
}
const DAY = 86400000;
const NOW = 1700000000000; // 固定「现在」：单测不许依赖真实时钟（否则跑在半夜会莫名红）

/* ---------------- [1] 四档本体：名字、天数、文案 ---------------- */
check('[1] 四档齐全且顺序是「永久在前」', r.TIERS.length === 4
  && r.KEYS.join(',') === 'forever,1y,1m,7d', r.KEYS.join(','));
check('[1] 默认档是永久', r.DEFAULT_TIER === 'forever');
check('[1] 每档都有非空的中文 name 与 desc，且无漏值',
  r.TIERS.every((t) => typeof t.name === 'string' && t.name.trim() && /[\u4e00-\u9fa5]/.test(t.name)
    && typeof t.desc === 'string' && t.desc.length >= 8 && /[\u4e00-\u9fa5]/.test(t.desc)
    && !/undefined|NaN|\[object/.test(t.name + t.desc)),
  r.TIERS.map((t) => t.key + ':' + t.name).join(' '));
check('[1] 天数是 0/365/30/7（递减：越往下越短）',
  r.TIERS.map((t) => t.days).join(',') === '0,365,30,7', r.TIERS.map((t) => t.days).join(','));
check('[1] 只有永久的天数是 0（0 是本模块「不删」的哨兵值）',
  r.TIERS.filter((t) => t.days === 0).length === 1 && r.byKey('forever').days === 0);
check('[1] listForUi 与 TIERS 对齐且只给四个字段',
  r.listForUi().length === 4 && r.listForUi().every((t, i) => t.key === r.TIERS[i].key
    && t.name === r.TIERS[i].name && t.days === r.TIERS[i].days && t.desc === r.TIERS[i].desc
    && Object.keys(t).length === 4));

/* ---------------- [2] normalize：非法一律回落**永久** ---------------- */
for (const junk of [undefined, null, '', 0, 1, 365, true, false, [], {}, 'FOREVER', '1Y', '30d', 'forever ', ' 1m', 'nan']) {
  check('[2] normalize(' + JSON.stringify(junk) + ') → 永久（不是回落最短档）',
    r.normalize(junk) === 'forever', r.normalize(junk));
}
for (const ok of ['forever', '1y', '1m', '7d']) {
  check('[2] normalize(' + ok + ') 原样保留', r.normalize(ok) === ok);
}
check('[2] normalize 不吃原型链上的键',
  r.normalize('constructor') === 'forever' && r.normalize('__proto__') === 'forever'
  && r.normalize('hasOwnProperty') === 'forever');
check('[2] has 只认四档', ['forever', '1y', '1m', '7d'].every((k) => r.has(k))
  && ['', 'FOREVER', '1Y', 'constructor', null, undefined].every((k) => !r.has(k)));

/* ---------------- [3] cutoffOf：永久必须是 null（不是 1970 年） ---------------- */
check('[3] 永久 → null（调用方据此什么都不删）', r.cutoffOf('forever', NOW) === null);
check('[3] 非法档 → null（跟着 normalize 走）', r.cutoffOf('nope', NOW) === null && r.cutoffOf(undefined, NOW) === null);
check('[3] 1 年 → 现在往前 365 天', r.cutoffOf('1y', NOW) === NOW - 365 * DAY);
check('[3] 1 个月 → 30 天（不是 31 天）', r.cutoffOf('1m', NOW) === NOW - 30 * DAY);
check('[3] 7 天 → 7 天', r.cutoffOf('7d', NOW) === NOW - 7 * DAY);
check('[3] now 非法时用真实时钟兜底（不返回 NaN）', Number.isFinite(r.cutoffOf('7d', undefined))
  && Number.isFinite(r.cutoffOf('7d', NaN)));
check('[3] daysOf 与 TIERS 一致', r.daysOf('forever') === 0 && r.daysOf('1y') === 365
  && r.daysOf('1m') === 30 && r.daysOf('7d') === 7 && r.daysOf('nope') === 0);

/* ---------------- [4] filterSessions：四条「必须不删」 ---------------- */
const S = (id, upd, cre) => {
  const o = { id, title: id, messages: [] };
  if (upd !== undefined) o.updatedAt = upd;
  if (cre !== undefined) o.createdAt = cre;
  return o;
};
const older = NOW - 40 * DAY;   // 超过 1 个月
const newer = NOW - 2 * DAY;
const edge = NOW - 30 * DAY;    // **正好**在 1 个月的分界线上

const cut = r.cutoffOf('1m', NOW);
const f1 = r.filterSessions([S('a', older), S('b', newer)], cut);
check('[4] 旧的进 removed、新的留在 kept',
  f1.removed.length === 1 && f1.removed[0].id === 'a' && f1.kept.length === 1 && f1.kept[0].id === 'b');
check('[4] 正好在分界线上 → 保留（判据是 >=，不是 >）',
  r.filterSessions([S('edge', edge)], cut).kept.length === 1);
check('[4] 比界线早 1 毫秒 → 删掉（界线本身有效，不是形同虚设）',
  r.filterSessions([S('just', edge - 1)], cut).removed.length === 1);
check('[4] 永久 → 一条不删，而且**原数组顺序**不动',
  (() => { const inp = [S('a', older), S('b', newer)]; const o = r.filterSessions(inp, null);
    return o.removed.length === 0 && o.kept.length === 2 && o.kept[0] === inp[0] && o.kept[1] === inp[1]; })());
check('[4] 时间戳读不出来的会话一律保留（缺失 / NaN / 非数字 / 0 / 负数）',
  (() => {
    const bad = [S('none'), S('nan', NaN), S('str', '1700000000000'), S('zero', 0), S('neg', -5), S('inf', Infinity), null, undefined];
    const o = r.filterSessions(bad, cut);
    return o.removed.length === 0 && o.keptNoTime === bad.length;
  })());
check('[4] 判据用 updatedAt（最后活动时间），不是 createdAt',
  (() => {
    // 创建于 400 天前、但 1 小时前刚动过 → 必须留着（这正是「长会话在第 8 天被删」那个坑）
    const longLived = S('long', NOW - 3600000, NOW - 400 * DAY);
    return r.filterSessions([longLived], r.cutoffOf('7d', NOW)).kept.length === 1;
  })());
check('[4] updatedAt 缺失时回落 createdAt（老库里的会话只有 createdAt）',
  r.filterSessions([S('old', undefined, older)], cut).removed.length === 1);
check('[4] updatedAt 是脏值（NaN）而 createdAt 有效 → 用 createdAt 判，不误留也不误删',
  (() => {
    const o = r.filterSessions([S('x', NaN, older)], cut);
    return o.removed.length === 1 && o.keptNoTime === 0;
  })());
check('[4] kept+removed 恰好等于输入（不许有会话凭空消失）',
  (() => { const inp = [S('a', older), S('b', newer), S('c'), S('d', NOW)]; const o = r.filterSessions(inp, cut);
    return o.kept.length + o.removed.length === inp.length; })());
check('[4] 空 / 非数组输入不炸', r.filterSessions(null, cut).kept.length === 0
  && r.filterSessions(undefined, cut).removed.length === 0 && r.filterSessions('x', cut).kept.length === 0);
check('[4] sessionTimeOf 只认正有限数', r.sessionTimeOf({ updatedAt: 5 }) === 5
  && r.sessionTimeOf({ updatedAt: 0, createdAt: 7 }) === 7
  && r.sessionTimeOf({ updatedAt: NaN }) === null
  && r.sessionTimeOf({ updatedAt: -1 }) === null
  && r.sessionTimeOf({}) === null && r.sessionTimeOf(null) === null);

/* ---------------- [5] 四档说明：界面那行小字的**原文** ----------------
   这里原来测的是 plainSummary()，那个函数已删（没有生产消费者，且与渲染层的承诺句是
   「同一句话写两处」）。现在界面上那行小字由渲染层用**下发的 TIERS[].desc** 加会话开关拼出来，
   真正渲染出来的字由 e2e 的 retentionNote* 断言钉着；本节钉的是那份下发的原文：
   每档的 desc 必须说清「下次启动」与「副本」两件事，非永久档要给出「超过」的时间感。 */
check('[5] 每档 desc 都说清「下次启动 / 不会自动清」这件事',
  r.TIERS.every((t) => /下次启动|不会自动|一份都不删/.test(t.desc)),
  r.TIERS.map((t) => t.key + ':' + t.desc).join(' | '));
check('[5] 非永久档的 desc 都点明「副本」与「超过」',
  r.TIERS.slice(1).every((t) => /副本/.test(t.desc) && /超过/.test(t.desc)),
  r.TIERS.slice(1).map((t) => t.desc).join(' | '));
check('[5] 永久档明说「一份都不删」', /一份都不删/.test(r.byKey('forever').desc));
check('[5] 界面可见的文案里没有 markdown 标记（渲染层只贴纯文本，** 会原样显示成星号）',
  r.TIERS.every((t) => !/\*\*|`|~~/.test(t.name + t.desc)),
  r.TIERS.filter((t) => /\*\*/.test(t.desc)).map((t) => t.key).join(','));

/* ---------------- [6] 「上次清理结果」小抽屉 ---------------- */
check('[6] 初始是 null', r.lastRunReport() === null);
const marked = r.noteRun({ tier: '1m', removed: { debug: 3 } });
check('[6] noteRun 存进去、原样读出来', marked === r.lastRunReport()
  && r.lastRunReport().tier === '1m' && r.lastRunReport().removed.debug === 3);
check('[6] noteRun(null) 清空（不残留上一次的结果）', (r.noteRun(null), r.lastRunReport() === null));
check('[6] noteRun 不返回副本（就是同一个对象：这条接口只给 main/ipc 用，不是给渲染层的数据）',
  (() => { const o = { a: 1 }; return r.noteRun(o) === o; })());

console.log('\nRETENTION-TEST pass=' + pass + ' fail=' + fail);
if (fail) console.error('RETENTION-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
