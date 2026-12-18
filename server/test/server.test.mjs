import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SubagentOrchestrator } from '../lib/orchestrator.mjs';
import { unwrapWindowsShim } from '../lib/process-runner.mjs';
import { claudeProvider } from '../lib/providers/claude.mjs';
import { codexProvider } from '../lib/providers/codex.mjs';
import { deepseekProvider } from '../lib/providers/deepseek.mjs';
import { JobRegistry, SessionStore } from '../lib/session-store.mjs';
import { createMonitorServer } from '../../sidecars/subagent_monitor/main.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ENTRY = path.resolve(__dirname, '..', 'index.mjs');

function createMockCliScript(tempDir, name, jsBody) {
  const jsPath = path.join(tempDir, `${name}.mjs`);
  const scriptContent = `#!/usr/bin/env node\n${jsBody.trimStart()}`;
  fs.writeFileSync(jsPath, scriptContent, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(tempDir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@ECHO off\r\nSET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\${name}.mjs" %*\r\n`,
      'utf8'
    );
    return cmdPath;
  }
  fs.chmodSync(jsPath, 0o755);
  return jsPath;
}

async function removeDirSafe(dirPath) {
  for (let i = 0; i < 15; i++) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if ((err.code === 'EPERM' || err.code === 'EBUSY') && i < 14) {
        await new Promise((r) => setTimeout(r, 120));
        continue;
      }
      throw err;
    }
  }
}

