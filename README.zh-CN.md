<p align="center">
  <img src="./assets/logo.svg" alt="Local Agent Subagents Logo" width="96" height="96" />
</p>

<h1 align="center">Antigravity Local Agent Subagents</h1>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  一款原生的 Google Antigravity 插件，将本机安装的 <strong>Claude Code CLI (<code>claude</code>)</strong>、<strong>OpenAI Codex CLI (<code>codex</code>)</strong> 和 <strong>DeepSeek Harness (<code>dsh</code>)</strong> 封装为 Antigravity 子代理（Subagents）与统一 MCP 编排工具。（由Gemini Helium辅助制作）
</p>

---

## 核心特性

- **统一 MCP 编排服务器（`local-agent-subagents_orchestrator`）**，基于 `@modelcontextprotocol/sdk` + `zod`：
  - `agent_health`：自动检测本地 `claude`、`codex`、`dsh` 的可执行路径、版本与后台运行状态。
  - `delegate_task`：向任一本地 Agent 派发任务，支持同步等待或后台异步执行（`background: true`）。
  - `delegate_parallel`：并发向 1–8 个本地 Agent 派发任务（适合多模型代码审查、交叉验证、独立子任务并行）。
  - `get_job_status` / `cancel_job`：查看后台任务实时输出尾部、长轮询等待完成，或终止完整子进程树。
  - `list_sessions`：持久化保存各 Agent 返回的 `sessionId` / `thread_id`，支持跨轮次续聊。
- **实时 Subagent 监控侧边栏面板（Sidecar UI）**（`sidecars/subagent_monitor`）：
  - 零外部依赖的右侧辅助面板，基于 SSE（Server-Sent Events）实时显示当前运行的 **Claude CLI**、**Codex CLI**、**DeepSeek Harness** 以及当前会话 **原生 Subagent** 数量。
  - 支持实时计时、展开查看 stdout/stderr 输出尾部、跨进程一键取消（**Cancel**）、历史记录清理，以及已持久化 `sessionId` 一键复制。
- **三个原生 Antigravity Subagent**（`agents/`）：
  - `claude-cli`（[agents/claude-cli.md](./agents/claude-cli.md)）
  - `codex-cli`（[agents/codex-cli.md](./agents/codex-cli.md)）
  - `deepseek-harness`（[agents/deepseek-harness.md](./agents/deepseek-harness.md)）
- **配套 Skill 与 Rule**：
  - 技能说明：[skills/delegate-local-agents/SKILL.md](./skills/delegate-local-agents/SKILL.md)
  - 轻量规则：[rules/AGENTS.md](./rules/AGENTS.md)
- **开箱即用的本地认证复用与自动发现**：
  - 直接复用你本机已登录的 CLI 凭据（`claude auth`、`codex login`、`~/.dsh/.credentials.yaml` / `DEEPSEEK_API_KEY`）。
  - 即使未加入系统 `PATH`，也会自动发现 DeepSeek Harness 桌面版内置的 `dsh` CLI 与内置 `codex.exe`，并在 `headless` 模式缺少环境变量时自动桥接 `~/.dsh/.credentials.yaml` 中的 `refs.DEEPSEEK_API_KEY`（仅内存注入，不落盘、不打印）。
- **跨平台与 Windows 深度加固**：
  - 自动解包 Windows `.cmd` shim（包括原生 `.exe`、Node `.js` 以及 `ELECTRON_RUN_AS_NODE=1` 类桌面端 shim），全程 `shell: false` 启动，彻底规避含空格路径和引号转义问题。
  - 统一通过 **stdin** 传输 Prompt，不受 Windows 8191 字符命令行长度限制。
  - 超时或取消时使用 `taskkill /pid <pid> /t /f`（macOS/Linux 使用进程组信号）清理完整子进程树。

---

## 架构概览

```text
Antigravity 主控代理
  ├── 原生 Subagents：claude-cli / codex-cli / deepseek-harness
  └── MCP Server (Stdio)：local-agent-subagents_orchestrator (server/index.mjs)
        ├── claude 适配器   -> claude -p --output-format json [--resume <id>]
        ├── codex 适配器    -> codex exec --json --sandbox <mode> -  (或 `exec resume`)
        └── deepseek 适配器 -> dsh --profile headless --json --approval-policy never -
```

### 统一权限分级映射

