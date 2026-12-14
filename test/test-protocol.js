// test-protocol.js — 多协议适配层（src/shared/protocol.js）单测：纯 node
//
// 钉住的契约：
//   [1] openai 恒等：buildBody / translateStreamEvent / translateResponse 逐字节不动（默认零行为变化的自证）
//   [2] normalize：认不得的一律回落 openai（脏字段不许把请求发去错误端点）
//   [3] endpoint：三家 URL/鉴权头形状 + base 带不带 /v1 两种都认（绝不拼出 /v1/v1）
//   [4] anthropic 请求翻译：system 提顶层 / tool 结果→tool_result / tool_calls→tool_use / 图片→base64 source
//   [5] anthropic 流事件：text_delta→content / thinking_delta→reasoning_content / input_json_delta→tool_calls 增量
//       （跨事件 state 累积 index）/ message_delta→finish_reason 映射 / message_stop→__done
//   [6] gemini 请求翻译：system→systemInstruction / role assistant→model / tool→functionResponse / 图片→inlineData
//   [7] gemini 流事件：parts.text→content / thought→reasoning_content / functionCall→tool_calls（合成 id）/
//       finishReason STOP 有工具→tool_calls / usageMetadata→统一 usage
//   [8] 非流式响应翻译：两家 → choices[0].message.content（标题/答疑的消费形状）
//   [9] 模型列表：gemini models[].name 剥前缀 / anthropic data[].id
//   [10] 脏数据不炸：null/缺字段/坏 JSON arguments → dropped 计数，不抛
//   [11] 往返一致性：anthropic/gemini 的 tool_use 请求翻译 → 流事件翻译 → 累积出的 tool_calls
//        与 OpenAI 形状逐字段同构（id/name/arguments 配平 —— 这是工具循环能跑的前提）
'use strict';
const assert = require('assert');
const P = require('../src/shared/protocol');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' → ' + e.message); console.error('FAIL ' + name + ' → ' + e.message); fail++; }
}

