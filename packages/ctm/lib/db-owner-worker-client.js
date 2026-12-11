'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { createWorkSignal } = require('./db-owner-work-signal');
const { createIngestAdmissionSignal } = require('./ingest-admission');
const {
  createDbOwnerOpQuarantine,
  sourceKeyForDbOwnerPayload,
} = require('./db-owner-op-quarantine');
const { isWorkerMemoryLimitError } = require('./worker-memory-limit');
const rowCursorRegistry = require('./row-cursor-registry');
const { createErrorSink } = require('./error-sink');
const { createDbOwnerHeartbeat, opNameForId } = require('./db-owner-heartbeat');
const { dbOwnerClosedError, describeWorkerActiveStructured, raceWorkerClose } = require('./db-owner-close-evidence');
const { createFailureRollup } = require('./db-owner-failure-rollup');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');
const fs = require('node:fs');
const { hydrateCleanupError } = require('./worker-error-metadata');
const { boolFlag } = require('./env-flags');
const { DbOwnerRequestsPerMinute, requestCountOutcome: _requestCountOutcome } = require('./db-owner-request-counts');
const { workerOptions } = require('@memda/shared/worker-heap-options');

const activeClientsByDbPath = new Map();
const cooperativeCapabilities = new WeakMap();

function _abortError(signal, message = 'DB owner worker request aborted') {
  const reason = signal?.reason;
  const error = new Error(reason instanceof Error ? reason.message : String(reason || message));
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  if (reason instanceof Error) error.cause = reason;
  return error;
}

function _awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(_abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener?.('abort', onAbort);
      reject(_abortError(signal));
    };
    signal.addEventListener?.('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener?.('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener?.('abort', onAbort); reject(error); },
    );
  });
}

function _clientDbKey(dbPath) {
  return dbPath ? path.resolve(String(dbPath)) : '';
}

function _registerActiveClient(client) {
  if (client?.role !== 'interactive') return;
  const key = _clientDbKey(client?.dbPath);
  if (key) activeClientsByDbPath.set(key, client);
}

function _unregisterActiveClient(client) {
  if (client?.role !== 'interactive') return;
  const key = _clientDbKey(client?.dbPath);
  if (key && activeClientsByDbPath.get(key) === client) activeClientsByDbPath.delete(key);
}

function requestOnActiveDbOwner(dbPath, op, payload = {}, options = {}) {
  const client = activeClientsByDbPath.get(_clientDbKey(dbPath));
  if (!client || client._closed) {
    const err = new Error('CTM DB owner worker is not active');
    err.code = 'CTM_DB_OWNER_WORKER_DISABLED';
    return Promise.reject(err);
  }
  return client.request(op, payload, options);
}

// Part of the DB-lock design: a read-only accessor into the SAME activeClientsByDbPath
// registry requestOnActiveDbOwner() already reads — used by lib/domain-writer-router.js to check
// "is a client already active for this (possibly domain-specific) dbPath" before deciding
// whether to lazily start one. Purely additive: no existing behavior changes, this just
// exposes a lookup that was previously only reachable indirectly via requestOnActiveDbOwner's
// reject-if-missing wrapper.
function getActiveClientForDbPath(dbPath) {
  const client = activeClientsByDbPath.get(_clientDbKey(dbPath));
  return client && !client._closed ? client : null;
}

// Lazy perf-tracker so requiring this client never depends on perf-tracker boot order.
// Probe request postMessage because structured-clone serialization happens synchronously
// on the main thread. Wrapping the call site keeps that cost attributed.
let _perfTracker = null;
function _perf() {
  if (_perfTracker === null) {
    try { _perfTracker = require('./perf-tracker'); }
    catch { _perfTracker = false; }
  }
  return _perfTracker || null;
}
function _payloadSizeHint(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (Array.isArray(payload.messages)) return payload.messages.length;
  if (Array.isArray(payload.rows)) return payload.rows.length;
  return '';
}

