'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const { decideTerminalInput } = require('../public/js/terminal-input-policy');

const REQUIRED_FLAGS = [
  'socketReady',
  'helloAccepted',
  'routeLive',
  'ptyAlive',
  'readOnly',
];

function expectedDecision({ socketReady, helloAccepted, routeLive, ptyAlive, readOnly }) {
  if (!socketReady || !helloAccepted) return { allowed: false, reason: 'transport-unavailable' };
  if (!routeLive || !ptyAlive) return { allowed: false, reason: 'pty-unavailable' };
  if (readOnly) return { allowed: false, reason: 'read-only' };
  return { allowed: true, reason: null };
}

function everyRequiredState(callback) {
  for (let bits = 0; bits < (1 << REQUIRED_FLAGS.length); bits += 1) {
    const state = Object.fromEntries(REQUIRED_FLAGS.map((name, index) => [name, Boolean(bits & (1 << index))]));
    callback(state);
  }
}

test('decideTerminalInput exhaustively implements the five-gate precedence truth table', () => {
  everyRequiredState((state) => {
    assert.deepEqual(decideTerminalInput(state), expectedDecision(state), JSON.stringify(state));
  });
});

test('transport rejection takes precedence over PTY and read-only rejection', () => {
  assert.deepEqual(decideTerminalInput({
    socketReady: false, helloAccepted: true, routeLive: false, ptyAlive: false, readOnly: true,
  }), { allowed: false, reason: 'transport-unavailable' });
  assert.deepEqual(decideTerminalInput({
    socketReady: true, helloAccepted: false, routeLive: false, ptyAlive: false, readOnly: true,
  }), { allowed: false, reason: 'transport-unavailable' });
});

// Inside an UNANNOUNCED drop's 1,000 ms grace the transport refusal becomes the
// same bounded HOLD verdict as the route-pending branch (runtime-10.js buffers and flushes it), so a
// blip under a second costs the reader nothing. A planned restart never holds -- its grace has already
// ended at the instant it starts -- so its refusal, and the five-fact truth table, are unchanged.
test('an unannounced drop inside its grace is held; a planned restart is refused', () => {
  const dropped = { socketReady: false, helloAccepted: false, routeLive: false, ptyAlive: true, readOnly: false };
  assert.deepEqual(decideTerminalInput({ ...dropped, transportReason: 'connection-lost', now: 1_500, graceUntil: 2_000 }),
    { allowed: true, reason: null, hold: true });
  assert.deepEqual(decideTerminalInput({ ...dropped, transportReason: 'connection-lost', now: 2_000, graceUntil: 2_000 }),
    { allowed: false, reason: 'transport-unavailable' }, 'the refusal is back the instant the grace ends');
  assert.deepEqual(decideTerminalInput({ ...dropped, transportReason: 'planned-restart', now: 10, graceUntil: 10 }),
    { allowed: false, reason: 'transport-unavailable' });
  assert.deepEqual(decideTerminalInput(dropped), { allowed: false, reason: 'transport-unavailable' },
    'with no cause recorded the decision is exactly the five-fact one');
});

test('PTY rejection takes precedence over read-only rejection once transport is healthy', () => {
  assert.deepEqual(decideTerminalInput({
    socketReady: true, helloAccepted: true, routeLive: false, ptyAlive: true, readOnly: true,
  }), { allowed: false, reason: 'pty-unavailable' });
  assert.deepEqual(decideTerminalInput({
    socketReady: true, helloAccepted: true, routeLive: true, ptyAlive: false, readOnly: true,
  }), { allowed: false, reason: 'pty-unavailable' });
});

test('unrelated session phase, renderer, recovery, and arbitrary fields cannot change the decision', () => {
  const ignoredFields = [
    'activationPhase', 'stateSyncGap', 'projectionGeneration', 'rendererMode',
    'geometryLease', 'reconnectManifest', 'cover', 'paintObligation', 'anythingElse',
  ];

  everyRequiredState((state) => {
    const baseline = decideTerminalInput(state);
    for (const field of ignoredFields) {
      const altered = { ...state, [field]: { nested: [field, Math.random()] } };
      assert.deepEqual(decideTerminalInput(altered), baseline, `${field} changed ${JSON.stringify(state)}`);
    }
    assert.deepEqual(decideTerminalInput({
      ...state,
      activationPhase: 'resuming', stateSyncGap: true, projectionGeneration: 99,
      rendererMode: 'reduced-graphics', geometryLease: 'stale', reconnectManifest: null,
      cover: 'visible', paintObligation: 'overdue', unknown: Symbol('ignored'),
    }), baseline, `combined unrelated state changed ${JSON.stringify(state)}`);
  });
});

test('CommonJS and browser UMD exports expose only the pure decision function', () => {
  assert.equal(typeof decideTerminalInput, 'function');
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-input-policy.js'), 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'terminal-input-policy.js' });
  assert.equal(typeof sandbox.CtmTerminalInputPolicy.decideTerminalInput, 'function');
  const browserDecision = sandbox.CtmTerminalInputPolicy.decideTerminalInput({
    socketReady: true, helloAccepted: true, routeLive: true, ptyAlive: true, readOnly: false,
  });
  assert.equal(browserDecision.allowed, true);
  assert.equal(browserDecision.reason, null);
});

