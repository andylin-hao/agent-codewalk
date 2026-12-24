<p align="center">
  <img src="extension/media/icon.png" width="112" alt="Agent CodeWalk 图标">
</p>

<h1 align="center">Agent CodeWalk</h1>

<p align="center">
  把 Agent 的改动，变成可以在编辑器里逐步阅读的代码讲解。
</p>

<p align="center">
  <a href="README.md">English</a> ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=agent-codewalk.agent-codewalk"><img alt="Visual Studio Marketplace" src="https://img.shields.io/badge/VS%20Marketplace-Install-0098FF?style=flat-square"></a>
  <a href="https://open-vsx.org/extension/agent-codewalk/agent-codewalk"><img alt="Open VSX 版本" src="https://img.shields.io/open-vsx/v/agent-codewalk/agent-codewalk?style=flat-square&label=Open%20VSX"></a>
  <a href="https://github.com/andylin-hao/agent-codewalk/releases/latest"><img alt="最新 GitHub Release" src="https://img.shields.io/github/v/release/andylin-hao/agent-codewalk?style=flat-square"></a>
  <a href="https://github.com/andylin-hao/agent-codewalk/actions/workflows/ci.yml"><img alt="构建状态" src="https://img.shields.io/github/actions/workflow/status/andylin-hao/agent-codewalk/ci.yml?branch=main&style=flat-square&label=build"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-5c6ac4?style=flat-square"></a>
</p>

![Agent CodeWalk 界面预览](extension/media/hero.png)

AI 编程 Agent 往往很快就能完成任务，但交付结果通常只有一段摘要。改了哪些文件、关键逻辑在哪里、调用关系怎么走，还是要靠你自己翻代码。

Agent CodeWalk 把讲解带回代码现场。任务完成后，它会在 VS Code 或 Cursor 中依次打开相关文件，高亮对应代码，并说明这段代码做了什么、为什么这样改、接下来该看哪里。你看到的不再是一串零散的文件名，而是一条可以跟着走的阅读路径。

它不需要额外配置模型，也不需要 API Key。讲解由你已经在使用的 Codex、Claude Code、OpenCode 或 Antigravity 生成；扩展和本地 MCP 配套程序负责记录改动、校验覆盖范围，并在编辑器中展示结果。

## 它适合解决什么问题

- **刚让 Agent 完成了一项改动，想快速验收。** 直接按步骤查看关键实现、测试和调用方，不必在聊天记录与文件列表之间来回切换。
- **接手陌生代码，想先理清主线。** 让 Agent 围绕一个问题生成代码走读，例如“请求从入口到数据库经历了什么”。
- **审查重构或修复是否完整。** 讲解改动时，CodeWalk 会检查本轮每一处文本差异；如果还有改动没有讲到，就无法直接发布。
- **想知道某段说明到底对应哪几行代码。** 每一步都指向具体文件和行号；点击后会打开源文件并高亮对应代码块。
- **不希望为代码讲解再接入一套云服务。** 会话、基线和讲解都保存在本机，没有遥测，也不会调用额外的模型接口。

一份代码走读（walkthrough）既可以按依赖关系展示，也可以按文件浏览。代码在任务结束后发生移动时，扩展会尝试重新定位；无法确认唯一位置就会明确标记为过期，不会随意高亮一段可能无关的代码。

## 安装扩展

建议优先从扩展市场安装，后续更新会更省心。

### VS Code 与 Cursor

在扩展面板中搜索 **Agent CodeWalk**，或打开 [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=agent-codewalk.agent-codewalk)。也可以在终端执行：

```bash
code --install-extension agent-codewalk.agent-codewalk
```

Cursor 用户可以直接从扩展面板安装，也可以使用命令行：

```bash
cursor --install-extension agent-codewalk.agent-codewalk
```

### VSCodium 与 Open VSX

