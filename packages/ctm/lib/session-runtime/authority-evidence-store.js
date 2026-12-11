'use strict';

const { randomUUID } = require('node:crypto');
const {
  ensureSessionRuntimeAuthorityEvidenceSchema,
} = require('../migrations/v20-session-runtime-authority-evidence');

const AUTHORITIES = Object.freeze(['attachment', 'geometry', 'baseline', 'paint', 'input']);
const REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY = Object.freeze({
  attachment: Object.freeze(['cold-start', 'reconnect', 'restart-reconnect']),
  geometry: Object.freeze(['cold-start', 'reconnect', 'resize']),
  baseline: Object.freeze(['cold-start', 'reconnect', 'restart-reconnect']),
  paint: Object.freeze(['visible', 'hidden-visible', 'restart-reconnect']),
  input: Object.freeze(['ready', 'provider-exit', 'stall-recovery', 'restart-reconnect']),
});
const COMPARISON_DISPOSITIONS = Object.freeze(['comparable', 'not_applicable', 'incomplete']);
const OUTCOMES = Object.freeze(['match', 'mismatch', 'candidate_error', 'control_error', 'not_applicable']);
const STAGES = Object.freeze(['candidate', 'rollback', 'post-deletion']);
const OBSERVATION_FIELDS = new Set([
  'observationId',
  'episodeId',
  'sessionId',
  'viewerKeyDigest',
  'authority',
  'scenarioClass',
  'eventType',
  'controlContract',
  'candidateContract',
  'candidateBuildSha',
  'controlDigest',
  'candidateDigest',
  'comparisonDisposition',
  'outcome',
  'mismatchCode',
  'criticalFailureCount',
  'stage',
  'observedAt',
  'expiresAt',
]);
const SHA256_RE = /^[a-f0-9]{64}$/;
const GIT_SHA_RE = /^[a-f0-9]{40}$/;
const IDENTIFIER_RE = /^[a-z][a-z0-9_.:-]{0,127}$/;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const storesByDb = new WeakMap();

function requiredString(value, label, maxLength = 256) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(label + ' is required');
  const normalized = value.trim();
  if (normalized.length > maxLength) throw new TypeError(label + ' exceeds ' + maxLength + ' characters');
  return normalized;
}

function identifier(value, label) {
  const normalized = requiredString(value, label, 128);
  if (!IDENTIFIER_RE.test(normalized)) throw new TypeError(label + ' is invalid');
  return normalized;
}

function digest(value, label, { nullable = false } = {}) {
  if (value == null && nullable) return null;
  const normalized = requiredString(value, label, 64).toLowerCase();
  if (!SHA256_RE.test(normalized)) throw new TypeError(label + ' must be a sha256 digest');
  return normalized;
}

function iso(value, label) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new TypeError(label + ' must be an ISO timestamp');
  return new Date(timestamp).toISOString();
}

function scenarioClassesFor(authority, mapping = REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY) {
  const classes = mapping[authority];
  if (!Array.isArray(classes) || classes.length === 0) {
    throw new TypeError('required scenario classes are missing for authority: ' + authority);
  }
  return classes;
}

