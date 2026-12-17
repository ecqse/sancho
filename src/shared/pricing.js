// src/shared/pricing.js — 价目表的「键规则」唯一真源（主进程记账 / 渲染层显示共用一份）
//
// 为什么需要它：模型 id 只在**一个 Provider 内**唯一。阿里线与 DeepSeek 线都叫 `deepseek-chat`，
// 但两条线的单价、甚至币种都不同。旧实现用裸 `pricing[model]` 查价 → 两个接口的同名模型
// **共用一份价**：费用算错，而且错得无声无息（总额看着很正常，只有跨接口用同名模型时才露馅）。
// 于是键升级成 `providerId::model`（pk），并保留一条向后兼容的回落链：
//
//     pricing['<pid>::<model>']  →  pricing['<model>']
//
// 老价目表（只有裸模型键）、老消息（没有 providerId 章）都落第二条，行为与升级前**逐分相同**——
// 迁移成本为零，等渲染层把 msg.providerId 盖上（beginStream/finalizeStream）后自动生效。
//
// 一份真源三处用（同 router.js 的 UMD 手法）：
//   · 渲染层  index.html <script src="../shared/pricing.js"> → window.SanchoPricing
//   · 主进程  store.js require('../shared/pricing')（getUsageStats 按 pk 计价）
//   · 单测    test/test-pricing.js（纯 node）
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoPricing = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  const SEP = '::';

  // 拼 pk。providerId / model 缺任一个 → 返回裸模型键：
  // 宁可用老键（老行为），也不造出 'undefined::x' 这种永远查不到的键。
  function pkOf(providerId, model) {
    const p = String(providerId == null ? '' : providerId).trim();
    const m = String(model == null ? '' : model).trim();
    if (!p || !m) return m;
    return p + SEP + m;
  }

  // 键 → { providerId, model }。裸键的 providerId 为空串。
  // 按**第一个**分隔符切：模型 id 里万一带 '::'（自建网关的别名）也不会把 pid 切错。
  function splitKey(key) {
    const k = String(key == null ? '' : key);
    const i = k.indexOf(SEP);
    if (i < 0) return { providerId: '', model: k };
    return { providerId: k.slice(0, i), model: k.slice(i + SEP.length) };
  }

  // 查价键的顺序：带接口的优先，裸模型键兜底。没有 providerId 时只剩裸键（= 升级前行为）。
  function keysFor(model, providerId) {
    const bare = String(model == null ? '' : model);
    const pk = pkOf(providerId, model);
    return pk && pk !== bare ? [pk, bare] : [bare];
  }

  // 查价：命中 → { key, price }；查不到 → null。
  // 返回 key 是**实际命中**的那个键（界面要能显示「这条按哪个键计费」）；查不到不编 0 价，
  // 由调用方决定回落什么（store.getUsageStats 回落零价、菜单回落「无注解」）。
  function resolvePrice(pricing, model, providerId) {
    const table = pricing || {};
    for (const key of keysFor(model, providerId)) {
      const p = table[key];
      if (p && typeof p === 'object') return { key, price: p };
    }
    return null;
  }

  // 优点注解（模型简介）走同一套键：同名模型分接口时，注解也跟着分开
  function noteOf(pricing, model, providerId) {
    const hit = resolvePrice(pricing, model, providerId);
    return (hit && hit.price && hit.price.note) || '';
  }

  // 价目表的「偏好序」：按表里的**键序**列出模型（拆掉 pk、去重、跳空）。
  // 用途是选型的同档决胜——最便宜那一档常常几十个模型同价并列，家族表分不出高下，
  // 于是优先选「用户在价目表里点名过的模型」（那张表就是他愿意花钱用的清单），
  // 表里列了多个就按表中先后（= 设置窗里从上到下的顺序）。见 router.rankPool。
  // 注意：这是「顺序」而不是「价格」——真价格要按 pk 查（resolvePrice），
  // 而偏好序只回答「同档里先考虑谁」，拿错价的垃圾数据也不至于把选型带沟里。
  function prefOrder(table) {
    if (!table || typeof table !== 'object') return []; // 字符串会被 Object.keys 拆成 '0','1'…：宁可不给偏好
    const out = [];
    const seen = new Set();
    for (const key of Object.keys(table)) {
      const model = splitKey(key).model.trim();
      if (!model || seen.has(model)) continue;
      seen.add(model);
      out.push(model);
    }
    return out;
  }

  /* 带日期的快照版本判定（2026-12 计量第三刀，用户「不还是一堆我用都没用过的模型摆着」）：
     官方定价页把每个主力型号的历史快照全列出来（qwen-plus-2025-01-25 / qwen3.6-plus-2026-04-02…），
     「同步官方价」按缺键全补 → 用户表里灌进几十个从没碰过的快照键。
     形状 = 名字以 -YYYY-MM-DD 结尾（阿里云快照命名纪律）。两处共用这一份判定：
     price-sync 同步时默认不补快照键；价目编辑器把没用过的快照键折叠进「其他」。
     注意：**用过的快照键不受影响**（用户真在用某个固定快照，那是他的账，照摆照算）。 */
  const SNAPSHOT_RE = /-\d{4}-\d{2}-\d{2}$/;
  function isSnapshotKey(key) { return SNAPSHOT_RE.test(splitKey(key).model); }

  return { SEP, pkOf, splitKey, keysFor, resolvePrice, noteOf, prefOrder, isSnapshotKey };
});
