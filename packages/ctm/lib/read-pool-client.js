'use strict';

// Client for the read/parse worker pool (workers/read-pool-worker.js).
//
// A small fixed pool of DB-free workers that absorb the CPU/IO-heavy *read*
// work (JSONL parse, batch fs.stat) that otherwise blocks the main event loop.
// Unlike the serial db-owner worker, this is a POOL: requests dispatch to the
// least-busy worker so concurrent Conversation-tab loads + scan jobs run in
// parallel instead of head-of-line blocking each other.
//
// Each worker processes its own queue serially (one op at a time), which is why
// "least in-flight" is the right load metric. Mirrors the message protocol and
// robustness (timeouts, fatal/exit handling, reject-all) of
// lib/db-owner-worker-client.js.

const os = require('node:os');
const { createPoolWorkerClass } = require('./read-pool-worker-handle');
const path = require('node:path');
const { READ_POOL_OPS, getReadPoolOp, getUndeclaredReadPoolOpError, resolveReadPoolClass } = require('./read-pool-op-registry');
// This file's raw CTM_* flag reads go through env-flags' raw accessors (tools/flag-lint.js
// allows raw CTM_*/MEMDA_* env reads only inside lib/env-flags.js).
const envFlags = require('./env-flags');
const { registerFlag, boolFlag, intFlag } = envFlags;
const { singleflightKey } = require('./read-pool-singleflight-key');
const { captureHistoryReaderContext } = require('./read-pool-history-context');
const { resolveBreadcrumbDir, breadcrumbPathFor, getTestOpDeclaration } = require('./read-pool-breadcrumb');
const { shouldIsolate, noteIsolationUnavailable, requestIsolated } = require('./read-pool-isolation');
const { getMemoryProfile } = require('@memda/shared/memory-profile'); // rationale in tests/ctm-boot-memory-profile.test.js

// A single-slot "active client" registry, mirroring the dbPath-keyed one already in
// lib/db-owner-worker-client.js (activeClientsByDbPath / requestOnActiveDbOwner). There is only
// ever one process-wide read pool (unlike the owner worker, it is not keyed by dbPath — see the
// class comment above), so the registry is a single slot rather than a map. Purely additive: no
// existing start()/close() caller behavior changes, this just also records "the" active instance
// so lib/dal.js (and any other lib module) can reach it without owning its lifecycle.
let _activeReadPoolClient = null;
function _registerActiveReadPool(client) { _activeReadPoolClient = client; }
function _unregisterActiveReadPool(client) {
  if (_activeReadPoolClient === client) _activeReadPoolClient = null;
}
function requestOnActiveReadPool(op, payload = {}, options = {}) {
  if (!_activeReadPoolClient) {
    const err = new Error('CTM read pool is not active');
    err.code = 'CTM_READ_POOL_INACTIVE';
    return Promise.reject(err);
  }
  return _activeReadPoolClient.request(op, payload, options);
}

// The JSON.stringify size-estimate fallback below
// runs on the MAIN THREAD whenever the bounded walk passes its 20 000-node cap, so its per-call
// cost is worth watching.
// These counters are instrumentation only: they change no return value and gate nothing.
// Process-lifetime totals, never reset; read via getStatus().estimate or estimateStats().
const _estimateStats = { exactFallbackCalls: 0, exactFallbackMs: 0, exactFallbackMaxMs: 0, exactFallbackMaxBytes: 0 };

function estimateStats() {
  return { ..._estimateStats };
}

// Record one exactFallback call: always calls/ms/maxMs; bytes only when the serialization
// produced a length (the throw path has none).
function _noteEstimateFallback(startedAtMs, serializedBytes) {
  const elapsedMs = performance.now() - startedAtMs;
  _estimateStats.exactFallbackCalls += 1;
  _estimateStats.exactFallbackMs += elapsedMs;
  if (elapsedMs > _estimateStats.exactFallbackMaxMs) _estimateStats.exactFallbackMaxMs = elapsedMs;
  if (typeof serializedBytes === 'number' && serializedBytes > _estimateStats.exactFallbackMaxBytes) {
    _estimateStats.exactFallbackMaxBytes = serializedBytes;
  }
}

function _estimatePayloadBytes(payload, stopAfter = Infinity) {
  const pending = [payload];
  const seen = new Set();
  let bytes = 0;
  let visited = 0;
  const maxVisited = 20_000;
  const exactFallback = (unvisitedValues = 0) => {
    const startedAtMs = performance.now();
    try {
      const serializedBytes = Buffer.byteLength(JSON.stringify(payload));
      _noteEstimateFallback(startedAtMs, serializedBytes);
      if (serializedBytes > 64 * 1024 * 1024) return stopAfter + 1;
      // JSON is the exact wire-size fallback, but structured clone also allocates
      // slots for values the bounded walk did not visit. Preserve that admission
      // bound without treating the node cap itself as an overflow verdict.
      return Math.max(serializedBytes, bytes + ((pending.length + unvisitedValues) * 8));
    } catch {
      // A throwing payload still counts as a call (and as its elapsed ms).
      _noteEstimateFallback(startedAtMs, null);
      return stopAfter + 1;
    }
  };
  while (pending.length > 0 && bytes <= stopAfter) {
    if (visited >= maxVisited) return exactFallback();
    const value = pending.pop();
    visited += 1;
    if (typeof value === 'string') bytes += Buffer.byteLength(value);
    else if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) bytes += value.byteLength;
    else if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) bytes += value.byteLength;
    else if (value && typeof value === 'object' && !seen.has(value)) {
      seen.add(value);
      if (Array.isArray(value)) {
        bytes += value.length * 8;
        if (value.length + pending.length + visited > maxVisited) return exactFallback(value.length);
        for (let index = value.length - 1; index >= 0; index -= 1) pending.push(value[index]);
      } else {
        let children = 0;
        for (const key in value) {
          if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
          children += 1;
          if (children + pending.length + visited > maxVisited) return exactFallback();
          bytes += Buffer.byteLength(key) + 8;
          pending.push(value[key]);
          if (bytes > stopAfter) break;
        }
      }
    } else bytes += 8;
  }
  return bytes;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30 * 1000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5 * 1000;
// Backstop only (see start()): a worker start is spawn + boot + the `ready` handshake, normally well
// under a second. The handle already settles a start on any worker death (exit/error); this bounds the
// remaining case -- a worker that never reaches `ready` -- so start()'s Promise.all can never hang.
const DEFAULT_START_TIMEOUT_MS = 30 * 1000;
const MIN_POOL_SIZE = 3;
// Raised 8→12: the cores-2 default wants 14 on a 16-core box but was capped at 8, needlessly
// throttling heavy-op concurrency (parse / prompt-index / getAllSessionsData all contend). 12
// leaves ~4 cores for the main loop + db-owner worker. Each worker is a thread + a read-only WAL
// connection (WAL allows many readers); smaller boxes still clamp to cores-2. CTM_READ_POOL_SIZE
// overrides up to this cap.
const MAX_POOL_SIZE = 12;

// Compatibility for callers/tests that still speak in heavy/light terms. The
// classification itself is declared only in read-pool-op-registry.js.
const HEAVY_OPS = new Set(Object.entries(READ_POOL_OPS)
  .filter(([, declaration]) => declaration.class !== 'interactive')
  .map(([op]) => op));
// Keep this many workers out of heavy reach so light reads never head-of-line
// block behind a heavy parse. Clamped so tiny pools still allow ≥1 heavy op.
const RESERVED_LIGHT_WORKERS = 2;
// The framed-JSON stream decoder moved to the shared leaf
// lib/framed-json-codec.js — lib/bulk-read-service-client.js used to require it back from
// THIS file (a 2-file cycle) purely to reach the decoder; both sides now depend downward on
// the leaf instead.
const { decodeFramedJson: _decodeFramedJson } = require('./framed-json-codec');
// Interactive work spills across all workers (not just the RESERVED_LIGHT_WORKERS
// pair) once the reserved pair is busy — see _pickWorker below — so any worker that needs to
// go (not a genuine fatal fault; see retireWhenDrained) can be carrying an interactive
// request. Default ON: `!== '0'` so an env override can only opt OUT, never silently opt out
// by omission.
const ISOLATE_INTERACTIVE = envFlags.readPoolClientEnv.isolateInteractive() !== '0';
const REQUEST_CLASSES = new Set(['interactive', 'service', 'batch']);

// Per-op CPU and heap
// attribution, aggregated pool-side for perf-summary. See _attachOpPerfTap/_recordOpPerf.
const PERF_HEAP_TOP_LIMIT = 20; // fixed ring: the 20 largest |heap+external| deltas seen
const _PERF_TAP = Symbol('ctmReadPoolPerfTap');
const _perfAttributionOn = () => boolFlag('CTM_PERF_ATTRIBUTION', true);
// Counts are a WAITING backstop: a class refuses with QUEUE_FULL only when its waiter list is full.
const DEFAULT_QUEUE_CAPACITIES = Object.freeze({ interactive: 256, service: 256, batch: 128 });
// the service-class coalesce line is a
// storm-attribution trace, not a per-request log -- one line per key per 10 s (the
// same window as REFUSAL_LOG_INTERVAL_MS), with a bounded key ring so a long-lived process
// cannot grow it without limit.
const COALESCE_LOG_INTERVAL_MS = 10_000;
const COALESCE_LOG_KEY_LIMIT = 256;
// Respawn-cost ring + storm threshold. Numbers only -- no admission/retire reads these.
const RESPAWN_LOG_LIMIT = 50; // ring size for _respawnLog
const RESPAWN_STORM_PER_10MIN = 20; // rolling-10-min respawns that constitute a storm
const RESPAWN_STORM_WARN_COOLDOWN_MS = 600_000; // at most one storm warning per 10 min
const RETIRE_MIN_IDLE_MS = 60_000, RETIRE_MIN_LIFETIME_MS = 300_000; // Retire floors -- never a candidate within 60 s of work or 5 min of spawn, except 'ghost-timeout'
registerFlag('CTM_READPOOL_WAIT_BUDGET', { kind: 'bool', default: true, desc: 'Interactive read-pool requests wait for a live worker within their time budget instead of being refused at a count; 0 restores count admission at the new default capacity (256) unless queueCapacities.interactive is set' });
registerFlag('CTM_READPOOL_SINGLEFLIGHT', { kind: 'bool', default: true, desc: 'Identical in-flight interactive read-pool requests share one worker execution' });
registerFlag('CTM_READPOOL_STANDING_QUEUE_MS', { kind: 'int', default: 2000, desc: 'Interactive waiter list non-empty this long shortens new arrivals wait budget to their expectedMs' });
// Per-worker class bound: the pool capacity spread over live workers, never below 4.
function _perWorkerBound(capacity, live) { return Math.max(4, Math.ceil(capacity / Math.max(1, live))); }

