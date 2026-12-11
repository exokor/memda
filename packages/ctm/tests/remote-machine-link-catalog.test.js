'use strict';

// @test-inputs: ../server/init/13.js

// The catalog lane now lives in lib/remote-machine-link-catalog.js.
//
//   * `deliverSessionList` stamps `link.lastSessions.generation` with the generation of the
//     socket that delivered it (currency is judged per socket, never by comparing `listSeq`
//     across box processes).
//   * `isSessionStreamCurrent` is true ONLY in that state: one assertion per clause, plus
//     the generation AND socket mismatches a forced reconnect produces. The predicate is the
//     subscription proof (`hasHealthyCatalog`: CONTROL link, live socket, this generation + socket, no
//     gap) AND the delta cursor (`listSeq`) — a box on an older build never satisfies it.
//   * hold/release are idempotent; a watched link with no viewers is NOT idle-closed, and
//     after release it is; closing a watched link clears the watch without driving `catalogUsers`
//     negative.
//   * concurrent `requestSessionList` callers COALESCE (one `list`, one catalog user, one
//     deadline), and `closeLink` settles them immediately instead of leaving each one to its 5 s
//     deadline.
//
// Hermetic by construction: the injected WebSocket records what the link sent and the injected timer
// harness owns every timer, so nothing here sleeps, opens a socket or reads the wall clock. The
// harness is the one every link test uses (tests/helpers/remote-machine-link-fixtures.js).
//
// FOLDED (test-file-count): the tests in tests/remote-machine-catalog-watch.test.js now live here,
// verbatim, inside the `describe('remote-machine-catalog-watch.test.js')` at the bottom of this
// file -- only its `require`s were hoisted to the top and deduped. Neither file's tests changed.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const link = require('../lib/remote-machine-link');
const { BOX, FakeBoxSocket, makeDeps } = require('./helpers/remote-machine-link-fixtures');
const catalog = require('../lib/remote-machine-catalog');
const watch = require('../lib/remote-machine-catalog-watch');
// The in-memory planned-restart hold the catalog watch now reads, and the registry the
// live-wiring case drives the box's own `hello` through.
const plannedRestart = require('../lib/machine-planned-restart');
const machineRegistry = require('../lib/machine-registry');

beforeEach(() => {
  FakeBoxSocket.reset();
  link._resetForTests();
  // The hold is module state; a case that arms one must never leak it into the next.
  plannedRestart._resetPlannedRestartsForTests();
});

