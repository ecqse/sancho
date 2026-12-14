// test/test-doc-extract.js — 「文档目录」方案 B 的提取器与豁免边界（纯 node：node test/test-doc-extract.js）
//
// 为什么值得单独钉：doc-extract 是写死规则（doctype-guard）**唯一的例外通道** ——
// 例外通道坏掉有两个方向，都必须有断言看着：
//   ① 提取坏了静默吐乱码/半截文本 → 模型拿残缺内容当全文下结论（与「绝不静默截断」同罪）；
//   ② 豁免扩权 → 「写死」承诺被掏空（write/edit/命令也能碰工作文档，或 docDir 外的 OOXML 也能读）。
// 所以这里钉四件事：
//   · 提取正确性：docx/xlsx/pptx 三类合成 OOXML（store 与 deflate 两种压缩法都造）逐字段对；
//   · 防御性上限：加密 CFB / 假 zip / 改后缀老格式 / 不支持压缩法 / 炸弹尺寸 / 条目数，全部明确报错不猜；
//   · 有损必须说话：note 含「有损」；超 TEXT_CAP 截断必须 truncated:true + note 说明；
//   · 豁免边界（经 executeTool 真调）：只有 read_file / search_text 吃 docDir 豁免；
//     write_file / edit_file 不吃；docDir 外照旧拦；不传 docDir 行为逐字不变；禁碰名单压过豁免。
// 夹具全部落系统临时目录（合成 zip 自己拼，不引第三方依赖 —— 与被测模块同一条纪律）。

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra).slice(0, 500) : '');
    console.log(line);
    console.error(line);
  }
}

const extractMod = require('../src/main/doc-extract.js');
const guard = require('../src/shared/doctype-guard.js');
const tools = require('../src/main/tools.js');

/* ---------------- 最小 zip 写入器（只造夹具用；store/deflate 两法） ---------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
// entries: [{name, data:Buffer|string, method:0|8}]
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const raw = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data, 'utf8');
    const method = e.method == null ? 8 : e.method;
    const comp = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);            // version needed
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    locals.push(lh, name, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-extract-'));
const w = (name, data) => { const p = path.join(DIR, name); fs.writeFileSync(p, data); return p; };

/* ---------------- [1] docx：段落 / tab / br / 实体 ---------------- */
console.log('\n[组 1] docx 提取');
const DOCX_XML = '<?xml version="1.0"?><w:document xmlns:w="x"><w:body>'
  + '<w:p><w:r><w:t>第一段&amp;实体&lt;测试&gt;</w:t></w:r></w:p>'
  + '<w:p><w:r><w:t>甲</w:t><w:tab/><w:t>乙</w:t><w:br/><w:t>丙</w:t></w:r></w:p>'
  + '<w:p><w:r><w:t xml:space="preserve">带属性 </w:t></w:r><w:r><w:t>&#x4E2D;&#25991;</w:t></w:r></w:p>'
  + '<w:p></w:p>'
  + '</w:body></w:document>';
const docxP = w('a.docx', makeZip([
  { name: '[Content_Types].xml', data: '<Types/>' },
  { name: 'word/document.xml', data: DOCX_XML },
]));
const r1 = extractMod.extract(docxP);
check('docx ok', r1.ok === true, r1);
check('段落按行拼 + 实体反转义（&amp; 最后）', r1.ok && r1.text.split('\n')[0] === '第一段&实体<测试>', r1.ok && r1.text);
check('w:tab → \\t、w:br → \\n（顺序保持）', r1.ok && r1.text.split('\n')[1] === '甲\t乙' && r1.text.split('\n')[2] === '丙', r1.ok && r1.text);
check('带属性 w:t + 数字实体（十六进制/十进制）', r1.ok && r1.text.indexOf('带属性 中文') >= 0, r1.ok && r1.text);
check('note 说明有损', r1.ok && /有损/.test(r1.note), r1.ok && r1.note);
check('未截断 truncated:false', r1.ok && r1.truncated === false);
// store（不压缩）法也必须能读：同一份内容换 method=0
const docxStore = w('a-store.docx', makeZip([{ name: 'word/document.xml', data: DOCX_XML, method: 0 }]));
const r1s = extractMod.extract(docxStore);
check('store(0) 压缩法同样能读且内容一致', r1s.ok && r1s.text === r1.text, r1s);

