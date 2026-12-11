'use strict';

// The two plain SQL reads the 15s
// memda-permission-reconcile tick used to run directly against a live
// better-sqlite3 handle on the MAIN thread (db.js's
// listForwardingMemdaPermissionResolutions / listNonTerminalPtyRuntimeApprovals).
// Factored out as pure query functions over an already-open db handle so the
// SAME SQL runs from two call sites with one source of truth:
//   - db.js (main thread, synchronous, unchanged public behavior)
//   - workers/read-pool-worker.js's 'memdaPermissionReconcileRead' case (off
//     the main thread, via the read pool's own read-only connection)
// Neither caller applies any in-memory decoration here (see
// db.js's _approvalRowWithActiveContext / overlayActiveApprovalRows) — that
// stays a main-thread-only concern applied by the caller after the rows come
// back, since the read-pool worker has no access to db.js's process-local
// active-approval-context Map.

function queryNonTerminalPtyRuntimeApprovals(db, { limit = 500 } = {}) {
  const cap = Math.max(1, Math.min(Number(limit) || 500, 500));
  return db.prepare(`
    SELECT * FROM ctm_runtime_approvals
     WHERE phase != 'terminal' AND approval_id LIKE 'pty:%'
     ORDER BY requested_at_ms ASC LIMIT ?
  `).all(cap);
}

function queryForwardingMemdaPermissionResolutions(db, { limit = 100 } = {}) {
  return db.prepare(`SELECT * FROM approval_decisions
    WHERE forward_state = 'forwarding' ORDER BY forward_updated_at ASC LIMIT ?`)
    .all(Math.max(1, Math.min(500, Number(limit) || 100)));
}

// Worker-side entry point: takes the worker's own db-opening helpers
// (readonlyDb/readonlyDomainDb) as dependencies so the worker's own case body
// stays small -- see workers/read-pool-worker.js's 'memdaPermissionReconcileRead'
// case, which is at its own file-size ceiling.
function runMemdaPermissionReconcileRead(payload, { readonlyDb, readonlyDomainDb }) {
  const { dbPath, limit } = payload || {};
  const base = readonlyDb(dbPath);
  const telemetryDb = readonlyDomainDb(dbPath, 'telemetry') || base;
  const coreDb = readonlyDomainDb(dbPath, 'core') || base;
  return {
    forwarding: queryForwardingMemdaPermissionResolutions(telemetryDb, { limit }),
    nonTerminalPty: queryNonTerminalPtyRuntimeApprovals(coreDb, { limit: 500 }),
  };
}

module.exports = {
  queryNonTerminalPtyRuntimeApprovals,
  queryForwardingMemdaPermissionResolutions,
  runMemdaPermissionReconcileRead,
};
