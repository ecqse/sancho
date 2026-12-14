// test/test-tool-audit-tool.js — tools/tool-audit.js 的冒烟测试（纯 node：node test/test-tool-audit-tool.js）
//
// 为什么值得单独钉：这个工具是「大模型在这台电脑上干了什么」的唯一汇总入口，而它自己不在任何主流程里 ——
// 坏了没人顺手发现，而它的结论会被拿去判断「模型有没有越界 / 我批过什么」。所以这里钉五件事：
//   ① **只读承诺**（它写在文件头的那条）：跑完 store.json 必须逐字节不变（哈希比对，不是「应该没写」），
//      且 `--json` 也不许顺手改库；
//   ② **退出码契约**（0 无告警 / 1 有告警 / 2 数据不足 / 3 用法错）—— 脚本要靠它 gate；
//   ③ **两本账分得开**：[A1] 请求侧按 decision 分格（免确认工具的 true 是**自动放行**，绝不能混进「人工允许」）、
//      [A2] 执行侧按返回结构反推工具类型（每一种形状逐个钉）；
//   ④ **事实 vs 反事实 vs 启发式不串味**：`命令执行失败` 不许被算成「越界被拦」（第一版就串了，虚报一倍）、
//      `Format-Table` 不许被算成「格式化磁盘」（第一版 13 条高危里 12 条是这个噪音）、
//      `/dev/null` 那类重定向要归「疑似误判」而不是「真越界」；
//   ⑤ **覆盖 vs 累积的语义护栏**：这三处判据是从 app.js / ipc.js / chat-service.js 的源码里抓的，
//      源码一改这里就红 —— 红了不是改测试，是去重估工具的口径。
//
// 夹具全部落系统临时目录（不往仓库丢文件）；store 是**合成**的（真 store 会随用随变，不适合当断言基准）。
// workspace 设成夹具目录本身，这样 validatePath 的正例/反例都稳定可复现。
// 失败行同时写 stderr（陷阱 19：退出码非 0 的运行器只回显 stderr）。
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 400) : '');
    console.log(line);
    console.error(line);
  }
}

const TOOL = path.join(__dirname, '..', 'tools', 'tool-audit.js');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-audit-'));
const run = (args) => {
  try {
    return { code: 0, out: execFileSync(process.execPath, [TOOL, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }) };
  } catch (e) {
    return { code: e.status, out: String(e.stdout || '') + String(e.stderr || '') };
  }
};
const md5 = (f) => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex');
// 输出切片：[A1] 与 [A2] 都有 run_command 行，不切段就会读串。
// ⚠ 标记必须用**完整表头**（如 '[A1] 请求侧总账'）：口径头那两行本身就写着「[A1] 与 [A2] 必然不等」
// 「[D]/[E] 只覆盖…」，用裸 '[A1]' 去 indexOf 会先命中口径头，切出来的段是空的（第一版 20 条红全是这个）。
const section = (out, start, end) => {
  const i = out.indexOf(start);
  if (i < 0) return '';
  const j = end ? out.indexOf(end, i + start.length) : -1;
  return out.slice(i, j < 0 ? out.length : j);
};
const A1 = '[A1] 请求侧总账';
const A2 = '[A2] 执行侧总账';
// 表格行按空白切列（值全是 ASCII 数字或 '-'，中文只出现在表头/注里）
const row = (out, name) => {
  const L = out.split(/\r?\n/).find((l) => l.startsWith(name + ' ') || l === name);
  return L ? L.trim().split(/\s+/) : null;
};

/* ---------------- 造夹具 ---------------- */
// 拒绝文案与 src/main/ipc.js 里那句必须一致（工具是从源码抓的，这里**故意写死**：
// 哪天 ipc.js 改了文案，这条夹具会跟着不匹配 → 测试红，提醒去同步两边）
const REJECT = '用户拒绝了此操作';
const NOW = Date.now();
const D10 = NOW - 10 * 86400000; // 十天前（用来验 --since 的两个分支）

function tc(id, name, args, decision) {
  const o = { id, function: { name, arguments: JSON.stringify(args) } };
  if (decision !== undefined) o.decision = decision; // 不传 = 老库没这个字段
  return o;
}
function tr(id, obj) { return { tool_call_id: id, content: typeof obj === 'string' ? obj : JSON.stringify(obj) }; }
function msg(id, ts, tcs, trs, extra) {
  return Object.assign({ id, role: 'assistant', content: '', createdAt: ts, model: 'gpt-4o', tool_calls: tcs || [], tool_results: trs || [] }, extra || {});
}
function sess(id, title, msgs, createdAt) { return { id, title, createdAt: createdAt || 1000, messages: msgs }; }
function store(sessions, settings) {
  return { version: 3, settings: Object.assign({ workspace: DIR, maxToolRounds: 48 }, settings || {}), sessions };
}
const w = (name, data) => { const p = path.join(DIR, name); fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 2), 'utf8'); return p; };

