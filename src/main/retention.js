// retention.js — 保存期限（用户清单第 5 条：永久 / 1 年 / 1 个月 / 7 天）
//
// 要解决的是「我不想让这个软件无限期替我攒着一堆副本，但更不想它删掉我还在用的东西」。
//
// 五条设计决定，每条都有理由：
//   ① **默认永久**。期限一旦落到用户自己的对话上就是**不可恢复**的；默认值不能替用户删任何东西
//      （与 maskSecretsOnSave 的「默认保护」相反，这里的默认是「默认不动」，因为两个方向的代价不对称：
//      自动删错的代价是永久丢内容，留着的代价只是多占点磁盘）。
//   ② **这是一条「上限」，不是定时器**：只在启动时擦一次地 ——
//      清理不该发生在用户正看着那条会话的时候。
//   ③ **判据的失败方向一律朝「少删」**：
//      · 档位非法 / 缺失 → 回落 `forever`（什么都不删），**不是**回落到最短的 `7d`；
//      · 会话的时间戳读不出来（缺失 / NaN / 非有限数 / 0）→ **保留**；
//      · 盘点某个目录失败 → 那一类跳过，其余照做。
//      这里的错误方向是**永久丢内容**，所以宁可什么都不删，也不猜用户想要哪一档。

//   ④ **会话的年龄按「最后活动时间」算**（`updatedAt`，缺了才回落 `createdAt`）：一条用了半年的长
//      会话不该因为它「创建得早」而在第 8 天被删。用户想删的是「不再用的对话」，不是「很久以前开的」。
//   ⑤ **对话历史要单独点头**（`settings.retentionSessions`，默认 false）。副本（调试日志 / 工具输出副本 /
//      明文备份）与对话不是一回事：前者是同一份内容的第二份，用户不点开就永远看不见；后者是用户自己的
//      东西。档位只管副本，会话那一半必须再显式勾一次 —— 一个开关同时删掉两类不可逆内容，
//      是「点了一下、没想到删的是这个」的经典成因。
//
// **这是唯一的副本清理旋钮**（2026-12 用户拍板：「能合并成一个吗，不然每次找要找 2 个地方」）：
// 调试日志此前另有一套份数/天数细档（debugKeepFiles / debugKeepDays + localdata.pruneDebug），
// 两套规则管同一批文件还要「取更严的那个」。细档已整个拆掉，老库里那两个字段成了死字段
// （没人读 = 不需要迁移就等效永久）。只删更旧的，所以重复跑没有副作用（幂等）。
// **运行日志与出网台账（logs/）永久保存，任何档位都不碰**（2026-12 用户拍板：审计与 agent 行为轨迹资料全部永久保存）。
//
// 本模块是纯函数（无 IO、无状态），落盘的删除动作在 localdata.pruneCopies；唯一的例外是文件末尾那个
// 「上次清理的结果」小抽屉（main 写、ipc 读，放在这里是为了避开 main ↔ ipc 的循环 require）。

const DAY_MS = 86400000;

// 四档。`days` 是「多少天以前算过期」，`desc` 是设置页上显示的那句话（与权限清单同一套做法：
// 界面上写的字从这里取，界面不抄一份）。
const TIERS = [
  { key: 'forever', name: '永久', days: 0, desc: '一份都不删：应用不会自动清掉任何东西' },
  { key: '1y', name: '1 年', days: 365, desc: '超过 1 年的副本在下次启动时清掉（运行日志与出网台账永久保存，不在其中）' },
  { key: '1m', name: '1 个月', days: 30, desc: '超过 1 个月（按 30 天算）的副本在下次启动时清掉（运行日志与出网台账永久保存，不在其中）' },
  { key: '7d', name: '7 天', days: 7, desc: '超过 7 天的副本在下次启动时清掉（运行日志与出网台账永久保存，不在其中）' },
];
const KEYS = TIERS.map((t) => t.key);
const DEFAULT_TIER = 'forever';

