'use strict';

// A reach-linked box's stored name follows its /api/reach/hello answer.
//
// The defect this file pins: lib/reach-links.js `create({grantorName})` writes the
// peer's name ONCE, at link creation, and nothing ever updates it — so the box's
// `~/.memda/data/reach/links.json` still says `{grantorInstanceId:'ctm-example01-3456',
// grantorName:'Local CTM'}` and the phone labels every peer's session `◈ Local CTM`. The registry's
// sweep already reads the peer's CURRENT name on every identity-pinned reach hello (the answer body's
// `displayName`) and used to drop it (`lib/machine-registry.js` sweepBox: `if (reach.isReachRow)
// return;`). The sweep now remembers it (the Syncthing advertised-device-name fix for the same bug class).
//
// The sweep cases drive the REAL sweep: a reach row is a roster row whose instance id has a LIVE link
// (lib/machine-registry-reach.js `viewFields` is what says `transport:'reach'`), so the fixture
// creates one through the process singleton and attaches it. `attach()` needs a duplex and binds the
// link's loopback egress port — the sweep never dials it (its fetch is stubbed), and the fixture
// detaches in `finally`, so no port is left bound.

// @test-inputs: ../lib/reach-links.js ../lib/machine-registry-reach.js ../lib/machine-registry.js ../lib/machine-registry/

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const links = require('../lib/reach-links');
const registry = require('../lib/machine-registry');
const { atomicWriteFileSync } = require('../atomic-write');

// One fixed hub clock (never Date.now()), so a probe tick is reproducible.
const T0 = 1_700_000_000_000;

// A second reach-access instance over the registry's own helpers, for the probe/remember seams the
// sweep calls. lib/machine-registry-reach.js reads the link store singleton itself.
const reach = require('../lib/machine-registry-reach')({
  dialUrls: (machine) => (Array.isArray(machine.urls) ? machine.urls : []).filter(Boolean),
  getJsonBox,
});

/** The registry's one JSON GET, in test-local form (the shape `getJsonBox` must return). */
async function getJsonBox(url, pathname, { fetchImpl } = {}) {
  const res = await fetchImpl(`${url}${pathname}`, { method: 'GET' });
  if (!res || res.ok === false) return { ok: false, error: `http_${res && res.status}`, status: res && res.status, body: null };
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null; // expected: a non-JSON 200 body is a null body, exactly as _getJsonBox reports it
  }
  return { ok: true, error: '', status: res.status, body };
}

/** A reach probe's fetch double: every `/api/reach/hello` answers `body`, and every path is recorded. */
function helloFetch(body) {
  const calls = [];
  const impl = async (url) => {
    calls.push(new URL(url).pathname);
    return { ok: true, status: 200, json: async () => body };
  };
  impl.calls = calls;
  return impl;
}

/** In-memory db.js stand-in: the machines owner functions the sweep's write path dispatches to. */
function createFakeDb(seed = []) {
  const rows = new Map(seed.map((row) => [row.instanceId, { ...row }]));
  const calls = [];
  return {
    rows,
    calls,
    listMachineRows: () => [...rows.values()].map((row) => ({ ...row })),
    upsertMachineRow(row) {
      calls.push({ action: 'upsertMachineRow', instanceId: row.instanceId });
      rows.set(row.instanceId, { ...(rows.get(row.instanceId) || {}), ...row });
      return 1;
    },
    recordMachineProbe(instanceId, patch) {
      calls.push({ action: 'recordMachineProbe', instanceId });
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row, health: patch.health, healthDetail: patch.healthDetail, lastSeenAt: patch.lastSeenAt,
      });
      return 1;
    },
  };
}

/** A roster row for the linked peer — reach by its LIVE link, already `reachable` so a sweep is write-free. */
function reachRow(instanceId, displayName) {
  return {
    instanceId, displayName, url: '', urls: [], memdaUrl: '', enabled: 1,
    health: 'reachable', healthDetail: '', lastSeenAt: T0,
  };
}

