// test-wire.js — toWireMessages 的协议配平单测（纯 node 可跑：node test/test-wire.js）
// 事故背景：历史里留下带 tool_calls 却没有对应 tool 结果的 assistant 消息 →
// 服务端整条拒收「An assistant message with 'tool_calls' must be followed by tool messages
// responding to each 'tool_call_id'」，此后该会话每次发送都失败。
// 纪律：FAIL 行同时写 stderr（+失败摘要镜像），有的运行器在退出码非 0 时只回显 stderr（CODEMAP 陷阱 19）。
const { toWireMessages } = require('../src/main/chat-service');
const chat = require('../src/main/chat-service');
const blobs = require('../src/main/blobs');
const http = require('http');
const os = require('os');
const fsx = require('fs');
const pathx = require('path');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line); // 同时写 stderr：退出码非 0 时有的运行器只回显 stderr，红行本来只在 stdout（见 CODEMAP 陷阱 19）
  }
}

// 缺导出时不静默跳过：每条断言各自真红（与 test-tools / test-blobs 同一纪律）
function need(name, fallback) {
  const f = chat[name];
  check('chat-service 导出 ' + name, typeof f === 'function');
  return typeof f === 'function' ? f : fallback;
}
// 每组独立跑：实现抛错时该组断言已逐条真红，这里保证不把后面的组一起带走
function sec(name, bodyFn) {
  console.log('\n' + name);
  try { bodyFn(); } catch (e) {
    fail++;
    const line = 'FAIL  ' + name + ' 抛错中断 :: ' + (e && e.message ? e.message : String(e));
    console.log(line);
    console.error(line);
  }
}

// 每个带 tool_calls 的 assistant 后面都必须紧跟覆盖全部 id 的 tool 消息
function assertPaired(label, wire) {
  for (let i = 0; i < wire.length; i++) {
    const m = wire[i];
    if (!m.tool_calls) continue;
    const ids = m.tool_calls.map((c) => c.id);
    const got = [];
    for (let j = i + 1; j < wire.length && wire[j].role === 'tool'; j++) got.push(wire[j].tool_call_id);
    const missing = ids.filter((id) => !got.includes(id));
    check(label + ' 无悬空 tool_call_id（' + ids.join(',') + '）', missing.length === 0, { missing });
  }
  // 孤儿 tool 消息（前面没有声明该 id）
  const declared = new Set();
  const orphans = [];
  for (const m of wire) {
    if (m.tool_calls) m.tool_calls.forEach((c) => declared.add(c.id));
    else if (m.role === 'tool' && !declared.has(m.tool_call_id)) orphans.push(m.tool_call_id);
  }
  check(label + ' 无孤儿 tool 消息', orphans.length === 0, { orphans });
}

// 1. 正常成对：原样透传
{
  const wire = toWireMessages([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'a1', type: 'function', function: { name: 'read_file', arguments: '{}' } }], tool_results: [{ tool_call_id: 'a1', content: 'ok' }] },
    { role: 'assistant', content: 'done' },
  ]);
  assertPaired('正常成对', wire);
  check('正常成对 tool 结果内容保留', wire.some((m) => m.role === 'tool' && m.content === 'ok'));
}

// 2. 悬空（缺结果）：补占位而不是留空
{
  const wire = toWireMessages([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'call_00_x', type: 'function', function: { name: 'write_file', arguments: '{}' } }] },
    { role: 'user', content: 'again' },
  ]);
  assertPaired('悬空补占位', wire);
  const t = wire.find((m) => m.role === 'tool');
  check('悬空补占位 占位内容非空', !!(t && String(t.content).trim()), t);
}

// 3. 历史末尾的悬空也要配平
{
  const wire = toWireMessages([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'z1', type: 'function', function: { name: 'run_command', arguments: '{}' } }] },
  ]);
  assertPaired('末尾悬空', wire);
}

// 4. 部分结果缺失：只补缺的那个
{
  const wire = toWireMessages([
    { role: 'assistant', content: '', tool_calls: [
      { id: 'b1', type: 'function', function: { name: 'read_file', arguments: '{}' } },
      { id: 'b2', type: 'function', function: { name: 'edit_file', arguments: '{}' } },
    ], tool_results: [{ tool_call_id: 'b1', content: 'r1' }] },
  ]);
  assertPaired('部分缺失', wire);
  const tools = wire.filter((m) => m.role === 'tool');
  check('部分缺失 结果数=2', tools.length === 2, tools.length);
  check('部分缺失 保留真实结果', tools.some((m) => m.tool_call_id === 'b1' && m.content === 'r1'));
}

// 5. 孤儿 tool 消息被丢弃
{
  const wire = toWireMessages([
    { role: 'user', content: 'hi' },
    { role: 'tool', tool_call_id: 'ghost', content: 'x' },
    { role: 'assistant', content: 'ok' },
  ]);
  assertPaired('孤儿丢弃', wire);
  check('孤儿丢弃 未混入 tool 消息', !wire.some((m) => m.role === 'tool'), wire);
}

