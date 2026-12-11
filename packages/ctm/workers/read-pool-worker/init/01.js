'use strict';
const S = require('../state');
const parseJson = require('../parts/02-parse-json');
const scopedRow = require('../parts/03-scoped-row');
const pump = require('../parts/05-pump');


S.readPoolEnvironment = require('../../read-pool-environment');
require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

// Read/parse pool worker.
//
// One of N identical workers managed by lib/read-pool-client.js. Its job is to
// take CPU/IO-heavy filesystem work off the main event loop: parsing JSONL
// conversation transcripts (often 1–10MB `JSON.parse`) and batch `fs.stat`
// scans. These block the main thread for seconds and stall keystroke echo when
// many sessions are open (see lib/perf-tracker.js + the [perf-lag] log).
//
// The main thread resolves file paths via fast indexed SQLite lookups and
// passes them in as payload. The worker opens lazy read-only WAL handles
// (_readonlyDb, _readonlyDomainDb), recycled at 900 s / 5,000 ops, and sets
// query_only on each. The offline rollout compactor is the one filesystem mutation here;
// it runs only from an explicit batch operation with its own process-state guard.
//
// Speaks the same message protocol as workers/db-owner-worker.js (ready /
// request / response / status / close) so it can share the client transport.

{ const __split_t = require('../runtime-projection-ops'); S.runRuntimeProjectionOp = __split_t.runRuntimeProjectionOp; S.runRuntimeHistoryOp = __split_t.runRuntimeHistoryOp; }
{ const __split_t = require('../conversation-page-ops'); S.runConversationProjectionOp = __split_t.runConversationProjectionOp; S.runConversationPageOp = __split_t.runConversationPageOp; S.runHistoryRenderOp = __split_t.runHistoryRenderOp; }
{ const __split_t = require('../transcript-history-ops'); S.runTranscriptReadOp = __split_t.runTranscriptReadOp; S.runTranscriptHistoryOp = __split_t.runTranscriptHistoryOp; }
{ const __split_t = require('node:worker_threads'); S.parentPort = __split_t.parentPort; S.workerData = __split_t.workerData; }

{ const __split_t = require('../../../lib/env-flags'); S.boolFlag = __split_t.boolFlag; }
S.fs = require('node:fs'), S.path = require('node:path');
{ const __split_t = require('../../../lib/read-pool-payload-summary'); S._summarizePayload = __split_t._summarizePayload; }
S.transcriptSource = require('../../../lib/transcript-source');
{ const __split_t = require('../../../lib/agent-title-backfill-read'); S.readAgentTitleBackfillPage = __split_t.readAgentTitleBackfillPage; }
{ const __split_t = require('../../../lib/worker-error-metadata'); S.serializeCleanupError = __split_t.serializeCleanupError; }
{ const __split_t = require('../../../lib/error-sink'); S.createErrorSink = __split_t.createErrorSink; }
{ const __split_t = require('../../../lib/read-pool-op-registry'); S.getReadPoolOp = __split_t.getReadPoolOp; S.getUndeclaredReadPoolOpError = __split_t.getUndeclaredReadPoolOpError; }
{ const __split_t = require('../../../lib/worker-payload-transfer'); S.decodeTransferPayload = __split_t.decodeTransferPayload; }
// Live zstd contexts for this worker's status memory.
{ const __split_t = require('../../../lib/transcript-archive-codec'); S.liveDecoderCount = __split_t.liveDecoderCount; }
{ const __split_t = require('../../../lib/cancel-cadence'); S.createCancelCadence = __split_t.createCancelCadence; }
{ const __split_t = require('../../../lib/session-image-ref-reader'); S.readSessionImageRefsFromDir = __split_t.readSessionImageRefsFromDir; }
{ const __split_t = require('../../../lib/read-pool-output-bound'); S.createStreamingByteBound = __split_t.createStreamingByteBound; }
{ const __split_t = require('../../../lib/read-pool-schema-statement'); S._schemaStatement = __split_t._schemaStatement; S._hasTable = __split_t._hasTable; }
{ const __split_t = require('../../../lib/read-pool-history-context'); S.captureHistoryReaderContext = __split_t.captureHistoryReaderContext; }
S.runtimeApprovalV2 = require('../../../lib/runtime-approval-store-v2');
{ const __split_t = require('../../../lib/memda-permission-reconcile-query'); S.runMemdaPermissionReconcileRead = __split_t.runMemdaPermissionReconcileRead; }
{ const __split_t = require('../../../lib/recent-session-visibility'); S.observeRecentCatalogBacking = __split_t.observeRecentCatalogBacking; } S.remoteCommandQueries = require('../../../lib/remote-command-queries'); S.rootJobReadWorker = require('../../../lib/root-job-read-worker');
S.sourceExists = (value) => !!value && S.fs.existsSync(require('../../../lib/claude-desktop-sessions').sourcePathForStat(value)); S.ready = false;
S.errorSink = S.createErrorSink({ name: 'worker:read-pool' });
// Immutable bootstrap identity for THIS worker module instance, captured ONCE at module
// initialization from `workerData` (bound by the spawning thread, never read from a
// request/message payload and never re-read later). Missing/invalid data simply yields
// null -- every existing op keeps working. Two bounded consumers: _status() reports it as
// consistency metadata, and the v4 branch below passes it as the caller's snapshot identity for
// the bytes it reads. It is
// persisted-namespace syntax for that read, never DB/source completeness, canonical-source
// selection or cursor/continuation authority.
S.historyReaderContext = S.captureHistoryReaderContext(S.workerData?.historyReaderContext);
S.closing = false;
S.active = null;
S.enqueued = 0;
S.completed = 0;
S.failed = 0;
S.queue = [];

