// patch-parallel.js — 一次性改造：渲染层单流 → 多会话并行流
// 全部替换先断言存在再改，任一失败即整体不写盘（原子）
const fs = require('fs');
const F = 'src/renderer/app.js';
let src = fs.readFileSync(F, 'utf8');
const orig = src;
const log = [];
let fail = 0;

function rep(label, from, to) {
  const n = src.split(from).length - 1;
  if (n !== 1) { console.log('FAIL [' + label + '] 命中 ' + n + ' 次（应 1）'); fail++; return; }
  src = src.replace(from, to);
  log.push(label);
}

// ---------- 1. state：单例 streaming → 多流 Map + 兼容 getter ----------
rep('state.streams', `const state = {
  settings: null,
  sessions: [], // 已持久化会话
  draft: null, // 尚未发出第一条消息的新会话（不落盘）
  activeId: null,
  streaming: null, // { requestId, sessionId, messageId, buf, dirty, lastHl, toolCalls }
  attachments: [], // [{ name, dataUrl }]
  modelList: null, // 缓存的模型 ID 列表，供输入框 pill 下拉复用
  providerModels: {}, // { providerId: [modelId, ...] }：按 provider 缓存模型列表
  toolCalls: [], // 当前待确认的工具调用列表
};`, `const state = {
  settings: null,
  sessions: [], // 已持久化会话
  draft: null, // 尚未发出第一条消息的新会话（不落盘）
  activeId: null,
  // 多任务并行：每个会话各自一条流，互不打断。
  // streams 按 sessionId 索引（视图判定用），streamsById 按 requestId 索引（事件路由用）
  streams: new Map(),
  streamsById: new Map(),
  attachments: [], // [{ name, dataUrl }]
  modelList: null, // 缓存的模型 ID 列表，供输入框 pill 下拉复用
  providerModels: {}, // { providerId: [modelId, ...] }：按 provider 缓存模型列表
};

// 兼容层：老代码里的 state.streaming 一律解读为「当前视图会话的那条流」。
// 这样守卫（send 前判空）、风车模式、滚动跟随、流式轮强制展开等逻辑天然按会话隔离，
// 无需逐处改写；真正需要跨会话的地方（事件路由/tick）走 streamsById 显式查。
Object.defineProperty(state, 'streaming', {
  configurable: true,
  get() {
    const sid = state.draft ? state.draft.id : state.activeId;
    return (sid && state.streams.get(sid)) || null;
  },
  set(v) {
    if (!v) return; // 清理由 removeStream 负责；置 null 的老写法在此忽略
    addStream(v);
  },
});

function addStream(st) {
  state.streams.set(st.sessionId, st);
  state.streamsById.set(st.requestId, st);
}

function removeStream(st) {
  if (!st) return;
  if (state.streams.get(st.sessionId) === st) state.streams.delete(st.sessionId);
  state.streamsById.delete(st.requestId);
}

// 当前视图会话 id（与 activeSession() 同源）
function activeSessionId() {
  return state.draft ? state.draft.id : state.activeId;
}`);

// ---------- 2. beginStream：注册进 Map ----------
rep('beginStream.addStream', `  state.streaming = {
    requestId, sessionId: sess.id, messageId: aiMsgId,`, `  addStream({
    requestId, sessionId: sess.id, messageId: aiMsgId,`);
rep('beginStream.close', `    follow: true, // 粘性跟随：流式期间默认跟底，用户主动上滚才关闭
  };
  setSendMode('stop');`, `    follow: true, // 粘性跟随：流式期间默认跟底，用户主动上滚才关闭
    toolCalls: [], // 本条流的待确认工具（并行时各会话互不干扰）
    toolRound: 0, toolMaxRounds: 48,
  });
  setSendMode('stop');
  renderSidebar(); // 侧栏立刻亮起该会话的运行指示`);

// ---------- 3. finalizeStream：按 requestId 路由，非活跃会话不动 DOM ----------
rep('finalizeStream.head', `function finalizeStream(payload, isError) {
  const st = state.streaming;
  if (!st || st.requestId !== payload.requestId) return;
  clearToolConfirmUI(); // 流一旦结束（含异常），确认态必须释放`, `function finalizeStream(payload, isError) {
  // 并行改造：事件按 requestId 路由到对应流，与「用户此刻在看哪个会话」无关
  const st = state.streamsById.get(payload.requestId);
  if (!st) return;
  const wasActive = st.sessionId === activeSessionId();
  if (wasActive) clearToolConfirmUI(); // 流一旦结束（含异常），确认态必须释放`);