// Compact, log-safe op summary for death/error attribution: names + counts + a
// handful of identifying scalars, never full text/row payloads (those are the
// thing that OOM'd the worker in the first place — don't also dump them to logs).
function _summarizeOpForAttribution(op, payload = {}) {
  const bits = [`op=${op || 'unknown'}`];
  const sizeHint = _payloadSizeHint(payload);
  if (sizeHint !== '') bits.push(`items=${sizeHint}`);
  if (payload && typeof payload === 'object') {
    for (const key of ['sessionId', 'ctmSessionId', 'agentSessionId', 'sourceId', 'action']) {
      const value = payload[key];
      if (value != null && value !== '') bits.push(`${key}=${String(value).slice(0, 80)}`);
    }
    if (Array.isArray(payload.sessionIds)) bits.push(`sessionIds.length=${payload.sessionIds.length}`);
    if (Array.isArray(payload.sourceIds)) bits.push(`sourceIds.length=${payload.sourceIds.length}`);
    // Legacy commitConversationDelta identity lives inside args[0], not at the payload top level.
    if (payload.action === 'commitConversationDelta') {
      const delta = Array.isArray(payload.args) ? payload.args[0] : null;
      if (delta?.canonicalSessionId) bits.push(`sessionId=${String(delta.canonicalSessionId).slice(0, 80)}`);
      if (delta?.logicalSessionKey) bits.push(`logicalSessionKey=${String(delta.logicalSessionKey).slice(0, 80)}`);
      if (Array.isArray(delta?.mutations)) bits.push(`mutations.length=${delta.mutations.length}`);
    }
  }
  return bits.join(' ');
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30 * 1000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5 * 1000;
const DEFAULT_WORKER_WRITE_LOCK_TIMEOUT_MS = 5000;
// Circuit breaker: after this many consecutive request timeouts the worker is
// treated as "degraded" (busy/wedged, not merely a one-off slow op), and
// best-effort ops fail fast WITHOUT being enqueued — so a slow worker stops
// accumulating a backlog of stale work that re-holds the SQLite write lock.
const DEFAULT_DEGRADE_AFTER_TIMEOUTS = 3;
// While degraded, best-effort ops are skipped for this long; after it elapses one
// is allowed through (half-open probe) — it resets the breaker if it succeeds, or
// re-arms the cooldown if it times out again.
//
// A FIXED 5s cooldown against a persistent wedge makes the breaker half-open and
// re-fail repeatedly, logging a degrade line on every probe. Each
// consecutive re-degrade since the last real success now DOUBLES the wait, capped at
// DEGRADE_COOLDOWN_CEIL_MS, and _recordSuccess() resets it back to base. Half-open-probe
// semantics are unchanged (one op is still let through once the cooldown elapses) — only
// how long the breaker stays shut grows with repeated failure.
const DEGRADE_COOLDOWN_BASE_MS = 5_000;
const DEGRADE_COOLDOWN_CEIL_MS = 120_000;
// Back-compat alias — some call sites/tests may still reference the old name as "the base".
const DEFAULT_DEGRADE_COOLDOWN_MS = DEGRADE_COOLDOWN_BASE_MS;
// Parent-side wedge watchdog.
// Defaults mirror the worker-side watchdog's SLOW_OP_WARN_MS/WEDGE_WARN_MS
// (workers/db-owner-worker.js) so the two detectors agree on what counts as a hog
// vs a wedge; this one just doesn't stop working when the worker's loop does.
const DEFAULT_PARENT_WATCHDOG_POLL_MS = 1000;
const DEFAULT_PARENT_WATCHDOG_HOG_MS = 60_000;
const DEFAULT_PARENT_WATCHDOG_WEDGE_MS = 120_000;
const ROW_CURSOR_WRITE_OPS = new Set([
  'runIncrementalConversationImport',
  'importConversationSources',
  'runCursorConversationImport',
  'runOpencodeConversationImport',
  'runContentRowsBackfillSweep',
  'catchUpTranscriptFiles',
  'applyTranscriptDelta',
]);

function _isRowCursorWrite(op, payload = {}) {
  return ROW_CURSOR_WRITE_OPS.has(op)
    || (op === 'runDbMutation'
      && ['commitConversationDelta', 'commitConversationBatchV2', 'commitConversationSummaryRepair'].includes(payload?.action));
}

function _rowCursorSourceIds(payload = {}) {
  const ids = new Set();
  const add = (value) => { const id = String(value || '').trim(); if (id) ids.add(id); };
  add(payload.sessionId);
  add(payload.session_id);
  add(payload.ctmSessionId);
  add(payload.agentSessionId);
  if (payload?.action === 'commitConversationDelta') {
    const delta = Array.isArray(payload.args) ? payload.args[0] : null;
    add(delta?.canonicalSessionId);
    add(delta?.logicalSessionKey);
  }
  for (const value of payload.sourceIds || []) add(value);
  for (const value of Object.keys(payload.providerByAgentId || {})) add(value);
  return [...ids];
}

function _durationMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

// The
// report-only `writer=` label — WHICH physical DB-owner worker this client drives.
// Derived from the dbPath this client was constructed for (the base task-manager.db,
// or a domain sibling core.db/telemetry.db — see lib/domain-db-paths.js), so a domain
// worker names itself with zero server.js plumbing: the file IS the identity. Explicit
// `options.writer` wins when a caller already knows better.
function _writerLabelForDbPath(dbPath) {
  const base = path.basename(String(dbPath || '')).toLowerCase();
  if (base === 'core.db') return 'core';
  if (base === 'telemetry.db') return 'telemetry';
  return 'base';
}

// Bounded record of requests whose client-side timer already fired, so a LATE
// response (arriving after _pending dropped the entry) can still be attributed via the
// [db-owner-late] line. Capped so a wedged worker cannot grow it without bound; the
// oldest entry is evicted first.
const TIMED_OUT_MAX = 256;

// Request counts per minute: lib/db-owner-request-counts.js; request-error hydration: lib/db-owner-request-error.js.
const { requestError: _requestError } = require('./db-owner-request-error');

class CtmDbOwnerWorkerClient {
  constructor(options = {}) {
    if (!options.dbPath) throw new Error('CtmDbOwnerWorkerClient requires dbPath');
    this.dbPath = options.dbPath;
    // The TRUE base file path, for a per-DOMAIN worker whose dbPath is a sibling (core.db/
    // telemetry.db). Forwarded to the worker so its db.js can read base-resident tables
    // (settings → flip detection) and resolve cross-domain handles. Null/absent for the base
    // worker (its dbPath already IS the base). See db.js setBaseDbPath() + domain-writer-router.js.
    this.baseDbPath = options.baseDbPath || null;
    this.workerPath = options.workerPath || path.resolve(__dirname, '..', 'workers', 'db-owner-worker.js');
    this.initDb = !!options.initDb;
    // Report-only writer label for THIS client's worker (base/core/telemetry); explicit option, else derived from the file it drives.
    this.writer = options.writer || _writerLabelForDbPath(this.dbPath);
    // 'maintenance' drives the SAME dbPath as the interactive client but must never become
    // the client requestOnActiveDbOwner() dispatches to; only 'interactive' registers.
    this.role = options.role === undefined ? 'interactive' : options.role;
    if (this.role !== 'interactive' && this.role !== 'maintenance') {
      throw new TypeError('CtmDbOwnerWorkerClient role must be interactive or maintenance');
    }
    this.requestTimeoutMs = _durationMs(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);
    this.closeTimeoutMs = _durationMs(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS);
    this.workerWriteLockTimeoutMs = _durationMs(
      options.workerWriteLockTimeoutMs ??
        process.env.CTM_DB_OWNER_WORKER_WRITE_LOCK_TIMEOUT_MS,
      DEFAULT_WORKER_WRITE_LOCK_TIMEOUT_MS
    );
    this.logger = options.logger || console;
    this.errorSink = options.errorSink || createErrorSink({
      name: 'db-owner-worker-client',
      logger: this.logger,
    });
    // per-instance so each client's injected logger is honored and one domain's crash-loop never dilutes another's.
    this._workerDeathRollup = createFailureRollup({
      windowMs: 60_000,
      prefix: '[ctm-db-worker]',
      emit: (line) => { try { this.logger?.error?.(line); } catch { /* expected: a throwing injected logger must not break death attribution */ } },
      // Per-instance (tests create many clients); a shutdown flush net isn't worth an accumulating 'exit' listener per instance — see module doc.
      registerExitFlush: false,
      // The attribution detail (in-flight op + identifying args) is the whole point of this diagnosis; give it room instead of truncating mid-field.
      labelMaxLength: 600,
    });
    this._degradeAfter = Math.max(1, _durationMs(
      options.degradeAfterTimeouts ?? process.env.CTM_DB_OWNER_WORKER_DEGRADE_AFTER,
      DEFAULT_DEGRADE_AFTER_TIMEOUTS
    ));
    // Base cooldown — the first re-degrade's wait; consecutive re-degrades double it (see DEGRADE_COOLDOWN_BASE_MS above) up to _degradeCooldownCeilMs.
    this._degradeCooldownMs = _durationMs(
      options.degradeCooldownMs ?? process.env.CTM_DB_OWNER_WORKER_DEGRADE_COOLDOWN_MS,
      DEGRADE_COOLDOWN_BASE_MS
    );
    this._degradeCooldownCeilMs = Math.max(this._degradeCooldownMs, _durationMs(
      options.degradeCooldownCeilMs ?? process.env.CTM_DB_OWNER_WORKER_DEGRADE_COOLDOWN_CEIL_MS,
      DEGRADE_COOLDOWN_CEIL_MS
    ));
    this.onRecovered = typeof options.onRecovered === 'function' ? options.onRecovered : null;
    this.onCursorInvalidated = typeof options.onCursorInvalidated === 'function' ? options.onCursorInvalidated : null;
    this.onRequestStarted = typeof options.onRequestStarted === 'function' ? options.onRequestStarted : null;
    // Fired once per worker death that looks memory-limit-shaped — a classified
    // 'error' event, or (per the existing death-attribution comment below) an unclassified
    // non-zero exit, which is "almost always the OOM-killer" for this worker. Never fires
    // twice for the same physical death.
    this.onOomDeath = typeof options.onOomDeath === 'function' ? options.onOomDeath : null;
    this._sawWorkerErrorEvent = false;
    // Default old-gen raised above the previous cap: a BOUNDED working-set SPIKE (one
    // giant import op holding several copies of a large `continuation` checkpoint) can
    // land just over the old cap and OOM-kill the worker
    // repeatedly. It is a CEILING, not a pre-allocation, so ordinary users see zero change;
    // only the giant-backlog case gets headroom to write a now-bounded checkpoint (see
    // CTM_MEMDA_CHECKPOINT_TEXT_CAP). Tunable via CTM_DB_OWNER_OLD_MB (a smaller value on a small host).
    this.resourceLimits = {
      maxOldGenerationSizeMb: Math.max(64, Number(options.maxOldGenerationSizeMb ?? process.env.CTM_DB_OWNER_OLD_MB) || 1024),
      maxYoungGenerationSizeMb: Math.max(8, Number(options.maxYoungGenerationSizeMb ?? process.env.CTM_DB_OWNER_YOUNG_MB) || 64),
      stackSizeMb: Math.max(1, Number(options.stackSizeMb ?? process.env.CTM_DB_OWNER_STACK_MB) || 4),
    };
    this.autoRecycle = options.autoRecycle === undefined
      ? process.env.CTM_DB_OWNER_AUTO_RECYCLE === '1'
      : options.autoRecycle === true;
    cooperativeCapabilities.set(this, options.cooperativeCapability || null);

    // A
    // loop-independent liveness channel into the worker. Allocated here (not in
    // start()) so the SAME SharedArrayBuffer survives worker recycles — a
    // recycled worker gets a fresh thread but re-reads this same buffer.
    this._heartbeat = createDbOwnerHeartbeat();
    // Default-ON in source: CTM_DB_OWNER_PARENT_WATCHDOG !== '0'. Never via
    // plist/.env (see root CLAUDE.md "flag-gated fix is not done until
    // default-ON in code").
    this._parentWatchdogEnabled = options.parentWedgeWatchdogEnabled === undefined
      ? process.env.CTM_DB_OWNER_PARENT_WATCHDOG !== '0'
      : options.parentWedgeWatchdogEnabled !== false;
    this._parentWatchdogPollMs = _durationMs(
      options.parentWatchdogPollMs ?? process.env.CTM_DB_OWNER_PARENT_WATCHDOG_POLL_MS,
      DEFAULT_PARENT_WATCHDOG_POLL_MS
    );
    this._parentWatchdogHogMs = _durationMs(
      options.parentWatchdogHogMs ?? process.env.CTM_DB_OWNER_PARENT_WATCHDOG_HOG_MS,
      DEFAULT_PARENT_WATCHDOG_HOG_MS
    );
    this._parentWatchdogWedgeMs = _durationMs(
      options.parentWatchdogWedgeMs ?? process.env.CTM_DB_OWNER_PARENT_WATCHDOG_WEDGE_MS,
      DEFAULT_PARENT_WATCHDOG_WEDGE_MS
    );
    this._parentWatchdogOnHog = typeof options.onParentWatchdogHog === 'function' ? options.onParentWatchdogHog : null;
    this._parentWatchdogOnWedge = typeof options.onParentWatchdogWedge === 'function' ? options.onParentWatchdogWedge : null;
    this._stopParentWedgeWatchdog = null;

    this._worker = null;
    this._startPromise = null;
    this._ready = false;
    this._closed = false;
    this._nextRequestId = 1;
    this._pending = new Map();
    // requestId -> { op, action, enqueuedAt, timedOutAt } for requests whose
    // timer fired. A late response for one of these logs [db-owner-late]. Bounded (TIMED_OUT_MAX).
    this._timedOut = new Map();
    this._uncertainCursorWrites = new Map();
    this._workSignal = createWorkSignal();
    this._ingestAdmissionSignal = createIngestAdmissionSignal();
    this._opQuarantine = createDbOwnerOpQuarantine({
      cooldownMs: _durationMs(options.opQuarantineCooldownMs, 60 * 1000),
      threshold: Math.max(1, _durationMs(options.opQuarantineThreshold, 2)),
    });
    this._recyclePromise = null;
    this._recycleCount = 0;
    this._isolationRecycleCount = 0;
    // Circuit-breaker state. _consecutiveTimeouts resets on any in-time success.
    // _degradedUntil is the timestamp through which best-effort ops are skipped.
    this._consecutiveTimeouts = 0;
    this._degradedUntil = 0;
    // Counts consecutive re-degrades since the last real success. Drives the
    // adaptive cooldown in _recordTimeout — see DEGRADE_COOLDOWN_BASE_MS/_CEIL_MS above.
    this._consecutiveDegradeEpisodes = 0;
    this._status = {
      ready: false,
      pendingClientRequests: 0,
      workerPending: 0,
      workerActive: null,
      workerActiveSince: 0,
      workerActiveHint: '',
      completed: 0,
      failed: 0,
    };
    this._lastStatusAt = 0;
    this._statusWaiters = [];
    // per-minute request attribution. On by default IN SOURCE —
    // CTM_PERF_ATTRIBUTION=0 disables it (read through lib/env-flags.js so this file keeps
    // zero raw process.env reads of its own).
    this._requestsPerMinute = new DbOwnerRequestsPerMinute({
      enabled: boolFlag('CTM_PERF_ATTRIBUTION', true),
    });
  }

  start() {
    if (this._closed) return Promise.reject(new Error('DB owner worker client is closed'));
    if (this._ready) return Promise.resolve(this);
    if (this._startPromise) return this._startPromise;

    this._startPromise = new Promise((resolve, reject) => {
      // The maintenance client is its own profile role; workerOptions keeps this.resourceLimits unless lower.
      const worker = new Worker(this.workerPath, workerOptions(this.role === 'maintenance' ? 'dbOwnerMaintenance' : 'dbOwner', {
        workerData: {
          dbPath: this.dbPath, baseDbPath: this.baseDbPath, initDb: this.initDb,
          workSignalBuffer: this._workSignal.buffer,
          ingestAdmissionBuffer: this._ingestAdmissionSignal.buffer,
          heartbeatBuffer: this._heartbeat.buffer,
        },
        env: {
          ...process.env,
          CTM_DB_OWNER_WORKER: '1',
          CTM_DB_OWNER_AUTO_RECYCLE: this.autoRecycle ? '1' : '0',
          CTM_SQLITE_WRITE_LOCK_TIMEOUT_MS: String(this.workerWriteLockTimeoutMs),
        },
        resourceLimits: this.resourceLimits,
      }));
      this._worker = worker;

      const failStart = (err) => {
        if (this._ready) return;
        this._startPromise = null;
        this._worker = null;
        try { worker.terminate(); } catch {}
        reject(err instanceof Error ? err : new Error(String(err || 'DB owner worker failed to start')));
      };

      worker.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          const s = msg.status || {};
          this._ready = true;
          this._status = {
            ...this._status,
            ...s,
            ready: true,
            workerPending: Number(s.pending) || 0,
            workerActive: s.active || null,
            workerActiveSince: Number(s.activeSince) || 0,
            workerActiveHint: String(s.activeHint || ''),
          };
          this._sampleWorkerHeap();
          _registerActiveClient(this);
          if (this._parentWatchdogEnabled && !this._stopParentWedgeWatchdog) {
            this._stopParentWedgeWatchdog = startParentWedgeWatchdog(this, this._heartbeat, {
              pollMs: this._parentWatchdogPollMs,
              hogMs: this._parentWatchdogHogMs,
              wedgeMs: this._parentWatchdogWedgeMs,
              onHog: this._parentWatchdogOnHog,
              onWedge: this._parentWatchdogOnWedge,
            });
          }
          resolve(this);
          return;
        }
        if (msg.type === 'status') {
          // The worker names its fields active/pending; the client status uses
          // workerActive/workerPending. Map them explicitly — the bare spread used
          // to leave workerActive null forever, which is exactly why the
          // wedge's culprit op was invisible from the parent process.
          const s = msg.status || {};
          this._lastStatusAt = Date.now();
          this._status = {
            ...this._status,
            ...s,
            workerPending: Number(s.pending) || 0,
            workerActive: s.active || null,
            workerActiveSince: Number(s.activeSince) || 0,
            workerActiveHint: String(s.activeHint || ''),
            ready: this._ready,
            pendingClientRequests: this._pending.size,
          };
          this._sampleWorkerHeap();
          const waiters = this._statusWaiters.splice(0);
          for (const resolve of waiters) resolve();
          return;
        }
        if (msg.type === 'started') {
          const pending = this._pending.get(msg.requestId);
          if (pending && !pending.startedAt) {
            pending.startedAt = Date.now();
            this._releaseWorkSignal(pending);
            try {
              this.onRequestStarted?.({
                op: pending.op,
                priority: pending.priority || 'high',
                queueMs: Math.max(0, pending.startedAt - pending.enqueuedAt),
              });
            } catch {}
          }
          return;
        }
        if (msg.type === 'response') {
          const uncertainSourceIds = this._uncertainCursorWrites.get(msg.requestId);
          const pending = this._pending.get(msg.requestId);
          // This request already timed out; its response is arriving late.
          // Attribute the writer's occupancy (op/action/service/queue time) once. Must run
          // BEFORE any early return below so both the error and success paths are covered.
          this._logLateCompletion(msg);
          if (msg.error) {
            if (pending) {
              if (msg.error.code === 'OP_DEADLINE') {
                this._opQuarantine.recordDeadline(
                  pending.op,
                  sourceKeyForDbOwnerPayload(pending.payload),
                );
              } else {
                this._opQuarantine.recordOtherFailure();
              }
            }
            if (pending && _isRowCursorWrite(pending.op, pending.payload)) {
              // A normal error response does not prove the operation was atomic;
              // SQLite may have committed a prefix before a later step failed.
              // Drop the pre-op oracle and schedule the same reseed used for an
              // uncertain worker exit before rejecting the caller.
              const sourceIds = _rowCursorSourceIds(pending.payload);
              this._invalidateRowCursorSources(sourceIds, { all: sourceIds.length === 0 });
            } else if (uncertainSourceIds) {
              // The request may already have left _pending after timing out. Its
              // late error still closes an uncertain partial-commit window, so
              // invalidate once more before dropping the response-cleanup record.
              this._invalidateRowCursorSources(uncertainSourceIds, {
                all: uncertainSourceIds.length === 0,
              });
            }
            this._uncertainCursorWrites.delete(msg.requestId);
            this._finishRequest(msg.requestId, msg.error, msg.result);
            return;
          }
          if (pending) {
            this._opQuarantine.recordSuccess(
              pending.op,
              sourceKeyForDbOwnerPayload(pending.payload),
            );
          }
          if (Array.isArray(msg.rowCursors)) rowCursorRegistry.ingest(msg.rowCursors);
          if (Array.isArray(msg.fileMetadata)) {
            for (const metadata of msg.fileMetadata) {
              const sourceId = metadata?.agentSessionId || metadata?.sessionId;
              if (!sourceId || !rowCursorRegistry.get(sourceId)) continue;
              rowCursorRegistry.updateFileMetadata(sourceId, {
                jsonlSize: metadata.fileSize,
                jsonlMtimeMs: Date.parse(metadata.modifiedAt || '') || 0,
              });
            }
          }
          if (uncertainSourceIds) {
            // A response that arrives after timeout cannot restore trust by being
            // successful: the timeout-triggered reseed may have raced both the
            // commit and this transported cursor. Ingest first, then invalidate
            // the whole affected family so the scheduled reseed owns final state.
            this._invalidateRowCursorSources(uncertainSourceIds, {
              all: uncertainSourceIds.length === 0,
            });
          }
          this._uncertainCursorWrites.delete(msg.requestId);
          this._finishRequest(msg.requestId, msg.error, msg.result);
          return;
        }
        if (msg.type === 'recycle') {
          this._recycleWorker(msg.reason || 'worker requested recycle');
          return;
        }
        if (msg.type === 'isolation-recycle') {
          this._recycleWorker(msg.reason || 'worker deadline invalidated isolation', {
            force: true,
            isolation: true,
          });
          return;
        }
        if (msg.type === 'closed') {
          this._ready = false;
          this._closed = true;
          this._status.ready = false;
          _unregisterActiveClient(this);
          this._rejectAllPending(new Error('DB owner worker closed'));
          return;
        }
        if (msg.type === 'fatal') {
          const err = new Error(msg.error || 'DB owner worker fatal error');
          err.code = msg.code || 'CTM_DB_OWNER_WORKER_FATAL';
          this._logWorkerDeathAttribution(`fatal: ${err.message}`);
          if (!this._ready) failStart(err);
          _unregisterActiveClient(this);
          this._invalidatePendingRowCursors();
          this._rejectAllPending(err);
          return;
        }
        if (msg.type === 'log' && this.logger && typeof this.logger[msg.level || 'log'] === 'function') {
          this.logger[msg.level || 'log'](`[ctm-db-worker] ${msg.message || ''}`);
        }
      });

      worker.on('error', (err) => {
        this._logWorkerDeathAttribution(`error: ${err?.message || err}`);
        this._sawWorkerErrorEvent = true;
        if (this.onOomDeath && isWorkerMemoryLimitError(err)) {
          try { this.onOomDeath(err); } catch {}
        }
        if (!this._ready) failStart(err);
        _unregisterActiveClient(this);
        this._invalidatePendingRowCursors();
        this._rejectAllPending(err);
      });
      worker.on('exit', (code) => {
        const wasReady = this._ready;
        const sawErrorEvent = this._sawWorkerErrorEvent;
        this._ready = false;
        this._worker = null;
        this._startPromise = null;
        this._status.ready = false;
        this._sawWorkerErrorEvent = false; // reset for the next spawned worker instance
        _unregisterActiveClient(this);
        if (!this._closed) {
          // A non-zero/non-null exit with no preceding 'error'/'fatal' message is
          // almost always the OOM-killer (resourceLimits old/young-gen breach) or a
          // native crash — attribute it the same way so it isn't a silent mystery.
          this._logWorkerDeathAttribution(`exit code ${code}`);
          const err = new Error(`DB owner worker exited with code ${code}`);
          err.code = 'CTM_DB_OWNER_WORKER_EXITED';
          if (!wasReady) failStart(err);
          this._invalidatePendingRowCursors();
          this._rejectAllPending(err);
          // Only count this as an OOM-shaped death if the 'error' handler above didn't
          // already classify (and possibly count) the SAME death — avoids double-counting
          // one physical crash that fires both events.
          if (code !== 0 && !sawErrorEvent && this.onOomDeath) {
            try { this.onOomDeath(err); } catch {}
          }
        }
      });
    });

    return this._startPromise;
  }

  isDegraded() {
    return Date.now() < this._degradedUntil;
  }

  // One-line description of the worker's current head op — the wedge culprit when
  // the serial queue stops settling.
  //
  // "idle" must be
  // PROVEN, not assumed. The heartbeat is loop-independent — Atomics.load
  // never needs the worker's cooperation — so when it is available it is always
  // trustworthy evidence, reported with zero age. Only when no heartbeat channel
  // exists at all (e.g. an older worker module) do we fall back to the worker's
  // out-of-band {type:'status'} replies, which CAN go silent during exactly the
  // synchronous wedge this exists to catch — so on that path, absence of a recent
  // reply is reported as `unknown`, never `idle`. Every branch states the age of
  // the evidence it is based on.
  _describeWorkerActive() {
    const hb = this._heartbeat?.read();
    // `beat` starts at 0 and is incremented by every beat()/clear(), including the
    // clear() the worker runs in _boot(). So beat === 0 means the worker has NEVER
    // written to this channel — it hasn't booted yet, it died before boot, or it is
    // an older module that ignores workerData.heartbeatBuffer. In every one of those
    // cases opId is also 0, and trusting that would print a confident "idle" from a
    // buffer nobody has ever touched: the exact false-idle this watchdog exists to kill
    // merely re-sourced. Absence of evidence must
    // fall through to the status path, which reports `unknown`.
    if (hb && hb.beat > 0) {
      if (hb.opId === 0) return 'worker head op: idle (heartbeat, age 0ms)';
      const opName = opNameForId(hb.opId) || `op#${hb.opId}`;
      return `worker head op: '${opName}' running ${Math.round(hb.activeMs / 1000)}s (heartbeat, age 0ms)`;
    }
    // No usable heartbeat evidence: absence of a status reply is NOT idle.
    const s = this._status || {};
    const ageMs = this._lastStatusAt ? Date.now() - this._lastStatusAt : Infinity;
    if (!Number.isFinite(ageMs) || ageMs > 5000) {
      return `worker head op: unknown (no status reply for ${Math.round(ageMs / 1000)}s)`;
    }
    if (!s.workerActive) return `worker head op: idle (status age ${ageMs}ms)`;
    const activeAgeMs = s.workerActiveSince ? Math.max(0, Date.now() - s.workerActiveSince) : 0;
    const hint = s.workerActiveHint ? ` ${s.workerActiveHint}` : '';
    return `worker head op: '${s.workerActive}' running ${Math.round(activeAgeMs / 1000)}s${hint} (status age ${ageMs}ms)`;
  }

  // Out-of-band status refresh: {type:'status'} is answered from the worker's
  // message handler directly (never enqueued), so it works while the serial
  // request queue is wedged behind a never-settling op.
  pingStatus() {
    try { if (this._worker) this._worker.postMessage({ type: 'status' }); } catch {}
  }

  // Remember a timed-out request in a bounded map so a late response can
  // be attributed. Oldest entry evicted past TIMED_OUT_MAX — no unbounded growth on a wedge.
  _recordTimedOut(requestId, info) {
    this._timedOut.set(requestId, info);
    while (this._timedOut.size > TIMED_OUT_MAX) {
      const oldest = this._timedOut.keys().next().value;
      if (oldest === undefined) break;
      this._timedOut.delete(oldest);
    }
  }

  _actionForPayload(payload) {
    return payload && typeof payload === 'object' && payload.action ? String(payload.action) : '-';
  }

  // [db-owner-timeout] — emitted once on every request timeout. The
  // occupant is read straight from the SharedArrayBuffer heartbeat (seqlock layout,
  // lib/db-owner-heartbeat.js) so it is available even while the worker loop is
  // synchronously blocked (the exact case a postMessage round-trip cannot cover).
  _logTimeoutOccupant({ op, payload, waitedMs }) {
    const canLog = this.logger && typeof this.logger.warn === 'function';
    if (!canLog) return;
    let occupant = 'idle';
    let occupantAgeMs = '-';
    try {
      const hb = this._heartbeat?.read();
      // beat stays 0 until the worker first writes the channel; opId===0 with beat===0
      // is "no evidence", not proof of idle — report it as idle for the timeout line
      // (the occupant is unknown, and 'idle' is the conservative name for opId 0).
      if (hb && hb.beat > 0 && hb.opId !== 0) {
        occupant = opNameForId(hb.opId) || `op#${hb.opId}`;
        occupantAgeMs = String(Math.round(hb.activeMs));
      }
    } catch { /* expected: heartbeat read is best-effort observability; a failure must not suppress the timeout line */ }
    try {
      this.logger.warn(
        `[db-owner-timeout] writer=${this.writer} role=${this.role} op=${op} action=${this._actionForPayload(payload)} ` +
        `waitedMs=${Math.round(Number(waitedMs) || 0)} occupant=${occupant} occupantAgeMs=${occupantAgeMs}`
      );
    } catch { /* expected: a throwing injected logger must not break the request path */ }
  }

  // [db-owner-late] — emitted once per response whose request already
  // timed out. Names the writer, the op/action, and its service + queue time; lateByMs
  // is how long after the timeout the response finally arrived.
  _logLateCompletion(msg) {
    const record = this._timedOut.get(msg.requestId);
    if (!record) return;
    this._timedOut.delete(msg.requestId);
    const canLog = this.logger && typeof this.logger.warn === 'function';
    if (!canLog) return;
    const now = Date.now();
    // `startedAt` is the worker's 'started' stamp; without it the whole span is queue time, printed as
    // `started=0 queueMs=<span> serviceMs=0` (unstarted hub requests hid as serviceMs).
    const started = record.startedAt || 0;
    const serviceMs = started ? Math.max(0, now - started) : 0;
    const queueMs = started ? Math.max(0, started - record.enqueuedAt) : Math.max(0, now - record.enqueuedAt);
    const lateByMs = Math.max(0, now - record.timedOutAt);
    const result = msg.error ? `error:${msg.error.code || 'unknown'}` : 'ok';
    const span = started
      ? `serviceMs=${Math.round(serviceMs)} queueMs=${Math.round(queueMs)} lateByMs=${Math.round(lateByMs)} result=${result} started=1`
      : `started=0 queueMs=${Math.round(queueMs)} serviceMs=0 lateByMs=${Math.round(lateByMs)} result=${result}`;
    try {
      this.logger.warn(
        `[db-owner-late] writer=${this.writer} op=${record.op} action=${record.action} ` + span
      );
    } catch { /* expected: a throwing injected logger must not break the response path */ }
  }

  _recordTimeout(op) {
    // The request settled as a timeout (the timer path rejects directly, so this is
    // the one place that sees the timed-out op).
    this._requestsPerMinute.recordOutcome(op, 'timeout');
    this._consecutiveTimeouts += 1;
    if (this._consecutiveTimeouts >= this._degradeAfter) {
      const wasDegraded = this.isDegraded();
      // Each consecutive re-degrade since the last real success doubles the
      // cooldown (capped) instead of re-arming a fixed 5s window every time — see
      // DEGRADE_COOLDOWN_BASE_MS's module doc for why a fixed interval is wrong here.
      const cooldownMs = Math.min(
        this._degradeCooldownCeilMs,
        this._degradeCooldownMs * (2 ** this._consecutiveDegradeEpisodes),
      );
      this._consecutiveDegradeEpisodes += 1;
      this._degradedUntil = Date.now() + cooldownMs;
      const canWarn = this.logger && typeof this.logger.warn === 'function';
      if (!wasDegraded && canWarn) {
        this.logger.warn(
          `[ctm-db-worker] degraded after ${this._consecutiveTimeouts} consecutive timeouts ` +
          `(last op: ${op}; ${this._describeWorkerActive()}); ` +
          `best-effort ops will be skipped for ${cooldownMs}ms ` +
          `(episode ${this._consecutiveDegradeEpisodes})`
        );
      } else if (canWarn && this._consecutiveTimeouts % 25 === 0) {
        // A wedge that outlives the first degrade warn re-logs its culprit
        // periodically so a long incident window always has a recent head-op line.
        this.logger.warn(
          `[ctm-db-worker] still degraded: ${this._consecutiveTimeouts} consecutive timeouts ` +
          `(last op: ${op}; ${this._describeWorkerActive()}; cooldown ${cooldownMs}ms, ` +
          `episode ${this._consecutiveDegradeEpisodes})`
        );
      }
      // Refresh the head-op snapshot so the NEXT log line reflects the live wedge.
      this.pingStatus();
    }
  }

  _recordSuccess() {
    if (this._consecutiveTimeouts === 0 && this._degradedUntil === 0
        && this._consecutiveDegradeEpisodes === 0) return;
    const wasDegraded = this.isDegraded();
    this._consecutiveTimeouts = 0;
    this._degradedUntil = 0;
    // One real success resets the adaptive cooldown back to base.
    this._consecutiveDegradeEpisodes = 0;
    if (wasDegraded && this.logger && typeof this.logger.log === 'function') {
      this.logger.log('[ctm-db-worker] recovered; resuming best-effort ops');
    }
    if (wasDegraded && this.onRecovered) {
      try { this.onRecovered(); } catch {}
    }
  }

  async request(op, payload = {}, options = {}) {
    if (!op) throw new Error('DB owner worker request requires op');
    // Count the ATTEMPT before any early throw below, so the requests this client
    // refuses (quarantine / degraded / not running) are attributed to their producer too —
    // they are a large share of the post-boot storm.
    this._requestsPerMinute.recordRequest(op, payload);
    if (options.signal?.aborted) {
      this._requestsPerMinute.recordOutcome(op, 'error');
      throw _abortError(options.signal);
    }
    if (this._recyclePromise) {
      try {
        await _awaitWithAbort(this._recyclePromise, options.signal);
      } catch (error) {
        this._requestsPerMinute.recordOutcome(op, _requestCountOutcome(error));
        throw error; // RETHROW: attribution must not swallow a recycle/abort failure
      }
    }
    const sourceKey = sourceKeyForDbOwnerPayload(payload);
    const quarantine = this._opQuarantine.admit(op, sourceKey);
    if (!quarantine.allowed) {
      const err = new Error(`DB owner operation is cooling down after consecutive deadlines: ${op}`);
      err.code = 'CTM_DB_OWNER_OP_QUARANTINED';
      err.retryAfterMs = quarantine.retryAfterMs;
      this._requestsPerMinute.recordOutcome(op, 'refused');
      throw err;
    }
    // Circuit breaker: when the worker is degraded, fail best-effort ops fast
    // WITHOUT enqueuing — a wedged worker must not keep accumulating stale
    // best-effort work (e.g. scrollback) that re-holds the write lock later.
    // After the cooldown one best-effort op is allowed through as a half-open probe.
    if (options.bestEffort && options.priority !== 'urgent' && this.isDegraded()) {
      const err = new Error(`DB owner worker degraded; skipped best-effort op: ${op}`);
      err.code = 'CTM_DB_OWNER_WORKER_DEGRADED';
      this._requestsPerMinute.recordOutcome(op, 'refused');
      throw err;
    }
    try {
      await _awaitWithAbort(this.start(), options.signal);
    } catch (error) {
      this._requestsPerMinute.recordOutcome(op, _requestCountOutcome(error));
      throw error; // RETHROW: attribution must not change a failed start into a success
    }
    if (options.signal?.aborted) {
      this._requestsPerMinute.recordOutcome(op, 'error');
      throw _abortError(options.signal);
    }
    if (!this._worker) {
      this._requestsPerMinute.recordOutcome(op, 'refused');
      throw new Error('DB owner worker is not running');
    }
    const requestId = this._nextRequestId++;
    const timeoutMs = _durationMs(options.timeoutMs, this.requestTimeoutMs);
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
    const priority = options.priority === 'urgent' ? 'urgent'
      : (options.priority === 'low' ? 'low' : undefined);
    const cancelBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const cancelView = new Int32Array(cancelBuffer);
    return await new Promise((resolve, reject) => {
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const pending = this._pending.get(requestId);
          if (!pending) return;
          this._releaseWorkSignal(pending);
          this._pending.delete(requestId);
          if (pending.abortHandler) pending.signal?.removeEventListener?.('abort', pending.abortHandler);
          Atomics.store(cancelView, 0, 1);
          try {
            this._worker?.postMessage({ type: 'cancel', requestId });
          } catch (error) {
            this.errorSink.report('worker-ipc:cancel', error);
          }
          if (_isRowCursorWrite(op, payload)) {
            const sourceIds = _rowCursorSourceIds(payload);
            // Keep the request record until a response/worker failure resolves the
            // uncertainty, but stop trusting the pre-timeout cursor immediately.
            this._uncertainCursorWrites.set(requestId, sourceIds);
            this._invalidateRowCursorSources(sourceIds, { all: sourceIds.length === 0 });
          }
          this._status.pendingClientRequests = this._pending.size;
          // Remember this request so a response that arrives AFTER now
          // (the worker was busy, then finished) is attributable as [db-owner-late].
          this._recordTimedOut(requestId, {
            op,
            action: this._actionForPayload(payload),
            enqueuedAt: pending.enqueuedAt,
            startedAt: pending.startedAt || 0,
            timedOutAt: Date.now(),
          });
          // Name the op that OCCUPIED the writer at the moment of timeout,
          // read from the loop-independent heartbeat — never a postMessage round-trip.
          this._logTimeoutOccupant({ op, payload, waitedMs: timeoutMs });
          this._recordTimeout(op);
          reject(Object.assign(new Error(`DB owner worker request timed out: ${op}`), { code: 'CTM_DB_OWNER_REQUEST_TIMEOUT' })); // route-error maps this to a retryable 503
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      const signaledLane = priority === 'urgent' ? 'urgent' : (priority === 'low' ? '' : 'high');
      if (signaledLane) this._workSignal.increment(signaledLane);
      this._pending.set(requestId, {
        op, payload, resolve, reject, timer, cancelView, signaledLane,
        signal: options.signal || null, abortHandler: null,
        priority: priority || 'high', enqueuedAt: Date.now(), startedAt: 0,
      });
      if (options.signal) {
        const abortHandler = () => {
          const pending = this._pending.get(requestId);
          if (!pending) return;
          this._releaseWorkSignal(pending);
          this._pending.delete(requestId);
          if (pending.timer) clearTimeout(pending.timer);
          options.signal.removeEventListener?.('abort', abortHandler);
          Atomics.store(cancelView, 0, 1);
          try {
            this._worker?.postMessage({ type: 'cancel', requestId });
          } catch (error) {
            this.errorSink.report('worker-ipc:cancel', error);
          }
          if (_isRowCursorWrite(op, payload)) {
            const sourceIds = _rowCursorSourceIds(payload);
            this._uncertainCursorWrites.set(requestId, sourceIds);
            this._invalidateRowCursorSources(sourceIds, { all: sourceIds.length === 0 });
          }
          this._status.pendingClientRequests = this._pending.size;
          this._requestsPerMinute.recordOutcome(op, 'error');
          reject(_abortError(options.signal));
        };
        this._pending.get(requestId).abortHandler = abortHandler;
        options.signal.addEventListener?.('abort', abortHandler, { once: true });
        if (options.signal.aborted) {
          abortHandler();
          return;
        }
      }
      this._status.pendingClientRequests = this._pending.size;
      try {
        const perf = _perf();
        const expiresAt = deadline || undefined;
        const rowCursorBases = _isRowCursorWrite(op, payload)
          ? rowCursorRegistry.transport(_rowCursorSourceIds(payload))
          : [];
        const send = () => {
          const transferred = null;
          const message = {
            type: 'request',
            requestId,
            op,
            ...(transferred ? {
              payloadBuffer: transferred.payloadBuffer,
              payloadByteOffset: transferred.payloadByteOffset,
              payloadByteLength: transferred.payloadByteLength,
            } : { payload }),
            priority,
            expiresAt,
            deadline,
            cooperativeSlice: !!cooperativeCapabilities.get(this)
              && options.cooperativeCapability === cooperativeCapabilities.get(this),
            requestClass: String(options.requestClass || (priority === 'urgent' ? 'user-blocking'
              : (priority === 'low' ? 'background' : 'interactive'))),
            coalesceKey: String(options.coalesceKey || ''),
            cancelBuffer,
            rowCursorBases,
          };
          this._worker.postMessage(message, transferred?.transferList || []);
        };
        if (perf) {
          perf.runSyncProbed(`dbWorker:postMessage:${op}`, send, {
            context: () => ({ items: _payloadSizeHint(payload) }),
          });
        } else {
          send();
        }
      } catch (err) {
        this._finishRequest(requestId, err);
      }
    });
  }

  async drain(options = {}) {
    return await this.request('drain', {}, options);
  }

  _sampleWorkerHeap() {
    const worker = this._worker;
    if (!worker || typeof worker.getHeapStatistics !== 'function') return;
    worker.getHeapStatistics().then((heapStatistics) => {
      this._status.heapStatistics = heapStatistics;
    }).catch(() => {});
  }

  // The up-to-`limit` OLDEST client requests still outstanding on this
  // worker, each { op, ageMs, started } -- what a memory step should be read against. One pass over
  // the Map with a bounded insert (never a sort of the whole pending set: this runs on the sampler path).
  _oldestPendingOps(limit = 5) {
    const now = Date.now();
    const oldest = [];
    for (const pending of this._pending.values()) {
      const entry = {
        op: String(pending?.op || 'unknown'),
        ageMs: Math.max(0, now - (Number(pending?.enqueuedAt) || now)),
        started: Number(pending?.startedAt) > 0,
      };
      let at = oldest.length;
      while (at > 0 && oldest[at - 1].ageMs < entry.ageMs) at -= 1;
      if (at >= limit) continue;
      oldest.splice(at, 0, entry);
      if (oldest.length > limit) oldest.pop();
    }
    return oldest;
  }

  getStatus() {
    const s = {
      ...this._status,
      ready: this._ready,
      closed: this._closed,
      pendingClientRequests: this._pending.size,
      pendingOps: this._oldestPendingOps(),
      degraded: this.isDegraded(),
      degradedUntil: this._degradedUntil,
      consecutiveTimeouts: this._consecutiveTimeouts,
      autoRecycle: this.autoRecycle,
      recycling: !!this._recyclePromise,
      recycleCount: this._recycleCount,
      isolationRecycleCount: this._isolationRecycleCount,
      workSignal: this._workSignal.snapshot(),
      ingestAdmission: this._ingestAdmissionSignal.snapshot(),
      opQuarantine: this._opQuarantine.snapshot(),
      // The last 30 one-minute request buckets, oldest first. Reaches
      // perf-summary (lib/perf-summary.js:196 passes this whole status through as
      // workers.dbOwner) and the diagnostics routes with no change to either.
      requestsPerMinute: this._requestsPerMinute.snapshot(),
      lastStatusAt: this._lastStatusAt,
      dbPath: this.dbPath,
      role: this.role,
      resourceLimits: { ...this.resourceLimits },
      workerActiveMs: 0,
    };
    s.workerActiveMs = s.workerActive && s.workerActiveSince
      ? Math.max(0, Date.now() - s.workerActiveSince)
      : 0;
    return s;
  }

  poolHasCapacity(requestClass = 'interactive') {
    if (this._closed || this._recyclePromise || this.isDegraded()) return false;
    const lane = requestClass === 'user-blocking' || requestClass === 'urgent' ? 'urgent'
      : (requestClass === 'background' || requestClass === 'batch' || requestClass === 'low'
        || requestClass === 'maintenance' ? 'low' : 'high');
    const depths = this._status.queueDepths || {};
    const capacities = this._status.queueCapacities || { urgent: 64, high: 256, low: 512 };
    const fallback = lane === 'urgent' ? 64 : (lane === 'low' ? 512 : 256);
    return Number(depths[lane] || 0) < Number(capacities[lane] || fallback);
  }

  getIngestAdmissionStatus() {
    return this._ingestAdmissionSignal.snapshot();
  }

  // Ping the worker out-of-band and wait (briefly) for the fresh status before
  // snapshotting — the /api/diagnostics/db-owner view of a possibly-wedged worker.
  // Resolves with the current snapshot on timeout (e.g. worker thread dead).
  async refreshStatus(timeoutMs = 500) {
    if (this._worker && this._ready) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.max(50, Number(timeoutMs) || 500));
        if (typeof timer.unref === 'function') timer.unref();
        this._statusWaiters.push(() => { clearTimeout(timer); resolve(); });
        this.pingStatus();
      });
    }
    return this.getStatus();
  }

  // Resolves (never rejects) with {ok, closed: 'clean'|'timed_out'|'post_failed',
  // durationMs,...}; the timeout/postMessage-throw race lives in
  // lib/db-owner-close-evidence.js's raceWorkerClose, which never terminates the worker
  // — a timed-out/post_failed close leaves the worker thread running.
  async close(options = {}) {
    if (this._closed) return { ok: true, closed: 'clean', durationMs: 0 };
    const worker = this._worker;
    this._closed = true;
    _unregisterActiveClient(this);
    const stopWatchdog = () => {
      if (!this._stopParentWedgeWatchdog) return;
      try { this._stopParentWedgeWatchdog(); } catch { /* expected: stop() is a plain clearInterval wrapper; a throw here must not block the rest of close() */ }
      this._stopParentWedgeWatchdog = null;
    };
    if (!worker) {
      stopWatchdog();
      this._rejectAllPending(dbOwnerClosedError('clean'));
      return { ok: true, closed: 'clean', durationMs: 0 };
    }
    const result = await raceWorkerClose(worker, {
      timeoutMs: _durationMs(options.timeoutMs, this.closeTimeoutMs),
      snapshotActive: () => ({
        active: describeWorkerActiveStructured({
          heartbeat: this._heartbeat, status: this._status, pending: this._pending,
        }),
        pending: this._pending.size,
        queueDepths: this._status.queueDepths || null,
      }),
    });
    stopWatchdog();
    this._ready = false;
    this._worker = null;
    this._rejectAllPending(dbOwnerClosedError(result.closed));
    return result;
  }

  _finishRequest(requestId, error, result) {
    const pending = this._pending.get(requestId);
    if (!pending) return;
    this._releaseWorkSignal(pending);
    this._pending.delete(requestId);
    this._status.pendingClientRequests = this._pending.size;
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.abortHandler) {
      pending.signal?.removeEventListener?.('abort', pending.abortHandler);
    }
    // The request settled on the worker's reply (or on a postMessage failure) —
    // attribute it to the op the client recorded at request() time.
    this._requestsPerMinute.recordOutcome(pending.op, error ? _requestCountOutcome(error) : 'ok');
    if (error) {
      const err = _requestError(error); // never writes onto an Error this client did not build
      const cleanupError = hydrateCleanupError(error.cleanupError);
      if (cleanupError) err.cleanupError = cleanupError;
      pending.reject(err);
    } else {
      // An in-time reply proves the worker is draining — clear the breaker.
      this._recordSuccess();
      if (result && typeof result === 'object' && Object.isExtensible(result)) {
        try {
          Object.defineProperty(result, '__ctmOwnerTiming', {
            enumerable: false,
            configurable: false,
            value: Object.freeze({
              enqueuedAt: pending.enqueuedAt,
              startedAt: pending.startedAt || 0,
              completedAt: Date.now(),
              queueMs: pending.startedAt
                ? Math.max(0, pending.startedAt - pending.enqueuedAt)
                : 0,
            }),
          });
        } catch {}
      }
      pending.resolve(result);
    }
  }

  _recycleWorker(reason, options = {}) {
    const forced = options.force === true;
    if ((!this.autoRecycle && !forced) || this._closed || this._recyclePromise) return;
    const worker = this._worker;
    const err = new Error(`DB owner worker recycled: ${reason}`);
    err.code = options.isolation
      ? 'CTM_DB_OWNER_ISOLATION_RECYCLED'
      : 'CTM_DB_OWNER_WORKER_RECYCLED';
    err.retryable = true;
    this._recycleCount += 1;
    if (options.isolation) this._isolationRecycleCount += 1;
    this._ready = false;
    this._status.ready = false;
    _unregisterActiveClient(this);
    this._invalidatePendingRowCursors();
    // Attribute the burst a recycle is about to reject — how many
    // client requests are in flight and of which ops — BEFORE _rejectAllPending clears them.
    this._logRecyclePending();
    this._rejectAllPending(err);
    this._recyclePromise = Promise.resolve()
      .then(() => worker ? worker.terminate() : undefined)
      .catch(() => undefined)
      .then(() => {
        this._worker = null;
        this._startPromise = null;
        if (this._closed) return undefined;
        return this.start();
      })
      .catch((error) => {
        if (!this._closed) this.logger?.error?.(`[ctm-db-worker] recycle failed: ${error.message}`);
      })
      .finally(() => { this._recyclePromise = null; });
  }

  // Turns a worker death from a mystery into a one-line diagnosis: what op(s) the
  // client had in flight, plus what the worker itself last reported executing
  // (workerActive/workerActiveHint, populated from 'status'/'started' messages —
  // may lag the true op by one status tick, but is the best last-known signal we
  // have once the worker is gone). Logged BEFORE _rejectAllPending clears _pending.
  _logWorkerDeathAttribution(reason) {
    try {
      const inFlight = Array.from(this._pending.values())
        .map((pending) => _summarizeOpForAttribution(pending.op, pending.payload));
      const workerReported = this._status?.workerActive
        ? `${_summarizeOpForAttribution(this._status.workerActive, {})} hint=${this._status.workerActiveHint || ''}`
        : '(none reported)';
      // An 'error' and 'exit' event can both fire for the SAME physical crash,
      // and a crash-loop can repeat this many times in a row — roll it up by reason
      // (60s window) instead of an unrated console.error per death event.
      this._workerDeathRollup.record(
        `died (${reason})`,
        `worker-last-op=${workerReported}; pending=${inFlight.length ? inFlight.join(' | ') : '(none)'}`,
      );
    } catch (attributionError) {
      try { this.logger?.error?.(`[ctm-db-worker] death attribution failed: ${attributionError.message}`); } catch {}
    }
  }

  // One line per recycle attributing the pending burst it rejects.
  // Top 10 ops by count. Report-only: never changes what is rejected or how.
  _logRecyclePending() {
    const canLog = this.logger && typeof this.logger.warn === 'function';
    if (!canLog) return;
    try {
      const counts = new Map();
      for (const pending of this._pending.values()) {
        const op = pending?.op || 'unknown';
        counts.set(op, (counts.get(op) || 0) + 1);
      }
      const byOp = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([op, count]) => `${op}:${count}`)
        .join(',');
      this.logger.warn(
        `[db-owner-recycle-pending] writer=${this.writer} total=${this._pending.size} byOp=${byOp || 'none'}`
      );
    } catch { /* expected: the burst is about to be rejected regardless; a logger failure must not block recycle */ }
  }

  _rejectAllPending(err) {
    const pending = Array.from(this._pending.values());
    this._pending.clear();
    this._status.pendingClientRequests = 0;
    for (const req of pending) {
      this._releaseWorkSignal(req);
      if (req.timer) clearTimeout(req.timer);
      if (req.abortHandler) {
        req.signal?.removeEventListener?.('abort', req.abortHandler);
      }
      // A worker death / recycle / close rejects work the client had already
      // accepted — "refused: not running", the other half of the storm's refusals.
      this._requestsPerMinute.recordOutcome(req.op, 'refused');
      req.reject(err);
    }
  }

  _releaseWorkSignal(pending) {
    if (!pending?.signaledLane) return;
    this._workSignal.decrement(pending.signaledLane);
    pending.signaledLane = '';
  }

  _invalidatePendingRowCursors() {
    const affected = new Set();
    let invalidateAll = false;
    let foundCursorWrite = false;
    for (const pending of this._pending.values()) {
      if (!_isRowCursorWrite(pending.op, pending.payload)) continue;
      foundCursorWrite = true;
      const ids = _rowCursorSourceIds(pending.payload);
      if (ids.length === 0) invalidateAll = true;
      for (const id of ids) affected.add(id);
    }
    for (const ids of this._uncertainCursorWrites.values()) {
      foundCursorWrite = true;
      if (ids.length === 0) invalidateAll = true;
      for (const id of ids) affected.add(id);
    }
    this._uncertainCursorWrites.clear();
    if (foundCursorWrite) {
      this._invalidateRowCursorSources([...affected], { all: invalidateAll });
    }
  }

  _invalidateRowCursorSources(sourceIds, options = {}) {
    const affected = new Set((sourceIds || []).map((id) => String(id || '').trim()).filter(Boolean));
    const invalidateAll = options.all === true;
    if (invalidateAll) {
      rowCursorRegistry.clear();
    } else {
      for (const id of affected) {
        const ownerId = rowCursorRegistry.get(id)?.ctmSessionId;
        if (ownerId) rowCursorRegistry.removeForCtmSession(ownerId);
        else rowCursorRegistry.remove(id);
      }
    }
    if ((invalidateAll || affected.size > 0) && this.onCursorInvalidated) {
      try { this.onCursorInvalidated(invalidateAll ? [] : [...affected]); } catch {}
    }
  }
}

