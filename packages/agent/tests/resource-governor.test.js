'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ResourceGovernor } = require('../lib/resource-governor');

function governorAt(level, options = {}) {
  let now = options.now ?? 1_000_000;
  const governor = new ResourceGovernor({
    now: () => now,
    softRssBytes: options.softRssBytes ?? 1_000,
    hardRssBytes: options.hardRssBytes ?? 2_000,
    admitFloorMs: options.admitFloorMs ?? 60_000,
    pressureProvider: options.pressureProvider || (() => ({ rssBytes: options.rssBytes ?? 100 })),
    hostPressureProvider: () => ({ level, sampledAt: now }),
    logger: { warn() {} },
  });
  return {
    governor,
    advance(ms) { now += ms; },
  };
}

test('resource governor allows only one DB-heavy lease', () => {
  const { governor } = governorAt('ok');
  const first = governor.acquire({ criticality: 'background', heavy: true, dbHeavy: true, name: 'reflect' });
  assert.equal(first.ok, true);
  assert.throws(
    () => governor.acquire({ criticality: 'background', heavy: true, dbHeavy: true, name: 'ingest' }),
    (error) => error.code === 'MEMDA_RESOURCE_DEFERRED' && error.reason === 'db-heavy-capacity',
  );
  first.release();
  const second = governor.acquire({ criticality: 'background', heavy: true, dbHeavy: true, name: 'ingest' });
  assert.equal(second.ok, true);
  second.release();
});

test('resource governor admission matrix is explicit and monotonic by criticality', () => {
  const expected = {
    ok:       { control: true, interactive: true, background: true, bulk: true },
    soft:     { control: true, interactive: true, background: true, bulk: false },
    hard:     { control: true, interactive: true, background: true, bulk: false },
    critical: { control: true, interactive: false, background: false, bulk: false },
  };
  const order = ['bulk', 'background', 'interactive', 'control'];

  for (const [level, row] of Object.entries(expected)) {
    const admitted = [];
    for (const [criticality, shouldAdmit] of Object.entries(row)) {
      const { governor } = governorAt(level);
      let lease = null;
      try {
        lease = governor.acquire({ criticality, heavy: false, name: `${level}-${criticality}` });
      } catch (error) {
        assert.equal(error.code, 'MEMDA_RESOURCE_DEFERRED', `${level}/${criticality}`);
      }
      assert.equal(Boolean(lease), shouldAdmit, `${level}/${criticality}`);
      if (lease) lease.release();
      admitted.push(shouldAdmit);
    }

    for (let index = 0; index < order.length; index += 1) {
      if (!row[order[index]]) continue;
      for (let higher = index + 1; higher < order.length; higher += 1) {
        assert.equal(row[order[higher]], true, `${level}: ${order[index]} admitted while ${order[higher]} rejected`);
      }
    }
  }
});

test('resource governor enforces a process-wide heavy token budget', () => {
  const { governor } = governorAt('ok');
  governor.maxHeavy = 2;
  const one = governor.acquire({ criticality: 'background', heavy: true, name: 'one' });
  const two = governor.acquire({ criticality: 'background', heavy: true, name: 'two' });
  assert.throws(
    () => governor.acquire({ criticality: 'background', heavy: true, name: 'three' }),
    (error) => error.reason === 'heavy-capacity',
  );
  one.release();
  two.release();
  assert.equal(governor.getStatus().activeHeavy, 0);
});

test('resource governor samples an injected governor-free runtime snapshot once', () => {
  let calls = 0;
  const governor = new ResourceGovernor({
    hostPressureProvider: () => ({ level: 'ok', sampledAt: Date.now() }),
    runtimeStatusProvider: () => {
      calls += 1;
      return { dbProcesses: { default: { rss_bytes: 32 }, io: { rss_bytes: 32 } }, toolProcess: { rss_bytes: 32 } };
    },
  });
  const status = governor.getStatus();
  assert.equal(calls, 1);
  assert.ok(status.pressure.childRssBytes >= 96);
});

