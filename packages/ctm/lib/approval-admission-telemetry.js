'use strict';

// 'breaker': every lib/approval-breaker.js state transition is recorded through
// this same admission-event seam.
const EVENTS = new Set(['classified', 'admitted', 'executed', 'verified', 'escalated', 'breaker']);
const INTERACTION_KINDS = new Set(['approval', 'choice', 'composer', 'busy', 'unknown', 'invalid']);
const SOURCES = new Set(['fast_path', 'rescue_scan', 'human_pending']);
const TOKEN_RE = /^[a-z0-9_:-]{1,64}$/;
const PROVIDER_RE = /^[a-z0-9-]{1,64}$/;

function latencyBucket(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms < 50) return 'lt_50ms';
  if (ms < 250) return '50_249ms';
  if (ms < 1000) return '250_999ms';
  if (ms < 2000) return '1_2s';
  return 'gte_2s';
}

function createApprovalAdmissionEvent(input = {}) {
  if (!EVENTS.has(input.event)
      || !PROVIDER_RE.test(input.providerId || '')
      || !INTERACTION_KINDS.has(input.interactionKind)
      || !TOKEN_RE.test(input.reasonCode || '')
      || !SOURCES.has(input.source)
      || !TOKEN_RE.test(input.outcome || '')) return null;
  const promptId = String(input.promptId || input.promptIdPrefix || '');
  if (!/^[a-f0-9]{12,32}$/.test(promptId)) return null;
  return Object.freeze({
    schemaVersion: 1,
    event: input.event,
    providerId: input.providerId,
    interactionKind: input.interactionKind,
    reasonCode: input.reasonCode,
    promptIdPrefix: promptId.slice(0, 12),
    frameChanged: input.frameChanged === true,
    userActive: input.userActive === true,
    source: input.source,
    outcome: input.outcome,
    latencyBucket: latencyBucket(input.latencyMs),
  });
}

module.exports = { createApprovalAdmissionEvent, latencyBucket };
