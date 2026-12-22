/* protocol.js — 多协议适配层（2026-12 改善批次·协议刀）：OpenAI 兼容 / Anthropic / Gemini
 *
 * 为什么需要：chat-service 只会说 OpenAI 方言（/chat/completions + Bearer + choices.delta）。
 *   Claude / Gemini 官方 API 不是这个形状，用户此前只能走中转网关。本模块把「方言差异」
 *   收成纯函数：**请求翻译出去、事件翻译回来**，chat-service 的主干（重试/中止/空闲计时/
 *   工具循环/台账）一个字不动 —— 它只认翻译后的统一形状。
 *
 * 统一形状（= OpenAI 形状，刻意选它当内部标准）：
 *   · 请求入参：{ model, messages(OpenAI wire), tools(OpenAI schema), temperature, stream, ... }
 *   · 流事件归一成 OpenAI chunk：{ choices:[{ delta:{content|reasoning_content|tool_calls}, finish_reason }], usage?, model? }
 *   · 非流式响应归一成 OpenAI 响应：{ choices:[{ message:{content, tool_calls?}, finish_reason }], usage }
 *   于是渲染层 / toWireMessages / hydrate / 记账 / 测试全部零改动。
 *
 * 三条纪律：
 *   ① 纯函数、无 IO、无状态（UMD：主进程 require / 纯 node 单测共用一份；渲染层暂不用）。
 *   ② openai 协议 = **恒等变换**（逐字节不动）—— 老用户升级后行为与从前完全相同，
 *      这是「默认零行为变化」的自证路径（test-protocol 组 1 钉住）。
 *   ③ 翻译不了的**说出来**，不静默丢：图片 part 在 anthropic 支持、gemini 支持；
 *      未知 part 类型丢弃并计数（返回 dropped 计数供调用方记诊断）。
 *
 * 已知边界（如实写，不装全功能）：
 *   · Anthropic：system 消息提出来放顶层 system 字段；tool 结果翻成 user 消息里的 tool_result block；
 *     assistant 的 tool_calls 翻成 tool_use block。思考（extended thinking）需要显式开 budget，
 *     本版不开 —— reasoning_content 只在服务端主动给时透传。
 *   · Gemini：system 消息 → systemInstruction；tool 结果 → functionResponse part；
 *     assistant tool_calls → functionCall part。role 映射 assistant→model。
 *   · 两家的流式都是 SSE，但事件形状不同：anthropic 是 event: 行 + data: JSON（content_block_delta /
 *     message_delta / message_stop）；gemini 是 data: JSON 数组分片（candidates[].content.parts）。
 *     本模块只翻译 **data 载荷**（SSE 断行/心跳/空闲计时仍归 chat-service 管）。
 *   · usage：anthropic 的 input_tokens/output_tokens、gemini 的 usageMetadata 归一成
 *     prompt_tokens/completion_tokens/total_tokens（记账口径不变）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoProtocol = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PROTOCOLS = ['openai', 'anthropic', 'gemini'];

  // 认不得的一律回落 openai（回落方向 = 老行为，绝不因为一个脏字段把请求发去错误的端点）
  function normalize(p) {
    const s = String(p || '').toLowerCase().trim();
    return PROTOCOLS.includes(s) ? s : 'openai';
  }

  // —— 端点与鉴权头 ——
  // openai：{base}/chat/completions + Bearer（base 已被 normalizeBaseUrl 处理过，这里只拼尾段）
  // anthropic：{base}/v1/messages + x-api-key + anthropic-version（base 填 https://api.anthropic.com）
  // gemini：{base}/v1beta/models/{model}:streamGenerateContent?alt=sse&key=KEY（流式）
  //         / :generateContent?key=KEY（非流式）。key 走 query 是官方支持的方式之一；
  //         ⚠ 台账纪律：egress 只记 host 不记 query —— key 不会进台账（egress.js 已写死）。
  //         同时也给 x-goog-api-key 头（官方推荐，代理剥 query 时仍能用）。
  function endpoint(protocol, baseUrl, model, stream, apiKey) {
    const p = normalize(protocol);
    const base = String(baseUrl || '').replace(/\/+$/, '');
    if (p === 'anthropic') {
      // 用户可能填了带 /v1 的 base，也可能没带 —— 两种都认，绝不拼出 /v1/v1
      const hasV1 = /\/v1$/.test(base);
      return { url: base + (hasV1 ? '' : '/v1') + '/messages', headers: { 'x-api-key': apiKey || '', 'anthropic-version': '2023-06-01' } };
    }
    if (p === 'gemini') {
      const hasVer = /\/v1beta$|\/v1$/.test(base);
      const root = hasVer ? base : base + '/v1beta';
      const method = stream ? 'streamGenerateContent?alt=sse&' : 'generateContent?';
      return { url: root + '/models/' + encodeURIComponent(model) + ':' + method + 'key=' + encodeURIComponent(apiKey || ''), headers: { 'x-goog-api-key': apiKey || '' } };
    }
    return { url: base + '/chat/completions', headers: { Authorization: 'Bearer ' + (apiKey || '') } };
  }

  // —— 请求体翻译（OpenAI wire → 各家方言）——
  // 返回 { body, dropped }：dropped = 翻译不了被丢弃的 part 数（调用方记诊断，不静默）
  function buildBody(protocol, params) {
    const p = normalize(protocol);
    if (p === 'openai') return { body: params, dropped: 0 }; // 恒等：逐字节不动
    if (p === 'anthropic') return buildAnthropic(params);
    return buildGemini(params);
  }

  // OpenAI content（string | parts[]）→ anthropic blocks[]
  function anthropicBlocks(content, state) {
    if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
    const out = [];
    for (const part of (Array.isArray(content) ? content : [])) {
      if (!part) continue;
      if (part.type === 'text' && part.text) out.push({ type: 'text', text: part.text });
      else if (part.type === 'image_url' && part.image_url && part.image_url.url) {
        const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(part.image_url.url);
        if (m) out.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
        else state.dropped++; // http(s) 图片 anthropic 也支持 url source，但本客户端图片一律 dataUrl（外置 hydrate 后），非 dataUrl 视为脏数据
      } else state.dropped++;
    }
    return out;
  }

  function buildAnthropic(params) {
    const state = { dropped: 0 };
    const system = [];
    const messages = [];
    for (const m of (Array.isArray(params.messages) ? params.messages : [])) {
      if (!m || !m.role) continue;
      if (m.role === 'system') {
        const t = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '');
        if (t) system.push(t);
        continue;
      }
      if (m.role === 'tool') {
        // tool 结果 → user 消息里的 tool_result block；相邻多条合并进同一条 user（anthropic 要求交替）
        const block = { type: 'tool_result', tool_use_id: m.tool_call_id, content: String(m.content || '') };
        const last = messages[messages.length - 1];
        if (last && last.role === 'user' && Array.isArray(last.content) && last.content.every((b) => b.type === 'tool_result')) last.content.push(block);
        else messages.push({ role: 'user', content: [block] });
        continue;
      }
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
        const blocks = [];
        const text = typeof m.content === 'string' ? m.content : '';
        if (text) blocks.push({ type: 'text', text });
        for (const tc of m.tool_calls) {
          let input = {};
          try { input = JSON.parse(tc.function && tc.function.arguments || '{}'); } catch { state.dropped++; }
          blocks.push({ type: 'tool_use', id: tc.id, name: tc.function && tc.function.name, input });
        }
        messages.push({ role: 'assistant', content: blocks });
        continue;
      }
      const blocks = anthropicBlocks(m.content, state);
      if (blocks.length) messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: blocks });
    }
    const body = {
      model: params.model,
      messages,
      max_tokens: Number(params.maxTokens) > 0 ? Number(params.maxTokens) : 8192, // anthropic 必填；给一个不憋死长回答的默认
      stream: !!params.stream,
    };
    if (system.length) body.system = system.join('\n\n');
    if (typeof params.temperature === 'number' && !Number.isNaN(params.temperature)) body.temperature = params.temperature;
    if (Array.isArray(params.tools) && params.tools.length) {
      body.tools = params.tools.map((t) => ({
        name: t.function && t.function.name,
        description: (t.function && t.function.description) || '',
        input_schema: (t.function && t.function.parameters) || { type: 'object', properties: {} },
      }));
    }
    return { body, dropped: state.dropped };
  }

  // OpenAI content → gemini parts[]
  function geminiParts(content, state) {
    if (typeof content === 'string') return content ? [{ text: content }] : [];
    const out = [];
    for (const part of (Array.isArray(content) ? content : [])) {
      if (!part) continue;
      if (part.type === 'text' && part.text) out.push({ text: part.text });
      else if (part.type === 'image_url' && part.image_url && part.image_url.url) {
        const m = /^data:(image\/(?:png|jpeg|gif|webp));base64,(.+)$/.exec(part.image_url.url);
        if (m) out.push({ inlineData: { mimeType: m[1], data: m[2] } });
        else state.dropped++;
      } else state.dropped++;
    }
    return out;
  }

  function buildGemini(params) {
    const state = { dropped: 0 };
    const sysTexts = [];
    const contents = [];
    /* tool_call_id → 函数名。Gemini 的 functionResponse.name 必须是**函数名**（它靠 name 把响应
       配回上一轮 model 的 functionCall），而我们手里的 wire 是 OpenAI 形状 —— 那上面只有
       tool_call_id（来自哪家就长哪家的样子：call_xxx / toolu_xxx / gemini-…）。填 id 上去 =
       name 与 functionCall 对不上：轻则模型看不见工具结果，重则整条 400。
       ⚠ 这是「跨协议续聊」（A 家出的工具历史发给 Gemini 续写）唯一需要照看的地方：在 OpenAI
       协议里 id 就是配平钥匙，搬到 Gemini 必须换成名字。边扫边记，取最近一次声明的同名调用。 */
    const callName = {};
    for (const m of (Array.isArray(params.messages) ? params.messages : [])) {
      if (!m || !m.role) continue;
      if (m.role === 'system') {
        const t = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n') : '');
        if (t) sysTexts.push(t);
        continue;
      }
      if (m.role === 'tool') {
        // functionResponse 的 response 必须是对象：工具结果是纯文本 → 包成 { result: "..." }
        // name 查不到（孤儿 tool 消息，上游已配平过一轮）时退回 id：保持旧行为，不静默丢结果
        const part = { functionResponse: { name: callName[m.tool_call_id] || m.tool_call_id || 'tool', response: { result: String(m.content || '') } } };
        const last = contents[contents.length - 1];
        if (last && last.role === 'user' && last.parts.every((x) => x.functionResponse)) last.parts.push(part);
        else contents.push({ role: 'user', parts: [part] });
        continue;
      }
      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
        const parts = [];
        const text = typeof m.content === 'string' ? m.content : '';
        if (text) parts.push({ text });
        for (const tc of m.tool_calls) {
          let args = {};
          try { args = JSON.parse(tc.function && tc.function.arguments || '{}'); } catch { state.dropped++; }
          const nm = tc.function && tc.function.name;
          if (tc.id && nm) callName[tc.id] = nm; // 记下 id→名，下面 tool 消息的 functionResponse.name 要用
          parts.push({ functionCall: { name: nm, args } });
        }
        contents.push({ role: 'model', parts });
        continue;
      }
      const parts = geminiParts(m.content, state);
      if (parts.length) contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
    }
    const body = { contents };
    if (sysTexts.length) body.systemInstruction = { parts: [{ text: sysTexts.join('\n\n') }] };
    const gen = {};
    if (typeof params.temperature === 'number' && !Number.isNaN(params.temperature)) gen.temperature = params.temperature;
    if (Number(params.maxTokens) > 0) gen.maxOutputTokens = Number(params.maxTokens);
    if (Object.keys(gen).length) body.generationConfig = gen;
    if (Array.isArray(params.tools) && params.tools.length) {
      body.tools = [{ functionDeclarations: params.tools.map((t) => ({
        name: t.function && t.function.name,
        description: (t.function && t.function.description) || '',
        parameters: (t.function && t.function.parameters) || { type: 'object', properties: {} },
      })) }];
    }
    return { body, dropped: state.dropped };
  }

  // —— 流事件翻译（各家 data 载荷 → OpenAI chunk 形状）——
  // 返回 null = 这个事件不产出任何统一 chunk（心跳/元数据），调用方跳过。
  // anthropic 需要跨事件状态（tool_use block 的 index/id 累积）——用调用方持有的 state 对象，
  // 本模块自身仍无模块级状态（每个请求一份 state，随请求生灭）。
  /* Gemini 没有 tool_call id，必须自己合成一个 —— 而合成出来的 id 就是**工具配平的钥匙**：
     下游按 id 把 tool 结果配回调用，渲染层还按 id 去重累积（P1-5 累积化之后同一个 assistant
     消息会攒下好几轮的调用）。所以它在整个会话里必须唯一：
       · 同一请求内靠 index 递增（geminiToolSeq）；
       · **跨请求**靠下面这个只增不减的种子 —— 少了它，每个工具轮都从 index 0 重新开始
         （resumeChat 每轮重新 startChat ⇒ 每轮一份新 state），第二轮起 id 与第一轮撞车，
         渲染层按 id 去重就把新调用当重复丢掉：历史少一条调用、结果却还在，界面与审计都对不上。
     这是本模块唯一的模块级变量（一个计数，不带任何跨请求数据）；其余状态仍随请求生灭。 */
  let geminiReqSeed = 0;
  function geminiId(seed, idx, name) { return 'gemini-' + seed + '-' + idx + '-' + (name || 'fn'); }

  function newStreamState(protocol) {
    return { protocol: normalize(protocol), toolIndex: -1, anthropicBlocks: {}, geminiToolSeq: 0, geminiSeed: ++geminiReqSeed, promptTokens: 0 };
  }

  function translateStreamEvent(protocol, data, state) {
    const p = normalize(protocol);
    if (p === 'openai') return data; // 恒等
    let j;
    try { j = typeof data === 'string' ? JSON.parse(data) : data; } catch { return null; }
    if (!j || typeof j !== 'object') return null;
    if (p === 'anthropic') return anthropicEvent(j, state || newStreamState('anthropic'));
    return geminiEvent(j, state || newStreamState('gemini'));
  }

  function anthropicEvent(j, state) {
    const mk = (delta, finish) => ({ choices: [{ delta: delta || {}, finish_reason: finish || null }] });
    switch (j.type) {
      case 'message_start': {
        const out = { model: (j.message && j.message.model) || undefined };
        const u = j.message && j.message.usage;
        if (u) {
          state.promptTokens = u.input_tokens || 0; // message_delta 只带 output 时靠它补 input（见下）
          out.usage = { prompt_tokens: u.input_tokens || 0, completion_tokens: u.output_tokens || 0, total_tokens: (u.input_tokens || 0) + (u.output_tokens || 0) };
        }
        out.choices = [{ delta: {}, finish_reason: null }];
        return out;
      }
      case 'content_block_start': {
        const b = j.content_block || {};
        if (b.type === 'tool_use') {
          state.toolIndex++;
          state.anthropicBlocks[j.index] = state.toolIndex;
          return mk({ tool_calls: [{ index: state.toolIndex, id: b.id || '', type: 'function', function: { name: b.name || '', arguments: '' } }] });
        }
        if (b.type === 'thinking') state.anthropicBlocks[j.index] = 'thinking';
        return null; // text block 的开始不带内容
      }
      case 'content_block_delta': {
        const d = j.delta || {};
        if (d.type === 'text_delta' && d.text) return mk({ content: d.text });
        if (d.type === 'thinking_delta' && d.thinking) return mk({ reasoning_content: d.thinking });
        if (d.type === 'input_json_delta' && typeof d.partial_json === 'string') {
          const idx = state.anthropicBlocks[j.index];
          if (typeof idx === 'number') return mk({ tool_calls: [{ index: idx, function: { arguments: d.partial_json } }] });
        }
        return null;
      }
      case 'message_delta': {
        const out = mk({}, mapAnthropicStop(j.delta && j.delta.stop_reason));
        /* usage 口径（2026-12 接线时修）：anthropic 的 message_delta.usage 通常**只带 output_tokens**
           （input_tokens 在 message_start 给过一次）。旧写法在这里把 prompt 记成 0 —— 记账/校准
           全被喂错数。现在：input 缺省时沿用 state 里 message_start 记下的那份；output 两边都取最新。 */
        if (j.usage) {
          const inp = j.usage.input_tokens != null ? j.usage.input_tokens : (state.promptTokens || 0);
          const outp = j.usage.output_tokens || 0;
          out.usage = { prompt_tokens: inp, completion_tokens: outp, total_tokens: inp + outp };
        }
        return out;
      }
      case 'message_stop':
        return { __done: true }; // 调用方据此走 [DONE] 收尾（anthropic 没有 [DONE] 字面量）
      case 'error':
        return { __error: (j.error && j.error.message) || 'anthropic stream error' };
      default:
        return null; // ping / content_block_stop 等：不产出
    }
  }

  function mapAnthropicStop(r) {
    if (r === 'tool_use') return 'tool_calls';
    if (r === 'max_tokens') return 'length';
    if (r === 'end_turn' || r === 'stop_sequence') return 'stop';
    return r || null;
  }

  function geminiEvent(j, state) {
    // gemini 流式每个 data 是一份 GenerateContentResponse（可能含多个 candidate，本客户端只用第一个）
    const out = { choices: [{ delta: {}, finish_reason: null }] };
    let has = false;
    if (j.modelVersion) out.model = j.modelVersion;
    const u = j.usageMetadata;
    if (u) {
      out.usage = { prompt_tokens: u.promptTokenCount || 0, completion_tokens: u.candidatesTokenCount || 0, total_tokens: u.totalTokenCount || 0 };
      has = true;
    }
    const cand = Array.isArray(j.candidates) && j.candidates[0];
    if (cand) {
      const parts = (cand.content && cand.content.parts) || [];
      for (const part of parts) {
        if (typeof part.text === 'string' && part.text) {
          if (part.thought) out.choices[0].delta.reasoning_content = (out.choices[0].delta.reasoning_content || '') + part.text;
          else out.choices[0].delta.content = (out.choices[0].delta.content || '') + part.text;
          has = true;
        }
        if (part.functionCall) {
          const idx = state.geminiToolSeq++;
          if (state.geminiSeed == null) state.geminiSeed = ++geminiReqSeed; // 调用方自造的 state 兜一下
          out.choices[0].delta.tool_calls = (out.choices[0].delta.tool_calls || []).concat([{
            index: idx, id: geminiId(state.geminiSeed, idx, part.functionCall.name), type: 'function',
            function: { name: part.functionCall.name || '', arguments: JSON.stringify(part.functionCall.args || {}) },
          }]);
          has = true;
        }
      }
      if (cand.finishReason) {
        out.choices[0].finish_reason = cand.finishReason === 'STOP' ? (state.geminiToolSeq > 0 ? 'tool_calls' : 'stop')
          : cand.finishReason === 'MAX_TOKENS' ? 'length' : cand.finishReason.toLowerCase();
        has = true;
      }
    }
    if (j.error) return { __error: (j.error && j.error.message) || 'gemini stream error' };
    return has ? out : null;
  }

  // —— 非流式响应翻译（标题/随堂答疑用）——
  function translateResponse(protocol, j) {
    const p = normalize(protocol);
    if (p === 'openai') return j;
    if (!j || typeof j !== 'object') return j;
    if (p === 'anthropic') {
      const blocks = Array.isArray(j.content) ? j.content : [];
      const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
      const toolCalls = blocks.filter((b) => b && b.type === 'tool_use').map((b, i) => ({
        index: i, id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) },
      }));
      const msg = { role: 'assistant', content: text };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      return {
        model: j.model,
        choices: [{ message: msg, finish_reason: mapAnthropicStop(j.stop_reason) }],
        usage: j.usage ? { prompt_tokens: j.usage.input_tokens || 0, completion_tokens: j.usage.output_tokens || 0, total_tokens: (j.usage.input_tokens || 0) + (j.usage.output_tokens || 0) } : undefined,
      };
    }
    const cand = Array.isArray(j.candidates) && j.candidates[0];
    const parts = (cand && cand.content && cand.content.parts) || [];
    const text = parts.filter((x) => typeof x.text === 'string' && !x.thought).map((x) => x.text).join('');
    const respSeed = ++geminiReqSeed; // 合成 id 跨请求唯一（同 geminiId 的注释）
    const toolCalls = parts.filter((x) => x.functionCall).map((x, i) => ({
      index: i, id: geminiId(respSeed, i, x.functionCall.name), type: 'function',
      function: { name: x.functionCall.name, arguments: JSON.stringify(x.functionCall.args || {}) },
    }));
    const msg = { role: 'assistant', content: text };
    if (toolCalls.length) msg.tool_calls = toolCalls;
    const u = j.usageMetadata;
    return {
      model: j.modelVersion,
      choices: [{ message: msg, finish_reason: cand && cand.finishReason === 'STOP' ? (toolCalls.length ? 'tool_calls' : 'stop') : (cand && cand.finishReason ? cand.finishReason.toLowerCase() : null) }],
      usage: u ? { prompt_tokens: u.promptTokenCount || 0, completion_tokens: u.candidatesTokenCount || 0, total_tokens: u.totalTokenCount || 0 } : undefined,
    };
  }

  // —— 模型列表翻译（fetchModels 用）——
  // anthropic /v1/models → { data:[{id}] }（形状恰好与 OpenAI 相同，但走 x-api-key）
  // gemini /v1beta/models?key= → { models:[{name:'models/gemini-...'}] } → 剥前缀
  function modelsEndpoint(protocol, baseUrl, apiKey) {
    const p = normalize(protocol);
    const base = String(baseUrl || '').replace(/\/+$/, '');
    if (p === 'anthropic') {
      const hasV1 = /\/v1$/.test(base);
      return { url: base + (hasV1 ? '' : '/v1') + '/models', headers: { 'x-api-key': apiKey || '', 'anthropic-version': '2023-06-01' } };
    }
    if (p === 'gemini') {
      const hasVer = /\/v1beta$|\/v1$/.test(base);
      return { url: (hasVer ? base : base + '/v1beta') + '/models?key=' + encodeURIComponent(apiKey || ''), headers: { 'x-goog-api-key': apiKey || '' } };
    }
    return { url: base + '/models', headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {} };
  }

  function translateModels(protocol, j) {
    const p = normalize(protocol);
    if (p === 'gemini') {
      return (Array.isArray(j && j.models) ? j.models : [])
        .map((m) => String(m && m.name || '').replace(/^models\//, ''))
        .filter(Boolean);
    }
    return (Array.isArray(j && j.data) ? j.data : []).map((m) => m && m.id).filter(Boolean);
  }

  return { PROTOCOLS, normalize, endpoint, buildBody, newStreamState, translateStreamEvent, translateResponse, modelsEndpoint, translateModels };
});
