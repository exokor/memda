'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');
const migration = require('../../../tools/conversation-storage-v2-migration');
const {
  sanitizeInspectionViolations,
  inspectionErrorClass,
} = require('@memda/shared/conversation-storage-v2-contract');

// Moved from conversation-storage-auto-migration-lib.js (un-golf/split: keeping the
// marker-inspection callback beside its sibling inspectCompletedMarkerSpecs, both of which
// already depend on sameDatabaseGeneration/databaseGenerationEvidence below). A minimal
// local copy of the readonly-DB-open helper -- auto-migration-lib.js keeps its own copy for
// its many other (non-readonly) call sites, so this stays private to this module rather
// than being re-exported and re-imported for one caller.
function _withDb(spec, callback, readonly = false) {
  const db = new Database(spec.path, { readonly, fileMustExist: !!readonly });
  try { return callback(db); } finally { db.close(); }
}

function buildMigrationRunState({
  previous,
  previousComplete,
  plannedDatabaseIds,
  restartPreflight,
  newMigrationId,
  nowIso,
}) {
  const databases = { ...(previous?.databases || previousComplete?.databases || {}) };
  const cleanBackups = { ...(previous?.cleanBackups || previousComplete?.cleanBackups || {}) };
  // Only a fresh marker-invalid start (previous nulled) drops planned entries; a resume keeps its own.
  if (restartPreflight && !previous) {
    for (const databaseId of plannedDatabaseIds) {
      delete databases[databaseId];
      delete cleanBackups[databaseId];
    }
  }
  return {
    schemaVersion: 1,
    migrationId: previous?.migrationId || newMigrationId,
    state: 'running',
    active: true,
    startedAt: previous?.startedAt || nowIso,
    databases,
    cleanBackups,
    recoveryArtifacts: previous?.recoveryArtifacts || previousComplete?.recoveryArtifacts || [],
    cleanupPending: previous?.cleanupPending || previousComplete?.cleanupPending || [],
    irreversibleAt: previous?.irreversibleAt || null,
    restartPreflight,
    error: null,
  };
}

// The raw SQLite header change counter (bytes 24..27, big-endian) must NOT be read through a raw
// fd in this process: on POSIX closing ANY fd on a live database releases every advisory lock the
// whole process holds on that file, silently dropping the SHARED lock CTM's own open SQLite
// connections hold (and nothing re-takes it). The read therefore runs in a throwaway child whose
// close cannot touch the parent's locks; one child is launched per databaseGenerations call.
const CHANGE_COUNTER_TIMEOUT_MS = 10_000;
const CHANGE_COUNTER_CHILD = `
'use strict';
const fs = require('node:fs');
const counters = {};
for (const file of process.argv.slice(1)) {
  const header = Buffer.alloc(4);
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.readSync(fd, header, 0, header.length, 24) !== header.length) {
      throw new Error('SQLite header change counter is unavailable');
    }
  } finally {
    fs.closeSync(fd);
  }
  counters[file] = header.readUInt32BE(0);
}
process.stdout.write(JSON.stringify(counters));
`;

function readChangeCounters(paths) {
  if (paths.length === 0) return {};
  const result = spawnSync(process.execPath, ['-e', CHANGE_COUNTER_CHILD, ...paths], {
    encoding: 'utf8',
    timeout: CHANGE_COUNTER_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH || '' },
  });
  let counters = null;
  if (!result.error && result.status === 0) {
    try { counters = JSON.parse(result.stdout); } catch { counters = null; }
  }
  if (!counters || paths.some((file) => !Number.isInteger(counters[file]))) {
    throw new Error('SQLite header change counter is unavailable');
  }
  return counters;
}

function _evidenceForSpec(spec, stat, changeCounter) {
  let schemaVersion;
  // Opening through SQLite keeps the locks (same SQLite library, one lock record per inode);
  // only the raw header bytes above must avoid an in-process fd.
  const db = new Database(spec.path, { readonly: true, fileMustExist: true });
  try {
    schemaVersion = Number(db.pragma('schema_version', { simple: true }));
  } finally {
    db.close();
  }
  return {
    dev: String(stat.dev ?? ''),
    ino: String(stat.ino ?? ''),
    changeCounter,
    schemaVersion,
  };
}

function databaseGenerationEvidence(spec) {
  const stat = fs.statSync(spec.path);
  const counters = readChangeCounters([spec.path]);
  return _evidenceForSpec(spec, stat, counters[spec.path]);
}

function databaseGenerations(specs) {
  const stats = specs.map((spec) => fs.statSync(spec.path));
  const counters = readChangeCounters(specs.map((spec) => spec.path));
  return Object.fromEntries(specs.map((spec, index) => [
    spec.id,
    _evidenceForSpec(spec, stats[index], counters[spec.path]),
  ]));
}

function sameDatabaseGeneration(expected, actual) {
  return Boolean(expected && actual)
    && String(expected.dev || '') === String(actual.dev || '')
    && String(expected.ino || '') === String(actual.ino || '')
    && Number.isInteger(Number(expected.changeCounter))
    && Number(actual.changeCounter) >= Number(expected.changeCounter)
    && (expected.schemaVersion === undefined
      || Number(actual.schemaVersion) >= Number(expected.schemaVersion));
}

