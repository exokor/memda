'use strict';

const crypto = require('crypto');

/*
 * Source-identity guard for a shadow / backfill Postgres.
 *
 * Root-caused from real parity drift (see docs/postgres-shadow-session-review):
 * a shadow Postgres is a mirror of exactly ONE SQLite source. When more than one
 * source writes into the same PG database — e.g. a proof/dev Memda instance and
 * the live brain both pointed at `workbench` — the mirror becomes a blend: keys
 * appear that never existed in the real source (`first_installed_at` newer in PG
 * than SQLite, PG-only rows), and every read comparison against the real source
 * diverges forever. That is not an engine bug; it is two writers, one mirror.
 *
 * This records the owning SQLite fingerprint per schema on first use and refuses
 * (or, in warn mode, loudly flags) any later use by a different source, so the
 * contamination is caught at the door instead of surfacing as phantom mismatches.
 */

// Stable, path-based fingerprint of a SQLite source. Same scheme the backfill
// progress table already uses, centralized so every caller agrees.
function sqliteFingerprint(sqlitePath) {
  return crypto.createHash('sha1').update(String(sqlitePath || '')).digest('hex').slice(0, 16);
}

async function ensureSourceTable(pool) {
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS storage;
    CREATE TABLE IF NOT EXISTS storage.source_identity (
      schema_name  TEXT PRIMARY KEY,
      fingerprint  TEXT NOT NULL,
      sqlite_path  TEXT,
      bound_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

/*
 * Claim (or verify) that `schema` in this Postgres is the mirror of the given
 * SQLite source. Returns:
 *   { ok:true, bound:true }   — first claim, fingerprint recorded
 *   { ok:true, bound:false }  — already owned by the same source
 *   { ok:false, conflict, existing } — owned by a DIFFERENT source
 * Never throws for a conflict (the caller decides fail-closed vs warn); only
 * genuine DB errors propagate.
 */
async function claimSourceIdentity(pool, { schema, fingerprint, sqlitePath = null }) {
  if (!schema) throw new Error('claimSourceIdentity requires a schema');
  if (!fingerprint) throw new Error('claimSourceIdentity requires a fingerprint');
  await ensureSourceTable(pool);
  // Atomic: insert if absent (RETURNING tells us whether we won the claim), then
  // read back whoever owns it now.
  const ins = await pool.query(
    `INSERT INTO storage.source_identity (schema_name, fingerprint, sqlite_path)
       VALUES ($1, $2, $3)
       ON CONFLICT (schema_name) DO NOTHING
       RETURNING schema_name`,
    [schema, fingerprint, sqlitePath],
  );
  const insertedNow = ins.rows.length > 0;
  const cur = await pool.query(
    'SELECT fingerprint, sqlite_path FROM storage.source_identity WHERE schema_name = $1',
    [schema],
  );
  const existing = cur.rows[0] || null;
  if (!existing) {
    // Extremely unlikely (row was deleted between statements); treat as bound.
    return { ok: true, bound: true };
  }
  if (existing.fingerprint === fingerprint) {
    return { ok: true, bound: insertedNow, existing };
  }
  return {
    ok: false,
    conflict: true,
    existing,
    message: `storage schema "${schema}" is already the mirror of source ${existing.fingerprint}`
      + ` (${existing.sqlite_path || 'unknown path'}); refusing source ${fingerprint}`
      + `${sqlitePath ? ` (${sqlitePath})` : ''}. A shadow Postgres mirrors exactly one SQLite database.`,
  };
}

/*
 * Enforce the identity. In 'strict' mode a conflict throws (backfill / dev tools
 * — safe to be strict). In 'warn' mode it logs and returns the verdict without
 * throwing (live boot — never break startup). Returns the verdict object.
 */
async function assertSourceIdentity(pool, opts, { mode = 'strict', logger = console } = {}) {
  const verdict = await claimSourceIdentity(pool, opts);
  if (!verdict.ok) {
    if (mode === 'strict') {
      const e = new Error(verdict.message);
      e.code = 'STORAGE_SOURCE_CONFLICT';
      throw e;
    }
    try { logger.warn(`[storage] SOURCE CONFLICT — ${verdict.message}`); } catch { /* logging is best-effort */ }
  }
  return verdict;
}

module.exports = { sqliteFingerprint, claimSourceIdentity, assertSourceIdentity, ensureSourceTable };
