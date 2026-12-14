// session-search.js — 侧栏搜索的「取词」与「判定」（纯函数，node / 浏览器共用一份）
//
// 为什么抽出来（2026-11-30，SQLite 阶段 3 前置刀「搜索下沉」）：
//   侧栏搜索原先在渲染层对**每个会话的每条消息**拼全文再 includes —— 真库几十万消息时，
//   每敲一个字就把整库字符串化一遍（卡顿源），而且它是懒加载的硬阻塞：只加载摘要行时
//   正文根本不在内存里，搜索会**静默失效**（一条都搜不出来，界面还不报错）。
//   下沉后主进程（app:session-search）与渲染层（草稿/兜底）必须用**同一份取词与判定** ——
//   两份实现 = 两把尺：同一条消息主进程说命中、渲染层说不命中（或反过来），搜索就在骗人。
//   本模块就是那一份：ipc.js require 它，sidebar.js 经 configure 喂它，谁也不许抄第二份。
//
// 口径（与旧渲染层实现逐字对齐，test-ui-surfaces 组 1 的断言一条不改地继续钉）：
//   · 取词只认 text part（content 可能是字符串，也可能是 part 数组 —— 带过图的用户消息都长这样）。
//     不许 String(content) 糊：那会拼出「[object Object],[object Object]」，搜「object」命中一片
//     = 假命中比搜不到更坏（2026-09-22 修的正是这个）。
//   · 消息之间用空格连接、整段 toLowerCase 后 includes：查询 trim + toLowerCase，大小写不管。
//   · 标题命中与正文命中是「或」；正文范围 = 全部消息（含 reasoning 之外的 content 文本）。
//   · 空查询不在这里判（调用方先判：空 = 全列，连草稿一起）。
//
// 与 route-wire.textOfContent 的关系（刻意不合并，两份口径各有其主）：
//   route-wire 那份服务**发送链路**（part 间用 \n 连接，喂给估算器）；本份服务**搜索**
//   （part 间也用 \n，但消息间用空格、整体小写）。形状相似≠同一把尺 —— 同 privacy-usage 的
//   fmtBytes 与 text-bits 的 formatBytes 先例：合并会让其中一边悄悄改口径。
//   但「只认 text part、不 String 糊」这条纪律两边必须一致，各自有测试钉。
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionSearch = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 结构化内容里的文本部分（搜索口径）。非字符串非数组一律空串 —— 脏数据不许把整库搜索炸掉。
  function textOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.filter((p) => p && p.type === 'text' && p.text).map((p) => p.text).join('\n');
    }
    return '';
  }

  // 一个会话的全部可搜文本（小写）：标题 + 每条消息的 text part，消息间空格。
  function sessionText(sess) {
    if (!sess || typeof sess !== 'object') return '';
    const msgs = Array.isArray(sess.messages) ? sess.messages : [];
    const body = msgs.map((m) => textOf(m && m.content)).join(' ');
    return ((sess.title || '') + ' ' + body).toLowerCase();
  }

  // 判定：查询已归一（trim+小写）时直接喂；未归一的在这里归一。空查询返回 false ——
  // 「空 = 全列」是调用方的事（草稿也要进列表），这里只回答「这一条含不含这个词」。
  function matches(sess, query) {
    const q = String(query == null ? '' : query).trim().toLowerCase();
    if (!q) return false;
    return sessionText(sess).includes(q);
  }

  // 主进程通道的纯函数本体：给一份会话数组 + 查询，回命中的 id 列表（保持传入顺序）。
  // 不碰 store、不碰 IPC —— ipc.js 只负责把 store.get().sessions 递进来。
  function searchIds(sessions, query) {
    const q = String(query == null ? '' : query).trim().toLowerCase();
    if (!q) return [];
    const out = [];
    for (const s of (Array.isArray(sessions) ? sessions : [])) {
      if (s && s.id && matches(s, q)) out.push(s.id);
    }
    return out;
  }

  return { textOf, sessionText, matches, searchIds };
});