rep('finalizeStream.tail', `  state.streaming = null;
  setSendMode('send');
  if (sess && sess.id === (state.draft ? state.draft.id : state.activeId)) {
    renderMessages(); // 整条重渲染：此时统一做代码高亮（流式期间不做）
    maybeScroll(true);
  }
  // 手动停止的不闪（用户刚按过键，人就在屏幕前）；正常完成与出错都闪，提醒正在干别的事的用户
  if (!payload.aborted) flashAttention();
  saveNow();
}`, `  removeStream(st);
  renderSidebar(); // 运行指示熄灭
  if (wasActive) {
    setSendMode('send');
    renderMessages(); // 整条重渲染：此时统一做代码高亮（流式期间不做）
    maybeScroll(true);
  }
  // 手动停止的不闪（用户刚按过键，人就在屏幕前）；正常完成与出错都闪，提醒正在干别的事的用户
  // 并行下后台会话跑完同样要提醒——用户可能正在 Sancho 里看另一个会话，也可能在干别的
  if (!payload.aborted) flashAttention();
  saveNow();
}`);

// ---------- 4. 事件路由：onThink / onChunk / onToolCall / onToolResults ----------
rep('onThink', `window.api.onThink((p) => {
  const st = state.streaming;
  if (!st || st.requestId !== p.requestId) return;`, `window.api.onThink((p) => {
  const st = state.streamsById.get(p.requestId);
  if (!st) return;`);
rep('onChunk', `window.api.onChunk((p) => {
  const st = state.streaming;
  if (!st || st.requestId !== p.requestId) return;`, `window.api.onChunk((p) => {
  const st = state.streamsById.get(p.requestId);
  if (!st) return;`);
rep('onToolCall', `window.api.onToolCall((p) => {
  const st = state.streaming;
  if (!st || st.requestId !== p.requestId) return;
  state.toolCalls = p.toolCalls;
  state.toolRound = p.round || 1; // 工具轮次可视化：确认条与卡片显示 n/上限
  state.toolMaxRounds = p.maxRounds || 48; // 兜底值需与 chat-service.js MAX_TOOL_ROUNDS 一致
  // 落盘 tool_calls：否则工具轮在历史里是空 assistant 回合，下轮模型会困惑并复述
  const sess = state.sessions.find((x) => x.id === st.sessionId);
  const msg = sess && sess.messages.find((m) => m.id === st.messageId);
  if (msg) {
    msg.tool_calls = p.toolCalls;
    msg.toolRound = state.toolRound;
    msg.toolMax = state.toolMaxRounds;
  }
  disableInput(true); // 先锁；renderToolConfirmBar 全只读时会立即提交并释放
  renderToolConfirmBar();
});`, `window.api.onToolCall((p) => {
  const st = state.streamsById.get(p.requestId);
  if (!st) return;
  st.toolCalls = p.toolCalls;
  st.toolRound = p.round || 1; // 工具轮次可视化：确认条与卡片显示 n/上限
  st.toolMaxRounds = p.maxRounds || 48; // 兜底值需与 chat-service.js MAX_TOOL_ROUNDS 一致
  // 落盘 tool_calls：否则工具轮在历史里是空 assistant 回合，下轮模型会困惑并复述
  const sess = state.sessions.find((x) => x.id === st.sessionId);
  const msg = sess && sess.messages.find((m) => m.id === st.messageId);
  if (msg) {
    msg.tool_calls = p.toolCalls;
    msg.toolRound = st.toolRound;
    msg.toolMax = st.toolMaxRounds;
  }
  scheduleSave();
  // 并行：只有该会话正在被看着才弹确认条；后台会话转为「待确认」标记 + 任务栏提醒
  if (st.sessionId === activeSessionId()) {
    disableInput(true); // 先锁；renderToolConfirmBar 全只读时会立即提交并释放
    renderToolConfirmBar();
  } else {
    renderSidebar();
    flashAttention();
  }
});`);
rep('onToolResults', `window.api.onToolResults((p) => {
  const st = state.streaming;
  if (!st || st.requestId !== p.requestId) return;`, `window.api.onToolResults((p) => {
  const st = state.streamsById.get(p.requestId);
  if (!st) return;`);

