// test/test-close-guard.js — 防误关 v3（2026-12，用户原话「那个提醒关闭窗口的ui也太无语了」）
//
// v1 是「先最小化、5 秒内再点 ×」，被用户否了（「好傻」）：误触时窗口突然消失本身就是惊吓。
// v2 = 点 × 弹**系统确认框**（dialog.showMessageBox）—— 保护语义对了，但系统字体/直角钮
//      与应用是两种视觉语言，用户看着「无语」。
// v3 = 点 × 弹**应用内 #quit-dialog**（与设置窗同款几何）。v2 选系统框的正当顾虑
//      （渲染层可能被流式渲染/模态 dialog 占着，确认必须弹得出来）用**超时回落**保住：
//      800ms 内渲染层没接管 → 回落系统 MessageBox，绝不把用户锁死。
//
// 两层：
//   [1] 纯判定 closeGuardDecision：从 main.js **抠源码**进 vm 跑（main.js 是 Electron 入口，
//       顶层有 process.exit 自检，纯 node require 会把测试进程杀掉 —— 同 test-session-search
//       对 ipc.js 的手法）。每个分支都对应一种「拦错了」的具体事故：
//         · 拦了 e2e 的关窗 = 每跑挂死；拦了 before-quit 之后的 close = 退不出去；
//         · guardOn=false 还拦 = 设置开关是假的。
//   [2] 静态接线：设置默认值 / HTML 开关与文案 / settings-core 读写 / main.js 的 close handler
//       （preventDefault + 推 app:quit-ask + 800ms 回落系统框 + 不叠第二个框 + e2e 旁路 + quitting 放行）
//       + ipc 通道 + preload 桥 + 渲染层弹框（默认焦点取消 / Escape=取消 / 遮罩=取消）。
//       v1 的 preload 通道 / 渲染层 toast 已删 —— 这里反向钉住「不许残留」（死桥 = 下次有人以为它还活着）。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.join(__dirname, '..');
const readSrc = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''); console.log(line); console.error(line); }
}

/* ---- [1] 纯判定：抠源码进 vm ---- */
console.log('\n[1] closeGuardDecision 纯判定（全分支）');
const mainSrc = readSrc('src/main/main.js');
const mFn = mainSrc.match(/function closeGuardDecision\(o\) \{[\s\S]*?\n\}/);
check('main.js 里抠得到判定函数', !!mFn);
let decide = null;
if (mFn) {
  const sandbox = { module: { exports: {} } };
  vm.createContext(sandbox);
  vm.runInContext(mFn[0] + '\nmodule.exports = { closeGuardDecision };', sandbox);
  decide = sandbox.module.exports.closeGuardDecision;
}
if (decide) {
  const base = { guardOn: true, quitting: false, isE2E: false, destroyed: false };
  check('默认（点 ×）→ 拦下弹确认框', decide(base) === 'ask');
  check('quitting=true（before-quit 之后）→ 放行（不拦程序性退出）', decide(Object.assign({}, base, { quitting: true })) === 'quit');
  check('e2e → 放行（探针靠关窗收口，拦了=每跑挂死）', decide(Object.assign({}, base, { isE2E: true })) === 'quit');
  check('guardOn=false（设置里关掉）→ 放行（恢复点 × 直接退出）', decide(Object.assign({}, base, { guardOn: false })) === 'quit');
  check('guardOn 缺字段（undefined）→ 当开（老库升级不丢保护）', decide(Object.assign({}, base, { guardOn: undefined })) === 'ask');
  check('destroyed → 放行（窗口都没了还拦什么）', decide(Object.assign({}, base, { destroyed: true })) === 'quit');
  check('null 入参 → 放行（防御：判定炸了不许把窗口锁死）', decide(null) === 'quit');
  check('v1 的双击时刻字段已不影响判定（sinceLastAskMs 传什么都 ask）',
    decide(Object.assign({}, base, { sinceLastAskMs: 100 })) === 'ask' && decide(Object.assign({}, base, { sinceLastAskMs: 99999 })) === 'ask');
}

/* ---- [2] 静态接线 ---- */
console.log('\n[2] 接线：设置 / HTML / main.js / ipc / preload / 渲染层（v1 残留反向钉）');
const storeSrc = readSrc('src/main/store.js');
const html = readSrc('src/renderer/index.html');
const scSrc = readSrc('src/renderer/settings-core.js');
const pre = readSrc('src/preload/preload.js');
const appSrc = readSrc('src/renderer/app.js');
const ipcSrc = readSrc('src/main/ipc.js');
const css = readSrc('src/renderer/styles.css');

