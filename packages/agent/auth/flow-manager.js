'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_TTL_MS = 10 * 60 * 1000;

// Persisting the flow store lets a poll (or SSE reconnect) still resolve a sign-in
// that completed across a Memda restart, instead of 404-ing. Best-effort: any fs
// error falls back to the in-memory store with no behavior change.
let _persistEnabled = true;
let _persistPathOverride = null;

function _eventBus() {
  try { return require('../events/event-bus'); } catch { return null; }
}

function _flowStore() {
  if (!global._memdaAuthFlows) global._memdaAuthFlows = Object.create(null);
  return global._memdaAuthFlows;
}

function _persistPath() {
  if (_persistPathOverride) return _persistPathOverride;
  return path.join(os.homedir(), '.memda', 'data', 'auth-flows.json');
}

function _persist() {
  if (!_persistEnabled) return;
  try {
    const file = _persistPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(_flowStore()));
  } catch { /* best-effort */ }
}

function _loadPersisted() {
  if (!_persistEnabled) return;
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(_persistPath(), 'utf8'));
  } catch { return; }
  if (!data || typeof data !== 'object') return;
  const flows = _flowStore();
  const now = Date.now();
  for (const id of Object.keys(data)) {
    const flow = data[id];
    if (!flow || typeof flow !== 'object') continue;
    const ts = Date.parse(flow.updatedAt || flow.createdAt || '') || 0;
    const age = now - ts;
    if (ts && age > DEFAULT_TTL_MS) continue; // expired — drop on load
    flows[id] = flow;
    _scheduleCleanup(id, ts ? Math.max(1000, DEFAULT_TTL_MS - age) : DEFAULT_TTL_MS);
  }
}

function _emit(flow) {
  if (!flow) return;
  const bus = _eventBus();
  if (bus && typeof bus.emitAuthFlow === 'function') {
    try { bus.emitAuthFlow(_response(flow)); } catch { /* never let telemetry break auth */ }
  }
}

function _timerStore() {
  if (!global._memdaAuthFlowTimers) global._memdaAuthFlowTimers = Object.create(null);
  return global._memdaAuthFlowTimers;
}

function _cleanup(flowId) {
  const flows = _flowStore();
  const timers = _timerStore();
  if (timers[flowId]) {
    clearTimeout(timers[flowId]);
    delete timers[flowId];
  }
  delete flows[flowId];
}

function _scheduleCleanup(flowId, ttlMs) {
  const timers = _timerStore();
  if (timers[flowId]) clearTimeout(timers[flowId]);
  timers[flowId] = setTimeout(() => _cleanup(flowId), ttlMs || DEFAULT_TTL_MS);
  if (typeof timers[flowId].unref === 'function') timers[flowId].unref();
}

function _clone(flow) {
  return flow ? JSON.parse(JSON.stringify(flow)) : null;
}

function _defaultUserMessage(flow, metadata) {
  if (!flow) return null;
  if (metadata && metadata.userMessage) return metadata.userMessage;
  if (flow.status === 'complete') return 'Authentication finished and credentials are usable.';
  if (flow.status === 'error') return flow.error || 'Authentication failed.';
  if (flow.status === 'syncing') return 'Authentication finished. Memda is syncing this account.';
  if (flow.status === 'synced') return 'Authentication finished. Memda sync status is available.';
  return 'Waiting for browser sign-in to finish.';
}

function _response(flow) {
  if (!flow) return null;
  const metadata = flow.metadata || {};
  const terminal = flow.status === 'complete' || flow.status === 'error';
  return {
    flowId: flow.flowId,
    status: flow.status,
    terminal,
    provider: flow.provider,
    principal: flow.principal || null,
    profileId: flow.profileId || null,
    email: metadata.email || (flow.provider === 'google' ? flow.principal || null : null),
    user: metadata.user || (flow.provider === 'slack' ? flow.principal || null : null),
    team: metadata.team || null,
    teamId: metadata.teamId || null,
    error: flow.error || null,
    userMessage: _defaultUserMessage(flow, metadata),
    retryable: metadata.retryable === undefined ? flow.status === 'error' : !!metadata.retryable,
    accountHealthy: metadata.accountHealthy === undefined
      ? (flow.status === 'complete' ? true : null)
      : !!metadata.accountHealthy,
    metadata,
    createdAt: flow.createdAt,
    updatedAt: flow.updatedAt,
  };
}

