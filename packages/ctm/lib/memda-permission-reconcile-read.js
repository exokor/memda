'use strict';

// The 15s memda-permission-reconcile
// tick's read side, off the main thread. server.js's `_offthreadRead` (the shared
// breaker/onFail idiom used by e.g. `_readRequestControlOffThread`) lives inside
// server.js's closure and is not exported, and server.js is at its file-size
// ceiling -- this is a small standalone module with its own breaker instead, per
// the remediation. `dal.read` is the same client-contract seam
// server.js's `_offthreadRead` calls into (see lib/dal.js's own doc comment on
// `read()`), reached here via `requestOnActiveReadPool` -> the single process-wide
// read pool server.js already starts -- no new pool, no new worker.
//
// On failure this THROWS (never falls back to a main-thread read -- see the
// anti-goals): the caller (server/approvals.js's
// runMemdaPermissionReconcileTick) already has a dedup-logged catch for exactly
// this shape, so failures here surface through the SAME once-per-distinct-error
// path the tick already uses for every other failure in that try block.

const { createReadPoolBreaker } = require('./readpool-breaker');
const dal = require('./dal');
const { overlayActiveApprovalRows } = require('../db');

// No new flags (hard rule): degradeAfter/cooldownMs are fixed, matching the shape
// of _requestControlBreaker in
// server.js (which is likewise not env-tunable).
const _breaker = createReadPoolBreaker({ degradeAfter: 2, cooldownMs: 30000 });

async function readMemdaPermissionReconcileOffThread(dbModule, { limit = 100 } = {}) {
  const now = Date.now();
  if (_breaker.isOpen(now)) {
    const error = new Error('memda-permission-reconcile read pool circuit breaker open');
    error.code = 'CTM_READ_POOL_BREAKER_OPEN';
    throw error;
  }
  let result;
  try {
    result = await dal.read('memdaPermissionReconcileRead', {
      dbPath: dbModule.getDbPath(),
      limit,
    }, { timeoutMs: 5000 });
    _breaker.recordSuccess();
  } catch (error) {
    _breaker.recordFailure(Date.now());
    throw error;
  }
  const rawForwarding = Array.isArray(result?.forwarding) ? result.forwarding : [];
  const rawNonTerminalPty = Array.isArray(result?.nonTerminalPty) ? result.nonTerminalPty : [];
  // Same decoration + filter db.js's listForwardingMemdaPermissionResolutions applies
  // on the raw SQL rows -- pure CPU over the rows already back on main, reading only
  // db.js's in-memory active-approval-context Map (never SQLite).
  const forwarding = overlayActiveApprovalRows(rawForwarding)
    .filter((row) => Boolean(row.tool_call_id));
  return { forwarding, nonTerminalPty: rawNonTerminalPty };
}

// Terminalize `pty:` episodes whose owning session is gone, or whose process
// generation has been superseded by a newer launch of the same session, before
// they can sit as phantom-pending rows forever. liveSessionIds/processGeneration
// are read fresh off the live `sessions` Map on every tick — the same generation
// fields lib/pty-approval-scheduler.js:65 stamps onto a freshly opened episode
// (session._processGeneration || session._launchGeneration).
//
// Moved here from server/approvals.js: both the forwarding reconcile
// and the pty sweep now consume rows from the SAME single off-thread read, so
// they are one delegated call from the tick instead of two separate ones.
async function runMemdaPermissionForwardingAndPtySweep({
  dbModule, memdaClient, sessions, runtimeApprovals, report,
  reconcileForwardingMemdaPermissions, readOffThread = readMemdaPermissionReconcileOffThread, now = Date.now(),
}) {
  const { forwarding, nonTerminalPty } = await readOffThread(dbModule);
  await reconcileForwardingMemdaPermissions({ db: dbModule, memdaClient, rows: forwarding });
  const liveSessionIds = new Set(sessions.keys());
  const processGeneration = new Map();
  for (const [sessionId, session] of sessions) {
    const gen = Number(session?._processGeneration || session?._launchGeneration || 0);
    if (gen > 0) processGeneration.set(sessionId, gen);
  }
  return runtimeApprovals.sweepStalePtyEpisodes(dbModule, { rows: nonTerminalPty, liveSessionIds, processGeneration, now, report });
}

module.exports = { readMemdaPermissionReconcileOffThread, runMemdaPermissionForwardingAndPtySweep, _breaker };