/** A store whose writes are recorded: the spy the no-write cases need, delegating to the real atomic writer. */
function makeStore(dir) {
  const writes = [];
  const store = links.createLinkStore({
    dataDir: dir,
    now: () => T0,
    atomicWrite: (file, data, options) => { writes.push(data); atomicWriteFileSync(file, data, options); },
  });
  return { store, writes };
}

let dataDir = '';
const caseDirs = [];
let savedDataDir = null;

before(() => {
  savedDataDir = typeof process.env.CTM_DATA_DIR === 'string' ? process.env.CTM_DATA_DIR : null;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-link-name-'));
  process.env.CTM_DATA_DIR = dataDir;
  links._resetLinkStoreForTests();
});

after(async () => {
  // DRAIN the singleton's queued writes BEFORE the data dir is restored and the temp dir removed.
  // `_dir()` resolves lazily at write time, so a write still in flight when `CTM_DATA_DIR` goes away
  // re-resolves onto the fallback data home — which is how this file's own `liveLink('g1', 'Local CTM')`
  // fixture reached the install's `reach/links.json` (the hub then audited `machine_unknown` refusals
  // against `g1`). The store's own test-data-dir guard refuses that write outright; this drain keeps the
  // fixture from ever relying on the guard.
  try {
    await links.getLinkStore().flush();
  } catch {
    /* expected: a refused write is recorded on lastWriteError(); this hook only drains */
  }
  links._resetLinkStoreForTests();
  if (savedDataDir === null) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
  for (const dir of caseDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** One case's own temp dir (removed wholesale by `after`), rooted in os.tmpdir() like the harness. */
function caseDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-link-case-'));
  caseDirs.push(dir);
  return dir;
}

/**
 * The live-link fixture: a link for `grantorInstanceId` in the process singleton, ATTACHED. That is
 * what makes the peer's roster row a reach row (`viewFields` ⇒ `transport:'reach'`) and it is the
 * state the sweep's new branch runs in.
 */
async function liveLink(grantorInstanceId, grantorName) {
  const store = links.getLinkStore();
  const made = store.create({ grantorInstanceId, grantorName });
  const link = store.get(made.linkId);
  await store.attach(link, new PassThrough(), null);
  return { store, link };
}

// --- setGrantorName renames and persists -------------------------------------------------------

test('setGrantorName renames the grantor’s record, persists, and a fresh store lists the new name', async () => {
  const dir = caseDir();
  const { store, writes } = makeStore(dir);
  store.create({ grantorInstanceId: 'g1', grantorName: 'Local CTM' });
  await store.flush();
  assert.equal(store.list()[0].grantorName, 'Local CTM', 'the name minted at link creation');
  assert.equal(writes.length, 1, 'create() persisted once');

  assert.equal(store.setGrantorName('g1', 'box-1'), true, 'a different name is a change');
  assert.equal(store.list()[0].grantorName, 'box-1', 'the in-memory record is renamed at once');
  await store.flush();
  assert.equal(writes.length, 2, 'the rename went through the store’s existing write path');

  const fresh = links.createLinkStore({ dataDir: dir });
  await fresh.load();
  assert.equal(fresh.list()[0].grantorName, 'box-1', 'a fresh store over the same data dir reads it');
  assert.equal(fresh.get(fresh.list()[0].linkId).grantorName, 'box-1', '_normalizeRecord kept it');
});

test('EVERY record for the grantor is renamed; another grantor’s record is untouched', async () => {
  const dir = caseDir();
  fs.mkdirSync(path.join(dir, 'reach'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'reach', 'links.json'), `${JSON.stringify({
    v: 1,
    links: [
      { linkId: 'link-a', grantorInstanceId: 'g1', grantorName: 'Local CTM' },
      { linkId: 'link-b', grantorInstanceId: 'g2', grantorName: 'box-a' },
      { linkId: 'link-c', grantorInstanceId: 'g1', grantorName: 'Local CTM' },
    ],
  }, null, 2)}\n`);
  const store = links.createLinkStore({ dataDir: dir });
  await store.load();

  assert.equal(store.setGrantorName('g1', 'box-1'), true);
  await store.flush();
  assert.deepEqual(store.list().map((link) => link.grantorName), ['box-1', 'box-a', 'box-1']);

  const fresh = links.createLinkStore({ dataDir: dir });
  await fresh.load();
  assert.deepEqual(fresh.list().map((link) => link.grantorName), ['box-1', 'box-a', 'box-1']);
});

// --- an unchanged or blank name writes nothing -------------------------------------------------

test('the same name again returns false and writes nothing at all', async () => {
  const dir = caseDir();
  const { store, writes } = makeStore(dir);
  store.create({ grantorInstanceId: 'g1', grantorName: 'box-1' });
  await store.flush();
  const file = path.join(dir, 'reach', 'links.json');
  const beforeBytes = fs.readFileSync(file, 'utf8');

  assert.equal(store.setGrantorName('g1', 'box-1'), false, 'an unchanged name is not a change');
  await store.flush();
  assert.equal(writes.length, 1, 'nothing was written');
  assert.equal(fs.readFileSync(file, 'utf8'), beforeBytes, 'the file is byte-for-byte the same');
});

test('an empty id or an empty/blank name is a no-op false — never a blank name over a good one', async () => {
  const dir = caseDir();
  const { store, writes } = makeStore(dir);
  store.create({ grantorInstanceId: 'g1', grantorName: 'Local CTM' });
  await store.flush();

  for (const [id, name] of [['', 'box-1'], ['   ', 'box-1'], ['g1', ''], ['g1', '   '], [null, 'box-1'], ['g1', null]]) {
    assert.equal(store.setGrantorName(id, name), false, `no-op for ${JSON.stringify([id, name])}`);
  }
  assert.equal(store.setGrantorName('unknown-grantor', 'box-1'), false, 'a grantor with no record changes nothing');
  await store.flush();
  assert.equal(writes.length, 1, 'none of the no-ops wrote');
  assert.equal(store.list()[0].grantorName, 'Local CTM');
});

test('the remembered name is capped at the 80 chars create() allows', async () => {
  const dir = caseDir();
  const store = links.createLinkStore({ dataDir: dir, now: () => T0 });
  store.create({ grantorInstanceId: 'g1', grantorName: 'Local CTM' });
  await store.flush();

  assert.equal(store.setGrantorName('g1', `  ${'x'.repeat(200)}  `), true);
  assert.equal(store.list()[0].grantorName, 'x'.repeat(80));
});

// --- the sweep remembers the advertised name ---------------------------------------------------

test('the sweep persists the hello’s advertised name and the link-only row serves it', async () => {
  links._resetLinkStoreForTests();
  registry._resetMachineRegistryStateForTests();
  const { store, link } = await liveLink('g1', 'Local CTM');
  try {
    const db = createFakeDb([reachRow('g1', 'Local CTM')]);
    const fetchImpl = helloFetch({ instanceId: 'g1', displayName: 'box-1' });
    const result = await registry.probeMachinesOnce(
      { fetchImpl, timeoutMs: 1000 },
      { db, now: () => T0, awayPathProxyExists: false },
    );

    assert.equal(result.probed, 1);
    assert.deepEqual(fetchImpl.calls, ['/api/reach/hello'], 'a reach row answers the reach probe and nothing else');
    assert.equal(store.list()[0].grantorName, 'box-1', 'the sweep remembered the advertised name');

    await store.flush();
    const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'reach', 'links.json'), 'utf8'));
    assert.equal(onDisk.links[0].grantorName, 'box-1', 'and persisted it');

    const rows = reach.appendLinkOnlyMachines([]);
    assert.equal(rows.length, 1, 'the peer with no roster row is still listed');
    assert.equal(rows[0].instanceId, 'g1');
    assert.equal(rows[0].displayName, 'box-1', 'the row reads the refreshed name');
    assert.equal(rows[0].transport, 'reach');
  } finally {
    store.detach(link.linkId);
  }
});