/** The CONTROL link (the catalog lane's home), handshaked with the fake box. */
function controlLink(h) {
  const l = link.openLink(BOX, h.deps);
  assert.ok(l, 'openLink returns the control link for a reachable registered machine');
  assert.equal(l.kind, 'control');
  const socket = FakeBoxSocket.last();
  socket.hello();
  assert.equal(l.ready, true, 'the fake box handshaked');
  return { link: l, socket };
}

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('deliverSessionList stamps the delivering socket generation, and a reconnect makes the stamp stale', () => {
  const h = makeDeps();
  const { link: l, socket } = controlLink(h);
  const first = l.generation;

  // The box's own broadcast (`sessions`), the frame the link resolves through session-list-delta.
  socket.frame({ type: 'sessions', restoring: false, sessions: [{ id: 'box-1' }], listSeq: 7 });
  assert.equal(l.lastSessions.generation, first, 'the list is stamped with THIS socket\'s generation');
  assert.deepEqual(l.lastSessions.rows, [{ id: 'box-1' }], 'the rows are recorded verbatim');
  assert.equal(l._sessionListDelta.listSeq, 7, 'the cursor names the list sequence the box sent');
  assert.equal(link.isSessionStreamCurrent(l), true, 'ready + cursor + this socket ⇒ current');

  // A reconnect bumps the generation. The link object (and its cursor) survives, but the list it
  // holds was delivered on the PREVIOUS socket.
  socket.emit('close');
  h.timers.fireNextTimeout();
  const second = FakeBoxSocket.last();
  assert.notEqual(second, socket, 'the reconnect dials a new socket');
  assert.equal(l.generation, first + 1, 'a dial bumps the link generation');
  second.frame({ type: 'hello', terminalProtocol: 7, appVersion: { assetEpoch: 'epoch-1' } });
  assert.equal(l.ready, true, 'the new socket handshaked');
  assert.equal(l.lastSessions.generation, first, 'the stamp is still the OLD generation');
  assert.equal(link.isSessionStreamCurrent(l), false,
    'a list delivered on an earlier socket never makes a later one current');

  // The new socket's own list re-makes it current (a reconnect seeds).
  second.frame({ type: 'sessions', restoring: false, sessions: [{ id: 'box-1' }], listSeq: 8 });
  assert.equal(l.lastSessions.generation, l.generation, 'the new socket stamps its own generation');
  assert.equal(link.isSessionStreamCurrent(l), true, 'and the stream is current again');
});

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('isSessionStreamCurrent is true ONLY in the current state — one case per clause', () => {
  // The predicate is pure, so the truth table runs on plain objects: no deps, no timers. The object is
  // a HAND-BUILT control link, so it has to carry the same stamps a real one does: the CONTROL kind,
  // the LIVE socket identity and the baseline from THAT socket (`hasHealthyCatalog`'s proof), plus the
  // box's own delta cursor.
  const SOCKET = { id: 'fake-box-socket' };
  const base = () => ({
    kind: 'control',
    closed: false,
    ready: true,
    generation: 3,
    socket: SOCKET,
    _sessionListDelta: { listSeq: 4, byId: new Map(), resyncPending: false },
    lastSessions: { rows: [], generation: 3, socket: SOCKET },
  });

  assert.equal(link.isSessionStreamCurrent(null), false, 'no link');
  assert.equal(link.isSessionStreamCurrent(undefined), false, 'undefined link');
  assert.equal(link.isSessionStreamCurrent(base()), true, 'the current state (sanity: the positive case)');
  assert.equal(link.isSessionStreamCurrent({ ...base(), closed: true }), false, 'closed');
  assert.equal(link.isSessionStreamCurrent({ ...base(), ready: false }), false, 'not ready');
  assert.equal(link.isSessionStreamCurrent({ ...base(), socket: null }), false, 'no live socket');
  assert.equal(link.isSessionStreamCurrent({ ...base(), kind: 'viewer' }), false,
    'a VIEWER link is not the catalog lane (hasHealthyCatalog requires CONTROL)');
  assert.equal(link.isSessionStreamCurrent({ ...base(), _sessionListDelta: null }), false, 'no delta cursor');
  assert.equal(link.isSessionStreamCurrent({ ...base(), _sessionListDelta: undefined }), false, 'cursor absent entirely');
  assert.equal(link.isSessionStreamCurrent({ ...base(), _sessionListDelta: { listSeq: undefined, resyncPending: false } }), false,
    'a box on an older build sends no listSeq');
  assert.equal(link.isSessionStreamCurrent({ ...base(), _sessionListDelta: { listSeq: 4, byId: new Map(), resyncPending: true } }), false,
    'a gap is being resynced');
  assert.equal(link.isSessionStreamCurrent({ ...base(), _sessionListDelta: { listSeq: 4, byId: null, resyncPending: false } }), false,
    'a cleared cursor (byId: null) is a gap, not a baseline');
  assert.equal(link.isSessionStreamCurrent({ ...base(), lastSessions: null }), false, 'no list delivered yet');
  assert.equal(link.isSessionStreamCurrent({ ...base(), lastSessions: { generation: 3, socket: SOCKET } }), false,
    'a baseline with no rows array is not a delivered list');
  assert.equal(link.isSessionStreamCurrent({ ...base(), generation: 4 }), false,
    'generation mismatch (the list arrived on an earlier socket)');
  assert.equal(link.isSessionStreamCurrent({ ...base(), lastSessions: { generation: 5 } }), false,
    'generation mismatch, the other direction');
  assert.equal(link.isSessionStreamCurrent({ ...base(), lastSessions: { rows: [], generation: 3, socket: { id: 'other' } } }), false,
    'a list delivered on a DIFFERENT socket is never current, even at the same generation');

  // The real-link positive case (the reconnect test drives the other half of it with real sockets).
  const h = makeDeps();
  const { link: l, socket } = controlLink(h);
  assert.equal(link.isSessionStreamCurrent(l), false, 'ready, but nothing has been listed yet');
  socket.frame({ type: 'sessions', restoring: false, sessions: [], listSeq: 1 });
  assert.equal(link.isSessionStreamCurrent(l), true, 'the box\'s own list makes the real link current');
  assert.equal(l.lastSessions.socket, l.socket, 'the baseline names the socket it arrived on');
});

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('a held watch keeps the link off the 60 s idle close after a request completes; release lets it close', () => {
  const h = makeDeps();
  const { link: l, socket } = controlLink(h);

  link.holdCatalogWatch(l, h.deps);
  assert.equal(l.catalogWatched, true, 'the watch is recorded on the link');
  assert.equal(l.catalogUsers, 1, 'and it is exactly one catalog user');

  // A catalog request completes while the watch is held: its own user is released, the WATCH is what
  // keeps the link open — so the idle close is never armed.
  const pending = link.requestSessionList(l, h.deps);
  assert.equal(l.catalogUsers, 2, 'the request is one more user while it is in flight');
  socket.frame({ type: 'sessions', restoring: false, sessions: [{ id: 'box-1' }], listSeq: 1 });
  return pending.then((result) => {
    assert.equal(result.ok, true, 'the box\'s reply settled the request');
    assert.equal(l.catalogUsers, 1, 'the request released its own user, the watch is still held');
    assert.deepEqual(h.timers.pendingTimeoutDelays(), [],
      'a watched link with no viewers is NOT idle-closed — no 60 s timer is even armed');
    assert.equal(h.timers.fireNextTimeout(), false, 'so waiting past 60 s cannot close it');
    assert.equal(l.closed, false);
    assert.equal(socket.closed, false);

    link.releaseCatalogWatch(l, h.deps);
    assert.equal(l.catalogWatched, false, 'the watch is released');
    assert.equal(l.catalogUsers, 0, 'and its user with it');
    assert.deepEqual(h.timers.pendingTimeoutDelays(), [60000], 'after release the 60 s idle close applies');
    assert.equal(l.closed, false, 'still open during the window');
    h.timers.fireNextTimeout();
    assert.equal(socket.closed, true, 'and after the window the link is closed');
    assert.equal(link.linkFor(BOX), null, 'and forgotten (rebuilt lazily next time)');
  });
});

test('hold/release are idempotent, and an UNWATCHED link still takes the 60 s idle close', () => {
  const h = makeDeps();
  const ctx = { ws: { readyState: 1 } };

  // Baseline (no watch): the same release path arms the idle close and it closes the link.
  const plain = controlLink(h);
  link.releaseSocket(ctx, h.deps);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [60000], 'an unwatched link with no viewers arms the 60 s idle close');
  h.timers.fireNextTimeout();
  assert.equal(plain.socket.closed, true, 'and it closes after the window');
  assert.equal(link.linkFor(BOX), null, 'the closed link is forgotten');

  // Idempotency: a second hold adds nothing, a second release takes nothing away.
  const w = controlLink(h);
  link.holdCatalogWatch(w.link, h.deps);
  link.holdCatalogWatch(w.link, h.deps);
  assert.equal(w.link.catalogUsers, 1, 'a second hold adds no second user');
  assert.equal(w.link.catalogWatched, true);
  link.releaseSocket(ctx, h.deps);
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'a watched link is still not idle-closed');
  link.releaseCatalogWatch(w.link, h.deps);
  link.releaseCatalogWatch(w.link, h.deps);
  assert.equal(w.link.catalogUsers, 0, 'a second release is a no-op — never negative');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [60000], 'the first release armed the idle close');
});

