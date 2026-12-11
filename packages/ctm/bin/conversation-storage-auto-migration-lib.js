'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
// The one atomic-write implementation lives in the platform seam.
const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');
const Database = require('better-sqlite3');
const { rawLegacyBootstrapReady } = require('./conversation-storage-ladder-gate');
const migration = require('../../../tools/conversation-storage-v2-migration');
const { sanitizeInspectionViolations } = require('@memda/shared/conversation-storage-v2-contract');
const { writeTrajectoryArtifact } = require('@memda/shared/trajectory-artifact-writer');
const {
  buildMigrationRunState,
  databaseGenerations,
  inspectCompletedMarkerSpec,
  bindObservedDatabaseGenerations,
} = require('./conversation-storage-generation-evidence');
const { inspectCompletedMarker } = require('./conversation-storage-completed-marker');
// Memda liveness from the write-lock identity record, the
// proven-owned daemon stop before the first memda write, and a fail-closed foreign holder.
const { ensureMemdaOwnerStopped } = require('./conversation-storage-memda-owner');
// No-op when options.profile is absent so behaviour is byte-identical to today: this
// module only ever calls profile.measure/measureAsync around existing calls, never adds
// new work, so an absent profile just means the timing calls disappear.
const NOOP_PHASE_PROFILE = Object.freeze({
  mark() {},
  measure(_label, fn) { return fn(); },
  async measureAsync(_label, fn) { return fn(); },
  current() { return null; },
  summary() { return ''; },
});

const JOURNAL_FILE = 'conversation-storage-v2-migration.json';
const LOCK_FILE = 'conversation-storage-v2.lock';
const MAX_LOCK_AGE_MS = 24 * 60 * 60 * 1000;
// The retention floor and the boot-time expiry of a `.legacy-rollback.db` copy.
const { ROLLBACK_RETENTION_MS, resolveBackupDir, sweepExpiredRollbackCopies } = require('./conversation-storage-rollback-retention');
// The legacy CTM/brain backup floor. The run RECORDS the candidates it may retire (retire_rollback
// below); a later boot that does NOT run the migration expires the ones a PREVIOUS run journaled, never younger
// than ROLLBACK_RETENTION_MS past that run's completion.
const legacyRetention = require('./conversation-storage-legacy-backup-retention');
// Rollback-first: the copy is taken before this run's first mutation (own module: function-size budget).
const rollbackFirst = require('./conversation-storage-rollback-first');
// The rebuild_memda branch, sliced with a journaled cursor (the hub crash-loop fix).
const { runBootRebuildMemda } = require('./conversation-storage-auto-migration-rebuild');
// A reconcile-class-only reason gets a background reconcile, not a boot-blocking
// re-run. `database_generation_changed` (identity change alone, e.g. a repaired-file
// swap) is REBIND_CLASS, not RERUN_CLASS -- conflating them re-purges telemetry.db. A restored
// legacy file still carries its own RERUN_CLASS code too, so it re-runs.
const RERUN_CLASS = new Set([
  'required_table_missing', 'prohibited_rows', 'prohibited_schema', 'prohibited_columns',
  'prohibited_tables', 'retained_history_guard_dirty', 'inspection_failed',
]);
const REBIND_CLASS = new Set(['database_generation_changed']);

