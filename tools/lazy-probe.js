// tools/lazy-probe.js — 量具：阶段④「启动只读摘要」到底省了多少（纯 node，非产品运行时）
//
// 为什么单独造一个而不用 startup-probe：那个量的是**整条开机链**（electron 冷启动 + 窗口 + 渲染），
// 而这一刀只动 storeInit 里的「读库」那一段。要拍板就得把那段单独量出来，且**同一份库、同一台机器、
// 同一条代码路径**只差 metaFilled 一个开关 —— 否则数字里混着 electron 冷启动的抖动，说明不了任何事。
//
// 手法：造合成库（形状照 startup-probe：长文+表+代码块）→ 切 db 真源 →
//   A 档：metaFilled=1（懒路，只读元数据列）
//   B 档：metaFilled=0（整库老路，readAllRows + 逐行 JSON.parse）
// 各 init 若干次取中位数。**只读合成库**，全程在临时目录，绝不碰真实 userData。
//
// 跑法：node tools/lazy-probe.js [--json] [--runs=5]
// 退出码：0 跑通；1 有档位失败；2 参数不认。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

let AS_JSON = false, RUNS = 5;
for (const a of process.argv.slice(2)) {
  if (a === '--json') AS_JSON = true;
  else if (/^--runs=\d+$/.test(a)) RUNS = Math.max(1, parseInt(a.slice(7), 10));
  else if (a === '--help' || a === '-h') { console.log('用法：node tools/lazy-probe.js [--json] [--runs=5]'); process.exit(0); }
  else { console.error('不认的参数：' + a); process.exit(2); }
}

const store = require('../src/main/store');
const storeDb = require('../src/main/store-db');

/* 合成语料（照 startup-probe 的形状，seed 固定 → 每次跑同一份库） */
let seed = 20261201;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const WORDS = ['渲染', '重画', '会话', '工具', '确认条', '节拍', '增量', '锚点', '闸门', '断言', '气泡', '折叠',
  '小地图', '隐私', '权限', '模型', '路由', '预算', '快照', '旁路', '滚动', '光标', '帧循环'];
const word = () => WORDS[Math.floor(rnd() * WORDS.length)];
const sentence = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(word()); return a.join('') + '。'; };
const para = (n) => { const a = []; for (let i = 0; i < 3; i++) a.push(sentence(n)); return a.join(''); };
function aiText(i) {
  return ['## 第 ' + i + ' 轮的结论', para(18), para(16),
    '- 第一条：' + sentence(10), '- 第二条：**' + sentence(8) + '**',
    '| 项 | 值 | 说明 |\n| --- | --- | --- |\n| 渲染 | ' + Math.round(rnd() * 900) + 'ms | 整条重画 |',
    '```js\nfunction renderMessages(keepScroll) {\n  // ' + sentence(6) + '\n  return keepScroll;\n}\n```',
    '收尾一句：' + sentence(12)].join('\n\n');
}
const BASE = Date.now() - 86400 * 1000;
function makeSession(id, rounds) {
  const messages = [];
  for (let i = 1; i <= rounds; i++) {
    messages.push({ id: id + '-u' + i, role: 'user', content: '第 ' + i + ' 轮：' + para(10), createdAt: BASE + i * 2000 });
    messages.push({ id: id + '-a' + i, role: 'assistant', content: aiText(i), createdAt: BASE + i * 2000 + 800, model: 'lazy-probe' });
  }
  return { id, title: '懒加载探针 ' + id, messages, createdAt: BASE, updatedAt: BASE + rounds * 2000 };
}

const CASES = [
  { name: 'small', sessions: 10, rounds: 10 },
  { name: 'medium', sessions: 60, rounds: 30 },
  { name: 'large', sessions: 150, rounds: 60 },
  { name: 'xlarge', sessions: 300, rounds: 120 },
];
const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const tmpDirs = [];
const results = [];
let anyFail = false;

