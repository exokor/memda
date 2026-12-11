'use strict';

const path = require('node:path');
const { scriptFile } = require('@memda/shared/repo-root');

// The CTM package directory, and the one schema source that lives OUTSIDE it: the restart preflight's
// retained-history guard, at the repository ROOT (the export moves this package under `packages/` and
// renames that root script directory `scripts` -> `tools`). Both are DERIVED rather than spelled: the
// list below is written relative to the PACKAGE directory, while the guard file's own path comes from
// `packages/shared/repo-root.js`'s `scriptFile()` -- a repo-root RESOLVER, not a literal `'scripts'` segment --
// so it lands on the right file in both layouts without the export's path-literal pass having to walk
// or rewrite anything here (tools/repo-root-join-lint.js forbids the literal this replaced). `path.relative`
// against the package directory then spells the result the way each tree spells it.
const PKG_DIR = path.resolve(__dirname, '..');
const GUARD_FILE = path.relative(PKG_DIR, scriptFile('conversation-storage-v2-migration.js', __dirname));

// Files whose CREATE TABLE / CREATE VIRTUAL TABLE statements make up the live
// schema. Paths are relative to packages/ctm. Kept as an explicit,
// reviewable list (not a directory scan) so a new schema file silently
// missing from this list is a conscious omission, not an accident — the gate
// test's own file list should stay in sync with this one. The completeness
// half of that wish is now enforced: tests/migrate-column-classes.test.js's
// source-tree guard sweeps packages/ctm/lib + db (and packages/agent/brain*,
// packages/agent/lib) for a real CREATE TABLE and fails on a file that is in neither
// this list, the generator's fresh-build module list, nor its reviewed
// exemption list with a reason — a missing entry is a failing test, not an
// accident (the burn-down entry below was found exactly that way).
const SCHEMA_SOURCE_FILES = Object.freeze([
  'lib/migrations/peer-host-history.js',
  // db.js is a split loader (tools/split-file.js): its schema text is the composed
  // program its parts and init files hold, read through bin/ctm-server-source.js.
  'db.js',
  'lib/migrations/queue-session-origin.js',
  'lib/transcript-store.js',
  'lib/conversation-store-v2.js',
  'lib/conversation-session-generation-schema.js',
  'lib/migrations/v44-conversation-history-lifetime.js',
  'lib/migrations/v31-conversation-turn-index.js', 'lib/migrations/v33-session-durability.js',
  'lib/memda-history-cutover-v2.js',
  'lib/conversation-source-registry.js',
  'lib/mobile-push-store.js',
  'lib/mobile-auth-device-tokens.js', // Hand-split: the mobile-auth DDL moved here from lib/mobile-auth-store.js
  'lib/feedback-store.js',
  'lib/resource-lease.js',
  'lib/remote-relay-store.js',
  'lib/session-rows-dedup-migration.js',
  'lib/storage/prompt-harvest.js',
  'lib/migrations/dc-legacy-row-store-upgrade.js',
  'lib/migrations/dc-legacy-upgrade-settings.js',
  'lib/migrations/v1-schema-split.js',
  'lib/migrations/v6-session-model-preferences.js',
  'lib/migrations/v43-terminal-draft-request-cancellations.js',
  'lib/migrations/terminal-draft-delivery-ledger-schema.js',
  'lib/migrations/v13-canonical-row-ownership.js',
  'lib/migrations/v19-session-runtime-shadow-evidence.js', 'lib/migrations/v20-session-runtime-authority-evidence.js',
  'lib/migrations/v28-review-repos.js',
  'lib/migrations/v38-session-workspace-activity.js', 'lib/migrations/v39-microsoft-owner-auth.js',
  'lib/migrations/v40-session-lead-effort.js', 'lib/storage/session-lead-effort-store.js', 'lib/migrations/v41-conversation-usage-turn-changes.js', 'lib/migrations/v42-coding-session-model-state.js', 'lib/storage/coding-session-model-store.js',
  'lib/migrations/v45-session-lead-route.js', 'lib/storage/session-lead-route-store.js',
  'lib/migrations/v46-session-lead-token.js',
  'lib/migrations/v48-delegate-pref-mirror.js', 'lib/storage/delegate-pref-mirror-store.js',
  'lib/migrations/v47-remote-command-receipts.js',
  'lib/migrations/v49-coding-model-transitions.js',
  'lib/migrations/v52-coding-session-launch-generations.js',
  'lib/migrations/v53-session-model-intent.js',
  'lib/migrations/v54-session-lead-model.js',
  'lib/migrations/v56-host-samples-and-machine-pool.js',
  'lib/migrations/v57-delegate-pref-mirror-opencode.js',
  'lib/migrations/v58-subagent-launch-native-subagents.js',
  'lib/migrations/v59-coding-session-model-state-dsh.js',
  'lib/migrations/v60-delegate-pref-mirror-dsh.js',
  'lib/migrations/v61-conversation-item-clock.js', // shared-memory: conversation replica clock
  'lib/migrations/v62-prompt-origin.js', // memory-integrity: the prompt-origin journal + coverage ledger (core)
  'lib/migrations/v63-conversation-origin-custody.js', // memory-integrity: canonical source custody column + window index (firehose)
  'lib/migrations/v62-session-edit-paths.js', // The lead's edit paths (`redone` signal)
  'lib/migrations/v63-machine-self-outbound-only.js', // The explicit outbound-only machine marker
  'lib/migrations/v64-program-store.js', // The six program-store tables
  'lib/migrations/hub-role.js', // hub_role, hub_role_operations, machine_responsibilities
  'lib/migrations/population-history.js', // The linear history journal's five ensure-only tables
  'lib/migrations/v66-program-peer.js', // program_member_claims + program_inbox + the two ensure-only program_lanes columns
  'lib/migrations/v103-program-launch.js', // Remote-lane placement: the ensure-only program_launch_receipts table (the box's exactly-once launch receipt) plus program_member_claims.origin, created on first launch rather than by a ladder step — this is their live schema (the thin store lib/storage/program-launch-store.js calls this module and holds no DDL).
  'lib/migrations/v105-program-forward-outbox.js', // Remote-lane placement: the ensure-only program_forward_outbox table (the box's report-delivery buffer, keyed by delivery_id), created on first forward to an unreachable home rather than by a ladder step — this is its live schema (the thin store lib/storage/program-forward-outbox-store.js calls this module and holds no DDL).
  'lib/migrations/v106-real-life-approvals.js', // The ensure-only real_life_approvals table (the ONE exception path for the "no real-life examples" rule) + its active-key partial unique index, created on first mint rather than by a ladder step — this is its live schema (the thin store lib/real-life/approvals-store.js calls this module and holds no DDL).
  'lib/migrations/v107-session-artifacts.js', // The ensure-only session_artifacts ledger (external documents/tickets/PRs/files a session touched) + its recency index + its external-content FTS5 index and the three sync triggers, created on first write rather than by a ladder step — this is its live schema (the thin store lib/storage/session-artifacts-store.js calls this module and holds no DDL).
  'lib/migrations/v108-session-artifacts-backfill.js', // The ensure-only backfill PROGRESS tables (session_artifacts_backfill + session_artifacts_backfill_state), created on the job's first use rather than by a ladder step — this is their live schema (lib/session-artifacts/auto-backfill.js calls this module and holds no DDL).
  'lib/migrations/v67-session-ask-machines.js', // box-asks-box: the two ensure-only session_asks machine columns
  'lib/migrations/v68-program-watch-machine.js', // The one ensure-only program_watches machine column
  'lib/migrations/v69-ruling-provenance.js', // The six ensure-only program_rulings provenance columns
  'lib/migrations/v68-program-questions.js', // The question ledger's program_reports.decision_json + program_questions
  'lib/migrations/v70-owner-questions.js', // The ensure-only owner_questions table + its open index
  'lib/migrations/v71-oneoff-attempts.js', // The ensure-only oneoff_attempts ledger + its state index
  'lib/migrations/v84-oneoff-attempts-families.js', // The ensure-only in-place widening of oneoff_attempts' family/work_kind CHECKs for the self_restart_debugger family (rebuilds the narrow table, rows kept)
  'lib/migrations/v85-lane-trials.js', // The ensure-only lane trial tables (lane_trials, lane_trial_enrollments, checkpoint_reviews)
  'lib/migrations/v86-lane-final-reviews.js', // The ensure-only enforced final-review tables (lane_final_reviews, lane_review_findings)
  'lib/migrations/v88-lane-final-review-slot.js', // The ensure-only reviewer_slot column + the widened lane_final_reviews_open index (final cut, second level)
  'lib/migrations/v89-lane-outcome-policy-columns.js', // The 20 ensure-only policy columns on program_lane_outcomes (cell/pair/role/review/cost/escapes), added after v78's base table
  'lib/migrations/v90-lane-review-ledger.js', // The ensure-only lane_review_doubt_checks ledger (one row per verdict doubts[] row), created strictly after v86's lane_final_reviews (its FK target)
  'lib/migrations/v91-probe-receipts.js', // The ensure-only probe_receipts ledger (one row per probe-door call) + its lane index, created by the boot ensures catalog ('probe-receipts')
  'lib/migrations/v92-session-title-ai-state.js', // The four ensure-only AI-title bookkeeping columns on ctm_sessions (title_ai_msg_count/generations/attempts/next_at), guarded-ALTERed by the boot ensures catalog; renumbered v91 -> v92 by the main merge (main's v91-probe-receipts holds the number)
  'lib/migrations/v93-routing-measurements.js', // The ensure-only routing measurement store (routing_studies, routing_item_labels, routing_measurements + index), created by the boot ensures catalog ('routing-measurements')
  'lib/migrations/v95-pool-credentials.js', // The ensure-only pool_credential_envelopes (hub ciphertext) + pool_credential_local (per-machine item ledger) pair, created by the boot ensures catalog ('pool-credentials')
  'lib/migrations/v97-program-followups.js', // The ensure-only program_followups record + its two indexes and the two owner_questions link columns, created by the boot ensures catalog ('program-followups') and by lib/storage/program-store.js#ensureProgramStore on first use
  'lib/migrations/v98-session-links.js', // The ensure-only session_links ledger (one row per caller/target/kind) + its target index, created by the boot ensures catalog ('session-links'). v94/v96 are absent on purpose — they are CREATE INDEX-only; this one has a CREATE TABLE. Listed because it is the live schema for that table, not because the ladder reaches it.
  'lib/migrations/v98-machine-pairing-requests.js', // "Reverse join": the ensure-only machine_pairing_requests reverse-join ledger (durable, single-use, ten-minute request) + its two indexes, created by the boot ensures catalog ('machine-pairing-requests')
  'lib/migrations/v101-access-method-prefs.js', // The ensure-only access_method_prefs (per-box owner choice) + access_method_changes (Undo ledger) pair and its (method, at) index, created by the boot ensures catalog ('access-method-prefs') and by lib/access-method-prefs.js on first use
  'lib/migrations/v102-box-identity.js', // The ensure-only `machine_self.box_uuid` guarded-ALTER and the `pool_box_ids` instance_id → box_uuid map, created on the machines-registry ensure pass (db/parts/06-current-hosted.js `_ensureMachineRegistrySchema`, so a fresh initDb carries both) and by lib/box-identity.js on first use

  'lib/migrations/v69-agent-doc-writes.js', // The ensure-only agent document-write register (agent_doc_write_payloads + agent_doc_write_scans)
  'lib/migrations/v72-turn-routes.js', // The ensure-only turn-route ledger (route decisions + tool-name counts)
  'lib/migrations/v74-session-groups.js', // The ensure-only session_groups + session_group_members pair and its group index
  'lib/migrations/v75-lead-model-pin-scans.js', // The ensure-only lead_model_pin_scans table (the durable no-echo scan offset), created by lib/storage/session-lead-model-store.js on first write
  'lib/migrations/v76-memory-injections.js', // The ensure-only memory_injections ledger (one text-free row per injection, keyed by receipt id), created by lib/storage/memory-injections-store.js on first write
  'lib/migrations/v85-memory-injection-plan.js', // The two ensure-only PLAN-telemetry columns (plan_outcome, planner_ms) guarded-ALTERed onto v76's memory_injections (firehose) by lib/storage/memory-injections-store.js's own ensure, strictly AFTER v76's CREATE TABLE
  'lib/migrations/v87-memory-injection-provenance.js', // The ensure-only retrieval-provenance column (provenance_json, one bounded {leg, query_index, query_rank} per injected note — no query text) guarded-ALTERed onto v76's memory_injections (firehose) by lib/storage/memory-injections-store.js's own ensure, strictly AFTER v76 and v85
  'lib/migrations/v99-memory-injection-verifier-labels.js', // The ensure-only verifier-label column (verifier_labels_json, one bounded {id, label} per shown candidate — no note text) guarded-ALTERed onto v76's memory_injections (firehose) by lib/storage/memory-injections-store.js's own ensure, strictly AFTER v76, v85 and v87. A shadow row (notice_chars=0) now records which label each withheld note earned.
  'lib/migrations/v100-memory-injection-stage-timing.js', // The ensure-only stage-timing columns (retrieval_ms, verifier_ms, candidate_count, empty_reason — closed vocabulary, no free text) guarded-ALTERed onto v76's memory_injections by lib/storage/memory-injections-store.js's own ensure, strictly AFTER v99.
  'lib/migrations/v78-program-lane-outcomes.js', // The ensure-only program_lane_outcomes ledger (one strict-label row per ended lane), created by lib/program/lane-outcome.js on the first lane end
  'lib/migrations/v79-pool-config-registers.js', // The ensure-only pool_config_registers table (one last-writer-wins register per pool key per machine), created by lib/pool-config.js on its first tick
  'lib/migrations/v81-prompt-provenance.js', // The ensure-only ctm_prompt_provenance table (core), one row per delivered prompt, created by the boot ensures catalog
  'lib/migrations/v82-owner-presence.js', // The ensure-only owner_presence_surfaces / owner_presence_origins tables (core), the durable half of owner presence, created by the boot ensures catalog
  'lib/migrations/v83-prompt-provenance-signed.js', // The two ensure-only SIGNED-provenance columns (chain_verified, verify_code) guarded-ALTERed onto v81's ctm_prompt_provenance (core), added by the boot ensures catalog AFTER v81 creates the table
  // The owner-run approval-rule burn-down's archive table (perm_rules_retired). Its DDL is not a
  // boot path: nothing in db/parts, server/ or the ladder requires this module — the retirement is an
  // explicit `bin/approval-rule-burn-down.js --apply` (see the module header). It is listed here
  // anyway because the TABLE persists as the restore source, so a real home that ran the burn-down
  // holds it and the migrator refuses the whole core.db without a manifest entry for it
  // (tools/migrate-column-classes.js LEGACY_TABLES core.db/perm_rules_retired).
  'lib/migrations/approval-rule-burn-down.js',
  'lib/migrations/v103-box-replica-state.js', // Box DB copy: the ensure-only `box_db_replica_state` coordinator ledger (one row per box/db replica slot), created on the machines-registry ensure pass (db/parts/06-current-hosted.js `_ensureMachineRegistrySchema`)
  'lib/migrations/v29-usage-accounting.js', 'lib/migrations/v30-usage-reporting.js', 'lib/migrations/v36-conversation-projection-deletes.js',
  '../shared/usage-store.js', '../shared/usage-reporting-schema.js',
  // The per-DB
  // identity table `memda_db_identity` (one row per physical DB: core.db / task-manager.db /
  // memda-brain.db / usage.db / telemetry.db). Created ensure-only by the shared module on each DB's
  // open (no ladder step), so a fresh `db.initDb()` carries it on every file the boot opens.
  '../shared/db-identity.js',
  'lib/delete-ctm-session-saga.js',
  'lib/domain-split-migration.js',
  GUARD_FILE,
]);

module.exports = { SCHEMA_SOURCE_FILES };
