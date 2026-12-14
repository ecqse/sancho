# Sancho

> 踏实可靠的本地 AI 桌面侍从 —— 名字取自《堂吉诃德》里的 Sancho Panza。

Windows 桌面 AI 客户端（Electron）。**自带 API Key（BYOK）、数据只存本机、每一步出网都有账可查。**
支持 **OpenAI 兼容 / Anthropic / Gemini** 三种协议——百炼、DeepSeek、Moonshot、Ollama、Claude、Gemini 等都能接。

## 特性

- 💬 **对话**：流式输出、思考过程展示、Markdown / 代码高亮、多会话历史与会话内检索、断点「继续生成」、随时停止并保留已生成内容
- 🖼 **图片**：贴图 / 拖拽 / 附件识别（png / jpg / webp / gif，单张 ≤8MB，需模型支持视觉），大图查看、图文整条复制
- 🛠 **本地工具**：模型可以读文件、搜内容、写文件、跑命令——写类操作**每次弹确认条**，文件操作被锁在设置的「工作目录」内（路径前缀 + realpath 双层校验，软链也拦）
- 🔒 **隐私工程**：
  - API Key 经系统钥匙串加密落盘（Windows DPAPI，绑定当前用户）
  - **出网台账**：每次网络请求记账（只记形状不记正文），随时可查
  - **凭证掩码**：工具输出 / 会话正文里的疑似密钥自动打码，不落盘、不出网
  - 临时会话不留痕；敏感路径硬拒；本地数据总览与一键清理
- 📊 **用量看板**：按天 / 按会话统计 tokens 与估算花费，价目表可编辑、可同步官方价
- 🎨 深 / 浅主题、问候语池、中文输入法友好的 Enter 发送（Shift+Enter 换行）

## 安装

从 [Releases](../../releases) 下载（若暂无 Release，按下方「从源码运行」）：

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

## 数据与隐私

- 会话与设置存在 `%APPDATA%\sancho\`（老版本目录 `%APPDATA%\mini-chat\` 首次启动自动迁移，老目录保留作备份）
- **没有服务端、没有账号、没有遥测**：对话直连你配置的模型服务商，其余数据不出本机
- 图片按内容哈希外置存储（同图去重），不塞进会话库
- 密钥用系统安全存储加密；系统不支持时会明确提示，绝不静默明文

## 许可证

**源码可见 + 商用限制**（Sancho Source-Available License v1.0，全文见 [LICENSE](LICENSE)）：

- ✅ **个人使用免费**：使用、学习、修改源码，非商业分享（保留许可证、标注修改）都可以
- ❌ **企业 / 商用需授权**：组织内部部署、集成进对外产品或服务、基于它收费——须先取得商业授权（洽谈走仓库 Issues）
- ⚠ 这不是 OSI 定义的「开源」许可证（含商用限制条款）

## 关于本项目的开发方式

本项目的代码主要由 AI 编程代理（agent）编写，由项目所有者主导架构设计、功能取舍与隐私纪律，并对每一批改动做测试验收（全量单测 + 端到端链路 + 文档锚点体检）后才合入。透明起见特此说明——你在「数据与隐私」一节看到的每条承诺，都有对应的测试钉着，而不是只写在文档里。

## 已知限制

- 仅 Windows（macOS / Linux 暂无计划）
- 同一时刻只允许一个生成中的请求
- 无代码签名（SmartScreen 提示见上）
