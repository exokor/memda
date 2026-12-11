'use strict';

const crypto = require('crypto');

// 'dsh' is a first-class adapter id — without it
// normalizeAdapter() would collapse every dsh runtime event to 'unknown'.
const ADAPTERS = new Set(['claude', 'codex', 'opencode', 'gemini', 'memda', 'cursor', 'dsh', 'shell', 'unknown']);
const THREAD_STATUSES = new Set(['running', 'waiting_input', 'idle', 'failed', 'closed']);
const TURN_STATUSES = new Set(['open', 'streaming', 'waiting_input', 'closed', 'cancelled', 'failed']);
const INPUT_MODES = new Set(['inline', 'mailbox', 'steer']);
const INPUT_SOURCES = new Set(['composer', 'queue', 'mobile', 'api', 'hook', 'runtime']);
// 'confirmed': the
// provider echo of the user's own turn, recorded once the stream tail
// (or the off-thread id-lookup fallback) matches the delivered envelope back
// to its clientMessageId. 'orphaned': the sweep-writer's replacement for
// the unreadable `result_reason:'orphaned_by_restart'` marker now that
// resultReason has no column to live in — orphan status is expressed as a
// first-class `result` value instead.
const INPUT_RESULTS = new Set(['pending', 'accepted', 'delivered', 'confirmed', 'deferred', 'rejected', 'cancelled', 'orphaned']);
const CONNECTION_LAYERS = new Set(['direct', 'portkey', 'openrouter', 'local', 'custom', 'unknown']);
const ROUTE_SOURCES = new Set(['session_override', 'task_override', 'tier_fallback', 'default', 'unknown']);
// the recorder's
// EPISODE_STATUS map now writes 'undelivered'/'interrupted'/'failed' for the
// unavailable/interrupted/provider_failed outcomes instead of collapsing them
// into 'cancelled'. normalizeApprovalRecord() below silently falls back an
// unrecognized status to 'pending' (normalizeEnum), so this enum must accept
// them or every ledger honesty write from lib/runtime-approval-recorder.js
// would be corrupted back to 'pending' the moment it round-trips through
// upsertRuntimeApproval -> normalizeApprovalRecord.
const APPROVAL_STATUSES = new Set([
  'pending', 'approved', 'denied', 'cancelled', 'expired',
  'undelivered', 'interrupted', 'failed',
]);

function cleanString(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function cleanLooseString(value, max = 1000) {
  return String(value == null ? '' : value).slice(0, max);
}

function cleanNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function nowMs() {
  return Date.now();
}

function randomId(prefix = 'rt') {
  return `${prefix}_${crypto.randomUUID()}`;
}

function stableJson(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    try { return JSON.parse(trimmed); } catch { return fallback; }
  }
  if (typeof value === 'object') return value;
  return fallback;
}

