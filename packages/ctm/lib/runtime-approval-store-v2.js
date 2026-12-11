'use strict';

const SCHEMA_COLUMNS_SQL = `
      episode_key TEXT DEFAULT '',
      provider_request_ids_digest TEXT DEFAULT '',
      action_hash TEXT DEFAULT '',
      phase TEXT NOT NULL DEFAULT 'received',
      outcome TEXT NOT NULL DEFAULT 'none',
      policy_decision TEXT DEFAULT '',
      delivery_state TEXT NOT NULL DEFAULT 'not_attempted',
      delivery_attempt_id TEXT DEFAULT '',
      delivery_reason_code TEXT DEFAULT '',
      preflight_attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
      action_surface TEXT NOT NULL DEFAULT 'none',
      process_generation INTEGER NOT NULL DEFAULT 0,
      sequence INTEGER NOT NULL DEFAULT 0,
      reason_code TEXT,
      decision_actor TEXT,`;

const COLUMN_MIGRATIONS = Object.freeze([
  "episode_key TEXT DEFAULT ''",
  "provider_request_ids_digest TEXT DEFAULT ''",
  "action_hash TEXT DEFAULT ''",
  "phase TEXT NOT NULL DEFAULT 'received'",
  "outcome TEXT NOT NULL DEFAULT 'none'",
  "policy_decision TEXT DEFAULT ''",
  "delivery_state TEXT NOT NULL DEFAULT 'not_attempted'",
  "delivery_attempt_id TEXT DEFAULT ''",
  "delivery_reason_code TEXT DEFAULT ''",
  'preflight_attempts INTEGER NOT NULL DEFAULT 0',
  'max_attempts INTEGER NOT NULL DEFAULT 3',
  'next_retry_at_ms INTEGER NOT NULL DEFAULT 0',
  "action_surface TEXT NOT NULL DEFAULT 'none'",
  'process_generation INTEGER NOT NULL DEFAULT 0',
  'sequence INTEGER NOT NULL DEFAULT 0',
  'terminal_at_ms INTEGER NOT NULL DEFAULT 0',
  // WHY an
  // ask/park/escalate row was raised and WHO decided it — nullable TEXT, so a
  // row written before this change keeps NULL (no backfill on ALTER ADD COLUMN).
  //
  // The actor column is `decision_actor`, NOT `decided_by`. The v2 minimized
  // schema reserves `decided_by` (with `source_event_id`/`prompt`/`tool_name`/
  // `decision`/`metadata_json`) on THIS table as a *legacy payload-v1 marker*:
  //   * tools/conversation-storage-v2-migration.js:1169 `_prohibitedColumns(ctm)`
  //     makes the conversation-storage service entry's completed-marker inspection
  //     report `prohibited_columns` (RERUN_CLASS), so every second boot re-runs the
  //     whole v2 migration instead of `skipped: 'already_complete'`; and
  //   * db/parts/04-runtime-kernel.js:506 `_rebuildRuntimeKernelPayloadTablesV2`
  //     REBUILDS ctm_runtime_approvals whenever a prohibited column is present,
  //     copying only the eight identity/timestamp columns -- a boot would silently
  //     drop the value.
  // The verdict's own vocabulary is unchanged: callers still pass `decidedBy` and
  // parseRow still exposes `decidedBy`/`decided_by` (see below), so only the
  // physical column name differs. `reason_code` is not reserved and needs no alias.
  'reason_code TEXT',
  'decision_actor TEXT',
]);

