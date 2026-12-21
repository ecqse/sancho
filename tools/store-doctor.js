// tools/store-doctor.js — 会话库体检与瘦身（一次性维护工具，输出纯 ASCII 以兼容 PS5 控制台）
//
// 真源感知（2026-12「用一会就卡」批次）：store.db meta.source='db' 时 **db 才是真源**，
// store.json 只是切真源那一刻的旧快照。report/export 只读真源；trim-tools/trim-reasoning
// 逐行写真源（复用 store-db.upsertRow 的空覆盖/合并闸与元数据列维护，不造第二把尺）。
// 其余写命令（set-workspace/archive/fix-tools/redact-secrets）仍只认 JSON 路 —— db 真源下
// 直接拒绝并说明（改旧快照 = 白改，应用根本不读它；这正是本批次要堵的坑）。
//
// 用法（在项目根目录，先完全退出 Sancho）：
//   node tools/store-doctor.js report                      体检：体积/会话/图片/工具结果占比（只读，安全；真源优先）
//   node tools/store-doctor.js set-workspace <path>        改 settings.workspace（拒绝指向仓库自身）
//   node tools/store-doctor.js export <sessionId|index>    完整导出某会话到桌面 JSON（保真，含图片 base64）
//   node tools/store-doctor.js trim-tools [KB]             截断历史 tool_results 正文到 KB（默认 4），渲染安全
//   node tools/store-doctor.js trim-reasoning [KB]         截断历史思考正文到 KB（默认 4）；只影响屏幕上的「思考」折叠块
//                                                          （reasoning 永不回发给 API，见函数头）
//   node tools/store-doctor.js archive <sessionId|index>   导出到桌面 + 从 store 移除该会话（回收体积）
//   node tools/store-doctor.js fix-tools                   补齐历史里悬空的 tool_calls 结果 + 丢弃孤儿 tool 消息
//   node tools/store-doctor.js check-wire                  只读校验：全部会话发出的请求里悬空 tool_call_id 是否为 0
//   node tools/store-doctor.js scan-secrets                只读清点：会话正文里「像凭证的串」有几处、在哪条会话、落在哪个字段（绝不回显明文）
//   node tools/store-doctor.js redact-secrets              预览：把上面那些命中换成 «redacted:<kind>» 会是什么样（DRY-RUN，不写盘）
//   node tools/store-doctor.js redact-secrets --yes        写盘清洗（须先完全退出 Sancho；写前自动备份）
//   node tools/store-doctor.js blobs-gc                    只读预览：userData/blobs 里没被任何会话引用的孤儿图片
//   node tools/store-doctor.js blobs-gc --yes [--force]    删除孤儿图片 + 半成品 .tmp（须先完全退出 Sancho）
//                                                          --force：连「store 引用数为 0」的极端情况也放行（见护栏说明）
//
// 安全：任何写操作前自动备份 store.json -> store.backup-<时间戳>.json；写用 tmp+rename 原子替换。
// 写操作必须先完全退出 Sancho：store.js 在退出时 flush 内存态，会覆盖磁盘上的改动。
// （blobs-gc --yes 改的是 blobs/ 不是 store.json，但同样要求先退出：运行中的实例可能刚写完 blob
//   还没落 store 引用——那时它看起来是孤儿，删掉就会让它随后落盘的引用指向不存在的文件。）
//
// 有意不做：**不在启动时自动回收孤儿 blob**。store 损坏时 store.js 的 load() 会回落 DEFAULTS，
// 那条路径之后再自动 GC 会把整个图库当孤儿删掉（CODEMAP 陷阱 20）。回收只走本脚本的显式命令
// blobs-gc（先预览、--yes 才删、store 读不到就直接放弃，绝不猜）。
// （图片外置本身已在应用内做完：作业 3 迁移 + 作业 4 三条入口直落 blobs，见 CODEMAP。）

const fs = require('fs');
const path = require('path');
const os = require('os');
const blobs = require('../src/main/blobs');
const secrets = require('../src/main/secrets'); // 模式表只许有一份（scan 与 redact 共用，见该文件头）
const storeDb = require('../src/main/store-db'); // db 真源路的行写原语（upsertRow：空覆盖/合并闸与元数据列同一份实现）

// —— 凭证扫描/清洗（隐私批次 9）——
// 为什么放在这里而不是应用里：真库 59MB × 9 条模式，在「打开设置」时扫一遍会把主进程卡住一下，
// 而卡片上只多一个数字。设置页只挂了一行指路（index.html），真数字与真清洗走这两个命令。
// scan-secrets 只读（不备份、不要求关窗）；redact-secrets 默认 DRY-RUN —— 与 blobs-gc 同一套规矩：
// 「先看清单、--yes 才动、动之前过 ensureClosed 闸门并备份」。
function whereLabel(where) {
  const order = ['content', 'reasoning', 'tool_results', 'tool_calls', 'other'];
  const parts = order.filter((k) => where && where[k]).map((k) => k + ' x' + where[k]);
  return parts.length ? parts.join(' ') : '-';
}

function printSecretRows(rows) {
  console.log('  idx   hits  where                           title');
  for (const r of rows) {
    if (!r.hits) continue;
    console.log('  ' + String(r.index).padStart(3) + '  ' + String(r.hits).padStart(5) + '  '
      + whereLabel(r.where).padEnd(30) + '  ' + String(r.title || '').slice(0, 32));
  }
}

function kindLabel(byKind) {
  return Object.keys(byKind).sort().map((k) => k + ' x' + byKind[k]).join('  ');
}

