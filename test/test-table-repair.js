// test/test-table-repair.js — 渲染前表格修复层（src/renderer/table-repair.js）
//
// 为什么要有这个测试（2026-10-20）：用户反馈「同一个表格 prompt，千问那边总是塌」。
// 查下来真正的放大器在客户端：marked 只对分隔行严格，其余静默降级成 <p>| … |<br>。
// 所以修复层的验收标准不是「函数返回了什么字符串」，而是**修完之后 marked 真的出 <table>**。
// 这里全部用本仓那份 marked（15.x）+ 与 app.js:311 逐字相同的选项，不另找库。
const assert = require('assert');
const path = require('path');
const { marked } = require(path.join(__dirname, '..', 'node_modules', 'marked'));
const { repair } = require(path.join(__dirname, '..', 'src', 'renderer', 'table-repair.js'));

marked.setOptions({ gfm: true, breaks: true }); // 与 app.js:311 相同，别改

let pass = 0;
const fail = [];
function ok(name, fn) {
  try { fn(); pass++; console.log('PASS ', name); }
  catch (e) { fail.push(name); console.log('FAIL ', name, '→', e.message); }
}

const count = (html, tag) => (html.match(new RegExp('<' + tag + '[ >]', 'g')) || []).length;

// 修完之后必须真成形：有 <table>，且 <tr>/<td> 数目对得上文本行数
function assertRendersTable(text, wantRows, wantCols) {
  const r = repair(text);
  const html = marked.parse(r.text);
  assert.strictEqual(count(html, 'table'), 1, '修完还是没出 <table>：' + JSON.stringify(r.text));
  assert.strictEqual(count(html, 'tr'), wantRows, '行数不对');
  assert.strictEqual(count(html, 'td'), (wantRows - 1) * wantCols, 'td 数不对（应是数据行 × 列数）');
  return r;
}

/* ---- 1. 坏表必须被修成真表 ---- */

ok('少分隔行 → 补分隔行后出表', () => {
  const r = assertRendersTable(
    '要更新：\n\n| 编号 | 使用人 | 存放地点 |\n| A-1 | 张三 | 3F |\n| A-2 | 李四 | 2F |', 3, 3);
  assert.deepStrictEqual(r.repairs.map((x) => x.kind), ['insert-delim']);
});

ok('分隔行少一列 → 按表头重写后出表', () => {
  const r = assertRendersTable(
    '| 编号 | 使用人 | 存放地点 |\n| --- | --- |\n| A-1 | 张三 | 3F |', 2, 3);
  assert.deepStrictEqual(r.repairs.map((x) => x.kind), ['fix-delim-width']);
  assert.strictEqual(r.repairs[0].header, 3);
  assert.strictEqual(r.repairs[0].delim, 2);
});

ok('分隔行只有一列 → 按表头重写后出表', () => {
  assertRendersTable('| 编号 | 使用人 | 存放地点 |\n| --- |\n| A-1 | 张三 | 3F |', 2, 3);
});

ok('某行少一格 → 补齐空单元格（不丢列）', () => {
  const r = assertRendersTable(
    '| 编号 | 使用人 | 存放地点 |\n| --- | --- | --- |\n| A-1 | 张三 |', 2, 3);
  assert.deepStrictEqual(r.repairs.map((x) => x.kind), ['pad-row']);
});

ok('12 行 × 7 列的真实场景（资产卡片）少分隔行也能救回来', () => {
  const rows = [];
  for (let i = 1; i <= 12; i++) rows.push(`| A-${1000 + i} | ${'张三李四王五赵六'[i % 4]} | ${i}F |`);
  const text = '| 资产编号 | 使用人 | 存放地点 |\n' + rows.join('\n');
  assertRendersTable(text, 13, 3);
});

/* ---- 2. 好表一个字都不许动 ---- */

ok('标准表逐字不变（没有 repair 时文本必须 === 原文）', () => {
  const good = '前文。\n\n| 编号 | 使用人 | 存放地点 |\n| --- | --- | --- |\n| A-1 | 张三 | 3F |\n| A-2 | 李四 | 2F |\n\n后文。';
  const r = repair(good);
  assert.strictEqual(r.text, good, '好表被改动了');
  assert.strictEqual(r.repairs.length, 0);
  assert.strictEqual(r.warnings.length, 0);
});

ok('带对齐的分隔行、缺前后空行也算好表', () => {
  const good = '前文。\n| 编号 | 使用人 |\n|:---|---:|\n| A-1 | 张三 |';
  const r = repair(good);
  assert.strictEqual(r.text, good);
  assert.strictEqual(r.repairs.length, 0);
});