const UPSERT_SQL = `
  INSERT INTO ctm_runtime_approvals (
    approval_id, ctm_session_id, agent_session_id, turn_id, status,
    episode_key, provider_request_ids_digest, action_hash, phase, outcome,
    policy_decision, delivery_state, delivery_attempt_id, delivery_reason_code,
    preflight_attempts, max_attempts, next_retry_at_ms, action_surface,
    process_generation, sequence, requested_at_ms, resolved_at_ms, terminal_at_ms,
    updated_at_ms, reason_code, decision_actor
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(approval_id) DO UPDATE SET
    ctm_session_id = excluded.ctm_session_id,
    agent_session_id = excluded.agent_session_id,
    turn_id = excluded.turn_id,
    status = excluded.status,
    episode_key = excluded.episode_key,
    provider_request_ids_digest = excluded.provider_request_ids_digest,
    action_hash = excluded.action_hash,
    phase = excluded.phase,
    outcome = excluded.outcome,
    policy_decision = excluded.policy_decision,
    delivery_state = excluded.delivery_state,
    delivery_attempt_id = excluded.delivery_attempt_id,
    delivery_reason_code = excluded.delivery_reason_code,
    preflight_attempts = excluded.preflight_attempts,
    max_attempts = excluded.max_attempts,
    next_retry_at_ms = excluded.next_retry_at_ms,
    action_surface = excluded.action_surface,
    process_generation = excluded.process_generation,
    sequence = excluded.sequence,
    requested_at_ms = MIN(ctm_runtime_approvals.requested_at_ms, excluded.requested_at_ms),
    resolved_at_ms = excluded.resolved_at_ms,
    terminal_at_ms = excluded.terminal_at_ms,
    updated_at_ms = excluded.updated_at_ms,
    reason_code = COALESCE(excluded.reason_code, ctm_runtime_approvals.reason_code),
    decision_actor = COALESCE(excluded.decision_actor, ctm_runtime_approvals.decision_actor)
  WHERE NOT (ctm_runtime_approvals.phase = 'terminal')
    AND (
      excluded.sequence > ctm_runtime_approvals.sequence
      OR (
        excluded.sequence = 0
        AND ctm_runtime_approvals.sequence = 0
        AND (
          ctm_runtime_approvals.ctm_session_id IS NOT excluded.ctm_session_id
          OR ctm_runtime_approvals.agent_session_id IS NOT excluded.agent_session_id
          OR ctm_runtime_approvals.turn_id IS NOT excluded.turn_id
          OR ctm_runtime_approvals.status IS NOT excluded.status
          OR ctm_runtime_approvals.episode_key IS NOT excluded.episode_key
          OR ctm_runtime_approvals.provider_request_ids_digest IS NOT excluded.provider_request_ids_digest
          OR ctm_runtime_approvals.action_hash IS NOT excluded.action_hash
          OR ctm_runtime_approvals.phase IS NOT excluded.phase
          OR ctm_runtime_approvals.outcome IS NOT excluded.outcome
          OR ctm_runtime_approvals.policy_decision IS NOT excluded.policy_decision
          OR ctm_runtime_approvals.delivery_state IS NOT excluded.delivery_state
          OR ctm_runtime_approvals.delivery_attempt_id IS NOT excluded.delivery_attempt_id
          OR ctm_runtime_approvals.delivery_reason_code IS NOT excluded.delivery_reason_code
          OR ctm_runtime_approvals.preflight_attempts IS NOT excluded.preflight_attempts
          OR ctm_runtime_approvals.max_attempts IS NOT excluded.max_attempts
          OR ctm_runtime_approvals.next_retry_at_ms IS NOT excluded.next_retry_at_ms
          OR ctm_runtime_approvals.action_surface IS NOT excluded.action_surface
          OR ctm_runtime_approvals.process_generation IS NOT excluded.process_generation
          OR ctm_runtime_approvals.requested_at_ms IS NOT excluded.requested_at_ms
          OR ctm_runtime_approvals.resolved_at_ms IS NOT excluded.resolved_at_ms
          OR ctm_runtime_approvals.terminal_at_ms IS NOT excluded.terminal_at_ms
          OR (excluded.reason_code IS NOT NULL AND ctm_runtime_approvals.reason_code IS NOT excluded.reason_code)
          OR (excluded.decision_actor IS NOT NULL AND ctm_runtime_approvals.decision_actor IS NOT excluded.decision_actor)
        )
      )
    )
`;

