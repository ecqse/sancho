// test/test-sb-sweep.js — 自绘滚动条「新容器收编」的分片扫描回归钉（2026-12 gap13~17 探针链）
//
// 事故链（_scratch/_gap13/15/17_report.json 实锤）：80 轮长会话（6.7 万 DOM 节点）静止时
// 每 500ms 一个 60~140ms 主线程长任务，用户读作「向上滑有时候卡一下」。逐层点名：
//   gap15：兜底 sweep 的 getComputedStyle 每 500ms 6.5 万次 ≈ 全树节点数；
//   gap17：候选选择器收窄后 gcs 降到 1385 次，但 querySelectorAll(48 支) 自己 43~47ms/次
//          （匹配成本与全树节点数成正比，引擎侧下界）。
// 修法：候选选择器（12 标签 × 4 属性信号）+ **分片**（每帧 ≤2ms：取列表每帧 ≤2 条选择器、
// 逐元素检查每帧 ≤2ms，排进 rAF）。修后 gap14 复验：滚动/静止各 4s，longtask=0、帧中位 16.7、
// 最大 17.2ms（修前同形状 8~16 个长任务/8s）。
//
// 本测试在 node 侧用 DOM 桩直测 createSb 的收编语义（真浏览器帧账由 gap14 探针钉）：
//   ① 带 class 的 overflow:auto 容器被收编（挂 bar/thumb、scrollbar-width:none、padding 补偿）；
//   ② 正文标签（span/p/li，哪怕带 class）零 getComputedStyle 调用（候选选择器不取它们）；
//   ③ 无 id/class/style/hidden 的裸 div 不被收编（诚实边界，与注释同口径）；
//   ④ 分片：一帧内泵不完时排下一帧，跨帧收齐（rAF 桩手动驱动）；
//   ⑤ 定向扫（MO addedNodes 形状）：新增子树里的容器当帧入队、根自己是容器也收；
//   ⑥ 静态护栏：sweep 不许写回 querySelectorAll('*')（全树枚举 = 长任务回归）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createSb } = require('../src/renderer/sb.js');

const root = path.join(__dirname, '..');

/* ---- 最小 DOM 桩：只实现 sb.js 用到的面 ---- */
function makeEl(tag, attrs = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    id: attrs.id || '',
    className: attrs.class || '',
    attrs: Object.assign({}, attrs),
    children: [],
    parentNode: null,
    style: {},
    classList: {
      contains: (c) => String(el.className).split(/\s+/).includes(c),
      add: (c) => { if (!el.classList.contains(c)) el.className = (el.className + ' ' + c).trim(); },
      remove: (c) => { el.className = String(el.className).split(/\s+/).filter((x) => x !== c).join(' '); },
      toggle: (c, on) => { if (on) el.classList.add(c); else el.classList.remove(c); },
    },
    getAttribute: (k) => {
      if (k === 'class') return el.className || null;
      if (k === 'id') return el.id || null;
      return k in el.attrs ? el.attrs[k] : null;
    },
    hasAttribute: (k) => {
      if (k === 'class') return !!el.className;
      if (k === 'id') return !!el.id;
      return k in el.attrs;
    },
    setAttribute: (k, v) => { el.attrs[k] = v; if (k === 'class') el.className = v; },
    removeAttribute: (k) => { delete el.attrs[k]; },
    appendChild: (c) => { c.parentNode = el; el.children.push(c); return c; },
    remove: () => { if (el.parentNode) el.parentNode.children = el.parentNode.children.filter((x) => x !== el); },
    addEventListener: (type, fn) => { (el.listeners || (el.listeners = {}))[type] = fn; },
    getBoundingClientRect: () => ({ top: 0, right: 100, bottom: 100, left: 0, width: 100, height: 100 }),
    scrollHeight: attrs.scrollHeight || 0,
    clientHeight: attrs.clientHeight || 0,
    scrollTop: 0,
    offsetHeight: attrs.clientHeight || 0,
    isConnected: true,
    matches: (sel) => matchSel(el, sel),
    querySelectorAll: (sel) => collect(el, sel),
  };
  return el;
}
// 选择器匹配：只支持本测试用到的形状（tag[attr] 逗号串 / '*' / '.cls'）
function matchOne(el, sel) {
  sel = sel.trim();
  if (sel === '*') return true;
  const m = sel.match(/^([a-zA-Z]+)(?:\[([a-zA-Z-]+)\])?$/);
  if (m) {
    if (el.tagName !== m[1].toUpperCase()) return false;
    if (m[2]) return el.hasAttribute(m[2]);
    return true;
  }
  if (sel.startsWith('.')) return el.classList.contains(sel.slice(1));
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  return false;
}
function matchSel(el, sel) { return sel.split(',').some((s) => matchOne(el, s)); }
function collect(rootEl, sel) {
  const out = [];
  (function walk(n) {
    for (const c of n.children) { if (matchSel(c, sel)) out.push(c); walk(c); }
  })(rootEl);
  return out;
}

