// src/main/doc-extract.js — 「文档目录」里的 Office 文档 → 纯文本提取器（2026-12 方案 B）
//
// 背景：写死规则（src/shared/doctype-guard.js）按扩展名拦工作文档，**不随目录变**——
// 用户要为标书类工作开一个明确指定的「文档目录」（方案 B）：只有那个目录里的
// docx/xlsx/pptx（及对应宏格式）允许提取正文给模型读，其余地方照旧硬拦。
//
// 边界（与 doctype-guard 的分工，改前必读）：
//   · 这里只做「二进制容器 → 文本」这一件事：OOXML 本质是 zip+xml，用 Node 内置 zlib
//     就能解开，**不引入任何第三方依赖**（装包要过安装闸，且解析库本身就是新攻击面）。
//   · 「能不能读」的判定不在这里：tools.js 先过 validatePathIn / 禁碰名单 / doctype 闸门，
//     确认路径确实落在用户设置的文档目录内，才调进来。本模块不做任何权限判断。
//   · PDF（2026-12 第二批）：**文本层**可提取 —— FlateDecode 用内置 zlib 解，字符映射走
//     ToUnicode CMap / WinAnsi；扫描件（无文本层）、加密、LZW/DCT 等非 Flate 压缩明确报错。
//     不渲染版面：只取文字，页序按对象序（间接 /Pages 树不追，note 里说清）。
//   · 老格式 .doc .xls .ppt / WPS 专有 .wps .et .dps **不支持**（不是 zip 容器）：
//     返回明确错误让用户另存，绝不猜、绝不吐乱码。
//   · 提取是**有损**的：只取正文文本（表格按行/单元格拼），丢弃样式、批注、修订、
//     嵌入对象、公式排版。结果里必须带 note 说明这一点 —— 模型不该把提取文本
//     当成文件的全部（与 read_file「绝不静默截断」同一条纪律）。
//
// 防御性上限（文档是外部输入，可能恶意构造）：
//   · 文件体积 ≤ 64MB；zip 条目数 ≤ 4096；单条目解压后 ≤ 64MB、合计 ≤ 256MB（防 zip 炸弹）；
//   · 只解 store(0) / deflate(8) 两种压缩法，其余（加密/未知）明确报错；
//   · 加密的 OOXML（CFB 容器，头是 D0 CF 11 E0）直接报「文档已加密」。
//
// 纯 node 可测（test/test-doc-extract.js）：不 require electron，不碰设置，不判权限。

'use strict';

const fs = require('fs');
const zlib = require('zlib');

const FILE_CAP = 64 * 1024 * 1024;        // 容器文件本身上限
const ENTRY_CAP = 64 * 1024 * 1024;       // 单条目解压上限
const TOTAL_CAP = 256 * 1024 * 1024;      // 全部条目解压合计上限
const ENTRY_COUNT_CAP = 4096;             // 条目数上限
const TEXT_CAP = 4 * 1024 * 1024;         // 提取文本上限（超出截断并明说）

// 支持提取的扩展名（小写）。与 doctype-guard 的 DOC_LABELS 是子集关系：
// 表里没有的（doc/xls/wps/et/dps…）在 extract() 里给「怎么办」的明确文案。
const EXTRACTABLE = new Set(['docx', 'docm', 'dotx', 'dotm', 'xlsx', 'xlsm', 'xltx', 'xltm', 'pptx', 'pptm', 'potx', 'potm', 'pdf']);

/* ---------------- 最小 zip 读取器（只认 EOCD → 中央目录 → 本地头） ---------------- */

// 找 End Of Central Directory（签名 0x06054b50，从尾部往前扫，注释最长 65535）。
function findEocd(buf) {
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

// 解析中央目录 → [{name, method, compSize, uncompSize, localOffset}]。
// 不处理 zip64（>4GB 的 Office 文档不存在于本项目场景；遇到明确报错而不是错读）。
function readCentralDir(buf) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 zip/OOXML 容器（找不到中央目录）');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  if (count > ENTRY_COUNT_CAP) throw new Error('zip 条目过多（' + count + ' > ' + ENTRY_COUNT_CAP + '），拒绝解析');
  const entries = [];
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error('中央目录损坏（第 ' + (i + 1) + ' 条）');
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOffset = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    entries.push({ name, method, compSize, uncompSize, localOffset });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// 读单个条目的解压内容。compSize/uncompSize 以**中央目录**为准（本地头可能置 0 用 data descriptor）。
function readEntry(buf, entry) {
  if (entry.uncompSize > ENTRY_CAP) throw new Error('条目「' + entry.name + '」解压后过大（' + entry.uncompSize + ' 字节），拒绝解析');
  const lo = entry.localOffset;
  if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) throw new Error('本地文件头损坏：' + entry.name);
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const start = lo + 30 + nameLen + extraLen;
  const data = buf.slice(start, start + entry.compSize);
  if (entry.method === 0) return data;
  if (entry.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: ENTRY_CAP });
  throw new Error('条目「' + entry.name + '」用了不支持的压缩法（method=' + entry.method + '，可能已加密）');
}

