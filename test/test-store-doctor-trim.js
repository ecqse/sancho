// test-store-doctor-trim.js — store-doctor 的两条截断命令（trim-tools / trim-reasoning）单测（纯 node）
//
// 手法与 test-blobs-gc.js 同一套：store-doctor.js 的 userData 取自 `process.env.APPDATA + /mini-chat`，
// 把子进程的 APPDATA 指到临时目录 → 假 store.json 走**全链路**，绝不碰真库。
// 写盘路径还要再躲一层：ensureClosed 的判据是「**本仓库**路径下的 electron 进程」，所以写操作从
// 仓库**副本**（临时目录里只放 store-doctor.js + 它 require 的两个模块）里跑 —— 那样闸门放行，
// 截断/备份/落盘才真被执行到（在本仓库里直跑必然被 BLOCKED，那就成了「没测」而不是「通过」）。
//
// 一个文件测两条命令（同族先例：test-secrets.js 测模式表 + 消费它的两条命令）：它们共用
// store-doctor 里那份唯一实现 trimText()，而「截哪个字段」的差别正是最能串味的地方 —— 所以这里
// 每条断言都带**反向**那一半（截 reasoning 不许动 tool_results，反之亦然）。
//
// 钉住的判据：① 保留头 4KB + 标记，原字节数进 trimmedFrom/reasoningTrimmedFrom；
// ② 恰好等于档位的**不截**（> 才截）；③ **二次运行幂等**（不许重贴标记、不许把原始字节数改小
// ——旧实现的真缺陷，见 trimText 头注释）；④ 想截得更狠仍照做，且标记里还是最初那个字节数；
// ⑤ 写盘前必定留一份与改动前**逐字节相同**的备份；⑥ 无可截内容时一个字都不写；
// ⑦ 非字符串的 reasoning（null/数字/对象）原样活着；⑧ 参数 0/NaN 回落 4KB 默认档、8 就是 8KB；
// ⑨ 加密库直接拒绝；⑩ 在本仓库直跑被 ensureClosed 挡住（有 Sancho 在跑时的正确行为）。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const DOCTOR = path.join(root, 'tools', 'store-doctor.js');

let pass = 0, fail = 0;
function check(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
    pass++;
  } catch (e) {
    console.log('FAIL ' + name + ' -> ' + e.message);
    console.error('FAIL ' + name + ' -> ' + e.message); // 陷阱 19：退出码非 0 的运行器只回显 stderr
    fail++;
  }
}

const LONG = 6000;          // 超过 4KB 档的正文长度
const LIMIT = 4 * 1024;     // 默认档（KB 参数缺省/非法时的那个）
const rep = (ch, n) => ch.repeat(n);

// 假 userData：APPDATA/<tmp>/mini-chat/store.json（本文件不需要 blobs/）
function makeProfile(storeObj) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-'));
  const ud = path.join(tmp, 'mini-chat');
  fs.mkdirSync(ud, { recursive: true });
  const file = path.join(ud, 'store.json');
  fs.writeFileSync(file, JSON.stringify(storeObj, null, 2), 'utf8');
  return { tmp, ud, file };
}

// 夹具：一条 assistant 消息同时带 reasoning 与 tool_results（串味就是在这条上露头）
function storeWith(over) {
  return {
    version: 3,
    settings: { workspace: '' },
    sessions: [{
      id: 's1', title: 'keep-me', updatedAt: 123,
      messages: [
        {
          id: 'm1', role: 'assistant', content: 'answer-body',
          reasoning: rep('R', LONG),
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
          tool_results: [{ tool_call_id: 'c1', content: rep('T', LONG) }],
        },
        { id: 'm2', role: 'assistant', content: 'short', reasoning: rep('S', 100) },
        { id: 'm3', role: 'assistant', content: 'boundary-eq', reasoning: rep('E', LIMIT) },
        { id: 'm4', role: 'assistant', content: 'boundary-plus', reasoning: rep('F', LIMIT + 1) },
        { id: 'm5', role: 'assistant', content: 'junk', reasoning: 123 },
        { id: 'm6', role: 'assistant', content: 'null-junk', reasoning: null },
        {
          id: 'm7', role: 'assistant', content: 'tools-short',
          tool_results: [{ tool_call_id: 'c7', content: rep('t', 50) }],
        },
      ],
    }],
    ...(over || {}),
  };
}

