// test-gen-protocol.js — 生成通道（2026-12 批次 A）纯函数单测：纯 node
//
// 钉住的契约：
//   [1] router.genKindOf：图片名→'image' / 视频名→'video' / 对话名→'' / **语音·向量→''（逃生口不许堵）**
//   [2] 老筛子行为不变：isChatModel / filterChatModels 逐条与改前同一口径（新表不许污染候选池）
//   [3] gen-protocol.normalize：认不得的一律回落 openai（脏值不许把请求发去别的方言）
//   [4] endpoint：{base}/images/generations + Bearer，base 尾斜杠归一（不许拼出 //images）
//   [5] buildBody：只发**有值**的字段；**故意不发 response_format**（gpt-image-1 会 400）
//   [6] promptOf：取**最后一条** user 的正文；带图要回报 hasImage（图生图这一版不支持，得说清）
//   [7] translateResult：b64 / url 两种形状都认；取不到的计入 dropped；一个都没有 → ok:false + 原因
'use strict';
const assert = require('assert');
const R = require('../src/shared/router');
const G = require('../src/shared/gen-protocol');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' → ' + e.message); console.error('FAIL ' + name + ' → ' + e.message); fail++; }
}

t('[1] genKindOf 分类表', () => {
  // 图片系
  for (const id of ['dall-e-3', 'gpt-image-1', 'wanx2.1-t2i-turbo', 'qwen-image-edit', 'flux-1.1-pro',
    'stable-diffusion-xl', 'kolors', 'imagen-3', 'seedream-3.0', 'cogview-4', 'image-alpha']) {
    assert.strictEqual(R.genKindOf(id), 'image', id);
  }
  // 视频系（视频先于图像判：这些名字里的 t2i/i2v 混着时按视频算）
  for (const id of ['sora-2', 'kling-v1', 'veo-3', 'wan2.2-i2v-plus', 'wan2.2-t2v-plus',
    'seedance-1.0', 'hailuo-02', 'vidu-q1', 'pixverse-v4', 'video-gen-x']) {
    assert.strictEqual(R.genKindOf(id), 'video', id);
  }
  // 对话系：一个都不许落进生成类（落进来 = 请求被发去 /images/generations 真报错）
  for (const id of ['gpt-4o', 'qwen-max', 'claude-sonnet-4', 'gemini-2.5-pro', 'deepseek-chat', 'glm-4-plus']) {
    assert.strictEqual(R.genKindOf(id), '', id);
  }
  // ⚠ 逃生口（本模块头注那条边界）：语音/向量照旧返回 ''（走对话、由服务端报错）——
  // 黑名单有误伤（gpt-4o-audio-preview 名字像语音、实际能对话），堵死等于把手选逃生口关掉
  for (const id of ['tts-1', 'text-embedding-3-small', 'gpt-4o-audio-preview', 'paraformer-v2', 'gte-rerank']) {
    assert.strictEqual(R.genKindOf(id), '', id);
  }
  // 脏输入不炸
  for (const bad of ['', null, undefined, 42, {}]) assert.strictEqual(R.genKindOf(bad), '', String(bad));
});

t('[2] 老筛子行为不变（候选池口径逐条照旧）', () => {
  assert.strictEqual(R.isChatModel('gpt-4o'), true);
  assert.strictEqual(R.isChatModel('qwen-max'), true);
  assert.strictEqual(R.isChatModel('dall-e-3'), false);
  assert.strictEqual(R.isChatModel('wanx2.1-t2i-turbo'), false);
  assert.strictEqual(R.isChatModel('tts-1'), false);
  // 列表过滤：保持原顺序、剔空项、剔除非对话
  assert.deepStrictEqual(
    R.filterChatModels(['qwen-max', 'dall-e-3', '', null, 'tts-1', 'gpt-4o', 'flux-1.1-pro']),
    ['qwen-max', 'gpt-4o']
  );
  assert.deepStrictEqual(R.filterChatModels(null), []);
  // 两张表的关系：**非对话 ⊇ 生成类**（生成类一定是非对话，反向不成立 —— 语音/向量是「非对话但不是生成」）
  for (const m of R.VIDEO_GEN_MARKERS.concat(R.IMAGE_GEN_MARKERS)) {
    assert.strictEqual(R.isChatModel(m + '-x'), false, '生成类标记必须也是非对话：' + m);
  }
  assert.ok(R.IMAGE_GEN_MARKERS.every((m) => R.genKindOf(m + '-x') === 'image'), '图像标记表自洽');
  assert.ok(R.VIDEO_GEN_MARKERS.every((m) => R.genKindOf(m + '-x') === 'video'), '视频标记表自洽');
});

t('[3] normalize 回落 openai', () => {
  for (const bad of [undefined, null, '', 'claude', 'dashscope', 'DASHSCOPE', 42, {}]) {
    assert.strictEqual(G.normalize(bad), 'openai', String(bad));
  }
  assert.strictEqual(G.normalize(' OpenAI '), 'openai');
  assert.strictEqual(G.normalize('openai'), 'openai');
});

