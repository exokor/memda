'use strict';

// The hub's PLANNED-RESTART hold.
//
//   A box announces a planned restart on every WS client it has — a `{type:'server-restarting'}`
//        frame (server.js:46533) and then a close with code 1012, reason 'CTM restart'
//        (server.js:53335). A real shutdown closes with 'CTM shutdown' and is NOT a planned restart.
//        lib/remote-machine-link.js is an ordinary WS client of the box, so it reads both and calls
//        in here; nothing box-side changes.
//   The hold is BOUNDED. Probe misses inside PLANNED_RESTART_GRACE_MS change nothing, the first
//        successful probe ends it through the normal 'reachable' path, and when the grace elapses the
//        hold is dropped and the ordinary 2-miss/60 s walk resumes — so a box that never comes back
//        still reads `unreachable`, at most 120 s after its announcement. The hold is IN-MEMORY
//        (like lib/machine-registry.js's _missStreak): it is what THIS process last heard, it dies
//        with the process, and a hub that restarts walks a persisted `restarting` row as if it were
//        `unknown`.
//   Every fixed-key health histogram is built from the state list (healthCounts), so a verdict
//        can never be silently uncounted the way 'restarting' would be by the literal maps it
//        replaces.
//
// The bound was reachable ONLY through the probe sweep (stepPlannedRestart), so a hub whose sweep
// probes nobody — a configured coordinator whose admitted peers never renew — held a box in
// `restarting` for hours, and every forwarded session request for it was refused 503
// machine_restarting. Two rules close the hole, and both live here:
//
//   A `hello` on a link to the machine is the box's OWN proof of life on the very path the
//        forward uses, so `notePlannedRestartEnded` ends the hold (or walks a persisted `restarting`
//        row back) and writes `reachable`, cause 'link-hello'. "Proof of life" is qualified
//        with "of a NEW process": a hello whose answering incarnation is the SAME as the hold's is the
//        announcing process still draining (a link reconnect, or a hub-bridge-hello-refresh resend on
//        an open socket), so it keeps the hold — see `notePlannedRestartEnded` below.
//   The hold carries its OWN unref'd expiry timer, armed by `notePlannedRestart`. When it fires
//        with the same hold still open the row becomes `unknown` (cause 'grace-expired') — never
//        `unreachable`: the EVIDENCE lapsed, which is what "Unknown != Dead" names.
//
// This module exists on its own for the same reason lib/machine-health-transitions.js does:
// lib/machine-registry.js is at its size ceiling (lint/file-size.config.json's maxFileLines, 1500
// lines), so the hold, its walk branch and the histogram builders live here and the registry keeps
// one-line call sites. It never requires machine-registry (that would be a cycle the dependency lint
// refuses); the registry view row and the owner write are injected by the caller.
//
// The registry-side entry points are lib/machine-registry.js's `notePlannedRestart` (the box
// announced a restart) and `notePlannedRestartEnded` (the box's `hello` proved it is back), both of
// which resolve the row and pass it here. The `deps` object is the test seam throughout:
// `deps.healthTransitions` is the ledger store, `deps.write` the owner write, `deps.now` the hub
// clock, `deps.setTimeoutFn`/`deps.clearTimeoutFn` the grace timer, `deps.report` the fault sink.

const { dispatchOwnerMutation } = require('./owner-mutation-disposition');
const { recordHealthTransition } = require('./machine-health-transitions');

/** How long a box is held in `restarting` after it announces a planned restart. */
const PLANNED_RESTART_GRACE_MS = 120_000;
/** The standing detail that rides with the `restarting` verdict (the walk's healthDetail). */
const PLANNED_RESTART_DETAIL = 'planned restart';
/** The detail the EXPIRY write carries — the hold ended by its own clock, not by an observation. */
const PLANNED_RESTART_EXPIRED_DETAIL = 'planned restart grace expired';
const RESTARTING = 'restarting';
const REACHABLE = 'reachable';
const UNKNOWN = 'unknown';