function copyRepo() {
  if (copyRepo._dir) return copyRepo._dir; // 一次跑里复用同一份副本（12 次 check 各建一份只是白花时间）
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-copy-'));
  fs.mkdirSync(path.join(copy, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(copy, 'src', 'main'), { recursive: true });
  fs.copyFileSync(DOCTOR, path.join(copy, 'tools', 'store-doctor.js'));
  // 工具 require 的模块要跟着搬，否则副本里 MODULE_NOT_FOUND，整条写盘路径测不到
  // （2026-09-18 因漏搬 secrets.js 红过一次；2026-12 真源感知批次新增 store-db.js）
  for (const m of ['blobs.js', 'secrets.js', 'store-db.js']) {
    fs.copyFileSync(path.join(root, 'src', 'main', m), path.join(copy, 'src', 'main', m));
  }
  copyRepo._dir = copy;
  return copy;
}

function run(cmd, args, profile, inCopy) {
  const env = Object.assign({}, process.env, { APPDATA: profile.tmp });
  delete env.ELECTRON_RUN_AS_NODE;
  const cwd = inCopy === false ? root : copyRepo();
  const script = path.join(cwd, 'tools', 'store-doctor.js');
  const r = spawnSync(process.execPath, [script, cmd].concat(args || []), {
    cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

const blocked = (r) => r.code === 2 && /\[BLOCKED\]/.test(r.out);
const readStore = (p) => JSON.parse(fs.readFileSync(p.file, 'utf8'));
const msgOf = (s, id) => s.sessions[0].messages.find((m) => m.id === id);

/* ---- ① trim-tools：截工具结果，绝不动 reasoning ---- */
check('trim-tools：截到 4KB + 标记、原字节数留档，同一条消息的 reasoning 一个字不动', () => {
  const p = makeProfile(storeWith());
  const r = run('trim-tools', [], p);
  assert.strictEqual(r.code, 0, '应正常退出：\n' + r.out);
  assert.ok(/\[OK\] trimmed 1 tool_result bodies/.test(r.out), '夹具里只有 m1 超档，应截 1 条：\n' + r.out);
  const s = readStore(p);
  const m1 = msgOf(s, 'm1');
  const c = m1.tool_results[0].content;
  assert.ok(c.startsWith(rep('T', LIMIT)), '应保留头 4KB');
  assert.strictEqual(c.charAt(LIMIT), '\n', '标记应紧跟在头 4KB 之后');
  assert.ok(/trimmed by store-doctor, was 5\.9 KB\]$/.test(c), '标记里的原字节数不对：' + JSON.stringify(c.slice(-60)));
  assert.strictEqual(m1.tool_results[0].trimmedFrom, LONG, 'trimmedFrom 应为原始字节数');
  assert.strictEqual(m1.reasoning.length, LONG, 'trim-tools 竟然动了 reasoning');
  assert.strictEqual(msgOf(s, 'm7').tool_results[0].content, rep('t', 50), '短工具结果被动了');
  assert.strictEqual(msgOf(s, 'm2').reasoning, rep('S', 100), '短 reasoning 被动了');
});

/* ---- ② trim-reasoning：只截思考，绝不动工具结果（两条命令的反向那一半） ---- */
check('trim-reasoning：截思考正文、reasoningTrimmedFrom 留档，tool_results 一个字不动', () => {
  const p = makeProfile(storeWith());
  const r = run('trim-reasoning', [], p);
  assert.strictEqual(r.code, 0, '应正常退出：\n' + r.out);
  assert.ok(/\[OK\] trimmed 2 reasoning trace\(s\)/.test(r.out), '应截 m1 + m4：\n' + r.out);
  assert.ok(/never re-sent to the API/.test(r.out), '缺「不回发」的说明：\n' + r.out);
  const s = readStore(p);
  const m1 = msgOf(s, 'm1');
  assert.ok(m1.reasoning.startsWith(rep('R', LIMIT)), '应保留头 4KB');
  assert.strictEqual(m1.reasoning.charAt(LIMIT), '\n', '标记应紧跟在头 4KB 之后');
  assert.strictEqual(m1.reasoningTrimmedFrom, LONG, 'reasoningTrimmedFrom 应为原始字节数');
  assert.strictEqual(m1.tool_results[0].content, rep('T', LONG), 'trim-reasoning 竟然动了 tool_results');
  assert.strictEqual(m1.content, 'answer-body', '正文被动了');
  assert.deepStrictEqual(m1.tool_calls, [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }], 'tool_calls 被动了');
  assert.strictEqual(s.sessions[0].title, 'keep-me', 'title 被动了');
  assert.strictEqual(s.sessions.length, 1, '会话数变了');
});

/* ---- ③ 界线：正好等于档位的不截，多一个字节才截 ---- */
check('界线：reasoning 恰好 4096 字节不截；4097 字节才截（> 而不是 >=）', () => {
  const p = makeProfile(storeWith());
  run('trim-reasoning', [], p);
  const s = readStore(p);
  assert.strictEqual(msgOf(s, 'm3').reasoning, rep('E', LIMIT), '正好在档位的不该动');
  assert.strictEqual(msgOf(s, 'm3').reasoningTrimmedFrom, undefined, '没截的块不该有留档字段');
  assert.ok(/^F{100,}/.test(msgOf(s, 'm4').reasoning), 'm4 应保住头一段');
  assert.strictEqual(msgOf(s, 'm4').reasoningTrimmedFrom, LIMIT + 1, 'm4 应留档原始字节数');
});

/* ---- ④ 二次运行幂等：不重贴标记、不把原始字节数改小、不重写盘 ---- */
check('幂等：同一档跑第二遍报「无可截」且磁盘逐字节不变（原始字节数不许被改小）', () => {
  const p = makeProfile(storeWith());
  run('trim-reasoning', [], p);
  const after1 = fs.readFileSync(p.file);
  const r2 = run('trim-reasoning', [], p);
  assert.strictEqual(r2.code, 0, r2.out);
  assert.ok(/\[OK\] no reasoning trace over 4 KB; nothing to trim\./.test(r2.out), '第二遍应报无可截：\n' + r2.out);
  assert.ok(fs.readFileSync(p.file).equals(after1), '第二遍竟然重写了 store.json');
  assert.strictEqual(msgOf(readStore(p), 'm1').reasoningTrimmedFrom, LONG, '原始字节数被改小了（旧缺陷的形状）');
});

check('幂等：trim-tools 同理（第二遍无可截 + 标记里的原字节数仍是 5.9 KB）', () => {
  const p = makeProfile(storeWith());
  run('trim-tools', [], p);
  const after1 = fs.readFileSync(p.file);
  const r2 = run('trim-tools', [], p);
  assert.strictEqual(r2.code, 0, r2.out);
  assert.ok(/\[OK\] no tool_result over 4 KB; nothing to trim\./.test(r2.out), r2.out);
  assert.ok(fs.readFileSync(p.file).equals(after1), '第二遍竟然重写了 store.json');
  const c = msgOf(readStore(p), 'm1').tool_results[0].content;
  assert.ok(/was 5\.9 KB\]$/.test(c), '标记里的原字节数被改小了：' + JSON.stringify(c.slice(-60)));
});

/* ---- ⑤ 截得更狠（4KB → 1KB）仍照做，且标记里还是最初那个字节数 ---- */
check('更狠的档：先 4KB 再 1KB，截到 1KB 且标记里的「was N KB」仍是最初的原长度', () => {
  const p = makeProfile(storeWith());
  run('trim-reasoning', [], p);
  const r = run('trim-reasoning', ['1'], p);
  assert.strictEqual(r.code, 0, r.out);
  const m1 = msgOf(readStore(p), 'm1');
  assert.strictEqual(m1.reasoning.slice(0, 1024), rep('R', 1024), '应截到 1KB');
  assert.strictEqual(m1.reasoning.charAt(1024), '\n', '标记应紧跟 1KB 之后');
  assert.ok(/was 5\.9 KB\]$/.test(m1.reasoning), '标记里应是**最初**的 5.9KB：' + JSON.stringify(m1.reasoning.slice(-60)));
  assert.strictEqual(m1.reasoningTrimmedFrom, LONG, '原始字节数应保持最初的');
});

