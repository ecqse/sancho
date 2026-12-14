// tools/codemap-style-evidence.js — 「styles.css 分节索引」锚点的证据表（check-codemap 的 A4 段与
// fix-codemap-lines 共用这一份，避免两处各抄一套）。
//
// 为什么需要这张表：功能索引的锚点是「符号 → 顶层定义行」，能机械重算；而分节索引的锚点是
// 「这个东西 → 它在 styles.css 的第几行」 —— 这里既没有函数定义、也没有可枚举的符号表，
// 于是这一节长期**无人管**：2026-09 实测 26 条里 **24 条是错的**（偏移 1~59 行，16 条挤在 9~14 这条窄带里；
// 只有 `[hidden] 显式兜底 61` 与 `设置对话框 1479` 本来是对的）——
// 主区/消息 365→372、
// 输入区 804→824、选项芯片 1044→1054、Provider 管理 1616→1628、图片大图 1682→1696 ……），
// 而 A 段的宽判据（±20 行内**出现过**这个名字）与 A3（只认区间 / 反引号两种形状）都报不出来 ——
// 照锚点跳过去会落在**别的分节**的属性行上（1734 那种「颜色值」谁也不会当成图片大图）。
//
// 判据：每条给一个**特征正则**（must），要求它命中的**第一行**就是锚点该指的那一行 ——
//   分节标签 → 那条 `/* ---------- 分节 ---------- */` 注释；
//   选择器 / UI 元素 → 标签自己的规则行（或它前面那句说明注释）。
// check 拿它比对（容差 ±5，留给「指注释还是指首条规则」这点选择），fix 拿它重算（写成命中行）。
//
// 纪律：表里没有的锚点**不算「都查过了」** —— 概要里会单独报条数。本仓当前没进表的是
// `统一按压反馈 ~137`（带 `~` 的近似值，规则是一长串逗号选择器的中段）与两个**区间**
// （`设计变量 4-57`、`隐私与本地数据 1511-1588`，后者由 A3 的 RANGE_EVIDENCE 管）。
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
  /* 2026-10-26 补：这两条此前**不在表里**，于是长住在「另有 14 条没进证据表」的名单里 ——
     每次 check 都报一条 BAD，而 fix 只认表里的条目，谁也修不掉。判据取「规则行本身」。 */
  { label: 'tool-run-bar', must: '^\\.tool-run-bar \\{' },
  { label: '`dialog .hint.err`', must: '^dialog \\.hint\\.err \\{' },
];
