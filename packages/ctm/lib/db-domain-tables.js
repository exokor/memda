'use strict';

// name -> domain. Every live table (including FTS shadow tables) must appear
// here — enforced by tests/domain-tagging-gate.test.js (Gate 2).
const TABLE_DOMAINS = Object.freeze({
  peer_host_samples: 'telemetry', peer_host_history: 'telemetry',
  // ---------------------------------------------------------------------
  // core — session identity, user content, workspace, approval/permission
  // config, live runtime/turn/input control state, instance/sync/mobile
  // control plane. (db.js unless noted)
  // ---------------------------------------------------------------------
  ctm_sessions: 'core',
  agent_sessions: 'core', coding_session_model_state: 'core',
  startup_tasks: 'core',
  // worker_sessions: one row per delegated worker, keyed by its own ctm_session_id. Same
  // domain as the ctm_sessions/agent_sessions rows it's written alongside in the same
  // transaction (db.js's createSessionWithStartupTask).
  worker_sessions: 'core',
  // The lead's edit paths — session-scoped control state read
  // by the outcome-facts route, so the same core file/domain as the ctm_sessions rows it annotates.
  // Created ensure-only by lib/migrations/v62-session-edit-paths.js (no ladder step).
  session_edit_paths: 'core',
  // The turn-route
  // ledger — one row per (session, prompt) of route decision + tool-name counts. FIREHOSE, not
  // telemetry: the base task-manager.db file is the one Memda opens READ-ONLY
  // (packages/agent/memory/ctm-session-context.js), so a telemetry extraction would move the ledger out from
  // under that reader. The writes are one small upsert per turn on the base writer, never import-scale
  // work. Created ensure-only by lib/migrations/v72-turn-routes.js (no ladder step), which is also a
  // SCHEMA_SOURCE_FILE.
  turn_routes: 'firehose',
  // The injection ledger — ONE
  // text-free row per memory injection, keyed by the broker's receipt id. FIREHOSE for exactly the
  // turn_routes reason above: the base task-manager.db file is the one Memda opens READ-ONLY
  // (packages/agent/memory/ctm-session-context.js), so a telemetry extraction would move the ledger out from
  // under that reader. The writes are two small statements per prompt on the base writer, never
  // import-scale work. Created ensure-only by lib/migrations/v76-memory-injections.js (no ladder
  // step), which is also a SCHEMA_SOURCE_FILE.
  memory_injections: 'firehose',
  // The hub's Super Agent program
  // store — same core file/domain as the ctm_sessions rows its members name. Created ensure-only by
  // lib/migrations/v64-program-store.js (no ladder step), which is also a SCHEMA_SOURCE_FILE.
  programs: 'core',
  program_lanes: 'core',
  // The lane OUTCOME LEDGER —
  // one row per ended lane holding the strict label, the closed-set failure codes and the counts behind
  // them. Same core file/domain as the `program_lanes` row its `ticket_id` references; created ensure-only
  // by lib/migrations/v78-program-lane-outcomes.js (no ladder step), which is also a SCHEMA_SOURCE_FILE.
  program_lane_outcomes: 'core',
  // The program FOLLOW-UP
  // record — the durable "pending next" item an ended lane or a pending owner-go files; created
  // ensure-only by lib/migrations/v97-program-followups.js (no ladder step), which is also a
  // SCHEMA_SOURCE_FILE. Same core file/domain as the `programs` row its `program_id` references.
  program_followups: 'core',
  // The lane trial store (lib/migrations/v85-lane-trials.js).
  lane_trials: 'core',
  lane_trial_enrollments: 'core',
  checkpoint_reviews: 'core',
  // The enforced final-review store
  // (lib/migrations/v86-lane-final-reviews.js) — same core domain as the program tables it joins on.
  lane_final_reviews: 'core',
  lane_review_findings: 'core',
  // The doubt-check ledger
  // (lib/migrations/v90-lane-review-ledger.js) — one row per verdict `doubts[]` row; same core domain as
  // the `lane_final_reviews` row its `review_id` REFERENCES.
  lane_review_doubt_checks: 'core',
  // The open-question and
  // doubt-closure ledgers live beside `lane_review_doubt_checks` on the same core handle.
  lane_review_open_questions: 'core',
  lane_review_doubt_closures: 'core',
  // The probe RECEIPT ledger
  // (lib/migrations/v91-probe-receipts.js) — one row per probe-door call; same core domain/handle as the
  // program tables it is created beside.
  probe_receipts: 'core',
  // The routing MEASUREMENT
  // store (lib/migrations/v93-routing-measurements.js) — the studies, their per-item truth/label rows and
  // the per-observation measurements the later rule/planner changes read. Same core file/domain as
  // the program and session rows a study is reviewed against; created ensure-only by the boot ensures
  // catalog ('routing-measurements'), so no ladder step.
  routing_studies: 'core',
  routing_item_labels: 'core',
  routing_measurements: 'core',
  // The pool-config
  // REGISTER table — one last-writer-wins row per pool key per machine (value + HLC rev + origin +
  // override + servability status). Same core file/domain as the `settings` rows it sits beside;
  // created ensure-only by lib/migrations/v79-pool-config-registers.js (no ladder step), which is also
  // a SCHEMA_SOURCE_FILE.
  pool_config_registers: 'core',
  // The two credential
  // tables — the hub-side CIIPHERTEXT envelope store and the per-machine local item ledger;
  // created ensure-only by lib/migrations/v95-pool-credentials.js via the boot ensures catalog
  // ('pool-credentials'). Same core domain as the pool_config_registers rows they sit beside.
  pool_credential_envelopes: 'core',
  pool_credential_local: 'core',
  program_reports: 'core',
  // The session_links ledger — one row
  // per (caller, target, kind) recording who spawned or drove whom. Same core file/domain as the
  // ctm_sessions rows it names (caller/target are session ids); created ensure-only by
  // lib/migrations/v98-session-links.js via the boot ensures catalog ('session-links'), so no ladder
  // step — which is why `writeLock.dbFor('session_links')` must find this classification.
  session_links: 'core',
  // The lane-question
  // ledger — one row per asked question, settled by the EM's answer or the 10-minute watchdog. Same
  // core file/domain as the program_reports rows it is written beside; created ensure-only by
  // lib/migrations/v68-program-questions.js (no ladder step), which is also a SCHEMA_SOURCE_FILE.
  program_questions: 'core',
  program_members: 'core', // keyed by ctm_session_id — also a CORE_CLEANUP_TABLES entry
  // sa: the two-sided
  // membership — the MEMBER machine's claim for a local session (its home is another machine) and the
  // delivery inbox that makes a cross-machine op exactly-once. Same core file/domain as the
  // ctm_sessions rows a claim names and the program_events rows the inbox dedupes; created ensure-only
  // by lib/migrations/v66-program-peer.js (no ladder step), which is also a SCHEMA_SOURCE_FILE.
  program_member_claims: 'core',
  program_inbox: 'core',
  program_rulings: 'core',
  program_events: 'core',
  // Remote-lane placement: the BOX's
  // exactly-once receipt for one `program.lane_launch`, keyed by ticket id (its `delivery_id` is
  // `launch:<ticket_id>`). Same core file/domain as the program_events row the home holds for the same
  // ticket; created ensure-only by lib/migrations/v103-program-launch.js (no ladder step), which is the
  // table's schema home and a SCHEMA_SOURCE_FILE; its only writer is the thin store on top
  // (lib/storage/program-launch-store.js).
  program_launch_receipts: 'core',
  // Remote-lane placement: the BOX's
  // report-delivery buffer — one row per `program.call` a TL forwarded while its home was unreachable,
  // keyed by the delivery_id the home's program_inbox dedupes on. Same core file/domain as the
  // program_events row the home holds for the same ticket; created ensure-only by
  // lib/migrations/v105-program-forward-outbox.js (no ladder step), which is the table's schema home and
  // a SCHEMA_SOURCE_FILE; its only writer is the thin store on top
  // (lib/storage/program-forward-outbox-store.js).
  program_forward_outbox: 'core',
  // The owner's grant — keyed by its own id, so unlike program_members it is NOT a
  // CORE_CLEANUP_TABLES entry; it lives in the same core file as the programs/lanes it names.
  program_grants: 'core',
  session_asks: 'core', // session ask/reply rows, beside the program tables
  // The ONE exception path for the "no real-life examples" rule — one row per
  // owner-minted approval, keyed by (repo_root, path, family, value_sha256). Created ensure-only by
  // lib/migrations/v106-real-life-approvals.js (no ladder step), which is a SCHEMA_SOURCE_FILE; its only
  // writer is the thin store on top (lib/real-life/approvals-store.js).
  real_life_approvals: 'core',
  // The per-session artifact ledger — the external documents/tickets/PRs/files a session touched through
  // tool calls. Same domain and lifecycle as the conversation rows it is derived from and purged with
  // (conversation_text_items_v2 below), so it shares the firehose domain rather than the core one; its
  // FTS mirror sits beside it. Its only writer is lib/storage/session-artifacts-store.js, and its schema
  // module lib/migrations/v107-session-artifacts.js is a SCHEMA_SOURCE_FILE.
  session_artifacts: 'firehose',
  session_artifacts_fts: 'firehose',
  // The automatic backfill's PROGRESS bookkeeping — one row per already-backfilled session plus the
  // one-row terminal "complete" marker. It reads transcript_files and writes session_artifacts, both
  // of which are firehose, so its own rows live in the same file (one writer, one file, no
  // cross-domain transaction). Created ensure-only by lib/migrations/v108-session-artifacts-backfill.js
  // (a SCHEMA_SOURCE_FILE); its only writer is lib/session-artifacts/auto-backfill.js.
  session_artifacts_backfill: 'firehose',
  session_artifacts_backfill_state: 'firehose',
  program_watches: 'core', // the /sa watch list: program-scoped, deliberately not a membership row
  // The durable EM->owner question
  // record — the same core file/domain as the program and session rows it names, created ensure-only by
  // lib/migrations/v70-owner-questions.js (no ladder step), which is also a SCHEMA_SOURCE_FILE.
  owner_questions: 'core',
  // The one-off attempt
  // ledger — the same core file/domain as the ctm_sessions rows whose identity each attempt binds,
  // created ensure-only by lib/migrations/v71-oneoff-attempts.js (no ladder step), which is also a
  // SCHEMA_SOURCE_FILE. Its one writer is lib/oneoff/ledger.js, on the first spawn.
  oneoff_attempts: 'core',
  // The CTM
  // prompt-origin journal and its per-provider-lifetime coverage ledger. Small, ultra-hot control
  // rows written beside the ctm_sessions identity they name, in the same core file — created by
  // lib/migrations/v62-prompt-origin.js (a registered ladder step AND a SCHEMA_SOURCE_FILE).
  ctm_prompt_origins: 'core',
  ctm_prompt_origin_coverage: 'core',
  // The prompt
  // provenance table — one row per delivered prompt (who sent it, from where). A sibling of
  // the prompt-origin journal in the same core file, created ensure-only by
  // lib/migrations/v81-prompt-provenance.js (a boot-ensures entry, a SCHEMA_SOURCE_FILE).
  ctm_prompt_provenance: 'core',
  // The owner-presence
  // tables — this machine's surfaces and the remote origin summaries a restart reads back. Core, in the
  // same file as the ctm_sessions identity they name, created ensure-only by
  // lib/migrations/v82-owner-presence.js (a boot-ensures entry, a SCHEMA_SOURCE_FILE).
  owner_presence_surfaces: 'core',
  owner_presence_origins: 'core',
  // The program batch and its members, program-scoped (never CORE_CLEANUP_TABLES).
  program_batches: 'core',
  program_batch_members: 'core',
  // The
  // target-owned hub role — the singleton role row, its lifecycle operations and the two fleet
  // responsibilities. Same core file/domain as the machines and settings rows they name. Created
  // ensure-only by lib/migrations/hub-role.js (no ladder step), which is also a SCHEMA_SOURCE_FILE.
  hub_role: 'core',
  hub_role_operations: 'core',
  machine_responsibilities: 'core',
  // The owner-pinned POPULATION ASSIGNMENT singleton — the constant-size
  // {poolId, authorityId, revision, coordinatorIds} the later runtime reads instead of every hub
  // polling the whole roster. Same core file/domain as the machines and settings rows it names;
  // created ensure-only by lib/migrations/hub-role.js (no ladder step).
  population_assignment: 'core',
  // The durable ORIGIN IDENTITY binding: one origin per (pool, domain,
  // source CTM instance), the fixed root an own-origin upload must not clone past. Same core
  // file/domain as the role/assignment rows it sits beside; created ensure-only by
  // lib/migrations/hub-role.js (no ladder step).
  population_origin_bindings: 'core',
  // Coordinator switch: the durable
  // switch rows (orchestrator op, target claim, source fence) beside the assignment they move; created
  // ensure-only by lib/migrations/hub-role.js (no ladder step).
  coordinator_switch: 'core',
  // The durable MACHINE-ID
  // ALIAS — the proven old→new id mapping a re-minted pool member leaves behind, so a current-owner
  // pointer can be re-keyed to the successor and the fact survives a restart. Same core file/domain as
  // the role/assignment rows it repairs; created ensure-only by lib/migrations/hub-role.js (no ladder
  // step), and written only through the same closed owner action.
  machine_id_aliases: 'core',
  // OWNER HALF: the
  // linear CTM history journal — the per-source entries + cursors, the ONE primary fanout order (an
  // index, no second payload) and the replica/file-seed bookkeeping. Same core file/domain as the
  // ctm_sessions rows it journals and the population assignment it obeys; created ensure-only by
  // lib/migrations/population-history.js (no ladder step), which is also a SCHEMA_SOURCE_FILE.
  population_history_entries: 'core',
  population_history_sources: 'core',
  population_history_fanout: 'core',
  population_history_replicas: 'core',
  population_history_file_seed: 'core',
  scrollback_identity: 'core',
  settings: 'core',
  prompt_queues: 'core',
  // Box DB copy: the coordinator's per-(box, db) replica ledger — one row per
  // replica slot (position + last pass outcome), the typed "how fresh" answer. Core, beside the
  // `machines`/`pool_box_ids` identity rows it is keyed by; created ensure-only by
  // lib/migrations/v103-box-replica-state.js (no ladder step), a SCHEMA_SOURCE_FILE.
  box_db_replica_state: 'core',
  ctm_runtime_turns: 'core',
  ctm_runtime_input_envelopes: 'core',
  ctm_runtime_route_snapshots: 'core',
  ctm_runtime_approvals: 'core',
  ctm_runtime_goals: 'core',
  ctm_runtime_goal_objective_versions: 'core',
  ctm_runtime_goal_requirements: 'core',
  ctm_runtime_goal_attempts: 'core',
  ctm_runtime_goal_evidence: 'core',
  ctm_runtime_goal_verifications: 'core',
  ctm_runtime_goal_events: 'core',
  ctm_runtime_external_interactions: 'core',
  runtime_tasks: 'core',
  prompts: 'core',
  prompts_fts: 'core', // external-content FTS of `prompts` (db.js:5230) — same domain, per FTS co-location rule
  folders: 'core',
  prompt_versions: 'core',
  images: 'core',
  terminal_draft_images: 'core',
  terminal_draft_request_cancellations: 'core',
  terminal_draft_delivery_ledger: 'core',
  terminal_draft_image_revisions: 'core',
  media_journal_applied: 'core',
  media_upload_requests: 'core',
  chains: 'core',
  chain_nodes: 'core',
  chain_edges: 'core',
  permission_rules: 'core',
  perm_rules: 'core',
  perm_rules_retired: 'core',
  auto_approvals: 'core',
  approval_rules: 'core',
  templates: 'core',
  workspaces: 'core',
  workspace_sessions: 'core',
  session_workspace_activity: 'core',
  session_lead_effort: 'core',
  session_lead_model: 'core',
  // The durable no-echo scan
  // offset, one row per session — read on the restore path beside the pin row and written once per
  // no-echo scan, so it sits on the same core handle as session_lead_model (whose store owns it).
  lead_model_pin_scans: 'core',
  session_lead_route: 'core',
  session_lead_token: 'core',
  // A group names the ctm_sessions rows it
  // holds and is read on the same request path as the session list, so both tables sit on the core
  // handle — one handle serves the whole feature (lib/storage/session-group-store.js).
  session_groups: 'core',
  session_group_members: 'core',
  delegate_pref_mirror: 'core',
  session_subagent_pick_launch: 'core',
  session_lead_token_staging: 'core',
  // The durable launch-generation counter. Same domain as the ctm_sessions/agent_sessions
  // rows it is reserved alongside — an id is reserved BEFORE its session row exists, so
  // there is deliberately no FK, and the row is deleted by the session-deletion paths.
  coding_session_launch_generations: 'core',
  coding_model_profiles: 'core',
  coding_model_transitions: 'core',
  // One row per
  // session holding its durable APPROVED model intent. Core, beside the launch generations and
  // transitions it is written from, with a cascading FK to ctm_sessions.
  session_model_intent: 'core',
  session_queue_origin: 'core',
  workspace_bindings: 'core',
  session_folders: 'core',
  session_model_preferences: 'core',
  session_surface_preferences: 'core',
  hooks: 'core',
  instance_identity: 'core',
  instance_lineage: 'core',
  synced_entities: 'core',
  // Transient rebuild copy of synced_entities created+dropped inside
  // _ensureSyncedEntitiesOriginKey (db.js ~586) to migrate its primary key.
  // Same domain as the table it becomes; never a stable independent table.
  synced_entities_v2: 'core',
  sync_id_map: 'core',
  sync_outbox: 'core',
  sync_outbox_peer_hwm: 'core',
  sync_applied: 'core',
  sync_hwm: 'core',
  sync_session_generation_keys: 'core',
  sync_peer_conflicts: 'core',
  // Where a shipped transcript landed on THIS instance. Same domain as
  // agent_sessions (the identity row it is written alongside) so one handle serves the consumer.
  // HISTORY-ONLY. The
  // transcript-file copy is removed, so this table has NO writer any more — the rows already on disk
  // are kept (never deleted by code) and no new row is ever inserted.
  sync_transcript_replicas: 'core',
  // The hub machine registry.
  machines: 'core',
  // The machine
  // pool's own tables, same domain as `machines` — one 'core' handle serves the whole feature.
  host_samples: 'core',
  machine_self: 'core',
  // The coordinator's
  // instance_id → box_uuid map — a small identity map, the same core domain/handle as the `machine_self`
  // and `machines` rows it is keyed beside. Created ensure-only by
  // lib/migrations/v102-box-identity.js (no ladder step), a SCHEMA_SOURCE_FILE.
  pool_box_ids: 'core',
  // The per-DB
  // identity row. TAGGED FIREHOSE so the split migration NEVER extracts it: the table is created
  // ensure-only on EVERY physical file the boot opens (packages/shared/db-identity.js, called from
  // CTM db/parts/06-current-hosted.js `_ensureMachineRegistrySchema` for core.db / task-manager.db /
  // telemetry.db), and each file's row carries THAT file's `db_name`. Extracting the pre-flip base
  // copy into core.db would land a row still saying `db_name = 'task-manager.db'` in the wrong file,
  // which the coordinator keys on. Firehose is the one domain the migration never moves, so the base
  // copy stays put and core.db / telemetry.db grow their own rows on the boot after the flip.
  // Created ensure-only by packages/shared/db-identity.js (no ladder step), a SCHEMA_SOURCE_FILE.
  memda_db_identity: 'firehose',
  machine_pairing_offers: 'core',
  // The
  // reverse-join ledger — an outbound-only box M's durable, single-use, ten-minute request that the
  // owner approves on the coordinator. Same core domain/handle as the `machines` rows an approval
  // writes; created ensure-only by lib/migrations/v98-machine-pairing-requests.js (no ladder step),
  // which is also a SCHEMA_SOURCE_FILE.
  machine_pairing_requests: 'core',
  // The per-box access-method preference
  // table and its Undo ledger — machine-owned settings, same core domain as `machine_self`; created
  // ensure-only by lib/migrations/v101-access-method-prefs.js (no ladder step), a SCHEMA_SOURCE_FILE.
  access_method_prefs: 'core',
  access_method_changes: 'core',
  // Legacy pre-v1 predecessors of ctm_sessions/agent_sessions/session_index.
  // Superseded but their CREATE TABLE IF NOT EXISTS guards remain for
  // fresh-v0 / mid-migration databases. Same domain as their successors
  // (session identity).
  sessions: 'core',
  session_index: 'core',
  session_titles: 'core',

  // core — mobile push/auth + remote-relay control plane
  // (lib/mobile-push-store.js, lib/mobile-auth-store.js, lib/remote-relay-store.js)
  ctm_push_subs: 'core',
  ctm_push_settings: 'core',
  ctm_push_dedupe: 'core',
  ctm_device_tokens: 'core',
  ctm_device_claims: 'core',
  ctm_pairing_requests: 'core',
  // The desktop-browser
  // pairing-request queue. Same mobile-auth store/file as its sibling ctm_pairing_requests above —
  // LOCAL-ONLY, low-traffic — classified core for the DAL/gates like every other peer-auth row.
  ctm_desktop_pairings: 'core',
  // The coordinator's ENROLLED presence
  // keys (one active per machine). Same mobile-auth store/file as its desktop-pairing sibling —
  // LOCAL-ONLY, low-traffic — classified core for the DAL/gates.
  ctm_presence_keys: 'core',
  ctm_webauthn_credentials: 'core',
  ctm_webauthn_challenges: 'core',
  ctm_step_up_sessions: 'core',
  ctm_auth_audit: 'core', // AMBIGUOUS — see AMBIGUOUS below
  ctm_owner_binding: 'core', ctm_owner_enrollments: 'core', ctm_owner_oidc_transactions: 'core',
  ctm_owner_candidates: 'core', ctm_owner_sessions: 'core',
  ctm_remote_instances: 'core', // AMBIGUOUS — see AMBIGUOUS below
  ctm_remote_command_receipts: 'core', // Explicit core-local remote command control state.
  ctm_remote_message_idempotency: 'core', // AMBIGUOUS — see AMBIGUOUS below
  ctm_remote_submissions: 'core', ctm_remote_submission_text: 'core', // AMBIGUOUS — see AMBIGUOUS below

  // core — resource leases (lib/resource-lease.js), explicitly named core in
  // the table list ("resource_leases").
  resource_leases: 'core',

  // core — the durable crash-safe delete tombstone
  // (lib/delete-ctm-session-saga.js), read by the grace-guarded
  // lib/tombstone-orphan-reconciler.js. Lives in core.db (written atomically
  // in the SAME transaction as the authoritative ctm_sessions delete) — a
  // small control-plane table, not analytics, so core rather than telemetry.
  ctm_session_tombstones: 'core',

  // ---------------------------------------------------------------------
  // firehose — transcript ingest, dense per-message rows, the conversation
  // registry, ingest cursors/watermarks. (db.js unless noted)
  // ---------------------------------------------------------------------
  session_messages: 'firehose',
  session_messages_fts: 'firehose', // contentless FTS follows session_messages (db.js:4928)
  embedding_map: 'firehose', // listed explicitly under firehose
  // session_message_exclusions was classified here (AMBIGUOUS, firehose) until it was
  // retired (v23 drops
  // it) and db.js no longer declares it anywhere, so Gate 2a-full (every TABLE_DOMAINS
  // entry must be declared in SCHEMA_SOURCE_FILES) would fail if it stayed classified.

  // firehose — admitted text-only conversation store, placement, cursors,
  // projection outbox, and co-located FTS (lib/conversation-store-v2.js).
  // These tables replace the wide transcript-derived history surfaces and
  // remain in the base/firehose file with the rest of conversation ingest.
  conversation_text_items_v2: 'firehose',
  conversation_item_placement_v2: 'firehose',
  conversation_ingest_cursor_v2: 'firehose',
  conversation_session_generation_v2: 'firehose',
  conversation_projection_outbox_v2: 'firehose',
  conversation_storage_metrics_v2: 'firehose',
  conversation_text_fts_v2: 'firehose',
  conversation_session_cutover_v2: 'firehose',
  conversation_import_stage_v2: 'firehose',
  conversation_turn_index_v2: 'firehose', source_archive_manifest: 'firehose', session_resume_lineage: 'firehose', session_action_digest: 'firehose', // v33 durability; turn index: per-session turn index (lib/conversation-turn-index.js)
  // The agent-document-write
  // register — dense, transcript-derived document text an agent wrote, beside the conversation_text_items_v2
  // rows Memda's shingle index already opens in this same file. Created ensure-only by
  // lib/migrations/v69-agent-doc-writes.js (no ladder step), which is also a SCHEMA_SOURCE_FILE.
  agent_doc_write_payloads: 'firehose',
  agent_doc_write_scans: 'firehose',
  agent_doc_snapshots: 'firehose', // The tool_result text of every doc-naming call
  // Restart-preflight integrity marker created next to the retained
  // session_message_rows history it certifies. This small control row is
  // intentionally base/firehose-resident so the preflight and its guarded
  // rows remain atomic across core/telemetry extraction.
  conversation_retained_history_guard_v2: 'firehose', conversation_projection_deletes_v2: 'firehose', conversation_store_epoch_v2: 'firehose', conversation_usage_turn_changes_v1: 'firehose', // v36 change feed; v41 usage turn-change outbox schema
  conversation_item_clock: 'firehose', conversation_vv: 'firehose', conversation_local_seq: 'firehose', // v61 shared-memory replica clock: same file as conversation_text_items_v2

  // firehose — transcript row store + FTS + ingest cursors (lib/transcript-store.js)
  transcript_files: 'firehose',
  transcript_events: 'firehose',
  transcript_events_fts: 'firehose', // contentless FTS follows transcript_events
  transcript_row_backfill_cursors: 'firehose',
  transcript_byte_backfill_ranges: 'firehose',
  transcript_fts_backfill_state: 'firehose',
  conversation_import_source_stats: 'firehose',
  conversation_recovery_progress: 'firehose',
  fts_index_debt: 'firehose',
  conversation_update_outbox: 'firehose',

  // firehose — conversation kernel / registry (lib/conversation-source-registry.js)
  conversation_sources: 'firehose',
  conversation_source_members: 'firehose',
  conversation_source_manifest: 'firehose',
  conversation_projection_state: 'firehose',
  conversation_reindex_debt: 'firehose',
  conversation_reindex_plan: 'firehose',
  conversation_projection_staging: 'firehose',
  conversation_migration_state: 'firehose',
  conversation_content_generations: 'firehose',
  conversation_artifact_provenance: 'firehose',
  conversation_attachment_refs: 'firehose',
  conversation_purge_intents: 'firehose',
  conversation_purge_jobs: 'firehose',
  conversation_purge_peer_acks: 'firehose',
  conversation_purge_metrics: 'firehose',
  conversation_source_debt: 'firehose',
  conversation_import_audit_state: 'firehose',
  conversation_integrity_audit_state: 'firehose',
  conversation_integrity_audit_seen: 'firehose',
  conversation_integrity_audit_reports: 'firehose',

  // firehose — one-time row-store migration bookkeeping, scoped to
  // session_message_rows (lib/migrations/v13-canonical-row-ownership.js,
  // lib/session-rows-dedup-migration.js)
  session_row_owner_migrations: 'firehose',
  session_rows_dedup_state: 'firehose',
  // ---------------------------------------------------------------------
  // telemetry — analytics/derived, approval-learning audit trail,
  // diagnostics, feedback. (db.js unless noted)
  // ---------------------------------------------------------------------
  // The runtime-events log is firehose
  // VOLUME but drives a live UI read; it goes to telemetry, with a future
  // small "latest context truth" row mirrored into core.db on turn boundaries (a later phase;
  // not built yet — this classification just
  // records the decision).
  ctm_runtime_events: 'telemetry',
  session_diagnostics: 'telemetry',
  session_runtime_shadow_observations: 'telemetry', session_runtime_authority_observations: 'telemetry',
  permission_log: 'telemetry',
  // prompt_usage is analytics data, but prompt_usage.prompt_id is
  // `NOT NULL REFERENCES prompts(id)` — a hard FK into the CORE prompts table.
  // The domain split cannot span a cross-file FK, so prompt_usage MUST live in
  // the same file as prompts: classified core (not telemetry). This is the sole
  // cross-domain-FK exception found by a full-schema scan (102 tables). Keeping
  // it core makes the FK intra-core and lets listPrompts join prompts x
  // prompt_usage within one file.
  prompt_usage: 'core',
  skill_usage: 'telemetry',
  session_analyses: 'telemetry',
  session_analyses_fts: 'telemetry', // contentless FTS follows session_analyses (db.js:4878)
  insight_groups: 'telemetry',
  insight_skills: 'telemetry',
  insight_recommendations: 'telemetry',
  analysis_runs: 'telemetry',
  prompt_executions: 'telemetry',
  prompt_patterns: 'telemetry',
  harvest_state: 'telemetry',
  code_reviews: 'telemetry',
  review_comments: 'telemetry',
  review_repos: 'telemetry',
  approval_decisions: 'telemetry',
  approval_observations: 'telemetry',
  approval_rescue_patterns: 'telemetry', // AMBIGUOUS — see AMBIGUOUS below
  approval_ai_refinement_rules: 'telemetry', // AMBIGUOUS — see AMBIGUOUS below
  approval_ai_refinement_warnings: 'telemetry',
  smart_routing_summaries: 'telemetry',
  // Usage-only accounting evidence. The checkpoint table is bounded cursor
  // metadata, not a source log; it stays with its observation receipts.
  ...require('./usage-accounting-store').USAGE_TABLE_DOMAINS, usage_task_consumer_state: 'telemetry', usage_source_record_purge_fences: 'telemetry',

  // telemetry — prompt-harvest analytics (lib/storage/prompt-harvest.js)
  prompt_effectiveness: 'telemetry',

  // telemetry — feedback (lib/feedback-store.js), explicitly named in the table list
  feedback_items: 'telemetry',
  feedback_attachments: 'telemetry',
  feedback_context_items: 'telemetry',
  feedback_agent_runs: 'telemetry',
  feedback_events: 'telemetry',

  // telemetry — remote-relay audit (lib/remote-relay-store.js), explicitly
  // named "remote-relay audit" (the rest of that cluster is core
  // — see ctm_remote_* above and AMBIGUOUS below).
  ctm_remote_audit_log: 'telemetry',

  // ---------------------------------------------------------------------
  // Split-migration bookkeeping
  // (lib/domain-split-migration.js). Classified 'firehose' NOT because it is
  // high-volume analytics — it is a tiny control table — but because, like
  // the firehose domain itself, it must NEVER be extracted: it is the split
  // migration's own progress ledger (enrolled/copying/copied/verified/
  // flipped/reclaimed per domain) and must stay physically resident in the
  // base/firehose file for the whole migration window, including before any
  // domain has enrolled. See lib/domain-split-migration.js's module doc.
  // ---------------------------------------------------------------------
  ctm_domain_split_state: 'firehose',
});

