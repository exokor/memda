'use strict';
/**
 * Shared retry helper for channel polling.
 *
 * Borrowed shape from OpenClaw's per-channel retry modules
 * (extensions/discord/src/retry.ts, extensions/qqbot/src/engine/api/retry.ts,
 * extensions/telegram/src/sendchataction-401-backoff.ts). Memda's
 * adaptation, scaled to the 2 existing channels:
 *
 *   - iMessage (channels/imessage-channel.js)
 *   - Telegram (channels/telegram-channel.js)
 *
 * What this module provides:
 *   - retryablePoll(channelName, pollFn, opts) — wrap an async poll with
 *     - exponential backoff on transient errors
 *     - structured recovery logging on each retry
 *     - hard cap to prevent infinite retry loops
 *   - classifyChannelError(err) — tag the error as retryable / auth /
 *     fatal so callers can branch
 *
 * Why a shared helper and not per-channel duplication?
 *   - Pre-this-commit each channel had bespoke try/catch with no
 *     consistent retry behaviour
 *   - Slack already has ensureValidToken which handles auth recovery
 *     specifically for OAuth tokens — channel-retry leaves that path
 *     intact, just adds a retry layer on top for transient network errors
 *   - iMessage sends via osascript (Messages.app AppleEvents); failures are
 *     usually transient (briefly losing AppleEvents access) — retries help
 *     here. History ingest (read side) is a separate path,
 *     adapters/imessage.js, a poll adapter over chat.db — not this CLI/
 *     AppleEvents send path, and not covered by this retry helper.
 *   - Telegram uses bot tokens (long-lived); failures are mostly network
 */

const recoveryLogger = require('../lib/recovery-logger');
const { createRetryPolicy } = require('../lib/kernel/retry-policy');
const { isRetryable } = require('../lib/error-kinds');

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = [1000, 3000, 10_000]; // short — we're a poll loop, not a one-shot

/**
 * Classify a channel error so callers can decide what to do.
 *
 *   'auth'      → token expired / unauthorized; channel should re-auth
 *                 (e.g. Slack ensureValidToken). NOT retried by this helper.
 *   'transient' → network error / 5xx / rate limit; retry is appropriate.
 *   'fatal'     → unrecoverable (config error, library API misuse).
 *                 NOT retried.
 */
function classifyChannelError(err) {
  if (!err) return 'fatal';
  const status = err.status ?? err.statusCode ?? 0;
  const msg = (err.message || err.body || '').toLowerCase();

  // Auth failures — let callers handle (Slack has its own refresh path)
  if (status === 401 || status === 403) return 'auth';
  if (msg.includes('invalid_auth')
      || msg.includes('unauthorized')
      || msg.includes('token_expired')
      || msg.includes('not_authed')) {
    return 'auth';
  }

  // Once auth is ruled out, transient-vs-fatal is decided by the closed
  // error-kinds table (the ONE place that decision is made), not a second local copy of the
  // same status/message pattern list.
  return isRetryable(err) ? 'transient' : 'fatal';
}

/**
 * Retry-wrap a channel poll. Returns whatever pollFn returns on success.
 * Throws after `maxAttempts` retries OR if the error is classified non-transient.
 *
 * @param {string} channelName - 'imessage' | 'telegram' | etc.
 * @param {Function} pollFn - async () => result
 * @param {Object} [opts]
 * @param {number} [opts.maxAttempts=3]
 * @param {number[]} [opts.backoffMs=[1s, 3s, 10s]]
 * @param {Function} [opts.delay=setTimeout-based] - injectable for tests
 */
async function retryablePoll(channelName, pollFn, opts = {}) {
  if (typeof pollFn !== 'function') {
    throw new Error('retryablePoll requires pollFn');
  }
  const maxAttempts = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const schedule = Array.isArray(opts.backoffMs) && opts.backoffMs.length > 0
    ? opts.backoffMs
    : DEFAULT_BACKOFF_MS;
  const delayFn = opts.delay || ((ms) => new Promise(r => setTimeout(r, ms)));

  // The loop is the kernel retry-policy; this module's distinctive
  // shape is the fixed schedule (clamped to its last entry) + classifyChannelError
  // deciding transient vs. terminal. attempt_index in the logs stays 0-based.
  const policy = createRetryPolicy({
    maxAttempts,
    jitter: 0,
    layer: 'channel',
    operation: `${channelName}_poll`,
    classify: (err) => (classifyChannelError(err) === 'transient' ? 'transient' : 'permanent'),
    delayFn: (attempt) => schedule[Math.min(attempt - 1, schedule.length - 1)],
    sleep: delayFn,
  });
  const logSafe = (level, event, payload) => {
    try {
      recoveryLogger[level]('channel-retry', event, payload);
    } catch { /* expected: recovery-log append — the recovery logger is a diagnostic side-channel whose own getStats().errors/dropped count the loss; a logger failure must never abort the poll retry it annotates */ }
  };

  let lastAttemptIndex = 0;
  try {
    return await policy.run(async (attempt) => {
      lastAttemptIndex = attempt - 1;
      const result = await pollFn();
      // Success — log only if we had retried (no log on first-try success)
      if (lastAttemptIndex > 0) {
        logSafe('info', 'poll_succeeded_after_retry', {
          channel: channelName,
          details: { attempt_index: lastAttemptIndex, total_attempts: maxAttempts },
        });
      }
      return result;
    }, {
      onRetry: ({ attempt, error, nextDelayMs }) => {
        logSafe('info', 'poll_retry', {
          channel: channelName,
          duration_ms: nextDelayMs,
          details: {
            attempt_index: attempt - 1,
            total_attempts: maxAttempts,
            classification: 'transient',
            error: (error.message || '').slice(0, 200),
          },
        });
      },
    });
  } catch (err) {
    logSafe('warn', 'poll_failed', {
      channel: channelName,
      details: {
        attempt_index: lastAttemptIndex,
        total_attempts: maxAttempts,
        classification: classifyChannelError(err),
        error: (err.message || '').slice(0, 200),
      },
    });
    throw err;
  }
}

module.exports = {
  retryablePoll,
  classifyChannelError,
  DEFAULT_BACKOFF_MS,
  DEFAULT_MAX_ATTEMPTS,
};
