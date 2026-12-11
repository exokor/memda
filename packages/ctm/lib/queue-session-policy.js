'use strict';

// Queue-origin authority never comes from a create-message field. Only the private
// creation scope and the core owner store can bind it to a reserved launch attempt.
const { AsyncLocalStorage } = require('node:async_hooks');
const crypto = require('node:crypto');
const { normalizeAgentType } = require('./agent-capabilities');
const scopes = new AsyncLocalStorage();
const capabilities = new WeakSet();
const receipts = new WeakSet();
const liveOrigins = new Map();
const NATIVE_MODELS = Object.freeze({ claude: 'claude-opus-5-5', codex: 'gpt-6.1-sol' });

function refusal(code, detail = code) {
  return Object.assign(new Error(detail), { code, status: 400, statusCode: 400 });
}

function nativeModel(agent) {
  const normalized = normalizeAgentType(agent);
  if (!NATIVE_MODELS[normalized]) throw refusal('queue_agent_unsupported');
  return NATIVE_MODELS[normalized];
}

function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Only the private factory/owner-certified root is a queue TL. A durable child remains a
// worker after restore, even when its transient creation capability is no longer present.
function queueSessionRole(origin) {
  if (!origin || typeof origin.ctm_session_id !== 'string' || !origin.ctm_session_id
      || typeof origin.root_ctm_session_id !== 'string' || !origin.root_ctm_session_id
      || typeof origin.parent_ctm_session_id !== 'string') return 'unknown';
  const root = origin.ctm_session_id === origin.root_ctm_session_id && origin.parent_ctm_session_id === '';
  const child = origin.ctm_session_id !== origin.root_ctm_session_id && origin.parent_ctm_session_id !== ''
    && origin.parent_ctm_session_id !== origin.ctm_session_id;
  if (root && ['automatic', 'retained'].includes(origin.source_kind)) return 'tl';
  if (child && ['delegated', 'retained'].includes(origin.source_kind)) return 'worker';
  return 'unknown';
}

function validOrigin(row, id) {
  if (!row || row.ctm_session_id !== id || typeof row.root_ctm_session_id !== 'string'
      || !row.root_ctm_session_id || !['automatic', 'delegated', 'retained'].includes(row.source_kind)
      || !Number.isSafeInteger(row.birth_generation) || row.birth_generation < 0
      || typeof row.parent_ctm_session_id !== 'string' || !/^[a-f0-9]{64}$/.test(row.evidence_sha256)
      || queueSessionRole(row) === 'unknown') {
    throw refusal('queue_origin_unproven');
  }
  return Object.freeze({ ...row });
}

function originForSession(id) {
  const current = scopes.getStore();
  if (current && capabilities.has(current) && current.active && current.origin.ctm_session_id === id) {
    return current.origin;
  }
  return liveOrigins.get(id) || null;
}

async function readOrigin(id, db) {
  const scoped = scopes.getStore();
  if (scoped && capabilities.has(scoped) && scoped.active && scoped.origin.ctm_session_id === id) {
    return scoped.origin;
  }
  const cached = liveOrigins.get(id) || null;
  if (typeof db?.getSessionQueueOrigin !== 'function') return cached;
  let row;
  try { row = await db.getSessionQueueOrigin(id); }
  catch { throw refusal('queue_origin_unproven', 'Queue origin could not be read.'); }
  if (!row) {
    if (cached) throw refusal('queue_origin_unproven');
    return null; // Historical absence is UNCERTIFIED, never a manual certificate.
  }
  const origin = validOrigin(row, id);
  if (typeof db?.getCurrentHostedInstanceId === 'function'
      && origin.owner_instance_id !== await db.getCurrentHostedInstanceId()) throw refusal('queue_origin_unproven');
  liveOrigins.set(id, origin);
  return origin;
}

async function runOrigin(origin, create, launch = null) {
  const capability = { origin: Object.freeze(origin), active: true, attempt: null, launch };
  capabilities.add(capability);
  try { return await scopes.run(capability, create); }
  finally {
    capability.active = false;
    capabilities.delete(capability);
    if (liveOrigins.get(origin.ctm_session_id)?.birth_generation === 0) liveOrigins.delete(origin.ctm_session_id);
  }
}

