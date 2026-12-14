// test/test-dist-check-tool.js — tools/dist-check.js 的冒烟（纯 node）
//
// 为什么值得测：它是「**这个 exe 是不是这份源码**」的唯一判据。它判宽（把漂的包判成一致）会让人以为交付物是新的；
// 判窄（把正常差异判成漂）会让人白重打一遍 96MB。两个方向都得钉。
// 三个方向的红都要真红，且必须**点名到文件**（只报个计数，人还是不知道哪儿漂了）：
//   ① 漂：包内 hash ≠ 工作区（源码改过、包没重打）；② 漏打包：工作区有、包里没有；③ 幽灵：包里有、工作区没有。
// 还有一条**特意不红**的：打包器重写过的 package.json（剥 scripts/devDependencies）与工作区不同 —— 那是打包器的活，
// 不是漂；把它算进去，这个工具每次构建完都会红一次，然后就没人看了（同陷阱 64：一条恒红的判据会盖住真红）。
//
// 夹具：自己搭一个**结构上像 asar** 的头（4 / pickleSize / jsonLen / JSON / NUL 填充 + 数据区）。
// ⚠ 老实说：本工具的解析**不依赖**前 12 字节那几个字段（它按 `{"files":` 起点 + 首个 NUL 定界），
// 所以这条夹具钉的是**工具的解析契约**，不是 asar 规范的权威复刻；真格式那一半由最后那条「真产物在时」兜住。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const TOOL = path.join(root, 'tools', 'dist-check.js');
const TMP = path.join(root, 'test', '_tmp-distcheck');
const WS = path.join(TMP, 'ws');          // 夹具的「工作区」
const SRC = path.join(WS, 'src');         // 判据范围

let pass = 0;
let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else {
    fail++;
    const line = 'FAIL ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra).slice(0, 400));
    console.log('  ' + line);
    console.error(line);
  }
};
const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: root, encoding: 'utf8' });
const out = (r) => (r.stdout || '') + (r.stderr || '');
const relOf = (p) => path.relative(root, p).replace(/\\/g, '/');

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(path.join(SRC, 'main'), { recursive: true });

/* ---------------- 夹具：一份源码 + 一个结构像 asar 的包 ---------------- */
const write = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s, 'utf8'); };
write(path.join(SRC, 'main', 'a.js'), '// a\nmodule.exports = 1;\n');
write(path.join(SRC, 'main', 'b.js'), '// b\nmodule.exports = 2;\n');
write(path.join(SRC, 'index.html'), '<html></html>\n');
write(path.join(WS, 'package.json'), '{"name":"fixture","scripts":{"a":"b"}}\n'); // 不在判据范围

// entries: { '包内路径': Buffer } → 一个 asar 形状的 Buffer（头 + 对齐填充 + 数据区）
function makeAsar(entries) {
  const order = Object.keys(entries).sort();
  const chunks = [];
  let off = 0;
  const tree = { files: {} };
  for (const p of order) {
    const b = entries[p];
    const parts = p.split('/');
    let node = tree;
    for (let i = 0; i < parts.length - 1; i++) {
      node.files[parts[i]] = node.files[parts[i]] || { files: {} };
      node = node.files[parts[i]];
    }
    node.files[parts[parts.length - 1]] = {
      size: b.length, offset: String(off),
      integrity: { algorithm: 'SHA256', hash: crypto.createHash('sha256').update(b).digest('hex'), blockSize: 4194304 },
    };
    chunks.push(b);
    off += b.length;
  }
  const jsonBuf = Buffer.from(JSON.stringify(tree), 'utf8');
  const pad = (4 - (jsonBuf.length % 4)) % 4;
  const pickleSize = 4 + jsonBuf.length + pad;   // 实测形态：内部长度字段 + JSON + 对齐填充
  const head = Buffer.alloc(8 + pickleSize);      // 余下的字节天然是 NUL 填充
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(pickleSize, 4);
  head.writeUInt32LE(jsonBuf.length, 8);
  jsonBuf.copy(head, 12);
  return Buffer.concat([head, ...chunks]);
}
const packedOf = (extra) => {
  const e = {};
  for (const rel of [relOf(path.join(SRC, 'main', 'a.js')), relOf(path.join(SRC, 'main', 'b.js')), relOf(path.join(SRC, 'index.html'))]) {
    e[rel] = fs.readFileSync(path.join(root, rel));
  }
  return Object.assign(e, extra || {});
};
const ASAR = path.join(TMP, 'app.asar');
const putAsar = (extra) => fs.writeFileSync(ASAR, makeAsar(packedOf(extra)));
const ARGS = ['--asar', ASAR, '--src', relOf(SRC)];

