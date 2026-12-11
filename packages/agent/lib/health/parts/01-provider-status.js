'use strict';
const S = require('../state');
const alertStore = require('../../service-alert-store');

// A provider row may
// supply the summary TITLE only while it is younger than this window. A four-month-old auth row is
// still a real record (it stays in the body history) but it is not a current blocker, so it must not
// headline the page.
const PROVIDER_ISSUE_TITLE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;



function asTime(value) {
  const t = value ? Date.parse(value) : NaN;
  return Number.isFinite(t) ? t : 0;
}

function normalizedProviderIssue(alert) {
  if (!alert || typeof alert !== 'object') return null;
  const issue = alert.providerError || alert.provider_error || {};
  const type = String(issue.type || alert.type || '').toLowerCase();
  const service = String(alert.service || '').toLowerCase();
  const looksProvider = service === 'ai_provider' || type.startsWith('ai_provider') || !!alert.provider || !!issue.provider;
  if (!looksProvider) return null;
  return {
    id: alert.id || '',
    type: issue.type || alert.type || 'provider_error',
    severity: issue.severity || alert.severity || 'error',
    title: issue.title || alert.title || 'AI provider issue',
    message: issue.userMessage || issue.message || alert.message || 'Memda could not get a provider response.',
    provider: issue.provider || alert.provider || '',
    model: issue.model || alert.model || '',
    status: issue.status || alert.status || '',
    rawMessage: issue.rawMessage || issue.raw_message || alert.rawMessage || '',
    actionUrl: issue.actionUrl || issue.action_url || alert.action_url || '/setup.html',
    actionLabel: issue.actionLabel || issue.action_label || alert.action_label || 'Open Setup',
    created_at: alert.created_at || issue.createdAt || issue.created_at || '',
  };
}

function providerMatches(issue, activeProvider, activeModel) {
  if (!issue) return false;
  const provider = String(issue.provider || '').toLowerCase();
  const model = String(issue.model || '').toLowerCase();
  const ap = String(activeProvider || '').toLowerCase();
  const am = String(activeModel || '').toLowerCase();
  if (ap && provider && provider === ap) return true;
  if (am && model && model === am) return true;
  return !ap && !am;
}

function isStickyProviderIssue(issue) {
  const text = `${issue.type || ''} ${issue.title || ''} ${issue.message || ''}`.toLowerCase();
  return /auth|quota|billing|credit|insufficient|invalid|forbidden|unauthorized|permission/.test(text);
}

function providerStatusMatchesIssue(status, issue) {
  if (!status || !issue) return false;
  const statusProvider = String(status.provider || '').toLowerCase();
  const issueProvider = String(issue.provider || '').toLowerCase();
  const statusModel = String(status.model || '').toLowerCase();
  const issueModel = String(issue.model || '').toLowerCase();
  if (statusProvider && issueProvider && statusProvider !== issueProvider) return false;
  if (statusModel && issueModel && statusModel !== issueModel) return false;
  return !!(statusProvider || statusModel);
}

function isCurrentProviderIssue(issue, opts = {}, nowMs) {
  if (!providerMatches(issue, opts.activeProvider, opts.activeModel)) return false;
  const reference = Number.isFinite(Number(nowMs))
    ? Number(nowMs)
    : (Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now());
  const maxAgeMs = Number.isFinite(Number(opts.maxAgeMs)) ? Number(opts.maxAgeMs) : PROVIDER_ISSUE_TITLE_MAX_AGE_MS;
  // An age-stale row never supplies the summary title — sticky or not. This is what stops a
  // four-month-old auth row headlining the page (the pre-fix code let the sticky short-circuit win).
  const created = asTime(issue.created_at);
  if (created && reference - created > maxAgeMs) return false;
  if (isStickyProviderIssue(issue)) return true;
  if (opts.providerStatus?.ok === true && providerStatusMatchesIssue(opts.providerStatus, issue)) return false;
  if (!created) return true;
  return reference - created <= (opts.transientProviderMaxAgeMs || S.TRANSIENT_PROVIDER_ISSUE_MAX_AGE_MS);
}

