const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const runtimeKernel = require('./04-runtime-kernel');
const path = require('path');
const DOMAIN_SPLIT_RECLAIM_ERROR_BACKOFF_MS = 600_000;


function _resetRuntimeKernelTablesCallCountForTest() {
  S._ensureRuntimeKernelTablesCallCountForTest = 0;
}

function ensureRuntimeKernelTables(handle = syncOutbox.getDb()) {
  // ctm_runtime_events is 'telemetry'; ctm_runtime_turns/
  // input_envelopes/route_snapshots/approvals are 'core' (db-domains.js) — two
  // domains, two ensureTableSchema() calls. `handle` stays for call-site
  // compatibility; every current caller already passes getDb() (=== dbFor(...)
  // flag-off/pre-flip, and dbFor is the domain-correct upgrade post-flip).
  void handle;
  S._ensureRuntimeKernelTablesCallCountForTest += 1;
  writeLock.ensureTableSchema('ctm_runtime_events', runtimeKernel.runtimeKernelSchemaSql());
  writeLock.ensureTableSchema('ctm_runtime_turns', runtimeKernel.runtimeKernelCoreSchemaSql());
  for (const column of S.runtimeApprovalV2.COLUMN_MIGRATIONS) writeLock._safeAlterAddColumn('ctm_runtime_approvals', column);
  writeLock.dbFor('ctm_runtime_approvals').exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ctm_runtime_approvals_episode_active
      ON ctm_runtime_approvals(ctm_session_id, episode_key)
      WHERE episode_key != '' AND phase != 'terminal';
  `);
  for (const column of [
    "creation_auth_hash TEXT NOT NULL DEFAULT ''",
    'creation_expected_version INTEGER NOT NULL DEFAULT 1',
    "delivery_status TEXT NOT NULL DEFAULT 'none'",
    'delivery_attempt_no INTEGER NOT NULL DEFAULT 0',
    'delivery_claimed_at_ms INTEGER NOT NULL DEFAULT 0',
    'delivery_acked_at_ms INTEGER NOT NULL DEFAULT 0',
    "question_json TEXT NOT NULL DEFAULT '{}'",
    "protected_continuation_json TEXT NOT NULL DEFAULT ''",
    "protected_fallback_payload_json TEXT NOT NULL DEFAULT ''",
    "lifecycle_json TEXT NOT NULL DEFAULT '{}'",
  ]) writeLock._safeAlterAddColumn('ctm_runtime_external_interactions', column);
  writeLock.dbFor('ctm_runtime_external_interactions').exec(`
    CREATE TRIGGER IF NOT EXISTS trg_runtime_external_interactions_identity_immutable
      BEFORE UPDATE ON ctm_runtime_external_interactions
      WHEN OLD.interaction_id IS NOT NEW.interaction_id
        OR OLD.goal_id IS NOT NEW.goal_id OR OLD.ctm_session_id IS NOT NEW.ctm_session_id
        OR OLD.attempt_no IS NOT NEW.attempt_no OR OLD.contract_version IS NOT NEW.contract_version
        OR OLD.provider_turn_id IS NOT NEW.provider_turn_id OR OLD.tool_call_id IS NOT NEW.tool_call_id
        OR OLD.request_id IS NOT NEW.request_id OR OLD.operation_key IS NOT NEW.operation_key
        OR OLD.semantic_hash IS NOT NEW.semantic_hash OR OLD.kind IS NOT NEW.kind
        OR OLD.source IS NOT NEW.source OR OLD.origin IS NOT NEW.origin
        OR OLD.display_url IS NOT NEW.display_url OR OLD.message IS NOT NEW.message
        OR OLD.browser_json IS NOT NEW.browser_json OR OLD.completion_json IS NOT NEW.completion_json
        OR OLD.question_json IS NOT NEW.question_json
        OR OLD.protected_continuation_json IS NOT NEW.protected_continuation_json
        OR OLD.allowed_actions_json IS NOT NEW.allowed_actions_json
        OR OLD.creation_auth_hash IS NOT NEW.creation_auth_hash
        OR OLD.creation_expected_version IS NOT NEW.creation_expected_version
        OR OLD.deadline_at_ms IS NOT NEW.deadline_at_ms
      BEGIN SELECT RAISE(ABORT, 'runtime external interaction identity is immutable'); END;
  `);
  // Existing payload-bearing tables are intentionally not rebuilt on boot.
  // Physical erasure is a one-way operation owned by the staged migration CLI,
  // after its backup, shadow, absence, and explicit-confirmation gates pass.
  syncOutbox._invalidateTableExistsMemo(); // new tables may exist now
}

function _ensureGoalEvidenceSourceIdentity() {
  const d = writeLock.dbFor('ctm_runtime_goal_evidence');
  const table = d.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_runtime_goal_evidence'",
  ).get();
  if (!table) return false;
  const columns = d.prepare('PRAGMA index_info(idx_runtime_goal_evidence_source_event)').all()
    .sort((a, b) => a.seqno - b.seqno)
    .map((row) => row.name);
  if (columns.length === 2 && columns[0] === 'goal_id' && columns[1] === 'source_event_id') {
    return false;
  }
  const migrate = d.transaction(() => {
    d.exec(`
      DROP INDEX IF EXISTS idx_runtime_goal_evidence_source_event;
      CREATE UNIQUE INDEX idx_runtime_goal_evidence_source_event
        ON ctm_runtime_goal_evidence(goal_id, source_event_id);
    `);
  });
  if (typeof migrate.immediate === 'function') migrate.immediate();
  else migrate();
  return true;
}

// The
// durable lifecycle columns for terminal draft images. Kept OUT of the frozen
// _runMigrationsInner (lint/file-size.config.json) — a new ensure function is the sanctioned
// way to grow schema without touching that frozen body. state_version is the one lifecycle
// sequence; observed_provider_ordinal/provider_label keep real scanner evidence distinct from
// the overloaded legacy provider_ordinal staging rank (never inferred from it).
function _ensureTerminalDraftLifecycleColumns() {
  // Fresh monolithic databases start at the current schema version and do not replay v43.
  // Reconcile the same journal cancellation schema here before any owner projection runs.
  writeLock._safeAlterAddColumn('media_journal_applied', "request_session_id TEXT NOT NULL DEFAULT ''");
  writeLock._safeAlterAddColumn('media_journal_applied', "request_id TEXT NOT NULL DEFAULT ''");
  writeLock.ensureTableSchema('terminal_draft_request_cancellations', `
    CREATE TABLE IF NOT EXISTS terminal_draft_request_cancellations (
      session_id TEXT NOT NULL REFERENCES ctm_sessions(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      cancelled_at_ms INTEGER NOT NULL CHECK(cancelled_at_ms >= 0),
      PRIMARY KEY(session_id, request_id)
    ) STRICT;
  `);
  writeLock._safeAlterAddColumn('terminal_draft_images', 'state_version INTEGER NOT NULL DEFAULT 0 CHECK(state_version >= 0)');
  writeLock._safeAlterAddColumn('terminal_draft_images', 'observed_provider_ordinal INTEGER');
  writeLock._safeAlterAddColumn('terminal_draft_images', "provider_label TEXT NOT NULL DEFAULT ''");
  writeLock.ensureTableSchema('media_journal_applied', `
    CREATE INDEX IF NOT EXISTS idx_media_journal_applied_kind_attachment
      ON media_journal_applied(kind, attachment_id);
  `);
}

// worker_sessions: one row per delegated worker, one writer (delegate-worker.js + its retention
// helpers). New table only -- never an ALTER on the enrolled ctm_sessions/agent_sessions
// tables. Own function (not inlined in the frozen _runMigrationsInner) so that frozen
// function's own line count never grows.
function _ensureWorkerSessionsTable() {
  writeLock.ensureTableSchema('worker_sessions', `
    CREATE TABLE IF NOT EXISTS worker_sessions (
      ctm_session_id        TEXT PRIMARY KEY,
      parent_ctm_session_id TEXT NOT NULL DEFAULT '',
      parent_input          TEXT NOT NULL DEFAULT '',
      agent                 TEXT NOT NULL,
      route_alias           TEXT NOT NULL,
      model                 TEXT NOT NULL DEFAULT '',
      report_path           TEXT NOT NULL,
      created_at            TEXT NOT NULL,
      terminal_at           TEXT NOT NULL DEFAULT '',
      terminal_status       TEXT NOT NULL DEFAULT '',
      failure_json          TEXT NOT NULL DEFAULT '',
      consumed_at           TEXT NOT NULL DEFAULT '',
      acknowledged_at       TEXT NOT NULL DEFAULT '',
      hidden_at             TEXT NOT NULL DEFAULT '', launch_json TEXT NOT NULL DEFAULT '', runtime_json TEXT NOT NULL DEFAULT '', generation INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS worker_sessions_parent ON worker_sessions(parent_ctm_session_id); CREATE INDEX IF NOT EXISTS worker_sessions_route_terminal ON worker_sessions(route_alias, terminal_at DESC); CREATE INDEX IF NOT EXISTS worker_sessions_terminal_created ON worker_sessions(terminal_at, created_at);
  `);
  // The SCHEDULED hide time -- boot re-reads this column so
  // a restart between "went terminal" and "hide fired" re-arms at the ORIGINAL hide_at.
  writeLock._safeAlterAddColumn('worker_sessions', "hide_at TEXT NOT NULL DEFAULT ''");
}

// Boot-time backfill: a session whose
// import-generation cutover was already 'active' before this backfill landed never passes
// back through lib/memda-history-migrator-v2.js:497's per-activation
// rederiveTurnOwnership call, so a 'setup'-owned row positioned after that
// session's first human prompt stays damaged in storage forever. Same one-shot
// marker shape as REPAIR_MARKER above: settings marker in the base `settings`
// table via getDb() (never routed), v2 conversation tables via dbFor() (they may
// live in a split domain DB). The marker is written even when the backlog is
// empty, so an install with nothing to repair never re-scans every boot.
function _runSetupTurnOwnerBackfill() {
  try {
    const BACKFILL_MARKER = 'memda_setup_turn_owner_backfill_at';
    if (!syncOutbox.getDb().prepare('SELECT 1 FROM settings WHERE key = ?').get(BACKFILL_MARKER)) {
      const r = S.backfillSetupTurnOwners(writeLock.dbFor('conversation_text_items_v2'));
      syncOutbox.getDb().prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) "
        + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ).run(BACKFILL_MARKER, JSON.stringify(new Date().toISOString()));
      if (r.sessions > 0) {
        console.log(`[db] Backfilled turn owners for ${r.rowsRederived} setup rows in ${r.sessions} session(s) (one-shot; later imports stay correct)`);
      }
    }
  } catch (e) {
    console.error('[db] setup-turn-owner one-shot backfill failed:', e.message);
  }
}

// Every `CREATE INDEX IF NOT EXISTS` above lives INSIDE a `if (!hasThatTable)` create-only guard,
// so an index added to a CREATE TABLE block after that table already existed in the wild is never
// actually created on an existing database. It looks declared, it reads as declared, and it simply
// is not there.
//
// That is not hypothetical: an audit of a loaded install found declared indexes MISSING,
// including all four on prompt_executions and idx_agent_ctm_recency. The
// /api/prompt-executions query was therefore doing `SCAN prompt_executions` + `USE TEMP B-TREE FOR
// ORDER BY` — sorting every row and dragging its message_text through the sort to return the page —
// which blocked the main loop for seconds. With the already-declared idx_pe_executed present it is a
// SEARCH.
//
// So: re-run every index declaration idempotently on each boot, outside the create-only guards.
// CREATE INDEX IF NOT EXISTS is a no-op when the index is present, so the steady-state cost is nil;
// the one-off build is a single index build over the existing rows.
//
// The DDL comes from lib/schema-indexes.js, which is CAPTURED FROM sqlite_master on a freshly
// migrated database — SQLite's own normalized DDL. It is deliberately NOT re-parsed out of this
// file's source: a regex over the CREATE INDEX statements silently mangles the two shapes that
// actually matter here — the 5 PARTIAL indexes (dropping a `WHERE` turns
// idx_session_message_rows_message_uuid from a conditional UNIQUE into an unconditional one, which
// then throws UNIQUE-constraint violations on every empty message_uuid) and the EXPRESSION index
// idx_agent_ctm_recency (COALESCE(NULLIF(...)) — nested parens truncate to a syntax error).
// tests/schema-indexes.test.js regenerates the list from a fresh DB and fails on drift.
function declaredIndexStatements() {
  return require('../../lib/schema-indexes').REQUIRED_INDEXES;
}

function _ensureDeclaredIndexes(options = {}) {
  const indexes = Array.isArray(options.indexes) ? options.indexes : declaredIndexStatements();
  const dbForTable = typeof options.dbForTable === 'function' ? options.dbForTable : writeLock.dbFor;
  let created = 0;
  for (const idx of indexes) {
    try {
      // Route to the table's OWN domain handle (dbFor), not the base
      // `getDb()`/`_tableExists()` (which is base-only). Flag off / pre-flip this is
      // still the base handle, so behavior is unchanged. Post-flip, this both avoids
      // a false-negative "table missing" skip against the base file's retired stub
      // AND ensures the index lands in the same file the table actually lives in.
      const d = dbForTable(idx.table);
      // Skip retired tables (e.g. the dropped `sessions` table still has index DDL in old blocks) —
      // CREATE INDEX on a missing table throws and would abort the whole migration.
      const tableRow = d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?").get(idx.table);
      if (!tableRow) continue;
      const before = d.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name = ?").get(idx.name);
      if (before) continue;
      d.exec(idx.sql);
      created += 1;
    } catch (e) {
      // A single bad/legacy declaration must not brick startup — the DB is still usable without it.
      const classification = S.classifySqliteError(e);
      if (classification === 'sqlite_missing_relation') {
        syncOutbox._expectedSqlite(`declared-index:${idx.name}:missing`);
      } else {
        syncOutbox._reportDbError(`declared-index:${idx.name}`, e, {
          severity: 'error',
          classification,
          indexName: idx.name,
          table: idx.table,
        });
      }
    }
  }
  if (created > 0) console.log(`[db] ensured ${created} missing index(es) declared but absent on this database`);
  return created;
}

// --- Schema Version ---
function _getSchemaVersionOnHandle(d) {
  try {
    const row = d.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get();
    return row ? parseInt(row.value, 10) : 0;
  } catch (error) {
    if (S.classifySqliteError(error) === 'sqlite_missing_relation') {
      syncOutbox._expectedSqlite('schema-version:settings-missing');
      return 0;
    }
    syncOutbox._reportDbError('schema-version', error);
    throw error;
  }
}

function getSchemaVersion() {
  return _getSchemaVersionOnHandle(writeLock.dbFor('settings'));
}

function setSchemaVersion(version) {
  syncOutbox.getDb().prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES ('schema_version', ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).run(String(version));
}

/** Test seam only: stub a single ladder step (e.g. to inject a failure). */
function _setMigrationStepForTests(version, fn) {
  S._migrationSteps = Object.assign({}, S._migrationSteps, { [version]: fn });
}

// Pure ladder metadata for tools/migrate.js --status. v18 stays outside the registry while
// later migrations remain registered behind successful completion of that boundary.
function _getMigrationLadderInfo() {
  const ladderVersions = [...new Set([...Object.keys(S._migrationSteps).map(Number), 18])].sort((a, b) => a - b);
  return { ladderVersions, targetVersion: ladderVersions[ladderVersions.length - 1] };
}

function _applyRegisteredMigrationSteps(versions, { ensures = [], backup = null, allowSchemaAhead = false } = {}) {
  if (!versions.length) return;
  const ladderMigrations = {};
  for (const version of versions) {
    const step = S._migrationSteps[version];
    ladderMigrations[version] = { up: () => step(), label: `v${version}`, ownTransaction: true };
  }
  const config = {
    name: 'ctm',
    migrations: ladderMigrations,
    baseline: () => {},
    versionStore: { get: () => getSchemaVersion(), set: (_d, version) => setSchemaVersion(version) },
    ensures,
    log: console,
    // Per-call, never blanket: only the pre-v18 half is a deliberate SUB-ladder
    // (see migrateSchemaIfNeeded below). The post-v18 half IS CTM's real ladder and
    // stays fail-closed, so a database written by newer code is refused with
    // BRAIN_SCHEMA_AHEAD instead of being silently written to.
    allowSchemaAhead,
  };
  if (backup) config.backup = backup;
  const runner = S._createMigrationRunner(config);
  try {
    runner.apply(syncOutbox.getDb(), { isFresh: false });
  } catch (e) {
    if (e instanceof S._RunnerMigrationFailedError) {
      const dbPathForLog = S.currentDbPath || S.DEFAULT_DB_PATH;
      const fromVersion = getSchemaVersion();
      console.error(`[db] Schema migration to v${e.version} FAILED (db=${dbPathForLog}, from v${fromVersion}):`, e.cause && e.cause.message);
      console.error('[db] Stack:', e.cause && e.cause.stack);
      console.error(`[db] Halting migration ladder at v${e.version} — later versions were NOT attempted. Schema remains at v${fromVersion} (db=${dbPathForLog}).`);
      throw new S.MigrationFailedError(e.version, e.cause);
    }
    throw e;
  }
}

/**
 * Schema v13 enrolls legacy transcript owners for bounded row-coverage proof.
 * The cursor starts at zero deliberately: background reconciliation advances it
 * in indexed slices, while serving paths remain strictly read-only.
 */
function migrateToV13() {
  const d = syncOutbox.getDb();
  S.ensureCanonicalOwnershipMigrationSchema(d);
  if (writeLock._tableExists('transcript_files') && writeLock._tableExists('transcript_row_backfill_cursors')) {
    d.exec(`
      INSERT OR IGNORE INTO transcript_row_backfill_cursors
        (ctm_session_id, max_event_id, last_scanned, last_inserted, last_error, updated_at)
      SELECT DISTINCT ctm_session_id, 0, 0, 0, '', datetime('now')
        FROM transcript_files
       WHERE ctm_session_id IS NOT NULL AND ctm_session_id != ''
    `);
  }
  setSchemaVersion(13);
  console.log('[db] Schema migrated to v13 (canonical row ownership + read-only freshness)');
}

function migrateToV14() {
  S.conversationSourceRegistry.ensureConversationKernelTables(syncOutbox.getDb(), { resolveTableDb: (_d, table) => writeLock.dbFor(table) });
  setSchemaVersion(14);
  console.log('[db] Schema migrated to v14 (provider-neutral conversation commit kernel)');
}

function migrateToV15() {
  // Startup only installs the idempotent schema. Potentially large cursor/debt
  // enrollment is resumed by the existing post-boot migration scheduler.
  S.conversationSourceRegistry.ensureConversationKernelTables(syncOutbox.getDb(), { resolveTableDb: (_d, table) => writeLock.dbFor(table) });
  setSchemaVersion(15);
  console.log('[db] Schema migrated to v15 (durable incremental-import control plane)');
}

function ensureSessionSurfacePreferencesTable(d = syncOutbox.getDb()) {
  // session_surface_preferences is core; route via dbFor so a post-flip re-run of
  // this idempotent migration doesn't resurrect a stub in base. `d` kept for
  // call-site compatibility — every current caller passes the default.
  void d;
  writeLock.ensureTableSchema('session_surface_preferences', `
    CREATE TABLE IF NOT EXISTS session_surface_preferences (
      ctm_session_id TEXT PRIMARY KEY,
      agent_type TEXT NOT NULL DEFAULT '',
      surface TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'user',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (ctm_session_id) REFERENCES ctm_sessions(id) ON DELETE CASCADE
    );
  `);
}

function migrateToV16() {
  S.conversationSourceRegistry.ensureConversationKernelTables(syncOutbox.getDb(), { resolveTableDb: (_d, table) => writeLock.dbFor(table) });
  ensureSessionSurfacePreferencesTable();
  setSchemaVersion(16);
  console.log('[db] Schema migrated to v16 (canonical Memda submit order, purge, and session surfaces)');
}

/** Reconciles databases that reached v16 on either side of the parallel rollout. */
function migrateToV17() {
  return S._migrateToV17Impl({ getDb: syncOutbox.getDb, setSchemaVersion, ensureSessionSurfacePreferencesTable });
}

/**
 * Stage 3c-part-2 of the CTM main-loop / DB-lock "once-for-all" fix —
 * phase 1 (boot/enroll). It was provisionally called
 * "migrateToV15", but v15/v16/v17 were already claimed by unrelated
 * migrations (conversation kernel / session-surface-prefs / v16-rollout
 * reconciliation) that shipped on main after the doc was written — v18 is the
 * actual next free ladder slot.
 *
 * SAFETY GATING — read this before touching anything below:
 *   - CTM_DB_DOMAIN_SPLIT is DEFAULT-ON, so the enroll path below runs for every install —
 *     this is what makes the migration reachable for `npx create-memda` users at all.
 *   - CTM_DB_DOMAIN_SPLIT=0 (explicit kill switch): returns IMMEDIATELY.
 *     No file is opened beyond the base db already open for every other
 *     migration, no schema is created, nothing is renamed, no data moves —
 *     and, critically, setSchemaVersion(18) is NEVER called, so
 *     getSchemaVersion() stays < 18 forever while the flag is off. That means
 *     THIS EXACT FUNCTION is re-invoked, and re-no-ops, on every single boot
 *     — the migration stays PENDING rather than being silently marked done.
 *     The moment the flag is later flipped default-on for all users, the
 *     very next boot's call to this function does the real work instead of
 *     being skipped, because the version gate in migrateSchemaIfNeeded()
 *     never advanced past it.
 *   - CTM_DB_DOMAIN_SPLIT=1: opens (or reuses the cached) core.db/telemetry.db
 *     sibling handles via _getOrOpenDomainSiblingHandle() — the SAME
 *     loadSqliteDriver + installSqliteWriteLock + WAL + foreign_keys=ON
 *     recipe every other domain handle in this file uses — and delegates the
 *     actual boot/enroll work to lib/domain-split-migration.js's
 *     runBootEnroll(), which is pure/synchronous and does ONLY the cheap,
 *     idempotent phase 1 work (schema clone via real sqlite_master DDL, plus
 *     an immediate flip for a domain with zero rows — see that module's doc).
 *     schema_version only advances to 18 once that cheap step succeeds for
 *     BOTH domains; a partial failure leaves it < 18 so the next boot retries
 *     (idempotently — an already-enrolled/flipped domain short-circuits).
 *   - The COPY phase (potentially large, existing installs only) never runs
 *     here — the copy phase is a resumable, bounded, OFF-boot process;
 *     see lib/domain-split-migration.js's copyDomainStep/runCopyToCompletion
 *     and bin/run-domain-split-migration.js, driven independently of the
 *     schema-version ladder via ctm_domain_split_state's own phase column.
 */
function migrateToV18() {
  if (!S.isDomainSplitEnabled()) return; // flag off: total no-op, stays PENDING (see doc above)
  const domainSplitMigration = require('../../lib/domain-split-migration');
  const baseDb = syncOutbox.getDb();
  let domainHandles;
  try {
    domainHandles = {
      core: writeLock._getOrOpenDomainSiblingHandle('core'),
      telemetry: writeLock._getOrOpenDomainSiblingHandle('telemetry'),
    };
  } catch (e) {
    console.error('[db] Schema migration to v18 (domain split) FAILED to open sibling files (non-fatal, stays pending):', e.message);
    return;
  }
  const result = domainSplitMigration.runBootEnroll(baseDb, domainHandles);
  if (result.ok) {
    setSchemaVersion(18);
    console.log('[db] Schema migrated to v18 (domain split boot-enroll complete; core.db/telemetry.db reachable; copy/verify/flip continue off-boot via lib/domain-split-migration.js)');
  } else {
    console.error('[db] Schema migration to v18 (domain split boot-enroll) incomplete, staying pending:', JSON.stringify(result.domains));
  }
}

function migrateEvidenceSchema(implementation, table) {
  return implementation({ getEvidenceDb: () => writeLock.dbFor(table), setSchemaVersion });
}
function migrateToV19() { return migrateEvidenceSchema(S.sessionRuntimeEvidence.migrateShadow, 'session_runtime_shadow_observations'); }
function migrateToV20() { return migrateEvidenceSchema(S.sessionRuntimeEvidence.migrateAuthority, 'session_runtime_authority_observations'); } function migrateToV21() { return S._migrateToV21Impl({ getDb: syncOutbox.getDb, setSchemaVersion }); }
function migrateToV22() { return S._migrateToV22Impl({ getDb: () => writeLock.dbFor('transcript_events'), setSchemaVersion }); }
function migrateToV23() { return S._migrateToV23Impl({ getDb: syncOutbox.getDb, setSchemaVersion }); } function migrateToV24() { return S._migrateToV24Impl({ getDb: () => writeLock.dbFor('ctm_sessions'), setSchemaVersion }); }
function migrateToV30() {
  return S._migrateToV30Impl({ getDb: () => writeLock.getDomainDb('telemetry'), setSchemaVersion });
}
function migrateToV25() { return S._migrateToV25Impl({ getDb: () => writeLock.dbFor('conversation_text_items_v2'), setSchemaVersion }); } function migrateToV26() { return S._migrateToV26Impl({ getDb: () => writeLock.dbFor('conversation_text_items_v2'), setSchemaVersion }); } function migrateToV27() { return S._migrateToV27Impl({ getDb: () => writeLock.dbFor('conversation_text_items_v2'), setSchemaVersion }); } function migrateToV28() { return S._migrateToV28Impl({ getDb: () => writeLock.dbFor('review_repos'), setSchemaVersion }); } function migrateToV29() { return S._migrateToV29Impl({ getDb: () => writeLock.getDomainDb('telemetry'), setSchemaVersion }); } function migrateToV31() { return S._migrateToV31Impl({ getDb: () => writeLock.dbFor('conversation_text_items_v2'), setSchemaVersion, backfill: S.backfillTurnIndex }); } function migrateToV32() { return S._migrateToV32Impl({ getDb: () => writeLock.dbFor('conversation_text_items_v2'), setSchemaVersion, backfill: S.backfillTurnIndex }); } function migrateToV33() { return S._migrateToV33Impl({ getDb: () => writeLock.dbFor('source_archive_manifest'), setSchemaVersion }); } function migrateToV34() { return S._migrateToV34Impl({ getDb: () => writeLock.dbFor('transcript_files'), setSchemaVersion }); } // 10 minutes

function advanceDomainSplitMigration(options = {}) {
  if (!S.isDomainSplitEnabled()) return { done: true, reason: 'flag-off' };
  const mig = require('../../lib/domain-split-migration');
  const baseDb = syncOutbox.getDb();
  const batchSize = Math.max(1, Math.min(20000, Number(options.batchSize) || 500));
  mig.ensureSplitStateSchema(baseDb);
  // Reclaim (phase 5) config — read fresh on every call (never cached at module top level) so
  // tests and live installs can flip these env vars between ticks, matching the established
  // isDomainSplitEnabled()/dbFor() posture elsewhere in this file. Kill switch: default ON
  // (features are default-on; the env var is an opt-OUT, never a required opt-in). Grace:
  // default 72h — long enough that a rollback window is realistic, short enough that disk is
  // reclaimed within days rather than lingering forever.
  const RECLAIM_ENABLED = process.env.CTM_DB_DOMAIN_SPLIT_RECLAIM !== '0';
  const RECLAIM_GRACE_MS = Number(process.env.CTM_DB_DOMAIN_SPLIT_RECLAIM_GRACE_MS) || 259_200_000;
  let allDone = true;
  let anyDeferred = false;
  // Earliest timestamp (min across domains) at which a flipped-but-not-yet-reclaimed domain
  // becomes eligible for reclaim. Reported back to the caller (server.js's coop job) so it can
  // arm a single wake-up timer instead of polling every 4s for up to 72h — see the final return.
  let earliestReclaimAt = null;
  for (const domain of mig.EXTRACTABLE_DOMAINS) {
    let state = mig.getDomainSplitState(baseDb, domain);
    // Not enrolled yet (migrateToV18 hasn't completed boot-enroll for this domain) — leave it
    // for a later tick rather than forcing enroll here; boot-enroll owns that transition.
    if (!state) { allDone = false; continue; }
    if (state.classification_error
        || state.classification_hash !== mig.currentClassificationHash()) {
      let classificationDest;
      try {
        classificationDest = writeLock._getOrOpenDomainSiblingHandle(domain);
        state = mig.reconcileEnrolledDomain(baseDb, classificationDest, domain, state);
      } catch (e) {
        return {
          domain,
          phase: state.phase,
          done: false,
          stop: true,
          advanced: false,
          classificationBlocked: true,
          error: e.message,
        };
      }
    }
    if (state.phase === 'reclaimed') continue;
    if (state.phase === 'flipped') {
      // Terminal (as before) when the reclaim kill switch is off — deliberately does NOT set
      // allDone=false, matching the pre-reclaim behavior exactly.
      if (!RECLAIM_ENABLED) continue;
      const now = Date.now();
      const backoffUntil = S._reclaimErrorBackoffUntil.get(domain) || 0;
      const dueAt = (state.flipped_at || 0) + RECLAIM_GRACE_MS;
      if (now < backoffUntil) {
        // A prior reclaim attempt for this domain THREW; skip re-attempting until the backoff
        // expires. Still contributes to earliestReclaimAt (as the max of the two) so the driver
        // reports an honest "check back at" time instead of one that's already elapsed.
        const pendingUntil = Math.max(backoffUntil, dueAt);
        earliestReclaimAt = earliestReclaimAt === null ? pendingUntil : Math.min(earliestReclaimAt, pendingUntil);
        continue;
      }
      if (now < dueAt) {
        // Grace window not elapsed — do NOT set allDone=false: a flipped-awaiting-grace domain
        // must not keep the 4s driver loop spinning for up to 72h. The caller stops polling and
        // relies on reclaimPendingUntil to know when to check back.
        earliestReclaimAt = earliestReclaimAt === null ? dueAt : Math.min(earliestReclaimAt, dueAt);
        continue;
      }
      try {
        mig.reclaimDomain(baseDb, domain, { graceMs: RECLAIM_GRACE_MS });
        S._reclaimErrorBackoffUntil.delete(domain);
        // One domain reclaimed per tick, matching the driver's one-bounded-op-per-tick contract
        // (same as a copy batch / verify / flip below).
        return { domain, phase: 'reclaimed', done: false, advanced: true, step: 'reclaim', reclaimedTables: (state.table_list || []).length };
      } catch (e) {
        S._reclaimErrorBackoffUntil.set(domain, Date.now() + DOMAIN_SPLIT_RECLAIM_ERROR_BACKOFF_MS);
        return { domain, phase: state.phase, done: false, advanced: false, error: e.message, step: 'reclaim' };
      }
    }
    allDone = false;
    // A domain that has repeatedly failed verify (a busy install that can't converge online)
    // is deferred — skip it so the driver stops spinning and can advance any other domain.
    if ((S._domainVerifyFailStreak.get(domain) || 0) >= S.DOMAIN_SPLIT_VERIFY_DEFER_AFTER) {
      anyDeferred = true;
      continue;
    }
    let destDb;
    try { destDb = writeLock._getOrOpenDomainSiblingHandle(domain); }
    catch (e) { return { domain, phase: state.phase, done: false, advanced: false, error: e.message }; }
    try {
      if (state.phase === 'enrolled' || state.phase === 'copying') {
        // NB: unlike the manual CLI, the auto-driver deliberately does NOT take the whole-file
        // VACUUM-INTO pre-split backup — on a large live DB that is a long single op that would
        // monopolise the base owner-worker and stall firehose writes. It is redundant for online
        // recovery anyway: flipDomain only RENAMES the originals to _retired_split__* (kept until a
        // grace-guarded reclaim), so rollbackFlip un-renames them in-file if a flip must be undone.
        // Each copy tick stays a bounded batch.
        const r = mig.copyDomainStep(baseDb, destDb, domain, { batchSize });
        return { domain, phase: r.phase, done: false, advanced: true, step: 'copy', copied: r.copied };
      }
      if (state.phase === 'copied' || state.phase === 'verified') {
        // Converging cutover: reconcile the residual live-write drift the online INSERT-OR-IGNORE
        // copy can't propagate (in-place UPDATEs, DELETEs) and flip ATOMICALLY inside one base
        // write-lock transaction — the source is frozen for a brief one-time window (the
        // core copy is quick, while the telemetry merge dominates unless the
        // ATTACH fast-cutover gate skips the JS merge for unchanged tables), so a single merge-join makes the sibling
        // byte-exact and the rename+flag is a consistent snapshot. Replaces the old verify→flip
        // path, which could never converge a busy install. See lib/domain-split-migration.js
        // finalizeConvergingCutover.
        const f = mig.finalizeConvergingCutover(baseDb, destDb, domain);
        if (f.flipped) {
          S._domainVerifyFailStreak.delete(domain);
          return { domain, phase: 'flipped', done: false, advanced: true, step: 'flip', deltaTables: Object.keys(f.deltas || {}).length };
        }
        return { domain, phase: f.phase, done: false, advanced: false, reason: f.reason || 'finalize-noop' };
      }
    } catch (e) {
      // A finalize that THROWS (row-count / FK / rename anomaly) rolls its base transaction back —
      // the domain stays safely pre-flip. Track a fail streak so a persistently-failing finalize
      // (a real bug, not normal live drift) defers after DOMAIN_SPLIT_VERIFY_DEFER_AFTER attempts
      // instead of re-running every tick forever.
      const streak = (S._domainVerifyFailStreak.get(domain) || 0) + 1;
      S._domainVerifyFailStreak.set(domain, streak);
      return { domain, phase: state.phase, done: false, advanced: false, error: e.message, failStreak: streak, deferred: streak >= S.DOMAIN_SPLIT_VERIFY_DEFER_AFTER };
    }
    return { domain, phase: state.phase, done: false, advanced: false, reason: 'unknown-phase' };
  }
  // Nothing advanceable this pass: either everything is flipped (done) or the remaining
  // domains are deferred (stop the scheduler, but it's NOT a successful completion).
  if (anyDeferred && !allDone) return { done: false, stop: true, reason: 'deferred', advanced: false };
  // All domains flipped/reclaimed, but at least one is still awaiting its reclaim grace window
  // (or in error backoff) — report the earliest check-back time so the caller (server.js's coop
  // job) can arm a single wake-up timer instead of polling every tick for up to 72h.
  if (allDone && earliestReclaimAt) return { done: true, advanced: false, reclaimPendingUntil: earliestReclaimAt };
  return { done: allDone, advanced: false };
}

function runConversationSourceMigration(options = {}) {
  const legacy = S.runConversationSourceMigrationOnHandle(syncOutbox.getDb(), options);
  if (!legacy?.complete) return legacy;
  const incremental = S.runIncrementalImportControlPlaneMigration(syncOutbox.getDb(), options);
  if (!incremental?.complete) return incremental;
  return S.runMemdaSubmitOrderMigration(syncOutbox.getDb(), options);
}

function getMemdaSubmitOrderMigrationStatus() {
  return S.getMemdaSubmitOrderMigrationStatusOnHandle(syncOutbox.getDb());
}

function _ensureSmartRoutingSummaryTables(d = syncOutbox.getDb()) {
  // smart_routing_summaries is telemetry; route DDL via dbFor so this idempotent
  // ensure doesn't resurrect a base stub post-flip. `d` kept for call-site
  // compatibility (every current caller passes getDb()); the memo tracks the
  // resolved target, since that's where the ensure actually happened.
  void d;
  const target = writeLock.dbFor('smart_routing_summaries');
  if (S._smartRoutingSummaryTablesEnsuredDb === target && writeLock._tableExists('smart_routing_summaries')) return;
  target.exec(`
    CREATE TABLE IF NOT EXISTS smart_routing_summaries (
      ctm_session_id TEXT PRIMARY KEY,
      agent_type TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      latest_prompt TEXT NOT NULL DEFAULT '',
      latest_outcome TEXT NOT NULL DEFAULT '',
      routing_text TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      input_fingerprint TEXT NOT NULL DEFAULT '',
      message_count INTEGER NOT NULL DEFAULT 0,
      last_message_at TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0,
      llm_refreshed_at INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_smart_routing_summaries_updated
      ON smart_routing_summaries(updated_at DESC);
  `);
  syncOutbox._invalidateTableExistsMemo();
  S._smartRoutingSummaryTablesEnsuredDb = target;
}

function _ensureSessionModelPreferenceRoutingColumns(d = syncOutbox.getDb()) {
  // session_model_preferences is CORE — route the ALTERs to its flip-aware handle (post-flip the
  // table lives in core.db; a base getDb() ALTER hits "no such table"). `d` kept for call-site
  // compatibility; the column checks already resolve flip-aware via _tableHasColumn/_resolveTableDb.
  void d;
  const target = writeLock.dbFor('session_model_preferences');
  if (!writeLock._tableExists('session_model_preferences')) return;
  if (!writeLock._tableHasColumn('session_model_preferences', 'reasoning_effort')) {
    target.prepare('ALTER TABLE session_model_preferences ADD COLUMN reasoning_effort TEXT DEFAULT NULL').run();
  }
  if (!writeLock._tableHasColumn('session_model_preferences', 'smart_routing_mode')) {
    target.prepare("ALTER TABLE session_model_preferences ADD COLUMN smart_routing_mode TEXT DEFAULT ''").run();
  }
  if (!writeLock._tableHasColumn('session_model_preferences', 'smart_routing_agent_filter')) {
    target.prepare("ALTER TABLE session_model_preferences ADD COLUMN smart_routing_agent_filter TEXT DEFAULT ''").run();
  }
  if (!writeLock._tableHasColumn('session_model_preferences', 'smart_routing_updated_at')) {
    target.prepare("ALTER TABLE session_model_preferences ADD COLUMN smart_routing_updated_at TEXT DEFAULT ''").run();
  }
}

// The boot-time idempotent ensures that
// used to run 2-3x per boot at scattered call sites (createTables(), runMigrations(), and
// again post-ladder) are consolidated into one catalog, run exactly once per boot via the
// shared runner's runEnsures (WeakSet-deduped per db handle). Each entry is itself
// additionally idempotent (own WeakSet/IF NOT EXISTS), so this is belt-and-suspenders, not
// the only safety net. Lazy-required here (not at module top) to avoid load-order coupling.
function _bootEnsuresCatalog() {
  const mobileAuthStore = require('../../lib/mobile-auth-store');
  const mobilePushStore = require('../../lib/mobile-push-store');
  const feedbackStore = require('../../lib/feedback-store');
  // feedback-store.js/prompt-purge-store.js used to
  // `require('../db')` lazily to reach db.js's dbFor() for their own OTHER callers
  // (feedback report enrichment, the purge default resolver) — a static two-node
  // cycle with db.js once db.js entered dependency-lint's cycleScope, even though
  // lazy require avoided Node's actual load-order pitfall. Registering db.js's own
  // module.exports here (the one place db.js already requires each sibling, always
  // run before initDb() returns) inverts that direction: the sibling reaches db.js
  // via this registration instead of its own require, leaving a one-directional edge.
  feedbackStore.registerDbModule(S.__module.exports);
  require('../../lib/prompt-purge-store').registerDefaultDbModule(S.__module.exports);
  return [
    { label: 'queue-session-origin', run: () => require('../../lib/migrations/queue-session-origin').ensureQueueOriginSchema(writeLock.dbFor('session_queue_origin')) },
    { label: 'runtime-kernel-tables', run: (d) => ensureRuntimeKernelTables(d) },
    { label: 'terminal-draft-delivery-ledger-schema', run: () => require('../../lib/migrations/terminal-draft-delivery-ledger-schema').ensureTerminalDraftDeliveryLedgerSchema(writeLock.ensureTableSchema) },
    { label: 'transcript-history-indexes', run: () => S.ensureTranscriptHistoryIndexes(writeLock.dbFor('transcript_events')) },
    { label: 'session-model-preference-routing-columns', run: (d) => _ensureSessionModelPreferenceRoutingColumns(d) },
    // Regression: the durable launch-generation counter was created ONLY
    // by the v52 ladder step, but CTM_DB_DOMAIN_SPLIT=0 deliberately never stamps 18 — so a cold
    // flag-off boot stayed at schema 17 with no counter, and reserve() refused EVERY session
    // create with `coding_model_generation_unavailable` (missing table). The launch path needs the
    // counter on every boot, whatever the version ladder does, so its (single, migration-owned)
    // DDL runs here, on the same flip-aware handle reserve() reads: dbFor() — the core domain
    // handle when the split is on/flipped, the base handle when it is off or not yet flipped.
    // Schema-only: no version stamp, no floor seed, no reservation (see the migration module).
    // Deliberately generation-only: it must NOT run v51's native transport ensure here, because a
    // cold v17 boot may not have the v46 session_lead_token table that ensure validates against.
    { label: 'coding-session-launch-generations-schema', run: () => S.ensureCodingSessionLaunchGenerationSchema({ getDb: () => writeLock.dbFor('coding_session_launch_generations') }) },
    // The approved session-model-intent table is the same kind of core schema object the
    // launch path always needs, so its (single, migration-owned) DDL runs on EVERY boot whatever
    // the version ladder does — a cold CTM_DB_DOMAIN_SPLIT=0 boot stays at 17 with an exact, empty
    // intent table, so an empty read succeeds and a valid retained row survives untouched. The
    // ensure is deliberately schema-only: no version stamp, no v49 journal creation, no approval.
    { label: 'session-model-intent-schema', run: () => S.ensureSessionModelIntentSchema({ getDb: () => writeLock.dbFor('session_model_intent') }) },
    // Dependency order: auth schema before push (push's own ensure already calls
    // authStore.ensureMobileAuthSchema internally too), feedback last (independent).
    { label: 'mobile-auth-schema', run: (d) => mobileAuthStore.ensureMobileAuthSchema(d) },
    { label: 'mobile-push-schema', run: (d) => mobilePushStore.ensureMobilePushSchema(d) },
    { label: 'feedback-schema', run: (d) => feedbackStore.ensureFeedbackSchema(d) },
    { label: 'shell-provider-backfill', run: () => require('../../lib/migrations/v65-shell-provider-backfill').ensureShellProviderBackfill(writeLock.dbFor('ctm_sessions')) },
    // Both tables must already exist EMPTY by the time _reconcileDomainSplitClassificationAtBoot() runs below — a table lazily created AFTER core flipped is non-empty terminal drift that the safe-empty-addition auto-unpark must refuse, parking the domain DOMAIN_SPLIT_CLASSIFICATION_UNSAFE. Schema-only, on the flip-aware core handle: no role enable, no assignment, no seed, no version stamp.
    { label: 'hub-role-schema', run: () => require('../../lib/migrations/hub-role').ensureHubRoleSchema({ getDb: () => writeLock.dbFor('hub_role') }) },
    // The ensure-only
    // `population_assignment.authority_coordinator_ids_json` column — the authority's coordinator-id list
    // kept verbatim so a LOCAL machine-id re-key cannot fork the assignment digest. Runs strictly AFTER
    // `hub-role-schema` above, which creates `population_assignment` on the same core handle; the ALTER is
    // PRAGMA-guarded, so a second boot is a byte-for-byte no-op. Also reached on the hub-role store's own
    // ensure (lib/storage/hub-role-store.js#ensureHubRole), so a store-only caller that never boots grows it too.
    { label: 'population-authority-ids', run: () => require('../../lib/migrations/v98-population-authority-ids').ensurePopulationAuthorityIdsSchema({ getDb: () => writeLock.dbFor('population_assignment') }) },
    { label: 'population-history-schema', run: () => require('../../lib/migrations/population-history').ensurePopulationHistorySchema({ getDb: () => writeLock.dbFor('population_history_entries') }) },
    // Data repair, not schema — a
    // `git_push` grant target stored the owner's bare `master` verbatim, which the
    // push guard (asking with the canonical `refs/heads/master`) could never match. The fix repairs the
    // COMPARISON, so behaviour is already correct without this; the backfill just stops the store
    // carrying two spellings of one ref. Idempotent and ensure-only, on the programs/core domain handle
    // `program_grants` actually lives on (lib/program/membership.js#resolveProgramDb).
    { label: 'canonical-grant-refs', run: () => require('../../lib/migrations/v77-canonical-grant-refs').ensureCanonicalGrantRefs(writeLock.dbFor('programs')) },
    // The `session_lead_model.source` CHECK must admit 'ctm-default' on EVERY boot, whatever the ladder
    // does — a fresh create on the owner default writes that source, and v54 is frozen with
    // the narrow text. This PRE-v18 catalog pass only helps a database whose table ALREADY exists: on a
    // FRESH DB `session_lead_model` is created by ladder step 54 (_migrateToV54Impl), which runs LATER
    // in `migrateSchemaIfNeeded` — so `_tableSql()` returns null here, the ensure no-ops, and the
    // post-ladder direct call below is what actually guarantees the widen on every boot. Idempotence is
    // decided by the stored DDL, so a database that already took this step is left byte-for-byte alone.
    // Domain 'core', beside the pin store (lib/db-domain-tables.js), so it is routed to the same handle.
    { label: 'session-lead-model-ctm-default', run: () => require('../../lib/migrations/v80-session-lead-model-ctm-default').ensureSessionLeadModelCtmDefaultSchema({ getDb: () => writeLock.dbFor('session_lead_model') }) },
    // The prompt
    // provenance table — one row per delivered prompt, the SIBLING of the prompt-origin journal. The
    // CTM numbered ladder is frozen at v64 for this release line (packages/shared/release-schema.json), so this
    // is ENSURE-ONLY, on the flip-aware core handle — the same file as the ctm_sessions identity and
    // the ctm_prompt_origins journal it joins. Idempotence is by construction (IF NOT EXISTS).
    { label: 'prompt-provenance-schema', run: () => require('../../lib/migrations/v81-prompt-provenance').ensurePromptProvenanceSchema({ getDb: () => writeLock.dbFor('ctm_prompt_provenance') }) },
    // The owner-presence
    // tables — this machine's surfaces and the remote origin summaries a restart reads back. Same
    // ensure-only rule as the sibling above (the ladder is frozen at v64). Domain 'core', on the
    // flip-aware core handle — the same file as the ctm_sessions identity and the prompt-origin journal.
    { label: 'owner-presence-schema', run: () => require('../../lib/migrations/v82-owner-presence').ensureOwnerPresenceSchema({ getDb: () => writeLock.dbFor('owner_presence_surfaces') }) },
    // The two SIGNED
    // provenance columns on the v81 ctm_prompt_provenance table. ENSURE-ONLY, and it MUST stay AFTER
    // the v81 entry above — on a fresh database v81 is what creates the table this pass guarded-ALTERs.
    // Same flip-aware core handle as its two siblings (the table joins on ctm_session_id). Idempotence
    // is by construction: each column is added only when PRAGMA table_info does not already name it.
    { label: 'prompt-provenance-signed-schema', run: () => require('../../lib/migrations/v83-prompt-provenance-signed').ensurePromptProvenanceSignedSchema({ getDb: () => writeLock.dbFor('ctm_prompt_provenance') }) },
    // The two-arm lane trial tables — `lane_trials`, `lane_trial_enrollments` and
    // `checkpoint_reviews`. ENSURE-ONLY (the ladder is frozen at v64), on the same flip-aware CORE
    // handle the program tables live on (`program_lanes` is classified 'core'). Idempotence is by
    // construction (IF NOT EXISTS). The three new table names are classified 'core' in
    // lib/db-domain-tables.js so the runtime classification-completeness gate accepts them.
    { label: 'lane-trials-schema', run: () => require('../../lib/migrations/v85-lane-trials').ensureLaneTrialsSchema({ getDb: () => writeLock.dbFor('program_lanes') }) },
    // The enforced final-review
    // tables — `lane_final_reviews` (+ its ticket index and its partial UNIQUE `lane_final_reviews_open`)
    // and `lane_review_findings`. ENSURE-ONLY (the ladder is frozen at v64), on the same flip-aware CORE
    // handle the program tables live on (`program_lanes` is classified 'core'). Idempotence is by
    // construction (IF NOT EXISTS), so a second boot leaves `sqlite_master` byte-identical. The
    // two new table names are classified 'core' in lib/db-domain-tables.js.
    { label: 'lane-final-reviews-schema', run: () => require('../../lib/migrations/v86-lane-final-reviews').ensureLaneFinalReviewsSchema({ getDb: () => writeLock.dbFor('program_lanes') }) },
    // The reviewer SLOT on
    // `lane_final_reviews` — level L2 ('final2') runs two blind reviews per head, one per slot. Adds
    // `reviewer_slot` (checked 1|2, DEFAULT 1) and widens the partial UNIQUE `lane_final_reviews_open` to
    // `(ticket_id, reviewer_slot)`. ENSURE-ONLY, on the same CORE handle; idempotent because the column is
    // added only when absent and the index drops+recreates to the same SQL (a second boot is a no-op).
    { label: 'lane-final-review-slot', run: () => require('../../lib/migrations/v88-lane-final-review-slot').ensureLaneFinalReviewSlotSchema({ getDb: () => writeLock.dbFor('program_lanes') }) },
    // The 20 POLICY columns on
    // the lane-outcome ledger — the lane's cell/pair, the lead role, the review levels/rounds, the
    // takeover trigger and the cost split. ENSURE-ONLY, on the same CORE handle the program tables live
    // on; it runs v78's create first (so a fresh database has the base table) and then guarded-ALTERs
    // each column only when PRAGMA table_info lacks it, so a second boot is a no-op.
    { label: 'lane-outcome-policy-columns', run: () => require('../../lib/migrations/v89-lane-outcome-policy-columns').ensureLaneOutcomePolicyColumnsSchema({ getDb: () => writeLock.dbFor('program_lanes') }) },
    // The doubt-check
    // ledger — one row per `doubts[]` row a final-review verdict carries, so "did the reviewer row the
    // doubt the worker raised, and what did it find" is stored rather than prose. ENSURE-ONLY, on the
    // same CORE handle the final-review tables live on; it runs v86's create first (the FK target), then
    // one `CREATE TABLE IF NOT EXISTS`, so a second boot is a byte-for-byte no-op.
    { label: 'lane-review-doubt-checks', run: () => require('../../lib/migrations/v90-lane-review-ledger').ensureLaneReviewDoubtChecksSchema({ getDb: () => writeLock.dbFor('program_lanes') }) },
    // The probe RECEIPT ledger — one
    // row per probe-door call, so "what ran, at which rev, with which outcome" is a stored fact a
    // reviewer cites (`PR-<12hex>`) rather than prose. ENSURE-ONLY, on the same CORE handle the program
    // tables live on; nothing here references another table, so one `CREATE TABLE IF NOT EXISTS` + one
    // `CREATE INDEX IF NOT EXISTS` makes a second boot a byte-for-byte no-op.
    { label: 'probe-receipts', run: () => require('../../lib/migrations/v91-probe-receipts').ensureProbeReceiptsSchema({ getDb: () => writeLock.dbFor('program_lanes') }) },
    // The four AI-title bookkeeping
    // columns on `ctm_sessions` — the prompt count the last AI title saw, the lifetime AI-title count,
    // the current checkpoint's attempt count and its next-due time. ENSURE-ONLY, on the same flip-aware
    // CORE handle `ctm_sessions` lives on; each column is guarded-ALTERed only when `PRAGMA table_info`
    // lacks it, so a second boot writes nothing. Renumbered v91 -> v92 (main's v91-probe-receipts
    // holds the number); order is irrelevant here — the catalog runs every entry.
    { label: 'session-title-ai-state', run: () => require('../../lib/migrations/v92-session-title-ai-state').ensureSessionTitleAiStateSchema({ getDb: () => writeLock.dbFor('ctm_sessions') }) },
    // The routing
    // MEASUREMENT store — the studies, their per-item truth/label rows and the per-observation
    // measurements a later rule/planner change computes rules from. ENSURE-ONLY, on the same
    // flip-aware CORE handle the program/session rows a study references live on; three
    // `CREATE TABLE IF NOT EXISTS` + one `CREATE INDEX IF NOT EXISTS`, so a second boot is a
    // byte-for-byte no-op. Nothing here references another table, so catalog order is irrelevant.
    { label: 'routing-measurements', run: () => require('../../lib/migrations/v93-routing-measurements').ensureRoutingMeasurementsSchema({ getDb: () => writeLock.dbFor('routing_measurements') }) },
    // Program-watchdog lookup cost: the two `program_events` lookups the 60 s program watchdog
    // runs PER LANE PER TICK — `lastLaneSilenceAtMs`'s newest nudge/escalation (kind + the
    // `$.ticket_id` json_extract expression) and `unackedCorrections`' per-lane delivered rows. v64's
    // `program_events_due` is the only index today, so the two silence lookups are bare scans
    // and the unacked lookup can only fall back to `state` plus a temp sort.
    // ENSURE-ONLY, on the flip-aware CORE handle `program_events` is classified 'core' on; two
    // `CREATE INDEX IF NOT EXISTS`, so a second boot is a byte-for-byte no-op. `program_events` is
    // created LAZILY (lib/storage/program-store.js, not at boot), so the ensure no-ops when the table is
    // absent (a fresh database) rather than throwing `no such table` — the v92 pattern.
    { label: 'program-events-lookup-indexes', run: () => require('../../lib/migrations/v94-program-events-lookup-indexes').ensureProgramEventsLookupIndexes({ getDb: () => writeLock.dbFor('program_events') }) },
    // The two credential
    // tables — the hub-side ciphertext envelope store `pool_credential_envelopes` and the
    // per-machine `pool_credential_local` item ledger. ENSURE-ONLY (the ladder is frozen at v64),
    // on the same flip-aware CORE handle the pool_config_registers live on; two
    // `CREATE TABLE IF NOT EXISTS`, so a second boot is a byte-for-byte no-op. Both table names are
    // classified 'core' in lib/db-domain-tables.js.
    { label: 'pool-credentials', run: () => require('../../lib/migrations/v95-pool-credentials').ensurePoolCredentialsSchema({ getDb: () => writeLock.dbFor('pool_credential_local') }) },
    // The `program_reports` lookup the membership map runs ONCE PER MEMBER ROW — its correlated
    // `(SELECT r.state … WHERE r.ticket_id = m.ticket_id ORDER BY r.id DESC LIMIT 1)` subquery. v64's
    // DDL gives `program_reports` no index, so the subquery is a bare `SCAN r` per member row
    // per readMembershipMap call. One `CREATE INDEX IF NOT EXISTS (ticket_id, id)`
    // turns it into a seek that ALSO serves the `ORDER BY id DESC LIMIT 1`. ENSURE-ONLY, on the
    // flip-aware CORE handle `program_reports` is classified 'core' on; `program_reports` is created
    // LAZILY (lib/storage/program-store.js, not at boot), so the ensure no-ops when the table is absent
    // (a fresh database) rather than throwing `no such table` — the v94 pattern.
    { label: 'program-reports-ticket-index', run: () => require('../../lib/migrations/v96-program-reports-ticket-index').ensureProgramReportsTicketIndex({ getDb: () => writeLock.dbFor('program_reports') }) },
    // The `program_followups`
    // table — the durable "pending next" record an ended lane or a pending owner-go leaves behind — plus
    // its two indexes and the two ensure-only `owner_questions` link columns. ENSURE-ONLY on
    // the flip-aware CORE handle `program_followups` is classified 'core' on; also reached on the store's
    // own ensure path (lib/storage/program-store.js#ensureProgramStore, after v70's owner-question
    // ensure), so a store-only caller that never boots still grows the table. Every statement is
    // `IF NOT EXISTS` or PRAGMA-guarded, so a second boot is a byte-for-byte no-op.
    { label: 'program-followups', run: () => require('../../lib/migrations/v97-program-followups').ensureProgramFollowupsSchema({ getDb: () => writeLock.dbFor('program_followups') }) },
    // The assistant-finals window Memda's AI-paste shingle index reads newest-first —
    // `SELECT text FROM conversation_text_items_v2 WHERE kind='assistant_final' AND created_at_ms > ?
    // ORDER BY created_at_ms DESC LIMIT ?` (packages/agent/workers/ai-shingle-index-worker.js). With only
    // the session_id-led keys the table carries, that is a `SCAN` plus `USE TEMP B-TREE FOR ORDER BY`
    // over every row of every kind (a multi-second scan on a live store). One partial
    // `CREATE INDEX IF NOT EXISTS (created_at_ms) WHERE kind='assistant_final'` turns it into a range
    // seek that ALSO serves the ORDER BY. ENSURE-ONLY, on the flip-aware FIREHOSE handle
    // `conversation_text_items_v2` is classified on (lib/db-domain-tables.js); a second boot is a
    // byte-for-byte no-op, and the ensure no-ops when the table is absent (the v94/v96 pattern).
    { label: 'assistant-final-time-index', run: () => require('../../lib/migrations/v97-assistant-final-time-index').ensureAssistantFinalTimeIndex({ getDb: () => writeLock.dbFor('conversation_text_items_v2') }) },
    // The SESSION LINKS ledger — one
    // row per (caller, target, kind) recording who spawned or drove whom and by which door. ENSURE-ONLY
    // (the CTM numbered ladder is frozen at v64), on the flip-aware CORE handle `session_links` is
    // classified 'core' on (lib/db-domain-tables.js). One `CREATE TABLE IF NOT EXISTS` + one
    // `CREATE INDEX IF NOT EXISTS`, so a second boot is a byte-for-byte no-op. Nothing here
    // references another table (caller/target are opaque session ids, not FKs — a link may name a
    // session that has already exited), so there is no create-order to respect and no missing-table
    // case to guard, unlike the v94/v96 index ensures above.
    { label: 'session-links', run: () => require('../../lib/migrations/v98-session-links').ensureSessionLinksSchema({ getDb: () => writeLock.dbFor('session_links') }) },
    // The `machine_pairing_requests` ledger — a reverse join's durable, single-use, ten-minute request that
    // must outlive a coordinator restart. ENSURE-ONLY (the ladder is frozen at v64) on the
    // flip-aware CORE handle the table is classified 'core' on; two `CREATE TABLE/INDEX IF NOT EXISTS`,
    // so a second boot is a byte-for-byte no-op.
    { label: 'machine-pairing-requests', run: () => require('../../lib/migrations/v98-machine-pairing-requests').ensureMachinePairingRequestsSchema({ getDb: () => writeLock.dbFor('machine_pairing_requests') }) },
    // The per-box
    // `access_method_prefs` choice table and the `access_method_changes` Undo ledger. ENSURE-ONLY (the
    // ladder is frozen) on the CORE handle both tables are classified 'core' on; every statement is
    // `IF NOT EXISTS`, so a second boot is a byte-for-byte no-op. lib/access-method-prefs.js also runs it
    // on first use.
    { label: 'access-method-prefs', run: () => require('../../lib/migrations/v101-access-method-prefs').ensureAccessMethodPrefsSchema({ getDb: () => writeLock.dbFor('access_method_prefs') }) },
  ];
}

// A pre-migration backup belongs to the database being migrated. Only a database that
// lives in this install's data dir writes into the install's backup dir (and its
// keep-2 `ctm-pre-v*` series); any other file (a test's temp DB, a CLI's scratch copy)
// backs up next to itself, so a process whose CTM_DATA_DIR names the live home can
// neither write into the live backups nor prune a real pre-upgrade backup out of them.
function _migrationBackupDirFor(dbPath) {
  if (!dbPath) return S.DEFAULT_BACKUP_DIR;
  const dbDir = path.dirname(path.resolve(dbPath));
  if (dbDir === path.resolve(S.DATA_DIR)) return S.DEFAULT_BACKUP_DIR;
  return path.join(dbDir, 'backups');
}

// A brand-new database (created by this process's open) has nothing to back up: no pre-upgrade
// backup at all, so a fresh template/staging DB never writes a ctm-pre-v file anywhere.
function _preV18BackupFor(dbPath) {
  if (S.currentDbCreatedByOpen === true) return null;
  return { dir: _migrationBackupDirFor(dbPath), keep: 2 };
}

function migrateSchemaIfNeeded() {
  // Registered steps halt on failure; v18 separates pre/post-split ladders, not boot ensures.
  const registeredVersions = Object.keys(S._migrationSteps).map(Number).sort((a, b) => a - b);
  const maxLadderVersion = Math.max(...registeredVersions);
  const preV18Versions = registeredVersions.filter((version) => version < 18);
  const postV18Versions = registeredVersions.filter((version) => version > 18 && version <= maxLadderVersion);
  _applyRegisteredMigrationSteps(preV18Versions, {
    ensures: _bootEnsuresCatalog(),
    backup: _preV18BackupFor(S.currentDbPath),
    // This runner's targetVersion is 17 while settings.schema_version is already
    // past it once v18+ has landed — normal here, not a newer process's footprint
    allowSchemaAhead: true,
  });
  if (getSchemaVersion() < 18) {
    try {
      migrateToV18();
    } catch (e) {
      console.error('[db] Schema migration to v18 FAILED:', e.message);
      console.error('[db] Stack:', e.stack);
    }
  }
  if (getSchemaVersion() >= 18) _applyRegisteredMigrationSteps(postV18Versions);
  // _ensureSessionModelPreferenceRoutingColumns's post-ladder call is now in the
  // ensures catalog above (additive preference fields shipped between numbered schema
  // migrations); v12's own internal call to it stays untouched (migrateToV12 -> _migrateToV12Impl).
  //
  // runner.apply() already ran the ensures catalog once, above,
  // via its own internal runEnsures(getDb()) — that call is WeakSet-memoized per db handle,
  // and getDb() always returns the same object, so calling runner.runEnsures(getDb()) again
  // here would be a guaranteed no-op. v18 (migrateToV18(), just above) can flip an empty core
  // domain to a NEW authoritative location within this same boot, AFTER the catalog already
  // ran — the original code called ensureRuntimeKernelTables() a second time here,
  // deliberately outside any per-boot memoization, specifically to re-target that now-
  // authoritative handle. Call it directly (bypassing the memoized catalog) to restore that:
  // at most 2 idempotent executions per boot (was 3 before; would have regressed to a
  // same-boot-stale 1 without this).
  ensureRuntimeKernelTables(syncOutbox.getDb());
  // The v80 widen
  // must run AFTER the post-v18 ladder on EVERY boot. `session_lead_model` is created by ladder step 54
  // (_migrateToV54Impl), so the ensures-catalog entry above — which runs in the PRE-v18 pass, before
  // that step — sees no table on a fresh DB's first boot and no-ops, leaving v54's narrow CHECK in
  // place (live dev-instance defect: `lead-model-default-pin-failed "CHECK constraint failed: source IN
  // ('native-command','ctm-switch')"`). Same post-ladder, outside-the-memoization pattern as
  // ensureRuntimeKernelTables just above (re-calling runner.runEnsures would be a WeakSet no-op); the
  // ensure is idempotent by stored DDL, so on every later boot it is a byte-for-byte no-op.
  require('../../lib/migrations/v80-session-lead-model-ctm-default')
    .ensureSessionLeadModelCtmDefaultSchema({ getDb: () => writeLock.dbFor('session_lead_model') });
}
exports._resetRuntimeKernelTablesCallCountForTest = _resetRuntimeKernelTablesCallCountForTest;
exports.ensureRuntimeKernelTables = ensureRuntimeKernelTables;
exports._ensureGoalEvidenceSourceIdentity = _ensureGoalEvidenceSourceIdentity;
exports._ensureTerminalDraftLifecycleColumns = _ensureTerminalDraftLifecycleColumns;
exports._ensureWorkerSessionsTable = _ensureWorkerSessionsTable;
exports._runSetupTurnOwnerBackfill = _runSetupTurnOwnerBackfill;
exports.declaredIndexStatements = declaredIndexStatements;
exports._ensureDeclaredIndexes = _ensureDeclaredIndexes;
exports._getSchemaVersionOnHandle = _getSchemaVersionOnHandle;
exports.getSchemaVersion = getSchemaVersion;
exports.setSchemaVersion = setSchemaVersion;
exports._setMigrationStepForTests = _setMigrationStepForTests;
exports._getMigrationLadderInfo = _getMigrationLadderInfo;
exports._applyRegisteredMigrationSteps = _applyRegisteredMigrationSteps;
exports.migrateToV13 = migrateToV13;
exports.migrateToV14 = migrateToV14;
exports.migrateToV15 = migrateToV15;
exports.ensureSessionSurfacePreferencesTable = ensureSessionSurfacePreferencesTable;
exports.migrateToV16 = migrateToV16;
exports.migrateToV17 = migrateToV17;
exports.migrateToV18 = migrateToV18;
exports.migrateEvidenceSchema = migrateEvidenceSchema;
exports.migrateToV19 = migrateToV19;
exports.migrateToV20 = migrateToV20;
exports.migrateToV21 = migrateToV21;
exports.migrateToV22 = migrateToV22;
exports.migrateToV23 = migrateToV23;
exports.migrateToV24 = migrateToV24;
exports.migrateToV30 = migrateToV30;
exports.migrateToV25 = migrateToV25;
exports.migrateToV26 = migrateToV26;
exports.migrateToV27 = migrateToV27;
exports.migrateToV28 = migrateToV28;
exports.migrateToV29 = migrateToV29;
exports.migrateToV31 = migrateToV31;
exports.migrateToV32 = migrateToV32;
exports.migrateToV33 = migrateToV33;
exports.migrateToV34 = migrateToV34;
exports.advanceDomainSplitMigration = advanceDomainSplitMigration;
exports.runConversationSourceMigration = runConversationSourceMigration;
exports.getMemdaSubmitOrderMigrationStatus = getMemdaSubmitOrderMigrationStatus;
exports._ensureSmartRoutingSummaryTables = _ensureSmartRoutingSummaryTables;
exports._ensureSessionModelPreferenceRoutingColumns = _ensureSessionModelPreferenceRoutingColumns;
exports._bootEnsuresCatalog = _bootEnsuresCatalog;
exports.migrateSchemaIfNeeded = migrateSchemaIfNeeded;
