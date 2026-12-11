'use strict';

/*
 * Part of the CTM main-loop / DB-lock "once-for-all"
 * fix.
 * Gate 4 ("one file owns each table") and (rename-at-flip,
 * `_retired_split__*` naming, per-domain routing flag).
 *
 * This module implements NOTHING migration-shaped — it opens no handles, does
 * not copy data, does not rename tables. It is a pure, synchronous READ over
 * already-open db handles' `sqlite_master`, plus one assertion. It exists so
 * the split can never silently serve two domains' worth of live data out of
 * the wrong file:
 *
 *   For each open domain file, the set of LIVE tables (excluding any
 *   `_retired_split__*` name — those are the harmless in-file rollback trail
 *   left behind by the rename-at-flip step, not a violation) must be a
 *   SUBSET of that file's allowed domain tag-set:
 *
 *     - the BASE file (task-manager.db, passed as `firehose` — it is always
 *       the firehose domain's own file — firehose never moves) is allowed
 *       to hold firehose tables ALWAYS, plus core/telemetry tables ONLY while
 *       that domain has not yet flipped (routingFlags-aware: a legitimately
 *       in-progress migration, old tables still authoritative, is expected —
 *       not a violation).
 *     - a dedicated sibling file (core.db / telemetry.db) is allowed to hold
 *       ONLY that one domain's tables, regardless of flip state (an
 *       in-progress verify-before-rename copy sitting in core.db pre-flip is
 *       still core-domain data, so it's still allowed there).
 *
 *   The one FATAL case is the exact dual-write hazard: a domain marked
 *   `flipped` in routingFlags whose old live table is STILL present in the
 *   base file. That table should have been renamed to `_retired_split__*` as
 *   part of the same flip transaction — if it's still live, something wrote
 *   to (or never finished renaming) the old copy after the new file became
 *   authoritative, which is exactly the split-open-two-places bug this whole
 *   design exists to prevent.
 *
 * Also doubles as the forward-only guard ("Forward-only"): a domain
 * reported `flipped` in routingFlags with NO dedicated file handle passed in
 * at all cannot be authoritatively served (there is nowhere to route its
 * reads/writes) — flagged as a violation for the same reason, one binary
 * revision behind reality would otherwise silently fall back to the (by then
 * incomplete or renamed-away) base-file copy instead of failing loud.
 *
 * A table this module cannot classify at all (not in db-domains.js
 * TABLE_DOMAINS, not a recognized FTS5 shadow table of a classified virtual
 * table) is ALSO a violation, not a silent pass-through — Gate 2
 * (tests/domain-tagging-gate.test.js) is supposed to make this impossible for
 * anything declared through the normal schema files, so seeing one here at
 * boot means either a schema file bypassed Gate 2 or a table was created by
 * something outside the tracked schema surface; either way this is exactly
 * the kind of drift Gate 4 exists to catch before it becomes an ownership
 * hazard.
 */

const { isKnownTable, domainForTable, BASE_RESIDENT_TABLES } = require('./db-domains');

const RETIRED_PREFIX = '_retired_split__';

// Addition (lib/domain-split-migration.js): tables that
// are classified into a domain (for OP_META/Gate 2's LOGICAL write-domain
// purposes) but the migration deliberately NEVER extracts, because they are
// cross-domain boot/control-plane bookkeeping that must stay physically
// resident in the base file regardless of any domain's flip state — most
// notably `settings`, which stores schema_version AND the very
// `domain_routing_flip:<domain>` flag this module reads below (see
// lib/domain-split-migration.js's module doc, "Why `settings` is the one
// table that NEVER extracts", for the full chicken-and-egg rationale). A live
// copy of one of these tables in the base file is never a violation, for any
// domain, flipped or not.
const ALWAYS_BASE_RESIDENT_TABLES = BASE_RESIDENT_TABLES; // canonical set from db-domains.js

// Tables that legitimately live in EVERY source file at once, by design — the mirror image of
// ALWAYS_BASE_RESIDENT_TABLES. `memda_db_identity` (packages/shared/db-identity.js) is the one: the
// box copy keys a coordinator slot by (box_uuid, db_name), so EACH database file must carry its own
// one-row identity row, which means the table is physically present in the base file AND in every
// sibling (core.db / telemetry.db) — the exact shape the per-file ownership rule below would
// otherwise flag as a stray. It is not base-resident (db-domains.js BASE_RESIDENT_TABLES does not
// list it) and must never be swept out of a sibling, so it gets its own exemption here rather than
// being folded into that set.
const EVERY_FILE_RESIDENT_TABLES = Object.freeze(new Set(['memda_db_identity']));

// SQLite's own bookkeeping tables that legitimately show up in sqlite_master
// with type='table' but were never declared by any CTM schema file, so they
// can never appear in db-domains.js's TABLE_DOMAINS. sqlite_sequence is
// created automatically the first time an AUTOINCREMENT PK table is created;
// sqlite_stat1/sqlite_stat4 are created by ANALYZE.
const SQLITE_INTERNAL_TABLES = new Set(['sqlite_sequence', 'sqlite_stat1', 'sqlite_stat4']);

