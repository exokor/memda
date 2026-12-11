const S = require('../state');
const setupTest = require('../parts/01-setup-test');
const assert = require('node:assert/strict');
const fs = require('fs');

{ const __split_t = require('node:test'); S.describe = __split_t.describe; S.it = __split_t.it; S.before = __split_t.before; S.after = __split_t.after; }






S.brain = require('../../../brain.js');

S.testDir = undefined;
S.testDbPath = undefined;

// ── Schema and Init ────────────────────────────────────────────

S.describe('Brain DB Schema and Init', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('creates database with WAL journal mode', () => {
    const db = S.brain.getDb();
    const row = db.pragma('journal_mode', { simple: true });
    assert.equal(row, 'wal');
  });

  S.it('closeDb uses PASSIVE checkpoint instead of TRUNCATE', () => {
    const db = S.brain.getDb();
    const originalPragma = db.pragma.bind(db);
    const calls = [];
    db.pragma = (sql, ...args) => {
      calls.push(String(sql));
      return originalPragma(sql, ...args);
    };

    S.brain.closeDb(true);

    assert.ok(calls.includes('wal_checkpoint(PASSIVE)'));
    assert.equal(calls.some((sql) => sql.includes('wal_checkpoint(TRUNCATE)')), false);
    S.brain.initDb(S.testDbPath);
  });

  S.it('has foreign keys enabled', () => {
    const db = S.brain.getDb();
    const row = db.pragma('foreign_keys', { simple: true });
    assert.equal(row, 1);
  });

  S.it('has all expected tables', () => {
    const db = S.brain.getDb();
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT GLOB 'memories_recall_hints_fts_*' AND name NOT GLOB 'knowledge_fts_*' ORDER BY name"
    ).all().map(r => r.name);

    // Migration 97 removed the retired tables,
    // so they are no longer in the fresh-install baseline: agent_actions,
    // briefing_items, calendar_meetings, domain_confidence, initiative_log,
    // recordings, slack_inbound_events, speaker_profiles, task_notifications,
    // task_runs, tasks, transcript_segments, transcripts.
    // Migration 104 removed the three v1 brain-sync tables
    // (brain_outbox / brain_sync_hwm / brain_sync_applied).
    const expected = [
      'action_policies', 'activity_log', 'agent_exchanges', 'agent_run_shadow_observations', 'agent_runner_evaluations', 'approvals', 'auth_profiles', 'brain_local_identity', 'brain_local_seq', 'brain_member_vv', 'brain_metadata', 'brain_row_clock', 'brain_sync_conflicts', 'brain_vv',
      'channel_message_events', 'channel_outbound_locks', 'chat_branches', 'chat_message_parts', 'chat_messages', 'chat_threads', 'code_identity', 'coding_agent_sessions', 'connections',
      'conversation_artifact_provenance', 'conversation_attachment_refs', 'conversation_attempts',
      'conversation_context_generations', 'conversation_context_snapshots', 'conversation_events',
      'conversation_embedding_cache_v2', 'conversation_projection_fts_v2', 'conversation_projection_fts_v2_config',
      'conversation_projection_fts_v2_data', 'conversation_projection_fts_v2_docsize', 'conversation_projection_fts_v2_idx',
      'conversation_projection_extraction_v2', 'conversation_projection_metrics_v2', 'conversation_projection_origins_v2', 'conversation_projection_v2', 'conversation_subscriber_desired_v2',
      'conversation_item_sources', 'conversation_materializations', 'conversation_sessions', 'conversation_turns', 'current_state',
      'daily_summaries', 'delegate_model_prefs', 'delegate_route_decisions', 'embedding_keys', 'embedding_refs', 'embedding_waits', 'entities', 'eval_benchmark_runs', 'eval_diagnostics', 'eval_regression_alerts', 'harvest_state',
      // lead-cost routing (migration 100): the helper-rules cells, outcomes and events.
      'helper_outcomes', 'helper_rule_cells', 'helper_rule_events',
      // migration 108: semantic tool-call outcome counts beside the legacy mcp_tool_usage aggregate.
      'inbox_items', 'job_runs', 'jobs', 'knowledge', 'knowledge_fts', 'knowledge_recall', 'kv_store', 'loop_checkpoints', 'mcp_tool_outcomes', 'mcp_tool_usage', 'memories', 'memories_recall_hints_fts', 'memory_index',
      // migration 115 (brain/mcp-usage-schema.js): the sampled offline judge's
      // per-note relevance/usage verdicts.
      'memory_judgments',
      // migration 116 (brain/schema-ensures.js): per-note exposure
      // ledger, counting which memory notes each recall surface returned.
      'memory_note_exposure',
      // migration 111 (mcp-usage-schema.js): the durable day-bucketed
      // per-member memory-read ledger beside mcp_tool_outcomes' call counts.
      'memory_read_member_outcomes',
      'model_defaults', 'model_evaluations', 'model_facts', 'model_identity', 'model_identity_corrections', 'model_identity_exec_profile', 'model_identity_map', 'model_identity_route_pref', 'model_providers', 'model_registry', 'model_route_group_members', 'model_route_groups', 'model_routing_policies', 'model_routing_policy_routes', 'model_task_scores', 'model_usage_ledger', 'worker_route_capabilities', 'worker_route_capability_evidence',
      'owner', 'patterns', 'pending_questions', 'people', 'personas',
      'routing_signal_events', 'routing_workflow_bandit_events', 'routing_workflow_bandit_readiness', 'routing_workflow_decisions',
      'routing_workflow_launch_events', 'routing_workflow_launch_state', 'routing_workflow_matches',
      'routing_workflow_node_runs', 'routing_workflow_nodes', 'routing_workflow_runs',
      'routing_workflow_session_consent', 'routing_workflow_suggestion_events', 'routing_workflow_suggestions', 'routing_workflows',
      'runtime_events', 'runtime_work_items', 'scheduler_job_state', 'sessions', 'shadow_results', 'skill_executions', 'skills', 'slack_conversation_aliases', 'slack_cursors', 'slack_threads',
      'training_runs',
      'turn_event_outbox', 'turn_events', 'turn_snapshots',
      'usage_legacy_override_consumer_state', 'usage_observations', 'usage_owner_revisions', 'usage_prompt_tasks', 'usage_purge_fences', 'usage_source_checkpoints',
      'usage_source_record_purge_fences',
      'usage_tariff_snapshots', 'usage_price_evidence', 'usage_budget_targets', 'usage_billing_reports', 'usage_reporting_jobs', 'usage_call_links',
      'usage_source_first_anchors', 'usage_anchor_replay_cursors', 'usage_turn_attributions', 'usage_turn_tasks',
      'usage_attribution_consumer_state', 'usage_task_consumer_state', 'usage_task_mapping_coverage',
    ].sort();

    assert.deepEqual(tables, expected);
  });

  S.it('has at least 18 indexes', () => {
    const db = S.brain.getDb();
    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'"
    ).all();
    assert.ok(indexes.length >= 18, `Expected >= 18 indexes, got ${indexes.length}`);
  });

  S.it('has idx_memories_source index', () => {
    const db = S.brain.getDb();
    const idx = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_memories_source'"
    ).get();
    assert.ok(idx, 'idx_memories_source should exist');
  });

  S.it('has idx_knowledge_active_subject index', () => {
    const db = S.brain.getDb();
    const idx = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_knowledge_active_subject'"
    ).get();
    assert.ok(idx, 'idx_knowledge_active_subject should exist');
  });

  // `idx_actions_status` indexed `agent_actions`, one of
  // the retired tables (migration 97), so both the index and this case are
  // gone rather than retargeted.
});

