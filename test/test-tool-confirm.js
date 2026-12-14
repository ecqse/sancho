// test-tool-confirm.js — 工具确认条一族（拆 app.js 第十一刀搬入 tool-confirm.js）的单测
// （纯 node：node test/test-tool-confirm.js）
//
// 测的是**模块本体**（require 直调，不经 app.js）。这一族此前只有 e2e 覆盖（路线图纪律：
// 先补 vm/直调接线测试再搬）——这里钉的全是「错法不报错、但用户拿到的东西不对」的语义：
//   · stillUndecided 只认 null 会对后台到达（undefined）集体装瞎（2026-09-19 实锤）；
//     写成 !t.decision 会把「已拒绝」当未决，看门狗永远清不掉条子；
//   · 全只读批次必须直接提交不入 DOM（闪一帧又消失比不闪更糟）；
//   · 敏感只读降级为需确认（主进程下发的那一位优先；回落 window.SanchoSensitive；坏掉不标记）；
//   · 源码树闸门压住会话信任 + 条子上把原因说出来（静默收紧 = 被读成「信任坏了」）；
//   · toolRespond 抛错也必须释放（确认条卡死比丢一次工具结果严重）；
//   · keepPending 只摘 DOM 保待决（清掉待决 = 停不掉的僵尸流）；
//   · 渲染抛异常 → 兜底三件事 + finally 无条件解锁（看门狗救不了「条子没进 DOM」）；
//   · 撤销信任只回退 byTrustRule，手点过的决定不动。
const path = require('path');
const T = require(path.join(__dirname, '..', 'src', 'renderer', 'tool-confirm.js'));

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line); // 红行同时写 stderr（陷阱 19）
  }
}

/* ---------------- 可控 DOM 桩 ----------------
   教训（第十刀）：innerHTML='' 必须真清空 children；innerHTML=html 时按 class 造出可查的子节点
   （确认条的按钮绑定走 querySelectorAll('.btn-allow')，桩必须能查到）。 */
function el(tag) {
  const node = {
    tagName: tag, children: [], parentNode: null, hidden: false, textContent: '', value: '',
    disabled: false, className: '', dataset: {}, _attrs: {}, _handlers: {}, _html: '',
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); }, remove(c) { this._set.delete(c); },
      contains(c) { return this._set.has(c); },
      toggle(c) { this._set.has(c) ? this._set.delete(c) : this._set.add(c); },
    },
    setAttribute(k, v) { this._attrs[k] = v; if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = v; },
    getAttribute(k) { return this._attrs[k]; },
    appendChild(ch) { ch.parentNode = node; node.children.push(ch); return ch; },
    get firstElementChild() { return node.children[0] || null; },
    insertBefore(ch, ref) {
      ch.parentNode = node;
      const i = ref ? node.children.indexOf(ref) : -1;
      if (i >= 0) node.children.splice(i, 0, ch); else node.children.push(ch);
      return ch;
    },
    remove() { if (node.parentNode) { const i = node.parentNode.children.indexOf(node); if (i >= 0) node.parentNode.children.splice(i, 1); node.parentNode = null; } },
    addEventListener(type, fn) { (node._handlers[type] = node._handlers[type] || []).push(fn); },
    fire(type, ev) { (node._handlers[type] || []).forEach((fn) => fn(ev || {})); },
    _all() { const out = []; const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } }; walk(node); return out; },
    _matches(sel) {
      if (sel.startsWith('.')) return node.className.split(/\s+/).includes(sel.slice(1)) || node.classList.contains(sel.slice(1));
      if (sel.startsWith('[data-mid=')) return node._attrs['data-mid'] === sel.slice(10, -2);
      if (sel.startsWith('[data-idx=')) return String(node.dataset.idx) === sel.slice(11, -2);
      return node.tagName === sel;
    },
    querySelector(sel) { return node.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      // 复合选择器 '.tool-confirm-badge.revocable'：逐段都要匹配
      const parts = sel.split(/(?=[.\[])/).filter(Boolean);
      return node._all().filter((n) => parts.every((p) => n._matches(p)));
    },
    set innerHTML(v) {
      node._html = v;
      node.children.length = 0;
      if (v === '') return;
      // 按 class="..." 造子节点（够本族用：按钮/徽标/警告行都要能查到、能点）
      const re = /class="([^"]+)"/g;
      let m;
      while ((m = re.exec(v))) {
        // 标签名取 class 前面最近的那个开标签（input 的勾选框要造成 input，checked 才可赋）
        const before = v.slice(0, m.index);
        const tagM = before.match(/<([a-zA-Z][a-zA-Z0-9]*)[^<>]*$/);
        const ch = el(tagM ? tagM[1] : 'div');
        ch.className = m[1];
        // data-idx 紧随 class 的按钮：抓出来供 decideTool 用
        const after = v.slice(m.index, m.index + 120);
        const di = after.match(/data-idx="(\d+)"/);
        if (di) ch.dataset.idx = di[1];
        if (ch.tagName === 'input') ch.checked = false; // 默认不勾 = 默认拒（第三刀）
        node.appendChild(ch);
      }
    },
    get innerHTML() { return node._html; },
  };
  return node;
}
function makeDom() {
  const composer = el('div');
  // 照真 index.html：#composer > .composer-stack > (line, row)。
  // 确认条必须插在**槽外**上方（composer 的流内、stack 之前）—— 进槽内流会被 inset:0 的线底盖住（2026-12 三修）。
  const stack = el('div'); stack.className = 'composer-stack';
  composer.appendChild(stack);
  const line = el('button'); line.setAttribute('id', 'composer-line');
  stack.appendChild(line);
  const row = el('div'); row.setAttribute('id', 'composer-row');
  stack.appendChild(row);
  const input = el('textarea'); input.setAttribute('id', 'input');
  const sendBtn = el('button'); sendBtn.setAttribute('id', 'send-btn');
  const doc = {
    createElement: (t) => el(t),
    querySelector(sel) {
      if (sel === '#composer-row') return row;
      if (sel === '#input') return input;
      if (sel === '#send-btn') return sendBtn;
      return composer.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) { return composer.querySelectorAll(sel); },
  };
  return { doc, composer, stack, row, line, input, sendBtn };
}
const tc = (id, name, args, decision) => ({ id, function: { name, arguments: args || '{}' }, ...(decision !== undefined ? { decision } : {}) });

/* ---------------- [1] stillUndecided：三态判据 ---------------- */
console.log('\n[1] stillUndecided');
check('null 未决', T.stillUndecided({ decision: null }) === true);
check('undefined 未决（后台到达不走归一 —— 只认 null 会集体装瞎）', T.stillUndecided({}) === true);
check('false 是已拒绝不是未决（判据不能写 !t.decision）', T.stillUndecided({ decision: false }) === false);
check('true 已允许', T.stillUndecided({ decision: true }) === false);

