// test-sse.js — SSE 解析 / 中止 / 错误路径测试（npx electron test/test-sse.js）
const http = require('http');
const assert = require('assert');
const chat = require('../src/main/chat-service');

const events = [];
const fakeWin = { isDestroyed: () => false, webContents: { send: (ch, p) => events.push([ch, p]) } };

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

let postCount = 0;
const server = http.createServer((req, res) => {
  if (req.url === '/chat/completions' && req.method === 'POST') {
    postCount++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (postCount >= 2) {
      // 第二次请求：发一个 chunk 后永不结束，用于测试中止
      res.write('data: {"choices":[{"delta":{"content":"慢"}}]}\n\n');
      return;
    }
    // 事件 1：整行写
    res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
    // 事件 2：把含中文的一行从多字节字符中间切断，分两次写，验证 TextDecoder stream 模式
    const line = Buffer.from('data: {"choices":[{"delta":{"content":"好世界"}}]}\n\n', 'utf8');
    res.write(line.slice(0, 47));
    setTimeout(() => {
      res.write(line.slice(47));
      res.write(': keep-alive\n\n'); // 注释行应被忽略
      res.write('data: [DONE]\n\n');
      res.end();
    }, 50);
    return;
  }
  if (req.url === '/models') {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
    return;
  }
  res.writeHead(404);
  res.end();
});

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. 正常流：两个 chunk + [DONE]
  events.length = 0;
  chat.startChat(fakeWin, { requestId: 'r1', baseUrl: base, apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  await waitFor(() => events.some(([ch]) => ch === 'chat:done'));
  const chunks = events.filter(([ch]) => ch === 'chat:chunk').map(([, p]) => p.delta).join('');
  assert.strictEqual(chunks, '你好世界', 'UTF-8 split across chunks must decode cleanly');
  const done = events.find(([ch]) => ch === 'chat:done')[1];
  assert.strictEqual(done.aborted, false);

  // 2. 中止：慢流中途 stop → chat:done {aborted:true}
  events.length = 0;
  chat.startChat(fakeWin, { requestId: 'r2', baseUrl: base, apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  await waitFor(() => events.some(([ch]) => ch === 'chat:chunk'));
  chat.stopChat('r2');
  await waitFor(() => events.some(([ch, p]) => ch === 'chat:done' && p.aborted === true));

  // 3. 非 200：/models 401 → fetchModels 返回错误信息
  const r = await chat.fetchModels(base, 'bad');
  assert.strictEqual(r.ok, false);
  assert.ok(/Incorrect API key/.test(r.error), r.error);

  // 4. 缺配置 → chat:error 且不崩
  events.length = 0;
  chat.startChat(fakeWin, { requestId: 'r3', baseUrl: '', apiKey: '', model: 'm', messages: [] });
  await waitFor(() => events.some(([ch]) => ch === 'chat:error'));

  // 5. 空闲超时：流发一个 chunk 后永久沉默，idleTimeoutMs 到期应报中文超时错误
  events.length = 0;
  chat.startChat(fakeWin, { requestId: 'r5', baseUrl: base, apiKey: 'k', model: 'm', idleTimeoutMs: 400, messages: [{ role: 'user', content: 'hi' }] });
  await waitFor(() => events.some(([ch]) => ch === 'chat:error'), 8000);
  const to = events.find(([ch]) => ch === 'chat:error')[1];
  assert.ok(/请求超时/.test(to.message), to.message);

  // 6. 活跃流不被误杀：正常流（postCount 回到快流需计数重置不可行，改用新端口服务）
  const alive = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    let i = 0;
    const t = setInterval(() => {
      if (i >= 6) {
        clearInterval(t);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `段${i++}` } }] })}\n\n`);
    }, 250); // 每 250ms 一段，共 1.5s，超过 idleTimeoutMs=400 但持续活跃
  });
  await new Promise((r) => alive.listen(0, '127.0.0.1', r));
  events.length = 0;
  chat.startChat(fakeWin, {
    requestId: 'r6',
    baseUrl: `http://127.0.0.1:${alive.address().port}`,
    apiKey: 'k',
    model: 'm',
    idleTimeoutMs: 400,
    messages: [{ role: 'user', content: 'hi' }],
  });
  await waitFor(() => events.some(([ch]) => ch === 'chat:done'), 8000);
  const doneAlive = events.find(([ch]) => ch === 'chat:done')[1];
  assert.strictEqual(doneAlive.aborted, false, 'active stream must not be killed by idle timeout');
  const got = events.filter(([ch]) => ch === 'chat:chunk').map(([, p]) => p.delta).join('');
  assert.strictEqual(got, '段0段1段2段3段4段5');
  alive.close();

  /* 7. 工具轮续跑：上一轮正文必须回填；轮上限那句播报绝不许走 chat:chunk（CODEMAP 陷阱 84）
     真库实测的现场：一条消息里同一批读数被复述 48 遍、且正文里混着 65 条主机播报。两个独立根因：
       ① resumeChat 组 assistant 消息时把 content **写死成 ''** —— 模型看不见自己上一轮说过什么，
          于是每一轮都重新播报同一批事实（这是「复述」那一半）；
       ② 撞工具轮上限时，主进程用 `chat:chunk` 注入「（工具调用已达 N 轮上限，正在基于已有结果收尾…）」
          —— 正文是模型说的话，混进主机播报会让它随 msg.content 落盘、进历史、被「复制全文」一起复制走。
     这里跑**真路径**（真 http 服务 + 真 SSE 解析 + 真 resumeChat），只桩掉窗口。 */
  const bodies = [];
  const toolSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (bodies.length === 1) {
        // 第一轮：先说两句、再要工具（finish_reason=tool_calls）
        res.write('data: {"choices":[{"delta":{"content":"第一轮：读到 3 个文件。"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"content":"继续看下一处。"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n');
        res.write('data: [DONE]\n\n');
      } else {
        res.write('data: {"choices":[{"delta":{"content":"收尾。"}}]}\n\n');
        res.write('data: [DONE]\n\n');
      }
      res.end();
    });
  });
  await new Promise((r) => toolSrv.listen(0, '127.0.0.1', r));
  const tbase = `http://127.0.0.1:${toolSrv.address().port}`;
  const ROUND1 = '第一轮：读到 3 个文件。继续看下一处。';

  // 7a. 正常续跑：第二轮请求里那条 assistant 消息必须带上一轮的正文
  events.length = 0;
  chat.startChat(fakeWin, { requestId: 'rc1', baseUrl: tbase, apiKey: 'k', model: 'm', maxToolRounds: 48, tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }], messages: [{ role: 'user', content: '看看仓库' }] });
  await waitFor(() => events.some(([ch]) => ch === 'chat:tool-call'));
  const tcEv = events.find(([ch]) => ch === 'chat:tool-call')[1];
  assert.strictEqual(tcEv.toolCalls[0].id, 'c1');
  assert.strictEqual(tcEv.round, 1);
  await chat.resumeChat(fakeWin, 'rc1', [{ tool_call_id: 'c1', content: 'ok' }]);
  await waitFor(() => events.some(([ch]) => ch === 'chat:done'));
  const wire2 = bodies[1].messages;
  const asst = wire2.find((m) => m.role === 'assistant' && m.tool_calls);
  assert.ok(asst, '续跑请求必须带上那条带 tool_calls 的 assistant 消息');
  assert.strictEqual(asst.content, ROUND1, '上一轮正文必须回填（写死空串 = 每轮复述同一批事实的根因）');
  assert.ok(wire2.some((m) => m.role === 'tool' && m.tool_call_id === 'c1'), '工具结果与 tool_calls 必须成对');
  assert.ok(bodies[1].tools, '正常续跑仍带着 tools（还没到上限）');

  // 7b. 撞轮上限：收尾请求不许带上那句播报，也不许再有 chat:chunk 注正文
  events.length = 0;
  bodies.length = 0;
  chat.startChat(fakeWin, { requestId: 'rc2', baseUrl: tbase, apiKey: 'k', model: 'm', maxToolRounds: 1, tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }], messages: [{ role: 'user', content: '看看仓库' }] });
  await waitFor(() => events.some(([ch]) => ch === 'chat:tool-call'));
  await chat.resumeChat(fakeWin, 'rc2', [{ tool_call_id: 'c1', content: 'ok' }]); // round=2 > cap=1 → 收尾那一跳
  await waitFor(() => events.some(([ch]) => ch === 'chat:done'));
  const capChunks = events.filter(([ch]) => ch === 'chat:chunk').map(([, p]) => p.delta).join('');
  assert.ok(!/轮上限|工具调用已达/.test(capChunks), '上限播报不许走 chat:chunk（那会让它落进 msg.content）：' + capChunks);
  const capBody = bodies[bodies.length - 1];
  assert.ok(!/工具调用已达/.test(JSON.stringify(capBody)), '上限播报不许进请求正文');
  assert.ok(!capBody.tools, '撞上限后的收尾请求不再带 tools（工具已收回）');
  assert.ok(capBody.messages.some((m) => m.role === 'user' && /轮数已达上限/.test(m.content)), '上限提醒以「系统提示」的身份走 messages，而不是冒充正文');
  toolSrv.close();

  /* 8. 防重复参数分档：普通对话模型带上，推理模型一条都不带（docs/fix-deepseek-api.md 提案 1）
     为什么单独一组：那三个参数是**对所有请求生效**的全局行为，早先是悄悄加进 body 的、全仓零断言
     （连「为什么加」都只存在一份提案文档里）。判据必须**两个分支都钉** —— 只钉「普通模型有」的话，
     哪天它又变成对 o1 / reasoner 也发，测试照样绿，而真机是 400。
     这里只验请求体，不验业务：走真 http + 真 startChat，只桩窗口。 */
  const pBodies = [];
  const pSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      pBodies.push(JSON.parse(raw));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"好"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => pSrv.listen(0, '127.0.0.1', r));
  const pbase = `http://127.0.0.1:${pSrv.address().port}`;
  const runOnce = async (rid, model, extra) => {
    events.length = 0;
    chat.startChat(fakeWin, Object.assign({
      requestId: rid, baseUrl: pbase, apiKey: 'k', model, messages: [{ role: 'user', content: 'hi' }],
    }, extra || {}));
    await waitFor(() => events.some(([ch]) => ch === 'chat:done'));
    return pBodies[pBodies.length - 1];
  };

  // 8a. 普通对话模型：**默认不发罚项**（2026-10-26 修表格退化：0.6/0.6 会把表格
  //     这种高重复结构挤成稀有符号串，见 chat-service.js 那段注释）。温度兜底 0.8 仍在。
  const bChat = await runOnce('pp1', 'deepseek-chat');
  assert.strictEqual(bChat.frequency_penalty, undefined, '默认不许发 frequency_penalty');
  assert.strictEqual(bChat.presence_penalty, undefined, '默认不许发 presence_penalty');
  assert.strictEqual(bChat.temperature, 0.8, '设置里没填温度时兜底 0.8');

  // 8e. 设置里显式填了罚项：才发（能力保留，默认伤害去掉）
  const bPen = await runOnce('pp4', 'deepseek-chat', { frequencyPenalty: 0.3, presencePenalty: 0.2 });
  assert.strictEqual(bPen.frequency_penalty, 0.3, '设置里填了罚项就要发出去');
  assert.strictEqual(bPen.presence_penalty, 0.2, '设置里填了罚项就要发出去');

  // 8f. 推理模型 + 设置里填了罚项：仍然一条都不发（否则填一次设置就把 o 系打成 400）
  const bReasonPen = await runOnce('pp5', 'deepseek-reasoner', { frequencyPenalty: 0.3, presencePenalty: 0.2 });
  assert.strictEqual(bReasonPen.frequency_penalty, undefined, '推理模型即使填了罚项也不发');
  assert.strictEqual(bReasonPen.presence_penalty, undefined, '推理模型即使填了罚项也不发');

  // 8b. 设置里填了温度：以设置为准（兜底不许盖用户）
  const bUserT = await runOnce('pp2', 'deepseek-chat', { temperature: 0.3 });
  assert.strictEqual(bUserT.temperature, 0.3, '设置的温度必须盖过兜底 0.8');

  // 8c. 推理模型：一条都不带（o 系会 400「Unsupported parameter」，reasoner 不生效）
  for (const m of ['deepseek-reasoner', 'deepseek-r1', 'o3-mini', 'gpt-5', 'qwq-32b', 'qwen3-thinking']) {
    const b = await runOnce('pp-' + m, m);
    assert.strictEqual(b.frequency_penalty, undefined, m + ' 不许带 frequency_penalty');
    assert.strictEqual(b.presence_penalty, undefined, m + ' 不许带 presence_penalty');
    assert.strictEqual(b.temperature, undefined, m + ' 不许带 temperature');
  }

  // 8d. 推理模型 + 设置里填了温度：同样不发（否则填一次设置就把 o 系打成 400）
  const bReasonT = await runOnce('pp3', 'deepseek-reasoner', { temperature: 0.3 });
  assert.strictEqual(bReasonT.temperature, undefined, '推理模型即使设置里填了温度也不发');
  pSrv.close();

  /* 9. 对账修复（2026-12「用量和费用合计和官方界面的出入很大」）：
     中止/出错的流，服务端已回的 usage 必须随收尾事件下发 —— 那是真烧掉的 tokens，
     旧实现丢掉它，点一次停止/断一次流就少记一整轮的账。走真 http + 真 SSE。 */
  const uSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    // 先给一段正文 + usage（include_usage 的末尾 chunk 形状），然后永不结束（等中止）
    res.write('data: {"choices":[{"delta":{"content":"半句"}}]}\n\n');
    res.write('data: {"choices":[],"usage":{"prompt_tokens":123,"completion_tokens":45,"total_tokens":168}}\n\n');
  });
  await new Promise((r) => uSrv.listen(0, '127.0.0.1', r));
  const ubase = `http://127.0.0.1:${uSrv.address().port}`;
  events.length = 0;
  chat.startChat(fakeWin, { requestId: 'ru1', baseUrl: ubase, apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  await waitFor(() => events.some(([ch]) => ch === 'chat:chunk'));
  await waitFor(() => events.some(([ch]) => ch === 'chat:chunk') && chat.isIdle() === false);
  // 等 usage chunk 被解析（它不产生事件，给一拍让 reader 循环吃到）
  await new Promise((r) => setTimeout(r, 100));
  chat.stopChat('ru1');
  await waitFor(() => events.some(([ch, p]) => ch === 'chat:done' && p.aborted === true));
  const abortDone = events.find(([ch, p]) => ch === 'chat:done' && p.aborted === true)[1];
  assert.ok(abortDone.usage, '中止收尾必须带已收到的 usage（真烧掉的 tokens 不许丢）');
  assert.strictEqual(abortDone.usage.prompt_tokens, 123);
  assert.strictEqual(abortDone.usage.completion_tokens, 45);
  uSrv.close();

  /* 10. 缓存命中归一（2026-12 计量第二刀）：DeepSeek prompt_cache_hit_tokens /
     OpenAI 系 prompt_tokens_details.cached_tokens → cache_prompt_tokens 一个字段。
     纯函数直测 + 真流端到端（usage chunk 带命中数 → chat:done 的 usage 必须有归一字段）。 */
  const nu = chat.normalizeUsage;
  assert.strictEqual(nu(null), null, 'null 原样');
  const plain = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  assert.strictEqual(nu(plain), plain, '没有命中字段 → 原对象原样（老口径不变）');
  const ds = nu({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200 });
  assert.strictEqual(ds.cache_prompt_tokens, 800, 'DeepSeek 命中数归一');
  assert.strictEqual(ds.prompt_tokens, 1000, '总输入不改（含命中，与官方语义一致）');
  const oa = nu({ prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 600 } });
  assert.strictEqual(oa.cache_prompt_tokens, 600, 'OpenAI 系 cached_tokens 归一');
  const clamp = nu({ prompt_tokens: 100, completion_tokens: 0, total_tokens: 100, prompt_cache_hit_tokens: 999 });
  assert.strictEqual(clamp.cache_prompt_tokens, 100, '命中数钳住（不超过总输入）');
  const zero = nu({ prompt_tokens: 100, completion_tokens: 0, total_tokens: 100, prompt_cache_hit_tokens: 0 });
  assert.strictEqual(zero.cache_prompt_tokens, undefined, '命中 0 → 不加字段（与没有该字段的服务商同形）');
  // 真流：usage chunk 带 DeepSeek 命中数 → chat:done 归一
  const cSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"答"}}]}\n\n');
    res.write('data: {"choices":[],"usage":{"prompt_tokens":2000,"completion_tokens":100,"total_tokens":2100,"prompt_cache_hit_tokens":1500,"prompt_cache_miss_tokens":500}}\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
  });
  await new Promise((r) => cSrv.listen(0, '127.0.0.1', r));
  events.length = 0;
  chat.startChat(fakeWin, { requestId: 'rc1', baseUrl: `http://127.0.0.1:${cSrv.address().port}`, apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  await waitFor(() => events.some(([ch]) => ch === 'chat:done'));
  const cDone = events.find(([ch]) => ch === 'chat:done')[1];
  assert.strictEqual(cDone.usage.cache_prompt_tokens, 1500, '真流 chat:done 的 usage 带归一命中数');
  assert.strictEqual(cDone.usage.prompt_tokens, 2000, '总输入原样');
  cSrv.close();

  /* 11. 崩溃对账快照（2026-12「刷新丢流」最小档）：
     流中途渲染层死了（win destroyed），快照必须仍在且内容完整 —— 那是 boot 对账写回的唯一原料。
     stop 后快照必须摘（用户主动停：渲染层自己收尾，快照使命完成）。
     续轮不重置（resumeChat 重建历史后再进 startChat，answer/think/usageRounds 是跨轮累计的）。
     reconcileSnapshot 纯函数：只写空正文、配平悬空 tool_calls、标 stoppedRecover、不盖已有内容。 */
  // 11a. 流中途 win 销毁 → 快照仍在且内容完整
  const deadWin = { isDestroyed: () => true, webContents: { send: () => {} } };
  const snapSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"崩溃前"}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"的半句话"}}]}\n\n');
    // 永不结束：模拟「流还在跑时渲染层死了」
  });
  await new Promise((r) => snapSrv.listen(0, '127.0.0.1', r));
  const sbase = `http://127.0.0.1:${snapSrv.address().port}`;
  chat.startChat(deadWin, { requestId: 'rs1', sessionId: 'sess1', messageId: 'msg1', baseUrl: sbase, apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'hi' }] });
  await waitFor(() => { const s = chat.snapshotOf('rs1'); return s && s.answer.includes('的半句话'); });
  const snap1 = chat.snapshotOf('rs1');
  assert.ok(snap1, 'win 销毁后快照必须仍在（boot 对账的唯一原料）');
  assert.strictEqual(snap1.answer, '崩溃前的半句话', '快照正文 = 已收到的全部 delta');
  assert.strictEqual(snap1.sessionId, 'sess1');
  assert.strictEqual(snap1.messageId, 'msg1');
  assert.strictEqual(snap1.ended, false, '流还在跑 → ended=false（活流不认领）');
  // 11b. stop → 快照摘
  chat.stopChat('rs1');
  assert.strictEqual(chat.snapshotOf('rs1'), null, 'stop 后快照必须摘（渲染层自己收尾）');
  snapSrv.close();

  // 11c. 续轮不重置：工具暂停 → resume → 快照 answer 跨轮累计
  const contSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      const isResume = body.messages.some((m) => m.role === 'tool');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (!isResume) {
        res.write('data: {"choices":[{"delta":{"content":"第一轮正文。"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"cx","type":"function","function":{"name":"read_file","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n');
        res.write('data: [DONE]\n\n');
      } else {
        res.write('data: {"choices":[{"delta":{"content":"第二轮正文。"}}]}\n\n');
        res.write('data: [DONE]\n\n');
      }
      res.end();
    });
  });
  await new Promise((r) => contSrv.listen(0, '127.0.0.1', r));
  const cbase2 = `http://127.0.0.1:${contSrv.address().port}`;
  chat.startChat(fakeWin, { requestId: 'rs2', sessionId: 's2', messageId: 'm2', baseUrl: cbase2, apiKey: 'k', model: 'm', maxToolRounds: 48, tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }], messages: [{ role: 'user', content: 'go' }] });
  await waitFor(() => events.some(([ch, p]) => ch === 'chat:tool-call' && p.requestId === 'rs2'));
  const snapPause = chat.snapshotOf('rs2');
  assert.ok(snapPause.answer.includes('第一轮正文。'), '工具暂停时快照含第一轮正文');
  assert.ok(snapPause.toolCalls && snapPause.toolCalls.length === 1, '快照记下待决调用');
  await chat.resumeChat(fakeWin, 'rs2', [{ tool_call_id: 'cx', content: 'ok' }]);
  await waitFor(() => events.some(([ch, p]) => ch === 'chat:done' && p.requestId === 'rs2'));
  const snapAfter = chat.snapshotOf('rs2');
  assert.ok(snapAfter, 'done 后快照仍在（ended=true，等认领）');
  assert.strictEqual(snapAfter.ended, true);
  assert.ok(snapAfter.answer.includes('第一轮正文。'), '续轮不重置：第一轮正文仍在');
  assert.ok(snapAfter.answer.includes('第二轮正文。'), '续轮不重置：第二轮正文累加');
  assert.ok(snapAfter.answer.includes('\n\n'), '轮间空行（渲染层 onToolCall 补的 \\n\\n 快照也要有）');
  chat.dropSnapshot('rs2');
  contSrv.close();

  // 11d. reconcileSnapshot 纯函数
  const rec = chat.reconcileSnapshot;
  // 空正文 + 有内容 → 写回 + 标 stoppedRecover
  const sess1 = { id: 's', updatedAt: 0, messages: [{ id: 'm1', role: 'assistant', content: '' }] };
  const r1 = rec(sess1, { messageId: 'm1', answer: '救回的内容', think: '思考', usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, model: 'srv-model', providerId: 'p1', ended: true });
  assert.strictEqual(r1.changed, true);
  assert.strictEqual(r1.recovered, true);
  assert.strictEqual(sess1.messages[0].content, '救回的内容');
  assert.strictEqual(sess1.messages[0].reasoning, '思考');
  assert.strictEqual(sess1.messages[0].stopped, true);
  assert.strictEqual(sess1.messages[0].stoppedRecover, true);
  assert.strictEqual(sess1.messages[0].model, 'srv-model');
  assert.strictEqual(sess1.messages[0].usage.total_tokens, 15);
  // 已有内容 → 不盖（快照是旧账）
  const sess2 = { id: 's', updatedAt: 0, messages: [{ id: 'm1', role: 'assistant', content: '渲染层已收尾的完整内容' }] };
  const r2 = rec(sess2, { messageId: 'm1', answer: '旧账', ended: true });
  assert.strictEqual(r2.changed, false, '已有内容不许盖');
  assert.strictEqual(sess2.messages[0].content, '渲染层已收尾的完整内容');
  // 找不到锚 → 不动
  const sess3 = { id: 's', updatedAt: 0, messages: [{ id: 'other', role: 'assistant', content: '' }] };
  const r3 = rec(sess3, { messageId: 'm1', answer: 'x', ended: true });
  assert.strictEqual(r3.changed, false);
  // 悬空 tool_calls 配平
  const sess4 = { id: 's', updatedAt: 0, messages: [{ id: 'm1', role: 'assistant', content: '' }] };
  const r4 = rec(sess4, { messageId: 'm1', answer: '正文', toolCalls: [{ id: 'tc1', function: { name: 'f' } }], ended: true });
  assert.strictEqual(r4.changed, true);
  assert.ok(sess4.messages[0].tool_calls.length === 1);
  assert.ok(sess4.messages[0].tool_results.length === 1);
  assert.strictEqual(sess4.messages[0].tool_results[0].tool_call_id, 'tc1');
  assert.ok(/连接中断/.test(sess4.messages[0].tool_results[0].content));
  // error 快照 → 标 error 不标 stopped
  const sess5 = { id: 's', updatedAt: 0, messages: [{ id: 'm1', role: 'assistant', content: '' }] };
  rec(sess5, { messageId: 'm1', answer: '半句', errorMessage: '网络断了', ended: true });
  assert.strictEqual(sess5.messages[0].error, '网络断了');
  assert.ok(!sess5.messages[0].stopped, 'error 不标 stopped（渲染层据 error 显示错误文案）');
  // 续写叠加已有 usage
  const sess6 = { id: 's', updatedAt: 0, messages: [{ id: 'm1', role: 'assistant', content: '', usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } }] };
  rec(sess6, { messageId: 'm1', answer: '续写部分', isContinue: true, usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }, ended: true });
  assert.strictEqual(sess6.messages[0].usage.total_tokens, 180, '续写叠加前半截账');

  server.close();
  console.log('SSE TESTS PASS');
  process.exit(0);
}

main().catch((e) => {
  console.error('SSE TESTS FAIL:', e.message);
  process.exit(1);
});
