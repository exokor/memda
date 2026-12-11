'use strict';

// The bounded replication-outcome recorder and the status read that publishes it.
//
// process.env is never touched (there is no env flag here at all); the logger and the clock are
// INJECTED. H-4/H-7: nothing is written to disk — the recorder is pure module state. The status case
// drives the REAL registered route through the REAL api-router with injected deps, exactly the way
// tests-integration/machine-pool-pairing.test.js drives its own status read (same fake req/res).

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const recorder = require('../lib/replication-outcomes');
const populationApi = require('../lib/api/population');
const { dispatchApi } = require('../lib/api-router');

const T0 = 1_760_000_000_000;

/** An injected logger + a controllable clock, so every assertion below is exact and deterministic. */
function harness() {
  const lines = [];
  const clock = { value: T0 };
  recorder.configure({ log: (line) => lines.push(line), now: () => clock.value });
  return { lines, clock };
}

test.before(() => { populationApi.register(); });
test.after(() => { populationApi._resetForTests(); recorder._resetForTests(); });

test('the ring is bounded per {path, peer, domain} and the counters count every outcome', () => {
  recorder._resetForTests();
  const { lines, clock } = harness();

  for (let i = 0; i < 30; i += 1) {
    clock.value = T0 + i;
    recorder.record({
      path: 'native-feed', peer: 'box-b', domain: 'brain',
      ok: i % 2 === 0,
      code: i % 2 === 0 ? '' : 'population_not_admitted',
      pages: 1, applied: i,
    });
  }

  const snap = recorder.snapshot();
  assert.equal(snap.groups.length, 1, 'one {path, peer, domain} group');
  const group = snap.groups[0];
  assert.deepEqual(
    { path: group.path, peer: group.peer, domain: group.domain },
    { path: 'native-feed', peer: 'box-b', domain: 'brain' },
  );
  assert.equal(group.count, 30, 'every outcome is counted');
  assert.equal(group.ok, 15);
  assert.equal(group.failed, 15);
  assert.equal(group.ring.length, recorder.RING_SIZE, 'the ring holds at most RING_SIZE outcomes');
  assert.equal(group.ring[0].at, T0 + 10, 'the oldest 10 outcomes were dropped, not the newest');
  assert.equal(group.ring[group.ring.length - 1].at, T0 + 29);
  assert.equal(group.lastCode, 'population_not_admitted');
  assert.equal(group.firstAt, T0);
  assert.equal(group.lastAt, T0 + 29);
  // The state flips on every record, so every record is one logged line — and never more.
  assert.equal(group.logCount, 30);
  assert.equal(lines.length, 30);

  assert.deepEqual(snap.totals, { count: 30, ok: 15, failed: 15, groups: 1, stalled: 0 });
  // The snapshot's new fields — the closed state vocabulary, the alarm list, and the
  // per-direction facts. Nothing here is stalled: the group's last success was one record ago.
  assert.deepEqual(snap.states, ['ok', 'failing', 'stalled', 'idle']);
  assert.deepEqual(snap.stalled, [], 'no direction has been failing for a day');
  assert.equal(group.state, 'failing', 'the last attempt failed, inside the stall window');
  assert.equal(group.lastOkAt, new Date(T0 + 28).toISOString(), 'the last success is dated');
  assert.equal(group.lastAttemptAt, new Date(T0 + 29).toISOString(), 'the last attempt is dated');
  assert.equal(group.consecutiveFailures, 1, 'only the final record is a run of failures');
  assert.equal(group.lastCause, null, 'the caller named no cause');
  assert.equal(snap.ok, true);
  assert.equal(snap.ringSize, recorder.RING_SIZE);
  assert.equal(snap.at, T0 + 29, 'the snapshot stamps the injected clock');
});

test('repeated identical skips are counted once per call but deduped in the ring', () => {
  recorder._resetForTests();
  const { lines, clock } = harness();

  for (let i = 0; i < 5; i += 1) {
    clock.value = T0 + i * 15_000;
    assert.deepEqual(
      recorder.record({ path: 'legacy-skip', peer: '', domain: '', ok: true, code: 'population_configured' }),
      { ok: true, state: 'ok' },
    );
  }

  const group = recorder.snapshot().groups[0];
  assert.equal(group.count, 5, 'one per tick, counted');
  assert.equal(group.ok, 5);
  assert.equal(group.failed, 0);
  assert.equal(group.ring.length, 1, 'a repeated identical outcome never fills the ring');
  assert.equal(group.logCount, 1, 'and it is logged once, at the first observation — never per tick');
  assert.equal(lines.length, 1);
  assert.equal(lines[0], '[replication] - - legacy-skip: (start) -> ok');
});

