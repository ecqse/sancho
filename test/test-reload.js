// test-reload.js — 开发期热加载（src/main/fresh.js）单测：纯 node，不需要 electron
// 背景：ipc.js / chat-service.js 顶层 require('./tools')，Node 首次 require 后模块常驻内存，
// 改磁盘上的 tools.js 不重启进程就不生效（CODEMAP 陷阱：改主进程模块必须重启）。
// 本测试锁定 loadFresh 的行为：文件没变 → 复用缓存（同一实例）；文件变了 → 清缓存重取。
// 另锁两条热更边界：① 同毫秒改写靠 size 兜底也能识别；② 打包版 setEnabled(false) 后退化成普通 require。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fresh-test-'));

// 写一个临时模块，并把 mtime 显式推后 2 秒：
// 同一毫秒内改写文件时 mtimeMs 可能不变，热加载会误判「没变」——测试必须排除这个干扰
function writeMod(name, body) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, body, 'utf8');
  const t = Date.now() / 1000 + 2;
  fs.utimesSync(p, t, t);
  return p;
}

let pass = 0, fail = 0;
function t(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
    pass++;
  } catch (e) {
    console.log('FAIL ' + name + ' → ' + e.message);
    console.error('FAIL ' + name + ' → ' + e.message);
    fail++;
  }
}

const fresh = require('../src/main/fresh');

t('文件未改动 → loadFresh 复用同一实例（不重复解析）', () => {
  const p = writeMod('a.js', 'module.exports = { v: 1 };\n');
  const first = fresh.loadFresh(p);
  const second = fresh.loadFresh(p);
  assert.strictEqual(first.v, 1);
  assert.strictEqual(first, second, '文件没变却换了实例 = 每次调用都重解析');
});

t('文件改动 → 裸 require 仍是旧值（复现原问题），loadFresh 取到新值', () => {
  const p = writeMod('b.js', 'module.exports = { v: 1 };\n');
  const v1 = fresh.loadFresh(p);
  assert.strictEqual(v1.v, 1);

  writeMod('b.js', 'module.exports = { v: 2 };\n');
  // 裸 require：模块缓存里还是旧实例，这就是「改了不生效」的成因
  assert.strictEqual(require(p).v, 1, '裸 require 竟然自己更新了？前提假设不成立');
  // loadFresh：按 mtime 判定过期 → 清缓存重新 require → 拿到新实现
  const v2 = fresh.loadFresh(p);
  assert.strictEqual(v2.v, 2);
  assert.notStrictEqual(v1, v2);
});

t('loadHot：gate 放行才换实例，gate 拒绝则留在旧实例', () => {
  // gate 收到的是「当前活着的那个实例」（在途状态在它身上），不是磁盘上的新文件——
  // 所以判断依据必须由测试从外部驱动，不能用模块自己导出的 isIdle 自证
  let busy = false;
  const gate = () => !busy;

  const p = writeMod('c.js', 'module.exports = { v: 1 };\n');
  const m1 = fresh.loadHot(p, gate);
  assert.strictEqual(m1.v, 1);

  writeMod('c.js', 'module.exports = { v: 2 };\n');
  busy = true;
  const m2 = fresh.loadHot(p, gate);
  assert.strictEqual(m2.v, 1, '在途时不该换实现，否则在途请求的 controllers/toolContexts 会丢');
  assert.strictEqual(m2, m1, '拒绝热更时应原样返回旧实例');

  busy = false;
  const m3 = fresh.loadHot(p, gate);
  assert.strictEqual(m3.v, 2, '重新空闲后应能换到最新实现');
});

t('无 gate 时 loadHot 等同 loadFresh', () => {
  const p = writeMod('d.js', 'module.exports = { v: 1 };\n');
  assert.strictEqual(fresh.loadHot(p).v, 1);
  writeMod('d.js', 'module.exports = { v: 2 };\n');
  assert.strictEqual(fresh.loadHot(p).v, 2);
});

