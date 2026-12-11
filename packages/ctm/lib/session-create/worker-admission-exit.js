'use strict';

// A delegated worker's admission bookkeeping at its ending (extracted from delegate-worker.js to
// keep that file under its size cap): the exit report to worker-admission, and the one-time
// notice that a leftover .ctm.json concurrency key is ignored. Deps are injected;
// getSupervisor is lazy because delegate-worker's deps are configured after module load.

function createWorkerAdmissionExit({ admission, computeExitFailure, getSupervisor }) {
  // The per-route concurrency cap is gone; a leftover .ctm.json key is reported once per file.
  const _ignoredConfigWarned = new Set();
  const _IGNORED_CAP_KEY = 'maxConcurrentPerRoute';
  function warnIgnoredConcurrencyKey(cfg) {
    const worker = cfg && cfg.data && cfg.data.worker;
    if (!worker || !Object.prototype.hasOwnProperty.call(worker, _IGNORED_CAP_KEY)) return;
    const key = String(cfg.path || '');
    if (_ignoredConfigWarned.has(key)) return;
    _ignoredConfigWarned.add(key);
    console.warn(`[worker-admission] .ctm.json worker.${_IGNORED_CAP_KEY} is ignored (no concurrency cap)`);
  }
  function resetIgnoredConfigWarningsForTest() { _ignoredConfigWarned.clear(); }

  // Lifecycle: the ONE place both PTY-exit branches (server.js,
  // response.js) report a worker's ending to admission -- a no-op for a non-worker session or a
  // worker that somehow never got an alias stamped. Uses the SAME classification
  // getWorkerStatus's 'failed' branch does (computeExitFailure), so a 429-ending
  // worker always throttles the alias worker-admission.js keys admission off of, never
  // differently than a status poll of the same worker would report.
  //
  // Carry-over (deferred minor): idempotent per session, guarded by
  // session._admissionReleased -- a worker torn down without ever reaching a PTY-exit event
  // (a forced _destroySession, e.g. from the hide path's safety-net call in _hideWorker above)
  // previously never reported its ending at all; now EITHER caller (a real PTY exit, or the hide
  // path standing in for one that never fired) reports it exactly once, and a later real exit
  // event for the same session is a guarded no-op rather than a double-count of a 429.

  const BUDGET_READ_ON_EXIT_TIMEOUT_MS = 2_000;

  function _reportWorkerEnd(session, terminal, exitCode) {
    const failure = computeExitFailure({ terminal, exitCode, exitSignal: session._exitSignal, killReason: session._killReason, lastThrottle: session._workerLastThrottle || null });
    admission.onWorkerEnd(session._workerAlias, failure);
  }

  // A 429 that ends the worker can land between two 15 s budget polls, leaving
  // session._workerLastThrottle unset; read the proxy's budget once (bounded) so the provider's
  // Retry-After still reaches the route hold. Never rejects; on timeout/error/absence the cached
  // value stands.
  async function _releaseAfterBudgetRead(session, terminal, exitCode, supervisor, timeoutMs) {
    let timer = null;
    try {
      const gen = session._workerGeneration ?? session.generation;
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
      const result = await Promise.race([Promise.resolve(supervisor.getWorkerBudget(session.id, gen)), timeout]);
      const last = result && result.budget && result.budget.lastThrottle;
      const cachedAt = session._workerLastThrottle && Number.isSafeInteger(session._workerLastThrottle.at) ? session._workerLastThrottle.at : -Infinity;
      if (last && Number.isSafeInteger(last.at) && last.at > cachedAt) {
        session._workerLastThrottle = { at: last.at, retryAfterMs: Number.isSafeInteger(last.retryAfterMs) ? last.retryAfterMs : null };
      }
    } catch {
      /* expected: a failed/slow budget read keeps the cached throttle; the ending is still reported below */
    } finally {
      if (timer) clearTimeout(timer);
    }
    try {
      _reportWorkerEnd(session, terminal, exitCode);
    } catch (err) {
      console.warn('[worker-admission] reporting worker end failed:', err && err.message);
    }
  }

  function releaseAdmissionOnExit(session, exitCode, { budgetTimeoutMs = BUDGET_READ_ON_EXIT_TIMEOUT_MS } = {}) {
    if (!session) return;
    // A LEAD's
    // ctm-chrome capability FILE goes with the session, exactly as a worker's does below. This
    // function is the ONE lib choke point BOTH PTY-exit branches call for EVERY session
    // (lib/api/session-attach.js, lib/session-create/response.js) — the exits
    // server/parts/39-handle-kill.js#closeSessionByOwner (the one owner close) drives — so the lead
    // half rides it rather than a second hook. Best-effort and idempotent: an absent file is a
    // logged-free `false`, never a blocked teardown. (A dsh session has no PTY: its release is the
    // ACP child's own exit, lib/acp/dsh-session-runtime.js#onChildExit.)
    if (session.agentRole !== 'worker' || !session._workerAlias) {
      void require('../chrome-door/lead-mount').revokeLeadChromeToken(String(session.id || ''));
      return;
    }
    if (session._admissionReleased) return;
    session._admissionReleased = true;
    // The worker's ctm-chrome capability FILE goes away with the worker session. This is the ONE place
    // BOTH PTY-exit branches (server.js, response.js) and the hide-path safety net report a worker's
    // ending, so it is the natural end-of-life hook for the token too — idempotent via the same
    // `_admissionReleased` guard above, and best-effort (a failed unlink is logged, never fatal). A
    // worker that never got the door has no token file, so revoke is a no-op `false`.
    // The worker's PROBE-DOOR
    // capability file (`<dataDir>/lane-probe/tokens/<ctmSessionId>`, minted at launch) goes away in the
    // same breath, for the same reasons: one choke point, the same `_admissionReleased` idempotence, and
    // best-effort (a failed unlink is logged, never fatal; a worker launched without the door -- flag
    // off, a harness that mounts no MCP servers, or a failed mint -- has no file, so revoke is a no-op).
    void (async () => {
      try {
        await require('../chrome-door/worker-grant').revokeWorkerToken(String(session.id || ''));
      } catch (err) {
        console.warn('[worker-admission] chrome-door token revoke failed:', err && err.message);
      }
      try {
        await require('../lane-probe/tokens').probeTokenStore().revoke(String(session.id || ''));
      } catch (err) {
        console.warn('[worker-admission] probe-door token revoke failed:', err && err.message);
      }
    })();
    const terminal = session._workerTurnCounter ? session._workerTurnCounter.terminal : null;
    const supervisor = getSupervisor();
    if (terminal && terminal.ok === false && terminal.http_status === 429 && supervisor && typeof supervisor.getWorkerBudget === 'function') {
      return _releaseAfterBudgetRead(session, terminal, exitCode, supervisor, budgetTimeoutMs);
    }
    _reportWorkerEnd(session, terminal, exitCode);
  }

  return { releaseAdmissionOnExit, warnIgnoredConcurrencyKey, resetIgnoredConfigWarningsForTest };
}

module.exports = { createWorkerAdmissionExit };
