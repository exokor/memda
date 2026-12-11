'use strict';

const transcriptSource = require('./transcript-source');

const {
  createMemdaHistoryMigrationSupervisor,
} = require('./memda-history-migration-supervisor');
const {
  acquireMemdaHistoryMigrationLock,
} = require('./memda-history-migration-lock');
const {
  normalizeSourceObservationErrorCode,
} = require('./memda-history-migration-result');

const DEFAULT_MIGRATION_CHUNK_BYTES = 2 * 1024 * 1024;
const DEFAULT_OBSERVATION_CONCURRENCY = 8;

function listMemdaHistoryMigrationJobs(agentDb, options = {}) {
  if (!agentDb || typeof agentDb.prepare !== 'function') {
    throw new TypeError('agentDb must be a database handle');
  }
  const isAttached = typeof options.isAttached === 'function' ? options.isAttached : () => false;
  const rows = agentDb.prepare(`
    SELECT ctm_session_id, agent_session_id, jsonl_path, project_path, modified_at
      FROM agent_sessions
     WHERE (provider = 'memda' OR model_provider = 'memda')
       AND COALESCE(ctm_session_id, '') != ''
       AND COALESCE(jsonl_path, '') != ''
     ORDER BY modified_at DESC, agent_session_id DESC
  `).all().sort((left, right) =>
    Number(right.modified_at || 0) - Number(left.modified_at || 0)
    || String(right.agent_session_id || '').localeCompare(String(left.agent_session_id || '')));
  const newestBySession = new Map();
  for (const row of rows) {
    const sessionId = String(row.ctm_session_id || '').trim();
    if (!sessionId || newestBySession.has(sessionId)) continue;
    const filePath = String(row.jsonl_path || '');
    newestBySession.set(sessionId, {
      sessionId,
      sourceId: `memda:${sessionId}`,
      agentSessionId: String(row.agent_session_id || ''),
      filePath,
      projectPath: String(row.project_path || ''),
      modifiedAt: Number(row.modified_at || 0),
      observedSize: 0,
      observedMtimeMs: 0,
      observationErrorCode: '',
      priority: isAttached(sessionId) ? 0 : 20,
    });
  }
  return [...newestBySession.values()].sort((left, right) =>
    left.priority - right.priority || right.modifiedAt - left.modifiedAt || left.sessionId.localeCompare(right.sessionId));
}

async function enrichMemdaHistoryMigrationObservations(jobs, options = {}) {
  const statFile = typeof options.statFile === 'function' ? options.statFile : transcriptSource.statTranscriptOrThrow;
  const concurrency = Math.max(1, Math.min(32, Math.floor(
    Number(options.concurrency) || DEFAULT_OBSERVATION_CONCURRENCY,
  )));
  const enriched = (Array.isArray(jobs) ? jobs : []).map((job) => ({
    ...job,
    observedSize: 0,
    observedMtimeMs: 0,
    observedInode: 0,
    observedCtimeMs: 0,
    observationErrorCode: '',
  }));
  let cursor = 0;
  async function worker() {
    while (cursor < enriched.length) {
      const index = cursor;
      cursor += 1;
      const job = enriched[index];
      try {
        const stat = await statFile(job.filePath);
        job.observationErrorCode = normalizeSourceObservationErrorCode(null, stat);
        if (!job.observationErrorCode) {
          job.observedSize = Math.max(0, Number(stat?.size || 0));
          job.observedMtimeMs = Math.max(0, Number(stat?.mtimeMs || 0));
          job.observedInode = Math.max(0, Number(stat?.ino || 0));
          job.observedCtimeMs = Math.max(0, Number(stat?.ctimeMs || 0));
        }
      } catch (error) {
        job.observationErrorCode = normalizeSourceObservationErrorCode(error);
      }
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(concurrency, enriched.length) },
    () => worker(),
  ));
  return enriched;
}

