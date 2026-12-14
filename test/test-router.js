// test/test-router.js — 智能模型路由（src/shared/router.js）纯 node 单测
//   node test/test-router.js
//
// 纪律（陷阱 19）：FAIL 行同时写 stderr —— 退出码非 0 的运行器只回显 stderr，
// 只写 stdout 的断言红行会被吞掉。全过 exit 0、有失败 exit 1。
const path = require('path');
const R = require(path.join(__dirname, '..', 'src', 'shared', 'router.js'));

let pass = 0;
const fails = [];
const ok = (cond, name, extra) => {
  if (cond) { pass++; return; }
  const line = 'FAIL ' + name + (extra ? ' — ' + extra : '');
  fails.push(line);
  console.error(line); // 陷阱 19：镜像到 stderr
};

const cand = (model, extra) => Object.assign({ providerId: 'p1', model }, extra || {});

/* ---------------- [1] 任务分类（表驱动） ---------------- */
{
  const cases = [
    ['帮我看下这个报错：TypeError: Cannot read properties of undefined', {}, 'debug'],
    ['这段代码崩了，堆栈贴在下面，帮我排查', { hasImage: false }, 'debug'],
    ['```js\nconst a = 1\nexport default a\n```\n这个函数什么意思', {}, 'code'],
    ['帮我写个正则匹配手机号', {}, 'code'],
    ['翻译成英文：今天天气不错', {}, 'translate'],
    ['Please translate this sentence into Japanese.', {}, 'translate'],
    ['把这段文字总结成三句话', {}, 'summarize'],
    ['从这封邮件里提取姓名和电话，转成 JSON', {}, 'extract'],
    ['帮我写一篇关于秋天的短文', {}, 'writing'],
    ['求解：x^2 + 3x + 2 = 0', {}, 'math'],
    ['为什么这里会出现死锁？帮我推导一下', {}, 'reasoning'],
    ['你好呀', {}, 'chat'],
    ['', {}, 'chat'], // 空输入：不猜，按闲聊低置信度处理
  ];
  for (const [text, opts, want] of cases) {
    const got = R.classifyTask(text, opts);
    ok(got.task === want, 'classify: ' + JSON.stringify(text.slice(0, 24)) + ' → ' + want, 'got ' + got.task + ' ' + JSON.stringify(got.hits));
  }
  const img = R.classifyTask('这张图里有什么', { hasImage: true });
  ok(img.task === 'vision' && img.confidence >= 0.9, 'classify: 带图 = vision', JSON.stringify(img));

  // 置信度刻度：专指词够强就该过阈值；空输入必须低到会走粘性
  ok(R.classifyTask('翻译成英文：今天天气不错').confidence >= 0.6, '置信度：强信号 ≥ 0.6');
  ok(R.classifyTask('').confidence < 0.6, '置信度：空输入 < 0.6');
  ok(R.classifyTask('帮我看下这个报错：TypeError: x').confidence > R.classifyTask('嗯').confidence, '置信度：报错 > 敷衍');

  // 长短文：超长输入即使没关键词也偏向 summarize
  const long = R.classifyTask('啊'.repeat(4500));
  ok(long.task === 'summarize', 'classify: 超长输入 → summarize', JSON.stringify(long.hits));
}