// instanceId -> { at: number, source: 'frame'|'close-1012', incarnation: string, timer, clear }. Module
// state by design. `incarnation` is the identity the hold was entered against: the
// announcing process's own incarnation, or '' when neither the caller nor the watch knows it.
const _holds = new Map();

function _key(instanceId) {
  return String(instanceId == null ? '' : instanceId).trim().slice(0, 160);
}

/**
 * The incarnation a hold is entered against, and the incarnation an observation ANSWERS
 * with — both sides of the identity test resolve through this one helper, so entry and the hello ender
 * can never disagree about where the identity comes from. The caller's `deps.incarnation` wins when it
 * has it (the box side reads the hub's own hello incarnation off its `_hubs` entry, lib/hub-bridge-box.js
 * `noteHello`); otherwise the observer falls back to the LAST incarnation the watch recorded for
 * this id (the dialer side reads the box's hello through lib/remote-machine-link-helpers.js); otherwise
 * '' — an unknown incarnation never blocks a later success from ending the hold (old behaviour).
 *
 * The dialer path is correct BECAUSE the watch write precedes the hold-ender for one and the same hello
 * (lib/remote-machine-link-helpers.js `_noteIncarnation` then `noteLinkHello`): a NEW process's hello
 * has already moved the watch's record off the hold's incarnation, so the comparison sees the new one.
 *
 * The watch read is INJECTED as `deps.incarnationLookup`, never required here: the watch already
 * lazily requires THIS module (its `_holdOpen` seam), so a static `require('./machine-incarnation-watch')`
 * would form a lib cycle the dependency lint refuses (baseline cycles = 0). The registry wrapper
 * (lib/machine-registry/parts/01-probe-agent.js `_plannedRestartDeps`) binds the lookup to the real
 * watch; a caller that binds none keeps today's behaviour ('').
 */
function _holdIncarnation(id, deps) {
  const direct = deps && typeof deps.incarnation === 'string' ? deps.incarnation.trim() : '';
  if (direct) return direct;
  const lookup = deps && deps.incarnationLookup;
  if (typeof lookup !== 'function') return '';
  try {
    const found = lookup(id);
    return typeof found === 'string' ? found.trim() : '';
  } catch {
    return ''; /* expected: an unreadable lookup reads as "no incarnation known" (old behaviour) */
  }
}

/** Cancel a hold's own expiry timer before the hold is dropped (a no-op once it has fired). */
function _clearHoldTimer(hold) {
  if (!hold || hold.timer == null) return;
  const clear = typeof hold.clear === 'function' ? hold.clear : clearTimeout;
  try { clear(hold.timer); } catch { /* expected: an injected clear fault must not keep the hold alive */ }
  hold.timer = null;
}

/** REPORT (never swallow) an expiry-write fault: a silent one leaves the row `restarting` for good. */
function _reportGraceExpiry(deps, id, error) {
  const message = `planned restart grace expiry write failed for ${id}: ${error?.message || error}`;
  try {
    if (deps && typeof deps.report === 'function') deps.report(message);
    else console.error(`[machine-planned-restart] ${message}`);
  } catch { /* expected: a report-sink fault must not escape the expiry timer */ }
}

/**
 * Hand one verdict change to the registry's transition emitter, which broadcasts it to
 * every listener (lib/machine-registry.js `onHealthTransition`). INJECTED, never required: the
 * registry requires THIS module, so a require back would be a cycle the dependency lint refuses.
 * The three call sites below are the ones that write a ledger row here; a missing emitter (a unit
 * harness, or an older caller) degrades to no broadcast, never to a fault.
 */