function createDbOwnerWorkerClient(options = {}) {
  return new CtmDbOwnerWorkerClient(options);
}

function _wedgeDumpDir() {
  return path.join(homeDirectory(), '.memda', 'logs');
}

// Same dump SHAPE the worker writes today (workers/db-owner-worker.js's
// _writeWedgeDump, ~:240-269) — same directory, same `ctm-dbowner-wedge-<ts>.json`
// filename pattern — so existing tooling that reads that directory keeps working.
// `detectedBy: 'parent'` distinguishes the two sources: this one fires for
// wedges the worker's OWN watchdog cannot (a synchronous block on its own loop).
// ASYNC by design. This runs on the MAIN thread (unlike the worker's own
// _writeWedgeDump, which is on the worker thread and may block it freely). A
// synchronous mkdirSync/writeFileSync here would stall the main event loop —
// which would make this watchdog a cause of the very class of stall it exists to
// report, and `bin/main-thread-lint.js` correctly rejects it. A wedge dump fires
// at most once per episode, so the extra tick costs nothing.
async function _writeParentWedgeDump(client, info) {
  try {
    const dir = _wedgeDumpDir();
    await fs.promises.mkdir(dir, { recursive: true });
    const payload = {
      at: Date.now(),
      detectedBy: 'parent',
      op: info.opName,
      opId: info.opId,
      activeSince: info.activeSince,
      activeMs: info.ageMs,
      beat: info.beat,
      dbPath: client?.dbPath || '',
    };
    const file = path.join(dir, `ctm-dbowner-wedge-${Date.now()}.json`);
    await fs.promises.writeFile(file, JSON.stringify(payload, null, 2));
    try { client?.logger?.error?.(`[db-owner-parent-watchdog] wrote ${file}`); } catch { /* expected: the dump file is already written; a logger failure must not turn a successful dump into a thrown error */ }
    return { file, payload };
  } catch (error) {
    try { client?.logger?.error?.(`[db-owner-parent-watchdog] dump failed: ${error.message}`); } catch { /* expected: the dump already failed; a logger failure here has no further effect and must not mask the caller's onWedge callback running */ }
    return null;
  }
}

