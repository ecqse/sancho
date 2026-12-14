// localdata.js — 「本地数据」的清点与清理（隐私批次 2 的保留期 + 批次 3 的设置页总览）
//
// 为什么单独一个模块：调试日志的保留期、以及设置页那份「本地数据总览 + 一键清理」，说的是同一件事 ——
// 这个应用在自己家里（userData/）留了哪些副本、各占多大、用户怎么自己清干净。写两处必然走样。
//
// 四条纪律：
//   ① **只枚举与删除，绝不读会话正文**。清理孤儿图片靠 store 里的结构化 blobRef（与 store-doctor
//      blobs-gc 同口径，且共用 blobs.listFiles 这一份实现），不扫字符串正文 —— 工具结果里可能恰好
//      含 "data:image" 字样（read_file 读到的 styles.css 就有），扫它等于把用户的文件当图片列表。
//   ② 删除只碰「明确归属本应用的文件名模式」：debug/*.json、blobs 白名单与 .tmp、
//      store.json 本体之外一切以 store. 开头的副本（.bak / .bak-* / .bak-pre-blobs / store.backup-*.json / .tmp），
//      但 store.db / -wal / -shm 活库三件除外（db 真源不是备份，见 isStoreCopy）。
//      userData 目录里别的东西（models-cache.json、lockfile、用户的杂项）一概不动。
//   ③ 「看」的出口也不越界（批次 13）：打开目录只认固定的几个 key（OPEN_DIRS），**不收路径** ——
//      渲染层能递进主进程的东西不该包含「打开任意目录」这种原语。
//   ④ 与 store-doctor 的护栏对齐：store 里 0 条图片引用、磁盘上却有一堆图 = 「store 回落 DEFAULTS」
//      的签名 → 拒绝清空，让用户显式走 `node tools/store-doctor.js blobs-gc --yes --force`。
//
// 谁在什么时候调：
//   · main.js whenReady → init(userData) 之后 applyRetention → pruneCopies（保存期限，只删旧的）
//   · ipc.js 的 data:* 通道（设置页的清理动作 + 打开目录，全部由用户点击触发）
//   · chat-service.js 取 debug 目录（写调试 JSON 的唯一落点也在那里）
const fs = require('fs');
const path = require('path');
const blobs = require('./blobs');
const retention = require('./retention'); // 保存期限的档位与分界线（清单第 5 条）：纯函数都在那边

let root = null;

// 由 main.js 在 whenReady 里调用（store.init 之后）。未初始化时全部接口返回「不可用」而不是抛错 ——
// 单测可能只加载本模块，不该因此炸掉调用方。
function init(userDataDir) {
  root = userDataDir || null;
  return root;
}
function rootDir() { return root; }
function storePath() { return root ? path.join(root, 'store.json') : null; }
function debugDir() { return root ? path.join(root, 'debug') : null; }
function logsDir() { return root ? path.join(root, 'logs') : null; }
// 大工具输出外置（安全批次第 4 步）：<userData>/tool-outputs/<sha256>.json。
// 与 debug/ 同性质：里面是工具结果的**未掩码原文**（掩码发生在 ipc 的 maskToolResults，
// 在外置之后）—— 所以总览/清理/保留期都必须管它（DATA_PLACES 按 sensitive:true 登记）。
function toolOutputsDir() { return root ? path.join(root, 'tool-outputs') : null; }
function cachePath() { return root ? path.join(root, 'models-cache.json') : null; }

