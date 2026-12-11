'use strict';

// Schema v1: Split `sessions` into `ctm_sessions` + `agent_sessions`
// - Rename session_id to ctm_session_id in dependent tables
// - Rename claude_session_id to agent_session_id in startup_tasks
// - Rename claude_project_dir to agent_project_dir in startup_tasks
// - Drop session_index, session_titles (redundant)
//
// Extracted verbatim from db.js's inline migrateToV1/createV1Tables (per-version
// extraction) — only the free-variable access changed (getDb/
// currentDatabasePath/quoteSqlString/setSchemaVersion are now passed in via `deps`
// instead of closing over db.js module scope).

function createV1Tables(getDb) {
  const d = getDb();

  d.exec(`
    CREATE TABLE IF NOT EXISTS ctm_sessions (
      id TEXT PRIMARY KEY,
      provider TEXT DEFAULT 'claude',
      project_path TEXT DEFAULT '',
      cwd TEXT DEFAULT '',
      title TEXT DEFAULT '',
      title_source TEXT DEFAULT '',
      title_status TEXT DEFAULT '',
      title_status_reason TEXT DEFAULT '',
      title_updated_at TEXT,
      user_renamed INTEGER DEFAULT 0,
      starred INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // agent_sessions.file_size is the effective transcript source size. For a
  // Claude compact pair this means live .jsonl + .jsonl.bak, with
  // compact_bak_size storing the bak component so every writer can derive the
  // prior jsonl-only baseline without re-arming cache_behind.
  d.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      agent_session_id TEXT PRIMARY KEY,
      ctm_session_id TEXT,
      origin_instance_id TEXT DEFAULT '',
      provider TEXT DEFAULT 'claude',
      model_provider TEXT DEFAULT '',
      model_selected TEXT DEFAULT '',
      model_source TEXT DEFAULT '',
      model_observed_at INTEGER DEFAULT 0,
      model_last_turn TEXT DEFAULT '',
      provider_resume_id TEXT DEFAULT '',
      project_path TEXT DEFAULT '',
      jsonl_path TEXT DEFAULT '',
      title TEXT DEFAULT '',
      first_message TEXT DEFAULT '',
      file_size INTEGER DEFAULT 0,
      modified_at TEXT DEFAULT '',
      hostname TEXT DEFAULT '',
      model TEXT DEFAULT '',
      import_parser_version INTEGER DEFAULT 0,
      compact_bak_size INTEGER DEFAULT 0,
      tokens_total INTEGER,
      tokens_ctx INTEGER,
      tokens_window INTEGER,
      tokens_exact INTEGER DEFAULT 0,
      tokens_breakdown TEXT,
      tokens_updated_at TEXT,
      git_branch TEXT DEFAULT '',
      user_msg_count INTEGER DEFAULT 0,
      slug TEXT DEFAULT '',
      thread_source TEXT DEFAULT '',
      parent_agent_session_id TEXT DEFAULT '',
      agent_nickname TEXT DEFAULT '',
      agent_role TEXT DEFAULT '',
      forked_from_desktop_uuid TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (ctm_session_id) REFERENCES ctm_sessions(id) ON DELETE CASCADE
    )
  `);
  d.exec('CREATE INDEX IF NOT EXISTS idx_agent_ctm ON agent_sessions(ctm_session_id)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_agent_modified ON agent_sessions(modified_at DESC)');
  // Recency-ordered composite for getAllSessionsData (lib/all-sessions-query): its window
  // ROW_NUMBER() PARTITION BY ctm_session_id, the agent-id group_concat, and the per-agent
  // ORDER BY all sort agent_sessions by the SAME expression. Without this they each full-scan
  // + sort the whole table (the #1 main-thread DB hog under the restore-storm read-pool
  // fallback). An EXPRESSION index matching that ORDER BY lets SQLite read in order instead.
  d.exec(`CREATE INDEX IF NOT EXISTS idx_agent_ctm_recency ON agent_sessions(
    ctm_session_id,
    COALESCE(NULLIF(modified_at, ''), updated_at, created_at) DESC,
    updated_at DESC,
    created_at DESC
  )`);
  d.exec('CREATE INDEX IF NOT EXISTS idx_agent_slug ON agent_sessions(slug)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_agent_parent_session ON agent_sessions(parent_agent_session_id)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_agent_thread_source ON agent_sessions(thread_source)');
  d.exec("CREATE INDEX IF NOT EXISTS idx_agent_forked_desktop ON agent_sessions(forked_from_desktop_uuid) WHERE forked_from_desktop_uuid != ''");
}