// The growth-bound
// registry. ONE entry for every table classified 'core' in TABLE_DOMAINS, so a new core table cannot
// land without declaring how its row count is bounded. Kinds:
//   { kind: 'live-cardinality', of: '<table>' }     rows are keyed by, and removed with, a live entity
//                                                   table (its live row count bounds this table)
//   { kind: 'retention',  sweep: '<module>#<fn>' }  a scheduled DELETE sweep bounds it
//   { kind: 'compaction', sweep: '<module>#<fn>' }  a latest-per-key compaction sweep bounds it
//   { kind: 'fixed' }                               a bounded set of singleton/config/control rows
// Enforced by tests/domain-tagging-gate.test.js (Gate 2j): every core table present, every sweep ref
// resolves to an exported function. Classified by reading each table's writer; the two headline
// growth tables (sync_outbox, population_history_entries/_fanout) name the sweeps that bound each.
// A section prefix is only a reading aid — the gate keys off TABLE_DOMAINS, not this file's grouping.
const CORE_TABLE_BOUNDS = Object.freeze({
  // session identity + runtime control state (bounded by the live session set)
  ctm_sessions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  agent_sessions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  coding_session_model_state: { kind: 'live-cardinality', of: 'ctm_sessions' },
  startup_tasks: { kind: 'live-cardinality', of: 'ctm_sessions' },
  worker_sessions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_edit_paths: { kind: 'live-cardinality', of: 'ctm_sessions' },
  sessions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_index: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_titles: { kind: 'live-cardinality', of: 'ctm_sessions' },
  scrollback_identity: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_workspace_activity: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_lead_effort: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_lead_model: { kind: 'live-cardinality', of: 'ctm_sessions' },
  lead_model_pin_scans: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_lead_route: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_lead_token: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_group_members: { kind: 'live-cardinality', of: 'session_groups' },
  session_groups: { kind: 'live-cardinality', of: 'ctm_sessions' },
  delegate_pref_mirror: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_subagent_pick_launch: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_lead_token_staging: { kind: 'live-cardinality', of: 'ctm_sessions' },
  coding_session_launch_generations: { kind: 'live-cardinality', of: 'ctm_sessions' },
  coding_model_profiles: { kind: 'live-cardinality', of: 'ctm_sessions' },
  coding_model_transitions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_model_intent: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_queue_origin: { kind: 'live-cardinality', of: 'ctm_sessions' },
  // v98 session links: one upserted row per (caller, target, kind) session pair (count++ on repeat)
  session_links: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_folders: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_model_preferences: { kind: 'live-cardinality', of: 'ctm_sessions' },
  session_surface_preferences: { kind: 'live-cardinality', of: 'ctm_sessions' },
  prompt_queues: { kind: 'live-cardinality', of: 'ctm_sessions' },
  runtime_tasks: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_runtime_turns: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_runtime_input_envelopes: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_runtime_route_snapshots: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_runtime_approvals: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_runtime_goals: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_runtime_goal_objective_versions: { kind: 'live-cardinality', of: 'ctm_runtime_goals' },
  ctm_runtime_goal_requirements: { kind: 'live-cardinality', of: 'ctm_runtime_goals' },
  ctm_runtime_goal_attempts: { kind: 'live-cardinality', of: 'ctm_runtime_goals' },
  ctm_runtime_goal_evidence: { kind: 'live-cardinality', of: 'ctm_runtime_goals' },
  ctm_runtime_goal_verifications: { kind: 'live-cardinality', of: 'ctm_runtime_goals' },
  ctm_runtime_goal_events: { kind: 'live-cardinality', of: 'ctm_runtime_goals' },
  ctm_runtime_external_interactions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  auto_approvals: { kind: 'live-cardinality', of: 'ctm_sessions' },
  resource_leases: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_session_tombstones: { kind: 'live-cardinality', of: 'ctm_sessions' },
  // prompt / folder / workspace user content
  prompts: { kind: 'live-cardinality', of: 'prompts' },
  prompts_fts: { kind: 'live-cardinality', of: 'prompts' },
  folders: { kind: 'live-cardinality', of: 'folders' },
  prompt_versions: { kind: 'live-cardinality', of: 'prompts' },
  prompt_usage: { kind: 'live-cardinality', of: 'prompts' },
  images: { kind: 'live-cardinality', of: 'prompts' },
  templates: { kind: 'live-cardinality', of: 'templates' },
  chains: { kind: 'live-cardinality', of: 'chains' },
  chain_nodes: { kind: 'live-cardinality', of: 'chains' },
  chain_edges: { kind: 'live-cardinality', of: 'chains' },
  workspaces: { kind: 'live-cardinality', of: 'workspaces' },
  workspace_sessions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  workspace_bindings: { kind: 'live-cardinality', of: 'workspaces' },
  permission_rules: { kind: 'fixed' },
  perm_rules: { kind: 'fixed' },
  perm_rules_retired: { kind: 'fixed' },
  approval_rules: { kind: 'fixed' },
  hooks: { kind: 'fixed' },
  settings: { kind: 'fixed' },
  // terminal-draft / media pipeline (transient, keyed by session)
  terminal_draft_images: { kind: 'live-cardinality', of: 'ctm_sessions' },
  terminal_draft_request_cancellations: { kind: 'live-cardinality', of: 'ctm_sessions' },
  terminal_draft_delivery_ledger: { kind: 'live-cardinality', of: 'ctm_sessions' },
  terminal_draft_image_revisions: { kind: 'live-cardinality', of: 'terminal_draft_images' },
  media_journal_applied: { kind: 'live-cardinality', of: 'ctm_sessions' },
  media_upload_requests: { kind: 'live-cardinality', of: 'ctm_sessions' },
  // programs / lanes / reviews
  programs: { kind: 'live-cardinality', of: 'programs' },
  program_lanes: { kind: 'live-cardinality', of: 'programs' },
  program_lane_outcomes: { kind: 'live-cardinality', of: 'program_lanes' },
  program_followups: { kind: 'live-cardinality', of: 'programs' },
  lane_trials: { kind: 'live-cardinality', of: 'program_lanes' },
  lane_trial_enrollments: { kind: 'live-cardinality', of: 'program_lanes' },
  checkpoint_reviews: { kind: 'live-cardinality', of: 'program_lanes' },
  lane_final_reviews: { kind: 'live-cardinality', of: 'program_lanes' },
  lane_review_findings: { kind: 'live-cardinality', of: 'lane_final_reviews' },
  lane_review_doubt_checks: { kind: 'live-cardinality', of: 'lane_final_reviews' },
  lane_review_open_questions: { kind: 'live-cardinality', of: 'program_lanes' },
  lane_review_doubt_closures: { kind: 'live-cardinality', of: 'program_lanes' },
  program_reports: { kind: 'live-cardinality', of: 'programs' },
  program_questions: { kind: 'live-cardinality', of: 'programs' },
  program_members: { kind: 'live-cardinality', of: 'ctm_sessions' },
  program_member_claims: { kind: 'live-cardinality', of: 'programs' },
  program_inbox: { kind: 'live-cardinality', of: 'programs' },
  program_rulings: { kind: 'live-cardinality', of: 'programs' },
  program_events: { kind: 'live-cardinality', of: 'programs' },
  // One receipt per remote lane ticket the home launched here — keyed by the program's own
  // ticket id, so it is bounded by, and removed with, the programs it names.
  program_launch_receipts: { kind: 'live-cardinality', of: 'programs' },
  // One buffered report forward per unreachable home — bounded by, and removed with, the programs
  // whose reports it names.
  program_forward_outbox: { kind: 'live-cardinality', of: 'programs' },
  program_grants: { kind: 'live-cardinality', of: 'programs' },
  session_asks: { kind: 'live-cardinality', of: 'programs' },
  program_watches: { kind: 'live-cardinality', of: 'programs' },
  program_batches: { kind: 'live-cardinality', of: 'programs' },
  program_batch_members: { kind: 'live-cardinality', of: 'program_batches' },
  owner_questions: { kind: 'live-cardinality', of: 'programs' },
  // One row per owner-minted real-life approval — an owner-authored control row, the same class as
  // approval_rules/perm_rules above (this file has no 'owner-acts' kind; the set is bounded by the owner's
  // own approval acts and is never minted by an automated sweep).
  real_life_approvals: { kind: 'fixed' },
  oneoff_attempts: { kind: 'live-cardinality', of: 'ctm_sessions' },
  probe_receipts: { kind: 'live-cardinality', of: 'program_lanes' },
  routing_studies: { kind: 'live-cardinality', of: 'programs' },
  routing_item_labels: { kind: 'live-cardinality', of: 'routing_studies' },
  routing_measurements: { kind: 'live-cardinality', of: 'routing_studies' },
  // prompt provenance / owner presence
  ctm_prompt_origins: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_prompt_origin_coverage: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_prompt_provenance: { kind: 'live-cardinality', of: 'ctm_sessions' },
  owner_presence_surfaces: { kind: 'live-cardinality', of: 'machines' },
  owner_presence_origins: { kind: 'live-cardinality', of: 'machines' },
  // hub role / population control plane
  hub_role: { kind: 'fixed' },
  hub_role_operations: { kind: 'live-cardinality', of: 'hub_role' },
  machine_responsibilities: { kind: 'live-cardinality', of: 'machines' },
  population_assignment: { kind: 'fixed' },
  population_origin_bindings: { kind: 'live-cardinality', of: 'machines' },
  coordinator_switch: { kind: 'fixed' },
  machine_id_aliases: { kind: 'live-cardinality', of: 'machines' },
  pool_config_registers: { kind: 'fixed' },
  pool_credential_envelopes: { kind: 'live-cardinality', of: 'machines' },
  pool_credential_local: { kind: 'fixed' },
  population_history_sources: { kind: 'live-cardinality', of: 'machines' },
  population_history_replicas: { kind: 'live-cardinality', of: 'machines' },
  population_history_file_seed: { kind: 'live-cardinality', of: 'ctm_sessions' },
  // the two headline growth tables, each with the sweep that bounds it
  population_history_entries: { kind: 'compaction', sweep: 'lib/storage/population-history-compaction.js#runCompactionSweep' },
  population_history_fanout: { kind: 'compaction', sweep: 'lib/storage/population-history-compaction.js#runCompactionSweep' },
  // legacy peer sync control plane
  synced_entities: { kind: 'live-cardinality', of: 'ctm_sessions' },
  synced_entities_v2: { kind: 'live-cardinality', of: 'synced_entities' },
  sync_id_map: { kind: 'live-cardinality', of: 'synced_entities' },
  sync_outbox: { kind: 'retention', sweep: 'db/parts/14-record-sync.js#pruneSyncOutbox' },
  sync_applied: { kind: 'retention', sweep: 'db/parts/14-record-sync.js#pruneSyncOutbox' },
  sync_peer_conflicts: { kind: 'retention', sweep: 'db/parts/14-record-sync.js#pruneSyncOutbox' },
  sync_outbox_peer_hwm: { kind: 'live-cardinality', of: 'machines' },
  sync_hwm: { kind: 'live-cardinality', of: 'machines' },
  sync_session_generation_keys: { kind: 'live-cardinality', of: 'ctm_sessions' },
  // HISTORY-ONLY (no writer). Kept `live-cardinality of ctm_sessions` because the legacy
  // rows are keyed by a session and are removed with it; nothing inserts a row any more (the closest
  // existing class — this file has no 'history-only' kind).
  sync_transcript_replicas: { kind: 'live-cardinality', of: 'ctm_sessions' },
  // machines / instances
  machines: { kind: 'live-cardinality', of: 'machines' },
  host_samples: { kind: 'live-cardinality', of: 'machines' },
  machine_self: { kind: 'fixed' },
  // One row per instance id a box has ever used, removed with the machines row it maps — the
  // closest existing class for a small identity map (this file has no 'history-only' kind).
  pool_box_ids: { kind: 'live-cardinality', of: 'machines' },
  // One row per (box_uuid, db_name) replica slot — bounded by the live machines set (a box's rows
  // are removed with the machines row it maps); the closest existing class for a small per-box state map.
  box_db_replica_state: { kind: 'live-cardinality', of: 'machines' },
  machine_pairing_offers: { kind: 'live-cardinality', of: 'machines' },
  machine_pairing_requests: { kind: 'live-cardinality', of: 'machines' },
  access_method_prefs: { kind: 'fixed' },
  access_method_changes: { kind: 'live-cardinality', of: 'machines' },
  instance_identity: { kind: 'fixed' },
  instance_lineage: { kind: 'live-cardinality', of: 'machines' },
  // mobile push / auth + remote-relay control plane
  ctm_push_subs: { kind: 'live-cardinality', of: 'ctm_device_tokens' },
  ctm_push_settings: { kind: 'fixed' },
  ctm_push_dedupe: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_device_tokens: { kind: 'live-cardinality', of: 'machines' },
  ctm_device_claims: { kind: 'live-cardinality', of: 'machines' },
  ctm_pairing_requests: { kind: 'live-cardinality', of: 'machines' },
  ctm_desktop_pairings: { kind: 'live-cardinality', of: 'machines' },
  ctm_presence_keys: { kind: 'live-cardinality', of: 'machines' },
  ctm_webauthn_credentials: { kind: 'live-cardinality', of: 'machines' },
  ctm_webauthn_challenges: { kind: 'live-cardinality', of: 'machines' },
  ctm_step_up_sessions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_auth_audit: { kind: 'live-cardinality', of: 'machines' },
  ctm_owner_binding: { kind: 'fixed' },
  ctm_owner_enrollments: { kind: 'live-cardinality', of: 'machines' },
  ctm_owner_oidc_transactions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_owner_candidates: { kind: 'live-cardinality', of: 'machines' },
  ctm_owner_sessions: { kind: 'live-cardinality', of: 'ctm_sessions' },
  ctm_remote_instances: { kind: 'live-cardinality', of: 'machines' },
  ctm_remote_command_receipts: { kind: 'live-cardinality', of: 'machines' },
  ctm_remote_message_idempotency: { kind: 'live-cardinality', of: 'machines' },
  ctm_remote_submissions: { kind: 'live-cardinality', of: 'machines' },
  ctm_remote_submission_text: { kind: 'live-cardinality', of: 'ctm_remote_submissions' },
});

module.exports = { TABLE_DOMAINS, CORE_TABLE_BOUNDS };
