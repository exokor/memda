'use strict';

/*
 * Schema invariants — columns/tables that MUST exist after the named migration, extracted verbatim
 * from packages/agent/brain/migrations.js's createMigrationsModule so that factory stays under its own
 * function-size budget. This is PURE DATA: the array (including its two spreads), its order and its
 * comments are unchanged, and it is still reached only through the real factory's return value.
 */

// Schema invariants — columns/tables that MUST exist after the named migration.
// `ensureSchema()` re-runs the migration when these are missing even if
// PRAGMA user_version says they shouldn't be (e.g. a Dropbox-synced DB
// where the pragma got bumped on machine A but the ALTER's effect was
// lost in a sync conflict). Pragma-trust is fast but fragile; this is
// the verify-the-actual-state belt around it.
const SCHEMA_INVARIANTS = [ ...require('./mcp-usage-schema').SCHEMA_INVARIANTS, ...require('./github-connection-schema').SCHEMA_INVARIANTS,
  // Migration 110's two projection columns. Each
  // names a COLUMN created by that migration, so a lost ALTER is detected and the migration re-run.
  ...require('./agent-memory-integrity-schema').SCHEMA_INVARIANTS,
  // Migration 112's two additive
  // columns. Each names a COLUMN created by that migration, so a lost ALTER (the Dropbox-sync
  // desync this array exists for) is detected and the migration re-run.
  ...require('./task-routing-schema').SCHEMA_INVARIANTS,
  // Migration 114's two `model_defaults` stored-choice columns. Each names a COLUMN created by that
  // migration, so a lost ALTER (the Dropbox-sync desync this array exists for) is detected and the
  // migration re-run.
  ...require('./model-defaults-choice-schema').SCHEMA_INVARIANTS,
  { migration: 71, table: 'usage_observations', column: 'accounting_metadata_json' },
  { migration: 71, table: 'usage_tariff_snapshots', column: 'payload_json' },
  { migration: 71, table: 'usage_price_evidence', column: 'payload_json' },
  { migration: 71, table: 'usage_budget_targets', column: 'payload_json' },
  { migration: 71, table: 'usage_billing_reports', column: 'payload_json' },
  { migration: 71, table: 'usage_reporting_jobs', column: 'payload_json' },
  { migration: 75, table: 'worker_route_capabilities', column: 'capabilities_json' },
  { migration: 76, table: 'worker_route_capability_evidence', column: 'evidence_json' },
  { migration: 78, table: 'conversation_subscriber_desired_v2', column: 'stable_key' },
  { migration: 78, table: 'memories', column: 'extraction_attempts' },
  { migration: 81, table: 'knowledge_fts', column: 'subject' },
  { migration: 81, table: 'knowledge_recall', column: 'surface' },
  { migration: 87, table: 'delegate_model_prefs', column: 'effort' },
  // Migration 89 — run-failure + tool-usage instrumentation.
  // The mcp_tool_usage rows name `day` (the table's PK head) because that column is
  // created by the same migration; any of the six would do.
  { migration: 89, table: 'skill_executions', column: 'error_class' },
  { migration: 89, table: 'skill_executions', column: 'artifact_path' },
  { migration: 89, table: 'memories', column: 'occurred_at_ms' },
  { migration: 89, table: 'mcp_tool_usage', column: 'day' },
  // Migration 90 — the Inbox record. Two rows, one per
  // migration-89 style: the table (its PK head `id`) and the indexed column
  // `state` that idx_inbox_state leads with. An invariant naming the INDEX
  // itself would never verify — SQLite cannot SELECT from an index name — and
  // would re-run migration 90 on every boot.
  { migration: 90, table: 'inbox_items', column: 'id' },
  { migration: 90, table: 'inbox_items', column: 'state' },
  // Migration 91 — the Jobs record. Same two-row style:
  // the table's PK head, plus the column idx_jobs_due leads with (naming the
  // index itself would never verify) and the job_runs side of the pair.
  { migration: 91, table: 'jobs', column: 'id' },
  { migration: 91, table: 'jobs', column: 'next_run_at_ms' },
  { migration: 91, table: 'job_runs', column: 'id' },
  { migration: 91, table: 'job_runs', column: 'status' },
  // Migration 92 — the policy + approval pair. Same
  // two-row style per table: the PK head, plus the column the table's index
  // leads with (an invariant naming the INDEX itself would never verify —
  // SQLite cannot SELECT from an index name — and would re-run migration 92 on
  // every boot).
  { migration: 92, table: 'action_policies', column: 'id' },
  { migration: 92, table: 'action_policies', column: 'capability' },
  { migration: 92, table: 'approvals', column: 'id' },
  { migration: 92, table: 'approvals', column: 'state' },
  // Migration 93 — the Connections record. Same two-row
  // style: the table's PK head `kind`, plus the CHECK-constrained `state` column
  // every reader branches on. An invariant naming an INDEX would never verify —
  // SQLite cannot SELECT from an index name — and would re-run migration 93 on
  // every boot.
  { migration: 93, table: 'connections', column: 'kind' },
  { migration: 93, table: 'connections', column: 'state' },
  // Migration 94 — the Slack inbound page-walk record.
  // Same two-row style: the PK head `team_id`, plus the CHECK-constrained `lane`
  // column every reader branches on. An invariant naming an INDEX would never
  // verify — SQLite cannot SELECT from an index name — and would re-run migration
  // 94 on every boot.
  { migration: 94, table: 'slack_cursors', column: 'team_id' },
  { migration: 94, table: 'slack_cursors', column: 'lane' },
  // Migration 95 — the chat thread record plus the two
  // Message columns. Three rows, one per touched table/column: the PK head
  // `id`, the CHECK-constrained `kind` every reader branches on, and
  // `chat_messages.context_sources_json`. An invariant naming an INDEX would
  // never verify — SQLite cannot SELECT from an index name — and would re-run
  // migration 95 on every boot.
  { migration: 95, table: 'chat_threads', column: 'id' },
  { migration: 95, table: 'chat_threads', column: 'kind' },
  { migration: 95, table: 'chat_messages', column: 'context_sources_json' },
  { migration: 95, table: 'chat_messages', column: 'stop_reason' },
  // (migration 1's `tasks.skill` invariant is dropped with the table in migration 97)
  { migration: 1, table: 'skills', column: 'config_values' },
  { migration: 6, table: 'skills', column: 'auth_profile_id' },
  { migration: 8, table: 'model_providers', column: 'auth_method' },
  { migration: 9, table: 'agent_runner_evaluations', column: 'runner_id' },
  { migration: 10, table: 'eval_benchmark_runs', column: 'dataset_version' },
  { migration: 14, table: 'channel_message_events', column: 'channel' },
  { migration: 15, table: 'model_registry', column: 'source' },
  { migration: 31, table: 'model_registry', column: 'cost_per_1m_cache_read' },
  { migration: 17, table: 'model_usage_ledger', column: 'id' },
  { migration: 18, table: 'chat_branches', column: 'updated_at_ms' },
  // (migration 19's chat_branch_events/chat_branch_state are dropped in migration 21)
  { migration: 20, table: 'chat_messages', column: 'parent_uuid' },
  { migration: 24, table: 'chat_message_parts', column: 'part_type' },
  { migration: 25, table: 'model_routing_policies', column: 'id' },
  { migration: 25, table: 'model_routing_policy_routes', column: 'policy_id' },
  { migration: 26, table: 'runtime_work_items', column: 'kind' },
  { migration: 27, table: 'slack_conversation_aliases', column: 'channel_id' },
  { migration: 27, table: 'channel_outbound_locks', column: 'content_hash' },
  { migration: 28, table: 'skills', column: 'auto_disabled_attempts' },
  { migration: 28, table: 'skills', column: 'last_probe_at' },
  { migration: 29, table: 'channel_message_events', column: 'attempts' },
  // (migration 30's `task_runs.status` invariant is dropped with the table in migration 97)
  { migration: 34, table: 'chat_messages', column: 'session_seq' },
  { migration: 34, table: 'conversation_sessions', column: 'id' },
  { migration: 35, table: 'routing_workflows', column: 'shadow_budget_usd' },
  { migration: 35, table: 'routing_workflow_nodes', column: 'delivery' },
  { migration: 35, table: 'routing_workflow_runs', column: 'waiting_for' },
  { migration: 35, table: 'routing_workflow_decisions', column: 'decision_type' },
  { migration: 36, table: 'conversation_turns', column: 'parent_turn_id' },
  { migration: 36, table: 'conversation_turns', column: 'source_message_id' },
  { migration: 36, table: 'conversation_attempts', column: 'source_message_id' },
  { migration: 36, table: 'conversation_context_snapshots', column: 'head_uuid' },
  { migration: 37, table: 'routing_workflow_bandit_events', column: 'action' },
  { migration: 37, table: 'routing_workflow_launch_state', column: 'mode' },
  { migration: 37, table: 'routing_workflow_launch_events', column: 'outcome' },
  { migration: 37, table: 'routing_workflows', column: 'bandit_cost_lambda' },
  { migration: 38, table: 'routing_workflow_bandit_readiness', column: 'ips_sanity_checked' },
  { migration: 39, table: 'conversation_turns', column: 'erased_at' },
  { migration: 39, table: 'conversation_attempts', column: 'erased_at' },
  { migration: 40, table: 'conversation_sessions', column: 'context_generation' },
  { migration: 40, table: 'conversation_turns', column: 'origin_turn_id' },
  { migration: 40, table: 'conversation_attempts', column: 'origin_attempt_id' },
  { migration: 40, table: 'conversation_context_snapshots', column: 'token_source' },
  { migration: 40, table: 'conversation_context_generations', column: 'generation' },
  { migration: 41, table: 'conversation_item_sources', column: 'source_message_id' },
  { migration: 41, table: 'conversation_materializations', column: 'status' },
  { migration: 42, table: 'conversation_item_sources', column: 'payload_hash' },
  { migration: 43, table: 'memories', column: 'trigger_hint' },
  { migration: 43, table: 'memories_recall_hints_fts', column: 'trigger_hint' },
  { migration: 47, table: 'memories', column: 'consolidated_at' },
  { migration: 59, table: 'memories', column: 'embed_failed_count' },
  { migration: 60, table: 'turn_events', column: 'event_id' }, { migration: 60, table: 'turn_snapshots', column: 'last_seq' }, { migration: 60, table: 'turn_event_outbox', column: 'destination' }, { migration: 61, table: 'agent_run_shadow_observations', column: 'observation_id' },
  { migration: 62, table: 'model_route_groups', column: 'vendor_type' },
  { migration: 67, table: 'model_routing_policies', column: 'inputs_generation' }, { migration: 77, table: 'model_routing_policies', column: 'seeded_at' },
  { migration: 64, table: 'model_facts', column: 'context_window' },
  { migration: 65, table: 'conversation_context_snapshots', column: 'context_window_source' },
  { migration: 49, table: 'conversation_sessions', column: 'content_generation' },
  { migration: 49, table: 'conversation_sessions', column: 'purge_fenced' },
  { migration: 49, table: 'conversation_artifact_provenance', column: 'artifact_id' },
  { migration: 49, table: 'conversation_attachment_refs', column: 'attachment_id' },
  { migration: 50, table: 'conversation_artifact_provenance', column: 'source_message_id' },
  { migration: 51, table: 'skills', column: 'archived_at' },
  { migration: 51, table: 'skills', column: 'archive_reason' },
  { migration: 51, table: 'skills', column: 'restore_enabled' },
  { migration: 52, table: 'conversation_events', column: 'generation' },
  { migration: 53, table: 'eval_benchmark_runs', column: 'harness_id' },
  { migration: 54, table: 'knowledge', column: 'metadata_json' },
  // (migration 30's `task_events.event_type` invariant is dropped with the table in
  // migration 99. Leaving the row would make invariant repair replay the
  // ladder to re-add a column on a dropped table.)
  // (migration 30's `task_notifications.policy` invariant is dropped with the table in migration 97)
  { migration: 68, table: 'model_providers', column: 'ca_cert_pem' },
  { migration: 69, table: 'model_providers', column: 'max_output_tokens' },
  { migration: 69, table: 'model_providers', column: 'reasoning_field' },
  { migration: 69, table: 'model_providers', column: 'reasoning_effort_default' },
  { migration: 70, table: 'model_usage_ledger', column: 'cache_write_input_tokens' },
  { migration: 70, table: 'model_usage_ledger', column: 'cache_write_5m_input_tokens' },
  { migration: 70, table: 'model_usage_ledger', column: 'cache_write_1h_input_tokens' },
  { migration: 70, table: 'model_usage_ledger', column: 'origin_prompt_id' },
  { migration: 70, table: 'model_usage_ledger', column: 'agent_run_id' },
  { migration: 70, table: 'model_usage_ledger', column: 'parent_agent_run_id' },
  { migration: 70, table: 'model_usage_ledger', column: 'execution_id' },
  { migration: 70, table: 'model_usage_ledger', column: 'requested_model_id' },
  { migration: 70, table: 'model_usage_ledger', column: 'usage_final' },
  { migration: 70, table: 'model_usage_ledger', column: 'normalization_version' },
  { migration: 70, table: 'model_usage_ledger', column: 'raw_usage_json' },
  { migration: 72, table: 'model_identity', column: 'identity_id' },
  { migration: 72, table: 'model_identity_map', column: 'identity_id' },
];

module.exports = { SCHEMA_INVARIANTS };