try {
  /* ============ ① 一致 → 0 ============ */
  putAsar();
  const r1 = run(ARGS);
  check('① 全一致 → exit 0', r1.status === 0, { code: r1.status, out: out(r1).split('\n').slice(0, 3) });
  check('① 报的是「逐字节一致」而不是「没找到差异」', /DIST-OK: .*逐字节一致/.test(out(r1)), out(r1).split('\n').filter((l) => /DIST-/.test(l)));
  check('① 报出比对了几个文件（判据范围看得见）', /判据范围\s*: .*3 个文件/.test(out(r1)) && /一致\s+3/.test(out(r1)), out(r1).split('\n').filter((l) => /判据范围|一致/.test(l)));
  check('① 不把 package.json 算进判据（它是打包器重写的活，不是漂）', /包内另有/.test(out(r1)) && r1.status === 0, null);

  /* ============ ② 源码改过、包没重打 → 1，点名 ============ */
  fs.appendFileSync(path.join(SRC, 'main', 'b.js'), '// 改了但没重新打包\n');
  const r2 = run(ARGS);
  check('② 漂 → exit 1', r2.status === 1, { code: r2.status });
  check('② **点名到文件**（不是只报个计数）', /漂了\s+1/.test(out(r2)) && out(r2).includes('src/main/b.js') && /DIST-DRIFT/.test(out(r2)),
    out(r2).split('\n').filter((l) => /漂了|b\.js|DIST-/.test(l)).slice(0, 4));
  check('② 一行里同时给出「包内 hash」与「工作区 hash」（一眼看出哪边是新的）',
    /b\.js\s+包内 \d+B\/[0-9a-f]{12}\s+工作区 \d+B\/[0-9a-f]{12}/.test(out(r2)),
    out(r2).split('\n').filter((l) => l.includes('b.js')));
  check('② 报了怎么办（要交付就该重新打包）', /npm run dist/.test(out(r2)), null);
  fs.writeFileSync(path.join(SRC, 'main', 'b.js'), '// b\nmodule.exports = 2;\n'); // 复原
  putAsar();

  /* ============ ③ 漏打包（工作区有、包里没有）→ 1 ============ */
  write(path.join(SRC, 'main', 'new.js'), '// 新加的文件\n');
  const r3 = run(ARGS);
  check('③ 漏打包 → exit 1', r3.status === 1, { code: r3.status });
  check('③ 点名漏的那个文件，并说明是「新加忘了进包」',
    /漏打包\s+1/.test(out(r3)) && out(r3).includes('src/main/new.js') && /新加的文件忘了进包/.test(out(r3)),
    out(r3).split('\n').filter((l) => /漏打包|new\.js/.test(l)).slice(0, 3));
  fs.rmSync(path.join(SRC, 'main', 'new.js'));
  putAsar();

  /* ============ ④ 幽灵（包里有、工作区没有）→ 1 ============ */
  putAsar({ [relOf(path.join(SRC, 'main', 'ghost.js'))]: Buffer.from('// 包里有，源码这边已经删了\n') });
  const r4 = run(ARGS);
  check('④ 幽灵 → exit 1 并点名', r4.status === 1 && /幽灵\s+1/.test(out(r4)) && out(r4).includes('src/main/ghost.js')
    && /删了源码没重建包/.test(out(r4)), out(r4).split('\n').filter((l) => /幽灵|ghost\.js/.test(l)).slice(0, 3));
  putAsar();

  /* ============ ⑤ 判据范围就是 --src：范围外的差异不冤红 ============ */  putAsar({ [relOf(path.join(WS, 'package.json'))]: Buffer.from('{"name":"fixture","main":"src/main/a.js"}\n') });
  const r5 = run(ARGS);
  check('⑤ 包里的 package.json 与工作区不同 → 仍然 exit 0（那是打包器重写的，不是漂）',
    r5.status === 0 && /一致\s+3/.test(out(r5)), { code: r5.status, out: out(r5).split('\n').filter((l) => /一致|另有/.test(l)) });

  /* ============ ⑥ 没产物 / 坏产物 / 参数：都得说清 ============ */
  const r6 = run(['--asar', path.join(TMP, 'nosuch.asar'), '--src', relOf(SRC)]);
  check('⑥ asar 不存在 → exit 2（「还没构建过」和「构建坏了」都要给 2，不能给个看起来没事的 0）',
    r6.status === 2 && /还没构建过/.test(out(r6)) && /npm run dist/.test(out(r6)), { code: r6.status, err: String(r6.stderr).split('\n').slice(0, 2) });

  // 坏头有两种：括号配平但 JSON 语法错 / 括号都不配平（文件被截断）。两条路都必须 2 且各有说清的话。
  const BADASAR = path.join(TMP, 'bad.asar');
  fs.writeFileSync(BADASAR, Buffer.concat([Buffer.alloc(8), Buffer.from('{"files":{"a":}}', 'utf8'), Buffer.alloc(8)]));
  const r7 = run(['--asar', BADASAR, '--src', relOf(SRC)]);
  check('⑥ 头括号配平但不是合法 JSON → exit 2（读不了就说读不了）', r7.status === 2 && /不是合法 JSON/.test(out(r7)), { code: r7.status, out: out(r7).split('\n').slice(0, 2) });

  const TRUNC = path.join(TMP, 'trunc.asar');
  fs.writeFileSync(TRUNC, Buffer.concat([Buffer.alloc(8), Buffer.from('{"files": {"a": {"size": 1', 'utf8')]));
  const r7b = run(['--asar', TRUNC, '--src', relOf(SRC)]);
  check('⑥ 头被截断（括号不配平）→ exit 2 并说清是截断', r7b.status === 2 && /括号不配平/.test(out(r7b)), { code: r7b.status, out: out(r7b).split('\n').slice(0, 2) });

  const NOHEAD = path.join(TMP, 'nohead.asar');
  fs.writeFileSync(NOHEAD, Buffer.alloc(64, 0x41));
  const r8 = run(['--asar', NOHEAD, '--src', relOf(SRC)]);
  check('⑥ 头里没有 `{"files":` → exit 2 并说「不是标准 asar 头」', r8.status === 2 && /不是标准 asar 头/.test(out(r8)), { code: r8.status });

  const r9 = run(['--src', relOf(SRC), '--nope']);
  check('⑥ 不认的参数 → exit 2', r9.status === 2 && /不认的参数：--nope/.test(out(r9)), { code: r9.status });

  const r10 = run(['--help']);
  check('⑥ --help → exit 0 且不跑核对', r10.status === 0 && /用法：node tools\/dist-check\.js/.test(out(r10)) && !/DIST-OK|DIST-DRIFT/.test(out(r10)),
    out(r10).split('\n')[0]);

  /* ============ ⑦ 真产物在时：拿真的那颗 asar 跑一遍（这是唯一能验证真格式的那条） ============ */
  const REAL = path.join(root, 'dist', 'win-unpacked', 'resources', 'app.asar');
  if (fs.existsSync(REAL)) {
    const rr = run([]);
    check('⑦ 真 asar：头解析得动、exit 0、且报出比了多少个文件',
      rr.status === 0 && /DIST-OK/.test(out(rr)) && /判据范围\s*: src\/ 下的 \d+ 个文件/.test(out(rr)),
      { code: rr.status, out: out(rr).split('\n').filter((l) => /判据范围|一致|DIST-/.test(l)) });
    check('⑦ 真 asar：报的一致数 ≥ 20（真产物里 src/ 就是这些文件；不封顶——拆刀加模块文件数会涨，第十四刀 39→40 实锤过假红）',
      /一致\s+[2-9]\d/.test(out(rr)), out(rr).split('\n').filter((l) => /一致/.test(l)));
  } else {
    console.log('  SKIP ⑦ 真产物不在（本 checkout 没构建过）—— 这条没测到：真格式那一半要等 `npm run dist` 之后');
  }
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 删不掉就算了 */ }
}

console.log('');
console.log(`DIST-CHECK-TOOL pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;
