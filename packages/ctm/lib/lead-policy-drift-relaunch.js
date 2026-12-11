'use strict';
/**
 *  Relaunch a Claude lead that is running WITHOUT the compaction policy the box owes it now.
 *
 *  Claude Code reads its env at startup (the window is fixed when the process starts), so a
 *  process spawned before the current policy shipped keeps its old window for its whole life, and
 *  `lib/lead-session-policy.js` cannot fix it in place. The only remedy is a NEW process — a same-id
 *  relaunch, which the existing drift pass already performs for a stale agent bundle. This module is
 *  the POLICY half of that remedy, a twin of `lib/lead-route-dead-relaunch.js`: the SAME gate
 *  (`_relaunchGateFor`), the SAME `park(id, {manual:true, relaunch:true})` → deferred-start sequence and
 *  the SAME two-attempt budget, so a lead that is busy, foregrounded, pinned into a draft or already
 *  waking is deferred, never forced (an unattended relaunch must not kill an in-flight turn).
 *
 *  Design default: unattended at idle, ON in source. `relaunchEnabled:false` (the
 *  `CTM_POLICY_DRIFT_RELAUNCH='0'` flag) still DETECTS and RECORDS drift — it parks and starts nothing,
 *  which is exactly the "list only" behaviour.
 *
 *  The record is evidence, the relaunch is a
 *  decision. An adopted lead (server/parts/53-restore-task.js) keeps its spawn-time window for life, so
 *  it is this pass's whole population; the row must therefore be written before EVERY relaunch guard,
 *  including the bundle-drift step-aside, or a drifted lead the bundle pass happens to own is invisible.
 *  And an applied policy that could not be read ('unknown') is never treated as drift or as a window:
 *  it gets one countable `lead-policy-drift-skipped` row with `reason:'unknown-applied'`.
 *
 *  Injection only: the caller passes every seam (`applied`, `expected`, `gate`, `park`, `start`,
 *  `recordDiagnostic`, …), so this module owns the decision table and nothing else — no server state, no
 *  timers, no I/O. The one thing it owns itself is the per-session attempt/dedupe record it keeps in the
 *  caller's `attempts` Map (keyed by session id, scoped to one expected window).
 */

const { computePolicyDrift } = require('./lead-session-policy');

/** The park reason the relaunch park is asked for; lib/park-relaunch-policy.js defers a busy session for
 *  this reason exactly as it does for 'agent-bundle-drift' / 'lead-route-adopt-failed'. */
const REASON = 'lead-policy-drift';

/** The budget, mirroring S.DRIFT_MAX_ATTEMPTS (lib/agent-bundle/drift.js): at most two relaunch
 *  attempts per drifted session per expected window. A third observation gives up and reports — never a
 *  third park. */
const MAX_ATTEMPTS = 2;

/** Design rule: relaunch a drifted session only after it has made no model call for 5 minutes. The
 *  shared gate `_relaunchGateFor` only requires `parkOutputQuietMs` (60 s in source), which
 *  is far too eager for a relaunch that pays a cold-cache resume, so this pass adds its own floor on top
 *  of an OK gate verdict. */
const IDLE_FLOOR_MS = 300000;

/** The two protections the idle floor defers with — a distinct set each, so the existing dedupe records
 *  each once per session. */
const RECENT_ACTIVITY = 'recent-activity-5m';
const ACTIVITY_UNKNOWN = 'activity-unknown';

/** The window a comparison is scoped to (`null` is a real value: a pre-policy process, or the lane
 *  window flag turned off). Never `undefined`. */
function _windowOf(record) {
  if (!record || typeof record !== 'object') return null;
  return record.window === undefined ? null : record.window;
}

/** The attempt/dedupe entry for `id` at `expectedWindow`. An entry recorded for a DIFFERENT window is
 *  discarded (a new policy supersedes the old budget), so a window change starts fresh exactly as the
 *  bundle pass's `(session, expected tree)` pair does.
 *  @returns {{count: number, gaveUp: boolean, driftSeen: boolean, skipSeen: boolean, deferredKey: string|null}} */
