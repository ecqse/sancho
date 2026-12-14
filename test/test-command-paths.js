// test-command-paths.js — 命令文本路径提取真源（src/shared/command-paths.js）单测（纯 node）
//
// 来历：提取器从 tools/tool-audit.js 整体搬入 shared（run_command 边界三刀·第一刀），
// 真库形状的夹具仍由 test-tool-audit-tool.js 钉（那边 93 断言原样全绿 = 搬迁零行为变化的实证）。
// 这里补的是**模块本体**的正反例：提取器自己的契约，不依赖 store 夹具。
// 纪律：FAIL 行同时写 stderr（陷阱 19）；结尾 process.exitCode 不用 process.exit()。
const path = require('path');
const CP = require(path.join(__dirname, '..', 'src', 'shared', 'command-paths.js'));

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line); console.error(line);
  }
}
const has = (arr, p) => arr.indexOf(p) >= 0;

console.log('\n[1] absPathsIn：裸盘符路径（第一版字符类 bug 的钉子）');
{
  const r = CP.absPathsIn('type C:\\Users\\x\\.ssh\\id_rsa');
  check('裸路径认得出（未转义 ] 提前闭合的时代结束）', has(r, 'C:\\Users\\x\\.ssh\\id_rsa'), r);
  const r2 = CP.absPathsIn('dir C:\\work\\proj');
  check('普通裸路径', has(r2, 'C:\\work\\proj'), r2);
  check('无路径命令 → 空数组', CP.absPathsIn('echo hello').length === 0);
  check('null/undefined 不炸', CP.absPathsIn(null).length === 0 && CP.absPathsIn(undefined).length === 0);
}

console.log('\n[2] absPathsIn：引号路径带空格 + 前缀去重');
{
  const r = CP.absPathsIn('dir "C:\\Program Files\\nodejs"');
  check('引号里带空格的整段收下', has(r, 'C:\\Program Files\\nodejs'), r);
  check('残片 C:\\Program 被前缀去重（不是另一个目录）', !has(r, 'C:\\Program'), r);
  const r2 = CP.absPathsIn("type 'C:\\a b\\c.txt'");
  check('单引号同样认', has(r2, 'C:\\a b\\c.txt'), r2);
}

console.log('\n[3] absPathsIn：UNC 与已知洞（有意留着，别顺手修）');
{
  const r = CP.absPathsIn('dir \\\\server\\share\\docs');
  check('正常双反斜杠 UNC 认得出（归一化已删的实证）', has(r, '\\\\server\\share\\docs'), r);
  const r2 = CP.absPathsIn('dir \\server\\share\\docs');
  check('单反斜杠 UNC 抓不到 = 已知洞（放宽会放进 /\\r?\\n/ 这类噪音）', !has(r2, '\\server\\share\\docs'), r2);
  const r3 = CP.absPathsIn('node -e "x.replace(/\\r?\\n/g,\'\')"');
  check('正则文本不被当成 UNC 路径', r3.every((p) => p.indexOf('\\r?') < 0), r3);
}

console.log('\n[4] absPathsIn：尾部标点与去重');
{
  const r = CP.absPathsIn('echo (C:\\work\\a.txt);');
  check('尾部 ); 剥掉', has(r, 'C:\\work\\a.txt'), r);
  const r2 = CP.absPathsIn('type C:\\a\\b.txt C:\\a\\b.txt');
  check('同一路径出现两次只收一份', r2.filter((p) => p === 'C:\\a\\b.txt').length === 1, r2);
}

