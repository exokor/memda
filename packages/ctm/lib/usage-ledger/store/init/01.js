'use strict';
const S = require('../state');
const openUsage = require('../parts/02-open-usage');
// the ledger's long-lived side DB takes
// its cache_size from the ONE memory-profile primitive (sizes.sqliteCacheKib.sideDb).
const { getMemoryProfile } = require('@memda/shared/memory-profile');



// usage.db store. This
// module is used ONLY by the dedicated usage-ledger worker thread; nothing
// on the main thread opens it. No DDL lives here -- the schema comes exclusively
// from lib/usage-ledger/schema.js through createMigrationRunner.
//
// Everything is prepared ONCE in openUsageLedger; no statement is compiled per row.
// writes go through db.transaction (better-sqlite3 nests as a savepoint), so
// upsertBatch's facts, checkpoint and rollup recompute commit atomically.

{ const __split_t = require('../../schema'); S.applyUsageLedgerSchema = __split_t.applyUsageLedgerSchema; }

S.PRAGMAS = ['journal_mode = WAL', 'synchronous = NORMAL', 'busy_timeout = 5000', `cache_size = ${getMemoryProfile().sizes.sqliteCacheKib.sideDb}`];

S.__module.exports = { openUsageLedger: openUsage.openUsageLedger };