function _attemptState(entry, expectedWindow) {
  if (entry && typeof entry === 'object' && entry.expectedWindow === expectedWindow) {
    return {
      count: Number.isFinite(entry.count) ? entry.count : 0,
      gaveUp: entry.gaveUp === true,
      driftSeen: entry.driftSeen === true,
      skipSeen: entry.skipSeen === true,
      deferredKey: typeof entry.deferredKey === 'string' ? entry.deferredKey : null,
    };
  }
  return { count: 0, gaveUp: false, driftSeen: false, skipSeen: false, deferredKey: null };
}

/** Persist an entry back under its own window. Kept in one place so every early-exit writes through. */
function _save(attempts, id, expectedWindow, state) {
  attempts.set(id, { ...state, expectedWindow });
}

/** @typedef {object} LeadPolicyDriftContext
 *  @property {Iterable<object>} sessions              listable session objects (`id`, `agentRole`, `ptyProcess`, …)
 *  @property {(session: object) => boolean} [isWorker]  a delegated worker is resumed by Memda, never revived by CTM
 *  @property {(session: object) => (string|undefined)} [agentOf]  the agent type ('claude' for a lead)
 *  @property {(session: object) => boolean} [hasLiveProcess]  `!!session.ptyProcess && !!session.pid`
 *  @property {(id: string) => object|'unknown'|undefined} [applied]   what the RUNNING process got
 *  @property {(id: string) => object} [expected]      what a spawn would get now (`expectedLeadPolicy`)
 *  @property {(id: string) => boolean} [isClosedLane] an ended local program lane must stay closed
 *  @property {(id: string) => boolean} [bundleDriftPending]  the bundle pass owns this id: the drift is
 *    recorded (and counted as `skipped`) here, but its relaunch is the bundle pass's to perform
 *
 *  @property {(session: object) => Promise<{ok:boolean, protections?:string[]}>} gate
 *  @property {(id: string, opts: object) => Promise<{ok:boolean, code?:string}>} park
 *  @property {(id: string) => object|undefined} getSession
 *  @property {(placeholder: object) => Promise<boolean>} start
 *  @property {(id: string, kind: string, fields: object) => void} recordDiagnostic
 *  @property {(session: object) => (number|null)} [lastActivityAt]  ms epoch of the last model call /
 *    agent activity, or null when nothing is known. A null (or a ctx without the seam) defers.
 *  @property {number} [idleFloorMs]                   default 300000 (IDLE_FLOOR_MS)
 *  @property {() => number} [now]                     injectable clock, default Date.now
 *  @property {Map<string, object>} attempts           the caller's budget/dedupe map
 *  @property {boolean} [relaunchEnabled]              false = detect/record only
 *  @property {number} [maxAttempts]                   default 2 (S.DRIFT_MAX_ATTEMPTS)
 *  @property {(id: string, error: Error) => void} [reportError] optional per-session sink
 */

/** @param {LeadPolicyDriftContext} ctx
 *  @returns {Promise<{checked:number, drifted:number, relaunched:number, deferred:number, skipped:number, gaveUp:number}>}
 *    `drifted` counts the sessions this pass will act on; a session whose drift it RECORDS but steps
 *    aside for (bundle pass owns it, ended lane, unreadable applied policy) is counted in `skipped`. */