function skillNameFromAlert(alert) {
  if (!alert) return '';
  if (alert.skill) return String(alert.skill);
  const service = String(alert.service || '');
  if (service && service !== 'ai_provider' && service !== 'system') return service;
  const msg = String(alert.message || '');
  const quoted = msg.match(/Skill\s+"([^"]+)"/i);
  if (quoted) return quoted[1];
  const named = msg.match(/Skill\s+([A-Za-z0-9_.-]+)/i);
  return named ? named[1] : '';
}

function isDisabledSkillAlert(alert) {
  return !!alert && String(alert.type || '').toLowerCase() === 'skill_disabled';
}

function isIntegrationAlert(alert) {
  if (!alert || isDisabledSkillAlert(alert)) return false;
  const type = String(alert.type || '').toLowerCase();
  const action = String(alert.action || '').toLowerCase();
  const text = [alert.service, alert.message, alert.integration].filter(Boolean).join(' ').toLowerCase();
  if (action === 'gws_reauth' || action === 'repair_slack_owner') return true;
  if (type === 'auth_expired' || type === 'owner_identity_missing') return true;
  return /(slack|gws|google|gmail|calendar|drive|oauth)/.test(text)
    && /(auth|reauth|reconnect|expired|token|owner)/.test(text);
}

function publicAlert(alert) {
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
  };
}

function summarizeProviderIssue(issue, nowMs) {
  const created = asTime(issue.created_at);
  return {
    id: issue.id,
    type: issue.type,
    severity: issue.severity,
    title: issue.title,
    message: issue.message,
    provider: issue.provider,
    model: issue.model,
    status: issue.status,
    action_url: issue.actionUrl,
    action_label: issue.actionLabel,
    created_at: issue.created_at,
    age_ms: created ? Math.max(0, nowMs - created) : null,
  };
}

function summarizeProviderStatus(status, nowMs) {
  if (!status || typeof status !== 'object') return null;
  const checked = asTime(status.checked_at);
  return {
    provider: status.provider || '',
    model: status.model || '',
    ok: status.ok === true,
    status: status.status || (status.ok === true ? 'ok' : 'error'),
    source: status.source || '',
    error_type: status.error_type || '',
    error: status.error || '',
    latency_ms: status.latency_ms ?? null,
    checked_at: status.checked_at || '',
    age_ms: checked ? Math.max(0, nowMs - checked) : null,
    diagnostics: status.diagnostics || null,
  };
}

function providerStatusIssue(status) {
  if (!status || status.ok !== false) return null;
  return {
    id: S.providerStatusIssueId(status.provider, status.model),
    type: 'provider_probe_failed',
    severity: 'warning',
    title: 'Provider probe failed',
    message: status.error || 'The active provider did not pass the latest connectivity probe.',
    provider: status.provider || '',
    model: status.model || '',
    status: status.status || 'error',
    action_url: '/setup.html',
    action_label: 'Open Setup',
    created_at: status.checked_at || '',
    age_ms: status.age_ms ?? null,
  };
}

