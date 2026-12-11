'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// CONFIRMATION TEST for the root cause. Every terminal-input freeze this year ended at the same
// dead end: a geometry claim was rejected, the client never learned the correct ownerGeneration, and
// because terminal input requires holding the lease, input stayed denied forever. Individual entry
// points into that dead end were patched one at a time and the freeze kept returning.
//
// The claim here is not "the code changed" — earlier fixes were pinned that way and still shipped a
// non-converging loop. The claim is "the two sides now CONVERGE". So this drives a closed loop with
// real code on both ends:
//
//   server reducer   : lib/terminal-geometry-claim.js reduceGeometryClaim   (real)
//   server refusal   : server.js _sendTerminalGeometryFenceAck              (real, extracted)
//   client handler   : public/index.html _onTerminalGeometryFenced          (real, extracted)
//
// and asserts the loop reaches an accepted claim. The companion assertion — that it does NOT
// converge when the refusal carries no ownerGeneration — is what makes this a regression test
// rather than a restatement of the implementation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { reduceGeometryClaim } = require('../lib/terminal-geometry-claim');

const root = path.join(__dirname, '..');
const serverSrc = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
const clientSrc = readDashboardClientSource(path.join(__dirname, '..'));

function extract(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist`);
  // Skip the parameter list before hunting for the body's opening brace — a default parameter such
  // as `input = {}` otherwise makes brace counting terminate on the parameter's own `}`.
  const parenStart = source.indexOf('(', start);
  let parenDepth = 0;
  let parenEnd = -1;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    if (source[i] === ')' && --parenDepth === 0) { parenEnd = i; break; }
  }
  assert.ok(parenEnd > 0, `${name} parameters must terminate`);
  const brace = source.indexOf('{', parenEnd);
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = brace; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    if (ch === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

// The real server-side refusal builder, wired to a stub socket so we can read the payload it sends.
function makeServerAck(session) {
  const sent = [];
  const context = {
    // server-state.js's accessor is the supported way to read a session (enforced by
    // bin/session-access-lint.js); the raw map is kept here only so this harness keeps working if
    // the accessor is swapped back.
    getSession: (id) => (id === session.id ? session : null),
    sessions: new Map([[session.id, session]]),
    _geometryLease: (current) => current?.geometryLease || null,
    _TERMINAL_GEOMETRY_FENCE_ACK_REASONS: new Set(['owner-generation-mismatch', 'owner-missing']),
    // _sendTerminalGeometryFenceAck now also stamps `retryable` via the real
    // lib function -- inject it so this vm-extracted slice still resolves the free variable.
    isGeometryRefusalRetryable: require('../lib/terminal-geometry-claim').isGeometryRefusalRetryable,
    _wsSend: (_ws, payload) => { sent.push(payload); },
  };
  vm.runInNewContext(
    `${extract(serverSrc, '_sendTerminalGeometryFenceAck')}; this.ack = _sendTerminalGeometryFenceAck;`,
    context,
  );
  return {
    sent,
    send: (reason) => context.ack({ readyState: 1, socketGeneration: 1 },
      { id: session.id, operation: 'resize', reason }),
  };
}

// The real client-side handler, wired to stub transport/session state so we can observe what it
// learns and whether it re-claims.
function makeClientHandler(sessionState) {
  const claims = [];
  const geometry = { ownerGeneration: Number(sessionState.ownerGeneration || 0) };
  const context = {
    state: { sessions: new Map([[sessionState._id, sessionState]]), activeTab: sessionState._id, _socketGeneration: 1 },
    Date: { now: () => context.__now },
    document: { visibilityState: 'visible' },
    isSessionVisibleInSplit: () => false,
    _sessionGeometrySnapshot: () => ({ ownerGeneration: geometry.ownerGeneration }),
    _sessionGeometryRuntimeFor: () => ({
      setLease: (lease) => { geometry.ownerGeneration = Number(lease.ownerGeneration) || 0; },
      setAccess: () => {},
    }),
    _voidGeometryLeaseBelief: () => true,
    send: () => {},
    _sendTerminalGeometryClaimV2: (s, id, intent) => {
      claims.push({ expectedOwnerGeneration: geometry.ownerGeneration, intent });
    },
    __now: 1787100000000,
  };
  vm.runInNewContext(
    `${extract(clientSrc, '_onTerminalGeometryFenced')}; this.onFenced = _onTerminalGeometryFenced;`,
    context,
  );
  return {
    claims,
    geometry,
    deliver: (msg, atMs) => { context.__now = atMs; context.onFenced(msg); },
  };
}

function runConvergenceLoop({ stripOwnerGeneration = false, rounds = 6 } = {}) {
  // Server: the lease is held by this very client at generation 7. Client: believes it holds 0.
  // This is the divergent signature this loop reproduces
  // (ownerGeneration:7!=0, leaseOwnerMatches:true).
  const lease = {
    protocolVersion: 2,
    clientId: 'client-a',
    socketGeneration: 1,
    ownerGeneration: 7,
    measurementId: 3,
    layoutEpoch: 1,
    cols: 193,
    rows: 44,
    claimedAtMs: 1,
    lastInteractionAtMs: 0,
  };
  const session = { id: 's1', geometryLease: lease, _ptyCols: 193, _ptyRows: 44 };
  const clientState = { _id: 's1', ownerGeneration: 0 };
  const serverAck = makeServerAck(session);
  const client = makeClientHandler(clientState);

  let now = 1787100000000;
  for (let round = 1; round <= rounds; round += 1) {
    const claim = {
      intent: 'activation',
      socketGeneration: 1,
      expectedOwnerGeneration: client.geometry.ownerGeneration,
      measurement: { measurementId: 4, layoutEpoch: 1, cols: 193, rows: 44 },
    };
    const result = reduceGeometryClaim(lease, {
      claimantId: 'client-a',
      claim,
      ownerIsLive: true,
      interactionAllowed: false,
      now,
    });
    if (result.disposition === 'accepted') return { converged: true, rounds: round };

    // Server refuses, and the client is told. Each round advances past the client's re-claim
    // debounce so the loop is testing convergence, not rate limiting.
    serverAck.send('owner-generation-mismatch');
    const payload = { ...serverAck.sent[serverAck.sent.length - 1] };
    if (stripOwnerGeneration) delete payload.ownerGeneration; // the pre-fix wire shape
    now += 2000;
    client.deliver(payload, now);
  }
  return {
    converged: false,
    rounds,
    clientGeneration: client.geometry.ownerGeneration,
    claimsMade: client.claims.length,
  };
}

test('the refusal carries the lease generation the client is missing', () => {
  const session = { id: 's1', geometryLease: { clientId: 'x', ownerGeneration: 7 }, _ptyCols: 193, _ptyRows: 44 };
  const ack = makeServerAck(session);
  ack.send('owner-generation-mismatch');
  const payload = ack.sent[0];
  assert.equal(payload.type, 'terminal-geometry-fenced');
  assert.equal(payload.ownerGeneration, 7, 'a refusal that teaches nothing cannot be converged on');
  assert.equal(payload.ptyCols, 193);
  assert.equal(payload.ptyRows, 44);
});

test('the client adopts the reported generation and re-claims with it', () => {
  const clientState = { _id: 's1', ownerGeneration: 0 };
  const client = makeClientHandler(clientState);
  client.deliver({ id: 's1', reason: 'owner-generation-mismatch', operation: 'resize', ownerGeneration: 7 },
    1787100000000);
  assert.equal(client.geometry.ownerGeneration, 7, 'the truth must be absorbed');
  assert.deepEqual(client.claims, [{ expectedOwnerGeneration: 7, intent: 'activation' }],
    'and acted on, or nothing changes');
});

// THE confirmation: the loop actually terminates.
test('a rejected claim converges instead of looping forever', () => {
  const out = runConvergenceLoop();
  assert.equal(out.converged, true,
    `expected convergence, got ${JSON.stringify(out)}`);
  assert.equal(out.rounds, 2, 'one refusal is enough to learn the truth; round 2 is accepted');
});

// The regression half: with the pre-fix wire shape (no ownerGeneration on the refusal) the client
// has nothing to learn and the loop never terminates. This is the freeze, reproduced.
test('without the generation on the refusal the loop never terminates — the freeze', () => {
  const out = runConvergenceLoop({ stripOwnerGeneration: true, rounds: 25 });
  assert.equal(out.converged, false, 'this is the dead end the fix removes');
  assert.equal(out.clientGeneration, 0, 'the client never learned anything');
  assert.equal(out.claimsMade, 0, 'and so never even re-claimed');
});

// Zero is the state a revoke leaves behind, and a `> 0` guard could never express it. An ownerless
// lease must be adoptable, or a session whose owner disconnected can never be typed into again.
test('an ownerless lease reports generation 0 and the client adopts it', () => {
  const session = { id: 's1', geometryLease: null, _ptyCols: 97, _ptyRows: 39 };
  const ack = makeServerAck(session);
  ack.send('owner-missing');
  assert.equal(ack.sent[0].ownerGeneration, 0);

  const clientState = { _id: 's1', ownerGeneration: 3 };
  const client = makeClientHandler(clientState);
  client.deliver(ack.sent[0], 1787100000000);
  assert.equal(client.geometry.ownerGeneration, 0, 'zero is a real answer');
  assert.deepEqual(client.claims, [{ expectedOwnerGeneration: 0, intent: 'activation' }]);

  // And generation 0 against an ownerless lease is exactly what reduceGeometryClaim accepts.
  const result = reduceGeometryClaim(null, {
    claimantId: 'client-a',
    claim: {
      intent: 'activation',
      socketGeneration: 1,
      expectedOwnerGeneration: 0,
      measurement: { measurementId: 1, layoutEpoch: 1, cols: 97, rows: 39 },
    },
    ownerIsLive: false,
    now: 1,
  });
  assert.equal(result.disposition, 'accepted');
  assert.equal(result.reason, 'owner-acquired');
  assert.equal(result.lease.ownerGeneration, 1);
});

test('a client already agreeing with the server does not re-claim', () => {
  const clientState = { _id: 's1', ownerGeneration: 7 };
  const client = makeClientHandler(clientState);
  client.deliver({ id: 's1', reason: 'grid-mismatch', operation: 'resize', ownerGeneration: 7 },
    1787100000000);
  assert.deepEqual(client.claims, [], 'nothing was learned, so re-claiming would just be noise');
});

test('re-claims are debounced so a standoff cannot become a claim storm', () => {
  const clientState = { _id: 's1', ownerGeneration: 0 };
  const client = makeClientHandler(clientState);
  const t0 = 1787100000000;
  client.deliver({ id: 's1', reason: 'owner-generation-mismatch', ownerGeneration: 7 }, t0);
  // A different generation arriving immediately is learned, but must not fire a second claim yet.
  client.deliver({ id: 's1', reason: 'owner-generation-mismatch', ownerGeneration: 8 }, t0 + 100);
  assert.equal(client.geometry.ownerGeneration, 8, 'still adopts the newest truth');
  assert.equal(client.claims.length, 1, 'but only one claim inside the debounce window');
  client.deliver({ id: 's1', reason: 'owner-generation-mismatch', ownerGeneration: 9 }, t0 + 1500);
  assert.equal(client.claims.length, 2, 'and resumes once the window passes');
});
