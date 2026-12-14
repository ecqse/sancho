// test/test-replay-tool.js — tools/replay-route.js 的冒烟测试（纯 node：node test/test-replay-tool.js）
//
// 为什么值得单独钉：这个工具是「离线对账」的唯一界面——判定记录照样落盘，但工具坏了就没人读得出来，
// 而它自己又不在任何主流程里（不会有人顺手发现它坏了）。这里钉四类典型输入的行为与**退出码**
// （退出码是它的对外契约：0 一致 / 1 可疑 / 2 没有判定记录 / 3 用法或读文件错，脚本里要靠它 gate）。
// 日志一律写进系统临时目录，不往仓库里丢文件。
//
// 纪律（陷阱 19）：FAIL 行同时写 stderr。
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require(path.join(__dirname, '..', 'src', 'shared', 'router.js'));

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 300) : '');
    console.log(line);
    console.error(line);
  }
}

const tool = path.join(__dirname, '..', 'tools', 'replay-route.js');
const run = (args) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [tool, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }) };
  } catch (e) {
    return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
};

/* ---------------- 造日志 ---------------- */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-route-'));
const dirA = path.join(tmp, 'a'); // 全都一致
const dirB = path.join(tmp, 'b'); // 混一个可疑
const dirC = path.join(tmp, 'c'); // 全一致、两份，验 --last 取最新
fs.mkdirSync(dirA, { recursive: true });
fs.mkdirSync(dirB, { recursive: true });
fs.mkdirSync(dirC, { recursive: true });

const cands = ['mock-model', 'mock-model-pro', 'gpt-4o', 'claude-sonnet-4'].map((m) => ({ providerId: 'p1', model: m, contextWindow: 128000 }));
const baseReq = {
  text: '帮我看下这个报错：TypeError: x is undefined',
  hasImage: false,
  estTokens: 592,
  estTokensFull: 59200, // 渲染层另记的全量估算：与决策用的那个一起落盘，工具要把它打出来
  policy: { enabled: true, optimize: 'balanced', rules: [{ match: '报错', model: 'mock-model' }] },
  last: null,
  candidates: cands,
};
function mkLog(patch) {
  const req = Object.assign({}, baseReq, (patch && patch.req) || {});
  const d = R.route(req);
  const log = {
    timestamp: (patch && patch.ts) || '2026-01-01T00-00-00-000Z',
    request: { url: 'http://127.0.0.1:8791/v1/chat/completions', body: { model: d.model || 'mock-model-pro', messages: [{ role: 'user', content: '…' }] } },
    route: R.routeRecord(req, d),
    response: { status: 200, model: 'stamp-' + (d.model || 'mock-model-pro'), body: 'data: {...}' },
  };
  if (patch && patch.breakRecord) log.route.decision.model = patch.breakRecord; // 记录被改 → 回放必然不符
  if (patch && patch.sendOther) log.request.body.model = patch.sendOther; // 决策与实际发出不符
  if (patch && patch.noRoute) delete log.route;
  return log;
}
const write = (dir, name, log) => fs.writeFileSync(path.join(dir, name), JSON.stringify(log, null, 2), 'utf8');

write(dirA, '2026-01-01T00-00-00-000Z.json', mkLog({}));
fs.mkdirSync(dirB, { recursive: true });
write(dirB, '2026-01-01T00-00-00-000Z.json', mkLog({}));
write(dirB, '2026-01-01T00-00-01-000Z.json', mkLog({ ts: '2026-01-01T00-00-01-000Z', sendOther: 'gpt-4o-mini' }));
write(dirB, '2026-01-01T00-00-02-000Z.json', mkLog({ ts: '2026-01-01T00-00-02-000Z', noRoute: true }));
const tmpFile = path.join(tmp, 'single.json');
write(tmp, 'single.json', mkLog({}));
const brokenFile = path.join(tmp, 'broken.json');
write(tmp, 'broken.json', mkLog({ breakRecord: 'claude-sonnet-4' }));
const noRouteFile = path.join(tmp, 'noroute.json');
write(tmp, 'noroute.json', mkLog({ noRoute: true }));

