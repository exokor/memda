'use strict';

const crypto = require('crypto');

const {
  cleanLooseString,
  cleanString,
  normalizeAdapter,
} = require('./runtime-contract');
const {
  callOwnerMutation,
  chainOwnerMutation,
} = require('./owner-mutation-disposition');
const agentSessionKernel = require('./agent-session-kernel');
const { buildShadowRuntimeApprovalId } = require('./shadow-runtime-approval');
const {
  validateApprovalEpisode,
  reduceApprovalEpisode,
  PHASES,
  POLICY_DECISIONS,
  DELIVERY_STATES,
  ACTION_SURFACES,
} = require('./approval-episode-v2');

const _PHASE_SET = new Set(PHASES);
const _POLICY_SET = new Set(POLICY_DECISIONS);
const _DELIVERY_SET = new Set(DELIVERY_STATES);
const _SURFACE_SET = new Set(ACTION_SURFACES);

const APPROVAL_EPISODE_EVENTS = Object.freeze([
  'approval_episode_opened',
  'approval_policy_decided',
  'approval_preflight_sampled',
  'approval_delivery_attempted',
  'approval_provider_resolved',
  'approval_manual_review_started',
  'approval_episode_terminal',
  'approval_compatibility_observation',
]);
const APPROVAL_EPISODE_EVENT_SET = new Set(APPROVAL_EPISODE_EVENTS);

let _shadowApprovalSequence = 0;

function nextShadowRuntimeApprovalId(sessionId, serverStartedAt, fingerprint) {
  return buildShadowRuntimeApprovalId({
    sessionId,
    serverStartedAt,
    sequence: ++_shadowApprovalSequence,
    fingerprint,
  });
}

async function expireAbandonedShadowApprovals(worker, serverStartedAt, logger = console) {
  const epoch = Math.floor(Number(serverStartedAt) || 0);
  if (!worker || typeof worker.request !== 'function' || epoch <= 0) return { expired: 0, skipped: true };
  try {
    const result = await worker.request('runDbMutation', {
      action: 'expirePendingShadowRuntimeApprovalsBefore',
      args: [epoch, epoch],
    }, { timeoutMs: 10_000, priority: 'high' });
    if (Number(result?.expired || 0) > 0) {
      logger.log(`[runtime-approval] expired ${result.expired} abandoned shadow approval(s) from an earlier process epoch`);
    }
    return result;
  } catch (error) {
    logger.warn(`[runtime-approval] startup shadow reconciliation deferred: ${error.message}`);
    return { expired: 0, deferred: true };
  }
}

function _hash(value) {
  return crypto.createHash('sha1').update(String(value || '')).digest('hex').slice(0, 16);
}

function stableApprovalId(input = {}) {
  const explicit = cleanString(input.approvalId || input.approval_id || '', 220);
  if (explicit) return explicit;
  const source = cleanString(input.source || 'approval', 80);
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  const seed = [
    ctmSessionId,
    cleanString(input.agentSessionId || input.agent_session_id || '', 200),
    cleanString(input.turnId || input.turn_id || '', 200),
    source,
    cleanString(input.toolName || input.tool_name || '', 200),
    cleanLooseString(input.prompt || input.command || '', 2000),
    cleanString(input.fingerprint || '', 300),
    cleanString(input.requestId || input.request_id || '', 160),
  ].join('\n');
  return `approval:${source}:${ctmSessionId || 'unknown'}:${_hash(seed)}`;
}

function _eventId(prefix, approvalId, suffix = '') {
  return `${prefix}:${_hash(approvalId)}${suffix ? `:${suffix}` : ''}`;
}

function redactDecisionTrace(value) {
  return String(value || '')
    .replace(/(authorization\s*:\s*(?:bearer|basic)\s+)[^"'\s]+/gi, '$1[REDACTED]')
    .replace(/\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD))=(?:"[^"]*"|'[^']*'|[^\s]+)/g, '$1=[REDACTED]')
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
}

function _decisionTrace(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 32).map((entry) => ({
    gate: cleanString(entry?.gate || '', 120),
    outcome: cleanString(entry?.outcome || '', 80),
    source: cleanString(entry?.source || '', 120),
    reason: cleanLooseString(redactDecisionTrace(entry?.reason || ''), 500),
  }));
}

