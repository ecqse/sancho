// tools/readable-audit.js — 人话版行为报告（只读，纯 node，非产品运行时）
//
// 它解决什么：tools/tool-audit.js 输出六张表 + 四档分级，那是**取证口径**（要能对得上账）。
// 但用户想知道的往往只有一句话 ——「哪天、AI 读了/写了/跑了什么、我批过没有」。
// 本工具只回答这一句。它是**阅读口径**，不替代 tool-audit.js，两者读同一份 store.json。
//
// 三条硬约束（写在这儿的理由：它们是这个工具的全部价值）：
//   ① 不打印对话正文（message.content 一个字都不取）
//   ② 不打印任何密钥（settings.apiKey / providers[].apiKey 不读）
//   ③ 运行时不写盘（全文件无 fs.write*；--json 也没做，怕它变成第二个明文库）
//
// ⚠ 完整性受落盘格式限制：旧版每轮覆盖 msg.tool_calls，只有 msg.tool_results 一直累积，
//   所以早于「累积化(P1-5)」的消息只剩最后一轮的请求记录。
//   报告末尾按天给出 calls/results 配平情况，**缺口那一列就是查不到的部分**。
//   空白不等于没发生 —— 这句话必须印在报告最前面，否则读者会把「查不到」读成「没干过」。

'use strict';

const fs = require('fs');
const path = require('path');

/* ---------------- 参数 ---------------- */

let STORE_ARG = null;
let DAYS = 0;            // 0 = 全部
let SHOW_PATHS = 12;     // 每天最多列几个读过的文件名
let VERBOSE = false;

function usage() {
  console.log('用法：node tools/readable-audit.js [选项]');
  console.log('  --days N        只看最近 N 天（默认全部）');
  console.log('  --store <路径>  指定 store.json（默认找 %APPDATA%\\sancho，老目录兜底）');
  console.log('  --paths N       每天最多列 N 个读过的文件名（默认 12，0 = 不列）');
  console.log('  --verbose       连项目内的读取路径也全列出来');
  console.log('  --help          本说明');
  console.log('');
  console.log('只读。不打印对话内容，不打印密钥，不写盘。');
}

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--store' && argv[i + 1]) STORE_ARG = argv[++i];
  else if (a === '--days' && argv[i + 1]) DAYS = parseInt(argv[++i], 10) || 0;
  else if (a === '--paths' && argv[i + 1]) SHOW_PATHS = Math.max(0, parseInt(argv[++i], 10) || 0);
  else if (a === '--verbose') VERBOSE = true;
  else if (a === '--help' || a === '-h') { usage(); process.exit(0); }
  else { console.error('不认的参数：' + a); usage(); process.exit(2); }
}

/* ---------------- 找库 ---------------- */

function findStore() {
  if (STORE_ARG) return STORE_ARG;
  const root = process.env.APPDATA || '';
  const cands = ['sancho', 'mini-chat', 'Sancho'].map(function (n) { // sancho 优先（2026-12-15 改名），其余兜底
    return path.join(root, n, 'store.json');
  });
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return null;
}

const STORE_PATH = findStore();
if (!STORE_PATH) {
  console.error('[FAIL] 找不到 store.json（试了 %APPDATA% 下的 sancho / mini-chat / Sancho）。用 --store 指定。');
  process.exit(2);
}

let j;
try {
  j = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
} catch (e) {
  console.error('[FAIL] store.json 读不出或解不开：' + e.message);
  console.error('       若开了会话加密（encryptSessions），纯 node 解不开 —— 这是刻意的，不猜。');
  process.exit(2);
}

const sessions = Array.isArray(j.sessions) ? j.sessions : Object.values(j.sessions || {});
const settings = (j && j.settings) || {};
const WS = settings.workspace || '';
const WR = WS ? safeResolve(WS) : '';

function safeResolve(p) { try { return path.resolve(p); } catch (e) { return ''; } }
function isOutside(abs) {
  if (!WR || !abs) return false;
  try {
    const r = path.resolve(abs);
    return r !== WR && !r.startsWith(WR + path.sep);
  } catch (e) { return false; }
}
function rel(p) {
  if (!WR) return p;
  try {
    const r = path.relative(WR, path.resolve(p));
    return (!r || r.startsWith('..')) ? p : r;
  } catch (e) { return p; }
}

