'use strict';

// The LINK half of "a hello is a reachability observation".
//
// On a hub the box-a control link reopened at 18:15:44.4Z (`[machine-link]
// open`), the registry still said `unknown` until 18:15:46, and lib/remote-machine-catalog.js's
// `onLinkReady` refused the seed with `machine_unreachable` — so the browser kept box-a's sessions
// parked as "remote-mirror" rows while their live list was already being fetched.
//
//   *  a CONTROL, non-reach link's hello runs the reachability note FIRST and only then seeds the
//      catalog (`fetchCatalog(…, {trigger:'linkReady'})`) — no `machine_unreachable`. A viewer
//      link and a reach leg write no observation at all.
//   *  a note that REJECTS still runs `onLinkReady`, and is REPORTed exactly once.
//   *  one `[remote-catalog] seed id=… trigger=… ok=… rows=… ms=…` line per COMPLETED fetch.
//
// No wall clock and no real sleep anywhere (tools/test-timing-lint.js TM-2): the link's socket, timers
// and deps are the shared fixtures, and the one macrotask flush is a queue drain, not a duration.
//
// @test-inputs: ../lib/remote-machine-link.js ../lib/remote-machine-link-helpers.js ../lib/remote-machine-catalog.js ../lib/machine-registry.js ../lib/box-keep-awake.js ../lib/remote-machine-catalog/ ../lib/remote-machine-link/

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const link = require('../lib/remote-machine-link');
const helpers = require('../lib/remote-machine-link-helpers');
const catalog = require('../lib/remote-machine-catalog');
const registry = require('../lib/machine-registry');
const keepAwake = require('../lib/box-keep-awake');
const fixtures = require('./helpers/remote-machine-link-fixtures');

const BOX = fixtures.BOX;
const T0 = 1_794_491_679_600;

/** Drain the macrotask queue: every promise chain in the note/seed path has settled by then. */
function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** In-memory stand-in for db.js's machine owner functions (writes go through dispatchOwnerMutation). */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  return {
    rows,
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    recordMachineProbe(instanceId, patch) {
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
      });
      return 1;
    },
  };
}

/** The registry view row for the fixture box, as `_machineView` would serve it (health at `unknown`). */
function boxRow(overrides = {}) {
  return {
    instanceId: BOX, displayName: 'Box Alpha', url: fixtures.BOX_URL, memdaUrl: '',
    enabled: 1, health: 'unknown', healthDetail: '', lastSeenAt: 0, ...overrides,
  };
}

test.afterEach(() => {
  fixtures.FakeBoxSocket.reset();
  link._resetForTests();
  catalog._resetForTests();
  registry._resetMachineRegistryStateForTests();
});

// ---------------------------------------------------------------------------------------------
// The observation lands BEFORE the seed, and the seed happens at all
// ---------------------------------------------------------------------------------------------

test('a control link hello for a machine at `unknown` notes the observation first, then seeds', async () => {
  const order = [];
  const health = { value: 'unknown' };
  const h = fixtures.makeDeps({
    // The row the link reads IS the verdict: `unknown` until the box's own hello observes it.
    machineRow: (id) => (id === BOX ? { instanceId: BOX, displayName: 'Box Alpha', url: fixtures.BOX_URL, enabled: true, health: health.value } : null),
    noteLinkHello: (id) => {
      order.push(['note', id, health.value]);
      health.value = 'reachable'; // the registry write the note performs, in one line
      return Promise.resolve({ changed: true, from: 'unknown', to: 'reachable' });
    },
    onLinkReady: (l) => { order.push(['seed', l.machineInstanceId, health.value]); },
  });

  fixtures.readyLink(h);
  await flush(); // the dial ran the handshake once; the assertions below are the SECOND hello
  order.length = 0;
  health.value = 'unknown';

  const socket = fixtures.FakeBoxSocket.last();
  socket.hello();
  assert.deepEqual(order, [['note', BOX, 'unknown']], 'the note is issued synchronously, exactly as before');

  await flush();
  assert.deepEqual(order, [['note', BOX, 'unknown'], ['seed', BOX, 'reachable']],
    'the seed waits for the note: the catalog reads the verdict the note just wrote');
});

