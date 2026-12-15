// test/test-fix-codemap-lines-tool.js — tools/fix-codemap-lines.js 的冒烟（纯 node）
//
// 为什么值得测：这个工具**会改文档**（唯一一个写 CODEMAP 的工具）。2026-12「行号锚点退役」
// （CODEMAP 陷阱 100）后它只剩两件事，这里逐件钉：
//   ① --strip：把锚点区的行号**删掉**（不是重算）——三种符号形状 / 括号形状 / 区间 /
//      「标签 数字（」/「数字 =」/ `文件.js:N` 都要删得掉；**styles 节散文数字一个字不动**
//      （清单第 7 条 / 成功 4s / 批次 14 / ~137 —— 第一版通用正则吞散文的事故夹具）；
//      版本号（Electron 44.3.0 / Chromium 111+）与「见陷阱 32」不碰；幂等。
//   ② 默认/--sizes：文件清单 ~N 按真实行数重算（~99 → 7、单行无换行算 1、~2.1KB 不碰），
//      且**不越界**去动锚点区。--index/--styles 是 --strip 的兼容别名。
// 夹具全在临时目录，不碰仓库里的 CODEMAP。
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

// 夹具源码：--sizes 只关心行数，内容随意（行号已退役，不再需要「定义落在第几行」的夹具）
W('src/renderer/app.js', Array.from({ length: 12 }, (_, i) => '// 第 ' + (i + 1) + ' 行').join('\n') + '\n'); // 12 行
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
  '| src/main/tools.js:195 | ~3 | 内联的文件:行号也要删（全文规则） |',
  '',
  '## app.js 功能索引',
  '',
  '- 消息渲染：renderMessages 662、renderDataSummary 1',
  '- 事件绑定：bind 起；renderDataSummary 3542 / clearDebugLogs 3543 / gcOrphanBlobs 3544',
  '- 括号形状：activeModel()（2209）、finalizeStream（2320）、paintStallInd（3131，流式主干）',
  '- 反引号：`visionCaps` 800 / `declaredVision` 801',
  '- 区间：上下文护栏 1664-1720',
  '- 中文标签后跟（：常量别名 2731（读写代理）、清单第 18 条与批次 36 是散文不许动',
  '- 指针注释：toolRunBar 2988 = app.js 指针注释',
  '- 版本号不碰：Electron 44.3.0 / Chromium 111+；见陷阱 32 是编号引用不碰',
  '- 内联引用：app.js:2841 与 tools.js:195 只留文件名',
  '',
  '## styles.css 分节索引',
  '',
  '- 设计变量 1-40',
  '- 夹具④：悬浮工具层 77 / .msg-meta 88；统一按压反馈 ~137（近似值，不许动）',
  '- 散文数字不许动：清单第 7 条 / 成功 4s / 批次 14 / 宽 400 / 见陷阱 22',
  '',
  '## IPC 通道速查',
  '',
  '## 高频陷阱',
  '',
  '1. **夹具**：syncProviderToFields 4698，以及 finalizeStream（2320）都要删；见陷阱 32 不碰。',
  '',
].join('\n');
W('CODEMAP.md', codemap);

// --- dry run：一个字都不许写 ---
const before = R('CODEMAP.md');
const dry = run('--strip', '--dry');
check('--dry 退出码 0', dry.status === 0, dry.status);
check('--dry 不改文件', R('CODEMAP.md') === before);
check('--dry 打印会改什么', /删行号\[功能索引\]/.test(dry.stdout) && /删行号\[styles 索引\]/.test(dry.stdout), dry.stdout.split('\n').slice(0, 8));

// --- 真跑 --strip ---
const r = run('--strip');
check('退出码 0', r.status === 0, r.stderr);
const out = R('CODEMAP.md');
const lineOf = (s) => out.split('\n').find((l) => l.includes(s));
check('「符号 N」删掉（renderMessages 662 / renderDataSummary 1）',
  lineOf('消息渲染').includes('renderMessages、renderDataSummary') && !/renderMessages 662/.test(out), lineOf('消息渲染'));
check('同一行多个锚点都删（3542/3543/3544）',
  lineOf('事件绑定').includes('renderDataSummary / clearDebugLogs / gcOrphanBlobs'), lineOf('事件绑定'));
check('括号里只有行号 → 连括号摘（activeModel()（2209）/ finalizeStream（2320））',
  lineOf('括号形状').includes('activeModel()、finalizeStream、'), lineOf('括号形状'));
check('括号里有说明 → 只摘数字留说明（paintStallInd（3131，流式主干）→ paintStallInd（流式主干））',
  lineOf('括号形状').includes('paintStallInd（流式主干）'), lineOf('括号形状'));
check('反引号形状也删（`visionCaps` 800 / `declaredVision` 801）',
  lineOf('反引号').includes('`visionCaps` / `declaredVision`'), lineOf('反引号'));
check('区间 A-B 删数字留标签（上下文护栏 1664-1720）',
  lineOf('区间：').includes('上下文护栏') && !/1664-1720/.test(out), lineOf('区间：'));
check('「标签 数字（」删（常量别名 2731（）；同形散文「清单第 18 条」「批次 36」不动',
  lineOf('中文标签后跟').includes('常量别名（读写代理）、清单第 18 条与批次 36'), lineOf('中文标签后跟'));