/* ---------------- [2] 模型家族能力表 ---------------- */
{
  ok(R.familyNameOf('claude-sonnet-4-20250514') === 'frontier', 'family: claude-sonnet-4 → frontier', R.familyNameOf('claude-sonnet-4-20250514'));
  ok(R.familyNameOf('gpt-4o') === 'strong', 'family: gpt-4o → strong', R.familyNameOf('gpt-4o'));
  ok(R.familyNameOf('gpt-4o-mini') === 'cheap', 'family: gpt-4o-mini → cheap', R.familyNameOf('gpt-4o-mini'));
  ok(R.familyNameOf('gpt-4.1-nano') === 'cheap', 'family: gpt-4.1-nano → cheap', R.familyNameOf('gpt-4.1-nano'));
  ok(R.familyNameOf('deepseek-r1') === 'reason', 'family: deepseek-r1 → reason', R.familyNameOf('deepseek-r1'));
  ok(R.familyNameOf('claude-haiku-4-5-20251001') === 'cheap', 'family: claude-haiku → cheap', R.familyNameOf('claude-haiku-4-5-20251001'));
  ok(R.familyNameOf('mock-model') === 'default', 'family: 未知模型 → default（不吹不黑）', R.familyNameOf('mock-model'));
  ok(R.familyNameOf('qwen2.5-vl-72b') === 'default' && R.capsOf('qwen2.5-vl-72b').vision >= 0.9, 'family: 名字带 vl → 视觉能力抬到 0.9');
  // 代际数字（P0.5-4 数据修正）：版本号夹在家族名与档位之间，旧正则 `qwen-?max` 就在版本号处断掉 →
  // 旗舰掉进 default（code 0.60），反而低于便宜一个数量级的 qwen-plus（strong 0.92）——
  // 「写代码」的答案与用户的付费行为相反。下面几条就是那个 bug 的回归。
  ok(R.familyNameOf('qwen3.8-max') === 'frontier', 'family: qwen3.8-max → frontier（代际号夹在中间）', R.familyNameOf('qwen3.8-max'));
  ok(R.familyNameOf('qwen3-max') === 'frontier' && R.familyNameOf('qwen2.5-max') === 'frontier' && R.familyNameOf('qwen-max') === 'frontier',
    'family: qwen-max / qwen2.5-max / qwen3-max 都 → frontier', R.familyNameOf('qwen3-max'));
  ok(R.familyNameOf('qwen3-coder-plus') === 'strong', 'family: qwen3-coder-plus → strong（coder 款列在 plus 档）', R.familyNameOf('qwen3-coder-plus'));
  ok(R.familyNameOf('qwen2.5-plus') === 'strong', 'family: qwen2.5-plus → strong（同上，plus 档容忍代际）', R.familyNameOf('qwen2.5-plus'));
  ok(R.familyNameOf('deepseek-v4-pro') === 'frontier' && R.familyNameOf('deepseek-v3.1') === 'frontier' && R.familyNameOf('deepseek-v3') === 'frontier',
    'family: deepseek-v3 / v3.1 / v4-pro → frontier', R.familyNameOf('deepseek-v4-pro'));
  // 反向：别为了「容忍代际」把家族收得太松 —— MiniMax 落在 cheap（标定里同价档的主力）、qwen2.5-vl 仍 default
  ok(R.familyNameOf('MiniMax-M2.1') === 'cheap' && R.familyNameOf('qwen2.5-vl-72b') === 'default',
    'family: 修数据没误伤 MiniMax（cheap）/ qwen2.5-vl（default）', R.familyNameOf('MiniMax-M2.1') + '/' + R.familyNameOf('qwen2.5-vl-72b'));
  ok(R.familyNameOf('glm-4.7') === 'strong', 'family: glm-4.7 → strong（别把 glm 放宽到把 plus 档也吸走）', R.familyNameOf('glm-4.7'));
  // 能力与成本序必须与付费行为一致：旗舰 > plus 档（旧实现两者相反）
  ok(R.capabilityOf('qwen3.8-max', 'code') > R.capabilityOf('qwen-plus', 'code') && R.costOf('qwen3.8-max') > R.costOf('qwen-plus'),
    'family: 旗舰的能力与成本都高于 plus 档（旧实现正好相反）',
    R.capabilityOf('qwen3.8-max', 'code') + '/' + R.costOf('qwen3.8-max') + ' vs ' + R.capabilityOf('qwen-plus', 'code') + '/' + R.costOf('qwen-plus'));
  // 连带修好的那条：旗舰名字里没有视觉线索，旧表 vision 0.40 < VISION_MIN → 带图那一轮被整段换走
  ok(R.capsOf('qwen3.8-max').vision >= R.VISION_MIN, 'family: 旗舰落 frontier 后视觉能力过线（不再被看图硬约束直接挡掉）', R.capsOf('qwen3.8-max').vision);
  // 「过线」只等于**拿回参与资格**，不等于**会被选中** —— 别再把它读成「看图一定用旗舰」：
  // balanced 门槛内仍挑最便宜的，真机式池子里便宜的多模态模型（cheap + 名字带 omni 抬到 0.90，成本 0.08）
  // 照样赢旗舰（成本 1.00）；只有 quality（门槛 0.02）才真选它 —— 而旧表里它在 quality 下也永远选不到
  // （视觉 0.40 连硬过滤都过不了）。这两条就是本组存在的第二个理由：钉住改动的**实际**效果。
  const vBal = R.route({ text: '这是什么', hasImage: true, candidates: [cand('qwen3.8-max'), cand('qwen-omni-turbo')], policy: { optimize: 'balanced', sticky: false } });
  ok(vBal.ok === true && vBal.model === 'qwen-omni-turbo',
    'family: 看图过线只是「能参与」——balanced 仍挑更便宜的多模态模型', vBal.ok ? vBal.model : vBal.reason);
  const vQu = R.route({ text: '这是什么', hasImage: true, candidates: [cand('qwen3.8-max'), cand('qwen-omni-turbo')], policy: { optimize: 'quality', sticky: false } });
  ok(vQu.ok === true && vQu.model === 'qwen3.8-max',
    'family: 看图 quality 门槛 0.02 下这才真选旗舰（旧表里 0.40 连门都进不去）', vQu.ok ? vQu.model : vQu.reason);
  ok(R.costOf('gpt-4.1-nano') < R.costOf('gpt-4o') && R.costOf('gpt-4o') < R.costOf('claude-sonnet-4'), 'cost: cheap < strong < frontier');
  // capsOf 返回副本：外部改不掉内部状态（否则一次误改就污染整场会话的决策）
  const c1 = R.capsOf('gpt-4o'); c1.code = 0;
  ok(R.capsOf('gpt-4o').code > 0.5, 'capsOf: 返回副本，外部改不坏');
}

