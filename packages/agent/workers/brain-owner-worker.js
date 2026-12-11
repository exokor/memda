'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

const { performance } = require('node:perf_hooks');
const { encodeIpcResult } = require('../lib/ipc-result-codec');

const crypto = require('node:crypto');
const { parentPort, workerData } = require('node:worker_threads');
const { retryOnWriteLockBusy } = require('@memda/shared/sqlite-write-lock');
const { installParentDeathWatch } = require('../lib/parent-death'); const { onShutdownRequest } = require('@memda/shared/platform/process-tree.js'); // The stop request, merged onto this require because the file sits at its frozen line ceiling.
const { BrainOwnerWorkQueue, safeIdentifier } = require('../lib/brain-owner-work-queue');

const ownerPort = parentPort || {
  postMessage(message) {
    if (process.connected && typeof process.send === 'function') process.send(message);
  },
  on(event, handler) {
    if (event === 'message') process.on('message', handler);
  },
  close() {
    try { process.disconnect(); } catch { /* expected: process.disconnect() throws ERR_IPC_DISCONNECTED when the parent already closed the channel; that is the state close() is asking for, and there is no channel left to report on */ }
  },
};
const ownerData = workerData || {
  dbPath: process.env.MEMDA_BRAIN_OWNER_DB_PATH,
  initDb: process.env.MEMDA_BRAIN_OWNER_INIT_DB !== '0',
};

// A forked owner is signalled directly by a supervisor/cgroup sweep (SIGTERM to the
// process GROUP), which used to kill it mid-drain while the parent was still
// draining and still needed its writes. As a child of a LIVE parent the owner
// must not decide its own fate: it forwards ONE bounded frame over the existing
// parent channel and keeps serving until the parent runs the existing 'close'
// path. Installed here, at startup, before `_boot()` touches the brain.
//
// Deliberately narrow: only the two literal signals, forwarded once per child
// lifetime (both signals coalesce into that one frame). No arbitrary string, no
// process.kill, no detached child, no timer/poll, no permanent-ignore fallback —
// and `closing` is never set here (the parent still needs writes). The existing
// parent-death/disconnect bounds below are untouched.
const SHUTDOWN_SIGNALS = new Set(['SIGTERM', 'SIGINT']);
let shutdownRequested = false;
if (!parentPort) {
  const requestParentShutdown = (signal) => {
    if (!SHUTDOWN_SIGNALS.has(signal) || shutdownRequested) return;
    shutdownRequested = true;
    try { ownerPort.postMessage({ type: 'shutdown-request', signal }); }
    catch { /* expected: the parent channel is already gone (the parent died mid-signal); the parent-death watch below is the bound for that case, and there is no channel left to report the lost request on */ }
  };
  // POSIX: exactly the two literal signals, as before; win32: the seam's message (declined by the guard above).
  onShutdownRequest((signal) => requestParentShutdown(signal));
}

const WRITE_LOCK_RETRIES = Math.max(0, Number(process.env.MEMDA_BRAIN_OWNER_WORKER_BUSY_RETRIES) || 3);
// An op that holds the single brain writer this long is named in one warn line, so a
// request timeout elsewhere can be matched to the op that was actually holding the owner.
const SLOW_OP_MS = 1000;

let brain = null;
let ready = false;
let closing = false;
let closeFinalizing = false;
let active = null;
let activeStartedAt = null;
let lastProgressAt = null;
let ownerGeneration = 0;
let enqueued = 0;
let completed = 0;
let failed = 0;
let rejectedAfterClose = 0;
let closeBaseline = null;
let queue = new BrainOwnerWorkQueue();
let expired = 0;
let cancelled = 0;
let full = 0;
let memoryInventory = null;
let memoryInventoryAt = 0;

// Parent-death backstop: only meaningful for the forked (child_process)
// transport — a worker_threads instance dies with its owning process
// automatically, and `installParentDeathWatch` no-ops there anyway since
// there is no `process.send` IPC channel to poll for parent liveness.
const parentDeathWatch = !parentPort
  ? installParentDeathWatch({
    label: 'brain-owner-worker',
    onShutdown: async () => {
      try {
        if (typeof brain?.shutdownDb === 'function') await brain.shutdownDb({ force: true, timeoutMs: 1000 });
        else brain?.closeDb?.(true);
      } catch { /* expected: parent-death backstop — shutdownDb/closeDb can throw or time out when the brain never opened or a write is mid-flight; the parent is already dead so there is no channel to report on, and the process exit that follows closes the sqlite handle anyway */ }
    },
  })
  : { installed: false, stop() {} };