// 一次读多个需要的条目；合计解压量超上限即停（防炸弹）。返回 Map<name, Buffer>。
function readEntries(buf, wanted) {
  const all = readCentralDir(buf);
  const out = new Map();
  let total = 0;
  for (const e of all) {
    if (!wanted(e.name)) continue;
    const data = readEntry(buf, e);
    total += data.length;
    if (total > TOTAL_CAP) throw new Error('解压总量超过上限（' + TOTAL_CAP + ' 字节），拒绝解析');
    out.set(e.name, data);
  }
  return out;
}

/* ---------------- XML 文本抽取（正则级，不引解析器） ---------------- */

// XML 实体反转义（五个预定义 + 数字实体）。顺序：&amp; 必须最后。
function unescapeXml(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeChar(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeChar(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}
function safeChar(n) {
  try { return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ''; } catch { return ''; }
}

// 抽出所有 <tag …>文本</tag> 与自闭合空标签之间的文本。tag 可带命名空间前缀（w:t / a:t / t）。
// 只用于「取正文」，不试图理解结构 —— 结构级信息（段落/行/单元格）由调用方按容器语义拼。
function textsOf(xml, tag) {
  const re = new RegExp('<(?:[A-Za-z0-9]+:)?' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?' + tag + '>', 'g');
  const out = [];
  let m;
  while ((m = re.exec(xml))) out.push(unescapeXml(m[1]));
  return out;
}

/* ---------------- docx：word/document.xml → 段落文本 ---------------- */

function extractDocx(buf) {
  const parts = readEntries(buf, (n) => n === 'word/document.xml');
  const doc = parts.get('word/document.xml');
  if (!doc) throw new Error('容器里没有 word/document.xml（不是 Word 文档，或已损坏）');
  const xml = doc.toString('utf8');
  // 按段落切：每个 <w:p> 里的 <w:t> 拼成一行；<w:tab/> 记 \t、<w:br/> 记换行。
  const paras = [];
  const pRe = /<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>/g;
  let m;
  while ((m = pRe.exec(xml))) {
    const seg = m[0]
      .replace(/<w:tab(?:\s[^>]*)?\/>/g, '\u0001TAB\u0001')
      .replace(/<w:br(?:\s[^>]*)?\/>/g, '\u0001BR\u0001');
    let line = textsOf(seg, 't').join('');
    // textsOf 已把 tab/br 占位符吞掉（它们在 w:t 之外），改为在拼接前逐段扫：
    // 简化实现 —— 直接按出现顺序扫 w:t / 占位符。
    line = '';
    const tokRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|\u0001TAB\u0001|\u0001BR\u0001/g;
    let t;
    while ((t = tokRe.exec(seg))) {
      if (t[0] === '\u0001TAB\u0001') line += '\t';
      else if (t[0] === '\u0001BR\u0001') line += '\n';
      else line += unescapeXml(t[1]);
    }
    paras.push(line);
  }
  // 表格里的段落也在 w:p 里，天然被上面覆盖（丢失行列结构 —— note 里说明）。
  return paras.join('\n');
}

/* ---------------- xlsx：sharedStrings + 各 sheet → 行文本（单元格以 \t 分隔） ---------------- */

function extractXlsx(buf) {
  const parts = readEntries(buf, (n) => n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const wb = parts.get('xl/workbook.xml');
  if (!wb) throw new Error('容器里没有 xl/workbook.xml（不是 Excel 工作簿，或已损坏）');
  // sheet 名与顺序：<sheet name="…" sheetId="…" r:id="rIdN"/>；rId → 文件映射在 workbook.xml.rels。
  // 简化：按 worksheets/sheetN.xml 的 N 排序，名字按 workbook.xml 里出现顺序对齐（Office 保存时两者一致；
  // 不一致时以文件名标注，绝不猜）。
  const rels = readEntries(buf, (n) => n === 'xl/_rels/workbook.xml.rels').get('xl/_rels/workbook.xml.rels');
  const relMap = new Map();
  if (rels) {
    const relRe = /<Relationship[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"[^>]*\/>/g;
    let r;
    while ((r = relRe.exec(rels.toString('utf8')))) relMap.set(r[1], r[2]);
  }
  const sheetTags = [];
  const shRe = /<sheet\s[^>]*name="([^"]*)"[^>]*r:id="([^"]+)"[^>]*\/>/g;
  let s;
  while ((s = shRe.exec(wb.toString('utf8')))) sheetTags.push({ name: unescapeXml(s[1]), rid: s[2] });

  // 共享字符串表：<si> 里所有 <t> 拼起来是一项（富文本 runs 拆成多个 t）。
  const shared = [];
  const ss = parts.get('xl/sharedStrings.xml');
  if (ss) {
    const siRe = /<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = siRe.exec(ss.toString('utf8')))) shared.push(textsOf(m[1], 't').join(''));
  }

  const sheetFiles = Array.from(parts.keys())
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));

  const blocks = [];
  for (const file of sheetFiles) {
    // 名字：rels 映射优先（Target 可能是 "worksheets/sheet1.xml" 或 "/xl/worksheets/sheet1.xml"）
    let title = file;
    for (const st of sheetTags) {
      const target = String(relMap.get(st.rid) || '').replace(/^\/?xl\//, '');
      if (target && file === 'xl/' + target) { title = st.name; break; }
    }
    const xml = parts.get(file).toString('utf8');
    const rows = [];
    const rowRe = /<row(?:\s[^>]*)?>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(xml))) {
      const cells = [];
      const cRe = /<c(?:\s[^>]*)?(?:\/>|>[\s\S]*?<\/c>)/g;
      let cm;
      while ((cm = cRe.exec(rm[1]))) {
        const cell = cm[0];
        const typeM = /\st="([^"]+)"/.exec(cell);
        const type = typeM ? typeM[1] : '';
        let val = '';
        if (type === 'inlineStr') {
          val = textsOf(cell, 't').join('');
        } else {
          const v = textsOf(cell, 'v');
          val = v.length ? v[0] : '';
          if (type === 's') val = shared[parseInt(val, 10)] != null ? shared[parseInt(val, 10)] : '';
        }
        cells.push(val.replace(/[\t\r\n]+/g, ' '));
      }
      rows.push(cells.join('\t'));
    }
    blocks.push('===== 工作表：' + title + ' =====\n' + rows.join('\n'));
  }
  return blocks.join('\n\n');
}