describe('Windows shim unwrapper', () => {
  it('unwraps npm-style node .cmd shims to direct node + script invocation', () => {
    if (process.platform !== 'win32') return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'las-shim-'));
    try {
      const targetJs = path.join(tmp, 'cli.mjs');
      fs.writeFileSync(targetJs, 'console.log("ok");\n', 'utf8');
      const cmdPath = path.join(tmp, 'tool.cmd');
      fs.writeFileSync(cmdPath, `@ECHO off\r\n"%_prog%"  "%dp0%\\cli.mjs" %*\r\n`, 'utf8');

      const unwrapped = unwrapWindowsShim(cmdPath);
      assert.equal(unwrapped.command, process.execPath);
      assert.deepEqual(unwrapped.prefixArgs, [targetJs]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});

describe('Provider output parsing & orchestration with mock CLIs', () => {
  it('delegates to mock Claude, Codex, and DeepSeek CLIs (sync, resume, parallel, background, cancel)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'las-mock-'));
    const stateDir = path.join(tmp, 'state');

    try {
      const mockClaude = createMockCliScript(
        tmp,
        'mock-claude',
        `
        let stdin = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (c) => (stdin += c));
        process.stdin.on('end', () => {
          const args = process.argv.slice(2);
          if (args.includes('--version')) {
            console.log('2.1.322 (Mock Claude)');
            process.exit(0);
          }
          const resumeIdx = args.indexOf('--resume');
          const sid = resumeIdx >= 0 ? args[resumeIdx + 1] : 'claude-sess-001';
          console.log(JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'CLAUDE_OK:' + stdin.trim() + ' | args=' + args.join(' '),
            session_id: sid,
            num_turns: 2,
            total_cost_usd: 0.012
          }));
        });
        `
      );

      const mockCodex = createMockCliScript(
        tmp,
        'mock-codex',
        `
        let stdin = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (c) => (stdin += c));
        process.stdin.on('end', () => {
          const args = process.argv.slice(2);
          if (args.includes('--version')) {
            console.log('codex-cli 0.179.0');
            process.exit(0);
          }
          const isResume = args[0] === 'exec' && args[1] === 'resume';
          const tid = isResume ? args[2] : 'codex-thread-999';
          console.log(JSON.stringify({ type: 'thread.started', thread_id: tid }));
          console.log(JSON.stringify({
            type: 'item.completed',
            item: { type: 'agent_message', text: 'CODEX_OK:' + stdin.trim() }
          }));
          console.log(JSON.stringify({
            type: 'turn.completed',
            usage: { input_tokens: 120, output_tokens: 45 }
          }));
        });
        `
      );

      // Mock DeepSeek that rejects --mode on first attempt to verify automatic flag fallback,
      // and supports --sleep for background job cancellation tests.
      const mockDsh = createMockCliScript(
        tmp,
        'mock-dsh',
        `
        let stdin = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', (c) => (stdin += c));
        process.stdin.on('end', () => {
          const args = process.argv.slice(2);
          if (args.includes('--version')) {
            console.log('dsh 0.3.0-rc.4');
            process.exit(0);
          }
          if (args.includes('--permission-mode')) {
            console.error('error: unknown option --permission-mode');
            process.exit(1);
          }
          if (args.includes('--sleep')) {
            setTimeout(() => {
              console.log('DSH_SLOW_DONE');
              process.exit(0);
            }, 15000);
            return;
          }
          console.error('dsh: reasoning: thinking step 1\\nthinking step 2');
          console.error('session-abc12345-6789');
          console.log('DSH_OK:' + stdin.trim());
        });
        `
      );

      process.env.CLAUDE_CLI_PATH = mockClaude;
      process.env.CODEX_CLI_PATH = mockCodex;
      process.env.DSH_CLI_PATH = mockDsh;

      const orchestrator = new SubagentOrchestrator({
        sessionStore: new SessionStore(stateDir),
        jobRegistry: new JobRegistry(stateDir)
      });

      // 1. Health check
      const health = await orchestrator.checkHealth();
      assert.equal(health.providers.length, 3);
      assert.ok(health.providers.every((p) => p.available));

      // 2. Claude sync + resume
      const claudeRes = await orchestrator.delegateTask({
        provider: 'claude',
        prompt: 'Analyze main.js',
        cwd: tmp,
        permission_mode: 'read_only',
        effort: 'medium'
      });
      assert.equal(claudeRes.ok, true);
      assert.equal(claudeRes.sessionId, 'claude-sess-001');
      assert.match(claudeRes.text, /CLAUDE_OK:Analyze main\.js/);
      assert.equal(claudeRes.metadata.totalCostUsd, 0.012);

      // 3. Codex sync + resume
      const codexRes = await orchestrator.delegateTask({
        provider: 'codex',
        prompt: 'Review diff',
        cwd: tmp,
        permission_mode: 'workspace_write'
      });
      assert.equal(codexRes.ok, true);
      assert.equal(codexRes.sessionId, 'codex-thread-999');
      assert.equal(codexRes.text, 'CODEX_OK:Review diff');
      assert.deepEqual(codexRes.metadata.usage, { input_tokens: 120, output_tokens: 45 });

      const codexResume = await orchestrator.delegateTask({
        provider: 'codex',
        prompt: 'Follow-up question',
        cwd: tmp,
        session_id: 'codex-thread-999'
      });
      assert.equal(codexResume.ok, true);
      assert.equal(codexResume.sessionId, 'codex-thread-999');

      // 4. DeepSeek sync with automatic fallback on unsupported --mode + reasoning extraction
      const dshRes = await orchestrator.delegateTask({
        provider: 'deepseek',
        prompt: 'Solve puzzle',
        cwd: tmp,
        permission_mode: 'read_only'
      });
      assert.equal(dshRes.ok, true);
      assert.equal(dshRes.text, 'DSH_OK:Solve puzzle');
      assert.match(dshRes.reasoning, /thinking step 1/);
      assert.equal(dshRes.sessionId, 'session-abc12345-6789');

      // 5. Parallel delegation across all 3
      const parallelRes = await orchestrator.delegateParallel(
        [
          { label: 'claude-rev', provider: 'claude', prompt: 'P1' },
          { label: 'codex-rev', provider: 'codex', prompt: 'P2' },
          { label: 'dsh-rev', provider: 'deepseek', prompt: 'P3' }
        ],
        tmp
      );
      assert.equal(parallelRes.total, 3);
      assert.equal(parallelRes.succeeded, 3);
      assert.equal(parallelRes.failed, 0);

      // 6. Session persistence
      const sessions = orchestrator.listSessions({ limit: 10 });
      assert.ok(sessions.sessions.length >= 3);

      // 7. Background job + cancel
      const bg = await orchestrator.delegateTask({
        provider: 'deepseek',
        prompt: 'Long task',
        cwd: tmp,
        background: true,
        extra_args: ['--sleep']
      });
      assert.equal(bg.mode, 'background');
      assert.equal(bg.status, 'running');

      await new Promise((r) => setTimeout(r, 150));
      const cancelRes = orchestrator.cancelJob(bg.jobId);
      assert.equal(cancelRes.cancelled, true);

      const finalSnap = await orchestrator.getJobStatus(bg.jobId, 5);
      assert.equal(finalSnap.status, 'cancelled');
    } finally {
      delete process.env.CLAUDE_CLI_PATH;
      delete process.env.CODEX_CLI_PATH;
      delete process.env.DSH_CLI_PATH;
      await removeDirSafe(tmp);
    }
  });
});

describe('MCP stdio protocol end-to-end integration', () => {
  it('starts MCP server over stdio, lists all 6 tools, and runs live agent_health', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_ENTRY]
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });

    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'agent_health',
        'cancel_job',
        'delegate_parallel',
        'delegate_task',
        'get_job_status',
        'list_sessions'
      ]);

      const healthResp = await client.callTool({ name: 'agent_health', arguments: {} });
      assert.equal(healthResp.isError, false);
      const data = JSON.parse(healthResp.content[0].text);
      assert.equal(data.providers.length, 3);
      const claudeStatus = data.providers.find((p) => p.provider === 'claude');
      assert.ok(claudeStatus, 'Claude provider entry should exist in agent_health');
      assert.equal(typeof claudeStatus.available, 'boolean');
      assert.ok(claudeStatus.installHint);
    } finally {
      await client.close();
    }
  });
});

