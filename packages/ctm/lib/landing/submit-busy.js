'use strict';
// A `land submit` that loses the race for the landing mutex must not end
// `failed`. `state.withMutex` waits 10 s for `<landing>/.mutex` and then throws `mutex_timeout`
// (lib/landing/state.js). While the runner held that mutex for long takes, submits died with
// "timed out after 10000ms waiting for .../landing/.mutex" and the submitter had to re-submit by
// hand. A separate job shortens the holds;
// this module makes a submit survive one anyway.
//
// DESIGN A (bounded retry), chosen over a lock-free inbox (B) because it is the smaller correct
// change. The submit path is already idempotent per (branch, tip): `queue.activeJobFor` and
// `submit.resolveOwnJob` write exactly ONE job for a re-submitted tip, and every write on the path is
// a single atomic tmp+rename under the mutex. So re-running the WHOLE submit body after a
// `mutex_timeout` is safe and needs no new on-disk store, no runner-side drain and no new
// idempotency surface (a timed-out attempt wrote nothing). The retry is bounded — 3 more attempts at
// 1 s / 2 s / 4 s plus jitter, ~48 s with the 10 s wait inside each attempt — and every retry
// prints one progress line. Only after the whole bound is spent does it report the typed `queue_busy`
// refusal, whose message tells the caller to retry: never a generic failure, never a partial job.
//
// The mutex timeout itself is NOT changed here: `withMutex`/`withMutexAsync` keep their 10 s
// default and their 2 ms→25 ms backoff untouched.

const { landingError } = require('./git');

// The typed refusal a spent bound reports. It is a REFUSAL (the CLI's exit 1, JSON `error.code`), not
// `internal_error`, and its message is the retry instruction the caller acts on.
const BUSY_CODE = 'queue_busy';
const BUSY_MESSAGE = 'queue busy, submit not recorded; retry';
// The code both `withMutex` and `withMutexAsync` throw when the wait is spent (lib/landing/state.js).
const MUTEX_TIMEOUT_CODE = 'mutex_timeout';
// Lead review: the whole bound must end before lib/api/landing.js's SUBMIT_TIMEOUT_MS (60 s) kills the
// CLI child, or an MCP caller sees `cli_timeout` instead of `queue_busy`. 4 attempts x 10 s mutex wait
// + 1 + 2 + 4 s + jitter <= ~48 s.
const DEFAULT_DELAYS_MS = Object.freeze([1000, 2000, 4000]);
// Jitter spreads a thundering herd of submitters that all lost the same mutex.
const DEFAULT_JITTER_MS = 250;

function isMutexTimeout(error) {
  return Boolean(error) && error.code === MUTEX_TIMEOUT_CODE;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultJitter(span) {
  return Math.floor(Math.random() * (span + 1));
}

/**
 * Run an idempotent submit body, retrying while the landing mutex is busy.
 *
 * `run` is a thunk returning the submit's result (the CLI exit code) or a promise of it. It is
 * RE-RUN after a `mutex_timeout`, so it must be idempotent for the same (branch, tip) — the queue's
 * own `activeJobFor`/`resolveOwnJob` guarantee one job for a re-submitted tip.
 *
 * Seams (all optional): `delaysMs` replaces the per-retry backoff, `jitterMs`/`jitter` the added
 * spread, `sleep` how a backoff is waited out, `progress` gets one line per retry. Production omits
 * them (the real clock); a test injects fakes so it never sleeps a real second.
 */
async function withBusyRetry(run, opts = {}) {
  const delays = Array.isArray(opts.delaysMs) ? opts.delaysMs : DEFAULT_DELAYS_MS;
  const jitterSpan = Number.isFinite(opts.jitterMs) ? opts.jitterMs : DEFAULT_JITTER_MS;
  const jitter = typeof opts.jitter === 'function' ? opts.jitter : defaultJitter;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  const progress = typeof opts.progress === 'function' ? opts.progress : () => {};
  const total = delays.length;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      // Anything that is not the queue mutex timing out is this submit's own outcome — never retried.
      if (!isMutexTimeout(error)) throw error;
      // The bound is spent: the mutex was busy through every attempt. Refuse in the queue's own
      // vocabulary — a retryable refusal, never a generic failure, and nothing was written.
      if (attempt >= total) {
        throw landingError(BUSY_CODE, BUSY_MESSAGE, {
          attempts: attempt + 1,
          mutexDir: error.mutexDir,
          timeoutMs: error.timeoutMs,
        });
      }
      const waitMs = delays[attempt] + Math.max(0, jitter(jitterSpan));
      progress(`queue busy (${error.message}); retry ${attempt + 1}/${total} in ${Math.ceil(waitMs / 1000)}s`);
      await sleep(waitMs);
    }
  }
}

module.exports = {
  BUSY_CODE,
  BUSY_MESSAGE,
  MUTEX_TIMEOUT_CODE,
  DEFAULT_DELAYS_MS,
  DEFAULT_JITTER_MS,
  isMutexTimeout,
  withBusyRetry,
};
