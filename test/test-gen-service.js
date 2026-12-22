// test-gen-service.js — 生成通道的主进程半边（src/main/gen-service.js）集成单测：纯 node
//
// 与 test-gen-protocol 的分工：那边钉**纯函数**（分类表 / 请求体 / 响应翻译），这边钉
// **真的发一次**——起一个本地 http 服务当「服务端」，走完整条链路（http-fetch → 翻译 →
// 落 blobs → 推事件）。纯函数全绿而链路不通，是「生成永远是空的」那种事故的形状。
//
// 钉住的契约：
//   [1] b64 响应：图落 blobs 拿 blobRef（w/h 有值）、磁盘文件逐字节等于原图、
//       **推给渲染层的事件里不含 base64**（v3 图片外置的整个前提）
//   [2] 请求形状：POST {base}/images/generations、Bearer 头、body 有 model/prompt、
//       **没有 response_format**（gpt-image-1 见它就 400）
//   [3] url 响应：主进程自己下载字节再落盘（不把远端 URL 交给渲染层去每次重取）；
//       同一张图去重成同一个 hash
//   [4] 部分失败：一张成一张 404 → gen:done 带 partial 如实说，不假装全成
//   [5] HTTP 400 → gen:error 带状态码与服务端原文（别用我们的话盖掉真原因）
//   [6] data 为空 → gen:error 有人话原因（用户点了发送就得知道为什么没图）
//   [7] 带参考图（hasImage）→ 当场说「这一版不支持图生图」，**一次请求都不发**
//   [8] 空提示词 → 同样当场停下，不发请求
//   [9] stopGen：abort 活请求 → gen:error aborted:true，且 inFlight 归零
//  [10] 每条事件都回填 requestId（渲染层靠它对到消息上）
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const blobs = require('../src/main/blobs');
const gen = require('../src/main/gen-service');

// 1×1 透明 PNG（合法 PNG 头：blobs 的 sniffExt / parseImageSize 靠它认格式与宽高）
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const PNG_BUF = Buffer.from(PNG_B64, 'base64');

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 400) : '');
    console.log(line);
    console.error(line);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gen-service-test-'));
blobs.init(tmpRoot);

// —— 本地「服务端」：按提示词里的关键词分流（与 test/mock-server.js 同一个套路，独立起一份
//    是因为这里要量请求侧的形状：头、body、发了几次）。
const hits = []; // 收到的每次请求（含头与 body）
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/img.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(PNG_BUF);
      return;
    }
    if (req.method === 'GET' && req.url === '/gone.png') {
      res.writeHead(404);
      res.end('nope');
      return;
    }
    if (req.method === 'POST' && req.url.endsWith('/images/generations')) {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      hits.push({ url: req.url, auth: req.headers.authorization || '', body, raw });
      const prompt = String(body.prompt || '');
      const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

      if (prompt.includes('拒')) return json(400, { error: { message: 'bad size for this model' } });
      if (prompt.includes('空')) return json(200, { data: [] });
      if (prompt.includes('两图')) {
        return json(200, { data: [{ url: base + '/img.png' }, { url: base + '/gone.png' }] });
      }
      if (prompt.includes('链接')) return json(200, { data: [{ url: base + '/img.png' }] });
      if (prompt.includes('慢')) { setTimeout(() => json(200, { data: [{ b64_json: PNG_B64 }] }), 5000); return; }
      if (prompt.includes('两b64')) {
        return json(200, { data: [{ b64_json: PNG_B64 }, { b64_json: PNG_B64 }] });
      }
      return json(200, { data: [{ b64_json: PNG_B64 }], usage: { total_tokens: 9 }, model: 'stamp-gen-1' });
    }
    res.writeHead(404);
    res.end();
  });
});
let base = '';
function startServer() {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      base = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
}

function fakeWin(events) {
  return {
    isDestroyed: () => false,
    webContents: { send: (ch, payload) => events.push({ ch, payload }) },
  };
}

// 跑一次生成并等它收尾（startGen 自己 await 到底，返回时事件已经推完了）
async function runOne(params) {
  const events = [];
  const p = Object.assign({
    requestId: 'rid-' + Math.random().toString(36).slice(2, 8),
    sessionId: 'sid-1', providerId: 'prov-1',
    model: 'dall-e-3', baseUrl: base + '/v1', apiKey: 'K',
    protocol: 'openai',
  }, params || {});
  await gen.startGen(fakeWin(events), p);
  return { events, rid: p.requestId, done: events.find((e) => e.ch === 'gen:done'), err: events.find((e) => e.ch === 'gen:error') };
}

