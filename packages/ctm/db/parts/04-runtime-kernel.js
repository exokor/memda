const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const pquickCheck = require('./02-quick-check');
const writeLock = require('./03-write-lock');
const fs = require('fs');



// A WAL/SHM file holds committed-but-uncheckpointed transactions. Unlinking it on
// SQLITE_IOERR/SQLITE_IOERR_READ (a recovery episode) silently discarded whatever
// hadn't been checkpointed yet — never delete it. Log and rethrow; boot fails like a failed
// migration (see the caller's own catch, which closes/nulls `db` and rethrows).
function _openDbWithWalRecovery(dbPath) {
  try {
    const conn = writeLock._openDbConnection(dbPath);
    // A database with no schema object at open time is brand new (this open created it, or the file
    // was empty): it holds nothing to protect, so migrateSchemaIfNeeded takes no pre-upgrade backup
    // of it (05-migrate-to.js#_preV18BackupFor). Any existing database still backs up.
    S.currentDbCreatedByOpen = conn.prepare('SELECT count(*) AS n FROM sqlite_master').get().n === 0;
    return conn;
  } catch (err) {
    if (err.code === 'SQLITE_IOERR_READ' || err.code === 'SQLITE_IOERR') {
      const walBytes = fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0;
      const shmBytes = fs.existsSync(`${dbPath}-shm`) ? fs.statSync(`${dbPath}-shm`).size : 0;
      console.error(`[db] open failed code=${err.code} file=${dbPath} wal=${walBytes} shm=${shmBytes}; WAL is NOT deleted`);
    }
    throw err;
  }
}

function legacyStartupTaskUsesClaudeStyleJsonl(row) {
  const type = String(row?.type || '').toLowerCase();
  const cmd = String(row?.cmd || '').toLowerCase();
  if (type === 'memda' || /\bcodex\b/.test(cmd) || /\bgemini\b/.test(cmd)) return false;
  return true;
}

// Post-flip domain routing is DB-STATE-driven, never env-driven. Once a domain is
// flipped, its tables exist ONLY in the sibling file (core.db/telemetry.db) — the base
// file's copies were renamed to _retired_split__* — so booting this DB without
// CTM_DB_DOMAIN_SPLIT=1 routes reads at the base file and dies on "no such table"
// (observed: db-owner startup abort on agent_sessions when the launchd plist env was
// absent; dev.sh --refresh reproduced it on every boot). The recorded flip state
// therefore PROMOTES the env for this process — and, via inheritance, every worker
// thread and subprocess spawned after initDb/connectDb. This deliberately overrides an
// explicit '0': honoring '0' against a flipped DB is not "split off", it is a crash;
// the supported way back to a single file is bin/run-domain-split-migration.js
// --rollback-flip (which restores the base tables and clears the flip state, after
// which this promotion naturally stops firing). The env var remains meaningful only as
// the PRE-flip rollout gate for starting the migration on never-enrolled installs.
//
// With isDomainSplitEnabled() default-ON, the only case left to correct is an explicit '0'
// against an already-flipped DB — a kill switch reached for after it can no longer do what the
// user wants. Anything else already routes flip-aware, so there is nothing to promote.
function _promoteDomainSplitEnvFromDbState(handle) {
  if (S.isDomainSplitEnabled()) return;
  let flipped = [];
  try {
    flipped = require('../../lib/domain-split-migration').listFlippedDomains(handle);
  } catch { flipped = []; }
  if (!flipped.length) return;
  process.env.CTM_DB_DOMAIN_SPLIT = '1';
  console.warn(
    `[domain-split] routing auto-enabled from DB flip state (${flipped.join(', ')})`
    + ' — overriding explicit CTM_DB_DOMAIN_SPLIT=0: flipped domains cannot route to the'
    + ' base file; use bin/run-domain-split-migration.js --rollback-flip to go back',
  );
}

function _reconcileDomainSplitClassificationAtBoot() {
  if (!S.isDomainSplitEnabled()) return;
  const migration = require('../../lib/domain-split-migration');
  let domainHandles;
  try {
    domainHandles = {
      core: writeLock._getOrOpenDomainSiblingHandle('core'),
      telemetry: writeLock._getOrOpenDomainSiblingHandle('telemetry'),
    };
  } catch (error) {
    console.error(`[domain-split] classification reconcile could not open sibling files: ${error.message}`);
    return;
  }
  const result = migration.runClassificationReconcile(syncOutbox.getDb(), domainHandles);
  if (!result.ok) {
    console.error(
      `[domain-split] classification reconcile parked unsafe domain(s): ${JSON.stringify(result.domains)}`,
    );
  }
}

function connectDb(dbPath) {
  dbPath = dbPath || S.DEFAULT_DB_PATH;
  try {
    syncOutbox._assertDevDbPathIsNotPrimary(dbPath);
    S.hostedIdentitySnapshot = null;
    syncOutbox._invalidateInstanceIdentityAccessMemo('connectDb');
    S.rowCursorRegistry.clear();
    S._rowCountMemo.clear(); // keyed by registry versions — must not outlive the registry
    pquickCheck._ensureDataDirs(dbPath);
    pquickCheck._checkStoragePolicy(dbPath);
    S.ensureSqliteDriverReady({ source: 'db-connect' });
    syncOutbox._resetHostedPrimarySchemaMemo();
    S.db = syncOutbox._maybeInstrumentMainDb(_openDbWithWalRecovery(dbPath));
    S.currentDbPath = dbPath;
    syncOutbox._resetBaseDbPathOverride(); // a fresh connect defaults base=currentDbPath; a domain worker re-sets it via setBaseDbPath() after
    writeLock._resetOwnerWriteQueue(dbPath);
    // Same state-driven promotion as initDb(). A domain worker connectDb()s straight to
    // its own sibling file — that file has no ctm_domain_split_state table, so this is a
    // no-op there (workers inherit the promoted env from the main thread anyway); a
    // process that connects to the BASE file (bin scripts, read-side helpers) self-heals.
    _promoteDomainSplitEnvFromDbState(S.db);
    return S.db;
  } catch (err) {
    try { if (S.db) S.db.close(); } catch {}
    S.db = null;
    S.currentDbPath = null;
    syncOutbox._resetHostedPrimarySchemaMemo();
    writeLock._closeOwnerWriteQueueNoDrain();
    throw err;
  }
}

