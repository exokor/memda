'use strict';

// A probe
// ATTEMPT is a stored fact, and a registered box that has never answered still reaches a verdict.
//
//   Every probe attempt records `last_attempt_at` + `last_probe_code` — even when the verdict
//          did not move (`machines.last_seen_at` only ever moves on a SUCCESS, which is exactly the
//          hole that was missed).
//   A row the hub has never seen answer (`last_seen_at = 0`) becomes `unreachable` on its
//          SECOND failed attempt, with `healthDetail` = the probe's own code. The earlier walk
//          required `last_seen_at > 0` before it would ever say `unreachable`, so such a row sat at
//          `unknown` for ever.
//
// No wall clock and no sleep: the hub clock is injected (`deps.now`), so every case is a number in,
// a verdict out.
//
// @test-inputs: ../lib/machine-registry.js ../lib/machine-registry/ ../lib/machine-observed-identity.js ../db/parts/14-record-sync.js ../lib/migrations/v74-machine-probe-attempts.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const registry = require('../lib/machine-registry');
const { withClonedDb } = require('./helpers/temp-db');
// The probe walk's own module, so the verdict SHAPE (code + presented identity) can be read
// directly, not only through the persisted columns (tests/fleet-peer-lane.test.js does the same).
const probeAgent = require('../lib/machine-registry/parts/01-probe-agent');
// The heavy db.js specifier is built with path.join, exactly as tests/machine-row-names.test.js does.
const db = require(path.join(__dirname, '..', 'db.js'));

const T0 = 1_700_000_000_000;
const MANIFEST_PATH = '/api/sync/manifest';

/** In-memory stand-in for db.js's machine owner functions; the FULL patch is what this file reads. */
function createFakeDb(seed = []) {
  const rows = new Map();
  for (const row of seed) rows.set(row.instanceId, { ...row });
  const calls = [];
  return {
    rows,
    calls,
    writes() {
      return calls.filter((call) => call.action === 'recordMachineProbe');
    },
    // The pin write path goes through the SAME owner action (`upsertMachineRow`). Nothing is
    // persisted here on purpose — a spy that stored the pin would hide whether the 10-min RATE limit or
    // the "same pin" differential is what suppressed a second write.
    upserts() {
      return calls.filter((call) => call.action === 'upsertMachineRow');
    },
    // The owner write takes a SECOND argument — the write's provenance
    // (`{ peerSource }`) — so the spy records it verbatim. Asserting it is what proves the peer block
    // rode the re-pin channel rather than the ordinary roster channel.
    upsertMachineRow(row, opts) {
      calls.push({ action: 'upsertMachineRow', row: { ...row }, opts });
      return 1;
    },
    listMachineRows() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    recordMachineProbe(instanceId, patch) {
      calls.push({ action: 'recordMachineProbe', instanceId, patch: { ...patch } });
      const row = rows.get(instanceId);
      if (!row) return 0;
      rows.set(instanceId, {
        ...row,
        health: String(patch.health || row.health),
        healthDetail: String(patch.healthDetail || ''),
        lastSeenAt: Number(patch.lastSeenAt ?? row.lastSeenAt) || 0,
        lastAttemptAt: Number(patch.attemptAt ?? row.lastAttemptAt) || 0,
        lastProbeCode: String(patch.probeCode ?? row.lastProbeCode ?? ''),
      });
      return 1;
    },
  };
}

function machineRow(overrides = {}) {
  return {
    instanceId: 'box-1', displayName: 'box', url: 'http://box-1:3556', memdaUrl: '',
    enabled: 1, health: 'reachable', healthDetail: '', lastSeenAt: T0, ...overrides,
  };
}

/** The box-side fetch double: `spec.down` names hosts whose manifest read throws; `spec.manifests`
 *  (hostname -> manifest BODY) serves a scripted manifest instead of the id-only default. */
