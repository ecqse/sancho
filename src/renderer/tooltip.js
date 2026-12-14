// tooltip.js — 全站统一悬停提示（2026-12 UI 统一，用户原话「一排提示太丑了 ui 不统一」）
//
// 病根：全站几十处 title（index.html 静态 + app.js/composer.js/sidebar.js 等动态 setAttribute）
// 走的是 OS 原生黄框 —— 字体/底色/圆角/延迟全都不归设计体系管，和应用两套皮。
//
// 修法：**全局接管 title**，不逐处改调用点 ——
//   hover 到带 title 的元素时，把文案搬到 data-tip 并摘掉原生 title（黄框从此不再出现），
//   400ms 后在元素上方弹一枚走设计变量的气泡（styles.css 尾部 #ui-tip）。
//   动态 setAttribute('title', …) 的十几处调用一行不用改：下一次 hover 自然被接管。
//
// 纪律：
//   · popover=manual 进 top-layer：<dialog>（设置窗）打开时普通 fixed 元素盖不过它，
//     top-layer 才保证设置窗里的 title 也有气泡（老 Chromium 没有 popover API 时退回
//     fixed + 高 z-index，dialog 场景退化为不显示 —— 不许抛错连累别的脚本）。
//   · 摘 title 前补 aria-label（若元素没有）：读屏用户不因视觉改造丢信息。
//   · pointer-events:none：气泡自己绝不挡鼠标/挡点击。
//   · 文案 textContent 写入，不经 innerHTML（title 里可能带用户文件名/路径）。
//   · 本文件零依赖、语法保守，index.html 里在 app.js 之前加载；自身出错只许 console，
//     不许把 boot-fail 防线触发成「界面没加载全」。
(function () {
  'use strict';
  var tip = null;
  var usePopover = false;
  var timer = 0;
  var cur = null;

  function ensureTip() {
    if (tip || !document.body) return tip;
    tip = document.createElement('div');
    tip.id = 'ui-tip';
    tip.setAttribute('role', 'tooltip');
    try {
      tip.popover = 'manual';
      usePopover = tip.hasAttribute('popover'); // 老内核不支持时属性不会落上
    } catch (e) { usePopover = false; }
    document.body.appendChild(tip);
    return tip;
  }

  function hide() {
    clearTimeout(timer);
    timer = 0;
    cur = null;
    if (!tip) return;
    try {
      if (usePopover) tip.hidePopover();
      else tip.style.display = 'none';
    } catch (e) { /* 已隐藏时 hidePopover 会抛 InvalidStateError：吞掉，本来就是隐藏语义 */ }
  }

  function show(el) {
    if (!el || !el.isConnected) return;
    var text = el.getAttribute('data-tip');
    if (!text) return;
    var t = ensureTip();
    if (!t) return;
    t.textContent = text;
    try {
      if (usePopover) t.showPopover();
      else t.style.display = 'block';
    } catch (e) { return; }
    // 先显示再量尺寸（hidden 元素量出来是 0）；默认在元素正上方，放不下翻到下方，水平夹进窗口
    var r = el.getBoundingClientRect();
    var b = t.getBoundingClientRect();
    var x = Math.max(8, Math.min(r.left + r.width / 2 - b.width / 2, window.innerWidth - b.width - 8));
    var y = r.top - b.height - 8;
    if (y < 8) y = Math.min(r.bottom + 8, window.innerHeight - b.height - 8);
    t.style.left = Math.round(x) + 'px';
    t.style.top = Math.round(y) + 'px';
  }

  document.addEventListener('mouseover', function (e) {
    var node = e.target;
    var el = node && node.closest ? node.closest('[title], [data-tip]') : null;
    if (!el || el === cur) return;
    hide();
    if (el.hasAttribute('title')) {
      var v = el.getAttribute('title');
      if (v) {
        el.setAttribute('data-tip', v);
        if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', v);
      }
      el.removeAttribute('title'); // 原生黄框的唯一来源，摘掉
    }
    if (!el.getAttribute('data-tip')) return;
    cur = el;
    timer = setTimeout(function () { show(el); }, 400); // 扫过不闪：停住 400ms 才出现
  });

  document.addEventListener('mouseout', function (e) {
    if (cur && !(e.relatedTarget && cur.contains(e.relatedTarget))) hide();
  });
  document.addEventListener('mousedown', hide);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') hide(); });
  window.addEventListener('blur', hide);
  document.addEventListener('scroll', hide, true); // 捕获阶段：任何容器滚动都收泡（位置已失效）
})();