(async () => {
  await startServer();

  // [1][2] b64 响应 + 请求形状
  {
    hits.length = 0;
    const r = await runOne({ prompt: '画一只猫' });
    ok(!!r.done, '[1] b64 响应 → gen:done');
    const img = r.done && r.done.payload.images && r.done.payload.images[0];
    ok(!!(img && img.blobRef && /^[0-9a-f]{64}$/.test(img.blobRef.hash)), '[1] 事件带 blobRef（hash 合法）', img);
    ok(img && img.blobRef.w === 1 && img.blobRef.h === 1, '[1] blobRef 带解析出的宽高', img && img.blobRef);
    const onDisk = path.join(tmpRoot, 'blobs', img.blobRef.hash.slice(0, 2), img.blobRef.hash + '.' + img.blobRef.ext);
    ok(fs.existsSync(onDisk), '[1] 图真的落盘了');
    ok(fs.existsSync(onDisk) && Buffer.compare(fs.readFileSync(onDisk), PNG_BUF) === 0, '[1] 落盘字节与原图逐字节一致');
    // 最关键的一条：base64 不许出现在推给渲染层的事件里（否则 v3 图片外置白做）
    ok(!JSON.stringify(r.events).includes(PNG_B64.slice(0, 24)), '[1] 事件里不含 base64');
    ok(r.done.payload.model === 'stamp-gen-1', '[1] 模型名用服务端回填的那个');

    const h = hits[0] || { body: {}, auth: '', url: '' };
    ok(h.url === '/v1/images/generations', '[2] 打到 /images/generations', h.url);
    ok(h.auth === 'Bearer K', '[2] 带 Bearer 头', h.auth);
    ok(h.body.model === 'dall-e-3' && h.body.prompt === '画一只猫', '[2] body 含 model 与 prompt', h.body);
    ok(!('response_format' in h.body), '[2] 不发 response_format（gpt-image-1 见它就 400）', h.body);
    ok(!('n' in h.body) && !('size' in h.body), '[2] 没填的字段不发');
    ok(r.done.payload.requestId === r.rid && r.done.payload.requestId, '[10] 事件回填 requestId', r.done.payload.requestId);
  }

  // [3] url 响应：主进程下载 → 落盘；同图去重成同一个 hash
  {
    const a = await runOne({ prompt: '链接给图' });
    const imgA = a.done && a.done.payload.images[0];
    ok(!!imgA, '[3] url 响应 → gen:done');
    ok(imgA && imgA.blobRef.hash === blobs.refForBuffer(PNG_BUF).hash, '[3] 下载回来的字节落成同一个 hash（内容去重）');
    // 同一张图再生成一次：仍是同一个 hash（不是两个文件）
    const b = await runOne({ prompt: '两b64' });
    ok(b.done && b.done.payload.images.length === 2, '[3] 多张图都回来了');
    ok(b.done && b.done.payload.images.every((x) => x.blobRef.hash === imgA.blobRef.hash), '[3] 相同内容的多张图共用一个 blob');
  }

  // [4] 部分失败：一张成、一张 404 → 仍算 done，但 partial 如实报
  {
    const r = await runOne({ prompt: '两图' });
    ok(!!r.done, '[4] 部分失败仍回 gen:done（不整体失败）');
    ok(r.done && r.done.payload.images.length === 1, '[4] 成的那张照常交付', r.done && r.done.payload.images.length);
    ok(r.done && Array.isArray(r.done.payload.partial) && r.done.payload.partial.length === 1, '[4] partial 如实报出没成的那张', r.done && r.done.payload.partial);
  }

  // [5] HTTP 400：把状态码与服务端原文一起说出来
  {
    const r = await runOne({ prompt: '拒了' });
    ok(!!r.err && /HTTP 400/.test(r.err.payload.error), '[5] 报出状态码', r.err && r.err.payload.error);
    ok(r.err && /bad size for this model/.test(r.err.payload.error), '[5] 带上服务端原文（别盖掉真原因）', r.err && r.err.payload.error);
  }

  // [6] data 为空：说话，不静默
  {
    const r = await runOne({ prompt: '空结果' });
    ok(!!r.err && r.err.payload.error.length > 0, '[6] 没有图片时回 gen:error 且带原因', r.err && r.err.payload.error);
    ok(!r.done, '[6] 同时不许也推一条 done');
  }

  // [7] 带参考图：当场说「不支持图生图」，一次请求都不发
  {
    hits.length = 0;
    const r = await runOne({ prompt: '照着这张画', hasImage: true });
    ok(!!r.err && /图生图/.test(r.err.payload.error), '[7] 明说不支持图生图', r.err && r.err.payload.error);
    ok(hits.length === 0, '[7] 一次请求都没发出去（不静默把图丢掉就发）', hits.length);
  }

  // [8] 空提示词：同样当场停下
  {
    hits.length = 0;
    const r = await runOne({ prompt: '   ' });
    ok(!!r.err && /提示词/.test(r.err.payload.error), '[8] 明说没有提示词', r.err && r.err.payload.error);
    ok(hits.length === 0, '[8] 不发请求', hits.length);
  }

  // [9] stopGen：abort 活请求 + inFlight 归零
  {
    const events = [];
    const rid = 'rid-stop';
    const p = gen.startGen(fakeWin(events), {
      requestId: rid, sessionId: 'sid-1', providerId: 'prov-1',
      model: 'dall-e-3', baseUrl: base + '/v1', apiKey: 'K', protocol: 'openai',
      prompt: '慢图', timeoutMs: 30000,
    });
    await new Promise((r) => setTimeout(r, 200));
    ok(gen.inFlight() === 1, '[9] 在途请求计入 inFlight', gen.inFlight());
    gen.stopGen(rid);
    await p;
    const err = events.find((e) => e.ch === 'gen:error');
    ok(!!err && err.payload.aborted === true, '[9] 停止 → gen:error 带 aborted:true', err && err.payload);
    ok(gen.inFlight() === 0, '[9] 收尾后 inFlight 归零', gen.inFlight());
  }

  // [10] abortAll：退出/换账号时统一收尾
  {
    const events = [];
    const p = gen.startGen(fakeWin(events), {
      requestId: 'rid-all', sessionId: 'sid-1', providerId: 'prov-1',
      model: 'dall-e-3', baseUrl: base + '/v1', apiKey: 'K', protocol: 'openai',
      prompt: '慢图', timeoutMs: 30000,
    });
    await new Promise((r) => setTimeout(r, 200));
    gen.abortAll();
    await p;
    ok(gen.inFlight() === 0, '[10] abortAll 之后没有活请求', gen.inFlight());
    ok(events.some((e) => e.ch === 'gen:error' && e.payload.aborted === true), '[10] 在途那条被收成 aborted');
  }

  try { server.close(); } catch {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  console.log('\nGEN-SERVICE-TEST pass=' + pass + ' fail=' + fail);
  process.exit(fail ? 1 : 0);
})();
