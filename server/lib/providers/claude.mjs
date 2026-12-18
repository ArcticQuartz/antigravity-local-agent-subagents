import { probeVersion, resolveExecutable } from '../process-runner.mjs';

const PERMISSION_MODE_MAP = {
  read_only: 'plan',
  workspace_write: 'acceptEdits',
  full_auto: 'bypassPermissions'
};

export const claudeProvider = {
  id: 'claude',
  displayName: 'Claude Code CLI',
  envOverrideVar: 'CLAUDE_CLI_PATH',
  installHint: 'npm install -g @anthropic-ai/claude-code && claude auth login',
  authHint: 'Uses your local Claude Code login (`claude auth`) or ANTHROPIC_API_KEY.',

  resolve() {
    return resolveExecutable(['claude'], this.envOverrideVar);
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
        error: resolved.error || 'Executable "claude" not found on PATH.',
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
        `Claude Code CLI not found (${resolved.error || 'not on PATH'}). Install with: ${this.installHint}`
      );
    }

    const args = ['-p', '--output-format', 'json'];

    if (params.session_id) {
      args.push('--resume', params.session_id);
    }
    if (params.model) {
      args.push('--model', params.model);
    }
    if (params.effort) {
      args.push('--effort', params.effort);
    }

    const permMode = PERMISSION_MODE_MAP[params.permission_mode || 'read_only'] || 'plan';
    args.push('--permission-mode', permMode);
    if (permMode !== 'bypassPermissions') {
      args.push('--permission-prompts', 'none');
    }

    if (Array.isArray(params.allowed_tools) && params.allowed_tools.length > 0) {
      args.push('--allowedTools', params.allowed_tools.join(','));
    }
    if (params.system_prompt) {
      args.push('--append-system-prompt', params.system_prompt);
    }
    if (Array.isArray(params.add_dirs)) {
      for (const dir of params.add_dirs) {
        if (dir) args.push('--add-dir', dir);
      }
    }
    if (typeof params.max_budget_usd === 'number' && params.max_budget_usd > 0) {
      args.push('--max-budget-usd', String(params.max_budget_usd));
    }
    if (Array.isArray(params.extra_args) && params.extra_args.length > 0) {
      args.push(...params.extra_args);
    }

    return {
      executablePath: resolved.path,
      args,
      stdinText: params.prompt,
      unsetEnv: ['CLAUDECODE'],
      envOverrides: {}
    };
  },

  parseOutput(runResult, params) {
    const rawStdout = (runResult.stdout || '').trim();
    const rawStderr = (runResult.stderr || '').trim();

    let parsed = null;
    if (rawStdout) {
      try {
        parsed = JSON.parse(rawStdout);
      } catch {
        // Fallback: try parsing the last JSON line
        const lines = rawStdout.split(/\r?\n/).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const candidate = JSON.parse(lines[i]);
            if (candidate && typeof candidate === 'object') {
              parsed = candidate;
              break;
            }
          } catch {
            // continue
          }
        }
      }
    }

    const isError =
      runResult.timedOut ||
      runResult.cancelled ||
      runResult.exitCode !== 0 ||
      Boolean(parsed?.is_error);

    let text = '';
    if (parsed && typeof parsed.result === 'string') {
      text = parsed.result;
    } else if (parsed && typeof parsed.content === 'string') {
      text = parsed.content;
    } else {
      text = rawStdout;
    }

    const sessionId = parsed?.session_id || params.session_id || null;
    let error = null;
    if (runResult.timedOut) {
      error = `Claude CLI timed out after ${Math.round(runResult.durationMs / 1000)}s.`;
    } else if (runResult.cancelled) {
      error = 'Claude CLI execution was cancelled.';
    } else if (isError) {
      error =
        (parsed?.is_error && typeof parsed.result === 'string' && parsed.result) ||
        rawStderr ||
        `Claude CLI exited with code ${runResult.exitCode}`;
    }

    return {
      ok: !isError,
      provider: this.id,
      sessionId,
      text,
      error,
      stderr: rawStderr || null,
      exitCode: runResult.exitCode,
      timedOut: runResult.timedOut,
      cancelled: runResult.cancelled,
      durationMs: runResult.durationMs,
      metadata: {
        model: params.model || null,
        subtype: parsed?.subtype || null,
        numTurns: parsed?.num_turns ?? null,
        totalCostUsd: parsed?.total_cost_usd ?? null,
        usage: parsed?.usage || null
      }
    };
  }
};