test('a second sweep that re-advertises the same name writes nothing more', async () => {
  links._resetLinkStoreForTests();
  registry._resetMachineRegistryStateForTests();
  const { store, link } = await liveLink('g1', 'Local CTM');
  try {
    const db = createFakeDb([reachRow('g1', 'Local CTM')]);
    const deps = { db, now: () => T0, awayPathProxyExists: false };
    await registry.probeMachinesOnce({ fetchImpl: helloFetch({ instanceId: 'g1', displayName: 'box-1' }), timeoutMs: 1000 }, deps);
    const file = path.join(dataDir, 'reach', 'links.json');
    await store.flush();
    const afterFirst = fs.readFileSync(file, 'utf8');

    await registry.probeMachinesOnce({ fetchImpl: helloFetch({ instanceId: 'g1', displayName: 'box-1' }), timeoutMs: 1000 }, deps);
    await store.flush();
    assert.equal(store.list()[0].grantorName, 'box-1');
    assert.equal(fs.readFileSync(file, 'utf8'), afterFirst, 'a steady-state tick does not rewrite the store');
  } finally {
    store.detach(link.linkId);
  }
});

// --- only a matching, non-empty name renames ---------------------------------------------------

test('the probe carries the RAW name — advertisedName is the hello’s, displayName keeps its row fallback', async () => {
  const machine = { instanceId: 'g1', displayName: 'Local CTM', url: 'http://127.0.0.1:1', urls: ['http://127.0.0.1:1'] };
  const named = await reach.probeReachHello(machine, { fetchImpl: helloFetch({ instanceId: 'g1', displayName: ' box-1 ' }), timeoutMs: 1000 });
  assert.equal(named.ok, true);
  assert.equal(named.advertisedName, 'box-1');
  assert.equal(named.displayName, 'box-1');

  const nameless = await reach.probeReachHello(machine, { fetchImpl: helloFetch({ instanceId: 'g1' }), timeoutMs: 1000 });
  assert.equal(nameless.ok, true);
  assert.equal(nameless.advertisedName, '', 'no name advertised is an EMPTY remembered name');
  assert.equal(nameless.displayName, 'Local CTM', 'the row fallback is unchanged, so the row still has a label');
});