function probeFetch(spec = {}) {
  const down = new Set(spec.down || []);
  const manifests = spec.manifests || null;
  const impl = async (url) => {
    const { hostname, pathname } = new URL(url);
    await Promise.resolve();
    if (pathname === MANIFEST_PATH) {
      if (down.has(hostname)) throw new Error('ECONNREFUSED');
      if (manifests && manifests[hostname]) return { ok: true, status: 200, json: async () => manifests[hostname] };
      return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return impl;
}

test.afterEach(() => registry._resetMachineRegistryStateForTests());

/* ================================================================================================
 * The attempt is recorded, verdict or no verdict
 * ============================================================================================== */

test('a second failed attempt records the attempt stamp and the probe code', async () => {
  const fake = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const deps = { db: fake, now: () => T0 + 15_000 };

  // 1st miss inside the grace window: a blip writes NOTHING (the pre-existing contract).
  await registry.probeMachinesOnce({ fetchImpl: probeFetch({ down: ['box-1'] }) }, deps);
  assert.deepEqual(fake.writes(), [], 'a first miss inside the grace window is not recorded');

  // 2nd miss: the verdict moves AND the attempt rides with it.
  await registry.probeMachinesOnce({ fetchImpl: probeFetch({ down: ['box-1'] }) }, deps);
  const write = fake.writes()[0];
  assert.equal(write.patch.health, 'unknown');
  assert.equal(write.patch.attemptAt, T0 + 15_000, 'the hub clock the attempt ran on');
  assert.equal(write.patch.probeCode, 'machine_unreachable', "the probe's own outcome code");
  assert.equal(write.patch.lastSeenAt, T0, 'a miss never moves last_seen_at');
});

test('once past the grace window, an UNCHANGED verdict still records the attempt', async () => {
  const fake = createFakeDb([machineRow({ health: 'unknown', healthDetail: 'machine_unreachable', lastSeenAt: T0 })]);
  const down = probeFetch({ down: ['box-1'] });
  const at = (ms) => ({ db: fake, now: () => ms });

  // The first sweep walks the row to `unreachable` (60 s of observed silence).
  await registry.probeMachinesOnce({ fetchImpl: down }, at(T0 + 70_000));
  assert.equal(fake.writes().length, 1);
  assert.equal(fake.writes()[0].patch.health, 'unreachable');

  // The next TICK changes NO verdict — but it is still an attempt, and it is recorded.
  await registry.probeMachinesOnce({ fetchImpl: down }, at(T0 + 85_000));
  const second = fake.writes()[1];
  assert.ok(second, 'an unchanged verdict still records its attempt');
  assert.equal(second.patch.health, 'unreachable');
  assert.equal(second.patch.attemptAt, T0 + 85_000);
  assert.equal(second.patch.probeCode, 'machine_unreachable');
  assert.equal(second.patch.lastSeenAt, T0, 'and a miss still never moves last_seen_at');

  // A SECOND READ INSIDE THE SAME TICK learned nothing (the row already carries this exact attempt
  // stamp) and therefore writes nothing — the pre-existing "a probe that learned nothing invalidates
  // nothing" rule (tests-integration/machine-registry.test.js) survives the attempt stamp.
  await registry.probeMachinesOnce({ fetchImpl: down }, at(T0 + 85_000));
  assert.equal(fake.writes().length, 2, 'a same-clock re-probe is not a new attempt');
});

/* ================================================================================================
 * A never-seen row reaches a verdict
 * ============================================================================================== */

test('a row the hub has never seen answer reads unreachable on the 2nd failed attempt', async () => {
  const fake = createFakeDb([machineRow({ health: 'unknown', healthDetail: '', lastSeenAt: 0 })]);
  const deps = { db: fake, now: () => T0 };

  await registry.probeMachinesOnce({ fetchImpl: probeFetch({ down: ['box-1'] }) }, deps);
  assert.equal(fake.rows.get('box-1').health, 'unknown', 'one miss is not a verdict');
  assert.deepEqual(fake.writes(), [], 'and it is the blip case: nothing recorded');

  await registry.probeMachinesOnce({ fetchImpl: probeFetch({ down: ['box-1'] }) }, deps);
  const row = fake.rows.get('box-1');
  assert.equal(row.health, 'unreachable', 'two observed failures are a verdict, not silence we never measured');
  assert.equal(row.healthDetail, 'machine_unreachable', 'healthDetail is the probe code');
  assert.equal(row.lastAttemptAt, T0, 'and the attempt is stamped');
  assert.equal(row.lastProbeCode, 'machine_unreachable');
});

test('a row that HAS answered keeps the 60 s rule (2 misses is still unknown)', async () => {
  const fake = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 - 1_000 })]);
  const deps = { db: fake, now: () => T0 };
  await registry.probeMachinesOnce({ fetchImpl: probeFetch({ down: ['box-1'] }) }, deps);
  await registry.probeMachinesOnce({ fetchImpl: probeFetch({ down: ['box-1'] }) }, deps);
  assert.equal(fake.rows.get('box-1').health, 'unknown', 'Unknown != Dead for a row with a recorded success');
});

/* ================================================================================================
 * The columns really exist and really persist (the v74 ensure-only migration)
 * ============================================================================================== */