// Hand-split (1500-line cap, tools/file-size-lint.js): the client-leg error constructors moved
// VERBATIM to the leaf module lib/read-pool-errors.js — same identifiers, no behavior change.
const {
  _waitBudgetError,
  _expiredError,
  _slotTimeoutError,
  _queueFullError,
  _abortError,
  _durationMs,
  _normalizeWorkerError,
} = require('./read-pool-errors');

// Instrumentation helpers (pure) live in the leaf module.
const {
  HISTOGRAM_EDGES_MS,
  REFUSAL_LOG_INTERVAL_MS,
  REFUSAL_SNAPSHOT_LIMIT,
  REFUSAL_LOG_HOLDER_LIMIT,
  _createHistogram,
  _observe,
  _cloneHistogram,
  buildRefusalSnapshot,
  formatRefusalLogLine,
  oldestOccupied,
} = require('./read-pool-telemetry');

const _PoolWorker = createPoolWorkerClass({
  DEFAULT_REQUEST_TIMEOUT_MS,
  REQUEST_CLASSES,
  ISOLATE_INTERACTIVE,
  _perWorkerBound,
  _expiredError,
  _queueFullError,
  _abortError,
  _normalizeWorkerError,
});

// Core-aware default. A fixed 3 can starve the pool during a restore storm:
// getAllSessionsData + the prompt-index compute + parseSessionFiles all contend on the same
// workers, so the small latency-sensitive reads can time out (5s) and fall back to a main-thread
// build/compute, freezing early boot. A low fixed count is a needless bottleneck on a many-core
// box. Scale to cores-2 (capped at MAX) so the boot
// concurrency has room; CTM_READ_POOL_SIZE still overrides.
function _coreAwareDefaultPoolSize() {
  let cores = 0;
  try { cores = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 0; } catch {}
  return Math.min(MAX_POOL_SIZE, Math.max(MIN_POOL_SIZE, cores - 2));
}

function _resolvePoolSize(requested) {
  const raw = requested ?? envFlags.readPoolClientEnv.readPoolSize();
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 1) return Math.min(MAX_POOL_SIZE, Math.trunc(n));
  return getMemoryProfile().class === 'small' ? Math.min(MAX_POOL_SIZE, getMemoryProfile().sizes.ctmReadPoolMax) : _coreAwareDefaultPoolSize(); // small boxes cap the pool at ctmReadPoolMax; standard keeps the cores-2 clamp
}

class CtmReadPoolClient {
  // Immutable bootstrap identity for this pool, captured ONCE from constructor options
  // (see lib/read-pool-history-context.js). Private on purpose: it is handed to each
  // _PoolWorker and to the bulk service by identity, so no public property, later option
  // mutation or request payload can move it.
  #historyReaderContext;

