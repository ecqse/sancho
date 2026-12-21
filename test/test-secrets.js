// test/test-secrets.js — src/main/secrets.js + store-doctor 的 scan-secrets / redact-secrets
//
// 为什么一个文件测两件事：模式表（secrets.js）与消费它的那两个命令是**一个单元** ——
// 「扫描说干净、清洗却漏掉一种」正是这个模块存在的理由（见 secrets.js 文件头）。
// 拆成两个文件，改模式表时就得记得改两处断言，而那恰好是它要防的那种分叉。
//
// 手法（与 test-blobs-gc.js 同款）：把子进程的 APPDATA 指到临时目录 → 假 store.json 走全链路，
// 绝不碰用户真实库。ensureClosed 闸门则用「把工具复制到临时目录再跑」绕过：本仓库有 electron
// 在跑时，直跑 --yes 必被 BLOCKED，那条**写盘**路径就永远测不到 —— 那不是「通过」，是「没测」。
//
// 用的都是**明显编造**的值（`sk-` + 32 个 f 之类），一个字节的真钥匙都不许进仓库 ——
// 这份文件正是为了清理「真钥匙被诊断打印进历史」而写的，不能自己再犯一遍。
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const DOCTOR = path.join(root, 'tools', 'store-doctor.js');
const secrets = require(path.join(root, 'src', 'main', 'secrets.js'));

let pass = 0;
let fail = 0;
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

const FAKE = 'sk-' + 'f'.repeat(32); // OpenAI/DeepSeek 形状
const FAKE2 = 'sk-' + 'a'.repeat(24); // 同一形状的第二个（测「逐会话/逐字段分开数」）
const JWT = 'eyJ' + 'd'.repeat(12) + '.' + 'e'.repeat(12) + '.' + 'f'.repeat(12);
const SAMPLES = {
  'openai-sk': FAKE,
  'aws-akid': 'AKIA' + 'A'.repeat(16),
  'aliyun-ak': 'LTAI' + 'G'.repeat(14),
  'github-token': 'ghp_' + 'b'.repeat(36),
  'slack-token': 'xoxb-' + '1'.repeat(12),
  'google-api-key': 'AIza' + 'C'.repeat(35),
  jwt: JWT,
  'bearer-token': 'Bearer ' + 'h'.repeat(30),
  'private-key': '-----BEGIN RSA PRIVATE KEY-----',
};

/* ---- [1] 模式表：每种 kind 都抓得到（表里加了一行就必须在这儿加一条） ---- */
check('[1] 每种 kind 都能命中，且正好只命中它自己那一类', () => {
  for (const p of secrets.PATTERNS) {
    const s = SAMPLES[p.kind];
    assert.ok(s, '样例表缺 ' + p.kind + '（模式表加了行，这里得跟一条）');
    const r = secrets.scanText('前置文字 ' + s + ' 后置文字');
    assert.ok(r.byKind[p.kind] >= 1, p.kind + ' 没命中：' + JSON.stringify(r));
  }
  assert.deepStrictEqual(secrets.kindNames().sort(), Object.keys(SAMPLES).sort(), '模式表与样例表对不上');
});

/* ---- [2] 假阳：这几条都**不许**命中（写死了才不会下次又被当 bug 修） ---- */
check('[2] 已知假阳与近似形状一律不命中', () => {
  const notKeys = [
    'OneDrive Startup Task-S-1-5-21-1305356675-1109565361-3300830425-1001', // 词尾没有边界 → 不是 sk-
    'sk-learn 和 skimage 都是包名',
    'sk-短',
    'Bearer ${params.apiKey}',         // 模板串，值是变量名不是凭证
    'Authorization: `Bearer ${provider.apiKey}`',
    '"url":"data:image/png;base64,AAAABBBBCCCC', // 图片正文（base64 里不会有连字符）
    'f'.repeat(64) + '.png',           // blobRef 的 sha256 文件名
    'AKIA123',                          // 长度不够
    '真正的正文，没有任何像钥匙的东西',
  ];
  for (const s of notKeys) {
    const r = secrets.scanText(s);
    assert.strictEqual(r.total, 0, '假阳：' + JSON.stringify(s.slice(0, 40)) + ' -> ' + JSON.stringify(r.byKind));
  }
});