function createMemdaHistoryMigrationRuntime(options = {}) {
  const dbModule = options.dbModule;
  const importSessionFile = options.importSessionFile;
  if (!dbModule || typeof dbModule.dbFor !== 'function') {
    throw new TypeError('dbModule.dbFor is required');
  }
  if (typeof importSessionFile !== 'function') {
    throw new TypeError('importSessionFile is required');
  }
  const projectEntry = String(options.projectEntry || '').trim();
  if (!projectEntry) throw new TypeError('projectEntry is required');
  const isAttached = typeof options.isAttached === 'function' ? options.isAttached : () => false;
  const listAttachedSessionIds = typeof options.listAttachedSessionIds === 'function'
    ? options.listAttachedSessionIds : () => [];
  const runDbOwnerOp = typeof options.runDbOwnerOp === 'function' ? options.runDbOwnerOp : null;
  const statFile = typeof options.statFile === 'function' ? options.statFile : transcriptSource.statTranscriptOrThrow;
  const observationConcurrency = Math.max(1, Math.min(32, Math.floor(
    Number(options.observationConcurrency) || DEFAULT_OBSERVATION_CONCURRENCY,
  )));
  const transcriptMaxBytes = Math.max(
    256 * 1024,
    Number(options.transcriptMaxBytes) || DEFAULT_MIGRATION_CHUNK_BYTES,
  );
  const supervisor = createMemdaHistoryMigrationSupervisor({
    listJobs: async () => {
      let jobs;
      if (runDbOwnerOp) {
        const attachedSessionIds = [...new Set(
          (listAttachedSessionIds() || []).map(String).filter(Boolean).slice(0, 1_000),
        )].sort();
        jobs = await runDbOwnerOp('listMemdaHistoryMigrationJobs', { attachedSessionIds });
      } else {
        jobs = listMemdaHistoryMigrationJobs(dbModule.dbFor('agent_sessions'), { isAttached });
      }
      return enrichMemdaHistoryMigrationObservations(jobs, {
        statFile,
        concurrency: observationConcurrency,
      });
    },
    runSession: async (job) => {
      if (runDbOwnerOp) {
        return runDbOwnerOp('runMemdaHistoryMigrationStep', {
          sessionId: job.sessionId,
          filePath: job.filePath,
          projectPath: job.projectPath || '',
          projectEntry,
          transcriptMaxBytes,
        });
      }
      return importSessionFile(
        job.filePath,
        job.projectPath || '',
        projectEntry,
        { returnDetails: true, transcriptMaxBytes, memdaSessionId: job.sessionId },
      );
    },
    isPaused: options.isPaused,
    now: options.now,
    setTimeout: options.setTimeout,
    clearTimeout: options.clearTimeout,
    random: options.random,
    baseDelayMs: options.baseDelayMs,
    maxDelayMs: options.maxDelayMs,
    inventoryIntervalMs: options.inventoryIntervalMs,
    autoSchedule: options.autoSchedule,
    completedObservationExpiryMs: options.completedObservationExpiryMs,
    completedObservationLimit: options.completedObservationLimit,
    completedObservationByteLimit: options.completedObservationByteLimit,
  });
  const acquireLock = options.acquireLock || acquireMemdaHistoryMigrationLock;
  let processLock = null;
  let closed = false;
  return {
    ...supervisor,
    async start() {
      if (closed) return { started: false, closed: true };
      if (!processLock && typeof dbModule.getDbPath === 'function') {
        processLock = await acquireLock(dbModule.getDbPath(), { owner: `ctm-server:${process.pid}` });
      }
      try {
        return await supervisor.start();
      } catch (error) {
        await processLock?.release();
        processLock = null;
        throw error;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      supervisor.close();
      void processLock?.release();
      processLock = null;
    },
  };
}

module.exports = {
  DEFAULT_MIGRATION_CHUNK_BYTES,
  DEFAULT_OBSERVATION_CONCURRENCY,
  createMemdaHistoryMigrationRuntime,
  enrichMemdaHistoryMigrationObservations,
  listMemdaHistoryMigrationJobs,
};