test('legacy callers retain pre-criticality admission behavior at each pressure boundary', () => {
  const cases = [
    { rssBytes: 100, heavy: true, admitted: true },
    { rssBytes: 1_500, heavy: true, admitted: false, reason: 'rss-soft' },
    { rssBytes: 2_500, heavy: true, admitted: false, reason: 'rss-hard' },
    { rssBytes: 2_500, heavy: false, admitted: true },
  ];
  for (const item of cases) {
    const { governor } = governorAt('ok', { rssBytes: item.rssBytes });
    let result = null;
    let error = null;
    try { result = governor.acquire({ heavy: item.heavy, name: 'legacy' }); }
    catch (caught) { error = caught; }
    assert.equal(Boolean(result), item.admitted, JSON.stringify(item));
    if (item.reason) assert.equal(error?.reason, item.reason);
    result?.release();
  }
});

test('RSS is a backstop capped at hard and uses recalibrated defaults', () => {
  const belowDefaultHard = new ResourceGovernor({
    pressureProvider: () => ({ rssBytes: 2_400_000_000 }),
    hostPressureProvider: () => ({ level: 'ok', sampledAt: 1 }),
  });
  assert.equal(belowDefaultHard.softRssBytes, 1_835_008_000);
  assert.equal(belowDefaultHard.hardRssBytes, 2_684_354_560);
  const softLease = belowDefaultHard.acquire({
    criticality: 'background',
    heavy: true,
    name: 'background-at-2.4gb',
  });
  softLease.release();
  assert.equal(belowDefaultHard.getStatus().level, 'soft');

  const aboveHard = governorAt('ok', { rssBytes: 3_000_000_000 }).governor;
  assert.equal(aboveHard.getStatus().level, 'hard');
  const interactive = aboveHard.acquire({
    criticality: 'interactive',
    heavy: true,
    name: 'interactive-at-rss-hard',
  });
  interactive.release();
});

test('unknown host metrics remain null in the governor snapshot', () => {
  const governor = new ResourceGovernor({
    pressureProvider: () => ({ rssBytes: 100 }),
    hostPressureProvider: () => ({
      level: 'ok',
      kernelLevel: null,
      swapUsedPct: null,
      sampledAt: 1,
    }),
    logger: { warn() {} },
  });
  const status = governor.getStatus();
  assert.equal(status.pressure.host.kernelLevel, null);
  assert.equal(status.pressure.host.swapUsedPct, null);
});

test('status reads are observational and pressure propagation runs only on admission', () => {
  let applied = 0;
  let propagated = 0;
  const governor = new ResourceGovernor({
    pressureProvider: () => ({ rssBytes: 100 }),
    hostPressureProvider: () => ({ level: 'hard', sampledAt: 1 }),
    applyPressure() { applied += 1; },
    propagatePressure() {
      propagated += 1;
      return Promise.resolve([]);
    },
    logger: { warn() {} },
  });

  assert.equal(governor.getStatus().level, 'hard');
  assert.equal(applied, 0);
  assert.equal(propagated, 0);

  const lease = governor.acquire({
    name: 'foreground-admission',
    criticality: 'interactive',
    heavy: false,
  });
  lease.release();
  assert.equal(applied, 1);
  assert.equal(propagated, 1);
});

test('kernel critical pressure dominates RSS and defers interactive work honestly', () => {
  const { governor } = governorAt('critical', { rssBytes: 100 });
  assert.throws(
    () => governor.acquire({ criticality: 'interactive', heavy: true, name: 'ask-memda' }),
    (error) => error.code === 'MEMDA_RESOURCE_DEFERRED'
      && error.reason === 'host-critical'
      && error.retryAfterMs > 0
      && error.pressure.level === 'critical',
  );
  const status = governor.getStatus();
  assert.equal(status.level, 'critical');
  assert.equal(status.hostLevel, 'critical');
  assert.equal(status.rejectedByClass.interactive, 1);
});

