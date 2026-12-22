// src/shared/balance-kind.js — 「官方余额查不查得了、走哪条路」的**唯一真源**
//
// 为什么要有这一份（2026-12 用户报障：计量面板上出现一行「未填写 Base URL ¥14.28」，
// 数字与「阿里云百炼」那行一模一样）：
//
//   只有两类服务商查得到官方账户余额 —— DeepSeek 官方（用 API Key 查 /user/balance）与
//   阿里云百炼（用 AccessKey 查账户余额）。别的家（自建网关 / 中转站 / 本机 / 点了 ＋ 却
//   什么都没填的空条目）一家都查不了。
//   而 balance:fetch 原先的分流是「/deepseek/ 匹配不上就走阿里云」，并且 baseUrl 缺省时
//   回落全局 settings.baseUrl —— 于是那个空条目被拿全局那家（阿里云）的地址与 AccessKey 查了一轮，
//   把**别人家的钱**记在它自己的 pid 名下。看板于是长出一行认不出是谁的余额。
//
//   判定必须是**一份**（各写一份 includes 迟早分叉成两把尺）：
//     · 设置页「余额查询」区的显示/隐藏（app.js updateBalanceUI）
//     · 计量面板刷新时查哪几家（privacy-usage.js refreshUsageBalance）
//     · 主进程 balance:fetch 走哪条路 / 直接拒（ipc.js）
//     · 看板快照留谁（store.js pruneBalanceSnapshots）
//
// 一份真源四处用（同 provider-names.js / pricing.js 的 UMD 手法）：
//   · 渲染层  index.html <script src="../shared/balance-kind.js"> → window.SanchoBalanceKind
//   · 主进程  ipc.js / store.js require('../shared/balance-kind')
//   · 单测    test/test-balance-kind.js（含 vm 桩装载 ipc.js 真 handler）
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoBalanceKind = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  /* 认的是**地址里的特征串**（不是主机名精确表）：用户可能走兼容网关域名，路径/端口不作数。
     口径与原先 app.js updateBalanceUI 里那两行 includes 逐字一致 —— 这次只是把它抬成一份真源，
     没有改判据（所以设置页的余额区该显示还是显示、该藏还是藏）。
     认不出 = ''（查不了）：**不许编一条路给它**（旧行为就是把它当阿里云）。 */
  function balanceKindOf(baseUrl) {
    const u = String(baseUrl == null ? '' : baseUrl).toLowerCase();
    if (!u.trim()) return '';
    if (u.includes('deepseek')) return 'deepseek';
    if (u.includes('aliyun') || u.includes('dashscope') || u.includes('bailian')) return 'aliyun';
    return '';
  }

  return { balanceKindOf };
});