/* ---------------- [2] xlsx：共享字符串 / inlineStr / 数字 / 多表 ---------------- */
console.log('\n[组 2] xlsx 提取');
const xlsxP = w('b.xlsx', makeZip([
  { name: 'xl/workbook.xml', data: '<workbook xmlns:r="r"><sheets><sheet name="报价" sheetId="1" r:id="rId1"/><sheet name="备注" sheetId="2" r:id="rId2"/></sheets></workbook>' },
  { name: 'xl/_rels/workbook.xml.rels', data: '<Relationships><Relationship Id="rId1" Type="t" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="t" Target="/xl/worksheets/sheet2.xml"/></Relationships>' },
  { name: 'xl/sharedStrings.xml', data: '<sst><si><t>名称</t></si><si><r><t>富</t></r><r><t>文本</t></r></si></sst>' },
  { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>单价</t></is></c></row>'
    + '<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>42</v></c></row>'
    + '</sheetData></worksheet>' },
  { name: 'xl/worksheets/sheet2.xml', data: '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>含\t制表\n换行</t></is></c></row></sheetData></worksheet>' },
]));
const r2 = extractMod.extract(xlsxP);
check('xlsx ok', r2.ok === true, r2);
check('表名走 rels 映射（相对与绝对 Target 都认）', r2.ok && r2.text.indexOf('===== 工作表：报价 =====') >= 0 && r2.text.indexOf('===== 工作表：备注 =====') >= 0, r2.ok && r2.text);
check('共享字符串（含富文本 runs 拼接）+ inlineStr + 数字', r2.ok && r2.text.indexOf('名称\t单价') >= 0 && r2.text.indexOf('富文本\t42') >= 0, r2.ok && r2.text);
check('单元格内 tab/换行压成空格（不破坏行结构）', r2.ok && r2.text.indexOf('含 制表 换行') >= 0, r2.ok && r2.text);
check('xlsx note 额外说明公式丢失/制表符分隔', r2.ok && /公式/.test(r2.note) && /制表符/.test(r2.note), r2.ok && r2.note);
// 共享字符串索引越界：不猜、给空串（绝不吐 undefined）
const xlsxOob = w('b-oob.xlsx', makeZip([
  { name: 'xl/workbook.xml', data: '<workbook><sheets><sheet name="s" sheetId="1" r:id="rId1"/></sheets></workbook>' },
  { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>99</v></c></row></sheetData></worksheet>' },
]));
const r2o = extractMod.extract(xlsxOob);
check('共享字符串索引越界 → 空串不吐 undefined', r2o.ok && r2o.text.indexOf('undefined') < 0, r2o);

/* ---------------- [3] pptx：按页拼 ---------------- */
console.log('\n[组 3] pptx 提取');
const pptxP = w('c.pptx', makeZip([
  { name: 'ppt/slides/slide2.xml', data: '<p:sld xmlns:a="a" xmlns:p="p"><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:sld>' },
  { name: 'ppt/slides/slide1.xml', data: '<p:sld xmlns:a="a" xmlns:p="p"><a:p><a:r><a:t>标题</a:t></a:r></a:p><a:p><a:r><a:t>要点&amp;一</a:t></a:r></a:p></p:sld>' },
]));
const r3 = extractMod.extract(pptxP);
check('pptx ok', r3.ok === true, r3);
check('页按数字序（slide1 在 slide2 前，不按 zip 条目序）', r3.ok && r3.text.indexOf('幻灯片 1') < r3.text.indexOf('幻灯片 2'), r3.ok && r3.text);
check('段落拼行 + 实体', r3.ok && r3.text.indexOf('标题\n要点&一') >= 0, r3.ok && r3.text);

/* ---------------- [4] 拒绝面：全部明确报错，绝不猜 ---------------- */
console.log('\n[组 4] 拒绝面');
const bad = (name, data, re, label) => {
  const p = w(name, data);
  const r = extractMod.extract(p);
  check(label, r.ok === false && re.test(r.error), r);
};
bad('enc.docx', Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(64)]), /已加密/, '加密 CFB 头 → 说「已加密」而不是「zip 损坏」');
bad('fake.docx', Buffer.from('这不是 zip，是改了后缀的文本'), /不是有效的 OOXML/, '非 zip 头 → 指向「改后缀老格式，另存为」');
bad('old.pdf', Buffer.from('%PDF-1.7'), /没有可提取的文本层/, '只有头没有文本层的 pdf → 说「扫描件/不支持压缩」+ 怎么办');
bad('old.doc', Buffer.from([0xd0, 0xcf, 0x11, 0xe0]), /暂不支持.*\.doc/, '老 .doc → 不支持（不是豁免表里的）');
bad('w.wps', Buffer.from('x'), /暂不支持/, 'WPS 专有 .wps → 不支持');
bad('no-doc.docx', makeZip([{ name: 'other.xml', data: '<x/>' }]), /没有 word\/document\.xml/, 'zip 但缺 document.xml → 点名缺什么');
bad('no-wb.xlsx', makeZip([{ name: 'other.xml', data: '<x/>' }]), /没有 xl\/workbook\.xml/, 'zip 但缺 workbook.xml → 点名');
bad('no-sld.pptx', makeZip([{ name: 'other.xml', data: '<x/>' }]), /没有 ppt\/slides/, 'zip 但缺 slides → 点名');
bad('meth.docx', makeZip([{ name: 'word/document.xml', data: DOCX_XML, method: 99 }]), /不支持的压缩法/, '未知压缩法 → 明确拒（可能已加密）');
bad('broken.docx', Buffer.concat([makeZip([{ name: 'word/document.xml', data: DOCX_XML }]).slice(0, 40), Buffer.alloc(8)]), /解析失败/, '截断容器 → 解析失败不吐半截');
// 炸弹：中央目录声称单条目解压 > ENTRY_CAP（64MB）——只造头不造真数据，读取前就该拒
{
  const z = makeZip([{ name: 'word/document.xml', data: DOCX_XML }]);
  // 找到中央目录里 uncompSize 字段（签名 0x02014b50 后偏移 24）改写成 64MB+1
  const i = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  z.writeUInt32LE(64 * 1024 * 1024 + 1, i + 24);
  bad('bomb.docx', z, /解压后过大/, '单条目声称超 64MB → 读之前就拒（防 zip 炸弹）');
}
{
  const r = extractMod.extract(path.join(DIR, '不存在.docx'));
  check('文件不存在 → 读取失败（不抛）', r.ok === false && /读取失败/.test(r.error), r);
}
{
  const r = extractMod.extract(DIR);
  check('目录不是文件 → 明确说', r.ok === false && /不支持|不是文件/.test(r.error), r);
}

