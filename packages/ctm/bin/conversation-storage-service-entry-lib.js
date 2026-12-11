'use strict';

const os = require('node:os');
const path = require('node:path');
const {
  JOURNAL_FILE,
  markFreshAutomaticConversationMigrationComplete,
  runAutomaticConversationMigration,
  _databaseSpecs,
} = require('./conversation-storage-auto-migration-lib');
const {
  buildConversationMigrationStatus,
} = require('../lib/conversation-storage-migration-status');
const { rebindCompletedGenerations } = require('./conversation-storage-generation-evidence');
const { resolveInstanceTag } = require('../lib/instance-tag');
const { createPhaseProfile } = require('../lib/phase-profile');
const {
  sanitizeInspectionViolations,
  VERIFIED_BOOT_AUTHORITY_ENV,
  VERIFIED_BOOT_AUTHORITY_VALUE,
} = require('@memda/shared/conversation-storage-v2-contract');

const RESTART_PREFLIGHT_DATABASE_IDS = Object.freeze(['ctm', 'ctm_core', 'ctm_telemetry', 'memda']);
const RESTART_PREFLIGHT_REASON_CODES = new Set([
  'required_table_missing',
  'retained_history_guard_missing',
  'retained_history_guard_dirty',
  'prohibited_columns',
  'prohibited_tables',
  'prohibited_rows',
  'prohibited_schema',
  'inspection_failed',
  'database_generation_changed',
  'canonical_projection_mismatch',
  'canonical_projection_inspection_failed',
]);

function _coercedNonNegativeInteger(value) {
  return Math.max(0, Number(value) || 0);
}

function _publishVerifiedBootAuthority(result, env) {
  if (result?.state === 'complete' && result?.phase === 'complete') {
    env[VERIFIED_BOOT_AUTHORITY_ENV] = VERIFIED_BOOT_AUTHORITY_VALUE;
    return;
  }
  delete env[VERIFIED_BOOT_AUTHORITY_ENV];
}

function _restartPreflightForServiceLog(source) {
  if (!source || source.reason !== 'completed_marker_invalid') return null;
  const plannedDatabaseIds = [...new Set(Array.isArray(source.plannedDatabaseIds)
    ? source.plannedDatabaseIds.filter((id) => RESTART_PREFLIGHT_DATABASE_IDS.includes(id))
    : [])];
  const databases = {};
  for (const id of RESTART_PREFLIGHT_DATABASE_IDS) {
    const database = source.databases?.[id];
    if (!database || typeof database.clean !== 'boolean') continue;
    databases[id] = {
      clean: database.clean,
      reasonCodes: [...new Set(Array.isArray(database.reasonCodes)
        ? database.reasonCodes.filter((code) => RESTART_PREFLIGHT_REASON_CODES.has(code))
        : [])],
      violations: sanitizeInspectionViolations(database.violations),
    };
    if (database.projectionMismatch && typeof database.projectionMismatch === 'object') {
      databases[id].projectionMismatch = {
        missing: _coercedNonNegativeInteger(database.projectionMismatch.missing),
        changed: _coercedNonNegativeInteger(database.projectionMismatch.changed),
        staleCtmOrigin: _coercedNonNegativeInteger(database.projectionMismatch.staleCtmOrigin),
      };
    }
  }
  return {
    schemaVersion: 1,
    reason: 'completed_marker_invalid',
    plannedDatabaseIds,
    databases,
  };
}

function buildConversationStorageServiceLog(result = {}) {
  const status = buildConversationMigrationStatus(result);
  const databases = {};
  for (const [kind, source] of Object.entries(status.databases || {})) {
    databases[kind] = {
      beforeBytes: source.beforeBytes,
      afterBytes: source.afterBytes,
      reclaimedBytes: source.reclaimedBytes,
      accepted: source.accepted,
      rejected: source.rejected,
      ambiguous: source.ambiguous,
      verified: source.verified,
    };
  }
  const summary = {
    state: status.state,
    phase: status.phase,
    active: status.active,
    skipped: status.skipped,
    migrationId: result.migrationId ? String(result.migrationId) : null,
    databases,
    recoveryArtifactCount: status.recoveryArtifactCount,
    cleanupPendingCount: status.cleanupPendingCount,
  };
  // restartPreflight describes a migration that was PLANNED by the
  // boot that ran it. An already_complete / generation_rebound boot (result.skipped set)
  // only re-reads the journal, so re-emitting the recorded object would print a stale
  // re-run plan for a boot that ran no migration -- exactly what misled an earlier census.
  const restartPreflight = result.skipped == null
    ? _restartPreflightForServiceLog(result.restartPreflight)
    : null;
  if (restartPreflight) summary.restartPreflight = restartPreflight;
  return summary;
}