// This used to be the "Task run ledger" suite over
// `task_runs` / `task_notifications` (both dropped by migration 97). The
// `task_events` append/list half is gone too — brain migration 99 drops the table
// and `brain.appendTaskEvent` / `brain.listTaskEvents` are deleted, so the whole
// suite is gone rather than retargeted.

S.describe('Channel message event ledger', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('claims each channel conversation message once without cross-channel collisions', () => {
    const first = S.brain.claimChannelMessageEvent({
      channel: 'line',
      accountId: 'acct1',
      conversationId: 'room1',
      threadId: 'room1',
      messageId: 'm1',
      source: 'webhook',
      payloadHash: 'abc',
    });
    assert.equal(first.claimed, true);
    assert.match(first.id, /^line:/);

    const duplicate = S.brain.claimChannelMessageEvent({
      channel: 'line',
      accountId: 'acct1',
      conversationId: 'room1',
      messageId: 'm1',
      source: 'poll',
    });
    assert.equal(duplicate.claimed, false);
    assert.equal(duplicate.event.channel, 'line');
    assert.equal(duplicate.event.direction, 'inbound');

    const sameProviderIdDifferentChannel = S.brain.claimChannelMessageEvent({
      channel: 'telegram',
      accountId: 'acct1',
      conversationId: 'room1',
      messageId: 'm1',
    });
    assert.equal(sameProviderIdDifferentChannel.claimed, true);
  });

  S.it('records outbound delivery receipts and blocks later inbound claims by identity', () => {
    const outbound = S.brain.recordChannelOutboundEvent({
      channel: 'line',
      accountId: 'acct1',
      conversationId: 'room1',
      threadId: 'room1',
      messageId: 'm2',
      deliveryId: 'line:reply-token:m2',
      source: 'line_outbound',
      metadata: { provider: 'line' },
    });
    assert.equal(outbound.recorded, true);
    assert.equal(outbound.event.status, 'outbound');

    const inbound = S.brain.claimChannelMessageEvent({
      channel: 'line',
      accountId: 'acct1',
      conversationId: 'room1',
      messageId: 'm2',
      source: 'webhook',
    });
    assert.equal(inbound.claimed, false);
    assert.equal(inbound.event.direction, 'outbound');
  });
});

S.describe('Agent runner evaluations', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('persists runner outcomes and returns a task scorecard', () => {
    const firstId = S.brain.insertAgentRunnerEvaluation({
      runnerId: 'codex',
      providerType: 'openai',
      modelId: 'gpt-5.5',
      taskType: 'coding:subtask',
      phase: 'coding:debugging',
      qualityScore: 0.9,
      latencyMs: 1000,
      testsPassed: true,
      reviewVerdict: 'pass',
      retries: 0,
      filesChanged: 2,
      costEstimate: 0.01,
      wasSelected: true,
    });
    S.brain.insertAgentRunnerEvaluation({
      runnerId: 'codex',
      providerType: 'openai',
      modelId: 'gpt-5.5',
      taskType: 'coding:subtask',
      phase: 'coding:debugging',
      qualityScore: 0.5,
      latencyMs: 3000,
      testsPassed: false,
      reviewVerdict: 'block',
      retries: 1,
      filesChanged: 1,
      costEstimate: 0.02,
      wasSelected: true,
    });
    S.brain.insertAgentRunnerEvaluation({
      runnerId: 'codex',
      taskType: 'coding:review',
      qualityScore: 1,
      testsPassed: true,
      reviewVerdict: 'pass',
    });

    assert.ok(firstId);
    const card = S.brain.getAgentRunnerScorecard('codex', 'coding:subtask', 30);
    assert.equal(card.total_runs, 2);
    assert.equal(card.selections, 2);
    assert.ok(Math.abs(card.avg_quality - 0.7) < 0.0001);
    assert.equal(card.avg_latency_ms, 2000);
    assert.equal(card.test_pass_rate, 0.5);
    assert.equal(card.review_pass_rate, 0.5);
    assert.equal(card.pass_rate, 0.5);
    assert.equal(card.files_changed, 3);
  });
});