function _emitHealthTransition(deps, id, from, to, cause, at) {
  const emit = deps && deps.emitHealthTransition;
  if (typeof emit !== 'function') return;
  try {
    emit({ instanceId: id, from, to, cause, at });
  } catch (error) {
    // REPORTED, never rethrown: a broadcast fault must not fail the hold's own write path (the
    // emitter itself already reports a listener fault and keeps going).
    try {
      if (typeof deps.report === 'function') deps.report(`health transition emit failed for ${id}: ${error?.message || error}`);
    } catch { /* expected: a report-sink fault must not escape here either */ }
  }
}

/** The open hold for a machine, or null. Exposed for the walk's own bookkeeping and for tests. */
function holdFor(instanceId) {
  return _holds.get(_key(instanceId)) || null;
}

/**
 * The probe walk's FIRST branch for one machine — the sweep's own way of CONSUMING a hold (a
 * hello and the hold's own timer are the other two).
 *
 *   probe ok, NEW process     -> the hold is dropped; 'reachable' (the walk's ordinary success path,
 *                                which also clears the miss streak). NEW = the probe's answering
 *                                incarnation differs from the hold's, OR either side is unknown.
 *   probe ok, SAME process    -> fell through to the grace check: the announcing process is
 *                                still draining, so its answering probe is not proof the box is back.
 *   !ok, inside the grace     -> 'restarting': the walk writes NOTHING, so a planned restart is not a
 *                                failure and not a sample
 *   !ok, past the grace       -> the hold is dropped and 'expired' is returned: the walk's ordinary
 *                                miss rules take over from lastSeenAt and its row is tagged
 *                                cause 'grace-expired'
 *
 * The contract is unchanged. The grace only means the hold may already be gone here — an expiry timer
 * that fired first leaves no hold, so the walk simply runs its ordinary rules.
 *
 * @returns {null|'reachable'|'restarting'|'expired'} null = no hold (today's walk, unchanged)
 */
function stepPlannedRestart(instanceId, probeOk, now, probeIncarnation = '') {
  const id = _key(instanceId);
  const held = _holds.get(id);
  if (!held) return null;
  if (probeOk) {
    // A success ends the hold ONLY when it is evidence of a NEW process. The announcing
    // process defers teardown ~300 ms before `process.exit`, and during that window the OLD process
    // still answers a probe — a success from the SAME incarnation the hold was entered against is that
    // draining process, not the box coming back, so it must NOT end the hold. Both sides must be known
    // for that to hold: when either incarnation is missing (an old peer without the field, or a hold
    // entered before this rule) the success ends the hold, exactly as it did before.
    const probeInc = String(probeIncarnation || '').trim();
    const heldInc = String(held.incarnation || '').trim();
    if (!(probeInc && heldInc && probeInc === heldInc)) {
      _clearHoldTimer(held);
      _holds.delete(id);
      return 'reachable';
    }
  }
  if (Number(now) - held.at < PLANNED_RESTART_GRACE_MS) return RESTARTING;
  _clearHoldTimer(held);
  _holds.delete(id);
  return 'expired';
}

/**
 * A fixed-key health histogram — every state the caller's list names is present and zeroed.
 * The literal maps this replaces (`{reachable: 0, unknown: 0, …}`) silently dropped a state the
 * moment one existed, which is exactly how a `restarting` box would have gone uncounted.
 */
function healthCounts(states) {
  return Object.fromEntries((Array.isArray(states) ? states : []).map((state) => [state, 0]));
}

/** The machines rollup the sync-status builder and the sweep result both serve. */
function summarizeHealth(machines, states, hubNetworkSuspect) {
  const summary = { count: machines.length, ...healthCounts(states), hubNetworkSuspect: !!hubNetworkSuspect };
  for (const machine of machines) {
    if (Object.prototype.hasOwnProperty.call(summary, machine.health)) summary[machine.health] += 1;
  }
  return summary;
}

