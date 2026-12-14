// test/test-model.js — 消息级模型盖章（主进程侧）：SSE 里服务器返回的 model 字段必须被采集并随 chat:done 上报
// 纯 node 可跑：node test/test-model.js   （chat-service 只在 debugMode 分支 require electron，测试不触发）
const http = require('http');
const assert = require('assert');
const chat = require('../src/main/chat-service');

function makeWin(events) {
  return { isDestroyed: () => false, webContents: { send: (ch, p) => events.push([ch, p]) } };
}

function waitFor(pred, ms = 5000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    (function poll() {
      if (pred()) return resolve();
      if (Date.now() - t0 > ms) return reject(new Error('timeout waiting: ' + pred.toString()));
      setTimeout(poll, 20);
    })();
  });
}

// 起一个一次性 SSE 服务：把 chunks 依次写成 data: 事件，按需补 [DONE]
async function withSse(chunks, opts, fn) {
  const { sendDone = true } = opts || {};
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const c of chunks) res.write(`data: ${typeof c === 'string' ? c : JSON.stringify(c)}\n\n`);
    if (sendDone) res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
  }
}

// 发一轮请求，返回 { done, chunks }
async function roundTrip(base, requestId) {
  const events = [];
  chat.startChat(makeWin(events), {
    requestId,
    baseUrl: base,
    apiKey: 'k',
    model: 'requested-model',
    messages: [{ role: 'user', content: 'hi' }],
  });
  await waitFor(() => events.some(([ch]) => ch === 'chat:done' || ch === 'chat:error'));
  const err = events.find(([ch]) => ch === 'chat:error');
  assert.ok(!err, `unexpected chat:error: ${err && err[1].message}`);
  return {
    done: events.find(([ch]) => ch === 'chat:done')[1],
    chunks: events.filter(([ch]) => ch === 'chat:chunk').map(([, p]) => p.delta).join(''),
  };
}

async function main() {
  // 1. 服务器在 chunk 里带 model=X → chat:done 必须原样上报 X（不是我们请求的 model）
  await withSse(
    [
      { model: 'mock-model-X', choices: [{ delta: { content: '你' } }] },
      { model: 'mock-model-X', choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] },
    ],
    {},
    async (base) => {
      const { done, chunks } = await roundTrip(base, 'm1');
      assert.strictEqual(chunks, '你好');
      assert.strictEqual(done.model, 'mock-model-X', '服务器盖章必须被采集并上报');
      assert.notStrictEqual(done.model, 'requested-model', '不能回落到本地请求的 model');
      assert.strictEqual(done.synthetic, undefined, '真流不该带 synthetic 标记');
    }
  );

  // 2. 服务器全程不带 model → 上报空串（渲染层据此显示「未知」，不许回填猜测值）
  await withSse(
    [{ choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] }],
    {},
    async (base) => {
      const { done } = await roundTrip(base, 'm2');
      assert.strictEqual(done.model, '', '服务器没给 model 时应为空串');
      assert.ok('model' in done, 'chat:done 必须始终带 model 字段（空串也算）');
    }
  );

  // 3. model 只出现在后续 chunk（首个 chunk 没有）也要采到
  await withSse(
    [
      { choices: [{ delta: { content: 'a' } }] },
      { model: 'late-model', choices: [{ delta: { content: 'b' }, finish_reason: 'stop' }] },
    ],
    {},
    async (base) => {
      const { done } = await roundTrip(base, 'm3');
      assert.strictEqual(done.model, 'late-model');
    }
  );

  // 4. 首个非空的 model 生效；空串视为没有，不覆盖已采到的值
  await withSse(
    [
      { model: '', choices: [{ delta: { content: 'a' } }] },
      { model: 'first-real', choices: [{ delta: { content: 'b' } }] },
      { model: 'second-one', choices: [{ delta: { content: 'c' }, finish_reason: 'stop' }] },
    ],
    {},
    async (base) => {
      const { done } = await roundTrip(base, 'm4');
      assert.strictEqual(done.model, 'first-real', '首个非空 model 生效，且不被后续覆盖');
    }
  );

  // 5. 流结束但没收到 [DONE]（服务端提前断开）同样上报 model
  await withSse(
    [{ model: 'mock-model-X', choices: [{ delta: { content: '截' } }] }],
    { sendDone: false },
    async (base) => {
      const { done } = await roundTrip(base, 'm5');
      assert.strictEqual(done.model, 'mock-model-X');
      assert.strictEqual(done.aborted, false);
    }
  );

  // 6. 中止路径：真流被用户停掉时，服务端已给过的章照记（catch 分支也要能看到 respModel）
  const slow = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ model: 'mock-model-X', choices: [{ delta: { content: '慢' } }] })}\n\n`);
    // 不再写数据、不结束：等测试主动 stop
  });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  try {
    const events = [];
    chat.startChat(makeWin(events), {
      requestId: 'm6',
      baseUrl: `http://127.0.0.1:${slow.address().port}`,
      apiKey: 'k',
      model: 'requested-model',
      messages: [{ role: 'user', content: 'hi' }],
    });
    await waitFor(() => events.some(([ch]) => ch === 'chat:chunk'));
    chat.stopChat('m6');
    await waitFor(() => events.some(([ch, p]) => ch === 'chat:done' && p.aborted === true));
    const doneAbort = events.find(([ch]) => ch === 'chat:done')[1];
    assert.strictEqual(doneAbort.model, 'mock-model-X', '中止前已收到的服务器章必须保住');
  } finally {
    slow.close();
  }

  console.log('MODEL TESTS PASS');
  process.exit(0);
}

main().catch((e) => {
  console.error('MODEL TESTS FAIL:', e.message);
  process.exit(1);
});
