'use strict';

// Unit tests
// for session-local attachment retirement (lib/attachment-teardown.js). The route cleanup must
// complete without retiring the shared WebSocket used by other sessions.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createAttachmentTeardown, applyZombieUnsubscribe } = require('../lib/attachment-teardown');
const { createClientStateSyncLedger } = require('../lib/state-sync/client-ledger');
const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');
const { createSessionAttachmentRegistry } = require('../lib/session-runtime/attachment-registry');
const { createSessionAttachmentAuthority } = require('../lib/session-runtime/attachment-authority');

function makeWs(overrides = {}) {
  const closeCalls = [];
  return {
    clientId: 'client-a',
    socketGeneration: 3,
    readyState: 1,
    close(code, reason) { closeCalls.push({ code, reason }); this.readyState = 3; },
    _closeCalls: closeCalls,
    ...overrides,
  };
}

test('budget: 2 teardowns per sessionId per 10 min are allowed, the 3rd is suppressed', () => {
  let t = 1000;
  const diagnostics = [];
  const retired = [];
  const teardown = createAttachmentTeardown({
    registry: { deleteForTeardown: () => true },
    handoffGeometryFocusAfterDeparture: () => true,
    ledger: null,
    recordDiagnostic: (sessionId, event, details) => diagnostics.push({ sessionId, event, details }),
    retireRoute: (ws, sessionId, details) => retired.push({ ws, sessionId, details }),
    now: () => t,
    budget: 2,
    budgetWindowMs: 600000,
  });
  const ws1 = makeWs();
  const r1 = teardown.execute(ws1, {}, 'sess-1', { episodeId: 1, rungAttempts: {} });
  assert.equal(r1.executed, true);
  assert.equal(ws1._closeCalls.length, 0, 'route retirement must not close the shared socket');
  assert.equal(retired.at(-1).sessionId, 'sess-1');

  t += 1000;
  const ws2 = makeWs();
  const r2 = teardown.execute(ws2, {}, 'sess-1', { episodeId: 2, rungAttempts: {} });
  assert.equal(r2.executed, true);
  assert.equal(ws2._closeCalls.length, 0, 'a second route retirement still keeps transport open');

  t += 1000;
  const ws3 = makeWs();
  const r3 = teardown.execute(ws3, {}, 'sess-1', { episodeId: 3, rungAttempts: {} });
  assert.equal(r3.executed, false);
  assert.equal(r3.reason, 'budget');
  assert.equal(ws3._closeCalls.length, 0, 'the suppressed route retirement never closes transport');
  assert.equal(retired.length, 2, 'the suppressed third attempt does not retire the route again');
  assert.ok(diagnostics.some((d) => d.event === 'attachment-teardown-suppressed' && d.details.reason === 'budget'));

  // A different sessionId gets its own independent budget.
  const wsOther = makeWs();
  const rOther = teardown.execute(wsOther, {}, 'sess-2', { episodeId: 1, rungAttempts: {} });
  assert.equal(rOther.executed, true, 'budget is keyed per sessionId, not shared globally');

  // After the 10-minute window elapses, the budget resets.
  t += 600001;
  const ws4 = makeWs();
  const r4 = teardown.execute(ws4, {}, 'sess-1', { episodeId: 4, rungAttempts: {} });
  assert.equal(r4.executed, true, 'budget must reset once the rolling window elapses');
});

test('every remaining cleanup step runs even when an earlier step throws', () => {
  const diagnostics = [];
  const calls = [];
  const teardown = createAttachmentTeardown({
    registry: { deleteForTeardown: () => { calls.push('registry'); throw new Error('registry boom'); } },
    handoffGeometryFocusAfterDeparture: () => { calls.push('handoff'); throw new Error('handoff boom'); },
    retireRoute: () => { calls.push('retireRoute'); },
    ledger: null,
    recordDiagnostic: (sessionId, event) => {
      calls.push(`diag:${event}`);
      if (event === 'attachment-teardown') throw new Error('diag boom');
      diagnostics.push(event);
    },
    now: () => 1,
  });
  const ws = makeWs();
  const result = teardown.execute(ws, { _geometryDivergenceSince: { at: 1 } }, 'sess-1', { episodeId: 9, rungAttempts: {} });
  assert.equal(result.executed, true, 'a throwing step must not prevent the overall execution from completing');
  assert.ok(calls.includes('registry'));
  assert.ok(calls.includes('handoff'));
  assert.ok(calls.includes('retireRoute'), 'session route retirement must run after earlier cleanup failures');
  assert.ok(calls.some((c) => c.startsWith('diag:')));
  assert.equal(ws._closeCalls.length, 0, 'cleanup failures never escalate to a shared-socket close');
});

