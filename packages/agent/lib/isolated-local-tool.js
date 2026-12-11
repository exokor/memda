'use strict';

const { getRuntimeWorkerPool } = require('./runtime-worker-pool');

function unavailable(message = 'Local tool process is unavailable') {
  const error = new Error(message);
  error.code = 'MEMDA_LOCAL_TOOL_PROCESS_UNAVAILABLE';
  error.retryAfterMs = 500;
  return error;
}

function serializableObject(value) {
  if (!value || typeof value !== 'object') return null;
  try { return JSON.parse(JSON.stringify(value)); }
  catch { return null; }
}

function boundedText(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    && !value.includes('\0') && !value.includes('\uFFFD');
}

function projectGoalProofContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  let keys;
  try { keys = Reflect.ownKeys(value); } catch { return null; }
  const expected = ['attemptNo', 'contractVersion', 'goalId', 'objectiveHash', 'providerRunId'];
  if (keys.length !== expected.length || keys.some((key) => typeof key !== 'string')
    || keys.slice().sort().join(',') !== expected.join(',')) return null;
  let prototype;
  try { prototype = Object.getPrototypeOf(value); } catch { return null; }
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (!boundedText(value.goalId, 160) || !Number.isSafeInteger(value.contractVersion) || value.contractVersion < 1
    || typeof value.objectiveHash !== 'string' || !/^[a-f0-9]{64}$/i.test(value.objectiveHash)
    || !Number.isSafeInteger(value.attemptNo) || value.attemptNo < 1
    || !boundedText(value.providerRunId, 200)) return null;
  return {
    goalId: value.goalId,
    contractVersion: value.contractVersion,
    objectiveHash: value.objectiveHash.toLowerCase(),
    attemptNo: value.attemptNo,
    providerRunId: value.providerRunId,
  };
}

function projectContext(context = {}) {
  const projected = {};
  for (const key of ['cwd', 'projectRoot', 'outputRoot', 'instructionSessionId']) {
    if (typeof context[key] === 'string' && context[key]) projected[key] = context[key];
  }
  const toolCallId = boundedText(context.toolCallId, 160) ? context.toolCallId : '';
  if (toolCallId) projected.toolCallId = toolCallId;
  const goalProofContext = toolCallId ? projectGoalProofContext(context.goalProofContext) : null;
  if (goalProofContext) projected.goalProofContext = goalProofContext;
  if (context.confineWrites === true) projected.confineWrites = true;
  // Execution grants are signed, process-portable values. Keep the JSON clone:
  // execution-grant-portability.test.js verifies this exact worker boundary.
  const executionGrant = serializableObject(context.executionGrant);
  if (executionGrant) projected.executionGrant = executionGrant;
  return projected;
}

function requestTimeoutMs(input = {}) {
  const requested = Number(input.timeout_ms ?? input.timeoutMs);
  if (!Number.isFinite(requested) || requested <= 0) return 180_000;
  return Math.min(30 * 60_000, Math.max(1_000, Math.trunc(requested) + 5_000));
}

function embeddedExecutionAllowed(env = process.env) {
  return env.MEMDA_PROCESS_ROLE !== 'memda-daemon'
    && env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM === '1';
}

async function executeIsolatedLocalTool(name, input = {}, context = {}, dependencies = {}) {
  const env = dependencies.env || process.env;
  if (embeddedExecutionAllowed(env) && dependencies.forceIsolated !== true) {
    const direct = dependencies.directExecute || require('../tools/local-tools').executeLocalTool;
    return direct(name, input, context);
  }

  const manager = dependencies.manager || getRuntimeWorkerPool({ env });
  if (!manager || typeof manager.getToolProcessPool !== 'function') throw unavailable();
  const pool = manager.getToolProcessPool();
  if (!pool || typeof pool.request !== 'function') throw unavailable();
  try {
    return await pool.request('localTool.execute', {
      name: String(name || ''),
      input: input || {},
      context: projectContext(context),
    }, {
      timeoutMs: requestTimeoutMs(input),
      signal: context.signal,
      onProgress: context.onProgress,
    });
  } catch (error) {
    if (error?.code) throw error;
    throw unavailable(error?.message || undefined);
  }
}

async function refreshIsolatedFileTracker(filePaths, sessionId, dependencies = {}) {
  const env = dependencies.env || process.env;
  if (embeddedExecutionAllowed(env) && dependencies.forceIsolated !== true) {
    const fsp = require('node:fs/promises');
    const tracker = require('../tools/file-tracker');
    for (const filePath of (filePaths || []).slice(0, 256)) {
      try { await fsp.access(filePath); await tracker.recordCurrent(filePath, sessionId); }
      catch (error) { if (error?.code === 'ENOENT') tracker.forgetFile(filePath, sessionId); else throw error; }
    }
    return { refreshed: filePaths || [] };
  }
  const manager = dependencies.manager || getRuntimeWorkerPool({ env });
  const pool = manager?.getToolProcessPool?.();
  if (!pool) throw unavailable();
  return pool.request('fileTracker.refresh', {
    filePaths: (filePaths || []).slice(0, 256),
    sessionId: String(sessionId || ''),
  }, { timeoutMs: 10_000 });
}

module.exports = {
  embeddedExecutionAllowed,
  executeIsolatedLocalTool,
  projectContext,
  refreshIsolatedFileTracker,
  requestTimeoutMs,
};
