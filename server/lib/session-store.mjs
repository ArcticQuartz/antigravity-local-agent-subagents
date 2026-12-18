import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STATE_DIR =
  process.env.LOCAL_SUBAGENTS_STATE_DIR || path.resolve(__dirname, '..', '..', '.state');
const MAX_SESSIONS = 100;
const MAX_JOBS = 50;
const TAIL_LIMIT = 4000;

function trimTail(str, limit = TAIL_LIMIT) {
  if (!str) return '';
  return str.length > limit ? str.slice(-limit) : str;
}

export class SessionStore {
  constructor(stateDir = DEFAULT_STATE_DIR) {
    this.stateDir = stateDir;
    this.filePath = path.join(stateDir, 'sessions.json');
    this.sessions = this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _save() {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.sessions, null, 2), 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Non-fatal: session persistence is best-effort
    }
  }

  upsert({ provider, sessionId, cwd, model, promptPreview, status }) {
    if (!sessionId) return null;
    const now = new Date().toISOString();
    const existingIdx = this.sessions.findIndex(
      (s) => s.provider === provider && s.sessionId === sessionId
    );
    const preview = (promptPreview || '').replace(/\s+/g, ' ').trim().slice(0, 140);

    let record;
    if (existingIdx >= 0) {
      const prev = this.sessions[existingIdx];
      record = {
        ...prev,
        cwd: cwd || prev.cwd,
        model: model || prev.model,
        lastPrompt: preview || prev.lastPrompt,
        lastStatus: status || prev.lastStatus,
        turnCount: (prev.turnCount || 1) + 1,
        updatedAt: now
      };
      this.sessions.splice(existingIdx, 1);
    } else {
      record = {
        provider,
        sessionId,
        cwd: cwd || process.cwd(),
        model: model || null,
        title: preview || '(untitled)',
        lastPrompt: preview || '',
        lastStatus: status || 'ok',
        turnCount: 1,
        createdAt: now,
        updatedAt: now
      };
    }

    this.sessions.unshift(record);
    if (this.sessions.length > MAX_SESSIONS) {
      this.sessions.length = MAX_SESSIONS;
    }
    this._save();
    return record;
  }

  list({ provider, limit = 20 } = {}) {
    const filtered = provider
      ? this.sessions.filter((s) => s.provider === provider)
      : this.sessions;
    return filtered.slice(0, Math.max(1, Math.min(limit, MAX_SESSIONS)));
  }
}

export class JobRegistry {
  constructor() {
    this.jobs = new Map();
  }

  create({ provider, cwd, model, promptPreview }) {
    const id = `${provider}-${crypto.randomBytes(4).toString('hex')}`;
    const abortController = new AbortController();
    const job = {
      jobId: id,
      provider,
      cwd: cwd || process.cwd(),
      model: model || null,
      promptPreview: (promptPreview || '').replace(/\s+/g, ' ').trim().slice(0, 140),
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      stdoutTail: '',
      stderrTail: '',
      result: null,
      error: null,
      _abortController: abortController,
      _donePromise: null,
      _resolveDone: null
    };
    job._donePromise = new Promise((resolve) => {
      job._resolveDone = resolve;
    });

    this.jobs.set(id, job);
    this._prune();
    return job;
  }

  appendStdout(jobId, chunk) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.stdoutTail = trimTail(job.stdoutTail + chunk);
  }

  appendStderr(jobId, chunk) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.stderrTail = trimTail(job.stderrTail + chunk);
  }

  complete(jobId, result) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.status = result.cancelled
      ? 'cancelled'
      : result.timedOut
        ? 'timed_out'
        : result.ok
          ? 'completed'
          : 'failed';
    job.finishedAt = new Date().toISOString();
    job.result = result;
    if (!result.ok && result.error) {
      job.error = result.error;
    }
    job._resolveDone?.(job);
  }

  fail(jobId, errorMessage) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.status = 'failed';
    job.finishedAt = new Date().toISOString();
    job.error = errorMessage;
    job._resolveDone?.(job);
  }

  cancel(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return { found: false };
    if (job.status !== 'running') {
      return { found: true, cancelled: false, status: job.status };
    }
    job._abortController.abort();
    job.status = 'cancelling';
    return { found: true, cancelled: true, status: job.status };
  }

  async waitFor(jobId, waitSeconds = 0) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if ((job.status === 'running' || job.status === 'cancelling') && waitSeconds > 0) {
      await Promise.race([
        job._donePromise,
        new Promise((r) => setTimeout(r, Math.min(waitSeconds, 120) * 1000).unref())
      ]);
    }
    return this.snapshot(jobId);
  }

  snapshot(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return {
      jobId: job.jobId,
      provider: job.provider,
      cwd: job.cwd,
      model: job.model,
      promptPreview: job.promptPreview,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      stdoutTail: job.stdoutTail,
      stderrTail: job.stderrTail,
      result: job.result,
      error: job.error
    };
  }

  listSummary() {
    return Array.from(this.jobs.values()).map((j) => ({
      jobId: j.jobId,
      provider: j.provider,
      status: j.status,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
      promptPreview: j.promptPreview
    }));
  }

  _prune() {
    if (this.jobs.size <= MAX_JOBS) return;
    for (const [id, job] of this.jobs.entries()) {
      if (job.status !== 'running') {
        this.jobs.delete(id);
        if (this.jobs.size <= MAX_JOBS) break;
      }
    }
  }
}
