// fresh.js — 开发期热加载：磁盘文件没变就复用模块缓存，变了就清缓存后重新 require。
//
// 为什么需要：ipc.js / chat-service.js 顶层 `require('./tools')`，Node 的模块缓存首次加载后常驻内存，
// 改磁盘上的 tools.js 不重启进程就不生效。实测踩过：改了 tools.js 的 maxBuffer，运行中的 electron
// 仍走旧实现——表现为自检「传目录给 search_text 报 EISDIR」「大输出报 maxBuffer 超限」，重启才对得上。
//
// 安全性分级（新增调用点前先看这一条）：
//   · loadFresh —— 只对「无模块级可变状态」的模块用。tools.js 满足（只有 const 工具表 + 纯函数）。
//   · loadHot   —— 带 gate 的热更。chat-service.js 有 controllers / toolContexts 两处在途状态表，
//                  直接换实例会让在途流（停止、工具暂停点恢复）找不到自己的上下文 → 僵尸流，必须 gated。
//
// 安全性第二级：**加载失败必须回滚**（见「失败回滚」一节）。热加载的调用点全是「每次工具调用 / 每次开流」
// 都会走的惰性 getter，而本模块之所以叫 fresh，就是因为宿主往往是「一边跑一边被改」的 Sancho 自己——
// 一次写到一半的保存（语法错误）不该把正在跑的会话带走，更不该让错误留在缓存里变成持久的。
//
// **热加载是开发期便利，不是生产依赖**：打包版里调用 setEnabled(false)（main.js 按 app.isPackaged 判断），
// 之后 loadFresh / loadHot 退化成普通 require —— 少一次 statSync，也不让「代码可以在运行中变」成为运行前提。
// 想手工覆盖：环境变量 MINICHAT_HOT_RELOAD=1 强制开 / =0 强制关。
const fs = require('fs');

let enabled = true;

// resolvedPath -> 磁盘指纹 `${mtimeMs}:${size}`
// 为什么带 size：同一毫秒内改写文件时 mtimeMs 可能不变，热加载会误判「没变」（测试里靠 utimesSync 推后
// 2 秒回避过这个坑，但真实编辑器的「保存两次」不会给你 2 秒）。带上 size 能抓住绝大多数同毫秒改写。
// 残留局限：同毫秒 + 同字节数（如把 `true` 改成 `fals`——长度也得一样）仍会漏判；要彻底解决得上内容 hash，
// 但那是每次调用都全量读盘，代价不对。改完没生效时先想到这一条。
const stamps = new Map();

/* ---- 失败回滚（failed-load rollback）----
   失效模式（开发期真实可复现）：改 tools.js / chat-service.js 时写到一半，或编辑器「原子保存」
   （先写临时文件再 rename）的中间态，磁盘上短暂是「语法错误」或「文件不存在」。旧实现在这里
   delete require.cache 之后直接 require，于是：
     ① 异常冒到调用点——调用点全是「每次工具调用 / 每次开流」的惰性 getter，正在跑的会话当场炸掉；
     ② 缓存已经被删掉——连「退回旧实现」都没得退，下一次调用再炸一次（错误变成持久的，直到把文件改好）。
   现在的约定：
     · 加载失败 → 把 require.cache 回滚成原样（错误不再持久）→ 返回**上一个成功加载的实例**（lastGood）；
     · 同时写一条 stream-log HOT_RELOAD_FAIL + console.error：回滚本身是静默的，不喊一声的话，
       「文件改了却没生效」就会变成一个查不出来的谜；
     · 失败时**不更新指纹** → 文件一改好，下一次调用立刻自动恢复到新实现（不用重启）。
   特意保留「抛」的两条边界（不掩盖硬错误）：
     · 首次加载就失败（没有旧实例可退）——抛；
     · setEnabled(false)（打包版）——普通 require 语义，不兜。
*/
const lastGood = new Map();      // resolvedPath -> 上一次成功加载的 exports（回滚目标）
const loadErrors = new Map();    // resolvedPath -> { message, at, count }：最近一次失败（单测/排查可读）
const resolvedMemo = new Map();  // modPath -> resolvedPath：文件被删/改名时，仍能定位回该回滚到谁

