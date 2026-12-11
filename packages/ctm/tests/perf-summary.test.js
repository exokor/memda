'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPerfSummary } = require('../lib/perf-summary');

test('perf summary exposes the required headline and bounded pressure guidance', () => {
  const result = buildPerfSummary({
    eventLoop: {
      busyPct: 4.2,
      maxBlockMs: 217,
      unknownSharePct: 12,
      topOps: [{ name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' }],
    },
    // 'load' is no longer a term the verdict can produce -- the fixture
    // rides a term that still exists.
    pressure: { hostPressure: 0.93, shedding: true, pauseBatch: true, winningTerm: 'elu' },
    wal: { lastSizeBytes: 1234 },
    dbOwner: {
      queueDepths: { high: 2, low: 3, total: 5 },
      insertChunkHoldMs: { p50: 10, p90: 20, p99: 30, max: 40 },
      ingestAdmission: { tier: 'hard', reason: 'wal' },
    },
    readPool: { queueDepths: { interactive: 1, service: 4, batch: 9 } },
    memory: { primaryRssBytes: 99, residualNativeBytes: 12 },
    providerIndex: { generation: 7, requestTriggeredScans: 0 },
    mainWriteEscapes: { count: 0 },
    typingInteractions: { interactions: [{ interactionId: 'i' }], providers: { codex: { applied: { p95Ms: 20 } } } },
    codexInputTraces: { interactions: [{ interactionId: 'random-id', inputBytes: 1 }], providers: { codex: { p95Ms: 42 } } },
  });

  assert.deepEqual(result.headline.topOps.map((row) => row.name), ['a', 'b', 'c']);
  assert.equal(result.headline.walBytes, 1234);
  assert.equal(result.insertChunkHoldMs.p99, 30);
  assert.equal(result.ingestParked, true);
  assert.equal(result.ingestParkReason, 'wal');
  assert.equal(result.hostPressure, 0.93);
  assert.equal(result.shedding, true);
  // Guidance now leads with the attributed winningTerm
  // (5 lines, not 4) rather than a bare "hostPressure is elevated" -- see
  // tests/pressure-verdict-attribution.test.js for the attribution formula itself.
  assert.equal(result.guidance.length, 5, 'no extra loop-stall line: winningTerm=elu is not loop-stall');
  assert.match(result.guidance.join(' '), /winningTerm=elu/);
  assert.match(result.guidance.join(' '), /--test-concurrency=1/);
  assert.match(result.guidance.join(' '), /Do not terminate sibling processes/);
  assert.equal(result.memory.residualNativeBytes, 12);
  assert.equal(result.providerIndex.generation, 7);
  assert.equal(result.headline.primaryRssBytes, 99);
  assert.equal(result.typingInteractions.providers.codex.applied.p95Ms, 20);
  assert.equal(result.codexInputTraces.providers.codex.p95Ms, 42);
});

test('perf summary stays sparse and quiet below the shedding threshold', () => {
  const result = buildPerfSummary({ pressure: { hostPressure: 0.2 } });
  assert.equal(result.shedding, false);
  assert.deepEqual(result.guidance, []);
  assert.deepEqual(result.headline.topOps, []);
});

// winningTerm='loop-stall' means the verdict already excluded host load -- the only cause left is CTM's own main
// thread running late, so the guidance must say so and point at the action (a CPU profile),
// not at host-staggering advice alone.
test('a loop-stall shedding verdict adds the CTM-side stall guidance line naming the p99', () => {
  const result = buildPerfSummary({
    pressure: { hostPressure: 0.93, shedding: true, pauseBatch: true, winningTerm: 'loop-stall', inputs: { loopDelayP99Ms: 240 } },
  });
  assert.equal(result.guidance.length, 6, 'the 5 base shedding lines plus exactly one loop-stall line');
  const stallLine = result.guidance[5];
  assert.match(stallLine, /Event-loop delay p99 240 ms on the CTM main thread/);
  assert.match(stallLine, /CTM-side stall, not host load/);
  assert.match(stallLine, /CPU profile \(SIGUSR2\)/);

  // A missing p99 degrades to '?' rather than crashing or lying with a number.
  const unknown = buildPerfSummary({
    pressure: { hostPressure: 0.93, shedding: true, winningTerm: 'loop-stall', inputs: {} },
  });
  assert.match(unknown.guidance[5], /Event-loop delay p99 \? ms on the CTM main thread/);

  // And the line is absent for any other winning term.
  const eluOnly = buildPerfSummary({
    pressure: { hostPressure: 0.93, shedding: true, winningTerm: 'elu', inputs: { loopDelayP99Ms: 999 } },
  });
  assert.equal(eluOnly.guidance.length, 5, 'no loop-stall line when the term is elu');
  assert.ok(!eluOnly.guidance.some((line) => /Event-loop delay p99/.test(line)));
});

// A gate that cannot run must say so. An entry attempted >72h ago
// with no verdict must surface in perfCertification.neverCertified; a recent
// null-verdict attempt and a certified entry must not.
test('perfCertification.neverCertified surfaces only entries whose first attempt is >72h old with no verdict', () => {
  const now = Date.parse('2026-08-19T00:00:00.000Z');
  const fixtureLedger = {
    'stale-never-certified': {
      // 80h before `now`.
      firstAttemptAt: '2026-08-15T16:00:00.000Z',
      lastAttemptAt: '2026-08-16T02:00:00.000Z',
      lastAttemptLoad: 41.2,
      lastAttemptCv: 0.12,
      lastVerdict: null,
      lastVerdictAt: null,
    },
    'fresh-never-certified': {
      // 10h before `now` -- too young to flag.
      firstAttemptAt: '2026-08-18T14:00:00.000Z',
      lastAttemptAt: '2026-08-18T14:30:00.000Z',
      lastAttemptLoad: 30.0,
      lastAttemptCv: 0.09,
      lastVerdict: null,
      lastVerdictAt: null,
    },
    'old-but-certified': {
      // 200h before `now`, but it HAS a verdict -- not "never certified".
      firstAttemptAt: '2026-08-10T00:00:00.000Z',
      lastAttemptAt: '2026-08-11T00:00:00.000Z',
      lastAttemptLoad: 25.0,
      lastAttemptCv: 0.05,
      lastVerdict: 'PASS',
      lastVerdictAt: '2026-08-11T00:05:00.000Z',
    },
  };

  const result = buildPerfSummary({
    pressure: { hostPressure: 0.1 },
    perfCertificationLedger: fixtureLedger,
    now,
  });

  const names = result.perfCertification.neverCertified.map((e) => e.name);
  assert.deepEqual(names, ['stale-never-certified'], 'only the >72h null-verdict entry surfaces');

  const entry = result.perfCertification.neverCertified[0];
  assert.equal(entry.firstAttemptAt, '2026-08-15T16:00:00.000Z');
  assert.equal(entry.lastAttemptAt, '2026-08-16T02:00:00.000Z');
  assert.equal(entry.ageHours, 80, 'age is measured from firstAttemptAt to `now`');
});

test('perfCertification.neverCertified is empty when the ledger is absent or empty', () => {
  const result = buildPerfSummary({});
  assert.deepEqual(result.perfCertification.neverCertified, []);
});

// A feature stuck on background-llm's last-ditch branch must surface here —
// same "silence should be visible" intent as perfCertification.neverCertified.
// A streak >50 flags regardless of age; a small streak (<=50, recent) must not.
test('backgroundLlm.alwaysLastDitch surfaces a feature whose last-ditch streak exceeds 50', () => {
  const now = Date.parse('2026-08-21T12:00:00.000Z');
  const result = buildPerfSummary({
    pressure: { hostPressure: 0.1 },
    backgroundLlmRouteStats: {
      features: {
        'approval-verify': {
          viaMemda: 0,
          lastDitch: 60,
          lastDitchStreak: 60,
          streakSince: '2026-08-21T11:00:00.000Z', // 1h ago -- streak count alone is enough
          lastMemdaError: 'connect ECONNREFUSED',
        },
        'session-title': {
          viaMemda: 12,
          lastDitch: 2,
          lastDitchStreak: 3,
          streakSince: '2026-08-21T11:55:00.000Z',
          lastMemdaError: null,
        },
      },
    },
    now,
  });

  const names = result.backgroundLlm.alwaysLastDitch.map((e) => e.feature);
  assert.deepEqual(names, ['approval-verify'], 'only the >50-streak feature surfaces');
  const entry = result.backgroundLlm.alwaysLastDitch[0];
  assert.equal(entry.lastDitchStreak, 60);
  assert.equal(entry.lastMemdaError, 'connect ECONNREFUSED');
});

test('backgroundLlm.alwaysLastDitch surfaces a feature whose streak has aged past 6h even below 50 calls', () => {
  const now = Date.parse('2026-08-21T12:00:00.000Z');
  const result = buildPerfSummary({
    pressure: { hostPressure: 0.1 },
    backgroundLlmRouteStats: {
      features: {
        'prompt-intent': {
          viaMemda: 0,
          lastDitch: 5,
          lastDitchStreak: 5,
          streakSince: '2026-08-21T05:00:00.000Z', // 7h ago
          lastMemdaError: 'timeout',
        },
      },
    },
    now,
  });
  const names = result.backgroundLlm.alwaysLastDitch.map((e) => e.feature);
  assert.deepEqual(names, ['prompt-intent']);
  assert.equal(result.backgroundLlm.alwaysLastDitch[0].streakAgeHours, 7);
});

test('backgroundLlm.alwaysLastDitch is empty when no feature is stuck', () => {
  const result = buildPerfSummary({});
  assert.deepEqual(result.backgroundLlm.alwaysLastDitch, []);
});

// alwaysLastDitch is gated on a 50-call/6h streak, and a Portkey 403 that never hops to last-ditch
// (providerChainExhausted forbids the hop) can be invisible to it. `features` must therefore be
// ALWAYS present, unconditionally, regardless of streak thresholds.
test('backgroundLlm.features is always present, error-bearing features first, truncated, capped at 12', () => {
  const now = Date.parse('2026-08-22T12:00:00.000Z');
  const features = {};
  // 15 healthy features with no errors, ascending volume -- to prove sort +
  // cap behavior once the 3 error-bearing features are mixed in below.
  for (let i = 0; i < 15; i += 1) {
    features[`healthy-${i}`] = {
      viaMemda: i + 1,
      lastDitch: 0,
      lastDitchStreak: 0,
      streakSince: null,
      lastMemdaError: null,
      memdaErrors: 0,
      lastMemdaErrorAt: null,
    };
  }
  const longError = 'x'.repeat(400);
  features['error-a'] = {
    viaMemda: 2,
    lastDitch: 1,
    lastDitchStreak: 1,
    streakSince: '2026-08-22T11:00:00.000Z',
    lastMemdaError: longError,
    memdaErrors: 3,
    lastMemdaErrorAt: '2026-08-22T11:30:00.000Z',
  };
  features['error-b'] = {
    viaMemda: 100,
    lastDitch: 0,
    lastDitchStreak: 0,
    streakSince: null,
    lastMemdaError: 'connect ECONNREFUSED',
    memdaErrors: 1,
    lastMemdaErrorAt: '2026-08-22T10:00:00.000Z',
  };

  const result = buildPerfSummary({
    pressure: { hostPressure: 0.1 },
    backgroundLlmRouteStats: { features },
    now,
  });

  const summary = result.backgroundLlm.features;
  assert.ok(Array.isArray(summary));
  assert.ok(summary.length <= 12, 'capped at 12 entries');

  // Error-bearing features lead.
  assert.deepEqual(summary.slice(0, 2).map((e) => e.feature).sort(), ['error-a', 'error-b']);

  const errA = summary.find((e) => e.feature === 'error-a');
  assert.equal(errA.lastMemdaError.length, 200, 'truncated to 200 chars');
  assert.equal(errA.memdaErrors, 3);
  assert.equal(errA.viaMemda, 2);
  assert.equal(errA.lastDitch, 1);
  assert.equal(errA.lastDitchStreak, 1);
  assert.equal(errA.lastMemdaErrorAt, '2026-08-22T11:30:00.000Z');

  // Healthy features present but bounded, and among themselves sorted by
  // volume descending (highest total activity leads).
  const healthyEntries = summary.filter((e) => e.feature.startsWith('healthy-'));
  for (let i = 1; i < healthyEntries.length; i += 1) {
    const prevVol = healthyEntries[i - 1].viaMemda + healthyEntries[i - 1].lastDitch;
    const curVol = healthyEntries[i].viaMemda + healthyEntries[i].lastDitch;
    assert.ok(prevVol >= curVol, 'healthy features sorted by volume descending');
  }
});

test('backgroundLlm.features is an empty array when stats are absent or malformed', () => {
  assert.deepEqual(buildPerfSummary({}).backgroundLlm.features, []);
  assert.deepEqual(buildPerfSummary({ backgroundLlmRouteStats: null }).backgroundLlm.features, []);
  assert.deepEqual(buildPerfSummary({ backgroundLlmRouteStats: {} }).backgroundLlm.features, []);
  assert.deepEqual(
    buildPerfSummary({ backgroundLlmRouteStats: { features: { bad: 'not-an-object' } } }).backgroundLlm.features,
    []
  );
});

// The headless worker's event-loop-lag sample is surfacing-only -- passes through verbatim when given, and
// defaults to a quiet reading when absent (no headlessWorker input yet, e.g. before the worker's
// first 'worker-loop-lag' message).
test('headlessWorker section passes through the worker-loop-lag sample, defaulting to quiet', () => {
  assert.deepEqual(buildPerfSummary({}).headlessWorker, { maxMs: 0, p99Ms: 0, opQueueDepth: 0, at: 0 });
  const sample = { maxMs: 412, p99Ms: 388, opQueueDepth: 3, at: 123456 };
  assert.deepEqual(buildPerfSummary({ headlessWorker: sample }).headlessWorker, sample);
});

// The telemetry half: a retire/respawn oscillation must
// surface in guidance REGARDLESS of the shedding verdict -- respawns are pool-internal and
// invisible to the pressure formula, so an oscillation at hostPressure < 0.7 would otherwise
// print nothing at all.
test('a read-pool respawn storm adds exactly one guidance line even while not shedding', () => {
  const result = buildPerfSummary({
    pressure: { hostPressure: 0.2, shedding: false, pauseBatch: false, winningTerm: 'none' },
    readPool: { respawnsLast10Min: 25, respawnMs: { p50: 120 } },
  });
  assert.equal(result.shedding, false);
  assert.equal(result.guidance.length, 1, `expected exactly one guidance line, got ${JSON.stringify(result.guidance)}`);
  assert.match(result.guidance[0], /respawn storm/);
  assert.match(result.guidance[0], /25 respawns in 10 min/);
  assert.match(result.guidance[0], /p50 120 ms/);

  // The same storm is appended (not a replacement) when the host ALSO sheds.
  const shedding = buildPerfSummary({
    pressure: { hostPressure: 0.93, shedding: true, winningTerm: 'elu' },
    readPool: { respawnsLast10Min: 25, respawnMs: { p50: 120 } },
  });
  assert.equal(shedding.guidance.length, 6);
  assert.match(shedding.guidance[5], /respawn storm/);
});

test('guidance stays empty below the respawn-storm threshold', () => {
  const result = buildPerfSummary({
    pressure: { hostPressure: 0.2, shedding: false },
    readPool: { respawnsLast10Min: 3, respawnMs: { p50: 40, last: 41, max: 90 } },
  });
  assert.deepEqual(result.guidance, []);
  // And with no readPool section at all.
  assert.deepEqual(buildPerfSummary({ pressure: { hostPressure: 0.2 } }).guidance, []);
});

// ------------------------------------------------------------------------------------------------
// The three new attribution fields — workers.readPool.cpuByOp, workers.readPool.heapTopDeltas and mainTimers.cpuByTimer.
// ------------------------------------------------------------------------------------------------

test('perf-summary exposes cpuByOp, heapTopDeltas and mainTimers.cpuByTimer', () => {
  const result = buildPerfSummary({
    pressure: { hostPressure: 0.1 },
    readPool: {
      responseByOp: { ping: { count: 1, bytes: 12, peakBytes: 12 } },
      cpuByOp: { ping: { count: 1, userMs: 0.4, systemMs: 0.1 } },
      heapTopDeltas: [{ op: 'ping', heapDeltaBytes: 1048576, externalDeltaBytes: 67108864, at: 1700000000000 }],
    },
    mainTimers: { cpuByTimer: { 'session-status-sweep': { count: 3, userMs: 12.5, systemMs: 0.5 } } },
  });

  assert.equal(result.workers.readPool.cpuByOp.ping.count, 1);
  assert.equal(result.workers.readPool.cpuByOp.ping.userMs, 0.4);
  assert.equal(result.workers.readPool.heapTopDeltas[0].op, 'ping');
  assert.equal(result.workers.readPool.heapTopDeltas[0].externalDeltaBytes, 67108864);
  assert.deepEqual(result.mainTimers.cpuByTimer['session-status-sweep'], { count: 3, userMs: 12.5, systemMs: 0.5 });
});

test('mainTimers.cpuByTimer is {} when the caller passes no timer stats', () => {
  const result = buildPerfSummary({ pressure: {} });
  assert.deepEqual(result.mainTimers, { cpuByTimer: {} });
});

// ------------------------------------------------------------------------------------------------
// broadcast.byReason — the per-reason session-list broadcast counters (see lib/broadcast-reason-stats.js). Passed through
// verbatim: perf-summary is pure and never requires server state.
// ------------------------------------------------------------------------------------------------

test('perf-summary exposes broadcast.byReason verbatim', () => {
  const byReason = {
    'token-summary': { calls: 12, suppressed: 0, coalesced: 9, flushes: 3, serialized: 2, elided: 1 },
    'session-create': { calls: 1, suppressed: 0, coalesced: 0, flushes: 1, serialized: 1, elided: 0 },
  };
  const result = buildPerfSummary({ pressure: {}, broadcast: { byReason } });
  assert.deepEqual(result.broadcast.byReason, byReason);
});

test('broadcast.byReason is {} when the caller passes no stats (CTM_PERF_ATTRIBUTION=0)', () => {
  assert.deepEqual(buildPerfSummary({ pressure: {} }).broadcast, { byReason: {} });
  assert.deepEqual(buildPerfSummary({ pressure: {}, broadcast: null }).broadcast, { byReason: {} });
});

// ------------------------------------------------------------------------------------------------
// Spawns — the passive child-process census (lib/spawn-attribution.js). Passed through verbatim; null when absent.
// ------------------------------------------------------------------------------------------------

test('perf-summary passes the spawn census through verbatim', () => {
  const spawns = {
    main: { thread: 'main', since: 1, total: { count: 3, wallMs: 12, failed: 0 }, byKey: { 'git status|lib/x.js:1': { label: 'git status', site: 'lib/x.js:1', count: 3, wallMs: 12, failed: 0 } }, perMinute: [{ minute: 1, count: 3 }] },
    worktreeWorker: null,
  };
  const result = buildPerfSummary({ pressure: {}, spawns });
  assert.deepEqual(result.spawns, spawns);
  assert.equal(buildPerfSummary({ pressure: {} }).spawns, null);
});
