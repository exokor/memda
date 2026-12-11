const S = require('../state');
const setupTest = require('../parts/01-setup-test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');



// ── Pending Questions ────────────────────────────────────

S.describe('Pending Questions', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('insertQuestion returns id', () => {
    const result = S.brain.insertQuestion({
      question_type: 'clarification',
      question: 'What timezone do you prefer?',
      context: 'scheduling',
      priority: 'high'
    });
    assert.ok(result.id);
  });

  S.it('insertQuestion with missing question_type throws', () => {
    assert.throws(() => S.brain.insertQuestion({ question: 'Hello?' }), /question_type/);
  });

  S.it('insertQuestion with missing question throws', () => {
    assert.throws(() => S.brain.insertQuestion({ question_type: 'clarification' }), /question/);
  });

  S.it('listQuestions returns questions ordered by created_at DESC', () => {
    S.brain.insertQuestion({ question_type: 'preference', question: 'First?' });
    S.brain.insertQuestion({ question_type: 'preference', question: 'Second?' });
    const list = S.brain.listQuestions({ question_type: 'preference' });
    assert.ok(list.length >= 2);
    // Most recent first
    assert.ok(list[0].created_at >= list[list.length - 1].created_at);
  });

  S.it('listQuestions filters by status', () => {
    const pending = S.brain.listQuestions({ status: 'pending' });
    assert.ok(pending.length >= 1);
    assert.ok(pending.every(q => q.status === 'pending'));
  });

  S.it('listQuestions respects limit', () => {
    const limited = S.brain.listQuestions({ limit: 1 });
    assert.equal(limited.length, 1);
  });

  S.it('answerQuestion updates status and answer', () => {
    const { id } = S.brain.insertQuestion({ question_type: 'clarification', question: 'Timezone?' });
    S.brain.answerQuestion(id, { answer: 'UTC-5', resolution_type: 'answered', resolution_evidence: 'User said so' });
    const questions = S.brain.listQuestions({ status: 'answered' });
    const q = questions.find(q => q.id === id);
    assert.ok(q);
    assert.equal(q.answer, 'UTC-5');
    assert.equal(q.resolution_type, 'answered');
    assert.ok(q.answered_at);
  });

  S.it('answerQuestion with inferred resolution_type sets status to inferred', () => {
    const { id } = S.brain.insertQuestion({ question_type: 'preference', question: 'Theme?' });
    S.brain.answerQuestion(id, { answer: 'dark', resolution_type: 'inferred' });
    const questions = S.brain.listQuestions({ status: 'inferred' });
    const q = questions.find(q => q.id === id);
    assert.ok(q);
  });

  S.it('answerQuestion with invalid resolution_type throws', () => {
    const { id } = S.brain.insertQuestion({ question_type: 'clarification', question: 'Color?' });
    assert.throws(() => S.brain.answerQuestion(id, { answer: 'blue', resolution_type: 'invalid' }), /Invalid resolution_type/);
  });

  S.it('answerQuestion with missing answer throws', () => {
    const { id } = S.brain.insertQuestion({ question_type: 'clarification', question: 'Size?' });
    assert.throws(() => S.brain.answerQuestion(id, { resolution_type: 'answered' }), /Answer is required/);
  });

  S.it('answerQuestion for nonexistent question throws', () => {
    assert.throws(() => S.brain.answerQuestion('nonexistent', { answer: 'x', resolution_type: 'answered' }), /Question not found/);
  });
});

// ── Knowledge updates ────────────────────────────────────