test('an ALREADY-reachable machine seeds synchronously — its note can only move lastSeenAt', async () => {
  const order = [];
  const h = fixtures.makeDeps({
    noteLinkHello: () => { order.push('note'); return Promise.resolve({ changed: false, from: 'reachable', to: 'reachable' }); },
    onLinkReady: () => { order.push('seed'); },
    // The fixture's machine row is `reachable`, which is the pre-change kick-off this must preserve:
    // the reconnect path's `list` is not pushed a turn later for a verdict that cannot move.
  });

  fixtures.readyLink(h);
  assert.deepEqual(order, ['note', 'seed'], 'no wait: the catalog gate already passes on the verdict in hand');
});

test('(integration): a machine at `unknown` still gets its live list seeded — no machine_unreachable', async () => {
  const db = createFakeDb([boxRow()]);
  const lines = [];
  const catalogDeps = {
    db,
    registry,
    link: {
      openLink: () => ({ machineInstanceId: BOX }),
      requestSessionList: async () => ({ ok: true, rows: [{ id: 'sess-1', title: 'box session' }] }),
    },
    now: () => T0,
    log: { log: (line) => lines.push(String(line)), warn: (line) => lines.push(String(line)) },
  };
  const h = fixtures.makeDeps({
    // The REAL registry entry point, over the same fake row store the catalog reads.
    noteLinkHello: (id, opts) => registry.noteLinkHello(id, opts, { db, now: () => T0 }),
    onLinkReady: (l) => catalog.onLinkReady(l, catalogDeps),
  });

  fixtures.readyLink(h);
  await flush();

  const entry = catalog.catalogFor(BOX);
  assert.ok(entry, 'the box delivered its list on the very link that just came up');
  assert.deepEqual(entry.rows.map((row) => row.id), ['sess-1']);
  assert.equal(db.rows.get(BOX).health, 'reachable', 'the observation is in the registry the catalog gates on');
  assert.deepEqual(lines.filter((line) => line.includes('[remote-catalog] seed')).length, 1);
  assert.match(lines.find((line) => line.includes('[remote-catalog] seed')), /^\[remote-catalog\] seed id=box-instance-west trigger=linkReady ok=1 rows=1 ms=\d+ restoring=0$/);
  assert.equal(lines.some((line) => line.includes('machine_unreachable')), false);
});

// ---------------------------------------------------------------------------------------------
// A viewer link and a reach leg write no observation
// ---------------------------------------------------------------------------------------------

test('a VIEWER link\'s hello writes no observation — it still ends a planned-restart hold', async () => {
  const noted = [];
  const ended = [];
  const h = fixtures.makeDeps({
    mirrorFor: () => ({ machineInstanceId: BOX, machineName: 'Box Alpha' }),
    noteLinkHello: (id) => { noted.push(id); return Promise.resolve(); },
    notePlannedRestartEnded: (id) => { ended.push(id); return Promise.resolve(); },
  });
  const ctx = fixtures.fakeCtx('tab-1');
  link.interceptRelay(ctx.ctx, { type: 'view', ids: ['sess-1'] }, h.deps);
  const socket = fixtures.FakeBoxSocket.last();
  socket.hello();

  assert.deepEqual(noted, [], 'a session-viewing socket never writes a health verdict');
  assert.deepEqual(ended, [BOX], 'the hello is still the proof of life that ends a hold');
});

test('a REACH leg is excluded from the observation by the reach test', () => {
  const calls = [];
  const d = {
    noteLinkHello: (id) => { calls.push(['noteLinkHello', id]); return Promise.resolve(); },
    notePlannedRestartEnded: (id) => { calls.push(['notePlannedRestartEnded', id]); return Promise.resolve(); },
  };
  const report = (message) => { throw new Error(`unexpected report: ${message}`); };

  helpers.noteHelloNote(d, { kind: 'control', machineInstanceId: BOX }, { isReach: true, report });
  assert.deepEqual(calls, [['notePlannedRestartEnded', BOX]], 'a reach leg carries the session plane only');

  calls.length = 0;
  helpers.noteHelloNote(d, { kind: 'control', machineInstanceId: BOX }, { isReach: false, report });
  assert.deepEqual(calls, [['noteLinkHello', BOX]], 'the control link is where the observation belongs');

  calls.length = 0;
  helpers.noteHelloNote(d, { kind: 'viewer', machineInstanceId: BOX }, { isReach: false, report });
  assert.deepEqual(calls, [['notePlannedRestartEnded', BOX]]);
});

