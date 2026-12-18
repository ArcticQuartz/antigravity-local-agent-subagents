import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeVersion, resolveExecutable } from '../process-runner.mjs';

const DSH_PERMISSION_MAP = {
  read_only: 'read-only',
  workspace_write: 'workspace-write',
  full_auto: 'danger-full-access'
};

let cachedDesktopDsh = undefined;

function findFallbackDshExecutable() {
  if (cachedDesktopDsh !== undefined) return cachedDesktopDsh;

  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const appData = process.env.APPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';

    // Check common Windows desktop installation directories
    candidates.push(
      path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
      path.join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
    );

    // Also inspect Start Menu shortcut if present (handles custom install drives/folders)
    const lnkPath = path.join(
      appData,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'DeepSeek Harness.lnk'
    );
    if (fs.existsSync(lnkPath)) {
      try {
        const target = execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `(New-Object -ComObject WScript.Shell).CreateShortcut('${lnkPath.replace(/'/g, "''")}').TargetPath`
          ],
          { encoding: 'utf8', timeout: 3000, windowsHide: true }
        ).trim();
        if (target) {
          const installDir = path.dirname(target);
          candidates.unshift(path.join(installDir, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
        }
      } catch {
        // Ignore shortcut resolution failures
      }
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      path.join(os.homedir(), 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
    );
  }

  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
        cachedDesktopDsh = { found: true, path: p, source: 'auto:desktop-app', viaNpx: false };
        return cachedDesktopDsh;
      }
    } catch {
      // continue
    }
  }

  cachedDesktopDsh = null;
  return null;
}

function readDshCredentialRef(keyName) {
  try {
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    const credFile = path.join(dshHome, '.credentials.yaml');
    if (!fs.existsSync(credFile)) return null;
    const raw = fs.readFileSync(credFile, 'utf8');
    const lines = raw.split(/\r?\n/);
    let inRefs = false;
    for (const line of lines) {
      if (/^refs:\s*$/.test(line)) {
        inRefs = true;
        continue;
      }
      if (inRefs && /^\S/.test(line)) {
        inRefs = false;
      }
      if (inRefs) {
        const match = line.match(/^\s+([A-Za-z0-9_]+):\s*(.+?)\s*$/);
        if (match && match[1] === keyName) {
          let val = match[2].trim();
          if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
          ) {
            val = val.slice(1, -1);
          }
          return val || null;
        }
      }
    }
  } catch {
    // Ignore read/parse errors
  }
  return null;
}

function formatPromptWithSystem(prompt, systemPrompt) {
  if (!systemPrompt || !systemPrompt.trim()) return prompt;
  return `<system_instructions>\n${systemPrompt.trim()}\n</system_instructions>\n\n${prompt}`;
}

