'use strict';

const fs = require('node:fs');
const path = require('path');
const { randomUUID: uuidv4 } = require('node:crypto');
const {
  isPortkeyRouteRow,
  parseCustomHeaders,
  integrationHeaders,
  portkeyIntegrationRowId,
  portkeyHostKey,
  portkeyKeyFingerprint,
} = require('../llm/portkey');
const { ensureModelIdentitySchema, renameGeneratedRouteGroupIdsToIdentity } = require('./model-identity-migration');
const { ensureModelUsageLedgerMigration17Schema, ensureModelUsageLedgerMigration70Columns } = require('./model-usage-schema');
// Migration 43's
// recall-hint backfill/enrollment order needs its own named step.
const { migrateRecallHints } = require('./recall-hints-migration');
const { releaseSchemaContract, assertMigrationRegistry } = require('@memda/shared/release-contract');
const { stripSkillScheduleKeys } = require('../skills/skill-schedule');
const { pulseLivenessHeartbeat } = require('../lib/process-liveness');
const { boolFlag } = require('../lib/env-flags');

// The two schema probes every additive/partial-fixture-safe step in this file uses.
// Deliberately MODULE scope (not factory scope): the fresh-install seeds below —
// `ensureGwsWorkspaceJobSeed` is one — are statics on the factory and are called by
// brain/schema-ensures.js through the module object, so they cannot see the factory's
// private helpers.
function _hasTable(d, name) {
  return Boolean(d.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1"
  ).get(name));
}

function _hasColumn(d, table, column) {
  return d.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

// The tables migration 97 retires, in one statement list. Kept as a module
// constant so the migration test can assert the exact set the ladder drops.
const RETIRED_TABLES = [
  'tasks',
  'task_runs',
  'task_notifications',
  'briefing_items',
  'agent_actions',
  'domain_confidence',
  'initiative_log',
  'mcp_scan_meta',
  'mcp_tools_cache',
  'recordings',
  'transcripts',
  'transcript_segments',
  'calendar_meetings',
  'speaker_profiles',
  'slack_inbound_events',
  // Migration 99: the task ledger's event child — the last remnant of the
  // task engine replaced with `jobs`/`job_runs`. Nothing has written it since
  // (`brain.js` said so in a comment), so it is retired here rather than left
  // as an empty table nothing reads.
  'task_events',
];
const DROP_RETIRED_TABLES_SQL = RETIRED_TABLES
  .map((table) => `DROP TABLE IF EXISTS ${table};`)
  .join('\n');
// Migration 99's own drop, in the same shape as migration 97's list above. A brain
// that already reached 97 or 98 never re-runs migration 97 (the ladder is
// forward-only), so naming `task_events` in RETIRED_TABLES alone would leave the
// table on every existing brain — the tail step drops it, and its three indexes
// explicitly (the shipped SQLite may keep an index after its table goes; the
// matching DDL guard is packages/agent/tests/brain-baseline-index-columns.test.js).
const RETIRED_TASK_LEDGER_TABLES = ['task_events'];
const RETIRED_TASK_LEDGER_INDEXES = ['idx_task_events_run', 'idx_task_events_task', 'idx_task_events_type'];
const DROP_TASK_LEDGER_REMNANTS_SQL = [
  ...RETIRED_TASK_LEDGER_INDEXES.map((index) => `DROP INDEX IF EXISTS ${index};`),
  ...RETIRED_TASK_LEDGER_TABLES.map((table) => `DROP TABLE IF EXISTS ${table};`),
].join('\n');

// Extracted from brain.js.
// The migrations ladder (MIGRATIONS 1..N) plus the two table-creation helpers it
// calls (createTaskLedgerTables, healExecutionShapedSkillTriggers) and
// SCHEMA_INVARIANTS. Byte-identical bodies to
// the original brain.js copy. Seven functions the ladder calls are still defined
// elsewhere in brain.js (models/benchmarks/memories domains, out of scope for this
// slice) and are injected via createMigrationsModule(deps) rather than reached for
// with a require-back — no second db singleton, no circular require.

// --- Migration 94 ---------------------------------
// The Slack inbound page-walk record — ONE row per (team_id, channel_id, lane),
// the crash-safe watermark requires. Column notes
// kept here rather than as SQL comments so the DDL text stays identical to
// brain/schema.js's fresh-install copy (tests-integration/migration-baseline-parity.test.js
// compares sqlite_master.sql whitespace-normalized):
//   channel_id          '*' for the mentions lane (search.messages is not per-channel)
//   watermark_ts        Slack ts string; EXCLUSIVE lower bound — everything at or
//                       below it has been committed
//   in_progress_cursor  the next page while a walk is open (mentions stores a page
//                       NUMBER; the conversations lanes store Slack's cursor)
//   window_latest_ts    the frozen upper bound of the open walk; NULL = no walk open
//                       (commit clears BOTH columns, which is what makes
//                       "window_latest_ts IS NOT NULL" the one open-walk test)
// The store is brain/slack-cursor-store.js; its client is
// slack/inbound/cursors.js. Additive + idempotent (CREATE ... IF NOT EXISTS), so a
// second run — including the invariant-repair rerun path in brain.js — changes
// nothing.
function ensureSlackCursorSchema(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS slack_cursors (
      team_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      lane TEXT NOT NULL CHECK (lane IN ('mentions','dms','history')),
      watermark_ts TEXT NOT NULL,
      in_progress_cursor TEXT,
      window_latest_ts TEXT,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (team_id, channel_id, lane)
    )
  `);
}

// The ONE system job that drives Slack inbound (`action_kind='builtin'`,
// `action_ref='slack.inbound'`, every 60 s). Fixed id + INSERT OR IGNORE, so the
// seed is idempotent by construction and a re-run can never reset an
// already-materialized schedule.
//
// `trigger_spec` is the shared schedule grammar string (skills/skill-schedule.js
// parseSchedule): 'every 1m' → interval 60 000 ms. The grammar's floor is
// MIN_INTERVAL_MS = 30 000, so 60 s needs no adjustment.
//
// `delivery='silent'` is deliberate: the run writes its own `slack_message` inbox
// items, and a `job_result` item every minute would be noise (the run only writes one
// for `delivery='inbox'`).
//
// `next_run_at_ms` is now + 15 s, so the first tick lands inside the first tick of
// the `jobs` scheduler job rather than a full minute later.
//
// Seeding reaches a FRESH INSTALL through brain/schema-ensures.js: a brand-new
// database runs `baseline(createTables) + stamp` and never replays a migration
// body (packages/shared/db-migration-runner.js apply({isFresh:true})), so a seed that
// lived only in MIGRATIONS[94] would exist on an upgraded brain and be missing on
// a new one. The `ensures` list is the one vehicle that runs on BOTH paths —
// exactly how migration 89's `memories.occurred_at_ms` backfill and the
// model-facts seed reach fresh installs.
const SLACK_INBOUND_JOB_ID = 'system-slack-inbound';
const SLACK_INBOUND_JOB_CONFIG = '{"auto_draft":true,"history_channels":[],"mention_lane":true,"dm_lane":true}';

function ensureSlackInboundJobSeed(d, { now = Date.now } = {}) {
  const at = typeof now === 'function' ? now() : now;
  d.prepare(`
    INSERT OR IGNORE INTO jobs
      (id, name, action_kind, action_ref, config_json, trigger_kind, trigger_spec,
       delivery, requires_connection, enabled, timeout_ms, next_run_at_ms, source,
       created_at_ms, updated_at_ms)
    VALUES
      (@id, @name, @action_kind, @action_ref, @config_json, @trigger_kind, @trigger_spec,
       @delivery, @requires_connection, @enabled, @timeout_ms, @next_run_at_ms, @source,
       @created_at_ms, @updated_at_ms)
  `).run({
    id: SLACK_INBOUND_JOB_ID,
    name: 'Slack inbound',
    action_kind: 'builtin',
    action_ref: 'slack.inbound',
    config_json: SLACK_INBOUND_JOB_CONFIG,
    trigger_kind: 'interval',
    trigger_spec: 'every 1m',
    delivery: 'silent',
    requires_connection: 'slack',
    enabled: 1,
    timeout_ms: 55000,
    next_run_at_ms: Number(at) + 15000,
    source: 'system',
    created_at_ms: Number(at),
    updated_at_ms: Number(at),
  });
  return SLACK_INBOUND_JOB_ID;
}

// Google Workspace sync runs on the JOBS engine.
//
// `email_sent` rows (and Drive doc text) have exactly one producer in the tree:
// the bundled `gws-workspace` script skill (skills/_bundled/gws-workspace/run.js).
// It used to run on an interval through the legacy skill dispatcher, which has
// been deleted, and the jobs-table rebuild only migrated `trigger_type='interval'`
// skills (brain/job-store.js migrateLegacyScheduledWork) — gws-workspace is
// `manual`, so nothing scheduled it. Its legacy `skills` row was then
// auto-disabled by that same deleted breaker (`auto_disabled_reason =
// 'consecutive_failures'`), which can never re-probe, so the row could not even
// be run by hand. Evidence: the newest email_sent row predates the deleted
// dispatcher, and no jobs row references the skill (`action_ref LIKE '%gws%'` is empty).
//
// This seed closes both halves at once:
//   (a) ONE jobs row schedules the skill — `action_kind='skill'` + `action_ref`
//       = the skill NAME is exactly the shape brain/job-store.js's own skill
//       migration writes, and jobs/job-runner.js resolves it through
//       jobs/skill-executor.js → skills/script-skill-runner (the pre-deletion
//       task path, `MEMDA_BRAIN_OPEN='readonly'`).
//   (b) a `skills` row the deleted breaker disabled is handed back to the jobs
//       breaker ONCE, here. An OWNER-disabled row (enabled 0,
//       auto_disabled_reason NULL) is a deliberate choice and is never touched.
//
// `requires_connection='gmail'` is a member of connections/probe.js KIND_LIST,
// and the gmail probe reads the SAME account store this skill walks
// (skills/_bundled/gws-workspace/setup.js `listAccounts`, wired as the probe's
// `listGoogleAccounts` default), so gate and skill agree by construction: 'ok'
// ⇔ at least one usable account. Only reconnect_required/disabled gate dispatch
// (jobs/job-dispatch-decision.js) and each of those means "no usable
// Google account", where the skill's own run.js soft-skips for the same reason —
// so the gate can never suppress a run that would have produced anything.
//
// `trigger_spec='every 30m'` is the shared schedule grammar string
// (skills/skill-schedule.js parseSchedule → interval 1 800 000 ms; the grammar
// floor is MIN_INTERVAL_MS = 30 000). `timeout_ms=600000` is
// jobs/skill-executor.js's MAX_SKILL_DECLARED_TIMEOUT_MS ceiling: a full
// calendar+gmail+drive sync is minutes, not the 30 s script default. `prompt` is
// deliberately absent from the column list (exactly like the Slack seed above):
// the column is nullable with no DEFAULT, so the stored value is NULL.
//
// Idempotent by construction: `INSERT OR IGNORE` on a fixed id, and the ensure
// returns early when ANY jobs row already names this skill (one schedule per
// skill, whoever wrote it), so a re-run — including brain.js's invariant-repair
// path — changes nothing. The seed is DATA, so it runs on every open; the
// MEMDA_GWS_JOB_SEED escape hatch (lib/env-flags boolFlag, the one sanctioned env
// reader) turns it off for a box that must not sync. Seeding reaches a FRESH
// INSTALL through brain/schema-ensures.js — the one vehicle the fresh and the
// upgrade path share (see the comment block above).
const GWS_JOB_ID = 'system-gws-workspace';
const GWS_JOB_ACTION_REF = 'gws-workspace';

// A bundled
// skill DECLARES its input locality in SKILL.md frontmatter (`placement: host|home`).
function ensureGwsWorkspaceJobSeed(d, { now = Date.now } = {}) {
  // `jobs.placement` (named by the INSERT below) lives in brain/task-routing-schema.js, not here.
  if (!boolFlag('MEMDA_GWS_JOB_SEED', true)) return { seeded: false, reason: 'flag_disabled' };
  const at = typeof now === 'function' ? now() : now;

  // The sync's input is the Google credential/connection, which exists only on a node that
  // has an account — so the job declares 'host': run wherever its own dispatch conditions pass
  // HERE (requires_connection='gmail'), never gated by the derivation home. The declaration rides
  // the bundled skill's frontmatter (skills/skill-loader.js `findSkill`, the one parser); the
  // literal is the seed's own fallback for a partial fixture whose skills tree is absent.
  const declaredPlacement = (require('../skills/skill-loader').findSkill(GWS_JOB_ACTION_REF) || {}).placement || 'host';

  // One schedule per skill, whoever wrote it: an existing row (any id, any
  // source) that already runs gws-workspace wins and no second row is written —
  // a second schedule would double every sync. The breaker hand-back below runs
  // either way: a legacy-disabled skill row would refuse that job too (skill_disabled).
  const existing = d.prepare('SELECT id, placement FROM jobs WHERE action_ref = ? LIMIT 1').get(GWS_JOB_ACTION_REF);

  if (!existing) {
    d.prepare(`
      INSERT OR IGNORE INTO jobs
        (id, name, action_kind, action_ref, config_json, trigger_kind, trigger_spec,
         delivery, requires_connection, enabled, timeout_ms, next_run_at_ms, source,
         placement, created_at_ms, updated_at_ms)
      VALUES
        (@id, @name, @action_kind, @action_ref, @config_json, @trigger_kind, @trigger_spec,
         @delivery, @requires_connection, @enabled, @timeout_ms, @next_run_at_ms, @source,
         @placement, @created_at_ms, @updated_at_ms)
    `).run({
      id: GWS_JOB_ID,
      name: 'Google Workspace sync',
      action_kind: 'skill',
      action_ref: GWS_JOB_ACTION_REF,
      config_json: '{}',
      trigger_kind: 'interval',
      trigger_spec: 'every 30m',
      delivery: 'silent',
      requires_connection: 'gmail',
      enabled: 1,
      timeout_ms: 600000,
      next_run_at_ms: Number(at) + 120000,
      source: 'system',
      placement: declaredPlacement,
      created_at_ms: Number(at),
      updated_at_ms: Number(at),
    });
  } else if (existing.placement == null) {
    // Backfill: a row seeded before the declaration existed is handed the declaration
    // ONCE. `placement IS NULL` in the WHERE clause is what makes that safe — a value the
    // owner (or a later builder) set is never overwritten, and `updated_at_ms` is left alone
    // so the row's own history stays honest.
    d.prepare('UPDATE jobs SET placement = ? WHERE action_ref = ? AND placement IS NULL')
      .run(declaredPlacement, GWS_JOB_ACTION_REF);
  }
  require('./gws-job-handback').handBackGwsJob(d, { jobId: GWS_JOB_ID, hasTable: _hasTable, hasColumn: _hasColumn });
  // The breaker hand-back: only a row the deleted legacy breaker disabled
  // is re-enabled — an owner-disabled row carries auto_disabled_reason NULL and
  // the WHERE clause leaves it alone. Column-probed, because this also runs on
  // partial/hand-built fixtures.
  if (_hasTable(d, 'skills') && _hasColumn(d, 'skills', 'auto_disabled_reason')) {
    d.prepare(`
      UPDATE skills
         SET enabled = 1, auto_disabled_at = NULL, auto_disabled_reason = NULL,
             auto_disabled_attempts = 0
       WHERE name = ? AND auto_disabled_reason = 'consecutive_failures'
    `).run(GWS_JOB_ACTION_REF);
  }

  return existing ? { seeded: false, reason: 'job_exists', id: existing.id } : { seeded: true, reason: 'seeded', id: GWS_JOB_ID };
}

// Migration 57's body, lifted
// into a named export. Heals databases whose
// conversation_context_snapshots.messages_json was physically dropped by
// migration 52's now-retired fresh-only branch. That branch used to run right
// after createTables() on every from-0 install, so any DB created while it was
// live is missing this column —
// including the column existing but no longer nullable-write-compatible: the
// write path (_appendRunAttempt, brain/conversation.js) names messages_json
// unconditionally (with a literal '[]' placeholder — it never carries real
// content, storage minimization is unaffected), so a DB without the column
// throws "no such column" on every run-attempt write. Additive + idempotent
// (column probe). Also run every boot from brain/schema-ensures.js because a
// later CTM v2 purge can drop it again.
function ensureContextSnapshotMessagesJson(d) {
  const hasTable = d.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_context_snapshots' LIMIT 1"
  ).get();
  if (!hasTable) return;
  const hasColumn = d.prepare("PRAGMA table_info(conversation_context_snapshots)").all()
    .some((row) => row.name === 'messages_json');
  if (hasColumn) return;
  d.prepare(
    "ALTER TABLE conversation_context_snapshots ADD COLUMN messages_json TEXT NOT NULL DEFAULT '[]'"
  ).run();
}

function createMigrationsModule({
  backfillChatMessageParents,
  backfillDefaultBenchmarkProvidersForDb,
  backfillOllamaCodingModelCapabilitiesForDb,
  detectRuleHostHygiene,
  pruneUnsupportedCloudModelRegistryRowsForDb,
  sweepModelRegistryAnomalies,
  ensureMemorySourceUniqueIndex,
}) {
// This helper used to carry the task ledger's DDL
// (`task_runs` / `task_notifications` / `task_events` + their indexes).
// The ladder dropped the run/notification pair in migration 97 and retires the event
// child in migration 99, so the inline DDL is gone: the helper is now just the
// tail of the fresh-install baseline (turn ledger, agent-run shadow evidence,
// model route groups/identity, conversation subscriber) and a fresh brain never
// creates a task-ledger table again.
function createTaskLedgerTables(d) {
  require('./schema').ensureTurnLedgerSchema(d); require('./agent-run-shadow-migration').ensureAgentRunShadowEvidenceSchema(d);
  ensureModelRouteGroupsSchema(d);
  ensureModelIdentitySchema(d);
  ensureModelIdentityDefaultsSeed(d);
  require('../memory/conversation-projection-v2').ensureConversationSubscriberSchema(d); // migration 78, baseline path
}

// Migration 73 (model identity; renumbered from 71 in the main
// merge) body, factored out so it runs
// both from the numbered migration (existing DBs upgrading forward) and
// from createTaskLedgerTables's tail (the fresh-install baseline path,
// which stamps SCHEMA_VERSION directly without replaying migration bodies —
// same split as ensureModelRouteGroupsSchema/ensureModelIdentitySchema
// above). Seeds a NULLABLE model_defaults['model_identity'] pin row: empty
// (model_registry_id IS NULL) means "use the fast tier default", exactly
// like every other unset task-type pin. INSERT OR IGNORE so a DB that
// already has a user-set row is untouched. model_defaults is an existing,
// already-enrolled table — this is a data seed, not a schema change, and
// is not one of the four model_identity* tables the single-writer test
// guards (tests/model-identity-single-writer.test.js).
function ensureModelIdentityDefaultsSeed(d) {
  // exec(), never prepare() -- the fresh-install baseline path's `d` handle
  // only supports exec() (tests/brain-migrations-module.test.js), and every
  // value here is a static literal so no bound parameter is needed.
  d.exec(`
    INSERT OR IGNORE INTO model_defaults (task_type, model_registry_id, strategy, quorum_size, updated_at)
    VALUES ('model_identity', NULL, 'single', 1, datetime('now'));
  `);
}

// Migration 62: model_route_groups' DDL, factored out so it runs
// both from migration 62 (existing DBs upgrading forward) and from
// createTaskLedgerTables's tail (the fresh-install baseline path, which
// stamps SCHEMA_VERSION directly without replaying migration bodies — see
// brain.js's runner.apply({isFresh:true})). Additive + idempotent
// (CREATE TABLE IF NOT EXISTS), matching the same pattern turn_events/
// agent_run_shadow_observations already use on the line above.
function ensureModelRouteGroupsSchema(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS model_route_groups (
      id TEXT PRIMARY KEY,
      vendor_type TEXT NOT NULL,
      model_id TEXT NOT NULL,
      strategy_json TEXT NOT NULL,
      targets_json TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'generated',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      UNIQUE(vendor_type, model_id)
    );
    CREATE TABLE IF NOT EXISTS model_route_group_members (
      vendor_type TEXT NOT NULL,
      model_id TEXT NOT NULL,
      group_id TEXT NOT NULL,
      PRIMARY KEY (vendor_type, model_id)
    );
    CREATE INDEX IF NOT EXISTS model_route_group_members_group ON model_route_group_members(group_id);
  `);
}

// `ensureMcpToolsCacheSchema` used to be defined here —
// the single source of truth for the mcp_tools_cache / mcp_scan_meta DDL.
// Later work deleted its last two call sites (the mcp-scan skill and
// brain-owner-worker's replaceMcpTools handler) and migration 97 drops both
// tables, so the function is gone: nothing creates or reads them any more.

const PROJECT_JOURNAL_OPEN_WORK_LIMIT = 25;

function healExecutionShapedSkillTriggers(d, entries) {
  const legacyRows = d.prepare(`
    SELECT id, name
      FROM skills
     WHERE trigger_type IN ('agent', 'script')
     ORDER BY name
  `).all();
  if (legacyRows.length === 0) return { healed: 0 };

  let diskEntries = entries;
  if (!Array.isArray(diskEntries)) {
    try {
      diskEntries = require('../skills/skill-loader').loadAllSkillEntries();
    } catch (error) {
      console.warn('[brain] Could not load on-disk skills during trigger migration:', error.message);
      diskEntries = [];
    }
  }
  const entriesByName = new Map();
  for (const entry of diskEntries) {
    if (entry?.name && !entriesByName.has(entry.name)) entriesByName.set(entry.name, entry);
  }

  const { deriveTriggerType } = require('../skills/skill-ownership');
  const update = d.prepare(`
    UPDATE skills
       SET trigger_type = ?, trigger_config = ?
     WHERE id = ? AND trigger_type IN ('agent', 'script')
  `);
  let healed = 0;
  const apply = d.transaction(() => {
    for (const row of legacyRows) {
      const derived = deriveTriggerType(entriesByName.get(row.name) || {});
      healed += update.run(derived.trigger_type, derived.trigger_config, row.id).changes;
    }
  });
  apply();
  return { healed };
}

// The pure canonicalizer
// migration 64 used to
// hand-roll now lives in model-facts-core.js (zero requires of brain/* or
// lib/model-facts.js), so migrations.js can require it directly with no
// cycle risk — migrations.js is required very early from brain.js, and
// lib/model-facts.js's own resolver functions require('../brain') lazily,
// so requiring lib/model-facts.js itself back here would still close a
// real module-graph cycle (migrations.js -> lib/model-facts.js -> brain.js
// -> migrations.js), but model-facts-core.js carries no such risk
// (confirmed with tools/dependency-lint.js).
const _migration64CanonicalModelFactsId = require('../lib/model-facts-core').canonicalModelFactsId;

// Loads the checked-in seed (data/model-facts.seed.json) directly against a
// raw migration-runner handle — INSERT OR IGNORE, existing rows always win.
// Called by migration 64's own body AND (via brain.js's `ensures`, which
// runs after EVERY apply() including the isFresh:true baseline+stamp path
// that never executes migration bodies at all) on a brand-new install, so
// both the forward-migrating and the fresh-install path end up seeded.
function ensureModelFactsSeeded(d) {
  const seedPath = path.join(__dirname, '..', 'data', 'model-facts.seed.json');
  let rows;
  try {
    rows = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  } catch (err) {
    console.warn(`[model-facts] seed load failed: ${err.message}`);
    return { total: 0, inserted: 0 };
  }
  const now = new Date().toISOString();
  const insert = d.prepare(`
    INSERT OR IGNORE INTO model_facts
      (model_id, vendor, context_window, max_output_tokens, cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, source, source_key, fetched_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'seed', ?, ?, datetime('now'))
  `);
  let inserted = 0;
  for (const row of rows) {
    const result = insert.run(
      row.model_id,
      row.vendor || '',
      row.context_window ?? null,
      row.max_output_tokens ?? null,
      row.cost_per_1m_input ?? null,
      row.cost_per_1m_output ?? null,
      row.cost_per_1m_cache_read ?? null,
      row.cost_per_1m_cache_write ?? null,
      row.source_key || row.model_id,
      now,
    );
    if (result.changes > 0) inserted += 1;
  }
  return { total: rows.length, inserted };
}

// The two source groups the model_facts backfill reads, split so precedence is
// an ORDERING rather than a MAX() across unrelated writers.
// Migration 66 NULLs the capacity/cache-cost columns on the union of
// both groups, so the backfill MUST cover the union or a window that exists
// nowhere else (live Ollama routes carry source='local_free' with real
// windows — phi4 16384, qwen2.5 32768, gemma4 131072/262144 — absent from
// both the seed and any litellm catalog) is wiped irrecoverably.
const MODEL_FACTS_BACKFILL_CATALOG_SOURCES = ['litellm', 'catalog'];
const MODEL_FACTS_BACKFILL_ROUTE_SOURCES = ['portkey', 'local_free', 'ollama-local'];

// Backfills model_facts from model_registry rows whose `source` is in
// `sources`: one fact per canonicalModelFactsId(model_id), taking the MAX
// capacity and the first non-null cost column seen across that canonical id's
// rows. INSERT ... ON CONFLICT DO NOTHING, so an existing fact row (seed, an
// earlier catalog pass, a manual or provider-api write) ALWAYS wins — which
// is also what makes a re-run a no-op. The written source is 'litellm', the
// lowest automated tier: a real provider-api probe (Ollama pull, Portkey
// gateway sync) later overwrites a migrated guess, which is the intended
// failure mode. Returns the number of rows attempted.
function backfillModelFactsFromRegistry(d, sources) {
  const placeholders = sources.map(() => '?').join(', ');
  const registryRows = d.prepare(`
    SELECT model_id, max_context_tokens, max_output_tokens,
           cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write
    FROM model_registry
    WHERE source IN (${placeholders})
  `).all(...sources);

  const groups = new Map(); // canonical id -> aggregate
  for (const row of registryRows) {
    const canonical = _migration64CanonicalModelFactsId(row.model_id);
    if (!canonical) continue;
    let g = groups.get(canonical);
    if (!g) {
      g = {
        context_window: null,
        max_output_tokens: null,
        cost_per_1m_input: null,
        cost_per_1m_output: null,
        cost_per_1m_cache_read: null,
        cost_per_1m_cache_write: null,
        source_key: row.model_id,
      };
      groups.set(canonical, g);
    }
    if (row.max_context_tokens != null && (g.context_window == null || row.max_context_tokens > g.context_window)) {
      g.context_window = row.max_context_tokens;
      g.source_key = row.model_id; // attribute source_key to the row that contributed the winning MAX
    }
    if (row.max_output_tokens != null && (g.max_output_tokens == null || row.max_output_tokens > g.max_output_tokens)) {
      g.max_output_tokens = row.max_output_tokens;
    }
    if (g.cost_per_1m_input == null && row.cost_per_1m_input != null) g.cost_per_1m_input = row.cost_per_1m_input;
    if (g.cost_per_1m_output == null && row.cost_per_1m_output != null) g.cost_per_1m_output = row.cost_per_1m_output;
    if (g.cost_per_1m_cache_read == null && row.cost_per_1m_cache_read != null) g.cost_per_1m_cache_read = row.cost_per_1m_cache_read;
    if (g.cost_per_1m_cache_write == null && row.cost_per_1m_cache_write != null) g.cost_per_1m_cache_write = row.cost_per_1m_cache_write;
  }

  const insertFact = d.prepare(`
    INSERT INTO model_facts
      (model_id, vendor, context_window, max_output_tokens, cost_per_1m_input, cost_per_1m_output, cost_per_1m_cache_read, cost_per_1m_cache_write, source, source_key, fetched_at, updated_at)
    VALUES (?, '', ?, ?, ?, ?, ?, ?, 'litellm', ?, datetime('now'), datetime('now'))
    ON CONFLICT(model_id) DO NOTHING
  `);
  let backfilled = 0;
  for (const [canonical, g] of groups) {
    if (g.context_window == null) continue; // skip ids whose MAX(max_context_tokens) is NULL
    insertFact.run(
      canonical, g.context_window, g.max_output_tokens,
      g.cost_per_1m_input, g.cost_per_1m_output, g.cost_per_1m_cache_read, g.cost_per_1m_cache_write,
      g.source_key,
    );
    backfilled += 1;
  }
  return backfilled;
}

// --- Migration 89 helpers -------------------------
// The redesign's Jobs/Inbox surfaces read run-failure detail and per-tool
// usage. Failure BODIES go to files (lib/run-artifacts.js) — the fixed-row
// contract keeps skill_executions.error/decision_reason NULL forever — so the
// DB only grows two small classifier columns, one time-typed memory column
// (plus its index), and the mcp_tool_usage rollup table.

// 5,000 rowids per transaction: a bounded write on the live ~455k-row memories
// table (one 455k-row UPDATE would hold the write lock for seconds), ~91
// batches for the whole table instead of 455k single-row statements.
const MEMORY_OCCURRED_BACKFILL_BATCH = 5000;

// Date.parse reads both shapes the column actually holds: the ISO-8601 strings
// Memda writes itself, and RFC-2822 strings such as
// 'Wed, 22 Apr 2026 10:00:00 -0700' that arrived through ingested mail/Slack
// payloads. Anything Date.parse cannot read stays null — deliberately not 0,
// so "unparseable" remains distinguishable from "the epoch".
function _occurredAtMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// The rowid cursor is load-bearing, not an optimisation: rows whose timestamp
// does not parse are left NULL by design, so a plain
// `... WHERE occurred_at_ms IS NULL ... LIMIT ?` loop would re-select the same
// unparseable rows forever. Advancing past the last rowid of each batch makes
// the loop bounded by the table, not by how many rows parse. Silently no-ops
// when `memories` is absent (partial/hand-built fixtures) — migration 88's guard.
function backfillMemoryOccurredAt(d, { batchSize = MEMORY_OCCURRED_BACKFILL_BATCH, log = console.log } = {}) {
  if (!_hasTable(d, 'memories')) return { backfilled: 0, unparseable: 0, batches: 0 };
  const size = Number.isFinite(Number(batchSize)) && Number(batchSize) > 0
    ? Math.trunc(Number(batchSize))
    : MEMORY_OCCURRED_BACKFILL_BATCH;
  const select = d.prepare(`
    SELECT rowid AS rowid, timestamp
      FROM memories
     WHERE occurred_at_ms IS NULL AND timestamp IS NOT NULL AND rowid > ?
     ORDER BY rowid
     LIMIT ?
  `);
  const update = d.prepare('UPDATE memories SET occurred_at_ms = ? WHERE rowid = ?');
  let cursor = 0;
  let backfilled = 0;
  let unparseable = 0;
  let batches = 0;
  for (;;) {
    const rows = select.all(cursor, size);
    if (rows.length === 0) break;
    batches += 1;
    const writeBatch = () => {
      for (const row of rows) {
        const ms = _occurredAtMs(row.timestamp);
        if (ms === null) {
          unparseable += 1;
          continue;
        }
        update.run(ms, row.rowid);
        backfilled += 1;
      }
    };
    if (typeof d.transaction === 'function') d.transaction(writeBatch)();
    else writeBatch();
    pulseLivenessHeartbeat();
    cursor = rows[rows.length - 1].rowid;
    if (rows.length < size) break;
  }
  if (backfilled || unparseable) {
    log(`[brain] migration 89 backfilled ${backfilled} memories.occurred_at_ms (${unparseable} unparseable)`);
  }
  return { backfilled, unparseable, batches };
}

// Additive + idempotent: the two skill_executions columns and
// memories.occurred_at_ms are PRAGMA-guarded, mcp_tool_usage is
// CREATE TABLE IF NOT EXISTS, and both data fixes below key off fixed
// predicates, so a second run changes nothing (and logs nothing).
// The DDL lives here rather than in a helper module because only the
// migration runner and schema files are sanctioned DDL surfaces.
function ensureSurfaceRedesignSchema(d) {
  if (_hasTable(d, 'skill_executions')) {
    if (!_hasColumn(d, 'skill_executions', 'error_class')) d.exec('ALTER TABLE skill_executions ADD COLUMN error_class TEXT');
    if (!_hasColumn(d, 'skill_executions', 'artifact_path')) d.exec('ALTER TABLE skill_executions ADD COLUMN artifact_path TEXT');
  }
  if (_hasTable(d, 'memories') && !_hasColumn(d, 'memories', 'occurred_at_ms')) {
    d.exec('ALTER TABLE memories ADD COLUMN occurred_at_ms INTEGER');
  }
  d.exec(`
    CREATE TABLE IF NOT EXISTS mcp_tool_usage (
      day TEXT NOT NULL, tool TEXT NOT NULL, client TEXT NOT NULL DEFAULT '',
      calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, tool, client))
  `);
  scopeMemoriesFtsUpdateTrigger(d);
  backfillMemoryOccurredAt(d);
  // After the backfill, so the index is built once rather than maintained per row.
  if (_hasTable(d, 'memories')) d.exec('CREATE INDEX IF NOT EXISTS idx_memories_occurred ON memories(occurred_at_ms DESC)');
}

// scripts/db-optimize/migrate.js installs `memories_fts_update AFTER UPDATE ON memories`,
// which fires on EVERY column: the occurred_at_ms backfill re-tokenized every live
// memory (far longer than CTM's heartbeat interval, so migration 89 could never commit).
// FTS indexes only these four columns, so scoping the trigger to them changes no index
// content. The rest of the trigger's text is kept verbatim.
function scopeMemoriesFtsUpdateTrigger(d) {
  const row = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'memories_fts_update'").get();
  if (!row || !/AFTER\s+UPDATE\s+ON\s+memories\b/i.test(row.sql)) return false;
  d.exec('DROP TRIGGER memories_fts_update');
  d.exec(row.sql.replace(/AFTER\s+UPDATE\s+ON\s+memories\b/i, 'AFTER UPDATE OF content, source, participants, source_channel ON memories'));
  return true;
}

// One-shot data repair, not schema:
//   - test-slack-1 / test-slack-2 are fixture rows that leaked into the live
//     DB pointing at fake channels, and were behind ~15.8k
//     team_access_not_granted failures. No test in the tree writes them
//     (`git log -S test-slack-1` finds no source), so there is nothing to fix
//     upstream — the rows go.
//   - the legacy Slack mentions recurring task kept dispatching a skill that
//     was auto-disabled, once every 30s. Pausing it stops the
//     loop; a later change replaces the task outright.
function repairSurfaceRedesignTaskRows(d) {
  if (!_hasTable(d, 'tasks')) return { removed: 0, paused: 0 };
  const removed = d.prepare("DELETE FROM tasks WHERE id IN ('test-slack-1', 'test-slack-2')").run().changes;
  const paused = d.prepare(
    "UPDATE tasks SET status = 'paused' WHERE skill = 'slack-mentions' AND status IN ('pending', 'running')"
  ).run().changes;
  if (removed || paused) {
    console.log(`[brain] migration 89: removed ${removed} test-fixture task(s), paused ${paused} legacy Slack task(s)`);
  }
  return { removed, paused };
}

// --- Migration 90 ---------------------------------
// The Inbox: ONE record, inbox_items, that answers "what needs me?". The table
// is the only new persistence surface the redesign adds for it; brain/inbox-store.js
// is its sole writer. Additive + idempotent (CREATE ... IF NOT EXISTS), so a
// second run changes nothing.
function ensureInboxSchema(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS inbox_items (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('job_result','job_paused','slack_message','approval','connection')),
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      source_ref TEXT,
      thread_id TEXT,
      priority INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'unread' CHECK (state IN ('unread','read','done','dismissed')),
      dedupe_key TEXT NOT NULL UNIQUE,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `);
  d.exec('CREATE INDEX IF NOT EXISTS idx_inbox_state ON inbox_items(state, created_at_ms DESC, id DESC)');
}

