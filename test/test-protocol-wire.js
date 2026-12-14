// test-protocol-wire.js — 多协议**真路径**测试（npx electron test/test-protocol-wire.js）
//
// 与 test-protocol.js 的分工：那边钉翻译纯函数；这边钉**接线**——真 http 服务收方言请求、
// 真 SSE 解析走 chat-service 主干（重试/空闲计时/工具循环/收尾事件），只桩窗口。
// 为什么必须真路径：翻译函数全绿 ≠ 接对了（__done 没接 = 界面永久转圈；usage 口径错 = 记账全错；
// 400 降级删错对象 = anthropic 降级失效）。这些只有让字节真流过主干才验得到。
//
// 组：
//   [A] anthropic 流式：system 提顶层 / x-api-key 头 / text_delta→chat:chunk / message_stop→chat:done
//       （没有 [DONE] 字面量 —— __done 接缝的实证）/ usage 口径（start 给 input、delta 只给 output）
//   [B] anthropic 工具循环：tool_use start + input_json_delta 碎片 → chat:tool-call（id/name/arguments 配平）
//       → resumeChat 第二轮请求体里必须是 tool_result block（不是 OpenAI 的 role:tool）
//   [C] gemini 流式：contents/systemInstruction / functionCall→tool_calls（合成 id）/ STOP→done / usageMetadata
//   [D] 流内错误：anthropic error 事件 → chat:error（HTTP 200 但流里报错，不许静默吞）
//   [E] fetchModels：gemini models[].name 剥前缀；anthropic x-api-key 头
//   [F] 已退役（学习功能 2026-12 整体删除，askOnce 随之移除）；标题非流式走 maybeGenerateTitle
//   [G] openai 恒等回归：不带 protocol 字段的老请求逐字节同旧（url/头/body 三方对账）
//   [H] openai 工具轮 usage 透传：finish_reason=tool_calls 后、[DONE] 前的 usage chunk 必须随
//       chat:tool-call 下发（千问 max 工具流看板少计的根因），续跑收尾 usage 照旧走 chat:done
'use strict';
const http = require('http');
const assert = require('assert');
const chat = require('../src/main/chat-service');

const events = [];
const fakeWin = { isDestroyed: () => false, webContents: { send: (ch, p) => events.push([ch, p]) } };

function waitFor(pred, ms = 8000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    (function poll() {
      if (pred()) return resolve();
      if (Date.now() - t0 > ms) return reject(new Error('timeout waiting: ' + pred.toString()));
      setTimeout(poll, 20);
    })();
  });
}
const evOf = (ch) => events.filter(([c]) => c === ch).map(([, p]) => p);
const textOf = () => evOf('chat:chunk').map((p) => p.delta).join('');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' → ' + e.message); console.error('FAIL ' + name + ' → ' + e.message); fail++; }
}

// —— anthropic 方言 mock：记请求体/头，按剧本回流事件 ——
const aBodies = [];
const aHeaders = [];
let aScript = [];
const aSrv = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    if (req.url === '/v1/models') {
      aHeaders.push(req.headers);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4' }, { id: 'claude-opus-4' }] }));
      return;
    }
    if (req.url !== '/v1/messages') { res.writeHead(404); res.end(); return; }
    aBodies.push(JSON.parse(raw));
    aHeaders.push(req.headers);
    const body = JSON.parse(raw);
    if (!body.stream) {
      // 非流式（标题）
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'claude', content: [{ type: 'text', text: '答疑：这是答案' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 7 } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const script = aScript.shift() || [];
    for (const ev of script) res.write('event: ' + ev.type + '\ndata: ' + JSON.stringify(ev) + '\n\n');
    res.end();
  });
});

// —— gemini 方言 mock ——
const gBodies = [];
const gUrls = [];
let gScript = [];
const gSrv = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    gUrls.push(req.url);
    if (/\/models\?/.test(req.url)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'models/gemini-2.0-flash' }, { name: 'models/gemini-2.5-pro' }] }));
      return;
    }
    gBodies.push(JSON.parse(raw));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const script = gScript.shift() || [];
    for (const j of script) res.write('data: ' + JSON.stringify(j) + '\n\n');
    res.end();
  });
});