function cmdScanSecrets(s) {
  const rep = secrets.scanSessions(s.sessions || []);
  console.log('== secret scan (read-only: nothing is written) ==');
  console.log('store         : ' + STORE);
  console.log('sessions      : ' + (s.sessions || []).length + '  (text scanned: ' + kb(rep.scannedChars) + ' KB)');
  console.log('patterns      : ' + secrets.kindNames().join(', '));
  console.log('suspected     : ' + rep.total + ' hit(s) in ' + rep.sessionsWithHits + ' session(s)');
  if (rep.total) {
    console.log('by kind       : ' + kindLabel(rep.byKind));
    console.log('');
    printSecretRows(rep.sessions);
    console.log('');
    console.log('[FOUND] suspected credentials sit in the session text (see CODEMAP trap 49). Nothing was changed.');
    console.log('        next: node tools/store-doctor.js redact-secrets         (dry-run: shows exactly what would change)');
    console.log('              node tools/store-doctor.js redact-secrets --yes   (writes; backs up first; close Sancho first)');
    console.log('        note: masking only stops FUTURE copies - a credential that already left this machine');
    console.log('              (or already sits in an old backup) has to be rotated at the provider.');
  } else {
    console.log('\n[OK] no suspected credentials found.');
  }
  console.log('note: a hit is a SHAPE match (not proof the credential works). Overlapping shapes count once');
  console.log('      (pattern table order decides: `Bearer sk-…` is reported as openai-sk, not as two hits).');
}

function cmdRedactSecrets(s, doWrite) {
  const rep = secrets.maskSessions(s.sessions || []);
  const hitSessions = rep.sessions.filter((x) => x.hits).length;
  console.log('== secret redact (replacements become «redacted:<kind>») ==');
  console.log('store         : ' + STORE);
  console.log('suspected     : ' + rep.total + ' hit(s) in ' + hitSessions + ' session(s)');
  if (!rep.total) { console.log('\n[OK] nothing to redact.'); return; }
  console.log('by kind       : ' + kindLabel(rep.byKind));
  console.log('');
  printSecretRows(rep.sessions);
  if (!doWrite) {
    console.log('\n[DRY-RUN] nothing written. Re-run with --yes to write.');
    console.log('          --yes backs up store.json first, and refuses to run while this checkout has Sancho open');
    console.log('          (a running instance flushes its in-memory state on quit and would overwrite this change).');
    return;
  }
  ensureClosed('redact-secrets rewrites session text, and the running instance would overwrite it on quit.');
  console.log('\n[OK] backup -> ' + backup());
  writeStore(s);
  console.log('[OK] redacted ' + rep.total + ' hit(s) in ' + hitSessions + ' session(s)');
  console.log('     new store.json size: ' + kb(fs.statSync(STORE).size) + ' KB');
  console.log('     note: «redacted:<kind>» stays visible in the chat history on purpose - the model can see');
  console.log('           that something was removed there instead of silently reading a broken string.');
}

// sancho 优先（2026-12-15 目录改名），mini-chat 兜底 = 搬迁回退期/老机器。
// 写命令的 ensureClosed 闸门与 lockfile 提示都基于这个目录，必须跟 main.js 钉死的 userData 一致。
const APPDATA_ROOT = process.env.APPDATA || os.homedir();
const USERDATA = ['sancho', 'mini-chat'].map((n) => path.join(APPDATA_ROOT, n))
  .find((d) => fs.existsSync(path.join(d, 'store.json')) || fs.existsSync(path.join(d, 'store.db')))
  || path.join(APPDATA_ROOT, 'sancho');
const STORE = path.join(USERDATA, 'store.json');
const DBFILE = path.join(USERDATA, 'store.db');
const DESKTOP = path.join(os.homedir(), 'Desktop');

function die(msg) { console.error('[FAIL] ' + msg); process.exit(1); }

/* ---- 真源感知（2026-12「用一会就卡」批次）----
   store.db meta.source='db'（store.js loadFromDb 的准入判据，同一把尺）⇒ db 是真源，
   store.json 只是切真源那一刻的旧快照。此前本工具全部命令只认 JSON：在 db 真源机器上
   report 量的是三周前的旧库（读数撒谎），trim 写的是应用根本不读的快照（白改）。
   打开失败不装懂：返回 null，调用方回落 JSON 路并明说。 */
let dbTruth = null; // null=未判定；true=db 真源；false=JSON 真源/无 db
function dbIsTruth() {
  if (dbTruth !== null) return dbTruth;
  dbTruth = false;
  if (!fs.existsSync(DBFILE)) return false;
  if (!storeDb.open(USERDATA)) {
    console.log('[WARN] store.db exists but cannot be opened (' + storeDb.lastError() + '); falling back to store.json view.');
    return false;
  }
  dbTruth = storeDb.getMeta('source') === 'db';
  return dbTruth;
}
// db 真源下的整库视图（report/export/scan 这类只读消费方用）：行序即 ord，settings 原样。
// 任何一行解不开就 die —— 半份视图会让 report 的占比与 blobs-gc 的孤儿判定撒谎。
function readDbView() {
  const rows = storeDb.readAllRows();
  if (!rows) die('store.db read failed: ' + storeDb.lastError());
  const sessions = [];
  for (const r of rows) {
    let s = null;
    try { s = JSON.parse(r.payload); } catch { /* 下面统一 die */ }
    if (!s || typeof s !== 'object') die('store.db row payload is not plain JSON (id=' + r.id + ') - encrypted or corrupt; refusing to guess.');
    sessions.push(s);
  }
  let settings = {};
  try { settings = JSON.parse(storeDb.readSettingsRaw() || '{}'); } catch { settings = {}; }
  return { version: 3, settings, sessions };
}
// 写命令的 db 真源准入：加密态（整份密文/逐行密文）纯 node 解不开，一律拒绝（与 readStore 的 ENCRYPTED 闸同语义）
function dbWritableOrDie() {
  if (storeDb.getMeta('sessionsEnc')) die('sessions are ENCRYPTED in store.db (only the app can decrypt). Untick session-encryption in the app first.');
  if (storeDb.getMeta('encMode') === 'per-session') die('store.db rows are per-session ENCRYPTED (only the app can decrypt). Untick session-encryption in the app first.');
}

