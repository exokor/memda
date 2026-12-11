'use strict';

// Lead-cost routing: the helper-rules record — three tables and one
// seeded kv row. The DDL is a plain string with two callers rather than an exec-in-place,
// exactly like brain/schema.js's ensureBrainSyncSchema: `MIGRATIONS[100]` runs it on an
// existing brain walking the ladder forward, and the runner's `ensures` list
// (brain/schema-ensures.js) runs it on a fresh install, which stamps SCHEMA_VERSION
// directly and never replays a migration body. Both paths execute the SAME text, which is
// what tests-integration/migration-baseline-parity.test.js compares.
//
// Migration IDs, once written, are never renumbered. Additive and idempotent: a second run
// changes nothing (IF NOT EXISTS throughout, INSERT OR IGNORE for the seed).

const HELPER_RULES_DDL = `
CREATE TABLE IF NOT EXISTS helper_outcomes (
  id TEXT PRIMARY KEY,                      -- wait-watch: '<wait_id>:<worker_id>:<n>' ; explore: the delegation invocation id
  cell_key TEXT NOT NULL,                   -- wait-watch|default|<route_alias>  or  explore|default|<codex|claude>
  kind TEXT NOT NULL,                       -- 'wait-watch' | 'explore'
  seq INTEGER NOT NULL,                     -- per-cell sequence (trailing windows)
  label TEXT,                               -- wait-watch: useful | empty | late | silent_useful | silent_empty ; explore: NULL
  decision TEXT,                            -- wait-watch: KEEP_WAITING | WAKE_LEAD ; explore: open | handoff | fallback
  helper_usd REAL, lead_usd REAL,
  seconds_to_report REAL, reread_rate REAL, report_rows INTEGER,
  grade_json TEXT,                          -- the grader fills it; NULL here
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_helper_outcomes_cell ON helper_outcomes(cell_key, seq);
CREATE TABLE IF NOT EXISTS helper_rule_cells (
  cell_key TEXT PRIMARY KEY, kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'on',         -- on | off | probe   (missing row = on)
  user_veto INTEGER NOT NULL DEFAULT 0,     -- no probe while set
  metrics_json TEXT,
  state_changed_at TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS helper_rule_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, cell_key TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
  reason TEXT NOT NULL, evidence_json TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

// Lead-cost routing: migration 101's additive columns. The first cut kept
// only the derived label (`report_rows`), which is precisely what made the mislabelled earlier
// history impossible to correct — the observed inputs were thrown away. These three columns keep
// them: `worker_id` is the ctm_session_id the row is addressable by (`closeOutcomeByWorker`),
// `facts_json` is the facts object the label is re-derivable from, and
// `label_version` says which rule produced the stored decision (NULL facts ⇒ 1, the first-cut rows).
//
// SQLite has no `ADD COLUMN IF NOT EXISTS`, so the driver probes `PRAGMA table_info` per column —
// the same shape brain/recall-hints-migration.js uses. `MIGRATIONS[101]` runs this on an existing
// brain; the runner's ensures list runs it (right after migration 100's text) on a fresh install,
// so `baseline + stamp` and the ladder produce byte-identical schemas
// (tests-integration/migration-baseline-parity.test.js compares sqlite_master, and an ALTER
// rewrites the stored CREATE TABLE text, so this is load-bearing).
const HELPER_RULES_V2_COLUMNS = [
  ['worker_id', 'TEXT'],                          // ctm_session_id of the review worker (explore) or watched worker (wait-watch)
  ['facts_json', 'TEXT'],                         // the facts object; NULL on first-cut rows
  ['label_version', 'INTEGER NOT NULL DEFAULT 1'],
];
const HELPER_RULES_V2_INDEX = 'CREATE INDEX IF NOT EXISTS idx_helper_outcomes_worker ON helper_outcomes(worker_id)';

// The `helper_rules.relabelled_to` watermark — the label version the one-time relabel +
// recovery pass has already run for. Seeded at 1 (the first-cut version) so the FIRST run at
// LABEL_VERSION 2 does the recovery, and every later call is a no-op.
const RELABELLED_TO_KEY = 'helper_rules.relabelled_to';
const RELABELLED_TO_SEED = '1';

// Census measurement (the lead's own cost per burst): the explore rule's
// "handing off costs more than the lead was already spending" ceiling. Seeded, not
// hard-coded, so the panel and the evaluator read one number the user can move.
const LEAD_BURST_USD_KEY = 'helper_rules.lead_burst_usd';
const LEAD_BURST_USD_SEED = '0.46';

// The spot-check grader's pin. Seeded, not hard-coded at the call site, so the
// user can move it in kv_store and the grader follows — the ONE place a grader model id appears.
// No fallback is derived from it: an empty value stores the sample as `unavailable`.
const GRADER_MODEL_KEY = 'helper_rules.grader_model';
const GRADER_MODEL_SEED = 'claude-opus-5-5';

// Lead-cost routing: the
// v3 additions. Every launch produces one `helper_outcomes` row (kind `delegate`, key
// `delegate|<task_class>|<route>:<model>`), so the row itself — not a process-local map — has to
// carry the route, the model, the agent, the profile and the task card. `landed` is the
// boolean (always NULL here; the landing join fills it).
//
// Same `PRAGMA table_info` guard as v2 (SQLite has no `ADD COLUMN IF NOT EXISTS`), so an ALTER is
// skipped once the column exists and both callers (the ladder entry + the fresh-install ensures
// list) execute the same text — tests-integration/migration-baseline-parity.test.js compares
// sqlite_master, and an ALTER rewrites the stored CREATE TABLE text, so the ordering is load-bearing.
const HELPER_RULES_V3_COLUMNS = [
  ['route', 'TEXT'],                 // the provider route alias the worker was launched on
  ['model', 'TEXT'],                 // the model id the worker was launched with
  ['agent', 'TEXT'],                 // claude | codex | dsh
  ['worker_profile', 'TEXT'],        // legacy | implementation | review
  ['task_class', 'TEXT'],            // the task card's class, or the profile default
  ['task_size', 'TEXT'],             // S | M | L (null when the lead did not say)
  ['task_risk', 'TEXT'],             // low | high (null when the lead did not say)
  ['landed', 'INTEGER'],             // Landing join; NULL until then
];
// One stats query (readDelegateStats) indexes on exactly this tuple.
const HELPER_RULES_V3_INDEX = 'CREATE INDEX IF NOT EXISTS idx_helper_outcomes_route_class ON helper_outcomes(kind, task_class, route, model, created_at)';

// No sampling: one row per launch recording which route was chosen and why. The
// champion is the folded ladder result and needs no row of its own beyond `source`; an explicit
// route/model override carries the lead's `route_reason`. `source` is deliberately narrower than
// the first revision -- there is no sampler, so 'sampled' is not a legal
// value and the CHECK refuses it rather than letting a future caller invent traffic.
//
// `source` gains
// 'rule' -- the launch was resolved by an ACTIVE measured rule through the ladder's measured rung,
// with the rule's code-derived key in `reason` (or `skip:<skip_reason>:<key>` when the rule was
// consulted and skipped). Migration 123 rebuilds the table for a brain created before this
// widening; the text below is the ONE DDL both paths execute, so sqlite_master cannot drift.
const DELEGATE_ROUTE_DECISIONS_DDL = `
CREATE TABLE IF NOT EXISTS delegate_route_decisions (
  id TEXT PRIMARY KEY,                     -- uuid
  worker_id TEXT,                          -- ctm_session_id once launched; NULL when refused
  task_class TEXT NOT NULL, harness TEXT NOT NULL,
  champion_route TEXT NOT NULL, champion_model TEXT NOT NULL,
  chosen_route TEXT NOT NULL, chosen_model TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('champion','override','rule')),
  reason TEXT NOT NULL DEFAULT '',
  inputs_json TEXT NOT NULL,               -- { candidates: [{route, model, n, accepted, reworked, redone, failed, usd_p50}] }
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

