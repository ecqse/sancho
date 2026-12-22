// gen-service.js — 生成类（图片/视频）请求通道（主进程，无 CORS 问题）。
//
// 为什么单独一条通道而不塞进 chat-service：对话主干是「流式 SSE + 工具循环 + 崩溃对账快照」，
// 而生成是「一次请求 → 一批图/一段视频」—— 状态机完全不同（没有增量、没有 tool_calls）。
// 唯一共用的东西只有三样，本文件逐个复用、不另造：出网走 http-fetch（test-http-fetch 的静态
// 护栏钉着「不许裸 fetch」）、图片落盘走 blobs（base64 不进 store.json / 不进 UI 状态）、
// 出网记账走 egress（每一次真发出去都留一行）。
//
// 事件（都带 requestId，与 chat:* 同一命名形状）：
//   gen:done  { images: [{ blobRef, name }], usage, model }
//   gen:error { error, aborted? }
// 取消：gen:stop → abort 活 fetch（与 chat:stop 同一套 AbortController 用法）。
// 崩溃对账：**不做**。生成是秒级~分钟级的同步请求，渲染层刷新时这一轮本就什么都没收到，
// 重发即可（而不是「已生成的内容被丢掉」那一档 —— 那是 chat 侧快照要救的问题）。
const { httpFetch } = require('./http-fetch');
const genLib = require('../shared/gen-protocol'); // 纯函数、无状态（UMD）
const blobs = require('./blobs'); // 图片外置（v3）：结果直接落 blobs，回 blobRef
const egress = require('./egress'); // 出网台账：真发出去的每一次都记一行（只记形状，不记正文）
const streamLog = require('./stream-log'); // 开发期取证：GEN_START / GEN_DONE / GEN_ERR

const controllers = new Map(); // requestId -> { ctrl, timedOut }
const DEFAULT_TIMEOUT_MS = 180000; // 图片生成排队 + 出图，3 分钟是宽松档（对话那套 45s 空闲杀不适用）
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024; // 远端图下载上限：blobs 自己还有 8MB 一道闸

function normalizeBaseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

// 结果里给 url 的那一档（dall-e 系默认）：主进程下载字节，再走 blobs 落盘。
// 不把远端 URL 直接塞进 <img src>：那等于每次显示都重新出网一次、且图不落盘（离线/换网就没了），
// 与 v3「图片外置到本地」的整个方向相反。
async function fetchBytes(url, signal) {
  const r = await httpFetch(url, { method: 'GET', signal });
  if (!r.ok) throw new Error('下载生成的图片失败：HTTP ' + r.status);
  const len = parseInt(r.headers.get('content-length') || '0', 10);
  if (Number.isFinite(len) && len > MAX_DOWNLOAD_BYTES) {
    throw new Error(`生成的图片过大（${(len / 1024 / 1024).toFixed(1)}MB > ${MAX_DOWNLOAD_BYTES / 1024 / 1024}MB）`);
  }
  const ab = await r.arrayBuffer();
  if (ab.byteLength > MAX_DOWNLOAD_BYTES) throw new Error('生成的图片过大（超过下载上限）');
  return Buffer.from(ab);
}

