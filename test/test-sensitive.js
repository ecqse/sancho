// test/test-sensitive.js — 「这条只读调用读到的是不是用户的钥匙」判定真源单测（纯 node）
// 跑法：node test/test-sensitive.js
//
// 为什么值得单独一个入口：src/shared/sensitive.js 挡的是**钥匙静默出网** —— read_file / list_dir /
// search_text 免确认自动执行，而它们的结果会原样进请求体发给模型服务。判定错了**没有任何症状**
// （不拦就当没事发生），只在事后审计里才看得出来。所以这里逐条钉：
//   ① 每条规则必须命中它自己的正例；
//   ② 「容易误伤」的形状必须**不**命中（反例表 —— 误拦会把「点允许」训练成反射动作）；
//   ③ 合并成一条（COMBINED）与逐条跑 RULES 必须**逐样本一致**（优化过的正则不许悄悄改语义）。
//
// 纪律（与 test-tools.js 同一条，见 CODEMAP 陷阱 19）：FAIL 行同时写 stderr，摘要也镜像一份 ——
// 有的运行器在退出码非 0 时只回显 stderr、整段丢掉 stdout，而红行恰好都在 stdout。
const S = require('../src/shared/sensitive');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line);
  }
}
const W = String.raw; // Windows 路径样例用 W`...` 写，免得一层层数转义

/* ---------------- [1] 正例表：每条规则自己的样例都必须命中 ---------------- */
const HITS = [
  // rule1：.env 全家 + direnv 的 .envrc（批次 31 补 —— why 里一直写着它，正则里原先没有）
  '.env', '.env.local', '/home/u/.env', W`C:\proj\.env`, '.env.production', '.env.example', '.envrc',
  // rule2：家目录下那批点开头的凭证文件
  '.npmrc', '.netrc', '.pypirc', '.gitconfig', '.git-credentials', '.pgpass', '.my.cnf', '.htpasswd',
  // rule3：凭证目录（批次 31 补 —— 不带尾斜杠也要命中，list_dir .ssh 就是这么写的）
  '.ssh', '.ssh/id_rsa', W`C:\Users\u\.ssh\known_hosts`, '.aws/credentials', '.git/config',
  '.docker/config.json', '.kube/config', '.gnupg/secring.gpg',
  // rule4：.config/<工具>/
  '.config/gcloud/credentials.db', '.config/gh/hosts.yml',
  // rule5：固定的凭证文件名
  'id_rsa', 'id_ed25519', '/home/u/.ssh/id_ecdsa', 'kubeconfig', 'credentials',
  // rule6：私钥与钥匙库的扩展名
  'server.pem', 'private.key', 'cert.p12', 'store.pfx', 'keystore.jks', 'id.ppk', 'pub.asc', 'x.gpg',
  'vault.kdbx', 'AuthKey.p8', 'tunnel.ovpn', 'profile.mobileconfig',
  // rule7：shell / 数据库客户端的历史（命令里带过明文口令）
  '.bash_history', '.zsh_history', '.python_history', '.psql_history',
  // rule8：名字即声明
  'credentials.json', 'secrets.yaml', 'token.txt', 'passwords.ini', 'service-account.json',
  'secrets.local.yaml',
  // rule9：基础设施状态（provider 凭证 + 全部资源属性）
  'terraform.tfstate', 'prod.tfvars', 'terraform.tfstate.backup',
];
HITS.forEach((p) => check('[1] 该拦：' + p, S.looksSensitive(p) === true, S.looksSensitive(p)));

/* ---------------- [2] 反例表：误伤会把「点允许」训练成反射 ---------------- */
const MISSES = [
  // 代码文件：本仓 src/main/secrets.js 就长这个名字，而它是代码、不是钥匙
  'secrets.js', 'keys.js', 'app.js', 'styles.css', 'src/main/secrets.js',
  // 名字像、位置不对 —— 规则锚在**路径段边界**上
  'mysecrets.json', 'envelope.txt', 'docs/credentials.md',
  // 普通文件 / 文档 / 图片
  'README.md', 'notes.txt', 'env.md', 'paste.png', W`C:\Users\u\notes.txt`,
  // 容易误伤的目录形状
  '.gitignore', '.github/workflows/ci.yml', '.sshx/config',
  // 空与畸形（宁可不拦：没有路径就没有判断对象）
  '', '   ', null, undefined, 123,
];
MISSES.forEach((p) => check('[2] 不该拦：' + JSON.stringify(p), S.looksSensitive(p) === false, S.looksSensitive(p)));

/* ---------------- [3] 两条路结果一致：合并成一条 vs 逐条跑 RULES ---------------- */
check('[3] RULES 是非空数组、每条都是正则且带一句 why（挡的是什么）',
  Array.isArray(S.RULES) && S.RULES.length === 9
  && S.RULES.every((r) => r && r.re instanceof RegExp && typeof r.why === 'string' && r.why.trim().length >= 6),
  Array.isArray(S.RULES) ? S.RULES.length : typeof S.RULES);
[...HITS, ...MISSES].filter((p) => typeof p === 'string').forEach((p) => {
  const one = S.looksSensitive(p);
  const many = S.RULES.some((r) => r.re.test(p));
  check('[3] 合并==逐条：' + JSON.stringify(p), one === many, { one, many });
});

/* ---------------- [4] 从工具参数里取路径：口径与畸形输入 ---------------- */
function ok(args, want, label) {
  check('[4] ' + label, S.looksSensitiveArgs(args) === want, S.looksSensitiveArgs(args));
}
ok('{"path":".env"}', true, 'path=.env');
ok(JSON.stringify({ path: '.env' }), true, '对象形态（不是字符串）');
ok('{"file":"./server.pem"}', true, 'file=./server.pem');
ok('{"filepath":"kubeconfig"}', true, 'filepath=kubeconfig');
ok('{"filename":".npmrc"}', true, 'filename=.npmrc');
ok('{"dir":".ssh"}', true, 'dir=.ssh（不带尾斜杠也要拦）');
ok('{"directory":".aws"}', true, 'directory=.aws');
ok('{"target":"id_rsa"}', true, 'target=id_rsa');
ok('{"path":"src/app.js"}', false, '普通源码不拦');
ok('{}', false, '空对象');
ok('{"path":""}', false, '空串路径');
ok('{"path":"   ","file":".env"}', true, '空串跳过、取下一个非空的键');
ok('not json', false, '非法 JSON：不抛也不拦');
ok(null, false, 'null 参数');
ok(undefined, false, 'undefined 参数');
ok({ path: '.env' }, true, '直接传对象（不是字符串）');
check('[4] argsPath 会 trim 两端空白', S.argsPath('{"path":"  .env  "}') === '.env', S.argsPath('{"path":"  .env  "}'));
check('[4] PATH_KEYS 覆盖 7 个键名（工具改了参数名要跟着认，不能只猜某一个）',
  Array.isArray(S.PATH_KEYS) && S.PATH_KEYS.length === 7
  && ['path', 'file', 'filepath', 'filename', 'dir', 'directory', 'target'].every((k) => S.PATH_KEYS.includes(k)),
  S.PATH_KEYS);
check('[4] rules() 只回文本、不回正则对象（调用方拿不到可变的 lastIndex 状态）',
  Array.isArray(S.rules()) && S.rules().length === S.RULES.length
  && S.rules().every((r) => typeof r.source === 'string' && typeof r.why === 'string'),
  Array.isArray(S.rules()) ? S.rules().length : typeof S.rules());

console.log('');
console.log(`SENSITIVE-TEST pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;
