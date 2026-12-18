## Local External Agent Subagents

When the user asks to call, delegate to, or get a second opinion from local **Claude Code CLI** (`claude`), **OpenAI Codex CLI** (`codex`), or **DeepSeek Harness** (`dsh`), use the `local-agent-subagents_orchestrator` MCP tools (`agent_health`, `delegate_task`, `delegate_parallel`, `get_job_status`, `cancel_job`, `list_sessions`) or invoke the bundled `claude-cli`, `codex-cli`, and `deepseek-harness` subagents.

- Default to `permission_mode: "read_only"` for reviews and research; use `workspace_write` only when file edits are intended.
- Always pass the target project's absolute `cwd` when delegating workspace tasks.
- Preserve and reuse returned `sessionId` values for multi-turn follow-ups.
