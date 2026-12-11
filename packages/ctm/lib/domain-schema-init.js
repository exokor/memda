'use strict';

/*
 * Part of the CTM main-loop / DB-lock "once-for-all" fix —
 * ("point each table's ensureSchema(db) at its domain handle").
 *
 * This module is INFRASTRUCTURE ONLY: it proves the MECHANISM of "run domain
 * X's DDL against domain X's own file handle" without touching db.js's real
 * ~17k-line createTables()/runMigrations() ladder. Rewiring the actual
 * production schema per table, plus the online migration that moves existing
 * users' data into core.db/telemetry.db, is explicitly out of scope
 * here (the task
 * brief for this stage says so explicitly too).
 *
 * DEFAULT_SYNTHETIC_DDL below is a SMALL, deliberately-fake schema — one
 * representative table per domain, named to evoke (but not duplicate in
 * shape) the real table map — used by
 * tests/db-domain-split.test.js's synthetic 3-file fixture and by
 * lib/domain-split-boot.js's best-effort dev-only boot hook. It is NOT the
 * production schema and must never be pointed at a real CTM data directory.
 */

const DOMAINS = Object.freeze(['core', 'firehose', 'telemetry']);

const DEFAULT_SYNTHETIC_DDL = Object.freeze({
  core: Object.freeze([
    `CREATE TABLE IF NOT EXISTS ctm_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL
    )`,
  ]),
  firehose: Object.freeze([
    `CREATE TABLE IF NOT EXISTS transcript_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at_ms INTEGER NOT NULL
    )`,
  ]),
  telemetry: Object.freeze([
    `CREATE TABLE IF NOT EXISTS ctm_runtime_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    )`,
  ]),
});

function _assertKnownDomain(domain) {
  if (!DOMAINS.includes(domain)) {
    throw new Error(`domain-schema-init: unknown domain "${domain}" (expected one of ${DOMAINS.join(', ')})`);
  }
}

// Honesty guard: this
// module's own doc above says its synthetic DDL "must never be pointed at a real CTM
// data directory" — yet lib/domain-split-boot.js's dev boot hook calls ensureDomainSchema
// against the REAL core.db/telemetry.db sibling paths on every boot (best-effort, IF NOT
// EXISTS, so today it happens to no-op against a live install's real schema — but nothing
// stops it from creating a wrong-shape table in a live data file if that table were ever
// absent). DEFAULT_SYNTHETIC_DDL creates exactly one table per domain (see module doc,
// "one representative table per domain") — a handle whose sqlite_master already carries
// more than a small ceiling of real tables is a live data directory, not a throwaway
// fixture/dev file, and this module refuses to touch it.
const SYNTHETIC_SCHEMA_LIVE_DATA_TABLE_CEILING = 3;

function _liveTableCount(db) {
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table'").get();
    return row ? row.n : 0;
  } catch {
    return 0;
  }
}

// Run one domain's DDL statements against an already-open db handle
// (better-sqlite3 Database instance, or anything exposing .exec()). Every
// statement is `CREATE TABLE IF NOT EXISTS` — safe to call repeatedly,
// mirroring the idempotent posture of db.js's real createTables(). Refuses
// (skip + one warn, no throw) when the handle already looks like a real data
// directory rather than a fresh/synthetic fixture — see the guard above.
function ensureDomainSchema(db, domain, { ddlMap = DEFAULT_SYNTHETIC_DDL, logger = console } = {}) {
  _assertKnownDomain(domain);
  if (!db || typeof db.exec !== 'function') {
    throw new Error('domain-schema-init: ensureDomainSchema requires an open db handle (.exec)');
  }
  const liveTableCount = _liveTableCount(db);
  if (liveTableCount > SYNTHETIC_SCHEMA_LIVE_DATA_TABLE_CEILING) {
    try {
      logger?.warn?.(`[domain-schema-init] refusing synthetic DDL for "${domain}": target already has ${liveTableCount} real table(s) — looks like a live CTM data directory, not a throwaway fixture`);
    } catch { /* expected: logging must never block the refusal itself */ }
    return 0;
  }
  const statements = ddlMap[domain] || [];
  for (const sql of statements) db.exec(sql);
  return statements.length;
}

// Convenience: given a { domain: dbHandle } map, ensure every domain's schema
// on its own handle in one call. Returns { domain: statementCount }.
function ensureAllDomainSchemas(dbByDomain, opts = {}) {
  const out = {};
  for (const domain of DOMAINS) {
    const db = dbByDomain[domain];
    if (!db) continue;
    out[domain] = ensureDomainSchema(db, domain, opts);
  }
  return out;
}

module.exports = {
  DOMAINS,
  DEFAULT_SYNTHETIC_DDL,
  SYNTHETIC_SCHEMA_LIVE_DATA_TABLE_CEILING,
  ensureDomainSchema,
  ensureAllDomainSchemas,
};