function readStore() {
  if (!fs.existsSync(STORE)) die('store.json not found: ' + STORE);
  let s = null;
  try { s = JSON.parse(fs.readFileSync(STORE, 'utf8')); }
  catch (e) { die('store.json parse error (do NOT write, fix by hand): ' + e.message); }
  // 会话历史加密（隐私批次 6）的闸门：开关开着时 store.json 里是 sessionsEnc（DPAPI 密文）+ sessions: []，
  // 纯 node 解不开。**必须在这里直接拒绝**，不能「看到 0 个会话就照常跑」——
  //   · 只读命令会谎报「没有会话」（用户据此以为历史没了）；
  //   · 写命令（trim-tools / archive / fix-tools）会把磁盘覆盖成「0 个会话」的明文版，
  //     等于把用户的加密历史整段删掉。
  if (s && typeof s.sessionsEnc === 'string' && s.sessionsEnc) {
    die('sessions are ENCRYPTED in this store.json (privacy batch 6: DPAPI/Keychain, only the app can decrypt).\n' +
        '         This tool is plain node: it can only see 0 sessions, and a write command would overwrite the\n' +
        '         encrypted history with an empty plaintext one.\n' +
        '         To do maintenance: in the app -> Settings -> Privacy & local data -> untick the session-encryption\n' +
        '         box, save, run this tool, then tick it back on.');
  }
  return s;
}

function backup() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  // db 真源：备份真源本体（JSON 快照是旧的，备它等于没备）。WAL 先收进主库再拷，备份才是完整库。
  if (dbIsTruth()) {
    const dst = path.join(USERDATA, 'store.backup-' + stamp + '.db');
    storeDb.close(); // checkpoint(TRUNCATE) + 关句柄；拷完重开
    fs.copyFileSync(DBFILE, dst);
    storeDb.open(USERDATA);
    return dst;
  }
  const dst = path.join(USERDATA, 'store.backup-' + stamp + '.json');
  fs.copyFileSync(STORE, dst);
  return dst;
}

function writeStore(s) {
  const tmp = STORE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8');
  fs.renameSync(tmp, STORE);
}

/* db 真源下「改完整库再写回」的写命令一律拒绝：它们只认 JSON 快照，改它 = 白改。
   trim 两条已单独走 db 逐行路（cmdTrimToolsDb/cmdTrimReasoningDb）；其余命令等有需要再逐条接。 */
function refuseDbWrite(cmd) {
  die('store.db is the source of truth on this machine; "' + cmd + '" only rewrites the stale store.json snapshot.\n' +
      '         The app would never read that change. Supported on db: report | export | trim-tools | trim-reasoning.');
}

// 写操作前的闸门：检测 Sancho 是否在运行（运行则退出时会 flush 覆盖改动）
// 判据：任意 exe 路径位于本仓库 node_modules 下的 electron 进程（主/渲染/gpu 同 exe，无法也不必区分——
// 只要有一个活着，退出时 store.js 的 flush 就会覆盖磁盘改动，一律挡住）
// note：给不提 store.json 的命令（blobs-gc）补一句「为什么它也要关窗」，别让用户看到不相关的理由
function ensureClosed(note) {
  const repo = path.resolve(__dirname, '..').toLowerCase();
  let running = false, detail = '';
  try {
    const { execSync } = require('child_process');
    // 只用 Get-Process + .Path，避开 CIM/WQL 在 -Command 字符串里的引号转义坑（曾因转义失效导致闸门被绕过）
    // 注意：PS 单引号字符串里反斜杠不是转义符，路径必须原样传入（不要加倍）
    // ⚠ 末尾 `; exit 0` 不可省（2026-12-01）：Get-Process 找不到进程时即使 -ErrorAction
    //   SilentlyContinue 也会把 $? 置 False，powershell.exe 据此以 **exit 1** 收场 ——
    //   execSync 把「没有 electron 在跑」（= 安全）误判成「探测失败」，再叠加 mtime<60s
    //   启发式就把 blobs-gc 的临时副本（刚写的 store.json）一律 BLOCKED。显式 exit 0 把
    //   「查完了，没有」与「powershell 真坏了」分开：后者仍会非零退出，走原来的从严兜底。
    const ps = "Get-Process electron -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.ToLower().Contains('" + repo + "') } | Select-Object -ExpandProperty Id; exit 0";
    const out = execSync('powershell -NoProfile -Command "' + ps + '"', { encoding: 'utf8' }).trim();
    const pids = out ? out.split(/\s+/).filter(Boolean) : [];
    running = pids.length > 0;
    detail = 'pids ' + pids.join(', ');
  } catch (e) {
    // 探测本身失败（powershell 不可用等）→ 一律视为不安全，退回 mtime 启发式且从严
    // db 真源看 store.db 的 mtime（JSON 快照可能三周没动，拿它判「刚写过」永远放行 = 闸门失效）
    const probeFile = dbIsTruth() ? DBFILE : STORE;
    const age = (Date.now() - fs.statSync(probeFile).mtimeMs) / 1000;
    if (age < 60) { running = true; detail = path.basename(probeFile) + ' written ' + age.toFixed(0) + 's ago; process probe failed: ' + e.message.split('\n')[0]; }
    else { console.log('[WARN] process probe failed (' + e.message.split('\n')[0] + '); falling back to mtime check.'); }
  }
  if (running) {
    console.log('[BLOCKED] Sancho is RUNNING (' + detail + ').');
    console.log('          Close the Sancho window completely, then re-run this command.');
    console.log('          Reason: store.js flushes in-memory state on quit and would overwrite this change.');
    if (note) console.log('          Also: ' + note);
    process.exit(2);
  }
  // lockfile 只作提示（崩溃后会残留，不能单独作为运行判据）
  const lock = path.join(USERDATA, 'lockfile');
  if (fs.existsSync(lock)) console.log('[hint] stale lockfile present (no electron process found in this repo) - safe to proceed.');
}

