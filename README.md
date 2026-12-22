# Sancho

**中文** | [English](README.en.md)

> 踏实可靠的本地 AI 桌面侍从 —— 名字取自《堂吉诃德》里的 Sancho Panza。

Windows 桌面 AI 客户端（Electron）。**自带 API Key（BYOK）、数据只存本机、每一步出网都有账可查。**
支持 **OpenAI 兼容 / Anthropic / Gemini** 三种协议——百炼、DeepSeek、Moonshot、Ollama、Claude、Gemini 等都能接。

![Sancho 主界面：一句话让模型写代码、验语法、运行验证](assets/screenshots/chat.png)

*一句话完成「写文件 → 验语法 → 运行验证」：工具轮摘要、运行输出与要点说明一屏尽览。*

## 特性

- 💬 **对话**：流式输出、思考过程展示、Markdown / 代码高亮、多会话历史与会话内检索、断点「继续生成」、随时停止并保留已生成内容
- ⚡ **多会话并行**：每个会话可以各自跑一条流，切走不打断、切回接着看；工具确认按会话隔离，互不排队
- 🖼 **图片**：贴图 / 拖拽 / 附件识别（png / jpg / webp / gif，单张 ≤8MB，需模型支持视觉），大图查看、图文整条复制
- 🛠 **本地工具**：模型可以读文件、搜内容、写文件、跑命令——写类操作**每次弹确认条**，文件操作被锁在设置的「工作目录」内（路径前缀 + realpath 双层校验，软链也拦）
- 🔒 **隐私工程**：
  - API Key 经系统钥匙串加密落盘（Windows DPAPI，绑定当前用户）
  - **出网台账**：每次网络请求记账（只记形状不记正文），随时可查
  - **凭证掩码**：工具输出 / 会话正文里的疑似密钥自动打码，不落盘、不出网
  - 临时会话不留痕；敏感路径硬拒；本地数据总览与一键清理
- 📊 **用量看板**：按天 / 按会话统计 tokens 与估算花费，价目表可编辑、可同步官方价
- 🎨 深 / 浅主题、问候语池、中文输入法友好的 Enter 发送（Shift+Enter 换行）

### 写类操作，每次都要你点头

![确认条：写文件前展示完整内容与目标路径，批准后才执行](assets/screenshots/confirm.png)

*模型想写文件？先过确认条：目标路径、完整内容摊开给你看，批准才动手，拒绝就作罢。*

### 深浅主题

| 浅色 | 深色 |
|---|---|
| ![浅色主题欢迎页](assets/screenshots/main-light.png) | ![深色主题欢迎页](assets/screenshots/main-dark.png) |

## 安装

