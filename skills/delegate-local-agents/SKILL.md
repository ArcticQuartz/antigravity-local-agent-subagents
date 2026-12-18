---
name: delegate-local-agents
description: >-
  Orchestrate local external coding agents — Claude Code CLI (`claude`), OpenAI
  Codex CLI (`codex`), and DeepSeek Harness (`dsh`) — as Antigravity subagents
  for task delegation, parallel multi-model code reviews, second opinions, and
  resumable coding sessions. Use when the user asks to delegate to Claude,
  Codex, or DeepSeek locally, compare multiple local agents, or check local CLI
  agent availability.
---

# Delegate to Local External Agents

This skill drives the `local-agent-subagents_orchestrator` MCP server and the bundled
`claude-cli`, `codex-cli`, and `deepseek-harness` subagents.

## Available MCP Tools

Look for the MCP server named `local-agent-subagents_orchestrator`:

- **`agent_health`**: Check which local CLIs (`claude`, `codex`, `deepseek`) are
  installed, their resolved executable paths, versions, and active jobs.
- **`delegate_task`**: Run a task synchronously (default) or asynchronously
  (`background: true`) on `claude`, `codex`, or `deepseek`.
- **`delegate_parallel`**: Fan out 1–8 tasks concurrently across any mix of
  `claude`, `codex`, and `deepseek` (e.g., cross-model adversarial review).
- **`get_job_status`**: Poll or long-poll (`wait_seconds`) a background job.
- **`cancel_job`**: Kill a running background job's full process tree.
- **`list_sessions`**: View recent `sessionId` entries for multi-turn resumes.

## Recommended Workflows

### 1. Preflight Check (First Use in a Conversation)

Call `agent_health` before fanning out work so you only delegate to CLIs that
are actually installed and healthy on the machine.

### 2. Single Subagent Delegation

Choose between two invocation styles:

- **Direct MCP call (fastest, lowest overhead):** Call `delegate_task` directly
  with `provider`, `prompt`, `cwd`, and `permission_mode`.
- **Native Antigravity Subagent (`invoke_subagent`):** Invoke `claude-cli`,
  `codex-cli`, or `deepseek-harness` when you want the subagent to run in its
  own isolated Antigravity context and verify results before replying.

Always start with `permission_mode: "read_only"` for reviews, audits, and
debugging. Switch to `permission_mode: "workspace_write"` only when the user
wants the external agent to modify files.

### 3. Multi-Model Parallel Code Review / Second Opinion

Use `delegate_parallel` with `permission_mode: "read_only"` to ask two or more
available local agents to independently inspect the same diff, bug, or design
doc, then synthesize their consensus and disagreements for the user.

### 4. Multi-Turn Session Resumption

Every successful run returns a `sessionId` (when supported by the CLI) and saves
it in `list_sessions`. Pass `session_id` on follow-up `delegate_task` calls to
continue the external agent's existing conversation without repeating context.

### 5. Long-Running Background Work

For lengthy refactors or test suites, set `background: true` in `delegate_task`
to get a `jobId` immediately. Continue other work, then call
`get_job_status(job_id, wait_seconds: 30)` to inspect live output tails or wait
for completion.

## Environment Overrides

Users can override CLI binary paths or defaults via environment variables:

- `CLAUDE_CLI_PATH` — Explicit path to `claude` binary/shim
- `CODEX_CLI_PATH` — Explicit path to `codex` binary/shim
- `DSH_CLI_PATH` — Explicit path to `dsh` binary/shim
- `DSH_PROFILE` — Default DeepSeek Harness profile (default: `headless`)
- `DSH_USE_NPX_FALLBACK=1` — Automatically fall back to `npx -y @deepseek-ai/dsh`
- `LOCAL_SUBAGENTS_DEFAULT_TIMEOUT` — Default timeout in seconds (default: `300`)