function normalizeAuthorityObservation(input = {}, {
  idFactory = randomUUID,
  now = Date.now,
  requiredScenarioClassesByAuthority = REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY,
} = {}) {
  for (const key of Object.keys(input)) {
    if (!OBSERVATION_FIELDS.has(key)) throw new TypeError('unknown authority observation field: ' + key);
  }
  const observationId = requiredString(String(input.observationId || idFactory()), 'observationId', 128);
  const episodeId = requiredString(input.episodeId, 'episodeId', 128);
  const sessionId = requiredString(input.sessionId, 'sessionId', 256);
  const viewerKeyDigest = digest(input.viewerKeyDigest, 'viewerKeyDigest');
  const authority = requiredString(input.authority, 'authority', 64);
  if (!AUTHORITIES.includes(authority)) throw new TypeError('unknown SessionRuntime authority: ' + authority);
  const scenarioClass = identifier(input.scenarioClass, 'scenarioClass');
  if (!scenarioClassesFor(authority, requiredScenarioClassesByAuthority).includes(scenarioClass)) {
    throw new TypeError('unknown scenarioClass for ' + authority + ': ' + scenarioClass);
  }
  const eventType = identifier(input.eventType, 'eventType');
  const controlContract = identifier(input.controlContract, 'controlContract');
  const candidateContract = identifier(input.candidateContract, 'candidateContract');
  const candidateBuildSha = requiredString(input.candidateBuildSha, 'candidateBuildSha', 40).toLowerCase();
  if (!GIT_SHA_RE.test(candidateBuildSha)) {
    throw new TypeError('candidateBuildSha must be a 40-character git commit');
  }
  const comparisonDisposition = requiredString(input.comparisonDisposition, 'comparisonDisposition', 32);
  if (!COMPARISON_DISPOSITIONS.includes(comparisonDisposition)) {
    throw new TypeError('unknown comparisonDisposition: ' + comparisonDisposition);
  }
  const outcome = requiredString(input.outcome, 'outcome', 32);
  if (!OUTCOMES.includes(outcome)) throw new TypeError('unknown outcome: ' + outcome);
  if (comparisonDisposition === 'comparable' && !['match', 'mismatch'].includes(outcome)) {
    throw new TypeError('comparable observations require match or mismatch outcome');
  }
  if (comparisonDisposition === 'incomplete' && !['candidate_error', 'control_error'].includes(outcome)) {
    throw new TypeError('incomplete observations require an error outcome');
  }
  if (comparisonDisposition === 'not_applicable' && outcome !== 'not_applicable') {
    throw new TypeError('not_applicable observations require not_applicable outcome');
  }
  const controlDigest = digest(input.controlDigest, 'controlDigest', {
    nullable: comparisonDisposition !== 'comparable',
  });
  const candidateDigest = digest(input.candidateDigest, 'candidateDigest', {
    nullable: comparisonDisposition !== 'comparable',
  });
  if (comparisonDisposition !== 'comparable' && (controlDigest !== null || candidateDigest !== null)) {
    throw new TypeError('non-comparable observations cannot carry projection digests');
  }
  if (outcome === 'match' && controlDigest !== candidateDigest) {
    throw new TypeError('matching observations require equal projection digests');
  }
  if (outcome === 'mismatch' && controlDigest === candidateDigest) {
    throw new TypeError('mismatching observations require different projection digests');
  }
  const mismatchCode = ['match', 'not_applicable'].includes(outcome)
    ? null
    : identifier(input.mismatchCode, 'mismatchCode');
  const criticalFailureCount = Number(input.criticalFailureCount);
  if (!Number.isSafeInteger(criticalFailureCount) || criticalFailureCount < 0) {
    throw new TypeError('criticalFailureCount must be a non-negative integer');
  }
  const stage = requiredString(input.stage, 'stage', 32);
  if (!STAGES.includes(stage)) throw new TypeError('unknown authority evidence stage: ' + stage);
  const observedAt = iso(input.observedAt || new Date(now()).toISOString(), 'observedAt');
  const latestExpiry = Date.parse(observedAt) + RETENTION_MS;
  const requestedExpiry = input.expiresAt ? Date.parse(iso(input.expiresAt, 'expiresAt')) : latestExpiry;
  const expiresAt = new Date(Math.min(latestExpiry, requestedExpiry)).toISOString();
  if (Date.parse(expiresAt) <= Date.parse(observedAt)) throw new TypeError('expiresAt must be after observedAt');
  return Object.freeze({
    observationId,
    episodeId,
    sessionId,
    viewerKeyDigest,
    authority,
    scenarioClass,
    eventType,
    controlContract,
    candidateContract,
    candidateBuildSha,
    controlDigest,
    candidateDigest,
    comparisonDisposition,
    outcome,
    mismatchCode,
    criticalFailureCount,
    stage,
    observedAt,
    expiresAt,
  });
}

function uniqueEpisodes(rows, stage) {
  return new Set(rows
    .filter((row) => row.stage === stage && row.comparisonDisposition !== 'not_applicable')
    .map((row) => row.episodeId)).size;
}

