'use strict';

const { randomUUID } = require('node:crypto');
// The runtime cutover contract lives beside this module, not in packages/agent/lint/ — the lint
// tree is a developer-only directory that the public payload deliberately excludes, so requiring
// it here made every shipped caller fail to load. packages/agent/bin/agent-run-truth-lint.js reads THIS
// file, so lint and runtime cannot drift apart.
const truthPolicy = require('./agent-run-truth-policy.json');
const { ensureAgentRunShadowEvidenceSchema } = require('../brain/agent-run-shadow-migration');
const { stableDigest } = require('./stable-digest');

const OBSERVATION_FIELDS = new Set([
  'observationId',
  'runId',
  'authority',
  'scenarioClass',
  'legacyDigest',
  'candidateDigest',
  'matched',
  'mismatchCode',
  'observedAt',
  'expiresAt',
]);
const SHA256_RE = /^[a-f0-9]{64}$/i;
const AUTHORITY_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const storesByDb = new WeakMap();

function requiredString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} is required`);
  return value.trim();
}

function boundedString(value, label, maxLength) {
  const normalized = requiredString(value, label);
  if (normalized.length > maxLength) throw new TypeError(`${label} exceeds ${maxLength} characters`);
  return normalized;
}

function iso(value, label) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new TypeError(`${label} must be an ISO timestamp`);
  return new Date(timestamp).toISOString();
}

function digest(value, label) {
  const normalized = requiredString(value, label).toLowerCase();
  if (!SHA256_RE.test(normalized)) throw new TypeError(`${label} must be a sha256 digest`);
  return normalized;
}

function normalizeShadowObservation(input = {}, {
  idFactory = randomUUID,
  now = Date.now,
  allowedScenarioClasses = truthPolicy.cutover.requiredScenarioClasses,
} = {}) {
  for (const key of Object.keys(input)) {
    if (!OBSERVATION_FIELDS.has(key)) throw new TypeError(`unknown shadow observation field: ${key}`);
  }
  const observationId = boundedString(String(input.observationId || idFactory()), 'observationId', 128);
  const runId = boundedString(input.runId, 'runId', 256);
  const authority = requiredString(input.authority, 'authority');
  if (!AUTHORITY_RE.test(authority)) throw new TypeError('authority must be a bounded identifier');
  const scenarioClass = requiredString(input.scenarioClass, 'scenarioClass');
  if (!allowedScenarioClasses.includes(scenarioClass)) {
    throw new TypeError(`unknown scenarioClass: ${scenarioClass}`);
  }
  if (typeof input.matched !== 'boolean') throw new TypeError('matched must be boolean');
  const mismatchCode = input.matched
    ? null
    : requiredString(input.mismatchCode, 'mismatchCode').slice(0, 128);
  const observedAt = iso(input.observedAt || new Date(now()).toISOString(), 'observedAt');
  const latestExpiry = Date.parse(observedAt) + RETENTION_MS;
  const requestedExpiry = input.expiresAt ? Date.parse(iso(input.expiresAt, 'expiresAt')) : latestExpiry;
  const expiresAt = new Date(Math.min(requestedExpiry, latestExpiry)).toISOString();
  if (Date.parse(expiresAt) <= Date.parse(observedAt)) {
    throw new TypeError('expiresAt must be after observedAt');
  }
  return Object.freeze({
    observationId,
    runId,
    authority,
    scenarioClass,
    legacyDigest: digest(input.legacyDigest, 'legacyDigest'),
    candidateDigest: digest(input.candidateDigest, 'candidateDigest'),
    matched: input.matched,
    mismatchCode,
    observedAt,
    expiresAt,
  });
}

function computeCutoverReadiness(observations = [], {
  authority,
  minimumObservations = truthPolicy.cutover.minimumObservations,
  requiredScenarioClasses = truthPolicy.cutover.requiredScenarioClasses,
  now = Date.now(),
} = {}) {
  const active = observations.filter((item) => item.authority === authority
    && Date.parse(item.expiresAt) > now);
  const observedClasses = new Set(active.map((item) => item.scenarioClass));
  const missingScenarioClasses = requiredScenarioClasses.filter((item) => !observedClasses.has(item));
  const mismatched = active.filter((item) => item.matched !== true);
  const restartReconnectObserved = observedClasses.has('restart-reconnect');
  const reasons = [];
  if (active.length < minimumObservations) reasons.push('insufficient_observations');
  if (missingScenarioClasses.length) reasons.push('missing_scenario_classes');
  if (mismatched.length) reasons.push('mismatches_present');
  if (!restartReconnectObserved) reasons.push('restart_reconnect_missing');
  return Object.freeze({
    authority,
    ready: reasons.length === 0,
    total: active.length,
    minimumObservations,
    matches: active.length - mismatched.length,
    mismatches: mismatched.length,
    mismatchCodes: Object.freeze([...new Set(mismatched.map((item) => item.mismatchCode).filter(Boolean))].sort()),
    observedScenarioClasses: Object.freeze([...observedClasses].sort()),
    missingScenarioClasses: Object.freeze(missingScenarioClasses),
    restartReconnectObserved,
    reasons: Object.freeze(reasons),
  });
}

function rowToObservation(row) {
  return Object.freeze({
    observationId: row.observation_id,
    runId: row.run_id,
    authority: row.authority,
    scenarioClass: row.scenario_class,
    legacyDigest: row.legacy_digest,
    candidateDigest: row.candidate_digest,
    matched: row.matched === 1,
    mismatchCode: row.mismatch_code,
    observedAt: row.observed_at,
    expiresAt: row.expires_at,
  });
}

function sameObservation(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function createAgentRunShadowEvidenceStore({
  db,
  idFactory = randomUUID,
  now = Date.now,
  manifest = truthPolicy,
} = {}) {
  ensureAgentRunShadowEvidenceSchema(db);
  const insert = db.prepare(`
    INSERT OR IGNORE INTO agent_run_shadow_observations
      (observation_id, run_id, authority, scenario_class, legacy_digest,
       candidate_digest, matched, mismatch_code, observed_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getById = db.prepare('SELECT * FROM agent_run_shadow_observations WHERE observation_id = ?');
  const listByAuthority = db.prepare(`
    SELECT * FROM agent_run_shadow_observations
    WHERE authority = ?
    ORDER BY observed_at ASC, observation_id ASC
    LIMIT 10000
  `);

  function append(input) {
    const observation = normalizeShadowObservation(input, {
      idFactory,
      now,
      allowedScenarioClasses: manifest.cutover.requiredScenarioClasses,
    });
    const result = insert.run(
      observation.observationId,
      observation.runId,
      observation.authority,
      observation.scenarioClass,
      observation.legacyDigest,
      observation.candidateDigest,
      observation.matched ? 1 : 0,
      observation.mismatchCode,
      observation.observedAt,
      observation.expiresAt,
    );
    if (result.changes === 1) return { inserted: true, observation };
    const existing = rowToObservation(getById.get(observation.observationId));
    if (!sameObservation(existing, observation)) {
      const error = new Error(`shadow observation id conflict: ${observation.observationId}`);
      error.code = 'AGENT_RUN_SHADOW_CONFLICT';
      throw error;
    }
    return { inserted: false, observation: existing };
  }

  function readiness(authority, options = {}) {
    const normalizedAuthority = requiredString(authority, 'authority');
    return computeCutoverReadiness(listByAuthority.all(normalizedAuthority).map(rowToObservation), {
      authority: normalizedAuthority,
      minimumObservations: manifest.cutover.minimumObservations,
      requiredScenarioClasses: manifest.cutover.requiredScenarioClasses,
      now: Number.isFinite(options.now) ? options.now : now(),
    });
  }

  function prune({ now: at = now(), maxRows = 10000 } = {}) {
    const timestamp = new Date(at).toISOString();
    const expired = db.prepare('DELETE FROM agent_run_shadow_observations WHERE expires_at <= ?').run(timestamp).changes;
    const count = db.prepare('SELECT COUNT(*) AS n FROM agent_run_shadow_observations').get().n;
    const overflow = Math.max(0, count - Math.max(1, Number(maxRows) || 10000));
    let capped = 0;
    if (overflow) {
      capped = db.prepare(`
        DELETE FROM agent_run_shadow_observations
        WHERE observation_id IN (
          SELECT observation_id FROM agent_run_shadow_observations
          ORDER BY observed_at ASC, observation_id ASC
          LIMIT ?
        )
      `).run(overflow).changes;
    }
    return { expired, capped, remaining: count - capped };
  }

  return Object.freeze({ append, prune, readiness });
}

