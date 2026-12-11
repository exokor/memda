'use strict';
const S = require('../state');
const extractRetry = require('./02-extract-retry');



function recordProviderFailureAlert(providerError, brain, opts = {}) {
  if (!providerError) return { alerted: false };
  try {
    if (opts.recordHealth !== false) try {
      const { recordProviderHealthStatus } = require('../../provider-health-state');
      recordProviderHealthStatus({
        provider: providerError.provider || 'default',
        provider_id: providerError.providerId || null,
        model: providerError.model || '',
        ok: false,
        source: 'provider-error',
        error_type: providerError.type || 'provider_error',
        // Carry WHICH predicate decided the auth label into the
        // health record, so the circuit can tell a status-decided 401 from a
        // prose guess. Only an explicit 'prose' exempts an auth_error from the
        // immediate trip (see isImmediateCircuitFailure); a missing value keeps
        // the previous behaviour.
        auth_signal: providerError.auth_signal || null,
        error: providerError.rawMessage || providerError.userMessage || providerError.title || '',
        checked_at: providerError.createdAt || new Date().toISOString(),
      }, { brain, clearTransientAlerts: false });
    } catch { /* expected: this inner try only wraps the optional health-status side channel — a failure here must not stop the service alert below (planner.addServiceAlert) from being recorded, which is the alert this function exists to produce */ }
    const actionUrl = providerError.type === 'request_invariant'
      ? null
      : (providerError.actionUrl || '/setup.html');
    // addServiceAlert is now async (brainWrite-routed).
    // recordProviderFailureAlert stays sync (it's the CUSTOM_BRAIN_CALLS
    // recordProviderFailureAlert implementation — many sync callers) — REPORT
    // disposition on the fire-and-forget write instead of an unhandled rejection.
    require('../../../lib/service-alert-store').addServiceAlert(brain, {
      service: 'ai_provider',
      type: `ai_provider:${providerError.provider || 'default'}:${providerError.type}`,
      title: providerError.title,
      severity: providerError.severity || 'error',
      provider: providerError.provider || null,
      model: providerError.model || null,
      message: `${providerError.title}: ${providerError.userMessage}`,
      action_url: actionUrl,
      provider_error: providerError,
    }).catch((err) => require('../../../lib/error-sink').report('provider-error', 'record-failure-alert', err, { provider: providerError.provider }));
    return { alerted: true };
  } catch (err) {
    return { alerted: false, error: err.message };
  }
}

// One-line, secret-redacted human detail of a failed-provider error — for the
// routing-notice banner, so a degraded default surfaces WHY ("HTTP 404: anthropic
// error: model deepseek-v4-flash") instead of a bare "unreachable". Never throws.
function fallbackErrorDetail(err) {
  if (!err) return '';
  let raw = '';
  try { raw = extractRetry.buildRawMessage(err); }
  catch { try { raw = extractRetry.redactSecrets(String((err && err.message) || err || '')); } catch { raw = ''; } }
  raw = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  let status = 0;
  try { status = extractRetry.extractStatus(err); } catch { status = 0; }
  if (status && !new RegExp('\\b' + status + '\\b').test(raw)) raw = `HTTP ${status}: ${raw}`;
  return raw.slice(0, 200);
}
exports.recordProviderFailureAlert = recordProviderFailureAlert;
exports.fallbackErrorDetail = fallbackErrorDetail;