/* ---- 3. 保守：不许碰正文、不许碰代码围栏 ---- */

ok('正文里单行的 | 不动（单行段构不成表）', () => {
  const t = '用法：cat a.txt | grep foo | wc -l';
  assert.strictEqual(repair(t).text, t);
});

ok('代码围栏里的假表格不动', () => {
  const t = '```\n| a | b |\n| 1 | 2 |\n```';
  const r = repair(t);
  assert.strictEqual(r.text, t, '围栏内容被改了');
  assert.strictEqual(r.repairs.length, 0);
});

ok('围栏外的坏表要修，围栏内的不许碰（同一条回复里共存）', () => {
  const t = '```\n| a | b |\n| 1 | 2 |\n```\n\n| 编号 | 使用人 |\n| A-1 | 张三 |';
  const r = repair(t);
  assert.strictEqual(r.repairs.length, 1);
  assert.ok(r.text.startsWith('```\n| a | b |\n| 1 | 2 |\n```'), '围栏被改');
});

ok('单格表段不当表处理（| 开头的两行散文）', () => {
  const t = '| 这是他说的\n| 那也是他说的';
  const r = repair(t);
  assert.strictEqual(r.repairs.length, 0, '单格段被误修');
});

/* ---- 3b. docx 残表：首列丢行首 | 、续行被压成 1 格（2026-10-21「竖线条」反馈） ---- */

ok('首列丢行首 | 的残表 → 补行首后出表（或有事项适用范围表形状）', () => {
  const t = [
    '或有事项 /  | 适用的相关会计准则 /  |',
    ' | （1）（2）适用其他会计准则 /  | （3）（4）（5）（6）适用或有事项准则 /  |',
    '（1）由职工薪酬、租赁等准则规范的或有事项。 /  |   |  |',
    '③对于附有销售退回条款的销售，预期因销售退回将退还的金额； /  | √ /  |  |',
  ].join('\n');
  const r = assertRendersTable(t, 4, 3); // 4 行文本 = 表头 1 + 数据 3（补的分隔行不算行）
  assert.ok(r.repairs.some((x) => x.kind === 'normalize-row'), '没记 normalize-row');
  assert.ok(r.repairs.some((x) => x.kind === 'insert-delim'), '没补分隔行');
  assert.ok(!r.text.includes(' / '), '行尾斜杠没清掉：' + r.text);
});

ok('续行被压成 1 格（首列跨行合并）→ 左补空首列后出表', () => {
  const t = [
    '（一）或有负债 /  | 1.或有负债的概念 / 或有负债，是指： /  |',
    ' | 【提示】 / ①潜在义务，是指结果取决于不确定未来事项的可能义务。 /  |',
    ' | ②现时义务，是指企业在现行条件下已承担的义务。 /  |',
  ].join('\n');
  const r = assertRendersTable(t, 3, 2); // 3 行文本 = 表头 1 + 数据 2
  const html = marked.parse(repair(t).text);
  assert.ok(html.includes('<td></td>'), '左补的空首列没出来');
  assert.ok(html.includes('<br>'), '格内 ` / ` 没还原成换行');
});

ok('散文段（列数众数 1、不收敛）不许动', () => {
  const t = '| 这是他说的\n| 那也是他说的\n| 还是他说的';
  const r = repair(t);
  assert.strictEqual(r.text, t);
  assert.strictEqual(r.repairs.length, 0);
});

ok('列数散的段（1/2/5 混着来）不许动 —— 收敛线是 ≥2/3 同行数', () => {
  const t = 'a | b\n| c | d |\n| e | f | g | h | i |\n| j |';
  const r = repair(t);
  assert.strictEqual(r.repairs.filter((x) => x.kind === 'normalize-row').length, 0, '散的段被误修');
});

/* ---- 3c. 交替列数残表（2026-10-22「还是一样的」反馈：第五章转换形式表体行变 <ol>） ----
   形状：合并列被抽取压平 → 体行列数 3/2 交替、行首 `1. ` 顶格。旧版按 raw 分布判收敛，
   交替段两种列数覆盖相同又都不过半 → 整段放回 → 体行带行首 `1. ` 进 marked 被当列表起点，
   表格在表头处截断（表只剩 thead、体行全 <ol>，就是用户截图的样子）。 */

