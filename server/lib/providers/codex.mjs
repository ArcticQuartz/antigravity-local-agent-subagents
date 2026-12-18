import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeVersion, resolveExecutable } from '../process-runner.mjs';

const SANDBOX_MAP = {
  read_only: 'read-only',
  workspace_write: 'workspace-write',
  full_auto: 'danger-full-access'
};

function findFallbackCodexExecutable() {
  const home = os.homedir();
  const candidates = [];

  if (process.platform === 'win32') {
    candidates.push(
      path.join(
        home,
        '.dsh',
        'profiles',
        'desktop',
        'node_modules',
        '@openai',
        'codex-win32-x64',
        'vendor',
        'x86_64-pc-windows-msvc',
        'bin',
        'codex.exe'
      ),
      path.join(
        home,
        '.dsh',
        'profiles',
        'desktop',
        'node_modules',
        '@deepseek-ai',
        'dsh-subagent-codex',
        'node_modules',
        '@openai',
        'codex-win32-x64',
        'vendor',
        'x86_64-pc-windows-msvc',
        'bin',
        'codex.exe'
      ),
      path.join(home, '.dsh', 'profiles', 'desktop', 'node_modules', '.bin', 'codex.cmd')
    );
  } else {
    candidates.push(
      path.join(home, '.dsh', 'profiles', 'desktop', 'node_modules', '.bin', 'codex'),
      path.join(home, '.local', 'bin', 'codex')
    );
  }

  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        return { found: true, path: p, source: 'auto:dsh-bundled' };
      }
    } catch {
      // ignore
    }
  }
  return null;
}

function formatPromptWithSystem(prompt, systemPrompt) {
  if (!systemPrompt || !systemPrompt.trim()) return prompt;
  return `<system_instructions>\n${systemPrompt.trim()}\n</system_instructions>\n\n${prompt}`;
}

function extractItemText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string') return item.text;
  if (typeof item.message === 'string') return item.message;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (typeof part?.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export const codexProvider = {
  id: 'codex',
  displayName: 'OpenAI Codex CLI',
  envOverrideVar: 'CODEX_CLI_PATH',
  installHint: 'npm install -g @openai/codex && codex login',
  authHint: 'Uses your local Codex login (`codex login` / ~/.codex) or OPENAI_API_KEY.',

  resolve() {
    const primary = resolveExecutable(['codex'], this.envOverrideVar);
    if (primary.found || process.env[this.envOverrideVar]) {
      return primary;
    }
    return findFallbackCodexExecutable() || primary;
  },

  async checkHealth() {
    const resolved = this.resolve();
    if (!resolved.found) {
      return {
        provider: this.id,
        displayName: this.displayName,
        available: false,
        resolvedPath: null,
        version: null,
        source: resolved.source,
        error: resolved.error || 'Executable "codex" not found on PATH.',
        installHint: this.installHint,
        authHint: this.authHint
      };
    }

    const versionInfo = await probeVersion(resolved.path, ['--version']);
    return {
      provider: this.id,
      displayName: this.displayName,
      available: versionInfo.ok,
      resolvedPath: resolved.path,
      version: versionInfo.version || null,
      source: resolved.source,
      error: versionInfo.ok ? null : `Version check exited with code ${versionInfo.exitCode}`,
      installHint: this.installHint,
      authHint: this.authHint
    };
  },

  buildInvocation(params) {
    const resolved = this.resolve();
    if (!resolved.found) {
      throw new Error(
        `OpenAI Codex CLI not found (${resolved.error || 'not on PATH'}). Install with: ${this.installHint}`
      );
    }

    const args = [];
    if (params.session_id) {
      args.push('exec', 'resume', params.session_id, '--json');
      if (params.model) {
        args.push('--model', params.model);
      }
      if (Array.isArray(params.extra_args) && params.extra_args.length > 0) {
        args.push(...params.extra_args);
      }
      args.push('-');
    } else {
      args.push('exec', '--json');
      const sandbox = SANDBOX_MAP[params.permission_mode || 'read_only'] || 'read-only';
      args.push('--sandbox', sandbox);

      if (params.model) {
        args.push('--model', params.model);
      }
      if (params.cwd) {
        args.push('--cd', params.cwd);
      }
      if (params.skip_git_repo_check !== false) {
        args.push('--skip-git-repo-check');
      }
      if (Array.isArray(params.extra_args) && params.extra_args.length > 0) {
        args.push(...params.extra_args);
      }
      args.push('-');
    }

    return {
      executablePath: resolved.path,
      args,
      stdinText: formatPromptWithSystem(params.prompt, params.system_prompt),
      unsetEnv: [],
      envOverrides: {}
    };
  },

  parseOutput(runResult, params) {
    const rawStdout = (runResult.stdout || '').trim();
    const rawStderr = (runResult.stderr || '').trim();

    let threadId = params.session_id || null;
    const agentMessages = [];
    const errors = [];
    let usage = null;
    let parsedEvents = 0;

    if (rawStdout) {
      const lines = rawStdout.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const ev = JSON.parse(trimmed);
          parsedEvents++;

          if (ev.thread_id && !threadId) threadId = ev.thread_id;
          if (ev.session_id && !threadId) threadId = ev.session_id;

          if (ev.type === 'item.completed' && ev.item) {
            const itemType = ev.item.type;
            if (itemType === 'agent_message' || itemType === 'message') {
              const txt = extractItemText(ev.item);
              if (txt) agentMessages.push(txt);
            }
          } else if (ev.type === 'response.completed' && ev.response) {
            const txt = extractItemText(ev.response);
            if (txt) agentMessages.push(txt);
          } else if (ev.type === 'turn.completed' && ev.usage) {
            usage = ev.usage;
          } else if (ev.type === 'turn.failed' || ev.type === 'error') {
            const msg = ev.error?.message || ev.message || JSON.stringify(ev);
            errors.push(msg);
          }
        } catch {
          // Ignore non-JSON log lines
        }
      }
    }

    const isError =
      runResult.timedOut ||
      runResult.cancelled ||
      runResult.exitCode !== 0 ||
      (errors.length > 0 && agentMessages.length === 0);

    const text =
      agentMessages.length > 0
        ? agentMessages[agentMessages.length - 1]
        : parsedEvents === 0
          ? rawStdout
          : '';

    let error = null;
    if (runResult.timedOut) {
      error = `Codex CLI timed out after ${Math.round(runResult.durationMs / 1000)}s.`;
    } else if (runResult.cancelled) {
      error = 'Codex CLI execution was cancelled.';
    } else if (isError) {
      error = errors.join('\n') || rawStderr || `Codex CLI exited with code ${runResult.exitCode}`;
    }

    return {
      ok: !isError,
      provider: this.id,
      sessionId: threadId,
      text,
      error,
      stderr: rawStderr || null,
      exitCode: runResult.exitCode,
      timedOut: runResult.timedOut,
      cancelled: runResult.cancelled,
      durationMs: runResult.durationMs,
      metadata: {
        model: params.model || null,
        sandbox: SANDBOX_MAP[params.permission_mode || 'read_only'] || 'read-only',
        eventCount: parsedEvents,
        messageCount: agentMessages.length,
        usage
      }
    };
  }
};