function makeEnv() {
  const doc = makeEl('document');
  doc.nodeType = 9;
  doc.body = makeEl('body');
  doc.appendChild(doc.body);
  doc.documentElement = makeEl('html');
  doc.addEventListener = () => {};
  doc.createElement = (tag) => makeEl(tag);
  const gcsCalls = [];
  const rafQ = [];
  const moInstances = [];
  // 假时钟：每次 now() 前进 0.6ms ⇒ 2ms 预算 ≈ 3 次调用/帧，分片语义可被手动泵钉住
  let clock = 0;
  const win = {
    getComputedStyle: (el) => {
      gcsCalls.push(el);
      clock += 0.6;
      return {
        overflowY: el.attrs.overflow || 'visible',
        paddingRight: '0px',
        position: 'static',
        getPropertyValue: () => '14',
      };
    },
    requestAnimationFrame: (fn) => { rafQ.push(fn); return rafQ.length; },
    setInterval: () => 0, // 兜底轮询不在本测试驱动（分片语义由手动 pump 钉）
    addEventListener: () => {},
    MutationObserver: class { constructor(cb) { this.cb = cb; moInstances.push(this); } observe() {} },
    performance: { now: () => (clock += 0.6) },
  };
  const pump = () => { const q = rafQ.splice(0); q.forEach((fn) => fn()); return q.length; };
  return { doc, win, gcsCalls, pump, moInstances };
}

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('ok   ' + name); }

/* ① 带 class 的 overflow:auto 容器被收编 */
ok('带 class 的滚动容器被收编（bar/thumb/槽宽补偿）', () => {
  const { doc, win, pump } = makeEnv();
  const box = makeEl('div', { id: 'messages', class: 'scroll-me', overflow: 'auto', scrollHeight: 500, clientHeight: 100 });
  doc.body.appendChild(box);
  const sb = createSb(doc, win);
  sb.start();
  while (pump()) {} // 驱动分片直到收齐
  assert.ok(sb.recs.has(box), '容器必须被收编');
  assert.ok(box.children.some((c) => c.className === 'sb-bar'), 'bar 必须挂进容器');
  assert.strictEqual(box.style.scrollbarWidth, 'none');
  // 首开横移回归（2026-12，hshift-probe 实锤）：#messages 的槽补偿已在 styles.css 从第一帧做好，
  // sb.js 收编它时**不许再叠加 paddingRight**（旧行为 padR 0→14 = 内容左缘左移 7px）。
  assert.ok(!box.style.paddingRight, '#messages 收编不许叠加 paddingRight（CSS 已预设最终态）');
});