// ── CRUD Helpers ────────────────────────────────────────────────

S.describe('Owner config', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('setOwner then getOwner returns value', () => {
    S.brain.setOwner('name', 'Test Owner');
    assert.equal(S.brain.getOwner('name'), 'Test Owner');
  });

  S.it('getOwnerName returns name', () => {
    S.brain.setOwner('name', 'Test Owner');
    assert.equal(S.brain.getOwnerName(), 'Test Owner');
  });

  S.it('getOwner for nonexistent key returns null', () => {
    assert.equal(S.brain.getOwner('nonexistent'), null);
  });
});

S.describe('Current location state', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('stores and clears fresh current location state', () => {
    const location = {
      lat: 37.77,
      lon: -122.42,
      precision: 'coarse',
      source: 'browser_geolocation',
      captured_at: new Date(Date.now() - 1000).toISOString(),
      expires_at: new Date(Date.now() + 3600000).toISOString(),
    };

    S.brain.setCurrentLocation(location);
    const stored = S.brain.getCurrentLocation();
    assert.equal(stored.lat, 37.77);
    assert.equal(stored.lon, -122.42);
    assert.equal(stored.expired, false);

    assert.equal(S.brain.clearCurrentLocation(), 1);
    assert.equal(S.brain.getCurrentLocation(), null);
  });

  S.it('hides expired current location unless requested', () => {
    S.brain.setCurrentLocation({
      label: 'Old Place',
      precision: 'coarse',
      source: 'manual',
      captured_at: new Date(Date.now() - 7200000).toISOString(),
      expires_at: new Date(Date.now() - 3600000).toISOString(),
    });

    assert.equal(S.brain.getCurrentLocation(), null);
    const expired = S.brain.getCurrentLocation({ includeExpired: true });
    assert.equal(expired.label, 'Old Place');
    assert.equal(expired.expired, true);
  });
});

