// tools/table-format-rate.js — 表格成形率统计（判据工具，不是单测，**不在 npm test 里**）
//
// 为什么需要（2026-10-20）：反馈「同一个表格 prompt，千问那边总是塌，别的模型没事」。
// 当时手上只有一两次观测，归因全靠猜：我先怀疑流式分块渲染，实测 8 个样本「分块 == 整段」一致，
// 这条路排除；又怀疑 body 里的 frequency_penalty=0.6 吃掉了分隔行，但探针显示 qwen-plus 与
// deepseek-chat 发的三个参数**完全相同**（见 test/test-sse.js 组 8），也解释不了「同一参数不同结果」。
// 结论：只能靠发生率说话。本工具就是那个发生率表。
//
// 判定口径（事先定好，避免事后总能说「是它不行」）：
//   一个样本算「成形」= ① marked 真解析出 <table>；② 文本层没有 no-delim / delim-mismatch /
//   row-cells / collapsed 四类畸形；③ <tr> 数不少于竖线行数（没有行被静默吞掉）。
//   阈值：每个模型跑 N 次，**坏 ≥ ceil(N/2)** 才算「该模型表格不稳」；差 1 次不算，重跑。
//
// 为什么用 marked 而不是正则当裁判：用户看到的不是文本，是渲染结果。且本工具用**本仓那份
// marked（15.x）+ 与 app.js:311 逐字相同的选项**（gfm:true, breaks:true），不是另找的库。
//
// 用法：
//   node tools/table-format-rate.js --selftest          # 只验检测器本身（不需要 key，先跑这个）
//   node tools/table-format-rate.js --models qwen-plus,deepseek-chat --runs 5 \
//        --base-url https://dashscope.aliyuncs.com/compatible-mode/v1 --api-key sk-xxx
//   node tools/table-format-rate.js --replay a.txt,b.txt   # 拿已保存的回复算发生率
// 退出码：0 报表出来了 / 2 用法或环境错（key 缺失、模型名空）—— 0 不代表「表格没问题」，
// 只代表「没算错」。要不要判它不稳，看报表最后一列的阈值。
const fs = require('fs');
const path = require('path');

const { marked } = require(path.join(__dirname, '..', 'node_modules', 'marked'));
marked.setOptions({ gfm: true, breaks: true }); // 与 app.js:311 逐字相同，别改

/* ---------------- 检测器 ---------------- */

const SEP_RE = /^\s*\|(\s*:?-+:?\s*\|)+\s*$/;   // marked 认的分隔行：| --- | :---: | ---: |
const isPipeLine = (l) => /^\s*\|/.test(l);

// 去首尾竖线后按**未转义**的竖线切格（`\|` 是表格里的字面竖线，不算分列）
function cells(line) {
  let s = String(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim());
}

