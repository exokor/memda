'use strict';

const { Worker } = require('node:worker_threads');
const { encodeTransferPayload } = require('./worker-payload-transfer');
const { isWorkerMemoryLimitError } = require('./worker-memory-limit');
const { decodeFramedJson: _decodeFramedJson } = require('./framed-json-codec');
const { countGhosts, findOverdueGhost, ghostSpanMs } = require('./read-pool-telemetry');
const { _payloadSizeHint, _summarizePayload } = require('./read-pool-payload-summary');
const { captureHistoryReaderContext } = require('./read-pool-history-context');
const { testOpsEnabled } = require('./read-pool-breadcrumb');
const { workerOptions } = require('@memda/shared/worker-heap-options');

// Lazy perf-tracker (see db-owner-worker-client.js). Some read-pool ops send large object-array
// payloads (e.g. a paged response's base rows and stream events) — the structured
// clone of those serializes synchronously on main inside postMessage with no open span, surfacing
// as an unattributed `(unknown)` CPU burn. Wrapping the call site names it.
let _perfTracker = null;
function _perf() {
  if (_perfTracker === null) {
    try { _perfTracker = require('./perf-tracker'); }
    catch { _perfTracker = false; }
  }
  return _perfTracker || null;
}
// a retired worker's isolate is gone -- frozen so a
// caller cannot accidentally mutate what is meant to read as "this worker holds nothing".
const ZERO_MEMORY = Object.freeze({ heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0, rss: 0 });
const LARGE_PLAIN_RESULT_BYTES = 256 * 1024;
// Ops whose (large) input payload crosses as a transferred buffer instead of a structured clone.
// Empty since the session-messages page/full response ops were retired (contract v4 reads rows in
// the worker); the transfer mechanism stays for the next op that needs it.
const TRANSFER_INPUT_OPS = new Set([]);

// `serializeSessionListPayload`
// clones the whole session-list payload — the row objects AND the base's full payload string — on the
// main thread inside `postMessage`, so the cost is invisible until it blocks the loop. When that post
// is slow, record its shape (row count + base.full length) next to the duration, so the split
// between "the rows" and "the base string" comes from a real number. One line per slow post; the
// 150 ms floor is the same one perf-tracker's freeze-probe uses.
const SLOW_SERIALIZE_POST_MS = 150;
function _logSlowSessionListPost(logger, op, payload, postMs) {
  if (op !== 'serializeSessionListPayload' || !(Number(postMs) >= SLOW_SERIALIZE_POST_MS)) return;
  let rows = 0;
  let baseFullChars = 0;
  // Read the two shape numbers independently: a payload that traps on one half must still
  // report the other, and neither may break the send it is describing.
  try { rows = Array.isArray(payload?.envelope?.sessions) ? payload.envelope.sessions.length : 0; } catch { /* expected: a malformed payload must not break the send it is describing */ }
  try { baseFullChars = payload?.base?.full ? String(payload.base.full).length : 0; } catch { /* expected: ditto — the base string is measured on its own */ }
  try {
    logger?.warn?.(`[read-pool] serializeSessionListPayload post ${Math.round(Number(postMs))}ms rows=${rows} baseFullChars=${baseFullChars}`);
  } catch { /* expected: a broken logger must not fail a post that already succeeded */ }
}

