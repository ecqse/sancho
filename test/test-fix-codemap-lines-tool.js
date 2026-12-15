// test/test-fix-codemap-lines-tool.js — tools/fix-codemap-lines.js 的冒烟（纯 node）
//
// 2026-12「行号锚点退役」（CODEMAP 陷阱 100）后重写：这个工具现在只剩两件事 ——
//   ① --strip：把锚点区的行号**删掉**（符号锚点迁移，幂等）；
//   ② 默认/--sizes：文件清单 ~N 按真实行数重算。
// 钉的纪律：
//   · 三种行号形状（`符号 N` / `` `符号` N `` / `符号（N`）都删，括号里只有行号的连括号摘；
//   · styles 节散文与锚点混排：「清单第 7 条」「成功 4s」「批次 14」这类散文数字**一个字不许动**，
//     中文标签只按证据表白名单删（第一版通用正则吞散文数字的事故，见陷阱 100）；
//   · 版本号（Electron 44.3.0 / Chromium 111+）、「见陷阱 32」、`~2.1KB` 不碰；
//   · `文件.js:行号` 内联引用全文删；--dry 不写盘；幂等；--sizes 只动清单。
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
  '| src/main/foo.js | ~99 | 会漂的那行 |',
  '| src/main/bar.js | ~5 | 已经对了 |',
  '| src/main/zerofill.js | ~9 | 单行文件也要算对 |',
  '| test/fixtures/x.json | ~2.1KB | 非行数的行不许被当成行数 |',
  '',
  '## app.js 功能索引（符号为锚点）',
  '',
  '- 消息渲染：renderMessages 662、renderDataSummary 1、`visionCaps` 800 / `declaredVision` 801',
  '- 事件绑定：bind 4194；submit 3552（事件名也照删 —— 行号退役后没有「调用点行号」要保护了）',
  '- 夹具②：activeModel()（2209）、syncProviderToFields（4698，provider→表单）、上下文护栏 2728-2800、常量别名 2731（值来自模块）',
  '- 夹具③：Electron 44.3.0、Chromium 111+、见陷阱 32、`tools.js:195` 的闸门',
  '',
  '## styles.css 分节索引',
  '',
  '- 夹具④：.msg-meta 741 / 输入区 1115；提示条（清单第 7 条「提示框统一」）：成功 4s / 失败 8s；批次 14 的进度条；统一按压反馈 ~137',
  '',
  '## IPC 通道速查',
  '',
  '## 高频陷阱（改前必读）',
  '',
  '1. **夹具**：finalizeStream（300）、advanceStream 4038 里的条件',
  '',
].join('\n');
W('CODEMAP.md', codemap);

// --- --strip --dry：一个字都不许写 ---
const before = R('CODEMAP.md');
const dry = run('--strip', '--dry');
check('--strip --dry 退出码 0', dry.status === 0, dry.status);
check('--strip --dry 不改文件', R('CODEMAP.md') === before);
check('--strip --dry 打印会改什么', /删行号/.test(dry.stdout), dry.stdout.split('\n').slice(0, 5));