function analyze(text) {
  const src = String(text == null ? '' : text);
  const lines = src.split(/\r?\n/);
  const html = marked.parse(src);
  const tableCount = (html.match(/<table[ >]/g) || []).length;
  const trCount = (html.match(/<tr[ >]/g) || []).length;

  // 连续竖线行成一段；任何非竖线行（含空行）都断段
  const runs = [];
  let cur = [];
  lines.forEach((l, i) => {
    if (isPipeLine(l)) cur.push({ l, i });
    else if (cur.length) { runs.push(cur); cur = []; }
  });
  if (cur.length) runs.push(cur);

  const pipeRows = runs.reduce((n, r) => n + r.length, 0);
  const faults = [];
  let expectedTr = 0;          // 按文本推算「本该出现几个 <tr>」：分隔行不算行（它不会变成 <tr>）
  for (const r of runs) {
    if (r.length < 2) continue;                       // 孤零零一行竖线，构不成表
    const hdr = cells(r[0].l);
    if (!SEP_RE.test(r[1].l)) {
      faults.push({ kind: 'no-delim', line: r[0].i + 1, rows: r.length });
      continue;
    }
    expectedTr += r.length - 1;                       // 表头 + 数据行
    const sep = cells(r[1].l);
    if (sep.length !== hdr.length) {
      faults.push({ kind: 'delim-mismatch', line: r[0].i + 1, header: hdr.length, delim: sep.length });
      continue;
    }
    r.slice(2).forEach((row) => {
      const got = cells(row.l).length;
      if (got !== hdr.length) faults.push({ kind: 'row-cells', line: row.i + 1, want: hdr.length, got });
    });
  }
  /* 整表挤成一行：塌掉之后**只剩一行竖线**，进不了上面的「多行连续段」，
     所以单独扫一遍没参与成表行段的那些行：
       · 竖线 ≥4 且行内出现连续 3 个以上 `-`（分隔行被拍平在里面）→ collapsed
       · 或者整段回复里竖线 ≥4 但一行竖线都不在行首（| 被写成了正文标点）→ collapsed
     自检里那条「整表挤成一行」原本就是这么被我漏掉的（检测器恒绿了一半，是它先红才抓到的）。 */
  const inTableRun = new Set();
  for (const r of runs) if (r.length >= 2) for (const x of r) inTableRun.add(x.i);
  lines.forEach((l, i) => {
    if (inTableRun.has(i)) return;
    const pipes = (l.match(/\|/g) || []).length;
    if (pipes >= 4 && /-{3,}/.test(l)) faults.push({ kind: 'collapsed', line: i + 1 });
  });
  if (!runs.length && !faults.length) {
    const one = lines.findIndex((l) => (l.match(/\|/g) || []).length >= 4);
    if (one >= 0) faults.push({ kind: 'collapsed', line: one + 1 });
  }

  const noTable = pipeRows === 0 && tableCount === 0;   // 模型压根没给表（不算格式畸形，单列）
  const rowsLost = tableCount > 0 && trCount < expectedTr;
  /* 「不算成形，但也说不出为什么」这种情况必须有名字：否则报表上会出现一行空的 BAD，
     人只会以为工具坏了（第一版就踩了：分隔行被算进行数，于是每张好表都判 rowsLost）。
     有竖线行、没有表格、四类畸形一条都没命中 → unrendered。 */
  if (!noTable && tableCount === 0 && faults.length === 0) faults.push({ kind: 'unrendered', line: 0 });
  const ok = !noTable && faults.length === 0 && tableCount > 0 && !rowsLost;
  return { ok, noTable, tableCount, trCount, expectedTr, pipeRows, rowsLost, faults };
}

/* ---------------- 检测器自检：既不许恒真，也不许恒假 ---------------- */

const SELFTEST = [
  ['标准表', '下面要更新：\n\n| 编号 | 使用人 | 存放地点 |\n| --- | --- | --- |\n| A-1 | 张三 | 3F |\n| A-2 | 李四 | 2F |', []],
  ['前面没有空行也算成表（实测 marked 15 允许）', '下面要更新：\n| 编号 | 使用人 |\n| --- | --- |\n| A-1 | 张三 |', []],
  ['分隔行带对齐', '| 编号 | 使用人 |\n|:---|---:|\n| A-1 | 张三 |', []],
  ['少了分隔行', '| 编号 | 使用人 | 存放地点 |\n| A-1 | 张三 | 3F |\n| A-2 | 李四 | 2F |', ['no-delim']],
  ['分隔行列数与表头不等', '| 编号 | 使用人 | 存放地点 |\n| --- | --- |\n| A-1 | 张三 | 3F |', ['delim-mismatch']],
  ['分隔行只有一列', '| 编号 | 使用人 | 存放地点 |\n| --- |\n| A-1 | 张三 | 3F |', ['delim-mismatch']],
  ['整表挤成一行', '| 编号 | 使用人 | | --- | --- | | A-1 | 张三 |', ['collapsed']],
  ['整表挤成一行（前面还有一句正文）', '要更新的卡片如下：\n| 编号 | 使用人 | | --- | --- | | A-1 | 张三 | | A-2 | 李四 |', ['collapsed']],
  ['整表没有前导竖线', '编号 | 使用人 | --- | --- | A-1 | 张三', ['collapsed']],
  ['某行少一格', '| 编号 | 使用人 | 存放地点 |\n| --- | --- | --- |\n| A-1 | 张三 |', ['row-cells']],
  ['某行多一格', '| 编号 | 使用人 |\n| --- | --- |\n| A-1 | 张三 | 3F |', ['row-cells']],
];