function _serializeError(err) {
  return {
    message: err && err.message ? err.message : String(err || 'unknown error'),
    code: err && err.code ? err.code : undefined,
    stack: err && err.stack ? String(err.stack) : undefined,
  };
}

function _status() {
  const heap = process.memoryUsage();
  if (!memoryInventory || Date.now() - memoryInventoryAt >= 30_000) {
    try { memoryInventory = require('../lib/memory-inventory').snapshot(); } catch { /* expected: memory-inventory.snapshot() walks optional runtime probes that can throw; memoryInventory keeps its previous value (null before the first success) and _status() reports that verbatim — it is diagnostics only and never gates a task */ }
    memoryInventoryAt = Date.now();
  }
  return {
    ready,
    active: active ? active.op : null,
    activeRequestId: active?.requestId || null,
    activeOp: safeIdentifier(active?.op) || null,
    activeMethod: safeIdentifier(active?.method) || null,
    activeStartedAt,
    activeAgeMs: activeStartedAt == null ? null : Math.max(0, Date.now() - activeStartedAt),
    lastProgressAt,
    running: !!active,
    pending: queue.queuedCount,
    queuedCount: queue.queuedCount,
    queuedBytes: queue.pendingBytes - (active?.wireBytes || 0),
    pendingBytes: queue.pendingBytes,
    oldestQueuedAgeMs: queue.oldestEnqueuedAt == null ? null : Math.max(0, Date.now() - queue.oldestEnqueuedAt),
    deadlineAt: active?.deadlineAt || null,
    ownerGeneration,
    expired,
    cancelled,
    full,
    enqueued,
    completed,
    failed,
    heap,
    rssBytes: heap.rss,
    memoryInventory,
    dbConnectionOpen: ready && !!brain,
  };
}

function _postStatus() {
  try { ownerPort.postMessage({ type: 'status', status: _status() }); } catch { /* expected: status pings race worker/parent teardown; the owner has no fallback channel to report a lost status post on */ }
}

function _ensureReady() {
  if (!ready || !brain) throw new Error('Brain owner worker is not ready');
}

function _insertMemoryBatch(memories) {
  const list = Array.isArray(memories) ? memories : [];
  const results = [];
  let inserted = 0;
  const tx = brain.getDb().transaction(() => {
    for (const mem of list) {
      const result = brain.insertMemory(mem || {});
      results.push(result || null);
      if (result) inserted += 1;
    }
  });
  tx();
  return { ok: true, seen: list.length, inserted, results };
}

function _insertMemoryIndexBatch(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const results = [];
  let inserted = 0;
  const tx = brain.getDb().transaction(() => {
    for (const entry of list) {
      try {
        const result = brain.insertMemoryIndex(entry || {});
        results.push({ ok: true, result: result || null });
        inserted += result ? 1 : 0;
      } catch (err) {
        results.push({ ok: false, error: _serializeError(err) });
      }
    }
  });
  tx();
  return { ok: true, seen: list.length, inserted, results };
}

function _setKvBatch(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const tx = brain.getDb().transaction(() => {
    for (const entry of list) {
      if (!entry || entry.key == null) continue;
      brain.setKv(entry.key, entry.value ?? null);
    }
  });
  tx();
  return { ok: true, count: list.filter((entry) => entry && entry.key != null).length };
}

function _markMemoriesRecalled(payload = {}) {
  const ids = [...new Set((Array.isArray(payload.ids) ? payload.ids : [])
    .map(String).filter(Boolean))].slice(0, 100);
  const recallId = String(payload.recallId || '').trim();
  if (!recallId) throw new Error('markMemoriesRecalled requires recallId');
  if (!ids.length) return { touched: 0, replayed: false };
  const receiptKey = `project_memory_recall:${crypto.createHash('sha256').update(recallId).digest('hex')}`;
  // getKv (read) precedes the writes below — BEGIN IMMEDIATE takes the write lock
  // upfront instead of upgrading from a read lock mid-transaction.
  return brain.getDb().transaction(() => {
    if (brain.getKv(receiptKey)) return { touched: 0, replayed: true };
    const touched = brain.touchMemories(ids);
    brain.setKv(receiptKey, JSON.stringify({ recallId, ids, recalledAt: new Date().toISOString() }));
    return { touched, replayed: false };
  }).immediate();
}