function createPoolWorkerClass({
  DEFAULT_REQUEST_TIMEOUT_MS,
  REQUEST_CLASSES,
  ISOLATE_INTERACTIVE,
  _perWorkerBound,
  _expiredError,
  _queueFullError,
  _abortError,
  _normalizeWorkerError,
}) {
  // One worker_thread + its in-flight bookkeeping. Lazily (re)spawned on first use
  // and respawned transparently after a crash so a single bad parse can't take the
  // pool down permanently.
  class _PoolWorker {
    // Immutable bootstrap identity for this handle, captured ONCE from opts (see
    // lib/read-pool-history-context.js) and handed to every native Worker this handle
    // spawns. Private so no public lookalike property can hold authority, and so the
    // same captured value survives close/retirement and the lazy respawn in start().
    #historyReaderContext;

    constructor(opts) {
      this.#historyReaderContext = captureHistoryReaderContext(opts.historyReaderContext);
      this.workerPath = opts.workerPath;
      this.index = Number.isInteger(opts.index) ? opts.index : -1;
      this.logger = opts.logger || console;
      // Absolute breadcrumb file path for this worker ('' = feature off). Handed to the
      // native Worker as workerData on every spawn, including the lazy respawn after retirement.
      this.breadcrumbPath = typeof opts.breadcrumbPath === 'string' ? opts.breadcrumbPath : '';
      this.worker = null;
      this.ready = false;
      this.retiring = false;
      this.closing = false;
      this.startPromise = null;
      this.pending = new Map(); // requestId -> client promise state
      this.occupied = new Map(); // requestId -> physical worker work; retained after client timeout until the worker answers (physical occupancy)
      this.nextRequestId = 1;
      this.heavyInFlight = 0; // heavy ops currently running on THIS worker
      this.warnedLargeReceiveOps = new Set();
      this.responseCount = 0;
      this.responseBytes = 0;
      this.peakResponseBytes = 0;
      this.responseByOp = new Map();
      this.responseByReason = new Map();
      this.inputCount = 0;
      this.inputBytes = 0;
      this.peakInputBytes = 0;
      this.memory = { heapUsed: 0, heapTotal: 0, external: 0, arrayBuffers: 0, rss: 0 };
      this.heapStatistics = null;
      this.openConnections = 0;
      this.connection = null;
      this.currentOpBytes = 0;
      this.errors = { total: 0, unique: 0, dropped: 0, top: [], expectedTotal: 0, expected: [] };
      this.resourceLimits = opts.resourceLimits || {};
      this.queueCapacities = opts.queueCapacities;
      this.queueCapacityFor = typeof opts.queueCapacityFor === 'function' ? opts.queueCapacityFor : (c) => this.queueCapacities[c];
      this.poolLiveSize = typeof opts.liveSize === 'function' ? opts.liveSize : () => 1;
      this.classInFlight = { interactive: 0, service: 0, batch: 0 };
      // Called with the in-flight `occupied` entries (each carrying the request's op
      // signature) when this worker dies from a memory-limit error, so the pool can quarantine
      // op signatures that repeatedly OOM a worker. Never fires for a plain crash/exit.
      this.onMemoryLimitDeath = typeof opts.onMemoryLimitDeath === 'function' ? opts.onMemoryLimitDeath : null;
      // Pool-side observers (refusal snapshots, timing histograms, respawn count).
      this.onRefusal = typeof opts.onRefusal === 'function' ? opts.onRefusal : null;
      this.onRespawn = typeof opts.onRespawn === 'function' ? opts.onRespawn : null;
      // Called once the worker is ready again so the pool re-evaluates waiters under the new live caps.
      this.onReady = typeof opts.onReady === 'function' ? opts.onReady : null;
      // Requests the pool has picked this worker for but that are not yet occupied (start/respawn gap).
      this.dispatched = 0;
      this.onTiming = typeof opts.onTiming === 'function' ? opts.onTiming : null;
      // Called when a ghost op (client gave up, worker still running) overran 2x its deadline and the worker was terminated.
      this.onGhostRetire = typeof opts.onGhostRetire === 'function' ? opts.onGhostRetire : null;
      this.onGhostTerminate = typeof opts.onGhostTerminate === 'function' ? opts.onGhostTerminate : null;
      this.ghostFallbackSpanMs = Math.max(1, Number(opts.ghostFallbackSpanMs) || DEFAULT_REQUEST_TIMEOUT_MS);
      this.ghostTerminateFloorMs = Math.max(0, Number.isFinite(Number(opts.ghostTerminateFloorMs)) ? Number(opts.ghostTerminateFloorMs) : 60_000);
      this.recycleWaiters = new Map();
      this.nextRecycleRequestId = 1;
      // set once close() has torn the physical worker down (full pool shutdown or
      // retireIdleWorkers). A retired worker's telemetry is a dead isolate's last known
      // values, not live memory -- see _mergeTelemetry's guard and getStatus() below.
      this.retired = false;
      this.retiredAt = null;
      // Last time this worker completed an op (or was constructed, for a never-used
      // worker. retireIdleWorkers reads it to keep recently-active workers.
      this.lastActiveAt = Date.now();
      // Respawn-cost instrumentation. startedAt is stamped in start() right before
      // `new Worker(...)`, readyAt on 'ready'; lastRespawnMs (their difference) is only ever set
      // for a RETIRED worker that came back -- a first boot is not a respawn. Surfaced via the
      // pool's getStatus().respawnMs; never read by any admission/retire decision.
      this.startedAt = 0;
      this.readyAt = 0;
      this.lastRespawnMs = 0;
    }

    get inFlight() { return this.occupied.size; }

    // Alive or starting: the one "live" predicate every admission count uses.
    get isLive() { return Boolean(this.ready || this.startPromise); }

    hasCapacity(requestClass) {
      return this.classInFlight[requestClass] < _perWorkerBound(this.queueCapacityFor(requestClass), this.poolLiveSize());
    }

    get ghosts() { return countGhosts(this.occupied); }

    // The caller gave up but the worker has not answered; the slot stays occupied, marked as a ghost.
    _orphanOccupancy(requestId) {
      const occupied = this.occupied.get(requestId);
      if (occupied && !occupied.orphanedAt) occupied.orphanedAt = Date.now();
    }

    // stage 1 (2x span) is skipped once the worker is already retiring; stage 2 (max(4x span, floor)) always applies.
    _overdueGhost(now = Date.now()) {
      return this._terminableGhost(now) || (this.retiring ? null : findOverdueGhost(this.occupied, now, this.ghostFallbackSpanMs));
    }

    _terminableGhost(now = Date.now()) { return findOverdueGhost(this.occupied, now, this.ghostFallbackSpanMs, 4, this.ghostTerminateFloorMs); }

    // a ghost past 2x its deadline retires its worker (it finishes the op, then closes; admission routes around it);
    // one past max(4x, floor) never drains and its worker is terminated (it respawns lazily on next use).
    async retireIfGhostOverdue(now = Date.now()) {
      if (this._ghostClosePromise) return this._ghostClosePromise;
      if (!this.worker || this.closing) return false;
      const stuck = this._terminableGhost(now);
      if (stuck) {
        try { this.onGhostTerminate?.(this, stuck, now - stuck.startedAt, ghostSpanMs(stuck, this.ghostFallbackSpanMs)); } catch (error) { this.logger?.warn?.(`[read-pool] ghost accounting failed: ${error.message}`); }
        // Concurrent callers share this close.
        this._ghostClosePromise = this.close(1).catch(() => { /* expected: worker already gone */ }).then(() => true).finally(() => { this._ghostClosePromise = null; });
        return this._ghostClosePromise;
      }
      if (this.retiring) return false;
      const ghost = findOverdueGhost(this.occupied, now, this.ghostFallbackSpanMs);
      if (!ghost) return false;
      try { this.onGhostRetire?.(this, ghost, now - ghost.startedAt, ghostSpanMs(ghost, this.ghostFallbackSpanMs)); } catch (error) { this.logger?.warn?.(`[read-pool] ghost accounting failed: ${error.message}`); }
      this.retireWhenDrained('ghost-timeout');
      return true;
    }

    _pruneExpiredOccupancy(now = Date.now()) {
      for (const [requestId, occupied] of this.occupied) {
        if (occupied.orphanedAt || !(occupied.deadline > 0 && occupied.deadline <= now)) continue;
        const pending = this.pending.get(requestId);
        this.pending.delete(requestId);
        if (pending?.timer) clearTimeout(pending.timer);
        if (pending?.abortHandler) pending.signal?.removeEventListener?.('abort', pending.abortHandler);
        Atomics.store(occupied.cancelView, 0, 1);
        try { this.worker?.postMessage({ type: 'cancel', requestId }); } catch { /* expected: cancellation post to an exiting worker; the worker's answer or death releases occupancy */ }
        occupied.orphanedAt = now;
        pending?.reject(_expiredError(occupied.op));
      }
    }

    start() {
      if (this.ready) return Promise.resolve(this);
      if (this.startPromise) return this.startPromise;
      const wasRetired = this.retired;
      this.startPromise = new Promise((resolve, reject) => {
        // Stamp BEFORE the Worker exists, so lastRespawnMs covers the full
        // spawn-to-ready cost of a respawn.
        this.startedAt = Date.now();
        const worker = new Worker(this.workerPath, workerOptions('readPool', {
          env: { ...process.env },
          resourceLimits: this.resourceLimits,
          // The handle's own captured bootstrap identity, re-sent on every spawn (including
          // the lazy respawn after retirement) so a replaced native worker still reports the
          // same immutable context. Never taken from a request payload.
          workerData: {
            historyReaderContext: this.#historyReaderContext,
            // This worker's breadcrumb file ('' = off), its index for the
            // breadcrumb record, and the test-only op gate. All fixed at spawn from the pool's own
            // options/env -- never from a request payload.
            breadcrumbPath: this.breadcrumbPath,
            workerIndex: this.index,
            testOps: testOpsEnabled(),
          },
        }));
        this.worker = worker;
        // captured at spawn, because a dead
        // worker's own isolate can no longer report it. Threads share this process's pid, so pairing it
        // with `_terminateIssued` below is the only evidence that a stopped thread left decode temps
        // stranded mid-write (the write completed, its rename never ran).
        const workerThreadId = worker.threadId;

        const failStart = (err) => {
          if (this.worker !== worker) return;
          if (this.ready) return;
          this.startPromise = null;
          this.worker = null;
          try { this._terminateWorker(worker); } catch { /* expected: best-effort termination of a worker that failed to start */ }
          reject(err instanceof Error ? err : new Error(String(err || 'read-pool worker failed to start')));
        };

        worker.on('message', (msg) => {
          if (this.worker !== worker) return;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'ready') {
            // Stamp ready BEFORE onRespawn fires -- the pool's _recordRespawn reads
            // worker.lastRespawnMs from inside that callback.
            this.readyAt = Date.now();
            if (wasRetired) {
              this.retired = false;
              this.retiredAt = null;
              this.lastRespawnMs = Math.max(0, this.readyAt - this.startedAt);
            }
            this._mergeStatus(msg.status);
            this.ready = true;
            // One line per spawn (including a respawn) naming the worker's REAL
            // V8 heap cap and the configured old/young caps, so the committed-vs-effective gap is
            // readable after the fact.
            this._logSpawnInfo(msg);
            if (wasRetired) {
              try { this.onRespawn?.(this); } catch (error) { this.logger?.warn?.(`[read-pool] respawn accounting failed: ${error.message}`); }
            }
            try { this.onReady?.(this); } catch (error) { this.logger?.warn?.(`[read-pool] ready hook failed: ${error.message}`); }
            resolve(this);
            return;
          }
          if (msg.type === 'status') {
            this._mergeStatus(msg.status);
            return;
          }
          if (msg.type === 'recycle-conn-complete') {
            const waiter = this.recycleWaiters.get(msg.requestId);
            if (waiter) {
              this.recycleWaiters.delete(msg.requestId);
              clearTimeout(waiter.timer);
              waiter.resolve(msg.recycled === true);
            }
            return;
          }
          if (msg.type === 'response') {
            this._mergeTelemetry(msg.telemetry);
            this._pollHeapStatistics();
            const pending = this.pending.get(msg.requestId);
            const op = pending?.op || this.occupied.get(msg.requestId)?.op || 'unknown';
            const telemetryReason = pending?.telemetryReason || '';
            const sentOccupancy = this.occupied.get(msg.requestId);
            if (sentOccupancy?.sentAt > 0) {
              try { this.onTiming?.('service', sentOccupancy.requestClass, Date.now() - sentOccupancy.sentAt); } catch (error) { this.logger?.warn?.(`[read-pool] timing accounting failed: ${error.message}`); }
            }
            this._completeOccupancy(msg.requestId);
            // A timed-out caller no longer needs late result decoding/delivery. The physical response
            // still released worker/admission occupancy above.
            if (!this.pending.has(msg.requestId)) return;
            const serializedBytes = msg.resultBuffer
              ? Math.max(0, Number(msg.byteLength) || 0)
              : Math.max(0, Number(msg.serializedBytes) || 0);
            if (serializedBytes > Math.max(0, Number(pending?.maxOutputBytes) || 0)) {
              const error = new Error(`read-pool output exceeds declared byte bound: ${op}`);
              error.code = 'CTM_READ_POOL_OUTPUT_TOO_LARGE';
              this._finish(msg.requestId, error);
              return;
            }
            this.responseCount += 1;
            this.responseBytes += serializedBytes;
            this.peakResponseBytes = Math.max(this.peakResponseBytes, serializedBytes);
            const opTotals = this.responseByOp.get(op) || { count: 0, bytes: 0, peakBytes: 0 };
            opTotals.count += 1;
            opTotals.bytes += serializedBytes;
            opTotals.peakBytes = Math.max(opTotals.peakBytes, serializedBytes);
            this.responseByOp.set(op, opTotals);
            if (telemetryReason) {
              const key = `${op}:${telemetryReason}`;
              const reasonTotals = this.responseByReason.get(key) || { count: 0, bytes: 0, peakBytes: 0 };
              reasonTotals.count += 1;
              reasonTotals.bytes += serializedBytes;
              reasonTotals.peakBytes = Math.max(reasonTotals.peakBytes, serializedBytes);
              this.responseByReason.set(key, reasonTotals);
            }
            if (msg.resultBuffer && msg.framedJson) {
              const buf = Buffer.from(msg.resultBuffer, msg.byteOffset || 0, msg.byteLength);
              const perf = _perf();
              const parseFrame = (frame, frameBytes) => {
                const parse = () => JSON.parse(frame);
                return perf
                  ? perf.runSyncProbed(`readPool:receive:${op}`, parse, {
                      context: () => ({ bytes: frameBytes, transfer: 1, framed: 1 }),
                    })
                  : parse();
              };
              // Name the inter-frame object rebuild too — it would otherwise run unattributed
              // between the probed parses.
              const wrapRebuild = (fn, frameBytes) => (perf
                ? perf.runSyncProbed(`readPool:rebuild:${op}`, fn, {
                    context: () => ({ bytes: frameBytes, transfer: 1, framed: 1 }),
                  })
                : fn());
              _decodeFramedJson(buf, parseFrame, wrapRebuild).then((parsed) => {
                if (Array.isArray(parsed?.rowCursors)) {
                  require('./row-cursor-registry').ingest(parsed.rowCursors);
                }
                this._finish(msg.requestId, msg.error, parsed);
              }, (error) => this._finish(msg.requestId, error));
              return;
            }
            const deliver = () => {
              if (msg.resultBuffer) {
                // Zero-copy response: the worker transferred an ArrayBuffer (we now own it). Wrap it
                // as a Buffer (no copy) and hand it to the caller under __resultBuffer.
                const buf = Buffer.from(msg.resultBuffer, msg.byteOffset || 0, msg.byteLength);
                const result = { __resultBuffer: buf };
                if (msg.resultMetadata && typeof msg.resultMetadata === 'object') {
                  result.__resultMetadata = msg.resultMetadata;
                }
                this._finish(msg.requestId, msg.error, result);
                return;
              }
              if (Array.isArray(msg.result?.rowCursors)) {
                require('./row-cursor-registry').ingest(msg.result.rowCursors);
              }
              if (serializedBytes > LARGE_PLAIN_RESULT_BYTES && !this.warnedLargeReceiveOps.has(op)) {
                this.warnedLargeReceiveOps.add(op);
                const warn = this.logger && typeof this.logger.warn === 'function'
                  ? this.logger.warn.bind(this.logger)
                  : console.warn;
                warn(`[read-pool] non-transfer result op=${op} serializedBytes=${serializedBytes}; use the __transfer buffer path above ${LARGE_PLAIN_RESULT_BYTES} bytes`);
              }
              this._finish(msg.requestId, msg.error, msg.result);
            };
            const perf = _perf();
            if (perf) {
              perf.runSyncProbed(`readPool:receive:${op}`, deliver, {
                context: () => ({ bytes: serializedBytes, transfer: msg.resultBuffer ? 1 : 0 }),
              });
            } else {
              deliver();
            }
            return;
          }
          if (msg.type === 'fatal') {
            const err = new Error(msg.message || 'read-pool worker fatal error');
            this._logWorkerDeathAttribution(`fatal: ${err.message}`);
            if (!this.ready) failStart(err);
            this._rejectAll(err);
            return;
          }
          // 'status' / 'closed' are advisory for the pool — nothing to track.
        });
        worker.on('error', (err) => {
          if (this.worker !== worker) return;
          this._logWorkerDeathAttribution(`error: ${err?.message || err}`);
          // Snapshot in-flight signatures BEFORE _rejectAll clears `occupied` below.
          if (this.onMemoryLimitDeath && isWorkerMemoryLimitError(err)) {
            try { this.onMemoryLimitDeath(Array.from(this.occupied.values())); } catch { /* expected: secondary memory-death accounting must not mask the original worker fault */ }
          }
          if (!this.ready) failStart(err);
          this._rejectAll(err);
        });
        worker.on('exit', (code) => {
          // a thread stopped mid-op (crash, or our own terminate) can never run its own cleanup,
          // so the temps IT left are reclaimed here by ownership. Deliberately before the `this.worker
          // !== worker` staleness guard: a replaced handle is exactly the case where nothing else would
          // ever look at these files. Never throws -- a hygiene sweep must not disturb exit handling.
          if (code !== 0 || worker._terminateIssued) {
            // Fire-and-forget: the reclaim walks the whole cache, so it must not run synchronously on
            // this (main) loop. The listener stays synchronous; a failure is only ever logged.
            const tid = Number.isInteger(workerThreadId) ? workerThreadId : worker.threadId;
            require('./transcript-source').removeCacheTempsForThreadAsync(process.pid, tid)
              .catch((error) => this.logger?.warn?.(`[read-pool] cache temp cleanup failed: ${error?.message || error}`));
          }
          if (this.worker !== worker) return;
          const wasReady = this.ready;
          this.ready = false;
          this.worker = null;
          this.startPromise = null;
          // code===0 is a clean/requested shutdown (no attribution needed); any other
          // code — most commonly the OOM-killer tripping resourceLimits, or a native
          // crash — is exactly the "mystery death" case this turns into a diagnosis.
          if (code !== 0 && !this.closing) this._logWorkerDeathAttribution(`exit code ${code}`);
          const err = new Error(`read-pool worker exited with code ${code}`);
          // Reject directly: this listener already nulled `this.worker` above, so failStart's
          // `this.worker !== worker` guard would return early and leave start() pending forever -- and
          // pool.start() (a Promise.all over worker starts) with it.
          if (!wasReady) reject(err);
          // Reject in-flight so callers fail fast and serve stale/degraded data;
          // a fresh worker is spawned on the next request.
          if (code !== 0) this._rejectAll(err);
          else this._rejectAll(new Error('read-pool worker closed'));
        });
      });
      return this.startPromise;
    }

    // every termination goes through here so the Worker object itself records that this thread was
    // STOPPED (rather than closing itself), which is what makes its stranded decode temps reclaimable
    // in the 'exit' listener. Returns worker.terminate()'s promise for the close() timeout path.
    _terminateWorker(worker) {
      if (!worker) return Promise.resolve();
      worker._terminateIssued = true;
      return worker.terminate();
    }

    async request(op, payload, timeoutMs, lifecycle = {}) {
      let lifecycleDone = false;
      const completeLifecycle = () => {
        if (lifecycleDone) return;
        lifecycleDone = true;
        if (typeof lifecycle.onComplete === 'function') lifecycle.onComplete();
      };
      try {
        await this.start();
      } catch (error) {
        completeLifecycle();
        throw error;
      }
      if (lifecycle.signal?.aborted) {
        completeLifecycle();
        throw _abortError(lifecycle.signal);
      }
      if (!this.worker) {
        completeLifecycle();
        throw new Error('read-pool worker is not running');
      }
      const requestClass = REQUEST_CLASSES.has(lifecycle.requestClass)
        ? lifecycle.requestClass
        : 'interactive';
      this._pruneExpiredOccupancy();
      if (!this.hasCapacity(requestClass)) {
        completeLifecycle();
        const refusal = _queueFullError(requestClass, op);
        try { this.onRefusal?.({ op, requestClass, reason: 'worker_capacity', error: refusal }); } catch (error) { this.logger?.warn?.(`[read-pool] refusal accounting failed: ${error.message}`); }
        throw refusal;
      }
      const remainingMs = lifecycle.deadline > 0
        ? Math.max(0, lifecycle.deadline - Date.now())
        : timeoutMs;
      // lifecycle.deadline is the client's dispatch deadline (admission time + at least expectedMs).
      if (lifecycle.deadline > 0 && remainingMs <= 0) {
        completeLifecycle();
        throw Object.assign(_expiredError(op), { stalledMs: Math.max(0, Date.now() - lifecycle.deadline) });
      }
      const requestId = this.nextRequestId++;
      const cancelBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
      const cancelView = new Int32Array(cancelBuffer);
      return await new Promise((resolve, reject) => {
        let timer = null;
        if (remainingMs > 0) {
          timer = setTimeout(() => {
            const pending = this.pending.get(requestId);
            this.pending.delete(requestId);
            if (pending?.abortHandler) pending.signal?.removeEventListener?.('abort', pending.abortHandler);
            Atomics.store(cancelView, 0, 1);
            try { this.worker?.postMessage({ type: 'cancel', requestId }); } catch { /* expected: cancellation post to an exiting worker; the worker's answer or death releases occupancy */ }
            this._orphanOccupancy(requestId);
            reject(_expiredError(op));
          }, remainingMs);
          if (typeof timer.unref === 'function') timer.unref();
        }
        // a synchronous throw before occupancy is recorded must still release the class slot and dispatch bookkeeping.
        try {
          const telemetryReason = String(payload?.telemetryReason || '')
            .replace(/[^a-zA-Z0-9_.:-]/g, '')
            .slice(0, 80);
          const inputBytes = Math.max(0, Number(lifecycle.inputBytes) || 0);
          this.inputCount += 1;
          this.inputBytes += inputBytes;
          this.peakInputBytes = Math.max(this.peakInputBytes, inputBytes);
          this.pending.set(requestId, {
            resolve, reject, timer, op, telemetryReason,
            maxOutputBytes: lifecycle.maxOutputBytes,
            signal: lifecycle.signal,
            abortHandler: null,
          });
          const occupiedRecord = {
            op,
            onComplete: completeLifecycle,
            cancelView,
            requestClass,
            deadline: Math.max(0, Number(lifecycle.deadline) || 0),
            payloadSummary: _summarizePayload(payload),
            signature: String(lifecycle.signature || ''),
            startedAt: Date.now(),
            enqueuedAt: Math.max(0, Number(lifecycle.enqueuedAt) || 0),
            orphanedAt: 0,
            sentAt: 0,
          };
          this.classInFlight[requestClass] += 1;
          this.occupied.set(requestId, occupiedRecord);
        } catch (error) {
          if (timer) clearTimeout(timer);
          this.pending.delete(requestId);
          completeLifecycle();
          reject(error);
          return;
        }
        if (lifecycle.signal) {
          const abortHandler = () => {
            const pending = this.pending.get(requestId);
            if (!pending) return;
            this.pending.delete(requestId);
            if (pending.timer) clearTimeout(pending.timer);
            lifecycle.signal.removeEventListener?.('abort', abortHandler);
            Atomics.store(cancelView, 0, 1);
            try { this.worker?.postMessage({ type: 'cancel', requestId }); } catch { /* expected: worker exited concurrently; the worker's answer or death releases occupancy */ }
            this._orphanOccupancy(requestId);
            reject(_abortError(lifecycle.signal));
          };
          const pending = this.pending.get(requestId);
          pending.abortHandler = abortHandler;
          lifecycle.signal.addEventListener?.('abort', abortHandler, { once: true });
          if (lifecycle.signal.aborted) {
            abortHandler();
            this._completeOccupancy(requestId); // never sent: nothing will answer, so release rather than orphan
            return;
          }
        }
        try {
          const perf = _perf();
          const send = () => {
            const transferred = TRANSFER_INPUT_OPS.has(op) ? encodeTransferPayload(payload) : null;
            const message = {
              type: 'request',
              requestId,
              op,
              ...(transferred ? {
                payloadBuffer: transferred.payloadBuffer,
                payloadByteOffset: transferred.payloadByteOffset,
                payloadByteLength: transferred.payloadByteLength,
              } : { payload }),
              deadline: Math.max(0, Number(lifecycle.deadline) || 0),
              priority: lifecycle.priority === 'low' ? 'low' : 'high',
              requestClass,
              coalesceKey: String(lifecycle.coalesceKey || ''),
              maxOutputBytes: Math.max(0, Number(lifecycle.maxOutputBytes) || 0),
              cancelBuffer,
            };
            const sentAt = Date.now();
            const occupancy = this.occupied.get(requestId);
            if (occupancy) occupancy.sentAt = sentAt;
            if (lifecycle.enqueuedAt > 0) {
              try { this.onTiming?.('sojourn', requestClass, sentAt - lifecycle.enqueuedAt); } catch (error) { this.logger?.warn?.(`[read-pool] timing accounting failed: ${error.message}`); }
            }
            const postStart = Date.now();
            this.worker.postMessage(message, transferred?.transferList || []);
            _logSlowSessionListPost(this.logger, op, payload, Date.now() - postStart);
          };
          if (perf) {
            perf.runSyncProbed(`readPool:postMessage:${op}`, send, {
              context: () => ({ items: _payloadSizeHint(payload) }),
            });
          } else {
            send();
          }
        } catch (err) {
          this._finish(requestId, err);
        }
      });
    }

    _mergeTelemetry(telemetry) {
      // once retired, this worker's physical isolate is gone -- a telemetry message
      // already in flight when close() ran must not resurrect a nonzero `memory` on a row
      // the ledger is meant to treat as dead.
      if (this.retired) return;
      if (!telemetry || typeof telemetry !== 'object') return;
      if (telemetry.memory && typeof telemetry.memory === 'object') this.memory = { ...this.memory, ...telemetry.memory };
      this.openConnections = Math.max(0, Number(telemetry.openConnections) || 0);
      this.connection = telemetry.connection || null;
      this.currentOpBytes = Math.max(0, Number(telemetry.currentOpBytes) || 0);
    }

    _mergeStatus(status) {
      if (!status || typeof status !== 'object') return;
      this._mergeTelemetry(status.telemetry);
      if (status.errors && typeof status.errors === 'object') {
        this.errors = { ...status.errors };
      }
    }

    _pollHeapStatistics() {
      const worker = this.worker;
      if (!worker || typeof worker.getHeapStatistics !== 'function') return;
      worker.getHeapStatistics().then((stats) => { this.heapStatistics = stats; }).catch(() => { /* expected: heap-stat telemetry is optional and must not fail the worker */ });
    }

    _finish(requestId, error, result) {
      this._completeOccupancy(requestId);
      const p = this.pending.get(requestId);
      if (!p) return;
      this.pending.delete(requestId);
      if (p.timer) clearTimeout(p.timer);
      if (p.abortHandler) p.signal?.removeEventListener?.('abort', p.abortHandler);
      if (error) {
        p.reject(_normalizeWorkerError(error, p.op));
      } else {
        p.resolve(result);
      }
    }

    // One line per spawn naming this worker's real V8 heap cap (reported by the worker on
    // 'ready' as `heapSizeLimitBytes`) and the configured old/young caps. `unknown` only if the
    // worker did not report it -- the line is still emitted so every spawn is accounted for.
    _logSpawnInfo(msg) {
      const bytes = Number(msg?.heapSizeLimitBytes);
      const mb = Number.isFinite(bytes) && bytes > 0 ? (bytes / (1024 * 1024)).toFixed(1) : 'unknown';
      const line = `[read-pool] worker#${this.index} spawned heap_size_limit_mb=${mb} `
        + `old=${this.resourceLimits.maxOldGenerationSizeMb} young=${this.resourceLimits.maxYoungGenerationSizeMb} kind=thread`;
      try {
        if (typeof this.logger?.info === 'function') this.logger.info(line);
        else this.logger?.log?.(line);
      } catch { /* expected: a broken logger must not fail the spawn it describes */ }
    }

    // Turns a worker death from a mystery into a one-line diagnosis: which op(s) (with
    // a bounded arg summary, never full payload text) were physically in flight on
    // THIS worker when it died. `occupied` (not `pending`) is the source of truth for
    // "physically in flight" — a client-side timeout can drop an entry from `pending`
    // while the op keeps running in the worker, so occupied.op/payloadSummary is what
    // was actually executing at death. Logged before _rejectAll clears both maps.
    _logWorkerDeathAttribution(reason) {
      try {
        const inFlight = Array.from(this.occupied.values()).map((occupied) => (
          `op=${occupied.op || 'unknown'} class=${occupied.requestClass || ''} `
          + `payload=${JSON.stringify(occupied.payloadSummary ?? null)}`
        ));
        this.logger?.error?.(
          `[read-pool] worker#${this.index} died (${reason}); `
          + `${inFlight.length} in-flight op(s): ${inFlight.length ? inFlight.join(' | ') : '(none)'}`
        );
      } catch (attributionError) {
        try { this.logger?.error?.(`[read-pool] worker#${this.index} death attribution failed: ${attributionError.message}`); } catch { /* expected: a failing fallback logger must not mask the original worker fault */ }
      }
    }

    _completeOccupancy(requestId) {
      const occupied = this.occupied.get(requestId);
      if (!occupied) return;
      if (occupied.orphanedAt) {
        const now = Date.now();
        try { this.logger?.info?.(`[read-pool] worker#${this.index} ghost op ${occupied.op} completed after ${now - occupied.startedAt}ms (orphaned ${now - occupied.orphanedAt}ms earlier)`); } catch { /* expected: a broken logger must not fail occupancy accounting */ }
      }
      this.occupied.delete(requestId);
      this.classInFlight[occupied.requestClass] = Math.max(0, this.classInFlight[occupied.requestClass] - 1);
      this.lastActiveAt = Date.now();
      try { occupied.onComplete?.(); } catch { /* expected: a completion-hook failure must not prevent the remaining physical occupant cleanup */ }
      this._maybeFinishRetirement();
    }

    // A worker that must go (op quarantine, resource pressure, ...) but is
    // currently carrying an `interactive` request would otherwise drop that request on
    // the floor the moment we terminate() it — the exact collateral-damage shape at issue
    // here, just triggered by a caller instead of a worker-internal crash. Marking it
    // `retiring` stops it accepting new work (isSelectable() already checks `retiring`)
    // without touching what it's already running; it terminates itself once the last
    // occupant completes. A worker with nothing in flight retires immediately.
    //
    // Deliberately NOT used for genuine fatal faults (OOM, explicit exit) — those still
    // terminate immediately via the existing 'error'/'exit' handling.
    retireWhenDrained(reason = '') {
      if (this.closing) return;
      if (!ISOLATE_INTERACTIVE) {
        // CTM_READPOOL_ISOLATE_INTERACTIVE=0: emergency rollback to the old behavior —
        // terminate immediately, dropping whatever this worker was carrying. The lazy
        // drain above is the default; this only exists as an escape hatch.
        this.retiring = true;
        try { this._terminateWorker(this.worker); } catch { /* expected: worker already exited or never started — the rollback path's only goal is that it is not running */ }
        return;
      }
      this.retiring = true;
      this._retireReason = String(reason || '');
      this._maybeFinishRetirement();
    }

    _maybeFinishRetirement() {
      if (!this.retiring || this.closing || this.occupied.size > 0) return;
      // close(0) terminates immediately; it rejects only if the worker is already gone,
      // which is the outcome we wanted anyway. Nothing downstream reads this result — the
      // pool selects on `retiring`/`ready`, not on close() settling.
      this.close(0).catch(() => { /* expected: worker already gone — retirement's goal is already met */ });
    }

    _rejectAll(err) {
      const all = Array.from(this.pending.values());
      this.pending.clear();
      for (const p of all) {
        if (p.timer) clearTimeout(p.timer);
        if (p.abortHandler) p.signal?.removeEventListener?.('abort', p.abortHandler);
        p.reject(err);
      }
      // Release through the normal completion path. Clearing `occupied` directly
      // leaked class capacity into the replacement worker after a crash.
      for (const requestId of Array.from(this.occupied.keys())) {
        this._completeOccupancy(requestId);
      }
      for (const waiter of this.recycleWaiters.values()) {
        clearTimeout(waiter.timer);
        waiter.resolve(false);
      }
      this.recycleWaiters.clear();
    }

    requestReadonlyRecycle(reason = '') {
      if (!this.worker || !this.ready) return Promise.resolve(false);
      const requestId = this.nextRecycleRequestId++;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.recycleWaiters.delete(requestId);
          resolve(false);
        }, 2000);
        timer.unref?.();
        this.recycleWaiters.set(requestId, { resolve, timer });
        try { this.worker.postMessage({ type: 'recycle-conn', requestId, reason: String(reason || '') }); }
        catch { /* expected: recycle-control post race with a closing worker; the wait simply resolves false */
          clearTimeout(timer);
          this.recycleWaiters.delete(requestId);
          resolve(false);
        }
      });
    }

    async close(timeoutMs) {
      const worker = this.worker;
      this.closing = true;
      if (!worker) {
        this.retiring = false;
        this.closing = false;
        this._rejectAll(new Error('read-pool worker closed'));
        return;
      }
      await new Promise((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; resolve(); };
        let timer = null;
        if (timeoutMs > 0) {
          timer = setTimeout(() => { this._terminateWorker(worker).finally(finish); }, timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }
        const onMessage = (msg) => {
          if (msg?.type !== 'closed') return;
          if (timer) clearTimeout(timer);
          worker.off('message', onMessage);
          finish();
        };
        worker.on('message', onMessage);
        try { worker.postMessage({ type: 'close' }); }
        catch { /* expected: close post race with an exiting worker; termination completes the lifecycle */ if (timer) clearTimeout(timer); worker.off('message', onMessage); this._terminateWorker(worker).finally(finish); }
      });
      if (this.worker === worker) {
        this.ready = false;
        this.worker = null;
        this.startPromise = null;
      }
      this.retiring = false;
      this.closing = false;
      // the isolate is torn down at this point (worker.terminate()/graceful 'closed' both
      // already happened above) -- mark it retired and zero its last-known memory so ledger
      // sums (lib/memory-ledger.js) and getStatus() readers stop counting a dead heap.
      this.retired = true;
      this.retiredAt = Date.now();
      this.memory = ZERO_MEMORY;
      this._rejectAll(new Error('read-pool worker closed'));
    }

    beginRetirement() {
      if (!this.ready || this.retiring || this.closing || this.inFlight > 0) return false;
      this.retiring = true;
      return true;
    }

    isSelectable(requestClass) {
      return !this.retiring && !this.closing && this.hasCapacity(requestClass);
    }
  }
  return _PoolWorker;
}

module.exports = { createPoolWorkerClass, _logSlowSessionListPost };