// The fatal-path
// breadcrumb. THIS worker thread (never the main thread) opens one file per worker and writes a
// fixed 4096-byte record at offset 0 before every op, plus an idle record after. A V8 fatal OOM
// aborts the whole process, so only a synchronous write that PRECEDES the op survives. `breadcrumbPath`
// is absent/'' when the feature is off, which is the entire switch on this side.
S.breadcrumbPath = typeof S.workerData?.breadcrumbPath === 'string' ? S.workerData.breadcrumbPath : '';
S.workerIndex = Number.isInteger(S.workerData?.workerIndex) ? S.workerData.workerIndex : 0;
S.BREADCRUMB_RECORD_BYTES = 4096;
S._breadcrumbFd = -1;
S._breadcrumbDisabled = false;
S._breadcrumbOpen = function _breadcrumbOpen() {
  if (S._breadcrumbFd >= 0) return true;
  if (S._breadcrumbDisabled || !S.breadcrumbPath) return false;
  try {
    S.fs.mkdirSync(S.path.dirname(S.breadcrumbPath), { recursive: true });
    S._breadcrumbFd = S.fs.openSync(S.breadcrumbPath, 'w+');
    return true;
  } catch {
    // expected: an unwritable breadcrumb dir disables the feature for this worker only -- it must
    // never fail the op it is trying to describe
    S._breadcrumbDisabled = true;
    return false;
  }
};
S._breadcrumbWrite = function _breadcrumbWrite(record) {
  if (S._breadcrumbFd < 0 && !S._breadcrumbOpen()) return;
  try {
    let json = JSON.stringify(record);
    // A record must never be torn by truncation: drop the (already-bounded) payload summary if the
    // serialized form would not fit, keeping the record valid JSON.
    if (Buffer.byteLength(json, 'utf8') > S.BREADCRUMB_RECORD_BYTES) {
      json = JSON.stringify({ ...record, payloadSummary: '[truncated]' });
    }
    const buf = Buffer.alloc(S.BREADCRUMB_RECORD_BYTES, 0x20); // 0x20 = space pad
    buf.write(json, 0, Math.min(Buffer.byteLength(json, 'utf8'), S.BREADCRUMB_RECORD_BYTES), 'utf8');
    S.fs.writeSync(S._breadcrumbFd, buf, 0, S.BREADCRUMB_RECORD_BYTES, 0);
  } catch {
    // expected: a breadcrumb write is best-effort and must never fail the op it describes
  }
};
S._breadcrumbBusy = function _breadcrumbBusy(task) {
  S._breadcrumbWrite({
    state: 'busy',
    pid: process.pid,
    worker: S.workerIndex,
    op: task?.op || 'unknown',
    class: task?.requestClass || '',
    startedAt: Date.now(),
    // Same bounded summary the main-thread death attribution logs (lib/read-pool-payload-summary.js):
    // never any row/transcript text.
    payloadSummary: S._summarizePayload(task?.payload),
  });
};
S._breadcrumbIdle = function _breadcrumbIdle() {
  if (S._breadcrumbFd < 0) return;
  S._breadcrumbWrite({ state: 'idle', pid: process.pid, worker: S.workerIndex, endedAt: Date.now() });
};
// Test-only retained allocations (see the `ping` allocMb hook). Bounded to
// 4 entries; unused unless CTM_READ_POOL_TEST_OPS=1.
S._perfTestHoldings = [];
S.JSON_FRAME_MAX_BYTES = 60 * 1024;
S.JSON_STRING_PART_BYTES = 24 * 1024;
// readCanonicalAgentEvents blast-radius bound. This was 10000 events/session with
// FULL event payloads, times up to 64 sessions per call (server.js
// _hydrateCanonicalAgentEventCaches) — a single call could materialize hundreds of
// thousands of hydrated event objects at once, a prime suspect for the read-pool
// worker OOM-kills observed during import-heavy boot storms. It's a cache-warm read
// (agentSessionKernel.hydrateCanonicalEventCache just seeds a recent-event LRU used
// for resume/replay), not an authoritative full-history read, so truncating to the
// most recent N events per session (newestFirst) is safe — older history is served
// from the canonical DB on demand, not from this warm cache.
S.CANONICAL_AGENT_EVENTS_LIMIT = Math.max(100, Number(
  S.readPoolEnvironment.CTM_CANONICAL_AGENT_EVENTS_LIMIT) || 2000);