// 6. 全部 tool_call 缺 id：退化成普通 assistant 文本，不发 tool_calls
{
  const wire = toWireMessages([
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '思考中', tool_calls: [{ type: 'function', function: { name: '', arguments: '' } }] },
  ]);
  assertPaired('缺 id 退化', wire);
  check('缺 id 退化 不带 tool_calls', !wire.some((m) => m.tool_calls), wire);
  check('缺 id 退化 文本保留', wire.some((m) => m.role === 'assistant' && m.content === '思考中'));
}

// 7. 纯文本/图片消息的既有行为不回退
{
  const wire = toWireMessages([
    { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
    { role: 'assistant', content: 'ok' },
  ]);
  check('纯文本数组压成字符串', wire[0].content === 'a\nb', wire[0].content);
  check('含图片保留数组', Array.isArray(wire[1].content) && wire[1].content.length === 2);
  check('assistant 原样', wire[2].content === 'ok');
}

// 8. 多轮工具历史交错仍配平
{
  const wire = toWireMessages([
    { role: 'user', content: 'go' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }], tool_results: [{ tool_call_id: 'c1', content: 'A' }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'write_file', arguments: '{}' } }] },
    { role: 'assistant', content: 'end' },
  ]);
  assertPaired('多轮交错', wire);
}

/* ========= 8b~8d. 历史区工具结果折叠（P1-5「tool_calls 累积化」的配套护栏） =========
   背景：累积化**之前**，历史消息只剩末轮 1 个 tool_call，其余 tool_results 在 toWireMessages 里
   是孤儿被丢弃 —— 体积被意外挡住了。累积化后逐轮配平，那些老结果会真的进请求：实测全库 wire
   1.58MB → 19.37MB（12.3×），单条会话最坏 ≈25 万 tokens，发送即 400 / 超额消费。
   护栏：历史区（最后一个 user 之前）逐条封顶 2KB、总量封顶 48KB，越近越优先保内容。
   红线是「只压内容、不破配对」：tool_call_id 一个不能少，否则服务端整条拒收。 */
