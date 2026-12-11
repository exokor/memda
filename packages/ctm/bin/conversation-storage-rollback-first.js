'use strict';

/*
 * Rollback-first: the `<database>-<migrationId>.legacy-rollback.db` copy is a TRUE
 * pre-migration snapshot, taken BEFORE this run's first mutation of that database --
 * before the backfill for ctm/memda, and before `rebuild_memda` for a memda the run
 * only picked up through `expand_memda_dependency`.
 *
 * Why this module exists at all: the copy used to be written by the run's own
 * `rollback_backup` phase, which sits AFTER backfill, AFTER `rebuild_memda` and AFTER
 * the shadow verification. On a real home that ordering made the copy useless for the
 * one thing a rollback copy is for -- `rebuild_memda` can hard-delete brain rows whose
 * content CTM never held (fixed separately: a stale CTM-origin row is now pruned only
 * when an equal-content row survives), and the copy taken after the rebuild could not
 * bring them back. A rollback copy that post-dates the destructive step cannot restore
 * what that step removed.
 *
 * Resume semantics. The copy is keyed on the RUN's migration id, and a resumed run
 * reuses its own `migrationId` (see buildMigrationRunState), so the target path is
 * stable across a crash. A resumed run therefore reuses the copy the journal already
 * records -- it never re-takes a copy from a database this run has already mutated,
 * which would silently turn a rollback copy into a half-migrated snapshot. Only a
 * database with no recorded copy gets one, and that call happens before any mutation.
 *
 * A sibling module of bin/conversation-storage-auto-migration-lib.js rather than lines
 * inside it: that file is size-ratcheted (its function-size budget is spent), and this
 * file's logic is executable in isolation against fixture paths.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROLLBACK_SUFFIX = '.legacy-rollback.db';

// `<database id>-<migration id>.legacy-rollback.db`, the exact name
// bin/conversation-storage-rollback-retention.js sweeps: both the naming and the
// `state.databases[id].rollbackBackup` record shape are unchanged by this module.
function rollbackCopyPath(backupDir, spec, migrationId) {
  return path.join(backupDir, `${spec.id}-${migrationId}${ROLLBACK_SUFFIX}`);
}

// Every database handle is opened by the CALLER's `withDb` (auto-migration-lib.js's own helper),
// so this module opens none: the run keeps exactly one sqlite-writer surface, and a fixture test
// can drive the module with its own opener.
function _verifyExistingCopy(target, withDb) {
  try {
    return withDb({ path: target }, (db) => db.pragma('integrity_check', { simple: true }) === 'ok', true) === true;
  } catch {
    // A file that is not a database at all fails the open or the pragma as SQLITE_NOTADB; it is a
    // failed integrity check, reported with the same name as a torn one -- the caller never
    // silently overwrites a copy it could not verify.
    /* expected: unopenable or unreadable copy == failed integrity check */
    return false;
  }
}

// Take one database's copy now, or adopt the file already sitting at the target path
// (a previous attempt's copy, or an aborted run's leftover) after an integrity check.
function _takeCopy({ spec, target, withDb, migration }) {
  if (fs.existsSync(target)) {
    if (!_verifyExistingCopy(target, withDb)) {
      throw Object.assign(new Error('existing rollback backup failed integrity verification'), {
        code: 'conversation_migration_backup_failed', database: spec.id,
      });
    }
    return { path: target, bytes: fs.statSync(target).size, verified: true };
  }
  return withDb(spec, (db) => migration.createLegacyRollbackCopy(db, target));
}

// One database: reuse the copy the journal records (resume), else take a fresh one.
// Returns the state entry; never touches the database beyond reading it.
function ensureRollbackCopy({ spec, state, backupDir, withDb, migration }) {
  const prior = state.databases[spec.id] || {};
  if (prior.rollbackBackup?.path) return prior; // a resumed run keeps its own copy
  return {
    ...prior,
    path: prior.path || spec.path,
    rollbackBackup: _takeCopy({
      spec, target: rollbackCopyPath(backupDir, spec, state.migrationId), withDb, migration,
    }),
  };
}

// Every planned database gets its copy before this run's first mutation of it.
// Idempotent by construction: a database whose copy is already journaled is left exactly
// as it was, so the run's later `rollback_backup` phase (kept as the ordering witness a
// boot-after-crash reads) can call this again and change nothing. Returns the ids this
// call actually took a copy for -- the boot log's evidence that the copy precedes the
// backfill rather than following the rebuild.
function ensureRollbackCopies({ specs, state, backupDir, withDb, migration }) {
  const taken = [];
  for (const spec of specs) {
    const before = state.databases[spec.id]?.rollbackBackup;
    state.databases[spec.id] = ensureRollbackCopy({ spec, state, backupDir, withDb, migration });
    if (!before) taken.push(spec.id);
  }
  return taken;
}

module.exports = { ROLLBACK_SUFFIX, ensureRollbackCopies, ensureRollbackCopy, rollbackCopyPath };
