'use strict';

const crypto = require('node:crypto');

const EVENT_FIELDS = Object.freeze({
  'interaction.requested': ['interactionId', 'goalId', 'attemptNo', 'tool', 'kind', 'source', 'completionMode'],
  'interaction.presented': ['interactionId', 'ctmSessionId', 'allowedActions'],
  'interaction.browser_opened': ['interactionId', 'displayOrigin', 'originDigest', 'success', 'errorClass'],
  'browser.control_transferred': ['interactionId', 'contextId', 'pageId', 'oldOwner', 'newOwner', 'leaseGeneration', 'reason', 'latencyMs'],
  'browser.origin_requested': ['interactionId', 'displayOrigin', 'originDigest', 'capabilityClass', 'decisionScope'],
  'browser.auth_boundary': ['interactionId', 'adapter', 'detectorClass', 'pageId', 'navigationEpoch'],
  'browser.auth_resolved': ['interactionId', 'predicateId', 'predicateVersion', 'pageId', 'navigationEpoch', 'latencyMs', 'resolutionRoute'],
  'interaction.resolved': ['interactionId', 'resolutionMode', 'semanticDigest', 'latencyMs'],
  'source.retry': ['interactionId', 'operationRef', 'attemptNo', 'resultClass'],
  'verification.applicability': ['artifactClasses', 'policy', 'requiredChecks', 'excludedScratchCount'],
  'outcome.projected': ['goalStatus', 'goalPhase', 'verificationStatus', 'verificationReason', 'interactionStatus', 'uiLabel'],
});

const METRICS = Object.freeze({
  pending_auth_age_ms: ['browserMode', 'source'],
  interaction_resolution: ['browserMode', 'resolver', 'result'],
  auth_retry_count: ['browserMode', 'source'],
  takeover_duration_ms: ['browserMode'],
  stale_lease_rejects: ['operation'],
  cross_origin_suspensions: ['capabilityClass'],
  browser_restart_recovery_latency_ms: ['browserMode', 'result'],
  code_changes_no_verifier: ['artifactClass'],
  non_code_verification_failure: ['artifactClass'],
  ui_api_state_divergence: ['surface'],
});

const IDENTIFIERS = new Set([
  'interactionId', 'goalId', 'ctmSessionId', 'contextId', 'pageId', 'leaseGeneration',
  'predicateId', 'operationRef',
]);
const INTEGER_FIELDS = new Set(['attemptNo', 'navigationEpoch', 'predicateVersion', 'latencyMs', 'excludedScratchCount']);
const ENUMS = Object.freeze({
  // The dotted spellings are the legacy tool names, kept so historical
  // rows still validate; the browser tools were renamed to satisfy the provider
  // tool-name constraint (see packages/agent/coding/browser/browser-tools.js).
  tool: new Set(['ask_user', 'browser_navigate', 'browser_observe', 'browser_action',
    'browser.navigate', 'browser.observe', 'browser.action', 'external_connector', 'external']),
  kind: new Set(['external_auth', 'pending_origin_consent', 'question', 'approval']),
  source: new Set(['ask_user', 'browser', 'browser_predicate', 'connector', 'manual', 'user_paste', 'user_upload', 'user_consent', 'external', 'atlassian_equivalent', 'unknown']),
  completionMode: new Set(['exact_continuation', 'manual_retry', 'question', 'approval']),
  allowedActions: new Set(['answer', 'approve', 'take_control', 'hand_back', 'retry', 'paste', 'upload', 'cancel']),
  errorClass: new Set(['none', 'unavailable', 'timeout', 'navigation', 'policy', 'stale', 'unknown']),
  oldOwner: new Set(['agent', 'user', 'none']), newOwner: new Set(['agent', 'user', 'none']),
  reason: new Set(['authentication_takeover', 'authentication_resolved', 'cancelled', 'expired', 'recovered', 'unknown']),
  capabilityClass: new Set(['origin_read', 'origin_interact', 'download', 'upload']),
  decisionScope: new Set(['explicit', 'once', 'session']),
  adapter: new Set(['managed', 'external']),
  detectorClass: new Set(['http_challenge', 'login_form', 'sso_redirect', 'passkey_prompt', 'captcha']),
  resolutionRoute: new Set(['managed_browser', 'external_attachment', 'connector', 'manual']),
  resolutionMode: new Set(['browser_predicate', 'connector', 'manual', 'user_paste', 'user_upload', 'user_consent', 'cancelled', 'expired', 'unknown']),
  resultClass: new Set(['resolved', 'pending', 'cancelled', 'expired', 'invalid', 'unavailable', 'failed']),
  artifactClasses: new Set(['source_code', 'test_code', 'config', 'plan', 'document', 'remote_document', 'scratch', 'cache', 'unknown']),
  policy: new Set(['artifact_manifest_v1']),
  requiredChecks: new Set(['source_verifier', 'artifact_content', 'artifact_html', 'explicit_command', 'project_verifier']),
  goalStatus: new Set(['active', 'paused', 'blocked', 'completed', 'cancelled']),
  goalPhase: new Set(['idle', 'running', 'evaluating', 'continuing', 'waiting_input', 'waiting_approval']),
  verificationStatus: new Set(['not_run', 'passed', 'failed']),
  verificationReason: new Set(['not_required', 'no_safe_verifier', 'command_failed', 'passed', 'interrupted', 'stale_workspace', 'invalid_plan', '']),
  interactionStatus: new Set(['pending', 'pending_origin_consent', 'waiting_user_auth', 'resolved', 'cancelled', 'expired', '']),
  browserMode: new Set(['managed', 'external', 'none']), resolver: new Set(['browser', 'connector', 'manual', 'cancel']),
  result: new Set(['resolved', 'pending', 'cancelled', 'expired', 'failed']),
  operation: new Set(['navigate', 'observe', 'action', 'take_control', 'hand_back', 'open', 'recover']),
  artifactClass: new Set(['source_code', 'test_code', 'config', 'plan', 'document', 'remote_document', 'scratch', 'cache', 'unknown']),
  surface: new Set(['conversation', 'work_bar', 'api', 'history']),
});