function resolveAutomaticConversationMigrationOptions(env = process.env, homedir = os.homedir()) {
  const defaultDataDir = path.join(homedir, '.memda', 'data');
  const ctmDataDir = path.resolve(env.CTM_DATA_DIR || defaultDataDir);
  const memdaDataDir = path.resolve(env.MEMDA_DATA_DIR || defaultDataDir);
  const controlDir = path.resolve(env.CTM_CONVERSATION_MIGRATION_CONTROL_DIR
    || path.join(ctmDataDir, '.conversation-storage-v2'));
  const backupDir = path.resolve(env.CTM_CONVERSATION_MIGRATION_BACKUP_DIR
    || path.join(ctmDataDir, 'backups', 'conversation-storage-v2'));
  const isolatedDev = env.CTM_DEV_INSTANCE === '1';
  return {
    ctmDbPath: path.join(ctmDataDir, 'task-manager.db'),
    memdaDbPath: path.join(memdaDataDir, 'memda-brain.db'),
    controlDir,
    backupDir,
    legacyBackupDirs: {
      ctm: path.resolve(isolatedDev ? path.join(ctmDataDir, 'backups')
        : (env.CTM_BACKUP_DIR || path.join(ctmDataDir, 'backups'))),
      memda: path.resolve(isolatedDev ? path.join(memdaDataDir, 'backups')
        : (env.MEMDA_BACKUP_DIR || path.join(memdaDataDir, 'backups'))),
    },
    batchLimit: Number(env.CTM_CONVERSATION_MIGRATION_BATCH_ROWS) || undefined,
    batchByteLimit: Number(env.CTM_CONVERSATION_MIGRATION_BATCH_BYTES) || undefined,
    // The kill authority the boot migration uses to prove and
    // stop THIS instance's Memda before it touches memda-brain.db. Same tag derivation the
    // supervisor uses (server.js:5897), so a dev/test instance can never signal the primary's
    // daemon. Kept out of buildConversationStorageServiceLog, which never serializes options.
    memdaOwner: {
      configDir: ctmDataDir,
      instanceTag: resolveInstanceTag({ env, configDir: ctmDataDir, port: parseInt(env.CTM_PORT || '3456', 10) }),
    },
  };
}

function migrationSkipResult(env) {
  if ((env.CTM_DB_BACKEND && env.CTM_DB_BACKEND !== 'sqlite')
    || (env.MEMDA_DB_BACKEND && env.MEMDA_DB_BACKEND !== 'sqlite')) {
    return { state: 'skipped', active: false, skipped: 'non_sqlite_backend' };
  }
  return null;
}

function runConversationStorageServiceEntry({
  env = process.env,
  homedir = os.homedir(),
  migrationOptions = {},
  startServer,
} = {}) {
  if (typeof startServer !== 'function') throw new TypeError('startServer must be a function');
  // Timed and printed on every path below (skipped/fresh-install/already_complete included)
  // so a boot that reruns the migration always says what it spent the time on, instead of
  // leaving the gap between the restart ledger line and server.js's first log line
  // unattributed the way `memda clean:false reasonCodes:[]` was.
  const profile = createPhaseProfile('conversation-storage-migration');
  const options = {
    ...resolveAutomaticConversationMigrationOptions(env, homedir),
    ...migrationOptions,
    profile,
  };
  const skipped = migrationSkipResult(env);
  let result = skipped || runAutomaticConversationMigration(options);
  if (result.skipped === 'no_databases') {
    result = markFreshAutomaticConversationMigrationComplete(options);
    _publishVerifiedBootAuthority(result, env);
    process.stdout.write(`${profile.summary()}\n`);
    startServer();
    // Schema initialization is synchronous even though listeners/supervisors continue
    // asynchronously. Re-stamp the fresh marker now so its generation evidence binds
    // the database that did not exist during preflight.
    return markFreshAutomaticConversationMigrationComplete(options);
  }
  // This in-process handoff is inherited by the DB-owner worker. It is set
  // only after the fail-closed preflight has completed, so ordinary schema
  // initialization cannot resurrect stores the verified migration retired.
  _publishVerifiedBootAuthority(result, env);
  process.stdout.write(`${profile.summary()}\n`);
  startServer();
  if (result.skipped === 'already_complete' || result.skipped === 'generation_rebound') {
    // Schema initialization is synchronous, same as the fresh-install path above. Re-stamp
    // the completed marker now so its generation evidence binds the databases as ordinary
    // schema init leaves them, not the value captured seconds earlier during preflight.
    // Total: a failure to re-stamp must never take down a boot that already succeeded.
    try {
      rebindCompletedGenerations({
        journalPath: path.join(options.controlDir, JOURNAL_FILE),
        specs: _databaseSpecs(options),
      });
    } catch (error) {
      console.error(`[conversation-storage-migration] rebind_generations_failed ${String(error?.code || error?.message || error)}`);
    }
  }
  return result;
}

module.exports = {
  buildConversationStorageServiceLog,
  migrationSkipResult,
  resolveAutomaticConversationMigrationOptions,
  runConversationStorageServiceEntry,
};