// Split from the formerly-monolithic runtimeKernelSchemaSql() blob.
// ctm_runtime_events is classified 'telemetry' in db-domains.js — every OTHER
// ctm_runtime_* table (turns/input_envelopes/route_snapshots/approvals, see
// runtimeKernelCoreSchemaSql() below) is 'core'. Routing the whole original blob
// through one dbFor() call (as an early version of this patch did) put the core
// tables in the TELEMETRY file post-flip — a real Gate 4 violation caught by
// tests/schema-lane-second-boot-gate4.test.js. Two schema strings + two
// ensureTableSchema() calls, one per domain, fixes it.
function runtimeKernelSchemaSql() {
  return `
    CREATE TABLE IF NOT EXISTS ctm_runtime_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      idempotency_key TEXT NOT NULL UNIQUE,
      ctm_session_id TEXT NOT NULL,
      agent_session_id TEXT DEFAULT '',
      origin_instance_id TEXT DEFAULT '',
      turn_id TEXT DEFAULT '',
      adapter TEXT NOT NULL,
      event_type TEXT NOT NULL,
      total_tokens INTEGER,
      context_tokens INTEGER,
      context_window INTEGER,
      context_pct REAL,
      pct_left_native REAL,
      post_tokens INTEGER,
      cost_usd REAL,
      auto_compact INTEGER,
      exact INTEGER,
      suppress_pct INTEGER,
      compacted INTEGER,
      provider TEXT DEFAULT '',
      model TEXT DEFAULT '',
      fidelity TEXT DEFAULT '',
      source TEXT DEFAULT '',
      compact_boundary_id TEXT DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_events_session
      ON ctm_runtime_events(ctm_session_id, created_at_ms, id);
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_events_session_id
      ON ctm_runtime_events(ctm_session_id, id);
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_events_turn
      ON ctm_runtime_events(ctm_session_id, turn_id, created_at_ms, id);
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_events_type
      ON ctm_runtime_events(event_type, created_at_ms);
    -- Serves "latest event of a type for a session" (latestContextTruth's per-session token/compact
    -- lookup) as an O(1) index seek instead of fetching+parsing the oldest 1000 events per poll.
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_events_session_type
      ON ctm_runtime_events(ctm_session_id, event_type, id);
  `;
}

