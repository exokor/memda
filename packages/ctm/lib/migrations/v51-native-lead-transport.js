'use strict';

// The durable, immutable transport identity of a persisted native-lead owner. v46's session_lead_token
// row records WHICH live ctml_ token a session runs on; these three columns record HOW that token's owner
// is authorized — the legacy `/r/` + CTM-Bearer lane, or the fixed public mTLS endpoint
// `https://127.0.0.1:<port>/native-lead/v1` whose client certificate is named by `native_cert_fingerprint`
// and whose per-attempt private settings directory is named by `native_settings_ref`.
//
// `native_settings_ref` is a PUBLIC resource LOCATOR and nothing else — never authentication, never a
// secret, and never part of the endpoint path or an Authorization header. The parent mints it before
// dispatch (a later package: crypto.randomBytes(16).toString('hex')) so that the exact attempt's settings
// directory can be reserved, and later adopted, by an identity the parent already knows even when the
// worker's own reply is lost. It is exactly 32 lowercase hex characters, enforced here as a TYPE STRING
// length/GLOB pair beside the carrier, so a wrong-type, wrong-case, too-short or non-hex value is refused
// by the schema and not merely by the writer.
//
// All three columns are additive and default to the legacy lane, so every row written before this
// migration — and every caller that does not name a carrier — keeps the old protocol and is never silently
// reinterpreted as an mTLS grant (never reinterpret a token's carrier in place). No destructive SQL
// and no backfill: SQLite materializes the default for existing rows, and a native mTLS row that lacks its
// settings reference is REFUSED rather than given a fabricated one.
//
// This step is numbered 51, not 50: v50 is already owned on main by the subagent launch effort step, and
// this native step never shipped under an earlier number.
//
// The vocabulary and the fingerprint/reference rules are CONSTRAINED, not merely defaulted. SQLite exposes
// a CHECK constraint only through the table's stored DDL, so the clauses are matched on a bounded,
// keyword-folded copy of that text (see scanSqlForCheck). Either written order of the two carriers is
// accepted; any other spelling — no CHECK, an extra value, a constraint on another column, an
// upper-cased literal vocabulary, a clause that only appears inside a comment, or the retired,
// unshipped 'endpoint-v1' vocabulary — fails closed, so a restored or partial column can never be
// stamped as v51 while permitting a carrier, a fingerprint or a settings reference this schema does not write.
const CARRIER_CHECK_CLAUSES = Object.freeze([
  "check(native_transport in('legacy-bearer','mtls-v1'))",
  "check(native_transport in('mtls-v1','legacy-bearer'))",
]);

// The fingerprint CHECK in both written orders. It is the reason an explicit `IS NOT NULL` is
// mandatory: SQL NULL comparisons are never true, so a fingerprint-less mTLS row would otherwise slip
// through the `mtls-v1` branch of the disjunction.
const FINGERPRINT_CHECK_CLAUSES = Object.freeze([
  "check((native_transport='legacy-bearer' and native_cert_fingerprint is null)"
    + "or(native_transport='mtls-v1' and native_cert_fingerprint is not null"
    + " and length(native_cert_fingerprint)=64 and native_cert_fingerprint not glob '*[^0-9a-f]*'))",
  "check((native_transport='mtls-v1' and native_cert_fingerprint is not null"
    + " and length(native_cert_fingerprint)=64 and native_cert_fingerprint not glob '*[^0-9a-f]*')"
    + "or(native_transport='legacy-bearer' and native_cert_fingerprint is null))",
]);

// The settings-reference CHECK, same two written orders and the same `IS NOT NULL` requirement: an mtls-v1
// row must name its public settings locator, and a legacy-bearer row must not name one at all. 32
// lowercase hex is the whole grammar — a 64-hex digest, an upper-case value, a short value or a
// non-hex value is not a settings reference.
const SETTINGS_REF_CHECK_CLAUSES = Object.freeze([
  "check((native_transport='legacy-bearer' and native_settings_ref is null)"
    + "or(native_transport='mtls-v1' and native_settings_ref is not null"
    + " and length(native_settings_ref)=32 and native_settings_ref not glob '*[^0-9a-f]*'))",
  "check((native_transport='mtls-v1' and native_settings_ref is not null"
    + " and length(native_settings_ref)=32 and native_settings_ref not glob '*[^0-9a-f]*')"
    + "or(native_transport='legacy-bearer' and native_settings_ref is null))",
]);