  constructor(options = {}) {
    this.#historyReaderContext = captureHistoryReaderContext(options.historyReaderContext);
    this.workerPath = options.workerPath || path.resolve(__dirname, '..', 'workers', 'read-pool-worker.js');
    this.size = _resolvePoolSize(options.size);
    this.initialSize = Math.max(1, Math.min(this.size, options.initialSize == null ? (getMemoryProfile().class === 'small' ? getMemoryProfile().sizes.ctmReadPoolInitial : this.size) : Math.trunc(Number(options.initialSize)) || 1)); // boot only `initialSize` slots; the rest lazily start on demand. Standard = `size` (today's behaviour).
    this.requestTimeoutMs = _durationMs(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    this.closeTimeoutMs = _durationMs(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS);
    this.startTimeoutMs = _durationMs(options.startTimeoutMs, DEFAULT_START_TIMEOUT_MS);
    this.logger = options.logger || console;
    // Emergency raise: a read-pool worker can be OOM-killed (FATAL, whole-
    // process abort) by a single giant regex/allocation on a huge
    // session read. CEILING, not pre-alloc: ordinary
    // sessions never approach even 192MB, so normal users are unaffected — only the pathological
    // giant-session read gets headroom to complete instead of
    // crashing. Tunable via CTM_READ_WORKER_OLD_MB. (Follow-up: bound the actual read; this is the
    // stabilizer.)
    this.resourceLimits = {
      maxOldGenerationSizeMb: Math.max(32, Number(options.maxOldGenerationSizeMb ?? envFlags.readPoolClientEnv.readWorkerOldMb()) || 768),
      maxYoungGenerationSizeMb: Math.max(8, Number(options.maxYoungGenerationSizeMb ?? envFlags.readPoolClientEnv.readWorkerYoungMb()) || 48),
      stackSizeMb: Math.max(1, Number(options.stackSizeMb ?? envFlags.readPoolClientEnv.readWorkerStackMb()) || 4),
    };
    this._bulkProcessEnabled = options.bulkProcessEnabled !== false && envFlags.readPoolClientEnv.bulkReadProcess() !== '0';
    this._bulkService = this._bulkProcessEnabled
      ? require('./bulk-read-service-client').createBulkReadServiceClient({
          requestTimeoutMs: this.requestTimeoutMs,
          resourceLimits: this.resourceLimits,
          ...(options.bulkServiceOptions || {}),
          breadcrumbDir: resolveBreadcrumbDir(options),
          // Pool authority wins: this is passed AFTER the bulkServiceOptions spread so a
          // nested `bulkServiceOptions.historyReaderContext` can never override (or
          // substitute for) the pool's own captured context.
          historyReaderContext: this.#historyReaderContext,
        })
      : null;
    this.queueCapacities = {
      ...DEFAULT_QUEUE_CAPACITIES,
      ...(options.queueCapacities || {}),
    };
    for (const requestClass of REQUEST_CLASSES) {
      this.queueCapacities[requestClass] = Math.max(1, Math.trunc(Number(this.queueCapacities[requestClass]) || 1));
    }
    this._waitBudgetEnabled = boolFlag('CTM_READPOOL_WAIT_BUDGET', true);
    this._standingQueueMs = options.standingQueueMs != null && Number.isFinite(Number(options.standingQueueMs)) ? Number(options.standingQueueMs) : intFlag('CTM_READPOOL_STANDING_QUEUE_MS', 2000);
    this._singleflightEnabled = boolFlag('CTM_READPOOL_SINGLEFLIGHT', true);
    this._singleflight = new Map();
    this.singleflightHits = 0;
    // per-op physical in-flight counts. A worker-side ghost keeps its count
    // until the worker reports completion (the same release that frees the class slot), which
    // is what makes the cap mean anything. Only ops that DECLARE a finite maxInFlight >= 1 are
    // ever gated by it; the map itself is maintained for every op so getStatus().perOp can
    // report a non-zero count for an uncapped op too.
    this._inFlightByOp = new Map();
    // Per-op CPU totals (µs, converted to ms at read time so repeated reads
    // cannot drift) and the bounded top-20 heap-delta ring. Both bounded: _cpuByOp is keyed by
    // op name (the registry declares a fixed set, plus 'unknown'), _heapTopDeltas by
    // PERF_HEAP_TOP_LIMIT. Unused (and empty) when CTM_PERF_ATTRIBUTION=0.
    this._cpuByOp = new Map();
    this._heapTopDeltas = [];
    // one coalesce line per service singleflight key per COALESCE_LOG_INTERVAL_MS.
    this._lastCoalesceLogAt = new Map();
    this._closed = false;
    // The pool has no access to the sampler that would let
    // it journal a before/after footprint delta for a retirement, so it only emits a plain
    // count -- server.js supplies the hook and does the sampling/journaling itself.
    this._onWorkerRetired = typeof options.onWorkerRetired === 'function' ? options.onWorkerRetired : null;
    // Op-signature quarantine. A worker that dies from a memory-limit error twice
    // on the SAME op signature (op name + coarse args identity, e.g. the exact session-id
    // batch) is refused for a cooldown instead of being retried into a third worker — the
    // signature is almost certainly what's blowing the heap, not the worker instance.
    this._opQuarantineEnabled = envFlags.readPoolClientEnv.opQuarantine() !== '0';
    this._opQuarantineThreshold = Math.max(1, Number(envFlags.readPoolClientEnv.opQuarantineThreshold()) || 2);
    this._opQuarantineCooldownMs = Math.max(1000, Number(envFlags.readPoolClientEnv.opQuarantineCooldownMs()) || 5 * 60 * 1000);
    this._opMemoryDeaths = new Map(); // signature -> consecutive memory-limit death count
    this._opQuarantined = new Map(); // signature -> { until, deaths, op }
    this._workers = [];
    for (let i = 0; i < this.size; i++) {
      this._workers.push(new _PoolWorker({
        workerPath: this.workerPath,
        index: i,
        logger: this.logger,
        breadcrumbPath: breadcrumbPathFor(resolveBreadcrumbDir(options), process.pid, i), // ('' when off)
        queueCapacityFor: (c) => this.queueCapacities[c],
        liveSize: () => this.liveSize,
        resourceLimits: this.resourceLimits,
        historyReaderContext: this.#historyReaderContext,
        onMemoryLimitDeath: (occupiedEntries) => this._recordMemoryLimitDeath(occupiedEntries),
        onRefusal: (refusal) => this._recordRefusal(refusal),
        onRespawn: (worker) => { this._attachOpPerfTap(worker); this._recordRespawn(worker); },
        onReady: (worker) => { this._attachOpPerfTap(worker); this._drainClassWaiters(); },
        onTiming: (kind, requestClass, ms) => this._recordTiming(kind, requestClass, ms),
        onGhostRetire: (worker, ghost, ranMs, spanMs) => this._recordGhostRetire(worker, ghost, ranMs, spanMs),
        onGhostTerminate: (worker, ghost, ranMs, spanMs) => this._recordGhostTerminate(worker, ghost, ranMs, spanMs),
        ghostFallbackSpanMs: this.requestTimeoutMs,
        ghostTerminateFloorMs: options.ghostTerminateFloorMs,
      }));
    }
    // Service and batch work cannot consume the workers reserved for interactive
    // reads. Batch has its own smaller cap so maintenance work degrades first.
    this._reservedInteractiveWorkers = Math.min(RESERVED_LIGHT_WORKERS, Math.max(0, this.size - 1));
    this._serviceWorkers = this._workers.slice(0, this.size - this._reservedInteractiveWorkers);
    this._maxService = this._serviceWorkers.length;
    this._maxBatch = Math.max(1, Math.floor(this.size / 4));
    this._inFlightByClass = { interactive: 0, service: 0, batch: 0 };
    this._waitersByClass = { interactive: [], service: [], batch: [] };
    this._queueFullCounts = { interactive: 0, service: 0, batch: 0 };
    // Instrumentation state.
    this._lastRefusals = [];
    this._lastRefusalLogAt = { interactive: 0, service: 0, batch: 0 };
    this._lastEmptyAt = { interactive: Date.now() };
    this._respawns = 0;
    // Bounded ring of { at, ms } respawn records (most recent last), read by
    // getStatus() for respawnMs/respawnsLast10Min. _lastRespawnStormWarnAt rate-limits
    // the once-per-10-min storm warning.
    this._respawnLog = [];
    this._lastRespawnStormWarnAt = 0;
    this._ghostRetirements = 0;
    this._ghostTerminations = 0;
    this._sojournMs = { interactive: _createHistogram(), service: _createHistogram(), batch: _createHistogram() };
    this._serviceMs = { interactive: _createHistogram(), service: _createHistogram(), batch: _createHistogram() };
    this._hostPressure = 0;
    this._pressureShedding = false;
    this._pauseBatch = false;
    this._batchSliceTokens = 0;
    this._lastBatchTokenGeneration = 0;
    this._onBatchSliceConsumed = typeof options.onBatchSliceConsumed === 'function'
      ? options.onBatchSliceConsumed
      : null;
    this._retiredWorkers = 0;
    this._retireSkippedYoung = 0, this._retireSkippedBusy = 0; // floor-protection totals
    this._loadSheddingEnabled = envFlags.readPoolClientEnv.loadShed() !== '0';
    // Standing idle-worker retirement -- runs every 60s regardless of pressure
    // and only touches workers idle past CTM_READPOOL_IDLE_RETIRE_MS
    // down to a keep of CTM_READPOOL_IDLE_KEEP.
    this._idleRetireEnabled = envFlags.readPoolClientEnv.idleRetireEnabled();
    this._idleRetireMs = envFlags.readPoolClientEnv.idleRetireMs();
    // Same `|| default` idiom as this file's other numeric knobs: an explicit
    // '0' collapses to the 2-worker default rather than meaning "keep zero" --
    // floor semantics live in the Math.max(1, ...) wrapper, not in the env read.
    this._idleRetireKeep = envFlags.readPoolClientEnv.idleRetireKeep();
    if (!envFlags.readPoolClientEnv.idleRetireKeepIsSet()) this._idleRetireKeep = Math.max(1, Number(getMemoryProfile().sizes.ctmReadPoolKeepIdle) || 2); // env set wins; else memory-profile keep (small 1 standard 2)
    // Test-only override of the 60s wall-clock check cadence -- production
    // always gets the 60_000 default; a real standing-timer test would
    // otherwise need to wait a full minute of real time for a tick.
    this._idleRetireCheckMs = Math.max(10, Number(options.idleRetireCheckMs) || 60_000);
    this._idleRetireTimer = null;
    if (this._idleRetireEnabled) {
      this._idleRetireTimer = setInterval(() => {
        // the same tick also sweeps overdue ghosts, so a quiet pool does not wait for the next arrival.
        this._retireOverdueGhosts()?.catch((error) => {
          try { this.logger?.warn?.(`[read-pool] ghost sweep failed: ${error.message}`); } catch { /* expected: a failing logger must not mask the sweep failure it reports */ }
        });
        this.retireIdleWorkers({
          keep: this._idleRetireKeep,
          reason: 'standing-idle',
          idleMs: this._idleRetireMs,
        }).catch((error) => {
          try { this.logger?.warn?.(`[read-pool] standing idle retirement failed: ${error.message}`); } catch {}
        });
      }, this._idleRetireCheckMs);
      this._idleRetireTimer.unref?.();
    }
  }

  _maxConcurrency(requestClass) {
    if (requestClass === 'interactive') {
      if (!this._waitBudgetEnabled) return this.queueCapacities.interactive;
      return this._maxInteractiveLive();
    }
    if (requestClass === 'service') return this._maxServiceLive();
    const maxBatch = this._maxBatchLive();
    if (!this._loadSheddingEnabled || !this._pressureShedding) return maxBatch;
    if (this._pauseBatch) return this._batchSliceTokens > 0 ? 1 : 0;
    return Math.max(1, Math.floor(maxBatch / 2));
  }

  // Interactive concurrency = workers that can take light work now (alive, not retiring, no heavy op),
  // plus ONE respawn allowance (as _serviceAdmitCap) when a worker is not live and every live one is already
  // claimed (admitted interactive slots >= live count; a granted slot is not yet `dispatched`, so busy != idle).
  _maxInteractiveLive() {
    const eligible = this._workers.filter((w) => !w.retiring && !w.closing && w.heavyInFlight === 0);
    const live = eligible.filter((w) => w.isLive).length;
    const respawnable = eligible.some((w) => !w.ready && !w.startPromise);
    const cap = live + this._retiringGhostSlots('interactive');
    return Math.max(1, cap + (respawnable && this._inFlightByClass.interactive >= cap ? 1 : 0));
  }

  // a ghost on a retiring worker still holds its class slot, but its worker is already out of the live count;
  // admission must not count it twice (once as lost capacity, once as an occupied slot).
  _retiringGhostSlots(...classes) {
    let held = 0;
    for (const w of this._workers) {
      if (!w.retiring || w.closing) continue;
      for (const entry of w.occupied.values()) if (entry.orphanedAt && classes.includes(entry.requestClass)) held += 1;
    }
    return held;
  }

  // Caps follow the workers that are alive, not the configured pool (_maxService/_maxBatch stay
  // the configured values, reported as configuredMax*).
  _liveServiceWorkers() {
    return this._serviceWorkers.filter((w) => w.isLive && !w.retiring && !w.closing);
  }

  _maxServiceLive() { return Math.max(1, this._liveServiceWorkers().length); }

  _maxBatchLive() { return Math.max(1, Math.floor(this.liveSize / 4)); }

  // A retired worker is still selectable (it respawns on use), so admission may exceed the live count by
  // ONE while any service worker is not live: a burst spawns one thread per admission, never nine at
  // once on a CPU-starved host, and each respawn that turns ready drains waiters to admit the next.
  _serviceAdmitCap() {
    const live = this._liveServiceWorkers().length;
    const respawnable = this._serviceWorkers.some((w) => !w.ready && !w.startPromise && !w.retiring && !w.closing);
    return Math.max(1, Math.min(this._maxService, live + (respawnable ? 1 : 0)) + this._retiringGhostSlots('service', 'batch'));
  }

  _canStartClass(requestClass) {
    if (requestClass === 'interactive') {
      return this._inFlightByClass.interactive < this._maxConcurrency('interactive');
    }
    const nonInteractiveInFlight = this._inFlightByClass.service + this._inFlightByClass.batch;
    if (nonInteractiveInFlight >= this._serviceAdmitCap()) return false;
    return requestClass !== 'batch' || this._inFlightByClass.batch < this._maxConcurrency('batch');
  }

  get liveSize() { return this._workers.filter((w) => w.isLive).length; }

  _recordQueueFull(requestClass, op, reason) {
    this._queueFullCounts[requestClass] += 1;
    const error = _queueFullError(requestClass, op, reason);
    this._recordRefusal({
      op,
      requestClass,
      reason: reason === 'admission is paused' ? 'admission_paused'
        : reason === 'worker queues are full' ? 'worker_queues_full'
          : 'queue_full',
      error,
    });
    return error;
  }

  _recordRespawn(worker) {
    this._respawns += 1;
    // Record the spawn-to-ready cost on a bounded ring, then warn once per 10 min when
    // the rolling count crosses RESPAWN_STORM_PER_10MIN. Report-only -- the RETIRE_* floors above do the protecting.
    const now = Date.now();
    this._respawnLog.push({ at: now, ms: worker.lastRespawnMs });
    if (this._respawnLog.length > RESPAWN_LOG_LIMIT) this._respawnLog.splice(0, this._respawnLog.length - RESPAWN_LOG_LIMIT);
    this._logLifecycle(`[read-pool] respawned worker#${worker.index} live=${this.liveSize} ms=${worker.lastRespawnMs}`);
    const respawnsLast10Min = this._respawnLog.filter((entry) => entry.at >= now - 600_000).length;
    if (respawnsLast10Min >= RESPAWN_STORM_PER_10MIN && now - this._lastRespawnStormWarnAt >= RESPAWN_STORM_WARN_COOLDOWN_MS) {
      this._lastRespawnStormWarnAt = now;
      const p50 = this._respawnMsStats().p50;
      const line = `[read-pool] respawn-storm respawns10m=${respawnsLast10Min} p50Ms=${p50} live=${this.liveSize}`;
      try {
        if (typeof this.logger?.warn === 'function') this.logger.warn(line);
        else console.warn(line);
      } catch { /* expected: a broken logger must not fail respawn accounting */ }
    }
  }

  // { last, p50, max } over the bounded respawn-cost ring -- { 0, 0, 0 } while empty.
  // p50 uses the lower-middle convention (costs[mid]) rather than interpolating.
  _respawnMsStats() {
    const costs = this._respawnLog.map((entry) => Math.max(0, Number(entry.ms) || 0));
    if (costs.length === 0) return { last: 0, p50: 0, max: 0 };
    const sorted = [...costs].sort((a, b) => a - b);
    return {
      last: costs[costs.length - 1],
      p50: sorted[Math.floor((sorted.length - 1) / 2)],
      max: sorted[sorted.length - 1],
    };
  }

  _recordGhostRetire(worker, ghost, ranMs, spanMs) {
    this._ghostRetirements += 1;
    this._logLifecycle(`[read-pool] worker#${worker.index} retiring: ghost op ${ghost.op} ran ${ranMs}ms (${ranMs - 2 * spanMs}ms past 2x its ${spanMs}ms deadline); live=${this.liveSize}`);
  }

  _recordGhostTerminate(worker, ghost, ranMs, spanMs) {
    this._ghostTerminations += 1;
    this._logLifecycle(`[read-pool] worker#${worker.index} terminated: ghost op ${ghost.op} ran ${ranMs}ms (${ranMs - 4 * spanMs}ms past 4x its ${spanMs}ms deadline); live=${this.liveSize}`);
  }

  // Runs before dispatch so a stuck worker is gone (and respawns) before a new request picks one.
  _retireOverdueGhosts() {
    const overdue = this._workers.filter((w) => w._overdueGhost());
    if (overdue.length === 0) return null;
    return Promise.all(overdue.map((w) => w.retireIfGhostOverdue()));
  }

  _recordTiming(kind, requestClass, ms) {
    const target = kind === 'sojourn' ? this._sojournMs : this._serviceMs;
    if (target[requestClass]) _observe(target[requestClass], ms);
  }

  _logLifecycle(line) {
    try {
      if (typeof this.logger?.info === 'function') this.logger.info(line);
      else this.logger?.log?.(line);
    } catch { /* expected: a broken logger must not fail pool lifecycle */ }
  }

  _noteWaitersChanged(requestClass) {
    if (requestClass === 'interactive' && this._waitersByClass.interactive.length === 0) {
      this._lastEmptyAt.interactive = Date.now();
    }
  }

  _recordRefusal({ op, requestClass, reason, error, stalledMs } = {}) {
    // a per-worker capacity refusal is a QUEUE_FULL too; the other QUEUE_FULL paths count in _recordQueueFull.
    if (reason === 'worker_capacity' && this._queueFullCounts[requestClass] !== undefined) this._queueFullCounts[requestClass] += 1;
    try {
      const now = Date.now();
      const snapshot = buildRefusalSnapshot({
        now,
        op,
        requestClass,
        reason,
        workers: this._workers,
        liveSize: this.liveSize,
        waitersByClass: this._waitersByClass,
        running: this._physicalRunning(),
        lastEmptyAtInteractive: this._lastEmptyAt.interactive,
      });
      if (Number.isFinite(stalledMs)) snapshot.stalledMs = stalledMs;
      this._lastRefusals.push(snapshot);
      if (this._lastRefusals.length > REFUSAL_SNAPSHOT_LIMIT) this._lastRefusals.shift();
      if (now - (this._lastRefusalLogAt[requestClass] || 0) >= REFUSAL_LOG_INTERVAL_MS) {
        this._lastRefusalLogAt[requestClass] = now;
        this.logger?.warn?.(formatRefusalLogLine(snapshot, REFUSAL_LOG_HOLDER_LIMIT));
      }
    } catch (accountingError) {
      try { this.logger?.warn?.(`[read-pool] refusal accounting failed: ${accountingError.message}`); } catch { /* expected: logger failure must not mask the refusal being reported */ }
    }
    return error;
  }

  // the per-op bulkhead. `maxInFlight` comes from the op's registry
  // declaration; undefined/0/NaN/Infinity all mean "unlimited" (the historical behaviour, so
  // every op that declares nothing is untouched). The cap is checked at CLASS ADMISSION, never
  // ahead of it: a capped request waits in its ordinary class queue and is drained by the same
  // `_drainClassWaiters` pass, so it is neither a second queue nor a new refusal point.
  _opHasCapacity(op, maxInFlight) {
    if (!(Number.isFinite(maxInFlight) && maxInFlight >= 1)) return true;
    return (this._inFlightByOp.get(op) || 0) < maxInFlight;
  }

  _reserveOpSlot(op) {
    if (!op) return;
    this._inFlightByOp.set(op, (this._inFlightByOp.get(op) || 0) + 1);
  }

  _releaseOpSlot(op) {
    if (!op) return;
    const next = (this._inFlightByOp.get(op) || 0) - 1;
    if (next > 0) this._inFlightByOp.set(op, next);
    else this._inFlightByOp.delete(op);
  }

  // name the reason a waiter gave up. A waiter refused while its CLASS could still have
  // started is one this op's own cap held back -- the distinction that separates "the lane is
  // busy" from "this op is at its bulkhead" in the refusal record and the [read-pool] line.
  _waiterRefusalReason(requestClass, op, maxInFlight, budgeted) {
    if (!this._opHasCapacity(op, maxInFlight) && this._canStartClass(requestClass)) return 'op_inflight_cap';
    return budgeted ? 'wait_budget' : 'slot_timeout';
  }

  _acquireClassSlot(requestClass, deadline, op, signal, expectedMs = 0, coalesceKey = '', priority = '', maxInFlight = 0) {
    if (signal?.aborted) return Promise.reject(_abortError(signal));
    const maxConcurrency = this._maxConcurrency(requestClass);
    if (this._canStartClass(requestClass) && this._opHasCapacity(op, maxInFlight)) {
      this._consumeBatchSliceToken(requestClass);
      this._inFlightByClass[requestClass] += 1;
      this._reserveOpSlot(op);
      return Promise.resolve();
    }
    const waiters = this._waitersByClass[requestClass];
    if (maxConcurrency === 0) return Promise.reject(this._recordQueueFull(requestClass, op, 'admission is paused'));
    const budgeted = requestClass === 'interactive' && this._waitBudgetEnabled;
    if (budgeted && deadline > 0 && deadline > Date.now() && deadline - Date.now() < expectedMs) {
      const doomed = _waitBudgetError(op, { waitedMs: 0, budgetMs: 0, expectedMs });
      this._recordRefusal({ op, requestClass, reason: 'wait_budget', error: doomed });
      return Promise.reject(doomed);
    }
    // an admitted newer waiter supersedes the older waiting one with its coalesceKey (not a refusal).
    if (budgeted && coalesceKey) {
      const index = waiters.findIndex((w) => w.active && w.coalesceKey === coalesceKey);
      if (index >= 0) {
        const [old] = waiters.splice(index, 1);
        old.active = false;
        if (old.timer) clearTimeout(old.timer);
        old.removeAbort?.();
        this._noteWaitersChanged(requestClass);
        old.reject(Object.assign(new Error(`read-pool request superseded while waiting for ${requestClass} slot: ${old.op}`), { code: 'CTM_READ_POOL_REQUEST_CANCELLED' }));
      }
    }
    // a 'low' waiter counts toward the class capacity (the count is a memory backstop, not a fairness rule).
    // Counts bound WAITING only (after the supersede, so a newer frame replaces rather than being refused); the kill switch restores the old running+waiting bound for interactive.
    const running = requestClass === 'interactive' && !this._waitBudgetEnabled ? this._inFlightByClass.interactive : 0;
    if (running + waiters.length >= this.queueCapacities[requestClass]) {
      return Promise.reject(this._recordQueueFull(requestClass, op, 'queue is full'));
    }
    // A standing queue (non-empty for >= standingQueueMs) shortens a NEW arrival's wait to its expectedMs.
    const standing = budgeted && waiters.length > 0 && Date.now() - this._lastEmptyAt.interactive >= this._standingQueueMs;
    return new Promise((resolve, reject) => {
      const waiter = {
        deadline,
        expectedMs,
        coalesceKey,
        priority,
        removeAbort: null,
        active: true,
        resolve,
        reject,
        timer: null,
        signal,
        abortHandler: null,
        op,
        requestClass,
        // the drain checks this per waiter, so a capped op's waiter can be stepped over
        // while an uncapped one behind it is admitted.
        maxInFlight,
        enqueuedAt: Date.now(),
      };
      const removeAbortListener = () => {
        if (waiter.abortHandler) signal?.removeEventListener?.('abort', waiter.abortHandler);
        waiter.abortHandler = null;
      };
      waiter.removeAbort = removeAbortListener;
      if (deadline > 0) {
        const remainingMs = Math.max(0, deadline - Date.now());
        if (remainingMs <= 0) {
          waiter.active = false;
          removeAbortListener();
          const timeoutError = _slotTimeoutError(requestClass, op, `read-pool request timed out waiting for heavy slot: ${op}`, Date.now() - waiter.enqueuedAt);
          this._recordRefusal({ op, requestClass, reason: 'slot_timeout', error: timeoutError });
          reject(timeoutError);
          return;
        }
      }
      // Interactive waiters give up once the remaining time cannot cover the op (expectedMs); a standing queue caps the wait at expectedMs.
      // A deadline of 0 (caller passed no timeout) waits at the pool without a timer, as service/batch always did; abort, drain or close releases it.
      const remaining = deadline > 0 ? Math.max(0, deadline - Date.now()) : Infinity;
      const waitMs = budgeted ? Math.max(0, Math.min(remaining - expectedMs, standing ? expectedMs : Infinity)) : remaining;
      if (Number.isFinite(waitMs)) {
        waiter.timer = setTimeout(() => {
          if (!waiter.active) return;
          waiter.active = false;
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          removeAbortListener();
          this._noteWaitersChanged(requestClass);
          const timeoutError = budgeted
            ? _waitBudgetError(op, { waitedMs: Date.now() - waiter.enqueuedAt, budgetMs: waitMs, expectedMs })
            : _slotTimeoutError(requestClass, op, `read-pool request timed out waiting for ${requestClass} slot: ${op}`, Date.now() - waiter.enqueuedAt);
          this._recordRefusal({
            op,
            requestClass,
            reason: this._waiterRefusalReason(requestClass, op, maxInFlight, budgeted),
            error: timeoutError,
          });
          reject(timeoutError);
        }, waitMs);
      }
      if (signal) {
        waiter.abortHandler = () => {
          if (!waiter.active) return;
          waiter.active = false;
          if (waiter.timer) clearTimeout(waiter.timer);
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          removeAbortListener();
          this._noteWaitersChanged(requestClass);
          reject(_abortError(signal));
        };
        signal.addEventListener?.('abort', waiter.abortHandler, { once: true });
        if (signal.aborted) {
          waiter.abortHandler();
          return;
        }
      }
      if (requestClass === 'interactive' && waiters.length === 0) this._lastEmptyAt.interactive = Date.now();
      // 'low' waiters queue behind every other waiter; FIFO within each band.
      const firstLow = priority === 'low' ? -1 : waiters.findIndex((w) => w.priority === 'low');
      if (firstLow >= 0) waiters.splice(firstLow, 0, waiter); else waiters.push(waiter);
    });
  }

  _consumeBatchSliceToken(requestClass) {
    if (requestClass !== 'batch' || !this._pauseBatch || this._batchSliceTokens <= 0) return false;
    this._batchSliceTokens -= 1;
    try {
      this._onBatchSliceConsumed?.();
    } catch (error) {
      this.logger.warn('[read-pool] batch-slice accounting callback failed:', error);
    }
    return true;
  }

  // `op` is this request's op: the per-op count is released exactly where the class slot is, so
  // a worker-side ghost (client gave up, worker still running) keeps BOTH counts until the
  // worker's late answer releases them.
  _releaseClassSlot(requestClass, op = '') {
    this._inFlightByClass[requestClass] = Math.max(0, this._inFlightByClass[requestClass] - 1);
    this._releaseOpSlot(op);
    this._drainClassWaiters();
  }

  _drainClassWaiters() {
    // Service retains the former heavy FIFO priority. Batch can use only the
    // capacity left after service and never consumes interactive reservations.
    for (const requestClass of ['interactive', 'service', 'batch']) {
      if (requestClass === 'interactive' && !this._waitBudgetEnabled) continue;
      const waiters = this._waitersByClass[requestClass];
      while (this._canStartClass(requestClass) && waiters.length > 0) {
        // a waiter whose op is at its bulkhead is stepped over, not refused -- the queue
        // keeps its order otherwise (the first admissible waiter wins).
        const index = waiters.findIndex((w) => w.active !== false && this._opHasCapacity(w.op, w.maxInFlight));
        if (index < 0) {
          // Nothing here can start. Drop entries another path already deactivated (every
          // deactivation path splices its own entry; this only keeps a stale row from
          // inflating the queue depth getStatus() reports).
          for (let i = waiters.length - 1; i >= 0; i -= 1) if (waiters[i].active === false) waiters.splice(i, 1);
          break;
        }
        const next = waiters.splice(index, 1)[0];
        next.active = false;
        if (next.timer) clearTimeout(next.timer);
        if (next.abortHandler) next.signal?.removeEventListener?.('abort', next.abortHandler);
        // Doomed work is dropped at dequeue: the time left cannot cover the op's expected run.
        if (requestClass === 'interactive' && next.deadline > 0 && next.deadline - Date.now() < next.expectedMs) {
          const doomed = _waitBudgetError(next.op, { waitedMs: Date.now() - next.enqueuedAt, budgetMs: Math.max(0, next.deadline - next.enqueuedAt - next.expectedMs), expectedMs: next.expectedMs });
          this._recordRefusal({ op: next.op, requestClass, reason: 'wait_budget', error: doomed });
          next.reject(doomed);
          continue;
        }
        this._consumeBatchSliceToken(requestClass);
        this._inFlightByClass[requestClass] += 1;
        this._reserveOpSlot(next.op);
        next.resolve();
      }
    }
    this._noteWaitersChanged('interactive');
  }

  // Boot the pool. Two properties are load-bearing for a caller that never reaches its `finally`
  // (a test body, or any code that awaits start() before its try):
  //   * ALWAYS SETTLES. Each worker start is bounded by this.startTimeoutMs — the backstop on top of
  //     the handle's exit/error handling, for a worker that never reaches `ready`. Without it one
  //     unsettled start wedged this Promise.all forever (the exit-hang this guards).
  //   * DOES NOT LEAK. A worker that cannot come up is logged and skipped (it lazily respawns on the
  //     next request — _pickWorker picks a `!ready && !startPromise` slot), so one worker's boot hiccup
  //     never fails a warm-up that has working workers. Only when NO worker came up does start()
  //     reject, and then it tears the pool down first so no live thread can hold the process open.
  async start() {
    if (this._closed) throw new Error('read pool is closed');
    const started = await Promise.all(this._workers.slice(0, this.initialSize).map((worker) => this._startWorker(worker))); // boot only the first `initialSize` slots; _pickWorker lazily starts the rest.
    const failures = started.filter((entry) => entry.error);
    for (const { worker, error } of failures) this._logLifecycle(`[read-pool] worker#${worker.index} failed to start: ${error.message}`);
    if (failures.length > 0 && failures.length === started.length) {
      await this.close().catch(() => { /* expected: start already failed; teardown is best-effort */ });
      throw failures[0].error;
    }
    _registerActiveReadPool(this);
    return this;
  }

  // Bound ONE worker start with this.startTimeoutMs; never rejects — start() counts how many came up.
  // A worker that overran its deadline is torn down (its slot becomes respawnable) rather than left
  // wedged on a pending startPromise.
  _startWorker(worker) {
    const timeoutMs = _durationMs(this.startTimeoutMs, DEFAULT_START_TIMEOUT_MS);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (error = null) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({ worker, error });
      };
      if (timeoutMs > 0) {
        timer = setTimeout(() => { /* deadline-exempt: a one-shot boot backstop (unref'd, cleared the instant the worker settles), not a recovery/resume deadline; the handle owns exit/error settling */
          worker.close(1).catch(() => { /* expected: a worker that never came up has nothing to drain */ });
          finish(new Error(`read-pool worker#${worker.index} failed to start within ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      worker.start().then(() => finish(), (error) => finish(error instanceof Error ? error : new Error(String(error))));
    });
  }

  // Pick a worker for a request. Order: (1) a ready worker with nothing in flight, (2) a retired or
  // never-started worker (respawns on use) rather than queueing behind a busy serial one, (3) the least
  // loaded ready/starting worker. Interactive reads first try workers with no heavy op in flight (the
  // reserved capacity), then spill to the service workers; heavy classes use service workers only.
  _pickWorker(heavy, requestClass) {
    const load = (w) => Math.max(w.inFlight, w.dispatched);
    const tiers = (list) => {
      const idleReady = list.find((w) => w.ready && load(w) === 0);
      if (idleReady) return idleReady;
      const respawnable = list.find((w) => !w.ready && !w.startPromise && load(w) === 0);
      if (respawnable) return respawnable;
      let best = null;
      for (const w of list) if (!best || load(w) < load(best)) best = w;
      return best;
    };
    const service = this._serviceWorkers.filter((w) => w.isSelectable(requestClass));
    if (heavy) return tiers(service);
    const light = this._workers.filter((w) => w.heavyInFlight === 0 && w.isSelectable(requestClass));
    return tiers(light) || tiers(service);
  }

  // Identical in-flight interactive requests share the first caller's promise (Go singleflight).
  // A joined caller takes no class slot and touches no waiter state; its abort only detaches it.
  // the SAME leader/joiner path serves a service-class op that names an explicit
  // coalesceKey -- the wake-storm case.
  async request(op, payload = {}, options = {}) {
    const declaration = this._singleflightEnabled && options.singleflight !== false && op !== 'ping' ? getReadPoolOp(op) : null;
    // One payload walk per request: the estimate is bounded by the declared input cap (64 KiB only gates singleflight) and handed to _request.
    // a row-admitted op is NEVER walked or stringified on this thread -- its declared
    // admission is its row count, so there is nothing here to estimate (and no singleflight key).
    const estimatedBytes = declaration && declaration.admission !== 'rows'
      ? _estimatePayloadBytes(payload, Math.max(declaration.maxInputBytes, 64 * 1024))
      : undefined;
    const coalesceKey = options.coalesceKey ? String(options.coalesceKey) : '';
    const key = this._singleflightKeyFor(declaration, op, payload, options, coalesceKey, estimatedBytes);
    if (!key) return this._request(op, payload, options, estimatedBytes);
    const shared = this._singleflight.get(key);
    if (shared) {
      // a joiner inherits the leader's rejection (including the leader's abort or shorter timeout); the next identical call starts a fresh leader.
      this.singleflightHits++;
      if (shared.coalesced) this._logCoalescedJoin(shared, op, payload);
      // A joined caller is bounded by its own timeout and abort signal; neither touches the shared request.
      const signal = options.signal;
      if (signal?.aborted) throw _abortError(signal);
      const timeoutMs = _durationMs(options.timeoutMs, this.requestTimeoutMs);
      // AbortSignal.timeout owns the joiner's timer (unref'd, no setTimeout in lib/); listeners are removed in finally.
      const expiry = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
      let onAbort;
      let onExpiry;
      const bounds = new Promise((_, reject) => {
        if (signal) { onAbort = () => reject(_abortError(signal)); signal.addEventListener('abort', onAbort, { once: true }); }
        if (expiry) { onExpiry = () => reject(_expiredError(op)); expiry.addEventListener('abort', onExpiry, { once: true }); }
      });
      try { return await Promise.race([shared.flight, bounds]); } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
        if (onExpiry) expiry.removeEventListener('abort', onExpiry);
      }
    }
    // the entry lives as long as the leader's CLIENT promise; a timed-out leader's ghost may overlap a new leader.
    const flight = this._request(op, payload, options, estimatedBytes).finally(() => { if (this._singleflight.get(key)?.flight === flight) this._singleflight.delete(key); });
    // `origin` is a caller hint (which entry family issued this), never authority: it is read for
    // the coalesce trace only, so a joiner's differing origin cannot split the flight.
    this._singleflight.set(key, {
      flight,
      key: coalesceKey,
      coalesced: Boolean(coalesceKey) && key.startsWith('service|'),
      origin: String(payload?.origin || 'unknown').slice(0, 48),
    });
    return flight;
  }

  // '' means "this request must not be coalesced" (the historical default).
  _singleflightKeyFor(declaration, op, payload, options, coalesceKey, estimatedBytes) {
    if (!declaration || this._closed) return '';
    const requestClass = this._resolveRequestClass(declaration, options);
    if (requestClass === 'interactive') {
      return estimatedBytes <= 64 * 1024
        ? singleflightKey('interactive', this._opSignature(op, payload), payload, {
            priority: options.priority === 'low' ? 'low' : '',
            coalesceKey,
          })
        : '';
    }
    // a service-class op coalesces only when the caller names a key, and the key carries
    // the caller's own answer-shaping discriminator (session id plus, for resolveSessionFiles,
    // the project entry and the availability requirement) INSTEAD of the payload text -- the
    // storm's payloads differ only by caller hints (`origin`), which must not split the flight.
    if (requestClass === 'service' && declaration.class === 'service' && coalesceKey) {
      return `service|${this._opSignature(op, payload)}|${coalesceKey}`;
    }
    return '';
  }

  // One line per service key per 10 s naming the leader's and this joiner's origin,
  // so the next storm answers "which entry family produced the fan-out" from the log alone.
  _logCoalescedJoin(shared, op, payload) {
    const now = Date.now();
    if (now - (this._lastCoalesceLogAt.get(shared.key) || 0) < COALESCE_LOG_INTERVAL_MS) return;
    this._lastCoalesceLogAt.set(shared.key, now);
    if (this._lastCoalesceLogAt.size > COALESCE_LOG_KEY_LIMIT) {
      const excess = this._lastCoalesceLogAt.size - COALESCE_LOG_KEY_LIMIT;
      let dropped = 0;
      for (const key of this._lastCoalesceLogAt.keys()) {
        if (key === shared.key) continue;
        this._lastCoalesceLogAt.delete(key);
        dropped += 1;
        if (dropped >= excess) break;
      }
    }
    const joinerOrigin = String(payload?.origin || 'unknown').slice(0, 48);
    this._logLifecycle(`[read-pool] coalesced op=${op} key=${shared.key} leaderOrigin=${shared.origin} joinerOrigin=${joinerOrigin}`);
  }

  _resolveRequestClass(declaration, options) {
    const requested = REQUEST_CLASSES.has(options.requestClass) ? options.requestClass : options.heavy === true ? 'service' : options.heavy === false ? 'interactive' : declaration.class;
    return resolveReadPoolClass(declaration, requested);
  }

  async _request(op, payload = {}, options = {}, estimatedBytes) {
    if (this._closed) throw new Error('read pool is closed');
    if (!op) throw new Error('read pool request requires op');
    if (options.signal?.aborted) throw _abortError(options.signal);
    const enqueuedAt = Date.now();
    // The test-only abort op is accepted ONLY while CTM_READ_POOL_TEST_OPS=1.
    const declaration = getReadPoolOp(op, payload) || getTestOpDeclaration(op);
    if (!declaration) throw getUndeclaredReadPoolOpError(op);
    // Refuse a quarantined op signature BEFORE any dispatch (class-slot
    // acquisition, worker selection, postMessage) — a signature that OOM'd two workers in a
    // row must not get a third shot until the cooldown clears.
    const signature = this._opSignature(op, payload);
    const quarantineError = this._checkOpQuarantine(op, signature);
    if (quarantineError) throw quarantineError;
    // an op that declares row admission is bounded by its ROW COUNT and is never walked
    // or stringified here (`_estimatePayloadBytes` is not called at all). `rowsOf` is a declared
    // property read -- for the session-list frame it is `envelope.sessions.length`, whose >20 000
    // walk nodes are exactly what made the bounded walk fall through to JSON.stringify on the
    // calling thread. A missing/non-array row collection yields Infinity and is therefore refused.
    const rowAdmitted = declaration.admission === 'rows';
    if (rowAdmitted) {
      const rows = declaration.rowsOf(payload);
      if (!(rows <= declaration.maxRows)) {
        const error = new Error(`read-pool input exceeds declared row bound: ${op}`);
        error.code = 'CTM_READ_POOL_INPUT_TOO_LARGE';
        error.maxRows = declaration.maxRows;
        error.rows = rows;
        throw error;
      }
    }
    // Row-admitted input has no byte measurement (nothing walked it): `undefined` is deliberate and
    // every consumer coerces it (lib/read-pool-worker-handle.js reads `Number(lifecycle.inputBytes) || 0`).
    let inputBytes = estimatedBytes;
    if (!rowAdmitted) {
      inputBytes = estimatedBytes ?? _estimatePayloadBytes(payload, declaration.maxInputBytes);
      if (inputBytes > declaration.maxInputBytes) {
        const error = new Error(`read-pool input exceeds declared byte bound: ${op}`);
        error.code = 'CTM_READ_POOL_INPUT_TOO_LARGE';
        error.maxInputBytes = declaration.maxInputBytes;
        error.inputBytes = inputBytes;
        throw error;
      }
    }
    const timeoutMs = _durationMs(options.timeoutMs, this.requestTimeoutMs);
    const requestClass = this._resolveRequestClass(declaration, options);
    const heavy = requestClass !== 'interactive';
    // The configured timeout is a total deadline, including class-lane waiting.
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
    const lifecycle = {
      deadline,
      heavy,
      priority: options.priority,
      requestClass,
      coalesceKey: options.coalesceKey,
      inputBytes,
      maxOutputBytes: declaration.maxOutputBytes,
      signature,
      signal: options.signal,
      enqueuedAt,
    };
    const ghostRetirement = this._retireOverdueGhosts();
    if (ghostRetirement) await ghostRetirement;
    // An isolation:'process' op runs in the bulk-read CHILD whatever its class, BEFORE
    // class-slot admission, so batch load-shedding (_pauseBatch) can never pause it. When the child
    // is unavailable (flag 0 / disabled / circuit open) it falls through to today's thread route.
    if (shouldIsolate(declaration, this)) return requestIsolated(this, op, payload, declaration, { timeoutMs, inputBytes, coalesceKey: options.coalesceKey, signal: options.signal, signature });
    if (declaration.isolation === 'process') noteIsolationUnavailable(op, this);
    await this._acquireClassSlot(requestClass, deadline, op, options.signal, declaration.expectedMs, options.coalesceKey ? String(options.coalesceKey) : '', options.priority, declaration.maxInFlight);
    // a request that won its class slot is dispatched with at least its declared service
    // budget, so a stall of this (caller's) main loop after admission is not charged to work that
    // has not started. A genuine queue wait already failed inside _acquireClassSlot. The extended
    // deadline is the one the handle and the worker check from here on.
    const admittedAt = Date.now();
    const remainingTimeoutMs = deadline > 0
      ? Math.max(deadline - admittedAt, declaration.expectedMs || 0)
      : timeoutMs;
    const dispatchDeadline = deadline > 0 ? admittedAt + remainingTimeoutMs : 0;
    const stalledMs = deadline > 0 ? Math.max(0, admittedAt - deadline) : 0;
    if (deadline > 0 && remainingTimeoutMs <= 0) {
      this._releaseClassSlot(requestClass, op);
      const error = _expiredError(op);
      error.stalledMs = stalledMs;
      this._recordRefusal({ op, requestClass, reason: 'expired', error, stalledMs });
      throw error;
    }
    if (deadline > 0 && deadline - admittedAt < (declaration.expectedMs || 0)) {
      this._logLifecycle(`[read-pool] dispatch past caller deadline op=${op} class=${requestClass} stalledMs=${stalledMs}`);
    }
    if (options.signal?.aborted) {
      this._releaseClassSlot(requestClass, op);
      throw _abortError(options.signal);
    }
    if (requestClass === 'batch' && this._bulkService) {
      let released = false;
      const release = () => { if (released) return; released = true; this._releaseClassSlot(requestClass, op); };
      return await requestIsolated(this, op, payload, declaration, {
        timeoutMs: remainingTimeoutMs, inputBytes, coalesceKey: options.coalesceKey, signal: options.signal, release,
      });
    }
    const worker = this._pickWorker(heavy, requestClass);
    if (!worker) {
      this._releaseClassSlot(requestClass, op);
      throw this._recordQueueFull(requestClass, op, 'worker queues are full');
    }
    if (heavy) worker.heavyInFlight++;
    worker.dispatched++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      worker.dispatched = Math.max(0, worker.dispatched - 1);
      if (heavy) worker.heavyInFlight = Math.max(0, worker.heavyInFlight - 1);
      this._releaseClassSlot(requestClass, op);
    };
    const result = await worker.request(op, payload, remainingTimeoutMs, { ...lifecycle, deadline: dispatchDeadline, onComplete: release });
    // A completed request (even one whose result later fails a byte-bound check) proves this
    // signature did NOT kill the worker — clear its memory-death streak.
    if (this._opQuarantineEnabled && signature) this._opMemoryDeaths.delete(signature);
    return result;
  }

  // "Coarse args identity" for the op-signature quarantine: cheap, stable fields that identify what a call is
  // actually reading, without hashing the full payload. sessionIds/sourceIds are sorted so a
  // chunk's signature doesn't depend on incidental ordering.
  _opSignature(op, payload) {
    const p = payload && typeof payload === 'object' ? payload : {};
    const coarse = p.sessionId || p.canonicalSessionId || p.ctmSessionId
      || (Array.isArray(p.sessionIds) && p.sessionIds.length > 0 && [...p.sessionIds].sort().join(','))
      || (Array.isArray(p.sourceIds) && p.sourceIds.length > 0 && [...p.sourceIds].sort().join(','))
      || '';
    return coarse ? `${op}:${coarse}` : String(op || '');
  }

  _recordMemoryLimitDeath(occupiedEntries) {
    if (!this._opQuarantineEnabled) return;
    for (const occupied of occupiedEntries || []) {
      const signature = occupied?.signature;
      if (!signature) continue;
      const count = (this._opMemoryDeaths.get(signature) || 0) + 1;
      this._opMemoryDeaths.set(signature, count);
      if (count < this._opQuarantineThreshold) continue;
      const until = Date.now() + this._opQuarantineCooldownMs;
      this._opQuarantined.set(signature, { until, deaths: count, op: occupied.op });
      this.logger?.error?.(
        `[read-pool] op signature quarantined after ${count} memory-limit worker death(s): `
        + `${signature} (cooldown ${this._opQuarantineCooldownMs}ms)`
      );
    }
  }

  _checkOpQuarantine(op, signature) {
    if (!this._opQuarantineEnabled) return null;
    const state = this._opQuarantined.get(signature);
    if (!state) return null;
    if (Date.now() >= state.until) {
      this._opQuarantined.delete(signature);
      this._opMemoryDeaths.delete(signature);
      return null;
    }
    const error = new Error(`read-pool op quarantined after repeated memory-limit deaths: ${op}`);
    error.code = 'CTM_READ_POOL_OP_QUARANTINED';
    error.retryAfterMs = Math.max(0, state.until - Date.now());
    return error;
  }

  poolHasCapacity(requestClass = 'interactive') {
    if (!REQUEST_CLASSES.has(requestClass)) return false;
    const max = this._maxConcurrency(requestClass);
    return max > 0
      && (requestClass === 'interactive' && !this._waitBudgetEnabled ? this._inFlightByClass.interactive : 0) + this._waitersByClass[requestClass].length < this.queueCapacities[requestClass];
  }

  setHostPressure(value) {
    const state = value && typeof value === 'object' ? value : null;
    this._hostPressure = Math.max(0, Math.min(1, Number(state?.hostPressure ?? value) || 0));
    this._pressureShedding = this._loadSheddingEnabled
      && (state ? state.shedding === true : this._hostPressure >= 0.7);
    this._pauseBatch = this._loadSheddingEnabled
      && (state ? state.pauseBatch === true : this._hostPressure >= 0.9);
    const tokenGeneration = Math.max(0, Number(state?.batchTokenGeneration) || 0);
    if (state?.allowBatchSlice === true
      && (tokenGeneration === 0 || tokenGeneration > this._lastBatchTokenGeneration)) {
      this._batchSliceTokens = 1;
      if (tokenGeneration > 0) this._lastBatchTokenGeneration = tokenGeneration;
    } else if (!this._pauseBatch) {
      this._batchSliceTokens = 0;
    }
    if (this._pauseBatch && this._batchSliceTokens === 0) {
      for (const waiter of this._waitersByClass.batch.splice(0)) {
        if (!waiter.active) continue;
        waiter.active = false;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (waiter.abortHandler) waiter.signal?.removeEventListener?.('abort', waiter.abortHandler);
        waiter.reject(this._recordQueueFull('batch', waiter.op, 'admission is paused'));
      }
    }
    this._drainClassWaiters();
    return {
      hostPressure: this._hostPressure,
      shedding: this._pressureShedding,
      pauseBatch: this._pauseBatch,
      batchSliceTokens: this._batchSliceTokens,
    };
  }

  setPressure(value) { return this.setHostPressure(value); }

  async recycleReadonlyConnections(reason = 'wal-escalation') {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 500);
      timer.unref?.();
    });
    // Only a slot with an isolate can hold a read connection; a retired / never-started slot is
    // already in a reader gap.
    const live = this._workers.filter((worker) => worker.isLive);
    const results = await Promise.all(live.map((worker) => worker.requestReadonlyRecycle(reason)));
    return { requested: live.length, recycled: results.filter(Boolean).length, skippedNoIsolate: this._workers.length - live.length };
  }

  // `idleMs`: when set, only workers idle (no completed op) at least this long
  // are candidates. Reasons other than 'ghost-timeout' also enforce a 60 s
  // min-idle floor and a 5 min minimum lifetime -- the pressure path can no longer
  // retire-and-respawn a worker every 30 s. The standing timer passes 10 min.
  async retireIdleWorkers(options = {}) {
    const minimumKeep = Math.min(
      this._workers.length,
      this._reservedInteractiveWorkers + (this._serviceWorkers.length > 0 ? 1 : 0),
    );
    const keep = Math.max(minimumKeep, Math.trunc(Number(options.keep) || minimumKeep));
    const ready = this._workers.filter((worker) => worker.ready);
    // Reserved interactive workers are never reclamation candidates. Retire
    // only idle service workers and preserve one so non-batch service reads do
    // not become permanently unavailable until the next process restart.
    const readyService = this._serviceWorkers.filter((worker) => worker.ready);
    const retireLimit = Math.min(
      Math.max(0, ready.length - keep),
      Math.max(0, readyService.length - 1),
    );
    const reason = String(options.reason || 'capacity-pressure');
    const floorsApply = reason !== 'ghost-timeout'; // ghost-timeout is a stuck op, not reclamation
    const idleMs = floorsApply ? Math.max(RETIRE_MIN_IDLE_MS, Number(options.idleMs) || 0) : Math.max(0, Number(options.idleMs) || 0);
    const now = Date.now();
    const idleOk = readyService.filter((worker) => worker.inFlight === 0 && (now - (worker.lastActiveAt || 0)) >= idleMs);
    const mature = floorsApply ? idleOk.filter((worker) => (now - (worker.startedAt || 0)) >= RETIRE_MIN_LIFETIME_MS) : idleOk;
    const candidates = mature.slice(0, retireLimit), skippedBusy = readyService.length - idleOk.length, skippedYoung = idleOk.length - mature.length;
    this._retireSkippedYoung += skippedYoung; this._retireSkippedBusy += skippedBusy;
    const retiring = candidates.filter((worker) => worker.beginRetirement());
    // capture the retiring isolates' own last-known heapUsed BEFORE close()
    // zeroes it -- the reclaim threshold is 50% of the RETIRED heap, never the
    // main thread's, or a 20 MB worker could never clear a ~60 MB bar and the
    // retireNoReclaim flag would latch true on every retirement.
    const retiredHeapUsedBefore = retiring.reduce((sum, worker) => sum + (Number(worker.memory?.heapUsed) || 0), 0);
    for (const worker of retiring) {
      await worker.requestReadonlyRecycle(String(options.reason || 'capacity-pressure'));
      await worker.close(this.closeTimeoutMs).catch(() => {});
      this._retiredWorkers += 1;
      this._logLifecycle(`[read-pool] retired worker#${worker.index} reason=${String(options.reason || 'capacity-pressure')} live=${this.liveSize}`);
    }
    if (retiring.length > 0) this._drainClassWaiters();
    // Fires for BOTH callers of this function -- the pressure-time call inside
    // server.js's _trimMemoryPressureCaches and this class's own standing idle-retire timer
    // above -- so a single hook covers every retirement path, never one per call site. Silent
    // on zero real retirements (a no-op sweep is not reclaim evidence).
    if (retiring.length > 0 && this._onWorkerRetired) {
      try { this._onWorkerRetired({ count: retiring.length, heapUsedBefore: retiredHeapUsedBefore }); } catch { /* expected: a broken reclaim hook must not fail the retirement it is only observing */ }
    }
    return { requested: candidates.length, retired: retiring.length, keep, skippedYoung, skippedBusy };
  }

  _physicalRunning() {
    const running = { interactive: 0, service: 0, batch: 0 };
    for (const worker of this._workers) {
      for (const requestClass of Object.keys(running)) running[requestClass] += worker.classInFlight[requestClass];
    }
    return running;
  }

  // { [op]: { inFlight, maxInFlight } } for every op that declares a finite cap (a
  // saturated op must read { inFlight: 2, maxInFlight: 2 } and then { inFlight: 0, ... }) plus
  // every op that currently holds work. Ops that declare no cap report maxInFlight: null.
  _perOpStatus() {
    const ops = new Set();
    for (const [op, declaration] of Object.entries(READ_POOL_OPS)) {
      if (Number.isFinite(declaration.maxInFlight) && declaration.maxInFlight >= 1) ops.add(op);
    }
    for (const [op, count] of this._inFlightByOp) if (count > 0) ops.add(op);
    const perOp = {};
    for (const op of ops) {
      const declared = READ_POOL_OPS[op];
      perOp[op] = {
        inFlight: this._inFlightByOp.get(op) || 0,
        maxInFlight: Number.isFinite(declared?.maxInFlight) && declared.maxInFlight >= 1 ? declared.maxInFlight : null,
      };
    }
    return perOp;
  }

  // Read-only observation of the
  // response messages the worker handle already consumes. The worker stamps each response with
  // `perf = { op, cpuUserUs, cpuSystemUs, heapDeltaBytes, externalDeltaBytes }`; this listener
  // keeps the per-op CPU totals and the top-20 heap deltas. It runs on the SAME event as the
  // handle's own response accounting (so counts track responseByOp, modulo a response that
  // arrives after its caller gave up -- the handle has already dropped that requestId, and this
  // listener counts it because the op really did run), touches nothing the handle owns, and
  // adds one symbol property per native worker. Attached from the ready/respawn hooks, since the
  // handle creates (and replaces, on respawn) the native worker internally.
  _attachOpPerfTap(handle) {
    if (!_perfAttributionOn()) return;
    const native = handle?.worker;
    if (!native || typeof native.on !== 'function' || native[_PERF_TAP] === true) return;
    try {
      native[_PERF_TAP] = true;
      native.on('message', (msg) => this._recordOpPerf(msg));
    } catch { /* expected: a worker torn down mid-attach has no responses left to attribute; the respawn re-attaches */ }
  }

  _recordOpPerf(msg) {
    if (!_perfAttributionOn()) return;
    const perf = msg && msg.type === 'response' ? msg.perf : null;
    if (!perf || typeof perf !== 'object') return;
    const op = String(perf.op || 'unknown');
    const totals = this._cpuByOp.get(op) || { count: 0, userUs: 0, systemUs: 0 };
    totals.count += 1;
    // Clamp negatives away: a µs delta cannot be negative, and a clock read that somehow is
    // must not subtract from the op's own total.
    totals.userUs += Math.max(0, Number(perf.cpuUserUs) || 0);
    totals.systemUs += Math.max(0, Number(perf.cpuSystemUs) || 0);
    this._cpuByOp.set(op, totals);
    const heapDeltaBytes = Number(perf.heapDeltaBytes) || 0;
    const externalDeltaBytes = Number(perf.externalDeltaBytes) || 0;
    if (heapDeltaBytes === 0 && externalDeltaBytes === 0) return;
    this._pushHeapDelta({ op, heapDeltaBytes, externalDeltaBytes, at: Date.now() });
  }

  // Bounded top-20 by heapDeltaBytes+externalDeltaBytes descending; while full, an entry that
  // does not beat the smallest is dropped (no allocation, no sort). Keeps the sign of both
  // deltas -- a GC-heavy or buffer-releasing op is a negative row, which is information too.
  _pushHeapDelta(entry) {
    const weight = (row) => row.heapDeltaBytes + row.externalDeltaBytes;
    if (this._heapTopDeltas.length < PERF_HEAP_TOP_LIMIT) {
      this._heapTopDeltas.push(entry);
      this._heapTopDeltas.sort((a, b) => weight(b) - weight(a));
      return;
    }
    if (weight(entry) <= weight(this._heapTopDeltas[this._heapTopDeltas.length - 1])) return;
    this._heapTopDeltas[this._heapTopDeltas.length - 1] = entry;
    this._heapTopDeltas.sort((a, b) => weight(b) - weight(a));
  }

  _cpuByOpStatus() {
    if (!_perfAttributionOn()) return {};
    const out = {};
    for (const [op, totals] of this._cpuByOp) {
      out[op] = {
        count: totals.count,
        userMs: Math.round((totals.userUs / 1000) * 10) / 10,
        systemMs: Math.round((totals.systemUs / 1000) * 10) / 10,
      };
    }
    return out;
  }

  _heapTopDeltasStatus() {
    if (!_perfAttributionOn()) return [];
    return this._heapTopDeltas.map((row) => ({ ...row }));
  }

  getStatus() {
    const responseByOp = {};
    const responseByReason = {};
    for (const worker of this._workers) {
      for (const [op, totals] of worker.responseByOp) {
        const aggregate = responseByOp[op] || { count: 0, bytes: 0, peakBytes: 0 };
        aggregate.count += totals.count;
        aggregate.bytes += totals.bytes;
        aggregate.peakBytes = Math.max(aggregate.peakBytes, totals.peakBytes);
        responseByOp[op] = aggregate;
      }
      for (const [reason, totals] of worker.responseByReason) {
        const aggregate = responseByReason[reason] || { count: 0, bytes: 0, peakBytes: 0 };
        aggregate.count += totals.count;
        aggregate.bytes += totals.bytes;
        aggregate.peakBytes = Math.max(aggregate.peakBytes, totals.peakBytes);
        responseByReason[reason] = aggregate;
      }
    }
    // `size` reports LIVE (non-retired) workers -- with no retirements yet (the common
    // case, and every existing caller of this field) it equals the configured pool size, so
    // this is additive rather than a behavior change for anyone not retiring workers.
    const retiredListed = this._workers.filter((w) => w.retired).length;
    return {
      size: this._workers.length - retiredListed,
      retiredListed,
      closed: this._closed,
      maxHeavy: this._maxServiceLive(),
      configuredMaxHeavy: this._maxService,
      configuredMaxBatch: this._maxBatch,
      reservedInteractiveWorkers: this._reservedInteractiveWorkers,
      heavyInFlight: this._inFlightByClass.service + this._inFlightByClass.batch,
      heavyWaiting: this._waitersByClass.service.length + this._waitersByClass.batch.length,
      queueCapacities: { ...this.queueCapacities },
      queueDepths: Object.fromEntries([...REQUEST_CLASSES].map((requestClass) => [requestClass,
        this._inFlightByClass[requestClass] + this._waitersByClass[requestClass].length])),
      queueWaiting: Object.fromEntries([...REQUEST_CLASSES].map((requestClass) => [requestClass, this._waitersByClass[requestClass].length])),
      queueFull: { ...this._queueFullCounts },
      singleflightHits: this.singleflightHits,
      // the per-op bulkhead, truthfully. One row per op that declares a cap (so a
      // saturated cap reads { inFlight: 2, maxInFlight: 2 } and later { inFlight: 0, ... }) or
      // that currently holds work; maxInFlight is null for an op that declares none.
      perOp: this._perOpStatus(),
      classInFlight: { ...this._inFlightByClass },
      classConcurrency: {
        interactive: this._maxConcurrency('interactive'),
        service: this._maxConcurrency('service'),
        batch: this._maxConcurrency('batch'),
      },
      hostPressure: this._hostPressure,
      shedding: this._pressureShedding,
      pauseBatch: this._pauseBatch,
      batchSliceTokens: this._batchSliceTokens,
      retiredWorkers: this._retiredWorkers,
      liveSize: this.liveSize,
      respawns: this._respawns,
      retireSkippedYoung: this._retireSkippedYoung, retireSkippedBusy: this._retireSkippedBusy, // floor-protection totals
      // Respawn-cost stats over the bounded _respawnLog ring -- all 0 before
      // the first respawn. p50 is the ring's median ms, last the newest entry's ms, max the worst.
      respawnMs: this._respawnMsStats(),
      respawnsLast10Min: this._respawnLog.filter((entry) => entry.at >= Date.now() - 600_000).length,
      ghostRetirements: this._ghostRetirements,
      ghostTerminations: this._ghostTerminations,
      ghosts: this._workers.reduce((total, w) => total + w.ghosts, 0),
      classRunning: this._physicalRunning(),
      classWaiting: {
        interactive: this._waitersByClass.interactive.length,
        service: this._waitersByClass.service.length,
        batch: this._waitersByClass.batch.length,
      },
      lastEmptyAgeMs: {
        interactive: this._waitersByClass.interactive.length === 0 ? 0 : Date.now() - this._lastEmptyAt.interactive,
      },
      sojournMs: Object.fromEntries(Object.entries(this._sojournMs).map(([c, h]) => [c, _cloneHistogram(h)])),
      serviceMs: Object.fromEntries(Object.entries(this._serviceMs).map(([c, h]) => [c, _cloneHistogram(h)])),
      lastRefusals: [...this._lastRefusals],
      opQuarantine: {
        enabled: this._opQuarantineEnabled,
        quarantinedCount: this._opQuarantined.size,
        quarantined: [...this._opQuarantined.entries()].map(([signature, state]) => ({
          signature, op: state.op, deaths: state.deaths, retryAfterMs: Math.max(0, state.until - Date.now()),
        })),
      },
      bulkService: this._bulkService?.getStatus?.() || null,
      oldestDebtAgeMs: Math.max(0, ...this._waitersByClass.batch
        .filter((waiter) => waiter.active)
        .map((waiter) => Date.now() - waiter.enqueuedAt)),
      resourceLimits: { ...this.resourceLimits },
      // The main-thread JSON.stringify size-estimate fallback totals.
      estimate: { ..._estimateStats },
      workers: this._workers.map((w) => {
        // What this worker is running RIGHT NOW, so a memory step can be
        // read against the work in flight. Same "oldest occupied" helper buildRefusalSnapshot uses.
        const current = oldestOccupied(w.occupied);
        return {
          currentOp: current ? current.op : null,
          currentOpAgeMs: current ? Date.now() - current.startedAt : 0,
          occupiedCount: w.occupied.size,
          ready: w.ready,
          retiring: w.retiring,
          closing: w.closing,
          idleMs: Date.now() - w.lastActiveAt,
          retired: w.retired,
          retiredAt: w.retiredAt,
          inFlight: w.inFlight,
          heavyInFlight: w.heavyInFlight,
          responseCount: w.responseCount,
          responseBytes: w.responseBytes,
          peakResponseBytes: w.peakResponseBytes,
          inputCount: w.inputCount,
          inputBytes: w.inputBytes,
          peakInputBytes: w.peakInputBytes,
          memory: { ...w.memory },
          heapStatistics: w.heapStatistics,
          openConnections: w.openConnections,
          connection: w.connection,
          currentOpBytes: w.currentOpBytes,
          errors: { ...w.errors },
        };
      }),
      inFlight: this._workers.reduce((s, w) => s + w.inFlight, 0),
      responseCount: this._workers.reduce((s, w) => s + w.responseCount, 0),
      responseBytes: this._workers.reduce((s, w) => s + w.responseBytes, 0),
      peakResponseBytes: this._workers.reduce((peak, w) => Math.max(peak, w.peakResponseBytes), 0),
      inputCount: this._workers.reduce((sum, w) => sum + w.inputCount, 0),
      inputBytes: this._workers.reduce((sum, w) => sum + w.inputBytes, 0),
      peakInputBytes: this._workers.reduce((peak, w) => Math.max(peak, w.peakInputBytes), 0),
      responseByOp,
      responseByReason,
      // Per-op CPU (ms, 0.1 precision) beside responseByOp -- same op key,
      // same response event -- and the bounded top-20 heap deltas. Empty when
      // CTM_PERF_ATTRIBUTION=0.
      cpuByOp: this._cpuByOpStatus(),
      heapTopDeltas: this._heapTopDeltasStatus(),
    };
  }

  async close() {
    if (this._closed) return { ok: true, alreadyClosed: true };
    this._closed = true;
    if (this._idleRetireTimer) { clearInterval(this._idleRetireTimer); this._idleRetireTimer = null; }
    _unregisterActiveReadPool(this);
    for (const requestClass of REQUEST_CLASSES) {
      for (const waiter of this._waitersByClass[requestClass].splice(0)) {
        if (!waiter.active) continue;
        waiter.active = false;
        if (waiter.timer) clearTimeout(waiter.timer);
        if (waiter.abortHandler) waiter.signal?.removeEventListener?.('abort', waiter.abortHandler);
        waiter.reject(new Error('read pool is closed'));
      }
    }
    await Promise.all(this._workers.map((w) => w.close(this.closeTimeoutMs).catch(() => {})));
    await this._bulkService?.close?.().catch(() => {});
    return { ok: true };
  }
}

function createReadPoolClient(options = {}) {
  return new CtmReadPoolClient(options);
}

module.exports = {
  CtmReadPoolClient,
  createReadPoolClient,
  estimatePayloadBytes: _estimatePayloadBytes,
  // A copy of the size-estimate fallback counters.
  estimateStats,
  _decodeFramedJsonForTests: _decodeFramedJson,
  _normalizeWorkerErrorForTests: _normalizeWorkerError,
  _histogramEdgesForTests: () => HISTOGRAM_EDGES_MS,
  _perWorkerBoundForTests: _perWorkerBound,
  requestOnActiveReadPool,
};
