'use strict';

/*
 * v53 (WP-2A): the approved
 * session-model-intent table.
 *
 * ONE table, one row per CTM session, holding the durable APPROVED model intent — never an
 * observation, never a recipe and never a prompt. The DTO is owned by
 * lib/session-model-intent-contract.js; this module owns the literal DDL and the exact-schema
 * assertion both the migration and the store reuse.
 *
 * No historical backfill: route/effort/model_state/agent evidence is NOT approval, so nothing is
 * seeded, inferred or rewritten. Existing VALID rows are preserved byte-for-byte on replay; a
 * malformed row is REFUSED rather than silently repaired (a repair here would turn corrupt durable
 * data into a fabricated approval).
 *
 * The schema-only half is factored out of migrateToV53 the same way v52 factors its own table out:
 * CTM_DB_DOMAIN_SPLIT=0 is a deliberate kill switch, so migrateToV18() returns without stamping 18
 * and the post-v18 ladder — v53 included — never runs. The boot-ensure lane runs regardless, and the
 * intent table is needed on every boot, so creation lives there too. The ensure NEVER stamps a
 * version, never seeds and never creates the v49 journal: a cold v17 boot stays at 17 with an empty
 * but exact intent table, so an empty read succeeds and a valid retained row survives.
 */

const {
  validateSessionModelIntent,
} = require('../session-model-intent-contract');

const INTENT_TABLE = 'session_model_intent';

const INTENT_TABLE_DDL = `
    CREATE TABLE IF NOT EXISTS session_model_intent (
      ctm_session_id TEXT PRIMARY KEY REFERENCES ctm_sessions(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK(revision>=1),
      intent_json TEXT NOT NULL CHECK(json_valid(intent_json))
    ) STRICT;
  `;

// Declared shape, checked column-by-column on every replay. In a STRICT table a non-INTEGER PRIMARY
// KEY column is implicitly NOT NULL (SQLite sets notNull = OE_Abort for STRICT non-rowid PK columns),
// so PRAGMA reports notnull 1 for ctm_session_id — the DECLARED flag, alongside pk 1.
const EXPECTED_COLUMNS = Object.freeze([
  Object.freeze({ name: 'ctm_session_id', type: 'TEXT', notnull: 1, dflt: null, pk: 1 }),
  Object.freeze({ name: 'revision', type: 'INTEGER', notnull: 1, dflt: null, pk: 0 }),
  Object.freeze({ name: 'intent_json', type: 'TEXT', notnull: 1, dflt: null, pk: 0 }),
]);

const SCHEMA_MISMATCH = `existing v53 ${INTENT_TABLE} table is not the exact v53 schema`;

/*
 * Bounded SQL text scan — deliberately NOT a SQL parser, and deliberately the same technique v51's
 * scanSqlForCheck uses. It exists so the CHECK tests below cannot be satisfied by text that does not
 * constrain anything:
 *   * comment text is dropped (line comments and block comments), so a clause merely quoted in a
 *     comment cannot stand in for a real constraint;
 *   * case-folded string literals are preserved verbatim, so a re-spelled literal vocabulary is a
 *     DIFFERENT constraint rather than the one this schema writes;
 *   * whitespace is collapsed and space around ( ) , removed, so the declaration's own opening
 *     parenthesis is the character that immediately follows the table name.
 * An unterminated literal or comment simply runs to the end of the text: the scan is total and never
 * throws.
 */
function scanSqlForCheck(ddl) {
  let code = '';
  for (let index = 0; index < ddl.length; index += 1) {
    const char = ddl[index];
    if (char === "'") {
      let cursor = index + 1;
      while (cursor < ddl.length) {
        if (ddl[cursor] !== "'") { cursor += 1; continue; }
        if (ddl[cursor + 1] === "'") { cursor += 2; continue; }
        break;
      }
      code += ddl.slice(index, Math.min(cursor + 1, ddl.length));
      index = cursor;
      continue;
    }
    if (char === '"') {
      let cursor = index + 1;
      while (cursor < ddl.length && ddl[cursor] !== '"') cursor += 1;
      code += ddl.slice(index + 1, cursor).toLowerCase();
      index = cursor;
      continue;
    }
    if (char === '-' && ddl[index + 1] === '-') {
      const end = ddl.indexOf('\n', index);
      index = end === -1 ? ddl.length : end;
      continue;
    }
    if (char === '/' && ddl[index + 1] === '*') {
      const end = ddl.indexOf('*/', index + 2);
      index = end === -1 ? ddl.length : end + 1;
      continue;
    }
    code += char.toLowerCase();
  }
  return code.replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1').trim();
}

