'use strict';
/**
 *  Relaunch a Claude lead whose adopted proxy owner was refused at restore. The adopt path flags that session
 *  (`session._leadRouteAdoptFailed`, lib/session-create/lead-route-adopt-failure.js) but the RUNNING
 *  Claude process cannot be healed in place: the CLI reads its cert, key and base URL from the
 *  `--settings` file at launch (lib/native-lead-settings.js:71-76), there is no in-process reload, and
 *  the tombstoned owner is never resurrected (RFC 7009 section 2). Every model request
 *  keeps returning 401 `native_owner_unknown` until the process is replaced, so the ONLY recovery is a
 *  new process — a relaunch mints a fresh owner per spawn (lib/session-create/lead-route-launch.js
 *  `prepareLeadWorkerProxy`).
 *
 *  This pass is the lifecycle-sweep half of that remedy. It reuses the gate → park → deferred-start
 *  sequence the bundled-agent drift relaunch already runs (server/parts/27-state-sync.js
 *  `_runAgentBundleDriftPass`), with the same two-attempt budget and the same deferral diagnostics, so
 *  a lead that is busy, foregrounded, pinned-into-a-draft or already waking is deferred, never forced.
 *
 *  Injection only: the caller passes every seam (`gate`, `park`, `start`, `recordDiagnostic`, …), so this
 *  module owns the decision table and nothing else — no server state, no timers, no I/O.
 */

/** The park reason the relaunch park is asked for; lib/park-relaunch-policy.js refuses `draft`, ignores
 *  `pinned`, and waits on a busy session for this reason exactly as it does for 'agent-bundle-drift'. */
const REASON = 'lead-route-adopt-failed';

/** The budget, mirroring S.DRIFT_MAX_ATTEMPTS (lib/agent-bundle/drift.js:16): at most two relaunch
 *  attempts per flagged session. A third observation gives up and reports — never a third park. */
const MAX_ATTEMPTS = 2;

/** An attempt-count entry is `{count, gaveUp}`; a bare number is accepted so a caller may seed the map
 *  with counts alone (`new Map([['id', 1]])`) and still get the same budget accounting. */
function _attemptState(entry) {
  if (typeof entry === 'number' && Number.isFinite(entry)) return { count: entry, gaveUp: false };
  if (entry && typeof entry === 'object') {
    return { count: Number.isFinite(entry.count) ? entry.count : 0, gaveUp: entry.gaveUp === true };
  }
  return { count: 0, gaveUp: false };
}

/** A delegated worker is continued by `memda_resume_worker`, never revived by CTM (the same rule the
 *  drift pass applies through S.isWorkerSessionObj). */
function _isWorker(session) {
  return session?.agentRole === 'worker';
}

/** @typedef {object} LeadRouteDeadRelaunchContext
 *  @property {Iterable<object>} sessions   listable session objects (`id`, `_leadRouteAdoptFailed`, `ptyProcess`, …)
 *  @property {(session: object) => Promise<{ok: boolean, protections?: string[]}>} gate
 *  @property {(id: string, opts: object) => Promise<{ok: boolean, code?: string}>} park
 *  @property {(id: string) => object|undefined} getSession
 *  @property {(placeholder: object) => Promise<boolean>} start
 *  @property {(id: string, kind: string, fields: object) => void} recordDiagnostic
 *  @property {Map<string, {count: number, gaveUp: boolean}|number>} attempts  the caller's budget map
 *  @property {number} [maxAttempts]          default 2 (S.DRIFT_MAX_ATTEMPTS)
 *  @property {string} [only]                  restrict the pass to ONE session id (the EM's explicit
 *    `memda_program_lane_resume`); the session LIST is still the caller's full one, so the budget
 *    reconciliation below stays correct for every other session.
 *  @property {(id: string, outcome: {outcome: 'relaunched'|'deferred'|'gaveUp', protections?: string[], started?: boolean}) => void}
 *    [onOutcome] optional per-session sink for the caller that needs the ONE session's verdict (a
 *    single-session pass's counts cannot say WHICH protection deferred it).
 *  @property {(id: string, error: Error) => void} [reportError] optional per-session sink
 */

/** @param {LeadRouteDeadRelaunchContext} ctx
 *  @returns {Promise<{checked: number, relaunched: number, deferred: number, gaveUp: number}>} */