function parseRow(row) {
  return {
    episodeKey: row.episode_key || '', episode_key: row.episode_key || '',
    providerRequestIdsDigest: row.provider_request_ids_digest || '',
    provider_request_ids_digest: row.provider_request_ids_digest || '',
    actionHash: row.action_hash || '', action_hash: row.action_hash || '',
    phase: row.phase || 'received', outcome: row.outcome || 'none',
    policyDecision: row.policy_decision || '', policy_decision: row.policy_decision || '',
    deliveryState: row.delivery_state || 'not_attempted', delivery_state: row.delivery_state || 'not_attempted',
    deliveryAttemptId: row.delivery_attempt_id || '', delivery_attempt_id: row.delivery_attempt_id || '',
    deliveryReasonCode: row.delivery_reason_code || '', delivery_reason_code: row.delivery_reason_code || '',
    preflightAttempts: Number(row.preflight_attempts || 0), preflight_attempts: Number(row.preflight_attempts || 0),
    maxAttempts: Number(row.max_attempts || 3), max_attempts: Number(row.max_attempts || 3),
    nextRetryAtMs: Number(row.next_retry_at_ms || 0), next_retry_at_ms: Number(row.next_retry_at_ms || 0),
    actionSurface: row.action_surface || 'none', action_surface: row.action_surface || 'none',
    processGeneration: Number(row.process_generation || 0), process_generation: Number(row.process_generation || 0),
    sequence: Number(row.sequence || 0),
    terminalAtMs: Number(row.terminal_at_ms || 0), terminal_at_ms: Number(row.terminal_at_ms || 0),
    // A row written before has NULL here — readers get '' and never throw.
    reasonCode: row.reason_code || '', reason_code: row.reason_code || '',
    // The physical column is `decision_actor` (see COLUMN_MIGRATIONS); `decidedBy`/
    // `decided_by` stay the record vocabulary every reader already uses.
    decisionActor: row.decision_actor || '', decision_actor: row.decision_actor || '',
    decidedBy: row.decision_actor || '', decided_by: row.decision_actor || '',
  };
}

// `reason_code` is read from the normalized record's TOP-LEVEL field
// first — normalizeApprovalRecord (lib/runtime-contract.js) now carries
// `reasonCode`, so a verdict's reason survives the normalizer on the upsert path.
// The record's own `metadata.reasonCode` stays as the fallback for callers/rows
// that still pass it that way (lib/runtime-approval-recorder.js), and a row with
// neither is written NULL (never '').
function _reasonCodeOf(value) {
  if (value && value.reasonCode) return value.reasonCode;
  return (value && value.metadata && value.metadata.reasonCode) || null;
}

// The actor arrives on the record as `decidedBy` (the normalizer's vocabulary) and
// lands in the `decision_actor` column -- never `decided_by`, which is a reserved
// legacy-payload name on this table (see COLUMN_MIGRATIONS). A record with no actor
// writes NULL, so the upsert's COALESCE keeps an earlier stamp.
function upsertArgs(value, now) {
  return [
    value.approvalId, value.ctmSessionId, value.agentSessionId, value.turnId, value.status,
    value.episodeKey, value.providerRequestIdsDigest, value.actionHash, value.phase, value.outcome,
    value.policyDecision, value.deliveryState, value.deliveryAttemptId, value.deliveryReasonCode,
    value.preflightAttempts, value.maxAttempts, value.nextRetryAtMs, value.actionSurface,
    value.processGeneration, value.sequence, value.requestedAtMs, value.resolvedAtMs,
    value.terminalAtMs, now,
    _reasonCodeOf(value), value.decidedBy || null,
  ];
}

function terminalOutcome(status) {
  if (status === 'approved') return 'approved';
  if (status === 'denied') return 'denied';
  if (status === 'expired') return 'expired';
  if (status === 'superseded') return 'superseded';
  return 'cancelled';
}

module.exports = {
  SCHEMA_COLUMNS_SQL,
  COLUMN_MIGRATIONS,
  UPSERT_SQL,
  parseRow,
  upsertArgs,
  terminalOutcome,
};