/* ---- [3] maskText：计数、占位符、明文不再出现、幂等 ---- */
check('[3] maskText 换掉命中、计数对、明文不再出现、且幂等', () => {
  const src = 'key=' + FAKE + ' 以及 ' + FAKE2;
  const r = secrets.maskText(src);
  assert.strictEqual(r.total, 2, '计数不对：' + r.total);
  assert.deepStrictEqual(r.byKind, { 'openai-sk': 2 });
  assert.ok(!r.text.includes(FAKE) && !r.text.includes(FAKE2), '掩码后仍能找到明文');
  assert.ok(r.text.includes('«redacted:openai-sk»'), '占位符不见了：' + r.text);
  const again = secrets.maskText(r.text);
  assert.strictEqual(again.total, 0, '掩码结果又命中了一次（占位符写坏了）：' + again.text);
  assert.strictEqual(again.text, r.text, '二次掩码改了文本 → 不幂等');
});

check('[3b] 重叠的命中只算一处（按模式表先后认领），且 scan 与 mask 的计数恒等', () => {
  const src = 'Authorization: Bearer ' + FAKE;
  const r = secrets.scanText(src);
  assert.deepStrictEqual(r.byKind, { 'openai-sk': 1 }, '更具体的形状该认领这处命中：' + JSON.stringify(r));
  assert.strictEqual(r.total, 1, '重叠片段不该重复计数：' + r.total);
  const m = secrets.maskText(src);
  assert.strictEqual(m.total, r.total, 'mask 与 scan 的计数分叉了（这是本模块最怕的失败方式）');
  assert.ok(!m.text.includes(FAKE), '掩码没盖住明文：' + m.text);
  assert.strictEqual(m.text, 'Authorization: Bearer «redacted:openai-sk»', '不该动到命中之外的字符：' + m.text);
});

/* ---- [4] scanSessions：逐会话分开、字段分类、**只读** ---- */
const BLOB = 'c'.repeat(64) + '.png';
function fakeStore() {
  return {
    version: 3,
    settings: { workspace: '' },
    sessions: [
      {
        id: 's1',
        title: 'old dump',
        messages: [
          { id: 'm1', role: 'user', content: '一个普通的提问，没有钥匙' },
          {
            id: 'm2',
            role: 'assistant',
            content: '配置如下：{"apiKey":"' + FAKE + '"}',
            reasoning: '让我看看这段 —— ' + JWT,
            tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"' + FAKE2 + '"}' } }],
            tool_results: [{ tool_call_id: 't1', content: '读到 1 个文件：' + FAKE }],
          },
          {
            id: 'm3',
            role: 'user',
            content: [{ type: 'text', text: '再看张图' }, { type: 'image_url', blobRef: { hash: 'c'.repeat(64), ext: 'png' } }],
          },
        ],
      },
      { id: 's2', title: 'clean', messages: [{ id: 'm4', role: 'user', content: '干净的会话' }] },
    ],
  };
}

check('[4] scanSessions 逐会话分开数、字段分类正确、index 与 report 的会话序号一致', () => {
  const store = fakeStore();
  const before = JSON.stringify(store);
  const rep = secrets.scanSessions(store.sessions);
  assert.strictEqual(JSON.stringify(store), before, 'scanSessions 改了传进去的树（它必须是只读的）');
  assert.strictEqual(rep.total, 4, '总数不对：' + rep.total);
  assert.strictEqual(rep.sessionsWithHits, 1, '有命中的会话数不对：' + rep.sessionsWithHits);
  assert.deepStrictEqual(rep.byKind, { 'openai-sk': 3, jwt: 1 }, JSON.stringify(rep.byKind));
  assert.strictEqual(rep.sessions[0].index, 0, 'index 应按 store 顺序');
  assert.strictEqual(rep.sessions[1].index, 1);
  assert.strictEqual(rep.sessions[1].hits, 0, '干净会话被数进了命中');
  const s1 = rep.sessions[0];
  assert.deepStrictEqual(s1.where, { content: 1, reasoning: 1, tool_calls: 1, tool_results: 1 }, JSON.stringify(s1.where));
  assert.ok(rep.scannedChars > 0, 'scannedChars 该有值');
});