function runtimeKernelCoreSchemaSql() {
  return `
    CREATE TABLE IF NOT EXISTS ctm_runtime_turns (
      ctm_session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      agent_session_id TEXT DEFAULT '',
      parent_turn_id TEXT DEFAULT '',
      user_input_event_id TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      opened_at_ms INTEGER NOT NULL,
      closed_at_ms INTEGER DEFAULT 0,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (ctm_session_id, turn_id)
    );
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_turns_session_status
      ON ctm_runtime_turns(ctm_session_id, status, updated_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_turns_agent
      ON ctm_runtime_turns(agent_session_id, updated_at_ms DESC);

    CREATE TABLE IF NOT EXISTS ctm_runtime_input_envelopes (
      input_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      agent_session_id TEXT DEFAULT '',
      mode TEXT NOT NULL DEFAULT 'mailbox',
      source TEXT NOT NULL DEFAULT 'runtime',
      created_at_ms INTEGER NOT NULL,
      accepted_at_ms INTEGER DEFAULT 0,
      delivered_at_ms INTEGER DEFAULT 0,
      result TEXT NOT NULL DEFAULT 'pending',
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_input_session_result
      ON ctm_runtime_input_envelopes(ctm_session_id, result, created_at_ms);
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_input_agent
      ON ctm_runtime_input_envelopes(agent_session_id, created_at_ms);

    CREATE TABLE IF NOT EXISTS ctm_runtime_route_snapshots (
      route_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      agent_session_id TEXT DEFAULT '',
      origin_instance_id TEXT DEFAULT '',
      turn_id TEXT DEFAULT '',
      requested_model TEXT DEFAULT '',
      resolved_model TEXT DEFAULT '',
      provider TEXT DEFAULT '',
      connection_layer TEXT DEFAULT 'unknown',
      route_source TEXT DEFAULT 'unknown',
      supports_images INTEGER DEFAULT 0,
      supports_tools INTEGER DEFAULT 0,
      supports_mcp INTEGER DEFAULT 0,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_route_session
      ON ctm_runtime_route_snapshots(ctm_session_id, created_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_route_turn
      ON ctm_runtime_route_snapshots(ctm_session_id, turn_id, created_at_ms DESC);

    CREATE TABLE IF NOT EXISTS ctm_runtime_approvals (
      approval_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      agent_session_id TEXT DEFAULT '',
      turn_id TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      ${S.runtimeApprovalV2.SCHEMA_COLUMNS_SQL}
      requested_at_ms INTEGER NOT NULL,
      resolved_at_ms INTEGER DEFAULT 0,
      terminal_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ctm_runtime_approvals_session_status
      ON ctm_runtime_approvals(ctm_session_id, status, requested_at_ms DESC);

    CREATE TABLE IF NOT EXISTS ctm_runtime_goals (
      goal_id TEXT PRIMARY KEY,
      ctm_session_id TEXT NOT NULL,
      source_runtime_turn_id TEXT NOT NULL,
      current_activation_turn_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'paused', 'blocked', 'completed', 'cancelled')),
      phase TEXT NOT NULL DEFAULT 'idle',
      status_reason TEXT NOT NULL DEFAULT '',
      objective_text TEXT NOT NULL,
      objective_hash TEXT NOT NULL,
      contract_version INTEGER NOT NULL DEFAULT 1 CHECK (contract_version >= 1),
      contract_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      no_progress_streak INTEGER NOT NULL DEFAULT 0 CHECK (no_progress_streak >= 0),
      progress_fingerprint TEXT NOT NULL DEFAULT '',
      tokens_used INTEGER NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
      cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
      token_budget INTEGER CHECK (token_budget IS NULL OR token_budget >= 0),
      cost_budget_usd REAL CHECK (cost_budget_usd IS NULL OR cost_budget_usd >= 0),
      attempt_budget INTEGER CHECK (attempt_budget IS NULL OR attempt_budget >= 0),
      deadline_at_ms INTEGER CHECK (deadline_at_ms IS NULL OR deadline_at_ms >= 0),
      lease_owner TEXT NOT NULL DEFAULT '',
      lease_token TEXT NOT NULL DEFAULT '',
      lease_expires_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (lease_expires_at_ms >= 0),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      terminal_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (terminal_at_ms >= 0),
      redrive_attempts INTEGER NOT NULL DEFAULT 0 CHECK (redrive_attempts >= 0),
      next_redrive_at_ms INTEGER CHECK (next_redrive_at_ms IS NULL OR next_redrive_at_ms >= 0)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_goals_one_open_per_session
      ON ctm_runtime_goals(ctm_session_id)
      WHERE status IN ('active', 'paused', 'blocked');
    CREATE INDEX IF NOT EXISTS idx_runtime_goals_status_lease
      ON ctm_runtime_goals(status, lease_expires_at_ms, updated_at_ms);
    CREATE INDEX IF NOT EXISTS idx_runtime_goals_source_turn
      ON ctm_runtime_goals(ctm_session_id, source_runtime_turn_id);

    CREATE TABLE IF NOT EXISTS ctm_runtime_goal_objective_versions (
      goal_id TEXT NOT NULL REFERENCES ctm_runtime_goals(goal_id) ON DELETE CASCADE,
      contract_version INTEGER NOT NULL CHECK (contract_version >= 1),
      objective_text TEXT NOT NULL,
      objective_hash TEXT NOT NULL,
      contract_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (goal_id, contract_version)
    );

    CREATE TABLE IF NOT EXISTS ctm_runtime_goal_requirements (
      goal_id TEXT NOT NULL,
      contract_version INTEGER NOT NULL CHECK (contract_version >= 1),
      requirement_id TEXT NOT NULL,
      requirement_json TEXT NOT NULL,
      requirement_order INTEGER NOT NULL CHECK (requirement_order >= 0),
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (goal_id, contract_version, requirement_id),
      FOREIGN KEY (goal_id, contract_version)
        REFERENCES ctm_runtime_goal_objective_versions(goal_id, contract_version)
        ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ctm_runtime_goal_attempts (
      goal_id TEXT NOT NULL REFERENCES ctm_runtime_goals(goal_id) ON DELETE CASCADE,
      attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
      contract_version INTEGER NOT NULL DEFAULT 1 CHECK (contract_version >= 1),
      activation_turn_id TEXT NOT NULL,
      provider_run_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('running', 'finished', 'failed', 'interrupted')),
      start_revision INTEGER NOT NULL CHECK (start_revision >= 0),
      start_revision_identity_json TEXT NOT NULL DEFAULT '{}',
      end_revision INTEGER NOT NULL DEFAULT 0 CHECK (end_revision >= 0),
      end_revision_identity_json TEXT NOT NULL DEFAULT '{}',
      candidate_answer_ref TEXT NOT NULL DEFAULT '',
      stop_kind TEXT NOT NULL DEFAULT '',
      result_json TEXT NOT NULL DEFAULT '{}',
      evaluation_json TEXT NOT NULL DEFAULT '{}',
      verification_plan_json TEXT NOT NULL DEFAULT '{}',
      verification_result_json TEXT NOT NULL DEFAULT '{}',
      progress_fingerprint TEXT NOT NULL DEFAULT '',
      started_at_ms INTEGER NOT NULL,
      finished_at_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (goal_id, attempt_no)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_goal_attempts_one_running
      ON ctm_runtime_goal_attempts(goal_id)
      WHERE status = 'running';
    CREATE INDEX IF NOT EXISTS idx_runtime_goal_attempts_activation
      ON ctm_runtime_goal_attempts(goal_id, activation_turn_id, attempt_no);

    CREATE TABLE IF NOT EXISTS ctm_runtime_goal_evidence (
      evidence_id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      attempt_no INTEGER NOT NULL,
      source_event_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      authority TEXT NOT NULL CHECK (authority IN ('authoritative', 'informative')),
      requirement_ids_json TEXT NOT NULL DEFAULT '[]',
      workspace_revision INTEGER NOT NULL CHECK (workspace_revision >= 0),
      subject_json TEXT NOT NULL DEFAULT '{}',
      result TEXT NOT NULL CHECK (result IN ('passed', 'failed', 'observed')),
      digest TEXT NOT NULL,
      transcript_ref TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      FOREIGN KEY (goal_id, attempt_no)
        REFERENCES ctm_runtime_goal_attempts(goal_id, attempt_no)
        ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_goal_evidence_source_event
      ON ctm_runtime_goal_evidence(goal_id, source_event_id);
    CREATE INDEX IF NOT EXISTS idx_runtime_goal_evidence_goal_attempt
      ON ctm_runtime_goal_evidence(goal_id, attempt_no, created_at_ms);

    CREATE TABLE IF NOT EXISTS ctm_runtime_goal_verifications (
      verification_id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      attempt_no INTEGER NOT NULL,
      workspace_revision INTEGER NOT NULL CHECK (workspace_revision >= 0),
      status TEXT NOT NULL CHECK (status IN ('not_run', 'passed', 'failed')),
      plan_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT NOT NULL DEFAULT '{}',
      reason TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      FOREIGN KEY (goal_id, attempt_no)
        REFERENCES ctm_runtime_goal_attempts(goal_id, attempt_no)
        ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_runtime_goal_verifications_goal_attempt
      ON ctm_runtime_goal_verifications(goal_id, attempt_no, created_at_ms);
    CREATE INDEX IF NOT EXISTS idx_runtime_goal_verifications_revision
      ON ctm_runtime_goal_verifications(goal_id, workspace_revision, status);

    CREATE TABLE IF NOT EXISTS ctm_runtime_goal_events (
      goal_id TEXT NOT NULL REFERENCES ctm_runtime_goals(goal_id) ON DELETE CASCADE,
      seq INTEGER NOT NULL CHECK (seq >= 1),
      event_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      attempt_no INTEGER,
      payload_json TEXT NOT NULL DEFAULT '{}',
      idempotency_scope TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      idempotency_hash TEXT NOT NULL,
      idempotency_auth_hash TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (goal_id, seq)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_goal_events_event_id
      ON ctm_runtime_goal_events(event_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_goal_events_idempotency
      ON ctm_runtime_goal_events(goal_id, idempotency_scope, idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_runtime_goal_events_goal_created
      ON ctm_runtime_goal_events(goal_id, created_at_ms, seq);

    CREATE TABLE IF NOT EXISTS ctm_runtime_external_interactions (
      interaction_id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES ctm_runtime_goals(goal_id) ON DELETE CASCADE,
      ctm_session_id TEXT NOT NULL,
      attempt_no INTEGER NOT NULL CHECK (attempt_no >= 1),
      contract_version INTEGER NOT NULL CHECK (contract_version >= 1),
      provider_turn_id TEXT NOT NULL,
      tool_call_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      operation_key TEXT NOT NULL UNIQUE,
      semantic_hash TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('question', 'approval', 'external_auth', 'pending_origin_consent')),
      source TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT '',
      display_url TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      browser_json TEXT NOT NULL DEFAULT '{}',
      completion_json TEXT NOT NULL DEFAULT '{}',
      question_json TEXT NOT NULL DEFAULT '{}',
      protected_continuation_json TEXT NOT NULL DEFAULT '',
      allowed_actions_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL CHECK (status IN (
        'requested', 'pending_origin_consent', 'agent_operating', 'waiting_user_auth',
        'user_operating_sensitive', 'auth_candidate', 'pending', 'resolved', 'cancelled', 'expired'
      )),
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      creation_auth_hash TEXT NOT NULL,
      creation_expected_version INTEGER NOT NULL CHECK (creation_expected_version >= 1),
      protected_resolution_json TEXT NOT NULL DEFAULT '',
      protected_fallback_payload_json TEXT NOT NULL DEFAULT '',
      lifecycle_json TEXT NOT NULL DEFAULT '{}',
      resolution_digest TEXT NOT NULL DEFAULT '',
      delivery_status TEXT NOT NULL DEFAULT 'none' CHECK (delivery_status IN ('none','available','claimed','acked')),
      delivery_attempt_no INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempt_no >= 0),
      delivery_claimed_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (delivery_claimed_at_ms >= 0),
      delivery_acked_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (delivery_acked_at_ms >= 0),
      deadline_at_ms INTEGER CHECK (deadline_at_ms IS NULL OR deadline_at_ms >= 0),
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      resolved_at_ms INTEGER NOT NULL DEFAULT 0 CHECK (resolved_at_ms >= 0),
      FOREIGN KEY (goal_id, attempt_no)
        REFERENCES ctm_runtime_goal_attempts(goal_id, attempt_no)
        ON DELETE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_runtime_external_interactions_goal_pending
      ON ctm_runtime_external_interactions(goal_id)
      WHERE status NOT IN ('resolved', 'cancelled', 'expired');
    CREATE INDEX IF NOT EXISTS idx_runtime_external_interactions_recovery
      ON ctm_runtime_external_interactions(status, updated_at_ms, interaction_id);
    CREATE INDEX IF NOT EXISTS idx_runtime_external_interactions_session
      ON ctm_runtime_external_interactions(ctm_session_id, status, updated_at_ms, interaction_id);

    CREATE TRIGGER IF NOT EXISTS trg_runtime_goal_objective_versions_immutable
      BEFORE UPDATE ON ctm_runtime_goal_objective_versions
      BEGIN SELECT RAISE(ABORT, 'runtime goal objective versions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS trg_runtime_goal_requirements_immutable
      BEFORE UPDATE ON ctm_runtime_goal_requirements
      BEGIN SELECT RAISE(ABORT, 'runtime goal requirements are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS trg_runtime_goal_events_append_only
      BEFORE UPDATE ON ctm_runtime_goal_events
      BEGIN SELECT RAISE(ABORT, 'runtime goal events are append-only'); END;
  `;
}