test('recordMachineProbe persists last_attempt_at/last_probe_code through the v74 ensure', async () => {
  await withClonedDb(async () => {
    db.upsertMachineRow({ instanceId: 'ctm-box-attempts-3456', displayName: 'Attempts', url: 'https://192.0.2.44:3456', urls: ['https://192.0.2.44:3456'] });
    db.recordMachineProbe('ctm-box-attempts-3456', {
      health: 'unreachable', healthDetail: 'machine_unreachable', lastSeenAt: 0, attemptAt: 1_700_000_123_000, probeCode: 'machine_unreachable',
    });
    const read = (sql, ...args) => db.getDomainDb('core').prepare(sql).get(...args);
    const row = read('SELECT last_attempt_at, last_probe_code FROM machines WHERE instance_id = ?', 'ctm-box-attempts-3456');
    assert.ok(row, 'the row exists');
    assert.equal(row.last_attempt_at, 1_700_000_123_000, 'the attempt stamp reached the column');
    assert.equal(row.last_probe_code, 'machine_unreachable');

    // Idempotent: the ensure is a no-op on the second call, and a SUCCESS clears the code.
    db.recordMachineProbe('ctm-box-attempts-3456', { health: 'reachable', healthDetail: '', lastSeenAt: 1_700_000_200_000, attemptAt: 1_700_000_200_000, probeCode: '' });
    const after = read('SELECT last_attempt_at, last_probe_code, last_seen_at FROM machines WHERE instance_id = ?', 'ctm-box-attempts-3456');
    assert.equal(after.last_attempt_at, 1_700_000_200_000);
    assert.equal(after.last_probe_code, '', 'a success carries no code');
    assert.equal(after.last_seen_at, 1_700_000_200_000);
  });
});

/* ================================================================================================
 * The READ path ensures the columns too, so a never-probed row is never lost
 * ==============================================================================================
 * The writer (`recordMachineProbe`) has always run the v74 ensure. The reader
 * (`db/parts/08-migrate-to-2.js#listMachineRows`, which /api/machines is built from) now selects the
 * two columns as well, so it must ensure them BEFORE the SELECT: SQLite has no "column may not exist"
 * soft failure here, and listMachineRows' own `catch { return [] }` would turn `no such column:
 * last_attempt_at` into "this hub has NO machines" — the exact vanishing act the change removes. The
 * `[]` in the assertion below is therefore the regression this test exists to catch. */

test('listMachineRows on a never-probed db reads the attempt columns as 0/\'\' — never an empty fall-back', async () => {
  await withClonedDb(async () => {
    // A row that has NEVER been probed: nothing has run the v74 ensure on this handle yet (only
    // recordMachineProbe does that), and the machines CREATE TABLE does not carry the two columns.
    db.upsertMachineRow({ instanceId: 'ctm-box-unprobed-3456', displayName: 'Unprobed', url: 'https://192.0.2.55:3456', urls: ['https://192.0.2.55:3456'] });

    const rows = db.listMachineRows();
    assert.equal(rows.length, 1, 'a never-probed row is still LISTED (not the [] fall-back)');
    assert.equal(rows[0].instanceId, 'ctm-box-unprobed-3456');
    assert.equal(rows[0].lastAttemptAt, 0, 'never probed reads 0, not a missing field');
    assert.equal(rows[0].lastProbeCode, '', 'never probed carries no probe code');
    assert.equal(rows[0].health, 'unknown', 'the rest of the row is untouched by the new columns');

    // The read itself is what added them (no probe has run on this handle).
    const columns = db.getDomainDb('core').prepare('PRAGMA table_info(machines)').all().map((column) => column.name);
    assert.ok(columns.includes('last_attempt_at'), 'the read path ensured machines.last_attempt_at');
    assert.ok(columns.includes('last_probe_code'), 'the read path ensured machines.last_probe_code');

    // And a probe that follows rides the same columns: the row reports its attempt through the reader.
    db.recordMachineProbe('ctm-box-unprobed-3456', { health: 'unreachable', healthDetail: 'machine_unreachable', lastSeenAt: 0, attemptAt: 1_700_000_321_000, probeCode: 'machine_unreachable' });
    const probed = db.listMachineRows().find((row) => row.instanceId === 'ctm-box-unprobed-3456');
    assert.equal(probed.lastAttemptAt, 1_700_000_321_000, 'the reader reports the attempt the writer stamped');
    assert.equal(probed.lastProbeCode, 'machine_unreachable');
  });
});

/* ================================================================================================
 * The manifest's own LAN pin
 * ==============================================================================================
 * The sweep already reads the machine's manifest and already proved the body is THIS machine's
 * (`_probeMachineManifest` returns only when `probe.instanceId === machine.instanceId`), so that same
 * read is the one place a coordinator's LAN pin can be learned — the gap
 * left open by first-contact pairing. Synthetic pins only: no real address.
 * ============================================================================================== */

