// test/test-userdata-pin.js — userData 目录钉死（2026-12-04 二修；12-15 四修改钉 sancho）：
// 开发期与打包版**共用同一个库**。
//
// 事故（用户报「开发版接口全缺失、打包版打不开」）：仓库改名 sancho 时第一版只钉打包版、
// 让开发期跟 package.json name 走 %APPDATA%\sancho + 一次性**复制**迁移。后果两条：
//   ① 复制后两个活库：开发期写 sancho、打包版写 mini-chat，接口/会话两边各存各的；
//   ② 打包版持着 mini-chat 的 lockfile（Electron 单实例锁按 userData 算）→ 开发版起不来。
// 治本 = 两边都钉同一个目录。四修把钉死目标改成 sancho，搬迁交给 userdata-migrate
// （原子改名 + 残留分类 + 指纹校验，行为分支由 test-userdata-migrate.js 实测）。
// 本测试钉静态纪律（纯 node）：钉死不分 isPackaged / --user-data-dir 豁免还在 /
// 只有一处 setPath / main.js 不许自己写搬迁（复制更不许）/ 搬迁必须走 userdata-migrate。
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('ok   ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra !== undefined ? '  got: ' + JSON.stringify(extra) : '')); }
}

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');

// ① 钉死那一段：条件里只许有 --user-data-dir 豁免，不许再出现 isPackaged
const mPin = src.match(/if \(([^\n]*)\) \{\s*\n\s*const \{ resolveUserData \} = require\('\.\/userdata-migrate'\);\s*\n\s*app\.setPath\('userData', resolveUserData\(\{/);
check('main.js 里有 userData 钉死段（走 userdata-migrate，最终钉 sancho）', !!mPin);
check('钉死不分开发期/打包版（条件里没有 isPackaged —— 分叉 = 两个活库）',
  !!mPin && !/isPackaged/.test(mPin[1]), mPin && mPin[1]);
check('--user-data-dir 豁免还在（e2e profile 绝不能被覆盖回真实库）',
  !!mPin && /--user-data-dir/.test(mPin[1]), mPin && mPin[1]);
check('全文件只有一处 setPath(\'userData\'（第二处 = 又一条分叉路）',
  (src.match(/app\.setPath\('userData'/g) || []).length === 1);

// ② 搬迁只许在 userdata-migrate 里做（有测试盯着的那个模块）：main.js 不许自己 rename/cp 目录
check('main.js 里没有自己的目录搬迁（renameSync/cpSync —— 三修就是在 main.js 里裸写翻的车）',
  !/fs\.(renameSync|cpSync)\(/.test(src));
const mig = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'userdata-migrate.js'), 'utf8');
check('userdata-migrate 用 renameSync 原子改名（不是复制）', /fs\.renameSync\(legacy, target\)/.test(mig));
check('userdata-migrate 没有整目录复制（一修两个活库的根因，永不回来）', !/cpSync/.test(mig));
check('userdata-migrate 有残留分类（三修「目标不存在才搬」的教训）', /classifyTarget/.test(mig) && /residual-/.test(mig));
check('userdata-migrate 搬完验指纹（不能只看目录存在）', /fingerprint/.test(mig));

console.log('\nUSERDATA-PIN TESTS ' + (fail ? 'FAIL' : 'PASS') + ' pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);