const BIG = 'x'.repeat(9000);   // 超单条上限（2KB）
const HUGE = 'y'.repeat(200000); // 足以吃光总预算（48KB）
{
  const wire = toWireMessages([
    { role: 'user', content: '第一轮' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'h1', type: 'function', function: { name: 'run_command', arguments: '{"cmd":"dir"}' } }], tool_results: [{ tool_call_id: 'h1', content: BIG }] },
    { role: 'user', content: '当前轮提问' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'h2', type: 'function', function: { name: 'run_command', arguments: '{"cmd":"now"}' } }], tool_results: [{ tool_call_id: 'h2', content: BIG }] },
  ]);
  assertPaired('折叠', wire);
  const hist = wire.filter((m) => m.role === 'tool' && m.tool_call_id === 'h1')[0];
  const cur = wire.filter((m) => m.role === 'tool' && m.tool_call_id === 'h2')[0];
  check('折叠：当前轮（最后一个 user 之后）的 tool 结果**原样**（模型正靠它干活，9000 字符不动）',
    !!(cur && cur.content.length === 9000 && !/已折叠/.test(cur.content)), cur && cur.content.length);
  check('折叠：历史区结果被压到单条上限内（≤2048）', !!(hist && hist.content.length <= 2048), hist && hist.content.length);
  check('折叠：历史区结果带折叠标记，且指向完整内容的去处', !!(hist && /已折叠/.test(hist.content) && /store\.json/.test(hist.content)), hist && hist.content.slice(-120));
  check('折叠：保留头部（跑的是什么命令 / 输出开头）', !!(hist && /^x/.test(hist.content)));
  check('折叠：保留尾部（错误信息常在尾部）', !!(hist && /x$/.test(hist.content)));
  check('折叠：tool_call_id 不丢（配对完整是红线，破了就是整条 400）', wire.filter((m) => m.role === 'tool').length === 2
    && wire.some((m) => m.role === 'tool' && m.tool_call_id === 'h1') && wire.some((m) => m.role === 'tool' && m.tool_call_id === 'h2'));
}
// 预算耗尽：越近越优先 —— 候选够多、吃光 48KB 之后，最远的那些压成一行占位
// ⚠ 两处夹具陷阱（第一版都踩过）：① 大结果必须落在**历史区**（最后一个 user 之前），
//   否则按设计原样放行，断言验的是空转；② 只放 2 条大结果时 48KB 预算根本用不完
//   （每条只吃单条上限 2KB），必须放够条数才验得出「预算耗尽」这条分支
{
  const two = toWireMessages([
    { role: 'user', content: 'start' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'f1', type: 'function', function: { name: 'run_command', arguments: '{}' } }], tool_results: [{ tool_call_id: 'f1', content: HUGE }] },
    { role: 'assistant', content: '', tool_calls: [{ id: 'f2', type: 'function', function: { name: 'run_command', arguments: '{}' } }], tool_results: [{ tool_call_id: 'f2', content: HUGE }] },
    { role: 'user', content: '当前轮' },
    { role: 'assistant', content: 'end' },
  ]);
  assertPaired('历史区两条大结果', two);
  const f1 = two.filter((m) => m.role === 'tool' && m.tool_call_id === 'f1')[0];
  const f2 = two.filter((m) => m.role === 'tool' && m.tool_call_id === 'f2')[0];
  check('历史区两条大结果：20 万字符各自被压到单条上限（2048），不是原样发', !!(f1 && f2 && f1.content.length === 2048 && f2.content.length === 2048), [f1 && f1.content.length, f2 && f2.content.length]);
  check('历史区两条大结果：合计远小于 50KB（40 万字符没进 wire）',
    two.filter((m) => m.role === 'tool').reduce((n, m) => n + m.content.length, 0) < 50000);

  // 40 条 × 4KB：单条想各吃 2KB → 合计 80KB，超 48KB 预算 → 最远的那些整条压成一行
  const many = [];
  many.push({ role: 'user', content: 'start' });
  for (let i = 0; i < 40; i++) {
    many.push({ role: 'assistant', content: '', tool_calls: [{ id: 'm' + i, type: 'function', function: { name: 'run_command', arguments: '{}' } }],
      tool_results: [{ tool_call_id: 'm' + i, content: ('m' + i + '-').repeat(1000) }] });
  }
  many.push({ role: 'user', content: '当前轮' });
  const w2 = toWireMessages(many);
  assertPaired('预算耗尽', w2);
  const toolOf = (id) => w2.filter((m) => m.role === 'tool' && m.tool_call_id === id)[0];
  const near = toolOf('m39'), far = toolOf('m0');
  check('预算耗尽：最近的（m39）仍留满单条上限 2048', !!(near && near.content.length === 2048), near && near.content.length);
  check('预算耗尽：最远的（m0）压成一行占位（不留半截噪音，也不占 tokens）', !!(far && far.content.length < 200 && /已折叠/.test(far.content)), far && far.content.length);
  check('预算耗尽：历史区总字节被压进预算内（80KB 需求 → 实发 < 50KB）',
    w2.filter((m) => m.role === 'tool').reduce((n, m) => n + m.content.length, 0) < 50000,
    w2.filter((m) => m.role === 'tool').reduce((n, m) => n + m.content.length, 0));
  check('预算耗尽：40 个 id 一个不少（折叠只压内容、不破配对）', w2.filter((m) => m.role === 'tool').length === 40
    && many.flatMap((m) => (m.tool_calls || []).map((c) => c.id)).every((id) => !!toolOf(id)));
}
// 独立 tool 消息（历史里 role:'tool' 那种形态）同样吃折叠
{
  const wire = toWireMessages([
    { role: 'user', content: 'start' },
    { role: 'assistant', content: '', tool_calls: [{ id: 's1', type: 'function', function: { name: 'run_command', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 's1', content: BIG },
    { role: 'user', content: '当前轮' },
    { role: 'assistant', content: '', tool_calls: [{ id: 's2', type: 'function', function: { name: 'run_command', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 's2', content: BIG },
  ]);
  assertPaired('独立tool折叠', wire);
  const s1 = wire.filter((m) => m.role === 'tool' && m.tool_call_id === 's1')[0];
  const s2 = wire.filter((m) => m.role === 'tool' && m.tool_call_id === 's2')[0];
  check('独立 tool 消息：历史那条被折叠', !!(s1 && s1.content.length <= 2048 && /已折叠/.test(s1.content)), s1 && s1.content.length);
  check('独立 tool 消息：当前轮那条原样', !!(s2 && s2.content.length === 9000), s2 && s2.content.length);
}

/* --------- 调试日志的响应写入：它挂在**每一条收尾路径**上，抛一次异常就是「发得出去、收不了尾」 ---------
   （正常收尾走 [DONE] 分支、工具轮与少数不发 [DONE] 的服务端各有一条；三条都调用它。）
   这里不验落盘内容——那条路要 electron 的 app.getPath，由 e2e 验（autoRouteDebugResponseKept）。 */
{
  check('writeDebugResponse：debugMode 关 → 直接返回，不碰盘', chat.writeDebugResponse({}, null, '', null) === undefined);
  check('writeDebugResponse：debugMode 开但环境没有 electron → 吞异常不抛', chat.writeDebugResponse({ debugMode: true }, { status: 200 }, 'buf', 'm') === undefined);
  check('writeDebugResponse：params 缺失（收尾路径兜底调用）也不抛', chat.writeDebugResponse(undefined, { status: 200 }, '', null) === undefined);
/* --------- 请求/响应的配对：响应必须落回**本条请求**那份，而不是「目录里最新那份」 ---------
   缺陷现场：并行会话（或工具轮的下一轮）在「请求写盘」与「响应写盘」之间插进一条新请求时，
   原先「读目录里最新那份 .json 再补写 response」的写法会把响应写进**别人的文件**，本条自己的
   response 永远空着 —— 于是「决策 vs 实际发出 vs 服务器盖章」三方对账少了盖章那一角，还污染了邻档。
   这里在临时 userData 里摆两份请求日志，只给「较早那份」的 rid 写响应，再逐字节核对两份文件。 */
sec('调试日志：响应按 requestId 配对（不串到别人的文件）', () => {
  const localdata = require('../src/main/localdata'); // debugDir 的真源（与 chat-service 里加载的是同一个模块实例）
  const dir = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'wire-debug-'));
  localdata.init(dir);
  const ddir = pathx.join(dir, 'debug');
  fsx.mkdirSync(ddir, { recursive: true });
  const ridA = 'aaaaaaaa-1111-4111-8111-111111111111';
  const ridB = 'bbbbbbbb-2222-4222-8222-222222222222';
  const fA = chat.debugFileName('2026-09-21T10-00-00-000Z', ridA);
  const fB = chat.debugFileName('2026-09-21T10-00-01-000Z', ridB);
  check('文件名带 requestId（配对靠的就是它）', fA === '2026-09-21T10-00-00-000Z-' + ridA + '.json' && fB !== fA, { fA, fB });
  check('没带 rid → 退回旧命名（老调用点照旧能用）', chat.debugFileName('2026-09-21T10-00-00-000Z', '') === '2026-09-21T10-00-00-000Z.json');
  check('rid 里的路径分隔符被换掉（文件名结构不押在 rid 长什么样上）', chat.debugFileName('t', 'a/b\\c d') === 't-a_b_c_d.json', chat.debugFileName('t', 'a/b\\c d'));
  const mk = (f, rid, model) => fsx.writeFileSync(pathx.join(ddir, f), JSON.stringify({ requestId: rid, request: { body: { model } } }));
  mk(fA, ridA, 'model-A');
  mk(fB, ridB, 'model-B');
  chat.writeDebugResponse({ debugMode: true, requestId: ridA, debugResponseLimit: 8000 }, { status: 200, headers: new Headers() }, 'resp-body', 'stamp-A');
  const a = JSON.parse(fsx.readFileSync(pathx.join(ddir, fA), 'utf8'));
  const b = JSON.parse(fsx.readFileSync(pathx.join(ddir, fB), 'utf8'));
  check('响应落回本条请求那份（最新那份是 B，但 A 才是自己的）', !!(a.response && a.response.status === 200 && a.response.model === 'stamp-A'), a.response && a.response.model);
  check('别人的日志一个字没被写（B 仍只有 request）', b.response === undefined, b.response);
  check('本条请求体没被覆盖', a.request.body.model === 'model-A');
  // 反向：不带 rid 时仍退回「最新那份」= 升级前行为，别让旧日志/老调用点变哑巴
  chat.writeDebugResponse({ debugMode: true, debugResponseLimit: 8000 }, { status: 200, headers: new Headers() }, 'x', 'stamp-none');
  check('不带 rid → 退回「最新那份」（老行为不变）', JSON.parse(fsx.readFileSync(pathx.join(ddir, fB), 'utf8')).response.model === 'stamp-none');
  // 工具轮：同一个 rid、每轮一个新时间戳（resumeChat 复用 requestId 再进 startChat）→ 取最新那轮那份
  const fA2 = chat.debugFileName('2026-09-21T10-00-02-000Z', ridA);
  mk(fA2, ridA, 'model-A2');
  chat.writeDebugResponse({ debugMode: true, requestId: ridA, debugResponseLimit: 8000 }, { status: 200, headers: new Headers() }, 'resp-2', 'stamp-A2');
  check('同 rid 多份（工具轮）：响应写进最新那轮，上一轮那份原样留着',
    JSON.parse(fsx.readFileSync(pathx.join(ddir, fA2), 'utf8')).response.model === 'stamp-A2'
    && JSON.parse(fsx.readFileSync(pathx.join(ddir, fA), 'utf8')).response.model === 'stamp-A');
  fsx.rmSync(dir, { recursive: true, force: true });
});
}

/* ================= 作业 3 第 3 步：hydrate（blobRef → dataUrl）+ 缺图降级 + 标题取材 =================
   背景：store v3 里图片只留 { blobRef }，wire 要的是 image_url.url 里的 dataUrl。
   发送前必须 hydrate 回来；blob 文件丢了（用户手删 blobs/、迁移中断、换机只拷了 store.json）
   必须降级为文本，绝不能把 { blobRef } 当 url 发出去，也不能抛错把整条请求带崩。 */

const hydrateMessages = need('hydrateMessages', () => null);
const titleExcerpt = need('titleExcerpt', () => '');
const trimDebugContent = need('trimDebugContent', (c) => c);
const writeDebugResponse = need('writeDebugResponse', () => {});
const debugFileName = need('debugFileName', (t) => t + '.json');

const tmpUd = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'wire-hydrate-'));
blobs.init(tmpUd);
// 真实 1x1 PNG（真实像素数据，不是假头）：hydrate 出来的 dataUrl 必须逐字节等于原图
const PNG1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
const put1 = blobs.putDataUrl(PNG1x1);
const REF = put1 && put1.ref;

// 9. hydrate：引用在、blob 在 → 换回 dataUrl，且不改入参
sec('9. hydrate：blobRef → dataUrl', () => {
  check('前置：blob 落盘成功且可取到 dataUrl', !!(REF && blobs.exists(REF) && blobs.readDataUrl(REF) === PNG1x1), put1);
  const src = [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', blobRef: REF, name: 'pixel.png' }] }];
  const h = hydrateMessages(src);
  const p = h && h[0] && h[0].content && h[0].content[1];
  check('hydrate：图片 part 变成 dataUrl', !!(p && p.image_url && p.image_url.url === PNG1x1), p);
  check('hydrate：换出的 part 不带 blobRef', !!(p && p.blobRef === undefined), p);
  check('hydrate：name 保留', !!(p && p.name === 'pixel.png'), p);
  check('hydrate：文本 part 原样', !!(h[0].content[0] && h[0].content[0].text === '看图'));
  check('hydrate：不改入参（原 part 仍是 blobRef、没有 image_url）', !!(src[0].content[1].blobRef && src[0].content[1].image_url === undefined), src[0].content[1]);
  check('hydrate：幂等（再 hydrate 一次结果逐字节相同）', JSON.stringify(hydrateMessages(h)) === JSON.stringify(h));
  const already = { type: 'image_url', image_url: { url: PNG1x1 } };
  const h2 = hydrateMessages([{ role: 'user', content: [already] }]);
  check('hydrate：已是 dataUrl 的 part 原样返回（同一对象，不重复读盘）', h2[0].content[0] === already);
  const strMsg = { role: 'user', content: 'hi' };
  check('hydrate：字符串 content 的消息原样返回', hydrateMessages([strMsg])[0] === strMsg);
  const toolMsg = { role: 'tool', tool_call_id: 't1', content: '{"ok":true}' };
  check('hydrate：tool 消息原样返回', hydrateMessages([toolMsg])[0] === toolMsg);
  // 送得出去：hydrate 后 toWireMessages 仍认得这是图片消息
  const wire = toWireMessages(h);
  check('hydrate 后送得出去：wire 保留图片数组（hasImage 命中）', Array.isArray(wire[0].content) && wire[0].content.length === 2, wire[0]);
  check('hydrate 后送得出去：wire 的图片 url 是 dataUrl', !!(wire[0].content[1].image_url && wire[0].content[1].image_url.url === PNG1x1));
  check('hydrate 后送得出去：wire 里无 blobRef 残留', !/blobRef/.test(JSON.stringify(wire)));
});

// 10. 缺图：降级文本，绝不发 blobRef、绝不崩
sec('10. 缺图降级', () => {
  const ghost = { hash: 'a'.repeat(64), ext: 'png', mime: 'image/png', bytes: 10, w: 1, h: 1 };
  const src = [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', blobRef: ghost }] }];
  const h = hydrateMessages(src);
  const p = h && h[0] && h[0].content && h[0].content[1];
  check('缺图：降级为文本 part [图片缺失：<hash8>]', !!(p && p.type === 'text' && p.text === '[图片缺失：aaaaaaaa]'), p);
  check('缺图：原消息文本不丢', !!(h[0].content[0].text === '看图'));
  const wire = toWireMessages(h);
  check('缺图：wire 压成字符串（hasImage 不再命中）', typeof wire[0].content === 'string', wire[0].content);
  check('缺图：wire 内容含缺失提示', /\[图片缺失：aaaaaaaa\]/.test(String(wire[0].content)), wire[0].content);
  check('缺图：wire 里既无 blobRef 也无 image_url', !/blobRef|image_url/.test(JSON.stringify(wire)), wire);
  // 畸形引用（穿越/大写/短 hash）不把原文回显进正文
  const bad = hydrateMessages([{ role: 'user', content: [{ type: 'image_url', blobRef: { hash: '../x', ext: 'png' } }] }]);
  check('缺图：畸形引用降级为 [图片缺失：未知]（不回显 ../）', !!(bad[0].content[0].text === '[图片缺失：未知]'), bad[0].content[0]);
  const noRef = hydrateMessages([{ role: 'user', content: [{ type: 'image_url' }] }]);
  check('缺图：既无 url 也无引用不抛错', Array.isArray(noRef[0].content));
  // 同一轮里「一张好图 + 一张缺图」：好的照样发，缺的只降级自己
  const mixed = hydrateMessages([{ role: 'user', content: [{ type: 'image_url', blobRef: REF }, { type: 'image_url', blobRef: ghost }] }]);
  const wireMix = toWireMessages(mixed);
  check('混合：好图仍以 dataUrl 发出', Array.isArray(wireMix[0].content) && wireMix[0].content.some((x) => x.image_url && x.image_url.url === PNG1x1), wireMix[0].content);
  const t = wireMix[0].content.find((x) => x.type === 'text');
  check('混合：缺图降级文本同时存在', !!(t && t.text === '[图片缺失：aaaaaaaa]'), wireMix[0].content);
});

// 11. T3 标题取材：图片 part 一律丢弃（不 hydrate），只走文本
sec('11. T3 标题取材（makeTitle 同款口径）', () => {
  const imgOnly = titleExcerpt([{ role: 'user', content: [{ type: 'image_url', blobRef: REF }] }], '');
  check('仅图片消息：取材为空（无 base64 / 无 [object Object]）', imgOnly === '用户：\n助手：', imgOnly);
  check('仅图片消息：取材不含 blobRef', !/blobRef/.test(imgOnly), imgOnly);
  const withData = titleExcerpt([{ role: 'user', content: [{ type: 'image_url', image_url: { url: PNG1x1 } }] }], '');
  check('老格式 dataUrl 图：同样进取材（不搬 base64）', withData === '用户：\n助手：', withData);
  const mixed = titleExcerpt([{ role: 'user', content: [{ type: 'text', text: '这张图讲什么' }, { type: 'image_url', blobRef: REF }] }], '图里是只猫');
  check('文本+图片：文本保留且无 base64', /这张图讲什么/.test(mixed) && !/data:image/.test(mixed), mixed);
  check('文本+图片：助手正文保留', /图里是只猫/.test(mixed), mixed);
});

// 12. T4 调试日志截断：图片 url ≤ 80 字符
sec('12. T4 调试 JSON 截断', () => {
  const out = trimDebugContent([{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: PNG1x1 } }]);
  const url = out[1] && out[1].image_url && out[1].image_url.url;
  check('长 dataUrl 被截断到 80 字符 + 标原长', typeof url === 'string' && url.indexOf(PNG1x1) !== 0 && url.slice(0, 80) === PNG1x1.slice(0, 80) && /共 \d+ 字符/.test(url), url);
  check('截断后整块体积远小于原图 base64', JSON.stringify(out).length < 200, JSON.stringify(out).length);
  const short = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }];
  check('短 url 原样保留', trimDebugContent(short)[0].image_url.url === 'data:image/png;base64,AA');
  // ⚠ 这条断言在隐私批次 2 里改过口径：以前只判「长度 == 200」，不带任何标记 ——
  // 于是读到日志的人分不清「模型就说了 200 字」还是「后面被截了」。现在截断必须留尾巴，
  // 所以判据改成「前 200 字原样 + 尾巴写明原文 500 字」。
  check('字符串 content 截到 200 且带尾巴（不再静默截断）',
    trimDebugContent('y'.repeat(500)).slice(0, 200) === 'y'.repeat(200)
    && /截断：原文 500 字符/.test(trimDebugContent('y'.repeat(500))), trimDebugContent('y'.repeat(500)).slice(-24));
  const refOnly = [{ type: 'image_url', blobRef: REF }];
  check('未 hydrate 的 blobRef part 原样保留（不抹掉引用信息）', trimDebugContent(refOnly)[0] === refOnly[0]);

  /* ---- 隐私批次 2：缺口就在这里 ----
     以前只处理「字符串 content 截 200」与「image_url.url 截 80」，于是两条路完全没盖到：
       ① 数组里的 text part —— 带文字+图片发一条长消息，正文整段进 debug JSON；
       ② tool_calls 的 arguments —— write_file 的整份文件内容就是那个 JSON 字符串，原样落盘。 */
  const longText = 'z'.repeat(500);
  const arrOut = trimDebugContent([{ type: 'text', text: longText }]);
  check('数组里的 text part 也截断（以前字符串截、数组里不截）',
    arrOut[0].text.length < longText.length && /截断：原文 500 字符/.test(arrOut[0].text), arrOut[0].text.slice(-24));
  check('其它类型的 part 原样保留（只认 text / image_url）',
    (() => { const p = { type: 'weird', payload: longText }; return trimDebugContent([p])[0] === p; })());

  const trimMsg = need('trimDebugMessage', (m) => m);
  const toolMsg = {
    role: 'assistant', content: '',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.txt', content: longText }) } }],
  };
  const tm = trimMsg(toolMsg);
  check('trimDebugMessage：tool_calls.arguments 被截断（write_file 的整份文件内容不再落盘）',
    tm.tool_calls[0].function.arguments.length < 320 && /截断：原文 \d+ 字符/.test(tm.tool_calls[0].function.arguments),
    tm.tool_calls[0].function.arguments.slice(-24));
  check('trimDebugMessage：不改入参（原消息里 arguments 仍完整）', toolMsg.tool_calls[0].function.arguments.length > 400);
  check('trimDebugMessage：id / name 等其它字段原样保留（日志还要能看出这是哪次调用）',
    tm.tool_calls[0].id === 'c1' && tm.tool_calls[0].function.name === 'write_file' && tm.role === 'assistant');
  check('trimDebugMessage：没有 tool_calls 的消息也照常处理', trimMsg({ role: 'user', content: longText }).content.length < 300);

  const clipBody = need('clipDebugBody', (s) => s);
  const limOf = need('debugLimitOf', () => 0);
  const bigBody = 'data: {"choices":[]}\n'.repeat(500);
  const clipped = clipBody(bigBody, 500);
  check('clipDebugBody：长响应截到 limit 附近 + 尾巴写明原始长度',
    clipped.length < 700 && /原始 SSE 共 \d+ 字符/.test(clipped), clipped.slice(-40));
  check('clipDebugBody：短响应原样返回（不无谓加尾巴）', clipBody('abc', 500) === 'abc');
  check('clipDebugBody：limit=0 视为不截断（用户显式选择，不当成「截到 0 字」）', clipBody(bigBody, 0) === bigBody);
  check('debugLimitOf：0 → Infinity（不截断）/ 非法或负数 → 默认 / 正数 → 原值',
    limOf(0, 200) === Infinity && limOf('abc', 200) === 200 && limOf(-3, 200) === 200 && limOf(77, 200) === 77);
  check('trimDebugContent 显式 limit 生效（设置里的「每段正文最多多少字」走这条）',
    trimDebugContent(longText, 10).slice(0, 10) === 'z'.repeat(10) && trimDebugContent(longText, 10).length < 40);
});

/* 13. T3 端到端：仅图片消息触发的标题请求里不能出现 base64 / blobRef（本地 mock 抓请求体） */
const titleEvents = [];
const fakeWin = { isDestroyed: () => false, webContents: { send: (ch, p) => { if (ch === 'session:title') titleEvents.push(p); } } };
let seenBody = null;
const metaServer = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    try { seenBody = JSON.parse(raw); } catch { seenBody = null; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '"仅图片消息"' } }] }));
  });
});

