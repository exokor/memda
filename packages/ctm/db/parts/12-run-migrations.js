const S = require('../state');
const syncOutbox = require('./01-sync-outbox');
const writeLock = require('./03-write-lock');
const runtimeKernel = require('./04-runtime-kernel');
const migrateTo = require('./05-migrate-to');
const currentHosted = require('./06-current-hosted');
const listConversation = require('./11-list-conversation');



function _runMigrationsInner() {
  // session_message_exclusions is retired (v23); see the matching note in
  // createTables() above — do not recreate it here either.
  writeLock.ensureTableSchema('runtime_tasks', `
    CREATE TABLE IF NOT EXISTS runtime_tasks (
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
    CREATE INDEX IF NOT EXISTS idx_runtime_tasks_session_status ON runtime_tasks(ctm_session_id, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runtime_tasks_agent ON runtime_tasks(agent_session_id, updated_at DESC);
  `);
  // ensureRuntimeKernelTables(getDb()) moved to the ensures catalog (see migrateSchemaIfNeeded()).
  migrateTo._ensureGoalEvidenceSourceIdentity();
  writeLock._safeAlterAddColumn('terminal_draft_images', "mode TEXT NOT NULL DEFAULT 'token'");

  // Add pinned column to prompts if not exists
  writeLock._safeAlterAddColumn('prompts', 'pinned INTEGER DEFAULT 0');

  // Add session_titles table for AI-generated titles
  const hasTitles = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_titles'").get();
  if (!hasTitles) {
    // Added IF NOT EXISTS (was bare, guarded only by hasTitles above,
    // which is checked against the base handle) + routed via ensureTableSchema so a
    // post-flip boot — where hasTitles false-negatives because the real table now
    // lives in core.db — hits an idempotent no-op there instead of a bare "table
    // already exists" throw or an empty-stub resurrection in base.
    writeLock.ensureTableSchema('session_titles', `
      CREATE TABLE IF NOT EXISTS session_titles (
        session_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        user_renamed INTEGER DEFAULT 0,
        generated_at TEXT DEFAULT (datetime('now'))
      );
    `);
  } else {
    // Migration: add user_renamed column if missing
    writeLock._safeAlterAddColumn('session_titles', 'user_renamed INTEGER DEFAULT 0');
  }

  // Add session_folders table for user-overridden project folders
  const hasFolders = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_folders'").get();
  if (!hasFolders) {
    writeLock.ensureTableSchema('session_folders', `
      CREATE TABLE IF NOT EXISTS session_folders (
        session_id TEXT PRIMARY KEY,
        folder TEXT NOT NULL,
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
  }

  // Add workspaces table for manual session grouping.
  const hasWorkspaces = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspaces'").get();
  if (!hasWorkspaces) {
    writeLock.dbFor('workspaces').prepare(`CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT DEFAULT '#7aa2f7',
      position INTEGER DEFAULT 0,
      collapsed INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    )`).run();
    writeLock.dbFor('workspace_sessions').prepare(`CREATE TABLE IF NOT EXISTS workspace_sessions (
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      position INTEGER DEFAULT 0,
      added_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (workspace_id, session_id)
    )`).run();
    writeLock.dbFor('workspace_sessions').prepare('CREATE INDEX IF NOT EXISTS idx_ws_sessions ON workspace_sessions(session_id)').run();
  }

  // Add prompt_queues table
  const hasQueues = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='prompt_queues'").get();
  if (!hasQueues) {
    writeLock.ensureTableSchema('prompt_queues', `
      CREATE TABLE IF NOT EXISTS prompt_queues (
        session_id TEXT PRIMARY KEY,
        mode TEXT DEFAULT 'manual',
        status TEXT DEFAULT 'idle',
        current_index INTEGER DEFAULT -1,
        idle_timeout_ms INTEGER DEFAULT 10000,
        items TEXT DEFAULT '[]',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
  }

  // Add perm_rules table (source of truth for all permission rules)
  const hasPermRules = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='perm_rules'").get();
  if (!hasPermRules) {
    writeLock.ensureTableSchema('perm_rules', `
      CREATE TABLE IF NOT EXISTS perm_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule TEXT NOT NULL,
        list_type TEXT NOT NULL DEFAULT 'allow',
        scope TEXT NOT NULL DEFAULT 'global',
        project TEXT NOT NULL DEFAULT '__global__',
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(rule, list_type, project)
      );
      CREATE INDEX IF NOT EXISTS idx_perm_rules_project ON perm_rules(project);
      CREATE INDEX IF NOT EXISTS idx_perm_rules_type ON perm_rules(list_type);
    `);
  }

  // Add always_ask column to perm_rules (migration)
  writeLock._safeAlterAddColumn('perm_rules', 'always_ask INTEGER DEFAULT 0');

  // Add exceptions column to perm_rules (migration) — allow-exceptions attached
  // to deny rules ("deny rm except under /tmp"); JSON array, NULL = none.
  writeLock._safeAlterAddColumn('perm_rules', 'exceptions TEXT DEFAULT NULL');

  // The per-boot "collapse perm_rules to one GLOBAL config" migration was DELETED.
  // It ran while ANY row had project != '__global__', then DELETEd every row and
  // re-inserted it as global/__global__ — silently erasing session-scoped rules
  // (approve-all's network grants are session-scoped on purpose) and every row's
  // `exceptions`. No boot path may DELETE FROM perm_rules.

  // Migrate tool_permissions_cache data into perm_rules
  const hasTPC = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tool_permissions_cache'").get();
  if (hasTPC) {
    const rows = syncOutbox.getDb().prepare('SELECT * FROM tool_permissions_cache').all();
    if (rows.length > 0) {
      const ins = syncOutbox.getDb().prepare(
        `INSERT OR IGNORE INTO perm_rules (rule, list_type, scope, project, always_ask)
         VALUES (?, 'allow', ?, ?, ?)`
      );
      for (const r of rows) {
        if (r.project_path === '__always_ask__') {
          // always_ask flag — update existing rule or insert
          syncOutbox.getDb().prepare(
            `UPDATE perm_rules SET always_ask = 1 WHERE rule = ? AND list_type = 'allow'`
          ).run(r.tool_name);
          // If no row was updated (rule doesn't exist as broad rule), insert it as global
          ins.run(r.tool_name, 'global', '__global__', 1);
        } else {
          const scope = r.project_path === '__global__' ? 'global' : 'project';
          ins.run(r.tool_name, scope, r.project_path, 0);
        }
      }
      console.log(`  Migrated ${rows.length} entries from tool_permissions_cache → perm_rules`);
    }
    syncOutbox.getDb().exec('DROP TABLE tool_permissions_cache');
    console.log('  Dropped tool_permissions_cache table');
  }

  // Add parent_id column to prompts for tree grouping
  if (writeLock._safeAlterAddColumn('prompts', 'parent_id INTEGER REFERENCES prompts(id) ON DELETE SET NULL')) {
    writeLock.ensureTableSchema('prompts', 'CREATE INDEX IF NOT EXISTS idx_prompts_parent ON prompts(parent_id)');
    console.log('  Added parent_id column to prompts table');
  }

  // Add auto_approvals table
  const hasAutoApprovals = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='auto_approvals'").get();
  if (!hasAutoApprovals) {
    writeLock.ensureTableSchema('auto_approvals', `
      CREATE TABLE IF NOT EXISTS auto_approvals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pattern TEXT NOT NULL,
        response TEXT NOT NULL DEFAULT 'yes',
        label TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '',
        enabled INTEGER DEFAULT 1,
        occurrences INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(pattern)
      );
    `);
  }

  // Add approval_rules table (learned rules from AI agent)
  const hasApprovalRules = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='approval_rules'").get();
  if (!hasApprovalRules) {
    writeLock.ensureTableSchema('approval_rules', `
      CREATE TABLE IF NOT EXISTS approval_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pattern TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        description TEXT DEFAULT '',
        category TEXT DEFAULT '',
        risk_level TEXT DEFAULT 'low',
        enabled INTEGER DEFAULT 1,
        times_matched INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE(pattern)
      );
    `);
  }

  // Add command_signature column for signature-based matching (faster than regex).
  // Was a raw try{SELECT}catch{ALTER} pair against getDb() — post-flip that SELECT
  // throws "no such table" against the (now-empty-of-approval_rules) base file, and
  // the ALTER inside the catch throws too (uncaught) instead of being suppressed by
  // the try. _safeAlterAddColumn checks+alters the SAME (correctly domain-routed)
  // handle, so it can't observe that split-brain state.
  if (writeLock._safeAlterAddColumn('approval_rules', "command_signature TEXT DEFAULT ''")) {
    writeLock.ensureTableSchema('approval_rules', 'CREATE INDEX IF NOT EXISTS idx_approval_rules_signature ON approval_rules(command_signature)');
  }

  // Audit: which self-adapt signal (if any) auto-created a learned rule.
  writeLock._safeAlterAddColumn('approval_rules', "auto_learned_source TEXT DEFAULT ''");

  // Rename generic "Local dev operations" rules with descriptive labels
  {
    const labelMap = [
      { pattern: 'echo\\s+.*>\\s*\\/tmp\\/', label: 'Write to /tmp', desc: 'Echo output to temp files' },
      { pattern: 'cat\\s', label: 'Read file contents', desc: 'View file contents with cat' },
      { pattern: 'ls\\s', label: 'List directory', desc: 'List files and directories' },
      { pattern: 'pwd', label: 'Print working directory', desc: 'Show current directory path' },
      { pattern: 'git\\s+(status|log|diff|branch|show)', label: 'Git read operations', desc: 'Read-only git commands' },
      { pattern: 'node\\s+-e', label: 'Node one-liner', desc: 'Run inline Node.js expression' },
      { pattern: 'python3?\\s+-c', label: 'Python one-liner', desc: 'Run inline Python expression' },
      { pattern: 'npm\\s+(run|test|start)', label: 'npm script', desc: 'Run npm scripts (run, test, start)' },
      { pattern: 'mkdir\\s+-?p?\\s', label: 'Create directory', desc: 'Create directories with mkdir' },
      { pattern: '>\\s*\\/tmp\\/', label: 'Write to /tmp', desc: 'Redirect output to temp files' },
      { pattern: 'touch\\s', label: 'Create empty file', desc: 'Create or update file timestamps' },
      { pattern: 'cp\\s', label: 'Copy files', desc: 'Copy files or directories' },
      { pattern: 'mv\\s', label: 'Move/rename files', desc: 'Move or rename files' },
    ];
    const stmt = writeLock.dbFor('approval_rules').prepare(
      `UPDATE approval_rules SET label = ?, description = ? WHERE pattern = ? AND label = 'Local dev operations'`
    );
    for (const { pattern, label, desc } of labelMap) {
      stmt.run(label, desc, pattern);
    }
  }

  // Approval prompts and tool identity are live-turn state. This table is only a
  // payload-free categorical outcome/control ledger; _rebuildAuxiliary... below
  // physically removes the legacy command/tool/reasoning columns on upgrade.
  writeLock.ensureTableSchema('approval_decisions', `
    CREATE TABLE IF NOT EXISTS approval_decisions (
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
    CREATE INDEX IF NOT EXISTS idx_approval_decisions_session ON approval_decisions(session_id);
    CREATE INDEX IF NOT EXISTS idx_approval_decisions_created ON approval_decisions(created_at);
  `);

  // Safe additive columns let the physical rebuild below copy operational state
  // from every historical table shape before dropping prohibited fields.
  S.ensureApprovalDecisionColumns(writeLock._safeAlterAddColumn);
  writeLock.ensureTableSchema('approval_decisions', `
    CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_decisions_memda_intent
      ON approval_decisions(intent_hash) WHERE intent_hash != '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_decisions_memda_resolution
      ON approval_decisions(resolution_id) WHERE resolution_id != '';
    CREATE INDEX IF NOT EXISTS idx_approval_decisions_memda_forward
      ON approval_decisions(forward_state, forward_updated_at) WHERE forward_state != '';
  `);

  // Approval telemetry is deliberately categorical and content-free. The live
  // approval prompt/tool/screen remains in the active runtime only.
  writeLock.ensureTableSchema('approval_observations', `
    CREATE TABLE IF NOT EXISTS approval_observations (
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
    CREATE INDEX IF NOT EXISTS idx_approval_observations_session ON approval_observations(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_approval_observations_fingerprint ON approval_observations(screen_fingerprint, created_at);
  `);

  const hasApprovalRescuePatterns = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='approval_rescue_patterns'").get();
  if (!hasApprovalRescuePatterns) {
    writeLock.ensureTableSchema('approval_rescue_patterns', `
      CREATE TABLE IF NOT EXISTS approval_rescue_patterns (
        fingerprint TEXT PRIMARY KEY,
        provider_id TEXT DEFAULT '',
        detection_source TEXT DEFAULT '',
        gate_reason TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'candidate',
        attempts INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_decision TEXT DEFAULT '',
        last_outcome TEXT DEFAULT '',
        last_diagnosis TEXT DEFAULT '',
        rule_label TEXT DEFAULT '',
        rule_description TEXT DEFAULT '',
        approval_key TEXT DEFAULT '',
        requires_enter INTEGER DEFAULT 1,
        promoted_rule_id INTEGER,
        cooldown_until_ms INTEGER DEFAULT 0,
        last_warning_at_ms INTEGER DEFAULT 0,
        last_seen_at_ms INTEGER DEFAULT 0,
        last_attempt_at_ms INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_approval_rescue_patterns_provider ON approval_rescue_patterns(provider_id, status);
      CREATE INDEX IF NOT EXISTS idx_approval_rescue_patterns_updated ON approval_rescue_patterns(updated_at);
    `);
  }

  const hasApprovalAiRefinementRules = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='approval_ai_refinement_rules'").get();
  if (!hasApprovalAiRefinementRules) {
    writeLock.ensureTableSchema('approval_ai_refinement_rules', `
      CREATE TABLE IF NOT EXISTS approval_ai_refinement_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fingerprint TEXT NOT NULL UNIQUE,
        provider_id TEXT DEFAULT '',
        miss_type TEXT DEFAULT '',
        source TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'candidate',
        detector_pattern TEXT DEFAULT '',
        question_pattern TEXT DEFAULT '',
        yes_pattern TEXT DEFAULT '',
        anchor_pattern TEXT DEFAULT '',
        tool_name TEXT DEFAULT '',
        command_pattern TEXT DEFAULT '',
        warning_pattern TEXT DEFAULT '',
        approve_key TEXT DEFAULT '',
        confidence REAL DEFAULT 0,
        rationale TEXT DEFAULT '',
        sample_redacted_tail TEXT DEFAULT '',
        validation_status TEXT DEFAULT '',
        validation_message TEXT DEFAULT '',
        telemetry_status TEXT DEFAULT '',
        telemetry_error TEXT DEFAULT '',
        last_seen_at_ms INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_approval_ai_refinement_rules_provider ON approval_ai_refinement_rules(provider_id, status);
      CREATE INDEX IF NOT EXISTS idx_approval_ai_refinement_rules_updated ON approval_ai_refinement_rules(updated_at);
    `);
  }
  // Composite (status, updated_at) index — created OUTSIDE the table-creation guard
  // so existing DBs get it too. The self-adapt maintenance pass and the hot approval
  // detection path both run `WHERE status='active' ORDER BY updated_at DESC`. Without
  // this index SQLite walked the updated_at index and fetched EVERY row to check
  // status — on a table that accumulates failed-validation rules, that sifted every row
  // per call, a main-loop freeze on a cold, remote filesystem. The composite index seeks
  // straight to the active rows (seconds → 0ms, measured). Cheap to maintain:
  // this table is written only on approval misses.
  try {
    writeLock.dbFor('approval_ai_refinement_rules').prepare("CREATE INDEX IF NOT EXISTS idx_approval_ai_refinement_rules_status_updated ON approval_ai_refinement_rules(status, updated_at)").run();
  } catch { /* table may not exist on older transitional schemas */ }

  const hasApprovalAiRefinementWarnings = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='approval_ai_refinement_warnings'").get();
  if (!hasApprovalAiRefinementWarnings) {
    writeLock.ensureTableSchema('approval_ai_refinement_warnings', `
      CREATE TABLE IF NOT EXISTS approval_ai_refinement_warnings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        fingerprint TEXT NOT NULL,
        session_id TEXT DEFAULT '',
        provider_id TEXT DEFAULT '',
        severity TEXT DEFAULT 'warning',
        status TEXT DEFAULT 'open',
        title TEXT NOT NULL DEFAULT '',
        message TEXT DEFAULT '',
        evidence TEXT DEFAULT '',
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        resolved_at TEXT DEFAULT ''
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_ai_refinement_warnings_open
        ON approval_ai_refinement_warnings(fingerprint, status)
        WHERE status = 'open';
      CREATE INDEX IF NOT EXISTS idx_approval_ai_refinement_warnings_session ON approval_ai_refinement_warnings(session_id, status);
    `);
  }

  // Add code_reviews tables
  const hasCodeReviews = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='code_reviews'").get();
  if (!hasCodeReviews) {
    writeLock.ensureTableSchema('code_reviews', `
      CREATE TABLE IF NOT EXISTS code_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT,
        project_path TEXT NOT NULL,
        review_type TEXT DEFAULT 'code',
        artifact_path TEXT DEFAULT '',
        artifact_hash TEXT DEFAULT '',
        base_ref TEXT DEFAULT '',
        status TEXT DEFAULT 'draft',
        summary TEXT DEFAULT '',
        file_count INTEGER DEFAULT 0,
        comment_count INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        submitted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_code_reviews_session ON code_reviews(session_id);
      CREATE INDEX IF NOT EXISTS idx_code_reviews_project ON code_reviews(project_path);

      CREATE TABLE IF NOT EXISTS review_comments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        review_id INTEGER NOT NULL REFERENCES code_reviews(id) ON DELETE CASCADE,
        file_path TEXT NOT NULL,
        line_start INTEGER NOT NULL,
        line_end INTEGER,
        side TEXT DEFAULT 'new',
        anchor_kind TEXT DEFAULT 'line',
        block_id TEXT DEFAULT '',
        body TEXT NOT NULL,
        severity TEXT DEFAULT 'comment',
        status TEXT DEFAULT 'open',
        ai_generated INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_review_comments_review ON review_comments(review_id);
    `);
  }
  if (writeLock._tableExists('code_reviews')) {
    writeLock._safeAlterAddColumn('code_reviews', "review_type TEXT DEFAULT 'code'");
    writeLock._safeAlterAddColumn('code_reviews', "artifact_path TEXT DEFAULT ''");
    writeLock._safeAlterAddColumn('code_reviews', "artifact_hash TEXT DEFAULT ''");
    writeLock.ensureTableSchema('code_reviews', 'CREATE INDEX IF NOT EXISTS idx_code_reviews_artifact ON code_reviews(review_type, artifact_path)');
  }
  if (writeLock._tableExists('review_comments')) {
    writeLock._safeAlterAddColumn('review_comments', "anchor_kind TEXT DEFAULT 'line'");
    writeLock._safeAlterAddColumn('review_comments', "block_id TEXT DEFAULT ''");
  }

  // Add insights tables (session analysis, groups, skills, recommendations)
  const hasSessionAnalyses = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_analyses'").get();
  if (!hasSessionAnalyses) {
    // session_analyses/insight_groups/insight_skills/insight_recommendations/
    // analysis_runs are all classified 'telemetry' (db-domains.js) — homogeneous
    // domain, single ensureTableSchema() call.
    writeLock.ensureTableSchema('session_analyses', `
      CREATE TABLE IF NOT EXISTS session_analyses (
        ctm_session_id TEXT PRIMARY KEY,
        project TEXT,
        title TEXT,
        category TEXT,
        topics TEXT DEFAULT '[]',
        skills_used TEXT DEFAULT '[]',
        complexity TEXT,
        summary TEXT,
        pattern TEXT,
        first_message TEXT,
        session_modified_at TEXT,
        analyzed_at TEXT DEFAULT (datetime('now')),
        token_count INTEGER DEFAULT 0,
        message_count INTEGER DEFAULT 0,
        prompt_efficiency TEXT DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_session_analyses_category ON session_analyses(category);
      CREATE INDEX IF NOT EXISTS idx_session_analyses_analyzed ON session_analyses(analyzed_at);

      CREATE TABLE IF NOT EXISTS insight_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        category TEXT,
        is_internal INTEGER DEFAULT 0,
        session_ids TEXT DEFAULT '[]',
        session_count INTEGER DEFAULT 0,
        generated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS insight_skills (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        title TEXT,
        description TEXT,
        trigger_pattern TEXT,
        category TEXT,
        is_internal INTEGER DEFAULT 0,
        based_on TEXT DEFAULT '[]',
        priority TEXT DEFAULT 'low',
        example_sessions TEXT DEFAULT '[]',
        generated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS insight_recommendations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        category TEXT,
        title TEXT NOT NULL,
        description TEXT,
        evidence TEXT DEFAULT '{}',
        impact TEXT DEFAULT 'medium',
        actionable TEXT,
        generated_at TEXT DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS analysis_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT DEFAULT (datetime('now')),
        completed_at TEXT,
        sessions_analyzed INTEGER DEFAULT 0,
        sessions_skipped INTEGER DEFAULT 0,
        status TEXT DEFAULT 'running'
      );
    `);
  }

  // Add prompt_executions table (harvested session messages)
  const hasPromptExecs = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='prompt_executions'").get();
  if (!hasPromptExecs) {
    writeLock.ensureTableSchema('prompt_executions', `
      CREATE TABLE IF NOT EXISTS prompt_executions (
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
        UNIQUE(session_id, message_index)
      );
      CREATE INDEX IF NOT EXISTS idx_pe_session ON prompt_executions(session_id);
      CREATE INDEX IF NOT EXISTS idx_pe_role ON prompt_executions(role);
      CREATE INDEX IF NOT EXISTS idx_pe_project ON prompt_executions(project_path);
      CREATE INDEX IF NOT EXISTS idx_pe_executed ON prompt_executions(executed_at);
      CREATE INDEX IF NOT EXISTS idx_pe_execution_page
        ON prompt_executions(executed_at DESC, session_id ASC, message_index ASC);
      CREATE INDEX IF NOT EXISTS idx_pe_harvest_pairs ON prompt_executions(role, executed_at, session_id, message_index);
    `);
  }
  writeLock._safeAlterAddColumn('prompt_executions', "source_message_id TEXT NOT NULL DEFAULT ''");
  writeLock.ensureTableSchema('prompt_executions', `CREATE INDEX IF NOT EXISTS idx_pe_source_message
    ON prompt_executions(source_message_id) WHERE source_message_id!=''`);
  // Do not physically purge legacy payload columns during ordinary startup.
  // tools/migrate-conversation-storage-v2.js owns that destructive boundary.

  // Add prompt_patterns table (detected reusable patterns)
  const hasPromptPatterns = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='prompt_patterns'").get();
  if (!hasPromptPatterns) {
    writeLock.ensureTableSchema('prompt_patterns', `
      CREATE TABLE IF NOT EXISTS prompt_patterns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        normalized_text TEXT NOT NULL,
        frequency INTEGER DEFAULT 1,
        example_text TEXT,
        sessions TEXT DEFAULT '[]',
        projects TEXT DEFAULT '[]',
        last_used_at TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE(normalized_text)
      );
    `);
  }

  // Add harvest_state table (singleton watermark for incremental scanning)
  const hasHarvestState = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='harvest_state'").get();
  if (!hasHarvestState) {
    writeLock.ensureTableSchema('harvest_state', `
      CREATE TABLE IF NOT EXISTS harvest_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_scan_at TEXT,
        files_scanned INTEGER DEFAULT 0,
        prompts_harvested INTEGER DEFAULT 0
      );
    `);
  }

  // Add lifecycle_status column to prompts for prompt lifecycle
  writeLock._safeAlterAddColumn('prompts', "lifecycle_status TEXT DEFAULT 'draft'");

  // Rename lifecycle statuses: tested→used, proven→frequent. Unconditional/every-boot
  // DML on `prompts` (core) — must target the same handle prompts actually lives on
  // post-flip, or this throws "no such table" on every single boot forever (not just
  // once), unlike the guarded CREATE/ALTER blocks above.
  writeLock.dbFor('prompts').exec("UPDATE prompts SET lifecycle_status = 'used' WHERE lifecycle_status = 'tested'");
  writeLock.dbFor('prompts').exec("UPDATE prompts SET lifecycle_status = 'frequent' WHERE lifecycle_status = 'proven'");

  // Add last_lifecycle_refresh_at column to harvest_state
  writeLock._safeAlterAddColumn('harvest_state', 'last_lifecycle_refresh_at TEXT');

  // startup_tasks: tracks active sessions for crash-safe restore on restart
  const hasStartupTasks = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='startup_tasks'").get();
  if (!hasStartupTasks) {
    writeLock.ensureTableSchema('startup_tasks', `
      CREATE TABLE IF NOT EXISTS startup_tasks (
        ctm_session_id TEXT PRIMARY KEY,
        label      TEXT NOT NULL DEFAULT '',
        cmd        TEXT NOT NULL DEFAULT '',
        args       TEXT NOT NULL DEFAULT '[]',
        cwd        TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
  }

  // Each ALTER is independently checked. A failure must identify its column and
  // must not silently skip the migrations that follow it.
  const ensureStartupTaskColumn = (name, ddl) => {
    try {
      const d = writeLock.dbFor('startup_tasks');
      const columns = d.prepare("PRAGMA table_info(startup_tasks)").all();
      if (!columns.some(column => column.name === name)) d.exec(ddl);
      return true;
    } catch (error) {
      if (S.classifySqliteError(error) === 'sqlite_schema_exists') {
        syncOutbox._expectedSqlite(`startup-task-ddl:${name}:exists`);
      } else {
        syncOutbox._reportDbError(`startup-task-ddl:${name}`, error);
      }
      return false;
    }
  };

  // Crash-safe model restore and native Memda session identity.
  ensureStartupTaskColumn('model_id', "ALTER TABLE startup_tasks ADD COLUMN model_id TEXT DEFAULT NULL");
  ensureStartupTaskColumn('type', "ALTER TABLE startup_tasks ADD COLUMN type TEXT DEFAULT 'pty'");
  ensureStartupTaskColumn('chat_session_id', "ALTER TABLE startup_tasks ADD COLUMN chat_session_id TEXT DEFAULT NULL");

  // startup_tasks no longer gets provider identity columns on new/current
  // schemas. Old databases may still have claude_session_id/agent_session_id
  // after migration; those columns are compatibility diagnostics only.

  // Multi-session coordination.
  ensureStartupTaskColumn('worktree_path', "ALTER TABLE startup_tasks ADD COLUMN worktree_path TEXT DEFAULT NULL");
  ensureStartupTaskColumn('branch', "ALTER TABLE startup_tasks ADD COLUMN branch TEXT DEFAULT NULL");

  // Add lifecycle/lease fields to startup_tasks. This table represents active
  // sessions that should be restored after a CTM crash; the lifecycle fields
  // prevent rows left behind during partial exit handling from being treated
  // as permanently desired-running.
  ensureStartupTaskColumn('ctm_instance_id', "ALTER TABLE startup_tasks ADD COLUMN ctm_instance_id TEXT DEFAULT ''");
  ensureStartupTaskColumn('ctm_pid', 'ALTER TABLE startup_tasks ADD COLUMN ctm_pid INTEGER DEFAULT 0');
  ensureStartupTaskColumn('status', "ALTER TABLE startup_tasks ADD COLUMN status TEXT DEFAULT 'running'");
  ensureStartupTaskColumn('exited_at', "ALTER TABLE startup_tasks ADD COLUMN exited_at TEXT DEFAULT ''");
  ensureStartupTaskColumn('last_heartbeat', "ALTER TABLE startup_tasks ADD COLUMN last_heartbeat TEXT DEFAULT ''");

  // Add durable operator-attention dismissal markers to startup_tasks. These
  // travel with active sessions across CTM restarts and are reset only by a
  // later user prompt/input marker, not by passive status heartbeats.
  ensureStartupTaskColumn('attention_dismissed_at', 'ALTER TABLE startup_tasks ADD COLUMN attention_dismissed_at INTEGER DEFAULT 0');
  ensureStartupTaskColumn('attention_dismissed_input_at', 'ALTER TABLE startup_tasks ADD COLUMN attention_dismissed_input_at INTEGER DEFAULT 0');
  ensureStartupTaskColumn('last_user_prompt_input_at', 'ALTER TABLE startup_tasks ADD COLUMN last_user_prompt_input_at INTEGER DEFAULT 0');
  ensureStartupTaskColumn('last_meaningful_activity_at', 'ALTER TABLE startup_tasks ADD COLUMN last_meaningful_activity_at INTEGER DEFAULT 0');
  ensureStartupTaskColumn('lifecycle_pinned', 'ALTER TABLE startup_tasks ADD COLUMN lifecycle_pinned INTEGER DEFAULT 0');

  // Per-session MCP-profile
  // setting, persisted so it survives a CTM restart / deferred restore. '' (old rows, and
  // any row nobody ever set) reads as "no opinion" through normalizeMcpProfile() and
  // resolves to the 'full' default — byte-identical argv.
  ensureStartupTaskColumn('mcp_profile', "ALTER TABLE startup_tasks ADD COLUMN mcp_profile TEXT DEFAULT ''");

  // Persistent scrollback used to live in a `scrollback_log` table (tmux-inspired),
  // but scrollback is now persisted as per-session snapshot files (see
  // lib/scrollback-snapshot-store.js). The table is no longer created; existing
  // installs have it dropped by the schema v10 migration. scrollback_identity
  // (below) is kept — it still guards restore against cross-session content.
  writeLock.dbFor('scrollback_identity').prepare(`
    CREATE TABLE IF NOT EXISTS scrollback_identity (
      ctm_session_id     TEXT PRIMARY KEY,
      agent_type         TEXT NOT NULL DEFAULT '',
      agent_session_id   TEXT NOT NULL DEFAULT '',
      provider_resume_id TEXT NOT NULL DEFAULT '',
      cwd                TEXT NOT NULL DEFAULT '',
      cmd                TEXT NOT NULL DEFAULT '',
      args_hash          TEXT NOT NULL DEFAULT '',
      updated_at         TEXT DEFAULT (datetime('now'))
    )
  `).run();

  // Hooks table — user-registered event hooks (tmux-inspired)
  const hasHooks = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='hooks'").get();
  if (!hasHooks) {
    writeLock.dbFor('hooks').prepare(`
      CREATE TABLE IF NOT EXISTS hooks (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        event       TEXT NOT NULL,
        action_type TEXT NOT NULL,
        action_config TEXT NOT NULL DEFAULT '{}',
        filter      TEXT,
        enabled     INTEGER DEFAULT 1,
        created_at  TEXT DEFAULT (datetime('now'))
      )
    `).run();
  }

  writeLock._safeAlterAddColumn('agent_sessions', "model_provider TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('agent_sessions', "model_selected TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('agent_sessions', "model_source TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('agent_sessions', "model_observed_at INTEGER DEFAULT 0");
  writeLock._safeAlterAddColumn('agent_sessions', "model_last_turn TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('agent_sessions', "title TEXT DEFAULT ''");
  writeLock._safeAlterAddColumn('agent_sessions', 'import_parser_version INTEGER DEFAULT 0');
  writeLock._safeAlterAddColumn('agent_sessions', 'compact_bak_size INTEGER DEFAULT 0');
  if (writeLock._tableExists('agent_sessions') && !writeLock._tableHasColumn('agent_sessions', 'tokens_total')) {
    writeLock._safeAlterAddColumn('agent_sessions', 'tokens_total INTEGER');
    writeLock._safeAlterAddColumn('agent_sessions', 'tokens_ctx INTEGER');
    writeLock._safeAlterAddColumn('agent_sessions', 'tokens_window INTEGER');
    writeLock._safeAlterAddColumn('agent_sessions', 'tokens_exact INTEGER DEFAULT 0');
    writeLock._safeAlterAddColumn('agent_sessions', 'tokens_breakdown TEXT');
    writeLock._safeAlterAddColumn('agent_sessions', 'tokens_updated_at TEXT');
  }

  // --- FTS5 on session_analyses (full-text search) ---
  // Fix: session_analyses_fts is classified 'telemetry' (db-domains.js) —
  // probe the routed handle (dbFor), not base, for the same post-flip
  // false-negative reason as the sessions/prompts_fts/session_index guards
  const hasFts = writeLock.dbFor('session_analyses_fts').prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_analyses_fts'").get();
  if (!hasFts) {
    try {
      // session_analyses_fts is telemetry, following its content table
      // session_analyses (FTS co-location rule, db-domains.js).
      writeLock.ensureTableSchema('session_analyses_fts', `
        CREATE VIRTUAL TABLE IF NOT EXISTS session_analyses_fts USING fts5(
          title, summary, topics, category, skills_used, first_message, project,
          content='', contentless_delete=1, tokenize='porter unicode61'
        )
      `);
      console.log('[db] Created session_analyses_fts table');
    } catch (e) {
      console.error('[db] FTS5 creation failed (may not be compiled in):', e.message);
    }
  }

  // --- session_messages table (deep message search) ---
  const hasSessionMessages = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages'").get();
  if (!hasSessionMessages) {
    syncOutbox.getDb().exec(`
      CREATE TABLE session_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ctm_session_id TEXT NOT NULL,
        message_index INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at TEXT,
        UNIQUE(ctm_session_id, message_index)
      );
      CREATE INDEX IF NOT EXISTS idx_session_messages_session ON session_messages(ctm_session_id);
    `);
    console.log('[db] Created session_messages table');
  }

  // Covering index for the hot user-prompt query in apiSessionPrompts:load
  // (WHERE ctm_session_id = ? AND role = 'user' ORDER BY message_index). The
  // table-create block above only fires for fresh DBs; run this every init
  // (idempotent) so existing DBs get the index too. Turns a filtered partial
  // scan + sort into a pre-ordered index range scan.
  // Guard on the column: a v0 DB still has session_messages.session_id at this
  // point — the rename to ctm_session_id happens later in this same pass — so an
  // unguarded CREATE INDEX here throws "no such column: ctm_session_id" and aborts
  // the whole v0→current migration. migrateToV1() builds it itself right after
  // the rename so a migrating DB still gets the index in this same pass.
  if (writeLock._tableHasColumn('session_messages', 'ctm_session_id')) {
    syncOutbox.getDb().exec(
      "CREATE INDEX IF NOT EXISTS idx_session_messages_user_prompts ON session_messages(ctm_session_id, role, message_index);"
    );
  }

  // --- FTS5 on session_messages ---
  const hasMsgFts = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages_fts'").get();
  if (!hasMsgFts) {
    try {
      syncOutbox.getDb().exec(`
        CREATE VIRTUAL TABLE session_messages_fts USING fts5(
          content,
          content='', contentless_delete=1, tokenize='porter unicode61'
        )
      `);
      console.log('[db] Created session_messages_fts table');
    } catch (e) {
      console.error('[db] session_messages_fts creation failed:', e.message);
    }
  }

  // session_message_rows is retired by schema v23. Fresh and subsequent boots
  // initialize Conversation Store v2 only; the legacy rows are handled by the offline
  // service-entry migration before this process opens the database.

  // --- Transcript row store + FTS ---
  // Provider JSONL files are source logs. Search/review request paths read the
  // local row store, so create and backfill the transcript FTS index at DB
  // migration time instead of the first user search.
  try {
    S.ensureTranscriptTables(syncOutbox.getDb(), { skipFtsBackfill: true });
    S.conversationSourceRegistry.ensureConversationKernelTables(syncOutbox.getDb(), { resolveTableDb: (_d, table) => writeLock.dbFor(table) });
    // Heal rows keyed by a rollout's own agent_session_id instead of the owning ctm_session_id (idempotent,
    // bounded); transcript_files is firehose, agent_sessions is core, so pass the core handle.
    const healed = S.healSelfLinkedTranscriptKeys(syncOutbox.getDb(), { coreDb: writeLock.getDomainDb('core') });
    if (healed && (healed.files || healed.events)) {
      console.log(`[db] healed self-linked transcript keys: sessions=${healed.sessions}, files=${healed.files}, events=${healed.events}`);
    }
    // Adopt v2 partitions stranded under a rollout's own id (delete + cursors; boot import replays them under the owner key).
    const swept = require('../../lib/conversation-self-link-adoption').sweepSelfLinkedConversationPartitions(syncOutbox.getDb(), { coreDb: writeLock.getDomainDb('core'), apply: true });
    if (swept.adopted || swept.skipped.length) console.log(`[db] adopted self-linked conversation partitions: ${swept.adopted}/${swept.candidates}${swept.skipped.length ? ` skipped=${swept.skipped.length}` : ''}`);
  } catch (e) {
    console.error('[db] transcript row-store migration failed:', e.message);
  }

  // --- Embedding map table (vector search) ---
  const hasEmbeddingMap = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='embedding_map'").get();
  if (!hasEmbeddingMap) {
    syncOutbox.getDb().exec(`
      CREATE TABLE embedding_map (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        entity_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(entity_id, model)
      );
      CREATE INDEX IF NOT EXISTS idx_embedding_map_type ON embedding_map(entity_type);
      CREATE INDEX IF NOT EXISTS idx_embedding_map_model ON embedding_map(model);
    `);
    console.log('[db] Created embedding_map table');
  }

  // --- Unified `sessions` table (replaces session_index + session_titles) ---
  // Skip if already migrated to v1 schema (ctm_sessions + agent_sessions)
  //
  // Fix: both
  // existence probes MUST run against the ROUTED handle (dbFor), not the base
  // file. ctm_sessions/sessions are classified 'core' — once core has flipped,
  // the real ctm_sessions table physically lives in core.db, not base. Probing
  // getDb() (base) then false-negatives on EVERY boot after the flip, so the
  // CREATE below would fire every boot and recreate an empty `sessions` shell
  // inside core.db — which the classification reconcile then sees as an
  // unexpected 'gain' for a terminal-phase domain and parks it
  // (DOMAIN_SPLIT_CLASSIFICATION_UNSAFE). Pre-split / flag-off: dbFor() ===
  // getDb(), so this is byte-identical to the old probe.
  const _hasCtmSessionsAlready = writeLock.dbFor('ctm_sessions').prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get();
  const hasSessionsTable = writeLock.dbFor('sessions').prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get();
  if (!hasSessionsTable && !_hasCtmSessionsAlready) {
    // Legacy `sessions` table is classified 'core' (db-domains.js). Routed via
    // ensureTableSchema so this lands in the same file ctm_sessions does — even if
    // the guard above (checked against base) false-negatives once core has flipped,
    // the CREATE lands in the CORE file, staying domain-classification compliant either way.
    writeLock.ensureTableSchema('sessions', `
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        agent_session_id TEXT DEFAULT '',
        provider TEXT DEFAULT 'claude',
        project_entry TEXT DEFAULT '',
        project_path TEXT DEFAULT '',
        cwd TEXT DEFAULT '',
        title TEXT DEFAULT '',
        user_renamed INTEGER DEFAULT 0,
        first_message TEXT DEFAULT '',
        starred INTEGER DEFAULT 0,
        jsonl_path TEXT DEFAULT '',
        file_size INTEGER DEFAULT 0,
        modified_at TEXT DEFAULT '',
        hostname TEXT DEFAULT '',
        model TEXT DEFAULT '',
        git_branch TEXT DEFAULT '',
        user_msg_count INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent_session_id) WHERE agent_session_id != '';
      CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_entry);
      CREATE INDEX IF NOT EXISTS idx_sessions_modified ON sessions(modified_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_starred ON sessions(starred) WHERE starred = 1;
    `);
    console.log('[db] Created sessions table');

    // Backfill from session_index (if exists)
    try {
      const hasOldIndex = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_index'").get();
      if (hasOldIndex) {
        const rows = syncOutbox.getDb().prepare('SELECT * FROM session_index').all();
        if (rows.length > 0) {
          const ins = syncOutbox.getDb().prepare(`
            INSERT OR IGNORE INTO sessions (id, agent_session_id, project_entry, project_path, cwd, first_message, jsonl_path, file_size, modified_at, hostname, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `);
          const txn = syncOutbox.getDb().transaction(() => {
            for (const r of rows) {
              ins.run(
                r.ctm_session_id,
                r.agent_session_id !== r.ctm_session_id ? r.agent_session_id : '',
                r.project_entry || '', r.project_path || '', r.cwd || '',
                r.first_message || '', r.jsonl_path || '', r.file_size || 0,
                r.modified_at || '', r.hostname || '', r.updated_at || new Date().toISOString()
              );
            }
          });
          txn();
          console.log(`[db] Backfilled ${rows.length} sessions from session_index`);
        }
      }
    } catch (error) {
      syncOutbox._handleLegacyBackfillFailure(
        'legacy-backfill:session-index',
        'legacy-backfill:session-index-missing',
        error,
      );
    }

    // Backfill titles from session_titles
    try {
      const hasOldTitles = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_titles'").get();
      if (hasOldTitles) {
        const titles = syncOutbox.getDb().prepare('SELECT * FROM session_titles').all();
        if (titles.length > 0) {
          const upd = syncOutbox.getDb().prepare(`
            UPDATE sessions SET title = ?, user_renamed = ? WHERE id = ? OR agent_session_id = ?
          `);
          const ins = syncOutbox.getDb().prepare(`
            INSERT OR IGNORE INTO sessions (id, title, user_renamed) VALUES (?, ?, ?)
          `);
          const txn = syncOutbox.getDb().transaction(() => {
            for (const t of titles) {
              const changed = upd.run(t.title, t.user_renamed || 0, t.session_id, t.session_id);
              if (changed.changes === 0) {
                // Session not yet in sessions table — insert with session_id as PK
                ins.run(t.session_id, t.title, t.user_renamed || 0);
              }
            }
          });
          txn();
          console.log(`[db] Backfilled ${titles.length} titles from session_titles`);
        }
      }
    } catch (error) {
      syncOutbox._handleLegacyBackfillFailure(
        'legacy-backfill:session-titles',
        'legacy-backfill:session-titles-missing',
        error,
      );
    }

    // Backfill stars from settings JSON
    try {
      const pinSetting = syncOutbox.getDb().prepare("SELECT value FROM settings WHERE key = 'ui_pinned_sessions'").get();
      if (pinSetting) {
        const pins = JSON.parse(pinSetting.value);
        if (Array.isArray(pins) && pins.length > 0) {
          const upd = syncOutbox.getDb().prepare('UPDATE sessions SET starred = 1 WHERE id = ? OR agent_session_id = ?');
          const ins = syncOutbox.getDb().prepare('INSERT OR IGNORE INTO sessions (id, starred) VALUES (?, 1)');
          const txn = syncOutbox.getDb().transaction(() => {
            for (const pinId of pins) {
              const changed = upd.run(pinId, pinId);
              if (changed.changes === 0) ins.run(pinId);
            }
          });
          txn();
          console.log(`[db] Backfilled ${pins.length} starred sessions from ui_pinned_sessions`);
        }
      }
    } catch (error) {
      syncOutbox._handleLegacyBackfillFailure(
        'legacy-backfill:stars',
        'legacy-backfill:settings-missing',
        error,
      );
    }
  }

  // --- domain_tags column on prompts (auto-classification) ---
  if (writeLock._safeAlterAddColumn('prompts', "domain_tags TEXT DEFAULT '[]'")) {
    console.log('[db] Added domain_tags column to prompts');
  }

  // --- Prompts FTS5 for full-text search ---
  // Fix: probe the
  // ROUTED handle (dbFor), not base. prompts_fts is classified 'core'; once core
  // has flipped, the real table lives in core.db, so probing base false-negatives
  // every boot — which used to re-run the population INSERT below every boot too,
  // duplicating index entries per boot (it landed on the correct routed handle,
  // just guarded by the wrong probe).
  const promptsFtsDb = writeLock.dbFor('prompts_fts');
  const hasPromptsFts = promptsFtsDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='prompts_fts'").get();
  if (!hasPromptsFts) {
    try {
      // prompts_fts is core, following its content table `prompts` (FTS co-location
      // rule). Both the CREATE and the population INSERT route via the same handle —
      // the INSERT specifically must not diverge from the CREATE target, or a
      // post-flip false-negative guard would try to populate an FTS table that
      // doesn't exist on whatever handle it targets.
      promptsFtsDb.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS prompts_fts USING fts5(
          title, content, tags,
          content='prompts', content_rowid='id',
          tokenize='porter unicode61'
        )
      `);
      // Populate from existing prompts
      promptsFtsDb.exec(`INSERT INTO prompts_fts(rowid, title, content, tags) SELECT id, title, content, tags FROM prompts`);
      console.log('[db] Created prompts_fts table');
    } catch (e) {
      console.error('[db] prompts_fts creation failed:', e.message);
    }
  } else {
    // One-shot repair for duplicate index entries left behind by boots that ran
    // before the routed-probe fix above.
    //
    // The originally-specified trigger ("prompts_fts rowcount exceeds
    // the prompts rowcount") does NOT work — verified empirically: SQLite answers
    // an unqualified COUNT(*)/SELECT against an EXTERNAL-CONTENT fts5 table
    // (content='prompts') by reading THROUGH to the content table's rowid range,
    // never the physical index, so `SELECT COUNT(*) FROM prompts_fts` is always
    // exactly `SELECT COUNT(*) FROM prompts` regardless of how many times the
    // populate INSERT re-ran — it can never observe the very duplication it was
    // meant to detect. Use a durable one-shot marker instead (in `settings` —
    // base-resident, never routed, same table setSetting/getSetting use): run the
    // canonical rebuild recipe (lib/db-domains.js FTS_REBUILD_SQL) exactly once
    // ever per database. A rebuild-from-content is idempotent and can only leave
    // the index equal to or more correct than before, so running it unconditionally
    // on the first post-fix boot is safe even for an install that was never
    // actually duplicated — and the marker guarantees it can never loop.
    try {
      const REPAIR_MARKER = 'prompts_fts_s17_dedupe_rebuilt_at';
      const alreadyRepaired = syncOutbox.getDb().prepare('SELECT 1 FROM settings WHERE key = ?').get(REPAIR_MARKER);
      if (!alreadyRepaired) {
        for (const sql of S.FTS_REBUILD_SQL.prompts_fts) promptsFtsDb.exec(sql);
        syncOutbox.getDb().prepare(
          "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) "
          + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        ).run(REPAIR_MARKER, JSON.stringify(new Date().toISOString()));
        console.log('[db] Rebuilt prompts_fts once (one-shot repair for any pre-routed-probe-fix duplicate index entries)');
      }
    } catch (e) {
      console.error('[db] prompts_fts one-shot dedupe-rebuild failed:', e.message);
    }
  }
  migrateTo._runSetupTurnOwnerBackfill(); // one-shot boot backfill (impl below, outside this frozen fn)
  // --- skill_usage table (tracks /skill-name usage from sessions) ---
  // Fix: skill_usage is classified 'telemetry' (db-domains.js) — probe the
  // routed handle, not base, for the same post-flip false-negative reason as
  // the sessions/prompts_fts/session_index guards.
  const hasSkillUsage = writeLock.dbFor('skill_usage').prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='skill_usage'").get();
  if (!hasSkillUsage) {
    writeLock.ensureTableSchema('skill_usage', `
      CREATE TABLE IF NOT EXISTS skill_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        skill_name TEXT NOT NULL,
        source TEXT DEFAULT 'session',
        frequency INTEGER DEFAULT 1,
        last_used_at TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        UNIQUE(skill_name)
      );
    `);
    console.log('[db] Created skill_usage table');
  }

  // --- session_index table (persistent map: CTM tab ID ↔ agent session ID) ---
  // Works for all agents: Claude (JSONL ID), Codex (thread ID), Memda, etc.
  // Fix: session_index is classified 'core' (db-domains.js) — probe the
  // routed handle, not base, for the same post-flip false-negative reason as
  // the sessions/prompts_fts/skill_usage guards above.
  const hasSessionIndex = writeLock.dbFor('session_index').prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_index'").get();
  if (hasSessionIndex) {
    // Migrate: rename claude_session_id → agent_session_id if still using old schema
    const sessionIndexDb = writeLock.dbFor('session_index');
    const cols = sessionIndexDb.prepare("PRAGMA table_info(session_index)").all();
    if (cols.find(c => c.name === 'claude_session_id')) {
      sessionIndexDb.exec(`ALTER TABLE session_index RENAME COLUMN claude_session_id TO agent_session_id`);
      console.log('[db] Renamed session_index.claude_session_id → agent_session_id');
    }
  } else {
    writeLock.ensureTableSchema('session_index', `
      CREATE TABLE IF NOT EXISTS session_index (
        ctm_session_id TEXT NOT NULL,
        agent_session_id TEXT NOT NULL,
        project_entry TEXT DEFAULT '',
        project_path TEXT DEFAULT '',
        cwd TEXT DEFAULT '',
        label TEXT DEFAULT '',
        first_message TEXT DEFAULT '',
        jsonl_path TEXT DEFAULT '',
        file_size INTEGER DEFAULT 0,
        modified_at TEXT DEFAULT '',
        hostname TEXT DEFAULT '',
        updated_at TEXT DEFAULT (datetime('now')),
        PRIMARY KEY (ctm_session_id)
      );
      CREATE INDEX IF NOT EXISTS idx_session_index_agent ON session_index(agent_session_id);
    `);
    console.log('[db] Created session_index table');
  }

  // Backfill session_index from pre-v1 startup_tasks only. Newer databases use
  // agent_sessions as the provider identity authority and must not learn
  // mappings from startup_tasks.
  try {
    const startupCols = new Set(syncOutbox.getDb().prepare("PRAGMA table_info(startup_tasks)").all().map(c => c.name));
    const canBackfillLegacyStartup = startupCols.has('session_id') && startupCols.has('claude_session_id');
    const unmapped = canBackfillLegacyStartup ? syncOutbox.getDb().prepare(`
        SELECT s.session_id, s.claude_session_id, s.claude_project_dir, s.cwd, s.label, s.cmd, s.type
        FROM startup_tasks s
        WHERE s.claude_session_id IS NOT NULL AND s.claude_session_id != ''
          AND s.claude_session_id != s.session_id
          AND NOT EXISTS (SELECT 1 FROM session_index si WHERE si.ctm_session_id = s.session_id AND si.agent_session_id = s.claude_session_id)
      `).all() : [];
    if (unmapped.length > 0) {
      const txn = syncOutbox.getDb().transaction(() => {
        for (const row of unmapped) {
          const projectDir = row.claude_project_dir || '';
          const jsonlPath = runtimeKernel.legacyStartupTaskUsesClaudeStyleJsonl(row) && projectDir && row.claude_session_id
            ? require('path').join(projectDir, `${row.claude_session_id}.jsonl`) : '';
          syncOutbox.getDb().prepare(`
            INSERT INTO session_index (ctm_session_id, agent_session_id, cwd, label, jsonl_path)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(ctm_session_id) DO UPDATE SET
              agent_session_id = excluded.agent_session_id,
              cwd = COALESCE(NULLIF(excluded.cwd, ''), cwd),
              label = COALESCE(NULLIF(excluded.label, ''), label),
              jsonl_path = COALESCE(NULLIF(excluded.jsonl_path, ''), jsonl_path),
              updated_at = datetime('now')
          `).run(row.session_id, row.claude_session_id, row.cwd || '', row.label || '', jsonlPath);
        }
      });
      txn();
      console.log(`[db] Backfilled ${unmapped.length} session_index entries from startup_tasks`);
    }
  } catch (e) { /* startup_tasks may not exist yet — safe to skip */ }

  // Also backfill pre-v1 startup_tasks into sessions table before the v1 split.
  try {
    const hasSessionsTbl = syncOutbox.getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get();
    const startupCols = new Set(syncOutbox.getDb().prepare("PRAGMA table_info(startup_tasks)").all().map(c => c.name));
    const canBackfillLegacyStartup = startupCols.has('session_id') && startupCols.has('claude_session_id');
    if (hasSessionsTbl && canBackfillLegacyStartup) {
      const tasks = syncOutbox.getDb().prepare(`
        SELECT session_id, claude_session_id, claude_project_dir, cwd, label, cmd, type
        FROM startup_tasks
        WHERE claude_session_id IS NOT NULL AND claude_session_id != ''
      `).all();
      if (tasks.length > 0) {
        const ups = syncOutbox.getDb().prepare(`
          INSERT INTO sessions (id, agent_session_id, cwd, title, jsonl_path)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            agent_session_id = COALESCE(NULLIF(excluded.agent_session_id, ''), sessions.agent_session_id),
            cwd = COALESCE(NULLIF(excluded.cwd, ''), sessions.cwd),
            title = CASE WHEN sessions.user_renamed THEN sessions.title ELSE COALESCE(NULLIF(excluded.title, ''), sessions.title) END,
            jsonl_path = COALESCE(NULLIF(excluded.jsonl_path, ''), sessions.jsonl_path),
            updated_at = datetime('now')
        `);
        const txn = syncOutbox.getDb().transaction(() => {
          for (const t of tasks) {
            const projectDir = t.claude_project_dir || '';
            const jsonlPath = runtimeKernel.legacyStartupTaskUsesClaudeStyleJsonl(t) && projectDir && t.claude_session_id
              ? require('path').join(projectDir, `${t.claude_session_id}.jsonl`) : '';
            ups.run(t.session_id, t.claude_session_id !== t.session_id ? t.claude_session_id : '', t.cwd || '', t.label || '', jsonlPath);
          }
        });
        txn();
      }
    }
  } catch (e) { /* sessions table may not exist yet — safe to skip */ }

  // --- Schema version migration ---
  migrateTo.migrateSchemaIfNeeded();
  currentHosted._ensureHostedPrimarySchema();
  migrateTo._ensureDeclaredIndexes();
  listConversation._resetAgentSessionColumnCache(); // The column cache must never predate the ALTERs above
}
exports._runMigrationsInner = _runMigrationsInner;
