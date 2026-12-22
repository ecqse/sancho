// tools/upload-audit.js — 上传前审核：这份东西**离开本机之前**有没有夹带私人文件（纯 node，只读）
//
// 规矩出处（2026-12-20 用户拍板）：「每次上传 github 的文件全部需要审核一遍有没有私人文件」。
// 落点选在 **push 前**（`.githooks/pre-push` 自动跑）与 **release 资产上传前**（`--release`）：
// commit 是本地动作，push 才是「出门」—— 一次 push 可能带上几十个提交（本仓实测 49 个）。
//
// 为什么要有代码而不只是写一句话：本仓的既定教训 —— `dist-check` 写在文档里很久没人跑，
// 直到判据挪到「产物侧 + 退出码」才真的守住；「记得手动看一眼」等于没有守卫。同理，这条规矩
// 也必须是**一条跑得出退出码的命令**，而不是一段共识。
//
// 五道判据，都不维护例外表（理由各写在判据旁）：
//   ① 文件面 —— **问 git**，不复制名单。`.gitignore` 是「什么算私人文件」的唯一政策来源；
//      这里反向跑 `git check-ignore --no-index`：凡是「.gitignore 明说该忽略、却仍然被跟踪」的
//      文件一律红 —— 那是 `git add -f` 或改个名绕过防线，也是盘上 77 个私人文件唯一可能溜出去的路。
//   ② 文件名词形 —— 私人文档的命名形态（简历/身份证/工资/发票/resume/payslip…）只看**路径**，不看内容。
//      补的是 ① 的真空：`*.jpg` 这类扩展名不能被忽略（assets 要用），所以一张「身份证.jpg」
//      既逃得过 ① 又因为二进制逃得过内容判据 —— 只有文件名这条线抓得住它。
//      这是**探测器**（像 secrets.js 的 PATTERNS），不是例外表；只扫路径还顺带避免了「探测器源码里
//      写着词表于是自己命中自己」那种自指噪声。
//   ③ 内容面·凭证形状 —— 直接用 `src/main/secrets.js` 的 PATTERNS（产品里唯一的模式表），不另写一份：
//      「扫描一套、清洗另一套」会分叉，那正是这类工具最坏的失败方式。
//      命中在 test/ 之外 = 红；在 test/ 里 = 黄（夹具区常态，逐条点名给人看）。
//      本档**不回显命中原文**（同 secrets.js 纪律②：只报 kind + 位置 + 长度 + 异字符数，绝不打印明文）。
//   ④ 内容面·本机痕迹 —— 本机**真实用户名**（os.userInfo()）出现在任何文件里 = 红；
//      `X:\Users\<段>` 形态的绝对路径 = 黄（打印用户名段去重清单，`<user>`/`someone` 一眼是占位符）；
//      手机号 = 红；邮箱 = 黄（RFC 保留域名 example.com/.invalid/.test/localhost 自动放过）。
//   ⑤ 历史面 —— ①~④ 问的都是 `git ls-files`（现在还挂在树上的文件），于是「误提交 → 删掉再提交」
//      这套最常见的补救动作做完之后全绿，可那个 blob 仍在历史里、push 照样带出门（2026-12-22 实测）。
//      这一道扫「所有本地 ref 有、任何 remote ref 都没有」的那段提交区间，对**已不在树上**的路径
//      再过一遍 ① 与 ② —— 也就是说：删文件不是处理方式，改写历史才是。
//
// 明确的边界（不给假的安全感，这条跟判据本身一样重要）：
//   **二进制不可内容扫描**（png / ico / exe / blockmap / asar）。release 模式的 exe 之所以仍可信，
//   是因为它由工作区这份源码打成（`tools/dist-check.js` 的 DIST-OK），源码面已被上面的判据审过；
//   但二进制**本身**只能列出来让人过目 —— 截图里若印着真实会话标题或本机路径，任何文本判据都看不见，
//   那只能靠「截图前清场」。所以 release 模式会把每个二进制产物点名列进黄档。
//
// 用法：
//   node tools/upload-audit.js                 push 前审（这次会随 push 出门的全部跟踪文件）
//   node tools/upload-audit.js --revs <sha,…>  同上，但历史面的起点换成这几个 ref（pre-push 钩子从 stdin 取
//                                              要推的 local sha 传进来；不传就是 HEAD）
//   node tools/upload-audit.js --release       release 资产上传前审（dist/ 里当前版本的产物 + 发布说明）
//   node tools/upload-audit.js --notes <path>  指定发布说明正文（默认 test/_release-notes-<version>.md）
//   node tools/upload-audit.js --root <dir>    审另一个目录（测试夹具用；默认是工具所在仓）
// 退出码：0 = 无红（可以上传）｜1 = 有红（拦）｜2 = 判不出来（读不到 git / 参数错）
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const SELF_ROOT = path.join(__dirname, '..');
// 模式表从**本工具所在的仓**取（不是 --root 指定的那个）：判据要跟着出厂的源码走，
// 夹具目录里没有 src/ 也照样能审。
const secrets = require(path.join(SELF_ROOT, 'src', 'main', 'secrets.js'));