function runAutomaticRoot({ sessionId, agent }, create) {
  nativeModel(agent);
  const evidence = digest({ kind: 'fleet_resolver', sessionId, agent, nonce: crypto.randomUUID() });
  return runOrigin({ ctm_session_id: sessionId, root_ctm_session_id: sessionId,
    parent_ctm_session_id: '', birth_generation: 0, owner_instance_id: '',
    source_kind: 'automatic', evidence_sha256: evidence }, create);
}

async function runWorker({ sessionId, parentId, db, launch }, create) {
  const parent = await readOrigin(parentId, db);
  if (!parent) return create();
  return runOrigin({ ...parent, ctm_session_id: sessionId, parent_ctm_session_id: parentId,
    birth_generation: 0, source_kind: 'delegated',
    evidence_sha256: digest({ parentId, root: parent.root_ctm_session_id, sessionId }) }, create, launch);
}

async function prepareAttempt({ sessionId, generation, attempt, db }) {
  const capability = scopes.getStore();
  let origin;
  if (capability && capabilities.has(capability) && capability.active) {
    if (capability.origin.ctm_session_id !== sessionId) throw refusal('queue_origin_unproven');
    if (capability.attempt && capability.attempt !== attempt) throw refusal('queue_origin_attempt_stale');
    capability.attempt = attempt;
    origin = capability.origin;
  } else origin = await readOrigin(sessionId, db);
  if (!origin) return null;
  if (queueSessionRole(origin) === 'unknown') throw refusal('queue_origin_unproven');
  if (!Number.isSafeInteger(generation) || generation < 1 || !attempt || typeof attempt !== 'object') {
    throw refusal('queue_origin_unproven');
  }
  const receipt = { origin, sessionId, generation, attempt, capability: capability || null,
    active: true, certificateTaken: false, spawn: null, workerLaunch: capability?.launch || null };
  receipts.add(receipt);
  liveOrigins.set(sessionId, origin);
  return receipt;
}

function assertReceipt(receipt, sessionId, generation) {
  if (!receipt || !receipts.has(receipt) || !receipt.active || receipt.sessionId !== sessionId
      || receipt.generation !== generation || (receipt.capability
        && (!capabilities.has(receipt.capability) || !receipt.capability.active
          || receipt.capability.attempt !== receipt.attempt))) throw refusal('queue_origin_attempt_stale');
  return receipt;
}

function certificateForCreate(receipt, sessionId, generation) {
  if (!receipt) return null;
  assertReceipt(receipt, sessionId, generation);
  if (receipt.certificateTaken) throw refusal('queue_origin_attempt_stale');
  receipt.certificateTaken = true;
  return Object.freeze({ sessionId, generation, rootId: receipt.origin.root_ctm_session_id,
    parentId: receipt.origin.parent_ctm_session_id, sourceKind: receipt.origin.source_kind,
    evidenceSha256: receipt.origin.evidence_sha256 });
}

function markCommitted(receipt) {
  if (!receipt) return;
  assertReceipt(receipt, receipt.sessionId, receipt.generation);
  receipt.origin = Object.freeze({ ...receipt.origin, birth_generation: receipt.generation });
  liveOrigins.set(receipt.sessionId, receipt.origin);
  if (receipt.capability) receipt.capability.origin = receipt.origin;
}

function abandonAttempt(receipt) {
  if (!receipt || !receipts.has(receipt)) return;
  receipt.active = false;
  receipts.delete(receipt);
  if (liveOrigins.get(receipt.sessionId) === receipt.origin && receipt.origin.birth_generation === 0) {
    liveOrigins.delete(receipt.sessionId);
  }
}

async function workerOrigin(parentId, db) {
  const origin = await readOrigin(parentId, db);
  if (origin && origin.birth_generation < 1 && origin.source_kind !== 'retained') throw refusal('queue_origin_unproven');
  return origin;
}

async function continuationOrigin(row, parentId, db) {
  if (String(row.parent_ctm_session_id || '') !== parentId) throw refusal('queue_origin_unproven');
  const parent = await readOrigin(parentId, db);
  const child = await readOrigin(row.ctm_session_id, db);
  if (!parent && !child) return null;
  if (!parent || !child || parent.root_ctm_session_id !== child.root_ctm_session_id
      || child.parent_ctm_session_id !== parentId) throw refusal('queue_origin_unproven');
  return child;
}

