'use strict';

const { getSharedBrainOwnerClient } = require('./brain-owner-worker-client');
const { getSharedBrainReadPoolClient } = require('./brain-read-pool-client');
const parentBrainOwner = require('./parent-brain-owner-client');
// On a configured
// NON-primary machine the closed read allowlist below is served by the assignment's primary through
// the local CTM. The prelude returns null (stay local) for every other method — session, browser,
// model and host-data reads are untouched — and inside the internal home-read context it is a no-op,
// so the home never reads through to itself.
const populationReadthrough = require('./population-readthrough');

let testBrainOverride = null;

// lib/runtime-process-pool.js forks every runtime child with
// MEMDA_PROCESS_ROLE=<role> and MEMDA_BRAIN_OPEN=readonly, and
// lib/live-data-role-guard.js brainOpenMode() grants exactly that READ-ONLY open
// to every role that is not 'memda-daemon' / 'brain-owner-worker'. These three
// roles are the runtime child processes (lib/runtime-worker-pool.js's compute
// pool and tool-process pool, and the fork-per-process db pool), so each already
// holds an isolated, read-only brain of its own: reading from it in-process is
// legitimate, writing to it is not (writeBrain sends writes to the owner).
const CHILD_READ_ROLES = new Set([
  'memda-runtime-worker',
  'memda-runtime-process',
  'memda-tool-process',
]);

// One require site for the isolated brain — shared by the embedded-test-brain
// shortcut and the runtime-child read fallback below (the dependency ratchet
// counts lib -> brain.js edges, and this must not add one).
function _isolatedBrain() {
  return require('../brain');
}

const EMBEDDED_CUSTOM_WRITES = {
  captureWorkflowFollowUpSignal: (brain, args) => require('../routing/workflow-service').captureFollowUpSignal(brain, ...args),
  recordProviderFailureAlert: (brain, args) => require('../llm/provider-error').recordProviderFailureAlert(args[0], brain, args[1] || {}),
  recordProviderHealthStatus: (brain, args) => require('../llm/provider-health-state').recordProviderHealthStatus(args[0], { brain, ...(args[1] || {}) }),
  reserveProviderModelCircuitProbe: (brain, args) => require('../llm/provider-health-state').reserveProviderModelCircuitProbe(args[0], args[1], { brain }),
};

function _embeddedTestBrain() {
  if (testBrainOverride) return testBrainOverride;
  if (process.env.NODE_TEST_CONTEXT && process.env.MEMDA_PROCESS_ROLE !== 'memda-daemon') {
    const testBrain = _isolatedBrain();
    if (typeof testBrain.isDbOpen === 'function' && testBrain.isDbOpen()) return testBrain;
  }
  if (process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM !== '1') return null;
  if (process.env.MEMDA_PROCESS_ROLE === 'memda-daemon') return null;
  return _isolatedBrain();
}

// The in-child read backend. Outside the daemon there is no shared read-pool
// client, so a runtime child reads through the isolated brain its own role and
// MEMDA_BRAIN_OPEN=readonly already opened (ensureDb() opens it read-only for a
// non-owner role, or is a no-op when boot already did).
function _childReadBrain() {
  if (!CHILD_READ_ROLES.has(String(process.env.MEMDA_PROCESS_ROLE || ''))) return null;
  const brain = _isolatedBrain();
  brain.ensureDb();
  return brain;
}

function _runApiRead(brain, operation, payload) {
  return require('./api-read-operations').runApiReadOperation(brain.getDb(), operation, payload, brain);
}

function _unavailable(code, message, retryAfterMs = 500) {
  const error = new Error(message);
  error.code = code;
  error.retryAfterMs = retryAfterMs;
  return error;
}

async function readBrain(method, args = [], options = {}) {
  // The caller's own local read is the home-refusal fallback; `__populationLocal` stops
  // the fallback re-entering the prelude (an infinite loop otherwise).
  const resolve = options.__populationLocal ? null : await populationReadthrough.readBrainPrelude(method, args, options, () => readBrain(method, args, { ...options, __populationLocal: true }));
  if (resolve !== null) return resolve;
  const embedded = _embeddedTestBrain();
  if (embedded && typeof embedded[method] === 'function') return embedded[method](...args);
  const client = getSharedBrainReadPoolClient();
  if (client) return client.brainCall(method, args, options);
  const child = _childReadBrain();
  if (child && typeof child[method] === 'function') return child[method](...args);
  throw _unavailable('MEMDA_QUERY_SERVICE_UNAVAILABLE', 'Brain query service unavailable');
}

async function readApi(operation, payload = {}, options = {}) {
  // The caller's own local read is the home-refusal fallback; `__populationLocal` stops
  // the fallback re-entering the prelude (an infinite loop otherwise).
  const resolve = options.__populationLocal ? null : await populationReadthrough.readApiPrelude(operation, payload, options, () => readApi(operation, payload, { ...options, __populationLocal: true }));
  if (resolve !== null) return resolve;
  const embedded = _embeddedTestBrain();
  if (embedded) return _runApiRead(embedded, operation, payload);
  const client = getSharedBrainReadPoolClient();
  if (client) return client.apiRead(operation, payload, options);
  const child = _childReadBrain();
  if (child) return _runApiRead(child, operation, payload);
  throw _unavailable('MEMDA_QUERY_SERVICE_UNAVAILABLE', 'Brain query service unavailable');
}

async function writeBrain(method, args = [], options = {}) {
  const embedded = _embeddedTestBrain();
  if (embedded && typeof embedded[method] === 'function') return embedded[method](...args);
  if (embedded && EMBEDDED_CUSTOM_WRITES[method]) return EMBEDDED_CUSTOM_WRITES[method](embedded, args);
  const client = getSharedBrainOwnerClient();
  // The degraded flag gates only best-effort
  // ops — writeBrain refuses only when no owner client AND no reachable owner
  // exists at all (the runtime-child IPC bridge is the second route).
  if (client) {
    const envelope = await client.brainCall(method, args, options);
    return envelope?.result ?? null;
  }
  // A runtime child's own brain is READ-ONLY (MEMDA_BRAIN_OPEN=readonly): its
  // write goes to the parent daemon's brain owner over IPC. Never to the
  // isolated handle.
  if (parentBrainOwner.isAvailable()) {
    const envelope = await parentBrainOwner.request('brainCall', { method, args }, options);
    return envelope?.result ?? envelope;
  }
  throw _unavailable('MEMDA_BRAIN_OWNER_UNAVAILABLE', 'Brain owner is unavailable; operation was not executed');
}

function setBrainServiceTestOverride(brain) {
  if (process.env.MEMDA_PROCESS_ROLE === 'memda-daemon') {
    throw new Error('Embedded brain override is forbidden in the Memda daemon');
  }
  testBrainOverride = brain || null;
}

module.exports = {
  readApi,
  readBrain,
  setBrainServiceTestOverride,
  writeBrain,
};
