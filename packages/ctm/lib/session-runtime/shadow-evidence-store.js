'use strict';

const { randomUUID } = require('node:crypto');
const { stableDigest } = require('./evidence-digest');
const {
  ensureSessionRuntimeShadowEvidenceSchema,
} = require('../migrations/v19-session-runtime-shadow-evidence');

const AUTHORITIES = Object.freeze(['attachment', 'geometry', 'baseline', 'paint', 'input']);
const REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY = Object.freeze({
  attachment: Object.freeze(['cold-start', 'reconnect', 'restart-reconnect']),
  geometry: Object.freeze(['cold-start', 'reconnect', 'resize']),
  baseline: Object.freeze(['cold-start', 'reconnect', 'restart-reconnect']),
  paint: Object.freeze(['visible', 'hidden-visible', 'restart-reconnect']),
  input: Object.freeze(['ready', 'provider-exit', 'stall-recovery', 'restart-reconnect']),
});
const OBSERVATION_FIELDS = new Set([
  'observationId',
  'sessionId',
  'authority',
  'scenarioClass',
  'eventType',
  'legacyDigest',
  'runtimeDigest',
  'matched',
  'mismatchCode',
  'observedAt',
  'expiresAt',
]);
const SHA256_RE = /^[a-f0-9]{64}$/i;
const IDENTIFIER_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MINIMUM_OBSERVATIONS = 200;
const storesByDb = new WeakMap();