// The cross-family grader pin (the seeding comes from the reachable listing). Seeded
// empty here so the kv row exists and the reader has one place to look; empty means "skip".
const GRADER_MODEL_ALT_KEY = 'helper_rules.grader_model_alt';
const GRADER_MODEL_ALT_SEED = '';

/** Idempotent, additive. Both the ladder (migration 100) and the fresh-install ensures call this. */
function ensureHelperRulesSchema(d) {
  if (!d || typeof d.exec !== 'function') return;
  d.exec(HELPER_RULES_DDL);
  // Same shape as brain.js's kv writes (INSERT ... ON CONFLICT): a plain INSERT OR IGNORE
  // so a value the user (or a later census) already wrote is never overwritten.
  const seedKv = d.prepare("INSERT OR IGNORE INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))");
  seedKv.run(LEAD_BURST_USD_KEY, LEAD_BURST_USD_SEED);
  seedKv.run(GRADER_MODEL_KEY, GRADER_MODEL_SEED);
}

/**
 * The migration-101 additions — `worker_id`, `facts_json`,
 * `label_version`, their index, and the `helper_rules.relabelled_to` watermark. Idempotent: each
 * ALTER is skipped once the column exists, the index is `IF NOT EXISTS`, and the seed is
 * `INSERT OR IGNORE`, so the invariant-repair rewind and the fresh-install ensures may re-run it
 * any number of times.
 */
