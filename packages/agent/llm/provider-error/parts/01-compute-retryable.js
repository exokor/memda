'use strict';
const S = require('../state');



// Single source of truth for retryability — classifyProviderError has two
// return paths (freshly classified, and re-decorating an existing
// providerError) and they MUST NOT drift. A transient class stays retryable
// regardless of status, because it can arrive status-less off the SSE-frame
// path. Everything else needs explicit 408/429/5xx evidence: an
// unclassifiable, status-less error no longer defaults to retryable, which is
// what previously let permanent failures (e.g. the data-retention 400) be
// retried forever.
// The two
// refusals raised LOCALLY before any request — no credential on this machine,
// or an identity no route serves — are terminal configuration problems. There
// is nothing to retry and no credential to "reject", so both are non-retryable
// and deterministic on their own code, independent of any status the wrapper
// carries.
const FATAL_REFUSAL_CODES = new Set(['PROVIDER_CREDENTIAL_MISSING', 'MODEL_NO_SERVABLE_ROUTE']);
// `auth_forbidden` (HTTP 403 / authority refusal) is a deterministic
// configuration-class verdict, like the local refusals above — there is nothing
// to retry. Added to the explicit non-retryable set so it does not depend on
// the caller having extracted a status.
const NON_RETRYABLE_TYPES = new Set(['credential_missing', 'model_no_servable_route', 'auth_forbidden']);

function computeRetryable(type, status, opts = {}) {
  if (NON_RETRYABLE_TYPES.has(type)) return false;
  // A prose-only auth match (no 401 to confirm it) is NOT a
  // confirmed credential fault — one matching substring must not stop retries.
  // Only a status-decided auth_error is terminal.
  if (type === 'auth_error' && opts.authSignal === 'prose') return true;
  if (S.TRANSIENT_RETRYABLE_TYPES.has(type)) return true;
  return status === 408 || status === 429 || (status != null && status >= 500);
}

function structuredStatus(err) {
  for (const candidate of [
    err?.providerError?.status,
    err?.status,
    err?.statusCode,
    err?.response?.status,
    err?.response?.statusCode,
    err?.error?.status,
    err?.error?.statusCode,
  ]) {
    const value = Number(candidate);
    if (Number.isFinite(value) && value >= 100 && value < 600) return value;
  }
  return null;
}

/**
 * The one orchestration-level error channel. It intentionally consumes only
 * typed fields. Provider adapters may normalize vendor text into
 * `providerError.type` at their boundary; the retry loop itself never parses
 * prose, so a provider wording change cannot turn a deterministic 4xx into a
 * plain retry.
 */
function classifyProviderErrorChannel(err, _context = {}) {
  const code = String(err?.providerError?.channelCode || err?.code || '').toUpperCase();
  const name = String(err?.providerError?.channelName || err?.name || '');
  const type = String(err?.providerError?.type || err?.type || '').toLowerCase();
  const authSignal = String(err?.providerError?.auth_signal || err?.auth_signal || '');
  const status = structuredStatus(err);

  // The local refusals are decided by their own channel code before anything
  // else: they are never overflow, never abortable and never retryable.
  if (FATAL_REFUSAL_CODES.has(code) || NON_RETRYABLE_TYPES.has(type)) {
    return S.PROVIDER_ERROR_CHANNELS.FATAL_CONFIG;
  }
  // Provider-boundary normalization is authoritative for deterministic
  // overflow/config failures. Those types must survive an AbortError-shaped
  // transport wrapper (including one decorated by a request watchdog).
  if (S.OVERFLOW_CODES.has(code) || type === 'context_window' || type === 'overflow') {
    return S.PROVIDER_ERROR_CHANNELS.OVERFLOW;
  }
  // `auth_forbidden` (403 / authority refusal) is fatal config,
  // exactly like the other deterministic refusals. A prose-only `auth_error` is
  // NOT: it is a guess from message text, so it must not be fatal — a real 401
  // (auth_signal 'status') still is.
  const proseOnlyAuth = type === 'auth_error' && authSignal === 'prose';
  if (!proseOnlyAuth && ['auth_error', 'auth_forbidden', 'route_forbidden', 'model_unavailable', 'quota_exceeded', 'fatal_config'].includes(type)) {
    return S.PROVIDER_ERROR_CHANNELS.FATAL_CONFIG;
  }
  if (S.PROVIDER_DEADLINE_CODES.has(code) || type === 'provider_deadline') {
    return S.PROVIDER_ERROR_CHANNELS.PROVIDER_DEADLINE;
  }
  // A request watchdog commonly aborts its transport. Its explicit code wins
  // over AbortError. Otherwise an explicit/user-shaped abort wins over a
  // provider adapter's generic timeout/network normalization.
  if (['MEMDA_STREAM_STALL', 'MEMDA_STREAM_IDLE', 'MEMDA_REQUEST_TIMEOUT', 'MEMDA_TURN_TIMEOUT'].includes(code)) {
    return S.PROVIDER_ERROR_CHANNELS.RETRYABLE_INFRA;
  }
  if (S.USER_ABORT_CODES.has(code) || name === 'AbortError') {
    return S.PROVIDER_ERROR_CHANNELS.ABORTED_USER;
  }
  if (err?.providerError
      && ['network', 'timeout', 'provider_unavailable', 'provider_unavailable_local', 'rate_limited', 'stream_stall', 'stream_closed'].includes(type)) {
    return S.PROVIDER_ERROR_CHANNELS.RETRYABLE_INFRA;
  }
  if ((status === 401 || status === 403 || status === 404) && !proseOnlyAuth) {
    return S.PROVIDER_ERROR_CHANNELS.FATAL_CONFIG;
  }
  if (S.RETRYABLE_CODES.has(code)) {
    return S.PROVIDER_ERROR_CHANNELS.RETRYABLE_INFRA;
  }
  if (['network', 'timeout', 'provider_unavailable', 'provider_unavailable_local', 'rate_limited', 'stream_stall', 'stream_closed'].includes(type)
      || status === 408 || status === 425 || status === 429 || status === 529
      || (status != null && status >= 500)) {
    return S.PROVIDER_ERROR_CHANNELS.RETRYABLE_INFRA;
  }
  if (['provider_rejected', 'invalid_request', 'request_invariant', 'tool_pairing', 'tool_schema'].includes(type)
      || (status != null && status >= 400 && status < 500)) {
    return S.PROVIDER_ERROR_CHANNELS.INVALID_REQUEST;
  }
  // An untyped model-call failure is retryable, but still bounded by both
  // outer budgets. This preserves the north-star rule without guessing from
  // its human message.
  return S.PROVIDER_ERROR_CHANNELS.RETRYABLE_INFRA;
}

function isTypedProviderOrTransportFailure(err) {
  if (err?.providerError && typeof err.providerError === 'object') return true;
  if (structuredStatus(err) != null) return true;
  const code = String(err?.code || '').toUpperCase();
  return S.RETRYABLE_CODES.has(code)
    || S.PROVIDER_DEADLINE_CODES.has(code)
    || S.OVERFLOW_CODES.has(code)
    || S.USER_ABORT_CODES.has(code)
    || /^UND_ERR_/.test(code)
    || /^(?:ECONN|EAI_|ENET|EHOST|ETIMEDOUT|EPIPE)/.test(code);
}
exports.computeRetryable = computeRetryable;
exports.structuredStatus = structuredStatus;
exports.classifyProviderErrorChannel = classifyProviderErrorChannel;
exports.isTypedProviderOrTransportFailure = isTypedProviderOrTransportFailure;
