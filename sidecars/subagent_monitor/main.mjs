import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_STATE_DIR =
  process.env.LOCAL_SUBAGENTS_STATE_DIR || path.join(PLUGIN_ROOT, '.state');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) || 0;
const AUTH_TOKEN = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '';
const JOB_ID_RE = /^[a-z]+-[0-9a-f]{4,16}$/i;
const CONV_ID_RE = /^[0-9a-f-]{8,}$/i;
const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
const ACTIVE_STATUSES = new Set(['running', 'cancelling']);

const STATIC_FILES = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8']
};

function isProcessAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readJsonArraySafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function resolveAppDataDir() {
  const fromEnv = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (fromEnv) return fromEnv;
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

function readNativeSubagents(convId, appDataDir = resolveAppDataDir()) {
  if (!convId || !CONV_ID_RE.test(convId)) {
    return { supported: false, conversationId: convId || null, total: 0, items: [] };
  }
  const brainRoot = path.resolve(appDataDir, 'brain');
  const transcriptPath = path.resolve(
    brainRoot,
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (!transcriptPath.startsWith(brainRoot + path.sep) || !fs.existsSync(transcriptPath)) {
    return { supported: true, conversationId: convId, total: 0, items: [] };
  }

  let content = '';
  try {
    const stat = fs.statSync(transcriptPath);
    const start = Math.max(0, stat.size - MAX_TRANSCRIPT_BYTES);
    const fd = fs.openSync(transcriptPath, 'r');
    try {
      const length = stat.size - start;
      const buf = Buffer.alloc(length);
      fs.readSync(fd, buf, 0, length, start);
      content = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (start > 0) {
      const nl = content.indexOf('\n');
      content = nl >= 0 ? content.slice(nl + 1) : '';
    }
  } catch {
    return { supported: false, conversationId: convId, total: 0, items: [] };
  }

  const items = [];
  const byId = new Map();
  const lines = content.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }

    // Best-effort extraction across Antigravity transcript schemas
    const rawStr = trimmed;
    if (entry.type === 'tool_call' || entry.toolName === 'invoke_subagent' || rawStr.includes('"invoke_subagent"')) {
      const calls = Array.isArray(entry.tool_calls)
        ? entry.tool_calls
        : entry.name === 'invoke_subagent' || entry.toolName === 'invoke_subagent'
          ? [entry]
          : [];
      for (let idx = 0; idx < calls.length; idx++) {
        const call = calls[idx];
        const name = call.name || call.toolName || call.function?.name;
        if (name !== 'invoke_subagent') continue;
        let args = call.args || call.arguments || call.input || {};
        if (typeof args === 'string') {
          try {
            args = JSON.parse(args);
          } catch {
            args = {};
          }
        }
        const id =
          call.id ||
          call.callId ||
          (entry.step_index !== undefined ? `step-${entry.step_index}-${idx}` : `native-${items.length + 1}`);
        const item = {
          id,
          role: args.Role || args.role || 'Subagent',
          typeName: args.TypeName || args.typeName || 'self',
          timestamp: entry.created_at || entry.timestamp || null,
          status: 'dispatched'
        };
        if (!byId.has(id)) {
          byId.set(id, item);
          items.push(item);
        }
      }
    }
  }

  return {
    supported: true,
    conversationId: convId,
    total: items.length,
    items: items.slice(-20).reverse()
  };
}

export function buildSnapshot({
  stateDir = DEFAULT_STATE_DIR,
  conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '',
  appDataDir = resolveAppDataDir()
} = {}) {
  const jobsFile = path.join(stateDir, 'jobs.json');
  const sessionsFile = path.join(stateDir, 'sessions.json');

  const rawJobs = readJsonArraySafe(jobsFile);
  const jobs = rawJobs.map((j) => {
    const copy = { ...j };
    if (ACTIVE_STATUSES.has(copy.status) && copy.ownerPid && !isProcessAlive(copy.ownerPid)) {
      copy.status = 'interrupted';
      copy.finishedAt = copy.finishedAt || new Date().toISOString();
      copy.error = copy.error || 'Owning MCP server process is no longer running.';
    }
    return copy;
  });

  const sessions = readJsonArraySafe(sessionsFile);
  const native = readNativeSubagents(conversationId, appDataDir);

  let claudeActive = 0;
  let codexActive = 0;
  let deepseekActive = 0;
  let completed = 0;
  let failed = 0;

  for (const job of jobs) {
    if (ACTIVE_STATUSES.has(job.status)) {
      if (job.provider === 'claude') claudeActive++;
      else if (job.provider === 'codex') codexActive++;
      else if (job.provider === 'deepseek') deepseekActive++;
    } else if (job.status === 'completed') {
      completed++;
    } else if (job.status === 'failed' || job.status === 'timed_out' || job.status === 'interrupted') {
      failed++;
    }
  }

  const externalActive = claudeActive + codexActive + deepseekActive;

  return {
    updatedAt: new Date().toISOString(),
    conversationId: conversationId || null,
    counts: {
      totalActive: externalActive,
      externalActive,
      nativeDispatched: native.total,
      claudeActive,
      codexActive,
      deepseekActive,
      completed,
      failed,
      totalJobs: jobs.length,
      totalSessions: sessions.length
    },
    jobs,
    sessions,
    native
  };
}

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function injectHtmlContext(html, token, conversationId) {
  const ctx = JSON.stringify({
    token: token || '',
    conversationId: conversationId || ''
  }).replace(/</g, '\\u003c');

  const queryParts = [];
  if (token) queryParts.push(`token=${encodeURIComponent(token)}`);
  if (conversationId) queryParts.push(`conversationId=${encodeURIComponent(conversationId)}`);
  const qs = queryParts.join('&');

  let out = html;
  if (qs) {
    out = out.replace(/\b(href|src)=(["'])(\/[^"'\s>]*)\2/g, (m, attr, quote, url) => {
      if (url.startsWith('//')) return m;
      const sep = url.includes('?') ? '&' : '?';
      return `${attr}=${quote}${url}${sep}${qs}${quote}`;
    });
  }
  const scriptTag = `<script>window.__SUBAGENT_MONITOR__ = ${ctx};</script>`;
  if (out.includes('</head>')) {
    out = out.replace('</head>', `  ${scriptTag}\n</head>`);
  } else {
    out = `${scriptTag}\n${out}`;
  }
  return out;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache'
  });
  res.end(JSON.stringify(payload));
}