function createAuthFlow(opts = {}) {
  const provider = String(opts.provider || '').trim();
  if (!provider) throw new Error('provider is required');
  const now = new Date().toISOString();
  const flowId = `${provider}-${Date.now().toString(36)}-${crypto.randomBytes(16).toString('hex')}`;
  const flow = {
    flowId,
    provider,
    principal: opts.principal || null,
    profileId: opts.profileId || null,
    status: 'pending',
    error: null,
    metadata: opts.metadata || {},
    createdAt: now,
    updatedAt: now,
  };
  _flowStore()[flowId] = flow;
  _scheduleCleanup(flowId, opts.ttlMs || DEFAULT_TTL_MS);
  _persist();
  _emit(flow);
  return _clone(flow);
}

function updateAuthFlow(flowId, updates = {}) {
  const flows = _flowStore();
  const flow = flows[flowId];
  if (!flow) return null;
  const next = {
    ...flow,
    ...updates,
    metadata: { ...(flow.metadata || {}), ...(updates.metadata || {}) },
    updatedAt: new Date().toISOString(),
  };
  flows[flowId] = next;
  _persist();
  _emit(next);
  return _clone(next);
}

function completeAuthFlow(flowId, updates = {}) {
  return updateAuthFlow(flowId, {
    ...updates,
    status: 'complete',
    error: null,
  });
}

function failAuthFlow(flowId, error, updates = {}) {
  return updateAuthFlow(flowId, {
    ...updates,
    status: 'error',
    error: error && error.message ? error.message : String(error || 'Authentication failed'),
  });
}

function getAuthFlow(flowId) {
  return _clone(_flowStore()[flowId]);
}

function getAuthFlowResponse(flowId) {
  return _response(_flowStore()[flowId]);
}

/**
 * Every OPEN flow of ONE provider, as CLONES.
 *
 * The store is a process-global object; a caller that walks it must never be able to mutate a live
 * flow by touching what it was handed. This returns the same shape `getAuthFlow` does (the
 * persisted flow record, not the public response projection), so a boot reconciler can inspect
 * `status`/`metadata` without minting a second store or changing any other provider's behavior.
 *
 * @param {string} provider
 * @returns {Array<object>} cloned flow records; `[]` for an unknown/absent provider
 */
function listAuthFlows(provider) {
  const wanted = String(provider || '').trim();
  if (!wanted) return [];
  const flows = _flowStore();
  const out = [];
  for (const id of Object.keys(flows)) {
    const flow = flows[id];
    if (flow && flow.provider === wanted) out.push(_clone(flow));
  }
  return out;
}

function resetAuthFlowsForTests(opts = {}) {
  const flows = _flowStore();
  const timers = _timerStore();
  for (const id of Object.keys(timers)) clearTimeout(timers[id]);
  for (const id of Object.keys(timers)) delete timers[id];
  for (const id of Object.keys(flows)) delete flows[id];
  // Default OFF so unit tests stay hermetic (no writes to ~/.memda); a persistence
  // test re-enables it via setPersistPathForTests with a tmp file.
  _persistEnabled = opts.persist === true;
  _persistPathOverride = null;
}

function setPersistPathForTests(filePath) {
  _persistPathOverride = filePath || null;
  _persistEnabled = !!filePath;
}

function loadPersistedFlows() {
  _loadPersisted();
}

module.exports = {
  // The ONE user-auth deadline (10 min). Exported so a provider that needs a LONGER durable-record
  // retention than the deadline (github keeps the terminal result readable past 10 min) can derive it
  // instead of copying the number, without changing any other provider's lifetime.
  DEFAULT_TTL_MS,
  createAuthFlow,
  updateAuthFlow,
  completeAuthFlow,
  failAuthFlow,
  getAuthFlow,
  getAuthFlowResponse,
  listAuthFlows,
  loadPersistedFlows,
  resetAuthFlowsForTests,
  setPersistPathForTests,
};

// Restore flows that survived a restart (best-effort; honors the 5-min TTL on load).
_loadPersisted();