function msgBytes(m) {
  const c = typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length;
  const tr = Array.isArray(m.tool_results) ? JSON.stringify(m.tool_results).length : 0;
  const tc = Array.isArray(m.tool_calls) ? JSON.stringify(m.tool_calls).length : 0;
  const rs = typeof m.reasoning === 'string' ? m.reasoning.length : 0;
  return { c, tr, tc, rs, total: c + tr + tc + rs };
}

function kb(n) { return (n / 1024).toFixed(1); }

function cmdReport() {
  const dbMode = dbIsTruth();
  const s = dbMode ? readDbView() : readStore();
  const truthFile = dbMode ? DBFILE : STORE;
  console.log(dbMode ? '== store.db (source of truth) ==' : '== store.json ==');
  console.log('path          : ' + truthFile);
  // 刻度（2026-10-19 修）：原来写的是 kb(raw.length) —— raw 是 fs.readFileSync(..., 'utf8') 读出来的
  // **字符串**，`.length` 数的是**字符**，而中文一个字符占 3 个字节 ⇒ 真库 115,030,134 字节被报成
  // 「92.14 MB」，少算约 16%。后果不是数字难看，是**读数会骗人**：我拿它和 `dir` 的字节数一对比，
  // 差点把「两次读数差了 17MB」当成「跑着的实例把库改小了（疑似丢数据）」写进 HANDOFF ——
  // 陷阱 75 的同一个形状：刻度错了，读数就是错的。所以这里改用磁盘字节数（与 dir / 资源管理器一致），
  // 下面按字段摊开的明细**仍按字符计**（它要的是「谁占大头」这个比例，不是绝对字节），标题已标明单位。
  const diskBytes = fs.statSync(truthFile).size;
  console.log('size          : ' + kb(diskBytes) + ' KB  (' + (diskBytes / 1048576).toFixed(2) + ' MB)  [磁盘字节数]');
  if (dbMode) {
    // db 文件含空闲页（删行/截断后不缩文件），payload 合计才是「内容真有多大」——两个数都给，别让刻度骗人
    let payloadChars = 0;
    for (const sess of (s.sessions || [])) payloadChars += JSON.stringify(sess).length;
    console.log('payload total : ' + kb(payloadChars) + ' KB  [session rows JSON chars; the db FILE also holds free pages/WAL]');
    if (fs.existsSync(STORE)) {
      const st = fs.statSync(STORE);
      console.log('json snapshot : ' + kb(st.size) + ' KB, ' + st.mtime.toISOString().slice(0, 10) + '  [STALE snapshot - the app does not read it]');
    }
  }
  console.log('sessions      : ' + (s.sessions || []).length);
  console.log('workspace     : ' + JSON.stringify(s.settings.workspace || ''));
  console.log('model         : ' + (s.settings.model || '(none)'));
  const cwdN = process.cwd().replace(/[\\/]+$/, '').toLowerCase();
  const wsN = (s.settings.workspace || '').replace(/[\\/]+$/, '').toLowerCase();
  const wsSelf = wsN && wsN === cwdN;
  console.log('workspace==repo: ' + (wsSelf ? 'YES  <-- DANGER: tools can read repo source (app.js 90KB) into context' : 'no'));

  let imgBytes = 0, toolBytes = 0, textBytes = 0, reasonBytes = 0, tcBytes = 0, imgCount = 0;
  const perSess = [];
  for (const sess of (s.sessions || [])) {
    let sb = 0, simg = 0, stool = 0, simgc = 0;
    for (const m of (sess.messages || [])) {
      const b = msgBytes(m);
      sb += b.total; textBytes += b.c; toolBytes += b.tr; tcBytes += b.tc; reasonBytes += b.rs;
      if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part && part.type === 'image_url' && part.image_url && typeof part.image_url.url === 'string') {
            imgBytes += part.image_url.url.length; simg += part.image_url.url.length; imgCount++; simgc++;
          }
        }
      }
      if (Array.isArray(m.tool_results)) stool += JSON.stringify(m.tool_results).length;
    }
    perSess.push({ title: sess.title || '(untitled)', id: sess.id, bytes: sb, img: simg, imgc: simgc, tool: stool, msgs: (sess.messages || []).length });
  }

  console.log('\n== breakdown by field (unit = 字符数/1024，不是字节：中文 1 字符 ≈ 3 字节) ==');
  console.log('   （看比例用：谁占大头一目了然；绝对体积以上面那行磁盘字节数为准）');
  console.log('message content      : ' + kb(textBytes).padStart(9) + ' KB');
  console.log('  of which image b64 : ' + kb(imgBytes).padStart(9) + ' KB   (' + imgCount + ' images, ' + ((imgBytes / Math.max(1, textBytes)) * 100).toFixed(0) + '% of content)');
  console.log('tool_results         : ' + kb(toolBytes).padStart(9) + ' KB   <-- re-sent to API EVERY round while session active');
  console.log('tool_calls           : ' + kb(tcBytes).padStart(9) + ' KB');
  console.log('reasoning traces     : ' + kb(reasonBytes).padStart(9) + ' KB');

  console.log('\n== per session (sorted by 字符数) ==');
  perSess.sort((a, b) => b.bytes - a.bytes);
  perSess.forEach((x, i) => {
    console.log(String(i).padStart(2) + '. ' + kb(x.bytes).padStart(8) + ' KB  img ' + kb(x.img).padStart(7) + 'KB(' + String(x.imgc).padStart(2) + ')  tools ' + kb(x.tool).padStart(7) + ' KB  msgs ' + String(x.msgs).padStart(3) + '  ' + x.title.slice(0, 28));
  });
  console.log('\nnext: "export <index>" to back up a session, "archive <index>" to reclaim, "trim-tools [KB]" to shrink tool output.');
  console.log('note: store.json size = disk/boot/save cost only. TOKEN cost is driven by the ACTIVE session history');
  console.log('      (images + tool_results re-sent every round). That is fixed in app.js truncateHistory, not here.');
}

