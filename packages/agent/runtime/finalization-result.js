'use strict';

const { ProofPolicy, RequirementStatus, parseObjectiveContract } = require('../coding/goal/objective-contract');

const FINALIZATION_VERDICTS = Object.freeze(['committed', 'failed', 'canceled', 'blocked']);
const CLAIM_VERDICTS = Object.freeze(['satisfied', 'unsatisfied']);
const EVIDENCE_RESULTS = new Set(['passed', 'failed', 'observed']);
const authenticResults = new WeakSet();

function requiredString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a non-empty string`);
  return value.trim();
}

function nonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${label} must be a non-negative integer`);
  return value;
}

function clone(value, label = 'value', seen = new Set()) {
  if (value == null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label} must contain finite numbers`);
    return value;
  }
  if (typeof value !== 'object' || seen.has(value)) throw new TypeError(`${label} must be serializable without cycles`);
  seen.add(value);
  const output = Array.isArray(value) ? value.map((item, index) => clone(item, `${label}[${index}]`, seen)) : {};
  if (!Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new TypeError(`${label} must contain plain objects`);
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new TypeError(`${label} contains unsafe key: ${key}`);
      output[key] = clone(item, `${label}.${key}`, seen);
    }
  }
  seen.delete(value);
  return output;
}

function freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const item of Object.values(value)) freeze(item);
  return Object.freeze(value);
}

function stringList(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  return [...new Set(value.map((item, index) => requiredString(item, `${label}[${index}]`)))];
}

function normalizeEvidenceRef(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`evidenceRefs[${index}] must be an object`);
  const digest = requiredString(raw.digest, `evidenceRefs[${index}].digest`);
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new TypeError(`evidenceRefs[${index}].digest must be sha256`);
  if (!Object.values(ProofPolicy).includes(raw.kind)) throw new TypeError(`unknown evidence proof kind: ${String(raw.kind)}`);
  if (!EVIDENCE_RESULTS.has(raw.result)) throw new TypeError(`unknown evidence result: ${String(raw.result)}`);
  if (raw.authority !== 'authoritative') throw new TypeError(`evidenceRefs[${index}] must be authoritative`);
  return {
    evidenceId: requiredString(raw.evidenceId, `evidenceRefs[${index}].evidenceId`),
    kind: raw.kind,
    authority: raw.authority,
    result: raw.result,
    workspaceRevision: nonNegativeInteger(raw.workspaceRevision, `evidenceRefs[${index}].workspaceRevision`),
    requirementIds: stringList(raw.requirementIds, `evidenceRefs[${index}].requirementIds`),
    digest,
    transcriptRef: requiredString(raw.transcriptRef, `evidenceRefs[${index}].transcriptRef`),
  };
}

function normalizeClaim(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError(`claimResults[${index}] must be an object`);
  if (!Object.values(ProofPolicy).includes(raw.proofPolicy)) throw new TypeError(`unknown claim proof policy: ${String(raw.proofPolicy)}`);
  if (!CLAIM_VERDICTS.includes(raw.verdict)) throw new TypeError(`unknown claim verdict: ${String(raw.verdict)}`);
  return {
    requirementId: requiredString(raw.requirementId, `claimResults[${index}].requirementId`),
    proofPolicy: raw.proofPolicy,
    verdict: raw.verdict,
    reason: requiredString(raw.reason, `claimResults[${index}].reason`),
    evidenceIds: stringList(raw.evidenceIds || [], `claimResults[${index}].evidenceIds`),
  };
}

function evidenceIsPositive(policy, result) {
  if (policy === ProofPolicy.RUNTIME_CHECK) return result === 'passed';
  if (policy === ProofPolicy.EXPLICIT_USER_ACK) return result === 'observed';
  return result === 'passed' || result === 'observed';
}

function validateCommitted({ contract, workspaceRevision, claimResults, evidenceRefs }) {
  if (!contract) throw new TypeError('committed finalization requires objectiveContract');
  if (contract.residualText.length) throw new TypeError('committed finalization cannot leave residual objective text');
  const current = contract.requirements.filter((requirement) => requirement.status === RequirementStatus.CURRENT);
  if (current.length === 0) throw new TypeError('committed finalization requires at least one current objective requirement');
  const claims = new Map();
  for (const claim of claimResults) {
    if (claims.has(claim.requirementId)) throw new TypeError(`duplicate claim result: ${claim.requirementId}`);
    claims.set(claim.requirementId, claim);
  }
  const refs = new Map(evidenceRefs.map((ref) => [ref.evidenceId, ref]));
  if (refs.size !== evidenceRefs.length) throw new TypeError('duplicate evidence reference');
  for (const requirement of current) {
    const claim = claims.get(requirement.requirementId);
    if (!claim) throw new TypeError(`committed finalization missing claim for ${requirement.requirementId}`);
    if (claim.proofPolicy !== requirement.proofPolicy) throw new TypeError(`claim proof policy mismatch for ${requirement.requirementId}`);
    if (claim.verdict !== 'satisfied') throw new TypeError(`committed finalization has unsatisfied claim ${requirement.requirementId}`);
    if (!claim.evidenceIds.length) throw new TypeError(`committed finalization requires evidence for ${requirement.requirementId}`);
    for (const evidenceId of claim.evidenceIds) {
      const ref = refs.get(evidenceId);
      if (!ref) throw new TypeError(`claim references unknown evidence: ${evidenceId}`);
      if (ref.workspaceRevision !== workspaceRevision) throw new TypeError(`evidence ${evidenceId} is not from the current workspace revision`);
      if (!ref.requirementIds.includes(requirement.requirementId) || ref.kind !== requirement.proofPolicy) {
        throw new TypeError(`evidence ${evidenceId} is not bound to ${requirement.requirementId}`);
      }
      if (!evidenceIsPositive(requirement.proofPolicy, ref.result)) {
        throw new TypeError(`claim ${requirement.requirementId} lacks positive evidence`);
      }
    }
  }
  if (claims.size !== current.length) throw new TypeError('claimResults contains non-current requirements');
}

function createFinalizationResult({
  runId,
  verdict,
  summary = '',
  changedFiles = [],
  verification = null,
  error = null,
  metadata = {},
  objectiveContract = null,
  workspaceRevision = null,
  claimResults = [],
  evidenceRefs = [],
  remainingWork = [],
} = {}) {
  if (!runId) throw new Error('finalization runId is required');
  if (!FINALIZATION_VERDICTS.includes(verdict)) throw new Error(`invalid finalization verdict: ${verdict}`);
  const contract = objectiveContract == null ? null : parseObjectiveContract(objectiveContract);
  const claims = (claimResults || []).map(normalizeClaim);
  const refs = (evidenceRefs || []).map(normalizeEvidenceRef);
  const remaining = stringList(remainingWork || [], 'remainingWork');
  const revision = workspaceRevision == null ? null : nonNegativeInteger(workspaceRevision, 'workspaceRevision');
  if (verdict === 'committed') {
    if (!contract) throw new TypeError('committed finalization requires objectiveContract');
    if (revision == null) throw new TypeError('committed finalization requires workspaceRevision');
    validateCommitted({ contract, workspaceRevision: revision, claimResults: claims, evidenceRefs: refs });
  }
  if (verdict === 'blocked' && remaining.length === 0) throw new TypeError('blocked finalization requires remainingWork');
  const result = freeze({
    schemaVersion: 2,
    runId: String(runId),
    verdict,
    summary: String(summary || ''),
    objective: contract ? {
      contractVersion: contract.contractVersion,
      objectiveHash: contract.objectiveHash,
      mode: contract.mode,
    } : null,
    workspaceRevision: revision,
    changedFiles: [...new Set(changedFiles.map(String))],
    verification: verification ? clone(verification, 'verification') : null,
    claimResults: claims,
    evidenceRefs: refs,
    remainingWork: remaining,
    error: error ? { code: error.code || null, message: error.message || String(error) } : null,
    metadata: clone(metadata, 'metadata'),
  });
  authenticResults.add(result);
  return result;
}

function isAuthenticFinalizationResult(value) {
  return Boolean(value && authenticResults.has(value));
}

function projectFinalizationResultV1(result) {
  if (!result || result.schemaVersion !== 2) throw new TypeError('v1 projection requires FinalizationResult v2');
  return freeze({
    schemaVersion: 1,
    runId: result.runId,
    verdict: result.verdict,
    summary: result.summary,
    changedFiles: [...result.changedFiles],
    verification: result.verification == null ? null : clone(result.verification, 'verification'),
    error: result.error == null ? null : { ...result.error },
    metadata: { ...result.metadata },
  });
}

function createLegacyFinalizationProjection({
  runId, verdict, summary = '', changedFiles = [], verification = null, error = null, metadata = {},
} = {}) {
  if (!runId) throw new Error('finalization runId is required');
  if (!FINALIZATION_VERDICTS.includes(verdict)) throw new Error(`invalid finalization verdict: ${verdict}`);
  return freeze({
    schemaVersion: 1,
    runId: String(runId),
    verdict,
    summary: String(summary || ''),
    changedFiles: [...new Set(changedFiles.map(String))],
    verification: verification ? clone(verification, 'verification') : null,
    error: error ? { code: error.code || null, message: error.message || String(error) } : null,
    metadata: clone(metadata, 'metadata'),
  });
}

module.exports = {
  CLAIM_VERDICTS,
  FINALIZATION_VERDICTS,
  createFinalizationResult,
  createLegacyFinalizationProjection,
  isAuthenticFinalizationResult,
  projectFinalizationResultV1,
};
