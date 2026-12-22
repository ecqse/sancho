// test/test-store-lazy.js — 阶段④：启动只读摘要 + 占位行绝不许落盘
//
// 钉住的核心（每条都对应一个「会把用户历史写没 / 静默撒谎」的具体形状）：
//   [1] 准入：db 真源 + 未加密 + v3 + metaFilled=1 才走懒路；占位行元数据来自列（不是编的）
//   [2] 懒路下 storeInit 不拉 payload（readRowMeta 只用列）——占位行 messages=[] 且 metaOnly=true
//   [3] getSessionFull：占位行读回真行、**就地填不换对象**（引用被队列指着）
//   [4] 写侧闸门：upsertSession 拒收 metaOnly 载荷 / 拒收缺 messages 载荷，且真行一个字节不动
//   [5] 全量写前 materialize：diskPayload 路径（saveNow 全量）不许把占位 [] 写进库
//   [6] 读不回就放弃写：行被外部删掉后 saveNow 返回 false + lastSaveError，库里的其它行不动
//   [7] 用户在**未加载行**上改标题/置顶 → materialize 不许拿盘上旧值吞掉那次改动
//   [8] 清除会话提示词（delete sess.systemPrompt）后 materialize 不许把旧提示词复活
//   [9] 全正文消费方（sessionsFull / getUsageStats）不许拿占位 [] 冒充「没有内容」
//   [10] 老库准入回落：metaFilled=0 / encMode=per-session / storeVersion=2 → 整库老路（真行、无 metaOnly）
//   [11] 一次性回填 startMetaBackfill：只动元数据列（payload 逐字节不动），全成才置 metaFilled=1
//   [12] 回填失败留 0（半填的列比不填更危险）；取消后定时器不许再写
//   [13] JSON 老路（source!=db）零行为变化：不走懒路、saveNow 仍写 store.json
//   [14] 端到端重启：懒路 → 改一条 → 重启 → 内容/顺序/元数据都在（这一刀最该证明的事）
//
// 纯 node 可跑（不依赖 Electron / safeStorage）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../src/main/store');
const storeDb = require('../src/main/store-db');

