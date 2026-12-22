/* gen-protocol.js — 生成类通道的方言层（UMD 纯函数：无 IO、无状态）
 *
 * 为什么需要：对话那条主干（chat-service + shared/protocol.js）只会说 `/chat/completions`，
 * 而图片/视频生成是**另一套端点与响应形状**（image 系是 `data[].b64_json|url`，异步任务系是
 * 「提交 → 轮询 → 取结果」）。路由器的筛子（router.filterChatModels）早把这些模型剔出对话候选池，
 * 但用户手选时仍会被发去 chat/completions 直接报错 —— 本模块 + main/gen-service.js 就是那条
 * 分流支路：**请求翻译出去、结果翻译回来**，chat-service 的主干一个字不动。
 *
 * 三条纪律（照抄 shared/protocol.js，理由相同）：
 *   ① 纯函数、无 IO、无状态（主进程 require / 纯 node 单测共用一份；渲染层不用它）。
 *   ② 认不得的一律回落 openai（回落方向 = 老行为，绝不因为一个脏字段把请求发去别的端点）。
 *   ③ 翻译不了的**说出来**：结果里既没 b64 也没 url 的条目计入 dropped，由调用方决定是否报错，
 *      不静默丢（静默丢 = 用户看到「生成成功但什么都没有」）。
 *
 * 已知边界（如实写，不装全功能）：
 *   · 本批次（A）只实现 OpenAI 兼容的 `/images/generations`（同步请求-响应）：DALL·E 系、
 *     gpt-image-1 及大量中转网关都是这个形状。**异步任务系（DashScope 万相 text2image、
 *     视频的 t2v/i2v）还没做** —— 端点、请求体、轮询状态机都不在这里（见 CODEMAP 的待做条目）。
 *   · `response_format` 故意**不发**：dall-e-2/3 认它，gpt-image-1 会 400（它恒返回 b64）。
 *     两种响应形状都在 translateResult 里认，所以不发也能拿到图。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoGenProtocol = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PROTOCOLS = ['openai']; // 异步任务系落地时在这里加 'dashscope'（见文件头已知边界）

  function normalize(p) {
    const s = String(p || '').toLowerCase().trim();
    return PROTOCOLS.includes(s) ? s : 'openai';
  }

  function normalizeBaseUrl(url) {
    return String(url || '').trim().replace(/\/+$/, '');
  }

  /* —— 端点与鉴权头 ——
     openai：{base}/images/generations + Bearer（base 的归一化由调用方先做一次，这里只拼尾段）。
     与 protocol.endpoint 同一条纪律：台账、调试日志、真 fetch 三方用同一个 url，不许各拼各的。 */
  function endpoint(protocol, baseUrl, apiKey) {
    normalize(protocol); // 当前只有一个方言：认不得也落回它（PROTOCOLS 只有一项时的恒等）
    const base = normalizeBaseUrl(baseUrl);
    return { url: base + '/images/generations', headers: { Authorization: 'Bearer ' + (apiKey || '') } };
  }

  /* —— 请求体 ——
     params: { model, prompt, n, size, quality, style, user }
     只发**有值**的字段：dall-e-3 拒绝 n>1、gpt-image-1 拒绝不认识的字段 ——
     「不发没填的」比「填个默认值」少撞一类 400（默认值交给服务端，那才是它自己的默认）。 */
  function buildBody(protocol, params) {
    normalize(protocol);
    const p = params || {};
    const body = { model: p.model, prompt: String(p.prompt == null ? '' : p.prompt) };
    const n = parseInt(p.n, 10);
    if (Number.isFinite(n) && n > 0) body.n = n;
    if (p.size) body.size = String(p.size);
    if (p.quality) body.quality = String(p.quality);
    if (p.style) body.style = String(p.style);
    if (p.user) body.user = String(p.user);
    return { body, dropped: 0 };
  }

  /* —— 从对话消息里取提示词 ——
     生成的输入不是「一整个会话」，而是**最后一条 user 消息的正文**（用户的意图在那儿）。
     同时回报有没有图片 part：图生图/视频的参考图本批次不支持，交给调用方明说（不静默忽略图）。 */
  function promptOf(messages) {
    const list = Array.isArray(messages) ? messages : [];
    let last = null;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] && list[i].role === 'user') { last = list[i]; break; }
    }
    if (!last) return { text: '', hasImage: false };
    const c = last.content;
    if (typeof c === 'string') return { text: c.trim(), hasImage: false };
    const parts = Array.isArray(c) ? c : [];
    const texts = [];
    let hasImage = false;
    for (const part of parts) {
      if (!part) continue;
      if (part.type === 'text' && typeof part.text === 'string') texts.push(part.text);
      else if (part.type === 'image_url') hasImage = true;
    }
    return { text: texts.join('\n').trim(), hasImage };
  }

  /* —— 结果翻译 ——
     openai：{ data: [ { b64_json } | { url } ], usage? } → { ok, images:[{b64}|{url}], usage, dropped }
     一个能取的都没有时 ok:false + error（**必须说话**：用户点了发送就得知道为什么没图）。 */
  function translateResult(protocol, json) {
    normalize(protocol);
    const j = json && typeof json === 'object' ? json : {};
    const images = [];
    let dropped = 0;
    const data = Array.isArray(j.data) ? j.data : [];
    for (const it of data) {
      if (!it || typeof it !== 'object') { dropped++; continue; }
      const b64 = typeof it.b64_json === 'string' ? it.b64_json : '';
      const url = typeof it.url === 'string' ? it.url : '';
      if (b64) images.push({ b64 });
      else if (url) images.push({ url });
      else dropped++;
    }
    const usage = j.usage && typeof j.usage === 'object' ? j.usage : null;
    if (!images.length) {
      const err = j.error && (j.error.message || j.error.code);
      return {
        ok: false,
        images: [],
        dropped,
        usage,
        error: String(err || '服务端没有返回图片（响应里没有 data[].b64_json / url）'),
      };
    }
    return { ok: true, images, dropped, usage, error: '' };
  }

  return { PROTOCOLS, normalize, normalizeBaseUrl, endpoint, buildBody, promptOf, translateResult };
});