// FTS5 shadow-table suffixes SQLite generates alongside a `CREATE VIRTUAL
// TABLE... USING fts5(...)` declaration. These are real rows in
// sqlite_master (type='table') but are never themselves declared via a
// CREATE TABLE statement, so Gate 2's source-file scan never sees them and
// db-domains.js never lists them by name — they inherit their parent FTS
// table's domain instead. `_content` only appears for a fts5 table that does
// NOT use external-content (content='' contentless, or no content= at all);
// harmless to check unconditionally since a suffix that doesn't apply simply
// never matches.
const FTS_SHADOW_SUFFIXES = Object.freeze(['_data', '_idx', '_docsize', '_config', '_content']);

// Dynamically-named table families that are created at RUNTIME with a computed name, so
// they can never be listed in db-domains.js TABLE_DOMAINS by hand (and adding them would
// break Gate 2a-full's "every TABLE_DOMAINS entry is declared in SCHEMA_SOURCE_FILES"
// converse check). They are matched by prefix instead and always resolve to `firehose`,
// i.e. they live in the base task-manager.db file and are never extracted — which is
// automatically true, since the migration only extracts names listed in TABLE_DOMAINS.
//   - embedding_vec_<provider>: packages/agent/embeddings.js creates one vec0 VIRTUAL TABLE per
//     embedding provider (`CREATE VIRTUAL TABLE "embedding_vec_${key}" USING vec0(...)`),
//     and sqlite-vec generates its own shadow tables alongside it (_info, _chunks,
//     _rowids, _vector_chunks00). Both the virtual table and its shadows match this prefix.
const DYNAMIC_FIREHOSE_TABLE_PREFIXES = Object.freeze(['embedding_vec_']);

function _isDynamicFirehoseTable(name) {
  return DYNAMIC_FIREHOSE_TABLE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

const ROUTING_FLAG_SETTING_PREFIX = 'domain_routing_flip:';

class DomainSplitGate4Violation extends Error {
  constructor(message, violations) {
    super(message);
    this.name = 'DomainSplitGate4Violation';
    this.violations = violations;
  }
}

function _liveTableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
    .map((r) => r.name)
    .filter((name) => !name.startsWith(RETIRED_PREFIX))
    .filter((name) => !SQLITE_INTERNAL_TABLES.has(name));
}

// Classify one live table name to a domain, or null if it cannot be
// classified at all (see module doc — that is itself a violation, not a
// pass-through).
function _classifyLiveTable(name) {
  if (isKnownTable(name)) return domainForTable(name);
  for (const suffix of FTS_SHADOW_SUFFIXES) {
    if (name.endsWith(suffix)) {
      const base = name.slice(0, -suffix.length);
      if (base && isKnownTable(base)) return domainForTable(base);
    }
  }
  if (_isDynamicFirehoseTable(name)) return 'firehose';
  return null;
}

// The set of domains a given file is currently allowed to hold LIVE tables
// for, given the routing-flags state. `fileKind` is 'firehose' (the base
// file) | 'core' | 'telemetry'.
function _allowedDomainsForFile(fileKind, routingFlags) {
  if (fileKind === 'firehose') {
    const allowed = new Set(['firehose']); // firehose never moves — always allowed here
    if (routingFlags.core !== 'flipped') allowed.add('core');
    if (routingFlags.telemetry !== 'flipped') allowed.add('telemetry');
    return allowed;
  }
  // A dedicated sibling file's identity never changes — it may only ever
  // hold its own domain's tables, whether the copy sitting in it is still
  // being verified (pre-flip) or is now authoritative (post-flip).
  return new Set([fileKind]);
}

