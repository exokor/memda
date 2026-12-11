'use strict';

// The ONE memory-profile primitive. Every size that differs by box goes through getMemoryProfile(); a raw
// os.totalmem()/os.availableParallelism() read used for SIZING is forbidden outside this file
// (enforced by packages/ctm/tests/raw-sizing-reads.test.js).
//
// Class rule: the box is `small` when the memory limit is <= 4 GiB (the owner-proposed
// documented minimum), `standard` above it. The limit is the cgroup constraint when it is the
// smaller of the two, else os.totalmem(). `source` names where the limit came from, or `env` when
// MEMDA_MEMORY_PROFILE forced the class.
//
// ENV OVERRIDES WIN over `sizes`. The existing per-setting overrides are applied by the CONSUMERS on
// top of this profile — this module only exposes the profile defaults. The overrides are:
//   MEMDA_DB_CACHE_KIB, MEMDA_DB_MMAP_SIZE, MEMDA_BRAIN_READ_POOL_SIZE, CTM_DB_CACHE_KIB,
//   CTM_MEMDA_HISTORY_CACHE_BUDGET_BYTES.
//
// The result is frozen, and the DEFAULT invocation is memoized once per process (the injected-deps
// path recomputes, so tests can vary the environment).

const os = require('node:os');

const MIB = 1024 * 1024;

// A limit at or below this is `small` (the owner's proposed documented minimum box).
const SMALL_PROFILE_MAX_BYTES = 4 * 1024 * 1024 * 1024;

// Mirrors packages/ctm/lib/read-pool-client.js MIN_POOL_SIZE / MAX_POOL_SIZE. The standard
// profile must keep today's read-pool default, whose value is the core-aware clamp below; the
// numbers are duplicated here (with no cross-package require) and drift is caught by the tests.
const CTM_READ_POOL_MIN = 3;
const CTM_READ_POOL_MAX = 12;

// The child heap table. `null` as an entry means "no cap in this
// profile — the standard profile keeps today's behaviour"; a present entry is
// { oldMb, semiMb } where semiMb null means no --max-semi-space-size.
const CHILD_HEAP_SMALL = {
  'ctm.spawnBroker': { oldMb: 128, semiMb: 4 },
  'ctm.worktreeWorker': { oldMb: 128, semiMb: 4 },
  'ctm.watchWorker': { oldMb: 128, semiMb: 4 },
  'ctm.sessionHostPool': { oldMb: 512, semiMb: null },
  'memda.brainOwner': { oldMb: 256, semiMb: null },
  'memda.brainRead': { oldMb: 256, semiMb: null },
  'memda.mcpGateway': { oldMb: 192, semiMb: 4 },
  'memda.dbProcess': { oldMb: 384, semiMb: null },
  'memda.toolProcess': { oldMb: 384, semiMb: null },
};

const CHILD_HEAP_STANDARD = {
  'ctm.spawnBroker': { oldMb: 128, semiMb: null },
  'ctm.worktreeWorker': { oldMb: 256, semiMb: null },
  'ctm.watchWorker': { oldMb: 128, semiMb: null },
  'ctm.sessionHostPool': null, // none (unchanged)
  'memda.brainOwner': null, // none (unchanged)
  'memda.brainRead': null, // none (unchanged)
  'memda.mcpGateway': null, // none (unchanged)
  'memda.dbProcess': { oldMb: 384, semiMb: null }, // as today
  'memda.toolProcess': { oldMb: 384, semiMb: null }, // as today
};

// The worker-thread heap table. The key is the bare role; the Worker's `name` is
// `ctm.<role>`. `null` means "no cap in this profile — the code keeps whatever it passes today";
// a present entry is { oldMb, semiMb } where semiMb null means no `--max-semi-space-size` /
// `maxYoungGenerationSizeMb`. Every value is the measured heapTotal peak + ~2x headroom rounded up
// (Caps bound, they never shrink a pool or cache on a standard box — hence all-null standard).
const WORKER_HEAP_SMALL = {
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
  // There is NO dedicated worker-table row for this role ("name + resourceLimits from the same
  // map; small cap only"), so this value is set BY ANALOGY with the sibling mainWatchdog isolate — its
  // nearest neighbour, which the table does list at 64 / 8. Confirm with a measurement before relying on it.
  hostSelfTruthWatchdog: { oldMb: 64, semiMb: 8 },
};

