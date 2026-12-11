'use strict';

const conversationSourceRegistry = require('../conversation-source-registry');

// Reconciles databases that reached v16 on either side of the parallel rollout.
//
// Extracted verbatim from db.js's inline migrateToV17 (per-version extraction).
// `ensureSessionSurfacePreferencesTable` is db.js's own function, passed in via deps
// because it is also called by migrateToV16.

function migrateToV17(deps) {
  const { getDb, setSchemaVersion, ensureSessionSurfacePreferencesTable } = deps;
  conversationSourceRegistry.ensureConversationKernelTables(getDb());
  ensureSessionSurfacePreferencesTable();
  setSchemaVersion(17);
  console.log('[db] Schema migrated to v17 (v16 rollout reconciliation)');
}

module.exports = { migrateToV17 };
