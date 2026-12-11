'use strict';
// Session state bus — the user-hook fan-out. It owns no verdict: session status is the ledger's
// (lib/session-status-ledger.js). The runtime feeds it ONE call per ledger transition
// (lib/status-hooks.js onLedgerTransition); it dedups by state and emits `statechange`, which
// server.js wires to the queue/lifecycle wakes and lib/status-hooks.js wires to the user's
// `.ctm-hooks.json` commands.
//
// States: idle | busy | waiting_input. Per session; the bus never touches PTY or DB.

const { EventEmitter } = require('events');
const { runOutsideRequestZone } = require('./main-db-census');

const VALID_STATES = new Set(['idle', 'busy', 'waiting_input']);

class SessionStateBus extends EventEmitter {
  constructor() {
    super();
    this._states = new Map(); // sessionId -> { state, since, providerId }
  }

  register(sessionId, providerId) {
    if (this._states.has(sessionId)) return;
    // No transition fired for register — consumers treat initial 'idle' as the baseline.
    this._states.set(sessionId, { state: 'idle', since: Date.now(), providerId: providerId || '' });
  }

  // One ledger transition -> at most one statechange (same state is a no-op).
  setState(sessionId, newState, meta = {}) {
    if (!VALID_STATES.has(newState)) return;
    let cur = this._states.get(sessionId);
    if (!cur) {
      cur = { state: 'idle', since: Date.now(), providerId: meta.providerId || '' };
      this._states.set(sessionId, cur);
    }
    if (cur.state === newState) return;
    const oldState = cur.state;
    cur.state = newState;
    cur.since = Date.now();
    if (meta.providerId) cur.providerId = meta.providerId;
    // statechange subscribers are fire-and-forget fan-out (user hooks, queue autosend, lifecycle
    // wakes), never part of an HTTP response. A ledger transition caused by a request (phone
    // approve/choice/send) would otherwise run them inside that request's AsyncLocalStorage zone,
    // misattributing their main-DB reads (and async continuations) to the request.
    const ev = { sessionId, oldState, newState, providerId: cur.providerId || '', ...meta };
    runOutsideRequestZone(() => this.emit('statechange', ev));
  }

  reset(sessionId) {
    this._states.delete(sessionId);
  }

  // Test/introspection helpers
  _size() { return this._states.size; }
  _all() { return Array.from(this._states.entries()); }
}

module.exports = { SessionStateBus, VALID_STATES };