/* ---------------- [2] 源码树闸门 ---------------- */
console.log('\n[2] appSourceRoot / rootsInsideAppSource');
{
  T.configure({ location: { protocol: 'file:', pathname: '/C:/repo/src/renderer/index.html' } });
  check('从本页 URL 反推源码根（去 /C: 前导斜杠）', T.appSourceRoot() === 'C:/repo', T.appSourceRoot());
  check('工作目录=根 → 在源码树里', T.workspaceInsideAppSource('C:\\repo') === true);
  check('test/ 也算（改夹具=改考卷）', T.workspaceInsideAppSource('C:/repo/test') === true);
  check('大小写不敏感（只会多问，方向安全）', T.workspaceInsideAppSource('c:/REPO/src') === true);
  check('树外不算', T.workspaceInsideAppSource('C:/elsewhere') === false);
  check('资料目录也算（批次 36：任何一个可写根）',
    T.rootsInsideAppSource({ workspace: 'C:/elsewhere', materialsDir: 'C:/repo/docs' }) === true);
  check('两根都在树外 → false', T.rootsInsideAppSource({ workspace: 'C:/a', materialsDir: 'C:/b' }) === false);
  T.configure({ location: { protocol: 'file:', pathname: '/C:/x/y/z/page.html' } });
  check('布局变了 → 宁可收紧退成往上三层（不许闸门静默消失）', T.appSourceRoot() === 'C:/x', T.appSourceRoot());
  T.configure({ location: null });
  check('没有 location（纯 node）→ 空串，不抛', T.appSourceRoot() === '');
}

/* ---------------- [3] sensitiveReadOf：三级回落 ---------------- */
console.log('\n[3] sensitiveReadOf');
{
  T.configure({ sensitive: () => ({ looksSensitiveArgs: (a) => String(a).includes('.env') }) });
  const call = tc('t1', 'read_file', '{"path":".env"}');
  check('主进程下发的那一位优先（true）', T.sensitiveReadOf({ sensitiveReads: { t1: true } }, tc('t1', 'read_file', '{"path":"a.txt"}')) === true);
  check('主进程下发 false 也优先（不回落本地表）', T.sensitiveReadOf({ sensitiveReads: { t1: false } }, call) === false);
  check('那一位没到 → 回落 window.SanchoSensitive 同一份表', T.sensitiveReadOf({}, call) === true);
  check('两样都没有 → 不标记', T.sensitiveReadOf({}, tc('t2', 'read_file', '{"path":"a.txt"}')) === false);
  T.configure({ sensitive: () => { throw new Error('坏了'); } });
  check('判定坏掉 → 不标记（不许把确认条整条干掉）', T.sensitiveReadOf({}, call) === false);
  T.configure({ sensitive: () => null });
}

