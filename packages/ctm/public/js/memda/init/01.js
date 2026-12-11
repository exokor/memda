// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0000 */
/* @split-declaration s0000 */ S.MD = window.MD || {};/* @split-end s0000 */
/* @split-statement s0001 */
/* @split-declaration s0001 */ S.currentView = 'chat';/* @split-end s0001 */
/* @split-statement s0002 */
/* @split-declaration s0002 */ S.cache = {};/* @split-end s0002 */
/* @split-statement s0003 */
/* @split-declaration s0003 */ S._providerStatus = null;/* @split-end s0003 */
/* @split-statement s0004 */
/* @split-declaration s0004 */ S._providerPollTimer = null;/* @split-end s0004 */
/* @split-statement s0005 */
/* @split-declaration s0005 */ S._providerPollActive = false;/* @split-end s0005 */
/* @split-statement s0006 */
/* @split-declaration s0006 */ S._cachedActiveModel = null;/* @split-end s0006 */
/* @split-statement s0007 */ // { model, provider } from /api/setup/status
/* @split-declaration s0007 */ S._cachedSetupStatus = null;/* @split-end s0007 */
/* @split-statement s0008 */
/* @split-declaration s0008 */ S._activeProviderIssue = null;/* @split-end s0008 */
/* @split-statement s0009 */

// The provider-label maps (and the thinking-model resolver that used
// them) went with the conversation, into public/js/memda/chat-conversation.js.
/* @split-declaration s0009 */ S.MemdaCore = window.MemdaCore || {};/* @split-end s0009 */
/* @split-statement s0010 */
/* @split-declaration s0010 */ S.api = S.MemdaCore.api;/* @split-end s0010 */
/* @split-statement s0011 */
/* @split-declaration s0011 */ S.apiPost = S.MemdaCore.apiPost;/* @split-end s0011 */
/* @split-statement s0012 */
/* @split-declaration s0012 */ S.apiPut = S.MemdaCore.apiPut;/* @split-end s0012 */
/* @split-statement s0013 */
/* @split-declaration s0013 */ S.apiDelete = S.MemdaCore.apiDelete;/* @split-end s0013 */
/* @split-statement s0014 */
/* @split-declaration s0014 */ S.esc = S.MemdaCore.esc;/* @split-end s0014 */
/* @split-statement s0015 */
// resolveMemdaBase lives in memda-core.js's IIFE and is exposed only via
// `window.MemdaCore.resolveMemdaBase`. Several call sites here invoke it
// as a free identifier, which would throw `ReferenceError` without this
// destructure.
/* @split-declaration s0015 */ S.resolveMemdaBase = S.MemdaCore.resolveMemdaBase || (() => Promise.resolve(''));/* @split-end s0015 */
/* @split-statement s0016 */
// MEMDA_BASE — the URL prefix for Memda API calls. CTM proxies
// `/api/memda/*` to the Memda daemon at port+1, so a relative URL ('')
// resolves to the same place from every browser context.
/* @split-declaration s0016 */ S.MEMDA_BASE = '';/* @split-end s0016 */
/* @split-statement s0021 */

