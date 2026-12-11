'use strict';

// A single-flight background refresh that never runs on its caller's stack.
//
// Running this on the caller's stack is unsafe: the refresh is reached from the instance-manifest
// build, which runs on whatever stack its caller has, including nearly exhausted ones. Its refresh
// body starts with a synchronous `binding.readdir`, and on a deep stack that readdir — and the
// rejection handling that follows — can overflow the stack and take the process down through
// uncaughtException.
//
// `kick()` therefore only SCHEDULES the work (setImmediate, a fresh stack); `run()` starts there. A
// refresh that fails (rejects or throws) is reported once and not retried until `backoffMs` has passed,
// so a refresh that keeps failing does not re-run on every cache expiry.

const DEFAULT_BACKOFF_MS = 10 * 60 * 1000;

/**
 * @param {object} opts
 * @param {() => Promise<unknown>} opts.run the refresh body (may throw synchronously or reject)
 * @param {string} [opts.label] log prefix
 * @param {number} [opts.backoffMs] how long a failure suppresses the next kick
 * @param {(fn: () => void) => unknown} [opts.schedule] fresh-stack scheduler (default setImmediate)
 * @param {() => number} [opts.now]
 * @param {(line: string) => void} [opts.warn]
 */
function createFreshStackRefresh({
  run,
  label = 'refresh',
  backoffMs = DEFAULT_BACKOFF_MS,
  schedule = (fn) => setImmediate(fn),
  now = () => Date.now(),
  warn = (line) => console.warn(line),
} = {}) {
  if (typeof run !== 'function') throw new TypeError('createFreshStackRefresh: run must be a function');
  let running = false;
  let backoffUntil = 0;

  function _start() {
    let work;
    try {
      work = Promise.resolve(run());
    } catch (error) {
      work = Promise.reject(error);
    }
    return work
      .then(() => { backoffUntil = 0; })
      .catch((error) => {
        // REPORT: the caller keeps its stale value; the next attempt waits out the backoff window.
        backoffUntil = now() + backoffMs;
        try {
          warn(`[${label}] background refresh failed; next attempt in ${Math.round(backoffMs / 1000)} s: ${(error && error.message) || error}`);
        } catch { /* expected: logging must never turn a failed refresh into a throw */ }
      })
      .finally(() => { running = false; });
  }

  /** Schedule one refresh on a fresh stack. Returns true when one was scheduled. */
  function kick() {
    if (running) return false;
    if (now() < backoffUntil) return false;
    running = true;
    try {
      schedule(() => { _start(); });
    } catch (error) {
      // Scheduling only fails on an exhausted stack: clear the flag so a later kick retries, and let
      // the caller's own catch see the error.
      running = false;
      throw error;
    }
    return true;
  }

  return {
    kick,
    isRunning: () => running,
    backoffUntil: () => backoffUntil,
  };
}

module.exports = { createFreshStackRefresh, DEFAULT_BACKOFF_MS };
