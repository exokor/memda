'use strict';

/*
 * Automated schema port — introspect a SQLite database and generate + apply the
 * equivalent Postgres DDL into a target schema. This reflects the ACTUAL live
 * schema (every CREATE TABLE / ALTER as it really is) instead of a hand
 * translation, so it stays correct as the SQLite schema evolves.
 *
 * Skipped (handled elsewhere, by design):
 *   - FTS5 virtual tables + their internal shadow tables → tsvector (per-op).
 *   - sqlite-vec vec0 virtual tables → pgvector halfvec (per-op).
 * Constraints kept: columns, NOT NULL, PRIMARY KEY. Dropped for a faithful data
 * copy: SQLite default expressions (datetime('now') etc.), foreign keys, CHECKs
 * — backfill provides every value, and FK ordering would only get in the way.
 *
 * This is the PUBLIC runtime owner of the introspection/DDL/sequence logic. It used
 * to exist only as packages/shared/storage/dev/schema-port.js, a tree the release surface
 * excludes, while the runtime schema synchronizer required exactly that path — so a
 * released payload failed its first shadow schema sync with MODULE_NOT_FOUND.
 *
 * Layout contract: no repository-root assumption, no require.main CLI block, and
 * nothing outside this directory except the ./pg-default-url leaf. The former
 * byte-identical copy at packages/agent/shared/storage/schema-port.js has been removed
 * standalone Memda now requires this file directly.
 * The developer CLI lives in dev/schema-port.js.
 */

const path = require('path');
const { DEFAULT_URL } = require('./pg-default-url');

// Postgres folds an unquoted identifier to lower case and preserves case inside double
// quotes, so every name taken from schema metadata is quoted here, with an internal
// double quote doubled ("a""b"). SQL string literals need a DIFFERENT escape and go
// through qLiteral below -- never reuse this on a value interpolated into '...'.
function qIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

// SQL single-quoted literal. It only escapes the single-quote delimiter; whether the VALUE
// also needs identifier quoting is the caller's business, and the two text arguments of
// pg_get_serial_sequence disagree about that: PostgreSQL parses the first as a possibly
// schema-qualified RELATION NAME (identifier syntax -- quoting is meaningful, unquoted names
// fold to lower case and a dot splits components), while the second is a literal column name
// and is never identifier-parsed.
function qLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function loadPgPool() {
  try {
    return require('pg').Pool;
  } catch {
    const base = process.env.STORAGE_PROOF_APP_ROOT || process.cwd();
    return require(require.resolve('pg', {
      paths: [
        path.join(base, 'node_modules'),
        path.join(base, 'packages/ctm/node_modules'),
        path.join(base, 'packages/agent/node_modules'),
      ],
    })).Pool;
  }
}

// better-sqlite3 may not be installed where these tools live (a worktree), so fall
// back to resolving it from the app root's sub-package node_modules.
function loadDatabase() {
  try {
    return require('better-sqlite3');
  } catch {
    const base = process.env.STORAGE_PROOF_APP_ROOT || process.cwd();
    return require(require.resolve('better-sqlite3', {
      paths: [
        path.join(base, 'packages/ctm/node_modules'),
        path.join(base, 'packages/agent/node_modules'),
        path.join(base, 'node_modules'),
      ],
    }));
  }
}

// SQLite type-affinity → Postgres. Conservative: only clear integer/real/blob
// columns get a narrow type; everything else (text, json-as-text, dates stored
// as text, numerics, untyped) maps to TEXT — lossless for a shadow data copy.
function mapType(declared) {
  const t = String(declared || '').toUpperCase();
  if (t.includes('INT')) return 'BIGINT';
  if (/CHAR|CLOB|TEXT/.test(t)) return 'TEXT';
  if (/REAL|FLOA|DOUB/.test(t)) return 'DOUBLE PRECISION';
  if (t.includes('BLOB')) return 'BYTEA';
  return 'TEXT';
}