function resolveSession(s, key) {
  const list = s.sessions || [];
  const idx = Number(key);
  if (Number.isInteger(idx) && idx >= 0 && idx < list.length) return list[idx];
  const hit = list.find(x => x.id === key) || list.find(x => (x.title || '').includes(key));
  if (!hit) die('session not found for "' + key + '". Run: node tools/store-doctor.js report');
  return hit;
}

function cmdExport(s, key) {
  const sess = resolveSession(s, key);
  const safe = (sess.title || 'session').replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40);
  const dst = path.join(DESKTOP, 'minichat-export-' + safe + '.json');
  fs.writeFileSync(dst, JSON.stringify(sess, null, 2), 'utf8');
  console.log('[OK] exported session "' + (sess.title || '') + '"');
  console.log('     id   : ' + sess.id);
  console.log('     file : ' + dst + '  (' + kb(fs.statSync(dst).size) + ' KB)');
}
// export 的入口分流：真源优先（db 真源下导出旧快照 = 导出三周前的历史，用户以为备份了最新）
function cmdExportEntry(key) {
  cmdExport(dbIsTruth() ? readDbView() : readStore(), key);
}

/* 截断的**唯一实现**（trim-tools 与 trim-reasoning 共用）—— 两条命令的差别只在「截哪个字段」，
   而「截成什么样」这件事一旦写成两份，迟早一份记住原长度、另一份忘了（本仓的老毛病：第二份真源）。

   保留**头** limit 字节 + 一句标记；原始字节数**由调用方**记在自己的 trimmedFrom / reasoningTrimmedFrom 上
   （审计与界面据此能看出「这里被截过、原文多大」，而不是以为原文就只有 4KB）。

   返回 null = **不用动**，三情形都在这一条里：
     · 本来就在档内（cur.length <= limit）；
     · 二次运行时内容**一字不差**（见下）；
     · 传进来的不是字符串。

   为什么必须处理「二次运行」（写这条命令的测试时才发现的旧缺陷）：截完的正文长度 = limit + 标记长度，
   它**大于** limit，所以不加判据时再跑一次会重贴一句标记、并把 trimmedFrom 覆盖成「已经被截过的长度」
   —— 标记里会写成 `was 4.0 KB`，而原文其实是 542KB。现在：记下的原始长度只认第一次那个（`recorded`），
   且当「切片 + 标记」与现内容一字不差时直接返回 null（不计数、不重写盘）⇒ 同一档重复跑是幂等的。
   想**截得更狠**（4KB → 1KB）仍照做：那一次 next !== cur，且标记里的原字节数还是最初那个。 */
const trimMark = (bytes) => '\n...[trimmed by store-doctor, was ' + kb(bytes) + ' KB]';
function trimText(cur, recorded, limit) {
  if (typeof cur !== 'string' || cur.length <= limit) return null;
  const orig = typeof recorded === 'number' ? recorded : cur.length;
  const next = cur.slice(0, limit) + trimMark(orig);
  if (next === cur) return null; // 已经是这个档截出来的样子：不计数、不写盘
  return { text: next, orig };
}

/* ---- db 真源的两条截断（2026-12「用一会就卡」批次）----
   与 JSON 路共用 trimText（截断形状唯一实现）；行写走 storeDb.upsertRow —— 空覆盖闸/
   合并闸/元数据列维护全部原样生效，不在这里造第二套行写（陷阱 32）。
   只写**真的截过**的行；一行没截就不写（幂等由 trimText 保证）。 */