const PIN_OBSERVED = { fingerprint: 'c'.repeat(64), urls: ['https://box-1.lan.invalid:3656'] };
const PIN_STORED = { fingerprint: 'd'.repeat(64), urls: ['https://box-1.stored.invalid:3656'] };
const manifestWith = (lanTls) => ({ manifests: { 'box-1': { manifest: { instanceId: 'box-1', lanTls } } } });

test('a probe whose manifest carries a valid pin persists it — url unchanged — once per 10 min', async () => {
  const fake = createFakeDb([machineRow()]);
  const fetchImpl = probeFetch(manifestWith(PIN_OBSERVED));

  await registry.probeMachinesOnce({ fetchImpl }, { db: fake, now: () => T0 });
  assert.equal(fake.upserts().length, 1, 'the observed pin rides one owner write');
  assert.deepEqual(fake.upserts()[0].row.lanTls, PIN_OBSERVED, 'the block the manifest published is what is written');
  assert.equal(fake.upserts()[0].row.url, 'http://box-1:3556', 'a pin-only write re-states the row url unchanged');
  assert.equal(fake.upserts()[0].row.instanceId, 'box-1');

  // Inside the window the SAME pin is not offered again — even though this spy stored nothing, so
  // only the 10-min rate limit can be what suppressed it.
  await registry.probeMachinesOnce({ fetchImpl }, { db: fake, now: () => T0 + 60_000 });
  assert.equal(fake.upserts().length, 1, 'a second identical probe inside 10 min writes nothing');

  // Past the window the offer is due again: the limit is a window, not a one-shot.
  await registry.probeMachinesOnce({ fetchImpl }, { db: fake, now: () => T0 + 601_000 });
  assert.equal(fake.upserts().length, 2, 'the 10 min window expires');
});

test('a pin the row already carries is not rewritten', async () => {
  const fake = createFakeDb([machineRow({ lanTls: PIN_OBSERVED })]);
  await registry.probeMachinesOnce({ fetchImpl: probeFetch(manifestWith(PIN_OBSERVED)) }, { db: fake, now: () => T0 });
  assert.equal(fake.upserts().length, 0, 'the stored pin IS the observed one — nothing to write');
});

test('another id, or an invalid pin, writes no lanTls and leaves the stored pin untouched', async () => {
  const cases = [
    ['a manifest for another machine', { manifest: { instanceId: 'box-2', lanTls: PIN_OBSERVED } }],
    ['a non-64-hex fingerprint', { manifest: { instanceId: 'box-1', lanTls: { fingerprint: 'not-a-pin', urls: PIN_OBSERVED.urls } } }],
    ['an http (plaintext) url', { manifest: { instanceId: 'box-1', lanTls: { fingerprint: PIN_OBSERVED.fingerprint, urls: ['http://box-1.lan.invalid:3656'] } } }],
    ['no urls at all', { manifest: { instanceId: 'box-1', lanTls: { fingerprint: PIN_OBSERVED.fingerprint, urls: [] } } }],
    ['no lanTls key', { manifest: { instanceId: 'box-1' } }],
  ];
  for (const [label, body] of cases) {
    registry._resetMachineRegistryStateForTests();
    const fake = createFakeDb([machineRow({ lanTls: PIN_STORED })]);
    await registry.probeMachinesOnce({ fetchImpl: probeFetch({ manifests: { 'box-1': body } }) }, { db: fake, now: () => T0 });
    assert.equal(fake.upserts().length, 0, `${label}: nothing is written`);
    assert.deepEqual(fake.rows.get('box-1').lanTls, PIN_STORED, `${label}: the stored pin is untouched`);
  }
});

/* ================================================================================================
 * A PIN-ONLY write re-states the PERSISTED url, never a live link's loopback egress
 * ==============================================================================================
 * Follow-up fix: the `machine` the sweep writes from is the OVERLAID view —
 * `_machineView` spreads `S.reach.viewFields(instanceId, row)`, which while a link is live REPLACES
 * `url`/`urls` with the link's loopback egress (`http://127.0.0.1:<port>`). That port is meaningless
 * once the link drops, so a pin-only write must re-state the RAW row's url instead. The link is
 * stubbed at the one seam `_machineView` reads (`lib/machine-registry/state.js#reach.viewFields`);
 * `transport: 'uplink'` keeps `isReachRow` false, so the manifest probe still runs normally.
 * ============================================================================================== */

