'use strict';
/* test-store-quit-flush.js — 退出 flush 增量化（2026-12「关闭慢」）
   病灶：before-quit 的 flush 原走 saveNow 全量 = materializeAll（懒路占位行全部读回）+
   整库 clone/掩码/stringify + importAll DELETE 全部行重插（真库 5–11s）。
   修法：db 真源 + 未加密 + 无结构性待办 → 只补脏行/settings（flushRows 一个事务），
   占位行盘上字节原样；任何一步不对回落全量老路。
   本文件钉的是**行为**（不是「函数存在」）：
   [1] 无账可补 → noop，全部行逐字节不动（readRowRaw 对账，不解析再 stringify——陷阱 32）
   [2] 脏行（save-one 失败漏网）→ flush 补上，别的行逐字节不动
   [3] settings 防抖窗口内改动 → flush 补 settings 行
   [4] setSessions 行集合没变但内容变了（saveStructureIfUnchanged 快路径）→ flush 必须补那行
       （这是增量化的回归闸：旧全量 flush 是兜底网，撤了它就必须记账）
   [5] 结构性改动（行集合变了）→ pendingFull → flush 走全量，重启后条数/顺序/正文全在
   [6] JSON 老路 → flush 逐字走旧路（零行为变化）
   [7] 占位行（metaOnly）绝不许被 flush 读回重写（盘上字节原样）
   [8] 空正文覆盖闸在 flushRows 里同样生效（messages:[] 不许写没真行）
   [9] 端到端重启：flush 后重开库，条数/顺序/正文/设置全在
   注意：flush() 会 close 库（storeDb.close），读回验证必须先 store.init(d) 重开。 */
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
function mkd(tag) { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'minichat-qflush-' + tag + '-')); tmpDirs.push(d); return d; }
function sess(id, extra) {
  return Object.assign({
    id, title: 't-' + id, createdAt: 1000, updatedAt: 2000,
    messages: [
      { id: 'm-' + id + '-1', role: 'user', content: '正文-' + id },
      { id: 'm-' + id + '-2', role: 'assistant', content: '回答-' + id, createdAt: 2000 },
    ],
  }, extra || {});
}
// 建一份「已切 db 真源 + 列填齐」的库（与 test-store-lazy 同款前置）
function mkDbLib(tag, list) {
  const d = mkd(tag);
  store.init(d);
  store.setSessions(list);
  store.saveNow();
  const r = store.enableDbPrimary();
  if (!r.ok) throw new Error('前置失败 enableDbPrimary: ' + r.error);
  store.flush();
  store.init(d); // 重启：走懒路
  return d;
}
function rawAll() {
  const m = {};
  for (const s of store.get().sessions) m[s.id] = storeDb.readRowRaw(s.id);
  return m;
}
// flush 后重开库读回（flush 会 close 库，不重开 readRowRaw 全 null）
function reopenRaw(d, ids) {
  store.init(d);
  const m = {};
  for (const id of ids) m[id] = storeDb.readRowRaw(id);
  return m;
}

