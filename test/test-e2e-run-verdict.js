// test/test-e2e-run-verdict.js — e2e-run.ps1「把判官的结论当自己的退出码」的行为测试（纯 node + powershell 桩）
//
// 为什么值得测（批次 47，2026-10-20）：`npm run e2e` 是人们真正会敲的那条命令，而它此前**只判「JSON 在不在」**
// 就 exit 0 —— 报告里带着 winOnScreen=false（环境红 / 没测到）、甚至是真产品红时，它照样返回 0。
// 判官（tools/check-e2e.js）的话只有另外手敲 `npm run check:e2e` 才看得见，于是实测就被骗过一次：
// 两次 e2e 其实都是 exit 3，却被读成「两次都绿」。这类 bug 的特征是**极难在真跑里被发现** ——
// 脚本本身没有报错、报告也确实生成了，只有退出码说谎。所以必须钉行为，不能只钉源码里有没有某几行字。
//
// 怎么测而不碰真东西：把 e2e-run.ps1 复制到 test/_tmp-e2erun 并**只替换四处**，其余逐字节保留
// （脚本自己 `set-location $PSScriptRoot` ⇒ 它眼里的 test\ 就在临时树里，删报告/清 profile 都落在那儿）：
//   ① step 0 的 8791 端口回收 → 空列表（绝不真去找/杀本机进程：那可能是你正对着说话的开发实例）
//   ② 起 mock → 起一个立刻退出的 cmd（e2e 那次运行本身是桩，不需要 mock）
//   ③ `npx electron .` → 桩脚本 stub-e2e.js（按 STUB_E2E 决定写不写 test\_e2e_report.json）
//   ④ `node tools/check-e2e.js` → 桩 stub-judge.js（按 STUB_VERDICT 退出，并记一行调用）
// 判据是**退出码 + 判官被叫了几次**：0/1 只有一次（不重试）、3 要重试一次（除非 MINICHAT_E2E_NO_RETRY）、
// 4（报告形状不对）一次都不叫判官。重试只允许把「没测到」变成「测到」，绝不把环境红洗成通过 ——
// 所以那条用例同时断言**最终退出码仍是 3**。
//
// 还有一条静态判据（② 那组）：引号字符串里不许出现非 ASCII。PS 5.1 在无 BOM 时按 GBK 读 .ps1，
// UTF-8 中文串的双字节会把引号一起吃掉 ⇒ 整份脚本「The string is missing the terminator」。
// 这不是假想：本批第一版的 e2e-run.ps1 就是这么崩的（PAST 当场报 9 条 PARSE-ERR）。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const SRC = path.join(root, 'e2e-run.ps1');
const TMP = path.join(__dirname, '_tmp-e2erun');
const TMP_PS1 = path.join(TMP, 'e2e-run.ps1');

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('PASS ' + name); return; }
  fail++;
  console.log('FAIL ' + name + (extra === undefined ? '' : '\n     → ' + JSON.stringify(extra).slice(0, 600)));
};

const orig = fs.readFileSync(SRC, 'utf8');

// ── ① 静态：判官的话真的被接住了，而不是只多打了一行 ─────────────────────────────────────────
{
  const lines = orig.split(/\r?\n/);
  const iJudge = lines.findIndex((l) => l.trim() === 'node tools/check-e2e.js');
  check('① 脚本里真的调了判官 tools/check-e2e.js', iJudge > 0, iJudge);
  check('① 调完紧接着取 $LASTEXITCODE（不取就等于没接）',
    iJudge > 0 && /^\s*\$verdict\s*=\s*\$LASTEXITCODE\s*$/.test(lines[iJudge + 1] || ''),
    iJudge > 0 ? lines[iJudge + 1] : null);
  const lastMeaningful = lines.filter((l) => l.trim()).slice(-1)[0].trim();
  check('① 末行是 exit $verdict（不是常量 exit 0 / exit 4）', lastMeaningful === 'exit $verdict', lastMeaningful);
  check('① 判官给 3 才重试（其它码一律不重试）',
    lines.some((l) => /if\s*\(\s*\$verdict\s*-ne\s*3\s*\)\s*\{\s*break\s*\}/.test(l)),
    lines.filter((l) => /-ne\s*3/.test(l)));
  check('① 重试可以被 MINICHAT_E2E_NO_RETRY 关掉（排查时不想要第二次真跑）',
    /MINICHAT_E2E_NO_RETRY/.test(orig), null);
}