// ---------- 5. stopSend / clearToolConfirmUI / 工具确认：toolCalls 挂到流上 ----------
rep('stopSend', `function stopSend() {
  const st = state.streaming;
  if (!st) return;
  window.api.chatStop(st.requestId); // 主进程删 toolContexts，防止暂停点被续跑
  // 工具确认期没有活的 fetch：主进程 abort 不到任何东西，风车必须本地收尾
  if (state.toolCalls && state.toolCalls.length) {`, `function stopSend() {
  const st = state.streaming; // 当前视图会话的流：风车只停你正在看的这一条
  if (!st) return;
  window.api.chatStop(st.requestId); // 主进程删 toolContexts，防止暂停点被续跑
  // 工具确认期没有活的 fetch：主进程 abort 不到任何东西，风车必须本地收尾
  if (st.toolCalls && st.toolCalls.length) {`);
rep('clearToolConfirmUI', `function clearToolConfirmUI() {
  const bar = document.querySelector('.tool-confirm-bar');
  if (bar) bar.remove();
  state.toolCalls = [];
  disableInput(false);
}`, `function clearToolConfirmUI() {
  const bar = document.querySelector('.tool-confirm-bar');
  if (bar) bar.remove();
  // 只清当前视图会话的待决项：后台会话的确认请求要留着，等用户切回去再弹
  const st = state.streaming;
  if (st) st.toolCalls = [];
  disableInput(false);
}`);
rep('renderToolConfirmBar.head', `function renderToolConfirmBar() {
  const old = document.querySelector('.tool-confirm-bar');
  if (old) old.remove();

  if (!state.toolCalls || state.toolCalls.length === 0) return;`, `function renderToolConfirmBar() {
  const old = document.querySelector('.tool-confirm-bar');
  if (old) old.remove();

  const st = state.streaming;
  const calls = (st && st.toolCalls) || [];
  if (!calls.length) return;`);
rep('renderToolConfirmBar.round', `  barHead.textContent = \`工具调用 · 第 \${state.toolRound || 1}\${state.toolMaxRounds ? '/' + state.toolMaxRounds : ''} 轮\`;`, `  barHead.textContent = \`工具调用 · 第 \${(st && st.toolRound) || 1}\${st && st.toolMaxRounds ? '/' + st.toolMaxRounds : ''} 轮\`;`);
rep('renderToolConfirmBar.trust', `  const trustSess = state.streaming && state.sessions.find((x) => x.id === state.streaming.sessionId);
  state.toolCalls.forEach((tc, idx) => {`, `  const trustSess = st && state.sessions.find((x) => x.id === st.sessionId);
  calls.forEach((tc, idx) => {`);
rep('renderToolConfirmBar.allBtn', `  if (state.toolCalls.filter((t) => t.decision === null).length > 1) {
    const all = document.createElement('button');
    all.className = 'btn-allow btn-allow-all';
    all.textContent = '全部允许';
    all.addEventListener('click', () => {
      state.toolCalls.forEach((t) => { if (t.decision === null) t.decision = true; });
      submitToolDecisions();
    });`, `  if (calls.filter((t) => t.decision === null).length > 1) {
    const all = document.createElement('button');
    all.className = 'btn-allow btn-allow-all';
    all.textContent = '全部允许';
    all.addEventListener('click', () => {
      calls.forEach((t) => { if (t.decision === null) t.decision = true; });
      submitToolDecisions();
    });`);
rep('renderToolConfirmBar.autoSubmit', `  if (state.toolCalls.every((t) => t.decision !== null)) {`, `  if (calls.every((t) => t.decision !== null)) {`);
rep('decideTool', `function decideTool(idx, approve) {
  const tc = state.toolCalls[idx];
  if (!tc || tc.decision !== null) return;
  tc.decision = approve;
  if (state.toolCalls.every((t) => t.decision !== null)) submitToolDecisions();
  else renderToolConfirmBar();
}`, `function decideTool(idx, approve) {
  const st = state.streaming;
  const calls = (st && st.toolCalls) || [];
  const tc = calls[idx];
  if (!tc || tc.decision !== null) return;
  tc.decision = approve;
  if (calls.every((t) => t.decision !== null)) submitToolDecisions();
  else renderToolConfirmBar();
}`);
rep('submitToolDecisions', `function submitToolDecisions() {
  const st = state.streaming;
  const results = state.toolCalls.map((t) => ({`, `function submitToolDecisions() {
  const st = state.streaming;
  if (!st) return;
  const results = (st.toolCalls || []).map((t) => ({`);
rep('watchdog', `function confirmBarWatchdog() {
  const bar = document.querySelector('.tool-confirm-bar');
  if (!bar) return;
  const st = state.streaming;
  const calls = state.toolCalls || [];`, `function confirmBarWatchdog() {
  const bar = document.querySelector('.tool-confirm-bar');
  if (!bar) return;
  const st = state.streaming;
  const calls = (st && st.toolCalls) || [];`);

