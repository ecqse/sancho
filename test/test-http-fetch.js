// test-http-fetch.js — 主进程出网入口（src/main/http-fetch.js）单测：纯 node + Electron 两段
//
// 钉住的契约（对应 http-fetch.js 头注释三条纪律）：
//   [1] 纯 node 环境：electronNetFetch() === null（require('electron') 是字符串路径）
//   [2] 纯 node 环境：httpFetch 就是全局 fetch 的行为 —— 真 http 服务收得到请求、响应读得回
//   [3] 未 ready 的 Electron（本测试若被 electron 跑且没 whenReady）：同样回落，不抛
//   [4] 桩驱动：app.isReady()=true + net.fetch 存在 → 必须走 net.fetch（用桩记号自证）
//   [5] 桩驱动：net.fetch 同步抛错 → 回落全局 fetch + diag 说话（绝不静默）+ 只说一次
//   [6] 桩驱动：net.fetch 返回 rejected promise（网络错误）→ 原样上抛，不吞不重试
//   [7] 静态护栏：chat-service.js / balance.js 里不许再有裸 `await fetch(` / `return fetch(`
//       （全部出网必须过 httpFetch —— 否则「走系统代理」只覆盖一半，台账口径也会分叉）
//
// 桩的办法：猴补 require.cache 里 'electron' 的 exports（Node 内置模块 id 就是 'electron'，
// 纯 node 下它已被 require 成字符串）。测完还原 —— 不留全局污染。
'use strict';
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const path = require('path');

const hf = require('../src/main/http-fetch');

let pass = 0, fail = 0;
async function t(name, fn) {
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

// —— 桩工具：换掉 require('electron') 的返回物，测完还原 ——
const electronId = require.resolve('electron');
const originalEntry = require.cache[electronId];
function stubElectron(exportsObj) {
  require.cache[electronId] = { id: electronId, filename: electronId, loaded: true, exports: exportsObj };
}
function restoreElectron() {
  if (originalEntry) require.cache[electronId] = originalEntry;
  else delete require.cache[electronId];
}

async function main() {
  // 真 http 服务：回声（把收到的 method/url/body 原样 JSON 回来）
  const seen = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body: raw });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ echo: raw, url: req.url }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  await t('[1] 纯 node：electronNetFetch() === null（electron 是路径字符串）', () => {
    restoreElectron();
    assert.strictEqual(hf.electronNetFetch(), null);
  });

  await t('[2] 纯 node：httpFetch 真发真收（POST body 逐字到达）', async () => {
    restoreElectron();
    const res = await hf.httpFetch(base + '/x', { method: 'POST', body: '{"a":1}' });
    assert.strictEqual(res.status, 200);
    const j = await res.json();
    assert.strictEqual(j.echo, '{"a":1}');
    assert.strictEqual(j.url, '/x');
  });

  await t('[3] app 未 ready（isReady()=false）→ 回落全局 fetch，不抛', async () => {
    stubElectron({ app: { isReady: () => false }, net: { fetch: () => { throw new Error('不该被调到'); } } });
    try {
      assert.strictEqual(hf.electronNetFetch(), null);
      const res = await hf.httpFetch(base + '/y');
      assert.strictEqual(res.status, 200);
    } finally { restoreElectron(); }
  });

  await t('[4] ready + net.fetch 存在 → 必须走 net.fetch（桩记号自证）', async () => {
    let called = 0;
    const fakeRes = { status: 200, json: async () => ({ via: 'net' }) };
    stubElectron({
      app: { isReady: () => true },
      net: { fetch: (url, init) => { called++; assert.strictEqual(url, base + '/z'); assert.strictEqual(init.method, 'POST'); return Promise.resolve(fakeRes); } },
    });
    try {
      const res = await hf.httpFetch(base + '/z', { method: 'POST', body: 'b' });
      assert.strictEqual(called, 1, 'net.fetch 没被调到 = 代理路径没生效');
      assert.deepStrictEqual(await res.json(), { via: 'net' });
    } finally { restoreElectron(); }
  });

  await t('[5] net.fetch 同步抛错 → 回落 + diag 说话 + 只说一次', async () => {
    const notes = [];
    hf.setDiag((m) => notes.push(m));
    stubElectron({
      app: { isReady: () => true },
      net: { fetch: () => { throw new Error('network service crashed'); } },
    });
    try {
      const r1 = await hf.httpFetch(base + '/f1');
      assert.strictEqual(r1.status, 200, '回落后必须真发出去');
      const r2 = await hf.httpFetch(base + '/f2');
      assert.strictEqual(r2.status, 200);
      assert.strictEqual(notes.length, 1, '回落告警必须说话且只说一次（每次喊=刷屏）');
      assert.ok(/net\.fetch 不可用/.test(notes[0]) && /network service crashed/.test(notes[0]), notes[0]);
    } finally { restoreElectron(); hf.setDiag(null); }
  });

  await t('[6] net.fetch 网络错误（rejected promise）→ 原样上抛，不吞不重试', async () => {
    let called = 0;
    const err = new Error('fetch failed');
    stubElectron({
      app: { isReady: () => true },
      net: { fetch: () => { called++; return Promise.reject(err); } },
    });
    try {
      await assert.rejects(() => hf.httpFetch(base + '/never'), (e) => e === err, '必须原样上抛同一个错误对象');
      assert.strictEqual(called, 1, '本模块不许自己重试（重试是 chat-service 的职责）');
    } finally { restoreElectron(); }
  });

  await t('[7] 静态护栏：chat-service / balance 无裸 fetch 出网', () => {
    for (const f of ['src/main/chat-service.js', 'src/main/balance.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
      // 只认「调用形状」：await fetch( / return fetch( / = fetch( —— 注释里提到 fetch 一词不算
      const bare = src.split('\n').map((l, i) => [i + 1, l])
        .filter(([, l]) => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .filter(([, l]) => /(^|[^.\w])(await\s+fetch\(|return\s+fetch\(|=\s*fetch\()/.test(l));
      assert.strictEqual(bare.length, 0, f + ' 还有裸 fetch 出网（必须过 httpFetch）：' + JSON.stringify(bare));
    }
  });

  srv.close();
  console.log(`\nHTTP-FETCH-TEST pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('HTTP-FETCH-TEST FAIL:', e); process.exit(1); });
