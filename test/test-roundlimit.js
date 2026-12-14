// test-roundlimit.js — 工具轮次上限的边界测试（纯 Node，无需 electron）
// 跑法：node test/test-roundlimit.js
const assert = require('assert');
const { roundLimit, MAX_TOOL_ROUNDS, MAX_ROUNDS_CEILING } = require('../src/main/chat-service');

// 默认值：48（8→16→48 的第三次调整，16 轮仍常被长施工链截断）
assert.strictEqual(MAX_TOOL_ROUNDS, 48, 'MAX_TOOL_ROUNDS 应为 48');
assert.strictEqual(MAX_ROUNDS_CEILING, 200, '封顶应为 200');

// 未设置 / 空参数 → 回落默认
assert.strictEqual(roundLimit(undefined), 48);
assert.strictEqual(roundLimit({}), 48);
assert.strictEqual(roundLimit(null), 48);

// 字符串数字（设置里 input 的 value 是字符串）→ 正常解析
assert.strictEqual(roundLimit({ maxToolRounds: '99' }), 99);
assert.strictEqual(roundLimit({ maxToolRounds: '3' }), 3);

// 超封顶 → 夹回 200，防止手滑填天文数字让失控循环烧钱
assert.strictEqual(roundLimit({ maxToolRounds: 99999 }), 200);
assert.strictEqual(roundLimit({ maxToolRounds: 200 }), 200);

// 非法值 → 一律回落默认，绝不能放行 NaN/0/负数
assert.strictEqual(roundLimit({ maxToolRounds: 0 }), 48, '0 轮等于永远无法调用工具');
assert.strictEqual(roundLimit({ maxToolRounds: -5 }), 48);
assert.strictEqual(roundLimit({ maxToolRounds: NaN }), 48);
assert.strictEqual(roundLimit({ maxToolRounds: 'abc' }), 48);
assert.strictEqual(roundLimit({ maxToolRounds: '' }), 48);

// 边界：1 是最小合法值（只允许一轮工具），不应被当成非法
assert.strictEqual(roundLimit({ maxToolRounds: 1 }), 1);
assert.strictEqual(roundLimit({ maxToolRounds: 199 }), 199);

console.log('ROUNDLIMIT TESTS PASS (' + MAX_TOOL_ROUNDS + ' 默认 / ' + MAX_ROUNDS_CEILING + ' 封顶)');
