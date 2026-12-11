'use strict';

// Memo for the go-live wizard's CLI probes (devtunnel / cloudflared).
//
// Why this exists: `execFile` is "async", but the fork/exec syscall runs SYNCHRONOUSLY on the
// calling thread — and forking a large Node process is expensive. The go-live plan re-verifies
// every step on each getPlan(), and getPlan() runs on a 30s timer AND on every GET
// /api/setup/golive, so the CTM main loop would pay a multi-second CLI-spawn cost forever,
// whether or not anyone had the wizard open.
//
// These probes are STATE, not events (a tunnel does not change second to second, and a watchdog on
// its own worker thread independently keeps it alive), so passive readers can share a recent result.
// Anything that MUTATES tunnel state calls invalidate() so the next verify sees the truth at once.

const DEFAULT_TTL_MS = 300000;
const DEFAULT_CLIENT_LEASE_MS = 90000;

function createGoliveProbeMemo({ ttlMs = DEFAULT_TTL_MS, now = () => Date.now() } = {}) {
  const ttl = Number(ttlMs);
  const entries = new Map(); // key -> { at, promise }

  return {
    // Returns the in-flight or recent promise for `key`, else runs `run()` and caches it.
    // ttl <= 0 disables memoization entirely (every call probes) — the escape hatch.
    run(key, run) {
      if (!Number.isFinite(ttl) || ttl <= 0) return Promise.resolve().then(run);
      const hit = entries.get(key);
      if (hit && (now() - hit.at) < ttl) return hit.promise;
      // Cache the PROMISE, not the value, so a timer tick racing a wizard GET shares one spawn
      // instead of stampeding. A rejected probe is evicted so the next caller retries rather than
      // caching a failure for the whole TTL.
      const promise = Promise.resolve()
        .then(run)
        .catch((err) => {
          if (entries.get(key)?.promise === promise) entries.delete(key);
          throw err;
        });
      entries.set(key, { at: now(), promise });
      return promise;
    },

    invalidate() { entries.clear(); },
    size() { return entries.size; },
  };
}

function createGoliveRefreshLease({
  enabled = true,
  leaseMs = DEFAULT_CLIENT_LEASE_MS,
  now = () => Date.now(),
  schedule = (run) => setImmediate(run),
  refreshLocal = async () => {},
  refreshPeers = async () => {},
} = {}) {
  const durationMs = Number.isFinite(Number(leaseMs)) && Number(leaseMs) > 0
    ? Number(leaseMs)
    : DEFAULT_CLIENT_LEASE_MS;
  let expiresAt = -Infinity;
  let resumeRefreshScheduled = false;

  const runBestEffort = (run) => {
    Promise.resolve()
      .then(run)
      .catch((error) => {
        console.warn(`[golive-refresh-lease] best-effort refresh failed: ${error.message}`);
      });
  };

  return {
    isFresh() {
      return enabled && now() < expiresAt;
    },

    // Returns true when this GET resumes an expired client lease.
    touch({ refresh = true } = {}) {
      if (!enabled) return false;
      const resumed = now() >= expiresAt;
      expiresAt = now() + durationMs;
      if (resumed && refresh && !resumeRefreshScheduled) {
        resumeRefreshScheduled = true;
        schedule(() => {
          resumeRefreshScheduled = false;
          return refreshLocal();
        });
      }
      return resumed;
    },

    tick() {
      if (!enabled) {
        // Rollback lane: preserve the parent timer's immediate local-then-peer calls.
        refreshLocal();
        refreshPeers();
        return;
      }
      if (now() < expiresAt) runBestEffort(refreshLocal);
      runBestEffort(refreshPeers);
    },
  };
}

module.exports = {
  createGoliveProbeMemo,
  createGoliveRefreshLease,
  DEFAULT_TTL_MS,
  DEFAULT_CLIENT_LEASE_MS,
};
