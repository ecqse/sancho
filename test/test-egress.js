// test-egress.js — 出网台账（egress）与「台账绝不许把请求带走」的护栏
// 纯 node 可跑：node test/test-egress.js
//
// 事故背景（2026-09-23，批次 31 施工中）：chat-service 的 doFetch 里记台账那一行调用了一个
// **从没定义过**的辅助函数 countImageParts → ReferenceError 在 fetch **之前**抛出 → 被重试循环
// 当成网络错误试两次（1s + 3s）→ 最后走到 `chat:error`，界面上是
// 「请求失败：countImageParts is not defined」。用户看到的是「发不出消息」，
// 而缺陷本身只是「台账里少一列」—— 这个放大过程才是本文件要钉住的东西。
//
// 三组：
//   [A] countImageParts 是纯函数（形状边界 + **绝不扫字符串正文**）
//   [B] 台账抛错也不许把请求带走（**行为断言**：猴补 egress.note 让它炸，看请求还发不发得出去）
//   [C] egress 自己的三条纪律（一行一条 / 绝不记正文 / 未初始化即静默 no-op）
//       + **safeNote 包住实参求值**（thunk 里抛错也吞掉）+ 调用点静态护栏（别再裸调 egress.note，别退回对象字面量）
//
// 纪律：FAIL 行同时写 stderr（有的运行器在退出码非 0 时只回显 stderr，见 CODEMAP 陷阱 19）。
const chat = require('../src/main/chat-service');
const egress = require('../src/main/egress');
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
    console.error(line);
  }
}
// 缺导出时不静默跳过：每条断言各自真红（与 test-tools / test-wire 同一纪律）
function need(name, fallback) {
  const f = chat[name];
  check('chat-service 导出 ' + name, typeof f === 'function');
  return typeof f === 'function' ? f : fallback;
}
function sec(name, bodyFn) {
  console.log('\n' + name);
  try { bodyFn(); } catch (e) {
    fail++;
    const line = 'FAIL  ' + name + ' 抛错中断 :: ' + (e && e.message ? e.message : String(e));
    console.log(line);
    console.error(line);
  }
}

// 1x1 PNG（最小合法 dataUrl）：本文件只关心「结构化图片 part」的形状，不关心像素
const PNG1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
// 台账「绝不记正文」的哨兵串：长得像密钥，正文里带着它走一遍，整份台账文件里都不许出现
const SENTINEL = 'sk-EGRESS-SENTINEL-MUST-NOT-APPEAR-0123456789';

const tmp = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'minichat-egress-'));
blobs.init(tmp);
egress.init(tmp);
const LEDGER = egress.logPath();
function ledgerText() { try { return fsx.readFileSync(LEDGER, 'utf8'); } catch { return ''; } }

/* ---------------- [A] countImageParts：纯函数 ---------------- */
const countImageParts = need('countImageParts', () => 0);

sec('[A] countImageParts 纯函数', () => {
  const two = [
    { role: 'system', content: '你是助手' }, // 字符串 content：不是 part 数组，跳过
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: PNG1x1 } }] },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: PNG1x1 } }, { type: 'image_url', image_url: { url: PNG1x1 } }] },
  ];
  check('数得对：3 张图（1 张 + 2 张跨消息累加；text/system/字符串 content 都不算）', countImageParts(two) === 3, countImageParts(two));
  check('空数组 → 0', countImageParts([]) === 0);
  check('undefined → 0', countImageParts(undefined) === 0);
  check('null → 0', countImageParts(null) === 0);
  check('非数组（字符串）→ 0', countImageParts('x') === 0);
  check('非数组（数字）→ 0', countImageParts(42) === 0);
  check('元素畸形（null / 无 content / content 不是数组）→ 0', countImageParts([null, {}, { content: {} }, { content: 'x' }]) === 0);
  check('part 畸形（null / 无 type / type 是别的）→ 0', countImageParts([{ content: [null, {}, { type: 'text' }, { type: 'IMAGE_URL' }] }]) === 0);
  // 「只认结构化 part、绝不扫字符串正文」：read_file 出来的源码正文里就含 "data:image" 字样（真库里 3 处），
  // 扫它等于把工具输出当成图片计数 —— 与 store v3 迁移同一条纪律。
  check('不扫正文：text part 里含 data:image 字样不算图片',
    countImageParts([{ role: 'tool', content: [{ type: 'text', text: 'const u = "' + PNG1x1 + '"' }] }]) === 0);
});

