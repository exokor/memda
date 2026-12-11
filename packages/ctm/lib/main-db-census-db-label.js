'use strict';

// File attribution for main-thread DB statements, kept out of lib/main-db-census.js (which
// is at its file-size ratchet ceiling). A handle's own `.name` (better-sqlite3 returns the filename
// it was opened with) names the file a statement ran on — the base task-manager.db or a domain
// sibling (core.db/telemetry.db/…), all the same Database class and otherwise indistinguishable.
const path = require('node:path');

// '' when the handle has no readable name (a test fake / an unnamed handle), so the recorded
// identity is exactly as before this change.
function dbLabelFor(rawDb) {
  try {
    const name = rawDb && typeof rawDb.name === 'string' ? rawDb.name : '';
    return name ? path.basename(name) : '';
  } catch {
    return '';
  }
}

// A statement's identity is (file, normalized SQL). The file prefix is skipped when the file is
// unknown, so the existing base-handle keying is byte-identical to before.
function dbKey(sql, db) {
  return db ? `${db}\u0000${sql}` : sql;
}

module.exports = { dbLabelFor, dbKey };
