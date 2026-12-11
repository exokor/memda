'use strict';
// @test-inputs: ../lib/phone-pairing-push.js ../lib/owner-asks.js ../lib/mobile-auth-store.js

//
// The PRODUCER: a machine that holds a pairing queue pushes its `phone_access.pending` answer UP every
// AUTHENTICATED peer-control socket — within 250 ms of a queue change (debounced), at once on
// control-socket open, and every 15000 ms with a strictly increasing `seq`. Everything is injected
// (clock, timers, sockets, the pending reader), so the whole contract is driven with fake timers and
// fake sockets — no server, no port, no wall clock, no real WebSocket.
//

const test = require('node:test');
const assert = require('node:assert/strict');

const push = require('../lib/phone-pairing-push');
const phoneAccess = require('../lib/phone-access');
const store = require('../lib/mobile-auth-store');
const { PEER_CONTROL_SCOPE } = require('../lib/auth-rules');
const { withClonedDb } = require('./helpers/temp-db');

const FACTS = Object.freeze({
  instanceId: 'box-a-1', name: 'Box A', publicUrls: ['https://box-b.relay.example.test'], pairable: true,
});
const ROW = Object.freeze({
  requestId: 'pair_box_a_1', code: '123456', label: 'Phone', createdAt: 1000, expiresAt: 999_999,
  instanceId: 'box-a-1', machineName: 'Box A', origin: 'https://phone.example.sh', deviceHint: 'iPhone', isAnchor: false,
});

// ---------------------------------------------------------------------------------------------
// Harness: a fake clock whose setTimeout/setInterval the outbox drives directly (the
// tests/owner-asks-outbox.test.js harness, verbatim).
// ---------------------------------------------------------------------------------------------

function makeTimers() {
  let nowMs = 1000;
  let nextId = 1;
  const timers = new Map(); // id -> { id, fn, at, interval }
  return {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { id, fn, at: nowMs + Number(ms || 0), interval: 0 });
      return id;
    },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { id, fn, at: nowMs + Number(ms || 0), interval: Math.max(1, Number(ms || 0)) });
      return id;
    },
    clearInterval: (id) => { timers.delete(id); },
    /** Run every timer due within `ms`, in due order (an interval re-arms), then land exactly on target. */
    advance(ms) {
      const target = nowMs + ms;
      for (let guard = 0; guard < 10000; guard += 1) {
        let earliest = null;
        for (const timer of timers.values()) if (!earliest || timer.at < earliest.at) earliest = timer;
        if (!earliest || earliest.at > target) break;
        nowMs = earliest.at;
        if (earliest.interval) earliest.at = nowMs + earliest.interval;
        else timers.delete(earliest.id);
        earliest.fn();
      }
      nowMs = target;
    },
    pendingCount: () => timers.size,
  };
}

/** The peer-control principal `server/init/08.js` resolves onto a hub's CONTROL socket (`ws.auth`). */
function controlAuth(over = {}) {
  return { authenticated: true, isLoopback: false, scopes: new Set(['sync', PEER_CONTROL_SCOPE]), source: 'machine-pool', ...over };
}

/** A socket as `server/init/08.js` leaves one: the advisory peer link, then the resolved principal. */
function fakeSocket(peerLink, readyState = 1) {
  return { peerLink, readyState, auth: peerLink === 'control' ? controlAuth() : null, sent: [] };
}

/** Let every microtask of the outbox's serial emit queue settle (the reads are Promises). */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeOutbox(overrides = {}) {
  const timers = makeTimers();
  const control = fakeSocket('control');
  const viewer = fakeSocket('viewer');
  const browser = fakeSocket(undefined);
  const deps = {
    sockets: () => [control, viewer, browser],
    readPending: () => ({ facts: FACTS, pending: [] }),
    selfIdentity: () => ({ instanceId: 'box-a-1', displayName: 'Box A' }),
    bootId: 'boot-1',
    timers: {
      now: timers.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
      setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    },
    send: (ws, json) => ws.sent.push(JSON.parse(json)),
    log: () => {},
    ...overrides,
  };
  const outbox = push.createPairingPushOutbox(deps);
  return { outbox, timers, control, viewer, browser };
}

// ---------------------------------------------------------------------------------------------
// Debounced change, control-only delivery
// ---------------------------------------------------------------------------------------------

