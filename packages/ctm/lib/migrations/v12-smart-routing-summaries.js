'use strict';

// Schema v12: smart routing summaries + routing preferences.
//
// Extracted verbatim from db.js's inline migrateToV12 (per-version extraction).
// `ensureSmartRoutingSummaryTables`/`ensureSessionModelPreferenceRoutingColumns` are
// db.js's own `_ensureSmartRoutingSummaryTables`/`_ensureSessionModelPreferenceRoutingColumns`,
// passed in via deps because both are shared with non-migration call sites (the latter also
// runs unconditionally after the ladder on every boot — see migrateSchemaIfNeeded).

function migrateToV12(deps) {
  const { getDb, setSchemaVersion, ensureSmartRoutingSummaryTables, ensureSessionModelPreferenceRoutingColumns } = deps;
  const d = getDb();
  ensureSmartRoutingSummaryTables(d);
  ensureSessionModelPreferenceRoutingColumns(d);
  setSchemaVersion(12);
  console.log('[db] Schema migrated to v12 (smart routing summaries + routing preferences)');
}

module.exports = { migrateToV12 };
