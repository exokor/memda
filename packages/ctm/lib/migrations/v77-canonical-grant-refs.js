'use strict';

// v77: the one-shot data fix for `program_grants` rows whose `git_push` target stores a ref in a
// NON-canonical spelling.
//
// WHY. Until this change the grant writer persisted the ref VERBATIM, so a grant made from the owner's bare
// `master` was stored as `"master"` while the push guard asked the matcher with the normalized
// `refs/heads/master` and the comparison was raw string equality. Every push form was refused
// (`no_matching_owner_grant`) for a bare-name grant, while `memda_program_grant_check` on the very
// same row returned `valid:true` (the two checks disagreed on one row). The earlier guard fix repairs the
// COMPARISON and therefore already makes those rows work; this step is the accompanying hygiene: it
// rewrites the stored spelling so the store stops carrying two shapes of one ref.
//
// SHAPE — ENSURE-ONLY, no ladder step (the same choice as v62..v76). The release contract pins the CTM
// ladder to `packages/shared/release-schema.json`, and `assertMigrationRegistry` refuses a registry key with no
// canonical version, so a v77 ladder step cannot exist while its predecessors are ensure-only. The
// CTM boot catalog (`db/parts/05-migrate-to.js#_bootEnsuresCatalog()`) is the sanctioned caller; this
// module is self-contained and idempotent, so it is equally safe to run on its own.
//
// THE UPDATE IS A SINGLE BOUNDED PASS, and the whole safety argument is in what it refuses to touch:
//   * only `action = 'git_push'` rows are candidates;
//   * only `target_json.ref` is read and rewritten — `state`, `consumed_uses`, `expires_at_ms`, the
//     owner `quote` and every other key of the JSON blob are left exactly as they were;
//   * a row whose ref is ALREADY canonical is not written at all (byte-identical);
//   * a row whose `target_json` is unparseable, or carries no string `ref`, is SKIPPED, never thrown
//     on: the migration ladder halts on the first failure, so a single malformed row must not block
//     every later migration.
// A re-run changes 0 rows by inspection: after the first pass every ref is canonical, so the
// equality test in the loop skips it.
const { canonicalRef } = require('../program/ref-canonical');

const SELECT_SQL = "SELECT id, target_json FROM program_grants WHERE action = 'git_push'";
const UPDATE_SQL = 'UPDATE program_grants SET target_json = ? WHERE id = ?';

function _tableExists(db, table) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false; // expected: a handle that cannot read sqlite_master (pre-boot/partial) has nothing to backfill
  }
}

/**
 * Rewrite every `git_push` grant target's ref to its canonical spelling. Idempotent: returns the
 * number of rows this call changed (0 on a re-run, and 0 when the table is absent — a cold/partial
 * database is never an error here, because this is a data repair, never schema).
 * @param {object} db an open better-sqlite3-style handle
 * @param {{log?: object}} [options]
 * @returns {number} rows changed
 */
function ensureCanonicalGrantRefs(db, { log = console } = {}) {
  if (!db || typeof db.prepare !== 'function') return 0;
  if (!_tableExists(db, 'program_grants')) return 0;
  let rows = [];
  try {
    rows = db.prepare(SELECT_SQL).all() || [];
  } catch {
    return 0; // expected: a mid-migration or read-only handle; the next boot retries
  }
  const update = db.prepare(UPDATE_SQL);
  let changed = 0;
  const apply = () => {
    for (const row of rows) {
      let target = null;
      try {
        target = JSON.parse(row.target_json == null ? '{}' : String(row.target_json));
      } catch {
        continue; // HANDLE: a malformed target_json is skipped, never thrown (the ladder halts on failure)
      }
      if (!target || typeof target !== 'object' || Array.isArray(target)) continue;
      const ref = target.ref;
      if (typeof ref !== 'string') continue;
      const canonical = canonicalRef(ref);
      if (!canonical || canonical === ref) continue; // already canonical (or empty) — do not write
      target.ref = canonical;
      update.run(JSON.stringify(target), row.id);
      changed += 1;
    }
  };
  try {
    // One transaction so a failure mid-pass leaves the store exactly as it was (no partial apply).
    if (typeof db.transaction === 'function') db.transaction(apply)();
    else apply();
  } catch {
    return 0; // expected: a write that cannot commit (read-only / locked) — nothing was applied
  }
  if (changed > 0) {
    log.log(`[db] canonical-grant-refs backfill: ${changed} program_grants row(s) ref -> canonical`);
  }
  return changed;
}

module.exports = { ensureCanonicalGrantRefs, SELECT_SQL, UPDATE_SQL };