/* ---------------- [3] 硬约束 ---------------- */
{
  const cands = [cand('gpt-4.1-nano'), cand('gpt-4o')];
  // 看图：名字里看不出视觉能力的便宜模型不许顶上（宁可返回 ok:false 让调用方保持原模型）
  const v1 = R.route({ text: '这是什么', hasImage: true, candidates: cands });
  ok(v1.ok === true && v1.model === 'gpt-4o', '硬约束: 带图时避开 vision 能力不足的候选', JSON.stringify(v1));
  // 显式声明 supportsVision 压过名字猜测
  const v2 = R.route({ text: '这是什么', hasImage: true, candidates: [cand('gpt-4.1-nano', { supportsVision: true })] });
  ok(v2.ok === true && v2.model === 'gpt-4.1-nano', '硬约束: 显式 supportsVision=true 可以破格', JSON.stringify(v2));
  // 谁都不支持看图 → 不决定（ok:false），绝不硬塞一个
  const v3 = R.route({ text: '这是什么', hasImage: true, candidates: [cand('mock-a'), cand('mock-b')] });
  ok(v3.ok === false && v3.source === 'none' && /看图/.test(v3.reason), '硬约束: 无视觉候选 → ok:false 且理由可读', JSON.stringify(v3));

  // 上下文：窗口装不下的一律出局（与渲染层同一把尺：窗口 × 0.9）
  const big = R.route({ text: '总结一下', estTokens: 20000, candidates: [cand('small', { contextWindow: 8000 }), cand('big', { contextWindow: 128000 })] });
  ok(big.ok === true && big.model === 'big', '硬约束: 上下文装不下的候选出局', JSON.stringify(big));
  const none = R.route({ text: '总结一下', estTokens: 20000, candidates: [cand('small', { contextWindow: 8000 })] });
  ok(none.ok === false && /上下文/.test(none.reason), '硬约束: 全装不下 → ok:false', JSON.stringify(none));
  // 预算边界：floor(窗口 × 0.9)，不是裸 × 0.9 —— 4097 → floor(3687.3) = 3687，
  // 3688 必须被拦（裸 × 0.9 会放它过去，于是「路由器说装得下、截断说装不下」：同一轮两个答案）。
  // 与渲染层 app.js 的 ctxBudget 同口径，边界相等由 test-autoroute-glue 第 10 组再钉一遍。
  const edgeOver = R.route({ text: '总结一下', estTokens: 3688, candidates: [cand('tiny', { contextWindow: 4097 })] });
  ok(edgeOver.ok === false && /上下文/.test(edgeOver.reason),
    '硬约束: 预算 = floor(窗口×0.9)，超出 1 token 也出局', edgeOver.reason);
  ok(R.route({ text: '总结一下', estTokens: 3687, candidates: [cand('tiny', { contextWindow: 4097 })] }).ok === true,
    '硬约束: 正好落在预算上 = 装得下（边界不放宽也不收紧）');
  // 没给 contextWindow 就不判（不假装知道窗口多大）
  ok(R.route({ text: '总结一下', estTokens: 999999, candidates: [cand('mock-x')] }).ok === true, '硬约束: 未知窗口不判死');

  // 成本上限
  const cap = R.route({ text: '翻译成英文：你好', candidates: [cand('gpt-4.1-nano'), cand('claude-sonnet-4')], policy: { maxCost: 0.2 } });
  ok(cap.ok === true && cap.model === 'gpt-4.1-nano', '硬约束: maxCost 只放行便宜候选', JSON.stringify(cap));
}

/* ---------------- [4] 取向：能力门槛 + 成本择优（quality / balanced / cost） ---------------- */
{
  const cands = [cand('gpt-4.1-nano'), cand('claude-sonnet-4')];
  const q = R.route({ text: '帮我写个脚本', candidates: cands, policy: { optimize: 'quality' } });
  const c = R.route({ text: '帮我写个脚本', candidates: cands, policy: { optimize: 'cost' } });
  ok(q.model === 'claude-sonnet-4' && q.source === 'heuristic', '取向: quality 门槛 0.02 → 只认最强', JSON.stringify(q));
  ok(c.model === 'gpt-4.1-nano', '取向: cost 门槛 0.35 → 能吃下这活的最便宜模型', JSON.stringify(c));
  // balanced 门槛 0.15：差得多的便宜模型不许顶上来（写代码 0.80 vs 0.97 = 差 0.17）
  const b = R.route({ text: '帮我写个脚本', candidates: cands, policy: { optimize: 'balanced' } });
  ok(b.model === 'claude-sonnet-4', '取向: balanced 挡掉能力差 0.17 的便宜模型', JSON.stringify(b));
  // 但能力够用时就该省钱：翻译 0.85 vs 0.93 = 差 0.08 → 用便宜的
  const bt = R.route({ text: '翻译成英文：你好', candidates: cands, policy: { optimize: 'balanced' } });
  ok(bt.model === 'gpt-4.1-nano', '取向: balanced 在能力够用时选便宜模型（翻译）', JSON.stringify(bt));
  // quality 不放宽门槛：闲聊能力差 0.05 也照样用强的（用户明确选了不惜成本）
  const qc = R.route({ text: '你好', candidates: cands, policy: { optimize: 'quality' } });
  ok(qc.model === 'claude-sonnet-4', '取向: quality 连闲聊也用最强的', JSON.stringify(qc));
  // 候选清单供 UI 展示（能力 + 成本），选中的排最前
  ok(b.candidates.length === 2 && b.candidates[0].model === b.model &&
    typeof b.candidates[0].capability === 'number' && typeof b.candidates[0].cost === 'number',
    '取向: candidates 带能力/成本且选中者在前', JSON.stringify(b.candidates));
  ok(/任务=写代码/.test(b.reason) && /能力门槛/.test(b.reason) && /选 claude-sonnet-4/.test(b.reason), '取向: reason 是人话', b.reason);
  // rankPool 直调：白盒看一眼门槛算术（别让「看起来对」掩盖排序错）
  // rankPool 只给「纯排序的头部」(top)；最终选谁还要过 pickWinner 那一层（见组 12）
  const rk = R.rankPool(cands, 'debug', { optimize: 'balanced' });
  ok(rk.tol === 0.15 && rk.bestCapability === 0.96 && rk.top.model === 'claude-sonnet-4' && rk.rows.length === 2, '取向: rankPool 白盒（门槛/最优能力/排序首位）', JSON.stringify(rk.rows));
}