// ---------- 6. switchSession：切走不打断，切回自动补弹确认条 ----------
rep('switchSession', `function switchSession(id) {
  const cur = activeSession();
  if (cur && cur.id === id) return;
  if (state.streaming) {
    if (!confirm('当前正在生成回答，切换会话将停止生成。继续？')) return;
    window.api.chatStop(state.streaming.requestId);
  }
  clearToolConfirmUI(); // 切走时释放确认态与输入锁，不带到新会话
  if (state.draft && state.draft.messages.length === 0) state.draft = null; // 空草稿丢弃
  state.draft = null;
  state.activeId = id;
  renderSidebar();
  renderMessages();
}`, `function switchSession(id) {
  const cur = activeSession();
  if (cur && cur.id === id) return;
  // 并行改造：切走不再打断生成——原会话在后台继续跑，跑完侧栏指示熄灭并闪任务栏
  clearToolConfirmUI(); // 只摘掉确认条 DOM，不动后台流自己的待决项
  if (state.draft && state.draft.messages.length === 0) state.draft = null; // 空草稿丢弃
  state.draft = null;
  state.activeId = id;
  renderSidebar();
  renderMessages();
  // 切到一个正等你点确认的会话：立刻补弹确认条（它之前只在侧栏亮着标记）
  const st = state.streaming;
  if (st && st.toolCalls && st.toolCalls.some((t) => t.decision === null)) {
    disableInput(true);
    renderToolConfirmBar();
  } else {
    setSendMode(st ? 'stop' : 'send');
    disableInput(false);
  }
}`);

// ---------- 7. renderSidebar：运行中 / 待确认 指示 ----------
rep('renderSidebar.mark', `    item.dataset.sid = s.id;
    item.textContent = s.title || '新对话';
    item.addEventListener('click', () => {`, `    item.dataset.sid = s.id;
    item.textContent = s.title || '新对话';
    // 并行指示：待你点确认 > 正在跑。收起面板只留 rail 时靠这个知道哪个会话在动
    const run = state.streams.get(s.id);
    if (run) {
      const waiting = (run.toolCalls || []).some((t) => t.decision === null);
      const dot = document.createElement('span');
      dot.className = waiting ? 'run-dot wait' : 'run-dot';
      dot.setAttribute('aria-label', waiting ? '等待你确认工具调用' : '正在生成');
      item.appendChild(dot);
      if (waiting) item.classList.add('needs-you');
    }
    item.addEventListener('click', () => {`);