/* ---- ⑥ 备份：写盘前留一份与改动前逐字节相同的 store.backup-*.json ---- */
check('写盘前备份：备份与改动前的字节逐一相同，且就在 userData 下', () => {
  const p = makeProfile(storeWith());
  const before = fs.readFileSync(p.file);
  run('trim-reasoning', [], p);
  const baks = fs.readdirSync(p.ud).filter((n) => /^store\.backup-.+\.json$/.test(n));
  assert.strictEqual(baks.length, 1, '应恰好留一份备份：' + JSON.stringify(fs.readdirSync(p.ud)));
  const b = fs.readFileSync(path.join(p.ud, baks[0]));
  assert.ok(b.equals(before), '备份与改动前的字节不一致（那它就不是备份）');
  assert.notStrictEqual(b.length, fs.statSync(p.file).size, '正文没变？那这条命令没干活');
});

/* ---- ⑦ 无可截内容：一个字都不写（连备份都不做） ---- */
check('无可截内容：明说「无可截」且 store.json 逐字节不变', () => {
  const p = makeProfile({ version: 3, settings: {}, sessions: [{ id: 's', title: 't', messages: [{ id: 'm', role: 'assistant', content: 'x', reasoning: 'short' }] }] });
  const before = fs.readFileSync(p.file);
  const r = run('trim-reasoning', [], p);
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(/nothing to trim/.test(r.out), r.out);
  assert.ok(fs.readFileSync(p.file).equals(before), 'store.json 被改动了');
});