// 备份/半成品：迁移前的老格式副本、损坏时改名的副本、store-doctor 的时间戳备份，以及原子写留下的 .tmp。
// 注意这几个都是**完整明文快照**（迁移备份尤其：那是图片外置之前的老格式，含全部会话正文）。
// 为什么改成「宽松认领」（隐私批次 8 修正，原缺陷确定性可复现）：旧版只认
// `store.backup-[0-9T:.-]+\.json` —— 字符类不含字母，于是两类真实存在的副本在总览里**看不见、也删不掉**：
//   · 历史遗留的 `store.json.bak-11245`（实测 29.1MB / 12 会话 / 110 处内嵌图）；
//   · 旧脚本留下的 `store.backup-before-slim.json`（4.6MB / 5 会话 / 164 条消息 / 7 张内嵌图）。
// 两份都是完整明文对话，却因为后缀带字母被判为 false：用户把设置页四个清理钮全点一遍，它们仍在磁盘上。
// 现在口径是「store.json 本体之外，名字以 `store.` 开头的一切」——见 isStoreCopy。宁可多列一行让用户
// 自己判断，也不留一份界面之外的明文副本。store-doctor 等外部引用仍走 BACKUP_RE。
const BACKUP_RE = /^(store\.json\.bak(-[\w.-]+)?(\.tmp)?|store\.backup-.+\.json(\.tmp)?)$/;
const STORE_MAIN = 'store.json';
// 「本应用写的 store 副本」唯一判据（总览 + 删除 + store-doctor 共用一份，避免第二份实现走样）
// ⚠ store.db / store.db-wal / store.db-shm **不是备份，是活库本体**（db 真源模式，见 store-db.js）。
//   旧口径「store. 开头一律算副本」会把正在用的 SQLite 真源当备份列出来、一键删掉 ——
//   e2e 实测：全新 db 真源 profile 里点「删除迁移备份」，确认框列着 store.db，删完真源就没了。
//   这三个名字在这里显式排除（宁可少删一个真备份，也不能把活库当副本）。
const LIVE_DB = /^store\.db(-wal|-shm)?$/i;
function isStoreCopy(name) {
  return name !== STORE_MAIN && !LIVE_DB.test(name) && /^store\./i.test(name);
}

function errText(e) { return e && e.message ? e.message : String(e); }
function sizeOf(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}
function sum(list) { return list.reduce((a, x) => a + (x.size || 0), 0); }

