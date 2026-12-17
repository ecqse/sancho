// price-sync.js — 「同步官方价」的主进程半边（2026-12「每次新出的模型都要手动改真的麻烦」）
//
// 分工：解析在 shared/aliyun-pricing.js（纯函数，单测喂 HTML 夹具）；本模块只管
// **拉页面**（http-fetch 唯一出网口 + egress 台账）与**合并落盘**（store.setSettings）。
//
// 三条纪律：
//   ① **只补缺键**：用户表里已有的键（改过价的、自定义的）一分不动 —— 与 store.fillBuiltinPricing
//      同一条语义。同步是「补账」不是「对账」：官方价与用户价不一致时**不覆盖也不报警**，
//      用户改过的价就是用户的账（他可能在用中转价/折扣价）。
//   ② **失败要说话**：网络错/超时/页面改版（解析出 0 个模型）都返回 { ok:false, error }，
//      绝不静默返回成功 —— 「同步成功但一个价都没补」和「同步失败」必须分得开。
//   ③ **出网留痕**：egress.safeNote(kind:'price-sync')，与 balance 同款 —— 这是应用里
//      又一个「用户猜不到的出网主机」（help.aliyun.com），台账必须能回答。
//
// 超时 20s：定价页 ~1.7MB，慢网也得给够；但绝不无限等（按钮会一直转圈）。
const { httpFetch } = require('./http-fetch');
const egress = require('./egress');
const { PAGE_URL, parseAliyunPricing } = require('../shared/aliyun-pricing');
const { isSnapshotKey } = require('../shared/pricing');

const TIMEOUT_MS = 20000;
const MAX_BYTES = 8 * 1024 * 1024; // 页面 ~1.7MB；8MB 封顶防异常响应把内存吃穿

// 拉页面 + 解析。单独导出便于单测桩 fetch；不碰 store。
async function fetchOfficialPricing(fetchImpl) {
  const doFetch = fetchImpl || httpFetch;
  egress.safeNote(() => ({ kind: 'price-sync', url: PAGE_URL }));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let html;
  try {
    const res = await doFetch(PAGE_URL, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', Accept: 'text/html' },
    });
    if (!res.ok) return { ok: false, error: '官方定价页返回 HTTP ' + res.status };
    html = await res.text();
  } catch (e) {
    const msg = e && e.name === 'AbortError' ? '拉取官方定价页超时（20 秒）' : ('拉取官方定价页失败：' + ((e && e.message) || e));
    return { ok: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
  if (html.length > MAX_BYTES) return { ok: false, error: '官方定价页响应异常（超过 8MB），已放弃解析' };
  const prices = parseAliyunPricing(html);
  const count = Object.keys(prices).length;
  if (!count) return { ok: false, error: '定价页解析出 0 个模型 —— 页面结构可能已改版，未改动你的价目表' };
  return { ok: true, prices, count };
}

// 合并进用户价目表并落盘。store 依赖注入（单测喂假 store；真调用方 ipc.js 传真 store）。
// 返回 { ok, added:[键], skipped, total }：added 为空也是 ok:true（「官方价都已在表里」是正常结果）。
async function syncPricing(store, fetchImpl) {
  const got = await fetchOfficialPricing(fetchImpl);
  if (!got.ok) return got;
  const settings = store.get().settings || {};
  const table = settings.pricing && typeof settings.pricing === 'object' ? settings.pricing : {};
  const merged = { ...table };
  const added = [];
  let skippedSnapshots = 0;
  for (const key of Object.keys(got.prices)) {
    if (Object.prototype.hasOwnProperty.call(merged, key)) continue; // 只补缺键（纪律①）
    /* 纪律④（2026-12 计量第三刀，用户「不还是一堆我用都没用过的模型摆着」）：
       带日期的快照版本默认**不补** —— 官方页把每个主力型号的历史快照全列出来，
       全补 = 往用户表里灌几十个他从没碰过的键。真在用某个快照的用户会自己加键
       （或先用起来：账本记了 tokens，编辑器把用过的快照照摆）。 */
    if (isSnapshotKey(key)) { skippedSnapshots++; continue; }
    merged[key] = got.prices[key];
    added.push(key);
  }
  if (added.length) store.setSettings({ pricing: merged });
  return { ok: true, added, skipped: got.count - added.length - skippedSnapshots, skippedSnapshots, total: got.count };
}

module.exports = { fetchOfficialPricing, syncPricing, PAGE_URL, TIMEOUT_MS };