test('exactly one log line per STATE CHANGE per {path, peer, domain}', () => {
  recorder._resetForTests();
  const { lines, clock } = harness();

  recorder.record({ path: 'native-feed', peer: 'box-b', domain: 'brain', ok: true });
  recorder.record({ path: 'native-feed', peer: 'box-b', domain: 'brain', ok: true });
  recorder.record({ path: 'native-feed', peer: 'box-b', domain: 'brain', ok: true });
  assert.deepEqual(lines, ['[replication] box-b brain native-feed: (start) -> ok'], 'a repeat logs nothing');

  clock.value = T0 + 1;
  recorder.record({ path: 'native-feed', peer: 'box-b', domain: 'brain', ok: false, code: 'population_not_admitted' });
  recorder.record({ path: 'native-feed', peer: 'box-b', domain: 'brain', ok: false, code: 'population_not_admitted' });
  assert.deepEqual(lines[1], '[replication] box-b brain native-feed: ok -> population_not_admitted', 'the stall leaves one dated line');

  clock.value = T0 + 2;
  recorder.record({ path: 'native-feed', peer: 'box-b', domain: 'brain', ok: true });
  assert.equal(lines.length, 3);
  assert.equal(lines[2], '[replication] box-b brain native-feed: population_not_admitted -> ok');

  // A DIFFERENT group (domain here) has its own state machine: it logs on its own first observation.
  recorder.record({ path: 'native-feed', peer: 'box-b', domain: 'conversation', ok: true });
  assert.equal(lines.length, 4);
  assert.equal(lines[3], '[replication] box-b conversation native-feed: (start) -> ok');
});

test('snapshot() is a bounded COPY, its shape is stable, and no call ever throws', () => {
  recorder._resetForTests();
  harness();
  assert.deepEqual(recorder.snapshot(), {
    ok: true,
    at: T0,
    ringSize: recorder.RING_SIZE,
    maxGroups: recorder.MAX_GROUPS,
    // The closed state vocabulary, the alarm list, and `totals.stalled` — all empty on a
    // recorder that has recorded nothing.
    states: ['ok', 'failing', 'stalled', 'idle'],
    totals: { count: 0, ok: 0, failed: 0, groups: 0, stalled: 0 },
    groups: [],
    stalled: [],
  });

  recorder.record({ path: 'native-upload', peer: 'hub-a', domain: 'brain', ok: false, code: 'population_setup_required', pages: 3, applied: 7 });
  const first = recorder.snapshot();
  const group = first.groups[0];
  assert.deepEqual(
    Object.keys(group).sort(),
    ['count', 'domain', 'failed', 'firstAt', 'lastAt', 'lastCode', 'logCount', 'ok', 'path', 'peer', 'ring',
      // The per-direction facts added beside the counters above.
      'consecutiveFailures', 'lastAttemptAt', 'lastCause', 'lastOkAt', 'state'].sort(),
  );
  assert.equal(group.state, 'failing');
  assert.equal(group.consecutiveFailures, 1);
  assert.equal(group.lastOkAt, null, 'this direction has never succeeded');
  assert.equal(group.lastAttemptAt, new Date(T0).toISOString());
  assert.equal(group.lastCause, null);
  assert.deepEqual(group.ring[0], { ok: false, code: 'population_setup_required', pages: 3, applied: 7, at: T0 });

  // A reader can mutate everything it received and change nothing the recorder holds.
  group.ring.push({ ok: true, code: 'junk', pages: 0, applied: 0, at: 0 });
  group.ring[0].code = 'junk';
  group.count = -1;
  first.totals.count = -1;
  const second = recorder.snapshot();
  assert.equal(second.groups[0].ring.length, 1);
  assert.equal(second.groups[0].ring[0].code, 'population_setup_required');
  assert.equal(second.groups[0].count, 1);
  assert.equal(second.totals.count, 1);

  // Hostile / empty input is normalized, never thrown on.
  assert.equal(recorder.record().ok, true);
  assert.equal(recorder.record({ path: null, peer: { a: 1 }, domain: 42, ok: 'yes', code: null, pages: -5, applied: Number.NaN }).ok, true);
  assert.equal(recorder.record({ path: 'x'.repeat(500), peer: 'y'.repeat(500), domain: 'z'.repeat(500), code: 'c'.repeat(500) }).ok, true);
  assert.equal(recorder.snapshot().groups.every((g) => g.path.length <= 40 && g.peer.length <= 120 && g.domain.length <= 40), true);
  // An unknown path is not invented and an unknown group is not shared with a known one.
  assert.equal(recorder.snapshot().groups.some((g) => g.path === 'x'.repeat(40)), true);
});

