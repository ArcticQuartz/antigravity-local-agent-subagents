<p align="center">
  <img src="./assets/logo.svg" alt="Local Agent Subagents Logo" width="96" height="96" />
</p>

<h1 align="center">Antigravity Local Agent Subagents</h1>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  A native Google Antigravity plugin that turns your locally installed <strong>Claude Code CLI (<code>claude</code>)</strong>, <strong>OpenAI Codex CLI (<code>codex</code>)</strong>, and <strong>DeepSeek Harness (<code>dsh</code>)</strong> into first-class Antigravity subagents and MCP orchestration tools. (Collaborated with Gemini Helium)
</p>

---

## Features

- **Unified MCP Orchestrator (`local-agent-subagents_orchestrator`)** built on `@modelcontextprotocol/sdk` + `zod`:
  - `agent_health` — Auto-discovers installed local CLIs, resolved paths, versions, and active background jobs.
  - `delegate_task` — Runs a single task synchronously or in the background (`background: true`) on `claude`, `codex`, or `deepseek`.
  - `delegate_parallel` — Fans out 1–8 tasks concurrently across any mix of local agents (ideal for multi-model code reviews, second opinions, or parallel workstreams).
  - `get_job_status` / `cancel_job` — Inspect live output tails, long-poll running jobs, or terminate the full child process tree.
  - `list_sessions` — Persists returned `sessionId` / `thread_id` handles so you can resume conversations across turns.
- **Real-Time Subagent Monitor Sidecar** (`sidecars/subagent_monitor`):
  - Zero-dependency auxiliary pane UI backed by Server-Sent Events (SSE) showing live active counts for **Claude CLI**, **Codex CLI**, **DeepSeek Harness**, and **Native Subagents** in the current conversation.
  - Displays live elapsed timers, expandable stdout/stderr output tails, one-click **Cancel** (cross-process cancel markers), finished history, and persisted `sessionId` copy buttons.
- **3 Native Antigravity Subagents** (`agents/`):
  - `claude-cli` ([agents/claude-cli.md](./agents/claude-cli.md))
  - `codex-cli` ([agents/codex-cli.md](./agents/codex-cli.md))
  - `deepseek-harness` ([agents/deepseek-harness.md](./agents/deepseek-harness.md))
- **Bundled Skill & Rule**:
  - Skill: [skills/delegate-local-agents/SKILL.md](./skills/delegate-local-agents/SKILL.md)
  - Rule: [rules/AGENTS.md](./rules/AGENTS.md)
- **Zero-Friction Local Auth & Auto-Discovery**:
  - Reuses your existing local logins (`claude auth`, `codex login`, `~/.dsh/.credentials.yaml` / `DEEPSEEK_API_KEY`).
  - Automatically discovers DeepSeek Harness Desktop's bundled `dsh` CLI (via Start Menu / standard install dirs) and bundled `codex.exe` even when they are not on `PATH`.
- **Cross-Platform & Windows-Hardened**:
  - Unwraps Windows `.cmd` shims (native `.exe`, Node `.js`, and `ELECTRON_RUN_AS_NODE=1` shims) and spawns with `shell: false`.
  - Streams prompts over **stdin** to avoid Windows command-line length limits and quote-escaping bugs.
  - Kills complete process trees (`taskkill /pid <pid> /t /f` on Windows; process-group signals on macOS/Linux) on timeout or cancel.

---

## Architecture

```text
Antigravity Coordinator
  ├── Native Subagents: claude-cli / codex-cli / deepseek-harness
  └── MCP Server (stdio): local-agent-subagents_orchestrator (server/index.mjs)
        ├── claude adapter   -> claude -p --output-format json [--resume <id>]
        ├── codex adapter    -> codex exec --json --sandbox <mode> -  (or `exec resume`)
        └── deepseek adapter -> dsh --profile headless --json --approval-policy never -
```

### Unified Safety / Permission Mapping

| `permission_mode` | Claude Code CLI | OpenAI Codex CLI | DeepSeek Harness (`dsh`) |
| :--- | :--- | :--- | :--- |
| `read_only` *(default)* | `--permission-mode plan --permission-prompts none` | `--sandbox read-only` | `--permission-mode read-only --approval-policy never` |
| `workspace_write` | `--permission-mode acceptEdits --permission-prompts none` | `--sandbox workspace-write` | `--permission-mode workspace-write --approval-policy never` |
| `full_auto` | `--permission-mode bypassPermissions` | `--sandbox danger-full-access` | `--permission-mode danger-full-access --approval-policy never` |

