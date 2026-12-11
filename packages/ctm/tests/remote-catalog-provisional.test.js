'use strict';

// The box-boot provisional-catalog handling: a box that answers mid-restore must not blank the hub's view.
//
// Incident: the hub asked a box for its session list 0.5 s after the box restarted; the box answered
// `{type:'sessions', restoring:true, sessions:[]}` (its restore had not finished), the hub stored
// `{rows:[], ok:true}`, called it healthy and never re-asked — every box session vanished from the hub
// sidebar for 3 hours. The informer rule: a list taken while the SOURCE says it is still restoring is
// not a synced list.
//
// a provisional (restoring) reply with 0 rows over an entry of 31 keeps all 31; the SAME
// fixture without the provisional bit empties the entry (the meta-test that proves the path).
// a provisional list MERGES: rows it names replace their entry by id, ids it omits are kept.
// a later non-provisional list replaces exactly, and clears the flag.
// `hasHealthyCatalog` is false while the baseline frame says `restoring`, true once a
// non-restoring frame lands on the same socket/generation.
// a frame with no `restoring` at all behaves exactly as today.
// a provisional-ONLY machine still counts as pending; a machine that ever held a full list
// is settled, even if a later provisional list flips the flag back.
// a seed gate that refuses logs `seed-skipped … reason=catalog_asked|machine_unreachable`
// once per (machine, reason) per 60 s on the injected clock.
// a full list delivery logs `[remote-catalog] list …`; a reconstructed delta logs nothing.
// the `[machine-link] open` line names the link kind.
// a `complete:false` push frame merges (never shrinks); `complete:true` replaces; no `complete`
// field replaces (an older box keeps today's behaviour).
// the same three shapes on the solicited path (the `fetchCatalog` reply).
// a `complete:false` frame writes no last-good and does not settle the machine (still pending).
// a `sessions-delta` frame resolved into a full list carries its `complete` through to
// `onSessionList`, so a delta whose resolved set omits an id keeps it when `complete:false`.
// the `[remote-catalog] list` line names `complete=0` / `complete=1` (absent means 1).
// 200 alternating incomplete/full frames never drop an id until a full frame omits it.
//
// Hermetic: no socket opens, no wall clock, no timers left running — the shared link fixtures own the
// fake box socket and the timer harness, and every dependency (`now`, `log`, `registry`) is injected.
//
// @test-inputs: ../lib/remote-machine-catalog.js ../lib/remote-catalog-request.js ../lib/remote-machine-link.js ../lib/remote-machine-link-catalog.js ../lib/remote-machine-catalog/ ../lib/remote-machine-link/

const test = require('node:test');
const assert = require('node:assert/strict');

const catalog = require('../lib/remote-machine-catalog');
const request = require('../lib/remote-catalog-request');
const link = require('../lib/remote-machine-link');
const fixtures = require('./helpers/remote-machine-link-fixtures');

const BOX = 'wp-boot-box';
const LOCAL_ID = 'wp-boot-hub';
const T0 = 1_794_491_679_600;

/** The registry view row for a machine, as `machineRows` would serve it. */
function machineRow(instanceId, overrides = {}) {
  return {
    instanceId, displayName: instanceId, url: `http://127.0.0.1:9/${instanceId}`,
    enabled: true, health: 'reachable', ...overrides,
  };
}

/**
 * The catalog module's own seam (the harness tests/remote-machine-catalog-pending.test.js uses): a
 * registry, a stubbed LINK whose reply the caller can change between fetches, and injected log/now.
 * A fully wired identity/ledger peer keeps the ingest fence on the "no verdict" path.
 */
function catalogHarness({ machines = [machineRow(BOX)], rows = [], frame = {}, lines = [] } = {}) {
  const state = { rows, frame };
  const deps = {
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    link: {
      openLink: (row) => ({ machineInstanceId: row.instanceId }),
      requestSessionList: async () => ({ ok: true, rows: state.rows, frame: state.frame }),
    },
    localSession: () => false,
    localInstanceId: () => LOCAL_ID,
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => T0,
    log: { warn() {}, error() {}, log: (line) => lines.push(String(line)) },
  };
  catalog._resetForTests();
  catalog.configure(deps);
  return { deps, state, lines };
}

/** The CONTROL link (the catalog lane's home), handshaked with the fake box. */
function controlLink(h) {
  const l = link.openLink(fixtures.BOX, h.deps);
  assert.ok(l, 'openLink returns the control link for a reachable registered machine');
  assert.equal(l.kind, 'control');
  const socket = fixtures.FakeBoxSocket.last();
  socket.hello();
  assert.equal(l.ready, true, 'the fake box handshaked');
  return { link: l, socket };
}