function _columnsOnHandle(handle, table) {
  return new Set(handle.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

function _runImmediateSchemaTransaction(handle, fn) {
  if (handle.inTransaction) return fn();
  const tx = handle.transaction(fn);
  return typeof tx.immediate === 'function' ? tx.immediate() : tx();
}

function _rebuildRuntimeKernelPayloadTablesV2(handle) {
  const specs = [
    {
      table: 'ctm_runtime_turns',
      prohibited: ['model_route_json', 'compact_boundary_json', 'metadata_json'],
      copy: `INSERT INTO ctm_runtime_turns
        (ctm_session_id,turn_id,agent_session_id,parent_turn_id,user_input_event_id,
         status,opened_at_ms,closed_at_ms,updated_at_ms)
        SELECT ctm_session_id,turn_id,agent_session_id,parent_turn_id,user_input_event_id,
         status,opened_at_ms,closed_at_ms,updated_at_ms FROM ctm_runtime_turns_payload_v1`,
    },
    {
      table: 'ctm_runtime_input_envelopes',
      prohibited: ['text', 'attachments_json', 'result_reason', 'metadata_json'],
      copy: `INSERT INTO ctm_runtime_input_envelopes
        (input_id,ctm_session_id,agent_session_id,mode,source,created_at_ms,
         accepted_at_ms,delivered_at_ms,result,updated_at_ms)
        SELECT input_id,ctm_session_id,agent_session_id,mode,source,created_at_ms,
         accepted_at_ms,delivered_at_ms,result,updated_at_ms FROM ctm_runtime_input_envelopes_payload_v1`,
    },
    {
      table: 'ctm_runtime_route_snapshots',
      prohibited: ['metadata_json'],
      copy: `INSERT INTO ctm_runtime_route_snapshots
        (route_id,ctm_session_id,agent_session_id,origin_instance_id,turn_id,requested_model,
         resolved_model,provider,connection_layer,route_source,supports_images,supports_tools,
         supports_mcp,created_at_ms)
        SELECT route_id,ctm_session_id,agent_session_id,origin_instance_id,turn_id,requested_model,
         resolved_model,provider,connection_layer,route_source,supports_images,supports_tools,
         supports_mcp,created_at_ms FROM ctm_runtime_route_snapshots_payload_v1`,
    },
    {
      table: 'ctm_runtime_approvals',
      prohibited: ['source_event_id', 'prompt', 'tool_name', 'decision', 'decided_by', 'metadata_json'],
      copy: `INSERT INTO ctm_runtime_approvals
        (approval_id,ctm_session_id,agent_session_id,turn_id,status,requested_at_ms,
         resolved_at_ms,updated_at_ms)
        SELECT approval_id,ctm_session_id,agent_session_id,turn_id,status,requested_at_ms,
         resolved_at_ms,updated_at_ms FROM ctm_runtime_approvals_payload_v1`,
    },
  ];
  const rebuild = specs.filter((spec) => {
    const columns = _columnsOnHandle(handle, spec.table);
    return spec.prohibited.some((column) => columns.has(column));
  });
  if (!rebuild.length) return 0;
  return _runImmediateSchemaTransaction(handle, () => {
    for (const spec of rebuild) {
      const legacy = `${spec.table}_payload_v1`;
      handle.exec(`DROP TABLE IF EXISTS ${legacy}; ALTER TABLE ${spec.table} RENAME TO ${legacy};`);
    }
    handle.exec(runtimeKernelCoreSchemaSql());
    for (const spec of rebuild) {
      spec.copy && handle.exec(spec.copy);
      handle.exec(`DROP TABLE ${spec.table}_payload_v1`);
    }
    handle.exec(runtimeKernelCoreSchemaSql());
    return rebuild.length;
  });
}

function _rebuildRuntimeEventPayloadTableV2(handle) {
  const columns = _columnsOnHandle(handle, 'ctm_runtime_events');
  if (!columns.has('payload_json')) return 0;
  return _runImmediateSchemaTransaction(handle, () => {
    handle.exec(`
      DROP TABLE IF EXISTS ctm_runtime_events_payload_v1;
      ALTER TABLE ctm_runtime_events RENAME TO ctm_runtime_events_payload_v1;
    `);
    handle.exec(runtimeKernelSchemaSql());
    handle.exec(`
      INSERT INTO ctm_runtime_events (
        id,event_id,idempotency_key,ctm_session_id,agent_session_id,origin_instance_id,
        turn_id,adapter,event_type,total_tokens,context_tokens,context_window,context_pct,
        pct_left_native,post_tokens,cost_usd,auto_compact,exact,suppress_pct,compacted,
        provider,model,fidelity,source,compact_boundary_id,created_at_ms,created_at
      )
      SELECT
        id,'migration-event-v2:' || id,'migration-idem-v2:' || id,ctm_session_id,
        agent_session_id,origin_instance_id,turn_id,adapter,event_type,
        CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
          json_extract(payload_json,'$.cumulativeTotal'),json_extract(payload_json,'$.totalTokens'),
          json_extract(payload_json,'$.total_tokens'),json_extract(payload_json,'$.total')) AS INTEGER) END,
        CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
          json_extract(payload_json,'$.contextTokens'),json_extract(payload_json,'$.context_tokens'),
          json_extract(payload_json,'$.ctx')) AS INTEGER) END,
        CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
          json_extract(payload_json,'$.contextWindow'),json_extract(payload_json,'$.context_window'),
          json_extract(payload_json,'$.ctxWindow'),json_extract(payload_json,'$.window')) AS INTEGER) END,
        CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
          json_extract(payload_json,'$.ctxPct'),json_extract(payload_json,'$.ctx_pct')) AS REAL) END,
        CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
          json_extract(payload_json,'$.pctLeftNative'),json_extract(payload_json,'$.pct_left_native')) AS REAL) END,
        CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
          json_extract(payload_json,'$.postTokens'),json_extract(payload_json,'$.post_tokens')) AS INTEGER) END,
        CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
          json_extract(payload_json,'$.costUsd'),json_extract(payload_json,'$.cost_usd')) AS REAL) END,
        CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
          json_extract(payload_json,'$.autoCompact'),json_extract(payload_json,'$.auto_compact')) AS INTEGER) END,
        CASE WHEN json_valid(payload_json) THEN CAST(json_extract(payload_json,'$.exact') AS INTEGER) END,
        CASE WHEN json_valid(payload_json) THEN CAST(COALESCE(
          json_extract(payload_json,'$.suppressPct'),json_extract(payload_json,'$.suppress_pct')) AS INTEGER) END,
        CASE WHEN json_valid(payload_json) THEN CAST(json_extract(payload_json,'$.compacted') AS INTEGER) END,
        CASE WHEN json_valid(payload_json) THEN substr(COALESCE(json_extract(payload_json,'$.provider'),''),1,160) ELSE '' END,
        CASE WHEN json_valid(payload_json) THEN substr(COALESCE(json_extract(payload_json,'$.model'),json_extract(payload_json,'$.model_id'),''),1,160) ELSE '' END,
        CASE WHEN json_valid(payload_json) THEN substr(COALESCE(json_extract(payload_json,'$.fidelity'),''),1,160) ELSE '' END,
        CASE WHEN json_valid(payload_json) THEN substr(COALESCE(json_extract(payload_json,'$.source'),''),1,160) ELSE '' END,
        CASE WHEN json_valid(payload_json) THEN substr(COALESCE(
          json_extract(payload_json,'$.compact_boundary_id'),json_extract(payload_json,'$.compactBoundaryId'),''),1,200) ELSE '' END,
        created_at_ms,created_at
      FROM ctm_runtime_events_payload_v1
      WHERE event_type IN ('context_token_usage','token_usage','context_compacted','compact_boundary');
      DROP TABLE ctm_runtime_events_payload_v1;
    `);
    handle.exec(runtimeKernelSchemaSql());
    return 1;
  });
}

function _rebuildAuxiliaryConversationPayloadTablesV2() {
  const core = writeLock.getDomainDb('core');
  const runtimeColumns = _columnsOnHandle(core, 'runtime_tasks');
  const runtimeProhibited = [
    'label', 'tool_name', 'summary', 'input_preview', 'output_ref', 'control_caps', 'metadata_json',
  ];
  if (runtimeProhibited.some((column) => runtimeColumns.has(column))) {
    _runImmediateSchemaTransaction(core, () => {
      core.exec(`
        DROP TABLE IF EXISTS runtime_tasks_payload_v1;
        ALTER TABLE runtime_tasks RENAME TO runtime_tasks_payload_v1;
        CREATE TABLE runtime_tasks (
          task_id TEXT PRIMARY KEY,
          ctm_session_id TEXT NOT NULL,
          agent_session_id TEXT DEFAULT '',
          origin_instance_id TEXT DEFAULT '',
          turn_id TEXT DEFAULT '',
          kind TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'running',
          foreground_state TEXT DEFAULT 'foreground',
          provider TEXT DEFAULT '',
          model TEXT DEFAULT '',
          worker_scope TEXT DEFAULT '',
          started_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          completed_at INTEGER DEFAULT 0
        );
        INSERT INTO runtime_tasks
          (task_id,ctm_session_id,agent_session_id,origin_instance_id,turn_id,kind,status,
           foreground_state,provider,model,worker_scope,started_at,updated_at,completed_at)
        SELECT task_id,ctm_session_id,agent_session_id,origin_instance_id,turn_id,kind,status,
           foreground_state,provider,model,worker_scope,started_at,updated_at,completed_at
          FROM runtime_tasks_payload_v1;
        DROP TABLE runtime_tasks_payload_v1;
        CREATE INDEX idx_runtime_tasks_session_status
          ON runtime_tasks(ctm_session_id,status,updated_at DESC);
        CREATE INDEX idx_runtime_tasks_agent
          ON runtime_tasks(agent_session_id,updated_at DESC);
      `);
    });
  }

  const telemetry = writeLock.getDomainDb('telemetry');
  const promptColumns = _columnsOnHandle(telemetry, 'prompt_executions');
  if (['tool_uses', 'image_refs'].some((column) => promptColumns.has(column))) {
    _runImmediateSchemaTransaction(telemetry, () => {
      telemetry.exec(`
        DROP TABLE IF EXISTS prompt_executions_payload_v1;
        ALTER TABLE prompt_executions RENAME TO prompt_executions_payload_v1;
        CREATE TABLE prompt_executions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          message_text TEXT NOT NULL,
          message_index INTEGER DEFAULT 0,
          role TEXT DEFAULT 'user',
          project_path TEXT DEFAULT '',
          cwd TEXT DEFAULT '',
          source TEXT DEFAULT 'harvested',
          source_message_id TEXT NOT NULL DEFAULT '',
          outcome TEXT,
          outcome_notes TEXT,
          executed_at TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          UNIQUE(session_id,message_index)
        );
        INSERT INTO prompt_executions
          (id,session_id,message_text,message_index,role,project_path,cwd,source,
           source_message_id,outcome,outcome_notes,executed_at,created_at)
        SELECT id,session_id,message_text,message_index,role,project_path,cwd,source,
           source_message_id,outcome,outcome_notes,executed_at,created_at
          FROM prompt_executions_payload_v1;
        DROP TABLE prompt_executions_payload_v1;
        CREATE INDEX idx_pe_session ON prompt_executions(session_id);
        CREATE INDEX idx_pe_role ON prompt_executions(role);
        CREATE INDEX idx_pe_project ON prompt_executions(project_path);
        CREATE INDEX idx_pe_executed ON prompt_executions(executed_at);
        CREATE INDEX idx_pe_execution_page
          ON prompt_executions(executed_at DESC,session_id ASC,message_index ASC);
        CREATE INDEX idx_pe_harvest_pairs
          ON prompt_executions(role,executed_at,session_id,message_index);
        CREATE INDEX idx_pe_source_message ON prompt_executions(source_message_id)
          WHERE source_message_id!='';
      `);
    });
  }

  const observationColumns = _columnsOnHandle(telemetry, 'approval_observations');
  const observationPayloadColumns = [
    'approval_tool', 'network_host', 'command_summary', 'session_command',
    'redacted_screen_tail', 'debug_lines',
  ];
  if (observationPayloadColumns.some((column) => observationColumns.has(column))) {
    _runImmediateSchemaTransaction(telemetry, () => {
      telemetry.exec(`
        DROP TABLE IF EXISTS approval_observations_payload_v1;
        ALTER TABLE approval_observations RENAME TO approval_observations_payload_v1;
        CREATE TABLE approval_observations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL DEFAULT '',
          provider_id TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT '',
          raw_detected INTEGER NOT NULL DEFAULT 0,
          gated INTEGER NOT NULL DEFAULT 0,
          gate_reason TEXT NOT NULL DEFAULT '',
          parse_status TEXT NOT NULL DEFAULT '',
          policy_decision TEXT NOT NULL DEFAULT '',
          decided_by TEXT NOT NULL DEFAULT '',
          keystroke_status TEXT NOT NULL DEFAULT '',
          screen_fingerprint TEXT NOT NULL DEFAULT '',
          created_at TEXT DEFAULT (datetime('now')),
          UNIQUE(session_id, provider_id, source, raw_detected, gated, gate_reason,
            parse_status, policy_decision, decided_by, keystroke_status, screen_fingerprint)
        );
        INSERT OR IGNORE INTO approval_observations
          (id,session_id,provider_id,source,raw_detected,gated,gate_reason,parse_status,
           policy_decision,decided_by,keystroke_status,screen_fingerprint,created_at)
        SELECT MIN(id),COALESCE(session_id,''),COALESCE(provider_id,''),COALESCE(source,''),
          COALESCE(raw_detected,0),COALESCE(gated,0),COALESCE(gate_reason,''),
          COALESCE(parse_status,''),COALESCE(policy_decision,''),COALESCE(decided_by,''),
          COALESCE(keystroke_status,''),COALESCE(screen_fingerprint,''),MIN(created_at)
        FROM approval_observations_payload_v1
        GROUP BY COALESCE(session_id,''),COALESCE(provider_id,''),COALESCE(source,''),
          COALESCE(raw_detected,0),COALESCE(gated,0),COALESCE(gate_reason,''),
          COALESCE(parse_status,''),COALESCE(policy_decision,''),COALESCE(decided_by,''),
          COALESCE(keystroke_status,''),COALESCE(screen_fingerprint,'');
        DROP TABLE approval_observations_payload_v1;
        CREATE INDEX idx_approval_observations_session
          ON approval_observations(session_id, created_at);
        CREATE INDEX idx_approval_observations_fingerprint
          ON approval_observations(screen_fingerprint, created_at);
      `);
    });
  }

  const permissionColumns = _columnsOnHandle(telemetry, 'permission_log');
  if (['tool_name', 'details'].some((column) => permissionColumns.has(column))) {
    _runImmediateSchemaTransaction(telemetry, () => {
      telemetry.exec(`
        DROP TABLE IF EXISTS permission_log_payload_v1;
        ALTER TABLE permission_log RENAME TO permission_log_payload_v1;
        CREATE TABLE permission_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL DEFAULT '',
          action_taken TEXT NOT NULL DEFAULT '',
          timestamp TEXT DEFAULT (datetime('now')),
          UNIQUE(session_id, action_taken)
        );
        INSERT OR IGNORE INTO permission_log (id,session_id,action_taken,timestamp)
        SELECT MIN(id),COALESCE(session_id,''),COALESCE(action_taken,''),MIN(timestamp)
          FROM permission_log_payload_v1
         GROUP BY COALESCE(session_id,''),COALESCE(action_taken,'');
        DROP TABLE permission_log_payload_v1;
        CREATE INDEX idx_permission_log_session ON permission_log(session_id);
      `);
    });
  }

  const decisionColumns = _columnsOnHandle(telemetry, 'approval_decisions');
  const decisionPayloadColumns = [
    'tool_name', 'command_summary', 'full_context', 'warning_text', 'reasoning',
    'command_signature', 'tool_call_id', 'approval_options_json', 'resolution_result_json',
  ];
  if (decisionPayloadColumns.some((column) => decisionColumns.has(column))) {
    const legacyHasOptions = decisionColumns.has('approval_options_json');
    const legacyHasPolicyRevision = decisionColumns.has('policy_revision');
    const legacyHasAnalysisRevision = decisionColumns.has('analysis_revision');
    _runImmediateSchemaTransaction(telemetry, () => {
      telemetry.exec(`
        DROP TABLE IF EXISTS approval_decisions_payload_v1;
        ALTER TABLE approval_decisions RENAME TO approval_decisions_payload_v1;
        CREATE TABLE approval_decisions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL DEFAULT '',
          decision TEXT NOT NULL DEFAULT 'escalated',
          decided_by TEXT NOT NULL DEFAULT 'other',
          rule_id INTEGER,
          risk_level TEXT NOT NULL DEFAULT 'low',
          created_at TEXT DEFAULT (datetime('now')),
          memda_request_id TEXT NOT NULL DEFAULT '',
          memda_session_id TEXT NOT NULL DEFAULT '',
          permission_schema_version INTEGER NOT NULL DEFAULT 1,
          permission_context_id TEXT NOT NULL DEFAULT '',
          turn_id TEXT NOT NULL DEFAULT '',
          provider_turn_id TEXT NOT NULL DEFAULT '',
          runtime_turn_id TEXT NOT NULL DEFAULT '',
          action_hash TEXT NOT NULL DEFAULT '',
          plan_hash TEXT NOT NULL DEFAULT '',
          intent_hash TEXT NOT NULL DEFAULT '',
          intent_revision INTEGER NOT NULL DEFAULT 0,
          resolution_id TEXT NOT NULL DEFAULT '',
          resolution_decision TEXT NOT NULL DEFAULT '',
          resolution_mode TEXT NOT NULL DEFAULT '',
          forward_state TEXT NOT NULL DEFAULT '',
          forward_updated_at TEXT,
          approval_option_flags INTEGER NOT NULL DEFAULT 0,
          reason_code TEXT NOT NULL DEFAULT '',
          policy_revision TEXT NOT NULL DEFAULT '',
          analysis_revision TEXT NOT NULL DEFAULT '',
          state_revision INTEGER NOT NULL DEFAULT 1,
          result_status INTEGER NOT NULL DEFAULT 0,
          result_code TEXT NOT NULL DEFAULT '',
          result_flags INTEGER NOT NULL DEFAULT 0,
          result_reason TEXT NOT NULL DEFAULT ''
        );
        INSERT INTO approval_decisions
          (id,session_id,decision,decided_by,rule_id,risk_level,created_at,memda_request_id,
           memda_session_id,permission_schema_version,permission_context_id,turn_id,
           provider_turn_id,runtime_turn_id,action_hash,plan_hash,intent_hash,intent_revision,
           resolution_id,resolution_decision,resolution_mode,forward_state,forward_updated_at,
           approval_option_flags,reason_code,policy_revision,analysis_revision,state_revision,result_status,result_code,result_flags,result_reason)
        SELECT id,COALESCE(session_id,''),COALESCE(decision,'escalated'),COALESCE(decided_by,'other'),
          rule_id,COALESCE(risk_level,'low'),created_at,COALESCE(memda_request_id,''),
          COALESCE(memda_session_id,''),COALESCE(permission_schema_version,1),
          COALESCE(permission_context_id,''),COALESCE(turn_id,''),COALESCE(provider_turn_id,''),
          COALESCE(runtime_turn_id,''),COALESCE(action_hash,''),COALESCE(plan_hash,''),
          COALESCE(intent_hash,''),COALESCE(intent_revision,0),COALESCE(resolution_id,''),
          COALESCE(resolution_decision,''),COALESCE(resolution_mode,''),COALESCE(forward_state,''),
          forward_updated_at,
          ${legacyHasOptions ? `(CASE WHEN approval_options_json LIKE '%"allow_once"%' THEN 1 ELSE 0 END)
            + (CASE WHEN approval_options_json LIKE '%"allow_always_project"%' THEN 2 ELSE 0 END)
            + (CASE WHEN approval_options_json LIKE '%"allow_always_user"%' THEN 4 ELSE 0 END)
            + (CASE WHEN approval_options_json LIKE '%"deny"%' THEN 8 ELSE 0 END)` : 'COALESCE(approval_option_flags,0)'},
          COALESCE(reason_code,''),${legacyHasPolicyRevision ? "COALESCE(policy_revision,'')" : "''"},${legacyHasAnalysisRevision ? "COALESCE(analysis_revision,'')" : "''"},COALESCE(state_revision,1),COALESCE(result_status,0),
          COALESCE(result_code,''),COALESCE(result_flags,0),COALESCE(result_reason,'')
          FROM approval_decisions_payload_v1;
        DROP TABLE approval_decisions_payload_v1;
        CREATE INDEX idx_approval_decisions_session ON approval_decisions(session_id);
        CREATE INDEX idx_approval_decisions_created ON approval_decisions(created_at);
        CREATE UNIQUE INDEX idx_approval_decisions_memda_intent
          ON approval_decisions(intent_hash) WHERE intent_hash != '';
        CREATE UNIQUE INDEX idx_approval_decisions_memda_resolution
          ON approval_decisions(resolution_id) WHERE resolution_id != '';
        CREATE INDEX idx_approval_decisions_memda_forward
          ON approval_decisions(forward_state, forward_updated_at) WHERE forward_state != '';
      `);
    });
  }
}
exports._openDbWithWalRecovery = _openDbWithWalRecovery;
exports.legacyStartupTaskUsesClaudeStyleJsonl = legacyStartupTaskUsesClaudeStyleJsonl;
exports._promoteDomainSplitEnvFromDbState = _promoteDomainSplitEnvFromDbState;
exports._reconcileDomainSplitClassificationAtBoot = _reconcileDomainSplitClassificationAtBoot;
exports.connectDb = connectDb;
exports.runtimeKernelSchemaSql = runtimeKernelSchemaSql;
exports.runtimeKernelCoreSchemaSql = runtimeKernelCoreSchemaSql;
exports._columnsOnHandle = _columnsOnHandle;
exports._runImmediateSchemaTransaction = _runImmediateSchemaTransaction;
exports._rebuildRuntimeKernelPayloadTablesV2 = _rebuildRuntimeKernelPayloadTablesV2;
exports._rebuildRuntimeEventPayloadTableV2 = _rebuildRuntimeEventPayloadTableV2;
exports._rebuildAuxiliaryConversationPayloadTablesV2 = _rebuildAuxiliaryConversationPayloadTablesV2;