ok('交替列数残表（2/3/2/3/2）→ 重建出表，体行不再漏成 <ol>', () => {
  const t = [
    '转换形式 /  | 转换日 /  |',
    '1. 投转非 /  | ①转换为自用 /  | 转换日为达到自用状态的日期 /  |',
    ' | ②转换为存货 /  | 转换日为租赁期届满的日期 /  |',
    '2. 非转投 /  | ①自用转换为投资性房地产 /  | 转换日通常为租赁期开始日 /  |',
    ' | ②存货转换为投资性房地产 /  | 转换日通常为租赁期开始日 /  |',
  ].join('\n');
  const r = assertRendersTable(t, 5, 2); // 5 行文本 = 表头 1 + 数据 4
  const html = marked.parse(r.text);
  assert.ok(!html.includes('<ol>'), '体行漏成了列表：' + html);
  assert.ok(html.includes('<td>1. 投转非<br>①转换为自用</td>'), '长行没折进首格：' + r.text);
});

ok('重建的残表后紧跟散文 → 补空行断尾，散文不被吞进表（【提示】形状）', () => {
  const t = '转换形式 /  | 转换日 /  |\n1. 投转非 /  | 达到自用状态的日期 /  |\n【提示】\n后面还有正文。';
  const r = repair(t);
  const html = marked.parse(r.text);
  assert.ok(html.includes('<p>【提示】'), '【提示】被吞进表里了：' + html);
  assert.ok(!/<td>【提示】/.test(html), '【提示】成了表格行');
});

/* ---- 3d. 横跨整表的【提示】行：内容归到内容列（用户报「标题占一大半、正文那么窄」） ----
 * 病根：Word 跨列合并行被 docx 抽成「整段塞首格 + 其余格全空」，那一格 max-content 实测 2250px，
 * 浏览器 auto 布局据此把首列撑到 880px 里的 503px（Electron 量真 CSS，会计 02 章存货表）。
 * 修法：内容挪到本表字符数最多的那一列，首格留空 —— 不删、不裁、不改顺序。 */

ok('跨列合并的【提示】行归到内容列，首格留空', () => {
  const t = '存货 /  | 具体内容 /  |\n（1） / 原材料 /  | 指企业在生产过程中经加工改变其形态的各种原料。 /  |\n' +
    '【提示】 / 为建造固定资产等各项工程而储备的各种材料，虽然同属于材料，但是不符合存货的定义。 /  |  |';
  const r = repair(t);
  assert.ok(r.text.includes('|  | 【提示】<br>为建造固定资产等各项工程而储备的各种材料，虽然同属于材料，但是不符合存货的定义。 |'),
    '合并行没归到内容列：' + r.text);
  assert.ok(!r.text.split('\n').some((l) => l.startsWith('| 【提示】')), '合并行还占着首格');
  assert.strictEqual(r.text.split('\n').filter((l) => /^\|/.test(l)).length, 4, '行数变了（丢行）：' + r.text);
  assert.ok(r.repairs.some((x) => x.kind === 'merged-row'), '没记 repair');
  assert.strictEqual(repair(r.text).text, r.text, '不幂等');
});

ok('短行标（≤20 字）不当合并行：首格原样留着', () => {
  const t = '项目 /  | 说明 /  |\n（1） / 原材料 /  | 指企业在生产过程中经加工的原料。 /  |\n（5）其他 /  |  |';
  const r = repair(t);
  assert.ok(r.text.includes('| （5）其他 |  |'), '短行标被挪走了：' + r.text);
  assert.ok(!r.repairs.some((x) => x.kind === 'merged-row'));
});

ok('首列本来就是最宽列时不动（挪了才是错位）', () => {
  // 借方科目那一列每个格子都长，金额列只有 3 个字 —— 全库同类表（分录表）就是这个形状
  const t = '借方科目 /  | 金额 /  |\n销售费用（由销售部门负担的固定资产折旧费用） /  | 100 /  |\n' +
    '【提示】管理部门的折旧计入管理费用，销售部门的计入销售费用，都要在期末结转到本年利润 /  |  |';
  const r = repair(t);
  assert.ok(r.text.includes('| 【提示】管理部门的折旧计入管理费用'), '首列最宽时不该挪：' + r.text);
  assert.ok(!r.repairs.some((x) => x.kind === 'merged-row'));
});

