'use strict';

const APPROVAL_DECISION_ADDITIVE_COLUMNS = Object.freeze([
  "memda_request_id TEXT DEFAULT ''", "memda_session_id TEXT DEFAULT ''",
  "permission_schema_version INTEGER NOT NULL DEFAULT 1", "permission_context_id TEXT DEFAULT ''",
  "turn_id TEXT DEFAULT ''", "action_hash TEXT DEFAULT ''", "plan_hash TEXT DEFAULT ''",
  "intent_hash TEXT DEFAULT ''", "intent_revision INTEGER NOT NULL DEFAULT 0",
  "resolution_id TEXT DEFAULT ''", "resolution_decision TEXT DEFAULT ''", "resolution_mode TEXT DEFAULT ''",
  "forward_state TEXT DEFAULT ''", "forward_updated_at TEXT", "approval_option_flags INTEGER NOT NULL DEFAULT 0",
  "reason_code TEXT DEFAULT ''", "policy_revision TEXT DEFAULT ''", "analysis_revision TEXT DEFAULT ''",
  "state_revision INTEGER NOT NULL DEFAULT 1", "result_status INTEGER NOT NULL DEFAULT 0",
  "result_code TEXT NOT NULL DEFAULT ''", "result_flags INTEGER NOT NULL DEFAULT 0",
  "result_reason TEXT NOT NULL DEFAULT ''", "provider_turn_id TEXT DEFAULT ''", "runtime_turn_id TEXT DEFAULT ''",
  "perm_rule_id INTEGER DEFAULT NULL",
]);

function ensureApprovalDecisionColumns(addColumn) {
  for (const definition of APPROVAL_DECISION_ADDITIVE_COLUMNS) addColumn('approval_decisions', definition);
}

module.exports = { APPROVAL_DECISION_ADDITIVE_COLUMNS, ensureApprovalDecisionColumns };