使用 Open VSX 的编辑器可以从 [Open VSX Registry](https://open-vsx.org/extension/agent-codewalk/agent-codewalk) 安装，或运行：

```bash
codium --install-extension agent-codewalk.agent-codewalk
```

### 从 GitHub 下载 VSIX

[GitHub Releases](https://github.com/andylin-hao/agent-codewalk/releases) 会为每个正式版本提供不同平台的 VSIX，并附带 `SHA256SUMS` 校验文件。请选择扩展实际运行环境对应的安装包；使用 Remote SSH 时，通常应选择远端主机的平台。

| 运行环境 | VSIX 文件 |
| --- | --- |
| Linux x64（包括大多数 Remote SSH 主机） | `agent-codewalk-linux-x64.vsix` |
| Windows x64 | `agent-codewalk-win32-x64.vsix` |
| macOS Intel | `agent-codewalk-darwin-x64.vsix` |
| macOS Apple 芯片 | `agent-codewalk-darwin-arm64.vsix` |

下载后，在命令面板中运行 **Extensions: Install from VSIX...**，也可以通过终端安装：

```bash
code --install-extension ./agent-codewalk-linux-x64.vsix
```

VSIX 适合离线安装或固定版本，但不会走扩展市场的常规自动更新。日常使用仍建议通过 Marketplace 或 Open VSX 安装。

## 第一次使用：接入你的 Agent

编辑器扩展负责展示走读内容。要让 Codex、Claude Code、OpenCode 或 Antigravity 在任务结束后自动发布讲解，还需要完成一次本地接入：

1. 首次启动扩展时，直接点击欢迎提示中的 **立即配置**，或点击 Agent CodeWalk 侧边栏顶部的 **第 1 步 · 首次配置** 引导卡片，也可在命令面板运行 **Agent CodeWalk: Setup Agent Integrations**。（如果还没配置就直接点击了**讲解当前分支**等按钮，扩展也会弹出引导提示，支持**立即配置并继续**。）
2. 先查看确认窗口。这里会列出配套程序的安装位置，以及准备修改的配置、skill 和 hook 文件。
3. 确认无误后选择 **安装配置**（英文界面为 **Install**）。安装器会先创建备份；如果中途失败，会回滚本次未完成的配置。
4. 重启已经打开的 Agent 会话，让新配置生效。
5. 运行 **Agent CodeWalk: Diagnose Installation**，确认各个 Agent 实际加载了正确的 MCP 服务。

安装器只会处理当前检测到的 Agent。完成首次配置后，后续扩展升级启动时会自动同步更新已接管的配套程序、owned skill 与 MCP/hook 路径（不会擅自修改未接管配置或后来新装的 Agent；新装其他 Agent 时再手动运行一次 Setup 即可），且从 `0.10.4` 起运行中的 companion 会自动热转发到新版二进制，已打开的 CLI 会话无需重启即可生效。具体的写入范围和恢复方式见[故障排查](docs/troubleshooting.md)。

## 平时怎么用

无需专门为 CodeWalk 编写提示词，像往常一样把任务交给 Agent 即可。

### 按需一键讲解当前 Git 分支

点击侧边栏或源代码管理栏中的 **讲解当前分支**（或运行 **Agent CodeWalk: 讲解分支 Diff（选择基线）...** 自选对比基线与视角）。按钮上方的 **Agent** 下拉框会直接显示当前会调用的本机 CLI，可随时在本机已安装的 Claude Code、Codex、OpenCode 与 Antigravity 之间一键切换。扩展会以只读模式基于 `merge-base(baseRef, HEAD)` 生成**纯核心脉络**分支讲解：

- 打开后先进入 **总体设计** 导读页：清晰呈现要解决的问题、总体设计思路、关键 Review 关注点以及可点击跳转的本地架构脉络图。
- 按真实调用链（入口/调用方先于被调函数）串联主线，每个步骤附带顶部承接桥接条、按需呈现的内嵌结构图（流水线 `pipeline`、分支决策 `branches`、结构布局 `layout`、交互时序 `sequence`，只在比文字更清晰时出现）、角色标签、卡片内行内 Diff 预览以及完整的修改前对比。
- 自动跳过样板与次要改动，并将未展开的变更文件归入折叠清单，随时可点击查看。
- 在总体设计页、每个步骤卡片、CodeLens（**追问**）或编辑器右键选区（**在 Agent CodeWalk 中追问选中代码**）都可直接发起只读追问，回答中的 `path:line` 支持点击跳转并自动保存在本地。
- **单独讲解新提交或增量合并更新**：当分支或已讲解的代码库有了新的 commit（也兼容 `amend` / `rebase`）时，侧边栏提示条同时提供 **只讲新提交**（仅围绕新提交生成一份独立讲解，不混入旧历史）和 **合并更新**（增量演进为 `v2`/`v3` 修订版、零 token 修正行号漂移并自动迁移已有 Q&A 与置顶笔记）。你也可以随时点击顶部 **讲提交…** 或运行 **Agent CodeWalk: 单独讲解新提交...**，快速挑选最近 1 个、最近 N 个或任意起始提交范围单独讲解。

### 看懂刚完成的改动

默认 `agentCodeWalk.trigger` 为 `manual`（按需），日常对话不会注入提示词、不浪费 token。当你主动要求讲解，或在设置中将 `agentCodeWalk.trigger` 切换为 `auto` 时，Agent 才会在修改前记录任务基线并在验证完成后发布完整改动走读。

```text
给文件上传增加失败重试，并补齐超时场景的测试。
重构鉴权中间件，把请求处理流程理顺。
修复这个问题，同时更新 CLI 帮助和用户文档。
```

第一次改动文件前，Agent 会记录本轮任务的基线；完成实现和验证后，再发布覆盖全部文本改动的代码走读。步骤中也可以包含没有变化但理解本次修改所必需的代码，例如接口定义、调用方或共享约束。这类内容会使用中性的上下文样式，不会被误认为本轮改动。

### 走读已有代码（整体流程 / 指定模块）

无需制造代码改动，也无需在 Git 仓库中：直接在侧边栏顶部的主题输入框里描述你想看的**整体代码库流程、某个功能、组件或模块**（或直接点击 **整体架构与流程**、**核心模块关系** 快捷预设，也可运行命令 **Agent CodeWalk: 讲解代码库或指定模块...**），扩展就会用所选本机 Agent CLI 以只读模式生成与分支讲解一致的**架构与流转图 + 核心章节 + 逐块代码高亮 + 随时对话追问**。也可以直接在 Agent 对话中提问：

```text
带我看一遍代码走读从发布到显示在侧边栏的完整流程。
解释安装器如何判断哪些配置可以安全删除。
检查过期定位点的处理逻辑，重点说明定位失败时如何避免跳错代码。
```

这种请求会生成只读走读，只引用当前代码，不记录修改基线，也不会为了讲解而改动文件。一般性的咨询如果没有对应代码，Agent 会直接在对话里回答，不会生成多余的走读。

## 在编辑器里阅读

Agent 发布完成后，可以直接点击通知，也可以运行 **Agent CodeWalk: Open Latest Walkthrough**。这两种方式都会自动展开面板，不需要先找到图标。

Agent CodeWalk 在两侧都提供入口，两者共用同一份会话，因此显示的步骤始终一致：

- 左侧**活动栏**，与其他扩展放在一起。
- 右侧**辅助侧边栏**，与产出讲解的 Agent 放在一起，通常在这里阅读最顺手。

### 打开右侧辅助侧边栏

**VS Code 默认隐藏这个侧边栏**，而隐藏时连切换条都不存在，也就没有放图标的位置——这正是最常见的“找不到图标”的原因。以下任意一种方式都能打开：

- `Ctrl+Alt+B`，macOS 为 `Cmd+Alt+B`。
- **View → Appearance → Secondary Side Bar**。
- 在命令面板中运行 **View: Toggle Secondary Side Bar Visibility**。

打开之后，顶部切换条里就会出现 Agent CodeWalk 图标。VS Code 会记住布局调整，如果容器被拖到了别处，运行 **View: Reset View Locations** 即可恢复默认。

| 操作 | 快捷键 | 命令 |
| --- | --- | --- |
| 下一步 | `Alt+]` | **Agent CodeWalk: Next Step** |
| 上一步 | `Alt+[` | **Agent CodeWalk: Previous Step** |
| 切换流程图与文件视图 | `Alt+\` | **Agent CodeWalk: Switch Between Graph and File Views** |
| 跳转到任意步骤 | `Ctrl+Alt+W`（macOS 为 `Cmd+Alt+W`） | **Agent CodeWalk: Jump to Step** |
| 对比修改前后的代码 | — | **Agent CodeWalk: Compare Current Step With Before** |

流程图适合沿着依赖关系理解一条执行路径：先看入口，再逐步展开细节。文件视图则更适合逐个检查本轮涉及的文件。无论从侧边栏、CodeLens、状态栏还是搜索结果进入，都会定位到同一个代码步骤。

界面会跟随编辑器语言，目前支持英文和简体中文。

## 数据保存与隐私

Agent CodeWalk 采用本地优先（local-first）设计：

- 不收集遥测数据，不主动发起网络请求，也不调用模型 API。
- Rust 配套程序只通过标准输入输出与 Agent 通信，不监听网络端口。
- 会话保存在本机，记录文件路径、说明、行号、代码哈希，以及每一步最多 4,000 个字符的旧文本用于前后对比；不会复制整份源文件。
- 工作区之外的路径、绝对路径和通过符号链接越界的路径会在发布时被拒绝。
- 只有编辑器通过 Marketplace、Open VSX 或 GitHub 安装和更新扩展时，才会访问相应的分发服务。

完整的信任边界、数据流和漏洞报告方式见[架构说明](docs/architecture.md)与[安全策略](SECURITY.md)。

## 兼容性与限制

- 需要桌面版 VS Code 1.106 或更高版本，以支持右侧辅助侧边栏的视图容器。Cursor、VSCodium、Remote SSH 和 WSL 需要提供兼容的桌面扩展宿主。
- 浏览器版编辑器无法启动本地配套程序。
- 二进制文件、Git 子模块、生成文件、非 UTF-8 文件和超过 1 MiB 的文件不会生成代码步骤，但会列在排除项中。
- 整个文件被删除后，已经没有当前代码可供高亮；说明会保留，并明确显示目标不可用。
- 非 Git 工作区也能使用，但改动范围只能尽力推断，界面会提示结果可能不完整。
- Agent 接入目前使用用户级配置，暂不提供项目级安装。

遇到安装、发现、会话过期或代码定位问题，请查看[故障排查](docs/troubleshooting.md)。

## 可选设置

默认配置适合大多数用户。如需调整，可在编辑器设置中搜索 `Agent CodeWalk`。

### 什么时候生成讲解

`agentCodeWalk.trigger` 提供两种工作方式：

- **`manual`**（默认）——按需触发。日常 Agent 对话不注入讲解提示词、不消耗额外 token；需要看代码时从侧边栏点击 **讲解当前分支**，或在聊天中主动要求生成讲解。
- **`auto`**——Agent 在首次修改前记录 baseline，验证完成后自动发布讲解。

该设置会写入配套程序的数据目录——这是编辑器与由 Agent 启动的配套程序之间唯一的共享位置。提示与 stop hook 会立即生效；发送给 Agent 的说明每个会话只发送一次，因此正在运行的会话需要重启才会改变行为。

| 设置 | 默认值 | 作用 |
| --- | --- | --- |
| `agentCodeWalk.trigger` | `manual` | 默认按需触发且空闲零 hook 开销（`manual`），或每次改动后自动发布（`auto`） |
| `agentCodeWalk.preferredAgent` | `auto` | 一键分支讲解与追问优先使用的本机 Agent CLI（`auto`、`claude-code`、`codex`、`opencode`、`antigravity`） |
| `agentCodeWalk.reasoningEffort` | `default` | 思考深度（`default`、`low`、`medium`、`high`、`xhigh`、`max`），支持 Antigravity、Claude Code、Codex，也可在侧边栏顶部随时切换 |
| `agentCodeWalk.timeoutSeconds` | `0` | 本机 CLI 无输出超时秒数（`0` 表示不限时，深度思考不会超时；可随时点取消） |
| `agentCodeWalk.language` | `auto` | 侧边栏界面与分支讲解/追问使用的语言（`auto` 跟随编辑器、`zh-CN` 简体中文、`en` 英文），也可在侧边栏右上角随时切换 |
| `agentCodeWalk.branchWalkthroughStyle` | `core` | 分支讲解默认视角：`core`（核心脉络）、`review`（深度 Review）或 `onboarding`（新人导读） |
| `agentCodeWalk.proxy` | `""` | 可选代理地址（如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:7891`），拉起本机 Agent CLI 时自动注入 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`；留空时继承进程环境变量，未设置时自动兜底读取编辑器的 `http.proxy` / `http.noProxy` |
| `agentCodeWalk.cliEnv` | `{}` | 拉起本机 Agent CLI 时额外注入的环境变量映射（如 `HTTPS_PROXY`、`NO_PROXY`、`SSL_CERT_FILE`），优先级最高 |
| `agentCodeWalk.initialDepth` | `2` | 第一次打开时，流程图默认展开的层数 |
| `agentCodeWalk.notifyOnPublish` | `true` | 收到新的代码走读时是否显示通知 |
| `agentCodeWalk.refreshInterval` | `4000` | 文件监听不可用时的轮询间隔，单位为毫秒 |
| `agentCodeWalk.storagePath` | 当前平台的数据目录 | 自定义会话、本地追问记录与配套程序的保存位置 |
| `agentCodeWalk.companionPath` | 扩展内置二进制 | 开发或排查问题时，改用自行构建的配套程序 |

环境变量 `AGENT_CODEWALK_HOME` 可以覆盖数据目录，`AGENT_CODEWALK_WORKSPACE` 可以覆盖配套程序使用的工作区根目录。

## 开发与项目资料

- [贡献指南](CONTRIBUTING.md)：开发环境、测试要求与 pull request 流程
- [架构说明](docs/architecture.md)：组件关系、存储方式、信任边界与数据流
- [故障排查](docs/troubleshooting.md)：常见安装和使用问题
- [支持说明](SUPPORT.md)：提问方式和问题报告模板
- [安全策略](SECURITY.md)：支持版本与漏洞报告流程
- [发布指南](docs/publishing.md)：Marketplace、Open VSX 与 GitHub Releases
- [路线图](docs/roadmap.md)：1.0 之前的重点工作
- [更新日志](extension/CHANGELOG.md)：各版本面向用户的变化
- [Agent 协作规范](AGENTS.md)：Coding Agent 在本仓库中需要遵守的约定

项目使用 TypeScript 和 Rust 编写，并启用了严格的类型与静态检查。准备贡献代码前，请先阅读[贡献指南](CONTRIBUTING.md)，尤其是跨 TypeScript/Rust 协议变更与完整验证流程的要求。欢迎提交信息充分的缺陷报告和范围清晰的 pull request。

## 许可证

Agent CodeWalk 基于 [MIT License](LICENSE) 开源。