/* ---------------- [4b] PDF 文本层（合成 PDF 夹具，零依赖） ---------------- */
console.log('\n[组 4b] PDF 文本层提取');
// 最小 PDF 拼装器：parts 按序编号 1..N；stream 给字符串（raw:true 不压缩，否则自动 Flate）。
function makePdf(parts, extra) {
  let out = '%PDF-1.7\n';
  parts.forEach((p, i) => {
    out += (i + 1) + ' 0 obj\n';
    if (p.stream != null) {
      const data = Buffer.from(p.stream, 'latin1');
      const comp = p.raw ? data : zlib.deflateSync(data);
      out += p.dict.replace('$LEN', String(comp.length)) + '\nstream\n';
      out += comp.toString('latin1') + '\nendstream\n';
    } else out += p.dict + '\n';
    out += 'endobj\n';
  });
  out += (extra || '') + 'trailer\n<< /Size ' + (parts.length + 1) + ' >>\n%%EOF';
  return Buffer.from(out, 'latin1');
}
{
  // 未压缩内容流 + WinAnsi：Tj / TJ / 十六进制串 / 八进制转义 / T* 行边界
  const content = 'BT /F1 12 Tf (Hello PDF) Tj T* (second line) Tj [(a) -200 (b)] TJ <4869> Tj (oct\\101) Tj ET';
  const p = w('plain.pdf', makePdf([{ dict: '<< /Length $LEN >>', stream: content, raw: true }]));
  const r = extractMod.extract(p);
  check('pdf 未压缩流 ok', r.ok === true, r);
  check('Tj/TJ/十六进制/八进制转义都解出来', r.ok && r.text.indexOf('Hello PDF') >= 0 && r.text.indexOf('ab') >= 0 && r.text.indexOf('Hi') >= 0 && r.text.indexOf('octA') >= 0, r.ok && r.text);
  check('T* 给行边界', r.ok && r.text.indexOf('Hello PDF\nsecond line') >= 0, r.ok && r.text);
  check('pdf note 说明有损 + 页序', r.ok && /有损/.test(r.note) && /页序/.test(r.note), r.ok && r.note);
}
{
  // Flate 内容流 + ToUnicode CMap（bfchar 双字节中文 + bfrange 数组）—— 中文 PDF 的主通路
  const cmap = 'beginbfchar\n<0001> <4F60>\n<0002> <597D>\nendbfchar\nbeginbfrange\n<0003> <0004> [<4E16> <754C>]\nendbfrange';
  const p = w('cjk.pdf', makePdf([
    { dict: '<< /Type /Font /Subtype /Type0 /ToUnicode 2 0 R >>' },
    { dict: '<< /Length $LEN >>', stream: cmap },
    { dict: '<< /Font << /F1 1 0 R >> >>' },
    { dict: '<< /Length $LEN >>', stream: 'BT /F1 12 Tf <0001000200030004> Tj ET' },
  ]));
  const r = extractMod.extract(p);
  check('Flate + ToUnicode：bfchar/bfrange 中文全解出', r.ok && r.text.indexOf('你好世界') >= 0, r);
  check('无 unmapped 时 note 不带 ⚠', r.ok && r.note.indexOf('⚠') < 0, r.ok && r.note);
}

