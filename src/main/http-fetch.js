// http-fetch.js — 主进程出网的唯一 fetch 入口（2026-12 改善批次：走系统代理）
//
// 为什么需要它：Node 的全局 fetch（undici）**不走系统代理** —— 挂代理的用户直接连不上，
//   只能手动设 HTTPS_PROXY 环境变量启动（chat-service.js 旧头注释自认的门槛）。
//   Electron 的 net.fetch 走 Chromium 网络栈：系统代理 / PAC / Windows 凭据天然生效，
//   与渲染层页面同一条网络路径，零新依赖。
//
// 三条纪律（test-http-fetch.js 钉住）：
//   ① **只在 Electron 主进程且 app ready 之后**才换用 net.fetch。
//      纯 node（单测 / store-doctor 等工具）require('electron') 拿到的是可执行文件路径字符串，
//      不是模块 —— 一律回落全局 fetch，行为与本模块出现之前逐字相同。
//      test-sse.js 在 Electron 里跑但从不 app.whenReady()，同样走回落 —— 既有测试零改动。
//   ② **回落必须说话**：net.fetch 存在但调用抛错（极老版本 / 网络服务未起）→ 记一条 diag
//      再回落全局 fetch。绝不静默 —— 静默回落会让「代理到底生没生效」变成不可诊断的问题。
//      注意：请求本身的网络错误（fetch failed / AbortError）是 **rejected promise**，不是同步抛错，
//      原样交给调用方的重试/中止逻辑，本模块不吞、不重试、不包装。
//   ③ 无模块级可变状态（diag 回调除外，与 store-db.setDiag 同款）：满足 fresh.js 热更前提
//      （test-reload 的静态护栏管的是 tools / chat-service 两个，本模块被它们顶层 require，
//      自身必须保持「无 IO、无状态」才能不破坏那条链）。
//
// 出网台账不受影响：记账在调用方（egress.safeNote），本模块只换「怎么发」，不碰「记什么」。
'use strict';

let diag = null; // 可选诊断回调 (msg) => void；不接 console，避免污染测试输出
function setDiag(fn) { diag = typeof fn === 'function' ? fn : null; }
function note(msg) { try { if (diag) diag(msg); } catch {} }

let warned = false; // 「回落」只说一次：每次请求都喊会把诊断日志刷成噪音

// 取 Electron 的 net.fetch；拿不到（纯 node / 未 ready / 老版本）返回 null。
// 每次调用现取而不缓存：app ready 前后行为不同，缓存会把「启动早期拿到 null」固化一辈子。
function electronNetFetch() {
  try {
    const electron = require('electron');
    if (!electron || typeof electron !== 'object') return null; // 纯 node：字符串路径
    const { app, net } = electron;
    if (!app || typeof app.isReady !== 'function' || !app.isReady()) return null;
    if (!net || typeof net.fetch !== 'function') return null;
    return net.fetch.bind(net);
  } catch {
    return null;
  }
}

// 与全局 fetch 同签名：fetch(url, init) → Promise<Response>
function httpFetch(url, init) {
  const nf = electronNetFetch();
  if (nf) {
    try {
      return nf(url, init);
    } catch (e) {
      // 同步抛错 = net.fetch 本身不可用（不是请求失败）。说一次，然后回落。
      if (!warned) { warned = true; note('net.fetch 不可用，回落全局 fetch（不走系统代理）：' + (e && e.message)); }
    }
  }
  return fetch(url, init);
}

module.exports = { httpFetch, setDiag, electronNetFetch };