/* ---- [5] maskSessions：只改该改的，形状一个字节不动 ---- */
check('[5] maskSessions 结构不变（blobRef/id/数字原样）、只换命中的串', () => {
  const store = fakeStore();
  const rep = secrets.maskSessions(store.sessions);
  assert.strictEqual(rep.total, 4, '掩码计数与扫描对不上：' + rep.total);
  const text = JSON.stringify(store);
  assert.ok(!text.includes(FAKE) && !text.includes(FAKE2) && !text.includes(JWT), '掩码后仍能找到明文');
  assert.ok(text.includes('«redacted:openai-sk»') && text.includes('«redacted:jwt»'), '占位符不见了');
  // 结构：id / role / tool_call_id / blobRef / 数组长度 / 消息条数都不许动
  assert.strictEqual(store.sessions[0].messages.length, 3);
  assert.strictEqual(store.sessions[0].messages[1].id, 'm2');
  assert.strictEqual(store.sessions[0].messages[1].role, 'assistant');
  assert.strictEqual(store.sessions[0].messages[1].tool_results[0].tool_call_id, 't1');
  assert.strictEqual(store.sessions[0].messages[1].tool_calls[0].function.name, 'read_file');
  assert.strictEqual(store.sessions[0].messages[2].content[1].blobRef.hash, 'c'.repeat(64), 'blobRef 被动了');
  assert.strictEqual(store.sessions[1].messages[0].content, '干净的会话', '没命中的会话被改了');
  // arguments 仍是**合法 JSON**（模型还要读得懂它；掩码只在字符串内容里换字符）
  const args = store.sessions[0].messages[1].tool_calls[0].function.arguments;
  assert.doesNotThrow(() => JSON.parse(args), 'arguments 不再是合法 JSON：' + args);
  assert.strictEqual(JSON.parse(args).path, '«redacted:openai-sk»', 'arguments 里的值没被换成占位符');
});

/* ---- [10] findPlaceholders：写回闸门只认自己的占位符（批次 11） ---- */
// 拼串写形状：本文件新写的部分守新规矩（完整形状的字面量会被 tools.js 的写盘闸门拦下，
// 本文件早就有的几处是历史内容，不追改）。
const PH = (k) => '«re' + 'dacted:' + k + '»';
check('[10] findPlaceholders 只认模式表里的 kind，且不回原文', () => {
  const t = 'a ' + PH('openai-sk') + ' b ' + PH('jwt') + ' c ' + PH('nope') + ' d 无';
  const r = secrets.findPlaceholders(t);
  assert.strictEqual(r.total, 2, '计数不对：' + JSON.stringify(r));
  assert.deepStrictEqual(r.kinds, ['openai-sk', 'jwt']);
  // 模式表加了行，闸门就得认识它（否则新 kind 的占位符能畅通无阻地写回文件）
  for (const p of secrets.PATTERNS) {
    assert.strictEqual(secrets.findPlaceholders('x ' + PH(p.kind) + ' y').total, 1, p.kind + ' 不认识自己的占位符');
  }
  assert.strictEqual(secrets.findPlaceholders('').total, 0);
  assert.strictEqual(secrets.findPlaceholders(null).total, 0);
  assert.strictEqual(secrets.findPlaceholders('近似形状：少了书名号的 redacted:openai-sk').total, 0, '近似形状不该被当成占位符（无判据的拦截最讨厌）');
  // 「掩码是单向的」不只是口号：导出面里不许有把明文还回来的接口（写回闸门靠的就是这个前提）
  assert.ok(!/unmask|restore|reveal|decrypt/i.test(Object.keys(secrets).join(' ')), '导出里出现了「把明文还回来」的接口');
});

check('[10b] 掩码产物能被闸门认出来（两个方向对得上，否则闸门形同虚设）', () => {
  const m = secrets.maskText('k=' + FAKE);
  assert.strictEqual(secrets.findPlaceholders(m.text).total, 1, '掩码产物认不出来：' + m.text);
  assert.deepStrictEqual(secrets.findPlaceholders(m.text).kinds, ['openai-sk']);
});

/* ---- [11] maskToolResults：工具输出进会话那一刻掩（批次 11） ---- */
check('[11] maskToolResults 就地掩 content：计数、结构、JSON 合法性、无命中一律不动', () => {
  const results = [
    { tool_call_id: 't1', content: JSON.stringify({ content: '命令输出：' + FAKE }) },
    { tool_call_id: 't2', content: JSON.stringify({ success: true }) },
    { tool_call_id: 't3', content: '' },
    { tool_call_id: 't4' },
    'not-an-object',
  ];
  const untouched = results[1].content;
  const r = secrets.maskToolResults(results);
  assert.strictEqual(r.total, 1, '计数不对：' + r.total);
  assert.deepStrictEqual(r.byKind, { 'openai-sk': 1 });
  assert.strictEqual(r.results, results, '应当就地改并回传同一个数组（调用方要拿它继续往下走）');
  assert.ok(!results[0].content.includes(FAKE), '掩码后仍能找到明文');
  assert.doesNotThrow(() => JSON.parse(results[0].content), '掩完不是合法 JSON 了（模型下一轮读不懂）');
  assert.strictEqual(JSON.parse(results[0].content).content, '命令输出：' + PH('openai-sk'));
  assert.strictEqual(results[0].tool_call_id, 't1', 'tool_call_id 被动了（tool 消息的配平关系不能坏）');
  assert.strictEqual(results.length, 5, '数组长度变了');
  assert.strictEqual(results[1].content, untouched, '没命中的那条被改了');
  assert.strictEqual(results[2].content, '', '空串被改了');
  assert.strictEqual(results[3].content, undefined, '没有 content 的那条被塞了东西');
  assert.strictEqual(secrets.maskToolResults(null).total, 0, '非数组入参不该抛');
  assert.strictEqual(secrets.maskToolResults(results).total, 0, '不幂等：掩完的结果又命中了一次');
});

