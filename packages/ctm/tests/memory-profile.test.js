'use strict';

// the getMemoryProfile matrix. Deps are injected on every call, so this file never mutates
// process.env and never reads the host it runs on (no module-top env mutation).
//
// @test-inputs: ../../shared/memory-profile.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const { getMemoryProfile, SMALL_PROFILE_MAX_BYTES } = require('@memda/shared/memory-profile');

const GIB = 1024 ** 3;
const MIB = 1024 * 1024;
const TOTAL_16 = 16 * GIB;

/** A profile over an injected environment (never the real process env). */
function profileFor({ constrained, total = TOTAL_16, env = {} } = {}) {
  return getMemoryProfile({ env, constrainedMemory: () => constrained, totalmem: () => total });
}

test('constrained 2/3/4 GiB classifies small from the cgroup limit', () => {
  for (const gib of [2, 3, 4]) {
    const profile = profileFor({ constrained: gib * GIB });
    assert.equal(profile.class, 'small', `${gib} GiB`);
    assert.equal(profile.source, 'cgroup', `${gib} GiB`);
    assert.equal(profile.limitBytes, gib * GIB, `${gib} GiB`);
  }
});

test('the 4 GiB boundary is inclusive (small) and 8 GiB is standard', () => {
  assert.equal(profileFor({ constrained: SMALL_PROFILE_MAX_BYTES }).class, 'small');
  const eight = profileFor({ constrained: 8 * GIB });
  assert.equal(eight.class, 'standard');
  assert.equal(eight.source, 'cgroup');
  assert.equal(eight.limitBytes, 8 * GIB);
});

test('a 0 or undefined constraint falls through to totalmem with source os', () => {
  for (const constrained of [0, undefined, null, NaN]) {
    const profile = profileFor({ constrained });
    assert.equal(profile.source, 'os', String(constrained));
    assert.equal(profile.limitBytes, TOTAL_16, String(constrained));
    assert.equal(profile.class, 'standard', String(constrained));
  }
});

test('a constraint above totalmem is not used: limit is totalmem, source os', () => {
  const profile = profileFor({ constrained: 32 * GIB, total: 2 * GIB });
  assert.equal(profile.source, 'os');
  assert.equal(profile.limitBytes, 2 * GIB);
  assert.equal(profile.class, 'small');
});

test('a constraint equal to totalmem is not a limit (strictly less than)', () => {
  const profile = profileFor({ constrained: TOTAL_16, total: TOTAL_16 });
  assert.equal(profile.source, 'os');
  assert.equal(profile.limitBytes, TOTAL_16);
});

test('MEMDA_MEMORY_PROFILE=small forces the class and source env', () => {
  const profile = profileFor({ total: TOTAL_16, env: { MEMDA_MEMORY_PROFILE: 'small' } });
  assert.equal(profile.class, 'small');
  assert.equal(profile.source, 'env');
  assert.equal(profile.sizes.ctmReadPoolMax, 2);
});

test('MEMDA_MEMORY_PROFILE=standard forces the class and source env', () => {
  const profile = profileFor({ constrained: 2 * GIB, env: { MEMDA_MEMORY_PROFILE: 'standard' } });
  assert.equal(profile.class, 'standard');
  assert.equal(profile.source, 'env');
  assert.equal(profile.limitBytes, 2 * GIB);
  assert.equal(profile.sizes.memdaBrainReadPoolSize, 2);
});

test('a garbage MEMDA_MEMORY_PROFILE is ignored and warned about once', () => {
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    // A value unique to this run so the module's per-process "warn once" state cannot be shared
    // with another case in this file.
    const garbage = `nonsense-${process.pid}-${Date.now()}`;
    const first = profileFor({ constrained: 2 * GIB, env: { MEMDA_MEMORY_PROFILE: garbage } });
    assert.equal(first.class, 'small');
    assert.equal(first.source, 'cgroup');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /MEMDA_MEMORY_PROFILE/);

    // Same garbage value again: ignored, and no second warning.
    profileFor({ constrained: 2 * GIB, env: { MEMDA_MEMORY_PROFILE: garbage } });
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = originalWarn;
  }
});

test('the result is frozen, recursively', () => {
  const profile = profileFor({ constrained: 2 * GIB });
  assert.ok(Object.isFrozen(profile));
  assert.ok(Object.isFrozen(profile.sizes));
  assert.ok(Object.isFrozen(profile.sizes.sqliteCacheKib));
  assert.ok(Object.isFrozen(profile.sizes.childHeapMb));
  assert.ok(Object.isFrozen(profile.sizes.childHeapMb['ctm.spawnBroker']));
  assert.ok(Object.isFrozen(profile.sizes.workerHeapMb));
  assert.ok(Object.isFrozen(profile.sizes.workerHeapMb.readPool));
  assert.throws(() => { 'use strict'; profile.class = 'standard'; }, TypeError);
});

