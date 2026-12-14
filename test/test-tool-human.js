// test-tool-human.js — 工具操作「说人话」翻译层（src/renderer/tool-human.js）的单测
// （纯 node：node test/test-tool-human.js）
//
// 钉的全是「翻错比不翻更糟」的语义（确认条是安全闸门，翻译是导读）：
//   · 八种工具各有动作词 + 整句人话（动作 + 哪个文件夹里的哪个文件）；
//   · 路径不猜：落在工作目录/资料目录里才说「…里的 X」，外面原样给全路径；
//     相对路径按工作目录讲（tools.js 真源就是这么解析的）；
//   · 写文件必须把「同名会被整个覆盖」说出来（那是用户最该知道的那半句）；
//   · 命令不逐字翻译，只说清在哪跑 + 命令原文照给；
//   · 参数解析失败/不认识的工具 → 回落原文，不硬翻、不抛；
//   · 卡片头种类短语与逐条描述同一张嘴（kindLabel）。
const path = require('path');
const H = require(path.join(__dirname, '..', 'src', 'renderer', 'tool-human.js'));

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line); // 红行同时写 stderr（陷阱 19）
  }
}

const WS = 'C:\\Users\\me\\Desktop\\工作';
const MAT = 'D:\\资料库';
const opts = { workspace: WS, materialsDir: MAT };
const tc = (name, args) => ({ function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
const say = (name, args, o) => H.describe(tc(name, args), o || opts).text;

console.log('\n[1] 动作词');
check('read_file → 读文件', H.actionOf('read_file') === '读文件');
check('list_dir → 看文件夹', H.actionOf('list_dir') === '看文件夹');
check('search_text → 搜内容', H.actionOf('search_text') === '搜内容');
check('write_file → 写文件', H.actionOf('write_file') === '写文件');
check('edit_file → 改文件', H.actionOf('edit_file') === '改文件');
check('run_command → 执行命令', H.actionOf('run_command') === '执行命令');
check('check_syntax → 验语法', H.actionOf('check_syntax') === '验语法');
check('run_tests → 跑测试', H.actionOf('run_tests') === '跑测试');
check('不认识的工具不装懂（原样给名字）', H.actionOf('frobnicate') === 'frobnicate');

console.log('\n[2] 读文件：位置 + 行范围');
{
  const t = say('read_file', { path: WS + '\\报告\\总结.docx' });
  check('工作目录里的文件 → 说相对位置 + 文件名', t.includes('工作目录里的') && t.includes('报告/总结.docx'), t);
  check('…不把整条 C:\\ 长路径糊在人话里', !t.includes('C:'), t);
  const t2 = say('read_file', { path: MAT + '\\笔记.md', start_line: 10, max_lines: 50 });
  check('资料目录单独点名', t2.includes('资料目录里的') && t2.includes('笔记.md'), t2);
  check('行范围说成人话', t2.includes('第 10 行') && t2.includes('50 行'), t2);
  const t3 = say('read_file', { path: 'E:\\别处\\x.txt' });
  check('两个根之外的路径 → 原样全路径（不猜位置）', t3.includes('E:/别处/x.txt'), t3);
  const t4 = say('read_file', { path: '子目录/a.txt' });
  check('相对路径按工作目录讲', t4.includes('工作目录里的') && t4.includes('子目录/a.txt'), t4);
  const t5 = say('read_file', { path: WS + '\\a.txt' }, {});
  check('没喂工作目录 → 全路径兜底（不许瞎说「工作目录里的」）', t5.includes('C:') && !t5.includes('工作目录里的'), t5);
}

console.log('\n[3] 看文件夹 / 搜内容');
{
  const t = say('list_dir', { path: WS });
  check('看文件夹 → 说清看哪里、看什么', t.includes('工作目录') && t.includes('哪些文件'), t);
  const t2 = say('search_text', { path: WS + '\\src', pattern: 'scrollTop' });
  check('搜内容 → 地点 + 找什么字', t2.includes('工作目录里的') && t2.includes('src') && t2.includes('scrollTop'), t2);
}

console.log('\n[4] 写文件 / 改文件：后果必须说出来');
{
  const t = say('write_file', { path: WS + '\\out.txt', content: '你好世界' });
  check('写文件 → 地点 + 文件名', t.includes('工作目录里的') && t.includes('out.txt'), t);
  check('…「同名会被整个覆盖」必须说（用户最该知道的半句）', t.includes('覆盖'), t);
  check('…规模给个量级（约 N 字）', t.includes('4 字'), t);
  const t2 = say('edit_file', { path: WS + '\\a.js', old_string: 'foo()', new_string: 'bar()' });
  check('改文件 → 把什么换成什么', t2.includes('foo()') && t2.includes('bar()') && t2.includes('a.js'), t2);
}

console.log('\n[5] 执行命令：不逐字翻译，地点 + 原文照给');
{
  const t = say('run_command', { cmd: 'node build.js --out dist' });
  check('说清在工作目录里跑', t.includes('工作目录'), t);
  check('命令原文照给（不替模型解释脚本）', t.includes('node build.js --out dist'), t);
  const t2 = say('run_command', { cmd: 'dir' }, {});
  check('没设工作目录 → 明说点允许也会被拒（执行侧硬拒，不再说「在启动目录里跑」）', t2.includes('拒绝执行') && !t2.includes('启动目录'), t2);
}

console.log('\n[5½] 验语法 / 跑测试（参数化工具族，安全批次第 3 步）');
{
  const t = say('check_syntax', { files: [WS + '\\src\\a.js', WS + '\\src\\b.js'] });
  check('验语法 → 说清只解析不运行 + 哪几个文件', t.includes('只解析不运行') && t.includes('a.js') && t.includes('b.js'), t);
  const t2 = say('check_syntax', { files: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'] });
  check('批量超过 3 个 → 报总数（不许只说前几个让人以为就这些）', t2.includes('5 个文件'), t2);
  const t3 = say('check_syntax', { files: [] });
  check('空列表不抛、说清没给文件', t3.includes('没给文件'), t3);
  const t4 = say('run_tests', {});
  check('跑测试 → 默认单测、点名入口', t4.includes('单元测试') && t4.includes('run-tests.js'), t4);
  const t5 = say('run_tests', { filter: 'doctype' });
  check('filter 说成人话（只跑名字含…）', t5.includes('doctype'), t5);
  const t6 = say('run_tests', { e2e: true });
  check('e2e → 说清是全链路、耗时数分钟', t6.includes('e2e') && t6.includes('数分钟'), t6);
}

console.log('\n[5¾] git（安全批次批②）：按 op 说人话，查/提交风险分开说');
{
  const t = say('git', { op: 'status' });
  check('status → 说清只读不改东西', t.includes('git') && t.includes('只读'), t);
  const t2 = say('git', { op: 'commit', message: '修复登录 bug' });
  check('commit → 说清提交到本地、不发网上 + 提交说明', t2.includes('提交') && t2.includes('不会发到网上') && t2.includes('修复登录 bug'), t2);
  const t3 = say('git', { op: 'add', paths: [WS + '\\src\\a.js'] });
  check('add → 说清是暂存还没提交 + 哪个文件', t3.includes('暂存') && t3.includes('还没提交') && t3.includes('a.js'), t3);
  const t4 = say('git', { op: 'add' });
  check('add 无 paths → 说清只收已跟踪改动（不含新文件）', t4.includes('已跟踪') && t4.includes('不含新文件'), t4);
  const t5 = say('git', { op: 'diff', staged: true });
  check('diff staged → 说的是已暂存', t5.includes('已暂存'), t5);
  const t6 = say('git', { op: 'log', n: 20 });
  check('log → 条数照给', t6.includes('20 条'), t6);
  const t7 = say('git', { op: 'push' });
  check('不认识的 op 不装懂（说清执行侧会拒）', t7.includes('push') && t7.includes('拒绝'), t7);
  check('git 动作词', H.actionOf('git') === 'Git');
}

console.log('\n[5⅞] run_script（安全批次批③）：说清跑什么语言的脚本，原文不逐字翻译');
{
  const t = say('run_script', { lang: 'node', code: 'console.log(1+1)' });
  check('说清语言 + 在哪跑', t.includes('node') && t.includes('工作目录'), t);
  check('规模给量级（约 N 字）+ 原文可核对的提示', t.includes('字') && t.includes('核对'), t);
  check('不逐字翻译脚本（同 run_command 取向：原文在参数行，人话只导读）', !t.includes('console.log'), t);
  const t2 = say('run_script', { lang: 'python', code: 'print(1)', args: ['输入.csv', '输出.csv'] });
  check('args 照给（字面实参是脚本行为的一部分）', t2.includes('python') && t2.includes('输入.csv'), t2);
  const t3 = say('run_script', { code: 'x' }, {});
  check('没设工作目录 → 明说点允许也会被拒（与 run_command 同一条纪律）', t3.includes('拒绝执行') && !t3.includes('启动目录'), t3);
  const t4 = say('run_script', { code: 'x' });
  check('lang 缺失不装懂（说未知语言，不默认当 node）', t4.includes('未知语言'), t4);
  check('run_script 动作词', H.actionOf('run_script') === '跑脚本');
}

console.log('\n[6] 兜底：解析失败 / 未知工具 / 空参数');
{
  const t = say('read_file', '{这不是JSON');
  check('参数没读懂 → 回落原文，不硬翻不抛', t.includes('读文件') && t.includes('这不是JSON'), t);
  const t2 = say('frobnicate', { x: 1 });
  check('未知工具 → 名字原样 + 参数键值（不装懂）', t2.includes('frobnicate') && t2.includes('x=1'), t2);
  const d = H.describe(tc('read_file', {}), opts);
  check('空参数不抛（path 缺失 → 根目录说法）', typeof d.text === 'string' && d.text.length > 0, d);
  check('describe 返回动作词（卡片头/进度条共用）', H.describe(tc('write_file', { path: 'a', content: '' }), opts).action === '写文件');
}

console.log('\n[7] 种类短语与逐条描述同一张嘴');
check('kindLabel 单次', H.kindLabel('read_file', 1) === '读文件');
check('kindLabel 多次', H.kindLabel('read_file', 2) === '读文件 ×2');
check('kindLabel 未知工具回落名字', H.kindLabel('frobnicate', 3) === 'frobnicate ×3');

console.log('\n[8] 路径大小写 / 分隔符归一（Windows 不分大小写）');
{
  const t = say('read_file', { path: 'c:\\users\\me\\desktop\\工作\\a.txt' });
  check('大小写不同的同一路径仍认得是工作目录里的', t.includes('工作目录里的') && t.includes('a.txt'), t);
  const t2 = say('read_file', { path: WS + '/' });
  check('尾斜杠归一（根目录本身）', t2.includes('工作目录'), t2);
}

console.log('\nTOOL-HUMAN-TEST pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
