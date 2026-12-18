(function () {
  const ctx = window.__SUBAGENT_MONITOR__ || { token: '', conversationId: '' };
  const ACTIVE_STATUSES = new Set(['running', 'cancelling']);

  let currentTab = 'active';
  let latestState = null;
  let expandedJobs = new Set();

  const elStatusDot = document.getElementById('statusDot');
  const elActiveBadge = document.getElementById('activeBadge');
  const elConnMeta = document.getElementById('connMeta');
  const elCountClaude = document.getElementById('countClaude');
  const elCountCodex = document.getElementById('countCodex');
  const elCountDeepseek = document.getElementById('countDeepseek');
  const elCountNative = document.getElementById('countNative');
  const elTabActiveCount = document.getElementById('tabActiveCount');
  const elTabHistoryCount = document.getElementById('tabHistoryCount');
  const elTabSessionsCount = document.getElementById('tabSessionsCount');
  const elContent = document.getElementById('content');
  const elClearBtn = document.getElementById('clearFinishedBtn');

  function apiUrl(pathname) {
    const params = new URLSearchParams();
    if (ctx.token) params.set('token', ctx.token);
    if (ctx.conversationId) params.set('conversationId', ctx.conversationId);
    const qs = params.toString();
    return qs ? `${pathname}?${qs}` : pathname;
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatDuration(job) {
    const startMs = job.startedAt ? Date.parse(job.startedAt) : NaN;
    if (Number.isNaN(startMs)) return '';
    const endMs =
      job.finishedAt && !ACTIVE_STATUSES.has(job.status)
        ? Date.parse(job.finishedAt)
        : Date.now();
    const totalSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return min > 0 ? `${min}m ${String(sec).padStart(2, '0')}s` : `${sec}s`;
  }

  function renderJobCard(job) {
    const isActive = ACTIVE_STATUSES.has(job.status);
    const isExpanded = expandedJobs.has(job.jobId);
    const hasLog = Boolean(job.stdoutTail || job.stderrTail);
    const logText = [job.stdoutTail, job.stderrTail ? `[stderr]\n${job.stderrTail}` : '']
      .filter(Boolean)
      .join('\n\n');

    return `
      <div class="card" data-job-id="${escapeHtml(job.jobId)}">
        <div class="card-top">
          <div class="badges">
            <span class="pill ${escapeHtml(job.provider)}">${escapeHtml(job.provider)}</span>
            <span class="pill status-${escapeHtml(job.status)}">${escapeHtml(job.status)}</span>
            <span class="pill muted">${escapeHtml(job.mode || 'sync')}</span>
            <span class="pill muted">${escapeHtml(job.permissionMode || 'read_only')}</span>
          </div>
          <span class="elapsed" data-elapsed-for="${escapeHtml(job.jobId)}">${formatDuration(job)}</span>
        </div>
        <div class="prompt">${escapeHtml(job.promptPreview || '(no prompt preview)')}</div>
        ${job.error ? `<div class="error-text">${escapeHtml(job.error)}</div>` : ''}
        <div class="meta-row">
          <span>${escapeHtml(job.sessionId ? `session: ${job.sessionId.slice(0, 14)}…` : job.jobId)}</span>
          <div class="actions">
            ${hasLog ? `<button class="btn" data-toggle-log="${escapeHtml(job.jobId)}">${isExpanded ? 'Hide log' : 'Log'}</button>` : ''}
            ${isActive ? `<button class="btn danger" data-cancel-job="${escapeHtml(job.jobId)}">Cancel</button>` : ''}
          </div>
        </div>
        ${isExpanded && hasLog ? `<pre class="tail">${escapeHtml(logText)}</pre>` : ''}
      </div>
    `;
  }

  function render() {
    if (!latestState) return;
    const c = latestState.counts || {};
    const jobs = Array.isArray(latestState.jobs) ? latestState.jobs : [];
    const sessions = Array.isArray(latestState.sessions) ? latestState.sessions : [];
    const nativeItems = Array.isArray(latestState.native?.items) ? latestState.native.items : [];

    const activeJobs = jobs.filter((j) => ACTIVE_STATUSES.has(j.status));
    const finishedJobs = jobs.filter((j) => !ACTIVE_STATUSES.has(j.status));

    const totalActive = c.totalActive || 0;
    elStatusDot.className = `pulse-dot ${totalActive > 0 ? 'live' : 'idle'}`;
    elActiveBadge.className = `active-badge ${totalActive > 0 ? 'live' : 'idle'}`;
    elActiveBadge.textContent = totalActive > 0 ? `${totalActive} active` : 'Idle';

    elCountClaude.textContent = String(c.claudeActive || 0);
    elCountCodex.textContent = String(c.codexActive || 0);
    elCountDeepseek.textContent = String(c.deepseekActive || 0);
    elCountNative.textContent = String(c.nativeDispatched || 0);

    elTabActiveCount.textContent = String(activeJobs.length);
    elTabHistoryCount.textContent = String(finishedJobs.length);
    elTabSessionsCount.textContent = String(sessions.length);

    if (currentTab === 'active') {
      const parts = [];
      if (activeJobs.length > 0) {
        parts.push(activeJobs.map(renderJobCard).join(''));
      } else {
        parts.push(
          '<div class="empty">No external CLI subagents running right now.<br/>Calls via <code>delegate_task</code> or <code>delegate_parallel</code> appear here live.</div>'
        );
      }
      if (nativeItems.length > 0) {
        parts.push('<div class="section-heading">Native Subagents (This Conversation)</div>');
        parts.push(
          nativeItems
            .slice(0, 6)
            .map(
              (item) => `
              <div class="card">
                <div class="card-top">
                  <div class="badges">
                    <span class="pill native">native</span>
                    <span class="pill muted">${escapeHtml(item.typeName)}</span>
                  </div>
                  <span class="elapsed">${escapeHtml(item.status)}</span>
                </div>
                <div class="prompt">${escapeHtml(item.role)}</div>
              </div>
            `
            )
            .join('')
        );
      }
      elContent.innerHTML = parts.join('');
    } else if (currentTab === 'history') {
      elContent.innerHTML =
        finishedJobs.length > 0
          ? finishedJobs.map(renderJobCard).join('')
          : '<div class="empty">No finished runs yet.</div>';
    } else {
      elContent.innerHTML =
        sessions.length > 0
          ? sessions
              .map(
                (s) => `
                <div class="card">
                  <div class="card-top">
                    <div class="badges">
                      <span class="pill ${escapeHtml(s.provider)}">${escapeHtml(s.provider)}</span>
                      <span class="pill muted">${s.turnCount || 1} turn${(s.turnCount || 1) > 1 ? 's' : ''}</span>
                    </div>
                    <button class="btn" data-copy-session="${escapeHtml(s.sessionId)}">Copy ID</button>
                  </div>
                  <div class="prompt">${escapeHtml(s.lastPrompt || s.title || '(untitled)')}</div>
                  <div class="meta-row">
                    <span>${escapeHtml(s.sessionId)}</span>
                    <span>${escapeHtml(s.lastStatus || 'ok')}</span>
                  </div>
                </div>
              `
              )
              .join('')
          : '<div class="empty">No persisted subagent sessions yet.</div>';
    }
  }

  // Click handlers (delegated)
  elContent.addEventListener('click', async (ev) => {
    const toggleBtn = ev.target.closest('[data-toggle-log]');
    if (toggleBtn) {
      const id = toggleBtn.getAttribute('data-toggle-log');
      if (expandedJobs.has(id)) expandedJobs.delete(id);
      else expandedJobs.add(id);
      render();
      return;
    }

    const cancelBtn = ev.target.closest('[data-cancel-job]');
    if (cancelBtn) {
      const id = cancelBtn.getAttribute('data-cancel-job');
      cancelBtn.disabled = true;
      cancelBtn.textContent = 'Cancelling…';
      await fetch(apiUrl('/api/cancel'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(ctx.token ? { 'X-Sidecar-Token': ctx.token } : {})
        },
        body: JSON.stringify({ jobId: id })
      }).catch(() => {});
      return;
    }

    const copyBtn = ev.target.closest('[data-copy-session]');
    if (copyBtn) {
      const sid = copyBtn.getAttribute('data-copy-session');
      try {
        await navigator.clipboard.writeText(sid);
        copyBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyBtn.textContent = 'Copy ID';
        }, 1200);
      } catch {
        // ignore clipboard denial
      }
    }
  });

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      currentTab = btn.getAttribute('data-tab') || 'active';
      render();
    });
  });

  elClearBtn.addEventListener('click', async () => {
    await fetch(apiUrl('/api/clear-finished'), {
      method: 'POST',
      headers: ctx.token ? { 'X-Sidecar-Token': ctx.token } : {}
    }).catch(() => {});
  });

  // Smooth elapsed timer updates for running jobs without full re-render
  setInterval(() => {
    if (!latestState || !Array.isArray(latestState.jobs)) return;
    for (const job of latestState.jobs) {
      if (!ACTIVE_STATUSES.has(job.status)) continue;
      const node = elContent.querySelector(`[data-elapsed-for="${job.jobId}"]`);
      if (node) node.textContent = formatDuration(job);
    }
  }, 1000);

  async function fetchOnce() {
    try {
      const res = await fetch(apiUrl('/api/state'));
      if (!res.ok) return;
      latestState = await res.json();
      elConnMeta.textContent = 'Live';
      render();
    } catch {
      elConnMeta.textContent = 'Reconnecting…';
    }
  }

  function connectEvents() {
    if (typeof EventSource === 'undefined') {
      fetchOnce();
      setInterval(fetchOnce, 2000);
      return;
    }
    const es = new EventSource(apiUrl('/api/events'));
    es.onopen = () => {
      elConnMeta.textContent = 'Live';
    };
    es.onmessage = (ev) => {
      try {
        latestState = JSON.parse(ev.data);
        elConnMeta.textContent = 'Live';
        render();
      } catch {
        // ignore malformed frame
      }
    };
    es.onerror = () => {
      elConnMeta.textContent = 'Reconnecting…';
    };
  }

  fetchOnce();
  connectEvents();
})();