test.afterEach(() => {
  fixtures.FakeBoxSocket.reset();
  link._resetForTests();
  catalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Merge, and the meta-test that proves the path is reached
// ---------------------------------------------------------------------------------------------

test('a provisional reply never shrinks the entry (31 rows survive a mid-restore rows=0)', async () => {
  const rows31 = Array.from({ length: 31 }, (_, index) => ({ id: `box-${index}` }));
  const { deps, state } = catalogHarness({ rows: rows31, frame: { restoring: false } });

  await catalog.fetchCatalog(BOX, deps);
  assert.equal(catalog.catalogFor(BOX).rows.length, 31, 'the box delivered its full list');
  assert.equal(catalog.catalogFor(BOX).provisional, false, 'a non-provisional list clears the flag');

  // META: the same fixture, the same 0-row reply, WITHOUT the provisional bit — today's replace
  // empties the entry. This is the behaviour the fix changes, and it is reached (not skipped).
  state.rows = [];
  state.frame = {};
  await catalog.fetchCatalog(BOX, deps);
  assert.equal(catalog.catalogFor(BOX).rows.length, 0, 'meta: without restoring the 0-row reply replaces');

  // Now the fix: re-seed, then the very same 0-row reply WITH restoring:true.
  state.rows = rows31;
  state.frame = { restoring: true };
  await catalog.fetchCatalog(BOX, deps);
  assert.equal(catalog.catalogFor(BOX).rows.length, 31);
  state.rows = [];
  await catalog.fetchCatalog(BOX, deps);
  assert.equal(catalog.catalogFor(BOX).rows.length, 31, 'a provisional reply never shrinks the catalog');
  assert.equal(catalog.catalogFor(BOX).provisional, true, 'the entry records the provisional baseline');
  assert.equal(catalog.catalogSessionIds(BOX).size, 31, 'the byId index still names every kept id');
});

test('a frame with no `restoring` field behaves exactly as today', async () => {
  const { deps, state } = catalogHarness({ rows: [{ id: 'A' }, { id: 'C' }], frame: {} });

  await catalog.fetchCatalog(BOX, deps);
  state.rows = [{ id: 'A' }];
  await catalog.fetchCatalog(BOX, deps);

  assert.deepEqual(catalog.catalogFor(BOX).rows.map((row) => row.id), ['A'], 'an untagged reply replaces, never merges');
  assert.equal(catalog.catalogFor(BOX).provisional, false);
});

// ---------------------------------------------------------------------------------------------
// The merge rule, then the replace that ends it
// ---------------------------------------------------------------------------------------------

test('a provisional list merges by id; a later non-provisional list replaces', async () => {
  const { deps, state } = catalogHarness({ rows: [{ id: 'A', label: 'old' }, { id: 'C' }], frame: {} });
  await catalog.fetchCatalog(BOX, deps);

  state.rows = [{ id: 'A', label: 'new' }, { id: 'B' }];
  state.frame = { restoring: true };
  await catalog.fetchCatalog(BOX, deps);

  const merged = catalog.catalogFor(BOX);
  assert.deepEqual(merged.rows.map((row) => row.id), ['A', 'B', 'C'], '{A,C} + provisional {A,B} = {A,B,C}');
  assert.equal(merged.rows.find((row) => row.id === 'A').label, 'new', "A's fields come from the provisional list");
  assert.equal(merged.provisional, true);

  state.rows = [{ id: 'A' }];
  state.frame = { restoring: false };
  await catalog.fetchCatalog(BOX, deps);

  assert.deepEqual(catalog.catalogFor(BOX).rows.map((row) => row.id), ['A'], 'a full list still removes what it omits');
  assert.equal(catalog.catalogFor(BOX).provisional, false);
});

// ---------------------------------------------------------------------------------------------
// A provisional-only machine is still pending
// ---------------------------------------------------------------------------------------------

test('a provisional-only machine counts as pending; one that held a full list does not', async () => {
  const { deps, state } = catalogHarness({ rows: [], frame: { restoring: true } });

  assert.equal(catalog.catalogPendingCount(), 1, 'no list delivered at all');
  await catalog.fetchCatalog(BOX, deps);
  assert.equal(catalog.catalogPendingCount(), 1, 'a provisional-only entry is still pending — its ids are coming');

  state.frame = { restoring: false };
  state.rows = [{ id: 'A' }];
  await catalog.fetchCatalog(BOX, deps);
  assert.equal(catalog.catalogPendingCount(), 0, 'a full list settled it');

  // A later provisional list must not un-settle a machine that already answered.
  state.frame = { restoring: true };
  state.rows = [];
  await catalog.fetchCatalog(BOX, deps);
  assert.equal(catalog.catalogFor(BOX).provisional, true, 'the flag is back on');
  assert.equal(catalog.catalogPendingCount(), 0, 'but its ids were classified — never pending again');
});

// ---------------------------------------------------------------------------------------------
// A restoring baseline is not a healthy catalog
// ---------------------------------------------------------------------------------------------

test('hasHealthyCatalog is false while the baseline says restoring, true after a ready frame', () => {
  const h = fixtures.makeDeps();
  const { link: l, socket } = controlLink(h);

  socket.frame({ type: 'sessions', restoring: true, sessions: [{ id: 'box-1' }], listSeq: 1 });
  assert.equal(request.hasHealthyCatalog(l), false, 'the box says it is still restoring');
  assert.equal(link.isSessionStreamCurrent(l), false, 'so the 15 s sweep keeps re-asking');

  socket.frame({ type: 'sessions', restoring: false, sessions: [{ id: 'box-1' }], listSeq: 2 });
  assert.equal(request.hasHealthyCatalog(l), true, 'the same socket and generation, now a synced list');
  assert.equal(link.isSessionStreamCurrent(l), true);
  link.closeLink(l);
});

// ---------------------------------------------------------------------------------------------
// The seed gates that used to be silent
// ---------------------------------------------------------------------------------------------

test('a hello whose pending list was already flushed logs seed-skipped reason=catalog_asked', () => {
  const lines = [];
  const h = fixtures.makeDeps({ now: () => T0, log: { warn() {}, log: (line) => lines.push(String(line)) } });
  const l = link.openLink(fixtures.BOX, h.deps);
  const socket = fixtures.FakeBoxSocket.last();

  link.requestSessionList(l, h.deps); // queued while dialing: THIS hello flushes it, so the seed is skipped
  socket.hello();

  assert.deepEqual(lines.filter((line) => line.includes('seed-skipped')),
    [`[remote-catalog] seed-skipped id=${fixtures.BOX} reason=catalog_asked kind=control health=reachable`]);
  link.closeLink(l);
});

test('the machine_unreachable gate logs one line per (machine, reason) per 60 s', async () => {
  let now = T0;
  const lines = [];
  const machines = [machineRow(BOX, { health: 'unknown' })];
  const deps = {
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    now: () => now,
    log: { warn() {}, error() {}, log: (line) => lines.push(String(line)) },
  };
  catalog._resetForTests();
  catalog.configure(deps);
  const machineLink = { machineInstanceId: BOX, kind: 'control' };
  const line = `[remote-catalog] seed-skipped id=${BOX} reason=machine_unreachable kind=control health=unknown`;

  const first = await catalog.onLinkReady(machineLink, deps);
  assert.equal(first.code, 'machine_unreachable', 'the health gate still refuses');
  assert.deepEqual(lines, [line]);

  await catalog.onLinkReady(machineLink, deps); // same machine, same reason, inside the window
  assert.equal(lines.length, 1, 'a repeat inside 60 s is not logged');

  now += 60_001;
  await catalog.onLinkReady(machineLink, deps);
  assert.equal(lines.length, 2, 'a repeat after 60 s is');
  assert.equal(lines[1], line);
});

// ---------------------------------------------------------------------------------------------
// Full-list delivery is visible, a reconstructed delta is not
// ---------------------------------------------------------------------------------------------

test('a full list logs `[remote-catalog] list`; a reconstructed delta logs nothing', () => {
  const lines = [];
  const h = fixtures.makeDeps({ log: { warn() {}, log: (line) => lines.push(String(line)) } });
  const { socket } = controlLink(h);
  lines.length = 0; // the open line is asserted below

  socket.frame({ type: 'sessions', restoring: false, sessions: [{ id: 's1' }, { id: 's2' }], listSeq: 1 });
  assert.deepEqual(lines, [`[remote-catalog] list id=${fixtures.BOX} rows=2 restoring=0 complete=1`]);

  lines.length = 0;
  socket.frame({ type: 'sessions', restoring: true, sessions: [], listSeq: 2 });
  assert.deepEqual(lines, [`[remote-catalog] list id=${fixtures.BOX} rows=0 restoring=1 complete=1`], 'the readiness bit is in the line');

  // Verified premise: `resolveLinkFrame` rebuilds a delta into a `sessions`-shaped frame, so a delta
  // DOES reach deliverSessionList — the caller marks it, and the lane logs nothing for it.
  lines.length = 0;
  socket.frame({
    type: 'sessions-delta', restoring: true, listSeq: 3, baseSeq: 2,
    upsert: [{ id: 's3' }], remove: [], order: ['s3'],
  });
  assert.deepEqual(lines, [], 'a delta is reconstructed, never logged as a list delivery');
  assert.equal(catalog.catalogPendingCount(), 0);
});

// ---------------------------------------------------------------------------------------------
// The open line names the link kind
// ---------------------------------------------------------------------------------------------

test('the `[machine-link] open` line carries kind=', () => {
  const lines = [];
  const h = fixtures.makeDeps({ log: { warn() {}, log: (line) => lines.push(String(line)) } });
  const l = link.openLink(fixtures.BOX, h.deps);
  fixtures.FakeBoxSocket.last().hello();

  assert.deepEqual(lines.filter((line) => line.startsWith('[machine-link] open')),
    [`[machine-link] open id=${fixtures.BOX} kind=control attempts=0`]);
  link.closeLink(l);
});

// ---------------------------------------------------------------------------------------------
// Hub completeness — a `complete:false` frame never shrinks
// ---------------------------------------------------------------------------------------------

/** The catalog's ids for the fixture box, sorted — order-insensitive so a merge's tail is not pinned. */
function boxIds() {
  return [...catalog.catalogSessionIds(fixtures.BOX)].sort();
}

test('a complete:false frame merges on the push path; complete:true and an absent field both replace', () => {
  const h = fixtures.makeDeps();
  const { socket } = controlLink(h);

  socket.frame({ type: 'sessions', complete: true, sessions: [{ id: 'A' }, { id: 'B' }, { id: 'C' }], listSeq: 1 });
  assert.deepEqual(boxIds(), ['A', 'B', 'C'], 'the full frame seeds A,B,C');

  socket.frame({ type: 'sessions', complete: false, sessions: [{ id: 'A' }], listSeq: 2 });
  assert.deepEqual(boxIds(), ['A', 'B', 'C'], 'complete:false MERGES — the omitted ids survive');
  assert.equal(catalog.catalogFor(fixtures.BOX).provisional, true, 'the entry records the incomplete baseline');

  socket.frame({ type: 'sessions', complete: true, sessions: [{ id: 'B' }, { id: 'C' }], listSeq: 3 });
  assert.deepEqual(boxIds(), ['B', 'C'], 'complete:true replaces (A is removed)');

  socket.frame({ type: 'sessions', sessions: [{ id: 'B' }], listSeq: 4 });
  assert.deepEqual(boxIds(), ['B'], 'an absent complete field is complete — it replaces, never merges');
});

test('a complete:false reply merges on the solicited path; complete:true and an absent field both replace', async () => {
  const { deps, state } = catalogHarness({ rows: [{ id: 'A' }, { id: 'B' }, { id: 'C' }], frame: { complete: true } });
  await catalog.fetchCatalog(BOX, deps);
  assert.deepEqual([...catalog.catalogSessionIds(BOX)].sort(), ['A', 'B', 'C']);

  state.frame = { complete: false };
  state.rows = [{ id: 'A' }];
  await catalog.fetchCatalog(BOX, deps);
  assert.deepEqual([...catalog.catalogSessionIds(BOX)].sort(), ['A', 'B', 'C'], 'the solicited path honours complete:false');

  state.frame = { complete: true };
  state.rows = [{ id: 'B' }, { id: 'C' }];
  await catalog.fetchCatalog(BOX, deps);
  assert.deepEqual([...catalog.catalogSessionIds(BOX)].sort(), ['B', 'C'], 'complete:true replaces');

  state.frame = {};
  state.rows = [{ id: 'B' }];
  await catalog.fetchCatalog(BOX, deps);
  assert.deepEqual([...catalog.catalogSessionIds(BOX)].sort(), ['B'], 'an absent complete field is complete (old box)');
});

test('a complete:false frame writes no last-good and never settles the machine', () => {
  // The PUSH path passes `undefined` deps to recordSessionList, so `catalogPendingCount()`'s registry
  // view must be the injected one — configure it before the link delivers anything.
  catalog._resetForTests();
  catalog.configure({
    registry: { listMachines: () => ({ machines: [machineRow(fixtures.BOX)], hubNetworkSuspect: false }) },
    lastGoodPath: () => '',
  });
  const h = fixtures.makeDeps();
  const { socket } = controlLink(h);

  socket.frame({ type: 'sessions', complete: false, sessions: [{ id: 'A' }], listSeq: 1 });
  assert.deepEqual(catalog.catalogFor(fixtures.BOX).rows.map((row) => row.id), ['A'], 'the incomplete frame is still recorded');
  assert.equal(catalog.lastGoodFor(fixtures.BOX), null, 'complete:false never reaches the last-good store');
  assert.equal(catalog.catalogPendingCount(), 1, 'it never settles (_nonProvisionalSeen untouched)');

  socket.frame({ type: 'sessions', complete: true, sessions: [{ id: 'A' }], listSeq: 2 });
  assert.equal(catalog.catalogPendingCount(), 0, 'a complete frame settles it');
  assert.equal(catalog.lastGoodFor(fixtures.BOX).rows.length, 1, 'and it writes last-good');
});

test('a delta-resolved frame carries `complete` through (a complete:false delta omits without deleting)', () => {
  const h = fixtures.makeDeps();
  const { socket } = controlLink(h);

  socket.frame({ type: 'sessions', complete: true, sessions: [{ id: 'A' }, { id: 'B' }, { id: 'C' }], listSeq: 1 });
  assert.deepEqual(boxIds(), ['A', 'B', 'C']);

  // The delta removes B; its resolved row set is [A,C]. complete:false ⇒ the omission carries no deletion.
  socket.frame({ type: 'sessions-delta', complete: false, baseSeq: 1, listSeq: 2, remove: ['B'], order: ['A', 'C'] });
  assert.deepEqual(boxIds(), ['A', 'B', 'C'], 'the resolved frame carried complete:false through to onSessionList');

  // The same resolved shape with complete:true DOES remove B.
  socket.frame({ type: 'sessions-delta', complete: true, baseSeq: 2, listSeq: 3, remove: ['B'], order: ['A', 'C'] });
  assert.deepEqual(boxIds(), ['A', 'C'], 'complete:true on the resolved frame replaces');
});

test('the `[remote-catalog] list` line names complete=0 / complete=1 (absent ⇒ 1)', () => {
  const lines = [];
  const h = fixtures.makeDeps({ log: { warn() {}, log: (line) => lines.push(String(line)) } });
  const { socket } = controlLink(h);
  lines.length = 0; // the open line is asserted elsewhere

  socket.frame({ type: 'sessions', complete: false, sessions: [{ id: 's1' }], listSeq: 1 });
  assert.deepEqual(lines, [`[remote-catalog] list id=${fixtures.BOX} rows=1 restoring=0 complete=0`]);

  lines.length = 0;
  socket.frame({ type: 'sessions', complete: true, sessions: [{ id: 's1' }], listSeq: 2 });
  assert.deepEqual(lines, [`[remote-catalog] list id=${fixtures.BOX} rows=1 restoring=0 complete=1`]);

  lines.length = 0;
  socket.frame({ type: 'sessions', sessions: [{ id: 's1' }], listSeq: 3 });
  assert.deepEqual(lines, [`[remote-catalog] list id=${fixtures.BOX} rows=1 restoring=0 complete=1`], 'absent complete ⇒ 1 (old box)');
});

test('200 alternating incomplete/full frames never drop T until a full frame omits it (meta)', async () => {
  const ALL = Array.from({ length: 69 }, (_, index) => ({ id: `t-${index}` }));
  const T = 't-68'; // the highest index: no subset below names it, so any survival is the MERGE
  const SIZES = [0, 1, 19, 46];
  const { deps, state } = catalogHarness({ rows: ALL, frame: { complete: true } });
  await catalog.fetchCatalog(BOX, deps);
  assert.equal(catalog.catalogSessionIds(BOX).size, 69, 'the catalog starts at 69 ids');

  for (let i = 0; i < 200; i += 1) {
    if (i % 2 === 0) {
      const size = SIZES[(i / 2) % SIZES.length];
      state.frame = { complete: false };      // a withheld-rows subset (never names T)
      state.rows = ALL.slice(0, size);
    } else {
      state.frame = { complete: true };       // a full frame (names all 69, T included)
      state.rows = ALL.slice();
    }
    await catalog.fetchCatalog(BOX, deps);
    assert.equal(catalog.catalogSessionIds(BOX).has(T), true, `id T must survive frame ${i}`);
  }

  state.frame = { complete: true };
  state.rows = ALL.filter((row) => row.id !== T);
  await catalog.fetchCatalog(BOX, deps);
  assert.equal(catalog.catalogSessionIds(BOX).has(T), false, 'a final complete:true frame without T removes it');
});
