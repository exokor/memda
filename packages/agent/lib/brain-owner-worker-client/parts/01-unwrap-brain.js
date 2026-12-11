'use strict';
const S = require('../state');
const path = require('node:path');
const { forkExecArgv } = require('@memda/shared/worker-heap-options');
const MAX_WORKER_STDERR_BYTES = 4096;


function unwrapBrainCallResult(response) { return response && Object.prototype.hasOwnProperty.call(response, 'result') ? response.result : response; }
function _durationMs(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback;
}


function _terminateChild(child) {
  if (!child || child.exitCode != null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => {
    const onExit = () => resolve();
    child.once('exit', onExit);
    try {
      if (!child.kill('SIGKILL')) {
        child.off('exit', onExit);
        resolve();
      }
    } catch {
      child.off('exit', onExit);
      resolve();
    }
  });
}

function _spawnOwnerProcess(workerPath, workerEnv, logger) {
  const child = S.fork(workerPath, [], {
    cwd: path.resolve(S.__dirname, '..'),
    env: workerEnv,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    serialization: 'json',
    execArgv: forkExecArgv('memda.brainOwner', []),
  });
  let stderrSeen = 0;
  child.stderr?.on('data', (chunk) => {
    if (stderrSeen >= MAX_WORKER_STDERR_BYTES) return;
    stderrSeen += chunk.length;
    const text = String(chunk).trimEnd();
    if (text && logger && typeof logger.error === 'function') logger.error(`[memda-brain-worker] ${text}`);
  });
  child.postMessage = (message) => {
    if (!child.connected) throw new Error('Brain owner process IPC is disconnected');
    child.send(message, (error) => {
      if (error) child.emit('error', error);
    });
  };
  child.terminate = () => _terminateChild(child);
  return child;
}

function createBrainOwnerWorkerClient(options = {}) {
  return new S.BrainOwnerWorkerClient(options);
}
function setSharedBrainOwnerClient(client) {
  S._sharedClient = client || null;
  // Deferred require avoids a module cycle during bootstrap; this only installs
  // delivery against the existing owner client and never creates another owner.
  require('../../../llm/usage-delivery').startDefaultUsageDelivery(S._sharedClient);
}
function getSharedBrainOwnerClient() { return S._sharedClient; }
exports.unwrapBrainCallResult = unwrapBrainCallResult;
exports._durationMs = _durationMs;
exports._terminateChild = _terminateChild;
exports._spawnOwnerProcess = _spawnOwnerProcess;
exports.createBrainOwnerWorkerClient = createBrainOwnerWorkerClient;
exports.setSharedBrainOwnerClient = setSharedBrainOwnerClient;
exports.getSharedBrainOwnerClient = getSharedBrainOwnerClient;
