// src/main/egress.js — 出网台账：**一次真发出去的请求一行**，与「调试模式」解耦
//
// 起因（一条已经存在的缺口，不是新需求）：本机要回答「这个应用到底往外发过什么」，今天只有一条路 ——
// 打开设置里的「调试模式」，然后看 <userData>/debug/*.json。而 debugMode 默认是**关**的，于是：
//   · 关着的时候，磁盘上**一个字都没有**：发过几次、发给了谁、哪个会话、多大、带没带图，全查不到
//     （chat-service.js 里那两处写调试日志的入口都以 `if (params.debugMode) return` 开头）；
//   · 打开的时候，落下来的是**请求体原文** —— 那是「第二个明文库」（工具参数里就是整份文件内容），
//     所以用户只能二选一：要么没有痕迹，要么把内容再抄一份到盘上。这个二选一本身就是设计错误。
//
// 本模块给第三条路：**只记「发过什么形状的请求」，不记内容**。
//   · 记：时间 / 种类 / 请求号 / 会话 / 接口 / **主机名** / 模型 / 轮次 / 消息条数 / 图片张数 /
//         工具个数 / 请求体字节数 / **内容指纹（sha256 前 16 位）** / 工具输出掩码当时是开还是关。
//   · 不记：正文、系统提示词、工具参数、密钥、URL 的 query（query 里可能带 token）。
//   · 指纹的用处：想在**不存正文**的前提下核对「就是这一份内容出网了」，把手上那份算一遍即可；
//     顺手也是「同一个请求重试了几次」的对账键（同 rid 的行数 = 真发出去的次数）。
//
// 为什么必须与 debugMode 解耦：留痕这件事的价值全在「出事之前就已经在记」。
// 用户不会为了防患而常年开着调试模式（那等于常年把正文再抄一份到磁盘上）。
//
// 三条纪律（照抄 stream-log.js 那一套，取证代码自己有毛病比没有更糟）：
//   ① **只增不改、永不删除**：append-only，一行一条；到 512KB **封卷另起新卷**
//      （egress.log.1、.2、…，卷号只增，旧卷一个字节不动）。用户拍板（2026-12）：
//      审计与行为轨迹资料全部永久保存 —— 旧实现挪成 .1 会**覆盖上一份**，等于定期丢历史。
//      体积代价：台账只记形状，一行约 200 字节，重度使用一年也就几十 MB，换永久留痕值得。
//   ② **绝不抛错**：整块 try/catch 吞掉；调用点在 fetch 之前的发送链路上，台账写不进去
//      **绝不能**把用户的请求带走。
//   ③ **不记正文**：这是它存在的理由，不是可选项。测试里有一条把「正文里的哨兵串」拿去搜整个台账文件。
//
// 调用纪律（**与上面三条一样硬**）：调用点一律写 `egress.safeNote(() => ({ … }))`，**不要**用对象字面量
//   直接调 `note`（旧写法 `noteEgress({ … })` 已删，它并**没有**盖住这个洞，见下）。
//   为什么：护栏要挡的那件事发生在**调用点的实参求值**，不在本模块内部 —— `note({ imgs: countImageParts(m) })`
//   里那个 `countImageParts(...)` 在进入本模块任何一个 try 之前就求完了；它一抛（2026-09-23 那次就是
//   ReferenceError：名字从没定义过），异常从 fetch **之前**的发送链路上飞出去，被网络重试接住 → 用户看到
//   「请求失败」，而缺陷本身只是「台账少记一列」。传 thunk 才把「算形状」也圈进护栏里。
//   test/test-egress.js 里有两条钉着它：[B] 组（猴补 note 让它真炸 → 请求照样发出去）与
//   「thunk 里抛错也吞掉」（证明护栏包住的是**求值**，不只是 note 内部）。
//
// 关掉：环境变量 MINICHAT_EGRESS_LOG=0。**打包版默认也是开**（与 stream-log 相反 ——
// 那份是开发期取证，日志一开就记「谁停了谁」；这份是给用户的留痕）。
// 用户要清干净：设置 →「隐私与本地数据」→「清除运行日志」（logs/ 整目录，本台账在里面）。
// 与调试日志的区别（写在 localdata 的「这些东西都在哪儿」清单里，界面照它渲染）：
//   调试日志 = 请求/响应**原文**（含正文），开调试模式才有，保留期自动清；
//   出网台账 = 只有形状，一直有，一行一条，**任何一行都还原不出内容**。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const streamLog = require('./stream-log'); // safeNote 失败时只写一条 kind（与 EGRESS_NOTE_FAIL 同一去处）