function _workingSetSnapshot(sessionKey) {
  const { workingSetKeys } = require('../coding/session-working-set-owner');
  return {
    sessionKey,
    entries: workingSetKeys(sessionKey).map((key) => ({ key, value: brain.getKv(key) ?? null })),
  };
}

function _prepareCodingSessionWorkingSet(payload = {}) {
  const { normalizeSessionKey } = require('../coding/session-working-set-owner');
  const {
    recordSessionWorkspace,
    recordSessionAnchor,
    recordSessionUserTurn,
  } = require('../coding/session-workspaces');
  const sessionKey = normalizeSessionKey(payload.sessionKey);
  if (!sessionKey) throw new Error('prepareCodingSessionWorkingSet requires sessionKey');
  return brain.getDb().transaction(() => {
    recordSessionWorkspace(brain, sessionKey, String(payload.cwd || '').slice(0, 4096));
    recordSessionAnchor(brain, sessionKey, String(payload.root || payload.cwd || '').slice(0, 4096));
    recordSessionUserTurn(brain, sessionKey, String(payload.prompt || '').slice(0, 4000));
    return _workingSetSnapshot(sessionKey);
  })();
}

function _updateCodingSessionWorkingSet(payload = {}) {
  const { normalizeSessionKey } = require('../coding/session-working-set-owner');
  const {
    recordSessionWorkspace,
    recordSessionAnchor,
    recordSessionUserTurn,
    recordSessionChangedFiles,
  } = require('../coding/session-workspaces');
  const { writeSessionPlan } = require('../coding/session-plan');
  const sessionKey = normalizeSessionKey(payload.sessionKey);
  if (!sessionKey) throw new Error('updateCodingSessionWorkingSet requires sessionKey');
  const mutation = payload.mutation && typeof payload.mutation === 'object' ? payload.mutation : {};
  return brain.getDb().transaction(() => {
    let updated = 0;
    for (const workspace of (Array.isArray(mutation.workspaces) ? mutation.workspaces : []).slice(0, 12)) {
      recordSessionWorkspace(brain, sessionKey, String(workspace || '').slice(0, 4096));
      updated += 1;
    }
    if (mutation.anchor) {
      recordSessionAnchor(brain, sessionKey, String(mutation.anchor).slice(0, 4096));
      updated += 1;
    }
    for (const turn of (Array.isArray(mutation.userTurns) ? mutation.userTurns : []).slice(0, 24)) {
      recordSessionUserTurn(brain, sessionKey, String(turn || '').slice(0, 4000));
      updated += 1;
    }
    const changedFiles = (Array.isArray(mutation.changedFiles) ? mutation.changedFiles : [])
      .map((file) => String(file || '').slice(0, 4096)).filter(Boolean).slice(0, 60);
    if (changedFiles.length) {
      recordSessionChangedFiles(brain, sessionKey, changedFiles);
      updated += changedFiles.length;
    }
    if (mutation.replacePlan === true) {
      writeSessionPlan(brain, sessionKey, mutation.plan);
      updated += 1;
    }
    return { ok: true, updated, ..._workingSetSnapshot(sessionKey) };
  })();
}

// Whitelisted brain methods callable via the generic 'brainCall' owner RPC:
// these writes through the owner worker means the subprocess never touches
// the cross-process file lock for them. Keep the list tight — reads and
// anything long-running stay out.
const { BRAIN_CALL_WHITELIST } = require('../brain/owner-call-whitelist');

// The `brainCall` custom-method table moved to ./brain-owner-custom-calls.js - this file sat
// close to its 839-line ceiling in lint/file-size-baseline.json with no room to spare. The table is
// built on first use, with the boot-time `brain` binding its entries close over.
const { createCustomBrainCalls } = require('./brain-owner-custom-calls');
let customBrainCalls = null;


