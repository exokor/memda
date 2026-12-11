'use strict';

// Multi-machine brain-sync DDL (migrations 98/104/105), extracted verbatim from
// brain/schema.js (file-size cap split). brain/schema.js requires these, execs them
// from createTables() (the runner baseline, which every non-fresh boot re-runs) and
// re-exports them, so both the fresh path and the migration ladder keep one text.

// Migration 89: the brain
// outbox. Migration 105 retired the outbox transport — the three v1 tables
// (brain_outbox / brain_sync_hwm / brain_sync_applied) and the ai/au outbox INSERT
// are gone — but this module still owns the one object both paths need: the LWW clock,
// and the text below is what createTables() and migration 98 execute.
//
// The DDL text lives in schema.js (a sanctioned DDL file) because createTables()
// executes it on the fresh path; a brain/ module would mean schema.js ->
// migrations.js -> schema.js, the only require cycle in the memda graph.
//
// LWW clock: only `entities` has an `updated_at` column, so instead of adding an
// `updated_at` to memories/knowledge/people (which every existing writer and the
// PG shadow would then have to stamp) the capture triggers maintain
// `brain_row_clock(table_name, row_id, updated_at, origin_instance_id)` — one
// clock row per replicated row, option (b); '' = this host.
// The eight v1 capture triggers and the `brain_sync_applying` sentinel they tested lived
// here too; the capture triggers are now the 12 v2 ones (brain/brain-sync-v2-schema.js),
// which also own the sentinel's test.
//
// Host-local tables (loop_checkpoints, channel_outbound_locks, kv_store, owner,
// activity_log, runtime_events, *_fts, memory_index, embeddings) get NO trigger:
// That is enforced by construction, not by a filter.
// Built once per process: the same string is executed by migration 98 (existing
// databases, via the ladder) AND by createTables() (the runner baseline — fresh
// installs run ZERO migration bodies, and every non-fresh boot re-runs
// createTables(), so this is what makes the clock exist on both paths;
// see tests-integration/migration-baseline-parity.test.js). v2's
// applyBrainSyncSchemaV2 indexes brain_row_clock, so it must be created first.
//
// Migration 105 is why this string no longer creates brain_outbox /
// brain_sync_hwm / brain_sync_applied and no longer installs the eight v1 capture
// triggers: a fresh brain must never carry either. brain_row_clock's CREATE TABLE text
// is deliberately unchanged, so fresh and migrated sqlite_master stay byte-equal.
function buildBrainSyncDdl() {
  return `
    CREATE TABLE IF NOT EXISTS brain_row_clock (
      table_name TEXT NOT NULL,
      row_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      origin_instance_id TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (table_name, row_id)
    );
  `;
}

const BRAIN_SYNC_DDL = buildBrainSyncDdl();

// Migration 98's body, and the reason the DDL above is a plain string with two
// callers rather than an exec-in-place: the ladder never runs on a fresh DB.
function ensureBrainSyncSchema(d) {
  d.exec(BRAIN_SYNC_DDL);
}

// Migration 104's body: the v1
// brain_row_clock, then the v2 clock from brain/brain-sync-v2-schema.js. Idempotent by
// inspection; createTables() runs it every boot on both paths.
function ensureBrainSyncSchemaV2(d) {
  d.exec(BRAIN_SYNC_DDL);
  require('./brain-sync-v2-schema').applyBrainSyncSchemaV2(d);
}

// Migration 105's body: retire the
// v1 outbox transport — the three v1 tables and the outbox INSERT the ai/au capture bodies
// appended. createTables() runs it every boot, so a fresh brain never carries them; an
// existing v104 brain drops them here. v2 behaviour is untouched.
function ensureBrainSyncSchemaV3(d) {
  require('./brain-sync-v2-schema').applyBrainSyncSchemaV3(d);
}

// The connection-scoped sentinel that silences the eight capture
// triggers for the duration of one apply batch. TEMP, so no other connection can
// see it and it vanishes with the connection (an apply can never suppress capture
// for a writer on another connection); the triggers test it with
// `pragma_table_list` because `temp.sqlite_master` is unusable inside a trigger.
// The CREATE/DROP text lives here, in the sanctioned schema module, so the HTTP
// route module (packages/agent/http/sync-api.js) owns no DDL — see
// tools/ddl-outside-runner-lint.js and this file's sanctioned entry.
function createBrainSyncSentinel(d) {
  d.exec('CREATE TEMP TABLE IF NOT EXISTS brain_sync_applying (operation_id TEXT PRIMARY KEY)');
}

function dropBrainSyncSentinel(d) {
  d.exec('DROP TABLE IF EXISTS brain_sync_applying');
}

module.exports = {
  BRAIN_SYNC_DDL,
  ensureBrainSyncSchema,
  ensureBrainSyncSchemaV2,
  ensureBrainSyncSchemaV3,
  createBrainSyncSentinel,
  dropBrainSyncSentinel,
};