| `permission_mode` | Claude Code CLI | OpenAI Codex CLI | DeepSeek Harness (`dsh`) |
| :--- | :--- | :--- | :--- |
| `read_only` *（默认）* | `--permission-mode plan --permission-prompts none` | `--sandbox read-only` | `--permission-mode read-only --approval-policy never` |
| `workspace_write` | `--permission-mode acceptEdits --permission-prompts none` | `--sandbox workspace-write` | `--permission-mode workspace-write --approval-policy never` |
| `full_auto` | `--permission-mode bypassPermissions` | `--sandbox danger-full-access` | `--permission-mode danger-full-access --approval-policy never` |

---

## 环境要求

- **Node.js** `>= 18`
- 至少安装并登录以下任意一个本地 Agent CLI：

| 本地 Agent | 安装方式 | 登录 / 凭据方式 |
| :--- | :--- | :--- |
| **Claude Code CLI** | `npm install -g @anthropic-ai/claude-code` | `claude auth login` 或 `ANTHROPIC_API_KEY` |
| **OpenAI Codex CLI** | `npm install -g @openai/codex` | `codex login` 或 `OPENAI_API_KEY` |
| **DeepSeek Harness** | `npm install -g @deepseek-ai/dsh` 或安装 [DeepSeek Harness 桌面版](https://github.com/deepseek-ai/deepseek-harness) | `DEEPSEEK_API_KEY` 或在客户端 Models 页面保存（写入 `$DSH_HOME/.credentials.yaml`） |

> 提示：如果尚未全局安装 `dsh`，也可以在调用时传 `use_npx_fallback: true` 或设置环境变量 `DSH_USE_NPX_FALLBACK=1` 按需通过 `npx -y @deepseek-ai/dsh` 运行。

---

## 安装方法

### 方式一：一键安装脚本

**Windows（PowerShell）：**
```powershell
git clone https://github.com/ArcticQuartz/antigravity-local-agent-subagents.git
cd antigravity-local-agent-subagents
.\install.ps1
```

**macOS / Linux：**
```bash
git clone https://github.com/ArcticQuartz/antigravity-local-agent-subagents.git
cd antigravity-local-agent-subagents
bash ./install.sh
```

### 方式二：手动安装

1. 将本仓库复制到 Antigravity 全局插件目录：
   - Windows：`%USERPROFILE%\.gemini\config\plugins\local-agent-subagents\`
   - macOS / Linux：`~/.gemini/config/plugins/local-agent-subagents/`
2. 安装 MCP 服务器依赖：
   ```bash
   cd ~/.gemini/config/plugins/local-agent-subagents/server
   npm install --omit=dev
   ```
3. Antigravity 会自动发现并默认启用 `local-agent-subagents`（若桌面端插件列表缓存尚未刷出，刷新界面或重启桌面端即可）。

---

## 使用示例

安装完成后，直接在 Antigravity 对话中用自然语言调度即可：

- 「帮我检查本地 Claude、Codex 和 DeepSeek Harness 哪些可用」
- 「用本地 Claude CLI 和 Codex CLI 并行对当前仓库做一次只读代码审查，汇总共识与分歧」
- 「把 `src/parser.ts` 的单元测试交给 `codex-cli` 子代理在 `workspace_write` 模式下实现」
- 「让本地 DeepSeek Harness 分析这段算法并输出推理过程」

---

## 可选环境变量

| 环境变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `CLAUDE_CLI_PATH` | 手动指定 `claude` 可执行文件或 shim 路径 | 自动（`PATH`） |
| `CODEX_CLI_PATH` | 手动指定 `codex` 可执行文件或 shim 路径 | 自动（`PATH` / 内置目录） |
| `DSH_CLI_PATH` | 手动指定 `dsh` 可执行文件或 shim 路径 | 自动（`PATH` / 桌面客户端） |
| `DSH_PROFILE` | DeepSeek Harness 启动的 profile 名称 | `headless` |
| `DSH_PATCH_PATH` | 额外传给 `dsh --patch` 的 Cordis YAML patch 路径 | *（未设置）* |
| `DSH_USE_NPX_FALLBACK` | 设为 `1` 时本地无 `dsh` 自动回退到 `npx -y @deepseek-ai/dsh` | `0` |
| `LOCAL_SUBAGENTS_DEFAULT_TIMEOUT` | 单任务默认超时秒数（最大 `1800`） | `300` |
| `LOCAL_SUBAGENTS_STATE_DIR` | 会话记录 `sessions.json` 的存储目录 | `<plugin>/.state` |

---

## 开发与测试

```bash
cd server
npm install
npm test
```

测试套件（[server/test/server.test.mjs](./server/test/server.test.mjs)）覆盖 Windows `.cmd` shim 解包、三家 CLI 模拟编排（同步、续聊、并发、后台任务取消、预览版参数降级重试）以及完整 MCP Stdio 协议端到端集成测试。

## 开源协议

[MIT](./LICENSE)