function ensureHelperRulesSchemaV2(d) {
  if (!d || typeof d.exec !== 'function') return;
  // Migration 101 sits directly above 100, and the ensures list runs 100's text first, so the
  // table always exists on both paths; a bare handle still gets a complete v2 schema rather than
  // an "no such table" from the first ALTER.
  const readColumns = () => d.prepare('PRAGMA table_info(helper_outcomes)').all().map((row) => row.name);
  let present = new Set(readColumns());
  if (!present.size) {
    ensureHelperRulesSchema(d);
    present = new Set(readColumns());
  }
  for (const [name, type] of HELPER_RULES_V2_COLUMNS) {
    if (present.has(name)) continue;
    d.exec(`ALTER TABLE helper_outcomes ADD COLUMN ${name} ${type}`);
  }
  d.exec(HELPER_RULES_V2_INDEX);
  d.prepare("INSERT OR IGNORE INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))")
    .run(RELABELLED_TO_KEY, RELABELLED_TO_SEED);
}

/**
 * Lead-cost routing: the v3 additions — the eight outcome columns the
 * delegate row carries, their stats index, the `delegate_route_decisions` table and the
 * `helper_rules.grader_model_alt` seed. Exactly the v2 shape: idempotent (column probe /
 * `IF NOT EXISTS` / `INSERT OR IGNORE`), so both the ladder entry and the fresh-install ensures
 * list may re-run it any number of times.
 */
function ensureHelperRulesSchemaV3(d) {
  if (!d || typeof d.exec !== 'function') return;
  const readColumns = () => d.prepare('PRAGMA table_info(helper_outcomes)').all().map((row) => row.name);
  let present = new Set(readColumns());
  if (!present.size) {
    // A bare handle gets the complete schema rather than "no such table" from the first ALTER:
    // v1 creates the table, v2 adds its columns, and this function then adds the v3 ones.
    ensureHelperRulesSchema(d);
    ensureHelperRulesSchemaV2(d);
    present = new Set(readColumns());
  }
  for (const [name, type] of HELPER_RULES_V3_COLUMNS) {
    if (present.has(name)) continue;
    d.exec(`ALTER TABLE helper_outcomes ADD COLUMN ${name} ${type}`);
  }
  d.exec(HELPER_RULES_V3_INDEX);
  d.exec(DELEGATE_ROUTE_DECISIONS_DDL);
  d.prepare("INSERT OR IGNORE INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))")
    .run(GRADER_MODEL_ALT_KEY, GRADER_MODEL_ALT_SEED);
}

// The v4
// addition. The program verdict the spot-check grader derives for a delegate row is stored on the
// row as opaque JSON (`verdict_json`) — no shape is promised here, the writer owns it — and
// `helper_rules.pv_version` is the verdict/label version the writer stamps and the reader groups on,
// seeded at 1 so the FIRST v4 run is the one that writes it and every later call is a no-op.
//
// Same `PRAGMA table_info` guard as v2/v3 (SQLite has no `ADD COLUMN IF NOT EXISTS`), so the ALTER
// is skipped once the column exists and both callers (the ladder entry + the fresh-install ensures
// list) execute the same text — tests-integration/migration-baseline-parity.test.js compares
// sqlite_master, and an ALTER rewrites the stored CREATE TABLE text, so the ordering is load-bearing.
const HELPER_RULES_V4_COLUMNS = [
  ['verdict_json', 'TEXT'],          // the writer fills it; NULL here
];
const PV_VERSION_KEY = 'helper_rules.pv_version';
const PV_VERSION_SEED = '1';