function selftest() {
  let bad = 0;
  for (const [name, text, want] of SELFTEST) {
    const r = analyze(text);
    const got = r.faults.map((f) => f.kind);
    const pass = want.length === got.length && want.every((k) => got.includes(k));
    if (!pass) bad++;
    console.log(pass ? 'PASS ' : 'FAIL ', name.padEnd(44, ' '), 'want=' + JSON.stringify(want), 'got=' + JSON.stringify(got));
  }
  // 反向：没给表的回复必须落进 noTable，而不是被当成 OK
  const r = analyze('我不能提供这张表。');
  const passNoTable = r.noTable === true && r.ok === false;
  if (!passNoTable) bad++;
  console.log(passNoTable ? 'PASS ' : 'FAIL ', '没给表的回复 → noTable', JSON.stringify({ noTable: r.noTable, ok: r.ok }));

  // 算术护栏：一张「表头 + 分隔行 + 2 数据行」的好表，<tr> 必须恰好 3 个、expectedTr 也 3。
  // （第一版把分隔行数进行数，导致每张好表都被判 rowsLost —— 报表全红却给不出原因。）
  const g = analyze(SELFTEST[0][1]);
  const passTr = g.ok === true && g.trCount === 3 && g.expectedTr === 3;
  if (!passTr) bad++;
  console.log(passTr ? 'PASS ' : 'FAIL ', '好表的 <tr> 算术（分隔行不算行）', JSON.stringify({ ok: g.ok, tr: g.trCount, expectedTr: g.expectedTr }));
  console.log(`\nTOTAL pass=${SELFTEST.length + 2 - bad} fail=${bad}`);
  return bad ? 1 : 0;
}

/* ---------------- 默认 prompt：用你自己的场景，且列数/行数足够多（短表不容易露馅） ---------------- */

const DEFAULT_PROMPT = [
  '把下面 12 条资产清查结果整理成一张 Markdown 表格，列为：资产编号、资产名称、原使用人、新使用人、原存放地点、新存放地点、备注。',
  '只输出表格本身，不要开场白、不要结论、不要代码围栏。',
  '',
  '1 资产编号 A-1001 便携机 原使用人 张伟 新使用人 李静 原存放地点 3F 研发区 新存放地点 4F 研发区 备注 无',
  '2 资产编号 A-1002 显示器 原使用人 王芳 新使用人 王芳 原存放地点 2F 财务部 新存放地点 2F 财务部 备注 信息未变',
  '3 资产编号 A-1003 打印机 原使用人 陈晨 新使用人 刘洋 原存放地点 1F 前台 新存放地点 1F 后勤库房 备注 待维修',
  '4 资产编号 A-1004 服务器 原使用人 赵强 新使用人 赵强 原存放地点 B1 机房 A01 新存放地点 B1 机房 A03 备注 迁机',
  '5 资产编号 A-1005 笔记本电脑 原使用人 孙悦 新使用人 周涛 原存放地点 3F 市场部 新存放地点 5F 市场部 备注 无',
  '6 资产编号 A-1006 投影仪 原使用人 吴磊 新使用人 郑娜 原存放地点 2F 会议室 1 新存放地点 2F 会议室 3 备注 会议室改造',
  '7 资产编号 A-1007 交换机 原使用人 冯涛 新使用人 冯涛 原存放地点 B1 机房 B02 新存放地点 B1 机房 B05 备注 更换机柜',
  '8 资产编号 A-1008 扫描仪 原使用人 何萍 新使用人 许阳 原存放地点 2F 财务部 新存放地点 6F 审计部 备注 部门调动',
  '9 资产编号 A-1009 工作站 原使用人 吕蒙 新使用人 施婷 原存放地点 4F 设计部 新存放地点 4F 设计部 备注 换工位',
  '10 资产编号 A-1010 便携机 原使用人 曹阳 新使用人 邓雪 原存放地点 3F 研发区 新存放地点 3F 研发区 备注 换人',
  '11 资产编号 A-1011 一体机 原使用人 沈冰 新使用人 沈冰 原存放地点 5F 人事部 新存放地点 5F 人事部 备注 无',
  '12 资产编号 A-1012 平板电脑 原使用人 韩雪 新使用人 袁宏 原存放地点 1F 展厅 新存放地点 1F 接待区 备注 借用转固定',
].join('\n');

