'use strict';

const BUSY_CODES = new Set(['SQLITE_WRITE_LOCK_BUSY', 'SQLITE_BUSY', 'SQLITE_LOCKED']);
const CLEANUP_ACTIONS = new Set(['applySyncSnapshot', 'applySyncPurgeCommand']);

// Cleanup DELETEs can span domain files, so earlier deletes may already have
// committed. They are idempotent; the core transaction has unwound before the
// worker retries, and the operation rechecks ownership and generation. The
// aggregate's retryable flag also covers hard errors and is not sufficient.
function isRetryableDbOwnerWriteError(error, context) {
  if (!error || error.code !== 'CTM_SYNC_REPLICA_DELETE_RETRY') return false;
  const cleanup = context?.op === 'applySyncPurgeCommand'
    || (context?.op === 'runDbMutation' && CLEANUP_ACTIONS.has(context.action));
  if (!cleanup || !Array.isArray(error.failures) || error.failures.length === 0) return false;
  // Iteration observes holes as undefined; Array#every would skip them.
  for (const failure of error.failures) {
    if (!failure || typeof failure !== 'object' || Array.isArray(failure)) return false;
    if (typeof failure.table !== 'string' || !failure.table.trim()) return false;
    if (!BUSY_CODES.has(failure.code)) return false;
  }
  return true;
}

module.exports = { isRetryableDbOwnerWriteError };