/**
 * weight-space-programming-grader-routing: the v4 additions — the
 * `verdict_json` column and the `helper_rules.pv_version` seed. Exactly the v2/v3 shape: idempotent
 * (column probe / `INSERT OR IGNORE`), so both the ladder entry and the fresh-install ensures list
 * may re-run it any number of times.
 */
function ensureHelperRulesSchemaV4(d) {
  if (!d || typeof d.exec !== 'function') return;
  const readColumns = () => d.prepare('PRAGMA table_info(helper_outcomes)').all().map((row) => row.name);
  let present = new Set(readColumns());
  if (!present.size) {
    // A bare handle gets the complete schema rather than "no such table" from the ALTER:
    // v1 creates the table, v2 and v3 add their columns, and this function then adds the v4 one.
    ensureHelperRulesSchema(d);
    ensureHelperRulesSchemaV2(d);
    ensureHelperRulesSchemaV3(d);
    present = new Set(readColumns());
  }
  for (const [name, type] of HELPER_RULES_V4_COLUMNS) {
    if (present.has(name)) continue;
    d.exec(`ALTER TABLE helper_outcomes ADD COLUMN ${name} ${type}`);
  }
  d.prepare("INSERT OR IGNORE INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))")
    .run(PV_VERSION_KEY, PV_VERSION_SEED);
}

// The v5 change.
// `delegate_route_decisions.source`'s CHECK gains 'rule' (a measured-rung win). SQLite cannot alter
// a CHECK, so an existing table is REBUILT: created anew from the SAME `DELEGATE_ROUTE_DECISIONS_DDL`
// text (so sqlite_master matches the fresh-install shape byte for byte, whitespace-normalized), its
// rows copied, the old table dropped. Idempotent by inspection: the probe short-circuits once the
// live DDL already admits 'rule', so the ladder step and the boot `ensures` entry may both re-run it.
// No index rides this table, so the rename/copy/drop needs no index recreation.
const DELEGATE_ROUTE_DECISIONS_STAGING = 'delegate_route_decisions__v122';
function ensureHelperRulesSchemaV5(d) {
  if (!d || typeof d.exec !== 'function' || typeof d.prepare !== 'function') return;
  const row = d.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'delegate_route_decisions'").get();
  if (!row || typeof row.sql !== 'string') return;
  // Probe the WIDENED literal: the pre-widening text carries only 'champion','override'.
  if (row.sql.includes("'rule'")) return;
  d.transaction(() => {
    d.exec(`ALTER TABLE delegate_route_decisions RENAME TO ${DELEGATE_ROUTE_DECISIONS_STAGING}`);
    d.exec(DELEGATE_ROUTE_DECISIONS_DDL);
    d.exec(`INSERT INTO delegate_route_decisions SELECT * FROM ${DELEGATE_ROUTE_DECISIONS_STAGING}`);
    d.exec(`DROP TABLE ${DELEGATE_ROUTE_DECISIONS_STAGING}`);
  })();
}

module.exports = {
  DELEGATE_ROUTE_DECISIONS_DDL,
  DELEGATE_ROUTE_DECISIONS_STAGING,
  ensureHelperRulesSchemaV5,
  GRADER_MODEL_ALT_KEY,
  GRADER_MODEL_ALT_SEED,
  HELPER_RULES_V3_COLUMNS,
  HELPER_RULES_V3_INDEX,
  ensureHelperRulesSchemaV3,
  HELPER_RULES_V4_COLUMNS,
  PV_VERSION_KEY,
  PV_VERSION_SEED,
  ensureHelperRulesSchemaV4,
  GRADER_MODEL_KEY,
  GRADER_MODEL_SEED,
  HELPER_RULES_DDL,
  HELPER_RULES_V2_COLUMNS,
  HELPER_RULES_V2_INDEX,
  LEAD_BURST_USD_KEY,
  LEAD_BURST_USD_SEED,
  RELABELLED_TO_KEY,
  RELABELLED_TO_SEED,
  ensureHelperRulesSchema,
  ensureHelperRulesSchemaV2,
};