function computeAuthorityReadiness(observations = [], {
  authority,
  candidateContract,
  candidateBuildSha,
  requiredScenarioClasses = scenarioClassesFor(authority),
  requiredCandidateEpisodes = 30,
  requiredRollbackEpisodes = 5,
  requiredPostDeletionEpisodes = 30,
  minimumScenarioEpisodes = 3,
  now = Date.now(),
} = {}) {
  const exactBuild = String(candidateBuildSha || '').toLowerCase();
  const activeAuthorityRows = observations.filter((row) => (
    row
    && row.authority === authority
    && Date.parse(row.expiresAt) > now
  ));
  const contractRows = activeAuthorityRows.filter((row) => row.candidateContract === candidateContract);
  const rows = contractRows.filter((row) => row.candidateBuildSha === exactBuild);
  const ignoredBuildRows = contractRows.length - rows.length;
  const qualifyingCandidateRows = rows.filter((row) => (
    row.stage === 'candidate' && row.comparisonDisposition !== 'not_applicable'
  ));
  const scenarioCounts = {};
  for (const scenarioClass of requiredScenarioClasses) scenarioCounts[scenarioClass] = 0;
  for (const row of qualifyingCandidateRows) {
    if (Object.hasOwn(scenarioCounts, row.scenarioClass)) scenarioCounts[row.scenarioClass] += 1;
  }
  const missingScenarioClasses = requiredScenarioClasses.filter(
    (scenarioClass) => scenarioCounts[scenarioClass] < minimumScenarioEpisodes,
  );
  const candidateEpisodes = uniqueEpisodes(rows, 'candidate');
  const rollbackEpisodes = uniqueEpisodes(rows, 'rollback');
  const postDeletionEpisodes = uniqueEpisodes(rows, 'post-deletion');
  const mismatches = rows.filter((row) => row.outcome === 'mismatch').length;
  const incomplete = rows.filter((row) => row.comparisonDisposition === 'incomplete').length;
  const notApplicable = rows.filter((row) => row.comparisonDisposition === 'not_applicable').length;
  const criticalFailures = rows.reduce(
    (sum, row) => sum + Math.max(0, Number(row.criticalFailureCount) || 0),
    0,
  );
  const reasons = [];
  if (candidateEpisodes < requiredCandidateEpisodes) reasons.push('insufficient_candidate_episodes');
  if (rollbackEpisodes < requiredRollbackEpisodes) reasons.push('insufficient_rollback_episodes');
  if (postDeletionEpisodes < requiredPostDeletionEpisodes) reasons.push('insufficient_post_deletion_episodes');
  if (missingScenarioClasses.length) reasons.push('missing_scenario_classes');
  if (mismatches > 0) reasons.push('mismatches_present');
  if (incomplete > 0) reasons.push('incomplete_present');
  if (criticalFailures > 0) reasons.push('critical_failures_present');
  const timestamps = rows.map((row) => Date.parse(row.observedAt)).filter(Number.isFinite).sort((a, b) => a - b);
  return Object.freeze({
    authority,
    candidateContract,
    candidateBuildSha: exactBuild,
    ready: reasons.length === 0,
    candidateEpisodes,
    requiredCandidateEpisodes,
    rollbackEpisodes,
    requiredRollbackEpisodes,
    postDeletionEpisodes,
    requiredPostDeletionEpisodes,
    scenarioCounts: Object.freeze({ ...scenarioCounts }),
    missingScenarioClasses: Object.freeze([...missingScenarioClasses]),
    mismatches,
    incomplete,
    notApplicable,
    criticalFailures,
    ignoredBuildRows,
    firstObservedAt: timestamps.length ? new Date(timestamps[0]).toISOString() : null,
    lastObservedAt: timestamps.length ? new Date(timestamps[timestamps.length - 1]).toISOString() : null,
    reasons: Object.freeze(reasons),
  });
}