test('the default invocation is memoized per process', () => {
  const first = getMemoryProfile();
  const second = getMemoryProfile();
  assert.equal(first, second);
  assert.ok(['small', 'standard'].includes(first.class));
  assert.ok(['cgroup', 'os', 'env'].includes(first.source));
  assert.ok(Number.isFinite(first.limitBytes) && first.limitBytes > 0);
});

test('small sizes carry the table values', () => {
  const { sizes } = profileFor({ constrained: 2 * GIB });
  assert.deepEqual(sizes, {
    ctmReadPoolInitial: 1,
    ctmReadPoolMax: 2,
    ctmReadPoolKeepIdle: 1,
    ctmPrewarmSessionHostPool: false,
    ctmEagerWorktreeWorkers: false,
    ctmMemdaHistoryCacheBytes: 64 * MIB,
    memdaBrainReadPoolSize: 1,
    memdaSchedulerPoolKeys: 'two-class',
    sqliteCacheKib: { memdaWriter: -16000, memdaReader: -2000, ctmBase: -2000, sideDb: -2000 },
    childHeapMb: {
      'ctm.spawnBroker': { oldMb: 128, semiMb: 4 },
      'ctm.worktreeWorker': { oldMb: 128, semiMb: 4 },
      'ctm.watchWorker': { oldMb: 128, semiMb: 4 },
      'ctm.sessionHostPool': { oldMb: 512, semiMb: null },
      'memda.brainOwner': { oldMb: 256, semiMb: null },
      'memda.brainRead': { oldMb: 256, semiMb: null },
      'memda.mcpGateway': { oldMb: 192, semiMb: 4 },
      'memda.dbProcess': { oldMb: 384, semiMb: null },
      'memda.toolProcess': { oldMb: 384, semiMb: null },
    },
    workerHeapMb: {
      readPool: { oldMb: 64, semiMb: 8 },
      dbOwner: { oldMb: 128, semiMb: 8 },
      dbOwnerMaintenance: { oldMb: 128, semiMb: 8 },
      launchPlan: { oldMb: 128, semiMb: 8 },
      mainWatchdog: { oldMb: 64, semiMb: 8 },
      usageLedger: { oldMb: 64, semiMb: 8 },
      headlessTerm: { oldMb: 128, semiMb: 4 },
      transcriptArchive: { oldMb: 128, semiMb: 8 },
      promptPurge: { oldMb: 64, semiMb: 8 },
      sourceCorpus: { oldMb: 256, semiMb: 8 },
      shellSemantic: { oldMb: 64, semiMb: 16 },
      localTokenCount: { oldMb: 128, semiMb: 8 },
      onlineBackup: { oldMb: 256, semiMb: 8 },
      microsoftTunnel: { oldMb: 128, semiMb: 8 },
      hostSelfTruthWatchdog: { oldMb: 64, semiMb: 8 },
    },
  });
});

test('standard sizes keep today values (the four uncapped children are null)', () => {
  const { sizes } = profileFor({ total: TOTAL_16, env: {} });
  assert.equal(sizes.ctmReadPoolMax, 12);
  assert.equal(sizes.ctmReadPoolKeepIdle, 2);
  assert.equal(sizes.ctmPrewarmSessionHostPool, true);
  assert.equal(sizes.ctmEagerWorktreeWorkers, true);
  assert.equal(sizes.ctmMemdaHistoryCacheBytes, 512 * MIB);
  assert.equal(sizes.memdaBrainReadPoolSize, 2);
  assert.equal(sizes.memdaSchedulerPoolKeys, 'per-pool');
  assert.deepEqual(sizes.sqliteCacheKib, { memdaWriter: -64000, memdaReader: -8000, ctmBase: -2000, sideDb: -2000 });
  assert.deepEqual(sizes.childHeapMb, {
    'ctm.spawnBroker': { oldMb: 128, semiMb: null },
    'ctm.worktreeWorker': { oldMb: 256, semiMb: null },
    'ctm.watchWorker': { oldMb: 128, semiMb: null },
    'ctm.sessionHostPool': null,
    'memda.brainOwner': null,
    'memda.brainRead': null,
    'memda.mcpGateway': null,
    'memda.dbProcess': { oldMb: 384, semiMb: null },
    'memda.toolProcess': { oldMb: 384, semiMb: null },
  });
  // The standard read-pool initial keeps today's core-aware default: clamp(cores-2, 3, 12).
  const cores = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 0;
  assert.equal(sizes.ctmReadPoolInitial, Math.min(12, Math.max(3, cores - 2)));
  // The standard worker-thread table is all-null: no worker isolate is capped on a standard box
  // (each site keeps the resourceLimits it passes today — "Worker-thread heap table").
  assert.deepEqual(sizes.workerHeapMb, Object.fromEntries(Object.keys(sizes.workerHeapMb).map((role) => [role, null])));
  assert.ok(Object.keys(sizes.workerHeapMb).length > 0);
});

test('SMALL_PROFILE_MAX_BYTES is the documented 4 GiB', () => {
  assert.equal(SMALL_PROFILE_MAX_BYTES, 4 * GIB);
});