const OA_PARAMS = {
  model: 'm', stream: true, temperature: 0.5,
  messages: [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'assistant', content: '我读一下', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '文件内容' },
  ],
  tools: [{ type: 'function', function: { name: 'read_file', description: '读', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
};

t('[1] openai 恒等（三个方向逐字节不动）', () => {
  assert.strictEqual(P.buildBody('openai', OA_PARAMS).body, OA_PARAMS, 'buildBody 必须返回同一个对象（不是深拷贝）');
  const chunk = { choices: [{ delta: { content: 'x' } }] };
  assert.strictEqual(P.translateStreamEvent('openai', chunk, P.newStreamState('openai')), chunk);
  const resp = { choices: [{ message: { content: 'y' } }] };
  assert.strictEqual(P.translateResponse('openai', resp), resp);
});

t('[2] normalize 回落 openai', () => {
  for (const bad of [undefined, null, '', 'claude', 'GEMINI-pro', 42, {}]) assert.strictEqual(P.normalize(bad), 'openai');
  assert.strictEqual(P.normalize('Anthropic'), 'anthropic');
  assert.strictEqual(P.normalize(' GEMINI '), 'gemini');
});

t('[3] endpoint 形状 + /v1 两种 base 都认', () => {
  const oa = P.endpoint('openai', 'https://x.com/v1/', 'm', true, 'K');
  assert.strictEqual(oa.url, 'https://x.com/v1/chat/completions');
  assert.strictEqual(oa.headers.Authorization, 'Bearer K');
  for (const base of ['https://api.anthropic.com', 'https://api.anthropic.com/v1']) {
    const a = P.endpoint('anthropic', base, 'claude', true, 'K');
    assert.strictEqual(a.url, 'https://api.anthropic.com/v1/messages', base);
    assert.strictEqual(a.headers['x-api-key'], 'K');
    assert.ok(a.headers['anthropic-version']);
  }
  const g = P.endpoint('gemini', 'https://generativelanguage.googleapis.com', 'gemini-2.0-flash', true, 'K');
  assert.ok(g.url.includes('/v1beta/models/gemini-2.0-flash:streamGenerateContent?alt=sse&key=K'), g.url);
  const g2 = P.endpoint('gemini', 'https://x.com/v1beta', 'm', false, 'K');
  assert.ok(g2.url.includes(':generateContent?key=K') && !g2.url.includes('v1beta/v1beta'), g2.url);
});

t('[4] anthropic 请求翻译', () => {
  const { body, dropped } = P.buildBody('anthropic', OA_PARAMS);
  assert.strictEqual(dropped, 0);
  assert.strictEqual(body.system, '你是助手');
  assert.ok(!body.messages.some((m) => m.role === 'system'), 'system 不许留在 messages 里');
  const u0 = body.messages[0];
  assert.strictEqual(u0.role, 'user');
  assert.deepStrictEqual(u0.content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
  const asst = body.messages[1];
  assert.strictEqual(asst.content[0].type, 'text');
  assert.deepStrictEqual(asst.content[1], { type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'a.txt' } });
  const tr = body.messages[2];
  assert.deepStrictEqual(tr.content[0], { type: 'tool_result', tool_use_id: 'c1', content: '文件内容' });
  assert.strictEqual(body.tools[0].input_schema.type, 'object');
  assert.ok(body.max_tokens > 0, 'anthropic 必填 max_tokens');
});

t('[5] anthropic 流事件（跨事件 state 累积）', () => {
  const st = P.newStreamState('anthropic');
  const start = P.translateStreamEvent('anthropic', JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu1', name: 'read_file' } }), st);
  assert.deepStrictEqual(start.choices[0].delta.tool_calls[0], { index: 0, id: 'tu1', type: 'function', function: { name: 'read_file', arguments: '' } });
  const d1 = P.translateStreamEvent('anthropic', JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"pa' } }), st);
  assert.strictEqual(d1.choices[0].delta.tool_calls[0].function.arguments, '{"pa');
  const d2 = P.translateStreamEvent('anthropic', JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'th":"a"}' } }), st);
  assert.strictEqual(d2.choices[0].delta.tool_calls[0].index, 0, '第二个碎片必须还是 index 0');
  const txt = P.translateStreamEvent('anthropic', JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '你好' } }), st);
  assert.strictEqual(txt.choices[0].delta.content, '你好');
  const think = P.translateStreamEvent('anthropic', JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: '想' } }), st);
  assert.strictEqual(think.choices[0].delta.reasoning_content, '想');
  const fin = P.translateStreamEvent('anthropic', JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 10, output_tokens: 5 } }), st);
  assert.strictEqual(fin.choices[0].finish_reason, 'tool_calls');
  assert.strictEqual(fin.usage.total_tokens, 15);
  // 真实 anthropic 形状：message_start 给 input，message_delta **只带 output** —— prompt 不许被记成 0
  const st2 = P.newStreamState('anthropic');
  P.translateStreamEvent('anthropic', JSON.stringify({ type: 'message_start', message: { model: 'claude', usage: { input_tokens: 100, output_tokens: 1 } } }), st2);
  const fin2 = P.translateStreamEvent('anthropic', JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 42 } }), st2);
  assert.strictEqual(fin2.usage.prompt_tokens, 100, 'message_delta 缺 input 时必须沿用 message_start 的');
  assert.strictEqual(fin2.usage.completion_tokens, 42);
  assert.strictEqual(fin2.usage.total_tokens, 142);
  assert.deepStrictEqual(P.translateStreamEvent('anthropic', JSON.stringify({ type: 'message_stop' }), st), { __done: true });
  assert.strictEqual(P.translateStreamEvent('anthropic', JSON.stringify({ type: 'ping' }), st), null);
  assert.strictEqual(P.translateStreamEvent('anthropic', 'not json', st), null);
});

t('[6] gemini 请求翻译', () => {
  const { body, dropped } = P.buildBody('gemini', OA_PARAMS);
  assert.strictEqual(dropped, 0);
  assert.deepStrictEqual(body.systemInstruction, { parts: [{ text: '你是助手' }] });
  assert.strictEqual(body.contents[0].parts[1].inlineData.mimeType, 'image/png');
  assert.strictEqual(body.contents[1].role, 'model');
  assert.deepStrictEqual(body.contents[1].parts[1].functionCall, { name: 'read_file', args: { path: 'a.txt' } });
  assert.deepStrictEqual(body.contents[2].parts[0].functionResponse.response, { result: '文件内容' });
  assert.strictEqual(body.tools[0].functionDeclarations[0].name, 'read_file');
  assert.strictEqual(body.generationConfig.temperature, 0.5);
});

