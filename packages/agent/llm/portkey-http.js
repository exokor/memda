'use strict';
// Portkey HTTP transport: one bounded, redirect-safe, retrying JSON fetch for every
// request in the Portkey path (sync, discovery, catalog, resolver). Extracted verbatim
// from llm/portkey-sync.js
// so that file stays under its size ceiling; the contract (transient classes,
// Retry engine + test seam, manual redirects) is unchanged.
const { redactSecrets } = require('./provider-error');
const { createRetryPolicy } = require('../lib/kernel/retry-policy');

// TOTAL attempts for a transient failure, with the backoff between them.
const PORTKEY_REQUEST_ATTEMPTS = 3;
const PORTKEY_RETRY_DELAYS_MS = [1000, 3000];
const PORTKEY_RETRY_AFTER_MAX_MS = 30 * 1000;

// This is the ONLY request budget in the Portkey path, and it
// is per REQUEST, not per host — callers that must bound a whole host (the
// resolver) also cap the number of pages. There is deliberately no
// AbortController+setTimeout fallback when `AbortSignal.timeout` is missing:
// that would be a recovery timer, which `stabilization-lint` requires to be
// registered in release/ownership-registry.json and which this feature's
// design forbids. `AbortSignal.timeout` is Node >= 17.3 and this repo pins
// v25.2.1, so the fallback branch below is unreachable in practice; if it is
// ever reached the request is unbounded and the caller's page cap is what
// stops it.
function withTimeout(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout && Number.isFinite(timeoutMs)) {
    return { signal: AbortSignal.timeout(timeoutMs) };
  }
  return {};
}

async function safeJson(response) {
  try { return await response.json(); } catch { return null; /* expected: non-JSON or empty error body; callers fall back to a generic message */ }
}

// Test seam: when set, createRetryPolicy uses it instead of the kernel's
// own registered timer. null (default) means "use the kernel sleep".
let _retrySleepOverride = null;

function _setRetrySleepForTest(fn) {
  _retrySleepOverride = typeof fn === 'function' ? fn : null;
}

// TRANSIENT iff no response at all (status 0) or 408/429/5xx; every other
// status (3xx/401/403/AB03/033/other 4xx) is DEFINITIVE and never retried.
function isTransientStatus(status) {
  if (status === 0) return true;
  const code = Number(status);
  return code === 408 || code === 429 || (code >= 500 && code <= 599);
}

// Honour Retry-After only as integer seconds ≤ 30 s; else fixed backoff.
function retryAfterMs(response) {
  if (!response || typeof response.headers?.get !== 'function') return null;
  const raw = response.headers.get('retry-after');
  if (raw == null) return null;
  const seconds = Number(String(raw).trim());
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const ms = seconds * 1000;
  return ms <= PORTKEY_RETRY_AFTER_MAX_MS ? ms : null;
}

function errorCodeFromBody(body) {
  if (!body || typeof body !== 'object') return '';
  if (body.data && body.data.errorCode) return String(body.data.errorCode);
  if (body.error && body.error.code) return String(body.error.code);
  return '';
}

function errorMessageFromBody(body, fallback) {
  if (body && typeof body === 'object') {
    if (body.data && body.data.message) return String(body.data.message);
    if (body.message) return String(body.message);
  }
  return fallback;
}

// `redirect: 'manual'` is the DEFAULT here, for EVERY request in the Portkey
// path — not only the resolver's probe. Every one
// carries the full gateway key in `x-portkey-api-key`, and undici keeps that
// header across a cross-origin redirect, so following a 3xx would hand the key
// to a host the user never named (the axios GHSA-jr5f-v2jv-69x6 class). With
// `manual` a 3xx is not followed and `response.ok` is false, so it surfaces as
// `{ok:false, status:3xx}` — a verdict, never a second request.
// `fetchInit`: extra init the CALLER owns — today the resolver's
// per-host AbortController signal. Spread last so it replaces withTimeout's.
// ONE attempt; returns today's ok/failure shape plus the response's
// Retry-After (null when the fetch threw — a transport failure has no headers).
async function fetchJsonOnce(fetchFn, url, { headers, timeoutMs, fallbackMessage, fetchInit } = {}) {
  try {
    const response = await fetchFn(url, { headers, redirect: 'manual', ...withTimeout(timeoutMs), ...(fetchInit || {}) });
    const body = await safeJson(response);
    if (response.ok) return { result: { ok: true, status: response.status, body }, retryAfter: null };
    return {
      result: {
        ok: false,
        status: response.status,
        code: errorCodeFromBody(body),
        message: redactSecrets(errorMessageFromBody(body, fallbackMessage(response.status))),
      },
      retryAfter: retryAfterMs(response),
    };
  } catch (err) {
    // No HTTP response at all (status 0 — transport/timeout) is transient.
    const message = err && err.message ? err.message : String(err);
    return { result: { ok: false, status: 0, code: '', message: redactSecrets(message) }, retryAfter: null };
  }
}

// Transient failures are retried through memda's ONE retry engine
// (lib/kernel/retry-policy.js); a caller owning its own abort signal (the
// resolver's single probe) is single-shot and never retries.
async function fetchJsonOrError(fetchFn, url, opts = {}) {
  if (opts.fetchInit) {
    const { result } = await fetchJsonOnce(fetchFn, url, opts);
    if (result.ok) return result;
    const transient = isTransientStatus(result.status);
    return transient ? { ...result, transient, attempts: 1 } : { ...result, transient };
  }
  let nextDelay = null;
  let lastAttempt = 1;
  const policyOptions = {
    maxAttempts: PORTKEY_REQUEST_ATTEMPTS,
    jitter: 0,
    delayFn: (attempt) => nextDelay ?? PORTKEY_RETRY_DELAYS_MS[attempt - 1],
    classify: (err) => (err && err.portkeyTransient ? 'transient' : 'permanent'),
    layer: 'portkey-sync',
    operation: 'fetch',
  };
  // Only override the kernel's own registered timer when a test seam is set.
  if (_retrySleepOverride) policyOptions.sleep = (ms) => _retrySleepOverride(ms);
  const policy = createRetryPolicy(policyOptions);
  try {
    return await policy.run(async (attempt) => {
      const { result, retryAfter } = await fetchJsonOnce(fetchFn, url, opts);
      if (result.ok || !isTransientStatus(result.status)) {
        return result.ok ? result : { ...result, transient: false };
      }
      nextDelay = retryAfter;
      lastAttempt = attempt;
      throw Object.assign(new Error(result.message), { portkeyTransient: true, result });
    });
  } catch (err) {
    // Only our transient sentinel is converted; anything else propagates.
    if (!err || !err.portkeyTransient) throw err;
    return { ...err.result, transient: true, attempts: lastAttempt };
  }
}

module.exports = { fetchJsonOrError, fetchJsonOnce, safeJson, isTransientStatus, _setRetrySleepForTest };