/* ---------------- [5] 粘性 / 防抖 ---------------- */
{
  const cands = [cand('gpt-4o-mini'), cand('claude-sonnet-4')];
  const lastChat = { model: 'claude-sonnet-4', providerId: 'p1', task: 'chat' };
  // 同任务沿用：哪怕 cost 取向本来想换便宜的，也不在一轮对话中间换（前缀缓存 + 体感）
  const stick = R.route({ text: '你好', candidates: cands, last: lastChat, policy: { optimize: 'cost' } });
  ok(stick.ok === true && stick.model === 'claude-sonnet-4' && stick.source === 'sticky', '粘性: 同任务沿用上一轮（即使取向想换便宜的）', JSON.stringify(stick));
  // 任务变了且分类有把握 → 立刻换（debug 上 mini 能力 0.72 差 0.24，超出门槛）
  const sw = R.route({ text: '帮我看下这个报错：TypeError: Cannot read properties of undefined', candidates: cands, last: { model: 'gpt-4o-mini', task: 'chat' }, policy: { optimize: 'balanced' } });
  ok(sw.model === 'claude-sonnet-4' && sw.source === 'heuristic' && sw.task === 'debug', '粘性: 任务明确变化时换走', JSON.stringify(sw));
  // 任务变了但没把握（空输入 = 0.3）→ 不换（防抖）
  const wobble = R.route({ text: '', candidates: cands, last: { model: 'gpt-4o-mini', task: 'code' }, policy: { optimize: 'quality' } });
  ok(wobble.model === 'gpt-4o-mini' && wobble.source === 'sticky' && /避免抖动/.test(wobble.reason), '粘性: 低置信度不换', JSON.stringify(wobble));
  // sticky:false 时按能力门槛直通
  const off = R.route({ text: '帮我看下这个报错：TypeError: x', candidates: cands, last: { model: 'gpt-4o-mini', task: 'chat' }, policy: { optimize: 'balanced', sticky: false } });
  ok(off.model === 'claude-sonnet-4' && off.source === 'heuristic', '粘性: sticky=false 直通排序', JSON.stringify(off));
  // 上一轮的模型不在候选里（换了 provider / 被删）→ 不粘，正常判
  const gone = R.route({ text: '你好', candidates: cands, last: { model: '已经删掉的模型', task: 'chat' }, policy: { optimize: 'cost' } });
  ok(gone.ok === true && gone.model === 'gpt-4o-mini' && gone.source === 'heuristic', '粘性: 上轮模型不在候选里时不粘', JSON.stringify(gone));
}

/* ---------------- [6] L0 钉住 / L1 自定义规则 ---------------- */
{
  const cands = [cand('gpt-4.1-nano'), cand('claude-sonnet-4')];
  const pin = R.route({ text: '帮我看下这个报错：TypeError: x', candidates: cands, pinnedModel: 'gpt-4.1-nano', policy: { optimize: 'quality' } });
  ok(pin.model === 'gpt-4.1-nano' && pin.source === 'explicit', 'L0: 钉住模型压过一切', JSON.stringify(pin));
  const pinGone = R.route({ text: '你好', candidates: cands, pinnedModel: '不在候选里的模型' });
  ok(pinGone.source !== 'explicit', 'L0: 钉住模型不在候选里时照常判（不空转）', JSON.stringify(pinGone));

  const rule = R.route({ text: '翻译成英文：你好', candidates: cands, policy: { optimize: 'quality', rules: [{ match: '^翻译', model: 'nano', task: 'translate' }] } });
  ok(rule.model === 'gpt-4.1-nano' && rule.source === 'rule' && /自定义规则/.test(rule.reason), 'L1: 规则按子串匹配模型并可改任务标签', JSON.stringify(rule));
  // 坏正则不许炸掉发送路径
  const bad = R.route({ text: '你好', candidates: cands, policy: { rules: [{ match: '([' }] } });
  ok(bad.ok === true && bad.source !== 'rule', 'L1: 坏正则静默跳过', JSON.stringify(bad));
  // 规则指向不存在的模型 → 不生效（不报错）
  const miss = R.route({ text: '你好', candidates: cands, policy: { rules: [{ match: '你好', model: '不存在的模型' }] } });
  ok(miss.source !== 'rule', 'L1: 规则指向不存在的模型时跳过', JSON.stringify(miss));
}

/* ---------------- [7] 关闭 / 无候选 / 确定性 ---------------- */
{
  const cands = [cand('gpt-4o'), cand('gpt-4.1-nano')];
  ok(R.route({ text: '你好', candidates: cands, policy: { enabled: false } }).ok === false, 'policy.enabled=false → 不路由');
  const empty = R.route({ text: '你好', candidates: [] });
  ok(empty.ok === false && /没有可用候选/.test(empty.reason), '无候选 → ok:false 且理由可读', JSON.stringify(empty));
  ok(R.route({ text: '你好', candidates: null }).ok === false, '候选为 null 不崩');

  // 确定性：同输入 + 同配置 → 同输出（粘性还原因素之外不许有随机）
  const req = { text: '帮我写个脚本', candidates: cands, policy: { optimize: 'balanced' } };
  ok(JSON.stringify(R.route(req)) === JSON.stringify(R.route(req)), '确定性: 同输入同输出');
  // 同分排序稳定：两个同家族模型，按名字定序
  const tie = R.route({ text: '你好', candidates: [cand('zz-model'), cand('aa-model')], policy: { sticky: false } });
  ok(tie.model === 'aa-model', '确定性: 同分按模型名定序', JSON.stringify(tie.candidates));
  // 候选顺序不该影响结果
  ok(R.route({ text: '你好', candidates: [cand('aa-model'), cand('zz-model')], policy: { sticky: false } }).model === 'aa-model', '确定性: 与候选传入顺序无关');
}

/* ---------------- [8] 取话术 / 结构化消息 ---------------- */
{
  const msgs = [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '在的' },
    { role: 'user', content: [{ type: 'text', text: '翻译成英文：今天天气不错' }, { type: 'image_url', image_url: { url: 'sancho-blob://x.png' } }] },
  ];
  ok(R.lastUserText(msgs) === '翻译成英文：今天天气不错', 'lastUserText: 取最后一条 user 的文本 part', R.lastUserText(msgs));
  ok(R.lastUserText([]) === '' && R.lastUserText(null) === '', 'lastUserText: 空历史返回空串');
  const r = R.route({ messages: msgs, candidates: [cand('gpt-4.1-nano'), cand('gpt-4o')] });
  ok(r.ok === true && r.task === 'translate', 'route: 不传 text 时从 messages 取材', JSON.stringify(r));
  // 结构化 part + hasImage 由调用方判定（router 不猜你发了几张图）
  const img = R.route({ messages: msgs, hasImage: true, candidates: [cand('gpt-4o')] });
  ok(img.task === 'vision', 'route: hasImage 定视觉任务', JSON.stringify(img));
}

