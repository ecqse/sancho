// src/shared/provider-names.js — 服务商**显示名**的唯一真源（主进程 / 渲染层 / 单测共用一份）
//
// 为什么需要它（2026-12 用户拍板：「设置那里接口的名称不要给用户自己输了」+「阿里 → 阿里云百炼」）：
//
//   原来「名称」是一个自由文本框 —— 同一条 dashscope 有人写「阿里」、有人写「百炼」、有人写「通义」，
//   同一个服务在模型钮、下拉分组、余额看板、用量台账上长着好几张脸。而模型 id 只在一家之内唯一
//   （deepseek-v3 在 DeepSeek 官方与阿里云百炼都有），**「哪一家」恰恰是靠这个名字区分**的
//   （见 app.js 的 .model-provider 与下拉的 .pick-group）。名字靠手输 = 这个区分靠用户自觉。
//
//   现在名字**由 Base URL 推**，不再由用户输入、也不再作为显示真源落库：
//     · 内置服务商（host 命中 PRESETS）→ 规范名：dashscope.* → 「阿里云百炼」、api.deepseek.com → 「DeepSeek 官方」；
//     · 本机回环（127.0.0.1 / localhost / ::1）→ 「本机」+ 端口（本机:11434 与 本机:8791 是两家）；
//     · 其余（自建网关 / 中转站）→ 域名本身（去掉 www.，带端口）；
//     · 填不出名字（空 / 不是 URL）→ 照实说「未填写 Base URL」/「Base URL 无效」，不编一个好听的名字。
//   改了**怎么算**，不改**存什么**：老库里那个用户自取的 name 字段原样留着（不删用户数据），
//   只是不再有显示消费方 —— 因此这次改名**不需要迁移任何用户数据**。
//
//   唯一需要的例外是**撞名**：同一家配了两个账号、或两个中转站同主机同端口 —— 那时两节标题会一模一样，
//   正是这个模块要消灭的「分不清」。所以同一份清单里第二次出现同一个基础名时追加 `#2`、`#3`（按清单顺序）。
//
// 一份真源三处用（同 pricing.js / protocol.js 的 UMD 手法）：
//   · 渲染层  index.html <script src="../shared/provider-names.js"> → window.SanchoProviderNames
//   · 主进程  ipc.js require('../shared/provider-names')（保存校验的报错里要说人话）
//   · 单测    test/test-provider-names.js（纯 node）
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoProviderNames = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // 内置服务商表：只认 **host**（不认路径）—— 同一家的 /v1、/compatible-mode/v1、/api/paas/v4
  // 都是同一个服务，路径一变就认不出来等于没有表。名字用官方中文全称（「阿里」这种简称不用）。
  const PRESETS = [
    { name: '阿里云百炼', hosts: ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'] },
    { name: 'DeepSeek 官方', hosts: ['api.deepseek.com'] },
    { name: 'OpenAI 官方', hosts: ['api.openai.com'] },
    { name: 'Anthropic 官方', hosts: ['api.anthropic.com'] },
    { name: 'Google Gemini', hosts: ['generativelanguage.googleapis.com'] },
    { name: '智谱 GLM', hosts: ['open.bigmodel.cn'] },
    { name: '月之暗面 Kimi', hosts: ['api.moonshot.cn'] },
    { name: '火山方舟', hosts: ['ark.cn-beijing.volces.com'] },
    { name: '百度千帆', hosts: ['qianfan.baidubce.com'] },
    { name: '硅基流动', hosts: ['api.siliconflow.cn'] },
    { name: 'OpenRouter', hosts: ['openrouter.ai'] },
  ];

  // 回环地址：本机跑的那些（Ollama / LM Studio / 本地网关 / e2e 的 mock）都不是「某个厂商」。
  const LOOPBACK = ['127.0.0.1', 'localhost', '::1', '0.0.0.0'];

  const EMPTY = '未填写 Base URL';
  const INVALID = 'Base URL 无效';

  // Base URL → { host, port }：拿不到就说明为什么拿不到（空 / 不是 URL），
  // 而不是静默返回空串 —— 界面上「没有名字」和「名字是空」看起来一样，成因却完全不同。
  function hostOf(baseUrl) {
    const raw = String(baseUrl == null ? '' : baseUrl).trim();
    if (!raw) return { state: 'empty' };
    let u;
    try { u = new URL(raw); } catch { return { state: 'invalid' }; }
    const host = String(u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return { state: 'invalid' };
    return { state: 'ok', host, port: String(u.port || '') };
  }

  /* 基础名（不管重不重名）：这是「这个名字从哪来」的唯一规则，labelOf 只在其上加重名后缀。 */
  function canonical(p) {
    const h = hostOf(p && p.baseUrl);
    if (h.state === 'empty') return EMPTY;
    if (h.state === 'invalid') return INVALID;
    if (LOOPBACK.indexOf(h.host) >= 0) return '本机' + (h.port ? ':' + h.port : '');
    for (const it of PRESETS) if (it.hosts.indexOf(h.host) >= 0) return it.name;
    // 表外：域名自己就是最诚实的名字（中转站叫什么只有它自己知道，别替它编）
    return h.host.replace(/^www\./, '') + (h.port ? ':' + h.port : '');
  }

  /* 清单内的显示名：基础名 + 撞名后缀。
     `all` 传整份 settings.providers（同一份清单里比才有意义）。
     重名判定用**基础名**（不是最终名）：三家都是 dashscope → 阿里云百炼 / #2 / #3。
     认人用 id（比对象身份稳：设置表单里改 Base URL 时传进来的是个草稿副本，id 还是同一个）。 */
  function labelOf(p, all) {
    const base = canonical(p);
    const list = (Array.isArray(all) ? all : []).filter((x) => x && canonical(x) === base);
    if (list.length < 2) return base;
    const id = p && p.id ? String(p.id) : '';
    let i = list.findIndex((x) => x === p);
    if (i < 0 && id) i = list.findIndex((x) => String(x.id || '') === id);
    if (i <= 0) return base; // 第一项（或认不出自己是第几项）不加后缀：宁可不加，也别乱加
    return base + ' #' + (i + 1);
  }

  /* 清单里每一家都算一遍（id → 显示名）。列表渲染（下拉分组、服务商选单）用它，
     免得每渲染一行都重算一遍全表。认不出 id 的（已删）回落该家自己的基础名。 */
  function labelsOf(all) {
    const out = {};
    const list = Array.isArray(all) ? all : [];
    for (const p of list) {
      if (!p || !p.id) continue;
      out[String(p.id)] = labelOf(p, list);
    }
    return out;
  }

  return { PRESETS, labelOf, labelsOf, canonical, EMPTY, INVALID };
});
