// permissions.js — 权限清单（用户清单第 11 条）：一份真源 + 判定函数
//
// 要解决的是「我要一个允许的权限清单，还要让我可以随时关闭相关权限」：
// 用户需要一处**能看全**「这台电脑上的模型被允许做什么」，并且关掉之后**立刻**不再发生。
//
// 三条设计决定，每条都有理由：
//   ① **判定放在主进程**。渲染层在威胁模型里不算可信（模型输出、会话标题都会流进 DOM），
//      把「能不能用某项能力」的判定只放在渲染层，等于给「绕开界面」留门 —— 与批次 13 的
//      data:open-dir「只收 key 不收 path」同一条纪律。渲染层那份只用来**画开关**与**提前拦一次**。
//   ② **名字/说明/挡住哪条路写在同一个文件**。设置页的画法与主进程的拒绝文案都从这里取，
//      不会出现「界面写着关掉了、实际还通着」这种两处走样（本仓反复栽在这上面，见陷阱 55）。
//   ③ **缺字段 = 该项的默认值**（`defaultOf`）。老库里根本没有 permissions 字段；升级后读不到就把用户
//      已有的能力悄悄关掉，比不做这个功能更糟（与 maskSecretsOnSave 同一套判法）。所以默认是「开」，
//      只有**显式 false** 才算关。唯一的例外是清单里写了 `def: false` 的那些 —— 那是这一版**新加**的
//      能力（例：是否允许命令出网）：老库没有这个字段，把它当开就等于升级时白送一项新能力。
//
// 拒绝的形状是「把话说给模型和用户听」，**不是抛错**：
//   · 工具拒绝 → `{ok:false, error}` 作为工具结果回给模型，那一轮对话因此还能继续 —— 模型能
//     改用别的办法，或者把「做不了」转告用户（抛错会变成一条未捕获异常，用户看到的是一动不动）。
//   · IPC 拒绝 → `{ok:false, error}` 回给渲染层显示出来（静默的失败会被当成「按钮坏了」，见陷阱 53）。

// 清单本体。key 是落盘字段名，name/desc 是设置页上显示的字，where 是「关掉之后会发生什么」——
// （批次 36 补的那句「附件是另一条路」是用户当场问出来的：他拖进来的文件落进了 blobs/，
//  于是「关掉修改文件 = 一个字节都不落盘」读起来像假话。事实是附件落盘走 blobs:put，
//  那条路**从来**不受这一项管 —— 界面上说清楚，比偷偷把它纳入管辖更诚实，也更少误伤。）
// 三样都必须说人话：这份清单的读者不是程序员（用户的第 4 条要求同源）。
const CAPS = [
  {
    key: 'readFiles',
    name: '读取文件',
    desc: '读工作目录或文档目录里的文件内容、目录清单、按字面量搜文本。只读，但读到什么都会进对话记录',
    where: '工具在主进程直接不执行，模型会收到「已被权限清单拒绝」并转告你',
  },
  {
    key: 'writeFiles',
    name: '修改文件',
    desc: '在工作目录或文档目录里新建、覆盖、改写文件',
    where: '工具一个字节都不落盘（拖进来的图片附件走的是另一条路，不归这一项管），模型会收到「已被权限清单拒绝」',
  },
  {
    key: 'runCommands',
    name: '运行命令',
    desc: '在这台电脑上执行命令。它有 60 秒超时、输出截断到 16KB（约 4600 token），但命令本身能做什么没有边界 —— 这一项是清单里最宽的（能不能出网由下面那一条单独管）',
    where: '不启动任何进程，模型会收到「已被权限清单拒绝」',
  },
  {
    // **默认关**（def:false，见文件头第 ③ 条与 defaults()）：新增的能力不许在升级时白送。
    // 用户从来没有选择过「允许一条命令把我工作目录里的东西发到外面」—— 而原来的「联网请求」
    // 只管应用自己发请求（chat / 拉模型列表 / 查余额 / 总结标题），run_command 里的 curl
    // 完全不在它管辖内。于是界面上写着「关掉后一次请求都不发出去」，实际一条 curl 就出去了。
    key: 'commandNetwork',
    name: '允许命令访问网络',
    desc: '让「运行命令」能出网：curl / wget / Invoke-WebRequest / ssh / scp / git push / npm publish 这类命令。默认**关** —— 命令能读工作目录、也能把读到的东西发出去，这两件事必须分开授权',
    where: '命令里出现出网工具（或 \\\\主机\\共享 这类网络路径）时直接拒绝执行，模型会收到「已被权限清单拒绝」',
    def: false,
  },
  {
    key: 'network',
    name: '联网请求',
    desc: '发对话、拉模型列表、查余额、自动总结标题。关掉后一次请求都不发出去（含自动总结那一次隐藏请求）',
    where: '主进程拒绝发出请求；发送前界面也会先拦一次并说明',
  },
  {
    key: 'clipboard',
    name: '写系统剪贴板',
    desc: '「复制」按钮把内容写进系统剪贴板',
    where: '主进程不写剪贴板，按钮会显示「已被权限清单拒绝」',
  },
  {
    // 读剪贴板（2026-12 用户点名「输入框右键没有粘贴」）：与「写」刻意分成两项 ——
    // 写是应用把自己的内容递出去，读是把外面来的内容收进来，两件事的授权不该捆在一起。
    // 默认开（用户拍板）：Ctrl+V 本来就走原生 paste 事件，这一项只是把右键补齐到和键盘同等，
    // 不是新开一条口子；要收紧的人可在清单里单独关掉它而不影响复制。
    // ⚠ 只有用户点「粘贴」那一下才读（app:read-clipboard），没有轮询/后台读。
    key: 'clipboardRead',
    name: '读系统剪贴板',
    desc: '输入框右键菜单的「粘贴」读一次剪贴板文字（只在你点它的那一下读，平时不碰）。键盘 Ctrl+V 走系统自己的粘贴，不归这一项管',
    where: '右键菜单不再出现「粘贴」，点了也会显示「已被权限清单拒绝」；Ctrl+V 不受影响',
  },
  {
    key: 'externalLinks',
    name: '用浏览器打开链接',
    desc: '回复里的 http(s) 链接点开时交给系统浏览器（本应用窗口自己不会导航过去）',
    where: '主进程不调起浏览器，点链接没有反应',
  },
];