const MAX_TEXT = 8 * 1024 * 1024; // 8MB 以上不扫文本（如实记账，不静默跳过）
const BIN_SNIFF = 8192;           // 前 8KB 含 0x00 即判二进制（判据单一，不靠扩展名名单）
const MAX_PRINT = 12;             // 每档最多逐条打印这么多行，余下只报计数

/* 判据②的探测词表（非例外表：命中就点名，没有「这个文件算了」的白名单） */
const PRIVATE_NAME_WORDS = ['简历', '身份证', '护照', '户口', '学历', '成绩单', '学位证',
  '工资', '薪资', '合同', '发票', '社保', '体检', '病历', '录用',
  'resume', 'passport', 'payslip', 'idcard', 'id-card'];

/* 判据④：本机真实用户名。拼串构造正则，免得这行源码自己命中「X:\Users\<段>」那条判据。 */
const USERNAME = (() => { try { return String(os.userInfo().username || ''); } catch (e) { return ''; } })();
const RE_WIN_USER = new RegExp('[A-Za-z]:' + '\\\\+' + 'Users' + '\\\\+' + '([^\\\\/\\s"\'`)]{1,24})', 'g');
const RE_EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const RE_PHONE = /\b1[3-9][0-9]{9}\b/g;
const RE_RESERVED_EMAIL = /@(?:[a-z0-9-]+\.)*(?:example\.(?:com|org|net)|invalid|test|localhost)$/i;

const fmtBytes = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1) + 'MB' : n >= 1024 ? Math.round(n / 1024) + 'KB' : n + 'B');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function isBinary(buf) {
  const n = Math.min(buf.length, BIN_SNIFF);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function git(root, args, input) {
  return spawnSync('git', ['-c', 'core.quotepath=false', ...args],
    { cwd: root, encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
}

/* ---------------- 判据②：路径词形 ---------------- */
function nameHits(rel) {
  const low = rel.toLowerCase();
  return PRIVATE_NAME_WORDS.filter((w) => low.includes(w.toLowerCase()));
}

/* ---------------- 判据③④：一份文本的命中（不回显明文） ---------------- */
function scanText(text) {
  const out = { secrets: [], usernames: [], pathSegs: new Set(), emails: new Set(), phones: new Set() };
  for (const p of secrets.PATTERNS) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text))) {
      const s = m[0];
      out.secrets.push({
        kind: p.kind, line: lineOf(text, m.index), len: s.length,
        distinct: new Set(s).size, // 异字符数：真钥匙≈高熵，哨兵（sk-ffff…）一眼低熵
      });
      if (m.index === p.re.lastIndex) p.re.lastIndex++; // 零宽守卫
    }
  }
  if (USERNAME.length >= 3) {
    const re = new RegExp('(^|[^A-Za-z0-9_])' + esc(USERNAME) + '([^A-Za-z0-9_]|$)', 'g');
    let m;
    while ((m = re.exec(text))) {
      const at = m.index + m[1].length;
      // `<用户名>` 这种尖括号包起来的是占位符，不是本机痕迹（别人的机器上 username 可能就叫 user）
      if (text[at - 1] === '<' && text[at + USERNAME.length] === '>') continue;
      out.usernames.push(lineOf(text, at));
    }
  }
  RE_WIN_USER.lastIndex = 0;
  let w;
  while ((w = RE_WIN_USER.exec(text))) out.pathSegs.add(w[1]);
  RE_EMAIL.lastIndex = 0;
  let e;
  while ((e = RE_EMAIL.exec(text))) { if (!RE_RESERVED_EMAIL.test(e[0])) out.emails.add(e[0]); }
  RE_PHONE.lastIndex = 0;
  let p;
  while ((p = RE_PHONE.exec(text))) out.phones.add(p[0]);
  return out;
}

