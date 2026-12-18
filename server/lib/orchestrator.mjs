import fs from 'node:fs';
import path from 'node:path';
import { runProcess } from './process-runner.mjs';
import { claudeProvider } from './providers/claude.mjs';
import { codexProvider } from './providers/codex.mjs';
import { deepseekProvider } from './providers/deepseek.mjs';
import { JobRegistry, SessionStore } from './session-store.mjs';

const PROVIDERS = {
  claude: claudeProvider,
  codex: codexProvider,
  deepseek: deepseekProvider
};

const DEFAULT_TIMEOUT_SECONDS = Number(process.env.LOCAL_SUBAGENTS_DEFAULT_TIMEOUT) || 300;
const MAX_TIMEOUT_SECONDS = 1800;

function resolveWorkingDir(cwd) {
  const target = cwd ? path.resolve(cwd) : process.cwd();
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    throw new Error(`Working directory does not exist or is not a directory: ${target}`);
  }
  return target;
}

export class SubagentOrchestrator {
  constructor({ sessionStore, jobRegistry, providers } = {}) {
    this.sessionStore = sessionStore || new SessionStore();
    this.jobRegistry = jobRegistry || new JobRegistry(this.sessionStore.stateDir);
    this.providers = providers || PROVIDERS;
  }

  getProvider(providerId) {
    const provider = this.providers[providerId];
    if (!provider) {
      throw new Error(
        `Unsupported provider "${providerId}". Supported providers: ${Object.keys(this.providers).join(', ')}`
      );
    }
    return provider;
  }

  async checkHealth(providerId = null) {
    const targets = providerId
      ? [this.getProvider(providerId)]
      : Object.values(this.providers);

    const results = await Promise.all(targets.map((p) => p.checkHealth()));
    return {
      platform: process.platform,
      nodeVersion: process.version,
      providers: results,
      activeJobs: this.jobRegistry.listSummary().filter((j) => j.status === 'running'),
      recentSessionCount: this.sessionStore.list({ limit: 100 }).length
    };
  }

  async _executeProvider(provider, params, { signal = null, onStdout = null, onStderr = null } = {}) {
    const cwd = resolveWorkingDir(params.cwd);
    const timeoutSeconds = Math.max(
      10,
      Math.min(params.timeout_seconds || DEFAULT_TIMEOUT_SECONDS, MAX_TIMEOUT_SECONDS)
    );
    const timeoutMs = timeoutSeconds * 1000;

    let invocation = provider.buildInvocation({ ...params, cwd });
    let runResult = await runProcess({
      executablePath: invocation.executablePath,
      args: invocation.args,
      cwd,
      envOverrides: invocation.envOverrides,
      unsetEnv: invocation.unsetEnv,
      stdinText: invocation.stdinText,
      timeoutMs,
      signal,
      onStdoutChunk: onStdout,
      onStderrChunk: onStderr
    });

    // Forward-compatibility retry for preview CLIs (e.g., deepseek-harness) if optional flag unsupported
    if (
      !signal?.aborted &&
      typeof provider.shouldRetryWithoutOptionalFlags === 'function' &&
      provider.shouldRetryWithoutOptionalFlags(runResult)
    ) {
      invocation = provider.buildInvocation({ ...params, cwd }, { omitOptionalFlags: true });
      runResult = await runProcess({
        executablePath: invocation.executablePath,
        args: invocation.args,
        cwd,
        envOverrides: invocation.envOverrides,
        unsetEnv: invocation.unsetEnv,
        stdinText: invocation.stdinText,
        timeoutMs,
        signal,
        onStdoutChunk: onStdout,
        onStderrChunk: onStderr
      });
    }

    const parsed = provider.parseOutput(runResult, { ...params, cwd });

    if (parsed.sessionId) {
      this.sessionStore.upsert({
        provider: provider.id,
        sessionId: parsed.sessionId,
        cwd,
        model: params.model || null,
        promptPreview: params.prompt,
        status: parsed.ok ? 'ok' : 'error'
      });
    }

    return parsed;
  }

  async delegateTask(params) {
    const provider = this.getProvider(params.provider);
    const cwd = resolveWorkingDir(params.cwd);
    const permissionMode = params.permission_mode || 'read_only';

    // Validate executable upfront before creating a tracked job entry
    provider.buildInvocation({ ...params, cwd });

    const job = this.jobRegistry.create({
      provider: provider.id,
      cwd,
      model: params.model || null,
      promptPreview: params.prompt,
      mode: params.background ? 'background' : 'sync',
      permissionMode
    });

    const execution = this._executeProvider(
      provider,
      { ...params, cwd },
      {
        signal: job._abortController.signal,
        onStdout: (chunk) => this.jobRegistry.appendStdout(job.jobId, chunk),
        onStderr: (chunk) => this.jobRegistry.appendStderr(job.jobId, chunk)
      }
    )
      .then((result) => {
        this.jobRegistry.complete(job.jobId, result);
        return result;
      })
      .catch((err) => {
        this.jobRegistry.fail(job.jobId, err.message);
        throw err;
      });

    if (params.background) {
      execution.catch(() => {
        // Error is already persisted on the job record
      });
      return {
        mode: 'background',
        jobId: job.jobId,
        provider: provider.id,
        status: 'running',
        startedAt: job.startedAt,
        hint: 'Use get_job_status(job_id, wait_seconds) to poll or wait for completion, or cancel_job(job_id) to stop.'
      };
    }

    const result = await execution;
    return {
      mode: 'sync',
      jobId: job.jobId,
      ...result
    };
  }

  async delegateParallel(tasks, defaultCwd = null) {
    const settled = await Promise.all(
      tasks.map(async (task, index) => {
        const label = task.label || `${task.provider}#${index + 1}`;
        try {
          const res = await this.delegateTask({
            ...task,
            cwd: task.cwd || defaultCwd || undefined,
            background: false
          });
          return { label, ...res };
        } catch (err) {
          return {
            label,
            ok: false,
            provider: task.provider,
            sessionId: task.session_id || null,
            text: '',
            error: err.message
          };
        }
      })
    );

    const succeeded = settled.filter((r) => r.ok).length;
    return {
      total: settled.length,
      succeeded,
      failed: settled.length - succeeded,
      results: settled
    };
  }

  async getJobStatus(jobId, waitSeconds = 0) {
    const snap = await this.jobRegistry.waitFor(jobId, waitSeconds);
    if (!snap) {
      throw new Error(`Job not found: ${jobId}`);
    }
    return snap;
  }

  cancelJob(jobId) {
    const res = this.jobRegistry.cancel(jobId);
    if (!res.found) {
      throw new Error(`Job not found: ${jobId}`);
    }
    return { jobId, ...res };
  }

  listSessions({ provider, limit } = {}) {
    return {
      sessions: this.sessionStore.list({ provider, limit }),
      jobs: this.jobRegistry.listSummary()
    };
  }
}