check('「数字 = 说明」删（2988 = app.js 指针注释）',
  lineOf('指针注释').includes('toolRunBar = app.js 指针注释'), lineOf('指针注释'));
check('版本号与编号引用不碰（Electron 44.3.0 / Chromium 111+ / 见陷阱 32）',
  lineOf('版本号不碰').includes('Electron 44.3.0 / Chromium 111+；见陷阱 32'), lineOf('版本号不碰'));
check('内联 `文件.js:行号` 只留文件名（app.js:2841 / tools.js:195）',
  lineOf('内联引用').includes('app.js 与 tools.js 只留文件名'), lineOf('内联引用'));
const styleLine = lineOf('夹具④');
check('styles 节：证据表标签删（悬浮工具层 77 → 悬浮工具层）', /悬浮工具层 \/ /.test(styleLine) && !/悬浮工具层 77/.test(styleLine), styleLine);
check('styles 节：选择器锚点删（.msg-meta 88 → .msg-meta）', /\.msg-meta；/.test(styleLine) && !/\.msg-meta 88/.test(styleLine), styleLine);
check('styles 节：带 ~ 的近似值一个字不动（统一按压反馈 ~137）', styleLine.includes('统一按压反馈 ~137'), styleLine);
check('styles 节：散文数字一个字不动（清单第 7 条 / 成功 4s / 批次 14 / 宽 400 / 见陷阱 22）',
  lineOf('散文数字').includes('清单第 7 条 / 成功 4s / 批次 14 / 宽 400 / 见陷阱 22'), lineOf('散文数字'));
check('styles 节：区间白名单（设计变量 1-40 → 设计变量）', lineOf('设计变量').trim() === '- 设计变量', lineOf('设计变量'));
// 括号形状连括号一起摘 → 「finalizeStream（2320）都」变「finalizeStream都」（工具行为如此，中文排版瑕疵不属本测试管辖）
check('陷阱区也删（syncProviderToFields 4698 / finalizeStream（2320）），编号引用不碰',
  lineOf('**夹具**：sync').includes('syncProviderToFields，以及 finalizeStream都要删；见陷阱 32 不碰'), lineOf('**夹具**：sync'));
check('文件清单里的 `文件:行号` 也删（全文规则）', out.includes('| src/main/tools.js | ~3 |'), lineOf('tools.js'));
check('--strip 不越界重算清单（~99 原样 —— 那是 --sizes 的活）', out.includes('| src/main/foo.js | ~99 |'), lineOf('foo.js'));

// --- 幂等 ---
const second = run('--strip', '--dry');
check('第二遍没有可改的（幂等）', /无需改动/.test(second.stdout), second.stdout.trim());

// --- 默认/--sizes：只重算清单，不动锚点区 ---
W('CODEMAP.md', codemap);
const onlySizes = run();
const afterSizes = R('CODEMAP.md');
check('默认=--sizes：清单 ~99 → 7（真实行数）', afterSizes.includes('| src/main/foo.js | ~7 |'), afterSizes.split('\n').find((l) => l.includes('foo.js')));
check('单行且无结尾换行的文件算成 1（不是 0）', afterSizes.includes('| src/main/zerofill.js | ~1 |'));
check('~2.1KB 这类非行数的行不被碰', afterSizes.includes('| test/fixtures/x.json | ~2.1KB |'));
check('本来对的清单行一个字不动（app.js ~12 / bar.js ~5）', afterSizes.includes('| src/renderer/app.js | ~12 |') && afterSizes.includes('| src/main/bar.js | ~5 |'));
check('--sizes 不越界动锚点区（renderMessages 662 / 悬浮工具层 77 原样）',
  afterSizes.includes('renderMessages 662') && afterSizes.includes('悬浮工具层 77'));
const sizes2 = run('--sizes', '--dry');
check('--sizes 幂等', /无需改动/.test(sizes2.stdout), sizes2.stdout.trim());

// --- --index / --styles 兼容别名 = --strip ---
W('CODEMAP.md', codemap);
run('--index');
const afterIdx = R('CODEMAP.md');
check('--index 别名 = --strip（锚点删了、清单 ~99 没动）',
  afterIdx.includes('renderMessages、') && afterIdx.includes('| src/main/foo.js | ~99 |'));
W('CODEMAP.md', codemap);
run('--styles');
const afterStyles = R('CODEMAP.md');
check('--styles 别名 = --strip（styles 节删了、清单 ~99 没动）',
  !/悬浮工具层 77/.test(afterStyles) && afterStyles.includes('| src/main/foo.js | ~99 |'));

// --- 节标题缺失 → 明确报错，不乱改 ---
W('CODEMAP.md', '# 没有那两节\n');
const broken = run('--strip');
check('--strip 缺索引节 → 非零退出并说明原因', broken.status === 2 && /找不到/.test(broken.stderr), { status: broken.status, err: broken.stderr });
const brokenSizes = run();
check('缺节时 --sizes 不崩（没有可算的行，安静退出）', brokenSizes.status === 0, { status: brokenSizes.status, err: brokenSizes.stderr });

fs.rmSync(tmp, { recursive: true, force: true });
console.log('');
console.log(`FIX-CODEMAP-LINES-TOOL pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);