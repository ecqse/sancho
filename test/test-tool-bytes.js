// test-tool-bytes.js — 工具字节账本（2026-12 token 降本批次）：纯 node 单测
//
// 钉住的契约：
//   [1] note 写 TOOLBYTES 行：rid / name / bytes / batch 累计；forget 后重新从 0 计
//   [2] 只记数不记内容：日志行里不出现结果正文哨兵串
//   [3] 绝不抛错：stream-log 炸了 note 也照常返回（记账不能把工具执行带走）
//   [4] executeTool 接线：真调 list_dir / read_file 各记一行，bytes = 真返回那份的字节数
//       （spill 外置后按预览计 —— 全文没进上下文，记全文会把账算虚）
//   [5] 静态护栏：ipc.js 的 executeTool 调用必须带 requestId；resumeChat 后必须 forget
//
// 桩的办法：猴补 require.cache 里 stream-log 的 exports（同 test-http-fetch 手法），测完还原。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const queue = [];
function t(name, fn) { queue.push([name, fn]); }
async function runAll() {
  while (queue.length) {
    const [name, fn] = queue.shift();
    try {
      await fn();
      console.log('PASS ' + name);
      pass++;
    } catch (e) {
      console.log('FAIL ' + name + ' → ' + e.message);
      console.error('FAIL ' + name + ' → ' + e.message);
      fail++;
    }
  }
}

const slId = require.resolve('../src/main/stream-log');
const origSl = require.cache[slId];
const lines = [];
function stubLog(impl) {
  require.cache[slId] = { id: slId, filename: slId, loaded: true, exports: { log: impl, enabled: () => true, logPath: () => null } };
  delete require.cache[require.resolve('../src/main/tool-bytes')];
  return require('../src/main/tool-bytes');
}
function restore() {
  if (origSl) require.cache[slId] = origSl; else delete require.cache[slId];
  delete require.cache[require.resolve('../src/main/tool-bytes')];
}

// [1] 累计与 forget
{
  const tb = stubLog((evt, detail) => lines.push(evt + ' ' + detail));
  t('[1a] note 记 TOOLBYTES 且 batch 逐条累计', () => {
    lines.length = 0;
    tb.note('r1', 'list_dir', 100);
    tb.note('r1', 'search_text', 250);
    assert.strictEqual(lines.length, 2);
    assert.ok(/^TOOLBYTES rid=r1 name=list_dir bytes=100 batch=100$/.test(lines[0]), lines[0]);
    assert.ok(/name=search_text bytes=250 batch=350$/.test(lines[1]), lines[1]);
  });
  t('[1b] 不同 rid 各记各的账', () => {
    lines.length = 0;
    tb.note('r2', 'read_file', 7);
    assert.ok(/rid=r2 .*batch=7$/.test(lines[0]), lines[0]);
  });
  t('[1c] forget 后重新从 0 计', () => {
    lines.length = 0;
    tb.forget('r1');
    tb.note('r1', 'git', 5);
    assert.ok(/rid=r1 .*batch=5$/.test(lines[0]), lines[0]);
  });
  t('[1d] 缺 rid / 脏 bytes 不炸（回落 - 与 0）', () => {
    lines.length = 0;
    tb.note(undefined, 'x', NaN);
    assert.ok(/rid=- .*bytes=0 /.test(lines[0]), lines[0]);
  });
  restore();
}

// [2] 只记数不记内容
{
  const tb = stubLog((evt, detail) => lines.push(evt + ' ' + detail));
  t('[2] 日志行只有 rid/name/bytes/batch 四个字段', () => {
    lines.length = 0;
    tb.note('r3', 'run_command', 42);
    const keys = lines[0].split(' ').slice(1).map((s) => s.split('=')[0]);
    assert.deepStrictEqual(keys, ['rid', 'name', 'bytes', 'batch']);
  });
  restore();
}

// [3] 绝不抛错
{
  const tb = stubLog(() => { throw new Error('日志炸了（测试注入）'); });
  t('[3] stream-log 抛错 note/forget 也照常返回', () => {
    tb.note('r4', 'x', 1);
    tb.forget('r4');
  });
  restore();
}

// [4] executeTool 接线（真调，临时目录当工作区；块内 await —— 清理不许跑在断言前面）
async function group4() {
  const os = require('os');
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'sancho-tb-'));
  fs.writeFileSync(path.join(ws, 'a.txt'), 'hello\n');
  const tb = stubLog((evt, detail) => lines.push(evt + ' ' + detail));
  const tools = require('../src/main/tools');
  t('[4a] list_dir 真调记一行，bytes = 返回 JSON 的字节数', async () => {
    lines.length = 0;
    const r = await tools.executeTool('list_dir', { path: '.' }, ws, { requestId: 'r5' });
    const row = lines.find((l) => l.includes('name=list_dir'));
    assert.ok(row, '没有 list_dir 的 TOOLBYTES 行');
    const want = Buffer.byteLength(JSON.stringify(r), 'utf8');
    assert.ok(row.includes('bytes=' + want + ' '), row + ' want=' + want);
    assert.ok(row.includes('rid=r5'), row);
  });
  t('[4b] read_file 也记账（单页 ≤32KB 同样进上下文）', async () => {
    lines.length = 0;
    const r = await tools.executeTool('read_file', { path: 'a.txt' }, ws, { requestId: 'r5' });
    const row = lines.find((l) => l.includes('name=read_file'));
    assert.ok(row, '没有 read_file 的 TOOLBYTES 行');
    assert.ok(row.includes('bytes=' + Buffer.byteLength(JSON.stringify(r), 'utf8') + ' '), row);
  });
  t('[4c] 不传 requestId 不炸（旧调用点行为不变）', async () => {
    lines.length = 0;
    const r = await tools.executeTool('list_dir', { path: '.' }, ws);
    assert.ok(r && r.items, '旧签名调用应照常返回：' + JSON.stringify(r).slice(0, 200));
    assert.ok(lines.some((l) => l.includes('rid=-')), '缺 rid 应回落 - 记账');
  });
  await runAll(); // 只跑本组队列（queue 里此刻只有 4a–4c）
  restore();
  fs.rmSync(ws, { recursive: true, force: true });
}

// [5] 静态护栏：接线不许被后续改动悄悄拆掉
{
  const ipc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'ipc.js'), 'utf8');
  t('[5a] ipc 的 executeTool 调用带 requestId', () => {
    assert.ok(/executeTool\(r\.name, args, st\.workspace, \{ requestId,/.test(ipc), 'executeTool 调用没带 requestId —— 字节账归因不到流');
  });
  t('[5b] resumeChat 之后 forget（防 Map 泄漏）', () => {
    assert.ok(/resumeChat\(win, requestId, toolResults\);\s*\n\s*toolBytes\.forget\(requestId\)/.test(ipc), 'resumeChat 后没有 toolBytes.forget');
  });
  t('[5c] tools.js 无模块级可变状态（热更前提，同 test-reload 口径）', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'tools.js'), 'utf8');
    const mut = src.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => /^(let|var)\s+\w/.test(l));
    assert.deepStrictEqual(mut, []);
  });
}

group4().then(() => runAll()).then(() => {
  console.log(`\nTOTAL pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
});
