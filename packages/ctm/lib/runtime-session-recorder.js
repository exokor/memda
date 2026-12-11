'use strict';

const {
  cleanLooseString,
  cleanString,
  normalizeAdapter,
} = require('./runtime-contract');
const agentSessionKernel = require('./agent-session-kernel');

const SESSION_PHASES = new Set(['restoring', 'ready', 'degraded']);

function cleanLifecycleDetail(value) {
  return cleanLooseString(value, 2000)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi, '[redacted-url]')
    .replace(/(^|[\s("'=])\/(?:[^\s/"'<>]+\/)+[^\s"'<>]*/g, '$1[redacted-path]')
    .replace(/\b[A-Za-z]:\\(?:[^\s\\"'<>]+\\)+[^\s"'<>]*/g, '[redacted-path]')
    .slice(0, 500);
}

function recordRuntimeSessionLifecycle(db, input = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function') return null;
  const ctmSessionId = cleanString(
    input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '',
    160,
  );
  const phase = cleanString(input.phase || input.status || '', 40).toLowerCase();
  if (!ctmSessionId || !SESSION_PHASES.has(phase)) return null;
  const adapter = normalizeAdapter(input.adapter || input.provider || 'unknown');
  const agentSessionId = cleanString(input.agentSessionId || input.agent_session_id || '', 200);
  const epoch = Math.max(0, Number(input.epoch || input.lifecycleEpoch || 0) || 0);
  const timestamp = Math.max(0, Number(input.timestamp || 0) || 0) || Date.now();
  const [normalized] = agentSessionKernel.canonicalizeProviderRecords(adapter, [{
    id: `session-${phase}:${epoch || timestamp}`,
    source: 'ctm-control',
    ctmControl: true,
    type: `session.${phase}`,
    fidelity: 'runtime',
    timestamp,
    data: {
      authoritative: true,
      reason: cleanString(input.reason || '', 160),
      detail: cleanLifecycleDetail(input.detail || input.message || ''),
      retryable: input.retryable === true,
      epoch: epoch || timestamp,
    },
  }], {
    sessionId: ctmSessionId,
    providerSessionId: agentSessionId,
  });
  if (!normalized) return null;
  return agentSessionKernel.recordCanonicalEvent(db, ctmSessionId, normalized, {
    adapter,
    agentSessionId,
  });
}

module.exports = {
  SESSION_PHASES,
  cleanLifecycleDetail,
  recordRuntimeSessionLifecycle,
};
