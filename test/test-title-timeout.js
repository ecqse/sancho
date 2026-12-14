// test-title-timeout.js — maybeGenerateTitle 的超时护栏单测（纯 node：node test/test-title-timeout.js）
//
// 背景（批次三·任务 6）：标题生成是「顺手做的事」，它的 fetch 没有任何超时 —— 网络挂起时请求永久悬挂，
// 连接与闭包一直占着（不阻塞 UI，但白耗）。这里 mock 一个「永不 resolve、只在 signal abort 时才 reject」
// 的 fetch（与真实 fetch 被 abort 时的行为一致），验证：~10s 后 abort、静默兜底不冒泡、不误触发 session:title。
//
// 纪律：
//   · 缺导出时不得「跳过剩余断言」：记一条 FAIL 并用「永不 settle」的兜底桩，
//     让该组下面每条断言都真红（空心跳过比没有测试更糟）。
//   · 真的等待 ~10s：这是本用例的全部意义，嫌慢也不许删。
//   · FAIL 行同时写 stderr（有的运行器退出码非 0 时只回显 stderr，红行本来只在 stdout —— 见 CODEMAP 陷阱 19）。
const chat = require('../src/main/chat-service');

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

// 兜底桩：永不 settle。它让「未导出」以 5 条 FAIL 呈现（而不是静默跳过或 15 秒后抛 TypeError）。
const never = () => new Promise(() => {});
check('maybeGenerateTitle 已导出（测试需要）', typeof chat.maybeGenerateTitle === 'function');
const genTitle = typeof chat.maybeGenerateTitle === 'function' ? chat.maybeGenerateTitle : never;

(async function main() {
  const realFetch = globalThis.fetch;
  let fetchCalled = false;
  let signalSeen = false;
  let aborted = false;
  // 永不 resolve 的 fetch：只在 signal abort 时 reject（与真实实现一致）
  globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
    fetchCalled = true;
    const sig = opts && opts.signal;
    signalSeen = !!sig;
    if (sig) sig.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); });
  });

  const sent = [];
  const win = { isDestroyed: () => false, webContents: { send: (ch, payload) => sent.push({ ch, payload }) } };
  const params = {
    sessionId: 's-title', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', model: 'm',
    messages: [{ role: 'user', content: 'x'.repeat(100) }],
  };

  console.log('\n[1] maybeGenerateTitle：挂起的 fetch 必须被超时掐掉');
  const t0 = Date.now();
  // 兜底：万一实现没有超时（红状态），15s 就收手 —— 测试挂死比测试失败更糟（CI 里看不出挂在哪）
  let guardTimer;
  const guard = new Promise((res) => { guardTimer = setTimeout(() => res('hung'), 15000); });
  const how = await Promise.race([
    genTitle(win, params, 'answer').then(() => 'settled'),
    guard,
  ]);
  clearTimeout(guardTimer);
  const dt = Date.now() - t0;
  globalThis.fetch = realFetch;

  check('fetch 确实被调用（否则是空心断言）', fetchCalled);
  check('fetch options 带了 signal（有 signal 才谈得上超时）', signalSeen);
  check('挂起的 fetch 被 abort', aborted, { dt });
  check('约 10s 超时（实测 ' + dt + 'ms）', dt >= 9000 && dt < 13000, dt);
  check('超时不误触发 session:title', sent.length === 0, sent);
  check('超时被静默兜底、不抛给调用方', how === 'settled', how);
})().then(finish, (e) => {
  fail++;
  const line = 'FAIL  主组抛异常 :: ' + (e && e.stack || e);
  console.log(line);
  console.error(line);
  finish();
});

function finish() {
  console.log('\nTITLE-TIMEOUT-TEST pass=' + pass + ' fail=' + fail);
  if (fail) console.error('TITLE-TIMEOUT-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
}