S.describe('Knowledge updates', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('supersedeKnowledge marks old as superseded', () => {
    const old = S.brain.insertKnowledge({ category: 'preference', subject: 'TestUser', predicate: 'prefers_editor', object: 'VSCode' });
    const newer = S.brain.insertKnowledge({ category: 'preference', subject: 'TestUser', predicate: 'prefers_editor', object: 'Cursor' });
    S.brain.supersedeKnowledge(old.id, newer.id);
    const oldK = S.brain.getKnowledge(old.id);
    assert.equal(oldK.status, 'superseded');
    assert.equal(oldK.superseded_by, newer.id);
  });

  S.it('supersedeKnowledge throws for nonexistent id', () => {
    const { id } = S.brain.insertKnowledge({ category: 'technical', subject: 'x', predicate: 'y', object: 'z' });
    assert.throws(() => S.brain.supersedeKnowledge('nonexistent', id), /Knowledge not found/);
  });

  S.it('updateKnowledgeStatus sets valid status', () => {
    const { id } = S.brain.insertKnowledge({ category: 'technical', subject: 'a', predicate: 'b', object: 'c' });
    S.brain.updateKnowledgeStatus(id, 'disputed');
    assert.equal(S.brain.getKnowledge(id).status, 'disputed');
    S.brain.updateKnowledgeStatus(id, 'retracted');
    assert.equal(S.brain.getKnowledge(id).status, 'retracted');
  });

  S.it('updateKnowledgeStatus(id, active) clears valid_to; other statuses keep it', () => {
    const old = S.brain.insertKnowledge({ category: 'technical', subject: 'vt', predicate: 'b', object: 'c' });
    const next = S.brain.insertKnowledge({ category: 'technical', subject: 'vt', predicate: 'b', object: 'd' });
    S.brain.supersedeKnowledge(old.id, next.id);
    assert.ok(S.brain.getKnowledge(old.id).valid_to);
    S.brain.updateKnowledgeStatus(old.id, 'retracted');
    assert.ok(S.brain.getKnowledge(old.id).valid_to, 'retracting keeps valid_to');
    S.brain.updateKnowledgeStatus(old.id, 'active');
    assert.equal(S.brain.getKnowledge(old.id).valid_to, null);
  });

  S.it('updateKnowledgeStatus throws for invalid status', () => {
    const { id } = S.brain.insertKnowledge({ category: 'technical', subject: 'd', predicate: 'e', object: 'f' });
    assert.throws(() => S.brain.updateKnowledgeStatus(id, 'bogus'), /Invalid knowledge status/);
  });

  S.it('updateKnowledgeStatus throws for nonexistent id', () => {
    assert.throws(() => S.brain.updateKnowledgeStatus('nonexistent', 'active'), /Knowledge not found/);
  });

  S.it('confirmKnowledge restores active status and increments confirmations', () => {
    const { id } = S.brain.insertKnowledge({ category: 'technical', subject: 'confirm-test', predicate: 'uses', object: 'Memda' });
    S.brain.updateKnowledgeStatus(id, 'disputed');
    const confirmedBefore = S.brain.getKnowledge(id).times_confirmed || 0;
    S.brain.confirmKnowledge(id);
    const confirmedRow = S.brain.getKnowledge(id);
    assert.equal(confirmedRow.status, 'active');
    assert.equal(confirmedRow.times_confirmed, confirmedBefore + 1);
    assert.equal(confirmedRow.valid_to, null);
  });
});

// ── Brain Stats ──────────────────────────────────────────

S.describe('Brain Stats', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('getBrainStats returns all counts', () => {
    // Seed some data
    S.brain.insertMemory({ source: 'test', memory_type: 'note', content: 'hello', timestamp: '2026-01-01T00:00:00Z' });
    S.brain.insertKnowledge({ category: 'technical', subject: 'x', predicate: 'y', object: 'z' });
    S.brain.insertPerson({ name: 'Stat Person' });
    S.brain.insertQuestion({ question_type: 'test', question: 'Q?' });

    const stats = S.brain.getBrainStats();
    assert.equal(typeof stats.memory_count, 'number');
    assert.ok(stats.memory_count >= 1);
    assert.equal(typeof stats.knowledge_count, 'number');
    assert.ok(stats.knowledge_count >= 1);
    assert.equal(typeof stats.people_count, 'number');
    assert.ok(stats.people_count >= 1);
    assert.equal(typeof stats.pattern_count, 'number');
    assert.equal(typeof stats.pending_question_count, 'number');
    assert.ok(stats.pending_question_count >= 1);
  });
});

// ── Daily Summaries ──────────────────────────────────────