// Runs entirely
// on the PARENT's event loop, polling a SharedArrayBuffer the worker writes with
// Atomics — so unlike workers/db-owner-worker.js's own setInterval watchdog
// (:206-231), this one keeps working when the worker's loop is the thing that's
// blocked. Exported standalone (not just wired into the client's constructor) so
// tests can drive it directly with a short pollMs/hogMs/wedgeMs without waiting
// out the production defaults.
//
// Returns stop(). The interval is unref()'d so it never holds the process open.
function startParentWedgeWatchdog(client, heartbeat, options = {}) {
  const pollMs = Math.max(25, _durationMs(options.pollMs, DEFAULT_PARENT_WATCHDOG_POLL_MS));
  const hogMs = _durationMs(options.hogMs, DEFAULT_PARENT_WATCHDOG_HOG_MS);
  const wedgeMs = _durationMs(options.wedgeMs, DEFAULT_PARENT_WATCHDOG_WEDGE_MS);
  const onHog = typeof options.onHog === 'function' ? options.onHog : null;
  const onWedge = typeof options.onWedge === 'function' ? options.onWedge : null;
  // Per-episode dedupe: an "episode" is one continuous (opId, activeSince) pair.
  // hog/wedge each fire at most once per episode, matching the worker-side
  // watchdog's activeBudgetLogged/activeWedgeDumped flags.
  let episodeOpId = 0;
  let episodeStartedAt = 0;
  let hogFiredThisEpisode = false;
  let wedgeFiredThisEpisode = false;

  const timer = setInterval(() => {
    let snapshot;
    try { snapshot = heartbeat.read(); }
    catch { return; /* expected: a read failure must not crash the poll loop; next tick retries */ }
    if (!snapshot || snapshot.opId === 0) {
      episodeOpId = 0;
      episodeStartedAt = 0;
      hogFiredThisEpisode = false;
      wedgeFiredThisEpisode = false;
      return;
    }
    if (snapshot.opId !== episodeOpId || snapshot.activeSince !== episodeStartedAt) {
      episodeOpId = snapshot.opId;
      episodeStartedAt = snapshot.activeSince;
      hogFiredThisEpisode = false;
      wedgeFiredThisEpisode = false;
    }
    const opName = opNameForId(snapshot.opId) || `op#${snapshot.opId}`;
    const ageMs = snapshot.activeMs;
    if (hogMs > 0 && ageMs >= hogMs && !hogFiredThisEpisode) {
      hogFiredThisEpisode = true;
      if (onHog) {
        try { onHog({ opId: snapshot.opId, opName, ageMs, snapshot }); } catch { /* expected: caller-supplied hook; a throw must not break the poll interval for the next tick */ }
      } else {
        try {
          client?.logger?.warn?.(
            `[db-owner-parent-watchdog] op='${opName}' ageMs=${Math.round(ageMs)} (parent-observed, detectedBy=parent)`
          );
        } catch { /* expected: same as above — a logger failure must not break the poll interval */ }
      }
    }
    if (wedgeMs > 0 && ageMs >= wedgeMs && !wedgeFiredThisEpisode) {
      wedgeFiredThisEpisode = true;
      // The dump write is async (main-thread safety — see _writeParentWedgeDump).
      // onWedge is invoked only after it settles so the callback always receives a
      // path that already exists on disk. Errors are swallowed inside the helper,
      // which resolves to null rather than rejecting, so this chain cannot reject.
      _writeParentWedgeDump(client, {
        opId: snapshot.opId, opName, ageMs, activeSince: snapshot.activeSince, beat: snapshot.beat,
      }).then((dump) => {
        if (!onWedge) return;
        try { onWedge({ opId: snapshot.opId, opName, ageMs, snapshot, dump }); } catch { /* expected: caller-supplied hook; the dump is already written regardless of this callback's outcome */ }
      });
    }
  }, pollMs);
  if (typeof timer.unref === 'function') timer.unref();

  return function stop() {
    clearInterval(timer);
  };
}

module.exports = {
  CtmDbOwnerWorkerClient,
  createDbOwnerWorkerClient,
  requestOnActiveDbOwner,
  getActiveClientForDbPath,
  startParentWedgeWatchdog,
  // Exported so the ring/key-bound/flag behaviour can be unit-tested with an
  // injected clock (the client itself spawns a worker and has no time injection).
  DbOwnerRequestsPerMinute,
};
