'use strict';

const { ensureUsageSchema } = require('@memda/shared/usage-store');
const { ensureReviewReposSchema } = require('./v28-review-repos');

// v29 repairs both durable v28 variants before advancing the shared schema stamp:
// review-repos-only databases from main and usage-only databases created before this
// migration number was reconciled. Both ensures are additive and idempotent.
function migrateToV29({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = getDb();
  ensureReviewReposSchema(db);
  ensureUsageSchema(db);
  setSchemaVersion(29);
  log.log('[db] Schema migrated to v29 (review repository and usage accounting evidence)');
}

module.exports = { migrateToV29 };
