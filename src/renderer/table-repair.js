/* table-repair.js — 渲染前的表格修复层（纯文本，不碰 DOM，可单测）
 *
 * 为什么需要（2026-10-20，用户反馈「同一个表格 prompt，千问那边总是塌」）：
 *   实测（marked 15 + 本仓 app.js:311 的 gfm:true, breaks:true）只有一个规律——
 *   **marked 只对分隔行严格，其余一律静默**：
 *     少分隔行            → 整表消失，变成 <p>| … |<br>…</p>（每行都在，只是没有表格线）
 *     分隔行列数≠表头列数  → 同样整表消失（差一格就全塌，最隐蔽）
 *     整表挤成一行        → 一整条无法换行的长文本
 *     某行多一格          → 表格还在，但多余单元格被静默丢弃
 *   也就是说：模型只要差一个 `---`，客户端就把它放大成「完全不可用」，而且**不吭一声**。
 *   模型侧发生率是概率问题（永远 >0），这一层是确定性问题，必须先在这里兜住。
 *
 * 为什么是「改文本」而不是「给 marked 写自定义 tokenizer」：
 *   tokenizer 扩展要跟着 marked 大版本走，升一次版就可能静默失效；改文本可以在假数据上
 *   离线断言「修完之后 marked 确实出 <table>」，测得住。
 *
 * 三条硬约束（都在 test/test-table-repair.js 里钉住）：
 *   ① 保守：只动「≥2 行连续、且每行以 | 开头」的段；代码围栏内、正文里的单行 | 一律不碰。
 *   ② 幂等：repair(repair(x)) === repair(x)。渲染会在流式过程中被反复调用，不幂等就会越修越歪。
 *   ③ 不造假：多出来的单元格**不裁**（裁掉就是静默丢用户的备注），只记 warning 由上层提示。
 *
 * 第四趟 normalizeRun（2026-10-21，用户反馈「竖线条看着好恶心」）：docx 抽取的残表比
 * 「少分隔行」更坏一层 —— **首列丢行首 `|`**、格内换行变成 ` / `（见 _scan/library 会计
 * 第十二章适用范围表）。「连续 | 开头行」的判据根本聚不出段，管道符原样漏进正文。
 * 这一趟给「以 | 结尾却不以 | 开头」的行补行首 |，把段重新聚成表；保守线是**列数收敛**
 * （按「放回后 repairRun 会补齐成什么样」的预测分布取众数，胜出列数 ≥2 行共用，且没有
 * 比众数长 2 格以上的行）：散文段的列数众数是 1 或散的，不碰。用预测分布而非 raw 分布，
 * 是为了两趟看到同一个分布（补齐会改变分布，按 raw 判会第一趟放回第二趟重建 = 不幂等）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TableRepair = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var FENCE_RE = /^\s*(```|~~~)/;
  var PIPE_LINE_RE = /^\s*\|/;
  var END_PIPE_RE = /\|\s*$/;
  var DELIM_CELL_RE = /^\s*:?-+:?\s*$/;

  // 段收集判据：行首 | **或**行尾 | 都算「表候选行」。残表的首列丢了行首 |，但行尾 | 还在 ——
  // 只认行首的话整段聚不起来（第十二章那张表就是这样漏成散文的）。
  function isPipeLine(line) {
    return PIPE_LINE_RE.test(line) || END_PIPE_RE.test(line);
  }

  // 去掉首尾竖线后按**未转义**的竖线切格（`\|` 是表格里的字面竖线，不算分列）
  function cells(line) {
    var s = String(line).trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|' && s.charAt(s.length - 2) !== '\\') s = s.slice(0, -1);
    return s.split(/(?<!\\)\|/).map(function (c) { return c.trim(); });
  }

  function isDelim(line) {
    var cs = cells(line);
    if (!cs.length) return false;
    for (var i = 0; i < cs.length; i++) if (!DELIM_CELL_RE.test(cs[i])) return false;
    return true;
  }

  function makeDelim(n) {
    var out = [];
    for (var i = 0; i < n; i++) out.push('---');
    return '| ' + out.join(' | ') + ' |';
  }

  function buildRow(cs) { return '| ' + cs.join(' | ') + ' |'; }

  /* 格内换行还原：docx 抽取把**格内换行**画成 ` / `（行尾的 ` / ` 就是格子末尾那次换行）。
     残表行里这些斜杠和管道符一样是抽取噪声：行尾的清掉、格中的还原成 <br>（Word 原表就是多行格）。
     切点要求斜杠两侧至少一侧有空格 —— `和/或` 这种紧贴的字面斜线不碰。
     只作用于 normalizeRun 重建出来的行；好表一个字都不经过这里。 */
  function deSlash(c) {
    return String(c).split(/(?:[ \t]+\/[ \t]*|[ \t]*\/[ \t]+)/)
      .filter(function (p) { return p.length; })
      .join('<br>');
  }

  /* 残表归一：把「行尾有 |、行首没有」的段补成规整表行，交给 repairRun 继续修。
     两条补法，都只对**收敛**的段动手：
       ① 补行首 |：不以 | 开头的行，前面补上（列数按众数右补空格）；
       ② 续行左补空首列：以 | 开头却只有 1 格的行，是「首列空着被抽取压掉」的续行
          （原表首列是跨行合并的标签列）—— 但**仅当**段里确实存在 2 格行时才这么认；
          纯 1 格段（`| 这是他说的` 两行散文）列数众数是 1，原样放回。
     判据：≥2 行；众数取「覆盖行数最多的列数」（并列取大：补格只添空列、不裁内容，取大者能
     保住 √ 这类标记的列位），底线是胜出列数 ≥2 行共用；列数散到没有任何列数出现两次的段
     = 不是表，放回。比众数长的行**不放弃整段**：多出的格并进**首格**（折头，不裁内容；
     为什么折头不折尾见函数体注释）——旧版在这里整段放回，体行带着行首 `1. ` 送给 marked，
     被当列表起点截断表格（体行全变 <ol>、表只剩表头，见第五章转换形式表）。
     幂等：补完之后每行都以 | 开头且列数齐，第二趟两条补法都不再匹配。 */
  function normalizeRun(run, start, repairs) {
    if (run.length < 2) return run.slice();
    var needsHead = false;
    var i;
    for (i = 0; i < run.length; i++) if (!PIPE_LINE_RE.test(run[i])) needsHead = true;
    var counts = [];
    var c1 = 0;
    var c2 = 0;
    for (i = 0; i < run.length; i++) {
      var n0 = cells(run[i]).length;
      counts.push(n0);
      if (n0 === 1 && PIPE_LINE_RE.test(run[i])) c1++;
      else if (n0 === 2) c2++;
    }
    var leftPad = c1 > 0 && c2 > 0 && c1 + c2 === run.length;
    if (!needsHead && !leftPad) return run.slice(); // 已经是规整段：一个字都不许动（好表逐字不变的钉子）
    var adj = counts.map(function (n, k) { return leftPad && n === 1 ? 2 : n; });
    // 预测「放回之后 repairRun 会补齐成什么样」的列数分布：短行被补到表头列数（adj[0]），
    // 分隔行保持自己的列数，长行不动。normalize 的放回/重建判定必须建立在**这个**分布上，
    // 而不是 raw 分布上 —— 否则第一趟按 raw 分布放回、补格改变了分布，第二趟按新分布重建，
    // 两趟决策不一致 = 不幂等（经济法第十二章反倾销调查表实测踩过：raw 3,2,4,3,2… 放回，
    // 补齐后 3,3,4,3,3… 又够着折叠线）。用预测分布则两趟看到同一个分布，决策必然相同。
    var P = adj.map(function (n, k) { return isDelim(run[k]) ? n : Math.max(n, adj[0]); });
    var freq = {};
    var i2;
    for (i2 = 0; i2 < P.length; i2++) freq[P[i2]] = (freq[P[i2]] || 0) + 1;
    // 众数 = 覆盖行数最多的列数（并列取大）：残表的表头行常常比正文行少一格（丢列），
    // 取小者会把正文行多出来的格（√ 标记所在列）挤掉；补格只添空列，不裁内容。
    // 交替列数（2/3/2/3/2）的段两种列数覆盖相同 → 取大者 3，长行按下面的折头处理。
    var mode = 0;
    var modeN = 0;
    for (var k in freq) {
      var kk = Number(k);
      if (kk >= 2 && (freq[kk] > modeN || (freq[kk] === modeN && kk > mode))) { mode = kk; modeN = freq[kk]; }
    }
    if (!mode) return run.slice(); // 列数不收敛（没有任何列数 ≥2 行共用）= 不是表，放回
    // 比众数还长 2 格以上 = 列位根本对不齐（1/2/5 混着来的散文段），整段放回；
    // 只长 1 格的行下面折头保住内容（不裁）。
    for (i2 = 0; i2 < P.length; i2++) if (P[i2] > mode + 1) return run.slice();
    var out = [];
    for (i = 0; i < run.length; i++) {
      var cs = cells(run[i]);
      if (leftPad && counts[i] === 1) cs = [''].concat(cs);
      if (cs.length > mode) {
        // 长行折头：多出的格并进**首格**，不裁内容。折头不折尾的依据：docx 抽取的行首管道
        // 就是格边界，长行是「合并列被拆成多格」多出来的（表头行那列在 Word 里是跨列合并，
        // 抽取压平了），多出的碎片属于靠前的标签列 —— 第五章那表里「①投资性房地产转换为
        // 自用房地产…」是转换形式的子目，折尾会把它塞进「转换日」列，折头才与原表列位对齐。
        // 旧规则是「有长行就整段放回」——放回的体行带着行首 `1. ` 进 marked 会被当
        // 列表起点，表格在表头处截断（体行全变 <ol>），比折坏一列更坏。
        var extra = cs.length - mode;
        cs = [cs.slice(0, extra + 1).join(' / ')].concat(cs.slice(extra + 1));
      }
      while (cs.length < mode) cs.push('');
      cs = cs.map(deSlash);
      var row = buildRow(cs);
      out.push(row);
      // 只记真改了的行：本来就已规整的行（| 开头、列数齐）重写后逐字相同，不该报 repair
      if (row !== run[i]) repairs.push({ kind: 'normalize-row', line: start + i + 1, want: mode, got: counts[i] });
    }
    return out;
  }

  /* 横跨整表的「提示行」归位（2026-10-21，用户报「正文部分那么窄，标题那么几个字占一大半」）。
   *
   * 病根不是 CSS，是**一行的内容落在了错误的格子里**。Word 里【提示】这类行是跨列合并的，
   * docx 抽取把它压平成「整段都塞进首格 + 后面的格全空」：
   *     | 【提示】“受托代销商品”…的理解<br>企业作为受托方，…（200 字） |  |
   * 按字符数标成的两列表里，这一格的 max-content 实测 2250px，而正文格是 1616px ——
   * 浏览器 auto 布局按 max-content 分宽度，于是**首列拿走 503/880 = 57%**，正文只剩 376px。
   * 实测（Electron 量真 CSS，会计 02 章存货表）：同一张表只把这行摘掉 → 列宽从 [503,376] 变 [79,800]。
   * 所以修在这里：把内容挪到**内容列**（本表字符数最多的那一列），首格留空。
   * 不删、不裁、不改顺序（还是同一行同一位置），只是换格 —— 挪完它就在正文列里，和下表的阅读视线对齐。
   *
   * 判据（保守三条）：① 表是规整的（表头 + 分隔行列数相同、n≥2）；② 该行除首格外**全空**；
   * ③ 首格去 `<br>` 后 >20 字（短的就是正常的行标，不是合并行，别动）。全库 137 份讲义实测
   * 这类行 84 行（表尾 35 / 表中 49），没有一行是「首格本来就该宽」的。
   * 幂等：挪完首格变空、正文格非空，第二趟三条判据都不再匹配。 */
  var MERGED_MIN = 20;

  function plainLen(s) {
    return String(s == null ? '' : s).replace(/<br\s*\/?>/g, '').length;
  }

  function spreadMerged(out, start, repairs) {
    if (out.length < 3) return out;
    var n = cells(out[0]).length;
    if (n < 2 || !isDelim(out[1]) || cells(out[1]).length !== n) return out;
    var weight = [];
    var c;
    for (c = 0; c < n; c++) weight.push(0);
    var merged = [];
    for (var x = 2; x < out.length; x++) {
      if (isDelim(out[x])) return out; // 一张表里夹了第二条分隔行（模型挤了两张表）：分工不明，不动
      var cs = cells(out[x]);
      var restEmpty = true;
      for (var k = 1; k < cs.length; k++) if (cs[k] !== '') restEmpty = false;
      if (cs.length === n && restEmpty && plainLen(cs[0]) > MERGED_MIN) { merged.push(x); continue; }
      for (c = 0; c < n && c < cs.length; c++) weight[c] += plainLen(cs[c]);
    }
    if (!merged.length) return out;
    // 目标列 = 字数最多的列。首列自己就最宽时不动它（挪了才是错位）。并列取靠后的：
    // 两列标签表里首列恒短、内容列恒长，`weight[1] > weight[0]` 就是那 84 行的实际分布。
    var t = 0;
    for (c = 1; c < n; c++) if (weight[c] >= weight[t]) t = c;
    if (t === 0) return out;
    var res = out.slice();
    for (var m = 0; m < merged.length; m++) {
      var content = cells(out[merged[m]])[0];
      var row = [];
      for (c = 0; c < n; c++) row.push(c === t ? content : '');
      res[merged[m]] = buildRow(row);
      repairs.push({ kind: 'merged-row', line: start + merged[m] + 1, col: t + 1, want: n });
    }
    return res;
  }

  function repairRun(run, start, repairs, warnings) {
    var header = cells(run[0]);
    var n = header.length;
    // 单行段、单格段不当表处理（正文里出现一个 | 很常见，自动改它比不改更糟）
    if (run.length < 2 || n < 2) return run.slice();

    var out = [run[0]];
    var bodyStart;

    if (!isDelim(run[1])) {
      // 少了分隔行：补一行。这是最常见、也最致命的一种（整表消失）
      out.push(makeDelim(n));
      repairs.push({ kind: 'insert-delim', line: start + 1, cells: n });
      bodyStart = 1;
    } else {
      var sep = cells(run[1]);
      if (sep.length !== n) {
        // 分隔行列数与表头不等：marked 会整表不认，按表头列数重写（对齐样式退化为 ---，可接受）
        out.push(makeDelim(n));
        repairs.push({ kind: 'fix-delim-width', line: start + 1, header: n, delim: sep.length });
      } else {
        out.push(run[1]);
      }
      bodyStart = 2;
    }

    for (var x = bodyStart; x < run.length; x++) {
      var row = run[x];
      if (isDelim(row)) { // 中间夹了一条分隔行，说明模型写了多张表却没空行；不擅自拆，只记
        warnings.push({ kind: 'stray-delim', line: start + x + 1 });
        out.push(row);
        continue;
      }
      var cs = cells(row);
      if (cs.length < n) {
        while (cs.length < n) cs.push('');
        out.push(buildRow(cs));
        repairs.push({ kind: 'pad-row', line: start + x + 1, want: n, got: cells(row).length });
      } else {
        if (cs.length > n) {
          // 不裁：裁掉就是静默丢用户的备注。留给上层提示「有一列没显示出来」
          warnings.push({ kind: 'extra-cells', line: start + x + 1, want: n, got: cs.length });
        }
        out.push(row);
      }
    }
    // 规整完再挪合并行：顺序不能反 —— 挪到「字数最多的列」要按本表全体行算权重
    return spreadMerged(out, start, repairs);
  }

  function repair(text) {
    var src = String(text == null ? '' : text);
    var lines = src.split('\n');
    var out = [];
    var repairs = [];
    var warnings = [];
    var inFence = false;
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (FENCE_RE.test(line)) { inFence = !inFence; out.push(line); i++; continue; }
      if (inFence || !isPipeLine(line)) { out.push(line); i++; continue; }
      var j = i;
      while (j < lines.length && isPipeLine(lines[j])) j++;
      var rawRun = lines.slice(i, j);
      var norm = normalizeRun(rawRun, i, repairs);
      // 本趟是否真重建了这段（逐行比对）：重建过的段才需要 cut 断尾，好表一个字不碰
      var rebuilt = norm.length === rawRun.length && norm.some(function (l, k2) { return l !== rawRun[k2]; });
      var fixed = repairRun(norm, i, repairs, warnings);
      for (var k = 0; k < fixed.length; k++) out.push(fixed[k]);
      // 重建的残表后面若紧跟散文（源里没有空行），marked 会按 GFM 的 lazy continuation 把
      // 散文行当表格续行吞进去（第五章的【提示】就是这样变成表里一行的）。补一个空行断尾；
      // 没重建的段（好表/放回的原样段）不补，保持「好表逐字不变」。
      if (rebuilt && j < lines.length && lines[j].trim() && !isPipeLine(lines[j]) && !FENCE_RE.test(lines[j])) out.push('');
      i = j;
    }
    return { text: out.join('\n'), repairs: repairs, warnings: warnings };
  }

  return { repair: repair, cells: cells, isDelim: isDelim, makeDelim: makeDelim };
});
