'use strict';

// This module is a generic KV-store consumer, not a brain.js
// binding — it never requires brain.js (dependency-lint's layer:shared-memda
// rule keeps packages/agent/lib/** off memda-level modules like packages/agent/loops/brain-write.js),
// and its `kvStore` argument is whatever the caller hands in: a plain fake in
// packages/agent/tests/service-alert-store.test.js, or — in production — a small
// shim (see skills/skill-planner.js's `_serviceAlertKvStore`) whose `setKv`
// is itself brainWrite-backed so the actual persistence still routes through
// the read-only-aware seam. Because the write travels through an injected
// method rather than a literal `brain.setKv(...)` call, this file stays
// async-agnostic: `await kvStore.setKv(...)` resolves immediately for a
// synchronous fake and defers to the real routing decision for the shim.

function getServiceAlerts(kvStore) {
  try {
    const raw = kvStore?.getKv?.('service_alerts');
    const alerts = raw ? JSON.parse(raw) : [];
    return Array.isArray(alerts) ? alerts : [];
  } catch {
    return [];
  }
}

async function writeServiceAlerts(kvStore, alerts) {
  if (!kvStore || typeof kvStore.setKv !== 'function') {
    throw new Error('service alert store requires a brain writer');
  }
  await kvStore.setKv('service_alerts', JSON.stringify(alerts));
}

async function addServiceAlert(kvStore, alert, { now = Date.now } = {}) {
  const alerts = getServiceAlerts(kvStore);
  const existing = alerts.findIndex(row => (
    row.service === alert.service && row.type === alert.type
  ));
  if (existing >= 0) alerts.splice(existing, 1);
  const at = Number(now());
  alerts.push({
    ...alert,
    id: `${alert.service}:${alert.type}:${at}`,
    service: alert.service,
    type: alert.type,
    message: alert.message,
    action_url: alert.action_url || null,
    created_at: new Date(at).toISOString(),
  });
  while (alerts.length > 20) alerts.shift();
  await writeServiceAlerts(kvStore, alerts);
}

async function dismissServiceAlert(kvStore, alertId) {
  await writeServiceAlerts(kvStore, getServiceAlerts(kvStore).filter(row => row.id !== alertId));
}

async function clearServiceAlerts(kvStore, service) {
  const alerts = getServiceAlerts(kvStore).filter((row) => {
    if (service === 'slack') {
      return !(row.service === 'slack'
        || (typeof row.service === 'string' && row.service.startsWith('slack-')));
    }
    return row.service !== service;
  });
  await writeServiceAlerts(kvStore, alerts);
}

function providerAlertMatches(alert, provider, model) {
  const providerNeedle = String(provider || '').trim().toLowerCase();
  const modelNeedle = String(model || '').trim().toLowerCase();
  const providerError = alert?.provider_error || alert?.providerError || {};
  const alertProvider = String(providerError.provider || alert?.provider || '').trim().toLowerCase();
  const alertModel = String(providerError.model || alert?.model || '').trim().toLowerCase();
  if (providerNeedle && alertProvider && alertProvider !== providerNeedle) return false;
  if (modelNeedle && alertModel && alertModel !== modelNeedle) return false;
  if (providerNeedle && !alertProvider
      && !String(alert?.type || '').toLowerCase().includes(providerNeedle)) return false;
  return true;
}

function isTransientProviderAlert(alert) {
  const providerError = alert?.provider_error || alert?.providerError || {};
  const text = [
    alert?.service,
    alert?.type,
    alert?.title,
    alert?.message,
    providerError.type,
    providerError.title,
    providerError.message,
    providerError.userMessage,
  ].filter(Boolean).join(' ').toLowerCase();
  if (!text.includes('ai_provider') && String(alert?.service || '') !== 'ai_provider') return false;
  if (/auth|quota|billing|credit|insufficient|invalid|forbidden|unauthorized|permission/.test(text)) {
    return false;
  }
  return /timeout|timed out|abort|aborted|network|unavailable|overloaded|rate_limit|connection|reset|econn/.test(text);
}

// Summary currency is
// INDEPENDENT of isTransientProviderAlert's deliberate "auth/quota are sticky" rule above: a real
// credential fault must not vanish on its own, but no 30-day-old alert is a current blocker either.
// This decides only whether a row may be promoted into the Memda summary render — the record is
// never deleted and never leaves the body list (getServiceAlerts still returns it).
const SUMMARY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function summaryEligible(alert, now = Date.now()) {
  const created = Date.parse(alert && alert.created_at);
  if (!Number.isFinite(created)) return true; // an unparseable created_at cannot be proven stale
  const reference = Number(now);
  if (!Number.isFinite(reference)) return true;
  return reference - created <= SUMMARY_MAX_AGE_MS;
}

async function clearRecoveredProviderAlerts(kvStore, { provider, model } = {}) {
  const before = getServiceAlerts(kvStore);
  const after = before.filter((alert) => (
    !isTransientProviderAlert(alert) || !providerAlertMatches(alert, provider, model)
  ));
  if (after.length !== before.length) await writeServiceAlerts(kvStore, after);
  return { cleared: before.length - after.length };
}

module.exports = {
  SUMMARY_MAX_AGE_MS,
  addServiceAlert,
  clearRecoveredProviderAlerts,
  clearServiceAlerts,
  dismissServiceAlert,
  getServiceAlerts,
  summaryEligible,
};
