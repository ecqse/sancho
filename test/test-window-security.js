// test/test-window-security.js — 窗口安全基线（隐私批次 12，纯 node 静态 + 真源求值）：
// 渲染进程的**三层**防线里，前两层（contextIsolation / nodeIntegration）早就有了，
// 这次补的是后两层，并且把四层一起钉死，免得哪次调试顺手改回去：
//   ① sandbox:true —— OS 级沙箱（渲染进程不再能 require('fs') / 起进程）；
//      缺省本来就是 true（electron ^44），但要写出来 + 钉住，否则「默认沙箱」会被某次改动静默关掉。
//   ② 打包版不给 DevTools —— DevTools 的 Console 能在当前页跑任意脚本，而这个页面挂着 window.api
//      （全部会话 + 设置读写 + 工具确认通道）。「按 F12 把这段贴进去」是远程协助诈骗的标准话术。
// 判据（DEVTOOLS_ALLOWED）是**主进程一处决策**：打包版一律 false，开发期 true，
// 排障要在打包版开就显式 MINICHAT_DEVTOOLS=1。这里拿真源那段代码在 vm 里求值（不是抄一份逻辑），
// 再静态钉住「这个常量真的接到了 webPreferences 上」—— 否则判定正确但没人用，等于没改。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('ok   ' + name); }
  else { fail++; console.log('FAIL ' + name + (extra !== undefined ? '  got: ' + JSON.stringify(extra) : '')); }
}

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'src', 'main', 'main.js'), 'utf8');
const preloadSrc = fs.readFileSync(path.join(root, 'src', 'preload', 'preload.js'), 'utf8');
// 只看**代码**：注释里会提到 openDevTools / sandbox:false 这些字眼（解释性文字），不能当代码判
const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');

/* ---------- ① webPreferences 的四层防线 ---------- */
// 只取 webPreferences 那一块（避免命中文件里别处的同名散文）
const wpMatch = src.match(/webPreferences:\s*\{[\s\S]*?\n\s{4}\},/);
const wp = wpMatch ? wpMatch[0] : '';
check('找到 webPreferences 块（main.js 创建窗口处）', !!wp);
check('contextIsolation: true（JS 层隔离）', /\bcontextIsolation:\s*true\b/.test(wp));
check('nodeIntegration: false（渲染层没有 Node）', /\bnodeIntegration:\s*false\b/.test(wp));
check('sandbox: true（OS 级沙箱 —— 渲染进程不能 require(fs)/起进程）', /\bsandbox:\s*true\b/.test(wp), wp && wp.slice(0, 200));
check('spellcheck: false 还在（少一条碰系统词典/下载词典的通道，隐私批次 1）', /\bspellcheck:\s*false\b/.test(wp));
check('devTools 由 DEVTOOLS_ALLOWED 决定（不是写死 true/false）', /\bdevTools:\s*DEVTOOLS_ALLOWED\b/.test(wp));
check('webPreferences 里没有裸 devTools: true（打包版不许开）', !/\bdevTools:\s*true\b/.test(src));

/* ---------- ② 沙箱的前提：preload 只用 electron 的桥 ----------
   sandbox:true 之后 preload 拿不到 fs/path/child_process，只能 require('electron') 的
   contextBridge/ipcRenderer（外加极少几个 polyfill 模块）。哪天有人在 preload 里加一个
   require('fs')，沙箱一开 preload 就整个崩 —— 那会让「安全开关」变成「应用打不开」，
   下一个会话的第一反应就是把 sandbox 关回去。这里提前把这条前提钉住。 */
const preloadRequires = preloadSrc.match(/require\(['"][^'"]+['"]\)/g) || [];
check('preload 只 require electron 的桥（沙箱前提）',
  preloadRequires.length > 0 && preloadRequires.every((r) => /require\(['"]electron['"]\)/.test(r)),
  preloadRequires);

/* ---------- ③ DevTools 判据：拿真源那块代码求值（不是抄一份逻辑） ---------- */
const devMatch = src.match(/const DEVTOOLS_ALLOWED = \(\(\) => \{[\s\S]*?\}\)\(\);/);
check('找到 DEVTOOLS_ALLOWED 的决策块', !!devMatch);
function allowed(env, appObj) {
  const code = devMatch[0] + '\n;DEVTOOLS_ALLOWED';
  return vm.runInNewContext(code, { process: { env: env || {} }, app: appObj });
}
if (devMatch) {
  check('打包版（app.isPackaged=true）→ 不给 DevTools', allowed({}, { isPackaged: true }) === false);
  check('开发期（app.isPackaged=false）→ 照旧给', allowed({}, { isPackaged: false }) === true);
  check('显式开关 MINICHAT_DEVTOOLS=1 → 打包版也能开（排障口子）',
    allowed({ MINICHAT_DEVTOOLS: '1' }, { isPackaged: true }) === true);
  check('显式开关 MINICHAT_DEVTOOLS=0 → 开发期也不开', allowed({ MINICHAT_DEVTOOLS: '0' }, { isPackaged: false }) === false);
  check('脏值（=yes）不当事：按 isPackaged 办（打包版仍不给）',
    allowed({ MINICHAT_DEVTOOLS: 'yes' }, { isPackaged: true }) === false);
  check('app 缺失（非 electron 环境）按开发期办（与 fresh.setEnabled 同一口径）',
    allowed({}, null) === true);
}

/* ---------- ④ 打包版连按键都不挂 ---------- */
const fnMatch = code.match(/function applyDevToolsKeys\(w\) \{[\s\S]*?\n\}/);
check('找到 applyDevToolsKeys', !!fnMatch);
// 函数体（去注释）第一条语句就必须是那道早退闸门
const fnBody = fnMatch ? fnMatch[0].split('\n').slice(1).join('\n').replace(/^\s+/, '') : '';
check('applyDevToolsKeys 在 !DEVTOOLS_ALLOWED 时早退（打包版不挂按键监听）',
  /^if \(!DEVTOOLS_ALLOWED\) return;/.test(fnBody), fnBody.slice(0, 80));
check('全文件没有裸 openDevTools（要开只能走 DEVTOOLS_ALLOWED 这道门）',
  !/\.openDevTools\(/.test(code));

console.log('\nWINDOW-SECURITY TESTS ' + (fail ? 'FAIL' : 'PASS') + ' pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
