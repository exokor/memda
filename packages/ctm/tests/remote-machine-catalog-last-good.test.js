'use strict';

// The LAST-GOOD store in lib/remote-machine-catalog.js.
//
// After a hub CTM restart EVERY box's sessions were absent for tens of seconds: the in-process
// catalog is never persisted and the fetch only rides the polled sweep/mesh ticks. So each box's last
// NON-provisional ok list is mirrored to one JSON file, restored at boot and shown (parked) through the
// existing stand-in loop in remoteRows until the live list replaces it.
//
// Hermetic by construction: the real lib module is driven with an injected registry/link/db/clock, and
// the store file lives in a per-run temp dir. No server boots, no port is opened, no real network, no
// db is read. `process.env` is never written at module top level (the kill-switch case sets it inside one test).
//
// Fake timers: `node:test`'s `mock.timers` mocks ONLY `setTimeout` (never `setImmediate`), so the
// coalesced write's async fs work still settles on the real event loop. `realSetImmediate` is captured
// at module load — before any test enables the mock — so the poll below can never be faked.
//
// One harness rule, learned the hard way: `mock.timers.reset()` must NOT run while the store's async
// atomic write is still in flight (the reset tears down the mocked timer world under it and the write
// never lands). Every test therefore settles the write with `waitFor(...)` INSIDE the mocked scope and
// resets afterwards. Production is unaffected — nothing resets real timers mid-write.

const { test, before, after, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const catalog = require('../lib/remote-machine-catalog');
const continuity = require('../lib/machine-identity-continuity');
// The fence part directly — `_fenceVerdict`/`_fenceContext` are the part's own exports (the
// barrel surfaces only the public subset), and the part IS the module the barrel runs.
const fencePart = require('../lib/remote-machine-catalog/parts/02-last-good');
const watch = require('../lib/remote-machine-catalog-watch');
// The on-link part directly (`_lastGoodProgramBySession` is a part export the barrel does not
// surface, exactly like the fence helpers above) and the payload seam (`keptRemoteStamp`'s caller).
const onLinkPart = require('../lib/remote-machine-catalog/parts/03-on-link');
const { annotateProgramRows } = require('../lib/program/payload-program.js');

const LOCAL_ID = 'lg-hub-instance';
const M1 = 'lg-box-one';
const M2 = 'lg-box-two';

// Captured before ANY `mock.timers.enable`, so these are always the real primitives.
const realSetTimeout = setTimeout;

let tmpDir = '';
let filePath = '';

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-last-good-'));
  filePath = path.join(tmpDir, 'remote-catalog-last-good.json');
});

after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: temp cleanup is best-effort */ }
});

/** A registry row as `machineRows()` returns it (displayName, never a hostname). */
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

function sessionRow(id, extra = {}) {
  return { id, label: id, type: 'pty', status: 'running', ...extra };
}

/**
 * Poll the real event loop until the async atomic write has landed. Uses a REAL (captured-before-mock)
 * timer rather than `setImmediate`: the store's atomic write (open -> writeFile -> fsync -> rename ->
 * dir fsync) only settles once the loop turns through its timer phase, which a bare `setImmediate`
 * loop never provides under `mock.timers`. Never mocked, because it is captured at module load.
 */
async function waitFor(predicate, tries = 400) {
  for (let i = 0; i < tries; i += 1) {
    if (predicate()) return true;
    await new Promise((resolve) => realSetTimeout(resolve, 2));
  }
  return predicate();
}

/** The store's current contents, or null while it does not exist / is not yet valid JSON. */
function readStore() {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** Wait until the store exists AND holds `predicate(store)`; returns the store (or the last read). */
async function waitForStore(predicate) {
  await waitFor(() => {
    const store = readStore();
    return !!store && predicate(store);
  });
  return readStore();
}

/**
 * The full injected surface. Every value is fake; the only real I/O is the store file in tmpDir.
 * `onWrite` counts calls to `lastGoodPath()` — the write path resolves it exactly once per write, so
 * it is an exact "how many writes did the module attempt" counter (used by the coalesced-write case).
 */
function makeDeps({ machines = [], mirrorTasks = [], onWrite = null } = {}) {
  return {
    registry: { listMachines: () => ({ machines, hubNetworkSuspect: false }) },
    link: {
      openLink: (row) => ({ machineInstanceId: row.instanceId }),
      requestSessionList: async (opened) => ({
        ok: true,
        rows: [{ id: `live-${opened.machineInstanceId}`, label: 'live', type: 'pty', status: 'running' }],
        frame: {},
      }),
    },
    db: { listStartupTasks: () => mirrorTasks },
    localSession: () => false,
    localInstanceId: () => LOCAL_ID,
    ownerLineage: () => false,
    ledgerOwner: () => ({ exists: false, currentOwner: '' }),
    onChange: () => {},
    now: () => 1_000_000,
    log: { warn() {}, error() {}, log() {} },
    lastGoodPath: () => { if (typeof onWrite === 'function') onWrite(); return filePath; },
  };
}

function start(deps) {
  catalog._resetForTests();
  catalog.configure(deps);
  return deps;
}

function removeStore() {
  try { fs.rmSync(filePath, { force: true }); } catch { /* expected: nothing to remove */ }
}

function writeStore(machines) {
  fs.writeFileSync(filePath, JSON.stringify({ v: 1, machines }));
}

// ---------------------------------------------------------------------------------------------
// Coalesced write; provisional lists never write
// ---------------------------------------------------------------------------------------------

test('three rapid non-provisional lists write the file ONCE inside the 5 s coalesce window; a provisional list never writes', async () => {
  removeStore();
  let writes = 0;
  const deps = start(makeDeps({ machines: [machineRow(M1)], onWrite: () => { writes += 1; } }));

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    catalog.recordSessionList(M1, [sessionRow('a')], deps);
    catalog.recordSessionList(M1, [sessionRow('a'), sessionRow('b')], deps);
    catalog.recordSessionList(M1, [sessionRow('a'), sessionRow('b'), sessionRow('c')], deps);
    assert.equal(writes, 0, 'nothing is written inside the coalesce window');

    mock.timers.tick(catalog.LAST_GOOD_WRITE_COALESCE_MS - 1);
    assert.equal(writes, 0, 'still inside the window');

    mock.timers.tick(1);
    assert.equal(writes, 1, 'three rapid lists coalesce into exactly ONE write');
    assert.equal(await waitFor(() => fs.existsSync(filePath)), true, 'the single write lands');

    // A provisional (mid-restore) list is never a stored answer.
    catalog.recordSessionList(M1, [sessionRow('provisional')], deps, { provisional: true });
    mock.timers.tick(catalog.LAST_GOOD_WRITE_COALESCE_MS * 3);
    assert.equal(writes, 1, 'a provisional list never schedules a write');
    await waitFor(() => false, 20);
  } finally {
    mock.timers.reset();
  }

  const store = readStore();
  assert.equal(store.v, 1, 'file shape v1');
  assert.deepEqual(
    store.machines[M1].rows.map((row) => row.id),
    ['a', 'b', 'c'],
    'the single write carries the LAST list (all three collapsed into one)',
  );
  assert.equal(store.machines[M1].fetchedAt, 1_000_000, "fetchedAt is the catalog's own clock");
});

test('no lastGoodPath wired ⇒ no write at all', async () => {
  removeStore();
  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  delete deps.lastGoodPath;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    catalog.recordSessionList(M1, [sessionRow('a')], deps);
    mock.timers.tick(catalog.LAST_GOOD_WRITE_COALESCE_MS * 2);
    await waitFor(() => false, 20); // let any stray async write try (there must be none)
  } finally {
    mock.timers.reset();
  }
  assert.equal(fs.existsSync(filePath), false, 'no path wired ⇒ no file');
});

// ---------------------------------------------------------------------------------------------
// The restored list stands in, parked
// ---------------------------------------------------------------------------------------------

test('after loadLastGood(), remoteRows returns the last-good rows with the parked look', async () => {
  writeStore({ [M1]: { fetchedAt: 1_000_000 - 1000, rows: [sessionRow('restored-1'), sessionRow('restored-2')] } });

  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  const result = await catalog.loadLastGood(deps);
  assert.equal(result.loaded, 1, 'one machine restored');

  const rows = catalog.remoteRows(deps);
  assert.deepEqual(rows.map((row) => row.id), ['restored-1', 'restored-2']);
  for (const row of rows) {
    assert.equal(row.status, 'parked', 'a restored row must never look runnable');
    assert.equal(row.parkReason, 'remote-mirror', 'the existing parked look');
    assert.equal(row.machine, M1);
  }
  // The stand-in is NOT a delivered list — nothing was written into `_catalogs`.
  assert.equal(catalog.catalogFor(M1), null, 'a last-good entry never creates a _catalogs entry');
});

