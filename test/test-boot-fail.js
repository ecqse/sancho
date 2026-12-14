// test/test-boot-fail.js — 渲染层启动失败「要说话，不许白屏」（2026-12 崩溃事故防线）
//
// 事故原型：开发实例在连续编辑的窗口期加载到半成品渲染层脚本 → boot IIFE 抛错 →
// 界面停在静态 HTML，零解释。用户判词「把我程序改崩溃了」。防线 = boot-fail.js：
// 捕获阶段抓 error/unhandledrejection，启动期失败写进 #boot-fail 横幅；boot 成功后退役。
//
// 两层：
//   [1] 行为：vm 沙箱 + 记录式 DOM 桩，逐条钉「该说话时说话 / 不该说话时闭嘴」：
//       脚本加载失败（捕获阶段、不冒泡）/ boot 抛错 / 异步拒绝 / markBootOk 之后一律不画 /
//       只画一次 / body 未就绪时等 DOMContentLoaded 补画 / 文案说清「数据不受影响」/
//       textContent 写入（错误消息可能带用户路径，不许经 innerHTML）。
//   [2] 静态接线：index.html 横幅存在且初始 hidden、boot-fail.js 是**第一个**脚本、
//       app.js boot 末尾调 markBootOk、CSS 有 #boot-fail 与 [hidden] 兜底。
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

/* ---- [1] 行为：记录式 DOM 桩 ---- */
console.log('\n[1] boot-fail.js 行为（沙箱）');
const src = readSrc('src/renderer/boot-fail.js');

function makeEnv(opts) {
  const o = opts || {};
  const listeners = {}; // type -> [{fn, capture}]
  const domListeners = {};
  const el = {
    id: 'boot-fail', hidden: true, textContent: '', innerHTML: '(不许碰)',
    setAttribute() {},
  };
  const body = o.noBody ? null : {
    firstChild: null,
    insertBefore(node) { this.firstChild = node; },
  };
  const created = [];
  const document = {
    body,
    getElementById(id) { return id === 'boot-fail' && !o.noBanner ? el : null; },
    createElement() { const n = { id: '', hidden: undefined, textContent: '', innerHTML: '(不许碰)', setAttribute() {} }; created.push(n); return n; },
    addEventListener(type, fn) { (domListeners[type] = domListeners[type] || []).push(fn); },
  };
  const window = {
    addEventListener(type, fn, capture) { (listeners[type] = listeners[type] || []).push({ fn, capture }); },
  };
  const sandbox = { window, document, console };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return {
    el, created, listeners, domListeners, window,
    fire(type, ev) { for (const l of listeners[type] || []) l.fn(ev); },
    fireDom(type) { for (const fn of domListeners[type] || []) fn(); },
    api: sandbox.window.SanchoBootFail,
  };
}

