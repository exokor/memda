'use strict';

// Owner-local handles are injected. Purge never creates an unmanaged writer.
function createOwnerHandleResolvers({ isDomainSplitEnabled, defaultResolveDb }) {
  function resolve(db, resolveDb, table) {
    if (!isDomainSplitEnabled()) return db;
    return resolveDb ? resolveDb(table) : defaultResolveDb(table, db);
  }
  return {
    _syncOutboxDb: (db, resolver) => resolve(db, resolver, 'sync_outbox'),
    _runtimeGoalsDb: (db, resolver) => resolve(db, resolver, 'ctm_runtime_goals'),
    _smartRoutingSummaryDb: (db, resolver) => resolve(db, resolver, 'smart_routing_summaries'),
  };
}
module.exports = { createOwnerHandleResolvers };