/* ---------------- [4] 渲染：归一 / 只读自动 / 敏感降级 / 信任 / 闸门 ---------------- */
console.log('\n[4] renderToolConfirmBar');
{
  const { doc, composer, row } = makeDom();
  let st = null, sess = { id: 's1', trustEdits: false, messages: [] }, settings = { workspace: 'C:/work' };
  const responded = [];
  let flashes = 0, unlocked = 0;
  T.configure({
    document: doc, location: { protocol: 'file:', pathname: '/C:/repo/src/renderer/index.html' },
    streaming: () => st, sessions: () => [sess], settings: () => settings,
    sensitive: () => null,
    disableInput: (d) => { if (!d) unlocked++; },
    scheduleSave: () => {}, showToast: () => {}, flashAttention: () => { flashes++; },
    escapeHtml: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
    toolRespond: (id, all, results) => responded.push({ id, all, results }),
  });
  // 4a. 纯只读批次：undefined 归一 → 全自动 → 直接提交不入 DOM
  st = { requestId: 'r1', sessionId: 's1', toolCalls: [tc('a', 'read_file'), tc('b', 'list_dir')] };
  const callsA = st.toolCalls; // 提交会清 st.toolCalls（clearToolConfirmUI 语义），断言拿原数组
  T.renderToolConfirmBar();
  check('纯只读：直接提交、条子不入 DOM（不闪一帧）', responded.length === 1 && !doc.querySelector('.tool-confirm-bar'));
  check('提交载荷：全允许 + 逐项 id/name/approve', responded[0].all === true && responded[0].results.length === 2 && responded[0].results[0].approve === true);
  check('undefined 被归一成 true（只读自动）', callsA[0].decision === true);
  // 4b. 混批：run_command 需确认，条子入 DOM、闪任务栏
  responded.length = 0; flashes = 0;
  st = { requestId: 'r2', sessionId: 's1', toolCalls: [tc('a', 'read_file'), tc('c', 'run_command', '{"cmd":"dir"}')] };
  T.renderToolConfirmBar();
  const bar = doc.querySelector('.tool-confirm-bar');
  check('混批：条子插在叠槽之外上方（进槽内流会被 inset:0 的线底拦腰盖住）', !!bar && bar.parentNode === composer && composer.children.indexOf(bar) < composer.children.indexOf(composer.children.find(c => c.className === 'composer-stack')));
  check('真需要人点才闪任务栏', flashes === 1);
  check('run_command 停在 null（永远每次问，不吃信任）', st.toolCalls[1].decision === null);
  // 4c. 单项决策：点一项不提交，全决才提交
  T.decideTool(1, false);
  check('单项拒绝 → 全决 → 提交（approve=false 逐项带上）', responded.length === 1 && responded[0].all === false && responded[0].results[1].approve === false);
  check('提交后条子撤掉、输入区解锁', !doc.querySelector('.tool-confirm-bar') && unlocked > 0);
  // 4d. 已决项再点不动（防重复提交）
  responded.length = 0;
  st = { requestId: 'r3', sessionId: 's1', toolCalls: [tc('a', 'run_command', '{}', true), tc('b', 'run_command')] };
  T.renderToolConfirmBar();
  T.decideTool(0, false);
  check('已决项再点无效（decision!==null 早退）', st.toolCalls[0].decision === true && responded.length === 0);
  // 4e. 会话信任：write 自动放行 + byTrustRule 盖章；run_command 不吃
  sess.trustEdits = true;
  st = { requestId: 'r4', sessionId: 's1', toolCalls: [tc('w', 'write_file'), tc('e', 'edit_file')] };
  const callsE = st.toolCalls;
  T.renderToolConfirmBar();
  check('信任批次：write/edit 自动放行且盖 byTrustRule', callsE.every((t) => t.decision === true && t.byTrustRule === true));
  // 4f. 源码树闸门：信任有意不生效 + 原因上条 + 不落 trustEdits
  responded.length = 0;
  settings = { workspace: 'C:/repo' };
  sess.trustEdits = false;
  st = { requestId: 'r5', sessionId: 's1', toolCalls: [tc('w', 'write_file')] };
  T.renderToolConfirmBar();
  const bar2 = doc.querySelector('.tool-confirm-bar');
  check('源码树里：信任不生效，write 停在 null 逐次问', st.toolCalls[0].decision === null && !!bar2);
  check('原因摊在条子上（own-repo note，不许静默收紧）', !!bar2.querySelector('.own-repo'));
  T.decideTool(0, true);
  check('源码树里允许了也不落 trustEdits（记永不兑现的信任是撒谎）', sess.trustEdits === false);
  // 4g. 敏感只读降级
  settings = { workspace: 'C:/work' };
  st = { requestId: 'r6', sessionId: 's1', sensitiveReads: { s: true }, toolCalls: [tc('s', 'read_file', '{"path":".env"}')] };
  T.renderToolConfirmBar();
  check('敏感只读：从自动降级为需确认（只降级不禁止）', st.toolCalls[0].decision === null && !!doc.querySelector('.tool-confirm-bar'));
  // 4h. 越界落点 / 出网 / 无工作目录三种提示
  st = { requestId: 'r7', sessionId: 's1', noWorkspace: true,
    redirectWarnings: { c1: ['C:/outside/x.txt'] }, netWarnings: { c1: { name: 'curl', why: '网络请求' } },
    toolCalls: [tc('c1', 'run_command', '{"cmd":"curl ... > C:/outside/x.txt"}')] };
  T.renderToolConfirmBar();
  const bar3 = doc.querySelector('.tool-confirm-bar');
  const html = bar3.children.map((c) => c.innerHTML).join('');
  check('越界落点红字 + 工作目录是谁摊出来', html.includes('C:/outside/x.txt'));
  check('出网提示与越界分开两行（网络权限关着时说清「点允许也会被拒」）', html.includes('curl') && html.includes('允许命令访问网络'));
  check('无工作目录黄字预告（run_command/run_script：点允许也会被拒）', html.includes('没有设置工作目录') && html.includes('点允许也会被拒绝执行'));
  // 4i. 命令里提到的越界路径（run_command 边界三刀·第一刀）：与越界落点分开一行，判定来自主进程下发
  st = { requestId: 'r8', sessionId: 's1',
    commandPaths: { c2: ['C:/Users/x/.ssh/id_rsa'] },
    toolCalls: [tc('c2', 'run_command', '{"cmd":"type C:/Users/x/.ssh/id_rsa"}')] };
  T.renderToolConfirmBar();
  const bar4 = doc.querySelector('.tool-confirm-bar');
  const html4 = bar4.children.map((c) => c.innerHTML).join('');
  check('命令越界路径提示上条（读越界不留磁盘痕迹，确认条是唯一可见处）', html4.includes('C:/Users/x/.ssh/id_rsa') && html4.includes('工作目录之外的路径'));
  check('提示不改变决策语义：run_command 仍停在 null 等人点', st.toolCalls[0].decision === null);
  // 4j. 第三刀（方案 A）：越界落点默认拒 → 确认条给「本次豁免」勾选框，豁免一次性、绑定这条命令
  st = { requestId: 'r9', sessionId: 's1',
    redirectWarnings: { c3: ['C:/outside/y.txt'] },
    toolCalls: [tc('c3', 'run_command', '{"cmd":"echo hi > C:/outside/y.txt"}')] };
  T.renderToolConfirmBar();
  const bar5 = doc.querySelector('.tool-confirm-bar');
  const html5 = bar5.children.map((c) => c.innerHTML).join('');
  check('越界落点条子上有豁免勾选框（默认不勾 = 默认拒）', html5.includes('allow-outside-redirect') && !html5.includes('checked'));
  check('勾选框文案说清「只放行这一次」（不是全局开关）', html5.includes('这一次') || html5.includes('本次'));
  // 不勾直接允许 → 载荷豁免位为 false（主进程默认拒）。
  // ⚠ responded 是 [4] 全组共用的数组，前面 4a/4c/4e/4f 都往里推过 —— 断言前必须清零，
  //   否则 responded[0] 拿到的是 4a 那批只读载荷（没有 allowOutsideRedirect 字段，undefined !== false）。
  responded.length = 0;
  T.decideTool(0, true);
  check('不勾豁免直接允许：载荷豁免位为 false（主进程默认拒，文案教模型怎么办）',
    responded.length === 1 && responded[0].results[0].approve === true && responded[0].results[0].allowOutsideRedirect === false);
  // 勾了再允许 → 载荷带豁免标记，且只挂在这一条上
  responded.length = 0;
  st = { requestId: 'r10', sessionId: 's1',
    redirectWarnings: { c4: ['C:/outside/z.txt'], c5: ['C:/outside/w.txt'] },
    toolCalls: [tc('c4', 'run_command', '{"cmd":"echo a > C:/outside/z.txt"}'), tc('c5', 'run_command', '{"cmd":"echo b > C:/outside/w.txt"}')] };
  T.renderToolConfirmBar();
  const boxes = doc.querySelector('.tool-confirm-bar').querySelectorAll('.allow-outside-redirect');
  check('每条越界命令各有一个勾选框（豁免绑定这一条，不共享）', boxes.length === 2, boxes.length);
  boxes[0].checked = true; // 只勾第一条
  boxes[0].fire('change'); // 真实浏览器里勾选会派 change；产品代码靠它把状态存回 tc（重渲染不丢）
  T.decideTool(0, true);
  T.decideTool(1, true);
  check('勾选只挂这一条：c4 带豁免、c5 不带',
    responded.length === 1 && responded[0].results[0].allowOutsideRedirect === true && responded[0].results[1].allowOutsideRedirect === false,
    responded[0] && responded[0].results);
  // 无越界的命令不许出现勾选框（不给「豁免」一个不存在的能力）
  responded.length = 0;
  st = { requestId: 'r11', sessionId: 's1', toolCalls: [tc('c6', 'run_command', '{"cmd":"dir"}')] };
  T.renderToolConfirmBar();
  const bar7 = doc.querySelector('.tool-confirm-bar');
  check('无越界落点不画勾选框', !bar7.children.map((c) => c.innerHTML).join('').includes('allow-outside-redirect'));
  // 4j2. 第四刀（2026-12 审计立项）：红档/祖先档越界路径 → 默认拒预告 + 一次性豁免勾选。
  // 判定来自主进程下发的 outsideCommandWarnings（与审计同一把尺），渲染层只画。
  responded.length = 0;
  st = { requestId: 'r9b', sessionId: 's1',
    outsideCommandWarnings: { c3b: [{ path: 'C:/Users/x/Documents/private.txt', level: 'red', why: '用户数据/凭据目录（Documents）' }] },
    toolCalls: [tc('c3b', 'run_command', '{"cmd":"type C:/Users/x/Documents/private.txt"}')] };
  T.renderToolConfirmBar();
  const html9b = doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('');
  check('第四刀：红字预告点名路径与档位成因', html9b.includes('C:/Users/x/Documents/private.txt') && html9b.includes('Documents'));
  check('第四刀：明说默认拒（不勾豁免点允许会被拒）', html9b.includes('会被拒绝执行'));
  check('第四刀：有一次性豁免勾选框且默认不勾', html9b.includes('allow-outside-command') && !html9b.includes('checked'));
  check('第四刀：勾选框文案说清「只放行这一次、这一条命令」', html9b.includes('这一次') && html9b.includes('这一条命令'));
  check('第四刀：不改变决策语义（仍停在 null 等人点）', st.toolCalls[0].decision === null);
  // 不勾直接允许 → 载荷豁免位 false（主进程默认拒）
  T.decideTool(0, true);
  check('第四刀：不勾豁免直接允许 → 载荷 allowOutsideCommand:false',
    responded.length === 1 && responded[0].results[0].approve === true && responded[0].results[0].allowOutsideCommand === false,
    responded[0] && responded[0].results);
  // 两条红档命令：豁免只挂勾了的那条（与第三刀/安装闸同款纪律）
  responded.length = 0;
  st = { requestId: 'r9c', sessionId: 's1',
    outsideCommandWarnings: {
      c3c: [{ path: 'C:/Users/x/Documents/a.txt', level: 'red', why: '用户数据/凭据目录（Documents）' }],
      c3d: [{ path: 'C:/Users/x/AppData/b.db', level: 'red', why: '用户数据/凭据目录（AppData）' }],
    },
    toolCalls: [tc('c3c', 'run_command', '{"cmd":"type C:/Users/x/Documents/a.txt"}'), tc('c3d', 'run_command', '{"cmd":"type C:/Users/x/AppData/b.db"}')] };
  T.renderToolConfirmBar();
  const oboxes = doc.querySelector('.tool-confirm-bar').querySelectorAll('.allow-outside-command');
  check('第四刀：每条红档命令各有一个勾选框', oboxes.length === 2, oboxes.length);
  oboxes[0].checked = true;
  oboxes[0].fire('change');
  T.decideTool(0, true);
  T.decideTool(1, true);
  check('第四刀：豁免只挂这一条（c3c 带、c3d 不带）',
    responded.length === 1 && responded[0].results[0].allowOutsideCommand === true && responded[0].results[1].allowOutsideCommand === false,
    responded[0] && responded[0].results);
  // 无红档的命令不许出现勾选框（worth/benign 只走第一刀提示，不给「豁免」一个不存在的能力）
  responded.length = 0;
  st = { requestId: 'r9d', sessionId: 's1', toolCalls: [tc('c3e', 'run_command', '{"cmd":"dir"}')] };
  T.renderToolConfirmBar();
  check('第四刀：无红档不画勾选框', !doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('').includes('allow-outside-command'));
  // 4k. 安装闸（2026-12 安全批次）：三字段上条 + 一次性豁免勾选（与第三刀同款机制）
  st = { requestId: 'r12', sessionId: 's1',
    installWarnings: { c7: { name: 'pip', packages: [{ name: 'pymupdf', version: '' }], source: 'https://mirrors.example.com/simple', pinned: false } },
    toolCalls: [tc('c7', 'run_command', '{"cmd":"pip install pymupdf -i https://mirrors.example.com/simple"}')] };
  T.renderToolConfirmBar();
  const bar8 = doc.querySelector('.tool-confirm-bar');
  const html8 = bar8.children.map((c) => c.innerHTML).join('');
  check('安装闸：包名/来源/未固定版本都摊在条子上', html8.includes('pymupdf') && html8.includes('mirrors.example.com') && html8.includes('版本未固定'));
  check('安装闸：说清「安装那一刻执行代码」', html8.includes('那一刻'));
  check('安装闸：有豁免勾选框且默认不勾', html8.includes('allow-install-command') && !html8.includes('checked'));
  check('安装闸：不改变决策语义（仍停在 null 等人点）', st.toolCalls[0].decision === null);
  // 不勾直接允许 → 豁免位 false（主进程默认拒）
  responded.length = 0;
  T.decideTool(0, true);
  check('安装闸：不勾豁免直接允许 → 载荷豁免位 false',
    responded.length === 1 && responded[0].results[0].approve === true && responded[0].results[0].allowInstallCommand === false);
  // 勾了再允许 → 豁免只挂这一条（两条安装命令，只勾第一条）
  responded.length = 0;
  st = { requestId: 'r13', sessionId: 's1',
    installWarnings: { c8: { name: 'pip', packages: [], source: '', pinned: null }, c9: { name: 'npm', packages: [], source: '', pinned: null } },
    toolCalls: [tc('c8', 'run_command', '{"cmd":"pip install a"}'), tc('c9', 'run_command', '{"cmd":"npm i b"}')] };
  T.renderToolConfirmBar();
  const iboxes = doc.querySelector('.tool-confirm-bar').querySelectorAll('.allow-install-command');
  check('安装闸：每条安装命令各有一个勾选框', iboxes.length === 2, iboxes.length);
  iboxes[0].checked = true;
  iboxes[0].fire('change');
  T.decideTool(0, true);
  T.decideTool(1, true);
  check('安装闸：豁免只挂这一条（c8 带、c9 不带）',
    responded.length === 1 && responded[0].results[0].allowInstallCommand === true && responded[0].results[1].allowInstallCommand === false,
    responded[0] && responded[0].results);
  // 无安装的命令不许出现勾选框
  responded.length = 0;
  st = { requestId: 'r14', sessionId: 's1', toolCalls: [tc('c10', 'run_command', '{"cmd":"npm test"}')] };
  T.renderToolConfirmBar();
  check('安装闸：非安装命令不画勾选框', !doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('').includes('allow-install-command'));
  // 4l. 即席脚本闸（安全批次第 3 步升格：警示 → 默认拒 + 一次性豁免）。
  // 判据优先吃主进程下发的 adhocWarnings（与执行闸门同一份），载荷缺席回落 configure 喂的 adhocOf。
  const G = require(path.join(__dirname, '..', 'src', 'shared', 'doctype-guard.js'));
  T.configure({ adhocOf: G.adhocScriptOf });
  responded.length = 0;
  st = { requestId: 'r15', sessionId: 's1', toolCalls: [tc('c11', 'run_command', '{"cmd":"node -e \\"require(\'fs\').readFileSync(\'a.txt\')\\""}')] };
  T.renderToolConfirmBar();
  const html15 = doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('');
  check('即席脚本：警示行上条且点名 node -e', html15.includes('即席脚本') && html15.includes('node -e'));
  check('即席脚本：读文件的脚本点名该用 read_file', html15.includes('read_file'));
  check('即席脚本：明说默认拒（不勾豁免点允许会被拒）', html15.includes('会被拒绝执行') && !html15.includes('本条不拦截'));
  check('即席脚本：有一次性豁免勾选框', html15.includes('allow-adhoc-command'));
  check('即席脚本：不改变决策语义（仍停在 null 等人点）', st.toolCalls[0].decision === null);
  // 勾选豁免 → 当场存回 tc → 提交载荷带 allowAdhocCommand（只挂这一条）
  const aboxes = doc.querySelector('.tool-confirm-bar').querySelectorAll('.allow-adhoc-command');
  check('即席脚本：每条即席命令各有一个勾选框', aboxes.length === 1, aboxes.length);
  aboxes[0].checked = true;
  aboxes[0].fire('change');
  T.decideTool(0, true);
  check('即席脚本：豁免随这一条的载荷走（allowAdhocCommand:true）',
    responded.length === 1 && responded[0].results[0].allowAdhocCommand === true,
    responded[0] && responded[0].results);
  // 两条即席命令：豁免只挂勾了的那条（与安装闸同款纪律）
  responded.length = 0;
  st = { requestId: 'r15b', sessionId: 's1', toolCalls: [
    tc('c11a', 'run_command', '{"cmd":"node -e \\"console.log(1)\\""}'),
    tc('c11b', 'run_command', '{"cmd":"python -c \\"print(1)\\""}'),
  ] };
  T.renderToolConfirmBar();
  const ab2 = doc.querySelector('.tool-confirm-bar').querySelectorAll('.allow-adhoc-command');
  ab2[0].checked = true;
  ab2[0].fire('change');
  T.decideTool(0, true);
  T.decideTool(1, true);
  check('即席脚本：豁免只挂这一条（c11a 带、c11b 不带）',
    responded.length === 1 && responded[0].results[0].allowAdhocCommand === true && responded[0].results[1].allowAdhocCommand === false,
    responded[0] && responded[0].results);
  // 主进程下发的 adhocWarnings 优先（渲染层不再现算也能画对）
  responded.length = 0;
  T.configure({ adhocOf: null });
  st = { requestId: 'r15c', sessionId: 's1', toolCalls: [tc('c11d', 'run_command', '{"cmd":"node -e \\"console.log(1)\\""}')],
    adhocWarnings: { c11d: { name: 'node -e', readsFiles: false } } };
  T.renderToolConfirmBar();
  check('即席脚本：载荷下发优先（adhocOf 缺席也画警示+勾选框）',
    doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('').includes('allow-adhoc-command'));
  T.configure({ adhocOf: G.adhocScriptOf });
  // 纯计算脚本 → 警示但不点名 read_file；普通命令 → 不画
  st = { requestId: 'r16', sessionId: 's1', toolCalls: [tc('c12', 'run_command', '{"cmd":"node -e \\"console.log(1)\\""}')] };
  T.renderToolConfirmBar();
  const html16 = doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('');
  check('即席脚本：纯计算也警示但不点名 read_file', html16.includes('即席脚本') && !html16.includes('read_file'));
  st = { requestId: 'r17', sessionId: 's1', toolCalls: [tc('c13', 'run_command', '{"cmd":"node tools/build.js"}')] };
  T.renderToolConfirmBar();
  check('即席脚本：跑脚本文件不画警示', !doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('').includes('即席脚本'));
  // 判据缺席（载荷与 adhocOf 都没有）→ 不画（回落方向与 human/sensitive 同款：不许因为一层缺席把条子干掉）
  T.configure({ adhocOf: null });
  st = { requestId: 'r18', sessionId: 's1', toolCalls: [tc('c14', 'run_command', '{"cmd":"node -e \\"console.log(1)\\""}')] };
  T.renderToolConfirmBar();
  check('即席脚本：判据缺席 → 不画警示、条子照旧', !!doc.querySelector('.tool-confirm-bar') && !doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('').includes('即席脚本'));
  // 4m. check_syntax 是只读（免确认自动执行）；run_tests 不是（起子进程，每次确认）
  T.configure({ adhocOf: G.adhocScriptOf });
  responded.length = 0;
  st = { requestId: 'r19', sessionId: 's1', toolCalls: [tc('cs1', 'check_syntax', '{"files":["a.js"]}')] };
  const callsCS = st.toolCalls;
  T.renderToolConfirmBar();
  check('check_syntax：只读自动（直接提交不入 DOM）',
    responded.length === 1 && callsCS[0].decision === true && !doc.querySelector('.tool-confirm-bar'));
  responded.length = 0;
  st = { requestId: 'r20', sessionId: 's1', toolCalls: [tc('rt1', 'run_tests', '{}')] };
  T.renderToolConfirmBar();
  check('run_tests：不免确认（条子在 DOM 里等人点）',
    responded.length === 0 && !!doc.querySelector('.tool-confirm-bar') && st.toolCalls[0].decision === null);
}

