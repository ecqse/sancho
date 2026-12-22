// test/test-balance-kind.js — 「官方余额查不查得了」这条真源（src/shared/balance-kind.js）的单测
//（纯 node：node test/test-balance-kind.js）
//
// 报障原文（2026-12，两张截图）：模型下拉里有一节「未填写 Base URL / 还没配全（缺 Base URL 或
// API Key）—— 到设置里补上」，而计量面板的官方余额卡上又出现一行「未填写 Base URL ¥14.28」——
// 那个数字与「阿里云百炼」那行一模一样。
//
// 两件事，同一条根：
//   ① 那一节是**点过 ＋「添加模型服务」却没填任何东西**留下的空壳条目（增删是立即落盘的，所以
//      点取消也还在盘上）；它没有地址、没有钥匙、没有模型 —— 摆在下拉里只会让人问「这是什么」。
//   ② balance:fetch 的分流是「/deepseek/ 匹配不上就走阿里云」+「baseUrl 缺省回落全局
//      settings.baseUrl」：于是那个空壳被拿**全局那家**（阿里云）的地址与 AccessKey 查了一轮，
//      把别人家的 ¥14.28 记在它自己的 pid 名下。看板上就此长出一行认不出是谁的假余额。
//
// 这里钉的是 ② 的主进程那半（真 handler，vm + 桩装载，同 test-copy-image 先例）+ 判定本身 +
// 「只有一份判定」的静态护栏。渲染层那半钉在 test-privacy-usage [7b]（刷新只查查得了的）与
// test-ui-surfaces 组 6（下拉不摆空壳）；快照清理那半钉在 test-store [15]。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ok  ' + name); }
  else {
    fail++;
    const line = 'FAIL  ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail) : '');
    console.log(line);
    console.error(line); // 红行同时写 stderr（陷阱 19）
  }
}

const root = path.join(__dirname, '..');
const BK = require(path.join(root, 'src', 'shared', 'balance-kind.js'));

/* ---------------- [1] 判定本身 ---------------- */
console.log('\n[1] balanceKindOf：认得出两家、认不出就是空串（不许编一条路）');
{
  check('DeepSeek 官方（带路径/端口也认）',
    BK.balanceKindOf('https://api.deepseek.com/v1') === 'deepseek'
    && BK.balanceKindOf('https://api.deepseek.com') === 'deepseek');
  check('阿里云百炼三种写法都认（aliyun / dashscope / bailian）',
    BK.balanceKindOf('https://dashscope.aliyuncs.com/compatible-mode/v1') === 'aliyun'
    && BK.balanceKindOf('https://dashscope-intl.aliyuncs.com/compatible-mode/v1') === 'aliyun'
    && BK.balanceKindOf('https://bailian.aliyuncs.com/v1') === 'aliyun');
  check('大小写不敏感（用户在框里敲大写也认）',
    BK.balanceKindOf('https://API.DEEPSEEK.COM/v1') === 'deepseek');
  check('空 / 没传 / 非字符串 → 空串（空壳条目的地址就是空）',
    BK.balanceKindOf('') === '' && BK.balanceKindOf('   ') === ''
    && BK.balanceKindOf(null) === '' && BK.balanceKindOf(undefined) === '');
  check('自建网关 / 本机 / 中转站 → 空串（旧实现把它们当阿里云查，就是这个空串的由来）',
    BK.balanceKindOf('https://open.bigmodel.cn/api/paas/v4') === ''
    && BK.balanceKindOf('http://127.0.0.1:8791/v1') === ''
    && BK.balanceKindOf('https://my-gateway.example.com/v1') === '');
}

