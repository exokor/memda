'use strict';

const { createFinalizationResult } = require('../runtime/finalization-result');

function finalizationRemainingWork(auditResult = null, todos = []) {
  const work = [];
  for (const item of (Array.isArray(auditResult?.unproven) ? auditResult.unproven : [])) {
    const text = String(item?.requirement?.text || item?.requirement?.content || '').trim();
    if (text) work.push(text);
  }
  for (const todo of (Array.isArray(todos) ? todos : [])) {
    const status = String(todo?.status || '').toLowerCase();
    if (status === 'completed' || status === 'done') continue;
    const text = String(todo?.content || todo?.text || '').trim();
    if (text) work.push(text);
  }
  return Object.freeze([...new Set(work)]);
}

function buildFinalizationReceipt({
  runId, report = {}, objectiveContract = null, workspaceRevision = null,
  claimResults = [], evidenceRefs = [], remainingWork = [],
} = {}) {
  const blockers = Array.isArray(report.blockers) ? report.blockers : [];
  const hardFailure = blockers.some((blocker) => ['execution', 'finalization_exception', 'finalization_error'].includes(blocker?.name));
  const verdict = report.success === true ? 'committed' : (hardFailure ? 'failed' : 'blocked');
  const unresolved = [...remainingWork, ...blockers.map((blocker) => blocker?.detail || blocker?.name).filter(Boolean)];
  if (verdict === 'blocked' && unresolved.length === 0) unresolved.push('resolve the finalization blockers and retry');
  return createFinalizationResult({
    runId, verdict,
    summary: report.summary || (verdict === 'committed' ? 'Objective proven complete.' : 'Finalization did not complete.'),
    changedFiles: report.files_changed || [], verification: report.verification || null,
    objectiveContract, workspaceRevision, claimResults, evidenceRefs, remainingWork: unresolved,
    error: verdict === 'failed' ? new Error(unresolved[0] || 'finalization failed') : null,
    metadata: { gateCount: Array.isArray(report.gates) ? report.gates.length : 0 },
  });
}

module.exports = { buildFinalizationReceipt, finalizationRemainingWork };
