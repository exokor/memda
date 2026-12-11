'use strict';

require('@memda/shared/network/external-network-guard').armExternalNetworkGuardFromEnv();

const { ActionMemoryStore } = require('../coding/action-memory-store');
const { installParentDeathWatch } = require('../lib/parent-death');

const dbPath = process.env.MEMDA_ACTION_MEMORY_WRITER_DB_PATH;
const artifactsDir = process.env.MEMDA_ACTION_MEMORY_WRITER_ARTIFACTS_DIR;
const maxQueue = Math.max(1, Number(process.env.MEMDA_ACTION_MEMORY_WRITER_MAX_QUEUE) || 256);
let store = null;
let active = false;
let closing = false;
let completed = 0;
let failed = 0;
let rejected = 0;
const queue = [];

function send(message, callback) {
  if (!process.connected || typeof process.send !== 'function') return;
  try { process.send(message, callback); } catch { /* expected: IPC channel can close between the connected check and the send call; there is no other channel left to report the failure on */ }
}

function serializeError(error) {
  return {
    message: String(error?.message || error || 'unknown error'),
    code: error?.code ? String(error.code) : undefined,
  };
}

function status() {
  return { active, pending: queue.length, completed, failed, rejected, closing };
}

function runOp(op, payload = {}) {
  switch (op) {
    case 'recordActionMemoryEntry':
      return store.recordActionMemoryEntry(payload.entry || {});
    case 'searchActionMemoryCandidates':
      return store.searchActionMemoryCandidates(payload.args || {});
    case 'selectActionMemoryCandidate':
      return store.selectActionMemoryCandidate(payload.args || {});
    case 'recordSelectionAudit':
      return store.recordSelectionAudit(payload.row || {});
    case 'promptPurgeReadiness':
      return store.promptPurgeReadiness(payload.closure || {});
    case 'purgePromptFamily':
      return store.purgePromptFamily(payload.closure || {});
    case 'verifyPromptFamilyAbsent':
      return store.verifyPromptFamilyAbsent(payload.closure || {});
    case 'sanitizePromptPurgeStorage':
      return store.sanitizePromptPurgeStorage();
    default: {
      const error = new Error(`Unsupported action-memory writer op: ${op}`);
      error.code = 'MEMDA_ACTION_MEMORY_WRITER_UNSUPPORTED';
      throw error;
    }
  }
}

function finalizeClose() {
  if (!closing || active || queue.length) return;
  parentDeathWatch.stop();
  try { store?.close(); } catch { /* expected: store.close() throws when the sqlite handle failed to open at boot or was already closed; finalizeClose() must still send 'closed' so the parent stops waiting, and process exit releases the fd regardless */ }
  send({ type: 'closed', status: status() }, () => {
    try { process.disconnect(); } catch { /* expected: process.disconnect() throws ERR_IPC_DISCONNECTED if the parent dropped the channel on receiving 'closed' — that is the state this call is asking for */ }
  });
}

function pump() {
  if (active) return;
  const task = queue.shift();
  if (!task) {
    send({ type: 'status', status: status() });
    finalizeClose();
    return;
  }
  active = true;
  Promise.resolve().then(() => runOp(task.op, task.payload)).then((result) => {
    completed += 1;
    send({ type: 'response', requestId: task.requestId, result });
  }, (error) => {
    failed += 1;
    send({ type: 'response', requestId: task.requestId, error: serializeError(error) });
  }).finally(() => {
    active = false;
    pump();
  });
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'close') {
    closing = true;
    finalizeClose();
    return;
  }
  if (message.type !== 'request') return;
  if (closing || queue.length >= maxQueue) {
    rejected += 1;
    send({
      type: 'response',
      requestId: message.requestId,
      error: {
        code: closing ? 'MEMDA_ACTION_MEMORY_WRITER_CLOSING' : 'MEMDA_ACTION_MEMORY_WRITER_BACKPRESSURE',
        message: closing ? 'Action-memory writer is closing' : `Action-memory writer queue full (${maxQueue})`,
      },
    });
    return;
  }
  queue.push(message);
  send({ type: 'status', status: status() });
  pump();
});

// Parent-death backstop: if the daemon dies without a graceful 'close'
// message (SIGKILL, crash), release the sqlite handle so it doesn't pin the
// WAL as an orphan.
const parentDeathWatch = installParentDeathWatch({
  label: 'action-memory-writer',
  onShutdown: () => { try { store?.close(); } catch { /* expected: parent-death backstop — close() throws if the store never opened or is already closed; the daemon that would receive a report is the process that just died, and the exit that follows drops the WAL handle anyway */ } },
});

try {
  if (!dbPath || !artifactsDir) throw new Error('Action-memory writer paths are required');
  store = new ActionMemoryStore({ dbPath, artifactsDir }).init();
  send({ type: 'ready', status: { ...status(), pid: process.pid } });
} catch (error) {
  send({ type: 'fatal', error: serializeError(error) }, () => process.exit(1));
}