test('hard pressure admits exactly one background request per floor period', () => {
  const { governor, advance } = governorAt('hard', { admitFloorMs: 60_000 });
  for (let minute = 0; minute < 60; minute += 1) {
    const lease = governor.acquire({ criticality: 'background', heavy: true, name: `floor-${minute}` });
    lease.release();
    assert.throws(
      () => governor.acquire({ criticality: 'background', heavy: true, name: `blocked-${minute}` }),
      (error) => error.code === 'MEMDA_RESOURCE_DEFERRED',
    );
    advance(60_000);
  }
  const status = governor.getStatus();
  assert.equal(status.floor.admits, 60);
  assert.equal(status.rejectedByClass.background, 60);
});

test('a due background floor never bypasses heavy or DB-heavy capacity', () => {
  const { governor } = governorAt('hard');
  const active = governor.acquire({
    criticality: 'interactive',
    heavy: true,
    dbHeavy: true,
    name: 'foreground-db',
  });

  assert.throws(
    () => governor.acquire({
      criticality: 'background',
      heavy: true,
      dbHeavy: true,
      name: 'floor-db',
    }),
    (error) => error.code === 'MEMDA_RESOURCE_DEFERRED' && error.reason === 'db-heavy-capacity',
  );
  assert.equal(governor.getStatus().activeDbHeavy, 1);
  assert.equal(governor.getStatus().floor.admits, 0);

  active.release();
  const floor = governor.acquire({
    criticality: 'background',
    heavy: true,
    dbHeavy: true,
    name: 'floor-db-retry',
  });
  assert.equal(governor.getStatus().activeDbHeavy, 1);
  assert.equal(governor.getStatus().floor.admits, 1);
  floor.release();
});

test('critical pauses the floor and recovery admits within one floor period', () => {
  let level = 'critical';
  let now = 1_000;
  const governor = new ResourceGovernor({
    now: () => now,
    admitFloorMs: 60_000,
    pressureProvider: () => ({ rssBytes: 100 }),
    hostPressureProvider: () => ({ level, sampledAt: now }),
    logger: { warn() {} },
  });
  assert.throws(
    () => governor.acquire({ criticality: 'background', heavy: true, name: 'critical' }),
    (error) => error.reason === 'host-critical',
  );
  now += 30_000;
  level = 'soft';
  const lease = governor.acquire({ criticality: 'background', heavy: true, name: 'recovered' });
  lease.release();
  assert.equal(governor.getStatus().level, 'soft');
});

// Rejection episode logging + status projection.