/* ---------------- [2] 真 handler：vm + 桩装载 ipc.js ---------------- */
async function main() {
  const handlers = new Map();
  let dsCount = 0, aliCount = 0;      // 跨 realm 只读数字（沙箱数组的 .length 在宿主侧不可靠）
  const dsCalls = [], aliCalls = [];
  const snaps = {};
  const snapLog = []; // 每次 setBalanceSnapshot 记一笔（判「这一次有没有记快照」用，跨断言累积）
  let settingsNow = {};

  const electronStub = {
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    dialog: {}, app: { getPath: () => '', getVersion: () => '0' },
    shell: {}, clipboard: {}, nativeTheme: {}, safeStorage: { isEncryptionAvailable: () => true },
  };
  const storeStub = {
    get: () => ({ settings: settingsNow, sessions: [] }),
    setBalanceSnapshot: (pid, r) => { snaps[pid] = r; snapLog.push([String(pid), r && r.ok === true]); },
    pruneBalanceSnapshots: () => [],
    sessionsFull: () => ({ ok: true, sessions: [] }),
    isSecure: () => true, isSessionsLocked: () => false, lockedReason: () => '',
    lastSaveError: () => '', getMigrationStatus: () => null,
  };
  const balanceStub = {
    queryDeepSeek: async (baseUrl, apiKey, o) => {
      dsCount++; dsCalls.push({ baseUrl, apiKey, pid: o && o.providerId });
      return { ok: true, available: '88.00', currency: 'CNY' };
    },
    queryBalance: async (akId, akSecret, o) => {
      aliCount++; aliCalls.push({ akId, akSecret, pid: o && o.providerId });
      return { ok: true, available: '14.28', currency: 'CNY' };
    },
  };
  const req = (p) => {
    if (p === 'electron') return electronStub;
    if (p === './store') return storeStub;
    if (p === './balance') return balanceStub;
    if (p === 'fs' || p === 'path') return require(p);
    if (p === './permissions') return require(path.join(root, 'src', 'main', 'permissions.js')); // 真判定（纯函数）
    if (p.startsWith('../shared/')) return require(path.join(root, 'src', 'shared', p.slice('../shared/'.length)));
    return new Proxy(function () {}, { get: () => () => ({}), apply: () => ({}) });
  };
  const sandbox = {
    require: req, module: { exports: {} }, exports: {}, console, process, Buffer,
    setTimeout, clearTimeout, setInterval, clearInterval,
    __dirname: path.join(root, 'src', 'main'), __filename: path.join(root, 'src', 'main', 'ipc.js'),
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  let loadOk = true, loadErr = '';
  try {
    vm.runInContext(fs.readFileSync(path.join(root, 'src', 'main', 'ipc.js'), 'utf8'), ctx, { filename: 'ipc.js' });
    const reg = sandbox.module.exports && sandbox.module.exports.register;
    if (typeof reg !== 'function') throw new Error('register 未导出');
    reg(() => null);
  } catch (e) { loadOk = false; loadErr = String((e && e.stack) || e); }
  check('ipc.js 桩下装载成功，balance:fetch 真注册了', loadOk && handlers.has('balance:fetch'), loadErr);
  const h = handlers.get('balance:fetch');
  if (!h) return finish();

  // 现场复刻：阿里云百炼 + DeepSeek 官方 都配好了，外加一个点了 ＋ 没填的空壳
  const reset = () => {
    settingsNow = {
      providers: [
        { id: 'ali', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', apiKey: 'sk-ali', model: 'qwen3-max' },
        { id: 'ds', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-ds', model: 'deepseek-chat' },
        { id: 'p1797335720912', name: '', baseUrl: '', apiKey: '', model: '' },
      ],
      activeProviderId: 'ali',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', // 旧格式顶层字段还在库里
      apiKey: 'sk-legacy',
      aliyunAkId: 'ak-id', aliyunAkSecret: 'ak-secret',
    };
  };

  /* ---------------- [3] 空壳：不查、不回落、不记快照 ---------------- */
  console.log('\n[3] 空壳条目（点了 ＋ 没填东西）：查不了就说话，不许把别家的数记给它');
  {
    reset();
    const n0 = snapLog.length, d0 = dsCount, a0 = aliCount;
    const r = await h(null, { providerId: 'p1797335720912' });
    check('空壳 → ok:false 且明说「还没填 Base URL」', r.ok === false && /还没填 Base URL/.test(r.error || ''), r);
    check('空壳 → 打上 unsupported（与「查了但被拒」分开，界面能区别对待）', r.unsupported === true, r);
    check('空壳 → 一条路都没走（既没查 DeepSeek 也没当阿里云查）',
      dsCount - d0 === 0 && aliCount - a0 === 0, { ds: dsCount - d0, ali: aliCount - a0 });
    check('空壳 → 不记快照（看板上不该长出那一行 ¥14.28）', snapLog.length === n0, snapLog.slice(n0));
  }

  /* ---------------- [4] 认不出的地址：同样不查 ---------------- */
  console.log('\n[4] 认不出的服务商（自建/中转/本机）：旧实现当阿里云查，现在直接拒');
  {
    reset();
    settingsNow.providers.push({ id: 'zhipu', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKey: 'sk-z' });
    const n0 = snapLog.length, d0 = dsCount, a0 = aliCount;
    const r = await h(null, { providerId: 'zhipu' });
    check('认不出 → ok:false 且说清只支持哪两家', r.ok === false && /只支持阿里云百炼与 DeepSeek 官方/.test(r.error || ''), r);
    check('认不出 → 不查、不记快照（不许把阿里云的 ¥14.28 记到智谱名下）',
      dsCount - d0 === 0 && aliCount - a0 === 0 && snapLog.length === n0,
      { ds: dsCount - d0, ali: aliCount - a0, snapLog: snapLog.slice(n0) });
  }

  /* ---------------- [5] 两家照旧能查（没把好路堵上） ---------------- */
  console.log('\n[5] 阿里云百炼 / DeepSeek 官方：照旧各走各的路 + 快照记在自己 pid 下');
  {
    reset();
    const d0 = dsCount, a0 = aliCount;
    const ra = await h(null, { providerId: 'ali' });
    check('阿里云百炼 → 走 AccessKey 那条路（用全局 AK，pid=ali）',
      ra.ok === true && aliCount - a0 === 1 && dsCount - d0 === 0 && aliCalls[aliCalls.length - 1].pid === 'ali'
      && aliCalls[aliCalls.length - 1].akId === 'ak-id' && aliCalls[aliCalls.length - 1].akSecret === 'ak-secret', aliCalls);
    check('阿里云百炼 → 快照记在 ali 名下', snaps.ali && snaps.ali.available === '14.28', snaps.ali);
    const rd = await h(null, { providerId: 'ds' });
    const dCall = dsCalls[dsCalls.length - 1];
    check('DeepSeek 官方 → 走 API Key 那条路（用它自己的地址与钥匙）',
      rd.ok === true && dsCount - d0 === 1 && aliCount - a0 === 1
      && dCall.baseUrl === 'https://api.deepseek.com/v1' && dCall.apiKey === 'sk-ds' && dCall.pid === 'ds', dsCalls);
    check('DeepSeek 官方 → 快照记在 ds 名下', snaps.ds && snaps.ds.available === '88.00', snaps.ds);
    check('两家互不污染（各自的快照各在各的键下）',
      Object.keys(snaps).sort().join('|') === 'ali|ds', Object.keys(snaps));
  }

  /* ---------------- [6] 老单配置库（一家 provider 都没有）：回落全局 settings ---------------- */
  console.log('\n[6] 一家 provider 都没有的老库：没点名 → 回落 settings.baseUrl / apiKey，pid 记 (settings)');
  {
    const legacy = (patch) => { reset(); settingsNow.providers = []; settingsNow.activeProviderId = ''; Object.assign(settingsNow, patch); };

    legacy({});
    {
      const d0 = dsCount, a0 = aliCount;
      const r = await h(null, {});
      check('老库 + 全局是阿里云 → 走 AccessKey', r.ok === true && aliCount - a0 === 1 && dsCount - d0 === 0,
        { ds: dsCount - d0, ali: aliCount - a0, r });
    }
    check('老库 → 快照落在 (settings) 槽（与 pruneBalanceSnapshots 的回落槽对得上）',
      !!(snaps['(settings)'] && snaps['(settings)'].available === '14.28'), Object.keys(snaps));

    legacy({ baseUrl: 'https://api.deepseek.com/v1', aliyunAkId: '', aliyunAkSecret: '' });
    {
      const d0 = dsCount, a0 = aliCount;
      const r2 = await h(null, {});
      const call = dsCalls[dsCalls.length - 1];
      check('老库 + 全局是 DeepSeek → 走 DeepSeek，钥匙取全局 apiKey，pid=(settings)',
        r2.ok === true && dsCount - d0 === 1 && aliCount - a0 === 0
        && call.apiKey === 'sk-legacy' && call.pid === '(settings)', { dsCalls, ds: dsCount - d0, ali: aliCount - a0 });
    }

    legacy({ baseUrl: '', apiKey: '', aliyunAkId: '', aliyunAkSecret: '' });
    {
      const d0 = dsCount, a0 = aliCount;
      const r3 = await h(null, {});
      check('老库 + 全局也没地址 → ok:false 说「还没填 Base URL」，一条路都不走',
        r3.ok === false && /还没填 Base URL/.test(r3.error || '')
        && dsCount - d0 === 0 && aliCount - a0 === 0, { r3, ds: dsCount - d0, ali: aliCount - a0 });
    }
  }

  /* ---------------- [6b] 没点名但活跃那家是空壳：不许借全局 ---------------- */
  console.log('\n[6b] 没传 providerId、活跃那家是空壳：同样不回落全局（这个洞必须堵死）');
  {
    reset();
    settingsNow.activeProviderId = 'p1797335720912'; // 活跃 = 那个点了 ＋ 没填的空壳
    const n0 = snapLog.length, d0 = dsCount, a0 = aliCount;
    const r = await h(null, {});
    check('活跃是空壳 + 没点名 → ok:false 说「还没填 Base URL」，不查、不记快照',
      r.ok === false && /还没填 Base URL/.test(r.error || '')
      && aliCount - a0 === 0 && dsCount - d0 === 0 && snapLog.length === n0,
      { r, ds: dsCount - d0, ali: aliCount - a0, snaps: snapLog.slice(n0) });
    // 点了名却查不到这家（已删）→ 说找不到，不许拿全局顶替
    const r2 = await h(null, { providerId: 'p-deleted-long-ago' });
    check('点名了但这家不存在 → ok:false 说找不到，不查、不记快照',
      r2.ok === false && /找不到/.test(r2.error || '') && aliCount - a0 === 0 && dsCount - d0 === 0
      && snapLog.length === n0, { r2, ds: dsCount - d0, ali: aliCount - a0, snaps: snapLog.slice(n0) });
  }

  /* ---------------- [7] 只有一份判定（静态护栏） ---------------- */
  console.log('\n[7] 同一把尺：不许再有一份「includes 自己判」的副本');
  {
    const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
    const appSrc = read('src/renderer/app.js');
    const puSrc = read('src/renderer/privacy-usage.js');
    const ipcSrc = read('src/main/ipc.js');
    const storeSrc = read('src/main/store.js');
    const html = read('src/renderer/index.html');
    check('app.js 用共享判定（updateBalanceUI 里不再有第二份 includes）',
      appSrc.includes('balanceKindOf') && !appSrc.includes("includes('deepseek')"),
      (appSrc.match(/includes\('deepseek'\)/g) || []).length);
    check('privacy-usage.js 用共享判定（刷新范围不在渲染层重算）',
      puSrc.includes('balanceKindOf') && !puSrc.includes("includes('deepseek')"));
    check('ipc.js 用共享判定（并真的不再「匹配不上就走阿里云」）',
      ipcSrc.includes("require('../shared/balance-kind')") && ipcSrc.includes('balanceKind.balanceKindOf')
      && !/\/deepseek\/i\.test/.test(ipcSrc));
    check('store.js 用共享判定（快照留谁同一把尺）',
      storeSrc.includes("require('../shared/balance-kind')") && storeSrc.includes('balanceKind.balanceKindOf'));
    // index.html 的加载顺序：balance-kind 必须在 app.js / privacy-usage.js 之前（否则渲染层拿不到模块 → 一律 ''）
    const iBk = html.indexOf('shared/balance-kind.js');
    check('index.html 先加载 balance-kind.js，且在 app.js / privacy-usage.js 之前',
      iBk > 0 && iBk < html.indexOf('src="app.js"') && iBk < html.indexOf('src="privacy-usage.js"'),
      { iBk, app: html.indexOf('src="app.js"'), pu: html.indexOf('src="privacy-usage.js"') });
  }

  finish();
}

function finish() {
  console.log('\nBALANCE-KIND-TEST pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