const ADD_CARRIER_SQL = `ALTER TABLE session_lead_token ADD COLUMN native_transport TEXT NOT NULL
        DEFAULT 'legacy-bearer'
        CHECK(native_transport IN ('legacy-bearer','mtls-v1'))`;

const ADD_FINGERPRINT_SQL = `ALTER TABLE session_lead_token ADD COLUMN native_cert_fingerprint TEXT
        CHECK ((native_transport='legacy-bearer' AND native_cert_fingerprint IS NULL)
          OR (native_transport='mtls-v1' AND native_cert_fingerprint IS NOT NULL
            AND length(native_cert_fingerprint)=64
            AND native_cert_fingerprint NOT GLOB '*[^0-9a-f]*'))`;

const ADD_SETTINGS_REF_SQL = `ALTER TABLE session_lead_token ADD COLUMN native_settings_ref TEXT
        CHECK ((native_transport='legacy-bearer' AND native_settings_ref IS NULL)
          OR (native_transport='mtls-v1' AND native_settings_ref IS NOT NULL
            AND length(native_settings_ref)=32
            AND native_settings_ref NOT GLOB '*[^0-9a-f]*'))`;

// The row-level half of the same pairing, used only to reject a restored snapshot before the version is
// stamped. "ALTER TABLE ADD COLUMN" with a CHECK validates the rows that already exist — SQLite has
// checked pre-existing rows for an added CHECK since 3.37.0 (https://www.sqlite.org/lang_altertable.html
// section 4), so the FRESH path refuses an orphaned mTLS row inside the ALTER above and never
// reaches this query. What the ALTER cannot do is re-examine a database where the column is already
// present: a replay reads the schema and skips the ALTER entirely, so a restored snapshot whose DDL
// predates the constraint (or whose rows were written while CHECK enforcement was off, e.g. under
// PRAGMA ignore_check_constraints) would otherwise be stamped as migrated while carrying an mTLS
// carrier with no settings locator — or a legacy carrier that names one. This query is that backstop.
const ORPHANED_SETTINGS_REF_SQL = `SELECT ctm_session_id FROM session_lead_token
    WHERE (native_transport='mtls-v1'
      AND (native_settings_ref IS NULL OR length(native_settings_ref)<>32
        OR native_settings_ref GLOB '*[^0-9a-f]*'))
    OR (native_transport<>'mtls-v1' AND native_settings_ref IS NOT NULL) LIMIT 1`;

// Bounded SQL text scan — deliberately NOT a SQL parser. It exists only to keep the CHECK tests above
// immune to the two ways the stored DDL text can lie about the constraint:
//   * case-folded string literals. SQLite compares literals case-sensitively, so
//     CHECK(native_transport IN ('LEGACY-BEARER','MTLS-V1')) is a DIFFERENT constraint — one that
//     rejects both values this schema actually writes — and must not be accepted. Literal text is
//     therefore copied VERBATIM, while keywords and (double-quoted) identifiers are case-folded,
//     since identifier case is not significant.
//   * comment text. `--` to end-of-line and `/* … */` blocks are dropped, so a clause merely quoted in
//     a comment cannot stand in for a real constraint.
// Whitespace is then collapsed and the space around ( ) , removed. A string literal can never supply
// the matched clause on its own: an embedded quote would have to be doubled (`''legacy-bearer''`),
// which the canonical clause does not contain. An unterminated literal or comment simply runs to the
// end of the text, so the scan is total and never throws.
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

// PRAGMA table_info renders a text default with its SQL quoting. Both spellings of the same literal
// are accepted; the case is not, because SQLite compares it case-sensitively.
function defaultValueOf(column) {
  const raw = column ? String(column.dflt_value) : '';
  if (raw.length > 1 && (raw.startsWith("'") || raw.startsWith('"'))) return raw.slice(1, -1);
  return raw;
}

// The fingerprint and settings-reference columns must default to NOTHING: an implicit default (PRAGMA
// reports NULL) or an explicit `DEFAULT NULL`. A non-NULL default is unreachable schema — the paired
// CHECK refuses any row that omits the value beside 'legacy-bearer', so the only value the default could
// ever supply is one the constraint rejects — and it would also hand a digest (or a settings locator) to
// a row whose carrier was never named. It is therefore refused here rather than stamped as v51.
function isNullDefault(value) {
  if (value == null) return true;
  return String(value).trim().toUpperCase() === 'NULL';
}

