import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_STATE_DIR =
  process.env.LOCAL_SUBAGENTS_STATE_DIR || path.resolve(__dirname, '..', '..', '.state');
const MAX_SESSIONS = 100;
const MAX_JOBS = 50;
const TAIL_LIMIT = 4000;
const STREAM_FLUSH_MS = 250;
const CANCEL_POLL_MS = 500;

function trimTail(str, limit = TAIL_LIMIT) {
  if (!str) return '';
  return str.length > limit ? str.slice(-limit) : str;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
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
      atomicWriteJson(this.filePath, this.sessions);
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

function isProcessAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export class JobRegistry {
  constructor(stateDir = DEFAULT_STATE_DIR) {
    this.stateDir = stateDir;
    this.filePath = stateDir ? path.join(stateDir, 'jobs.json') : null;
    this.cancelDir = stateDir ? path.join(stateDir, 'cancel') : null;
    this.jobs = new Map();
    this._flushTimer = null;
    this._cancelTimer = null;
  }

  _serializeJob(job) {
    return {
      jobId: job.jobId,
      provider: job.provider,
      mode: job.mode,
      permissionMode: job.permissionMode,
      cwd: job.cwd,
      model: job.model,
      promptPreview: job.promptPreview,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: job.durationMs ?? null,
      sessionId: job.sessionId ?? null,
      ownerPid: job.ownerPid,
      stdoutTail: job.stdoutTail,
      stderrTail: job.stderrTail,
      error: job.error
    };
  }

  _loadExistingFromDisk() {
    if (!this.filePath) return [];
    try {
      if (!fs.existsSync(this.filePath)) return [];
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  _flushToDisk() {
    if (!this.filePath) return;
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    try {
      // Merge with jobs written by other live MCP server instances so parallel
      // Antigravity sessions all appear in the sidecar monitor together.
      const merged = new Map();
      for (const existing of this._loadExistingFromDisk()) {
        if (!existing?.jobId) continue;
        if (existing.ownerPid === process.pid) continue;
        if (
          (existing.status === 'running' || existing.status === 'cancelling') &&
          !isProcessAlive(existing.ownerPid)
        ) {
          existing.status = 'interrupted';
          existing.finishedAt = existing.finishedAt || new Date().toISOString();
          existing.error = existing.error || 'Owning MCP server process exited unexpectedly.';
        }
        merged.set(existing.jobId, existing);
      }
      for (const job of this.jobs.values()) {
        merged.set(job.jobId, this._serializeJob(job));
      }
      const list = Array.from(merged.values())
        .sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')))
        .slice(0, MAX_JOBS);
      atomicWriteJson(this.filePath, list);
    } catch {
      // Non-fatal: disk sync is best-effort
    }
  }

  _scheduleFlush() {
    if (!this.filePath || this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this._flushToDisk();
    }, STREAM_FLUSH_MS);
    this._flushTimer.unref?.();
  }

  _ensureCancelWatcher() {
    if (!this.cancelDir || this._cancelTimer) return;
    this._cancelTimer = setInterval(() => {
      let hasActive = false;
      for (const job of this.jobs.values()) {
        if (job.status === 'running') {
          hasActive = true;
          const marker = path.join(this.cancelDir, job.jobId);
          if (fs.existsSync(marker)) {
            try {
              fs.unlinkSync(marker);
            } catch {
              // ignore
            }
            this.cancel(job.jobId);
          }
        }
      }
      if (!hasActive && this._cancelTimer) {
        clearInterval(this._cancelTimer);
        this._cancelTimer = null;
      }
    }, CANCEL_POLL_MS);
    this._cancelTimer.unref?.();
  }

  create({ provider, cwd, model, promptPreview, mode = 'background', permissionMode = 'read_only' }) {
    const id = `${provider}-${crypto.randomBytes(4).toString('hex')}`;
    const abortController = new AbortController();
    const job = {
      jobId: id,
      provider,
      mode,
      permissionMode,
      cwd: cwd || process.cwd(),
      model: model || null,
      promptPreview: (promptPreview || '').replace(/\s+/g, ' ').trim().slice(0, 140),
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      durationMs: null,
      sessionId: null,
      ownerPid: process.pid,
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
    this._flushToDisk();
    this._ensureCancelWatcher();
    return job;
  }

  appendStdout(jobId, chunk) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.stdoutTail = trimTail(job.stdoutTail + chunk);
    this._scheduleFlush();
  }

  appendStderr(jobId, chunk) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.stderrTail = trimTail(job.stderrTail + chunk);
    this._scheduleFlush();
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
    job.durationMs = result.durationMs ?? null;
    job.sessionId = result.sessionId ?? null;
    job.result = result;
    if (!result.ok && result.error) {
      job.error = result.error;
    }
    this._flushToDisk();
    job._resolveDone?.(job);
  }

  fail(jobId, errorMessage) {
    const job = this.jobs.get(jobId);
    if (!job) return;
    job.status = 'failed';
    job.finishedAt = new Date().toISOString();
    job.error = errorMessage;
    this._flushToDisk();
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
    this._flushToDisk();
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
      ...this._serializeJob(job),
      result: job.result
    };
  }

  listSummary() {
    return Array.from(this.jobs.values()).map((j) => ({
      jobId: j.jobId,
      provider: j.provider,
      mode: j.mode,
      permissionMode: j.permissionMode,
      status: j.status,
      startedAt: j.startedAt,
      finishedAt: j.finishedAt,
      durationMs: j.durationMs,
      sessionId: j.sessionId,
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
