// test/test-cv-exemption.js — 末轮 cv 豁免选择器真浏览器验证（2026-12 白屏回归钉）
//
// 事故链（blank4/blank5-probe 实锤，_scratch/_blank5_report.json）：
//   styles.css 的「末轮豁免 cv」原写 .round:last-child —— sb.js 自绘滚动条把 .sb-bar（div）
//   append 进 #messages 末尾后，:last-child 匹配不到任何 .round，豁免整体失效。
//   末轮 cv:auto 占位 420px 撑出假底：follow=true 钉底/收尾钳制落在估值空白区，
//   视口 visText=0（真内容在上方几千 px）= 用户「输出完界面空白，滚下鼠标才出内容」。
//
// 本测试在真 Chromium（Electron 隐藏窗）里加载**真 styles.css**，构造事故现场 DOM：
//   [round×3, sb-bar] —— 断言豁免命中且只命中末轮；再对旧选择器做变异对照（必须红）。
// 纯文本断言钉不住这个 bug（选择器语法全合法，错在匹配语义），必须真引擎跑。
'use strict';
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');

// —— 子进程模式：Electron 里跑真 DOM 断言 ——
if (process.env.CV_EXEMPTION_CHILD) {
  const { app, BrowserWindow } = require('electron');
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, offscreen: false } });
    await win.loadURL('about:blank');
    const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'styles.css'), 'utf8');
    const result = await win.webContents.executeJavaScript(`(() => {
      const style = document.createElement('style');
      style.textContent = ${JSON.stringify(css)};
      document.head.appendChild(style);
      const box = document.createElement('div');
      box.id = 'messages';
      document.body.appendChild(box);
      const mkRound = () => {
        const rd = document.createElement('div');
        rd.className = 'round';
        const w = document.createElement('div');
        w.className = 'msg-wrap msg-ai';
        rd.appendChild(w);
        box.appendChild(rd);
        return w;
      };
      const w1 = mkRound(), w2 = mkRound(), w3 = mkRound();
      // 事故现场：sb.js 把滚动条 append 在 rounds 之后（sb.js schedule 原位补挂同形状）
      const sb = document.createElement('div');
      sb.className = 'sb-bar';
      box.appendChild(sb);
      const cvOf = (el) => getComputedStyle(el).contentVisibility;
      const out = {
        // 修复后：末轮豁免命中，前两轮照旧 auto（性能收益不受损）
        lastExempt: cvOf(w3) === 'visible',
        firstAuto: cvOf(w1) === 'auto',
        secondAuto: cvOf(w2) === 'auto',
        // 变异对照：旧选择器在同一 DOM 上必须选不中末轮（证明本测试真能抓住回归）
        oldSelectorMisses: !w3.matches('.round:last-child .msg-wrap'),
        // sb-bar 之后再来一个非 round 兄弟（日期分隔条等）也不许挤掉豁免
        extraSiblingOk: (() => {
          const extra = document.createElement('div');
          extra.className = 'day-divider';
          box.appendChild(extra);
          const ok = cvOf(w3) === 'visible';
          extra.remove();
          return ok;
        })(),
        // 单轮会话（只有 1 round + sb-bar）同样豁免
        singleRoundOk: (() => {
          sb.remove();
          w2.parentElement.remove(); w1.parentElement.remove();
          const ok = cvOf(w3) === 'visible';
          return ok;
        })(),
      };
      return out;
    })()`);
    console.log('CV-RESULT ' + JSON.stringify(result));
    const allOk = Object.values(result).every(Boolean);
    app.exit(allOk ? 0 : 1);
  });
} else {
  // —— 父进程：静态护栏 + 派 Electron 子进程 ——
  const assert = require('assert');
  const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'styles.css'), 'utf8');
  // 静态护栏：豁免规则不许写回 :last-child / :last-of-type（sb-bar 同为 div，两者都会被挤掉）
  const rule = css.split('\n').find((l) => l.includes('.msg-wrap') && l.includes('content-visibility: visible') && l.includes('.round'));
  assert.ok(rule, 'styles.css 必须保留末轮 cv 豁免规则');
  assert.ok(!/\.round:last-child/.test(rule), '豁免不许用 :last-child（sb-bar 会挤掉末轮 = 白屏回归）');
  assert.ok(!/\.round:last-of-type/.test(rule), '豁免不许用 :last-of-type（sb-bar 也是 div，同样挤掉）');
  assert.ok(rule.includes('nth-last-child(1 of .round)'), '豁免必须用 :nth-last-child(1 of .round)（只在 round 里数倒数）');
  console.log('ok   静态护栏：豁免选择器形状正确');

  const electronPath = require('electron');
  const env = Object.assign({}, process.env, { CV_EXEMPTION_CHILD: '1' });
  delete env.ELECTRON_RUN_AS_NODE;
  let out;
  try {
    out = execFileSync(electronPath, [__filename], { env, encoding: 'utf8', timeout: 60000 });
  } catch (e) {
    console.error((e.stdout || '') + (e.stderr || ''));
    throw new Error('真浏览器 cv 豁免断言失败（exit ' + e.status + '）');
  }
  const line = out.split('\n').find((l) => l.startsWith('CV-RESULT '));
  assert.ok(line, '子进程没回结果：' + out.slice(-400));
  const r = JSON.parse(line.slice('CV-RESULT '.length));
  assert.strictEqual(r.lastExempt, true, '末轮必须豁免 cv（visible）');
  assert.strictEqual(r.firstAuto, true, '前轮照旧 auto（性能收益不受损）');
  assert.strictEqual(r.secondAuto, true, '前轮照旧 auto');
  assert.strictEqual(r.oldSelectorMisses, true, '变异对照：旧 :last-child 在同一 DOM 必须选不中（测试有效性自证）');
  assert.strictEqual(r.extraSiblingOk, true, 'sb-bar 后再来非 round 兄弟也不许挤掉豁免');
  assert.strictEqual(r.singleRoundOk, true, '单轮会话同样豁免');
  console.log('ok   真浏览器：末轮豁免命中、前轮 auto、旧选择器变异对照红、额外兄弟/单轮不回归');
  console.log('test-cv-exemption: ALL PASS');
}