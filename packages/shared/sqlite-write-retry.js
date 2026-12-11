'use strict';

// Async, bounded retry for write-lock and SQLite busy errors. Callers must ensure
// the wrapped operation is safe to replay after a busy failure. Lock-acquisition
// failures precede the protected write; SQLite errors may arise during a write.
// Used by background write paths; the delay here is async.
// A caller may add a synchronous isRetryableError classifier only for operations
// it can safely replay after rollback. Unknown errors still surface unchanged.
//
// `onRetry` fires per attempt (for logs
// and counters); `onSettled({ outcome, retries, error })` fires ONCE per write, and only
// when the write was contended: outcome 'ok_after_retry' when it succeeded after >= 1
// retry (error = the last busy failure, which carries the holder's lockInfo), or
// 'gave_up' when it surfaces a failure after a busy/retryable one. A first-try success
// and a first-try non-retryable failure fire nothing.
const BUSY_CODES = ['SQLITE_WRITE_LOCK_BUSY', 'SQLITE_BUSY', 'SQLITE_LOCKED'];

async function retryOnWriteLockBusy(fn, opts = {}) {
  const retries = Number.isInteger(opts.retries) ? Math.max(0, opts.retries) : 2;
  const backoffMs = Number.isFinite(opts.backoffMs) ? Math.max(1, opts.backoffMs) : 50;
  let attempt = 0;
  let lastRetryError = null;
  const settle = (outcome, error) => {
    if (typeof opts.onSettled !== 'function') return;
    try { opts.onSettled({ outcome, retries: attempt, error }); } catch { /* expected: settle notifications are observational and must not replace the write result */ }
  };
  while (true) {
    let value;
    try {
      value = await fn();
    } catch (err) {
      const busy = BUSY_CODES.includes(err?.code);
      if (attempt >= retries) {
        if (attempt > 0 || busy) settle('gave_up', err);
        throw err;
      }
      let classified = false;
      if (!busy && typeof opts.isRetryableError === 'function') {
        try {
          classified = opts.isRetryableError(err) === true;
        } catch {
          /* expected: a broken classifier must preserve the original failure */
          classified = false;
        }
      }
      if (!busy && !classified) {
        if (attempt > 0) settle('gave_up', err);
        throw err;
      }
      attempt += 1;
      lastRetryError = err;
      if (typeof opts.onRetry === 'function') {
        try { opts.onRetry({ attempt, retries, error: err }); } catch { /* expected: retry notifications are observational and must not replace the write failure */ }
      }
      const jitter = Math.floor(Math.random() * backoffMs);
      await new Promise((resolve) => setTimeout(resolve, backoffMs * attempt + jitter));
      continue;
    }
    if (attempt > 0) settle('ok_after_retry', lastRetryError);
    return value;
  }
}

function _holderToken(value, limit) {
  const text = String(value == null ? '' : value).replace(/[^A-Za-z0-9_.:-]+/g, '-').slice(0, limit);
  return text || null;
}

/** Holder identity for retry telemetry, from a SQLITE_WRITE_LOCK_BUSY error's `lockInfo`
 *  (the holder record: pid/role/purpose — see sqlite-write-lock.js `_writeIdentity`). The
 *  pid falls back to the message's "pid=<n>"; role/purpose are null when unknown. */
function writeLockHolderMeta(err) {
  const info = err && typeof err.lockInfo === 'object' && err.lockInfo ? err.lockInfo : {};
  const fromMessage = /pid=(\d+)/.exec(err && err.message ? String(err.message) : '');
  const pid = Number.isInteger(info.pid) ? String(info.pid) : (fromMessage ? fromMessage[1] : '?');
  return {
    holder_pid: pid,
    holder_role: _holderToken(info.role, 48),
    holder_purpose: _holderToken(info.purpose || info.label, 80),
  };
}

module.exports = { retryOnWriteLockBusy, writeLockHolderMeta };
