// test-permissions.js — 权限清单（用户清单第 11 条）单测：纯 node（node test/test-permissions.js）
//
// 为什么值得单独一个入口：这一层是「用户关掉了某项能力，它是不是真的不再发生」的**判定真源** ——
// 它错了没有任何症状（清单上关着、实际照样通），只在事后审计里才看得出来。所以这里钉三件事：
//   ① 判定语义（缺字段=开、显式 false 才关、脏数据不关）；
//   ② 文案齐不齐（设置页写的字与拒绝时说的话都从这份表取，缺一项就是界面上一个空名字）；
//   ③ **跨模块护栏**：tools.js 的每个工具名都必须在 TOOL_CAP 里有映射 —— 新加一个工具而忘了登记，
//      它会**默认放行**（漏拦），而漏拦同样没有任何症状、直到有人发现工作目录被动过。
//
// 纪律（与 test-tools.js 同一条，见 CODEMAP 陷阱 19）：FAIL 行同时写 stderr，摘要与失败也镜像一份 ——
// 有的运行器在退出码非 0 时只回显 stderr、整段丢掉 stdout，而红行恰好都在 stdout。
const permissions = require('../src/main/permissions');
const { TOOLS, TOOL_OUTPUT_CAP } = require('../src/main/tools');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line);
  }
}
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/* ---------------- [1] 清单本体：键、文案、给界面用的那份 ---------------- */
const caps = permissions.CAPS;
const keys = caps.map((c) => c.key);
check('[1] 清单有 8 项（clipboardRead 读剪贴板 2026-12 加入，读写分项）', caps.length === 8, caps.length);
check('[1] key 唯一', new Set(keys).size === keys.length, keys.join(','));
check('[1] KEYS 与 CAPS 一致', permissions.KEYS.length === caps.length && permissions.KEYS.every((k, i) => k === keys[i]));
// 文案必须齐：name/desc/where 三样缺一样，设置页上就是一个空名字或拒绝时一句没头没尾的话
check('[1] 每项都有非空 name/desc/where',
  caps.every((c) => [c.name, c.desc, c.where].every((v) => typeof v === 'string' && v.trim().length >= 4)),
  caps.map((c) => c.key + ':' + [c.name, c.desc, c.where].map((v) => String(v).length).join('/')).join(' '));
