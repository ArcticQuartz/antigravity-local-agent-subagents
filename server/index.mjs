#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { SubagentOrchestrator } from './lib/orchestrator.mjs';

const PROVIDER_ENUM = z.enum(['claude', 'codex', 'deepseek']);
const PERMISSION_ENUM = z.enum(['read_only', 'workspace_write', 'full_auto']);

function toToolResponse(payload, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2)
      }
    ],
    isError
  };
}

export function createServer(orchestrator = new SubagentOrchestrator()) {
  const server = new McpServer({
    name: 'local-agent-subagents',
    version: '1.0.0'
  });

  server.tool(
    'agent_health',
    'Inspect which local agent CLIs (Claude Code CLI, OpenAI Codex CLI, DeepSeek Harness dsh) are installed, their resolved paths, versions, auth hints, and active background jobs.',
    {
      provider: PROVIDER_ENUM.optional().describe(
        'Optional single provider to inspect. Omit to check all three.'
      )
    },
    async ({ provider }) => {
      try {
        const report = await orchestrator.checkHealth(provider || null);
        return toToolResponse(report, false);
      } catch (err) {
        return toToolResponse({ ok: false, error: err.message }, true);
      }
    }
  );

  server.tool(
    'delegate_task',
    'Delegate a coding, analysis, review, or shell task to a local external AI agent CLI (claude, codex, or deepseek harness) as a subagent. Supports session resumption, permission/sandbox tiers, model overrides, and background async execution.',
    {
      provider: PROVIDER_ENUM.describe(
        'Which local agent CLI to invoke: "claude" (Claude Code CLI), "codex" (OpenAI Codex CLI), or "deepseek" (DeepSeek Harness dsh).'
      ),
      prompt: z.string().min(1).describe('Task prompt and context to send to the subagent.'),
      cwd: z
        .string()
        .optional()
        .describe('Absolute path to the working directory for the subagent.'),
      session_id: z
        .string()
        .optional()
        .describe(
          'Optional session/thread ID returned by an earlier call to continue that conversation.'
        ),
      model: z
        .string()
        .optional()
        .describe('Optional model override (e.g., "sonnet", "opus", "gpt-5.3-codex", "deepseek-reasoner").'),
      permission_mode: PERMISSION_ENUM.default('read_only').describe(
        'Safety tier: "read_only" (safe analysis/review), "workspace_write" (edit workspace files), or "full_auto" (unrestricted sandbox/permissions).'
      ),
      system_prompt: z
        .string()
        .optional()
        .describe('Optional role/persona instructions appended or prepended to the subagent.'),
      effort: z
        .enum(['low', 'medium', 'high', 'xhigh', 'max'])
        .optional()
        .describe('Claude CLI reasoning effort level (Claude only).'),
      allowed_tools: z
        .array(z.string())
        .optional()
        .describe('Claude CLI explicit allowed tool list (e.g. ["Read", "Edit", "Bash(git *)"]).'),
      add_dirs: z
        .array(z.string())
        .optional()
        .describe('Additional directory paths to allow access to (Claude only).'),
      max_budget_usd: z
        .number()
        .positive()
        .optional()
        .describe('Maximum USD spend cap for a single Claude CLI run.'),
      profile: z
        .string()
        .optional()
        .describe('DeepSeek Harness profile name (defaults to "headless").'),
      use_npx_fallback: z
        .boolean()
        .optional()
        .describe(
          'For DeepSeek Harness: allow falling back to `npx -y @deepseek-ai/dsh` if local `dsh` binary is not installed.'
        ),
      skip_git_repo_check: z
        .boolean()
        .optional()
        .describe('For Codex CLI: allow running outside a Git repository (defaults to true).'),
      timeout_seconds: z
        .number()
        .int()
        .min(10)
        .max(1800)
        .optional()
        .describe('Execution timeout in seconds (default 300, max 1800).'),
      background: z
        .boolean()
        .optional()
        .describe(
          'If true, launch asynchronously and immediately return a jobId to check via get_job_status.'
        ),
      extra_args: z
        .array(z.string())
        .optional()
        .describe('Optional extra raw CLI arguments appended to the provider command.')
    },
    async (args) => {
      try {
        const result = await orchestrator.delegateTask(args);
        const isErr = result.mode === 'sync' && !result.ok;
        return toToolResponse(result, isErr);
      } catch (err) {
        return toToolResponse({ ok: false, provider: args.provider, error: err.message }, true);
      }
    }
  );

  server.tool(
    'delegate_parallel',
    'Run multiple tasks in parallel across local Claude, Codex, and/or DeepSeek Harness subagents and return all results together. Ideal for multi-model code reviews, second opinions, or parallel independent workstreams.',
    {
      default_cwd: z
        .string()
        .optional()
        .describe('Default working directory applied to tasks that do not specify their own cwd.'),
      tasks: z
        .array(
          z.object({
            label: z.string().optional().describe('Human-readable label for this subagent task.'),
            provider: PROVIDER_ENUM,
            prompt: z.string().min(1),
            cwd: z.string().optional(),
            session_id: z.string().optional(),
            model: z.string().optional(),
            permission_mode: PERMISSION_ENUM.default('read_only'),
            system_prompt: z.string().optional(),
            timeout_seconds: z.number().int().min(10).max(1800).optional(),
            use_npx_fallback: z.boolean().optional(),
            extra_args: z.array(z.string()).optional()
          })
        )
        .min(1)
        .max(8)
        .describe('List of 1-8 subagent tasks to run concurrently.')
    },
    async ({ tasks, default_cwd }) => {
      try {
        const result = await orchestrator.delegateParallel(tasks, default_cwd || null);
        return toToolResponse(result, result.succeeded === 0);
      } catch (err) {
        return toToolResponse({ ok: false, error: err.message }, true);
      }
    }
  );

  server.tool(
    'get_job_status',
    'Check status, live output tail, and final result of a background subagent job launched with delegate_task(background: true).',
    {
      job_id: z.string().min(1).describe('Job ID returned by delegate_task.'),
      wait_seconds: z
        .number()
        .int()
        .min(0)
        .max(120)
        .optional()
        .describe('Optional long-poll duration in seconds (0-120) to wait for completion.')
    },
    async ({ job_id, wait_seconds }) => {
      try {
        const snapshot = await orchestrator.getJobStatus(job_id, wait_seconds || 0);
        return toToolResponse(snapshot, false);
      } catch (err) {
        return toToolResponse({ ok: false, error: err.message }, true);
      }
    }
  );

  server.tool(
    'cancel_job',
    'Cancel a running background subagent job and terminate its child process tree.',
    {
      job_id: z.string().min(1).describe('Job ID returned by delegate_task.')
    },
    async ({ job_id }) => {
      try {
        const result = orchestrator.cancelJob(job_id);
        return toToolResponse(result, false);
      } catch (err) {
        return toToolResponse({ ok: false, error: err.message }, true);
      }
    }
  );

  server.tool(
    'list_sessions',
    'List recent persisted subagent sessions (with session_id values for resumption) and recent background jobs.',
    {
      provider: PROVIDER_ENUM.optional().describe('Optional filter by provider.'),
      limit: z.number().int().min(1).max(100).optional().describe('Maximum sessions to return (default 20).')
    },
    async ({ provider, limit }) => {
      try {
        const result = orchestrator.listSessions({ provider, limit: limit || 20 });
        return toToolResponse(result, false);
      } catch (err) {
        return toToolResponse({ ok: false, error: err.message }, true);
      }
    }
  );

  return server;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
