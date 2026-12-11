'use strict';

// A v2 socket's OWN keyframe-req
// must key its recovery admission to the surface epoch it was actually delivered, the same way
// the NACK path (lib/ws/state-sync.js handleNack) already does -- otherwise a baseline-class
// recovery via keyframe-req is keyed at 0 and can mismatch the admission ledger's expectedEpoch.
// Drives the REAL lib/ws/state-sync.js handleKeyframeReq (see tests/state-sync-nack-telemetry
// .test.js for why server.js/live sockets are never required in these tests).

const assert = require('node:assert/strict');
const test = require('node:test');

const stateSync = require('../lib/ws/state-sync');

function makeDeps(overrides = {}) {
  return {
    CTM_VISIBILITY_TRANSPORT_ENABLED: false,
    _resolveClientVisibility: () => 'visible',
    _subscribeStateSyncClient: () => {},
    _ackStallHealState: new Map(),
    _noteKeyframeReqDropped: () => {},
    _impliedView: () => {},
    _sendKeyframeNack: () => {},
    FRAME_PROTOCOL_V2: 'v2',
    isV2ContentRecoveryConsumed: () => false,
    _requestKeyframeGrant: () => {},
    recordSessionDiagnostic: () => {},
    ...overrides,
  };
}

function makeCtx({ getSession = () => ({ id: 's1' }), frameProtocol } = {}) {
  return {
    ws: {
      clientId: 'client-a',
      socketGeneration: 1,
      frameProtocol,
      _lastFrameSurfaceEpochBySession: new Map([['s1', 42]]),
    },
    getSession,
  };
}

test('a v2 socket keyframe-req passes the delivered surface epoch as contentRecoveryEpoch', () => {
  const grants = [];
  stateSync.configure(makeDeps({
    _requestKeyframeGrant: (ws, sessionId, opts) => grants.push({ ws, sessionId, opts }),
  }));
  const ctx = makeCtx({ frameProtocol: 'v2' });
  stateSync.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-1' });
  assert.equal(grants.length, 1);
  assert.equal(grants[0].opts.contentRecoveryEpoch, 42, 'v2 socket -> the delivered surface epoch');
});

test('a non-v2 (legacy) socket keeps contentRecoveryEpoch at 0 -- byte-identical baseline', () => {
  const grants = [];
  stateSync.configure(makeDeps({
    _requestKeyframeGrant: (ws, sessionId, opts) => grants.push({ ws, sessionId, opts }),
  }));
  const ctx = makeCtx({ frameProtocol: 'v1' });
  stateSync.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-2' });
  assert.equal(grants.length, 1);
  assert.equal(grants[0].opts.contentRecoveryEpoch, 0);
});

// A client whose clientVisibility record already says
// 'hidden' still gets its keyframe-req relayed -- the visibility refusal + the
// client-hidden NACK that used to gate this.
test('a keyframe-req from a client whose clientVisibility record says hidden is still relayed, never NACKed', () => {
  const grants = [];
  const nacks = [];
  stateSync.configure(makeDeps({
    _requestKeyframeGrant: (ws, sessionId, opts) => grants.push({ ws, sessionId, opts }),
    _sendKeyframeNack: (...args) => nacks.push(args),
  }));
  const ctx = makeCtx({ frameProtocol: 'v1' });
  ctx.ws.clientVisibility = { state: 'hidden', since: 0, source: 'test' };
  stateSync.handleKeyframeReq(ctx, { id: 's1', requestToken: 'tok-hidden' });
  assert.equal(grants.length, 1, 'a hidden client is still granted its keyframe relay');
  assert.equal(grants[0].sessionId, 's1');
  assert.equal(nacks.length, 0, 'no NACK message type exists in this path any more');
});

// A target socket that is gone (unknown session from
// the fan-out's perspective) still never NACKs -- handleKeyframeReq's own unknown-session branch
// is a diagnostic + return, and the whole-frame target-mismatch/subscribed-miss case (server.js's
// separate code path, tested structurally in tests/state-sync-frame-fanout.test.js and
// tests/state-sync-frame-fanout-undeliverable.test.js) uses the EXISTING detach notification
// instead. Here: handleKeyframeReq's own unknown-session case never calls _requestKeyframeGrant
// or _sendKeyframeNack.
test('an unknown session never relays and never NACKs (the only other non-relay case, besides a closed socket)', () => {
  const grants = [];
  const nacks = [];
  const dropped = [];
  stateSync.configure(makeDeps({
    _requestKeyframeGrant: (ws, sessionId, opts) => grants.push({ ws, sessionId, opts }),
    _sendKeyframeNack: (...args) => nacks.push(args),
    _noteKeyframeReqDropped: (...args) => dropped.push(args),
  }));
  const ctx = makeCtx({ getSession: () => null, frameProtocol: 'v1' });
  stateSync.handleKeyframeReq(ctx, { id: 'unknown-session', requestToken: 'tok-gone' });
  assert.equal(grants.length, 0, 'no relay for an unknown session');
  assert.equal(nacks.length, 0, 'no NACK -- diagnostic only');
  assert.equal(dropped.length, 1, 'the drop is still diagnosed');
});
