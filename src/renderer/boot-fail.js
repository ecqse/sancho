// boot-fail.js — 渲染层启动失败「要说话，不许白屏」（2026-12 崩溃事故防线）
//
// 事故：开发实例在连续编辑的窗口期加载到半成品渲染层脚本（SyntaxError / 全局缺席），
// app.js 的 boot IIFE 当场抛错 → 界面停在静态 HTML：没有消息区内容、没有警告、没有任何解释。
// 用户看到的就是「程序崩了」，而数据其实完好 —— 最坏的失败形态是**静默**。
//
// 职责（刻意只做这三件事，不碰任何业务）：
//   ① 捕获阶段挂 window error / unhandledrejection —— 捕获阶段先于一切冒泡监听，
//      脚本加载失败（error 事件不冒泡到 window，只在捕获阶段可见）也抓得到；
//   ② 把失败写进 #boot-fail 横幅（textContent，不经 innerHTML —— 错误消息可能带用户路径）；
//   ③ 只认「启动期」：boot 成功后 app.js 调 markBootOk()，此后运行时错误不再触发横幅
//      （运行时有自己的错误条/toast 体系，这里不越权替它们说话）。
//
// 纪律：
//   · 本文件必须**第一个**加载（index.html 脚本块最前）且自身零依赖、语法保守 ——
//     防线自己先崩就没有防线了；
//   · 绝不 preventDefault / 吞错误：console 与控制台留痕照旧（排障要原始栈）；
//   · 不重试、不自动刷新：半成品文件可能还在被编辑，自动刷新只会闪屏循环。
(function () {
  'use strict';
  var bootOk = false;
  var shown = false;

  function banner() {
    var el = document.getElementById('boot-fail');
    if (el) return el;
    // DOM 还没解析到横幅（错误发生在 <head> 附近）：等 body 可用再补
    if (!document.body) return null;
    el = document.createElement('div');
    el.id = 'boot-fail';
    el.setAttribute('role', 'alert');
    document.body.insertBefore(el, document.body.firstChild);
    return el;
  }

  function show(what) {
    if (bootOk || shown) return;
    var el = banner();
    if (!el) {
      // body 都还没有：DOMContentLoaded 后补画（错误已记下，不会丢）
      document.addEventListener('DOMContentLoaded', function () { show(what); });
      return;
    }
    shown = true;
    el.hidden = false;
    el.textContent = '⚠ 界面代码没能完整加载（' + what + '）。你的对话数据不受影响，仍在磁盘上。'
      + '开发版：多半是改到一半的文件被加载了 —— 等改动落完，按 Ctrl+R 重新加载；'
      + '反复出现就完全退出后重启。打包版出现此提示请反馈。';
  }

  window.addEventListener('error', function (e) {
    if (bootOk) return;
    var t = e && e.target;
    if (t && t.tagName === 'SCRIPT') {
      // 脚本加载失败：src 是相对路径，取文件名即可（别把完整磁盘路径画到屏上）
      var src = String(t.src || '').split('/').pop() || '(未知脚本)';
      show('脚本 ' + src + ' 加载失败');
    } else if (e && e.message) {
      show(String(e.message).slice(0, 160));
    }
  }, true); // 捕获阶段：资源 error 不冒泡，只有这里抓得到

  window.addEventListener('unhandledrejection', function (e) {
    if (bootOk) return;
    var r = e && e.reason;
    show(String((r && r.message) || r || '未知异步错误').slice(0, 160));
  });

  // boot 成功的收口信号（app.js 在 boot IIFE 末尾调用）：此后本防线退役
  window.SanchoBootFail = {
    markBootOk: function () { bootOk = true; },
    // 供测试与排障：防线当前状态（不暴露内部可写引用）
    state: function () { return { bootOk: bootOk, shown: shown }; },
  };
})();
