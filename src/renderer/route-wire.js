/* route-wire.js — 「本轮真会发出去的那份消息」：路由估算链（不碰 DOM / state，可单测）
 *
 * 为什么抽出来（2026-11-21，拆 app.js 的第四刀）：
 *   这条链的全部价值押在一个不变量上：**估算用的那份消息 = 真发出去的那份**。
 *   beginStream 组请求体、routeEstTokens 估预算，两处必须同源 —— 口径差一条消息，
 *   路由器的窗口判断与截断就会对同一轮给出两种答案（P0.5-3 的根因就是这种「两把尺」）。
 *   散在 app.js 里时，这个不变量只能靠「vm 装载整个 app.js」的测试间接钉住；
 *   收进一个模块后 node 直接 require 真身，链上每一环都能单独对账。
 *
 * 成员（一条链，从原料到两个数）：
 *   · textOfContent      —— 结构化内容里的文本部分（图片交给 estimateTokens 的 image_url 分支）。
 *                           助手消息理论上永远是字符串，但这条函数挂在**发送链路**上：内容若是数组，
 *                           旧写法 (m.content || '').trim() 会直接抛 —— 宁可不抛。
 *   · wireHistoryOf      —— 历史 → 请求形态：滤掉「空助手回合」（无内容无 tool_calls，会让模型
 *                           困惑复述、也白占预算），只留请求真正用到的四个字段。
 *   · routeMessagesOf    —— 历史 + 本轮新内容（本轮由调用方单独传，历史里没有它）。
 *   · routeMessagesFor   —— 续写（继续生成）时模型看到的是「它自己已经写出的那半截」：beginStream
 *                           把 prefix 当 assistant 消息接在历史后面，所以它**必须**算进估算 ——
 *                           漏了它，续写那一轮会被系统性低估一屏回答的量级（P0.5-6 ①）。
 *   · routeEstTokens     —— 本轮上下文估算（**下限**）：与 truncateHistory 共用同一个估算器、
 *                           同一份轮次裁剪、同一份固定开销。为什么不估全量：截断是**确定会发生的**，
 *                           拿全量去判「窗口装不装得下」等于把注定被裁掉的轮也算进门槛 ——
 *                           长对话里几乎每个候选都被判死，⚡ 开着也一动不动（P0.5-3 修的就是这一处）。
 *   · routeEstTokensFull —— 未裁剪的全量估算：**不参与任何判定**，只随取证落盘
 *                           （routeRecord.inputs.estTokensFull）。两个值的差 = 砍掉的量。
 *
 * 两个估算函数要读渲染层的固定开销（tools schema / systemPrompt），经 configure 回调喂进来
 * （同 ContextGuard 先例：真源仍在 app.js 的 estimateCtxTokens / trimmedMessagesOf，不造第二把尺）。
 * 未 configure 时抛错而不是静默给 0 —— 静默的 0 会让「窗口装得下」的判定悄悄失真（陷阱 53）。
 *
 * 加载方式：index.html 里 <script src="route-wire.js"> 在 app.js **之前**（同前三刀）；
 * node 侧 require 得到同一个 factory 产物。app.js 顶部 Object.assign(globalThis) 别名
 * （vm 沙箱测试靠 ctx[fn] 取函数 —— 陷阱 93）+ configure 接线。
 * 兜底测试：test-autoroute-glue（routeMessagesFor / routeEstTokens / routeOpts 链路）、
 * test-context-guard 组 9（选型估算 = 截断后真发出去的那份，窗口无关性）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.RouteWire = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  let estimate = null;   // (messages) => tokens，= app.js 的 estimateCtxTokens（含固定开销与校准）
  let trimmed = null;    // (messages) => { kept, … }，= ContextGuard.trimmedMessagesOf
  let messagesFor = routeMessagesFor; // 组消息的出口（可经 configure 换；默认就是本模块的实现）

  function configure(deps) {
    estimate = deps && deps.estimateCtxTokens;
    trimmed = deps && deps.trimmedMessagesOf;
    // 组消息出口默认用本模块实现；app.js 接线时传 globalThis 别名那一层 ——
    // vm 沙箱测试靠「routeMessagesFor = spy」换全局绑定来钉住 prefix 的传递
    // （test-autoroute-glue 组 2b），经别名层走才看得见那层 spy。浏览器里没人改它，行为不变。
    messagesFor = (deps && deps.routeMessagesFor) || routeMessagesFor;
  }

  function needDeps(fn) {
    if (typeof estimate !== 'function' || typeof trimmed !== 'function') {
      throw new Error('RouteWire.' + fn + ' 未接线：app.js 应在加载后 configure({ estimateCtxTokens, trimmedMessagesOf })');
    }
  }

  // 结构化内容里的文本部分（图片不在这儿算，交给 estimateTokens 的 image_url 分支）。
  // 助手消息理论上永远是字符串，但这条函数现在挂在**发送链路**上：内容若是数组，
  // 旧写法 (m.content || '').trim() 会直接抛 —— 宁可不抛。
  function textOfContent(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.filter((p) => p && p.type === 'text' && p.text).map((p) => p.text).join('\n');
    return '';
  }

  // 历史 → 请求形态：滤掉「空助手回合」（无内容无 tool_calls，会让模型困惑复述、也白占预算），
  // 只留下请求真正用到的四个字段。
  // **两处必须同源**（beginStream 组请求体、routeEstTokens 估预算）：口径差一条消息，
  // 路由器的窗口判断与截断就会对同一轮给出两种答案 —— P0.5-3 的根因就是这种「两把尺」。
  function wireHistoryOf(messages) {
    return (messages || [])
      .filter((m) => !(m.role === 'assistant' && !m.tool_calls && !textOfContent(m.content).trim()))
      .map((m) => ({ role: m.role, content: m.content, tool_calls: m.tool_calls, tool_results: m.tool_results }));
  }

  // 「本轮真会发出去的那份消息」：历史 + 本轮新内容（本轮由调用方单独传，历史里没有它）
  function routeMessagesOf(history, userContent) {
    const msgs = wireHistoryOf(history);
    msgs.push({ role: 'user', content: userContent });
    return msgs;
  }

  // 续写（继续生成）时模型看到的是「它自己已经写出的那半截」：beginStream 把 prefix 当 assistant 消息
  // 接在历史后面，所以它**必须**算进估算 —— 漏了它，续写那一轮会被系统性低估（一屏回答的量级），
  // 于是「窗口装不装得下」与真发出去的那份又对不上（P0.5-6 ①）。
  function routeMessagesFor(history, userContent, prefix) {
    const msgs = routeMessagesOf(history, userContent);
    if (prefix) msgs.push({ role: 'assistant', content: prefix });
    return msgs;
  }

  // 本轮上下文估算（**下限**）：口径 = 本地精简后真会发出去的那份历史 ——
  // 与 truncateHistory 共用同一个估算器（estimateCtxTokens）、同一份轮次裁剪（trimmedMessagesOf）、
  // 同一份固定开销：历史（去掉空回合）+ 本轮 → 裁到「首轮 + 最近 MIN_KEEP_ROUNDS 轮」→ 估。
  // 为什么不估全量：截断是**确定会发生的**（超预算就裁），拿全量去判「窗口装不装得下」等于把
  // 注定被裁掉的那些轮也算进门槛 —— 长对话里几乎每个候选都被这一条判死，路由器只能回一句
  // 「没有装得下本轮上下文的候选模型」，⚡ 开着也一动不动（P0.5-3 修的就是这一处）。
  // 它是**下限**：赢家窗口够大时不会截断，真发出去的是全量（那个值见 routeEstTokensFull）。
  // 续写的那半截（prefix）由 routeMessagesFor 接在**本轮**之后：它是这一轮的一部分，不是历史。
  // （首个 user 之前的「孤儿」消息在精简口径里不计：那正是截断会丢掉的部分。）
  function routeEstTokens(history, userContent, prefix) {
    needDeps('routeEstTokens');
    return estimate(trimmed(messagesFor(history, userContent, prefix)).kept);
  }

  // 未裁剪的全量估算：**不参与任何判定**，只随取证落盘（routeRecord.inputs.estTokensFull）——
  // 少了它，「这一轮本来有多大、会被本地砍掉多少」在日志里就查无此事。两个值的差 = 砍掉的量。
  function routeEstTokensFull(history, userContent, prefix) {
    needDeps('routeEstTokensFull');
    return estimate(messagesFor(history, userContent, prefix));
  }

  return { configure, textOfContent, wireHistoryOf, routeMessagesOf, routeMessagesFor, routeEstTokens, routeEstTokensFull };
});