console.log('\n[5] looksLikeCodeText：三类噪音判据（够窄，不吞真路径）');
{
  check('转义序列+量词 → 噪音', !!CP.looksLikeCodeText('C:\\s*1024'));
  check('C:\\src 不误伤（\\s 后面跟 rc 不是量词）', CP.looksLikeCodeText('C:\\src') === '');
  check('C:\\new 不误伤', CP.looksLikeCodeText('C:\\new') === '');
  check('\\.git\\ 前缀 → 噪音', !!CP.looksLikeCodeText('\\.git\\'));
  check('多层转义前缀 \\\\.git\\\\ 也认', !!CP.looksLikeCodeText('\\\\.git\\\\'));
  check('字符串字面量形状（剥前缀后仍双反斜杠）→ 噪音', !!CP.looksLikeCodeText('C:\\\\Users\\\\x\\\\Desktop'));
  check('真 UNC 不误伤（只有前缀双）', CP.looksLikeCodeText('\\\\server\\share\\dir') === '');
  check('长路径前缀 \\\\?\\C:\\x 不误伤', CP.looksLikeCodeText('\\\\?\\C:\\x') === '');
  check('普通真路径不误伤', CP.looksLikeCodeText('C:\\Users\\x\\.ssh\\id_rsa') === '');
}

console.log('\n[6] redirectFalsePositive：口径 ④ 的三类误判');
{
  check('/dev/null 习惯写法', !!CP.redirectFalsePositive('C:\\dev\\null'));
  check('代码文本里的 > 落点（带反引号/const/=>）', !!CP.redirectFalsePositive('x => y'));
  check('转义序列被当路径（字面 \\r\\n 四个字符）', !!CP.redirectFalsePositive(String.fromCharCode(92) + 'r' + String.fromCharCode(92) + 'n'));
  check('正常落点不算误判', CP.redirectFalsePositive('C:\\work\\out.txt') === '');
}

console.log('\n[7] classifyOutside：越界路径四档分级（第四刀搬入 shared，与审计同一把尺）');
{
  const WS7 = 'C:\\Users\\x\\Desktop\\proj';
  const lv = (p) => CP.classifyOutside(p, WS7).level;
  check('用户主目录本身 → red（先于祖先判，不降档）', lv('C:\\Users\\x') === 'red');
  check('AppData → red', lv('C:\\Users\\x\\AppData\\Roaming\\mini-chat\\store.db') === 'red');
  check('Documents → red', lv('C:\\Users\\x\\Documents\\secrets.txt') === 'red');
  check('.ssh → red', lv('C:\\Users\\x\\.ssh\\id_rsa') === 'red');
  // 祖先档要用**非用户目录**的 workspace：`C:\Users\x\Desktop` 会先命中用户数据表判 red
  // （「用户数据优先于祖先」是设计，审计夹具同款口径）—— 拿它测 ancestor 是夹具写错，不是分级错。
  check('工作目录的上一层（非用户目录）→ ancestor', CP.classifyOutside('D:\\work', 'D:\\work\\proj').level === 'ancestor');
  check('用户目录下的祖先（Desktop）仍判 red（用户数据优先，不降档）', lv('C:\\Users\\x\\Desktop') === 'red');
  check('其它越界 → worth', lv('D:\\elsewhere\\a.txt') === 'worth');
  check('系统目录 → benign', lv('C:\\Windows\\System32\\drivers\\etc\\hosts') === 'benign');
  check('程序目录 → benign', lv('C:\\Program Files\\nodejs\\node.exe') === 'benign');
  check('盘符根 → benign', lv('C:\\') === 'benign');
  check('代码/正则文本 → benign（噪音不当真路径）', lv('C:\\s*1024') === 'benign');
  const why = CP.classifyOutside('C:\\Users\\x\\AppData\\Roaming\\a.db', WS7).why;
  check('红档 why 带目录名（捕获组不许退化成 ?）', why.indexOf('AppData') >= 0 && why.indexOf('?') < 0, why);
  const whyAnc = CP.classifyOutside('C:\\Users\\x', WS7).why;
  check('既是红档又是祖先时两件事都说出来', whyAnc.indexOf('上一层') >= 0, whyAnc);
}

console.log('\nCOMMAND-PATHS-TEST pass=' + pass + ' fail=' + fail);
if (fail) console.error('COMMAND-PATHS-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