// ── ② 静态：引号字符串全 ASCII（PS 5.1 按 GBK 读无 BOM 的 .ps1，中文串会吃掉引号）────────────
{
  const offenders = orig.split(/\r?\n/)
    .map((l, i) => ({ line: i + 1, text: l }))
    .filter((o) => !/^\s*#/.test(o.text) && /[^\x00-\x7F]/.test(o.text));
  check('② 非注释行里没有非 ASCII（中文只许写在 # 注释里）', offenders.length === 0,
    offenders.slice(0, 4).map((o) => o.line + ': ' + o.text.trim().slice(0, 80)));
}

// ── 行为：桩掉 electron 与判官，看退出码与调用次数 ───────────────────────────────────────────── ──
const SWAPS = [
  {
    what: 'step 0 的 8791 端口回收',
    from: '$conns = Get-NetTCPConnection -LocalPort 8791 -State Listen',
    to: '$conns = @()',
  },
  {
    what: '起 mock',
    from: "$m = Start-Process -FilePath node -ArgumentList 'test\\mock-server.js' -PassThru -WindowStyle Hidden",
    to: "$m = Start-Process -FilePath $env:COMSPEC -ArgumentList '/c','exit' -PassThru -WindowStyle Hidden",
  },
  {
    what: 'npx electron 那次 e2e',
    from: '$raw = npx electron . --user-data-dir=test\\userdata-e2e 2>&1 | Out-String',
    to: '$raw = node .\\stub-e2e.js 2>&1 | Out-String',
  },
  {
    what: '判官调用',
    from: '    node tools/check-e2e.js',
    to: '    node .\\stub-judge.js',
  },
];

const STUB_E2E = `// 桩：替掉真 e2e 那次 electron 运行。STUB_E2E=ok 会写 main.js 同款的 JSON 报告；
// STUB_E2E=nojson 只打控制台（用来测「只有 txt 不算通过」那一条）。
const fs = require('fs');
if ((process.env.STUB_E2E || 'ok') === 'ok') {
  fs.writeFileSync('test/_e2e_report.json', JSON.stringify({ winOnScreen: true, stub: true }));
}
console.log('E2E-REPORT {"stub":true}');
`;

const STUB_JUDGE = `// 桩：替掉 tools/check-e2e.js。按 STUB_VERDICT 退出，并记一行调用（用来数重试次数）。
const fs = require('fs');
const v = Number(process.env.STUB_VERDICT || 0);
fs.appendFileSync('stub-judge-calls.log', v + '\\n');
process.exit(v);
`;

function buildTmp() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, 'test'), { recursive: true }); // 与真仓库同形：Set-Content 才有地方落 txt
  let text = orig;
  const missed = [];
  for (const s of SWAPS) {
    if (text.indexOf(s.from) < 0) { missed.push(s.what); continue; }
    text = text.replace(s.from, s.to);
  }
  fs.writeFileSync(path.join(TMP, 'stub-e2e.js'), STUB_E2E, 'utf8');
  fs.writeFileSync(path.join(TMP, 'stub-judge.js'), STUB_JUDGE, 'utf8');
  fs.writeFileSync(TMP_PS1, text, 'utf8');
  return missed;
}

function run(env) {
  fs.rmSync(path.join(TMP, 'test', '_e2e_report.json'), { force: true });
  fs.rmSync(path.join(TMP, 'stub-judge-calls.log'), { force: true });
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', TMP_PS1], {
    cwd: TMP,
    encoding: 'utf8', // PS 5.1 的 stdout 是 ANSI/GBK；桩与断言都只用 ASCII 关键词，够用
    timeout: 120000,
    env: Object.assign({}, process.env, { MINICHAT_E2E: '', MINICHAT_E2E_NO_RETRY: '' }, env),
  });
  const logPath = path.join(TMP, 'stub-judge-calls.log');
  const calls = fs.existsSync(logPath)
    ? fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean)
    : [];
  return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), calls };
}

if (process.platform !== 'win32') {
  console.log('SKIP 这个测试用 powershell 桩跑 .ps1，只在 Windows 上有意义');
  console.log('');
  console.log('E2E-RUN-VERDICT pass=0 fail=0 skip=1');
  process.exit(0);
}