/* ---------------- [5] TEXT_CAP 截断必须说话 ---------------- */
console.log('\n[组 5] 截断不静默');
{
  const big = 'x'.repeat(extractMod.TEXT_CAP + 100);
  const p = w('big.docx', makeZip([{ name: 'word/document.xml', data: '<w:document><w:body><w:p><w:t>' + big + '</w:t></w:p></w:body></w:document>' }]));
  const r = extractMod.extract(p);
  check('超 TEXT_CAP → truncated:true', r.ok && r.truncated === true && r.text.length === extractMod.TEXT_CAP, r.ok && { len: r.text.length, t: r.truncated });
  check('截断必须写进 note（不是文件全部内容）', r.ok && /截断/.test(r.note) && /不是文件全部内容/.test(r.note), r.ok && r.note);
}

/* ---------------- [6] docDirExempt 纯函数边界 ---------------- */
console.log('\n[组 6] 豁免判定（纯函数）');
const DD = path.join(DIR, 'docs');
fs.mkdirSync(DD, { recursive: true });
check('目录内 OOXML → 豁免', !!guard.docDirExempt(path.join(DD, 'x.docx'), DD));
check('子目录内也豁免', !!guard.docDirExempt(path.join(DD, 'sub', 'y.xlsx'), DD));
check('目录外同名扩展 → 不豁免', guard.docDirExempt(path.join(DIR, 'x.docx'), DD) === null);
check('前缀蹭名（docs-evil）→ 不豁免（分隔符边界）', guard.docDirExempt(path.join(DIR, 'docs-evil', 'x.docx'), DD) === null);
check('目录内 pdf → 豁免（2026-12 第二批：文本层可提取）', !!guard.docDirExempt(path.join(DD, 'x.pdf'), DD));
check('目录内老 .doc → 不豁免', guard.docDirExempt(path.join(DD, 'x.doc'), DD) === null);
check('目录内 .wps → 不豁免', guard.docDirExempt(path.join(DD, 'x.wps'), DD) === null);
check('目录内图片 → 不豁免', guard.docDirExempt(path.join(DD, 'x.png'), DD) === null);
check('目录内普通 .txt → null（它本来就不拦，不走提取）', guard.docDirExempt(path.join(DD, 'x.txt'), DD) === null);
check('不传 docDir → 恒 null（升级不扩权）', guard.docDirExempt(path.join(DD, 'x.docx'), '') === null && guard.docDirExempt(path.join(DD, 'x.docx'), undefined) === null);
check('大小写不敏感（Windows 语义）', !!guard.docDirExempt(path.join(DD, 'X.DOCX'), DD.toUpperCase()));