function buildServiceHealth(alerts, options = {}) {
  const list = Array.isArray(alerts) ? alerts.filter(Boolean) : [];
  const nowMs = options.nowMs || Date.now();
  const providerStatus = summarizeProviderStatus(options.providerStatus, nowMs);
  const providerIssues = list
    .map(normalizedProviderIssue)
    .filter(Boolean)
    .sort((a, b) => asTime(b.created_at) - asTime(a.created_at));

  const currentIssue = providerIssues.find((issue) => isCurrentProviderIssue(issue, options, nowMs)) || null;
  const currentProbeIssue = currentIssue ? null : providerStatusIssue(providerStatus);
  const visibleCurrentIssue = currentIssue ? summarizeProviderIssue(currentIssue, nowMs) : currentProbeIssue;
  const currentIssueId = currentIssue && currentIssue.id;
  const providerHistory = providerIssues
    .filter((issue) => issue.id !== currentIssueId)
    .map((issue) => summarizeProviderIssue(issue, nowMs));

  const disabledSkills = list.filter(isDisabledSkillAlert).map((alert) => ({
    ...publicAlert(alert),
    skill: skillNameFromAlert(alert),
  }));
  const integrationAlerts = list
    .filter((alert) => !normalizedProviderIssue(alert) && !isDisabledSkillAlert(alert) && isIntegrationAlert(alert))
    .map(publicAlert);
  const systemAlerts = list
    .filter((alert) => !normalizedProviderIssue(alert) && !isDisabledSkillAlert(alert) && !isIntegrationAlert(alert))
    .map(publicAlert);

  // Age expiry governs the SUMMARY only. `disabledSkills`/`integrationAlerts`/`providerHistory`/
  // `systemAlerts` keep every record (the body list); the `summary*` views below — which supply the
  // summary title, its per-kind counts and the level — drop anything past the 30-day window.
  const fresh = (row) => alertStore.summaryEligible(row, nowMs);
  const summaryDisabledSkills = disabledSkills.filter(fresh);
  const summaryIntegrations = integrationAlerts.filter(fresh);
  const summaryHistory = providerHistory.filter(fresh);
  const summarySystems = systemAlerts.filter(fresh);

  let level = 'ok';
  if (currentIssue) level = currentIssue.severity === 'warning' ? 'warning' : 'error';
  else if (currentProbeIssue) level = 'warning';
  else if (summaryIntegrations.length || summaryDisabledSkills.length || summarySystems.some((a) => a.severity === 'error')) level = 'warning';
  else if (summaryHistory.length || summarySystems.length) level = 'info';

  const activeLabel = [options.activeProvider, options.activeModel].filter(Boolean).join(' / ');
  let title = 'Memda services healthy';
  let message = activeLabel ? `${activeLabel} has no current service blocker.` : 'No current service blocker.';
  if (currentIssue) {
    title = currentIssue.title || 'Current provider issue';
    message = currentIssue.message;
  } else if (currentProbeIssue) {
    title = currentProbeIssue.title;
    message = currentProbeIssue.message;
  } else if (summaryIntegrations.length || summaryDisabledSkills.length) {
    title = 'Background services need review';
    const parts = [];
    if (summaryDisabledSkills.length) parts.push(`${summaryDisabledSkills.length} disabled skill${summaryDisabledSkills.length === 1 ? '' : 's'}`);
    if (summaryIntegrations.length) parts.push(`${summaryIntegrations.length} integration alert${summaryIntegrations.length === 1 ? '' : 's'}`);
    message = parts.join(' and ') + '.';
  } else if (summaryHistory.length || summarySystems.length) {
    title = 'Older service history';
    message = 'No current blocker, but older provider or system alerts are available for review.';
  }

  return {
    level,
    title,
    message,
    active_provider: {
      provider: options.activeProvider || '',
      model: options.activeModel || '',
    },
    provider_status: providerStatus,
    current_issue: visibleCurrentIssue,
    disabled_skills: disabledSkills,
    integration_alerts: integrationAlerts,
    provider_history: providerHistory,
    system_alerts: systemAlerts,
    counts: {
      total: list.filter(fresh).length,
      current: visibleCurrentIssue ? 1 : 0,
      disabled_skills: summaryDisabledSkills.length,
      integration: summaryIntegrations.length,
      provider_history: summaryHistory.length,
      system: summarySystems.length,
    },
    updated_at: new Date(nowMs).toISOString(),
  };
}
exports.PROVIDER_ISSUE_TITLE_MAX_AGE_MS = PROVIDER_ISSUE_TITLE_MAX_AGE_MS;
exports.asTime = asTime;
exports.normalizedProviderIssue = normalizedProviderIssue;
exports.providerMatches = providerMatches;
exports.isStickyProviderIssue = isStickyProviderIssue;
exports.providerStatusMatchesIssue = providerStatusMatchesIssue;
exports.isCurrentProviderIssue = isCurrentProviderIssue;
exports.skillNameFromAlert = skillNameFromAlert;
exports.isDisabledSkillAlert = isDisabledSkillAlert;
exports.isIntegrationAlert = isIntegrationAlert;
exports.publicAlert = publicAlert;
exports.summarizeProviderIssue = summarizeProviderIssue;
exports.summarizeProviderStatus = summarizeProviderStatus;
exports.providerStatusIssue = providerStatusIssue;
exports.buildServiceHealth = buildServiceHealth;