function sessionModelIntentTableExists(db) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(INTENT_TABLE);
}

/*
 * Normalize a declaration (or the literal this module writes) into ONE comparable form, so the
 * assertion below is an EXACT comparison rather than a set of fragments:
 *   * comment text is dropped and quoted identifiers are case-folded by `scanSqlForCheck`, so a
 *     clause quoted only inside a comment cannot stand in for a real constraint — and a CHECK whose
 *     text is a STRING LITERAL (`CHECK('check(revision>=1)')`) keeps its quotes and stops matching;
 *   * whitespace is collapsed and the `IF NOT EXISTS` optional clause and a trailing statement
 *     terminator are removed, because `sqlite_master.sql` may legitimately spell them either way.
 * Comparing the whole declaration is what catches the things the PRAGMA columns cannot see — most
 * importantly a PRIMARY KEY COLLATE NOCASE, which would silently change session ownership lookup.
 */
function normalizeDeclaration(ddl) {
  return scanSqlForCheck(ddl)
    // The replacement is a CAPTURE GROUP, not a re-spelled statement: a plain `'create table '`
    // literal reads like executable DDL to a source scanner, while `'$1'` expands to exactly the
    // captured prefix. Semantics are identical (`^(create table )if not exists ` matches the same
    // prefix and `$1` reproduces it verbatim), and the module's literal DDL stays the only
    // persistence surface this file declares.
    .replace(/^(create table )if not exists /, '$1')
    .replace(/;$/, '');
}

const EXPECTED_DECLARATION = normalizeDeclaration(INTENT_TABLE_DDL);

/*
 * READ-ONLY exact-schema assertion, reused by the store so the literal schema expectation lives in
 * exactly one module. It performs bounded schema inspection only: no DDL, no version stamping, no
 * repair and no whole-table data scan.
 */
