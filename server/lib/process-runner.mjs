import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const IS_WINDOWS = process.platform === 'win32';
const MAX_BUFFER_BYTES = 2 * 1024 * 1024; // 2 MiB per stream

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (IS_WINDOWS) return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve an executable from an optional env override or system PATH.
 */
export function resolveExecutable(candidates, envOverrideVar) {
  const override = envOverrideVar ? process.env[envOverrideVar]?.trim() : '';
  if (override) {
    if (isExecutableFile(override)) {
      return { found: true, path: path.resolve(override), source: `env:${envOverrideVar}` };
    }
    return {
      found: false,
      path: null,
      source: `env:${envOverrideVar}`,
      error: `Configured ${envOverrideVar}="${override}" does not exist or is not executable.`
    };
  }

  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const pathExts = IS_WINDOWS
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
        .split(';')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean)
    : [''];

  // Prefer .exe over .cmd/.bat on Windows when both exist in the same directory
  const orderedExts = IS_WINDOWS
    ? ['.exe', '.cmd', '.bat', '.com', ...pathExts.filter((e) => !['.exe', '.cmd', '.bat', '.com'].includes(e))]
    : [''];

  for (const name of candidates) {
    if (path.isAbsolute(name) && isExecutableFile(name)) {
      return { found: true, path: name, source: 'absolute' };
    }
    for (const dir of dirs) {
      const hasExt = Boolean(path.extname(name));
      const extsToTry = hasExt ? [''] : orderedExts;
      for (const ext of extsToTry) {
        const fullPath = path.join(dir, `${name}${ext}`);
        if (isExecutableFile(fullPath)) {
          return { found: true, path: fullPath, source: 'PATH' };
        }
      }
    }
  }

  return { found: false, path: null, source: 'PATH' };
}

/**
 * Unwrap npm-generated Windows .cmd shims so we can spawn native .exe or `node <script.js>`
 * directly with shell: false (avoiding cmd.exe argument quoting issues).
 */
export function unwrapWindowsShim(executablePath) {
  if (!IS_WINDOWS) {
    return { command: executablePath, prefixArgs: [], extraEnv: {}, useCmdShell: false };
  }

  const ext = path.extname(executablePath).toLowerCase();
  if (ext !== '.cmd' && ext !== '.bat') {
    return { command: executablePath, prefixArgs: [], extraEnv: {}, useCmdShell: false };
  }

  try {
    const content = fs.readFileSync(executablePath, 'utf8');
    const dp0 = path.dirname(executablePath);

    // Pattern 0: Electron-as-Node shim (e.g. DeepSeek Harness dsh.cmd)
    // set "ELECTRON_RUN_AS_NODE=1"
    // "%~dp0..\..\..\..\DeepSeek Harness.exe" --expose-internals "%~dp0..\..\..\app.asar\...\cli.js" %*
    if (/ELECTRON_RUN_AS_NODE\s*=\s*1/i.test(content)) {
      const electronMatch = content.match(
        /"%~dp0([^"]+\.exe)"\s+((?:--[a-z0-9-]+\s+)*)"%~dp0([^"]+\.(?:m|c)?js)"\s+%\*/i
      );
      if (electronMatch) {
        const candidateExe = path.resolve(dp0, electronMatch[1]);
        const extraFlags = electronMatch[2].trim().split(/\s+/).filter(Boolean);
        const candidateJs = path.resolve(dp0, electronMatch[3]);
        if (isExecutableFile(candidateExe)) {
          return {
            command: candidateExe,
            prefixArgs: [...extraFlags, candidateJs],
            extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
            useCmdShell: false
          };
        }
      }
    }

    // Pattern 1: "%dp0%\node_modules\...\binary.exe" %*
    const exeMatch = content.match(/"%dp0%\\([^"]+\.exe)"\s+%\*/i);
    if (exeMatch) {
      const candidateExe = path.resolve(dp0, exeMatch[1]);
      if (isExecutableFile(candidateExe)) {
        return { command: candidateExe, prefixArgs: [], extraEnv: {}, useCmdShell: false };
      }
    }

    // Pattern 2: "%_prog%"  "%dp0%\node_modules\...\bin.js" %*  (or .cjs / .mjs)
    const jsMatch = content.match(/"%dp0%\\([^"]+\.(?:m|c)?js)"\s+%\*/i);
    if (jsMatch) {
      const candidateJs = path.resolve(dp0, jsMatch[1]);
      if (fs.existsSync(candidateJs)) {
        return { command: process.execPath, prefixArgs: [candidateJs], extraEnv: {}, useCmdShell: false };
      }
    }
  } catch {
    // Fall back to cmd.exe wrapper below
  }

  return {
    command: process.env.ComSpec || 'cmd.exe',
    prefixArgs: ['/d', '/s', '/c'],
    cmdTarget: executablePath,
    extraEnv: {},
    useCmdShell: true
  };
}