/* ---------------- [9] 规则文本 ↔ 结构化（设置窗 textarea 的搬运） ---------------- */
{
  const rules = R.parseRuleText('^翻译 = gpt-4.1-nano\n\n  报错|Error = claude-sonnet-4  \n坏行没有等号\n= 只有模型\n只有匹配 = \n');
  ok(rules.length === 2, 'parseRuleText: 空行/坏行跳过，只留合法两条', JSON.stringify(rules));
  ok(rules[0].match === '^翻译' && rules[0].model === 'gpt-4.1-nano', 'parseRuleText: 首条切分正确');
  ok(rules[1].match === '报错|Error' && rules[1].model === 'claude-sonnet-4', 'parseRuleText: 左右空白被裁掉');
  // 按**第一个** '=' 切：正则里带 '=' 也能活
  const eq = R.parseRuleText('a=b = gpt-4o');
  ok(eq.length === 1 && eq[0].match === 'a' && eq[0].model === 'b = gpt-4o', 'parseRuleText: 按第一个 = 切分', JSON.stringify(eq));
  ok(R.parseRuleText('').length === 0 && R.parseRuleText(null).length === 0, 'parseRuleText: 空/null 返回空数组');
  ok(R.formatRuleText(rules) === '^翻译 = gpt-4.1-nano\n报错|Error = claude-sonnet-4', 'formatRuleText: 一行一条', JSON.stringify(R.formatRuleText(rules)));
  ok(R.formatRuleText(null) === '' && R.formatRuleText([{ match: '' }]) === '' && R.formatRuleText([{ match: 'a', model: '' }]) === '', 'formatRuleText: 坏数据不产出行');
  ok(R.formatRuleText(R.parseRuleText(R.formatRuleText(rules))) === R.formatRuleText(rules), 'parseRuleText/formatRuleText: 往返稳定');
  // 端到端：设置窗里敲的文本直接进 policy.rules 就能生效
  const routed = R.route({
    text: '翻译成英文：今天天气不错',
    candidates: [cand('gpt-4o'), cand('gpt-4.1-nano')],
    policy: Object.assign({}, R.DEFAULT_POLICY, { rules: R.parseRuleText('^翻译 = gpt-4.1-nano') }),
  });
  ok(routed.source === 'rule' && routed.model === 'gpt-4.1-nano', 'parseRuleText → route: 文本框一填就生效', JSON.stringify(routed));
  // ⚡ 关着时一条都不换（渲染层的 enabled=false 走的就是这条路）
  const off = R.route({ text: '帮我看下这个报错：TypeError', candidates: [cand('claude-sonnet-4'), cand('gpt-4.1-nano')], policy: { enabled: false } });
  ok(off.ok === false && off.source === 'none', '⚡ 关：enabled=false 时不做任何决策', JSON.stringify(off));
}

