'use strict';

const crypto = require('crypto');
const {
  getProviderInteractionContext,
  inputDigest,
  validateProviderInteraction,
} = require('./approval-admission');
const SCHEMA_VERSION = 1;
const DEFAULT_TTL_MS = 2_000;
const MAX_TTL_MS = 8_000;
const MAX_FUTURE_SKEW_MS = 250;
const EVIDENCE_SOURCES = new Set(['live_pty', 'provider_native']);
const RESCUE_STATE = Object.freeze({
  NO_CANDIDATE: 'NO_CANDIDATE',
  CANDIDATE_ONLY: 'CANDIDATE_ONLY',
  REVALIDATING: 'REVALIDATING',
  VERIFIED_PENDING: 'VERIFIED_PENDING',
  WRITE_IN_FLIGHT: 'WRITE_IN_FLIGHT',
  RESOLVED: 'RESOLVED',
  LOCKED_UNVERIFIED: 'LOCKED_UNVERIFIED',
});

const CANDIDATE_INPUT_FIELDS = new Set([
  'sessionId', 'providerId', 'resumeGeneration', 'processGeneration',
  'activationEpoch', 'outputGeneration', 'recoveredFrameSeq', 'nowMs', 'interaction',
]);
const EVIDENCE_INPUT_FIELDS = new Set([
  'sessionId', 'providerId', 'resumeGeneration', 'processGeneration',
  'activationEpoch', 'outputGeneration', 'recoveredFrameSeq', 'nowMs', 'interaction',
  'evidenceSource', 'ttlMs',
]);
const CANDIDATE_FIELDS = new Set([
  'schemaVersion', 'sessionIdHash', 'resumeGeneration', 'processGeneration',
  'providerId', 'promptKind', 'promptFingerprint', 'optionShapeDigest',
  'recoveredFrameSeq', 'observedAtMs', 'authority',
]);
const EVIDENCE_FIELDS = new Set([
  'schemaVersion', 'sessionIdHash', 'resumeGeneration', 'processGeneration',
  'activationEpoch', 'outputGeneration', 'providerId', 'promptKind',
  'promptFingerprint', 'optionShapeDigest', 'liveFrameSeq', 'evidenceSource',
  'observedAtMs', 'expiresAtMs',
]);

const candidateInteractions = new WeakMap();
const evidenceInteractions = new WeakMap();

function _fail(code, detail) {
  const error = new TypeError(code);
  error.code = code;
  error.detail = detail;
  throw error;
}

function _hasOnlyKeys(value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    return Reflect.ownKeys(value).every((key) => typeof key === 'string' && allowed.has(key));
  } catch {
    return false;
  }
}

function _positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function _nonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : -1;
}

function _hash(value, length = 32) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, length);
}

function _interactionDetails(interaction, expectedProviderId, errorCode) {
  const validation = validateProviderInteraction(interaction);
  const context = getProviderInteractionContext(interaction);
  if (!validation.valid || interaction?.kind !== 'approval' || interaction?.confidence !== 'exact'
      || interaction.providerId !== expectedProviderId || !context) {
    _fail(errorCode, 'provider_interaction_invalid');
  }
  const options = interaction.approval?.options;
  if (!Array.isArray(options) || options.length < 1 || options.length > 8) {
    _fail(errorCode, 'option_shape_invalid');
  }
  const optionShapeDigest = _hash(JSON.stringify(options.map((option) => ({
    scope: option.scope,
    labelCode: option.labelCode,
    inputDigest: inputDigest(option.input),
  }))));
  const promptKind = interaction.approval.actionKind === 'network'
    ? 'approval.network_access'
    : `approval.${interaction.approval.actionKind || 'other'}`;
  return { optionShapeDigest, promptKind };
}

