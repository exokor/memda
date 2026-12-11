'use strict';

const fs = require('node:fs');
const transcriptSource = require('./transcript-source');
const path = require('node:path');

const { loadSqliteDriver } = require('./sqlite-driver');
const { CORE_DB_FILENAME } = require('./domain-db-paths');
const { ensureConversationStoreV2 } = require('./conversation-store-v2');
const { prepareHistoryLifetimeForOfflineWrite } = require('./migrations/v44-conversation-history-lifetime');
const {
  ensureMemdaHistoryCutoverV2,
  verifyActiveMemdaHistoryV2,
} = require('./memda-history-cutover-v2');
const {
  fingerprintMemdaHistorySourceV2,
  migrateMemdaHistorySessionV2,
} = require('./memda-history-migrator-v2');
const { acquireMemdaHistoryMigrationLock } = require('./memda-history-migration-lock');
const { repointSource } = require('./memda-history-cutover-repair');
const { MEMDA_SESSION_CACHE_PARSER_VERSION } = require('./memda-session-cache');
const {
  MIGRATION_DISPOSITIONS,
  migrationResultContractErrorCode,
  resolveMigrationDisposition,
} = require('./memda-history-migration-result');

const EXIT_CODES = Object.freeze({
  complete: 0,
  workRemaining: 2,
  sourceChanged: 3,
  verificationFailed: 4,
  liveWriter: 5,
});

function _tableExists(db, table) {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(table);
}