function introspect(sqlitePath) {
  const Database = loadDatabase();
  const db = new Database(sqlitePath, { readonly: true, fileMustExist: true });
  try {
    const all = db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    ).all();
    const virtual = all.filter((t) => t.sql && /CREATE VIRTUAL TABLE/i.test(t.sql)).map((t) => t.name);
    const isShadow = (name, sql) => sql === null || virtual.some((v) => name.startsWith(`${v}_`));

    const tables = [];
    const skipped = [];
    for (const { name, sql } of all) {
      if (virtual.includes(name)) { skipped.push({ name, reason: 'fts5/vec0 virtual' }); continue; }
      if (isShadow(name, sql)) { skipped.push({ name, reason: 'virtual-table shadow' }); continue; }
      const cols = db.prepare(`PRAGMA table_info(${qIdent(name)})`).all(); // cid,name,type,notnull,dflt_value,pk
      // Capture UNIQUE constraints so handler upserts (ON CONFLICT(col)) have a
      // matching Postgres constraint. origin 'u' = a UNIQUE constraint (not a PK,
      // not a plain CREATE INDEX); its columns come from index_info.
      const uniques = [];
      for (const idx of db.prepare(`PRAGMA index_list(${qIdent(name)})`).all()) {
        if (idx.unique && idx.origin === 'u') {
          const idxCols = db.prepare(`PRAGMA index_info(${qIdent(idx.name)})`).all().map((c) => c.name);
          if (idxCols.length && idxCols.every(Boolean)) uniques.push(idxCols);
        }
      }
      tables.push({ name, cols, uniques });
    }
    return { tables, skipped };
  } finally {
    db.close();
  }
}

function ddlForTable(schema, t) {
  const pkCols = t.cols.filter((c) => c.pk).sort((a, b) => a.pk - b.pk);
  // A lone integer primary key is SQLite's auto-incrementing rowid alias. Without
  // a Postgres identity/sequence, any handler INSERT that omits the id (e.g.
  // createPrompt's prompt_versions row) fails with a NOT NULL violation. Emit
  // GENERATED BY DEFAULT AS IDENTITY (not ALWAYS) so the column auto-assigns yet
  // still accepts the explicit ids the backfill copies.
  const autoPk = pkCols.length === 1 && /INT/.test(String(pkCols[0].type || '').toUpperCase())
    ? pkCols[0].name : null;
  const lines = t.cols.map((c) => {
    if (c.name === autoPk) return `  ${qIdent(c.name)} ${mapType(c.type)} GENERATED BY DEFAULT AS IDENTITY`;
    return `  ${qIdent(c.name)} ${mapType(c.type)}${c.notnull ? ' NOT NULL' : ''}`;
  });
  const pk = pkCols.map((c) => qIdent(c.name));
  if (pk.length) lines.push(`  PRIMARY KEY (${pk.join(', ')})`);
  for (const cols of (t.uniques || [])) {
    lines.push(`  UNIQUE (${cols.map((c) => qIdent(c)).join(', ')})`);
  }
  return `CREATE TABLE IF NOT EXISTS ${qIdent(schema)}.${qIdent(t.name)} (\n${lines.join(',\n')}\n);`;
}

// After a backfill copies explicit integer ids, the identity sequence still
// starts at 1 and would collide on the next auto-insert. Resync it to MAX(id).
function identitySyncSql(schema, t) {
  const pkCols = t.cols.filter((c) => c.pk);
  if (pkCols.length !== 1 || !/INT/.test(String(pkCols[0].type || '').toUpperCase())) return null;
  const col = pkCols[0].name;
  // One already-quoted qualified name serves both positions: identifier syntax in the FROM
  // clause, and the TEXT of pg_get_serial_sequence's first argument, which PostgreSQL parses as
  // a relation name -- so it must be passed as a literal containing `"sch"."tbl"` (mixed case
  // preserved, an embedded dot kept inside one component), never as a bare `sch.tbl`, which
  // would fold case and split a dotted name into extra components. The column argument stays a
  // plain name: it is parsed as a literal, not as identifier syntax.
  const qualified = `${qIdent(schema)}.${qIdent(t.name)}`;
  // Guard with pg_get_serial_sequence so a table without an identity is a no-op.
  return `SELECT setval(seq, GREATEST((SELECT COALESCE(MAX(${qIdent(col)}), 0) FROM ${qualified}), 1))
            FROM pg_get_serial_sequence(${qLiteral(qualified)}, ${qLiteral(col)}) AS seq
            WHERE seq IS NOT NULL`;
}

async function portSchema(sqlitePath, schema, pgUrl = process.env.STORAGE_PG_URL || DEFAULT_URL) {
  const { tables, skipped } = introspect(sqlitePath);
  const ddl = [`CREATE SCHEMA IF NOT EXISTS ${qIdent(schema)};`, ...tables.map((t) => ddlForTable(schema, t))].join('\n\n');
  const Pool = loadPgPool();
  const pool = new Pool({ connectionString: pgUrl });
  try {
    await pool.query(ddl);
    const { rows } = await pool.query(
      'SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1',
      [schema],
    );
    return { ported: tables.map((t) => t.name), skipped, pgTableCount: rows[0].n };
  } finally {
    await pool.end();
  }
}

module.exports = { portSchema, introspect, mapType, loadDatabase, loadPgPool, ddlForTable, identitySyncSql };
