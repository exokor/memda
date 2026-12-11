'use strict';

// A
// hide->show round-trip within the grace window keeps the SAME geometry owner instead of
// revoking-then-reclaiming (reclaiming drives a PTY resize that invalidates the mirror
// fingerprint and forces a full activation reseed for content that never changed). This module
// is the pure-ish bookkeeping: timer functions are injected so tests can use fake timers
// instead of real setTimeout/Date.now, and it never touches session/geometry-lease state
// itself -- the caller's `onExecute` callback does that.
class GeometryRevokeGraceTracker {
  constructor({ graceMs = 15000, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.graceMs = graceMs;
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._pending = new Map(); // key -> { sessionId, clientId, reason, timer, deadline }
  }

  static key(sessionId, clientId) {
    return `${String(sessionId || '')}:${String(clientId || '')}`;
  }

  has(sessionId, clientId) {
    return this._pending.has(GeometryRevokeGraceTracker.key(sessionId, clientId));
  }

  size() {
    return this._pending.size;
  }

  // Schedules a deferred revoke, replacing (not stacking) any existing timer for this key.
  // `payload` is opaque (server.js stores the owning `ws` there) and is handed back verbatim.
  // `onExecute(sessionId, clientId, reason, payload, disposition)` fires when the grace window
  // elapses naturally (disposition 'executed-grace'). Always returns true.
  defer(sessionId, clientId, reason, payload, onExecute) {
    this.cancel(sessionId, clientId);
    const key = GeometryRevokeGraceTracker.key(sessionId, clientId);
    const timer = this._setTimer(() => {
      this._pending.delete(key);
      onExecute(sessionId, clientId, reason, payload, 'executed-grace');
    }, this.graceMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this._pending.set(key, {
      sessionId, clientId, reason, payload, timer, deadline: this._now() + this.graceMs,
    });
    return true;
  }

  // Clears a pending timer WITHOUT executing (e.g. the same owner re-showed/re-claimed before
  // grace elapsed). Returns the settled record (with `.reason`/`.payload`) on success, or null
  // if nothing was pending.
  cancel(sessionId, clientId) {
    const key = GeometryRevokeGraceTracker.key(sessionId, clientId);
    const pending = this._pending.get(key);
    if (!pending) return null;
    this._clearTimer(pending.timer);
    this._pending.delete(key);
    return pending;
  }

  // Executes a pending timer immediately -- a competing claim, a disconnect, or a PTY exit.
  // Returns the settled record on success (so the caller can read `.reason`), or null if
  // nothing was pending. `disposition` defaults to 'executed-preempt'; callers may pass a
  // different label (server.js still always fires the SAME onExecute contract).
  executeNow(sessionId, clientId, onExecute, disposition = 'executed-preempt') {
    const key = GeometryRevokeGraceTracker.key(sessionId, clientId);
    const pending = this._pending.get(key);
    if (!pending) return null;
    this._clearTimer(pending.timer);
    this._pending.delete(key);
    onExecute(sessionId, clientId, pending.reason, pending.payload, disposition);
    return pending;
  }

  // Every pending clientId key for a session (used for PTY-exit cleanup, which must settle
  // every viewer's pending grace for that session, not just one).
  clientIdsForSession(sessionId) {
    const prefix = `${String(sessionId || '')}:`;
    return Array.from(this._pending.keys())
      .filter((k) => k.startsWith(prefix))
      .map((k) => k.slice(prefix.length));
  }
}

// Decides how a NEW claim for a session settles an existing grace-deferred revoke for that
// session: the SAME clientId re-claiming just cancels the deferred revoke (the hidden owner is
// simply coming back -- ownership never actually moved). A DIFFERENT clientId is a genuine
// competing claim, so the deferred revoke must execute right now instead of being left to
// expire on its own timer (arbitration below still decides whether the NEW claim is accepted;
// this only settles the OLD deferred revoke). Returns null when there is no owner to settle
// against.
function graceClaimSettlement(pendingOwnerClientId, claimantClientId) {
  const owner = String(pendingOwnerClientId || '');
  if (!owner) return null;
  const claimant = String(claimantClientId || '');
  return owner === claimant ? 'cancelled' : 'executed-preempt';
}

module.exports = { GeometryRevokeGraceTracker, graceClaimSettlement };
