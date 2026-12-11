'use strict';

const VERDICTS = new Set(['committed', 'blocked', 'failed', 'canceled']);

function clean(value, max = 2048) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function normalizeFinalizationResultV2(value) {
  if (!value || value.schemaVersion !== 2 || !VERDICTS.has(value.verdict)) return null;
  const remainingWork = (Array.isArray(value.remainingWork) ? value.remainingWork : [])
    .slice(0, 32).map((item) => clean(item, 512)).filter(Boolean);
  const claimResults = (Array.isArray(value.claimResults) ? value.claimResults : []).slice(0, 128).map((claim) => ({
    requirementId: clean(claim?.requirementId, 200), proofPolicy: clean(claim?.proofPolicy, 80),
    verdict: clean(claim?.verdict, 80), reason: clean(claim?.reason, 200),
    evidenceIds: (Array.isArray(claim?.evidenceIds) ? claim.evidenceIds : []).slice(0, 128).map((id) => clean(id, 200)).filter(Boolean),
  }));
  const evidenceRefs = (Array.isArray(value.evidenceRefs) ? value.evidenceRefs : []).slice(0, 128).map((ref) => ({
    evidenceId: clean(ref?.evidenceId, 200), kind: clean(ref?.kind, 80), result: clean(ref?.result, 80),
    workspaceRevision: Number.isSafeInteger(ref?.workspaceRevision) ? ref.workspaceRevision : null,
    requirementIds: (Array.isArray(ref?.requirementIds) ? ref.requirementIds : []).slice(0, 128).map((id) => clean(id, 200)).filter(Boolean),
    digest: /^[a-f0-9]{64}$/i.test(String(ref?.digest || '')) ? String(ref.digest).toLowerCase() : '',
    transcriptRef: clean(ref?.transcriptRef, 500),
  }));
  return Object.freeze({
    schemaVersion: 2,
    verdict: value.verdict,
    summary: clean(value.summary),
    objective: value.objective && typeof value.objective === 'object' ? {
      contractVersion: Number.isSafeInteger(value.objective.contractVersion) ? value.objective.contractVersion : null,
      objectiveHash: /^[a-f0-9]{64}$/i.test(String(value.objective.objectiveHash || '')) ? String(value.objective.objectiveHash).toLowerCase() : '',
      mode: clean(value.objective.mode, 80),
    } : null,
    workspaceRevision: Number.isSafeInteger(value.workspaceRevision) ? value.workspaceRevision : null,
    claimResults: Object.freeze(claimResults),
    evidenceRefs: Object.freeze(evidenceRefs),
    remainingWork: Object.freeze(remainingWork),
    error: value.error ? { code: clean(value.error.code, 160), message: clean(value.error.message) } : null,
  });
}

function finalizationTerminalFields(value, existingUnfinishedTodos = null) {
  const finalizationResult = normalizeFinalizationResultV2(value);
  if (!finalizationResult) return {};
  return {
    finalizationResult,
    ...(!existingUnfinishedTodos && finalizationResult.remainingWork.length
      ? { unfinishedTodos: finalizationResult.remainingWork.slice(0, 5) }
      : {}),
  };
}

module.exports = { finalizationTerminalFields, normalizeFinalizationResultV2 };