// Lazy so the worker boots instantly and a parser require error surfaces per
// request (as a normal op failure) instead of crashing the whole pool at boot.
S.parser = null;

// Lazy singleton scrollback-archive store handle. Read-only usage here (this worker
// never calls append()), so the background flush/seal timer scrollback-archive-store.js's
// module doc describes only ever starting from append() never engages for this process — each
// 'readScrollbackArchive' request just reads whatever is already on disk. Same module the main
// thread would use if it ever read the archive directly (parity by construction); the point of
// routing through this worker is that it never does.
S._scrollbackArchiveStore = null;

// Opportunity A follow-up: a READ-ONLY connection used only for the recent-sessions
// rebuild (getAllSessionsData — a ~700ms window-function query). Running it here keeps
// it off the main event loop. Read-only + lazy: opened on first use, cached per dbPath,
// never writes, never changes journal_mode (WAL readers don't need to). This is the one
// DB touch of the lazy read-only handles (see header), scoped to a pure read.
S._roDb = null;
S._roDbPath = null; process.nextTick(() => { const auto = require('../../../lib/automated-submission-index'); auto.setAutomationIndex(auto.createAutomatedSubmissionIndex({ getDb: () => (S._roDbPath ? parseJson._readonlyDb(S._roDbPath) : null), getCoreDb: () => (S._roDbPath ? parseJson._readonlyRoutedDb(S._roDbPath) : null) })); }); // this process runs the v4/contract-2 page ops, so it wires its own ledger index over the read-only brain DB the op opened (null before any op: nothing tagged)
S._roDbOpenedAt = 0;
S._roDbOpsServed = 0;
S._roConnRecycleEnabled = S.readPoolEnvironment.CTM_READ_CONN_RECYCLE !== '0';
S._roConnMaxAgeMs = Math.max(1, Number(
  S.readPoolEnvironment.CTM_READ_CONN_MAX_AGE_MS ?? S.readPoolEnvironment.CTM_RO_CONN_MAX_AGE_MS,
) || 900 * 1000);
S._roConnMaxOps = Math.max(1, Number(S.readPoolEnvironment.CTM_RO_CONN_MAX_OPS) || 5000);
S._roRecycleRequested = false;
S._roRecycleRequestIds = [];

// An EXPLICIT read-only handle on a domain's sibling file, for the few read-pool queries that
// genuinely span domains (row-cursor-registry's _knownSourceIds reads core ctm_sessions AND
// firehose session_message_rows; canonical-conversations-query joins core agent_sessions to
// firehose message rows). Deliberately NOT done by ATTACHing the siblings onto the base
// handle: rename-at-flip exists so a MIS-routed read fails loud with "no such table" instead
// of silently diverging (asserted by p3-read-pool-domain-tagging). Attaching would
// make every un-routed read resolve transparently and hide exactly the routing bugs that
// property is there to surface. So only a caller that KNOWS it needs another domain opens it.
// Memoized per (path,domain); returns null when the sibling isn't applicable/present, and
// callers fall back to the base handle (correct flag-off and pre-flip, where they're the same
// data). Never throws.
S._roDomainDbs = new Map(); // `${basePath}::${domain}` -> handle | null
S._roOwnerCoreDbs = new Map(); // `${basePath}::owner-core` -> readable authoritative core handle
S._ownerAuthFlippedBasePaths = new Set();