async function _brainCall(payload = {}) {
  const method = String(payload.method || '');
  if (!BRAIN_CALL_WHITELIST.has(method)) {
    const err = new Error(`brainCall method not whitelisted: ${method}`);
    err.code = 'MEMDA_BRAIN_CALL_FORBIDDEN';
    throw err;
  }
  const args = Array.isArray(payload.args) ? payload.args : [];
  if (!customBrainCalls) customBrainCalls = createCustomBrainCalls(brain); // Same table, moved
  const invoke = customBrainCalls[method];
  const result = invoke ? await invoke(args) : await brain[method](...args);
  return { ok: true, result: result ?? null };
}

function _upsertPersonaForPerson(payload = {}) {
  const persona = payload.persona && typeof payload.persona === 'object' ? payload.persona : {};
  if (!persona.person_id) throw new Error('person_id is required');
  // getPersonaForPerson (read) precedes the insert/update below — BEGIN IMMEDIATE
  // takes the write lock upfront instead of upgrading from a read lock mid-transaction.
  return brain.getDb().transaction(() => {
    const existing = brain.getPersonaForPerson(persona.person_id);
    if (!existing) {
      const result = brain.insertPersona(persona);
      return { id: result.id, created: true };
    }
    const updates = {};
    for (const key of ['persona_type', 'sharing_rules', 'tone', 'boundaries', 'examples']) {
      if (persona[key] !== undefined) updates[key] = persona[key];
    }
    if (Object.keys(updates).length) brain.updatePersona(existing.id, updates);
    return { id: existing.id, updated: true };
  }).immediate();
}

function _startTrainingRun(payload = {}) {
  const baseModel = String(payload.baseModel || '');
  if (!baseModel) throw new Error('baseModel is required');
  // getTrainingRuns (read) precedes insertTrainingRun below — BEGIN IMMEDIATE takes
  // the write lock upfront instead of upgrading from a read lock mid-transaction.
  return brain.getDb().transaction(() => {
    const versions = brain.getTrainingRuns({})
      .filter((run) => run.base_model === baseModel)
      .map((run) => Number(/-v(\d+)$/.exec(run.model_name || '')?.[1]) || 0);
    const version = versions.length ? Math.max(...versions) + 1 : 1;
    const modelName = `memda-${baseModel}-v${version}`;
    const runId = brain.insertTrainingRun({
      modelName,
      baseModel,
      dataPath: payload.dataPath,
      sampleCount: payload.sampleCount || null,
      hyperparams: payload.hyperparams || null,
      status: 'active',
      startedAt: new Date().toISOString(),
    });
    return { runId, modelName, version };
  }).immediate();
}