/* ---- ⑧ 脏数据：非字符串的 reasoning 原样活着，不许被改写成字符串或删掉 ---- */
check('脏数据：reasoning 为 123 / null 的消息原样活着（既不抛错也不被改写）', () => {
  const p = makeProfile(storeWith());
  const r = run('trim-reasoning', [], p);
  assert.strictEqual(r.code, 0, r.out);
  const s = readStore(p);
  assert.strictEqual(msgOf(s, 'm5').reasoning, 123, '数字 reasoning 被改写了');
  assert.strictEqual(msgOf(s, 'm6').reasoning, null, 'null reasoning 被改写了');
  assert.strictEqual(msgOf(s, 'm5').content, 'junk', '邻居字段被动了');
});

/* ---- ⑨ 参数：0 / 缺省 / 非数字 → 4KB；8 → 8KB ---- */
check('参数：0 与 NaN 回落 4KB 默认档，8 就是 8KB', () => {
  const p1 = makeProfile(storeWith());
  run('trim-reasoning', ['0'], p1);
  assert.strictEqual(msgOf(readStore(p1), 'm1').reasoning.charCodeAt(LIMIT), 10, '0 应回落 4KB 档');
  const p2 = makeProfile(storeWith());
  run('trim-reasoning', ['abc'], p2);
  assert.strictEqual(msgOf(readStore(p2), 'm1').reasoning.charCodeAt(LIMIT), 10, '非数字应回落 4KB 档');
  const p3 = makeProfile(storeWith());
  const r3 = run('trim-reasoning', ['8'], p3);
  assert.strictEqual(r3.code, 0, r3.out);
  const c3 = msgOf(readStore(p3), 'm1').reasoning;
  assert.ok(/\[OK\] no reasoning trace over 8 KB; nothing to trim\./.test(r3.out), '8KB 档下 6000 字节不该被截：\n' + r3.out);
  assert.strictEqual(c3, rep('R', LONG), '8KB 档竟然截了');
});

/* ---- ⑩ 加密库：直接拒绝（写命令会把加密历史覆盖成明文空库） ---- */
check('加密库：trim-reasoning 直接拒绝（exit 非 0 + ENCRYPTED），一个字不写', () => {
  const p = makeProfile({ version: 3, settings: {}, sessions: [], sessionsEnc: 'enc:v1:' + Buffer.from('ciphertext').toString('base64') });
  const before = fs.readFileSync(p.file);
  const r = run('trim-reasoning', [], p);
  assert.notStrictEqual(r.code, 0, '这种情况必须非零退出：\n' + r.out);
  assert.ok(/ENCRYPTED/.test(r.out), '没看到 ENCRYPTED 提示：\n' + r.out);
  assert.ok(fs.readFileSync(p.file).equals(before), '拒绝时竟然写了盘');
});

/* ---- ⑪ 运行闸门：在本仓库直跑（有 Sancho 在跑时）必须被挡住 ---- */
check('在本仓库直跑 trim-reasoning 会被 ensureClosed 挡住（有 electron 在跑时的正确行为）', () => {
  const p = makeProfile(storeWith());
  const before = fs.readFileSync(p.file);
  const r = run('trim-reasoning', [], p, false);
  if (!blocked(r)) {
    console.log('      SKIP：当前本仓库没有 electron 在跑，闸门无从触发（非失败）');
    return;
  }
  assert.strictEqual(r.code, 2, '闸门应 exit 2：\n' + r.out);
  assert.ok(fs.readFileSync(p.file).equals(before), '被挡住却写了盘');
});

console.log('\nTRIM-TEST pass=' + pass + ' fail=' + fail);
if (fail) console.error('TRIM-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