/* ---------------- [10] 判定取证：记下来的入参必须够回放 ---------------- */
// 为什么值得单测：这份记录是**离线调门槛**的唯一依据（tools/replay-route.js 读它）。
// 记漏一项（显式 supportsVision / 补齐后的 policy / 上一轮模型）→ 回放结果与当时不符，
// 于是「按日志调门槛」会调到一个根本不存在的世界里。所以这里不验格式，验**性质**：
// 拿记录再喂一次 route()，必须逐字段还原当时的判定。
{
  const cands = [
    cand('claude-sonnet-4'),
    cand('gpt-4o'),
    cand('gpt-4o-mini'),
    cand('qwen-vl-max', { supportsVision: true }),
  ].map((c) => Object.assign({ contextWindow: 128000 }, c));
  const req = {
    text: '帮我看下这个报错：TypeError: Cannot read properties of undefined',
    hasImage: false,
    estTokens: 1234, // 决策用的那个（渲染层给的是「本地精简后」的估算，见 app.js routeEstTokens）
    estTokensFull: 99999, // 只进取证：不参与判定，但少了它「本来有多大」就查无此事
    policy: { enabled: true, optimize: 'balanced', rules: [{ match: '报错', model: 'gpt-4o-mini' }], confidenceThreshold: 0.6 },
    last: { model: 'gpt-4o', providerId: 'p1', task: 'debug' },
    candidates: cands,
  };
  const d = R.route(req);
  const rec = R.routeRecord(req, d);

  ok(rec.v === 1 && rec.decision.model === d.model && rec.decision.source === d.source, 'record: 结论原样带出', JSON.stringify(rec.decision).slice(0, 120));
  ok(rec.inputs.policy.enabled === true && rec.inputs.policy.optimize === 'balanced' && rec.inputs.policy.rules.length === 1 && rec.inputs.policy.sticky === true,
    'record: 策略记「补齐默认值后」那份（sticky 等缺项也补上，回放才与当时同参）', JSON.stringify(rec.inputs.policy));
  ok(rec.inputs.candidates.length === 4 && rec.inputs.candidates[3].supportsVision === true,
    'record: 候选保留显式视觉声明（丢了回放会把视觉候选判出局）', JSON.stringify(rec.inputs.candidates[3]));
  ok(rec.inputs.candidates[0].contextWindow === 128000 && rec.inputs.candidates[0].capability === undefined,
    'record: 只留回放需要的字段（能力/成本由 router 自己算，不把结论冻进文件）', JSON.stringify(rec.inputs.candidates[0]));
  ok(rec.inputs.last.model === 'gpt-4o' && rec.inputs.estTokens === 1234 && rec.inputs.hasImage === false && rec.inputs.textLen === req.text.length,
    'record: 粘性输入 / 上下文估算 / 带图 / 文本原长都记下', JSON.stringify(rec.inputs.last) + ' est=' + rec.inputs.estTokens);
  ok(rec.inputs.estTokensFull === 99999 && R.route(rec.inputs).model === d.model,
    'record: 全量估算也记下（读日志时与决策用的那个对比），且它**不参与**判定（回放逐字段照旧）', rec.inputs.estTokensFull);

  // 回放：这就是「可离线对账」的全部依据
  const re = R.route(rec.inputs);
  ok(re.model === d.model && re.task === d.task && re.source === d.source && re.confidence === d.confidence,
    'record → route: 回放逐字段还原（模型/任务/来源/置信度）', JSON.stringify({ replay: re.model + '/' + re.source, recorded: d.model + '/' + d.source }));
  ok(re.reason === d.reason, 'record → route: 连理由字符串都一样（门槛与分数都写在里面）');
  ok(JSON.stringify(re.candidates) === JSON.stringify(d.candidates), 'record → route: 候选表（含能力/成本/家族）逐行一致');

  // 没做决策时也要留证，否则「为什么这轮没换模型」在日志里查无此事
  const offReq = { text: '你好', candidates: cands, policy: { enabled: false } };
  const offRec = R.routeRecord(offReq, R.route(offReq));
  ok(offRec.decision.ok === false && /已关闭/.test(offRec.decision.reason), 'record: 没做决策也留一份「为什么没做」', offRec.decision.reason);
  const noCand = { text: '你好', candidates: [] };
  ok(/没有可用候选/.test(R.routeRecord(noCand, R.route(noCand)).decision.reason), 'record: 没候选也留证');
  ok(R.routeRecord(req, null).decision === null, 'record: 调用方压根没调 route（decision=null）→ 记录里明写没做过决策');

  // 超长文本：文件不该被十几万字撑爆，但长度必须留痕（否则回放会得出「不是长文本」的错结论）
  const long = '啊'.repeat(R.RECORD_TEXT_MAX + 500);
  const longRec = R.routeRecord({ text: long, candidates: cands }, R.route({ text: long, candidates: cands }));
  ok(longRec.inputs.text.length === R.RECORD_TEXT_MAX && longRec.inputs.textLen === long.length && longRec.inputs.textTruncated === true,
    'record: 超长文本截到上限 + 原长留痕', longRec.inputs.textLen);

  // 脏数据不炸：取证走的是发送链路，它抛异常 = 用户发不出消息
  const dirty = R.routeRecord(null, null);
  ok(dirty.v === 1 && dirty.inputs.text === '' && dirty.decision === null && dirty.inputs.candidates.length === 0, 'record: 空入参不炸');
  ok(R.routeRecord({ candidates: [null, { model: '' }, cand('gpt-4o')] }, null).inputs.candidates.length === 1, 'record: 坏候选被剔掉');
  ok(R.routeRecord({ text: 42, candidates: cands }, null).inputs.text === '42', 'record: 非字符串 text 也兜住');
}

/* ---------------- [11] 对话 / 非对话：候选池的第一道筛子 ---------------- */
// `/models` 是全量返回：语音合成/识别、图像生成、向量化、重排都在里面。它们混进候选池的
// 后果不是「选得不好」而是两件更硬的事：与对话模型同价并列时靠名字的代码单元序决胜
// （标定里实测：重放会把 37 轮聊天发给 `MiniMax/speech-02-hd`），真选中还会让请求直接报错。
{
  // 真机 `/models` 里确实存在的名字（取自标定复算那批候选，见 CODEMAP「⚡ 选型标定结论」）
  const NON_CHAT = [
    'MiniMax/speech-02-hd', 'cosyvoice-v1', 'paraformer-v2', 'sambert-zhichu-v1', 'qwen-audio-asr',
    'whisper-large-v3', 'text-embedding-v3', 'multimodal-embedding-v1', 'gte-rerank-v2', 'qwen3-reranker',
    'qwen-image-edit', 'wanx2.1-t2i-turbo', 'wan2.2-i2v-plus', 'stable-diffusion-3-5-large', 'FLUX.1-schnell', 'sora-2',
  ];
  const CHAT = [
    'qwen-omni-turbo', 'qwen3.8-max', 'qwen3-coder-plus', 'deepseek-v4-pro', 'deepseek-chat', 'glm-4.7',
    'MiniMax-M2.1', 'ZHIPU/GLM-5.3-Flash', 'qwen-plus', 'qwen-flash', 'qwen-turbo', 'qwen-long', 'qwen-mt-turbo',
    'qwen2.5-vl-72b', 'qwen3-vl-plus', 'gpt-4o', 'gpt-4o-mini', 'claude-sonnet-4-20250514', 'gemini-2.5-flash',
  ];
  for (const id of NON_CHAT) {
    ok(R.isChatModel(id) === false && !!R.nonChatMarker(id), '非对话: ' + id, R.nonChatMarker(id));
  }
  for (const id of CHAT) {
    ok(R.isChatModel(id) === true, '对话（不许误伤）: ' + id, R.nonChatMarker(id));
  }
  // 多模态对话模型（omni / vl）必须留下：它们名字里带 vision 类字样，但更带 "这也能对话" 的语义
  ok(R.isChatModel('qwen-omni-turbo') && R.isChatModel('qwen2.5-vl-72b'), 'omni / vl 是对话模型（看图任务还得靠它们）');
  // 大小写与位置无关：tid 出现在中间、全大写也认得出
  ok(R.isChatModel('QWEN-TTS') === false && R.isChatModel('Text-Embedding-V3') === false, '大小写不敏感');
  ok(R.isChatModel('') === true && R.isChatModel(null) === true, '空/undefined 不算非对话（剔空由 filterChatModels 负责）');
  // 已知取舍：按名字猜必然误伤 —— gpt-4o-audio-preview 名字像语音、其实能对话。
  // 逃生口在渲染层（手选的那个模型永远补回池里，见 test-autoroute-glue 组 6），此处把它钉成
  // 「已知行为」而不是漏测：哪天想改成白名单，这条断言会提醒你连带想清楚逃生口。
  ok(R.isChatModel('gpt-4o-audio-preview') === false, '已知误伤：名字像语音的对话模型会被剔（靠手选逃生口兜住）');

  // filterChatModels：保序、剔空、不去重、非数组不炸
  const mixed = ['gpt-4o', 'MiniMax/speech-02-hd', '', null, 'qwen-plus', 'gpt-4o'];
  const kept = R.filterChatModels(mixed);
  ok(JSON.stringify(kept) === JSON.stringify(['gpt-4o', 'qwen-plus', 'gpt-4o']), 'filter: 保序 + 剔空 + 不去重', kept);
  ok(R.filterChatModels(null).length === 0 && R.filterChatModels(undefined).length === 0 && R.filterChatModels('x').length === 0, 'filter: 非数组入参不炸 → []');

  // 为什么必须剔在「进池之前」：speech 款落进 cheap 家族、成本低，同在池里时它赢过真对话模型
  const text = '总结一下这段话：' + 'x'.repeat(20);
  const dirty = ['MiniMax/speech-02-hd', 'gpt-4o'].map((m) => cand(m));
  const dirtyPick = R.route({ text, candidates: dirty }).model;
  ok(dirtyPick === 'MiniMax/speech-02-hd', '未过滤时：语音模型赢过 gpt-4o（复现标定里那条风险）', dirtyPick);
  const clean = R.filterChatModels(['MiniMax/speech-02-hd', 'gpt-4o']).map((m) => cand(m));
  const cleanPick = R.route({ text, candidates: clean }).model;
  ok(cleanPick === 'gpt-4o', '过滤后：池里只剩对话模型 → 选中 gpt-4o', cleanPick);
  // 判定层语义一个字没变：换的只是喂进去的池子
  ok(R.filterChatModels(['MiniMax/speech-02-hd']).length === 0, '池子被剔空（调用方保持手选模型，不是硬塞一个语音模型）');
}