test('a pairing change sends one frame per CONTROL socket within 250 ms, and none to viewer/browser', async () => {
  const { outbox, timers, control, viewer, browser } = makeOutbox({ readPending: () => ({ facts: FACTS, pending: [ROW] }) });
  outbox.noteChanged('create');
  assert.equal(control.sent.length, 0, 'nothing is sent before the debounce elapses');
  timers.advance(push.PAIRING_PUSH_DEBOUNCE_MS);
  await flush();

  assert.equal(control.sent.length, 1, 'exactly one frame to the control socket');
  assert.equal(viewer.sent.length, 0, 'a viewer socket never receives the frame (rule reused)');
  assert.equal(browser.sent.length, 0, 'a browser socket never receives the frame');
  const frame = control.sent[0];
  assert.equal(frame.type, 'phone-pairing');
  assert.equal(frame.machine, 'box-a-1');
  assert.equal(frame.machineName, 'Box A');
  assert.equal(frame.bootId, 'boot-1');
  assert.equal(frame.seq, 1, 'the first real snapshot is seq 1 (0 = never framed)');
  assert.equal(frame.truncated, false);
  assert.deepEqual(frame.pending, [ROW]);
  // The frame is session-less by construction, so the box's outbound choke point must exempt its type.
  assert.ok(Object.prototype.hasOwnProperty.call(frame, 'facts'));
});

test('three changes inside one debounce window send exactly one frame', async () => {
  const { outbox, timers, control } = makeOutbox({ readPending: () => ({ facts: FACTS, pending: [ROW] }) });
  outbox.noteChanged('create');
  outbox.noteChanged('approve');
  outbox.noteChanged('reject');
  timers.advance(push.PAIRING_PUSH_DEBOUNCE_MS);
  await flush();
  assert.equal(control.sent.length, 1, 'one debounced frame, not three');
});

// ---------------------------------------------------------------------------------------------
// socket-open snapshot
// ---------------------------------------------------------------------------------------------

test('noteSocketOpen sends the current snapshot to that socket at once (no debounce)', async () => {
  const { outbox, control, viewer, browser } = makeOutbox({ readPending: () => ({ facts: FACTS, pending: [ROW] }) });
  outbox.noteSocketOpen(control);
  outbox.noteSocketOpen(viewer);
  outbox.noteSocketOpen(browser);
  await flush();

  assert.equal(control.sent.length, 1, 'the newly opened control socket is handed the snapshot at once');
  assert.equal(control.sent[0].seq, 1);
  assert.deepEqual(control.sent[0].pending, [ROW]);
  assert.equal(viewer.sent.length, 0, 'a viewer socket is not admitted');
  assert.equal(browser.sent.length, 0, 'a browser socket is not admitted');
});

test('an unauthenticated control-shaped socket is not admitted (auth is the gate, not the header)', async () => {
  const { outbox, timers } = makeOutbox();
  const fake = { peerLink: 'control', readyState: 1, auth: null, sent: [] };
  outbox.noteSocketOpen(fake);
  await flush();
  assert.equal(fake.sent.length, 0, 'no resolved peer-control principal, no frame');
  assert.equal(timers.pendingCount() > 0, true, 'the keepalive interval is still armed');
});

// ---------------------------------------------------------------------------------------------
// Keepalive with a strictly increasing seq
// ---------------------------------------------------------------------------------------------

test('the keepalive fires every 15000 ms with a strictly increasing seq', async () => {
  const { outbox, timers, control } = makeOutbox({ readPending: () => ({ facts: FACTS, pending: [] }) });
  timers.advance(push.PAIRING_PUSH_KEEPALIVE_MS);
  await flush();
  assert.equal(control.sent.length, 1, 'the first keepalive');
  assert.equal(control.sent[0].seq, 1);

  timers.advance(push.PAIRING_PUSH_KEEPALIVE_MS);
  await flush();
  assert.equal(control.sent.length, 2, 'the second keepalive');
  assert.equal(control.sent[1].seq, 2);
  assert.ok(control.sent[1].seq > control.sent[0].seq, 'seq strictly increases per send');

  timers.advance(push.PAIRING_PUSH_KEEPALIVE_MS);
  await flush();
  assert.equal(control.sent[2].seq, 3);
});

// ---------------------------------------------------------------------------------------------
// Kill switch
// ---------------------------------------------------------------------------------------------