/* ---------------- 跑模型：走真实请求链路（chat-service），只桩窗口 ---------------- */

const chat = require(path.join(__dirname, '..', 'src', 'main', 'chat-service.js'));

const waitFor = async (fn, ms) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
};

async function runOnce(opts, model, seq) {
  /* 状态靠标志位，不靠扫事件数组 —— 第一版是「每 20ms 清空数组、每 50ms 去数组里找 done」，
     两者在同一事件循环上抢，chat:done 可能在被看到之前就被清掉，于是白等到超时
     （表现：工具一个字节都不输出、进程挂死）。冒烟就是这么暴露出来的。 */
  const st = { answer: '', think: '', done: false, err: null };
  const win = {
    isDestroyed: () => false,
    webContents: {
      send: (ch, p) => {
        if (ch === 'chat:chunk' && p && p.delta) st.answer += p.delta;
        else if (ch === 'chat:think' && p && p.delta) st.think += p.delta;
        else if (ch === 'chat:done') st.done = true;
        else if (ch === 'chat:error') { st.err = String((p && (p.message || p.error)) || p); st.done = true; }
      },
    },
  };
  chat.startChat(win, {
    requestId: `tabrate-${model}-${seq}-${Date.now()}`,
    baseUrl: opts.baseUrl, apiKey: opts.apiKey, model,
    messages: [{ role: 'user', content: opts.prompt }],
  });
  const t0 = Date.now();
  while (!st.done && Date.now() - t0 < opts.timeout) await new Promise((r) => setTimeout(r, 25));
  if (!st.done) return { answer: st.answer, think: st.think, err: 'TIMEOUT(' + opts.timeout + 'ms)' };
  return { answer: st.answer, think: st.think, err: st.err };
}

/* ---------------- 报表 ---------------- */

function pct(a, b) { return b ? ((a / b) * 100).toFixed(0) + '%' : '-'; }

function report(rows, runs) {
  const byModel = new Map();
  for (const r of rows) {
    if (!byModel.has(r.model)) byModel.set(r.model, []);
    byModel.get(r.model).push(r);
  }
  const thresh = Math.ceil(runs / 2);
  console.log('');
  console.log('模型'.padEnd(22) + '成形/总'.padEnd(12) + '整表消失'.padEnd(12) + '畸形成分（样本数）');
  console.log('-'.repeat(96));
  let anyUnstable = false;
  for (const [model, list] of byModel) {
    /* 口径只认 analysis —— 进度行与报表必须读同一份判定（第一版报表读 r.ok 而不是 r.analysis.ok，
       于是进度行一个个 ok、报表却 0/3，看着像「模型不行」，其实是读数错了）。 */
    const errs = list.filter((r) => r.err);
    const judged = list.map((r) => r.analysis).filter(Boolean);
    const ok = judged.filter((a) => a.ok).length;
    const gone = judged.filter((a) => a.tableCount === 0 && !a.noTable).length;
    const noTable = judged.filter((a) => a.noTable).length;
    const faultKind = {};
    for (const a of judged) for (const f of a.faults || []) faultKind[f.kind] = (faultKind[f.kind] || 0) + 1;
    const unstable = (judged.length - ok) >= thresh;
    if (unstable) anyUnstable = true;
    const kinds = Object.entries(faultKind).map(([k, v]) => `${k}×${v}`).join(' ') || '-';
    console.log(
      model.padEnd(22) +
      `${ok}/${judged.length}(${pct(ok, judged.length)})`.padEnd(12) +
      `${gone}/${judged.length}`.padEnd(12) +
      kinds + (noTable ? `  没给表×${noTable}` : '') + (errs.length ? `  请求失败×${errs.length}` : '') + (unstable ? '  ← 低于阈值' : ''),
    );
  }
  console.log('-'.repeat(96));
  console.log(`阈值：坏 ≥ ${thresh} 次（N=${runs}）才算该模型表格不稳。${anyUnstable ? '本次有模型越线。' : '本次没有模型越线。'}`);
  console.log('注意：本表只统计「成形率」。成形率高 ≠ 内容正确（编号/使用人/地点是否搬对，本工具不管）。');
}

