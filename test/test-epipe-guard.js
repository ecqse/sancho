// test/test-epipe-guard.js — 断管免疫（2026-12 用户截图实锤主进程 EPIPE 错误框）
//
// 事故形状：启动方的 stdout/stderr 管道先关（脚本拉起后父进程退出 / 终端被关 / 探针壳收工），
// 主进程任何 console.*（含 Electron 内部 replyWithError 那条）写出去就抛 EPIPE；
// 流上没有 error 监听 ⇒ uncaughtException ⇒ 「A JavaScript error occurred in the main process」
// 系统错误框砸用户脸上。日志写不出去不该炸应用。
//
// 两层（同 test-close-guard 手法：main.js 是 Electron 入口，顶层有 process.exit 自检，
// 纯 node require 会把测试进程杀掉 —— 抠源码进 vm 跑）：
//   [1] 行为：抠出免疫块进 vm，喂假流（EventEmitter）：
//       · 两条流都挂上 error 监听（漏一条 = 那条路上的 console 照样炸）；
//       · EPIPE / ERR_STREAM_DESTROYED 静默吞（管道没了，喊也没人听）；
//       · 其它错误不静默丢：走 stream-log 留痕（假 require 收账）；
//       · 流是 null / on 抛错也不许把启动带走（防御：免疫块自己不能成事故源）。
//   [2] 静态接线：免疫块必须在第一处 console.* 之前（挂晚了 = 自检那条 error 先炸）。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const root = path.join(__dirname, '..');
const readSrc = (p) => fs.readFileSync(path.join(root, p), 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : ''); console.log(line); console.error(line); }
}

/* ---- [1] 行为：抠免疫块进 vm ---- */
console.log('\n[1] 断管免疫块行为（假流 + 假 stream-log）');
const mainSrc = readSrc('src/main/main.js');
const mBlock = mainSrc.match(/for \(const stream of \[process\.stdout, process\.stderr\]\) \{[\s\S]*?\n\}/);
check('main.js 里抠得到免疫块', !!mBlock);

if (mBlock) {
  function run(errCode, opts) {
    const o = opts || {};
    const logged = [];
    const out = new EventEmitter(), err = new EventEmitter();
    const sandbox = {
      process: { stdout: o.nullStdout ? null : out, stderr: err },
      require: (m) => {
        if (m === './stream-log') return { log: (k, v) => logged.push([k, v]) };
        throw new Error('unexpected require: ' + m);
      },
    };
    vm.createContext(sandbox);
    let threw = null;
    try { vm.runInContext(mBlock[0], sandbox); } catch (e) { threw = e; }
    return { out, err, logged, threw };
  }

  const r1 = run();
  check('免疫块自己不抛（正常流）', r1.threw === null);
  check('stdout 挂上 error 监听', r1.out.listenerCount('error') === 1);
  check('stderr 挂上 error 监听（漏一条=那条路照样炸）', r1.err.listenerCount('error') === 1);

  // EPIPE：emit 不抛（有监听即不升级 uncaughtException）+ 不留痕（喊也没人听）
  let emitThrew = null;
  try { r1.out.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' })); } catch (e) { emitThrew = e; }
  check('EPIPE 静默吞（emit 不抛、不留痕）', emitThrew === null && r1.logged.length === 0);
  try { r1.err.emit('error', Object.assign(new Error('destroyed'), { code: 'ERR_STREAM_DESTROYED' })); } catch (e) { emitThrew = e; }
  check('ERR_STREAM_DESTROYED 同样静默吞', emitThrew === null && r1.logged.length === 0);

  // 其它错误：不静默丢，走 stream-log
  r1.out.emit('error', Object.assign(new Error('disk full?'), { code: 'ENOSPC' }));
  check('非断管错误留痕 stream-log（不静默丢真问题）', r1.logged.length === 1 && r1.logged[0][0] === 'STDOUT_ERR' && /ENOSPC/.test(r1.logged[0][1]));

  // 防御：流是 null / on 抛错，免疫块自己不许炸
  const r2 = run(null, { nullStdout: true });
  check('stdout 为 null 也不把启动带走', r2.threw === null && r2.err.listenerCount('error') === 1);
}

/* ---- [2] 静态接线：挂得够早 ---- */
console.log('\n[2] 接线：免疫块在第一处 console.* 之前');
const blockIdx = mainSrc.indexOf('for (const stream of [process.stdout, process.stderr])');
const firstConsole = mainSrc.search(/console\.(error|log|warn)\(/);
check('免疫块位置早于第一处 console.*（挂晚了=自检那条先炸）', blockIdx > 0 && firstConsole > 0 && blockIdx < firstConsole, { blockIdx, firstConsole });
// 只认断管两码，别把「所有流错误都吞」写成免疫（那会丢真问题）
check('免疫只认 EPIPE/ERR_STREAM_DESTROYED（不是无差别吞）', /code === 'EPIPE' \|\| code === 'ERR_STREAM_DESTROYED'/.test(mainSrc));

/* ---- [3] 回退反向钉（2026-12 用户「越改越丑，我之前的挺好看的」）：自绘标题栏整批撤掉 ----
   原生框恢复后，frame:false / 自绘 markup / win 通道 / frameless 类都不许偷偷回来
   （回来 = 用户又看到那个丑标题栏）。EPIPE 免疫与 closeGuard 保留，不在回退范围。 */
console.log('\n[3] 自绘标题栏回退反向钉');
const htmlSrc = readSrc('src/renderer/index.html');
const cssSrc = readSrc('src/renderer/styles.css');
const appSrc = readSrc('src/renderer/app.js');
const ipcSrc = readSrc('src/main/ipc.js');
const preSrc = readSrc('src/preload/preload.js');
check('main.js 无 frame:false（原生框恢复；只看代码行，注释里的历史叙述不算）', !mainSrc.split('\n').some((l) => { const t = l.trim(); if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return false; return /frame:\s*(false|process\.platform)/.test(t); }));
check('index.html 无自绘三键/品牌字 markup', !htmlSrc.includes('win-controls') && !htmlSrc.includes('win-brand'));
check('styles.css 无 #win-controls/#win-brand/拖拽区', !cssSrc.includes('#win-controls') && !cssSrc.includes('#win-brand') && !cssSrc.includes('app-region'));
check('空态顶带隐藏判据是 no-msgs（空会话）而不是 rail-only（侧栏收起）', /body\.no-msgs #nav-bar \{ display: none; \}/.test(cssSrc) && !/body\.rail-only #nav-bar \{ display: none; \}/.test(cssSrc));
check('顶带 left 不引用已删的 --sidebar-w（未定义变量=整条声明作废）', !cssSrc.includes('var(--sidebar-w)'));
check('ipc/preload 无 win:* 通道与 frameless 下发', !ipcSrc.includes('win:minimize') && !ipcSrc.includes('frameless') && !preSrc.includes('winMinimize') && !preSrc.includes('onWinMaximized'));
check('app.js 无 bindWinControls/frameless', !appSrc.includes('bindWinControls') && !appSrc.includes('frameless'));

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