test('a pin-only write re-states the PERSISTED url, never the live link\'s loopback egress', async () => {
  const state = require('../lib/machine-registry/state');
  assert.equal(typeof (state.reach && state.reach.viewFields), 'function', 'the registry state carries the reach overlay seam');
  const RAW_URL = 'https://100.64.0.1:3456';       // the persisted, non-loopback address of the machine
  const EGRESS_URL = 'http://127.0.0.1:45555';      // the live link's loopback egress — ephemeral
  const fake = createFakeDb([machineRow({ url: RAW_URL, urls: [RAW_URL] })]);
  const original = state.reach.viewFields;
  // The overlay: the view's url/urls are the egress, exactly as a live uplink link makes them.
  state.reach.viewFields = () => ({ url: EGRESS_URL, urls: [EGRESS_URL], transport: 'uplink' });
  try {
    // The manifest is read OVER the egress (the view's url is what `_dialUrls` dials), but the pin it
    // carries must be persisted with the RAW url — writing the egress would silently re-point the row.
    await registry.probeMachinesOnce(
      { fetchImpl: probeFetch({ manifests: { '127.0.0.1': { manifest: { instanceId: 'box-1', lanTls: PIN_OBSERVED } } } }) },
      { db: fake, now: () => T0 },
    );
  } finally {
    state.reach.viewFields = original;
  }
  assert.equal(fake.upserts().length, 1, 'the pin-only write happened');
  assert.equal(fake.upserts()[0].row.url, RAW_URL, 'the PIN-ONLY write re-states the PERSISTED url, not the egress');
  assert.deepEqual(fake.upserts()[0].row.lanTls, PIN_OBSERVED, 'and it carries the observed pin');
});

/* ================================================================================================
 * A PIN MISMATCH IS NAMED, NOT "unreachable".
 *
 * The defect this pins: `_probeManifest` mapped EVERY transport failure to `machine_unreachable`, so a
 * box whose LAN key had rotated was indistinguishable from a silent one, and the url loop let a later
 * `machine_unreachable` overwrite the one verdict that mattered. The transport refusal's own code and
 * the presented identity (SPKI hash + fingerprint it carries — see tests/peer-transport.test.js, which
 * pins the REAL values against a real TLS listener) must survive the layer.
 *
 * The dial is a `fetchImpl` double that throws the transport's own refusal: a unit-tier sweep cannot
 * bind a private LAN address (packages/shared/network/external-network-guard.js), so the pin path itself is
 * exercised by the transport test and this file pins the CLASSIFICATION and the passthrough.
 * ============================================================================================== */

const ROW_PIN = '1'.repeat(64);              // the pin the row holds (a LAN key that has since rotated)
const PRESENTED_SPKI = 'a1'.repeat(32);      // the DIFFERENT leaf the peer now presents (64-hex sha256)
const PRESENTED_FINGERPRINT = 'b2'.repeat(32);

/** A transport refusal shaped exactly as lib/peer-transport.js throws one, or a plain refusal. */
const pinMismatch = () => Object.assign(new Error('machine_tls_pin_mismatch'), {
  code: 'machine_tls_pin_mismatch', presentedSpki: PRESENTED_SPKI, presentedFingerprint: PRESENTED_FINGERPRINT,
});
const connectionRefused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