// The schema-only half of v51, factored out so a LATER migration (v52, the launch-generation
// reconciliation) can bring a database that was stamped 51 by an older branch — one that has the
// generation table but no native transport columns — up to BOTH schemas before it stamps 52.
//
// Behavior-preserving by construction: this is exactly the body v51 always ran, minus the
// `setSchemaVersion(51)` and the log line. It never stamps a version, so a caller that fails the
// validation below leaves the schema version exactly where it found it.
function ensureNativeLeadTransportSchema({ getDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const db = getDb();
  const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const columnOf = (name) => db.prepare('PRAGMA table_info(session_lead_token)').all().find((row) => row.name === name);
  // v46 owns the table's creation and always runs earlier in the ladder. A database without it is not a
  // database this step can validate, and stamping v51 over it would record a migration that never
  // checked anything — so the prerequisite is required here, BEFORE the version moves.
  if (!hasTable('session_lead_token')) {
    throw new Error('v51 requires the v46 session_lead_token table before it can be stamped');
  }
  // A replay against a database that already carries a column (a restored snapshot, or this migration
  // run twice) must be a no-op rather than a duplicate-column failure. The three columns are added
  // INDEPENDENTLY, so a restore that stopped after one or two ALTERs is COMPLETED rather than rejected.
  if (!columnOf('native_transport')) db.exec(ADD_CARRIER_SQL);
  if (!columnOf('native_cert_fingerprint')) db.exec(ADD_FINGERPRINT_SQL);
  if (!columnOf('native_settings_ref')) db.exec(ADD_SETTINGS_REF_SQL);
  // A table that already has a column must have THE column this migration would have written: the right
  // type, nullability, default, and the CHECK that constrains its vocabulary. Anything else is rejected
  // here, before the version is stamped. dbFor() reapplies nothing, so this runs against the final
  // stored DDL of all three columns.
  const carrier = columnOf('native_transport');
  if (!carrier || carrier.type !== 'TEXT' || carrier.notnull !== 1
      || defaultValueOf(carrier) !== 'legacy-bearer') {
    throw new Error('existing v51 session_lead_token native_transport column is incomplete');
  }
  const fingerprint = columnOf('native_cert_fingerprint');
  if (!fingerprint || fingerprint.type !== 'TEXT' || fingerprint.notnull !== 0
      || !isNullDefault(fingerprint.dflt_value)) {
    throw new Error('existing v51 session_lead_token native_cert_fingerprint column is incomplete');
  }
  const settingsRef = columnOf('native_settings_ref');
  if (!settingsRef || settingsRef.type !== 'TEXT' || settingsRef.notnull !== 0
      || !isNullDefault(settingsRef.dflt_value)) {
    throw new Error('existing v51 session_lead_token native_settings_ref column is incomplete');
  }
  const tableCode = scanSqlForCheck(String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='session_lead_token'").get()?.sql || ''));
  if (!CARRIER_CHECK_CLAUSES.some((clause) => tableCode.includes(clause))) {
    throw new Error('existing v51 session_lead_token native_transport column is missing its carrier CHECK constraint');
  }
  if (!FINGERPRINT_CHECK_CLAUSES.some((clause) => tableCode.includes(clause))) {
    throw new Error('existing v51 session_lead_token native_cert_fingerprint column is missing its fingerprint CHECK constraint');
  }
  if (!SETTINGS_REF_CHECK_CLAUSES.some((clause) => tableCode.includes(clause))) {
    throw new Error('existing v51 session_lead_token native_settings_ref column is missing its settings-reference CHECK constraint');
  }
  // Row-level pairing, still before the version moves. On a fresh column the ALTER above has already
  // refused such a row (SQLite validates existing rows for an added CHECK since 3.37.0), and this query
  // is what covers the replay: when the column is already present nothing is re-added, so the stored
  // CHECK is never re-evaluated against a restored or unchecked row. Either way the owner whose public
  // settings locator is missing is refused rather than stamped as migrated while the identity it claims
  // is incomplete — the repair is an operator decision, so this step never fabricates a reference, never
  // backfills one, and never deletes the row.
  if (db.prepare(ORPHANED_SETTINGS_REF_SQL).get()) {
    throw new Error('existing v51 session_lead_token row has no valid native_settings_ref for its native carrier');
  }
  return db;
}

function migrateToV51({ getDb, setSchemaVersion, log = console } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') throw new TypeError('migration dependencies are required');
  ensureNativeLeadTransportSchema({ getDb });
  setSchemaVersion(51);
  log.log('[db] Schema migrated to v51 (native lead transport carrier, certificate fingerprint and public settings reference)');
}

module.exports = { migrateToV51, ensureNativeLeadTransportSchema };