function _metadata(input = {}) {
  const metadata = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
    ? input.metadata
    : {};
  // Runtime approvals are a semantic audit projection, never a replayable
  // terminal-input envelope. Preserve only the closed fields consumed by CTM;
  // in particular, legacy promptMapping/frames/bytes cannot cross this seam.
  const base = {};
  for (const [key, limit] of Object.entries({
    providerId: 80,
    label: 300,
    groupKey: 300,
    decidedBy: 120,
    toolCallId: 200,
    runtimeTurnId: 200,
    pattern: 300,
    decisionId: 200,
    planHash: 160,
    parserRevision: 80,
    recoveryState: 40,
    blockerCode: 80,
    evidenceSource: 40,
    promptKind: 80,
    interactionId: 80,
    policyProfile: 120,
  })) {
    if (metadata[key]) base[key] = cleanString(metadata[key], limit);
  }
  for (const key of ['liveConfirmed', 'hookGoverned']) {
    if (Object.hasOwn(metadata, key)) base[key] = metadata[key] === true;
  }
  for (const key of [
    'schemaVersion',
    'approvalDecisionRowId',
    'expiresAtMs',
    'resumeGeneration',
    'processGeneration',
    'activationEpoch',
    'outputGeneration',
    'recoveredFrameSeq',
  ]) {
    if (!Object.hasOwn(metadata, key)) continue;
    const value = Number(metadata[key]);
    if (Number.isFinite(value)) base[key] = value;
  }
  if (input.source) base.source = cleanString(input.source, 120);
  if (input.requestId || input.request_id) base.requestId = cleanString(input.requestId || input.request_id, 160);
  if (input.fingerprint) base.fingerprint = cleanString(input.fingerprint, 300);
  if (input.riskLevel || input.risk_level) base.riskLevel = cleanString(input.riskLevel || input.risk_level, 80);
  // The closed-vocabulary reason an ask/park/escalate verdict carried.
  // Metadata is the one record field the shared normalizer on the upsert path
  // preserves verbatim, so it is how the value reaches
  // ctm_runtime_approvals.reason_code (see _reasonCodeOf in runtime-approval-store-v2).
  if (input.reasonCode || input.reason_code) base.reasonCode = cleanString(input.reasonCode || input.reason_code, 120);
  if (input.warning) base.warning = cleanLooseString(input.warning, 2000);
  const actionHash = input.actionHash || input.action_hash || metadata.actionHash || metadata.action_hash || '';
  if (actionHash) base.actionHash = cleanString(actionHash, 128);
  const trace = input.trace || metadata.trace;
  if (Array.isArray(trace)) base.trace = _decisionTrace(trace);
  const scope = input.scope || metadata.scope || '';
  if (scope) base.scope = cleanString(scope, 40);
  if (Object.hasOwn(input, 'degraded') || Object.hasOwn(metadata, 'degraded')) {
    base.degraded = Boolean(Object.hasOwn(input, 'degraded') ? input.degraded : metadata.degraded);
  }
  return base;
}