/* ---------------- [B] 台账抛错不许把请求带走（行为断言） ---------------- */
// 用一个真 SSE 服务器接住请求：能拿到出站体 = 请求真的发出去了。
function startSseServer() {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      try { bodies.push(JSON.parse(raw)); } catch { bodies.push(null); }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, bodies, base: 'http://127.0.0.1:' + server.address().port }));
  });
}
function waitFor(fn, ms, what) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      let v = false;
      try { v = fn(); } catch { v = false; }
      if (v) return resolve(true);
      if (Date.now() - t0 > ms) return reject(new Error('超时等待：' + (what || '条件')));
      setTimeout(tick, 20);
    };
    tick();
  });
}
// 发一轮并收回所有事件（chat:done / chat:error），返回现场
async function sendOnce(base, tag, messages) {
  const evts = [];
  const win = { isDestroyed: () => false, webContents: { send: (ch, p) => evts.push({ ch, p }) } };
  chat.startChat(win, {
    requestId: 'egress-' + tag, baseUrl: base, apiKey: 'k', model: 'm',
    messages: messages || [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: PNG1x1 } }] }],
  });
  await waitFor(() => evts.some((e) => e.ch === 'chat:done' || e.ch === 'chat:error'), 8000, tag + ' 收尾事件');
  return {
    errors: evts.filter((e) => e.ch === 'chat:error').map((e) => e.p && e.p.message),
    dones: evts.filter((e) => e.ch === 'chat:done').map((e) => e.p),
  };
}