describe('Subagent Monitor sidecar backend', () => {
  it('serves UI, tracks live job counts + native transcript, enforces token, and writes cancel markers', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'las-monitor-'));
    const stateDir = path.join(tmp, 'state');
    const appDataDir = path.join(tmp, 'appdata');
    const convId = '11111111-2222-3333-4444-555555555555';
    const logDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(logDir, { recursive: true });

    fs.writeFileSync(
      path.join(stateDir, 'jobs.json'),
      JSON.stringify([
        {
          jobId: 'claude-aaaa1111',
          provider: 'claude',
          mode: 'sync',
          permissionMode: 'read_only',
          promptPreview: 'Review auth module',
          status: 'running',
          startedAt: new Date().toISOString(),
          finishedAt: null,
          ownerPid: process.pid,
          stdoutTail: 'Analyzing...',
          stderrTail: ''
        },
        {
          jobId: 'codex-bbbb2222',
          provider: 'codex',
          mode: 'background',
          permissionMode: 'workspace_write',
          promptPreview: 'Write unit tests',
          status: 'completed',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          ownerPid: process.pid,
          stdoutTail: 'Done',
          stderrTail: ''
        }
      ]),
      'utf8'
    );

    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 3,
        created_at: '2026-12-19T00:00:00Z',
        tool_calls: [
          {
            name: 'invoke_subagent',
            args: { Role: 'Codebase Researcher', TypeName: 'research' }
          }
        ]
      }) + '\n',
      'utf8'
    );

    const server = createMonitorServer({
      stateDir,
      token: 'secret-tok',
      defaultConversationId: convId,
      appDataDir
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    try {
      const htmlRes = await fetch(`${base}/?token=secret-tok`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /Local Subagents/);
      assert.match(html, /window\.__SUBAGENT_MONITOR__/);

      const stateRes = await fetch(`${base}/api/state`);
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json();
      assert.equal(state.counts.totalActive, 1);
      assert.equal(state.counts.claudeActive, 1);
      assert.equal(state.counts.codexActive, 0);
      assert.equal(state.counts.completed, 1);
      assert.equal(state.counts.nativeDispatched, 1);
      assert.equal(state.native.items[0].role, 'Codebase Researcher');

      // Unauthorized cancel rejected
      const unauthRes = await fetch(`${base}/api/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: 'claude-aaaa1111' })
      });
      assert.equal(unauthRes.status, 401);

      // Authorized cancel writes marker file
      const cancelRes = await fetch(`${base}/api/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Sidecar-Token': 'secret-tok'
        },
        body: JSON.stringify({ jobId: 'claude-aaaa1111' })
      });
      assert.equal(cancelRes.status, 200);
      assert.equal(fs.existsSync(path.join(stateDir, 'cancel', 'claude-aaaa1111')), true);

      // Clear finished keeps only active running job
      const clearRes = await fetch(`${base}/api/clear-finished`, {
        method: 'POST',
        headers: { 'X-Sidecar-Token': 'secret-tok' }
      });
      assert.equal(clearRes.status, 200);
      const clearData = await clearRes.json();
      assert.equal(clearData.removed, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await removeDirSafe(tmp);
    }
  });
});
