// test/test-stream-append.js — 流式尾段「追加式快路 + 光标常驻」真浏览器验证（2026-12「Word 丝滑」P0）
//
// 为什么必须真引擎（同 test-cv-exemption 的理由）：这两刀改的全是**DOM 节点身份与生命周期**——
//   ① 光标旧实现挂在 liveEl 里，liveEl.innerHTML 每帧重建 ⇒ 光标节点每帧新建 ⇒ CSS 闪烁动画
//      每帧从 0 重启（屏上僵竖条）。P0-1 修后节点常驻；P0-3 再把它塞进末块行尾贴末字
//      （Word 式），节点身份仍须跨帧不变、且快路帧零 DOM 操作。
//   ② 快路只 append 文本节点：断行不再每帧重算。命中/回落的判定是纯函数，但「骨架形状对不对、
//      追加后 DOM 与全量渲染是否逐字等价」只有真 marked + 真 DOMPurify + 真 DOM 说了算。
// 纯文本断言钉不住节点身份（语法全合法，错在生命周期），必须真引擎跑。
//
// 手法：Electron 隐藏窗加载真 marked/purify/table-repair + 真 styles.css，从 app.js 源码里
// **切出真函数**（splitBlocks / canFastAppend / isPlainProse / renderStreamingMarkdown /
// renderMarkdown 及其依赖 decorateCodeBlocks / refineMarkdown / showTableWarn）注入执行 ——
// 不复制实现，改坏产品代码这里必红。
// 注入代码用普通字符串数组拼（不用模板串：两层转义会把 \n 变成真换行劈断字符串字面量）。
'use strict';
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const appSrc = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');

// 从 app.js 切函数体：**花括号配平**切到函数自己的闭括号。
// 旧版「切到第一个顶格 }」会被函数体内顶格的循环闭括号劈断（placeCursor 的 for(;;){} 实锤过：
// 后半段变游离代码，子进程 ReferenceError，光标挂载逻辑只跑一半 —— 症状极其误导）。
function cutFn(name) {
  const start = appSrc.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('app.js 里找不到 function ' + name);
  const open = appSrc.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < appSrc.length; i++) {
    const ch = appSrc[i];
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return appSrc.slice(start, i + 1); }
  }
  throw new Error('function ' + name + ' 花括号不配平');
}