/* ---------------- [12] 同档决胜：价目表偏好序 + lastModel 移出比较器 ---------------- */
// 为什么专门一组：最便宜那一档常常是**几十个模型同价同级并列**（标定：阿里线 251 个候选里 89 个同价）。
// 旧实现排序末位是 `a.model < b.model`（名字的代码单元序）—— 确定但无语义，谁赢全看字母表。
// 现在两件：① 同档优先「价目表里列过的模型」（按表中先后）；② lastModel 从比较器里挪出来，
// 变成排序之后显式的一步（pickWinner）—— 排序恢复成「这批候选的客观优劣」。
{
  // aa-model / zz-model 同家族同成本同延迟（都落 default 家族）：只有名字或偏好序能分高下
  const pick = (prefer) => R.route({
    text: '翻译成英文：这句话',
    candidates: [cand('zz-model'), cand('aa-model')],
    policy: { optimize: 'balanced', sticky: false, prefer },
  }).model;
  ok(pick(undefined) === 'aa-model', '偏好序缺省：仍按名字定序（= 升级前行为，没填过价目表的用户不受影响）', pick(undefined));
  ok(pick([]) === 'aa-model', '偏好序空表：同上（空表不许改变任何一轮的结论）', pick([]));
  ok(pick(['zz-model']) === 'zz-model', '★ 价目表里列过的赢过名字靠前的 —— 这就是本组存在的理由', pick(['zz-model']));
  ok(pick(['zz-model', 'aa-model']) === 'zz-model' && pick(['aa-model', 'zz-model']) === 'aa-model',
    '表里两个都在 → 按表中先后（顺序即偏好）', pick(['aa-model', 'zz-model']));
  ok(pick(['别的模型']) === 'aa-model', '表里只有别人 → 两个都没列过，退回名字定序', pick(['别的模型']));
  ok(pick(['  zz-model  ']) === 'zz-model', '偏好序里的空白被裁掉（设置窗里手敲的键带空格）', pick(['  zz-model  ']));
  const flip = R.route({ text: '翻译成英文：这句话', candidates: [cand('aa-model'), cand('zz-model')], policy: { optimize: 'balanced', sticky: false, prefer: ['zz-model'] } }).model;
  ok(flip === 'zz-model', '偏好序是「位次」不是「池子顺序」：与候选传入顺序无关', flip);
  ok(R.route({ text: '你好', candidates: [cand('a'), cand('b')], policy: { prefer: '不是数组' } }).ok === true, 'prefer 非数组不炸（它挂在发送链路上）');
  ok(R.route({ text: '你好', candidates: [cand('a'), cand('b')], policy: { prefer: [null, '', 42] } }).ok === true, 'prefer 里的空项/非字符串不炸');
  // ★ 偏好序不参与能力门槛：价目表里列了弱模型，也不许把它顶到够不着的任务上
  const weak = R.route({ text: '帮我看下这个报错：TypeError: x', candidates: [cand('gpt-4.1-nano'), cand('claude-sonnet-4')], policy: { optimize: 'balanced', prefer: ['gpt-4.1-nano'] } });
  ok(weak.model === 'claude-sonnet-4', '偏好序不越权：能力不够的（哪怕价目表里排在第一个）照样选强的', weak.model);
  const why = R.route({ text: '翻译成英文：你好', candidates: [cand('aa-model')], policy: { prefer: ['aa-model'] } }).reason;
  ok(/偏好序/.test(why), '理由里写明「同档按价目表偏好序」（悬停提示要用）', why);

  /* ---- lastModel 移出比较器：排序是纯的，沿用是显式的一步 ---- */
  const three = [cand('aa-model'), cand('bb-model'), cand('cc-model')];
  const rk = R.rankPool(three, 'chat', { optimize: 'balanced' });
  ok(JSON.stringify(rk.eligible.map((r) => r.model)) === JSON.stringify(['aa-model', 'bb-model', 'cc-model']),
    '排序是纯的：全序、与上一轮模型无关（签名里已经没有它了）', rk.eligible.map((r) => r.model));
  ok(rk.top.model === 'aa-model' && rk.winner === undefined,
    'rankPool 只给纯排序的头部（top），不再自称 winner —— winner 要看同档沿用那一层', Object.keys(rk));
  ok(rk.rows[0].pref === -1 && rk.rows[0].capability > 0, '行里带偏好位次（-1 = 没列过价）', rk.rows[0]);
  const pw = R.pickWinner(rk, 'cc-model');
  ok(pw && pw.model === 'cc-model', '同档沿用：上一轮那个在同一档 → 沿用它（旧实现靠比较器做到，现在显式做）', pw && pw.model);
  ok(R.pickWinner(rk, null).model === 'aa-model' && R.pickWinner(rk, '不存在的模型').model === 'aa-model',
    '没有上一轮 / 上一轮不在候选里 → 纯排序首位');
  const cost = R.rankPool([cand('gpt-4.1-nano'), cand('claude-sonnet-4')], 'translate', { optimize: 'balanced' });
  ok(R.pickWinner(cost, 'claude-sonnet-4').model === 'gpt-4.1-nano',
    '不同档不沿用：上一轮贵一个档就不留住它（省钱优先于懒得换）', R.pickWinner(cost, 'claude-sonnet-4').model);
  // 偏好序也在「档」的定义里：上一轮虽同价同级，但偏好序靠后 → 换成表里更靠前的
  // （用户的偏好优先于「懒得换」；同任务不跳来跳去另有 L3 粘性管着）
  const prefTier = R.rankPool([cand('aa-model'), cand('zz-model')], 'translate', { optimize: 'balanced', prefer: ['aa-model', 'zz-model'] });
  ok(prefTier.top.model === 'aa-model' && R.pickWinner(prefTier, 'zz-model').model === 'aa-model',
    '偏好序参与「同档」的定义：上一轮偏好序靠后 → 换成表里更靠前的', R.pickWinner(prefTier, 'zz-model').model);
  ok(R.pickWinner([], 'x') === null && R.pickWinner(null, 'x') === null && R.pickWinner(undefined, null) === null,
    '空池 / null 入参不炸（返回 null）');
  const l4 = R.route({ text: '翻译成英文：你好', candidates: [cand('aa-model'), cand('zz-model')], last: { model: 'zz-model', task: 'translate' }, policy: { optimize: 'balanced', sticky: false } });
  ok(l4.model === 'zz-model' && l4.source === 'heuristic', 'L4 也认同档沿用（sticky 关掉时不来回跳）', l4.model + '/' + l4.source);
}