function newReport() { return { reds: [], yellows: [], infos: [], stats: {} }; }

/* 一份文本按判据③④入账；fixtureOk=true 时凭证命中降到黄（test/ 夹具区） */
function judgeText(rep, label, text, fixtureOk) {
  const r = scanText(text);
  for (const h of r.secrets) {
    const line = `凭证形状 ${h.kind} @ ${label}:${h.line}（长 ${h.len} · 异字符 ${h.distinct}，不回显明文）`;
    if (fixtureOk) rep.yellows.push(line + ' —— test/ 夹具区');
    else rep.reds.push(line + ' —— 「像钥匙的串」出现在非夹具文件里');
  }
  if (r.usernames.length) {
    rep.reds.push(`本机真实用户名出现在 ${label}（第 ${r.usernames.slice(0, 6).join('/')} 行）—— 这是能反推出你账户的东西`);
  }
  if (r.phones.size) rep.reds.push(`手机号形态 @ ${label}（${r.phones.size} 种）`);
  for (const seg of r.pathSegs) rep.stats.pathSegs.add(seg);
  for (const em of r.emails) rep.stats.emails.add(em);
  return r;
}

/* ---------------- 判据①的机制：一批路径里哪些被 .gitignore 挡住（问 git，不复制名单） ---------------- */
function gitignoreHits(root, paths) {
  if (!paths.length) return [];
  const ci = git(root, ['check-ignore', '--no-index', '-v', '--stdin'], paths.join('\n') + '\n');
  const hits = [];
  for (const raw of (ci.stdout || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const tab = line.indexOf('\t');
    const left = tab >= 0 ? line.slice(0, tab) : line;
    const file = (tab >= 0 ? line.slice(tab + 1) : line).trim();
    const parts = left.split(':');
    const rule = parts.length >= 3 ? parts.slice(2).join(':') : left;
    hits.push({ file, rule });
  }
  return hits;
}

/* ---------------- 判据⑤：历史面（这次 push 要带走的那段提交区间） ----------------
   为什么要有：①②③④ 问的都是 `git ls-files`（当前索引 = **现在还挂在树上**的文件）。
   于是最常见的那个补救动作 —— 「误提交 → 发现 → 删掉再提交」—— 做完之后这套判据全绿，
   而那个 blob 仍在历史里，push 照样把它带出门（2026-12-22 实测：删掉后 exit=0、
   VERDICT 绿，`git rev-list --all --objects` 里路径仍取得到）。判据不是判错了，是问错了对象。
   区间口径：**所有本地 ref 有、任何 remote ref 都没有**的对象 = 这次 push 会出门的那一段。
   边界（照实写）：远端跟踪 ref 缺失/过期时口径偏宽（没 fetch 过 → 整段历史都扫），偏宽只多报不放过；
   已经 push 出去的历史不再复查（那得靠 GitHub 那侧清理，本工具管不了）；
   `--release` 模式不跑这条（release 传的是 dist 产物，跟提交历史无关）。 */
function auditHistory(root, rep, treeFiles, revs) {
  const rrefs = git(root, ['for-each-ref', '--format=%(refname)', 'refs/remotes']);
  const remoteRefs = (rrefs.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
  /* 起点 = **要推的那几个 ref**（钩子从 stdin 传来的 local sha）；没传就用 HEAD。
     ⚠ 别用 `--all`：本仓有一个未合并的本地分支 dev-history-backup，`--all` 会把它的历史也算进
     「要出门的那段」，于是本地笔记（CHANGELOG-batches.md / CODEMAP.md / HANDOFF.md …）被点名成红
     —— 推 master 时它们根本不会出门。口径的错会让这道判据整天喊狼来了，喊久了就没人看了。 */
  const include = (revs && revs.length) ? revs : ['HEAD'];
  /* 起点解析不出提交就别往下走：新仓库（还没第一笔提交）是常态、不该报警；
     但用户显式给了 --revs 却一个都解析不出来，那是参数错，得说出来。 */
  const valid = include.filter((r) => git(root, ['rev-parse', '--verify', '-q', r + '^{commit}']).status === 0);
  if (!valid.length) {
    if (revs && revs.length) rep.yellows.push(`--revs 里没有解析得出提交的：${include.join('、')} —— 历史面这一道没审`);
    else rep.infos.push('历史面：仓库还没有提交，没有历史可扫');
    rep.stats.histPaths = 0;
    rep.stats.histGone = 0;
    return;
  }
  const args = ['rev-list', '--objects', ...valid];
  if (remoteRefs.length) args.push('--not', ...remoteRefs);
  const rv = git(root, args);
  if (rv.status !== 0) {
    rep.yellows.push('历史面没审成（读不到提交区间）：' + (rv.stderr || '').trim().split('\n')[0]);
    return;
  }
  // `--objects` 输出是「<sha> <path>」；光有 sha 的行是 commit/tag，以 / 结尾的是 tree 目录，都不是文件
  const all = new Set();
  for (const line of (rv.stdout || '').split('\n')) {
    const sp = line.indexOf(' ');
    if (sp < 0) continue;
    const p = line.slice(sp + 1).trim();
    if (p && !p.endsWith('/')) all.add(p);
  }
  const gone = [...all].filter((p) => !treeFiles.has(p));

  for (const p of gone) {
    const kw = nameHits(p);
    if (kw.length) {
      rep.reds.push(`历史里出现过、现在已不在树上的私人文档：${p}（命中词 ${kw.join('、')}）`
        + ' —— 现在的树里没有它，但这一段提交会随 push 一起出门，删文件不顶事，得改写那段历史');
    }
  }
  for (const h of gitignoreHits(root, gone)) {
    rep.reds.push(`历史里出现过、被 .gitignore 判为「不该进仓库」的路径：${h.file}（规则 ${h.rule}）`
      + ' —— 同上，已提交过就还在出门的那段历史里');
  }
  rep.stats.histPaths = all.size;
  rep.stats.histGone = gone.length;
  rep.stats.histFrom = valid.join('+');
  rep.infos.push(`历史面（起点 ${valid.join('+')}）：出门的那段提交区间里 ${all.size} 个路径，`
    + `其中 ${gone.length} 个已不在树上（逐个过了词形与 .gitignore 判据）`);
}

/* ---------------- push 模式：这棵树里所有 git 跟踪的文件 ---------------- */
function auditPush(root, rep, opts) {
  const ls = git(root, ['ls-files']);
  if (ls.status !== 0) throw new Error('读不到 git ls-files（这个目录是 git 仓库吗？）：' + (ls.stderr || '').trim());
  const files = ls.stdout.split('\n').map((s) => s.trim()).filter(Boolean);

  // ① 被 .gitignore 判为「不该进仓库」却仍被跟踪
  for (const h of gitignoreHits(root, files)) {
    rep.reds.push(`被 .gitignore 判为「不该进仓库」却仍然被跟踪：${h.file}（规则 ${h.rule}）—— git add -f 或改名绕过了防线`);
  }

  // ②③④ 逐文件
  let textFiles = 0, binFiles = 0, bigFiles = 0;
  for (const rel of files) {
    const kw = nameHits(rel);
    if (kw.length) rep.reds.push(`文件名像私人文档：${rel}（命中词 ${kw.join('、')}）`);

    let buf;
    try { buf = fs.readFileSync(path.join(root, rel)); } catch (e) {
      rep.infos.push(`跟踪着但盘上读不到（改了没提交？）：${rel}`);
      continue;
    }
    if (buf.length > MAX_TEXT) { bigFiles++; rep.infos.push(`超过 ${fmtBytes(MAX_TEXT)} 未做文本扫描：${rel}（${fmtBytes(buf.length)}）`); continue; }
    if (isBinary(buf)) { binFiles++; continue; }
    textFiles++;
    judgeText(rep, rel, buf.toString('utf8'), /^test\//.test(rel));
  }

  // 盘上「被忽略所以不会上传」的私人候选：不计判据，只报数（让人看到防线在挡东西）
  const st = git(root, ['status', '--porcelain', '--ignored=matching']);
  const ignored = (st.stdout || '').split('\n').filter((l) => /^!!/.test(l)).map((l) => l.slice(3).trim());
  rep.infos.push(`盘上被 .gitignore 挡住、不会上传的条目：${ignored.length} 条`
    + (ignored.length ? `（前几例：${ignored.slice(0, 4).join('，')}）` : ''));

  rep.stats.files = files.length;
  rep.stats.textFiles = textFiles;
  rep.stats.binFiles = binFiles;
  rep.stats.bigFiles = bigFiles;

  // ⑤ 历史面：跑在 ①~④ 之后，好让「已不在树上」这个差集用得上 files
  auditHistory(root, rep, new Set(files), opts && opts.revs);
  return rep;
}

/* ---------------- release 模式：dist/ 产物 + 发布说明 ---------------- */
function auditRelease(root, rep, opts) {
  const pkgPath = path.join(root, 'package.json');
  let ver = '';
  try { ver = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || ''; } catch (e) {
    throw new Error('读不到 package.json 的 version：' + pkgPath);
  }
  const distDir = path.join(root, 'dist');
  const names = fs.existsSync(distDir) ? fs.readdirSync(distDir) : [];
  if (!names.length) throw new Error('dist/ 里什么都没有 —— 还没打包，或者目录不对：' + distDir);

  const mine = names.filter((n) => n.includes(ver));
  const stale = names.filter((n) => /^Sancho-.*\.(exe|blockmap)$/i.test(n) && !n.includes(ver));
  const others = names.filter((n) => !mine.includes(n) && !stale.includes(n));

  for (const kw of PRIVATE_NAME_WORDS) {
    for (const n of names) if (n.toLowerCase().includes(kw.toLowerCase())) rep.reds.push(`dist/ 里躺着一个名字像私人文档的文件：${n}（命中词 ${kw}）`);
  }
  if (!mine.length) rep.yellows.push(`dist/ 里找不到含版本号 ${ver} 的产物 —— 上传前先确认打的是哪一版`);

  // 文件名里不含版本号、却是候选上传资产的那份（自动更新清单）：一律一起审
  const cands = mine.slice();
  if (names.includes('latest.yml')) cands.push('latest.yml');
  else rep.yellows.push('dist/ 里没有 latest.yml（本仓不走自动更新，通常也不必上传它）');

  for (const n of cands) {
    const abs = path.join(distDir, n);
    const buf = fs.readFileSync(abs);
    const label = 'dist/' + n;
    if (isBinary(buf)) {
      rep.yellows.push(`二进制产物**不可内容扫描**，只能人工过目：${label}（${fmtBytes(buf.length)}）`
        + ' —— 内容可信度靠 tools/dist-check.js 的 DIST-OK（来自工作区源码）；截图/图标里的字看不见');
      continue;
    }
    judgeText(rep, label, buf.toString('utf8'), false);
  }
  if (stale.length) rep.yellows.push(`dist/ 里还有别的版本残留（别顺手一起传上去）：${stale.join('，')}`);

  // 发布说明正文：字是自己写的，最该审 —— 一律按非夹具判（命中即红）
  let notesPath = opts.notes;
  if (!notesPath) {
    const guess = path.join(root, 'test', '_release-notes-' + ver + '.md');
    if (fs.existsSync(guess)) notesPath = guess;
  }
  if (notesPath && fs.existsSync(path.resolve(root, notesPath))) {
    const shown = path.relative(root, path.resolve(root, notesPath));
    judgeText(rep, shown, fs.readFileSync(path.resolve(root, notesPath), 'utf8'), false);
    rep.stats.notes = shown;
  } else {
    rep.yellows.push('发布说明正文未审（找不到笔记文件，用 --notes <path> 指定）—— 正文是要公开发出去的文字');
  }

  rep.stats.version = ver;
  rep.stats.assets = cands;
  rep.stats.others = others;
  return rep;
}

/* ---------------- 报告 ---------------- */
function printReport(rep, mode, root) {
  const s = rep.stats;
  console.log('上传前审核 · ' + mode + ' 模式');
  console.log('  仓库/目录：' + root);
  if (mode === 'push') {
    console.log(`  范围：git 跟踪 ${s.files} 个文件（文本 ${s.textFiles} · 二进制 ${s.binFiles}${s.bigFiles ? ` · 超大未扫 ${s.bigFiles}` : ''}）`
      + `＋ 出门的那段历史 ${s.histPaths || 0} 个路径（其中 ${s.histGone || 0} 个已不在树上）`);
  } else {
    console.log(`  范围：package.json 版本 ${s.version} 的 dist 产物 ${s.assets.length} 个：${s.assets.join('，') || '（无）'}`);
  }
  const segs = [...rep.stats.pathSegs];
  const emails = [...rep.stats.emails];
  console.log(`  黄档附记：X:\\Users\\<段> 用户名段 ${segs.length} 种${segs.length ? '（' + segs.slice(0, 8).join('/') + '）' : ''}`
    + ` · 非保留域名邮箱 ${emails.length} 种${emails.length ? '（' + emails.slice(0, 4).join('/') + '）' : ''}`);
  console.log('');
  const dump = (title, list, tail) => {
    if (!list.length) return;
    console.log(title);
    for (const l of list.slice(0, MAX_PRINT)) console.log('  · ' + l);
    if (list.length > MAX_PRINT) console.log(`  …另 ${list.length - MAX_PRINT} 条`);
    if (tail) console.log('  ' + tail);
  };
  dump('红（拦 —— 处理掉再上传）：', rep.reds);
  dump('黄（要看一眼，不拦）：', rep.yellows, '黄档不拦人也别当没看见：它是「判据看不出真假、只有你知道」的那一类。');
  dump('附记（不参与判据）：', rep.infos);
  console.log('');
  if (rep.reds.length) {
    console.log(`VERDICT: 红 —— 有 ${rep.reds.length} 处必须处理（不要用 --no-verify 绕过：那等于把私人文件推上公开仓库）`);
  } else {
    console.log(`VERDICT: 绿 —— 0 红（黄 ${rep.yellows.length} 处请过目），可以上传`);
  }
}

function main() {
  const argv = process.argv.slice(2);
  const opts = { release: false, notes: '', root: SELF_ROOT, revs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--release') opts.release = true;
    else if (a === '--notes') { opts.notes = argv[++i] || ''; if (!opts.notes) return bad('--notes 后面要跟一个路径'); }
    else if (a === '--root') { opts.root = path.resolve(argv[++i] || ''); if (!argv[i]) return bad('--root 后面要跟一个目录'); }
    else if (a === '--revs') {
      const v = argv[++i] || '';
      if (!v) return bad('--revs 后面要跟要审视的 ref（逗号分隔，如 master 的两个 sha）');
      opts.revs = v.split(',').map((s) => s.trim()).filter(Boolean);
      if (!opts.revs.length) return bad('--revs 后面要跟要审视的 ref');
    }
    else return bad('不认的参数：' + a + '（可用：--release / --notes <path> / --root <dir> / --revs <sha,…>）');
  }
  if (!fs.existsSync(opts.root)) return bad('目录不存在：' + opts.root);

  const rep = newReport();
  rep.stats.pathSegs = new Set();
  rep.stats.emails = new Set();
  try {
    if (opts.release) auditRelease(opts.root, rep, opts); else auditPush(opts.root, rep, opts);
  } catch (e) {
    console.error('上传前审核：判不出来 —— ' + (e && e.message ? e.message : e));
    process.exit(2);
  }
  printReport(rep, opts.release ? 'release' : 'push', opts.root);
  process.exit(rep.reds.length ? 1 : 0);
}

function bad(msg) {
  console.error('上传前审核：' + msg);
  process.exit(2);
}

if (require.main === module) main();

module.exports = { scanText, nameHits, auditPush, auditRelease, PRIVATE_NAME_WORDS, USERNAME };