S.describe('Memory CRUD', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('insertMemory returns id and getMemory retrieves it', () => {
    const result = S.brain.insertMemory({
      source: 'slack',
      source_id: 'msg-001',
      memory_type: 'message_received',
      content: 'Can you review?',
      timestamp: '2026-03-22T10:00:00Z'
    });
    assert.ok(result.id, 'should return an id');
    const mem = S.brain.getMemory(result.id);
    assert.equal(mem.source, 'slack');
    assert.equal(mem.source_id, 'msg-001');
    assert.equal(mem.content, 'Can you review?');
  });

  S.it('updates selected memory fields and archives without deleting the row', () => {
    const inserted = S.brain.insertMemory({
      source: 'memda-consolidation', source_id: 'summary-update',
      memory_type: 'project_memory_summary', content: 'before',
      metadata: JSON.stringify({ items: [{ body: 'unchanged' }] }),
      timestamp: '2026-07-16T10:00:00.000Z',
    });

    const updated = S.brain.updateMemory(inserted.id, {
      content: 'after',
      metadata: JSON.stringify({ items: [{ body: 'unchanged' }], version: 2 }),
      timestamp: '2026-07-16T11:00:00.000Z',
    });
    assert.equal(updated.content, 'after');
    assert.equal(updated.timestamp, '2026-07-16T11:00:00.000Z');
    assert.equal(JSON.parse(updated.metadata).items[0].body, 'unchanged');

    const archived = S.brain.archiveMemory(inserted.id, {
      archivedAt: '2026-07-16T12:00:00.000Z', reason: 'fixture_complete',
    });
    assert.equal(archived.archived_at, '2026-07-16T12:00:00.000Z');
    assert.equal(JSON.parse(archived.metadata).archive_reason, 'fixture_complete');
    assert.equal(S.brain.getMemory(inserted.id).id, inserted.id);
    assert.equal(S.brain.listMemories({ source: 'memda-consolidation' }).some((row) => row.id === inserted.id), false);
  });

  S.it('inserting same source+source_id twice returns null (dedup)', () => {
    S.brain.insertMemory({
      source: 'slack',
      source_id: 'msg-dup',
      memory_type: 'message_received',
      content: 'first',
      timestamp: '2026-03-22T10:00:00Z'
    });
    const dup = S.brain.insertMemory({
      source: 'slack',
      source_id: 'msg-dup',
      memory_type: 'message_received',
      content: 'second',
      timestamp: '2026-03-22T10:01:00Z'
    });
    assert.equal(dup, null);
  });

  S.it('listMemories filters by source', () => {
    S.brain.insertMemory({
      source: 'email',
      source_id: 'em-001',
      memory_type: 'message_received',
      content: 'Email content',
      timestamp: '2026-03-22T10:00:00Z'
    });
    const results = S.brain.listMemories({ source: 'email' });
    assert.ok(results.length >= 1);
    assert.ok(results.every(r => r.source === 'email'));
  });

  S.it('listMemories filters by since', () => {
    S.brain.insertMemory({
      source: 'slack',
      source_id: 'msg-old',
      memory_type: 'message_received',
      content: 'Old message',
      timestamp: '2026-03-21T08:00:00Z'
    });
    const results = S.brain.listMemories({ since: '2026-03-22T09:00:00Z' });
    assert.ok(results.length >= 1);
    assert.ok(results.every(r => r.timestamp >= '2026-03-22T09:00:00Z'));
  });

  S.it('getProjectJournalMemories returns recent plus open work for exactly one repo', () => {
    const add = ({ sourceId, repoKey, timestamp, metadata }) => S.brain.insertMemory({
      source: 'memda-coding',
      source_id: sourceId,
      source_channel: repoKey,
      memory_type: 'coding_journal',
      content: sourceId,
      metadata: JSON.stringify({ repoKey, sessionId: sourceId, ...metadata }),
      timestamp,
    });
    add({ sourceId: 'journal-old-open', repoKey: '/repo-a', timestamp: '2026-01-01T00:00:00Z', metadata: { nextSteps: ['finish it'] } });
    add({ sourceId: 'journal-recent', repoKey: '/repo-a', timestamp: '2026-07-16T10:00:00Z', metadata: {} });
    add({ sourceId: 'journal-tool', repoKey: '/repo-a', timestamp: '2026-07-16T11:00:00Z', metadata: { provenance: 'tool' } });
    add({ sourceId: 'journal-superseded', repoKey: '/repo-a', timestamp: '2026-07-16T12:00:00Z', metadata: { nextSteps: ['stale'], superseded_by: 'new-run' } });
    add({ sourceId: 'journal-other-repo', repoKey: '/repo-b', timestamp: '2026-07-16T13:00:00Z', metadata: { blockers: ['wrong repo'] } });

    const rows = S.brain.getProjectJournalMemories('/repo-a', { recentLimit: 1 });
    assert.deepEqual(rows.map((row) => row.source_id), ['journal-recent', 'journal-old-open']);
  });

  S.it('getProjectJournalMemories bounds open work, excludes malformed metadata, and uses the repo index', () => {
    const openLimit = S.brain.PROJECT_JOURNAL_OPEN_WORK_LIMIT;
    assert.ok(Number.isInteger(openLimit) && openLimit > 0);
    const db = S.brain.getDb();
    const insert = db.prepare(`
      INSERT INTO memories
        (id, source, source_id, source_channel, memory_type, subject, content, metadata, timestamp)
      VALUES (?, 'memda-coding', ?, '/repo-bound', 'coding_journal', ?, ?, ?, ?)
    `);
    db.transaction(() => {
      for (let index = 0; index < 2000; index += 1) {
        insert.run(
          `bound-open-${index}`, `bound-open-${index}`, `bound-session-${index}`,
          `open work ${index}`, JSON.stringify({ sessionId: `bound-session-${index}`, blockers: ['still open'] }),
          new Date(Date.parse('2025-01-01T00:00:00Z') + index * 1000).toISOString(),
        );
      }
      insert.run('bound-malformed', 'bound-malformed', 'bound-malformed', 'malformed', '{not-json', '2026-07-16T15:00:00Z');
      insert.run('bound-tool', 'bound-tool', 'bound-tool', 'tool', JSON.stringify({ provenance: 'tool', blockers: ['no'] }), '2026-07-16T15:01:00Z');
      insert.run('bound-superseded', 'bound-superseded', 'bound-superseded', 'stale', JSON.stringify({ superseded_by: 'next', blockers: ['no'] }), '2026-07-16T15:02:00Z');
    })();

    const rows = S.brain.getProjectJournalMemories('/repo-bound', { recentLimit: 5 });
    assert.ok(rows.length <= 5 + openLimit, `returned ${rows.length} rows`);
    assert.doesNotMatch(rows.map((row) => row.source_id).join(','), /malformed|tool|superseded/);

    const plan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT id FROM memories INDEXED BY idx_memories_project_journal
       WHERE archived_at IS NULL AND source = 'memda-coding'
         AND memory_type = 'coding_journal' AND source_channel = ?
       ORDER BY timestamp DESC LIMIT ?
    `).all('/repo-bound', 5);
    assert.match(plan.map((row) => row.detail).join('\n'), /idx_memories_project_journal/);
  });

  S.it('getSessionMemorySummaries enforces its final global limit', () => {
    const db = S.brain.getDb();
    const insert = db.prepare(`
      INSERT INTO memories
        (id, source, source_id, source_channel, memory_type, subject, content, metadata, timestamp)
      VALUES (?, 'memda-coding', ?, '/repo-summary', 'coding_journal', ?, ?, ?, ?)
    `);
    db.transaction(() => {
      for (const alias of ['limit-a', 'limit-b', 'limit-c']) {
        for (let index = 0; index < 3; index += 1) {
          insert.run(
            `${alias}-${index}`, `${alias}-${index}`, alias, `${alias} ${index}`,
            JSON.stringify({ sessionId: alias }), `2026-07-16T12:0${index}:00Z`,
          );
        }
      }
    })();
    const rows = S.brain.getSessionMemorySummaries(['limit-a', 'limit-b', 'limit-c'], { limit: 4 });
    assert.equal(rows.length, 4);
  });

  S.it('searchMemoryRecallHints finds trigger metadata that is absent from content', () => {
    S.brain.insertMemory({
      source: 'memda-coding', source_id: 'journal-trigger-only', subject: 'trigger-session',
      memory_type: 'coding_journal', content: 'Unrelated maintenance notes.',
      metadata: JSON.stringify({ trigger_hint: 'parser regression' }),
      timestamp: '2026-07-16T14:00:00Z',
    });
    const rows = S.brain.searchMemoryRecallHints({ query: 'parser regression', limit: 5 });
    assert.deepEqual(rows.map((row) => row.source_id), ['journal-trigger-only']);
    assert.equal(rows[0].trigger_match, 1);
  });

  S.it('insertMemory with missing source throws', () => {
    assert.throws(() => {
      S.brain.insertMemory({
        memory_type: 'message_received',
        content: 'No source',
        timestamp: '2026-03-22T10:00:00Z'
      });
    });
  });
});

S.describe('Benchmark scorecard aggregation', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('stores known-provider failures but rejects unknown benchmark rows', () => {
    const errorId = S.brain.insertBenchmarkResult({
      id: 'known-error-row',
      runId: 'run-invalid',
      suite: 'coding-agent',
      promptId: 'bench-invalid',
      provider: 'anthropic',
      model: 'claude-error-model',
      prompt: 'fix it',
      compositeScore: 0,
      error: 'quota exceeded',
      harnessId: 'test-fixture',
    });
    const unknownId = S.brain.insertBenchmarkResult({
      id: 'invalid-unknown-row',
      runId: 'run-invalid',
      suite: 'coding-agent',
      promptId: 'bench-unknown',
      provider: 'unknown',
      model: 'unknown',
      prompt: 'legacy',
      compositeScore: 0.4,
    });

    assert.equal(errorId, 'known-error-row');
    assert.equal(unknownId, null);
    const storedError = S.brain.getDb().prepare("SELECT COUNT(*) AS count FROM eval_benchmark_runs WHERE id = 'known-error-row' AND error IS NOT NULL").get();
    const storedUnknown = S.brain.getDb().prepare("SELECT COUNT(*) AS count FROM eval_benchmark_runs WHERE id = 'invalid-unknown-row'").get();
    assert.equal(storedError.count, 1);
    assert.equal(storedUnknown.count, 0);
  });

  S.it('ranks benchmark quality from successful rows and exposes failures separately', () => {
    S.brain.insertBenchmarkResult({
      id: 'opus-ok',
      runId: 'run-opus',
      suite: 'coding-agent',
      promptId: 'bench-1',
      provider: 'anthropic',
      model: 'claude-opus-4-6',
      prompt: 'fix it',
      compositeScore: 0.8,
      latencyMs: 1000,
      costDollars: 0.02,
      dimensionsJson: JSON.stringify({ correctness: 0.9, codeQuality: 0.8, diffAccuracy: 0.7, partialProgress: 1, toolEfficiency: 0.8, contextManagement: 0.7, errorHandling: 0.7, planQuality: 0.8, turnEconomy: 0.9, iterativeRefinement: 0.6, costEfficiency: 0.4 }),
      scoringMethod: 'agent-rubric+tests',
      datasetVersion: 'coding-agent:unit-v1',
      scorerVersion: 'memda-eval-v2',
      trusted: true,
      harnessId: 'test-fixture',
    });
    S.brain.getDb().prepare(`
      INSERT INTO eval_benchmark_runs
      (id, run_id, suite, benchmark_id, provider, model, prompt, composite_score, latency_ms, error, dimensions_json, trusted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'opus-error', 'run-opus', 'coding-agent', 'bench-2', 'anthropic', 'claude-opus-4-6',
      'fix it', 0.2, 500, 'quota exceeded',
      JSON.stringify({ correctness: 0.1, codeQuality: 0.1, diffAccuracy: 0.1, partialProgress: 0, toolEfficiency: 0.1, contextManagement: 0.1, errorHandling: 0.1, planQuality: 0.1, turnEconomy: 0.1, iterativeRefinement: 0.1, costEfficiency: 0.1 }),
      0,
    );
    S.brain.insertBenchmarkResult({
      id: 'haiku-ok',
      runId: 'run-haiku',
      suite: 'coding-agent',
      promptId: 'bench-1',
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      prompt: 'fix it',
      compositeScore: 0.6,
      latencyMs: 800,
      dimensionsJson: JSON.stringify({ correctness: 0.6, codeQuality: 0.6, diffAccuracy: 0.6, partialProgress: 0.6, toolEfficiency: 0.6, contextManagement: 0.6, errorHandling: 0.6, planQuality: 0.6, turnEconomy: 0.6, iterativeRefinement: 0.6, costEfficiency: 0.9 }),
      scoringMethod: 'agent-rubric+tests',
      trusted: true,
      harnessId: 'test-fixture',
    });

    const leaderboard = S.brain.getBenchmarkLeaderboardWithDimensions({ days: 7 });
    assert.equal(leaderboard[0].model, 'claude-opus-4-6');

    const opus = leaderboard.find(r => r.model === 'claude-opus-4-6');
    assert.equal(opus.total_evals, 2);
    assert.equal(opus.successful_evals, 1);
    assert.equal(opus.errors, 1);
    assert.equal(opus.trusted_evals, 1);
    assert.equal(opus.trust_status, 'provisional');
    assert.equal(opus.min_n_met, false);
    assert.equal(opus.avg_score, 0.8);
    assert.equal(opus.avg_score_all, 0.5);
    assert.equal(opus.dimensions.correctness, 0.9);
    assert.ok(opus.dataset_versions.includes('coding-agent:unit-v1'));
    assert.ok(opus.score_confidence_low <= opus.avg_score);
    assert.ok(opus.score_confidence_high >= opus.avg_score);
  });

  S.it('canonicalizes safe default benchmark providers without changing explicit DeepSeek scores', () => {
    const insertedId = S.brain.insertBenchmarkResult({
      id: 'default-deepseek-insert',
      runId: 'run-default-deepseek-insert',
      suite: 'coding-agent',
      promptId: 'agent-default-deepseek-insert',
      provider: 'default',
      model: 'deepseek-v4-pro',
      prompt: 'fix it',
      compositeScore: 0.81,
      evalManifestJson: JSON.stringify({
        runId: 'run-default-deepseek-insert',
        provider: 'default',
        model: 'deepseek-v4-pro',
      }),
      harnessId: 'test-fixture',
    });
    assert.equal(insertedId, 'default-deepseek-insert');

    const inserted = S.brain.getDb().prepare(`
      SELECT provider, composite_score, eval_manifest_json
      FROM eval_benchmark_runs
      WHERE id = 'default-deepseek-insert'
    `).get();
    assert.equal(inserted.provider, 'deepseek');
    assert.equal(inserted.composite_score, 0.81);
    assert.equal(JSON.parse(inserted.eval_manifest_json).provider, 'deepseek');

    S.brain.getDb().prepare(`
      INSERT INTO eval_benchmark_runs
      (id, run_id, suite, benchmark_id, provider, model, prompt, composite_score, eval_manifest_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-default-deepseek', 'run-legacy-default-deepseek', 'coding-agent',
      'agent-legacy-default-deepseek', 'default', 'deepseek-v4-pro', 'legacy',
      0.77, JSON.stringify({ provider: 'default', model: 'deepseek-v4-pro' }),
    );
    S.brain.getDb().prepare(`
      INSERT INTO eval_benchmark_runs
      (id, run_id, suite, benchmark_id, provider, model, prompt, composite_score, eval_manifest_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'explicit-deepseek-preserved', 'run-explicit-deepseek-preserved', 'coding-agent',
      'agent-explicit-deepseek-preserved', 'deepseek', 'deepseek-v4-pro', 'explicit',
      0.42, JSON.stringify({ provider: 'deepseek', model: 'deepseek-v4-pro' }),
    );
    S.brain.getDb().prepare(`
      INSERT INTO eval_benchmark_runs
      (id, run_id, suite, benchmark_id, provider, model, prompt, composite_score, eval_manifest_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-default-opaque', 'run-legacy-default-opaque', 'coding-agent',
      'agent-legacy-default-opaque', 'default', 'custom-v4-pro', 'opaque',
      0.11, JSON.stringify({ provider: 'default', model: 'custom-v4-pro' }),
    );
    S.brain.getDb().prepare(`
      INSERT INTO eval_benchmark_runs
      (id, run_id, suite, benchmark_id, provider, model, prompt, composite_score, eval_manifest_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'legacy-default-conflict', 'run-legacy-default-conflict', 'coding-agent',
      'agent-legacy-default-conflict', 'default', 'deepseek-v4-pro', 'conflict',
      0.22, JSON.stringify({ provider: 'anthropic', model: 'deepseek-v4-pro' }),
    );

    const dryRun = S.brain.backfillDefaultBenchmarkProviders({ dryRun: true });
    assert.ok(dryRun.safe_to_update >= 1);

    const backfill = S.brain.backfillDefaultBenchmarkProviders();
    assert.ok(backfill.updated >= 1);

    const rows = S.brain.getDb().prepare(`
      SELECT id, provider, composite_score, eval_manifest_json
      FROM eval_benchmark_runs
      WHERE id IN ('legacy-default-deepseek', 'explicit-deepseek-preserved', 'legacy-default-opaque', 'legacy-default-conflict')
      ORDER BY id
    `).all();
    const byId = Object.fromEntries(rows.map(r => [r.id, r]));
    assert.equal(byId['legacy-default-deepseek'].provider, 'deepseek');
    assert.equal(byId['legacy-default-deepseek'].composite_score, 0.77);
    assert.equal(JSON.parse(byId['legacy-default-deepseek'].eval_manifest_json).provider, 'deepseek');
    assert.equal(byId['explicit-deepseek-preserved'].provider, 'deepseek');
    assert.equal(byId['explicit-deepseek-preserved'].composite_score, 0.42);
    assert.equal(byId['legacy-default-conflict'].provider, 'default');
    assert.equal(byId['legacy-default-conflict'].composite_score, 0.22);
    assert.equal(byId['legacy-default-opaque'].provider, 'default');
    assert.equal(byId['legacy-default-opaque'].composite_score, 0.11);
  });

  S.it('backfills Ollama coding model capabilities for reasoning-capable local models', () => {
    S.brain.upsertModelProvider({
      id: 'ollama-cap-test',
      name: 'Ollama Capability Test',
      type: 'ollama',
      enabled: true,
    });
    S.brain.upsertModelRegistryEntry({
      id: 'ollama-cap-test:gemma4:e4b',
      providerId: 'ollama-cap-test',
      modelId: 'gemma4:e4b',
      displayName: 'gemma4:e4b',
      capabilities: ['code'],
      enabled: true,
    });
    S.brain.upsertModelRegistryEntry({
      id: 'ollama-cap-test:nomic-embed-text',
      providerId: 'ollama-cap-test',
      modelId: 'nomic-embed-text:latest',
      displayName: 'nomic-embed-text:latest',
      capabilities: ['code'],
      enabled: true,
    });

    const result = S.brain.backfillOllamaCodingModelCapabilitiesForDb(S.brain.getDb());
    assert.ok(result.updated >= 1);
    assert.deepEqual(S.brain.getModelRegistryEntry('ollama-cap-test:gemma4:e4b').capabilities, ['chat', 'code', 'reasoning', 'tools']);
    assert.deepEqual(S.brain.getModelRegistryEntry('ollama-cap-test:nomic-embed-text').capabilities, ['code']);
  });

  S.it('summarizes hidden legacy and out-of-window benchmark rows', () => {
    S.brain.getDb().prepare(`
      INSERT INTO eval_benchmark_runs
      (id, run_id, suite, benchmark_id, provider, model, prompt, composite_score)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('unknown-row', 'run-unknown', 'coding-agent', 'bench-unknown', 'unknown', 'unknown', 'legacy', 0.4);
    S.brain.insertBenchmarkResult({
      id: 'old-row',
      runId: 'run-old',
      suite: 'coding-agent',
      promptId: 'bench-old',
      provider: 'ollama',
      model: 'gemma4:e4b',
      prompt: 'old',
      compositeScore: 0.7,
      harnessId: 'test-fixture',
    });
    S.brain.getDb().prepare("UPDATE eval_benchmark_runs SET created_at = datetime('now', '-10 days') WHERE id = 'old-row'").run();

    const coverage = S.brain.getBenchmarkCoverageSummary({ days: 7, olderDays: 30 });
    assert.equal(coverage.omitted.legacy_unknown_rows, 1);
    assert.equal(coverage.omitted.older_groups, 1);
    assert.equal(coverage.omitted.older_groups_sample[0].model, 'gemma4:e4b');
  });

  S.it('purges unknown benchmark rows without removing valid failures', () => {
    S.brain.insertBenchmarkResult({
      id: 'valid-before-purge',
      runId: 'run-valid',
      suite: 'coding-agent',
      promptId: 'bench-valid',
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      prompt: 'valid',
      compositeScore: 0.7,
      harnessId: 'test-fixture',
    });
    S.brain.insertBenchmarkResult({
      id: 'known-error-before-purge',
      runId: 'run-error',
      suite: 'coding-agent',
      promptId: 'bench-error',
      provider: 'anthropic',
      model: 'claude-haiku-4-5-20251001',
      prompt: 'valid failure',
      compositeScore: 0,
      error: 'fetch failed',
      harnessId: 'test-fixture',
    });
    S.brain.getDb().prepare(`
      INSERT INTO eval_benchmark_runs
      (id, run_id, suite, benchmark_id, provider, model, prompt, composite_score, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('legacy-unknown-before-purge', 'run-invalid', 'coding-agent', 'bench-invalid', 'unknown', 'unknown', 'invalid', 0.1, 'legacy unknown');

    const result = S.brain.purgeInvalidBenchmarkResults();
    assert.ok(result.deleted >= 1);

    const valid = S.brain.getDb().prepare("SELECT COUNT(*) AS count FROM eval_benchmark_runs WHERE id = 'valid-before-purge'").get();
    const knownError = S.brain.getDb().prepare("SELECT COUNT(*) AS count FROM eval_benchmark_runs WHERE id = 'known-error-before-purge'").get();
    const invalid = S.brain.getDb().prepare("SELECT COUNT(*) AS count FROM eval_benchmark_runs WHERE id = 'legacy-unknown-before-purge'").get();
    assert.equal(valid.count, 1);
    assert.equal(knownError.count, 1);
    assert.equal(invalid.count, 0);
  });
});

S.describe('Knowledge CRUD', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('insertKnowledge returns id', () => {
    const result = S.brain.insertKnowledge({
      category: 'technical',
      subject: 'TestUser',
      predicate: 'prefers',
      object: 'SQLite'
    });
    assert.ok(result.id);
  });

  S.it('findKnowledge returns matching results', () => {
    S.brain.insertKnowledge({
      category: 'technical',
      subject: 'TestUser',
      predicate: 'uses',
      object: 'Node.js'
    });
    const results = S.brain.findKnowledge({ subject: 'TestUser', status: 'active' });
    assert.ok(results.length >= 1);
    assert.ok(results.every(r => r.subject === 'TestUser'));
  });

  S.it('insertKnowledge with missing required fields throws', () => {
    assert.throws(() => {
      S.brain.insertKnowledge({
        category: 'technical',
        subject: 'TestUser'
        // missing predicate and object
      });
    });
  });
});

S.describe('Checkpoint CRUD', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('upsertCheckpoint then getCheckpoint returns it', () => {
    S.brain.upsertCheckpoint('ingest', { last_memory_at: '2026-03-22T10:00:00Z' });
    const cp = S.brain.getCheckpoint('ingest');
    assert.ok(cp);
    assert.equal(cp.loop_name, 'ingest');
    assert.equal(cp.last_memory_at, '2026-03-22T10:00:00Z');
  });

  S.it('upserting again updates existing row', () => {
    S.brain.upsertCheckpoint('ingest', { last_memory_at: '2026-03-22T11:00:00Z' });
    const cp = S.brain.getCheckpoint('ingest');
    assert.equal(cp.last_memory_at, '2026-03-22T11:00:00Z');

    // Should still be just one row
    const db = S.brain.getDb();
    const count = db.prepare("SELECT COUNT(*) as cnt FROM loop_checkpoints WHERE loop_name='ingest'").get();
    assert.equal(count.cnt, 1);
  });
});

// ── Daily Backup ────────────────────────────────────────────────

S.describe('backup', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('createBackup avoids live WAL checkpoints while producing a readable image', async () => {
    const db = S.brain.getDb();
    const originalPragma = db.pragma.bind(db);
    const calls = [];
    db.pragma = (sql, ...args) => {
      calls.push(String(sql));
      return originalPragma(sql, ...args);
    };

    try {
      await S.brain.createBackup('test');
    } finally {
      db.pragma = originalPragma;
    }

    assert.equal(calls.some((sql) => sql.includes('wal_checkpoint(')), false);
  });

  S.it('createBackup returns backupPath and backupName', async () => {
    const result = await S.brain.createBackup('test');
    assert.ok(result.backupPath, 'should have backupPath');
    assert.ok(result.backupName, 'should have backupName');
  });

  S.it('backup file exists at backupPath', async () => {
    const result = await S.brain.createBackup('test');
    assert.ok(fs.existsSync(result.backupPath), 'backup file should exist');
  });

  S.it('backupName starts with memda-brain-', async () => {
    const result = await S.brain.createBackup('test');
    assert.ok(result.backupName.startsWith('memda-brain-'), `Expected backupName to start with 'memda-brain-', got '${result.backupName}'`);
  });

  S.it('backupName includes -test', async () => {
    const result = await S.brain.createBackup('test');
    assert.ok(result.backupName.includes('-test'), `Expected backupName to include '-test', got '${result.backupName}'`);
  });

  S.it('ensureDailyBackup creates a -daily backup, then is idempotent for the day', async () => {
    const first = await S.brain.ensureDailyBackup();
    assert.equal(first.created, true, 'first call should create a daily backup');
    assert.ok(first.backupName.endsWith('-daily.db'), `expected a -daily.db backup, got '${first.backupName}'`);
    assert.ok(fs.existsSync(first.backupPath), 'daily backup file should exist');

    const second = await S.brain.ensureDailyBackup();
    assert.equal(second.created, false, 'second call the same day should skip (idempotent)');
  });
});