t('[7] gemini 流事件', () => {
  const st = P.newStreamState('gemini');
  const txt = P.translateStreamEvent('gemini', JSON.stringify({ candidates: [{ content: { parts: [{ text: '你好' }] } }], modelVersion: 'gemini-2.0' }), st);
  assert.strictEqual(txt.choices[0].delta.content, '你好');
  assert.strictEqual(txt.model, 'gemini-2.0');
  const think = P.translateStreamEvent('gemini', JSON.stringify({ candidates: [{ content: { parts: [{ text: '想', thought: true }] } }] }), st);
  assert.strictEqual(think.choices[0].delta.reasoning_content, '想');
  const fc = P.translateStreamEvent('gemini', JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'a' } } }] }, finishReason: 'STOP' }] }), st);
  const tc = fc.choices[0].delta.tool_calls[0];
  assert.strictEqual(tc.function.name, 'read_file');
  assert.strictEqual(tc.function.arguments, '{"path":"a"}');
  assert.ok(tc.id, 'gemini 没有 id，必须合成一个（工具配平靠它）');
  assert.strictEqual(fc.choices[0].finish_reason, 'tool_calls', 'STOP + 有工具 → tool_calls');
  const fin = P.translateStreamEvent('gemini', JSON.stringify({ candidates: [{ content: { parts: [{ text: '完' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 3, totalTokenCount: 10 } }), P.newStreamState('gemini'));
  assert.strictEqual(fin.choices[0].finish_reason, 'stop', '无工具的 STOP → stop');
  assert.strictEqual(fin.usage.prompt_tokens, 7);
  assert.strictEqual(P.translateStreamEvent('gemini', JSON.stringify({}), st), null);
});

t('[8] 非流式响应翻译（标题/答疑消费形状）', () => {
  const a = P.translateResponse('anthropic', { model: 'claude', content: [{ type: 'text', text: '标题A' }], stop_reason: 'end_turn', usage: { input_tokens: 2, output_tokens: 3 } });
  assert.strictEqual(a.choices[0].message.content, '标题A');
  assert.strictEqual(a.choices[0].finish_reason, 'stop');
  assert.strictEqual(a.usage.total_tokens, 5);
  const g = P.translateResponse('gemini', { candidates: [{ content: { parts: [{ text: '标题G' }] }, finishReason: 'STOP' }], modelVersion: 'gemini' });
  assert.strictEqual(g.choices[0].message.content, '标题G');
  const at = P.translateResponse('anthropic', { content: [{ type: 'tool_use', id: 't1', name: 'f', input: { x: 1 } }], stop_reason: 'tool_use' });
  assert.strictEqual(at.choices[0].message.tool_calls[0].function.arguments, '{"x":1}');
});

t('[9] 模型列表翻译', () => {
  assert.deepStrictEqual(P.translateModels('gemini', { models: [{ name: 'models/gemini-2.0-flash' }, { name: 'models/x' }] }), ['gemini-2.0-flash', 'x']);
  assert.deepStrictEqual(P.translateModels('anthropic', { data: [{ id: 'claude-3' }] }), ['claude-3']);
  assert.deepStrictEqual(P.translateModels('openai', { data: [{ id: 'gpt' }] }), ['gpt']);
  const gm = P.modelsEndpoint('gemini', 'https://x.com', 'K');
  assert.ok(gm.url.endsWith('/v1beta/models?key=K'));
});

t('[10] 脏数据不炸（dropped 计数，不抛）', () => {
  const dirty = { model: 'm', messages: [
    { role: 'user', content: [{ type: 'video', url: 'x' }, null, { type: 'image_url', image_url: { url: 'https://not-data' } }] },
    { role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'f', arguments: '{bad json' } }] },
    null, {},
  ] };
  for (const p of ['anthropic', 'gemini']) {
    const r = P.buildBody(p, dirty);
    assert.ok(r.dropped >= 2, p + ' 必须把翻不了的计数说出来');
  }
  assert.strictEqual(P.buildBody('anthropic', {}).body.messages.length, 0);
  assert.strictEqual(P.translateResponse('gemini', null), null);
  assert.strictEqual(P.translateStreamEvent('anthropic', null, P.newStreamState('anthropic')), null);
});

t('[11] 往返配平：请求翻译→流事件→累积 tool_calls 与 OpenAI 同构', () => {
  // anthropic：tool_use start + 两个 json 碎片 → 累积 arguments 必须 == 原参数
  const st = P.newStreamState('anthropic');
  P.translateStreamEvent('anthropic', JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'read_file' } }), st);
  let args = '';
  for (const frag of ['{"path":', '"a.txt"}']) {
    const ev = P.translateStreamEvent('anthropic', JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: frag } }), st);
    args += ev.choices[0].delta.tool_calls[0].function.arguments;
  }
  assert.deepStrictEqual(JSON.parse(args), { path: 'a.txt' });
  // gemini：functionCall 一步到位，arguments 直接可解析
  const g = P.translateStreamEvent('gemini', JSON.stringify({ candidates: [{ content: { parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] } }] }), P.newStreamState('gemini'));
  assert.deepStrictEqual(JSON.parse(g.choices[0].delta.tool_calls[0].function.arguments), { path: 'a.txt' });
});

console.log(`\nPROTOCOL-TEST pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
