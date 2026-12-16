// mock-server.js — 本地 OpenAI 兼容 mock，供 e2e 场景使用：node test/mock-server.js
// 消息含"慢"→ 慢速流（150ms/块，8 段思考 + 20 块正文），用于测试中途停止与实时思考
// 消息含"工具"→ 工具调用流：第一轮返回 tool_calls，第二轮返回正常内容
// 消息含"长"→ 长文流，首轮 finish_reason=length 触发「继续生成」；续写请求（历史含长 assistant）回 stop
// 消息含"抖动"→ 抖动量具流：长思考（无换行长段 + 长度不一的换行片段）+ 6 块正文（清单第 8 条：
//                    「思考出字时正文跟着思考的长短来回动」——量 live 思考块的高度漂移与方向反转）
// 消息含"分片"→ 分片量具流：一簇一簇地推（思考 5 簇 × 19 字、正文 10 簇 × 27 字，均 300ms 一簇）
//                    —— 清单第 8 条「不流畅」那一半的量具：量屏上「单帧蹦出 / 最长静止 / 滞后」
// 消息含"散文"→ 随便吐一篇长散文（段落顺序随机，比视口长就行，不量字数）：
//                    提问被推出上缘 → 吸顶条挂/摘/点击跳回得以真机验证（默认快流太短触发不了）
// 消息含"静"→ 静默流：思考期静默 5s，正文吐一段后再静默 5s（静默指示 / 切走再切回的回归用）
// 消息含"耗时"→ 耗时工具轮：run_command 睡 2.5s（工具执行期进度条 ×「切走再切回要补挂」的回归用）
// 消息含"后台工具"→ 工具调用**延迟 1.5s** 才到（并行回归：让这次确认落在后台会话里）
// 否则 → 快速流：2 段思考 + 含 python 代码块和表格的 markdown + usage
const http = require('http');

const THINK = ['让我想想……', '先确认需求，再组织回答。'];
const MD = [
  '这是一段说明。\n\n',
  '```python\n',
  'def hello(name):\n',
  '    print(f"hello {name}")\n',
  '```\n\n',
  '| 列A | 列B |\n|---|---|\n| 1 | 2 |\n',
];