test('raw terminal ownership delegates to the five-fact policy and uses server-confirmed current-socket route evidence', () => {
  const source = readDashboardClientSource(path.join(__dirname, '..'));
  const ownership = extractFunctionSource(source, '_terminalInputOwnershipForSession').text;
  assert.match(ownership, /CtmTerminalInputPolicy\?\.decideTerminalInput/,
    'the production ownership projection must call the shared pure policy');
  assert.match(ownership, /_stateSyncLastReceivedSeq/,
    'a protocol frame receipt confirms the server has routed this session on this socket');
  assert.match(ownership, /_stateSyncSequenceSocketGeneration/,
    'the route receipt must be fenced to the current socket generation');
  assert.doesNotMatch(ownership, /bootstrapAwaitingReady|!bootstrapAwaitingReady/,
    'visual bootstrap progress must never veto an already-live route');
  assert.doesNotMatch(ownership, /_subscribedSessionIds\.has\(id\)/,
    'send-success subscription bookkeeping is optimistic and must not authorize PTY bytes');

  for (const forbidden of [
    'lastRenderedFrameGeneration', '_terminalGeometry', 'geometryLease',
    'activationPhase', 'stateSyncGap', 'projectInputOwnership', 'reconnectManifest',
    'renderDegraded', 'paint', 'snapshot', 'cover',
  ]) {
    assert.equal(ownership.includes(forbidden), false,
      `raw byte ownership must not depend on render/lifecycle fact: ${forbidden}`);
  }
});

test('the client send path never queues or replays terminal bytes for wake/render work', () => {
  const source = readDashboardClientSource(path.join(__dirname, '..'));
  const send = extractFunctionSource(source, 'send').text;

  assert.equal(/AwayWake|wakeInputQueue|queueWakeInput|inputLocked/.test(send), false,
    'raw terminal input is governed only by transport and route policy, never wake paint state');
  assert.equal(/wakeInputQueue|queueWakeInput|wakeInputLock|WAKE_INPUT_LOCK_TIMEOUT_MS|_sendQueue|_drainSendQueue/.test(source), false,
    'the production client contains no wake or disconnected raw-input replay machinery');
});

test('bootstrap rendering does not veto input once its current-socket route is live', () => {
  const source = readDashboardClientSource(path.join(__dirname, '..'));
  const ownership = extractFunctionSource(source, '_terminalInputOwnershipForSession').text;
  const context = {
    state: { _socketGeneration: 7, ws: { readyState: 1, _ctmHelloReceived: true } },
    window: { CtmTerminalInputPolicy: { decideTerminalInput } },
  };
  vm.createContext(context);
  vm.runInContext(`${ownership}; this.ownership = _terminalInputOwnershipForSession;`, context);
  const session = {
    _id: 'bootstrap-session', _exited: false, _viewerRole: 'primary',
    _terminalBootstrapPending: true,
    _terminalRouteBootstrapSocketGeneration: 7,
    _stateSyncSequenceSocketGeneration: 7,
    _stateSyncLastReceivedSeq: 9,
  };
  const beforeReady = context.ownership(session, {});
  assert.equal(beforeReady.rawTerminalInputEnabled, true);
  assert.equal(beforeReady.blockerCode, null);
  session._terminalBootstrapPending = false;
  assert.equal(context.ownership(session, {}).rawTerminalInputEnabled, true,
    'projection completion does not change independent input authority');
});