/* ---------------- pptx：ppt/slides/slideN.xml → 每页文本 ---------------- */

function extractPptx(buf) {
  const parts = readEntries(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  const files = Array.from(parts.keys()).sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  if (!files.length) throw new Error('容器里没有 ppt/slides/slideN.xml（不是 PowerPoint 演示文稿，或已损坏）');
  const blocks = [];
  for (const f of files) {
    const xml = parts.get(f).toString('utf8');
    // 按 <a:p> 段落拼行，行内 <a:t> 拼接
    const lines = [];
    const pRe = /<a:p(?:\s[^>]*)?>[\s\S]*?<\/a:p>/g;
    let m;
    while ((m = pRe.exec(xml))) lines.push(textsOf(m[0], 't').join(''));
    blocks.push('===== 幻灯片 ' + f.match(/\d+/)[0] + ' =====\n' + lines.join('\n'));
  }
  return blocks.join('\n\n');
}

/* ---------------- PDF 文本层提取（零依赖；只取文字，不渲染版面） ----------------
   能做什么：FlateDecode 流（绝大多数现代 PDF 的内容流都是它）+ ToUnicode CMap（中文文档
   几乎必带）/ WinAnsi 单字节映射。做不到就明确报错：加密 / 扫描件（无文本层）/ LZW 等
   非 Flate 压缩 / CMap 覆盖不到的字节 —— 最后一种**记数并在 note 里说**，绝不静默丢。
   刻意不做：间接 /Pages 树解析（页序按对象序，note 说明）、字体内嵌 CFF/Type1 字形反查
   （没有 ToUnicode 又非 WinAnsi 的中文老 PDF 会大量 unmapped → note 提醒用户导出文本）。 */

const PDF_MAX_OBJS = 20000;   // 对象数上限（恶意构造的对象海）
const PDF_MAX_DECOMP = TOTAL_CAP; // 全部流解压合计上限（与 zip 同一条纪律）

// 扫描顶层 "N G obj … endobj"。流内容里可能出现伪造的 obj 头 —— 用 endobj 截断 +
// 流字典 /Length 校验兜底；解析不出来的对象跳过（不炸整份文件）。
function pdfObjects(buf) {
  const s = buf.toString('latin1');
  const objs = new Map();
  const re = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    if (objs.size >= PDF_MAX_OBJS) throw new Error('PDF 对象过多（> ' + PDF_MAX_OBJS + '），拒绝解析');
    const start = m.index + m[0].length;
    const end = s.indexOf('endobj', start);
    if (end < 0) break;
    objs.set(parseInt(m[1], 10), { start, end, dict: '', stream: null });
    re.lastIndex = end + 6;
  }
  for (const o of objs.values()) {
    const body = s.slice(o.start, o.end);
    const si = body.indexOf('stream');
    if (si < 0) { o.dict = body; continue; }
    o.dict = body.slice(0, si);
    // stream 关键字后必须是 CRLF 或 LF（PDF 规范）；不是就当没有流
    let ds = si + 6;
    if (body[ds] === '\r') ds++;
    if (body[ds] === '\n') ds++; else continue;
    const lenM = /\/Length\s+(\d+)/.exec(o.dict);
    if (!lenM) continue; // /Length 是间接引用的流：拿不到长度就不猜（跳过）
    const len = parseInt(lenM[1], 10);
    if (len < 0 || ds + len > body.length) continue;
    o.stream = buf.slice(o.start + ds, o.start + ds + len);
  }
  return { s, objs };
}

