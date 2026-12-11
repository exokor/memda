'use strict';

//
// the phone BORROWS the terminal's columns while its prompt card shows the pane.
//
// a borrow and not a geometry claim: the desktop client already fits its terminal
// to its own pane on every resize it sees, so a claim would fight it -- and the lease is single-slot
// with a CAS on `expectedOwnerGeneration`, so a phone claim would revoke the desktop's lease and
// latch its input read-only. Instead the server remembers the size it overrode
// (`restoreCols`/`restoreRows`) on the session and puts it back when the borrow ends . The
// geometry lease is never touched, so no revoke, no read-only latch and no CAS race.
//
// One borrow per session, held in `session._geometryBorrow`:
//   { deviceId, cols, restoreCols, restoreRows, startedAt, expiresAt, timer }
// The single writer of the PTY (`_applyPrimaryPtyResize`, server/parts/38-handle-client.js) asks
// `gate` as its FIRST statement; the borrow's own two writes pass through it by naming their
// site (`geometry-borrow`, `geometry-borrow-restore`) and every other caller is absorbed there.

const BORROW_TTL_MS = 30000; // The phone must renew within this window or the borrow ends.
const PHONE_COLS_MIN = 40;   // Below this the phone's own pane is unusable anyway.
const PHONE_COLS_MAX = 100;  // Above this a phone-width pane gains nothing.
const BORROW_SITE = 'geometry-borrow';
const RESTORE_SITE = 'geometry-borrow-restore';
// The borrow's own two resize sites: the ONLY callers of `_applyPrimaryPtyResize` the gate lets
// through while a borrow is held. Every other site is absorbed.
const OWN_SITES = new Set([BORROW_SITE, RESTORE_SITE]);
// The PTY is gone, so there is nothing to put back -- a resize would throw or be lost. The
// borrow state and its timer are still cleared, which is the whole point on this path.
const NO_RESIZE_REASONS = new Set(['session-exit', 'pty-gone', 'destroyed']);
// Reasons that mean a HUMAN just used the desktop terminal: the borrow restores for these
// reasons, and the borrowing device is remembered as preempted, so its next borrow is answered
// `geometry_borrow_preempted` instead of quietly taking the columns back.
const DESKTOP_REASONS = new Set(['desktop-input', 'interaction-claim']);

/** Pure: is `session` holding a borrow? Reads the marker only -- `end` owns PTY liveness. */
function isBorrowedSession(session) {
  return Boolean(session && session._geometryBorrow);
}

/** Pure: is `cols` a phone-width column count? */
function isPhoneCols(cols) {
  return Number.isInteger(cols) && cols >= PHONE_COLS_MIN && cols <= PHONE_COLS_MAX;
}