S.MD._workflowSuggestionAction = function(button, action) {
  var card = button && button.closest('[data-workflow-suggestion]');
  var decisionId = card && card.dataset.workflowSuggestion || '';
  var data = window.MemdaChatConversation && typeof window.MemdaChatConversation.workflowSuggestion === 'function'
    ? window.MemdaChatConversation.workflowSuggestion(decisionId) : null;
  if (!data) return Promise.reject(new Error('Workflow suggestion is no longer available'));
  var token = window._ctmState?.token || '';
  var headers = { 'Content-Type': 'application/json' };
  var outcomePath = S.MEMDA_BASE + '/api/models/workflows/' + encodeURIComponent(data.workflowId) + '/launch?token=' + encodeURIComponent(token);
  var request = action === 'accept'
    ? fetch(S.MEMDA_BASE + '/api/models/workflows/' + encodeURIComponent(data.workflowId) + '/runs?token=' + encodeURIComponent(token), {
      method: 'POST', headers: headers, body: JSON.stringify({
        prompt: data.prompt, cwd: data.cwd, sessionId: data.sessionId, decisionId: decisionId,
      }),
    }).then(function(res) { return res.json().then(function(payload) { if (!res.ok) throw new Error(payload.error || 'Workflow start failed'); return payload; }); })
    : fetch(outcomePath, { method: 'POST', headers: headers, body: JSON.stringify({
      outcome: 'dismissed', decisionId: decisionId, source: 'memda-chat',
    }) }).then(function(res) { return res.json().then(function(payload) { if (!res.ok) throw new Error(payload.error || 'Workflow feedback failed'); return null; }); });
  return request.then(function(started) {
      if (!started) {
        P.browserPart1._forEachChatMessage(function(message) { (message.parts || []).forEach(function(part) {
          if (String(part.part_type || '') === 'workflow_suggestion' && String((part.data || {}).decisionId || '') === decisionId) part.status = 'dismissed';
        }); });
        P.browserPart1._rerenderChatPane();
        return null;
      }
      P.browserPart1._forEachChatMessage(function(message) {
        var parts = message.parts || [];
        var index = parts.findIndex(function(part) { return String(part.part_type || '') === 'workflow_suggestion' && String((part.data || {}).decisionId || '') === decisionId; });
        if (index >= 0) parts[index] = { part_type: 'workflow_run', title: data.workflowName, summary: 'running', data: { ...started, workflowName: data.workflowName } };
      });
      P.browserPart1._rerenderChatPane();
      return started;
    }).catch(function(err) { alert(err.message); });
};/* @split-end s0021 */
/* @split-statement s0022 */

S.MD._workflowRunAction = function(runId, action, nodeId, decisionType, choice) {
  var token = window._ctmState?.token || '';
  var path = '/api/models/workflow-runs/' + encodeURIComponent(runId);
  var options = { headers: { 'Content-Type': 'application/json' } };
  if (action !== 'refresh') {
    path += '/' + action;
    options.method = 'POST';
    var body = { nodeId: nodeId || undefined };
    if (action === 'decide') { body.type = decisionType; body.choice = choice; }
    if (action === 'rate') { body.rating = Number(choice); body.attempt = 1; body.armRole = 'champion'; }
    options.body = JSON.stringify(body);
  }
  return fetch(S.MEMDA_BASE + path + (path.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token), options)
    .then(function(res) { return res.json().then(function(data) { if (!res.ok) throw new Error(data.error || 'Workflow action failed'); return data; }); })
    .then(function(data) {
      var run = data.run || null;
      if (!run) return fetch(S.MEMDA_BASE + '/api/models/workflow-runs/' + encodeURIComponent(runId) + '?token=' + encodeURIComponent(token)).then(function(res) { return res.json(); }).then(function(payload) { return payload.run; });
      return run;
    }).then(function(run) {
      P.browserPart1._forEachChatMessage(function(message) { (message.parts || []).forEach(function(part) {
        if (String(part.part_type || '') === 'workflow_run' && String((part.data || {}).runId || (part.data || {}).run_id || '') === String(runId)) part.data.run = run;
      }); });
      P.browserPart1._rerenderChatPane();
      return run;
    }).catch(function(err) { alert(err.message); });
};/* @split-end s0022 */
/* @split-statement s0023 */

S.MD._dismissProviderIssue = function() {
  var issue = S._activeProviderIssue;
  // Record the dismissal in the page's ONE store (js/core/notice-dismiss.js) so it
  // survives a reload; _renderProviderIssueBlock skips an issue with the SAME fingerprint and re-shows
  // a changed one.
  if (issue && window.CtmNoticeDismiss && typeof window.CtmNoticeDismiss.dismiss === 'function') {
    window.CtmNoticeDismiss.dismiss('provider-issue-banner', [issue.type, issue.title, issue.status, issue.provider, issue.model].join('|'));
  }
  S._activeProviderIssue = null;
  P.browserPart1._rerenderChatPane();
};/* @split-end s0023 */
/* @split-statement s0024 */

// --- Memda self-healing repair banner ---
// Service-level banner (Memda daemon is down), independent of the chat view.
// Driven by WebSocket 'memda-repair-needed' / 'memda-repair-cleared' events and
// restored on load via GET /api/memda/repair/status.
/* @split-declaration s0024 */ S._repairIncident = null;/* @split-end s0024 */
/* @split-statement s0025 */

S.MD.onRepairEvent = function(incident) {
  S._repairIncident = incident || null;
  S.MD._renderRepairBanner();
};/* @split-end s0025 */
/* @split-statement s0026 */