let pass = 0, fail = 0;
const tmpDirs = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''); console.log(line); console.error(line); }
}
function mkd(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-lazy-' + tag + '-')); tmpDirs.push(d); return d; }
function sess(id, extra) {
  return Object.assign({
    id, title: 't-' + id, createdAt: 1000, updatedAt: 2000,
    messages: [
      { id: 'm-' + id + '-1', role: 'user', content: '正文-' + id },
      { id: 'm-' + id + '-2', role: 'assistant', content: '回答-' + id, createdAt: 2000, usage: { prompt_tokens: 100, completion_tokens: 200 } },
    ],
  }, extra || {});
}
// 建一份「已切 db 真源 + 列填齐」的库（懒路准入的标准前置）
function mkDbLib(tag, list) {
  const d = mkd(tag);
  store.init(d);
  store.setSessions(list);
  store.saveNow();
  const r = store.enableDbPrimary();
  if (!r.ok) throw new Error('前置失败 enableDbPrimary: ' + r.error);
  store.flush();
  store.init(d); // 重启：这次应走懒路
  return d;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
try {
  /* ---- [1][2] 准入 + 占位行形状 ---- */
  console.log('\n[1][2] 懒路准入与占位行形状（元数据来自列，不是编的）');
  const d1 = mkDbLib('admit', [
    sess('a', { pinned: true, readOnly: true, systemPrompt: '只动 src/' }), // 标记用 readOnly：mode:'study' 会被 migrateStudyMode 启动摘标（2026-12 学习退役），占位行前提被迁移本身打破
    sess('b', { titleAuto: false, trustEdits: true }),
    sess('c'),
  ]);
  check('[1] 重启后走懒路', store.isLazyRows() === true);
  check('[1] 仍是 db 真源', store.isDbPrimary() === true);
  const L1 = store.get().sessions;
  check('[2] 三条会话都在（不是读成 0 条）', L1.length === 3, L1.length);
  check('[2] 顺序不变', L1.map((s) => s.id).join(',') === 'a,b,c');
  check('[2] 占位行 messages 是 []', L1.every((s) => Array.isArray(s.messages) && s.messages.length === 0));
  check('[2] 占位行 metaOnly=true', L1.every((s) => s.metaOnly === true));
  check('[2] msgCount=-1（条数未知，不编假数）', L1.every((s) => s.msgCount === -1));
  check('[1] 标题来自列', L1[0].title === 't-a' && L1[2].title === 't-c');
  check('[1] 时间戳来自列', L1[0].createdAt === 1000 && L1[0].updatedAt === 2000);
  check('[1] pinned/readOnly/systemPrompt 来自列', L1[0].pinned === true && L1[0].readOnly === true && L1[0].systemPrompt === '只动 src/');
  check('[1] titleAuto=false / trustEdits 来自列', L1[1].titleAuto === false && L1[1].trustEdits === true);
  check('[1] 没有的标记不许凭空造', L1[2].pinned === undefined && L1[2].readOnly === undefined && L1[2].systemPrompt === undefined);

  /* ---- [3] getSessionFull：读回 + 就地填 ---- */
  console.log('\n[3] getSessionFull：读回真行且就地填（引用不换）');
  const ref0 = store.get().sessions[0];
  const r3 = store.getSessionFull('a');
  check('[3] ok', r3.ok === true, r3);
  check('[3] 返回的就是真源那个对象（引用不换）', r3.session === ref0);
  check('[3] 正文真读回来了', ref0.messages.length === 2 && ref0.messages[0].content === '正文-a');
  check('[3] metaOnly/loaded/msgCount 标记已摘', ref0.metaOnly === undefined && ref0.loaded === undefined && ref0.msgCount === undefined);
  check('[3] 元数据没被盘上值改坏', ref0.title === 't-a' && ref0.pinned === true && ref0.readOnly === true);
  check('[3] 别的行仍是占位（没顺手全库拉）', store.get().sessions[1].metaOnly === true);
  check('[3] 非占位行再取零开销直通', store.getSessionFull('a').session === ref0);
  check('[3] 不存在的 id → missing', store.getSessionFull('nope').missing === true);

  /* ---- [4] 写侧闸门：占位载荷 / 缺 messages 载荷一律拒收 ---- */
  console.log('\n[4] 写侧闸门：占位行与缺正文的载荷绝不许落盘');
  const rowBBefore = storeDb.readRowRaw('b');
  const placeholderB = store.get().sessions[1]; // 仍是占位
  const ok4a = store.upsertSession('b', placeholderB);
  check('[4] metaOnly 载荷被拒收', ok4a === false);
  check('[4] 拒收有话说（lastSaveError）', /占位/.test(store.lastSaveError()), store.lastSaveError());
  check('[4] b 行逐字节未动', storeDb.readRowRaw('b') === rowBBefore);
  const ok4b = store.upsertSession('b', { id: 'b', title: '缺正文' });
  check('[4] 缺 messages 的载荷被拒收', ok4b === false);
  check('[4] 拒收有话说（缺 messages）', /messages/.test(store.lastSaveError()), store.lastSaveError());
  check('[4] b 行仍逐字节未动', storeDb.readRowRaw('b') === rowBBefore);
  check('[4] 真源里 b 还是占位（没被脏载荷替换）', store.get().sessions[1] === placeholderB && placeholderB.metaOnly === true);

  /* ---- [5] 全量写前 materialize：占位 [] 不许进库 ---- */
  console.log('\n[5] 全量写（saveNow）前 materialize：占位 [] 绝不进库');
  const rowCBefore = storeDb.readRowRaw('c');
  const ok5 = store.saveNow(); // 结构性全量：diskPayload → materializeAll
  check('[5] saveNow 成功', ok5 === true, store.lastSaveError());
  check('[5] c 行正文还在（没被占位 [] 覆盖）', storeDb.readRow('c').messages.length === 2);
  check('[5] b 行正文还在', storeDb.readRow('b').messages.length === 2);
  check('[5] 全量写后内存里已无占位行', store.get().sessions.every((s) => s.metaOnly !== true));
  check('[5] lazyRows 账已归零', store.isLazyRows() === false);
  check('[5] 行数仍=3（不堆行不丢行）', storeDb.countRows() === 3);
  check('[5] c 行内容未变（只是读回，不是重写内容）', storeDb.readRow('c').messages[0].content === '正文-c');

  /* ---- [6] 读不回就放弃写 ---- */
  console.log('\n[6] 占位行读不回 → 放弃这次写（宁可不存，不许写没）');
  const d6 = mkDbLib('readfail', [sess('a'), sess('b'), sess('c')]);
  check('[6] 前置：走懒路', store.isLazyRows() === true);
  storeDb.deleteRow('b'); // 模拟行被外部删掉/损坏：占位行读不回
  const ok6 = store.saveNow();
  check('[6] saveNow 返回 false（放弃写）', ok6 === false);
  check('[6] lastSaveError 说清读不回', /读回失败/.test(store.lastSaveError()), store.lastSaveError());
  check('[6] 其它行没被这次失败的写带走', storeDb.readRow('a') !== null && storeDb.readRow('c') !== null);
  check('[6] a/c 正文完好', storeDb.readRow('a').messages.length === 2 && storeDb.readRow('c').messages.length === 2);

  /* ---- [7] 未加载行上的用户改动不许被吞 ---- */
  console.log('\n[7] 未加载行上改标题/置顶 → materialize 不许拿盘上旧值吞掉');
  const d7 = mkDbLib('useredit', [sess('a'), sess('b')]);
  const s7 = store.get().sessions[0];
  s7.title = '用户刚改的名';           // 侧栏 startRename 的形状：只改标量，不取正文
  s7.pinned = true;
  s7.updatedAt = 9999;
  const r7 = store.getSessionFull('a'); // 随后 ensureLoaded 取正文
  check('[7] 读回成功', r7.ok === true);
  check('[7] 用户改的标题还在（没被盘上 t-a 覆盖）', s7.title === '用户刚改的名', s7.title);
  check('[7] 用户改的置顶还在', s7.pinned === true);
  check('[7] 用户改的时间戳还在', s7.updatedAt === 9999);
  check('[7] 正文确实读回来了', s7.messages.length === 2);
  // 落盘后库里也应是用户改的值
  store.upsertSession('a', s7);
  check('[7] 库里标题=用户改的', storeDb.readRow('a').title === '用户刚改的名');
  check('[7] 元数据列也跟着更新（下次启动侧栏显示对）', storeDb.readRowMeta().find((r) => r.id === 'a').title === '用户刚改的名');

  /* ---- [8] 清除提示词不许复活 ---- */
  console.log('\n[8] delete sess.systemPrompt（清除提示词）后 materialize 不许复活旧值');
  const d8 = mkDbLib('clearprompt', [sess('a', { systemPrompt: '旧提示词', readOnly: true })]);
  const s8 = store.get().sessions[0];
  check('[8] 前置：占位行带着盘上的提示词', s8.systemPrompt === '旧提示词' && s8.readOnly === true);
  delete s8.systemPrompt; // setSessionPromptText 清空的形状
  delete s8.readOnly;     // 连带清一个会话级开关（原夹具清 mode，学习退役后换 readOnly）
  store.getSessionFull('a');
  check('[8] 提示词没复活', s8.systemPrompt === undefined, s8.systemPrompt);
  check('[8] readOnly 没复活', s8.readOnly === undefined, s8.readOnly);
  check('[8] 正文仍读回', s8.messages.length === 2);
  store.upsertSession('a', s8);
  check('[8] 库里提示词也清了', !storeDb.readRow('a').systemPrompt);
  store.flush();
  store.init(d8);
  check('[8] 重启后提示词仍是 cleared（列也跟着清了）', store.get().sessions[0].systemPrompt === undefined);

  /* ---- [9] 全正文消费方不许拿占位 [] 撒谎 ---- */
  console.log('\n[9] sessionsFull / getUsageStats：不许拿占位 [] 冒充「没有内容」');
  const d9 = mkDbLib('full', [sess('a'), sess('b')]);
  check('[9] 前置：两条都是占位', store.get().sessions.every((s) => s.metaOnly === true));
  const stats9 = store.getUsageStats();
  check('[9] 用量不是 0（占位 [] 会把用量算成 0）', stats9.totalInput === 200 && stats9.totalOutput === 400, { i: stats9.totalInput, o: stats9.totalOutput });
  /* 2026-12「开设置慢」第二刀：断言前提订正 —— getUsageStats 不再 materializeAll（整库常驻），
     改逐行借读（readRow 临时真行用完即弃）。所以聚合后内存**仍是占位**（懒路保持），
     而账目必须与真行一致（上一条已钉 200/400）。旧断言「聚合后已真行化」钉的是被撤掉的行为。 */
  check('[9] 聚合后内存仍是占位（借读不真行化，懒路保持）', store.get().sessions.every((s) => s.metaOnly === true));
  check('[9] 借读不污染盘：聚合后再读一次账目不变', (() => { const s2 = store.getUsageStats(); return s2.totalInput === 200 && s2.totalOutput === 400; })());
  // 读不回时 getUsageStats 必须抛（ipc 收住回 ok:false），绝不拿占位 [] 报假账
  storeDb.deleteRow('b');
  let threw9 = false;
  try { store.getUsageStats(); } catch (e) { threw9 = /读回失败/.test(String(e && e.message)); }
  check('[9] 占位行读不回 → getUsageStats 抛错说话（不报假账）', threw9);
  /* ---- [9b] 开用量面板（温缓存）不读元数据列、不读正文（2026-12「点开要等」第二刀）----
     指纹表原来走 readRowMeta（title/updatedAt 在列序里排在 payload **后面** → 要走 overflow 页链，
     实测 275ms/次）+ length(payload)（UTF-8 逐字节数，330ms）：点一次看板就白付一次。
     现在走 readRowStamps（只 id + octet_length，0.3ms）。钉三件：
     ① 指纹值确实是**字节**长（换成 length() 就少算中文，这里会红）；
     ② 温缓存不再碰 readRowMeta；③ 温缓存不读正文。 */
  const d9s = mkDbLib('stamps', [sess('a'), sess('b')]);
  const stamps9 = storeDb.readRowStamps();
  check('[9b] readRowStamps 回 id + 行长', Array.isArray(stamps9) && stamps9.length === 2 && stamps9.every((r) => typeof r.len === 'number' && r.len > 0), stamps9);
  const rawA9 = storeDb.readRowRaw('a');
  const lenA9 = (stamps9.find((r) => String(r.id) === 'a') || {}).len;
  check('[9b] 行长是字节长（octet_length ≠ length：中文按字节算）',
    lenA9 === Buffer.byteLength(rawA9) && Buffer.byteLength(rawA9) > String(rawA9).length,
    { len: lenA9, bytes: Buffer.byteLength(rawA9), chars: String(rawA9).length });
  check('[9b] 冷缓存第一次照样算对（指纹换口径不影响账目）', store.getUsageStats().totalInput === 200);
  const realMeta9 = storeDb.readRowMeta, realRow9 = storeDb.readRow;
  let metaCalls9 = 0, rowCalls9 = 0;
  storeDb.readRowMeta = () => { metaCalls9++; return realMeta9(); };
  storeDb.readRow = (id) => { rowCalls9++; return realRow9(id); };
  try {
    const warm9 = store.getUsageStats();
    check('[9b] 温缓存不读元数据列（readRowMeta 那条 = 卡的那 0.35s）', metaCalls9 === 0, metaCalls9);
    check('[9b] 温缓存不读正文（readRow）', rowCalls9 === 0, rowCalls9);
    check('[9b] 温缓存账目不变', warm9.totalInput === 200 && warm9.totalOutput === 400, { i: warm9.totalInput, o: warm9.totalOutput });
  } finally {
    storeDb.readRowMeta = realMeta9;
    storeDb.readRow = realRow9;
  }
  const d9b = mkDbLib('full2', [sess('a'), sess('b')]);
  const f9 = store.sessionsFull();
  check('[9] sessionsFull ok', f9.ok === true, f9);
  check('[9] 每条都有正文', f9.sessions.every((s) => s.messages.length === 2));
  check('[9] 返回的是真源数组本体（不另造一份）', f9.sessions === store.get().sessions);
  // 读不回时 sessionsFull 必须说话（调用方据此拒删孤儿图）
  storeDb.deleteRow('b');
  const d9c = mkDbLib('full3', [sess('a'), sess('b')]);
  storeDb.deleteRow('b');
  const f9c = store.sessionsFull();
  check('[9] 读不回 → ok:false（绝不返回占位 []）', f9c.ok === false, f9c);
  check('[9] 错误说清原因', /读回失败/.test(f9c.error || ''), f9c.error);

  /* ---- [10] 老库准入回落 ----
     注意：模拟「老库标记」后**不能走 store.flush()** —— 它是全量写，importAll 会把 metaFilled
     重新置 1（那是正确行为：全量写确实把列填齐了），把手工按上去的标记冲掉。
     所以这里用 storeDb.close() 模拟「进程退出但没落盘」，再 init 重开 —— 标记原样保留。 */
  console.log('\n[10] 老库/密文库/v2：一律整库老路（真行、无 metaOnly）');
  const d10 = mkDbLib('fallback', [sess('a'), sess('b')]);
  const reopen = (d) => { store.cancelMetaBackfill(); storeDb.close(); store.init(d); };
  storeDb.setMeta('metaFilled', '0'); // 模拟老库：列刚 ALTER 出来还没填
  reopen(d10);
  check('[10] metaFilled=0 → 不走懒路', store.isLazyRows() === false);
  check('[10] 读回的是真行（有正文）', store.get().sessions.every((s) => s.messages.length === 2));
  check('[10] 没有 metaOnly 标记', store.get().sessions.every((s) => s.metaOnly === undefined));
  storeDb.setMeta('metaFilled', '1');
  storeDb.setMeta('storeVersion', '2'); // 图片还没外置：migrateImages 要扫正文
  reopen(d10);
  check('[10] v2 老库 → 不走懒路', store.isLazyRows() === false);
  storeDb.setMeta('storeVersion', '3');
  storeDb.setMeta('encMode', 'per-session'); // 密文库标记（行是明文 → 会进锁定态，这正是老路语义）
  reopen(d10);
  check('[10] encMode=per-session → 不走懒路', store.isLazyRows() === false);
  check('[10] 走老路的解密分支（明文行 + 密文标记 = 锁定，语义同旧）', store.isSessionsLocked() === true);

  /* ---- [11][12] 一次性回填 ---- */
  console.log('\n[11][12] startMetaBackfill：只动元数据列，全成才置 1；失败留 0');
  const d11 = mkd('backfill');
  store.init(d11);
  store.setSessions([sess('a', { pinned: true }), sess('b', { readOnly: true }), sess('c')]);
  store.saveNow();
  store.enableDbPrimary();
  storeDb.setMeta('metaFilled', '0'); // 模拟老库
  const payloadsBefore = storeDb.readAllRows().map((r) => r.id + '|' + r.payload);
  const rb = store.startMetaBackfill();
  check('[11] 回填启动', rb.ok === true, rb);
  await sleep(600); // 3 行 < 每片 8 行 → 首片即完成
  check('[11] 全部成功后 metaFilled=1', storeDb.getMeta('metaFilled') === '1', storeDb.getMeta('metaFilled'));
  const payloadsAfter = storeDb.readAllRows().map((r) => r.id + '|' + r.payload);
  check('[11] payload 逐字节不动（只动派生列）', JSON.stringify(payloadsBefore) === JSON.stringify(payloadsAfter));
  const meta11 = storeDb.readRowMeta();
  check('[11] 列真填上了', meta11.find((r) => r.id === 'a').pinned === 1 && meta11.find((r) => r.id === 'b').readOnly === 1);
  check('[11] 标题列也对', meta11.every((r) => r.title === 't-' + r.id));
  // 回填后重启 → 应走懒路（这正是「装了新版还是慢」的解药）
  store.flush(); store.init(d11);
  check('[11] 回填后重启走懒路', store.isLazyRows() === true);
  // 失败留 0：**内存是占位行**且那行在 db 里坏了 → readRow 返回 null → 必须抛、留 0。
  // （内存是真行时回填从内存取，那是正确行为：列是内存态的派生副本，坏 payload 不影响元数据。）
  const d12 = mkDbLib('backfill-fail', [sess('a'), sess('b')]);
  check('[12] 前置：走懒路（内存是占位行）', store.isLazyRows() === true);
  storeDb.upsertRow('b', 1, 'NOT-JSON{{{'); // 坏行：readRow 解析失败返回 null
  storeDb.setMeta('metaFilled', '0');       // upsertRow 拆不出元数据时自己会置 0，这里显式钉一次
  const rb12 = store.startMetaBackfill();
  check('[12] 回填启动', rb12.ok === true, rb12);
  await sleep(600);
  check('[12] 有坏行时 metaFilled 仍为 0（半填比不填危险）', storeDb.getMeta('metaFilled') === '0', storeDb.getMeta('metaFilled'));
  check('[12] 绝不拿占位骨架把 a 的列清零（a 在坏行之前已填，标题仍是真值）', storeDb.readRowMeta().find((r) => r.id === 'a').title === 't-a');
  // 取消：定时器不许再写
  storeDb.setMeta('metaFilled', '0');
  store.startMetaBackfill();
  store.cancelMetaBackfill();
  await sleep(400);
  check('[12] 取消后不再写 metaFilled', storeDb.getMeta('metaFilled') === '0');
  // 已填齐时不重复跑
  storeDb.setMeta('metaFilled', '1');
  check('[12] 列已填齐 → 拒绝重复回填', store.startMetaBackfill().ok === false);

  /* ---- [13] JSON 老路零行为变化 ---- */
  console.log('\n[13] JSON 老路（source!=db）：不走懒路，saveNow 仍写 store.json');
  const d13 = mkd('jsonpath');
  store.init(d13);
  store.setSessions([sess('a'), sess('b')]);
  store.saveNow();
  check('[13] 默认 JSON 真源', store.isDbPrimary() === false);
  check('[13] 不走懒路', store.isLazyRows() === false);
  check('[13] 会话是真行', store.get().sessions.every((s) => s.messages.length === 2));
  store.upsertSession('a', sess('a', { title: 'JSON路改名' }));
  store.saveNow();
  const j13 = JSON.parse(fs.readFileSync(path.join(d13, 'store.json'), 'utf8'));
  check('[13] JSON 里改名生效', j13.sessions.find((s) => s.id === 'a').title === 'JSON路改名');
  check('[13] JSON 里正文完好', j13.sessions.every((s) => s.messages.length === 2));

  /* ---- [14] 端到端重启：懒路 → 改一条 → 重启 → 都在 ---- */
  console.log('\n[14] 端到端：懒路启动 → 改一条 → 重启 → 内容/顺序/元数据都在');
  const d14 = mkDbLib('e2e', [sess('a'), sess('b', { pinned: true }), sess('c')]);
  check('[14] 懒路启动', store.isLazyRows() === true);
  // 只动 b（模拟发送收尾：ensureLoaded → 改正文 → save-one）
  const r14 = store.getSessionFull('b');
  r14.session.messages.push({ id: 'm-b-3', role: 'user', content: '新问一句' });
  r14.session.updatedAt = 5000;
  store.upsertSession('b', r14.session);
  // a/c 从未加载：它们的正文必须一个字节不动
  store.flush();
  store.init(d14);
  const L14 = store.get().sessions;
  check('[14] 重启仍走懒路', store.isLazyRows() === true);
  check('[14] 三条都在、顺序不变', L14.map((s) => s.id).join(',') === 'a,b,c');
  check('[14] b 的置顶/时间戳在', L14[1].pinned === true && L14[1].updatedAt === 5000);
  check('[14] b 的新消息在', store.getSessionFull('b').session.messages.length === 3);
  check('[14] 从未加载的 a 正文完好（没被占位 [] 写没）', store.getSessionFull('a').session.messages.length === 2);
  check('[14] 从未加载的 c 正文完好', store.getSessionFull('c').session.messages.length === 2);
  check('[14] a 的正文内容逐字未变', store.getSessionFull('a').session.messages[0].content === '正文-a');

  /* ---- [15] 事故回归（2026-12「关客户端丢标题」）：密文/脏 payload 行不许把元数据列清零后还被懒路当真 ----
     真库事故形状：upsertRow 收到解不开的 payload（密文行/脏 JSON）走三列分支，INSERT OR REPLACE
     把旧行 title/时间戳列换成 DEFAULT（''/0），metaFilled 仍是 1 → 下次启动懒路照信空列，
     侧栏 110 行全变「新对话」、retention 拿 0 当年龄。修复 = payloadValid 标记 + 读端准入。 */
  console.log('\n[15] 事故回归：脏 payload 行 → 列被清 → 重启必须走整库老路，标题/时间戳/正文从 payload 读回');
  const d15 = mkDbLib('poison', [sess('a'), sess('b'), sess('c')]);
  check('[15] 前置：懒路启动', store.isLazyRows() === true);
  // 模拟事故写入：b 行被换成「解不开的 payload」（旧版三列分支的形状）
  const okPoison = storeDb.upsertRow('b', 1, 'enc:v1:not-json');
  check('[15] 脏 payload 行写入成功（行还在）', okPoison === true);
  check('[15] metaFilled 被置 0', storeDb.getMeta('metaFilled') === '0');
  check('[15] hasInvalidPayloadRows 认得这行', storeDb.hasInvalidPayloadRows() === true);
  // 关键断言：就算 metaFilled 被别的路径重新置 1（事故里就是这样），payloadValid=0 也必须拦住懒路
  storeDb.setMeta('metaFilled', '1');
  store.flush();
  store.init(d15);
  check('[15] metaFilled=1 也不许走懒路（有 payloadValid=0 的行）', store.isLazyRows() === false);
  const L15 = store.get().sessions;
  check('[15] a/c 标题没被空列吞掉', L15[0].title === 't-a' && L15[2].title === 't-c');
  check('[15] a/c 时间戳没归零（retention 年龄判定靠它）', L15[0].updatedAt === 2000 && L15[2].createdAt === 1000);
  check('[15] a/c 正文完好', L15[0].messages.length === 2 && L15[2].messages.length === 2);
  // 整库老路下一次全量写把列重新填齐（payload 是真行）→ 再下次启动恢复懒路
  store.saveNow();
  check('[15] 全量写后 hasInvalidPayloadRows 归零', storeDb.hasInvalidPayloadRows() === false);
  store.flush();
  store.init(d15);
  check('[15] 修复后再启动恢复懒路', store.isLazyRows() === true);
  check('[15] 懒路标题/时间戳如实', store.get().sessions[0].title === 't-a' && store.get().sessions[0].updatedAt === 2000);

  /* ---- [16] 事故回归 v4c（2026-12「关客户端丢标题」）：骨架写不进盘 ----
     真库事故形状：整库写把「title=''/时间戳 0、正文还在」的会话当完整真行写回。
     v3 靠读端拒入懒路兜底；v4c 把闸下沉到最底层写入口（upsertRow/importAll 的 mergeMetaFromDisk）：
     骨架载荷当场从盘上真值补回，盘上无真值则从正文自带事实推导 —— 骨架根本落不了盘。 */
  console.log('\n[16] 事故回归 v4c：骨架载荷写不进盘（底层合并闸自愈）');
  const d16 = mkDbLib('skeleton', [sess('a'), sess('b'), sess('c')]);
  check('[16] 前置：懒路启动', store.isLazyRows() === true);
  // 模拟事故写入：b 行递骨架（正文在、title/时间戳没了）—— 底层闸必须当场补回，不许落骨架
  const skel = sess('b'); skel.title = ''; skel.createdAt = 0; skel.updatedAt = 0;
  const okSkel = storeDb.upsertRow('b', 1, JSON.stringify(skel));
  check('[16] 骨架载荷被接收但已自愈（行在，payloadValid=1）', okSkel === true && storeDb.hasInvalidPayloadRows() === false);
  check('[16] 盘上没有骨架行（hasBlankMetaRows=false）', storeDb.hasBlankMetaRows() === false);
  const bOnDisk = storeDb.readRow('b');
  check('[16] b 标题从盘上真值补回', bOnDisk.title === 't-b');
  check('[16] b 时间戳从盘上真值补回', bOnDisk.createdAt === 1000 && bOnDisk.updatedAt === 2000);
  check('[16] b 正文以递进来的为准（2 条）', bOnDisk.messages.length === 2);
  storeDb.close();
  store.init(d16);
  check('[16] 无骨架 → 懒路照常', store.isLazyRows() === true);
  const L16 = store.get().sessions;
  check('[16] a/c 标题/时间戳没被空列吞掉', L16[0].title === 't-a' && L16[2].updatedAt === 2000);
  // 写端上层闸门仍在：骨架载荷（metaOnly 没标、messages 是数组、就是没标题/时间戳）拒收
  const before = storeDb.readRowRaw('a');
  const skelA = sess('a'); skelA.title = ''; skelA.updatedAt = 0;
  check('[16] upsertSession 拒收骨架载荷', store.upsertSession('a', skelA) === false);
  check('[16] 拒收后盘上 a 行一个字节没动', storeDb.readRowRaw('a') === before);
  check('[16] 拒收要说话（lastSaveError 非空）', String(store.lastSaveError()).length > 0);
  // 空会话（0 条消息、无标题无时间）是合法形状：不许误伤
  const emptyOk = store.upsertSession('e', { id: 'e', title: '', createdAt: 0, updatedAt: 0, messages: [] });
  check('[16] 真空会话不被骨架闸误伤', emptyOk === true);
  store.setSessions(store.get().sessions.filter((x) => x.id !== 'e'));
  store.saveNow();
  check('[16] 全量写后仍无骨架', storeDb.hasBlankMetaRows() === false);
  store.flush();
  store.init(d16);
  check('[16] 再启动懒路、标题如实', store.isLazyRows() === true && store.get().sessions[1].title === 't-b');

  /* ---- [17] 历史事故库（盘上 payload 已是骨架）：读端不递 ''，写回从正文推导自愈 ----
     这是 v3 防不住的形态：payload 与列一起空，合并闸抄不到旧值。v4c 的兜底推导从
     消息自带的 createdAt / 首条用户消息文字推出真元数据 —— 不是编值，是正文里的事实。 */
  console.log('\n[17] 历史事故库：盘上已骨架 → 占位标题不递空串；写回从正文推导自愈');
  const d17 = mkDbLib('wiped', [sess('a'), sess('b')]);
  // 绕过一切闸，直接把 a 的 payload+列写成骨架（模拟 v3 时代已发生的事故写入）
  const wiped = sess('a'); wiped.title = ''; wiped.createdAt = 0; wiped.updatedAt = 0;
  storeDb.upsertRow('a', 0, JSON.stringify(wiped)); // v4c 下这会被自愈 —— 所以再用 SQL 直写模拟历史残留
  const raw = JSON.stringify(wiped);
  storeDb.setMeta('metaFilled', '1');
  // 直写 SQL：绕过 upsertRow 的合并闸，制造「盘上已是骨架」的历史状态
  const dbh = storeDb._dbForTest ? storeDb._dbForTest() : null;
  if (dbh) {
    dbh.prepare("UPDATE sessions SET payload=?, title='', createdAt=0, updatedAt=0, payloadValid=1 WHERE id='a'").run(raw);
  } else {
    // 没有测试钩子就用文件级手段：关句柄 → 用 node:sqlite 直改 → 重开
    storeDb.close();
    const { DatabaseSync } = require('node:sqlite');
    const dx = new DatabaseSync(require('path').join(d17, 'store.db'));
    dx.prepare("UPDATE sessions SET payload=?, title='', createdAt=0, updatedAt=0, payloadValid=1 WHERE id='a'").run(raw);
    dx.close();
  }
  store.flush();
  store.init(d17);
  const A17 = store.get().sessions.find((x) => x.id === 'a');
  check('[17] 骨架行占位标题不递空串（渲染层放大器断粮）', A17 && A17.title === '新对话');
  check('[17] 骨架行仍是占位（正文按需取）', A17 && A17.metaOnly === true && A17.messages.length === 0);
  // 点开 a（materialize）：盘上 payload 也空 → 内存 title 保持「新对话」，但写回时底层闸从正文推导
  const full = store.getSessionFull('a');
  check('[17] 正文读回（2 条）', full.ok && full.session.messages.length === 2);
  // 模拟渲染层 save-one：把 materialize 后的行原样递回（title 仍是占位「新对话」？不 —— 推导在写端）
  // 直接把「空标题+正文」递底层（等价于事故放大器那一刀）：必须从正文推出真标题/时间戳
  const amp = { id: 'a', title: '', createdAt: 0, updatedAt: 0, messages: full.session.messages };
  storeDb.upsertRow('a', 0, JSON.stringify(amp));
  const healed = storeDb.readRow('a');
  check('[17] 写回后标题从首条用户消息推导', typeof healed.title === 'string' && healed.title.length > 0 && healed.title !== '新对话');
  check('[17] 写回后时间戳从消息 createdAt 推导', healed.createdAt > 0 && healed.updatedAt >= healed.createdAt);
  check('[17] 正文一个字节没丢', healed.messages.length === 2);
  check('[17] 自愈后无骨架行', storeDb.hasBlankMetaRows() === false);

  /* ---- [18] 非列键（trustedScripts）在占位行上缺席 —— 消费方必须先真身化 ----
     2026-12 e2e 抓到的真 bug 的回归：run_script 会话记忆存在 sess.trustedScripts，
     它**不在 META_KEYS 列里**、只活在 payload。懒路占位行只照列构造 ⇒ 该键压根不存在。
     旧 chat:start 直接读 store.get().sessions 里那一行 ⇒ 拿到 undefined ⇒ 递 [] ⇒
     annotateScriptApprovals 首行 !set.size 返回空 ⇒ 记忆永不命中（每次重新问，且
     gatedScript 要求下发位为真，连「为什么没自动放行」的说明也不画 —— 静默失效）。
     而 session-load 走 getSessionFull 会补非列键，所以「读盘看得见、聊天时读不到」。
     这一组钉的是**两条路必须同源**：占位行上缺席是设计（列没覆盖），真身化后必须可见。
     现有 test-tools [21] / test-tool-confirm [11] 用手工构造的 sess，绕过了这条真实路径 ——
     那正是单测全绿而真机红的原因，别再把记忆类断言只搭在手工对象上。 */
  console.log('\n[18] 非列键（trustedScripts）：占位行缺席、真身化后可见（记忆永不命中的回归）');
  const tools18 = require('../src/main/tools');
  const h18 = tools18.scriptHashOf({ lang: 'node', code: 'console.log("批③记忆")' });
  const d18 = mkDbLib('scripts', [sess('a', { trustedScripts: [h18] }), sess('b')]);
  const A18 = store.get().sessions.find((x) => x.id === 'a');
  check('[18] 前置：走懒路且 a 是占位行', store.isLazyRows() === true && A18.metaOnly === true);
  check('[18] trustedScripts 不在 META_KEYS 列里（这组的前提）', !storeDb.META_KEYS.includes('trustedScripts'));
  // 占位行上**没有**这个键 —— 这是设计（列没覆盖），不是 bug；bug 在于消费方拿它当真值
  check('[18] 占位行上没有 trustedScripts（直接读它 = 拿到 undefined）', A18.trustedScripts === undefined);
  const annPlaceholder = tools18.annotateScriptApprovals(
    [{ id: 's1', function: { name: 'run_script', arguments: JSON.stringify({ lang: 'node', code: 'console.log("批③记忆")' }) } }],
    Array.isArray(A18.trustedScripts) ? A18.trustedScripts : []);
  check('[18] 拿占位行判定 → 空表（这就是「记忆永不命中」的机制）', Object.keys(annPlaceholder).length === 0, annPlaceholder);
  // 真身化后：非列键从 payload 补回来（materializeSession 的「缺则补」）
  const full18 = store.getSessionFull('a');
  check('[18] getSessionFull 后 trustedScripts 可见', full18.ok && Array.isArray(full18.session.trustedScripts) && full18.session.trustedScripts.length === 1, full18.session && full18.session.trustedScripts);
  check('[18] 哈希逐字节相同（不是重新算出来的另一个值）', full18.session.trustedScripts[0] === h18);
  const annFull = tools18.annotateScriptApprovals(
    [{ id: 's1', function: { name: 'run_script', arguments: JSON.stringify({ lang: 'node', code: 'console.log("批③记忆")' }) } }],
    full18.session.trustedScripts);
  check('[18] 真身化后判定 → 命中（记忆真兑现）', annFull.s1 === true, annFull);
  // 改一字节：真身化也不该放行（信任的是这一份脚本，不是这类动作）
  const annVariant = tools18.annotateScriptApprovals(
    [{ id: 's2', function: { name: 'run_script', arguments: JSON.stringify({ lang: 'node', code: 'console.log("批③记忆!")' }) } }],
    full18.session.trustedScripts);
  check('[18] 改一字节仍不命中（真身化不等于放宽）', annVariant.s2 === undefined, annVariant);
  // 盘上事实：payload 里确实有它（掩码遍历 eachSessionString 只碰 systemPrompt + messages，不吞它）
  const disk18 = storeDb.readRow('a');
  check('[18] 盘上 payload 里 trustedScripts 在（掩码没吞）', Array.isArray(disk18.trustedScripts) && disk18.trustedScripts[0] === h18, disk18.trustedScripts);
  check('[18] 别的行仍是占位（没顺手全库拉）', store.get().sessions.find((x) => x.id === 'b').metaOnly === true);

  /* ---- [19] 对账修复（2026-12「用量和费用合计和官方界面的出入很大」）：
     ① 标题请求的账（sess.titleUsage，会话级非列键）聚进总账/按天/按会话/按模型，但不算消息数；
     ② 按天分桶用**本地时区**（官方账单按北京时间自然日切；旧 toISOString 是 UTC，
        晚上 8 点后的账全记到「明天」）；
     ③ 查不到价的 tokens 单列 unpricedInput/Output（看板明说，不冒充总费用）。 ---- */
  console.log('\n[19] 对账：标题账入账 + 本地日切 + 未计价单列');
  const localLate = new Date(2026, 11, 5, 23, 30, 0).getTime();
  const localDay = '2026-12-05';
  const d19 = mkDbLib('reconcile', [sess('a', {
    titleUsage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320, model: 'm-title', providerId: 'p1', at: localLate },
  })]);
  store.setSettings({ pricing: { 'm-title': { input: 2, output: 8, currency: 'CNY' }, 'm-known': { input: 1, output: 2, currency: 'CNY' } } });
  store.setSettings({ model: 'm-known' });
  const st19 = store.getUsageStats();
  check('[19] 标题账进总账（消息 100/200 + 标题 300/20）', st19.totalInput === 400 && st19.totalOutput === 220, { i: st19.totalInput, o: st19.totalOutput });
  check('[19] 标题账进按会话（a 的 input 含标题）', st19.bySession.a.input === 400 && st19.bySession.a.output === 220, st19.bySession.a);
  check('[19] 标题账不算消息数（它不是对话消息）', st19.bySession.a.messages === 1, st19.bySession.a.messages);
  check('[19] 标题账按自己的模型章分桶（不混进对话模型）', st19.byModel['m-title'] && st19.byModel['m-title'].input === 300 && st19.byModel['m-title'].messages === 0, st19.byModel['m-title']);
  check('[19] 标题账费用照价目表计（300/1M*2 + 20/1M*8）', Math.abs(st19.byModel['m-title'].cost - (300 / 1e6 * 2 + 20 / 1e6 * 8)) < 1e-12, st19.byModel['m-title'].cost);
  check('[19] 深夜的账落在本地那一天（不是 UTC 的明天/昨天）', st19.byDay[localDay] && st19.byDay[localDay].input >= 300, Object.keys(st19.byDay));
  check('[19] 标题账随会话落盘（structuredClone 全量克隆，非列键不丢）', (() => { store.flush(); store.init(d19); const s = store.getUsageStats(); return s.totalInput === 400; })());
  const d19b = mkDbLib('unpriced', [sess('u')]);
  store.setSettings({ model: '', pricing: {} });
  const st19b = store.getUsageStats();
  check('[19] 查不到价的 tokens 单列（不冒充总费用）', st19b.unpricedInput === 100 && st19b.unpricedOutput === 200 && st19b.totalCost === 0, { ui: st19b.unpricedInput, uo: st19b.unpricedOutput, c: st19b.totalCost });
  check('[19] 已计价的账不进未计价列', (() => { store.setSettings({ pricing: { 'm-x': { input: 1, output: 1 } }, model: 'm-x' }); const s = store.getUsageStats(); return s.unpricedInput === 0 && s.unpricedOutput === 0; })());

  /* ---- [20] 总览轻量计数（2026-12「开设置慢」第三刀）：data:summary 不再 materializeAll ----
     病灶：设置窗一开就调 data:summary → sessionsFull() → 把全部占位行读回 + JSON.parse
     （真库 136MB = 秒级同步读，主进程停摆 → 「开启时很慢才能点」）。总览只要两个数字，
     sessionCountsLite 从 msgCount 派生列取（statsLite），不拉 payload、不真行化。
     纪律：内存与盘不同账（脏行/待全量写）或列里有未知条数（-1）→ null，调用方回落老路。 */
  console.log('\n[20] sessionCountsLite：不拉 payload 报数；不同账/未知条数一律回落');
  const d20 = mkDbLib('lite', [sess('a'), sess('b'), sess('c')]);
  check('[20] 前置：走懒路（三条占位）', store.isLazyRows() === true);
  const lite20 = store.sessionCountsLite();
  check('[20] 计数正确（3 会话 6 消息，来自派生列）', lite20 && lite20.sessions === 3 && lite20.messages === 6, lite20);
  check('[20] 引用集未知要如实说（refsKnown=false）', lite20 && lite20.refsKnown === false);
  check('[20] 计数后内存仍是占位（没顺手全库拉 —— 这一刀的全部意义）', store.get().sessions.every((s) => s.metaOnly === true));
  check('[20] statsLite 直查也对（3/6）', (() => { const t = storeDb.statsLite(); return t && t.sessions === 3 && t.messages === 6; })());
  // 单行写（save-one 形状）：加一条消息 → 列跟着更新，计数即时跟上
  const a20 = store.getSessionFull('a').session;
  a20.messages.push({ id: 'm-a-3', role: 'user', content: '第三条', createdAt: 3000 });
  a20.updatedAt = 3000;
  store.upsertSession('a', a20);
  check('[20] 单行写后计数跟上（7 条）', (() => { const t = store.sessionCountsLite(); return t && t.messages === 7; })());
  check('[20] 别的行仍是占位', store.get().sessions.find((x) => x.id === 'b').metaOnly === true);
  // 脏账（setSessions 快路径把已加载行记脏）：内存比盘新 → 不敢信列，回落
  store.setSessions(store.get().sessions);
  check('[20] 有脏账 → null（回落老路，宁可慢不可撒谎）', store.sessionCountsLite() === null);
  store.flush();
  store.init(d20); // 重启回懒路（flush 的增量补写会把脏行真行化 —— 那是它的本职；这里要验的是占位态下的快路径）
  check('[20] flush 落盘 + 重启后快路径可用且数对（7 条）', (() => { const t = store.sessionCountsLite(); return store.isLazyRows() === true && t && t.messages === 7; })());
  // 未知条数（老库列没填 / 密文行）：statsLite 与 sessionCountsLite 都必须回落
  storeDb.close();
  {
    const { DatabaseSync } = require('node:sqlite');
    const dx = new DatabaseSync(path.join(d20, 'store.db'));
    dx.prepare("UPDATE sessions SET msgCount = -1 WHERE id = 'b'").run();
    dx.close();
  }
  store.init(d20);
  check('[20] 列里有未知条数 → statsLite null', storeDb.statsLite() === null);
  check('[20] 列里有未知条数 → sessionCountsLite null（回落 sessionsFull）', store.sessionCountsLite() === null);
  const f20 = store.sessionsFull(); // 老路必须仍然可用且数对
  check('[20] 回落老路语义不变（读回真行）', f20.ok === true && f20.sessions.every((s) => Array.isArray(s.messages) && s.messages.length >= 2));
  // 全是真行（无占位）：以内存为准直接数，refsKnown=true
  const lite20b = store.sessionCountsLite();
  check('[20] 全真行：内存计数 + refsKnown=true', lite20b && lite20b.sessions === 3 && lite20b.messages === 7 && lite20b.refsKnown === true, lite20b);

  /* ---- [21] 会话级接口绑定（2026-12 A 方案）：providerId 必须是**列** ----
     绑定只活一分钟就到不了发送的那一刻 —— 渲染层绑完就落盘，启动时经懒路占位行重建，
     而下一次发送读的就是占位行上的值。不进列 ⇒ 占位行上压根没有这个键 ⇒ 绑定静默失效，
     表现恰好是「界面显示绑了、包还是发给了全局那家」。这组钉的就是这条路（含清绑不许复活）。 */
  console.log('\n[21] providerId 进列：占位行带得出绑定 / 改绑只动这一列 / 清绑不被盘上旧值复活');
  const d21 = mkDbLib('bind', [sess('a', { providerId: 'p-B' }), sess('b')]);
  check('[21] 前置：走懒路（两条占位）', store.isLazyRows() === true);
  check('[21] providerId 在 META_KEYS 列里（懒路准入的前提）', storeDb.META_KEYS.includes('providerId'));
  const A21 = store.get().sessions.find((x) => x.id === 'a');
  const B21 = store.get().sessions.find((x) => x.id === 'b');
  check('[21] 占位行上读得到绑定（这一组全部意义）', A21 && A21.metaOnly === true && A21.providerId === 'p-B', A21 && A21.providerId);
  check('[21] 没绑的会话不凭空长键（缺键 = 跟随全局）', B21 && B21.providerId === undefined, B21 && B21.providerId);
  // 点开 a（materialize）：正文回来了，绑定不许被「列覆盖的标量以内存为准」洗掉 —— 也不会被盘上旧值夺走
  const full21 = store.getSessionFull('a');
  check('[21] materialize 后绑定仍在（标量以内存为准，缺也不补=不夺已有）', full21.ok && full21.session.providerId === 'p-B', full21.session && full21.session.providerId);
  check('[21] materialize 确实补了正文（不是整行没读）', full21.session.messages.length === 2);
  // 改绑（save-one 形状：渲染层 bindSessionProvider → scheduleSave → sessions:save-one）
  full21.session.providerId = 'p-C';
  store.upsertSession('a', full21.session);
  const row21 = (storeDb.readRowMeta() || []).find((r) => r.id === 'a');
  check('[21] 改绑落在列上（摘要行与正文同源）', row21 && row21.providerId === 'p-C', row21 && row21.providerId);
  store.flush();
  store.init(d21); // 重启回懒路：占位行照列重建
  const A21b = store.get().sessions.find((x) => x.id === 'a');
  check('[21] 重启后占位行带着改绑后的值', A21b && A21b.metaOnly === true && A21b.providerId === 'p-C', A21b && A21b.providerId);
  // 清绑（收回绑定、跟随全局）：delete 后列归空 —— 重启不许被盘上旧值复活
  const a21c = store.getSessionFull('a').session;
  delete a21c.providerId;
  store.upsertSession('a', a21c);
  const row21c = (storeDb.readRowMeta() || []).find((r) => r.id === 'a');
  check('[21] 清绑后列归空串（不是留着旧值）', row21c && row21c.providerId === '', row21c && row21c.providerId);
  store.flush();
  store.init(d21);
  const A21c = store.get().sessions.find((x) => x.id === 'a');
  check('[21] 清绑后重启：占位行上没有绑定（旧值没复活）', A21c && A21c.metaOnly === true && A21c.providerId === undefined, A21c && A21c.providerId);
  check('[21] 别的行不受影响（改绑只动这一列这一行）', (() => { const b = store.get().sessions.find((x) => x.id === 'b'); return b && b.providerId === undefined; })());
} catch (e) {
  fail++;
  console.error('LAZY TESTS 异常：' + (e && e.stack || e));
} finally {
  try { store.cancelMetaBackfill(); } catch {}
  try { store.disableDbPrimary(); } catch {}
  try { storeDb.close(); } catch {}
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}

console.log('\nLAZY TESTS pass=' + pass + ' fail=' + fail);
if (fail) { console.error('LAZY TESTS FAIL'); process.exit(1); }
console.log('LAZY TESTS PASS');
process.exit(0);
})();