// Moved from conversation-storage-auto-migration-lib.js (un-golf/split); the
// `inspectSpec` callback inspectCompletedMarkerSpecs (below) invokes per database.
function inspectCompletedMarkerSpec(spec, expectedGeneration, generationEvidenceRequired) {
  const inspect = () => _withDb(spec, (db) => {
    const requiredTable = spec.id === 'ctm' ? 'conversation_text_items_v2'
      : (spec.id === 'memda' ? 'conversation_projection_v2' : '');
    const hasRequiredTable = !requiredTable || !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
    ).get(requiredTable);
    const retainedHistoryTableExists = spec.allowRetainedCtmHistoryRows && !!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_rows'",
    ).get();
    let retainedGuardExists = true;
    let retainedGuardClean = true;
    if (retainedHistoryTableExists) {
      retainedGuardExists = !!db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_retained_history_guard_v2'",
      ).get();
      retainedGuardClean = retainedGuardExists && migration.ctmRetainedHistoryGuardClean(db);
    }
    const absence = migration.inspectDatabaseAbsence(db, {
      kind: spec.kind,
      // CTM compatibility initialization may recreate retired schemas and
      // repopulate narrow cursor/metric rows. Prohibited columns and every
      // content-bearing legacy store remain fail-closed.
      allowEmptyLegacyTables: true,
      allowPostBootControlRows: true,
      allowRetainedCtmHistoryRows: spec.allowRetainedCtmHistoryRows === true,
      // The boot-critical marker inspection only needs ok/not-ok per row
      // predicate -- EXISTS...LIMIT 1, never a COUNT(*) full scan.
      countViolations: false,
    });
    return {
      hasRequiredTable,
      retainedHistoryTableExists,
      retainedGuardExists,
      retainedGuardClean,
      absence,
    };
  }, true);

  try {
    let result = inspect();
    if (result.retainedHistoryTableExists && !result.retainedGuardExists) {
      _withDb(spec, (db) => migration.ensureCtmRetainedHistoryGuard(db));
      result = inspect();
    }
    const reasonCodes = [];
    if (!result.hasRequiredTable) reasonCodes.push('required_table_missing');
    if (result.retainedHistoryTableExists && !result.retainedGuardExists) {
      reasonCodes.push('retained_history_guard_missing');
    } else if (result.retainedHistoryTableExists && !result.retainedGuardClean) {
      reasonCodes.push('retained_history_guard_dirty');
    }
    if (result.absence.prohibitedColumns.length) reasonCodes.push('prohibited_columns');
    if (result.absence.prohibitedTables.length) reasonCodes.push('prohibited_tables');
    if (result.absence.prohibitedRows.length) reasonCodes.push('prohibited_rows');
    if (result.absence.unknownTableRows.length) reasonCodes.push('unknown_conversation_table_rows');
    if (result.absence.prohibitedSchema.length) reasonCodes.push('prohibited_schema');
    const violations = sanitizeInspectionViolations([
      ...result.absence.violations,
      ...(!result.hasRequiredTable ? [{
        code: 'required_table_missing',
        objectId: spec.id === 'ctm' ? 'conversation_text_items_v2' : 'conversation_projection_v2',
        count: 1,
      }] : []),
    ]);
    const generationChanged = generationEvidenceRequired
      && !sameDatabaseGeneration(expectedGeneration, databaseGenerationEvidence(spec));
    if (generationChanged) reasonCodes.push('database_generation_changed');
    return {
      clean: reasonCodes.length === 0,
      reasonCodes,
      violations,
      ...(generationChanged ? { generationChanged: true } : {}),
    };
  } catch (error) {
    // REPORT: an inspection that throws still plans a rerun (RERUN_CLASS, unchanged), but the
    // boot log now names the error class instead of an empty violation list.
    return {
      clean: false,
      reasonCodes: ['inspection_failed'],
      violations: [{ code: 'inspection_failed', objectId: inspectionErrorClass(error), count: 1 }],
    };
  }
}

function inspectCompletedMarkerSpecs(specs, expectedGenerations, inspectSpec) {
  const databases = {};
  const requireExisting = !expectedGenerations || Object.keys(expectedGenerations).length === 0;
  for (const spec of specs) {
    databases[spec.id] = inspectSpec(
      spec,
      expectedGenerations?.[spec.id],
      requireExisting || Object.hasOwn(expectedGenerations, spec.id),
    );
  }
  return {
    clean: specs.length > 0 && Object.values(databases).every((database) => database.clean),
    databases,
  };
}

function bindObservedDatabaseGenerations(previous, specs) {
  const observed = databaseGenerations(specs);
  const changed = JSON.stringify(previous.databaseGenerations || {}) !== JSON.stringify(observed);
  previous.databaseGenerations = observed;
  return changed;
}

// Re-binds an already_complete journal's generations to the databases as
// startServer()'s schema init just left them, not the value preflight captured seconds ago.
function rebindCompletedGenerations({ journalPath, specs }) {
  let previous;
  try { previous = JSON.parse(fs.readFileSync(journalPath, 'utf8')); } catch { return null; }
  if (previous.state !== 'complete' || !specs.length) return previous;
  if (!bindObservedDatabaseGenerations(previous, specs)) return previous;
  previous.updatedAt = new Date().toISOString();
  const temporary = `${journalPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(previous, null, 2)}\n`);
  fs.renameSync(temporary, journalPath);
  return previous;
}

module.exports = {
  buildMigrationRunState,
  databaseGenerationEvidence,
  databaseGenerations,
  sameDatabaseGeneration,
  inspectCompletedMarkerSpec,
  inspectCompletedMarkerSpecs,
  bindObservedDatabaseGenerations,
  rebindCompletedGenerations,
};