// —— 子进程模式：Electron 里跑真 DOM 断言 ——
if (process.env.STREAM_APPEND_CHILD) {
  const { app, BrowserWindow } = require('electron');
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, offscreen: false } });
    await win.loadURL('about:blank');
    const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
    const payload = {
      marked: read('node_modules/marked/marked.min.js'),
      purify: read('node_modules/dompurify/dist/purify.min.js'),
      tableRepair: read('src/renderer/table-repair.js'),
      css: read('src/renderer/styles.css'),
      fns: ['splitBlocks', 'canFastAppend', 'isPlainProse', 'canFastAppendList', 'appendToBoldListTail',
        'canFastAppendStruct', 'appendToStructTail',
        'placeCursor', 'decorateCodeBlocks', 'refineMarkdown',
        'showTableWarn', 'renderMarkdown', 'renderStreamingMarkdown'].map(cutFn).join('\n'),
    };
    // 换行记号：在页面侧用 String.fromCharCode(10) 造，绕开两层字符串转义
    const L = [];
    L.push('(() => {');
    L.push('const P = ' + JSON.stringify(payload) + ';');
    L.push('const out = {}; const notes = [];');
    L.push('const NL = String.fromCharCode(10);');
    L.push('try {');
    L.push('(new Function(P.marked))();');
    L.push('(new Function(P.purify))();');
    L.push('(new Function(P.tableRepair))();');
    L.push('const style = document.createElement("style"); style.textContent = P.css; document.head.appendChild(style);');
    L.push('const state = { streaming: null, sessions: [] };');
    // TAIL_REBUILD_MS：从 app.js 源码切真值（尾段重画节流窗，2026-12 sj2-probe）——不复制字面量，
    // 产品改窗这里跟着变；切不到就红（护栏在父进程侧另钉一条）。
    const tailMs = /const TAIL_REBUILD_MS = (\d+);/.exec(appSrc);
    if (!tailMs) throw new Error('app.js 里找不到 TAIL_REBUILD_MS');
    L.push('const TAIL_REBUILD_MS = ' + tailMs[1] + ';');
    // 注入的函数住在 new Function 的作用域里，外层 const 对它们不可见 —— 常量必须拼进函数源串
    L.push('(new Function("state", "marked", "DOMPurify", "TableRepair", "hljs",');
    L.push('  "const TAIL_REBUILD_MS = " + ' + JSON.stringify(tailMs[1]) + ' + ";" + NL + P.fns + NL + "this.splitBlocks=splitBlocks;this.canFastAppend=canFastAppend;this.isPlainProse=isPlainProse;this.canFastAppendList=canFastAppendList;this.canFastAppendStruct=canFastAppendStruct;" +');
    L.push('  "this.renderMarkdown=renderMarkdown;this.renderStreamingMarkdown=renderStreamingMarkdown;"');
    L.push(')).call(window, state, window.marked, window.DOMPurify, window.TableRepair, { highlightElement() {} });');
    L.push('const mk = () => { for (const old of Array.from(document.body.querySelectorAll(".md"))) old.remove(); const d = document.createElement("div"); d.className = "md"; document.body.appendChild(d); return d; };');
    L.push('const st0 = () => ({ shown: "", liveText: null, phase: "answer", fastAppends: 0, tailRebuilds: 0, tailPaintAt: 0, tailBlocks: 0 });');
    L.push('const feed = (node, st, text) => { st.shown = text; renderStreamingMarkdown(node, st); };');
    // 强制画帧：把节流时钟拨回窗外（组 4/5 的「下一帧必须画出来」断言用；节流本身组 8 专测）
    L.push('const feedNow = (node, st, text) => { st.tailPaintAt = 0; feed(node, st, text); };');
    L.push('const cursorOf = (node) => node.querySelector(".stream-cursor");');
    L.push('const liveBlock = (node) => { const bs = node.querySelectorAll(":scope > .md-block"); return bs[bs.length - 1]; };');
    // 组 1：canFastAppend 纯函数正反例
    L.push('out.g1 = {');
    L.push('  plainExtend: canFastAppend("你好世界", "你好世界啊") === true,');
    L.push('  notExtend: canFastAppend("你好世界", "你好") === false,');
    L.push('  rewritten: canFastAppend("你好世界", "你好地球啊") === false,');
    L.push('  emptyPrev: canFastAppend("", "x") === false,');
    L.push('  nullPrev: canFastAppend(null, "x") === false,');
    L.push('  starMid: canFastAppend("你好", "你好**加粗") === false,');
    L.push('  backtick: canFastAppend("你好", "你好" + String.fromCharCode(96) + "code") === false,');
    L.push('  pipe: canFastAppend("你好", "你好|表格") === false,');
    L.push('  newline: canFastAppend("你好", "你好" + NL + "下一行") === false,');
    L.push('  heading: canFastAppend("你好", "你好# 标题") === false,');
    L.push('  listStart: canFastAppend("- 项", "- 项目") === false,');
    L.push('  orderedStart: canFastAppend("1. 项", "1. 项目") === false,');
    L.push('  html: canFastAppend("你好", "你好<b>") === false,');
    L.push('  trailingSpaces: canFastAppend("你好", "你好  ") === false,');
    L.push('  indent4: canFastAppend("    代", "    代码") === false,');
    L.push('  prose: isPlainProse("一段没有任何记号的中文散文。") === true,');
    L.push('  proseNotStar: isPlainProse("带**记号") === false,');
    L.push('};');
    // 组 2：光标节点身份跨帧不变（P0-1 的核心断言）
    L.push('{');
    L.push('  const node = mk(); const st = st0();');
    L.push('  feed(node, st, "第一段话");');
    L.push('  const c1 = cursorOf(node);');
    L.push('  feed(node, st, "第一段话继续长");');
    L.push('  const c2 = cursorOf(node);');
    L.push('  feed(node, st, "第一段话继续长" + NL + NL + "第二段");');
    L.push('  const c3 = cursorOf(node);');
    L.push('  out.g2 = {');
    L.push('    exists: !!c1,');
    L.push('    sameNodeAcrossFrames: c1 === c2 && c2 === c3,');
    L.push('    insideLastP: !!c3 && c3.parentNode === liveBlock(node).querySelector("p"),');
    L.push('    isLastOfP: !!c3 && c3.parentNode.lastChild === c3,');
    L.push('    thinkPhaseRemoved: (() => { st.phase = "think"; feed(node, st, st.shown + "x"); const ok = !cursorOf(node); st.phase = "answer"; return ok; })(),');
    L.push('    animationName: (() => { feed(node, st, st.shown + "y"); const c = cursorOf(node); return getComputedStyle(c).animationName === "cursor-blink"; })(),');
    L.push('  };');
    L.push('}');
    // 组 3：快路命中 + DOM 与全量渲染逐字等价
    L.push('{');
    L.push('  const node = mk(); const st = st0();');
    L.push('  const prose = "这是一段很长的纯中文散文没有任何结构记号它应当走追加式快路而不是每帧重建";');
    L.push('  feed(node, st, prose.slice(0, 10));');
    L.push('  const p1 = liveBlock(node).querySelector("p");');
    L.push('  const tn1 = p1 && p1.firstChild;');
    L.push('  let same = true;');
    L.push('  for (let i = 11; i <= prose.length; i++) {');
    L.push('    feed(node, st, prose.slice(0, i));');
    L.push('    const p = liveBlock(node).querySelector("p");');
    L.push('    if (!p || p.firstChild !== tn1) same = false;');
    L.push('  }');
    L.push('  const ref = mk();');
    L.push('  const refBlock = document.createElement("div"); refBlock.className = "md-block"; ref.appendChild(refBlock);');
    L.push('  renderMarkdown(refBlock, prose, false);');
    L.push('  out.g3 = {');
    L.push('    textNodeIdentity: same,');
    L.push('    hitsExpected: st.fastAppends >= prose.length - 11,');
    L.push('    rebuildsBounded: st.tailRebuilds <= 2,');
    L.push('    equalsFullRender: (() => { const cl = liveBlock(node).cloneNode(true); const cc = cl.querySelector(".stream-cursor"); if (cc) cc.remove(); return cl.innerHTML.trim() === refBlock.innerHTML.trim(); })(),');
    L.push('    paintedLen: node.dataset.paintedLen === String(prose.length),');
    L.push('  };');
    L.push('  notes.push("g3 fast=" + st.fastAppends + " rebuild=" + st.tailRebuilds);');
    L.push('}');
    // 组 4：结构记号出现 → 回落全量，画出来的必须是对的
    L.push('{');
    L.push('  const node = mk(); const st = st0();');
    L.push('  feed(node, st, "前面是散文");');
    L.push('  feedNow(node, st, "前面是散文，后面**加粗**");');
    L.push('  const strong = liveBlock(node).querySelector("strong");');
    L.push('  feedNow(node, st, "前面是散文，后面**加粗**" + NL + NL + "| a | b |" + NL + "| --- | --- |" + NL + "| 1 | 2 |");');
    L.push('  const table = node.querySelector("table");');
    L.push('  const fence = String.fromCharCode(96, 96, 96);');
    L.push('  feedNow(node, st, st.shown + NL + NL + fence + "js" + NL + "const a = 1;");');
    L.push('  out.g4 = {');
    L.push('    strongRendered: !!strong && strong.textContent === "加粗",');
    L.push('    tableRendered: !!table,');
    L.push('    fenceNoThrow: true,');
    L.push('    cursorStillThere: !!cursorOf(node),');
    L.push('    cursorFallbackOutside: cursorOf(node).parentNode === node,');
    L.push('  };');
    L.push('}');
    // 组 5：块数增减 + 看门狗清缓存（liveText=null）不画错
    L.push('{');
    L.push('  const node = mk(); const st = st0();');
    L.push('  feed(node, st, "甲");');
    L.push('  feed(node, st, "甲" + NL + NL + "乙");');
    L.push('  feed(node, st, "甲" + NL + NL + "乙" + NL + NL + "丙");');
    L.push('  const n3 = node.querySelectorAll(":scope > .md-block").length;');
    L.push('  st.liveText = null;');
    L.push('  feed(node, st, "甲" + NL + NL + "乙" + NL + NL + "丙丁");');
    L.push('  const last = liveBlock(node);');
    L.push('  out.g5 = {');
    L.push('    threeBlocks: n3 === 3,');
    L.push('    afterReset: last.textContent.indexOf("丙丁") >= 0,');
    L.push('    cursorInLastP: cursorOf(node).parentNode === last.querySelector("p"),');
    L.push('    doneBlocksUntouched: node.children[0].textContent.indexOf("甲") >= 0 && node.children[1].textContent.indexOf("乙") >= 0,');
    L.push('  };');
    L.push('}');
    // 组 6：CSS 末块 margin 收口（光标在场/缺席两种形状）
    L.push('{');
    L.push('  const node = mk(); const st = st0();');
    L.push('  feed(node, st, "只有一段");');
    L.push('  const p = liveBlock(node).querySelector("p");');
    L.push('  const withCursor = getComputedStyle(p).marginBottom === "0px";');
    L.push('  cursorOf(node).remove();');
    L.push('  const withoutCursor = getComputedStyle(p).marginBottom === "0px";');
    L.push('  out.g6 = { withCursor, withoutCursor };');
    L.push('}');
    // 组 8：尾段重画节流（2026-12 sj2-probe）——结构尾段同块长字按窗节流；块边界/改写/清缓存必画；
    // 纯散文快路不受节流；窗过后欠账补上且与全量渲染逐字等价
    L.push('{');
    L.push('  const node = mk(); const st = st0();');
    L.push('  const fence = String.fromCharCode(96, 96, 96);');
    // ⚠ 围栏必须**闭合**：splitBlocks 的 inFence 态下空行不分块 —— 不闭合的话下面
    // full2 的 \\n\\n 会被吸进围栏，「块边界帧」根本不存在（上一版 boundaryPainted 恒红的根因）。
    L.push('  const base = fence + "js" + NL + "const a = 1;" + NL + fence;');
    L.push('  feed(node, st, base);');
    L.push('  const rb0 = st.tailRebuilds;');
    L.push('  feed(node, st, base + NL + "const b = 2;");');
    L.push('  const throttled = st.tailRebuilds === rb0;');
    L.push('  const paintedOld = node.dataset.paintedLen === String(base.length);');
    L.push('  st.tailPaintAt = 0;');
    L.push('  feed(node, st, base + NL + "const b = 2;" + NL + "const c = 3;");');
    L.push('  const caughtUp = node.dataset.paintedLen === String(st.shown.length);');
    L.push('  const node2 = mk(); const st2 = st0();');
    L.push('  feed(node2, st2, base);');
    L.push('  const full2 = base + NL + NL + "新块带**记号**继续长";');
    L.push('  feed(node2, st2, full2);');
    // 块边界帧：新块骨架当帧建、旧尾块当帧转 done（节流只欠「同一尾块内长字」的账）。
    // 新尾块若是纯散文，骨架已把全文画上（paintedLen 走快路语义），断言只钉块结构。
    L.push('  const boundaryPainted = node2.querySelectorAll(":scope > .md-block").length === 2 && node2.children[0].dataset.done === "1";');
    L.push('  st2.tailPaintAt = 0; feed(node2, st2, full2);');
    L.push('  const boundaryCaughtUp = node2.dataset.paintedLen === String(full2.length);');
    L.push('  const node3 = mk(); const st3 = st0();');
    L.push('  feed(node3, st3, base + NL + "const a = 1;");');
    L.push('  feed(node3, st3, base + NL + "const z = 9;");');
    L.push('  const rewritePainted = node3.dataset.paintedLen === String(st3.shown.length);');
    L.push('  const node4 = mk(); const st4 = st0();');
    L.push('  const prose = "这是一段没有任何记号的中文散文它应当逐帧走快路不受节流窗影响";');
    L.push('  feed(node4, st4, prose.slice(0, 10));');
    L.push('  for (let i = 11; i <= prose.length; i++) feed(node4, st4, prose.slice(0, i));');
    L.push('  const proseFast = st4.fastAppends >= prose.length - 11;');
    L.push('  const ref8 = document.createElement("div"); ref8.className = "md-block";');
    L.push('  renderMarkdown(ref8, st.shown, false);');
    L.push('  const cl8 = liveBlock(node).cloneNode(true); const cc8 = cl8.querySelector(".stream-cursor"); if (cc8) cc8.remove();');
    L.push('  out.g8 = {');
    L.push('    throttledSameBlock: throttled,');
    L.push('    paintedLenNotAdvanced: paintedOld,');
    L.push('    caughtUpAfterWindow: caughtUp,');
    L.push('    blockBoundaryAlwaysPaints: boundaryPainted,');
    L.push('    boundaryCaughtUpAfterWindow: boundaryCaughtUp,');
    L.push('    rewriteAlwaysPaints: rewritePainted,');
    L.push('    proseFastPathUnthrottled: proseFast,');
    L.push('    equalsFullRender: cl8.innerHTML.trim() === ref8.innerHTML.trim(),');
    L.push('  };');
    L.push('  notes.push("g8 rebuild=" + st.tailRebuilds + " fast=" + st4.fastAppends);');
    L.push('}');
    // 组 7：P0-3 光标入行 —— 与末字同一行（Word 验收判据）+ 快路帧零 DOM 操作
    L.push('{');
    L.push('  const node = mk(); const st = st0();');
    L.push('  feed(node, st, "光标要贴着最后一个字");');
    L.push('  const p = liveBlock(node).querySelector("p");');
    L.push('  const range = document.createRange();');
    L.push('  range.selectNodeContents(p.firstChild);');
    L.push('  const tr = range.getBoundingClientRect();');
    L.push('  const cr = cursorOf(node).getBoundingClientRect();');
    L.push('  const sameLine = cr.top >= tr.top - 1 && cr.bottom <= tr.bottom + 1 && cr.left >= tr.right - 2;');
    L.push('  let muts = 0;');
    L.push('  const mo = new MutationObserver((ms) => { muts += ms.length; });');
    L.push('  mo.observe(node, { childList: true, subtree: true, characterData: true });');
    L.push('  feed(node, st, "光标要贴着最后一个字继续长");');
    L.push('  feed(node, st, "光标要贴着最后一个字继续长啊");');
    L.push('  mo.takeRecords();');
    L.push('  mo.disconnect();');
    L.push('  out.g7 = { sameLineAsLastChar: sameLine, fastFrameNoDomChurn: muts === 0 };');
    L.push('}');
    // 组 9：列表快路（2026-12「列表处顿一下」）—— `- **加粗**：正文` 的纯延长逐帧追加、
    // 不受 90ms 节流；li/strong 节点身份跨帧不变；新 li（换行）回落全量画对；与全量渲染逐字等价
    L.push('{');
    L.push('  const item1 = \"- **第一站**：溪口的豆腐坊。\";');
    L.push('  out.g9pure = {');
    L.push('    extend: canFastAppendList(item1, item1 + \"老板娘正在磨豆子\") === true,');
    L.push('    notExtend: canFastAppendList(item1, \"- **第一站**：溪口\") === false,');
    L.push('    emptyPrev: canFastAppendList(\"\", item1) === false,');
    L.push('    nullPrev: canFastAppendList(null, item1) === false,');
    L.push('    newlineDelta: canFastAppendList(item1, item1 + NL + \"- **第二站**：茶园\") === false,');
    L.push('    halfBoldDelta: canFastAppendList(item1, item1 + \"后面**加粗\") === false,');
    L.push('    backtickDelta: canFastAppendList(item1, item1 + String.fromCharCode(96)) === false,');
    L.push('    plainPrev: canFastAppendList(\"普通散文\", \"普通散文继续\") === false,');
    L.push('    noColon: canFastAppendList(\"- **第一站**\", \"- **第一站**x\") === false,');
    L.push('    emptyBody: canFastAppendList(\"- **第一站**：\", \"- **第一站**：x\") === false,');
    L.push('    mixedPrev: canFastAppendList(\"散文行\" + NL + item1, \"散文行\" + NL + item1 + \"x\") === false,');
    L.push('    pipeInPrev: canFastAppendList(\"- **a**：x|y\", \"- **a**：x|yz\") === false,');
    L.push('    trailingSpaces: canFastAppendList(item1, item1 + \"x  \") === false,');
    L.push('    twoItemsExtend: canFastAppendList(item1 + NL + \"- **第二站**：半山\", item1 + NL + \"- **第二站**：半山的茶园\") === true,');
    L.push('    nlOnlyDelta: canFastAppendList(item1, item1 + NL) === true,');
    L.push('    afterNlExtend: canFastAppendList(item1 + NL, item1 + NL + \"x\") === true,');
    L.push('    doubleNl: canFastAppendList(item1, item1 + NL + NL) === false,');
    L.push('    nlThenText: canFastAppendList(item1, item1 + NL + \"x\") === false,');
    L.push('    nlAlreadyTrailing: canFastAppendList(item1 + NL, item1 + NL + NL) === false,');
    L.push('  };');
    L.push('  const node = mk(); const st = st0();');
    L.push('  feed(node, st, item1);');
    L.push('  const ul1 = liveBlock(node).querySelector(\"ul\");');
    L.push('  const li1 = ul1 && ul1.lastElementChild;');
    L.push('  const strong1 = li1 && li1.querySelector(\"strong\");');
    L.push('  const tail = \"老板娘正在磨豆子，石磨转动的声音低沉而均匀，像某种古老的心跳。\";');
    L.push('  let sameNodes = true;');
    L.push('  for (let i = 1; i <= tail.length; i++) {');
    L.push('    feed(node, st, item1 + tail.slice(0, i));');
    L.push('    const u = liveBlock(node).querySelector(\"ul\");');
    L.push('    if (!u || u !== ul1 || u.lastElementChild !== li1 || li1.querySelector(\"strong\") !== strong1) sameNodes = false;');
    L.push('  }');
    L.push('  const fastHits = st.fastAppends >= tail.length - 1;');
    L.push('  const rebuildsBounded = st.tailRebuilds <= 2;');
    L.push('  const item2head = \"- **第二站**：半山的茶园。\";');
    L.push('  const two = item1 + tail + NL + item2head;');
    // 真实流式是逐字过边界：先「\\n」帧（准入放行、DOM 不动），再逐字长出新 li。
    // 「\\n-」帧（换行+裸连字符）marked 仍画成旧 li 的懒延续 —— DOM 不变，允许欠账；
    // 「\\n- 」帧（列表头成形）是**列表项边界**，必须当帧全量画（newListItem 豁免节流）。
    L.push('  const one = item1 + tail;');
    L.push('  const rbBeforeNl = st.tailRebuilds;');
    L.push('  feed(node, st, one + NL);');
    L.push('  const nlFrameFast = st.tailRebuilds === rbBeforeNl && liveBlock(node).querySelectorAll(\"ul > li\").length === 1;');
    L.push('  let boundaryPainted = true;');
    L.push('  for (let i = 1; i <= item2head.length; i++) {');
    L.push('    const rb = st.tailRebuilds;');
    L.push('    feed(node, st, one + NL + item2head.slice(0, i));');
    L.push('    if (i === 2 && st.tailRebuilds === rb) boundaryPainted = false;');
    L.push('  }');
    L.push('  const lis = liveBlock(node).querySelectorAll(\"ul > li\");');
    L.push('  const newLiPainted = nlFrameFast && boundaryPainted && lis.length === 2 && lis[1].textContent.indexOf(\"半山的茶园\") >= 0;');
    L.push('  const tail2 = \"露水还挂在叶尖上，采茶人戴着斗笠。\";');
    L.push('  const li2 = lis[1];');
    L.push('  let same2 = true;');
    L.push('  for (let i = 1; i <= tail2.length; i++) {');
    L.push('    feed(node, st, two + tail2.slice(0, i));');
    L.push('    const u = liveBlock(node).querySelector(\"ul\");');
    L.push('    if (!u || u.lastElementChild !== li2) same2 = false;');
    L.push('  }');
    L.push('  const ref9 = document.createElement(\"div\"); ref9.className = \"md-block\";');
    L.push('  renderMarkdown(ref9, st.shown, false);');
    L.push('  const cl9 = liveBlock(node).cloneNode(true); const cc9 = cl9.querySelector(\".stream-cursor\"); if (cc9) cc9.remove();');
    L.push('  out.g9 = {');
    L.push('    nodeIdentityAcrossFrames: sameNodes && same2,');
    L.push('    fastHitsExpected: fastHits,');
    L.push('    rebuildsBounded: rebuildsBounded,');
    L.push('    newLiPaintedOnBoundary: newLiPainted,');
    L.push('    equalsFullRender: cl9.innerHTML.trim() === ref9.innerHTML.trim(),');
    L.push('    paintedLen: node.dataset.paintedLen === String(st.shown.length),');
    L.push('    cursorFallbackOutside: (() => { const c = cursorOf(node); return !!c && c.parentNode === node; })(),');
    L.push('  };');
    L.push('  notes.push(\"g9 fast=\" + st.fastAppends + \" rebuild=\" + st.tailRebuilds);');
    L.push('}');
    // 组 10：结构快路（2026-12「干活时输出顿顿的」）—— 带记号尾段（行内代码/加粗/列表/标题）
    // 的纯延长逐帧追加 + 等价校验，不受 90ms 节流；校验不过必须回滚走全量画对
    L.push('{');
    L.push('  const BT = String.fromCharCode(96);');
    L.push('  const p10 = "先看 " + BT + "src/app.js" + BT + " 这个文件的实现细节，";');
    L.push('  out.g10pure = {');
    L.push('    codeExtend: canFastAppendStruct(p10, p10 + "注意入口函数") === true,');
    L.push('    boldExtend: canFastAppendStruct("这是**加粗**后的散文，", "这是**加粗**后的散文，继续长") === true,');
    L.push('    plainItemExtend: canFastAppendStruct("- 普通列表项的正文，", "- 普通列表项的正文，继续长") === true,');
    L.push('    headingExtend: canFastAppendStruct("## 二级标题", "## 二级标题继续") === true,');
    L.push('    notExtend: canFastAppendStruct(p10, "先看") === false,');
    L.push('    emptyPrev: canFastAppendStruct("", "x") === false,');
    L.push('    nullPrev: canFastAppendStruct(null, "x") === false,');
    L.push('    rewritten: canFastAppendStruct(p10, p10.slice(0, -1) + "x") === false,');
    L.push('    halfTickPrev: canFastAppendStruct("半个 " + BT + "代码", "半个 " + BT + "代码续") === false,');
    L.push('    openFence: canFastAppendStruct(String.fromCharCode(96,96,96) + "js" + NL + "const a=1;", String.fromCharCode(96,96,96) + "js" + NL + "const a=1;" + NL + "x") === false,');
    L.push('    pipeLine: canFastAppendStruct("| a | b |", "| a | b |x") === false,');
    L.push('    deltaMark: canFastAppendStruct(p10, p10 + "后面**加粗") === false,');
    L.push('    deltaNewline: canFastAppendStruct(p10, p10 + NL + "下一行") === false,');
    L.push('    nlOnlyDelta: canFastAppendStruct("- 普通项正文", "- 普通项正文" + NL) === true,');
    L.push('    trailingSpaces: canFastAppendStruct(p10, p10 + "x  ") === false,');
    L.push('  };');
    L.push('  const node = mk(); const st = st0();');
    L.push('  feed(node, st, p10);');
    L.push('  const par = liveBlock(node).querySelector("p");');
    L.push('  const codeEl = par && par.querySelector("code");');
    L.push('  const tail10 = "入口函数在文件末尾注册，注意别改错位置。";');
    L.push('  let sameNodes = true;');
    L.push('  for (let i = 1; i <= tail10.length; i++) {');
    L.push('    feed(node, st, p10 + tail10.slice(0, i));');
    L.push('    const pp = liveBlock(node).querySelector("p");');
    L.push('    if (!pp || pp !== par || pp.querySelector("code") !== codeEl) sameNodes = false;');
    L.push('  }');
    L.push('  const fastHits = st.fastAppends >= tail10.length - 1;');
    L.push('  const rebuildsBounded = st.tailRebuilds <= 2;');
    // 半个加粗中间态：等价校验必须拦下（追加后 marked 解析结果不同）→ 回滚全量画对
    L.push('  const half = p10 + tail10 + "后面**加粗";');
    L.push('  feed(node, st, half);');
    L.push('  const closed = half + "**闭合了";');
    // 半个 ** 的中间态帧：delta 含记号 → 结构快路拒入（正确），落节流窗欠账（同毫秒连喂
    // 的测试形状；真实流式 90ms 后必画，g8 专测节流本身）。闭合帧 feedNow 拨开节流窗 →
    // 全量路径画出 strong —— 断言的是「快路没把半个加粗画错、回落画对」，不是节流窗。
    L.push('  feedNow(node, st, closed);');
    L.push('  const strongOk = !!liveBlock(node).querySelector("strong") && liveBlock(node).textContent.indexOf("加粗") >= 0;');
    L.push('  const ref10 = document.createElement("div"); ref10.className = "md-block";');
    L.push('  renderMarkdown(ref10, st.shown, false);');
    L.push('  const cl10 = liveBlock(node).cloneNode(true); const cc10 = cl10.querySelector(".stream-cursor"); if (cc10) cc10.remove();');
    L.push('  out.g10 = {');
    L.push('    nodeIdentityAcrossFrames: sameNodes,');
    L.push('    fastHitsExpected: fastHits,');
    L.push('    rebuildsBounded: rebuildsBounded,');
    L.push('    halfBoldFallsBackCorrectly: strongOk,');
    L.push('    equalsFullRender: cl10.innerHTML.trim() === ref10.innerHTML.trim(),');
    L.push('    paintedLen: node.dataset.paintedLen === String(st.shown.length),');
    L.push('  };');
    L.push('  notes.push("g10 fast=" + st.fastAppends + " rebuild=" + st.tailRebuilds);');
    L.push('}');
    L.push('} catch (e) { out.fatal = String((e && e.stack) || e); }');
    L.push('out.notes = notes;');
    L.push('return out;');
    L.push('})()');
    const result = await win.webContents.executeJavaScript(L.join('\n')).catch((e) => ({ fatal: 'EXEC-REJECT ' + String((e && e.stack) || e) }));
    console.log('STREAM-APPEND-RESULT ' + JSON.stringify(result));
    const groups = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8', 'g9', 'g9pure', 'g10', 'g10pure'];
    const allOk = !result.fatal && groups.every((g) => result[g] && Object.values(result[g]).every(Boolean));
    app.exit(allOk ? 0 : 1);
  });
} else {
  // —— 父进程：静态护栏 + 派 Electron 子进程 ——
  const assert = require('assert');
  // 护栏 1：光标不许写回 liveEl.appendChild（那正是「每帧重建动画重启」的病根）；
  // 入行由 placeCursor 统一负责（行尾贴末字；容器块回落块外），且位置已对时零 DOM 操作
  assert.ok(!/liveEl\.appendChild\(c\)/.test(appSrc), '光标不许再挂进 liveEl（innerHTML 重建区）');
  assert.ok(/function placeCursor\(/.test(appSrc), 'placeCursor 必须在（光标入行）');
  assert.ok(cutFn('placeCursor').includes('cur.parentNode === host && host.lastChild === cur'), 'placeCursor 位置已对必须零 DOM 操作（防动画重启复发）');
  assert.ok(cutFn('renderStreamingMarkdown').includes('const stack = [node]'), '找光标必须用确定性树遍历（querySelector 隐藏窗偶发漏报实锤）');
  // 护栏 2：快路判定必须存在且被 renderStreamingMarkdown 调用
  assert.ok(/function canFastAppend\(/.test(appSrc), 'canFastAppend 必须在');
  const rsm = cutFn('renderStreamingMarkdown');
  assert.ok(rsm.includes('canFastAppend(prev, liveText)'), '快路必须真接在尾段渲染上');
  assert.ok(rsm.includes('nodeValue = liveText'), '快路必须是文本节点追加，不是 innerHTML');
  // 护栏 2b：尾段节流窗必须在（2026-12 sj2-probe：结构尾段每帧全量重建 = 流式滚动掉帧主负载）
  assert.ok(/const TAIL_REBUILD_MS = \d+;/.test(appSrc), 'TAIL_REBUILD_MS 必须在（尾段重画节流窗）');
  assert.ok(rsm.includes('TAIL_REBUILD_MS'), '节流窗必须真接在尾段重画上');
  assert.ok(rsm.includes('st.tailBlocks === blocks.length'), '块边界帧必须绕过节流（新块当帧建骨架）');
  // 护栏 2c：列表快路必须在且真接线（2026-12「列表处顿一下」：- **加粗**：正文 的纯延长
  // 逐帧追加，不受 90ms 节流 —— 少了它，列表尾块每 90ms 全量重建，屏上一顿一顿）
  assert.ok(/function canFastAppendList\(/.test(appSrc), 'canFastAppendList 必须在（列表快路准入）');
  assert.ok(/function appendToBoldListTail\(/.test(appSrc), 'appendToBoldListTail 必须在（列表快路 DOM 侧）');
  assert.ok(rsm.includes('!canFastAppendList(prev, liveText)'), '列表快路必须绕过节流窗');
  assert.ok(rsm.includes('appendToBoldListTail(liveEl, prev, liveText)'), '列表快路必须真接在尾段渲染上');
  assert.ok(rsm.includes('!newListItem'), '新 li 中间态必须绕过节流窗（列表项边界与块边界同级）');
  // 护栏 2d：结构快路必须在且真接线（2026-12「干活时输出顿顿的」：带记号尾段的纯延长
  // 逐帧追加 + 等价校验，不受 90ms 节流 —— 少了它，干活输出全落节流窗，屏上一顿一顿）
  assert.ok(/function canFastAppendStruct\(/.test(appSrc), 'canFastAppendStruct 必须在（结构快路准入）');
  assert.ok(/function appendToStructTail\(/.test(appSrc), 'appendToStructTail 必须在（结构快路 DOM 侧 + 等价校验）');
  assert.ok(rsm.includes('!canFastAppendStruct(prev, liveText)'), '结构快路必须绕过节流窗');
  assert.ok(rsm.includes('appendToStructTail(liveEl, prev, liveText)'), '结构快路必须真接在尾段渲染上');
  assert.ok(cutFn('appendToStructTail').includes('tn.nodeValue = baseVal'), '等价校验不过必须回滚（画错一帧都不可能）');
  // 护栏 3：CSS 末块规则必须跳过光标（:last-child 会认到光标 span 上）
  const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'styles.css'), 'utf8');
  assert.ok(css.includes('.md-block:not(:has(~ .md-block))'), '末块 margin 收口必须用 :not(:has(~ .md-block))（跳过光标）');
  console.log('ok   静态护栏：光标位置 / 快路接线 / CSS 末块规则');

  const electronPath = require('electron');
  const env = Object.assign({}, process.env, { STREAM_APPEND_CHILD: '1' });
  delete env.ELECTRON_RUN_AS_NODE;
  let out;
  try {
    out = execFileSync(electronPath, [__filename], { env, encoding: 'utf8', timeout: 90000 });
  } catch (e) {
    console.error((e.stdout || '') + (e.stderr || ''));
    throw new Error('真浏览器流式快路断言失败（exit ' + e.status + '）');
  }
  const m = /STREAM-APPEND-RESULT (\{[\s\S]*?\})\r?\n/.exec(out);
  assert.ok(m, '子进程必须打出 STREAM-APPEND-RESULT');
  const r = JSON.parse(m[1]);
  assert.ok(!r.fatal, '子进程抛错：' + r.fatal);
  let pass = 0, fail = 0;
  for (const g of ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8', 'g9', 'g9pure', 'g10', 'g10pure']) {
    for (const [k, v] of Object.entries(r[g] || {})) {
      if (v === true) { pass++; console.log('  ok  ' + g + '.' + k); }
      else { fail++; const line = 'FAIL  ' + g + '.' + k + ' :: ' + JSON.stringify(v); console.log(line); console.error(line); }
    }
  }
  console.log('\nstream-append: ' + pass + ' 过 / ' + fail + ' 挂' + (r.notes && r.notes.length ? '（' + r.notes.join('；') + '）' : ''));
  process.exit(fail ? 1 : 0);
}
