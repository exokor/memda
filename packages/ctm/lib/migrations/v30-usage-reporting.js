'use strict';

const { ensureUsageSchema } = require('@memda/shared/usage-store');
const { ensureUsageReportingSchema } = require('@memda/shared/usage-reporting-schema');

function migrateToV30({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') {
    throw new TypeError('usage reporting migration requires owner dependencies');
  }
  const db = getDb();
  ensureUsageSchema(db);
  ensureUsageReportingSchema(db);
  setSchemaVersion(30);
  log.log('[db] Schema migrated to v30 (usage evidence metadata and observational reports)');
}

module.exports = { migrateToV30 };