function sharedStore(db) {
  let store = storesByDb.get(db);
  if (!store) {
    store = createAgentRunShadowEvidenceStore({ db });
    storesByDb.set(db, store);
  }
  return store;
}

function runAgentRunShadowOperation(db, operation, payload = {}) {
  const store = sharedStore(db);
  if (operation === 'append') return store.append(payload.observation || {});
  if (operation === 'readiness') return store.readiness(payload.authority, payload.options || {});
  if (operation === 'prune') return store.prune(payload.options || {});
  throw new Error(`unknown agent run shadow operation: ${operation || 'missing'}`);
}

function unwrapOwnerResult(value) {
  return value && Object.hasOwn(value, 'result') ? value.result : value;
}

async function callOwner(owner, operation, payload) {
  if (!owner || typeof owner.brainCall !== 'function') throw new TypeError('brain owner client is required');
  return unwrapOwnerResult(await owner.brainCall('agentRunShadowOperation', [operation, payload]));
}

function appendAgentRunShadowObservation(owner, observation) {
  return callOwner(owner, 'append', { observation });
}

function getAgentRunCutoverReadiness(owner, authority, options = {}) {
  return callOwner(owner, 'readiness', { authority, options });
}

function pruneAgentRunShadowObservations(owner, options = {}) {
  return callOwner(owner, 'prune', { options });
}

module.exports = {
  RETENTION_MS,
  appendAgentRunShadowObservation,
  computeCutoverReadiness,
  createAgentRunShadowEvidenceStore,
  getAgentRunCutoverReadiness,
  normalizeShadowObservation,
  pruneAgentRunShadowObservations,
  runAgentRunShadowOperation,
  stableDigest,
};