// Pure check — never throws on a violation, returns { ok, violations,
// checkedFiles }. `core`/`firehose`/`telemetry` are already-open db handles
// (better-sqlite3 Database instances, or anything exposing
// .prepare(sql).all()); `firehose` (the base/task-manager.db file) is
// required — core/telemetry are optional (omitted entirely = "this domain's
// dedicated file isn't open in this process", which is itself checked
// against routingFlags below). `routingFlags` is `{ core?: 'flipped' |
// 'pre-flip', telemetry?: 'flipped' | 'pre-flip' }` — any key absent from the
// object (including the whole object being omitted) defaults to the SAFE
// reading, 'pre-flip': a domain is never assumed flipped just because the
// caller forgot to say so.
function checkDomainFileOwnership({ core, firehose, telemetry, routingFlags = {} } = {}) {
  if (!firehose) {
    throw new Error('domain-split-boot-assertion: firehose (base file) handle is required');
  }
  const handles = { firehose, core: core || null, telemetry: telemetry || null };
  const violations = [];

  // Forward-only guard: a domain marked flipped with no dedicated file open
  // at all has nowhere authoritative to be served from in this process.
  for (const domain of ['core', 'telemetry']) {
    if (routingFlags[domain] === 'flipped' && !handles[domain]) {
      violations.push({
        file: domain,
        table: null,
        domain,
        reason: `routingFlags.${domain} is 'flipped' but no ${domain}.db handle was opened — nothing can authoritatively serve this domain`,
      });
    }
  }

  for (const fileKind of ['firehose', 'core', 'telemetry']) {
    const handle = handles[fileKind];
    if (!handle) continue;
    const allowed = _allowedDomainsForFile(fileKind, routingFlags);
    for (const table of _liveTableNames(handle)) {
      // A table that lives in EVERY source file at once by design is never a per-file ownership
      // violation (see EVERY_FILE_RESIDENT_TABLES above): `memda_db_identity` is present in the
      // base file and in each sibling, and that is the intended shape.
      if (EVERY_FILE_RESIDENT_TABLES.has(table)) continue;
      /*
       * Base-resident tables are the one case where a table's TABLE_DOMAINS
       * classification is NOT the whole story: `ctm_device_tokens` is domain
       * 'core' yet must physically live in the base file forever, because
       * dbFor() routes every read and write of it there. So:
       *   - in the base file it is always legitimate, whatever its domain; and
       *   - in a sibling file it is ALWAYS a violation, even though its domain
       *     nominally matches that file.
       * The second half used to be missing, and _classifyLiveTable() returning
       * 'core' for a base-resident table made a stale copy in core.db look
       * perfectly legal — which is how orphaned rows
       * (device tokens, webauthn credentials, auth audit) could sit undetected in
       * the sibling files across every boot. lib/domain-base-resident-sweep.js
       * repairs them in Phase 1, before this check runs.
       */
      if (ALWAYS_BASE_RESIDENT_TABLES.has(table)) {
        if (fileKind === 'firehose') continue;
        violations.push({
          file: fileKind,
          table,
          domain: 'firehose',
          reason: `table "${table}" is base-resident and must only exist in the base file, but a copy is present in ${fileKind}.db `
            + '— every reader routes to base, so this copy is a stale duplicate that no revocation or retention sweep can reach',
        });
        continue;
      }
      const domain = _classifyLiveTable(table);
      if (!domain) {
        violations.push({
          file: fileKind,
          table,
          domain: null,
          reason: `table "${table}" is not classified in db-domains.js TABLE_DOMAINS (and is not a recognized FTS5 shadow table)`,
        });
        continue;
      }
      if (!allowed.has(domain)) {
        violations.push({
          file: fileKind,
          table,
          domain,
          reason: fileKind === 'firehose'
            ? `domain "${domain}" is flipped (routingFlags.${domain}='flipped') but its live table "${table}" is still present in the base file — dual-write hazard`
            : `table "${table}" (domain "${domain}") does not belong in the ${fileKind}.db file`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    checkedFiles: Object.keys(handles).filter((k) => handles[k]),
  };
}

// Throwing wrapper — the actual "Gate 4" entry point. Emits one loud,
// greppable log line on violation (before throwing) so a boot log always
// shows the failure even if the caller's catch swallows the error message.
function assertDomainFileOwnership(opts = {}) {
  const result = checkDomainFileOwnership(opts);
  if (!result.ok) {
    const summary = result.violations
      .map((v) => `${v.file}:${v.table || '(missing-file)'}(${v.domain || 'unclassified'})`)
      .join(', ');
    const message = `${result.violations.length} table-ownership violation(s): ${summary}`;
    const logger = (opts && opts.logger) || console;
    try { logger.error(`[domain-split-gate4] FATAL: ${message}`); } catch { /* logging must never mask the real failure */ }
    throw new DomainSplitGate4Violation(message, result.violations);
  }
  return result;
}

// Best-effort reader for the (not-yet-real — no migration ships in this
// stage) per-domain routing flag. Stored the same way every other CTM
// boolean/string setting is (packages/shared/storage/contract.js's setSetting: JSON
// value in the `settings` table's `value` column), under
// `domain_routing_flip:<domain>`. Returns `{}` (i.e. "every domain pre-flip")
// if the settings table doesn't exist yet, has no rows for these keys, or
// `db` is falsy — always the safe default, never a thrown error, since a
// missing routing flag must never be misread as "flipped".
function readDomainRoutingFlags(db) {
  const flags = {};
  if (!db) return flags;
  let hasSettings = false;
  try {
    hasSettings = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get();
  } catch {
    return flags;
  }
  if (!hasSettings) return flags;
  for (const domain of ['core', 'telemetry']) {
    try {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(`${ROUTING_FLAG_SETTING_PREFIX}${domain}`);
      if (!row) continue;
      const parsed = JSON.parse(row.value);
      if (parsed === 'flipped' || parsed === 'pre-flip') flags[domain] = parsed;
    } catch { /* malformed/missing — leave this domain's flag unset (pre-flip default) */ }
  }
  return flags;
}

module.exports = {
  DomainSplitGate4Violation,
  ROUTING_FLAG_SETTING_PREFIX,
  ALWAYS_BASE_RESIDENT_TABLES,
  EVERY_FILE_RESIDENT_TABLES,
  checkDomainFileOwnership,
  assertDomainFileOwnership,
  readDomainRoutingFlags,
};
