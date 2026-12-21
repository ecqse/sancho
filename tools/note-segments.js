// tools/note-segments.js — 档案「段」的切分真源（纯函数，无 IO）
//
// 为什么单独一份：note.js 按段取回、test-note-tool.js 找夹具、check-codemap.js 的 K 盲区闸
// 三方都要「段」的定义。各抄一份 = 口径漂移只是时间问题（闸门量的段 ≠ 工具取的段，
// 绿了也白绿）。这里只放切分规则，谁要用谁 require —— 改规则只改这一处。
//
// 段 = 标题行自成一「段头」；表格行/列表项（含编号行）连同缩进续行为一段；其余按空行分块。
// 返回 [{ start: 1 起行号, text: 段全文（含换行） }]，空段不产出。
function segments(lines) {
  const segs = [];
  let cur = null;
  const push = () => { if (cur && cur.text.trim()) segs.push(cur); cur = null; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim()) { push(); continue; }
    if (/^#{1,6}\s/.test(l)) { push(); cur = { start: i + 1, text: l }; push(); continue; }
    if (/^(\||[-*]\s|\d+[a-z]?\.\s)/.test(l) || !cur) { push(); cur = { start: i + 1, text: l }; continue; }
    cur.text += '\n' + l; // 普通行/缩进续行都并进当前段
  }
  push();
  return segs;
}

module.exports = { segments };