// test/test-userdata-pin.js — userData 目录钉死（2026-12-04 二修；12-15 四修改钉 sancho）：
// 开发期与打包版**共用同一个库**。
//
// 事故（用户报「开发版接口全缺失、打包版打不开」）：仓库改名 sancho 时第一版只钉打包版、
// 让开发期跟 package.json name 走 %APPDATA%\sancho + 一次性**复制**迁移。后果两条：
//   ① 复制后两个活库：开发期写 sancho、打包版写 mini-chat，接口/会话两边各存各的；
//   ② 打包版持着 mini-chat 的 lockfile（Electron 单实例锁按 userData 算）→ 开发版起不来。
// 治本 = 两边都钉同一个目录。（曾配套 mini-chat → sancho 的一次性搬迁模块 userdata-migrate，
// 公开前已删除：唯一的「老用户」是作者自己，早已搬完。教训保留：绝不复制迁移。）
// 本测试钉静态纪律（纯 node）：钉死不分 isPackaged / --user-data-dir 豁免还在 /
// 只有一处 setPath / main.js 不许出现目录搬迁或复制（renameSync/cpSync —— 两个活库的根因）。
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('ok   ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra !== undefined ? '  got: ' + JSON.stringify(extra) : '')); }
}

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');

// ① 钉死那一段：条件里只许有 --user-data-dir 豁免，不许再出现 isPackaged
const mPin = src.match(/if \(([^\n]*)\) \{\s*\n\s*app\.setPath\('userData', path\.join\(app\.getPath\('appData'\), 'sancho'\)\);/);
check('main.js 里有 userData 钉死段（直接钉 %APPDATA%\\sancho）', !!mPin);
check('钉死不分开发期/打包版（条件里没有 isPackaged —— 分叉 = 两个活库）',
  !!mPin && !/isPackaged/.test(mPin[1]), mPin && mPin[1]);
check('--user-data-dir 豁免还在（e2e profile 绝不能被覆盖回真实库）',
  !!mPin && /--user-data-dir/.test(mPin[1]), mPin && mPin[1]);
check('全文件只有一处 setPath(\'userData\'（第二处 = 又一条分叉路）',
  (src.match(/app\.setPath\('userData'/g) || []).length === 1);

// ② main.js 不许出现目录搬迁/复制（一修「复制出两个活库」、三修「main.js 裸写 rename」的教训）
check('main.js 里没有目录搬迁/复制（renameSync/cpSync —— 复制迁移 = 两个活库，永不回来）',
  !/fs\.(renameSync|cpSync)\(/.test(src));

console.log('\nUSERDATA-PIN TESTS ' + (fail ? 'FAIL' : 'PASS') + ' pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