t('[4] endpoint 形状 + 尾斜杠归一', () => {
  const e = G.endpoint('openai', 'https://x.com/v1/', 'K');
  assert.strictEqual(e.url, 'https://x.com/v1/images/generations');
  assert.strictEqual(e.headers.Authorization, 'Bearer K');
  assert.strictEqual(G.endpoint('openai', 'https://x.com/v1///', 'K').url, 'https://x.com/v1/images/generations');
  assert.strictEqual(G.endpoint('openai', ' https://x.com/v1 ', 'K').url, 'https://x.com/v1/images/generations');
  // 没 key 也不炸（服务端会报 401，主进程原样转述；不许拼出 'Bearer undefined'）
  assert.strictEqual(G.endpoint('openai', 'https://x.com/v1', '').headers.Authorization, 'Bearer ');
});

t('[5] buildBody 只发有值字段，且绝不发 response_format', () => {
  const min = G.buildBody('openai', { model: 'dall-e-3', prompt: '一只猫' });
  assert.deepStrictEqual(min.body, { model: 'dall-e-3', prompt: '一只猫' });
  assert.ok(!('response_format' in min.body), 'response_format 必须不发：gpt-image-1 会 400');
  assert.ok(!('n' in min.body) && !('size' in min.body), '没填的字段不发（默认值交给服务端）');

  const full = G.buildBody('openai', { model: 'dall-e-3', prompt: '猫', n: 2, size: '1024x1024', quality: 'hd', style: 'vivid', user: 'u1' });
  assert.strictEqual(full.body.n, 2);
  assert.strictEqual(full.body.size, '1024x1024');
  assert.strictEqual(full.body.quality, 'hd');
  assert.strictEqual(full.body.style, 'vivid');
  assert.strictEqual(full.body.user, 'u1');
  assert.ok(!('response_format' in full.body));

  // n 的脏值：字符串认、垃圾不发（发 n:'abc' 必 400）
  assert.strictEqual(G.buildBody('openai', { model: 'm', prompt: 'p', n: '3' }).body.n, 3);
  for (const bad of [0, -1, 'abc', null, undefined, NaN]) {
    assert.ok(!('n' in G.buildBody('openai', { model: 'm', prompt: 'p', n: bad }).body), String(bad));
  }
  // prompt 缺省成空串（不出现 undefined 进 JSON）
  assert.strictEqual(G.buildBody('openai', { model: 'm' }).body.prompt, '');
  assert.strictEqual(G.buildBody('openai', null).body.prompt, '');
});

t('[6] promptOf：最后一条 user 的正文 + hasImage', () => {
  const msgs = [
    { role: 'system', content: '你是画师' },
    { role: 'user', content: '先画只猫' },
    { role: 'assistant', content: '好' },
    { role: 'user', content: '  画一只在窗台上的猫  ' },
  ];
  assert.deepStrictEqual(G.promptOf(msgs), { text: '画一只在窗台上的猫', hasImage: false });

  // parts 形态：text 拼起来、有 image_url 就要回报（图生图这一版不支持，得说话）
  const multi = [{ role: 'user', content: [{ type: 'text', text: '照着这张' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }, { type: 'text', text: '画' }] }];
  assert.deepStrictEqual(G.promptOf(multi), { text: '照着这张\n画', hasImage: true });

  // 只有图没有字：hasImage 也必须为 true（不然会被当成「空提示词」报错，掩盖真正原因）
  assert.deepStrictEqual(G.promptOf([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }]), { text: '', hasImage: true });

  // 没有 user 消息 / 脏输入
  assert.deepStrictEqual(G.promptOf([{ role: 'assistant', content: 'hi' }]), { text: '', hasImage: false });
  assert.deepStrictEqual(G.promptOf(null), { text: '', hasImage: false });
  assert.deepStrictEqual(G.promptOf([]), { text: '', hasImage: false });
});

t('[7] translateResult：b64 / url 两形态 + dropped 计数 + 空结果要说话', () => {
  const b = G.translateResult('openai', { data: [{ b64_json: 'AAA' }], usage: { total_tokens: 5 } });
  assert.strictEqual(b.ok, true);
  assert.deepStrictEqual(b.images, [{ b64: 'AAA' }]);
  assert.strictEqual(b.dropped, 0);
  assert.deepStrictEqual(b.usage, { total_tokens: 5 });

  const u = G.translateResult('openai', { data: [{ url: 'https://x/y.png' }, { url: 'https://x/z.png' }] });
  assert.strictEqual(u.ok, true);
  assert.deepStrictEqual(u.images, [{ url: 'https://x/y.png' }, { url: 'https://x/z.png' }]);
  assert.strictEqual(u.usage, null);

  // 认不出的条目计 dropped，不静默丢也不炸
  const d = G.translateResult('openai', { data: [{ b64_json: 'A' }, {}, null, { revised_prompt: '只有这个' }] });
  assert.strictEqual(d.ok, true);
  assert.strictEqual(d.images.length, 1);
  assert.strictEqual(d.dropped, 3);

  // 一个能取的都没有 → ok:false + 人话原因（用户点了发送就必须知道为什么没图）
  const none = G.translateResult('openai', { data: [] });
  assert.strictEqual(none.ok, false);
  assert.ok(none.error && none.error.length > 0);
  // 服务端自己的错误原文优先（别用我们的话盖掉 quota 这种真原因）
  const err = G.translateResult('openai', { error: { message: 'quota exceeded' } });
  assert.strictEqual(err.ok, false);
  assert.strictEqual(err.error, 'quota exceeded');
  // 脏输入不炸
  for (const bad of [null, undefined, 42, 'x']) {
    const r = G.translateResult('openai', bad);
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(r.images, []);
  }
});

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