// ---------------------------------------------------------------------------------------------
// The live list replaces the stand-in
// ---------------------------------------------------------------------------------------------

test('the first live non-provisional list replaces the stand-in, and a session absent from it is gone', async () => {
  writeStore({ [M1]: { fetchedAt: 1_000_000, rows: [sessionRow('restored-only')] } });

  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  await catalog.loadLastGood(deps);
  assert.deepEqual(catalog.remoteRows(deps).map((row) => row.id), ['restored-only']);

  catalog.recordSessionList(M1, [sessionRow('live-now')], deps);
  const rows = catalog.remoteRows(deps);
  assert.deepEqual(rows.map((row) => row.id), ['live-now'], 'the live list replaced the stand-in');
  assert.equal(rows[0].status, 'running', 'the live row keeps its OWN status');
  assert.equal(rows[0].parkReason, undefined, 'a live row is never parked');
});

// ---------------------------------------------------------------------------------------------
// The stand-in is not a delivered list
// ---------------------------------------------------------------------------------------------

test('catalogPendingCount() still counts a machine that has only a last-good entry, and the watch policy is not "current"', async () => {
  writeStore({ [M1]: { fetchedAt: 1_000_000, rows: [sessionRow('restored-1')] } });

  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  await catalog.loadLastGood(deps);

  assert.equal(catalog.catalogPendingCount(deps), 1, 'the machine is still pending: nothing was delivered');
  assert.equal(catalog.catalogFor(M1), null, 'no _catalogs entry was created');

  // The watch module's own predicate (_isStreamCurrent, lib/remote-machine-catalog-watch.js) needs an
  // ok `_catalogs` entry: with only a last-good entry it must NOT report the machine current, even
  // though the link claims a current stream. So the periodic call still fetches.
  let fetched = 0;
  const verdict = await watch.refreshIfStale(M1, { trigger: 'sweep' }, {
    catalogFor: (id) => catalog.catalogFor(id),
    link: { linkFor: () => ({ machineInstanceId: M1 }), isSessionStreamCurrent: () => true },
    fetchCatalog: async () => { fetched += 1; return { ok: true }; },
    machineRows: () => [machineRow(M1)],
    report: () => {},
  });
  assert.notEqual(verdict.skipped, 'stream_current', 'a last-good entry never satisfies _isStreamCurrent');
  assert.equal(fetched, 1, 'the live fetch still runs and will replace the stand-in');
});

// ---------------------------------------------------------------------------------------------
// Corrupt and missing files load empty, never throwing
// ---------------------------------------------------------------------------------------------

test('a corrupt file and a missing file each load as empty without throwing', async () => {
  const warnings = [];
  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  deps.log = { warn: (line) => warnings.push(line), error() {}, log() {} };
  catalog.configure(deps);

  // (1) Missing file.
  removeStore();
  let result = await catalog.loadLastGood(deps);
  assert.deepEqual(result, { loaded: 0 });
  assert.equal(warnings.length, 1, 'exactly one warn for a missing file');
  assert.match(warnings[0], /^\[remote-catalog\] last-good load: missing$/);

  // (2) Corrupt JSON.
  warnings.length = 0;
  fs.writeFileSync(filePath, '{ not json');
  result = await catalog.loadLastGood(deps);
  assert.deepEqual(result, { loaded: 0 });
  assert.equal(warnings.length, 1, 'exactly one warn for a parse error');
  assert.match(warnings[0], /^\[remote-catalog\] last-good load: parse$/);

  // (3) Wrong version.
  warnings.length = 0;
  fs.writeFileSync(filePath, JSON.stringify({ v: 2, machines: { [M1]: { fetchedAt: 1_000_000, rows: [] } } }));
  result = await catalog.loadLastGood(deps);
  assert.deepEqual(result, { loaded: 0 });
  assert.equal(warnings.length, 1, 'exactly one warn for a wrong v');
  assert.match(warnings[0], /^\[remote-catalog\] last-good load: version$/);
});

// ---------------------------------------------------------------------------------------------
// No age cap — a 30-day-old entry still loads and stands in, parked
// ---------------------------------------------------------------------------------------------