function _commonInput(input, allowed, errorCode) {
  if (!_hasOnlyKeys(input, allowed)) _fail(errorCode, 'unknown_field');
  if (typeof input.sessionId !== 'string' || !input.sessionId || input.sessionId.length > 200) {
    _fail(errorCode, 'session_invalid');
  }
  if (typeof input.providerId !== 'string' || !/^[a-z0-9-]{1,40}$/.test(input.providerId)) {
    _fail(errorCode, 'provider_invalid');
  }
  const resumeGeneration = _positiveInt(input.resumeGeneration);
  const processGeneration = _positiveInt(input.processGeneration);
  const activationEpoch = _nonNegativeInt(input.activationEpoch);
  const outputGeneration = _nonNegativeInt(input.outputGeneration);
  const nowMs = _positiveInt(input.nowMs);
  if (!resumeGeneration || !processGeneration || activationEpoch < 0
      || outputGeneration < 0 || !nowMs) {
    _fail(errorCode, 'generation_invalid');
  }
  return {
    sessionIdHash: _hash(input.sessionId, 16),
    resumeGeneration,
    processGeneration,
    activationEpoch,
    outputGeneration,
    observedAtMs: nowMs,
  };
}

function createRecoveredPromptCandidate(input = {}) {
  const code = 'RECOVERED_PROMPT_CANDIDATE_INVALID';
  const common = _commonInput(input, CANDIDATE_INPUT_FIELDS, code);
  const recoveredFrameSeq = _nonNegativeInt(input.recoveredFrameSeq);
  if (recoveredFrameSeq < 0) _fail(code, 'frame_invalid');
  const details = _interactionDetails(input.interaction, input.providerId, code);
  const candidate = Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    sessionIdHash: common.sessionIdHash,
    resumeGeneration: common.resumeGeneration,
    processGeneration: common.processGeneration,
    providerId: input.providerId,
    promptKind: details.promptKind,
    promptFingerprint: input.interaction.promptId,
    optionShapeDigest: details.optionShapeDigest,
    recoveredFrameSeq,
    observedAtMs: common.observedAtMs,
    authority: 'candidate_only',
  });
  candidateInteractions.set(candidate, input.interaction);
  return candidate;
}

function createLiveProviderEvidence(input = {}) {
  const code = 'RECOVERED_PROMPT_EVIDENCE_INVALID';
  const common = _commonInput(input, EVIDENCE_INPUT_FIELDS, code);
  const liveFrameSeq = _nonNegativeInt(input.recoveredFrameSeq);
  if (liveFrameSeq < 0) _fail(code, 'frame_invalid');
  if (!EVIDENCE_SOURCES.has(input.evidenceSource)) _fail(code, 'evidence_source_invalid');
  const details = _interactionDetails(input.interaction, input.providerId, code);
  const ttlMs = input.ttlMs == null ? DEFAULT_TTL_MS : Number(input.ttlMs);
  if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > MAX_TTL_MS) {
    _fail(code, 'ttl_invalid');
  }
  const evidence = Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    sessionIdHash: common.sessionIdHash,
    resumeGeneration: common.resumeGeneration,
    processGeneration: common.processGeneration,
    activationEpoch: common.activationEpoch,
    outputGeneration: common.outputGeneration,
    providerId: input.providerId,
    promptKind: details.promptKind,
    promptFingerprint: input.interaction.promptId,
    optionShapeDigest: details.optionShapeDigest,
    liveFrameSeq,
    evidenceSource: input.evidenceSource,
    observedAtMs: common.observedAtMs,
    expiresAtMs: common.observedAtMs + ttlMs,
  });
  evidenceInteractions.set(evidence, input.interaction);
  return evidence;
}

function _validCandidate(value) {
  return _hasOnlyKeys(value, CANDIDATE_FIELDS)
    && value.schemaVersion === SCHEMA_VERSION
    && value.authority === 'candidate_only'
    && /^[a-f0-9]{16}$/.test(value.sessionIdHash || '')
    && /^[a-f0-9]{32}$/.test(value.promptFingerprint || '')
    && /^[a-f0-9]{32}$/.test(value.optionShapeDigest || '')
    && !!candidateInteractions.get(value);
}