test('the group set itself is bounded — a long-lived process cannot leak a Map of peers', () => {
  recorder._resetForTests();
  harness();
  for (let i = 0; i < recorder.MAX_GROUPS + 20; i += 1) {
    recorder.record({ path: 'legacy-round', peer: `peer-${i}`, domain: 'brain', ok: true, code: 'synced' });
  }
  const snap = recorder.snapshot();
  assert.equal(snap.groups.length, recorder.MAX_GROUPS);
  assert.equal(snap.totals.groups, recorder.MAX_GROUPS);
  assert.equal(snap.groups.some((g) => g.peer === 'peer-0'), false, 'the OLDEST group is evicted first');
  assert.equal(snap.groups[snap.groups.length - 1].peer, `peer-${recorder.MAX_GROUPS + 19}`);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// The status read publishes the snapshot (and the legacy round's own last verdict) beside the
// existing `runtime` and `traffic` fields — through the REAL api-router, with injected deps.
// ─────────────────────────────────────────────────────────────────────────────────────────────────

const RUNTIME_SNAPSHOT = { self: 'box-self', configured: true, mode: 'primary', admittedCount: 0 };

async function popCall(method, pathname) {
  const req = Readable.from([Buffer.from('')]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  req.ctmAuth = { authenticated: true, isLoopback: true, scopes: new Set(['read']), source: 'local' };
  const res = {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; return this; },
    end(value) { this.body = value ? JSON.parse(value) : null; return this; },
  };
  const handled = await dispatchApi(req, res, new URL(`http://localhost${pathname}`), {});
  return { handled, res };
}

test('GET /api/population/status carries `replication` beside `runtime` and `traffic`', async () => {
  recorder._resetForTests();
  harness();
  recorder.record({ path: 'legacy-skip', peer: '', domain: '', ok: true, code: 'population_configured' });
  recorder.record({ path: 'native-feed', peer: 'box-b', domain: 'brain', ok: false, code: 'population_not_admitted', pages: 0, applied: 0 });

  const legacyRound = { lastRoundAt: '2026-11-13T00:00:00.000Z', members: [] };
  populationApi._resetForTests();
  populationApi.configure({
    runtime: { snapshot: () => JSON.parse(JSON.stringify(RUNTIME_SNAPSHOT)) },
    traffic: () => ({ scope: 'this-process', coverage: 'partial', peers: [], transportBytes: null }),
    legacyRound: () => legacyRound,
  });

  const read = await popCall('GET', '/api/population/status');
  assert.equal(read.handled, true, 'the production module owns the route');
  assert.equal(read.res.status, 200, JSON.stringify(read.res.body));
  // The existing fields are byte-compatible.
  assert.equal(read.res.body.ok, true);
  assert.deepEqual(read.res.body.runtime, { ...RUNTIME_SNAPSHOT, admittedCount: 0 });
  assert.deepEqual(read.res.body.traffic, { scope: 'this-process', coverage: 'partial', peers: [], transportBytes: null });

  // ... and the new block names WHY replication is (not) moving, plus the legacy round's verdict.
  const replication = read.res.body.replication;
  assert.equal(replication.ok, true);
  assert.equal(replication.ringSize, recorder.RING_SIZE);
  assert.deepEqual(replication.legacyRound, legacyRound);
  // The state vocabulary and the alarm list ride the route unchanged — both groups were
  // observed for the first time at T0, so neither has been failing for a day.
  assert.deepEqual(replication.states, ['ok', 'failing', 'stalled', 'idle']);
  assert.deepEqual(replication.stalled, []);
  const byPath = new Map(replication.groups.map((g) => [g.path, g]));
  assert.equal(byPath.get('legacy-skip').lastCode, 'population_configured');
  assert.equal(byPath.get('native-feed').lastCode, 'population_not_admitted');
  assert.equal(byPath.get('native-feed').failed, 1);
  assert.deepEqual(replication.totals, { count: 2, ok: 1, failed: 1, groups: 2, stalled: 0 });

  // The default `legacyRound` reader is memory-sync's own status: reachable, and never a throw.
  populationApi._resetForTests();
  populationApi.configure({ runtime: { snapshot: () => ({ configured: false }) } });
  const bare = await popCall('GET', '/api/population/status');
  assert.equal(bare.res.status, 200);
  assert.equal(typeof bare.res.body.replication.legacyRound, 'object');
  assert.equal(bare.res.body.replication.legacyRound.lastRoundAt, null, 'a process that ran no round says so');
  populationApi._resetForTests();
});