S.describe('Daily Summaries', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('insertDailySummary and getDailySummary', () => {
    const result = S.brain.insertDailySummary('2026-03-22', 'Good day', { memories: 10 });
    assert.ok(result.id);
    const summary = S.brain.getDailySummary('2026-03-22');
    assert.equal(summary.date, '2026-03-22');
    assert.equal(summary.summary, 'Good day');
    assert.equal(JSON.parse(summary.stats).memories, 10);
  });

  S.it('getDailySummary returns null for nonexistent date', () => {
    assert.equal(S.brain.getDailySummary('1999-01-01'), null);
  });

  S.it('insertDailySummary with missing date throws', () => {
    assert.throws(() => S.brain.insertDailySummary(null, 'summary'), /date/);
  });

  S.it('insertDailySummary with missing summary throws', () => {
    assert.throws(() => S.brain.insertDailySummary('2026-03-23', null), /summary/);
  });

  S.it('insertDailySummary duplicate date throws', () => {
    S.brain.insertDailySummary('2026-03-24', 'First');
    assert.throws(() => S.brain.insertDailySummary('2026-03-24', 'Second'));
  });

  S.it('listDailySummaries returns ordered by date DESC', () => {
    S.brain.insertDailySummary('2026-03-25', 'Day 25');
    S.brain.insertDailySummary('2026-03-26', 'Day 26');
    const list = S.brain.listDailySummaries();
    assert.ok(list.length >= 2);
    assert.ok(list[0].date >= list[1].date);
  });

  S.it('listDailySummaries respects limit', () => {
    const limited = S.brain.listDailySummaries(1);
    assert.equal(limited.length, 1);
  });
});

// Migration 97 deleted the `briefing_items` table and
// with it every accessor this suite drove — insertBriefingItem, getBriefingItem,
// findBriefingItemByTitle, updateBriefingItem, listBriefingItems,
// listOpenBriefingItems. The eight cases here were that table's only subject, so
// the suite is deleted rather than stubbed; the morning-briefing skill now writes
// its items through the `jobs` engine.


// ── Chat message model attribution (conversation-log model badge) ──────
S.describe('insertChatMessage records model_id / model_provider', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('persists model_id + model_provider on an assistant turn', () => {
    S.brain.insertChatMessage({
      role: 'assistant', content: 'done', session_id: 'sess-model',
      model_id: 'claude-opus-4-8',
      model_provider: 'anthropic-example-provider',
    });
    const rows = S.brain.listChatMessages({ session_id: 'sess-model' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].model_id, 'claude-opus-4-8');
    assert.equal(rows[0].model_provider, 'anthropic-example-provider');
  });

  S.it('leaves model columns NULL for user / unattributed rows', () => {
    S.brain.insertChatMessage({ role: 'user', content: 'hi', session_id: 'sess-model-2' });
    const rows = S.brain.listChatMessages({ session_id: 'sess-model-2' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].model_id, null);
    assert.equal(rows[0].model_provider, null);
  });

  S.it('does not rewrite an unchanged message or persist attachments', () => {
    const input = { id: 'chat-idempotent', role: 'user', content: 'same prompt', session_id: 'chat-idempotent-session', attachments: [{ path: 'ATTACHMENT_CANARY' }] };
    S.brain.insertChatMessage(input);
    const changesBefore = S.brain.getDb().prepare('SELECT total_changes() AS n').get().n;
    S.brain.insertChatMessage(input);
    const changesAfter = S.brain.getDb().prepare('SELECT total_changes() AS n').get().n;
    assert.equal(changesAfter, changesBefore);
    const row = S.brain.listChatMessages({ session_id: input.session_id })[0];
    // chat_messages.attachments is a
    // scaffolding column createTables() now always carries (baseline unifies
    // on the upgraded/additive shape), so the column key itself is present on every row (SELECT *)
    // even though insertChatMessage() never writes to it (`void attachments`
    // above). The invariant that actually matters — no attachment content is
    // ever persisted or leaked — is what these two assertions check.
    assert.equal(row.attachments, null, 'attachments column must never be populated');
    assert.equal(JSON.stringify(row).includes('ATTACHMENT_CANARY'), false);
  });
});