从 [Releases](https://github.com/ecqse/sancho/releases) 下载：

- **便携版** `Sancho-x.y.z-portable.exe`：免安装单文件，双击即用
- **安装包** `Sancho-x.y.z-setup.exe`：可选安装目录、当前用户安装、带卸载器

> ⚠ **首次运行会弹 SmartScreen**（「Windows 已保护你的电脑」）：本项目未购买代码签名证书，两种安装包都会遇到。
> 点「更多信息 → 仍要运行」即可。介意的话可以从源码自己构建。

## 快速上手

1. 启动后点左下 **⚙ 设置**，填三样：

   | 字段 | 说明 | 示例 |
   |---|---|---|
   | Base URL | 服务地址，多数以 `/v1` 结尾 | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
   | API Key | 服务商密钥 | `sk-...` |
   | 模型 | 模型 ID，可点「获取列表」拉取选择 | `qwen3-max` |

   ![设置面板：三种协议任选，密钥由系统加密后只存本机](assets/screenshots/settings.png)

   *接口配置：OpenAI 兼容 / Anthropic / Gemini 三种协议任选，密钥由系统加密后保存在本机。*

2. 想让模型动本地文件，再设一个**工作目录**（工具的安全边界）。
3. 回到聊天区直接开聊。Enter 发送、Shift+Enter 换行；生成中「发送」变「停止」。

## 从源码运行

需要 Node.js 18+（Windows）：

```powershell
git clone https://github.com/ecqse/sancho.git
cd sancho
npm install
npm start
```

```powershell
npm test          # 全量单测（纯 node + electron 入口，一键）
npm run e2e       # 端到端（自动清 profile、起 mock server、写报告）
npm run dist      # 打包便携版 + NSIS 安装包 → dist\
```

> **打包踩坑备忘（本机代理/自签证书环境）**：`npm run dist` 下载 Electron 二进制时若报
> `unable to verify the first certificate`，按报错原文的指路让 Node 认系统根证书——
> **必须直接上 node 命令行**（npm 的 .cmd shim 和 NODE_OPTIONS 环境变量都传不进去）：
>
> ```powershell
> node --use-system-ca node_modules\electron-builder\cli.js --win portable
> ```
>
> 若中途被超时/中断掐掉，`dist\win-unpacked` 已完整产出时可只补最后的打包壳（几秒完成）：
> 同一条命令追加 `--prepackaged dist\win-unpacked`。打完用 `node tools/dist-check.js`
> 核对包内 src/ 与工作区逐字节一致（DIST-OK）才算交付。

## 上传前审核（维护者）

往这个仓库推任何东西之前，先跑一遍私人文件审核 —— 判据给退出码，不靠「记得看一眼」：

```powershell
node tools/upload-audit.js            # push 前：审这次会随 push 出去的全部跟踪文件
node tools/upload-audit.js --release  # 发版前：审 dist\ 里本版的产物 + 发布说明正文
```

- **红 = 拦**：被 `.gitignore` 判为「不该进仓库」却仍被跟踪的文件（`git add -f` / 改名绕过）、
  非夹具文件里的凭证形状、你的本机真实用户名、名字像私人文档的文件、手机号。
- 还有一道**历史面**：这次 push 要带走的那段提交里出现过、现在已经不在树上的路径，同样过上面两道
  判据 —— 也就是说「误提交了，删掉再提交」**不算处理完**（那笔提交照样出门，得改写那段历史）。
- **黄 = 要过目**：`test/` 夹具区里的哨兵串、`X:\Users\<段>` 里的占位符段、非保留域名邮箱、
  **不可内容扫描的二进制产物**。
- 本机把 push 这道闸接成了 git 钩子：`git config core.hooksPath .githooks`（新克隆做一次即可）。
- 不维护例外表：文件面一律问 git（`.gitignore` 是唯一政策来源），凭证形状一律用产品里那份
  `src/main/secrets.js` 的模式表。
- 判据**看不见什么**也写在工具的头注释里：二进制不可内容扫描 —— 截图若印着真实会话标题或本机路径，
  只能靠「截图前清场」，审核器给不了这个保证。
- 逃生口是 `git push --no-verify`；用了请说清绕过了什么。

## 数据与隐私

- 会话与设置存在 `%APPDATA%\sancho\`（开发版与打包版共用同一个库）
- **没有服务端、没有账号、没有遥测**：对话直连你配置的模型服务商，其余数据不出本机
- 图片按内容哈希外置存储（同图去重），不塞进会话库
- 密钥用系统安全存储加密；系统不支持时会明确提示，绝不静默明文

## 许可证

**源码可见 + 商用限制**（Sancho Source-Available License v1.0，全文见 [LICENSE](LICENSE)）：

- ✅ **个人使用免费**：使用、学习、修改源码，非商业分享（保留许可证、标注修改）都可以
- ❌ **企业 / 商用需授权**：组织内部部署、集成进对外产品或服务、基于它收费——须先取得商业授权（洽谈走仓库 Issues）
- ⚠ 这不是 OSI 定义的「开源」许可证（含商用限制条款）

## 关于本项目的开发方式

本项目代码全部由 AI 编写；项目所有者只负责提需求、定方向、决定改什么和加强什么。

## 已知限制

- 仅 Windows（macOS / Linux 暂无计划）
- 同一时刻只允许一个生成中的请求
- 无代码签名（SmartScreen 提示见上）