test('route retirement remains safe when the socket is already closed', () => {
  const retired = [];
  const teardown = createAttachmentTeardown({
    registry: { deleteForTeardown: () => true },
    handoffGeometryFocusAfterDeparture: () => true,
    retireRoute: (ws, sessionId) => retired.push({ ws, sessionId }),
    now: () => 1,
  });
  const ws = makeWs({ readyState: 3 }); // already CLOSED
  const result = teardown.execute(ws, {}, 'sess-1', { episodeId: 1, rungAttempts: {} });
  assert.equal(result.executed, true);
  assert.equal(ws._closeCalls.length, 0, 'a socket that is not OPEN must not receive a close call');
  assert.equal(retired[0].sessionId, 'sess-1');
});

test('route retirement carries the exact session id and a truthful reason', () => {
  const retired = [];
  const teardown = createAttachmentTeardown({
    registry: { deleteForTeardown: () => true },
    handoffGeometryFocusAfterDeparture: () => true,
    retireRoute: (ws, sessionId, details) => retired.push({ ws, sessionId, details }),
    now: () => 1,
  });
  const longId = 's'.repeat(200);
  const ws = makeWs();
  teardown.execute(ws, {}, longId, { episodeId: 1, rungAttempts: {} });
  assert.equal(retired[0].sessionId, longId);
  assert.deepEqual(retired[0].details, { reason: 'attachment-teardown' });
  assert.equal(ws._closeCalls.length, 0);
});

test('the geometry departure path is called with the real args, and the divergence clock is cleared', () => {
  const handoffCalls = [];
  const teardown = createAttachmentTeardown({
    registry: { deleteForTeardown: () => true },
    handoffGeometryFocusAfterDeparture: (session, sessionId, ws, reason) => {
      handoffCalls.push({ session, sessionId, ws, reason });
      return true;
    },
    now: () => 1,
  });
  const ws = makeWs();
  const session = { _geometryDivergenceSince: { clientId: 'client-a', at: 5 } };
  teardown.execute(ws, session, 'sess-1', { episodeId: 1, rungAttempts: {} });
  assert.equal(handoffCalls.length, 1);
  assert.equal(handoffCalls[0].session, session);
  assert.equal(handoffCalls[0].sessionId, 'sess-1');
  assert.equal(handoffCalls[0].ws, ws);
  assert.equal(handoffCalls[0].reason, 'attachment-teardown');
  assert.equal(session._geometryDivergenceSince, null, 'the divergence clock must be cleared');
});

test('the registry teardown delete is called with (clientId, sessionId)', () => {
  const registryCalls = [];
  const teardown = createAttachmentTeardown({
    registry: { deleteForTeardown: (...args) => registryCalls.push(args) },
    handoffGeometryFocusAfterDeparture: () => true,
    now: () => 1,
  });
  const ws = makeWs({ clientId: 'client-xyz' });
  teardown.execute(ws, {}, 'sess-42', { episodeId: 1, rungAttempts: {} });
  assert.deepEqual(registryCalls[0], ['client-xyz', 'sess-42']);
});

test('never touches session.ptyProcess or scrollback -- executed against a session whose ptyProcess/scrollback accessors throw if read', () => {
  const teardown = createAttachmentTeardown({
    registry: { deleteForTeardown: () => true },
    handoffGeometryFocusAfterDeparture: () => true,
    now: () => 1,
  });
  const ws = makeWs();
  const session = {
    get ptyProcess() { throw new Error('ptyProcess must never be read by attachment teardown'); },
    get scrollback() { throw new Error('scrollback must never be read by attachment teardown'); },
    get scrollbackArchive() { throw new Error('scrollbackArchive must never be read by attachment teardown'); },
  };
  const result = teardown.execute(ws, session, 'sess-1', { episodeId: 1, rungAttempts: {} });
  assert.equal(result.executed, true);
});

// ---------------------------------------------------------------------------------------------
// Source-contract pin: the module's OWN require list never names ptyProcess/scrollback --
// proof by construction, not by convention.
// ---------------------------------------------------------------------------------------------
const moduleSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'attachment-teardown.js'), 'utf8');