function _ensurePrivateDir(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

function _atomicWriteJson(filePath, value) {
  _ensurePrivateDir(path.dirname(filePath));
  writeFileAtomicSync(filePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function _readJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

function _paths(options) {
  const controlDir = path.resolve(String(options.controlDir || path.join(path.dirname(options.ctmDbPath || options.memdaDbPath), 'migration-control')));
  return {
    controlDir,
    journalPath: path.join(controlDir, JOURNAL_FILE),
    lockPath: path.join(controlDir, LOCK_FILE),
  };
}

function _processAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try { process.kill(value, 0); return true; } catch { return false; }
}

function _acquireLock(lockPath) {
  _ensurePrivateDir(path.dirname(lockPath));
  try {
    fs.writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const lock = _readJson(lockPath);
    const startedAtMs = Date.parse(String(lock?.startedAt || ''));
    const lockAgeMs = Number.isFinite(startedAtMs) ? Math.max(0, Date.now() - startedAtMs) : 0;
    const ownerAlive = lock && _processAlive(lock.pid);
    const currentPidWasReused = ownerAlive
      && Number(lock.pid) === process.pid
      && lockAgeMs >= MAX_LOCK_AGE_MS;
    if (ownerAlive && !currentPidWasReused) {
      const locked = new Error('conversation storage migration is already running');
      locked.code = 'conversation_migration_locked';
      throw locked;
    }
    fs.unlinkSync(lockPath);
    return _acquireLock(lockPath);
  }
}

function _databaseSpecs(options) {
  const specs = [];
  if (options.ctmDbPath) {
    const primary = path.resolve(options.ctmDbPath);
    specs.push({
      id: 'ctm', kind: 'ctm', path: primary, backfill: true,
      allowRetainedCtmHistoryRows: false,
    });
    for (const [id, name] of [['ctm_core', 'core.db'], ['ctm_telemetry', 'telemetry.db']]) {
      specs.push({ id, kind: 'ctm', path: path.join(path.dirname(primary), name), backfill: false });
    }
  }
  if (options.memdaDbPath) specs.push({ id: 'memda', kind: 'memda', path: path.resolve(options.memdaDbPath), backfill: true });
  return specs.filter((spec) => fs.existsSync(spec.path));
}

function recoverAutomaticConversationMigrationDatabases(options = {}) {
  const candidates = [];
  if (options.ctmDbPath) {
    const primary = path.resolve(options.ctmDbPath);
    candidates.push(primary, path.join(path.dirname(primary), 'core.db'), path.join(path.dirname(primary), 'telemetry.db'));
  }
  if (options.memdaDbPath) candidates.push(path.resolve(options.memdaDbPath));
  return [...new Set(candidates)].map((dbPath) => migration.recoverInterruptedCompaction(dbPath));
}

function _assertDatabasesOffline(specs) {
  for (const spec of specs) {
    const db = new Database(spec.path, { timeout: 1, fileMustExist: true });
    try {
      db.pragma('busy_timeout = 0');
      db.exec('BEGIN IMMEDIATE');
      db.exec('ROLLBACK');
    } catch (cause) {
      try { db.exec('ROLLBACK'); }
      catch (rollbackError) { cause.rollbackErrorCode = String(rollbackError?.code || 'rollback_failed'); }
      if (cause?.code === 'SQLITE_BUSY' || cause?.code === 'SQLITE_LOCKED') {
        const error = new Error(`database is still owned by another writer: ${spec.id}`);
        error.code = 'conversation_migration_database_busy';
        error.database = spec.id;
        throw error;
      }
      throw cause;
    } finally { db.close(); }
  }
}

function _availableDiskBytes(directory) {
  const stats = fs.statfsSync(directory);
  return Number(stats.bavail) * Number(stats.bsize);
}

function _assertDiskHeadroom(specs, options) {
  const liveBytes = specs.reduce((total, spec) => total + fs.statSync(spec.path).size, 0);
  const requiredBytes = Math.ceil(liveBytes * 4.25) + (16 * 1024 * 1024);
  const available = typeof options.availableDiskBytes === 'function'
    ? Number(options.availableDiskBytes(path.dirname(specs[0].path)))
    : Math.min(...specs.map((spec) => _availableDiskBytes(path.dirname(spec.path))));
  if (!Number.isFinite(available) || available < requiredBytes) {
    const error = new Error('insufficient disk space for verified migration backups and compaction');
    error.code = 'conversation_migration_insufficient_disk';
    error.requiredBytes = requiredBytes;
    error.availableBytes = Number.isFinite(available) ? Math.max(0, available) : 0;
    throw error;
  }
  return { liveBytes, requiredBytes, availableBytes: available };
}

function _withDb(spec, callback, readonly = false) {
  const db = new Database(spec.path, readonly ? { readonly: true, fileMustExist: true } : undefined);
  try { return callback(db); } finally { db.close(); }
}

function _alreadyClean(specs) {
  const evidence = {};
  for (const spec of specs) {
    const result = _withDb(spec, (db) => {
      const requiredTable = spec.id === 'ctm' ? 'conversation_text_items_v2'
        : (spec.id === 'memda' ? 'conversation_projection_v2' : '');
      const hasRequiredTable = !requiredTable || !!db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
      ).get(requiredTable);
      const absence = migration.inspectDatabaseAbsence(db, {
        kind: spec.kind,
        allowRetainedCtmHistoryRows: spec.allowRetainedCtmHistoryRows === true,
      });
      if (!hasRequiredTable || !absence.ok) return { hasRequiredTable, absence, verification: null };
      const verification = migration.verifyDatabase(db, {
        kind: spec.kind,
        allowRetainedCtmHistoryRows: spec.allowRetainedCtmHistoryRows === true,
      });
      return { verification, hasRequiredTable, absence };
    }, true);
    if (!result.verification?.ok || !result.hasRequiredTable) return null;
    const bytes = fs.statSync(spec.path).size;
    evidence[spec.id] = {
      path: spec.path,
      beforeBytes: bytes,
      afterBytes: bytes,
      reclaimedBytes: 0,
      accepted: 0,
      rejected: 0,
      verification: result.verification,
    };
  }
  return evidence;
}

function _writeState(paths, state, phase, extra = {}) {
  const next = {
    ...state,
    ...extra,
    phase,
    active: !['complete', 'failed', 'skipped'].includes(extra.state || state.state),
    updatedAt: new Date().toISOString(),
  };
  _atomicWriteJson(paths.journalPath, next);
  return next;
}

// Expire the legacy backups a PREVIOUS run journaled, past the floor -- called only on the boots
// that do NOT run the migration (clean already_complete, generation_rebound), never on a run/re-run boot.
function _sweepJournaledLegacyBackups(journal, options) {
  return Boolean(legacyRetention.sweepExpiredLegacyBackups({ journal, now: options.now, removeFile: options.removeFile }));
}

function _removeFile(options, filePath) {
  if (typeof options.removeFile === 'function') return options.removeFile(filePath);
  return fs.unlinkSync(filePath);
}

function _retryCleanupPending(state, options) {
  const remaining = [];
  for (const entry of state.cleanupPending || []) {
    if (!entry?.path || !fs.existsSync(entry.path)) continue;
    try { _removeFile(options, entry.path); }
    catch (error) {
      remaining.push({ ...entry, code: String(error?.code || 'cleanup_failed') });
    }
  }
  const changed = remaining.length !== (state.cleanupPending || []).length;
  state.cleanupPending = remaining;
  return changed;
}

function readAutomaticConversationMigrationStatus(options = {}) {
  const paths = _paths(options);
  const journal = _readJson(paths.journalPath);
  if (!journal) return { state: 'pending', phase: 'not_started', active: false, journalPath: paths.journalPath };
  return { ...journal, journalPath: paths.journalPath };
}

function markFreshAutomaticConversationMigrationComplete(options = {}) {
  const paths = _paths(options);
  _acquireLock(paths.lockPath);
  try {
    const now = new Date().toISOString();
    const state = {
      schemaVersion: 1,
      migrationId: crypto.randomUUID(),
      state: 'complete',
      phase: 'complete',
      active: false,
      skipped: 'fresh_install',
      startedAt: now,
      updatedAt: now,
      completedAt: now,
      databases: {},
      cleanBackups: {},
      irreversibleAt: null,
      error: null,
      databaseGenerations: databaseGenerations(_databaseSpecs(options)),
    };
    _atomicWriteJson(paths.journalPath, state);
    return state;
  } finally {
    try { fs.unlinkSync(paths.lockPath); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }
}

// Boot-order gate. THE CTM MIGRATION LADDER OWNS THE
// PROVENANCE COLUMN. bin/ctm-service-entry.js runs this whole service BEFORE it
// requires ../server (its `startServer` callback is what boots db.js), so on a
// database the ladder has not yet taken to v25 this service is looking at a
// pre-v25 `conversation_text_items_v2` -- no `provenance` column. Anything here
// that reads it (tools/conversation-storage-v2-migration.js's
// rebuildMemdaFromCtm select) then dies with
// `SQLITE_ERROR: no such column: t.provenance` and takes the boot down with it when a
// dev instance is booted from a copy of live databases.
//
// Normally this is an ORDER gate: populated canonical/staged stores must wait for
// v25 classification. The only exception is a raw legacy bootstrap with no
// canonical payload at all; offline migration can then create and classify it.
const CONVERSATION_PROVENANCE_LADDER_VERSION = 25;

function _ctmLadderVersion(ctmDbPath) {
  let db = null;
  try {
    db = new Database(ctmDbPath, { readonly: true, fileMustExist: true });
    const row = db.prepare("SELECT value FROM settings WHERE key='schema_version'").get();
    const version = Number.parseInt(String(row?.value ?? ''), 10);
    return Number.isFinite(version) ? version : 0;
  } catch {
    // A database with no `settings` table has never run the ladder at all, which
    // is the same answer as version 0 for this gate's purposes. An unreadable
    // file is caught by the ordinary preflight further down, not here.
    /* expected: pre-ladder or unreadable database reads as version 0 */
    return 0;
  } finally {
    try { if (db) db.close(); } catch { /* expected: closing a failed open */ }
  }
}

// Exported for the boot-order test: the store shape this service needs before it
// may read provenance.
function ctmLadderProvenanceGate(ctmDbPath) {
  const ladderVersion = _ctmLadderVersion(ctmDbPath);
  if (ladderVersion >= CONVERSATION_PROVENANCE_LADDER_VERSION) return null;
  if (rawLegacyBootstrapReady(ctmDbPath)) return null;
  return {
    state: 'skipped',
    active: false,
    skipped: 'ladder_below_provenance_version',
    ladderVersion,
    requiredLadderVersion: CONVERSATION_PROVENANCE_LADDER_VERSION,
  };
}

function runAutomaticConversationMigration(options = {}) {
  const profile = options.profile || NOOP_PHASE_PROFILE;
  const paths = _paths(options);
  profile.measure('recover_databases', () => recoverAutomaticConversationMigrationDatabases(options));
  const specs = _databaseSpecs(options);
  if (!specs.length) return { state: 'skipped', active: false, skipped: 'no_databases' };
  sweepExpiredRollbackCopies({ ...options, controlDir: paths.controlDir }); // Expires a PREVIOUS run's copy on EVERY boot outcome, including already_complete/generation_rebound
  // See CONVERSATION_PROVENANCE_LADDER_VERSION above: defer the whole service
  // until db.js's ladder has stamped the provenance version on THIS database.
  const ctmSpecForGate = specs.find((spec) => spec.id === 'ctm');
  if (ctmSpecForGate) {
    const deferred = profile.measure('ladder_gate', () => ctmLadderProvenanceGate(ctmSpecForGate.path));
    if (deferred) {
      console.error('[conversation-storage-migration] deferred: '
        + `ladder_below_provenance_version ladderVersion=${deferred.ladderVersion} `
        + `required=${deferred.requiredLadderVersion} db=${path.basename(ctmSpecForGate.path)} `
        + '(db.js migrates it to the provenance shape during this boot; the next boot migrates conversation storage)');
      return deferred;
    }
  }
  let previous = profile.measure('read_journal', () => _readJson(paths.journalPath));
  const previousComplete = previous?.state === 'complete' ? previous : null;
  const completedInspection = previous?.state === 'complete' ? profile.measure('marker:inspect', () => inspectCompletedMarker({
    specs, expectedGenerations: previous.databaseGenerations,
    inspectSpec: inspectCompletedMarkerSpec,
  })) : null;
  if (previous?.state === 'complete' && completedInspection.clean) {
    const generationsChanged = bindObservedDatabaseGenerations(previous, specs);
    const legacySwept = _sweepJournaledLegacyBackups(previous, options);
    if (_retryCleanupPending(previous, options) || generationsChanged || legacySwept) {
      previous.updatedAt = new Date().toISOString();
      _atomicWriteJson(paths.journalPath, previous);
    }
    return { ...previous, active: false, skipped: 'already_complete' };
  }
  let restartPreflight = null;
  // Named separately from `restartPreflight` itself so the _alreadyClean guard
  // below is legible on its own terms -- any future restartPreflight reason that is
  // not RERUN_CLASS must not silently hide _alreadyClean the way `!restartPreflight`
  // did for every marker-invalid boot.
  let plannedSpecHasRerunClassReason = false;
  if (previous?.state === 'complete') {
    const unregistered = specs.flatMap((spec) => (completedInspection.databases[spec.id]?.violations || [])
      .filter((violation) => violation.code === 'unknown_conversation_table_rows')
      .map((violation) => `${spec.id}.${violation.objectId}`));
    if (unregistered.length) {
      const error = new Error(`unregistered conversation table(s) with rows: ${unregistered.join(', ')} -- add each to CTM_KNOWN_CONVERSATION_TABLES in packages/shared/conversation-storage-v2-contract.js; no purge was attempted`);
      error.code = 'conversation_storage_unregistered_table';
      error.tables = unregistered;
      throw error;
    }
    const uncleanIds = specs.filter((spec) => !completedInspection.databases[spec.id]?.clean).map((spec) => spec.id);
    const rerunIds = uncleanIds.filter((id) => (completedInspection.databases[id]?.reasonCodes || []).some((code) => RERUN_CLASS.has(code)));
    if (!rerunIds.length) {
      const generationRebound = uncleanIds.some((id) => (completedInspection.databases[id]?.reasonCodes || []).some((code) => REBIND_CLASS.has(code)));
      require('./conversation-storage-reconcile').requestProjectionReconcile(paths.journalPath, { reason: 'canonical_projection_mismatch', mismatch: null });
      const legacySwept = _sweepJournaledLegacyBackups(previous, options);
      if (bindObservedDatabaseGenerations(previous, specs) || legacySwept) { previous.updatedAt = new Date().toISOString(); _atomicWriteJson(paths.journalPath, previous); }
      return { ...previous, active: false, skipped: generationRebound ? 'generation_rebound' : 'already_complete' };
    }
    restartPreflight = {
      schemaVersion: 1,
      reason: 'completed_marker_invalid',
      plannedDatabaseIds: rerunIds,
      databases: completedInspection.databases,
    };
    plannedSpecHasRerunClassReason = true;
    previous = null;
  }
  // A resumed run keeps the planned subset it was started with; re-planning every
  // database would reach purge_resume with no state entry for the unplanned ones.
  if (!restartPreflight && previous?.restartPreflight) restartPreflight = previous.restartPreflight;
  const plannedDatabaseIds = new Set(restartPreflight
    ? restartPreflight.plannedDatabaseIds
    : specs.map((spec) => spec.id));
  const plannedSpecs = () => specs.filter((spec) => plannedDatabaseIds.has(spec.id));
  _acquireLock(paths.lockPath);
  const canaries = Array.isArray(options.canaries) ? options.canaries.map(String).filter(Boolean) : [];
  const batchLimit = Math.max(1, Math.min(5000, Number(options.batchLimit) || 5000));
  const batchByteLimit = Math.max(64 * 1024, Math.min(32 * 1024 * 1024,
    Number(options.batchByteLimit) || (8 * 1024 * 1024)));
  const backupDir = resolveBackupDir({ controlDir: paths.controlDir, backupDir: options.backupDir });
  _ensurePrivateDir(backupDir);
  let state = buildMigrationRunState({
    previous, previousComplete, plannedDatabaseIds, restartPreflight,
    newMigrationId: crypto.randomUUID(), nowIso: new Date().toISOString(),
  });
  const checkpoint = (phase, extra = {}) => {
    state = _writeState(paths, state, phase, extra);
    if (options.faultAfterPhase === phase) {
      const fault = new Error(`injected migration fault after ${phase}`);
      fault.code = 'conversation_migration_injected_fault';
      throw fault;
    }
  };
  try {
    checkpoint('preflight');
    if (!state.irreversibleAt && !plannedSpecHasRerunClassReason) {
      const cleanEvidence = _alreadyClean(specs);
      if (cleanEvidence) {
        state.databases = cleanEvidence;
        state.state = 'complete';
        state.active = false;
        state.skipped = 'already_clean';
        state.completedAt = new Date().toISOString();
        state.databaseGenerations = databaseGenerations(specs);
        checkpoint('complete', { state: 'complete' });
        return state;
      }
    }
    if (!state.irreversibleAt) {
      // Stop this instance's PROVEN-OWNED Memda before the first memda write, and
      // probe only the databases this run will mutate -- `specs` included a live memda in a
      // CTM-only rerun, which blocked the boot on a database it was never going to touch.
      const memdaSpecForPreflight = specs.find((spec) => spec.id === 'memda');
      const memdaOwner = memdaSpecForPreflight && plannedDatabaseIds.has('memda')
        ? ensureMemdaOwnerStopped(memdaSpecForPreflight.path, options.memdaOwner || {}) : null;
      profile.measure('assert_databases_offline', () => _assertDatabasesOffline(plannedSpecs()));
      const headroomDatabaseIds = new Set(plannedDatabaseIds);
      if (headroomDatabaseIds.has('ctm') && specs.some((spec) => spec.id === 'memda')) {
        headroomDatabaseIds.add('memda');
      }
      state.preflight = {
        disk: profile.measure('assert_disk_headroom', () => _assertDiskHeadroom(
          specs.filter((spec) => headroomDatabaseIds.has(spec.id)),
          options,
        )),
        databaseOwnership: 'offline',
        ...(memdaOwner ? { memdaOwner } : {}),
      };
      checkpoint('preflight');
      checkpoint('inventory');
      for (const spec of plannedSpecs()) {
        const inventory = _withDb(spec, (db) => migration.inventoryDatabase(db));
        const prior = state.databases[spec.id] || {};
        const resumeBackfill = spec.backfill && (Number(prior.cursor || 0) > 0
          || prior.blobComplete === true || prior.blobCursor != null);
        state.databases[spec.id] = {
          ...prior,
          path: spec.path,
          beforeBytes: Number(prior.beforeBytes || fs.statSync(spec.path).size),
          inventory,
          accepted: resumeBackfill ? Number(prior.accepted || 0) : 0,
          rejected: resumeBackfill ? Number(prior.rejected || 0) : 0,
          ambiguous: resumeBackfill ? Number(prior.ambiguous || 0) : 0,
          cursor: resumeBackfill ? Number(prior.cursor) : 0,
          blobCursor: resumeBackfill ? (prior.blobCursor || null) : null,
          blobComplete: resumeBackfill ? prior.blobComplete === true : false,
        };
      }
      // Rollback-first: the TRUE pre-migration snapshot, taken before the backfill below.
      rollbackFirst.ensureRollbackCopies({ specs: plannedSpecs(), state, backupDir, withDb: _withDb, migration });
      checkpoint('backfill');
      let backfillBatchCount = 0;
      for (const spec of plannedSpecs()) {
        if (!spec.backfill) continue;
        if (spec.kind === 'ctm' && !state.databases[spec.id].blobComplete) {
          let blobCursor = state.databases[spec.id].blobCursor || {
            sessionId: '', messageIndex: -1, offset: 0,
          };
          let blobDone = false;
          while (!blobDone) {
            const recoveryEvents = [];
            const batch = profile.measure(`run:backfill:${spec.id}`, () => _withDb(spec, (db) => migration.backfillCtmLegacyConversationBlobs(db, {
              afterSessionId: blobCursor.sessionId,
              afterMessageIndex: blobCursor.messageIndex,
              afterOffset: blobCursor.offset,
              limit: batchLimit,
              byteLimit: batchByteLimit,
              onRecoveryArtifact(event) { recoveryEvents.push(event); },
            })));
            blobDone = batch.done;
            blobCursor = {
              sessionId: batch.nextSessionId,
              messageIndex: batch.nextMessageIndex,
              offset: batch.nextOffset,
            };
            state.databases[spec.id].accepted += batch.accepted;
            state.databases[spec.id].rejected += batch.rejected;
            state.databases[spec.id].ambiguous += Number(batch.ambiguous || 0);
            state.databases[spec.id].blobCursor = blobCursor;
            state.databases[spec.id].blobComplete = blobDone;
            if (recoveryEvents.length) {
              const artifact = writeTrajectoryArtifact({
                enabled: true,
                root: path.join(paths.controlDir, 'conversation-recovery-artifacts'),
                provider: 'migration',
                runId: `${state.migrationId}-${spec.id}-blob-${blobCursor.offset}`,
                events: recoveryEvents,
                retentionDays: Number(options.recoveryRetentionDays) || 30,
                capturePolicy: 'migration-recovery',
              });
              state.recoveryArtifacts.push({
                artifactId: artifact.artifactId,
                database: spec.id,
                eventCount: recoveryEvents.length,
                expiresAtMs: artifact.expiresAtMs,
              });
            }
            checkpoint('backfill');
            if (batch.scanned > 0) {
              backfillBatchCount += 1;
              if (typeof options.onBackfillBatch === 'function') {
                options.onBackfillBatch({
                  database: spec.id,
                  source: 'session_conversations',
                  nextCursor: blobCursor.offset,
                  scanned: batch.scanned,
                  scannedBytes: Number(batch.scannedBytes || 0),
                  accepted: batch.accepted,
                  rejected: batch.rejected,
                  ambiguous: Number(batch.ambiguous || 0),
                });
              }
              if (Number(options.faultAfterBackfillBatches) === backfillBatchCount) {
                const fault = new Error('injected migration fault after backfill batch');
                fault.code = 'conversation_migration_injected_fault';
                throw fault;
              }
            }
          }
        }
        let cursor = Number(state.databases[spec.id].cursor || 0);
        let done = false;
        while (!done) {
          const afterCursor = cursor;
          const recoveryEvents = [];
          const batch = profile.measure(`run:backfill:${spec.id}`, () => _withDb(spec, (db) => spec.kind === 'ctm'
            ? migration.backfillCtmLegacy(db, {
              afterId: cursor,
              limit: batchLimit,
              byteLimit: batchByteLimit,
              onRecoveryArtifact(event) { recoveryEvents.push(event); },
            })
            : migration.backfillMemdaChat(db, {
              afterRowid: cursor,
              limit: batchLimit,
              byteLimit: batchByteLimit,
            })));
          cursor = spec.kind === 'ctm' ? batch.nextId : batch.nextRowid;
          done = batch.done;
          state.databases[spec.id].accepted += batch.accepted;
          state.databases[spec.id].rejected += batch.rejected;
          state.databases[spec.id].ambiguous += Number(batch.ambiguous || 0);
          state.databases[spec.id].cursor = cursor;
          if (recoveryEvents.length) {
            const artifact = writeTrajectoryArtifact({
              enabled: true,
              root: path.join(paths.controlDir, 'conversation-recovery-artifacts'),
              provider: 'migration',
              runId: `${state.migrationId}-${spec.id}-${cursor}`,
              events: recoveryEvents,
              retentionDays: Number(options.recoveryRetentionDays) || 30,
              capturePolicy: 'migration-recovery',
            });
            state.recoveryArtifacts.push({
              artifactId: artifact.artifactId,
              database: spec.id,
              eventCount: recoveryEvents.length,
              expiresAtMs: artifact.expiresAtMs,
            });
          }
          checkpoint('backfill');
          backfillBatchCount += 1;
          if (typeof options.onBackfillBatch === 'function') {
            options.onBackfillBatch({
              database: spec.id,
              afterCursor,
              nextCursor: cursor,
              scanned: batch.scanned,
              scannedBytes: Number(batch.scannedBytes || 0),
              accepted: batch.accepted,
              rejected: batch.rejected,
              ambiguous: Number(batch.ambiguous || 0),
            });
          }
          if (Number(options.faultAfterBackfillBatches) === backfillBatchCount) {
            const fault = new Error('injected migration fault after backfill batch');
            fault.code = 'conversation_migration_injected_fault';
            throw fault;
          }
        }
      }
      const ctmSpec = specs.find((spec) => spec.id === 'ctm');
      const memdaSpec = specs.find((spec) => spec.id === 'memda');
      if (ctmSpec && memdaSpec && plannedDatabaseIds.has('ctm')
        && !plannedDatabaseIds.has('memda')) {
        const ctmDb = new Database(ctmSpec.path, { readonly: true, fileMustExist: true });
        const memdaDb = new Database(memdaSpec.path, { readonly: true, fileMustExist: true });
        let expandMemdaDependency = restartPreflight?.databases?.ctm?.generationChanged === true;
        try {
          if (!expandMemdaDependency) {
            const shadow = migration.shadowCtmToMemda(ctmDb, memdaDb, { canaries });
            expandMemdaDependency = !shadow.ok;
          }
        } catch {
          expandMemdaDependency = true;
        } finally { ctmDb.close(); memdaDb.close(); }
        if (expandMemdaDependency) {
          // Still inside the !state.irreversibleAt guard above: the expansion adds
          // memda AFTER the preflight probe, so the owner must be proven stopped here too,
          // before rebuild_memda -- and memda alone is re-probed.
          state.preflight.memdaOwner = ensureMemdaOwnerStopped(memdaSpec.path, options.memdaOwner || {});
          _assertDatabasesOffline([memdaSpec]);
          plannedDatabaseIds.add('memda');
          delete state.cleanBackups.memda;
          state.restartPreflight.plannedDatabaseIds = specs
            .filter((spec) => plannedDatabaseIds.has(spec.id))
            .map((spec) => spec.id);
          const prior = state.databases.memda || {};
          state.databases.memda = {
            ...prior,
            path: memdaSpec.path,
            beforeBytes: Number(prior.beforeBytes || fs.statSync(memdaSpec.path).size),
            inventory: _withDb(memdaSpec, (db) => migration.inventoryDatabase(db), true),
            accepted: 0,
            rejected: 0,
            ambiguous: 0,
            cursor: 0,
            blobCursor: null,
            blobComplete: false,
            // Rollback-first: the expansion invalidates any older copy, like cleanBackups above.
            rollbackBackup: null,
          };
          // Rollback-first: memda's snapshot, before rebuild_memda -- its first write this run.
          rollbackFirst.ensureRollbackCopies({ specs: plannedSpecs(), state, backupDir, withDb: _withDb, migration });
          checkpoint('expand_memda_dependency');
        }
      }
      // This run's rebuild verdict (reused by the :shadow block below, never compared twice).
      let memdaRebuildVerdict = null;
      if (ctmSpec && memdaSpec && plannedDatabaseIds.has('memda')) {
        memdaRebuildVerdict = runBootRebuildMemda({
          ctmDb: new Database(ctmSpec.path, { readonly: true, fileMustExist: true }),
          memdaDb: new Database(memdaSpec.path),
          batchLimit, options, state, checkpoint,
        });
      }
      checkpoint('shadow');
      if (ctmSpec && memdaSpec
        && (plannedDatabaseIds.has('ctm') || plannedDatabaseIds.has('memda'))) {
        const ctmDb = new Database(ctmSpec.path, { readonly: true, fileMustExist: true });
        const memdaDb = new Database(memdaSpec.path, { readonly: true, fileMustExist: true });
        try {
          // A full shadowDatabase(ctm) iterate is only warranted when ctm is
          // actually planned -- a memda-only re-run must not pay for scanning the
          // whole (unplanned) ctm database; shadowCtmToMemda still runs either way
          // since it is how a memda-only rebuild gets verified against ctm.
          const ctmShadow = plannedDatabaseIds.has('ctm')
            ? migration.shadowDatabase(ctmDb, { kind: 'ctm', canaries })
            : { ok: true };
          // A rebuild THIS run already compared the two stores in its verify phase, so reuse
          // that verdict instead of paying the measured 80 s cast for it twice.
          const memdaShadow = memdaRebuildVerdict
            ? { ...memdaRebuildVerdict.comparison, verifiedBy: 'rebuild' }
            : migration.shadowCtmToMemda(ctmDb, memdaDb, { canaries });
          if (!ctmShadow.ok || !memdaShadow.ok) {
            const summary = (shadow) => ({
              ok: shadow.ok,
              missing: Number(shadow.comparison?.missing || 0),
              changed: Number(shadow.comparison?.changed || 0),
              extra: Number(shadow.comparison?.extra || 0),
              canaryHits: Number(shadow.canaryHits?.length || 0),
              forbiddenKinds: Number(shadow.forbiddenKinds || 0),
            });
            const error = new Error('conversation shadow verification failed');
            error.code = 'conversation_migration_shadow_failed';
            error.shadow = { ctm: summary(ctmShadow), memda: summary(memdaShadow) };
            throw error;
          }
        } finally { ctmDb.close(); memdaDb.close(); }
      } else {
        for (const spec of plannedSpecs().filter((candidate) => candidate.backfill)) {
          const shadow = _withDb(spec, (db) => migration.shadowDatabase(db, { kind: spec.kind, canaries }), true);
          if (!shadow.ok) throw Object.assign(new Error(`${spec.kind} shadow verification failed`), { code: 'conversation_migration_shadow_failed' });
        }
      }
      checkpoint('rollback_backup');
      // Rollback-first: the copies already exist (taken before the backfill); this phase keeps
      // its name as the ordering witness and re-asserts them without ever re-taking one.
      rollbackFirst.ensureRollbackCopies({ specs: plannedSpecs(), state, backupDir, withDb: _withDb, migration });
      state.irreversibleAt = new Date().toISOString();
      checkpoint('purge');
    } else checkpoint('purge_resume');
    for (const spec of plannedSpecs()) {
      let purgeReport;
      const verification = _withDb(spec, (db) => {
        purgeReport = spec.kind === 'ctm'
          ? migration.purgeCtmLegacy(db, { retainSafeHistoryRows: spec.allowRetainedCtmHistoryRows === true })
          : migration.purgeMemdaLegacy(db);
        return migration.verifyDatabase(db, { kind: spec.kind, canaries, allowRetainedCtmHistoryRows: spec.allowRetainedCtmHistoryRows === true });
      });
      if (!verification.ok) throw Object.assign(new Error(`${spec.kind} purge verification failed: ${JSON.stringify(sanitizeInspectionViolations(verification.violations || []))}`), { code: 'conversation_migration_purge_failed' });
      // FK violations the purge never touched (the brain's historical
      // knowledge.superseded_by pointers; brain migration 88 repairs them at Memda's boot) are
      // reported per (table,parent) group to stderr and journaled -- never a boot abort.
      const preexisting = Array.isArray(verification.preexistingForeignKeys) ? verification.preexistingForeignKeys : [];
      if (preexisting.length) {
        state.databases[spec.id].preexistingForeignKeys = preexisting;
        for (const g of preexisting) process.stderr.write(`[conversation-storage-migration] preexisting fk violations db=${spec.id} ${g.table}→${g.parent} ${g.count} (not touched by the purge)\n`);
      }
      // Persist and log the purge report (even at zero rows) instead of discarding it.
      state.databases[spec.id].purgeReport = purgeReport;
      const purgeRowCounts = Object.fromEntries(Object.entries(purgeReport).filter(([, v]) => typeof v === 'number'));
      process.stderr.write(`[conversation-storage-migration] purge db=${spec.id} rows=${JSON.stringify(purgeRowCounts)}\n`);
    }
    checkpoint('compact');
    for (const spec of plannedSpecs()) {
      const compact = migration.compactDatabaseFile(spec.path, {
        kind: spec.kind,
        canaries,
        allowRetainedCtmHistoryRows: spec.allowRetainedCtmHistoryRows === true,
      });
      state.databases[spec.id].afterBytes = compact.afterBytes;
      state.databases[spec.id].reclaimedBytes = Math.max(0, state.databases[spec.id].beforeBytes - compact.afterBytes);
      state.databases[spec.id].verification = compact.verification;
    }
    checkpoint('clean_backup');
    for (const spec of plannedSpecs()) {
      const target = path.join(backupDir, `${spec.id}-${state.migrationId}.clean.db`);
      let clean;
      if (fs.existsSync(target)) {
        const verification = _withDb({ path: target }, (db) => migration.verifyDatabase(db, {
          kind: spec.kind, canaries,
          allowRetainedCtmHistoryRows: spec.allowRetainedCtmHistoryRows === true,
        }), true);
        const binaryCanaryHits = migration.scanFileForCanaries(target, canaries);
        if (!verification.ok || binaryCanaryHits.length) {
          fs.unlinkSync(target);
          clean = migration.createVerifiedCleanBackupFromFile(spec.path, target, {
            kind: spec.kind,
            canaries,
            allowRetainedCtmHistoryRows: spec.allowRetainedCtmHistoryRows === true,
          });
        } else {
          clean = { path: target, bytes: fs.statSync(target).size, verification };
        }
      } else {
        clean = migration.createVerifiedCleanBackupFromFile(spec.path, target, {
          kind: spec.kind,
          canaries,
          allowRetainedCtmHistoryRows: spec.allowRetainedCtmHistoryRows === true,
        });
      }
      state.cleanBackups[spec.id] = { path: clean.path, bytes: clean.bytes, verified: clean.verification.ok };
    }
    checkpoint('retire_rollback');
    state.cleanupPending = [];
    for (const spec of plannedSpecs()) {
      const rollback = state.databases[spec.id].rollbackBackup?.path;
      // Only retire a copy at least ROLLBACK_RETENTION_MS old (a younger one is kept).
      const rollbackAgeMs = rollback && fs.existsSync(rollback) ? Date.now() - fs.statSync(rollback).mtimeMs : -1;
      if (rollback && rollbackAgeMs >= ROLLBACK_RETENTION_MS) {
        try { _removeFile(options, rollback); }
        catch (error) {
          state.cleanupPending.push({
            type: 'rollback_backup', database: spec.id, path: rollback,
            code: String(error?.code || 'cleanup_failed'),
          });
        }
      }
      state.databases[spec.id].rollbackRetired = !rollback || !fs.existsSync(rollback);
    }
    // Nothing is unlinked on the boot that runs the migration -- the candidates are journaled
    // (path + bytes) and a later boot expires them past the floor. retiredLegacyBackups keeps its
    // meaning of "actually deleted", so it is empty here.
    state.retiredLegacyBackups = [];
    state.legacyBackups = legacyRetention.recordLegacyBackupCandidates({
      legacyBackupDirs: options.legacyBackupDirs,
      livePaths: new Set(specs.map((spec) => spec.path)),
      now: options.now,
    });
    state.state = 'complete';
    state.active = false;
    state.completedAt = new Date().toISOString();
    state.databaseGenerations = databaseGenerations(specs);
    checkpoint('complete', { state: 'complete' });
    return state;
  } catch (error) {
    state.state = 'failed';
    state.active = false;
    state.error = { code: String(error?.code || 'conversation_migration_failed'), ...(error?.shadow ? { shadow: error.shadow } : {}) }; // shadow = counts only, never row content
    _writeState(paths, state, state.phase || 'failed', { state: 'failed' });
    throw error;
  } finally {
    try { fs.unlinkSync(paths.lockPath); }
    catch (error) {
      if (error?.code !== 'ENOENT') {
        process.stderr.write(`[conversation-storage-migration] lock_cleanup_${String(error?.code || 'failed')}\n`);
      }
    }
  }
}

module.exports = {
  CONVERSATION_PROVENANCE_LADDER_VERSION,
  ctmLadderProvenanceGate,
  JOURNAL_FILE,
  LOCK_FILE,
  RERUN_CLASS, REBIND_CLASS, ROLLBACK_RETENTION_MS, // Contract test.
  markFreshAutomaticConversationMigrationComplete,
  recoverAutomaticConversationMigrationDatabases,
  readAutomaticConversationMigrationStatus,
  runAutomaticConversationMigration,
  // tools/migrate.js's --apply/--backup offline gate
  // reuses this exact probe (no second heuristic) instead of reimplementing it.
  _assertDatabasesOffline,
  _databaseSpecs, // service-entry-lib's already_complete re-stamp reuses this.
  _readJson, _atomicWriteJson, // Reused by bin/conversation-storage-reconcile.js.
};
