'use strict';

// ONE place that declares the Queue Builder draft-recovery globals a harness needs when
// it slices `saveQpDraft`, `loadQpDraftForSession`, `_handleQpDraftLoadFailure`,
// `syncQpDraftWithServerQueue`, `qpRevalidateStaleDraft`, `qpPutQueueDraft` or the
// `const qpDraftLifetime = ...` statement out of public/index.html.
//
// Those functions now reach for names the page declares at module scope — the two maps, the
// `qpDraftSaveFailed` set, the recovery-ladder functions and the pure helpers moved into
// js/queue-draft-recovery.js. A harness that installs one of them without these names dies with
// `ReferenceError: qpScheduleDraftRecovery is not defined` instead of testing anything, so every
// slicing harness takes its defaults from here and overrides only what it asserts on.
//
// Usage (defaults first, harness-specific keys after, so the literal wins):
//   const { createQpDraftRecoveryGlobals } = require('./helpers/qp-draft-recovery-stubs');
//   const context = vm.createContext({ ...createQpDraftRecoveryGlobals(), qpCurrentSession: 'session-a' });
//
// The returned maps/sets are FRESH per call and must be the ones the harness itself reads
// (`context.qpUnloadedSaveSnapshots`, `context.qpDraftRecovery`, `context.qpDraftSaveFailed`), since
// the sliced functions resolve them as globals.

const assert = require('node:assert/strict');
const QueueDraftRecovery = require('../../public/js/queue-draft-recovery');

// The page's own `qpDraftRecoveryRow` shape (index.html), so a harness that stubs the scheduler
// still reads the same row the copy table describes.
function qpDraftRecoveryRow(map, sessionId) {
  const row = map.get(sessionId);
  if (row) return row;
  const fresh = { attempt: 0, delayMs: 0, handle: null, seq: 0 };
  map.set(sessionId, fresh);
  return fresh;
}

// The page's `qpDraftRecoveryHint` (index.html), mirrored here for the harnesses that
// slice a copy site (`_handleQpDraftLoadFailure`, `qpReportQueueStateFailure`, `saveQpDraft`) without
// slicing the helper: the "N s" sentence only while the session really has a live recovery handle,
// otherwise the no-retry copy — never a page reload, which would drop the in-memory snapshot.
const NO_RETRY_HINT = 'Automatic retry is off because a Queue Builder script did not load. '
  + 'Close and reopen the Queue panel to retry.';

function qpDraftRecoveryHint(map, sessionId, armedHint) {
  const row = map.get(sessionId);
  if (!row || !row.handle) return NO_RETRY_HINT;
  const ms = Number(row.delayMs);
  return armedHint(Math.max(1, Math.ceil((Number.isFinite(ms) && ms > 0 ? ms : 2000) / 1000)));
}

// Returns the globals object. `overrides` is applied last, so a harness keeps its own behaviour.
function createQpDraftRecoveryGlobals(overrides = {}) {
  assert.ok(QueueDraftRecovery && typeof QueueDraftRecovery.delayMs === 'function',
    'js/queue-draft-recovery.js must expose the pure ladder helpers');
  const qpUnloadedSaveSnapshots = QueueDraftRecovery.createUnloadedSnapshotStore();
  const qpDraftRecovery = new Map();
  const qpDraftSaveFailed = new Set();
  const globals = {
    qpUnloadedSaveSnapshots,
    qpDraftRecovery,
    qpDraftSaveFailed,
    qpDraftFailureEpisodeActive: false,
    // The page destructures these off window.CTMQueueDraftRecovery; the real module is the same
    // code the page loads, so the defaults are the real helpers, not re-implementations.
    qpDraftRecoveryDelayMs: QueueDraftRecovery.delayMs,
    qpMergeUnloadedSnapshot: QueueDraftRecovery.mergeUnloadedSnapshot,
    qpLocalChangesSince: QueueDraftRecovery.localChangesSince,
    // The store every snapshot operation goes through — keyed by the private
    // owner's continuity signature plus the session id. Same code the page installs from
    // window.CTMQueueDraftRecovery, so a harness inspects it exactly as the page writes it.
    qpOwnerScopeSignature: QueueDraftRecovery.ownerScopeSignature,
    qpDraftRecoveryRow: sessionId => qpDraftRecoveryRow(qpDraftRecovery, sessionId),
    // The page's recovery timer rides the module's schedule/cancel. The defaults are
    // the real wrappers (Node's clock); a harness that drives the ladder injects its own fake clock.
    qpDraftRecoverySchedule: (fn, ms) => QueueDraftRecovery.schedule(fn, ms),
    qpDraftRecoveryCancel: handle => QueueDraftRecovery.cancel(handle),
    qpDraftRecoveryHint: (sessionId, armedHint) => qpDraftRecoveryHint(qpDraftRecovery, sessionId, armedHint),
    // No timer is armed by default: a harness that drives the ladder either installs the real
    // scheduler (banner test) or asserts on the copy alone.
    qpScheduleDraftRecovery: async () => false,
    qpCancelDraftRecovery: sessionId => {
      const row = qpDraftRecovery.get(sessionId);
      if (!row) return false;
      qpDraftRecovery.delete(sessionId);
      if (row.handle && typeof clearTimeout === 'function') clearTimeout(row.handle);
      return true;
    },
    qpScheduleDraftSaveRetry: async () => false,
    qpReportQueueStateFailure: async () => {},
    qpDraftFailureDetail: () => {},
  };
  return Object.assign(globals, overrides);
}

module.exports = { createQpDraftRecoveryGlobals, qpDraftRecoveryRow, qpDraftRecoveryHint, NO_RETRY_HINT };