// —— openai 恒等 mock ——
const oBodies = [];
const oHeaders = [];
const oUrls = [];
let oScript = null; // [H] 用：非 null 时按剧本回流（工具轮 usage 透传），null = 老的恒等剧本
const oSrv = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    oUrls.push(req.url);
    oHeaders.push(req.headers);
    oBodies.push(JSON.parse(raw));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (oScript && oScript.length) {
      const script = oScript.shift();
      for (const j of script) res.write('data: ' + JSON.stringify(j) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.write('data: {"choices":[{"delta":{"content":"旧路"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
});

async function main() {
  await new Promise((r) => aSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => gSrv.listen(0, '127.0.0.1', r));
  await new Promise((r) => oSrv.listen(0, '127.0.0.1', r));
  const aBase = `http://127.0.0.1:${aSrv.address().port}`;
  const gBase = `http://127.0.0.1:${gSrv.address().port}`;
  const oBase = `http://127.0.0.1:${oSrv.address().port}`;

  await t('[A] anthropic 流式：方言请求 + __done 收尾 + usage 口径', async () => {
    events.length = 0;
    aScript.push([
      { type: 'message_start', message: { model: 'claude-sonnet-4', usage: { input_tokens: 100, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '，世界' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } },
      { type: 'message_stop' },
    ]);
    chat.startChat(fakeWin, { requestId: 'pa1', protocol: 'anthropic', baseUrl: aBase, apiKey: 'sk-ant-K', model: 'claude-sonnet-4', messages: [{ role: 'user', content: 'hi' }], systemPrompt: '你是助手' });
    await waitFor(() => evOf('chat:done').length > 0);
    assert.strictEqual(textOf(), '你好，世界');
    const done = evOf('chat:done')[0];
    assert.strictEqual(done.aborted, false);
    assert.strictEqual(done.finishReason, 'stop');
    assert.strictEqual(done.usage.prompt_tokens, 100, 'delta 只给 output 时 input 必须沿用 start 的');
    assert.strictEqual(done.usage.completion_tokens, 42);
    assert.strictEqual(done.model, 'claude-sonnet-4', '服务器盖章要透传');
    const b = aBodies[aBodies.length - 1];
    assert.strictEqual(b.system, '你是助手', 'system 必须提顶层');
    assert.ok(!b.messages.some((m) => m.role === 'system'));
    assert.ok(b.max_tokens > 0);
    const h = aHeaders[aHeaders.length - 1];
    assert.strictEqual(h['x-api-key'], 'sk-ant-K');
    assert.ok(h['anthropic-version']);
    assert.ok(!h.authorization, 'anthropic 不该带 Bearer');
  });

  await t('[B] anthropic 工具循环：碎片配平 + 续跑翻成 tool_result', async () => {
    events.length = 0;
    aScript.push([
      { type: 'message_start', message: { model: 'claude', usage: { input_tokens: 10, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'read_file' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"a.txt"}' } },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ]);
    aScript.push([
      { type: 'message_start', message: { model: 'claude', usage: { input_tokens: 30, output_tokens: 1 } } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '读完了' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]);
    chat.startChat(fakeWin, { requestId: 'pb1', protocol: 'anthropic', baseUrl: aBase, apiKey: 'K', model: 'claude', maxToolRounds: 8, tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }], messages: [{ role: 'user', content: '读文件' }] });
    await waitFor(() => evOf('chat:tool-call').length > 0);
    const tc = evOf('chat:tool-call')[0];
    assert.strictEqual(tc.toolCalls[0].id, 'tu_1');
    assert.strictEqual(tc.toolCalls[0].function.name, 'read_file');
    assert.deepStrictEqual(JSON.parse(tc.toolCalls[0].function.arguments), { path: 'a.txt' });
    // 工具轮 usage 必须随 tool-call 下发（用量看板少计修复）：这一轮以 tool-call 暂停收尾、
    // 不走 chat:done —— 不带 usage 的话前 N-1 轮的 tokens 在渲染层无处可记，看板只剩最后一轮零头。
    assert.ok(tc.usage, 'chat:tool-call 必须带本轮 usage');
    assert.strictEqual(tc.usage.prompt_tokens, 10);
    assert.strictEqual(tc.usage.completion_tokens, 9);
    await chat.resumeChat(fakeWin, 'pb1', [{ tool_call_id: 'tu_1', content: '文件内容' }]);
    await waitFor(() => evOf('chat:done').length > 0);
    assert.strictEqual(textOf(), '读完了');
    const b2 = aBodies[aBodies.length - 1];
    const tr = b2.messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((x) => x.type === 'tool_result'));
    assert.ok(tr, '续跑请求必须带 tool_result block');
    assert.strictEqual(tr.content.find((x) => x.type === 'tool_result').tool_use_id, 'tu_1');
    const asst = b2.messages.find((m) => m.role === 'assistant');
    assert.ok(asst.content.some((x) => x.type === 'tool_use' && x.id === 'tu_1'), 'assistant 的 tool_use 也要在');
    assert.ok(!b2.messages.some((m) => m.role === 'tool'), 'OpenAI 的 role:tool 不许漏进 anthropic 请求');
  });

  await t('[C] gemini 流式：方言请求 + functionCall + STOP 收尾', async () => {
    events.length = 0;
    gScript.push([
      { candidates: [{ content: { parts: [{ text: 'gemini 说' }] } }], modelVersion: 'gemini-2.0-flash', usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 } },
      { candidates: [{ content: { parts: [{ functionCall: { name: 'list_dir', args: { path: '.' } } }] }, finishReason: 'STOP' }] },
    ]);
    chat.startChat(fakeWin, { requestId: 'pc1', protocol: 'gemini', baseUrl: gBase, apiKey: 'GK', model: 'gemini-2.0-flash', systemPrompt: 'SYS', tools: [{ type: 'function', function: { name: 'list_dir', parameters: {} } }], messages: [{ role: 'user', content: '列目录' }] });
    await waitFor(() => evOf('chat:tool-call').length > 0);
    const tc = evOf('chat:tool-call')[0];
    assert.strictEqual(tc.toolCalls[0].function.name, 'list_dir');
    assert.deepStrictEqual(JSON.parse(tc.toolCalls[0].function.arguments), { path: '.' });
    assert.ok(tc.toolCalls[0].id, 'gemini 无 id 必须合成');
    // gemini 的 usageMetadata 同样要随工具轮下发（与 [B] 同一条纪律，方言各验一遍）
    assert.ok(tc.usage, 'gemini 工具轮必须带 usage');
    assert.strictEqual(tc.usage.prompt_tokens, 7);
    assert.strictEqual(tc.usage.completion_tokens, 3);
    assert.ok(gUrls.some((u) => u.includes(':streamGenerateContent?alt=sse&key=GK')), gUrls.join(','));
    const b = gBodies[gBodies.length - 1];
    assert.deepStrictEqual(b.systemInstruction, { parts: [{ text: 'SYS' }] });
    assert.strictEqual(b.contents[0].role, 'user');
    assert.strictEqual(b.tools[0].functionDeclarations[0].name, 'list_dir');
    // 收尾：resume 给结果 → 第二轮纯文本 STOP → done
    gScript.push([
      { candidates: [{ content: { parts: [{ text: '目录里有 a.txt' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, totalTokenCount: 28 } },
    ]);
    await chat.resumeChat(fakeWin, 'pc1', [{ tool_call_id: tc.toolCalls[0].id, content: 'a.txt' }]);
    await waitFor(() => evOf('chat:done').length > 0);
    const done = evOf('chat:done')[0];
    assert.strictEqual(done.usage.total_tokens, 28);
    const b2 = gBodies[gBodies.length - 1];
    assert.ok(b2.contents.some((c) => c.parts.some((p) => p.functionResponse)), '续跑必须带 functionResponse');
    assert.ok(b2.contents.some((c) => c.role === 'model' && c.parts.some((p) => p.functionCall)), 'assistant→model + functionCall 回填');
  });

  await t('[D] anthropic 流内错误 → chat:error（不静默）', async () => {
    events.length = 0;
    aScript.push([
      { type: 'message_start', message: { model: 'claude', usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
    ]);
    chat.startChat(fakeWin, { requestId: 'pd1', protocol: 'anthropic', baseUrl: aBase, apiKey: 'K', model: 'claude', messages: [{ role: 'user', content: 'x' }] });
    await waitFor(() => evOf('chat:error').length > 0);
    assert.ok(/Overloaded/.test(evOf('chat:error')[0].message));
    assert.strictEqual(evOf('chat:done').length, 0, '错误流不许再发 done');
  });

  await t('[E] fetchModels：gemini 剥前缀 / anthropic x-api-key', async () => {
    const g = await chat.fetchModels(gBase, 'GK', { protocol: 'gemini', providerId: 'pg' });
    assert.strictEqual(g.ok, true);
    assert.deepStrictEqual(g.models, ['gemini-2.0-flash', 'gemini-2.5-pro']);
    const a = await chat.fetchModels(aBase, 'AK', { protocol: 'anthropic', providerId: 'pa' });
    assert.strictEqual(a.ok, true);
    assert.deepStrictEqual(a.models, ['claude-opus-4', 'claude-sonnet-4']);
    assert.strictEqual(aHeaders[aHeaders.length - 1]['x-api-key'], 'AK');
  });

  await t('[G] openai 恒等回归：不带 protocol 的老请求逐字节同旧', async () => {
    events.length = 0;
    chat.startChat(fakeWin, { requestId: 'pg1', baseUrl: oBase + '/v1', apiKey: 'OK', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    await waitFor(() => evOf('chat:done').length > 0);
    assert.strictEqual(textOf(), '旧路');
    assert.strictEqual(oUrls[oUrls.length - 1], '/v1/chat/completions');
    assert.strictEqual(oHeaders[oHeaders.length - 1].authorization, 'Bearer OK');
    const b = oBodies[oBodies.length - 1];
    assert.deepStrictEqual(b.stream_options, { include_usage: true }, 'openai 的 stream_options 必须还在');
    assert.strictEqual(b.messages[b.messages.length - 1].content, 'hi');
  });

  await t('[H] openai 工具轮 usage 透传：[DONE] 前的 usage chunk 必须随 tool-call 下发', async () => {
    // 千问/DashScope 的真实形状：finish_reason=tool_calls 之后、[DONE] 之前发 usage chunk
    // （stream_options.include_usage）。旧实现 tool-call 不带 usage → 几十轮的工具请求
    // 用量看板只记最后一轮（用户报的「千问 max 数据没统计进去」）。
    events.length = 0;
    oScript = []; // 剧本队列（[H] 起用）：先清空再 push，null.push 会当场炸
    oScript.push([
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_h1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] } }] },
      { choices: [{ finish_reason: 'tool_calls', delta: {} }] },
      { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 40, total_tokens: 1040 } },
    ]);
    chat.startChat(fakeWin, { requestId: 'ph1', baseUrl: oBase + '/v1', apiKey: 'OK', model: 'qwen3.8-max', maxToolRounds: 8, tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }], messages: [{ role: 'user', content: '读文件' }] });
    await waitFor(() => evOf('chat:tool-call').length > 0);
    const tc = evOf('chat:tool-call')[0];
    assert.ok(tc.usage, 'openai 工具轮必须带 usage');
    assert.strictEqual(tc.usage.prompt_tokens, 1000);
    assert.strictEqual(tc.usage.completion_tokens, 40);
    assert.strictEqual(tc.usage.total_tokens, 1040);
    // 续跑收尾：最后一轮的 usage 照旧走 chat:done（渲染层把两边相加才是全账）
    oScript.push([
      { choices: [{ delta: { content: '读完了' } }] },
      { choices: [{ finish_reason: 'stop', delta: {} }] },
      { choices: [], usage: { prompt_tokens: 1200, completion_tokens: 10, total_tokens: 1210 } },
    ]);
    await chat.resumeChat(fakeWin, 'ph1', [{ tool_call_id: 'call_h1', content: '文件内容' }]);
    await waitFor(() => evOf('chat:done').length > 0);
    const done = evOf('chat:done')[0];
    assert.strictEqual(done.usage.prompt_tokens, 1200);
    assert.strictEqual(done.usage.completion_tokens, 10);
    chat.stopChat('ph1'); // 清毒标记，不给后续用例留残留
  });

  aSrv.close(); gSrv.close(); oSrv.close();
  console.log(`\nPROTOCOL-WIRE pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('PROTOCOL-WIRE FAIL:', e); process.exit(1); });