function waitFor(pred, ms) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    (function poll() {
      if (pred()) return resolve();
      if (Date.now() - t0 > (ms || 5000)) return reject(new Error('timeout waiting 标题响应'));
      setTimeout(poll, 20);
    })();
  });
}

/* 15. 跨协议续聊（2026-12）：存储形状（assistant.tool_calls + tool_results）→ toWireMessages →
      protocol.buildBody 喂给**另一家**方言。加这一节之前这条路一条判据都没有，
      一测就揪出两处（都改了，见 protocol.js 的 callName 与 geminiReqSeed）：
       ① functionResponse.name 填的是 tool_call_id，不是函数名 —— Gemini 靠 name 把响应配回
          上一轮的 functionCall，填 id 配不上（模型看不见工具结果，或整条 400）；
       ② gemini 合成的 tool_call id 每轮都从 index 0 重新开始 —— 跨工具轮撞车，渲染层按 id
          去重累积就把新调用当重复丢掉（历史少一条调用、结果却还在）。
     这一节钉的是「换一家接着聊，历史里的工具轮仍然配得平」，不是翻译细节（细节归 test-protocol）。 */
console.log('\n15. 跨协议续聊：存储形状 → wire → anthropic/gemini 都还配得平');
{
  const P = require('../src/shared/protocol');
  const stored = [
    { role: 'user', content: '读两个文件' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'call_abc123', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
      // id 故意用 gemini 合成形状 + 名字与 id 尾巴不一致：证明 name 取自调用声明，不是从 id 猜的
      { id: 'gemini-7-0-list_dir', type: 'function', function: { name: 'list_dir', arguments: '{"path":"."}' } },
    ], tool_results: [{ tool_call_id: 'call_abc123', content: 'A' }, { tool_call_id: 'gemini-7-0-list_dir', content: 'B' }] },
    { role: 'user', content: '继续' },
  ];
  const wire = toWireMessages(stored);
  assertPaired('跨协议·wire', wire);

  check('openai：恒等（同一份 wire 原样发，默认零行为变化）',
    P.buildBody('openai', { model: 'm', messages: wire }).body.messages === wire);

  const a = P.buildBody('anthropic', { model: 'm', messages: wire }).body;
  const ai = a.messages.findIndex((m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_use'));
  const useIds = ai < 0 ? [] : a.messages[ai].content.filter((b) => b.type === 'tool_use').map((b) => b.id);
  const trIds = ai < 0 ? [] : ((a.messages[ai + 1] && a.messages[ai + 1].content) || []).filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
  check('anthropic：两个 tool_use、id 原样带过去（它就靠 id 配对）',
    JSON.stringify(useIds) === JSON.stringify(['call_abc123', 'gemini-7-0-list_dir']), useIds);
  check('anthropic：紧跟一条 user 消息里两个 tool_result 与 id 一一对应',
    ai >= 0 && a.messages[ai + 1].role === 'user' && JSON.stringify(trIds) === JSON.stringify(useIds), trIds);

  const g = P.buildBody('gemini', { model: 'm', messages: wire }).body;
  const mi = g.contents.findIndex((c) => c.parts.some((p) => p.functionCall));
  const fcNames = mi < 0 ? [] : g.contents[mi].parts.filter((p) => p.functionCall).map((p) => p.functionCall.name);
  const frNames = mi < 0 ? [] : ((g.contents[mi + 1] && g.contents[mi + 1].parts) || []).filter((p) => p.functionResponse).map((p) => p.functionResponse.name);
  check('gemini：两个 functionCall、名字是函数名', JSON.stringify(fcNames) === JSON.stringify(['read_file', 'list_dir']), fcNames);
  check('gemini：functionResponse.name 是**函数名**（填 id 配不上 → 看不见结果或 400）',
    JSON.stringify(frNames) === JSON.stringify(['read_file', 'list_dir']), frNames);
}

function finish() {
  try { fsx.rmSync(tmpUd, { recursive: true, force: true }); } catch {}
  console.log('\nWIRE-TEST pass=' + pass + ' fail=' + fail);
  // 失败时摘要也镜像到 stderr：退出码非 0 的运行器可能整段丢掉 stdout（CODEMAP 陷阱 19）
  if (fail) console.error('WIRE-TEST pass=' + pass + ' fail=' + fail);
  // 纯 node、无未关句柄：用 exitCode 收尾让 stdout 自然刷干净（勿改成 process.exit()）
  process.exitCode = fail ? 1 : 0;
}

(async function titleEndToEnd() {
  await new Promise((r) => metaServer.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + metaServer.address().port;
  console.log('\n13. T3 标题请求不含图片 base64（端到端）');
  try {
    await chat.summarizeTitle(fakeWin, {
      sessionId: 's1',
      baseUrl: base,
      apiKey: 'k',
      model: 'm',
      // 仅图片消息（v3 引用形态）+ 带图带文的消息，取最后一条 user = 带文那条
      messages: [
        { role: 'user', content: [{ type: 'image_url', blobRef: REF }] },
        { role: 'assistant', content: '好的' },
        { role: 'user', content: [{ type: 'text', text: '这张图讲什么' }, { type: 'image_url', blobRef: REF }, { type: 'image_url', image_url: { url: PNG1x1 } }] },
      ],
    }, '图里是只猫');
    check('标题请求已发出（mock 收到请求体）', !!seenBody, seenBody);
    const sys = seenBody && seenBody.messages && seenBody.messages[0];
    const usr = seenBody && seenBody.messages && seenBody.messages[1];
    check('标题请求体只有 system+user 两条', !!(seenBody && seenBody.messages && seenBody.messages.length === 2), seenBody && seenBody.messages && seenBody.messages.length);
    check('标题请求：system 提示词在位', !!(sys && sys.role === 'system'), sys);
    check('标题请求：user 取材是字符串（不是数组）', !!(usr && typeof usr.content === 'string'), usr);
    check('标题请求：无 base64 图片', !/data:image/.test(JSON.stringify(seenBody)), String(usr && usr.content).slice(0, 60));
    check('标题请求：无 blobRef 残留', !/blobRef/.test(JSON.stringify(seenBody)));
    check('标题请求：user 文本被带上', !!(usr && /这张图讲什么/.test(usr.content)), usr && usr.content);
    check('标题请求：assistant 正文被带上', !!(usr && /图里是只猫/.test(usr.content)), usr && usr.content);
    await waitFor(() => titleEvents.length > 0);
    check('标题经 session:title 回推（引号已剥）', titleEvents[0].title === '仅图片消息' && titleEvents[0].sessionId === 's1', titleEvents[0]);
  } catch (e) {
    fail++;
    const line = 'FAIL  T3 标题端到端 :: ' + (e && e.message ? e.message : String(e));
    console.log(line);
    console.error(line);
  }
  metaServer.close();
  // 14. hydrate 真的挂在发送路径上（不是只在导出里能跑）——抓 startChat 出站请求体
  console.log('\n14. hydrate 在 startChat 出站请求体上生效（端到端）');
  const sseBodies = [];
  const sseServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      try { sseBodies.push(JSON.parse(raw)); } catch { sseBodies.push(null); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => sseServer.listen(0, '127.0.0.1', r));
  const sbase = 'http://127.0.0.1:' + sseServer.address().port;
  const dones = [];
  const win2 = { isDestroyed: () => false, webContents: { send: (ch, p) => { if (ch === 'chat:done') dones.push(p); } } };
  chat.startChat(win2, {
    requestId: 'h1', baseUrl: sbase, apiKey: 'k', model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', blobRef: REF, name: 'pixel.png' }] }],
  });
  await waitFor(() => dones.length > 0);
  const b1 = sseBodies[0];
  const sent = b1 && b1.messages && b1.messages[0] && b1.messages[0].content; // 无 systemPrompt → user 在 messages[0]
  check('startChat：出站请求体里图片已是 dataUrl', !!(Array.isArray(sent) && sent[1] && sent[1].image_url && sent[1].image_url.url === PNG1x1), sent);
  check('startChat：出站请求体无 blobRef 残留', !/blobRef/.test(JSON.stringify(b1)));
  dones.length = 0;
  sseBodies.length = 0;
  chat.startChat(win2, {
    requestId: 'h2', baseUrl: sbase, apiKey: 'k', model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', blobRef: { hash: 'b'.repeat(64), ext: 'png' } }] }],
  });
  await waitFor(() => dones.length > 0);
  const b2 = sseBodies[0];
  const sent2 = b2 && b2.messages && b2.messages[0] && b2.messages[0].content;
  check('startChat 缺图：出站内容降级为字符串（不同发 blobRef 对象）', typeof sent2 === 'string', sent2);
  check('startChat 缺图：出站内容含缺失提示', /\[图片缺失：bbbbbbbb\]/.test(String(sent2)), sent2);
  check('startChat 缺图：出站请求体无 blobRef 残留', !/blobRef/.test(JSON.stringify(b2)));
  sseServer.close();
})().then(finish).catch((e) => {
  fail++;
  console.error('FAIL  titleEndToEnd 外部异常 :: ' + (e && e.message ? e.message : String(e)));
  finish();
});