function byKey(key) {
  for (const t of TIERS) if (t.key === key) return t;
  return null;
}
function has(key) { return KEYS.indexOf(key) >= 0; }

// 归一化：认得的档位照收，其余（缺失 / 大小写不符 / 脏数据）一律回落**永久**（见文件头第 ③ 条）。
// 用 `has` 白名单而不是查属性：`constructor` / `__proto__` 这类键不该从设置里摸到原型链上的东西。
function normalize(v) {
  return typeof v === 'string' && has(v) ? v : DEFAULT_TIER;
}

// 这一档是多少天（0 = 永久）
function daysOf(key) {
  const t = byKey(normalize(key));
  return t ? t.days : 0;
}

// 过期分界线（毫秒时间戳）。永久 → null（调用方据此**什么都不删**，而不是拿一个「1970 年」去比）。
function cutoffOf(key, now) {
  const days = daysOf(key);
  if (!days) return null;
  const base = Number.isFinite(now) ? now : Date.now();
  return base - days * DAY_MS;
}

// 给界面用的一份（含名字与说明）—— 与 permissions.list() 同一套做法
function listForUi() {
  return TIERS.map((t) => ({ key: t.key, name: t.name, days: t.days, desc: t.desc }));
}

/* 这里原来还有一个 plainSummary()（把「这一档会做什么」拼成一句话，给设置页用），已删：
   它**没有任何生产消费者**（渲染层自己拼了一句同样意思的「承诺」句），于是同一句话有了两处来源 ——
   正是本仓反复栽的那个形状（见陷阱 55 / 56：一处文案两条来源，迟早演成「界面写着 A、实际是 B」）。
   现在那行小字的**原文**来自下发的 TIERS[].desc（这份真源），渲染出来的字由 e2e 的 retentionNote*
   断言钉着（含「对话历史不在其中」/「删了不可恢复」两种分支）。 */

// 一条会话的「年龄」按最后活动时间算（见文件头第 ④ 条）。读不出来 → null → 调用方保留它。
function sessionTimeOf(s) {
  if (!s || typeof s !== 'object') return null;
  for (const k of ['updatedAt', 'createdAt']) {
    const v = s[k];
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v;
  }
  return null;
}

// 按分界线筛会话（纯函数，不落盘）。cutoffMs 为 null = 永久 → 原样返回（连顺序都不动）。
// 返回值里的 keptNoTime 是「因为读不出时间而被留下」的条数 —— 这个数字值得能被看见：
// 它大起来说明时间戳在某个环节丢了，而不是说明「用户没有旧会话」。
function filterSessions(sessions, cutoffMs) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (cutoffMs === null || cutoffMs === undefined) return { kept: list.slice(), removed: [], keptNoTime: 0 };
  const kept = [];
  const removed = [];
  let keptNoTime = 0;
  for (const s of list) {
    const t = sessionTimeOf(s);
    if (t === null) { kept.push(s); keptNoTime++; continue; }
    if (t >= cutoffMs) kept.push(s); else removed.push(s);
  }
  return { kept, removed, keptNoTime };
}

/* ---------------- 「上次清理的结果」小抽屉 ----------------
   main.js 在启动清理后写进来，ipc.js 随 app:get-state 读出去（界面据此说话）。
   为什么放在这个模块：main 与 ipc 互相 require 会成环，而两边都已经 require 了本模块。
   它**不进 store.json** —— 这是一条运行期事实（这次开机擦掉了什么），不是需要持久化的设置。 */
let lastRun = null;
function noteRun(report) { lastRun = report || null; return lastRun; }
function lastRunReport() { return lastRun; }

module.exports = {
  TIERS, KEYS, DEFAULT_TIER, DAY_MS,
  byKey, has, normalize, daysOf, cutoffOf, listForUi,
  sessionTimeOf, filterSessions,
  noteRun, lastRunReport,
};