function _validEvidence(value) {
  return _hasOnlyKeys(value, EVIDENCE_FIELDS)
    && value.schemaVersion === SCHEMA_VERSION
    && EVIDENCE_SOURCES.has(value.evidenceSource)
    && /^[a-f0-9]{16}$/.test(value.sessionIdHash || '')
    && /^[a-f0-9]{32}$/.test(value.promptFingerprint || '')
    && /^[a-f0-9]{32}$/.test(value.optionShapeDigest || '')
    && !!evidenceInteractions.get(value);
}

function _locked(reasonCode) {
  return Object.freeze({
    state: RESCUE_STATE.LOCKED_UNVERIFIED,
    reasonCode,
    interaction: null,
    interactionId: null,
  });
}

function decideRecoveredPromptRescue({ candidate, evidence = [], current = {} } = {}) {
  if (!_validCandidate(candidate)) return _locked('candidate_invalid');
  if (!Array.isArray(evidence) || evidence.length > 2) return _locked('evidence_overflow');
  const nowMs = _positiveInt(current.nowMs);
  const currentSessionHash = typeof current.sessionId === 'string' ? _hash(current.sessionId, 16) : '';
  if (!nowMs || currentSessionHash !== candidate.sessionIdHash) return _locked('session_mismatch');
  const checks = [
    ['resumeGeneration', 'stale_resume_generation'],
    ['processGeneration', 'stale_process_generation'],
  ];
  for (const [field, reason] of checks) {
    if (Number(current[field]) !== Number(candidate[field])) return _locked(reason);
  }
  if (_nonNegativeInt(current.recoveredFrameSeq) !== candidate.recoveredFrameSeq) {
    return _locked('stale_recovered_frame');
  }
  const validated = evidence.filter(_validEvidence);
  if (validated.length !== evidence.length) return _locked('live_evidence_invalid');
  if (validated.length > 1) return _locked('ambiguous_live_match');
  if (validated.length === 0) return _locked('provider_prompt_unverified');
  const live = validated[0];
  if (live.observedAtMs > nowMs + MAX_FUTURE_SKEW_MS) return _locked('live_evidence_future');
  if (live.expiresAtMs < nowMs) return _locked('live_evidence_expired');
  if (live.sessionIdHash !== candidate.sessionIdHash) return _locked('session_mismatch');
  if (live.resumeGeneration !== current.resumeGeneration) return _locked('stale_resume_generation');
  if (live.processGeneration !== current.processGeneration) return _locked('stale_process_generation');
  if (live.activationEpoch !== Number(current.activationEpoch)) return _locked('stale_activation_epoch');
  if (live.outputGeneration !== Number(current.outputGeneration)) return _locked('stale_output_generation');
  if (live.liveFrameSeq !== candidate.recoveredFrameSeq) return _locked('frame_mismatch');
  if (live.providerId !== candidate.providerId || live.providerId !== current.providerId) {
    return _locked('provider_mismatch');
  }
  if (live.promptKind !== candidate.promptKind
      || live.promptFingerprint !== candidate.promptFingerprint
      || live.optionShapeDigest !== candidate.optionShapeDigest) {
    return _locked('prompt_mismatch');
  }
  const interaction = evidenceInteractions.get(live);
  return Object.freeze({
    state: RESCUE_STATE.VERIFIED_PENDING,
    reasonCode: 'exact_live_match',
    interaction,
    interactionId: _hash(JSON.stringify({
      sessionIdHash: candidate.sessionIdHash,
      promptFingerprint: candidate.promptFingerprint,
      resumeGeneration: current.resumeGeneration,
      processGeneration: current.processGeneration,
      activationEpoch: current.activationEpoch,
      outputGeneration: current.outputGeneration,
    })),
  });
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_TTL_MS,
  MAX_TTL_MS,
  RESCUE_STATE,
  createRecoveredPromptCandidate,
  createLiveProviderEvidence,
  decideRecoveredPromptRescue,
};
