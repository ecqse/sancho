// test/test-fix-codemap-lines-tool.js — tools/fix-codemap-lines.js 的冒烟（纯 node）
//
// 为什么值得测：这个工具**会改文档**（唯一一个写 CODEMAP 的工具），而且它的两条纪律全靠判据撑着 ——
//   ① 只改「能从源码算出来」的数字；② 判据是**名字**不是整行（2026-10-26 改，见工具里的事故记录）：
//   名字在 app.js 有顶层定义 → 按定义行重算（哪怕它出现在「事件绑定」行里 —— 整行豁免曾让 16 个
//   定义锚点一漂 33 行无人报）；名字没有顶层定义（click / input / cancel / submit 这类事件名，
//   以及必须指调用点的行号）→ 正则命不中或 defs 查不到，一个数字都不动。夹具全在临时目录，不碰仓库里的 CODEMAP。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TOOL = path.join(__dirname, '..', 'tools', 'fix-codemap-lines.js');
let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); } else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); console.error('FAIL ' + name); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fix-codemap-'));
const W = (rel, text) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.writeFileSync(path.join(tmp, rel), text, 'utf8'); };
const R = (rel) => fs.readFileSync(path.join(tmp, rel), 'utf8');
const run = (...args) => spawnSync(process.execPath, [TOOL, '--repo', tmp, ...args], { encoding: 'utf8' });

// 夹具 app.js：让顶层定义落在**算得出来**的行上（前 4 行注释 → function renderMessages 在第 5 行）
const appLines = [
  '// 夹具：app.js',
  'const TOOLS = [];',
  '',
  '// 下面几个函数是索引里要重算的定义行',
  'function renderMessages(keep) { return keep; }',
  'function renderDataSummary() { return 1; }',
  'function clearDebugLogs() { return 2; }',
  'function gcOrphanBlobs() { return 3; }',
  'function submitForm() { return 4; }',
  'function onToggle() { return 5; }',
  'function visionCaps() { return 6; }',
  'function declaredVision() { return 7; }',
];
W('src/renderer/app.js', appLines.join('\n') + '\n'); // 12 行
W('src/renderer/styles.css', [
  ':root {}',
  '/* ---------- 悬浮工具层 ---------- */',
  '',
  '/* 夹具：真正的规则在第 5 行 */',
  '.msg-meta { color: red; }',
].join('\n') + '\n'); // 5 行
W('src/main/foo.js', Array.from({ length: 7 }, (_, i) => '// 第 ' + (i + 1) + ' 行').join('\n') + '\n'); // 7 行
W('src/main/bar.js', '// 1\n// 2\n// 3\n// 4\n// 5\n'); // 5 行
W('src/main/zerofill.js', '// 只有一行，且没有结尾换行'); // 1 行（没有结尾换行也要算 1，不是 0）

const codemap = [
  '# 夹具 CODEMAP',
  '',
  '## 文件清单',
  '',
  '| 文件 | 行数级 | 职责 |',
  '|---|---|---|',
  '| src/renderer/app.js | ~12 | 夹具 |',
  '| src/main/foo.js | ~99 | 会漂的那行 |',
  '| src/main/bar.js | ~5 | 已经对了 |',
  '| src/main/zerofill.js | ~9 | 单行文件也要算对 |',
  '| test/fixtures/x.json | ~2.1KB | 非行数的行不许被当成行数 |',
  '',
  '## app.js 功能索引（行号为锚点，±20 行内找）',
  '',
  '- 消息渲染：renderMessages 662、renderDataSummary 1（不是定义行，但这里是定义行的账）',
  '- 事件绑定：bind 起；**本地数据动作的绑定 renderDataSummary 3542 / clearDebugLogs 3543 / gcOrphanBlobs 3544**、submit 3552（不是函数，不动）',
  // 反向夹具（2026-09）：标记必须按**词**命中，不能按子串 —— 这两行原本会被整行豁免，锚点从此不再重算
  '- 夹具②：onToggle 888（行文里的箭头 → 不该让整行豁免）、submitForm 999（名字里带着英文提交词，也不该让整行豁免）',
  // 反引号夹具（2026-09）：这个形状 A 段正则一个字符都匹配不到，所以只能靠这个工具重算 ——
  // 实锤是 `visionCaps` / `declaredVision` 漂了 159 行还无人报
  '- 夹具③：`visionCaps` 800 / `declaredVision` 801（反引号里的名字也按定义行重算）',
  '',
  '## styles.css 分节索引',
  '',
  '- 设计变量 1',
  // 样式索引夹具（2026-09）：这一节靠**证据表**重算（tools/codemap-style-evidence.js，与 check 的 A4 共用）；
  // 带 `~` 的近似值一律不碰
  '- 夹具④：悬浮工具层 77 / .msg-meta 88；统一按压反馈 ~137（近似值，不许动）',
  '',
  '## IPC 通道速查',
  '',
].join('\n');
W('CODEMAP.md', codemap);