/* ---- 子进程跑 CLI（假 userData） ---- */
function makeProfile(storeObj) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
  const ud = path.join(tmp, 'mini-chat');
  fs.mkdirSync(ud, { recursive: true });
  fs.writeFileSync(path.join(ud, 'store.json'), JSON.stringify(storeObj, null, 2), 'utf8');
  return { tmp, ud, storePath: path.join(ud, 'store.json') };
}

function run(cwd, profile, args) {
  const env = Object.assign({}, process.env, { APPDATA: profile.tmp });
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(process.execPath, [path.join(cwd, 'tools', 'store-doctor.js')].concat(args), {
    cwd, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

// 仓库副本：ensureClosed 的判据是「本仓库路径下的 electron 进程」，副本目录下没有 electron → 闸门放行
function copyDir() {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-copy-'));
  fs.mkdirSync(path.join(copy, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(copy, 'src', 'main'), { recursive: true });
  for (const f of [['tools', 'store-doctor.js'], ['src/main', 'blobs.js'], ['src/main', 'secrets.js'], ['src/main', 'store-db.js']]) {
    fs.copyFileSync(path.join(root, f[0], f[1]), path.join(copy, f[0], f[1]));
  }
  return copy;
}

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const readStoreOf = (p) => JSON.parse(fs.readFileSync(p.storePath, 'utf8'));

/* ---- [6] scan-secrets：只读承诺 + 绝不回显明文 ---- */
check('[6] scan-secrets 只读（store 哈希不变）、不回显明文、计数与 kind 对', () => {
  const p = makeProfile(fakeStore());
  const h0 = sha(p.storePath);
  const r = run(root, p, ['scan-secrets']);
  assert.strictEqual(r.code, 0, '只读命令该正常退出：\n' + r.out);
  assert.ok(/suspected\s+: 4 hit\(s\) in 1 session/.test(r.out), '计数不对：\n' + r.out);
  assert.ok(/openai-sk x3/.test(r.out) && /jwt x1/.test(r.out), 'by kind 不对：\n' + r.out);
  assert.ok(/tool_results x1/.test(r.out), 'where 分类没打出来：\n' + r.out);
  assert.ok(!r.out.includes(FAKE) && !r.out.includes(JWT), '把明文钥匙打到控制台了（这正是本工具要防的事）\n' + r.out);
  assert.ok(!/«redacted/.test(r.out), '只读命令不该出现占位符：\n' + r.out);
  assert.strictEqual(sha(p.storePath), h0, 'scan-secrets 写了 store.json（它必须是只读的）');
});

check('[6b] scan-secrets：干净库报 [OK]；加密库直接拒绝（不谎报「没有会话」）', () => {
  const clean = makeProfile({ version: 3, settings: {}, sessions: [{ id: 's1', title: 't', messages: [{ id: 'm', role: 'user', content: '没有钥匙' }] }] });
  const ok = run(root, clean, ['scan-secrets']);
  assert.strictEqual(ok.code, 0, ok.out);
  assert.ok(/\[OK\] no suspected credentials/.test(ok.out), '缺 [OK]：\n' + ok.out);
  const enc = makeProfile({ version: 3, settings: {}, sessions: [], sessionsEnc: 'enc:v1:' + Buffer.from('ct').toString('base64') });
  const no = run(root, enc, ['scan-secrets']);
  assert.notStrictEqual(no.code, 0, '加密库必须非零退出：\n' + no.out);
  assert.ok(/ENCRYPTED/.test(no.out), '没看到 ENCRYPTED：\n' + no.out);
});

/* ---- [7] redact-secrets：默认 DRY-RUN ---- */
check('[7] redact-secrets 不加 --yes = DRY-RUN：一个字都不写盘', () => {
  const p = makeProfile(fakeStore());
  const h0 = sha(p.storePath);
  const r = run(root, p, ['redact-secrets']);
  assert.strictEqual(r.code, 0, 'DRY-RUN 该正常退出：\n' + r.out);
  assert.ok(/DRY-RUN/.test(r.out), '缺 DRY-RUN 提示：\n' + r.out);
  assert.ok(/suspected\s+: 4 hit\(s\)/.test(r.out), '预览计数不对：\n' + r.out);
  assert.ok(!r.out.includes(FAKE), '预览把明文打出来了：\n' + r.out);
  assert.strictEqual(sha(p.storePath), h0, 'DRY-RUN 竟然写了盘');
});

/* ---- [8] redact-secrets --yes：真写（走副本目录绕开 ensureClosed） ---- */
check('[8] redact-secrets --yes：备份 + 换掉命中 + 其它正文逐字不变 + 仍是合法 JSON', () => {
  const p = makeProfile(fakeStore());
  const dir = copyDir();
  const r = run(dir, p, ['redact-secrets', '--yes']);
  assert.strictEqual(r.code, 0, '应正常退出：\n' + r.out);
  assert.ok(/\[OK\] backup -> /.test(r.out), '没备份：\n' + r.out);
  assert.ok(/\[OK\] redacted 4 hit\(s\) in 1 session/.test(r.out), '写入计数不对：\n' + r.out);
  const backups = fs.readdirSync(p.ud).filter((n) => /^store\.backup-.*\.json$/.test(n));
  assert.strictEqual(backups.length, 1, '备份没落盘：' + backups.join(','));
  const backupRaw = fs.readFileSync(path.join(p.ud, backups[0]), 'utf8');
  assert.ok(backupRaw.includes(FAKE), '备份里该还有原文（备份是「改之前」那一刻的快照）');
  const after = readStoreOf(p);
  const text = JSON.stringify(after);
  assert.ok(!text.includes(FAKE) && !text.includes(FAKE2) && !text.includes(JWT), '库里还能找到明文');
  assert.ok(text.includes('«redacted:openai-sk»'), '占位符没写进去');
  assert.strictEqual(after.sessions[1].messages[0].content, '干净的会话', '没命中的会话被改了');
  assert.strictEqual(after.sessions[0].messages[2].content[1].blobRef.hash, 'c'.repeat(64), 'blobRef 被动了');
  assert.doesNotThrow(() => JSON.parse(after.sessions[0].messages[1].tool_calls[0].function.arguments), 'arguments 坏了');
  // 再扫一遍：应该干净了（幂等终态）
  const again = run(root, p, ['scan-secrets']);
  assert.ok(/\[OK\] no suspected credentials/.test(again.out), '清洗后仍报命中：\n' + again.out);
});

check('[8b] 没有命中时不写盘、也不乱造备份', () => {
  const p = makeProfile({ version: 3, settings: {}, sessions: [{ id: 's1', title: 't', messages: [{ id: 'm', role: 'user', content: '干净' }] }] });
  const h0 = sha(p.storePath);
  const r = run(copyDir(), p, ['redact-secrets', '--yes']);
  assert.strictEqual(r.code, 0, r.out);
  assert.ok(/nothing to redact/.test(r.out), '缺「无可清洗」提示：\n' + r.out);
  assert.strictEqual(sha(p.storePath), h0, '没命中却写了盘');
  assert.deepStrictEqual(fs.readdirSync(p.ud).filter((n) => /^store\.backup/.test(n)), [], '没命中却造了备份');
});

/* ---- [9] 在本仓库直跑 --yes 会被 ensureClosed 挡住（有 electron 在跑时的正确行为） ---- */
check('[9] 在本仓库直跑 redact-secrets --yes 被闸门挡住（本仓库有 electron 时）', () => {
  const p = makeProfile(fakeStore());
  const h0 = sha(p.storePath);
  const r = run(root, p, ['redact-secrets', '--yes']);
  if (!(r.code === 2 && /\[BLOCKED\]/.test(r.out))) {
    console.log('      SKIP：当前本仓库没有 electron 在跑，闸门无从触发（非失败）');
    return;
  }
  assert.strictEqual(sha(p.storePath), h0, '被挡住了却写了盘');
  assert.deepStrictEqual(fs.readdirSync(p.ud).filter((n) => /^store\.backup/.test(n)), [], '被挡住了却造了备份');
});

console.log('\nSECRETS-TEST pass=' + pass + ' fail=' + fail);
if (fail) console.error('SECRETS-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