test('closing a watched link clears the watch without driving catalogUsers negative', () => {
  const h = makeDeps();
  const { link: l } = controlLink(h);
  link.holdCatalogWatch(l, h.deps);
  assert.equal(l.catalogUsers, 1);

  link.closeLink(l, h.deps);
  assert.equal(l.catalogWatched, false, 'a closed link holds no watch');
  assert.equal(l.catalogUsers, 0, 'the watch user is released exactly once');
  link.releaseCatalogWatch(l, h.deps);
  assert.equal(l.catalogUsers, 0, 'a late release after close is a no-op');
  assert.ok(l.catalogUsers >= 0, 'never negative');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'a closed link arms no timer');
});

// ---------------------------------------------------------------------------------------------
// ---------------------------------------------------------------------------------------------

test('concurrent callers COALESCE onto one list/user/deadline, and closeLink settles them once', async () => {
  const h = makeDeps();
  const { link: l, socket } = controlLink(h);

  const first = link.requestSessionList(l, h.deps);
  const second = link.requestSessionList(l, h.deps);
  // The same (generation, socket) is ONE in-flight request — one `list`, one user, one
  // deadline — and both callers await the SAME promise.
  assert.equal(first, second, 'the second caller joins the request already in flight');
  assert.equal(socket.sent.filter((f) => f.type === 'list').length, 1, 'exactly ONE `list` crossed on the ready link');
  assert.equal(l.catalogWaiters.size, 1, 'one waiter is registered');
  assert.equal(l.catalogUsers, 1, 'one catalog user holds the 60 s idle close off, not two');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [5000], 'one 5 s deadline, never one per caller');

  link.closeLink(l, h.deps);

  assert.equal(l.catalogWaiters.size, 0, 'the close settled the shared waiter');
  assert.equal(l.catalogUsers, 0, 'and released its user, exactly once');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [], 'the 5 s deadlines are cleared — nothing waits them out');
  // The close path's disposition for "the link is gone" (the same one a dial or a socket death reports), NOT a
  // 5 s deadline expiry — settled at close time, once, for both callers.
  assert.deepEqual(await first, { ok: false, code: 'machine_unreachable', error: 'link_gone' },
    'settled at close time, not by the timer');
  assert.deepEqual(await second, { ok: false, code: 'machine_unreachable', error: 'link_gone' });
  assert.equal(socket.closed, true, 'and the upstream socket is closed');
});

test('a request parked while the link dials flushes as ONE `list` on hello, not one per caller', async () => {
  const h = makeDeps();
  // Two callers arrive BEFORE the handshake: both are held on the one pending record.
  const l = link.openLink(BOX, h.deps);
  assert.ok(l, 'openLink returns the control link');
  const socket = FakeBoxSocket.last();
  assert.equal(l.ready, false, 'still dialing');
  const first = link.requestSessionList(l, h.deps);
  const second = link.requestSessionList(l, h.deps);
  assert.equal(first, second, 'one request, however many callers');
  assert.equal(socket.sent.length, 0, 'nothing crosses before the box says hello (the protocol gate)');
  assert.equal(l.catalogUsers, 1);

  socket.hello();
  assert.deepEqual(socket.sentTypes(), ['client-info', 'list'], 'the pending request is flushed exactly ONCE');
  socket.frame({ type: 'sessions', restoring: false, sessions: [], listSeq: 1 });
  const reply = await first;
  assert.equal(reply.ok, true);
  assert.deepEqual(reply.rows, [], 'an EMPTY row set is a valid complete baseline, not a missing one');
  assert.deepEqual(await second, reply, 'the coalesced caller sees the same reply');
  assert.equal(l.catalogUsers, 0, 'and the one user is released');
});

test('releasing the catalog watch never disturbs another user of the same link', async () => {
  const h = makeDeps();
  const { link: l, socket } = controlLink(h);

  // The mesh's own purpose hold is a DIFFERENT user of the same control link.
  const releasePurpose = link.holdPurpose(l, 'bridge', h.deps);
  link.holdCatalogWatch(l, h.deps);
  assert.equal(l.catalogUsers, 1, 'the watch is exactly one catalog user');

  link.releaseCatalogWatch(l, h.deps);
  assert.equal(l.catalogUsers, 0, 'the catalog gave its own user back');
  assert.deepEqual(h.timers.pendingTimeoutDelays(), [],
    'and the purpose hold still keeps the link off the 60 s idle close');
  assert.equal(l.closed, false);
  assert.equal(socket.closed, false, 'releasing a watch never force-closes the socket');
  assert.equal(releasePurpose(), true, 'the purpose release is still the caller\'s to make');
});

test('a gap resync IS the in-flight request — the next caller coalesces onto it', async () => {
  const h = makeDeps();
  const { link: l, socket } = controlLink(h);
  const lists = () => socket.sent.filter((f) => f.type === 'list').length;

  socket.frame({ type: 'sessions', restoring: false, sessions: [{ id: 'box-1' }], listSeq: 1 });
  assert.equal(lists(), 0, 'a full frame is the baseline, not a request');

  // A delta naming a base this link never held is a GAP: the adapter asks for the burst ONCE.
  socket.frame({ type: 'sessions-delta', restoring: false, listSeq: 9, baseSeq: 8, upsert: [], remove: [], order: [] });
  assert.equal(lists(), 1, 'the gap sent exactly one `list`');
  assert.equal(l._sessionListDelta.resyncPending, true, 'and recorded the resync in flight');

  // A caller arriving behind that gap joins it instead of paying a second round-trip.
  const ticking = link.requestSessionList(l, h.deps);
  assert.equal(lists(), 1, 'the caller coalesced onto the gap\'s own request');
  assert.equal(l.catalogWaiters.size, 1, 'one waiter, one catalog user, one deadline');
  assert.equal(l.catalogUsers, 1);

  socket.frame({ type: 'sessions', restoring: false, sessions: [{ id: 'box-1' }, { id: 'box-2' }], listSeq: 10 });
  const reply = await ticking;
  assert.equal(reply.ok, true, 'the solicited full list settles it');
  assert.equal(reply.rows.length, 2);
  assert.equal(lists(), 1, 'two `list` frames in total — no burst');
  assert.equal(l._sessionListDelta.resyncPending, false, 'the reply clears the gap');
  assert.equal(link.isSessionStreamCurrent(l), true, 'and re-baselines the subscription');
});

