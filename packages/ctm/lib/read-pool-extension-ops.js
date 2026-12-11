'use strict';

// Read-pool ops added after workers/read-pool-worker.js reached its size freeze
// (lint/file-size-freeze.json: frozen files only shrink). The worker's `_runOp` switch hands every op it
// does not know to runExtensionOp, so a new op is one entry here (plus its declaration in
// lib/read-pool-op-registry.js), never more lines in the frozen worker.
//
// Each handler runs INSIDE the read-pool worker thread: `ctx.readonlyRoutedDb(dbPath)` is the worker's
// flip-aware read-only handle factory, `ctx.readonlyTelemetryDb(dbPath)` its TELEMETRY handle resolver
// (the SAME `parseJson._readonlyTelemetryDb` the worker's own usage-read ops use — it returns the base
// file when the telemetry domain is not flipped, else the `telemetry.db` sibling), and
// `ctx.transferJson(value)` its result encoder.
//
// The ledger read the `readMemoryInjections` op runs — and the SAME function the pool-less
// inline reader (lib/api/agent-memory-injections.js) uses — lives in the LEAF module
// lib/memory-injections-read-op.js and is re-exported below. Keeping the body there (rather than in
// this file, which pulls lib/owner-evidence-rows.js -> lib/program/* -> bin/*) is what keeps a route
// that reaches the ledger from dragging this module's whole closure into the test-reach ratchet; see
// that file's header.

const { readMemoryInjectionsFromDb, memoryInjectionsLimit, MEMORY_INJECTIONS_DEFAULT_LIMIT, MEMORY_INJECTIONS_MAX_LIMIT } = require('./memory-injections-read-op');