function createGeometryBorrow(deps = {}) {
  const applyPtyResize = typeof deps.applyPtyResize === 'function' ? deps.applyPtyResize : null;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const setTimer = typeof deps.setTimer === 'function' ? deps.setTimer : setTimeout;
  const clearTimer = typeof deps.clearTimer === 'function' ? deps.clearTimer : clearTimeout;
  const recordDiagnostic = typeof deps.recordDiagnostic === 'function' ? deps.recordDiagnostic : null;

  // The ONE diagnostic this module writes: `geometry-borrow` with `{ op, reason, cols, restoreCols }`.
  // It never carries screen text -- nothing on this path reads the terminal's contents at
  // all, only its dimensions.
  function _diagnostic(sessionId, op, reason, cols, restoreCols) {
    if (!recordDiagnostic) return;
    try {
      recordDiagnostic(sessionId, 'geometry-borrow', {
        op: String(op || ''), reason: String(reason || ''), cols: Number(cols) || 0, restoreCols: Number(restoreCols) || 0,
      });
    } catch { /* expected: a diagnostic write must never fail the borrow it reports */ }
  }

  function _refuse(code) {
    return { ok: false, error: String(code) };
  }

  function _dims(session) {
    return { cols: Math.max(0, Number(session?._ptyCols) || 0), rows: Math.max(0, Number(session?._ptyRows) || 0) };
  }

  // Answer shape. `borrow` is the (possibly just-cleared) borrow record; with none, the PTY's
  // own dims and a zero expiry are the honest answer.
  function _answer(outcome, session, borrow) {
    const dims = _dims(session);
    return {
      ok: true,
      outcome,
      cols: borrow ? Number(borrow.cols) : dims.cols,
      rows: dims.rows,
      restore_cols: borrow ? Number(borrow.restoreCols) : dims.cols,
      expires_at_ms: borrow ? Number(borrow.expiresAt || 0) : 0,
    };
  }

  // (Re)arm the TTL. A repeat borrow from the same device is a RENEWAL, so the deadline moves
  // and the old timer is cleared -- a renewal by definition must not fire at the old deadline.
  // `unref` so a held borrow never keeps the process (or a test runner) alive on its own.
  function _arm(session, sessionId, borrow) {
    borrow.expiresAt = Number(now()) + BORROW_TTL_MS;
    if (borrow.timer) clearTimer(borrow.timer);
    const timer = setTimer(() => { end(session, sessionId, 'ttl'); }, BORROW_TTL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    borrow.timer = timer;
    return borrow;
  }

  // The borrow write: `(borrowCols, session._ptyRows)` -- rows are never the phone's business.
  // Best effort: `_applyPrimaryPtyResize` answers false when the PTY raced exit, and a borrow that
  // cannot be written is reported by the answer's own cols, not by throwing into the relay.
  function _writeBorrow(session, sessionId, cols) {
    if (!applyPtyResize) return false;
    const rows = Math.max(0, Number(session._ptyRows) || 0);
    return applyPtyResize(session, sessionId, Number(cols), rows, { site: BORROW_SITE }) !== false;
  }

  // Stop holding: clear the timer, then the marker. The ONLY place `_geometryBorrow` is cleared, so
  // "restore exactly once" is decided by this one ordering.
  function _stop(session) {
    const held = session._geometryBorrow;
    if (held && held.timer) clearTimer(held.timer);
    session._geometryBorrow = null;
  }

  // `borrow`. A repeat from the holder renews; a borrow from a DIFFERENT device
  // replaces the holder and KEEPS the existing restore target -- the pane the server must go
  // back to is still the desktop's, not the previous phone's borrowed width. A request at or above
  // the PTY's own width is `not_borrowed` and writes nothing.
  function borrow(session, sessionId, { deviceId, cols } = {}) {
    if (!session) return _refuse('session_not_found');
    const id = String(deviceId || '');
    if (!isPhoneCols(cols)) return _refuse('geometry_invalid');
    // This device was preempted by desktop use. It must release and borrow again from a fresh
    // read; its own `release` retires the marker at once (:168).
    //
    // The marker is BOUNDED by the SAME borrow TTL -- no new number, and no new state shape
    // (`_geometryBorrowPreemptedFor` stays the device id; `_geometryBorrowPreemptedAt` carries the
    // time). A phone tab that is killed or reloaded while preempted never sends that release, so an
    // unbounded marker would refuse its next borrow FOREVER (until a server restart) and draw the first
    // panel after the reload at the desktop's width -- a user-reported symptom. Past the TTL the
    // marker is stale, so it is dropped here and this borrow is treated as fresh. A marker with no
    // readable time (`|| 0`) is treated the same way: never refuse forever.
    if (session._geometryBorrowPreemptedFor && String(session._geometryBorrowPreemptedFor) === id) {
      const preemptedAt = Number(session._geometryBorrowPreemptedAt) || 0;
      if (Number(now()) - preemptedAt < BORROW_TTL_MS) {
        _diagnostic(sessionId, 'borrow', 'preempted', cols, _dims(session).cols);
        return _refuse('geometry_borrow_preempted');
      }
      session._geometryBorrowPreemptedFor = null;
      session._geometryBorrowPreemptedAt = 0;
    }
    const held = session._geometryBorrow;
    if (held) {
      if (held.deviceId === id) {
        _arm(session, sessionId, held);
        _diagnostic(sessionId, 'renew', 'renewed', held.cols, held.restoreCols);
        return _answer('renewed', session, held);
      }
      held.deviceId = id;
      held.cols = Number(cols);
      held.startedAt = Number(now());
      _arm(session, sessionId, held);
      _writeBorrow(session, sessionId, held.cols);
      _diagnostic(sessionId, 'borrow', 'borrowed', held.cols, held.restoreCols);
      return _answer('borrowed', session, held);
    }
    const dims = _dims(session);
    if (!(Number(cols) < dims.cols)) {
      _diagnostic(sessionId, 'borrow', 'not_borrowed', cols, dims.cols);
      return _answer('not_borrowed', session, null);
    }
    const next = {
      deviceId: id, cols: Number(cols), restoreCols: dims.cols, restoreRows: dims.rows,
      startedAt: Number(now()), expiresAt: 0, timer: null,
    };
    session._geometryBorrow = next;
    _arm(session, sessionId, next);
    _writeBorrow(session, sessionId, next.cols);
    _diagnostic(sessionId, 'borrow', 'borrowed', next.cols, next.restoreCols);
    return _answer('borrowed', session, next);
  }

  // `release`. IDEMPOTENT: a release of a borrow that is already gone is a success, not an
  // error. Only the holder may release it -- a non-holder is refused without disturbing the
  // borrow. The preempted marker belongs to THIS device, so its own release retires it --
  // immediately, whatever the clock says; only the tab that never sends one waits out the TTL.
  function release(session, sessionId, { deviceId, reason } = {}) {
    if (!session) return _refuse('session_not_found');
    const id = String(deviceId || '');
    const held = session._geometryBorrow;
    if (held && held.deviceId !== id) return _refuse('geometry_borrow_not_holder');
    if (session._geometryBorrowPreemptedFor && String(session._geometryBorrowPreemptedFor) === id) {
      session._geometryBorrowPreemptedFor = null;
      session._geometryBorrowPreemptedAt = 0;
    }
    if (!held) return _answer('released', session, null);
    end(session, sessionId, String(reason || 'release'));
    return _answer('released', session, null);
  }

  // The ONE end. The restore goes through the same single writer, named
  // `geometry-borrow-restore` so the gate passes it, exactly ONCE -- the marker is cleared BEFORE the
  // write, so even a re-entrant caller cannot produce a second restore. Exit paths clear the
  // marker and write nothing.
  function end(session, sessionId, reason) {
    if (!session) return _refuse('session_not_found');
    const held = session._geometryBorrow;
    const why = String(reason || 'ended');
    if (!held) {
      const dims = _dims(session);
      return { ok: true, outcome: 'released', restored: false, cols: dims.cols, rows: dims.rows, restore_cols: dims.cols, expires_at_ms: 0 };
    }
    const borrowedCols = Number(held.cols);
    const restoreCols = Math.max(0, Number(held.restoreCols) || 0);
    const restoreRows = Math.max(0, Number(held.restoreRows) || 0);
    const deviceId = String(held.deviceId || '');
    // Liveness is checked BEFORE the marker goes, so a dead PTY is reported honestly (no
    // resize) while a live one on a non-exit reason still restores.
    const ptyAlive = Boolean(session.ptyProcess);
    _stop(session);
    // A desktop reason marks THIS device as preempted, and stamps WHEN -- the marker is bounded
    // by BORROW_TTL_MS in `borrow()`, so a tab that never sends its release stops being refused after
    // one TTL instead of forever.
    if (DESKTOP_REASONS.has(why)) {
      session._geometryBorrowPreemptedFor = deviceId;
      session._geometryBorrowPreemptedAt = Number(now());
    }
    let restored = false;
    if (ptyAlive && !NO_RESIZE_REASONS.has(why) && applyPtyResize) {
      restored = applyPtyResize(session, sessionId, restoreCols, restoreRows, { site: RESTORE_SITE }) !== false;
    }
    _diagnostic(sessionId, 'end', why, borrowedCols, restoreCols);
    const dims = _dims(session);
    return { ok: true, outcome: 'released', restored, cols: dims.cols, rows: dims.rows, restore_cols: restoreCols, expires_at_ms: 0 };
  }

  // The borrow's choke point, asked by `_applyPrimaryPtyResize` as its FIRST statement. True
  // means "the caller must not resize". A caller that is not one of the borrow's own two sites has
  // its `(cols, rows)` recorded as the restore target instead -- the pane the server must return to
  // -- EXCEPT when it names exactly the borrowed cols: that is the desktop echoing back the width it
  // can see, and adopting it would make the borrow "restore" to its own borrowed width.
  function gate(session, sessionId, cols, rows, site) {
    if (!session) return false;
    const held = session._geometryBorrow;
    if (!held) return false;
    if (OWN_SITES.has(String(site || ''))) return false;
    if (Number(cols) !== Number(held.cols)) {
      held.restoreCols = Number(cols);
      held.restoreRows = Number(rows);
      // `cols` is the caller's REQUESTED width (what the absorbed write asked for); `held.restoreCols`
      // is the target we just recorded. Same number on this path, but the row must say which is which.
      _diagnostic(sessionId, 'gate', String(site || ''), cols, held.restoreCols);
    }
    return true;
  }

  function isBorrowed(session) {
    return isBorrowedSession(session);
  }

  return { borrow, release, end, gate, isBorrowed };
}

module.exports = {
  createGeometryBorrow,
  isBorrowedSession,
  isPhoneCols,
  BORROW_TTL_MS,
  PHONE_COLS_MIN,
  PHONE_COLS_MAX,
  BORROW_SITE,
  RESTORE_SITE,
};