/* ---------------- [7] executeTool 真调：豁免只放读这一条路 ---------------- */
console.log('\n[组 7] 工具接线（真调 executeTool）');
(async () => {
  const WS = path.join(DIR, 'ws');
  fs.mkdirSync(WS, { recursive: true });
  // 文档目录里放一份真 docx + 一份 pdf；工作目录里放一份 docx（对照组：不豁免）
  const inDoc = path.join(DD, '标书.docx');
  fs.writeFileSync(inDoc, makeZip([{ name: 'word/document.xml', data: DOCX_XML }]));
  fs.writeFileSync(path.join(DD, '附件.pdf'), Buffer.from('%PDF-1.7'));
  const outDoc = path.join(WS, 'ws.docx');
  fs.writeFileSync(outDoc, makeZip([{ name: 'word/document.xml', data: DOCX_XML }]));
  const opts = { docDir: DD };

  const rd = await tools.executeTool('read_file', { path: inDoc }, WS, '', opts);
  check('read_file + docDir → 提取正文（不是乱码）', !rd.error && typeof rd.content === 'string' && rd.content.indexOf('第一段&实体<测试>') >= 0, rd.error || String(rd.content).slice(0, 120));
  check('read_file 提取结果带「有损」note', !rd.error && /有损/.test(rd.note || ''), rd.note);
  // 不传 docDir 时 DD 根本不在可访问根里 → 先被 validatePathIn 的「路径越界」拦下（比 doctype 更靠前，
  // 这正是「升级不扩权」的证据）；要验 doctype 那道闸本身，把 DD 挂成资料目录（在根里、但没有豁免）。
  const rdNo = await tools.executeTool('read_file', { path: inDoc }, WS, '', {});
  check('不传 docDir → 目录不在根里，路径越界先拦（升级不扩权）', !!rdNo.error && /路径越界/.test(rdNo.error), rdNo);
  const rdMat = await tools.executeTool('read_file', { path: inDoc }, WS, DD, {});
  check('DD 只当资料目录（无 docDir 豁免）→ doctype 照旧硬拦', !!rdMat.error && /禁止/.test(rdMat.error), rdMat);
  const rdOut = await tools.executeTool('read_file', { path: outDoc }, WS, '', opts);
  check('docDir 外的 docx（在工作目录里）→ 照旧拦', !!rdOut.error && /禁止/.test(rdOut.error), rdOut);
  const rdPdf = await tools.executeTool('read_file', { path: path.join(DD, '附件.pdf') }, WS, '', opts);
  check('docDir 内的坏 pdf → 走提取通道后明确报错（不是 doctype 硬拦，也不再吐乱码）', !!rdPdf.error && /文本层/.test(rdPdf.error) && !/禁止/.test(rdPdf.error), rdPdf);
  const rdDeny = await tools.executeTool('read_file', { path: inDoc }, WS, '', { docDir: DD, denyPaths: [DD] });
  check('禁碰名单压过文档目录豁免（用户意志优先）', !!rdDeny.error, rdDeny);

  const st = await tools.executeTool('search_text', { pattern: '实体', path: DD }, WS, '', opts);
  check('search_text 目录递归 → OOXML 提取后命中', !st.error && Array.isArray(st.matches) && st.matches.some((m) => /标书\.docx$/.test(m.file)), st);
  check('同次搜索里坏 pdf 提取失败被跳过（不炸整次搜索；docx 命中照常）', !st.error && st.matches.length >= 1, st.note);
  const stNo = await tools.executeTool('search_text', { pattern: '实体', path: DD }, WS, DD, {});
  check('DD 只当资料目录（无 docDir 豁免）搜索 → docx/pdf 都跳过且 note 报 2 个', !stNo.error && stNo.matches.length === 0 && /已跳过 2 个/.test(stNo.note || ''), stNo);
  const stOne = await tools.executeTool('search_text', { pattern: '实体', path: inDoc }, WS, '', opts);
  check('search_text 直指单个 OOXML → 提取后搜（与 read_file 同一豁免）', !stOne.error && stOne.matches.length >= 1, stOne);

  const wr = await tools.executeTool('write_file', { path: path.join(DD, '新.docx'), content: 'x' }, WS, '', opts);
  check('write_file 不吃豁免（按文本写 docx = 写坏文件）', !!wr.error && /禁止/.test(wr.error), wr);
  const ed = await tools.executeTool('edit_file', { path: inDoc, old_string: 'a', new_string: 'b' }, WS, '', opts);
  check('edit_file 不吃豁免', !!ed.error && /禁止/.test(ed.error), ed);
  // 豁免通道读完后文件必须逐字节没动（提取是只读的）
  const crypto = require('crypto');
  const before = crypto.createHash('sha256').update(fs.readFileSync(inDoc)).digest('hex');
  await tools.executeTool('read_file', { path: inDoc }, WS, '', opts);
  const after = crypto.createHash('sha256').update(fs.readFileSync(inDoc)).digest('hex');
  check('提取通道只读：文件逐字节不变', before === after);

  // Windows 并行文件锁（杀软/索引器短暂持有句柄）会让 rmSync 抛 EBUSY/EPERM —— 全量跑时偶发、
  // 单跑必绿的「假红」根因。maxRetries/retryDelay 是 Node 内置的 Windows 专用重试，专治这个。
  fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  console.log('\nDOC-EXTRACT-TEST pass=' + pass + ' fail=' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试自身抛错：', e); process.exit(1); });