const EXTENSION_OPS = Object.freeze({
  // Converge the owner-words evidence
  // read, off the request zone. The read and the row mapping live in lib/owner-evidence-rows.js.
  readOwnerEvidence: (payload, ctx) => ctx.transferJson(
    require('./owner-evidence-rows').readOwnerEvidenceInWorker(ctx.readonlyRoutedDb(payload.dbPath), payload),
  ),
  // The jsonl-reconciliation
  // metadata count, off the serial db-owner worker (whose single thread made a queued urgent op wait out
  // the whole FIREHOSE COUNT). The statement is the op's own count SQL, shared from
  // lib/jsonl-reconciliation-batch.js, so a pooled count and the op's in-worker fallback can never drift.
  reconSessionCounts: (payload, ctx) => ctx.transferJson({
    counts: require('./jsonl-reconciliation-batch')
      .readReconSessionCounts(ctx.readonlyRoutedDb(payload.dbPath), payload.sessionIds || []),
  }),
  // The trusted-root facts refresh — the repo
  // root and `origin` remote of up to 256 already-canonical roots, off the main thread. Pure fs through
  // the one parser (lib/trusted-repos.js computeRootFacts); never reads the trust list or the setting.
  trustedRootFacts: (payload, ctx) => {
    const facts = {};
    const reals = Array.isArray(payload && payload.reals) ? payload.reals.slice(0, 256) : [];
    const { computeRootFacts } = require('./trusted-repos');
    for (const real of reals) {
      if (typeof real === 'string' && real) facts[real] = computeRootFacts(real);
    }
    return ctx.transferJson({ facts });
  },
  // The injection-ledger page /
  // single-receipt read, off the request zone. lib/api/agent-memory-injections.js reads its two routes
  // through this op — a synchronous main-DB read on the serving thread is refused by
  // lib/main-db-census.js (`CTM_MAIN_DB_REQUEST_FORBIDDEN`), which the reader used to report as
  // `no_table` on a ledger holding thousands of rows.
  //
  // The `kind:'row'` read ALSO answers `in_context_ids`, whose compaction bound lives in
  // `ctm_runtime_events` — a TELEMETRY table in `<dataDir>/telemetry.db`, a DIFFERENT file from the
  // ledger (`memory_injections`, FIREHOSE, `<dataDir>/task-manager.db`). The op therefore reads TWO
  // handles: the routed ledger handle, and the telemetry handle `ctx.readonlyTelemetryDb(dbPath)`
  // resolves — the SAME flip-gated resolver the worker's usage-read ops use
  // (`_readonlyTelemetryDb`: the `telemetry.db` sibling once the telemetry domain is flipped, else the
  // base file). The routed handle is NOT flip-gated (`_readonlyRoutedDb` proxy already routes a
  // telemetry table to the sibling, but only when flipped — so the base-file fallback is right when the
  // split is off or not yet flipped, where the runtime-events table still lives on the base file). A
  // worker that supplies no resolver (an older caller) degrades to the ledger handle and the op reports
  // its closed `runtime_events_unavailable` — fail-soft, never a throw.
  readMemoryInjections: (payload, ctx) => {
    const ledgerDb = ctx.readonlyRoutedDb(payload.dbPath);
    const runtimeEventsDb = typeof ctx.readonlyTelemetryDb === 'function'
      ? (ctx.readonlyTelemetryDb(payload.dbPath) || ledgerDb)
      : ledgerDb;
    return ctx.transferJson(readMemoryInjectionsFromDb(ledgerDb, payload, runtimeEventsDb));
  },
  // The draft-create
  // cancellation-tombstone check, off the serial write queue. A pure single-row existence read of
  // the CORE terminal_draft_request_cancellations table, so the flip-aware routed handle resolves
  // the core sibling once the domain split flips. The SQL is the SAME hasDraftRequestCancellation
  // the write path uses (lib/terminal-draft-cancellation-record.js): a missing table throws here
  // too, and is never swallowed into a false answer.
  hasTerminalDraftRequestCancellation: (payload, ctx) => ctx.transferJson(
    require('./terminal-draft-request-cancellations')
      .hasDraftRequestCancellation(ctx.readonlyRoutedDb(payload.dbPath), payload.sessionId, payload.requestId),
  ),
  // Stop-compact's last-resort
  // durable floor. `ctm_runtime_events` is TELEMETRY (lib/db-domain-tables.js:393) and physically lives
  // in `<dataDir>/telemetry.db` after the domain flip — a DIFFERENT file from the base handle — so this
  // op reads the SAME flip-gated telemetry handle the worker's usage ops and `readMemoryInjections`
  // above resolve (`ctx.readonlyTelemetryDb`), never the base file. Real DDL (db/parts/04-runtime-kernel
  // js:133): id, ctm_session_id, event_type, post_tokens, created_at_ms — `created_at` is a
  // `datetime('now')` TEXT at second resolution, so `created_at_ms` is the column that keeps
  // `compaction.at` in ms. One indexed seek (`idx_ctm_runtime_events_session_type`). A missing/invalid
  // row is `null`; a real read failure (missing table, pool error) throws and the caller
  // (lib/program/park-wiring.js#persistedCompactionOf) turns it into `console.error` + null — never a
  // fire.
  readLatestCompactionEvent: (payload, ctx) => {
    const sessionId = String(payload.ctmSessionId || '').trim();
    if (!sessionId) return ctx.transferJson(null);
    const telemetryDb = typeof ctx.readonlyTelemetryDb === 'function'
      ? (ctx.readonlyTelemetryDb(payload.dbPath) || ctx.readonlyRoutedDb(payload.dbPath))
      : ctx.readonlyRoutedDb(payload.dbPath);
    const row = telemetryDb.prepare(`
      SELECT id, created_at_ms, post_tokens
        FROM ctm_runtime_events
       WHERE ctm_session_id = ? AND event_type = 'context_compacted' AND post_tokens > 0
       ORDER BY id DESC
       LIMIT 1
    `).get(sessionId);
    if (!row) return ctx.transferJson(null);
    const at = Number(row.created_at_ms);
    const postTokens = Number(row.post_tokens);
    if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(postTokens) || postTokens <= 0) {
      return ctx.transferJson(null);
    }
    return ctx.transferJson({ at, postTokens });
  },
});

function runExtensionOp(op, payload = {}, ctx = {}) {
  const handler = Object.prototype.hasOwnProperty.call(EXTENSION_OPS, op) ? EXTENSION_OPS[op] : null;
  if (!handler) {
    const err = new Error(`Unsupported read-pool op: ${op}`);
    err.code = 'CTM_READ_POOL_UNSUPPORTED_OP';
    throw err;
  }
  return handler(payload, ctx);
}

module.exports = {
  runExtensionOp,
  EXTENSION_OPS,
  // Exported for the pool-less inline reader (lib/api/agent-memory-injections.js) and its tests.
  readMemoryInjectionsFromDb,
  memoryInjectionsLimit,
  MEMORY_INJECTIONS_DEFAULT_LIMIT,
  MEMORY_INJECTIONS_MAX_LIMIT,
};
