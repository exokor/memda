// @split-browser-generated v2 wrapper
(function (C) {
'use strict';
const S = C.S, P = C.parts;
/* @split-statement s0017 */

// renderMemdaLoadError moved with the conversation into
// public/js/memda/chat-conversation.js — the chat history load was its only caller.

function _normalizeProviderIssue(source) {
  if (!source || typeof source !== 'object') return null;
  var issue = source.providerError || source.provider_error || source;
  if (!issue || typeof issue !== 'object') return null;
  var title = issue.title || (source.code === 'AI_PROVIDER_ERROR' ? 'AI provider failed' : '');
  if (!title && !issue.rawMessage && !issue.userMessage && !/^ai_provider/.test(String(source.type || ''))) return null;
  return {
    id: issue.id || source.id || '',
    code: issue.code || source.code || 'AI_PROVIDER_ERROR',
    type: issue.type || source.type || 'provider_error',
    severity: issue.severity || source.severity || 'error',
    title: title || 'AI provider failed',
    message: issue.userMessage || issue.message || source.message || source.error || 'Memda could not get a response from the configured AI provider.',
    rawMessage: issue.rawMessage || issue.raw_message || source.rawMessage || '',
    provider: issue.provider || source.provider || '',
    model: issue.model || source.model || '',
    status: issue.status || source.status || '',
    retryAfter: issue.retryAfter || source.retryAfter || '',
    actionLabel: issue.actionLabel || source.actionLabel || 'Open Setup',
    actionUrl: issue.actionUrl || issue.action_url || source.action_url || '/setup.html',
    createdAt: issue.createdAt || issue.created_at || source.created_at || '',
  };
}/* @split-end s0017 */
/* @split-statement s0018 */

function _rememberProviderIssue(source) {
  var issue = _normalizeProviderIssue(source);
  if (issue) S._activeProviderIssue = issue;
  return issue;
}/* @split-end s0018 */
/* @split-statement s0019 */

function _providerIssueDetails(issue) {
  var lines = [];
  if (issue.status) lines.push('HTTP/status: ' + issue.status);
  if (issue.provider) lines.push('Provider: ' + issue.provider);
  if (issue.model) lines.push('Model: ' + issue.model);
  if (issue.retryAfter) lines.push('Retry after: ' + issue.retryAfter);
  if (issue.rawMessage) lines.push('', issue.rawMessage);
  return lines.join('\n').trim();
}/* @split-end s0019 */
/* @split-statement s0020 */

function _renderProviderIssueBlock(issue, opts) {
  issue = _normalizeProviderIssue(issue);
  if (!issue) return '';
  opts = opts || {};
  // A dismissal through the page's ONE store survives a reload; the fingerprint is
  // the issue's own condition, so a CHANGED provider failure (a new type/status/provider) re-shows.
  var _dd = window.CtmNoticeDismiss, _pv = [issue.type, issue.title, issue.status, issue.provider, issue.model].join('|');
  if (opts.dismissible && _dd && typeof _dd.isDismissed === 'function' && _dd.isDismissed('provider-issue-banner', _pv)) return '';
  var severity = issue.severity === 'warning' ? 'warning' : 'error';
  var details = _providerIssueDetails(issue);
  var action = '';
  if (issue.actionUrl) {
    if (/^\/setup/.test(issue.actionUrl)) {
      action = '<button class="memda-btn primary" onclick="navTo(\'setup\')">' + S.esc(issue.actionLabel || 'Open Setup') + '</button>';
    } else if (/^(\/|https?:\/\/)/.test(issue.actionUrl)) {
      action = '<a class="memda-btn primary" href="' + S.esc(issue.actionUrl) + '">' + S.esc(issue.actionLabel || 'Open') + '</a>';
    }
  }
  var dismiss = opts.dismissible
    ? '<button class="md-provider-issue-dismiss" onclick="MD._dismissProviderIssue()" title="Dismiss">&times;</button>'
    : '';
  var html = '<div class="md-provider-issue ' + severity + (opts.inline ? ' inline' : '') + '" role="alert">';
  html += '<div class="md-provider-issue-main">';
  html += '<div class="md-provider-issue-title">' + S.esc(issue.title) + '</div>';
  html += '<div class="md-provider-issue-body">' + S.esc(issue.message) + '</div>';
  if (details) {
    html += '<details class="md-provider-issue-details"><summary>Provider details</summary><pre>' + S.esc(details) + '</pre></details>';
  }
  html += '</div>';
  if (action || dismiss) html += '<div class="md-provider-issue-actions">' + action + dismiss + '</div>';
  html += '</div>';
  return html;
}/* @split-end s0020 */
/* @split-statement s0034 */

function _memdaStorage() {
  return {
    get: function(key) { try { return localStorage.getItem(key); } catch (e) { return null; } },
    // expected: localStorage throws when storage is disabled (private mode / blocked
    // cookies); persistence is a convenience, so the view still renders without it.
    set: function(key, value) { try { localStorage.setItem(key, value); } catch (e) { /* expected: storage disabled */ } },
  };
}/* @split-end s0034 */
/* @split-statement s0035 */

function _mapMemdaView(id) {
  var mapped = window.MemdaShell.mapLegacyId(id);
  S.currentView = mapped.viewId;
  return mapped;
}/* @split-end s0035 */
/* @split-statement s0036 */

// The view list itself lives in the shared shell module
// (`MemdaShell.defaultViews`), because the PHONE mounts the same seven views
// (public/m/app.js). Kept as a thin cached delegate so the desktop keeps its
// one-time resolution and every existing caller is unchanged.
function _buildMemdaViews() {
  if (S._shellViews) return S._shellViews;
  if (!window.MemdaShell || typeof window.MemdaShell.defaultViews !== 'function') {
    S._shellViews = [];
    return S._shellViews;
  }
  S._shellViews = window.MemdaShell.defaultViews(window);
  return S._shellViews;
}/* @split-end s0036 */
/* @split-statement s0037 */

// (The per-view design provenance that used to sit on the list above now lives
// beside the list itself: public/js/memda/shell.js `VIEW_GLOBALS`.)

function _memdaTransport() {
  if (window.MemdaTransport) return window.MemdaTransport.desktop({ base: S.MEMDA_BASE });
  return null;
}/* @split-end s0037 */
/* @split-statement s0038 */

// The chat-composer dictation handle moved with the composer into
// public/js/memda/chat-conversation.js, which detaches the previous attachment on
// every re-render.

function _ensureShell() {
  if (S._shell) return S._shell;
  if (!window.MemdaShell || typeof window.MemdaShell.mapLegacyId !== 'function') return null;
  var root = document.getElementById('memda-panel');
  if (!root) return null;
  S._shell = window.MemdaShell.create({
    root: root,
    api: _memdaTransport(),
    surface: 'desktop',
    views: _buildMemdaViews(),
    initialView: 'chat',
    storage: _memdaStorage(),
    mapView: _mapMemdaView,
  });
  return S._shell;
}/* @split-end s0038 */
/* @split-statement s0046 */

// The conversation pane lives in public/js/memda/chat-conversation.js,
// mounted by the chat view. Panel-wide code that used to re-render the chat
// directly asks the module instead — streaming completion, a cancel, a workflow
// card, a provider-status or service-alert refresh. A no-op when no conversation
// is mounted, or when its view is no longer current.
//
// Named `_rerenderChatPane`, not `_rerenderChatConversation`: the panel must hold
// no `renderChatConversation` substring once the conversation moved out, so
// `git grep -n renderChatConversation -- public` proves the move.
function _rerenderChatPane() {
  if (window.MemdaChatConversation && typeof window.MemdaChatConversation.rerender === 'function') {
    window.MemdaChatConversation.rerender();
  }
}/* @split-end s0046 */
/* @split-statement s0055 */

// The transcript the workflow cards mutate belongs to the conversation module,
// which exposes a read-only iterator so these handlers can still rewrite a part.
function _forEachChatMessage(fn) {
  if (window.MemdaChatConversation && typeof window.MemdaChatConversation.forEachMessage === 'function') {
    window.MemdaChatConversation.forEachMessage(fn);
  }
}/* @split-end s0055 */
/* @split-statement s0056 */

// ---------------------------------------------------------------------------
// Provider status banner — shows when no AI provider is configured
// ---------------------------------------------------------------------------

function checkProviderStatus(force) {
  if (!S._providerPollActive && !force) return;
  var path = '/provider/status' + (force ? '?force=1' : '');
  S.api(path).then(function(d) {
    if (!S._providerPollActive && !force) return;
    S._providerStatus = d;
    // routesEligible === false (every route skipped by health policy) is the same
    // "none are available" condition as anyAvailable === false.
    if (d && d.configured && (d.anyAvailable === false || d.routesEligible === false)) {
      _rememberProviderIssue({
        type: 'provider_unavailable_local',
        title: 'No AI provider available',
        // This used to say "wait for health checks to recover", which pointed at
        // ProviderHealth.startPeriodicChecks() — a method with zero production callers.
        // There was no background health check to wait for, so a user who followed the
        // advice waited forever. Recovery is now real but LAZY (llm/health.js
        // isProbeDue + llm/client.js): each provider is retried by the next actual
        // request once its probe window opens, with the window doubling on repeat
        // failure. Say that, rather than promising a poller we deliberately do not run.
        message: 'Providers are configured, but every provider is currently marked unhealthy. Memda retries each one on your next request as its probe window opens — check Setup if this persists.',
        rawMessage: (d.providers || []).map(function(p) {
          return (p.providerType || p.providerId || 'provider') + ': ' + (p.lastError || p.status || 'unhealthy');
        }).join('\n'),
        actionUrl: '/setup.html',
      });
      if (S.currentView === 'chat') _rerenderChatPane();
    } else if (S._activeProviderIssue && S._activeProviderIssue.type === 'provider_unavailable_local') {
      S._activeProviderIssue = null;
      if (S.currentView === 'chat') _rerenderChatPane();
    }
    renderProviderBanner();
    // Adaptive polling: fast during setup, slow in steady state
    var interval = (d.setupAction === 'ready') ? 60000 : 10000;
    clearTimeout(S._providerPollTimer);
    if (S._providerPollActive) S._providerPollTimer = setTimeout(checkProviderStatus, interval);
  }).catch(function() {
    if (!S._providerPollActive && !force) return;
    S._providerStatus = null;
    clearTimeout(S._providerPollTimer);
    if (S._providerPollActive) S._providerPollTimer = setTimeout(checkProviderStatus, 30000);
  });
}/* @split-end s0056 */
/* @split-statement s0059 */

function renderProviderBanner() {
  var existing = document.getElementById('memda-provider-banner');
  var noneEligible = !!(S._providerStatus && S._providerStatus.configured && S._providerStatus.routesEligible === false);
  if (!S._providerStatus || (S._providerStatus.setupAction === 'ready' && !noneEligible)) {
    if (existing) existing.remove();
    return;
  }
  var d = S._providerStatus;
  var msg = 'No AI provider configured — Memda is in limited mode.';
  var btnHtml = '';
  if (d.configured && (d.anyAvailable === false || noneEligible)) {
    msg = 'AI providers are configured, but none are available right now.';
    btnHtml = '<button class="memda-btn primary" onclick="navTo(\'setup\')">Open Setup</button>';
  } else if (d.setupAction === 'auto-register-detected') {
    var types = (d.detected || []).map(function(x) { return x.type; }).join(', ');
    msg = 'Found existing API keys (' + types + ') — activate to get started.';
    btnHtml = '<button class="memda-btn" onclick="MD._registerDetectedProviders()">Use detected providers</button>';
  } else if (d.setupAction === 'ollama-install' || d.setupAction === 'ollama-start' || d.setupAction === 'ollama-pull-model') {
    var rec = d.ollamaRecommendation;
    if (rec) msg = 'No AI provider. Set up free local AI (' + rec.label + ', ' + rec.size + ' download).';
    btnHtml = '<button class="memda-btn" onclick="MD._startOllamaSetup(this)">Set up free local AI</button>';
  } else {
    btnHtml = '<button class="memda-btn" onclick="navTo(\'setup\')">Add API key</button>';
  }
  var html = '<div id="memda-provider-banner" class="md-provider-setup-banner">'
    + '<span>' + S.esc(msg) + '</span><div class="md-provider-setup-actions">' + btnHtml + '</div></div>';
  if (existing) {
    existing.outerHTML = html;
  } else {
    var container = document.querySelector('.memda-chat-container');
    if (container) {
      container.insertAdjacentHTML('afterbegin', html);
    } else if (S.currentView === 'chat') {
      _rerenderChatPane();
    }
  }
}/* @split-end s0059 */
/* @split-statement s0065 */

function checkServiceAlerts() {
  S.api('/alerts').then(function(d) {
    var alerts = d.alerts || [];
    S._serviceAlerts = alerts;
    S._serviceHealth = d.summary || buildClientServiceHealth(alerts);
    renderServiceAlerts(alerts, S._serviceHealth);
    clearTimeout(S._alertsPollTimer);
    S._alertsPollTimer = setTimeout(checkServiceAlerts, 60000);
  }).catch(function(err) {
    console.warn('[MEMDA] service alert check failed:', err && err.message ? err.message : err);
    clearTimeout(S._alertsPollTimer);
    S._alertsPollTimer = setTimeout(checkServiceAlerts, 60000);
  });
}/* @split-end s0065 */
/* @split-statement s0066 */

function serviceAlertSkillName(alert) {
  if (!alert) return '';
  if (alert.skill) return String(alert.skill);
  var service = String(alert.service || '');
  if (service && service !== 'ai_provider' && service !== 'system') return service;
  var msg = String(alert.message || '');
  var quoted = msg.match(/Skill\s+"([^"]+)"/i);
  if (quoted) return quoted[1];
  var named = msg.match(/Skill\s+([A-Za-z0-9_.-]+)/i);
  return named ? named[1] : '';
}/* @split-end s0066 */
/* @split-statement s0067 */

function serviceAlertProviderIssueType(issue) {
  return String(issue && issue.type || '').toLowerCase();
}/* @split-end s0067 */
/* @split-statement s0068 */

function serviceAlertIsStickyProviderIssue(issue) {
  var text = [
    serviceAlertProviderIssueType(issue),
    issue && issue.title,
    issue && issue.message,
  ].filter(Boolean).join(' ').toLowerCase();
  return /auth|quota|billing|credit|insufficient|invalid|forbidden|unauthorized|permission/.test(text);
}/* @split-end s0068 */
/* @split-statement s0069 */

function serviceAlertMatchesActiveProvider(issue) {
  if (!issue) return false;
  var active = S._cachedActiveModel || {};
  var activeProvider = String(active.provider || '').toLowerCase();
  var activeModel = String(active.model || '').toLowerCase();
  var provider = String(issue.provider || '').toLowerCase();
  var model = String(issue.model || '').toLowerCase();
  if (activeProvider && provider && activeProvider === provider) return true;
  if (activeModel && model && activeModel === model) return true;
  return !activeProvider && !activeModel;
}/* @split-end s0069 */
/* @split-statement s0070 */

function serviceAlertIsCurrentProviderIssue(issue) {
  if (!serviceAlertMatchesActiveProvider(issue)) return false;
  if (serviceAlertIsStickyProviderIssue(issue)) return true;
  var created = Date.parse(issue.createdAt || issue.created_at || '');
  if (!Number.isFinite(created)) return true;
  return Date.now() - created <= 6 * 60 * 60 * 1000;
}/* @split-end s0070 */
/* @split-statement s0071 */

function publicServiceAlert(alert) {
  return {
    id: alert.id || '',
    service: alert.service || '',
    type: alert.type || '',
    title: alert.title || '',
    message: alert.message || '',
    severity: alert.severity || '',
    action: alert.action || '',
    action_label: alert.action_label || '',
    action_url: alert.action_url || '',
    created_at: alert.created_at || '',
    skill: serviceAlertSkillName(alert),
  };
}/* @split-end s0071 */
/* @split-statement s0072 */

function summarizeProviderIssueForHealth(issue) {
  return {
    id: issue.id || '',
    type: issue.type || '',
    severity: issue.severity || 'error',
    title: issue.title || 'AI provider issue',
    message: issue.message || '',
    provider: issue.provider || '',
    model: issue.model || '',
    status: issue.status || '',
    action_url: issue.actionUrl || issue.action_url || '/setup.html',
    action_label: issue.actionLabel || issue.action_label || 'Open Setup',
    created_at: issue.createdAt || issue.created_at || '',
  };
}/* @split-end s0072 */
/* @split-statement s0073 */

function buildClientServiceHealth(alerts) {
  alerts = Array.isArray(alerts) ? alerts : [];
  var providerIssues = alerts.map(_normalizeProviderIssue).filter(Boolean).sort(function(a, b) {
    return Date.parse(b.createdAt || b.created_at || '') - Date.parse(a.createdAt || a.created_at || '');
  });
  var currentIssue = null;
  for (var i = 0; i < providerIssues.length; i++) {
    if (serviceAlertIsCurrentProviderIssue(providerIssues[i])) {
      currentIssue = providerIssues[i];
      break;
    }
  }
  var disabled = alerts.filter(function(a) { return String(a && a.type || '').toLowerCase() === 'skill_disabled'; }).map(publicServiceAlert);
  var integrations = alerts.filter(function(a) {
    return !_normalizeProviderIssue(a) && String(a && a.type || '').toLowerCase() !== 'skill_disabled' && isSessionsIntegrationAlert(a);
  }).map(publicServiceAlert);
  var systems = alerts.filter(function(a) {
    return !_normalizeProviderIssue(a) && String(a && a.type || '').toLowerCase() !== 'skill_disabled' && !isSessionsIntegrationAlert(a);
  }).map(publicServiceAlert);
  var history = providerIssues.filter(function(issue) {
    return !currentIssue || issue.id !== currentIssue.id;
  }).map(summarizeProviderIssueForHealth);
  var level = currentIssue ? (currentIssue.severity === 'warning' ? 'warning' : 'error') : ((disabled.length || integrations.length) ? 'warning' : ((history.length || systems.length) ? 'info' : 'ok'));
  return {
    level: level,
    title: currentIssue ? currentIssue.title : (level === 'ok' ? 'Memda services healthy' : (level === 'info' ? 'Older service history' : 'Background services need review')),
    message: currentIssue ? currentIssue.message : (level === 'ok' ? 'No current service blocker.' : 'Review provider history, disabled skills, or integrations below.'),
    current_issue: currentIssue ? summarizeProviderIssueForHealth(currentIssue) : null,
    disabled_skills: disabled,
    integration_alerts: integrations,
    provider_history: history,
    system_alerts: systems,
    counts: {
      total: alerts.length,
      current: currentIssue ? 1 : 0,
      disabled_skills: disabled.length,
      integration: integrations.length,
      provider_history: history.length,
      system: systems.length,
    },
  };
}/* @split-end s0073 */
/* @split-statement s0074 */

function serviceAlertPresentation(alert) {
  var providerIssue = _normalizeProviderIssue(alert);
  var kind = providerIssue ? 'provider' : (alert.type === 'auth_expired' ? 'error' : 'warning');
  return {
    providerIssue: providerIssue,
    kind: kind,
    icon: kind === 'provider' || kind === 'error' ? '!' : kind === 'info' ? '&#8593;' : '&#9679;',
    message: providerIssue ? providerIssue.message : (alert.message || ''),
  };
}/* @split-end s0074 */
/* @split-statement s0075 */

function safeServiceAlertId(alert) {
  return S.esc(alert && alert.id != null ? alert.id : '').replace(/'/g, '&#39;');
}/* @split-end s0075 */
/* @split-statement s0076 */

function serviceAlertActionHtml(alert, safeId) {
  var actionBtn = '';
  var actionLabel = S.esc(alert.action_label || 'Fix');
  var providerIssue = _normalizeProviderIssue(alert);
  if (providerIssue) {
    actionBtn = ' <button class="md-service-alert-action" type="button" onclick="MD._testProviderFromAlert(\'' + safeId + '\')">Test</button>'
      + ' <button class="md-service-alert-action" type="button" onclick="navTo(\'setup\')">Setup</button>';
  } else if (String(alert.type || '').toLowerCase() === 'skill_disabled') {
    actionBtn = ' <button class="md-service-alert-action" type="button" onclick="MD._reviewSkillAlert(\'' + safeId + '\')">Review</button>'
      + ' <button class="md-service-alert-action" type="button" onclick="MD._enableSkillFromAlert(\'' + safeId + '\')">Re-enable</button>';
  } else if (alert.action === 'repair_slack_owner') {
    var actionName = S.esc(alert.action || 'custom').replace(/'/g, '&#39;');
    actionBtn = ' <button class="md-service-alert-action" type="button" onclick="MD._runAlertAction(\'' + safeId + '\', \'' + actionName + '\')">' + actionLabel + '</button>';
  } else if (alert.action === 'gws_reauth') {
    actionBtn = ' <button class="md-service-alert-action" type="button" onclick="MD._reconnectGwsAlert(\'' + safeId + '\')">' + actionLabel + '</button>';
  } else if (alert.action_url && /^(\/|https?:\/\/)/.test(alert.action_url)) {
    actionBtn = ' <a href="' + S.esc(alert.action_url) + '" class="md-service-alert-action">' + actionLabel + '</a>';
  }
  return actionBtn;
}/* @split-end s0076 */
/* @split-statement s0077 */

function serviceAlertItemHtml(alert) {
  var presentation = serviceAlertPresentation(alert);
  var safeId = safeServiceAlertId(alert);
  var dismissBtn = '<button class="md-service-alert-dismiss" type="button" onclick="MD._dismissAlert(\'' + safeId + '\')" title="Dismiss">&times;</button>';
  return '<div class="md-service-alert-item ' + presentation.kind + '">'
    + '<span class="md-service-alert-icon">' + presentation.icon + '</span>'
    + '<span class="md-service-alert-text">' + S.esc(presentation.message) + serviceAlertActionHtml(alert, safeId) + '</span>'
    + dismissBtn + '</div>';
}/* @split-end s0077 */
/* @split-statement s0078 */

function serviceAlertById(alertId) {
  for (var i = 0; i < S._serviceAlerts.length; i++) {
    if (String(S._serviceAlerts[i].id) === String(alertId)) return S._serviceAlerts[i];
  }
  return null;
}/* @split-end s0078 */
/* @split-statement s0079 */

function serviceAlertSummaryMeta(health) {
  var counts = (health && health.counts) || {};
  var parts = [];
  if (health && health.current_issue) parts.push('current blocker');
  if (counts.disabled_skills) parts.push(counts.disabled_skills + ' disabled skill' + (counts.disabled_skills === 1 ? '' : 's'));
  if (counts.integration) parts.push(counts.integration + ' integration');
  if (counts.provider_history) parts.push(counts.provider_history + ' older provider');
  if (counts.system) parts.push(counts.system + ' system');
  return parts.length ? parts.join(' · ') : 'No alerts';
}/* @split-end s0079 */
/* @split-statement s0080 */

function serviceAlertDisplayTime(value) {
  var t = Date.parse(value || '');
  if (!Number.isFinite(t)) return '';
  try {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(t));
  } catch {
    return new Date(t).toLocaleString();
  }
}/* @split-end s0080 */
/* @split-statement s0081 */

function renderHealthIssue(issue) {
  if (!issue) return '';
  var safeId = S.esc(issue.id || '').replace(/'/g, '&#39;');
  var provider = [issue.provider, issue.model].filter(Boolean).join(' / ');
  var when = serviceAlertDisplayTime(issue.created_at);
  return '<div class="md-health-current">'
    + '<div class="md-health-current-copy">'
    + '<div class="md-health-current-title">' + S.esc(issue.title || 'Current provider issue') + '</div>'
    + '<div class="md-health-current-body">' + S.esc(issue.message || '') + '</div>'
    + '<div class="md-health-current-meta">' + S.esc([provider, when].filter(Boolean).join(' · ')) + '</div>'
    + '</div>'
    + '<div class="md-health-current-actions">'
    + '<button class="memda-btn primary" type="button" onclick="MD._testProviderFromAlert(\'' + safeId + '\')">Test provider</button>'
    + '<button class="memda-btn" type="button" onclick="navTo(\'setup\')">Open Setup</button>'
    + '<button class="md-service-alert-dismiss" type="button" onclick="MD._dismissAlert(\'' + safeId + '\')" title="Dismiss">&times;</button>'
    + '</div>'
    + '</div>';
}/* @split-end s0081 */
/* @split-statement s0083 */

function renderHealthGroup(title, alerts, opts) {
  opts = opts || {};
  if (!alerts || !alerts.length) return '';
  var open = opts.open ? ' open' : '';
  var rows = alerts.map(function(alert) {
    var source = serviceAlertById(alert.id) || alert;
    return serviceAlertItemHtml(source);
  }).join('');
  var dismissAll = '';
  if (opts.groupKey) {
    S._healthGroupDismissIds[opts.groupKey] = alerts.map(function(a) { return a.id; }).filter(Boolean);
    // stopPropagation/preventDefault so clicking it doesn't toggle the <details>.
    dismissAll = '<button class="md-health-group-dismiss-all" type="button" title="Dismiss all in this group"'
      + ' onclick="event.preventDefault();event.stopPropagation();MD._dismissAllInGroup(\'' + S.esc(opts.groupKey) + '\')">Dismiss all</button>';
  }
  return '<details class="md-health-group"' + open + '>'
    + '<summary><span>' + S.esc(title) + '</span>' + dismissAll + '<strong>' + alerts.length + '</strong></summary>'
    + '<div class="md-health-group-body">' + rows + '</div>'
    + '</details>';
}/* @split-end s0083 */
/* @split-statement s0084 */

function renderServiceHealthPanel(alerts, health) {
  health = health || buildClientServiceHealth(alerts);
  if ((!alerts || !alerts.length) && (!health || health.level === 'ok')) return '';
  var level = health.level || 'info';
  var html = '<div id="memda-service-alerts" class="md-service-alerts md-health-card ' + S.esc(level) + '">';
  html += '<div class="md-health-header">';
  html += '<div class="md-health-status-dot" aria-hidden="true"></div>';
  html += '<div class="md-health-title-block"><div class="md-service-alerts-title">Service Health</div>';
  // With a current issue the header keeps the section name and the meta
  // line only — the renderHealthIssue card below carries the title, the message
  // and the actions, so the same sentence never prints twice (one alert per
  // condition).
  if (!health.current_issue) {
    html += '<div class="md-health-title">' + S.esc(health.title || 'Memda services') + '</div>'
      + '<div class="md-health-message">' + S.esc(health.message || '') + '</div>';
  }
  html += '</div>';
  html += '<div class="md-health-meta">' + S.esc(serviceAlertSummaryMeta(health)) + '</div>';
  html += '</div>';
  if (health.current_issue) html += renderHealthIssue(health.current_issue);
  if (health.integration_alerts && health.integration_alerts.length) {
    html += renderHealthGroup('Integrations', health.integration_alerts, { open: !health.current_issue, groupKey: 'integration' });
  }
  if (health.disabled_skills && health.disabled_skills.length) {
    html += renderHealthGroup('Disabled background skills', health.disabled_skills, { open: !health.current_issue && !(health.integration_alerts || []).length, groupKey: 'disabled_skills' });
  }
  if (health.provider_history && health.provider_history.length) {
    html += renderHealthGroup('Older provider history', health.provider_history, { open: false, groupKey: 'provider_history' });
  }
  if (health.system_alerts && health.system_alerts.length) {
    html += renderHealthGroup('System alerts', health.system_alerts, { open: !health.current_issue && !(health.integration_alerts || []).length && !(health.disabled_skills || []).length, groupKey: 'system' });
  }
  html += '</div>';
  return html;
}/* @split-end s0084 */
/* @split-statement s0085 */

function serviceAlertSearchText(alert) {
  return [
    alert && alert.id,
    alert && alert.type,
    alert && alert.service,
    alert && alert.provider,
    alert && alert.integration,
    alert && alert.action,
    alert && alert.message,
  ].filter(Boolean).join(' ').toLowerCase();
}/* @split-end s0085 */
/* @split-statement s0086 */

function isSessionsIntegrationAlert(alert) {
  if (!alert) return false;
  var action = String(alert.action || '').toLowerCase();
  var type = String(alert.type || '').toLowerCase();
  if (action === 'gws_reauth' || action === 'repair_slack_owner') return true;
  if (type === 'auth_expired') return true;
  var text = serviceAlertSearchText(alert);
  var namesIntegration = /(slack|gws|google|gmail|calendar|drive|oauth)/.test(text);
  var needsAuth = /(auth|reauth|reconnect|expired|token|owner_identity_missing)/.test(text);
  return namesIntegration && needsAuth;
}/* @split-end s0086 */
/* @split-statement s0087 */

function ensureStandupServiceAlertsContainer() {
  var existing = document.getElementById('standup-service-alerts');
  if (existing) return existing;
  var search = document.getElementById('standup-search');
  if (!search || !search.parentNode) return null;
  var node = document.createElement('div');
  node.id = 'standup-service-alerts';
  node.className = 'standup-service-alerts';
  search.parentNode.insertBefore(node, search.nextSibling);
  return node;
}/* @split-end s0087 */
/* @split-statement s0088 */

function renderStandupServiceAlerts(alerts) {
  var container = ensureStandupServiceAlertsContainer();
  if (!container) return;
  var integrationAlerts = (alerts || []).filter(isSessionsIntegrationAlert);
  if (!integrationAlerts.length) {
    container.className = 'standup-service-alerts';
    container.innerHTML = '';
    return;
  }
  container.className = 'standup-service-alerts active md-service-alerts';
  container.innerHTML = '<div class="md-service-alerts-title">Integration Alerts</div>'
    + integrationAlerts.map(serviceAlertItemHtml).join('');
}/* @split-end s0088 */
/* @split-statement s0089 */

// The sub-nav health pill's model — `{level, label, title}`, or null
// when there is nothing to show. The level decides the colour, the label is the
// text, and `title` is the summary message. `current_issue.title` wins when an
// issue is current (one condition, one label); otherwise the count of things a
// human still has to act on. `ok`/`info` are deliberately silent.
function pillModel(health) {
  if (!health || typeof health !== 'object') return null;
  var level = String(health.level || '');
  if (level !== 'warning' && level !== 'error') return null;
  var label;
  var issue = health.current_issue;
  if (issue && issue.title) {
    label = String(issue.title);
  } else {
    var n = (health.disabled_skills || []).length
      + (health.integration_alerts || []).length
      + (health.system_alerts || []).filter(function(alert) {
        return String((alert && alert.severity) || '') === 'error';
      }).length;
    label = n + ' health notice' + (n === 1 ? '' : 's');
  }
  return { level: level, label: label, title: String(health.message || '') };
}/* @split-end s0089 */
/* @split-statement s0090 */

// The pill lives on the shell (one per mounted surface); the panel has no pill of
// its own to update before a shell exists, so an absent shell is a no-op.
function syncHealthPill(health) {
  if (!S._shell || typeof S._shell.setHealth !== 'function') return;
  S._shell.setHealth(pillModel(health));
}/* @split-end s0090 */
/* @split-statement s0091 */

function renderServiceAlerts(alerts, health) {
  renderStandupServiceAlerts(alerts);
  health = health || S._serviceHealth || null;
  var html = renderServiceHealthPanel(alerts, health);
  // Every render — poll, dismiss, repair, view mount — refreshes the pill.
  syncHealthPill(health);
  var existing = document.getElementById('memda-service-alerts');
  // The ONE writer target. The System view owns the slot; a view without one
  // (Chat, Inbox, Jobs, …) shows the pill instead of the panel, never a panel
  // injected above whatever container happens to be on screen.
  var slot = document.getElementById('memda-service-alerts-slot');
  if (slot) {
    slot.innerHTML = html || '';
    return;
  }
  if (!html) {
    if (existing) existing.remove();
    return;
  }
  if (existing) existing.outerHTML = html;
}/* @split-end s0091 */
C.parts.browserPart1 = { _normalizeProviderIssue, _rememberProviderIssue, _providerIssueDetails, _renderProviderIssueBlock, _memdaStorage, _mapMemdaView, _buildMemdaViews, _memdaTransport, _ensureShell, _rerenderChatPane, _forEachChatMessage, checkProviderStatus, renderProviderBanner, checkServiceAlerts, serviceAlertSkillName, serviceAlertProviderIssueType, serviceAlertIsStickyProviderIssue, serviceAlertMatchesActiveProvider, serviceAlertIsCurrentProviderIssue, publicServiceAlert, summarizeProviderIssueForHealth, buildClientServiceHealth, serviceAlertPresentation, safeServiceAlertId, serviceAlertActionHtml, serviceAlertItemHtml, serviceAlertById, serviceAlertSummaryMeta, serviceAlertDisplayTime, renderHealthIssue, renderHealthGroup, renderServiceHealthPanel, serviceAlertSearchText, isSessionsIntegrationAlert, ensureStandupServiceAlertsContainer, renderStandupServiceAlerts, pillModel, syncHealthPill, renderServiceAlerts };

})(window.__MemdaCore);
