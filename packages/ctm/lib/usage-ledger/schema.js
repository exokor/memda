'use strict';

// usage.db schema. One file, one writer:
// the dedicated usage-ledger worker is the only thread that opens this file
// read-write; readers use the read pool with readonly:true.
//
// ALL DDL lives in createV1/createV2 and is reachable ONLY through
// createMigrationRunner -- that is what tools/ddl-outside-runner-lint.js requires, and
// why this file is listed in lint/ddl-outside-runner.config.json's `sanctioned`
// array. Nothing else in this module (or store.js) may exec DDL.
//
// The offset column is named `read_offset` (not `offset`, because
// `offset` is an SQL keyword -- the alias would have to be quoted at every use
// site). `read_offset` is the same byte cursor.

const { createMigrationRunner, pragmaVersionStore } = require('@memda/shared/db-migration-runner');

const USAGE_LEDGER_SCHEMA_VERSION = 9;

// The complete v1 schema, in one place. Each statement is idempotent
// (IF NOT EXISTS) so a re-run of the baseline against a partially-created file
// converges instead of throwing; the runner's isFresh path calls this once.
function createV1(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_files (
      file_id INTEGER PRIMARY KEY, source_path TEXT NOT NULL UNIQUE, provider TEXT NOT NULL CHECK(provider IN ('claude','codex')),
      session_id TEXT, agent_id TEXT NOT NULL DEFAULT '', head_sha256 TEXT, read_offset INTEGER NOT NULL DEFAULT 0, size_seen INTEGER NOT NULL DEFAULT 0,
      mtime_ms INTEGER NOT NULL DEFAULT 0, parser_version INTEGER NOT NULL, state_json TEXT,
      skipped_lines INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','current','error')),
      error TEXT, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_files_session ON usage_files(session_id);

    CREATE TABLE IF NOT EXISTS usage_calls (
      call_key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '', prompt_id TEXT,
      ts INTEGER NOT NULL, model TEXT, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL,
      cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL, reasoning INTEGER NOT NULL DEFAULT 0,
      output_final INTEGER NOT NULL, basis TEXT NOT NULL DEFAULT 'record', cost_micros INTEGER, price_version TEXT,
      source_file_id INTEGER NOT NULL, line_offset INTEGER NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS usage_calls_session_ts ON usage_calls(session_id, ts, call_key);

    CREATE TABLE IF NOT EXISTS usage_prompts (
      session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, ts INTEGER NOT NULL, preview TEXT,
      PRIMARY KEY(session_id, prompt_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS usage_spawns (
      session_id TEXT NOT NULL, tool_use_id TEXT NOT NULL, prompt_id TEXT,
      PRIMARY KEY(session_id, tool_use_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS usage_agents (
      session_id TEXT NOT NULL, agent_id TEXT NOT NULL, parent_agent_id TEXT, parent_tool_use_id TEXT,
      agent_type TEXT, description TEXT,
      PRIMARY KEY(session_id, agent_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS usage_rollup (
      session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, agent_id TEXT NOT NULL, model TEXT NOT NULL,
      calls INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, output_lower_bound INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL, reasoning INTEGER NOT NULL,
      cost_micros INTEGER, unpriced_calls INTEGER NOT NULL, first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL,
      PRIMARY KEY(session_id, prompt_id, agent_id, model)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS usage_session_reported (
      session_id TEXT PRIMARY KEY, total_cost_usd REAL, model_usage_json TEXT NOT NULL, observed_line_offset INTEGER NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS usage_backfill_runs (
      run_id INTEGER PRIMARY KEY, parser_version INTEGER NOT NULL, reason TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('queued','running','paused','done','failed')), files_total INTEGER, files_done INTEGER NOT NULL DEFAULT 0,
      bytes_total INTEGER, bytes_done INTEGER NOT NULL DEFAULT 0, calls_upserted INTEGER NOT NULL DEFAULT 0,
      started_at INTEGER, finished_at INTEGER, error TEXT
    );

    CREATE TABLE IF NOT EXISTS usage_backfill_queue (
      run_id INTEGER NOT NULL, ord INTEGER NOT NULL, source_path TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
      done INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(run_id, ord)
    ) WITHOUT ROWID;
  `);
}

// v2: an index on usage_calls(source_file_id). The reset path in
// store.js re-reads a file's facts with
//   SELECT DISTINCT session_id FROM usage_calls WHERE source_file_id = ?
//   DELETE FROM usage_calls WHERE source_file_id = ?
// and neither statement can use the existing PK (call_key) or
// usage_calls_session_ts index, so both were full table scans. This is
// pure DDL (no data rewrite), so the step is inherently re-run safe.
function createV2(db) {
  db.exec('CREATE INDEX IF NOT EXISTS usage_calls_source_file ON usage_calls(source_file_id)');
}

// v3: response identity and prompt provenance.
//
//   * usage_calls.request_id -- the provider's requestId as EVIDENCE. It is no longer part
//     of call_key: historical transcripts carry usage records and NO
//     requestId at all, so an identity that required one discarded every response.
//   * usage_calls.identity_conflict -- 1 when two snapshots of one response identity carried
//     DIFFERENT nonempty request_id/model evidence. The row is never re-labelled silently.
//   * usage_prompts.provider_message_digest -- sha256 of the source row's own uuid (the
//     shared providerMessageDigestFor formula), stored BESIDE the `prompt_id` compatibility
//     alias so a source uuid and a preferred promptId cannot collapse into one value silently.
//   * usage_prompts.kind/text/text_truncated -- 'human' | 'command' | 'compaction' (a
//     `/clear` or `/compact` boundary is not a human task) plus the prompt text: a
//     code-point-safe prefix of at most 64 KiB of UTF-8.
//   * source_file_id/line_offset on the derived metadata rows -- which transcript produced
//     this prompt/spawn/reported row, so a source-scoped reset replaces exactly what that
//     source wrote instead of leaving orphans beside it.
//   * usage_prompt_purges -- the DURABLE purge tombstone. A purge is user intent about a
//     prompt IDENTITY, not derived transcript metadata: it has to outlive the source-scoped
//     reset that deletes and re-creates the prompt row, or a replay would resurrect the text
//     the user asked to remove. A bare NULL preview cannot carry that state (a pre-v3 row has
//     no preview either), so the tombstone is its own row here and the NULL preview stays
//     what it always was -- a display hole -- instead of being overloaded to mean "purged".
//     Bounded by the number of prompts a user purges.
//   * usage_prompt_aliases -- every SOURCE identity an admitted prompt record carried. One
//     logical prompt can appear as several transcript records that share a preferred prompt id
//     but carry different source uuids (a re-delivered or rewritten row), and a single
//     provider_message_digest column on usage_prompts can only keep one of them. The alias
//     table keeps all of them per source file, so nothing collapses silently. Keyed by
//     (session_id, prompt_id, provider_message_digest, source_file_id): a re-read is a no-op
//     and a source reset deletes exactly its own aliases. A record with no source uuid (a
//     Codex rollout entry) has no alias to record and contributes none.
//   * usage_ledger_meta -- the ledger's own key/value facts. `revision` advances once per
//     transaction that actually CHANGED a fact, so a no-op read is distinguishable from a
//     change without diffing every table.
//
// NO task tables here: those belong to the next migration. Each step is guarded by a
// column/table presence probe, because SQLite has no `ALTER TABLE ... IF NOT EXISTS` and a
// partially-applied migration must converge on re-run.
function tableColumns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

function addColumnIfMissing(db, table, column, definition) {
  if (tableColumns(db, table).has(column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function createV3(db) {
  addColumnIfMissing(db, 'usage_calls', 'request_id', 'TEXT');
  addColumnIfMissing(db, 'usage_calls', 'identity_conflict', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'usage_prompts', 'provider_message_digest', 'TEXT');
  addColumnIfMissing(db, 'usage_prompts', 'kind', "TEXT NOT NULL DEFAULT 'human'");
  addColumnIfMissing(db, 'usage_prompts', 'text', 'TEXT');
  addColumnIfMissing(db, 'usage_prompts', 'text_truncated', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'usage_prompts', 'source_file_id', 'INTEGER');
  addColumnIfMissing(db, 'usage_prompts', 'line_offset', 'INTEGER');
  addColumnIfMissing(db, 'usage_spawns', 'source_file_id', 'INTEGER');
  addColumnIfMissing(db, 'usage_session_reported', 'source_file_id', 'INTEGER');
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_ledger_meta (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS usage_prompt_purges (
      session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, purged_at INTEGER,
      PRIMARY KEY(session_id, prompt_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS usage_prompt_aliases (
      session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, provider_message_digest TEXT NOT NULL,
      source_file_id INTEGER NOT NULL, line_offset INTEGER,
      PRIMARY KEY(session_id, prompt_id, provider_message_digest, source_file_id)
    ) WITHOUT ROWID;
    -- Source-scoped reset and lookup paths all filter on source_file_id, which is
    -- not a leading column of any of these primary keys: without an index each reset DELETEs by
    -- scanning the whole table, once per file. Index-leading on source_file_id keeps a reset
    -- proportional to the file's own rows.
    CREATE INDEX IF NOT EXISTS usage_prompts_source_file ON usage_prompts(source_file_id);
    CREATE INDEX IF NOT EXISTS usage_spawns_source_file ON usage_spawns(source_file_id);
    CREATE INDEX IF NOT EXISTS usage_session_reported_source_file ON usage_session_reported(source_file_id);
    CREATE INDEX IF NOT EXISTS usage_prompt_aliases_source_file ON usage_prompt_aliases(source_file_id);
  `);
}

// Durable task relations are intent, separate from replayable transcript facts.
function createV4(db) {
  addColumnIfMissing(db, 'usage_prompts', 'source_event_digest', 'TEXT');
  addColumnIfMissing(db, 'usage_prompts', 'content_fingerprint', 'TEXT');
  addColumnIfMissing(db, 'usage_prompt_purges', 'provider_message_digest', 'TEXT');
  addColumnIfMissing(db, 'usage_prompt_purges', 'source_event_digest', 'TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_task_sessions (
      ctm_session_id TEXT PRIMARY KEY, projection_revision INTEGER NOT NULL DEFAULT 0,
      fingerprint TEXT, canonical_generation INTEGER, ledger_revision INTEGER,
      complete INTEGER NOT NULL DEFAULT 0, updated_at INTEGER,
      canonical_available INTEGER NOT NULL DEFAULT 0, truncated INTEGER NOT NULL DEFAULT 0,
      ambiguous_count INTEGER NOT NULL DEFAULT 0, pending_count INTEGER NOT NULL DEFAULT 0
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS usage_task_turns (
      ctm_session_id TEXT NOT NULL, turn_key TEXT NOT NULL, canonical_turn_id TEXT,
      provider_session_id TEXT, prompt_id TEXT, provider_message_digest TEXT, source_event_digest TEXT,
      position_key TEXT NOT NULL, ts INTEGER, kind TEXT NOT NULL, text TEXT,
      text_truncated INTEGER NOT NULL DEFAULT 0, identity_basis TEXT NOT NULL,
      source_refs_json TEXT NOT NULL DEFAULT '[]', content_fingerprint TEXT,
      judge_context_fingerprint TEXT,
      rule_relation TEXT CHECK(rule_relation IN ('starts_new_task','continues_current_task')),
      rule_source TEXT, predecessor_turn_key TEXT,
      judge_relation TEXT CHECK(judge_relation IN ('starts_new_task','continues_current_task')),
      judge_probability REAL, judge_model TEXT, judge_fingerprint TEXT, judged_at INTEGER,
      judge_error TEXT, retry_after INTEGER NOT NULL DEFAULT 0, last_judge_attempt INTEGER NOT NULL DEFAULT 0,
      user_relation TEXT CHECK(user_relation IN ('starts_new_task','continues_current_task')),
      active_snapshot INTEGER NOT NULL DEFAULT 1, text_omitted INTEGER NOT NULL DEFAULT 0,
      unresolved_override INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(ctm_session_id,turn_key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS usage_task_turns_order ON usage_task_turns(ctm_session_id,position_key,turn_key);
    CREATE TABLE IF NOT EXISTS usage_task_source_refs (
      ctm_session_id TEXT NOT NULL, turn_key TEXT NOT NULL, provider_session_id TEXT NOT NULL, prompt_id TEXT NOT NULL,
      PRIMARY KEY(ctm_session_id,turn_key,provider_session_id,prompt_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS usage_task_source_ref_lookup ON usage_task_source_refs(ctm_session_id,provider_session_id,prompt_id);
    CREATE TABLE IF NOT EXISTS usage_prompt_purge_aliases (
      session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, provider_message_digest TEXT NOT NULL,
      PRIMARY KEY(session_id,prompt_id,provider_message_digest)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS usage_prompt_purge_events (
      session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, source_event_digest TEXT NOT NULL,
      PRIMARY KEY(session_id,prompt_id,source_event_digest)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS usage_prompt_purge_event_lookup ON usage_prompt_purge_events(session_id,source_event_digest);
    CREATE INDEX IF NOT EXISTS usage_prompt_purge_alias_digest ON usage_prompt_purge_aliases(session_id,provider_message_digest);
    CREATE INDEX IF NOT EXISTS usage_prompt_purge_message_digest ON usage_prompt_purges(session_id,provider_message_digest);
    CREATE INDEX IF NOT EXISTS usage_prompt_purge_event_digest ON usage_prompt_purges(session_id,source_event_digest);
  `);
  addColumnIfMissing(db, 'usage_task_turns', 'active_snapshot', 'INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'usage_task_turns', 'text_omitted', 'INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    CREATE INDEX IF NOT EXISTS usage_task_turns_current ON usage_task_turns(ctm_session_id,active_snapshot,position_key,turn_key);
    CREATE INDEX IF NOT EXISTS usage_task_turns_event ON usage_task_turns(ctm_session_id,source_event_digest);
    INSERT OR IGNORE INTO usage_task_source_refs(ctm_session_id,turn_key,provider_session_id,prompt_id)
      SELECT t.ctm_session_id,t.turn_key,json_extract(r.value,'$.session_id'),json_extract(r.value,'$.prompt_id')
      FROM usage_task_turns t,json_each(t.source_refs_json) r
      WHERE json_extract(r.value,'$.session_id') IS NOT NULL AND json_extract(r.value,'$.prompt_id') IS NOT NULL;
  `);
}

// v5 (Codex prompt attribution): the NATIVE turn id of a prompt, stored beside the
// event-derived identity. A Codex human event's identity is its own source-event digest
// (`codex-prompt:<digest>`), because one native turn can carry several human messages; the
// native turn id is a SEPARATE nullable fact, used by the read side to resolve a child
// call's explicit native root correlation only when it identifies exactly one canonical
// human. It is a pure column addition, so the step is inherently re-run safe, and the
// fill-forward upsert in store.js never re-points a row that already carries one.
function createV5(db) {
  addColumnIfMissing(db, 'usage_prompts', 'native_turn_id', 'TEXT');
}

// v6 (delegated-worker prompt attribution): the DELEGATION EDGE. One row per ACCEPTED
// `memda_delegate_implementation` / `memda_resume_worker` MCP call a lead transcript made,
// naming the worker CTM session (`result.ctm_session_id`) and the GENERATION of it the call
// launched, keyed by the lead's own session and the tool-call id. `prompt_id` is the lead
// prompt the call ran under, computed by exactly the rule a usage call on that same line
// carries, so the read side can move a worker's calls onto the prompt that launched them.
// It is a pure CREATE TABLE / CREATE INDEX step (no data rewrite), so it is inherently
// re-run safe.
function createV6(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_delegations (
      session_id TEXT NOT NULL, call_id TEXT NOT NULL, prompt_id TEXT,
      worker_ctm_session_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation >= 1),
      tool TEXT NOT NULL CHECK(tool IN ('delegate','resume')), ts INTEGER NOT NULL,
      source_file_id INTEGER NOT NULL, line_offset INTEGER NOT NULL,
      PRIMARY KEY(session_id, call_id)
    ) WITHOUT ROWID;
    -- The read side asks "which worker is this?" (worker -> its lead edge) and the store's
    -- source-scoped reset asks "which rows did this file write?"; neither is a prefix of the
    -- primary key, so each would otherwise scan the whole table.
    CREATE INDEX IF NOT EXISTS usage_delegations_worker ON usage_delegations(worker_ctm_session_id, generation);
    CREATE INDEX IF NOT EXISTS usage_delegations_source_file ON usage_delegations(source_file_id);
  `);
}

// v7 (usage-attribution follow-ups): the LAUNCH ATTEMPT. An edge
// (v6) exists only when the lead's transcript holds an ACCEPTED result, and a transport
// deadline destroys that result while the worker still starts -- exactly the case where
// the worker's usage then landed in `delegation_edge_missing`. The attempt is the other half
// of the launch: one row per `memda_delegate_implementation` / `memda_resume_worker` MCP call
// the lead MADE, whatever its result said, keyed by the lead's own session and tool-call id,
// carrying the exact arguments the call was made with (`arg_key`) so a legacy row can be
// matched on them. It is a pure CREATE TABLE / CREATE INDEX step (no data rewrite), so it is
// inherently re-run safe.
function createV7(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_delegation_attempts (
      session_id TEXT NOT NULL, call_id TEXT NOT NULL, prompt_id TEXT,
      -- 'delegate' | 'resume', the resolved DELEGATION_TOOLS family of the call's own tool name.
      tool TEXT NOT NULL CHECK(tool IN ('delegate','resume')),
      -- delegate: arguments.brief_path; resume: lower(arguments.ctm_session_id); NULL if absent.
      arg_key TEXT,
      ts INTEGER NOT NULL, source_file_id INTEGER NOT NULL, line_offset INTEGER NOT NULL,
      PRIMARY KEY(session_id, call_id)
    ) WITHOUT ROWID;
    -- The recovery lookup asks "which attempt names this call id?" and "which attempts used this
    -- argument?", neither of which is a prefix of the primary key; the store's source-scoped
    -- reset asks "which rows did this file write?".
    CREATE INDEX IF NOT EXISTS usage_delegation_attempts_key ON usage_delegation_attempts(tool, arg_key);
    CREATE INDEX IF NOT EXISTS usage_delegation_attempts_source_file ON usage_delegation_attempts(source_file_id);
  `);
}

// v8: the non-destructive re-read scratch
// state for CLAUDE files. Claude Code rewrites a large transcript after compaction -- it
// removes every row before the last compact boundary and renames a new file over the old
// path -- so a re-read from 0 sees FEWER rows than the reading that wrote the ledger's
// facts. Until this version the reset deleted the file's facts up front, which destroyed
// real, already-recorded usage (an earlier reset destroyed a run of real calls
// and every launch receipt). The two tables here make the re-read a snapshot refresh
// instead of a retraction while keeping today's safety for a fact whose row IS still
// present but which the new reading no longer emits:
//
//   * usage_reread_prior -- the keys of the file's prior facts, snapshotted on the first
//     slice of a re-read instead of deleting them. `fact_key` is the JSON array of the
//     fact's primary-key values in PK column order, so it is comparable as text and
//     rebuildable in SQL (json_array) and in JS (JSON.stringify) identically. `vendor_id`
//     is the provider id a fact can be matched against what the new reading OBSERVED;
//     NULL means the identity is an older form nothing can match (swept at EOF, which is
//     exactly today's behaviour for a stale key).
//   * usage_reread_seen -- the vendor ids the re-read actually SAW, in three kinds:
//     'response' (an assistant message.id), 'prompt' (the id of a row the parser accepted as a
//     prompt row -- never a later row of the same turn, which carries the same promptId) and
//     'tool_use' (a tool_use block id).
//
// Both are per-file scratch: they are cleared for the file in the same transaction as the
// slice that reaches EOF. They are bounded by that file's own fact count. Codex files never
// write here -- they keep the eager reset delete.
//
// It is a pure CREATE TABLE step (no data rewrite), so the migration is inherently re-run
// safe and idempotent.
function createV8(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_reread_prior (
      file_id INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('call','prompt','alias','spawn','delegation','attempt')),
      fact_key TEXT NOT NULL,     -- JSON array of the fact's primary-key values, in PK column order
      vendor_id TEXT,             -- NULL = not derivable (older identity form) -> swept at EOF
      PRIMARY KEY(file_id, kind, fact_key)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS usage_reread_seen (
      file_id INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('response','prompt','tool_use')),
      vendor_id TEXT NOT NULL,
      PRIMARY KEY(file_id, kind, vendor_id)
    ) WITHOUT ROWID;
  `);
}

// v9: `usage_files.provider` must admit
// 'dsh'. dsh spend has a source of its own -- the model proxy appends one row per completed
// lead request to `<dataDir>/dsh-usage/<ctmSessionId>.jsonl` -- and the ledger ingests that file
// under `provider='dsh'`, which the v1 CHECK `provider IN ('claude','codex')` refuses by SQLite
// itself. SQLite cannot ALTER a CHECK, so the table is REBUILT: rename, recreate with the widened
// CHECK, copy every row and every column, drop the staging table. v1 is left untouched: it stays the
// published record of the schema IT created.
//
// Idempotence is decided by the SCHEMA, never by the version counter: a table whose sqlite_master.sql
// already admits 'dsh' is left byte-for-byte alone. So a fresh file (the runner's isFresh path runs
// the whole baseline, v9 included), a restored snapshot, and a file that already took this step all
// converge on the same shape, and a re-run of the ladder body writes nothing.
//
// The recreate text is the table's OWN stored DDL with only the provider CHECK widened, so no column,
// default, ordinal position or other constraint can drift from what the database already has. Copying
// by position is what makes that mandatory, and `usage_files.file_id` is an INTEGER PRIMARY KEY
// (rowid alias), so the copy preserves every id `usage_calls.source_file_id` already points at.
//
// The v9 step writes DDL only: nothing here inserts a 'dsh' row.
const DSH_USAGE_FILES_TABLE = 'usage_files';
// The exact v1 text of the provider CHECK. v1 is frozen, so this literal is stable; a table whose DDL
// does not match it is refused rather than silently rebuilt with a guessed shape.
const PROVIDER_CHECK = "CHECK(provider IN ('claude','codex'))";
const PROVIDER_CHECK_DSH = "CHECK(provider IN ('claude','codex','dsh'))";

function tableSql(db, table) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return row && typeof row.sql === 'string' ? row.sql : null;
}

// The EXPLICIT indexes of a table, in creation order. A PRIMARY KEY's implicit autoindex has sql =
// NULL and must never be recreated by name, so it is filtered out. Captured BEFORE the rename, while
// each index's SQL still names the real table: ALTER TABLE RENAME would rewrite that reference to the
// staging name, and the DROP of the staging table takes the indexes with it.
function tableIndexes(db, table) {
  return db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table)
    .map((row) => ({ name: row.name, sql: row.sql }));
}

function createV9(db) {
  const sql = tableSql(db, DSH_USAGE_FILES_TABLE);
  if (!sql) return;                      // no such table: nothing to widen
  if (sql.includes("'dsh'")) return;     // already widened: idempotent on schema
  const widened = sql.split(PROVIDER_CHECK).join(PROVIDER_CHECK_DSH);
  if (widened === sql) {
    throw new Error(`v9: ${DSH_USAGE_FILES_TABLE} has no claude/codex provider CHECK to widen`);
  }
  const staging = `${DSH_USAGE_FILES_TABLE}__v9`;
  const indexes = tableIndexes(db, DSH_USAGE_FILES_TABLE);
  db.exec(`ALTER TABLE ${DSH_USAGE_FILES_TABLE} RENAME TO ${staging}`);
  db.exec(widened);
  db.exec(`INSERT INTO ${DSH_USAGE_FILES_TABLE} SELECT * FROM ${staging}`);
  db.exec(`DROP TABLE ${staging}`);
  for (const index of indexes) db.exec(index.sql);
}

// Built lazily on first use so merely requiring this module has no side effects
// (no module-level runner construction, no DDL, no env reads).
let _runner = null;

function runner() {
  if (!_runner) {
    _runner = createMigrationRunner({
      name: 'usage-ledger',
      // Runner contract (packages/shared/db-migration-runner.js): on the isFresh
      // path apply() calls baseline(db) then stamps targetVersion = max(migration
      // keys) -- it never replays the ladder. So `baseline` must produce the FULL
      // current shape (every version's DDL), and `migrations` is what an existing
      // file walks from its stored version up to targetVersion.
      migrations: {
        1: { up: createV1, label: 'v1' },
        2: { up: createV2, label: 'v2 source_file index' },
        3: { up: createV3, label: 'v3 response identity + prompt provenance' },
        4: { up: createV4, label: 'v4 prompt evidence + durable task relations' },
        5: { up: createV5, label: 'v5 prompt native turn id' },
        6: { up: createV6, label: 'v6 delegation edges' },
        7: { up: createV7, label: 'v7 delegation launch attempts' },
        8: { up: createV8, label: 'v8 claude re-read snapshot' },
        9: { up: createV9, label: 'v9 dsh provider' },
      },
      baseline: (db) => {
        createV1(db);
        createV2(db);
        createV3(db);
        createV4(db);
        createV5(db);
        createV6(db);
        createV7(db);
        createV8(db);
        // The baseline must produce the FULL current shape: for a fresh file this widens the v1
        // provider CHECK in place (the table is empty, so the rebuild is a no-op on data).
        createV9(db);
      },
      versionStore: pragmaVersionStore(),
    });
  }
  return _runner;
}

// True when the file has never been migrated: user_version is 0 AND the v1 anchor
// table is absent. A file with a usage_files table but user_version 0 (an
// interrupted first run) is NOT fresh -- the ladder re-runs from 1 in that case.
function isFreshUsageLedger(db) {
  const version = db.pragma('user_version', { simple: true }) || 0;
  if (version !== 0) return false;
  const row = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'usage_files'")
    .get();
  return !row;
}

function applyUsageLedgerSchema(db) {
  const applied = runner().apply(db, { isFresh: isFreshUsageLedger(db) });
  ensureUsageDbIdentity(db);
  return applied;
}

// For the box DB copy: usage.db is one of the five source DBs, so it carries its own one-row
// `memda_db_identity` (packages/shared/db-identity.js). Runs at schema apply (the ledger's open, in its
// worker — never a request path). `box_uuid` is '' because this store has no handle on CTM's
// `machine_self.box_uuid`; the shared module fills it once a later boot supplies one. The ledger dir is
// the opened file's own directory (an in-memory handle writes no ledger). Never throws.
function ensureUsageDbIdentity(db) {
  return require('@memda/shared/db-identity').ensureDbIdentity(db, { dbName: 'usage.db', boxUuid: '' });
}

module.exports = {
  USAGE_LEDGER_SCHEMA_VERSION,
  applyUsageLedgerSchema,
};