let dir = null;
let file = null;
let on = true;

if (process.env.MINICHAT_EGRESS_LOG === '0') on = false;

const MAX_BYTES = 512 * 1024; // 到量封卷另起新卷（.1、.2、…），旧卷永不覆盖（审计资料永久保存，2026-12 用户拍板）

/* 封卷：找第一个空卷号再挪。旧实现 rename 到固定 .1 会**覆盖上一份** ——
   对「出网台账」这种审计资料等于定期丢历史，与「只增不改」的纪律矛盾。
   只认纯数字卷号；找不到空位（异常）就不挪、继续追加（宁可长一点，不丢历史）。 */
function rotateIfBig() {
  if (fs.statSync(file).size <= MAX_BYTES) return;
  for (let n = 1; n < 100000; n++) {
    const target = file + '.' + n;
    if (!fs.existsSync(target)) { fs.renameSync(file, target); return; }
  }
}

// 由 main.js 在 whenReady 里调用（与 localdata.init 同一处，userData 路径只能那时取）。
// 未初始化 → 全部接口静默 no-op（单测/脚本只加载本模块时不该炸）。
function init(userDataDir) {
  dir = userDataDir ? path.join(userDataDir, 'logs') : null;
  file = dir ? path.join(dir, 'egress.log') : null;
  return file;
}

function enabled() { return !!(on && file); }
function logPath() { return file; }

// 值里的空白/换行一律压平：台账是**一行一条**，一个换行就能把一条读成两条（而台账最怕读错）。
// 同时在 120 字符处截断 + 记明原长 —— 与调试日志的截断同一条纪律（静默截断最坏）。
function safe(v, max) {
  const s = String(v == null ? '' : v).replace(/[\s\u0000-\u001f]+/g, '_').trim();
  const lim = max || 120;
  return s.length > lim ? s.slice(0, lim) + '+(' + s.length + ')' : s;
}

// 只取主机名：URL 的 path/query 里可能有 token（阿里云 BSS 的签名就在 query 上）。
function hostOf(u) {
  try { return new URL(String(u)).host || '(no-host)'; } catch { return '(bad-url)'; }
}

/* 记一条。o 的字段都是可选的，缺了就不写那一段（宁可少一段，也不写一个空值让人误读）：
     kind       'chat' | 'title' | 'models' | 'balance'
     requestId  请求号（同一次对话的多轮/重试共享它）
     sessionId  会话 id
     providerId 接口（**真实生效的那个**：ipc.js 用 getProvider() 解析后注入的那一个 ——
               chat:start / session:summarize 两处注入 params，models:fetch / balance:fetch 两处走 meta；
               **不是**渲染层报上来的那个，渲染层传的可能失效或被漏传）
     url        完整地址（本模块只留它的 host）
     model      本轮模型（对账以服务器盖章为准的那一套另在 debug JSON 里，这里记请求侧）
     round      工具轮次
     msgs/imgs/tools  请求体形状（条数 / 图片 part 数 / 工具定义数）
     body       请求体字符串（**只拿来算字节数与指纹，本身不落盘**）
     maskToolOutput  工具输出掩码那一刻是开还是关（'on'/'off'）
   返回写下去的那一行（写失败返回 null）—— 单测据此断言，不必去读盘。 */