function migrateToV1(deps) {
  const { getDb, getCurrentDbPath, quoteSqlString, setSchemaVersion } = deps;
  const fs = require('node:fs');
  const d = getDb();

  // Pre-check: if ctm_sessions already exists, migration already ran (idempotent)
  const hasCtmSessions = d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get();
  if (hasCtmSessions) {
    setSchemaVersion(1);
    return;
  }

  // Pre-check: sessions table must exist for migration
  const hasOldSessions = d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get();
  if (!hasOldSessions) {
    // Fresh install — create new tables directly, no migration needed
    createV1Tables(getDb);
    setSchemaVersion(1);
    return;
  }

  console.log('[db] Starting schema migration v0 -> v1...');

  // Backup before migration
  try {
    const dbPath = getCurrentDbPath();
    const backupPath = dbPath + '.v0-backup';
    if (!fs.existsSync(backupPath)) {
      d.exec(`VACUUM INTO ${quoteSqlString(backupPath)}`);
      console.log('[db] Backup created: ' + backupPath);
    }
  } catch (e) {
    console.error('[db] Backup failed (continuing anyway):', e.message);
  }

  // Run migration in a transaction
  d.transaction(() => {
    // 1. Create new tables
    createV1Tables(getDb);

    // 2. Migrate data from sessions into ctm_sessions + agent_sessions
    const allSessions = d.prepare('SELECT * FROM sessions').all();
    const insCtm = d.prepare(
      'INSERT OR IGNORE INTO ctm_sessions (id, provider, project_path, cwd, title, user_renamed, starred, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const insAgent = d.prepare(
      'INSERT OR IGNORE INTO agent_sessions (agent_session_id, ctm_session_id, provider, project_path, jsonl_path, first_message, file_size, modified_at, hostname, model, git_branch, user_msg_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );

    for (const row of allSessions) {
      const isCtmTab = row.agent_session_id && row.agent_session_id !== '' && row.agent_session_id !== row.id;
      const now = new Date().toISOString();

      if (isCtmTab) {
        // CTM tab row: create ctm_sessions entry + agent_sessions entry
        insCtm.run(
          row.id, row.provider || 'claude', row.project_path || '', row.cwd || '',
          row.title || '', row.user_renamed || 0, row.starred || 0,
          row.created_at || now, row.updated_at || now
        );
        insAgent.run(
          row.agent_session_id, row.id, row.provider || 'claude', row.project_path || '',
          row.jsonl_path || '', row.first_message || '', row.file_size || 0,
          row.modified_at || '', row.hostname || '', row.model || '',
          row.git_branch || '', row.user_msg_count || 0,
          row.created_at || now, row.updated_at || now
        );
      } else {
        // Standalone/external row: auto-create a ctm_sessions parent
        insCtm.run(
          row.id, row.provider || 'claude', row.project_path || '', row.cwd || '',
          row.title || '', row.user_renamed || 0, row.starred || 0,
          row.created_at || now, row.updated_at || now
        );
        // Create agent_sessions entry if there is actual file data
        if (row.file_size > 0 || row.jsonl_path) {
          insAgent.run(
            row.id, row.id, row.provider || 'claude', row.project_path || '',
            row.jsonl_path || '', row.first_message || '', row.file_size || 0,
            row.modified_at || '', row.hostname || '', row.model || '',
            row.git_branch || '', row.user_msg_count || 0,
            row.created_at || now, row.updated_at || now
          );
        }
      }
    }

    const ctmCount = d.prepare('SELECT COUNT(*) as c FROM ctm_sessions').get().c;
    const agentCount = d.prepare('SELECT COUNT(*) as c FROM agent_sessions').get().c;
    console.log('[db] Migrated ' + allSessions.length + ' sessions -> ' + ctmCount + ' ctm_sessions + ' + agentCount + ' agent_sessions');

    // 3. Rename columns in dependent tables
    // startup_tasks: session_id -> ctm_session_id, claude_session_id -> agent_session_id, claude_project_dir -> agent_project_dir
    const stCols = d.prepare("PRAGMA table_info(startup_tasks)").all();
    if (stCols.find(c => c.name === 'session_id')) {
      d.exec('ALTER TABLE startup_tasks RENAME COLUMN session_id TO ctm_session_id');
    }
    if (stCols.find(c => c.name === 'claude_session_id')) {
      d.exec('ALTER TABLE startup_tasks RENAME COLUMN claude_session_id TO agent_session_id');
    }
    if (stCols.find(c => c.name === 'claude_project_dir')) {
      d.exec('ALTER TABLE startup_tasks RENAME COLUMN claude_project_dir TO agent_project_dir');
    }

    // scrollback_log: session_id -> ctm_session_id
    const slCols = d.prepare("PRAGMA table_info(scrollback_log)").all();
    if (slCols.find(c => c.name === 'session_id')) {
      d.exec('ALTER TABLE scrollback_log RENAME COLUMN session_id TO ctm_session_id');
    }

    // session_messages: session_id -> ctm_session_id
    const smCols = d.prepare("PRAGMA table_info(session_messages)").all();
    if (smCols.find(c => c.name === 'session_id')) {
      d.exec('ALTER TABLE session_messages RENAME COLUMN session_id TO ctm_session_id');
      // The "every init" index build earlier in runMigrations skips a v0 table
      // (column not renamed yet); build it here so a migrating DB gets the
      // covering index in this same pass instead of one boot later.
      d.exec('CREATE INDEX IF NOT EXISTS idx_session_messages_user_prompts ON session_messages(ctm_session_id, role, message_index)');
    }

    // session_analyses: session_id -> ctm_session_id (it is the PK)
    const saCols = d.prepare("PRAGMA table_info(session_analyses)").all();
    if (saCols.find(c => c.name === 'session_id')) {
      d.exec('ALTER TABLE session_analyses RENAME COLUMN session_id TO ctm_session_id');
    }

    // prompt_queues: session_id -> ctm_session_id
    const pqCols = d.prepare("PRAGMA table_info(prompt_queues)").all();
    if (pqCols.find(c => c.name === 'session_id')) {
      d.exec('ALTER TABLE prompt_queues RENAME COLUMN session_id TO ctm_session_id');
    }

    // prompt_executions: keep session_id as-is (stores agent session IDs, used extensively by prompt-harvest.js)
    // prompt_usage, permission_log, approval_decisions, code_reviews: keep session_id as-is (loose references)

    // 4. Drop deprecated tables
    const hasSessionIndex = d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_index'").get();
    if (hasSessionIndex) {
      d.exec('DROP TABLE session_index');
      console.log('[db] Dropped session_index table');
    }

    const hasSessionTitles = d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_titles'").get();
    if (hasSessionTitles) {
      d.exec('DROP TABLE session_titles');
      console.log('[db] Dropped session_titles table');
    }

    // 5. Drop old sessions table (data already migrated)
    d.exec('DROP TABLE sessions');
    console.log('[db] Dropped old sessions table');

    // 6. Set schema version
    setSchemaVersion(1);
    console.log('[db] Schema migration v0 -> v1 complete');
  })();
}

module.exports = { migrateToV1, createV1Tables };
