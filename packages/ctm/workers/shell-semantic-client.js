'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { SHELL_SEMANTIC_REVISION } = require('@memda/shared/shell-semantic-core');
const { workerOptions } = require('@memda/shared/worker-heap-options');

const MAX_PENDING = 32;
const REQUEST_TIMEOUT_MS = 3_000;
const MAX_COMMAND_BYTES = 256 * 1024;
const MAX_OPTIONS_BYTES = 64 * 1024;
let worker = null;
let nextId = 1;
const pending = new Map();

function unavailable(code, detail = '') {
  return {
    revision: SHELL_SEMANTIC_REVISION,
    status: 'unsupported',
    diagnostics: [{ code, ...(detail ? { detail } : {}) }],
    actions: [],
    inputs: [],
    fileChanges: [],
    actionDigest: '',
  };
}

function settleOwned(owner, code, detail) {
  for (const [id, entry] of pending.entries()) {
    if (entry.owner !== owner) continue;
    clearTimeout(entry.timer);
    entry.resolve(unavailable(code, detail));
    pending.delete(id);
  }
  if (worker === owner) owner.unref();
}

function retireWorker(instance, code, detail) {
  if (worker === instance) worker = null;
  settleOwned(instance, code, detail);
  instance.terminate().catch(error => {
    void error; // worker is already retired; termination failure has no remaining authority
  });
}

function getWorker() {
  if (worker) return worker;
  const instance = new Worker(path.join(__dirname, 'shell-semantic-worker.js'), workerOptions('shellSemantic', {
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
  }));
  instance.on('message', message => {
    const entry = pending.get(message?.id);
    if (!entry || entry.owner !== instance) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    entry.resolve(message.analysis || unavailable('analysis_worker_empty'));
    if (pending.size === 0 && worker === instance) instance.unref();
  });
  instance.on('error', error => {
    retireWorker(instance, 'analysis_worker_error', String(error?.message || error).slice(0, 200));
  });
  instance.on('exit', code => {
    if (worker === instance) worker = null;
    settleOwned(instance, 'analysis_worker_exit', String(code));
  });
  worker = instance;
  instance.unref();
  return worker;
}

function analyzeShellCommandForApproval(command, options = {}) {
  const source = String(command || '');
  if (Buffer.byteLength(source, 'utf8') > MAX_COMMAND_BYTES) {
    return Promise.resolve(unavailable('input_too_large'));
  }
  let optionsBytes = 0;
  try { optionsBytes = Buffer.byteLength(JSON.stringify(options), 'utf8'); }
  catch (error) { return Promise.resolve(unavailable('analysis_options_invalid', String(error?.message || error).slice(0, 200))); }
  if (optionsBytes > MAX_OPTIONS_BYTES) return Promise.resolve(unavailable('analysis_options_too_large'));
  if (pending.size >= MAX_PENDING) return Promise.resolve(unavailable('analysis_queue_full'));
  const id = nextId++;
  let owner;
  try {
    owner = getWorker();
  } catch (error) {
    return Promise.resolve(unavailable('analysis_worker_create_failed', String(error?.message || error).slice(0, 200)));
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      retireWorker(owner, 'analysis_worker_timeout', 'analysis worker exceeded request deadline');
    }, REQUEST_TIMEOUT_MS);
    timer.unref?.();
    owner.ref();
    pending.set(id, { resolve, timer, owner });
    try {
      owner.postMessage({ id, command: source, options });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      if (pending.size === 0 && worker === owner) owner.unref();
      resolve(unavailable('analysis_worker_error', String(error?.message || error).slice(0, 200)));
    }
  });
}

async function closeShellSemanticWorker() {
  const active = worker;
  worker = null;
  if (active) settleOwned(active, 'analysis_worker_closed', 'worker closed');
  if (active) await active.terminate();
}

module.exports = {
  analyzeShellCommandForApproval,
  closeShellSemanticWorker,
};