/* ---------------- CLI ---------------- */

function usage(msg) {
  if (msg) console.error('ERR: ' + msg);
  console.error('用法: node tools/table-format-rate.js --selftest');
  console.error('      node tools/table-format-rate.js --models a,b --runs 5 --base-url URL --api-key KEY [--prompt 文件]');
  console.error('      node tools/table-format-rate.js --replay 回复1.txt,回复2.txt');
  return 2;
}

function parseArgs(argv) {
  const o = { runs: 5, timeout: 180000, selftest: false, replay: [], models: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--selftest') o.selftest = true;
    else if (a === '--models') o.models = String(next() || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--runs') o.runs = Math.max(1, parseInt(next(), 10) || 5);
    else if (a === '--base-url') o.baseUrl = next();
    else if (a === '--api-key') o.apiKey = next();
    else if (a === '--prompt') o.prompt = fs.readFileSync(next(), 'utf8');
    else if (a === '--replay') o.replay = String(next() || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--timeout') o.timeout = Math.max(1000, parseInt(next(), 10) || 180000);
    else if (a === '--out') o.out = next();
    else return null;
  }
  return o;
}

(async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts) process.exit(usage('无法识别的参数'));
  if (opts.selftest) process.exit(selftest());
  if (!opts.prompt) opts.prompt = DEFAULT_PROMPT;

  if (opts.replay.length) {
    const rows = opts.replay.map((f) => ({ model: path.basename(f), analysis: analyze(fs.readFileSync(f, 'utf8')) }));
    report(rows, rows.length);
    process.exit(0);
  }

  if (!opts.models.length) process.exit(usage('--models 不能为空（否则「什么都没跑」会被读成「全绿」）'));
  if (!opts.baseUrl) process.exit(usage('缺 --base-url'));
  if (!opts.apiKey) process.exit(usage('缺 --api-key'));

  const rows = [];
  for (const model of opts.models) {
    for (let i = 1; i <= opts.runs; i++) {
      process.stdout.write(`跑 ${model} ${i}/${opts.runs} ... `);
      const r = await runOnce(opts, model, i);
      if (r.err) { console.log('ERR ' + r.err); rows.push({ model, err: r.err }); continue; }
      const a = analyze(r.answer);
      console.log(a.ok ? 'ok' : 'BAD ' + a.faults.map((f) => f.kind).join(','));
      rows.push({ model, answer: r.answer, thinkLen: r.think.length, analysis: a });
    }
  }
  report(rows, opts.runs);
  if (opts.out) {
    fs.writeFileSync(opts.out, JSON.stringify(rows.map((r) => ({
      model: r.model, err: r.err, ok: r.analysis && r.analysis.ok,
      faults: r.analysis && r.analysis.faults, rows: r.analysis && r.analysis.pipeRows,
      answer: r.answer,
    })), null, 2));
    console.log('原始回复已存: ' + opts.out);
  }
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
