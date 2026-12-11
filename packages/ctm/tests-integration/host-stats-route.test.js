'use strict';

// The host-stats route, exercised through a REAL booted server.js (tests/helpers/server-fixture.js, the
// same harness tests-integration/api-projects-rows.test.js uses) so the assertions are about wire
// bytes the picker and the hub's ?machine= proxy actually read:
//
//   After 3 ticks, GET /api/host/stats?since=0 returns >= 3 samples, every row's cpuPct a
//          number in 0..100 (the baseline is taken at construction, so even the first row —
//          the one written seconds after boot — is a real delta rather than a dash)
//   the latest-only shape ({ ok, instanceId, latest } — no `samples` key)
//   the history shape ({ ok, instanceId, latest, samples }) and the since clamp
//   the proxy leg: ?machine=<unknown> is answered by lib/remote-machine-proxy.js, not by the handler
//
// CADENCE, measured (not assumed): the row is written from _sampleLifecycleResources (the
// Hook point), which the EXISTING 30 s maintenance tick
// (server.js `timer:maintenance` -> _runLifecycleSweep -> _sampleLifecycleResources) drives and the
// sampler's own due() gates against CTM_RESOURCE_SAMPLE_MS. A 1 s resource interval therefore does
// NOT mean a one-per-second row: the tick that calls it is the 30 s maintenance one, so three rows
// need ~90 s. In production the default 60 s interval makes the sampler due every other tick — one
// row per minute, ≤1440 rows/day, exactly what db.js's listHostSamples caps a read at. The wait
// below is bounded by the file's own hang guard (0.9 x the 300 s integration-tier budget) rather
// than a bare 60 s. No new timer is involved — the point is that this cadence is the
// pre-existing one.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const { startServer } = require('../tests/helpers/server-fixture');
const tempDb = require('../tests/helpers/temp-db');
const { createHostStats } = require('../lib/host-stats');

const HANG_GUARD_MS = hangGuardMsFor(__filename);
const ROUTE = '/api/host/stats';
const DAY_MS = 24 * 60 * 60 * 1000;
// The wire shape, exactly. The unit test pins the same list on the sampler side, so a field that
// stops being written fails in both places.
const SAMPLE_KEYS = [
  'at', 'cores', 'cpuByCategory', 'cpuPct', 'ctm', 'ctmRssBytes', 'diskFreeBytes', 'diskTotalBytes',
  'gpu', 'lastUsedAt', 'load1', 'load15', 'load5', 'memBasis', 'memPressure', 'memReclaimableBytes',
  'memTotalBytes', 'memUsedBytes', 'power', 'swapUsedBytes', 'tasks',
];
// Nothing is registered under this id, so the proxy leg must answer machine_unknown. That answer is
// only reachable THROUGH lib/remote-machine-proxy.js — bumping PROXIED_ROUTES out of sync with the
// handler would instead run the local handler and answer 200, which this asserts against.
const UNKNOWN_MACHINE = '11111111-2222-4333-8444-555555555555';

let tmpRoot = '';
let home = '';
let dataDir = '';
let server = null;