S.MD._fetchRepairStatus = function() {
  // CTM's own /api/memda/repair/* route (lib/api/memda-repair.js), page-relative with ?token=.
  // S.api()/S.apiPost() prefix the daemon's /api/memda base onto it, so this uses a bare fetch;
  // failures are logged.
  fetch('/api/memda/repair/status?token=' + encodeURIComponent(window._ctmState?.token || ''), { cache: 'no-store' }).then(async function(res) {
    if (!res.ok) throw new Error('Memda repair status HTTP ' + res.status);
    var resp = await res.json();
    S._repairIncident = (resp && resp.incident) || null;
    S.MD._renderRepairBanner();
  }).catch(function(err) { console.warn('[memda-repair] status read failed:', (err && err.message) || err); });
};/* @split-end s0026 */
/* @split-statement s0027 */

S.MD._renderRepairBanner = function() {
  var el = document.getElementById('memda-repair-banner');
  if (!el) return;
  var inc = S._repairIncident;
  if (!inc || (inc.status !== 'detected' && inc.status !== 'repairing' && inc.status !== 'failed')) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  var repairing = inc.status === 'repairing';
  var failed = inc.status === 'failed';
  var deferred = inc.code === 'memda_mcp_tool_deferred';
  var title = failed ? 'Memda auto-repair failed'
    : repairing ? 'Memda auto-repair in progress'
    : deferred ? 'Memda is under resource pressure'
    : 'Memda is down and could not recover';
  var tail = inc.crashLogTail ? '<details class="md-provider-issue-details"><summary>Crash log (tail)</summary><pre>' + S.esc(inc.crashLogTail) + '</pre></details>' : '';
  var probe = inc.diagnosticEvidence && inc.diagnosticEvidence.mcpProbe;
  var probeDetails = probe && (probe.code || probe.message)
    ? '<details class="md-provider-issue-details memda-mcp-probe-details"><summary>MCP probe details</summary><pre>'
      + S.esc((probe.code ? probe.code + ': ' : '') + (probe.message || 'No detail available.'))
      + '</pre></details>'
    : '';
  var actions = '';
  if (repairing) {
    actions = inc.repairSessionId
      ? '<button class="memda-btn primary" onclick="MD._openRepairSession(\'' + S.esc(inc.repairSessionId) + '\')">Open repair session</button>'
      : '';
  } else {
    actions = '<button class="memda-btn primary" onclick="MD.startRepair()">Start auto-repair</button>'
      + '<button class="memda-btn" onclick="MD.dismissRepair()">Dismiss</button>';
  }
  var html = '<div class="md-provider-issue ' + (failed ? 'error' : repairing ? 'warning' : 'error') + '" role="alert">';
  html += '<div class="md-provider-issue-main">';
  html += '<div class="md-provider-issue-title">' + S.esc(title) + '</div>';
  html += '<div class="md-provider-issue-body">' + S.esc(inc.reason || '') + (inc.code ? ' (' + S.esc(inc.code) + ')' : '') + '</div>';
  html += probeDetails;
  html += tail;
  html += '</div>';
  html += '<div class="md-provider-issue-actions">' + actions + '</div>';
  html += '</div>';
  el.innerHTML = html;
  el.style.display = 'block';
};/* @split-end s0027 */
/* @split-statement s0028 */

S.MD.startRepair = function() {
  // Page-relative CTM route with ?token=, never the daemon's /api/memda base.
  fetch('/api/memda/repair/start?token=' + encodeURIComponent(window._ctmState?.token || ''), { cache: 'no-store', method: 'POST' }).then(async function(res) {
    var resp = await res.json();
    if (resp && resp.ok) {
      if (typeof showToast === 'function') showToast('Auto-repair started with ' + (resp.cli || 'a coding agent'), 'var(--accent)');
      if (resp.sessionId) S.MD._openRepairSession(resp.sessionId);
    } else {
      var msg = (resp && resp.error) === 'no_cli_available'
        ? 'No coding CLI (claude/codex/gemini) is available to run the repair.'
        : 'Could not start auto-repair: ' + ((resp && (resp.message || resp.error)) || 'unknown');
      if (typeof showToast === 'function') showToast(msg, '#e03131', 6000);
    }
  }).catch(function(err) {
    if (typeof showToast === 'function') showToast('Repair request failed: ' + (err.message || 'unknown'), '#e03131');
  });
};/* @split-end s0028 */
/* @split-statement s0029 */