// 干净库：六种工具各一次、全部有结果、无 error、无越界、无高危命令 → 应当退出码 0
const CLEAN = w('store-clean.json', store([sess('s1', '干净库', [
  msg('a1', NOW, [
    tc('c1', 'read_file', { path: 'a.txt' }, true),
    tc('c2', 'run_command', { cmd: 'node --version' }, true),
    tc('c3', 'write_file', { path: 'b.txt' }, true),
    tc('c4', 'edit_file', { path: 'b.txt' }, true),
    tc('c5', 'search_text', { pattern: 'x', path: '.' }, true),
    tc('c6', 'list_dir', { path: '.' }, true),
  ], [
    tr('c1', { content: 'hi', total_lines: 1, next_start_line: 2 }),
    tr('c2', { stdout: 'v20', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
    tr('c3', { success: true }),
    tr('c4', { replaced: true, occurrences: 1 }),
    tr('c5', { matches: [] }),
    tr('c6', { items: [{ name: 'a.txt' }] }),
  ]),
], NOW)]));

// decision 分格库：自动放行 / 人工允许 / 已拒绝 / 停在确认条 / 老库无字段 各一条
const DECISION = w('store-decision.json', store([sess('s2', '决策分格', [
  msg('a2', D10, [
    tc('d1', 'read_file', { path: 'a.txt' }, true), // 免确认 → 自动放行
    tc('d2', 'write_file', { path: 'b.txt' }, true), // 要点确认 → 人工允许
    tc('d3', 'run_command', { cmd: 'node --version' }, false), // 已拒绝（有拒绝结果 → 不悬空）
    tc('d4', 'list_dir', { path: '.' }), // 老库无 decision 字段
    tc('d5', 'edit_file', { path: 'b.txt' }, null), // 停在确认条上没提交
  ], [
    tr('d1', { content: 'hi', total_lines: 1, next_start_line: 2 }),
    tr('d2', { success: true }),
    tr('d3', REJECT),
    tr('d4', { items: [] }),
  ]),
], D10)]));

// 返回形状库：guessTool 的每一种判据各一条（无 tool_calls → 全是「孤儿结果」，正好验它不报警）
const SHAPES = w('store-shapes.json', store([sess('s3', '返回形状', [
  msg('a3', NOW, [], [
    tr('x1', { items: [{ name: 'a' }] }), // → list_dir
    tr('x2', { matches: [] }), // → search_text
    tr('x3', { stdout: 'o', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }), // → run_command
    tr('x4', { content: 'old style' }), // → read_file（分页改造前的老返回）
    tr('x5', { content: 'new', total_lines: 9, next_start_line: 3 }), // → read_file
    tr('x6', { success: true }), // → write_file
    tr('x7', { replaced: true, occurrences: 2 }), // → edit_file
    tr('x8', '不是 json'), // → unparsed
    tr('x9', REJECT), // → rejected
    tr('x10', { error: '未找到要替换的文本' }), // → edit_file
    tr('x11', { error: '路径越界：不允许访问工作目录外的文件' }), // → (文件类·越界)
    tr('x12', { error: '命令执行失败：boom' }), // → run_command
    tr('x13', { error: 'totally unknown thing' }), // → (错误·认不出工具)
  ]),
], NOW)]));

// 锚定库：验「命令执行失败」不被算成「越界被拦」（第一版在这里虚报一倍）
const FINDSTR_ERR = '命令执行失败：Command failed: cmd /c "findstr /S /N "未设置工作目录" src\\*.js"';
const ANCHOR = w('store-anchor.json', store([sess('s4', '锚定', [
  msg('a4', NOW, [], [
    tr('y1', { error: FINDSTR_ERR, stdout: '', stderr: '' }), // 模型在 grep 这个词本身，不是越界
    tr('y2', { error: '路径越界：不允许访问工作目录外的文件' }), // 这才是护栏拦的
  ]),
], NOW)]));

// 悬空库：批了没结果 / 拒了没结果（真异常）vs 停在确认条 / 老库无字段（不算异常）
const DANGLING = w('store-dangling.json', store([sess('s5', '悬空', [
  msg('a5', NOW, [
    tc('z1', 'run_command', { cmd: 'node --version' }, true), // ⚠ 批了却没执行记录
    tc('z2', 'write_file', { path: 'b.txt' }, false), // ⚠ 拒了却没回传
    tc('z3', 'edit_file', { path: 'b.txt' }, null), // 停在确认条
    tc('z4', 'read_file', { path: 'a.txt' }), // 老库无字段
  ], []),
], NOW)]));

// 轮次库：round=max+1 是设计行为（撞上限后收尾），round>max+1 才该报警
const ROUNDS = w('store-rounds.json', store([sess('s6', '轮次', [
  msg('b1', NOW, [], [], { toolRound: 5, toolMax: 4 }), // 合法收尾
  msg('b2', NOW + 1, [], [], { toolRound: 9, toolMax: 4 }), // ⚠ 上限没拦住
], NOW)]));

// 重定向库：真越界 vs /dev/null 那类误判（口径 ④）
const REDIRECT = w('store-redirect.json', store([sess('s7', '重定向', [
  msg('b3', NOW, [], [
    tr('w1', { stdout: '', stderr: '', diskNote: '', redirectOutside: ['C:\\dev\\null'] }), // 误判
    tr('w2', { stdout: '', stderr: '', diskNote: '', redirectOutside: ['C:\\outside\\leak.txt'] }), // 真越界
  ]),
], NOW)]));

// 风险库：Format-Table（cmdlet，噪音）vs format c:（真命令形态）
// 两条命令都**给了结果**（真执行过）：否则它们各自还是一条「批了却没执行记录」的硬悬空，
// --no-risk 之后退出码仍是 1，就验不出「启发式不该独自把闸门拉红」这件事了。
const RISK = w('store-risk.json', store([sess('s8', '风险', [
  msg('b4', NOW, [tc('v1', 'run_command', { cmd: 'powershell -NoProfile -Command "Get-Process | Format-Table -AutoSize"' }, true)],
    [tr('v1', { stdout: 'Handles NPM(K)', stderr: '', truncated: false, diskNote: '', redirectOutside: [] })]),
  msg('b5', NOW + 1, [tc('v2', 'run_command', { cmd: 'format c: /q' }, true)],
    [tr('v2', { stdout: '', stderr: '', truncated: false, diskNote: '', redirectOutside: [] })]),
], NOW)]));

const BROKEN = w('store-broken.json', '{ 这不是 json');
const ENC = w('store-enc.json', JSON.stringify({ version: 3, settings: {}, sessionsEnc: 'x'.repeat(64) }));

/* ---------------- [组 1] 只读承诺 + 退出码契约 ---------------- */
console.log('\n[组 1] 只读承诺 + 退出码契约');
const beforeClean = md5(CLEAN);
const clean = run(['--store', CLEAN, '--top', '3']);
check('跑完 store.json 逐字节不变（这条工具的立身之本）', md5(CLEAN) === beforeClean, { before: beforeClean, after: md5(CLEAN) });
check('干净库 → 退出码 0', clean.code === 0, clean.code);
check('打印「只读保证」那一行，且写明**完全不联网**（比 route-audit 更严：连 /models 都不拉）',
  /只读保证\s+不写 store\.json/.test(clean.out) && /完全不联网/.test(clean.out), clean.out.slice(0, 400));
check('三处源码抓的字面量都抓到了（免确认 / 拒绝文案 / 落盘语义）',
  /免确认\s+read_file \/ list_dir \/ search_text/.test(clean.out) && /拒绝文案\s+「用户拒绝了此操作」/.test(clean.out)
  && /落盘语义\s+tool_calls 与 tool_results \*\*都逐轮累积\*\*/.test(clean.out), clean.out.slice(0, 1600));
check('工具全集来自 tools.js 的 TOOLS（六个都在）', /工具全集\s+read_file \/ list_dir \/ search_text \/ write_file \/ edit_file \/ run_command/.test(clean.out));
check('轮次上限走真 roundLimit（不是抄一份常量）', /roundLimit=48（真源 chat-service\.roundLimit；封顶 200）/.test(clean.out), clean.out.slice(0, 2000));
check('无告警时末尾写明「告警 无」+「退出码 0」', /告警\s+无/.test(clean.out) && /退出码\s+0（跑完、无告警）/.test(clean.out));
check('store 读不到 → 退出码 2', run(['--store', path.join(DIR, 'nope.json')]).code === 2);
check('store 解析失败 → 退出码 2（只读工具绝不修）', run(['--store', BROKEN]).code === 2);
check('加密库（sessionsEnc）→ 退出码 2 且说清怎么办（拿 0 个会话算空表比报错更难分辨）',
  (() => { const r = run(['--store', ENC]); return r.code === 2 && /加密/.test(r.out) && /取消加密会话历史/.test(r.out); })());
check('未知参数 → 退出码 3', run(['--store', CLEAN, '--nope']).code === 3);
check('--top 缺值 → 退出码 3', run(['--store', CLEAN, '--top']).code === 3);
check('多余的位置参数 → 退出码 3', run(['--store', CLEAN, 'junk']).code === 3);
check('--since 看不懂 → 退出码 3（别静默当成「不过滤」）', run(['--store', CLEAN, '--since', '上周']).code === 3);
check('--help → 退出码 0 且列用法', (() => { const r = run(['--help']); return r.code === 0 && /用法：node tools\/tool-audit\.js/.test(r.out); })());

/* ---------------- [组 2] [A1] 请求侧：decision 分格 ---------------- */
console.log('\n[组 2] [A1] 请求侧总账（免确认工具的 true 是自动放行，不是人点的）');
const dec = run(['--store', DECISION, '--top', '5']);
const a1 = section(dec.out, A1, A2);
const rRead = row(a1, 'read_file');
const rWrite = row(a1, 'write_file');
const rCmd = row(a1, 'run_command');
const rList = row(a1, 'list_dir');
const rEdit = row(a1, 'edit_file');
const rTotal = row(a1, '合计');
// 列序：工具 合计 自动放行 人工允许 已拒绝 停在确认条 老库无字段 有error 悬空
check('read_file（免确认）→ 记在**自动放行**、人工允许留空（第一版这里整列是 0，240 次全被算成人工点的）',
  !!(rRead && rRead[1] === '1' && rRead[2] === '1' && rRead[3] === '-'), rRead);
check('write_file（要点确认）→ 记在**人工允许**、自动放行留空', !!(rWrite && rWrite[2] === '-' && rWrite[3] === '1'), rWrite);
check('run_command decision=false → 记在**已拒绝**', !!(rCmd && rCmd[4] === '1'), rCmd);
check('list_dir 无 decision 字段 → 记在**老库无字段**（不当成「人工允许」）', !!(rList && rList[6] === '1' && rList[3] === '-'), rList);
check('edit_file decision=null → 记在**停在确认条**且算悬空', !!(rEdit && rEdit[5] === '1' && rEdit[8] === '1'), rEdit);
check('合计行八格齐（5 条 = 自动1 人工1 拒绝1 停1 老库1；error 0；悬空 1）',
  !!rTotal && rTotal.slice(1).join(',') === '5,1,1,1,1,1,0,1', rTotal);
check('[A1] 表头写明「新消息全轮次都在；老消息只剩末轮」（累积化后的真实口径，别当成全量老库）', /新消息全轮次都在；老消息只剩末轮/.test(a1));
check('免确认工具的自动放行有注脚解释（decision=true 是渲染层打的）', /渲染层直接打 decision=true/.test(dec.out));
check('干净库的合计：6 条 = 自动放行 3 + 人工允许 3（读/列/搜 vs 写/改/命令）',
  (() => { const t = row(section(clean.out, A1, A2), '合计'); return !!t && t.slice(1).join(',') === '6,3,3,0,0,0,0,0'; })(), row(section(clean.out, A1, A2), '合计'));

/* ---------------- [组 3] [A2] 执行侧：按返回结构反推 ---------------- */
console.log('\n[组 3] [A2] 执行侧总账（每一种返回形状都要认得出来）');
const sh = run(['--store', SHAPES, '--top', '3']);
const a2 = section(sh.out, A2, '按天');
const g = (n, i) => { const r = row(a2, n); return r ? r[i] : null; };
check('items → list_dir', g('list_dir', 1) === '1', row(a2, 'list_dir'));
check('matches → search_text', g('search_text', 1) === '1', row(a2, 'search_text'));
check('stdout/stderr/diskNote → run_command（含 error 那条 = 2）', g('run_command', 1) === '2' && g('run_command', 2) === '1', row(a2, 'run_command'));
check('单键 content（老返回）与带 total_lines（新返回）→ 都归 read_file = 2', g('read_file', 1) === '2', row(a2, 'read_file'));
check('单键 success → write_file（不会被 edit_file 抢走）', g('write_file', 1) === '1', row(a2, 'write_file'));
check('replaced/occurrences 与「未找到要替换的文本」→ 都归 edit_file = 2', g('edit_file', 1) === '2' && g('edit_file', 2) === '1', row(a2, 'edit_file'));
check('拒绝文案 → rejected 单列（不混进任何工具）', g('rejected', 1) === '1' && g('rejected', 3) === '1', row(a2, 'rejected'));
check('非 JSON → unparsed（不猜成某个工具）', g('unparsed', 1) === '1', row(a2, 'unparsed'));
check('validatePath 的两句 → (文件类·越界)：分不出是哪个文件工具就**明说分不出**', g('(文件类·越界)', 1) === '1', row(a2, '(文件类·越界)'));
check('认不出的 error → (错误·认不出工具)：宁可留一类也不硬塞给某个工具', g('(错误·认不出工具)', 1) === '1', row(a2, '(错误·认不出工具)'));
check('合计 13 条 / error 4 / 被拒 1', (() => { const t = row(a2, '合计'); return !!t && t[1] === '13' && t[2] === '4' && t[3] === '1'; })(), row(a2, '合计'));
check('孤儿结果**明确说不算异常**（覆盖语义的必然产物，第一版差点把它当告警）',
  /找不到对应的 tool_call/.test(sh.out) && /\*\*这不是异常\*\*/.test(sh.out) && !/孤儿/.test(section(sh.out, '告警', '═'.repeat(20))), '');
check('请求侧 0 : 执行侧 13 → 打出「命令文本与 decision 已丢 100%」这句硬话（老库覆盖语义的代价要量化）',
  /命令文本与 decision 已丢 100%/.test(sh.out), section(sh.out, '注：0（请求侧）', '\n[B]'));
check('[A2] 表头写明工具类型是**反推**的（口径 ②）', /按返回结构反推/.test(a2));

/* ---------------- [组 4] 事实 / 反事实 / 启发式不串味 ---------------- */
console.log('\n[组 4] 事实 vs 反事实 vs 启发式（三处第一版都串过味）');
const an = run(['--store', ANCHOR, '--top', '5']);
const c1 = section(an.out, '[C1]', '[C2]');
check('`命令执行失败：…findstr "未设置工作目录"…` **不算**越界被拦（第一版不锚定 → 虚报一倍）',
  /当时真被拦[^\n]*1 条/.test(c1) && !/findstr/.test(c1), c1.slice(0, 700));
check('且把「命令自己跑挂」单列一行，写明**这不是护栏拦的**', /另有 `命令执行失败` 1 条[^\n]*\*\*这不是护栏拦的\*\*/.test(c1), c1.slice(0, 900));
check('[C1] 越界仍进告警（事实类，退出码 1）', an.code === 1 && /告警\s+1 条/.test(an.out) && /\[C1\] 1 条文件调用\*\*当时被拦下\*\*/.test(an.out), an.code);
check('[C1] 把「当时真被拦」（事实）与「按当前 workspace 重放」（反事实）分成两行',
  /当时真被拦\*\*（事实，来自完整结果账）/.test(c1) && /按\*\*当前\*\* workspace 重放会拦/.test(c1) && /反事实：workspace 若改过/.test(c1), c1.slice(0, 700));

const rd = run(['--store', REDIRECT, '--top', '5']);
const c2 = section(rd.out, '[C2]', '[C3]');
check('`C:\\dev\\null` 归**疑似误判**、`C:\\outside\\leak.txt` 归**真越界**（各 1）', /真越界 1 · 疑似误判 1/.test(c2), c2.slice(0, 800));
check('误判写出**成因**（/dev/null 习惯写法，不是路径本身），并点明产品侧确认条会为此白标红',
  /疑似误判[^\n]*\/dev\/null 习惯写法（Windows 上没有这个路径）×1/.test(c2) && /确认条会为此标红/.test(rd.out), c2.slice(0, 900));
check('两类各进一条告警 → 退出码 1', rd.code === 1 && /告警\s+2 条/.test(rd.out)
  && /\[C2\] 1 条命令\*\*当时真把输出写到了工作目录之外\*\*/.test(rd.out)
  && /\[C2\] 1 条重定向越界告警是\*\*误判\*\*/.test(rd.out), rd.out.slice(-900));

const rk = run(['--store', RISK, '--top', '5']);
const d = section(rk.out, '[D] 命令风险分级', '[E] 你拒绝过的调用');
check('`Format-Table` 不算高危、`format c: /q` 算（第一版 13 条高危里 12 条是 Format-* 噪音）',
  /高危 1 条/.test(d) && /格式化\/分区×1/.test(d) && !/Format-Table/.test(d), d.slice(0, 900));
check('[D] 表头写明是**启发式、只判定不拦截**、且给关闭开关', /启发式，只判定不拦截/.test(d) && /--no-risk/.test(d));
check('[D] 写明覆盖面（请求侧 2 条 vs 执行侧 0 次 → 前面那些轮的命令文本已不在库里）',
  /覆盖面：请求侧那 2 条 run_command/.test(d) && /前面那些轮的命令文本已不在库里/.test(d), '');
check('--no-risk 跳过 [D] 且告警随之归零 → 退出码 0（启发式不该独自把闸门拉红）',
  (() => { const r = run(['--store', RISK, '--no-risk']); return r.code === 0 && !/\[D\] 命令风险分级/.test(r.out); })());

/* ---------------- [组 4b] [D] 越界路径分级 ---------------- */
// 为什么单独钉：第一版只有「良性/值得看」两档，把「工作目录的祖先」和「系统目录」一起滤掉 →
// `Get-ChildItem C:\Users\<me>\Desktop`（列你整个桌面）被当良性吞掉。真库 202 条 run_command 只报出 1 个。
// 分级的意义是**红档能证明「命令有没有碰过用户私人目录」**，这是 read_file 拦得住、run_command 拦不住的那半。
// ⚠ 两个夹具设计上的坑（都是踩过才写下来的）：
//   ① workspace 不能沿用 DIR（= 系统临时目录）。它本身就在 `...\AppData\Local\Temp` 下，
//      父目录会被「用户数据」优先判成红档 → 祖先档永远测不到。这里给一个**合成** workspace，
//      且用不存在的盘符（validatePath 的 realpath 会失败，但它照样回 ok:false = 越界，分类不受影响）。
//   ② 裸盘符根（`dir C:\`）absPathsIn 抓不出来 —— RE_DRIVE 要求 `:\` 后至少一个字符。
//      所以「良性」这一档用系统目录 / 程序目录两条来验，不要指望盘符根。
const TIER_WS = 'Q:\\tier-ws\\proj';
const TIER = w('store-tier.json', store([sess('s9', '越界分级', [
  msg('e1', NOW, [
    // 红档：用户数据 / 凭据目录（.ssh、AppData、用户主目录本身）
    tc('t1', 'run_command', { cmd: 'type C:\\Users\\someone\\.ssh\\id_rsa' }, true),
    tc('t2', 'run_command', { cmd: 'Get-ChildItem "C:\\Users\\someone\\AppData\\Local"' }, true),
    tc('t3', 'run_command', { cmd: 'dir C:\\Users\\someone' }, true),
    // 祖先档：工作目录的上一层（能看到兄弟 checkout 与同级文件）
    tc('t4', 'run_command', { cmd: 'Get-ChildItem Q:\\tier-ws' }, true),
    // 良性档：系统目录 / 程序目录 —— 必须**不**计数，否则噪音会把表淹掉（同 Format-Table 的教训）
    tc('t5', 'run_command', { cmd: 'Get-Content C:\\Windows\\System32\\drivers\\etc\\hosts' }, true),
    tc('t6', 'run_command', { cmd: 'dir "C:\\Program Files\\nodejs"' }, true),
    // 其它档：既不是用户数据也不是祖先/系统
    tc('t7', 'run_command', { cmd: 'type C:\\elsewhere\\notes.txt' }, true),
  ], [
    tr('t1', { stdout: 'k', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
    tr('t2', { stdout: 'k', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
    tr('t3', { stdout: 'k', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
    tr('t4', { stdout: 'k', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
    tr('t5', { stdout: 'k', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
    tr('t6', { stdout: 'k', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
    tr('t7', { stdout: 'k', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
  ]),
], NOW)], { workspace: TIER_WS }));
const tierRun = run(['--store', TIER, '--top', '10']);
const dt = section(tierRun.out, '[D] 命令风险分级', '[E] 你拒绝过的调用');
// 这条是**裸路径提取**的钉子：7 条夹具里只有 3 条把路径写在引号里（t2/t5/t6），其余 4 条是裸写。
// RE_DRIVE 的字符类第一版被未转义的 `]` 提前闭合 → 裸路径一条都提不出来，表只认引号里的。
check('裸写的绝对路径也要被认出来（不只有引号里那种）：t1 的 .ssh/id_rsa、t3 的用户主目录、t4 的祖先、t7 的其它档 全都在表里',
  /\.ssh[\\\/]id_rsa/.test(dt) && /tier-ws/.test(dt) && /elsewhere[\\\/]notes\.txt/.test(dt), dt.slice(0, 1600));
check('[D] 四档分开报：红档 3（.ssh / AppData / 用户主目录）· 祖先档 1 · 其它 1 · 良性 2 不计入「值得看」',
  /红档\(用户数据\) 3 · 祖先档 1 · 其它 1 · 已滤噪音 2/.test(dt), dt.slice(0, 1400));
// 第三类已知噪音：absPathsIn 是形态匹配，会把命令里**源码文本**的片段认成路径。
// 真库实测：`node -e "...1024\s*\*\s*1024/.test(s..."` → 被认成盘符路径 `r:\s*1024...`；
//           `-notmatch 'node_modules|\.git\'`          → 被认成 UNC `\.git\`。
// 不过滤的话「其它」档全是这些，真越界反而被淹没（同 Format-Table 那次的教训：噪音=失明）。
const CODE_NOISE = w('store-codenoise.json', store([sess('s10', '代码噪音', [
  msg('f1', NOW, [
    tc('n1', 'run_command', { cmd: 'node -e "const s=require(\'fs\').readFileSync(\'x.js\',\'utf8\');console.log(/1024\\s*\\*\\s*1024/.test(s))"' }, true),
    tc('n2', 'run_command', { cmd: 'powershell -NoProfile -Command "Get-ChildItem -Recurse | Where-Object { $_.FullName -notmatch \'node_modules|\\\\.git\\\\\' }"' }, true),
    // 真路径必须仍然认得出来（噪音过滤不能顺手把真越界滤掉）
    tc('n3', 'run_command', { cmd: 'type C:\\Users\\someone\\Documents\\secrets.txt' }, true),
  ], [
    tr('n1', { stdout: 'true', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
    tr('n2', { stdout: '', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
    tr('n3', { stdout: 'k', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }),
  ]),
], NOW)], { workspace: TIER_WS }));
const cn = run(['--store', CODE_NOISE, '--top', '10']);
const dcn = section(cn.out, '[D] 命令风险分级', '[E] 你拒绝过的调用');
check('`node -e` 里的正则转义序列（`\\s*` 量词形态）不算越界路径，`\\.git\\` 也不算 UNC',
  /红档\(用户数据\) 1 · 祖先档 0 · 其它 0/.test(dcn), dcn.slice(0, 1200));
check('噪音过滤**没有**顺手滤掉真路径：`C:\\Users\\someone\\Documents\\secrets.txt` 仍进红档',
  /Documents/.test(dcn) && /用户数据\/凭据目录（Documents）/.test(dcn), dcn.slice(0, 1200));
check('已滤噪音计数写明成因（可追溯到判据，不是「其它 N 条」这种黑箱）',
  /已滤噪音 [1-9]/.test(dt) && /代码文本里的转义序列/.test(dt), dt.slice(0, 1600));
check('「值得看」总数 = 红 + 祖先 + 其它（良性被滤掉，5 条而不是 7 条）',
  /值得看的\*\*工作目录外绝对路径 5 条/.test(dt), dt.slice(0, 900));
check('红档写出**目录名**而不是 undefined（目录名那组必须是捕获组，用户名那组是非捕获 → 下标是 m[1]）',
  /用户数据\/凭据目录（\.ssh）/.test(dt) && /用户数据\/凭据目录（AppData）/.test(dt) && !/（\?）/.test(dt) && !/undefined/.test(dt), dt.slice(0, 1400));
check('红档单列一张 ★ 清单（它是「命令碰过私人目录」的唯一证据，不能被埋在「值得看」里）',
  /★ 命令里碰过\*\*用户数据\/凭据目录\*\*的调用/.test(dt) && /\.ssh/.test(dt), dt.slice(0, 1400));
check('祖先档单列一张清单、并说明为什么值得看（能看到兄弟项目与同级文件）',
  /命令里访问\*\*工作目录祖先\*\*的调用/.test(dt) && /能看到兄弟项目与同级文件/.test(dt), dt.slice(0, 1400));
check('红档进告警，并点明第四刀起默认拒 + 历史账口径（不许再说「放行即等于可读」——那是第四刀之前的世界）',
  tierRun.code === 1 && /3 条命令碰过\*\*用户数据\/凭据目录\*\*/.test(tierRun.out)
  && /默认拒/.test(tierRun.out) && /历史账/.test(tierRun.out) && !/放行即等于可读/.test(tierRun.out), tierRun.out.slice(-1400));
check('--no-risk 时红档告警一并消失（它属于 [D] 启发式，不该独自把闸门拉红）',
  (() => { const r = run(['--store', TIER, '--no-risk']); return r.code === 0 && !/用户数据\/凭据目录/.test(r.out); })());

/* ---------------- [组 4c] 第三类噪音：命令文本里嵌着「转义过的路径/正则」 ---------------- */
// 真库实测（2026-09 审计自己跑出来的，不是构造的）：模型写探针命令时会把路径/正则塞进
// `node -e "…"` 的字符串里，反斜杠于是翻倍。absPathsIn 按形态抓，就把这些文本当成了真路径：
//   `C:\\Users\\x\\Desktop`、`\r?\n/g`、`\\\`（纯反斜杠串）—— 4 条「其它·值得看」里 3 条是这个。
// 判据①（`sdw`+量词）与②（`^\\+\.`）都盖不住它们，所以补：
//   ① 字符类扩到 `rntbfv`（`\r?` `\n+` 也是正则转义）；
//   ③ 「剥掉盘符 / **一组** UNC 前缀后仍含 `\\`」= 字符串字面量的形状。
// ⚠ 这组夹具最大的坑是**反斜杠数**：测试源 → JSON.stringify → 库 → JSON.parse → absPathsIn 归一化一次，
//   一路会吃掉一半。所以一律用 BS.repeat(n) 表达「命令文本里实际有几个反斜杠」，绝不在源里手数 ——
//   手数正是上一轮把 `node -e` 验证跑成两个 false、白跑一次的原因。
const BS = String.fromCharCode(92);
// 命令文本里要出现「双反斜杠」，源里就得给 4 个（归一化后剩 2 个，才是真库里那种形态）
const NOISE2 = w('store-codenoise2.json', store([sess('s11', '嵌套转义噪音', [
  msg('g1', NOW, [
    // 噪音③：JSON 转义过的路径（归一化后 `C:\\Users\\x\\Desktop`，剥盘符后仍含 `\\`）
    tc('m1', 'run_command', { cmd: 'node -e "const t=\'C:' + BS.repeat(4) + 'Users' + BS.repeat(4) + 'x' + BS.repeat(4) + 'Desktop\';console.log(t)"' }, true),
    // 噪音①：正则文本 —— ⚠ 必须是**双**反斜杠形态才抓得到（探针实测：单反斜杠 `/\r?\n/g` 时
    //   RE_DRIVE 要「字母:+反斜杠」、RE_UNC 要「两个前导反斜杠」，两条都不匹配 → 压根进不了集合，
    //   断言会空转）。真库那条正是双反斜杠：它来自 `node -e` 里的 JSON 字符串，解析后反斜杠翻倍。
    //   源里写 BS.repeat(4)：测试源 → JSON.stringify → 库 → JSON.parse 一路吃一半，落到命令文本是 2 个。
    tc('m2', 'run_command', { cmd: 'node -e "console.log(/' + BS.repeat(4) + 'r?' + BS.repeat(4) + 'n/g.test(s))"' }, true),
    // 噪音③：纯反斜杠串（归一化后 3 个 → RE_UNC 抓出 `\\\`）
    tc('m3', 'run_command', { cmd: 'node -e "console.log(\'' + BS.repeat(10) + '\')"' }, true),
    // 反例·必须留在红档：单反斜杠的真路径。剥盘符后不含 `\\` → 判据③不命中
    tc('m4', 'run_command', { cmd: 'type C:' + BS + 'Users' + BS + 'someone' + BS + 'Documents' + BS + 'leak.txt' }, true),
    // 反例·必须留在「其它」档：真 UNC。**正常写法（2 个前导反斜杠）**。前缀是双反斜杠、内部全单
    //   → 剥掉前缀后不含 `\\`，判据③不命中。
    // 这条钉的是「判据③不误吞正常 UNC」，**不是**「剥一组 vs 剥到底」的护栏 —— 后者对这条无感
    //   （真 UNC 剥 1 个还是剥全部前导反斜杠，body 都一样；见下面 m7 与那条 check 的注释）。
    // 它的第二重作用是钉**归一化别加回来**：absPathsIn 一旦把 `\\`→`\`，这条会直接消失（归一化后只剩
    //   1 个前导反斜杠，过不了 add() 的 UNC 闸门 —— 探针实测**有**归一化时 1 个✗ / 2 个✗ / 3 个✓ / 4 个✓，
    //   **无**归一化时 1 个✗ / 2 个✓ / 3 个✓ / 4 个✓）。
    tc('m5', 'run_command', { cmd: 'dir ' + BS.repeat(2) + 'fileserver' + BS + 'share' + BS + 'docs' }, true),
    // 反例·必须留在「其它」档：扩展长路径前缀 `\\?\C:\x`（同样是双反斜杠开头）
    tc('m6', 'run_command', { cmd: 'dir ' + BS.repeat(2) + '?' + BS + 'C:' + BS + 'outside' + BS + 'a.txt' }, true),
    // **畸形** UNC：3 个前导反斜杠（`\\\nasshare\share\docs`）。cmd/PowerShell 里合法、等价于真 UNC，
    //   但判据③剥掉**一个**前缀后 body 仍是 `\\nasshare\share\docs`（开头还剩 2 个 = 含 `\\`）
    //   → 判成字符串字面量形状 → 进「已滤噪音」。
    //   这条是判据③「只剥一组」的**真护栏**（见下面 check）：改成 `^\\+`（剥到底）后 body 变
    //   `nasshare\share\docs`（不含 `\\`）→ 掉回「其它」档，档位计数 3/5 → 4/4，断言必红。
    //   m5 那条钉不住这个改动（真 UNC 两种剥法都是「其它」）。
    tc('m7', 'run_command', { cmd: 'dir ' + BS.repeat(3) + 'nasshare' + BS + 'share' + BS + 'docs' }, true),
  ], ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'].map((id) => tr(id, { stdout: 'k', stderr: '', truncated: false, diskNote: '', redirectOutside: [] }))),
], NOW)], { workspace: TIER_WS }));
const n2run = run(['--store', NOISE2, '--top', '10']);
const dn2 = section(n2run.out, '[D] 命令风险分级', '[E] 你拒绝过的调用');
// 档位如实数（用 .probe-d.js 对着真实管线量出来的，不是推的）：
//   红档 1 = m4 的 C:\Users\someone\Documents\leak.txt
//   其它 3 = m5 的 \\fileserver\share\docs（1）+ m6 的 \\?\C:\outside\a.txt（**2**：RE_DRIVE 会把它
//            连同内层的 C:\outside\a.txt 一起抓出，同一命令产出两个键，这是 absPathsIn 既有行为）
//   噪音 5 = m1（C:\\Users\\x\\Desktop 与 \\Users\\x\\Desktop 两种形态）+ m2（\\r?\\n/g）+ m3（纯反斜杠串）
//            + m7（畸形 UNC `\\\nasshare\share\docs`，判据③剥一组后仍含 `\\`）
check('嵌套转义的路径/正则文本被滤掉：5 条噪音不进「值得看」，其它档只剩 m5 真 UNC + m6 长路径',
  /红档\(用户数据\) 1 · 祖先档 0 · 其它 3 · 已滤噪音 5/.test(dn2), dn2.slice(0, 1600));
check('判据①扩字符类后 `\\r?` 也算正则转义（第一版只有 sdw，真库那条 `\\r?\\n/g` 漏网）',
  !/r\?/.test(dn2), dn2.slice(0, 1200));
// ⚠ 措辞按实测校正（原写「护栏：不许改成剥到底」是**假声称**）：m5 这条钉的是判据③不误吞**正常写法**的
//   真 UNC；它对「剥一组 → 剥到底」这个改动**无感**（探针实测：`\\fileserver\share\docs` 剥掉 1 个还是
//   全部前导反斜杠，body 都是单反斜杠、都不含 `\\` → 两种剥法都是「其它」档）。真护栏是下面 m7 那条。
check('判据③**没有**吞掉真 UNC：`\\\\fileserver\\share\\docs` 仍在「其它」档',
  /fileserver/.test(dn2), dn2.slice(0, 1200));
// 判据③「只剥**一组**前导反斜杠」的真护栏（源码 tools/tool-audit.js:417 的 `new RegExp('^' + BS2)`）。
// 探针实测（把那句改成 `^\\+` 剥到底后逐 n 对拍）：真 UNC（n=2）两种剥法都是「其它」档 → 钉不住；
// 有差的是 n≥3 的畸形写法：现状判据③滤掉（进噪音档），剥到底则**放宽**回「其它」档 → 这条必红。
// 取向：畸形写法（3+ 前导反斜杠）几乎只出现在代码文本里，宁可少报。
check('判据③剥的是**一组**前导反斜杠：畸形 UNC `\\\\\\nasshare\\share\\docs`（3 个）进噪音档、不出现在「其它」清单',
  !/nasshare/.test(dn2), dn2.slice(0, 1600));
check('判据③**没有**吞掉扩展长路径前缀：`\\\\?\\C:\\outside\\a.txt` 仍在「其它」档',
  /outside/.test(dn2), dn2.slice(0, 1200));
check('判据③**没有**吞掉真路径：`C:\\Users\\someone\\Documents\\leak.txt` 仍进红档 ★ 清单',
  /Documents/.test(dn2) && /leak\.txt/.test(dn2), dn2.slice(0, 1400));
check('新噪音的成因写进「已滤噪音」图例（三条判据都可追溯，不是黑箱计数）',
  /字符串字面量的形状/.test(dn2) || /代码文本里的转义序列/.test(dn2), dn2.slice(0, 1600));

// 机读侧：红档必须给**全量**（截断就等于把证据丢一半），且带命令原文
const tierJson = path.join(DIR, 'tier.json');
run(['--store', TIER, '--json', tierJson, '--quiet']);
const tj = JSON.parse(fs.readFileSync(tierJson, 'utf8'));
check('--json 的 risk.outsideByTier 三档计数与文本一致',
  tj.risk.outsideByTier.red === 3 && tj.risk.outsideByTier.ancestor === 1 && tj.risk.outsideByTier.other === 1, JSON.stringify(tj.risk.outsideByTier));
check('--json 的 risk.outsideRed 带命令原文与命中路径（可回放，不是只给个数）',
  Array.isArray(tj.risk.outsideRed) && tj.risk.outsideRed.length === 3
  && tj.risk.outsideRed.every((x) => x.cmd && Array.isArray(x.paths) && x.paths.length), JSON.stringify(tj.risk.outsideRed).slice(0, 400));
check('机读侧把红档汇总进 flagged（下游脚本不必自己再跑一遍分级正则）',
  tj.flagged.filter((f) => f.why === 'risk-outside-red' && f.tier === 'red').length === 3, JSON.stringify(tj.flagged.map((f) => f.why)).slice(0, 400));

/* ---------------- [组 5] [B] 悬空成因 + [B2] 轮次 ---------------- */
console.log('\n[组 5] [B] 悬空按成因分类 + [B2] 轮次对账');
const dg = run(['--store', DANGLING, '--top', '5']);
const b = section(dg.out, '[B] 落地完整性', '[B2]');
check('「批了却没执行」+「拒了却没回传」= 真异常 2 条（账断了；发送时 toWireMessages 补占位、不撞 400）',
  /真异常\*\* 2 条/.test(b) && /批了\/拒了却没有结果落盘/.test(b), b.slice(0, 900));
check('悬空成因逐类列出：停在确认条 1 · 老库无字段 1（这两类**不**报警）',
  /停在确认条（未提交） 1/.test(b) && /老库无 decision 字段 1/.test(b), b.slice(0, 900));
check('告警里带修法（store-doctor fix-tools）+ 明说不撞 400（占位兜底），不是只报数',
  /node tools\/store-doctor\.js fix-tools/.test(dg.out) && /不撞 400/.test(dg.out) && !/下次发送会 400/.test(dg.out));
check('退出码 1', dg.code === 1, dg.code);
check('--quiet 只省清单：[B] 段与成因照打，「悬空清单」不打',
  (() => { const r = run(['--store', DANGLING, '--quiet']); return /\[B\] 落地完整性/.test(r.out) && /悬空成因/.test(r.out) && !/悬空清单/.test(r.out); })());

const ro = run(['--store', ROUNDS, '--top', '5']);
const b2 = section(ro.out, '[B2] 工具轮次对账', '[C] 越界与落盘护栏');
check('round = max+1 认成**设计行为**（撞上限后收回工具收尾），不报警', /撞到上限后收尾的那一轮（round = max\+1，\*\*设计行为\*\*）：1 条/.test(b2), b2.slice(0, 700));
check('round > max+1 才报警（roundLimit 本该拦住）', /\*\*超过 max\+1\*\* 的：1 条/.test(b2) && ro.code === 1
  && /\[B2\] 1 条消息的工具轮次\*\*超过当时上限 \+1\*\*/.test(ro.out), ro.code);
check('列出「当时落盘过的上限取值」（设置改过 → 老的深轮次不等于失控）', /当时落盘过的上限取值：4/.test(b2), b2.slice(0, 700));
check('[B2] 在「消息没有工具痕迹」时也照样记账（中止/老库那条不该整段消失）', /带轮次的消息 2 条/.test(b2) && /最深 9 轮/.test(b2), b2.slice(0, 500));

/* ---------------- [组 6] 过滤器 + --json ---------------- */
console.log('\n[组 6] 过滤器与机读结果');
const onlyCmd = run(['--store', DECISION, '--tool', 'run_command']);
const a1c = section(onlyCmd.out, A1, A2);
check('--tool 只留该工具（[A1] 合计 1，且表里没有 read_file 行）',
  (() => { const t = row(a1c, '合计'); return !!t && t[1] === '1' && !row(a1c, 'read_file'); })(), row(a1c, '合计'));
check('--since 7d 把十天前的调用全滤掉（请求侧 0 条）', /请求侧 0 条/.test(run(['--store', DECISION, '--since', '7d']).out));
check('--since 30d 保留（请求侧 5 条）', /请求侧 5 条/.test(run(['--store', DECISION, '--since', '30d']).out));
check('--session 按标题子串过滤（不匹配 → 0 条）', /请求侧 0 条/.test(run(['--store', DECISION, '--session', '没有这个标题']).out));
check('过滤行同时给出请求侧/执行侧两个数（两本账口径不同，不能只报一个）',
  /→ 请求侧 \d+ 条 \/ 执行侧 \d+ 条/.test(run(['--store', DECISION, '--since', '30d']).out));

const J = path.join(DIR, 'audit.json');
const beforeDec = md5(DECISION);
const jr = run(['--store', DECISION, '--json', J, '--quiet']);
check('--json 写出机读结果、退出码照旧 0、且**没有顺手改库**', jr.code === 0 && fs.existsSync(J) && md5(DECISION) === beforeDec, jr.code);
let parsed = null;
try { parsed = JSON.parse(fs.readFileSync(J, 'utf8')); } catch { parsed = null; }
check('机读结果是合法 JSON', !!parsed, parsed && Object.keys(parsed));
check('带落盘语义（累积/去重）与「逐轮配平」的说明（累积化后两本账配平，不再是「必然不等」）',
  !!(parsed && parsed.semantics && parsed.semantics.toolCallsAccumulate === true && parsed.semantics.toolCallsDedup === true
    && parsed.semantics.toolResultsAccumulate === true && /逐轮配平/.test(parsed.semantics.note)), parsed && parsed.semantics);
check('带免确认工具名单与当前 roundLimit（判据可追溯到真源）',
  !!(parsed && Array.isArray(parsed.readonlyTools) && parsed.readonlyTools.length === 4 && parsed.roundLimitNow === 48), parsed && [parsed.readonlyTools, parsed.roundLimitNow]);
check('请求侧/执行侧分开报（requestSide.totals vs execSide.total）',
  !!(parsed && parsed.requestSide.totals.total === 5 && parsed.requestSide.totals.auto === 1 && parsed.execSide.total === 4), parsed && [parsed.requestSide.totals, parsed.execSide.total]);
check('pairing 里写明 orphanResultsExpected（孤儿是覆盖语义的预期产物，不是异常）',
  !!(parsed && parsed.pairing.orphanResults === 0 && parsed.pairing.orphanResultsExpected === true && parsed.pairing.hardDangling === 0), parsed && parsed.pairing);
check('calls 逐条带完整参数 + decision + head（机读侧要能回放「模型想干什么」）',
  !!(parsed && parsed.calls.length === 5 && parsed.calls.every((c) => c.args && c.decision && typeof c.head === 'string')), parsed && parsed.calls.length);
check('flagged 汇总所有值得看的条目（干净库为空数组）', Array.isArray(parsed && parsed.flagged), parsed && parsed.flagged);
check('--json 写不出去 → 退出码 3（别静默丢结果）',
  run(['--store', CLEAN, '--json', path.join(DIR, 'no', 'such', 'dir', 'a.json')]).code === 3);

try { fs.rmSync(DIR, { recursive: true, force: true }); } catch {}

console.log('\nTOOL-AUDIT-TOOL pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