async function runLeadRouteDeadRelaunchPass(ctx = {}) {
  const { sessions = [], gate, park, getSession, start, recordDiagnostic } = ctx;
  const attempts = ctx.attempts instanceof Map ? ctx.attempts : new Map();
  const maxAttempts = Number.isFinite(ctx.maxAttempts) ? ctx.maxAttempts : MAX_ATTEMPTS;
  const report = typeof ctx.reportError === 'function' ? ctx.reportError : null;
  const onOutcome = typeof ctx.onOutcome === 'function' ? ctx.onOutcome : null;
  const only = ctx.only === undefined || ctx.only === null || ctx.only === '' ? null : String(ctx.only);
  // REPORT-free: a faulty outcome sink is the caller's own bug and must never fail the pass (the same
  // disposition reportError's callers get, one level safer — this one is never rethrown).
  const emit = (id, outcome) => {
    if (!onOutcome) return;
    try { onOutcome(id, outcome); } catch { /* expected: a throwing sink never stops a relaunch sweep */ }
  };
  const summary = { checked: 0, relaunched: 0, deferred: 0, gaveUp: 0 };
  const list = Array.from(sessions);
  const live = new Set();
  for (const session of list) {
    const id = String(session?.id || '');
    if (id) live.add(id);
  }
  // A closed session is never enumerated again, so its budget entry goes with it — the same
  // reconciliation the drift pass gives its two maps at server/parts/27-state-sync.js:180-181. A
  // SUCCESSFUL relaunch lands here too: the fresh session object carries no flag, so it is never a
  // candidate again and its entry is forgotten as soon as the id leaves the session map.
  for (const id of Array.from(attempts.keys())) if (!live.has(id)) attempts.delete(id);
  for (const session of list) {
    const id = String(session?.id || '');
    // Only a flagged session is considered; a worker is resumed by Memda, and a session with no
    // live process has nothing to replace (its placeholder is already waiting on the restore loop).
    if (!id || !session._leadRouteAdoptFailed || _isWorker(session) || !session.ptyProcess) continue;
    if (only && id !== only) continue; // the EM's one-session call: every other session is left alone
    summary.checked += 1;
    try {
      const state = _attemptState(attempts.get(id));
      // The diagnostic is written exactly once: the pass that first observes the cap writes it and
      // marks the entry, and every later pass sees the marker and stays silent (the flag is KEPT —
      // only a real relaunch, and with it a new session object, clears the condition).
      if (state.gaveUp) continue;
      if (state.count >= maxAttempts) {
        attempts.set(id, { count: state.count, gaveUp: true });
        summary.gaveUp += 1;
        recordDiagnostic(id, 'lead-route-relaunch-gave-up', { attempts: state.count });
        emit(id, { outcome: 'gaveUp' });
        continue;
      }
      const verdict = await gate(session);
      if (!verdict || verdict.ok !== true) {
        // A deferral is NOT a relaunch attempt — the budget is consumed only below, by a park
        // that was actually attempted, so a foreground tab or a draft never retires its budget.
        summary.deferred += 1;
        recordDiagnostic(id, 'lead-route-relaunch-deferred', { protections: verdict?.protections || [] });
        emit(id, { outcome: 'deferred', protections: verdict?.protections || [] });
        continue;
      }
      const parked = await park(id, { manual: true, relaunch: true, reason: REASON });
      if (!parked || parked.ok !== true) {
        summary.deferred += 1;
        const protections = [`park-refused:${parked?.code || 'unknown'}`];
        recordDiagnostic(id, 'lead-route-relaunch-deferred', { protections });
        emit(id, { outcome: 'deferred', protections });
        continue;
      }
      // The same placeholder preconditions lib/lead-model-switch-runtime.js:570 checks: a wake already
      // in flight (or a session that already woke) started WITHOUT this relaunch, so starting again
      // would dedupe onto it.
      const placeholder = getSession(id);
      const started = placeholder && placeholder._restoreDeferred === true && !placeholder._activationStartPromise
        ? await start(placeholder) === true
        : false;
      // A false `started` is an attempt too and leaves the session a candidate next sweep.
      attempts.set(id, { count: state.count + 1, gaveUp: false });
      recordDiagnostic(id, 'lead-route-relaunch', { attempt: state.count + 1, started });
      if (started) { summary.relaunched += 1; emit(id, { outcome: 'relaunched', started: true }); }
      else { summary.deferred += 1; emit(id, { outcome: 'deferred', started: false, protections: ['restore-not-started'] }); }
    } catch (error) {
      // REPORT: one bad session never stops the pass; with no sink wired the error is rethrown, never
      // swallowed.
      if (report) { report(id, error); continue; }
      throw error;
    }
  }
  return summary;
}

module.exports = { runLeadRouteDeadRelaunchPass, REASON, MAX_ATTEMPTS };