function readAuthorityReadinessFromDb(db, {
  candidateBuildSha,
  candidateContracts,
  now = Date.now(),
  maxRowsPerAuthority = 2000,
} = {}) {
  const build = requiredString(candidateBuildSha, 'candidateBuildSha', 40).toLowerCase();
  if (!GIT_SHA_RE.test(build)) {
    throw new TypeError('candidateBuildSha must be a 40-character git commit');
  }
  if (!candidateContracts || typeof candidateContracts !== 'object' || Array.isArray(candidateContracts)) {
    throw new TypeError('candidateContracts are required');
  }
  const rowCap = Math.max(1, Math.min(10000, Number(maxRowsPerAuthority) || 2000));
  const authorities = {};
  for (const [authority, rawContract] of Object.entries(candidateContracts)) {
    if (!AUTHORITIES.includes(authority)) {
      throw new TypeError('unknown SessionRuntime authority: ' + authority);
    }
    const candidateContract = identifier(rawContract, 'candidateContract');
    let rows = [];
    try {
      rows = db.prepare(
        'SELECT * FROM session_runtime_authority_observations ' +
        'WHERE authority = ? AND candidate_contract = ? ' +
        'ORDER BY observed_at ASC, rowid ASC LIMIT ?',
      ).all(authority, candidateContract, rowCap).map(rowToObservation);
    } catch (error) {
      if (!/no such table/i.test(String(error?.message || ''))) throw error;
    }
    authorities[authority] = computeAuthorityReadiness(rows, {
      authority,
      candidateContract,
      candidateBuildSha: build,
      now,
    });
  }
  return Object.freeze({
    schemaVersion: 1,
    qualifiable: true,
    candidateBuildSha: build,
    authorities: Object.freeze(authorities),
  });
}

function rowToObservation(row) {
  return Object.freeze({
    observationId: row.observation_id,
    episodeId: row.episode_id,
    sessionId: row.session_id,
    viewerKeyDigest: row.viewer_key_digest,
    authority: row.authority,
    scenarioClass: row.scenario_class,
    eventType: row.event_type,
    sequence: Number(row.sequence),
    controlContract: row.control_contract,
    candidateContract: row.candidate_contract,
    candidateBuildSha: row.candidate_build_sha,
    controlDigest: row.control_digest,
    candidateDigest: row.candidate_digest,
    comparisonDisposition: row.comparison_disposition,
    outcome: row.outcome,
    mismatchCode: row.mismatch_code,
    criticalFailureCount: Number(row.critical_failure_count),
    stage: row.stage,
    observedAt: row.observed_at,
    expiresAt: row.expires_at,
  });
}

function sameObservation(existing, observation) {
  const { sequence: _sequence, ...persisted } = existing;
  return JSON.stringify(persisted) === JSON.stringify(observation);
}