function checkToken(req, url, token) {
  if (!token) return true;
  const headerToken = req.headers['x-sidecar-token'];
  const queryToken = url.searchParams.get('token');
  return headerToken === token || queryToken === token;
}

export function createMonitorServer({
  stateDir = DEFAULT_STATE_DIR,
  token = AUTH_TOKEN,
  defaultConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '',
  appDataDir = resolveAppDataDir()
} = {}) {
  const sseClients = new Map(); // res -> convId
  let lastPayloadByConv = new Map();
  let broadcastTimer = null;

  const broadcast = () => {
    if (sseClients.size === 0) return;
    for (const [res, convId] of sseClients.entries()) {
      if (res.writableEnded || res.destroyed) {
        sseClients.delete(res);
        continue;
      }
      const snap = buildSnapshot({ stateDir, conversationId: convId, appDataDir });
      const key = JSON.stringify({ counts: snap.counts, jobs: snap.jobs, sessions: snap.sessions, native: snap.native });
      if (lastPayloadByConv.get(res) === key) continue;
      lastPayloadByConv.set(res, key);
      try {
        res.write(`data: ${JSON.stringify(snap)}\n\n`);
      } catch {
        sseClients.delete(res);
        lastPayloadByConv.delete(res);
      }
    }
  };

  // Watch state directory (best-effort) + periodic heartbeat for live reconciliation
  let watcher = null;
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    watcher = fs.watch(stateDir, () => {
      if (broadcastTimer) return;
      broadcastTimer = setTimeout(() => {
        broadcastTimer = null;
        broadcast();
      }, 150);
      broadcastTimer.unref?.();
    });
  } catch {
    watcher = null;
  }

  const pollTimer = setInterval(broadcast, 1200);
  pollTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Sidecar-Token');

    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${DEFAULT_HOST}`);
    const pathname = url.pathname || '/';
    const convId = url.searchParams.get('conversationId')?.trim() || defaultConversationId;

    if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      try {
        const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
        const effectiveToken = url.searchParams.get('token')?.trim() || token;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(injectHtmlContext(html, effectiveToken, convId));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Failed to load index.html: ${escapeHtmlAttr(err.message)}`);
      }
      return;
    }

    if (method === 'GET' && STATIC_FILES[pathname]) {
      const [fileName, contentType] = STATIC_FILES[pathname];
      try {
        const body = fs.readFileSync(path.join(__dirname, fileName), 'utf8');
        res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
        res.end(body);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
      }
      return;
    }

    if (method === 'GET' && pathname === '/api/state') {
      const snap = buildSnapshot({ stateDir, conversationId: convId, appDataDir });
      sendJson(res, 200, snap);
      return;
    }

    if (method === 'GET' && pathname === '/api/events') {
      res.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      const initial = buildSnapshot({ stateDir, conversationId: convId, appDataDir });
      sseClients.set(res, convId);
      lastPayloadByConv.set(
        res,
        JSON.stringify({
          counts: initial.counts,
          jobs: initial.jobs,
          sessions: initial.sessions,
          native: initial.native
        })
      );
      res.write(`data: ${JSON.stringify(initial)}\n\n`);

      const cleanup = () => {
        sseClients.delete(res);
        lastPayloadByConv.delete(res);
      };
      req.once('close', cleanup);
      res.once('error', cleanup);
      return;
    }

    if (method === 'POST' && !checkToken(req, url, token)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }

    if (method === 'POST' && pathname === '/api/cancel') {
      const body = await readJsonBody(req);
      const jobId = String(body.jobId || '').trim();
      if (!JOB_ID_RE.test(jobId)) {
        sendJson(res, 400, { ok: false, error: 'Invalid jobId' });
        return;
      }
      try {
        const cancelDir = path.join(stateDir, 'cancel');
        fs.mkdirSync(cancelDir, { recursive: true });
        fs.writeFileSync(path.join(cancelDir, jobId), new Date().toISOString(), 'utf8');
        sendJson(res, 200, { ok: true, jobId, status: 'cancel_requested' });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    if (method === 'POST' && pathname === '/api/clear-finished') {
      try {
        const jobsFile = path.join(stateDir, 'jobs.json');
        const current = readJsonArraySafe(jobsFile);
        const remaining = current.filter(
          (j) => ACTIVE_STATUSES.has(j.status) && (!j.ownerPid || isProcessAlive(j.ownerPid))
        );
        fs.mkdirSync(stateDir, { recursive: true });
        const tmp = `${jobsFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(remaining, null, 2), 'utf8');
        fs.renameSync(tmp, jobsFile);
        broadcast();
        sendJson(res, 200, { ok: true, removed: current.length - remaining.length });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not Found' });
  });

  server.on('close', () => {
    clearInterval(pollTimer);
    if (broadcastTimer) clearTimeout(broadcastTimer);
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // ignore
      }
    }
    for (const res of sseClients.keys()) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    lastPayloadByConv.clear();
  });

  return server;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  const server = createMonitorServer();
  server.listen(DEFAULT_PORT, DEFAULT_HOST, () => {
    const addr = server.address();
    console.log(`[subagent-monitor] listening on http://${DEFAULT_HOST}:${addr.port}`);
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