// --- dry run：一个字都不许写 ---
const before = R('CODEMAP.md');
const dry = run('--dry');
check('--dry 退出码 0', dry.status === 0, dry.status);
check('--dry 不改文件', R('CODEMAP.md') === before);
check('--dry 打印会改什么', /renderMessages: 662 → 5/.test(dry.stdout) && /foo\.js: 99 → 7/.test(dry.stdout) && /样式索引 悬浮工具层: 77 → 2/.test(dry.stdout), dry.stdout.split('\n').slice(0, 8));
// --- 真跑 ---
const r = run();
check('退出码 0', r.status === 0, r.stderr);
const out = R('CODEMAP.md');
const idxLine = out.split('\n').find((l) => l.includes('消息渲染'));
check('索引按真实定义行重算（renderMessages 662 → 5）', idxLine.includes('renderMessages 5'), idxLine);
check('同一行的 renderDataSummary 也重算（1 → 6）', idxLine.includes('renderDataSummary 6'), idxLine);
const bindLine = out.split('\n').find((l) => l.includes('事件绑定'));
// 2026-10-26 语义变更：这一行里的名字**有顶层定义**（夹具第 6/7/8 行）→ 按定义行重算，不再整行豁免。
// 旧断言「3542/3543/3544 原样」钉的是被废掉的整行豁免规则，正是那次「16 个锚点漂 33 行」事故的病灶。
check('绑定行里有顶层定义的名字按定义行重算（3542/3543/3544 → 6/7/8）',
  bindLine.includes('renderDataSummary 6 / clearDebugLogs 7 / gcOrphanBlobs 8')
  && !/renderDataSummary 3542/.test(bindLine), bindLine);
check('没有顶层定义的名字照样不动（submit 3552 —— 事件名/调用点行号靠 defs 查不到来保护）', bindLine.includes('submit 3552'), bindLine);
const fix2Line = out.split('\n').find((l) => l.includes('夹具②'));
check('行文里的箭头 → 不再让整行豁免（onToggle 888 → 10）', /onToggle 10/.test(fix2Line) && !/onToggle 888/.test(fix2Line), fix2Line);
check('名字里含 submit 不再让整行豁免（submitForm 999 → 9）', /submitForm 9\b/.test(fix2Line) && !/submitForm 999/.test(fix2Line), fix2Line);
const fix3Line = out.split('\n').find((l) => l.includes('夹具③'));
check('反引号里的名字也按定义行重算（`visionCaps` 800 → 11）', /`visionCaps` 11\b/.test(fix3Line) && !/`visionCaps` 800/.test(fix3Line), fix3Line);
check('反引号夹具的第二个也对（`declaredVision` 801 → 12）', /`declaredVision` 12\b/.test(fix3Line) && !/`declaredVision` 801/.test(fix3Line), fix3Line);
const rowOf = (f) => out.split('\n').find((l) => l.startsWith('| ' + f + ' |'));
check('清单 ~99 → 7（真实行数）', rowOf('src/main/foo.js').includes('~7 |'), rowOf('src/main/foo.js'));
check('清单本来对的就不动（~5）', rowOf('src/main/bar.js').includes('~5 |'), rowOf('src/main/bar.js'));
check('单行且无结尾换行的文件算成 1（不是 0）', rowOf('src/main/zerofill.js').includes('~1 |'), rowOf('src/main/zerofill.js'));
check('~2.1KB 这类非行数的行不被碰', out.includes('| test/fixtures/x.json | ~2.1KB |'), rowOf('test/fixtures/x.json'));
check('本来对的清单行一个字不动（app.js ~12 / bar.js ~5）', rowOf('src/renderer/app.js').includes('~12 |') && rowOf('src/main/bar.js').includes('~5 |'), [rowOf('src/renderer/app.js'), rowOf('src/main/bar.js')]);
const styleLine = out.split('\n').find((l) => l.includes('夹具④'));
check('样式索引按证据表重算（悬浮工具层 77 → 2，命中那条分节注释）', /悬浮工具层 2\b/.test(styleLine) && !/悬浮工具层 77/.test(styleLine), styleLine);
check('样式索引的选择器锚点也重算（.msg-meta 88 → 5）', /\.msg-meta 5\b/.test(styleLine) && !/\.msg-meta 88/.test(styleLine), styleLine);
check('带 ~ 的近似值一个字不动（统一按压反馈 ~137）', styleLine.includes('统一按压反馈 ~137'), styleLine);

// --- 幂等 ---
const second = run('--dry');
check('第二遍没有可改的（幂等）', /无需改动/.test(second.stdout), second.stdout.trim());

// --- --index / --sizes / --styles 各自只干自己那一份（互不越界） ---
W('CODEMAP.md', codemap);
const onlyIdx = run('--index');
const afterIdx = R('CODEMAP.md');
check('--index 只改索引、不动清单与样式节', afterIdx.includes('renderMessages 5') && afterIdx.includes('| src/main/foo.js | ~99 |') && afterIdx.includes('悬浮工具层 77'), afterIdx.split('\n').find((l) => l.includes('foo.js')));
W('CODEMAP.md', codemap);
const onlySizes = run('--sizes');
const afterSizes = R('CODEMAP.md');
check('--sizes 只改清单、不动索引与样式节', afterSizes.includes('| src/main/foo.js | ~7 |') && afterSizes.includes('renderMessages 662') && afterSizes.includes('悬浮工具层 77'), afterSizes.split('\n').find((l) => l.includes('消息渲染')));
W('CODEMAP.md', codemap);
const onlyStyles = run('--styles');
const afterStyles = R('CODEMAP.md');
check('--styles 只改样式节、不动索引与清单', afterStyles.includes('悬浮工具层 2') && afterStyles.includes('renderMessages 662') && afterStyles.includes('| src/main/foo.js | ~99 |'), afterStyles.split('\n').find((l) => l.includes('夹具④')));

// --- 节标题缺失 → 明确报错，不乱改 ---
W('CODEMAP.md', '# 没有那两节\n');
const broken = run();
check('缺索引节 → 非零退出并说明原因', broken.status === 2 && /找不到/.test(broken.stderr), { status: broken.status, err: broken.stderr });

fs.rmSync(tmp, { recursive: true, force: true });
console.log('');
console.log(`FIX-CODEMAP-LINES-TOOL pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
