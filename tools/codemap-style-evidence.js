// tools/codemap-style-evidence.js — 「styles.css 分节索引」的标签白名单（纯数据）
//
// 历史：这张表原是「行号锚点的证据表」（check-codemap 的 A4 与 fix-codemap-lines 共用，
// 每条 label + must 特征正则，验「must 命中的第一行 = 锚点该指的行」）。
// 2026-12「行号锚点退役」（CODEMAP 陷阱 100）后 A4 整体删除，本表改当**删号/防回流白名单**用：
// styles 分节索引是散文与锚点混排（「清单第 7 条」「成功 4s」「批次 14」与真锚点同形），
// 中文标签形状**只认这里登记过的 label** —— fix-codemap-lines --strip 按它删行号，
// check-codemap 的 I 段按它拦回流；表外的中文标签数字一律不猜（诚实边界，同旧 A3）。
// must 字段保留作历史证据（「这个标签指的是哪条分节注释/规则行」），不再参与判定。
// 新增 styles 分节锚点时：文档里写标签名（不带行号），并把标签补进这张表。
module.exports = [
  { label: '[hidden] 显式兜底', must: '^\\[hidden\\]' },
  { label: '悬浮工具层', must: '^/\\* -+ 悬浮工具层' },
  { label: '轮次容器', must: '^/\\* -+ 轮次容器' },
  { label: '主区/消息', must: '^/\\* -+ 主区' },
  { label: '.msg-meta', must: '^\\.msg-meta \\{' },
  { label: '.meta-model', must: '^\\.meta-model \\{' },
  { label: '.is-unknown', must: '^\\.meta-model\\.is-unknown' },
  { label: '.is-inferred', must: '^\\.meta-model\\.is-inferred' },
  { label: '.meta-route', must: '^\\.meta-route \\{' },
  { label: '.img-missing', must: '^\\.img-missing \\{' },
  { label: '.migration-notice', must: '^\\.migration-notice' },
  { label: '输入区', must: '^/\\* -+ 输入区' },
  { label: '.composer-warn', must: '^\\.composer-warn \\{' },
  { label: '工具确认条', must: '^/\\* 工具调用确认条' },
  { label: '.tool-confirm-warn', must: '^\\.tool-confirm-warn \\{' },
  { label: '.tool-confirm-note', must: '^\\.tool-confirm-note \\{' },
  { label: '模型 pill 幽灵钮', must: '^/\\* 模型名幽灵钮' },
  { label: '自动选模型开关', must: '^/\\* 自动选模型开关' },
  { label: '选项芯片', must: '^/\\* -+ 选项芯片' },
  { label: '键盘焦点环名单', must: '^#attach-btn:focus-visible' },
  { label: '设置对话框', must: '^dialog form \\{' },
  { label: '分组卡', must: '^\\.set-group \\{' },
  { label: '#settings-advanced', must: '^\\.set-group, #settings-advanced' },
  { label: 'Provider 管理', must: '^/\\* -+ Provider 管理' },
  { label: '图片大图', must: '^/\\* -+ 图片大图' },
  { label: '右键菜单', must: '^#ctx-menu \\{' },
  { label: '提示条', must: '^#undo-toast, #toast \\{' },
  { label: 'tool-run-bar', must: '^\\.tool-run-bar \\{' },
  { label: '`dialog .hint.err`', must: '^dialog \\.hint\\.err \\{' },
];