{
  const env = makeEnv();
  check('加载即挂 error 监听，且是捕获阶段（资源 error 不冒泡，只有捕获抓得到）',
    (env.listeners.error || []).length === 1 && env.listeners.error[0].capture === true);
  check('加载即挂 unhandledrejection 监听', (env.listeners.unhandledrejection || []).length === 1);
  check('暴露 markBootOk / state（收口信号与排障出口）', env.api && typeof env.api.markBootOk === 'function' && typeof env.api.state === 'function');
  check('初始 state：bootOk=false shown=false', env.api.state().bootOk === false && env.api.state().shown === false);
}
{
  const env = makeEnv();
  env.fire('error', { target: { tagName: 'SCRIPT', src: 'file:///C:/Users/x/Desktop/mini-chat/src/renderer/app.js' } });
  check('脚本加载失败 → 横幅取消 hidden', env.el.hidden === false);
  check('…文案点名脚本文件名（app.js），不画完整磁盘路径', env.el.textContent.includes('app.js') && !env.el.textContent.includes('C:/Users'));
  check('…文案说清「数据不受影响」（事故里用户最怕的就是丢数据）', env.el.textContent.includes('数据不受影响'));
  check('…文案给出路（Ctrl+R / 重启）', env.el.textContent.includes('Ctrl+R') && env.el.textContent.includes('重启'));
  check('…走 textContent，innerHTML 一个字节没动', env.el.innerHTML === '(不许碰)');
  check('state.shown=true', env.api.state().shown === true);
}
{
  const env = makeEnv();
  env.fire('error', { message: 'Unexpected token }' });
  check('boot 抛错（window error 带 message）→ 横幅说话且带错误摘要', env.el.hidden === false && env.el.textContent.includes('Unexpected token'));
}
{
  const env = makeEnv();
  env.fire('unhandledrejection', { reason: new Error('getState failed') });
  check('异步拒绝（boot await 炸了）→ 横幅说话', env.el.hidden === false && env.el.textContent.includes('getState failed'));
}
{
  const env = makeEnv();
  env.api.markBootOk();
  env.fire('error', { message: 'runtime boom' });
  env.fire('unhandledrejection', { reason: new Error('runtime async boom') });
  check('markBootOk 之后：运行时错误不触发横幅（归错误条/toast 体系管）', env.el.hidden === true && env.api.state().shown === false);
}
{
  const env = makeEnv();
  env.fire('error', { message: 'first' });
  const firstText = env.el.textContent;
  env.fire('error', { message: 'second' });
  env.fire('unhandledrejection', { reason: new Error('third') });
  check('只画一次：后续错误不叠加/不改写（半成品加载往往连环报错）', env.el.textContent === firstText);
}
{
  const env = makeEnv({ noBody: true, noBanner: true });
  env.fire('error', { message: 'early boom' });
  check('body 未就绪：先挂 DOMContentLoaded 等待，不抛错', (env.domListeners.DOMContentLoaded || []).length === 1);
}
{
  const env = makeEnv({ noBanner: true });
  env.fire('error', { message: 'no banner in html' });
  check('HTML 里没有横幅节点 → 自建一个插到 body 最前（防线不依赖接线齐全）',
    env.created.length === 1 && env.created[0].id === 'boot-fail' && env.created[0].textContent.includes('no banner in html'));
}
{
  const env = makeEnv();
  env.fire('error', { target: { tagName: 'IMG', src: 'x.png' } });
  check('图片加载失败不算启动失败（只认 SCRIPT 与带 message 的脚本错误）', env.el.hidden === true);
}
{
  const env = makeEnv();
  const long = 'x'.repeat(500);
  env.fire('error', { message: long });
  check('错误消息截断到 160 字（横幅不是日志窗口）', env.el.textContent.length < 400);
}

/* ---- [2] 静态接线 ---- */
console.log('\n[2] 接线：index.html / app.js / styles.css');
const html = readSrc('src/renderer/index.html');
const appSrc = readSrc('src/renderer/app.js');
const css = readSrc('src/renderer/styles.css');

check('HTML 有 #boot-fail 横幅，初始 hidden（正常启动零痕迹）', /id="boot-fail"[^>]*hidden/.test(html));
check('HTML 横幅带 role="alert"（读屏器也听得到）', /id="boot-fail"[^>]*role="alert"/.test(html));
const firstScript = html.match(/<script src="([^"]+)"/);
check('boot-fail.js 是第一个加载的脚本（防线自己先崩就没有防线了）', !!firstScript && firstScript[1] === 'boot-fail.js', firstScript && firstScript[1]);
check('app.js boot 末尾调 markBootOk（缺席时静默跳过，单测沙箱没有它）',
  /window\.SanchoBootFail && typeof window\.SanchoBootFail\.markBootOk === 'function'/.test(appSrc) && /window\.SanchoBootFail\.markBootOk\(\)/.test(appSrc));
check('CSS 有 #boot-fail（fixed 顶栏，盖在不可信的界面之上）', /#boot-fail\s*\{[\s\S]{0,300}?position:\s*fixed/.test(css));
check('CSS 有 #boot-fail[hidden] 兜底（hidden 属性必须真的隐藏）', /#boot-fail\[hidden\]\s*\{\s*display:\s*none/.test(css));
check('boot-fail.js 零依赖（不 require、不引用其它 Sancho 全局）', !/require\(/.test(src) && !/SanchoDoctypeGuard|ToolConfirm|ContextGuard/.test(src));
check('boot-fail.js 不吞错误（没有 preventDefault 调用 —— 控制台留痕照旧；注释里提到这个词不算）', !/\.preventDefault\s*\(/.test(src));

console.log('\n[test-boot-fail] pass=' + pass + ' fail=' + fail);
process.exit(fail ? 1 : 0);