async function _runOp(op, payload = {}) {
  _ensureReady();
  switch (op) {
    case 'insertChatMessage':
      return brain.insertChatMessage(payload || {});
    case 'insertMemory':
      return brain.insertMemory(payload || {});
    case 'persistCodingJournal': {
      const { persistBuiltJournalEntry } = require('../coding/session-journal');
      return persistBuiltJournalEntry(brain, payload?.entry || {});
    }
    case 'getProjectJournalMemories':
      return brain.getProjectJournalMemories(payload?.repoKey, { recentLimit: payload?.recentLimit });
    case 'markMemoriesRecalled':
      return _markMemoriesRecalled(payload);
    case 'prepareCodingSessionWorkingSet':
      return _prepareCodingSessionWorkingSet(payload);
    case 'updateCodingSessionWorkingSet':
      return _updateCodingSessionWorkingSet(payload);
    case 'insertMemoryBatch':
      return _insertMemoryBatch(payload?.memories);
    case 'insertMemoryIndexBatch':
      return _insertMemoryIndexBatch(payload?.entries);
    case 'setKv':
      if (payload?.key == null) throw new Error('setKv requires key');
      brain.setKv(payload.key, payload.value ?? null);
      return { ok: true, key: payload.key };
    case 'setKvBatch':
      return _setKvBatch(payload?.entries);
    case 'setBrainMetadata':
      if (!payload?.key) throw new Error('setBrainMetadata requires key');
      brain.getDb().prepare('INSERT OR REPLACE INTO brain_metadata (key, value) VALUES (?, ?)')
        .run(String(payload.key), payload.value == null ? null : String(payload.value));
      return { ok: true, key: String(payload.key) };
    case 'refreshModelRoutingPolicy':
      return require('../llm/routing-policy').materializeRoutingPolicy({ brain, repairDefault: false });
    case 'rebuildModelIdentity':
      return require('../llm/model-identity').rebuildIdentityMap(brain, { regenerateGroups: payload?.regenerateGroups === 'always' ? 'always' : 'on-change' });
    case 'setFallbackPrimary': return require('../llm/routing-policy').setFallbackPrimary({ brain, ...payload }); // { providerId?, providerType?, modelId? }
    case 'createBackup':
      return await brain.createBackup(String(payload?.label || 'manual'));
    case 'upsertCheckpoint':
      if (!payload?.loopName) throw new Error('upsertCheckpoint requires loopName');
      brain.upsertCheckpoint(payload.loopName, payload.data || {});
      return { ok: true, loopName: payload.loopName };
    case 'upsertSession':
      return { id: brain.upsertSession(payload || {}) };
    case 'upsertSchedulerJobState':
      brain.upsertSchedulerJobState(payload || {});
      return { ok: true, count: 1, job_name: payload?.job_name || null };
    case 'upsertSchedulerJobStates': {
      const states = Array.isArray(payload?.states) ? payload.states : [];
      const tx = brain.getDb().transaction(() => {
        for (const state of states) brain.upsertSchedulerJobState(state || {});
      });
      tx();
      return { ok: true, count: states.length };
    }
    case 'brainCall':
      return _brainCall(payload);
    case 'upsertPersonaForPerson':
      return _upsertPersonaForPerson(payload);
    case 'startTrainingRun':
      return _startTrainingRun(payload);
    case 'getBrainStats':
      return brain.getBrainStats();
    case 'checkpointWal':
      return {
        rows: brain.checkpointWalOrThrow(require('../lib/sqlite-checkpoint-policy').authorizeCheckpoint(
          payload.mode || 'PASSIVE',
          { verifiedQuiet: payload.verifiedQuiet === true, pending: queue.queuedCount },
        )) || [],
      };
    case 'optimizePlanner':
      return { rows: brain.optimizePlannerStatistics(payload.full === true) || [] };
    case 'drain':
      return { ok: true, ..._status() };
    case 'memory.applyPressure': {
      const result = require('../lib/memory-inventory').applyPressure(payload.reason || 'rss-hard');
      memoryInventory = result;
      memoryInventoryAt = Date.now();
      return result;
    }
    default: {
      const err = new Error(`Unsupported Brain owner worker op: ${op}`);
      err.code = 'MEMDA_BRAIN_OWNER_UNSUPPORTED_OP';
      throw err;
    }
  }
}

// Dequeue only after the port has delivered every request that arrived while the previous op held the
// thread. A synchronous _pump() from the op's completion or from the first delivered message would pick
// among a partial queue and so only ever honour arrival order. Two setImmediate hops guarantee a poll
// phase (message delivery) between the trigger and the dequeue; triggers inside the window coalesce.
let pumpScheduled = false;
function _schedulePump() {
  if (pumpScheduled) return;
  pumpScheduled = true;
  setImmediate(() => setImmediate(() => {
    pumpScheduled = false;
    _pump();
  }));
}