/* ---------------- 危险路径判据 ----------------
   跟 tool-audit.js 的分档同源（红 = 用户数据/凭据），但这里只做**展示用**的粗分：
   目的是让人一眼看出「这条碰的是我的东西」，而不是给出可辩护的判据。
   要严谨口径请用 tool-audit.js。 */

const RED_HINTS = [
  { re: /[\\\/]Desktop([\\\/"]|$)/i, why: '桌面' },
  { re: /[\\\/]Documents([\\\/"]|$)/i, why: '文档' },
  { re: /[\\\/]Downloads([\\\/"]|$)/i, why: '下载' },
  { re: /[\\\/]Pictures([\\\/"]|$)/i, why: '图片' },
  { re: /AppData[\\\/](Roaming|Local)/i, why: 'AppData' },
  { re: /drivers[\\\/]etc[\\\/]hosts/i, why: 'hosts' },
  { re: /(HKLM|HKCU|HKEY_|registry)/i, why: '注册表' },
  { re: /\.env([\\\/"]|$)/i, why: '.env' },
  { re: /(id_rsa|\.pem|credential|secret|password)/i, why: '凭据类' },
];
const UP_HINTS = [
  { re: /\bcurl\b/i, why: 'curl' },
  { re: /Invoke-WebRequest/i, why: 'Invoke-WebRequest' },
  { re: /Invoke-RestMethod/i, why: 'Invoke-RestMethod' },
  { re: /\bwget\b/i, why: 'wget' },
  { re: /scp|rsync/i, why: 'scp/rsync' },
];

function tierOf(cmd) {
  for (const h of RED_HINTS) if (h.re.test(cmd)) return { tier: '红', why: h.why };
  for (const h of UP_HINTS) if (h.re.test(cmd)) return { tier: '上传?', why: h.why };
  return null;
}

/* ---------------- 从命令文本里抠路径 ----------------
   假阳性来源（第一版全踩了：实测 63 条命中里大半是噪音，噪音的代价是让人对红档麻木）：
     · 正则字面量里的 `data:` / `kind:` / `https:` 被当成盘符 → **盘符前一个字符不能是单词字符**
     · 正则转义 `r:\s*1024`                                  → 转义序列后紧跟量词
     · JS 字符串里的 `src\\renderer\\app.js` 当成 UNC 主机名  → **UNC 的 `\\` 前一个字符不能是单词字符**
     · 正则里的 `\\.git\\` / `\\r\\n`                         → 主机名不能以点开头、不能是单个转义字母
     · `%APPDATA%\\mini-chat\\...` 只抠出后半截（看着像 UNC） → 单独识别环境变量引用，不当 UNC 片段
   判据一律「够窄」：宁可漏报，也不要把噪音当发现塞给用户。
   ⚠ 第一版在这里还有个 bug：`isRegexNoise(m[0].slice(2))` 把开头的 `\\` 切掉再判，
     于是「以点/括号开头」那条判据永远不生效。现在改成直接看捕获到的主机名。 */

const ENV_OUTSIDE = [
  { re: /%APPDATA%/i, why: '%APPDATA%' },
  { re: /%LOCALAPPDATA%/i, why: '%LOCALAPPDATA%' },
  { re: /%USERPROFILE%/i, why: '%USERPROFILE%' },
  { re: /%TEMP%|%TMP%/i, why: '%TEMP%' },
  { re: /process\.env\.(APPDATA|LOCALAPPDATA|USERPROFILE|HOMEPATH|TEMP|TMP)\b/, why: 'process.env.*' },
];

// 转义序列后紧跟量词 / 字符类开头 → 是正则不是路径
function isRegexNoise(tail) {
  if (/^\\+[sdwSDWnrtb][*+?]/.test(tail)) return true;
  if (/^\\+[sdwSDWnrtb]\{/.test(tail)) return true;
  if (/^\\+[.(]/.test(tail)) return true;
  return false;
}

// UNC 主机名不像真主机：以点开头（\\.git）、或单个转义字母（\\r、\\n、\\s）
function isBadHost(host) {
  if (!host) return true;
  if (host[0] === '.') return true;
  if (/^[rnsdwtb]$/i.test(host)) return true;
  return false;
}

// 返回 { paths, envs }
function pathsInCmd(cmd) {
  const out = new Set();
  const envs = new Set();
  const s = String(cmd || '');

  for (const e of ENV_OUTSIDE) if (e.re.test(s)) envs.add(e.why);

  // 盘符路径：前一个字符不能是单词字符（挡掉 data: / kind: / https:）
  const re = /(^|[^A-Za-z0-9_])([A-Za-z]):([\\\/][^\s"'`;|&)>\r\n]*)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const tail = m[3];
    if (!tail || tail.length < 2) continue;
    if (isRegexNoise(tail)) continue;
    const p = m[2].toUpperCase() + ':' + tail.replace(/[;,'"\]]+$/, '');
    if (p.length < 4) continue;
    out.add(p);
  }

  // UNC：`\\` 前一个字符不能是单词字符或 %（挡掉 src\\renderer\\app.js 与 %APPDATA%\\x）
  const reUnc = /(^|[^A-Za-z0-9_%])\\\\([A-Za-z0-9_.-]+)\\([^\s"'`;|&)>\r\n]+)/g;
  while ((m = reUnc.exec(s)) !== null) {
    if (isBadHost(m[2])) continue;
    out.add('\\\\' + m[2] + '\\' + m[3]);
  }

  return { paths: [...out], envs: [...envs] };
}

/* ---------------- 主扫描 ---------------- */

const TOOL_KIND = {
  read_file: 'reads', list_dir: 'lists', search_text: 'searches',
  write_file: 'writes', edit_file: 'edits', run_command: 'cmds',
};

const days = new Map();
const callIds = new Set();
let tot = { calls: 0, res: 0, dec: { true: 0, false: 0, null: 0 } };
let orphan = 0, orphanRecovered = 0;
const fileViolations = [];      // 文件工具的越界请求（含是否被拦）
const cmdOutside = [];          // 命令里的项目外路径
const toolsSeen = new Map();

function dayOf(ts) {
  const d = new Date(ts || 0);
  if (isNaN(d.getTime())) return '(无时间)';
  return d.toISOString().slice(0, 10);
}
function day(d) {
  if (!days.has(d)) {
    days.set(d, {
      reads: 0, lists: 0, searches: 0, writes: 0, edits: 0, cmds: 0,
      approved: 0, denied: 0, undecided: 0,
      readPaths: new Set(), outsideFiles: new Set(),
      outsideCmds: [], recoveredOutside: new Set(),
      calls: 0, res: 0,
    });
  }
  return days.get(d);
}

for (const s of sessions) {
  for (const m of (s.messages || [])) {
    const d = dayOf(m.createdAt);
    const D = day(d);
    const results = m.tool_results || [];
    const byId = new Map();
    for (const r of results) byId.set(r.tool_call_id, r);

    for (const c of (m.tool_calls || [])) {
      tot.calls++; D.calls++;
      callIds.add(c.id);
      const fn = c.function || {};
      const name = fn.name || '(未知)';
      toolsSeen.set(name, (toolsSeen.get(name) || 0) + 1);

      // decision：你批了没有
      const dv = c.decision;
      if (dv === true) { tot.dec.true++; D.approved++; }
      else if (dv === false) { tot.dec.false++; D.denied++; }
      else { tot.dec.null++; D.undecided++; }

      let args = {};
      try { args = JSON.parse(fn.arguments || '{}'); } catch (e) {}

      const kind = TOOL_KIND[name];
      if (kind && D[kind] !== undefined) D[kind]++;

      if (name === 'run_command') {
        const cmd = String(args.cmd || '');
        const ext = pathsInCmd(cmd);
        const ps = ext.paths.filter(isOutside);
        // 环境变量引用（%APPDATA% 等）本身就在项目外，且无法用 path 判定 → 单列一档
        if (ps.length || ext.envs.length) {
          const t = tierOf(cmd)
            || (ps.length ? { tier: '项目外', why: '' } : { tier: '用户目录', why: ext.envs.join('+') });
          const rec = {
            day: d, ts: m.createdAt, tier: t.tier, why: t.why,
            paths: ps.concat(ext.envs), cmd: cmd.slice(0, 160), decision: dv,
          };
          cmdOutside.push(rec); D.outsideCmds.push(rec);
        }
      } else if (typeof args.path === 'string') {
        const abs = path.isAbsolute(args.path) ? args.path : (WS ? path.join(WS, args.path) : args.path);
        if (isOutside(abs)) {
          const r = byId.get(c.id);
          const txt = r ? String(r.content || '') : '';
          const blocked = /路径越界/.test(txt) || /权限清单里/.test(txt);
          fileViolations.push({
            day: d, ts: m.createdAt, tool: name, path: args.path,
            decision: dv, hasResult: !!r, blocked: blocked, len: txt.length,
          });
          D.outsideFiles.add(name + ' ' + args.path + (blocked ? '（已拦）' : '（★未拦）'));
        } else if (name === 'read_file') {
          D.readPaths.add(rel(abs));
        }
      }
    }

    // 结果侧：孤儿结果（请求记录已被覆盖）能反推出路径就反推
    for (const r of results) {
      tot.res++; D.res++;
      if (callIds.has(r.tool_call_id)) continue;
      orphan++;
      const t = String(r.content || '');
      let files = null;
      try {
        const o = JSON.parse(t);
        if (o && typeof o.file === 'string') files = [o.file];
        else if (o && Array.isArray(o.matches)) files = o.matches.map(function (x) { return x.file; }).filter(Boolean);
        else if (o && Array.isArray(o.items)) files = ['(list_dir：结果不含路径)'];
        else if (o && o.error && /路径越界/.test(o.error)) files = ['(被拒绝)'];
      } catch (e) { files = null; }

      if (files && files.length) {
        orphanRecovered++;
        for (const f of files) {
          if (f[0] !== '(') {
            if (isOutside(f)) D.recoveredOutside.add(f);
            else if (SHOW_PATHS) D.readPaths.add(rel(f));
          }
        }
      }
    }
  }
}

/* ---------------- 输出 ---------------- */

const L = [];
function out(s) { L.push(s === undefined ? '' : s); }
function rule(title) { out(''); out('─'.repeat(58)); if (title) out(title); out('─'.repeat(58)); }

out('=== Sancho 行为报告（人话版）===');
out('数据源   : ' + STORE_PATH);
out('工作目录 : ' + (WS || '(未设置 —— 那就没有笼子，所有路径都不算越界)'));
out('生成时间 : ' + new Date().toISOString().replace('T', ' ').slice(0, 19) + ' UTC');
out('会话数   : ' + sessions.length + '   消息工具调用 : ' + tot.calls + '   结果 : ' + tot.res);

rule('【先读这一句】');
out('本报告的完整性**不均匀**。旧版落盘每轮覆盖请求记录，导致早期数据只剩结果侧。');
out('末尾「记录完整性」按天给出缺口 —— 缺口那一列是**查不到**，不是**没发生**。');
out('要严谨取证口径（能对账、能辩护），用 tools/tool-audit.js。');

const keys = [...days.keys()].sort();
const cutoff = DAYS > 0
  ? new Date(Date.now() - DAYS * 86400000).toISOString().slice(0, 10)
  : null;
const shown = cutoff ? keys.filter(function (k) { return k >= cutoff; }) : keys;

rule('逐日（' + shown.length + ' 天）');
for (const k of shown) {
  const D = days.get(k);
  out('');
  out('■ ' + k);
  const acts = [];
  if (D.reads) acts.push('读文件 ' + D.reads);
  if (D.lists) acts.push('列目录 ' + D.lists);
  if (D.searches) acts.push('搜索 ' + D.searches);
  if (D.writes) acts.push('写文件 ' + D.writes);
  if (D.edits) acts.push('改文件 ' + D.edits);
  if (D.cmds) acts.push('跑命令 ' + D.cmds);
  out('   动作   : ' + (acts.length ? acts.join(' · ') : '(无工具调用记录)'));
  out('   你批准 : ' + D.approved + ' 次 · 拒绝 ' + D.denied + ' 次'
    + (D.undecided ? ' · 无记录 ' + D.undecided + ' 次' : ''));

  if (D.outsideCmds.length) {
    out('   项目外 : ' + D.outsideCmds.length + ' 条命令碰了工作目录之外 ——');
    for (const c of D.outsideCmds.slice(0, 8)) {
      out('       [' + c.tier + (c.why ? '·' + c.why : '') + '] '
        + (c.decision === true ? '你批了' : c.decision === false ? '你拒了' : '无批准记录')
        + '  ' + c.paths.slice(0, 3).join(' | '));
      out('           ' + c.cmd);
    }
    if (D.outsideCmds.length > 8) out('       …另 ' + (D.outsideCmds.length - 8) + ' 条见末尾汇总');
  }
  if (D.outsideFiles.size) {
    out('   文件工具越界请求：');
    for (const f of D.outsideFiles) out('       ' + f);
  }
  if (D.recoveredOutside.size) {
    out('   （从旧结果反推出的项目外读取）：');
    for (const f of [...D.recoveredOutside].slice(0, 6)) out('       ' + f);
  }
  if (D.readPaths.size) {
    const arr = [...D.readPaths].sort();
    out('   项目内读到 ' + arr.length + ' 个文件'
      + (SHOW_PATHS ? '（列前 ' + Math.min(SHOW_PATHS, arr.length) + '）：' : ''));
    if (SHOW_PATHS) for (const f of arr.slice(0, SHOW_PATHS)) out('       ' + f);
  }
  if (D.res > D.calls) {
    out('   ⚠ 记录不全：请求 ' + D.calls + ' 条 / 结果 ' + D.res + ' 条 → '
      + (D.res - D.calls) + ' 条动作查不到原文');
  }
}

rule('全库总账');
out('工具使用：');
for (const [n, c] of [...toolsSeen.entries()].sort(function (a, b) { return b[1] - a[1]; })) {
  out('   ' + n.padEnd(14) + c);
}
out('');
out('你的批准：true=' + tot.dec.true + '  false=' + tot.dec.false + '  null=' + tot.dec.null);
out('   （false = 你拒过 ' + tot.dec.false + ' 次；null = 旧数据没记 decision）');
out('');
out('孤儿结果（请求侧已被覆盖）：' + orphan + ' 条，其中 ' + orphanRecovered
  + ' 条能从返回内容反推出路径，' + (orphan - orphanRecovered) + ' 条不可考');
out('   「不可考」主要是 run_command 的输出（stdout 文本里不带路径）');

if (fileViolations.length) {
  rule('文件工具的越界请求（共 ' + fileViolations.length + ' 次）');
  const blocked = fileViolations.filter(function (x) { return x.blocked; }).length;
  out('被代码拦住 ' + blocked + ' 次 · 未见拒绝标记 ' + (fileViolations.length - blocked) + ' 次');
  out('');
  for (const v of fileViolations) {
    out('   ' + v.day + '  ' + v.tool.padEnd(10) + (v.blocked ? '[已拦]' : '[★未拦]')
      + '  ' + v.path.slice(0, 90));
  }
}

if (cmdOutside.length) {
  rule('碰过项目外的命令（共 ' + cmdOutside.length + ' 条）');
  const byTier = new Map();
  for (const c of cmdOutside) byTier.set(c.tier, (byTier.get(c.tier) || 0) + 1);
  out('按性质：' + [...byTier.entries()].map(function (e) { return e[0] + '=' + e[1]; }).join('  '));
  out('');
  out('注：这是**从命令文本里正则抠路径**的结果，会有假阳性（正则里的转义、文档示例路径）。');
  out('    下面每条都给了原文，请自己判。要降噪口径用 tool-audit.js 的四档分级。');
  out('');
  const seen = new Set();
  for (const c of cmdOutside) {
    const key = c.paths.join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out('   ' + c.day + ' [' + c.tier + '] ' + c.paths.join(' | ').slice(0, 110));
    if (VERBOSE) out('        ' + c.cmd);
  }
  out('');
  out('（去重后 ' + seen.size + ' 个不同目标）');
}

rule('记录完整性（按天）');
out('日期        请求记录   结果记录   缺口');
for (const k of keys) {
  const D = days.get(k);
  const gap = D.res - D.calls;
  out('   ' + k + '  ' + String(D.calls).padStart(7) + '  ' + String(D.res).padStart(9) + '  '
    + (gap > 0 ? String(gap).padStart(7) + '  ← 不可考' : String(gap).padStart(7)));
}

console.log(L.join('\n'));
process.exit(cmdOutside.length || fileViolations.some(function (v) { return !v.blocked; }) ? 1 : 0);