function trimSessionInPlace(sess, which, limit) {
  let n = 0, saved = 0;
  for (const m of (sess.messages || [])) {
    if (which === 'tools') {
      if (!Array.isArray(m.tool_results)) continue;
      for (const r of m.tool_results) {
        const t = trimText(r.content, r.trimmedFrom, limit);
        if (!t) continue;
        saved += r.content.length - t.text.length;
        r.content = t.text;
        r.trimmedFrom = t.orig;
        n++;
      }
    } else {
      const t = trimText(m.reasoning, m.reasoningTrimmedFrom, limit);
      if (!t) continue;
      saved += m.reasoning.length - t.text.length;
      m.reasoning = t.text;
      m.reasoningTrimmedFrom = t.orig;
      n++;
    }
  }
  return { n, saved };
}
function cmdTrimDb(which, kbLimit) {
  dbWritableOrDie();
  const limit = Math.max(1, kbLimit || 4) * 1024;
  const rows = storeDb.readAllRows();
  if (!rows) die('store.db read failed: ' + storeDb.lastError());
  let n = 0, saved = 0, rowsWritten = 0;
  for (const r of rows) {
    let sess = null;
    try { sess = JSON.parse(r.payload); } catch { continue; } // 密文/脏行：上面 dbWritableOrDie 已拦加密，这里防御性跳过
    if (!sess || typeof sess !== 'object') continue;
    const t = trimSessionInPlace(sess, which, limit);
    if (!t.n) continue;
    if (!storeDb.upsertRow(r.id, r.ord, JSON.stringify(sess))) die('row write failed (id=' + r.id + '): ' + storeDb.lastError());
    rowsWritten++;
    n += t.n; saved += t.saved;
  }
  const label = which === 'tools' ? 'tool_result bodies' : 'reasoning trace(s)';
  if (!n) { console.log('[OK] no ' + (which === 'tools' ? 'tool_result' : 'reasoning trace') + ' over ' + kbLimit + ' KB; nothing to trim.'); return; }
  storeDb.close(); // checkpoint：把改动收进主库文件（否则体积读数只算 WAL 前的旧页）
  console.log('[OK] trimmed ' + n + ' ' + label + ' (> ' + kbLimit + ' KB) in ' + rowsWritten + ' row(s), reclaimed ' + kb(saved) + ' KB');
  if (which === 'reasoning') console.log('     note: reasoning is never re-sent to the API (only the on-screen "thinking" block loses its tail).');
  console.log('     new store.db size: ' + kb(fs.statSync(DBFILE).size) + ' KB  [db keeps freed pages, so this number will NOT shrink - normal; the content number is report\'s payload total]');
}

function cmdTrimTools(s, kbLimit) {
  const limit = Math.max(1, kbLimit || 4) * 1024;
  let n = 0, saved = 0;
  for (const sess of (s.sessions || [])) {
    const t = trimSessionInPlace(sess, 'tools', limit);
    n += t.n; saved += t.saved;
  }
  if (!n) { console.log('[OK] no tool_result over ' + kbLimit + ' KB; nothing to trim.'); return; }
  writeStore(s);
  console.log('[OK] trimmed ' + n + ' tool_result bodies (> ' + kbLimit + ' KB), reclaimed ' + kb(saved) + ' KB');
  console.log('     new store.json size: ' + kb(fs.statSync(STORE).size) + ' KB');
}

/* 思考过程（推理模型的 reasoning / reasoning_content）的截断 —— 与 trim-tools 同族、同档、同一句标记。
   为什么必须有它（2026-09-28 为「启动内存高」做体检时发现）：真库 store.json 里两块大头是
   tool_results（33.0MB / 15713 块）与 reasoning（**32.1MB / 881 块**，p50 12KB、p90 119KB、最大 542KB），
   而 trim-tools 只认 tool_results ⇒ 32MB 的思考正文**一条回收路径都没有**，只能靠 archive 整条会话丢。

   与 trim-tools 的一条关键差别（决定这条命令比它更安全）：reasoning **永不回发给 API** ——
   chat-service 只在 SSE delta 里读 reasoning_content/reasoning，toWireMessages 不带这个字段
   （test-wire.js 里也没有一条 reasoning 断言）。所以截它**不动「模型看到的历史」**，只动屏幕上那个
   「思考」折叠块（app.js makeThinkingDetails）；而工具结果正相反：那份正文每轮都重发。
   也就是说这条命令的代价只有「旧思考看不全」，换回的是启动时主进程与渲染层各少解析 29MB。

   两条与 trim-tools 对齐的规矩：① 保留**头** 4KB（同一档、同一句 `...[trimmed by store-doctor, was N KB]`
   标记 —— 不给同一件事造第二种约定）；② 原始字节数写进 `reasoningTrimmedFrom`（同 trimmedFrom 的用处：
   审计/界面能看出这一块被截过，而不是以为模型当初就写了这么点）。 */
function cmdTrimReasoning(s, kbLimit) {
  const limit = Math.max(1, kbLimit || 4) * 1024;
  let n = 0, saved = 0;
  for (const sess of (s.sessions || [])) {
    const t = trimSessionInPlace(sess, 'reasoning', limit);
    n += t.n; saved += t.saved;
  }
  if (!n) { console.log('[OK] no reasoning trace over ' + kbLimit + ' KB; nothing to trim.'); return; }
  writeStore(s);
  console.log('[OK] trimmed ' + n + ' reasoning trace(s) (> ' + kbLimit + ' KB), reclaimed ' + kb(saved) + ' KB');
  console.log('     note: reasoning is never re-sent to the API (only the on-screen "thinking" block loses its tail).');
  console.log('     new store.json size: ' + kb(fs.statSync(STORE).size) + ' KB');
}

// 协议配平修复：assistant 带 tool_calls 却没有对应 tool 结果 → 服务端整条拒收该请求
// （报错原文见 HANDOFF）。运行时已有三道防线（app.js reconcileToolResults / onToolResults 竞态兜底 /
//  chat-service toWireMessages 发请求时补占位），此命令把磁盘上的历史也一次性修干净。
function cmdFixTools(s) {
  let filled = 0, dropped = 0, noId = 0;
  for (const sess of (s.sessions || [])) {
    for (const m of (sess.messages || [])) {
      if (m.role === 'tool') continue; // 本 app 的历史里 tool 结果挂在 assistant 消息上
      if (!Array.isArray(m.tool_calls) || !m.tool_calls.length) continue;
      const bad = m.tool_calls.filter((c) => !c || !c.id);
      if (bad.length) noId += bad.length;
      m.tool_calls = m.tool_calls.filter((c) => c && c.id);
      if (!m.tool_calls.length) { delete m.tool_calls; delete m.tool_results; continue; }
      const ids = m.tool_calls.map((c) => c.id);
      const answered = new Set(); // 按消息作用域，不跨消息去重（id 由服务端生成，理论唯一但不赌）
      const keep = [];
      for (const r of (m.tool_results || [])) {
        if (r && r.tool_call_id && ids.includes(r.tool_call_id) && !answered.has(r.tool_call_id)) {
          answered.add(r.tool_call_id);
          keep.push(r);
        } else dropped++;
      }
      for (const id of ids) {
        if (answered.has(id)) continue;
        keep.push({ tool_call_id: id, content: '（该工具调用未执行完成，无结果）' });
        filled++;
      }
      m.tool_results = keep;
    }
  }
  if (!filled && !dropped && !noId) { console.log('[OK] tool history already balanced; nothing to fix.'); return; }
  writeStore(s);
  console.log('[OK] tool history repaired');
  console.log('     placeholder results added : ' + filled);
  console.log('     orphan/duplicate results dropped : ' + dropped);
  console.log('     tool_calls without id dropped    : ' + noId);
  console.log('     new store.json size: ' + kb(fs.statSync(STORE).size) + ' KB');
}