try {
  /* ---- [1] 无账可补 → noop，全部行逐字节不动 ---- */
  console.log('\n[1] 无账可补：flush 零开销直通，盘上字节原样');
  const d1 = mkDbLib('noop', [sess('a'), sess('b'), sess('c')]);
  check('[1] 前置：懒路', store.isLazyRows() === true);
  const before1 = rawAll();
  store.flush();
  check('[1] lastSave.mode 是 noop（取证）', store.lastSaveStats().mode === 'db-flush-noop', store.lastSaveStats());
  const after1 = reopenRaw(d1, ['a', 'b', 'c']);
  check('[1] flush 后全部行逐字节不动', ['a', 'b', 'c'].every((id) => after1[id] === before1[id]));

  /* ---- [2] 脏行：save-one 失败漏网 → flush 补上，别的行不动 ---- */
  console.log('\n[2] 脏行补写：只动那一行，别的行逐字节不动');
  const d2 = mkDbLib('dirty', [sess('a'), sess('b'), sess('c')]);
  const before2 = rawAll();
  store.getSessionFull('b');
  const realUpsert = storeDb.upsertRow;
  storeDb.upsertRow = () => false; // 模拟落盘失败
  const b2 = store.get().sessions.find((s) => s.id === 'b');
  b2.messages.push({ id: 'm-b-3', role: 'user', content: '退出前最后一句' });
  b2.updatedAt = 3000;
  store.upsertSession('b', b2); // 落盘失败 → dirtyRows.add('b')
  storeDb.upsertRow = realUpsert; // 恢复
  // 注：monkey-patch 返回 false 但没设 lastShadowError，所以 lastSaveError 可能为空；
  // 真正的判据是「flush 把 b 补上了」（下面验），不是错误消息。
  store.flush();
  check('[2] lastSave.mode 是增量（取证）', store.lastSaveStats().mode === 'db-flush', store.lastSaveStats());
  const after2 = reopenRaw(d2, ['a', 'b', 'c']);
  check('[2] a/c 行逐字节不动', after2.a === before2.a && after2.c === before2.c);
  check('[2] b 行变了（补上了）', after2.b !== before2.b);
  const bObj = JSON.parse(after2.b);
  check('[2] b 的新内容在库', bObj.messages.length === 3 && bObj.messages[2].content === '退出前最后一句');

  /* ---- [3] settings 防抖窗口内改动 → flush 补 settings 行 ---- */
  console.log('\n[3] settings 脏账：flush 补 settings 行');
  const d3 = mkDbLib('settings', [sess('a')]);
  const before3 = rawAll();
  store.setSettings({ theme: 'dark' }); // 防抖 300ms，不等它
  store.flush(); // 立刻退出
  const after3 = reopenRaw(d3, ['a']);
  check('[3] 会话行逐字节不动', after3.a === before3.a);
  check('[3] 重启后 theme=dark（settings 行补上了）', store.get().settings.theme === 'dark', store.get().settings.theme);

  /* ---- [4] setSessions 快路径：行集合没变但内容变了 → flush 必须补 ---- */
  console.log('\n[4] 回归闸：setSessions 快路径的内容改动不许被增量 flush 吞掉');
  const d4 = mkDbLib('structure', [sess('a'), sess('b')]);
  const before4 = rawAll();
  store.getSessionFull('a'); // 取回真行
  const a4 = store.get().sessions.find((x) => x.id === 'a');
  a4.messages.push({ id: 'm-a-3', role: 'user', content: '整库保存带进来的新句' });
  a4.updatedAt = 4000;
  store.setSessions(store.get().sessions); // 快路径：只写 settings 行 + 记脏账
  store.flush();
  const after4 = reopenRaw(d4, ['a', 'b']);
  check('[4] b 行逐字节不动', after4.b === before4.b);
  const aObj = JSON.parse(after4.a);
  check('[4] a 的新内容在库（没被 noop 吞掉）', aObj.messages.length === 3 && aObj.messages[2].content === '整库保存带进来的新句', aObj.messages.length);

  /* ---- [5] 结构性改动 → pendingFull → 全量，重启后全在 ---- */
  console.log('\n[5] 结构性改动：flush 走全量老路，重启后条数/顺序/正文全在');
  const d5 = mkDbLib('full', [sess('a'), sess('b'), sess('c')]);
  store.getSessionFull('a'); store.getSessionFull('b'); store.getSessionFull('c');
  const list5 = store.get().sessions.filter((s) => s.id !== 'b'); // 真删 b
  store.setSessions(list5); // 行集合变了 → pendingFull + saveNow
  store.flush();
  store.init(d5);
  const L5 = store.get().sessions;
  check('[5] 重启后 2 条', L5.length === 2, L5.length);
  check('[5] 顺序 a,c', L5.map((s) => s.id).join(',') === 'a,c');
  store.getSessionFull('a');
  check('[5] a 正文还在', store.get().sessions[0].messages.length === 2);

  /* ---- [6] JSON 老路：flush 逐字走旧路 ---- */
  console.log('\n[6] JSON 老路：flush 仍全量写 store.json（零行为变化）');
  const d6 = mkd('json');
  store.init(d6);
  store.setSessions([sess('a'), sess('b')]);
  store.saveNow(); // JSON 全量
  const jsonBefore = fs.readFileSync(path.join(d6, 'store.json'), 'utf8');
  const a6 = store.get().sessions[0];
  a6.messages.push({ id: 'm-a-3', role: 'user', content: 'JSON 路退出前一句' });
  store.flush(); // 应走 saveNow 全量
  const jsonAfter = fs.readFileSync(path.join(d6, 'store.json'), 'utf8');
  check('[6] store.json 变了（全量重写）', jsonAfter !== jsonBefore);
  check('[6] 新内容在 JSON 里', jsonAfter.includes('JSON 路退出前一句'));

  /* ---- [7] 占位行绝不许被 flush 读回重写 ---- */
  console.log('\n[7] 占位行（metaOnly）：flush 不读回不重写，盘上字节原样');
  const d7 = mkDbLib('placeholder', [sess('a'), sess('b'), sess('c')]);
  check('[7] 前置：全是占位', store.get().sessions.every((s) => s.metaOnly === true));
  const before7 = rawAll();
  store.flush();
  const after7 = reopenRaw(d7, ['a', 'b', 'c']);
  check('[7] 全部行逐字节不动（占位行不读回不重写）', ['a', 'b', 'c'].every((id) => after7[id] === before7[id]));

  /* ---- [8] 空正文覆盖闸在 flushRows 里生效 ---- */
  console.log('\n[8] 空正文覆盖闸：messages:[] 不许写没真行');
  const d8 = mkDbLib('empty', [sess('a')]);
  const before8 = storeDb.readRowRaw('a');
  const ok8 = storeDb.flushRows([{ id: 'a', ord: 0, payload: JSON.stringify({ id: 'a', title: 't-a', createdAt: 1000, updatedAt: 2000, messages: [] }) }], JSON.stringify(store.get().settings));
  check('[8] flushRows 拒收空正文覆盖', ok8 === false);
  check('[8] a 行逐字节不动', storeDb.readRowRaw('a') === before8);
  check('[8] 拒收有话说', /空正文/.test(storeDb.lastError()), storeDb.lastError());

  /* ---- [9] 端到端重启：flush 后重开库全在 ---- */
  console.log('\n[9] 端到端：flush → 重开库，条数/顺序/正文/设置全在');
  const d9 = mkDbLib('e2e', [sess('a'), sess('b'), sess('c')]);
  store.getSessionFull('b');
  const b9 = store.get().sessions.find((s) => s.id === 'b');
  b9.messages.push({ id: 'm-b-3', role: 'user', content: '端到端最后一句' });
  b9.updatedAt = 5000;
  store.upsertSession('b', b9);
  store.setSettings({ theme: 'light' });
  store.flush();
  store.init(d9);
  const L9 = store.get().sessions;
  check('[9] 3 条都在', L9.length === 3, L9.length);
  check('[9] 顺序 a,b,c', L9.map((s) => s.id).join(',') === 'a,b,c');
  check('[9] theme=light', store.get().settings.theme === 'light');
  store.getSessionFull('b');
  const b9r = store.get().sessions.find((s) => s.id === 'b');
  check('[9] b 的新句在', b9r.messages.length === 3 && b9r.messages[2].content === '端到端最后一句');
  check('[9] a/c 正文也在', (store.getSessionFull('a').session.messages.length === 2) && (store.getSessionFull('c').session.messages.length === 2));

} catch (e) {
  fail++;
  console.error('QUIT-FLUSH TESTS 异常：' + (e && e.stack || e));
} finally {
  try { store.cancelMetaBackfill(); } catch {}
  try { store.disableDbPrimary(); } catch {}
  try { storeDb.close(); } catch {}
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}

console.log('\nQUIT-FLUSH TESTS pass=' + pass + ' fail=' + fail);
if (fail) { console.error('QUIT-FLUSH TESTS FAIL'); process.exit(1); }
console.log('QUIT-FLUSH TESTS PASS');
process.exit(0);