---

## Prerequisites

- **Node.js** `>= 18`
- At least one of the following local agent CLIs installed and authenticated:

| Local Agent | Install Command | Auth / Credentials |
| :--- | :--- | :--- |
| **Claude Code CLI** | `npm install -g @anthropic-ai/claude-code` | `claude auth login` or `ANTHROPIC_API_KEY` |
| **OpenAI Codex CLI** | `npm install -g @openai/codex` | `codex login` or `OPENAI_API_KEY` |
| **DeepSeek Harness** | `npm install -g @deepseek-ai/dsh` or install [DeepSeek Harness Desktop](https://github.com/deepseek-ai/deepseek-harness) | `DEEPSEEK_API_KEY` or saved in `$DSH_HOME/.credentials.yaml` (`refs.DEEPSEEK_API_KEY`) |

> You can also run DeepSeek Harness on demand without a global install by passing `use_npx_fallback: true` or setting `DSH_USE_NPX_FALLBACK=1`.

---

## Installation

### Option 1: One-Command Install Script

**Windows (PowerShell):**
```powershell
git clone https://github.com/ArcticQuartz/antigravity-local-agent-subagents.git
cd antigravity-local-agent-subagents
.\install.ps1
```

**macOS / Linux:**
```bash
git clone https://github.com/ArcticQuartz/antigravity-local-agent-subagents.git
cd antigravity-local-agent-subagents
bash ./install.sh
```

### Option 2: Manual Install

1. Copy this repository into your Antigravity global plugins directory:
   - Windows: `%USERPROFILE%\.gemini\config\plugins\local-agent-subagents\`
   - macOS / Linux: `~/.gemini/config/plugins/local-agent-subagents/`
2. Install the MCP server dependencies:
   ```bash
   cd ~/.gemini/config/plugins/local-agent-subagents/server
   npm install --omit=dev
   ```
3. Antigravity automatically discovers and enables `local-agent-subagents` (refresh or restart the desktop app if the Plugins UI cache has not surfaced it yet).

---

## Usage Examples

Once installed, simply ask Antigravity in natural language:

- *"Check which local agent CLIs (Claude, Codex, DeepSeek Harness) are available."*
- *"Run a read-only security and architecture review of this repository in parallel using local Claude CLI and Codex CLI, then summarize agreements and differences."*
- *"Delegate implementing unit tests for `src/parser.ts` to the `codex-cli` subagent in `workspace_write` mode."*
- *"Ask local DeepSeek Harness to analyze this algorithm and return its reasoning trace."*

---

## Optional Environment Variables

| Variable | Description | Default |
| :--- | :--- | :--- |
| `CLAUDE_CLI_PATH` | Explicit path to `claude` executable/shim | Auto (`PATH`) |
| `CODEX_CLI_PATH` | Explicit path to `codex` executable/shim | Auto (`PATH` / bundled) |
| `DSH_CLI_PATH` | Explicit path to `dsh` executable/shim | Auto (`PATH` / Desktop App) |
| `DSH_PROFILE` | DeepSeek Harness profile name | `headless` |
| `DSH_PATCH_PATH` | Optional Cordis YAML patch overlay for `dsh --patch` | *(unset)* |
| `DSH_USE_NPX_FALLBACK` | Set to `1` to fall back to `npx -y @deepseek-ai/dsh` | `0` |
| `LOCAL_SUBAGENTS_DEFAULT_TIMEOUT` | Default per-task timeout in seconds (max `1800`) | `300` |
| `LOCAL_SUBAGENTS_STATE_DIR` | Directory where `sessions.json` is persisted | `<plugin>/.state` |

---

## Development & Testing

```bash
cd server
npm install
npm test
```

The test suite (`server/test/server.test.mjs`) covers Windows `.cmd` shim unwrapping, mock CLI adapters (sync, resume, parallel, background cancellation, preview-flag fallback), and end-to-end MCP Stdio protocol integration.

## License

[MIT](./LICENSE)
