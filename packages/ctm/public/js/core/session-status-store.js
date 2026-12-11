'use strict';

// lib/session-status.js's
// projectSessionStatus() landed server-side (the FSM projection: {phase, activeFlags[]} per
// session), and the server half (server.js's _emitSessionStatusIfChanged) now
// pushes it as a {type:'session-status', sessionId, phase, activeFlags, changedAt} WS
// message whenever the projection actually changes. This module is the CLIENT half: the one
// place that holds "the latest projected status per session" and lets every consumer (the
// resume chip, the loading/degraded covers, a sidebar phase tag, ...) read it or subscribe to
// changes, instead of each consumer re-deriving its own guess from scattered flags.
//
// Same isomorphic dual node/browser export + reducer shape as resume-state.js: pure,
// no DOM/socket reads, so this is unit-testable in plain node and the browser gets the exact
// same code (index.html wires the WS dispatch's 'session-status' case to ingest(msg)).
//
// The session lifecycle is one explicit FSM: this store does NOT re-derive phase/flags from
// raw session fields — it only ever mirrors what the server's projectSessionStatus() already
// computed. Never race the server's projection with a second client-side guess.
(function initCtmSessionStatus(root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CTMSessionStatus = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildCtmSessionStatus() {
  function sameFlags(a, b) {
    if (a.length !== b.length) return false;
    const sortedA = a.slice().sort();
    const sortedB = b.slice().sort();
    for (let i = 0; i < sortedA.length; i += 1) {
      if (sortedA[i] !== sortedB[i]) return false;
    }
    return true;
  }

  function normalize(msg) {
    return {
      phase: String(msg?.phase || 'detached'),
      activeFlags: Array.isArray(msg?.activeFlags) ? msg.activeFlags.map(String) : [],
      changedAt: Number(msg?.changedAt) || Date.now(),
    };
  }

  /**
   * @param {{now?: () => number}} [options]
   */
  function createSessionStatusStore(options = {}) {
    const now = typeof options.now === 'function' ? options.now : () => Date.now();
    const projectStatus = typeof options.projectStatus === 'function' ? options.projectStatus : null;
    const onProjectionError = typeof options.onProjectionError === 'function'
      ? options.onProjectionError
      : () => {};
    const byId = new Map(); // sessionId -> {phase, activeFlags, changedAt}
    const listeners = new Set(); // (sessionId, status, prevStatus) => void

    /**
     * Apply an inbound {type:'session-status', ...} WS message. Returns true if it changed
     * the stored status (and therefore notified listeners), false for a no-op re-ingest (a
     * duplicate/stale push, or a message this store doesn't own).
     */
    function ingest(msg) {
      if (!msg || msg.type !== 'session-status') return false;
      const sessionId = String(msg.sessionId || '');
      if (!sessionId) return false;

      const status = normalize(msg);
      const prev = byId.get(sessionId) || null;
      if (prev && prev.phase === status.phase && sameFlags(prev.activeFlags, status.activeFlags)) {
        return false;
      }

      byId.set(sessionId, status);
      if (projectStatus) {
        try { projectStatus(sessionId, status, prev); }
        catch (error) { onProjectionError(error, { sessionId, status, prev }); }
      }
      for (const listener of listeners) {
        try {
          listener(sessionId, status, prev);
        } catch {
          // expected: one broken subscriber must never break the others or the store itself.
        }
      }
      return true;
    }

    /** @returns {{phase:string, activeFlags:string[], changedAt:number}|null} */
    function getStatus(sessionId) {
      return byId.get(String(sessionId || '')) || null;
    }

    /**
     * @param {(sessionId:string, status:object, prevStatus:object|null) => void} listener
     * @returns {() => void} unsubscribe
     */
    function onChange(listener) {
      if (typeof listener !== 'function') {
        throw new TypeError('CTMSessionStatus.onChange: listener must be a function');
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    }

    function removeSession(sessionId) {
      return byId.delete(String(sessionId || ''));
    }

    function size() {
      return byId.size;
    }

    return { ingest, getStatus, onChange, removeSession, size, now };
  }

  return { createSessionStatusStore };
});