// The standard profile never caps a worker_threads isolate: the code keeps the value it passes
// today (read pool 768/48, db owner 1024/64, usage ledger 256, ...). Same role keys as SMALL.
const WORKER_HEAP_STANDARD = Object.fromEntries(Object.keys(WORKER_HEAP_SMALL).map((role) => [role, null]));

const SQLITE_CACHE_KIB_SMALL = { memdaWriter: -16000, memdaReader: -2000, ctmBase: -2000, sideDb: -2000 };
const SQLITE_CACHE_KIB_STANDARD = { memdaWriter: -64000, memdaReader: -8000, ctmBase: -2000, sideDb: -2000 };

/**
 * The current CTM read-pool default size (packages/ctm/lib/read-pool-client.js
 * _coreAwareDefaultPoolSize): clamp(availableParallelism() - 2, 3, 12). Kept in step with the
 * standard profile's `ctmReadPoolInitial` so a standard box keeps today's pool size.
 * @returns {number}
 */
function _coreAwareDefaultPoolSize() {
  let cores = 0;
  try {
    cores = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 0;
  } catch { cores = 0; /* expected: os.cpus()/availableParallelism() unavailable in a restricted sandbox */ }
  return Math.min(CTM_READ_POOL_MAX, Math.max(CTM_READ_POOL_MIN, cores - 2));
}

/** @param {*} value @returns {number} a positive finite byte count, else the conservative small ceiling */
function _positiveBytes(value) {
  const n = Number(value);
  // A broken/unknown totalmem() must never yield limitBytes 0; the small ceiling is the safe default
  // (its sizes run on every box).
  return Number.isFinite(n) && n > 0 ? n : SMALL_PROFILE_MAX_BYTES;
}

/** Deep-freeze a JSON-shaped value so a consumer cannot mutate a shared profile. */
function _deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) _deepFreeze(value[key]);
  return Object.freeze(value);
}

function _sizesFor(profileClass) {
  const small = profileClass === 'small';
  return {
    ctmReadPoolInitial: small ? 1 : _coreAwareDefaultPoolSize(),
    ctmReadPoolMax: small ? 2 : CTM_READ_POOL_MAX,
    ctmReadPoolKeepIdle: small ? 1 : 2,
    ctmPrewarmSessionHostPool: !small,
    ctmEagerWorktreeWorkers: !small,
    ctmMemdaHistoryCacheBytes: (small ? 64 : 512) * MIB,
    memdaBrainReadPoolSize: small ? 1 : 2,
    memdaSchedulerPoolKeys: small ? 'two-class' : 'per-pool',
    sqliteCacheKib: { ...(small ? SQLITE_CACHE_KIB_SMALL : SQLITE_CACHE_KIB_STANDARD) },
    childHeapMb: { ...(small ? CHILD_HEAP_SMALL : CHILD_HEAP_STANDARD) },
    workerHeapMb: { ...(small ? WORKER_HEAP_SMALL : WORKER_HEAP_STANDARD) },
  };
}

// One warning per distinct garbage value, per process (logged once).
const _warnedProfileValues = new Set();

function _warnIgnoredProfileValue(value) {
  const key = String(value);
  if (_warnedProfileValues.has(key)) return;
  _warnedProfileValues.add(key);
  // eslint-disable-next-line no-console
  console.warn(`[memory-profile] MEMDA_MEMORY_PROFILE=${JSON.stringify(key)} is neither 'small' nor 'standard'; ignoring it`);
}