// --- --strip 真跑 ---
const r = run('--strip');
check('--strip 退出码 0', r.status === 0, r.stderr);
const out = R('CODEMAP.md');
const lineOf = (tag) => out.split('\n').find((l) => l.includes(tag));
const idxLine = lineOf('消息渲染');
check('`符号 N` 删掉（renderMessages 662 → renderMessages）', /renderMessages、/.test(idxLine) && !/renderMessages 662/.test(idxLine), idxLine);
check('反引号形状也删（`visionCaps` 800 → `visionCaps`）', /`visionCaps` \/ `declaredVision`/.test(idxLine) && !/800/.test(idxLine), idxLine);
const bindLine = lineOf('事件绑定');
check('事件名行号也删（submit 3552 → submit）', /submit（/.test(bindLine) && !/3552/.test(bindLine), bindLine);
const fix2 = lineOf('夹具②');
check('括号里只有行号 → 连括号摘（activeModel()（2209）→ activeModel()）', /activeModel\(\)、/.test(fix2) && !/2209/.test(fix2), fix2);
check('括号里有说明 → 只摘数字留说明（（4698，→（）', /syncProviderToFields（provider→表单）/.test(fix2) && !/4698/.test(fix2), fix2);
check('区间 A-B 删掉（上下文护栏 2728-2800 → 上下文护栏）', /上下文护栏、/.test(fix2) && !/2728/.test(fix2), fix2);
check('「标签 数字（」形状删掉（常量别名 2731（→ 常量别名（）', /常量别名（值来自模块）/.test(fix2) && !/2731/.test(fix2), fix2);
const fix3 = lineOf('夹具③');
check('版本号不碰（Electron 44.3.0 / Chromium 111+）', /Electron 44\.3\.0/.test(fix3) && /Chromium 111\+/.test(fix3), fix3);
check('「见陷阱 32」不碰', /见陷阱 32/.test(fix3), fix3);
check('`文件.js:行号` 内联引用删掉（tools.js:195 → tools.js）', /`tools\.js` 的闸门/.test(fix3) && !/tools\.js:195/.test(fix3), fix3);
const fix4 = lineOf('夹具④');
check('styles 选择器锚点删掉（.msg-meta 741 → .msg-meta）', /\.msg-meta \/ 输入区/.test(fix4) && !/741/.test(fix4), fix4);
check('styles 证据表标签删掉（输入区 1115 → 输入区）', !/1115/.test(fix4), fix4);
check('styles 散文数字一个字不动（清单第 7 条 / 成功 4s / 失败 8s / 批次 14 / ~137）',
  /清单第 7 条/.test(fix4) && /成功 4s \/ 失败 8s/.test(fix4) && /批次 14 的进度条/.test(fix4) && /统一按压反馈 ~137/.test(fix4), fix4);
const trapLine = lineOf('**夹具**：finalizeStream');
check('陷阱区 `符号（N）` 删掉', /finalizeStream、/.test(trapLine) && !/300/.test(trapLine), trapLine);
check('陷阱区 `符号 N` 散文删掉（advanceStream 4038 → advanceStream）', /advanceStream 里的条件/.test(trapLine) && !/4038/.test(trapLine), trapLine);
check('--strip 不碰文件清单的 ~N', out.includes('| src/main/foo.js | ~99 |'), lineOf('foo.js'));
check('~2.1KB 不被碰', out.includes('| test/fixtures/x.json | ~2.1KB |'), lineOf('x.json'));

// --- 幂等 ---
const second = run('--strip', '--dry');
check('第二遍没有可改的（幂等）', /无需改动/.test(second.stdout), second.stdout.trim());

// --- 默认 = --sizes：只重算清单 ---
W('CODEMAP.md', codemap);
const sizes = run();
check('默认跑退出码 0', sizes.status === 0, sizes.stderr);
const afterSizes = R('CODEMAP.md');
const rowOf = (f) => afterSizes.split('\n').find((l) => l.startsWith('| ' + f + ' |'));
check('清单 ~99 → 7（真实行数）', rowOf('src/main/foo.js').includes('~7 |'), rowOf('src/main/foo.js'));
check('清单本来对的就不动（~5）', rowOf('src/main/bar.js').includes('~5 |'), rowOf('src/main/bar.js'));
check('单行且无结尾换行的文件算成 1（不是 0）', rowOf('src/main/zerofill.js').includes('~1 |'), rowOf('src/main/zerofill.js'));
check('默认跑不删锚点行号（renderMessages 662 原样）', afterSizes.includes('renderMessages 662'), lineOf('消息渲染'));
const sizesDry = run('--sizes', '--dry');
check('--sizes --dry 不写盘', R('CODEMAP.md') === afterSizes && /无需改动/.test(sizesDry.stdout), sizesDry.stdout.trim());

// --- 兼容别名：--index / --styles 等价于 --strip ---
W('CODEMAP.md', codemap);
const alias = run('--index');
check('--index 兼容别名 = --strip（行号被删）', alias.status === 0 && !R('CODEMAP.md').includes('renderMessages 662'), alias.stderr);

// --- 节标题缺失 → 明确报错，不乱改 ---
W('CODEMAP.md', '# 没有那两节\n');
const broken = run('--strip');
check('缺索引节 → 非零退出并说明原因', broken.status === 2 && /找不到/.test(broken.stderr), { status: broken.status, err: broken.stderr });

fs.rmSync(tmp, { recursive: true, force: true });
console.log('');
console.log(`FIX-CODEMAP-LINES-TOOL pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);