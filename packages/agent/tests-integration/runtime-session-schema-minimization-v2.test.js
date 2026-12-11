'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');

function columns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
}

test('Memda runtime and session schemas physically omit trajectory payload columns', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-schema-min-v2-'));
  t.after(() => {
    try { brain.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dbPath = path.join(dir, 'brain.db');
  brain.initDb(dbPath);
  let db = brain.getDb();

  // This list used to be enforced by migration
  // 52's fresh-only branch, which physically dropped every one of these columns
  // (and the coding_events table) right after createTables() on a from-0 install.
  // That branch is gone — baseline (createTables()) now unifies on the upgraded/
  // additive shape, since the runner's fresh
  // path is baseline()+stamp with no migration bodies at all, so there is no
  // later step left to drop them. The columns below split into two groups:
  //   - genuinely dead (no migration or createTables() ever creates them, so the
  //     drop was always a no-op) — these stay absent and are still asserted here.
  //   - real scaffolding that used to exist only on non-fresh DBs (migration 52's
  //     drop skipped them) and now also exists on fresh ones — removed from this
  //     list; the write-path contract that actually matters (no CANARY content
  //     below) is unaffected, since every insert path already omits these fields
  //     from its INSERT statement regardless of whether the column exists.
  const prohibited = {
    chat_message_parts: ['tool_name', 'status', 'title', 'summary', 'data_json', 'model_projection'],
    runtime_events: ['message_id', 'tool_name', 'summary', 'payload_json'],
    skill_executions: ['tool_calls', 'tool_results', 'error'],
    coding_agent_sessions: ['tool_calls', 'files_modified', 'git_diff'],
    initiative_log: ['state_snapshot', 'reasoning', 'decision_data'],
    sessions: ['compacted_messages', 'metadata'],
    shadow_results: ['judge_reasoning', 'error'],
    eval_diagnostics: ['tool_sequence'],
  };
  for (const [table, names] of Object.entries(prohibited)) {
    const present = columns(db, table);
    for (const name of names) assert.equal(present.includes(name), false, `${table}.${name}`);
  }
  // chat_messages.attachments, skill_executions.decision_reason, conversation_turns.attachments_json,
  // conversation_context_snapshots.{messages_json,provider_request_ref}, conversation_attempts.error,
  // conversation_context_generations.messages_json, and conversation_events.payload_json now persist
  // (see comment above) — asserted present, not absent, so a future regression that DOES drop them
  // again is caught too.
  assert.equal(columns(db, 'chat_messages').includes('attachments'), true);
  assert.equal(columns(db, 'skill_executions').includes('decision_reason'), true);
  assert.equal(columns(db, 'conversation_turns').includes('attachments_json'), true);
  assert.equal(columns(db, 'conversation_context_snapshots').includes('messages_json'), true);
  assert.equal(columns(db, 'conversation_context_snapshots').includes('provider_request_ref'), true);
  assert.equal(columns(db, 'conversation_attempts').includes('error'), true);
  assert.equal(columns(db, 'conversation_context_generations').includes('messages_json'), true);
  assert.equal(columns(db, 'conversation_events').includes('payload_json'), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='coding_events'").get().n, 0);

  brain.insertChatMessage({
    id: 'chat-1', role: 'user', content: 'Visible user prompt', session_id: 'session-1',
    attachments: [{ data: 'ATTACHMENT_CANARY' }],
  });
  brain.insertChatMessagePart({
    id: 'part-1', session_id: 'session-1', part_type: 'assistant_progress_summary',
    content: 'Visible progress', tool_name: 'PART_TOOL_CANARY', data: { result: 'PART_RESULT_CANARY' },
  });
  brain.appendRuntimeEvent({
    id: 'event-1', session_id: 'session-1', event_type: 'completed', status: 'ok',
    tool_name: 'EVENT_TOOL_CANARY', payload: { result: 'EVENT_RESULT_CANARY' },
  });
  const changesBeforeReplay = db.prepare('SELECT total_changes() AS value').get().value;
  brain.appendRuntimeEvent({
    id: 'event-1', session_id: 'session-1', event_type: 'completed', status: 'ok',
    tool_name: 'DIFFERENT_REJECTED_TOOL', payload: { result: 'DIFFERENT_REJECTED_RESULT' },
  });
  assert.equal(db.prepare('SELECT total_changes() AS value').get().value, changesBeforeReplay);
  brain.upsertSession({
    id: 'session-1', channel: 'ctm', summary: 'Visible session summary',
    compacted_messages: 'SESSION_HISTORY_CANARY', metadata: 'SESSION_METADATA_CANARY',
  });
  const session = brain.createConversationSession({ id: 'conversation-1' });
  const turn = brain.appendConversationTurn({
    session_id: session.id, prompt: 'Visible canonical prompt',
    attachments: [{ data: 'CANONICAL_ATTACHMENT_CANARY' }],
  });
  brain.appendRunAttempt({
    session_id: session.id, turn_id: turn.id, status: 'completed', response: 'Visible final',
    context_messages: [{ role: 'tool', content: 'CONTEXT_TOOL_CANARY' }],
    provider_request_ref: 'PROVIDER_REQUEST_CANARY', error: 'ATTEMPT_ERROR_CANARY',
  });
  const shadowId = brain.insertShadowResult({
    taskType: 'chat', prompt: 'Visible evaluation prompt',
    primaryResponse: 'Visible primary response', shadowResponse: 'Visible shadow response',
    error: 'SHADOW_ERROR_CANARY',
  });
  brain.updateShadowResultEval(shadowId, {
    primaryScore: 0.5, shadowScore: 0.6, evalMethod: 'judge', judgeModel: 'judge-model',
    judgeReasoning: 'JUDGE_REASONING_CANARY',
  });

  const serialized = JSON.stringify([
    db.prepare('SELECT * FROM chat_messages').all(),
    db.prepare('SELECT * FROM chat_message_parts').all(),
    db.prepare('SELECT * FROM runtime_events').all(),
    db.prepare('SELECT * FROM sessions').all(),
    db.prepare('SELECT * FROM conversation_turns').all(),
    db.prepare('SELECT * FROM conversation_context_snapshots').all(),
    db.prepare('SELECT * FROM conversation_attempts').all(),
    db.prepare('SELECT * FROM shadow_results').all(),
  ]);
  assert.equal(/CANARY/.test(serialized), false);

  // conversation_events.payload_json now persists from a fresh install (see
  // above), so simulate legacy content by UPDATE alone — no ALTER needed.
  db.prepare("UPDATE conversation_events SET payload_json = 'EVENT_PAYLOAD_CANARY'").run();
  db.prepare('ALTER TABLE shadow_results ADD COLUMN judge_reasoning TEXT').run();
  db.prepare('ALTER TABLE shadow_results ADD COLUMN error TEXT').run();
  db.prepare("UPDATE shadow_results SET judge_reasoning='LEGACY_JUDGE_CANARY', error='LEGACY_ERROR_CANARY'").run();
  brain.closeDb();
  brain.initDb(dbPath);
  db = brain.getDb();
  assert.equal(columns(db, 'conversation_events').includes('payload_json'), true,
    'ordinary boot must not bypass the gated destructive migration');
  assert.equal(columns(db, 'shadow_results').includes('judge_reasoning'), true);
  assert.equal(columns(db, 'shadow_results').includes('error'), true);
  assert.equal(/EVENT_PAYLOAD_CANARY/.test(JSON.stringify(
    db.prepare('SELECT * FROM conversation_events').all(),
  )), true);
});

// CTM's v2 purge (and migration 52's retired
// fresh-only branch before it) physically dropped
// conversation_context_snapshots.messages_json from a live brain DB. Migration
// 57 heals that, but a migration body runs only once per ladder, so a DB
// purged after 57 already ran was never healed and every run-attempt write
// failed with "table conversation_context_snapshots has no column named
// messages_json". The heal now also rides the boot `ensures` list, which runs
// on every open — this test drops the column, re-opens the brain, and proves
// both the column and the write path come back.
test('Memda boot ensures re-add a purged conversation_context_snapshots.messages_json', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-schema-min-v2-heal-'));
  t.after(() => {
    try { brain.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dbPath = path.join(dir, 'brain.db');
  brain.initDb(dbPath);
  let db = brain.getDb();
  assert.equal(columns(db, 'conversation_context_snapshots').includes('messages_json'), true);

  // Simulate the CTM v2 purge: physically drop the column, then boot again.
  db.prepare('ALTER TABLE conversation_context_snapshots DROP COLUMN messages_json').run();
  assert.equal(columns(db, 'conversation_context_snapshots').includes('messages_json'), false);
  brain.closeDb();
  brain.initDb(dbPath);
  db = brain.getDb();

  const restored = db.prepare('PRAGMA table_info(conversation_context_snapshots)').all()
    .find((row) => row.name === 'messages_json');
  assert.ok(restored, 'boot ensures must restore the dropped messages_json column');
  assert.equal(restored.notnull, 1);
  assert.equal(restored.dflt_value, "'[]'");

  // The write path that was throwing must work again.
  const session = brain.createConversationSession({ id: 'heal-conversation-1' });
  const turn = brain.appendConversationTurn({
    session_id: session.id, prompt: 'Visible canonical prompt',
  });
  brain.appendRunAttempt({
    session_id: session.id, turn_id: turn.id, status: 'completed', response: 'Visible final',
    context_window: 123456,
  });
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS n FROM conversation_context_snapshots WHERE session_id = ?',
  ).get(session.id).n, 1);
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS n FROM conversation_attempts WHERE session_id = ?',
  ).get(session.id).n, 1);
});

// The boot heal is a column probe, so
// running it against a DB that already has the column must be a no-op —
// PRAGMA table_info is byte-for-byte unchanged.
test('Memda context-snapshot messages_json heal is a no-op when the column exists', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-schema-min-v2-noop-'));
  t.after(() => {
    try { brain.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const dbPath = path.join(dir, 'brain.db');
  brain.initDb(dbPath);
  const db = brain.getDb();
  const before = JSON.stringify(db.prepare('PRAGMA table_info(conversation_context_snapshots)').all());
  require('../brain/migrations').ensureContextSnapshotMessagesJson(db);
  const after = JSON.stringify(db.prepare('PRAGMA table_info(conversation_context_snapshots)').all());
  assert.equal(after, before);
});