/**
 * Compute a profile from resolved dependency functions. Never memoized; callers that must vary the
 * environment pass their own deps.
 * @param {{ env: NodeJS.ProcessEnv, constrainedMemory: () => (number|undefined), totalmem: () => number }} resolved
 */
function _computeProfile(resolved) {
  const totalBytes = _positiveBytes(resolved.totalmem());

  let constrained = resolved.constrainedMemory();
  constrained = Number(constrained);
  const constrainedIsLimit = Number.isFinite(constrained) && constrained > 0 && constrained < totalBytes;

  // Rule: limitBytes = (c = constrainedMemory()) > 0 && c < totalmem() ? c : totalmem().
  const limitBytes = constrainedIsLimit ? constrained : totalBytes;

  let profileClass = limitBytes <= SMALL_PROFILE_MAX_BYTES ? 'small' : 'standard';
  let source = constrainedIsLimit ? 'cgroup' : 'os';

  const forced = resolved.env ? resolved.env.MEMDA_MEMORY_PROFILE : undefined;
  if (forced !== undefined && forced !== null) {
    if (forced === 'small' || forced === 'standard') {
      profileClass = forced;
      source = 'env';
    } else {
      _warnIgnoredProfileValue(forced);
    }
  }

  return _deepFreeze({ class: profileClass, limitBytes, source, sizes: _sizesFor(profileClass) });
}

let _defaultProfile = null;

/**
 * @typedef {{ oldMb: number, semiMb: number|null }} ChildHeap
 *   `null` in place of a ChildHeap means "no cap in this profile" (standard keeps today's behaviour).
 */

/**
 * @typedef {{
 *   ctmReadPoolInitial: number,      // small 1 · standard = the current _coreAwareDefaultPoolSize()
 *   ctmReadPoolMax: number,          // small 2 · standard = MAX_POOL_SIZE (12)
 *   ctmReadPoolKeepIdle: number,     // small 1 · standard 2
 *   ctmPrewarmSessionHostPool: boolean, // small false · standard true
 *   ctmEagerWorktreeWorkers: boolean,   // small false · standard true
 *   ctmMemdaHistoryCacheBytes: number,  // small 64 MiB · standard 512 MiB
 *   memdaBrainReadPoolSize: number,     // small 1 · standard 2
 *   memdaSchedulerPoolKeys: 'per-pool'|'two-class', // small 'two-class' · standard 'per-pool'
 *   sqliteCacheKib: { memdaWriter: number, memdaReader: number, ctmBase: number, sideDb: number },
 *   childHeapMb: Readonly<Record<string, ChildHeap|null>>,
 *   workerHeapMb: Readonly<Record<string, ChildHeap|null>>  // worker table; null entry = no cap
 * }} MemoryProfileSizes
 */

/**
 * Classify the box and expose every size that differs by profile.
 * @param {{ env?: NodeJS.ProcessEnv,
 *           constrainedMemory?: () => (number|undefined),   // default process.constrainedMemory
 *           totalmem?: () => number }} [deps]                // default os.totalmem
 * @returns {Readonly<{
 *   class: 'small'|'standard',
 *   limitBytes: number,              // the min of the cgroup limit and totalmem; never 0
 *   source: 'cgroup'|'os'|'env',     // 'env' when MEMDA_MEMORY_PROFILE forced the class
 *   sizes: MemoryProfileSizes }>}
 */
function getMemoryProfile(deps) {
  if (deps === undefined || deps === null) {
    if (!_defaultProfile) {
      _defaultProfile = _computeProfile({
        env: process.env,
        constrainedMemory: () => (typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : undefined),
        totalmem: () => os.totalmem(),
      });
    }
    return _defaultProfile;
  }
  return _computeProfile({
    env: deps.env || {},
    constrainedMemory: deps.constrainedMemory || (() => (typeof process.constrainedMemory === 'function' ? process.constrainedMemory() : undefined)),
    totalmem: deps.totalmem || (() => os.totalmem()),
  });
}

module.exports = { getMemoryProfile, SMALL_PROFILE_MAX_BYTES };