// ── Chat message structured parts ─────────────────────────────────────
S.describe('chat_message_parts minimized text contract', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('drops tool parts and stores only bounded public summaries', () => {
    const user = S.brain.insertChatMessage({
      id: 'parts-u1',
      role: 'user',
      content: 'weather?',
      session_id: 'parts-sess',
      channel: 'memda',
    });
    const assistant = S.brain.insertChatMessage({
      id: 'parts-a1',
      role: 'assistant',
      content: 'It is clear.',
      session_id: 'parts-sess',
      channel: 'memda',
      parent_uuid: user.id,
      model_provider: 'memda',
      model_id: 'weather-runtime',
    });

    const dropped = S.brain.insertChatMessagePart({
      session_id: 'parts-sess',
      message_id: assistant.id,
      parent_message_id: user.id,
      part_type: 'tool_result',
      tool_name: 'weather_lookup',
      status: 'done',
      title: 'Current weather',
      summary: 'Testville: clear',
      data: { provider: 'TOOL_PROVIDER_CANARY', current: { temperature: 20.7 } },
      model_projection: 'Weather near Testville: clear.',
    });
    assert.equal(dropped.skipped, true);

    const saved = S.brain.insertChatMessagePart({
      id: 'parts-summary', session_id: 'parts-sess', message_id: assistant.id,
      turn_id: 'turn-1', part_type: 'assistant_progress_summary',
      content: 'Weather check completed.', data: { canary: 'SUMMARY_DATA_CANARY' },
    });

    const rows = S.brain.listChatMessagesWithParts({ session_id: 'parts-sess', channel: 'memda' });
    const assistantRow = rows.find((row) => row.id === assistant.id);
    assert.equal(rows.length, 2);
    assert.ok(assistantRow);
    assert.equal(assistantRow.parts.length, 1);
    assert.equal(assistantRow.parts[0].id, saved.id);
    assert.equal(assistantRow.parts[0].part_type, 'assistant_progress_summary');
    assert.equal(assistantRow.parts[0].content, 'Weather check completed.');
    assert.deepEqual(assistantRow.parts[0].data, {});
    const raw = JSON.stringify(S.brain.getDb().prepare('SELECT * FROM chat_message_parts').all());
    assert.equal(/weather_lookup|TOOL_PROVIDER_CANARY|SUMMARY_DATA_CANARY|Testville/.test(raw), false);
  });
});

S.describe('runtime event minimization', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('persists fixed aggregate columns without tool, message, summary, or payload bodies', () => {
    S.brain.appendRuntimeEvent({
      source: 'memda.test', event_type: 'tool_completed', session_id: 'runtime-session',
      turn_id: 'runtime-turn', message_id: 'MESSAGE_ID_CANARY', tool_name: 'TOOL_NAME_CANARY',
      summary: 'SUMMARY_CANARY', payload_json: 'PAYLOAD_CANARY', detail: { tool: 'DETAIL_TOOL_CANARY' },
      metrics: { bytes: 42 }, status: 'success', duration_ms: 9,
    });
    const row = S.brain.listRuntimeEvents({ event_type: 'tool_completed' })[0];
    assert.equal(row.status, 'success');
    assert.equal(row.duration_ms, 9);
    assert.equal(Object.hasOwn(row, 'message_id'), false);
    assert.equal(Object.hasOwn(row, 'tool_name'), false);
    assert.equal(Object.hasOwn(row, 'summary'), false);
    assert.equal(Object.hasOwn(row, 'payload_json'), false);
    assert.equal(/CANARY/.test(JSON.stringify(row)), false);
  });
});

S.describe('conversation projection retrieval', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('searches one-to-one admitted text and excludes legacy coding memories', () => {
    S.brain.commitConversationProjectionV2([{
      stableKey: 'projection-final', sessionId: 'projection-session', turnId: 'projection-turn',
      kind: 'assistant_final', text: 'Projection visible answer', provider: 'openai', model: 'gpt-test',
      createdAtMs: 1000, positionKey: '0001',
    }], { nowMs: 2000 });
    S.brain.insertMemory({
      source: 'codex-jsonl', source_id: 'legacy-tool', source_channel: 'projection-session',
      memory_type: 'coding_session_tool_call', direction: 'observed', participants: '', subject: '',
      content: 'LEGACY_CODING_TOOL_CANARY', content_raw: 'LEGACY_CODING_TOOL_CANARY', metadata: '{}',
      importance: 0.5, timestamp: '2026-08-11T00:00:00Z',
    });
    assert.deepEqual(S.brain.searchMemories({ query: 'Projection visible', source: 'codex-jsonl' }).map((row) => row.content), ['Projection visible answer']);
    assert.equal(S.brain.searchMemories({ query: 'LEGACY_CODING_TOOL_CANARY' }).length, 0);
  });
});

