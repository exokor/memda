'use strict';

/**
 * Session-ready latency — "a user is waiting" admission
 * signal on ResourceGovernor. See packages/agent/lib/resource-governor.js:
 * beginForeground/endForeground/foregroundActive and the 'foreground-active'
 * branch in acquire().
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ResourceGovernor, FOREGROUND_TOKEN_MAX_MS } = require('../lib/resource-governor');

function governorAt(options = {}) {
  let now = options.now ?? 1_000_000;
  const governor = new ResourceGovernor({
    now: () => now,
    softRssBytes: options.softRssBytes ?? 1_000_000_000,
    hardRssBytes: options.hardRssBytes ?? 2_000_000_000,
    pressureProvider: options.pressureProvider || (() => ({ rssBytes: options.rssBytes ?? 100 })),
    hostPressureProvider: () => ({ level: 'ok', sampledAt: now }),
    logger: { warn() {} },
    foregroundSignalEnabled: options.foregroundSignalEnabled,
  });
  return {
    governor,
    advance(ms) { now += ms; },
  };
}

test('held token defers a new dbHeavy background job with reason foreground-active', () => {
  const { governor } = governorAt();
  governor.beginForeground('tok-1');
  assert.throws(
    () => governor.acquire({
      criticality: 'background', heavy: true, dbHeavy: true, lane: 'background', name: 'ingest',
    }),
    (error) => error.code === 'MEMDA_RESOURCE_DEFERRED' && error.reason === 'foreground-active',
  );
  governor.endForeground('tok-1');
});

test('an already-running job is not preempted when a token begins mid-run', () => {
  const { governor } = governorAt();
  const lease = governor.acquire({
    criticality: 'background', heavy: true, dbHeavy: true, lane: 'background', name: 'ingest',
  });
  assert.equal(lease.ok, true);
  governor.beginForeground('tok-1');
  // The already-admitted lease is untouched — release() still works, and the
  // governor never revokes it. Nothing here calls release() *for* the caller.
  assert.equal(governor.active.has(lease.id), true);
  lease.release();
  assert.equal(governor.active.has(lease.id), false);
  governor.endForeground('tok-1');
});

test('an unreleased token auto-expires at FOREGROUND_TOKEN_MAX_MS and admission resumes', () => {
  const { governor, advance } = governorAt();
  governor.beginForeground('tok-leaked');
  assert.equal(governor.foregroundActive(), true);
  assert.throws(
    () => governor.acquire({
      criticality: 'background', heavy: true, dbHeavy: true, lane: 'background', name: 'ingest',
    }),
    (error) => error.reason === 'foreground-active',
  );

  advance(FOREGROUND_TOKEN_MAX_MS - 1);
  assert.equal(governor.foregroundActive(), true, 'not yet expired just under the watchdog');

  advance(2);
  assert.equal(governor.foregroundActive(), false, 'expired at/after the watchdog');
  const lease = governor.acquire({
    criticality: 'background', heavy: true, dbHeavy: true, lane: 'background', name: 'ingest',
  });
  assert.equal(lease.ok, true);
  lease.release();
});

test('reference counting — two begins + one end stays active, second end releases, double-end does not underflow', () => {
  const { governor } = governorAt();
  governor.beginForeground('tok-nest');
  governor.beginForeground('tok-nest');
  governor.endForeground('tok-nest');
  assert.equal(governor.foregroundActive(), true, 'still active after only one of two begins released');
  assert.throws(
    () => governor.acquire({
      criticality: 'background', heavy: true, dbHeavy: true, lane: 'background', name: 'ingest',
    }),
    (error) => error.reason === 'foreground-active',
  );

  governor.endForeground('tok-nest');
  assert.equal(governor.foregroundActive(), false, 'released after the second matching end');

  // Double-end / end-without-begin must be a no-op, not an underflow.
  assert.doesNotThrow(() => governor.endForeground('tok-nest'));
  assert.doesNotThrow(() => governor.endForeground('never-begun'));
  assert.equal(governor.foregroundActive(), false);
  const lease = governor.acquire({
    criticality: 'background', heavy: true, dbHeavy: true, lane: 'background', name: 'ingest',
  });
  assert.equal(lease.ok, true);
  lease.release();
});

test('foreground-lane jobs are never deferred by this rule', () => {
  const { governor } = governorAt();
  governor.beginForeground('tok-1');
  const lease = governor.acquire({
    criticality: 'interactive', heavy: true, dbHeavy: true, lane: 'foreground', name: 'resume',
  });
  assert.equal(lease.ok, true);
  lease.release();
  governor.endForeground('tok-1');
});

test('MEMDA_FOREGROUND_SIGNAL=0 disables the rule entirely (default is ON)', () => {
  const onCase = governorAt();
  onCase.governor.beginForeground('tok-1');
  assert.throws(
    () => onCase.governor.acquire({
      criticality: 'background', heavy: true, dbHeavy: true, lane: 'background', name: 'ingest',
    }),
    (error) => error.reason === 'foreground-active',
  );
  onCase.governor.endForeground('tok-1');

  const offCase = governorAt({ foregroundSignalEnabled: false });
  offCase.governor.beginForeground('tok-1');
  const lease = offCase.governor.acquire({
    criticality: 'background', heavy: true, dbHeavy: true, lane: 'background', name: 'ingest',
  });
  assert.equal(lease.ok, true);
  lease.release();
  offCase.governor.endForeground('tok-1');
});

test('non-dbHeavy jobs are not deferred by an active foreground token', () => {
  const { governor } = governorAt();
  governor.beginForeground('tok-1');
  const lease = governor.acquire({
    criticality: 'background', heavy: true, dbHeavy: false, lane: 'background', name: 'cheap-job',
  });
  assert.equal(lease.ok, true);
  lease.release();
  governor.endForeground('tok-1');
});

test('resolveForegroundSignalEnabled honors both CTM_FOREGROUND_SIGNAL and MEMDA_FOREGROUND_SIGNAL', () => {
  const { resolveForegroundSignalEnabled } = require('../lib/resource-governor');
  assert.equal(resolveForegroundSignalEnabled({}), true);
  assert.equal(resolveForegroundSignalEnabled({ MEMDA_FOREGROUND_SIGNAL: '0' }), false);
  assert.equal(resolveForegroundSignalEnabled({ CTM_FOREGROUND_SIGNAL: '0' }), false);
  assert.equal(resolveForegroundSignalEnabled({ MEMDA_FOREGROUND_SIGNAL: '1', CTM_FOREGROUND_SIGNAL: '1' }), true);
});

// The default pressure sample costs real
// main-thread work (process.memoryUsage, the event-loop histogram, the owner/read-pool status),
// and acquire() recomputed it on every call. With MEMDA_GOVERNOR_PRESSURE_CACHE (default ON) a
// burst of admits inside one second samples at most once; the flag-off control keeps today's
// per-call recompute. The governor is built WITHOUT a pressureProvider so it uses
// `_defaultPressure` (a custom provider would bypass the cache under test).
function pressureGovernor() {
  return new ResourceGovernor({
    logger: { warn() {} },
    hostPressureProvider: () => ({ level: 'ok', sampledAt: 0 }),
  });
}

function withPressureFlag(value, fn) {
  const saved = process.env.MEMDA_GOVERNOR_PRESSURE_CACHE;
  process.env.MEMDA_GOVERNOR_PRESSURE_CACHE = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env.MEMDA_GOVERNOR_PRESSURE_CACHE;
    else process.env.MEMDA_GOVERNOR_PRESSURE_CACHE = saved;
  }
}

test('100 acquire() calls within 1 s take at most one pressure sample (flag ON)', () => {
  const rf = require('../lib/resource-governor/parts/01-resolve-foreground');
  rf._resetPressureCacheForTests();
  try {
    withPressureFlag('1', () => {
      const governor = pressureGovernor();
      for (let i = 0; i < 100; i += 1) {
        const lease = governor.acquire({ criticality: 'interactive', name: `pressure-cache-${i}` });
        if (lease && typeof lease.release === 'function') lease.release();
      }
    });
    assert.ok(rf._pressureCacheStats().samples <= 1,
      `expected at most one underlying pressure sample across 100 acquires, got ${rf._pressureCacheStats().samples}`);
    assert.equal(typeof rf._pressureCacheStats().at, 'number', 'the cache reports when it was sampled');
  } finally { rf._resetPressureCacheForTests(); }
});

test('Control: flag OFF keeps the per-call recompute (100 acquires -> 100 samples)', () => {
  const rf = require('../lib/resource-governor/parts/01-resolve-foreground');
  rf._resetPressureCacheForTests();
  try {
    withPressureFlag('0', () => {
      const governor = pressureGovernor();
      for (let i = 0; i < 100; i += 1) {
        const lease = governor.acquire({ criticality: 'interactive', name: `pressure-cache-off-${i}` });
        if (lease && typeof lease.release === 'function') lease.release();
      }
    });
    assert.equal(rf._pressureCacheStats().samples, 100);
  } finally { rf._resetPressureCacheForTests(); }
});
