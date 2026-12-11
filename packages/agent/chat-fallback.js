'use strict';

/**
 * Chat-call model fallback planner.
 *
 * The chat runtime owns the turn, tool evidence, and canonical attempt
 * ledger. This wrapper therefore calls chat() exactly once and passes later
 * candidates to its no-tools finalization seam. Replaying chat() here can
 * replay side effects that already succeeded in the first attempt.
 *
 * Resolution priority for candidates:
 *   1. opts.model_candidates (caller passes explicit list)
 *   2. opts.model alone (single-element fallback)
 *   3. Empty list — no fallback, behaves identically to bare chat()
 *
 * Existing callers stay unchanged; opt in by calling chatWithFallback.
 */

const { ROUTING_REASONS, buildRoutingDecision } = require('./skills/routing-reason-codes');

let _recoveryLogger;
function _getLogger() {
  if (_recoveryLogger === undefined) {
    try { _recoveryLogger = require('./lib/recovery-logger'); }
    catch { _recoveryLogger = null; }
  }
  return _recoveryLogger;
}

const TRANSIENT_RE = /(429|rate.?limit|5\d\d|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|fetch failed|aborted)/i;

function _isTransient(err) {
  if (!err) return false;
  const msg = err.message || String(err);
  return TRANSIENT_RE.test(msg);
}

function _isEmptyOrGarbage(result) {
  if (!result) return true;
  // silentReply is intentional (BOOT_OK / NO_REPLY / etc.) — not garbage
  if (result.silentReply) return false;
  const text = (result.reply || '').trim();
  if (!text) return true;
  const hasToolEvidence = Array.isArray(result.toolCalls) && result.toolCalls.length > 0;
  if (hasToolEvidence || result.stopReason) return false;
  if (text.length <= 3) {
    // Short words and CJK answers are valid. Protocol punctuation is not.
    return !/^(?:[\p{L}\p{N}_]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+)[.!?。！？]?$/u.test(text);
  }
  return false;
}

/**
 * Resolve the fallback candidates from opts. Returns an array; empty
 * means "no fallback, single attempt with caller's model."
 */
function _resolveCandidates(opts = {}) {
  if (Array.isArray(opts.model_candidates) && opts.model_candidates.length > 0) {
    return opts.model_candidates.slice();
  }
  if (opts.model) return [opts.model];
  return [];
}

/**
 * Wrap a chat() call with model-candidate fallback. Same signature +
 * return shape as the underlying chat(); adds `attempts` field with
 * the per-candidate trace.
 *
 * @param {Function} chatFn - The underlying chat() function
 * @param {string} message
 * @param {object} [opts]
 * @param {string[]} [opts.model_candidates] - Fallback list
 * @returns {Promise<object>} chat() result + { attempts: [...] }
 */
async function chatWithFallback(chatFn, message, opts = {}) {
  const candidates = _resolveCandidates(opts);

  // No candidates: preserve bare chat() behavior and its existing trace.
  if (candidates.length === 0) {
    const result = await chatFn(message, opts);
    return { ...result, attempts: Array.isArray(result?.attempts) ? result.attempts : [] };
  }

  const [primaryModel, ...finalizationModelCandidates] = candidates;
  const startedAt = Date.now();
  try {
    const result = await chatFn(message, {
      ...opts,
      model: primaryModel || undefined,
      model_candidates: undefined,
      finalizationModelCandidates,
    });
    if (Array.isArray(result?.attempts) && result.attempts.length > 0) return result;

    const durationMs = Date.now() - startedAt;
    const empty = _isEmptyOrGarbage(result);
    const attempts = [{
      model: result?.model || primaryModel || null,
      provider: result?.provider || null,
      reason: opts._reason || ROUTING_REASONS.PINNED,
      durationMs,
      success: !empty,
      empty,
    }];
    if (empty) {
      const logger = _getLogger();
      logger?.warn('chat-fallback', 'finalization_exhausted', buildRoutingDecision({
        model: result?.model || primaryModel,
        provider: result?.provider,
        reason: attempts[0].reason,
        attempt: 1,
        durationMs,
      }));
    }
    return { ...result, attempts };
  } catch (err) {
    err.attempts = [{
      model: primaryModel || null,
      reason: opts._reason || ROUTING_REASONS.PINNED,
      durationMs: Date.now() - startedAt,
      success: false,
      error: err.message,
      transient: _isTransient(err),
    }];
    throw err;
  }
}

module.exports = {
  chatWithFallback,
  _resolveCandidates,
  _isTransient,
  _isEmptyOrGarbage,
};