/* ---------------- [13] 视觉能力显式声明（P0.5-4） ---------------- */
// 名字猜得出 vl|vision|omni；猜不出的（自建网关别名 / 名字里没线索的旗舰）以前只能眼睁睁看它被换走，
// 猜多的（名字像多模态、实际收不了图）又会让请求报错。这一组钉住声明通道的解析与回写（纯函数）。
// 「声明怎么盖到候选上」是渲染层的事，见 test-autoroute-glue 组 9。
{
  const p = R.parseVisionCaps('qwen3.8-max\n!text-only\n\n  my-alias  ');
  ok(p['qwen3.8-max'] === true && p['my-alias'] === true && p['text-only'] === false,
    '声明: 一行一个模型名 = 支持；前缀 ! = 不支持；空行与首尾空白被裁掉', JSON.stringify(p));
  ok(R.parseVisionCaps('！全角感叹号')['全角感叹号'] === false, '声明: 全角 ！ 也认（中文输入法下敲出来的就是它）');
  ok(R.parseVisionCaps('a\na\n!a')['a'] === false, '声明: 同名后写的覆盖先写的（最后一行说了算）');
  ok(JSON.stringify(R.parseVisionCaps('!\n  \n')) === '{}', '声明: 只有 ! 或只有空白的行静默跳过（不因一行写错拦掉整个保存）');
  ok(Object.keys(R.parseVisionCaps(null)).length === 0 && Object.keys(R.parseVisionCaps(undefined)).length === 0
    && typeof R.parseVisionCaps(42) === 'object' && typeof R.parseVisionCaps({}) === 'object',
    '声明: 非字符串入参不炸（它挂在保存链路上）');
  ok(R.formatVisionCaps({ a: true, b: false }) === 'a\n!b', '回写: true 原样、false 加 !', R.formatVisionCaps({ a: true, b: false }));
  ok(R.formatVisionCaps({ a: true, b: 'yes', c: null }) === 'a', '回写: 非布尔值一律不写出去（脏表不显示成 undefined）');
  ok(R.formatVisionCaps(null) === '' && R.formatVisionCaps('x') === '' && R.formatVisionCaps(undefined) === '',
    '回写: 脏入参 → 空串');
  const round = 'aa-model\n!bb-model';
  ok(R.formatVisionCaps(R.parseVisionCaps(round)) === round, '声明往返稳定（存盘后再打开设置窗还是那两行）');
}

/* ---------------- 汇总 ---------------- */
// 概要行格式跟其他入口对齐（tools/run-tests.js 按 /pass=/ 抓这行显示条数，否则 `npm test` 里看不到条数）
console.log('ROUTER-TEST pass=' + pass + ' fail=' + fails.length);
if (fails.length) {
  console.error('FAILED CASES:\n' + fails.join('\n'));
  process.exit(1);
}
process.exit(0);