// ── People CRUD ──────────────────────────────────────────

S.describe('People CRUD', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('insertPerson returns id and getPerson retrieves it', () => {
    const result = S.brain.insertPerson({ name: 'Alice', relationship: 'colleague' });
    assert.ok(result.id);
    const person = S.brain.getPerson(result.id);
    assert.equal(person.name, 'Alice');
    assert.equal(person.relationship, 'colleague');
    assert.equal(person.trust_level, 0.5);
  });

  S.it('insertPerson with all fields', () => {
    const result = S.brain.insertPerson({
      name: 'Bob',
      relationship: 'friend',
      aliases: 'Bobby,Robert',
      identities: 'bob@example.com',
      trust_level: 0.9,
      notes: 'Met at conference'
    });
    const person = S.brain.getPerson(result.id);
    assert.equal(person.aliases, 'Bobby,Robert');
    assert.equal(person.trust_level, 0.9);
    assert.equal(person.notes, 'Met at conference');
  });

  S.it('insertPerson with missing name throws', () => {
    assert.throws(() => S.brain.insertPerson({ relationship: 'colleague' }), /name/);
  });

  S.it('getPerson returns null for nonexistent id', () => {
    assert.equal(S.brain.getPerson('nonexistent-id'), null);
  });

  S.it('listPeople returns all people', () => {
    const all = S.brain.listPeople();
    assert.ok(all.length >= 2);
  });

  S.it('listPeople filters by relationship', () => {
    const friends = S.brain.listPeople({ relationship: 'friend' });
    assert.ok(friends.length >= 1);
    assert.ok(friends.every(p => p.relationship === 'friend'));
  });

  S.it('listPeople respects limit', () => {
    const limited = S.brain.listPeople({ limit: 1 });
    assert.equal(limited.length, 1);
  });

  S.it('updatePerson updates allowed fields', () => {
    const { id } = S.brain.insertPerson({ name: 'Charlie' });
    S.brain.updatePerson(id, { trust_level: 0.8, trust_reason: 'Reliable', notes: 'Updated' });
    const person = S.brain.getPerson(id);
    assert.equal(person.trust_level, 0.8);
    assert.equal(person.trust_reason, 'Reliable');
    assert.equal(person.notes, 'Updated');
  });

  S.it('updatePerson rejects invalid fields', () => {
    const { id } = S.brain.insertPerson({ name: 'Dave' });
    assert.throws(() => S.brain.updatePerson(id, { name: 'Evil' }), /Invalid update fields/);
  });

  S.it('updatePerson throws for nonexistent person', () => {
    assert.throws(() => S.brain.updatePerson('nonexistent', { notes: 'x' }), /Person not found/);
  });

  S.it('updatePerson throws with empty updates', () => {
    const { id } = S.brain.insertPerson({ name: 'Eve' });
    assert.throws(() => S.brain.updatePerson(id, {}), /No updates provided/);
  });
});