// Flip-aware routed READ handle. A read-pool op that reads flipped CORE/TELEMETRY tables would
// otherwise use the base file (_readonlyDb) and hit "no such table" post-flip. This wraps the base
// handle in a Proxy that routes each .prepare/.exec to the correct domain's read-only handle by
// the (first concrete) table the SQL names: core/telemetry tables to their sibling file ONCE that
// domain has flipped, and everything else — firehose, base-resident, unknown, and pre-flip
// core/telemetry (base still authoritative) — to the base handle. This mirrors db.js getDomainDb()'s
// flip-awareness. Flip state is read from the base `settings` table (base-resident) with a short TTL
// memo, sticky once flipped (a flip never reverts in normal operation). Only SINGLE-domain queries
// route this way — an op that JOINs across two domain FILES must still fetch per-domain + join in JS
// (those ops pass explicit coreDb/telemetryDb handles and are left as-is). .close() is a no-op (the
// wrapped/sibling handles are pooled and closed by their own lifecycle).
S._flipMemo = new Map();
// Schema probes
// (`sqlite_master` / `sqlite_schema` reads) name the schema itself, not a routable table — the
// target table is a bound PARAMETER, invisible to `handleFor`'s SQL-text scan, so every probe was
// answered by the BASE file. Post-flip that is the wrong file: core/telemetry tables live only in
// their sibling and the base copy is renamed `_retired_split__<table>`, so `_hasTable(db,
// 'ctm_sessions')` reported a flipped core table as MISSING and the resolver never read the
// transcript path it already stores (measured live: a Codex session that should resolve in ~2 ms
// took 13-15 s). A schema probe must instead union the AUTHORITATIVE schema of every flipped
// domain, then the base — the same handles `handleFor()` routes to, just keyed by hand.


// the bounded read-only identity facts an initial-create eligibility check needs. The legacy
// projection below answers "what should a RESUME use" and resolves the requested id through the
// alias table, so its `resolved: null` / absent rows can never prove the ORIGINAL requested id is
// fresh. This reads ONLY the original payload values, and reports per candidate whether a row with
// EXACTLY that key exists on the ONE authoritative physical core handle.
//
// Fail-closed: a missing required table, an unreadable schema, a failed row
// read, or an ambiguous (collation/lookalike) key is NEVER `known: false` -- it is `unavailable` or
// `invalid`, so "I could not check" can never be mistaken for "this id does not exist". The schema
// assertion and every row read share the SAME handle, chosen by `_sessionExistenceHandle` below
// from the ACTUAL durable routing evidence -- never `_hasTable` (whose catch -> false turns a read
// error into absence), never the routed schema union, and never `__routeForTable`, whose fallbacks
// can answer from stale base rows. Read-only by construction: SELECTs only, no writes, PRAGMAs,
// boot or migration. No row/exception/path/token/argv/env text enters the DTO.

S.IDENTITY_KEY_MISMATCH = Symbol('identity-key-mismatch');

// Attribute CPU and heap to
// the op that actually cost them, inside the worker that runs it.
//
//   CPU: process.threadCpuUsage() -- THIS worker thread's own CPU, not the process's, so a
//            sibling worker's burn can never be charged to this op.
//   heap: v8.getHeapStatistics() rather than process.memoryUsage(). It exposes exactly the
//            two fields wanted (used_heap_size, external_memory) and skips memoryUsage()'s extra
//            uv_resident_set_memory() syscall -- measured 176 ns vs 545 ns per call on the
//            pinned node (v25.2.1); threadCpuUsage() is 728 ns. Two samples per op ≈ 1.8 µs,
//            negligible against any op that reaches a worker.
// Nothing is sampled or attached when CTM_PERF_ATTRIBUTION=0.
S._perfAttributionOn = () => S.boolFlag('CTM_PERF_ATTRIBUTION', true);
S._threadCpu = typeof process.threadCpuUsage === 'function'
  ? () => process.threadCpuUsage()
  : () => ({ user: 0, system: 0 });

// The transcript resolver finds archived and pinned files through the manifest: every op that names the
// database also tells the resolver which read handle to consult.
S._manifestDbPath = '';
S.transcriptSource.setDefaultManifestSource({ db: () => (S._manifestDbPath ? parseJson._readonlyDb(S._manifestDbPath) : null) });

