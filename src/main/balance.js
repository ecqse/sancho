// balance.js — 余额查询：
// 1) 阿里云/百炼（千问）：BSS OpenAPI QueryAccountBalance（RPC v1 签名，无第三方依赖）
//    注意：百炼的 sk- API Key 查不了余额；余额走账户级 AccessKey（需 BSS 读权限）
// 2) DeepSeek：官方 GET {origin}/user/balance（Bearer API Key 即可，无需 AccessKey）
const crypto = require('crypto');
const { httpFetch } = require('./http-fetch'); // 出网唯一入口（2026-12）：Electron 里走系统代理，纯 node 回落全局 fetch
const egress = require('./egress'); // 出网台账（批次 31 收尾）：余额查询也是出网请求 —— 而且它是**第三个主机**
//   （business.aliyuncs.com / 各家的 origin），用户问「这应用到底往谁那儿发过东西」时最猜不到的那个。

const ENDPOINT = 'https://business.aliyuncs.com/';

async function queryDeepSeek(baseUrl, apiKey, meta) {
  if (!apiKey) return { ok: false, needAk: false, error: '查询 DeepSeek 余额需要 API Key，请在设置中填写' };
  let origin;
  try { origin = new URL(baseUrl).origin; } catch { return { ok: false, error: 'Base URL 无效' }; }
  const url = origin + '/user/balance';
  egress.safeNote(() => ({ kind: 'balance', providerId: meta && meta.providerId, url }));
  try {
    const res = await httpFetch(url, {
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json' },
    });
    let j = null;
    try { j = await res.json(); } catch {}
    if (!res.ok) return { ok: false, error: (j && (j.error && j.error.message || j.message)) || `HTTP ${res.status}` };
    const info = j && Array.isArray(j.balance_infos) && j.balance_infos[0];
    if (!info) {
      return { ok: false, error: j && j.is_available === false ? '账户余额不可用' : '响应中没有余额数据' };
    }
    return {
      ok: true,
      available: info.total_balance,
      currency: info.currency || 'CNY',
      cash: info.topped_up_balance != null ? info.topped_up_balance : '-',
    };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

function enc(s) {
  return encodeURIComponent(String(s)).replace(/\+/g, '%20').replace(/\*/g, '%2A').replace(/%7E/g, '~');
}

async function queryBalance(akId, akSecret, meta) {
  if (!akId || !akSecret) {
    return { ok: false, needAk: true, error: '查余额需要阿里云 AccessKey（与百炼 API Key 不同），请在设置中填写' };
  }
  const params = {
    Action: 'QueryAccountBalance',
    Version: '2017-12-14',
    Format: 'JSON',
    AccessKeyId: akId,
    SignatureMethod: 'HMAC-SHA1',
    SignatureVersion: '1.0',
    SignatureNonce: crypto.randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  };
  const canon = Object.keys(params)
    .sort()
    .map((k) => `${enc(k)}=${enc(params[k])}`)
    .join('&');
  const stringToSign = `GET&${enc('/')}&${enc(canon)}`;
  const sig = crypto.createHmac('sha1', akSecret + '&').update(stringToSign).digest('base64');
  const url = `${ENDPOINT}?Signature=${enc(sig)}&${canon}`;
  /* 台账只留 host（egress.hostOf 把 path/query 全丢掉）—— 这一条的 query 里就躺着签名与 AccessKeyId，
     照抄进台账等于把「用来反泄漏的东西」变成泄漏源。这条纪律在 egress.js 里已经写死并点了名。 */
  egress.safeNote(() => ({ kind: 'balance', providerId: meta && meta.providerId, url }));
  try {
    const res = await httpFetch(url);
    const j = await res.json();
    if (j && j.Success && j.Data) {
      return { ok: true, available: j.Data.AvailableAmount, currency: j.Data.Currency, cash: j.Data.CashAmount };
    }
    return { ok: false, error: (j && (j.Message || j.Code)) || `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

module.exports = { queryBalance, queryDeepSeek };