/* ---------------- [5] 提交与释放的硬纪律 ---------------- */
console.log('\n[5] submitToolDecisions / clearToolConfirmUI');
{
  const { doc } = makeDom();
  let st = null, sess = { id: 's1', messages: [] }, saves = 0, unlocked = 0;
  let respondThrows = false;
  T.configure({
    document: doc, location: null,
    streaming: () => st, sessions: () => [sess], settings: () => ({ workspace: 'C:/work' }),
    sensitive: () => null, disableInput: (d) => { if (!d) unlocked++; },
    scheduleSave: () => { saves++; }, showToast: () => {}, flashAttention: () => {},
    escapeHtml: (s) => String(s), toolRespond: () => { if (respondThrows) throw new Error('IPC 断了'); },
  });
  st = { requestId: 'r1', sessionId: 's1', toolCalls: [tc('w', 'write_file', '{}', true)] };
  respondThrows = true;
  T.submitToolDecisions();
  check('toolRespond 抛错也必须释放（条子撤 + 解锁 —— 卡死比丢结果严重）', !doc.querySelector('.tool-confirm-bar') && unlocked > 0);
  check('允许过 write → 本会话记信任 + scheduleSave', sess.trustEdits === true && saves > 0);
  // keepPending：切会话只摘 DOM，待决保留（主进程暂停点还在等）
  st = { requestId: 'r2', sessionId: 's1', toolCalls: [tc('c', 'run_command')] };
  T.renderToolConfirmBar();
  T.clearToolConfirmUI(true);
  check('keepPending=true：条子摘了、待决还在（清掉=停不掉的僵尸流）', !doc.querySelector('.tool-confirm-bar') && st.toolCalls.length === 1);
  T.clearToolConfirmUI();
  check('keepPending 缺省：待决清空', st.toolCalls.length === 0);
  st = null;
  let threw = false;
  try { T.submitToolDecisions(); } catch { threw = true; }
  check('无流时提交早退不抛', !threw);
}

