'use strict';

const remoteOutcomeCodes = require('../public/js/core/remote-outcome-codes');

/**
 * The ONE place a
 * `POST /api/remote/messages` answer is finalized. The server is the only party that knows whether a
 * byte reached the PTY, so it stamps every answer — first send AND a replayed receipt — with the
 * outcome vocabulary:
 *
 *   { outcome: 'delivered'|'not_delivered'|'pending', input_effect, reason, message, retry_after_ms? }
 *
 * PURE: the caller's object is never mutated; nothing existing is removed or renamed, and the HTTP status
 * (computed from the untouched fields) is unchanged. `input_effect` is the handler's explicit override
 * (`result.result.input_effect`) when present, else the registry default for the code
 * ('full' on success, 'unknown' for an unregistered code). `retry_after_ms` is present only for
 * 'pending': the server's own value when it sent one, else the first re-ask interval.
 *
 * This lives in its OWN small module (not in lib/remote-command-runtime.js) so the phone-forward path
 * (lib/phone-owner-route.js#_forward) can stamp a relayed box answer without a lexical require of the
 * whole runtime: requiring the runtime from there pulled its entire reach into the phone owner route
 * (test-reach hub ceiling). The runtime re-exports this function unchanged.
 *
 * @param {object} result  the coordinator's answer ({ ok, type, result } or a denial { ok:false, code })
 * @param {{ receiptState?: 'reserved'|'unknown'|string }} [options]
 * @returns {object} a new stamped answer
 */
function stampRemoteOutcome(result, { receiptState } = {}) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
  const inner = result.result && typeof result.result === 'object' && !Array.isArray(result.result) ? result.result : null;
  const ok = result.ok === true;
  const code = ok ? '' : String(result.code || result.error || (inner && (inner.code || inner.error)) || '');
  const spec = code ? remoteOutcomeCodes.specFor(code) : null;
  const declaredEffect = inner && typeof inner.input_effect === 'string' ? inner.input_effect : null;
  const inputEffect = declaredEffect || (ok ? 'full' : (spec ? spec.effect : 'unknown'));
  const outcome = remoteOutcomeCodes.outcomeFor({ ok, code, inputEffect, receiptState });
  const message = typeof result.message === 'string' ? result.message
    : (inner && typeof inner.message === 'string' ? inner.message : '');
  const stamped = { ...result, outcome, input_effect: inputEffect, reason: code, message };
  if (outcome === 'pending') {
    const declaredRetry = Number.isFinite(result.retry_after_ms) ? result.retry_after_ms
      : (inner && Number.isFinite(inner.retry_after_ms) ? inner.retry_after_ms : null);
    stamped.retry_after_ms = declaredRetry != null ? declaredRetry : remoteOutcomeCodes.RECONCILE_SCHEDULE_MS[1];
  }
  return stamped;
}

module.exports = { stampRemoteOutcome };