/* ①½ 非主区容器照旧叠加槽补偿（没有 CSS 预设，sb.js 必须补） */
ok('非主区滚动容器收编时叠加 paddingRight 补偿', () => {
  const { doc, win, pump } = makeEnv();
  const box = makeEl('div', { id: 'session-list', class: 'scroll-me', overflow: 'auto', scrollHeight: 500, clientHeight: 100 });
  doc.body.appendChild(box);
  const sb = createSb(doc, win);
  sb.start();
  while (pump()) {}
  assert.ok(sb.recs.has(box));
  assert.strictEqual(box.style.paddingRight, '12px', '非主区容器照旧补 12px 槽（桩 padR=0 + gutter 12）');
});

/* ② 正文标签零 computed 调用 */
ok('正文标签（span/p/li 带 class）零 getComputedStyle 调用', () => {
  const { doc, win, gcsCalls, pump } = makeEnv();
  for (let i = 0; i < 50; i++) {
    doc.body.appendChild(makeEl('span', { class: 'hljs-keyword' }));
    doc.body.appendChild(makeEl('p', { class: 'md-p' }));
    doc.body.appendChild(makeEl('li', { class: 'md-li' }));
  }
  const sb = createSb(doc, win);
  sb.start();
  while (pump()) {}
  // 桩里 body 无 id/class/style/hidden ⇒ 不在候选形状里，gcs 应为 0；
  // 150 个正文标签一个都不许进候选（真浏览器里 body 带 class 也只是 +1，与正文数量无关）
  assert.strictEqual(gcsCalls.length, 0, '正文标签一个都不许问 computed，实际 ' + gcsCalls.length + ' 次');
  assert.strictEqual(sb.recs.size, 0);
});

/* ③ 裸 div（无 id/class/style/hidden）不收编 —— 诚实边界 */
ok('无信号裸 div 不收编（诚实边界，与注释同口径）', () => {
  const { doc, win, pump } = makeEnv();
  const bare = makeEl('div', { overflow: 'auto', scrollHeight: 500, clientHeight: 100 });
  doc.body.appendChild(bare);
  const sb = createSb(doc, win);
  sb.start();
  while (pump()) {}
  assert.ok(!sb.recs.has(bare), '裸 div 不在候选形状里（漏网边界已写进注释）');
});

/* ④ 分片：一帧泵不完排下一帧，跨帧收齐 */
ok('分片扫描跨帧收齐（rAF 链不断）', () => {
  const { doc, win, pump } = makeEnv();
  // 造 30 个带 class 的容器：一帧 2ms 内查不完（桩里每次 gcs 计 0ms，但选择器 12 条每帧 ≤2 条 ⇒ 至少 6 帧）
  const boxes = [];
  for (let i = 0; i < 30; i++) {
    const b = makeEl('div', { class: 'sc-' + i, overflow: 'auto', scrollHeight: 500, clientHeight: 100 });
    doc.body.appendChild(b); boxes.push(b);
  }
  const sb = createSb(doc, win);
  sb.start();
  let frames = 0;
  while (pump()) { frames++; if (frames > 200) throw new Error('分片不收敛'); }
  assert.ok(frames >= 2, '必须跨帧（一帧全收 = 分片没生效），实际 ' + frames + ' 帧');
  for (const b of boxes) assert.ok(sb.recs.has(b), '跨帧后每个容器都收齐');
});

/* ⑤ 定向扫：新增子树里的容器 + 根自己是容器（走真 MO 回调） */
ok('定向扫（addedNodes 形状）：子树容器与根自身都收', () => {
  const { doc, win, pump, moInstances } = makeEnv();
  const sb = createSb(doc, win);
  sb.start();
  while (pump()) {}
  const sub = makeEl('div', { class: 'sub-root', overflow: 'auto', scrollHeight: 500, clientHeight: 100 });
  const inner = makeEl('div', { class: 'inner', overflow: 'auto', scrollHeight: 500, clientHeight: 100 });
  sub.appendChild(inner);
  doc.body.appendChild(sub);
  // 真 MO 回调形状：childList + addedNodes=[sub]（流式吐字是文本节点 ⇒ 不扫，这里钉元素子树）
  const mo = moInstances[moInstances.length - 1];
  mo.cb([{ type: 'childList', addedNodes: [sub] }]);
  while (pump()) {}
  assert.ok(sb.recs.has(sub), '子树根自己是容器要收');
  assert.ok(sb.recs.has(inner), '子树里的容器要收');
});