test('the name is fixed by the link KIND — a control link never falls back to the older note', async () => {
  const calls = [];
  const reports = [];
  const d = { notePlannedRestartEnded: (id) => { calls.push(id); return Promise.resolve(); } };

  // A control, non-reach link names `noteLinkHello`. Production carries no seam that re-routes the
  // note to whichever name the caller happened to wire, so a caller that wired only the older name
  // gets ONE report (never a throw into the handshake that just came back) and the older note is not
  // reached — the caller bug stays visible instead of being papered over.
  await helpers.noteHelloNote(d, { kind: 'control', machineInstanceId: BOX }, { isReach: false, report: (message) => reports.push(String(message)) });
  assert.deepEqual(calls, [], 'no name-based fallback on a control link');
  assert.equal(reports.length, 1, `exactly one report: ${JSON.stringify(reports)}`);
  assert.match(reports[0], /noteLinkHello note failed:/);

  // The viewer/reach name needs no fallback either: on its own link kind it is the one that is read.
  await helpers.noteHelloNote(d, { kind: 'viewer', machineInstanceId: BOX }, { isReach: false, report: () => {} });
  await helpers.noteHelloNote(d, { kind: 'control', machineInstanceId: BOX }, { isReach: true, report: () => {} });
  assert.deepEqual(calls, [BOX, BOX], 'the viewer and reach legs keep the older note, unwired-fallback free');
});

// ---------------------------------------------------------------------------------------------
// The same control hello holds the HUB's own sleep assertion
// ---------------------------------------------------------------------------------------------

test('a CONTROL hello holds the hub\'s sleep latch once per hello; a viewer hello never does', () => {
  const spawned = [];
  const children = [];
  const spawn = (file, args, opts) => {
    spawned.push([file, args, opts]);
    const child = new EventEmitter();
    child.pid = 900 + children.length;
    child.exitCode = null;
    child.killed = false;
    child.unref = () => {};
    children.push(child);
    return child;
  };
  try {
    // Darwin + a real install: the only combination that may hold it.
    keepAwake.configure({ platform: 'darwin', env: {}, pid: 5150, isPrimaryInstance: () => true, log: () => {}, spawn });

    const h = fixtures.makeDeps({ noteLinkHello: () => Promise.resolve({ changed: false, from: 'unknown', to: 'reachable' }) });
    const { socket } = fixtures.readyLink(h);
    assert.equal(spawned.length, 1, 'the hub holds it on its first box control-link hello');
    assert.deepEqual(spawned[0], ['/usr/bin/caffeinate', ['-s', '-w', '5150'], { stdio: 'ignore', detached: false }],
      'the HUB holds the assertion for the hub\'s own pid — the same argv its boxes hold for theirs');

    socket.hello();
    assert.equal(spawned.length, 1, 'one latch per process — a second hello spawns nothing');

    children[0].exitCode = 0;
    children[0].emit('exit', 0, null);
    socket.hello();
    assert.equal(spawned.length, 2, 'a child that exited is not the latch: the next hello respawns');

    // A viewer socket is not this hub observing a box — there is nothing to keep awake for.
    spawned.length = 0;
    fixtures.FakeBoxSocket.reset();
    const viewer = fixtures.makeDeps({ mirrorFor: () => ({ machineInstanceId: BOX, machineName: 'Box Alpha' }) });
    const ctx = fixtures.fakeCtx('tab-7');
    link.interceptRelay(ctx.ctx, { type: 'view', ids: ['sess-1'] }, viewer.deps);
    fixtures.FakeBoxSocket.last().hello();
    assert.equal(spawned.length, 0, 'only a CONTROL, non-reach hello holds the hub\'s latch');
  } finally {
    keepAwake.configure(); // the real deps: under `node --test` these can never spawn a caffeinate
  }
});