/* ---------------- [6] 撤销信任：只回退 byTrustRule ---------------- */
console.log('\n[6] revokeEditTrust');
{
  const { doc } = makeDom();
  const sess = { id: 's1', trustEdits: true, messages: [] };
  const other = { id: 's2', trustEdits: true, messages: [] };
  let toasts = [];
  const st = { requestId: 'r1', sessionId: 's1', toolCalls: [
    tc('w', 'write_file', '{}', true),
    { ...tc('m', 'edit_file', '{}', true) }, // 手点允许的：不盖 byTrustRule
    tc('c', 'run_command'),
  ] };
  st.toolCalls[0].byTrustRule = true;
  T.configure({
    document: doc, location: null,
    streaming: () => st, sessions: () => [sess, other], settings: () => ({ workspace: 'C:/work' }),
    sensitive: () => null, disableInput: () => {}, scheduleSave: () => {},
    showToast: (t) => toasts.push(t), flashAttention: () => {}, escapeHtml: (s) => String(s),
    toolRespond: () => {},
  });
  const ok = T.revokeEditTrust();
  check('撤销成功 + toast 说清后果', ok === true && sess.trustEdits === false && toasts.length === 1);
  check('byTrustRule 的退回未决（条子当场改口）', st.toolCalls[0].decision === null && st.toolCalls[0].byTrustRule === false);
  check('手点过的决定不动（否则留着谁也不认的「✓ 已允许」）', st.toolCalls[1].decision === true);
  check('别的会话的信任不动', other.trustEdits === true);
  check('没有信任可撤 → false 不 toast', T.revokeEditTrust() === false && toasts.length === 1);
}