// ---------- 8. tick：遍历所有流；非活跃只推缓冲不动 DOM ----------
rep('tick', `function tick(ts) {
  confirmBarWatchdog();
  const st = state.streaming;
  if (!st) {
    requestAnimationFrame(tick);
    return;
  }
  if (!st.startTs) st.startTs = ts;
  if (st.phase === 'ind') {
    const sec = Math.floor((ts - st.startTs) / 1000);
    if (sec !== st.lastSec) {
      st.lastSec = sec;
      paintThinkingInd(sec);
    }
    requestAnimationFrame(tick);
    return;
  }
  const dt = st.lastTs ? Math.min(50, ts - st.lastTs) : 16;
  st.lastTs = ts;
  const hasPending = st.dirty || st.shown.length < st.buf.length || st.thinkShown.length < st.thinkBuf.length;
  if (hasPending) {
    if (st.stallTs) { st.stallTs = 0; removeStallInd(); } // 数据恢复：撤掉"仍在接收"指示
    st.dirty = false;
    const tRemain = st.thinkBuf.length - st.thinkShown.length;
    if (tRemain > 0) st.thinkShown = st.thinkBuf.slice(0, st.thinkShown.length + Math.max(1, Math.round((dt / 1000) * 1200)));
    const remaining = st.buf.length - st.shown.length;
    if (remaining > 0) st.shown = st.buf.slice(0, st.shown.length + Math.max(2, Math.round((dt / 1000) * 1400)));
    updateStreamingNode();
    maybeScroll(false); // 流式跟随：指数趋近底部，不走缓动动画
  } else {
    // 无新字：记录静默起点；静默超 2s 显示"未完成·仍在接收"，防止把卡顿误认为输出完毕
    if (!st.stallTs) st.stallTs = ts;
    const quiet = Math.floor((ts - st.stallTs) / 1000);
    if (quiet >= 2) paintStallInd(quiet);
  }
  requestAnimationFrame(tick);
}`, `// 并行 tick：所有会话的流同时推进。
// 吐字缓冲（shown/thinkShown）对所有流都推进——这是纯字符串切片，成本极低；
// 但 DOM 更新与滚动跟随只对「当前看着的那条」做，后台流切回来时内容已是最新，无需补渲染。
function tick(ts) {
  confirmBarWatchdog();
  if (state.streams.size) {
    const actId = activeSessionId();
    for (const st of state.streams.values()) {
      advanceStream(st, ts, st.sessionId === actId);
    }
  }
  requestAnimationFrame(tick);
}

function advanceStream(st, ts, isActive) {
  if (!st.startTs) st.startTs = ts;
  if (st.phase === 'ind') {
    const sec = Math.floor((ts - st.startTs) / 1000);
    if (sec !== st.lastSec) {
      st.lastSec = sec;
      if (isActive) paintThinkingInd(st, sec);
    }
    return;
  }
  const dt = st.lastTs ? Math.min(50, ts - st.lastTs) : 16;
  st.lastTs = ts;
  const hasPending = st.dirty || st.shown.length < st.buf.length || st.thinkShown.length < st.thinkBuf.length;
  if (hasPending) {
    if (st.stallTs) { st.stallTs = 0; if (isActive) removeStallInd(); } // 数据恢复：撤掉"仍在接收"指示
    st.dirty = false;
    const tRemain = st.thinkBuf.length - st.thinkShown.length;
    if (tRemain > 0) st.thinkShown = st.thinkBuf.slice(0, st.thinkShown.length + Math.max(1, Math.round((dt / 1000) * 1200)));
    const remaining = st.buf.length - st.shown.length;
    if (remaining > 0) st.shown = st.buf.slice(0, st.shown.length + Math.max(2, Math.round((dt / 1000) * 1400)));
    if (isActive) {
      updateStreamingNode(st);
      maybeScroll(false); // 流式跟随：指数趋近底部，不走缓动动画
    }
  } else if (isActive) {
    // 无新字：记录静默起点；静默超 2s 显示"未完成·仍在接收"，防止把卡顿误认为输出完毕
    if (!st.stallTs) st.stallTs = ts;
    const quiet = Math.floor((ts - st.stallTs) / 1000);
    if (quiet >= 2) paintStallInd(st, quiet);
  }
}`);

// ---------- 9. 三个渲染函数改为显式接收 st ----------
rep('updateStreamingNode.sig', `function updateStreamingNode() {
  const st = state.streaming;
  if (!st) return;`, `function updateStreamingNode(stArg) {
  const st = stArg || state.streaming;
  if (!st) return;`);
rep('paintThinkingInd.sig', `function paintThinkingInd(sec) {
  const st = state.streaming;
  const wrap = document.querySelector(\`[data-mid="\${st.messageId}"]\`);`, `function paintThinkingInd(st, sec) {
  const wrap = st && document.querySelector(\`[data-mid="\${st.messageId}"]\`);`);
rep('paintStallInd.sig', `function paintStallInd(sec) {
  const st = state.streaming;
  if (!st || document.querySelector('.tool-confirm-bar')) return;`, `function paintStallInd(st, sec) {
  if (!st || document.querySelector('.tool-confirm-bar')) return;`);

// ---------- 10. 删除会话时连带清理它的流 ----------
rep('softDelete.stream', `function softDelete(sess) {`, `function softDelete(sess) {
  // 并行：删会话要连带停掉它的后台流，否则孤儿流跑完往已删会话里写
  const run = state.streams.get(sess.id);
  if (run) { window.api.chatStop(run.requestId); removeStream(run); }`);

if (fail) { console.log('\n有 ' + fail + ' 处替换失败，未写盘。已成功匹配 ' + log.length + ' 处。'); process.exit(1); }
fs.writeFileSync(F, src, 'utf8');
console.log('已写盘 ' + F + '，完成 ' + log.length + ' 处替换：');
log.forEach((l) => console.log('  ✓ ' + l));
console.log('\n剩余 state.streaming 引用（应只剩 getter 语义正确的读取）：');
src.split('\n').forEach((l, i) => { if (/state\.streaming/.test(l)) console.log('  ' + (i + 1) + ': ' + l.trim().slice(0, 92)); });
console.log('\n剩余 state.toolCalls 引用（应为 0）：');
const tc = src.split('\n').filter((l) => /state\.toolCalls/.test(l));
console.log('  ' + tc.length + ' 处');