t('真实 tools.js 可热加载且导出完整（executeTool / validatePath 在位）', () => {
  const tools = fresh.loadFresh(path.join(__dirname, '..', 'src', 'main', 'tools.js'));
  assert.strictEqual(typeof tools.executeTool, 'function');
  assert.strictEqual(typeof tools.validatePath, 'function');
  assert.ok(Array.isArray(tools.TOOLS), 'TOOLS 工具 schema 数组应在导出里');
});

t('tools.js 无模块级可变状态（热更安全的前提；有状态模块一律必须带 gate）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'tools.js'), 'utf8');
  // 只看列 0（顶层）的 let/var：函数体内的局部变量不算模块级状态，别 trim 后再判
  const mut = src.split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => /^(let|var)\s+\w/.test(l));
  assert.deepStrictEqual(mut, [], 'tools.js 出现模块级可变状态了：loadFresh 不再安全，必须加 gate：' + mut.join(' | '));
});

t('chat-service.js 有在途状态 → 必须用 gate 路径，不能走裸 loadFresh', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'chat-service.js'), 'utf8');
  assert.ok(/const controllers = new Map\(\)/.test(src), 'controllers 在途表不见了？热更安全评估需要重做');
  assert.ok(/const toolContexts = new Map\(\)/.test(src), 'toolContexts 暂停点上下文不见了？');
  assert.ok(/module\.exports = \{[\s\S]*isIdle/.test(src), 'chat-service 必须导出 isIdle 供热更 gate 使用');
});

// 静态护栏：真正的失效模式是「以后有人又写回顶层 require」——那时热更会悄悄失效，
// 而且失效得毫无征兆（改了文件、跑起来还是旧代码）。把它钉成断言。
const MAIN_DIR = path.join(__dirname, '..', 'src', 'main');
function codeLines(file) {
  return fs.readFileSync(path.join(MAIN_DIR, file), 'utf8')
    .split(/\r?\n/)
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => !l.trim().startsWith('//')); // 注释行不算：里面会提到 './tools' 之类的字符串
}