/* ---------------- [7] 看门狗：孤儿条每帧清除 ---------------- */
console.log('\n[7] confirmBarWatchdog');
{
  const { doc } = makeDom();
  let st = null;
  T.configure({
    document: doc, location: null,
    streaming: () => st, sessions: () => [], settings: () => ({}),
    sensitive: () => null, disableInput: () => {}, scheduleSave: () => {}, showToast: () => {},
    flashAttention: () => {}, escapeHtml: (s) => String(s), toolRespond: () => {},
  });
  st = { requestId: 'r1', sessionId: 's1', toolCalls: [tc('c', 'run_command')] };
  T.renderToolConfirmBar();
  T.confirmBarWatchdog();
  check('有未决 → 条子留着', !!doc.querySelector('.tool-confirm-bar'));
  st.toolCalls[0].decision = false;
  T.confirmBarWatchdog();
  check('全部已决（提交异常的残留）→ 清掉', !doc.querySelector('.tool-confirm-bar'));
  // undefined 也算未决（后台到达）：看门狗不许把「在等你点」的条子当孤儿清掉
  st = { requestId: 'r2', sessionId: 's1', toolCalls: [tc('c', 'run_command')] };
  T.renderToolConfirmBar();
  st.toolCalls[0].decision = undefined;
  T.confirmBarWatchdog();
  check('undefined 未决 → 条子留着（只认 null 会装瞎）', !!doc.querySelector('.tool-confirm-bar'));
  // 进度条孤儿
  st = { requestId: 'r3', sessionId: 's1', toolRun: { index: 1, total: 2, name: 'read_file' }, toolCalls: [] };
  T.renderToolRunBar(st);
  check('进度条：执行中措辞 + 位次', doc.querySelector('.tool-run-bar').querySelector('.tc-sum').textContent.includes('第 1/2 个'));
  st.toolRun = null;
  T.confirmBarWatchdog();
  check('没有在执行的调用 → 进度条清掉', !doc.querySelector('.tool-run-bar'));
  st = { requestId: 'r4', sessionId: 's1', toolRun: { index: 2, total: 2, name: 'write_file', approve: false }, toolCalls: [] };
  T.renderToolRunBar(st);
  check('拒了也占位次（不显示会让编号跳号）', doc.querySelector('.tool-run-bar').querySelector('.tc-sum').textContent.includes('已拒绝，跳过'));
}

/* ---------------- [8] 渲染安全边界：TDZ 事故不许复发 ---------------- */
console.log('\n[8] renderToolConfirmBarSafely');
{
  const { doc } = makeDom();
  const msg = { id: 'm1' };
  const sess = { id: 's1', messages: [msg] };
  // 造一条「渲染必炸」的流：#composer-row 的 parentNode 没有 insertBefore（真 DOM 里不可能，
  // 但这里要的就是「渲染路径抛异常」—— TDZ 事故当年抛的是 ReferenceError，形状等价）
  const lonely = el('div');
  lonely.parentNode = {}; // 有 parentNode 但没有 insertBefore → 调用即抛
  const badDoc = { createElement: (t) => el(t), querySelector: (sel) => (sel === '#composer-row' ? lonely : null), querySelectorAll: () => [] };
  let unlocked = 0, responded = [], saves = 0;
  const st = { requestId: 'r1', sessionId: 's1', messageId: 'm1', toolCalls: [tc('c', 'run_command')] };
  T.configure({
    document: badDoc, location: null,
    streaming: () => st, sessions: () => [sess], settings: () => ({}),
    sensitive: () => null, disableInput: (d) => { if (!d) unlocked++; },
    scheduleSave: () => { saves++; }, showToast: () => {}, flashAttention: () => {},
    escapeHtml: (s) => String(s), toolRespond: (id, all, results) => responded.push({ all, results }),
  });
  let threw = false;
  try { T.renderToolConfirmBarSafely(st); } catch { threw = true; }
  check('渲染抛异常不许再抛出去（护栏自己不能变成静默停摆）', !threw);
  check('兜底②：落进 msg.error（只挂 DOM 的会被重渲染冲掉）+ scheduleSave', typeof msg.error === 'string' && msg.error.includes('工具确认条渲染失败') && saves > 0);
  check('兜底③：按拒绝提交收尾（主进程暂停点在等，不响应=僵尸流）', responded.length === 1 && responded[0].results[0].approve === false);
  check('finally 无条件解锁（看门狗救不了「条子没进 DOM」）', unlocked > 0);
}

/* ---------------- [9] 说人话翻译层接线（2026-12，用户「不是程序员的人读不懂」） ----------------
   钉的是**接线**不是译法（译法在 test-tool-human.js）：喂了 human → 确认条/进度条真用人话；
   没喂/翻译抛错 → 回落旧显示，条子不许消失；原始参数永远在（安全闸门不藏真参数）。 */
console.log('\n[9] 说人话接线');
{
  const H = require(path.join(__dirname, '..', 'src', 'renderer', 'tool-human.js'));
  const { doc } = makeDom();
  let st = null;
  const base = {
    document: doc, location: null,
    streaming: () => st, sessions: () => [], settings: () => ({ workspace: 'C:/work', materialsDir: 'D:/mat' }),
    sensitive: () => null, disableInput: () => {}, scheduleSave: () => {}, showToast: () => {}, flashAttention: () => {},
    escapeHtml: (s) => String(s == null ? '' : s), toolRespond: () => {},
  };
  // 9a. 喂了翻译层：确认条主行是人话，名字位是动作词，原始参数降级但仍在
  T.configure({ ...base, human: H });
  st = { requestId: 'r1', sessionId: 's1', toolCalls: [tc('c', 'run_command', '{"cmd":"node build.js"}')] };
  T.renderToolConfirmBar();
  let html = doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('');
  check('确认条出现人话主行（.tool-confirm-human）', html.includes('tool-confirm-human'));
  check('…说的是「执行命令」+ 命令原文', html.includes('执行命令') && html.includes('node build.js'));
  check('…名字位不再是英文函数名（title 里留着真名兜底）', !html.includes('>run_command<') && html.includes('title="run_command"'));
  check('原始参数仍在（.raw 兜底行，安全闸门不藏真参数）', html.includes('tool-confirm-args raw') && html.includes('cmd: node build.js'));
  // 9b. 进度条也用人话（主进程随 chat:tool-run 带了 arguments）
  st.toolRun = { index: 1, total: 2, name: 'write_file', arguments: '{"path":"C:/work/out.txt","content":"hi"}', approve: true };
  T.renderToolRunBar(st);
  const runText = doc.querySelector('.tool-run-bar').querySelector('.tc-sum').textContent;
  check('进度条说人话（写入 + 哪个文件）', runText.includes('写入') && runText.includes('out.txt'), runText);
  check('…位次措辞不变（第 1/2 个）', runText.includes('第 1/2 个'));
  // 9c. 翻译层抛错 → 回落旧显示，条子不消失
  T.configure({ ...base, human: { describe: () => { throw new Error('翻译坏了'); } } });
  st = { requestId: 'r2', sessionId: 's1', toolCalls: [tc('c', 'run_command', '{"cmd":"dir"}')] };
  T.renderToolConfirmBar();
  html = doc.querySelector('.tool-confirm-bar').children.map((c) => c.innerHTML).join('');
  check('翻译抛错 → 回落英文工具名 + 键值参数（条子不许消失）', !!doc.querySelector('.tool-confirm-bar') && html.includes('run_command') && html.includes('cmd: dir'));
  check('…不再画人话主行（回落就是回落，不画半句）', !html.includes('tool-confirm-human'));
  // 9d. 没喂翻译层（老接线/纯 node）→ 同样回落
  T.configure({ ...base, human: null });
  st = { requestId: 'r3', sessionId: 's1', toolCalls: [tc('c', 'run_command', '{"cmd":"dir"}')] };
  T.renderToolConfirmBar();
  check('没喂 human → 旧显示照旧（向后兼容）', !!doc.querySelector('.tool-confirm-bar'));
  st.toolRun = { index: 1, total: 1, name: 'run_command', approve: true };
  T.renderToolRunBar(st);
  check('没喂 human → 进度条回落工具名', doc.querySelector('.tool-run-bar').querySelector('.tc-sum').textContent.includes('run_command'));
  // 9e. 活体信号（2026-12「一半天不动」）：elapsedMs/outBytes 并进 toolRun 后必须画出来 ——
  // 一行静止的「执行中…」与卡死在屏幕上没有区别，秒数在走才是「真在跑」的证据。
  st.toolRun = { index: 1, total: 1, name: 'run_tests', approve: true, elapsedMs: 63000, outBytes: 4096, errBytes: 0 };
  T.renderToolRunBar(st);
  let liveText = doc.querySelector('.tool-run-bar').querySelector('.tc-sum').textContent;
  check('有 elapsedMs → 画「已运行 63s」+ 输出量', liveText.includes('已运行 63s') && liveText.includes('4 KB'), liveText);
  st.toolRun = { index: 1, total: 1, name: 'run_command', approve: true, elapsedMs: 5000, outBytes: 0, errBytes: 0 };
  T.renderToolRunBar(st);
  liveText = doc.querySelector('.tool-run-bar').querySelector('.tc-sum').textContent;
  check('零输出也说话（收齐才回的命令不许看着像死了）', liveText.includes('已运行 5s') && liveText.includes('暂无输出'), liveText);
  st.toolRun = { index: 1, total: 1, name: 'run_command', approve: false, elapsedMs: 5000 };
  T.renderToolRunBar(st);
  liveText = doc.querySelector('.tool-run-bar').querySelector('.tc-sum').textContent;
  check('已拒绝项不画活体秒数（没在跑，画了是撒谎）', liveText.includes('已拒绝，跳过') && !liveText.includes('已运行'), liveText);
  st.toolRun = { index: 1, total: 1, name: 'run_command', approve: true };
  T.renderToolRunBar(st);
  liveText = doc.querySelector('.tool-run-bar').querySelector('.tc-sum').textContent;
  check('没有 elapsedMs（老主进程/短命令）→ 措辞照旧不画半句', liveText.includes('执行中…') && !liveText.includes('已运行'), liveText);
  T.configure({ human: null });
}