// =============================================================================================
// Folded from tests/remote-machine-catalog-watch.test.js (verbatim; only the wrapper is new)
// =============================================================================================

// The catalog WATCH
// POLICY — hold a standing watch per reachable box, and stop asking for a full list while that box's
// own stream is current.
//
// Hermetic by construction: the real lib/remote-machine-catalog.js + lib/remote-machine-catalog-watch.js
// are driven with an injected registry and a FAKE machine link (the API: openLink/linkFor/
// listLinks/holdCatalogWatch/releaseCatalogWatch/isSessionStreamCurrent). `list` frames are counted on
// the fake's `requestSessionList`, which is the wire-level evidence this test asks for. No server boots
// no port opens, no db is read.
//
// The older-build case is covered too: with the functions absent the module
// must fetch exactly as it does today and hold nothing.

test.describe('remote-machine-catalog-watch.test.js', () => {
const M1 = 'wp2-box-one';
const M2 = 'wp2-box-two';
const M3 = 'wp2-box-three';
const LOCAL_ID = 'wp2-hub-instance';
const ROWS = { [M1]: [{ id: 'box-sess-1', label: 'Box one', type: 'pty', status: 'running' }] };
const SILENT = { warn() {}, error() {}, log() {} };

function machineRow(instanceId, overrides = {}) {
  return {
    instanceId,
    displayName: instanceId,
    url: `http://127.0.0.1:9/${instanceId}`,
    enabled: true,
    health: 'reachable',
    ...overrides,
  };
}

/** The predicate state a fake link keeps, in the shape lib/remote-machine-link.js publishes. */
function newFakeLinkObject(machineInstanceId) {
  return {
    machineInstanceId,
    kind: 'control',
    ready: true,
    closed: false,
    generation: 1,
    // The consumed predicate judges currency PER SOCKET, so the fake carries the live
    // socket identity a real link has and its baseline names it.
    socket: { id: `${machineInstanceId}-socket-1` },
    idleTimer: null,
    catalogWatched: false,
    catalogUsers: 0,
    lastSessions: null,
    _sessionListDelta: null,
  };
}

/**
 * A fake control link. `state.listRequests` records every `list` frame the catalog actually sent
 * `state.holds/releases` count the watch transitions; `setCurrent(false)` makes the
 * predicate false (the "stream is stale / down / a fresh socket" case). `isSessionStreamCurrent` is
 * the shape: an OPEN, READY link that has received a list on THIS socket generation, with no
 * resync pending — so a link that was merely dialled is never "current".
 */
function makeFakeLink({ current = true, openable = true } = {}) {
  const links = new Map();
  const state = { listRequests: [], holds: 0, releases: 0, current, openCalls: [] };
  const link = {
    openLink(row) {
      const id = String((row && row.instanceId) || row || '');
      state.openCalls.push(id);
      if (!openable) return null;
      if (!links.has(id)) links.set(id, newFakeLinkObject(id));
      return links.get(id);
    },
    linkFor(id) { return links.get(String(id || '')) || null; },
    listLinks() { return [...links.values()]; },
    holdCatalogWatch(open) {
      if (!open || open.catalogWatched) return;
      open.catalogWatched = true;
      state.holds += 1;
    },
    releaseCatalogWatch(open) {
      if (!open || !open.catalogWatched) return;
      open.catalogWatched = false;
      state.releases += 1;
    },
    isSessionStreamCurrent(open) {
      if (!open || open.closed || !open.ready || !open.socket || open.kind !== 'control') return false;
      if (state.current !== true) return false;
      const delta = open._sessionListDelta;
      if (!delta || delta.listSeq === undefined || delta.resyncPending === true) return false;
      return Boolean(open.lastSessions)
        && open.lastSessions.generation === open.generation
        && open.lastSessions.socket === open.socket;
    },
    async requestSessionList(open) {
      state.listRequests.push(open.machineInstanceId);
      open.lastSessions = { rows: ROWS[open.machineInstanceId] || [], frame: {}, at: 1000, generation: open.generation, socket: open.socket };
      open._sessionListDelta = { listSeq: 1, resyncPending: false };
      return { ok: true, rows: open.lastSessions.rows, frame: {} };
    },
  };
  return { link, state, links, setCurrent: (value) => { state.current = value; } };
}

/** Mark a machine's control link as having delivered a list on its CURRENT socket generation. */
function seedStream(h, id) {
  const open = h.link.openLink(machineRow(id));
  open.lastSessions = { rows: ROWS[id] || [], frame: {}, at: 1000, generation: open.generation, socket: open.socket };
  open._sessionListDelta = { listSeq: 1, resyncPending: false };
  return open;
}

function catalogDeps(machines, link) {
  return {
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    link,
    // The ingest fence is ON by default: a wired identity/ledger peer keeps every row on the
    // "no verdict" path.
    localSession: () => false,
    localInstanceId: () => LOCAL_ID,
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => 1000,
    log: SILENT,
  };
}

/** Fresh module state + the real catalog configured over a fake link and a fixed registry. */
function harness({ machines = [machineRow(M1)], linkOptions = {} } = {}) {
  catalog._resetForTests();
  watch._resetForTests();
  const fake = makeFakeLink(linkOptions);
  catalog.configure(catalogDeps(machines, fake.link));
  return { ...fake, machines };
}

function counters() {
  return watch.counters();
}

// ---------------------------------------------------------------------------------------------
// The sweep skip/fetch matrix
// ---------------------------------------------------------------------------------------------

test('a sweep tick with a CURRENT link sends 0 list frames and counts skipped.sweep', async () => {
  const h = harness();
  catalog.recordSessionList(M1, ROWS[M1]); // the catalog already holds a delivered list
  seedStream(h, M1); // and the box's own stream is current on a live control link
  const before = counters();

  const result = await catalog.refreshAll();

  assert.deepEqual(result.results, [{ ok: true, skipped: 'stream_current' }], 'the sweep reports the skip');
  assert.equal(result.refreshed, 0, 'a skip is not work paid for — it counts as ok, in `skipped`');
  assert.equal(result.skipped, 1, 'and the sweep reports how many machines it reused');
  assert.deepEqual(h.state.listRequests, [], 'ZERO list frames on the wire');
  const after = counters();
  assert.equal(after.skipped.sweep - before.skipped.sweep, 1, 'counted as skipped.sweep');
  assert.equal(after.fetches.sweep - before.fetches.sweep, 0, 'and NOT as a fetch');
});

test('with NO catalog entry the sweep fetches exactly once and counts fetches.sweep', async () => {
  const h = harness();
  h.link.openLink(machineRow(M1)); // link is live and current, but the catalog never delivered a list
  const before = counters();

  const result = await catalog.refreshAll();

  assert.equal(result.refreshed, 1);
  assert.deepEqual(h.state.listRequests, [M1], 'exactly one list frame');
  const after = counters();
  assert.equal(after.fetches.sweep - before.fetches.sweep, 1, 'counted as fetches.sweep');
  assert.equal(after.skipped.sweep - before.skipped.sweep, 0, 'nothing was skipped');
  assert.equal(catalog.catalogFor(M1).ok, true, 'and the reply landed in the catalog');
});

test('with NO link yet the sweep re-dials and fetches exactly once', async () => {
  const h = harness();
  catalog.recordSessionList(M1, ROWS[M1]); // an entry exists, but no link: the socket is gone
  assert.equal(h.link.linkFor(M1), null);
  const before = counters();

  await catalog.refreshAll();

  assert.deepEqual(h.state.listRequests, [M1], 'the sweep opened the link and asked once');
  assert.equal(counters().fetches.sweep - before.fetches.sweep, 1);
  assert.equal(counters().skipped.sweep - before.skipped.sweep, 0, 'a machine with no link is never "current"');
});

test('with an UNOPENABLE link the sweep still counts the fetch and sends nothing', async () => {
  const h = harness({ linkOptions: { openable: false } });
  catalog.recordSessionList(M1, ROWS[M1]);
  const before = counters();

  const result = await catalog.refreshAll();

  assert.equal(result.refreshed, 0, 'nothing was fetched');
  assert.deepEqual(h.state.listRequests, [], 'no frame could be sent');
  assert.equal(counters().fetches.sweep - before.fetches.sweep, 1, 'the sweep still decided to fetch');
});

test('a link whose stream is NOT current fetches exactly once (one case per non-current state)', async () => {
  const nonCurrent = [
    ['stale predicate', (h) => h.setCurrent(false)], // the box stopped being current
    ['closed socket', (h) => { h.link.linkFor(M1).closed = true; }],
    ['never ready', (h) => { h.link.linkFor(M1).ready = false; }],
    ['no cursor', (h) => { h.link.linkFor(M1)._sessionListDelta = null; }],
    ['gap resync pending', (h) => { h.link.linkFor(M1)._sessionListDelta.resyncPending = true; }],
    ['generation bumped', (h) => { h.link.linkFor(M1).generation += 1; }], // a forced reconnect: a fresh socket
  ];
  for (const [label, mutate] of nonCurrent) {
    const h = harness();
    catalog.recordSessionList(M1, ROWS[M1]);
    seedStream(h, M1);
    mutate(h);
    const before = counters();

    await catalog.refreshAll();

    assert.deepEqual(h.state.listRequests, [M1], `${label}: exactly one list frame`);
    assert.equal(counters().fetches.sweep - before.fetches.sweep, 1, `${label}: counted as a fetch`);
    assert.equal(counters().skipped.sweep - before.skipped.sweep, 0, `${label}: not counted as a skip`);
  }
});

test('a mixed sweep fetches only the machine whose stream is stale', async () => {
  const h = harness({ machines: [machineRow(M1), machineRow(M2)] });
  catalog.recordSessionList(M1, ROWS[M1]);
  catalog.recordSessionList(M2, []);
  seedStream(h, M1);
  h.link.openLink(machineRow(M2));
  h.link.linkFor(M2).ready = false; // M2's socket is still dialing: its stream is not current
  const before = counters();

  await catalog.refreshAll();

  assert.deepEqual(h.state.listRequests, [M2], 'only M2 was asked');
  assert.equal(counters().fetches.sweep - before.fetches.sweep, 1);
  assert.equal(counters().skipped.sweep - before.skipped.sweep, 1);
});

// ---------------------------------------------------------------------------------------------
// The watch reconcile
// ---------------------------------------------------------------------------------------------

test('reconcileWatches holds for reachable/restarting and releases for everything else', () => {
  const h = harness();
  const restartingWithLink = machineRow(M2, { health: 'restarting' });
  h.link.openLink(restartingWithLink);
  h.state.openCalls.length = 0; // the pre-open above is setup, not a reconcile dial
  const machines = [
    machineRow(M1), // reachable, no link yet -> dialled and watched
    restartingWithLink, // restarting WITH a link -> watched, never dialled
    machineRow(M3, { health: 'restarting' }), // restarting, no link -> not watched
    machineRow('wp2-unreachable', { health: 'unreachable' }),
    machineRow('wp2-disabled', { enabled: false }),
  ];

  const first = watch.reconcileWatches(machines, { link: h.link });

  assert.deepEqual(first.held.sort(), [M1, M2], 'reachable is dialled+watched; restarting is watched only if it has a link');
  assert.deepEqual(first.released, []);
  assert.equal(h.state.holds, 2);
  assert.deepEqual(h.state.openCalls, [M1], 'only a REACHABLE machine may be dialled');
  assert.equal(counters().watches.held, 2);

  const second = watch.reconcileWatches(machines, { link: h.link });
  assert.deepEqual(second, { held: [], released: [] }, 'idempotent across ticks');
  assert.equal(h.state.holds, 2, 'no second hold');
  assert.equal(counters().watches.held, 2);
});

test('a RE-DIALLED link (a new link object) re-takes its watch', () => {
  const h = harness();
  watch.reconcileWatches([machineRow(M1)], { link: h.link });
  assert.equal(h.state.holds, 1);

  // The socket went away and the link module re-dialled: `_links` now holds a FRESH object whose own
  // watch flag is false, so an id-only bookkeeping test would leave the new socket unwatched.
  h.links.set(M1, newFakeLinkObject(M1));
  const again = watch.reconcileWatches([machineRow(M1)], { link: h.link });

  assert.deepEqual(again.held, [M1], 'the new link object is watched again');
  assert.equal(h.state.holds, 2);
  assert.equal(h.link.linkFor(M1).catalogWatched, true);
});

test('a health flip to unreachable releases the watch, and a removed machine releases too', () => {
  const h = harness({ machines: [machineRow(M1), machineRow(M2)] });
  watch.reconcileWatches(h.machines, { link: h.link });
  assert.equal(h.state.holds, 2);

  h.machines[0].health = 'unreachable'; // the probe sweep marks M1 down
  const flipped = watch.reconcileWatches(h.machines, { link: h.link });
  assert.deepEqual(flipped.released, [M1]);
  assert.deepEqual(flipped.held, []);
  assert.equal(h.state.releases, 1);
  assert.equal(counters().watches.released, 1);

  const removed = watch.reconcileWatches([h.machines[1]], { link: h.link }); // M2 stays, nothing else
  assert.deepEqual(removed, { held: [], released: [] }, 'M2 was already held');
  const gone = watch.reconcileWatches([], { link: h.link }); // every machine gone from the registry
  assert.deepEqual(gone.released, [M2], 'a machine that left the registry is released');
  assert.equal(h.state.releases, 2);
});

test('the leak guard releases a listed control link whose machine is no longer enabled', () => {
  const h = harness();
  watch.reconcileWatches([machineRow(M1)], { link: h.link });
  assert.equal(h.link.linkFor(M1).catalogWatched, true);

  // The module is asked to reconcile an EMPTY enabled set while the link is still listed (a restart
  // that lost its bookkeeping is the same shape): the link must be released, not held forever.
  const result = watch.reconcileWatches([], { link: h.link });
  assert.deepEqual(result.released, [M1]);
  assert.equal(h.link.linkFor(M1).catalogWatched, false, 'the leak guard released the listed link');
});

// ---------------------------------------------------------------------------------------------
// a LOST planned-restart hold does not block the catalog link
//
// The live fault: a box announced a planned restart; the hub restarted inside the 120 s hold, so
// lib/machine-planned-restart.js's in-memory hold died with the process while the registry row stayed
// `health: 'restarting'` forever. The watch policy dialled only a `reachable` row, so the box's own
// `hello` — the one path that walks a hold-less `restarting` row back (notePlannedRestartEnded
// cause 'link-hello') — never had a link to arrive on. The fix dials the row when THIS process holds no
// announcement for it; a row WITH a live hold keeps today's no-dial rule.
// ---------------------------------------------------------------------------------------------

test('a `restarting` row with NO hold in this process IS dialled (the box\'s hello needs a link)', () => {
  const h = harness();
  const restarting = machineRow(M3, { health: 'restarting', healthDetail: 'planned restart' });

  const result = watch.reconcileWatches([restarting], { link: h.link, holdFor: () => null });

  assert.deepEqual(h.state.openCalls, [M3], 'the hold-less restarting row is re-dialled exactly once');
  assert.deepEqual(result.held, [M3], 'and the dialled link carries the standing watch');
  assert.equal(h.state.holds, 1);
});

test('a `restarting` row WITH a live hold is never dialled (the 120 s grace rule is unchanged)', () => {
  const h = harness();
  const restarting = machineRow(M3, { health: 'restarting', healthDetail: 'planned restart' });
  const hold = { at: 1000, source: 'frame' };
  const holdFor = (id) => (id === M3 ? hold : null);

  // No link yet: a live hold keeps today's rule — nothing is dialled inside the grace.
  const noLink = watch.reconcileWatches([restarting], { link: h.link, holdFor });
  assert.deepEqual(h.state.openCalls, [], 'a live hold reads as "do not dial", exactly as before');
  assert.deepEqual(noLink, { held: [], released: [] });

  // …and a held restarting row that already HAS a link is still watched, just never re-dialled.
  h.link.openLink(restarting);
  h.state.openCalls.length = 0;
  const withLink = watch.reconcileWatches([restarting], { link: h.link, holdFor });
  assert.deepEqual(h.state.openCalls, [], 'the pre-existing link is reused, never re-dialled');
  assert.deepEqual(withLink.held, [M3]);
});

test('a MISSING or THROWING `holdFor` fails closed — no dial for a `restarting` row', () => {
  // Missing dep: an older caller keeps today's behaviour exactly (no new dial).
  const noDep = harness();
  const missing = watch.reconcileWatches([machineRow(M3, { health: 'restarting' })], { link: noDep.link });
  assert.deepEqual(noDep.state.openCalls, [], 'an absent holdFor reads as "hold present"');
  assert.deepEqual(missing, { held: [], released: [] });

  // Throwing dep: a fault is "hold present" too, never a dial.
  const throwing = harness();
  const thrown = watch.reconcileWatches([machineRow(M3, { health: 'restarting' })], {
    link: throwing.link, holdFor: () => { throw new Error('hold_read_failed'); },
  });
  assert.deepEqual(throwing.state.openCalls, [], 'a faulting hold read fails closed — no dial');
  assert.deepEqual(thrown, { held: [], released: [] });
});

test('the production watch deps carry lib/machine-planned-restart.js\'s own `holdFor`', async () => {
  // No hold in this process: the production sweep (`refreshAll` → `_watchDeps`) dials the persisted
  // `restarting` row. That dial can only happen if the deps really carry a `holdFor` answering null.
  const dialled = harness({ machines: [machineRow(M3, { health: 'restarting', healthDetail: 'planned restart' })] });
  await catalog.refreshAll();
  assert.deepEqual(dialled.state.openCalls, [M3], 'the catalog dials the restarting row through _watchDeps');

  // …and arming the REAL module hold suppresses that dial through the SAME production path, which is
  // only possible if the deps carry the module's own reader and not a stub.
  const held = harness({ machines: [machineRow(M3, { health: 'restarting', healthDetail: 'planned restart' })] });
  await plannedRestart.notePlannedRestart(machineRow(M3, { health: 'restarting' }), 'frame', {
    write: async () => {}, setTimeoutFn: () => ({ unref() {} }), clearTimeoutFn: () => {},
  });
  await catalog.refreshAll();
  assert.deepEqual(held.state.openCalls, [], 'a live hold read through the production deps keeps the row undialled');
});

test('(live wiring): the dialled row is walked to `reachable` by the box\'s own hello (cause link-hello)', async () => {
  const ROW = machineRow('wp4c-restarting-box', { health: 'restarting', healthDetail: 'planned restart', url: 'http://127.0.0.1:9' });
  const transitions = [];
  const db = {
    listMachineRows: () => [ROW],
    recordMachineProbe: (id, next) => {
      ROW.health = next.health; ROW.healthDetail = next.healthDetail; ROW.lastSeenAt = next.lastSeenAt;
      return 1;
    },
  };
  // The REAL link module over the fake box socket, with the real registry behind `noteLinkHello`
  // so a `hello` on the dialled link runs the production path.
  const linkDeps = makeDeps({
    machineRow: (id) => (id === ROW.instanceId ? ROW : null),
    noteLinkHello: (id, opts) => machineRegistry.noteLinkHello(id, opts, {
      db, now: () => 1000, healthTransitions: { append: (row) => transitions.push(row) },
    }),
  });
  link.configure(linkDeps.deps);
  try {
    catalog._resetForTests();
    watch._resetForTests();
    catalog.configure({
      link,
      registry: { listMachines: () => ({ machines: [ROW], hubNetworkSuspect: false }) },
      localSession: () => false, localInstanceId: () => LOCAL_ID, ownerLineage: () => false,
      ledgerOwner: () => ({ exists: false, currentOwner: '' }), onChange: () => {}, now: () => 1000, log: SILENT,
    });

    await catalog.refreshAll();
    assert.equal(FakeBoxSocket.instances.length, 1, 'the hold-less restarting row was dialled (before: zero dials)');
    assert.equal(plannedRestart.holdFor(ROW.instanceId), null, 'precondition: this process holds no announcement');

    FakeBoxSocket.last().hello(); // the box's own proof of life on the dialled link
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();

    assert.equal(ROW.health, 'reachable', 'the hello walked the persisted `restarting` row back');
    assert.deepEqual(transitions.map((row) => [row.from, row.to, row.cause]),
      [['restarting', 'reachable', 'link-hello']], 'and the ledger records the link-hello cause');
  } finally {
    link.configure(null);
    link._resetForTests();
    catalog._resetForTests();
    machineRegistry._resetMachineRegistryStateForTests();
    plannedRestart._resetPlannedRestartsForTests();
  }
});


// ---------------------------------------------------------------------------------------------
// The ambient scope's LIVE re-read inside the reconciler
// ---------------------------------------------------------------------------------------------

test('a revocation raised between the link read and the dial stops both the dial and the hold', () => {
  const h = harness();
  let calls = 0;
  // Call 1 is the loop's cheap skip; call 2 is the re-read that lands AFTER `linkFor` and immediately
  // BEFORE `openLink` — the first I/O this loop performs for the machine.
  const result = watch.reconcileWatches([machineRow(M1)], {
    link: h.link, admitted: () => { calls += 1; return calls === 1; },
  });

  assert.equal(calls, 2, 'the live admission is re-read immediately before the dial');
  assert.deepEqual(h.state.openCalls, [], 'a revoked machine is NOT dialled');
  assert.equal(h.state.holds, 0, 'and never watched');
  assert.deepEqual(result, { held: [], released: [] });
});

test('a revocation immediately before the HOLD releases the watch that machine already held', () => {
  const h = harness();
  watch.reconcileWatches([machineRow(M1)], { link: h.link }); // tick 1: M1 dialled + watched
  assert.equal(h.state.holds, 1);
  assert.equal(h.link.linkFor(M1).catalogWatched, true);

  let calls = 0;
  // Calls 1-2 admit (the cheap skip, then the pre-dial re-read); call 3 is the re-read immediately
  // before the HOLD, which refuses — the already-watched branch is re-read too.
  const result = watch.reconcileWatches([machineRow(M1)], {
    link: h.link, admitted: () => { calls += 1; return calls <= 2; },
  });

  assert.equal(calls, 3, 'the live admission is re-read again immediately before the hold');
  assert.deepEqual(h.state.openCalls, [M1], 'no second dial (the link was already there)');
  assert.equal(h.state.holds, 1, 'a revoked machine is never re-held');
  assert.equal(h.link.linkFor(M1).catalogWatched, false, 'and the watch it held is released on THIS tick');
  assert.equal(h.state.releases, 1);
  assert.deepEqual(result, { held: [], released: [M1] });
});

test('with the hold API absent (no hold/release/predicate) the module holds nothing and never throws', async () => {
  catalog._resetForTests();
  watch._resetForTests();
  const machine = machineRow(M1);
  const requested = [];
  const legacyLink = {
    openLink: () => ({ machineInstanceId: M1 }),
    requestSessionList: async () => { requested.push(M1); return { ok: true, rows: [], frame: {} }; },
  };
  catalog.configure(catalogDeps([machine], legacyLink));

  const reconciled = watch.reconcileWatches([machine], { link: legacyLink });
  assert.deepEqual(reconciled, { held: [], released: [] }, 'a link API without the hold functions never holds');
  assert.equal(counters().watches.held, 0);

  // Today's behaviour, exactly: every sweep still fetches.
  await catalog.refreshAll();
  await catalog.refreshAll();
  assert.deepEqual(requested, [M1, M1], 'both ticks fetched — nothing is skipped');
  assert.equal(counters().fetches.sweep, 2);
  assert.equal(counters().skipped.sweep, 0);
});

// ---------------------------------------------------------------------------------------------
// The mesh reconcile goes through refreshIfStale(row, { trigger: 'mesh' })
// ---------------------------------------------------------------------------------------------

test("a mesh tick through refreshIfStale skips on a current stream and counts skipped.mesh", async () => {
  const h = harness();
  catalog.recordSessionList(M1, ROWS[M1]);
  seedStream(h, M1);
  const before = counters();

  const result = await catalog.refreshIfStale(machineRow(M1), { trigger: 'mesh' });

  assert.deepEqual(result, { ok: true, skipped: 'stream_current' });
  assert.deepEqual(h.state.listRequests, []);
  assert.equal(counters().skipped.mesh - before.skipped.mesh, 1);
  assert.equal(counters().fetches.mesh - before.fetches.mesh, 0, 'a skip is never also a fetch');

  const idLookup = await catalog.refreshIfStale(M1, { trigger: 'mesh' }, {}); // accepts a row OR an id
  assert.deepEqual(idLookup, { ok: true, skipped: 'stream_current' });
  assert.equal(counters().skipped.mesh - before.skipped.mesh, 2);
});

test('a mesh tick on a stale stream fetches once and counts fetches.mesh', async () => {
  const h = harness();
  catalog.recordSessionList(M1, ROWS[M1]);
  seedStream(h, M1);
  h.setCurrent(false);
  const before = counters();

  const result = await catalog.refreshIfStale(M1, { trigger: 'mesh' }, {});

  assert.equal(result.ok, true);
  assert.equal(result.skipped, undefined, 'a fetch result, not a skip');
  assert.deepEqual(h.state.listRequests, [M1]);
  assert.equal(counters().fetches.mesh - before.fetches.mesh, 1);
});

test('refreshIfStale never throws — a faulting fetch resolves machine_unreachable', async () => {
  const h = harness();
  h.link.requestSessionList = async () => { throw new Error('box_boom'); };
  const result = await catalog.refreshIfStale(M1, { trigger: 'mesh' }, {});

  assert.equal(result.ok, false);
  assert.equal(result.code, 'machine_unreachable');
  assert.match(result.error, /box_boom/);
});

test('(wiring): server/init/13.js routes the hub-bridge mesh reconcile through refreshIfStale', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '13.js'), 'utf8');
  assert.ok(
    source.includes("fetchCatalog: (machineOrId) => S.remoteMachineCatalog.refreshIfStale(machineOrId, { trigger: 'mesh' })"),
    'the mesh dep must be refreshIfStale(row, {trigger:"mesh"}), not fetchCatalog',
  );
  assert.equal(source.includes('S.remoteMachineCatalog.fetchCatalog(machineOrId)'), false,
    'the old forced fetchCatalog wiring is gone');
});