async function runLeadPolicyDriftPass(ctx = {}) {
  const { sessions = [], gate, park, getSession, start, recordDiagnostic } = ctx;
  const attempts = ctx.attempts instanceof Map ? ctx.attempts : new Map();
  const maxAttempts = Number.isFinite(ctx.maxAttempts) ? ctx.maxAttempts : MAX_ATTEMPTS;
  const relaunchEnabled = ctx.relaunchEnabled !== false;
  const report = typeof ctx.reportError === 'function' ? ctx.reportError : null;
  const isWorker = typeof ctx.isWorker === 'function' ? ctx.isWorker : (s) => s?.agentRole === 'worker';
  const agentOf = typeof ctx.agentOf === 'function' ? ctx.agentOf : (s) => s?.agentType;
  const hasLiveProcess = typeof ctx.hasLiveProcess === 'function'
    ? ctx.hasLiveProcess
    : (s) => !!(s?.ptyProcess && s?.pid);
  const appliedOf = typeof ctx.applied === 'function' ? ctx.applied : () => undefined;
  const expectedOf = typeof ctx.expected === 'function' ? ctx.expected : () => null;
  const isClosedLane = typeof ctx.isClosedLane === 'function' ? ctx.isClosedLane : () => false;
  const bundleDriftPending = typeof ctx.bundleDriftPending === 'function' ? ctx.bundleDriftPending : () => false;
  // The owner's 5-minute model-call floor. No seam (or a seam answering null) means "nothing known", and
  // the pass never relaunches on ignorance — it defers with 'activity-unknown' instead.
  const lastActivityOf = typeof ctx.lastActivityAt === 'function' ? ctx.lastActivityAt : () => null;
  const idleFloorMs = Number.isFinite(ctx.idleFloorMs) ? ctx.idleFloorMs : IDLE_FLOOR_MS;
  const now = typeof ctx.now === 'function' ? ctx.now : Date.now;
  const summary = { checked: 0, drifted: 0, relaunched: 0, deferred: 0, skipped: 0, gaveUp: 0 };
  /** Record ONE deferral row per distinct protections set (a deferral is never an attempt),
   *  and never spend a park on it. */
  const defer = (id, expectedWindow, state, protections) => {
    summary.deferred += 1;
    if (state.deferredKey !== protections.join(',')) {
      state.deferredKey = protections.join(',');
      _save(attempts, id, expectedWindow, state);
      recordDiagnostic(id, 'lead-policy-relaunch-deferred', { protections });
    }
  };
  const list = Array.from(sessions);
  const live = new Set();
  for (const session of list) {
    const id = String(session?.id || '');
    if (id) live.add(id);
  }
  // A closed session is never enumerated again, so its budget/dedupe entry goes with it — the same
  // reconciliation the drift pass gives its two maps at server/parts/27-state-sync.js.
  for (const id of Array.from(attempts.keys())) if (!live.has(id)) attempts.delete(id);
  for (const session of list) {
    const id = String(session?.id || '');
    if (!id) continue;
    // A worker is continued by `memda_resume_worker`, a non-Claude agent has no policy, and a
    // session with no live process has nothing to replace (its placeholder is on the restore loop).
    if (isWorker(session)) continue;
    if (agentOf(session) !== 'claude') continue;
    if (!hasLiveProcess(session)) continue;
    summary.checked += 1;
    try {
      const expected = expectedOf(id);
      const applied = appliedOf(id);
      const drift = computePolicyDrift({ applied, expected });
      // An applied policy that could not be read
      // ('unknown' — e.g. the adopted process's environment block is not available on this OS) is a
      // census GAP, never drift. No window is guessed from it and nothing is compared, but the gap is
      // made COUNTABLE: one skip row per session, on the same once-only memo the ended-lane skip uses.
      if (!drift.drift) {
        if (drift.case === 'unknown-applied') {
          const expectedWindow = _windowOf(expected);
          const state = _attemptState(attempts.get(id), expectedWindow);
          summary.skipped += 1;
          if (!state.skipSeen) {
            state.skipSeen = true;
            _save(attempts, id, expectedWindow, state);
            recordDiagnostic(id, 'lead-policy-drift-skipped', { reason: 'unknown-applied' });
          }
        }
        continue;
      }
      const expectedWindow = _windowOf(expected);
      const state = _attemptState(attempts.get(id), expectedWindow);
      // An ended local program lane must stay CLOSED: never a relaunch, just one skip row.
      if (isClosedLane(id)) {
        summary.skipped += 1;
        if (!state.skipSeen) {
          state.skipSeen = true;
          _save(attempts, id, expectedWindow, state);
          recordDiagnostic(id, 'lead-policy-drift-skipped', { reason: 'ended-lane' });
        }
        continue;
      }
      // The drift row is written once per (id, expected window), not once per 30 s sweep, and it is
      // EVIDENCE: it is written BEFORE every relaunch decision below — including the bundle step-aside.
      // With it below that step-aside, a drifted lead the bundle pass owned (whose deferrals
      // re-arm on every sweep, so "owned" can last for days) produced no row at all and the census could
      // not see it. Whether the drift is acted on here is a separate question, answered below.
      if (!state.driftSeen) {
        state.driftSeen = true;
        _save(attempts, id, expectedWindow, state);
        recordDiagnostic(id, 'lead-policy-drift', {
          case: drift.case,
          applied_window: _windowOf(applied),
          expected_window: expectedWindow,
        });
      }
      // A session the bundle drift pass already owns gets ONE relaunch, not two: its park carries the
      // current policy as well, so this pass steps aside and parks nothing (the row above is the record
      // that the step-aside happened). The guard itself is untouched — only the row moved.
      if (bundleDriftPending(id)) { summary.skipped += 1; continue; }
      summary.drifted += 1;
      // Detection and listing only when the owner's switch is off — park nothing.
      if (!relaunchEnabled) continue;
      // The give-up row is written exactly once per (id, expected window); later sweeps see the marker.
      if (state.gaveUp) continue;
      if (state.count >= maxAttempts) {
        state.gaveUp = true;
        _save(attempts, id, expectedWindow, state);
        summary.gaveUp += 1;
        recordDiagnostic(id, 'lead-policy-drift-gave-up', { attempts: state.count });
        continue;
      }
      const verdict = await gate(session);
      if (!verdict || verdict.ok !== true) {
        // A deferral is NOT a relaunch attempt — the budget is spent only below, by a park that
        // was actually attempted, so a foreground tab or a draft never retires its relaunch budget.
        defer(id, expectedWindow, state, Array.isArray(verdict?.protections) ? verdict.protections : []);
        continue;
      }
      // Design rule: relaunch only after 5 minutes with no model call. The shared gate only requires
      // 60 s of output quiet, so the floor is applied HERE, on top of an OK
      // verdict. An unknown last activity (no seam, or a null answer) defers too: never relaunch on
      // ignorance. Both are deferrals — no attempt is spent and nothing is parked.
      const lastActivity = lastActivityOf(session);
      if (lastActivity === null || lastActivity === undefined) {
        defer(id, expectedWindow, state, [ACTIVITY_UNKNOWN]);
        continue;
      }
      if (now() - Number(lastActivity) < idleFloorMs) {
        defer(id, expectedWindow, state, [RECENT_ACTIVITY]);
        continue;
      }
      const parked = await park(id, { manual: true, relaunch: true, reason: REASON });
      if (!parked || parked.ok !== true) {
        defer(id, expectedWindow, state, [`park-refused:${parked?.code || 'unknown'}`]);
        continue;
      }
      // The same placeholder preconditions lib/lead-model-switch-runtime.js checks: a wake already in
      // flight (or a session that already woke) started WITHOUT this relaunch, so starting again would
      // dedupe onto it.
      const placeholder = getSession(id);
      const started = placeholder && placeholder._restoreDeferred === true && !placeholder._activationStartPromise
        ? await start(placeholder) === true
        : false;
      // A false `started` is an attempt too and leaves the session a candidate next sweep.
      state.count += 1;
      state.deferredKey = null;
      _save(attempts, id, expectedWindow, state);
      recordDiagnostic(id, 'lead-policy-relaunch', { attempt: state.count, started });
      if (started) summary.relaunched += 1;
      else summary.deferred += 1;
    } catch (error) {
      // REPORT: one bad session never stops the pass; with no sink wired the error is rethrown, never
      // swallowed.
      if (report) { report(id, error); continue; }
      throw error;
    }
  }
  return summary;
}

module.exports = { runLeadPolicyDriftPass, REASON, MAX_ATTEMPTS, IDLE_FLOOR_MS, RECENT_ACTIVITY, ACTIVITY_UNKNOWN };