/**
 * Note that a box announced a planned restart. IDEMPOTENT while a hold is open — the FIRST
 * `at` is kept, so a box that repeats the frame (or sends both the frame and the 1012 close) never
 * extends its own grace. A machine this hub does not know, or one the user disabled, is a no-op: the
 * hub has no verdict to hold and no row to write.
 *
 * A fire-and-forget caller (the link) must keep the returned promise's rejection REPORTed; the write
 * itself is the registry's owner write path, exactly what the probe walk uses.
 *
 * @param {object|null} machine the registry VIEW row (null = not registered here)
 * @param {string} source 'frame' | 'close-1012' (recorded on the hold, for the ledger's reader)
 * @param {{db?, now?, changed?, write?, healthTransitions?}} deps
 * @returns {Promise<{ok: boolean, entered: boolean}>}
 */
async function notePlannedRestart(machine, source, deps = {}) {
  const id = _key(machine && machine.instanceId);
  if (!id || machine.enabled === false) return { ok: false, entered: false };
  if (_holds.has(id)) return { ok: true, entered: false };
  // `deps.now` is the hub clock: a function (the registry's `_now` convention) or, for a caller that
  // already resolved one, a number. Anything else is the real clock.
  const at = Number(typeof deps.now === 'function' ? deps.now() : deps.now) || Date.now();
  const clear = deps.clearTimeoutFn || clearTimeout;
  const hold = { at, source: String(source || ''), incarnation: _holdIncarnation(id, deps), timer: null, clear };
  _holds.set(id, hold);
  // The hold's OWN bound. Armed ONCE per hold — the `_holds.has` return above means a repeated
  // announcement (the frame, then the 1012 close) never re-arms or extends it. unref'd: a pending
  // grace must never hold the process open.
  hold.timer = (deps.setTimeoutFn || setTimeout)(() => _expireHold(id, at, machine, deps), PLANNED_RESTART_GRACE_MS);
  if (hold.timer && typeof hold.timer.unref === 'function') hold.timer.unref();
  const from = String(machine.health || UNKNOWN);
  const next = { health: RESTARTING, healthDetail: PLANNED_RESTART_DETAIL, lastSeenAt: Number(machine.lastSeenAt || 0) || 0 };
  if (typeof deps.write === 'function') await deps.write(id, next);
  else await dispatchOwnerMutation(deps.db, 'recordMachineProbe', [id, next], 'machine registry planned restart');
  if (typeof deps.changed === 'function') deps.changed();
  // The ledger records VERDICT CHANGES. A row already persisted as `restarting` (a hub that
  // restarted mid-restart) is not a change, so re-entering the hold writes no second row.
  if (from !== RESTARTING) {
    recordHealthTransition(deps, id, from, RESTARTING, PLANNED_RESTART_DETAIL, at, 'planned-restart');
    _emitHealthTransition(deps, id, from, RESTARTING, 'planned-restart', at);
  }
  return { ok: true, entered: true };
}

/**
 * The hold's own expiry, fired by the timer notePlannedRestart armed. A hold dropped in the
 * meantime (a hello, a successful probe, _resetPlannedRestartsForTests) has a different `at`, so a
 * late fire is a no-op — the check is on the IDENTITY of the hold, not on its absence.
 *
 * The verdict is `unknown`: the evidence lapsed between the announcement and now ("Unknown != Dead"),
 * and the ordinary 2-miss/60 s walk owns any `unreachable` call from here.
 */
async function _expireHold(id, at, machine, deps = {}) {
  const held = _holds.get(id);
  if (!held || held.at !== at) return;
  _holds.delete(id); // the timer HAS fired: there is nothing left to clear
  try {
    const next = {
      health: UNKNOWN,
      healthDetail: PLANNED_RESTART_EXPIRED_DETAIL,
      lastSeenAt: Number((machine && machine.lastSeenAt) || 0) || 0,
    };
    if (typeof deps.write === 'function') await deps.write(id, next);
    else await dispatchOwnerMutation(deps.db, 'recordMachineProbe', [id, next], 'machine registry planned restart grace expired');
    if (typeof deps.changed === 'function') deps.changed();
    recordHealthTransition(deps, id, RESTARTING, UNKNOWN, PLANNED_RESTART_EXPIRED_DETAIL, at, 'grace-expired');
    _emitHealthTransition(deps, id, RESTARTING, UNKNOWN, 'grace-expired', at);
  } catch (error) {
    // REPORTED, never swallowed: the hold is already gone, so an unrecorded fault here is exactly
    // how a row stays `restarting` with nothing left to clear it.
    _reportGraceExpiry(deps, id, error);
  }
}