async function startGen(win, params) {
  const p = params || {};
  const requestId = p.requestId || '';
  const model = p.model || '';
  const send = (channel, payload) => {
    if (win && !win.isDestroyed()) win.webContents.send(channel, Object.assign({ requestId }, payload));
  };
  const entry = { ctrl: new AbortController(), timedOut: false };
  controllers.set(requestId, entry);
  streamLog.log('GEN_START', 'rid=' + requestId + ' sid=' + (p.sessionId || '-') + ' model=' + (model || '-') + ' inFlight=' + controllers.size);

  const timeoutMs = Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => { entry.timedOut = true; entry.ctrl.abort(); }, timeoutMs);
  try {
    const protocol = genLib.normalize(p.protocol);
    const ep = genLib.endpoint(protocol, normalizeBaseUrl(p.baseUrl), p.apiKey);

    // 提示词从「最后一条 user 消息」取（渲染层递来的 messages 就是这一轮的上下文）。
    // 带图 → 图生图，本批次不支持：明说并当场停下，绝不把参考图默默丢掉就发出去。
    // 渲染层递来的是「prompt + hasImage」两样（生成的产物不进历史，没必要搬整段对话）；
    // messages 那一档留作纯函数入口 —— promptOf 的口径与渲染层 firstText 对齐（最后一条 user 正文）。
    const src = p.messages ? genLib.promptOf(p.messages) : { text: '', hasImage: false };
    const prompt = String(p.prompt != null && p.prompt !== '' ? p.prompt : src.text).trim();
    if (!prompt) {
      send('gen:error', { error: '这一条没有文字提示词 —— 生成模型需要一句话描述要生成什么。' });
      return;
    }
    if (src.hasImage || p.hasImage === true) {
      send('gen:error', { error: '这一版还不支持图生图/图生视频（带参考图的生成）—— 把图去掉再发，或先让对话模型把图描述成文字。' });
      return;
    }

    const built = genLib.buildBody(protocol, { model, prompt, n: p.n, size: p.size });
    const payload = JSON.stringify(built.body);
    egress.safeNote(() => ({
      kind: 'gen',
      requestId,
      sessionId: p.sessionId,
      providerId: p.providerId,
      url: ep.url,
      model,
      body: payload,
    }));

    const res = await httpFetch(ep.url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, ep.headers),
      body: payload,
      signal: entry.ctrl.signal,
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.text()).slice(0, 500); } catch { /* 读不到正文：只报状态码 */ }
      send('gen:error', { error: `生成请求被拒绝：HTTP ${res.status}${detail ? ' · ' + detail : ''}` });
      return;
    }

    let json = null;
    try { json = await res.json(); } catch {
      send('gen:error', { error: '服务端返回的不是 JSON —— 这个接口可能不支持 /images/generations。' });
      return;
    }
    const tr = genLib.translateResult(protocol, json);
    if (!tr.ok) {
      send('gen:error', { error: tr.error, dropped: tr.dropped });
      return;
    }

    const images = [];
    const failures = [];
    for (const it of tr.images) {
      try {
        let buf = null;
        if (it.b64) buf = Buffer.from(it.b64, 'base64');
        else if (it.url) {
          egress.safeNote(() => ({ kind: 'gen-fetch', requestId, sessionId: p.sessionId, providerId: p.providerId, url: it.url, model }));
          buf = await fetchBytes(it.url, entry.ctrl.signal);
        }
        if (!buf || !buf.length) { failures.push('服务端返回了空图片数据'); continue; }
        const put = blobs.putBuffer(buf, 'png');
        if (!put.ok) { failures.push(put.error || '图片落盘失败'); continue; }
        images.push({ blobRef: put.ref, name: '生成图片' });
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        failures.push(String((e && e.message) || e));
      }
    }
    if (!images.length) {
      send('gen:error', { error: failures.length ? failures.join('；') : '生成成功但没有可用的图片' });
      return;
    }
    streamLog.log('GEN_DONE', 'rid=' + requestId + ' images=' + images.length + ' fail=' + failures.length);
    // partial：部分图落盘失败时如实回报（几张成了、几张没成），不假装全成
    send('gen:done', {
      images,
      partial: failures.length ? failures : null,
      usage: tr.usage,
      model: (json && typeof json.model === 'string' && json.model) || model,
    });
  } catch (e) {
    const aborted = !!(e && e.name === 'AbortError');
    const msg = entry.timedOut
      ? `生成超时（${Math.round(timeoutMs / 1000)}s 没有结果）—— 图片生成有时要排队，可以重试一次`
      : aborted
        ? '已手动停止'
        : String((e && e.message) || e);
    streamLog.log('GEN_ERR', 'rid=' + requestId + ' aborted=' + aborted + ' err=' + msg);
    send('gen:error', { error: msg, aborted: aborted || entry.timedOut });
  } finally {
    clearTimeout(timer);
    controllers.delete(requestId);
  }
}

function stopGen(requestId) {
  const entry = controllers.get(requestId);
  streamLog.log('GEN_STOP', 'rid=' + requestId + ' hasCtrl=' + !!entry);
  if (entry) entry.ctrl.abort();
}

// 退出/重装/换账号时统一收尾（与 chat-service.abortAll 同一条纪律：不许留下活请求）
function abortAll() {
  for (const entry of controllers.values()) entry.ctrl.abort();
  controllers.clear();
}

function inFlight() { return controllers.size; }

module.exports = { startGen, stopGen, abortAll, inFlight };
