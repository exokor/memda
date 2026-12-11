#!/usr/bin/env node
'use strict';

/*
 * migrate-column-classes.js — the dev tool behind packages/installer/lib/migrate/column-classes.json.
 *
 * The migrator refuses any source column it cannot class, so the manifest must describe a FRESH
 * schema of THIS build. This
 * tool builds one: it runs the repository's own init code (packages/ctm/db.js initDb for
 * task-manager.db/core.db/telemetry.db, packages/ctm/lib/usage-ledger/store.js openUsageLedger for
 * usage.db, packages/agent/brain.js initDb for the brain DB) in a throwaway temp dir under a temp
 * HOME, in a CHILD process, so nothing it does can reach ~/.memda. It then reads every table and
 * column (sqlite_master + PRAGMA table_xinfo) and writes the reviewed manifest.
 *
 * This is a tools-only dev tool (tools/, not packages/installer/lib/migrate/): it is never published
 * on npm.
 *
 * A table current code creates ONLY on an old install is not in that fresh schema, so the manifest
 * cannot record it and the census refuses the install that holds it. The reviewed LEGACY declarations
 * (LEGACY_TABLES below) close that gap: the generator reads the column list out of the creator's own
 * DDL and classes it. See that block for the mechanism and the class sources.
 *
 * Usage:
 *   node tools/migrate-column-classes.js                 # regenerate the manifest
 *   node tools/migrate-column-classes.js --check         # exit 1 if the committed manifest is stale
 *   node tools/migrate-column-classes.js --check --manifest <path>   # check an alternate manifest
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { projectDirs } = require('./lib-repo-layout.js');

const ROOT = path.resolve(__dirname, '..');
// The workspace directories this repository renames, resolved through the layout table (the same
// table the lints and the planner read) rather than written as literals: tools/repo-root-join-lint.js
// rejects a literal agent-project segment on a repo-root join.
const DIRS = projectDirs(ROOT);
const CTM_DIR = path.join(ROOT, DIRS.ctm);
const AGENT_DIR = path.join(ROOT, DIRS.memda);
const INSTALLER_DIR = path.join(ROOT, DIRS.installer || DIRS['create-memda']);
const MANIFEST_PATH = path.join(INSTALLER_DIR, 'lib/migrate/column-classes.json');
const REASONS_PATH = path.join(INSTALLER_DIR, 'lib/migrate/column-classes.reasons.json');
// Literal path (not path.join(ROOT, ...)): tools/dynamic-require-lint.js rejects computed require
// targets, and this file resolves relative to itself wherever it is run from.
const { CURRENT } = require('../packages/installer/lib/brand.js');

// DB files, keyed by their CURRENT names (the export renames the brain file's key too).
const CTM_DB_FILES = ['core.db', 'task-manager.db', 'telemetry.db', 'usage.db', 'ctm.db'];
const BRAIN_DB_FILE = CURRENT.brainDbFile;
// The OpenCode CLI's single conversation store. CTM never writes it (it is upstream data, read by
// lib/opencode-conversation-store.js and workers/read-pool-model-collector.js) so the generator
// reproduces the layout from the DDL this repo already carries verbatim (see OPENCODE_DDL).
const OPENCODE_DB_FILE = 'opencode.db';
const OPENCODE_STORE = path.join(CTM_DIR, 'lib/opencode-conversation-store.js');

// Tables the migrator must never read or plan: rollback leftovers that `VACUUM INTO` carries over
// as they are. The manifest publishes them as the top-level `ignoreTables` globs (`*` is the only
// metacharacter) and the generator filters them out of the schema it records, so a live install that
// still holds them is not refused. The glob is reported, not the literal prefix, because engine.js /
// verify.js / census.js all match on the manifest key (engine.js `ignoredTables`).
// packages/ctm's domain-split migration leaves `_retired_split__*` on the base-file copies of
// tables that moved to core.db/telemetry.db until the deferred reclaim drops them
// (lib/domain-split-migration.js:109) — rollback remnants, never part of the intended schema.
//
// This is the only glob: a table whose creator lives in this tree is a real manifest entry, never an
// ignore. `terminal_draft_delivery_ledger` (core.db) used to sit here while this worktree's base
// predated its creator (packages/ctm/lib/migrations/terminal-draft-delivery-ledger-schema.js,
// in a later commit); the merge onto main brought that module in, so the table is now classed
// column-by-column like its sibling draft tables (see the spec list in buildFreshDbs).
const IGNORE_TABLE_GLOBS = ['_retired_split__*'];

// The RUNTIME kind. Tables created LAZILY by code in this tree, per provider or
// per model, so a fresh schema can only ever show the one the generator pinned (the vec0 store is
// created by packages/agent/embeddings.js#init under MEMDA_EMBEDDING_MODEL, the CTM effectiveness
// table by lib/storage/prompt-harvest.js#ensureEffectivenessTable). The manifest publishes the family
// as GLOBS over CURRENT table names (the same `*`-only dialect as ignoreTables): the census, engine
// and verify carry a match over untouched, exactly the way a `derived` table is carried — VACUUM INTO
// keeps the vtab definition and its shadow pages, and the migrator never row-scans or writes one —
// while a provider's own family (embedding_vec_gemini, embedding_cas_vec_ollama, ...) is covered
// without pinning any provider in a published file.
//
// `prompt_effectiveness` needs no glob: its creator is in the generator's ensure-only spec list, so
// the manifest already classes its columns from the creator's DDL (this is the "as it already handles
// other lazily created tables" half). The glob covers only the per-provider vec0 families.
//
// A third one sits beside them: `embedding_cas_mem_vec_*`, the DERIVED memory-only vec0 store
// (packages/agent/embeddings/vector-store.js#ensureMemoryVecTable — one virtual table per
// provider/model, same column type as the CAS table, rebuilt at runtime from embedding_refs + the CAS
// table). It is created by a backfill rather than at load, so a fresh schema never shows it and
// `--check` cannot see it either; without the glob a migrated install that had run that backfill would
// be REFUSED by the census for a table this tree created.
const RUNTIME_TABLE_GLOBS = ['embedding_vec_*', 'embedding_cas_vec_*', 'embedding_cas_mem_vec_*'];

// One reason per runtime glob, written to column-classes.reasons.json under `runtimeTables/<glob>`.
const RUNTIME_TABLE_REASONS = {
  'embedding_vec_*': 'runtime: the sqlite-vec embedding store, one virtual table per provider/model plus its shadow tables (packages/agent/embeddings.js#init, packages/agent/agent.js:1078; VARCHAR keyed by the pinned MEMDA_EMBEDDING_MODEL). Carried over by VACUUM INTO untouched, never row-scanned or written',
  'embedding_cas_vec_*': 'runtime: the content-addressed sqlite-vec embedding store, one virtual table per provider/model plus its shadow tables (packages/agent/embeddings.js). Carried over by VACUUM INTO untouched, never row-scanned or written',
  'embedding_cas_mem_vec_*': 'runtime: the DERIVED memory-only sqlite-vec store, one virtual table per provider/model plus its shadow tables (packages/agent/embeddings/vector-store.js#ensureMemoryVecTable, rebuilt from embedding_refs + the content-addressed table). Carried over by VACUUM INTO untouched, never row-scanned or written',
};

// The RESIDUE kind. Tables no code in this tree creates any more --
// historical state left on a real install by a build that is gone. A residue TABLE is carried
// untouched by VACUUM INTO and the census counts and reports its brand/home-path cells (so they can be
// reviewed); a residue COLUMN (a column of an otherwise-classified table) with brand cells
// refuses with its name. The engine never writes one and verify never compares one — which is what
// stops a fresh-schema manifest from either refusing the whole database or silently dropping state.
//
// Each entry's reason is written to column-classes.reasons.json under `residueTables/<db>/<table>`
// and `residueColumns/<db>/<table>.<column>`.
const RESIDUE_TABLES = {
  [BRAIN_DB_FILE]: {
    coding_checkpoints: 'residue: no creator in the current tree (grep packages/ctm/lib packages/ctm/server packages/agent shared bin plugins); checkpoint rows left by a retired coding path. Carried untouched by VACUUM INTO',
    slack_pull_progress: 'residue: no creator in the current tree; a retired Slack pull cursor. Carried untouched by VACUUM INTO',
    memories_fts: 'residue: the memories FTS5 index has no creator left, but current code still READS it (packages/agent/context/context-builder.js, packages/agent/lib/chat-read-operations.js), so its bytes must ride VACUUM INTO untouched. Never row-scanned or rebuilt (its content table is gone)',
    memories_fts_data: 'residue: memories_fts shadow table, carried untouched by VACUUM INTO',
    memories_fts_idx: 'residue: memories_fts shadow table, carried untouched by VACUUM INTO',
    memories_fts_content: 'residue: memories_fts shadow table, carried untouched by VACUUM INTO',
    memories_fts_docsize: 'residue: memories_fts shadow table, carried untouched by VACUUM INTO',
    memories_fts_config: 'residue: memories_fts shadow table, carried untouched by VACUUM INTO',
  },
};

const RESIDUE_COLUMNS = {
  [BRAIN_DB_FILE]: {
    'brain_metadata.updated_at': 'residue: a column an older build added to brain_metadata; the fresh schema is (key, value). Carried by VACUUM INTO; the census counts its brand/home-path cells and a brand cell refuses with this name (engine.js stampBrandMarker already tolerates the extra column)',
  },
};

// ----------------------------------------------------------------------------------------------
// Reviewed KV-ROW JSON declarations (rule b): a JSON VALUE inside a `kv_store` row, selected by the
// ROW'S OWN kv KEY — the narrowest form of the manifest's `json` class (a JSON column with `paths`
// leaf rules: engine.js `maps.makeJsonMap`, verify.js `mapJsonText`), which is per COLUMN and cannot
// say "only the row whose key is X". `kv_store.value` is one such column holding a different JSON
// shape per key, so the extra discriminator is the row itself:
//
//   `<db>/<table>.<column>`  ->  { keys: { `<kv key>`: { `<json path>`: `<leaf class>` } }, reason }
//
// The value column is the KEY's own `<column>`; the row's DISCRIMINATOR is the column the manifest
// classes `kv-key` (exactly one per table — the class already means "a kv key the code reads back by
// literal"), so both declarations are reviewed data and neither is re-typed in code. A value that is
// not JSON, a row whose key the declaration does not name, and a JSON value without the leaf are all
// carried BYTE FOR BYTE (the json class's own contract for a non-match).
//
// Why these two rows: `brain_sync.membership` / `brain_sync.join` hold the HUB brain's origin id
// (`<brand>-<host>-<6hex>`) under `homeInstanceId` — the value `assertMemoryHome`
// (packages/agent/brain/brain-sync-v2.js:940-955) and the join record compare a machine against. A
// migration that moves every OTHER spelling of the local id (brain_local_identity, the clocks,
// brain_vv, brain_member_vv, embedding_keys) must move this one too, or a member's stored marker names
// the hub's legacy spelling while the hub presents the current one.
//
// NOT declared here, on purpose: `brain_instance_clone_lineage.{prior,new}InstanceId` is PROVENANCE —
// the record of an id change that already happened, read for diagnosis only — so rewriting it would
// falsify the record (the same reason the migrator carries every `instance_lineage` row;
// identity-carry.js:44-45). `kv_store['brain_instance_identity']` is handled by identity-carry.js,
// which re-stamps the row and the file from the run's own map so the two can never disagree
// (identity-carry.js:186-201). `owner.value` for `key='instance_id'` has NO writer, in this tree or
// in its history (searched with `git log --all -S` for the writer call and read every `owner (key,
// value)` INSERT): the only row keys any code writes are name/first_name/last_name/timezone/email
// (packages/agent/agent.js:718-721, packages/agent/brain.js:2269), while `instance_id` appears only
// as the READ fallback beside the kv identity row (packages/agent/brain/brain-sync-store.js:47). Its
// class stays `semantic`; see the OVERRIDES entry below for the recorded verdict.
//
// Each entry's reason is written to column-classes.reasons.json under `kvValueJson/<db>/<table>.<column>`.
const KV_VALUE_JSON = {
  [`${BRAIN_DB_FILE}/kv_store.value`]: {
    keys: {
      'brain_sync.membership': { '$.homeInstanceId': 'identity' },
      'brain_sync.join': { '$.homeInstanceId': 'identity' },
    },
    reason: 'the durable "this node is a member" marker (packages/agent/brain/brain-sync-v2.js:956-980 `markMembership`, :1035-1054 `rehome`, packages/agent/brain/brain-join.js:742) and the join record (packages/agent/brain/brain-join.js:48-49,201-206) both store the HUB brain origin id under `homeInstanceId`; read back by packages/agent/brain/brain-sync-membership.js:15-22 and compared to a machine id by `assertMemoryHome` (packages/agent/brain/brain-sync-v2.js:940-955) and packages/agent/brain/brain-join.js:409,479,682. The value is a JSON object, so the identity map applies exactly as it does to the identity-classed columns beside it',
  },
};

// The leaf classes a JSON path rule may name: the value classes maps.js `leafMaps` provides a map for
// (the json class's own vocabulary — verify.js `mapJsonText` re-implements the same set from brand.js).
const JSON_LEAF_CLASSES = ['tag', 'identity', 'path', 'legacy-default', 'legacy-title', 'slug-prefix', 'slug-label', 'kv-key', 'mcp-tokens'];

// The CTM fresh-build argument list (the 3rd argument strategy in the CTM_CHILD comment above):
// the modules whose init code and ensure-only DDL the fresh CTM build runs, so the manifest classes
// every table an install that USED a feature holds. Module-level (not inline in buildFreshDbs) so
// a test can read the exact list: the source-tree guard asserts every file that declares DDL is in
// SCHEMA_SOURCE_FILES, here, or a reviewed exemption with a reason.
const CTM_FRESH_BUILD_ARGS = Object.freeze([
  path.join(CTM_DIR, 'db.js'),
  path.join(CTM_DIR, 'lib/usage-ledger/store.js'),
  path.join(CTM_DIR, 'lib/mobile-auth-store.js'),
  path.join(CTM_DIR, 'lib/mobile-push-store.js'),
  path.join(CTM_DIR, 'lib/remote-relay-store.js'),
  path.join(CTM_DIR, 'lib/feedback-store.js'),
  // Ensure-only migration (no ladder step): db.js getMachineSelf/setMachineSelf add
  // machine_self.outbound_only on first use (packages/ctm/db.js:8299,8321), so a live
  // install has the column and a fresh initDb does not.
  `${path.join(CTM_DIR, 'lib/migrations/v63-machine-self-outbound-only.js')}#ensureMachineSelfOutboundOnly@core`,
  // Ensure-only migration (no ladder step): the lead's edit paths are written by
  // lib/storage/session-edit-paths-store.js, which ensures them through this module on the first
  // recorded row (packages/ctm/lib/migrations/v62-session-edit-paths.js:36). Its export
  // takes an options object ({ getDb }), hence the :getDb argument style.
  `${path.join(CTM_DIR, 'lib/migrations/v62-session-edit-paths.js')}#ensureSessionEditPathsSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the Super Agent program store (programs, program_lanes,
  // program_reports, program_members, program_rulings, program_events, program_grants — the one-shot
  // grant record) is created by lib/storage/program-store.js's ensureOnce on first use
  // (packages/ctm/lib/migrations/v64-program-store.js:12), so an install that ran a program
  // has the seven tables and a fresh initDb does not. Domain 'core' (lib/db-domain-tables.js); the
  // export takes an options object ({ getDb }).
  `${path.join(CTM_DIR, 'lib/migrations/v64-program-store.js')}#ensureProgramStoreSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the pool-spanning program tables. program_member_claims
  // (the MEMBER machine's own claim row) and program_inbox (the applied-delivery idempotency
  // window) are created by lib/storage/program-store.js#ensureProgramStore on first use
  // (packages/ctm/lib/storage/program-store.js:21 → v66-program-peer.js#ensureProgramPeerSchema),
  // and the adopt/Settle sagas widen v64's program_lanes (join_state, member_revision),
  // programs (ended_json) and program_grants (label) by guarded ALTER on the SAME core handle —
  // hence this entry AFTER v64's, which owns those three CREATE TABLEs. All four tables are
  // classified 'core' (packages/ctm/lib/db-domain-tables.js:36-37); the export takes an
  // options object ({ getDb }).
  `${path.join(CTM_DIR, 'lib/migrations/v66-program-peer.js')}#ensureProgramPeerSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the two machine columns the remote ask adds to v64's
  // session_asks (from_machine_instance_id — the ORIGIN machine on a target row; to_machine_instance_id
  // — the target machine on the origin's shadow row). Reached by the same ensure
  // (packages/ctm/lib/storage/program-store.js:24 → v67-session-ask-machines.js#ensureSessionAskMachinesSchema),
  // which guarded-ALTERs session_asks and returns early when the table is absent, so this entry
  // must stay AFTER v64's. Domain 'core'; the export takes an options object ({ getDb }).
  `${path.join(CTM_DIR, 'lib/migrations/v67-session-ask-machines.js')}#ensureSessionAskMachinesSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the one machine column a remote WATCH adds to v64's
  // program_watches (machine_id — the machine the watched session runs on). Reached by the same ensure
  // (packages/ctm/lib/storage/program-store.js:234 → v68-program-watch-machine.js#ensureProgramWatchMachineSchema),
  // a guarded ALTER that returns early when the table is absent, so this entry must stay AFTER v64's.
  // Domain 'core'; the export takes an options object ({ getDb }).
  // Ensure-only migration (no ladder step): the sa-decides question ledger — program_questions plus
  // program_reports.decision_json — reached by the same ensure AFTER v64's
  // (packages/ctm/lib/storage/program-store.js#ensureProgramStore → v68-program-questions.js).
  // Domain 'core'; the export takes an options object ({ getDb }).
  `${path.join(CTM_DIR, 'lib/migrations/v68-program-questions.js')}#ensureProgramQuestionsSchema:getDb@core`,
  `${path.join(CTM_DIR, 'lib/migrations/v68-program-watch-machine.js')}#ensureProgramWatchMachineSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the six provenance columns of v64's program_rulings
  // (filed_by_session, filed_by_line, context, revoked_by_session, revoked_by_line, revoke_reason).
  // Reached by the same ensure
  // (packages/ctm/lib/storage/program-store.js:252 → v69-ruling-provenance.js#ensureRulingProvenanceSchema),
  // guarded ALTERs that return early when the table is absent, so this entry must stay AFTER v64's.
  // Domain 'core'; the export takes an options object ({ getDb }).
  `${path.join(CTM_DIR, 'lib/migrations/v69-ruling-provenance.js')}#ensureRulingProvenanceSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the program question ledger -- program_questions plus
  // program_reports.decision_json (a guarded ALTER on v64's table). Reached through
  // lib/storage/program-store.js#ensureProgramStore -> v68-program-questions.js#ensureProgramQuestionsSchema,
  // strictly AFTER v64's DDL, so this entry stays after v64's. Domain 'core'; the export takes an
  // options object ({ getDb }). Every column is an id, a fixed enum, prose or a timestamp: the
  // defaults class them.
  `${path.join(CTM_DIR, 'lib/migrations/v68-program-questions.js')}#ensureProgramQuestionsSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the durable question record (owner_questions
  // and its open index). Reached by the same ensure
  // (packages/ctm/lib/storage/program-store.js:241 → v70-owner-questions.js#ensureOwnerQuestionsSchema),
  // which creates its own table outright, so this entry must stay AFTER v64's. The table sits on the
  // CORE handle (the domain lib/storage/program-store.js#ensureProgramStore is given), which is what
  // the @core suffix documents; the matching lib/db-domain-tables.js entry is a separate edit.
  `${path.join(CTM_DIR, 'lib/migrations/v70-owner-questions.js')}#ensureOwnerQuestionsSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the one-off attempt ledger (oneoff_attempts and its state
  // index) is created on the first ledger write through lib/oneoff/ledger.js →
  // lib/migrations/v71-oneoff-attempts.js#ensureOneOffAttempts, on the CORE handle lib/api/fleet.js
  // gives the ledger (lib/db-domain-tables.js classifies it 'core'). The export takes { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v71-oneoff-attempts.js')}#ensureOneOffAttemptsSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the retained peer host observations (peer_host_samples,
  // peer_host_history) are created on the first recorded sample through
  // lib/storage/peer-host-history-store.js:29 → lib/migrations/peer-host-history.js#ensurePeerHostHistorySchema
  // (packages/ctm/lib/migrations/peer-host-history.js:20), so an install that ever sampled a
  // peer has them and a fresh initDb does not. Both tables are classified 'telemetry'
  // (packages/ctm/lib/db-domain-tables.js:6); the export takes an options object ({ getDb }).
  `${path.join(CTM_DIR, 'lib/migrations/peer-host-history.js')}#ensurePeerHostHistorySchema:getDb@telemetry`,
  // Ensure-only migration (no ladder step): prompt_effectiveness (telemetry) is created by
  // lib/storage/prompt-harvest.js#ensureEffectivenessTable on the first harvest
  // (packages/ctm/lib/storage/prompt-harvest.js:1567, reached from updatePromptEffectiveness),
  // which also adds prompt_executions.inferred_outcome. The function takes no argument and resolves
  // its own handle through db.js getDomainDb('telemetry'), so the domain suffix documents the table's
  // domain rather than an argument.
  `${path.join(CTM_DIR, 'lib/storage/prompt-harvest.js')}#ensureEffectivenessTable@telemetry`,
  // Ensure-only migration (no ladder step): session_rows_dedup_state (the one-row "the dedup ran"
  // gate on the base/firehose file, packages/ctm/lib/db-domain-tables.js:274) is created only
  // by lib/session-rows-dedup-migration.js#_ensureStateTable (line 39) through its exported
  // markDedupDone (line 111) — the migration entry itself (dedupSessionMessageRows) returns
  // { ok: false, reason: 'no-table' } on a database with no session_message_rows, so markDedupDone is
  // the only reachable ensure. It writes the marker row into the throwaway database, which is what an
  // install that ran packages/ctm/bin/dedup-session-message-rows.js holds.
  `${path.join(CTM_DIR, 'lib/session-rows-dedup-migration.js')}#markDedupDone@firehose`,
  // Ensure-only migration (no ladder step): the agent-document-write register (agent_doc_write_payloads,
  // agent_doc_write_scans) is created on the first recorded doc write through
  // lib/transcript-manifest-store.js#replaceDocWrites -> v69-agent-doc-writes.js#ensureAgentDocWritesSchema
  // (packages/ctm/lib/transcript-manifest-store.js:288), so an install that ever recorded one has
  // both tables and a fresh initDb does not. Both are 'firehose' (lib/db-domain-tables.js), the base
  // file; the export takes the handle itself.
  `${path.join(CTM_DIR, 'lib/migrations/v69-agent-doc-writes.js')}#ensureAgentDocWritesSchema@firehose`,
  // Ensure-only migration (no ladder step): the user session groups (session_groups,
  // session_group_members; session-groups) are created on the store's first use through
  // lib/storage/session-group-store.js -> v74-session-groups.js#ensureSessionGroups, on the CORE handle
  // the store is given (lib/db-domain-tables.js classifies both 'core'). The export takes { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v74-session-groups.js')}#ensureSessionGroupsSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the per-turn route ledger (turn_routes and its at_ms
  // index) is created on the first recorded turn through lib/storage/turn-routes-store.js ->
  // lib/migrations/v72-turn-routes.js#ensureTurnRoutesSchema, so an install that ever routed a turn has
  // the table and a fresh initDb does not. 'firehose' (lib/db-domain-tables.js), the base file; the
  // export takes an options object ({ getDb }).
  `${path.join(CTM_DIR, 'lib/migrations/v72-turn-routes.js')}#ensureTurnRoutesSchema:getDb@firehose`,
  // Ensure-only migration (no ladder step): the model-pin backfill's no-echo scan offset
  // (lead_model_pin_scans; resume-prep-latency) is created on the first recorded scan through
  // lib/storage/session-lead-model-store.js -> v75-lead-model-pin-scans.js#ensureLeadModelPinScansSchema,
  // on the CORE handle (lib/db-domain-tables.js classifies it 'core'). The export takes { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v75-lead-model-pin-scans.js')}#ensureLeadModelPinScansSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the memory injection ledger (memory_injections), created
  // on the first recorded injection through v76-memory-injections.js#ensureMemoryInjectionsSchema;
  // 'firehose' (lib/db-domain-tables.js), the base file. The export takes { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v76-memory-injections.js')}#ensureMemoryInjectionsSchema:getDb@firehose`,
  // Ensure-only migration (no ladder step): the two PLAN-telemetry columns (plan_outcome, planner_ms;
  // memory-retrieval planner) are guarded-ALTERed onto v76's memory_injections by the SAME
  // first-write ensure lib/storage/memory-injections-store.js#ensureOnce runs (v85 right after v76), so
  // this entry must stay AFTER v76's. 'firehose' (lib/db-domain-tables.js), the base file; the export
  // takes { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v85-memory-injection-plan.js')}#ensureMemoryInjectionPlanSchema:getDb@firehose`,
  // Ensure-only migration (no ladder step): the retrieval-provenance column (provenance_json;
  // lane mem-retrieval) is guarded-ALTERed onto v76's memory_injections by the SAME first-write
  // ensure lib/storage/memory-injections-store.js#ensureOnce runs (v87 right after v85), so this entry
  // must stay AFTER v85's. 'firehose' (lib/db-domain-tables.js), the base file; the export takes
  // { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v87-memory-injection-provenance.js')}#ensureMemoryInjectionProvenanceSchema:getDb@firehose`,
  // Ensure-only migration (no ladder step): the verifier-label column (verifier_labels_json;
  // memory-stale-fact-miss) is guarded-ALTERed onto v76's memory_injections by the SAME first-write
  // ensure lib/storage/memory-injections-store.js#ensureOnce runs (v99 right after v87), so this entry
  // must stay AFTER v87's. 'firehose' (lib/db-domain-tables.js), the base file; the export takes
  // { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v99-memory-injection-verifier-labels.js')}#ensureMemoryInjectionVerifierLabelsSchema:getDb@firehose`,
  // Ensure-only migration (no ladder step): the program lane outcome ledger (program_lane_outcomes;
  // lane model fit), created on the first recorded lane outcome through
  // lib/program/lane-outcome.js -> v78-program-lane-outcomes.js#ensureProgramLaneOutcomesSchema, on the
  // CORE handle (lib/db-domain-tables.js classifies it 'core'). The export takes { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v78-program-lane-outcomes.js')}#ensureProgramLaneOutcomesSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the pool-config register table (pool_config_registers;
  // pool-shared-configuration), created on the FIRST tick through lib/pool-config.js ->
  // v79-pool-config-registers.js#ensurePoolConfigRegistersSchema, on the CORE handle
  // (lib/db-domain-tables.js classifies it 'core'). The export takes { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v79-pool-config-registers.js')}#ensurePoolConfigRegistersSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the lane BRIEF column (program_lanes.brief_json) is
  // guarded-ALTERed onto v64-program-store's program_lanes by the SAME first-write ensure
  // lib/storage/program-store.js:327 -> v73-program-lane-brief.js#ensureProgramLaneBrief runs, on the CORE
  // handle (lib/db-domain-tables.js classifies program_lanes 'core'). The export takes { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v73-program-lane-brief.js')}#ensureProgramLaneBriefSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the two hub-probe attempt columns
  // (machines.last_attempt_at / last_probe_code; machine-probe) are guarded-ALTERed onto machines by
  // the ensure db/parts/08-migrate-to-2.js:198 and db/parts/14-record-sync.js:673 call
  // (v74-machine-probe-attempts.js#ensureMachineProbeAttempts), on the CORE handle (machines is classified
  // 'core' via its base file db/parts/06-current-hosted.js). The export takes { getDb }.
  `${path.join(CTM_DIR, 'lib/migrations/v74-machine-probe-attempts.js')}#ensureMachineProbeAttemptsSchema:getDb@core`,
  // transcript_fts_backfill_state: created by lib/transcript-store.js's FTS backfill
  // (packages/ctm/lib/transcript-store.js:713), after ensureTranscriptTables and only when
  // the FTS table exists. firehose is the base file (lib/db-domains.js:184).
  `${path.join(CTM_DIR, 'lib/transcript-store.js')}#backfillTranscriptEventsFtsBatch@firehose`,
  // terminal_draft_delivery_ledger (core.db): schema-only boot ensure, created on every boot
  // through db.js's migration-runner ensures catalog (packages/ctm/db.js:7677) and from
  // runMigrations (db.js:6153). Its export takes db.js's own ensureTableSchema(tableName, ddlSql)
  // seam rather than a handle, hence the :ensureTableSchema argument style; the table is
  // classified 'core' (packages/ctm/lib/db-domain-tables.js:46).
  `${path.join(CTM_DIR, 'lib/migrations/terminal-draft-delivery-ledger-schema.js')}#ensureTerminalDraftDeliveryLedgerSchema:ensureTableSchema@core`,
  // Ensure-only migration (no ladder step): the two-arm lane TRIAL schema (lane_trials +
  // lane_trials_one_live, lane_trial_enrollments, checkpoint_reviews + checkpoint_reviews_ticket;
  // turn-model-routing) is created by the boot ensures catalog
  // (packages/ctm/db/parts/05-migrate-to.js#_bootEnsuresCatalog, 'lane-trials-schema') on the
  // same CORE handle the program tables live on (lib/db-domain-tables.js classifies all three 'core'),
  // and reached from packages/ctm/lib/storage/lane-trial-store.js on first write. The export
  // takes an options object ({ getDb }).
  `${path.join(CTM_DIR, 'lib/migrations/v85-lane-trials.js')}#ensureLaneTrialsSchema:getDb@core`,
  // Ensure-only migration (no ladder step): the enforced final-review schema (lane_final_reviews +
  // lane_final_reviews_ticket + the partial UNIQUE lane_final_reviews_open, lane_review_findings;
  // final-review-policy) is created by the boot ensures catalog
  // (packages/ctm/db/parts/05-migrate-to.js#_bootEnsuresCatalog, 'lane-final-reviews-schema') on
  // the same CORE handle the program tables live on (lib/db-domain-tables.js classifies both 'core').
  // The export takes an options object ({ getDb }).
  `${path.join(CTM_DIR, 'lib/migrations/v86-lane-final-reviews.js')}#ensureLaneFinalReviewsSchema:getDb@core`,
]);

// The MODULE paths of the list above (a spec is `<module>[#<fn>][:<argStyle>][@<domain>]`), so the
// source-tree guard can ask "did the fresh build run this file?" without re-parsing the spec syntax.
const CTM_FRESH_BUILD_MODULES = Object.freeze([...new Set(
  CTM_FRESH_BUILD_ARGS.map((spec) => spec.split('@')[0].split('#')[0]),
)]);

function globRe(glob) {
  const esc = String(glob).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*');
  return new RegExp(`^${esc}$`);
}

const IGNORE_RES = IGNORE_TABLE_GLOBS.map(globRe);
const isIgnoredTable = (name) => IGNORE_RES.some((re) => re.test(name));

// One reason per glob, written to column-classes.reasons.json under `ignoreTables/<glob>` (the file
// is documentation: nothing reads it but a human and this generator).
const IGNORE_TABLE_REASONS = {
  '_retired_split__*': 'domain-split rollback remnants: base-file copies of tables that moved to core.db/telemetry.db until the deferred reclaim drops them (packages/ctm/lib/domain-split-migration.js:109); never read, planned or compared — VACUUM INTO carries them over as they are',
};

// ----------------------------------------------------------------------------------------------
// Reviewed TRANSIENT declarations: tables a SCHEMA_SOURCE_FILES file declares with DDL, but that
// this build's own fresh schema never creates, because the only statement that makes one is a
// migration-rebuild scratch table the SAME transaction drops (or renames away) again — so it can
// never be at rest on an install the migrator reads. A manifest classifies a FRESH schema, so these
// have no columns to review; the list exists so a test can tell "the source tree declares a table no
// fresh build has" apart from "a module the generator's ensure-only spec list never learned".
//
// A table that CAN be at rest on a real install does not belong here: wire its ensure function into
// the spec list in buildFreshDbs (so the manifest classes its columns and the census stops refusing
// it), or — when no code path in this build can reach its creator — add its name to
// IGNORE_TABLE_GLOBS with a reason at IGNORE_TABLE_REASONS (the migrator then carries it over
// untouched instead of refusing it).
//
// Each entry's reason is written to column-classes.reasons.json under `transientTables/<name>` (the
// file is documentation: nothing reads it but a human and this generator).
const TRANSIENT_SCHEMA_TABLES = {
  // packages/ctm/db/parts/06-current-hosted.js:384-411 (_ensureSyncedEntitiesOriginKey):
  // DROP IF EXISTS synced_entities_v2; CREATE synced_entities_v2; copy synced_entities into it; DROP
  // synced_entities; ALTER TABLE synced_entities_v2 RENAME TO synced_entities — all inside the one
  // db.transaction(rebuild)() that rebuilds the table's primary key (the same file's
  // `if (d.inTransaction) rebuild(); else d.transaction(rebuild)()`), so a failure rolls the scratch
  // name back with it and only synced_entities (already a manifest table) survives.
  synced_entities_v2: 'one-statement-count rebuild scratch: created, filled and renamed to synced_entities inside the same transaction (packages/ctm/db/parts/06-current-hosted.js:384-411); never at rest',
  // packages/shared/usage-store.js:104-137 (migrateUsageTurnAttributions): DROP TABLE IF EXISTS
  // usage_turn_attributions_target_migration; CREATE ...; INSERT ... SELECT; DROP TABLE
  // usage_turn_attributions; ALTER TABLE ... RENAME TO usage_turn_attributions — the whole body runs
  // through `db.inTransaction ? migrate() : db.transaction(migrate)()`, and it returns early unless
  // usage_turn_attributions already exists, so a fresh build never reaches it and a rollback leaves
  // nothing behind.
  usage_turn_attributions_target_migration: 'usage-ledger column rebuild scratch: created and renamed to usage_turn_attributions inside the same transaction, and only when the old shape exists (packages/shared/usage-store.js:104-137); never at rest',
  // scripts/conversation-storage-v2-migration.js:164-215 (ensureCtmRetainedHistoryGuard): the guard
  // row + its two session_message_rows triggers exist only for a database that still holds the legacy
  // session_message_rows table — the function returns `{installed:false}` when the table is absent,
  // which every fresh build and every install past v23 is. session_message_rows itself is retired and
  // dropped by the v23 ladder step (packages/ctm/lib/migrations/v23-retire-session-message-rows.js:12,
  // tables listed in shared/conversation-storage-v2-contract.js:14-24), so no boot after this build's
  // ladder can create or keep it: this build's own fresh schema never has the table, and a source
  // install has it only in the window between running that offline script and its next boot.
  // (Were it ever found at rest, the migrator would need its name in IGNORE_TABLE_GLOBS instead.)
  conversation_retained_history_guard_v2: 'legacy-only history guard: installed by the offline conversation-storage script only while the retired session_message_rows table still exists (scripts/conversation-storage-v2-migration.js:164-215), and dropped by the v23 retire step; never part of this build\'s fresh schema',
};

// ----------------------------------------------------------------------------------------------
// Reviewed LEGACY declarations (the LEGACY kind): a table CURRENT code creates ONLY on an old
// install. The
// creator is in this tree, but its statement is guarded so that a fresh build never reaches it —
// e.g. `sessions` is created by packages/ctm/db/parts/12-run-migrations.js only while the
// install has neither `sessions` nor its successor `ctm_sessions`. The generator's fresh-schema build
// therefore never has such a table and `--check` cannot see it, while the migrator's census refuses a
// real install that holds one (every cell unclassified), which is exactly one table short of a
// refused migration.
//
// The declaration names the creator's own DDL and the generator READS the column list out of it (no
// re-typed list to drift): it locates the creator's `ensureTableSchema('<table>', \`...\`)` marker,
// takes the template literal that follows and executes it in a throwaway in-memory database, then
// reads the columns back with PRAGMA table_xinfo — the same read the fresh-schema builder makes of a
// real database.
//
// `mirrorColumns: true` is the second column source, for a creator that COMPOSES its DDL at run time
// out of another table's live shape (`PRAGMA table_info(<table>)`), so there is no literal to read:
// the column LIST is the mirror table's manifest entry, and the declaration's `columns` map names the
// columns the mirror does not have. One entry uses it — `core.db/perm_rules_retired`, the approval-rule
// burn-down's archive, whose DDL the creator builds from `perm_rules` itself. Such a declaration needs
// `mirror` and must not carry `source`/`marker`.
//
// Column classes come from three reviewed sources, in this order:
//   1. an entry in the manifest's usual OVERRIDES (`<db>/<table>.<column>`), for a value class the
//      defaults cannot infer;
//   2. the declaration's own `columns` map — the columns the MIRROR table does not have, so no
//      same-named column can carry their class;
//   3. `mirror`: the table this legacy one was superseded by (`ctm_sessions`), read from the manifest
//      being built, so a column the two share is classed exactly as its successor is and a later
//      reclassification of the successor flows through instead of being forgotten here.
// Anything left over falls back to classifyColumn's defaults.
//
// A declared column the creator's DDL does not have, a declared class outside COLUMN_CLASSES, or a
// marker that no longer matches the source is a hard error: a stale declaration must be loud, never a
// silently smaller manifest.
//
// Each entry's reason is written to column-classes.reasons.json under `legacyTables/<db>/<table>`.
// ----------------------------------------------------------------------------------------------
// Reviewed LEGACY COLUMNS: columns an OLD install still carries on a table this build creates without
// them. SQLite keeps a renamed or retired column on an install whose rebuild never ran, so a real home
// holds them while the fresh schema does not -- a real-home rehearsal refused on six.
// Each is declared with its class and the code that explains it; a declared column that the fresh
// schema DOES have is a hard error (the declaration is stale), as is an unknown class.
// Reasons are written to column-classes.reasons.json under `legacyColumns/<db>/<table>`.
const LEGACY_COLUMNS = {
  'core.db/startup_tasks': {
    columns: {
      claude_session_id: 'semantic',
      claude_project_dir: 'path',
      agent_session_id: 'semantic',
      agent_project_dir: 'path',
      tmux_session: 'semantic',
    },
    reason: 'pre-v1-schema-split startup_tasks layout: claude_session_id/claude_project_dir were renamed agent_* (packages/ctm/lib/migrations/v1-schema-split.js:191-200, db/parts/08-migrate-to-2.js:281) and later dropped from the fresh schema, tmux_session is gone from this build entirely; current code still reads the old ids when present (packages/ctm/db/parts/20-update-startup.js:37), so they are carried, the project dirs as paths',
  },
  'core.db/ctm_runtime_input_envelopes': {
    columns: { result_reason: 'semantic' },
    reason: 'a payload column the runtime-kernel v2 rebuild drops (packages/ctm/db/parts/04-runtime-kernel.js:486 prohibited list); an install whose rebuild has not run still holds it, so it is carried as user history and the new build drops it on its own rebuild',
  },
};

const COLUMN_CLASSES = new Set(['plain', 'semantic', 'secret', 'tag', 'identity', 'path', 'json', 'legacy-default', 'legacy-title', 'slug-prefix', 'slug-label', 'kv-key', 'mcp-tokens']);

const LEGACY_TABLES = {
  'core.db/sessions': {
    // KEEP: this declaration carries an old, un-rebuilt install's table; removing it would turn that
    // carry into an 'unclassified table' refusal. It is not stale -- do not clean it up.
    // The creator: an inline ensureTableSchema whose guard only fires on an install that predates
    // ctm_sessions (packages/ctm/db/parts/12-run-migrations.js:896-897). `source` is relative
    // to the CTM checkout, `marker` the call whose template literal is the DDL.
    creator: "packages/ctm/db/parts/12-run-migrations.js:897 — writeLock.ensureTableSchema('sessions', `CREATE TABLE IF NOT EXISTS sessions (...)`), reached only while the install has neither `sessions` nor `ctm_sessions`",
    readers: [
      'packages/ctm/lib/session-file-resolver.js:265',
      'packages/ctm/lib/ghost-reaper-query.js:59',
      'packages/ctm/lib/session-identity-guard.js:172',
    ],
    source: 'db/parts/12-run-migrations.js',
    marker: "ensureTableSchema('sessions'",
    mirror: 'ctm_sessions',
    // The columns ctm_sessions does NOT have (mirror handles the rest), reviewed one by one: the
    // agent-side identifiers (semantic), the transcript `jsonl_path` (path — resolved on disk, so it
    // must ride the brand-home map and --path-alias), the synthetic project-entry LABEL
    // `project_entry` (slug-label — its own OVERRIDES entry below, `__memda__`; it was `path` until
    // that change, and the OVERRIDES entry wins here, so this map must carry the class the manifest
    // actually publishes or the two reviewed sources disagree), and the counters/sizes (plain).
    columns: Object.freeze({
      agent_session_id: 'semantic',
      project_entry: 'slug-label',
      first_message: 'semantic',
      jsonl_path: 'path',
      file_size: 'plain',
      modified_at: 'semantic',
      hostname: 'semantic',
      model: 'semantic',
      git_branch: 'semantic',
      user_msg_count: 'plain',
    }),
    reason: "legacy: created by packages/ctm/db/parts/12-run-migrations.js:897 only on an install that predates ctm_sessions, so a fresh build never has it and the migrator's census refused the real install. Current code still reads and deletes its rows (packages/ctm/lib/session-file-resolver.js:265, packages/ctm/lib/ghost-reaper-query.js:59, packages/ctm/lib/session-identity-guard.js:172), so its path cells are mapped and its brand cells counted like any other table's; the 9 columns shared with ctm_sessions take that table's class, the 10 it does not have carry the reviewed classes above",
  },
  // The approval-rule burn-down's ARCHIVE table. Its creator composes the DDL at RUN TIME out of
  // `PRAGMA table_info(perm_rules)`, so there is no `ensureTableSchema('<t>', \`...\`)` template
  // literal to read — `mirrorColumns` says "take the column LIST from `mirror`'s manifest entry",
  // which is exactly what the creator itself copies (approval-rule-burn-down.js:91,95,99-100), and
  // `columns` names the two audit columns the mirror does not have. It is declared here (rather than
  // wired into the fresh-build spec list) because NO boot path reaches it: the retirement is an
  // explicit, operator-run CLI (`packages/ctm/bin/approval-rule-burn-down.js --apply`), so a
  // fresh build never has the table and `--check` alone cannot vouch for it. `rule` holds the same
  // MCP permission-rule text `perm_rules.rule` holds, so the mirror (perm_rules, class `mcp-tokens`
  // on that column) is what keeps a migrated always-allow rule pointing at the current MCP server
  // name; without this declaration the census refused the WHOLE core.db on any home where the
  // burn-down had been applied (packages/installer/lib/migrate/engine.js:378-382, :779-783).
  'core.db/perm_rules_retired': {
    creator: "packages/ctm/lib/migrations/approval-rule-burn-down.js:97 — handle.exec(`CREATE TABLE IF NOT EXISTS perm_rules_retired (${defs}, retired_at TEXT NOT NULL, retire_reason TEXT NOT NULL)`), where `defs`/`names` are built from PRAGMA table_info(perm_rules) at :91-96; reached only from the operator-run packages/ctm/bin/approval-rule-burn-down.js --apply (:13-15,:36), inside applyBurnDown's one transaction",
    readers: [
      // The documented restore path (the module header) is the only reader: one INSERT ... SELECT.
      'packages/ctm/lib/migrations/approval-rule-burn-down.js:24-27',
    ],
    // The creator copies every perm_rules column verbatim and adds the two audit columns; the column
    // list (and every inherited class) therefore comes from the mirror table's manifest entry.
    mirrorColumns: true,
    mirror: 'perm_rules',
    // The audit columns the mirror table does not have: a `datetime('now')` stamp and a free-text
    // reason (classifyColumn's TEXT default is `semantic`, the same class perm_rules.created_at and
    // approval_rules.description carry beside them).
    columns: Object.freeze({ retired_at: 'semantic', retire_reason: 'semantic' }),
    reason: "operator-run archive of retired perm_rules rows: created ensure-only inside applyBurnDown's single transaction by packages/ctm/lib/migrations/approval-rule-burn-down.js:97, run only through the operator-run packages/ctm/bin/approval-rule-burn-down.js --apply — never at boot and no ladder step, so a fresh build never has it. It PERSISTS as the restore source, so a real home that ran the burn-down holds it and the migrator refused the whole core.db before this declaration. Every perm_rules column is copied verbatim (the creator reads PRAGMA table_info(perm_rules)), so its columns take perm_rules' classes through the mirror — `rule` keeps `mcp-tokens`, or a migrated always-allow rule would name an MCP server this build does not serve; retired_at/retire_reason are the reviewed audit classes above",
  },
};

// ----------------------------------------------------------------------------------------------
// Reviewed TABLE-level declarations: the manifest's `$regenerable` entry (one per table, beside the
// column classes). A `$regenerable` table holds DERIVED data this build re-derives from data the
// migrator does NOT rewrite, so a rewritten value the destination column's own CHECK refuses is not a
// dead end: the migrator drops the whole SOURCE GROUP (`groupBy`, the column that identifies one
// source) and the new install re-derives it on first run. Dropping one row is not enough -- the
// source's other rows would keep reporting the source as digested, and the turn would never come
// back (packages/ctm/lib/transcript-digest-runner.js:83-84 compares `digestSizes`, which has
// no entry for a source_path with no rows, against the file size).
//
// The migrator never re-encodes, truncates or copies the producer's trimming policy: the installer
// ships standalone (packages/installer/package.json publishes bin/, lib/ and README.md only) and must
// not fork another project's rule, so this declaration is the whole contract -- engine.js drops the
// group (writeValues), verify.js subtracts it instead of reporting a mismatch. `groupBy` must be a real
// column of the table: engine.js refuses a manifest that names one which is not.
//
// Each entry's reason is written to column-classes.reasons.json under `<db>/<table>` (the column
// reasons are `<db>/<table>.<column>`, so the key spaces do not collide).
const REGENERABLE = {
  'task-manager.db/session_action_digest': {
    groupBy: 'source_path',
    regeneratedBy: 'packages/ctm/lib/transcript-digest-runner.js:84',
    reason: "derived per-turn digest; a source with no rows is re-digested by CTM's capped producer",
  },
};

// Reviewed overrides (rule b): the table lives in tools/migrate-column-classes-overrides.js (pure data).
const { OVERRIDES } = require('./migrate-column-classes-overrides.js');

// ----------------------------------------------------------------------------------------------
// Fresh-database build
// ----------------------------------------------------------------------------------------------

// The tables this repo READS out of the OpenCode store (no build code creates opencode.db; the
// OpenCode CLI owns it). v1 session/message/part are the tables lib/opencode-conversation-store.js
// queries, taken from packages/ctm/tests-integration/opencode-conversation-store.test.js:22.
// v2 project/session_v2/session_message come from packages/ctm/tests-integration/
// opencode-session-model.test.js:81 ("copied verbatim from a real 2.2.4 opencode.db"), the tables
// workers/read-pool-model-collector.js:459 queries. Identifiers are double-quoted instead of the
// original backticks; the column set is unchanged.
const OPENCODE_DDL = [
  'CREATE TABLE "session" ("id" TEXT PRIMARY KEY, "directory" TEXT, "slug" TEXT, "title" TEXT, "model" TEXT, "agent" TEXT, "time_created" INTEGER, "time_updated" INTEGER)',
  'CREATE TABLE "message" ("id" TEXT PRIMARY KEY, "session_id" TEXT, "time_created" INTEGER, "data" TEXT)',
  'CREATE TABLE "part" ("id" TEXT PRIMARY KEY, "message_id" TEXT, "session_id" TEXT, "time_created" INTEGER, "data" TEXT)',
  'CREATE TABLE "project" ("id" TEXT PRIMARY KEY)',
  `CREATE TABLE "session_v2" (
  "id" TEXT PRIMARY KEY, "project_id" TEXT NOT NULL, "workspace_id" TEXT, "parent_id" TEXT, "fork_session_id" TEXT, "fork_boundary" TEXT,
  "slug" TEXT NOT NULL, "directory" TEXT NOT NULL, "path" TEXT, "title" TEXT, "version" TEXT NOT NULL, "share_url" TEXT,
  "summary_additions" INTEGER, "summary_deletions" INTEGER, "summary_files" INTEGER, "summary_diffs" TEXT, "metadata" TEXT,
  "cost" REAL DEFAULT 0 NOT NULL, "tokens_input" INTEGER DEFAULT 0 NOT NULL, "tokens_output" INTEGER DEFAULT 0 NOT NULL,
  "tokens_reasoning" INTEGER DEFAULT 0 NOT NULL, "tokens_cache_read" INTEGER DEFAULT 0 NOT NULL, "tokens_cache_write" INTEGER DEFAULT 0 NOT NULL,
  "revert" TEXT, "permission" TEXT, "agent" TEXT, "model" TEXT, "time_created" INTEGER NOT NULL, "time_updated" INTEGER NOT NULL,
  "time_busy" INTEGER, "time_idle" INTEGER, "time_viewed" INTEGER, "idle_outcome" TEXT, "time_compacting" INTEGER, "time_archived" INTEGER,
  "time_suspended" INTEGER, "resume_attempts" INTEGER DEFAULT 0 NOT NULL,
  FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE
)`,
  `CREATE TABLE "session_message" (
  "id" TEXT PRIMARY KEY, "session_id" TEXT NOT NULL, "type" TEXT NOT NULL, "seq" INTEGER NOT NULL,
  "time_created" INTEGER NOT NULL, "time_updated" INTEGER NOT NULL, "data" TEXT NOT NULL,
  FOREIGN KEY ("session_id") REFERENCES "session_v2"("id") ON DELETE CASCADE
)`,
].join(';\n');

const CTM_CHILD = `
'use strict';
const path = require('node:path');
const db = require(process.argv[2]);
const dataDir = process.env.CTM_DATA_DIR;
const dbFile = path.join(dataDir, 'task-manager.db');
const handle = db.initDb(dbFile);
// TWO boots, one file. The first boot replays the whole pre-v18 ladder from schema 0, and v1's
// "drop deprecated tables" step (packages/ctm/lib/migrations/v1-schema-split.js:236-245)
// DROPS session_index and session_titles — tables _runMigrationsInner had just created for this same
// boot (packages/ctm/db.js:6250, 7355). A live install is never in that state: v1 ran once,
// long ago, and every later boot re-creates both tables in core.db (lib/db-domain-tables.js
// classifies them 'core'). The second boot IS that later boot — the ladder is already at its head, so
// only the idempotent creates run — which is why the fresh schema a live install has includes them.
db.initDb(dbFile);
// Boot-time lazily-created stores (the same calls server.js makes at startup, server.js:6515-6524)
// and ensure-only migrations a fresh install runs on first use, so the fresh schema matches a real
// install: without these, ctm_remote_instances, machine_self.outbound_only and friends are missing
// from the manifest and the census would refuse the real source's tables.
// Each spec is:
//   "<module>[@<domain>]"                    auto-discovers its ensure*Schema export
//   "<module>#<fn>[@<domain>]"               an explicit function (an ensure-only migration, e.g.
//                                            v63-machine-self-outbound-only#ensureMachineSelfOutboundOnly@core)
//   "<module>#<fn>:getDb[@<domain>]"         a function that takes an options object rather than a
//                                            handle, e.g. v62-session-edit-paths#ensureSessionEditPathsSchema:getDb@core
//   "<module>#<fn>:ensureTableSchema[@<d>]"  a function that takes db.js's ensureTableSchema(tableName,
//                                            ddlSql) seam rather than a handle, e.g. the terminal-draft
//                                            ledger schema
// The domain suffix picks the handle the init code itself uses (db.js getDomainDb: machine_self and
// session_edit_paths live in core.db; transcript_fts_backfill_state is a firehose table, and firehose
// IS the base file); omitting it passes the initDb handle the stores were written against.
for (const spec of process.argv.slice(4)) {
  const [modSpec, domain] = spec.split('@');
  const [fnSpec, argStyle] = modSpec.split(':');
  const [modPath, fnName] = fnSpec.split('#');
  const store = require(modPath);
  const name = fnName || Object.keys(store).find((k) => /^ensure[A-Za-z]*Schema$/.test(k));
  if (!name || typeof store[name] !== 'function') continue;
  const target = domain ? db.getDomainDb(domain) : handle;
  if (argStyle === 'getDb') store[name]({ getDb: () => target });
  // db.js's ensureTableSchema(tableName, ddlSql) routes the DDL to the table's own domain handle
  // (db.js:890, via dbFor/domainForTable). This shim is that seam minus the retired-table guard:
  // the spec already names the domain handle, so it just execs there.
  else if (argStyle === 'ensureTableSchema') store[name]((_tableName, ddlSql) => target.exec(ddlSql));
  else store[name](target);
}
// ctm_session_tombstones (core.db) is created inside the delete transaction — the ONLY writer path is
// lib/delete-ctm-session-saga.js:124 (_ensureTombstoneTable, module-private) called from
// deleteCoreDomainRows once the ctm_sessions row is gone (lib/delete-ctm-session-saga.js:276). A
// session delete is the honest way to reach it: insert a sentinel session, delete it through db.js's
// exported deleteCtmSession (db.js:20137), which routes to the saga when the domain split is on.
const TOMBSTONE_SENTINEL = 'migrate-column-classes-sentinel';
{
  const core = db.getDomainDb('core');
  core.prepare('INSERT OR IGNORE INTO ctm_sessions (id) VALUES (?)').run(TOMBSTONE_SENTINEL);
  db.deleteCtmSession(TOMBSTONE_SENTINEL);
  const made = core.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ctm_session_tombstones'").get();
  if (!made) throw new Error('ctm_session_tombstones was not created by the sentinel session delete');
}
db.closeDb();
const { openUsageLedger } = require(process.argv[3]);
openUsageLedger(path.join(dataDir, 'usage.db')).close();
process.stdout.write('ok\\n');
`;

const MEMDA_CHILD = `
'use strict';
const path = require('node:path');
const brain = require(process.argv[2]);
brain.initDb(path.join(process.env.MEMDA_DATA_DIR, 'memda-brain.db'));
// The vector store (embedding_map + the per-model vec0 virtual table and its shadow tables) is
// created by packages/agent/embeddings.js#init (packages/agent/agent.js:1078 is the boot caller), not
// by brain.initDb, so a brain-only build has neither. MEMDA_EMBEDDING_MODEL pins the model — and
// therefore the table name 'embedding_vec_ollama' and its int8[768] vector column — deterministically;
// without the pin the provider probe picks whatever the host has. init() is async.
(async () => {
  const embeddings = require(process.argv[3]);
  const ok = await embeddings.init();
  if (!ok) throw new Error('memda embeddings.init() declined to create the vector store');
  brain.closeDb(true);
  process.stdout.write('ok\\n');
})().catch((err) => {
  process.stderr.write(\`memda init failed: \${err && err.stack ? err.stack : err}\\\\n\`);
  process.exitCode = 1;
});
`;

// The OpenCode store has no init code of its own here (CTM only reads it), so the store's own path
// resolver names the file and the DDL this repo already carries creates the schema.
const OPENCODE_CHILD = `
'use strict';
const { DatabaseSync } = require('node:sqlite');
const store = require(process.argv[2]);
const dbFile = store.OPENCODE_DB_PATH(process.env.OPENCODE_DATA_DIR);
const db = new DatabaseSync(dbFile);
db.exec(process.argv[3]);
db.close();
process.stdout.write('ok\\n');
`;

function runChild(label, scriptPath, scriptBody, env, args) {
  fs.writeFileSync(scriptPath, scriptBody, { mode: 0o600 });
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: ROOT,
    env: { HOME: env.HOME, PATH: process.env.PATH || '', ...env },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`${label} init failed (exit ${res.status})\n${(res.stderr || '').split('\n').slice(-20).join('\n')}`);
  }
}

// Build one fresh database of every kind in `root`, under a throwaway HOME, in child processes.
function buildFreshDbs(root) {
  const home = path.join(root, 'home');
  const ctmData = path.join(root, 'ctm-data');
  const memdaData = path.join(root, 'memda-data');
  const opencodeData = path.join(root, 'opencode-data');
  for (const dir of [home, ctmData, memdaData, opencodeData]) fs.mkdirSync(dir, { recursive: true });

  runChild('ctm', path.join(root, 'ctm-init.js'), CTM_CHILD,
    { HOME: home, CTM_DATA_DIR: ctmData, MEMDA_DATA_DIR: memdaData, CTM_TEST_TMP_ROOT: root },
    CTM_FRESH_BUILD_ARGS);

  runChild('memda', path.join(root, 'memda-init.js'), MEMDA_CHILD,
    // MEMDA_EMBEDDING_MODEL pins the vector store's model key (and so its table name and vector
    // width) instead of letting boot probe the host's providers: packages/agent/embeddings.js:418
    // reads it before any probe. nomic-embed-text is the shipped local default.
    { HOME: home, MEMDA_DATA_DIR: memdaData, MEMDA_EMBEDDING_MODEL: 'nomic-embed-text' },
    [path.join(AGENT_DIR, 'brain.js'), path.join(AGENT_DIR, 'embeddings.js')]);

  runChild('opencode', path.join(root, 'opencode-init.js'), OPENCODE_CHILD,
    { HOME: home, OPENCODE_DATA_DIR: opencodeData },
    [OPENCODE_STORE, OPENCODE_DDL]);

  // Nothing in this build creates ctm.db (the CTM domain path is task-manager.db,
  // packages/installer/lib/install-paths.js:775). The manifest still names the file so the migrator
  // reports it; an absent source file is not a refusal.
  const ctmDb = path.join(ctmData, 'ctm.db');
  if (!fs.existsSync(ctmDb)) new DatabaseSync(ctmDb).close();

  return { ctmDir: ctmData, memdaDir: memdaData, opencodeDir: opencodeData };
}

// ----------------------------------------------------------------------------------------------
// Schema read
// ----------------------------------------------------------------------------------------------

const q = (name) => `"${String(name).replace(/"/g, '""')}"`;

// The database's REAL schema version when it is not `PRAGMA user_version`.
//
// CTM keeps its ladder version in `settings(key, value)` — `key='schema_version'`
// (packages/ctm/db/parts/05-migrate-to.js:245 reads it, :263 writes it) — while
// `PRAGMA user_version` stays 0, so the header integer alone cannot tell a migrated install from a
// newer one. The probe is data-driven rather than a table of per-database names: any database whose
// schema carries a `settings`-shaped table with a `schema_version` row records that cell, and one
// without records null (the brain uses `PRAGMA user_version`, and its value is already recorded).
function readSchemaVersionCell(db) {
  const settings = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();
  if (!settings) return null;
  const columns = db.prepare('SELECT name FROM pragma_table_xinfo(?)').all('settings').map((row) => row.name);
  if (!columns.includes('key') || !columns.includes('value')) return null;
  const row = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get();
  if (!row) return null;
  const value = Number(row.value);
  return Number.isFinite(value) ? { table: 'settings', key: 'schema_version', value } : null;
}

function readSchema(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const userVersion = Number(db.prepare('PRAGMA user_version').get().user_version) || 0;
    const schemaVersion = readSchemaVersionCell(db);
    const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE type = 'table'").all();
    const tables = new Map();
    for (const row of rows) {
      if (row.name.startsWith('sqlite_')) continue;
      // Domain-split rollback remnants (IGNORE_TABLE_GLOBS): present only until a live install's
      // deferred reclaim drops them, never part of the intended schema, so they are not manifest
      // entries. The manifest publishes the same globs in `ignoreTables`, and the engine, verifier
      // and census all skip a matching table on the source side.
      if (isIgnoredTable(row.name)) continue;
      tables.set(row.name, { sql: row.sql || '', columns: [] });
    }
    // BEFORE any column read: a virtual table the migrator process cannot load a module for refuses
    // PRAGMA table_xinfo with "no such module: vec0" (the sqlite-vec extension is not loaded here, and
    // the migrator never loads it — see derivedTables). Derived tables are read to no columns at all.
    const derived = derivedTables(tables);
    for (const [name, entry] of tables) {
      if (derived.has(name)) continue;
      for (const col of db.prepare(`SELECT name, type FROM pragma_table_xinfo(?)`).all(name)) {
        entry.columns.push({ name: col.name, type: col.type || '' });
      }
    }
    return { userVersion, schemaVersion, tables, derived };
  } finally {
    db.close();
  }
}

// FTS virtual tables and their shadow tables (rule a). A shadow table is detected by the
// `USING fts4/fts5` in its parent's DDL, never by a name suffix alone (a real table may end _idx).
const SHADOW_SUFFIXES = ['_data', '_idx', '_content', '_docsize', '_config'];

// sqlite-vec's shadow tables (sqlite-vec docs, "Shadow tables"): `<name>_chunks`, `<name>_info`,
// `<name>_rowids` and `<name>_vector_chunks<NN>`. They are ordinary tables in sqlite_master, so
// PRAGMA table_list reports type 'table' for them — a name test is the only thing that tells them
// apart from a real table that happens to be called `<vtab>_info`.
const VEC0_SHADOW_RE = /_(?:chunks|info|rowids|vector_chunks\d+)$/;

// Derived = never written by the migrator, carried over by the copy (VACUUM INTO) and rebuilt (FTS) or
// re-read in place by whoever needs it. The vec0 family matters twice over: PRAGMA table_xinfo on the
// virtual table throws without the extension (readSchema skips it), and copying a shadow table as a
// plain table without its virtual table would leave the target with an index the store cannot use —
// classing the whole family 'derived' keeps the engine from ever writing one (engine.js skips a table
// the manifest classes 'derived' before it reads any column) while VACUUM INTO keeps the vtab
// definition and its shadow pages in place.
function derivedTables(tables) {
  const derived = new Set();
  for (const [name, entry] of tables) {
    if (/USING\s+fts[45]/i.test(entry.sql)) {
      derived.add(name);
      for (const suffix of SHADOW_SUFFIXES) {
        if (tables.has(`${name}${suffix}`)) derived.add(`${name}${suffix}`);
      }
      continue;
    }
    if (!/USING\s+vec0\s*\(/i.test(entry.sql)) continue;
    derived.add(name);
    for (const shadow of tables.keys()) {
      if (shadow.startsWith(`${name}_`) && VEC0_SHADOW_RE.test(shadow)) derived.add(shadow);
    }
  }
  return derived;
}

// ----------------------------------------------------------------------------------------------
// Classification (rules c-e)
// ----------------------------------------------------------------------------------------------

const SECRET_RE = /token|secret|password|credential|api_key|private_key|webauthn|passkey|vapid|cookie/i;

// SQLite type affinity (https://sqlite.org/datatype3.html).
function affinity(declared) {
  const t = String(declared || '').toUpperCase();
  if (t.includes('INT')) return 'INTEGER';
  if (t.includes('CHAR') || t.includes('CLOB') || t.includes('TEXT')) return 'TEXT';
  if (t === '' || t.includes('BLOB')) return 'BLOB';
  if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return 'REAL';
  return 'NUMERIC';
}

function classifyColumn(table, column) {
  const aff = affinity(column.type);
  if (aff === 'INTEGER' || aff === 'REAL' || aff === 'NUMERIC' || aff === 'BLOB') return 'plain';
  if (SECRET_RE.test(column.name)) return 'secret';
  return 'semantic';
}

// ----------------------------------------------------------------------------------------------
// LEGACY tables (the LEGACY kind): read the creator's own DDL
// ----------------------------------------------------------------------------------------------

// The DDL text one LEGACY declaration names: the template literal of the creator's
// `ensureTableSchema('<table>', \`...\`)` call, read from the creator's source file. An escape the
// generator does not read, a `${...}` interpolation or a missing marker is a hard error — the
// declaration must be re-reviewed, never silently skipped.
function legacyDdl(spec) {
  const file = path.join(CTM_DIR, spec.source);
  const rel = path.relative(ROOT, file);
  const text = fs.readFileSync(file, 'utf8');
  const at = text.indexOf(spec.marker);
  if (at < 0) throw new Error(`LEGACY_TABLES: ${JSON.stringify(spec.marker)} was not found in ${rel}`);
  const open = text.indexOf('`', at);
  if (open < 0) throw new Error(`LEGACY_TABLES: ${rel} has no template literal after ${JSON.stringify(spec.marker)}`);
  let out = '';
  for (let i = open + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      const next = text[i + 1];
      if (next !== '`' && next !== '\\') throw new Error(`LEGACY_TABLES: ${rel} uses the escape \\${next} in the creator DDL`);
      out += next;
      i += 1;
      continue;
    }
    if (ch === '`') return out;
    if (ch === '$' && text[i + 1] === '{') throw new Error(`LEGACY_TABLES: ${rel} interpolates a value into the creator DDL; read it out of source instead`);
    out += ch;
  }
  throw new Error(`LEGACY_TABLES: ${rel} has an unterminated creator DDL`);
}

// The columns a LEGACY table's creator DDL declares: `ddl` is executed in a throwaway in-memory
// database and the columns are read back with PRAGMA table_xinfo — the same read the fresh-schema
// builder makes of a real database, so no column parser lives here to drift from SQLite's.
function legacyTableColumns(table, spec) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(legacyDdl(spec));
    return db.prepare('SELECT name, type FROM pragma_table_xinfo(?)').all(table)
      .map((row) => ({ name: row.name, type: row.type || '' }));
  } finally {
    db.close();
  }
}

// The column LIST of a `mirrorColumns` declaration: the mirror table's manifest entry (its classed
// columns, `$`-keys excluded) plus the declaration's own `columns` map — the columns the creator adds
// on top of the mirror. The creator of `core.db/perm_rules_retired` composes its DDL from
// `PRAGMA table_info(perm_rules)` at run time, so this is that same read, taken through the manifest
// the generator just built rather than a re-typed list.
function mirrorTableColumns(dbFile, table, spec, mirror) {
  if (typeof mirror !== 'object' || mirror === null) {
    throw new Error(`LEGACY_TABLES: ${dbFile}/${table} mirrors ${spec.mirror}, which is not a classified table of ${dbFile}`);
  }
  const names = Object.keys(mirror).filter((name) => !name.startsWith('$'));
  return [...names, ...Object.keys(spec.columns || {})].map((name) => ({ name, type: '' }));
}

// The manifest entry for one LEGACY table: EXECUTE the creator's DDL (or, for a `mirrorColumns`
// declaration, read the column LIST from the mirror table's manifest entry), then class every column
// it declares (see LEGACY_TABLES for the three reviewed sources and their order).
function legacyTableEntry(dbFile, table, spec, mirror) {
  const columns = spec.mirrorColumns
    ? mirrorTableColumns(dbFile, table, spec, mirror)
    : legacyTableColumns(table, spec);
  const names = new Set(columns.map((column) => column.name));
  for (const name of Object.keys(spec.columns || {})) {
    if (!names.has(name)) throw new Error(`LEGACY_TABLES: ${dbFile}/${table} declares ${name}, which the creator's DDL does not have`);
  }
  for (const [name, cls] of Object.entries(spec.columns || {})) {
    if (!COLUMN_CLASSES.has(cls)) throw new Error(`LEGACY_TABLES: ${dbFile}/${table}.${name} has unknown class ${JSON.stringify(cls)}`);
  }
  const out = {};
  for (const column of columns) {
    const override = OVERRIDES[`${dbFile}/${table}.${column.name}`];
    if (override) {
      out[column.name] = override.class === 'json'
        ? { class: 'json', paths: override.paths, rest: override.rest }
        : override.class;
      continue;
    }
    if (spec.columns && spec.columns[column.name] !== undefined) { out[column.name] = spec.columns[column.name]; continue; }
    const carried = mirror ? mirror[column.name] : undefined;
    out[column.name] = carried === undefined ? classifyColumn(table, column) : carried;
  }
  return out;
}

// The manifest's `kvValueJson` section, built from the KV_VALUE_JSON declarations and VALIDATED against
// the manifest being built (a stale declaration is a hard error, never a silently smaller manifest):
// every named database/table must be a classified table, the value column must be one of its columns,
// and the table must carry EXACTLY ONE `kv-key` column -- the row discriminator, published as
// `keyColumn` so the engine and the verifier read the same reviewed name instead of re-deriving it.
function kvValueJsonSection(dbs) {
  const out = {};
  for (const [key, spec] of Object.entries(KV_VALUE_JSON)) {
    const slash = key.indexOf('/');
    const dbFile = key.slice(0, slash);
    const rest = key.slice(slash + 1);
    const dot = rest.lastIndexOf('.');
    const table = rest.slice(0, dot);
    const column = rest.slice(dot + 1);
    const entry = (dbs[dbFile] || {}).tables;
    const decl = entry ? entry[table] : undefined;
    if (typeof decl !== 'object' || decl === null) throw new Error(`KV_VALUE_JSON: ${key} names ${dbFile}/${table}, which is not a classified table`);
    if (decl[column] === undefined) throw new Error(`KV_VALUE_JSON: ${key} names column ${column}, which ${table} does not have`);
    const kvColumns = Object.keys(decl).filter((name) => !name.startsWith('$') && decl[name] === 'kv-key');
    if (kvColumns.length !== 1) throw new Error(`KV_VALUE_JSON: ${key} needs exactly one kv-key column in ${table} as the row discriminator, found ${kvColumns.length}`);
    const keys = {};
    for (const [kvKey, paths] of Object.entries(spec.keys || {})) {
      if (!kvKey) throw new Error(`KV_VALUE_JSON: ${key} declares an empty kv key`);
      for (const [pointer, cls] of Object.entries(paths || {})) {
        if (!JSON_LEAF_CLASSES.includes(cls)) throw new Error(`KV_VALUE_JSON: ${key} path ${pointer} has unknown leaf class ${JSON.stringify(cls)}`);
      }
      keys[kvKey] = { ...paths };
    }
    if (!Object.keys(keys).length) throw new Error(`KV_VALUE_JSON: ${key} declares no kv key`);
    out[key] = { keyColumn: kvColumns[0], keys };
  }
  return out;
}

function buildManifest({ ctmDir, memdaDir, opencodeDir }) {
  const sources = new Map();
  for (const file of CTM_DB_FILES) sources.set(file, path.join(ctmDir, file));
  sources.set(BRAIN_DB_FILE, path.join(memdaDir, BRAIN_DB_FILE));
  sources.set(OPENCODE_DB_FILE, path.join(opencodeDir, OPENCODE_DB_FILE));

  const generatedFrom = {};
  const dbs = {};
  for (const [file, dbPath] of sources) {
    const schema = readSchema(dbPath);
    const derived = schema.derived;
    // The two markers the census's schema-ahead guard compares a SOURCE against -- the header
    // integer, and (where the database keeps one) the `settings.schema_version` cell.
    generatedFrom[file] = { userVersion: schema.userVersion, schemaVersion: schema.schemaVersion, tables: schema.tables.size };
    const tables = {};
    for (const [name, entry] of schema.tables) {
      if (derived.has(name)) { tables[name] = 'derived'; continue; }
      const columns = {};
      // The reviewed table-level declarations come first, so the manifest reads `$regenerable` before
      // the columns it qualifies (`$` is not a name a column can have).
      const declaration = REGENERABLE[`${file}/${name}`];
      if (declaration) {
        columns.$regenerable = { groupBy: declaration.groupBy, regeneratedBy: declaration.regeneratedBy };
      }
      for (const column of entry.columns) {
        const key = `${file}/${name}.${column.name}`;
        const override = OVERRIDES[key];
        if (override) {
          columns[column.name] = override.class === 'json'
            ? { class: 'json', paths: override.paths, rest: override.rest }
            : override.class;
        } else {
          columns[column.name] = classifyColumn(name, column);
        }
      }
      tables[name] = columns;
    }
    dbs[file] = { tables };
  }
  // The LEGACY kind: a fresh build never creates one of these, so they can only come from their
  // declaration — appended AFTER the fresh entries of the database they belong to, which is why the
  // manifest of a real install is covered without `generatedFrom`'s fresh-schema counts changing.
  for (const [key, spec] of Object.entries(LEGACY_TABLES)) {
    const [file, table] = key.split('/');
    const entry = dbs[file];
    if (!entry) throw new Error(`LEGACY_TABLES: ${key} names ${file}, which this generator does not build`);
    if (entry.tables[table] !== undefined) throw new Error(`LEGACY_TABLES: ${key} is already in the fresh schema`);
    const mirror = spec.mirror ? entry.tables[spec.mirror] : undefined;
    // A mirror that is not a classified table of this database means the successor was renamed or
    // retired: refuse rather than silently fall back to classifyColumn's defaults for the columns it
    // used to carry (that would make `project_path`/`cwd`/`jsonl_path` byte-copied `semantic`).
    if (spec.mirror && (typeof mirror !== 'object' || mirror === null)) {
      throw new Error(`LEGACY_TABLES: ${key} mirrors ${spec.mirror}, which is not a classified table of ${file}`);
    }
    entry.tables[table] = legacyTableEntry(file, table, spec, mirror);
  }
  for (const [key, spec] of Object.entries(LEGACY_COLUMNS)) {
    const [file, table] = key.split('/');
    const entry = dbs[file] && dbs[file].tables[table];
    if (typeof entry !== 'object' || entry === null) throw new Error(`LEGACY_COLUMNS: ${key} is not a classified table of the fresh schema`);
    for (const [name, cls] of Object.entries(spec.columns)) {
      if (!COLUMN_CLASSES.has(cls)) throw new Error(`LEGACY_COLUMNS: ${key}.${name} has unknown class ${JSON.stringify(cls)}`);
      if (entry[name] !== undefined) throw new Error(`LEGACY_COLUMNS: ${key}.${name} is already in the fresh schema (stale declaration)`);
      entry[name] = cls;
    }
  }
  // `ignoreTables` is published so the engine, verifier and census carry these leftovers over
  // untouched instead of refusing them; the generator filters the same globs out of `dbs`.
  // `runtimeTables` / `residueTables` / `residueColumns` are the kinds (see their declarations),
  // and `kvValueJson` is the kv-row JSON kind (see KV_VALUE_JSON): all reviewed manifest data the
  // engine, verifier and census read.
  return {
    schema: 1,
    ignoreTables: IGNORE_TABLE_GLOBS.slice(),
    runtimeTables: RUNTIME_TABLE_GLOBS.slice(),
    residueTables: cloneByDb(RESIDUE_TABLES),
    residueColumns: cloneByDb(RESIDUE_COLUMNS),
    kvValueJson: kvValueJsonSection(dbs),
    generatedFrom,
    dbs,
  };
}

// A stable deep copy of a `<db> -> { <name>: <reason> }` declaration, so a caller cannot mutate the
// reviewed constants through the manifest it is handed.
function cloneByDb(source) {
  const out = {};
  for (const [db, entries] of Object.entries(source)) out[db] = { ...entries };
  return out;
}

function buildReasons() {
  const out = {};
  for (const [key, value] of Object.entries(OVERRIDES)) out[key] = value.reason;
  // The table-level `$regenerable` declarations are part of the manifest too, so their reason belongs
  // beside the column reasons (their key is `<db>/<table>`, a column reason's is `<db>/<table>.<col>`).
  for (const [key, value] of Object.entries(REGENERABLE)) out[key] = value.reason;
  // The `ignoreTables` globs are part of the manifest, so their reason belongs beside the column
  // reasons (a `dbs`-free key space: no table is called `ignoreTables/*`).
  for (const glob of IGNORE_TABLE_GLOBS) out[`ignoreTables/${glob}`] = IGNORE_TABLE_REASONS[glob] || '';
  // The transient declarations are part of the generator's contract with the source tree (they are
  // what a source-tree guard excuses a declared table for), so their reasons belong
  // in the same reviewable file (key space `transientTables/<table>`).
  for (const [table, reason] of Object.entries(TRANSIENT_SCHEMA_TABLES)) out[`transientTables/${table}`] = reason;
  // The rule-f LEGACY declarations are part of the manifest too, so their reasons live beside the
  // column reasons (key space `legacyTables/<db>/<table>`).
  for (const [key, spec] of Object.entries(LEGACY_TABLES)) out[`legacyTables/${key}`] = spec.reason;
  for (const [key, spec] of Object.entries(LEGACY_COLUMNS)) out[`legacyColumns/${key}`] = spec.reason;
  // The runtime / residue declarations are part of the manifest too, so their reasons live beside the
  // column reasons (key spaces `runtimeTables/<glob>`, `residueTables/<db>/<table>` and
  // `residueColumns/<db>/<table>.<column>` — no table or column can be named any of those).
  for (const glob of RUNTIME_TABLE_GLOBS) out[`runtimeTables/${glob}`] = RUNTIME_TABLE_REASONS[glob] || '';
  for (const [db, tables] of Object.entries(RESIDUE_TABLES)) {
    for (const [table, reason] of Object.entries(tables)) out[`residueTables/${db}/${table}`] = reason;
  }
  for (const [db, columns] of Object.entries(RESIDUE_COLUMNS)) {
    for (const [column, reason] of Object.entries(columns)) out[`residueColumns/${db}/${column}`] = reason;
  }
  // The kv-row JSON declarations are manifest data too, so their reasons live beside the column
  // reasons (key space `kvValueJson/<db>/<table>.<column>`).
  for (const [key, spec] of Object.entries(KV_VALUE_JSON)) out[`kvValueJson/${key}`] = spec.reason;
  return out;
}

// ----------------------------------------------------------------------------------------------
// Manifest comparison (--check)
// ----------------------------------------------------------------------------------------------

// Every (table, column) the fresh schema has but the manifest does not, and vice versa.
function diffManifest(fresh, committed) {
  const problems = [];
  const freshDbs = fresh.dbs || {};
  const oldDbs = (committed && committed.dbs) || {};
  // The ignore globs are part of the reviewed manifest: a difference means the committed file (which
  // the engine, verifier and census read) disagrees with the generator about what is carried over.
  const freshIgnore = JSON.stringify([...(fresh.ignoreTables || [])].sort());
  const oldIgnore = JSON.stringify([...((committed && committed.ignoreTables) || [])].sort());
  if (freshIgnore !== oldIgnore) {
    problems.push(`ignoreTables: fresh=${freshIgnore} manifest=${oldIgnore}`);
  }
  // The runtime / residue declarations and the kv-row JSON declarations are reviewed manifest
  // data too: a difference means the committed file (which the engine, verifier and census read)
  // disagrees with the generator.
  for (const key of ['runtimeTables', 'residueTables', 'residueColumns', 'kvValueJson']) {
    const a = JSON.stringify(fresh[key] === undefined ? null : fresh[key]);
    const b = JSON.stringify(committed && committed[key] === undefined ? null : (committed && committed[key]));
    if (a !== b) problems.push(`${key}: fresh=${a} manifest=${b}`);
  }
  // `generatedFrom` is data the migrator READS (the schema-ahead guard compares a source against
  // it), so a difference is a stale manifest, exactly like a class difference.
  for (const file of new Set([...Object.keys(fresh.generatedFrom || {}), ...Object.keys((committed && committed.generatedFrom) || {})])) {
    const a = JSON.stringify((fresh.generatedFrom || {})[file] ?? null);
    const b = JSON.stringify(((committed && committed.generatedFrom) || {})[file] ?? null);
    if (a !== b) problems.push(`generatedFrom/${file}: fresh=${a} manifest=${b}`);
  }
  for (const file of new Set([...Object.keys(freshDbs), ...Object.keys(oldDbs)])) {
    const a = freshDbs[file] || { tables: {} };
    const b = oldDbs[file] || { tables: {} };
    for (const table of new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])) {
      const at = a.tables[table];
      const bt = b.tables[table];
      if (bt === undefined) { problems.push(`${file}/${table}: table missing from the manifest`); continue; }
      if (at === undefined) { problems.push(`${file}/${table}: table not in the fresh schema`); continue; }
      if (at === 'derived' || bt === 'derived') {
        if (at !== bt) problems.push(`${file}/${table}: table class differs (fresh=${JSON.stringify(at)} manifest=${JSON.stringify(bt)})`);
        continue;
      }
      for (const column of new Set([...Object.keys(at), ...Object.keys(bt)])) {
        const ac = JSON.stringify(at[column]);
        const bc = JSON.stringify(bt[column]);
        if (bc === undefined) problems.push(`${file}/${table}.${column}: not in the manifest`);
        else if (ac === undefined) problems.push(`${file}/${table}.${column}: not in the fresh schema`);
        else if (ac !== bc) problems.push(`${file}/${table}.${column}: class differs (fresh=${ac} manifest=${bc})`);
      }
    }
  }
  return problems.sort();
}

// ----------------------------------------------------------------------------------------------
// CLI
// ----------------------------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { check: false, manifest: MANIFEST_PATH };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--manifest') { opts.manifest = path.resolve(argv[i + 1]); i += 1; }
    else throw new Error(`migrate-column-classes: unknown argument ${arg}`);
  }
  return opts;
}

function summarize(manifest) {
  const lines = [];
  for (const [file, entry] of Object.entries(manifest.dbs)) {
    const classes = new Map();
    let columns = 0;
    let derived = 0;
    let regenerable = 0;
    for (const value of Object.values(entry.tables)) {
      if (value === 'derived') { derived += 1; continue; }
      for (const [key, cls] of Object.entries(value)) {
        // A `$`-key is a table-level declaration (`$regenerable`), not a column class.
        if (key.startsWith('$')) { regenerable += 1; continue; }
        const name = typeof cls === 'string' ? cls : cls.class;
        classes.set(name, (classes.get(name) || 0) + 1);
        columns += 1;
      }
    }
    const byClass = [...classes.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
      .map(([k, v]) => `${k}=${v}`).join(' ');
    const extra = regenerable ? `, ${regenerable} regenerable` : '';
    lines.push(`  ${file}: ${entry.tables ? Object.keys(entry.tables).length : 0} tables (${derived} derived), ${columns} classified columns${extra}`);
    lines.push(`    ${byClass}`);
  }
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-column-classes-'));
  try {
    const built = buildFreshDbs(root);
    const manifest = buildManifest(built);
    if (!opts.check) {
      fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
      fs.writeFileSync(REASONS_PATH, `${JSON.stringify(buildReasons(), null, 2)}\n`);
      process.stdout.write(`wrote ${path.relative(ROOT, MANIFEST_PATH)}\n${summarize(manifest)}\n`);
      return 0;
    }
    let committed = null;
    try { committed = JSON.parse(fs.readFileSync(opts.manifest, 'utf8')); } catch (err) {
      if (err.code === 'ENOENT') throw new Error(`--check: no manifest at ${opts.manifest} (run the generator first)`);
      throw err;
    }
    const problems = diffManifest(manifest, committed);
    if (problems.length) {
      process.stderr.write(`column-classes.json is out of step (${problems.length}):\n`);
      for (const p of problems) process.stderr.write(`  ${p}\n`);
      return 1;
    }
    process.stdout.write(`column-classes.json is in step\n${summarize(manifest)}\n`);
    return 0;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  buildManifest,
  buildFreshDbs,
  diffManifest,
  classifyColumn,
  affinity,
  OVERRIDES,
  // The source-tree-vs-manifest guard reads these two: the reviewed transient declarations above,
  // and the ignore globs the manifest publishes.
  TRANSIENT_SCHEMA_TABLES,
  IGNORE_TABLE_GLOBS,
  // The fresh-build module list: the modules the temp-HOME ladder/ensure build actually ran, so a
  // source-tree guard can tell "a module the generator never learned" apart from "a module this build
  // cannot run" without re-parsing the spec syntax.
  CTM_FRESH_BUILD_ARGS,
  CTM_FRESH_BUILD_MODULES,
  // The runtime globs and the residue declarations, read by the source-tree guard.
  RUNTIME_TABLE_GLOBS,
  RESIDUE_TABLES,
  RESIDUE_COLUMNS,
  // The kv-row JSON declarations (rule b), read by the same guard as the reviewed data they are.
  KV_VALUE_JSON,
  JSON_LEAF_CLASSES,
  // The LEGACY kind: the reviewed declarations and the reader of their creator's DDL, so a guard can
  // check the manifest against the DDL itself.
  LEGACY_TABLES,
  COLUMN_CLASSES,
  legacyDdl,
  legacyTableColumns,
  MANIFEST_PATH,
  REASONS_PATH,
};