function stampOf(resolved) {
  try {
    const s = fs.statSync(resolved);
    return s.mtimeMs + ':' + s.size;
  } catch { return '0:0'; }
}

// 解析路径并存一份：编辑器原子保存的中间态会让目标文件短暂不存在，此时 require.resolve 抛
// MODULE_NOT_FOUND——那不该被当成「模块不存在」的硬错误，而该走回滚分支。
// （Node 内部的 _pathCache 也会兜住已解析过的绝对路径，但那是实现细节，不靠它。）
function resolveOf(modPath) {
  try {
    const resolved = require.resolve(modPath);
    resolvedMemo.set(modPath, resolved);
    return resolved;
  } catch (err) {
    const memo = resolvedMemo.get(modPath);
    if (memo) return memo;
    throw err;
  }
}

function reportFailure(resolved, modPath, err) {
  const message = String((err && err.message) || err).replace(/\s+/g, ' ').trim();
  const prev = loadErrors.get(resolved);
  const repeat = !!prev && prev.message === message;
  loadErrors.set(resolved, { message, at: Date.now(), count: (prev ? prev.count : 0) + 1 });
  if (repeat) return; // 同一条错误会被反复触发（每次调用都重试），只喊一次，别刷屏
  try { console.error('[fresh] 热加载失败，已回退上一个好实例：' + modPath + ' → ' + message); } catch {}
  try { require('./stream-log').log('HOT_RELOAD_FAIL', 'mod=' + modPath + ' err=' + message.slice(0, 200)); } catch {}
}

// 唯一会动 require.cache 的地方：成功则记账并返回新实例；失败则回滚缓存 + 交出上一个好实例。
function reloadFresh(resolved, stamp, modPath) {
  const prev = require.cache[resolved];
  const fallback = prev ? prev.exports : lastGood.get(resolved);
  delete require.cache[resolved];
  try {
    const m = require(resolved);
    stamps.set(resolved, stamp); // 只有成功载入才认这枚指纹：失败时留旧指纹，下一次仍会重试
    lastGood.set(resolved, m);
    loadErrors.delete(resolved);
    return m;
  } catch (err) {
    if (prev) require.cache[resolved] = prev; // 不还回去的话，后面任何裸 require(resolved) 都会再抛（错误持久化）
    reportFailure(resolved, modPath, err);
    if (fallback !== undefined) return fallback;
    throw err;
  }
}

// 取最新实现：指纹与上次加载时一致 → 直接用模块缓存（不重复解析）；
// 不一致 → 删缓存重新 require，拿到新代码。首次调用 stamps 里没有记录，必然走加载分支。
function loadFresh(modPath) {
  const resolved = resolveOf(modPath);
  if (!enabled) return require(resolved);
  const stamp = stampOf(resolved);
  if (stamps.get(resolved) === stamp) return require(resolved);
  return reloadFresh(resolved, stamp, modPath);
}

// gate(currentExports) 返回 false 时保持旧实例（如「有在途请求，不能换」），
// 返回 true 才走到 loadFresh。被 gate 拦下时不更新 stamps，下一次调用仍会重新判定是否过期。
function loadHot(modPath, gate) {
  if (!enabled) return require(resolveOf(modPath));
  const resolved = resolveOf(modPath);
  const cur = require.cache[resolved];
  if (cur && gate && !gate(cur.exports)) {
    lastGood.set(resolved, cur.exports); // gate 拦下的这个实例就是「当前的好实例」，失败回滚时用它兜底
    return cur.exports;
  }
  return loadFresh(modPath);
}

function setEnabled(v) {
  enabled = !!v;
  if (!enabled) stamps.clear(); // 关掉后不再比较指纹，清掉避免下次开启时拿旧指纹误判
}

function isEnabled() {
  return enabled;
}

// 诊断出口：最近一次加载失败（没失败过则 null）。给单测与「热更没生效」的排查用。
function lastError(modPath) {
  let resolved = modPath;
  try { resolved = resolveOf(modPath); } catch {}
  return loadErrors.get(resolved) || null;
}

module.exports = { loadFresh, loadHot, setEnabled, isEnabled, lastError };
