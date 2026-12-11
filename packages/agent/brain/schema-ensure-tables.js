'use strict';

// Fresh-install DDL for the jobs / action-policy / connection / slack-cursor /
// chat-thread tables (migrations 91-95), extracted verbatim from brain/schema.js
// (file-size cap split). createTables() requires these and calls them in the same
// order as before; the text must stay identical, modulo whitespace, to the matching
// ensure*Schema body in brain/migrations.js -- see
// tests-integration/migration-baseline-parity.test.js.

// --- Migration 91 ---------------------------------
// The Jobs record — the fresh-install half of migration 91's DDL. Declared
// AFTER createTables() so the ddl#N ordinals of every earlier statement in
// this file stay put (tools/ddl-outside-runner-lint.js numbering), and hoisted
// so createTables() can call it. The text must stay identical, modulo
// whitespace, to migrations.js's ensureJobsSchema — see
// tests-integration/migration-baseline-parity.test.js.
//
// ORDERING: createTables() must call this BEFORE the two injected
// collaborators (ensureMemorySourceUniqueIndexOnly / createTaskLedgerTables).
// tests/brain-schema-module.test.js asserts no `exec` runs after
// ensureMemorySourceUniqueIndexOnly(), and its recording fake sees this
// function's own `d.exec(...)`. `jobs`/`job_runs` need neither helper, so the
// order is free — calling it last is what broke that guard.
function ensureJobTables(db) {
  db.exec(`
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
  db.exec('CREATE INDEX IF NOT EXISTS idx_jobs_due ON jobs(enabled, next_run_at_ms)');
  db.exec(`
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
  db.exec('CREATE INDEX IF NOT EXISTS idx_job_runs_job ON job_runs(job_id, started_at_ms DESC)');
}

// --- Migration 92 ---------------------------------
// The fresh-install half of migration 92's DDL: the owner's standing policy
// table (`action_policies`) and the durable approval record (`approvals`).
// Declared AFTER createTables() so the ddl#N ordinals of every earlier statement
// in this file stay put (tools/ddl-outside-runner-lint.js numbering), and hoisted
// so createTables() can call it. The text must stay identical, modulo
// whitespace, to migrations.js's ensureActionSchema — see
// tests-integration/migration-baseline-parity.test.js. The decision
// (idempotency_key is a PARTIAL unique index on the open row, not a column
// UNIQUE) is documented in full on ensureActionSchema.
function ensureActionTables(db) {
  db.exec(`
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
  db.exec(`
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
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_pending_key ON approvals(idempotency_key) WHERE state = 'pending'");
  db.exec('CREATE INDEX IF NOT EXISTS idx_approvals_state ON approvals(state, created_at_ms DESC)');
}

// --- Migration 93 ---------------------------------
// The fresh-install half of migration 93's DDL: the connection record
// (`connections`), ONE row per integration kind. Declared AFTER createTables() so
// the ddl#N ordinals of every earlier statement in this file stay put
// (tools/ddl-outside-runner-lint.js numbering), and hoisted so createTables() can
// call it. The text must stay identical, modulo whitespace, to migrations.js's
// ensureConnectionSchema — see tests-integration/migration-baseline-parity.test.js.
// GitHub connected accounts: the kind vocabulary is the FIVE-kind one; a database
// that predates github is rebuilt by migration 109 (brain/github-connection-schema.js),
// which copies every row into this exact text.
// The 'unknown' state is a READ state (a kind with no row), never written; the
// reasoning is documented in full on ensureConnectionSchema.
function ensureConnectionTables(db) {
  db.exec(`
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

// --- Migration 94 ---------------------------------
// The fresh-install half of migration 94's DDL: the Slack inbound page-walk
// record (`slack_cursors`), ONE row per (team_id, channel_id, lane). Declared
// AFTER createTables() so the ddl#N ordinals of every earlier statement in this
// file stay put (tools/ddl-outside-runner-lint.js numbering), and hoisted so
// createTables() can call it. The text must stay identical, modulo whitespace, to
// migrations.js's ensureSlackCursorSchema — see
// tests-integration/migration-baseline-parity.test.js. The seed half of migration
// 94 (the `system-slack-inbound` job) is NOT here: it reaches a fresh install
// through brain/schema-ensures.js, the one vehicle that runs on both paths; the
// reasoning is documented in full on ensureSlackInboundJobSeed.
function ensureSlackCursorTables(db) {
  db.exec(`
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

// --- Migration 95 ---------------------------------
// The fresh-install half of migration 95's DDL: the chat thread record
// (`chat_threads`), ONE row per conversation, keyed by the same value as
// `chat_messages.session_id`. Declared AFTER createTables() so the ddl#N
// ordinals of every earlier statement in this file stay put
// (tools/ddl-outside-runner-lint.js numbering), and hoisted so createTables() can
// call it. The text must stay identical, modulo whitespace, to migrations.js's
// ensureChatThreadSchema — see tests-integration/migration-baseline-parity.test.js.
//
// The two columns on `chat_messages` (context_sources_json, stop_reason) are
// declared inline on that CREATE TABLE instead, exactly like migrations 20 and 34
// did for parent_uuid and session_seq: both parity paths run createTables(), so
// inline is the only form that is identical on both; the guarded ALTERs in
// migration 95 exist for brains that predate the columns.
//
// The backfill (the Home row, plus one row per session that already has messages)
// is NOT here: it reaches a fresh install through brain/schema-ensures.js, the one
// vehicle that runs on both paths. The reasoning is documented in full on
// brain/chat-thread-store.js's backfillChatThreads.
function ensureChatThreadTables(db) {
  db.exec(`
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
}

module.exports = {
  ensureJobTables,
  ensureActionTables,
  ensureConnectionTables,
  ensureSlackCursorTables,
  ensureChatThreadTables,
};