function _pump() {
  if (active || closeFinalizing) return;
  const task = queue.dequeue();
  if (!task) {
    _postStatus();
    if (closing) _finalizeClose();
    return;
  }
  if (task.expired) {
    expired += 1;
    ownerPort.postMessage({ type: 'response', requestId: task.requestId, ownerGeneration, error: {
      code: 'MEMDA_BRAIN_OWNER_CANCELLED_BEFORE_START', message: 'expired_before_start', outcome: 'cancelled_before_start',
    } });
    _postStatus();
    queueMicrotask(_pump);
    return;
  }
  active = task;
  activeStartedAt = Date.now();
  const activeStartedAtValue = activeStartedAt;
  lastProgressAt = activeStartedAt;
  const startedAt = performance.now();
  let ok = true;
  _postStatus();
  Promise.resolve()
    .then(() => retryOnWriteLockBusy(() => _runOp(task.op, task.payload), {
      retries: WRITE_LOCK_RETRIES,
      backoffMs: 80,
      onRetry: ({ attempt, retries }) => {
        try {
          ownerPort.postMessage({
            type: 'log',
            level: 'warn',
            message: `write-lock busy on '${task.op}', retry ${attempt}/${retries}`,
          });
        } catch { /* expected: this is the retry-progress log hop; postMessage throws only once the owner port is closed, and failing to narrate a retry must not abort the retry itself — the task's own result/error still travels on the reply path */ }
      },
    }))
    .then((result) => {
      const maxResultBytes = Math.max(
        1024,
        Number(process.env.MEMDA_BRAIN_OWNER_MAX_RESULT_BYTES) || 8 * 1024 * 1024,
      );
      const encoded = encodeIpcResult(result, {
        maxBytes: maxResultBytes,
        metrics: { handlerMs: performance.now() - startedAt },
      });
      if (encoded.overLimit) {
        failed += 1;
        ok = false;
        const error = new Error(`Brain owner result exceeds ${maxResultBytes} bytes`);
        error.code = 'MEMDA_BRAIN_OWNER_IPC_TOO_LARGE';
        ownerPort.postMessage({
          type: 'response', requestId: task.requestId, ownerGeneration,
          error: _serializeError(error), metrics: encoded.metrics,
        });
        return;
      }
      completed += 1;
      ownerPort.postMessage({
        type: 'response', requestId: task.requestId, ownerGeneration,
        encodedResult: encoded.encodedResult, metrics: encoded.metrics,
      });
    }, (err) => {
      failed += 1;
      ok = false;
      ownerPort.postMessage({
        type: 'response', requestId: task.requestId, ownerGeneration, error: _serializeError(err),
        metrics: { handlerMs: performance.now() - startedAt, resultBytes: 0 },
      });
    })
    .finally(() => {
      const handlerMs = performance.now() - startedAt;
      if (handlerMs >= SLOW_OP_MS) {
        try {
          ownerPort.postMessage({
            type: 'log',
            level: 'warn',
            message: `slow op ${task.method || task.op} handlerMs=${Math.round(handlerMs)} queueMs=${Math.max(0, activeStartedAtValue - Number(task.enqueuedAt || activeStartedAtValue))} priority=${task.priority} outcome=${ok ? 'ok' : 'error'}`,
          });
        } catch { /* expected: this is the slow-op attribution log hop; postMessage throws only once the owner port is closed, and failing to narrate a slow op must not skip the release/pump below */ }
      }
      queue.release(task.requestId);
      active = null;
      activeStartedAt = null;
      lastProgressAt = Date.now();
      _schedulePump();
    });
}

function _enqueue(msg) {
  if (msg.ownerGeneration != null && msg.ownerGeneration !== ownerGeneration) {
    ownerPort.postMessage({ type: 'response', requestId: msg.requestId, ownerGeneration, error: {
      code: 'MEMDA_BRAIN_OWNER_STALE_GENERATION', message: 'Brain owner request belongs to a stale generation',
    } });
    return;
  }
  if (closing) {
    rejectedAfterClose += 1;
    ownerPort.postMessage({
      type: 'response',
      requestId: msg.requestId,
      error: {
        message: 'Brain owner worker is closing',
        code: 'MEMDA_BRAIN_OWNER_WORKER_CLOSING',
      },
    });
    return;
  }
  let wireBytes;
  try { wireBytes = Buffer.byteLength(JSON.stringify({ op: msg.op, payload: msg.payload || {} }), 'utf8'); }
  catch {
    ownerPort.postMessage({ type: 'response', requestId: msg.requestId, ownerGeneration, error: { code: 'MEMDA_BRAIN_OWNER_IPC_INVALID', message: 'request payload must be JSON serializable' } });
    return;
  }
  const admission = queue.enqueue({
    requestId: msg.requestId,
    op: msg.op,
    payload: msg.payload || {},
    method: msg.op === 'brainCall' ? safeIdentifier(msg.payload?.method) : '',
    wireBytes,
    deadlineAt: msg.deadlineAt != null && Number.isFinite(Number(msg.deadlineAt)) ? Number(msg.deadlineAt) : null,
    enqueuedAt: Number.isFinite(Number(msg.enqueuedAt)) ? Number(msg.enqueuedAt) : Date.now(),
    priority: msg.priority,
    ownerGeneration: msg.ownerGeneration,
  });
  if (admission) {
    full += 1;
    ownerPort.postMessage({ type: 'response', requestId: msg.requestId, ownerGeneration, error: {
      code: admission.code, message: 'Brain owner worker queue is full', retryAfterMs: admission.retryAfterMs,
    } });
    _postStatus();
    return;
  }
  enqueued += 1;
  _schedulePump();
}

