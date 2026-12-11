'use strict';

// Clean provider exit at server stop/restart.
//
// The legacy quiesce loop sends each session's pty a bare `.kill()` (node-pty default
// = SIGHUP to the single leader pid, not the whole process group) and then sleeps a
// flat CTM_SESSION_SHUTDOWN_DRAIN_MS without ever observing whether the child actually
// exited before the caller snapshots state and calls process.exit. A dying provider's
// last buffered write can land AFTER teardown has already moved on, corrupting on-disk
// state (the incident this module exists to close).
//
// This module ports the park path's proven TERM -> grace -> KILL idiom
// (`_signalLifecycleProcessGroup` / `_waitForLifecycleExit` in server.js) to the
// *whole session set at once*, with ONE shared grace window instead of a per-session
// one, so shutdown latency does not grow with session count.
//
// Pure module: no timers/signals are created except what is passed in, so it is
// trivially unit-testable against fake or real child processes (see
// tests/shutdown-provider-exit.test.js).

function _sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

function _toSessionList(sessions) {
  if (!sessions) return [];
  if (typeof sessions.values === 'function') return [...sessions.values()].filter(Boolean);
  if (typeof sessions[Symbol.iterator] === 'function') return [...sessions].filter(Boolean);
  return [];
}

/**
 * quiesceProviderProcesses(sessions, {
 *   signalGroup,        // (session, sig) => true when delivered; false/'absent' otherwise
 *   waitForExit,        // (session) => Promise<void>  (injected _waitForLifecycleExit-shaped)
 *   graceMs = Number(process.env.CTM_SHUTDOWN_PROVIDER_EXIT_GRACE_MS) || 4000,
 *   enabled = () => process.env.CTM_SHUTDOWN_CLEAN_PROVIDER_EXIT !== '0',
 *   log = console.log, now = Date.now,
 *   intent = 'shutdown',        // 'shutdown' | 'restart'
 *   isHostedSession = () => false,  // (session) => true when the caller's host manager owns it
 * }) -> Promise<{ mode:'clean'|'legacy', total, exited, killed, preserved, tookMs }>
 *
 * enabled() === false is the byte-identical escape hatch: this function does NOT call
 * signalGroup/waitForExit at all in that case, so callers keep whatever legacy fallback
 * they already had wired (see server.js `_quiesceSessionsForProcessExit`).
 *
 * When intent === 'restart', every session for which
 * isHostedSession(session) is true is excluded from the SIGTERM fan-out, the wait
 * set, AND the SIGKILL sweep -- its process group must survive the restart so its
 * detached host can linger and the next boot can adopt it. Non-hosted (legacy
 * in-process) sessions are signaled/killed exactly as today regardless of intent.
 * Default opts (no intent, no isHostedSession) reproduce today's behavior exactly:
 * `preserved` is always 0 and every other field is byte-identical to before this change.
 */
async function quiesceProviderProcesses(sessions, options = {}) {
  const {
    signalGroup,
    waitForExit,
    graceMs = Number(process.env.CTM_SHUTDOWN_PROVIDER_EXIT_GRACE_MS) || 4000,
    enabled = () => process.env.CTM_SHUTDOWN_CLEAN_PROVIDER_EXIT !== '0',
    log = console.log,
    now = Date.now,
    intent = 'shutdown',
    isHostedSession = () => false,
  } = options;

  const startedAt = now();

  if (!enabled()) {
    // Legacy escape hatch: do NOTHING. The caller's pre-existing loop + flat sleep
    // runs unchanged, so flag=0 behavior is byte-identical to before this change.
    return { mode: 'legacy', total: 0, exited: 0, killed: 0, preserved: 0, tookMs: 0 };
  }

  const preserveHosted = intent === 'restart';
  const allEntries = _toSessionList(sessions);
  const entries = preserveHosted ? allEntries.filter((session) => !isHostedSession(session)) : allEntries;
  const preserved = allEntries.length - entries.length;
  const total = entries.length;
  if (total === 0) {
    return { mode: 'clean', total: 0, exited: 0, killed: 0, preserved, tookMs: Math.max(0, now() - startedAt) };
  }

  // Phase 1: SIGTERM every session's process group in parallel. A throwing or
  // false-returning signalGroup means the session has NO live process group to
  // signal (deferred placeholders, already-reaped children) -- such sessions have
  // no exit event coming, so their waitForExit would never resolve. Count them
  // exited immediately and exclude them from the wait AND the KILL
  // sweep; otherwise every shutdown with one placeholder session eats the full
  // grace window and misreports killed=N on real instances.
  const signalOk = entries.map((session) => {
    try {
      return signalGroup(session, 'SIGTERM') === true;
    } catch {
      /* expected: a session with no live process (or a signal race) must not block server exit */
      return false;
    }
  });

  // Phase 2: one shared grace window for the whole set, not per-session -- this is
  // what keeps the added latency flat as session count grows. Each per-session
  // wait is wrapped so a rejection (errored/absent process) can never surface as an
  // unhandled rejection or stall the race; it just never flips its `exited` flag,
  // which puts that session in the KILL sweep exactly like a session whose TERM
  // never lands.
  const exitedFlags = entries.map((_, i) => !signalOk[i]);
  const waitPromises = entries.map((session, i) => {
    if (!signalOk[i]) return Promise.resolve();
    return Promise.resolve()
      .then(() => waitForExit(session))
      .then(() => { exitedFlags[i] = true; })
      .catch(() => {
        /* expected: a wedged/errored wait must not resolve exited state; the session
           becomes a KILL-sweep straggler instead of hanging the shared grace race */
      });
  });

  await Promise.race([Promise.all(waitPromises), _sleep(graceMs)]);

  // Anything not yet exited at the grace boundary is a straggler -- it counts as
  // `killed` regardless of what happens to it afterward (a wedged child must
  // be reported killed, not exited, even though its own wait promise may still
  // resolve later once the KILL actually lands).
  const stragglerIdx = [];
  for (let i = 0; i < total; i += 1) {
    if (!exitedFlags[i]) stragglerIdx.push(i);
  }

  if (stragglerIdx.length) {
    for (const i of stragglerIdx) {
      try {
        signalGroup(entries[i], 'SIGKILL');
      } catch {
        /* expected: nothing left to force-kill (already gone) */
      }
    }
    // Bounded post-KILL settle so we don't return with in-flight wait promises the
    // caller has no handle on; this does not change the exited/killed classification
    // above, only how long we wait before returning.
    await Promise.race([
      Promise.all(stragglerIdx.map((i) => waitPromises[i])),
      _sleep(500),
    ]);
  }

  const killed = stragglerIdx.length;
  const exited = total - killed;
  const tookMs = Math.max(0, now() - startedAt);
  log(`[quiesce] provider-exit mode=clean total=${total} exited=${exited} killed=${killed} preserved=${preserved} tookMs=${tookMs}`);
  return { mode: 'clean', total, exited, killed, preserved, tookMs };
}

module.exports = { quiesceProviderProcesses };
