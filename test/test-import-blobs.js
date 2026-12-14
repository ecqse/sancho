// test/test-import-blobs.js — 导入会话的图片外置单测（纯 node：node test/test-import-blobs.js）
// store.externalizeForImport：渲染层读来的会话数组 → 内嵌 dataUrl 的图片换成 blobRef 再交回。
// 与启动迁移共用 externalizeImages（同一套纪律），这里钉住「导入这条出口」的形态与不变量。
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('../src/main/store');
const blobs = require('../src/main/blobs');

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '');
    console.log(line);
    console.error(line);
  }
}

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const STR = '工具结果里出现 data:image 字样不该被试扫';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sancho-import-'));
store.init(dir);

const sessions = [{
  id: 's1',
  messages: [
    { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: PNG }, name: 'a.png' }] },
    { role: 'user', content: STR },
    { role: 'assistant', content: '好的' },
  ],
}];

const r = store.externalizeForImport(sessions);
check('返回 ok', r.ok === true, r.error);
check('数到 1 张图', r.count === 1, r.count);

const part = r.sessions[0].messages[0].content[1];
check('图片 part 换成 blobRef', !!(part && part.blobRef) && part.blobRef.ext === 'png', part);
check('新 part 里不再有 image_url（base64 已离开）', part && part.image_url === undefined);
check('name 保留', part && part.name === 'a.png');
check('blob 真的落盘了（先写 blob 再落引用）', blobs.exists(part.blobRef) === true);
check('入参未被就地改写（先 clone 再外置）', sessions[0].messages[0].content[1].image_url.url === PNG);
check('字符串正文里的 data:image 没被扫（绝不篡改用户数据）', r.sessions[0].messages[1].content === STR);
check('文本 part 原样保留', r.sessions[0].messages[0].content[0].text === '看图');
check('非数组入参 → ok:false 且带 error', store.externalizeForImport(null).ok === false && !!store.externalizeForImport(null).error);
check('空数组 → ok:true 且 count=0', store.externalizeForImport([]).ok === true && store.externalizeForImport([]).count === 0);

console.log(`\nIMPORT-BLOBS pass=${pass} fail=${fail}`);
process.exitCode = fail ? 1 : 0;