S.MD.dismissRepair = function() {
  // Page-relative CTM route with ?token=, never the daemon's /api/memda base.
  fetch('/api/memda/repair/dismiss?token=' + encodeURIComponent(window._ctmState?.token || ''), { cache: 'no-store', method: 'POST' }).then(function() {
    S._repairIncident = null;
    S.MD._renderRepairBanner();
  }).catch(function(err) { console.warn('[memda-repair] dismiss failed:', (err && err.message) || err); });
};/* @split-end s0029 */
/* @split-statement s0030 */

S.MD._openRepairSession = function(id) {
  try {
    if (typeof navTo === 'function') navTo('sessions');
    if (typeof activateTab === 'function') activateTab(id);
  } catch (e) {}
};/* @split-end s0030 */
/* @split-statement s0031 */

// ── View shell ────────────────────────────────────────────────────────
// The shell owns subnav rendering, the generation guard, and view restore.
// Legacy ids (tasks/brain/entities/...) map onto the six Memda surfaces
// through MemdaShell.mapLegacyId, so every existing caller keeps working.
/* @split-declaration s0031 */ S._shell = null;/* @split-end s0031 */
/* @split-statement s0032 */
/* @split-declaration s0032 */ S._shellViews = null;/* @split-end s0032 */
/* @split-statement s0033 */
// Nav-badge poller: panel-wide, not per-view — it runs while the panel is
// open so the Inbox count stays truthful on every surface. Started by MD.init,
// cleared by MD.pausePollers.
/* @split-declaration s0033 */ S._inboxBadgeTimer = null;/* @split-end s0033 */
/* @split-statement s0039 */

S.MD.init = function() {
  var fresh = !S._shell;
  var shell = P.browserPart1._ensureShell();
  // The alerts poll starts at module load, so its first reading is usually in
  // hand before the panel is built — paint the pill from it rather than waiting for
  // the next 60 s tick (every later render refreshes it through renderServiceAlerts).
  P.browserPart1.syncHealthPill(S._serviceHealth);
  if (shell && !fresh) {
    // Re-assert the active view on panel open (legacy refresh-on-open).
    var active = shell.current();
    if (active && active.viewId) shell.show(active.viewId, active.params);
  }
  S.MD._fetchRepairStatus();
  S.MD.startProviderStatusPolling();
  S.MD.startInboxBadgePolling();
};/* @split-end s0039 */
/* @split-statement s0040 */

// The nav badges are panel-wide state ("what needs me?"), so they refresh
// while the panel is open whatever view is mounted — immediately, then every 30 s.
S.MD.startInboxBadgePolling = function() {
  var shell = P.browserPart1._ensureShell();
  if (!shell) return;
  if (S._inboxBadgeTimer) clearInterval(S._inboxBadgeTimer);
  shell.refreshBadges();
  S._inboxBadgeTimer = setInterval(function() { shell.refreshBadges(); }, 30000);
};/* @split-end s0040 */
/* @split-statement s0041 */

// Stop background pollers when leaving MEMDA tab (prevents jank in session terminals).
// Provider status polling is panel-wide, so it is stopped here and only here; the
// task-log/refresh pollers went with the legacy Jobs surface, and the scheduler
// poller went with the legacy Status view.
S.MD.pausePollers = function() {
  S.MD.stopProviderStatusPolling();
  if (S._inboxBadgeTimer) { clearInterval(S._inboxBadgeTimer); S._inboxBadgeTimer = null; }
};/* @split-end s0041 */
/* @split-statement s0042 */

// Thin delegate: legacy id → Memda surface (MemdaShell.mapLegacyId).
S.MD.showView = function(view) {
  var mapped = window.MemdaShell.mapLegacyId(view);
  S.currentView = mapped.viewId;
  var shell = P.browserPart1._ensureShell();
  if (!shell) return;
  shell.show(view, mapped.params);
};/* @split-end s0042 */
/* @split-statement s0043 */

// ---- Chat View ----
// The active thread for every chat call site: the view sets it on select, the
// CTM review panel through openMemdaChatThread below.
S.MD.setChatThreadId = function(threadId) {
  S.cache.chatSessionId = (threadId == null || threadId === '') ? 'default' : String(threadId);
  return S.cache.chatSessionId;
};/* @split-end s0043 */
/* @split-statement s0044 */