// 工具名 → 能力。**必须是显式表**，不能按名字里有没有 write 去猜：改工具名时这里会跟着报缺，
// 而猜法会在改名后静默放行（那种错误没有任何症状，直到有人把工作目录里的东西全改了）。
const TOOL_CAP = {
  read_file: 'readFiles',
  list_dir: 'readFiles',
  search_text: 'readFiles',
  write_file: 'writeFiles',
  edit_file: 'writeFiles',
  run_command: 'runCommands',
  // 参数化工具族（安全批次第 3 步）：check_syntax 只解析不执行 → 归「读取文件」；
  // run_tests 起子进程跑测试 → 归「运行命令」（关掉 runCommands 它也停，不许留旁路）。
  check_syntax: 'readFiles',
  run_tests: 'runCommands',
  // git（安全批次批②）：起子进程跑 git（add/commit 还写 .git）→ 归「运行命令」。
  // 只读的 status/diff/log/show 也归这里而不是 readFiles：关掉「运行命令」= 一个子进程都不起，
  // 口径与 run_tests 一致，不留「只读子进程」的例外缝。
  git: 'runCommands',
  // run_script（安全批次批③）：起子进程跑脚本 → 归「运行命令」，口径与 run_tests/git 一致。
  run_script: 'runCommands',
};

const KEYS = CAPS.map((c) => c.key);

function byKey(key) {
  for (const c of CAPS) if (c.key === key) return c;
  return null;
}
function has(key) { return KEYS.indexOf(key) >= 0; }

// 给界面用的那一份（含名字与说明）。**只下发清单里的字段**，不要把整个对象扔出去：
// 渲染层只需要画开关，多给什么都没有好处。
function list() {
  return CAPS.map((c) => ({ key: c.key, name: c.name, desc: c.desc, where: c.where }));
}

// 每一项的默认值：缺字段时用它（文件头第 ③ 条）。**默认开**是常态；显式写了 `def: false`
// 的才默认关 —— 那是「这一版新加的能力」，老库里没有这个字段，当作开就等于升级白送一项能力。
function defaultOf(key) {
  const c = byKey(key);
  return !(c && c.def === false);
}

function defaults() {
  const o = {};
  for (const k of KEYS) o[k] = defaultOf(k);
  return o;
}

// 归一化：只认清单里的键、值只认布尔，缺的补 true（见文件头第 ③ 条）。
// 用白名单逐个取键而不是 Object.assign —— 后者会把 `__proto__` / `constructor` 这类键一起搬进来。
function normalize(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = defaults();
  for (const k of KEYS) {
    if (Object.prototype.hasOwnProperty.call(src, k) && typeof src[k] === 'boolean') out[k] = src[k];
  }
  return out;
}

// 判定唯一入口。未登记的能力名一律**不拦**：这份表才是真源，没登记就不是清单管的事
// （宁可漏拦一个我们自己内部的新能力名，也不让一次改名把某个真能力误关）。
function allowed(settings, cap) {
  if (!has(cap)) return true;
  const src = settings && settings.permissions;
  if (!src || typeof src !== 'object') return defaultOf(cap);
  // 缺键 / 脏值 → 该项的默认值（不是一律 true：默认关的能力不许被「读不到」变成开）
  return typeof src[cap] === 'boolean' ? src[cap] : defaultOf(cap);
}

// 拒绝时说的话（'' 表示放行）。写成一句能照着做的事：说清「哪一项 + 关掉后什么不会发生 + 去哪儿打开」。
function denyReason(settings, cap) {
  if (allowed(settings, cap)) return '';
  const c = byKey(cap);
  const name = c ? c.name : String(cap);
  const where = c ? c.where : '这项能力已被关闭';
  return '权限清单里「' + name + '」已关闭：' + where + '。要恢复请到设置的「权限」里打开它。';
}

function capOfTool(toolName) {
  return TOOL_CAP[toolName] || null;
}

module.exports = {
  CAPS, KEYS, TOOL_CAP,
  list, has, defaults, normalize, allowed, denyReason, capOfTool, defaultOf,
};
