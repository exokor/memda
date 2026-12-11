'use strict';

// The replay's route push retries until it
// succeeds, for as long as the proxy generation that started it is current. Moved out of
// lib/oauth-proxy-supervisor.js for the same reason as the sibling modules here -- that file is at its
// frozen 1576-line ceiling (lint/file-size-freeze.json) and the call site must be net <= 0 lines
// (precedent: the same move in lib/cloudflare-setup.js -> lib/cloudflare-setup/local.js).
//
// Why this exists: an upgrade restart can replay lead tokens into a successor whose route table is empty,
// and the single pushRoutesNow() that should fill it may fetch Memda on :3457 before Memda is listening.
// The push then fails with `connect ECONNREFUSED 127.0.0.1:3457`, is logged, and is never retried, so
// every routed request gets a terminal 404 `unknown route alias` and the delegated workers die. The push
// is CTM's own idempotent full replace of the route table, so retrying it is safe.
//
// Nothing here reads module state: push() and isCurrent() are injected by the caller, so this stays a pure
// retry schedule (the same shape as lib/oauth-proxy-supervisor/restart-backoff.js).

// The delay before retry N+1. After the ladder is exhausted the last entry is reused forever, so a
// boot-order race cannot turn into a hot loop and a permanently-down feed still gets a retry every 15 s.
const ROUTE_PUSH_RETRY_DELAYS_MS = Object.freeze([250, 500, 1000, 2000, 4000, 8000, 15000]);

/** The wait (ms) that follows `attempts` consecutive failures. PURE; the ladder is the only input. */
function _retryDelayMs(attempts, delaysMs = ROUTE_PUSH_RETRY_DELAYS_MS) {
  const delayIndex = Math.max(0, attempts - 1);
  return delayIndex < delaysMs.length ? delaysMs[delayIndex] : delaysMs[delaysMs.length - 1];
}

/**
 * Run `push()` until it resolves, or until `isCurrent()` returns false. NEVER throws/rejects.
 *
 * The caller does NOT await this: the token replay that follows the route push must run immediately
 * and must never be blocked on a retrying Memda feed. A settled `{ ok: false }` only ever means the push
 * was ABANDONED because this proxy generation is no longer current -- a newer generation or proxy owns the
 * route table, and CTM's next push replaces it wholesale.
 *
 * @param {{ push: () => Promise<any>, isCurrent?: () => boolean,
 *   sleep?: (ms: number) => Promise<void>, log?: (line: string) => void,
 *   delaysMs?: number[] }} opts
 * @returns {Promise<{ ok: boolean, attempts: number }>}
 */
async function pushRoutesWithRetry({
  push,
  isCurrent = () => true,
  sleep = _defaultSleep,
  log = _defaultLog,
  delaysMs = ROUTE_PUSH_RETRY_DELAYS_MS,
} = {}) {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      await push();
    } catch (err) {
      // HANDLE: the push failed -- most often Memda on :3457 is not listening yet during a CTM boot. If
      // this generation has been superseded there is nothing to retry into, so stop silently; otherwise
      // report the failure and wait out the ladder rung before trying again.
      if (!isCurrent()) return { ok: false, attempts };
      const waitMs = _retryDelayMs(attempts, delaysMs);
      log(`[oauth-proxy-supervisor] lead replay route push retry attempt=${attempts} in=${waitMs}ms: ${String(err && err.message || err).slice(0, 200)}\n`);
      await sleep(waitMs);
      if (!isCurrent()) return { ok: false, attempts };
      continue;
    }
    if (attempts > 1) log(`[oauth-proxy-supervisor] lead replay route push recovered attempt=${attempts}\n`);
    return { ok: true, attempts };
  }
}

/** Default wait: a real timer, unref'd so a pending retry never holds the process open at shutdown. */
function _defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/** Default sink: one stderr line per retry, exactly as the supervisor's other replay diagnostics write. */
function _defaultLog(line) {
  process.stderr.write(line);
}

module.exports = { pushRoutesWithRetry, ROUTE_PUSH_RETRY_DELAYS_MS };
