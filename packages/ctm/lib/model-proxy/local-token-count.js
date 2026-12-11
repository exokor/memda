'use strict';

const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { getDataDir } = require('../data-dir');
const { workerOptions } = require('@memda/shared/worker-heap-options');

const HASH_RE = /^[a-f0-9]{64}$/;
const HASH_FIELDS = ['tokenizer_sha256', 'config_sha256', 'template_sha256', 'calibration_sha256'];
const PROFILE_KEYS = new Set(['format', ...HASH_FIELDS, 'max_input_bytes', 'max_messages', 'max_tools', 'extra_tokens', 'parameters']);
const PARAMETER_KEYS = new Set(['reasoning_effort', 'clear_thinking']);
const PROTECTED_CHAT_MESSAGE_FIELDS = new Set([
  'role', 'content', 'tool_calls', 'tool_call_id', 'name', 'function_call', 'refusal', 'audio', 'id', 'model',
  'constructor', 'prototype', '__proto__',
]);
const MAX_QUEUE = 8;
const REQUEST_DEADLINE_MS = 15000;
const WORKER_PATH = path.join(__dirname, '..', '..', 'workers', 'model-token-count-worker.js');

function profileError(message) {
  const error = new TypeError(message);
  error.code = 'invalid_profile';
  return error;
}

function validateProfile(profile, countTokensMode) {
  if (profile === undefined || profile === null) return null;
  if (countTokensMode !== 'local-estimate') throw profileError('count_tokenizer requires local-estimate count mode');
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw profileError('count_tokenizer must be an object');
  const keys = Object.keys(profile);
  if (keys.length !== PROFILE_KEYS.size || keys.some((key) => !PROFILE_KEYS.has(key))) throw profileError('count_tokenizer has an unsupported shape');
  if (profile.format !== 'huggingface-json-v1') throw profileError('count_tokenizer format is unsupported');
  for (const key of HASH_FIELDS) if (typeof profile[key] !== 'string' || !HASH_RE.test(profile[key])) throw profileError('count_tokenizer hash is invalid');
  if (!Number.isSafeInteger(profile.max_input_bytes) || profile.max_input_bytes < 1 || profile.max_input_bytes > 16 * 1024 * 1024
    || !Number.isSafeInteger(profile.max_messages) || profile.max_messages < 1 || profile.max_messages > 4096
    || !Number.isSafeInteger(profile.max_tools) || profile.max_tools < 1 || profile.max_tools > 256
    || !Number.isSafeInteger(profile.extra_tokens) || profile.extra_tokens < 0 || profile.extra_tokens > 4096) {
    throw profileError('count_tokenizer limits are invalid');
  }
  const parameters = profile.parameters;
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)
    || Object.keys(parameters).length !== PARAMETER_KEYS.size
    || Object.keys(parameters).some((key) => !PARAMETER_KEYS.has(key))
    || !['low', 'high', 'max'].includes(parameters.reasoning_effort)
    || typeof parameters.clear_thinking !== 'boolean') {
    throw profileError('count_tokenizer parameters are invalid');
  }
  return profile;
}

function isSafeReasoningField(field) {
  return typeof field === 'string' && !PROTECTED_CHAT_MESSAGE_FIELDS.has(field.toLowerCase());
}

function validateDomain(body, profile, rawBodyLength) {
  const serializedBytes = Number.isSafeInteger(rawBodyLength) && rawBodyLength >= 0
    ? rawBodyLength
    : Buffer.byteLength(JSON.stringify(body || {}), 'utf8');
  const messages = Array.isArray(body && body.messages) ? body.messages.length : 0;
  const tools = Array.isArray(body && body.tools) ? body.tools.length : 0;
  if (serializedBytes > profile.max_input_bytes || messages > profile.max_messages || tools > profile.max_tools) {
    const error = new Error('request exceeds the configured token-count domain');
    error.code = 'domain_overflow';
    error.status = 400;
    throw error;
  }
}

function counterError(code, status) {
  const messages = {
    queue_full: 'token counter is busy',
    timeout: 'token counter timed out',
    closed: 'token counter is unavailable',
    worker_error: 'tokenizer assets or worker are unavailable',
    invalid_profile: 'tokenizer profile is invalid',
  };
  const error = new Error(messages[code] || messages.worker_error);
  error.code = code;
  error.status = status;
  return error;
}