// Merged from skill-archive-storage.test.js: reuses the shared
// setupTestDb()/teardownTestDb() helpers above instead of its own initDb/closeDb
// cycle — H-4 (one initDb() per file, shrink-only) forbids adding a NEW initDb(
// occurrence to this file, so this describe adopts the survivor's existing
// single-boot helper rather than opening its own handle.
S.describe('skill archive storage parity', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  S.it('creates durable archive columns and allows CRUD roundtrips', () => {
    const readDb = new Database(S.testDbPath, { readonly: true });
    const columns = new Set(readDb.pragma('table_info(skills)').map(column => column.name));
    readDb.close();
    for (const field of ['archived_at', 'archive_reason', 'restore_enabled']) {
      assert.equal(columns.has(field), true, field);
    }

    const inserted = S.brain.insertSkill({
      name: 'archive-storage-roundtrip',
      enabled: 1,
      archived_at: '2026-07-30T12:00:00.000Z',
      archive_reason: 'disk_gone',
      restore_enabled: 1,
    });
    const skill = S.brain.getSkill(inserted.id);
    assert.equal(skill.archived_at, '2026-07-30T12:00:00.000Z');
    assert.equal(skill.archive_reason, 'disk_gone');
    assert.equal(skill.restore_enabled, 1);

    S.brain.updateSkill(inserted.id, {
      archived_at: null,
      archive_reason: null,
      restore_enabled: null,
    });
    assert.equal(S.brain.getSkill(inserted.id).archived_at, null);
  });

  S.it('keeps the canonical Postgres storage copy with archive projection and CRUD fields, with no vendored Memda-side twin', () => {
    const repoRoot = path.join(S.__dirname, '..', '..', '..');
    const rootBackend = fs.readFileSync(path.join(repoRoot, 'packages', 'shared', 'storage', 'pg-backend.js'), 'utf8');
    const rootProjection = fs.readFileSync(path.join(repoRoot, 'packages', 'shared', 'storage', 'skill-meta-projection.js'), 'utf8');
    assert.equal(fs.existsSync(path.join(repoRoot, 'memda', 'shared', 'storage', 'pg-backend.js')), false,
      'pg-backend.js must not have a vendored Memda-side copy');
    assert.equal(fs.existsSync(path.join(repoRoot, 'memda', 'shared', 'storage', 'skill-meta-projection.js')), false,
      'skill-meta-projection.js must not have a vendored Memda-side copy');
    for (const field of ['archived_at', 'archive_reason', 'restore_enabled']) {
      assert.match(rootBackend, new RegExp(field));
      assert.match(rootProjection, new RegExp(field));
    }
    assert.match(rootBackend, /input\.enabled === undefined[\s\S]*Boolean\(input\.enabled\)/);
  });
});

// ── Knowledge graph: stats, plans, recall eval ─────────────────────