(async () => {
  const { server, bodies, base } = await startSseServer();
  // 调用点护栏的真源：egress.safeNote（收 thunk）。缺导出就直接红，别静默跳过
  check('egress 导出 safeNote（调用点护栏的真源）', typeof egress.safeNote === 'function');

  // [B1] 台账自己炸：这正好重演事故的形状（只不过当年是 ReferenceError、现在是 Error）
  const origNote = egress.note;
  const before = bodies.length;
  let r1 = null;
  try {
    egress.note = () => { throw new Error('台账炸了（测试注入）'); };
    check('safeNote：台账抛错时吞掉并回 null（不把异常交给调用方）', egress.safeNote({ kind: 'chat' }) === null);
    r1 = await sendOnce(base, 'boom');
  } finally {
    egress.note = origNote;
  }
  console.log('\n[B] 台账抛错不许把请求带走');
  check('台账抛错：请求**仍然发出去了**（服务器收到出站体）—— 这是本次事故的核心断言', bodies.length === before + 1, { got: bodies.length - before });
  check('台账抛错：没有 chat:error（用户不该看到「请求失败」）', r1 && r1.errors.length === 0, r1 && r1.errors);
  check('台账抛错：这一轮照常收尾（chat:done 到了）', !!(r1 && r1.dones.length === 1), r1 && r1.dones);
  check('台账抛错：出站体没被改坏（还是那份 messages）', !!(bodies[before] && Array.isArray(bodies[before].messages) && bodies[before].messages.length === 1), bodies[before] && bodies[before].messages);

  // [B2] 台账正常：该记的还得记全（兜底不许把台账变成哑巴）
  const linesBefore = ledgerText().split('\n').filter(Boolean).length;
  const r2 = await sendOnce(base, 'ok');
  const after = ledgerText().split('\n').filter(Boolean);
  const line = after[after.length - 1] || '';
  check('台账正常：这一轮没报错', r2.errors.length === 0, r2.errors);
  check('台账正常：真写了一行', after.length === linesBefore + 1, { before: linesBefore, after: after.length, line });
  check('台账正常：这一行是 chat 且带 rid', / EGRESS kind=chat /.test(line) && line.indexOf('rid=egress-ok') > 0, line);
  check('台账正常：imgs=1（图片 part 数真的算出来了）', /(^| )imgs=1(?=\s|$)/.test(line), line);
  check('台账正常：msgs / bytes / sha 都在', /(^| )msgs=1(?=\s|$)/.test(line) && /(^| )bytes=\d+(?=\s|$)/.test(line) && /(^| )sha=[0-9a-f]{16}(?=\s|$)/.test(line), line);

  // [B3] 缺图那一张不算（口径 = 「真的出网的那份 body」：hydrate 已把悬空引用降级成文本 part）
  const linesB3 = ledgerText().split('\n').filter(Boolean).length;
  await sendOnce(base, 'missing', [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', blobRef: { hash: 'f'.repeat(64), ext: 'png' } }] }]);
  const l3 = ledgerText().split('\n').filter(Boolean);
  check('缺图降级成文本 part → 台账记 imgs=0（数的是出网那份）', l3.length === linesB3 + 1 && /(^| )imgs=0(?=\s|$)/.test(l3[l3.length - 1]), l3[l3.length - 1]);

  server.close();

  /* ---------------- [C] egress 自己的纪律 ---------------- */
  console.log('\n[C] egress 三条纪律 + 调用点静态护栏');
  const t0 = ledgerText();
  const w = egress.note({ kind: 'title', requestId: 'sentinel-1', model: 'm', body: '{"messages":[{"content":"' + SENTINEL + '"}]}' });
  check('note 返回写下去的那一行（单测据此不必读盘）', typeof w === 'string' && w.indexOf('EGRESS') > 0, w);
  const t1 = ledgerText();
  check('纪律③绝不记正文：整份台账文件里搜不到正文哨兵串', t1.indexOf(SENTINEL) === -1);
  check('纪律③指纹与字节数照记（不存正文也能对账）', /(^| )sha=[0-9a-f]{16}(?=\s|$)/.test(w) && /(^| )bytes=\d+(?=\s|$)/.test(w), w);
  check('纪律①一行一条：note 一次只多一行', t1.split('\n').filter(Boolean).length === t0.split('\n').filter(Boolean).length + 1);
  const w2 = egress.note({ kind: 'chat', model: 'a\nb\nc' });
  check('纪律①值里的换行被压平（否则一条会被读成三条）', typeof w2 === 'string' && w2.split('\n').length === 2, w2);
  check('未初始化即静默 no-op：不抛、回 null', (() => { egress.reset(); try { return egress.note({ kind: 'chat' }) === null; } finally { egress.init(tmp); } })());

  /* 护栏包住的是「求值」，不只是 note 内部 —— 本批新增（上一版没盖住这个洞）。
     上一版调用点写 `noteEgress({ … })`：对象字面量在**进入任何 try 之前**就求完了，与裸调在这一点上没区别。
     现在参数是 thunk，下面两条测的正是这件事。 */
  check('safeNote：thunk 里的计算抛错也吞掉（护栏真的包住了实参求值）',
    egress.safeNote(() => { throw new Error('算形状炸了（测试注入）'); }) === null);
  check('safeNote：thunk 正常时照记一行（加了护栏不许变成哑巴）',
    typeof egress.safeNote(() => ({ kind: 'title', requestId: 'thunk-ok' })) === 'string');
  // 台账只留主机名：阿里云那条的 query 上就躺着签名与 AccessKeyId，照抄进台账等于把「反泄漏」写成「泄漏源」
  check('只留主机名：带 query 的地址进去，落盘的是 host= 且 query 一个字都没有', (() => {
    const w = egress.note({ kind: 'balance', url: 'https://business.aliyuncs.com/?Signature=SECRETSIG&AccessKeyId=AKID' });
    return typeof w === 'string' && /(^| )host=business\.aliyuncs\.com(?=\s|$)/.test(w)
      && w.indexOf('SECRETSIG') === -1 && w.indexOf('AKID') === -1;
  })());

  // 静态反向护栏：调用点必须写 `egress.safeNote(() => ({ … }))`。
  // 事故的形状是「调用点多写了一个没人定义的名字」，而护栏要盖的正是那一次求值 ——
  // 所以钉的是**调用点的写法**，不是模块内部。
  const readMain = (p) => fsx.readFileSync(pathx.join(__dirname, '..', 'src', 'main', p), 'utf8');
  const src = readMain('chat-service.js');
  check('chat-service 里不再有裸调（一律走 safeNote）', !/egress\.note\(/.test(src));
  check('发送链路的调用点是 egress.safeNote(() => ({ ... })) 且带 kind chat',
    /egress\.safeNote\(\(\) => \(\{[\s\S]{0,1200}?kind: 'chat'/.test(src));
  check('chat-service 记 title（那次用户看不见的静默请求）', /kind: 'title'/.test(src));
  check('chat-service 记 models（点「获取列表」那一次出网）', /kind: 'models'/.test(src));
  const bal = readMain('balance.js');
  check('balance.js 里没有裸调 egress.note(', /egress\.note\(/.test(bal) === false);
  check('balance.js 两条链路都记 balance（DeepSeek /user/balance + 阿里云 BSS）',
    (bal.match(/kind: 'balance'/g) || []).length === 2, (bal.match(/kind: 'balance'/g) || []).length);

  // ipc.js 的注入：台账里 prov= 必须是**确切归属**（某个 provider id，或明确写 '(settings)'）。
  // 反面形状是「空串回落」——那样落盘的这一行没有 prov=，与「这段代码忘了注入」长得一模一样，
  // 而对账的人只能靠这一个字段回答「用谁的钥匙发出去的」。e2e 台账里
  // `kind=models host=127.0.0.1:9` 那行就是这么来的（上一版把认 provider 的 find 藏在 `if (!apiKey)` 里，
  // 于是渲染层带了 Key 的调用恒不写 prov=）。本批已修，这条钉住它不许回来。
  const ipc = readMain('ipc.js');
  const injects = ipc.match(/providerId:\s*[^\n]+/g) || [];
  check('ipc.js 每处 providerId 注入都给出确切归属（不许空串回落）',
    injects.length >= 4 && injects.every((s) => !/\|\|\s*''/.test(s)), injects);
  check('ipc.js 认不出 provider 时写 (settings)（而不是什么都不写）',
    /providerId:[^\n]*'\(settings\)'/.test(ipc));

  /* ---------------- [D] 封卷：旧卷永不覆盖（审计资料永久保存，2026-12 用户拍板） ----------------
     旧实现到 512KB 就 rename 到固定的 .1 —— 第二次轮转把上一份 .1 盖掉，等于定期丢审计历史。
     这一组连写三轮，每轮都验「前面每一卷的内容一个字节都没变」。
     没有这组断言的话，把 rotateIfBig 改回固定 .1 也照样绿（台账少了历史，没有任何症状）。 */
  console.log('\n[D] 封卷只增不覆盖');
  {
    const t2 = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'minichat-egress-rot-'));
    egress.init(t2);
    const f = egress.logPath();
    fsx.mkdirSync(pathx.dirname(f), { recursive: true }); // note 自己会建，但这里要先手动填内容
    const vol = (n) => f + '.' + n;
    const read = (p) => { try { return fsx.readFileSync(p, 'utf8'); } catch { return null; } };
    // 每轮：先把当前文件填到超过上限（内容带轮次标记），再 note 一行触发封卷
    const fill = (tag) => fsx.appendFileSync(f, 'x'.repeat(egress.MAX_BYTES + 16) + ' ' + tag + '\n');
    fill('round-1');
    const l1 = egress.note({ kind: 'chat', requestId: 'rot-1' });
    const v1 = read(vol(1));
    check('第一轮到量：当前文件封成 .1，内容原样（带 round-1 标记）',
      typeof l1 === 'string' && v1 !== null && v1.indexOf('round-1') > 0 && read(f).indexOf('round-1') === -1, { l1 });
    check('第一轮：新文件里只有刚记的那一行', read(f).split('\n').filter(Boolean).length === 1, read(f));

    fill('round-2');
    egress.note({ kind: 'chat', requestId: 'rot-2' });
    const v2 = read(vol(2));
    check('第二轮到量：封成 .2（不是把 .1 盖掉）', v2 !== null && v2.indexOf('round-2') > 0, { v2: v2 && v2.length });
    check('第二轮：.1 逐字节没变（旧卷永不覆盖 —— 本次改动的核心断言）', read(vol(1)) === v1);

    fill('round-3');
    egress.note({ kind: 'chat', requestId: 'rot-3' });
    check('第三轮到量：封成 .3，.1/.2 都还在且内容没变',
      read(vol(3)) !== null && read(vol(3)).indexOf('round-3') > 0 && read(vol(1)) === v1 && read(vol(2)) === v2);
    check('三卷 + 当前文件 = 四份，一份都没丢',
      [f, vol(1), vol(2), vol(3)].every((p) => read(p) !== null));
    // 卷号只认纯数字：旁边放个 .bak 之类的文件不该被当成卷、也不该被覆盖
    fsx.writeFileSync(f + '.bak', 'user file');
    fill('round-4');
    egress.note({ kind: 'chat', requestId: 'rot-4' });
    check('非数字后缀（.bak）不占卷号、也不被碰', read(f + '.bak') === 'user file' && read(vol(4)) !== null);
    fsx.rmSync(t2, { recursive: true, force: true });
    egress.init(tmp); // 后面的静态护栏组不读盘，但把状态摆回去（与本文件其它组同一纪律）
  }

  /* ---------------- [E] 台账查看器（2026-12「为什么我自己不可以读」） ----------------
     钉的语义：只收卷号不收路径 / 只读（读一卷前后文件逐字节不变）/ 解析不丢行 /
     新→旧 / 读不到要说话（ok:false，不是空表装没事）/ 截断明说。 */
  console.log('\n[E] 台账查看器 volumes / readVolume / parseLine');
  {
    const t3 = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'minichat-egress-view-'));
    egress.init(t3);
    // 未初始化：两个接口都要说话/no-op，不抛
    egress.reset();
    check('未初始化：volumes 回空数组（不抛）', Array.isArray(egress.volumes()) && egress.volumes().length === 0);
    check('未初始化：readVolume 回 ok:false + 原因（不是空表）', (() => { const r = egress.readVolume(0); return r.ok === false && /未初始化/.test(r.error); })());
    egress.init(t3);
    check('还没有台账：readVolume(0) 说话（还没发过请求）', (() => { const r = egress.readVolume(0); return r.ok === false && /还没有台账/.test(r.error); })());
    // 写三行不同 kind + 一行外部工具写的怪行
    egress.note({ kind: 'chat', requestId: 'v-1', url: 'https://api.example.com/v1', model: 'm1', body: '{"a":1}' });
    egress.note({ kind: 'models', url: 'https://api.example.com/v1' });
    egress.note({ kind: 'balance', url: 'https://business.aliyuncs.com/?Signature=X' });
    fsx.appendFileSync(egress.logPath(), '一行怪东西（外部工具写的）\n');
    const before = fsx.readFileSync(egress.logPath(), 'utf8');
    const r = egress.readVolume(0);
    check('读活卷 ok，4 行一行不丢（含怪行）', r.ok === true && r.total === 4 && r.rows.length === 4, r);
    check('新→旧：第一行是最后写的怪行', r.rows[0].raw.indexOf('一行怪东西') === 0, r.rows[0]);
    check('怪行解析不出也照回（fields 空 + raw 原文）', Object.keys(r.rows[0].fields).length === 0 && r.rows[0].raw.length > 0);
    check('balance 行解析出 kind/host（query 不落盘也就解析不到）', r.rows[1].fields.kind === 'balance' && r.rows[1].fields.host === 'business.aliyuncs.com', r.rows[1]);
    check('chat 行解析出 rid/model/bytes/sha', r.rows[3].fields.kind === 'chat' && r.rows[3].fields.rid === 'v-1' && /^[0-9a-f]{16}$/.test(r.rows[3].fields.sha), r.rows[3]);
    check('只读：读一卷前后文件逐字节不变', fsx.readFileSync(egress.logPath(), 'utf8') === before);
    check('parseLine：值里含 = 只劈第一个（rid 带 = 也切得对）', egress.parseLine('2026-12-05T00:00:00.000Z EGRESS kind=chat rid=a=b').fields.rid === 'a=b');
    // 卷号护栏：非整数/负数/带路径段一律拒（渲染层只递整数，这里钉主进程也不信它）
    for (const bad of ['../store', '0/../x', -1, 1.5, 'x', null]) {
      const rb = egress.readVolume(bad);
      check('非法卷号拒绝：' + JSON.stringify(bad), rb.ok === false, rb);
    }
    check('不存在的封卷说话（没有第 7 卷）', (() => { const r7 = egress.readVolume(7); return r7.ok === false && /没有第 7 卷/.test(r7.error); })());
    // 造一个封卷 + 一个不相关文件：volumes 只认严格文件名模式
    fsx.writeFileSync(egress.logPath() + '.1', '2026-12-04T00:00:00.000Z EGRESS kind=chat host=old.example.com\n');
    fsx.writeFileSync(egress.logPath() + '.bak', 'not a volume');
    fsx.writeFileSync(pathx.join(t3, 'logs', 'streams.log'), 'other log');
    const vs = egress.volumes();
    check('volumes 只列活卷+数字封卷（.bak / streams.log 不算）', vs.length === 2 && vs[0].vol === 0 && vs[1].vol === 1, vs);
    const r1 = egress.readVolume(1);
    check('读封卷 ok 且解析正确', r1.ok === true && r1.rows[0].fields.host === 'old.example.com', r1);
    // 截断明说：灌超过 VIEW_MAX_ROWS 行
    const big = Array.from({ length: egress.VIEW_MAX_ROWS + 5 }, (_, i) => '2026-12-05T00:00:00.000Z EGRESS kind=chat rid=bulk-' + i).join('\n') + '\n';
    fsx.writeFileSync(egress.logPath(), big);
    const rb = egress.readVolume(0);
    check('超行数封顶：truncated:true 且 total 报实数', rb.ok === true && rb.truncated === true && rb.rows.length === egress.VIEW_MAX_ROWS && rb.total === egress.VIEW_MAX_ROWS + 5, { rows: rb.rows.length, total: rb.total });
    check('封顶取的是最新那批（尾行 bulk-最后）', rb.rows[0].fields.rid === 'bulk-' + (egress.VIEW_MAX_ROWS + 4), rb.rows[0]);
    fsx.rmSync(t3, { recursive: true, force: true });
    egress.init(tmp); // 状态摆回去（与本文件其它组同一纪律）
  }

  fsx.rmSync(tmp, { recursive: true, force: true });
  console.log('\nTOTAL pass=' + pass + ' fail=' + fail);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  fail++;
  const line = 'FAIL  test-egress 外部异常 :: ' + (e && e.message ? e.message : String(e));
  console.log(line);
  console.error(line);
  console.log('\nTOTAL pass=' + pass + ' fail=' + fail);
  process.exit(1);
});
