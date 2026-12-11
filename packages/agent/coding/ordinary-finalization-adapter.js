'use strict';

const { createFinalizationResult } = require('../runtime/finalization-result');
const { stableDigest } = require('../runtime/stable-digest');
const { ProofPolicy, ProofPolicyOrigin, RequirementStatus, parseObjectiveContract } = require('./goal/objective-contract');
const { toolResultSucceeded } = require('./acceptance-contract');

const READ_TOOLS = new Set(['read_file', 'get_file', 'view_file', 'search_files', 'search_code', 'list_files', 'glob', 'grep', 'find', 'view_image']);

function toolCallId(value = {}) {
  return String(value?.toolCallId || value?.id || value?.tool_call_id || '').trim();
}

function toolName(value = {}) {
  return String(value?.name || value?.tool || '').trim();
}

function toolFacts(log = []) {
  const facts = [];
  for (const turn of (Array.isArray(log) ? log : [])) {
    const calls = Array.isArray(turn?.toolCalls) ? turn.toolCalls : [];
    const results = Array.isArray(turn?.toolResults) ? turn.toolResults : [];
    const hasResultIds = results.some((result) => toolCallId(result));
    calls.forEach((call, index) => {
      const callId = toolCallId(call);
      const candidates = hasResultIds
        ? (callId ? results.filter((result) => toolCallId(result) === callId) : [])
        : [results[index]];
      const result = candidates.length === 1
        && candidates[0]
        && typeof candidates[0] === 'object'
        && !Array.isArray(candidates[0])
        && toolName(candidates[0]) === toolName(call)
        ? candidates[0]
        : null;
      facts.push({
        name: toolName(call),
        ok: Boolean(result) && toolResultSucceeded(result),
      });
    });
  }
  return facts;
}

function workspaceRevision(result = {}) {
  const candidates = [
    result.finalization?.verification?.evidence?.workspaceRevision,
    result.finalization?.verification?.workspaceRevision,
    result.verification?.workspaceRevision,
  ];
  return candidates.find((value) => Number.isSafeInteger(value) && value >= 0) ?? 0;
}

function hasVerifiedExternalAction(result = {}) {
  const actions = Array.isArray(result.externalActionLedger?.actions)
    ? result.externalActionLedger.actions : [];
  return actions.some((action) => action?.status === 'executed'
    && action?.verification?.state === 'verified'
    && action?.verification?.evidence?.kind === 'external_action_read_back');
}

function createOrdinaryFinalizationResult({ runId, objectiveContract, result = {}, outcome = {}, summary = '' } = {}) {
  const contract = parseObjectiveContract(objectiveContract);
  const revision = workspaceRevision(result);
  const changedFiles = [...new Set(outcome.changedFiles || result.changedFiles || [])].map(String).sort();
  const facts = toolFacts(result.log);
  const attemptedRead = facts.some((fact) => READ_TOOLS.has(fact.name) || fact.name.startsWith('mcp__'));
  const successfulRead = facts.some((fact) => fact.ok && (READ_TOOLS.has(fact.name) || fact.name.startsWith('mcp__')));
  const verifiedExternalAction = hasVerifiedExternalAction(result);
  // Historical/default artifact contracts can represent ordinary questions.
  // Answer-only adaptation preserves that compatibility while explicit artifact
  // criteria continue to require changed files. Runner outcome handling remains
  // in the existing typed finalizer below.
  const answerOnlyRun = outcome.success === true
    && outcome.hasAnswer === true
    && changedFiles.length === 0
    && String(outcome.status || '').toLowerCase() !== 'blocked';
  const canAdaptArtifact = (item) => item.proofPolicy === ProofPolicy.ARTIFACT
    && (!Object.hasOwn(item, 'proofPolicyOrigin') || item.proofPolicyOrigin === ProofPolicyOrigin.LEGACY_DEFAULT);
  const requirementProofPolicyOrigins = contract.requirements
    .filter((item) => Object.hasOwn(item, 'proofPolicyOrigin'))
    .map(({ requirementId, proofPolicyOrigin }) => ({ requirementId, proofPolicyOrigin }));
  const gradedContract = answerOnlyRun && contract.requirements.some(canAdaptArtifact)
    ? parseObjectiveContract({
      ...contract,
      requirements: contract.requirements.map((item) => (
        canAdaptArtifact(item) ? { ...item, proofPolicy: ProofPolicy.READ_EVIDENCE } : item
      )),
    })
    : contract;
  const requirements = gradedContract.requirements.filter((item) => item.status === RequirementStatus.CURRENT);
  const evidenceRefs = [];
  const claimResults = requirements.map((requirement) => {
    const satisfied = {
      [ProofPolicy.ARTIFACT]: changedFiles.length > 0,
      [ProofPolicy.EXTERNAL_ACTION]: verifiedExternalAction,
      [ProofPolicy.RUNTIME_CHECK]: outcome.verified === true,
      [ProofPolicy.READ_EVIDENCE]: successfulRead || (!attemptedRead && outcome.hasAnswer === true),
      [ProofPolicy.EXPLICIT_USER_ACK]: false,
    }[requirement.proofPolicy] === true;
    const evidenceId = `evidence_${stableDigest({ runId, requirementId: requirement.requirementId, revision }).slice(0, 24)}`;
    if (satisfied) {
      evidenceRefs.push({
        evidenceId,
        kind: requirement.proofPolicy,
        authority: 'authoritative',
        result: requirement.proofPolicy === ProofPolicy.RUNTIME_CHECK ? 'passed' : 'observed',
        workspaceRevision: revision,
        requirementIds: [requirement.requirementId],
        digest: stableDigest({
          runId, requirementId: requirement.requirementId, changedFiles,
          successfulRead, verifiedExternalAction, hasAnswer: outcome.hasAnswer === true,
        }),
        transcriptRef: `transcript:${runId}#${evidenceId}`,
      });
    }
    return {
      requirementId: requirement.requirementId,
      proofPolicy: requirement.proofPolicy,
      verdict: satisfied ? 'satisfied' : 'unsatisfied',
      reason: satisfied ? 'authoritative_current_evidence' : 'missing_current_authoritative_evidence',
      evidenceIds: satisfied ? [evidenceId] : [],
    };
  });
  const remainingWork = requirements.filter((_, index) => claimResults[index].verdict !== 'satisfied').map((item) => item.text);
  const status = String(outcome.status || '').toLowerCase();
  const verdict = ['canceled', 'cancelled', 'interrupted'].includes(status)
    ? 'canceled'
    : (outcome.success === false && status !== 'blocked' ? 'failed'
      : (outcome.success === true && remainingWork.length === 0 ? 'committed' : 'blocked'));
  if (verdict === 'blocked' && remainingWork.length === 0) remainingWork.push(outcome.reason || 'complete the remaining objective work');
  return createFinalizationResult({
    runId, verdict, summary: summary || outcome.failureDetail || outcome.reason || '',
    changedFiles, verification: result.finalization?.verification || null,
    objectiveContract: gradedContract, workspaceRevision: revision, claimResults, evidenceRefs, remainingWork,
    error: verdict === 'failed' ? new Error(outcome.failureDetail || outcome.reason || 'agent run failed') : null,
    metadata: { source: 'ordinary_coding_controller', legacyStatus: String(outcome.status || ''),
      ...(gradedContract !== contract ? { answerOnlyRun: true } : {}),
      ...(requirementProofPolicyOrigins.length ? { requirementProofPolicyOrigins } : {}) },
  });
}

module.exports = { createOrdinaryFinalizationResult, hasVerifiedExternalAction };
