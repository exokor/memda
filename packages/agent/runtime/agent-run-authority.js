'use strict';

const AUTHORITY_NAMES = Object.freeze(['run', 'sampling', 'tool', 'completion']);
const AUTHORITY_MODES = Object.freeze({
  run: 'typed-authoritative',
  sampling: 'typed-authoritative',
  tool: 'typed-authoritative',
  completion: 'typed-authoritative',
});

function agentRunMode() {
  return AUTHORITY_NAMES.every((authority) => AUTHORITY_MODES[authority] === 'typed-authoritative')
    ? 'typed-only'
    : 'legacy-observed';
}

function authorityMode(authority) {
  if (!AUTHORITY_NAMES.includes(authority)) throw new TypeError(`unknown AgentRun authority: ${authority}`);
  return AUTHORITY_MODES[authority];
}

function projectRunOutcome(legacyOutcome = {}, finalization = null) {
  if (authorityMode('run') !== 'typed-authoritative' || !finalization) return legacyOutcome;
  if (finalization.verdict === 'committed') return Object.freeze({ ...legacyOutcome, success: true });
  const terminal = {
    blocked: ['blocked', 'agent_run_blocked'],
    failed: ['failed', 'agent_run_failed'],
    canceled: ['canceled', 'agent_run_canceled'],
  }[finalization.verdict] || ['failed', 'agent_run_failed'];
  const legacyAlreadyTerminal = legacyOutcome.success === false
    && ['blocked', 'failed', 'canceled', 'cancelled', 'interrupted'].includes(String(legacyOutcome.status || '').toLowerCase());
  return Object.freeze({
    ...legacyOutcome,
    success: false,
    status: terminal[0],
    reason: legacyAlreadyTerminal && legacyOutcome.reason ? legacyOutcome.reason : terminal[1],
    failureDetail: finalization.error?.message || finalization.summary || legacyOutcome.failureDetail || '',
  });
}

function samplingFollowUpFor(legacyResult) {
  if (authorityMode('sampling') === 'typed-authoritative') {
    const sampled = require('./sampling-service').getSamplingResult(legacyResult);
    if (!sampled) {
      const error = new Error('typed sampling authority requires SamplingResult');
      error.code = 'MEMDA_SAMPLING_RESULT_MISSING';
      throw error;
    }
    return sampled.needsFollowUp;
  }
  return Object.freeze({
    value: legacyResult?.next === 'continue',
    reason: legacyResult?.next === 'continue' ? 'tool_results' : 'terminal',
    budgetSnapshot: {},
  });
}

module.exports = { AUTHORITY_MODES, AUTHORITY_NAMES, agentRunMode, authorityMode, projectRunOutcome, samplingFollowUpFor };