t('主进程三个入口都不再顶层绑定 tools / chat-service（否则热更静默失效）', () => {
  for (const file of ['ipc.js', 'chat-service.js', 'main.js']) {
    const top = codeLines(file).filter((l) => /^(const|let|var)\s+\w+\s*=\s*require\(['"]\.\/(tools|chat-service)['"]\)/.test(l.trim()));
    assert.deepStrictEqual(top, [], file + ' 又出现了顶层 require 绑定：' + top.join(' | '));
  }
});

t('ipc.js / chat-service.js 的调用点全部走惰性 getter（chat() / tools() / toolLib()）', () => {
  const ipcBad = codeLines('ipc.js').filter((l) => /(?<!\()chat\./.test(l) || /(?<!\()tools\./.test(l));
  assert.deepStrictEqual(ipcBad, [], 'ipc.js 仍有直接成员访问（应为 chat()/tools()）：' + ipcBad.join(' | '));
  const csBad = codeLines('chat-service.js').filter((l) => /(?<!\()toolLib\./.test(l));
  assert.deepStrictEqual(csBad, [], 'chat-service.js 仍有直接 toolLib. 访问（应为 toolLib()）：' + csBad.join(' | '));
});

t('冷启动默认开启热加载（纯 node 测试 / 未显式关闭的场景照旧）', () => {
  assert.strictEqual(fresh.isEnabled(), true, '默认应为开启：打包版由 main.js 显式关掉，测试环境不该默认关');
});

t('同毫秒改写（mtimeMs 被人为拉回同值）但字节数变了 → 仍识别为过期（size 兜底）', () => {
  const p = path.join(tmp, 'e.js');
  const past = Date.now() / 1000 - 30; // 固定的过去时间戳：两次写入都拉回同一个值，只剩 size 能区分
  fs.writeFileSync(p, 'module.exports = { v: 1 };\n', 'utf8');
  fs.utimesSync(p, past, past);
  assert.strictEqual(fresh.loadFresh(p).v, 1);

  fs.writeFileSync(p, 'module.exports = { v: 2, extra: true };\n', 'utf8'); // 内容变长
  fs.utimesSync(p, past, past); // mtime 与上次完全相同 —— 没有 size 兜底时这一步会被判「没变」
  assert.strictEqual(fs.statSync(p).mtimeMs, past * 1000, '前提：两次 mtimeMs 必须相同，否则本测试没在测 size 兜底');
  assert.strictEqual(fresh.loadFresh(p).v, 2, '同 mtime 改写没被识别 → 热加载漏判（size 兜底失效）');
});

t('setEnabled(false)（打包版）→ 退化成普通 require：文件改了也不换实例；重新开启即恢复', () => {
  const p = writeMod('f.js', 'module.exports = { v: 1 };\n');
  assert.strictEqual(fresh.loadFresh(p).v, 1);
  fresh.setEnabled(false);
  assert.strictEqual(fresh.isEnabled(), false);
  try {
    writeMod('f.js', 'module.exports = { v: 2 };\n');
    assert.strictEqual(fresh.loadFresh(p).v, 1, '关闭后不该换实例（打包版必须是普通 require 语义）');
    assert.strictEqual(fresh.loadHot(p).v, 1, '关闭后 loadHot 同样只是缓存 require');
  } finally {
    fresh.setEnabled(true);
  }
  assert.strictEqual(fresh.isEnabled(), true);
  assert.strictEqual(fresh.loadFresh(p).v, 2, '重新开启后应能拿到最新实现（关闭时会清指纹，首次必然重载）');
});

t('main.js 按 app.isPackaged 关掉生产端热加载（否则热更就成了生产依赖）', () => {
  const src = fs.readFileSync(path.join(MAIN_DIR, 'main.js'), 'utf8');
  assert.ok(/fresh\.setEnabled\(/.test(src), 'main.js 没调 fresh.setEnabled：打包版会继续热加载');
  assert.ok(/isPackaged/.test(src), 'setEnabled 的判据应当是 app.isPackaged');
  assert.ok(/MINICHAT_HOT_RELOAD/.test(src), '缺少 MINICHAT_HOT_RELOAD 手工开关，打包版自查没有口子');
});

/* ---- 失败回滚：磁盘上的文件被改坏时，绝不能把正在跑的宿主带走 ---- */
// 背景：loadFresh / loadHot 的调用点是「每次工具调用 / 每次开流」都会走的惰性 getter，
// 而开发期改的正是宿主自己（tools.js / chat-service.js）。写到一半保存 = 语法错误，
// 旧实现会 delete require.cache 之后 require → 异常冒到调用点 + 缓存已删（下次再炸）。
// 下面这组锁住新契约：不抛、退回上一个好实例、缓存回滚、改好后自动恢复。

t('文件改成语法错误 → loadFresh 不抛、回退上一个好实例，并记录失败原因', () => {
  const p = writeMod('g.js', 'module.exports = { v: 1 };\n');
  const good = fresh.loadFresh(p);
  assert.strictEqual(good.v, 1);

  writeMod('g.js', 'module.exports = { v: 2,, };\n'); // 语法错误
  const after = fresh.loadFresh(p); // 旧实现：SyntaxError 直接冒到调用点
  assert.strictEqual(after, good, '加载失败必须回退「上一个好实例」，而不是抛错／换成半成品');
  const err = fresh.lastError(p);
  assert.ok(err, '失败原因应被记录下来（否则「改了没生效」无从排查）');
  assert.ok(/Unexpected|Invalid|Syntax/.test(err.message), '失败原因应指向语法错误：' + err.message);
  assert.strictEqual(err.count, 1, '第一次失败 count 应为 1');
});

t('失败回滚不污染指纹：文件改好 → 下一次调用立刻拿到新实现（不用重启）', () => {
  const p = writeMod('h.js', 'module.exports = { v: 1 };\n');
  assert.strictEqual(fresh.loadFresh(p).v, 1);
  writeMod('h.js', 'module.exports = { v: 2,, };\n');
  assert.strictEqual(fresh.loadFresh(p).v, 1, '前提：坏文件必须已被回滚');

  writeMod('h.js', 'module.exports = { v: 3 };\n');
  assert.strictEqual(fresh.loadFresh(p).v, 3, '改好后应立刻生效（失败时若更新了指纹，就会一直卡在旧实现）');
  assert.strictEqual(fresh.lastError(p), null, '成功加载后失败记录应清掉');
});

t('回滚把 require.cache 还回去了：失败之后裸 require 拿到的仍是旧实例（错误不持久）', () => {
  const p = writeMod('i.js', 'module.exports = { v: 1 };\n');
  const good = fresh.loadFresh(p);
  writeMod('i.js', 'module.exports = { v: 2,, };\n');
  fresh.loadFresh(p);
  assert.strictEqual(require(p), good, 'require.cache 没回滚的话，这里会再抛一次（错误变成持久的）');
});

t('首次加载就失败（没有旧实例可退）→ 照旧抛错，不掩盖硬错误', () => {
  const p = writeMod('j.js', 'module.exports = { v: 1 },,;\n');
  assert.throws(() => fresh.loadFresh(p), /Unexpected|Invalid|Syntax/);
});

t('文件被删除（编辑器原子保存的中间态）→ 回退上一个好实例，而不是 MODULE_NOT_FOUND', () => {
  const p = writeMod('k.js', 'module.exports = { v: 1 };\n');
  const good = fresh.loadFresh(p);
  fs.unlinkSync(p);
  assert.strictEqual(fresh.loadFresh(p), good, '文件不在 ≠ 模块不存在：应回退而不是抛');
  // 报错文案可能是 Cannot find module（Node 走 _findPath 找不到）也可能是 ENOENT（其内部 _pathCache
  // 还记着这个路径，于是直接读文件失败）——两种都算「文件不在」，别把文案钉死
  assert.ok(/Cannot find module|ENOENT/.test(fresh.lastError(p).message), '失败原因应记录文件不在：' + fresh.lastError(p).message);
});

t('loadHot：文件坏了但 gate 放行 → 旧实例继续服务（在途流的 controllers 不能丢）', () => {
  const p = writeMod('l.js', 'module.exports = { v: 1, isIdle: () => true };\n');
  const m1 = fresh.loadHot(p, () => true);
  writeMod('l.js', 'module.exports = { v: 2,, };\n');
  const m2 = fresh.loadHot(p, () => true);
  assert.strictEqual(m2, m1, '坏文件不能让 loadHot 抛错，也不能把在途实例换掉');
});

t('同一条失败反复触发（每次调用都重试）只喊一次，不刷屏', () => {
  const p = writeMod('m.js', 'module.exports = { v: 1 };\n');
  const good = fresh.loadFresh(p);
  writeMod('m.js', 'module.exports = { v: 2,, };\n');
  const seen = [];
  const orig = console.error;
  console.error = (s) => seen.push(String(s));
  try {
    fresh.loadFresh(p);
    fresh.loadFresh(p);
    fresh.loadFresh(p);
  } finally {
    console.error = orig;
  }
  assert.strictEqual(fresh.lastError(p).count, 3, '每次调用都要重试（否则文件改好也不会自动恢复）');
  assert.strictEqual(seen.length, 1, '同一条错误只该喊一次，实际喊了 ' + seen.length + ' 次');
  assert.strictEqual(fresh.loadFresh(p), good, '前提：仍然回退旧实例');
});

console.log('\nRELOAD-TEST pass=' + pass + ' fail=' + fail);
if (fail) console.error('RELOAD-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