function api(pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${server.url}${pathname}`, { method: options.method || 'GET', agent: false,
      headers: options.body ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON body (a refusal page) */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    req.end(options.body ? JSON.stringify(options.body) : undefined);
  });
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctmhoststats'));
  home = path.join(tmpRoot, 'home');
  dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  server = await startServer({
    dataDir,
    readyTimeoutMs: HANG_GUARD_MS,
    env: {
      HOME: home,
      CTM_INSTANCE_TAG: 'ctm-hoststats',
      CTM_SYNC_PEER_TOKEN: 'fixture-history-peer-token',
      // The sampler's own interval env. See the CADENCE note above — the tick that matters
      // is the 30 s maintenance one, which this only has to be smaller than.
      CTM_RESOURCE_SAMPLE_MS: '1000',
      // Sync lanes off: this file is about the host-stats route, not cross-machine chatter.
      CTM_SYNC_SETTINGS_ENABLED: '0',
      CTM_SYNC_SESSIONS_ENABLED: '0',
    },
  });
});

after(async () => {
  if (server) {
    try { await server.stop(); } catch { /* expected: already stopped */ }
    server = null;
  }
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('?since=0 returns the tick history — a numeric cpuPct on EVERY row, first included', async () => {
  const collected = await waitFor(async () => {
    const res = await api(`${ROUTE}?since=0`);
    if (res.status !== 200 || !res.body || !Array.isArray(res.body.samples)) return false;
    return res.body.samples.length >= 3 ? res.body : false;
  }, { timeoutMs: HANG_GUARD_MS, intervalMs: 1000, label: 'three host samples' });

  assert.equal(collected.ok, true);
  assert.equal(typeof collected.instanceId, 'string', 'instanceId is a string');
  assert.ok(collected.instanceId.length > 0, 'this box has a minted identity to key its row by');

  const samples = collected.samples;
  assert.ok(samples.length >= 3, `at least three rows: ${samples.length}`);
  // Oldest first and strictly increasing — one row per tick, never a duplicate `at`.
  for (let i = 1; i < samples.length; i += 1) {
    assert.ok(samples[i].at > samples[i - 1].at, `row ${i} is newer than row ${i - 1}: ${samples[i - 1].at} -> ${samples[i].at}`);
  }
  // The delta contract: the baseline is read at construction, so samples[0] — the row written
  // seconds after boot — already has a previous sample to subtract and reports a real busy fraction;
  // the restart-time dash is gone. A row is null only when the read itself failed, which a working
  // host never does here. (`samples[0]` is that row: the DB is a fresh temp dir, so the oldest
  // retained row is the first this process recorded.)
  for (const sample of samples) {
    assert.equal(typeof sample.cpuPct, 'number', `cpuPct is a number on every row, first included: ${JSON.stringify(sample)}`);
    assert.ok(sample.cpuPct >= 0 && sample.cpuPct <= 100, `cpuPct is 0..100: ${sample.cpuPct}`);
  }
  for (const sample of samples) {
    assert.deepEqual(Object.keys(sample).sort(), SAMPLE_KEYS, `sample shape: ${JSON.stringify(sample)}`);
  }
  // `latest` rides the history shape too. Its contract is "the in-memory, last
  // recorded sample", NOT "the last row of this window": the handler reads the
  // window first and `latest` last (so `latest` is never BEHIND the window — the ordering bug that
  // made this assertion fail on a saturated host), which means a tick whose row commits after the
  // window read snapshotted is legitimately one row ahead of `samples`. Asserting object identity
  // would therefore be asserting "no tick fired mid-read", i.e. a property of the host, not of the
  // code. The invariant is direction plus, at an equal `at`, the very same sample.
  const newest = samples[samples.length - 1];
  assert.ok(collected.latest.at >= newest.at, `latest is never older than the newest row: ${collected.latest.at} < ${newest.at}`);
  if (collected.latest.at === newest.at) {
    assert.deepEqual(collected.latest, newest, 'at the same tick, latest and the newest row are the same sample');
  }
  assert.equal(collected.latest.tasks.workers, 0, 'a fresh instance has no delegated workers');
});

test('the latest-only shape is { ok, instanceId, latest } with no samples key', async () => {
  const res = await api(`${ROUTE}?latest=1`);
  assert.equal(res.status, 200, `GET ${ROUTE}?latest=1: ${res.status} ${res.text.slice(0, 200)}`);
  assert.deepEqual(Object.keys(res.body).sort(), ['instanceId', 'latest', 'ok']);
  assert.equal(res.body.ok, true);
  assert.ok(res.body.latest, 'a tick has already landed (the wire-shape test ran first)');
  assert.deepEqual(Object.keys(res.body.latest).sort(), SAMPLE_KEYS);
  // No query at all is the same shape: latest=1 is the documented spelling, not a mode switch.
  const bare = await api(ROUTE);
  assert.equal(bare.status, 200);
  assert.deepEqual(Object.keys(bare.body).sort(), ['instanceId', 'latest', 'ok']);
  assert.ok(bare.body.latest.at >= res.body.latest.at, 'the bare read is not older than the latest=1 read');
});

test('?since=<ms> selects the window, and every row is inside the 24 h retention floor', async () => {
  const all = await api(`${ROUTE}?since=0`);
  assert.equal(all.status, 200);
  const newest = all.body.latest.at;
  const floor = Date.now() - DAY_MS;
  for (const sample of all.body.samples) {
    assert.ok(sample.at >= floor, `no row predates the 24 h floor: ${sample.at} vs ${floor}`);
  }

  const recent = await api(`${ROUTE}?since=${newest}`);
  assert.equal(recent.status, 200);
  assert.ok(recent.body.samples.length >= 1, 'the newest row is inside a window that starts at it');
  for (const sample of recent.body.samples) {
    assert.ok(sample.at >= newest, `since=${newest} drops older rows: ${sample.at}`);
  }
  assert.ok(recent.body.samples.length <= all.body.samples.length, 'a narrower window never returns more rows');

  // The clamp, positively: a `since` far before the epoch is raised to now-24h, so it is byte-equal
  // to since=0 rather than an unbounded scan (and a `since` in the future is pulled back down to now,
  // so it selects nothing rather than everything — `Math.min(..., now)` in lib/api/host-stats.js).
  const clampedLow = await api(`${ROUTE}?since=-100000000000000000`);
  assert.equal(clampedLow.status, 200);
  assert.deepEqual(clampedLow.body.samples.map(s => s.at), all.body.samples.map(s => s.at), 'since=-1e17 behaves exactly like since=0');
  const future = await api(`${ROUTE}?since=${Date.now() + DAY_MS}`);
  assert.equal(future.status, 200);
  assert.ok(future.body.samples.length <= 1, `a future since selects at most the row written in this very millisecond: ${future.body.samples.length}`);
});

test('?machine=<unknown> is answered by the proxy leg (the route is in PROXIED_ROUTES)', async () => {
  const res = await api(`${ROUTE}?machine=${UNKNOWN_MACHINE}&latest=1`);
  assert.equal(res.status, 404, `an unknown machine is refused by the hub, not answered locally: ${res.status} ${res.text.slice(0, 200)}`);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'machine_unknown');
  assert.equal(res.body.machine, UNKNOWN_MACHINE);
});

// The model picker's
// four calls for a session a BOX owns (GET options, POST switch, GET/DELETE .../lead-model/request)
// cross to the box that owns the session — the hub holds no session for the id, so its own handlers
// can only answer 404 session_not_found. They therefore belong on the ONE inventory of routes
// that cross the peer leg, alongside the row this file pins behaviourally for /api/host/stats above.
test('the four lead-model mirror calls are on the box-routed route inventory', () => {
  const { PROXIED_ROUTES } = require('../lib/remote-machine-proxy');
  for (const route of [
    'GET /api/sessions/:id/lead-model/options',
    'POST /api/sessions/:id/lead-model',
    'GET /api/sessions/:id/lead-model/request',
    'DELETE /api/sessions/:id/lead-model/request',
  ]) {
    assert.ok(PROXIED_ROUTES.includes(route),
      `${route} must be on the box-routed inventory: ${JSON.stringify(PROXIED_ROUTES)}`);
  }
});

// Lives here, not in tests/host-stats.test.js, on purpose: the 24 h purge is a SQL DELETE
// inside db.js's recordHostSample, so a fake would only pin the fake, and requiring db.js from a
// tests/ file reclassifies that file as integration (tools/classify-test-tier.js HEAVY_REQUIRE_RE —
// the rule tests/domain-tagging-gate.test.js documents). Everything else about the sampler stays in
// the unit file. The clock is injected, so nothing here sleeps.
test('a sample at t and another at t+24h+1 leave exactly one row (injected now)', async () => {
  const T = 1_700_000_000_000;
  // withClonedDb hands back the OPENED handle; the DB-owner ops live on the module (the same pattern
  // tests/decide-approval.test.js uses), so read it from the require cache the helper primed.
  const db = require('../db');
  await tempDb.withClonedDb(async () => {
    let clock = T;
    // platform 'darwin' keeps every reader off the real host: no /proc/meminfo, no nvidia-smi
    // spawn, and statfs is stubbed — only the DB (the thing under test) is real.
    const hostStats = createHostStats({
      db,
      platform: 'darwin',
      now: () => clock,
      cpus: () => [{ times: { user: 1, nice: 0, sys: 1, idle: 8, irq: 0 } }],
      loadavg: () => [0, 0, 0],
      statfs: async () => ({ bsize: 4096, blocks: 1, bavail: 1 }),
    });

    await hostStats.record({});
    assert.equal(db.listHostSamples({ sinceMs: 0, limit: 10 }).length, 1, 'the first tick is stored');

    clock = T + DAY_MS + 1;
    await hostStats.record({});

    const rows = db.listHostSamples({ sinceMs: 0, limit: 10 });
    assert.deepEqual(rows.map(r => r.at), [T + DAY_MS + 1], 'the row older than 24 h was purged in the same transaction');
    assert.equal(db.listHostSamples({ sinceMs: T + DAY_MS, limit: 10 }).length, 1, 'and a since-bounded read finds it');
    assert.equal(db.listHostSamples({ sinceMs: T + DAY_MS + 2, limit: 10 }).length, 0);

    // The 1440-row read cap is only a cap if a day of samples fits under it: the row cadence is the
    // sampler's own 60 s due() gate (server.js hooks record() inside _sampleLifecycleResources), so
    // 24 h is 1440 rows. This is asserted as arithmetic, not by running a day of ticks.
    assert.equal((DAY_MS / 60000), 1440, 'one row per minute is exactly the read ceiling');
  });
});

test('peer history persists across reopen, isolates machines and bounds retained observations', () => {
  const Database = require('better-sqlite3');
  const { createPeerHostHistoryStore } = require('../lib/storage/peer-host-history-store');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-history-durable-'));
  const filename = path.join(root, 'history.db');
  const clock = 1_800_000_000_000;
  let handle = new Database(filename);
  let store = createPeerHostHistoryStore({ getTelemetryDb: () => handle });
  try {
    assert.deepEqual(store.readPeerHostHistory({ machineId: 'peer-a', untilMs: clock }), { samples: [], checkedAt: 0 });
    assert.equal(handle.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='peer_host_samples'").get().n, 0,
      'a read never performs DDL');
    const samples = Array.from({ length: 1450 }, (_, i) => ({ at: clock - 2000 + i, cpuPct: i % 100 }));
    store.recordPeerHostSamples({ machineId: 'peer-a', samples, checkedAt: clock, now: clock });
    store.recordPeerHostSamples({ machineId: 'peer-b', samples: [{ at: clock - 1, cpuPct: 7 }], checkedAt: clock, now: clock });
    const kept = store.readPeerHostHistory({ machineId: 'peer-a', untilMs: clock });
    assert.equal(kept.samples.length, 1440);
    assert.equal(store.readPeerHostHistory({ machineId: 'peer-a', untilMs: clock, limit: 3000 }).samples.length, 1440);
    for (const machineId of [' padded ', 'x'.repeat(161), null]) {
      assert.throws(() => store.readPeerHostHistory({ machineId, untilMs: clock }), /machineId/);
    }
    assert.deepEqual(kept.samples, samples.slice(-1440));
    assert.equal(kept.checkedAt, clock);
    assert.equal(store.readPeerHostHistory({ machineId: 'peer-b', untilMs: clock }).samples[0].cpuPct, 7);
    handle.close();
    handle = new Database(filename);
    store = createPeerHostHistoryStore({ getTelemetryDb: () => handle });
    assert.deepEqual(store.readPeerHostHistory({ machineId: 'peer-a', untilMs: clock }), kept,
      'new process/store state reads the durable rows');
    store.recordPeerHostSamples({ machineId: 'peer-a', samples: [samples[samples.length - 1]], checkedAt: clock - 1, now: clock });
    assert.deepEqual(store.readPeerHostHistory({ machineId: 'peer-a', untilMs: clock }), kept, 'overlap is idempotent and checkedAt cannot regress');
    const future = { at: clock + 1, cpuPct: 99 };
    store.recordPeerHostSamples({ machineId: 'peer-a', samples: [{ at: clock - DAY_MS - 1 }, future, { at: null }], checkedAt: clock, now: clock });
    assert.deepEqual(store.readPeerHostHistory({ machineId: 'peer-a', untilMs: clock }), kept);
    assert.equal(store.readPeerHostHistory({ machineId: 'peer-a', untilMs: clock + DAY_MS + 1 }).samples.length, 0,
      'offline reads expire observations against now, even before a purge write');
    store.recordPeerHostSamples({ machineId: 'peer-b', samples: [], checkedAt: clock + DAY_MS + 1, now: clock + DAY_MS + 1 });
    assert.equal(handle.prepare('SELECT count(*) AS n FROM peer_host_samples').get().n, 0, 'the next transaction purges expired rows globally');
    assert.equal(handle.prepare('SELECT count(*) AS n FROM peer_host_history WHERE machine_id = ?').get('peer-a').n, 0, 'expired metadata without retained samples is purged');
    for (const message of ['no such column: sample_json', 'no such table: unrelated_table']) {
      const fault = Object.assign(new Error(message), { code: 'SQLITE_ERROR' });
      const broken = createPeerHostHistoryStore({ getTelemetryDb: () => ({ prepare() { throw fault; } }) });
      assert.throws(() => broken.readPeerHostHistory({ machineId: 'peer-a', untilMs: clock }), error => error === fault);
    }
  } finally {
    handle.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('peer history owner operations use the telemetry domain through the production db bindings', async () => {
  const db = require('../db');
  const clock = 1_800_000_000_000;
  await tempDb.withClonedDb(async () => {
    await db.recordPeerHostSamples({ machineId: 'owner-peer', samples: [{ at: clock, cpuPct: 42 }], checkedAt: clock, now: clock });
    const result = await db.readPeerHostHistory({ machineId: 'owner-peer', untilMs: clock });
    assert.deepEqual(result.samples, [{ at: clock, cpuPct: 42 }]);
    const table = db.getDomainDb('telemetry').prepare("SELECT name FROM sqlite_master WHERE name='peer_host_samples'").get();
    assert.equal(table.name, 'peer_host_samples');
  });
});

test('the real host-stats route retains verified member history when the member stops answering', async () => {
  const instanceId = 'fixture-history-member';
  const stamp = Date.now() - 60000;
  const samples = [{ at: stamp, cpuPct: 20, memUsedBytes: 2, memTotalBytes: 4 },
    { at: stamp + 1000, cpuPct: 80, memUsedBytes: 3, memTotalBytes: 4 }];
  let reads = 0;
  const peer = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://peer').pathname;
    res.setHeader('Content-Type', 'application/json');
    if (pathname === '/api/sync/manifest') return res.end(JSON.stringify({ instanceId }));
    if (pathname === '/api/host/stats') {
      reads++;
      assert.equal(req.headers.authorization, 'Bearer fixture-history-peer-token');
      return res.end(JSON.stringify({ ok: true, instanceId, latest: samples[1], samples }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(resolve => peer.listen(0, '127.0.0.1', resolve));
  const peerUrl = 'http://127.0.0.1:' + peer.address().port;
  try {
    const registered = await api('/api/machines', { method: 'POST', body: { url: peerUrl, displayName: 'History fixture' } });
    assert.equal(registered.status, 200, registered.text);
    const first = await api(ROUTE + '?machine=' + instanceId + '&since=0');
    assert.equal(first.status, 200, first.text);
    assert.deepEqual(first.body.samples, samples);
    assert.equal(first.body.instanceId, instanceId);
    assert.ok(reads > 0);
    const before = reads;
    await new Promise((resolve, reject) => peer.close(error => error ? reject(error) : resolve()));
    const retained = await api(ROUTE + '?machine=' + instanceId + '&since=0');
    assert.equal(retained.status, 200, retained.text);
    assert.deepEqual(retained.body.samples, samples);
    assert.equal(reads, before, 'a recently verified copy is served without another member request');
  } finally {
    if (peer.listening) await new Promise(resolve => peer.close(resolve));
  }
});