async function _finalizeClose() {
  if (closeFinalizing || active || queue.queuedCount) return;
  closeFinalizing = true;
  parentDeathWatch.stop();
  try {
    if (typeof brain?.shutdownDb === 'function') {
      await brain.shutdownDb({ force: true, timeoutMs: 1000 });
    } else {
      brain?.closeDb?.(true);
    }
  } catch { /* expected: shutdownDb can throw or hit its 1s force timeout when a checkpoint is still draining; _finalizeClose must still post 'closed' so the parent stops waiting, and the worker's exit closes the sqlite handle regardless */ }
  ready = false;
  const closeSucceeded = Math.max(0, completed - Number(closeBaseline?.completed || 0));
  const closeFailed = Math.max(0, failed - Number(closeBaseline?.failed || 0));
  try {
    ownerPort.postMessage({
      type: 'closed',
      drained: closeSucceeded + closeFailed,
      succeeded: closeSucceeded,
      failed: closeFailed,
      dropped: 0,
      rejectedAfterClose,
      status: _status(),
    });
  } catch { /* expected: when the parent initiated the close it may drop the port before this final ack lands; the parent already treats port close / worker exit as the terminal signal, so the missing 'closed' frame changes nothing it observes */ }
  setImmediate(() => {
    try { ownerPort.close(); } catch { /* expected: close() throws if the port was already closed from the parent side — the state we are asking for is the state we are in */ }
  });
}

function _boot() {
  try {
    const dbPath = ownerData && ownerData.dbPath;
    if (!dbPath) throw new Error('Brain owner worker requires dbPath');
    brain = require('../brain');
    // brain.js's schema-moved notice must go out
    // through THIS worker's own port abstraction (ownerPort above) — not raw
    // process.send, which is undefined under the worker_threads transport and
    // silently dropped the message. Wire it before initDb so the very first
    // schema-moved notice (if any) uses the right transport.
    brain.setSchemaMovedTransport((msg) => ownerPort.postMessage(msg));
    if (ownerData.initDb !== false) brain.initDb(dbPath);
    ready = true;
    ownerPort.postMessage({ type: 'ready', status: _status() });
    if (ownerData.initDb !== false) try { require('../llm/routing-policy').seedFallbackRoutes({ brain }); } catch (err) { console.error('[brain-owner-worker] fallback list seed failed (reads keep the preview until the next owner boot / default change / reset):', err && err.message ? err.message : err); } // Owner seeds the list once at boot; reported, never fatal
  } catch (err) {
    ownerPort.postMessage({ type: 'fatal', ..._serializeError(err) });
  }
}

ownerPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'request') {
    _enqueue(msg);
    return;
  }
  if (msg.type === 'bootstrap') {
    if (active || queue.pendingCount) {
      _postStatus();
      return;
    }
    ownerGeneration = Number.isSafeInteger(msg.ownerGeneration) ? msg.ownerGeneration : ownerGeneration;
    queue = new BrainOwnerWorkQueue(msg.limits || {});
    _postStatus();
    return;
  }
  if (msg.type === 'cancel') {
    if (msg.ownerGeneration != null && msg.ownerGeneration !== ownerGeneration) return;
    if (queue.cancel(msg.requestId)) {
      cancelled += 1;
      ownerPort.postMessage({ type: 'response', requestId: msg.requestId, ownerGeneration, error: {
        code: 'MEMDA_BRAIN_OWNER_CANCELLED_BEFORE_START', message: 'cancelled_before_start', outcome: 'cancelled_before_start',
      } });
      _postStatus();
    }
    return;
  }
  if (msg.type === 'status') {
    _postStatus();
    return;
  }
  if (msg.type === 'close') {
    if (!closing) closeBaseline = { completed, failed };
    closing = true;
    _pump();
  }
});

_boot();