/* ---------------- [10] git 按 op 分只读/需确认（安全批次批②） ----------------
   status/diff/log/show 只读免确认；add/commit 写 .git 每次确认；
   op 读不出（脏参数）→ 按需确认（宁可多问）；git 不进 WRITE_TOOLS（会话级写信任不覆盖它）。 */
console.log('\n[10] git 按 op 分只读/需确认');
{
  check('status 只读', T.isReadonlyCall('git', '{"op":"status"}') === true);
  check('diff 只读', T.isReadonlyCall('git', '{"op":"diff","staged":true}') === true);
  check('log 只读（大小写/空白不敏感）', T.isReadonlyCall('git', '{"op":" LOG "}') === true);
  check('show 只读', T.isReadonlyCall('git', '{"op":"show"}') === true);
  check('add 需确认', T.isReadonlyCall('git', '{"op":"add"}') === false);
  check('commit 需确认', T.isReadonlyCall('git', '{"op":"commit","message":"x"}') === false);
  check('脏参数 → 需确认（宁可多问）', T.isReadonlyCall('git', '{这不是JSON') === false);
  check('缺 op → 需确认', T.isReadonlyCall('git', '{}') === false);
  check('不认识的 op → 需确认', T.isReadonlyCall('git', '{"op":"push"}') === false);
  check('git 不在 WRITE_TOOLS（写信任不覆盖 commit）', !T.WRITE_TOOLS.has('git'));
  check('read_file 照旧只读（老表零回归）', T.isReadonlyCall('read_file', '{}') === true);
  check('run_command 照旧需确认', T.isReadonlyCall('run_command', '{"cmd":"git status"}') === false);
  // 渲染面：git status 自动放行、git commit 留待决（走真 renderToolConfirmBar）
  const { doc } = makeDom();
  let st = null;
  const responded = [];
  T.configure({
    document: doc, location: null,
    streaming: () => st, sessions: () => [], settings: () => ({ workspace: 'C:/work' }),
    sensitive: () => null, disableInput: () => {}, scheduleSave: () => {}, showToast: () => {}, flashAttention: () => {},
    escapeHtml: (s) => String(s == null ? '' : s),
    toolRespond: (id, all, results) => responded.push({ all, results }),
    human: null,
  });
  st = { requestId: 'g1', sessionId: 's1', toolCalls: [tc('c1', 'git', '{"op":"status"}'), tc('c2', 'git', '{"op":"commit","message":"x"}')] };
  T.renderToolConfirmBar();
  check('git status 自动判允许（decision=true）', st.toolCalls[0].decision === true, st.toolCalls[0]);
  check('git commit 留待决（decision=null，等人点）', st.toolCalls[1].decision === null, st.toolCalls[1]);
  check('混批不整批自动提交（还有 commit 在等）', responded.length === 0, responded);
  // 全只读的 git 批次 → 直接提交不入 DOM（与 read_file 批次同一条纪律）
  st = { requestId: 'g2', sessionId: 's1', toolCalls: [tc('c3', 'git', '{"op":"log"}'), tc('c4', 'git', '{"op":"diff"}')] };
  T.renderToolConfirmBar();
  check('全只读 git 批次直接提交（不闪一帧）', responded.length === 1 && responded[0].results.every((r) => r.approve === true), responded);
}

/* ---------------- [11] run_script 会话记忆（安全批次批③） ----------------
   钉的是「内容哈希记忆」的语义：只认主进程下发位 / 改一字节重问 / 源码树压住 /
   撤销只回退 byScriptMemory / 渲染层与主进程哈希逐字节同值（两份实现必须对照）。 */