ok('反倾销调查表形状（3,2,4,3,2…）两趟决策一致 → 幂等', () => {
  // 第一趟按 raw 分布会放回、repairRun 补格后分布变了、第二趟又重建 = 不幂等（全库扫实测踩过）。
  // 现在判定建立在「放回后会被补成什么样」的预测分布上，两趟看到同一个分布。
  const t = [
    '调查权限 /  | 对倾销的调查和确定 /  | 由商务部负责 /  |',
    ' | 对损害的调查和确定 /  | 由商务部负责，涉及农产品的会同农业农村部 /  |',
    '调查程序 /  | 启动方式 /  | 经申请启动 /  | ①国内产业可以提出书面申请 / ②商务部60日内审查 /  |',
    ' |  | 依职权启动 /  | 有充分证据的可以自行立案 /  |',
    ' | 通知 /  | 立案调查前应当通知有关出口国政府 /  |',
  ].join('\n');
  const once = repair(t).text;
  assert.strictEqual(repair(once).text, once, '第二趟又改了：\n' + repair(once).text);
});

ok('残表修复幂等：repair(repair(x)) === repair(x)', () => {
  const t = '或有事项 /  | 准则 /  |\n（1）薪酬、租赁等。 /  |   |  |\n③销售退回； /  | √ /  |  |';
  const once = repair(t).text;
  assert.strictEqual(repair(once).text, once);
});

/* ---- 4. 幂等：流式渲染会反复调用，不幂等就越修越歪 ---- */

ok('幂等：repair(repair(x)) === repair(x)（全部样本）', () => {
  const samples = [
    '| 编号 | 使用人 | 存放地点 |\n| A-1 | 张三 | 3F |\n| A-2 | 李四 | 2F |',
    '| 编号 | 使用人 | 存放地点 |\n| --- | --- |\n| A-1 | 张三 | 3F |',
    '| 编号 | 使用人 | 存放地点 |\n| --- | --- | --- |\n| A-1 | 张三 |',
    '| 编号 | 使用人 |\n| --- | --- |\n| A-1 | 张三 | 3F |',
    '```\n| a | b |\n```\n| x | y |\n| 1 | 2 |',
    '',
    // 交替列数残表 + 表后紧跟散文（3c 那两个形状也要幂等）
    '转换形式 /  | 转换日 /  |\n1. 投转非 /  | ①转换为自用 /  | 达到自用状态的日期 /  |\n【提示】\n正文。',
    '调查权限 /  | 对倾销的调查 /  | 商务部 /  |\n | 对损害的调查 /  | 商务部会同农业农村部 /  |\n调查程序 /  | 启动方式 /  | 经申请启动 /  | ①书面申请 / ②60日内审查 /  |',
  ];
  for (const s of samples) {
    const once = repair(s).text;
    const twice = repair(once).text;
    assert.strictEqual(twice, once, '不幂等：' + JSON.stringify(s));
  }
});

/* ---- 5. 不造假：多出来的单元格必须报出来，不许悄悄裁 ---- */

ok('某行多一格 → 文本不改，但要给 extra-cells 警告（不能静默丢一列）', () => {
  const t = '| 编号 | 使用人 |\n| --- | --- |\n| A-1 | 张三 | 3F |';
  const r = repair(t);
  assert.strictEqual(r.text, t, '不该擅自改');
  assert.deepStrictEqual(r.warnings.map((x) => x.kind), ['extra-cells']);
  assert.strictEqual(r.warnings[0].want, 2);
  assert.strictEqual(r.warnings[0].got, 3);
});

/* ---- 6. 边界 ---- */

ok('空输入 / null / 无表文本原样返回', () => {
  assert.strictEqual(repair('').text, '');
  assert.strictEqual(repair(null).text, '');
  assert.strictEqual(repair('就是一段话。').text, '就是一段话。');
});

ok('转义竖线 \\| 不被当成列分隔', () => {
  const t = '| 名称 | 说明 |\n| --- | --- |\n| a\\|b | 含竖线 |';
  const r = repair(t);
  assert.strictEqual(r.text, t, '转义竖线的格数算错了');
  assert.strictEqual(r.warnings.length, 0);
});

ok('行号报得对（补分隔行后，后续 warning 的行号不漂）', () => {
  const t = '| a | b |\n| 1 | 2 | 多 |';
  const r = repair(t);
  assert.strictEqual(r.warnings[0].kind, 'extra-cells');
  assert.strictEqual(r.warnings[0].line, 2, '行号指向原文第 2 行');
});

console.log('');
console.log(`TOTAL pass=${pass} fail=${fail.length}`);
if (fail.length) { console.log('FAILED: ' + fail.join(' | ')); process.exit(1); }
console.log('TABLE-REPAIR TESTS PASS');