test('CTM_PHONE_PAIRING_PUSH=0 constructs no outbox and sends nothing', () => {
  assert.equal(push.pairingPushEnabled({ CTM_PHONE_PAIRING_PUSH: '0' }), false);
  assert.equal(push.pairingPushEnabled({ CTM_PHONE_PAIRING_PUSH: '1' }), true);
  assert.equal(push.pairingPushEnabled({}), true, 'default ON');

  const timers = makeTimers();
  const outbox = push.createPairingPushOutboxIfEnabled({}, { CTM_PHONE_PAIRING_PUSH: '0' });
  assert.equal(outbox, null, 'flag off = no outbox, no timers');

  const on = push.createPairingPushOutboxIfEnabled({
    sockets: () => [],
    readPending: () => ({ facts: FACTS, pending: [] }),
    selfIdentity: () => ({ instanceId: 'box-a-1', displayName: 'Box A' }),
    bootId: 'boot-1',
    timers: { now: timers.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: timers.setInterval, clearInterval: timers.clearInterval },
    send: () => {},
    log: () => {},
  }, { CTM_PHONE_PAIRING_PUSH: '1' });
  assert.ok(on, 'flag on constructs the outbox');
  on.stop();
});

// ---------------------------------------------------------------------------------------------
// expiry timer — an expired request leaves the snapshot without waiting for the keepalive
// ---------------------------------------------------------------------------------------------

test('expiry: one timer for the earliest expiresAt re-reads and drops the row (no keepalive wait)', async () => {
  const timers = makeTimers();
  let rows = [{ ...ROW, expiresAt: timers.now() + 5000 }];
  const control = fakeSocket('control');
  const outbox = push.createPairingPushOutbox({
    sockets: () => [control],
    readPending: () => ({ facts: FACTS, pending: rows }),
    selfIdentity: () => ({ instanceId: 'box-a-1', displayName: 'Box A' }),
    bootId: 'boot-1',
    timers: { now: timers.now, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout, setInterval: timers.setInterval, clearInterval: timers.clearInterval },
    send: (ws, json) => ws.sent.push(JSON.parse(json)),
    log: () => {},
  });
  // Prime with one snapshot carrying the soon-to-expire row.
  outbox.noteChanged('create');
  timers.advance(push.PAIRING_PUSH_DEBOUNCE_MS);
  await flush();
  assert.equal(control.sent.length, 1);
  assert.equal(control.sent[0].pending.length, 1);

  // The row expires: the next read must drop it, and the expiry timer (not the 15 s keepalive) triggers it.
  rows = [];
  timers.advance(5000); // <= the keepalive interval, so only the expiry timer can be the cause
  timers.advance(push.PAIRING_PUSH_DEBOUNCE_MS);
  await flush();
  assert.equal(control.sent.length, 2, 'the expiry armed a fresh frame before any keepalive');
  assert.equal(control.sent[1].pending.length, 0, 'the expired row is gone from the snapshot');
  assert.ok(control.sent[1].seq > control.sent[0].seq);
  outbox.stop();
});

// ---------------------------------------------------------------------------------------------
// 50-row truncation
// ---------------------------------------------------------------------------------------------

test('cap: 51 rows yield 50 with truncated:true', async () => {
  const rows = Array.from({ length: 51 }, (_, i) => ({ ...ROW, requestId: `pair_${i}` }));
  const { outbox, timers, control } = makeOutbox({ readPending: () => ({ facts: FACTS, pending: rows }) });
  outbox.noteChanged('create');
  timers.advance(push.PAIRING_PUSH_DEBOUNCE_MS);
  await flush();
  const frame = control.sent[0];
  assert.equal(frame.pending.length, push.PAIRING_PUSH_MAX_ROWS);
  assert.equal(frame.truncated, true);
});

// ---------------------------------------------------------------------------------------------
// stop()
// ---------------------------------------------------------------------------------------------

test('stop() clears every timer so nothing fires afterwards', async () => {
  const { outbox, timers, control } = makeOutbox({ readPending: () => ({ facts: FACTS, pending: [ROW] }) });
  outbox.stop();
  timers.advance(60_000);
  await flush();
  assert.equal(control.sent.length, 0);
  assert.equal(timers.pendingCount(), 0, 'no timer survives stop()');
});

// ---------------------------------------------------------------------------------------------
// push/pull parity: the frame body deep-equals the phone_access.pending op answer
// ---------------------------------------------------------------------------------------------

function dbModuleFor(db) {
  return { getDb: () => db };
}

