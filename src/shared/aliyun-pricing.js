// src/shared/aliyun-pricing.js — 阿里云百炼官方定价页的**纯解析器**（2026-12「每次新出的模型都要手动改」）
//
// 为什么存在：内置价目表是快照，模型一换代就整片「未配价」——上一轮靠人肉查页、人肉抄价。
// 这里把「查页 → 抄价」变成代码：主进程拉官方定价页 HTML（price-sync.js），本模块把它解析成
// { 模型ID: { input, output } }，看板一键「同步官方价」只补**表里没有的键**（用户改过的价一分不动）。
//
// 口径（与 store.js DEFAULT_PRICING 的 2026-12 批注同一条，两处不许分叉）：
//   · 只认**华北2（北京）**的表（国际/全球部署单价不同，混进来就是错账）；
//   · 阶梯计价取**首档**（首档 = 该模型第一行的「0<Token≤…」；程序不感知单次请求 token 量，
//     只能给一个代表值——首档最常见，长上下文会估低，note 里说清）；
//   · 限时折扣**不掺**：「原价2元 限时8折」取 2（折扣会过期，写死折扣价过期后就是错账；估高不估低）；
//   · 思考/非思考两列输出价取**非思考**列（思考模式的思维链计费程序不感知）；
//   · Omni 等多模态表取**文本/图片/视频**输入价与**文本**输出价（音频另价，程序不感知模态）；
//   · 解析不出的行**跳过不编价**（宁缺勿错——「查不到不编价」与 shared/pricing.resolvePrice 同一条纪律）。
//
// 实现纪律：
//   · 纯函数、无 IO、无状态（fetch 在 price-sync.js；本模块在 node 单测里直接喂 HTML 夹具）；
//   · 不引 DOM 依赖：正则拆 <table>/<tr>/<td>，rowspan/colspan 展开成网格再按**表头文字**定位列
//     ——按列号硬编码的解析器在官方页加一列「免费额度」的那天就全错，且错得无声无息；
//   · 同一模型多处出现（北京/国际各一张表、快照版本行）只取**第一次命中**（北京表在前 + 首档语义）。
//
// UMD（同 shared/pricing.js 手法）：node require / 将来渲染层 <script> 都能用。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SanchoAliyunPricing = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PAGE_URL = 'https://help.aliyun.com/zh/model-studio/model-pricing';

  // HTML 实体解码：够用的最小集（定价页里实际出现的就是这几个 + 数字实体）。
  function decode(s) {
    return String(s)
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&'); // &amp; 最后解（&amp;lt; 要还原成 &lt; 而不是 <）
  }

  // 单元格纯文本：剥标签、解实体、压平空白（<span class="help-letter-space"> 把「2 元」拆成
  // 三个节点，不压平的话数字正则会在「2 元」中间断掉）。
  function cellText(html) {
    return decode(String(html).replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
  }

  // 「原价2元 限时8折」→ 2；「12元」→ 12；「0.3元」→ 0.3；没有「元」→ null（免费额度列/说明文字）。
  // 只认**第一个**「数字+元」：限时折扣的折后价若也写成「N元」，排在原价之后，取第一个就是原价。
  function priceOf(text) {
    const m = String(text).match(/(\d+(?:\.\d+)?)\s*元/);
    if (!m) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  // 模型 ID：整格文本恰好是一个 id（快照行后面跟着「当前能力等同于…」的说明，取**第一个词**）。
  // 形状收得很紧（字母开头，只许字母数字点横线下划线）：说明文字/中文名一律不认。
  function modelIdOf(text) {
    const m = String(text).match(/^[a-zA-Z][a-zA-Z0-9._-]*/);
    if (!m) return null;
    const id = m[0];
    // 排除明显不是模型 id 的表头/杂项（「Token」「Batch」这类词恰好也符合形状）
    if (/^(token|batch|model|id|http|https)$/i.test(id)) return null;
    return id;
  }

  // 把一段 <table> HTML 解析成网格：cells[r][c] = 纯文本。rowspan/colspan 按占位展开——
  // 官方页大量用 rowspan（模型名跨两行思考/非思考），不展开的话第二行的列全部左移一格。
  function tableGrid(tableHtml) {
    const rows = [];
    const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let tr;
    while ((tr = trRe.exec(tableHtml))) {
      const cells = [];
      const tdRe = /<(td|th)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
      let td;
      while ((td = tdRe.exec(tr[1]))) {
        const attrs = td[2] || '';
        const rs = Math.max(1, parseInt((attrs.match(/rowspan="(\d+)"/i) || [])[1] || '1', 10) || 1);
        const cs = Math.max(1, parseInt((attrs.match(/colspan="(\d+)"/i) || [])[1] || '1', 10) || 1);
        cells.push({ text: cellText(td[3]), rs, cs });
      }
      rows.push(cells);
    }
    const grid = [];
    const occupied = []; // occupied[r] = Set(被上方 rowspan 占住的列)
    for (let r = 0; r < rows.length; r++) {
      grid[r] = grid[r] || [];
      occupied[r] = occupied[r] || new Set();
      let c = 0;
      for (const cell of rows[r]) {
        while (occupied[r].has(c) || grid[r][c] !== undefined) c++;
        for (let dr = 0; dr < cell.rs; dr++) {
          for (let dc = 0; dc < cell.cs; dc++) {
            const rr = r + dr, cc = c + dc;
            grid[rr] = grid[rr] || [];
            occupied[rr] = occupied[rr] || new Set();
            grid[rr][cc] = cell.text;
            if (dr > 0) occupied[rr].add(cc);
          }
        }
        c += cell.cs;
      }
    }
    return grid;
  }

  // 表头两行合成每列的「全名」（rowspan 的列两行同文，去重；colspan 的组名+子名拼接）。
  // 之后按**文字**找列：'模型' / '输入单价' / '输出单价'+'非思考' / '文本'。
  function headerNames(grid) {
    const h0 = grid[0] || [], h1 = grid[1] || [];
    const n = Math.max(h0.length, h1.length);
    const out = [];
    for (let c = 0; c < n; c++) {
      const a = h0[c] || '', b = h1[c] || '';
      out.push(a === b ? a : (a + ' ' + b).trim());
    }
    return out;
  }

  function findCol(headers, ...words) {
    for (let c = 0; c < headers.length; c++) {
      if (words.every((w) => headers[c].indexOf(w) >= 0)) return c;
    }
    return -1;
  }

  // 主入口：整页 HTML → { 模型ID: { input, output, currency:'CNY', tier, note } }。
  // 只认「华北2（北京）」小节里的表。**小节边界用「下一个 <section 或 </section>」判**，
  // 不能非贪婪截到第一个 </section>——真页面里一个北京小节含多张表（主表 + 「更多模型」表，
  // 2026-12 实测 qwen4-max 恰在第二张表里），截短了会无声漏掉半页模型。
  // 页面结构变了（找不到任何北京段/表）→ 返回 {}，调用方据此报「页面结构可能已改版」而不是假成功。
  function parseAliyunPricing(html) {
    const out = {};
    const text = String(html || '');
    const secRe = /<section[^>]*id="(华北2-北京[^"]*)"[^>]*>/gi;
    let sec;
    while ((sec = secRe.exec(text))) {
      const rest = text.slice(secRe.lastIndex);
      const nextSec = rest.search(/<\/?section\b/i); // 小节到下一个 section 开/闭标签为止
      const body = nextSec >= 0 ? rest.slice(0, nextSec) : rest;
      const tableRe = /<table\b[^>]*>([\s\S]*?)<\/table>/gi;
      let tb;
      while ((tb = tableRe.exec(body))) {
        const grid = tableGrid(tb[0]);
        if (grid.length < 2) continue; // 至少表头 + 一行数据
        const headers = headerNames(grid);
        const cModel = findCol(headers, '模型');
        let cIn = findCol(headers, '输入单价', '文本'); // Omni 表：文本/图片/视频列
        if (cIn < 0) cIn = findCol(headers, '输入单价');
        if (cIn >= 0 && headers[cIn].indexOf('缓存') >= 0) cIn = -1; // 缓存命中价不是输入价
        let cOut = findCol(headers, '输出单价', '非思考');
        if (cOut < 0) cOut = findCol(headers, '输出单价', '文本'); // Omni 表：多模态文本出
        if (cOut < 0) cOut = findCol(headers, '输出单价');
        const cTier = findCol(headers, 'Token', '范围') >= 0 ? findCol(headers, 'Token', '范围') : findCol(headers, 'Token', '数');
        if (cModel < 0 || cIn < 0 || cOut < 0 || cIn === cOut) continue; // 认不出的表整张跳过（不猜列）
        // 数据起点：第二行若也是表头（含「模式」「单价」这类词且首格不是模型 id）就再从第三行起。
        // 真页面两种表头都有：单行（千问Max 主表）与双行（思考/非思考 colspan）——写死 r=2 会漏单行表首行。
        let start = 1;
        const row1 = grid[1] || [];
        if (!modelIdOf(row1[cModel] || '') && /单价|模式|模型|Token/.test(row1.join(' '))) start = 2;
        for (let r = start; r < grid.length; r++) {
          const row = grid[r];
          const id = modelIdOf(row[cModel] || '');
          if (!id || Object.prototype.hasOwnProperty.call(out, id)) continue; // 首档语义：同模型只取第一次
          const input = priceOf(row[cIn] || '');
          const output = priceOf(row[cOut] || '');
          if (input === null || output === null) continue; // 解析不出不编价
          const tier = cTier >= 0 ? String(row[cTier] || '').trim() : '';
          out[id] = {
            input, output, currency: 'CNY', tier,
            note: '官方同步（华北2原价' + (tier ? '，' + tier + ' 档' : '') + '；折扣/缓存/Batch 未计）',
          };
        }
      }
    }
    return out;
  }

  return { PAGE_URL, parseAliyunPricing, tableGrid, priceOf, modelIdOf, cellText };
});