function _recordCanonicalApproval(db, input = {}) {
  const ctmSessionId = cleanString(input.ctmSessionId || '', 160);
  const approvalId = cleanString(input.approvalId || '', 220);
  if (!ctmSessionId || !approvalId) return null;
  const adapter = normalizeAdapter(input.adapter || 'unknown');
  const phase = input.phase === 'resolved' ? 'resolved' : 'requested';
  const agentSessionId = cleanString(input.agentSessionId || '', 200);
  const [normalized] = agentSessionKernel.canonicalizeProviderRecords(adapter, [{
    id: `approval-${phase}:${approvalId}`,
    source: 'ctm-control',
    ctmControl: true,
    type: `approval.${phase}`,
    fidelity: 'runtime',
    timestamp: input.timestamp || Date.now(),
    approvalId,
    turnId: input.turnId || '',
    toolCallId: input.toolCallId || '',
    data: {
      ...(input.data || {}),
      approvalId,
      authoritative: true,
      liveConfirmed: phase === 'requested',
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

function approvalStatusFromDecision(decision, fallback = 'approved') {
  const value = cleanString(decision || '', 120).toLowerCase();
  if (['deny', 'denied', 'block', 'blocked', 'blocklisted', 'reject', 'rejected'].includes(value)) return 'denied';
  if (['timeout', 'expired'].includes(value)) return 'expired';
  if (['cancel', 'cancelled', 'canceled', 'error', 'not_handled'].includes(value)) return 'cancelled';
  return fallback;
}

function recordRuntimeApprovalRequested(db, input = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function' || typeof db.upsertRuntimeApproval !== 'function') return null;
  const approvalId = stableApprovalId(input);
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  if (!approvalId || !ctmSessionId) return null;
  const requestedAtMs = Number(input.requestedAtMs || input.requested_at_ms || 0) || Date.now();
  const adapter = normalizeAdapter(input.adapter || input.provider || input.providerId || input.provider_id || 'unknown');
  const payload = {
    approvalId,
    source: cleanString(input.source || 'approval', 120),
    prompt: cleanLooseString(input.prompt || input.command || '', 20000),
    toolName: cleanString(input.toolName || input.tool_name || input.tool || '', 200),
    warning: cleanLooseString(input.warning || '', 2000),
    riskLevel: cleanString(input.riskLevel || input.risk_level || '', 80),
    metadata: _metadata(input),
  };
  const event = callOwnerMutation(db, 'appendRuntimeEvent', [{
    eventId: input.sourceEventId || input.source_event_id || _eventId('evt:approval-requested', approvalId),
    idempotencyKey: `runtime-approval-requested:${approvalId}`,
    ctmSessionId,
    agentSessionId: input.agentSessionId || input.agent_session_id || '',
    turnId: input.turnId || input.turn_id || '',
    adapter,
    type: 'approval_requested',
    payload,
    createdAtMs: requestedAtMs,
  }], 'runtime-approval-requested-event');
  return chainOwnerMutation(event, (storedEvent) => {
    const record = callOwnerMutation(db, 'upsertRuntimeApproval', [{
      approvalId,
      ctmSessionId,
      agentSessionId: input.agentSessionId || input.agent_session_id || '',
      turnId: input.turnId || input.turn_id || '',
      sourceEventId: storedEvent && (storedEvent.eventId || storedEvent.event_id) || '',
      status: input.status || 'pending',
      prompt: payload.prompt,
      toolName: payload.toolName,
      decision: input.decision || '',
      decidedBy: input.decidedBy || input.decided_by || '',
      // The verdict's own reason, persisted on the row (NULL when
      // the caller has none, e.g. an allow decision — never a guess).
      reasonCode: cleanString(input.reasonCode || input.reason_code || '', 120),
      requestedAtMs,
      resolvedAtMs: input.resolvedAtMs || input.resolved_at_ms || 0,
      metadata: payload.metadata,
    }], 'runtime-approval-requested-record');
    return chainOwnerMutation(record, (storedRecord) => {
      const canonicalEvent = _recordCanonicalApproval(db, {
        phase: 'requested',
        approvalId,
        ctmSessionId,
        agentSessionId: input.agentSessionId || input.agent_session_id || '',
        turnId: input.turnId || input.turn_id || '',
        toolCallId: input.toolCallId || input.tool_call_id || payload.metadata.toolCallId || '',
        adapter,
        timestamp: requestedAtMs,
        data: {
          status: input.status || 'pending',
          prompt: payload.prompt,
          toolName: payload.toolName,
          warning: payload.warning,
          riskLevel: payload.riskLevel,
          metadata: payload.metadata,
        },
      });
      return { approvalId, event: storedEvent, canonicalEvent, record: storedRecord };
    }, 'runtime-approval-requested-result');
  }, 'runtime-approval-requested');
}

// Stamp WHY a
// still-pending row was raised and WHO decided it, once the verdict exists.
// The Codex shadow scrape opens its runtime-approval row BEFORE the five-gate
// kernel returns (a durability choice: the row exists even if the review process
// dies), so the escalated verdict's reasonCode/decidedBy have to be attached to
// that same row afterwards. An escalated row is deliberately NOT resolved — the
// human still owns the decision — so this is the narrow, non-terminal write.
//
// Only the identity + the two reason fields travel: normalizeApprovalRecord
// re-derives every other column, and for a freshly-begun pending shadow row those
// derived values are exactly what the opening write already stored (status
// pending, phase received, sequence 0, episode_key/action_hash '', resolved_at_ms
// 0), so the store's own ON CONFLICT guard sees nothing else change and the
// requested_at_ms MIN() keeps the original opening time. NULL is never written as
// '' here: a caller with no verdict reason returns without writing at all.
//
// `metadata.reasonCode` (not a top-level `reasonCode`) is what carries the value
// across the normalizer — see _reasonCodeOf in lib/runtime-approval-store-v2.js.
// The verdict's `decidedBy` reaches the row through normalizeApprovalRecord's own
// top-level `decidedBy` field and is persisted in the `decision_actor` column --
// `decided_by` is a reserved legacy-payload name on ctm_runtime_approvals (see the
// COLUMN_MIGRATIONS comment there).
//
// The whole write lives here — verdict in, ids in — so the escalation call site in
// server/approvals.js (a file at its file-size ceiling) stays ONE line, and so a
// ledger write can never break the escalation path: a synchronous throw is
// swallowed and a rejected async proxy write is observed, never propagated.
function stampEscalationReason(db, verdict, ids = {}) {
  if (!db || typeof db.upsertRuntimeApproval !== 'function') return null;
  const approvalId = cleanString(ids.approvalId || '', 220);
  const ctmSessionId = cleanString(ids.ctmSessionId || '', 160);
  const reasonCode = cleanString((verdict && (verdict.reasonCode || verdict.reason_code)) || '', 120);
  const decidedBy = cleanString((verdict && (verdict.decidedBy || verdict.decided_by)) || '', 120);
  if (!approvalId || !ctmSessionId || (!reasonCode && !decidedBy)) return null;
  try {
    return chainOwnerMutation(callOwnerMutation(db, 'upsertRuntimeApproval', [{
      approvalId, ctmSessionId, decidedBy, metadata: { reasonCode },
    }], 'runtime-approval-reason-record'), () => null, 'runtime-approval-reason-record');
  } catch { return null; } /* expected: a ledger write never breaks the escalation path */
}

function recordRuntimeApprovalResolved(db, approvalIdOrInput, patch = {}) {
  if (!db || typeof db.appendRuntimeEvent !== 'function' || typeof db.resolveRuntimeApproval !== 'function') return null;
  const input = typeof approvalIdOrInput === 'string'
    ? { ...patch, approvalId: approvalIdOrInput }
    : { ...(approvalIdOrInput || {}), ...(patch || {}) };
  const approvalId = stableApprovalId(input);
  if (!approvalId) return null;
  const resolvedAtMs = Number(input.resolvedAtMs || input.resolved_at_ms || 0) || Date.now();
  const decision = cleanString(input.decision || '', 120);
  const status = cleanString(input.status || approvalStatusFromDecision(decision), 120);
  const metadata = _metadata(input);
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id || '', 160);
  const adapter = normalizeAdapter(input.adapter || input.provider || input.providerId || input.provider_id || 'unknown');
  const record = callOwnerMutation(db, 'resolveRuntimeApproval', [approvalId, {
    ctmSessionId,
    status,
    decision,
    decidedBy: input.decidedBy || input.decided_by || '',
    resolvedAtMs,
    metadata,
  }], 'runtime-approval-resolved-record');
  return chainOwnerMutation(record, (storedRecord) => {
    if (!storedRecord) {
      return { approvalId, event: null, canonicalEvent: null, record: null, error: 'approval_not_pending' };
    }
    if (!ctmSessionId) {
      return { approvalId, event: null, canonicalEvent: null, record: storedRecord };
    }
    const event = callOwnerMutation(db, 'appendRuntimeEvent', [{
      eventId: input.resolveEventId || input.resolve_event_id || _eventId('evt:approval-resolved', approvalId, _hash(`${status}:${decision}:${resolvedAtMs}`)),
      idempotencyKey: `runtime-approval-resolved:${approvalId}:${status}:${decision || 'decision'}`,
      ctmSessionId,
      agentSessionId: input.agentSessionId || input.agent_session_id || '',
      turnId: input.turnId || input.turn_id || '',
      adapter,
      type: 'approval_resolved',
      payload: {
        approvalId,
        status,
        decision,
        decidedBy: cleanString(input.decidedBy || input.decided_by || '', 120),
        metadata,
      },
      createdAtMs: resolvedAtMs,
    }], 'runtime-approval-resolved-event');
    return chainOwnerMutation(event, (storedEvent) => {
      const latencyMs = Math.max(0, Number(storedRecord.resolvedAtMs || resolvedAtMs) - Number(storedRecord.requestedAtMs || 0));
      const canonicalEvent = _recordCanonicalApproval(db, {
        phase: 'resolved',
        approvalId,
        ctmSessionId,
        agentSessionId: storedRecord.agentSessionId || input.agentSessionId || input.agent_session_id || '',
        turnId: storedRecord.turnId || input.turnId || input.turn_id || '',
        toolCallId: input.toolCallId || input.tool_call_id || metadata.toolCallId || '',
        adapter,
        timestamp: storedRecord.resolvedAtMs || resolvedAtMs,
        data: {
          status,
          decision,
          outcome: decision || status,
          resolver: cleanString(input.decidedBy || input.decided_by || '', 120),
          latencyMs,
          metadata,
        },
      });
      return { approvalId, event: storedEvent, canonicalEvent, record: storedRecord };
    }, 'runtime-approval-resolved-events');
  }, 'runtime-approval-resolved-result');
}

function _episodeCode(value) {
  const text = cleanString(value || '', 120);
  if (!text) return '';
  if (/(?:authorization|bearer|basic|token|secret|password|https?:\/\/|@)/i.test(text)) return '[REDACTED]';
  return text;
}

//
// an unavailable/interrupted/provider_failed episode must never be written to the
// ledger as 'cancelled' — that string means a human or the system deliberately
// cancelled the prompt, which erases the distinction between "nobody decided" and
// "delivery could not happen". EPISODE_STATUS is the single source of truth for
// outcome->status; keep it exported so callers/tests can assert against it directly
// instead of re-deriving the mapping.
const EPISODE_STATUS = Object.freeze({
  approved: 'approved',
  denied: 'denied',
  expired: 'expired',
  superseded: 'superseded',
  cancelled: 'cancelled',
  unavailable: 'undelivered',
  interrupted: 'interrupted',
  provider_failed: 'failed',
});

function _episodeStatus(episode) {
  if (episode.phase !== 'terminal') return 'pending';
  return EPISODE_STATUS[episode.outcome] || 'cancelled';
}

function recordApprovalEpisodeEvent(db, eventName, episode, details = {}) {
  if (!APPROVAL_EPISODE_EVENT_SET.has(eventName)) {
    const error = new Error(`Unknown approval episode event: ${String(eventName || '')}`);
    error.code = 'CTM_APPROVAL_EPISODE_EVENT_INVALID';
    return Promise.reject(error);
  }
  const validation = validateApprovalEpisode(episode);
  if (!validation.valid) {
    const error = new Error(`Invalid approval episode: ${validation.reasonCode}`);
    error.code = 'CTM_APPROVAL_EPISODE_INVALID';
    error.reasonCode = validation.reasonCode;
    return Promise.reject(error);
  }
  if (!db || typeof db.appendRuntimeEvent !== 'function' || typeof db.upsertRuntimeApproval !== 'function') {
    return Promise.resolve({ approvalId: episode.approvalId, event: null, record: null, unavailable: true });
  }
  const providerRequestIdDigest = _hash(
    details.providerRequestId || episode.providerRequestIds.join('\n'),
  );
  const createdAtMs = Number(details.atMs || episode.updatedAtMs || episode.requestedAtMs) || Date.now();
  const payload = {
    event: eventName,
    approvalId: episode.approvalId,
    episodeKeyDigest: _hash(episode.episodeKey),
    provider: cleanString(episode.provider, 80),
    providerRequestIdDigest,
    actionHashPrefix: cleanString(episode.actionHash, 16),
    phase: episode.phase,
    outcome: episode.outcome,
    policyDecision: episode.policyDecision || '',
    deliveryState: episode.delivery.state,
    actionSurface: episode.actionSurface,
    sequence: episode.sequence,
    preflightAttempts: episode.retry.preflightAttempts,
    reviewerCalls: episode.reviewerCalls,
    reasonCode: _episodeCode(details.reasonCode),
    evidenceCode: _episodeCode(details.evidenceCode),
    latencyMs: Math.max(0, Math.min(Number(details.latencyMs) || 0, 86_400_000)),
  };
  const event = callOwnerMutation(db, 'appendRuntimeEvent', [{
    eventId: _eventId(`evt:${eventName}`, episode.approvalId, String(episode.sequence)),
    idempotencyKey: `approval-episode:${episode.approvalId}:${episode.sequence}:${eventName}`,
    ctmSessionId: episode.ctmSessionId,
    adapter: normalizeAdapter(episode.provider),
    type: 'approval_episode',
    payload,
    createdAtMs,
  }], `runtime-${eventName}-event`);
  return chainOwnerMutation(event, (storedEvent) => {
    const record = callOwnerMutation(db, 'upsertRuntimeApproval', [{
      approvalId: episode.approvalId,
      ctmSessionId: episode.ctmSessionId,
      sourceEventId: storedEvent?.eventId || '',
      status: _episodeStatus(episode),
      episodeKey: episode.episodeKey,
      providerRequestIdsDigest: providerRequestIdDigest,
      actionHash: episode.actionHash,
      phase: episode.phase,
      outcome: episode.outcome,
      policyDecision: episode.policyDecision || '',
      deliveryState: episode.delivery.state,
      deliveryAttemptId: episode.delivery.attemptId || '',
      deliveryReasonCode: episode.delivery.reasonCode || '',
      preflightAttempts: episode.retry.preflightAttempts,
      maxAttempts: episode.retry.maxAttempts,
      nextRetryAtMs: episode.retry.nextAtMs,
      actionSurface: episode.actionSurface,
      processGeneration: episode.processGeneration,
      sequence: episode.sequence,
      requestedAtMs: episode.requestedAtMs,
      resolvedAtMs: episode.terminalAtMs,
      terminalAtMs: episode.terminalAtMs,
    }], `runtime-${eventName}-approval`);
    return chainOwnerMutation(record, storedRecord => ({
      approvalId: episode.approvalId,
      event: storedEvent,
      record: storedRecord,
    }), `runtime-${eventName}-result`);
  }, `runtime-${eventName}`);
}

// Sweeper: rebuild a minimal-but-valid ApprovalEpisodeV2 "current state"
// object from a persisted `ctm_runtime_approvals` row so the sweeper can drive the
// SAME event-sourced reducer + recorder seam every other terminal transition uses —
// never a raw UPDATE. Only the fields the reducer/validator inspect are populated;
// unknown/out-of-enum values fall back to the reducer's own safe defaults (the row
// came from a real non-terminal episode, so this should never trigger in practice,
// but a corrupt row must fail closed via validateApprovalEpisode rather than throw
// or silently mutate provider text).
function _nonTerminalEpisodeFromRow(row, now) {
  const requestedAtMs = Math.max(0, Math.floor(Number(row.requestedAtMs ?? row.requested_at_ms) || now));
  const updatedAtMs = Math.max(requestedAtMs, Math.floor(Number(row.updatedAtMs ?? row.updated_at_ms) || requestedAtMs));
  const phase = row.phase;
  const policyDecision = row.policyDecision ?? row.policy_decision;
  const deliveryState = row.deliveryState ?? row.delivery_state;
  const actionSurface = row.actionSurface ?? row.action_surface;
  const deliveryAttemptId = String(row.deliveryAttemptId ?? row.delivery_attempt_id ?? '');
  return {
    schemaVersion: 2,
    approvalId: String(row.approvalId ?? row.approval_id ?? ''),
    episodeKey: String(row.episodeKey ?? row.episode_key ?? ''),
    ctmSessionId: String(row.ctmSessionId ?? row.ctm_session_id ?? ''),
    provider: 'unknown',
    providerRequestIds: [],
    actionHash: String(row.actionHash ?? row.action_hash ?? ''),
    processGeneration: Math.max(0, Math.floor(Number(row.processGeneration ?? row.process_generation) || 0)),
    phase: _PHASE_SET.has(phase) && phase !== 'terminal' ? phase : 'received',
    outcome: 'none',
    policyDecision: _POLICY_SET.has(policyDecision) ? policyDecision : null,
    policyTrace: [],
    delivery: {
      state: _DELIVERY_SET.has(deliveryState) ? deliveryState : 'not_attempted',
      attemptId: deliveryAttemptId || null,
      sentAtMs: 0,
      acknowledgedAtMs: 0,
      reasonCode: String(row.deliveryReasonCode ?? row.delivery_reason_code ?? ''),
    },
    actionSurface: _SURFACE_SET.has(actionSurface) ? actionSurface : 'none',
    requestedAtMs,
    updatedAtMs,
    terminalAtMs: 0,
    retry: {
      preflightAttempts: Math.max(0, Math.floor(Number(row.preflightAttempts ?? row.preflight_attempts) || 0)),
      nextAtMs: Math.max(0, Math.floor(Number(row.nextRetryAtMs ?? row.next_retry_at_ms) || 0)),
      maxAttempts: Math.max(1, Math.floor(Number(row.maxAttempts ?? row.max_attempts) || 3)),
    },
    reviewerCalls: 0,
    sequence: Math.max(0, Math.floor(Number(row.sequence) || 0)),
  };
}

// Bounded, log-safe failure entry for the sweeper's `report` callback — same
// discipline as _episodeCode: a session-id PREFIX only (never the full id, and
// never the promptId/generation suffix of approvalId, which could be
// fingerprint-derived), plus a closed-vocabulary reasonCode. Never prompt text,
// never a raw error message (which could echo untrusted transport content).
function _sweepReportEntry(row, reasonCode) {
  const sessionId = String(row?.ctmSessionId ?? row?.ctm_session_id ?? '');
  return { sessionPrefix: sessionId.slice(0, 8), reasonCode: cleanString(reasonCode, 120) };
}

// terminalize `pty:` episodes left behind by a session that is gone, or
// by a process generation that has moved on without ever resolving the episode
// (host restart / relaunch mid-approval). liveSessionIds is a Set of ctm_session_id
// currently in the live `sessions` Map; processGeneration is a Map of
// ctm_session_id -> current process generation for sessions still alive (built by
// the caller from session._processGeneration / session._launchGeneration, the same
// fields lib/pty-approval-scheduler.js stamps onto a freshly opened episode) — a
// session absent from that map has no known-newer generation and is judged only by
// liveness. Idempotent: a terminalized row's phase becomes 'terminal', so the same
// row is never returned by listNonTerminalPtyRuntimeApprovals on a rerun.
//
// `report(entry)` (optional, mirrors lib/memda-runtime-approval-reconcile.js's
// `report` param): invoked once per row that failed to terminalize — a stale
// read, a corrupt/invalid reconstructed episode, a rejected transition, or an
// unexpected error from the recorder seam — with a bounded entry (see
// _sweepReportEntry). A per-row failure never aborts the sweep of the
// remaining rows; `result.errors` keeps the full (internal-only) detail for
// tests/diagnostics regardless of whether `report` is supplied.
// `rows` is now REQUIRED to already
// be read off the main thread (lib/memda-permission-reconcile-read.js) -- this
// function must never call dbModule.listNonTerminalPtyRuntimeApprovals itself.
// `dbModule` is still needed for the WRITE side (recordApprovalEpisodeEvent
// below), which already routes through the db-owner worker.
async function sweepStalePtyEpisodes(dbModule, { rows, liveSessionIds, processGeneration, now, report } = {}) {
  const nowMs = Number(now) || Date.now();
  const liveIds = liveSessionIds instanceof Set ? liveSessionIds : new Set(liveSessionIds || []);
  const genBySession = processGeneration instanceof Map
    ? processGeneration
    : new Map(Object.entries(processGeneration || {}));
  const reportFailure = typeof report === 'function' ? report : null;
  const result = { terminalized: 0, examined: 0, errors: [] };
  if (!dbModule) return { ...result, unavailable: true };
  const safeRows = Array.isArray(rows) ? rows : [];
  result.examined = safeRows.length;
  for (const row of safeRows) {
    const approvalId = String(row.approvalId ?? row.approval_id ?? '');
    if (!approvalId.startsWith('pty:')) continue;
    const sessionId = String(row.ctmSessionId ?? row.ctm_session_id ?? '');
    const rowGeneration = Math.max(0, Math.floor(Number(row.processGeneration ?? row.process_generation) || 0));
    const hasCurrentGeneration = genBySession.has(sessionId);
    const currentGeneration = hasCurrentGeneration ? Number(genBySession.get(sessionId)) || 0 : 0;
    const sessionGone = !liveIds.has(sessionId);
    const generationStale = hasCurrentGeneration && rowGeneration < currentGeneration;
    if (!sessionGone && !generationStale) continue;
    try {
      const state = _nonTerminalEpisodeFromRow(row, nowMs);
      const validation = validateApprovalEpisode(state);
      if (!validation.valid) {
        result.errors.push({ approvalId, error: `episode_reconstruction_invalid:${validation.reasonCode}` });
        if (reportFailure) reportFailure(_sweepReportEntry(row, `episode_reconstruction_invalid:${validation.reasonCode}`));
        continue;
      }
      const reduced = reduceApprovalEpisode(state, {
        type: 'cancel',
        sequence: state.sequence + 1,
        atMs: nowMs,
        reasonCode: 'process_gone',
      });
      if (!reduced.ok) {
        result.errors.push({ approvalId, error: `episode_transition_rejected:${reduced.violation}` });
        if (reportFailure) reportFailure(_sweepReportEntry(row, `episode_transition_rejected:${reduced.violation}`));
        continue;
      }
      await recordApprovalEpisodeEvent(dbModule, 'approval_episode_terminal', reduced.state, {
        reasonCode: 'process_gone',
        atMs: nowMs,
      });
      result.terminalized += 1;
    } catch (error) {
      result.errors.push({ approvalId, error: String(error?.message || error) });
      if (reportFailure) reportFailure(_sweepReportEntry(row, String(error?.code || error?.name || 'sweep_row_failed')));
    }
  }
  return result;
}

module.exports = {
  APPROVAL_EPISODE_EVENTS,
  EPISODE_STATUS,
  stableApprovalId,
  approvalStatusFromDecision,
  nextShadowRuntimeApprovalId,
  expireAbandonedShadowApprovals,
  recordRuntimeApprovalRequested,
  stampEscalationReason,
  recordRuntimeApprovalResolved,
  recordApprovalEpisodeEvent,
  sweepStalePtyEpisodes,
};