// Defense-in-depth backstop. The (a) fix above closes the *specific* two-arg
// .then() bug, but nothing guarantees some other future promise chain in this file (or
// a dependency) never leaves a rejection unhandled. Without this, that failure mode is
// silent from the caller's point of view — they just hang until their own client-side
// timeout fires, with no diagnostic in ctm.err pointing at which op/worker was involved.
//
// This does NOT attempt to keep the worker alive: we cannot safely tell a benign fault
// apart from a genuinely fatal one (OOM, corrupted native/V8 state, ...) here, so it
// re-throws after reporting. For a real OOM (ERR_WORKER_OUT_OF_MEMORY) or an explicit
// exit, that re-throw preserves Node's existing fatal-crash behavior — this handler
// only makes sure (1) the caller of whatever was active gets an error response instead
// of silence, and (2) there is a one-line log pointing at op + fault kind before the
// crash. `_lastFaultRequestId` guards against a double post: throwing back out of an
// unhandledRejection handler surfaces AGAIN as uncaughtException (Node re-dispatches
// it to registered 'uncaughtException' listeners), which would otherwise post a second
// response for the same requestId.
S._lastFaultRequestId = null;

process.on('unhandledRejection', (err) => pump._reportWorkerFault('unhandledRejection', err));
process.on('uncaughtException', (err) => pump._reportWorkerFault('uncaughtException', err));

if (S.parentPort) {
  S.parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'request') { pump._enqueue(msg); return; }
    if (msg.type === 'status') { scopedRow._postStatus(); return; }
    if (msg.type === 'cancel') { pump._cancel(msg.requestId); return; }
    if (msg.type === 'recycle-conn') { parseJson._requestReadonlyRecycle(msg.requestId); return; }
    if (msg.type === 'close') {
      if (S.active) {
        const interval = setInterval(() => {
          if (S.active) return;
          clearInterval(interval);
          pump._close();
        }, 10);
        if (typeof interval.unref === 'function') interval.unref();
      } else {
        pump._close();
      }
    }
  });

  // No DB to open — signal ready immediately.
  S.ready = true;
  try {
    // Report this isolate's real V8 heap cap so the parent can log it once per spawn
    // (the 906 MB committed vs 816 MB effective-limit gap was unreadable without it). Reading it
    // in its own try so a v8 failure cannot block readiness.
    let heapSizeLimitBytes;
    // `require` inline, NOT a module-scope `S.v8` binding: the split composer merges this file into
    // one logical module with parts/03-scoped-row.js, which already declares `v8`, so a second
    // module-scope binding would be a duplicate declaration (and the audit parses that merged source).
    try { heapSizeLimitBytes = require('node:v8').getHeapStatistics().heap_size_limit; } catch { /* expected: heap-limit telemetry is optional and must not block readiness */ }
    S.parentPort.postMessage({ type: 'ready', status: scopedRow._status(), heapSizeLimitBytes });
  } catch {}
}

S.__module.exports = {
  _launchMetadataProjectionForTests: parseJson._launchMetadataProjection,
  _framedJsonBufferForTests: parseJson._framedJsonBuffer,
  _readonlyDbForTests: parseJson._readonlyDb,
  _readonlyRoutedDbForTests: parseJson._readonlyRoutedDb,
  _completeReadonlyOpForTests: parseJson._completeReadonlyOp,
  _recycleReadonlyDbForTests: parseJson._recycleReadonlyDbIfNeeded,
  _requestReadonlyRecycleForTests: parseJson._requestReadonlyRecycle,
  _setReadonlyRecycleLimitsForTests: pump._setReadonlyRecycleLimitsForTests,
  _resetReadonlyDbForTests: pump._resetReadonlyDbForTests,
  _findRuntimeInputEnvelopeProjectionForTests: parseJson._findRuntimeInputEnvelopeProjection,
  _promptSubmissionDiagnosticsProjectionForTests: parseJson._promptSubmissionDiagnosticsProjection,
  _domainFlippedForTests: parseJson._domainFlipped,
  _resetFlipMemoForTests: () => { S._flipMemo.clear(); },
  // Expose the usage-ledger sibling handle opener and the sibling-handle map so a
  // worker in-process test can assert recycle/teardown closes the ledger connection.
  _readonlyUsageLedgerDbForTests: parseJson._readonlyUsageLedgerDb,
  _roDomainDbsForTests: () => S._roDomainDbs,
};