// Both feature lines register their owning-module MIGRATIONS here, side by side: the GitHub
// connected-accounts line keeps migration 109 (the `connections.kind` five-kind rebuild) and
// the agent-memory line owns migration 110 (the projection's provenance columns). The
// distinct keys are what lets either feature be composed without renumbering or discarding the other.
const MIGRATIONS = { ...require('./mcp-usage-schema').MIGRATIONS, ...require('./github-connection-schema').MIGRATIONS,
  // Migration 110 —
  // the projection's two honest-unknown provenance columns (provenance/authority_json, defaulted so
  // no historical row acquires owner authority) and the NON-UNIQUE knowledge_agent_assertion
  // expression index (a UNIQUE index would reject a legitimate cross-owner replica write). Declared
  // by its owning module (./agent-memory-integrity-schema), like migration 108 above.
  ...require('./agent-memory-integrity-schema').MIGRATIONS,
  // Migration 112 — `jobs.placement` (NULL =
  // pre-declaration row) + `slack_cursors.gaps_json` (NULL = pre-upgrade row), owned by
  // ./task-routing-schema like 110 above (94 also runs its ensure, ahead of its seed).
  ...require('./task-routing-schema').MIGRATIONS,
  ...require('./session-summary-index-schema').MIGRATIONS, ...require('./model-defaults-choice-schema').MIGRATIONS, ...require('./delegate-model-prefs-schema').classScopeMigrations(widenDelegateModelPrefsScope), ...require('./knowledge-recall-index-schema').MIGRATIONS, // Migration 117 widens the delegate_model_prefs scope_key CHECK to `default:<agent>[:<class>]` for the 4 agents x 8 task classes, rebuilt by the SAME helper as 102/103 -- declared here rather than in the line-frozen file, and passed the helper so this module never requires THIS file back (a load-time cycle). Migration 113 drops the `source IN (...)` term from idx_memories_session_summary (a bound-source reader + INDEXED BY needs a superset predicate); owned by ./session-summary-index-schema, whose header explains why no `ensures` entry is needed. Migration 114 adds model_defaults' two stored-choice columns (identity_id, route_mode DEFAULT 'pinned') and back-fills identity_id from model_identity_map; owned by ./model-defaults-choice-schema, whose header explains the PRAGMA-guarded ALTERs, the guarded back-fill and why it does need an `ensures` entry. Migration 120 adds the three recall indexes (ix_knowledge_agent_scope / ix_knowledge_type / ix_knowledge_mf_source_id) that take the two recall statements off a full scan -- statement 2's SQL is untouched, and statement 1 re-spells its two covered terms with the index's own json_valid-guarded CASE text (write-safe expressions; no row's visibility changes); owned by ./knowledge-recall-index-schema like 110/113 above, and it ALSO rides the boot `ensures` list (brain/schema-ensures.js) because a brand-new database runs `baseline + stamp` and never replays a migration body; idempotent (CREATE INDEX IF NOT EXISTS) so a re-run and ensureSchema's invariant rewind change nothing.
  1: (d) => {
    // Consolidation of all existing ALTER TABLE migrations into a single numbered migration.
    // Each is idempotent (column already exists → catch and skip).
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    // Task-ledger columns. Migration 97 drops `tasks`
    // outright, so these statements are guarded exactly like migrations 89/91 —
    // the ladder is replayable on a post-97 brain (ensureSchema's invariant
    // rewind replays 1..SCHEMA_VERSION when a SCHEMA_INVARIANTS column goes
    // missing, and an unguarded `ALTER TABLE tasks` / `CREATE INDEX ... ON tasks`
    // there would abort the boot with "no such table: tasks"). On a brain that
    // still has the table this step does exactly what it always did.
    if (_hasTable(d, 'tasks')) {
      addCol('tasks', 'skill', 'TEXT');
      addCol('tasks', 'skill_config', 'TEXT');
      addCol('tasks', 'source', "TEXT DEFAULT 'system'");
      addCol('tasks', 'source_ref', 'TEXT');
      d.prepare("CREATE INDEX IF NOT EXISTS idx_tasks_source ON tasks(source)").run();
    }
    // Config values on skills
    addCol('skills', 'config_values', 'TEXT');
    // Model tracking on chat_messages
    addCol('chat_messages', 'model_provider', 'TEXT');
    addCol('chat_messages', 'model_id', 'TEXT');
    addCol('chat_messages', 'latency_ms', 'INTEGER');
    addCol('chat_messages', 'tokens_used', 'INTEGER');
    // Model tracking on sessions
    addCol('sessions', 'default_model_id', 'TEXT');
    addCol('sessions', 'model_switches', 'INTEGER DEFAULT 0');
    // Import columns on skills
    addCol('skills', 'import_source_tool', 'TEXT');
    addCol('skills', 'import_source_path', 'TEXT');
    addCol('skills', 'import_content_hash', 'TEXT');
    addCol('skills', 'import_customized', 'INTEGER DEFAULT 0');
    addCol('skills', 'import_update_available', 'INTEGER DEFAULT 0');
    addCol('skills', 'import_updated_at', 'TEXT');
    // Classification columns on memories
    addCol('memories', 'domain', 'TEXT');
    addCol('memories', 'topic', 'TEXT');
    d.prepare("CREATE INDEX IF NOT EXISTS idx_memories_domain ON memories(domain)").run();
    d.prepare("CREATE INDEX IF NOT EXISTS idx_memories_topic ON memories(topic)").run();
    // History column on chat_branches
    addCol('chat_branches', 'history', "TEXT NOT NULL DEFAULT '[]'");
    addCol('chat_branches', 'updated_at_ms', 'INTEGER NOT NULL DEFAULT 0');
    // Temporal validity on knowledge
    addCol('knowledge', 'valid_from', 'TEXT');
    addCol('knowledge', 'valid_to', 'TEXT');
    // Extraction method on knowledge
    addCol('knowledge', 'extraction_method', "TEXT DEFAULT 'llm'");
    // Entity linking on knowledge
    addCol('knowledge', 'subject_entity_id', 'TEXT');
    addCol('knowledge', 'object_entity_id', 'TEXT');
    d.prepare("CREATE INDEX IF NOT EXISTS idx_knowledge_subject_entity ON knowledge(subject_entity_id)").run();
    d.prepare("CREATE INDEX IF NOT EXISTS idx_knowledge_object_entity ON knowledge(object_entity_id)").run();
    // Access tracking on memories
    addCol('memories', 'last_accessed', 'TEXT');
    addCol('memories', 'access_count', 'INTEGER DEFAULT 0');
    // Dedup group on memories
    addCol('memories', 'dedup_group', 'TEXT');
    d.prepare("CREATE INDEX IF NOT EXISTS idx_memories_dedup ON memories(dedup_group)").run();
    // Enhanced eval columns on eval_benchmark_runs
    addCol('eval_benchmark_runs', 'cost_dollars', 'REAL');
    addCol('eval_benchmark_runs', 'tests_before', 'INTEGER');
    addCol('eval_benchmark_runs', 'tests_after', 'INTEGER');
    addCol('eval_benchmark_runs', 'total_tests', 'INTEGER');
    addCol('eval_benchmark_runs', 'dimensions_json', 'TEXT');
    addCol('eval_benchmark_runs', 'model_metadata_json', 'TEXT');
    addCol('eval_benchmark_runs', 'input_tokens', 'INTEGER');
    addCol('eval_benchmark_runs', 'output_tokens', 'INTEGER');
    addCol('eval_benchmark_runs', 'gen_tok_per_sec', 'REAL');
    // Token tracking on shadow_results
    addCol('shadow_results', 'input_tokens', 'INTEGER');
    addCol('shadow_results', 'output_tokens', 'INTEGER');
    addCol('shadow_results', 'gen_tok_per_sec', 'REAL');
    // Eval regression alerts table
    d.prepare(`
      CREATE TABLE IF NOT EXISTS eval_regression_alerts (
        id TEXT PRIMARY KEY,
        benchmark_id TEXT NOT NULL,
        model TEXT NOT NULL,
        provider TEXT,
        baseline_avg REAL,
        current_score REAL,
        drop_pct REAL,
        resolved INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `).run();
    // Eval diagnostics table
    d.prepare(`
      CREATE TABLE IF NOT EXISTS eval_diagnostics (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        benchmark_id TEXT,
        failing_dimension TEXT,
        score REAL,
        root_cause TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `).run();
  },
  // Migration 2: replace stringly-typed `prompt_template.startsWith('INTERNAL_SKILL:')`
  // discriminator with a proper schema column. Adds `skills.execution`
  // ('agent' | 'script') and backfills based on the legacy marker. Old
  // INTERNAL_SKILL: prompt_template values are preserved for back-compat;
  // skill-planner now prefers skill.execution as the discriminator.
  //
  // ALTER TABLE ADD COLUMN must NOT carry a DEFAULT clause when we rely on
  // `execution IS NULL` to detect un-backfilled rows. SQLite stamps every
  // existing row with the default at ALTER time, which makes the IS NULL
  // backfill no-op against existing data. We add the column without a
  // default (existing rows get NULL), backfill from prompt_template, then
  // default the rest to 'agent'. Fresh installs still get DEFAULT 'agent'
  // via the CREATE TABLE statement above (different code path).
  2: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('skills', 'execution', 'TEXT');
    // Backfill existing rows.
    d.prepare(
      "UPDATE skills SET execution = 'script' WHERE execution IS NULL AND prompt_template LIKE 'INTERNAL_SKILL:%'"
    ).run();
    d.prepare(
      "UPDATE skills SET execution = 'agent' WHERE execution IS NULL"
    ).run();
  },
  // Migration 3: persistent scheduler job state for restart catch-up.
  // Stores per-job lastRunAt, nextEligibleAt, consecutiveErrors, lastError.
  // Lets the scheduler hydrate state on register and run missed jobs on
  // boot. Borrowed from OpenClaw's cron store
  // (src/cron/service/store.ts + src/cron/service/timer.ts:runMissedJobs).
  3: (d) => {
    d.prepare(`
      CREATE TABLE IF NOT EXISTS scheduler_job_state (
        job_name TEXT PRIMARY KEY,
        last_run_at INTEGER,
        last_finished_at INTEGER,
        next_eligible_at INTEGER,
        consecutive_errors INTEGER DEFAULT 0,
        last_error TEXT,
        run_count INTEGER DEFAULT 0,
        error_count INTEGER DEFAULT 0,
        updated_at TEXT DEFAULT (datetime('now'))
      )
    `).run();
    d.prepare(
      "CREATE INDEX IF NOT EXISTS idx_scheduler_job_state_next_eligible ON scheduler_job_state(next_eligible_at)"
    ).run();
  },
  // Migration 4: skill execution observability columns.
  // Adds `model` (which model was used) and `decision_reason` (why this run was attempted).
  // Borrowed from OpenClaw's
  // applyHarnessResultClassification (selection.ts:271) which tags every
  // result with `agentHarnessId` + classification. Memda's analog: tag
  // every skill execution with the model used and the dispatcher's reason.
  4: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('skill_executions', 'model', 'TEXT');
    addCol('skill_executions', 'decision_reason', 'TEXT');
  },
  // Migration 5: distinguish "auto-disabled by failure" from "user-disabled".
  // Adds `skills.auto_disabled_at` (TEXT, nullable). When the dispatch loop
  // disables a skill after N consecutive failures, it stamps this column;
  // re-enabling via the UI must also clear it. Lets the dispatcher decision
  // function emit `auto_disabled` as a distinct reason from `disabled`.
  5: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('skills', 'auto_disabled_at', 'TEXT');
    addCol('skills', 'auto_disabled_reason', 'TEXT');
  },
  // Migration 6: per-skill auth profiles.
  // Borrowed shape from OpenClaw's per-cron-job authProfileId override.
  // Memda's adaptation: a named auth profile points to a kv_store key
  // that holds the actual credential. Skills can declare auth_profile
  // in SKILL.md frontmatter (or in their DB row) to override the global
  // default profile.
  //
  // Default profile (named 'default') is auto-created at boot by
  // packages/agent/auth/profiles.js — wraps the existing global env-var/kv tokens.
  // Existing skills (auth_profile_id NULL) continue using the default.
  6: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    d.prepare(`
      CREATE TABLE IF NOT EXISTS auth_profiles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        credentials_kv_key TEXT NOT NULL,
        metadata TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT
      )
    `).run();
    d.prepare(
      "CREATE INDEX IF NOT EXISTS idx_auth_profiles_type ON auth_profiles(type)"
    ).run();
    addCol('skills', 'auth_profile_id', 'TEXT');
  },
  // Migration 7: chat attachments. Stores a JSON array of attachment
  // descriptors (one per persisted file) alongside the chat message row.
  // Actual blob bytes live on disk under <data-dir>/chat-attachments/<id>/
  // (see packages/agent/chat/attachment-storage.js); the DB only records the path
  // + mediaType + byteSize so history queries stay fast and the SQLite
  // file stays small.
  7: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('chat_messages', 'attachments', 'TEXT'); // JSON, nullable
  },
  // Per-provider auth method ('api_key' | 'claude_cli' | 'oauth_proxy' |
  // 'codex_cli' | 'gemini_cli' | any plugin-registered method). Existing rows
  // backfill to 'api_key' — what every prior column-less row implicitly was.
  8: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('model_providers', 'auth_method', "TEXT DEFAULT 'api_key'");
    d.prepare("UPDATE model_providers SET auth_method = 'api_key' WHERE auth_method IS NULL").run();
  },
  9: (d) => {
    d.prepare(`
      CREATE TABLE IF NOT EXISTS agent_runner_evaluations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        runner_id TEXT NOT NULL,
        provider_type TEXT,
        model_id TEXT,
        task_type TEXT NOT NULL,
        phase TEXT,
        quality_score REAL,
        latency_ms INTEGER,
        tests_passed INTEGER,
        review_verdict TEXT,
        retries INTEGER DEFAULT 0,
        files_changed INTEGER DEFAULT 0,
        cost_estimate REAL,
        was_selected INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      )
    `).run();
    d.prepare("CREATE INDEX IF NOT EXISTS idx_agent_runner_eval_runner ON agent_runner_evaluations(runner_id, task_type)").run();
    d.prepare("CREATE INDEX IF NOT EXISTS idx_agent_runner_eval_created ON agent_runner_evaluations(created_at)").run();
  },
  10: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('eval_benchmark_runs', 'sample_id', 'TEXT');
    addCol('eval_benchmark_runs', 'dataset_version', 'TEXT');
    addCol('eval_benchmark_runs', 'dataset_hash', 'TEXT');
    addCol('eval_benchmark_runs', 'prompt_hash', 'TEXT');
    addCol('eval_benchmark_runs', 'system_prompt_hash', 'TEXT');
    addCol('eval_benchmark_runs', 'repo_sha', 'TEXT');
    addCol('eval_benchmark_runs', 'scorer_version', 'TEXT');
    addCol('eval_benchmark_runs', 'evaluator_version', 'TEXT');
    addCol('eval_benchmark_runs', 'scoring_method', 'TEXT');
    addCol('eval_benchmark_runs', 'run_config_json', 'TEXT');
    addCol('eval_benchmark_runs', 'eval_manifest_json', 'TEXT');
    addCol('eval_benchmark_runs', 'artifact_path', 'TEXT');
    addCol('eval_benchmark_runs', 'model_snapshot', 'TEXT');
    addCol('eval_benchmark_runs', 'temperature', 'REAL');
    addCol('eval_benchmark_runs', 'seed', 'TEXT');
    addCol('eval_benchmark_runs', 'trusted', 'INTEGER DEFAULT 0');
    d.prepare("CREATE INDEX IF NOT EXISTS idx_eval_bench_trusted ON eval_benchmark_runs(trusted, provider, model)").run();
    d.prepare("CREATE INDEX IF NOT EXISTS idx_eval_bench_dataset ON eval_benchmark_runs(suite, dataset_version)").run();
  },
  11: (d) => {
    backfillDefaultBenchmarkProvidersForDb(d);
  },
  12: (d) => {
    backfillOllamaCodingModelCapabilitiesForDb(d);
  },
  13: (d) => {
    pruneUnsupportedCloudModelRegistryRowsForDb(d);
  },
  14: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS channel_message_events (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        conversation_id TEXT NOT NULL,
        thread_id TEXT,
        message_id TEXT NOT NULL,
        direction TEXT NOT NULL,
        origin TEXT,
        source TEXT,
        delivery_id TEXT,
        status TEXT DEFAULT 'claimed',
        payload_hash TEXT,
        metadata TEXT,
        error TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_message_events_lookup
        ON channel_message_events(channel, account_id, conversation_id, message_id);
      CREATE INDEX IF NOT EXISTS idx_channel_message_events_thread
        ON channel_message_events(channel, account_id, conversation_id, thread_id);
      CREATE INDEX IF NOT EXISTS idx_channel_message_events_updated
        ON channel_message_events(updated_at);
      CREATE INDEX IF NOT EXISTS idx_channel_message_events_delivery
        ON channel_message_events(delivery_id);
    `);
  },
  15: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('model_registry', 'source', "TEXT DEFAULT 'catalog'");
    addCol('model_registry', 'verification_status', "TEXT DEFAULT 'verified'");
    addCol('model_registry', 'last_seen_at', 'TEXT');
    addCol('model_registry', 'gateway_type', 'TEXT');
    d.prepare("UPDATE model_registry SET source = 'catalog' WHERE source IS NULL OR source = ''").run();
    d.prepare("UPDATE model_registry SET verification_status = 'verified' WHERE verification_status IS NULL OR verification_status = ''").run();
  },
  16: (d) => {
    // Daily question digest: track when a question was delivered so it isn't re-asked every
    // day (the digest is once/day and includes only not-yet-delivered pending questions).
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('pending_questions', 'digest_delivered_at', 'TEXT');
    d.prepare('CREATE INDEX IF NOT EXISTS idx_questions_digest ON pending_questions(status, digest_delivered_at)').run();
  },
  17: (d) => {
    ensureModelUsageLedgerMigration17Schema(d);
  },
  18: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('chat_branches', 'updated_at_ms', 'INTEGER NOT NULL DEFAULT 0');
  },
  19: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS chat_branch_events (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL DEFAULT '{}',
        created_at_ms INTEGER NOT NULL DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_chat_branch_events_session
        ON chat_branch_events(session_id, seq);
      CREATE INDEX IF NOT EXISTS idx_chat_branch_events_type
        ON chat_branch_events(session_id, type, seq);

      CREATE TABLE IF NOT EXISTS chat_branch_state (
        session_id TEXT PRIMARY KEY,
        state TEXT NOT NULL DEFAULT '{}',
        updated_at_ms INTEGER NOT NULL DEFAULT 0
      );
    `);
  },
  20: (d) => {
    // Durable parentUuid tree for the default chat: each message records the id of
    // its parent message so the conversation is a branchable tree (the same model the
    // session view uses), replacing the index-keyed branch blob. NULL = a root prompt.
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('chat_messages', 'parent_uuid', 'TEXT');
  },
  21: (d) => {
    // Retire the index-blob branch persistence: the default chat is now a durable
    // parentUuid tree (chat_messages.parent_uuid) and the only mutable branch state is
    // the head-leaf KV memda_session_head:<sid>. Drop the unused blob/event tables.
    // (Data is reconstructable from chat_messages; the head KV survives.)
    d.exec(`
      DROP TABLE IF EXISTS chat_branch_state;
      DROP TABLE IF EXISTS chat_branch_events;
    `);
  },
  22: (d) => {
    // Backfill parent_uuid for EXISTING chat_messages so an upgrading user's history
    // renders as a tree instead of a pile of roots. The pre-tree default chat persisted
    // only the ACTIVE path to chat_messages (it cleared + reinserted on edit; alternate
    // branches lived in the now-dropped blob), so chaining each session's rows in
    // insertion order exactly reproduces the user's current linear thread. Idempotent:
    // only fills NULLs, and the first row of each session legitimately stays NULL (root).
    backfillChatMessageParents(d);
  },
  23: (d) => {
    // Corrective re-derive: an early build backfilled parent_uuid in rowid (insertion)
    // order, which disagrees with the chat's (created_at, id) display order for same-second
    // imported rows and produced spurious branch pagers. Re-chain every row in display
    // order. Safe: at the tree rollout boundary the chat is still purely linear (no genuine
    // edit-resend siblings yet), and migrations run once so post-rollout branches are never
    // touched. A no-op for a DB whose migration 22 already used the correct order.
    backfillChatMessageParents(d, { overwrite: true });
  },
  24: (d) => {
    // Durable text parts for Memda chat turns. Tool/reasoning trajectory remains
    // transient (or in the explicitly separate artifact store), never in SQLite.
    d.exec(`
      CREATE TABLE IF NOT EXISTS chat_message_parts (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        message_id TEXT,
        parent_message_id TEXT,
        turn_id TEXT,
        role TEXT,
        part_type TEXT NOT NULL,
        ordinal INTEGER NOT NULL DEFAULT 0,
        content TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY(message_id) REFERENCES chat_messages(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_chat_message_parts_session
        ON chat_message_parts(session_id, created_at, ordinal);
      CREATE INDEX IF NOT EXISTS idx_chat_message_parts_message
        ON chat_message_parts(message_id, ordinal, created_at);
      CREATE INDEX IF NOT EXISTS idx_chat_message_parts_type
        ON chat_message_parts(part_type, created_at);
    `);
  },
  25: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS model_routing_policies (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'smart',
        cli_tail_enabled INTEGER NOT NULL DEFAULT 1,
        finalization_fallback_enabled INTEGER NOT NULL DEFAULT 1,
        generated_refresh_interval_ms INTEGER,
        last_generated_at TEXT,
        last_effective_at TEXT,
        last_error TEXT,
        stale_reason TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS model_routing_policy_routes (
        policy_id TEXT NOT NULL REFERENCES model_routing_policies(id) ON DELETE CASCADE,
        source TEXT NOT NULL,
        route_order INTEGER NOT NULL,
        provider_id TEXT,
        provider_type TEXT NOT NULL,
        runtime_type TEXT,
        provider_name TEXT,
        label TEXT,
        model_registry_id TEXT,
        model_id TEXT,
        role TEXT,
        candidate_source TEXT,
        connection_kind TEXT,
        route_policy TEXT,
        runtime_access TEXT,
        health_status TEXT,
        health_json TEXT,
        reason TEXT,
        score REAL,
        enabled INTEGER NOT NULL DEFAULT 1,
        generated_at TEXT,
        updated_at TEXT DEFAULT (datetime('now')),
        metadata_json TEXT,
        PRIMARY KEY(policy_id, source, route_order)
      );
      CREATE INDEX IF NOT EXISTS idx_model_routing_policy_routes_lookup
        ON model_routing_policy_routes(policy_id, source, enabled, route_order);
      CREATE INDEX IF NOT EXISTS idx_model_routing_policy_routes_provider
        ON model_routing_policy_routes(provider_type, model_id);
    `);
  },
  26: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS runtime_work_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        lane INTEGER NOT NULL DEFAULT 2,
        priority INTEGER NOT NULL DEFAULT 5,
        state TEXT NOT NULL DEFAULT 'pending',
        payload_json TEXT NOT NULL DEFAULT '{}',
        cursor_json TEXT NOT NULL DEFAULT '{}',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        not_before INTEGER,
        lease_owner TEXT,
        lease_expires_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_runtime_work_items_ready
        ON runtime_work_items(state, lane, priority, not_before, created_at);
      CREATE INDEX IF NOT EXISTS idx_runtime_work_items_kind
        ON runtime_work_items(kind, state, updated_at);
      CREATE INDEX IF NOT EXISTS idx_runtime_work_items_lease
        ON runtime_work_items(lease_expires_at);
    `);
  },
  27: (d) => {
    // Canonical Slack identity support:
    //  - slack_conversation_aliases: maps a user id (U…) to its 1:1 DM channel (D…)
    //    so one conversation has exactly one canonical id (kills U…/D… alias dups).
    //  - channel_outbound_locks: durable send-once backstop keyed by
    //    (channel, account, conversation, thread, content_hash) within a time window.
    d.exec(`
      CREATE TABLE IF NOT EXISTS slack_conversation_aliases (
        user_id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        updated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS channel_outbound_locks (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        conversation_id TEXT NOT NULL,
        thread_id TEXT NOT NULL DEFAULT '',
        content_hash TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_channel_outbound_locks_updated
        ON channel_outbound_locks(updated_at);
    `);
  },
  // Migration 28: skill self-heal (half-open circuit breaker). Adds the two
  // columns the dispatcher needs to schedule recovery probes for an
  // auto-disabled skill:
  //   - auto_disabled_attempts: how many recovery probes have been tried
  //   - last_probe_at: anchor for the next probe's backoff
  // Also retires the macOS-only `google-calendar` skill in favour of the
  // cross-platform `gws-workspace` (whose SKILL.md says it supersedes it).
  // The retire marks it reason='deprecated' with auto_disabled_at = NULL so
  // the half-open prober deliberately NEVER resurrects it — yet leaves the
  // bundled dir in place because listening/calendar.js still reuses its
  // compiled cal-reader binary.
  28: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('skills', 'auto_disabled_attempts', 'INTEGER DEFAULT 0');
    addCol('skills', 'last_probe_at', 'TEXT');
    try {
      d.prepare(
        `UPDATE skills
            SET enabled = 0,
                auto_disabled_reason = 'deprecated',
                auto_disabled_at = NULL,
                auto_disabled_attempts = 0,
                last_probe_at = NULL
          WHERE name = 'google-calendar'`
      ).run();
    } catch (_) { /* expected: row may not exist on a fresh install */ }
  },
  29: (d) => {
    // Inbound-claim lease semantics: a claim is a bounded lease, not a permanent
    // tombstone. `attempts` lets stuck 'claimed' rows (subprocess killed mid-reply)
    // and 'failed' rows be re-claimed a bounded number of times instead of
    // silently dropping the message until the 7-day prune.
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('channel_message_events', 'attempts', 'INTEGER DEFAULT 0');
  },
  30: (d) => {
    createTaskLedgerTables(d);
  },
  31: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('model_registry', 'cost_per_1m_cache_read', 'REAL');
    addCol('model_registry', 'cost_per_1m_cache_write', 'REAL');
  },
  32: (d) => {
    ensureMemorySourceUniqueIndex(d);
  },
  33: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS routing_workflows (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT DEFAULT '', summary TEXT NOT NULL,
        example_prompts_json TEXT DEFAULT '[]', negative_hints_json TEXT DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1,
        auto_match INTEGER NOT NULL DEFAULT 1, match_threshold REAL DEFAULT 0.62,
        default_policy_json TEXT DEFAULT '{}', default_effort TEXT DEFAULT NULL,
        source TEXT DEFAULT 'user', created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS routing_workflow_nodes (
        workflow_id TEXT NOT NULL REFERENCES routing_workflows(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL, node_order INTEGER NOT NULL, name TEXT NOT NULL, phase TEXT DEFAULT '',
        instruction TEXT DEFAULT '', runner TEXT DEFAULT 'memda', tool_mode TEXT DEFAULT 'build',
        model_policy_json TEXT DEFAULT '{"type":"inherit"}', effort TEXT DEFAULT NULL,
        gate TEXT DEFAULT 'auto', max_attempts INTEGER DEFAULT 2, enabled INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (workflow_id, node_id)
      );
      CREATE TABLE IF NOT EXISTS routing_workflow_runs (
        run_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_version INTEGER NOT NULL,
        session_id TEXT DEFAULT '', trigger TEXT DEFAULT 'auto', match_source TEXT DEFAULT '',
        match_confidence REAL DEFAULT 0, prompt_excerpt TEXT DEFAULT '',
        status TEXT DEFAULT 'running', current_node TEXT DEFAULT '', started_at TEXT, finished_at TEXT,
        total_cost_usd REAL DEFAULT 0, total_tokens INTEGER DEFAULT 0, metadata_json TEXT DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_wf_runs_wf ON routing_workflow_runs(workflow_id, started_at);
      CREATE TABLE IF NOT EXISTS routing_workflow_node_runs (
        run_id TEXT NOT NULL REFERENCES routing_workflow_runs(run_id) ON DELETE CASCADE,
        node_id TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, policy_type TEXT DEFAULT '',
        provider_id TEXT DEFAULT '', model_id TEXT DEFAULT '', reasoning_effort TEXT DEFAULT '',
        runner TEXT DEFAULT '', propensity REAL DEFAULT 1, arm_role TEXT DEFAULT 'champion',
        status TEXT DEFAULT 'running', verdict TEXT DEFAULT '', quality_score REAL, human_rating INTEGER,
        latency_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL,
        retries INTEGER DEFAULT 0, error_type TEXT DEFAULT '', started_at TEXT, finished_at TEXT,
        output_digest TEXT DEFAULT '', scoring_method TEXT DEFAULT '',
        PRIMARY KEY (run_id, node_id, attempt, arm_role)
      );
      CREATE INDEX IF NOT EXISTS idx_wf_node_runs_key
        ON routing_workflow_node_runs(node_id, model_id, reasoning_effort, finished_at);
      CREATE TABLE IF NOT EXISTS routing_signal_events (
        id TEXT PRIMARY KEY, session_id TEXT DEFAULT '', workflow_id TEXT DEFAULT '',
        workflow_run_id TEXT DEFAULT '', node_id TEXT DEFAULT '', provider_id TEXT DEFAULT '',
        model_id TEXT DEFAULT '', reasoning_effort TEXT DEFAULT '', signal_type TEXT NOT NULL,
        value REAL NOT NULL DEFAULT 0, source TEXT DEFAULT '', metadata_json TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(source, workflow_run_id, node_id, signal_type)
      );
      CREATE TABLE IF NOT EXISTS routing_workflow_matches (
        id TEXT PRIMARY KEY, prompt_hash TEXT NOT NULL, workflow_id TEXT DEFAULT '', source TEXT DEFAULT '',
        confidence REAL DEFAULT 0, decision TEXT DEFAULT 'none', metadata_json TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS routing_workflow_suggestions (
        id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, node_id TEXT DEFAULT '', kind TEXT NOT NULL,
        status TEXT DEFAULT 'pending', title TEXT NOT NULL, rationale TEXT DEFAULT '',
        patch_json TEXT NOT NULL DEFAULT '{}', prior_json TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('model_usage_ledger', 'workflow_id', 'TEXT');
    addCol('model_usage_ledger', 'workflow_run_id', 'TEXT');
    addCol('model_usage_ledger', 'workflow_node_id', 'TEXT');
    addCol('model_usage_ledger', 'reasoning_effort', 'TEXT');
  },
  34: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('chat_messages', 'session_seq', 'INTEGER');
    d.exec(`
      WITH ordered AS (
        SELECT rowid AS rid, ROW_NUMBER() OVER (PARTITION BY session_id ORDER BY rowid) AS seq
        FROM chat_messages
      )
      UPDATE chat_messages
      SET session_seq = (SELECT seq FROM ordered WHERE ordered.rid = chat_messages.rowid)
      WHERE session_seq IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_session_seq
        ON chat_messages(session_id, session_seq) WHERE session_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS conversation_sessions (
        id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', parent_session_id TEXT,
        forked_from_turn_id TEXT, fork_mode TEXT NOT NULL DEFAULT 'conversation_only',
        worktree_path TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_sessions_parent
        ON conversation_sessions(parent_session_id, created_at);
      CREATE TABLE IF NOT EXISTS conversation_turns (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        turn_seq INTEGER NOT NULL, prompt TEXT NOT NULL, attachments_json TEXT NOT NULL DEFAULT '[]',
        deleted_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE(session_id, turn_seq)
      );
      CREATE TABLE IF NOT EXISTS conversation_context_snapshots (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE, attempt_id TEXT NOT NULL,
        messages_json TEXT NOT NULL, token_count INTEGER, context_window INTEGER,
        context_generation INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS conversation_attempts (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE, attempt_no INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'running', provider TEXT, model_id TEXT, response TEXT, error TEXT,
        context_snapshot_id TEXT, deleted_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        completed_at TEXT, UNIQUE(turn_id, attempt_no)
      );
      CREATE TABLE IF NOT EXISTS conversation_events (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        session_seq INTEGER NOT NULL, event_type TEXT NOT NULL, entity_type TEXT, entity_id TEXT,
        source_key TEXT, payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(session_id, session_seq), UNIQUE(session_id, source_key)
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_events_entity
        ON conversation_events(session_id, entity_type, entity_id, session_seq);
    `);
    const sessions = d.prepare(
      `SELECT DISTINCT session_id FROM chat_messages WHERE session_id IS NOT NULL AND session_id <> ''`
    ).all();
    for (const { session_id: sessionId } of sessions) {
      d.prepare(`INSERT OR IGNORE INTO conversation_sessions (id, title) VALUES (?, ?)`)
        .run(sessionId, 'Imported conversation');
      const rows = d.prepare(
        'SELECT * FROM chat_messages WHERE session_id = ? ORDER BY session_seq, rowid'
      ).all(sessionId);
      let turnId = null;
      let turnSeq = 0;
      let attemptNo = 0;
      let eventSeq = 0;
      for (const row of rows) {
        if (row.role === 'user') {
          turnSeq += 1;
          attemptNo = 0;
          turnId = `legacy-turn:${row.id}`;
          d.prepare(`INSERT OR IGNORE INTO conversation_turns
            (id, session_id, turn_seq, prompt, attachments_json) VALUES (?, ?, ?, ?, ?)`)
            .run(turnId, sessionId, turnSeq, row.content || '', row.attachments || '[]');
          eventSeq += 1;
          d.prepare(`INSERT OR IGNORE INTO conversation_events
            (id, session_id, session_seq, event_type, entity_type, entity_id, source_key, payload_json)
            VALUES (?, ?, ?, 'turn_imported', 'turn', ?, ?, ?)`)
            .run(uuidv4(), sessionId, eventSeq, turnId, `chat-message:${row.id}`, JSON.stringify({ legacy: true }));
        } else if (row.role === 'assistant' && turnId) {
          attemptNo += 1;
          const attemptId = `legacy-attempt:${row.id}`;
          d.prepare(`INSERT OR IGNORE INTO conversation_attempts
            (id, session_id, turn_id, attempt_no, status, provider, model_id, response, completed_at)
            VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, ?)`)
            .run(attemptId, sessionId, turnId, attemptNo, row.model_provider || null,
              row.model_id || null, row.content || '', row.created_at || null);
          eventSeq += 1;
          d.prepare(`INSERT OR IGNORE INTO conversation_events
            (id, session_id, session_seq, event_type, entity_type, entity_id, source_key, payload_json)
            VALUES (?, ?, ?, 'attempt_imported', 'attempt', ?, ?, ?)`)
            .run(uuidv4(), sessionId, eventSeq, attemptId, `chat-message:${row.id}`, JSON.stringify({ legacy: true }));
        }
      }
    }
  },
  35: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('routing_workflows', 'shadow_budget_usd', 'REAL DEFAULT 0');
    addCol('routing_workflow_nodes', 'delivery', "TEXT DEFAULT ''");
    addCol('routing_workflow_runs', 'waiting_for', "TEXT DEFAULT ''");
    addCol('routing_workflow_runs', 'delivery_status', "TEXT DEFAULT ''");
    addCol('routing_workflow_runs', 'commit_hash', "TEXT DEFAULT ''");
    addCol('routing_workflow_node_runs', 'generation_ms', 'INTEGER');
    addCol('routing_workflow_node_runs', 'cost_source', "TEXT DEFAULT ''");
    d.exec(`
      CREATE TABLE IF NOT EXISTS routing_workflow_decisions (
        id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT DEFAULT '',
        decision_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        prompt TEXT DEFAULT '', choice TEXT DEFAULT '', metadata_json TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now')), decided_at TEXT DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_wf_decisions_run
        ON routing_workflow_decisions(run_id, status, created_at);
      CREATE TABLE IF NOT EXISTS routing_workflow_session_consent (
        session_id TEXT NOT NULL, workflow_id TEXT NOT NULL,
        choice TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (session_id, workflow_id)
      );
      CREATE TABLE IF NOT EXISTS routing_workflow_suggestion_events (
        id TEXT PRIMARY KEY, suggestion_id TEXT NOT NULL, workflow_id TEXT NOT NULL,
        node_id TEXT DEFAULT '', action TEXT NOT NULL, actor TEXT DEFAULT 'user',
        before_json TEXT DEFAULT '{}', after_json TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_wf_suggestion_events
        ON routing_workflow_suggestion_events(suggestion_id, created_at);
      UPDATE routing_workflow_nodes
        SET delivery='tl-commit-main', gate='auto'
        WHERE workflow_id IN ('wf_coding-design-first','wf_coding-quick-fix') AND node_id='deliver';
    `);
  },
  36: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('conversation_turns', 'parent_turn_id', 'TEXT');
    addCol('conversation_turns', 'edit_of_turn_id', 'TEXT');
    addCol('conversation_turns', 'retry_of_turn_id', 'TEXT');
    addCol('conversation_turns', 'source_message_id', 'TEXT');
    addCol('conversation_attempts', 'source_message_id', 'TEXT');
    addCol('conversation_context_snapshots', 'head_uuid', 'TEXT');
    addCol('conversation_context_snapshots', 'active_path_leaf_count', 'INTEGER');
    d.exec(`
      WITH ordered AS (
        SELECT id, LAG(id) OVER (PARTITION BY session_id ORDER BY turn_seq) AS parent_id
        FROM conversation_turns
      )
      UPDATE conversation_turns
         SET parent_turn_id = (SELECT parent_id FROM ordered WHERE ordered.id = conversation_turns.id)
       WHERE parent_turn_id IS NULL;
      UPDATE conversation_turns
         SET source_message_id = (
           SELECT substr(e.source_key, length('chat-message:') + 1)
             FROM conversation_events e
            WHERE e.session_id = conversation_turns.session_id
              AND e.entity_type = 'turn' AND e.entity_id = conversation_turns.id
              AND e.source_key LIKE 'chat-message:%'
            ORDER BY e.session_seq LIMIT 1
         )
       WHERE source_message_id IS NULL;
      UPDATE conversation_attempts
         SET source_message_id = (
           SELECT substr(e.source_key, length('chat-message:') + 1)
             FROM conversation_events e
            WHERE e.session_id = conversation_attempts.session_id
              AND e.entity_type = 'attempt' AND e.entity_id = conversation_attempts.id
              AND e.source_key LIKE 'chat-message:%'
            ORDER BY e.session_seq LIMIT 1
         )
       WHERE source_message_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_conversation_turns_parent
        ON conversation_turns(session_id, parent_turn_id);
      CREATE INDEX IF NOT EXISTS idx_conversation_turns_source
        ON conversation_turns(session_id, source_message_id);
      CREATE INDEX IF NOT EXISTS idx_conversation_attempts_source
        ON conversation_attempts(session_id, source_message_id);
    `);
  },
  37: (d) => {
    try { d.prepare('SELECT bandit_cost_lambda FROM routing_workflows LIMIT 0').run(); } catch (_) {
      d.prepare('ALTER TABLE routing_workflows ADD COLUMN bandit_cost_lambda REAL DEFAULT 0').run();
    }
    d.exec(`
      CREATE TABLE IF NOT EXISTS routing_workflow_bandit_events (
        id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, node_id TEXT NOT NULL,
        action TEXT NOT NULL, reason TEXT DEFAULT '', before_json TEXT DEFAULT '{}',
        after_json TEXT DEFAULT '{}', metrics_json TEXT DEFAULT '{}',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_wf_bandit_events
        ON routing_workflow_bandit_events(workflow_id, node_id, created_at);
      CREATE TABLE IF NOT EXISTS routing_workflow_launch_state (
        workflow_id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'suggest',
        accepted INTEGER NOT NULL DEFAULT 0, dismissed INTEGER NOT NULL DEFAULT 0,
        min_observations INTEGER NOT NULL DEFAULT 20, precision_threshold REAL NOT NULL DEFAULT 0.9,
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS routing_workflow_launch_events (
        id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('accepted','dismissed')),
        source TEXT NOT NULL DEFAULT 'unknown',
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_wf_launch_events
        ON routing_workflow_launch_events(workflow_id, created_at);
    `);
  },
  38: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS routing_workflow_bandit_readiness (
        workflow_id TEXT PRIMARY KEY,
        phase_b_started_at TEXT NOT NULL DEFAULT '',
        propensity_verified INTEGER NOT NULL DEFAULT 0,
        implicit_signals_verified INTEGER NOT NULL DEFAULT 0,
        ips_sanity_checked INTEGER NOT NULL DEFAULT 0,
        reviewed_by TEXT NOT NULL DEFAULT '',
        reviewed_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
  },
  39: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('conversation_turns', 'erased_at', 'TEXT');
    addCol('conversation_attempts', 'erased_at', 'TEXT');
  },
  40: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('conversation_sessions', 'context_generation', 'INTEGER NOT NULL DEFAULT 1');
    addCol('conversation_turns', 'origin_turn_id', 'TEXT');
    addCol('conversation_attempts', 'origin_attempt_id', 'TEXT');
    addCol('conversation_context_snapshots', 'token_source', 'TEXT');
    addCol('conversation_context_snapshots', 'model_registry_id', 'TEXT');
    addCol('conversation_context_snapshots', 'provider_request_ref', 'TEXT');
    d.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_turns_session_seq
        ON conversation_turns(session_id, turn_seq);
      CREATE INDEX IF NOT EXISTS idx_conversation_turns_origin
        ON conversation_turns(origin_turn_id);
      CREATE INDEX IF NOT EXISTS idx_conversation_attempts_origin
        ON conversation_attempts(origin_attempt_id);
      CREATE TABLE IF NOT EXISTS conversation_context_generations (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        reason TEXT NOT NULL DEFAULT 'initial',
        summary TEXT NOT NULL DEFAULT '',
        messages_json TEXT NOT NULL DEFAULT '[]',
        token_count INTEGER,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(session_id, generation)
      );
    `);
    // Historically messages_json could be absent here (migration 52 used to
    // scrub it on fresh databases; that fresh-only branch is gone as of the
    // baseline unification, but old on-disk
    // databases that already ran the scrub predate this change). Detect the
    // live column set so the backfill INSERT never references a column that
    // isn't there.
    const genCols = new Set(
      d.prepare('PRAGMA table_info(conversation_context_generations)').all().map((r) => r.name)
    );
    if (genCols.has('messages_json')) {
      d.prepare(`
        INSERT OR IGNORE INTO conversation_context_generations
          (id, session_id, generation, reason, summary, messages_json, token_count, created_at)
        SELECT 'context-generation:' || id || ':1', id, 1, 'initial', '', '[]', 0, created_at
          FROM conversation_sessions
      `).run();
    } else {
      d.prepare(`
        INSERT OR IGNORE INTO conversation_context_generations
          (id, session_id, generation, reason, summary, token_count, created_at)
        SELECT 'context-generation:' || id || ':1', id, 1, 'initial', '', 0, created_at
          FROM conversation_sessions
      `).run();
    }
  },
  41: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS conversation_item_sources (
        session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        source_message_id TEXT NOT NULL,
        item_type TEXT NOT NULL CHECK(item_type IN ('turn', 'attempt')),
        item_id TEXT NOT NULL,
        source_role TEXT NOT NULL DEFAULT '',
        source_ordinal INTEGER NOT NULL,
        payload_hash TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (session_id, source_message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_conversation_item_sources_item
        ON conversation_item_sources(session_id, item_type, item_id, source_ordinal);
      CREATE TABLE IF NOT EXISTS conversation_materializations (
        session_id TEXT PRIMARY KEY REFERENCES conversation_sessions(id) ON DELETE CASCADE,
        source_kind TEXT NOT NULL,
        source_schema_version INTEGER NOT NULL,
        source_projection_epoch INTEGER NOT NULL,
        source_identity_digest TEXT NOT NULL,
        source_row_count INTEGER NOT NULL,
        source_prompt_count INTEGER NOT NULL,
        status TEXT NOT NULL,
        last_error_code TEXT NOT NULL DEFAULT '',
        materialized_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  },
  42: (d) => {
    // Rows written before source aliases existed still carry durable identity
    // either on the canonical row or in the append event. Enroll those exact
    // identities eagerly so every canonical item is addressable without first
    // paying the legacy materialization path. An empty payload_hash means
    // "identity backfilled, payload not yet verified"; the first full CTM
    // materialization verifies canonical content/ownership and upgrades it.
    d.exec(`
      INSERT OR IGNORE INTO conversation_item_sources
        (session_id, source_message_id, item_type, item_id, source_role, source_ordinal, payload_hash)
      SELECT session_id, source_message_id, 'turn', id, 'user',
             (turn_seq - 1) * 1000000, ''
        FROM conversation_turns
       WHERE source_message_id IS NOT NULL AND TRIM(source_message_id) <> '';

      INSERT OR IGNORE INTO conversation_item_sources
        (session_id, source_message_id, item_type, item_id, source_role, source_ordinal, payload_hash)
      SELECT a.session_id, a.source_message_id, 'attempt', a.id, 'assistant',
             (t.turn_seq - 1) * 1000000 + a.attempt_no, ''
        FROM conversation_attempts a
        JOIN conversation_turns t ON t.id = a.turn_id
       WHERE a.source_message_id IS NOT NULL AND TRIM(a.source_message_id) <> '';

      INSERT OR IGNORE INTO conversation_item_sources
        (session_id, source_message_id, item_type, item_id, source_role, source_ordinal, payload_hash)
      SELECT e.session_id, SUBSTR(e.source_key, 14), e.entity_type, e.entity_id,
             CASE e.entity_type WHEN 'turn' THEN 'user' ELSE 'assistant' END,
             CASE e.entity_type
               WHEN 'turn' THEN (t.turn_seq - 1) * 1000000
               ELSE (ta.turn_seq - 1) * 1000000 + a.attempt_no
             END,
             ''
        FROM conversation_events e
        LEFT JOIN conversation_turns t ON e.entity_type = 'turn' AND t.id = e.entity_id
        LEFT JOIN conversation_attempts a ON e.entity_type = 'attempt' AND a.id = e.entity_id
        LEFT JOIN conversation_turns ta ON ta.id = a.turn_id
       WHERE e.entity_type IN ('turn', 'attempt')
         AND e.source_key LIKE 'chat-message:%'
         AND LENGTH(e.source_key) > 13
         AND (t.id IS NOT NULL OR a.id IS NOT NULL);
    `);
  },
  // Body moved to brain/recall-hints-migration.js, with two changes — the
  // column probe is PRAGMA table_info instead of a swallowed SELECT, and the
  // backfill runs with memories_recall_hints_au dropped (see that module).
  43: migrateRecallHints,
  44: (d) => {
    d.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_session_summary
        ON memories(subject, timestamp DESC)
        WHERE archived_at IS NULL
          AND source IN ('memda-coding', 'memda-diary')
          AND memory_type IN ('coding_journal', 'coding_journal_segment', 'agent_diary');
    `);
  },
  45: (d) => {
    d.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_consolidation_cursor
        ON memories(timestamp ASC, id ASC)
        WHERE archived_at IS NULL
          AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
            OR (source IN ('claude-code-jsonl', 'codex-jsonl', 'memda-jsonl')
              AND memory_type IN ('coding_session_user_message', 'coding_session_assistant_message', 'coding_session_exchange')));
      CREATE INDEX IF NOT EXISTS idx_memories_daily_journal
        ON memories(timestamp ASC, id ASC)
        WHERE archived_at IS NULL AND source = 'memda-coding' AND memory_type = 'coding_journal';
    `);
  },
  46: (d) => {
    d.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_consolidation_ingested_cursor
        ON memories(ingested_at ASC, id ASC)
        WHERE archived_at IS NULL
          AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
            OR (source IN ('claude-code-jsonl', 'codex-jsonl', 'memda-jsonl')
              AND memory_type IN ('coding_session_user_message', 'coding_session_assistant_message', 'coding_session_exchange')));
      CREATE INDEX IF NOT EXISTS idx_memories_stale_unrecalled
        ON memories(COALESCE(last_accessed, timestamp) ASC, id ASC)
        WHERE archived_at IS NULL AND source = 'memda-coding' AND memory_type = 'coding_journal';
    `);
  },
  47: (d) => {
    try { d.prepare('SELECT consolidated_at FROM memories LIMIT 0').run(); } catch (_) {
      d.prepare('ALTER TABLE memories ADD COLUMN consolidated_at TEXT').run();
    }
    d.exec(`
      DROP INDEX IF EXISTS idx_memories_consolidation_ingested_cursor;
      CREATE INDEX IF NOT EXISTS idx_memories_consolidation_pending
        ON memories(ingested_at ASC, id ASC)
        WHERE archived_at IS NULL AND consolidated_at IS NULL
          AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
            OR (source IN ('claude-code-jsonl', 'codex-jsonl', 'memda-jsonl')
              AND memory_type IN ('coding_session_user_message', 'coding_session_assistant_message', 'coding_session_exchange')));
      CREATE INDEX IF NOT EXISTS idx_memories_project_summary
        ON memories(source_channel)
        WHERE archived_at IS NULL AND source = 'memda-consolidation' AND memory_type = 'project_memory_summary';
    `);
  },
  48: (d) => {
    d.exec(`
      DROP INDEX IF EXISTS idx_memories_consolidation_pending;
      CREATE INDEX idx_memories_consolidation_pending
        ON memories(ingested_at ASC, id ASC)
        WHERE archived_at IS NULL AND consolidated_at IS NULL
          AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
            OR (source = 'memda-diary' AND memory_type = 'agent_diary')
            OR (source IN ('claude-code-jsonl', 'codex-jsonl', 'memda-jsonl')
              AND memory_type IN ('coding_session_user_message', 'coding_session_assistant_message', 'coding_session_exchange')));
      DROP INDEX IF EXISTS idx_memories_stale_unrecalled;
      CREATE INDEX idx_memories_stale_unrecalled
        ON memories(COALESCE(last_accessed, timestamp) ASC, id ASC)
        WHERE archived_at IS NULL
          AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
            OR (source = 'memda-diary' AND memory_type = 'agent_diary'));
    `);
  },
  49: (d) => {
    require('../conversation/prompt-purge').ensurePromptPurgeSchema(d);
  },
  50: (d) => {
    require('../conversation/prompt-purge').ensurePromptPurgeSchema(d);
  },
  51: (d) => {
    const columns = new Set(
      d.prepare('PRAGMA table_info(skills)').all().map(row => row.name),
    );
    const addCol = (column, type) => {
      if (columns.has(column)) return;
      d.prepare(`ALTER TABLE skills ADD COLUMN ${column} ${type}`).run();
      columns.add(column);
    };
    addCol('archived_at', 'TEXT');
    addCol('archive_reason', 'TEXT');
    addCol('restore_enabled', 'INTEGER');
    healExecutionShapedSkillTriggers(d);
  },
  52: (d) => {
    const columnsFor = (table) => new Set(
      d.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name),
    );
    const addColumn = (table, definition) => {
      const name = String(definition).trim().split(/\s+/, 1)[0];
      if (columnsFor(table).has(name)) return;
      d.prepare(`ALTER TABLE ${table} ADD COLUMN ${definition}`).run();
    };
    // Historical schema scaffolding (attachments/tool_calls/payload_json etc.)
    // is kept on all databases until the separately gated inventory/backfill/
    // shadow/backup/purge workflow authorizes erasure — the
    // baseline unifies on this
    // (additive-only) upgraded shape rather than a fresh-only pruned one.
    for (const definition of [
      'generation INTEGER','reason TEXT','token_count INTEGER','through_turn_seq INTEGER',
      'materialized_turn_count INTEGER','materialized_attempt_count INTEGER',
      'materialized_event_count INTEGER','event_status TEXT','turn_seq_ref INTEGER',
      'parent_turn_id TEXT','edit_of_turn_id TEXT','retry_of_turn_id TEXT',
      'source_message_id TEXT','origin_turn_id TEXT','turn_id_ref TEXT','attempt_no INTEGER',
      'revert_event_id TEXT',"affected_turn_ids_json TEXT NOT NULL DEFAULT '[]'",
      "source_message_ids_json TEXT NOT NULL DEFAULT '[]'","replicas_json TEXT NOT NULL DEFAULT '[]'",
      'parent_session_id TEXT','forked_from_turn_id TEXT','permanent INTEGER',
    ]) addColumn('conversation_events', definition);
    d.exec(`CREATE INDEX IF NOT EXISTS idx_chat_message_parts_type
      ON chat_message_parts(part_type, created_at)`);
  },
  53: (d) => {
    // Harness identity + trial/provider-call/verdict-agreement columns on
    // eval_benchmark_runs, so a benchmark score can never be recorded (or
    // compared) without knowing which harness produced it.
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('eval_benchmark_runs', 'harness_id', 'TEXT');
    addCol('eval_benchmark_runs', 'harness_config_hash', 'TEXT');
    addCol('eval_benchmark_runs', 'harness_config_json', 'TEXT');
    addCol('eval_benchmark_runs', 'trial_index', 'INTEGER DEFAULT 0');
    addCol('eval_benchmark_runs', 'provider_calls', 'INTEGER');
    addCol('eval_benchmark_runs', 'verdict_diff_agreement', 'TEXT');
  },
  54: (d) => {
    // Deny-rule hygiene: a metadata slot on `knowledge` so prohibition
    // rules can carry the restricted host structurally instead of in free
    // prose destined for model context (see detectRuleHostHygiene above).
    // One-shot rewrite of pre-existing 'rule' rows that match the same
    // detection the write path now applies going forward. Idempotent: a row
    // whose object/predicate no longer contains a host (already migrated, or
    // never matched) is left alone on re-run.
    const columns = new Set(d.prepare('PRAGMA table_info(knowledge)').all().map((row) => row.name));
    if (!columns.has('metadata_json')) {
      d.prepare('ALTER TABLE knowledge ADD COLUMN metadata_json TEXT').run();
    }
    const rows = d.prepare(`SELECT id, category, subject, predicate, object, metadata_json FROM knowledge WHERE category = 'rule'`).all();
    const update = d.prepare('UPDATE knowledge SET subject = ?, predicate = ?, object = ?, metadata_json = ? WHERE id = ?');
    for (const row of rows) {
      const hygiene = detectRuleHostHygiene(row);
      if (!hygiene) continue;
      update.run(hygiene.subject, hygiene.predicate, hygiene.object, hygiene.metadataJson, row.id);
    }
  },
  55: (d) => {
    // Repair data corrupted by the pre-fix setProviderAuthMethod(type, method),
    // which stamped auth_method type-wide (UPDATE ... WHERE type=?) including
    // onto Portkey gateway route rows (openai-portkey-catalog-*, etc). A
    // gateway row's own Portkey markers (base URL / x-portkey-* headers) are
    // per-row truth and must never carry a CLI/OAuth auth_method — downstream
    // code resolves auth_method BEFORE those markers, so a mislabeled row was
    // being routed to the CLI client instead of the Portkey gateway. Idempotent:
    // rows already 'api_key' are left alone on re-run.
    const rows = d.prepare('SELECT id, base_url, custom_headers, auth_method FROM model_providers').all();
    const update = d.prepare("UPDATE model_providers SET auth_method = 'api_key', updated_at = datetime('now') WHERE id = ?");
    for (const row of rows) {
      if (row.auth_method !== 'api_key' && isPortkeyRouteRow(row)) {
        update.run(row.id);
      }
    }
  },
  56: (d) => {
    // Repair model_registry rows corrupted by the retired pricing-sync
    // bundled skill (replaced by model-facts-sync, which never writes route
    // rows): alias-suffixed model_ids (`@default`/`@latest`) left
    // behind alongside their canonical sibling (the worst one routed live
    // traffic to a 404 — for example a stale private catalog route),
    // plus rows with a NULL/blank source or verification_status that never
    // got backfilled by migration 15 (they post-date it). Single source of
    // truth is sweepModelRegistryAnomalies() — see its comment for the exact
    // deletion/repair rules. Idempotent: a second run finds nothing to do.
    sweepModelRegistryAnomalies(d);
  },
  // Migration 57: re-adds a dropped
  // conversation_context_snapshots.messages_json. The body is
  // ensureContextSnapshotMessagesJson() above (see its comment), which the boot
  // `ensures` list also runs. Additive + idempotent, so
  // rerunSafe:true is correct.
  57: (d) => ensureContextSnapshotMessagesJson(d),
  // Migration 58: the one-time destructive
  // RENAME/DROP rebuild of conversation_artifact_provenance's PK (3-col -> 7-col),
  // moved here from ensurePromptPurgeSchema (conversation/prompt-purge.js), which now
  // stays additive-only (CREATE IF NOT EXISTS + column probes) so it can run safely as
  // a runner `ensures` entry on every boot. This step is NOT rerunSafe — added to
  // NOT_RERUN_SAFE_MIGRATIONS below — a forced re-run must never re-execute a
  // RENAME+DROP+re-INSERT against live data (same class of hazard as 13/23/52).
  // Idempotent on its own terms too (PK-arity probe: length===3 or no-op), which is
  // what makes SKIPPING it on a forced re-run safe: the table is already in its target
  // shape by the time a forced re-run could reach this step again.
  58: (d) => {
    require('../conversation/prompt-purge').rebuildArtifactProvenancePkArity(d);
  },
  // Migration 59: additive failed-embedding counter; NULL is treated as zero.
  59: (d) => {
    try { d.prepare('SELECT embed_failed_count FROM memories LIMIT 0').run(); } catch (_) {
      d.prepare('ALTER TABLE memories ADD COLUMN embed_failed_count INTEGER').run();
    }
  },
  // Migration 60: canonical append-only turn events, snapshots, and outbox.
  60: (d) => require('./schema').ensureTurnLedgerSchema(d), 61: (d) => require('./agent-run-shadow-migration').ensureAgentRunShadowEvidenceSchema(d),
  // Migration 62: one-time
  // repair of the fabricated Portkey "catalog" rows and the credential-scoped
  // routing model. Every catalog row used to copy the gateway's virtual key,
  // so the ranker in getPreferredModelProviderForType could hand any vendor's
  // request the gateway's Anthropic virtual key. The steps, in order, are:
  //   1. Delete every source='portkey_catalog' registry row and every
  //      '%-portkey-catalog-%' provider row — those rows never had their own
  //      credential; they existed only to fan a pricing catalog out under a
  //      shared virtual key.
  //   1b. Stamp kv portkey_gateway:<rowId>:control_plane_url = the default
  //      control-plane URL for every remaining portkey_gateway row (base_url
  //      itself is untouched — it is the data-plane URL and stays whatever
  //      was configured).
  //   2. Convert every row carrying a Portkey virtual key or a bare '@'
  //      provider slug (isPortkeyRouteRow + a virtual-key/'@'-provider
  //      header): a portkey_gateway row is stripped to bare and, if it
  //      carried a slug no surviving live route row of that gateway already
  //      carries, gets a new portkey-int-<gw>-<slug> integration row; a
  //      live route row is converted IN PLACE to integrationHeaders() so its
  //      id (and the registry rows pinned to that id) survive untouched.
  //   3. Reset every type's route policy from 'portkey' to 'auto' when it has
  //      no executable Portkey row left — anthropic keeps 'portkey' in
  //      the shape this ships against; openai/google/deepseek do not.
  //   4. Delete the now-meaningless kv singletons for what used to be a
  //      single hardcoded gateway (label/base_url — there can be several
  //      gateways now; each one's label/base_url live on its own row).
  //   5. Create model_route_groups — empty until a later change populates it;
  //      the table exists from here on so later changes never need
  //      their own migration for it.
  // Idempotent: every step re-derives its input from current row state (a
  // stripped gateway row has no slug left to reprocess; ON CONFLICT DO
  // NOTHING guards the integration-row insert), so a forced re-run is a
  // no-op.
  62: (d) => {
    // Vendor names portkeySync's discovery can positively identify. Required
    // lazily (not at module top level) to avoid a require-cycle risk at load
    // time — migrations.js is required from brain.js very early in boot.
    const { normalizePortkeyProviderType } = require('../llm/portkey-sync');
    const KNOWN_PORTKEY_VENDOR_TYPES = new Set(['anthropic', 'deepseek', 'google', 'moonshot', 'openai', 'zai']);

    const setKvRow = d.prepare(`
      INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    const getKvRow = d.prepare('SELECT value FROM kv_store WHERE key = ?');

    // Final review: merge over any prior `portkey_integration:<rowId>`
    // value exactly like portkey-sync.js upsertIntegrationRow does. A forced
    // re-run of this migration (SCHEMA_INVARIANTS belt below) otherwise drops
    // last_success_at/last_error/models_seen, which flips every gateway card
    // to "Not connected" until the next hourly sync.
    function mergeIntegrationKv(rowId, patch) {
      let prior = {};
      try {
        const raw = getKvRow.get(`portkey_integration:${rowId}`);
        const parsed = raw && raw.value ? JSON.parse(raw.value) : null;
        if (parsed && typeof parsed === 'object') prior = parsed;
      } catch (_) { /* expected: legacy or malformed kv value; treated as no prior metadata */ }
      setKvRow.run(`portkey_integration:${rowId}`, JSON.stringify({
        ...prior,
        ...patch,
        created_at: prior.created_at || patch.created_at,
      }));
    }

    // Step 1: delete the fabricated catalog rows.
    const deletedRegistryCount = d.prepare("DELETE FROM model_registry WHERE source = 'portkey_catalog'").run().changes;
    const catalogProviderIds = d.prepare("SELECT id FROM model_providers WHERE id LIKE '%-portkey-catalog-%'").all().map((row) => row.id);
    const deletedProviderCount = d.prepare("DELETE FROM model_providers WHERE id LIKE '%-portkey-catalog-%'").run().changes;
    if (deletedRegistryCount || deletedProviderCount) {
      console.log(`[migration 62] deleted ${deletedRegistryCount} portkey_catalog registry row(s) and ${deletedProviderCount} catalog provider row(s)`);
    }
    if (catalogProviderIds.length) {
      const pinnedKvRows = d.prepare("SELECT key, value FROM kv_store WHERE key = 'memda_model_registry_id' OR key LIKE 'memda_model_registry_%'").all();
      for (const kvRow of pinnedKvRows) {
        if (catalogProviderIds.includes(String(kvRow.value || ''))) {
          console.log(`[migration 62] pinned registry kv ${kvRow.key} pointed at a deleted catalog provider row (${kvRow.value})`);
        }
      }
    }

    // Step 1b: record each remaining gateway's control-plane URL. base_url
    // stays the data-plane URL exactly as configured.
    const gatewayRows = d.prepare("SELECT id, name, base_url, api_key_encrypted, custom_headers FROM model_providers WHERE type = 'portkey_gateway'").all();
    for (const gateway of gatewayRows) {
      setKvRow.run(`portkey_gateway:${gateway.id}:control_plane_url`, 'https://api.portkey.ai/v1');
    }

    // Step 2: convert every row that still carries a virtual key or a bare
    // '@' provider slug.
    const updateHeaders = d.prepare("UPDATE model_providers SET custom_headers = ?, updated_at = datetime('now') WHERE id = ?");
    const insertIntegrationRow = d.prepare(`
      INSERT INTO model_providers (id, name, type, base_url, api_key_encrypted, custom_headers, enabled, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, datetime('now'))
      ON CONFLICT(id) DO NOTHING
    `);

    function slugAndMetadataFor(row) {
      const h = parseCustomHeaders(row.custom_headers);
      const slug = h['x-portkey-virtual-key'] || (h['x-portkey-provider'] || '').replace(/^@/, '');
      return { headers: h, slug, metadata: h['x-portkey-metadata'] || null };
    }

    const allRows = d.prepare('SELECT * FROM model_providers').all();
    const markedRows = allRows.filter((row) => {
      if (!isPortkeyRouteRow(row)) return false;
      const { slug } = slugAndMetadataFor(row);
      return Boolean(slug);
    });
    const gatewayRowsMarked = markedRows.filter((row) => row.type === 'portkey_gateway');
    const liveRouteRows = markedRows.filter((row) => row.type !== 'portkey_gateway');

    function gatewaySuffix(gatewayId) {
      return String(gatewayId || '').replace(/^portkey-gateway-/, '');
    }

    // Which slugs does each gateway already have carried by a surviving live
    // route row? Matched by EXACT equality against the
    // `${type}-portkey-${gatewaySuffix}` id convention (portkeyRouteProviderId)
    // — not endsWith, which would also match a longer suffix that happens to
    // end the same way (e.g. gateway suffixes 'contoso' and 'x-contoso' both produce a
    // trailing '-portkey-contoso' substring via endsWith).
    const carriedSlugsBySuffix = new Map();
    for (const row of liveRouteRows) {
      const { slug, metadata } = slugAndMetadataFor(row);
      const owningGateway = gatewayRowsMarked.find((gw) => row.id === `${row.type}-portkey-${gatewaySuffix(gw.id)}`)
        || gatewayRows.find((gw) => row.id === `${row.type}-portkey-${gatewaySuffix(gw.id)}`);
      const suffix = owningGateway ? gatewaySuffix(owningGateway.id) : null;
      if (suffix) {
        if (!carriedSlugsBySuffix.has(suffix)) carriedSlugsBySuffix.set(suffix, new Set());
        carriedSlugsBySuffix.get(suffix).add(slug);
      }
      updateHeaders.run(JSON.stringify(integrationHeaders({ slug, metadata })), row.id);
      mergeIntegrationKv(row.id, {
        gateway_id: owningGateway ? owningGateway.id : null,
        slug,
        created_at: new Date().toISOString(),
      });
    }

    for (const gateway of gatewayRowsMarked) {
      const { slug, metadata, headers } = slugAndMetadataFor(gateway);
      const bareHeaders = metadata ? { 'x-portkey-metadata': metadata } : {};
      updateHeaders.run(JSON.stringify(bareHeaders), gateway.id);

      if (!slug) continue;
      const suffix = gatewaySuffix(gateway.id);
      const alreadyCarried = carriedSlugsBySuffix.get(suffix) || new Set();
      if (alreadyCarried.has(slug)) continue;

      const providerHeaderValue = headers['x-portkey-provider'] || '';
      let vendorType = 'unknown';
      if (!providerHeaderValue.startsWith('@')) {
        const normalized = normalizePortkeyProviderType(providerHeaderValue);
        if (KNOWN_PORTKEY_VENDOR_TYPES.has(normalized)) vendorType = normalized;
      }
      const newRowId = portkeyIntegrationRowId(gateway.id, slug);
      insertIntegrationRow.run(
        newRowId,
        `${vendorType} via ${gateway.name || gateway.id}`,
        vendorType,
        gateway.base_url || null,
        gateway.api_key_encrypted || null,
        JSON.stringify(integrationHeaders({ slug, metadata }))
      );
      mergeIntegrationKv(newRowId, {
        gateway_id: gateway.id,
        slug,
        created_at: new Date().toISOString(),
      });
    }

    // Step 3: a type's policy can't stay 'portkey' once it has no executable
    // Portkey row.
    const portkeyPolicyRows = d.prepare("SELECT key FROM kv_store WHERE key LIKE 'model_provider_route_policy:%' AND value = 'portkey'").all();
    for (const kvRow of portkeyPolicyRows) {
      const type = kvRow.key.slice('model_provider_route_policy:'.length);
      const typeRows = d.prepare('SELECT * FROM model_providers WHERE type = ? AND enabled = 1').all(type);
      const hasExecutablePortkeyRow = typeRows.some((row) => {
        if (!isPortkeyRouteRow(row)) return false;
        const modelCount = d.prepare('SELECT COUNT(*) AS c FROM model_registry WHERE provider_id = ? AND enabled = 1').get(row.id).c;
        return modelCount > 0;
      });
      if (!hasExecutablePortkeyRow) {
        setKvRow.run(kvRow.key, 'auto');
      }
    }

    // Step 4: the old single-gateway kv singletons no longer mean anything —
    // each gateway's label/base_url now live on its own row.
    d.prepare("DELETE FROM kv_store WHERE key IN ('model_gateway:portkey:label', 'model_gateway:portkey:base_url')").run();

    // Step 5: route-group storage, ready for use.
    ensureModelRouteGroupsSchema(d);
  },
  // Migration 63: merge duplicate portkey_gateway rows that share the same
  // (host, key) identity — e.g. a workspace re-added under a new name
  // instead of editing the existing card. Pure data repair, no schema DDL.
  // Steps:
  //   1. Group portkey_gateway rows by (portkeyHostKey(base_url),
  //      portkeyKeyFingerprint(api_key_encrypted)). Groups of size 1 are
  //      untouched.
  //   2. Survivor = the row with the most kv portkey_integration:*
  //      entries whose gateway_id is that row; ties -> enabled DESC, then
  //      updated_at DESC.
  //   3. For each loser: for each integration row pointing at the loser —
  //      if the survivor already has an integration with the same slug,
  //      drop the loser's integration row, its model_registry rows and
  //      its kv; else move it by rewriting that kv's gateway_id to the
  //      survivor. Then delete the loser model_providers row and its
  //      three kv keys (control_plane_url/key_scope/needs_data_plane_url).
  //   4. The survivor's name/enabled/kv are never touched. Distinct-key
  //      rows are never touched. Route policies are not reset here — the
  //      survivor keeps the executable rows the policy already points at.
  // Idempotent: a forced re-run recomputes groups from current row state,
  // so once the losers are gone every remaining group is size 1 and step
  // 3 never runs again.
  63: (d) => {
    const gatewayRows = d.prepare("SELECT * FROM model_providers WHERE type = 'portkey_gateway'").all();
    if (gatewayRows.length < 2) return;

    // All portkey_integration:<rowId> kv entries, parsed once, indexed by
    // the gateway_id they currently point at.
    const integrationKvRows = d.prepare("SELECT key, value FROM kv_store WHERE key LIKE 'portkey_integration:%'").all()
      .map((row) => {
        let parsed = null;
        try { parsed = row.value ? JSON.parse(row.value) : null; } catch (_) { /* expected: malformed kv skipped */ }
        return { key: row.key, rowId: row.key.slice('portkey_integration:'.length), parsed };
      })
      .filter((entry) => entry.parsed && typeof entry.parsed === 'object');

    const integrationsByGateway = new Map();
    for (const entry of integrationKvRows) {
      const gwId = entry.parsed.gateway_id;
      if (!gwId) continue;
      if (!integrationsByGateway.has(gwId)) integrationsByGateway.set(gwId, []);
      integrationsByGateway.get(gwId).push(entry);
    }

    // Group gateway rows by (hostKey, keyFingerprint) identity. A row whose
    // base_url can't be normalised (portkeyHostKey throws) or whose key
    // fingerprint is empty (no/blank api_key_encrypted) must NEVER be folded
    // into a shared group with another such row -- two rows can independently
    // fail to produce a real identity without actually sharing credentials,
    // and the runtime's own identity check (_findPortkeyGatewayByCredential,
    // http/model-admin.js) already treats them as distinct. Each gets its
    // own singleton group keyed off its row id, so it is never merged.
    const groups = new Map();
    for (const gw of gatewayRows) {
      let hostKey = null;
      try { hostKey = portkeyHostKey(gw.base_url); } catch (_) { /* expected: non-normalisable base_url falls through to unmergeable */ }
      const fingerprint = portkeyKeyFingerprint(gw.api_key_encrypted);
      const groupKey = (hostKey === null || !fingerprint) ? `unmergeable:${gw.id}` : `${hostKey} ${fingerprint}`;
      if (!groups.has(groupKey)) groups.set(groupKey, []);
      groups.get(groupKey).push(gw);
    }

    const deleteRegistryByProvider = d.prepare('DELETE FROM model_registry WHERE provider_id = ?');
    const deleteProvider = d.prepare('DELETE FROM model_providers WHERE id = ?');
    const deleteKvByKey = d.prepare('DELETE FROM kv_store WHERE key = ?');
    const updateIntegrationKv = d.prepare("UPDATE kv_store SET value = ?, updated_at = datetime('now') WHERE key = ?");

    // Collected and printed only after every group has been merged -- a
    // mid-loop throw must never leave a "merged" line in the log for a merge
    // whose transaction the runner then rolls back.
    const mergeLogLines = [];

    for (const groupRows of groups.values()) {
      if (groupRows.length < 2) continue;

      const ranked = groupRows.map((gw) => ({ gw, count: (integrationsByGateway.get(gw.id) || []).length }));
      ranked.sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        if ((b.gw.enabled || 0) !== (a.gw.enabled || 0)) return (b.gw.enabled || 0) - (a.gw.enabled || 0);
        return String(b.gw.updated_at || '').localeCompare(String(a.gw.updated_at || ''));
      });
      const survivor = ranked[0].gw;
      const losers = ranked.slice(1).map((r) => r.gw);

      // Hoisted above the loser loop: a slug moved off loser A must count as
      // "already owned by the survivor" when loser B is processed next, so a
      // 3+-row group never lands two rows for the same slug on the survivor.
      const survivorSlugs = new Set(
        (integrationsByGateway.get(survivor.id) || []).map((entry) => entry.parsed.slug).filter(Boolean)
      );

      for (const loser of losers) {
        const loserIntegrations = integrationsByGateway.get(loser.id) || [];

        let moved = 0;
        let dropped = 0;
        for (const entry of loserIntegrations) {
          const slug = entry.parsed.slug;
          if (slug && survivorSlugs.has(slug)) {
            deleteRegistryByProvider.run(entry.rowId);
            deleteProvider.run(entry.rowId);
            deleteKvByKey.run(entry.key);
            dropped += 1;
          } else {
            updateIntegrationKv.run(JSON.stringify({ ...entry.parsed, gateway_id: survivor.id }), entry.key);
            moved += 1;
            if (slug) survivorSlugs.add(slug);
          }
        }

        // Any model_registry rows still pinned directly to the loser
        // GATEWAY id itself (a pre-62 shape) would otherwise be orphaned --
        // the loser row disappears next, and nothing else deletes registry
        // rows keyed by a gateway id (only integration row ids are handled
        // above).
        deleteRegistryByProvider.run(loser.id);
        deleteProvider.run(loser.id);
        deleteKvByKey.run(`portkey_gateway:${loser.id}:control_plane_url`);
        deleteKvByKey.run(`portkey_gateway:${loser.id}:key_scope`);
        deleteKvByKey.run(`portkey_gateway:${loser.id}:needs_data_plane_url`);

        mergeLogLines.push(`[migration 63] merged ${loser.id} → ${survivor.id} (integrations moved ${moved}, dropped ${dropped})`);
      }
    }

    for (const line of mergeLogLines) console.log(line);
  },
  // Migration 64:
  // model_facts is the one home for model FACTS (context window, cost) —
  // separate from model_registry's ROUTE rows, which get wiped by partial
  // writers. This step changes NO existing behaviour: it never
  // UPDATEs/DELETEs a model_registry row, only reads it. Two-step backfill:
  //   1. For each distinct canonicalModelFactsId(model_id) over
  //      model_registry rows with source IN ('litellm','catalog'): the
  //      MAX() max_context_tokens/max_output_tokens seen for that canonical
  //      id across every such row, and the first non-null cost column seen.
  //      Skipped when MAX(max_context_tokens) is NULL for that id.
  //   2. The seed load (loadModelFactsSeed, INSERT OR IGNORE — the
  //      backfill above always wins over the seed for the same id) also runs
  //   3. the SAME backfill over the route-stamped
  //      sources migration 66 also clears — 'portkey', 'local_free',
  //      'ollama-local' — LAST, so an existing litellm/catalog or seed fact
  //      always wins over a route stamp for the same canonical id.
  //      unconditionally via the runner's `ensures` (brain.js
  //      _buildBrainMigrationRunnerSpec) so a brand-new (isFresh) install —
  //      which never executes migration bodies at all — is seeded too; the
  //      ensures hook runs AFTER every apply(), including this migration, so
  //      the ordering (backfill first, seed fills only what backfill missed)
  //      holds on both the fresh and the forward-migrating path.
  // Idempotent: backfill INSERTs are ON CONFLICT DO NOTHING against a
  // PRIMARY KEY it derives fresh from current model_registry state every
  // time, so a forced re-run is a no-op once the rows exist.
  64: (d) => {
    d.exec(`
      CREATE TABLE IF NOT EXISTS model_facts (
        model_id                 TEXT PRIMARY KEY,
        vendor                   TEXT NOT NULL DEFAULT '',
        context_window           INTEGER,
        max_output_tokens        INTEGER,
        cost_per_1m_input        REAL,
        cost_per_1m_output       REAL,
        cost_per_1m_cache_read   REAL,
        cost_per_1m_cache_write  REAL,
        source                   TEXT NOT NULL,
        source_key               TEXT NOT NULL DEFAULT '',
        fetched_at               TEXT NOT NULL,
        updated_at               TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    const backfilled = backfillModelFactsFromRegistry(d, MODEL_FACTS_BACKFILL_CATALOG_SOURCES);
    const seedResult = ensureModelFactsSeeded(d);
    // Step 3: route-stamped sources LAST, so the catalog backfill above
    // and the seed both win over a route stamp for the same canonical id.
    const routeBackfilled = backfillModelFactsFromRegistry(d, MODEL_FACTS_BACKFILL_ROUTE_SOURCES);
    // Stderr, not stdout (pre-existing fix, surfaced by pulling this
    // file into more "changed" test runs): a caller that spawns a child
    // process and treats its stdout as a single clean JSON payload (e.g.
    // tests-integration/conversation-source-alias-migration.test.js, which
    // rewinds user_version and replays every migration through this one in
    // that same child) must not have this operational log interleaved into it.
    console.error(
      `[migration 64] model_facts: backfilled ${backfilled} row(s) from model_registry (source litellm/catalog), ` +
      `${seedResult.inserted}/${seedResult.total} seed row(s) inserted, ` +
      `${routeBackfilled} row(s) from route-stamped sources (${MODEL_FACTS_BACKFILL_ROUTE_SOURCES.join('/')})`
    );
  },
  // Record WHICH resolver tier
  // (explicit/route-override/model-facts/provider-api/floor) a persisted
  // context_window came from, next to it, on the same conversation_context_
  // snapshots row — additive/nullable, never backfilled for existing rows.
  65: (d) => {
    const addCol = (table, col, type) => {
      try { d.prepare(`SELECT ${col} FROM ${table} LIMIT 0`).run(); } catch (_) {
        d.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`).run();
      }
    };
    addCol('conversation_context_snapshots', 'context_window_source', 'TEXT');
  },
  // Migration 66:
  // model_facts is now the ONLY facts writer (landed the primitive,
  // the non-destructive route upsert, and every reader; this step retires the
  // old model-pricing-sync skill that used to write these route columns
  // directly). NULLs the now-redundant model_registry context/cache columns
  // on every row an automated facts writer ever wrote to — 'litellm' and
  // 'catalog' (the old skill's own two source values) plus 'portkey' and
  // 'local_free' (the non-destructive upsert can still stamp a bare
  // context/cost onto those). Deliberately does NOT touch
  // cost_per_1m_input/cost_per_1m_output on ANY row —
  // a 'portkey' row's cost_per_1m_input/output is the one legitimate
  // route-level cost override (llm/portkey-sync.js's enrichPricing) and
  // every reader still checks a route override before a model_facts row;
  // leaving 'litellm'/'catalog' rows' cost_per_1m_input/output alone too
  // keeps this migration a narrow, reviewable column-set rather than a wider
  // cost wipe. `manual`/`discovery`/`ollama-local` rows are untouched
  // entirely — those are hand-set or provider-verified per-route truth,
  // never an automated writer's guess. Idempotent: a second run finds every
  // targeted column already NULL.
  // This body now re-runs the model_facts backfill over
  // BOTH source groups before the NULL-out, so nothing it clears is the only
  // copy of a window (the source list it NULLs is unchanged).
  66: (d) => {
    // Rescue-before-wipe. Migration 64 shipped with a narrow
    // ('litellm','catalog') backfill, so a DB already at user_version >= 64
    // (any dev copy taken during this branch's earlier work) never got its
    // route-stamped windows into model_facts — and this migration is about to
    // NULL the only copy of them. Re-running the backfill here (ON CONFLICT
    // DO NOTHING: every existing fact wins, so this is a no-op on a DB that
    // migrated 64 post-fix, and a no-op again on a second run of 66) makes
    // both orderings correct without rewinding user_version.
    const rescuedCatalog = backfillModelFactsFromRegistry(d, MODEL_FACTS_BACKFILL_CATALOG_SOURCES);
    const rescuedRoutes = backfillModelFactsFromRegistry(d, MODEL_FACTS_BACKFILL_ROUTE_SOURCES);
    if (rescuedCatalog || rescuedRoutes) {
      console.error(`[migration 66] model_facts: pre-wipe backfill inserted up to ${rescuedCatalog} catalog + ${rescuedRoutes} route-stamped row(s)`);
    }
    const result = d.prepare(`
      UPDATE model_registry
      SET max_context_tokens = NULL,
          max_output_tokens = NULL,
          cost_per_1m_cache_read = NULL,
          cost_per_1m_cache_write = NULL
      WHERE source IN ('litellm', 'catalog', 'portkey', 'local_free')
        AND (max_context_tokens IS NOT NULL OR max_output_tokens IS NOT NULL
          OR cost_per_1m_cache_read IS NOT NULL OR cost_per_1m_cache_write IS NOT NULL)
    `).run();
    console.error(`[migration 66] model_registry: cleared context/cache columns on ${result.changes} row(s) (source litellm/catalog/portkey/local_free)`);
  },
  // Migration 67: inputs_generation stamp column (unused since migration 77) + one-shot orphan portkey_gateway:*:* kv sweep.
  67: (d) => {
    try { d.prepare('SELECT inputs_generation FROM model_routing_policies LIMIT 0').run(); } catch (_) {
      d.prepare('ALTER TABLE model_routing_policies ADD COLUMN inputs_generation INTEGER').run();
    }

    const SIDE_CAR_SUFFIXES = ['control_plane_url', 'needs_data_plane_url', 'key_scope'];
    const sideCarRows = d.prepare("SELECT key FROM kv_store WHERE key LIKE 'portkey_gateway:%'").all();
    const deleteKv = d.prepare('DELETE FROM kv_store WHERE key = ?');
    const hasProvider = d.prepare('SELECT 1 FROM model_providers WHERE id = ?');
    let orphansDeleted = 0;
    for (const row of sideCarRows) {
      const rest = row.key.slice('portkey_gateway:'.length);
      const suffix = SIDE_CAR_SUFFIXES.find((s) => rest.endsWith(`:${s}`));
      if (!suffix) continue;
      const id = rest.slice(0, rest.length - suffix.length - 1);
      if (!id || hasProvider.get(id)) continue;
      deleteKv.run(row.key);
      orphansDeleted += 1;
    }
    if (orphansDeleted) console.log(`[migration 67] deleted ${orphansDeleted} orphan portkey_gateway:*:* kv rows with no model_providers row`);
  },
  // Migration 68:
  // optional PEM CA certificate on a model_providers row, so an
  // openai-compatible-*/ollama row behind a private/self-signed TLS endpoint
  // (e.g. a private Linux box behind Caddy) can pass test-connection and normal
  // calls. Additive/nullable — every existing row reads back with
  // ca_cert_pem null.
  68: (d) => {
    try { d.prepare('SELECT ca_cert_pem FROM model_providers LIMIT 0').run(); } catch (_) {
      d.prepare('ALTER TABLE model_providers ADD COLUMN ca_cert_pem TEXT').run();
    }
  },
  // Migration 69: the
  // model proxy's buildRoute() (packages/ctm/lib/model-proxy/routes.js)
  // reads providerRow.max_output_tokens/reasoning_field, but every row ran on
  // defaults because model_providers had no such columns. Additive/nullable —
  // every existing row reads back with all three columns null (idempotent,
  // same pattern as migration 68).
  69: (d) => {
    try { d.prepare('SELECT max_output_tokens FROM model_providers LIMIT 0').run(); } catch (_) {
      d.prepare('ALTER TABLE model_providers ADD COLUMN max_output_tokens INTEGER').run();
    }
    try { d.prepare('SELECT reasoning_field FROM model_providers LIMIT 0').run(); } catch (_) {
      d.prepare('ALTER TABLE model_providers ADD COLUMN reasoning_field TEXT').run();
    }
    try { d.prepare('SELECT reasoning_effort_default FROM model_providers LIMIT 0').run(); } catch (_) {
      d.prepare('ALTER TABLE model_providers ADD COLUMN reasoning_effort_default TEXT').run();
    }
  },
  // Migration 70: retain provider cache-write detail and request lineage in
  // the usage ledger. All columns are additive; historical rows deliberately
  // remain null where the provider did not report a value.
  70: (d) => {
    ensureModelUsageLedgerMigration70Columns(d);
  },
  71: (d) => {
    require('@memda/shared/usage-store').ensureUsageSchema(d);
    require('@memda/shared/usage-reporting-schema').ensureUsageReportingSchema(d);
  },
  // Migration 72 (Identity): model_identity/model_identity_map/
  // model_identity_corrections + model_identity_route_pref. Additive-only,
  // new tables (DDL lives in model-identity-migration.js — see its header).
  // Renumbered from 70 → 72 during the main merge
  // (2026-09-28) so main's usage-accounting migrations keep 70/71.
  72: (d) => { ensureModelIdentitySchema(d); },
  // Migration 73 (Identity): see ensureModelIdentityDefaultsSeed above. Renumbered from 71 → 73 in the same merge.
  73: (d) => { ensureModelIdentityDefaultsSeed(d); },
  // Migration 74 (Identity): creates model_route_group_members (idempotent re-call, table is new here) and rewrites/repairs GENERATED route groups to the identity-keyed shape; source='user' untouched.
  // Renumbered from 72 → 74 during the same merge.
  74: (d) => { ensureModelRouteGroupsSchema(d); renameGeneratedRouteGroupIdsToIdentity(d); },
  // Model capability worker runtime: exact route/model/harness records.
  75: (d) => { require('./model-worker-capability-schema').ensureWorkerRouteCapabilitySchema(d); },
  // Capability evidence history: creates append-only history and backfills
  // each current revision, including databases that already applied migration 75.
  76: (d) => { require('./model-worker-capability-schema').ensureWorkerRouteCapabilitySchema(d); },
  // Migration 77: seeded_at + fold of the stored fallback list. Renumbered from 68 → 77 during the main merge (2026-10-03).
  77: (d) => { try { d.prepare('SELECT seeded_at FROM model_routing_policies LIMIT 0').run(); } catch (_) { d.prepare('ALTER TABLE model_routing_policies ADD COLUMN seeded_at TEXT').run(); } require('./fallback-list-migration').foldFallbackList(d); },
  // Subscriber DDL. Renumbered from 77 → 78 in the main merge (main owns 77). 79: drops the scan-ctm-sessions skill row and the *-jsonl disjunct of both consolidation indexes (renumbered from 78).
  78: (d) => { require('../memory/conversation-projection-v2').ensureConversationSubscriberSchema(d); },
  79: (d) => { require('./coding-parser-retirement').ensureCodingParserRetirement(d); },
  80: (d) => { require('./model-rate-canonicalize').canonicalizeStoredRates(d); }, // 80: stored per-million rates lose float noise
  81: (d) => { require('./knowledge-search-schema').ensureKnowledgeSearchSchema(d); }, // knowledge_fts + knowledge_recall
  82: (d) => { d.exec('CREATE INDEX IF NOT EXISTS idx_knowledge_first_seen ON knowledge(first_seen); CREATE INDEX IF NOT EXISTS idx_knowledge_last_confirmed ON knowledge(last_confirmed);'); }, // The 7-day added/confirmed counts of getKnowledgeStats
  83: (d) => { d.exec('CREATE INDEX IF NOT EXISTS idx_knowledge_superseded_by ON knowledge(superseded_by) WHERE superseded_by IS NOT NULL;'); }, // knowledge graph: the self-referencing FK child check of superseded-row deletes
  84: (d) => { ensureModelIdentitySchema(d); }, 85: (d) => { d.exec('CREATE INDEX IF NOT EXISTS idx_entities_name_nocase ON entities(canonical_name COLLATE NOCASE);'); }, // 84: worker execution profiles (model_identity_exec_profile); 85: commitEntityLinks' case-insensitive entity reuse lookup
  86: (d) => { ensureModelIdentitySchema(d); require('./delegate-model-prefs-store').migrateDelegatedWorkerDefault(d); }, // delegate_model_prefs; folds the retired worker-route default into default:claude/codex
  87: (d) => { ensureModelIdentitySchema(d); if (!d.prepare('PRAGMA table_info(delegate_model_prefs)').all().some((c) => c.name === 'effort')) d.prepare("ALTER TABLE delegate_model_prefs ADD COLUMN effort TEXT NOT NULL DEFAULT ''").run(); }, // delegate_model_prefs.effort; fresh DBs get it from the CREATE
  // Migration 88: repair historical
  // knowledge.superseded_by pointers at rows that were hard-deleted before the
  // deleters nulled their successors (the only FK violations in the file, and the
  // reason CTM's conversation-storage boot gate had to be scoped). NULL-out
  // is the only possible repair: the
  // successor rows are gone, so the chain information no longer exists; the rows
  // keep status='superseded' and valid_to, which is what every reader filters on.
  // Idempotent: a second run finds no dangling pointer (the SELECT ... NOT IN
  // matches nothing) and the self-check still passes. DML only, no DDL, so the
  // stabilization lint's persistence-format (DDL) surfaces are unaffected.
  88: (d) => {
    const hasTable = d.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge' LIMIT 1"
    ).get();
    if (!hasTable) return; // the ladder also runs on partial/hand-built fixtures
    const n = d.prepare('UPDATE knowledge SET superseded_by = NULL WHERE superseded_by IS NOT NULL AND superseded_by NOT IN (SELECT id FROM knowledge)').run().changes;
    const left = d.prepare("SELECT count(*) AS c FROM pragma_foreign_key_check('knowledge')").get().c;
    if (left !== 0) throw new Error(`migration 88: ${left} knowledge rows still violate the superseded_by foreign key`);
    if (n) console.log(`[brain] migration 88 repaired ${n} dangling knowledge.superseded_by pointers`);
  },
  // Migration 89: the run-failure + tool-usage
  // instrumentation the redesign's Jobs/Inbox surfaces read, plus two one-shot
  // data repairs. Additive/idempotent, rerunSafe by default — see
  // ensureSurfaceRedesignSchema/repairSurfaceRedesignTaskRows above.
  89: (d) => {
    ensureSurfaceRedesignSchema(d);
    repairSurfaceRedesignTaskRows(d);
  },
  // Migration 90: the Inbox record. DDL only, idempotent
  // by construction — see ensureInboxSchema above.
  90: (d) => {
    ensureInboxSchema(d);
  },
  // Migration 91: the Jobs record — ONE table pair
  // (`jobs` + `job_runs`) replacing the two legacy engines (the `tasks`
  // scheduler job and the `skills` interval dispatch). DDL is additive and
  // idempotent by construction (see ensureJobsSchema below); the one-time data
  // migration is idempotent through jobs.legacy_ref, so a re-run (the
  // invariant-repair path in brain.js) changes nothing.
  91: (d) => {
    ensureJobsSchema(d);
    require('./job-store').migrateLegacyScheduledWork(d, { now: Date.now() });
  },
  // Migration 92: the outward-action record pair —
  // `action_policies` (a per-capability, per-target decision) and `approvals`
  // (ONE durable row per outward action awaiting a human decision). DDL only,
  // idempotent by construction — see ensureActionSchema below.
  92: (d) => {
    ensureActionSchema(d);
  },
  // Migration 93: the Connections record — ONE row per
  // integration kind, the single authority for "is this connected?"
  // The kind CHECK admits github; migration 109 rebuilds a pre-github table.
  93: (d) => {
    ensureConnectionSchema(d);
  },
  // Migration 94: Slack inbound rebuilt inside the jobs
  // engine. The DDL half is the crash-safe page-walk record
  // (`slack_cursors`) — see ensureSlackCursorSchema below. The data half seeds the
  // ONE system job that drives it (`system-slack-inbound`, action_ref
  // 'slack.inbound', every 60 s, delivery 'silent'); the seed is INSERT OR IGNORE
  // on a fixed id, so a re-run — including the invariant-repair rewind path in
  // brain.js — changes nothing. `slack_inbound_events` is deliberately NOT dropped
  // here: packages/shared/storage still carries its DDL for schema parity, and the
  // DROP moved to migration 97.
  //
  // Rides the same step for the same reason:
  // a brain walking the ladder to 94 should also get the `system-gws-workspace`
  // job. A brain that ALREADY ran 94 is covered by the boot `ensures` list
  // (brain/schema-ensures.js `gws-workspace-job-seed`), which is what makes the
  // seed reach every path; see ensureGwsWorkspaceJobSeed above.
  94: (d) => {
    ensureSlackCursorSchema(d);
    // The gws seed below writes `jobs.placement`; its own home must run first (a walk from
    // below 94 has not reached MIGRATIONS[112] yet).
    require('./task-routing-schema').ensureTaskRoutingSchema(d);
    ensureSlackInboundJobSeed(d);
    ensureGwsWorkspaceJobSeed(d);
  },
  // Migration 95: the chat thread record. A thread
  // IS a conversation — `chat_threads.id` is exactly `chat_messages.session_id`,
  // so the DDL is one table plus the two message columns, and the backfill
  // (brain/chat-thread-store.js) is `INSERT OR IGNORE`, so a re-run — including
  // the invariant-repair rewind path in brain.js — changes nothing.
  95: (d) => {
    ensureChatThreadSchema(d);
    require('./chat-thread-store').backfillChatThreads(d, { now: Date.now() });
  },
  // Migration 96: a skill has no schedule (schedules
  // are `jobs` rows). Delete the archived skills — the retired borrowed import's
  // 'borrowed_never_run' rows — with their executions, then strip the schedule
  // keys from every surviving trigger_config. Data only, idempotent.
  96: (d) => {
    d.exec(`
      DELETE FROM skill_executions
       WHERE skill_id IN (SELECT id FROM skills WHERE archived_at IS NOT NULL)
    `);
    d.exec('DELETE FROM skills WHERE archived_at IS NOT NULL');
    stripSkillScheduleConfigKeys(d);
  },
  // Migration 97: the final deletion. Every table
  // here belongs to a surface the chain replaced — the task ledger (tasks /
  // task_runs / task_notifications), briefing items (Inbox supersedes them),
  // the dead autonomy ladder (agent_actions / domain_confidence /
  // initiative_log), the stale MCP scan cache (mcp_tools_cache / mcp_scan_meta),
  // the deleted Listening stack (recordings / transcripts / transcript_segments
  // speaker_profiles / calendar_meetings, exported) and the
  // slack_inbound_events ledger the jobs engine's slack.inbound job replaced in
  // migration 94. `eval_benchmark_runs` / `model_evaluations` are deliberately
  // NOT here: the agent-benchmark and weekly-eval-loop scheduler jobs still use
  // them. `task_events` was originally left behind (the migration list names
  // `task_runs` but not its event child); this retires it too, so it is now part of
  // this list — a brain upgrading THROUGH 97 loses it here, and migration 99 below
  // drops it for every brain already at 97/98.
  //
  // DDL only, no data export: idempotent by construction (IF EXISTS), so a
  // re-run — including the invariant-repair rerun path in brain.js — is a no-op.
  97: (d) => {
    d.exec(DROP_RETIRED_TABLES_SQL);
  },
  // Migration 98: brain_row_clock and the capture triggers — see
  // brain/schema.js's ensureBrainSyncSchema for the why (LWW clock,
  // host-local tables excluded, the brain_sync_applying sentinel) and why the DDL
  // text lives in schema.js: createTables() (the runner baseline) executes the same
  // string, the ladder never runs on a fresh DB, and reaching back here from
  // schema.js would make the two modules a require cycle.
  // Additive and idempotent. Since migration 105 this body creates brain_row_clock alone.
  98: (d) => { require('./schema').ensureBrainSyncSchema(d); },
  // Migration 99: retire the last
  // remnant of the deleted task engine. `task_events` is the event child of
  // `task_runs` — nothing has written it since (`brain.js`'s appendTaskEvent /
  // listTaskEvents were its only accessors, and no production caller remained), so
  // the table is a dead, never-read row store. DROP INDEX before DROP TABLE: on an
  // old brain the three indexes exist, and naming them keeps the shipped SQLite
  // from leaving an orphan index behind. DDL only, `IF EXISTS` throughout, so a
  // re-run — including ensureSchema's invariant-repair rewind — is a no-op.
  99: (d) => {
    d.exec(DROP_TASK_LEDGER_REMNANTS_SQL);
  },
  // Migration 100: the helper-rules record — the two rule
  // cells' outcome/event log, their state rows and the `lead_burst_usd` seed. The DDL
  // lives in brain/helper-rules-schema.js so the fresh-install path (baseline + stamp, zero
  // migration bodies) creates the identical text through brain/schema-ensures.js — see
  // tests-integration/migration-baseline-parity.test.js. Additive and idempotent.
  100: (d) => { require('./helper-rules-schema').ensureHelperRulesSchema(d); },
  // Migration 101 (lead-cost routing): the ADDITIVE half of the
  // helper-rules record — `worker_id` (a row is addressable by worker, so a close survives
  // a Memda restart), `facts_json` (the observed inputs the label is re-derivable from) and
  // `label_version` (which rule produced the stored label), plus the worker index and the
  // `helper_rules.relabelled_to` watermark the one-time relabel/recovery pass reads and sets.
  // Same two callers as 100 (this ladder entry + the ensures list in brain/schema-ensures.js), same text, same reason
  // (tests-integration/migration-baseline-parity.test.js). Additive and idempotent: ALTERs `PRAGMA table_info`-guarded, index `IF NOT EXISTS`.
  101: (d) => { require('./helper-rules-schema').ensureHelperRulesSchemaV2(d); },
  // Migration 102:
  // delegate_model_prefs.scope_key admits `default:opencode`, the per-agent default rung of an
  // OpenCode lead's delegate ladder. SQLite cannot ALTER a CHECK, so an EXISTING table is REBUILT
  // (see the helper below): every column and every row, one transaction. model-identity-migration.js
  // carries the widened CHECK for a fresh brain (the createTaskLedgerTables baseline); this is the
  // forward step a database created before it needs. Idempotent by inspection of the SCHEMA, never by the version counter, so a re-run and ensureSchema's invariant rewind are no-ops.
  102: (d) => { widenDelegateModelPrefsScope(d, 102, ['claude', 'codex'], ['opencode']); },
  // Migration 103: same rebuild, admits `default:dsh`.
  103: (d) => { widenDelegateModelPrefsScope(d, 103, ['claude', 'codex', 'opencode'], ['dsh']); },
  104: (d) => { require('./schema').ensureBrainSyncSchemaV2(d); }, // Clock (origin_seq/deleted, 12 triggers, host-local vv tables); idempotent by inspection
  105: (d) => { require('./schema').ensureBrainSyncSchemaV3(d); }, // Drop the v1 outbox tables + the outbox INSERT from the 8 ai/au triggers (idempotent by inspection)
  106: (d) => { require('./helper-rules-schema').ensureHelperRulesSchemaV3(d); }, // helper-rules v3 (delegate row columns, route-class index, delegate_route_decisions, grader_model_alt seed); same text as the ensures entry; idempotent
  107: (d) => { require('./helper-rules-schema').ensureHelperRulesSchemaV4(d); }, // helper-rules v4 (verdict_json column, pv_version seed); same text as the ensures entry; idempotent
  123: (d) => { require('./helper-rules-schema').ensureHelperRulesSchemaV5(d); }, // helper-rules v5 -- `delegate_route_decisions.source`'s CHECK widens to admit 'rule' by rebuilding the table from the module's own DDL text; same text as the ensures entry, idempotent (the widened-literal probe short-circuits)
};
// Migrations 102/103/117's body: rebuild from the table's OWN stored DDL with only the scope_key CHECK
// widened, so nothing can drift. `narrow` are the literals already there, `added` the keys appended.
function widenDelegateModelPrefsScope(d, version, narrow, added) {
  const row = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delegate_model_prefs'").get();
  if (!row || typeof row.sql !== 'string') return 0;
  // Probe the WIDENED literals ('default:<key>'): a test for `'<key>'` never matches (a colon precedes it).
  if (added.every((key) => row.sql.includes(`'default:${key}'`))) return 0;
  const keys = narrow.map((name) => `'default:${name}'`);
  const widened = row.sql.replace(
    new RegExp(`scope_key\\s+IN\\s*\\(\\s*${keys.join('\\s*,\\s*')}\\s*\\)`),
    `scope_key IN (${[...keys, ...added.map((name) => `'default:${name}'`)].join(',')})`,
  );
  if (widened === row.sql) throw new Error(`migration ${version}: delegate_model_prefs.scope_key has no ${narrow.join('/')} CHECK to widen`);
  const staging = `delegate_model_prefs__v${version - 1}`;
  // The canonical 12-step SQLite rebuild: rename, recreate, copy every row and column, drop.
  d.transaction(() => {
    d.exec(`ALTER TABLE delegate_model_prefs RENAME TO ${staging}`);
    d.exec(widened);
    d.exec(`INSERT INTO delegate_model_prefs SELECT * FROM ${staging}`);
    d.exec(`DROP TABLE ${staging}`);
  })();
  return 1;
}

// --- Migration 91 ---------------------------------
// The Jobs record: ONE table pair replacing the two legacy engines. Column
// notes, kept here rather than as SQL comments so
// the DDL text stays byte-identical to brain/schema.js's fresh-install copy
// (tests-integration/migration-baseline-parity.test.js compares sqlite_master.sql
// whitespace-normalized):
//   id                     'job_' + 16 hex
//   action_ref             skill name | builtin id | NULL for action_kind='prompt'
//   prompt                 required iff action_kind='prompt'
//   trigger_spec           the skills/skill-schedule grammar; an ISO instant for 'once'
//   paused_reason          'auto_disabled' | 'user' | NULL
//   requires_connection    connections.kind or NULL
//   timeout_ms             DEFAULT = DEFAULT_TASK_EXECUTION_TIMEOUT_MS, max 600000
//   legacy_ref             'task:<id>' | 'skill:<name>' — migration provenance
//   job_runs.error_class   'timeout'|'auth'|'rate_limited'|'tool'|'model'|'internal'|'readonly_db'
//   job_runs.artifact_path run-artifacts file (error body + output tail)
//   job_runs.result_text   <= 16,000 chars; the DELIVERED text
// Retention: newest 200 runs per job, pruned by the jobs tick (job-runner).
// Additive + idempotent (CREATE ... IF NOT EXISTS), so a second run — including
// the invariant-repair rerun path in brain.js — changes nothing.
function ensureJobsSchema(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      action_kind TEXT NOT NULL CHECK (action_kind IN ('prompt','skill','builtin')),
      action_ref TEXT,
      prompt TEXT,
      config_json TEXT NOT NULL DEFAULT '{}',
      trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('once','interval','calendar')),
      trigger_spec TEXT NOT NULL,
      delivery TEXT NOT NULL DEFAULT 'inbox' CHECK (delivery IN ('inbox','thread','silent')),
      thread_id TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      paused_reason TEXT,
      paused_at_ms INTEGER,
      requires_connection TEXT,
      next_run_at_ms INTEGER,
      last_run_at_ms INTEGER,
      last_ok_at_ms INTEGER,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      probe_attempts INTEGER NOT NULL DEFAULT 0,
      last_probe_at_ms INTEGER,
      timeout_ms INTEGER NOT NULL DEFAULT 120000,
      source TEXT NOT NULL DEFAULT 'user' CHECK (source IN ('user','system','migrated')),
      legacy_ref TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `);
  d.exec('CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(enabled, next_run_at_ms)');
  d.exec(`
    CREATE TABLE IF NOT EXISTS job_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('running','succeeded','failed','timed_out','lost','skipped')),
      trigger TEXT NOT NULL CHECK (trigger IN ('schedule','run_now','catch_up','probe')),
      started_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER,
      duration_ms INTEGER,
      error_class TEXT,
      artifact_path TEXT,
      result_text TEXT,
      inbox_item_id TEXT
    )
  `);
  d.exec('CREATE INDEX IF NOT EXISTS idx_job_runs_job ON job_runs(job_id, started_at_ms DESC)');
}

// --- Migration 92 ---------------------------------
// The durable-approval half of the redesign: `action_policies` is the
// owner's standing decision table, `approvals` is the ONE row per outward action
// that is still waiting for one. brain/policy-store.js and
// brain/approval-store.js are their only writers; actions/policy.js and
// actions/approvals.js are the only readers-orchestrators.
//
// `approvals.idempotency_key` is NOT a column-level UNIQUE.
// The key is `domain:payloadHash` with no time component
// (external-action-controller buildExternalActionEnvelope), so a column UNIQUE
// would forbid ever sending the same text to the same target twice — the exact
// opposite of what approvals are for. The partial unique index below constrains
// only the OPEN row, which is the real invariant ("at most one pending approval
// per envelope"); double-approve protection is the state CAS in
// actions/approvals.js (`UPDATE ... WHERE id = ? AND state = 'pending'`), and a
// row that already left `pending` no longer occupies the index. The
// `UNIQUE (capability, target_pattern, decision)` on action_policies is deliberate
// — a policy set is a set of distinct decisions by construction.
//
// DDL text (modulo whitespace) must stay identical to brain/schema.js's
// fresh-install copy — tests-integration/migration-baseline-parity.test.js
// compares whitespace-normalized sqlite_master dumps.
function ensureActionSchema(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS action_policies (
      id TEXT PRIMARY KEY,
      capability TEXT NOT NULL,
      target_pattern TEXT NOT NULL,
      decision TEXT NOT NULL CHECK (decision IN ('allow','ask','deny')),
      note TEXT NOT NULL DEFAULT '',
      expires_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      UNIQUE (capability, target_pattern, decision)
    )
  `);
  d.exec(`
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      capability TEXT NOT NULL,
      target TEXT NOT NULL,
      envelope_json TEXT NOT NULL,
      origin TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending','approved','rejected','expired','sent','failed')),
      idempotency_key TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      decided_at_ms INTEGER,
      expires_at_ms INTEGER NOT NULL,
      result_json TEXT
    )
  `);
  d.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_pending_key ON approvals(idempotency_key) WHERE state = 'pending'");
  d.exec('CREATE INDEX IF NOT EXISTS idx_approvals_state ON approvals(state, created_at_ms DESC)');
}

// --- Migration 93 ---------------------------------
// The Connections record — ONE row per integration kind. Column notes
// kept here rather than as SQL comments so the DDL text
// stays identical to brain/schema.js's fresh-install copy
// (tests-integration/migration-baseline-parity.test.js compares sqlite_master.sql
// whitespace-normalized):
//   kind            'slack' | 'gmail' | 'calendar' | 'mcp_gateway' | 'github'
//   state           'ok' | 'degraded' | 'reconnect_required' | 'disabled' | 'unknown'
//   last_ok_at_ms   only advances on a good report
//   last_error      last failure text, truncated to 500 chars by brain/connection-store.js
//   detail_json     {team_id, user_id, expires_at_ms} | {accounts} | {port, servers, unhealthy}
//                   — NEVER a token; the store refuses a credential-looking key at any depth
// `unknown` is a READ state: a kind with no row reads as 'unknown' and the store
// never writes it. Additive + idempotent (CREATE ... IF NOT EXISTS), so a second
// run — including the invariant-repair rerun path in brain.js — changes nothing.
function ensureConnectionSchema(d) { // Five kinds (github); see brain/github-connection-schema.js
  d.exec(`
    CREATE TABLE IF NOT EXISTS connections (
      kind TEXT PRIMARY KEY CHECK (kind IN ('slack','gmail','calendar','mcp_gateway','github')),
      state TEXT NOT NULL CHECK (state IN ('ok','degraded','reconnect_required','disabled','unknown')),
      last_ok_at_ms INTEGER,
      last_error TEXT,
      last_error_at_ms INTEGER,
      detail_json TEXT NOT NULL DEFAULT '{}',
      updated_at_ms INTEGER NOT NULL
    )
  `);
}

// --- Migration 95 ---------------------------------
// The chat thread record plus the two per-assistant-message columns
// it adds. Column notes kept here rather than as SQL
// comments so the DDL text stays identical to brain/schema.js's fresh-install
// copy (tests-integration/migration-baseline-parity.test.js compares
// sqlite_master.sql whitespace-normalized):
//   id              = chat_messages.session_id; the Home conversation is 'default'
//   kind            home | chat | review | job | slack — derived from the id shape
//                   by brain/chat-thread-store.js's classifyThreadId
//   ref             review: CTM session id; job: job id; slack: 'team:channel:thread_ts'
//   archived_at_ms  NULL = live; Home is never archived
//   chat_messages.context_sources_json: the de-duplicated injected-source
//                   list, JSON, NULL when the turn injected nothing
//   chat_messages.stop_reason: 'tool_budget' | 'turn_budget' |
//                   'timeout' | NULL
// Additive + idempotent: the CREATE is IF NOT EXISTS, and each ALTER is guarded
// by a PRAGMA probe (SQLite has no ADD COLUMN IF NOT EXISTS), so a second run —
// including the invariant-repair rerun path in brain.js — changes nothing.
function ensureChatThreadSchema(d) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS chat_threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('home','chat','review','job','slack')),
      ref TEXT,
      pinned INTEGER NOT NULL DEFAULT 0,
      archived_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    )
  `);
  if (!_hasColumn(d, 'chat_messages', 'context_sources_json')) {
    d.exec('ALTER TABLE chat_messages ADD COLUMN context_sources_json TEXT');
  }
  if (!_hasColumn(d, 'chat_messages', 'stop_reason')) {
    d.exec('ALTER TABLE chat_messages ADD COLUMN stop_reason TEXT');
  }
}

// Migration 96: skills/skill-schedule.js owns the key set (the sync planner strips
// with the same function). Malformed JSON keeps its bytes; an unchanged row is not
// rewritten, so a rerun writes nothing.
function stripSkillScheduleConfigKeys(d) {
  const rows = d.prepare('SELECT id, trigger_config FROM skills WHERE trigger_config IS NOT NULL').all();
  if (rows.length === 0) return 0;
  const update = d.prepare('UPDATE skills SET trigger_config = ? WHERE id = ?');
  const apply = d.transaction(() => {
    let changed = 0;
    for (const row of rows) {
      let config = null;
      // expected: a legacy trigger_config that is not JSON has nothing to strip.
      try { config = JSON.parse(row.trigger_config); } catch { config = null; }
      if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
      const kept = stripSkillScheduleKeys(config);
      if (Object.keys(kept || {}).length === Object.keys(config).length) continue;
      update.run(kept === null ? null : JSON.stringify(kept), row.id);
      changed += 1;
    }
    return changed;
  });
  return apply();
}

// Schema invariants live in ./migration-invariants (extracted so this factory stays under its
// function-size budget); the module composes BOTH owning modules' invariant families.
const { SCHEMA_INVARIANTS } = require("./migration-invariants");
assertMigrationRegistry('memda', MIGRATIONS);

  return {
    createTaskLedgerTables,
    ensureModelFactsSeeded,
    healExecutionShapedSkillTriggers,
    MIGRATIONS,
    SCHEMA_INVARIANTS,
    SCHEMA_VERSION: releaseSchemaContract().targets.memda,
    PROJECT_JOURNAL_OPEN_WORK_LIMIT,
  };
}