// 分支按请求内容判定（含"慢"=慢流+长思考，含"工具"=工具调用），不依赖请求计数，mock 可长期复用
const server = http.createServer((req, res) => {
  if (req.url.endsWith('/chat/completions') && req.method === 'POST') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      // Buffer 累积完再统一解码：多字节字符被 TCP 分包切断时逐块 toString 会乱码
      const body = Buffer.concat(chunks).toString('utf8');
      // Detect tool calls: check if the last user message contains "工具"
      let hasToolResult = false;
      let userWantsTool = false;
      // 最后一条 user 的纯文本（批次 45）：判断「这次要哪个工具」只能看它。
      let lastUserText = '';
      // 本次请求要的模型 → 默认快流分支回填「服务器盖章」。前缀 stamp- 让它与请求值不同，
      // 供 e2e 断言消息上的模型来自服务器返回的 model，而不是本地请求的那个模型
      let reqModel = null;
      try { reqModel = JSON.parse(body).model || null; } catch {}
      const stamp = 'stamp-' + (reqModel || 'unknown');
      try {
        const parsed = JSON.parse(body);
        if (parsed.messages && Array.isArray(parsed.messages)) {
          hasToolResult = parsed.messages.some(m => m.role === 'tool');
          // Find last user message
          for (let i = parsed.messages.length - 1; i >= 0; i--) {
            if (parsed.messages[i].role === 'user') {
              const content = parsed.messages[i].content;
              const text = typeof content === 'string' ? content : (content[0]?.text || '');
              userWantsTool = text.includes('工具');
              lastUserText = text;
              break;
            }
          }
        }
      } catch {}

      // 判据只看**最后一条 user**（批次 45 修，实测）：body 里含 systemPrompt 全文，学习会话的提示词里
      // 就写着「可能只读」「输出别一次太长」—— 用 body.includes 判会把这些词当成用户意图，
      // 于是第一轮请求被劫持到别的分支（当时实测：学习会话的写工具请求被「只读工具轮」抢走，变成了 list_dir）。
      // 2026-12 补全：下面所有**用户意图**关键词分支一律 lastUserText（标题生成器除外，它注入在 system 提示里）。
      // 实测事故：body.includes 会扫到**历史**里 mock 自己早先写回的「两种形态供选择」「多选组测试」等话术 ——
      // 场景后半段每一次新发送（双工具/耗时/后台工具…）都被「选项」「多选」分支抢走回纯文本流，
      // tool_calls 永远不到 → 确认条/进度条/choices 族整片红（e2e 在 bgConfirm 段稳定超时；回退产品代码对照仍红，证明与产品无关）。
      const long = lastUserText.includes('长');
      const slow = lastUserText.includes('慢');

      // 续跑判据：最后一个 user 之后已存在 tool 消息 = 这是工具结果回传后的续跑请求，
      // 不能再发 tool_calls（否则 resume 又触发工具→死循环，16 轮上限也收不住）
      let toolAfterLastUser = false;
      // 续写判据：历史里已存在超长 assistant 回答 = 「继续生成」发起的续写请求，应以 stop 收尾
      let isContinuation = false;
      try {
        const msgs = JSON.parse(body).messages || [];
        let lastUserIdx = -1;
        for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') { lastUserIdx = i; break; }
        toolAfterLastUser = msgs.slice(lastUserIdx + 1).some((m) => m.role === 'tool');
        isContinuation = msgs.some((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.length > 500);
      } catch {}

      // 标题生成器分支：非流式 JSON 回固定标题，供 e2e 断言自动总结标题
      // 分支命中日志（2026-12 诊断用）：每条请求命中哪个分支、最后一条 user 说了什么，
      // 各写一行到 _mock_out.log —— 「请求被哪个分支抢走」这类事故不用再靠猜。
      const hit = (name) => console.log('HIT ' + name + ' | user=' + JSON.stringify(String(lastUserText).slice(0, 40)) + ' | toolAfter=' + toolAfterLastUser);
      if (body.includes('标题生成器')) {
        hit('标题生成器');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'mock自动总结标题' } }],
          usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 },
        }));
        return;
      }

      // 多选组分支：首行 multi 标记的 choices 块，供 e2e 断言复选框+合并发射
      if (lastUserText.includes('多选')) {
        hit('多选');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '多选组测试：\n\n```choices\nmulti\n甲方案\n乙方案\n```\n' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 选项芯片分支：流一个 choices 围栏块，供 e2e 断言 chip 渲染与点击即发送
      if (lastUserText.includes('选项')) {
        hit('选项');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '两种形态供选择：\n\n```choices\n1 内联 chip\n2 悬浮条\n```\n' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 无章分支：SSE 全程不带 model 字段 → 渲染层应显示「未知」，不许回填猜测值
      if (lastUserText.includes('无章')) {
        hit('无章');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '这条响应没有 model 字段。' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: {} }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 越界重定向分支：run_command 把输出重定向到工作目录之外 → 确认条须红字标出落点（作业 2）
      if (lastUserText.includes('越界') && !toolAfterLastUser) {
        hit('越界');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const badArgs = JSON.stringify({ cmd: 'echo hi > ../outside-e2e.txt' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_esc_1', type: 'function', function: { name: 'run_command', arguments: badArgs } }] } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 双手动工具批次：供 e2e 断言「全部允许」一键批处理
      if (lastUserText.includes('双工具') && !toolAfterLastUser) {
        hit('双工具');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'write_file', arguments: '{"path":"e2e-tool-test.txt","content":"hello"}' } }] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'edit_file', arguments: '{"path":"e2e-tool-test.txt","old_string":"hello","new_string":"hi"}' } }] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 掩码用例（隐私批次 11）：read_file 读一个**含疑似凭证**的夹具文件。只读工具自动放行，
      // 正文会被主进程在「工具输出进会话那一刻」掩成 «redacted:<kind>» —— 于是续跑请求里那条 tool 消息
      // 是占位符版（本文件下面 hasToolResult 的 toolOk 判据认不出它，收尾话术会是「工具执行失败」，
      // 这是预期的：这条用例看的是工具**结果**，不是 mock 的收尾话术）。
      if (lastUserText.includes('掩码') && !toolAfterLastUser) {
        hit('掩码');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const mArgs = JSON.stringify({ path: 'fixtures/mask-sample.txt' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_mask_1', type: 'function', function: { name: 'read_file', arguments: mArgs } }] } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 耗时工具轮（批次 14）：run_command 里睡 2.5s —— 给「工具执行期进度条」留一个可观测的窗口。
      // 这个窗口是「切走再切回必须补挂」那条断言的必需品：进度条只在工具**执行期间**活着，
      // 写文件这类瞬时工具根本来不及切走再切回（窗口只有几毫秒）。
      // 关键词刻意不含「长 / 慢 / 静」—— 那三个各有一条自己的分支。
      if (lastUserText.includes('耗时') && !toolAfterLastUser) {
        hit('耗时');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const slowArgs = JSON.stringify({ cmd: 'node slow-2500.js' });
        // 即席脚本闸（安全批次第 3 步）默认拒 node -e：e2e 的确认条提交不带豁免勾选，
        // 这里改用脚本文件形态（test/slow-2500.js，跑文件不是即席脚本）—— 本用例看的是进度条窗口，不是脚本形态。
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_slow_1', type: 'function', function: { name: 'run_command', arguments: slowArgs } }] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      // 耗时工具的收尾轮：命令的 stdout 没有 success/items，通用 toolOk 判据认不出它（会回「工具执行失败」），
      // 这里直接给收尾话术（这条用例看的是进度条，不是 mock 的收尾措辞）。
      if (lastUserText.includes('耗时') && toolAfterLastUser) {
        hit('耗时收尾');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '耗时工具执行完毕。' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 只读工具轮：read_file / list_dir / search_text 在渲染层走「自动放行」那一支（READONLY_TOOLS），
      // 是 renderToolConfirmBar 里唯一会短路的分支 —— 事故原型（TDZ ReferenceError）只在这里炸，
      // write_file / run_command 类用例全都免疫（不进这分支）。专门留这一支给 e2e 钉住它。
      if (lastUserText.includes('只读') && !toolAfterLastUser) {   // 批次 45：body 判据会被学习提示词里的「可能只读」劫持
        hit('只读');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const roArgs = JSON.stringify({ path: '.' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_ro_1', type: 'function', function: { name: 'list_dir', arguments: roArgs } }] } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      // 后台到达的工具确认（并行回归，2026-09-19 实锤事故）：思考先吐一小段，**工具调用延迟 1.5s 才到** ——
      // 给 e2e 留出「点完发送立刻切到别的会话」的窗口，让这次确认落在**后台**会话里。
      // 事故形状正在于此：后台到达时不走 renderToolConfirmBar（唯一把 decision 归一成 null 的地方），
      // decision 于是停在 undefined；三处「它在等你点」的判据（侧栏 needs-you / 切回补弹 / 看门狗）若只认 null
      // 就集体装瞎 —— 侧栏仍写「正在生成」、切回去不补弹、看门狗每帧清孤儿条，屏上只剩一段不动的思考 + 工具卡。
      if (lastUserText.includes('后台工具') && !toolAfterLastUser) {
        hit('后台工具');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '后台确认用例：先想一会儿。' } }] })}\n\n`);
        setTimeout(() => {
          const bgArgs = JSON.stringify({ path: 'e2e-bg-tool.txt', content: 'bg' });
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_bg_1', type: 'function', function: { name: 'write_file', arguments: bgArgs } }] } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
        }, 1500);
        return;
      }

      // run_script 会话记忆（批③遗留④）：三个触发词共用同一段脚本原文 ——
      //   「脚本记忆」与「脚本重问」发**逐字节相同**的 code（记忆该命中、免问）；
      //   「脚本变体」只改一个字符（哈希该变、重新问）。
      // 脚本只 console.log 一行中文，不碰文件/网络：这条用例看的是「问不问」，不是脚本干什么。
      // 收尾话术复用通用「工具结果续跑」分支（run_script 结果带 exit_code/stdout，toolOk 判据
      // 认 stdout 里的标记词 —— 见下方 hasToolResult 分支的判据补充）。
      if ((lastUserText.includes('脚本记忆') || lastUserText.includes('脚本重问') || lastUserText.includes('脚本变体')) && !toolAfterLastUser) {
        const variant = lastUserText.includes('脚本变体');
        hit(variant ? '脚本变体' : '脚本记忆');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const code = variant ? 'console.log("批③脚本记忆验收·变体")' : 'console.log("批③脚本记忆验收")';
        const sArgs = JSON.stringify({ lang: 'node', code });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_script_1', type: 'function', function: { name: 'run_script', arguments: sArgs } }] } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if ((lastUserText.includes('再工具') || userWantsTool) && !toolAfterLastUser) {
        hit('再工具');
        // 第一轮：返回工具调用
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        // 用需确认的写工具：确认条会真实停留等待点击（只读工具会被自动执行、确认条同 tick 消失）
        const toolCall = {
          index: 0,
          id: 'call_mock_1',
          type: 'function',
          function: { name: 'write_file', arguments: '' }
        };
        const args = '{"path":"e2e-tool-test.txt","content":"hello"}';
        let argIdx = 0;
        const t = setInterval(() => {
          if (argIdx === 0) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [toolCall] } }] })}\n\n`);
            argIdx++;
          } else if (argIdx <= args.length) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args[argIdx - 1] } }] } }] })}\n\n`);
            argIdx++;
          } else {
            clearInterval(t);
            res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'tool_calls', delta: {} }] })}\n\n`);
            // 工具轮 usage（千问/DashScope 真实形状：finish_reason 后、[DONE] 前）——
            // e2e 钉「工具循环每一轮都进用量账」：40+200=240 入 / 10+50=60 出（收尾轮见 hasToolResult 分支）
            res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }
        }, 50);
        return;
      }

      if (hasToolResult) {
        hit('工具结果续跑');
        // 第二轮：收到工具结果后返回正常内容；若工具执行成功则回答含"完成"
        let toolOk = false;
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          // success:true（write/edit）与 items（list_dir 这类只读）都算「工具真的跑成了」：
          // 只读轮的第二轮也走这里，别把它误判成「工具执行失败」。
          // exit_code:0（run_script / git 这类参数化工具族）同款 —— 批③脚本记忆用例靠它拿到
          // roundDone 认的收尾整句（「，这是最终回答。」），否则那几条等待全超时。
          // spill_ref（安全批次第 4 步「大输出外置」）同样算跑成了：单条结果 JSON 超 8KB 就整份落盘，
          // 上下文里只留首尾预览 + spill_ref。list_dir('.') 在 test/ 下条目多，正好越过那条线 ⇒
          // 发过来的 tool 消息里**没有** "items":，旧判据于是判「工具执行失败」（2026-12 实测：
          // readonlyRoundCompleted 长期红的真因就是这个，屏幕上 items 齐全、线上却是 spill 摘要）。
          // 外置是有意设计、产品行为正确，所以这里补认它，而不是去改产品或放宽断言。
          toolOk = (parsed.messages || []).some(m => m.role === 'tool' && (/"success":true/.test(m.content || '') || /"items"\s*:/.test(m.content || '') || /"exit_code":0/.test(m.content || '') || /"spill_ref"\s*:/.test(m.content || '')));
        } catch {}
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        let i = 0;
        const content = toolOk ? '工具调用完成，这是最终回答。' : '工具执行失败，未写入文件。';
        const t = setInterval(() => {
          if (i >= content.length) {
            clearInterval(t);
            res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 } })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: content[i++] } }] })}\n\n`);
        }, 30);
        return;
      }

      // 静默流分支：思考期先静默 5s、正文吐一段后再静默 5s。
      // 供 e2e 断言两件事：① 思考期不许叠「未完成 · 仍在接收」（阶段独占）；② 正文期静默中
      // 切走再切回 —— 正文必须已补绘、静默秒数必须从头起算（旧实现拿离开前那一刻的 stallTs
      // 算，切回后第一帧就报出「仍在接收 · 47s」，而模型其实还在跑）。
      // 时长取 5s：静默指示本身要 2s 才出现，留够「切走 → 切回 → 断言」的余量
      if (lastUserText.includes('静')) {
        hit('静');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '静默思考中（这段只有思考，没有正文）。' } }] })}\n\n`);
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '静默期结束，正文第一段。' } }] })}\n\n`);
          setTimeout(() => {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '切回后继续吐字。' } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: {} }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
          }, 5000);
        }, 5000);
        return;
      }

      // 「抖动」流（清单第 8 条的量具，2026-09-20 加）：思考**很长**，而且同时踩两种会抖的形状 ——
      //   ① 大部分片段没有换行 → live 块的 `tailLines(thinkShown, 4)` 走 `lines.length <= 4` 那一支，
      //      返回的是**整段**（它自己的注释写着「只展示最新 4 行」，可这一支一个字符都不裁）；
      //   ② 每第 3 段带一个换行，且每段长度不一 → 尾巴滑动时每帧折出来的渲染行数在 4/5/6 之间变。
      // 正文随后只吐 6 块 —— 这一节量的是「思考出字期」，不是正文长度。
      if (lastUserText.includes('抖动')) {
        hit('抖动');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const JT = [];
        for (let i = 0; i < 24; i++) {
          const w = 4 + ((i * 7) % 20); // 长度不一：让折行数真的会变
          JT.push('思考片段' + i + '：' + '内容'.repeat(w) + (i % 3 === 2 ? '\n' : '，'));
        }
        let ji = 0;
        let bi = 0;
        const tj = setInterval(() => {
          if (ji < JT.length) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: JT[ji++] } }] })}\n\n`);
            return;
          }
          if (bi >= 6) {
            clearInterval(tj);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `块${bi++} ` } }] })}\n\n`);
        }, 40);
        return;
      }
      // 分片流（批次 26 的平滑量具，清单第 8 条「不流畅」那一半）：**一簇一簇**地推 ——
      // 这就是「不流畅」在数据层的形状：源不是匀的，屏上于是「蹦一簇、空一段」。
      // 与「慢」那一路的区别：「慢」是一簇 1 个字 / 150ms（匀而慢，屏上本来就平，没什么可平滑的）；
      // 「分片」是一簇 27 个字 / 300ms（≈ 90 字/秒，总量不变，只是不匀）。
      // 正文刻意写成**纯中文、不带 markdown 记号**：e2e 拿 DOM `.md` 的文本长度量节奏，
      // 记号会在渲染时消失，长度差就不再等于「屏上多出几个字」。
      if (lastUserText.includes('分片')) {
        hit('分片');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const CT = []; // 思考：5 簇 × 19 字
        for (let i = 0; i < 5; i++) CT.push('想' + i + '：' + '思索内容'.repeat(4));
        const CA = []; // 正文：10 簇 × 27 字
        for (let i = 0; i < 10; i++) CA.push('第' + i + '簇正文内容，'.repeat(3) + '结束。');
        let ci = 0;
        const t = setInterval(() => {
          // 用户在吐字中途按停止 → 连接被掐。往已销毁的响应上继续写是没意义的（而且 Node 会把它
          // 变成响应上的 'error'，把 mock 一起带走、后面整段场景连锁超时）。分支自己看门，
          // 不指望「反正没人测过这条路」。
          if (res.writableEnded || res.destroyed) { clearInterval(t); return; }
          if (ci < CT.length) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: CT[ci++] } }] })}\n\n`);
            return;
          }
          const ai = ci - CT.length;
          if (ai >= CA.length) {
            clearInterval(t);
            res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: {} }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: CA[ai] } }] })}\n\n`);
          ci++;
        }, 300);
        return;
      }
      // 小散文流：就是一篇散文，一段一段吐。不量字数 —— 比视口长就行，超多少都无所谓。
      // 段落顺序每次随机（用户原话：随机输出一篇就行）；纯中文不带 markdown 记号（同分片流纪律）。
      if (lastUserText.includes('散文')) {
        hit('散文');
        const SANWEN = [
          '巷口那盏灯是黄昏时分亮起来的。没有人去按开关，它自己就亮了，像一个人到了年纪，自然而然地想起些旧事。灯罩上积着灰，光便不那么锋利，软软地铺在青石板上，把石板缝里的苔藓照出一层浅绿。我小时候怕黑，却喜欢在这盏灯下站一会儿，站久了，影子被拉得很长，一直伸到巷子深处去，仿佛替我先走了一遍回家的路。母亲在窗口喊我吃饭，声音穿过晾衣绳上的床单，变得闷闷的，像隔着一层水。我应一声，并不动，看自己的影子在墙上慢慢变淡，直到灯彻底亮稳，才舍得往回走。',
          '后来巷子拆了一半，剩下一半留着，说是要保护。保护下来的墙皮斑驳，门牌歪斜，住的人却渐渐少了。灯还在，只是换成了新的，白得发冷，照得见每一粒灰尘，却照不见影子的心事。卖糖粥的老周搬走那天，把一口铜锅送给了收废品的人，说锅太重，带不动。收废品的人掂了掂，说这铜好，能卖个好价钱。老周笑笑，没接话。我知道那锅煮过三十年的糖粥，甜气早渗进铜里，是卖不掉的，就像这条巷子里许多别的东西一样。',
          '雨天的巷子最好看。水从瓦檐上下来，连成一线一线，把灯光剪成碎的金子。孩子们穿着雨鞋踩水，大人隔着窗骂，骂声里却带着笑。我那时不懂，为什么骂也可以是暖的，如今懂了，却再没有人隔着窗骂我。雨停之后，巷子里弥漫着湿泥和煤炉混合的气味，谁家的收音机咿咿呀呀唱着一段旧戏，声音不大，却把整条巷子衬得更静。我踩着水回家，鞋里灌满了水，脚底冰凉，心里却是满的。',
          '巷尾有一棵槐树，春天落一地白花。扫街的老人不扫它，说花扫了可惜，留着给路过的人踩。踩过的花碾进泥里，第二年树下又长出一圈细芽。老人说，树也记得谁对它好。夏天他在树下摆一张竹椅，摇着蒲扇打盹，扇子掉在地上也不醒，路过的人替他把扇子捡起来，放在他膝上，他含混地道一声谢，眼睛并不睁。那时我觉得，一条巷子的安稳，就是由这些不必睁眼的信任攒起来的。',
          '我在城里住久了，学会了很多事：学会看红绿灯，学会在电梯里沉默，学会把垃圾分成四类，学会在会议里说恰到好处的废话。唯独学不会在黄昏时分停下来，看一盏灯亮起来。城里的灯是一齐亮的，像一声令下，没有谁想起旧事。加班到深夜下楼，便利店的灯白得晃眼，关东煮的汤咕嘟咕嘟响，我买一串萝卜，站在门口吃完，忽然想起老周的糖粥，想起那口卖不掉的铜锅，嘴里便泛起一点并不存在的甜。',
          '去年冬天回去，巷子终于全拆了。围挡上画着未来的样子：玻璃的楼，整齐的花坛，喷泉在效果图里永不疲倦。我站在围挡外抽了一支烟，烟头的光一明一灭，像极了当年那盏灯，只是小得多，也短得多。挖机停在废墟上，臂杆举着，像一种尚未落下的告别。我捡起半块青石板，边缘还带着苔藓的绿，想带走，又觉得带回去也没有地方放，终究还是放下了，放回它原来的位置，仿佛这样就不算拿走。',
          '回来后我买了一个暖黄的灯泡，装在阳台。天黑时我把它打开，光落在晾衣绳上，落在花盆上，落在一只路过野猫的眼睛里。猫停了一下，看了我一眼，走了。我忽然觉得，它大概是替谁来看我的。也许是老周，也许是扫街的老人，也许是那个隔着窗骂我的母亲——她如今在电话里只说一切都好，不说想我。我把灯留着不关，回屋睡了，半夜醒来去看，灯还亮着，猫没有再来，光里坐着一些我说不出名字的东西。',
          '朋友问我，一盏灯而已，值得写这么多字吗。我想了想，说值得。因为灯亮起来的那一刻，整条巷子都回来了：糖粥的甜气、踩水的骂声、扫不尽的槐花、竹椅上掉落的蒲扇，它们挤在一团软光里，不说话，也不走。朋友笑我矫情，我也不辩。有些东西只能矫情地留着，正经地留，是留不住的；就像那口铜锅，正经地卖，就真卖了。我如今写下来，也不过是想给它们再点一盏灯，字是灯罩，灰是岁月，光软一点，它们就坐得稳一点。',
          '我知道它们迟早会淡，像所有被记得的事一样。记忆不是仓库，是灯罩上的灰，擦一次薄一层，不擦又积起来，积到后来，光就透不出来了。所以我偶尔写一点，不为发表，不为给谁看，只为在灰积厚之前，把光再拨亮一次。拨亮的时候，巷子里的人便都抬起头来看我一眼，像当年我站在灯下，他们隔着窗看我一样。这一眼很短，短到不足以称为重逢，却足够让我确认：他们还在，我也还在，我们之间那条巷子，虽然拆了，却还没有断。',
          '灯还亮着。今夜风大，阳台上的花盆被吹得轻轻碰响，像谁在巷口放下了一担东西。我起身去关窗，回头看了一眼那团光，忽然不想关了。就让它亮着吧，亮到猫再来，亮到灰积满，亮到我也成了别人记忆里一盏黄昏时分自己亮起来的灯。到那时，但愿也有一个人，怕黑，却愿意在我底下站一会儿，看影子慢慢变淡，舍不得走。而我会隔着窗喊他吃饭，声音穿过晾衣绳上的床单，闷闷的，像隔着一层水——他应一声，并不动，我便也不催，由他站着，由光软着，由这条不存在的巷子，再活一个黄昏。',
        ];
        const paras = SANWEN.slice();
        for (let i = paras.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [paras[i], paras[j]] = [paras[j], paras[i]];
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        let si = 0;
        const ts2 = setInterval(() => {
          if (res.writableEnded || res.destroyed) { clearInterval(ts2); return; }
          if (si >= paras.length) {
            clearInterval(ts2);
            res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: 'stop', delta: {} }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: paras[si++] + '\n\n' } }] })}\n\n`);
        }, 800);
        return;
      }
      if (long) {
        hit('长');
        // 长文流：40 段 × 30 字 ≈ 1200 字，触发文稿卡与置顶摘要
        // 首轮 finish_reason=length 触发「继续生成」；续写请求（历史含长 assistant）以 stop 收尾
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        let i = 0;
        const t = setInterval(() => {
          if (i >= 40) {
            clearInterval(t);
            res.write(`data: ${JSON.stringify({ choices: [{ finish_reason: isContinuation ? 'stop' : 'length', delta: {} }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `第${i++}段：这是一段足够长的正文内容，用于触发文稿卡片与摘要折叠。` } }] })}\n\n`);
        }, 20);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      hit(slow ? '慢' : '默认');
      if (!slow) {
        let i = 0;
        let ti = 0;
        const t = setInterval(() => {
          if (ti < THINK.length) {
            res.write(`data: ${JSON.stringify({ model: stamp, choices: [{ delta: { reasoning_content: THINK[ti++] } }] })}\n\n`);
            return;
          }
          if (i >= MD.length) {
            clearInterval(t);
            res.write(`data: ${JSON.stringify({ model: stamp, choices: [], usage: { prompt_tokens: 123, completion_tokens: 45, total_tokens: 168 } })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
            return;
          }
          res.write(`data: ${JSON.stringify({ model: stamp, choices: [{ delta: { content: MD[i++] } }] })}\n\n`);
        }, 30);
        return;
      }
      let i = 0;
      let ti = 0;
      const t = setInterval(() => {
        if (ti < 8) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `慢思考${ti++} ` } }] })}\n\n`);
          return;
        }
        if (i >= 20) {
          clearInterval(t);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `块${i++} ` } }] })}\n\n`);
      }, 150);
    });
    return;
  }
  if (req.url.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // 两个模型：供 e2e 断言「获取后全量展示 / 过滤命中单个 / 获取清空模型框」
    res.end(JSON.stringify({ data: [{ id: 'mock-model' }, { id: 'mock-model-pro' }] }));
    return;
  }
  // DeepSeek 余额查询：mock 返回与官方一致的结构
  if (req.url.endsWith('/user/balance')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '88.00', granted_balance: '8.00', topped_up_balance: '80.00' }],
    }));
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(8791, '127.0.0.1', () => console.log('MOCK SERVER ON 8791'));
