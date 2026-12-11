'use strict';

// After a hub restart `S._hostStats` is empty, so every box card printed "—" for CPU/MEM beside a
// sparkline drawn from the PERSISTED `peer_host_samples` table. The registry now seeds that in-memory
// entry on a MISS, once per box, from the persisted history this hub already holds — and a SEEDED
// entry is not a read, so it never delays the sweep's next real read of that box.
//
// Pure by construction: no listener, no port, no CTM db, no timer, no wall clock (the hub clock is
// injected). The sweep runs through the module's own exported seam with a fetch double, exactly as
// tests/machine-registry-sweep-concurrency.test.js drives it. Ids are invented (`box-a`, `box-b`,
// `self-x`). The ONE real-store read uses an in-memory sqlite handle, because "does
// `limit: 1` mean the NEWEST row?" is a property of that store and of nothing else.
//
// @test-inputs: ../lib/machine-registry.js ../lib/machine-host-history.js ../lib/machine-access-status.js ../lib/storage/peer-host-history-store.js ../lib/peer-transport.js ../lib/lan-listener.js ../lib/lan-tls.js ../lib/lan-shared.js ../lib/peer-transport/

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The last case dials a PINNED private-LAN url through the REAL transport (the
// pinned branch ignores an injected fetch), so the LAN classifier itself is substituted for this
// process only — exactly the substitution tests-integration/lan-first-pair.test.js makes in its CHILD
// processes via a preload. ORDER IS LOAD-BEARING: lib/peer-transport.js destructures
// `isPrivateLanIPv4` when it is first required, and lib/machine-registry reaches it, so the swap below
// must run before the registry is loaded.
const lanShared = require('../lib/lan-shared');
const realIsPrivateLanIPv4 = lanShared.isPrivateLanIPv4;
lanShared.isPrivateLanIPv4 = function isPrivateLanIPv4OrLoopback(value) {
  return String(value === undefined || value === null ? '' : value).trim() === '127.0.0.1' || realIsPrivateLanIPv4(value);
};

const lanListener = require('../lib/lan-listener');
const registry = require('../lib/machine-registry');
const { latestPersistedSample } = require('../lib/machine-host-history');

const T0 = 1_700_000_000_000; // a fixed hub clock; never Date.now()

// --- fakes ------------------------------------------------------------------------------------

/** One machines row, as db.listMachineRows() returns it. */
function machineRow(overrides = {}) {
  return {
    instanceId: 'box-a', displayName: 'box', url: 'http://box-a:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0, ...overrides,
  };
}

/**
 * The machines owner and the persisted peer history in one in-memory double. `readPeerHostHistory`
 * mirrors the REAL store's contract (lib/storage/peer-host-history-store.js): the newest `limit` rows
 * at or before `untilMs`, ASCENDING, with the machine's own `checked_at`. `fail` makes it throw, so
 * the read-error branch is reachable without a broken database.
 */
function createFakeDb({ rows = [], samples = [], checkedAt = 0, fail = null } = {}) {
  const calls = [];
  return {
    calls,
    historyReads: () => calls.filter((call) => call.action === 'readPeerHostHistory'),
    listMachineRows: () => rows.map((row) => ({ ...row })),
    readPeerHostHistory(args = {}) {
      calls.push({ action: 'readPeerHostHistory', ...args });
      if (fail) throw fail;
      const limit = Number(args.limit) || samples.length;
      const until = Number(args.untilMs) || 0;
      return { samples: samples.filter((s) => s.at <= until).slice(-limit).map((s) => ({ ...s })), checkedAt };
    },
  };
}

const MANIFEST_PATH = '/api/sync/manifest';
// The peer safe-status route the TTL-gated follow-up read dials (`lib/machine-access-status.js`
// `PEER_STATUS_PATH`); spelled here so the fixture answers it and counts the read.
const ACCESS_STATUS_PATH = '/api/access/status';

/**
 * The box-side fetch double: the manifest probe answers, every other post-probe chain leg answers 404
 * (a box older than those routes), and `/api/host/stats` answers `spec.stats(boxId)` — a body or a
 * status number. Every call is logged: `statsDials()` is how "the sweep read the seeded box on its
 * FIRST tick" is proved.
 */
function boxFetch(spec = {}) {
  const calls = [];
  const impl = async (url) => {
    const { hostname, pathname } = new URL(url);
    calls.push({ boxId: hostname, pathname });
    await Promise.resolve(); // a real suspension, exactly like a network read
    if (pathname === MANIFEST_PATH) return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    if (pathname === '/api/host/stats') {
      const answer = spec.stats ? spec.stats(hostname) : { latest: { at: T0, cpuPct: 42 } };
      if (typeof answer === 'number') return { ok: false, status: answer, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => answer };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  impl.calls = calls;
  impl.statsDials = () => calls.filter((call) => call.pathname === '/api/host/stats').length;
  return impl;
}

/** ONE sweep at the injected hub clock. `awayPathProxyExists` keeps the sweep off the real home dir. */
function sweepOnce(db, fetchImpl, now) {
  return registry.probeMachinesOnce({ fetchImpl }, { db, now: () => now, awayPathProxyExists: false });
}

// --- a REAL pinned LAN listener (the `row`-threading case) ----------------------

const LOOPBACK = '127.0.0.1';
// A private-LAN IPv4 assembled here so no literal private address appears in this file (the same
// idiom tests/peer-transport.test.js uses). Each octet is its own token, so no single token is the
// address. The listener below still BINDS loopback — the address only has to be a non-internal
// RFC-1918 IPv4 for lib/lan-listener.js to mint its leaf and advertise the origin.
const LAN_PRIVATE = [172, 16, 0, 5].join('.');
const LAN_BOX = 'box-lan-1';
const WILDCARD_MASK = '255.255.255.0';

let fixtureDataDir = '';
const runningFixtures = [];

test.before(() => {
  fixtureDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-stats-seed-'));
  fs.chmodSync(fixtureDataDir, 0o700);
});

test.after(async () => {
  for (const handle of runningFixtures) {
    try { await handle.stop(); } catch { /* expected: a fixture listener already stopped needs no second stop */ }
  }
  if (fixtureDataDir) fs.rmSync(fixtureDataDir, { recursive: true, force: true });
});

function interfacesWith(address) {
  return { ctmtest0: [{ address, netmask: WILDCARD_MASK, family: 'IPv4', internal: false }] };
}

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

/**
 * A REAL https listener on loopback with the lib's own self-signed leaf, answering the ONE manifest
 * identity read and the ONE host-stats read the sweep makes after it. `state` counts the requests that
 * actually REACHED the handler, which is what "the read was dialled under the pin" turns on: without
 * the row, `peerFetch` refuses the dial `machine_tls_pin_missing` before a socket opens, so the
 * counter stays 0 and no sample can arrive.
 */
async function startLanFixture() {
  const state = { manifests: 0, stats: 0, accessStatus: 0, requests: [] };
  const handle = await lanListener.startLanListeners({
    dataDir: fixtureDataDir,
    primaryPort: 0,
    port: 0,
    bindHost: LOOPBACK,
    networkInterfaces: interfacesWith(LAN_PRIVATE),
    handler: (req, res) => {
      const { pathname } = new URL(req.url, `https://${LOOPBACK}`);
      state.requests.push(pathname);
      if (pathname === MANIFEST_PATH) {
        state.manifests += 1;
        return sendJson(res, 200, { manifest: { instanceId: LAN_BOX } });
      }
      if (pathname === '/api/host/stats') {
        state.stats += 1;
        return sendJson(res, 200, { latest: { at: T0, cpuPct: 42 } });
      }
      if (pathname === ACCESS_STATUS_PATH) {
        // The peer's safe-status answer, identity-pinned by `instanceId` (machine-access-status's rule).
        state.accessStatus += 1;
        return sendJson(res, 200, { instanceId: LAN_BOX, methods: [] });
      }
      return sendJson(res, 404, {});
    },
    hasPool: () => true,
    logger: { info() {}, warn() {} },
  });
  runningFixtures.push(handle);
  const listener = (handle.listeners || [])[0];
  assert.ok(listener && listener.port > 0, 'fixture: the pinned LAN listener bound an OS-assigned port');
  return { state, origin: `https://${LOOPBACK}:${listener.port}`, fingerprint: listener.fingerprint };
}

/** Capture console.warn for the duration of `run`. */
function warningLines(run) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    run();
  } finally {
    console.warn = original;
  }
  return lines;
}

test.beforeEach(() => registry._resetMachineRegistryStateForTests());

// --- a miss is seeded from the persisted newest sample ---------------------------------

test('an empty entry is seeded with the NEWEST persisted sample and its own checkedAt', () => {
  const db = createFakeDb({
    rows: [machineRow()],
    samples: [{ at: T0 - 120_000, cpuPct: 1 }, { at: T0 - 60_000, cpuPct: 2 }],
    checkedAt: T0 - 55_000,
  });

  const [row] = registry.listMachines({ db, now: () => T0 }).machines;

  // The honesty bit rides the stats view — a persisted seed is NOT a read (`seeded: true`).
  assert.deepEqual(row.stats, { sample: { at: T0 - 60_000, cpuPct: 2 }, checkedAt: T0 - 55_000, seeded: true });
  // The persisted hub-clock stamp is kept as-is — a seeded sample keeps its real AGE.
  assert.ok(row.stats.checkedAt < T0, 'the seed is never re-stamped as current');
  assert.deepEqual(db.historyReads(), [{ action: 'readPeerHostHistory', machineId: 'box-a', untilMs: T0, limit: 1 }]);
});

// --- one read per box per process ------------------------------------------------------

test('the db is read once per box — a second view call never re-queries, empty or not', () => {
  const db = createFakeDb({ rows: [machineRow(), machineRow({ instanceId: 'box-b' })], samples: [{ at: T0 - 1_000, cpuPct: 3 }], checkedAt: T0 - 900 });

  registry.listMachines({ db, now: () => T0 });
  registry.listMachines({ db, now: () => T0 + 1_000 });
  registry.hostStatsFor('box-a', { db, now: () => T0 + 2_000 });

  assert.deepEqual(db.historyReads().map((call) => call.machineId), ['box-a', 'box-b'], 'one read per box, never per call');

  // A box the store holds NOTHING for is still read once — the empty entry is what makes
  // `/api/machines` a cache read rather than one indexed query per box per poll.
  registry._resetMachineRegistryStateForTests();
  const empty = createFakeDb({ rows: [machineRow()] });
  assert.deepEqual(registry.listMachines({ db: empty, now: () => T0 }).machines[0].stats, null, 'an empty seed still reads as never read');
  registry.listMachines({ db: empty, now: () => T0 + 1_000 });
  assert.equal(empty.historyReads().length, 1, 'a box with no persisted row is never re-queried');
});

// --- a failed read is HANDLEd, never thrown out of the view -----------------------------

test('a throwing persisted read yields no stats (never read), warns once and never throws', () => {
  const db = createFakeDb({ rows: [machineRow()], fail: new Error('fixture store down') });

  const warnings = warningLines(() => {
    const [row] = registry.listMachines({ db, now: () => T0 }).machines;
    assert.equal(row.stats, null, 'a failed seed read still reads as never read');
  });

  assert.ok(
    warnings.some((line) => line.includes('seed read failed')),
    `the fault was REPORTed, not swallowed silently; captured: ${JSON.stringify(warnings)}`,
  );
  // The failed read is still a miss that was PAID for: no second attempt on the next poll.
  assert.equal(db.historyReads().length, 1);
  registry.listMachines({ db, now: () => T0 + 1_000 });
  assert.equal(db.historyReads().length, 1);
});

// --- self is never seeded ---------------------------------------------------------------

test('the self id is never seeded, and its row keeps the "never read" answer', () => {
  const db = createFakeDb({
    rows: [machineRow({ instanceId: 'self-x' }), machineRow()],
    samples: [{ at: T0 - 5_000, cpuPct: 4 }],
    checkedAt: T0 - 4_000,
  });
  const deps = { db, now: () => T0, selfInstanceId: () => 'self-x' };

  const rows = new Map(registry.listMachines(deps).machines.map((row) => [row.instanceId, row]));

  assert.equal(rows.get('self-x').stats, null, 'self has its own sampler — never a seeded peer sample');
  assert.equal(registry.hostStatsFor('self-x', deps), null);
  assert.equal(rows.get('box-a').stats.sample.at, T0 - 5_000, 'the box beside it was seeded normally');
  assert.deepEqual(db.historyReads().map((call) => call.machineId), ['box-a'], 'self was never read at all');
});

// --- a seeded entry is due on the very next sweep ---------------------------------------

test('(i): a seeded box is read on the FIRST tick, and the real read replaces the seed', async () => {
  // 10 s before the sweep: a stamped entry would sit out the full 60 s window. That inside-the-window
  // seed is what makes the dial count below decisive.
  const persisted = { at: T0 - 10_000, cpuPct: 7 };
  const db = createFakeDb({ rows: [machineRow()], samples: [persisted], checkedAt: T0 - 10_000 });
  assert.deepEqual(registry.listMachines({ db, now: () => T0 }).machines[0].stats.sample, persisted);

  const fetchImpl = boxFetch({ stats: () => ({ latest: { at: T0, cpuPct: 91 } }) });
  const result = await sweepOnce(db, fetchImpl, T0);

  assert.equal(result.ok, true);
  assert.equal(fetchImpl.statsDials(), 1, 'the seeded box was read immediately, not after 60 s');
  // The real read REPLACED the seed, so the honesty bit is now false.
  assert.deepEqual(registry.listMachines({ db, now: () => T0 }).machines[0].stats, { sample: { at: T0, cpuPct: 91 }, checkedAt: T0, seeded: false });

  // The successful read DROPPED `seeded` (a seeded entry would be due again at once): the ordinary
  // 60 s cadence now applies, exactly as it did before this change.
  await sweepOnce(db, fetchImpl, T0 + 59_999);
  assert.equal(fetchImpl.statsDials(), 1, 'inside 60 s of a real read the sample is reused');
  await sweepOnce(db, fetchImpl, T0 + 60_000);
  assert.equal(fetchImpl.statsDials(), 2, 'at 60 s the box is re-read');
});

test('(ii): a FAILED read keeps the seeded sample and its old checkedAt (never blanked)', async () => {
  const persisted = { at: T0 - 10_000, cpuPct: 7 };
  const db = createFakeDb({ rows: [machineRow()], samples: [persisted], checkedAt: T0 - 9_500 });
  assert.equal(registry.listMachines({ db, now: () => T0 }).machines[0].stats.checkedAt, T0 - 9_500);

  const fetchImpl = boxFetch({ stats: () => 404 }); // the box answers its manifest, its stats route is gone
  const result = await sweepOnce(db, fetchImpl, T0);

  assert.equal(result.ok, true, 'one box\'s failed stats read never fails the sweep');
  assert.equal(fetchImpl.statsDials(), 1, 'the seeded box was really re-read');
  assert.deepEqual(
    registry.listMachines({ db, now: () => T0 }).machines[0].stats,
    { sample: persisted, checkedAt: T0 - 9_500, seeded: false },
    'the held sample survives WITH its own stamp, so "stats stale" stays honest',
  );
});

// --- `limit: 1` is the newest row (the assumption the seed is built on) -----------------

test('the store\'s `limit: 1` read is the NEWEST row, which is what the seed takes', () => {
  const Database = require('better-sqlite3');
  const { createPeerHostHistoryStore } = require('../lib/storage/peer-host-history-store');
  const handle = new Database(':memory:'); // no file, no port, no CTM db
  try {
    const store = createPeerHostHistoryStore({ getTelemetryDb: () => handle });
    const older = { at: T0 - 120_000, cpuPct: 1 };
    const newer = { at: T0 - 60_000, cpuPct: 2 };
    store.recordPeerHostSamples({ machineId: 'box-a', samples: [older, newer], checkedAt: T0 - 55_000, now: T0 });

    const one = store.readPeerHostHistory({ machineId: 'box-a', untilMs: T0, limit: 1 });
    assert.deepEqual(one.samples, [newer], 'limit: 1 is the NEWEST row, never the oldest');

    // The seed's own read, against the same store: the last element of a 1-row answer is that row.
    assert.deepEqual(latestPersistedSample(store, 'box-a', { now: T0 }), { sample: newer, checkedAt: T0 - 55_000 });

    // And the fallback the route names is equivalent: the default read is ASCENDING, so its last
    // element is the newest row too — the choice cannot silently flip to the oldest sample.
    const all = store.readPeerHostHistory({ machineId: 'box-a', untilMs: T0 });
    assert.deepEqual(all.samples, [older, newer]);
    assert.equal(latestPersistedSample(store, 'box-a', { now: T0 }).sample.at, all.samples[all.samples.length - 1].at);
  } finally {
    handle.close();
  }
});

test('`latestPersistedSample` is an empty seed for a store that cannot answer, and never throws', () => {
  assert.deepEqual(latestPersistedSample(null, 'box-a', { now: T0 }), { sample: null, checkedAt: 0 });
  assert.deepEqual(latestPersistedSample({}, 'box-a', { now: T0 }), { sample: null, checkedAt: 0 });
  assert.deepEqual(latestPersistedSample({ readPeerHostHistory: () => ({ samples: [{ at: T0 }], checkedAt: T0 }) }, '', { now: T0 }),
    { sample: null, checkedAt: 0 }, 'no id is no read');
  let reads = 0;
  const empty = { readPeerHostHistory: () => { reads += 1; return { samples: [], checkedAt: 0 }; } };
  assert.deepEqual(latestPersistedSample(empty, 'box-a', { now: T0 }), { sample: null, checkedAt: 0 });
  assert.equal(reads, 1);
  // A store that held rows but no usable stamp falls back to the sample's own `at` (never checkedAt 0
  // beside a real sample, which would read as "fresh" to a 180 s staleness check).
  const unstamped = { readPeerHostHistory: () => ({ samples: [{ at: T0 - 1_000 }], checkedAt: 0 }) };
  assert.deepEqual(latestPersistedSample(unstamped, 'box-a', { now: T0 }), { sample: { at: T0 - 1_000 }, checkedAt: T0 - 1_000 });
});

// --- the sweep's follow-up reads dial a pinned LAN row UNDER its pin ---------

test('a pinned private-LAN row is read by the sweep\'s follow-ups, so the card\'s stats sample is populated', async () => {
  const fixture = await startLanFixture();
  const laneRow = machineRow({
    instanceId: LAN_BOX,
    url: fixture.origin,
    urls: [fixture.origin],
    lanTls: { fingerprint: fixture.fingerprint, urls: [fixture.origin] },
  });
  const db = createFakeDb({ rows: [laneRow] });

  const result = await registry.probeMachinesOnce({}, { db, now: () => T0, awayPathProxyExists: false });

  assert.equal(result.ok, true, 'the sweep ran');
  assert.equal(fixture.state.manifests, 1, 'the manifest probe dialled the LAN origin under the row\'s pin');
  // The point of the fix: the follow-up stats read carries the SAME row, so it is dialled under the pin
  // too instead of being refused `machine_tls_pin_missing` before a socket opens — which is exactly why
  // the box card showed CPU/MEM as "—" while the box was up.
  assert.equal(fixture.state.stats, 1, 'the follow-up stats read reached the box — it was not refused machine_tls_pin_missing');
  assert.deepEqual(
    registry.listMachines({ db, now: () => T0 }).machines[0].stats,
    { sample: { at: T0, cpuPct: 42 }, checkedAt: T0, seeded: false },
    'the card\'s sample came from the box over the pinned dial, not from a seed',
  );
});

test('the sweep\'s TTL-gated PEER STATUS read keeps the row, so a pinned private-LAN row reads as ok', async () => {
  // `noteProbe` records the observation and THEN reads the peer's safe status through `_getJsonBox`.
  // Pre-fix it rebuilt that read's options as `{fetchImpl, timeoutMs, peerHeaders}` — dropping the row —
  // so a private-LAN `https` origin was refused `machine_tls_pin_missing` before a socket opened and the
  // row's `access` stayed `something stale/unavailable`. Keep the row and the read reaches the box.
  const fixture = await startLanFixture();
  const laneRow = machineRow({
    instanceId: LAN_BOX,
    url: fixture.origin,
    urls: [fixture.origin],
    lanTls: { fingerprint: fixture.fingerprint, urls: [fixture.origin] },
  });
  const db = createFakeDb({ rows: [laneRow] });

  const result = await registry.probeMachinesOnce({}, { db, now: () => T0, awayPathProxyExists: false });

  assert.equal(result.ok, true, 'the sweep ran');
  assert.equal(fixture.state.accessStatus, 1, 'the peer status read reached the box — the row survived the rebuilt options');
  const row = registry.listMachines({ db, now: () => T0 }).machines[0];
  assert.ok(row.access, 'the row now carries a peer access verdict, not null');
  assert.equal(row.access.stale, false, 'the peer answered its own safe-status route, so the read is not stale/unavailable');
  assert.equal(row.access.unknown, false, 'the peer has the route, so it is not "unknown"');
  assert.equal(row.access.checkedAt, T0, 'the HUB clock stamps the read');
});
