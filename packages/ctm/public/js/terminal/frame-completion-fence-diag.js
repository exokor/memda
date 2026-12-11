'use strict';

// REPORT-ONLY instrumentation for the state-sync frame-completion fence. Extracted out of
// runtime-18.js, which sits under the 1500-line file-size cap: nothing here changes control flow --
// every completion that is skipped today is still skipped, and every completion that runs today
// still runs. Loaded as a plain classic script BEFORE runtime-18.js (public/index.html), so these
// identifiers are globals at runtime-18.js's call sites; requireable from Node for unit tests
// (the terminal-projection-writer.js / state-sync-receipt-test-hook.js pattern).

// The client's box-owned / hub-mirror test: a session whose machine tag is non-empty is a hub
// mirror of a box session. sessionMachineFacts (public/js/core/session-commands.js:157) is the ONE
// reader of the hub-stamped machine fields; ReviewTarget.forSession (public/js/review-target.js:28)
// documents its meaning ('' = hub-local session, box instance id = mirror session). Guarded by
// typeof so a Node require (where the global is absent) never throws.
function _stateSyncSessionRelayed(s) {
  let machine = '';
  if (typeof sessionMachineFacts === 'function') {
    machine = sessionMachineFacts(s).machine;
  } else {
    const meta = (s && s.meta) || s || {};
    machine = meta.machine;
  }
  return String(machine || '').trim() !== '';
}

// Counts ONE fenced-out completion on the session and sends ONE client-diag per
// (session, reason, socketGeneration). Later occurrences of the same clause stay counts on the next
// deadline beacon (`fencedSinceLast`), so a chronic clause never becomes a per-frame beacon storm.
// `site` is 'writeFrame' | 'onRendered'; `lifetime` is the frozen object _captureStateSyncFrameLifetime
// returns. Returns the running count for the reason, or null when the lifetime is (still) current.
// Per-session fence state lives here, keyed by the session object, so no new client-session field
// is added (the stabilization ownership registry tracks every session field).
const _stateSyncFencedCountsBySession = new WeakMap();
const _stateSyncFencedBeaconsBySession = new WeakMap();

function _noteStateSyncFrameCompletionFenced(s, msg, site, lifetime) {
  if (!s || typeof s !== 'object') return null;
  const reason = lifetime && typeof lifetime.notCurrentReason === 'function'
    ? lifetime.notCurrentReason() : '';
  if (!reason) return null;
  let counts = _stateSyncFencedCountsBySession.get(s);
  if (!counts) { counts = {}; _stateSyncFencedCountsBySession.set(s, counts); }
  counts[reason] = (Number(counts[reason]) || 0) + 1;
  const socketGeneration = typeof state !== 'undefined' && state
    ? Number(state._socketGeneration || 0) : 0;
  let seen = _stateSyncFencedBeaconsBySession.get(s);
  if (!seen) { seen = new Set(); _stateSyncFencedBeaconsBySession.set(s, seen); }
  const key = reason + '@' + socketGeneration;
  if (!seen.has(key)) {
    seen.add(key);
    const compared = lifetime && typeof lifetime.compared === 'function'
      ? lifetime.compared(reason) : null;
    if (typeof send === 'function') {
      send({
        type: 'client-diag',
        id: s._id || String((msg && msg.id) || ''),
        event: 'frame-completion-fenced',
        details: {
          site: site,
          reason: reason,
          a: compared ? compared.a : null,
          b: compared ? compared.b : null,
          seq: Number((msg && msg.seq) || 0),
          frameType: String((msg && msg.type) || ''),
          relayed: _stateSyncSessionRelayed(s),
        },
      });
    }
  }
  return counts[reason];
}

// The next deadline beacon's `fencedSinceLast`: a copy of the session's fence counts, then reset to
// {} so each beacon reports only what happened since the previous one.
function _stateSyncTakeFencedCounts(s) {
  if (!s || typeof s !== 'object') return {};
  const counts = _stateSyncFencedCountsBySession.get(s);
  _stateSyncFencedCountsBySession.set(s, {});
  return counts ? Object.assign({}, counts) : {};
}

// The fence counts the session has accumulated, without resetting them (tests and diagnostics).
function _stateSyncPeekFencedCounts(s) {
  const counts = s && typeof s === 'object' ? _stateSyncFencedCountsBySession.get(s) : null;
  return counts ? Object.assign({}, counts) : {};
}

function _stateSyncNullOrNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// Xterm's write-buffer state, read through guarded private access from
// s.term._core._writeBuffer. Every absent / non-numeric field is null, never 0, and nothing is ever
// written back to the xterm object. The vendored WriteBuffer (public/js/vendor/xterm-6.0.0-ctm.js,
// module 3562) keeps _pendingData / _writeBuffer / _bufferOffset / _callbacks; it keeps NO boolean
// for "a timer is scheduled" (scheduling is a bare `setTimeout` with no stored handle), so
// writeScheduled is unobservable here and is reported as null rather than a derived guess.
function _stateSyncXtermWriteBufferProbe(term) {
  const wb = term && term._core ? term._core._writeBuffer : null;
  if (!wb || typeof wb !== 'object') {
    return { pendingData: null, bufferLength: null, bufferOffset: null, callbacks: null, writeScheduled: null };
  }
  return {
    pendingData: _stateSyncNullOrNumber(wb._pendingData),
    bufferLength: Array.isArray(wb._writeBuffer) ? wb._writeBuffer.length : null,
    bufferOffset: _stateSyncNullOrNumber(wb._bufferOffset),
    callbacks: Array.isArray(wb._callbacks) ? wb._callbacks.length : null,
    writeScheduled: null,
  };
}

// The frame-apply-pending-deadline beacon details (public/index.html _runWriterHealthSweep): the two
// fields it always carried plus the `fencedSinceLast` flag (taken and reset) and the xterm probe.
function _stateSyncApplyDeadlineDetails(s, applyStartedAt, decision) {
  return {
    applyPendingAgeMs: applyStartedAt ? Date.now() - applyStartedAt : 0,
    decision: decision,
    fencedSinceLast: _stateSyncTakeFencedCounts(s),
    xterm: _stateSyncXtermWriteBufferProbe(s && s.term),
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    _noteStateSyncFrameCompletionFenced: _noteStateSyncFrameCompletionFenced,
    _stateSyncTakeFencedCounts: _stateSyncTakeFencedCounts,
    _stateSyncPeekFencedCounts: _stateSyncPeekFencedCounts,
    _stateSyncApplyDeadlineDetails: _stateSyncApplyDeadlineDetails,
    _stateSyncXtermWriteBufferProbe: _stateSyncXtermWriteBufferProbe,
    _stateSyncSessionRelayed: _stateSyncSessionRelayed,
  };
}