// 单层枚举（不递归）：本模块要列表的都是平铺目录；递归枚举是 blobs/ 的事，走 blobs.listFiles
function listFiles(dir, filter) {
  const out = [];
  if (!dir) return out;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (!e.isFile()) continue;
    if (filter && !filter(e.name)) continue;
    const p = path.join(dir, e.name);
    let st = null;
    try { st = fs.statSync(p); } catch { continue; }
    out.push({ name: e.name, path: p, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

// store 里所有被引用的图片文件名（走结构化 blobRef，不扫字符串正文 —— 与 store-doctor 同口径）
function referencedBlobNames(sessions) {
  const names = new Set();
  const walk = (v) => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (v.blobRef) { const n = blobs.fileNameOf(v.blobRef); if (n) names.add(n); }
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(sessions || []);
  return names;
}

/* ---------------- 总览（只读） ---------------- */

/* opts（2026-12「开设置慢」第三刀，可选，老调用一字不变）：
   · counts {sessions,messages}：调用方（ipc data:summary）已从 store.sessionCountsLite 拿到
     轻量计数时递进来 —— 这里不再遍历会话数组（占位行的 messages=[] 会把条数数成 0）。
   · refsKnown=false：懒路下没读正文，图片引用集**未知**。此时绝不拿空引用集算孤儿
     （那会把在用的图全报成孤儿，用户照着点「清理」就是删图库 —— orphanReport 的护栏防的
     正是这个形状）。blobs.referenced/orphans/orphanBytes 回 null，界面显示「点开清理时清点」；
     真正的孤儿判定仍在 data:orphan-blobs（那条路走 sessionsFull 真引用）。 */
function summary(sessions, opts) {
  const o = opts || {};
  const refsKnown = o.refsKnown !== false;
  const list = Array.isArray(sessions) ? sessions : [];
  let messages = 0;
  for (const s of list) if (s && Array.isArray(s.messages)) messages += s.messages.length;

  const sp = storePath();
  const bf = blobs.listFiles();
  const refs = refsKnown ? referencedBlobNames(list) : null;
  const orphan = refsKnown ? bf.files.filter((f) => !refs.has(f.name)) : null;
  const df = listFiles(debugDir(), (n) => n.endsWith('.json'));
  const lf = listFiles(logsDir());
  const to = listFiles(toolOutputsDir(), (n) => /^[0-9a-f]{64}\.json$/.test(n));
  const bk = listFiles(root, (n) => isStoreCopy(n));
  const cp = cachePath();

  const mt = df.map((f) => f.mtimeMs).filter((n) => Number.isFinite(n));
  return {
    ready: !!root,
    root,
    store: {
      path: sp, exists: !!sp && fs.existsSync(sp), bytes: sizeOf(sp),
      sessions: o.counts ? o.counts.sessions : list.length,
      messages: o.counts ? o.counts.messages : messages,
      blobsReferenced: refs ? refs.size : null,
    },
    blobs: {
      dir: blobs.rootDir(), files: bf.files.length, bytes: sum(bf.files),
      referenced: refs ? refs.size : null,
      orphans: orphan ? orphan.length : null, orphanBytes: orphan ? sum(orphan) : null,
      tmp: bf.tmp.length, tmpBytes: sum(bf.tmp),
    },
    // 调试日志：第二个明文库（原始 SSE + 请求体），保留期与「清除」按钮就是冲它来的
    debug: {
      dir: debugDir(), files: df.length, bytes: sum(df),
      oldest: mt.length ? Math.min(...mt) : null, newest: mt.length ? Math.max(...mt) : null,
    },
    logs: { dir: logsDir(), files: lf.length, bytes: sum(lf) },
    toolOutputs: { dir: toolOutputsDir(), files: to.length, bytes: sum(to) },
    backups: { files: bk.length, bytes: sum(bk), names: bk.map((f) => f.name).sort() },
    cache: { path: cp, exists: !!cp && fs.existsSync(cp), bytes: sizeOf(cp) },
  };
}

/* ---------------- 「这些东西都在哪儿」说人话清单（清单第 4 条） ----------------
   summary() 给的是**数字**（几份、多大），它答不了用户真正在问的那句 ——「这里面到底是什么？」
   于是这类说明只能靠在界面上手写一段，而手写的那段必然与实现走样（本仓反复栽在这上面，见陷阱 55）。
   这里把「里面是什么 / 什么时候写 / 怎么清」也做成**一份真源**，界面照它渲染。

   单测钉着两条判据：① 每条的名字/说明/时机/清法都非空、不许出现 undefined；② **覆盖面**——
   每个 summary() 报的位置都必须被这份清单解释到（`sumKeys`）。新加一处数据存放点却忘了解释它，
   测试就红 —— 「有数字没解释」正是用户抱怨的那件事。

   `sensitive` = 里面**含对话正文**（或含对话正文的整份快照）。这一个布尔决定界面上的小标记，
   也是用户判断「哪几份必须清」的依据。

   ⚠ 下面四条文案是**纯文本**：渲染层用 textContent 贴上去，不解析 markdown。
     所以这里不许出现 `**` 这类标记 —— 它会原样显示成一串星号（单测里有一道护栏钉着，
     因为这种错「眼睛不盯着界面就看不见」）。 */
const DATA_PLACES = [
  {
    sumKeys: ['store'], openKey: 'store', sensitive: true,
    name: '对话内容本体（store.json）',
    what: '你打的字、模型回的字、工具调用与结果、以及全部设置。当前这份是明文（图片在 blobs/，'
      + '历史加密开着时只有会话历史那一段是密文）。',
    when: '每次发消息、改设置、点保存时更新。',
    how: '设置页「删除全部会话」只删对话、留下设置；要连设置一起清就走「清除全部副本并退出」再删整个目录。',
  },
  {
    sumKeys: ['blobs'], openKey: 'blobs', sensitive: true,
    name: '图片（blobs/）',
    what: '你贴进来的图、工具产出的图。文件名是内容哈希，所以从名字看不出内容，但也无法反推删的是哪张。',
    when: '贴图或工具出图的那一刻写入；此后只被引用，不再改写。',
    how: '「清理孤儿图片」只删没有任何会话引用的那些；删掉会话之后，它的图会变成孤儿，再清一次才是真删。',
  },
  {
    sumKeys: ['debug'], openKey: 'debug', sensitive: true,
    name: '调试日志（debug/）',
    what: '每次请求与响应的原文副本 —— 包括工具调用的参数，也就是模型要写进文件的那整份内容。'
      + '它就是同一份内容的第二份明文拷贝：开启调试模式后，会话里有的东西这里也有，只是分成许多小文件。',
    when: '只在设置里打开「调试模式」时才写（默认关）。单段正文的截断上限也在设置里。',
    how: '默认永久保存。要收敛就在「保存期限」选一个档位（全部副本共用那一个旋钮），或点「清除调试日志」立刻清光。',
  },
  {
    sumKeys: ['logs'], openKey: 'logs', sensitive: false,
    name: '运行日志（logs/）',
    what: '只记事件：流什么时候开始/停止/被中止、掩码了几处凭证、哪个开关被关掉，不含对话正文，也不含密钥。'
      + '同一目录里还有一份出网台账（egress.log）：一次真发出去的请求一行 —— 时间、种类（聊天 / 标题 / '
      + '模型列表 / 余额）、主机名、模型、请求体字节数与内容指纹。它同样不含正文，而且一直在记，'
      + '与「调试模式」开不开无关（关着调试模式时，它是磁盘上唯一的出网痕迹）。',
    when: '应用运行时自动写；两个文件各自到 512KB 就封卷另起新卷（.1、.2、…），旧卷永不覆盖、永不自动删除。',
    how: '审计资料：永久保存，「保存期限」任何档位都不清它。要清只有显式点「清除运行日志」（logs/ 整个目录，全部卷一起清掉）。',
  },
  {
    sumKeys: ['toolOutputs'], openKey: 'toolOutputs', sensitive: true,
    name: '工具输出副本（tool-outputs/）',
    what: '太大的工具结果（命令输出、测试日志等）整份存在这里，对话里只留首尾预览和一个引用。'
      + '文件名是内容哈希。里面是未掩码原文 —— 与调试日志同一性质：会话里有的工具输出，这里也有完整一份。',
    when: '单条工具结果超过 8KB 时自动写入；模型需要全文时按引用分页读回。',
    how: '设置页「清除工具输出副本」；「保存期限」非永久档也会按档位清旧的。清掉后旧对话里的引用会读不到（预览仍在）。',
  },
  {
    sumKeys: ['backups'], openKey: 'root', sensitive: true,
    name: '明文备份快照（store.json.bak / store.backup-*.json）',
    what: '升级迁移、损坏改名、工具备份时留下的整库完整快照：含全部对话，'
      + '而且老格式（图片外置之前）连图片都嵌在里面。',
    when: '只在迁移或出错时产生，平时不会有。',
    how: '设置页「删除迁移备份」（认的是「store.json 之外一切以 store. 开头的文件，但 store.db 活库三件除外」，与总览同一份判据）。',
  },
  {
    sumKeys: ['cache'], openKey: 'store', sensitive: false,
    name: '模型列表缓存（models-cache.json）',
    what: '只是从接口拉回来的模型名字列表，不含对话内容。',
    when: '点「获取列表」时写入。',
    how: '没有专用按钮：删掉即可，下次「获取列表」会重建（在数据目录里手删，或等它被覆盖）。',
  },
];

// 清单本体（含 sumKeys —— 只给单测与内部用，不往渲染层递）
function describe() {
  return DATA_PLACES.map((p) => ({
    name: p.name, what: p.what, when: p.when, how: p.how,
    sensitive: !!p.sensitive, openKey: p.openKey,
  }));
}

/* ---------------- 「打开目录」出口（批次 13，只读） ----------------
   总览把每个目录的份数与体积都数出来了（「debug 0 份 0B」「logs 2 份 431B」），却没有任何一条路能把
   它们打开看一眼 —— 与批次 2 的教训（「有开关没出口」）同形，只是这次缺的不是「清」而是「看」：
   卡片上那几行数字，用户能做的只有把它们删掉。「清」比「看」严重得多，出口该先补「看」。

   两条取舍：
     · **收 key 不收 path**。渲染层在威胁模型里不算可信（模型输出、会话标题都会流进 DOM），收 path
       等于给它一个「打开任意目录」的原语：用户点一下就把 C:\Users\…\.ssh 摊在资源管理器里。
       key → 目录的映射只此一处（localdata 是 userData 下所有路径的单一事实源，ipc.js 连拼接都不做）。
     · **目录不存在时不回落到上层目录**。debug/ 在还没开调试模式时根本不存在；回落到 userData 会让
       用户以为「这就是 debug 目录」，看到的却是 store.json 与那几个明文备份 —— 打开一个错的地方，
       比明说「还没有这个目录」更糟。所以返回 ok:false + 原因，渲染层照原样显示。
   root 与 store 都指 userData 本体：store.json 是单文件，它的「所在目录」就是根目录。 */
const OPEN_DIRS = {
  root: () => rootDir(),
  store: () => rootDir(),
  blobs: () => blobs.rootDir(),
  debug: () => debugDir(),
  logs: () => logsDir(),
  toolOutputs: () => toolOutputsDir(),
};

function dataDir(key) {
  if (!root) return { ok: false, error: '本地数据未初始化' };
  const k = typeof key === 'string' ? key : '';
  // 用 hasOwnProperty 而不是 OPEN_DIRS[k]：否则 `constructor` / `__proto__` 这类键会摸到原型链上的东西
  if (!Object.prototype.hasOwnProperty.call(OPEN_DIRS, k)) return { ok: false, key: k, error: '未知的目录名：' + k };
  const p = OPEN_DIRS[k]();
  if (!p) return { ok: false, key: k, error: '该目录当前没有路径（相关模块未初始化）' };
  if (!fs.existsSync(p)) return { ok: false, key: k, path: p, exists: false, error: '还没有这个目录（本机还没写过这类文件）' };
  return { ok: true, key: k, path: p, exists: true };
}

/* ---------------- 调试日志：清空（设置页的显式按钮） ----------------
   这里**没有**「保留期」函数了（2026-12 用户拍板：「能合并成一个吗，不然每次找要找 2 个地方」）。
   原来有一个 pruneDebug({keepFiles,keepDays})：份数 + 天数取交集的细档，与下面的 pruneCopies
   （保存期限档位）同时管同一批 debug/*.json，还要「取更严的那个」—— 用户想收敛得去两个地方找。
   现在调试日志只由 pruneCopies 的档位管，细档连同它的两个设置字段一起拆掉。
   老库里的 debugKeepFiles/debugKeepDays 从此没人读 = 死字段，**不需要迁移**就等效永久。 */

/* 保存期限（清单第 5 条）：按档位把**副本**清一遍 —— 调试日志、明文备份、工具输出副本。
   判据统一是**文件修改时间**（mtime）：这几类都是「写一次就不再动」的快照，mtime 就是它的年龄。
   （会话历史不在这里：它要用户另外点头，而且落盘要经 store，那一半在 main.js 的 applyRetention 里。）

   **logs/（运行日志 + 出网台账）不在清理范围内**（2026-12 用户拍板：审计与 agent 行为轨迹
   资料全部永久保存）。出网台账与生命周期日志是审计资料，任何档位都不碰；要清只有用户
   显式点「清除运行日志」那一条路。桶保留 logs 键（removed 恒 0），界面与报告的形状不变。

   三条与「宁可少删」有关的具体做法：
     · 永久档 → **一条都不碰**，并返回 skipped:true —— 界面据此能分清「没找到旧文件」与「根本没让它删」；
     · mtime 读不出来（NaN / 缺失）→ **保留**（`f.mtimeMs < cutoff` 对 NaN 恒假，正好是我们要的方向）；
     · 单个文件删除失败（被占用等）→ 计入 failed 继续往下走，其余照删，失败数照样报给用户。

   **这是唯一的自动清理入口**（2026-12 合并）：调试日志此前另有一套份数/天数细档，两套规则
   管同一批文件、还要「取更严的那个」，用户得去两个地方找 —— 现在细档已拆，只认这一个档位。
   只删更旧的，所以重复跑没有副作用（幂等）。 */
function pruneCopies(opts) {
  const tier = retention.normalize(opts && opts.tier);
  const cutoff = retention.cutoffOf(tier, opts && opts.now);
  const empty = { debug: { files: 0, removed: 0, bytes: 0, failed: 0 }, logs: { files: 0, removed: 0, bytes: 0, failed: 0, protected: true }, backups: { files: 0, removed: 0, bytes: 0, failed: 0 } };
  if (cutoff === null) {
    return { ok: true, tier, days: 0, cutoff: null, skipped: true, buckets: empty, removed: 0, bytes: 0, failed: 0 };
  }
  if (!root) {
    return { ok: false, tier, days: retention.daysOf(tier), cutoff, skipped: true, buckets: empty, removed: 0, bytes: 0, failed: 0, error: '本地数据未初始化' };
  }
  const jobs = [
    ['debug', debugDir(), (n) => n.endsWith('.json')],
    // logs/ 有意缺席：运行日志与出网台账是审计资料，永久保存（见函数头）。桶在下面补零。
    ['toolOutputs', toolOutputsDir(), (n) => /^[0-9a-f]{64}\.json$/.test(n)],
    ['backups', root, (n) => isStoreCopy(n)],
  ];
  const out = { ok: true, tier, days: retention.daysOf(tier), cutoff, skipped: false, buckets: { logs: { files: 0, removed: 0, bytes: 0, failed: 0, protected: true } }, removed: 0, bytes: 0, failed: 0 };
  for (const [name, dir, filter] of jobs) {
    const b = { files: 0, removed: 0, bytes: 0, failed: 0 };
    let files = [];
    try { files = listFiles(dir, filter); } catch { b.failed++; }
    b.files = files.length;
    for (const f of files) {
      if (!(typeof f.mtimeMs === 'number' && f.mtimeMs < cutoff)) continue;
      try { fs.unlinkSync(f.path); b.removed++; b.bytes += f.size || 0; } catch { b.failed++; }
    }
    out.buckets[name] = b;
    out.removed += b.removed;
    out.bytes += b.bytes;
    out.failed += b.failed;
  }
  return out;
}

// 设置页「清除调试日志」：删光 debug/*.json（用户显式动作，不走保留期规则）
function clearDebug() {
  const dir = debugDir();
  if (!dir) return { ok: false, error: '本地数据未初始化' };
  const files = listFiles(dir, (n) => n.endsWith('.json'));
  let removed = 0;
  let bytes = 0;
  for (const f of files) {
    try { fs.unlinkSync(f.path); removed++; bytes += f.size; } catch {}
  }
  return { ok: true, removed, bytes, files: files.length };
}

// 设置页「清除工具输出副本」（安全批次第 4 步）：删光 tool-outputs/ 下的内容哈希文件。
// 与 clearDebug 同款：用户显式动作，不走保留期规则。清掉后旧对话里的 spill_ref 会读不到
// （预览仍在对话里）—— 这是有意的：这份副本本来就是「可再生的缓存」，不是用户数据本体。
function clearToolOutputs() {
  const dir = toolOutputsDir();
  if (!dir) return { ok: false, error: '本地数据未初始化' };
  const files = listFiles(dir, (n) => /^[0-9a-f]{64}\.json$/.test(n));
  let removed = 0;
  let bytes = 0;
  for (const f of files) {
    try { fs.unlinkSync(f.path); removed++; bytes += f.size; } catch {}
  }
  return { ok: true, removed, bytes, files: files.length };
}

// 设置页「删除迁移备份」：store.json 本体之外一切 store.*（.bak / .bak-* / .bak-pre-blobs /
// store.backup-*.json / .tmp）。口径与总览同一份判据 isStoreCopy。
function clearBackups() {
  if (!root) return { ok: false, error: '本地数据未初始化' };
  const files = listFiles(root, (n) => isStoreCopy(n));
  let removed = 0;
  let bytes = 0;
  const names = [];
  for (const f of files) {
    try { fs.unlinkSync(f.path); removed++; bytes += f.size; names.push(f.name); } catch {}
  }
  return { ok: true, removed, bytes, names };
}

// 设置页「清除运行日志」：logs/ 下的全部运行日志与出网台账（含所有封卷 .1/.2/…）。
// 隐私批次 2 的教训（「有开关没出口」）在这一格重演过：总览数了 logs 的份数与体积，却没有对应按钮。
// 这些是审计资料：自动清理**永不碰它们**（保存期限任何档位都不清，封卷只增不覆盖），
// 用户想清干净时，这个显式按钮是唯一出口。
function clearLogs() {
  const dir = logsDir();
  if (!dir) return { ok: false, error: '本地数据未初始化' };
  const files = listFiles(dir);
  let removed = 0;
  let bytes = 0;
  for (const f of files) {
    try { fs.unlinkSync(f.path); removed++; bytes += f.size; } catch {}
  }
  return { ok: true, removed, bytes, files: files.length };
}

/* 设置页「一键清干净并退出」：把本应用在 userData 里留的**副本**一次清掉 ——
   调试日志（第二个明文库）、运行日志、备份/半成品（完整明文快照）、孤儿图片。
   **不动 store.json 本体**：那是用户的数据，删它属于「删除全部会话」的语义（两颗按钮各管一件事）。
   每步各自 try：任一步失败不影响其余，失败项进 errors（宁可部分成功并说清楚，也不要整批回滚）。 */
function clearAll(sessions) {
  const out = { ok: true, debug: null, logs: null, toolOutputs: null, backups: null, blobs: null, errors: [] };
  try { out.debug = clearDebug(); } catch (e) { out.errors.push('debug: ' + errText(e)); }
  try { out.logs = clearLogs(); } catch (e) { out.errors.push('logs: ' + errText(e)); }
  try { out.toolOutputs = clearToolOutputs(); } catch (e) { out.errors.push('toolOutputs: ' + errText(e)); }
  try {
    const rep = orphanReport(sessions);
    out.blobs = rep.refused ? { ok: false, refused: true, error: rep.reason } : removeOrphans(rep);
  } catch (e) { out.errors.push('blobs: ' + errText(e)); }
  try { out.backups = clearBackups(); } catch (e) { out.errors.push('backups: ' + errText(e)); }
  if (out.errors.length) out.ok = false;
  return out;
}

/* ---------------- 孤儿图片（浏览 / 清理） ---------------- */

// 预览：把「引用 vs 磁盘」摊开，并给出与 store-doctor 同款的安全判定。**不删任何东西。**
function orphanReport(sessions) {
  const refs = referencedBlobNames(sessions);
  const { files, tmp } = blobs.listFiles();
  const orphans = files.filter((f) => !refs.has(f.name));
  // 护栏：一条引用都没有、磁盘上却成堆的图 —— 那是 store 读失败回落 DEFAULTS 的签名（CODEMAP 陷阱 20）。
  // 应用内更危险：store.get() 真回落时界面看着「会话都没了」，用户顺手点「清理孤儿图片」就会把图库清空。
  const refused = refs.size === 0 && orphans.length > 3;
  return {
    dir: blobs.rootDir(),
    referenced: refs.size,
    files: files.length,
    fileBytes: sum(files),
    orphans: orphans.map((f) => ({ name: f.name, path: f.path, size: f.size })),
    orphanBytes: sum(orphans),
    tmp: tmp.map((f) => ({ name: f.name, path: f.path, size: f.size })),
    tmpBytes: sum(tmp),
    refused,
    reason: refused
      ? 'store.json 里一条图片引用都没有，磁盘上却有 ' + orphans.length + ' 张图 —— 这多半是会话库没能读出来，'
        + '清下去会把整个图库当孤儿删掉。请先确认会话还在（或先备份 store.json）；确实要清空图库，'
        + '请完全退出应用后跑 node tools/store-doctor.js blobs-gc --yes --force。'
      : '',
  };
}

// 真删：孤儿 + 半成品 .tmp，并把空掉的桶目录一并收走（留着无害，但下次总览会看着像还有东西）
function removeOrphans(report) {
  if (!report) return { ok: false, error: '缺少清点结果' };
  if (report.refused) return { ok: false, error: report.reason, refused: true };
  const victims = (report.orphans || []).concat(report.tmp || []);
  let removed = 0;
  let bytes = 0;
  let failed = 0;
  const buckets = new Set();
  for (const f of victims) {
    try {
      fs.unlinkSync(f.path);
      removed++;
      bytes += f.size || 0;
      buckets.add(path.dirname(f.path));
    } catch { failed++; }
  }
  for (const d of buckets) {
    try { if (d !== blobs.rootDir() && !fs.readdirSync(d).length) fs.rmdirSync(d); } catch {}
  }
  return { ok: true, removed, bytes, failed, candidates: victims.length };
}

// 给 ipc 用的一步到位版本（清点 + 删除）：读的是主进程内存态会话（store.get().sessions）
function gcOrphans(sessions) {
  const report = orphanReport(sessions);
  if (report.refused) return { ok: false, error: report.reason, refused: true, report };
  const r = removeOrphans(report);
  return Object.assign(r, { report });
}

module.exports = {
  init, rootDir, storePath, debugDir, logsDir, toolOutputsDir, cachePath, BACKUP_RE, isStoreCopy, dataDir,
  listFiles, referencedBlobNames,
  summary, describe, DATA_PLACES,
  pruneCopies, clearDebug, clearLogs, clearToolOutputs, clearBackups, clearAll,
  orphanReport, removeOrphans, gcOrphans,
  errText,
};