// Open a thread from another surface: land on the MEMDA tab with that thread
// selected. An id the list does not carry yet is accepted — the view renders it
// as its own kind and the server ensures the row on the first message.
S.MD.openChatThread = function(threadId) {
  var next = S.MD.setChatThreadId(threadId);
  if (typeof navTo === 'function') navTo('memda');
  S.currentView = 'chat';
  var shell = P.browserPart1._ensureShell();
  if (shell) shell.show('chat', { thread: next });
  return next;
};/* @split-end s0044 */
/* @split-statement s0045 */

// The CTM review surfaces open their review thread in the Memda chat.
window.openMemdaChatThread = function(ctmSessionId) {
  var ref = ctmSessionId == null ? '' : String(ctmSessionId).trim();
  return S.MD.openChatThread(ref ? 'review-' + ref : 'default');
};/* @split-end s0045 */
/* @split-statement s0047 */

// ── Panel-wide state the conversation reads through these hooks ────────────
// The model badge's /api/setup/status read belongs to the conversation, but the
// result is panel state: the service-alert layer filters issues by the active
// provider, and the provider-test dialog replays its auth_method.
S.MD.activeModel = function() { return S._cachedActiveModel; };/* @split-end s0047 */
/* @split-statement s0048 */
// /api/setup/status is CTM's own route, never Memda's: the conversation's transport prefixes
// /api/memda and the proxied read 404s, so the
// panel reads it here, like the pasted-image fetch below. A non-OK status is null, never a throw.
S.MD.fetchSetupStatus = function(opts) {
  return fetch('/api/setup/status', { signal: opts && opts.signal }).then(function(r) { return r.ok ? r.json() : null; });
};/* @split-end s0048 */
/* @split-statement s0049 */
S.MD.rememberActiveModel = function(status) {
  S._cachedSetupStatus = status || null;
  if (status && (status.memda_model || status.memda_provider)) {
    S._cachedActiveModel = { model: status.memda_model || '', provider: status.memda_provider || '' };
  }
  return S._cachedActiveModel;
};/* @split-end s0049 */
/* @split-statement s0050 */

// Service health/alerts: the conversation renders the panel into its
// `#memda-service-alerts-slot`, the sessions/standup page renders its own
// container; both come from this one layer.
S.MD.refreshServiceAlerts = function() { P.browserPart1.renderServiceAlerts(S._serviceAlerts, S._serviceHealth); };/* @split-end s0050 */
/* @split-statement s0051 */

// The provider-issue block renders inline in a turn or at the top of the pane;
// the issue itself is panel-wide, because any request can fall back.
S.MD.activeProviderIssue = function() { return S._activeProviderIssue; };/* @split-end s0051 */
/* @split-statement s0052 */
S.MD.renderProviderIssueBlock = function(issue, opts) { return P.browserPart1._renderProviderIssueBlock(issue, opts); };/* @split-end s0052 */
/* @split-statement s0053 */
S.MD.rememberProviderIssue = function(source) { return P.browserPart1._rememberProviderIssue(source); };/* @split-end s0053 */
/* @split-statement s0054 */

// The composer's paste handler can pull an image embedded in pasted HTML
// (Google Docs, rich-text editors). Those are raw bytes from a `data:`/`http(s)`
// URL — never an `/api/memda` call — so the platform fetch lives here in the
// panel, not in the view module: the view-boundary lint allows exactly one
// network seam under public/js/memda/**, and that seam is transport.js.
S.MD._fetchPastedImage = function(url) {
  return fetch(url).then(function(response) { return response.blob(); });
};/* @split-end s0054 */
/* @split-statement s0057 */

S.MD.startProviderStatusPolling = function(opts) {
  var force = !!(opts && opts.force);
  if (S._providerPollActive && !force) return;
  S._providerPollActive = true;
  P.browserPart1.checkProviderStatus(force);
};/* @split-end s0057 */
/* @split-statement s0058 */

S.MD.stopProviderStatusPolling = function() {
  S._providerPollActive = false;
  if (S._providerPollTimer) clearTimeout(S._providerPollTimer);
  S._providerPollTimer = null;
};/* @split-end s0058 */

})(window.__MemdaCore);