test('a mismatched identity or an empty name never renames the stored record', async () => {
  links._resetLinkStoreForTests();
  registry._resetMachineRegistryStateForTests();
  const { store, link } = await liveLink('g1', 'Local CTM');
  try {
    const deps = { db: createFakeDb([reachRow('g1', 'Local CTM')]), now: () => T0, awayPathProxyExists: false };
    const mismatch = await registry.probeMachinesOnce(
      { fetchImpl: helloFetch({ instanceId: 'ctm-other-box-3456', displayName: 'box-1' }), timeoutMs: 1000 },
      deps,
    );
    assert.equal(mismatch.probed, 1);
    assert.equal(store.list()[0].grantorName, 'Local CTM', 'another box’s name is never this link’s name');

    await registry.probeMachinesOnce({ fetchImpl: helloFetch({ instanceId: 'g1', displayName: '' }), timeoutMs: 1000 }, deps);
    assert.equal(store.list()[0].grantorName, 'Local CTM', 'an empty advertised name leaves the stored one alone');
  } finally {
    store.detach(link.linkId);
  }
});

test('rememberDisplayName itself refuses a blank name or a blank instance id', () => {
  links._resetLinkStoreForTests();
  const store = links.getLinkStore();
  store.create({ grantorInstanceId: 'g1', grantorName: 'Local CTM' });
  assert.equal(reach.rememberDisplayName('g1', ''), false);
  assert.equal(reach.rememberDisplayName('g1', '   '), false);
  assert.equal(reach.rememberDisplayName('', 'box-1'), false);
  assert.equal(store.list()[0].grantorName, 'Local CTM');
  assert.equal(reach.rememberDisplayName('g1', 'box-1'), true);
  assert.equal(store.list()[0].grantorName, 'box-1');
});

// --- a failing store reports once per instance -------------------------------------------------

