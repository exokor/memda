'use strict';

const { KNOWLEDGE_SEARCH_DDL } = require('./knowledge-search-schema');
const { ensureModelUsageLedgerSchema } = require('./model-usage-schema');
const { ensureWorkerRouteCapabilitySchema } = require('./model-worker-capability-schema');
const { ensureJobTables, ensureActionTables, ensureConnectionTables, ensureSlackCursorTables, ensureChatThreadTables } = require('./schema-ensure-tables');
const { BRAIN_SYNC_DDL, ensureBrainSyncSchema, ensureBrainSyncSchemaV2, ensureBrainSyncSchemaV3, createBrainSyncSentinel, dropBrainSyncSentinel } = require('./schema-brain-sync');

// Extracted from brain.js. createTables remains the frozen
// baseline and receives external schema helpers through dependency injection.
function ensureTurnLedgerSchema(db) {
  if (!db?.exec) throw new TypeError('turn ledger requires a SQLite database handle');
  db.exec(`CREATE TABLE IF NOT EXISTS turn_events (session_id TEXT NOT NULL, turn_id TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL UNIQUE, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL, causation_id TEXT, correlation_id TEXT, payload_json TEXT NOT NULL, payload_hash TEXT NOT NULL, schema_version INTEGER NOT NULL, PRIMARY KEY (session_id, turn_id, seq)); CREATE INDEX IF NOT EXISTS idx_turn_events_event_id ON turn_events(event_id); CREATE INDEX IF NOT EXISTS idx_turn_events_type ON turn_events(event_type, occurred_at); CREATE TABLE IF NOT EXISTS turn_snapshots (session_id TEXT NOT NULL, turn_id TEXT NOT NULL, last_seq INTEGER NOT NULL, state TEXT NOT NULL, terminal_status TEXT, answer_message_id TEXT, snapshot_json TEXT NOT NULL, snapshot_hash TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (session_id, turn_id)); CREATE INDEX IF NOT EXISTS idx_turn_snapshots_state ON turn_snapshots(state, updated_at); CREATE TABLE IF NOT EXISTS turn_event_outbox (event_id TEXT NOT NULL REFERENCES turn_events(event_id) ON DELETE CASCADE, destination TEXT NOT NULL, delivered_at TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (event_id, destination)); CREATE INDEX IF NOT EXISTS idx_turn_event_outbox_pending ON turn_event_outbox(delivered_at, updated_at) WHERE delivered_at IS NULL;`);
}
function createSchemaModule({ getDb, _columnExists, createTaskLedgerTables, ensureMemorySourceUniqueIndexOnly }) {
function createTables() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS owner (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      source_id TEXT,
      source_channel TEXT,
      memory_type TEXT NOT NULL,
      direction TEXT,
      participants TEXT,
      subject TEXT,
      content TEXT NOT NULL,
      content_raw TEXT,
      metadata TEXT,
      importance REAL DEFAULT 0.5,
      timestamp TEXT NOT NULL,
      ingested_at TEXT DEFAULT (datetime('now')),
      consolidated_at TEXT,
      archived_at TEXT,
      extraction_status TEXT DEFAULT 'pending',
      domain TEXT,
      topic TEXT,
      last_accessed TEXT,
      access_count INTEGER DEFAULT 0,
      dedup_group TEXT,
      trigger_hint TEXT DEFAULT '',
      embed_failed_count INTEGER,
      occurred_at_ms INTEGER
    );

    CREATE TABLE IF NOT EXISTS knowledge (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      subject TEXT NOT NULL,
      predicate TEXT NOT NULL,
      object TEXT NOT NULL,
      confidence REAL DEFAULT 0.5,
      source_memory_ids TEXT,
      first_seen TEXT NOT NULL,
      last_confirmed TEXT NOT NULL,
      times_confirmed INTEGER DEFAULT 1,
      superseded_by TEXT REFERENCES knowledge(id),
      status TEXT DEFAULT 'active',
      valid_from TEXT,
      valid_to TEXT,
      extraction_method TEXT DEFAULT 'llm',
      subject_entity_id TEXT,
      object_entity_id TEXT,
      metadata_json TEXT
    );

    ${KNOWLEDGE_SEARCH_DDL}

    CREATE TABLE IF NOT EXISTS patterns (
      id TEXT PRIMARY KEY,
      pattern_type TEXT NOT NULL,
      domain TEXT,
      description TEXT NOT NULL,
      pattern_data TEXT NOT NULL,
      sample_size INTEGER DEFAULT 0,
      confidence REAL DEFAULT 0.5,
      first_observed TEXT NOT NULL,
      last_observed TEXT NOT NULL,
      status TEXT DEFAULT 'active'
    );

    CREATE TABLE IF NOT EXISTS code_identity (
      id TEXT PRIMARY KEY,
      aspect TEXT NOT NULL,
      description TEXT NOT NULL,
      evidence TEXT,
      evidence_sources TEXT,
      strength REAL DEFAULT 0.5,
      repos_observed TEXT,
      first_seen TEXT,
      last_seen TEXT
    );

    CREATE TABLE IF NOT EXISTS people (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      aliases TEXT,
      identities TEXT,
      relationship TEXT,
      trust_level REAL DEFAULT 0.5,
      trust_reason TEXT,
      interaction_freq TEXT,
      last_interaction TEXT,
      notes TEXT
    );

    CREATE TABLE IF NOT EXISTS personas (
      id TEXT PRIMARY KEY,
      person_id TEXT REFERENCES people(id),
      persona_type TEXT,
      sharing_rules TEXT,
      tone TEXT,
      boundaries TEXT,
      examples TEXT,
      last_updated TEXT
    );

    CREATE TABLE IF NOT EXISTS current_state (
      id TEXT PRIMARY KEY,
      state_type TEXT NOT NULL,
      value TEXT NOT NULL,
      priority INTEGER DEFAULT 0,
      started_at TEXT,
      expires_at TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS kv_store (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS loop_checkpoints (
      loop_name TEXT PRIMARY KEY,
      last_run_at TEXT NOT NULL,
      last_memory_at TEXT,
      metadata TEXT,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS pending_questions (
      id TEXT PRIMARY KEY,
      question_type TEXT NOT NULL,
      question TEXT NOT NULL,
      context TEXT,
      options TEXT,
      priority TEXT DEFAULT 'normal',
      status TEXT DEFAULT 'pending',
      answer TEXT,
      resolution_type TEXT,
      resolution_evidence TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      answered_at TEXT,
      digest_delivered_at TEXT
    );

    CREATE TABLE IF NOT EXISTS agent_exchanges (
      id TEXT PRIMARY KEY,
      direction TEXT NOT NULL,
      remote_agent_id TEXT NOT NULL,
      person_id TEXT REFERENCES people(id),
      persona_id TEXT REFERENCES personas(id),
      topic TEXT,
      message_in TEXT,
      message_out TEXT,
      shared_knowledge TEXT,
      withheld TEXT,
      confidence REAL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS runtime_events (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      event_type TEXT NOT NULL,
      session_id TEXT,
      channel TEXT,
      turn_id TEXT,
      status TEXT,
      duration_ms INTEGER,
      occurred_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    -- Indexes
    CREATE INDEX IF NOT EXISTS idx_memories_source ON memories(source, source_id);
    CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(memory_type, timestamp);
    CREATE INDEX IF NOT EXISTS idx_memories_project_journal ON memories(source_channel, timestamp DESC)
      WHERE archived_at IS NULL AND source = 'memda-coding' AND memory_type = 'coding_journal';
    CREATE INDEX IF NOT EXISTS idx_memories_consolidation_cursor ON memories(timestamp ASC, id ASC)
      WHERE archived_at IS NULL
        AND (source = 'memda-coding' AND memory_type = 'coding_journal');
    CREATE INDEX IF NOT EXISTS idx_memories_daily_journal ON memories(timestamp ASC, id ASC)
      WHERE archived_at IS NULL AND source = 'memda-coding' AND memory_type = 'coding_journal';
    -- Migrations 47/48 own idx_memories_consolidation_pending because legacy
    -- memories tables do not have consolidated_at during bootstrap.
    CREATE INDEX IF NOT EXISTS idx_memories_project_summary ON memories(source_channel)
      WHERE archived_at IS NULL AND source = 'memda-consolidation' AND memory_type = 'project_memory_summary';
    CREATE INDEX IF NOT EXISTS idx_memories_stale_unrecalled ON memories(COALESCE(last_accessed, timestamp) ASC, id ASC)
      WHERE archived_at IS NULL
        AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
          OR (source = 'memda-diary' AND memory_type = 'agent_diary'));
    CREATE INDEX IF NOT EXISTS idx_memories_time ON memories(timestamp);
    CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance);
    CREATE INDEX IF NOT EXISTS idx_memories_extraction ON memories(extraction_status);

    CREATE INDEX IF NOT EXISTS idx_knowledge_subject ON knowledge(subject, predicate);
    CREATE INDEX IF NOT EXISTS idx_knowledge_category ON knowledge(category);
    CREATE INDEX IF NOT EXISTS idx_knowledge_status ON knowledge(status);
    CREATE INDEX IF NOT EXISTS idx_knowledge_active_subject ON knowledge(status, subject, predicate);
    CREATE INDEX IF NOT EXISTS idx_knowledge_first_seen ON knowledge(first_seen);
    CREATE INDEX IF NOT EXISTS idx_knowledge_last_confirmed ON knowledge(last_confirmed);
    CREATE INDEX IF NOT EXISTS idx_knowledge_superseded_by ON knowledge(superseded_by) WHERE superseded_by IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_patterns_type_domain ON patterns(pattern_type, domain);
    CREATE INDEX IF NOT EXISTS idx_patterns_status ON patterns(status);

    CREATE INDEX IF NOT EXISTS idx_code_identity_aspect ON code_identity(aspect);

    CREATE INDEX IF NOT EXISTS idx_people_name ON people(name);
    CREATE INDEX IF NOT EXISTS idx_people_relationship ON people(relationship);

    CREATE INDEX IF NOT EXISTS idx_personas_person ON personas(person_id);

    CREATE INDEX IF NOT EXISTS idx_state_type ON current_state(state_type);

    CREATE INDEX IF NOT EXISTS idx_questions_status ON pending_questions(status);

    CREATE INDEX IF NOT EXISTS idx_exchanges_person ON agent_exchanges(person_id);
    CREATE INDEX IF NOT EXISTS idx_exchanges_remote ON agent_exchanges(remote_agent_id);
    CREATE INDEX IF NOT EXISTS idx_runtime_events_session ON runtime_events(session_id, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_runtime_events_type ON runtime_events(event_type, occurred_at);

    CREATE TABLE IF NOT EXISTS daily_summaries (
      id TEXT PRIMARY KEY,
      date TEXT NOT NULL UNIQUE,
      summary TEXT NOT NULL,
      stats TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_daily_summaries_date ON daily_summaries(date);

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      channel TEXT DEFAULT 'ctm',
      session_id TEXT,
      model_provider TEXT,
      model_id TEXT,
      latency_ms INTEGER,
      tokens_used INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      attachments TEXT,
      parent_uuid TEXT,
      session_seq INTEGER,
      -- The de-duplicated injected-source list for
      -- an assistant turn (JSON), NULL when the turn injected nothing; and why the
      -- turn stopped: 'tool_budget' | 'turn_budget' | 'timeout' | NULL.
      context_sources_json TEXT,
      stop_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_time ON chat_messages(created_at);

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
    CREATE INDEX IF NOT EXISTS idx_chat_message_parts_session ON chat_message_parts(session_id, created_at, ordinal);
    CREATE INDEX IF NOT EXISTS idx_chat_message_parts_message ON chat_message_parts(message_id, ordinal, created_at);

    -- Legacy index-blob branch snapshot (pre-tree). Retained for old DBs; no longer
    -- written. The chat_branch_state/chat_branch_events blob+event tables are retired
    -- (tree-only branching via chat_messages.parent_uuid; head in KV) — migration 21.
    CREATE TABLE IF NOT EXISTS chat_branches (
      session_id TEXT PRIMARY KEY,
      branches TEXT NOT NULL DEFAULT '{}',
      active TEXT NOT NULL DEFAULT '{}',
      history TEXT NOT NULL DEFAULT '[]',
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      description TEXT,
      tool_definitions TEXT,
      trigger_type TEXT DEFAULT 'interval',
      trigger_config TEXT,
      prompt_template TEXT,
      execution TEXT DEFAULT 'agent',
      enabled INTEGER DEFAULT 1,
      success_count INTEGER DEFAULT 0,
      failure_count INTEGER DEFAULT 0,
      last_run TEXT,
      last_result TEXT,
      config_values TEXT,
      import_source_tool TEXT,
      import_source_path TEXT,
      import_content_hash TEXT,
      import_customized INTEGER DEFAULT 0,
      import_update_available INTEGER DEFAULT 0,
      import_updated_at TEXT,
      auto_disabled_at TEXT,
      auto_disabled_reason TEXT,
      auto_disabled_attempts INTEGER DEFAULT 0,
      last_probe_at TEXT,
      auth_profile_id TEXT,
      archived_at TEXT,
      archive_reason TEXT,
      restore_enabled INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_skills_enabled ON skills(enabled);

    CREATE TABLE IF NOT EXISTS auth_profiles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      credentials_kv_key TEXT NOT NULL,
      metadata TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_auth_profiles_type ON auth_profiles(type);

    CREATE TABLE IF NOT EXISTS skill_executions (
      id TEXT PRIMARY KEY,
      skill_id TEXT REFERENCES skills(id),
      status TEXT NOT NULL,
      memories_created INTEGER DEFAULT 0,
      duration_ms INTEGER,
      model TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      decision_reason TEXT,
      error_class TEXT,
      artifact_path TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_skill_exec_skill ON skill_executions(skill_id, created_at);

    CREATE TABLE IF NOT EXISTS mcp_tool_usage (
      day TEXT NOT NULL, tool TEXT NOT NULL, client TEXT NOT NULL DEFAULT '',
      calls INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, tool, client));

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
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_state ON inbox_items(state, created_at_ms DESC, id DESC);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      summary TEXT,
      turn_count INTEGER DEFAULT 0,
      token_estimate INTEGER DEFAULT 0,
      default_model_id TEXT,
      model_switches INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_channel ON sessions(channel, updated_at);

    CREATE TABLE IF NOT EXISTS brain_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS slack_threads (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      thread_ts TEXT NOT NULL,
      task_id TEXT,
      session_id TEXT,
      last_activity TEXT NOT NULL,
      last_seen_ts TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_slack_threads_active ON slack_threads(last_activity);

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
      updated_at TEXT DEFAULT (datetime('now')),
      attempts INTEGER DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_message_events_lookup
      ON channel_message_events(channel, account_id, conversation_id, message_id);
    CREATE INDEX IF NOT EXISTS idx_channel_message_events_thread
      ON channel_message_events(channel, account_id, conversation_id, thread_id);
    CREATE INDEX IF NOT EXISTS idx_channel_message_events_updated
      ON channel_message_events(updated_at);
    CREATE INDEX IF NOT EXISTS idx_channel_message_events_delivery
      ON channel_message_events(delivery_id);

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

    -- Model management tables
    CREATE TABLE IF NOT EXISTS model_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      base_url TEXT,
      api_key_encrypted TEXT,
      custom_headers TEXT,
      auth_method TEXT DEFAULT 'api_key',
      enabled INTEGER DEFAULT 1,
      ca_cert_pem TEXT,
      max_output_tokens INTEGER,
      reasoning_field TEXT,
      reasoning_effort_default TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS model_registry (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL REFERENCES model_providers(id) ON DELETE CASCADE,
      model_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      capabilities TEXT DEFAULT '[]',
      cost_per_1m_input REAL,
      cost_per_1m_output REAL,
      cost_per_1m_cache_read REAL,
      cost_per_1m_cache_write REAL,
      max_context_tokens INTEGER,
      max_output_tokens INTEGER,
      speed_tier INTEGER DEFAULT 3,
      enabled INTEGER DEFAULT 1,
      is_fine_tuned INTEGER DEFAULT 0,
      source TEXT DEFAULT 'catalog',
      verification_status TEXT DEFAULT 'verified',
      last_seen_at TEXT,
      gateway_type TEXT,
      UNIQUE(provider_id, model_id)
    );

    -- The one
    -- home for model FACTS (context window, cost) — separate from
    -- model_registry's ROUTE rows, which get wiped by partial writers. See
    -- packages/agent/lib/model-facts.js and migration 64 (brain/migrations.js).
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

    CREATE TABLE IF NOT EXISTS model_evaluations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model_registry_id TEXT REFERENCES model_registry(id) ON DELETE CASCADE,
      task_type TEXT NOT NULL,
      quality_score REAL,
      latency_ms INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cost_estimate REAL,
      was_selected INTEGER DEFAULT 0,
      quorum_id TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

  `);
  ensureModelUsageLedgerSchema(db);
  ensureWorkerRouteCapabilitySchema(db);
  db.exec(`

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
    );

    CREATE TABLE IF NOT EXISTS model_defaults (
      task_type TEXT PRIMARY KEY,
      model_registry_id TEXT REFERENCES model_registry(id),
      strategy TEXT DEFAULT 'single',
      quorum_size INTEGER DEFAULT 1,
      updated_at TEXT DEFAULT (datetime('now'))
    );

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
      inputs_generation INTEGER, seeded_at TEXT,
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

    CREATE INDEX IF NOT EXISTS idx_model_registry_provider ON model_registry(provider_id);
    CREATE INDEX IF NOT EXISTS idx_model_evaluations_model ON model_evaluations(model_registry_id);
    CREATE INDEX IF NOT EXISTS idx_model_evaluations_created ON model_evaluations(created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_model_usage_ledger_request
      ON model_usage_ledger(source, request_id)
      WHERE request_id IS NOT NULL AND request_id != '';
    CREATE INDEX IF NOT EXISTS idx_model_usage_ledger_occurred ON model_usage_ledger(occurred_at);
    CREATE INDEX IF NOT EXISTS idx_model_usage_ledger_session ON model_usage_ledger(session_id, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_model_usage_ledger_provider_model ON model_usage_ledger(provider_type, model_id, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_model_usage_ledger_registry ON model_usage_ledger(model_registry_id, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_agent_runner_eval_runner ON agent_runner_evaluations(runner_id, task_type);
    CREATE INDEX IF NOT EXISTS idx_agent_runner_eval_created ON agent_runner_evaluations(created_at);
    CREATE INDEX IF NOT EXISTS idx_model_routing_policy_routes_lookup
      ON model_routing_policy_routes(policy_id, source, enabled, route_order);
    CREATE INDEX IF NOT EXISTS idx_model_routing_policy_routes_provider
      ON model_routing_policy_routes(provider_type, model_id);

    -- Benchmark evaluation runs
    CREATE TABLE IF NOT EXISTS eval_benchmark_runs (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL,
      suite TEXT NOT NULL,
      benchmark_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      prompt TEXT NOT NULL,
      response TEXT,
      trait_score REAL,
      judge_score REAL,
      composite_score REAL,
      latency_ms INTEGER,
      cost_estimate REAL,
      error TEXT,
      cost_dollars REAL,
      tests_before INTEGER,
      tests_after INTEGER,
      total_tests INTEGER,
      dimensions_json TEXT,
      model_metadata_json TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      gen_tok_per_sec REAL,
      sample_id TEXT,
      dataset_version TEXT,
      dataset_hash TEXT,
      prompt_hash TEXT,
      system_prompt_hash TEXT,
      repo_sha TEXT,
      scorer_version TEXT,
      evaluator_version TEXT,
      scoring_method TEXT,
      run_config_json TEXT,
      eval_manifest_json TEXT,
      artifact_path TEXT,
      model_snapshot TEXT,
      temperature REAL,
      seed TEXT,
      trusted INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      harness_id TEXT,
      harness_config_hash TEXT,
      harness_config_json TEXT,
      trial_index INTEGER DEFAULT 0,
      provider_calls INTEGER,
      verdict_diff_agreement TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_eval_bench_run ON eval_benchmark_runs(run_id);
    CREATE INDEX IF NOT EXISTS idx_eval_bench_provider ON eval_benchmark_runs(provider, model);
    CREATE INDEX IF NOT EXISTS idx_eval_bench_suite ON eval_benchmark_runs(suite);
    CREATE INDEX IF NOT EXISTS idx_eval_bench_created ON eval_benchmark_runs(created_at);

    -- Shadow Training Pipeline tables
    CREATE TABLE IF NOT EXISTS harvest_state (
      source TEXT PRIMARY KEY,
      last_processed_at TEXT,
      last_session_id TEXT,
      total_harvested INTEGER DEFAULT 0,
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS shadow_results (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      task_type TEXT NOT NULL,
      prompt TEXT NOT NULL,
      primary_response TEXT,
      primary_model TEXT,
      primary_latency_ms INTEGER,
      shadow_response TEXT,
      shadow_model TEXT,
      shadow_latency_ms INTEGER,
      primary_score REAL,
      shadow_score REAL,
      eval_method TEXT,
      judge_model TEXT,
      evaluated_at TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      gen_tok_per_sec REAL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_shadow_task_type ON shadow_results(task_type);
    CREATE INDEX IF NOT EXISTS idx_shadow_model ON shadow_results(shadow_model);
    CREATE INDEX IF NOT EXISTS idx_shadow_evaluated ON shadow_results(evaluated_at);

    CREATE TABLE IF NOT EXISTS model_task_scores (
      id TEXT PRIMARY KEY,
      model TEXT NOT NULL,
      provider TEXT NOT NULL,
      task_type TEXT NOT NULL,
      total_evals INTEGER DEFAULT 0,
      avg_score REAL DEFAULT 0,
      win_count INTEGER DEFAULT 0,
      strong_win_count INTEGER DEFAULT 0,
      avg_latency_ms REAL DEFAULT 0,
      score_7d REAL,
      score_30d REAL,
      trend TEXT,
      rollout_pct REAL DEFAULT 0,
      last_eval_at TEXT,
      last_promotion_alert TEXT,
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(model, task_type)
    );

    CREATE TABLE IF NOT EXISTS training_runs (
      id TEXT PRIMARY KEY,
      model_name TEXT NOT NULL,
      base_model TEXT NOT NULL,
      data_path TEXT,
      sample_count INTEGER,
      hyperparams TEXT,
      status TEXT DEFAULT 'pending',
      final_loss REAL,
      duration_ms INTEGER,
      deployed_to_ollama INTEGER DEFAULT 0,
      deployed_model_name TEXT,
      samples_by_source TEXT,
      samples_by_task TEXT,
      quality_distribution TEXT,
      started_at TEXT,
      completed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS coding_agent_sessions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      turns INTEGER DEFAULT 0,
      git_committed INTEGER DEFAULT 0,
      significance_score REAL DEFAULT 0,
      benchmark_generated INTEGER DEFAULT 0,
      classified_type TEXT DEFAULT 'unknown',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_coding_sessions_sig ON coding_agent_sessions(significance_score);
    CREATE INDEX IF NOT EXISTS idx_coding_sessions_type ON coding_agent_sessions(classified_type);

    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      canonical_name TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      aliases TEXT,
      properties TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(canonical_name);
    CREATE INDEX IF NOT EXISTS idx_entities_name_nocase ON entities(canonical_name COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(entity_type);

    CREATE TABLE IF NOT EXISTS memory_index (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      key_entities TEXT,
      key_topics TEXT,
      domain TEXT,
      topic TEXT,
      timestamp TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_memory_index_domain ON memory_index(domain, topic);
    CREATE INDEX IF NOT EXISTS idx_memory_index_time ON memory_index(timestamp);
    CREATE INDEX IF NOT EXISTS idx_memory_index_memory ON memory_index(memory_id);

    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT,
      detail TEXT,
      read INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_activity_type ON activity_log(type);
    CREATE INDEX IF NOT EXISTS idx_activity_read ON activity_log(read);
    CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_log(created_at);

  `);
  // Tables/indexes/triggers that used to
  // exist only in migrations 34-51 (never retrofitted into createTables()).
  // Folded in here — with the shape those migrations leave a database in
  // today — so baseline()+stamp (the new fresh-install path) produces the
  // same schema the old fresh-install path (createTables()+56-migration
  // replay) used to. Driven mechanically from the baseline-parity test's
  // diff output (tests/migration-baseline-parity.test.js); do not hand-edit
  // without re-running that test.
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', parent_session_id TEXT,
      forked_from_turn_id TEXT, fork_mode TEXT NOT NULL DEFAULT 'conversation_only',
      worktree_path TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      context_generation INTEGER NOT NULL DEFAULT 1, content_generation INTEGER NOT NULL DEFAULT 1,
      purge_fenced INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS conversation_turns (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
      turn_seq INTEGER NOT NULL, prompt TEXT NOT NULL, attachments_json TEXT NOT NULL DEFAULT '[]',
      deleted_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      parent_turn_id TEXT, edit_of_turn_id TEXT, retry_of_turn_id TEXT, source_message_id TEXT,
      erased_at TEXT, origin_turn_id TEXT, UNIQUE(session_id, turn_seq)
    );
    CREATE TABLE IF NOT EXISTS conversation_context_snapshots (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE, attempt_id TEXT NOT NULL,
      messages_json TEXT NOT NULL, token_count INTEGER, context_window INTEGER,
      context_generation INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      head_uuid TEXT, active_path_leaf_count INTEGER, token_source TEXT, model_registry_id TEXT,
      provider_request_ref TEXT, context_window_source TEXT
    );
    CREATE TABLE IF NOT EXISTS conversation_attempts (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL REFERENCES conversation_turns(id) ON DELETE CASCADE, attempt_no INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'running', provider TEXT, model_id TEXT, response TEXT, error TEXT,
      context_snapshot_id TEXT, deleted_at TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT, source_message_id TEXT, erased_at TEXT, origin_attempt_id TEXT,
      UNIQUE(turn_id, attempt_no)
    );
    CREATE TABLE IF NOT EXISTS conversation_events (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES conversation_sessions(id) ON DELETE CASCADE,
      session_seq INTEGER NOT NULL, event_type TEXT NOT NULL, entity_type TEXT, entity_id TEXT,
      source_key TEXT, payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      generation INTEGER, reason TEXT, token_count INTEGER, through_turn_seq INTEGER,
      materialized_turn_count INTEGER, materialized_attempt_count INTEGER, materialized_event_count INTEGER,
      event_status TEXT, turn_seq_ref INTEGER, parent_turn_id TEXT, edit_of_turn_id TEXT,
      retry_of_turn_id TEXT, source_message_id TEXT, origin_turn_id TEXT, turn_id_ref TEXT,
      attempt_no INTEGER, revert_event_id TEXT,
      affected_turn_ids_json TEXT NOT NULL DEFAULT '[]', source_message_ids_json TEXT NOT NULL DEFAULT '[]',
      replicas_json TEXT NOT NULL DEFAULT '[]', parent_session_id TEXT, forked_from_turn_id TEXT,
      permanent INTEGER,
      UNIQUE(session_id, session_seq), UNIQUE(session_id, source_key)
    );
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
    CREATE TABLE IF NOT EXISTS conversation_artifact_provenance (
      artifact_store TEXT NOT NULL,
      artifact_type TEXT NOT NULL,
      artifact_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      origin_turn_id TEXT NOT NULL DEFAULT '',
      origin_attempt_id TEXT NOT NULL DEFAULT '',
      source_message_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (
        artifact_store, artifact_type, artifact_id, session_id,
        origin_turn_id, origin_attempt_id, source_message_id
      )
    );
    CREATE TABLE IF NOT EXISTS conversation_attachment_refs (
      session_id TEXT NOT NULL,
      owner_turn_id TEXT NOT NULL DEFAULT '',
      owner_attempt_id TEXT NOT NULL DEFAULT '',
      source_message_id TEXT NOT NULL DEFAULT '',
      attachment_id TEXT NOT NULL,
      revision_id TEXT NOT NULL DEFAULT '',
      content_hash TEXT NOT NULL DEFAULT '',
      storage_object_id TEXT NOT NULL DEFAULT '',
      content_generation INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (session_id, attachment_id, revision_id, owner_turn_id, owner_attempt_id)
    );
    CREATE TABLE IF NOT EXISTS eval_diagnostics (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      benchmark_id TEXT,
      failing_dimension TEXT,
      score REAL,
      root_cause TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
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
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_recall_hints_fts USING fts5(
      trigger_hint, content='memories', content_rowid='rowid', tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS memories_recall_hints_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_recall_hints_fts(rowid, trigger_hint) VALUES (new.rowid, new.trigger_hint);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_recall_hints_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_recall_hints_fts(memories_recall_hints_fts, rowid, trigger_hint)
      VALUES ('delete', old.rowid, old.trigger_hint);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_recall_hints_au AFTER UPDATE OF trigger_hint ON memories BEGIN
      INSERT INTO memories_recall_hints_fts(memories_recall_hints_fts, rowid, trigger_hint)
      VALUES ('delete', old.rowid, old.trigger_hint);
      INSERT INTO memories_recall_hints_fts(rowid, trigger_hint) VALUES (new.rowid, new.trigger_hint);
    END;
    CREATE TABLE IF NOT EXISTS routing_workflows (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT DEFAULT '', summary TEXT NOT NULL,
      example_prompts_json TEXT DEFAULT '[]', negative_hints_json TEXT DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1,
      auto_match INTEGER NOT NULL DEFAULT 1, match_threshold REAL DEFAULT 0.62,
      default_policy_json TEXT DEFAULT '{}', default_effort TEXT DEFAULT NULL,
      source TEXT DEFAULT 'user', created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      shadow_budget_usd REAL DEFAULT 0, bandit_cost_lambda REAL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS routing_workflow_nodes (
      workflow_id TEXT NOT NULL REFERENCES routing_workflows(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL, node_order INTEGER NOT NULL, name TEXT NOT NULL, phase TEXT DEFAULT '',
      instruction TEXT DEFAULT '', runner TEXT DEFAULT 'memda', tool_mode TEXT DEFAULT 'build',
      model_policy_json TEXT DEFAULT '{"type":"inherit"}', effort TEXT DEFAULT NULL,
      gate TEXT DEFAULT 'auto', max_attempts INTEGER DEFAULT 2, enabled INTEGER NOT NULL DEFAULT 1,
      delivery TEXT DEFAULT '',
      PRIMARY KEY (workflow_id, node_id)
    );
    CREATE TABLE IF NOT EXISTS routing_workflow_runs (
      run_id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, workflow_version INTEGER NOT NULL,
      session_id TEXT DEFAULT '', trigger TEXT DEFAULT 'auto', match_source TEXT DEFAULT '',
      match_confidence REAL DEFAULT 0, prompt_excerpt TEXT DEFAULT '',
      status TEXT DEFAULT 'running', current_node TEXT DEFAULT '', started_at TEXT, finished_at TEXT,
      total_cost_usd REAL DEFAULT 0, total_tokens INTEGER DEFAULT 0, metadata_json TEXT DEFAULT '{}',
      waiting_for TEXT DEFAULT '', delivery_status TEXT DEFAULT '', commit_hash TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS routing_workflow_node_runs (
      run_id TEXT NOT NULL REFERENCES routing_workflow_runs(run_id) ON DELETE CASCADE,
      node_id TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, policy_type TEXT DEFAULT '',
      provider_id TEXT DEFAULT '', model_id TEXT DEFAULT '', reasoning_effort TEXT DEFAULT '',
      runner TEXT DEFAULT '', propensity REAL DEFAULT 1, arm_role TEXT DEFAULT 'champion',
      status TEXT DEFAULT 'running', verdict TEXT DEFAULT '', quality_score REAL, human_rating INTEGER,
      latency_ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL,
      retries INTEGER DEFAULT 0, error_type TEXT DEFAULT '', started_at TEXT, finished_at TEXT,
      output_digest TEXT DEFAULT '', scoring_method TEXT DEFAULT '', generation_ms INTEGER,
      cost_source TEXT DEFAULT '',
      PRIMARY KEY (run_id, node_id, attempt, arm_role)
    );
    CREATE TABLE IF NOT EXISTS routing_workflow_decisions (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, node_id TEXT DEFAULT '',
      decision_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      prompt TEXT DEFAULT '', choice TEXT DEFAULT '', metadata_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now')), decided_at TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS routing_workflow_bandit_events (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, node_id TEXT NOT NULL,
      action TEXT NOT NULL, reason TEXT DEFAULT '', before_json TEXT DEFAULT '{}',
      after_json TEXT DEFAULT '{}', metrics_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now'))
    );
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
    CREATE TABLE IF NOT EXISTS routing_workflow_matches (
      id TEXT PRIMARY KEY, prompt_hash TEXT NOT NULL, workflow_id TEXT DEFAULT '', source TEXT DEFAULT '',
      confidence REAL DEFAULT 0, decision TEXT DEFAULT 'none', metadata_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS routing_workflow_session_consent (
      session_id TEXT NOT NULL, workflow_id TEXT NOT NULL,
      choice TEXT NOT NULL, updated_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (session_id, workflow_id)
    );
    CREATE TABLE IF NOT EXISTS routing_workflow_suggestions (
      id TEXT PRIMARY KEY, workflow_id TEXT NOT NULL, node_id TEXT DEFAULT '', kind TEXT NOT NULL,
      status TEXT DEFAULT 'pending', title TEXT NOT NULL, rationale TEXT DEFAULT '',
      patch_json TEXT NOT NULL DEFAULT '{}', prior_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS routing_workflow_suggestion_events (
      id TEXT PRIMARY KEY, suggestion_id TEXT NOT NULL, workflow_id TEXT NOT NULL,
      node_id TEXT DEFAULT '', action TEXT NOT NULL, actor TEXT DEFAULT 'user',
      before_json TEXT DEFAULT '{}', after_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS routing_signal_events (
      id TEXT PRIMARY KEY, session_id TEXT DEFAULT '', workflow_id TEXT DEFAULT '',
      workflow_run_id TEXT DEFAULT '', node_id TEXT DEFAULT '', provider_id TEXT DEFAULT '',
      model_id TEXT DEFAULT '', reasoning_effort TEXT DEFAULT '', signal_type TEXT NOT NULL,
      value REAL NOT NULL DEFAULT 0, source TEXT DEFAULT '', metadata_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(source, workflow_run_id, node_id, signal_type)
    );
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
    );

    CREATE INDEX IF NOT EXISTS idx_chat_message_parts_type ON chat_message_parts(part_type, created_at);
    CREATE INDEX IF NOT EXISTS idx_conversation_artifact_origin_attempt
      ON conversation_artifact_provenance(origin_attempt_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_artifact_origin_turn
      ON conversation_artifact_provenance(origin_turn_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_artifact_source
      ON conversation_artifact_provenance(source_message_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_attachment_owner_attempt
      ON conversation_attachment_refs(owner_attempt_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_attachment_owner_turn
      ON conversation_attachment_refs(owner_turn_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_conversation_events_entity
      ON conversation_events(session_id, entity_type, entity_id, session_seq);
    CREATE INDEX IF NOT EXISTS idx_conversation_item_sources_item
      ON conversation_item_sources(session_id, item_type, item_id, source_ordinal);
    CREATE INDEX IF NOT EXISTS idx_conversation_sessions_parent
      ON conversation_sessions(parent_session_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_turns_session_seq
      ON conversation_turns(session_id, turn_seq);
    CREATE INDEX IF NOT EXISTS idx_runtime_work_items_kind ON runtime_work_items(kind, state, updated_at);
    CREATE INDEX IF NOT EXISTS idx_runtime_work_items_lease ON runtime_work_items(lease_expires_at);
    CREATE INDEX IF NOT EXISTS idx_runtime_work_items_ready
      ON runtime_work_items(state, lane, priority, not_before, created_at);
    CREATE INDEX IF NOT EXISTS idx_scheduler_job_state_next_eligible ON scheduler_job_state(next_eligible_at);
    CREATE INDEX IF NOT EXISTS idx_wf_bandit_events
      ON routing_workflow_bandit_events(workflow_id, node_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_wf_decisions_run
      ON routing_workflow_decisions(run_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_wf_launch_events ON routing_workflow_launch_events(workflow_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_wf_node_runs_key
      ON routing_workflow_node_runs(node_id, model_id, reasoning_effort, finished_at);
    CREATE INDEX IF NOT EXISTS idx_wf_runs_wf ON routing_workflow_runs(workflow_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_wf_suggestion_events
      ON routing_workflow_suggestion_events(suggestion_id, created_at);
  `);
  // The indexes above landed inside migrations 34/43/47/48/51 alongside the
  // ALTER that adds the column(s) they index, on PRE-EXISTING tables
  // (chat_messages/knowledge/memories, all created — without these columns —
  // long before this baseline unification). createTables runs
  // unconditionally on every boot (fresh AND non-fresh, see initDb()); on a
  // legacy DB whose migration hasn't run yet (or one mid-recovery, per
  // ensureSchema's forced-rerun path), the column genuinely doesn't exist
  // yet, so — unlike the tables/indexes above, which are either new tables
  // (always fully-shaped) or reference columns that have been in
  // createTables()'s base definitions since migration 1 — creating these
  // unconditionally would crash createTables() itself (see the pre-existing
  // note at "Migrations 47/48 own idx_memories_consolidation_pending" a few
  // hundred lines up, which flagged exactly this hazard for that one index).
  // Guard each on the indexed column already existing; the owning migration
  // creates the index itself once it adds the column. A later
  // boot-crash audit found eight more pre-existing indexes of the same class
  // (migrations 10/16/36/40) and moved them here too.
  for (const [table, column, sql] of [
    ['chat_messages', 'session_seq', `CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_messages_session_seq
      ON chat_messages(session_id, session_seq) WHERE session_id IS NOT NULL`],
    ['knowledge', 'object_entity_id', 'CREATE INDEX IF NOT EXISTS idx_knowledge_object_entity ON knowledge(object_entity_id)'],
    ['knowledge', 'subject_entity_id', 'CREATE INDEX IF NOT EXISTS idx_knowledge_subject_entity ON knowledge(subject_entity_id)'],
    ['memories', 'consolidated_at', `CREATE INDEX IF NOT EXISTS idx_memories_consolidation_pending
      ON memories(ingested_at ASC, id ASC)
      WHERE archived_at IS NULL AND consolidated_at IS NULL
        AND ((source = 'memda-coding' AND memory_type = 'coding_journal')
          OR (source = 'memda-diary' AND memory_type = 'agent_diary'))`],
    ['memories', 'dedup_group', 'CREATE INDEX IF NOT EXISTS idx_memories_dedup ON memories(dedup_group)'],
    ['memories', 'domain', 'CREATE INDEX IF NOT EXISTS idx_memories_domain ON memories(domain)'],
    ['memories', 'topic', 'CREATE INDEX IF NOT EXISTS idx_memories_topic ON memories(topic)'],
    ['memories', 'occurred_at_ms', 'CREATE INDEX IF NOT EXISTS idx_memories_occurred ON memories(occurred_at_ms DESC)'],
    ['memories', 'archived_at', `CREATE INDEX IF NOT EXISTS idx_memories_session_summary
      ON memories(subject, timestamp DESC)
      WHERE archived_at IS NULL
        AND memory_type IN ('coding_journal', 'coding_journal_segment', 'agent_diary')`],
    ['eval_benchmark_runs', 'dataset_version', 'CREATE INDEX IF NOT EXISTS idx_eval_bench_dataset ON eval_benchmark_runs(suite, dataset_version)'],
    ['eval_benchmark_runs', 'trusted', 'CREATE INDEX IF NOT EXISTS idx_eval_bench_trusted ON eval_benchmark_runs(trusted, provider, model)'],
    ['pending_questions', 'digest_delivered_at', 'CREATE INDEX IF NOT EXISTS idx_questions_digest ON pending_questions(status, digest_delivered_at)'],
    ['conversation_turns', 'parent_turn_id', 'CREATE INDEX IF NOT EXISTS idx_conversation_turns_parent ON conversation_turns(session_id, parent_turn_id)'],
    ['conversation_turns', 'source_message_id', 'CREATE INDEX IF NOT EXISTS idx_conversation_turns_source ON conversation_turns(session_id, source_message_id)'],
    ['conversation_attempts', 'source_message_id', 'CREATE INDEX IF NOT EXISTS idx_conversation_attempts_source ON conversation_attempts(session_id, source_message_id)'],
    ['conversation_turns', 'origin_turn_id', 'CREATE INDEX IF NOT EXISTS idx_conversation_turns_origin ON conversation_turns(origin_turn_id)'],
    ['conversation_attempts', 'origin_attempt_id', 'CREATE INDEX IF NOT EXISTS idx_conversation_attempts_origin ON conversation_attempts(origin_attempt_id)'],
  ]) {
    if (_columnExists(db, table, column)) db.prepare(sql).run();
  }
  ensureJobTables(db); // FIRST — see the ordering note above ensureJobTables()
  ensureActionTables(db); // Same constraint — every exec must precede ensureMemorySourceUniqueIndexOnly()
  ensureConnectionTables(db); // Same constraint — every exec must precede ensureMemorySourceUniqueIndexOnly()
  ensureSlackCursorTables(db); // Same constraint — every exec must precede ensureMemorySourceUniqueIndexOnly()
  ensureChatThreadTables(db); // Same constraint — every exec must precede ensureMemorySourceUniqueIndexOnly()
  // brain_row_clock + the 12 capture triggers, now at v2
  // (origin_seq/deleted, the four AFTER DELETE triggers) and with the v1 outbox
  // transport retired (migration 105). Migration 98 owns the clock DDL, 104 the v2
  // upgrade and 105 the v1 teardown for existing databases, but the ladder never runs on a
  // fresh install (baseline()+stamp) — and createTables() also runs unconditionally on every
  // non-fresh boot — so the baseline has to carry all three too. It is
  // part of this function's OWN DDL, so it runs before the delegated helpers.
  ensureBrainSyncSchemaV2(db);
  ensureBrainSyncSchemaV3(db);
  ensureMemorySourceUniqueIndexOnly(db);
  createTaskLedgerTables(db);
}

  return { createTables };
}

createSchemaModule.ensureTurnLedgerSchema = ensureTurnLedgerSchema;
module.exports = createSchemaModule;

createSchemaModule.BRAIN_SYNC_DDL = BRAIN_SYNC_DDL;
createSchemaModule.ensureBrainSyncSchema = ensureBrainSyncSchema;
createSchemaModule.ensureBrainSyncSchemaV2 = ensureBrainSyncSchemaV2;
createSchemaModule.ensureBrainSyncSchemaV3 = ensureBrainSyncSchemaV3;
createSchemaModule.createBrainSyncSentinel = createBrainSyncSentinel;
createSchemaModule.dropBrainSyncSentinel = dropBrainSyncSentinel;
