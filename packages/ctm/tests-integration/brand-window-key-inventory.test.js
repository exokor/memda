'use strict';

// The schema-introspection probe, driven as a CHILD PROCESS against a schema BUILT FROM BASE.
// The key table was produced by grepping a NAMED LIST of DDL-owner files for PRIMARY KEY/UNIQUE.
// A key declared in a numbered migration, or by a runtime CREATE UNIQUE INDEX, was invisible to that
// grep — that is (the residual exposure: 78 `path`-classed columns and the 16 sibling
// `usage_*` owner columns). This probe reads `sqlite_master` + `PRAGMA index_list/index_info` +
// `PRAGMA table_info` instead and intersects the result with the migrator's class manifest.
// THE EXPECTATION IS NOT ADJUSTED TO MATCH THE PROBE. `DOC_KEYS` is the declared table (its 18 DB-key
// rows; the two non-DB-key rows are asserted ABSENT below). `FINDINGS_BEYOND_THE_DOC` is the
// measured residue: every brand-classed key the grep could not see. The probe finding MORE than the section
// is the point of the exercise — and this test pins the residue so that a NEW
// brand-classed key still fails with the key and column named.
// The base schema is built from this build's own init code into a temp dir; no live data
// home is read. process.env is never mutated.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// The agent project's directory comes from the tree's own resolver: this file spells no layout name.
const { resolveAgentDir } = require('@memda/shared/repo-root.js');

// The agent directory itself, as the layout probe resolves it -- never rebuilt from a basename.
const AGENT_ROOT = resolveAgentDir(__dirname);
// A relative module specifier, so no layout literal is spelled here.
const BIN = require.resolve('../bin/brand-cleanliness-census.js');

// 20 rows: the 18 that are real database keys (PRIMARY KEY / UNIQUE).
const DOC_KEYS = Object.freeze([
  'brain_vv.origin_instance_id',
  'brain_member_vv.origin_instance_id',
  'kv_store.key',
  'conversation_sources.source_id',
  'conversation_source_members.source_id',
  'conversation_source_manifest.source_id',
  'conversation_projection_staging.source_id',
  'conversation_source_debt.source_id',
  'conversation_ingest_cursor_v2.source_id',
  'conversation_import_source_stats.source_id',
  'ctm_runtime_approvals.approval_id',
  'ctm_runtime_input_envelopes.input_id',
  'conversation_migration_state.provider',
  'settings.key',
  'perm_rules.rule',
  'transcript_files.jsonl_path',
  'transcript_byte_backfill_ranges.jsonl_path',
  'permission_rules.project_path',
]);
// The other two rows are NOT database keys (the declared list says so): a DDL CHECK and a
// `$regenerable.groupBy`. The probe reads keys, so it must not invent them.
const DOC_NOT_A_DB_KEY = Object.freeze([
  'conversation_projection_origins_v2.origin',
  'session_action_digest.source_path',
]);
// The measured residue. Every entry is a brand-classed column inside a key that
// named-file grep did not see. `usage_*` are the 16 sibling owner columns plus
// `usage_observations.owner`/`.source`; the `CREATE UNIQUE INDEX` rows are exactly the runtime
// index that no grep of the DDL owners can reach.
const FINDINGS_BEYOND_THE_DOC = Object.freeze([
  'mcp_tool_outcomes.tool',
  'mcp_tool_usage.tool',
  'memories.source',
  'memories.source_id',
  'model_usage_ledger.source',
  'review_repos.path',
  'source_archive_manifest.source_path',
  'usage_anchor_replay_cursors.owner',
  'usage_billing_reports.owner',
  'usage_budget_targets.owner',
  'usage_call_links.owner',
  'usage_observations.owner',
  'usage_observations.source',
  'usage_owner_revisions.owner',
  'usage_price_evidence.owner',
  'usage_prompt_tasks.owner',
  'usage_purge_fences.owner',
  'usage_reporting_jobs.owner',
  'usage_source_checkpoints.owner',
  'usage_source_first_anchors.owner',
  'usage_source_record_purge_fences.owner',
  'usage_tariff_snapshots.owner',
  'usage_task_mapping_coverage.owner',
  'usage_turn_attributions.owner',
  'usage_turn_tasks.owner',
]);
const EXPECTED_COLUMNS = new Set([...DOC_KEYS, ...FINDINGS_BEYOND_THE_DOC]);
// Rows (not distinct columns): a column in three keys contributes three rows, and a table present in
// two databases contributes its rows once per database.
const EXPECTED_ROWS = 54;

let root = null;
let dbPaths = [];

test.before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-brand-keys-'));
  fs.mkdirSync(path.join(root, 'home'));
  // The base schema, from this build's own init code: CTM's task-manager.db (+ its domain siblings)
  // and the brain database.
  const cloneCtm = require('../tests/helpers/temp-db.js').cloneDb;
  const cloneBrain = require(path.join(AGENT_ROOT, 'tests', 'helpers', 'temp-brain-db.js')).cloneDb;
  cloneCtm(root, { name: 'task-manager.db' });
  require('../db.js').closeDb();
  cloneBrain(root, { name: 'memda-brain.db' });
  require(path.join(AGENT_ROOT, 'brain.js')).closeDb(true);
  dbPaths = fs.readdirSync(root)
    .filter((name) => name.endsWith('.db'))
    .sort()
    .map((name) => path.join(root, name));
});

test.after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function runProbe() {
  const args = ['--keys'];
  for (const dbPath of dbPaths) args.push('--db', dbPath);
  args.push('--json');
  const stdout = execFileSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH || '', HOME: path.join(root, 'home') },
  });
  return JSON.parse(stdout);
}

test('every key is reproduced from the LIVE schema', () => {
  const report = runProbe();
  assert.equal(report.mode, 'keys');
  const seen = new Set(report.keys.map((row) => `${row.table}.${row.column}`));
  const missing = DOC_KEYS.filter((key) => !seen.has(key));
  assert.deepEqual(missing, [], `rows the probe did not reproduce: ${missing.join(', ')}`);
});

test('the two rows that are not database keys are NOT reported as keys', () => {
  const report = runProbe();
  const seen = new Set(report.keys.map((row) => `${row.table}.${row.column}`));
  const invented = DOC_NOT_A_DB_KEY.filter((key) => seen.has(key));
  assert.deepEqual(invented, [], `the declared list calls these non-key hazards; the probe must not invent a key: ${invented.join(', ')}`);
});

test('the probe reports its measured count, and any NEW key fails with the key and column named', () => {
  const report = runProbe();
  const rows = report.keys.map((row) => `${row.table}.${row.column}`);
  const extras = [...new Set(rows)].filter((key) => !EXPECTED_COLUMNS.has(key));
  assert.deepEqual(
    extras,
    [],
    `a brand-classed key outside the section and outside the recorded residue: ${extras.join(', ')}`,
  );
  const distinct = new Set(rows);
  assert.equal(distinct.size, EXPECTED_COLUMNS.size,
    `the declared list documents ${DOC_KEYS.length} database keys; the live schema carries ${distinct.size} brand-classed keyed columns `
    + `(${DOC_KEYS.length} documented + ${FINDINGS_BEYOND_THE_DOC.length} findings)`);
  assert.equal(report.totals.keys, EXPECTED_ROWS,
    `the probe must report its exact measured row count; rows: ${[...rows].sort().join(', ')}`);
});
