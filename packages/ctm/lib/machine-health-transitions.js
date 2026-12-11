'use strict';

// The
// hub's bounded machine-HEALTH transition ledger.
//
//   The hub appends one row to <dataDir>/machine-health-transitions.jsonl for every CHANGE of a
//        machine's `health` — from the probe sweep (and from the planned-restart
//        entry/exit). A sweep that moves only `lastSeenAt` or `healthDetail` writes NOTHING: the
//        ledger is a history of verdicts, not of samples.
//
// There is no new storage code: the row shape is the shared audit store's generic one
// ({machineId, at, ok, op, ...}, lib/hub-bridge-audit-store.js _absorbRow), so the existing
// bounded, single-generation-rotating, per-machine-indexed createAuditStore serves this ledger too.
// One lazily-created store per process; its `filePath` closure re-reads the
// CURRENT data dir, so a test that re-points the dir (or a data-dir migration) is honoured.
//
// This module exists on its own so lib/machine-registry.js does not grow past its size ceiling: the
// store singleton, its 1 MiB rotation and the row construction all live here, and the registry keeps
// only a one-line call site in the probe walk.

const path = require('node:path');
const { getDataDir } = require('./data-dir');
const { createAuditStore } = require('./hub-bridge-audit-store');
const { createErrorSink } = require('./error-sink');

// The ledger is smaller and quieter than the hub-bridge access log, so it rotates at 1 MiB
// (the shared store's production default is 4 MiB). On-disk ceiling is 2 × rotateBytes + one row.
const HEALTH_TRANSITIONS_ROTATE_BYTES = 1024 * 1024;

/** REPORT sink for a ledger append fault — a failed history write must never fail the sweep. */
const errorSink = createErrorSink({ name: 'machine-health-transitions' });

// ONE store for the process; null until the first append or read.
let _store = null;

/** The process-wide health-transition store (`<dataDir>/machine-health-transitions.jsonl`). */
function healthTransitions() {
  if (!_store) {
    _store = createAuditStore({
      filePath: () => path.join(getDataDir(), 'machine-health-transitions.jsonl'),
      now: () => Date.now(),
      rotateBytes: HEALTH_TRANSITIONS_ROTATE_BYTES,
    });
  }
  return _store;
}

/** Test seam: drop the singleton so the next call re-resolves the CURRENT data dir. */
function _resetHealthTransitionsForTests() {
  _store = null;
}

/**
 * Append ONE ledger row for a real health change. The store is the caller's
 * `deps.healthTransitions` when it supplies one (a test's store-like object), else the process
 * singleton.
 *
 * Deliberately fire-and-forget: the append queues on the store's chain and the caller never awaits
 * it inside the probe loop (a history write must not slow the sweep). `append` reports its own
 * faults best-effort; a rejection from a store-like object is REPORTed here rather than swallowed.
 *
 * @param {{healthTransitions?: {append: Function}}} deps probe/register deps (store injection seam)
 * @param {string} machineId  the box's minted instance id
 * @param {string} from       the previous verdict ('unknown' when the hub never held one)
 * @param {string} to         the new verdict
 * @param {string} [detail]   the standing detail that rides with `to`
 * @param {number} at         the hub clock stamp of the change
 * @param {string} [cause]    'probe' | 'planned-restart' | 'grace-expired' (the latter two come from the planned-restart path)
 */
function recordHealthTransition(deps, machineId, from, to, detail = '', at = 0, cause = 'probe') {
  const injected = deps && deps.healthTransitions;
  const store = (injected && typeof injected.append === 'function') ? injected : healthTransitions();
  if (!store || typeof store.append !== 'function') return;
  const row = {
    machineId: String(machineId || ''),
    at: Number(at) || 0,
    ok: to === 'reachable',
    op: 'health',
    from: from || 'unknown',
    to,
    detail: detail || '',
    cause,
  };
  try {
    const pending = store.append(row);
    // The real store's append never rejects (it is a best-effort sink by design); a store-like
    // object may, so its rejection is REPORTed, not left unhandled.
    if (pending && typeof pending.catch === 'function') {
      pending.catch((error) => errorSink.report('machine-health-transition', error));
    }
  } catch (error) {
    errorSink.report('machine-health-transition', error);
  }
}

module.exports = {
  HEALTH_TRANSITIONS_ROTATE_BYTES,
  healthTransitions,
  recordHealthTransition,
  _resetHealthTransitionsForTests,
};