// 说人话（用户第 4 条要求同源）：名字与说明里要有中文，且不许出现 undefined/NaN 这类漏值
check('[1] 文案是中文且无漏值',
  caps.every((c) => /[\u4e00-\u9fa5]/.test(c.name) && /[\u4e00-\u9fa5]/.test(c.desc)
    && !/undefined|NaN|\[object/.test(c.name + c.desc + c.where)));
// 第二根（2026-12 起 = 文档目录 docDir，原「资料目录」已取消）：设置页上那两行的说明必须**提到第二个根**，
// 否则界面在撒谎 —— 用户按「工作目录」这三个字去理解「修改文件」，会以为文档目录也改不了。
const capOf = (k) => caps.find((c) => c.key === k) || {};
check('[1] readFiles / writeFiles 的说明都提到「文档目录」（第二根必须写在脸上）',
  /文档目录/.test(capOf('readFiles').desc || '') && /文档目录/.test(capOf('writeFiles').desc || ''));
// where 那一格回答的是「关掉之后会发生什么」。用户当场问过一句：我自己把文件拖进来，
// 为什么算授权写盘？那条路（附件落 blobs/）**从来**不受这一项管，所以文案必须把它点出来，
// 否则「一个字节都不落盘」读起来就是假话。
check('[1] writeFiles 的 where 说清「附件走的是另一条路」', /另一条路/.test(capOf('writeFiles').where || ''), capOf('writeFiles').where);
check('[1] list() 与 CAPS 对齐且只给四个字段',
  permissions.list().length === caps.length
  && permissions.list().every((c, i) => c.key === keys[i] && c.name === caps[i].name && c.desc === caps[i].desc && c.where === caps[i].where
    && Object.keys(c).length === 4));

/* ---------------- [2] defaults / normalize：缺字段=该项的默认值，脏数据不关能力 ---------------- */
// 「默认值」不是「一律开」：只有清单里显式写了 `def: false` 的项默认关。这条规矩挡的是
// 「升级时白送一项新能力」—— 老库里根本没有这个字段，当作开就等于替用户做了他从未做过的选择。
const defaultsOn = caps.filter((c) => c.def !== false).map((c) => c.key);
const defaultsOff = caps.filter((c) => c.def === false).map((c) => c.key);
check('[2] 默认开的那些项真开', defaultsOn.every((k) => permissions.defaults()[k] === true), permissions.defaults());
check('[2] def:false 的项确实关着', defaultsOff.every((k) => permissions.defaults()[k] === false), permissions.defaults());
check('[2] commandNetwork 是默认关的那一项（出网不许白送）',
  permissions.defaultOf('commandNetwork') === false && defaultsOff.indexOf('commandNetwork') >= 0, defaultsOff);
check('[2] 出厂只关一项（多关一项都是替用户做决定）', defaultsOff.length === 1, defaultsOff);
// 文案不许漂移：「运行命令」的说明写着输出上限，那个数必须等于 tools.js 的 TOOL_OUTPUT_CAP。
// 这条是真的错过一次（界面写 8KB、实现早改成 16KB），而界面说假话比数字难看更糟。
check('[2] runCommands 说明里的输出上限与 TOOL_OUTPUT_CAP 一致',
  capOf('runCommands').desc.indexOf(Math.round(TOOL_OUTPUT_CAP / 1024) + 'KB') >= 0, capOf('runCommands').desc);
for (const junk of [undefined, null, '', 'x', 42, true, [], [1, 2]]) {
  const n = permissions.normalize(junk);
  const d = permissions.defaults();
  check('[2] normalize(' + JSON.stringify(junk) + ') 回落默认值（脏数据不关能力）',
    permissions.KEYS.every((k) => n[k] === d[k]) && Object.keys(n).length === caps.length, n);
}
const n1 = permissions.normalize({ readFiles: false });
check('[2] 只关掉给定的那一项', n1.readFiles === false && n1.writeFiles === true && n1.runCommands === true, n1);
const n2 = permissions.normalize({ nope: false, readFiles: false });
check('[2] 未登记的键不进来', n2.nope === undefined && !hasOwn(n2, 'nope') && n2.readFiles === false, Object.keys(n2));
const n3 = permissions.normalize({ readFiles: 'false', writeFiles: 1, runCommands: 0, network: null });
check('[2] 值只认布尔（字符串/数字/null 都不算关）',
  n3.readFiles === true && n3.writeFiles === true && n3.runCommands === true && n3.network === true, n3);
// 原型污染：__proto__ / constructor 不许顺着写进来（白名单取键正是为这件事）
const n4 = permissions.normalize(JSON.parse('{"__proto__":{"readFiles":false},"constructor":{"x":1},"writeFiles":false}'));
check('[2] 原型链键不被采纳，也不污染 Object.prototype',
  n4.writeFiles === false && !hasOwn(n4, '__proto__') && !hasOwn(n4, 'constructor')
  && ({}).readFiles === undefined && ({}).x === undefined, Object.keys(n4));
const a = permissions.normalize();
a.readFiles = false;
check('[2] 每次返回新对象（改动不外溢）', permissions.normalize().readFiles === true);

/* ---------------- [3] allowed：判定唯一入口 ---------------- */
check('[3] 没有 settings / 没有 permissions 一律按默认值',
  permissions.allowed(undefined, 'readFiles') === true
  && permissions.allowed({}, 'runCommands') === true
  && permissions.allowed({ permissions: null }, 'clipboard') === true
  && permissions.allowed({ permissions: 'nope' }, 'clipboard') === true);
// 默认关的那一项在「读不到」时必须是**关**：这是它和别的项唯一不同的地方，
// 也是「升级不扩权」这句话唯一可验证的地方（读不到 → 不许当成开）。
check('[3] 读不到 permissions 时 commandNetwork 仍然是关的',
  permissions.allowed(undefined, 'commandNetwork') === false
  && permissions.allowed({}, 'commandNetwork') === false
  && permissions.allowed({ permissions: null }, 'commandNetwork') === false
  && permissions.allowed({ permissions: {} }, 'commandNetwork') === false
  && permissions.normalize({}).commandNetwork === false);
check('[3] commandNetwork 只有显式 true 才放行',
  permissions.allowed({ permissions: { commandNetwork: true } }, 'commandNetwork') === true
  && permissions.allowed({ permissions: { commandNetwork: 'true' } }, 'commandNetwork') === false
  && permissions.allowed({ permissions: { commandNetwork: 1 } }, 'commandNetwork') === false);
check('[3] 显式 false 才拦，显式 true 放行',
  permissions.allowed({ permissions: { runCommands: false } }, 'runCommands') === false
  && permissions.allowed({ permissions: { runCommands: true } }, 'runCommands') === true);
check('[3] 未登记的能力名不拦（判定表才是真源）', permissions.allowed({ permissions: {} }, 'someNewCap') === true);
check('[3] 只关一项不影响其它',
  permissions.allowed({ permissions: { readFiles: false } }, 'writeFiles') === true);

/* ---------------- [4] denyReason：拒绝时说的话要能照着做 ---------------- */
check('[4] 放行时是空串', permissions.denyReason({ permissions: {} }, 'readFiles') === ''
  && permissions.denyReason({}, 'network') === '');
for (const c of caps) {
  const text = permissions.denyReason({ permissions: { [c.key]: false } }, c.key);
  // 三件事缺一不可：哪一项 / 关掉后什么不会发生 / 去哪儿打开（只说「被拒绝」等于没说）
  check('[4] ' + c.key + ' 的拒绝文案说清三件事',
    text.includes('权限清单') && text.includes(c.name) && text.includes('已关闭') && text.includes('设置的「权限」'),
    text.slice(0, 60));
}

/* ---------------- [5] capOfTool：工具名 → 能力 ---------------- */
check('[5] 只读三件套归「读取文件」',
  permissions.capOfTool('read_file') === 'readFiles'
  && permissions.capOfTool('list_dir') === 'readFiles'
  && permissions.capOfTool('search_text') === 'readFiles');
check('[5] 写两件归「修改文件」',
  permissions.capOfTool('write_file') === 'writeFiles' && permissions.capOfTool('edit_file') === 'writeFiles');
check('[5] run_command 独归「运行命令」', permissions.capOfTool('run_command') === 'runCommands');
check('[5] 参数化工具族：check_syntax 归读、run_tests 归运行（关 runCommands 不留旁路）',
  permissions.capOfTool('check_syntax') === 'readFiles' && permissions.capOfTool('run_tests') === 'runCommands');
check('[5] 未登记的工具名回 null（不误拦）', permissions.capOfTool('no_such_tool') === null
  && permissions.capOfTool('') === null && permissions.capOfTool(undefined) === null);
// 映射表里手写错一个键名 → 那件工具**永远拦不住**，而这是本模块最危险的错误形状（无声放行）
check('[5] 映射表里的每个值都是清单里真有的 key',
  Object.values(permissions.TOOL_CAP).every((v) => permissions.KEYS.indexOf(v) >= 0),
  JSON.stringify(permissions.TOOL_CAP));

/* ---------------- [6] 跨模块护栏：新工具忘了登记 = 默认放行 ---------------- */
// tools.js 是工具集的真源。这里逐个比：**每个**工具名都要在 TOOL_CAP 里有映射 ——
// 漏一个就是「清单上关着、实际照样通」，而那种漏拦在界面上完全看不出来。
const toolNames = (TOOLS || []).map((t) => t && t.function && t.function.name).filter(Boolean);
check('[6] 工具集非空', toolNames.length > 0, toolNames.length);
const unmapped = toolNames.filter((n) => !permissions.capOfTool(n));
check('[6] 每个内置工具都登记了能力（漏登记=默认放行）', unmapped.length === 0, unmapped.join(','));
const stale = Object.keys(permissions.TOOL_CAP).filter((n) => toolNames.indexOf(n) < 0);
check('[6] 映射表里没有已不存在的工具（删了工具要一起删）', stale.length === 0, stale.join(','));

console.log('\nPERMISSIONS-TEST pass=' + pass + ' fail=' + fail);
if (fail) console.error('PERMISSIONS-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