try {
  const missed = buildTmp();
  check('③ 四处桩替换全部命中（漏一处就说明脚本被改过形状，测试等于没测）',
    missed.length === 0, missed);

  // 桩树自己先得能过语法这一关，否则后面全是假红
  const parseR = spawnSync('powershell', ['-NoProfile', '-Command',
    `$e=$null; $null=[System.Management.Automation.Language.Parser]::ParseFile('${TMP_PS1.replace(/'/g, "''")}',[ref]$null,[ref]$e); if($e){ $e | ForEach-Object { 'PARSE-ERR: ' + $_.Message } } else { 'PARSE-OK' }`],
  { encoding: 'utf8', timeout: 60000 });
  check('③ 桩树里的 e2e-run.ps1 语法可解析（PS 5.1 真读一遍）',
    /PARSE-OK/.test(parseR.stdout || ''), (parseR.stdout || '').slice(0, 300));

  // (a) 真绿：判官 0 → exit 0，且只叫一次
  const green = run({ STUB_E2E: 'ok', STUB_VERDICT: '0' });
  check('④ 判官 0 → 脚本 exit 0（绿就是绿）', green.code === 0, { code: green.code, calls: green.calls });
  check('④ 绿不重试（判官只被叫一次）', green.calls.length === 1, green.calls);
  check('④ 打出 E2E-VERDICT: GREEN（人不用再去猜）', /E2E-VERDICT: GREEN/.test(green.out),
    green.out.split('\n').filter((l) => /E2E-VERDICT|E2E-RETRY/.test(l)));

  // (b) 产品红：判官 1 → exit 1，且不重试（重试只对「没测到」有意义）
  const prod = run({ STUB_E2E: 'ok', STUB_VERDICT: '1' });
  check('⑤ 判官 1 → 脚本 exit 1（修前这里是 0：报告生成了就 exit 0）', prod.code === 1, { code: prod.code, calls: prod.calls });
  check('⑤ 产品红不重试（一次就够，重跑不改变代码缺陷）', prod.calls.length === 1, prod.calls);
  check('⑤ 打出 PRODUCT-RED', /E2E-VERDICT: PRODUCT-RED/.test(prod.out), null);

  // (c) 环境红：判官 3 → **重试一次**，最终仍是 exit 3（绝不洗成通过）
  const envRed = run({ STUB_E2E: 'ok', STUB_VERDICT: '3' });
  check('⑥ 判官 3 → 仍然 exit 3（没测到绝不算通过）', envRed.code === 3, { code: envRed.code, calls: envRed.calls });
  check('⑥ 判官 3 会重试一次（两次 e2e 都是被最小化的窗口毁掉的，一次重跑最便宜）',
    envRed.calls.length === 2, envRed.calls);
  check('⑥ 重试时明确告诉人「上一次是没测到」', /E2E-RETRY:/.test(envRed.out), null);
  check('⑥ 打出 NOT-MEASURED + 提示先量 fps', /E2E-VERDICT: NOT-MEASURED/.test(envRed.out) && /fps-probe\.js/.test(envRed.out), null);

  // (d) 同一个环境红，但关掉重试 → 只跑一次
  const noRetry = run({ STUB_E2E: 'ok', STUB_VERDICT: '3', MINICHAT_E2E_NO_RETRY: '1' });
  check('⑦ MINICHAT_E2E_NO_RETRY=1 → 不重试，仍 exit 3',
    noRetry.code === 3 && noRetry.calls.length === 1, { code: noRetry.code, calls: noRetry.calls });

  // (e) 报告形状不对（只有 txt、没有 JSON）→ exit 4，**判官一次都不叫**
  const noJson = run({ STUB_E2E: 'nojson', STUB_VERDICT: '0' });
  check('⑧ 只有 txt 报告 → exit 4（判官只认真 JSON；txt 读法实测少算键）', noJson.code === 4, { code: noJson.code });
  check('⑧ 根本没叫判官（没有 JSON 就没什么可判的）', noJson.calls.length === 0, noJson.calls);
  check('⑧ 明说这不是通过', /NOT a pass/.test(noJson.out), null);
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}

console.log('');
console.log(`E2E-RUN-VERDICT pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;