// 解流：只认无过滤器与 FlateDecode（含 /DecodeParms 预测器 10-15 的 PNG 预测）。
// 返回 Buffer 或 null（不支持的过滤器/解不开 —— 调用方记数，不静默）。
// why（可选）：失败原因回填给调用方 —— 「扫描件」与「Flate 损坏」的处置不同，报错要能分开说。
function pdfDecodeStream(o, budget, why) {
  if (!o.stream) return null;
  const fM = /\/Filter\s*(\/[A-Za-z0-9]+|\[[^\]]*\])/.exec(o.dict);
  const filters = fM ? (fM[1].match(/\/([A-Za-z0-9]+)/g) || []).map((x) => x.slice(1)) : [];
  let data = o.stream;
  // 没写 /Filter ≠ 没压缩：zlib 头（0x78 01/9C/DA/5E）嗅探兜底 —— WPS 等生成器会产
  // 「字典无 /Filter 但数据是 Flate」的非规范文件。不嗅探的症状是把压缩字节当明文，
  // 整份 PDF 误报「扫描件」（2026-12 修，test-doc-extract 组 4b 钉住）。
  if (!filters.length && data.length >= 2 && data[0] === 0x78 && (data[0] * 256 + data[1]) % 31 === 0) {
    filters.push('FlateDecode');
  }
  for (const f of filters) {
    if (f !== 'FlateDecode' && f !== 'Fl') { if (why) why.reason = 'unsupported:' + f; return null; }
    if (data.length > ENTRY_CAP) { if (why) why.reason = 'toolarge'; return null; }
    let out;
    try { out = zlib.inflateSync(data); } catch { try { out = zlib.inflateRawSync(data); } catch { if (why) why.reason = 'inflate'; return null; } }
    if (out.length > ENTRY_CAP || budget.left - out.length < 0) throw new Error('PDF 流解压后过大，拒绝解析');
    budget.left -= out.length;
    data = out;
  }
  // PNG 预测器（/Predictor ≥ 10）：每行前缀 1 字节滤波类型；只做 Up(2)/None(0)/Sub(1)/Average(3)/Paeth(4)
  const pM = /\/Predictor\s+(\d+)/.exec(o.dict);
  const predictor = pM ? parseInt(pM[1], 10) : 1;
  if (predictor >= 10) {
    const cM = /\/Columns\s+(\d+)/.exec(o.dict);
    const cols = cM ? parseInt(cM[1], 10) : 1;
    const rowLen = cols + 1;
    const out = Buffer.alloc(Math.floor(data.length / rowLen) * cols);
    let prev = Buffer.alloc(cols);
    let w = 0;
    for (let r = 0; r + rowLen <= data.length; r += rowLen) {
      const ft = data[r];
      const cur = Buffer.alloc(cols);
      for (let i = 0; i < cols; i++) {
        const x = data[r + 1 + i];
        const a = i > 0 ? cur[i - 1] : 0;      // left
        const b = prev[i];                     // up
        const c = i > 0 ? prev[i - 1] : 0;     // upper-left
        let v;
        if (ft === 0) v = x;
        else if (ft === 1) v = (x + a) & 0xff;
        else if (ft === 2) v = (x + b) & 0xff;
        else if (ft === 3) v = (x + ((a + b) >> 1)) & 0xff;
        else if (ft === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        } else return null; // 未知滤波：不猜
        cur[i] = v;
      }
      cur.copy(out, w); w += cols;
      prev = cur;
    }
    return out.subarray(0, w);
  }
  return data;
}

// ToUnicode CMap：bfchar（单码）与 bfrange（区间，目标可为数组）。src 码宽由键长决定（1-4 字节）。
function parseCMap(text) {
  const map = new Map(); // code(number) -> string；codeWidths: Set
  const widths = new Set();
  const hex = (h) => parseInt(h, 16);
  const utf16 = (h) => {
    let out = '';
    for (let i = 0; i + 4 <= h.length; i += 4) out += String.fromCharCode(hex(h.slice(i, i + 4)));
    return out;
  };
  let m;
  const bc = /beginbfchar([\s\S]*?)endbfchar/g;
  while ((m = bc.exec(text)) !== null) {
    const pr = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g;
    let p;
    while ((p = pr.exec(m[1])) !== null) {
      widths.add(p[1].length / 2);
      map.set(hex(p[1]), utf16(p[2]));
    }
  }
  const br = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = br.exec(text)) !== null) {
    const pr = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g;
    let p;
    while ((p = pr.exec(m[1])) !== null) {
      const lo = hex(p[1]), hi = hex(p[2]);
      widths.add(p[1].length / 2);
      if (hi - lo > 65535) continue; // 恶意大区间：跳过
      if (p[3] != null) {
        const base = p[3];
        const head = base.slice(0, base.length - 4);
        const tail = hex(base.slice(base.length - 4));
        for (let c = lo; c <= hi; c++) map.set(c, utf16(head + (tail + c - lo).toString(16).padStart(4, '0')));
      } else if (p[4] != null) {
        const items = p[4].match(/<([0-9A-Fa-f]*)>/g) || [];
        for (let c = lo; c <= hi && c - lo < items.length; c++) map.set(c, utf16(items[c - lo].slice(1, -1)));
      }
    }
  }
  return { map, widths: [...widths].sort((a, b) => b - a) }; // 宽码优先试
}