/* ---------------- [1] 单文件：一致 → 0 ---------------- */
console.log('\n[组 1] 单文件回放');
{
  const r = run([tmpFile]);
  check('退出码 0（一致）', r.code === 0, r.code);
  check('打出任务/来源/置信度', /故障排查\(debug\)/.test(r.out) && /来源 rule/.test(r.out), r.out.slice(0, 200));
  check('打出策略与门槛（调门槛要看的那个数）', /balanced（能力门槛 0\.15）/.test(r.out), r.out.slice(0, 400));
  check('候选表列齐（含能力/成本/差最高/状态）', /claude-sonnet-4/.test(r.out) && /gpt-4o/.test(r.out) && /差最高/.test(r.out), '');
  check('标出本轮选中的那个', /← 本轮选中（来源 rule）/.test(r.out), '');
  check('回放一致 + 三方对账齐全', /✓ 与记录一致/.test(r.out) && /实际发出\s+mock-model\s+✓ 与决策一致/.test(r.out) && /服务器盖章 stamp-mock-model/.test(r.out), '');
  check('打出「择优排名」（不走规则时会是谁）', /择优排名\s+gpt-4o/.test(r.out), '');
  // 偏好列：同档并列时决定胜负的就是它（调偏好序只能靠这一列看出效果）
  check('候选表带「偏好」列与偏好序规模', /偏好/.test(r.out) && /价目表偏好序 0 个/.test(r.out), r.out.slice(0, 600));
  // 上下文估算两个数都要看得见：决策用的是精简后那个（口径 = 本地精简后真发出去的那份），
  // 全量只在日志里（两者的差 = 这一轮会被本地砍掉的量）。少打一个，就没法解释「这轮怎么判的」。
  check('打出「精简后 + 全量」两个估算（调窗口口径要看的数）',
    /上下文估算 592（全量 59200，超窗的轮次会被本地精简） tokens/.test(r.out), r.out.slice(0, 700));
}

/* ---------------- [2] 可疑 → 1 ---------------- */
console.log('\n[组 2] 对不上就得红');
{
  const bad = run([brokenFile]);
  check('记录被改（回放 ≠ 记录）→ 退出码 1', bad.code === 1, bad.code);
  check('并同时打出「记录判定」与「回放判定」两行', /⚠ 与记录不一致/.test(bad.out) && /记录判定\s+claude-sonnet-4/.test(bad.out), bad.out.slice(-500));
  const s = run([path.join(dirB, '2026-01-01T00-00-01-000Z.json')]);
  check('决策 ≠ 实际发出 → 退出码 1 且点出实际那个', s.code === 1 && /实际发出\s+gpt-4o-mini\s+⚠ 与决策不一致/.test(s.out), s.out.slice(-400));
}

/* ---------------- [3] 没有判定记录 → 2 ---------------- */
console.log('\n[组 3] 老日志（没有判定记录）');
{
  const r = run([noRouteFile]);
  check('退出码 2 + 说明原因', r.code === 2 && /没有判定记录/.test(r.out) && /debugMode/.test(r.out), r.code + ' ' + r.out.slice(0, 200));
}

