'use strict';

const PHASES = Object.freeze([
  'received',
  'admitted',
  'policy_decided',
  'awaiting_evidence',
  'delivering',
  'awaiting_provider',
  'awaiting_user',
  'terminal',
]);

const OUTCOMES = Object.freeze([
  'none',
  'approved',
  'denied',
  'cancelled',
  'unavailable',
  'expired',
  'superseded',
  'interrupted',
  'provider_failed',
]);

const POLICY_DECISIONS = Object.freeze(['allow', 'ask', 'deny']);
const DELIVERY_STATES = Object.freeze(['not_attempted', 'not_sent', 'sent', 'acknowledged', 'unknown']);
const ACTION_SURFACES = Object.freeze(['none', 'terminal', 'pending', 'recovery']);

const PHASE_SET = new Set(PHASES);
const OUTCOME_SET = new Set(OUTCOMES);
const POLICY_SET = new Set(POLICY_DECISIONS);
const DELIVERY_SET = new Set(DELIVERY_STATES);
const SURFACE_SET = new Set(ACTION_SURFACES);

function clean(value, max = 200) {
  return String(value || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim()
    .slice(0, max);
}

function finiteMs(value, fallback = 0) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function delivery(input = {}) {
  return Object.freeze({
    state: DELIVERY_SET.has(input.state) ? input.state : 'not_attempted',
    attemptId: clean(input.attemptId, 160) || null,
    sentAtMs: finiteMs(input.sentAtMs),
    acknowledgedAtMs: finiteMs(input.acknowledgedAtMs),
    reasonCode: clean(input.reasonCode, 120),
  });
}

function retry(input = {}) {
  return Object.freeze({
    preflightAttempts: Math.max(0, Math.min(100, finiteMs(input.preflightAttempts))),
    nextAtMs: finiteMs(input.nextAtMs),
    maxAttempts: Math.max(1, Math.min(10, finiteMs(input.maxAttempts, 3) || 3)),
  });
}

function freezeEpisode(input) {
  const requestIds = Object.freeze((Array.isArray(input.providerRequestIds) ? input.providerRequestIds : [])
    .map(value => clean(value, 200))
    .filter(Boolean)
    .slice(0, 8));
  const policyTrace = Object.freeze((Array.isArray(input.policyTrace) ? input.policyTrace : [])
    .map(value => clean(value, 120))
    .filter(Boolean)
    .slice(0, 32));
  return Object.freeze({
    schemaVersion: 2,
    approvalId: clean(input.approvalId, 220),
    episodeKey: clean(input.episodeKey, 260),
    ctmSessionId: clean(input.ctmSessionId, 160),
    provider: clean(input.provider, 80) || 'unknown',
    providerRequestIds: requestIds,
    actionHash: clean(input.actionHash, 128),
    processGeneration: finiteMs(input.processGeneration),
    phase: input.phase,
    outcome: input.outcome,
    policyDecision: input.policyDecision == null ? null : input.policyDecision,
    policyTrace,
    delivery: delivery(input.delivery),
    actionSurface: input.actionSurface,
    requestedAtMs: finiteMs(input.requestedAtMs),
    updatedAtMs: finiteMs(input.updatedAtMs),
    terminalAtMs: finiteMs(input.terminalAtMs),
    retry: retry(input.retry),
    reviewerCalls: Math.max(0, Math.min(1, finiteMs(input.reviewerCalls))),
    sequence: finiteMs(input.sequence),
  });
}

function createApprovalEpisode(input = {}) {
  const requestedAtMs = finiteMs(input.requestedAtMs);
  const state = freezeEpisode({
    ...input,
    phase: 'received',
    outcome: 'none',
    policyDecision: null,
    policyTrace: [],
    delivery: { state: 'not_attempted' },
    actionSurface: 'none',
    requestedAtMs,
    updatedAtMs: requestedAtMs,
    terminalAtMs: 0,
    retry: {
      preflightAttempts: 0,
      nextAtMs: 0,
      maxAttempts: input.maxAttempts,
    },
    reviewerCalls: 0,
    sequence: 0,
  });
  const validation = validateApprovalEpisode(state);
  if (!validation.valid) {
    const error = new Error(`Invalid ApprovalEpisodeV2: ${validation.reasonCode}`);
    error.code = 'CTM_APPROVAL_EPISODE_INVALID';
    error.reasonCode = validation.reasonCode;
    throw error;
  }
  return state;
}

function validIdentity(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function validateApprovalEpisode(state) {
  const invalid = reasonCode => ({ valid: false, reasonCode });
  if (!state || typeof state !== 'object' || Array.isArray(state)) return invalid('episode_object_required');
  if (state.schemaVersion !== 2) return invalid('episode_schema_unsupported');
  if (!validIdentity(state.approvalId, 220)) return invalid('approval_id_invalid');
  if (!validIdentity(state.episodeKey, 260)) return invalid('episode_key_invalid');
  if (!validIdentity(state.ctmSessionId, 160)) return invalid('ctm_session_id_invalid');
  if (!PHASE_SET.has(state.phase)) return invalid('phase_invalid');
  if (!OUTCOME_SET.has(state.outcome)) return invalid('outcome_invalid');
  if (state.policyDecision != null && !POLICY_SET.has(state.policyDecision)) return invalid('policy_decision_invalid');
  if (!state.delivery || !DELIVERY_SET.has(state.delivery.state)) return invalid('delivery_state_invalid');
  if (!SURFACE_SET.has(state.actionSurface)) return invalid('action_surface_invalid');
  if (!Number.isSafeInteger(state.sequence) || state.sequence < 0) return invalid('sequence_invalid');
  if (!Number.isSafeInteger(state.requestedAtMs) || state.requestedAtMs < 0) return invalid('requested_at_invalid');
  if (state.phase === 'terminal' && state.outcome === 'none') return invalid('terminal_outcome_required');
  if (state.phase !== 'terminal' && state.outcome !== 'none') return invalid('nonterminal_outcome_forbidden');
  if (state.phase === 'terminal' && !(state.terminalAtMs > 0)) return invalid('terminal_at_required');
  if (state.phase !== 'terminal' && state.terminalAtMs !== 0) return invalid('nonterminal_terminal_at_forbidden');
  if (state.outcome === 'approved' && state.delivery.state !== 'acknowledged') {
    return invalid('approved_requires_acknowledged_delivery');
  }
  if (state.reviewerCalls > 1) return invalid('reviewer_call_limit_exceeded');
  return { valid: true, reasonCode: '' };
}

function violation(state, reason) {
  return { ok: false, violation: reason, state };
}

function terminal(state, event, outcome, patch = {}) {
  return nextState(state, event, {
    ...patch,
    phase: 'terminal',
    outcome,
    terminalAtMs: finiteMs(event.atMs, state.updatedAtMs || state.requestedAtMs || 1) || 1,
  });
}

function nextState(state, event, patch = {}) {
  const candidate = freezeEpisode({
    ...state,
    ...patch,
    delivery: patch.delivery || state.delivery,
    retry: patch.retry || state.retry,
    policyTrace: patch.policyTrace || state.policyTrace,
    updatedAtMs: Math.max(state.updatedAtMs, finiteMs(event.atMs, state.updatedAtMs)),
    sequence: event.sequence,
  });
  const validation = validateApprovalEpisode(candidate);
  if (!validation.valid) return violation(state, validation.reasonCode);
  return { ok: true, state: candidate };
}

function reduceApprovalEpisode(state, event = {}) {
  const validation = validateApprovalEpisode(state);
  if (!validation.valid) return violation(state, validation.reasonCode);
  const sequence = finiteMs(event.sequence, -1);
  if (sequence <= state.sequence) return { ok: true, ignored: 'stale_sequence', state };
  if (sequence !== state.sequence + 1) return violation(state, 'sequence_gap');
  if (state.phase === 'terminal') return { ok: true, ignored: 'terminal', state };

  switch (event.type) {
    case 'admit':
      if (state.phase !== 'received') return violation(state, 'admit_phase_invalid');
      return nextState(state, event, { phase: 'admitted' });

    case 'policy_decided': {
      if (state.phase !== 'admitted') return violation(state, 'policy_phase_invalid');
      if (!POLICY_SET.has(event.decision)) return violation(state, 'policy_decision_invalid');
      const trace = [...state.policyTrace, ...((Array.isArray(event.trace) ? event.trace : [event.reasonCode]).filter(Boolean))];
      return nextState(state, event, {
        phase: 'policy_decided',
        policyDecision: event.decision,
        policyTrace: trace,
      });
    }

    case 'await_evidence':
      if (!['policy_decided', 'awaiting_evidence', 'delivering'].includes(state.phase)) {
        return violation(state, 'evidence_phase_invalid');
      }
      if (['sent', 'acknowledged', 'unknown'].includes(state.delivery.state)) {
        return violation(state, 'delivery_may_have_run');
      }
      return nextState(state, event, {
        phase: 'awaiting_evidence',
        delivery: { ...state.delivery, state: 'not_sent' },
      });

    case 'preflight_unavailable':
      if (state.phase !== 'awaiting_evidence') return violation(state, 'preflight_phase_invalid');
      if (['sent', 'acknowledged', 'unknown'].includes(state.delivery.state)) return violation(state, 'delivery_may_have_run');
      return nextState(state, event, {
        phase: 'awaiting_evidence',
        delivery: { ...state.delivery, state: 'not_sent', reasonCode: clean(event.reasonCode, 120) },
        retry: {
          ...state.retry,
          preflightAttempts: Math.min(state.retry.maxAttempts, state.retry.preflightAttempts + 1),
          nextAtMs: finiteMs(event.nextAtMs),
        },
      });

    case 'delivery_started':
      if (!['policy_decided', 'awaiting_evidence'].includes(state.phase)) return violation(state, 'delivery_phase_invalid');
      if (state.policyDecision !== 'allow') return violation(state, 'delivery_requires_policy_allow');
      if (['sent', 'acknowledged', 'unknown'].includes(state.delivery.state)) return violation(state, 'delivery_may_have_run');
      if (!clean(event.attemptId, 160)) return violation(state, 'delivery_attempt_id_required');
      return nextState(state, event, {
        phase: 'delivering',
        delivery: { ...state.delivery, state: 'not_sent', attemptId: event.attemptId, reasonCode: '' },
      });

    case 'delivery_result': {
      if (state.phase !== 'delivering') return violation(state, 'delivery_result_phase_invalid');
      if (!['not_sent', 'sent', 'acknowledged', 'unknown'].includes(event.deliveryState)) {
        return violation(state, 'delivery_result_state_invalid');
      }
      const mayHaveRun = ['sent', 'acknowledged', 'unknown'].includes(event.deliveryState);
      return nextState(state, event, {
        phase: mayHaveRun ? 'awaiting_provider' : 'awaiting_evidence',
        delivery: {
          ...state.delivery,
          state: event.deliveryState,
          sentAtMs: mayHaveRun ? finiteMs(event.atMs) : state.delivery.sentAtMs,
          acknowledgedAtMs: event.deliveryState === 'acknowledged' ? finiteMs(event.atMs) : state.delivery.acknowledgedAtMs,
          reasonCode: clean(event.reasonCode, 120),
        },
      });
    }

    case 'provider_resolved': {
      const resolution = clean(event.resolution, 40);
      if (!['policy_decided', 'awaiting_provider', 'awaiting_user'].includes(state.phase)) {
        return violation(state, 'provider_resolution_phase_invalid');
      }
      if (resolution === 'accepted') {
        if (state.policyDecision !== 'allow') return violation(state, 'accepted_requires_policy_allow');
        if (!['sent', 'acknowledged', 'unknown'].includes(state.delivery.state)) {
          return violation(state, 'accepted_requires_possible_delivery');
        }
        return terminal(state, event, 'approved', {
          delivery: {
            ...state.delivery,
            state: 'acknowledged',
            acknowledgedAtMs: finiteMs(event.atMs),
            reasonCode: clean(event.reasonCode, 120),
          },
        });
      }
      if (resolution === 'declined') return terminal(state, event, 'denied');
      if (resolution === 'cancelled' || resolution === 'cleared') return terminal(state, event, 'cancelled');
      if (resolution === 'failed') return terminal(state, event, 'provider_failed');
      return violation(state, 'provider_resolution_invalid');
    }

    case 'manual_review_started':
      if (state.reviewerCalls >= 1) return { ok: true, ignored: 'reviewer_already_started', state };
      if (!['policy_decided', 'awaiting_evidence', 'awaiting_provider'].includes(state.phase)) {
        return violation(state, 'manual_review_phase_invalid');
      }
      if (!SURFACE_SET.has(event.actionSurface) || event.actionSurface === 'none') {
        return violation(state, 'manual_review_surface_invalid');
      }
      return nextState(state, event, {
        phase: 'awaiting_user',
        actionSurface: event.actionSurface,
        reviewerCalls: 1,
      });

    case 'reviewer_unavailable':
      if (state.phase !== 'awaiting_user') return violation(state, 'reviewer_result_phase_invalid');
      return terminal(state, event, 'unavailable');

    case 'reviewer_decided':
      if (state.phase !== 'awaiting_user') return violation(state, 'reviewer_result_phase_invalid');
      if (event.decision === 'deny') return terminal(state, event, 'denied');
      if (event.decision !== 'allow') return violation(state, 'reviewer_decision_invalid');
      return nextState(state, event, {
        phase: 'policy_decided',
        policyDecision: 'allow',
        actionSurface: 'none',
      });

    case 'unavailable':
      return terminal(state, event, 'unavailable');

    case 'provider_failed':
      return terminal(state, event, 'provider_failed');

    case 'interrupt':
      return terminal(state, event, 'interrupted');
    case 'cancel':
      return terminal(state, event, 'cancelled');
    case 'expire':
      return terminal(state, event, 'expired');
    case 'supersede':
      return terminal(state, event, 'superseded');
    case 'process_superseded':
      if (finiteMs(event.currentProcessGeneration) <= state.processGeneration) {
        return violation(state, 'process_generation_not_newer');
      }
      return terminal(state, event, 'expired');
    default:
      return violation(state, 'event_type_invalid');
  }
}

module.exports = {
  PHASES,
  OUTCOMES,
  POLICY_DECISIONS,
  DELIVERY_STATES,
  ACTION_SURFACES,
  createApprovalEpisode,
  reduceApprovalEpisode,
  validateApprovalEpisode,
};
