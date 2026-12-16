/* tool-human.js — 工具操作「说人话」翻译层（2026-12，用户原话：
 * 「每次是干什么，对于不是程序员的人可能读不懂……需要对哪个地址的东西进行操作，
 *   操作的动作是什么，文件名称等」）
 *
 * 此前给人看的四处全是程序员话：确认条 `read_file` + `path: C:\…`、执行进度条
 * `run_command 执行中…`、工具卡折叠头 `read_file ×2`、调用行 `path=… content=…`。
 * 本模块把八种工具统一翻成「动作 + 哪个文件夹里的哪个文件」，**四处共用这一份译法**
 * （各写一套必然打架 —— 与 toolBrief/toolRoundSummary「状态只算一处」同一条纪律）。
 *
 * 设计边界（确认条是安全闸门，翻译是导读不是替代）：
 * · 原始参数一律保留、可展开 —— 人话读错/漏译时，真参数永远在下一行兜底；
 * · 路径不猜：只有**确实落在**工作目录/文档目录里才说「工作目录里的 X」，
 *   否则原样给全路径（说错位置比不说更糟）；相对路径按「工作目录里的」讲（工具真源
 *   tools.js 就是这么解析的），文档目录的绝对路径单独点名；
 * · 命令（run_command）不逐字翻译 —— 那等于替模型解释一段任意脚本，翻不准。
 *   只说清「要在这台电脑上执行一条命令」+ 在哪个文件夹里跑 + 命令原文照给；
 * · 纯函数、零依赖：不碰 DOM/state，node 直调可测（test/test-tool-human.js）。
 *   工作目录/文档目录由调用方经 describe(tc, { workspace, docDir }) 喂进来
 *   （第二根批次 36 曾是 materialsDir「资料目录」，2026-12 取消并入 docDir）。
 *
 * 接缝：UMD（同 ToolConfirm 先例）。index.html 里在 tool-confirm.js **之前**加载；
 * tool-confirm.js 经 configure({ human }) 喂引用（vm 沙箱里 window 桩到不了模块闭包，
 * 陷阱 95 同款）；app.js 直接用全局 ToolHuman。没喂/加载失败 → 调用方回落旧显示，
 * 不许因为翻译层缺席把确认条整条干掉（与 sensitiveReadOf 同一条回落方向）。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.ToolHuman = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 动作词（卡片头/进度条的「种类」也用它 —— 与逐条描述同一张嘴）
  const ACTION = {
    read_file: '读文件',
    list_dir: '看文件夹',
    search_text: '搜内容',
    write_file: '写文件',
    edit_file: '改文件',
    run_command: '执行命令',
    check_syntax: '验语法',
    run_tests: '跑测试',
    run_script: '跑脚本',
    git: 'Git',
  };

  function actionOf(name) {
    return ACTION[name] || String(name || '未知操作');
  }

  // 参数解析：wire 上是 JSON 字符串；解析不了返回 null（调用方回落原文，不硬翻）
  function parseArgs(raw) {
    if (raw == null) return {};
    if (typeof raw === 'object') return raw;
    try {
      const o = JSON.parse(raw);
      return o && typeof o === 'object' ? o : null;
    } catch { return null; }
  }

  function norm(p) {
    return String(p == null ? '' : p).trim().replace(/\\/g, '/').replace(/\/+$/, '');
  }
  function baseName(p) {
    const s = norm(p);
    const i = s.lastIndexOf('/');
    return i >= 0 ? s.slice(i + 1) : s;
  }
  function isAbs(p) {
    return /^[A-Za-z]:\//.test(p) || p.startsWith('/');
  }
  // Windows 路径不分大小写；只用于「在不在某个根里」的比较，不用于显示
  function underRoot(p, root) {
    const a = norm(p).toLowerCase();
    const b = norm(root).toLowerCase();
    return !!a && !!b && (a === b || a.startsWith(b + '/'));
  }

  /* 路径 → 人话位置。返回 { place, name }：
     place = 「工作目录里的」「文档目录里的」或 ''（外面/算不出 → 显示全路径）；
     name  = 文件名/文件夹名（外面时是全路径本身）。
     opts: { workspace, docDir }（调用方从设置喂；缺了就全路径，不猜）。 */
  function pathHuman(rawPath, opts) {
    const o = opts || {};
    const p = norm(rawPath);
    if (!p || p === '.') return { place: '工作目录', name: '（根目录本身）', full: p };
    if (!isAbs(p)) {
      // 相对路径：工具按工作目录解析（文档目录是第二根，但相对路径默认落工作目录）
      return { place: '工作目录里的', name: p, full: p };
    }
    if (underRoot(p, o.workspace)) {
      const rel = norm(p).slice(norm(o.workspace).length).replace(/^\//, '');
      return { place: '工作目录里的', name: rel || baseName(p), full: p };
    }
    if (underRoot(p, o.docDir)) {
      const rel = norm(p).slice(norm(o.docDir).length).replace(/^\//, '');
      return { place: '文档目录里的', name: rel || baseName(p), full: p };
    }
    return { place: '', name: p, full: p };
  }

  function loc(rawPath, opts) {
    const h = pathHuman(rawPath, opts);
    return h.place ? h.place + '「' + h.name + '」' : '「' + h.full + '」';
  }

  function clip(s, n) {
    s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  }

  /* 一句话描述（确认条主行 / 进度条 / 调用行共用）。
     返回 { action, text }：action 是动作词，text 是整句人话。
     参数解析失败 → text 回落「动作 + 原始参数截断」，不硬翻。 */
  function describe(tc, opts) {
    const name = tc && tc.function ? tc.function.name : (tc && tc.name) || '';
    const action = actionOf(name);
    const args = parseArgs(tc && tc.function ? tc.function.arguments : (tc && tc.arguments));
    if (!args) {
      const raw = tc && tc.function ? tc.function.arguments : '';
      return { action, text: action + '（参数没读懂，原文：' + clip(raw, 60) + '）' };
    }
    const o = opts || {};
    let text;
    switch (name) {
      case 'read_file':
        text = '读取' + loc(args.path, o);
        if (args.start_line) text += '（从第 ' + args.start_line + ' 行起';
        if (args.start_line && args.max_lines) text += '，最多 ' + args.max_lines + ' 行';
        if (args.start_line) text += '）';
        else if (args.max_lines) text += '（最多 ' + args.max_lines + ' 行）';
        break;
      case 'list_dir':
        text = '查看' + loc(args.path, o) + '里有哪些文件';
        break;
      case 'search_text':
        text = '在' + loc(args.path, o) + '里查找文字「' + clip(args.pattern, 40) + '」';
        break;
      case 'write_file': {
        const n = String(args.content == null ? '' : args.content).length;
        text = '写入' + loc(args.path, o) + '（约 ' + n + ' 字；同名文件会被整个覆盖）';
        break;
      }
      case 'edit_file':
        text = '修改' + loc(args.path, o) + '：把「' + clip(args.old_string, 30) + '」换成「' + clip(args.new_string, 30) + '」';
        break;
      case 'run_command': {
        const where = o.workspace ? '在工作目录「' + baseName(o.workspace) + '」里' : '（没设工作目录，点允许也会被拒绝执行）';
        text = where + '执行命令：' + clip(args.cmd, 80);
        break;
      }
      case 'check_syntax': {
        // 批量工具：说清「几个、哪几个」，别只说一个（漏报数量 = 用户以为只查了一个）
        const fs2 = Array.isArray(args.files) ? args.files : (typeof args.files === 'string' ? [args.files] : []);
        if (!fs2.length) { text = '检查 JS 文件语法（没给文件列表）'; break; }
        const names = fs2.slice(0, 3).map((f) => loc(f, o)).join('、');
        text = '检查语法（只解析不运行）：' + names + (fs2.length > 3 ? ' 等 ' + fs2.length + ' 个文件' : '');
        break;
      }
      case 'run_tests': {
        text = args.e2e === true ? '跑 e2e 全链路测试（e2e-run.ps1，耗时数分钟）' : '跑本仓单元测试（tools/run-tests.js）';
        if (args.filter) text += '，只跑名字含「' + clip(args.filter, 30) + '」的入口';
        break;
      }
      case 'run_script': {
        // 脚本不逐字翻译（同 run_command 取向）：说清「跑一段什么语言的脚本」+ 原文照给。
        // 批准记忆命中时确认条另有徽标说明，这里只负责导读。
        const lang = String(args.lang || '').trim().toLowerCase() || '未知语言';
        const where = o.workspace ? '在工作目录「' + baseName(o.workspace) + '」里' : '（没设工作目录，点允许也会被拒绝执行）';
        const n = String(args.code == null ? '' : args.code).length;
        text = where + '跑一段 ' + lang + ' 脚本（约 ' + n + ' 字，原文可展开核对）';
        if (Array.isArray(args.args) && args.args.length) text += '，参数：' + clip(args.args.join(' '), 40);
        break;
      }
      case 'git': {
        // 按 op 说人话：用户要判断的是「查一下」还是「真提交」——两者风险完全不同。
        // 不认识的 op 不装懂：原样给（执行侧白名单会拒，这里只负责导读）。
        const op = String(args.op || '').trim().toLowerCase();
        const where = o.workspace ? '工作目录「' + baseName(o.workspace) + '」' : '（没设工作目录）';
        const paths = Array.isArray(args.paths) ? args.paths : (typeof args.paths === 'string' && args.paths ? [args.paths] : []);
        const which = paths.length
          ? '：' + paths.slice(0, 3).map((p) => loc(p, o)).join('、') + (paths.length > 3 ? ' 等 ' + paths.length + ' 个' : '')
          : '';
        switch (op) {
          case 'status': text = '查看' + where + '的 git 改动状态（只读，不改任何东西）'; break;
          case 'diff': text = '查看' + where + (args.staged === true ? '已暂存' : '未暂存') + '的改动内容（只读）' + which; break;
          case 'log': text = '查看' + where + '最近 ' + (args.n || 10) + ' 条提交记录（只读）'; break;
          case 'show': text = '查看' + where + '提交「' + clip(args.ref || 'HEAD', 30) + '」的内容（只读）'; break;
          case 'add': text = '把改动放进 git 暂存区（还没提交' + (paths.length ? '' : '；只收已跟踪文件的改动，不含新文件') + '）' + which; break;
          case 'commit': text = '提交代码到本地 git 仓库（不会发到网上）：「' + clip(args.message, 60) + '」'; break;
          default: text = 'Git 操作「' + clip(args.op, 20) + '」（不认识的操作，执行侧会拒绝）';
        }
        break;
      }
      default:
        // 不认识的工具：不装懂，动作词原样 + 参数键值截断（与旧 toolBrief 同形）
        text = action + '：' + clip(Object.entries(args).map(([k, v]) => k + '=' + (typeof v === 'string' ? v : JSON.stringify(v))).join(' '), 70);
    }
    return { action, text };
  }

  // 卡片头/进度条的「种类」短语：读文件 ×2 · 执行命令（译名与逐条描述同源）
  function kindLabel(name, count) {
    const a = actionOf(name);
    return count > 1 ? a + ' ×' + count : a;
  }

  return { ACTION, actionOf, describe, pathHuman, kindLabel, parseArgs };
});