// WinAnsi 高位区（0x80-0x9F 的 CP1252 特例）；其余 latin1 直通。
const CP1252_HI = { 0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178 };

// 内容流里的字符串 → 文本。Tj/TJ/'/" 的字符串实参；Tf 切换字体；Td/TD/T*/Tm/ET 给行边界。
// 字节解码：当前字体有 ToUnicode → 按码宽查表（查不到记 unmapped）；否则 WinAnsi 单字节。
function pdfContentText(content, fonts, stats) {
  let out = '';
  let cur = null; // 当前字体的 CMap（null = WinAnsi 兜底）
  const decodeBytes = (bytes) => {
    let s = '';
    if (cur && cur.map.size) {
      let i = 0;
      while (i < bytes.length) {
        let hit = false;
        for (const w of cur.widths) {
          if (i + w > bytes.length) continue;
          let code = 0;
          for (let k = 0; k < w; k++) code = code * 256 + bytes[i + k];
          if (cur.map.has(code)) { s += cur.map.get(code); i += w; hit = true; break; }
        }
        if (!hit) { stats.unmapped++; i++; }
      }
    } else {
      for (const b of bytes) s += String.fromCharCode(CP1252_HI[b] != null ? CP1252_HI[b] : b);
    }
    return s;
  };
  // 词法：只认我们关心的算子与实参；其余 token 跳过。字符串支持嵌套括号与 \ddd 八进制转义。
  const n = content.length;
  let i = 0;
  const pending = []; // 最近的字符串实参（Tj 用一个；TJ 用数组里全部）
  let pendingName = null;
  while (i < n) {
    const ch = content[i];
    if (ch === '(') {
      let depth = 1; let j = i + 1; const bytes = [];
      while (j < n && depth > 0) {
        const c = content[j];
        if (c === '\\') {
          const d = content[j + 1];
          if (d >= '0' && d <= '7') {
            let oct = ''; let k = j + 1;
            while (k < n && oct.length < 3 && content[k] >= '0' && content[k] <= '7') { oct += content[k]; k++; }
            bytes.push(parseInt(oct, 8) & 0xff); j = k; continue;
          }
          const esc = { n: 10, r: 13, t: 9, b: 8, f: 12 };
          if (esc[d] != null) { bytes.push(esc[d]); j += 2; continue; }
          if (d === '\n') { j += 2; continue; }
          if (d === '\r') { j += (content[j + 2] === '\n' ? 3 : 2); continue; }
          bytes.push(d.charCodeAt(0) & 0xff); j += 2; continue;
        }
        if (c === '(') depth++;
        else if (c === ')') { depth--; if (depth === 0) { j++; break; } }
        bytes.push(c.charCodeAt(0) & 0xff); j++;
      }
      pending.push(Buffer.from(bytes));
      if (pending.length > 64) pending.shift();
      i = j; continue;
    }
    if (ch === '<' && content[i + 1] !== '<') {
      const j = content.indexOf('>', i + 1);
      if (j < 0) break;
      let h = content.slice(i + 1, j).replace(/[^0-9A-Fa-f]/g, '');
      if (h.length % 2) h += '0';
      const bytes = [];
      for (let k = 0; k < h.length; k += 2) bytes.push(parseInt(h.slice(k, k + 2), 16));
      pending.push(Buffer.from(bytes));
      if (pending.length > 64) pending.shift();
      i = j + 1; continue;
    }
    if (ch === '/') {
      let j = i + 1;
      while (j < n && !/[\s/<>()\[\]{}%]/.test(content[j])) j++;
      pendingName = content.slice(i + 1, j);
      i = j; continue;
    }
    if (/[A-Za-z'"]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9*'"]/.test(content[j])) j++;
      const op = content.slice(i, j);
      if (op === 'Tf' && pendingName != null) cur = fonts.get(pendingName) || null;
      else if (op === 'Tj' || op === "'" || op === '"') {
        if (op !== 'Tj') out += '\n';
        const b = pending[pending.length - 1];
        if (b) out += decodeBytes(b);
      } else if (op === 'TJ') {
        // 数组里字符串拼接；大负位移（< -180）视作空格 —— 只补一个，不猜排版
        // （简化：pending 里自上一个算子以来的字符串都属于这个数组）
        for (const b of pending) out += decodeBytes(b);
      } else if (op === 'Td' || op === 'TD' || op === 'T*' || op === 'Tm' || op === 'ET' || op === 'BT') {
        if (out && !out.endsWith('\n')) out += '\n';
      }
      if (op !== 'Tf') { pending.length = 0; pendingName = null; }
      else pending.length = 0;
      i = j; continue;
    }
    i++;
  }
  return out;
}

function extractPdf(buf) {
  if (buf.slice(0, 1024).toString('latin1').indexOf('%PDF-') < 0) {
    throw new Error('不是有效的 PDF（找不到 %PDF- 头）：可能是改了扩展名的其他文件');
  }
  const { s, objs } = pdfObjects(buf);
  if (/\/Encrypt\b/.test(s)) {
    const e = new Error('PDF 已加密（口令保护）：无法提取。请让用户解除密码后另存一份再读');
    e.fatal = true; throw e;
  }
  const budget = { left: PDF_MAX_DECOMP };
  const stats = { unmapped: 0, skippedStreams: 0, pages: 0 };
  // ① 字体：/Type /Font 对象 → ToUnicode 引用 → CMap 流。
  //    CMap 流解不开**不记 skippedStreams**（它不是正文流；映射缺失会按字节记 unmapped，那才是如实的账）。
  const fontByObj = new Map(); // objNum -> cmap|null
  for (const [num, o] of objs) {
    if (!/\/Type\s*\/Font\b/.test(o.dict)) continue;
    const tu = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(o.dict);
    let cmap = null;
    if (tu) {
      const co = objs.get(parseInt(tu[1], 10));
      if (co) {
        let data = null;
        try { data = pdfDecodeStream(co, budget); } catch (e) { if (/过大/.test(e.message)) throw e; }
        if (data) cmap = parseCMap(data.toString('latin1'));
      }
    }
    fontByObj.set(num, cmap);
  }
  // ② 资源字典：/Font << /F1 5 0 R … >> → 名字到 CMap。全文扫（资源可能内联在页对象里）
  const fonts = new Map();
  const fr = /\/Font\s*<<([\s\S]*?)>>/g;
  let fm;
  while ((fm = fr.exec(s)) !== null) {
    const pr = /\/([A-Za-z0-9#+.-]+)\s+(\d+)\s+\d+\s+R/g;
    let p;
    while ((p = pr.exec(fm[1])) !== null) {
      const num = parseInt(p[2], 10);
      if (fontByObj.has(num)) fonts.set(p[1], fontByObj.get(num));
    }
  }
  // ③ 内容流：对象体含 BT…ET 的流按对象序解（不追 /Pages 树 —— 页序可能与阅读序不同，note 说明）。
  //    先按 /Contents 定位「页内容流」：真 PDF 的压缩流里随手一个 "1 0 obj" 字节序列都会撞上
  //    obj 头的正则（把真流截断），所以 /Length 拿不到时要按 startxref → xref 表的字节偏移兜底。
  const contentNums = new Set();
  for (const [, o] of objs) {
    if (!/\/Type\s*\/Page\b/.test(o.dict)) continue;
    const cM = /\/Contents\s+(?:(\d+)\s+\d+\s+R|\[([^\]]*)\])/.exec(o.dict);
    if (!cM) continue;
    if (cM[1] != null) contentNums.add(parseInt(cM[1], 10));
    else {
      const pr = /(\d+)\s+\d+\s+R/g;
      let p;
      while ((p = pr.exec(cM[2])) !== null) contentNums.add(parseInt(p[1], 10));
    }
  }
  // xref 兜底：只在「页内容流对象没解出来」时才建（正常文件零开销）。
  // 认经典 xref 表与 xref 流（/Type /XRef，Flate + PNG 预测器）；ObjStm 里的对象不追（明确跳过）。
  let xrefMap = null;
  const ensureXref = () => {
    if (xrefMap) return xrefMap;
    xrefMap = new Map();
    const sx = s.lastIndexOf('startxref');
    if (sx < 0) return xrefMap;
    const offM = /^\s*(\d+)/.exec(s.slice(sx + 9));
    if (!offM) return xrefMap;
    const xo = parseInt(offM[1], 10);
    if (s.slice(xo, xo + 4) === 'xref') {
      // 经典表：subsection 头「first count」+ 每条 20 字节「oooooooooo ggggg n」
      const seg = s.slice(xo, s.indexOf('trailer', xo) > 0 ? s.indexOf('trailer', xo) : s.length);
      const lines = seg.split(/\r\n|\r|\n/);
      let first = 0;
      for (let i = 1; i < lines.length; i++) {
        const ln = lines[i].trim();
        const sub = /^(\d+)\s+(\d+)$/.exec(ln);
        if (sub) { first = parseInt(sub[1], 10); continue; }
        const ent = /^(\d{10})\s+(\d{5})\s+([nf])/.exec(ln);
        if (ent) { if (ent[3] === 'n') xrefMap.set(first, parseInt(ent[1], 10)); first++; }
      }
      return xrefMap;
    }
    // xref 流：找到落在 xo 的对象，解出来按 /W 与 /Index 拆条目（只取 type 1 = 未压缩对象偏移）
    for (const [, o] of objs) {
      if (Math.abs(o.start - xo) > 64 || !/\/Type\s*\/XRef\b/.test(o.dict)) continue;
      let data = null;
      try { data = pdfDecodeStream(o, budget); } catch { break; }
      if (!data) break;
      const wM = /\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(o.dict);
      if (!wM) break;
      const w = [parseInt(wM[1], 10), parseInt(wM[2], 10), parseInt(wM[3], 10)];
      const rowLen = w[0] + w[1] + w[2];
      if (!rowLen) break;
      const iM = /\/Index\s*\[([^\]]*)\]/.exec(o.dict);
      const idx = iM ? (iM[1].match(/\d+/g) || []).map(Number) : [0, parseInt((/\/Size\s+(\d+)/.exec(o.dict) || [, '0'])[1], 10)];
      let r = 0, k = 0;
      for (let sec = 0; sec + 1 < idx.length; sec += 2) {
        for (let j = 0; j < idx[sec + 1] && (r + 1) * rowLen <= data.length; j++, r++) {
          const base = r * rowLen;
          const rd = (off, len) => { let v = 0; for (let b = 0; b < len; b++) v = v * 256 + data[base + off + b]; return v; };
          const type = w[0] ? rd(0, w[0]) : 1;
          if (type === 1) xrefMap.set(idx[sec] + j, rd(w[0], w[1]));
        }
      }
      break;
    }
    return xrefMap;
  };
  // 按字节偏移重取一个流对象（xref 给的偏移指向「N G obj」头）。长度拿不到时用 endstream 定位。
  const streamAt = (off) => {
    const head = /^(\d+)\s+(\d+)\s+obj\b/.exec(s.slice(off, off + 64));
    if (!head) return null;
    const bodyStart = off + head[0].length;
    const si = s.indexOf('stream', bodyStart);
    if (si < 0) return null;
    const dict = s.slice(bodyStart, si);
    let ds = si + 6;
    if (s[ds] === '\r') ds++;
    if (s[ds] !== '\n') return null;
    let len = -1;
    const lenM = /\/Length\s+(\d+)/.exec(dict);
    if (lenM) len = parseInt(lenM[1], 10);
    if (len < 0 || ds + len > s.length) {
      const es = s.indexOf('endstream', ds);
      if (es < 0) return null;
      len = es - ds;
      while (len > 0 && (s[ds + len - 1] === '\n' || s[ds + len - 1] === '\r')) len--;
    }
    return { dict, stream: buf.slice(ds, ds + len) };
  };
  const blocks = [];
  const failReasons = { unsupported: 0, inflate: 0, other: 0 };
  for (const [num, o] of objs) {
    if (!o.stream) continue;
    let data = null;
    const why = {};
    try { data = pdfDecodeStream(o, budget, why); } catch (e) { if (/过大/.test(e.message)) throw e; why.reason = 'other'; }
    if (!data && contentNums.has(num)) {
      // 页内容流没解出来 → xref 偏移兜底重取（obj 头正则被压缩字节撞坏时的正路）
      const off = ensureXref().get(num);
      if (off != null) {
        const alt = streamAt(off);
        if (alt && alt.stream) {
          try { data = pdfDecodeStream(alt, budget, why); } catch (e) { if (/过大/.test(e.message)) throw e; }
        }
      }
    }
    if (!data) {
      stats.skippedStreams++;
      if (why.reason && why.reason.startsWith('unsupported')) failReasons.unsupported++;
      else if (why.reason === 'inflate') failReasons.inflate++;
      else failReasons.other++;
      continue;
    }
    const text = data.toString('latin1');
    if (!/\bBT\b/.test(text) || !/\bET\b/.test(text)) continue;
    stats.pages++;
    const t = pdfContentText(text, fonts, stats).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (t) blocks.push(t);
  }
  if (!blocks.length) {
    // 报错分因：解不开的 Flate 页内容流 ≠ 扫描件 —— 处置不同（重存一份 vs OCR），不许混着说。
    let msg;
    if (failReasons.inflate > 0 || failReasons.other > 0) {
      msg = 'PDF 内容流损坏或用了非常规结构（' + (failReasons.inflate + failReasons.other) + ' 个流解不开）：无法提取文本层。'
        + '请让用户确认文件能在阅读器里正常打开；能打开的话用「打印为 PDF」重存一份，或导出 .txt 再读';
    } else if (failReasons.unsupported > 0) {
      msg = 'PDF 内容流用了不支持的压缩（LZW/DCT 等，共 ' + failReasons.unsupported + ' 个流）：无法提取文本层。'
        + '请让用户用 WPS/阅读器「打印为 PDF」重存一份（会转成 Flate），或导出 .txt 再读';
    } else {
      msg = 'PDF 没有可提取的文本层：可能是扫描件（整页是图片）。'
        + '请让用户用 WPS/OCR 工具转成文字，或复制文本粘贴进对话';
    }
    const e = new Error(msg);
    e.fatal = true; throw e;
  }
  return { text: blocks.join('\n\n'), stats };
}

/* ---------------- 入口 ---------------- */

// 返回 { ok:true, text, truncated, note } 或 { ok:false, error }。
// 调用方（tools.js）已完成全部权限判定；这里只管解析。
function extract(resolvedPath) {
  const ext = (String(resolvedPath).match(/\.([A-Za-z0-9]+)$/) || [, ''])[1].toLowerCase();
  if (!EXTRACTABLE.has(ext)) {
    return {
      ok: false,
      error: '暂不支持提取 .' + ext + '：本提取器认 OOXML 容器（docx/docm/xlsx/xlsm/pptx/pptm 及对应模板）与 PDF 文本层。'
        + '老格式 .doc/.xls/.ppt、WPS 专有 .wps/.et/.dps 不是这种容器。'
        + '请让用户在 WPS/Office 里「另存为 .docx/.xlsx」或「导出为 .txt」后再读。',
    };
  }
  let buf;
  try {
    const st = fs.statSync(resolvedPath);
    if (!st.isFile()) return { ok: false, error: '不是文件：' + resolvedPath };
    if (st.size > FILE_CAP) return { ok: false, error: '文件过大（' + st.size + ' 字节 > ' + FILE_CAP + ' 上限），拒绝解析。请让用户拆分或导出需要的部分' };
    buf = fs.readFileSync(resolvedPath);
  } catch (e) {
    return { ok: false, error: '读取失败：' + e.message };
  }
  // PDF：不是 zip，单独一条路（文本层提取；加密/扫描件在 extractPdf 里给明确文案）。
  if (ext === 'pdf') {
    if (buf.length < 5 || buf.slice(0, 5).toString('latin1') !== '%PDF-') {
      return { ok: false, error: '不是有效的 PDF（文件头不是 %PDF-）：可能是改了扩展名的其他文件。请让用户确认文件能正常打开' };
    }
    let r;
    try { r = extractPdf(buf); }
    catch (e) {
      return { ok: false, error: (e.fatal ? '' : '解析失败：') + e.message + (e.fatal ? '' : '。请让用户确认文件能在阅读器里正常打开，或导出为 .txt 再读') };
    }
    let text = r.text;
    let truncated = false;
    if (text.length > TEXT_CAP) { text = text.slice(0, TEXT_CAP); truncated = true; }
    const warns = [];
    if (r.stats.unmapped > 0) warns.push(r.stats.unmapped + ' 个字节无法按字体映射解码（已跳过 —— 文本可能缺字，请让用户导出 .txt 对照）');
    if (r.stats.skippedStreams > 0) warns.push(r.stats.skippedStreams + ' 个流用了不支持的压缩或已损坏（未读取）');
    const note = '提取自 PDF 的文本层（有损：不含版面/图片/表格结构；页序按对象序，可能与阅读顺序不同）。'
      + (warns.length ? '⚠ ' + warns.join('；') + '。' : '')
      + (truncated ? '文本超过 ' + TEXT_CAP + ' 字符已截断 —— 这不是文件全部内容。' : '');
    return { ok: true, text, truncated, note };
  }
  // 加密 OOXML 是 CFB 容器（D0 CF 11 E0 A1 B1 1A E1），不是 zip —— 先认出来，别报「zip 损坏」误导。
  if (buf.length >= 8 && buf.readUInt32LE(0) === 0xe011cfd0) {
    return { ok: false, error: '文档已加密（Office 密码保护）：无法提取。请让用户在 WPS/Office 里解除密码后另存一份再读' };
  }
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
    // 老格式 .docx 后缀实为 .doc（CFB 或纯二进制）也落到这里
    return { ok: false, error: '不是有效的 OOXML 容器（文件头不是 zip）：可能是改了扩展名的老格式文档。请让用户在 WPS/Office 里重新「另存为 .docx/.xlsx」' };
  }
  let text;
  try {
    if (ext.startsWith('doc') || ext.startsWith('dot')) text = extractDocx(buf);
    else if (ext.startsWith('xls') || ext.startsWith('xlt')) text = extractXlsx(buf);
    else text = extractPptx(buf);
  } catch (e) {
    return { ok: false, error: '解析失败：' + e.message + '。请让用户确认文件能在 WPS/Office 里正常打开，或另存一份再试' };
  }
  let truncated = false;
  if (text.length > TEXT_CAP) { text = text.slice(0, TEXT_CAP); truncated = true; }
  const note = '提取自 .' + ext + ' 的正文文本（有损：不含样式/批注/修订/嵌入对象'
    + (ext.startsWith('xls') || ext.startsWith('xlt') ? '/公式，单元格以制表符分隔' : '')
    + '）。' + (truncated ? '文本超过 ' + TEXT_CAP + ' 字符已截断 —— 这不是文件全部内容。' : '');
  return { ok: true, text, truncated, note };
}

module.exports = { extract, EXTRACTABLE, FILE_CAP, TEXT_CAP };