// ---------------------------------------------------------------------------------------------
// A rejected note is reported once and never blocks the seed
// ---------------------------------------------------------------------------------------------

test('a rejecting note is REPORTed exactly once and the catalog still seeds', async () => {
  const warnings = [];
  const seeds = [];
  const h = fixtures.makeDeps({
    noteLinkHello: () => Promise.reject(new Error('registry write failed')),
    onLinkReady: (l) => { seeds.push(l.machineInstanceId); },
    log: { warn: (line) => warnings.push(String(line)) },
  });

  fixtures.readyLink(h);
  await flush();

  assert.deepEqual(seeds, [BOX], 'the link has just come back: a failed note never costs the list');
  assert.equal(warnings.length, 1, `exactly one report: ${JSON.stringify(warnings)}`);
  assert.match(warnings[0], /noteLinkHello note failed: registry write failed/);
  assert.equal(fixtures.FakeBoxSocket.last().closed, false, 'and the handshake is untouched');
});

test('a note that THROWS synchronously is reported once too', async () => {
  const warnings = [];
  const seeds = [];
  const h = fixtures.makeDeps({
    noteLinkHello: () => { throw new Error('sync boom'); },
    onLinkReady: () => { seeds.push(1); },
    log: { warn: (line) => warnings.push(String(line)) },
  });

  fixtures.readyLink(h);
  await flush();

  assert.equal(seeds.length, 1);
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.match(warnings[0], /noteLinkHello note failed: sync boom/);
});

// ---------------------------------------------------------------------------------------------
// One seed line per completed fetch
// ---------------------------------------------------------------------------------------------

test('exactly one `[remote-catalog] seed` line per completed fetch, success or failure', async () => {
  const lines = [];
  const reachable = {
    db: createFakeDb([boxRow({ health: 'reachable' })]),
    registry,
    link: {
      openLink: () => ({ machineInstanceId: BOX }),
      requestSessionList: async () => ({ ok: true, rows: [{ id: 'sess-1' }, { id: 'sess-2' }] }),
    },
    now: () => T0,
    log: { log: (line) => lines.push(String(line)) },
  };

  const ok = await catalog.fetchCatalog(BOX, reachable, { trigger: 'linkReady' });
  assert.equal(ok.ok, true);
  assert.deepEqual(lines, [`[remote-catalog] seed id=${BOX} trigger=linkReady ok=1 rows=2 ms=0 restoring=0`]);

  // A machine the hub cannot dial: the fetch COMPLETES (with a refusal), so it still logs exactly one
  // line. The registry snapshot is a per-process cache, so the store is re-pointed first.
  catalog._resetForTests();
  const unreachable = { ...reachable, db: createFakeDb([boxRow({ health: 'unreachable' })]) };
  const refused = await catalog.fetchCatalog(BOX, unreachable, { trigger: 'sweep' });
  assert.equal(refused.ok, false);
  assert.deepEqual(lines.slice(1), [`[remote-catalog] seed id=${BOX} trigger=sweep ok=0 rows=0 ms=0 restoring=0`]);
});

test('an unknown machine names itself in the line, and a faulty log never fails the fetch', async () => {
  const lines = [];
  const d = {
    db: createFakeDb([]),
    registry,
    now: () => T0,
    log: { log: (line) => lines.push(String(line)) },
  };

  const missing = await catalog.fetchCatalog('ghost-box', d, {});
  assert.equal(missing.code, 'machine_unknown');
  assert.deepEqual(lines, ['[remote-catalog] seed id=ghost-box trigger=other ok=0 rows=0 ms=0 restoring=0']);

  catalog._resetForTests();
  const throwing = await catalog.fetchCatalog('ghost-box', {
    ...d,
    log: { log: () => { throw new Error('log exploded'); } },
  }, {});
  assert.equal(throwing.code, 'machine_unknown', 'a log fault is REPORT-and-continue, never a fetch failure');
});