// ---------------------------------------------------------------------------------------------
// The forced callers keep fetching, counted under their own trigger
// ---------------------------------------------------------------------------------------------

test('onLinkReady still fetches on a fresh socket and counts fetches.linkReady', async () => {
  const h = harness();
  catalog.recordSessionList(M1, ROWS[M1]);
  const open = h.link.openLink(machineRow(M1));
  const before = counters();

  const result = await catalog.onLinkReady(open, {});

  assert.equal(result.ok, true, 'the hello fetch is FORCED — a new socket starts with an empty cursor');
  assert.deepEqual(h.state.listRequests, [M1], 'exactly one list frame');
  assert.equal(counters().fetches.linkReady - before.fetches.linkReady, 1);
  assert.equal(counters().skipped.sweep + counters().skipped.mesh, before.skipped.sweep + before.skipped.mesh,
    'a forced fetch is never a skip');
});

test('a direct fetchCatalog counts as `other`, and the counter vocabulary is fixed', async () => {
  const h = harness();
  const before = counters();

  await catalog.fetchCatalog(M1, {});

  assert.deepEqual(h.state.listRequests, [M1]);
  assert.equal(counters().fetches.other - before.fetches.other, 1);
  assert.deepEqual(Object.keys(counters()), ['fetches', 'skipped', 'watches']);
  assert.deepEqual(Object.keys(counters().fetches), ['sweep', 'mesh', 'linkReady', 'create', 'kill', 'bridge', 'ready', 'other']);
  assert.deepEqual(Object.keys(counters().skipped), ['sweep', 'mesh']);
  assert.deepEqual(Object.keys(counters().watches), ['held', 'released']);
});

test('an unknown trigger is counted as `other` and a disabled/unreachable machine is not counted at all', async () => {
  const machines = [machineRow(M1, { enabled: false }), machineRow(M2, { health: 'unreachable' }), machineRow(M3)];
  const h = harness({ machines });
  const before = counters();

  watch.noteFetch('not-a-trigger');
  assert.equal(counters().fetches.other - before.fetches.other, 1);

  assert.deepEqual((await catalog.fetchCatalog(M1, {})).code, 'machine_disabled');
  assert.deepEqual((await catalog.fetchCatalog(M2, {})).code, 'machine_unreachable');
  assert.equal(counters().fetches.other - before.fetches.other, 1, 'neither early return counted a fetch');
  assert.equal(counters().fetches.sweep - before.fetches.sweep, 0);

  assert.equal((await catalog.fetchCatalog(M3, {})).ok, true);
  assert.equal(counters().fetches.other - before.fetches.other, 2);
  assert.deepEqual(h.state.listRequests, [M3]);
});
});