/* ⑥ 静态护栏：不许写回全树枚举 */
ok('静态护栏：sweep 不许 querySelectorAll(\'*\')', () => {
  const src = fs.readFileSync(path.join(root, 'src', 'renderer', 'sb.js'), 'utf8');
  // 剥注释（块注释 + 行注释）再查：历史论证注释里引用过旧写法，不算违规
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(!/querySelectorAll\('\*'\)/.test(code), '全树枚举 = 500ms 长任务回归（gap13/17 实锤）');
  assert.ok(/SWEEP_SELS/.test(code), '候选选择器表必须在');
  assert.ok(/SWEEP_SLICE_MS/.test(code), '分片预算必须在');
});

/* ⑦ 读写分批（2026-12 掉帧第三线）：一帧内先读完所有容器几何，再统一写 style。
   判据：给每个元素挂「读/写探针」（scrollHeight/clientHeight/getBoundingClientRect 记 R，
   style 写记 W），泵一帧 schedule —— 事件序列里最后一个 R 必须早于第一个 W。
   旧版 sync 逐容器「读→写→读 rect」交错，第二个容器起 R 落在 W 之后 = 强制重排，此判据必红。 */
ok('读写分批：一帧内所有几何读先于所有 style 写', () => {
  const { doc, win, pump } = makeEnv();
  const events = [];
  const boxes = [];
  for (let i = 0; i < 3; i++) {
    const b = makeEl('div', { id: 'box' + i, class: 'sc', overflow: 'auto', scrollHeight: 500, clientHeight: 100 });
    doc.body.appendChild(b); boxes.push(b);
  }
  const sb = createSb(doc, win);
  sb.start();
  while (pump()) {} // 先收编（收编期的读写不算：adopt 是一次性结构操作）
  // 挂探针：几何读记 R；style 用 Proxy 记 W（bar/thumb 是 sb 建的，从 rec 里拿）
  const watch = (el, tag) => {
    for (const k of ['scrollHeight', 'clientHeight', 'scrollTop']) {
      let v = el[k];
      Object.defineProperty(el, k, { get() { events.push('R:' + tag); return v; }, set(x) { v = x; }, configurable: true });
    }
    const rect = el.getBoundingClientRect;
    el.getBoundingClientRect = () => { events.push('R:' + tag); return rect(); };
    el.style = new Proxy(el.style, { set(t, k, v) { events.push('W:' + tag); t[k] = v; return true; } });
  };
  boxes.forEach((b, i) => {
    watch(b, 'box' + i);
    const rec = sb.recs.get(b);
    watch(rec.bar, 'bar' + i); watch(rec.thumb, 'thumb' + i);
  });
  sb.schedule();
  pump(); // 这一帧只跑 schedule（sweep 已收完，无别的 rAF）
  const firstW = events.indexOf(events.find((e) => e.startsWith('W:')));
  let lastR = -1;
  events.forEach((e, i) => { if (e.startsWith('R:')) lastR = i; });
  assert.ok(firstW >= 0 && lastR >= 0, '这一帧必须既有读又有写：' + events.join(','));
  assert.ok(lastR < firstW, '所有读必须先于所有写（读写交错=强制重排回归）：' + events.join(','));
});

/* ⑧ 静态护栏：sync 不许再回来（读写分批后唯一出口是 measure/apply） */
ok('静态护栏：schedule 走 measure/apply 两遍，不许逐容器读写交错', () => {
  const src = fs.readFileSync(path.join(root, 'src', 'renderer', 'sb.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(/function measure\(/.test(code) && /function apply\(/.test(code), 'measure/apply 必须在');
  assert.ok(!/function sync\(/.test(code), '旧 sync（读写交错）不许写回');
});

console.log('test-sb-sweep: ALL PASS (' + pass + ' 组)');
