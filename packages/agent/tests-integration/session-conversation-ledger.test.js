'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-session-ledger-'));
process.env.MEMDA_DATA_DIR = dataDir;
process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
const brain = require('../brain');

before(() => brain.initDb(path.join(dataDir, 'brain.db')));
after(() => {
  try { brain.closeDb(); } catch {}
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('chat message ordering uses monotonic session sequence, never timestamp or UUID order', () => {
  const sessionId = 'ordered-session';
  brain.insertChatMessage({ id: 'z-user', role: 'user', content: 'first', session_id: sessionId });
  brain.insertChatMessage({ id: 'a-assistant', role: 'assistant', content: 'second', session_id: sessionId });
  brain.insertChatMessage({ id: 'm-user', role: 'user', content: 'third', session_id: sessionId });

  const rows = brain.listChatMessages({ session_id: sessionId });
  assert.deepEqual(rows.map((row) => row.id), ['z-user', 'a-assistant', 'm-user']);
  assert.deepEqual(rows.map((row) => row.session_seq), [1, 2, 3]);
});

test('turn attempts are explicit and context snapshots retain only aggregate metadata', () => {
  const sessionId = brain.createConversationSession({ id: 'attempt-session', title: 'Attempts' }).id;
  const turn = brain.appendConversationTurn({ session_id: sessionId, prompt: 'Run tests' });
  const first = brain.appendRunAttempt({
    session_id: sessionId,
    turn_id: turn.id,
    status: 'failed',
    provider: 'anthropic',
    model_id: 'claude-opus-4-8',
    context_messages: [{ role: 'user', content: 'Run tests' }],
  });
  const second = brain.appendRunAttempt({
    session_id: sessionId,
    turn_id: turn.id,
    status: 'completed',
    provider: 'anthropic',
    model_id: 'claude-opus-4-8',
    response: 'Done',
    context_messages: [{ role: 'user', content: 'Run tests' }, { role: 'system', content: 'retry' }],
  });

  const projection = brain.getConversationProjection(sessionId, { include_deleted: true });
  assert.equal(projection.turns.length, 1);
  assert.deepEqual(projection.turns[0].attempts.map((attempt) => attempt.attempt_no), [1, 2]);
  assert.equal(projection.turns[0].attempts[1].response, 'Done');
  assert.deepEqual(brain.getContextSnapshot(second.context_snapshot_id).messages, []);
  assert.notEqual(first.context_snapshot_id, second.context_snapshot_id);
});

// The three LIVE chat run-attempt append call
// sites (chat.js, chat/phases/finalize-run.js) pass context_window +
// context_window_source with NEITHER context_messages NOR
// context_state_present set. Reproduce that exact shape here (no
// context_messages, no context_state_present) to prove a real chat turn's
// snapshot row actually persists both columns, not just the synthetic
// shape the OTHER attempt test above happens to pass (context_messages
// present).
test('a live chat run-attempt append (no context_messages) persists context_window and context_window_source', () => {
  const sessionId = brain.createConversationSession({ id: 'live-chat-window-session', title: 'Live window' }).id;
  const turn = brain.appendConversationTurn({ session_id: sessionId, prompt: 'What is the weather?' });

  const attempt = brain.appendRunAttempt({
    session_id: sessionId,
    turn_id: turn.id,
    status: 'completed',
    provider: 'anthropic',
    model_id: 'claude-opus-4-8',
    response: 'Sunny',
    context_window: 200000,
    context_window_source: 'runtime-model-metadata',
  });

  assert.ok(attempt.context_snapshot_id, 'a live chat append must record a context snapshot row');
  const snapshot = brain.getContextSnapshot(attempt.context_snapshot_id);
  assert.ok(snapshot, 'the recorded snapshot row must be readable back');
  assert.equal(snapshot.context_window, 200000);
  assert.equal(snapshot.context_window_source, 'runtime-model-metadata');
});

test('same-session edit and retry turns persist lineage and project version families', () => {
  const sessionId = brain.createConversationSession({ id: 'version-session', title: 'Versions' }).id;
  const root = brain.appendConversationTurn({
    session_id: sessionId, prompt: 'Root', source_message_id: 'user-root',
  });
  const original = brain.appendConversationTurn({
    session_id: sessionId, prompt: 'Original', parent_turn_id: root.id,
    source_message_id: 'user-original',
  });
  const edited = brain.appendConversationTurn({
    session_id: sessionId, prompt: 'Edited', parent_turn_id: root.id,
    edit_of_turn_id: original.id, source_message_id: 'user-edited',
    source_key: 'chat-message:user-edited',
  });
  const replays = Array.from({ length: 3 }, () => brain.appendConversationTurn({
    session_id: sessionId, prompt: 'Edited', parent_turn_id: root.id,
    edit_of_turn_id: original.id, source_message_id: 'user-edited',
    source_key: 'chat-message:user-edited',
  }));
  const retry = brain.appendConversationTurn({
    session_id: sessionId, prompt: 'Original', parent_turn_id: root.id,
    retry_of_turn_id: original.id, source_message_id: 'user-retry',
  });

  assert.deepEqual(replays.map((turn) => turn.id), [edited.id, edited.id, edited.id]);
  assert.equal(edited.parent_turn_id, original.parent_turn_id);
  assert.equal(edited.edit_of_turn_id, original.id);
  assert.equal(retry.retry_of_turn_id, original.id);

  const projection = brain.getConversationProjection(sessionId);
  assert.equal(projection.turns.length, 4);
  const projectedOriginal = projection.turns.find((turn) => turn.id === original.id);
  const projectedEdited = projection.turns.find((turn) => turn.id === edited.id);
  assert.deepEqual(projectedOriginal.versions.map((turn) => turn.id), [original.id, edited.id]);
  assert.deepEqual(projectedEdited.versions.map((turn) => turn.id), [original.id, edited.id]);
});

test('turn lineage references cannot cross conversation sessions', () => {
  const left = brain.createConversationSession({ id: 'lineage-left', title: 'Left' }).id;
  const right = brain.createConversationSession({ id: 'lineage-right', title: 'Right' }).id;
  const foreign = brain.appendConversationTurn({ session_id: left, prompt: 'Foreign' });

  assert.throws(() => brain.appendConversationTurn({
    session_id: right, prompt: 'Edit foreign', edit_of_turn_id: foreign.id,
  }), /same conversation session/i);
  assert.throws(() => brain.appendConversationTurn({
    session_id: right, prompt: 'Retry foreign', retry_of_turn_id: foreign.id,
  }), /same conversation session/i);
});

test('retry after failure appends an attempt without appending another turn', () => {
  const sessionId = brain.createConversationSession({ id: 'retry-session', title: 'Retry' }).id;
  const turn = brain.appendConversationTurn({
    session_id: sessionId, prompt: 'Run checks', source_message_id: 'retry-user-1',
    source_key: 'chat-message:retry-user-1',
  });
  brain.appendRunAttempt({ session_id: sessionId, turn_id: turn.id, status: 'failed', error: 'interrupted' });
  brain.appendRunAttempt({ session_id: sessionId, turn_id: turn.id, status: 'completed', response: 'ok' });

  const projection = brain.getConversationProjection(sessionId);
  assert.equal(projection.turns.length, 1);
  assert.deepEqual(projection.turns[0].attempts.map((attempt) => attempt.attempt_no), [1, 2]);
});

test('explicit regenerate appends an attempt without changing the prompt', () => {
  const sessionId = brain.createConversationSession({ id: 'regenerate-session', title: 'Regenerate' }).id;
  const turn = brain.appendConversationTurn({
    session_id: sessionId, prompt: 'Try another answer', source_message_id: 'regenerate-user-1',
  });
  brain.appendRunAttempt({ session_id: sessionId, turn_id: turn.id, status: 'completed', response: 'first' });

  brain.appendRunAttempt({ session_id: sessionId, turn_id: turn.id, status: 'completed', response: 'second' });

  const projection = brain.getConversationProjection(sessionId);
  assert.equal(projection.turns.length, 1);
  assert.deepEqual(projection.turns[0].attempts.map((attempt) => attempt.response), ['first', 'second']);
});

test('linear-ledger migration columns and indexes exist after repeated initialization', () => {
  const dbPath = path.join(dataDir, 'brain.db');
  const Database = require('better-sqlite3');
  const inspect = () => {
    const db = new Database(dbPath, { readonly: true });
    try {
      return {
        turns: db.prepare('PRAGMA table_info(conversation_turns)').all().map((row) => row.name),
        attempts: db.prepare('PRAGMA table_info(conversation_attempts)').all().map((row) => row.name),
        snapshots: db.prepare('PRAGMA table_info(conversation_context_snapshots)').all().map((row) => row.name),
        indexes: db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name),
      };
    } finally { db.close(); }
  };
  const first = inspect();
  assert.deepEqual(
    ['parent_turn_id', 'edit_of_turn_id', 'retry_of_turn_id', 'source_message_id'].filter((name) => first.turns.includes(name)),
    ['parent_turn_id', 'edit_of_turn_id', 'retry_of_turn_id', 'source_message_id'],
  );
  assert.ok(first.attempts.includes('source_message_id'));
  assert.ok(first.turns.includes('erased_at'));
  assert.ok(first.attempts.includes('erased_at'));
  assert.ok(first.snapshots.includes('head_uuid'));
  assert.ok(first.snapshots.includes('active_path_leaf_count'));
  assert.ok(first.snapshots.includes('token_source'));
  assert.ok(first.snapshots.includes('model_registry_id'));
  // These two used to be physically absent
  // on fresh installs only (migration 52's now-removed fresh-only drop
  // branch). createTables() baseline unifies on the upgraded/additive shape,
  // so they persist like any other
  // column now — but appendRunAttempt() never writes to them (see the
  // `assert.equal(...provider_request_ref, null)` checks later in this
  // file), so the write-path contract is unchanged.
  assert.ok(first.snapshots.includes('provider_request_ref'));
  assert.ok(first.snapshots.includes('messages_json'));
  assert.ok(first.turns.includes('origin_turn_id'));
  assert.ok(first.attempts.includes('origin_attempt_id'));
  assert.ok(first.indexes.includes('idx_conversation_turns_session_seq'));
  assert.ok(first.indexes.includes('idx_conversation_turns_source'));
});

test('editing a historical prompt forks a child session without mutating the source', () => {
  const source = brain.createConversationSession({ id: 'source-session', title: 'Source' });
  const first = brain.appendConversationTurn({ session_id: source.id, prompt: 'Original prompt' });
  brain.appendRunAttempt({ session_id: source.id, turn_id: first.id, status: 'completed', response: 'Original answer' });
  brain.appendConversationTurn({ session_id: source.id, prompt: 'Later prompt' });

  const child = brain.forkConversationSession({
    source_session_id: source.id,
    through_turn_id: first.id,
    replacement_prompt: 'Edited prompt',
    replacement_source_message_id: 'edited-source-id',
    title: 'Source (edited)',
  });

  assert.notEqual(child.id, source.id);
  assert.equal(child.parent_session_id, source.id);
  assert.equal(child.forked_from_turn_id, first.id);
  assert.deepEqual(
    brain.getConversationProjection(source.id).turns.map((turn) => turn.prompt),
    ['Original prompt', 'Later prompt'],
  );
  assert.deepEqual(
    brain.getConversationProjection(child.id).turns.map((turn) => turn.prompt),
    ['Edited prompt'],
  );
  assert.equal(brain.getConversationProjection(child.id).turns[0].source_message_id, 'edited-source-id');
});

test('explicit session fork copies the linear prefix through the selected turn', () => {
  const source = brain.createConversationSession({ id: 'prefix-source', title: 'Prefix source' });
  const root = brain.appendConversationTurn({
    session_id: source.id, prompt: 'Root', source_message_id: 'fork-u-root',
  });
  const selected = brain.appendConversationTurn({
    session_id: source.id, prompt: 'Selected', source_message_id: 'fork-u-selected',
  });
  brain.appendConversationTurn({ session_id: source.id, prompt: 'Later', source_message_id: 'fork-u-later' });
  brain.appendRunAttempt({
    session_id: source.id, turn_id: selected.id, status: 'completed', response: 'Selected answer',
    source_message_id: 'fork-a-selected',
    context_messages: [{ role: 'user', content: 'Selected' }],
    token_count: 17, context_window: 4096, context_generation: 3,
    head_uuid: 'fork-u-selected', active_path_leaf_count: 2,
  });

  const child = brain.forkConversationSession({
    source_session_id: source.id,
    through_turn_id: selected.id,
  });
  const projection = brain.getConversationProjection(child.id);
  assert.deepEqual(projection.turns.map((turn) => turn.prompt), ['Root', 'Selected']);
  assert.deepEqual(projection.turns.map((turn) => turn.source_message_id), ['fork-u-root', 'fork-u-selected']);
  assert.equal(projection.turns[1].parent_turn_id, projection.turns[0].id);
  assert.equal(projection.turns[1].attempts[0].source_message_id, 'fork-a-selected');
  const copiedSnapshot = brain.getContextSnapshot(projection.turns[1].attempts[0].context_snapshot_id);
  assert.deepEqual(copiedSnapshot.messages, []);
  assert.equal(copiedSnapshot.token_count, 17);
  assert.equal(copiedSnapshot.context_window, 4096);
  assert.equal(copiedSnapshot.context_generation, 3);
  assert.equal(copiedSnapshot.head_uuid, 'fork-u-selected');
  assert.equal(copiedSnapshot.active_path_leaf_count, 2);
  assert.equal(brain.listOrphanConversationSessions().some((session) => session.id === child.id), true);
  assert.equal(brain.listOrphanConversationSessions({ live_session_ids: [child.id] })
    .some((session) => session.id === child.id), false);
  brain.appendRunAttempt({
    session_id: child.id,
    turn_id: projection.turns[1].id,
    status: 'completed',
    response: 'Post-fork answer',
    source_message_id: 'fork-a-post',
  });
  assert.equal(brain.listOrphanConversationSessions().some((session) => session.id === child.id), false);
  assert.equal(brain.getConversationLineage(child.id).session.forked_from_turn_seq, selected.turn_seq);
});

test('source message identities make turn and attempt appends idempotent', () => {
  const session = brain.createConversationSession({ id: 'idempotent-source-session' });
  const firstTurn = brain.appendConversationTurn({
    session_id: session.id, prompt: 'Once', source_message_id: 'idempotent-user',
  });
  const sameTurn = brain.appendConversationTurn({
    session_id: session.id, prompt: 'Once', source_message_id: 'idempotent-user',
  });
  const firstAttempt = brain.appendRunAttempt({
    session_id: session.id, turn_id: firstTurn.id, status: 'completed', response: 'Once',
    source_message_id: 'idempotent-assistant',
  });
  const sameAttempt = brain.appendRunAttempt({
    session_id: session.id, turn_id: firstTurn.id, status: 'completed', response: 'Once',
    source_message_id: 'idempotent-assistant',
  });
  assert.equal(sameTurn.id, firstTurn.id);
  assert.equal(sameAttempt.id, firstAttempt.id);
  assert.equal(brain.getConversationProjection(session.id).turns.length, 1);
  assert.equal(brain.getConversationProjection(session.id).turns[0].attempts.length, 1);
});

test('prompt deletion tombstones the whole turn and restore recovers it', () => {
  const session = brain.createConversationSession({ id: 'delete-session' });
  const turn = brain.appendConversationTurn({
    session_id: session.id, prompt: 'Sensitive prompt', source_message_id: 'delete-user',
  });
  const attempt = brain.appendRunAttempt({
    session_id: session.id, turn_id: turn.id, response: 'Sensitive answer', status: 'completed',
    source_message_id: 'delete-answer',
  });
  const child = brain.appendConversationTurn({
    session_id: session.id, prompt: 'Sensitive follow-up', parent_turn_id: turn.id,
    source_message_id: 'delete-child-user',
  });
  brain.appendRunAttempt({
    session_id: session.id, turn_id: child.id, response: 'Sensitive child answer', status: 'completed',
    source_message_id: 'delete-child-answer',
  });

  brain.deleteConversationItem({ session_id: session.id, item_type: 'turn', item_id: turn.id });
  assert.equal(brain.getConversationProjection(session.id).turns.length, 1);
  assert.equal(brain.getConversationProjection(session.id, { include_deleted: true }).turns[0].deleted, true);
  assert.deepEqual(new Set(brain.listConversationTombstonedSourceMessageIds(session.id)), new Set([
    'delete-user', 'delete-answer',
  ]));
  assert.equal(brain.getConversationProjection(session.id).turns[0].prompt, 'Sensitive follow-up');

  brain.restoreConversationItem({ session_id: session.id, item_type: 'turn', item_id: turn.id });
  const restored = brain.getConversationProjection(session.id);
  assert.equal(restored.turns[0].prompt, 'Sensitive prompt');
  assert.deepEqual(brain.listConversationTombstonedSourceMessageIds(session.id), []);

  brain.deleteConversationItem({ session_id: session.id, item_type: 'attempt', item_id: attempt.id });
  assert.equal(brain.getConversationProjection(session.id).turns[0].attempts.length, 0);
  assert.equal(brain.getConversationProjection(session.id, { include_deleted: true }).turns[0].attempts[0].deleted, true);
});

test('permanent erase redacts one turn and inherited replicas without erasing later turns', () => {
  const session = brain.createConversationSession({ id: 'erase-session' });
  const root = brain.appendConversationTurn({
    id: 'erase-root', session_id: session.id, prompt: 'secret root prompt', source_message_id: 'erase-u1',
  });
  const rootAttempt = brain.appendRunAttempt({
    id: 'erase-a1', session_id: session.id, turn_id: root.id, status: 'failed',
    response: 'secret root answer', error: 'secret failure', source_message_id: 'erase-m1',
    context_messages: [{ role: 'user', content: 'secret context' }],
  });
  const child = brain.appendConversationTurn({
    id: 'erase-child', session_id: session.id, parent_turn_id: root.id,
    prompt: 'secret child prompt', source_message_id: 'erase-u2',
  });
  brain.appendRunAttempt({
    id: 'erase-a2', session_id: session.id, turn_id: child.id, status: 'completed',
    response: 'secret child answer', source_message_id: 'erase-m2',
    context_messages: [
      { role: 'user', content: 'secret root prompt' },
      { role: 'assistant', content: 'secret root answer' },
      { role: 'user', content: 'secret child prompt' },
    ],
    token_source: 'provider', provider_request_ref: 'request-with-erased-content',
  });
  const replica = brain.forkConversationSession({ source_session_id: session.id, through_turn_id: child.id });

  const erased = brain.eraseConversationItem({ session_id: session.id, item_type: 'turn', item_id: root.id });
  assert.deepEqual(new Set(erased.source_message_ids), new Set(['erase-u1', 'erase-m1']));
  assert.deepEqual(new Set(erased.replicas.map((entry) => entry.session_id)), new Set([session.id, replica.id]));
  const rows = brain.getConversationProjection(session.id, { include_deleted: true }).turns;
  assert.deepEqual(rows.map((turn) => turn.id), ['erase-root', 'erase-child']);
  assert.equal(rows[1].parent_turn_id, rows[0].id);
  assert.equal(rows[0].erased, true);
  assert.equal(rows[0].prompt, '[permanently erased]');
  assert.equal(rows[1].erased, false);
  assert.equal(rows[1].prompt, 'secret child prompt');
  assert.ok(rows[0].attempts.every((attempt) => attempt.erased && attempt.response == null && attempt.error == null));
  assert.equal(brain.getConversationProjection(replica.id, { include_deleted: true }).turns[0].erased, true);
  assert.deepEqual(brain.getContextSnapshot(rootAttempt.context_snapshot_id).messages, []);
  const laterAttempt = rows[1].attempts[0];
  const laterSnapshot = brain.getContextSnapshot(laterAttempt.context_snapshot_id);
  assert.deepEqual(laterSnapshot.messages, []);
  assert.equal(laterSnapshot.token_source, 'redacted');
  assert.equal(laterSnapshot.provider_request_ref, null);
  assert.throws(
    () => brain.restoreConversationItem({ session_id: session.id, item_type: 'turn', item_id: root.id }),
    /Permanently erased/,
  );
  const serialized = JSON.stringify({ rows, context: brain.getContextSnapshot(rootAttempt.context_snapshot_id) });
  assert.doesNotMatch(JSON.stringify(rows[0]), /secret/);
  assert.match(serialized, /secret child prompt/);
  assert.deepEqual(new Set(brain.eraseConversationItem({
    session_id: session.id, item_type: 'turn', item_id: root.id,
  }).source_message_ids), new Set(['erase-u1', 'erase-m1']));
});

test('a fork never rematerializes tombstoned turns from the source transcript', () => {
  const session = brain.createConversationSession({ id: 'fork-tombstone-source' });
  const removed = brain.appendConversationTurn({
    session_id: session.id, prompt: 'removed prompt', source_message_id: 'removed-source-message',
  });
  const boundary = brain.appendConversationTurn({
    session_id: session.id, prompt: 'visible prompt', source_message_id: 'visible-source-message',
  });
  brain.deleteConversationItem({ session_id: session.id, item_type: 'turn', item_id: removed.id });

  const child = brain.forkConversationSession({
    source_session_id: session.id,
    through_turn_id: boundary.id,
  });
  const childProjection = brain.getConversationProjection(child.id, { include_deleted: true });

  assert.deepEqual(childProjection.turns.map((turn) => turn.prompt), ['visible prompt']);
  assert.deepEqual(childProjection.turns.map((turn) => turn.turn_seq), [1]);
  assert.equal(childProjection.turns[0].parent_turn_id, null);
});

test('fork is atomic when materialization fails', () => {
  const source = brain.createConversationSession({ id: 'atomic-source' });
  const turn = brain.appendConversationTurn({ session_id: source.id, prompt: 'root' });
  brain.appendRunAttempt({ session_id: source.id, turn_id: turn.id, status: 'completed', response: 'ok' });
  const db = brain.getDb();
  db.exec(`CREATE TRIGGER fail_atomic_fork BEFORE INSERT ON conversation_attempts
    WHEN NEW.session_id <> 'atomic-source' BEGIN SELECT RAISE(ABORT, 'forced fork failure'); END`);
  assert.throws(() => brain.forkConversationSession({
    source_session_id: source.id, through_turn_id: turn.id,
  }), /forced fork failure/);
  db.exec('DROP TRIGGER fail_atomic_fork');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_sessions WHERE parent_session_id = ?").get(source.id).n, 0);
});

test('compaction generations are durable and attempts reference the exact generation', () => {
  const session = brain.createConversationSession({ id: 'generation-session' });
  const turn = brain.appendConversationTurn({ session_id: session.id, prompt: 'compact me' });
  const generation = brain.appendConversationContextGeneration({
    session_id: session.id,
    reason: 'automatic',
    summary: 'Older work summarized',
    messages: [{ role: 'system', content: 'summary' }],
    token_count: 12,
  });
  const attempt = brain.appendRunAttempt({
    session_id: session.id,
    turn_id: turn.id,
    status: 'completed',
    response: 'done',
    context_messages: [{ role: 'system', content: 'summary' }, { role: 'user', content: 'compact me' }],
    context_generation: generation.generation,
    token_source: 'estimated',
    model_registry_id: 'anthropic:opus',
    provider_request_ref: 'request:test',
  });
  assert.equal(generation.generation, 2);
  assert.equal(brain.listConversationContextGenerations(session.id).length, 2);
  const snapshot = brain.getContextSnapshot(attempt.context_snapshot_id);
  assert.equal(snapshot.context_generation, 2);
  assert.equal(snapshot.token_source, 'estimated');
  assert.equal(snapshot.model_registry_id, 'anthropic:opus');
  assert.equal(snapshot.provider_request_ref, null);
});

test('session revert and redo are reversible state transitions', () => {
  const session = brain.createConversationSession({ id: 'revert-session' });
  const first = brain.appendConversationTurn({ session_id: session.id, prompt: 'first' });
  brain.appendConversationTurn({ session_id: session.id, prompt: 'second' });
  const reverted = brain.revertConversationSession({ session_id: session.id, through_turn_id: first.id });
  assert.deepEqual(reverted.turns.map((turn) => turn.prompt), ['first']);
  const restored = brain.restoreConversationSession({ session_id: session.id });
  assert.deepEqual(restored.turns.map((turn) => turn.prompt), ['first', 'second']);
  assert.deepEqual(brain.listConversationActivity(session.id).slice(-2).map((event) => event.event_type), [
    'session_reverted', 'session_restored',
  ]);
});

test('integrity diagnostics report no gaps or duplicate source identities for a healthy session', () => {
  const session = brain.createConversationSession({ id: 'integrity-session' });
  const turn = brain.appendConversationTurn({ session_id: session.id, prompt: 'check', source_message_id: 'integrity-user' });
  brain.appendRunAttempt({
    session_id: session.id, turn_id: turn.id, status: 'completed', response: 'ok',
    source_message_id: 'integrity-assistant', context_messages: [{ role: 'user', content: 'check' }],
  });
  assert.deepEqual(brain.getConversationIntegrity(session.id), {
    session_id: session.id,
    healthy: true,
    event_gaps: [],
    turn_gaps: [],
    duplicate_source_message_ids: [],
    attempts_missing_context: [],
  });
});

test('conversation ledger mutations are blocked by the durable prompt-purge fence', () => {
  const session = brain.createConversationSession({ id: 'purge-fence-session' });
  brain.appendConversationTurn({
    session_id: session.id,
    prompt: 'delete me',
    source_message_id: 'purge-fence-user',
  });
  const closure = brain.resolvePromptFamilyClosure({
    sessionId: session.id,
    sourceMessageId: 'purge-fence-user',
  });
  brain.fencePromptFamily(closure, { expectedGenerations: closure.generations });
  assert.throws(() => brain.appendConversationTurn({
    session_id: session.id,
    prompt: 'stale mutation',
    source_message_id: 'purge-fence-stale',
  }), (error) => error.code === 'conversation_purge_fenced');
  brain.releasePromptFamilyFence(closure);
  assert.equal(brain.appendConversationTurn({
    session_id: session.id,
    prompt: 'fresh mutation',
    source_message_id: 'purge-fence-fresh',
  }).prompt, 'fresh mutation');
});

test('conversation-derived artifact writers commit exact provenance atomically', () => {
  const session = brain.createConversationSession({ id: 'artifact-provenance-session' });
  const turn = brain.appendConversationTurn({
    session_id: session.id,
    prompt: 'source prompt',
    source_message_id: 'artifact-source-user',
  });
  const provenance = {
    sessionId: session.id,
    originTurnId: turn.id,
    sourceMessageId: 'artifact-source-user',
    contentGeneration: 1,
  };
  assert.throws(() => brain.insertShadowResult({
    id: 'shadow-without-provenance', sessionId: session.id, taskType: 'test', prompt: 'derived',
  }), (error) => error.code === 'prompt_provenance_required');
  assert.equal(brain.getDb().prepare("SELECT COUNT(*) n FROM shadow_results WHERE id='shadow-without-provenance'").get().n, 0);

  const memory = brain.insertMemory({
    source: 'manual', source_id: 'artifact-memory-source', memory_type: 'note', content: 'derived memory',
    timestamp: new Date().toISOString(), provenance,
  });
  const knowledge = brain.insertKnowledge({
    category: 'work', subject: 'artifact', predicate: 'has', object: 'provenance',
    source_memory_ids: JSON.stringify([memory.id]),
  });
  const coding = brain.insertCodingSession({
    id: 'artifact-coding', session_id: session.id, prompt: 'derived coding', provenance,
  });
  const shadow = brain.insertShadowResult({
    id: 'artifact-shadow', sessionId: session.id, taskType: 'test', prompt: 'derived shadow', provenance,
  });
  const usage = brain.recordModelUsage({
    id: 'artifact-usage', source: 'test', sessionId: session.id, messageId: 'artifact-source-user',
    modelId: 'test-model', inputTokens: 1, outputTokens: 1, provenance,
  });
  assert.equal(coding, 'artifact-coding');
  assert.equal(shadow, 'artifact-shadow');
  assert.equal(usage.id, 'artifact-usage');
  const linked = brain.getDb().prepare(`SELECT artifact_store,artifact_id
    FROM conversation_artifact_provenance WHERE session_id=? ORDER BY artifact_store,artifact_id`).all(session.id);
  assert.deepEqual(linked, [
    { artifact_store: 'coding_agent_sessions', artifact_id: 'artifact-coding' },
    { artifact_store: 'knowledge', artifact_id: knowledge.id },
    { artifact_store: 'memories', artifact_id: memory.id },
    { artifact_store: 'model_usage_ledger', artifact_id: 'artifact-usage' },
    { artifact_store: 'shadow_results', artifact_id: 'artifact-shadow' },
  ]);
  const closure = brain.resolvePromptFamilyClosure({
    sessionId: session.id,
    sourceMessageId: 'artifact-source-user',
  });
  brain.fencePromptFamily(closure, { expectedGenerations: closure.generations });
  brain.purgePromptFamily(closure, { expectedGenerations: closure.generations });
  assert.equal(brain.verifyPromptFamilyAbsent(closure).absent, true);
  for (const [table, id] of [
    ['coding_agent_sessions', 'artifact-coding'],
    ['knowledge', knowledge.id],
    ['memories', memory.id],
    ['model_usage_ledger', 'artifact-usage'],
    ['shadow_results', 'artifact-shadow'],
  ]) {
    assert.equal(brain.getDb().prepare(`SELECT COUNT(*) n FROM ${table} WHERE id=?`).get(id).n, 0, table);
  }
});

test('discard removes only an unused fork child and preserves the parent', () => {
  const parent = brain.createConversationSession({ id: 'discard-parent' });
  const turn = brain.appendConversationTurn({ session_id: parent.id, prompt: 'root' });
  const child = brain.forkConversationSession({ source_session_id: parent.id, through_turn_id: turn.id });
  assert.deepEqual(brain.discardConversationSession({ session_id: child.id }), { id: child.id, discarded: true });
  assert.equal(brain.getConversationProjection(child.id), null);
  assert.equal(brain.getConversationProjection(parent.id).session.id, parent.id);
  assert.throws(() => brain.discardConversationSession({ session_id: parent.id }), /Only forked child/);

  const activeChild = brain.forkConversationSession({ source_session_id: parent.id, through_turn_id: turn.id });
  brain.appendConversationTurn({
    session_id: activeChild.id,
    parent_turn_id: brain.getConversationProjection(activeChild.id).turns[0].id,
    prompt: 'new prompt without an attempt',
  });
  assert.throws(
    () => brain.discardConversationSession({ session_id: activeChild.id }),
    /Only unused forked child/,
  );
  assert.ok(brain.getConversationProjection(activeChild.id));
});
