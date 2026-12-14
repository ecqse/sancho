// src/shared/denylist.js — 「用户点名不许碰的位置」唯一真源（UMD / 纯函数、无 IO、无状态）
//
// 与 sensitive.js 的分工（刻意两份，不是两把尺）：
//   · sensitive.js 回答「这条路径**看起来**是不是钥匙」—— 形态启发式，内置表，read_file 降级确认；
//   · 本文件回答「这条路径是不是**用户自己点名**不许碰的」—— 不是启发式，是用户的明确意志。
//     命中一律硬拒：读也拒（用户原话「哪怕是读」），没有确认条豁免、没有会话级信任、没有一次性放行。
//     要解除只有一条路：用户去设置里把那条规则删掉。
//
// 判定语义（每条规则）：
//   · 规则按 path.resolve 归一（相对路径按 workspace 解析；盘符/UNC 绝对路径原样）；
//   · 命中 = 目标路径与规则**相等**，或落在规则**目录之内**（前缀 + 分隔符边界，
//     `D:\private` 不会误伤 `D:\private2`）；大小写不敏感（Windows 语义，与 validatePath 同口径）；
//   · 只做字符串层判定（不 realpath —— 软链绕过由 validatePathIn 的双层校验兜住：
//     链到根外的本来就拒；链到根内被禁位置的，字符串前缀照样命中）。
//
// ⚠ 诚实边界（与 command-paths / doctype-guard 同款声明）：
//   命令/脚本通道的提取是启发式（绝对路径明写才抓得到）；相对路径按 cwd=workspace 解析能多抓一批，
//   但变量拼接、base64、运行时才成形的位置抓不到 —— 这道闸挡的是「点名/直写被禁位置」，
//   不是沙箱。真正的硬边界仍是「不给它的工作目录里就别放那个东西」。
//
// 两处用（同 sensitive.js 的 UMD 手法）：
//   · 主进程 tools.js require（执行侧硬拒：文件工具 + run_command/run_script 文本扫描）
//   · 渲染层确认条（可选预告；判定权威在主进程，渲染层不算可信）
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoDenylist = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // 归一：反斜杠统一、去尾分隔符（盘符根 `D:\` 保留）、折叠重复分隔符与 `.`、解析 `..`。
  // 相对路径按 base（workspace）拼成绝对；base 为空时相对路径无法定位 → 返回空串（调用方跳过该条）。
  function normalize(p, base) {
    let s = String(p == null ? '' : p).trim();
    if (!s) return '';
    s = s.replace(/\//g, '\\');
    const isAbs = /^[A-Za-z]:\\/.test(s) || /^\\\\/.test(s);
    if (!isAbs) {
      const b = String(base == null ? '' : base).trim().replace(/\//g, '\\');
      if (!/^[A-Za-z]:\\/.test(b) && !/^\\\\/.test(b)) return ''; // 没有可解析的根：不猜
      s = b.replace(/\\+$/, '') + '\\' + s;
    }
    // 折叠 `.` 与 `..`（字符串层；不碰磁盘）。
    // 锚段不可被 `..` 弹出：盘符路径的锚是 `D:`，UNC 的锚是 `\\server\share` 两段 ——
    // `D:\a\..\..\..` 归一为 `D:\`（盘符根），不许弹成空串或别的盘。
    const unc = s.startsWith('\\\\');
    const parts = s.split('\\').filter((x) => x !== '' && x !== '.');
    const drive = !unc && /^[A-Za-z]:$/.test(parts[0] || '') ? 1 : 0;
    const anchor = unc ? 2 : drive; // UNC 前两段（server/share）/ 盘符一段
    const out = [];
    for (const seg of parts) {
      if (seg === '..') { if (out.length > anchor) out.pop(); continue; }
      out.push(seg);
    }
    let r = out.join('\\');
    if (unc) r = '\\\\' + r;
    // 盘符裸段补根分隔符（`D:` → `D:\`）；去尾分隔符，但 `D:\`（盘符根）保留 —— 禁一个盘 = 那个盘全禁
    if (drive && r.length === 2) r += '\\';
    if (r.length > 3) r = r.replace(/\\+$/, '');
    return r;
  }

  // 规则列表归一（去空、去重；base = workspace）。返回归一后的字符串数组。
  function normalizeRules(rules, base) {
    const list = Array.isArray(rules) ? rules : [];
    const out = [];
    const seen = new Set();
    for (const r of list) {
      const n = normalize(r, base);
      if (!n) continue;
      const k = n.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(n);
    }
    return out;
  }

  // 目标路径是否命中被禁位置。p 可以是相对路径（按 base 解析）。
  // 返回命中的那条规则（原文归一形）；未命中返回 ''。
  function hitOf(p, rules, base) {
    const target = normalize(p, base);
    if (!target) return '';
    const t = target.toLowerCase();
    for (const r of normalizeRules(rules, base)) {
      const rl = r.toLowerCase();
      const root = rl.endsWith('\\') ? rl : rl + '\\';
      if (t === rl || t === rl.replace(/\\+$/, '') || t.startsWith(root)) return r;
    }
    return '';
  }

  function isDenied(p, rules, base) {
    return !!hitOf(p, rules, base);
  }

  // 命令/脚本文本扫描：明写的绝对路径逐条判（调用方喂提取器，保持本文件无依赖）。
  // extractor: (text) => string[]（主进程用 commandPaths.absPathsIn）。
  // 返回 [{path, rule}]。相对路径不在这里判（提取器只认绝对路径 —— 诚实边界见文件头）。
  function textHits(text, rules, base, extractor) {
    const out = [];
    if (typeof extractor !== 'function') return out;
    let paths = [];
    try { paths = extractor(String(text == null ? '' : text)) || []; } catch { return out; }
    for (const p of paths) {
      const rule = hitOf(p, rules, base);
      if (rule) out.push({ path: p, rule });
    }
    return out;
  }

  return { normalize, normalizeRules, hitOf, isDenied, textHits };
});