for (const c of CASES) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-lazyprobe-'));
  tmpDirs.push(d);
  try {
    seed = 20261201; // 每档同一份语料起点
    const sessions = [];
    for (let i = 0; i < c.sessions; i++) sessions.push(makeSession('lp-' + c.name + '-' + i, c.rounds));
    const bytes = Buffer.byteLength(JSON.stringify({ version: 3, settings: {}, sessions }));
    // 建库：JSON 落盘 → 切 db 真源（importAll 会把元数据列填齐 → metaFilled=1）
    store.init(d);
    store.setSessions(sessions);
    store.saveNow();
    const en = store.enableDbPrimary();
    if (!en.ok) throw new Error('enableDbPrimary 失败：' + en.error);
    store.cancelMetaBackfill();
    storeDb.close();

    const timeInit = (metaFilled) => {
      const ts = [];
      let lazySeen = null, cnt = 0;
      for (let k = 0; k < RUNS; k++) {
        store.cancelMetaBackfill();
        storeDb.close();
        // 直接改 meta 开关（不经 store 的写路径 —— 全量写会把 metaFilled 重置回 1）
        storeDb.open(d);
        storeDb.setMeta('metaFilled', metaFilled);
        storeDb.close();
        const t0 = process.hrtime.bigint();
        store.init(d);
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        ts.push(ms);
        lazySeen = store.isLazyRows();
        cnt = store.get().sessions.length;
        store.cancelMetaBackfill(); // 别让回填在计时之间偷偷把开关改回去
      }
      return { ms: med(ts), all: ts.map((x) => Math.round(x)), lazy: lazySeen, count: cnt };
    };
    const A = timeInit('1'); // 懒路
    const B = timeInit('0'); // 整库老路
    if (A.lazy !== true || B.lazy !== false) throw new Error('档位没生效：A.lazy=' + A.lazy + ' B.lazy=' + B.lazy);
    if (A.count !== c.sessions || B.count !== c.sessions) throw new Error('会话数不对：A=' + A.count + ' B=' + B.count);
    results.push({
      name: c.name, sessions: c.sessions, rounds: c.rounds, mb: +(bytes / 1048576).toFixed(1),
      lazyMs: +A.ms.toFixed(1), fullMs: +B.ms.toFixed(1),
      savedMs: +(B.ms - A.ms).toFixed(1), ratio: +(B.ms / Math.max(A.ms, 0.01)).toFixed(1),
      lazyAll: A.all, fullAll: B.all,
    });
  } catch (e) {
    anyFail = true;
    results.push({ name: c.name, error: String((e && e.message) || e) });
  } finally {
    try { store.cancelMetaBackfill(); } catch {}
    try { storeDb.close(); } catch {}
  }
}
for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }

if (AS_JSON) {
  console.log(JSON.stringify({ runs: RUNS, results }, null, 2));
} else {
  console.log('\n阶段④ storeInit 对照（同一份合成库 / 同一台机器 / 只差 metaFilled 开关；中位数，' + RUNS + ' 次）');
  console.log('档位        会话×轮     库体积    整库老路    只读摘要    省下      倍数');
  for (const r of results) {
    if (r.error) { console.log(r.name.padEnd(11) + ' 失败：' + r.error); continue; }
    console.log(
      r.name.padEnd(11) +
      (r.sessions + '×' + r.rounds).padEnd(11) +
      (r.mb + 'MB').padEnd(10) +
      (r.fullMs + 'ms').padEnd(12) +
      (r.lazyMs + 'ms').padEnd(12) +
      (r.savedMs + 'ms').padEnd(10) +
      r.ratio + '×'
    );
  }
  console.log('\n读法：这里量的是 store.init（开库 + 读会话 + migrateImages 判定），**不含** electron 冷启动、');
  console.log('窗口创建与渲染层首画 —— 那几段由 tools/startup-probe.js 量。真库比 xlarge 档更大时收益按比例外推，');
  console.log('但**外推不算实测**：真库数字要在真机上另量（这一条是陷阱 82 的教训，别拿合成档冒充真库）。');
}
process.exit(anyFail ? 1 : 0);