function note(o) {
  if (!enabled()) return null;
  try {
    const x = o || {};
    const body = typeof x.body === 'string' ? x.body : '';
    const parts = ['kind=' + safe(x.kind || 'other', 16)];
    if (x.requestId) parts.push('rid=' + safe(x.requestId, 60));
    if (x.sessionId) parts.push('sid=' + safe(x.sessionId, 60));
    if (x.providerId) parts.push('prov=' + safe(x.providerId, 60));
    if (x.url) parts.push('host=' + safe(hostOf(x.url), 80));
    if (x.model) parts.push('model=' + safe(x.model, 80));
    if (x.round) parts.push('round=' + parseInt(x.round, 10));
    if (Number.isFinite(x.msgs)) parts.push('msgs=' + x.msgs);
    if (Number.isFinite(x.imgs)) parts.push('imgs=' + x.imgs);
    if (Number.isFinite(x.tools)) parts.push('tools=' + x.tools);
    if (body) {
      parts.push('bytes=' + Buffer.byteLength(body));
      // 指纹：不存正文，也能核对「就是这一份内容出网了」；同 rid 的行数 = 真发出去的次数
      parts.push('sha=' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 16));
    }
    if (x.maskToolOutput === true || x.maskToolOutput === false) parts.push('toolmask=' + (x.maskToolOutput ? 'on' : 'off'));
    const line = new Date().toISOString() + ' EGRESS ' + parts.join(' ') + '\n';

    fs.mkdirSync(dir, { recursive: true });
    try { rotateIfBig(); } catch { /* 还不存在 / 被占用：继续往下写 */ }
    fs.appendFileSync(file, line);
    return line;
  } catch {
    return null; // 纪律②：台账写不进去，绝不影响调用方
  }
}

/* 调用点护栏：**参数是 thunk，不是对象字面量**（见文件头「调用纪律」）。
   这是唯一一处「把实参求值也圈进 try」的地方，所以记账一律走它 —— `note` 自己那句「绝不抛错」
   只管得到模块内部，管不到调用点。返回值与 `note` 相同（写失败 / 未初始化 → null）。

   ⚠ 这里**故意**走 `api.note`（导出对象上的那一位），不走函数名 `note` 的直接引用：
   单测靠「猴补 egress.note 让它真炸」来验这条护栏（test-egress [B] 组），走内部引用的话猴补打不到，
   那一组会变成**空转的绿灯**（而它恰恰是本模块最强的行为断言）。 */
function safeNote(thunk) {
  try {
    return api.note(typeof thunk === 'function' ? thunk() : thunk);
  } catch (e) {
    try { streamLog.log('EGRESS_NOTE_FAIL', String((e && e.message) || e)); } catch { /* 取证代码不许把主流程带走 */ }
    return null;
  }
}

// 只给单测用（清掉内存里的「已 init」状态，让下一个用例从干净状态开始）
function reset() { dir = null; file = null; on = process.env.MINICHAT_EGRESS_LOG !== '0'; }

/* ---------------- 台账查看器（2026-12「为什么我自己不可以读」） ----------------
   病灶：台账一直在记，但用户唯一的读法是「打开目录 → 记事本开生文件」，或者更糟 ——
   让 agent 读给他总结（一个为了「让你知道数据去了哪」而建的账本，读它最顺手的方式竟是
   把内容再喂一次模型，又制造一次出网）。批次 13 补了「打开目录」，只补到文件夹这一层；
   这里补「读」这一层：解析成结构化行给设置页的查看器。

   四条纪律（与 data:open-dir / localdata 同一套）：
   ① **只收卷号不收路径**：渲染层递整数 n（0=活卷，1..=封卷），路径由本模块拼；
      卷号必须是纯数字且文件存在，绝不 join 用户输入的其它段。
   ② **只读**：不写不删不改；台账的 append-only 纪律不因查看器松动。
   ③ **读失败要说话**：ok:false + 原因（未初始化 / 没有这一卷），不静默回空表 ——
      「空表」与「读不到」是两件事，混在一起等于骗用户「没发过请求」。
   ④ **解析不丢行**：认不出的行也回（raw 原文 + fields:{}），宁可让用户看见一行怪东西，
      也不许查看器悄悄吞掉一条出网记录（审计工具自己丢账比没有更糟）。

   体积护栏：单卷封顶 MAX_BYTES(512KB)+一条，全量解析也就几千行；但仍设 MAX_ROWS=5000
   兜底（被外部工具灌大的卷不至于把 IPC 撑爆），截断时 truncated:true 明说。
   排序：**新行在前**（用户问的是「刚才发了什么」，不是「装机第一天发了什么」）。 */