function createAuthorityEvidenceStore({
  db,
  idFactory = randomUUID,
  now = Date.now,
  maxRowsPerAuthority = 2000,
  requiredScenarioClassesByAuthority = REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY,
} = {}) {
  ensureSessionRuntimeAuthorityEvidenceSchema(db);
  const rowCap = Math.max(1, Math.min(10000, Number(maxRowsPerAuthority) || 2000));
  const getById = db.prepare(
    'SELECT * FROM session_runtime_authority_observations WHERE observation_id = ?',
  );
  const nextSequence = db.prepare(
    'SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence ' +
    'FROM session_runtime_authority_observations ' +
    'WHERE session_id = ? AND authority = ? AND candidate_build_sha = ?',
  );
  const insert = db.prepare(
    'INSERT INTO session_runtime_authority_observations (' +
      'observation_id, episode_id, session_id, viewer_key_digest, authority, scenario_class, ' +
      'event_type, sequence, control_contract, candidate_contract, candidate_build_sha, ' +
      'control_digest, candidate_digest, comparison_disposition, outcome, mismatch_code, ' +
      'critical_failure_count, stage, observed_at, expires_at' +
    ') VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const trimAuthority = db.prepare(
    'DELETE FROM session_runtime_authority_observations WHERE observation_id IN (' +
      'SELECT observation_id FROM session_runtime_authority_observations ' +
      'WHERE authority = ? ORDER BY observed_at ASC, rowid ASC LIMIT (' +
        'SELECT MAX(0, COUNT(*) - ?) FROM session_runtime_authority_observations WHERE authority = ?' +
      ')' +
    ')',
  );
  const appendTransaction = db.transaction((input) => {
    const observation = normalizeAuthorityObservation(input, {
      idFactory,
      now,
      requiredScenarioClassesByAuthority,
    });
    const prior = getById.get(observation.observationId);
    if (prior) {
      const existing = rowToObservation(prior);
      if (!sameObservation(existing, observation)) {
        const error = new Error(
          'SessionRuntime authority evidence id conflict: ' + observation.observationId,
        );
        error.code = 'SESSION_RUNTIME_AUTHORITY_EVIDENCE_CONFLICT';
        throw error;
      }
      return Object.freeze({ inserted: false, observation: existing });
    }
    const sequence = Number(nextSequence.get(
      observation.sessionId,
      observation.authority,
      observation.candidateBuildSha,
    ).sequence);
    insert.run(
      observation.observationId,
      observation.episodeId,
      observation.sessionId,
      observation.viewerKeyDigest,
      observation.authority,
      observation.scenarioClass,
      observation.eventType,
      sequence,
      observation.controlContract,
      observation.candidateContract,
      observation.candidateBuildSha,
      observation.controlDigest,
      observation.candidateDigest,
      observation.comparisonDisposition,
      observation.outcome,
      observation.mismatchCode,
      observation.criticalFailureCount,
      observation.stage,
      observation.observedAt,
      observation.expiresAt,
    );
    trimAuthority.run(observation.authority, rowCap, observation.authority);
    return Object.freeze({
      inserted: true,
      observation: Object.freeze({ ...observation, sequence }),
    });
  });

  function append(input) {
    return appendTransaction(input);
  }

  function list({ authority, candidateContract, candidateBuildSha } = {}) {
    const normalizedAuthority = requiredString(authority, 'authority', 64);
    const normalizedContract = identifier(candidateContract, 'candidateContract');
    const normalizedBuild = requiredString(candidateBuildSha, 'candidateBuildSha', 40).toLowerCase();
    if (!GIT_SHA_RE.test(normalizedBuild)) {
      throw new TypeError('candidateBuildSha must be a 40-character git commit');
    }
    return Object.freeze(db.prepare(
      'SELECT * FROM session_runtime_authority_observations ' +
      'WHERE authority = ? AND candidate_contract = ? AND candidate_build_sha = ? ' +
      'ORDER BY observed_at ASC, rowid ASC LIMIT ?',
    ).all(normalizedAuthority, normalizedContract, normalizedBuild, rowCap).map(rowToObservation));
  }

  function readiness(options = {}) {
    const normalizedAuthority = requiredString(options.authority, 'authority', 64);
    const normalizedContract = identifier(options.candidateContract, 'candidateContract');
    const rows = db.prepare(
      'SELECT * FROM session_runtime_authority_observations ' +
      'WHERE authority = ? AND candidate_contract = ? ' +
      'ORDER BY observed_at ASC, rowid ASC LIMIT ?',
    ).all(normalizedAuthority, normalizedContract, rowCap).map(rowToObservation);
    return computeAuthorityReadiness(rows, {
      ...options,
      requiredScenarioClasses: options.requiredScenarioClasses
        || scenarioClassesFor(options.authority, requiredScenarioClassesByAuthority),
      now: Number.isFinite(options.now) ? options.now : now(),
    });
  }

  function prune({ at = now() } = {}) {
    const expired = db.prepare(
      'DELETE FROM session_runtime_authority_observations WHERE expires_at <= ?',
    ).run(new Date(at).toISOString()).changes;
    let capped = 0;
    for (const authority of AUTHORITIES) {
      capped += trimAuthority.run(authority, rowCap, authority).changes;
    }
    const remaining = Number(db.prepare(
      'SELECT COUNT(*) AS n FROM session_runtime_authority_observations',
    ).get().n);
    return Object.freeze({ expired, capped, remaining });
  }

  return Object.freeze({ append, list, prune, readiness });
}

function sharedStore(db) {
  let store = storesByDb.get(db);
  if (!store) {
    store = createAuthorityEvidenceStore({ db });
    storesByDb.set(db, store);
  }
  return store;
}

function runSessionRuntimeAuthorityOperation(db, operation, payload = {}) {
  const store = sharedStore(db);
  if (operation === 'append') return store.append(payload.observation || {});
  if (operation === 'list') return store.list(payload.options || {});
  if (operation === 'readiness') return store.readiness(payload.options || {});
  if (operation === 'prune') return store.prune(payload.options || {});
  throw new Error('unknown SessionRuntime authority operation: ' + String(operation || 'missing'));
}

module.exports = {
  AUTHORITIES,
  COMPARISON_DISPOSITIONS,
  OUTCOMES,
  REQUIRED_SCENARIO_CLASSES_BY_AUTHORITY,
  RETENTION_MS,
  STAGES,
  computeAuthorityReadiness,
  createAuthorityEvidenceStore,
  normalizeAuthorityObservation,
  readAuthorityReadinessFromDb,
  runSessionRuntimeAuthorityOperation,
};
