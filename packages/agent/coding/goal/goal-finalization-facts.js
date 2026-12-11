'use strict';

const { collectFinalizationFacts } = require('../finalization-service');

async function collectGoalFinalizationFacts({
  cwd = process.cwd(), contract = {}, attempt = {}, artifactManifest = null, revision = 0,
} = {}, { collectFinalizationFactsImpl = collectFinalizationFacts } = {}) {
  const changedFiles = Array.isArray(attempt.changedFiles) ? attempt.changedFiles.filter(Boolean) : [];
  const wait = attempt.waitState;
  const requestId = typeof wait?.requestId === 'string' && wait.requestId.trim() ? wait.requestId.trim() : null;
  const pendingApprovalIds = wait?.kind === 'approval' && requestId ? [requestId] : [];
  const pendingUserInputIds = wait?.kind === 'input' && requestId ? [requestId] : [];
  let report;
  try {
    report = await collectFinalizationFactsImpl({
      cwd,
      changedFiles,
      agentOwnedFiles: changedFiles,
      artifactManifest,
      config: { require_changes: contract.mode !== 'read_only', review: false },
      reviewPolicy: 'off',
      commitPolicy: 'never',
      verificationRunner: async ({ verificationApplicability }) => verificationApplicability?.required === false
        ? { required: false, status: 'not_run', reason: 'not_required', planId: 'goal_facts', workspaceRevision: revision, checks: [] }
        : { required: true, status: 'not_run', reason: 'no_safe_verifier', planId: 'goal_facts', workspaceRevision: revision, checks: [] },
    });
  } catch {
    report = null;
  }
  const gate = (name) => report?.gates?.find((candidate) => candidate.name === name) || null;
  const acceptance = gate('acceptance');
  const ownership = gate('ownership');
  const review = gate('review');
  return {
    acceptanceValidators: { passed: acceptance?.pass === true },
    ownershipGate: { passed: ownership?.pass === true },
    reviewGate: { required: review == null || review.notApplicable !== true, passed: review?.pass === true },
    pendingApprovalIds,
    pendingUserInputIds,
  };
}

module.exports = { collectGoalFinalizationFacts };