test('rejection episode: one log line per (reason, minute), not per rejection', () => {
  const lines = [];
  let now = 0;
  const governor = new ResourceGovernor({
    now: () => now,
    maxHeavy: 1,
    pressureProvider: () => ({ rssBytes: 100 }),
    hostPressureProvider: () => ({ level: 'ok', sampledAt: now }),
    logger: { warn: (line) => lines.push(line) },
  });
  const holder = governor.acquire({ criticality: 'background', heavy: true, name: 'holder' });
  for (let i = 0; i < 5; i += 1) {
    assert.throws(() => governor.acquire({ criticality: 'background', heavy: true, name: 'rejected' }));
  }
  const episodeLines = lines.filter((l) => l.includes('[resource-governor] rejection episode'));
  assert.equal(episodeLines.length, 1, 'five rejections in the same minute → exactly one episode line');
  assert.match(episodeLines[0], /reason=heavy-capacity/);
  assert.match(episodeLines[0], /longestActive=holder\(/);

  now += 61_000; // cross into the next minute bucket
  assert.throws(() => governor.acquire({ criticality: 'background', heavy: true, name: 'rejected' }));
  const episodeLinesAfter = lines.filter((l) => l.includes('[resource-governor] rejection episode'));
  assert.equal(episodeLinesAfter.length, 2, 'a new minute for the SAME reason logs a new episode line');
  holder.release();
});

test('getStatus() exposes rejectedByReason/rejected_by_reason and active leases', () => {
  const { governor } = governorAt('ok');
  const lease = governor.acquire({ criticality: 'background', heavy: true, dbHeavy: true, name: 'held' });
  assert.throws(() => governor.acquire({ criticality: 'background', heavy: true, dbHeavy: true, name: 'rejected' }));
  const status = governor.getStatus();
  assert.deepEqual(status.rejectedByReason, { 'db-heavy-capacity': 1 });
  assert.deepEqual(status.rejected_by_reason, { 'db-heavy-capacity': 1 });
  assert.equal(status.active.length, 1);
  assert.equal(status.active[0].name, 'held');
  assert.equal(status.active[0].heavy, true);
  assert.equal(status.active[0].dbHeavy, true);
  assert.equal(status.maxHeavy, 2);
  assert.equal(status.maxDbHeavy, 1);
  lease.release();
});

// The host inputs published in governor.host must always EXPLAIN the
// level — under random abuse, any non-ok status.level is accounted for by the host level, the RSS
// backstop, or one of the local reasons, and governor.host always carries its eight camelCase fields.
test('every non-ok governor level is explained by host, rssBackstop, or a local reason', () => {
  // mulberry32 — deterministic across runs (a flaky meta-test is worthless).
  const makeRng = (seed) => {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const rng = makeRng(0xC0FFEE);
  const HOST_LEVELS = ['ok', 'soft', 'hard', 'critical'];
  const LOCAL_REASONS = new Set(['event-loop', 'elu', 'process-cpu', 'owner-depth', 'query-depth']);
  const HOST_FIELDS = [
    'level', 'kernelLevel', 'swapUsedPct', 'swapUsedBytes',
    'swapTotalBytes', 'swapoutsDelta', 'pageoutSustainedSamples', 'sampledAt',
  ];
  const GIB = 1024 ** 3;
  let clock = 1_000_000;
  let host = { level: 'ok', sampledAt: clock };
  let raw = { rssBytes: 0 };
  const governor = new ResourceGovernor({
    now: () => clock,
    pressureProvider: () => raw,
    hostPressureProvider: () => host,
    logger: { warn() {} },
  });

  for (let i = 0; i < 10_000; i += 1) {
    const hostLevel = HOST_LEVELS[Math.floor(rng() * HOST_LEVELS.length)];
    host = {
      level: hostLevel,
      kernelLevel: hostLevel === 'critical' ? 4 : (hostLevel === 'hard' ? 2 : 1),
      swapUsedPct: Math.floor(rng() * 101),
      swapUsedBytes: Math.floor(rng() * 64 * GIB),
      swapTotalBytes: Math.floor(rng() * 64 * GIB),
      swapoutsDelta: rng() < 0.5 ? null : Math.floor(rng() * 10_000),
      pageoutSustainedSamples: Math.floor(rng() * 10),
      sampledAt: clock,
    };
    raw = {
      rssBytes: Math.floor(rng() * 3 * GIB),
      eventLoopP99Ms: Math.floor(rng() * 201),
      elu: rng(),
      processCpuRatio: rng(),
      ownerDepth: Math.floor(rng() * 65),
      queryDepth: Math.floor(rng() * 65),
    };
    clock += 1;

    const status = governor.getStatus();
    assert.deepEqual(
      Object.keys(status.pressure.host).sort(),
      HOST_FIELDS.slice().sort(),
      `governor.host fields drifted at sample ${i}`,
    );
    if (status.level !== 'ok') {
      const explained = status.pressure.host.level === status.level
        || status.rssBackstop === status.level
        || LOCAL_REASONS.has(status.reason);
      assert.ok(
        explained,
        `unexplained level=${status.level} reason=${status.reason} `
        + `host=${JSON.stringify(status.pressure.host)} rssBackstop=${status.rssBackstop} (sample ${i})`,
      );
    }
  }
});