// This pins the
// contract that tests/reset-red-specs-input-lock-retired.test.js retires the
// state-sync-gap lock onto -- the live blocker ladder of `_terminalInputOwnershipForSession`
// (public/js/terminal/runtime-12.js:1044-1085), DOM-free via the same function-slice + vm
// pattern used above in this file.
test('_terminalInputOwnershipForSession blocker ladder: route_unavailable, allowed, read_only, pty_dead, and independent promptActionEnabled', () => {
  const source = readDashboardClientSource(path.join(__dirname, '..'));
  const ownership = extractFunctionSource(source, '_terminalInputOwnershipForSession').text;
  const context = {
    state: { _socketGeneration: 3, ws: { readyState: 1, _ctmHelloReceived: true } },
    window: { CtmTerminalInputPolicy: { decideTerminalInput } },
  };
  vm.createContext(context);
  vm.runInContext(`${ownership}; this.ownership = _terminalInputOwnershipForSession;`, context);

  // No state-sync seq and no bootstrap gen recorded on this socket generation -> route not
  // confirmed and not bootstrapped -> route_unavailable, raw input refused.
  const noRoute = {
    _id: 'sess-a', _exited: false, _viewerRole: 'primary',
  };
  const noRouteResult = context.ownership(noRoute, {});
  assert.equal(noRouteResult.rawTerminalInputEnabled, false);
  assert.equal(noRouteResult.blockerCode, 'route_unavailable');

  // Bootstrap generation matches the current socket generation -> routeBootstrapped -> allowed.
  const bootstrapped = {
    _id: 'sess-b', _exited: false, _viewerRole: 'primary',
    _terminalRouteBootstrapSocketGeneration: 3,
  };
  const bootstrappedResult = context.ownership(bootstrapped, {});
  assert.equal(bootstrappedResult.rawTerminalInputEnabled, true);
  assert.equal(bootstrappedResult.blockerCode, null);

  // A secondary (read-only) viewer is refused even with a live route.
  const secondary = {
    _id: 'sess-c', _exited: false, _viewerRole: 'secondary',
    _terminalRouteBootstrapSocketGeneration: 3,
  };
  const secondaryResult = context.ownership(secondary, {});
  assert.equal(secondaryResult.rawTerminalInputEnabled, false);
  assert.equal(secondaryResult.blockerCode, 'read_only');

  // An exited PTY is refused even with a live route and primary role.
  const exited = {
    _id: 'sess-d', _exited: true, _viewerRole: 'primary',
    _terminalRouteBootstrapSocketGeneration: 3,
  };
  const exitedResult = context.ownership(exited, {});
  assert.equal(exitedResult.rawTerminalInputEnabled, false);
  assert.equal(exitedResult.blockerCode, 'pty_dead');

  // promptActionEnabled follows resumeState.promptInputEnabled independently of the raw
  // terminal-byte decision: true while raw input is refused, false while raw input is allowed.
  const refusedButPromptable = context.ownership(noRoute, { promptInputEnabled: true });
  assert.equal(refusedButPromptable.rawTerminalInputEnabled, false);
  assert.equal(refusedButPromptable.promptActionEnabled, true);

  const allowedButNotPromptable = context.ownership(bootstrapped, { promptInputEnabled: false });
  assert.equal(allowedButNotPromptable.rawTerminalInputEnabled, true);
  assert.equal(allowedButNotPromptable.promptActionEnabled, false);
});

// The SAME projection must carry an unannounced drop's 1 s transport grace.
// Without reading the transport facts, this decider answered `transport-unavailable` for a keystroke
// typed mid-drop; `_syncTerminalInputOwnership` then set
// `disableStdin = true`, xterm stopped emitting `onData`, and runtime-10.js's bounded hold was
// unreachable -- the keystroke was silently LOST instead of held and flushed in order.
test('_terminalInputOwnershipForSession projects the transport grace as the bounded hold, not the refusal', () => {
  const source = readDashboardClientSource(path.join(__dirname, '..'));
  const ownership = extractFunctionSource(source, '_terminalInputOwnershipForSession').text;

  function project(stateExtra, ws, session) {
    const context = {
      state: { _socketGeneration: 5, ws: ws || { readyState: 3, _ctmHelloReceived: false }, ...stateExtra },
      window: { CtmTerminalInputPolicy: { decideTerminalInput } },
    };
    vm.createContext(context);
    vm.runInContext(`${ownership}; this.ownership = _terminalInputOwnershipForSession;`, context);
    return context.ownership(session || { _id: 'sess-a', _exited: false, _viewerRole: 'primary' }, {});
  }

  const now = Date.now();

  // Inside the grace: stdin stays enabled and the byte is HELD, in the route-pending verdict's shape.
  const inGrace = project({ _transportReason: 'connection-lost', _transportGraceUntil: now + 1_000 });
  assert.equal(inGrace.rawTerminalInputEnabled, true, 'stdin stays enabled so xterm emits onData');
  assert.equal(inGrace.hold, true, 'the byte is held by runtime-10.js, not swallowed');
  assert.equal(inGrace.blockerCode, null);

  // The grace expired with the transport still away: exactly the original refusal.
  const afterGrace = project({ _transportReason: 'connection-lost', _transportGraceUntil: now - 1 });
  assert.equal(afterGrace.rawTerminalInputEnabled, false);
  assert.equal(afterGrace.hold, false);
  assert.equal(afterGrace.blockerCode, 'socket_disconnected');

  // A planned restart has no grace (its graceUntil === its since): refused from the first instant.
  const planned = project({ _transportReason: 'planned-restart', _transportGraceUntil: now + 60_000 });
  assert.equal(planned.rawTerminalInputEnabled, false);
  assert.equal(planned.hold, false);
  assert.equal(planned.blockerCode, 'socket_disconnected');

  // No transport facts at all stays the refusal: the grace is opt-in evidence, never a default.
  const bare = project({});
  assert.equal(bare.rawTerminalInputEnabled, false);
  assert.equal(bare.blockerCode, 'socket_disconnected');

  // A live socket is never held: the grace verdict lives behind the transport gate, and the route
  // gate still refuses exactly as it did before.
  const recovered = project(
    { _transportReason: 'connection-lost', _transportGraceUntil: now + 1_000 },
    { readyState: 1, _ctmHelloReceived: true },
  );
  assert.equal(recovered.rawTerminalInputEnabled, false);
  assert.equal(recovered.hold, false);
  assert.equal(recovered.blockerCode, 'route_unavailable');
});