// 只读校验：把每个会话的历史喂给运行时真正发请求前用的 toWireMessages，
// 检查发出去的 payload 是否还有悬空 tool_call_id / 孤儿 tool 消息（同 test-wire.js 的判据）。
// 用途：不写磁盘就能确认「协议配平」防线是否覆盖当前数据（悬空 0 = 发请求不会再报 400）。
function cmdCheckWire() {
  const { toWireMessages } = require('../src/main/chat-service.js');
  const s = dbIsTruth() ? readDbView() : readStore();
  let bad = 0, totalDangling = 0, totalOrphan = 0;
  const perSess = [];
  for (const sess of (s.sessions || [])) {
    let wire;
    try { wire = toWireMessages(sess.messages || []); }
    catch (e) { perSess.push({ title: sess.title, err: e.message.split('\n')[0] }); bad++; continue; }
    const unanswered = new Set();
    let dangling = 0, orphan = 0;
    for (const m of wire) {
      if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
        unanswered.clear();
        for (const c of m.tool_calls) if (c && c.id) unanswered.add(c.id);
      } else if (m.role === 'tool') {
        if (!unanswered.delete(m.tool_call_id)) orphan++;
      } else {
        dangling += unanswered.size; unanswered.clear();
      }
    }
    dangling += unanswered.size;
    totalDangling += dangling; totalOrphan += orphan;
    if (dangling || orphan) bad++;
    perSess.push({ title: sess.title, dangling, orphan, wire: wire.length });
  }
  console.log('== wire protocol check (read-only, no disk write) ==');
  perSess.forEach((x, i) => {
    if (x.err) console.log(' ' + String(i).padStart(2) + '. ERROR ' + x.err + '  ' + (x.title || '').slice(0, 24));
    else console.log(' ' + String(i).padStart(2) + '. wire msgs ' + String(x.wire).padStart(4) + '  dangling ' + x.dangling + '  orphan ' + x.orphan + '  ' + (x.title || '').slice(0, 24));
  });
  console.log(bad === 0
    ? '\n[OK] all sessions produce a balanced payload (dangling tool_call_id = 0) -> the 400 "must be followed by tool messages" cannot recur from stored history.'
    : '\n[FAIL] ' + bad + ' session(s) still produce dangling tool_call_id: ' + totalDangling + ' (orphan ' + totalOrphan + '). Run: node tools/store-doctor.js fix-tools');
}

/* ---------------- blobs 孤儿回收（显式命令，不自动跑） ---------------- */