/**
 * The box's own `hello` on the link to it ends the hold. `hello` is a positive, authenticated
 * signal on the very path the forward uses, which is why it — and not a raw socket open — is the
 * evidence: a hub that dialled a dead port also sees an open, but only a live box sends this frame.
 *
 * Ends the hold when one is open OR when the persisted row still reads `restarting` (the hub itself
 * restarted mid-hold, the in-memory hold died with it). Any OTHER health writes NOTHING: the probe
 * sweep stays the only judge of reachable <-> unknown/unreachable.
 *
 * An OPEN hold is only ended by a hello carrying the identity of a NEW process. A hello
 * whose answering incarnation is the SAME as the hold's is the announcing process still draining — the
 * `POST /api/restart/ctm` route defers teardown before `process.exit`, and a reconnect or a
 * hub-bridge-hello-refresh resend on the open socket comes back from that very process — so the hold
 * (and the row, which stays `restarting`) is kept, bounded as ever by the grace. When either
 * side's incarnation is unknown (an old peer without the field) the hello ends the hold, exactly as
 * before this rule. The persisted-`restarting` branch is untouched: there is no hold identity to
 * compare, and a row left `restarting` by a peer's own restart is walked back on any hello.
 *
 * @param {object|null} machine the registry VIEW row (null = not registered here)
 * @param {{db?, now?, changed?, write?, healthTransitions?, incarnation?, incarnationLookup?}} deps
 * @returns {Promise<{ok: boolean, ended: boolean}>}
 */
async function notePlannedRestartEnded(machine, deps = {}) {
  const id = _key(machine && machine.instanceId);
  if (!id || machine.enabled === false) return { ok: false, ended: false };
  const held = _holds.get(id);
  const from = String(machine.health || UNKNOWN);
  if (!held && from !== RESTARTING) return { ok: true, ended: false };
  if (held) {
    // Same process -> NOT evidence of a new process -> keep the hold (the grace still bounds it).
    const helloInc = _holdIncarnation(id, deps);
    const heldInc = String(held.incarnation || '').trim();
    if (helloInc && heldInc && helloInc === heldInc) return { ok: true, ended: false };
    _clearHoldTimer(held);
    _holds.delete(id);
  }
  const at = Number(typeof deps.now === 'function' ? deps.now() : deps.now) || Date.now();
  const next = { health: REACHABLE, healthDetail: '', lastSeenAt: at };
  if (typeof deps.write === 'function') await deps.write(id, next);
  else await dispatchOwnerMutation(deps.db, 'recordMachineProbe', [id, next], 'machine registry planned restart ended');
  if (typeof deps.changed === 'function') deps.changed();
  recordHealthTransition(deps, id, from, REACHABLE, '', at, 'link-hello');
  _emitHealthTransition(deps, id, from, REACHABLE, 'link-hello', at);
  return { ok: true, ended: true };
}

/** Test seam: drop every hold (the module-state reset lib/machine-registry.js calls). */
function _resetPlannedRestartsForTests() {
  for (const hold of _holds.values()) _clearHoldTimer(hold);
  _holds.clear();
}

module.exports = {
  PLANNED_RESTART_GRACE_MS,
  PLANNED_RESTART_DETAIL,
  PLANNED_RESTART_EXPIRED_DETAIL,
  RESTARTING,
  holdFor,
  healthCounts,
  notePlannedRestart,
  notePlannedRestartEnded,
  stepPlannedRestart,
  summarizeHealth,
  _expireHold,
  _resetPlannedRestartsForTests,
};