test('a store whose setGrantorName throws ⇒ false, one REPORT per instance, never a throw', () => {
  links._resetLinkStoreForTests();
  const store = links.getLinkStore();
  const originalSet = store.setGrantorName;
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(String(message));
  store.setGrantorName = () => { throw new Error('links.json is on fire'); };
  try {
    assert.equal(reach.rememberDisplayName('boom-1', 'box-1'), false);
    assert.equal(reach.rememberDisplayName('boom-1', 'box-1'), false);
    assert.equal(reach.rememberDisplayName('boom-2', 'box-1'), false);
    assert.equal(warnings.length, 2, 'exactly ONE report per instance, not one per sweep tick');
    assert.equal(warnings[0], '[reach] link name refresh failed for boom-1: links.json is on fire');
    assert.equal(warnings[1], '[reach] link name refresh failed for boom-2: links.json is on fire');
  } finally {
    store.setGrantorName = originalSet;
    console.warn = originalWarn;
  }
});

// =============================================================================================
// The reach PROBE dials the LINK, never the row's stale direct-path pins
// =============================================================================================
//
// A machine reached over a live reach/pool link gets a view whose `url`/`urls` are the link's loopback
// egress and whose `transport` is 'reach'/'uplink' (lib/machine-registry-reach.js `viewFields`), while
// the ROW still carries whatever `lanTls`/`peer` pins a manifest probe wrote BEFORE the link existed.
// `probeReachHello` used to dial `dialUrls(machine)`, whose ONE ordering puts the pinned LAN url FIRST
// and the link egress LAST — so the stale LAN listener answered `403 lan_listener_machines_only` and the
// hello never reached the live link. It now dials `dialUrls(linkDialRow(machine))` whenever
// `linkedRow(machine)`.
//
// The dialUrls injected here IS the registry's own ordering (`_dialUrls` = applicationDialUrlsOf), so
// the recording `getJsonBox` sees exactly what production would dial. `probeReachHello` reads only
// `dialUrls` + `getJsonBox`, so no link store is involved.

/** The registry's own probe dial ordering, as lib/machine-registry/parts/01-probe-agent.js `_dialUrls` composes it. */
const registryProbeDialUrls = (row) => require('../lib/member-dial-candidates').applicationDialUrlsOf(row, { bootstrap: false });

/** The linked row's shape: the link egress as url/urls, plus the stale direct-path pins it still carries. */
function linkedProbeRow() {
  return {
    instanceId: 'ctm-example01-3456',
    displayName: 'box-1',
    url: 'http://127.0.0.1:41001',
    urls: ['http://127.0.0.1:41001'],
    transport: 'reach',
    lanTls: { fingerprint: 'c'.repeat(64), urls: ['https://192.0.2.20:3456'] },
    peer: { relayOrigins: ['https://box-fx.r.example.test'] },
  };
}

test('probeReachHello dials the link egress only, never the row’s stale LAN pin', async () => {
  const egress = 'http://127.0.0.1:41001';
  const dialed = [];
  const access = require('../lib/machine-registry-reach')({
    dialUrls: registryProbeDialUrls,
    getJsonBox: async (url, pathname) => {
      dialed.push(`${url}${pathname}`);
      return { ok: true, error: '', status: 200, body: { instanceId: 'ctm-example01-3456', displayName: 'box-1' } };
    },
  });
  const result = await access.probeReachHello(linkedProbeRow(), {});
  assert.deepEqual(dialed, [`${egress}/api/reach/hello`], 'the stale LAN pin is never dialled');
  assert.equal(result.ok, true);
  assert.equal(result.url, egress, 'the answer is attributed to the link egress');
  assert.equal(result.instanceId, 'ctm-example01-3456');
});

test('a DIRECT row’s reach probe still dials its pinned LAN url first — only a link row is rewritten', async () => {
  const dialed = [];
  const access = require('../lib/machine-registry-reach')({
    dialUrls: registryProbeDialUrls,
    getJsonBox: async (url, pathname) => {
      dialed.push(`${url}${pathname}`);
      return { ok: true, error: '', status: 200, body: { instanceId: 'ctm-box-2-3456', displayName: 'box-2' } };
    },
  });
  const row = {
    ...linkedProbeRow(),
    instanceId: 'ctm-box-2-3456',
    displayName: 'box-2',
    transport: 'direct',
  };
  await access.probeReachHello(row, {});
  assert.equal(dialed[0], 'https://192.0.2.20:3456/api/reach/hello', 'an unlinked row keeps today’s dial order');
});