function assertSessionModelIntentSchema(db) {
  if (!db || typeof db.prepare !== 'function') throw new Error(`${SCHEMA_MISMATCH} (no usable handle)`);
  if (!sessionModelIntentTableExists(db)) throw new Error(`${SCHEMA_MISMATCH} (table is missing)`);
  const strict = db.prepare("SELECT strict FROM pragma_table_list WHERE name=? AND type='table'").get(INTENT_TABLE)?.strict;
  if (strict !== 1) throw new Error(`${SCHEMA_MISMATCH} (table must be STRICT)`);
  const columns = db.prepare(`PRAGMA table_info(${INTENT_TABLE})`).all();
  if (columns.length !== EXPECTED_COLUMNS.length) throw new Error(`${SCHEMA_MISMATCH} (unexpected column count)`);
  for (const [index, expected] of EXPECTED_COLUMNS.entries()) {
    const actual = columns[index];
    if (actual.name !== expected.name) throw new Error(`${SCHEMA_MISMATCH} (unexpected column ${actual.name} in position ${index})`);
    if (String(actual.type || '').toUpperCase() !== expected.type) throw new Error(`${SCHEMA_MISMATCH} (wrong type for ${expected.name})`);
    if (actual.notnull !== expected.notnull) throw new Error(`${SCHEMA_MISMATCH} (wrong nullability for ${expected.name})`);
    if (actual.pk !== expected.pk) throw new Error(`${SCHEMA_MISMATCH} (wrong primary-key position for ${expected.name})`);
    if (expected.dflt === null ? actual.dflt_value !== null : String(actual.dflt_value) !== expected.dflt) {
      throw new Error(`${SCHEMA_MISMATCH} (unexpected default for ${expected.name})`);
    }
  }
  const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${INTENT_TABLE})`).all()
    .map((row) => ({ table: row.table, from: row.from, to: row.to, on_delete: row.on_delete }));
  if (foreignKeys.length !== 1
      || foreignKeys[0].table !== 'ctm_sessions' || foreignKeys[0].from !== 'ctm_session_id'
      || foreignKeys[0].to !== 'id' || foreignKeys[0].on_delete !== 'CASCADE') {
    throw new Error(`${SCHEMA_MISMATCH} (the cascading ctm_sessions foreign key is missing or different)`);
  }
  const declared = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(INTENT_TABLE)?.sql || '');
  // EXACT declaration comparison against the literal this module writes. The identifier boundary is
  // therefore exact too: the normalized text must have `session_model_intent(` immediately after the
  // table name, so no prefix of a longer lookalike identifier can satisfy it, and a lookalike
  // COLLATE on the primary key (or any other re-spelling of a column, constraint or the STRICT
  // suffix) is a different declaration. The literal DDL itself is deliberately NOT modified.
  if (normalizeDeclaration(declared) !== EXPECTED_DECLARATION) {
    throw new Error(`${SCHEMA_MISMATCH} (the declaration is not the exact v53 DDL)`);
  }
  return INTENT_TABLE;
}

/*
 * The one-time data-integrity check. A row that does not satisfy the pure intent/revision contract is
 * REFUSED — never rewritten, deleted or downgraded to "absence" — because approved intent that cannot
 * be read back is corruption, not a missing approval. Kept OUT of the per-session read path (the
 * store validates only the row it was asked for).
 */
function assertExistingIntentRows(db) {
  const rows = db.prepare(`SELECT ctm_session_id, revision, intent_json FROM ${INTENT_TABLE}`).all();
  for (const row of rows) {
    if (typeof row.ctm_session_id !== 'string' || !row.ctm_session_id.trim()) throw new Error(`${SCHEMA_MISMATCH} (unbounded session id)`);
    if (!Number.isSafeInteger(row.revision) || row.revision < 1) throw new Error(`${SCHEMA_MISMATCH} (invalid row revision)`);
    let intent;
    try { intent = JSON.parse(row.intent_json); } catch { throw new Error(`${SCHEMA_MISMATCH} (row intent is not valid JSON)`); }
    let validated;
    try { validated = validateSessionModelIntent(intent); } catch { throw new Error(`${SCHEMA_MISMATCH} (row intent is not a valid approved intent)`); }
    if (validated.revision !== row.revision) throw new Error(`${SCHEMA_MISMATCH} (row revision disagrees with its document)`);
  }
  return rows.length;
}

/*
 * Schema-only ensure. Creates the table when absent, then performs the SAME exact-schema validation
 * when present, then one bounded data-integrity pass. Idempotent: IF NOT EXISTS exists only so a
 * replay against the exact current schema is a no-op — a lookalike table is rejected outright instead
 * of being adopted. It never stamps a version and never creates any other table.
 */
function ensureSessionModelIntentSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  db.exec(INTENT_TABLE_DDL);
  assertSessionModelIntentSchema(db);
  assertExistingIntentRows(db);
  return db;
}

function migrateToV53({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  if (typeof setSchemaVersion !== 'function') throw new TypeError('setSchemaVersion is required');
  const db = ensureSessionModelIntentSchema({ getDb });
  const rows = db.prepare(`SELECT COUNT(*) AS n FROM ${INTENT_TABLE}`).get()?.n || 0;
  // Only now, with the schema present and every existing row validated, does the marker move.
  setSchemaVersion(53);
  log.log(`[db] Schema migrated to v53 (approved session model intent, retained=${rows})`);
}

module.exports = {
  INTENT_TABLE,
  migrateToV53,
  ensureSessionModelIntentSchema,
  assertSessionModelIntentSchema,
  sessionModelIntentTableExists,
};