// The capture DDL is exported by brain/schema.js as BRAIN_SYNC_DDL /
// ensureBrainSyncSchema (98) / V2 (104) / V3 (105); the ladder reaches them lazily above so
// this module never requires schema.js at load time (that would be the only require cycle in memda).

module.exports = createMigrationsModule;
// Statics on the factory, for callers that hold the module rather than a built
// instance (brain/schema-ensures.js is the only one, and it requires this file
// lazily inside its run()). Mirrors job-store.js's
// `module.exports.migrateLegacyScheduledWork = ...`.
// The migration-94 job seed lives here because the fresh-install `ensures`
// list (brain/schema-ensures.js) is the one vehicle both the fresh and the upgrade
// path run — a seed that lived only in MIGRATIONS[94] would exist on an upgraded
// brain and be missing on a brand-new one.
module.exports.ensureSlackInboundJobSeed = ensureSlackInboundJobSeed;
// The migration-94-side gws job seed,
// shared with the boot `ensures` list for exactly the reason above — the hub brain
// already ran 94, so only the every-open list can hand its disabled skill row and
// missing schedule to the jobs engine.
module.exports.ensureGwsWorkspaceJobSeed = ensureGwsWorkspaceJobSeed;
module.exports.GWS_JOB_ID = GWS_JOB_ID;
// Migration 57's body, shared with the boot `ensures`
// list (brain/schema-ensures.js). A migration body runs once per ladder, so a
// column dropped by a LATER CTM v2 purge was never healed; the ensures list runs
// on every open.
module.exports.ensureContextSnapshotMessagesJson = ensureContextSnapshotMessagesJson;
module.exports.SLACK_INBOUND_JOB_ID = SLACK_INBOUND_JOB_ID;
module.exports.SLACK_INBOUND_JOB_CONFIG = SLACK_INBOUND_JOB_CONFIG;
// The exact table set migration 97 drops, so the migration test asserts
// against the same list the ladder executes rather than a re-typed copy.
module.exports.RETIRED_TABLES = RETIRED_TABLES;
// The migration-99 drop, exported so the tail-step test asserts against the
// same list the ladder executes rather than a re-typed copy.
module.exports.RETIRED_TASK_LEDGER_TABLES = RETIRED_TASK_LEDGER_TABLES;
module.exports.RETIRED_TASK_LEDGER_INDEXES = RETIRED_TASK_LEDGER_INDEXES;
