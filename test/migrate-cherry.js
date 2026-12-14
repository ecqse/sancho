// migrate-cherry.js — 把 Cherry Studio 的会话迁移成 Sancho 导入格式
// 用法：node test/migrate-cherry.js [cherryDataDir] [outFile] [kind]
//   默认 cherryDataDir = %APPDATA%\CherryStudio\Data
//   默认 outFile = test\cherry-export\sancho-sessions.json（数组，Sancho 导入支持批量）
//   kind = all（默认，普通聊天+Agent 会话）| chat（仅普通聊天）| agent（仅 Agent 会话）
// 只读 Cherry 数据库，不改动它。图片从 Data\Files 读成 dataUrl 内嵌；文件缺失则跳过该图。
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const cherryDir = process.argv[2] || path.join(process.env.APPDATA, 'CherryStudio', 'Data');
const outFile = process.argv[3] || path.join(__dirname, 'cherry-export', 'sancho-sessions.json');
const kind = process.argv[4] || 'all';

const db = new DatabaseSync(path.join(cherryDir, 'cherrystudio.sqlite'), { readOnly: true });
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

function fileToDataUrl(fileUrl) {
  try {
    const p = decodeURIComponent(fileUrl.replace(/^file:\/\/\//, '').replace(/\//g, path.sep));
    if (!fs.existsSync(p)) return null;
    const ext = path.extname(p).toLowerCase();
    const mime = MIME[ext] || 'image/png';
    return `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`;
  } catch {
    return null;
  }
}

// 把 Cherry 的 parts 数组转成 Sancho 消息；返回 null 表示空回合不迁
function partsToMessage(role, parts, createdAt) {
  if (role === 'user') {
    const content = [];
    for (const p of parts) {
      if (p.type === 'text' && p.text) content.push({ type: 'text', text: p.text });
      else if (p.type === 'file' && /image\//.test(p.mediaType || '')) {
        const url = fileToDataUrl(p.url || '');
        if (url) content.push({ type: 'image_url', image_url: { url } });
      }
    }
    if (!content.length) return null;
    return {
      id: crypto.randomUUID(),
      role: 'user',
      createdAt,
      content: content.length === 1 && content[0].type === 'text' ? content[0].text : content,
    };
  }
  if (role === 'assistant') {
    const text = parts.filter((p) => p.type === 'text' && p.text).map((p) => p.text).join('\n\n');
    const reasoning = parts.filter((p) => p.type === 'reasoning' && p.text).map((p) => p.text).join('\n');
    // Agent 会话的工具调用记录：折成一行标记保留痕迹，不丢上下文线索
    const toolNotes = parts
      .filter((p) => p.type === 'dynamic-tool')
      .map((p) => `> 工具调用：${(p.toolName || p.name || (p.toolCall && p.toolCall.toolName) || 'unknown')}`)
      .join('\n');
    const body = [text, toolNotes].filter(Boolean).join('\n\n');
    if (!body && !reasoning) return null; // 空回合（如被中断的）不迁
    return {
      id: crypto.randomUUID(),
      role: 'assistant',
      createdAt,
      content: body,
      reasoning: reasoning || undefined,
      stopped: false,
      error: null,
    };
  }
  return null;
}

const sessions = [];

// 1) 普通聊天：topic + message
const topics = kind === 'agent' ? [] : db.prepare('SELECT id, name, created_at, updated_at FROM topic WHERE deleted_at IS NULL').all();
const msgStmt = db.prepare('SELECT role, data, created_at FROM message WHERE topic_id = ? AND deleted_at IS NULL ORDER BY created_at');
for (const t of topics) {
  const messages = [];
  for (const r of msgStmt.all(t.id)) {
    if (r.role === 'root') continue;
    let d = {};
    try { d = JSON.parse(r.data || '{}'); } catch { continue; }
    const m = partsToMessage(r.role, d.parts || [], r.created_at);
    if (m) messages.push(m);
  }
  if (!messages.length) continue;
  sessions.push({
    id: crypto.randomUUID(),
    title: t.name || '未命名会话',
    createdAt: t.created_at,
    updatedAt: t.updated_at || t.created_at,
    messages,
  });
}

// 2) Agent 会话：agent_session + agent_session_message（Cherry 小助手/自建 Agent 的对话）
let agentCount = 0;
try {
  const agentSessions = kind === 'chat' ? [] : db.prepare('SELECT id, name, created_at, updated_at FROM agent_session').all();
  const agentMsgStmt = db.prepare('SELECT role, data, created_at FROM agent_session_message WHERE session_id = ? ORDER BY created_at');
  for (const t of agentSessions) {
    const messages = [];
    for (const r of agentMsgStmt.all(t.id)) {
      let d = {};
      try { d = JSON.parse(r.data || '{}'); } catch { continue; }
      const m = partsToMessage(r.role, d.parts || [], r.created_at);
      if (m) messages.push(m);
    }
    if (!messages.length) continue;
    sessions.push({
      id: crypto.randomUUID(),
      title: (t.name || '未命名 Agent 会话'),
      createdAt: t.created_at,
      updatedAt: t.updated_at || t.created_at,
      messages,
    });
    agentCount++;
  }
} catch (e) {
  console.log('Agent 会话表读取跳过：', e.message);
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(sessions, null, 2), 'utf8');
const totalMsgs = sessions.reduce((s, x) => s + x.messages.length, 0);
console.log(`迁移完成（kind=${kind}）：${sessions.length} 个会话 / ${totalMsgs} 条消息（其中 Agent 会话 ${agentCount} 个）→ ${outFile}`);
for (const s of sessions) console.log('  -', s.title.slice(0, 40), `(${s.messages.length} 条)`);
console.log('在 Sancho 里点侧栏「导入会话」选这个文件即可（支持批量数组）。');