const VIEW_MAX_ROWS = 5000;
const EGRESS_VOL_RE = /^egress\.log(\.(\d{1,5}))?$/;

// 列出所有卷（活卷 + 封卷），按卷号升序；只认严格文件名模式，别的一概不列。
function volumes() {
  if (!dir) return [];
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of ents) {
    if (!e.isFile()) continue;
    const m = EGRESS_VOL_RE.exec(e.name);
    if (!m) continue;
    const n = m[2] ? parseInt(m[2], 10) : 0;
    let size = 0;
    try { size = fs.statSync(path.join(dir, e.name)).size; } catch { continue; }
    out.push({ vol: n, name: e.name, bytes: size });
  }
  out.sort((a, b) => a.vol - b.vol);
  return out;
}

/* 解析一行 → { time, fields, raw }。格式真源是本文件 note()：
   `<ISO时间> EGRESS key=value key=value …`。值里不会有空格（safe() 已把空白压成 _），
   所以按空格切段、每段第一个 = 分界即可；rid/sid 等值里含 = 也切得对（只劈第一个）。 */
function parseLine(line) {
  const raw = String(line || '');
  const m = /^(\S+) EGRESS(?: (.*))?$/.exec(raw.trim());
  if (!m) return { time: '', fields: {}, raw };
  const fields = {};
  for (const seg of (m[2] || '').split(' ')) {
    if (!seg) continue;
    const i = seg.indexOf('=');
    if (i <= 0) continue; // 无 = 或空键：跳过这一段，但 raw 仍完整保留
    fields[seg.slice(0, i)] = seg.slice(i + 1);
  }
  return { time: m[1], fields, raw };
}

// 读一卷。vol：0=活卷 egress.log，n≥1=封卷 egress.log.n。返回 { ok, vol, rows, total, truncated }。
function readVolume(vol) {
  if (!dir || !file) return { ok: false, error: '出网台账未初始化' };
  // 只收整数或**纯数字串**（'0/../x' 这类带路径段的一律拒 —— parseInt 会把它读成 0，
  // 虽然拼不出越界路径，但「非法输入被静默当合法」正是本仓反复栽的形状，测试钉着）
  const n = Number.isInteger(vol) ? vol : (/^\d{1,5}$/.test(String(vol)) ? parseInt(vol, 10) : NaN);
  if (!Number.isInteger(n) || n < 0 || n > 99999) return { ok: false, error: '卷号必须是 0..99999 的整数（0=当前卷）' };
  const p = n === 0 ? file : file + '.' + n;
  if (!fs.existsSync(p)) return { ok: false, vol: n, error: n === 0 ? '还没有台账（本机还没发过请求，或台账被关了）' : '没有第 ' + n + ' 卷' };
  let text;
  try { text = fs.readFileSync(p, 'utf8'); }
  catch (e) { return { ok: false, vol: n, error: '读不出来：' + String((e && e.message) || e) }; }
  const lines = text.split('\n').filter((l) => l.trim());
  const rows = [];
  // 从尾往头取（新行在前），到 VIEW_MAX_ROWS 封顶
  for (let i = lines.length - 1; i >= 0 && rows.length < VIEW_MAX_ROWS; i--) rows.push(parseLine(lines[i]));
  return { ok: true, vol: n, rows, total: lines.length, truncated: lines.length > rows.length };
}

const api = { init, note, safeNote, enabled, logPath, reset, MAX_BYTES, volumes, readVolume, parseLine, VIEW_MAX_ROWS };
module.exports = api;