function splitReasoningFromStderr(stderrText) {
  if (!stderrText) return { reasoning: null, cleanStderr: null };
  const lines = stderrText.split(/\r?\n/);
  const reasoningLines = [];
  const otherLines = [];
  let inReasoning = false;

  for (const line of lines) {
    if (/^dsh:\s*reasoning:/i.test(line)) {
      inReasoning = true;
      const remainder = line.replace(/^dsh:\s*reasoning:\s*/i, '');
      if (remainder) reasoningLines.push(remainder);
      continue;
    }
    if (inReasoning && /^(error|dsh:|\[)/i.test(line)) {
      inReasoning = false;
    }
    if (inReasoning) {
      reasoningLines.push(line);
    } else {
      otherLines.push(line);
    }
  }

  return {
    reasoning: reasoningLines.join('\n').trim() || null,
    cleanStderr: otherLines.join('\n').trim() || null
  };
}

export const deepseekProvider = {
  id: 'deepseek',
  displayName: 'DeepSeek Harness (dsh)',
  envOverrideVar: 'DSH_CLI_PATH',
  installHint:
    'npm install -g @deepseek-ai/dsh (or install DeepSeek Harness Desktop, or pass use_npx_fallback: true)',
  authHint:
    'Headless profile uses DEEPSEEK_API_KEY (or provider credentials stored in $DSH_HOME via Models settings / --patch).',

  resolve({ useNpxFallback = false } = {}) {
    const direct = resolveExecutable(['dsh', 'deepseek-harness'], this.envOverrideVar);
    if (direct.found || process.env[this.envOverrideVar]) {
      return { ...direct, viaNpx: false };
    }

    const desktop = findFallbackDshExecutable();
    if (desktop) {
      return desktop;
    }

    const allowNpx = useNpxFallback || process.env.DSH_USE_NPX_FALLBACK === '1';
    if (allowNpx) {
      const npx = resolveExecutable(['npx']);
      if (npx.found) {
        return {
          found: true,
          path: npx.path,
          source: 'npx:@deepseek-ai/dsh',
          viaNpx: true
        };
      }
    }

    return { ...direct, viaNpx: false };
  },

  async checkHealth() {
    const resolved = this.resolve({ useNpxFallback: false });
    const npx = resolveExecutable(['npx']);

    if (resolved.found) {
      const versionInfo = await probeVersion(resolved.path, ['--version'], 10000);
      // Strip "Active code page: 65001" if emitted by Windows wrapper
      let version = versionInfo.version || null;
      if (version && /^Active code page:/i.test(version)) {
        const res = await probeVersion(resolved.path, ['--version'], 10000);
        version = res.version;
      }
      return {
        provider: this.id,
        displayName: this.displayName,
        available: versionInfo.ok,
        resolvedPath: resolved.path,
        version,
        source: resolved.source,
        npxFallbackAvailable: npx.found,
        error: versionInfo.ok ? null : `Version check exited with code ${versionInfo.exitCode}`,
        installHint: this.installHint,
        authHint: this.authHint
      };
    }

    return {
      provider: this.id,
      displayName: this.displayName,
      available: false,
      resolvedPath: null,
      version: null,
      source: resolved.source,
      npxFallbackAvailable: npx.found,
      notes: npx.found
        ? 'Local "dsh" binary not found, but "npx" is available. Pass use_npx_fallback: true (or set DSH_USE_NPX_FALLBACK=1) to invoke `npx -y @deepseek-ai/dsh`.'
        : null,
      error: resolved.error || 'Executable "dsh" not found on PATH.',
      installHint: this.installHint,
      authHint: this.authHint
    };
  },

  buildInvocation(params, { omitOptionalFlags = false } = {}) {
    const resolved = this.resolve({ useNpxFallback: Boolean(params.use_npx_fallback) });
    if (!resolved.found) {
      throw new Error(
        `DeepSeek Harness (dsh) not found (${resolved.error || 'not on PATH'}). Install with: ${this.installHint}`
      );
    }

    const profile = params.profile || process.env.DSH_PROFILE || 'headless';
    const args = [];
    if (resolved.viaNpx) {
      args.push('-y', '@deepseek-ai/dsh');
    }
    args.push('--profile', profile);

    if (process.env.DSH_PATCH_PATH) {
      args.push('--patch', process.env.DSH_PATCH_PATH);
    }

    if (!omitOptionalFlags) {
      args.push('--json');
      if (params.session_id) {
        args.push('--session-id', params.session_id);
      }
      if (params.permission_mode && DSH_PERMISSION_MAP[params.permission_mode]) {
        args.push('--permission-mode', DSH_PERMISSION_MAP[params.permission_mode]);
      }
      args.push('--approval-policy', 'never');
      if (Array.isArray(params.add_dirs)) {
        for (const dir of params.add_dirs) {
          if (dir) args.push('--add-dir', dir);
        }
      }
    }

    if (Array.isArray(params.extra_args) && params.extra_args.length > 0) {
      args.push(...params.extra_args);
    }

    const fullPrompt = formatPromptWithSystem(params.prompt, params.system_prompt);
    const promptViaArg = process.env.DSH_PROMPT_MODE === 'arg';
    if (promptViaArg) {
      args.push(fullPrompt);
    } else {
      args.push('-');
    }

    const envOverrides = {};
    if (!process.env.DEEPSEEK_API_KEY) {
      const storedKey = readDshCredentialRef('DEEPSEEK_API_KEY');
      if (storedKey) {
        envOverrides.DEEPSEEK_API_KEY = storedKey;
      }
    }

    return {
      executablePath: resolved.path,
      args,
      stdinText: promptViaArg ? null : fullPrompt,
      unsetEnv: [],
      envOverrides,
      viaNpx: resolved.viaNpx
    };
  },

  shouldRetryWithoutOptionalFlags(runResult) {
    if (runResult.exitCode === 0 || runResult.timedOut || runResult.cancelled) return false;
    const combined = `${runResult.stderr || ''}\n${runResult.stdout || ''}`;
    return /unknown option|unexpected argument|unrecognized flag/i.test(combined);
  },

  parseOutput(runResult, params) {
    const rawStdout = (runResult.stdout || '')
      .replace(/^Active code page:\s*\d+\r?\n/i, '')
      .trim();
    const rawStderr = (runResult.stderr || '').trim();
    const { reasoning, cleanStderr } = splitReasoningFromStderr(rawStderr);

    let sessionId = params.session_id || null;
    let finalText = null;
    let eventError = null;
    let parsedEvents = 0;
    let usage = null;
    const textChunks = [];
    const reasoningChunks = [];

    if (rawStdout) {
      const lines = rawStdout.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const ev = JSON.parse(trimmed);
          parsedEvents++;
          if (!sessionId && (ev.sessionId || ev.session_id)) {
            sessionId = ev.sessionId || ev.session_id;
          }
          if (ev.type === 'final') {
            if (typeof ev.text === 'string') finalText = ev.text;
            if (ev.reason?.kind === 'error' && ev.reason?.error?.message) {
              eventError = ev.reason.error.message;
            }
          } else if (ev.type === 'reasoning' || ev.type === 'thinking') {
            const rtxt = ev.text || ev.delta || ev.content;
            if (typeof rtxt === 'string') reasoningChunks.push(rtxt);
          } else if (typeof ev.result === 'string') {
            finalText = ev.result;
          } else if (typeof ev.text === 'string') {
            textChunks.push(ev.text);
          } else if (ev.type === 'assistant' && typeof ev.content === 'string') {
            textChunks.push(ev.content);
          }
          if (ev.usage) usage = ev.usage;
        } catch {
          // Plain text output
        }
      }
      if (finalText === null && textChunks.length > 0) {
        finalText = textChunks.join('');
      }
    }

    if (!sessionId) {
      const match = `${rawStdout}\n${rawStderr}`.match(/\b(session-[0-9a-f-]{8,})\b/i);
      if (match) sessionId = match[1];
    }

    const isError =
      runResult.timedOut || runResult.cancelled || runResult.exitCode !== 0 || Boolean(eventError);
    const text = finalText !== null ? finalText : parsedEvents === 0 ? rawStdout : '';
    const combinedReasoning = [reasoning, reasoningChunks.join('')].filter(Boolean).join('\n').trim() || null;

    let error = null;
    if (runResult.timedOut) {
      error = `DeepSeek Harness timed out after ${Math.round(runResult.durationMs / 1000)}s.`;
    } else if (runResult.cancelled) {
      error = 'DeepSeek Harness execution was cancelled.';
    } else if (isError) {
      error =
        eventError ||
        cleanStderr ||
        rawStderr ||
        `DeepSeek Harness exited with code ${runResult.exitCode}`;
    }

    return {
      ok: !isError,
      provider: this.id,
      sessionId,
      text,
      reasoning: combinedReasoning,
      error,
      stderr: cleanStderr || null,
      exitCode: runResult.exitCode,
      timedOut: runResult.timedOut,
      cancelled: runResult.cancelled,
      durationMs: runResult.durationMs,
      metadata: {
        model: params.model || null,
        profile: params.profile || process.env.DSH_PROFILE || 'headless',
        eventCount: parsedEvents,
        usage
      }
    };
  }
};