test('a 30-day-old last-good entry still loads, and remoteRows returns its rows parked', async () => {
  const NOW = 1_800_000_000_000; // a realistic epoch-ms clock; 30 days of it stays positive (the age guard holds)
  const fetchedAt = NOW - 30 * 24 * 60 * 60 * 1000; // 30 days before the injected clock
  writeStore({ [M1]: { fetchedAt, rows: [sessionRow('old-1'), sessionRow('old-2')] } });

  const deps = makeDeps({ machines: [machineRow(M1)] });
  deps.now = () => NOW;
  start(deps);
  const result = await catalog.loadLastGood(deps);
  assert.equal(result.loaded, 1, 'an entry of any age loads — it lives while its machine is registered');

  const rows = catalog.remoteRows(deps);
  assert.deepEqual(rows.map((row) => row.id), ['old-1', 'old-2'], 'its rows stand in');
  for (const row of rows) {
    assert.equal(row.status, 'parked', 'a stand-in never looks runnable');
    assert.equal(row.parkReason, 'remote-mirror', 'the existing parked look');
    assert.equal(row.machine, M1);
    assert.equal(row.lastKnownAt, fetchedAt, 'the stand-in carries its ORIGINAL list age');
  }
  catalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// The write prunes ids the registry no longer lists, but never prunes on uncertainty
// ---------------------------------------------------------------------------------------------

test('a write with the registry listing only M1 drops M2; a registry read that throws or is empty keeps both', async () => {
  const seed = () => writeStore({
    [M1]: { fetchedAt: 998_000, rows: [sessionRow('a-restored')] },
    [M2]: { fetchedAt: 999_000, rows: [sessionRow('b-restored')] },
  });
  const ids = (store) => Object.keys(store.machines).sort();

  // (1) The registry lists only M1: M2's entry is omitted from the written file. The LOAD never
  // prunes by registry (pruning happens at write time), so both entries are resident first.
  seed();
  let deps = start(makeDeps({ machines: [machineRow(M1)] }));
  assert.equal((await catalog.loadLastGood(deps)).loaded, 2, 'load keeps both — pruning is a WRITE concern');
  await fencePart._writeLastGoodFile(deps);
  assert.deepEqual(ids(readStore()), [M1], 'an id the registry no longer lists is dropped at write');
  assert.equal(readStore().machines[M2], undefined, 'M2 is gone from the file');

  // (2) The registry read THROWS: never prune on uncertainty — write the whole map.
  seed();
  deps = makeDeps({ machines: [] });
  deps.registry = { listMachines: () => { throw new Error('registry down'); } };
  start(deps);
  assert.equal((await catalog.loadLastGood(deps)).loaded, 2);
  await fencePart._writeLastGoodFile(deps);
  assert.deepEqual(ids(readStore()), [M1, M2], 'a throwing registry read keeps every entry (never prune on uncertainty)');

  // (3) The registry returns NO rows: same — write the whole map.
  seed();
  deps = start(makeDeps({ machines: [] })); // listMachines -> { machines: [] }
  assert.equal((await catalog.loadLastGood(deps)).loaded, 2);
  await fencePart._writeLastGoodFile(deps);
  assert.deepEqual(ids(readStore()), [M1, M2], 'an empty registry keeps every entry');

  catalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// Stand-in rows carry lastKnownAt; live rows never do
// ---------------------------------------------------------------------------------------------

test('a stand-in row carries lastKnownAt === its list fetchedAt; a live row carries none', async () => {
  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  // An in-process ok entry (health reachable): the LIVE row must not carry the field at all.
  assert.equal((await catalog.fetchCatalog(M1, deps)).ok, true);
  const fetchedAt = catalog.catalogFor(M1).fetchedAt;
  assert.equal(fetchedAt, 1_000_000, 'the entry is stamped with the injected clock');

  const live = catalog.remoteRows(deps);
  assert.deepEqual(live.map((row) => row.id), [`live-${M1}`], 'the reachable machine contributes its live rows');
  assert.equal(Object.prototype.hasOwnProperty.call(live[0], 'lastKnownAt'), false, 'a LIVE row never carries lastKnownAt');

  // The box goes unreachable: the SAME in-process entry now stands in, parked, carrying its age.
  deps.registry = { listMachines: () => ({ machines: [machineRow(M1, { health: 'unreachable' })] }) };
  catalog.configure(deps); // drop the warm registry snapshot so the new health is read
  const standIn = catalog.remoteRows(deps);
  assert.deepEqual(standIn.map((row) => row.id), [`live-${M1}`]);
  assert.equal(standIn[0].status, 'parked', 'an unreachable machine stands in parked');
  assert.equal(standIn[0].lastKnownAt, fetchedAt, 'the in-process stand-in carries the entry fetchedAt');

  catalog._resetForTests(); // cancel the coalesced last-good write this fetch scheduled
});

// ---------------------------------------------------------------------------------------------
// The kill switch
// ---------------------------------------------------------------------------------------------

test('CTM_CATALOG_LAST_GOOD=0 ⇒ no file write and no stand-in rows', async () => {
  writeStore({ [M1]: { fetchedAt: 1_000_000, rows: [sessionRow('restored-1')] } });

  const previous = process.env.CTM_CATALOG_LAST_GOOD;
  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    // Load still runs (its rows are simply never shown) — then the switch goes off.
    await catalog.loadLastGood(deps);
    process.env.CTM_CATALOG_LAST_GOOD = '0';

    assert.deepEqual(catalog.remoteRows(deps), [], 'no stand-in rows while the flag is off');

    catalog.recordSessionList(M1, [sessionRow('live')], deps);
    mock.timers.tick(catalog.LAST_GOOD_WRITE_COALESCE_MS * 2);
    await waitFor(() => false, 20);
  } finally {
    mock.timers.reset();
    if (previous === undefined) delete process.env.CTM_CATALOG_LAST_GOOD;
    else process.env.CTM_CATALOG_LAST_GOOD = previous;
  }

  // The file on disk is EXACTLY the one this test wrote (never rewritten by the module).
  const store = readStore();
  assert.deepEqual(store.machines[M1].rows.map((row) => row.id), ['restored-1'], 'the module never wrote while the flag was off');
});

// ---------------------------------------------------------------------------------------------
// An at-rest mirror row still wins for its own id
// ---------------------------------------------------------------------------------------------

test('a session with an at-rest sync-mirror row still shows the mirror row, not the last-good row', async () => {
  writeStore({ [M1]: { fetchedAt: 1_000_000, rows: [sessionRow('mirrored'), sessionRow('last-good-only')] } });

  const deps = start(makeDeps({
    machines: [machineRow(M1)],
    mirrorTasks: [{
      park_reason: 'remote-mirror',
      ctm_session_id: 'mirrored',
      current_owner_instance_id: M1,
      label: 'from the mirror',
      type: 'pty',
      model_id: 'opus',
    }],
  }));
  await catalog.loadLastGood(deps);

  const rows = catalog.remoteRows(deps);
  assert.deepEqual(rows.map((row) => row.id).sort(), ['last-good-only', 'mirrored'], 'one row per id');
  const mirrored = rows.find((row) => row.id === 'mirrored');
  assert.equal(mirrored.label, 'from the mirror', 'the at-rest mirror row won for its own id (dedupe order unchanged)');
  assert.equal(mirrored.parkReason, 'remote-mirror');
});

// ---------------------------------------------------------------------------------------------
// A restored entry is carried forward, with its ORIGINAL fetchedAt
// ---------------------------------------------------------------------------------------------

test('recording a live list for A only writes the whole map — B survives with its original fetchedAt', async () => {
  const bFetchedAt = 999_000;
  writeStore({
    [M1]: { fetchedAt: 998_000, rows: [sessionRow('a-restored')] },
    [M2]: { fetchedAt: bFetchedAt, rows: [sessionRow('b-restored')] },
  });

  const deps = start(makeDeps({ machines: [machineRow(M1), machineRow(M2)] }));
  const loaded = await catalog.loadLastGood(deps);
  assert.equal(loaded.loaded, 2, 'both machines restored');

  mock.timers.enable({ apis: ['setTimeout'] });
  let store;
  try {
    catalog.recordSessionList(M1, [sessionRow('a-live')], deps);
    mock.timers.tick(catalog.LAST_GOOD_WRITE_COALESCE_MS);
    store = await waitForStore((s) => !!(s.machines[M1] && s.machines[M1].rows[0] && s.machines[M1].rows[0].id === 'a-live'));
  } finally {
    mock.timers.reset();
  }

  assert.deepEqual(store.machines[M1].rows.map((row) => row.id), ['a-live'], 'A was refreshed');
  assert.ok(store.machines[M2], 'B survives the write triggered by A');
  assert.equal(store.machines[M2].fetchedAt, bFetchedAt, 'B keeps its ORIGINAL fetchedAt — a restart never extends its age');
  assert.deepEqual(store.machines[M2].rows.map((row) => row.id), ['b-restored']);
});

// ---------------------------------------------------------------------------------------------
// The per-machine row cap is applied at write
// ---------------------------------------------------------------------------------------------

test("the stored and written rows are capped at LAST_GOOD_MAX_ROWS per machine", async () => {
  removeStore();
  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  const many = Array.from({ length: catalog.LAST_GOOD_MAX_ROWS + 25 }, (_, i) => sessionRow(`s-${i}`));

  mock.timers.enable({ apis: ['setTimeout'] });
  let store;
  try {
    catalog.recordSessionList(M1, many, deps);
    assert.equal(catalog.lastGoodFor(M1).rows.length, catalog.LAST_GOOD_MAX_ROWS, 'stored clamped to the cap');
    mock.timers.tick(catalog.LAST_GOOD_WRITE_COALESCE_MS);
    store = await waitForStore((s) => !!(s.machines[M1] && s.machines[M1].rows.length === catalog.LAST_GOOD_MAX_ROWS));
  } finally {
    mock.timers.reset();
  }
  assert.equal(store.machines[M1].rows.length, catalog.LAST_GOOD_MAX_ROWS, 'written clamped to the cap');
});

test('a live list recorded before the async boot load finishes is never replaced by the older file entry', async () => {
  writeStore({ [M1]: { fetchedAt: 998_000, rows: [sessionRow('m1-from-file')] } });
  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  catalog.recordSessionList(M1, [sessionRow('m1-live')], deps);
  const loaded = await catalog.loadLastGood(deps);
  assert.equal(loaded.loaded, 0, 'the file entry for a machine that already has a live list is skipped');
  assert.deepEqual(catalog.lastGoodFor(M1).rows.map((r) => r.id), ['m1-live']);
  catalog._resetForTests(); // cancels the pending coalesced write
});

test('the store works through configureProduction getters (the production wiring shape), and onFirstList gets its arguments', async () => {
  // configureProduction peers are zero-arg GETTERS (`_peer` calls them), so production passes
  // `lastGoodPath: () => <path>` and `onFirstList: () => <callback>` (server/init/03.js).
  const firstLists = [];
  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  delete deps.lastGoodPath;
  catalog.configureProduction({ lastGoodPath: () => filePath, onFirstList: () => (id, rows, trigger) => firstLists.push([id, rows, trigger]) });
  try {
    fs.rmSync(filePath, { force: true });
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      catalog.recordSessionList(M1, [sessionRow('wired-1')], deps, { trigger: 'ready' });
      mock.timers.tick(catalog.LAST_GOOD_WRITE_COALESCE_MS);
      const store = await waitForStore((st) => !!st.machines[M1]);
      assert.ok(store && store.machines[M1], 'the wired store wrote its file');
    } finally {
      mock.timers.reset();
    }
    assert.deepEqual(firstLists, [[M1, 1, 'ready']]);
    catalog._resetForTests();
    const loaded = await catalog.loadLastGood(deps);
    assert.equal(loaded.loaded, 1, 'the wired path is read back at boot');
  } finally {
    catalog.configureProduction(null);
    catalog._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// The ingest fence resolves its peers ONCE per frame, and every verdict is unchanged
// ---------------------------------------------------------------------------------------------

const FOREIGN_OWNER = 'fence-foreign-box'; // a genuinely foreign owner: not this hub, no lineage
const PRIOR_LOCAL_ID = 'lg-hub-instance-prior'; // a re-mint of THIS host (lineage-linked)

/** Deps whose four fence peers are all present and COUNT their invocations. */
function countingFenceDeps({ ledger = () => ({ exists: false, currentOwner: '' }), localLive = () => false } = {}) {
  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  const counts = { localInstanceId: 0, ownerLineage: 0, localSession: 0, ledgerOwner: 0 };
  deps.localInstanceId = () => { counts.localInstanceId += 1; return LOCAL_ID; };
  deps.ownerLineage = (instanceId) => { counts.ownerLineage += 1; return instanceId === PRIOR_LOCAL_ID; };
  deps.localSession = (id) => { counts.localSession += 1; return localLive(id); };
  deps.ledgerOwner = (id) => { counts.ledgerOwner += 1; return ledger(id); };
  return { deps, counts };
}

test('a 44-row frame with one foreign owner invokes the local-id and lineage peers exactly ONCE', () => {
  // The reported shape: the ledger ALSO holds every row (owned by the same foreign box), so clauses 2
  // AND 4 both evaluate identity + lineage per row — the pre-fix code called each peer 88 times.
  const { deps, counts } = countingFenceDeps({ ledger: () => ({ exists: true, currentOwner: FOREIGN_OWNER }) });
  const rows = [];
  for (let i = 0; i < 44; i += 1) rows.push(sessionRow(`fence-row-${i}`, { ownerInstanceId: FOREIGN_OWNER }));

  const entry = catalog.recordSessionList(M1, rows, deps);

  assert.equal(entry.rows.length, 44, 'all 44 foreign rows cross the fence (clause 4 admits a foreign owner)');
  assert.equal(counts.localInstanceId, 1, 'localInstanceId() once per frame (was 88: clauses 2 + 4, per row)');
  assert.equal(counts.ownerLineage, 1, 'ownerLineage() once per distinct owner per frame (was 88)');
  assert.equal(counts.localSession, 44, 'localSession(id) stays per row — it depends on the id');
  assert.equal(counts.ledgerOwner, 44, 'ledgerOwner(id) stays per row — it depends on the id');
  assert.equal(entry.rejected, undefined, 'no rejection, no fault on this frame');
  catalog._resetForTests();
});

test('distinct owners each hit the lineage peer at most once per frame', () => {
  const { deps, counts } = countingFenceDeps();
  const rows = [
    sessionRow('fence-o1', { ownerInstanceId: 'owner-alpha' }),
    sessionRow('fence-o2', { ownerInstanceId: 'owner-beta' }),
    sessionRow('fence-o3', { ownerInstanceId: 'owner-alpha' }),
  ];
  catalog.recordSessionList(M1, rows, deps);
  assert.equal(counts.ownerLineage, 2, 'one lineage call per DISTINCT owner string (2 owners, 3 rows)');
  assert.equal(counts.localInstanceId, 1, 'the local id is still resolved once');
  catalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// One batched owner read per frame (getCtmSessionOwnerRows), the per-id path as the oracle
// ---------------------------------------------------------------------------------------------

/**
 * Deps whose ledger peer is the DB HANDLE — no injected `ledgerOwner` — so the frame takes the
 * BATCHED `getCtmSessionOwnerRows` path when `batch` is supplied and the per-id `getCtmSessionOwnerRow`
 * path otherwise. Both are counted, which is exactly the oracle.
 */
function countingBatchDeps({ ledger = () => ({ exists: false, currentOwner: '' }), batch = null } = {}) {
  const deps = start(makeDeps({ machines: [machineRow(M1)] }));
  const counts = { localInstanceId: 0, ownerLineage: 0, localSession: 0, perId: 0, batch: 0 };
  deps.localInstanceId = () => { counts.localInstanceId += 1; return LOCAL_ID; };
  deps.ownerLineage = (instanceId) => { counts.ownerLineage += 1; return instanceId === PRIOR_LOCAL_ID; };
  deps.localSession = () => { counts.localSession += 1; return false; };
  delete deps.ledgerOwner; // force the db-handle peer path (production shape)
  deps.db = {
    listStartupTasks: () => [],
    getCtmSessionOwnerRow: (id) => { counts.perId += 1; return ledger(id); },
  };
  if (batch) deps.db.getCtmSessionOwnerRows = (ids) => { counts.batch += 1; return batch(ids); };
  return { deps, counts };
}

/** The batch Map a real getCtmSessionOwnerRows returns for these ids: each present, foreign-owned. */
function foreignLedgerForAll(ids) {
  return new Map(ids.map((id) => [id, { exists: true, currentOwner: FOREIGN_OWNER }]));
}

test('a 44-row frame issues exactly ONE batched owner statement and ZERO per-id calls', () => {
  const batchArgs = [];
  const { deps, counts } = countingBatchDeps({
    ledger: () => { throw new Error('the per-id read must not run when the batch is wired'); },
    batch: (ids) => { batchArgs.push(ids); return foreignLedgerForAll(ids); },
  });
  const rows = [];
  for (let i = 0; i < 44; i += 1) rows.push(sessionRow(`fence-batch-${i}`, { ownerInstanceId: FOREIGN_OWNER }));

  const entry = catalog.recordSessionList(M1, rows, deps);

  assert.equal(counts.batch, 1, 'one batched statement answers the whole frame (was 44)');
  assert.equal(counts.perId, 0, 'no per-id read at all when the batch is wired');
  assert.equal(batchArgs.length, 1, 'the batch peer was invoked once');
  assert.equal(batchArgs[0].length, 44, "and carried the frame's 44 distinct ids");
  assert.equal(entry.rows.length, 44, 'all 44 foreign-owned rows cross the fence (clause 4 admits a foreign owner)');
  assert.equal(entry.rejected, undefined, 'no rejection, no fault on this frame');
  catalog._resetForTests();
});

test('with only the per-id function wired, the frame is unchanged (44 per-id calls, 0 batched)', () => {
  const { deps, counts } = countingBatchDeps({ ledger: () => ({ exists: true, currentOwner: FOREIGN_OWNER }) });
  const rows = [];
  for (let i = 0; i < 44; i += 1) rows.push(sessionRow(`fence-perid-${i}`, { ownerInstanceId: FOREIGN_OWNER }));

  const entry = catalog.recordSessionList(M1, rows, deps);

  assert.equal(counts.perId, 44, 'the per-id read still runs once per distinct id');
  assert.equal(counts.batch, 0, 'no batched read without the batched peer');
  assert.equal(entry.rows.length, 44, 'the frame is unchanged');
  catalog._resetForTests();
});

test('an id absent from ctm_sessions yields the same verdict on the batched and per-id paths', () => {
  const rows = [sessionRow('fence-absent-1'), sessionRow('fence-absent-2')];

  // Batched path: a real getCtmSessionOwnerRows omits an id with no ctm_sessions row.
  {
    const { deps, counts } = countingBatchDeps({ batch: () => new Map() });
    const entry = catalog.recordSessionList(M1, rows, deps);
    assert.deepEqual(entry.rows.map((r) => r.id), ['fence-absent-1', 'fence-absent-2'],
      'an absent id passes clause 4 and the row is kept');
    assert.equal(entry.rejected, undefined, 'no rejection, no fault');
    assert.equal(counts.batch, 1, 'one batched read');
    assert.equal(counts.perId, 0);
    catalog._resetForTests();
  }

  // Per-id oracle: the null shape for the same ids must produce the same kept set.
  {
    const { deps } = countingBatchDeps({ ledger: () => ({ exists: false, currentOwner: '' }) });
    const entry = catalog.recordSessionList(M1, rows, deps);
    assert.deepEqual(entry.rows.map((r) => r.id), ['fence-absent-1', 'fence-absent-2'],
      'the per-id path keeps them too — identical verdicts');
    assert.equal(entry.rejected, undefined);
    catalog._resetForTests();
  }
});

test('a batched title-only stub (titleOnlyStub:true) keeps the box row, exactly like the per-id stub', () => {
  const { deps, counts } = countingBatchDeps({
    batch: (ids) => new Map(ids.map((id) => [id, { exists: false, currentOwner: '', titleOnlyStub: true }])),
  });
  const entry = catalog.recordSessionList(M1, [sessionRow('fence-stub-batched')], deps);
  assert.equal(entry.byId.has('fence-stub-batched'), true, 'the stub is not ownership — the box row survives clause 4');
  assert.equal(entry.rejected ? entry.rejected.localLedger : 0, 0, 'clause 4 never fired for the stub');
  assert.equal(counts.batch, 1);
  catalog._resetForTests();
});

test('a throwing batched read falls back to the per-id path and REPORTS the failure (console.warn)', () => {
  const warned = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warned.push(args.map((a) => (a && a.message) || String(a)).join(' '));
  try {
    const { deps, counts } = countingBatchDeps({
      ledger: () => ({ exists: true, currentOwner: FOREIGN_OWNER }),
      batch: () => { throw new Error('batched owner read exploded'); },
    });
    const rows = [sessionRow('fence-fail-1'), sessionRow('fence-fail-2')];

    const entry = catalog.recordSessionList(M1, rows, deps);

    assert.equal(counts.batch, 1, 'the batch was attempted once');
    assert.equal(counts.perId, 2, 'and every row fell back to the per-id read');
    assert.deepEqual(entry.rows.map((r) => r.id), ['fence-fail-1', 'fence-fail-2'], 'no row is lost on the degraded path');
    assert.equal(warned.length, 1, 'the failure is reported once, never swallowed');
    assert.match(warned[0], /owner-row/i, 'the report names the degraded read');
    catalog._resetForTests();
  } finally { console.warn = originalWarn; }
});

test('the batched peer is LAZY: an empty frame and a clause-1-only frame never call it', () => {
  const { deps, counts } = countingBatchDeps({ batch: () => { throw new Error('the batch must not run'); } });
  catalog.recordSessionList(M1, [], deps);
  catalog.recordSessionList(M1, [null, 'nope', 42, {}], deps); // no valid ids
  assert.deepEqual(counts, { localInstanceId: 0, ownerLineage: 0, localSession: 0, perId: 0, batch: 0 },
    'an empty or all-invalid frame resolves no peer');

  // Clause 1 (thirdPartyTag) rejects before clause 4, so the batch is never consulted for this frame.
  const tagged = catalog.recordSessionList(M1, [sessionRow('fence-lazy-tag', { machine: 'some-other-box' })], deps);
  assert.equal(tagged.rejected.thirdPartyTag, 1);
  assert.equal(counts.batch, 0, 'a frame that never reaches clause 4 never calls the batch');
  catalog._resetForTests();
});

test('with the batch wired, a repeated clause-4-rejected id still costs ONE statement', () => {
  const localOwner = { exists: true, currentOwner: LOCAL_ID }; // clause 4 rejects: this hub owns it
  const { deps, counts } = countingBatchDeps({ batch: (ids) => new Map(ids.map((id) => [id, localOwner])) });
  const rows = [sessionRow('fence-dup-ledger'), sessionRow('fence-dup-ledger'), sessionRow('fence-dup-ledger')];

  const entry = catalog.recordSessionList(M1, rows, deps);

  assert.equal(entry.rejected.localLedger, 3, 'every copy is fenced (the pre-memo behaviour, preserved)');
  assert.equal(counts.batch, 1, 'but the batch answered all three copies — no per-copy statement');
  assert.equal(counts.perId, 0);
  catalog._resetForTests();
});

test('fence verdicts are byte-identical for a mixed frame (own-echo, third-party, local-live, foreign-ledger, clean)', () => {
  const ledgerMap = {
    'fence-ledger-blank': { exists: true, currentOwner: '' },
    'fence-ledger-hub': { exists: true, currentOwner: LOCAL_ID },
    'fence-ledger-prior': { exists: true, currentOwner: PRIOR_LOCAL_ID },
    'fence-ledger-foreign': { exists: true, currentOwner: FOREIGN_OWNER },
  };
  const { deps } = countingFenceDeps({
    ledger: (id) => ledgerMap[id] || { exists: false, currentOwner: '' },
    localLive: (id) => id === 'fence-local-live',
  });
  const rows = [
    sessionRow('fence-clean-1'),
    sessionRow('fence-echo-own', { ownerInstanceId: LOCAL_ID }),
    sessionRow('fence-echo-lineage', { ownerInstanceId: PRIOR_LOCAL_ID }),
    sessionRow('fence-tag-third', { machine: 'some-other-box' }),
    sessionRow('fence-local-live'),
    sessionRow('fence-ledger-blank'),
    sessionRow('fence-ledger-hub'),
    sessionRow('fence-ledger-prior'),
    sessionRow('fence-ledger-foreign'),
    sessionRow('fence-clean-2'),
  ];

  const entry = catalog.recordSessionList(M1, rows, deps);

  assert.deepEqual(entry.rows.map((r) => r.id),
    ['fence-clean-1', 'fence-ledger-foreign', 'fence-clean-2'], 'kept rows, in frame order');
  assert.deepEqual(entry.rejected,
    { thirdPartyTag: 1, ownEcho: 2, localLive: 1, localLedger: 3, fenceFault: 0 },
    'the rejected counters are exactly the fixed expectations');

  // The SAME fixtures through the OLD path (`_fenceVerdict` with no per-frame ctx) agree row for row.
  const expectedReason = {
    'fence-clean-1': null,
    'fence-echo-own': 'ownEcho',
    'fence-echo-lineage': 'ownEcho',
    'fence-tag-third': 'thirdPartyTag',
    'fence-local-live': 'localLive',
    'fence-ledger-blank': 'localLedger',
    'fence-ledger-hub': 'localLedger',
    'fence-ledger-prior': 'localLedger',
    'fence-ledger-foreign': null,
    'fence-clean-2': null,
  };
  for (const row of rows) {
    const verdict = fencePart._fenceVerdict(M1, row, row.id, deps); // ctx absent → old code path
    assert.equal(verdict.reason, expectedReason[row.id], `${row.id}: ctx-absent path agrees`);
    assert.deepEqual(verdict.faults, [], `${row.id}: no faults`);
  }
  catalog._resetForTests();
});

test('a throwing peer counts one fault per row and KEEPS the row (fail-open), exactly as before', () => {
  // (a) localInstanceId throws. Clause 2 catches it → one 'ownEcho' fault per row, row kept. The
  // throwing peer is still invoked at most ONCE for the frame (the memo re-applies the throw).
  {
    const { deps, counts } = countingFenceDeps();
    deps.localInstanceId = () => { counts.localInstanceId += 1; throw new Error('identity down'); };
    const rows = [
      sessionRow('fence-throw-a1', { ownerInstanceId: FOREIGN_OWNER }),
      sessionRow('fence-throw-a2', { ownerInstanceId: FOREIGN_OWNER }),
    ];
    const entry = catalog.recordSessionList(M1, rows, deps);
    assert.deepEqual(entry.rows.map((r) => r.id), ['fence-throw-a1', 'fence-throw-a2'], 'both rows kept');
    assert.equal(entry.rejected.fenceFault, 2, 'one fault per row — the memo re-applies the throw');
    assert.equal(entry.rejected.ownEcho, 0, 'a fault is a fault, never a drop reason');
    assert.equal(counts.localInstanceId, 1, 'the throwing peer is invoked at most once per frame');
    catalog._resetForTests();
  }
  // (b) ownerLineage throws → one fault, row kept.
  {
    const { deps, counts } = countingFenceDeps();
    deps.ownerLineage = () => { counts.ownerLineage += 1; throw new Error('lineage down'); };
    const entry = catalog.recordSessionList(M1, [sessionRow('fence-throw-b', { ownerInstanceId: FOREIGN_OWNER })], deps);
    assert.deepEqual(entry.rows.map((r) => r.id), ['fence-throw-b'], 'kept');
    assert.equal(entry.rejected.fenceFault, 1);
    assert.equal(counts.ownerLineage, 1);
    catalog._resetForTests();
  }
  // (c) localSession throws → one 'localLive' fault, row kept.
  {
    const { deps } = countingFenceDeps();
    deps.localSession = () => { throw new Error('local lookup down'); };
    const entry = catalog.recordSessionList(M1, [sessionRow('fence-throw-c')], deps);
    assert.deepEqual(entry.rows.map((r) => r.id), ['fence-throw-c'], 'kept');
    assert.equal(entry.rejected.fenceFault, 1);
    catalog._resetForTests();
  }
  // (d) ledgerOwner throws → one 'localLedger' fault, row kept.
  {
    const { deps } = countingFenceDeps();
    deps.ledgerOwner = () => { throw new Error('ledger down'); };
    const entry = catalog.recordSessionList(M1, [sessionRow('fence-throw-d')], deps);
    assert.deepEqual(entry.rows.map((r) => r.id), ['fence-throw-d'], 'kept');
    assert.equal(entry.rejected.fenceFault, 1);
    catalog._resetForTests();
  }
  // (e) every peer UNWIRED (null) → the structural fail-open: each clause faults and the row is kept.
  {
    catalog.configureProduction(null); // guarantee no production getters are consulted
    const deps = start(makeDeps({ machines: [machineRow(M1)] }));
    delete deps.localInstanceId;
    delete deps.ownerLineage;
    delete deps.localSession;
    delete deps.ledgerOwner;
    const entry = catalog.recordSessionList(M1, [sessionRow('fence-throw-e', { ownerInstanceId: FOREIGN_OWNER })], deps);
    assert.deepEqual(entry.rows.map((r) => r.id), ['fence-throw-e'], 'kept');
    assert.equal(entry.rejected.fenceFault, 3, 'ownEcho (clause 2) + localLive (clause 3) + localLedger (clause 4)');
    catalog._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// Unlisted shapes: the lazy per-frame context, interleaved drops, dedup, flag-off
// ---------------------------------------------------------------------------------------------

test('the per-frame context is built LAZILY — an empty or all-invalid frame resolves no peer', () => {
  const { deps, counts } = countingFenceDeps();
  // An empty frame resolves nothing (as before the per-frame memo: no rows, no peer work).
  catalog.recordSessionList(M1, [], deps);
  // Rows that are not objects, or that carry no id, never reach the fence either.
  catalog.recordSessionList(M1, [null, 'nope', 42, {}, { label: 'no id' }], deps);
  assert.deepEqual(counts, { localInstanceId: 0, ownerLineage: 0, localSession: 0, ledgerOwner: 0 },
    'no fenced row ⇒ no peer resolution at all');
  catalog._resetForTests();
});

test('an intercepted drop in the middle does not disturb the memo for the rows around it', () => {
  // own-echo (dropped at clause 2), then two foreign rows (kept), then a local-live row (dropped at
  // clause 3) — the frame memo must still report the foreign owner once and the local id once.
  const { deps, counts } = countingFenceDeps({ localLive: (id) => id === 'fence-mid-local' });
  const rows = [
    sessionRow('fence-mid-echo', { ownerInstanceId: LOCAL_ID }),
    sessionRow('fence-mid-a', { ownerInstanceId: FOREIGN_OWNER }),
    sessionRow('fence-mid-b', { ownerInstanceId: FOREIGN_OWNER }),
    sessionRow('fence-mid-local'),
  ];
  const entry = catalog.recordSessionList(M1, rows, deps);
  assert.deepEqual(entry.rows.map((r) => r.id), ['fence-mid-a', 'fence-mid-b']);
  assert.deepEqual(entry.rejected,
    { thirdPartyTag: 0, ownEcho: 1, localLive: 1, localLedger: 0, fenceFault: 0 });
  assert.equal(counts.localInstanceId, 1, 'still one local-id read for the frame');
  assert.equal(counts.ownerLineage, 1, 'one lineage read (only the foreign owner survives clause 2)');
  catalog._resetForTests();
});

test('a rejected id is NOT deduped away, so its later duplicate is fenced in the same frame', () => {
  // The dedupe Map only records KEPT rows, so a rejected id seen twice is examined twice — the memo
  // must not skip the second look, and the rejection count must be 2 (the behaviour before the per-frame memo is preserved).
  const { deps, counts } = countingFenceDeps();
  const rows = [
    sessionRow('fence-dup-echo', { ownerInstanceId: LOCAL_ID }),
    sessionRow('fence-dup-echo', { ownerInstanceId: LOCAL_ID }),
  ];
  const entry = catalog.recordSessionList(M1, rows, deps);
  assert.deepEqual(entry.rows, [], 'neither copy is kept');
  assert.equal(entry.rejected.ownEcho, 2, 'both copies are fenced');
  assert.equal(counts.localInstanceId, 1, 'the memo still serves one local-id read');
  catalog._resetForTests();
});

test('CTM_HUB_INGEST_FENCE=0 restores verbatim ingest and never builds the context', () => {
  const previous = process.env.CTM_HUB_INGEST_FENCE;
  process.env.CTM_HUB_INGEST_FENCE = '0';
  try {
    const { deps, counts } = countingFenceDeps();
    const rows = [
      sessionRow('fence-off-echo', { ownerInstanceId: LOCAL_ID }), // would be ownEcho if fencing were on
      sessionRow('fence-off-tag', { machine: 'some-other-box' }),   // would be thirdPartyTag
    ];
    const entry = catalog.recordSessionList(M1, rows, deps);
    assert.deepEqual(entry.rows.map((r) => r.id), ['fence-off-echo', 'fence-off-tag'], 'verbatim ingest keeps both');
    assert.equal(entry.rejected, undefined, 'no fence ⇒ no counters');
    assert.deepEqual(counts, { localInstanceId: 0, ownerLineage: 0, localSession: 0, ledgerOwner: 0 },
      'the context is never built when the fence is off');
  } finally {
    if (previous === undefined) delete process.env.CTM_HUB_INGEST_FENCE;
    else process.env.CTM_HUB_INGEST_FENCE = previous;
  }
  catalog._resetForTests();
});

// ---------------------------------------------------------------------------------------------
// The parked mirror row keeps the box's `program` stamp.
//
// The mirrored task row IS a hub `startup_tasks` row and that table has no `program` column on the
// wire (see `_mirrorSessionRow`), so the stamp can never come from `task`. It is
// carried from the hub's OWN last live view of the box — the last-good store (`S._lastGood`), whose
// rows are the last non-provisional list `recordSessionList` ingested, each keeping the `program`
// object its owner machine stamped. The row is then handed to `annotateProgramRows`, which
// keeps a remote row's received stamp (`keptRemoteStamp`) — so the EM/lane grouping survives.
//
// Byte-identity rule: a mirror row for an id with NO last-good stamp keeps today's EXACT
// key set (no `program` key at all — see tests/remote-mirror-row-model-id.test.js:76, which pins that
// set); the payload seam then stamps `program: null` on it, as before.
// ---------------------------------------------------------------------------------------------

const MIRROR_ID = 'carry-mirror-session';
// A box-shaped owner stamp: the object the box's own CTM attaches to its row.
const PROGRAM = { id: 'example-prog', label: 'Example Program', role: 'em', ticketId: null, lane: null };

/** The at-rest sync-mirror task row `_readSyncMirrorRows` recognises (park_reason remote-mirror). */
function mirrorTask(id = MIRROR_ID, overrides = {}) {
  return {
    park_reason: 'remote-mirror',
    ctm_session_id: id,
    current_owner_instance_id: M1,
    label: `mirror ${id}`,
    type: 'pty',
    ...overrides,
  };
}

/** An UNREACHABLE machine row + its at-rest mirror tasks, configured and reset. */
function unreachableDeps(tasks) {
  return start(makeDeps({ machines: [machineRow(M1, { health: 'unreachable' })], mirrorTasks: tasks }));
}

/** The minimal handle `annotateProgramRows`'s single membership read needs (see program-payload-owner-stamp.test.js). */
function memberDb(rows = []) {
  return { prepare: () => ({ all: () => rows }) };
}

test('a mirror row for an id whose last-good row had `program` keeps it — raw and after annotateProgramRows', () => {
  const deps = unreachableDeps([mirrorTask()]);
  // The hub's last live view of the box: the same id, owner-stamped.
  catalog.recordSessionList(M1, [sessionRow(MIRROR_ID, { program: { ...PROGRAM } })], deps);

  const rows = catalog.remoteRows(deps);
  assert.equal(rows.length, 1, 'the unreachable box contributes its one at-rest mirror row');
  assert.deepEqual(rows[0].program, PROGRAM, "the mirror row carries the box's own object stamp");
  assert.equal(rows[0].status, 'parked', 'still the parked look — only `program` was carried');

  // The payload seam: a REMOTE row keeps the stamp it arrived with (keptRemoteStamp).
  annotateProgramRows(rows, { db: memberDb() });
  assert.deepEqual(rows[0].program, PROGRAM, 'annotateProgramRows keeps the carried stamp');

  catalog._resetForTests();
});

test('no last-good program ⇒ the mirror row keeps today\'s exact key set, and annotate stamps null', () => {
  const deps = unreachableDeps([mirrorTask()]);
  // A last-good view WITH the id but NO stamp on it.
  catalog.recordSessionList(M1, [sessionRow(MIRROR_ID)], deps);

  const rows = catalog.remoteRows(deps);
  assert.equal(rows.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'program'), false,
    'no stamp ⇒ no `program` key at all, exactly as today');
  assert.deepEqual(Object.keys(rows[0]).sort(), [
    'cmd', 'createdAt', 'cwd', 'executionHostInstanceId', 'id', 'label', 'lifecycleState', 'machine',
    'machineHealth', 'machineName', 'model_id', 'parkReason', 'parkedAt', 'runtime_type', 'session_type',
    'status', 'title', 'type',
  ], 'the mirror row key set is unchanged by the stamp carry for an unstamped id');

  annotateProgramRows(rows, { db: memberDb() });
  assert.strictEqual(rows[0].program, null, 'the payload seam stamps `program: null`, as today');

  catalog._resetForTests();
});

test('with NO last-good entry at all, the mirror row also carries no `program` key', () => {
  const deps = unreachableDeps([mirrorTask()]);
  const rows = catalog.remoteRows(deps); // nothing was ever recorded for M1
  assert.equal(rows.length, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'program'), false, 'no last-good entry ⇒ no stamp');
  annotateProgramRows(rows, { db: memberDb() });
  assert.strictEqual(rows[0].program, null);
  catalog._resetForTests();
});

test('a non-object last-good `program` is never carried (keptRemoteStamp shape)', () => {
  const deps = unreachableDeps([mirrorTask()]);
  catalog.recordSessionList(M1, [sessionRow(MIRROR_ID, { program: 'nope' })], deps);
  const rows = catalog.remoteRows(deps);
  assert.equal(Object.prototype.hasOwnProperty.call(rows[0], 'program'), false,
    'a string is not a `program` object — nothing is carried');
  catalog._resetForTests();
});

test('the carried stamp is the SAME object (never a copy) and survives annotate by reference', () => {
  const deps = unreachableDeps([mirrorTask()]);
  const program = { ...PROGRAM };
  catalog.recordSessionList(M1, [sessionRow(MIRROR_ID, { program })], deps);
  const row = catalog.remoteRows(deps)[0];
  assert.strictEqual(row.program, program, 'the very object from the last-good row (no copy)');
  annotateProgramRows([row], { db: memberDb() });
  assert.strictEqual(row.program, program, 'annotateProgramRows passes the object through unchanged');
  catalog._resetForTests();
});

test('a mixed machine — one mirror row carries its stamp, the other stays unstamped', () => {
  const deps = unreachableDeps([mirrorTask('carry-a'), mirrorTask('carry-b')]);
  catalog.recordSessionList(M1, [sessionRow('carry-a', { program: { ...PROGRAM } }), sessionRow('carry-b')], deps);
  const rows = catalog.remoteRows(deps);
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.equal(rows.length, 2, 'one mirror row per box session');
  assert.deepEqual(byId.get('carry-a').program, PROGRAM, 'the stamped id carries its program');
  assert.equal(Object.prototype.hasOwnProperty.call(byId.get('carry-b'), 'program'), false, 'the unstamped id does not');
  catalog._resetForTests();
});

test('a last-good program for a DIFFERENT id never lands on this mirror row', () => {
  const deps = unreachableDeps([mirrorTask()]);
  catalog.recordSessionList(M1, [sessionRow('some-other-id', { program: { ...PROGRAM } })], deps);
  const rows = catalog.remoteRows(deps);
  const mirror = rows.find((r) => r.id === MIRROR_ID);
  assert.ok(mirror, 'the mirror row is listed');
  assert.equal(Object.prototype.hasOwnProperty.call(mirror, 'program'), false, 'no match ⇒ no stamp');
  catalog._resetForTests();
});

test('a last-good row keyed by `sessionId` still matches its mirror id', () => {
  const deps = unreachableDeps([mirrorTask()]);
  catalog.recordSessionList(M1, [{ sessionId: MIRROR_ID, label: 'fleet-shaped', program: { ...PROGRAM } }], deps);
  assert.deepEqual(catalog.remoteRows(deps)[0].program, PROGRAM, '`sessionId` is read like `id`');
  catalog._resetForTests();
});

test('a program stamp survives the last-good FILE round-trip and reaches the mirror row', async () => {
  writeStore({ [M1]: { fetchedAt: 999_000, rows: [sessionRow(MIRROR_ID, { program: { ...PROGRAM } })] } });
  const deps = unreachableDeps([mirrorTask()]);
  assert.equal((await catalog.loadLastGood(deps)).loaded, 1, 'the persisted entry restored');
  const rows = catalog.remoteRows(deps);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].program, PROGRAM, 'the persisted stamp is carried onto the mirror row');
  catalog._resetForTests();
});

test('junk last-good rows are skipped and an object stamp on a later row still matches', async () => {
  // loadLastGood keeps the raw array (`_cappedRows` only slices); the reader must tolerate non-objects.
  writeStore({ [M1]: { fetchedAt: 999_000, rows: [null, 'junk', 42, sessionRow(MIRROR_ID, { program: { ...PROGRAM } })] } });
  const deps = unreachableDeps([mirrorTask()]);
  await catalog.loadLastGood(deps);
  assert.deepEqual(catalog.remoteRows(deps)[0].program, PROGRAM, 'non-object rows are skipped, the object stamp is found');
  catalog._resetForTests();
});

test('_lastGoodProgramBySession reads only OBJECT stamps, keyed by id or sessionId', () => {
  const deps = unreachableDeps([]);
  const program = { ...PROGRAM };
  catalog.recordSessionList(M1, [
    sessionRow('by-id', { program }),
    sessionRow('by-session', { program: { id: 'p2' } }),
    sessionRow('bad-stamp', { program: 7 }),
    sessionRow('null-stamp', { program: null }),
  ], deps);
  const map = onLinkPart._lastGoodProgramBySession(M1);
  assert.strictEqual(map.get('by-id'), program, 'an object stamp is mapped by `id`, by reference');
  assert.deepEqual(map.get('by-session'), { id: 'p2' }, 'a `sessionId`-keyed row is mapped too');
  assert.equal(map.has('bad-stamp'), false, 'a number is not an object stamp');
  assert.equal(map.has('null-stamp'), false, 'null is not an object stamp');
  assert.equal(onLinkPart._lastGoodProgramBySession('never-heard-of-it').size, 0, 'an unknown machine maps nothing');
  catalog._resetForTests();
});

test('_mirrorSessionRow leaves the row byte-identical when its map has no entry', () => {
  const machine = machineRow(M1, { health: 'unreachable', displayName: 'Box One' });
  const withoutMap = onLinkPart._mirrorSessionRow(MIRROR_ID, mirrorTask(), machine, 'unreachable', undefined);
  const withEmptyMap = onLinkPart._mirrorSessionRow(MIRROR_ID, mirrorTask(), machine, 'unreachable', new Map());
  assert.deepEqual(withoutMap, withEmptyMap, 'an absent map and an empty map produce the same row');
  assert.equal(Object.prototype.hasOwnProperty.call(withoutMap, 'program'), false);
  const stamped = onLinkPart._mirrorSessionRow(MIRROR_ID, mirrorTask(), machine, 'unreachable', new Map([[MIRROR_ID, PROGRAM]]));
  assert.deepEqual(stamped.program, PROGRAM, 'a mapped id is carried');
});

// ---------------------------------------------------------------------------------------------
// findMachine(old) resolves to the row now pinned under `new`.
// ---------------------------------------------------------------------------------------------

/** Seed the durable old->new graph through the module's own boot load, then read through it. */
async function seedAlias(priorId, successorId) {
  continuity._resetForTests();
  await continuity.refreshAliasMirror({
    db: { hubRoleStoreMutate: async (op) => (op === 'aliasList' ? { aliases: [{ priorId, successorId, provenAt: 1 }] } : {}) },
  });
}

test('catalog.findMachine(old) returns the row now pinned under new', async () => {
  await seedAlias('pool-old', 'pool-new');
  try {
    start(makeDeps({ machines: [machineRow('pool-old'), machineRow('pool-new')] }));
    assert.equal(catalog.findMachine('pool-old').instanceId, 'pool-new', 'a retired id resolves to the current row');
    assert.equal(catalog.findMachine('pool-new').instanceId, 'pool-new', 'the current id is a no-op');
    assert.equal(catalog.findMachine('pool-unrelated'), null, 'an id with no row is still null');
  } finally {
    catalog._resetForTests();
    continuity._resetForTests();
  }
});

test('with no alias, findMachine is plain identity, byte-for-byte today', () => {
  continuity._resetForTests();
  start(makeDeps({ machines: [machineRow(M1)] }));
  try {
    assert.equal(catalog.findMachine(M1).instanceId, M1);
    assert.equal(catalog.findMachine('no-such-box'), null);
  } finally {
    catalog._resetForTests();
    continuity._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// The catalog's reach gates. A row a CONNECTED hub control link reaches seeds (`_fetchCatalogInner`),
// is seeded from a link hello (`onLinkReady`) and contributes its LIVE rows (`remoteRows`)
// whatever its stored `health` — while `machineHealth` still carries the registry's own verdict.
// The hub map is stubbed through the require cache; no socket opens.
// ---------------------------------------------------------------------------------------------

test('an unreachable row with a connected hub link seeds and serves its LIVE rows', async () => {
  const boxPath = require.resolve('../lib/hub-bridge-box');
  const saved = require.cache[boxPath];
  const stubHub = (members) => {
    require.cache[boxPath] = { id: boxPath, filename: boxPath, loaded: true, exports: { liveHubMembers: () => members, call: () => {} } };
  };
  try {
    // `fetchCatalog` seeds over the link even though the row reads unreachable.
    stubHub([{ instanceId: M1 }]);
    const deps = start(makeDeps({ machines: [machineRow(M1, { health: 'unreachable' })] }));
    const fetched = await catalog.fetchCatalog(M1, deps);
    assert.equal(fetched.ok, true, 'the link, not the row health, is the proof');

    // remoteRows contributes the LIVE row (not the parked stand-in); machineHealth is the row's own.
    const rows = catalog.remoteRows(deps);
    assert.deepEqual(rows.map((row) => row.id), [`live-${M1}`]);
    assert.equal(rows[0].status, 'running', 'a linked row is live, never parked');
    assert.equal(rows[0].machineHealth, 'unreachable', 'the chip still shows the registry verdict');

    // A link hello seeds the same unreachable row.
    const seededRow = machineRow(M1, { health: 'unreachable' });
    const linkDeps = start(makeDeps({ machines: [seededRow] }));
    const seeded = await catalog.onLinkReady({ machineInstanceId: M1, kind: 'hub' }, linkDeps);
    assert.equal(seeded.ok, true, 'a link hello seeds an unreachable row');

    // Control: with NO link the same row is refused and stands in parked.
    stubHub([]);
    const bareDeps = start(makeDeps({ machines: [machineRow(M1, { health: 'unreachable' })] }));
    const refused = await catalog.fetchCatalog(M1, bareDeps);
    assert.deepEqual(refused, { ok: false, code: 'machine_unreachable' }, 'no link and an unreachable row is refused, unchanged');
  } finally {
    if (saved) require.cache[boxPath] = saved;
    else delete require.cache[boxPath];
    catalog._resetForTests();
  }
});

// ---------------------------------------------------------------------------------------------
// The program-EM diagnostic.
// A box's list can carry a program's TL lanes with the EM row missing — the precondition of the
// "EM-less program head" incident — and nothing in the hub's log said so. `recordSessionList` now emits
// ONE `[remote-catalog] program-em-absent …` line per (machine, program) per 60 s, and then exactly one
// `[remote-catalog] program-em-present …` line the first list AFTER the EM returns. Rows are never
// changed. Hermetic (injected log + clock, no store write, no socket). All fixtures are SYNTHETIC.
// ---------------------------------------------------------------------------------------------

/** A session row carrying a `program` stamp (the shape a box delivers). */
function programSessionRow(id, program) {
  return { id, label: id, type: 'pty', status: 'running', program };
}

/** Deps whose `warn` channel is captured; no last-good write (the diagnostic is log-only). */
function emDeps(capture, machines) {
  const deps = makeDeps({ machines: machines || [] });
  delete deps.lastGoodPath; // no store write: the diagnostic is the whole subject here
  deps.log = { warn: (line) => capture.push(line), error: () => {}, log: () => {} };
  return deps;
}

test('a list with a program\'s TL lanes but no EM logs one program-em-absent line; a repeat within 60 s logs nothing; rows are unchanged', () => {
  catalog._resetProgramEmDiagnostics();
  const M = 'pool-em-absent-box';
  const P = 'pool-prog-absent';
  const E = 'eeee1111-2222-3333-4444-555566667777';
  const warn = [];
  const deps = start(emDeps(warn, [machineRow(M)]));
  const rows = [
    programSessionRow('tl-a', { id: P, role: 'tl', lane: 'lane-a', emSessionId: E }),
    programSessionRow('tl-b', { id: P, role: 'tl', lane: 'lane-b', emSessionId: E }),
  ];
  const snapshot = JSON.parse(JSON.stringify(rows));

  const entry = catalog.recordSessionList(M, rows, deps);
  assert.equal(warn.length, 1, 'exactly one line');
  assert.equal(warn[0], `[remote-catalog] program-em-absent machine=${M} program=${P} em=eeee1111 lanes=2 rows=2 provisional=0 delta=0`);
  assert.deepEqual(entry.rows, snapshot, 'the recorded rows equal the input rows');
  assert.deepEqual(rows, snapshot, 'the input rows themselves are never changed');
  assert.equal(rows[0].program.emPinned, undefined, 'the catalog never stamps emPinned (that is the payload pass)');

  // a SECOND such list inside the 60 s window: the keyed limiter collapses it.
  catalog.recordSessionList(M, rows, deps);
  assert.equal(warn.length, 1, 'the repeat is collapsed');
});

test('the next list that carries the EM logs one program-em-present line and clears the mark', () => {
  catalog._resetProgramEmDiagnostics();
  const M = 'pool-em-return-box';
  const P = 'pool-prog-return';
  const E = 'aaaa9999-8888-7777-6666-555544443333';
  const warn = [];
  const deps = start(emDeps(warn, [machineRow(M)]));
  const laneRows = [programSessionRow('tl-x', { id: P, role: 'tl', lane: 'lane-x', emSessionId: E })];

  catalog.recordSessionList(M, laneRows, deps);
  assert.equal(warn.length, 1);
  assert.equal(warn[0], `[remote-catalog] program-em-absent machine=${M} program=${P} em=aaaa9999 lanes=1 rows=1 provisional=0 delta=0`);

  // The EM row arrives in the next list: one return line, once.
  const present = [programSessionRow(E, { id: P, role: 'em', lane: null, emSessionId: E }), ...laneRows];
  catalog.recordSessionList(M, present, deps);
  assert.equal(warn.length, 2, 'exactly one return line');
  assert.equal(warn[1], `[remote-catalog] program-em-present machine=${M} program=${P} em=aaaa9999`);
  // ... and the mark is cleared: a later EM-present list logs nothing more.
  catalog.recordSessionList(M, present, deps);
  assert.equal(warn.length, 2, 'program-em-present fires once per absence, never per list');
});

test('provisional and delta ride the line from the caller; a non-delta flagged list says so', () => {
  catalog._resetProgramEmDiagnostics();
  const M = 'pool-em-flags-box';
  const P = 'pool-prog-flags';
  const E = 'dddd0000-1111-2222-3333-444455556666';
  const warn = [];
  const deps = start(emDeps(warn, [machineRow(M)]));
  const rows = [programSessionRow('tl-f', { id: P, role: 'tl', lane: 'lane-f', emSessionId: E })];

  catalog.recordSessionList(M, rows, deps, { provisional: true, delta: true });
  assert.equal(warn.length, 1);
  assert.equal(warn[0], `[remote-catalog] program-em-absent machine=${M} program=${P} em=dddd0000 lanes=1 rows=1 provisional=1 delta=1`);

  // A full (non-delta) list for a DIFFERENT program on the same machine is its own line, delta=0.
  const P2 = 'pool-prog-flags-2';
  catalog.recordSessionList(M, [programSessionRow('tl-g', { id: P2, role: 'tl', lane: 'lane-g', emSessionId: E })], deps);
  assert.equal(warn.length, 2);
  assert.equal(warn[1], `[remote-catalog] program-em-absent machine=${M} program=${P2} em=dddd0000 lanes=1 rows=1 provisional=0 delta=0`);
});

test('the quiet shapes log nothing — EM already present, an EM-led program, a lane-less program, a non-TL role', () => {
  catalog._resetProgramEmDiagnostics();
  const M = 'pool-em-quiet-box';
  const E = 'cccc1111-0000-2222-3333-444455556666';
  const warn = [];
  const deps = start(emDeps(warn, [machineRow(M)]));

  // (1) the EM row is in the SAME list: nothing to report.
  catalog.recordSessionList(M, [
    programSessionRow(E, { id: 'pool-quiet-1', role: 'em', lane: null, emSessionId: E }),
    programSessionRow('tl-q1', { id: 'pool-quiet-1', role: 'tl', lane: 'lane-q1', emSessionId: E }),
  ], deps);
  assert.equal(warn.length, 0, 'EM present -> no absent line');

  // (2) a TL row with NO program at all, and a TL row with no emSessionId: nothing to key on.
  catalog.recordSessionList(M, [
    { id: 'plain-1', label: 'plain', type: 'pty', status: 'running' },
    programSessionRow('tl-q2', { id: 'pool-quiet-2', role: 'tl', lane: 'lane-q2' }),
  ], deps);
  assert.equal(warn.length, 0, 'no emSessionId -> nothing to report');

  // (3) a non-TL program role (an 'em' stamp whose emSessionId names an id NOT in this list) is not a lane.
  catalog.recordSessionList(M, [
    programSessionRow('em-orphan', { id: 'pool-quiet-3', role: 'em', lane: null, emSessionId: 'not-in-this-list' }),
  ], deps);
  assert.equal(warn.length, 0, 'only a TL lane row is a missing-EM signal');

  // (4) an empty list, a null row and a non-object row: nothing, and nothing throws.
  catalog.recordSessionList(M, [], deps);
  catalog.recordSessionList(M, [null, 'not-a-row'], deps);
  assert.equal(warn.length, 0);

  // Sanity: a real absent lane still reports after all the quiet shapes (the mark reset above holds no stale key).
  catalog.recordSessionList(M, [programSessionRow('tl-q4', { id: 'pool-quiet-4', role: 'tl', lane: 'lane-q4', emSessionId: E })], deps);
  assert.equal(warn.length, 1);
  assert.match(warn[0], /program-em-absent machine=pool-em-quiet-box program=pool-quiet-4 em=cccc1111 lanes=1 rows=1/);
});
