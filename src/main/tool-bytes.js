// tool-bytes.js — 工具字节账本（2026-12 token 降本批次，只记数不记内容）
//
// 为什么需要：usage 面板回答「花了多少钱」，但回答不了「哪次工具调用最肥」——
// 输入侧的大头是工具结果进上下文后每轮重付，归因只能靠这个字节账。
// 口径：**真发给模型的那份**（executeTool 包装层返回值，spill 外置后按预览计，
// 不是外置前的全文 —— 全文没进上下文，记它会把账算虚）。
// 落点：streams.log 的 TOOLBYTES 行（rid / name / bytes / batch=本批累计），
// 与 TOOLMASK 同一本取证日志；stream-log 自己管开关（打包版/纯 node 静默 no-op）。
// 纪律：只记字节数与工具名，**绝不记内容**；绝不抛错（记账不能把工具执行带走）；
// 模块级状态只有 rid→累计 的 Map，流收尾必须 forget 防泄漏。
// 顶层 require 安全：stream-log 无 IO 副作用（只算路径），不破坏 tools.js 的 loadFresh 前提。
const streamLog = require('./stream-log');

const batch = new Map(); // rid → 本批（一次 chat:tool-respond）累计字节

function note(rid, name, bytes) {
  try {
    const key = String(rid || '-');
    const n = Number(bytes) || 0;
    const total = (batch.get(key) || 0) + n;
    batch.set(key, total);
    streamLog.log('TOOLBYTES', 'rid=' + key + ' name=' + String(name || '?') + ' bytes=' + n + ' batch=' + total);
  } catch {} // 取证代码自己崩掉比没有更糟
}

function forget(rid) {
  try { batch.delete(String(rid || '-')); } catch {}
}

module.exports = { note, forget };