test('attachment teardown contains no retired seed delivery dependency', () => {
  assert.doesNotMatch(moduleSrc, /seedDelivery|terminal-seed-delivery-flight/);
});

test('source pin: the module never references ptyProcess or scrollback anywhere in its own source', () => {
  assert.doesNotMatch(moduleSrc, /ptyProcess/, 'attachment teardown is attachment-scoped only -- never touches the PTY');
  assert.doesNotMatch(moduleSrc, /scrollback/i, 'attachment teardown is attachment-scoped only -- never touches scrollback/archive state');
});

test('source pin: the module requires nothing outside itself (zombie-unsubscribe is now inlined)', () => {
  const requires = [...moduleSrc.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
  assert.deepEqual(requires, []);
  assert.doesNotMatch(moduleSrc, /attributedClose|\b4011\b|\.close\(/,
    'session-local attachment retirement never owns the shared WebSocket');
});

// ---------------------------------------------------------------------------------------------
// Delivery-path reset: applyZombieUnsubscribe was ported here from the deleted
// lib/state-sync/zombie-heal-ladder.js (the ack-stall heal ladder that used to be its OTHER
// caller is gone; this teardown step is unrelated to delivery healing -- it is the real
// client<->session departure path). advanceZombieSkip died with the ladder and is not ported.
// ---------------------------------------------------------------------------------------------

test('zombie cleanup requests an authority detach and clears its exact ledger pin', () => {
  const ledger = createClientStateSyncLedger({ now: () => 10 });
  const client = { clientId: 'client-a', socketGeneration: 7, readyState: 1 };
  ledger.noteAckReceived({
    clientId: client.clientId, socketGeneration: client.socketGeneration, sessionId: 'frozen', seq: 2,
  });

  const applied = applyZombieUnsubscribe({ client, sessionId: 'frozen', ledger });
  assert.deepEqual(applied, {
    detachRequested: true,
    ledgerCleared: true,
    sessionLedgerRowsCleared: 0,
  });
  assert.equal(ledger.latestForSession('frozen', 'client-a'), null);
});

test('zombie cleanup detaches the client from the frozen session only, not every session', async () => {
  const registry = createSessionRuntimeRegistry();
  const attachmentRegistry = createSessionAttachmentRegistry({ registry });
  const authority = createSessionAttachmentAuthority({ attachmentRegistry });
  const client = { clientId: 'client-a', socketGeneration: 7, readyState: 1 };

  assert.equal(authority.subscribe(client, 'frozen', { source: 'test' }), true);
  assert.equal(authority.subscribe(client, 'healthy', { source: 'test' }), true);
  assert.equal(authority.isSubscribed(client, 'frozen'), true);
  assert.equal(authority.isSubscribed(client, 'healthy'), true);

  const ledger = createClientStateSyncLedger({ now: () => 10 });
  ledger.noteAckReceived({
    clientId: client.clientId, socketGeneration: client.socketGeneration, sessionId: 'frozen', seq: 2,
  });
  const applied = applyZombieUnsubscribe({ client, sessionId: 'frozen', ledger });
  assert.equal(applied.detachRequested, true);

  await authority.observeDisconnected({
    sessionId: 'frozen', clientId: client.clientId, socketGeneration: client.socketGeneration, source: 'zombie-skip',
  });

  assert.equal(authority.isSubscribed(client, 'frozen'), false, 'frozen must detach');
  assert.equal(authority.isSubscribed(client, 'healthy'), true, 'healthy must remain attached');
});

test('targetless zombie clears every stale ledger row for the session', () => {
  const ledger = createClientStateSyncLedger({ now: () => 10 });
  ledger.noteAckReceived({ clientId: 'old-a', socketGeneration: 1, sessionId: 'orphan', seq: 1 });
  ledger.noteAckReceived({ clientId: 'old-b', socketGeneration: 2, sessionId: 'orphan', seq: 1 });
  ledger.noteAckReceived({ clientId: 'healthy', socketGeneration: 3, sessionId: 'other', seq: 1 });

  const applied = applyZombieUnsubscribe({ client: null, clientId: '', sessionId: 'orphan', ledger });
  assert.deepEqual(applied, {
    detachRequested: false,
    ledgerCleared: false,
    sessionLedgerRowsCleared: 2,
  });
  assert.equal(ledger.latestForSession('orphan', 'old-a'), null);
  assert.equal(ledger.latestForSession('orphan', 'old-b'), null);
  assert.ok(ledger.latestForSession('other', 'healthy'));
});