function integer(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

function digest(value) {
  const text = String(value == null ? '' : value);
  return text ? crypto.createHash('sha256').update(text).digest('hex') : '';
}

function enumValue(field, value) {
  const candidate = String(value == null ? '' : value).trim().toLowerCase();
  return ENUMS[field]?.has(candidate) ? candidate : (ENUMS[field]?.has('unknown') ? 'unknown' : '');
}

function enumArray(field, value) {
  const allowed = ENUMS[field];
  if (!allowed || !Array.isArray(value)) return [];
  return [...new Set(value.slice(0, 32).map((item) => String(item || '').trim().toLowerCase())
    .filter((item) => allowed.has(item)))];
}

function safeOrigin(value) {
  const raw = String(value == null ? '' : value).trim();
  const originDigest = digest(raw);
  if (!raw || raw.length > 2_048) return { displayOrigin: '', originDigest };
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password
      || parsed.pathname !== '/' || parsed.search || parsed.hash) return { displayOrigin: '', originDigest };
    return { displayOrigin: parsed.origin, originDigest };
  } catch { return { displayOrigin: '', originDigest }; }
}

function uiLabel(input) {
  if (input.verificationStatus === 'failed' && input.verificationReason === 'command_failed') return 'verification_failed';
  if (input.verificationStatus === 'not_run' && input.verificationReason === 'no_safe_verifier') return 'verification_unavailable';
  if (input.interactionStatus === 'waiting_user_auth') return 'needs_user_auth';
  if (input.interactionStatus === 'pending_origin_consent') return 'needs_origin_consent';
  return enumValue('goalStatus', input.goalStatus) || 'unknown';
}

function projectField(field, value, input) {
  if (INTEGER_FIELDS.has(field)) return integer(value);
  if (field === 'success') return value === true;
  if (IDENTIFIERS.has(field)) return digest(value);
  if (field === 'semanticDigest') return /^[a-f0-9]{64}$/.test(String(value || '')) ? String(value) : '';
  if (field === 'uiLabel') return uiLabel(input);
  if (field === 'requiredChecks') {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.slice(0, 32).map(digest).filter(Boolean))];
  }
  if (['allowedActions', 'artifactClasses'].includes(field)) return enumArray(field, value);
  return enumValue(field, value);
}

function sanitizeLifecycleEvent(input = {}) {
  const type = String(input.type || '').trim();
  const fields = EVENT_FIELDS[type];
  if (!fields) return null;
  if (fields.includes('interactionId') && !String(input.interactionId || '').trim()) return null;
  const output = { type };
  if (fields.includes('displayOrigin') || fields.includes('originDigest')) {
    const origin = safeOrigin(input.origin || input.displayOrigin);
    output.displayOrigin = origin.displayOrigin;
    output.originDigest = origin.originDigest;
  }
  for (const field of fields) {
    if (field === 'displayOrigin' || field === 'originDigest') continue;
    output[field] = projectField(field, input[field], input);
  }
  return Object.freeze(output);
}

function sanitizeLabels(name, labels = {}) {
  const output = {};
  for (const key of METRICS[name] || []) {
    const candidate = String(labels[key] == null ? '' : labels[key]).trim().toLowerCase();
    const value = ENUMS[key]?.has(candidate) ? candidate : '';
    if (value) output[key] = value;
  }
  return Object.freeze(output);
}

function createPrivacySafeLifecycleTelemetry({ onEvent = null, onMetric = null } = {}) {
  const eventSink = typeof onEvent === 'function' ? onEvent : () => {};
  const metricSink = typeof onMetric === 'function' ? onMetric : () => {};
  const metric = (name, kind, value, labels) => {
    if (!Object.hasOwn(METRICS, name) || !Number.isFinite(Number(value)) || Number(value) < 0) return false;
    metricSink(Object.freeze({ name, kind, value: Number(value), labels: sanitizeLabels(name, labels) }));
    return true;
  };
  return Object.freeze({
    emit(input) {
      const event = sanitizeLifecycleEvent(input);
      if (!event) return false;
      eventSink(event);
      return true;
    },
    increment(name, value = 1, labels = {}) { return metric(name, 'counter', value, labels); },
    observe(name, value, labels = {}) { return metric(name, 'histogram', value, labels); },
  });
}

module.exports = { createPrivacySafeLifecycleTelemetry, sanitizeLifecycleEvent, EVENT_FIELDS, METRICS };