function createLocalTokenCounter({ getDataDir: dataDirForRun = getDataDir, WorkerImpl = Worker,
  deadlineMs = REQUEST_DEADLINE_MS, maxQueue = MAX_QUEUE, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let worker = null;
  let active = null;
  let queue = [];
  let closed = false;
  let retiring = false;
  let terminationUncertain = false;
  let retirementPromise = null;
  let sequence = 0;

  function rejectRequest(request, error) {
    clearTimer(request.timer);
    request.reject(error);
  }

  function terminateWorker(current) {
    return Promise.resolve().then(() => current.terminate()).then(
      () => true,
      () => {
        // Do not start another thread when termination cannot establish that the old one stopped.
        return false;
      },
    );
  }

  function settleQueueUnavailable() {
    closed = true;
    terminationUncertain = true;
    for (const request of queue) rejectRequest(request, counterError('closed', 503));
    queue = [];
  }

  function retireWorker(current, onStopped) {
    retiring = true;
    retirementPromise = terminateWorker(current).then((stopped) => {
      retiring = false;
      if (stopped) onStopped();
      else settleQueueUnavailable();
      return stopped;
    });
  }

  function failWorker(error, failedWorker = worker, knownStopped = false) {
    if (failedWorker && worker !== failedWorker) return;
    const current = worker;
    worker = null;
    if (active) {
      const failed = active;
      active = null;
      rejectRequest(failed, error);
    }
    if (current && knownStopped) dispatch();
    else if (current) retireWorker(current, dispatch);
    else dispatch();
  }

  function ensureWorker() {
    if (worker) return worker;
    const next = new WorkerImpl(WORKER_PATH, workerOptions('localTokenCount', {}));
    worker = next;
    if (typeof next.unref === 'function') next.unref();
    next.on('message', (message) => {
      if (worker !== next || !active) return;
      if (!message || message.id !== active.id) {
        failWorker(counterError('worker_error', 502), next);
        return;
      }
      const finished = active;
      active = null;
      clearTimer(finished.timer);
      if (message.ok) {
        const inputTokens = message.inputTokens;
        const total = inputTokens + finished.profile.extra_tokens;
        if (!Number.isSafeInteger(inputTokens) || inputTokens < 0 || !Number.isSafeInteger(total)) {
          finished.reject(counterError('worker_error', 502));
        } else {
          finished.resolve({ input_tokens: total });
        }
      }
      else finished.reject(counterError(message.code || 'worker_error', message.status || 502));
      dispatch();
    });
    next.on('error', () => {
      if (worker === next) failWorker(counterError('worker_error', 502), next);
    });
    next.on('exit', (code) => {
      if (worker !== next) return;
      if (closed && !active) { worker = null; return; }
      if (code !== 0 || active) failWorker(counterError('worker_error', 502), next, true);
      else worker = null;
    });
    return next;
  }

  function timeoutRequest(request) {
    if (active === request) {
      active = null;
      rejectRequest(request, counterError('timeout', 503));
      const current = worker;
      worker = null;
      if (current) retireWorker(current, dispatch);
      else dispatch();
      return;
    }
    const queuedIndex = queue.indexOf(request);
    if (queuedIndex >= 0) {
      queue.splice(queuedIndex, 1);
      rejectRequest(request, counterError('timeout', 503));
    }
  }

  function dispatch() {
    if (closed || retiring || active || queue.length === 0) return;
    const request = queue.shift();
    active = request;
    try {
      ensureWorker().postMessage({
        id: request.id,
        dataDir: dataDirForRun(),
        body: request.body,
        profile: request.profile,
        reasoningField: request.reasoningField,
        reasoningReplay: request.reasoningReplay,
      });
    } catch {
      failWorker(counterError('worker_error', 502));
    }
  }

  function count(body, capability, rawBodyLength) {
    let profile;
    try {
      profile = validateProfile(capability && capability.count_tokenizer, capability && capability.count_tokens_mode);
      if (!profile) throw profileError('count_tokenizer is required');
      validateDomain(body, profile, rawBodyLength);
    } catch (error) {
      return Promise.reject(error.code === 'domain_overflow' ? error : counterError('invalid_profile', 502));
    }
    if (closed) return Promise.reject(counterError('closed', 503));
    if ((active || retiring) && queue.length >= maxQueue) return Promise.reject(counterError('queue_full', 503));
    return new Promise((resolve, reject) => {
      const request = {
        id: `count-${++sequence}`,
        body: body || {},
        profile,
        reasoningField: capability.reasoning_field,
        reasoningReplay: capability.reasoning_replay ?? null,
        resolve,
        reject,
        timer: null,
      };
      request.timer = setTimer(() => timeoutRequest(request), deadlineMs);
      queue.push(request);
      dispatch();
    });
  }

  async function close() {
    closed = true;
    if (active) {
      const request = active;
      active = null;
      rejectRequest(request, counterError('closed', 503));
    }
    for (const request of queue) rejectRequest(request, counterError('closed', 503));
    queue = [];
    const current = worker;
    worker = null;
    if (current) retireWorker(current, () => {});
    const stopped = retirementPromise ? await retirementPromise : true;
    return stopped && !terminationUncertain;
  }

  return { count, close };
}

let singleton = null;

function count(body, capability, rawBodyLength) {
  if (!singleton) singleton = createLocalTokenCounter();
  return singleton.count(body, capability, rawBodyLength);
}

async function close() {
  const current = singleton;
  if (!current) return true;
  const stopped = await current.close();
  if (stopped) singleton = null;
  return stopped;
}

module.exports = { count, close, createLocalTokenCounter, validateProfile, isSafeReasoningField, isValidProfile: (profile, mode) => {
  try { validateProfile(profile, mode); return true; } catch { return false; }
} };