async function _openAgentDb(Database, baseDb, dbPath) {
  let coreFlipped = false;
  if (_tableExists(baseDb, 'settings')) {
    const row = baseDb.prepare('SELECT value FROM settings WHERE key=?')
      .get('domain_routing_flip:core');
    coreFlipped = !!row && JSON.parse(row.value) === 'flipped';
  }
  const corePath = path.join(path.dirname(dbPath), CORE_DB_FILENAME);
  if (coreFlipped) {
    try {
      await fs.promises.access(corePath, fs.constants.R_OK);
      const coreDb = new Database(corePath, { readonly: true, fileMustExist: true });
      if (_tableExists(coreDb, 'agent_sessions')) return { db: coreDb, owned: true };
      coreDb.close();
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  if (coreFlipped) {
    const error = new Error('authoritative core agent store is unavailable');
    error.code = 'core_store_unavailable';
    throw error;
  }
  if (_tableExists(baseDb, 'agent_sessions')) return { db: baseDb, owned: false };
  return { db: null, owned: false };
}

async function _jobs(agentDb, sessionId = '') {
  if (!agentDb) return [];
  const columns = new Set(agentDb.prepare('PRAGMA table_info(agent_sessions)').all().map((row) => row.name));
  const providerPredicate = columns.has('model_provider')
    ? `(provider='memda' OR model_provider='memda')` : `provider='memda'`;
  const modified = columns.has('modified_at') ? 'modified_at' : '0 AS modified_at';
  const project = columns.has('project_path') ? 'project_path' : "'' AS project_path";
  const ctm = columns.has('ctm_session_id') ? 'ctm_session_id' : 'agent_session_id AS ctm_session_id';
  const params = [];
  let filter = '';
  if (sessionId) {
    filter = ` AND ${columns.has('ctm_session_id') ? 'ctm_session_id' : 'agent_session_id'}=?`;
    params.push(sessionId);
  }
  const rows = agentDb.prepare(`SELECT ${ctm},agent_session_id,jsonl_path,${project},${modified}
    FROM agent_sessions WHERE ${providerPredicate} AND COALESCE(jsonl_path,'')!=''${filter}
    ORDER BY modified_at DESC,agent_session_id DESC`).all(...params);
  const found = new Map();
  for (const row of rows) {
    const id = String(row.ctm_session_id || row.agent_session_id || '').trim();
    if (!id || found.has(id)) continue;
    const observedView = await transcriptSource.statTranscript(row.jsonl_path);
    const observedBytes = observedView.exists ? observedView.size : 0;
    found.set(id, {
      sessionId: id,
      sourceId: `memda:${id}`,
      filePath: String(row.jsonl_path || ''),
      projectPath: String(row.project_path || ''),
      observedBytes,
    });
  }
  return [...found.values()];
}

function _cutover(db, sessionId) {
  if (!_tableExists(db, 'conversation_session_cutover_v2')) return null;
  const row = db.prepare(`SELECT state,import_generation,import_source_size,import_byte_offset,
    verified_source_size,verified_visible_count,last_error_code
    FROM conversation_session_cutover_v2 WHERE session_id=?`).get(sessionId);
  if (!row) return null;
  return {
    state: row.state,
    generation: Number(row.import_generation || 0),
    importSourceBytes: Number(row.import_source_size || 0),
    importByteOffset: Number(row.import_byte_offset || 0),
    verifiedSourceBytes: Number(row.verified_source_size || 0),
    visibleCount: Number(row.verified_visible_count || 0),
    errorCode: String(row.last_error_code || ''),
  };
}

function _summary(job, cutover, extra = {}) {
  return {
    sessionId: job.sessionId,
    sourceId: job.sourceId,
    observedBytes: job.observedBytes,
    state: cutover?.state || 'legacy',
    generation: cutover?.generation || 0,
    importByteOffset: cutover?.importByteOffset || 0,
    verifiedSourceBytes: cutover?.verifiedSourceBytes || 0,
    visibleCount: cutover?.visibleCount || 0,
    errorCode: cutover?.errorCode || '',
    ...extra,
  };
}

async function runMemdaHistoryMigrationCommand(options = {}) {
  const rawPath = String(options.dbPath || '').trim();
  if (!rawPath) throw new TypeError('dbPath is required');
  const dbPath = path.resolve(rawPath);
  const mode = String(options.mode || 'status');
  if (!['dry-run', 'status', 'verify', 'resume', 'repoint'].includes(mode)) {
    throw new TypeError(`unsupported mode: ${mode}`);
  }
  // 'repoint' shares resume's exact open path (lock +
  // WAL/busy_timeout/foreign_keys + ensure*) when applying -- this is what protects the real
  // repair from racing the live importer -- but is read-only like every other mode on a dry-run.
  const apply = options.apply === true;
  const readonly = mode === 'repoint' ? !apply : mode !== 'resume';
  const Database = options.Database || loadSqliteDriver({ source: 'memda-history-migration-command' });
  let lock = null;
  let db = null;
  let agent = null;
  try {
    if (!readonly) {
      try {
        lock = await acquireMemdaHistoryMigrationLock(dbPath, { owner: `manual:${process.pid}` });
      } catch (error) {
        if (error?.code === 'migration_process_active') {
          return { ok: false, exitCode: EXIT_CODES.liveWriter, errorCode: error.code, sessions: [] };
        }
        throw error;
      }
    }
    db = new Database(dbPath, { readonly, fileMustExist: true });
    if (!readonly) {
      db.pragma('journal_mode = WAL');
      db.pragma('busy_timeout = 5000');
      db.pragma('foreign_keys = ON');
      ensureConversationStoreV2(db);
      ensureMemdaHistoryCutoverV2(db);
      prepareHistoryLifetimeForOfflineWrite(db);
    }
    agent = await _openAgentDb(Database, db, dbPath);
    if (mode === 'repoint') {
      // repointSource iterates the cutover table itself (not the
      // agent_sessions-derived `jobs` list below), so there is nothing else to compute here.
      // exitCode contract: EXIT_CODES.complete (0) when nothing was refused, EXIT_CODES.workRemaining
      // (2) when `refused.length > 0` -- a refused row needs a human decision (shrinking-switch
      // guard fired), not a crash; there is no dedicated "refused" code in EXIT_CODES today.
      const result = await repointSource({
        db,
        agentDb: agent.db,
        sessionId: String(options.sessionId || '').trim() || null,
        dryRun: !apply,
        log: typeof options.log === 'function' ? options.log : () => {},
      });
      const exitCode = result.refused.length > 0 ? EXIT_CODES.workRemaining : EXIT_CODES.complete;
      return {
        ok: exitCode === EXIT_CODES.complete, exitCode, planned: result.planned, refused: result.refused, applied: result.applied,
      };
    }
    const jobs = await _jobs(agent.db, String(options.sessionId || '').trim());
    if (options.sessionId && jobs.length === 0) {
      return { ok: false, exitCode: EXIT_CODES.verificationFailed, errorCode: 'session_not_found', sessions: [] };
    }
    if (mode === 'dry-run' || mode === 'status') {
      const sessions = jobs.map((job) => _summary(job, _cutover(db, job.sessionId)));
      const remaining = sessions.some((session) => session.state !== 'active'
        || session.verifiedSourceBytes !== session.observedBytes);
      return { ok: !remaining, exitCode: remaining ? EXIT_CODES.workRemaining : EXIT_CODES.complete, sessions };
    }
    if (mode === 'verify') {
      const sessions = [];
      let failed = false;
      for (const job of jobs) {
        try {
          const source = await fingerprintMemdaHistorySourceV2(job.filePath);
          const verification = verifyActiveMemdaHistoryV2(db, {
            sessionId: job.sessionId,
            sourceFingerprint: source.fingerprint,
            sourceSize: source.size,
            parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION,
          });
          failed ||= verification.verified !== true;
          sessions.push(_summary(job, _cutover(db, job.sessionId), verification));
        } catch (error) {
          failed = true;
          sessions.push(_summary(job, _cutover(db, job.sessionId), {
            verified: false,
            errorCode: String(error?.code || 'verification_failed').slice(0, 128),
          }));
        }
      }
      return { ok: !failed, exitCode: failed ? EXIT_CODES.verificationFailed : EXIT_CODES.complete, sessions };
    }

    const sessions = [];
    const maxSteps = Math.max(1, Math.min(100_000, Number(options.maxSteps) || 10_000));
    const maxBytes = Math.max(256 * 1024, Math.min(2 * 1024 * 1024,
      Number(options.maxBytes) || 2 * 1024 * 1024));
    let steps = 0;
    let sourceChanged = false;
    for (const job of jobs) {
      let result = null;
      while (steps < maxSteps) {
        result = await migrateMemdaHistorySessionV2({
          db,
          sessionId: job.sessionId,
          sourceId: job.sourceId,
          filePath: job.filePath,
          parserVersion: MEMDA_SESSION_CACHE_PARSER_VERSION,
          owner: `manual:${process.pid}`,
          maxBytes,
          nowMs: Date.now(),
        });
        steps += 1;
        if (result.action === 'source_changed' || result.action === 'source_grew') {
          sourceChanged = true;
          break;
        }
        if (resolveMigrationDisposition(result) !== MIGRATION_DISPOSITIONS.continueNow) break;
      }
      const sourceView = await transcriptSource.statTranscript(job.filePath);
      const sourceBytes = sourceView.exists ? sourceView.size : 0;
      job.observedBytes = sourceBytes;
      const disposition = resolveMigrationDisposition(result);
      const deferred = [
        MIGRATION_DISPOSITIONS.retryAt,
        MIGRATION_DISPOSITIONS.waitForSourceChange,
      ].includes(disposition);
      const cutover = _cutover(db, job.sessionId);
      sessions.push(_summary(job, cutover, {
        action: result?.action || '',
        disposition,
        deferred,
        errorCode: result?.errorCode || migrationResultContractErrorCode(result)
          || cutover?.errorCode || '',
        retryAtMs: disposition === MIGRATION_DISPOSITIONS.retryAt
          && Number.isSafeInteger(result?.retryAtMs) ? result.retryAtMs : null,
        hasMore: result?.hasMore === true,
      }));
      if (deferred || steps >= maxSteps) break;
    }
    // A session whose final step landed on `complete` or
    // `wait_for_source_change` is CAUGHT UP — the source didn't change and there is nothing more
    // for this session to do right now — so its raw `hasMore` flag (which the producer may still
    // report as true, e.g. the livelock-breaker's wait_for_source_change shape) must not force
    // workRemaining. A session still short of `active`/byte-parity, or genuinely deferred
    // (retry_at, failed_permanent), keeps counting as remaining.
    const CAUGHT_UP_DISPOSITIONS = new Set([
      MIGRATION_DISPOSITIONS.complete,
      MIGRATION_DISPOSITIONS.waitForSourceChange,
    ]);
    const remaining = sessions.length < jobs.length || sessions.some((session) => {
      if (session.state !== 'active' || session.verifiedSourceBytes !== session.observedBytes) {
        return true;
      }
      if (CAUGHT_UP_DISPOSITIONS.has(session.disposition)) return false;
      return session.hasMore;
    });
    const exitCode = sourceChanged ? EXIT_CODES.sourceChanged
      : (remaining ? EXIT_CODES.workRemaining : EXIT_CODES.complete);
    return { ok: exitCode === 0, exitCode, steps, sessions };
  } finally {
    if (agent?.owned) agent.db.close();
    db?.close();
    await lock?.release();
  }
}

module.exports = {
  EXIT_CODES,
  runMemdaHistoryMigrationCommand,
  // Exported so
  // bin/memda-history-cutover-repair.js can open the SAME agent_sessions handle (core.db when
  // domain-split has flipped it, else the task-manager.db handle it was given) instead of
  // re-implementing the flip-check/open logic.
  openAgentDb: _openAgentDb,
};