test('the frame body deep-equals the phone_access.pending op answer for the same store state', async () => {
  await withClonedDb(async (db) => {
    const created = store.createPairingRequest(db, { origin: 'https://phone.example.sh', label: 'Phone', scopes: ['read', 'respond'] });
    const opDeps = {
      selfIdentity: () => ({ instanceId: 'box-a-1', displayName: 'Box A' }),
      publicUrls: () => ['https://box-b.relay.example.test'],
      probeMemdaHealth: async () => ({ pairable: true }),
      now: () => Date.now(),
      logger: { warn: () => {} },
      dbModule: dbModuleFor(db),
      store,
    };

    // The PULL answer: the real bridge op.
    const opAnswer = await phoneAccess.pendingOp({}, opDeps);
    assert.equal(opAnswer.ok, true);
    assert.equal(opAnswer.pending.length, 1);
    assert.equal(opAnswer.pending[0].requestId, created.request.id);

    // The PUSH body: the SAME two functions the boot wiring hands in as `readPending`.
    const { outbox, timers, control } = makeOutbox({
      readPending: async () => ({
        facts: await phoneAccess.selfAnchorFacts(opDeps),
        pending: await phoneAccess.pendingOnSelf(opDeps),
      }),
    });
    outbox.noteChanged('create');
    timers.advance(push.PAIRING_PUSH_DEBOUNCE_MS);
    await flush();

    const frame = control.sent[0];
    assert.deepEqual(
      { facts: frame.facts, pending: frame.pending },
      {
        facts: {
          instanceId: opAnswer.instanceId, name: opAnswer.name, publicUrls: opAnswer.publicUrls, pairable: opAnswer.pairable,
        },
        pending: opAnswer.pending,
      },
      'the push body IS the pull answer — one projection, never two',
    );
    assert.equal(frame.truncated, false);
    outbox.stop();
  });
});

// Fix: in a running server the pairing writes are bridged to the db-owner
// worker, so the bridge announces each settled pairing mutation on the main process.
test('fix: notifyPairingMutation announces exactly the four pairing mutations on the main process', () => {
  const store = require('../lib/mobile-auth-store');
  const seen = [];
  store.setPairingQueueListener((reason) => seen.push(reason));
  try {
    assert.equal(store.notifyPairingMutation('createPairingRequest', { request: {} }), true);
    assert.equal(store.notifyPairingMutation('approvePairingRequest', {}), true);
    assert.equal(store.notifyPairingMutation('rejectPairingRequest', {}), true);
    assert.equal(store.notifyPairingMutation('cleanupExpiredPairingRequests', { deleted: 2 }), true);
    assert.equal(store.notifyPairingMutation('cleanupExpiredPairingRequests', { deleted: 0 }), false, 'an empty sweep changed nothing');
    assert.equal(store.notifyPairingMutation('registerWebAuthnCredential', {}), false, 'not a pairing mutation');
    assert.deepEqual(seen, ['create', 'approve', 'reject', 'expire']);
  } finally {
    store.setPairingQueueListener(null);
  }
});

test('fix: the db-owner bridge announces pairing mutations after the worker answers', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '06-run-ctm.js'), 'utf8');
  const bridge = source.slice(source.indexOf('function _installStoreMutationBridges'), source.indexOf('function _startMobileAuthArtifactCleanup'));
  assert.match(bridge, /namespace === 'mobileAuth'\) pending\.then\(\(result\) => stores\.mobileAuth\.notifyPairingMutation\(method, result\)/);
});

// ---------------------------------------------------------------------------------------------
// A BARE approve is the safe default, never the requester's
// scopes. Moved here from tests-integration/mobile-auth-store.test.js, which sits at its 1500-line
// cap; this file is the phone-pairing suite and already writes/approves pairing rows via the store.
// ---------------------------------------------------------------------------------------------

test('a bare approve grants read+respond, never the requester-chosen row scopes', async () => {
  await withClonedDb(async (db) => {
    const created = store.createPairingRequest(db, {
      origin: 'https://phone.example.sh', label: 'Phone', scopes: ['admin', 'read', 'respond', 'create'],
    });
    const row = store.listPairingRequests(db, { includeResolved: true }).find((r) => r.id === created.request.id);
    assert.deepEqual(row.scopes, ['admin', 'read', 'respond', 'create'], 'the row carries the requester-chosen scopes');

    const approved = store.approvePairingRequest(db, created.request.id, { decisionBy: 'owner' });
    assert.deepEqual(approved.scopes, ['read', 'respond'], 'a bare approve grants the safe default');
    // The claim the phone later redeems carries the narrowed scopes, not the requester's.
    assert.deepEqual(store.ensurePairingRequestClaim(db, created.request.id, created.secret).claim.scopes, ['read', 'respond']);

    // An EXPLICIT scopes list is still honored (the shipped owner UI always sends one: public/js/setup.js:5065).
    const explicit = store.createPairingRequest(db, { origin: 'https://phone2.example.sh', label: 'Phone 2', scopes: ['admin'] });
    const decided = store.approvePairingRequest(db, explicit.request.id, { scopes: ['read', 'respond', 'create'], decisionBy: 'owner' });
    assert.deepEqual(decided.scopes, ['read', 'respond', 'create']);
  });
});