function projectedModel(agent, args, expected) {
  const parsed = require('./session-model-launch-policy').projectNativeModelArguments({ agentType: agent, args });
  if (parsed.status !== 'ready') throw refusal('queue_model_unproven');
  if (parsed.models.some(row => row.value !== expected)) throw refusal('queue_model_not_allowed');
  return parsed.models.length > 0;
}

async function prepareLaunch(receipt, state, deps) {
  if (!receipt) return;
  assertReceipt(receipt, state.id, state.preparedLaunchPlan.generation);
  const current = deps.isLaunchGenerationCurrent;
  receipt.generationFence = typeof current === 'function'
    ? () => current(receipt.sessionId, receipt.generation) === true : null;
  const agent = state.createAgentType, role = queueSessionRole(receipt.origin);
  if (role === 'unknown') throw refusal('queue_origin_unproven');
  if (role === 'worker' && !receipt.workerLaunch) receipt.workerLaunch = captureWorkerLaunch(state);
  const worker = receipt.workerLaunch;
  if (role === 'tl') {
    if (worker || state.msg.agentRole === 'worker') throw refusal('queue_origin_unproven');
    nativeModel(agent);
    if (state.msg._launchModelOverride && state.msg._launchModelOverride !== nativeModel(agent)) {
      throw refusal('queue_model_not_allowed');
    }
    if (state.msg._launchLeadRoute) throw refusal('queue_model_unproven');
    const hasModel = projectedModel(agent, state.args, nativeModel(agent));
    if (!hasModel) {
      const pinned = require('./launch-model-override').applyLaunchModelOverride({
        agentType: agent, args: state.args, model: nativeModel(agent) });
      if (!pinned.applied) throw refusal('queue_model_unproven');
      state.args.splice(0, state.args.length, ...pinned.args);
    }
  } else if (state.cmd !== worker.cmd || digest(state.args) !== worker.argsDigest) {
    throw refusal('queue_launch_changed');
  }
  receipt.spawn = { agent, cmd: state.cmd, cwd: state.cwd };
}

function protectSpawn(receipt, { cmd, args, env, cwd }) {
  if (!receipt) return { args, env };
  assertReceipt(receipt, receipt.sessionId, receipt.generation);
  if (!receipt.generationFence || !receipt.generationFence()) throw refusal('queue_origin_attempt_stale');
  if (!receipt.spawn || cmd !== receipt.spawn.cmd || cwd !== receipt.spawn.cwd) throw refusal('queue_launch_changed');
  const { agent } = receipt.spawn, role = queueSessionRole(receipt.origin);
  if (role === 'unknown') throw refusal('queue_origin_unproven');
  if (role === 'worker') {
    if (receipt.workerBundleInvalid || digest(args) !== (receipt.workerArgsDigest || receipt.workerLaunch.argsDigest)) {
      throw refusal('queue_launch_changed');
    }
    for (const [key, value] of Object.entries(receipt.workerLaunch.env)) {
      if (env[key] !== value) throw refusal('queue_launch_changed');
    }
  } else {
    if (!projectedModel(agent, args, nativeModel(agent))) throw refusal('queue_model_unproven');
    if (agent === 'claude' && env.ANTHROPIC_MODEL && env.ANTHROPIC_MODEL !== nativeModel(agent)) {
      throw refusal('queue_model_not_allowed');
    }
  }
  return { args, env };
}

function captureWorkerLaunch(spec) {
  return Object.freeze({ cmd: spec.cmd, argsDigest: digest(spec.args), env: Object.freeze({ ...spec.env }) });
}

function sealWorkerBundle(receipt, beforeArgs, afterArgs) {
  if (!receipt?.workerLaunch) return;
  // The provider calls this at its existing canonical bundle boundary, before assigning
  // the returned argv. Nothing from a request or serialized recipe can supply this receipt.
  receipt.workerBundleInvalid = digest(beforeArgs) !== receipt.workerLaunch.argsDigest;
  receipt.workerArgsDigest = digest(afterArgs);
}

module.exports = { refusal, nativeModel, queueSessionRole, originForSession, readOrigin, runAutomaticRoot, runWorker,
  prepareAttempt, assertReceipt, certificateForCreate, markCommitted, abandonAttempt,
  workerOrigin, continuationOrigin, prepareLaunch, protectSpawn, captureWorkerLaunch, sealWorkerBundle };