/* ---------------- [4] 目录模式：--scan / --last ---------------- */
console.log('\n[组 4] 目录批量与最新一份');
{
  const ok = run(['--scan', dirA]);
  check('--scan 全一致 → 退出码 0 + 摘要行', ok.code === 0 && /扫描 1 份：带判定记录 1 份，可疑 0 份，无判定记录 0 份/.test(ok.out), ok.out.slice(-200));
  const bad = run(['--scan', dirB]);
  check('--scan 混可疑 → 退出码 1，摘要按类计数', bad.code === 1 && /扫描 3 份：带判定记录 2 份，可疑 1 份，无判定记录 1 份/.test(bad.out), bad.out.slice(-260));
  check('--scan 只打可疑的那份（一致的不刷屏）', (bad.out.match(/^文件 {4}/gm) || []).length === 1, (bad.out.match(/^文件 {4}/gm) || []).length);
  const last = run(['--last', dirB]);
  // dirB 里最新的那份（...-02）没有判定记录 → 必须往回退到「最新一份**带记录**的」（...-01）。
  // 正序遍历会在第一份老日志上就停住，报出来的根本不是「最新一次请求」（这个 bug 就是本组抓出来的）。
  check('--last 跳过没记录的新日志，取最新一份带记录的', /2026-01-01T00-00-01-000Z\.json/.test(last.out) && !/2026-01-01T00-00-02-000Z/.test(last.out), last.out.slice(0, 200));
  check('--last 取到的那份本身可疑 → 退出码也是 1（退出码跟着内容走）', last.code === 1, last.code);
  // 全一致的新目录：取最新一份且退出码 0
  write(dirC, '2026-02-01T00-00-00-000Z.json', mkLog({ ts: '2026-02-01T00-00-00-000Z' }));
  write(dirC, '2026-02-01T00-00-05-000Z.json', mkLog({ ts: '2026-02-01T00-00-05-000Z' }));
  const lastOk = run(['--last', dirC]);
  check('--last 全一致 → 取文件名最大的那份 + 退出码 0', lastOk.code === 0 && /2026-02-01T00-00-05-000Z\.json/.test(lastOk.out), lastOk.out.slice(0, 200));
}

/* ---------------- [5] 用法/读文件错 → 3；⚡ 关的记录也读得懂 ---------------- */
console.log('\n[组 5] 边界');
{
  check('不给参数 → 退出码 3', run([]).code === 3);
  check('目录不存在 → 退出码 3', run(['--last', path.join(tmp, 'not-here')]).code === 3);
  check('文件不存在 → 退出码 3', run([path.join(tmp, 'nope.json')]).code === 3);
  // ⚡ 关着时也留证：决策为空，实际发的是手选模型 → 不算异常，但要在报告里看得见
  const offFile = path.join(tmp, 'off.json');
  const offReq = Object.assign({}, baseReq, { policy: { enabled: false } });
  write(tmp, 'off.json', {
    timestamp: '2026-01-01T00-01-00-000Z',
    request: { body: { model: 'mock-model-pro', messages: [] } },
    route: R.routeRecord(offReq, R.route(offReq)),
  });
  const off = run([offFile]);
  check('⚡ 关的记录：退出码 0（没换模型是正常的，不是可疑）', off.code === 0, off.out.slice(0, 200));
  check('⚡ 关的记录：写明「未做决策 → 用手选模型」', /本轮未做决策 → 用手选模型/.test(off.out), off.out.slice(-300));

  // 偏好序（P0.5-2）：同档并列时它决定赢家 —— 工具必须把它读出来，否则「为什么选了这个」又变成猜
  const prefReq = {
    text: '你好',
    hasImage: false,
    estTokens: 12,
    policy: { enabled: true, optimize: 'balanced', prefer: ['mock-model-pro'] },
    last: null,
    candidates: [
      { providerId: 'p1', model: 'mock-model', contextWindow: 128000 },
      { providerId: 'p1', model: 'mock-model-pro', contextWindow: 128000 },
    ],
  };
  const prefDec = R.route(prefReq);
  check('造数据自检：偏好序把同档赢家换成表里那个', prefDec.model === 'mock-model-pro', prefDec.model);
  write(tmp, 'pref.json', {
    timestamp: '2026-01-01T00-02-00-000Z',
    request: { body: { model: prefDec.model, messages: [] } },
    route: R.routeRecord(prefReq, prefDec),
  });
  const pr = run([path.join(tmp, 'pref.json')]);
  check('择优排名 = 偏好序决定的那个 + 偏好列标位次 + 偏好序规模',
    pr.code === 0 && /择优排名\s+mock-model-pro/.test(pr.out) && /#1/.test(pr.out) && /价目表偏好序 1 个/.test(pr.out),
    pr.out.slice(0, 700));
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}

console.log('\nREPLAY-TOOL pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