/** A fetch double whose manifest read THROWS the mapped error per host, and answers an id-only body otherwise. */
function throwingFetch(byHost = {}) {
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    await Promise.resolve();
    if (pathname === MANIFEST_PATH) {
      const make = byHost[hostname];
      if (typeof make === 'function') throw make();
      return { ok: true, status: 200, json: async () => ({ manifest: { instanceId: hostname } }) };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

test('a probe whose dial fails machine_tls_pin_mismatch is NAMED, with its presented identity', async () => {
  const row = machineRow({
    url: 'https://box-1.lan.invalid:3656',
    urls: ['https://box-1.lan.invalid:3656'],
    lanTls: { fingerprint: ROW_PIN, urls: ['https://box-1.lan.invalid:3656'] },
  });

  const verdict = await probeAgent._probeMachineManifest(row, { fetchImpl: throwingFetch({ 'box-1.lan.invalid': pinMismatch }) });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'machine_tls_pin_mismatch', 'the code is named, NOT machine_unreachable');
  assert.equal(verdict.presentedSpki, PRESENTED_SPKI, 'the presented SPKI hash rides out');
  assert.match(verdict.presentedSpki, /^[0-9a-f]{64}$/, '64-hex');
  assert.equal(verdict.presentedFingerprint, PRESENTED_FINGERPRINT, 'and the presented fingerprint');
});

test('sweep: the named code reaches lastProbeCode/healthDetail instead of machine_unreachable', async () => {
  const fake = createFakeDb([machineRow({ health: 'reachable', lastSeenAt: T0 })]);
  const deps = { db: fake, now: () => T0 + 70_000, healthTransitions: { append: () => {} } };

  await registry.probeMachinesOnce({ fetchImpl: throwingFetch({ 'box-1': pinMismatch }) }, deps);

  const row = fake.rows.get('box-1');
  assert.equal(row.lastProbeCode, 'machine_tls_pin_mismatch', 'the specific code is persisted, not machine_unreachable');
  assert.equal(row.healthDetail, 'machine_tls_pin_mismatch', 'and it is the standing detail');
});

test('a later machine_unreachable never overwrites an earlier pin mismatch for the same row', async () => {
  const row = machineRow({
    url: '',
    urls: ['https://box-a.lan.invalid:3656', 'https://box-b.lan.invalid:3656'],
  });
  const fetchImpl = throwingFetch({ 'box-a.lan.invalid': pinMismatch, 'box-b.lan.invalid': connectionRefused });

  const verdict = await probeAgent._probeMachineManifest(row, { fetchImpl });
  assert.equal(verdict.code, 'machine_tls_pin_mismatch', 'the pin mismatch is sticky over the later refusal');
  assert.equal(verdict.presentedSpki, PRESENTED_SPKI);
});

test('control: with no pin mismatch the loop still reports the last refusal (unchanged)', async () => {
  const row = machineRow({ url: '', urls: ['https://box-a.lan.invalid:3656', 'https://box-b.lan.invalid:3656'] });
  const verdict = await probeAgent._probeMachineManifest(row, {
    fetchImpl: throwingFetch({ 'box-a.lan.invalid': connectionRefused, 'box-b.lan.invalid': connectionRefused }),
  });
  assert.equal(verdict.code, 'machine_unreachable', 'two silent urls are still unreachable');
});

test('two consecutive mismatch sweeps write exactly ONE lan-key-changed ledger row', async () => {
  const fake = createFakeDb([machineRow({ health: 'reachable', healthDetail: '', lastSeenAt: T0 })]);
  const ledger = [];
  const deps = { db: fake, now: () => T0 + 70_000, healthTransitions: { append: (row) => ledger.push(row) } };
  const fetchImpl = throwingFetch({ 'box-1': pinMismatch });

  await registry.probeMachinesOnce({ fetchImpl }, deps);
  await registry.probeMachinesOnce({ fetchImpl }, { ...deps, now: () => T0 + 85_000 });

  const keyChanged = ledger.filter((row) => row.cause === 'lan-key-changed');
  assert.equal(keyChanged.length, 1, `exactly one lan-key-changed row across two mismatch sweeps (got ${JSON.stringify(ledger)})`);
  assert.equal(keyChanged[0].machineId, 'box-1');
  assert.equal(keyChanged[0].detail, 'machine_tls_pin_mismatch', 'the ledger row carries the named code');
});

test('an all-rows-silent sweep where one row is a pin mismatch does NOT set hubNetworkSuspect', async () => {
  const fake = createFakeDb([
    machineRow({ instanceId: 'box-1', health: 'unknown', healthDetail: '', lastSeenAt: 0 }),
    machineRow({ instanceId: 'box-2', health: 'unknown', healthDetail: '', lastSeenAt: 0 }),
  ]);
  const deps = { db: fake, now: () => T0, healthTransitions: { append: () => {} } };
  // box-1 rotates its LAN key; box-2 is merely silent (the two misses that reach a verdict).
  const fetchImpl = throwingFetch({ 'box-1': pinMismatch, 'box-2': connectionRefused });

  await registry.probeMachinesOnce({ fetchImpl }, deps);
  const second = await registry.probeMachinesOnce({ fetchImpl }, deps);
  assert.equal(second.hubNetworkSuspect, false, 'a mismatch row is not "silent" — this hub is not the suspect');

  // CONTROL: with every row genuinely silent the existing rule still fires.
  registry._resetMachineRegistryStateForTests();
  const allDown = createFakeDb([
    machineRow({ instanceId: 'box-1', health: 'unknown', healthDetail: '', lastSeenAt: 0 }),
    machineRow({ instanceId: 'box-2', health: 'unknown', healthDetail: '', lastSeenAt: 0 }),
  ]);
  const silent = { db: allDown, now: () => T0, healthTransitions: { append: () => {} } };
  const downFetch = throwingFetch({ 'box-1': connectionRefused, 'box-2': connectionRefused });
  await registry.probeMachinesOnce({ fetchImpl: downFetch }, silent);
  const downVerdict = await registry.probeMachinesOnce({ fetchImpl: downFetch }, silent);
  assert.equal(downVerdict.hubNetworkSuspect, true, 'every row silent still raises the hub-network suspicion');
});

/* ================================================================================================
 * The probe write-back fills `spki` AND the `peer` block, in ONE write, on the re-pin channel.
 *
 * The gap this closes: the manifest read already carried the box's own LAN pin
 * and already proved the body was THIS machine's, but the write persisted only `{fingerprint, urls}`
 * — never the `spki` beside it, never the `peer` block (`memberKey` + `relayOrigins`) — so an access
 * hub that learned a box only through this hub's row had nothing to pin a dial with.
 *
 * The re-pin channel is the write's own `{ peerSource: 'manifest' }` argument: it is the
 * ONLY channel allowed to move a stored member key, which is why the loop must mark it — and why a
 * manifest that merely AGREES with a key the row already holds is not a reason to write at all.
 * ============================================================================================== */

/** An Ed25519 SPKI DER in base64 — the only shape a member key may be (the store's own check). */
function ed25519MemberKey() {
  return crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
}

const MANIFEST_SPKI = 'a5'.repeat(32);                       // 64-hex SPKI hash of the box's LAN leaf
const OTHER_SPKI = 'b6'.repeat(32);
const MANIFEST_LAN_TLS = {                                   // The pin, spki included
  fingerprint: 'c7'.repeat(32), spki: MANIFEST_SPKI, urls: ['https://box-1.lan.invalid:3656'],
};
const MEMBER_KEY = ed25519MemberKey();
const OTHER_MEMBER_KEY = ed25519MemberKey();
const MANIFEST_PEER = { memberKey: MEMBER_KEY, relayOrigins: ['https://relay-a.invalid', 'https://relay-b.invalid'] };
/** A manifest for THIS row's id (`box-1`) — the only shape `probe.ok` lets reach the write. */
const manifestBody = (fields) => ({ manifests: { 'box-1': { manifest: { instanceId: 'box-1', ...fields } } } });

test('a manifest carrying spki + peer fills BOTH in ONE owner write, marked peerSource: manifest', async () => {
  const fake = createFakeDb([machineRow()]);
  const fetchImpl = probeFetch(manifestBody({ lanTls: MANIFEST_LAN_TLS, peer: MANIFEST_PEER }));

  await registry.probeMachinesOnce({ fetchImpl }, { db: fake, now: () => T0 });

  const writes = fake.upserts();
  assert.equal(writes.length, 1, 'the spki and the peer block ride the SAME owner write');
  assert.deepEqual(writes[0].row.lanTls, MANIFEST_LAN_TLS, 'the pin lands WITH its spki (never the legacy two-field block)');
  assert.deepEqual(writes[0].row.peer, MANIFEST_PEER, 'and the member key + relay origins land beside it');
  assert.deepEqual(writes[0].opts, { peerSource: 'manifest' }, 'the write is marked as the re-pin channel');
});

test('a second sweep inside the 10-min throttle writes nothing, and the window then reopens', async () => {
  const fake = createFakeDb([machineRow()]);
  const fetchImpl = probeFetch(manifestBody({ lanTls: MANIFEST_LAN_TLS, peer: MANIFEST_PEER }));

  await registry.probeMachinesOnce({ fetchImpl }, { db: fake, now: () => T0 });
  assert.equal(fake.upserts().length, 1);

  // Inside the window: the same identity facts are not re-offered (the spy stored nothing, so only
  // the rate limit can be what suppressed the second write).
  await registry.probeMachinesOnce({ fetchImpl }, { db: fake, now: () => T0 + 60_000 });
  assert.equal(fake.upserts().length, 1, 'a second sweep inside 10 min writes nothing');

  await registry.probeMachinesOnce({ fetchImpl }, { db: fake, now: () => T0 + 601_000 });
  assert.equal(fake.upserts().length, 2, 'past the window the offer is due again');
  assert.deepEqual(fake.upserts()[1].opts, { peerSource: 'manifest' });
});

test('a differing spki ALONE counts as differs (the same fingerprint is not "the same pin")', async () => {
  const stored = { fingerprint: MANIFEST_LAN_TLS.fingerprint, spki: OTHER_SPKI, urls: MANIFEST_LAN_TLS.urls };
  const fake = createFakeDb([machineRow({ lanTls: stored })]);

  await registry.probeMachinesOnce(
    { fetchImpl: probeFetch(manifestBody({ lanTls: MANIFEST_LAN_TLS })) },
    { db: fake, now: () => T0 },
  );

  assert.equal(fake.upserts().length, 1, 'a rotated spki is a difference even when fingerprint+urls match');
  assert.equal(fake.upserts()[0].row.lanTls.spki, MANIFEST_SPKI, 'and the observed spki is what is written');
});

test('a differing relayOrigins block (same memberKey) refreshes the origins', async () => {
  const fake = createFakeDb([machineRow({ peer: { memberKey: MEMBER_KEY, relayOrigins: ['https://old-relay.invalid'] } })]);

  await registry.probeMachinesOnce(
    { fetchImpl: probeFetch(manifestBody({ lanTls: MANIFEST_LAN_TLS, peer: MANIFEST_PEER })) },
    { db: fake, now: () => T0 },
  );

  assert.equal(fake.upserts().length, 1, 'the relay lane moved, so the block is rewritten');
  assert.deepEqual(fake.upserts()[0].row.peer, MANIFEST_PEER);
});

test('a manifest whose memberKey DIFFERS from the stored one never replaces it', async () => {
  const fake = createFakeDb([machineRow({ peer: { memberKey: OTHER_MEMBER_KEY, relayOrigins: ['https://kept.invalid'] } })]);

  await registry.probeMachinesOnce(
    { fetchImpl: probeFetch(manifestBody({ lanTls: MANIFEST_LAN_TLS, peer: MANIFEST_PEER })) },
    { db: fake, now: () => T0 },
  );

  // The pin (no key of its own) still lands — the row is not frozen. Only the KEY is refused: the
  // attested handshake is the channel that may move a stored key, never a manifest read.
  for (const write of fake.upserts()) {
    assert.equal(write.row.peer, undefined, 'no write may carry a peer block over a DIFFERENT stored key');
  }
  assert.equal(fake.rows.get('box-1').peer.memberKey, OTHER_MEMBER_KEY, 'the stored key is untouched');
});

test('a malformed memberKey (or a non-Ed25519 key) is never written', async () => {
  const cases = [
    ['not base64 at all', 'not-a-member-key'],
    ['a truncated DER', MEMBER_KEY.slice(0, 20)],
  ];
  for (const [label, memberKey] of cases) {
    registry._resetMachineRegistryStateForTests();
    const fake = createFakeDb([machineRow()]);
    await registry.probeMachinesOnce(
      { fetchImpl: probeFetch(manifestBody({ lanTls: MANIFEST_LAN_TLS, peer: { memberKey, relayOrigins: ['https://relay-a.invalid'] } })) },
      { db: fake, now: () => T0 },
    );
    for (const write of fake.upserts()) {
      assert.equal(write.row.peer, undefined, `${label}: a malformed key is dropped, never stored`);
    }
  }
});

test('a manifest publishing no peer block still writes the pin (the two are independent)', async () => {
  const fake = createFakeDb([machineRow()]);

  await registry.probeMachinesOnce(
    { fetchImpl: probeFetch(manifestBody({ lanTls: MANIFEST_LAN_TLS })) },
    { db: fake, now: () => T0 },
  );

  assert.equal(fake.upserts().length, 1);
  assert.deepEqual(fake.upserts()[0].row.lanTls, MANIFEST_LAN_TLS);
  assert.equal(fake.upserts()[0].row.peer, undefined, 'an absent peer block is omitted, never written as {}');
});

/* ================================================================================================
 * THE CARD'S
 * `visible` GATE. `_machineView().visible` used to be `enabled && (reachable || unhealthy)`, so a row
 * whose stored health is `unreachable` (or whose id changed) never rendered a card even while a
 * CONNECTED hub control link reached the box. The reader consults lib/live-member-reach.js, so the link, not
 * the stale probe verdict, decides visibility — while `pickerState` stays the row's OWN health.
 *
 * The hub map is stubbed through the require cache (the idiom tests/approval-*.test.js uses); no
 * socket opens.
 * ============================================================================================== */

test('a connected hub link makes an unreachable row visible; pickerState stays the probe verdict', () => {
  const boxPath = require.resolve('../lib/hub-bridge-box');
  const saved = require.cache[boxPath];
  const stubHub = (members) => {
    require.cache[boxPath] = { id: boxPath, filename: boxPath, loaded: true, exports: { liveHubMembers: () => members, call: () => {} } };
  };
  registry._resetMachineRegistryStateForTests();
  try {
    const row = machineRow({ instanceId: 'box-1', health: 'unreachable' });
    stubHub([]);
    const bare = probeAgent._machineView(row, { db: createFakeDb(), now: () => T0 });
    assert.equal(bare.visible, false, 'no link and an unreachable row is not a card');
    stubHub([{ instanceId: 'box-1', displayName: 'box' }]);
    const linked = probeAgent._machineView(row, { db: createFakeDb(), now: () => T0 });
    assert.equal(linked.visible, true, 'the connected link makes it a card whatever the row health');
    assert.equal(linked.pickerState, 'unreachable', 'pickerState still names the row\'s own probe verdict');
  } finally {
    if (saved) require.cache[boxPath] = saved;
    else delete require.cache[boxPath];
    registry._resetMachineRegistryStateForTests();
  }
});