S.describe('Knowledge stats and recall eval', () => {
  S.before(() => setupTest.setupTestDb());
  S.after(() => setupTest.teardownTestDb());

  const DAY = 86400000;
  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  const sqlTs = (msAgo) => iso(msAgo).slice(0, 19).replace('T', ' ');
  let insertRow;
  const seed = (i, over = {}) => {
    const r = { id: `kg-${i}`, subject: `Subj${i}`, predicate: 'owns', object: `object number ${i}`, first_seen: iso(0), last_confirmed: iso(0), times_confirmed: 1, status: 'active', confidence: 0.9, ...over };
    insertRow.run(r.id, 'technical', r.subject, r.predicate, r.object, r.confidence, r.first_seen, r.last_confirmed, r.times_confirmed, r.status);
  };

  S.it('getKnowledgeStats counts, ratios, recalls and cost per new fact', () => {
    const d = S.brain.getDb();
    insertRow = d.prepare('INSERT INTO knowledge (id, category, subject, predicate, object, confidence, first_seen, last_confirmed, times_confirmed, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 50; i++) seed(i); // added this week
    for (let i = 50; i < 100; i++) seed(i, { first_seen: iso(30 * DAY), times_confirmed: 2 }); // confirmed this week
    // one key four times over (case/space variants) = 3 exact duplicates, all old and unconfirmed
    seed(100, { subject: 'Dup', predicate: 'likes', object: 'tea', first_seen: iso(40 * DAY), last_confirmed: iso(40 * DAY) });
    seed(101, { subject: 'dup ', predicate: 'Likes', object: 'TEA', first_seen: iso(40 * DAY), last_confirmed: iso(40 * DAY) });
    seed(102, { subject: 'DUP', predicate: 'likes', object: ' tea', first_seen: iso(40 * DAY), last_confirmed: iso(40 * DAY) });
    seed(103, { subject: 'Dup', predicate: 'likes', object: 'tea ', first_seen: iso(40 * DAY), last_confirmed: iso(40 * DAY) });
    seed(104, { status: 'superseded', first_seen: iso(40 * DAY), last_confirmed: iso(40 * DAY) });
    const ledger = d.prepare("INSERT INTO model_usage_ledger (id, occurred_at, feature, cost_usd) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 4; i++) ledger.run(`l-in-${i}`, sqlTs(DAY), 'knowledge-extraction', 0.25); // $1.00 inside the window
    ledger.run('l-old', sqlTs(8 * DAY), 'knowledge-extraction', 5); // outside the window
    ledger.run('l-other', sqlTs(DAY), 'chat', 5); // another feature
    const rec = d.prepare('INSERT INTO knowledge_recall (knowledge_id, surface, session_id, used, ts) VALUES (?, ?, ?, ?, ?)');
    rec.run('kg-1', 'chat', 's1', 1, sqlTs(DAY));
    rec.run('kg-2', 'chat', 's1', 0, sqlTs(2 * DAY));
    rec.run('kg-3', 'chat', 's1', 1, sqlTs(3 * DAY));
    rec.run('kg-4', 'chat', 's1', 1, sqlTs(8 * DAY)); // 8 days old: excluded

    const k = S.brain.getKnowledgeStats();
    assert.equal(k.active, 104);
    assert.equal(k.superseded, 1);
    assert.equal(k.duplicates_exact, 3);
    assert.equal(k.confirmed_ratio, 0.481); // 50 / 104
    assert.equal(k.recalls_7d, 3);
    assert.equal(k.used_7d, 2);
    assert.equal(k.added_7d, 50);
    assert.equal(k.confirmed_7d, 50);
    assert.equal(k.cost_per_new_fact_7d, 0.01);
    assert.equal('knowledge' in S.brain.getBrainStats(), false, 'the per-turn stats must not carry the knowledge scan');
  });

  S.it('cost_per_new_fact_7d is null when nothing was added or confirmed', () => {
    S.brain.getDb().exec("UPDATE knowledge SET first_seen = '2020-01-01T00:00:00.000Z', last_confirmed = '2020-01-01T00:00:00.000Z'");
    const k = S.brain.getKnowledgeStats();
    assert.equal(k.added_7d + k.confirmed_7d, 0);
    assert.equal(k.cost_per_new_fact_7d, null);
  });

  S.it('every stats statement is served by an index or a covering index (no bare table scan)', () => {
    const d = S.brain.getDb();
    const { STATS_SQL } = require('../../../brain/knowledge-stats');
    for (const [name, sql] of Object.entries(STATS_SQL)) {
      const plan = d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(sql.includes('?') ? ['x'] : [])).map((r) => r.detail).join('\n');
      assert.ok(!/SCAN knowledge(?! USING)/.test(plan), `${name}: ${plan}`);
      assert.ok(!/SCAN knowledge_recall(?! USING)/.test(plan), `${name}: ${plan}`);
    }
  });

  S.it('the recall eval finds gold rows lexically; the CLI needs --db', async (t) => {
    // packages/agent/eval/** is not part of the public tree, so the eval module is an optional
    // require: absent (memda-oss) this case is skipped rather than failing the file.
    let evalMod = null; try { evalMod = require('../../../eval/knowledge-recall'); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; } // export: optional (eval is not in the public tree)
    if (!evalMod) { t.skip('eval module not in this tree'); return; }
    const d = S.brain.getDb();
    d.exec('DELETE FROM knowledge_recall; DELETE FROM knowledge');
    for (let i = 0; i < 200; i++) {
      insertRow.run(`ev-${i}`, 'technical', `Zorblax${i}`, 'owns', `pipeline artifact${i} for deployment`, 0.9, iso(0), iso(0), 1, 'active');
    }
    const questions = evalMod.buildQuestions(S.brain, { limit: 20, seed: 7 });
    assert.equal(questions.length, 40);
    assert.deepEqual(questions, evalMod.buildQuestions(S.brain, { limit: 20, seed: 7 }));
    const res = await evalMod.runEval(S.brain, { questions, k: 8 });
    assert.equal(res.n, 40);
    assert.ok(res.hit_at_k >= 0.85, JSON.stringify(res));
    assert.ok(res.injectable_at_k > 0);
    assert.ok(res.misses.length <= 10);

    const { spawnSync } = require('child_process');
    const script = path.join(S.__dirname, '..', 'eval', 'knowledge-recall.js');
    const ok = spawnSync(process.execPath, [script, '--db', S.testDbPath, '--json', '--limit', '20'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).n, 40);
    const refused = spawnSync(process.execPath, [script, '--json'], { encoding: 'utf8' });
    assert.equal(refused.status, 2);
  });
});