function jsonObject(value) {
  const parsed = stableJson(value, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function jsonArray(value) {
  const parsed = stableJson(value, []);
  return Array.isArray(parsed) ? parsed : [];
}

function normalizeEnum(value, allowed, fallback) {
  const clean = cleanString(value, 80).toLowerCase();
  return allowed.has(clean) ? clean : fallback;
}

function normalizeAdapter(value) {
  const clean = cleanString(value, 80).toLowerCase();
  if (clean === 'memda' || clean === 'memda') return 'memda';
  if (clean === 'claude-code' || clean === 'claude_code') return 'claude';
  if (clean === 'gemini-cli' || clean === 'gemini_cli') return 'gemini';
  return normalizeEnum(clean, ADAPTERS, 'unknown');
}

function normalizeRuntimeEvent(input = {}) {
  const createdAtMs = cleanNumber(input.createdAtMs || input.created_at_ms, nowMs());
  const eventId = cleanString(input.eventId || input.event_id || '', 160) || randomId('evt');
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id, 160);
  const agentSessionId = cleanString(input.agentSessionId || input.agent_session_id || '', 200);
  const turnId = cleanString(input.turnId || input.turn_id || '', 200);
  const adapter = normalizeAdapter(input.adapter || input.provider || input.agentType || input.agent_type);
  const type = cleanString(input.type || input.eventType || input.event_type, 120);
  const payload = jsonObject(input.payload || input.payload_json);
  const idempotencyKey = cleanString(input.idempotencyKey || input.idempotency_key || '', 300)
    || `${adapter}:${ctmSessionId}:${agentSessionId}:${turnId}:${type}:${eventId}`;
  return { eventId, idempotencyKey, ctmSessionId, agentSessionId, turnId, adapter, type, payload, createdAtMs };
}

function normalizeTurnRecord(input = {}) {
  const turnId = cleanString(input.turnId || input.turn_id || '', 200) || randomId('turn');
  const ctmSessionId = cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id, 160);
  const openedAtMs = cleanNumber(input.openedAtMs || input.opened_at_ms, nowMs());
  return {
    turnId,
    ctmSessionId,
    agentSessionId: cleanString(input.agentSessionId || input.agent_session_id || '', 200),
    parentTurnId: cleanString(input.parentTurnId || input.parent_turn_id || '', 200),
    userInputEventId: cleanString(input.userInputEventId || input.user_input_event_id || '', 200),
    status: normalizeEnum(input.status, TURN_STATUSES, 'open'),
    openedAtMs,
    closedAtMs: cleanNumber(input.closedAtMs || input.closed_at_ms, 0),
    modelRoute: jsonObject(input.modelRoute || input.model_route_json),
    compactBoundary: jsonObject(input.compactBoundary || input.compact_boundary_json),
    metadata: jsonObject(input.metadata || input.metadata_json),
  };
}

function normalizeInputEnvelope(input = {}) {
  const inputId = cleanString(input.inputId || input.input_id || '', 200) || randomId('input');
  const createdAtMs = cleanNumber(input.createdAtMs || input.created_at_ms, nowMs());
  return {
    inputId,
    ctmSessionId: cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id, 160),
    agentSessionId: cleanString(input.agentSessionId || input.agent_session_id || '', 200),
    mode: normalizeEnum(input.mode, INPUT_MODES, 'mailbox'),
    source: normalizeEnum(input.source, INPUT_SOURCES, 'runtime'),
    text: cleanLooseString(input.text, 200000),
    attachments: jsonArray(input.attachments || input.attachments_json),
    createdAtMs,
    acceptedAtMs: cleanNumber(input.acceptedAtMs || input.accepted_at_ms, 0),
    deliveredAtMs: cleanNumber(input.deliveredAtMs || input.delivered_at_ms, 0),
    result: normalizeEnum(input.result, INPUT_RESULTS, 'pending'),
    resultReason: cleanString(input.resultReason || input.result_reason || '', 500),
    metadata: jsonObject(input.metadata || input.metadata_json),
  };
}

function normalizeRouteSnapshot(input = {}) {
  const requestedModel = cleanString(input.requestedModel || input.requested_model || input.model || '', 200);
  const resolvedModel = cleanString(input.resolvedModel || input.resolved_model || requestedModel, 200);
  const provider = cleanString(input.provider || input.modelProvider || input.model_provider || '', 120);
  const routeId = cleanString(input.routeId || input.route_id || '', 220)
    || `route:${cleanString(input.ctmSessionId || input.ctm_session_id || '', 120)}:${cleanString(input.turnId || input.turn_id || '', 120)}:${cleanNumber(input.createdAtMs || input.created_at_ms, nowMs())}`;
  return {
    routeId,
    ctmSessionId: cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id, 160),
    agentSessionId: cleanString(input.agentSessionId || input.agent_session_id || '', 200),
    turnId: cleanString(input.turnId || input.turn_id || '', 200),
    requestedModel,
    resolvedModel,
    provider,
    connectionLayer: normalizeEnum(input.connectionLayer || input.connection_layer, CONNECTION_LAYERS, 'unknown'),
    routeSource: normalizeEnum(input.routeSource || input.route_source, ROUTE_SOURCES, 'unknown'),
    supportsImages: !!(input.supportsImages ?? input.supports_images),
    supportsTools: !!(input.supportsTools ?? input.supports_tools),
    supportsMcp: !!(input.supportsMcp ?? input.supports_mcp),
    createdAtMs: cleanNumber(input.createdAtMs || input.created_at_ms, nowMs()),
    metadata: jsonObject(input.metadata || input.metadata_json),
  };
}

