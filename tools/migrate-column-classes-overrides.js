'use strict';

// The column-class generator's REVIEWED OVERRIDES table (rule b), moved verbatim out of
// tools/migrate-column-classes.js (the generator is at its file-size cap). Pure data: every entry is a
// `<db>/<table>.<column>` key with the class and the reason the generator writes to
// packages/installer/lib/migrate/column-classes.reasons.json. Read only by the generator.

// ----------------------------------------------------------------------------------------------
// Reviewed overrides (rule b). Every entry carries the reason written to column-classes.reasons.json.
// In tools the brand maps are the identity, so these overrides are about VALUE SEMANTICS, not the
// rename: they were reviewed against a brand census of the legacy store.
// ----------------------------------------------------------------------------------------------
const OVERRIDES = {
  // -- semantic even though the census flags brand content: a git branch name
  //    is a ref in a user's repositories, never renamed by the export, so it is byte-copied ----
  //    (only core.db carries agent_sessions.git_branch in this build; keyed per DB in case another does)
  'core.db/agent_sessions.git_branch': { class: 'semantic', reason: 'git branch ref (e.g. oss/fix-memda) in a user\'s repos; never a brand rename - byte copy; read packages/ctm/db.js:12116' },
  // -- semantic: the portable logical memory-repository identity
  //    is an EXPLICIT trusted id, never a filesystem locator. The `path` class above rewrites values
  //    through the brand-home map and `--path-alias`; that would corrupt an explicit logical identity,
  //    so this column is byte-copied. Checked against the writer's own contract
  //    (`memory_repository_id: \'workspace:\'+explicitLogicalId /* or null */`).
  'core.db/ctm_prompt_origins.source_memory_repository_id': { class: 'semantic', reason: 'exact trusted logical identity (`workspace:<explicitLogicalId>`, the memory_repository_id form), NOT a filesystem path: byte copy is required so an explicit registration id is never path-alias/brand-rewritten by the `path` class; DDL packages/ctm/lib/migrations/v62-prompt-origin.js:26' },

  // -- kind "tag": enum-like values the code writes and matches --------------------------------
  // The session AGENT identifier: an enum the code writes and matches ("memda"/"memda-coding",
  // "codex", "claude"), never prose. It is the same class as the other stored identifiers below, so
  // its brand spelling is renamed exactly as code is renamed (the migrator's `tag` class), and a
  // non-brand value ("codex") is untouched by that same rename. Verified in the fresh schema (all
  // twelve were `semantic` before this override; every table and column below is in the manifest).
  'core.db/worker_sessions.agent': { class: 'tag', reason: 'session agent enum (memda/codex/claude); DDL packages/ctm/db/parts/05-migrate-to.js:125' },
  'core.db/session_lead_effort.agent': { class: 'tag', reason: 'session agent enum; written packages/ctm/lib/storage/session-lead-effort-store.js:20' },
  'core.db/session_lead_route.agent': { class: 'tag', reason: 'session agent enum; written packages/ctm/lib/storage/session-lead-route-store.js:56' },
  'core.db/session_lead_token.agent': { class: 'tag', reason: 'session agent enum; written packages/ctm/lib/storage/session-lead-route-store.js:183' },
  'core.db/session_lead_token_staging.agent': { class: 'tag', reason: 'session agent enum; written packages/ctm/lib/lead-model-transition-store.js:675' },
  'core.db/session_lead_model.agent': { class: 'tag', reason: 'session agent enum; written packages/ctm/lib/lead-model-transition-store.js:222' },
  'core.db/session_subagent_pick_launch.agent': { class: 'tag', reason: 'session agent enum; written packages/ctm/lib/storage/delegate-pref-mirror-store.js:236' },
  'core.db/delegate_pref_mirror.agent': { class: 'tag', reason: 'session agent enum; DDL packages/ctm/lib/migrations/v48-delegate-pref-mirror.js:28, written packages/ctm/lib/storage/delegate-pref-mirror-store.js:72' },
  'core.db/scrollback_identity.agent_type': { class: 'tag', reason: 'session agent enum; DDL packages/ctm/db/parts/12-run-migrations.js:718, written packages/ctm/db/parts/22-load-scrollback.js:98' },
  'core.db/session_model_preferences.agent_type': { class: 'tag', reason: 'session agent enum; DDL packages/ctm/lib/migrations/v6-session-model-preferences.js:15, written packages/ctm/db/parts/19-normalize-review.js:560' },
  'core.db/session_surface_preferences.agent_type': { class: 'tag', reason: 'session agent enum; DDL packages/ctm/db/parts/05-migrate-to.js:357' },
  'core.db/coding_session_model_state.agent_type': { class: 'tag', reason: 'session agent enum; DDL packages/ctm/lib/migrations/v42-coding-session-model-state.js:37, written packages/ctm/lib/storage/coding-session-model-store.js:48' },
  'core.db/session_lead_token.model': { class: 'tag', reason: 'enum model id ("memda-worker"); tsv kind=tag; written packages/ctm/db.js:18276' },
  'core.db/session_subagent_pick_launch.origin': { class: 'tag', reason: 'enum origin ("memda"); tsv kind=tag; table DDL packages/ctm/db.js:7614' },
  'task-manager.db/settings.key': { class: 'tag', reason: 'prefixed setting name (memda_draft_<uuid>); tsv kind=tag; written packages/ctm/api-prompts.js:6945' },
  'task-manager.db/conversation_migration_state.provider': { class: 'tag', reason: 'migration-done marker (memda-identity-rekey-v1); tsv kind=tag; packages/ctm/lib/migrations/dc-memda-identity-rekey.js' },
  'memda-brain.db/memories.source': { class: 'tag', reason: 'adapter/source enum (memda-coding, memda-chat, ...); tsv kind=tag; written packages/agent/memory/session-ingest-service.js:190' },
  'memda-brain.db/runtime_events.source': { class: 'tag', reason: 'event-source enum (memda.event-loop); tsv kind=tag; monitored packages/agent/lib/event-loop-monitor.js' },
  'memda-brain.db/mcp_tool_usage.tool': { class: 'tag', reason: 'MCP tool-name enum (memda_*); tsv kind=tag; table DDL packages/agent/brain.js:2478' },
  'memda-brain.db/mcp_tool_outcomes.tool': { class: 'tag', reason: 'MCP tool-name enum, same vocabulary as mcp_tool_usage.tool: the registry\'s registered names with every other string collapsed to unknown_tool (packages/agent/lib/mcp-usage-observation.js); table DDL packages/agent/brain/mcp-usage-schema.js:27' },
  'memda-brain.db/model_usage_ledger.source': { class: 'tag', reason: 'ledger-source enum (memda); tsv kind=tag; written packages/agent/brain.js:5215' },
  'memda-brain.db/usage_observations.owner': { class: 'tag', reason: 'owner enum (memda); tsv kind=tag' },
  'memda-brain.db/usage_observations.source': { class: 'tag', reason: 'source enum (memda.provider); tsv kind=tag' },
  'memda-brain.db/usage_owner_revisions.owner': { class: 'tag', reason: 'owner enum (memda); tsv kind=tag' },
  'memda-brain.db/usage_tariff_snapshots.owner': { class: 'tag', reason: 'owner enum (memda); tsv kind=tag; packages/agent/brain/migrations.js:2815' },
  'memda-brain.db/usage_price_evidence.owner': { class: 'tag', reason: 'owner enum (memda); tsv kind=tag' },

  // -- brand-token ENUM columns (the first-boot fix for a migrated home) ---------------------------
  // The product IDENTITY stored as an enum: `provider`, `origin`, `runner`, `adapter`, `agent_type`.
  // The current build writes and matches its OWN brand spelling (packages/shared/conversation-admission.js
  // :71-72 normalizes the product spelling to itself and :174 drops anything else as `unknown_provider`),
  // so a value the legacy build wrote is a value this build refuses, and a migrated home failed its
  // first boot (``origin`` hit the table's own CHECK, ``provider`` was refused at admission/rebuild).
  // `tag` renames the brand spelling exactly as code is renamed and copies every other enum value
  // (codex, claude, openai, ctm, pty, ...) verbatim: the class map rewrites a cell only when it
  // EXACTLY equals a legacy brand spelling, so a pure enum column is safe even with no brand cell in
  // a snapshot. Free text (titles, memories, knowledge triples, workspaces.name, approval_rules.category)
  // and the git-branch ref stay `semantic` -- see the semantic blocks above.
  'memda-brain.db/conversation_projection_origins_v2.origin': { class: 'tag', reason: 'projection origin enum (\'ctm\' / the product): DDL CHECK (origin IN (...)) packages/agent/memory/conversation-projection-v2.js:96-98, written packages/agent/loops/brain-custom-writes.js:633; this build writes the CURRENT token, so a migrated legacy token hits SQLITE_CONSTRAINT_CHECK on the first write' },
  'memda-brain.db/conversation_projection_v2.provider': { class: 'tag', reason: 'projection provider enum: packages/shared/conversation-admission.js:71-72 normalizes the product spelling to itself and :174 drops anything else as unknown_provider, so a migrated legacy spelling is refused at admission/rebuild; written packages/agent/memory/conversation-projection-v2.js:284' },
  'memda-brain.db/routing_workflow_nodes.runner': { class: 'tag', reason: 'workflow node runner enum, DDL DEFAULT packages/agent/brain/schema.js:970, written packages/agent/routing/workflow-service.js:317' },
  'memda-brain.db/conversation_attempts.provider': { class: 'tag', reason: 'attempt provider enum, the same vocabulary as the other provider columns; written packages/agent/brain/conversation.js:336' },
  'memda-brain.db/chat_messages.model_provider': { class: 'tag', reason: 'chat provider enum, the same vocabulary as the other provider columns; written packages/agent/brain.js:3976' },
  'task-manager.db/conversation_text_items_v2.provider': { class: 'tag', reason: 'admitted conversation row provider (packages/shared/conversation-admission.js:156-157 normalizeProvider, :215 the admitted item): this build admits only its own token, a legacy one is dropped as unknown_provider' },
  'task-manager.db/conversation_import_stage_v2.provider': { class: 'tag', reason: 'staged import provider, the same vocabulary; written packages/ctm/lib/memda-history-cutover-v2.js:370' },
  'task-manager.db/conversation_ingest_cursor_v2.provider': { class: 'tag', reason: 'ingest cursor provider, the same vocabulary; written packages/ctm/lib/conversation-store-v2.js:864' },
  'task-manager.db/transcript_files.provider': { class: 'tag', reason: 'transcript provider enum; written packages/ctm/lib/transcript-store/parts/04-ingest-jsonl.js:200' },
  'task-manager.db/source_archive_manifest.provider': { class: 'tag', reason: 'archive manifest provider enum, DDL CHECK (provider IN (...)) packages/ctm/lib/migrations/v33-session-durability.js:14: the legacy token is one of the three values, so a migrated legacy row is refused on the next upsert of that row' },
  'core.db/agent_sessions.provider': { class: 'tag', reason: 'session provider enum; written packages/ctm/db/parts/26-upsert-session.js:249' },
  'core.db/agent_sessions.model_provider': { class: 'tag', reason: 'session provider enum, same writer as agent_sessions.provider; packages/ctm/db/parts/26-upsert-session.js:249' },
  'core.db/ctm_sessions.provider': { class: 'tag', reason: 'session provider enum; written packages/ctm/db/parts/26-upsert-session.js:184' },
  'core.db/startup_tasks.type': { class: 'tag', reason: 'startup task kind enum (DEFAULT \'pty\'), DDL packages/ctm/db/parts/12-run-migrations.js:676, written :799; the brand value is the task kind that names the product' },
  'telemetry.db/ctm_runtime_events.adapter': { class: 'tag', reason: 'adapter enum (the same vocabulary as the already-`tag` memda-brain.db/memories.source: memda-coding / memda-chat ...), never prose and never a URL; written packages/ctm/db/parts/09-parse-runtime.js:110 and :549. A migrated legacy spelling would name an adapter this build no longer recognises' },
  'telemetry.db/smart_routing_summaries.agent_type': { class: 'tag', reason: 'session agent enum, the same vocabulary as the core.db agent_type columns already classed `tag`; written packages/ctm/db/parts/19-normalize-review.js:713' },


  // -- the same identity vocabulary in the DBs the domain split moved --------------------------------
  // A `tag` rewrites a cell ONLY when it EXACTLY equals a legacy brand spelling, so classing a pure
  // enum column is safe even when a snapshot holds no brand cell: the class says "this value is the
  // product identity", not "this snapshot has one". The usage ledger moved from memda-brain.db to
  // telemetry.db and its class was left behind with the old key; `runner` and `provider` siblings of
  // already-classed columns are the same validated enums (RUNNERS / normalizeProvider).
  'telemetry.db/ctm_runtime_events.provider': { class: 'tag', reason: 'runtime-event provider identity, the same enum as the `adapter` column beside it (packages/shared/conversation-admission.js:71-72): written packages/ctm/lib/runtime-approval-recorder.js:458 through the normalizer packages/ctm/db/parts/09-parse-runtime.js:110; a legacy spelling names a provider this build cannot match' },
  'task-manager.db/conversation_sources.provider': { class: 'tag', reason: 'conversation-source provider identity: compared as a SQL literal (`WHERE provider=\'memda\'` packages/ctm/lib/migrations/dc-memda-identity-rekey.js:305), written packages/ctm/lib/memda-history-migrator-v2.js:108' },
  'memda-brain.db/routing_workflow_node_runs.runner': { class: 'tag', reason: 'workflow node RUN runner enum, the same validated vocabulary as routing_workflow_nodes.runner (packages/agent/routing/workflow-service.js:266 RUNNERS + default \'memda\', read back :138); written packages/agent/routing/workflow-runner.js:106' },
  'telemetry.db/usage_observations.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_purge_fences.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_source_record_purge_fences.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_source_checkpoints.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_owner_revisions.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_source_first_anchors.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_anchor_replay_cursors.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_prompt_tasks.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_task_mapping_coverage.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_turn_attributions.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_turn_tasks.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_tariff_snapshots.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_price_evidence.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_budget_targets.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_billing_reports.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_reporting_jobs.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_call_links.owner': { class: 'tag', reason: 'usage-ledger owner identity enum (values `ctm` / the product owner): the store is created with the brand owner (packages/agent/brain/usage-accounting.js:13 `{ owner: \'memda\' }`) and the schema compares it (packages/shared/usage-store.js:237 `WHEN NEW.owner=\'ctm\'`); the memda-brain.db twin of this column is already classed `tag`, so the class travels with the table into telemetry.db' },
  'telemetry.db/usage_observations.source': { class: 'tag', reason: 'usage-ledger source enum (the brand-spelled source label, e.g. memda-ledger -- packages/agent/brain/models.js:1675); the memda-brain.db twin (usage_observations.source) is already classed `tag`, so the class travels with the table into telemetry.db' },

  // -- identity: the fleet instance-id map, not a brand rename ---------------------------------
  'memda-brain.db/brain_local_identity.instance_id': { class: 'identity', reason: 'this host\'s instance id (memda-<host>-<suffix>); written packages/agent/brain.js:384' },
  'memda-brain.db/brain_row_clock.origin_instance_id': { class: 'identity', reason: 'per-origin version-vector key' },
  'memda-brain.db/brain_vv.origin_instance_id': { class: 'identity', reason: 'version-vector origin key' },
  'memda-brain.db/brain_member_vv.origin_instance_id': { class: 'identity', reason: 'member version-vector origin key' },
  // The two siblings were left `semantic` (classifyColumn's TEXT default) while the four above moved, so
  // ONE migration left a brain holding two spellings of its own origin id. The value is the same brain
  // origin id (`<brand>-<host>-<6hex>`) in both, so the same class applies; what differs is the reader.
  'memda-brain.db/embedding_keys.origin_instance_id': { class: 'identity', reason: 'the same brain origin id as its siblings (`<brand>-<host>-<6hex>`), and it is COMPARED: the capture trigger fires only while the new key belongs to this host (`AND NEW.origin_instance_id = <local id>`, packages/agent/embeddings/vector-sync.js:69) and seedEmbeddingKeysClock walks the keys this host computed with `WHERE k.origin_instance_id = ?` (packages/agent/embeddings/vector-sync.js:234, local id from brain_local_identity); it is also served in the feed (:314,333) and copied on join (:650). Left `semantic`, a migrated brain\'s pre-existing key rows keep the legacy spelling, match no row in that walk and never get a clock row — the vectors silently never ship. Written packages/agent/embeddings/vector-store.js:486' },
  'memda-brain.db/brain_sync_conflicts.origin_instance_id': { class: 'identity', reason: 'the same brain origin id its identity-classed siblings carry (`<brand>-<host>-<6hex>`; written with the conflicting entry\'s `origin`, packages/agent/brain/brain-sync-v2.js:637-644). Display-only today — the only production occurrence is that INSERT; no reader matches it against a live id — so the class is for consistency with the row clock and vv siblings after a migration, not for a reader' },
  // Reviewed NO-RULE verdict, recorded so the next reviewer does not have to re-derive it: this column is
  // the brain's own origin id when `key = 'instance_id'`, but NOTHING ever writes that row -- not in this
  // tree and not in its history (`git log --all -S` for the writer; every `owner (key, value)` INSERT
  // writes name/first_name/last_name/timezone/email, packages/agent/agent.js:718-721 via packages/agent/brain.js:2269).
  // The only sighting is a READ fallback (packages/agent/brain/brain-sync-store.js:47), so the `semantic` byte
  // copy is what it has always been and no identity rule is added for a value nothing produces.
  'memda-brain.db/owner.value': { class: 'semantic', reason: 'no writer for `key = \'instance_id\'` exists in the tree or its history (the owner table\'s writers set name/first_name/last_name/timezone/email: packages/agent/agent.js:718-721 through packages/agent/brain.js:2269 `setOwner`); only a reader falls back to it (packages/agent/brain/brain-sync-store.js:47 `localBrainInstanceId`), so the brain origin id it might hold is never produced by this build and stays a byte copy' },

  // -- path: values the code resolves and reads back from disk ---------------------------------
  'core.db/ctm_sessions.title_mirror_error': { class: 'path', reason: 'tsv kind=path-only; not a home-dir path, but the tools/tests path prefix in it is mapped (packages/ctm/db.js:19511)' },
  'core.db/scrollback_identity.cwd': { class: 'path', reason: 'session cwd, resolved to a directory; DDL packages/ctm/db.js:6955' },
  'core.db/startup_tasks.cwd': { class: 'path', reason: 'task cwd; written packages/ctm/db.js:2840' },
  'core.db/startup_tasks.worktree_path': { class: 'path', reason: 'task worktree on disk; written packages/ctm/db.js:2840' },
  'core.db/program_lanes.repo_root': { class: 'path', reason: 'the lane\'s repo checkout on disk (absolute; the TL session\'s repo home); DDL packages/ctm/lib/migrations/v64-program-store.js:50' },
  'core.db/session_edit_paths.rel_path': { class: 'path', reason: 'repo-relative edited file path' },
  // -- path: the prompt-origin journal's `source_repository_id`
  //    is the local Git common dir (`localGitCommonDir`) the source turn was authored in — a real
  //    filesystem locator resolved and compared as filesystem identity, so the `path` class
  //    (brand-home map + `--path-alias`) is the honest class — the same one
  //    `core.db/program_lanes.repo_root` and `core.db/workspace_bindings.host_path` carry. Classing it
  //    `semantic` would byte-copy a user home path into the migration sandbox verbatim. Its SIBLING
  //    `source_memory_repository_id` is the opposite case and lives in the semantic block above.
  //    DDL packages/ctm/lib/migrations/v62-prompt-origin.js:26.
  'core.db/ctm_prompt_origins.source_repository_id': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the local Git common dir of the source turn (`repository_id: localGitCommonDir`); DDL packages/ctm/lib/migrations/v62-prompt-origin.js:26' },
  'telemetry.db/prompt_executions.project_path': { class: 'path', reason: 'tsv kind=path-only; telemetry.go project dir' },
  'core.db/images.file_path': { class: 'path', reason: 'absolute image path; written packages/ctm/db.js:10879' },
  'core.db/terminal_draft_images.working_path': { class: 'path', reason: 'draft working directory; resolved packages/ctm/db.js:11043; DDL packages/ctm/db.js:5959' },
  'core.db/terminal_draft_delivery_ledger.working_path': { class: 'path', reason: 'copied from terminal_draft_images.working_path at admission (packages/ctm/lib/terminal-draft-delivery-ledger.js:30,53); DDL packages/ctm/lib/migrations/terminal-draft-delivery-ledger-schema.js:9' },
  'core.db/worker_sessions.report_path': { class: 'path', reason: 'worker report file under the data dir; written packages/ctm/lib/session-create/delegate-worker.js:179' },
  'telemetry.db/prompt_executions.cwd': { class: 'path', reason: 'execution cwd; path rule' },
  'telemetry.db/review_repos.path': { class: 'path', reason: 'review repo checkout path' },
  'telemetry.db/review_repos.repo_root': { class: 'path', reason: 'review repo root on disk' },
  'memda-brain.db/job_runs.artifact_path': { class: 'path', reason: 'job artifact file; table DDL packages/agent/brain.js (job_runs)' },
  'task-manager.db/source_archive_manifest.archive_path': { class: 'path', reason: 'transcript archive file; written packages/ctm/lib/transcript-archiver.js:398' },

  // -- path (parity fix): path-NAMED columns that were left `semantic`, so the copy
  //    byte-copied them and neither `--path-alias` nor the brand-home map ever rewrote them. A
  //    transcript path in a live home would then survive into the sandbox verbatim: the
  //    side reads real transcripts (non-deterministic, and a privacy leak out of the sandbox). The
  //    `path` class rewrites the legacy brand home prefix and every explicit `--path-alias` prefix.
  //    Every column below is confirmed from its writer to hold a filesystem path (absolute or ~),
  //    never prose and never a URL. All reasons share the prefix "path-bearing; byte copy would skip
  //    --path-alias and the brand-home map".
  'core.db/agent_sessions.jsonl_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — provider transcript jsonl (a user\'s ~/.claude/projects dir); DDL packages/ctm/lib/migrations/v1-schema-split.js:54, written packages/ctm/db.js:7168' },
  'core.db/agent_sessions.project_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the session project dir; DDL packages/ctm/lib/migrations/v1-schema-split.js:53, written packages/ctm/db.js:7168' },
  'core.db/coding_model_profiles.artifact_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the writer validates it as a "bounded host path" (packages/ctm/lib/lead-model-transition-store.js:333), written :344' },
  'core.db/ctm_sessions.cwd': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — session cwd; written packages/ctm/db.js:7168 (sessions→ctm_sessions) / read packages/ctm/api-prompts.js:4545' },
  'core.db/ctm_sessions.project_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — session project dir; written packages/ctm/db.js:7168 / read packages/ctm/api-prompts.js:4545,4755' },
  'core.db/permission_rules.project_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the rule\'s project dir; the wildcard default \'*\' (packages/ctm/db.js:11816) carries no prefix and is unaffected' },
  'core.db/session_index.cwd': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — session cwd; the index is a projection of sessions, written packages/ctm/db.js:7398' },
  'core.db/session_index.jsonl_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — provider transcript jsonl, path.resolve()d by its readers; written packages/ctm/db.js:7398, read packages/ctm/api-prompts.js:2299' },
  'core.db/session_index.project_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — session project dir; written packages/ctm/db.js:7398' },
  'core.db/sync_transcript_replicas.jsonl_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the replica file ON DISK (targetPath); written packages/ctm/lib/sync-transcript-file.js:558' },
  'core.db/workspace_bindings.host_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — this host\'s checkout dir for a logical workspace; written packages/ctm/db.js:1906, resolved packages/ctm/lib/workspace-bindings.js:64' },
  'task-manager.db/conversation_import_source_stats.jsonl_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the imported transcript jsonl; written packages/ctm/lib/transcript-store.js:1577' },
  'task-manager.db/conversation_projection_staging.source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the source transcript file a staged row came from; written packages/ctm/lib/conversation-commit-kernel.js:1630' },
  'task-manager.db/conversation_session_cutover_v2.source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the cutover source transcript; read packages/ctm/lib/row-cursor-registry.js:619' },
  'task-manager.db/ctm_domain_split_state.pre_split_backup_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the pre-split DB backup file; DDL packages/ctm/lib/domain-split-migration.js:152, written :211' },
  'task-manager.db/feedback_attachments.file_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the attachment image on disk, taken from images.file_path (already `path`); written packages/ctm/lib/feedback-store.js:388' },
  'task-manager.db/feedback_items.project_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the reported session\'s project dir (ctm.cwd || ctm.project_path || agent.project_path); written packages/ctm/lib/feedback-store.js:272,281' },
  'task-manager.db/session_action_digest.source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the live transcript file a turn\'s digest came from (required absolute by the writer); written packages/ctm/lib/transcript-manifest-store.js:224' },
  'task-manager.db/session_resume_lineage.seed_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the seed transcript file; DDL packages/ctm/lib/migrations/v33-session-durability.js:44, written packages/ctm/lib/storage/resume-lineage-store.js:16' },
  'task-manager.db/source_archive_manifest.pin_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the pinned transcript path (current writer sets \'\', legacy rows hold a real path; sibling archive_path is already `path`); DDL packages/ctm/lib/migrations/v33-session-durability.js:25' },
  'task-manager.db/source_archive_manifest.source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the archived transcript jsonl (member.sourcePath); written packages/ctm/lib/transcript-archiver.js:261, compared to jsonlPath packages/ctm/lib/session-identity-guard.js:31' },
  'task-manager.db/source_archive_manifest.trash_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the trash-dir path of a trashed transcript; DDL packages/ctm/lib/migrations/v33-session-durability.js:30, read packages/ctm/lib/transcript-archiver.js:879' },
  'task-manager.db/agent_doc_write_payloads.source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the archived transcript jsonl the doc write came from (member.sourcePath, the same value as source_archive_manifest.source_path, which is `path`); the row key the pass replaces by; written packages/ctm/lib/transcript-manifest-store.js:replaceDocWrites via lib/agent-doc-writes.js:309' },
  'task-manager.db/agent_doc_write_scans.source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the scan watermark key, the same transcript path as agent_doc_write_payloads.source_path; left unmapped, every migrated source would read as unscanned and the pass would re-scan the whole history; written packages/ctm/lib/transcript-manifest-store.js:replaceDocWrites' },
  'task-manager.db/agent_doc_snapshots.source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the archived transcript jsonl the snapshot was read from, the same key as agent_doc_write_payloads.source_path; DDL packages/ctm/lib/migrations/v69-agent-doc-writes.js:44' },
  'core.db/oneoff_attempts.repo_root': { class: 'path', reason: 'the checkout the one-off attempt worktree is cut from (absolute), mapped like program_lanes.repo_root; DDL packages/ctm/lib/migrations/v71-oneoff-attempts.js:39' },
  'core.db/oneoff_attempts.landing_root': { class: 'path', reason: 'the attempt\'s `<git common dir>/landing` directory (absolute), follows its repo; DDL packages/ctm/lib/migrations/v71-oneoff-attempts.js:38' },
  'core.db/oneoff_attempts.worktree_path': { class: 'path', reason: 'the attempt\'s worktree on disk (absolute) the reaper removes; DDL packages/ctm/lib/migrations/v71-oneoff-attempts.js:42' },
  'task-manager.db/transcript_byte_backfill_ranges.jsonl_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the transcript jsonl a byte range covers; read packages/ctm/lib/conversation-import-diagnostics.js:133' },
  'task-manager.db/transcript_events.jsonl_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the transcript jsonl an event came from; DDL packages/ctm/lib/transcript-store.js:357, written :2598' },
  'task-manager.db/transcript_files.jsonl_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — path.resolve()d by its reader (packages/ctm/api-prompts.js:2299); DDL packages/ctm/lib/transcript-store.js:331 (PRIMARY KEY)' },
  'telemetry.db/code_reviews.artifact_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the review artifact file; written packages/ctm/db.js:14761' },
  'telemetry.db/code_reviews.project_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the reviewed project dir; written packages/ctm/db.js:14761' },
  'telemetry.db/review_comments.file_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the commented file inside the review repo; written packages/ctm/db.js:14843' },
  'telemetry.db/review_repos.git_dir': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the repo\'s realpath\'d .git directory (packages/ctm/lib/review-repo-registry.js:394-399); sibling path/repo_root are already `path`' },
  'usage.db/usage_backfill_queue.source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — a usage jsonl queued for backfill; written packages/ctm/lib/usage-ledger/store.js:947' },
  'usage.db/usage_files.source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the provider usage jsonl on disk; written packages/ctm/lib/usage-ledger/store.js:204' },
  'memda-brain.db/conversation_sessions.worktree_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — a forked session\'s worktree dir; DDL packages/agent/brain/schema.js:815, written packages/agent/brain/conversation.js:179' },
  'memda-brain.db/eval_benchmark_runs.artifact_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the run artifact file; written packages/agent/brain/benchmarks.js:389' },
  'memda-brain.db/skill_executions.artifact_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the run-artifact file holding a failure body (packages/agent/lib/run-artifacts.js); written packages/agent/brain.js:4373' },
  'memda-brain.db/skills.import_source_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the imported SKILL.md path on disk; written through the skill import (packages/agent/brain.js:4347 ALLOWED_FIELDS)' },
  'memda-brain.db/training_runs.data_path': { class: 'path', reason: 'path-bearing; byte copy would skip --path-alias and the brand-home map — the training dataset path; DDL packages/agent/brain/schema.js:730, written packages/agent/brain/coding.js:267' },

  // -- OpenCode store: an absolute workspace directory the reader resolves and returns ----------
  'opencode.db/session.directory': { class: 'path', reason: 'session workspace directory, returned as project_path; read packages/ctm/lib/opencode-conversation-store.js:305' },

  // -- json: selected leaves are mapped, the rest is owner history ------------------------------
  'core.db/worker_sessions.launch_json': {
    class: 'json',
    paths: {
      '$.briefPath': 'path',
      '$.originalBriefPath': 'path',
      '$.renderedBriefPath': 'path',
      '$.cwd': 'path',
      '$.ownedPaths[*]': 'path',
      '$.mcpServerNames[*]': 'tag',
    },
    rest: 'semantic',
    reason: 'launch recipe: brief/cwd/owned-paths are data-dir paths, mcp server names are the brand tag; written packages/ctm/lib/session-create/delegate-worker.js:505',
  },
  'core.db/worker_sessions.runtime_json': {
    class: 'json',
    paths: {
      '$.touched_paths[*]': 'path',
      '$.progress[*].advisories[*].paths[*]': 'path',
    },
    rest: 'semantic',
    reason: 'runtime state: touched/scope-violation paths are file paths; written packages/ctm/lib/session-create/worker-observability.js:653 (initial shape delegate-worker.js:536)',
  },
  'core.db/programs.charter_json': {
    class: 'json',
    paths: { '$.repos[*].root': 'path' },
    rest: 'semantic',
    reason: 'program charter: repos[].root is a repository path, mapped like program_lanes.repo_root (a --path-alias follows the repo); goal text and names are owner history; written packages/ctm/lib/storage/program-store.js:657',
  },
  'core.db/program_member_claims.charter_repos_json': {
    class: 'json',
    paths: { '$[*]': 'path' },
    rest: 'semantic',
    reason: 'the member copy of the charter repo roots (an array of path strings, packages/ctm/lib/program/reconcile.js:76-84), mapped like programs.charter_json; written packages/ctm/lib/storage/program-peer-store.js:148',
  },
  'task-manager.db/session_action_digest.digest_json': {
    class: 'json',
    paths: { '$.edited[*].path': 'path' },
    rest: 'semantic',
    reason: 'per-turn digest: edited[] carries file paths; written packages/ctm/lib/session-action-digest.js:172',
  },
  'memda-brain.db/memories.metadata': {
    class: 'json',
    paths: {
      '$..cwd': 'path',
      '$..sourceFile': 'path',
      '$..sourcePath': 'path',
    },
    rest: 'semantic',
    reason: 'memory metadata: cwd/sourceFile/sourcePath are filesystem paths; written packages/agent/memory/session-ingest-service.js:171, packages/agent/memory/consolidation.js:467',
  },

  // -- legacy-title: the generated default session TITLE (a brand-spelled literal) ----------------
  //    A session created without a requested title is stored with the generated default
  //    (`Memda session`, brand.js LEGACY.generatedSessionTitle). Exactly that cell -- nothing that
  //    merely contains it -- becomes this build's spelling of the same title; every real, user-written
  //    title is copied verbatim, because a title is user content, never a value to fuzz. The class is
  //    maps.js `makeLegacyTitleMap` (engine.js writes it, verify.js re-derives it independently).
  'core.db/ctm_sessions.title': { class: 'legacy-title', reason: 'the generated default title ("Memda session", brand.js LEGACY.generatedSessionTitle) is brand-spelled: exactly that cell becomes this build\'s spelling, every real title is copied verbatim; written packages/ctm/lib/session-create/transcript.js:21 and :85' },
  'core.db/agent_sessions.title': { class: 'legacy-title', reason: 'the generated default title ("Memda session", brand.js LEGACY.generatedSessionTitle) is brand-spelled: exactly that cell becomes this build\'s spelling, every real title is copied verbatim; written packages/agent/coding/session-index.js:127' },

  // -- legacy-default: the oss core ships no default relay ----------------------------------------
  //    The relay is plugin configuration, so a migrated home must not keep a legacy default origin:
  //    the migrator maps exactly the tools build's legacy defaults to '' (no relay configured) and
  //    copies every other (custom) URL verbatim. The legacy literals live in the migrator's
  //    keep-blocked files (packages/installer/lib/migrate/maps.js and verify.js), never here: this file is
  //    exported, so a literal legacy origin would be renamed to the current brand and the class
  //    would then match nothing in an exported run.
  'task-manager.db/ctm_remote_instances.relay_url': { class: 'legacy-default', reason: 'the relay is plugin configuration; legacy default origins map to \'\' (no relay), custom URLs copy verbatim; the defaults are packages/ctm/lib/remote-relay-store.js:13 (DEFAULT_RELAY_URL) and the rev-1 hosted origin it replaced' },
  'task-manager.db/ctm_remote_instances.mobile_url': { class: 'legacy-default', reason: 'the relay is plugin configuration; legacy default origins map to \'\' (no relay), custom URLs copy verbatim; mobile_url defaults to the relay URL (packages/ctm/lib/remote-relay-store.js:165-166) and the rev-1 mobile host it replaced' },

  // -- mcp-tokens: saved prompt / memory / skill text that names an MCP tool ----------------------
  //    A migrated user's saved prompts, memories and skills spell the legacy MCP tools
  //    (`memda_get_session`, `ask_memda`, `mcp__memda__memda_search_sessions`), which this build's MCP
  //    server does not serve and there is no alias window for. The class rewrites EXACT legacy tool
  //    tokens to the current brand's names and copies everything else verbatim (no prose fuzzing), and
  //    reports the matches it deliberately left alone (a suffixed name, a URL/path, a bare server name).
  //    The legacy token list lives in the migrator's keep-blocked data (packages/installer/lib/brand.js LEGACY),
  //    never here: this file is exported, so a literal legacy token would be renamed and stop matching.
  //    The columns are the text surfaces a saved prompt, memory or skill is quoted from; the other
  //    columns of these tables (metadata, timestamps, ids, ranking) stay semantic, and the FTS tables
  //    over them are rebuilt by the engine when their content table changes. A rewritten token leaves
  //    the entity's embedding vector slightly stale (embeddings are keyed by entity id): accepted, the
  //    vector is re-derived on the next embed, and the alternative -- refusing the migration over a
  //    stale vector -- is worse for the user.
  'memda-brain.db/memories.content': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim; a rewrite leaves this row\'s embedding vector slightly stale (vectors are keyed by entity id), which is accepted -- the vector is re-derived on the next embed' },
  'memda-brain.db/memories.content_raw': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'memda-brain.db/memories.subject': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'memda-brain.db/memories.trigger_hint': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'memda-brain.db/skills.description': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'memda-brain.db/skills.prompt_template': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim; skills.import_content_hash hashes the SOURCE SKILL.md, not this column (packages/agent/skills/claude-code-reader.js:464)' },
  'memda-brain.db/skills.tool_definitions': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'memda-brain.db/skills.execution': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  // A permission rule names the MCP server and its tools in structured form (`MCP(<server>)`,
  // `MCP(<server>/<tool>)`, `MCP(<server>/*)`, `MCP(<server>:readonly)`, `mcp__<server>__*`): after the
  // rename the legacy spelling matches nothing, so an always-allow rule would silently stop applying.
  // The class rewrites exactly those forms (maps.js makeMcpTokenMap); `exceptions` stays semantic -- it
  // mixes path values and rule strings in one array, and no exception names the MCP server today.
  'core.db/perm_rules.rule': { class: 'mcp-tokens', reason: 'permission rule text: MCP(<server>...) and mcp__<server>__* name the legacy MCP server, which this build serves under its own name; rule syntax read packages/ctm/lib/permission-match.js:14-22 and :220-231' },
  'memda-brain.db/jobs.prompt': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'core.db/prompts.title': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'core.db/prompts.content': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'core.db/prompt_versions.title': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'core.db/prompt_versions.content': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'core.db/templates.content': { class: 'mcp-tokens', reason: 'exact legacy MCP tool tokens rewritten; prose copied verbatim' },
  'core.db/prompts.content_html': { class: 'mcp-tokens', reason: 'the rendered HTML mirror of prompts.content gets the same exact-token rewrite, so source and render name the same tools; prose copied verbatim' },
  'core.db/prompt_versions.content_html': { class: 'mcp-tokens', reason: 'the rendered HTML mirror of prompt_versions.content gets the same exact-token rewrite, so source and render name the same tools; prose copied verbatim' },
  'core.db/templates.content_html': { class: 'mcp-tokens', reason: 'the rendered HTML mirror of templates.content gets the same exact-token rewrite, so source and render name the same tools; prose copied verbatim' },

  // -- slug-prefix: the brand-slug-prefixed conversation-source id (`<slug>:<id>`) ----------------
  //    The product builds a conversation source's identity as `${provider}:${sessionId}` with the
  //    brand slug spelled in (`packages/ctm/lib/conversation-commit-kernel/parts/01-functions.js:16`,
  //    lib/memda-history-migrator-v2.js:140, lib/memda-history-cutover-v2.js:795), and the exported
  //    identity re-key matches rows by that same id with ITS OWN (current-spelled) literal
  //    (`dc-<slug>-identity-rekey.js:298-299`, `UPDATE ... WHERE source_id=?`). Copied verbatim, a
  //    migrated row keeps the LEGACY prefix and the re-key never finds it -- so the class rewrites the
  //    LEADING `<legacy slug>:` to the current one and copies the rest of the id (its own `:` included)
  //    verbatim. Every column that stores or references that id carries the class, so the joins hold:
  //    conversation_sources (the row itself), conversation_source_members/manifest/debt and
  //    conversation_projection_staging (FK-style references), the per-source state tables
  //    (cursor/generation/cutover/import stats/backfill ranges), and the tombstone's JSON array of
  //    source ids. Classes are maps.js makeSlugPrefixMap (engine.js writes it, verify.js re-derives it).
  'task-manager.db/conversation_sources.source_id': { class: 'slug-prefix', reason: 'the conversation-source identity `<slug>:<sessionId>`: the leading brand slug is rewritten to this build\'s; written packages/ctm/lib/conversation-commit-kernel/parts/01-functions.js:16, lib/memda-history-migrator-v2.js:140, lib/memda-history-cutover-v2.js:795; matched by dc-<slug>-identity-rekey.js:298-299 with the current spelling' },
  'task-manager.db/conversation_source_members.source_id': { class: 'slug-prefix', reason: 'the FOREIGN KEY back to conversation_sources.source_id (dc-<slug>-identity-rekey.js:338-379 moves members with their source): same prefix rule, so the join still matches' },
  'task-manager.db/conversation_source_manifest.source_id': { class: 'slug-prefix', reason: 'the manifest rows are keyed by the same source id (dc-<slug>-identity-rekey.js:386-400 reads and re-inserts them by source_id): same prefix rule' },
  'task-manager.db/conversation_source_debt.source_id': { class: 'slug-prefix', reason: 'the quarantine/debt rows are keyed by the same source id and are read back by it (packages/ctm/lib/conversation-import-diagnostics.js:141, migrations/dc-<slug>-identity-rekey.js:419-435): same prefix rule' },
  'task-manager.db/conversation_projection_staging.source_id': { class: 'slug-prefix', reason: 'staged projection rows carry the same source id (packages/ctm/lib/memda-history-cutover-v2.js:370 writes the staged provider/source pair): same prefix rule' },
  'task-manager.db/conversation_session_cutover_v2.source_id': { class: 'slug-prefix', reason: 'the cutover checkpoint is looked up by source id, both the plain column and `WHERE source_id LIKE \'<slug>:%\'` (packages/ctm/lib/memda-history-cutover-repair.js:120,151): same prefix rule, or the repair pass sees nothing' },
  'task-manager.db/conversation_session_generation_v2.source_id': { class: 'slug-prefix', reason: 'the generation row holds the source id it was built from (packages/ctm/lib/conversation-store-v2.js:583-600 INSERT/UPDATE, read back by lib/conversation-summary-backfill.js:76, lib/memda-history-restamp.js:60): same prefix rule' },
  'task-manager.db/conversation_ingest_cursor_v2.source_id': { class: 'slug-prefix', reason: 'the v2 ingest cursor is keyed by source id and read back by it (packages/ctm/lib/projection-source-hwm.js:60 `WHERE source_id = ?`): same prefix rule, or the cursor is lost and the source is re-ingested from zero' },
  'task-manager.db/conversation_import_source_stats.source_id': { class: 'slug-prefix', reason: 'per-source import statistics, keyed by source id (packages/ctm/lib/transcript-store/parts/03-source-row.js:262, parts/04-ingest-jsonl.js:1187, read by lib/conversation-import-diagnostics.js:115): same prefix rule' },
  'task-manager.db/transcript_byte_backfill_ranges.source_id': { class: 'slug-prefix', reason: 'the byte-backfill ledger is keyed by source id (packages/ctm/lib/transcript-store/parts/03-source-row.js:300): same prefix rule' },
  'core.db/ctm_session_tombstones.source_ids': {
    class: 'json',
    paths: { '$[*]': 'slug-prefix' },
    rest: 'semantic',
    reason: 'a JSON ARRAY of the deleted session\'s conversation-source ids (packages/ctm/lib/delete-ctm-session-saga.js:116-230 builds them as `<slug>:<session>` and JSON.stringify\'s the array): each element gets the same leading-prefix rule, so the tombstone reconciler (lib/tombstone-orphan-reconciler.js:88) still recognises the ids',
  },
  // The runtime ids minted `<slug>:<id>` and read back by the brand literal (each reason names the reader).
  'core.db/ctm_runtime_approvals.approval_id': { class: 'slug-prefix', reason: 'the runtime-approval id `<slug>:<requestId>`: the MEMDA permission lane mints it (packages/ctm/lib/memda-permission-reply.js:260) and both readers decide by the brand literal (db/parts/09-parse-runtime.js:900-904 `LIKE \'<slug>:%\'`, lib/memda-runtime-approval-reconcile.js:23-24 `startsWith(\'<slug>:\')`): the leading slug is rewritten to this build\'s, so a carried pending approval is still found and still names its request' },
  'core.db/ctm_runtime_input_envelopes.input_id': { class: 'slug-prefix', reason: 'the runtime input-envelope id `<slug>:<clientMessageId>` (packages/ctm/lib/memda/turn/parts/02-handle-memda.js:59,82,348-349, queue-engine.js:197, lib/submission-ack.js:100) is looked up by the brand literal and classified by it (workers/read-pool-worker/parts/02-parse-json.js:477-482 probes `<slug>:` and `web:`, :537-541 classifies `namespace` by `startsWith(\'<slug>:\')`): the leading slug is rewritten to this build\'s, or a carried envelope is unfindable and reports namespace `other`' },
  // Defensive: no live brand reader; keeps agreeing with the conversation-source id it was copied from.
  'memda-brain.db/memories.source_id': { class: 'slug-prefix', reason: 'defensive: the memory\'s conversation-source id `<slug>:<session>` as written by the older ingest path; no live reader decides by the brand literal today (the two live `LIKE \'<slug>:%\'` readers are on the already-`slug-prefix` task-manager tables and lib/memda-history-projection.js:744,1055,1078 is guarded by a retired table), and the map is a no-op on every other value, so the column keeps agreeing with the conversation-source id it was copied from' },

  // -- kv-key: only a LEADING brand key-name token is rewritten (maps.js makeKvKeyMap; collision refuses) --
  'memda-brain.db/kv_store.key': { class: 'kv-key', reason: 'the kv key NAME the code reads back by a brand-spelled literal (packages/agent/agent.js:90-92,552 `memda_provider`/`memda_model`, packages/agent/http/setup-api.js:143 `memda_owner_name`, packages/agent/http/chat-api.js:1062,1077 `memda_session_head:<sid>`, packages/agent/brain/models.js:466, packages/agent/llm/routing-policy/parts/01-functions.js:145 `memda_model_<provider>`, packages/agent/lib/api-read-operations.js:400-401 + packages/agent/brain/migrations.js:2075 `memda_model_registry*`, packages/agent/dispatch/collapse-policy.js:22 `memda_conversation_collapse`): only the LEADING brand token is rewritten (it is a key-name token); every byte after it -- a carried session id, a scope key, a `:`-separated value -- is copied verbatim, a key that merely contains the brand is user data; a rewrite that would land on a key the table already holds -- the target home already holds this build\'s spelling beside the legacy one -- is decided by --kv-collision keep-current|keep-legacy (byte-equal values resolve on their own, two legacy spellings always refuse) and never overwrites a row' },

  // -- slug-label: the brand\'s synthetic project-entry label (`__<slug>__`) ----------------------
  //    A session created from a Memda transcript is stored with the reader\'s own project-entry
  //    label (`__memda__`, packages/ctm/lib/memda-transcript.js:12 MEMDA_PROJECT_ENTRY)
  //    rather than a Claude project directory. The export renames the reader\'s constant, so a
  //    migrated home holding the legacy label is filed under a project the new build never asks for.
  //    The class rewrites EXACTLY that label (maps.js makeSlugLabelMap) and copies every other value
  //    verbatim: a real project entry (`-Users-example-ws`), `codex` and `claude-desktop` are not
  //    brand-spelled. `sessions.project_entry` was class `path`; no path map ever touched it (a
  //    project entry is a single directory NAME -- packages/ctm/lib/session-file-resolver.js:253
  //    requires `^[A-Za-z0-9._-]+$` -- and `_encodeProjectEntry` replaces every `/`), so nothing is
  //    lost by moving it to this class.
  'core.db/sessions.project_entry': { class: 'slug-label', reason: 'the reader\'s synthetic project-entry label (`__memda__`, packages/ctm/lib/memda-transcript.js:12, written with the row at session-utils.js:91,166 and read back at lib/session-file-resolver.js:249, session-utils.js:505,551): exactly that value becomes this build\'s spelling, a real Claude project entry is copied verbatim' },
  'task-manager.db/settings.value': {
    class: 'json',
    paths: { '$.projectEntry': 'slug-label' },
    rest: 'semantic',
    reason: 'the discovery cursor (`conversation_discovery_cursor`, packages/ctm/api-prompts.js:3373-3383,3453) persists `{projectEntry, afterFile}` with the same label; only that one leaf is mapped, every other settings value is user state and is copied verbatim (a non-JSON value never parses and is returned byte-identical)',
  },
};

module.exports = { OVERRIDES };
