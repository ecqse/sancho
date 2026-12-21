// test-idle.js — 「卡死」三条通路的护栏（纯 node：node test/test-idle.js）
//
// 背景（2026-09-24 用户实测）：「回答到一半卡死，一个光标在闪烁，思考的字数也不会变，等很久都没反应」。
// 屏上那一幕有三种完全不同的成因，而它们原本长得一模一样 —— 本文件把每一条分别钉住：
//   [A] 源侧：**心跳不许续命**。旧实现见字节就 armIdle() ⇒ 服务商只发 `: ping`、一个 token 不给时，
//       120s 空闲上限永不触发，界面永久冻住（「等很久都没反应」正是这一档）。
//   [B] 源侧的另一半：真 `data:` 载荷**必须**续命（别把正常流误杀）。
//   [C] 用户侧：**停止就是停止**。旧实现把 AbortError 当网络错误重试 ⇒ 你按了停止，同一个 rid 还会再发两次
//       （真库 egress.log 2026-09-24T03:41 实测：STOP 后同 sha 又出现两行）。
//   [D] 渲染侧：「画面没跟上」与「服务商没给」必须**在屏上说得出区别**（纯函数 stallText，从 app.js 真取）。
//   [E] 取证：源侧最长静默 ≥5s 要在 stream-log 留一行 SILENCE（下次卡死不用再从零猜）。
//
// 纪律：FAIL 行同时写 stderr（有的运行器在退出码非 0 时只回显 stderr，见 CODEMAP 陷阱 19）。
const chat = require('../src/main/chat-service');
const egress = require('../src/main/egress');
const streamLog = require('../src/main/stream-log');
const blobs = require('../src/main/blobs');
const http = require('http');
const os = require('os');
const fsx = require('fs');
const pathx = require('path');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line);
  }
}

const tmp = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'minichat-idle-'));
blobs.init(tmp);
egress.init(tmp);
function ledgerLines(rid) {
  let t = '';
  try { t = fsx.readFileSync(egress.logPath(), 'utf8'); } catch { return []; }
  return t.split('\n').filter((l) => l && l.indexOf('rid=' + rid) > 0);
}

/* ---------------- SSE 假源（真 HTTP 服务器） ---------------- */
// ⚠ 不用 `new Response(new ReadableStream(...))` 造合成响应：实测（本机探针 2026-09-24）在
// 「pull 里带 await 定时器」的形状下，流拉到第一个 chunk 就死锁（裸定时器 120ms 正常，说明不是定时器问题）。
// 真 HTTP 服务器这条路 test-wire / test-egress 都已验证能跑，而且 **abort 走的是真 fetch** ⇒ 保真度更高。
// script：[{ wait } | { raw }] 按序执行；跑完**不主动 close**（模拟「连接还在、服务商只是不给内容」）。
function sseServer(script) {
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('error', () => {});
    res.on('error', () => {}); // 客户端 abort 后继续 write 会 EPIPE：只当没发生，别把测试带走
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      (async () => {
        for (const s of script) {
          if (s.wait) await new Promise((r) => setTimeout(r, s.wait));
          if (s.raw && !res.writableEnded && !res.destroyed) { try { res.write(s.raw); } catch { /* 已断开 */ } }
        }
      })();
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    base: 'http://127.0.0.1:' + server.address().port,
    close: () => { try { server.close(); } catch { /* 已关 */ } },
  })));
}
const DONE = 'data: [DONE]\n\n';
const delta = (s) => 'data: ' + JSON.stringify({ choices: [{ delta: { content: s } }] }) + '\n\n';
const PING = ': ping\n\n'; // SSE 注释：最常见的 keep-alive 写法

// 起一轮并收回所有事件；ms 到点就算「没动静」（不判失败，交给断言去说）
function startOnce(params) {
  const evts = [];
  const win = { isDestroyed: () => false, webContents: { send: (ch, p) => evts.push({ ch, p }) } };
  chat.startChat(win, params);
  return {
    evts,
    errors: () => evts.filter((e) => e.ch === 'chat:error').map((e) => e.p && e.p.message),
    dones: () => evts.filter((e) => e.ch === 'chat:done').map((e) => e.p),
    async settle(ms) {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (evts.some((e) => e.ch === 'chat:done' || e.ch === 'chat:error')) return Date.now() - t0;
        await new Promise((r) => setTimeout(r, 25));
      }
      return -1;
    },
  };
}