// 收集 store 里所有被引用的图片文件名（走 blobRef，不扫字符串正文——工具结果里可能有 "data:image" 字样）
function collectBlobRefs(s) {
  const names = new Set();
  const walk = (v) => {
    if (!v || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (v.blobRef) { const n = blobs.fileNameOf(v.blobRef); if (n) names.add(n); }
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(s.sessions || []);
  return names;
}

// blobs/ 清单：实现在 blobs.js（listFiles），**单一真源** ——
// 主进程设置页里的「清理孤儿图片」（localdata.js）走的是同一个函数：
// 孤儿判定错一次就是误删用户的图库，这种逻辑不许有第二份实现。
const listBlobFiles = () => blobs.listFiles();

function cmdBlobsGc(s, doDelete) {
  blobs.init(USERDATA);
  const rootDir = blobs.rootDir();
  const refs = collectBlobRefs(s);
  const { files, tmp } = listBlobFiles();
  const orphans = files.filter((f) => !refs.has(f.name));
  const sum = (arr) => arr.reduce((a, x) => a + x.size, 0);

  // 护栏：store 里一条引用都没有、磁盘上却有一堆图 —— 先当异常处理，别把图库一次清空。
  // （例外：用户确实删光了会话，那就是真孤儿；--yes 之外还要 --force 才肯动。）
  const looksLikeWipedStore = refs.size === 0 && orphans.length > 3 && !process.argv.includes('--force');

  console.log('== blobs gc ==');
  console.log('dir           : ' + rootDir);
  console.log('referenced    : ' + refs.size + ' file(s) referenced by store.json');
  console.log('on disk       : ' + files.length + ' file(s), ' + kb(sum(files)) + ' KB');
  console.log('orphan        : ' + orphans.length + ' file(s), ' + kb(sum(orphans)) + ' KB');
  console.log('half-written  : ' + tmp.length + ' .tmp file(s), ' + kb(sum(tmp)) + ' KB  <-- putBuffer 崩在中途的残留');
  for (const f of orphans.slice(0, 20)) console.log('   orphan  ' + f.name.slice(0, 16) + '...  ' + kb(f.size) + ' KB');
  if (orphans.length > 20) console.log('   ... and ' + (orphans.length - 20) + ' more');

  const victims = orphans.concat(tmp);
  if (!doDelete) {
    console.log('\n[DRY-RUN] nothing deleted. Re-run with --yes to delete ' + orphans.length + ' orphan(s) + ' + tmp.length + ' .tmp.');
    console.log('          (must fully quit Sancho first: a running instance may have written a blob');
    console.log('           whose store reference is not saved yet - deleting it now would break that image.)');
    return;
  }
  if (looksLikeWipedStore) {
    die('REFUSING: store.json references 0 blobs while ' + orphans.length + ' image files sit on disk.\n' +
        '         That is the signature of a store that failed to load (DEFAULTS fallback) - deleting would wipe the whole gallery.\n' +
        '         Check store.json by hand (or restore store.json.bak-pre-blobs), then re-run with --force if truly intended.');
  }
  if (!victims.length) { console.log('\n[OK] no orphan blobs; nothing to delete.'); return; }
  // 真删之前才过闸门（只读预览不需要）：顺序是 先拒绝危险操作 → 再要求应用已退出 → 才动手，
  // 「store 回落 DEFAULTS」这种数据安全判定不该排在环境检查后面（也不该被 BLOCKED 挡住而看不见）。
  ensureClosed('a running instance may have written a blob whose store reference is not saved yet - deleting it now would break that image.');
  let freed = 0, failed = 0;
  for (const f of victims) {
    try { fs.unlinkSync(f.path); freed += f.size; } catch { failed++; }
  }
  console.log('\n[OK] deleted ' + (victims.length - failed) + ' file(s), reclaimed ' + kb(freed) + ' KB' +
              (failed ? '  (' + failed + ' failed - file in use?)' : ''));
  // 空桶目录一并清掉（留着无害，但下次 report 会看着像还有东西）
  const buckets = new Set(files.map((f) => path.dirname(f.path)));
  for (const d of buckets) {
    try { if (!fs.readdirSync(d).length) fs.rmdirSync(d); } catch {}
  }
}

function cmdArchive(s, key) {
  const sess = resolveSession(s, key);
  cmdExport(s, key); // 先保真导出到桌面
  const before = (s.sessions || []).length;
  s.sessions = s.sessions.filter(x => x.id !== sess.id);
  writeStore(s);
  console.log('[OK] archived: removed from store (' + before + ' -> ' + s.sessions.length + ' sessions)');
  console.log('     new store.json size: ' + kb(fs.statSync(STORE).size) + ' KB');
}

function cmdSetWorkspace(s, target) {
  if (!target) die('usage: node tools/store-doctor.js set-workspace <path>');
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) die('path does not exist: ' + abs);
  if (!fs.statSync(abs).isDirectory()) die('not a directory: ' + abs);
  const proj = process.cwd().replace(/[\\/]+$/, '').toLowerCase();
  if (abs.replace(/[\\/]+$/, '').toLowerCase() === proj) {
    die('refusing to point workspace at the sancho repo itself (' + abs + ').\n' +
        '       That is exactly how repo source got re-sent every round (peak 295K tokens).\n' +
        '       Use a scratch dir, e.g.: node tools/store-doctor.js set-workspace ..\\sancho-scratch');
  }
  const old = s.settings.workspace || '(empty)';
  s.settings.workspace = abs;
  writeStore(s);
  console.log('[OK] workspace changed');
  console.log('     old : ' + old);
  console.log('     new : ' + abs);
}

function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd || cmd === 'report') { cmdReport(); return; }
  if (cmd === 'check-wire') { cmdCheckWire(); return; } // 只读，不写 store
  if (cmd === 'scan-secrets') { cmdScanSecrets(dbIsTruth() ? readDbView() : readStore()); return; } // 只读，真源优先
  if (cmd === 'redact-secrets') {
    if (dbIsTruth()) refuseDbWrite('redact-secrets'); // 只认 JSON 快照的写命令：db 真源下白改，拒绝
    cmdRedactSecrets(readStore(), process.argv.includes('--yes')); return;
  }
  if (cmd === 'export') { cmdExportEntry(args[0]); return; } // 只读，真源优先
  if (cmd === 'blobs-gc') { cmdBlobsGc(dbIsTruth() ? readDbView() : readStore(), process.argv.includes('--yes')); return; } // 引用集必须来自真源，否则新会话的图全成「孤儿」
  if (cmd === 'trim-tools' || cmd === 'trim-reasoning') {
    ensureClosed();
    const which = cmd === 'trim-tools' ? 'tools' : 'reasoning';
    if (dbIsTruth()) {
      const bk = backup();
      console.log('[OK] backup -> ' + bk);
      cmdTrimDb(which, Number(args[0]) || 4);
    } else {
      const s = readStore();
      const bk = backup();
      console.log('[OK] backup -> ' + bk);
      if (which === 'tools') cmdTrimTools(s, Number(args[0]) || 4);
      else cmdTrimReasoning(s, Number(args[0]) || 4);
    }
    return;
  }
  if (cmd === 'set-workspace' || cmd === 'archive' || cmd === 'fix-tools') {
    if (dbIsTruth()) refuseDbWrite(cmd);
    ensureClosed();
    const s = readStore();
    const bk = backup();
    console.log('[OK] backup -> ' + bk);
    if (cmd === 'set-workspace') cmdSetWorkspace(s, args[0]);
    else if (cmd === 'fix-tools') cmdFixTools(s);
    else if (cmd === 'archive') cmdArchive(s, args[0]);
    return;
  }
  die('unknown command "' + cmd + '". Valid: report | set-workspace <path> | export <id|index> | trim-tools [KB] | trim-reasoning [KB] | fix-tools | archive <id|index> | check-wire | scan-secrets | redact-secrets [--yes] | blobs-gc [--yes]');
}

main();