function normalizeApprovalRecord(input = {}) {
  const approvalId = cleanString(input.approvalId || input.approval_id || '', 220) || randomId('approval');
  const requestedAtMs = cleanNumber(input.requestedAtMs || input.requested_at_ms, nowMs());
  return {
    approvalId,
    ctmSessionId: cleanString(input.ctmSessionId || input.ctm_session_id || input.sessionId || input.session_id, 160),
    agentSessionId: cleanString(input.agentSessionId || input.agent_session_id || '', 200),
    turnId: cleanString(input.turnId || input.turn_id || '', 200),
    sourceEventId: cleanString(input.sourceEventId || input.source_event_id || '', 200),
    status: normalizeEnum(input.status, APPROVAL_STATUSES, 'pending'),
    prompt: cleanLooseString(input.prompt || '', 20000),
    toolName: cleanString(input.toolName || input.tool_name || '', 200),
    decision: cleanString(input.decision || '', 120),
    decidedBy: cleanString(input.decidedBy || input.decided_by || '', 120),
    // WHY an
    // ask/park/escalate verdict was raised. upsertRuntimeApproval persists THIS
    // normalized record, so a caller-side field the normalizer does not list
    // never reaches ctm_runtime_approvals.reason_code (see _reasonCodeOf).
    reasonCode: cleanString(input.reasonCode || input.reason_code || '', 120),
    requestedAtMs,
    resolvedAtMs: cleanNumber(input.resolvedAtMs || input.resolved_at_ms, 0),
    episodeKey: cleanString(input.episodeKey || input.episode_key || '', 260),
    providerRequestIdsDigest: cleanString(input.providerRequestIdsDigest || input.provider_request_ids_digest || '', 64),
    actionHash: cleanString(input.actionHash || input.action_hash || '', 128),
    phase: cleanString(input.phase || 'received', 40),
    outcome: cleanString(input.outcome || 'none', 40),
    policyDecision: cleanString(input.policyDecision || input.policy_decision || '', 20),
    deliveryState: cleanString(input.deliveryState || input.delivery_state || 'not_attempted', 40),
    deliveryAttemptId: cleanString(input.deliveryAttemptId || input.delivery_attempt_id || '', 160),
    deliveryReasonCode: cleanString(input.deliveryReasonCode || input.delivery_reason_code || '', 120),
    preflightAttempts: cleanNumber(input.preflightAttempts || input.preflight_attempts, 0),
    maxAttempts: cleanNumber(input.maxAttempts || input.max_attempts, 3),
    nextRetryAtMs: cleanNumber(input.nextRetryAtMs || input.next_retry_at_ms, 0),
    actionSurface: cleanString(input.actionSurface || input.action_surface || 'none', 40),
    processGeneration: cleanNumber(input.processGeneration || input.process_generation, 0),
    sequence: cleanNumber(input.sequence, 0),
    terminalAtMs: cleanNumber(input.terminalAtMs || input.terminal_at_ms, 0),
    metadata: jsonObject(input.metadata || input.metadata_json),
  };
}

function isTerminalTurnStatus(status) {
  return ['closed', 'cancelled', 'failed'].includes(normalizeEnum(status, TURN_STATUSES, 'open'));
}

module.exports = {
  ADAPTERS,
  THREAD_STATUSES,
  TURN_STATUSES,
  INPUT_MODES,
  INPUT_SOURCES,
  INPUT_RESULTS,
  CONNECTION_LAYERS,
  ROUTE_SOURCES,
  APPROVAL_STATUSES,
  cleanString,
  cleanLooseString,
  cleanNumber,
  nowMs,
  randomId,
  jsonObject,
  jsonArray,
  normalizeAdapter,
  normalizeRuntimeEvent,
  normalizeTurnRecord,
  normalizeInputEnvelope,
  normalizeRouteSnapshot,
  normalizeApprovalRecord,
  isTerminalTurnStatus,
};