function requiredString(value, label, maxLength = 256) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} is required`);
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new TypeError(`${label} exceeds ${maxLength} characters`);
  return normalized;
}

function iso(value, label) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new TypeError(`${label} must be an ISO timestamp`);
  return new Date(timestamp).toISOString();
}

function digest(value, label) {
  const normalized = requiredString(value, label, 64).toLowerCase();
  if (!SHA256_RE.test(normalized)) throw new TypeError(`${label} must be a sha256 digest`);
  return normalized;
}

function scenarioClassesFor(authority, mapping) {
  const classes = mapping?.[authority];
  if (!Array.isArray(classes) || classes.length === 0) {
    throw new TypeError(`required scenario classes are missing for authority: ${authority}`);
  }
  return classes;
}

function normalizeSessionRuntimeShadowObservation(input = {}, {
  idFactory = randomUUID,
  now = Date.now,
  requiredScenarioClassesByAuthority = REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY,
} = {}) {
  for (const key of Object.keys(input)) {
    if (!OBSERVATION_FIELDS.has(key)) {
      throw new TypeError(`unknown session runtime shadow observation field: ${key}`);
    }
  }
  const observationId = requiredString(String(input.observationId || idFactory()), 'observationId', 128);
  const sessionId = requiredString(input.sessionId, 'sessionId', 256);
  const authority = requiredString(input.authority, 'authority', 64);
  if (!IDENTIFIER_RE.test(authority) || !AUTHORITIES.includes(authority)) {
    throw new TypeError(`unknown SessionRuntime authority: ${authority}`);
  }
  const scenarioClass = requiredString(input.scenarioClass, 'scenarioClass', 64);
  if (!scenarioClassesFor(authority, requiredScenarioClassesByAuthority).includes(scenarioClass)) {
    throw new TypeError(`unknown scenarioClass for ${authority}: ${scenarioClass}`);
  }
  const eventType = requiredString(input.eventType, 'eventType', 128);
  if (typeof input.matched !== 'boolean') throw new TypeError('matched must be boolean');
  const mismatchCode = input.matched
    ? null
    : requiredString(input.mismatchCode, 'mismatchCode', 128);
  const observedAt = iso(input.observedAt || new Date(now()).toISOString(), 'observedAt');
  const latestExpiry = Date.parse(observedAt) + RETENTION_MS;
  const requestedExpiry = input.expiresAt ? Date.parse(iso(input.expiresAt, 'expiresAt')) : latestExpiry;
  const expiresAt = new Date(Math.min(latestExpiry, requestedExpiry)).toISOString();
  if (Date.parse(expiresAt) <= Date.parse(observedAt)) throw new TypeError('expiresAt must be after observedAt');
  return Object.freeze({
    observationId,
    sessionId,
    authority,
    scenarioClass,
    eventType,
    legacyDigest: digest(input.legacyDigest, 'legacyDigest'),
    runtimeDigest: digest(input.runtimeDigest, 'runtimeDigest'),
    matched: input.matched,
    mismatchCode,
    observedAt,
    expiresAt,
  });
}

function computeSessionRuntimeCutoverReadiness(observations = [], {
  authority,
  minimumObservations = MINIMUM_OBSERVATIONS,
  requiredScenarioClasses = scenarioClassesFor(authority, REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY),
  now = Date.now(),
} = {}) {
  const active = observations.filter((row) => row.authority === authority && Date.parse(row.expiresAt) > now);
  const observedScenarioClasses = new Set(active.map((row) => row.scenarioClass));
  const missingScenarioClasses = requiredScenarioClasses.filter((name) => !observedScenarioClasses.has(name));
  const mismatched = active.filter((row) => row.matched !== true);
  const restartReconnectObserved = observedScenarioClasses.has('restart-reconnect');
  const reasons = [];
  if (active.length < minimumObservations) reasons.push('insufficient_observations');
  if (missingScenarioClasses.length) reasons.push('missing_scenario_classes');
  if (!restartReconnectObserved) reasons.push('restart_reconnect_missing');
  if (mismatched.length) reasons.push('mismatches_present');
  return Object.freeze({
    authority,
    ready: reasons.length === 0,
    total: active.length,
    minimumObservations,
    matches: active.length - mismatched.length,
    mismatches: mismatched.length,
    mismatchCodes: Object.freeze([...new Set(mismatched.map((row) => row.mismatchCode).filter(Boolean))].sort()),
    observedScenarioClasses: Object.freeze([...observedScenarioClasses].sort()),
    missingScenarioClasses: Object.freeze([...missingScenarioClasses]),
    restartReconnectObserved,
    reasons: Object.freeze(reasons),
  });
}

function rowToObservation(row) {
  return Object.freeze({
    observationId: row.observation_id,
    sessionId: row.session_id,
    authority: row.authority,
    scenarioClass: row.scenario_class,
    eventType: row.event_type,
    sequence: Number(row.sequence),
    legacyDigest: row.legacy_digest,
    runtimeDigest: row.runtime_digest,
    matched: row.matched === 1,
    mismatchCode: row.mismatch_code,
    observedAt: row.observed_at,
    expiresAt: row.expires_at,
  });
}

function sameObservation(existing, observation) {
  const { sequence: _sequence, ...persisted } = existing;
  return JSON.stringify(persisted) === JSON.stringify(observation);
}

function createSessionRuntimeShadowEvidenceStore({
  db,
  idFactory = randomUUID,
  now = Date.now,
  maxRowsPerAuthority = 2000,
  minimumObservations = MINIMUM_OBSERVATIONS,
  requiredScenarioClassesByAuthority = REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY,
} = {}) {
  ensureSessionRuntimeShadowEvidenceSchema(db);
  const rowCap = Math.max(1, Math.min(10000, Number(maxRowsPerAuthority) || 2000));
  const getById = db.prepare('SELECT * FROM session_runtime_shadow_observations WHERE observation_id = ?');
  const nextSequence = db.prepare(`
    SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence
      FROM session_runtime_shadow_observations
     WHERE session_id = ? AND authority = ?
  `);
  const insert = db.prepare(`
    INSERT INTO session_runtime_shadow_observations
      (observation_id, session_id, authority, scenario_class, event_type, sequence,
       legacy_digest, runtime_digest, matched, mismatch_code, observed_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const trimAuthority = db.prepare(`
    DELETE FROM session_runtime_shadow_observations
     WHERE observation_id IN (
       SELECT observation_id FROM session_runtime_shadow_observations
        WHERE authority = ?
        ORDER BY observed_at ASC, rowid ASC
        LIMIT (
          SELECT MAX(0, COUNT(*) - ?) FROM session_runtime_shadow_observations WHERE authority = ?
        )
     )
  `);
  const appendTransaction = db.transaction((input) => {
    const observation = normalizeSessionRuntimeShadowObservation(input, {
      idFactory,
      now,
      requiredScenarioClassesByAuthority,
    });
    const prior = getById.get(observation.observationId);
    if (prior) {
      const existing = rowToObservation(prior);
      if (!sameObservation(existing, observation)) {
        const error = new Error(`SessionRuntime shadow observation id conflict: ${observation.observationId}`);
        error.code = 'SESSION_RUNTIME_SHADOW_CONFLICT';
        throw error;
      }
      return Object.freeze({ inserted: false, observation: existing });
    }
    const sequence = Number(nextSequence.get(observation.sessionId, observation.authority).sequence);
    insert.run(
      observation.observationId,
      observation.sessionId,
      observation.authority,
      observation.scenarioClass,
      observation.eventType,
      sequence,
      observation.legacyDigest,
      observation.runtimeDigest,
      observation.matched ? 1 : 0,
      observation.mismatchCode,
      observation.observedAt,
      observation.expiresAt,
    );
    trimAuthority.run(observation.authority, rowCap, observation.authority);
    return Object.freeze({ inserted: true, observation: Object.freeze({ ...observation, sequence }) });
  });

  function append(input) {
    return appendTransaction(input);
  }

  function list(authority) {
    const normalized = requiredString(authority, 'authority', 64);
    return Object.freeze(db.prepare(`
      SELECT * FROM session_runtime_shadow_observations
       WHERE authority = ?
       ORDER BY observed_at ASC, rowid ASC
       LIMIT ?
    `).all(normalized, rowCap).map(rowToObservation));
  }

  function readiness(authority, options = {}) {
    const normalized = requiredString(authority, 'authority', 64);
    return computeSessionRuntimeCutoverReadiness(list(normalized), {
      authority: normalized,
      minimumObservations,
      requiredScenarioClasses: scenarioClassesFor(normalized, requiredScenarioClassesByAuthority),
      now: Number.isFinite(options.now) ? options.now : now(),
    });
  }

  function prune({ at = now() } = {}) {
    const expired = db.prepare(
      'DELETE FROM session_runtime_shadow_observations WHERE expires_at <= ?',
    ).run(new Date(at).toISOString()).changes;
    let capped = 0;
    for (const authority of AUTHORITIES) capped += trimAuthority.run(authority, rowCap, authority).changes;
    const remaining = db.prepare('SELECT COUNT(*) AS n FROM session_runtime_shadow_observations').get().n;
    return Object.freeze({ expired, capped, remaining: Number(remaining) });
  }

  return Object.freeze({ append, list, prune, readiness });
}

function sharedStore(db) {
  let store = storesByDb.get(db);
  if (!store) {
    store = createSessionRuntimeShadowEvidenceStore({ db });
    storesByDb.set(db, store);
  }
  return store;
}

function runSessionRuntimeShadowOperation(db, operation, payload = {}) {
  const store = sharedStore(db);
  if (operation === 'append') return store.append(payload.observation || {});
  if (operation === 'list') return store.list(payload.authority);
  if (operation === 'readiness') return store.readiness(payload.authority, payload.options || {});
  if (operation === 'prune') return store.prune(payload.options || {});
  throw new Error(`unknown SessionRuntime shadow operation: ${String(operation || 'missing')}`);
}

module.exports = {
  AUTHORITIES,
  MINIMUM_OBSERVATIONS,
  REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY,
  RETENTION_MS,
  computeSessionRuntimeCutoverReadiness,
  createSessionRuntimeShadowEvidenceStore,
  normalizeSessionRuntimeShadowObservation,
  runSessionRuntimeShadowOperation,
  stableDigest,
};