check('store DEFAULTS 有 closeGuard: true（默认开，站在保护那侧）', /closeGuard:\s*true/.test(storeSrc));
check('HTML 有 #set-close-guard 开关', /id="set-close-guard"[^>]*type="checkbox"/.test(html));
check('…文案说清「退出确认框」与「取消保持原样」', /防误关[\s\S]{0,300}?退出确认框[\s\S]{0,200}?保持原样/.test(html));
check('settings-core 打开设置时回填（!== false，缺字段当开）', /\$\('#set-close-guard'\)\.checked = s\.closeGuard !== false/.test(scSrc));
check('settings-core 保存时带上 closeGuard', /closeGuard:\s*\$\('#set-close-guard'\)\.checked/.test(scSrc));
check('main.js 挂 close handler（preventDefault 拦下）', /win\.on\('close'[\s\S]{0,900}?e\.preventDefault\(\)/.test(mainSrc));
check('main.js 判定走 closeGuardDecision（不另写一份 if）', /const act = closeGuardDecision\(/.test(mainSrc));
check('main.js e2e 旁路喂进判定', /isE2E:\s*!!process\.env\.MINICHAT_E2E/.test(mainSrc));
check('before-quit 置 quitting=true（程序性退出不被拦）', /app\.on\('before-quit'[\s\S]{0,120}?quitting = true/.test(mainSrc));
check('close handler 读设置用 !== false（与 DEFAULTS/回填同口径）', /settings\.closeGuard !== false/.test(mainSrc));
// v3：主路径 = 推渲染层；系统框降级为回落（仍须存在，且保留「默认焦点取消」纪律）
check('v3 主路径：推 app:quit-ask 给渲染层', /webContents\.send\('app:quit-ask'\)/.test(mainSrc));
check('v3 回落：800ms 未接管 → 系统确认框 showMessageBox', /setTimeout\([\s\S]{0,400}?dialog\.showMessageBox\(win,/.test(mainSrc) && /\}, 800\);/.test(mainSrc));
check('回落框默认焦点在「取消」（defaultId: 1 —— 两次误触不叠加成退出）', /defaultId:\s*1/.test(mainSrc) && /cancelId:\s*1/.test(mainSrc));
check('回落框确认（response 0）才 app.quit()', /r\.response === 0[\s\S]{0,200}?app\.quit\(\)/.test(mainSrc));
check('渲染层决定入口：decide(confirm) → app.quit / 保持原样', /decide:\s*\(confirm\)[\s\S]{0,300}?app\.quit\(\)/.test(mainSrc));
check('接管入口：takeOver 取消回落定时器', /takeOver:\s*\(\)\s*=>\s*\{\s*tookOver = true;\s*clearTimeout\(fallback\)/.test(mainSrc));
check('重复点 × 不叠第二个框（closeAskOpen 闸）', /if \(closeAskOpen\)/.test(mainSrc));
check('对话框弹失败时放行（不许把用户锁死在窗口里）', /\.catch\(\(err\)[\s\S]{0,400}?app\.quit\(\)/.test(mainSrc));
// ipc / preload / 渲染层
check('ipc 注册 app:quit-confirm（tookOver / decide 两支）', /ipcMain\.handle\('app:quit-confirm'/.test(ipcSrc) && /payload\.tookOver/.test(ipcSrc) && /ask\.decide\(/.test(ipcSrc));
check('ipc 无挂起确认时拒绝（no-pending-ask，不静默退出）', /no-pending-ask/.test(ipcSrc));
check('preload 有 onQuitAsk / quitConfirm 两桥', /onQuitAsk:\s*on\('app:quit-ask'\)/.test(pre) && /quitConfirm:\s*\(payload\)\s*=>\s*ipcRenderer\.invoke\('app:quit-confirm'/.test(pre));
check('渲染层订阅 onQuitAsk 并弹 #quit-dialog', /window\.api\.onQuitAsk\([\s\S]{0,300}?showModal\(\)/.test(appSrc));
check('渲染层先接管再弹框（别让系统框叠出来）', /quitConfirm\(\{ tookOver: true \}\)[\s\S]{0,120}?showModal/.test(appSrc));
check('默认焦点在「取消」（#quit-cancel.focus）', /\$\('#quit-cancel'\)\.focus\(\)/.test(appSrc));
check('Escape = 取消退出（cancel 事件 preventDefault + closeQuitDialog(false)）', /addEventListener\('cancel'[\s\S]{0,120}?closeQuitDialog\(false\)/.test(appSrc));
check('点遮罩 = 取消退出', /e\.target === e\.currentTarget[\s\S]{0,60}?closeQuitDialog\(false\)/.test(appSrc));
check('HTML 有 #quit-dialog（标题/说明/两钮）', /id="quit-dialog"/.test(html) && /id="quit-confirm"/.test(html) && /id="quit-cancel"/.test(html));
// 2026-12 用户「这两个按钮也不要色块，改成线条」：实心红退役，钉线条红（红边红字透明底）+ 反向钉旧类不复活
check('退出钮是危险线条红（danger-line：红边红字、无填色）', /id="quit-confirm" class="danger-line"/.test(html) && /#quit-confirm\.danger-line \{ border-color: var\(--danger\); color: var\(--danger\)/.test(css));
check('v3 残留已清：danger-solid 红底白字不复活', !/danger-solid/.test(html) && !/danger-solid/.test(css));
// v1 残留反向钉
check('v1 残留已清：close handler 不再 minimize 拦关（e2e 探针的 minimize 是另一回事）', !/win\.on\('close'[\s\S]{0,2400}?win\.minimize\(\)/.test(mainSrc));
check('v1 残留已清：不再推 app:close-guard', !/app:close-guard/.test(mainSrc));
check('v1 残留已清：preload 无 onCloseGuard 死桥', !/onCloseGuard/.test(pre));
check('v1 残留已清：app.js 无 onCloseGuard 订阅', !/onCloseGuard/.test(appSrc));
check('v1 残留已清：5 秒双击常量已删', !/CLOSE_GUARD_DOUBLE_MS/.test(mainSrc));

console.log('\nCLOSE-GUARD pass=' + pass + ' fail=' + fail);
if (fail) { console.error('CLOSE-GUARD FAIL'); process.exit(1); }
console.log('CLOSE-GUARD PASS');
