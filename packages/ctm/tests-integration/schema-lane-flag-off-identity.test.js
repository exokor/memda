'use strict';

// Flag-off byte-identity regression guard for the schema-creation lane.
//
// _createTablesInner / _runMigrationsInner / _ensureHostedPrimarySchema /
// ensureRuntimeKernelTables / _ensureDeclaredIndexes were rerouted from raw
// `getDb().exec(ddl)` calls to `ensureTableSchema(table, ddl)` / `dbFor(table)` so a
// post-flip boot stops resurrecting empty stubs of flipped tables in the base file
// (see tests/schema-lane-second-boot-gate4.test.js for the flag-ON proof). The
// non-negotiable requirement for THAT change is that flag-OFF behavior is completely
// unaffected: dbFor(table) === getDomainDb(domainForTable(table)) collapses to the
// same base handle getDb() always returned, for every table, when
// CTM_DB_DOMAIN_SPLIT is unset.
//
// This test asserts that repeatably: two independent fresh flag-off inits of the CURRENT
// code must produce byte-identical schemas — this catches any FUTURE change that makes the
// schema-creation lane path-dependent or non-deterministic (e.g. accidentally keying off
// directory layout or ordering, or leaking state between temp DBs). The table and index
// spot-checks below additionally pin the tables this lane touches so a regroup that drops
// one is caught, not just via the aggregate row count.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db.js');
const tempDb = require('../tests/helpers/temp-db');
const mig = require('../lib/domain-split-migration');

function dumpSchema(dbPath) {
  db.initDb(dbPath);
  const d = db.getDb();
  const rows = d.prepare(
    "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name"
  ).all();
  db.closeDb({ checkpointMode: 'NONE' });
  return rows;
}

test('schema-creation lane, flag OFF: two independent fresh inits produce byte-identical schemas', () => {
  const savedFlag = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-schema-identity-a-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-schema-identity-b-'));
  try {
    const rowsA = dumpSchema(path.join(dir1, 'task-manager.db'));
    const rowsB = dumpSchema(path.join(dir2, 'task-manager.db'));

    assert.ok(rowsA.length > 200, `sanity: expected a substantial schema, got ${rowsA.length} rows`);
    assert.equal(rowsA.length, rowsB.length, 'same number of tables/indexes/triggers');
    assert.deepEqual(rowsA, rowsB, 'sqlite_master (type,name,tbl_name,sql) must be byte-identical across two flag-off inits');

    // Every table this patch touches must be present with its expected shape —
    // pinning the specific tables split across ensureTableSchema() calls in
    // _createTablesInner so a future edit that accidentally drops one during a
    // regroup is caught here, not just via the aggregate row count.
    const byName = new Map(rowsA.map((r) => [r.name, r]));
    for (const table of [
      'settings', 'session_diagnostics', 'permission_log', 'folders', 'prompts',
      'prompt_versions', 'images', 'terminal_draft_images', 'terminal_draft_image_revisions',
      'media_journal_applied', 'media_upload_requests', 'chains', 'chain_nodes', 'chain_edges',
      'prompt_usage', 'permission_rules', 'templates', 'runtime_tasks',
      'ctm_runtime_events', 'ctm_runtime_turns', 'ctm_runtime_input_envelopes',
      'ctm_runtime_route_snapshots', 'ctm_runtime_approvals',
      'ctm_runtime_goals', 'ctm_runtime_goal_objective_versions',
      'ctm_runtime_goal_requirements', 'ctm_runtime_goal_attempts',
      'ctm_runtime_goal_evidence', 'ctm_runtime_goal_verifications',
      'ctm_runtime_goal_events',
      'instance_identity', 'instance_lineage', 'workspace_bindings', 'synced_entities',
      'sync_id_map', 'sync_outbox', 'sync_outbox_peer_hwm', 'sync_applied', 'sync_hwm',
      'sync_session_generation_keys', 'sync_peer_conflicts', 'sync_transcript_replicas', 'resource_leases',
      'session_folders', 'workspaces', 'workspace_sessions', 'prompt_queues',
      'perm_rules', 'auto_approvals', 'approval_rules', 'approval_decisions',
      'approval_observations', 'approval_rescue_patterns', 'approval_ai_refinement_rules',
      'approval_ai_refinement_warnings', 'code_reviews', 'review_comments', 'session_analyses',
      'insight_groups', 'insight_skills', 'insight_recommendations', 'analysis_runs',
      'prompt_executions', 'prompt_patterns', 'harvest_state', 'startup_tasks',
      'scrollback_identity', 'hooks', 'skill_usage',
      // NOTE: session_titles / legacy `sessions` / session_index are the pre-v1
      // predecessors of ctm_sessions/agent_sessions — migrateToV1 (v0->v1) DROPs
      // them once the migration completes, so a fully-migrated fresh DB never has
      // them, by design (not something this patch changed).
      'session_surface_preferences', 'smart_routing_summaries',
      'ctm_sessions', 'agent_sessions',
    ]) {
      assert.ok(byName.has(table), `expected table "${table}" present in flag-off fresh schema`);
    }

    // Index coverage spot-check for the schema-lane fix's own touch points.
    const indexNames = new Set(rowsA.filter((r) => r.type === 'index').map((r) => r.name));
    for (const idx of [
      'idx_session_diagnostics_session_created', 'idx_permission_log_session',
      'idx_runtime_tasks_session_status',
      'idx_runtime_goals_one_open_per_session', 'idx_runtime_goal_events_idempotency',
      'idx_sync_peer_conflicts_open_key', 'idx_terminal_draft_images_client_request',
    ]) {
      assert.ok(indexNames.has(idx), `expected index "${idx}" present in flag-off fresh schema`);
    }
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
    if (savedFlag === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = savedFlag;
  }
});

test('dbFor()/ensureTableSchema() are exported and dbFor(table) === getDb() flag-off, for tables across all three domains', () => {
  const savedFlag = process.env.CTM_DB_DOMAIN_SPLIT;
  process.env.CTM_DB_DOMAIN_SPLIT = '0'; // split is default-ON; '0' is how a test pins the unsplit topology
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-dbfor-flagoff-'));
  try {
    assert.equal(typeof db.dbFor, 'function');
    assert.equal(typeof db.ensureTableSchema, 'function');
    tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });
    for (const domain of ['core', 'telemetry']) { try { mig.rollbackFlip(db.getDb(), domain); } catch {} }
    const base = db.getDb();
    // One representative table per domain (db-domains.js classification).
    assert.equal(db.dbFor('ctm_sessions'), base, 'core table -> base handle, flag off');
    assert.equal(db.dbFor('transcript_events'), base, 'firehose table -> base handle, flag off');
    assert.equal(db.dbFor('ctm_runtime_events'), base, 'telemetry table -> base handle, flag off');
    db.closeDb({ checkpointMode: 'NONE' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedFlag === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT;
    else process.env.CTM_DB_DOMAIN_SPLIT = savedFlag;
  }
});