(async () => {
  /* ---------------- [A] 心跳不续命 ---------------- */
  console.log('\n[A] 只有心跳（SSE 注释）时，空闲上限必须照常触发');
  {
    // 服务器每 100ms 发一次 ping、持续 3s；空闲上限设 300ms。
    // 旧实现：每次 ping 都 armIdle() → 这 3s 里永不超时 → 断言会看到「没动静」。
    const script = [];
    for (let i = 0; i < 30; i++) { script.push({ wait: 100 }); script.push({ raw: PING }); }
    const srv = await sseServer(script);
    try {
      const run = startOnce({ requestId: 'idleA', baseUrl: srv.base + '/v1', apiKey: 'k', model: 'm', idleTimeoutMs: 300, messages: [{ role: 'user', content: 'x' }] });
      const spent = await run.settle(2500);
      const errs = run.errors();
      check('心跳流：真的报出了「请求超时」（心跳没能续命）', errs.length === 1 && /请求超时/.test(errs[0]), errs);
      check('心跳流：超时发生在心跳还在继续的时候（<1.5s，不是等心跳停了才报）', spent >= 0 && spent < 1500, spent);
      check('心跳流：该 rid 在出网台账里只有 1 行（超时不重发 —— 重发会把整份请求体再送两遍）', ledgerLines('idleA').length === 1, ledgerLines('idleA'));
    } finally { srv.close(); }
  }

  /* ---------------- [B] 真载荷必须续命 ---------------- */
  console.log('\n[B] 真 data: 载荷必须续命（别把正常流误杀）');
  {
    const script = [];
    for (let i = 0; i < 6; i++) { script.push({ wait: 150 }); script.push({ raw: delta('字' + i) }); }
    script.push({ wait: 150 }); script.push({ raw: DONE });
    const srv = await sseServer(script);
    try {
      const run = startOnce({ requestId: 'idleB', baseUrl: srv.base + '/v1', apiKey: 'k', model: 'm', idleTimeoutMs: 300, messages: [{ role: 'user', content: 'x' }] });
      await run.settle(4000);
      check('正常流：没有误报超时（每个载荷间隔 150ms < 上限 300ms）', run.errors().length === 0, run.errors());
      check('正常流：照常收尾（chat:done 到了）', run.dones().length === 1, run.dones());
    } finally { srv.close(); }
  }

  /* ---------------- [C] 停止就是停止 ---------------- */
  console.log('\n[C] 点停止之后不许再重试（旧实现会再发两次）');
  {
    const orig = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (url, opts) => new Promise((_res, rej) => {
      calls++;
      const sig = opts && opts.signal;
      const abort = () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); };
      if (sig) { if (sig.aborted) abort(); else sig.addEventListener('abort', abort); }
    });
    try {
      const run = startOnce({ requestId: 'idleC', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', messages: [{ role: 'user', content: 'x' }] });
      await new Promise((r) => setTimeout(r, 80));
      chat.stopChat('idleC');
      await new Promise((r) => setTimeout(r, 4600)); // 覆盖 1s + 3s 两条退避：旧实现会在这里冒出第 2、3 次
      check('停止后只发过 1 次 fetch（不再重试）', calls === 1, calls);
      check('停止后该 rid 在出网台账里只有 1 行', ledgerLines('idleC').length === 1, ledgerLines('idleC'));
      check('停止走的是「用户中止」而非错误（chat:done aborted）', run.dones().length === 1 && run.dones()[0].aborted === true, run.dones());
      check('停止不许报 chat:error', run.errors().length === 0, run.errors());
    } finally { globalThis.fetch = orig; }
  }

  /* ---------------- [D] 两种「卡住」在屏上必须说得出区别 ---------------- */
  console.log('\n[D] stallText：源侧静默 vs 渲染侧饥饿（从 app.js 取真的那份）');
  {
    const appPath = pathx.join(__dirname, '..', 'src', 'renderer', 'app.js');
    const src = fsx.readFileSync(appPath, 'utf8');
    // 2026-11-21 拆 app.js 第二刀：stallText 搬进 smooth-pace.js —— 真身改从模块 require
    // （比正则抠源码更结实：模块加载失败会当场抛，不会静默退化成空函数）。
    const stallText = require(pathx.join(__dirname, '..', 'src', 'renderer', 'smooth-pace.js')).stallText;
    check('从 smooth-pace.js 取到真 stallText（取不到就全红，不静默跳过）', typeof stallText === 'function');
    const silence = stallText('answer', 17, 0, false);          // 源侧：积压已吐空
    const thinkSilence = stallText('think', 9, 0, false);       // 源侧·思考期
    const starve = stallText('answer', 4, 321, true);           // 渲染侧：有积压、画面没跟上
    const draining = stallText('answer', 3, 88, false);         // 正常吐字中（不该说「服务商没给」）
    check('源侧静默：说「仍在接收」+ 服务商 + 秒数', /仍在接收/.test(silence) && /服务商/.test(silence) && /17s/.test(silence), silence);
    check('源侧静默（思考期）：文案点名「思考」', /思考/.test(thinkSilence), thinkSilence);
    check('渲染侧饥饿：说「画面没跟上」且报出积压字数', /画面没跟上/.test(starve) && /321/.test(starve), starve);
    check('渲染侧饥饿：**不许**把锅甩给服务商（那是两种成因里最关键的一句）', !/服务商/.test(starve), starve);
    check('正在吐字（有积压但不饿）：说「还剩 N 字」，也不甩锅', /仍在接收/.test(draining) && /88/.test(draining) && !/服务商/.test(draining), draining);
    // 接线护栏：纯函数存在但没人用 = 白写。钉住「泵里真的在判饥饿、真的把 starved 传下去」。
    check('接线：泵里按 lastReleaseAt 判饥饿', /starved >= 2/.test(src) && /st\.lastReleaseAt/.test(src));
    check('接线：饥饿时把 starved 传给 paintStallInd', /paintStallInd\(st, starved, true\)/.test(src));
    check('接线：恢复时只撤本流那条（不动全局 removeStallInd）', /clearStallIndFor\(st\)/.test(src));
    /* 第三种解释（批次 34）：**主线程被长任务占住**。判据是「定时器迟到」—— rAF 限速不会让定时器迟到，
       所以它是这一档唯一分得开的指纹；而这一档原先连饥饿判据都看不见（判据写在 rAF 帧里，帧停了它也不跑）。 */
    const dog = stallText('answer', 5, 100, true, 3);
    check('主线程被占住：文案点名「界面被卡住」+ 迟到秒数', /界面被卡住/.test(dog) && /3s/.test(dog), dog);
    check('主线程被占住：**不许**用「服务商已…没给」或「画面没跟上」的判词（三档互斥）',
      !/服务商已/.test(dog) && !/画面没跟上/.test(dog) && /不是服务商的问题/.test(dog), dog);
    check('迟到 <1s 时不抢「画面没跟上」的位置（回落原判词）', !/界面被卡住/.test(stallText('answer', 5, 100, true, 0)));
    check('接线：看门狗挂在 setInterval 上（不依赖 rAF）', /setInterval\(renderDog, RENDER_DOG_MS\)/.test(src));
    check('接线：帧停了按真实经过时间补吐（catchUpStream(st, since)）', /catchUpStream\(st, since\)/.test(src));
    check('接线：catchUpStream 把它们记在**真实时刻**上（不看帧有没有来）', /st\.lastReleaseAt = performance\.now\(\)/.test(src));
  }

  /* ---------------- [E] 源侧静默取证 ---------------- */
  console.log('\n[E] 源侧最长静默 ≥5s 要在 stream-log 留一行 SILENCE');
  {
    const lines = [];
    const origLog = streamLog.log;
    streamLog.log = (evt, detail) => { lines.push(String(evt) + ' ' + String(detail || '')); };
    const script = [
      { raw: delta('前半截') },
      { wait: 5500 },              // 服务商在这里停了 5.5s（空闲上限设 20s ⇒ 不超时，只是静默）
      { raw: delta('后半截') },
      { raw: DONE },
    ];
    const srv = await sseServer(script);
    try {
      const run = startOnce({ requestId: 'idleE', baseUrl: srv.base + '/v1', apiKey: 'k', model: 'm', idleTimeoutMs: 20000, messages: [{ role: 'user', content: 'x' }] });
      await run.settle(9000);
      const sil = lines.filter((l) => l.indexOf('SILENCE') === 0);
      check('静默 5.5s：真写了一行 SILENCE', sil.length === 1, lines);
      check('SILENCE 行带 rid 与最长静默秒数', sil.length === 1 && /idleE/.test(sil[0]) && /max=5s|max=6s/.test(sil[0]), sil);
      check('这一轮本身正常收尾（静默 ≠ 失败）', run.dones().length === 1 && run.errors().length === 0, run.errors());
    } finally { srv.close(); streamLog.log = origLog; }
  }

  /* ---------------- [B2] 出内容之后的静默也要计时（「回答到一半卡死」那一档） ---------------- */
  console.log('\n[B2] 出内容之后的静默也要计时');
  {
    const srv = await sseServer([{ raw: delta('开头') }, { wait: 9000 }, { raw: DONE }]);
    try {
      const run = startOnce({ requestId: 'idleB2', baseUrl: srv.base + '/v1', apiKey: 'k', model: 'm', idleTimeoutMs: 400, messages: [{ role: 'user', content: 'x' }] });
      const spent = await run.settle(4000);
      const errs = run.errors();
      check('中途静默：照常报「请求超时」（拿到过头一个字之后，计时仍在跑）', errs.length === 1 && /请求超时/.test(errs[0]), errs);
      check('中途静默：超时发生在 2s 内（不是硬等 45s/120s 才说一句）', spent >= 0 && spent < 2000, spent);
    } finally { srv.close(); }
  }

  /* ---------------- [F] 空闲上限两档（纯函数） ---------------- */
  console.log('\n[F] 空闲上限两档：首字前 120s / 出内容后 45s（idleWindowMs）');
  {
    const w = chat.idleWindowMs;
    check('chat-service 导出 idleWindowMs', typeof w === 'function');
    if (typeof w === 'function') {
      check('首字前 = 120s（别误杀排队中的慢线）', w(false, undefined) === 120000, w(false, undefined));
      check('出内容后 = 45s（「回答到一半卡死」那一档）', w(true, undefined) === 45000, w(true, undefined));
      check('override 对两档都生效（测试/命令行钩子）', w(false, 300) === 300 && w(true, 300) === 300);
      check('override 非法（0 / 字符串 / 负数）→ 回落分档，**不许**当成 0ms 立刻超时',
        w(true, 0) === 45000 && w(true, 'abc') === 45000 && w(false, -5) === 120000, [w(true, 0), w(true, 'abc'), w(false, -5)]);
      check('两个常量与函数同源', chat.IDLE_FIRST_MS === 120000 && chat.IDLE_MID_MS === 45000);
    }
  }

  /* ---------------- [G] 思考期也挂静默指示（接线 + e2e 断言同步反向） ---------------- */
  console.log('\n[G] 思考期也挂静默指示（接线 + e2e 断言同步反向）');
  {
    const src2 = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    check('advanceStream 的静默分支已放开到 think（旧实现只认 answer）',
      /st\.phase === 'answer' \|\| st\.phase === 'think'/.test(src2));
    const e2eSrc = fsx.readFileSync(pathx.join(__dirname, 'e2e-scenario.js'), 'utf8');
    check('e2e 断言已反向：思考期静默**必须**挂上（stallDuringThink）',
      /report\.stallDuringThink = stallWhileThink > 0/.test(e2eSrc));
    check('e2e 里不再留旧断言 noStallDuringThink（留着就是恒真的假护栏）', !/noStallDuringThink/.test(e2eSrc));
  }

  /* ---------------- [I] 流式期间的落盘节流（92MB 全量重写 ≈1.7s 主进程同步） ---------------- */
  console.log('\n[I] 流式期间落盘必须大幅降频（一次保存 = 主进程同步 1.7s）');
  {
    const src3 = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const m2 = src3.match(/function saveDelayFor\([\s\S]*?\n\}/);
    check('从 app.js 取到真 saveDelayFor（取不到就红，不静默跳过）', !!m2);
    // 两个常量在函数外面（闭包）：从源码里读出来再注入，顺带把**值本身**钉住
    const idleMs = Number((src3.match(/const SAVE_IDLE_MS = (\d+);/) || [])[1]);
    const strmMs = Number((src3.match(/const SAVE_STREAM_MS = (\d+);/) || [])[1]);
    check('常量落盘窗口：空闲 600ms / 流式 5000ms', idleMs === 600 && strmMs === 5000, [idleMs, strmMs]);
    const saveDelayFor = m2
      ? new Function('const SAVE_IDLE_MS=' + idleMs + ', SAVE_STREAM_MS=' + strmMs + '; return (' + m2[0] + ')')()
      : () => 0;
    check('流式期间：窗口拉到 5s（不是 600ms —— 那会让每个思考停顿都触发一次 92MB 重写）',
      saveDelayFor(true) === 5000, saveDelayFor(true));
    check('非流式：仍走 600ms 防抖（别把正常编辑也拖慢）', saveDelayFor(false) === 600, saveDelayFor(false));
    // 负向断言只许**盯在 scheduleSave 的函数体里**：整份 app.js 里另有别的 600ms 定时器（无头断言会假红）
    const m3 = src3.match(/function scheduleSave\([\s\S]*?\n\}/);
    check('接线：scheduleSave 走 saveDelayFor(state.streams.size > 0)，且其函数体里不再写死 600',
      !!m3 && /saveDelayFor\(state\.streams\.size > 0\)/.test(m3[0]) && !/,\s*600\)/.test(m3[0]),
      m3 ? m3[0].replace(/\s+/g, ' ').slice(0, 120) : null);
    /* 流式期间**不落盘**（2026-09-24 收尾）：真库量到一次保存 = 1.7s 主进程同步停摆（陷阱 82），
       而 5s 窗口会被每个 chunk 重置 ⇒ 工具轮的每个间隙各来一发。判据是两条：热路径直接 return、
       结构性改动（无会话参数）必须把「待落盘的那条会话」清成 null（否则整库会被降级成单条）。 */
    check('接线：热路径在流式期间只标脏、直接 return（不 arm 定时器；2026-12-01 起队列也记）',
      /if \(sess\) \{[\s\S]{0,600}?savePendingMany\.set\(sess\.id, sess\);\s*if \(state\.streams\.size > 0\) \{\s*savePendingSess = sess;\s*return;/.test(m3 ? m3[0] : ''));
    check('接线：无会话参数（结构性改动）→ savePendingSess 清成 null，整库保存不被降级',
      /else \{\s*savePendingSess = null;/.test(m3 ? m3[0] : ''));
  }

  /* ---------------- [J] 单条会话的增量落盘（批次 34 A） ---------------- */
  console.log('\n[J] 只把变化的那一条会话递过 IPC / 落盘（整库 92MB 是 3s 级停摆）');
  {
    const store = require('../src/main/store');
    const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'minichat-upsert-'));
    store.init(dir);
    /* 夹具带全元数据（title/updatedAt/createdAt）：store/ipc 的骨架闸门（事故修复 v3）会拒收
       「有正文却空标题/零时间戳」的载荷 —— 不带就是测闸门而不是测 upsert（2026-12-01 假红实锤）。 */
    const A = { id: 'A', title: 'a', createdAt: 1, updatedAt: 1, messages: [{ id: 'a1', role: 'user', content: 'x' }] };
    const B = { id: 'B', messages: [] };
    store.setSessions([A, B]);
    const A2 = { id: 'A', title: 'a', createdAt: 1, updatedAt: 2, messages: [{ id: 'a1', role: 'user', content: 'x' }, { id: 'a2', role: 'assistant', content: 'y' }] };
    check('upsertSession：已存在的 id → 就地替换（顺序不变）',
      store.upsertSession('A', A2) === true && store.get().sessions[0] === A2 && store.get().sessions[1] === B);
    const C = { id: 'C', messages: [] };
    check('upsertSession：不存在的 id → 追加到末尾',
      store.upsertSession('C', C) === true && store.get().sessions.length === 3 && store.get().sessions[2] === C);
    check('upsertSession：别的会话**引用都没换**（真的一个字节没动）', store.get().sessions[1] === B);
    check('upsertSession：缺 id / 非法对象 → 拒绝且不抛（返回 false）',
      store.upsertSession('', C) === false && store.upsertSession('X', null) === false && store.upsertSession('X', 'str') === false);
    store.saveNow();
    const rawStore = fsx.readFileSync(pathx.join(dir, 'store.json'), 'utf8');
    check('增量落盘：磁盘上真读得回 A 的新内容与 C', rawStore.indexOf('a2') > 0 && rawStore.indexOf('"C"') > 0);
    store.closeShadow(); // 先释放影子库句柄再删目录（Windows 上 SQLite 开着会锁住临时目录 → EPERM）
    fsx.rmSync(dir, { recursive: true, force: true });

    const appSrc = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    /* 热路径带会话的调用点（2026-12-01 起多了 pickChoice/sendPickedChoices/openPromptDialog/send 四处：
       它们原来无参 scheduleSave() = 整库，真库一次 5–11s）。下限钉 7：3 处流式事件 + 4 处新改的；
       上限不钉死（后续再摘整库写只会更多），但「无参调用」不许回流到只改一条会话的路径上。 */
    const nSched = (appSrc.match(/scheduleSave\(sess\);/g) || []).length; // 带分号 = 调用点（定义那行没有分号）
    check('接线：热路径把会话传下去（saveNow(sess) + ≥7 处 scheduleSave(sess);）',
      /saveNow\(sess\);/.test(appSrc) && nSched >= 7, nSched);
    check('接线：sendSave 有会话走 save-one、没有则整库（结构性操作不降级；阶段③起整库载荷滤掉未加载行）',
      /window\.api\.saveOneSession\(sess\.id, sess\)/.test(appSrc) && /window\.api\.saveSessions\(list\)/.test(appSrc));
    check('接线：整库保存的老出口没被删（删除/排序/导入仍走它；载荷 = 已加载行 + 滤掉临时会话）',
      /const list = \(state\.sessions \|\| \[\]\)\.filter\(\(s\) => s && s\.loaded !== false && !s\.ephemeral\)/.test(appSrc) && /window\.api\.saveSessions\(list\)/.test(appSrc));
    /* 关闭慢第三刀（2026-12）：ephemeral（临时对话）绝不进落盘链路 ——
       递上去主进程会 push 进 state.sessions 而行永不落盘，退出 rowsMatchSet 永远对不上账
       → 回落整库重写（真库 13–17s）。sendSave 入口与 scheduleSave 记账两处都要拦。 */
    check('接线：sendSave/scheduleSave 拦下 ephemeral（隐藏会话不进主进程的账，退出对账才对得上）',
      /if \(sess && sess\.ephemeral\) return;/.test(appSrc) && /if \(sess\.ephemeral\) return;/.test(appSrc));
    const pre = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'preload', 'preload.js'), 'utf8');
    check('preload 暴露 saveOneSession → sessions:save-one',
      /saveOneSession: \(id, session\) => ipcRenderer\.invoke\('sessions:save-one'/.test(pre));
    const ipcSrc = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'main', 'ipc.js'), 'utf8');
    check('主进程注册 sessions:save-one 且走 store.upsertSession',
      /ipcMain\.handle\('sessions:save-one'/.test(ipcSrc) && /store\.upsertSession\(p\.id, p\.session\)/.test(ipcSrc));
    /* 真删单条化（2026-12-01）：撤销窗口到点只递 id，不整库过 IPC。三截接线各钉一刀。 */
    check('preload 暴露 deleteSession → sessions:delete-one',
      /deleteSession: \(id\) => ipcRenderer\.invoke\('sessions:delete-one'/.test(pre));
    check('主进程注册 sessions:delete-one 且走 store.removeSession',
      /ipcMain\.handle\('sessions:delete-one'/.test(ipcSrc) && /store\.removeSession\(id\)/.test(ipcSrc));
    const duSrc = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'delete-undo.js'), 'utf8');
    check('delete-undo：softDelete 真删走 sendDelete(sess.id)、撤销走 saveNow(sess)（不整库）',
      /sendDelete\(sess\.id\)/.test(duSrc) && /saveNow\(sess\); \/\/ 撤销/.test(duSrc));
    check('delete-undo：deleteRound 的落盘/撤销都带 sess（只动这一条会话）',
      /\(\) => saveNow\(sess\) \/\/ 真删/.test(duSrc));
    check('app.js：sendDelete 有通道走 delete-one、老 preload 回落整库（升级期不丢数据；载荷滤未加载行）',
      /window\.api\.deleteSession\(id\)/.test(appSrc) && /function sendDelete\(id\) \{[\s\S]{0,400}?saveSessions\(\(state\.sessions \|\| \[\]\)\.filter/.test(appSrc));
    check('app.js：DeleteUndo 接线里 sendDelete 走箭头别名层',
      /sendDelete: \(id\) => sendDelete\(id\)/.test(appSrc));
    /* 多会话同窗标脏（2026-12-01）：一个防抖窗口里两条会话先后标脏，谁也不许顶掉谁。
       行为级：从 app.js 抠真 scheduleSave/saveNow/sendSave，喂桩 api 数调用。 */
    const mSched = appSrc.match(/function scheduleSave\(sess\) \{[\s\S]*?\n\}/);
    const mNow = appSrc.match(/function saveNow\(sess\) \{[\s\S]*?\n\}/);
    check('从 app.js 取到真 scheduleSave/saveNow（取不到就红）', !!mSched && !!mNow);
    if (mSched && mNow) {
      const calls = [];
      const fakeApi = { saveOneSession: (id) => calls.push('one:' + id), saveSessions: () => calls.push('all') };
      const env = new Function('window', 'state', 'saveDelayFor', 'savePendingMany',
        'let saveTimer=null,savePendingSess=null;\n' +
        'function sendSave(sess){ if (sess && sess.id && typeof window.api.saveOneSession === "function") { window.api.saveOneSession(sess.id, sess); return; } window.api.saveSessions(state.sessions); }\n' +
        mSched[0] + '\n' + mNow[0] + '\n' +
        'return { scheduleSave, saveNow, tick: () => { const t = saveTimer; saveTimer = null; if (t) { clearTimeout(t); } } };');
      // 用真定时器跑防抖（600ms 太久，喂 saveDelayFor=()=>10）
      const h = env({ api: fakeApi }, { streams: new Map(), sessions: [] }, () => 10, new Map());
      const sA = { id: 'A' }, sB = { id: 'B' };
      h.scheduleSave(sA); h.scheduleSave(sB);
      await new Promise((r) => setTimeout(r, 60));
      check('两条会话同窗标脏 → 各落一次 save-one（后一条不顶掉前一条）',
        calls.join(',') === 'one:A,one:B', calls);
      calls.length = 0;
      h.scheduleSave(sA); h.saveNow(); // 无参 saveNow：队列里有 A → 仍走单条，不整库
      check('saveNow() 无参但队列有标脏会话 → 逐条 save-one，不整库', calls.join(',') === 'one:A', calls);
      calls.length = 0;
      h.scheduleSave(sA); h.scheduleSave(); // 无参 scheduleSave = 结构性 → 整库，且清队列
      await new Promise((r) => setTimeout(r, 60));
      check('结构性改动（无参）仍整库，且不被队列降级', calls.join(',') === 'all', calls);
      /* 并流收尾（2026-12-01）：A、B 两条流并行，A 先收尾 saveNow(A) —— B 的标脏必须留在队列里，
         不许被 A 的收尾清掉（旧实现 saveNow(sess) 里 savePendingMany.clear() 会把 B 静默丢掉）。 */
      calls.length = 0;
      const st2 = { streams: new Map([['A', {}], ['B', {}]]), sessions: [] };
      const h2 = env({ api: fakeApi }, st2, () => 10, new Map());
      h2.scheduleSave(sA); h2.scheduleSave(sB); // 流式期间：只标脏不 arm 定时器
      check('流式期间标脏不 arm 定时器（落盘时机不变）', calls.length === 0, calls);
      st2.streams.delete('A'); // A 收尾（removeStream 先于 saveNow，与 finalizeStream 同序）
      h2.saveNow(sA);
      check('A 收尾只落 A（save-one），不整库', calls.join(',') === 'one:A', calls);
      calls.length = 0;
      st2.streams.delete('B'); // B 随后收尾
      h2.saveNow(sB);
      check('B 收尾落 B（A 的收尾没把 B 的标脏清掉）', calls.join(',') === 'one:B', calls);
      calls.length = 0;
      // 另一条路：A 收尾后 B 仍在流，此时无参 saveNow()（导入/清全部之外的显式落盘）要把 B 也带上
      const st3 = { streams: new Map([['A', {}], ['B', {}]]), sessions: [] };
      const h3 = env({ api: fakeApi }, st3, () => 10, new Map());
      h3.scheduleSave(sA); h3.scheduleSave(sB);
      st3.streams.delete('A');
      h3.saveNow(sA);
      calls.length = 0;
      h3.saveNow(); // 无参：队列里还剩 B
      check('A 收尾后无参 saveNow() → B 的标脏仍在队列，逐条落（不丢）', calls.join(',') === 'one:B', calls);
    }
  }

  /* ---------------- [K] 摘要重建的节流（每帧 O(全文) 会把主线程喂满） ---------------- */
  console.log('\n[K] 摘要重建节流：第一次建、长够 400 字或过 300ms 才重建');
  {
    const srcK = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const mK = srcK.match(/function summaryDue\([\s\S]*?\n\}/);
    check('从 app.js 取到真 summaryDue（取不到就红，不静默跳过）', !!mK);
    const due = mK ? new Function('return (' + mK[0] + ')')() : () => false;
    check('第一次（没有上次记录）→ 必须建', due(900, 0, 0, 1000, 400, 300) === true);
    check('只长了几十个字、也没过 300ms → **不重建**（这就是省下来的每帧开销）', due(950, 900, 1000, 1100, 400, 300) === false);
    check('长够 400 字 → 重建', due(1400, 900, 1000, 1100, 400, 300) === true);
    check('没长够但过了 300ms → 重建（长尾也要刷）', due(950, 900, 1000, 1400, 400, 300) === true);
    check('接线：调用点用的是 summaryDue(st.shown.length, st.summaryLen, st.summaryAt, …)',
      /summaryDue\(st\.shown\.length, st\.summaryLen, st\.summaryAt, nowTs, 400, 300\)/.test(srcK));
    check('接线：节流命中时才写摘要文本节点（写入被包在 if 里）',
      /if \(summaryDue\([\s\S]{0,220}?bubble\.querySelector\('\.doc-summary-body'\)\.textContent = makeSummary\(st\.shown\)/.test(srcK));
  }

  /* ---------------- [L] 帧迟到时按真实时间补吐（2026-10-16「最后半句话挂住不动」） ----------------
     用户实测：屏上停在半句话上不动（截图里模型还是「未知」＝还在流式），盘上却是完整的。
     真库快照 + 真渲染层实测（test/_probe-render.js）：逐帧绘制 1~3ms、收尾那一跳 94~107ms、
     整会话冷重画 330ms ⇒ 不是「画不动」，是泵把 1 秒的真实时间当 50ms 花（旧 dt 封顶）。
     这一节钉两件事：① 契约（迟到的一帧必须把积压按 deadline 放完）② 接线（泵里真的用真实 dt）。 */
  console.log('\n[L] 帧被限速时按真实经过时间补吐：积压不许挂在缓冲里');
  {
    const srcL = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    // 2026-11-21 拆 app.js 第二刀：SMOOTH_PACE / smoothRelease 搬进 smooth-pace.js ——
    // 真身改从模块 require（正则抠源码那两行随之退役；接线断言仍钉 app.js 里的泵）。
    const SP = require(pathx.join(__dirname, '..', 'src', 'renderer', 'smooth-pace.js'));
    check('从 smooth-pace.js 取到真 SMOOTH_PACE（取不到就红，不静默跳过）', !!SP.SMOOTH_PACE);
    check('从 smooth-pace.js 取到真 smoothRelease（同上）', typeof SP.smoothRelease === 'function');
    const S = SP.SMOOTH_PACE;
    const rel = SP.smoothRelease;

    // 接线：泵传给节拍器的就是**真实经过时间**，只在 deadlineSec 处封顶
    check('接线：dt 按真实经过时间算（只在 deadlineSec 处封顶）',
      /Math\.min\(SMOOTH_PACE\.deadlineSec \* 1000, Math\.max\(0, ts - st\.lastTs\)\)/.test(srcL));
    check('反向：advanceStream 里已无 50ms 封顶那一行（`Math.min(50, ts - st.lastTs)`）',
      !/Math\.min\(50, ts - st\.lastTs\)/.test(srcL));

    // 行为：一帧迟到 1s（rAF 被限速到 1fps）必须把 1000 字积压一次放完
    const late = rel(1000, 60, S.deadlineSec * 1000, 0, S.maxAnswer);
    const capped = rel(1000, 60, 50, 0, S.maxAnswer); // 旧口径：1s 被当成 50ms
    check('迟到 1s 的一帧：积压整段放完（≥1000 字）', late.n >= 1000, late);
    check('反向：旧口径同样一帧只吐 50 字 ⇒ 1000 字要 20 帧（20s 挂住不动）', capped.n === 50, capped);
    let shown = 0; let acc = 0; let frames = 0;
    while (shown < 1000 && frames < 10) {
      const r = rel(1000 - shown, 60, S.deadlineSec * 1000, acc, S.maxAnswer);
      acc = r.acc; shown += r.n; frames++;
    }
    check('1fps 帧频下 1000 字积压 ≤2 帧（≤2s）放完', shown >= 1000 && frames <= 2, { frames, shown });

    // 常态不许被这次改动碰坏：正常帧（16ms）仍按源速率平滑吐字（批次 26 的契约）
    const normal = rel(24, 60, 16, 0, S.maxAnswer);      // 源「24 字 / 380ms」那一簇
    check('正常帧（16ms）照旧不起跳：24 字的一簇一帧最多吐 2 字', normal.n <= 2, normal);
    check('正常帧不吃 deadline 的补吐（迟到的帧才走那一支）', normal.n === 0, normal);
  }

  /* ---------------- [M] 收尾那一跳必须把屏上的正文对齐到 msg.content ----------------
     2026-10-16 用户第三次截到「半句话」+ 小字「未知」（同一个现象的两个症状）。判据链：
       ① 正文的唯一来源是渲染层的 msg.content（主进程不写正文、done 不带正文）⇒ 盘全屏短 = 没重画；
       ② meta 只在 buildMessageNode 里写一次、updateStreamingNode 不碰它 ⇒ 已收尾的消息还显示「未知」
          = 这个节点建出来之后再没被重画过（和 ① 同一个原因）；
       ③ 收尾时的重画原先只有 `if (wasActive)` 一支 —— 后台会话跑完就没人管正文。
     这一节钉接线 + 反向（别把「流式期间直接画节点」那条路当成收尾的兜底）。 */
  console.log('\n[M] 收尾必须把屏上这一条对齐到 msg.content（含后台会话）');
  {
    const srcM = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const mRep = srcM.match(/function repaintFinishedMessage\([\s\S]*?\n\}/);
    check('从 app.js 取到真 repaintFinishedMessage（取不到就红，不静默跳过）', !!mRep);
    const repSrc = mRep ? mRep[0] : '';
    check('它按**数据**重建（用 buildMessageNode(msg, …)），不是拿 st.shown 那个前缀凑合',
      /buildMessageNode\(msg\b/.test(repSrc));
    /* 2026-12 收尾落点重写（用户报「输出完了才跳回顶部」）：wasActive 支里加了 keepScroll 重画 +
       下一帧落点（含长注释），支体从 ~700 字符涨到 ~2000 —— 窗口 1200 是旧形状的巧合值，
       放宽到 3000；判据本意（后台分支存在且调 repaintFinishedMessage）一字未动。 */
    check('接线：finalizeStream 里 wasActive 那一支之后有后台分支在调它',
      /if \(wasActive\) \{[\s\S]{0,3000}?\n  \} else if \(msg\) \{[\s\S]{0,400}?repaintFinishedMessage\(sess, msg\)/.test(srcM));
    /* 收尾这一跳的重画现在包了 try/catch：10-18 16:53 那次（8f3d0d9c…）盘上 2478 字、章已盖，
       屏上却停在 2002 字 + 「未知」⇒ 这一跳的重画没生效，而当时外面没 try/catch，
       抛了连一行证据都不留。两处都要包，且都要走 noteRenderError。
       2026-12 起 wasActive 支是 renderMessages(true)（keepScroll：落点交给下一帧按真高度定，
       见 finalize 注释），正则同步认 (true)；无参旧形状不再匹配 —— 那是「收尾无条件跳底」的旧病。 */
    check('收尾的重画抛异常必须留痕（两条分支各自包住，走 noteRenderError）',
      /try \{[\s\S]{0,1600}?renderMessages\(true\)[\s\S]{0,1600}?catch \(e\) \{ noteRenderError\('finalize\.renderMessages', e\); \}/.test(srcM) &&
      /try \{ repaintFinishedMessage\(sess, msg\); \} catch \(e\) \{ noteRenderError\('finalize\.repaintFinished', e\); \}/.test(srcM));
    check('缓存记账一起改（否则下一次 renderMessages 会把刚换下来的旧节点又搬回屏上）',
      /cached\.msg\.set\(msg\.id, \{ node, sig: JSON\.stringify\(msg\) \}\)/.test(repSrc));
    check('反向：doc 卡片/正文的挂载点只有一处 .md（重建后不会多出一个正文块）',
      /querySelectorAll\('\.md'\)/.test(srcM));
    // 迟到的分片：旧实现 `if (!st) return;` 一个字都不留（屏上正好停在半句话上，却查无痕迹）
    check('思考与正文两条路的丢弃都留痕（dropLateDelta）',
      /function dropLateDelta\(/.test(srcM) &&
      /onThink[\s\S]{0,160}?dropLateDelta\(p\.requestId/.test(srcM) &&
      /onChunk[\s\S]{0,160}?dropLateDelta\(p\.requestId/.test(srcM));
    check('反向：onChunk 里不许再有静默丢弃（`if (!st) return;`）',
      !/window\.api\.onChunk\(\(p\) => \{\n  const st = state\.streamsById\.get\(p\.requestId\);\n  if \(!st\) return;/.test(srcM));
  }

  /* ---------------- [N] 「屏上比数据短」自检 + 自愈 + 留痕（2026-10-16 第四次「半句 + 未知」） ----------------
     事故三件事：屏上停在半句话上、小字「未知」、盘上那条消息完整且模型已盖章（2740 字 / deepseek-flash）。
     钉在一起只剩一种解释：这条消息的节点自收尾之后再没被重画过（「未知」只在收尾前建出来的节点上出现，
     model 是收尾才盖章的）。成因这一轮没复现（前缀模糊测试 3546 个前缀一次没抛），所以这一层不猜成因，
     只保证「数据到哪儿、屏上就得跟到哪儿」，并把这一笔写进运行日志。
     这一节钉三样：① 判据（含防误报的反向）② 两条渲染路径真的记账 ③ 泵不许因一次异常停摆。 */
  console.log('\n[N] 屏上比数据短要能自己发现、自己补上（含收尾之后）');
  {
    const srcN = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const mStale = srcN.match(/function paintLagStale\([\s\S]*?\n\}/);
    check('从 app.js 取到真 paintLagStale（取不到就红，不静默跳过）', !!mStale);
    const lag = mStale ? new Function('return (' + mStale[0] + ')')() : () => false;
    check('第一轮只记时刻、不动作（正常追字每帧都瞬时满足 ⇒ 必须有时长门槛，否则会误报）',
      lag(100, 400, 0, 1000, 1000) === false);
    check('持续 ≥1s 的滞后才算真滞后', lag(100, 400, 1000, 2100, 1000) === true);
    check('反向：画够了（domLen ≥ dataLen）不算滞后 —— 正常追字不许被当成故障',
      lag(400, 400, 1000, 9000, 1000) === false);
    check('反向：空消息（dataLen 0：纯工具轮 / 刚落地的空气泡）不算滞后',
      lag(0, 0, 1000, 9000, 1000) === false);
    check('反向：没记账的节点（NaN）不动作 —— 宁可不碰，也不去碰不该碰的节点',
      lag(NaN, 400, 1000, 9000, 1000) === false);

    const idxDog = srcN.indexOf('function renderDog()');
    check('接线：渲染看门狗（不依赖 rAF 那一层）每轮都跑自检',
      idxDog > 0 && srcN.slice(idxDog, idxDog + 1200).indexOf('paintLagSweep(now)') > 0);
    const idxSweep = srcN.indexOf('function paintLagSweep(now)');
    // 窗口按「函数起点到下一个顶层函数」取，不再钉死 3600 字符 —— 函数体长注释/加一行
    // 都会把远处的接线挤出窗口造成假红（2026-12 tailPaintAt 清零行实锤过一次）。
    const sweepEnd = srcN.indexOf('\nfunction ', idxSweep + 10);
    const sweepSrc = srcN.slice(idxSweep, sweepEnd > 0 ? sweepEnd : idxSweep + 6000);
    check('接线：流式与已收尾两条路都就地重画（updateStreamingNode / repaintFinishedMessage）',
      idxSweep > 0 &&
      sweepSrc.indexOf('updateStreamingNode(st)') > 0 &&
      sweepSrc.indexOf('repaintFinishedMessage(sess, msg)') > 0);
    check('接线：流式那一侧重画前清 liveText（不清会命中尾段缓存被整段跳过）',
      idxSweep > 0 && /st\.liveText = null;[\s\S]{0,300}?updateStreamingNode\(st\)/.test(sweepSrc));
    check('接线：流式那一侧同时清尾段节流窗 tailPaintAt（自愈重画不许被节流欠账）',
      idxSweep > 0 && /st\.tailPaintAt = 0;[\s\S]{0,300}?updateStreamingNode\(st\)/.test(sweepSrc));
    const stamps = (srcN.match(/dataset\.paintedLen = String\(/g) || []).length;
    check('两条渲染路径都记账（dataset.paintedLen，实测 ' + stamps + ' 处，须 ≥2）', stamps >= 2);
    check('接线：留痕走 app:note（渲染层没有写文件的能力，别指望 DevTools 控制台）',
      srcN.indexOf('window.api.note(') > 0 && fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'main', 'ipc.js'), 'utf8').indexOf("'app:note'") > 0);

    check('接线：泵的下一帧排在 finally 里（一次异常不许让整个 rAF 链断掉）',
      /\} finally \{\s*requestAnimationFrame\(tick\);\s*\}/.test(srcN));
    check('接线：每条流各自包一层 try（一条流抛了不许饿死别的流）',
      /for \(const st of state\.streams\.values\(\)\) \{\s*try \{ advanceStream\(st, ts, st\.sessionId === actId\); \}/.test(srcN));
    check('接线：渲染看门狗自己也包了一层（它是「帧停了」的唯一兜底）',
      /try \{ if \(state\.streams\.size\) renderDogStreams\(now, lateMs\); \}/.test(srcN));
    check('接线：未捕获异常与 promise 拒绝都有留痕钩子',
      srcN.indexOf("addEventListener('error'") > 0 && srcN.indexOf("addEventListener('unhandledrejection'") > 0);

    // 留痕节流：探针抓到的真 bug（`now - (上次 || 0) < 窗` 会把「开机后头一笔」吞掉）
    const mDue = srcN.match(/function noteDue\([\s\S]*?\n\}/);
    check('从 app.js 取到真 noteDue（取不到就红）', !!mDue);
    const due = mDue ? new Function('return (' + mDue[0] + ')')() : () => false;
    check('开机后头一笔留痕必须发出去（performance.now() 在头 30s 内本就小于节流窗）',
      due(0, 5000, 30000) === true && due(undefined, 1200, 30000) === true);
    check('反向：同一处 30s 内只留一笔（别把日志刷爆）', due(1000, 2000, 30000) === false);
    check('过了节流窗照旧要留', due(1000, 31000, 30000) === true);
  }

  /* ---------------- [O] 陈旧节点不许被缓存搬回屏上 / 不可见窗口也得把账对齐（2026-10-18） ----------------
     这一节钉的是上一轮两个**实测出来**的盲区（真库快照 + 真渲染层，test/_probe-half2.js）：
       · B 段：节点退回 2200/2740 后「切走再切回」，屏上仍是 2200、尾巴不在 —— 缓存签名只说明数据没变，
         不说明屏跟得上，于是同一个陈旧节点被原样搬回来（上一轮教用户的那一招因此无效）；
       · A 段：窗口置为 hidden 后自检整层 return，6 秒内一动不动；同样一份数据在可见窗口里 517ms 就修好。
     判据取「节点自己记着画了多少字」（.md 的 dataset.paintedLen），别拿 textContent 长度比 —— 渲染会吃掉
     markdown 记号（实测同一条消息：数据 2740 字、屏幕上文字只有 2421 字），拿它比必然误报。 */
  console.log('\n[O] 陈旧节点不许被缓存搬回屏上；不可见窗口也要把账对齐');
  {
    const srcO = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const mShort = srcO.match(/function nodePaintsShort\([\s\S]*?\n  \}/);
    check('从 app.js 取到真 nodePaintsShort（取不到就红，不静默跳过）', !!mShort);
    const shorts = mShort ? new Function('return (' + mShort[0].trim() + ')')() : () => false;
    const nodeOf = (painted) => ({ querySelector: () => (painted === undefined ? null : { dataset: painted === null ? {} : { paintedLen: painted } }) });
    check('画的字数比数据少 ⇒ 判为「短」（2200 / 2740）',
      shorts(nodeOf('2200'), { content: 'x'.repeat(2740) }) === true);
    check('反向：画够了（2740 / 2740）不许判短 —— 正常节点不许被无谓重建',
      shorts(nodeOf('2740'), { content: 'x'.repeat(2740) }) === false);
    check('反向：没记账（dataset 里没有 paintedLen）不动作 —— 不猜、不碰',
      shorts(nodeOf(null), { content: 'x'.repeat(2740) }) === false);
    check('反向：没有正文块（图片消息 / 用户消息 / 纯工具轮）不动作',
      shorts(nodeOf('1'), { content: 'x' }) === false && shorts(nodeOf(undefined), { content: 'x' }) === false);
    check('接线：takeOrBuild 命中缓存前先过这道判据（否则切走切回白切）',
      /hit\.sig === sig && !nextMsg\.has\(msg\.id\) && !nodePaintsShort\(hit\.node, msg\)/.test(srcO));
    check('反向：paintLagSweep 不许再有「窗口不可见就整层 return」（那一行让隐藏窗口 6s 一动不动）',
      !/function paintLagSweep\(now\) \{\s*\n\s*\/\/[^\n]*\n\s*if \(document\.visibilityState !== 'visible'\) return;/.test(srcO) &&
      /const hidden = document\.visibilityState !== 'visible';/.test(srcO));
    check('接线：隐藏时只跳过「流式那一条」（已收尾的没有下一帧会来纠正它）',
      /if \(live\.has\(id\)\) \{\s*\n\s*if \(hidden\) continue;/.test(srcO));
    check('接线：窗口重新可见的那一下立刻跑一轮自检（不等下一跳 500ms）',
      /addEventListener\('visibilitychange'[\s\S]{0,220}?paintLagSweep\(performance\.now\(\)\)/.test(srcO));

    /* 「每次都要按 Ctrl+R」唯一可能被代码解释的路径：收尾在 removeStream 之前抛 ⇒ 这条 id 留在
       state.streams ⇒ 自检层一直拿 st.shown（== 屏上已画的那份）当「数据」⇒ 自我印证，永不判滞后。
       判据用 msg.model 是否盖章（它只在 finalizeStream 里写，盖了章 = 收尾跑过）。 */
    const mDl = srcO.match(/function sweepDataLen\([\s\S]*?\n\}/);
    check('从 app.js 取到真 sweepDataLen（取不到就红，不静默跳过）', !!mDl);
    const dl = mDl ? new Function('return (' + mDl[0] + ')')() : () => null;
    const stLive = { shown: 'x'.repeat(2002) };
    const msgStreaming = { role: 'assistant', content: '', model: '' };
    const msgStamped = { role: 'assistant', content: 'x'.repeat(2478), model: 'deepseek-flash' };
    check('还在流、没盖章 ⇒ 用 st.shown（屏上落后是常态，靠时长门槛压住，不许误判）',
      dl(msgStreaming, stLive) === 2002);
    check('盖章了但流状态残留 ⇒ 必须用 msg.content（否则自检层自我印证，永远救不回来）',
      dl(msgStamped, stLive) === 2478);
    check('盖章、无流状态 ⇒ 用 msg.content', dl(msgStamped, null) === 2478);
    check('反向：用户消息（无 model、无流、role=user）⇒ null，不归这一层管',
      dl({ role: 'user', content: '继续' }, null) === null);
    check('接线：残留流状态时把 st 丢掉（改走 repaintFinishedMessage）并留一笔 STREAM_LEAK',
      /if \(st && msg && String\(msg\.model \|\| ''\)\.length\) \{\s*\n\s*st = null;/.test(srcO) &&
      /window\.api\.note\('STREAM_LEAK'/.test(srcO));
    /* 假阳性另一半（2026-12-04）：重试/续写复用同一条 aiMsgId，旧章不销 ⇒ 新活流被误判成残留。
       修法在 beginStream 开流前销章；判据本身不放宽（上面那条原样），这里钉「销章真的接上了」。 */
    check('接线：beginStream 开新轮前销旧章（model/modelInferred 清空，重试/续写不再误报 STREAM_LEAK）',
      /function beginStream\([\s\S]{0,1400}?reMsg\.model = ''; reMsg\.modelInferred = false;/.test(srcO));
    check('销章后同一条消息挂新活流 ⇒ 按 st.shown 算（不再拿上一轮 content 当数据）',
      dl({ role: 'assistant', content: 'x'.repeat(2478), model: '' }, stLive) === 2002);
  }

  /* [P] 「Ctrl+R 自动化」：盘上比内存全 ⇒ 自己回拽。
     起因（2026-10-18，第 5/6 次「还是要按 Ctrl+R」）：paintLagSweep 比的是「屏上 vs **渲染层内存里**的 msg」。
     内存本身就旧时（收尾那条 done 没到手 / 分片丢在后台节流里），两边一起旧 ⇒ 自检判不出 ⇒ 除 Ctrl+R 无出路。
     真库现场：盘上 2478 字 + 章，内存/屏上 2002 字 + 「未知」；Ctrl+R 从盘上重读立刻变全。 */
  console.log('\n[P] 渲染层内存比盘上旧 ⇒ 自己回拽（把 Ctrl+R 自动化）');
  {
    const srcP = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const mNR = srcP.match(/function needsReconcile\([\s\S]*?\n\}/);
    check('从 app.js 取到真 needsReconcile（取不到就红，不静默跳过）', !!mNR);
    const nr = mNR ? new Function('return (' + mNR[0] + ')')() : () => false;
    const mem = [{ id: 'a', content: 'x'.repeat(2478), model: 'deepseek-flash' }];
    check('一致 ⇒ 不动（每 5 秒一次，绝不许自己找事重画）', nr(mem, [{ id: 'a', len: 2478, model: 'deepseek-flash' }]) === false);
    check('盘上更长 ⇒ 回拽（真库那次：2478 vs 2002）',
      nr([{ id: 'a', content: 'x'.repeat(2002), model: 'deepseek-flash' }], [{ id: 'a', len: 2478, model: 'deepseek-flash' }]) === true);
    check('章没盖上 ⇒ 回拽（「未知」那一格）',
      nr([{ id: 'a', content: 'x'.repeat(2478), model: '' }], [{ id: 'a', len: 2478, model: 'deepseek-flash' }]) === true);
    check('盘上多一条 ⇒ 回拽（收尾那条渲染层压根没收到）',
      nr([], [{ id: 'b', len: 12, model: 'm' }]) === true);
    check('反向：内存更长 ⇒ **不许**回拽（流式落盘滞后是正常形状，覆盖过去会丢字）',
      nr([{ id: 'a', content: 'x'.repeat(3000), model: 'm' }], [{ id: 'a', len: 2002, model: 'm' }]) === false);
    check('空摘要（会话还没落盘）⇒ 不动', nr([], []) === false && nr(mem, null) === false);
    check('接线：5 秒轮询 + 窗口获得焦点立刻对一次账',
      /setInterval\(\(\) => \{ reconcileVisible\(\); \}, RECONCILE_MS\)/.test(srcP) &&
      /addEventListener\('focus', \(\) => \{ reconcileVisible\(\); \}\)/.test(srcP));
    check('接线：还在流 / 草稿中对账要退让（别跟节拍器抢、盘上还没有草稿）',
      /if \(state\.streams\.has\(id\)\) return;/.test(srcP) && /if \(state\.draft\) return;/.test(srcP));
    const preP = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'preload', 'preload.js'), 'utf8');
    const ipcP = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'main', 'ipc.js'), 'utf8');
    check('接线：preload 暴露 sessionDigest/sessionLoad，主进程两条 handler 都在',
      /sessionDigest: \(id\) => ipcRenderer\.invoke\('app:session-digest'/.test(preP) &&
      /sessionLoad: \(id\) => ipcRenderer\.invoke\('app:session-load'/.test(preP) &&
      /ipcMain\.handle\('app:session-digest'/.test(ipcP) && /ipcMain\.handle\('app:session-load'/.test(ipcP));
  }

  /* [Q] 同一条回答在屏上出现两遍（2026-10-18 17:13 真机）。
     现场：2401 字的回答整段显示两遍，第二遍尾部缺字；**盘上只有一份** ⇒ 是屏上重复，不是数据重复
     （Ctrl+R 重建整棵树立刻正常，也就印证了这一点）。
     机制：`syncRoundChildren` 只对齐 children[0]/children[1]，第三个孩子**谁也不摘**；而 `rd` 是跨轮复用的
     元素（prevRound 命中就整块搬回屏上）⇒ 多插的那个节点会一直留在屏上，且
     `document.querySelector('[data-mid=…]')` 永远只取第一个 ⇒ 自检层与 repaintFinishedMessage 都只看第一份，
     第二份（往往是流式中途的半句）谁也修不到。 */
  console.log('\n[Q] 一轮只允许 [用户, 回答]：多出来的节点必须摘掉 / 重复 data-mid 必须去重');
  {
    const srcQ = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const mEx = srcQ.match(/function extraChildCount\([\s\S]*?\n\}/);
    check('从 app.js 取到真 extraChildCount（取不到就红，不静默跳过）', !!mEx);
    const ex = mEx ? new Function('return (' + mEx[0] + ')')() : () => 0;
    check('正常轮（用户 + 回答 = 2 个孩子）⇒ 0 个多余', ex(2, true) === 0);
    check('多出一个（3 个孩子）⇒ 摘 1 个', ex(3, true) === 1);
    check('多出两个 ⇒ 摘 2 个', ex(4, true) === 2);
    check('还没有回答的轮（只有用户）⇒ 0 个多余', ex(1, false) === 0);
    check('只有用户却有 2 个孩子 ⇒ 摘 1 个（多出来的那个就是重复的）', ex(2, false) === 1);
    check('接线：syncRoundChildren 末尾真按这个数摘（不是只记个数不动手）',
      /const extra = extraChildCount\(rd\.children\.length, !!aiNode\)[\s\S]{0,900}?last\.remove\(\)/.test(srcQ));
    check('接线：自检层先摘重复 data-mid（否则所有 [data-mid=…] 定位都只看第一个）',
      /const byMid = new Map\(\)[\s\S]{0,700}?noteDupWrap\('同一条消息重复渲染'/.test(srcQ));
    check('接线：去重留「画得多」的那份，一样多留最后一个', /if \(v > keepLen\) \{ keepLen = v; keep = w; \}/.test(srcQ));
    check('接线：DUP_NODE 走留痕管道（只在控制台喊等于没有证据）', /window\.api\.note\('DUP_NODE'/.test(srcQ));
  }

  /* [R] 「谁插的第三个孩子」—— 事后摘掉只能止血，答不了来路。
     2026-10-18 那两轮查了 48 次工具调用都没找到，因为证据只有「结果」。所以改成在**插入那一刻**
     同步取栈：round 的孩子数第一次变成 3 就记一笔（带调用栈）；#messages 下冒出第二条同 data-mid
     的气泡也记一笔（那是「同一轮被画两遍」的另一种形状，靠孩子数判不出来）。 */
  console.log('\n[R] 产房留痕：长歪的那一下要能指名调用方（不是只事后摘掉）');
  {
    const srcR = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const mS = srcR.match(/function shouldNoteSurplus\([\s\S]*?\n\}/);
    check('从 app.js 取到真 shouldNoteSurplus（取不到就红，不静默跳过）', !!mS);
    const should = mS ? new Function('return (' + mS[0] + ')')() : () => false;
    check('round 长到 3 个孩子 ⇒ 该留痕（多插的那一下）', should('round', 3) === true);
    check('round 正好 2 个孩子 ⇒ 正常一轮，不许留痕', should('round', 2) === false);
    check('round 只有 1 个孩子（还没回答）⇒ 不报', should('round', 1) === false);
    check('round 已经 4 个（摘手之前的历史残留）⇒ 不重复刷', should('round', 4) === false);
    check('#messages 层不走这条判据（它靠 data-mid 查重，不看孩子数）', should('messages', 3) === false);
    check('接线：round 与 #messages 都在真元素上挂了插入监视',
      /watchInsert\(rd, 'round'\)/.test(srcR) && /watchInsert\(box, 'messages'\)/.test(srcR));
    check('接线：留痕带调用栈（否则下次还是只知道「又出现了」）',
      /new Error\(\)\.stack/.test(srcR) && /调用栈：/.test(srcR));
    check('接线：挂的是逐元素方法、同一元素不重复挂（WeakSet 记过）',
      /const armedNodes = new WeakSet\(\)/.test(srcR) && /if \(!el \|\| armedNodes\.has\(el\)\) return;/.test(srcR));
    // 2026-10-18 第一次真机运行就抓到了「第三个孩子」的来路：不是重复渲染，是**截断提示条插错了层**
    // ——beginStream 插进 round 容器（parentNode），而它的家在 msg-wrap 内部（buildMessageNode 那条）。
    // 后果不只是留痕噪音：syncRoundChildren 拿 children[1] 当回答位，会把提示条 replaceChild 顶掉。
    check('接线：截断提示条挂在 msg-wrap 内部（插进 round 就成了第三个孩子，会被当重复顶掉）',
      /msgWrap\.insertBefore\(buildContextNotice/.test(srcR) && !/msgWrap\.parentNode\.insertBefore\(buildContextNotice/.test(srcR));
    check('接线：两处插入点一致（buildMessageNode 也是 wrap.insertBefore(…, bubble)）',
      /wrap\.insertBefore\(buildContextNotice\(msg\.contextTrim\), bubble\)/.test(srcR));
  }

  /* [S] 空 assistant（收尾压根没跑到）。
     真库实测 2026-10-18：33 条空 assistant，其中 23 条**无 error、无 stopped、无 truncated** ——
     说明 finalizeStream 一次都没跑到（Ctrl+R 重建渲染层会把 state.streams 整条丢掉，那条流再没人收尾）。
     屏上结果是：一个空白气泡，不说失败、不给「继续生成」，用户只能重发 ⇒ 历史里再多一条空的。 */
  console.log('\n[S] 空 assistant 必须标成「已中断」：不许留一个不说话的气泡');
  {
    const srcS = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const mO = srcS.match(/function isOrphanAssistant\([\s\S]*?\n\}/);
    check('从 app.js 取到真 isOrphanAssistant（取不到就红，不静默跳过）', !!mO);
    const orphan = mO ? new Function('return (' + mO[0] + ')')() : () => false;
    check('空正文 + 无工具 + 无 error + 未 stopped ⇒ 就是孤儿', orphan({ role: 'assistant', content: '' }) === true);
    check('有正文 ⇒ 不是（正常回答）', orphan({ role: 'assistant', content: '已中断' }) === false);
    check('有工具调用 ⇒ 不是（工具轮正文本来就可能空着）',
      orphan({ role: 'assistant', content: '', tool_calls: [{ id: 't1' }] }) === false);
    check('有 error ⇒ 不是（它已经说过话了，别覆盖成「已中断」）',
      orphan({ role: 'assistant', content: '', error: 'fetch failed' }) === false);
    check('已 stopped ⇒ 不是（已盖过章，补标会刷第二遍）', orphan({ role: 'assistant', content: '', stopped: true }) === false);
    check('已 truncated ⇒ 不是', orphan({ role: 'assistant', content: '', truncated: true }) === false);
    check('用户消息 ⇒ 不是', orphan({ role: 'user', content: '' }) === false);
    check('null / undefined 不许抛', orphan(null) === false && orphan(undefined) === false);
    check('接线：开机就补标，且只在真改了东西时落盘（首次一次，之后 0 条不写盘）',
      /markOrphanAssistants\(\);/.test(srcS) && /if \(n\) \{[\s\S]{0,400}?scheduleSave\(sess\)/.test(srcS));
    check('接线：文案分开说 —— 孤儿不许栽赃成「已手动停止 / 以上内容不完整」',
      /msg\.stoppedOrphan \? ' 已中断 · 这条没有产生内容' : ' 已手动停止 · 以上内容不完整'/.test(srcS));
    check('接线：会话锁定态不去撞主进程（拒收写盘）；补标落盘逐条 save-one，不整库（2026-12-01）',
      /if \(!state\.sessionsLocked\) \{ for \(const sess of touched\) scheduleSave\(sess\); \}/.test(srcS));
  }

  /* ---------------- [L] 会话正文懒加载（SQLite 阶段③，2026-12-01） ----------------
     getState 只下发摘要行（messages 占位 [] + loaded:false + msgCount），正文经 app:session-load
     按需取。这一组钉的是**数据安全**：占位 [] 绝不许被当成真历史落盘/发送/导出。 */
  console.log('\n[L] 阶段③：摘要行不许覆盖真历史；正文按需取、就地填、失败说话');
  {
    const appSrcL = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
    const ipcSrcL = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'main', 'ipc.js'), 'utf8');

    /* --- 主进程 get-state：摘要化 + 孤儿补标挪位（vm 桩装 ipc.js，同 test-session-search [2] 先例） --- */
    const vmL = require('vm');
    const handlersL = new Map();
    const electronStubL = { ipcMain: { handle: (ch, fn) => handlersL.set(ch, fn) }, dialog: {}, app: { getPath: () => '', getVersion: () => '0' }, shell: {}, clipboard: {}, nativeTheme: {} };
    const orphanMsg = { id: 'm1', role: 'assistant', content: '' };
    const bigSess = { id: 'S1', title: '百轮', updatedAt: 5, messages: [{ id: 'u1', role: 'user', content: 'x'.repeat(100) }, orphanMsg] };
    let storeDataL = { sessions: [bigSess], settings: { providers: [{ id: 'p', apiKey: 'sk-secret' }] } };
    const upsertsL = [];
    const storeStubL = {
      get: () => storeDataL,
      isSecure: () => true, isSessionsLocked: () => false, lockedReason: () => '',
      lastSaveError: () => '', getMigrationStatus: () => null,
      upsertSession: (id, s) => { upsertsL.push(id); return true; },
      setSessions: (list) => { storeDataL.sessions = list; },
    };
    const reqL = (p) => {
      if (p === 'electron') return electronStubL;
      if (p === './store') return storeStubL;
      if (p === '../shared/session-search') return require('../src/shared/session-search');
      if (p === './permissions') return { list: () => [], normalize: (x) => x || {} };
      if (p === './retention') return { listForUi: () => [], lastRunReport: () => null, normalize: (x) => x };
      if (p === './stream-log') return { log: () => {} };
      if (p === './blobs') return { MAX_IMAGE_BYTES: 8 * 1024 * 1024 };
      return new Proxy(function () {}, { get: () => () => ({}), apply: () => ({}) });
    };
    const sbL = { require: reqL, module: { exports: {} }, exports: {}, console, process, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, structuredClone, __dirname: pathx.join(root0(), 'src', 'main'), __filename: pathx.join(root0(), 'src', 'main', 'ipc.js') };
    function root0() { return pathx.join(__dirname, '..'); }
    sbL.globalThis = sbL;
    let loadOkL = true, loadErrL = '';
    try {
      vmL.runInContext(ipcSrcL, vmL.createContext(sbL), { filename: 'ipc.js' });
      sbL.module.exports.register(() => null);
    } catch (e) { loadOkL = false; loadErrL = String((e && e.stack) || e); }
    check('ipc.js 桩下装载 + get-state 注册成功', loadOkL && handlersL.has('app:get-state'), loadErrL);
    const hGet = handlersL.get('app:get-state');
    if (hGet) {
      const st = hGet(null);
      const row = st.sessions[0];
      check('摘要行：messages 是占位 []、loaded:false、msgCount 说真话',
        Array.isArray(row.messages) && row.messages.length === 0 && row.loaded === false && row.msgCount === 2, row);
      check('摘要行：元数据（id/title/updatedAt）原样下发', row.id === 'S1' && row.title === '百轮' && row.updatedAt === 5);
      check('密钥照旧掩码（lean 不许把 maskSecrets 绕过去）', st.settings.providers[0].apiKey === '' && st.settings.providers[0].hasApiKey === true);
      check('孤儿补标挪到主进程：真源对象上就地标 + 逐行落盘', orphanMsg.stopped === true && orphanMsg.stoppedOrphan === true && upsertsL.join() === 'S1', upsertsL);
      check('真源 messages 没被摘要化动过（内存里仍是全量）', storeDataL.sessions[0].messages.length === 2);
      const st2 = hGet(null);
      check('二次 get-state：孤儿已盖章 → 不再重复落盘（首次一次，之后 0 写）', upsertsL.length === 1 && st2.sessions[0].msgCount === 2, upsertsL);
    }

    /* --- 主进程 sessions:save：缺席 ≠ 删除（未加载行保留原位原内容） --- */
    const hSave = handlersL.get('sessions:save');
    if (hSave) {
      // 夹具带全元数据（骨架闸门 v3：有正文必须带 title/时间戳，否则被拒收 → 测不到合并逻辑）
      const A = { id: 'A', title: 'a', createdAt: 1, updatedAt: 1, messages: [{ id: 'a1', role: 'user', content: 'AA' }] };
      const B = { id: 'B', title: 'b', createdAt: 1, updatedAt: 1, messages: [{ id: 'b1', role: 'user', content: 'BB' }] };
      const C = { id: 'C', title: 'c', createdAt: 1, updatedAt: 1, messages: [{ id: 'c1', role: 'user', content: 'CC' }] };
      storeDataL = { sessions: [A, B, C], settings: {} };
      const A2 = { id: 'A', title: 'a2', createdAt: 1, updatedAt: 2, messages: A.messages };
      hSave(null, { sessions: [A2, C] }); // B 缺席（渲染层未加载，摘掉了）
      const ids = storeDataL.sessions.map((s) => s.id).join();
      check('整库保存：缺席的 B 原样保留、位置不动（ord 不 churn）', ids === 'A,B,C', ids);
      check('整库保存：B 的内容一个字节没动（引用都没换）', storeDataL.sessions[1] === B);
      check('整库保存：载荷里的 A 换成新版（渲染层是内容真源）', storeDataL.sessions[0] === A2);
      const D = { id: 'D', title: 'd', messages: [] };
      hSave(null, { sessions: [A2, C, D] });
      check('整库保存：载荷新行（导入）追加到末尾', storeDataL.sessions.map((s) => s.id).join() === 'A,B,C,D');
      hSave(null, { sessions: [] });
      check('整库保存：空载荷 = 显式清空（clearAllSessions 唯一递 [] 的路径）', storeDataL.sessions.length === 0);
    }

    /* --- 渲染层 ensureLoaded：就地填 / 并发去重 / 失败说话（从 app.js 抠真函数喂桩） --- */
    const mEns = appSrcL.match(/const sessionLoadInflight = new Map\(\);\nfunction ensureLoaded\(sess\) \{[\s\S]*?\n\}/);
    check('从 app.js 取到真 ensureLoaded（取不到就红）', !!mEns);
    if (mEns) {
      let loadCalls = 0;
      const warns = [];
      let loadImpl = async () => ({ ok: true, session: { messages: [{ id: 'x', role: 'user', content: '正文' }] } });
      /* 抠出来的函数要靠注入才能跑（陷阱 93：顶层函数在沙箱里不会自己出现）。ensureLoaded 现在
         多两处调用：noteBodyResident（常驻记账）/ evictBodies（按预算卸别的会话）—— 这里喂空桩：
         它们的语义由 test-body-lru.js 专测（那边加载整份 app.js，能真跑），这条只钉 ensureLoaded 本体。 */
      const envE = new Function('window', 'showComposerWarn', 'markOrphanAssistants', 'noteBodyResident', 'evictBodies',
        mEns[0] + '\nreturn { ensureLoaded, inflight: sessionLoadInflight };');
      const hE = envE({ api: { sessionLoad: (id) => { loadCalls++; return loadImpl(id); } } }, (t) => warns.push(t), () => {}, () => {}, () => {});
      const s = { id: 'S', loaded: false, messages: [], msgCount: 1 };
      const ref = s;
      const p1 = hE.ensureLoaded(s);
      const p2 = hE.ensureLoaded(s); // 并发第二次：必须复用 in-flight，不发第二次 IPC
      const okBoth = await Promise.all([p1, p2]);
      check('ensureLoaded：就地填正文、置 loaded、对象引用不换', okBoth[0] === true && okBoth[1] === true && s === ref && s.loaded === true && s.messages.length === 1 && s.messages[0].content === '正文');
      check('ensureLoaded：同 id 并发去重（只发一次 load）', loadCalls === 1, loadCalls);
      check('ensureLoaded：已加载行零 IPC（老库 loaded===undefined 同样直通）', (await hE.ensureLoaded(s)) === true && (await hE.ensureLoaded({ id: 'old', messages: [] })) === true && loadCalls === 1);
      loadImpl = async () => ({ ok: false, error: '盘坏了' });
      const bad = { id: 'X', loaded: false, messages: [], msgCount: 3 };
      const okBad = await hE.ensureLoaded(bad);
      check('ensureLoaded：读失败 → false + 说话 + 保持未加载（绝不拿占位 [] 收编）',
        okBad === false && bad.loaded === false && bad.messages.length === 0 && warns.length === 1 && /没能从磁盘读出来/.test(warns[0]), warns);
      loadImpl = async () => ({ ok: false, missing: true });
      const gone = { id: 'G', loaded: false, messages: [], msgCount: 2 };
      check('ensureLoaded：行没了（别处删了）→ 按空会话收编（不算失败）', (await hE.ensureLoaded(gone)) === true && gone.loaded === true);
      check('ensureLoaded：in-flight 表用完即清（不留死 Promise）', hE.inflight.size === 0);
    }

    /* --- 渲染层 sendSave：未加载行先取正文再落；整库载荷摘掉未加载行 --- */
    const mSend = appSrcL.match(/function sendSave\(sess\) \{[\s\S]*?\n\}/);
    check('从 app.js 取到真 sendSave（取不到就红）', !!mSend);
    if (mSend) {
      const calls = [];
      const fakeApi = { saveOneSession: (id) => calls.push('one:' + id), saveSessions: (list) => calls.push('all:' + list.map((s) => s.id).join('|')) };
      let ensureImpl = async () => true;
      const envS = new Function('window', 'state', 'ensureLoaded', mSend[0] + '\nreturn sendSave;');
      const stt = { sessions: [] };
      const sendSaveL = envS({ api: fakeApi }, stt, (s) => ensureImpl(s));
      const loaded = { id: 'A', messages: [{ id: 'a', role: 'user', content: 'x' }] };
      sendSaveL(loaded);
      check('sendSave：已加载行照旧 save-one', calls.join() === 'one:A', calls);
      calls.length = 0;
      const un = { id: 'B', loaded: false, messages: [], msgCount: 9 };
      ensureImpl = async (s) => { s.loaded = true; s.messages = [{ id: 'b', role: 'user', content: '真历史' }]; return true; };
      sendSaveL(un);
      await new Promise((r) => setTimeout(r, 10));
      check('sendSave：未加载行先 ensureLoaded 再 save-one（元数据改动不丢、正文不覆盖）',
        calls.join() === 'one:B' && un.messages.length === 1, calls);
      calls.length = 0;
      ensureImpl = async () => false;
      sendSaveL({ id: 'C', loaded: false, messages: [], msgCount: 9 });
      await new Promise((r) => setTimeout(r, 10));
      check('sendSave：未加载且读失败 → 一个字不落盘（宁可漏存不许覆盖）', calls.length === 0, calls);
      calls.length = 0;
      stt.sessions = [loaded, { id: 'D', loaded: false, messages: [], msgCount: 5 }];
      sendSaveL(undefined);
      check('sendSave：整库载荷摘掉未加载行（D 不进载荷，主进程保留原行）', calls.join() === 'all:A', calls);
      calls.length = 0;
      stt.sessions = [{ id: 'D', loaded: false, messages: [], msgCount: 5 }];
      sendSaveL(undefined);
      check('sendSave：全未加载 → 不发空载荷（[] 是「显式清空」的语义，不许误触）', calls.length === 0, calls);
      calls.length = 0;
      stt.sessions = [];
      sendSaveL(undefined);
      check('sendSave：真空库 → 照发 []（clearAllSessions 路径不变）', calls.join() === 'all:', calls);
    }

    /* --- 接线静态护栏：三道硬闸门 + 补标只标已加载 + 对账跳过摘要行 --- */
    check('接线：send() 在 push 之前 await ensureLoaded（拿空历史估算/覆盖历史都不许；⚡ 选型已退役，闸门后直接用手选模型）',
      /if \(!\(await ensureLoaded\(sess\)\)\) return;[\s\S]{0,200}?const useModel = activeModel\(\);/.test(appSrcL));
    check('接线：exportSession 先 ensureLoaded，失败停手（不导出空文件）',
      /async function exportSession\(sess\) \{[\s\S]{0,400}?if \(!\(await ensureLoaded\(sess\)\)\) return;/.test(appSrcL));
    check('接线：switchSession 对摘要行 ensureLoaded 后重画（activeId 没变才画）',
      /ensureLoaded\(target\)\.then\(\(ok\) => \{\s*if \(ok && !state\.draft && state\.activeId === id\)/.test(appSrcL));
    check('接线：boot 的「上次的对话」落点同样预取（默认新对话零正文 IPC）',
      /ensureLoaded\(lastSess\)\.then/.test(appSrcL));
    check('接线：点同一条未加载会话 = 重试（early-return 前先补 ensureLoaded，失败不许挡死重试手势）',
      /if \(cur && cur\.id === id\) \{\s*\/\*[^]*?if \(cur\.loaded === false\) \{\s*ensureLoaded\(cur\)\.then/.test(appSrcL));
    check('接线：markOrphanAssistants 只标已加载行（摘要行遍历是静默空转）',
      /onlySess \? \[onlySess\] : \(state\.sessions \|\| \[\]\)\.filter\(\(s\) => s && s\.loaded !== false\)/.test(appSrcL));
    check('接线：ensureLoaded 到位后补标跟着正文走', /markOrphanAssistants\(sess\);/.test(appSrcL));
    check('接线：reconcileVisible 跳过摘要行（占位 [] 不是「盘上比内存新」）',
      /if \(sess\.loaded === false\) return;/.test(appSrcL));
    check('接线：renderMessages 对未加载行画加载占位，不画问候语（白屏十修：msgCount=-1 懒路行同样占位，条数未知不编假数）',
      /const pendingLoad = !!\(sess && sess\.loaded === false\)/.test(appSrcL) && /正在读取这条会话的 \$\{sess\.msgCount\} 条消息/.test(appSrcL) && /'正在读取这条会话…'/.test(appSrcL));
    check('接线：updateNavTitle 对未加载行一律按「有对话」（占位期 nav-bar 不闪没；msgCount=-1 懒路行不漏）',
      /s\.messages\.length \|\| s\.loaded === false/.test(appSrcL));
    /* --- 白屏看门狗：步进阶梯 + 熔断 + 「屏上没这块不算白」 ---
       事故（2026-12 真机 logs/streams.log，pid=3728 08:00:42→08:01:44Z）：看门狗判「视口无绘制」
       12 次、整条重渲染 3 次、heals 涨到 76（另一次 pid=17868），全程零 RENDER_ERROR —— 旧阶梯
       的 rebuild 分支把计数清零，于是「自愈两次→重渲染」可以无限循环，落点却一次没变。 */
    check('白屏自愈是步进阶梯（计数只增不清）+ 熔断（走完四级就停手，不再 1.5s 刷一笔日志）',
      /const step = blankHealsSinceOk\+\+;/.test(appSrcL) && /if \(step === 3\) \{/.test(appSrcL)
      && /blankSweepStats\.bailouts\+\+/.test(appSrcL) && /if \(blankBailed\) return;/.test(appSrcL));
    check('白屏自愈第③级：视口 wrap 挂 cv-measure 强制可见（唯一能掐断 cv 相关性停摆的动作）',
      /function blankForceVisible\(\)/.test(appSrcL) && /w\.classList\.add\('cv-measure'\)/.test(appSrcL)
      && /blankReleaseForce\(\)/.test(appSrcL));
    check('屏上没有 #messages（换页/窗收起/布局未铺开）不算白屏：rect 高 0 不记自愈',
      /!rect \|\| rect\.height <= 0 \|\| rect\.width <= 0\) \{ blankSince = 0; return; \}/.test(appSrcL)
      && /if \(!rect \|\| rect\.height <= 0 \|\| rect\.width <= 0\) return;/.test(appSrcL));
    check('接线：switchSession 开场复位看门狗熔断态/步进计数/强制可见账',
      /function switchSession\(id\) \{\s*blankReset\(\);/.test(appSrcL));
    /* --- 「白 1-2 秒自己好」：空气泡 + 自动取证 ---
       真机实锤（logs/streams.log pid=9548）：08:44:43.425 整条重渲染 → 08:44:44.918
       `PAINT_LAG streaming dom=0 data=302 → repaint-ok` —— 数据 302 字、DOM 0 字。
       成因：msg.content 要收尾才写，renderMessages 现搭出来是**空气泡**；而 advanceStream
       只在 hasPending 时才调 updateStreamingNode（shown 已到全长 ⇒ 帧循环不补绘），
       要等下一块数据到才被填上 ⇒ 屏上白 1-2 秒。 */
    check('renderMessages 收尾补绘流式气泡（清 liveText/tailPaintAt 再 updateStreamingNode —— 空气泡的根）',
      /const liveSt = state\.streams\.get\(sess\.id\);\s*\n\s*if \(liveSt && liveSt\.messageId\) \{\s*\n\s*liveSt\.liveText = null;[^]*?updateStreamingNode\(liveSt\)/.test(appSrcL));
    check('白屏自愈也必须真补绘（量高/重落/1px 往返一个字都不写，治不了空气泡）',
      /blankSweepStats\.lastWhy = why;[^]*?const liveSt = state\.streams\.get\(sess\.id\);[^]*?updateStreamingNode\(liveSt\)/.test(appSrcL));
    check('白屏自动取证：发现那一刻抓 BLANK_SNAP、画回来记 BLANK_END（手动开 DevTools 来不及）',
      /function blankSnap\(tag\)/.test(appSrcL) && /window\.api\.note\('BLANK_SNAP'/.test(appSrcL)
      && /function blankNoteEnd\(\)/.test(appSrcL) && /window\.api\.note\('BLANK_END'/.test(appSrcL)
      && /if \(!blankSince\) \{ blankSince = now; blankOpenAt = now; blankOpenFix = ''; blankSnap\('dog'\); return; \}/.test(appSrcL));
    /* --- 「被盖住」不是白屏（2026-12 真机 logs/streams.log 94 份 BLANK_SNAP 里的 13 份）---
       形状：hits 全是 cov:set-row / cov:set-protocol / cov:quit-dialog / cov:tool-confirm-bar
       （三个采样点全落在 #messages 之外）⇒ 看门狗把「设置页/退出确认/工具确认条压在消息区上」
       当成「视口没绘制」，白跑一整轮阶梯（量高 + 重落 + 强制可见 + 整条重渲染，几秒的重新排版），
       而屏上本来就没东西可白。判据：只放行「有采样点真落在 #messages 里且不是气泡」的判定。 */
    check('盖住不算白屏：三点全落在 #messages 之外（设置页/退出确认/工具确认条）判「画好了」',
      /let judged = 0;/.test(appSrcL) && /if \(box\.contains && box\.contains\(h\)\) \{/.test(appSrcL)
      && /if \(judged === 0\) return true;/.test(appSrcL)
      && /if \(h && h\.closest && h\.closest\('\.msg-bubble'\)\) return true;/.test(appSrcL) === false
      && /if \(h\.closest && h\.closest\('\.msg-bubble'\)\) return true;/.test(appSrcL));
    check('wrap 的后代命中 = 画出来了（.msg-tools/.tool-card ≠ 白屏；cv 跳过时子树根本不可命中）',
      /const wEl = h\.closest \? h\.closest\('\.msg-wrap'\) : null;/.test(appSrcL)
      && /if \(h !== wEl\) return true;/.test(appSrcL));
    check('命中 wrap 自己：cv 为 visible（末轮豁免/采样点落空区）不算白，cv:auto 才继续可疑',
      /getComputedStyle\(wEl\)\.contentVisibility/.test(appSrcL) && /if \(cv === 'visible'\) return true;/.test(appSrcL));
    check('BLANK_SNAP 命中细分：wrap 自己记 wrap、后代记 w:<类名>（分诊要能分开）',
      /hits\.push\(h === wEl \? 'wrap' : 'w:'/.test(appSrcL));
    check('命中 #messages 自己：无滚动空间且有内容（短会话不足一屏）不算白；n=0/hm=0 仍算白（有滚动空间=假底也算）',
      /if \(box\.scrollHeight <= box\.clientHeight \+ 1\) \{/.test(appSrcL)
      && /if \(anyH > 0\) return true;/.test(appSrcL)
      && /for \(const w of box\.querySelectorAll\('\.msg-wrap'\)\) \{/.test(appSrcL));
    /* --- 白屏十三修：用户「一点 ☰（#rail-toggle）就白一下，然后又好了」 ---
       #rail / #session-panel 都是 position:absolute、#main 是 inset:0 ⇒ 点这个钮**不改任何宽度**。
       旧代码按「栏宽变 → 折行变」在 click 里调 invalidateCvHeights() ⇒ 真高账清空、inline 占位全摘、
       --cv-est 摘掉 ⇒ 屏外 wrap 跌回 420px 兜底（真均高 703px）= 地形塌 = 白屏。
       同一构建 A/B（_scratch/railtoggle-ab-probe.js，真库副本 bc7714fa，每相 14×50ms）：
       只 toggle ⇒ 14/14 painted、--cv-est 恒 703px；点完补一句 invalidateCvHeights()
       （复刻旧 click）⇒ 14/14 全白、--cv-est→(none)、700ms 未恢复。 */
    check('☰ 的 click 只留 invalidateInputFit —— 不许在这儿作废 cv 真高账（宽度没变，作废=地形塌=白）',
      /#rail-toggle'\)\.addEventListener\('click', \(\) => \{ invalidateInputFit\(\); \}\)/.test(appSrcL)
      && !/#rail-toggle'\)\.addEventListener\('click', \(\) => \{ invalidateInputFit\(\); invalidateCvHeights\(\)/.test(appSrcL));
    check('cv 真高账的作废判据改成「宽度 ResizeObserver」量出来的（内容长高不误触发）',
      /new ResizeObserver\(\(entries\) => \{[\s\S]{0,200}?contentRect\.width[\s\S]{0,200}?invalidateCvHeights\(\)/.test(appSrcL));
    check('window resize 不再无条件作废地形账（只改高度的缩放也走那条路，白作废一次=一次白屏）',
      !/window\.addEventListener\('resize', \(\) => \{ invalidateInputFit\(\); fitMessagesPadding\(\); invalidateCvHeights\(\); \}\)/.test(appSrcL));
    const duSrcL = fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'renderer', 'delete-undo.js'), 'utf8');
    check('接线：softDelete 删摘要行前先取正文（imageNote 数图/撤销落盘都靠它）',
      /const pre = ensureLoaded\(sess\);/.test(duSrcL) && /pre\.then\(\(\) => \{/.test(duSrcL));
    check('接线：DeleteUndo 的 ensureLoaded 经箭头别名层喂（未接线默认 resolve(true)，老宿主行为不变）',
      /ensureLoaded: \(sess\) => ensureLoaded\(sess\)/.test(appSrcL) && /let ensureLoaded = \(\) => Promise\.resolve\(true\)/.test(duSrcL));
    check('接线：get-state 不再整库 structuredClone（只 clone settings；会话逐行摘元数据）',
      /structuredClone\(\{ settings: live\.settings \}\)/.test(ipcSrcL) && !/structuredClone\(store\.get\(\)\)/.test(ipcSrcL));
  }

  fsx.rmSync(tmp, { recursive: true, force: true });
  console.log('\nTOTAL pass=' + pass + ' fail=' + fail);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  fail++;
  const line = 'FAIL  test-idle 外部异常 :: ' + (e && e.message ? e.message : String(e));
  console.log(line);
  console.error(line);
  console.log('\nTOTAL pass=' + pass + ' fail=' + fail);
  process.exit(1);
});
