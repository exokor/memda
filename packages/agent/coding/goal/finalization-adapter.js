'use strict';

const { createFinalizationResult } = require('../../runtime/finalization-result');
const { RequirementStatus, parseObjectiveContract } = require('./objective-contract');
const { GoalVerdictAction, RequirementVerdict, createAttemptResult } = require('./goal-state');

function requiredString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a non-empty string`);
  return value.trim();
}

function projectFinalizationEvidenceRefs(records = []) {
  if (!Array.isArray(records)) throw new TypeError('evidence records must be an array');
  return Object.freeze(records.filter((record) => record?.authority === 'authoritative').map((record, index) => Object.freeze({
    evidenceId: requiredString(record.evidenceId, `evidence[${index}].evidenceId`),
    kind: requiredString(record.kind, `evidence[${index}].kind`),
    authority: record.authority,
    result: requiredString(record.result, `evidence[${index}].result`),
    workspaceRevision: record.workspaceRevision,
    requirementIds: Object.freeze([...(record.requirementIds || [])]),
    digest: requiredString(record.digest, `evidence[${index}].digest`),
    transcriptRef: requiredString(record.transcriptRef, `evidence[${index}].transcriptRef`),
  })));
}

function createFinalizationFromGoalEvaluation(raw = {}, completion, { runId, summary = '' } = {}) {
  const contract = parseObjectiveContract(raw.contract);
  const currentById = new Map(contract.requirements
    .filter((requirement) => requirement.status === RequirementStatus.CURRENT)
    .map((requirement) => [requirement.requirementId, requirement]));
  const claimResults = completion.requirementVerdicts.map((claim) => ({
    requirementId: claim.requirementId,
    proofPolicy: currentById.get(claim.requirementId)?.proofPolicy,
    verdict: claim.verdict,
    reason: claim.reason,
    evidenceIds: claim.evidenceIds,
  }));
  const remainingWork = completion.requirementVerdicts
    .filter((claim) => claim.verdict !== RequirementVerdict.SATISFIED)
    .map((claim) => currentById.get(claim.requirementId)?.text || claim.requirementId);
  if (completion.blocker?.recoveryActions?.length) remainingWork.push(...completion.blocker.recoveryActions);
  if (remainingWork.length === 0 && completion.action !== GoalVerdictAction.COMPLETE) remainingWork.push(completion.reason);
  const attempt = createAttemptResult(raw.attempt);
  return createFinalizationResult({
    runId,
    verdict: completion.action === GoalVerdictAction.COMPLETE ? 'committed' : 'blocked',
    summary: summary || attempt.candidateAnswer?.text || completion.reason,
    changedFiles: attempt.changedFiles,
    verification: raw.verification || null,
    objectiveContract: contract,
    workspaceRevision: raw.revision,
    claimResults,
    evidenceRefs: projectFinalizationEvidenceRefs(raw.durableEvidence?.records || []),
    remainingWork,
    metadata: { goalVerdictAction: completion.action, goalVerdictReason: completion.reason },
  });
}

module.exports = { createFinalizationFromGoalEvaluation, projectFinalizationEvidenceRefs };
