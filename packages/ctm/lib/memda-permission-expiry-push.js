'use strict';

// When a Memda coding turn ends (normally, by
// cancel, by orphan reap, or because the quiet watchdog killed it), CTM used
// to terminalize the open `approval_decisions` rows in the DATABASE ONLY. No
// message reached the browser, so the approval card and the WORK bar kept
// rendering armed Allow/Deny buttons for a permission that could never be
// answered. Every site that terminalizes those rows out from under a live
// turn must also push a truthful expiry to the browser and ask Memda to
// release its own in-memory park.
//
// Kept side-effect-free of ws/http specifics (broadcast/clearParked are
// injected) so the finally-path/orphan-reaper/watchdog decision is
// unit-testable without server.js's runtime graph — server.js has no
// module.exports and binds live listeners at require time (see
// lib/memda-turn-terminal.js's header for the same convention).
//
// NEVER send a synthetic denial here. The status is always 'expired' with a
// true reason — an unanswered approval resolves to Abort, never to a
// fabricated user verdict (Codex precedent).

// Builds one memda-permission-ack expiry frame per expired row. Matches the
// existing memda-permission-ack wire shape used by handleMemdaPermissionResponse
// / _broadcastMemdaPermissionReceipt in server.js — this does not invent a
// second ack protocol.
function buildPermissionExpiryFrames(sessionId, rows, reason) {
  const list = Array.isArray(rows) ? rows : [];
  return list.map((row) => ({
    type: 'memda-permission-ack',
    id: sessionId,
    permId: row.memda_request_id,
    status: 'expired',
    code: 'permission_run_closed',
    reason,
  }));
}

function isMemdaPermissionTurnLive(session, row = {}) {
  if (!session?.abortController) return false;
  const expectedRuntimeTurnId = String(row.runtime_turn_id || row.turn_id || '');
  return !expectedRuntimeTurnId
    || String(session._memdaRuntimeTurnId || '') === expectedRuntimeTurnId;
}

// Orchestrates one terminalization pass:
//   1. Expire the DB rows (db.expireOpenMemdaPermissions — returns the rows
//      it just terminalized via RETURNING, no second query).
//   2. Push one memda-permission-ack{status:'expired'} frame per row through
//      `broadcast` — best-effort, gated by `pushEnabled`.
//   3. Ask Memda to release its own in-memory park via `clearParked` — also
//      best-effort, gated by `clearEnabled`. A Memda-side failure (down,
//      unreachable, non-200) must never break CTM's own turn teardown; the
//      DB rows above are already CTM's source of truth for the browser card.
async function closeMemdaPermissionsForClosedRun({
  db,
  sessionId,
  turnId = '',
  requestId = '',
  terminalReason = 'turn_ended',
  ackReason = terminalReason,
  broadcast = null,
  clearParked = null,
  pushEnabled = true,
  clearEnabled = true,
  report = () => {},
} = {}) {
  const expireResult = await Promise.resolve(db.expireOpenMemdaPermissions({
    sessionId, turnId, requestId, terminalReason,
  }));
  const rows = Array.isArray(expireResult?.rows) ? expireResult.rows : [];
  if (pushEnabled && typeof broadcast === 'function' && rows.length) {
    const frames = buildPermissionExpiryFrames(sessionId, rows, ackReason);
    for (const frame of frames) {
      try { broadcast(frame); } catch (error) { report('broadcast', error); }
    }
  }
  let cleared = 0;
  let clearAttempted = false;
  if (clearEnabled && typeof clearParked === 'function') {
    clearAttempted = true;
    try {
      const result = await Promise.resolve(clearParked({ sessionId, reason: ackReason }));
      cleared = Number(result?.cleared || 0);
    } catch (error) {
      report('clear', error);
    }
  }
  return { rows, cleared, clearAttempted };
}

module.exports = {
  buildPermissionExpiryFrames,
  closeMemdaPermissionsForClosedRun,
  isMemdaPermissionTurnLive,
};