console.log('\n[11] run_script 会话记忆');
{
  const crypto = require('crypto');
  const mainTools = require(path.join(__dirname, '..', 'src', 'main', 'tools.js'));
  // 11a. 哈希同值：渲染层纯 JS SHA-256 与主进程 node:crypto 逐字节一致（含中文/代理对/args）
  const samples = [
    { lang: 'node', code: 'console.log(1)' },
    { lang: 'node', code: 'console.log("批③验收：中文与 emoji 🎉")' },
    { lang: 'python', code: 'print("你好")', args: ['a', 'b'] },
    { lang: ' NODE ', code: 'x', args: [] },
    {},
  ];
  for (const s of samples) {
    check('哈希同值：' + JSON.stringify(s).slice(0, 40), T.scriptHashOf(s) === mainTools.scriptHashOf(s), { r: T.scriptHashOf(s), m: mainTools.scriptHashOf(s) });
  }
  check('TRUSTED_SCRIPTS_CAP 两份同值（UMD 边界各写一处，测试钉住）', T.TRUSTED_SCRIPTS_CAP === mainTools.TRUSTED_SCRIPTS_CAP);
  // 11b. scriptApprovedOf：只认主进程下发的那一位
  check('下发 true → 命中', T.scriptApprovedOf({ scriptApprovals: { x: true } }, { id: 'x' }) === true);
  check('下发 false → 不命中', T.scriptApprovedOf({ scriptApprovals: { x: false } }, { id: 'x' }) === false);
  check('载荷缺席 → 不命中（老主进程/单测桩，方向安全）', T.scriptApprovedOf({}, { id: 'x' }) === false);
  check('id 对不上 → 不命中', T.scriptApprovedOf({ scriptApprovals: { x: true } }, { id: 'y' }) === false);
  // 11c. rememberScript：FIFO + 不重复
  const sess0 = {};
  check('首次记 true', T.rememberScript(sess0, { lang: 'node', code: 'a' }) === true);
  check('重复记 false', T.rememberScript(sess0, { lang: 'node', code: 'a' }) === false);
  for (let i = 0; i < 70; i++) T.rememberScript(sess0, { lang: 'node', code: 'x' + i });
  check('FIFO 上限 64', sess0.trustedScripts.length === 64);
  // 11d. 渲染面：记忆命中免问 / 未命中留待决 / 全命中直接提交
  const { doc } = makeDom();
  let st = null;
  const sess = { id: 's1', messages: [], trustedScripts: [] };
  const responded = [];
  let saves = 0;
  T.configure({
    document: doc, location: { protocol: 'file:', pathname: '/C:/repo/src/renderer/index.html' },
    streaming: () => st, sessions: () => [sess], settings: () => ({ workspace: 'C:/work' }),
    sensitive: () => null, disableInput: () => {}, scheduleSave: () => { saves++; }, showToast: () => {}, flashAttention: () => {},
    escapeHtml: (s) => String(s == null ? '' : s),
    toolRespond: (id, all, results) => responded.push({ all, results }),
    human: null,
  });
  const scriptArgs = JSON.stringify({ lang: 'node', code: 'console.log(1)' });
  const scriptArgs2 = JSON.stringify({ lang: 'node', code: 'console.log(2)' });
  st = { requestId: 'm1', sessionId: 's1', scriptApprovals: { c1: true }, toolCalls: [tc('c1', 'run_script', scriptArgs), tc('c2', 'run_script', scriptArgs2)] };
  T.renderToolConfirmBar();
  check('记忆命中 → 自动允许 + byScriptMemory', st.toolCalls[0].decision === true && st.toolCalls[0].byScriptMemory === true, st.toolCalls[0]);
  check('未命中 → 留待决（改一字节重新问）', st.toolCalls[1].decision === null, st.toolCalls[1]);
  check('混批不整批自动提交', responded.length === 0);
  // 手点允许 c2 → 提交 → 记忆落盘（只记手点的，c1 不重复记）
  T.decideTool(1, true);
  check('提交后记忆里有 c2 的哈希', sess.trustedScripts.includes(T.scriptHashOf(JSON.parse(scriptArgs2))), sess.trustedScripts);
  check('c1（记忆命中自动放行）不重复记', sess.trustedScripts.length === 1, sess.trustedScripts);
  check('落盘走 save-one', saves >= 1, saves);
  // 全命中批次 → 直接提交不入 DOM
  st = { requestId: 'm2', sessionId: 's1', scriptApprovals: { c3: true }, toolCalls: [tc('c3', 'run_script', scriptArgs)] };
  T.renderToolConfirmBar();
  check('全命中批次直接提交（不闪一帧）', responded.length === 2 && responded[1].results[0].approve === true && !doc.querySelector('.tool-confirm-bar'));
  // 11e. 源码树闸门压住记忆（工作目录在源码树里）
  T.configure({ settings: () => ({ workspace: 'C:/repo/src' }) });
  st = { requestId: 'm3', sessionId: 's1', scriptApprovals: { c4: true }, toolCalls: [tc('c4', 'run_script', scriptArgs)] };
  T.renderToolConfirmBar();
  check('源码树里记忆不生效（逐次确认）', st.toolCalls[0].decision === null, st.toolCalls[0]);
  const bar3 = doc.querySelector('.tool-confirm-bar');
  // DOM 桩的 bar.innerHTML 恒空（渲染器只写子元素的 innerHTML）—— 照 [9] 组取 children 拼
  const barHtml = bar3 ? bar3.children.map((c) => c.innerHTML).join('') : '';
  check('条子上把原因说出来（不许静默收紧）', /已批准记忆/.test(barHtml) && /源码/.test(barHtml), barHtml.slice(0, 200));
  // 源码树里手点允许也不落记忆（记一个永不兑现的「已批准」是撒谎）
  const before = sess.trustedScripts.length;
  T.decideTool(0, true);
  check('源码树里批准不落记忆', sess.trustedScripts.length === before, sess.trustedScripts.length);
  T.configure({ settings: () => ({ workspace: 'C:/work' }) });
  // 11e½. 无工作目录压住记忆（2026-12：执行侧硬拒，记忆自动放行 = 静默批准一条必被拒的脚本）
  const respondedBefore3b = responded.length; // 前面组里手点/自动提交都计数，别拿绝对值当判据
  st = { requestId: 'm3b', sessionId: 's1', noWorkspace: true, scriptApprovals: { c4b: true }, toolCalls: [tc('c4b', 'run_script', scriptArgs)] };
  T.renderToolConfirmBar();
  check('无工作目录：记忆不生效（留待决，不静默自动提交）', st.toolCalls[0].decision === null && responded.length === respondedBefore3b, st.toolCalls[0]);
  const bar3b = doc.querySelector('.tool-confirm-bar');
  const barHtml3b = bar3b ? bar3b.children.map((c) => c.innerHTML).join('') : '';
  check('黄字预告「点允许也会被拒绝执行」+ 指路设置', /点允许也会被拒绝执行/.test(barHtml3b) && /高级设置/.test(barHtml3b), barHtml3b.slice(0, 200));
  T.decideTool(0, false); // 拒掉收尾，别把待决条留给下一组
  // 11f. 撤销记忆：只回退 byScriptMemory，手点过的不动
  const sess2 = { id: 's2', messages: [], trustedScripts: [T.scriptHashOf(JSON.parse(scriptArgs))] };
  let toasts = [];
  const st2 = { requestId: 'm4', sessionId: 's2', toolCalls: [
    { ...tc('c5', 'run_script', scriptArgs, true), byScriptMemory: true },
    tc('c6', 'run_script', scriptArgs2, true), // 手点允许的：不盖 byScriptMemory
  ] };
  T.configure({
    streaming: () => st2, sessions: () => [sess2], showToast: (t) => toasts.push(t),
  });
  const ok = T.revokeScriptMemory();
  check('撤销成功 + 记忆清空 + toast', ok === true && sess2.trustedScripts.length === 0 && toasts.length === 1);
  check('byScriptMemory 退回未决', st2.toolCalls[0].decision === null && st2.toolCalls[0].byScriptMemory === false);
  check('手点过的决定不动', st2.toolCalls[1].decision === true);
  check('没有记忆可撤 → false 不 toast', T.revokeScriptMemory() === false && toasts.length === 1);
  // 11g. run_script 不进 WRITE_TOOLS（写信任不覆盖脚本）/ 不是只读
  check('run_script 不在 WRITE_TOOLS', !T.WRITE_TOOLS.has('run_script'));
  check('run_script 不是只读（每次确认或记忆命中）', T.isReadonlyCall('run_script', scriptArgs) === false);
}

console.log('\nTOOL-CONFIRM-TEST pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