/**
 * Kill a process and all its children reliably across Windows and Unix.
 */
export function killProcessTree(child) {
  if (!child || !child.pid || child.killed) return;
  const pid = child.pid;

  if (IS_WINDOWS) {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
        stdio: 'ignore',
        windowsHide: true
      });
      killer.unref();
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 3000).unref();
}

function appendBounded(current, chunk) {
  if (current.length >= MAX_BUFFER_BYTES) return current;
  const remaining = MAX_BUFFER_BYTES - current.length;
  return current + (chunk.length > remaining ? chunk.slice(0, remaining) : chunk);
}

/**
 * Spawn a local CLI process cleanly with stdin piping, timeout, and cancellation support.
 */
function quoteForCmd(arg) {
  if (/^[a-zA-Z0-9_./:@\\=-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

export function runProcess({
  executablePath,
  args = [],
  cwd,
  envOverrides = {},
  unsetEnv = [],
  stdinText = null,
  timeoutMs = 300_000,
  signal = null,
  onStdoutChunk = null,
  onStderrChunk = null
}) {
  return new Promise((resolve) => {
    const startTime = Date.now();
    const unwrapped = unwrapWindowsShim(executablePath);
    const { command, prefixArgs, extraEnv = {}, useCmdShell = false, cmdTarget = null } = unwrapped;
    const fullArgs = useCmdShell
      ? [...prefixArgs, `"${quoteForCmd(cmdTarget)}${args.length ? ' ' + args.map(quoteForCmd).join(' ') : ''}"`]
      : [...prefixArgs, ...args];

    if (signal?.aborted) {
      resolve({
        exitCode: -1,
        stdout: '',
        stderr: '',
        timedOut: false,
        cancelled: true,
        durationMs: 0,
        spawnedCommand: command,
        spawnedArgs: fullArgs
      });
      return;
    }

    const childEnv = { ...process.env };
    for (const key of unsetEnv) {
      delete childEnv[key];
    }
    for (const [k, v] of Object.entries({ ...extraEnv, ...envOverrides })) {
      if (v === undefined || v === null) {
        delete childEnv[k];
      } else {
        childEnv[k] = String(v);
      }
    }

    const spawnOpts = {
      cwd: cwd || process.cwd(),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: useCmdShell,
      detached: !IS_WINDOWS
    };

    let child;
    try {
      child = spawn(command, fullArgs, spawnOpts);
    } catch (err) {
      resolve({
        exitCode: -1,
        stdout: '',
        stderr: `Failed to spawn process: ${err.message}`,
        timedOut: false,
        cancelled: false,
        durationMs: Date.now() - startTime,
        spawnedCommand: command,
        spawnedArgs: fullArgs
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve({
        exitCode: exitCode ?? -1,
        stdout,
        stderr,
        timedOut,
        cancelled,
        durationMs: Date.now() - startTime,
        spawnedCommand: command,
        spawnedArgs: fullArgs
      });
    };

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killProcessTree(child);
          }, timeoutMs)
        : null;
    if (timer) timer.unref();

    const onAbort = () => {
      cancelled = true;
      killProcessTree(child);
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk) => {
      stdout = appendBounded(stdout, chunk);
      if (onStdoutChunk) onStdoutChunk(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderr = appendBounded(stderr, chunk);
      if (onStderrChunk) onStderrChunk(chunk);
    });

    child.on('error', (err) => {
      stderr = appendBounded(stderr, `\n[spawn error] ${err.message}`);
      finish(-1);
    });

    child.on('close', (code) => {
      finish(code);
    });

    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child exits before consuming stdin
      });
      child.stdin.end(String(stdinText), 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

/**
 * Quick version probe for health checks (short timeout).
 */
export async function probeVersion(executablePath, versionArgs = ['--version'], timeoutMs = 6000) {
  const res = await runProcess({
    executablePath,
    args: versionArgs,
    timeoutMs
  });
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const firstLine =
    combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !/^Active code page:/i.test(l)) || '';
  return {
    ok: res.exitCode === 0,
    version: firstLine.slice(0, 160),
    exitCode: res.exitCode
  };
}
