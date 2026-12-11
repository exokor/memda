'use strict';

// Prove a production-shaped OLD database upgrades
// cleanly through the REAL brain.initDb() entrypoint — not a unit-level call into one
// migration step (migration-57-messages-json-heal.test.js already covers that in isolation).
//
// The fixture is built INSIDE this test, never checked in as a binary (CLAUDE.md forbids
// committing .db files): a fresh brain.db is created via the real initDb() (lands at the
// live SCHEMA_VERSION), then surgically rewound to the pre-consolidation, live-fleet shape:
//   - user_version forced back to 56
//   - conversation_context_snapshots.messages_json physically dropped (the exact scrub the
//     retired migration-52 fresh-branch used to perform — see migration-57-messages-json-heal
//     .test.js's header comment; confirmed against a production-shaped brain DB)
//   - representative rows inserted directly via raw SQL in the OLD shape: a few memories,
//     a chat_messages parent_uuid chain (root -> reply -> reply), a conversation
//     session/turn/attempt (with its context snapshot in the messages_json-less shape), and a
//     model_registry row (with its FK'd model_providers row).
//
// Then the fixture is closed and reopened through brain.initDb() — the same call every real
// boot makes — and asserted to land at SCHEMA_VERSION with messages_json restored (default
// '[]'), every seeded row intact (except memories.occurred_at_ms, which migration 89
// deliberately backfills from timestamp), and zero schema invariant issues.
//
// Never touches ~/.memda/data or ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

let brain;
let dataDirForBackups;

test.before(() => {
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  dataDirForBackups = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-fixture-upgrade-datadir-'));
  process.env.MEMDA_DATA_DIR = dataDirForBackups;
  brain = require('../brain.js');
});

test.after(() => {
  delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
  delete process.env.MEMDA_DATA_DIR;
  try { fs.rmSync(dataDirForBackups, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
});

// Fixed ids so the "byte-for-byte intact" assertions below can look each row up by id
// rather than relying on row order (SQLite gives no ordering guarantee without ORDER BY).
const FIXTURE = {
  memoryIds: ['mig-fixture-mem-1', 'mig-fixture-mem-2', 'mig-fixture-mem-3'],
  sessionId: 'mig-fixture-session-1',
  turnId: 'mig-fixture-turn-1',
  attemptId: 'mig-fixture-attempt-1',
  snapshotId: 'mig-fixture-snapshot-1',
  chatRootId: 'mig-fixture-chat-root',
  chatReply1Id: 'mig-fixture-chat-reply-1',
  chatReply2Id: 'mig-fixture-chat-reply-2',
  providerId: 'mig-fixture-provider-1',
  registryId: 'mig-fixture-registry-1',
};

/** Build the pre-consolidation-shaped fixture and return its path (caller owns cleanup). */
function buildOldShapedFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-fixture-upgrade-fixture-'));
  const dbPath = path.join(dir, 'brain.db');

  // 1. A real, fully-migrated DB via the actual entrypoint (lands at the live SCHEMA_VERSION).
  brain.initDb(dbPath);
  brain.closeDb(true);

  // 2. Rewind to the pre-consolidation, live-fleet shape and seed representative rows —
  // all via a raw handle, since the OLD shape (no messages_json) would reject brain.js's
  // current app-layer INSERTs.
  const raw = new Database(dbPath);
  try {
    raw.pragma('foreign_keys = OFF'); // fixture seeding order isn't FK-topological; restored below by initDb anyway
    raw.prepare('ALTER TABLE conversation_context_snapshots DROP COLUMN messages_json').run();
    // Pre-89 memories have no occurred_at_ms: a rewound user_version alone left the column (and
    // its index) in place, which is how createTables() indexing it unguarded would crash-loop a
    // database at v88 without this test noticing.
    raw.exec('DROP INDEX IF EXISTS idx_memories_occurred');
    raw.prepare('ALTER TABLE memories DROP COLUMN occurred_at_ms').run();
    raw.pragma('user_version = 56');

    const now = new Date().toISOString();

    // A few memories.
    const insertMemory = raw.prepare(`
      INSERT INTO memories (id, source, source_id, memory_type, content, importance, timestamp, ingested_at)
      VALUES (?, 'test-fixture', ?, 'fact', ?, 0.7, ?, ?)
    `);
    FIXTURE.memoryIds.forEach((id, i) => insertMemory.run(id, `src-${i}`, `fixture memory content ${i}`, now, now));

    // A chat_messages parent_uuid chain: root -> reply1 -> reply2.
    const insertChat = raw.prepare(`
      INSERT INTO chat_messages (id, role, content, channel, session_id, parent_uuid, session_seq, created_at)
      VALUES (?, ?, ?, 'ctm', ?, ?, ?, ?)
    `);
    insertChat.run(FIXTURE.chatRootId, 'user', 'root message', FIXTURE.sessionId, null, 1, now);
    insertChat.run(FIXTURE.chatReply1Id, 'assistant', 'first reply', FIXTURE.sessionId, FIXTURE.chatRootId, 2, now);
    insertChat.run(FIXTURE.chatReply2Id, 'user', 'second reply', FIXTURE.sessionId, FIXTURE.chatReply1Id, 3, now);

    // A conversation session/turn/attempt, with its context snapshot in the OLD
    // (messages_json-less) shape — exactly what a real pre-migration-57 install has on disk.
    raw.prepare(`
      INSERT INTO conversation_sessions (id, title, created_at, updated_at)
      VALUES (?, 'fixture session', ?, ?)
    `).run(FIXTURE.sessionId, now, now);
    raw.prepare(`
      INSERT INTO conversation_turns (id, session_id, turn_seq, prompt, created_at)
      VALUES (?, ?, 1, 'fixture prompt', ?)
    `).run(FIXTURE.turnId, FIXTURE.sessionId, now);
    raw.prepare(`
      INSERT INTO conversation_context_snapshots (id, session_id, turn_id, attempt_id, token_count, context_window, created_at)
      VALUES (?, ?, ?, ?, 42, 8192, ?)
    `).run(FIXTURE.snapshotId, FIXTURE.sessionId, FIXTURE.turnId, FIXTURE.attemptId, now);
    raw.prepare(`
      INSERT INTO conversation_attempts (id, session_id, turn_id, attempt_no, status, response, context_snapshot_id, created_at, completed_at)
      VALUES (?, ?, ?, 1, 'completed', 'fixture response', ?, ?, ?)
    `).run(FIXTURE.attemptId, FIXTURE.sessionId, FIXTURE.turnId, FIXTURE.snapshotId, now, now);

    // A model_registry row (with its FK'd model_providers row).
    raw.prepare(`
      INSERT INTO model_providers (id, name, type, enabled, created_at, updated_at)
      VALUES (?, 'Fixture Provider', 'anthropic', 1, ?, ?)
    `).run(FIXTURE.providerId, now, now);
    raw.prepare(`
      INSERT INTO model_registry (id, provider_id, model_id, display_name, capabilities, enabled, source, verification_status)
      VALUES (?, ?, 'fixture-model-1', 'Fixture Model', '["chat"]', 1, 'catalog', 'verified')
    `).run(FIXTURE.registryId, FIXTURE.providerId);
  } finally {
    raw.close();
  }
  return { dir, dbPath };
}

function snapshotOldShapedRows(dbPath) {
  const raw = new Database(dbPath, { readonly: true });
  try {
    return {
      memories: FIXTURE.memoryIds.map((id) => raw.prepare('SELECT * FROM memories WHERE id = ?').get(id)),
      chatMessages: [FIXTURE.chatRootId, FIXTURE.chatReply1Id, FIXTURE.chatReply2Id].map(
        (id) => raw.prepare('SELECT id, role, content, session_id, parent_uuid, session_seq FROM chat_messages WHERE id = ?').get(id)
      ),
      session: raw.prepare('SELECT * FROM conversation_sessions WHERE id = ?').get(FIXTURE.sessionId),
      turn: raw.prepare('SELECT * FROM conversation_turns WHERE id = ?').get(FIXTURE.turnId),
      attempt: raw.prepare('SELECT * FROM conversation_attempts WHERE id = ?').get(FIXTURE.attemptId),
      snapshot: raw.prepare(
        'SELECT id, session_id, turn_id, attempt_id, token_count, context_window FROM conversation_context_snapshots WHERE id = ?'
      ).get(FIXTURE.snapshotId),
      registry: raw.prepare('SELECT * FROM model_registry WHERE id = ?').get(FIXTURE.registryId),
      provider: raw.prepare('SELECT * FROM model_providers WHERE id = ?').get(FIXTURE.providerId),
    };
  } finally {
    raw.close();
  }
}

test('a production-shaped old (v56, pre-messages_json) brain DB upgrades cleanly through brain.initDb()', () => {
  const { dir, dbPath } = buildOldShapedFixture();
  try {
    // Sanity: the fixture really is in the old shape before we touch it with the real entrypoint.
    const before = new Database(dbPath, { readonly: true });
    const versionBefore = before.pragma('user_version', { simple: true });
    const hasMessagesJsonBefore = before.prepare("PRAGMA table_info(conversation_context_snapshots)").all()
      .some((r) => r.name === 'messages_json');
    const hasOccurredAtBefore = before.prepare('PRAGMA table_info(memories)').all()
      .some((r) => r.name === 'occurred_at_ms');
    before.close();
    assert.equal(versionBefore, 56, 'fixture sanity: user_version must be rewound to 56');
    assert.equal(hasMessagesJsonBefore, false, 'fixture sanity: messages_json must be genuinely absent');
    assert.equal(hasOccurredAtBefore, false, 'fixture sanity: memories.occurred_at_ms must be genuinely absent');

    const beforeRows = snapshotOldShapedRows(dbPath);
    for (const [name, row] of Object.entries(beforeRows)) {
      assert.ok(row, `fixture sanity: expected a seeded ${name} row before upgrade`);
    }

    // The REAL entrypoint every boot uses — not a direct call into one migration step.
    brain.closeDb();
    brain.initDb(dbPath);

    // 1. user_version == SCHEMA_VERSION (bumped for migration 59 — compare against
    //    the live constant instead of a hardcoded number so this test doesn't need editing
    //    on every future schema bump).
    assert.equal(brain.getDb().pragma('user_version', { simple: true }), brain.SCHEMA_VERSION);

    // 2. messages_json restored with the '[]' default.
    const cols = brain.getDb().prepare("PRAGMA table_info(conversation_context_snapshots)").all();
    const messagesJsonCol = cols.find((c) => c.name === 'messages_json');
    assert.ok(messagesJsonCol, 'messages_json must be restored');
    assert.equal(messagesJsonCol.notnull, 1, "restored column must be NOT NULL");
    assert.equal(messagesJsonCol.dflt_value, "'[]'", "restored column's default must be '[]'");

    // 3. All seeded rows intact — with ONE deliberate exception. `memories.occurred_at_ms`
    //    is a derived column introduced by migration 89, which backfills it from `timestamp`
    //    on pre-existing rows by design (see brain/migrations.js migration 89). Every other
    //    memory column, and every other table, must still survive the upgrade unchanged.
    const afterRows = snapshotOldShapedRows(dbPath);
    for (const [name, beforeRow] of Object.entries(beforeRows)) {
      if (name === 'memories') {
        for (let i = 0; i < beforeRow.length; i += 1) {
          const expected = { ...beforeRow[i] };
          const actual = { ...afterRows.memories[i] };
          delete expected.occurred_at_ms;
          delete actual.occurred_at_ms;
          assert.deepEqual(
            actual,
            expected,
            'memories row must be unchanged apart from the migration-89 occurred_at_ms backfill'
          );
          assert.equal(
            afterRows.memories[i].occurred_at_ms,
            Date.parse(beforeRow[i].timestamp),
            'migration 89 must backfill occurred_at_ms from the row timestamp'
          );
        }
        continue;
      }
      assert.deepEqual(afterRows[name], beforeRow, `${name} row must be byte-for-byte unchanged by the upgrade`);
    }
    // The restored column itself must read back as the seeded default on the pre-existing row
    // (never real content — same invariant as migration 57's own coverage).
    const restoredSnapshot = brain.getDb()
      .prepare('SELECT messages_json FROM conversation_context_snapshots WHERE id = ?')
      .get(FIXTURE.snapshotId);
    assert.equal(restoredSnapshot.messages_json, '[]');

    // 4. findSchemaIssues() == [].
    assert.deepEqual(brain.findSchemaIssues(brain.getDb()), []);
    assert.ok(brain.getDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_memories_occurred'").get(),
      'migration 89 creates the occurred_at_ms index the baseline skipped on the pre-89 table');

    // 5. A run-attempt-style INSERT naming messages_json unconditionally succeeds post-upgrade
    // (the exact write path that used to throw "no such column: messages_json" pre-migration-57).
    const newSession = brain.createConversationSession({ id: 'mig-fixture-post-upgrade-session' });
    const newTurn = brain.appendConversationTurn({ session_id: newSession.id, prompt: 'post-upgrade probe' });
    assert.doesNotThrow(() => {
      brain.getDb().prepare(`
        INSERT INTO conversation_context_snapshots
          (id, session_id, turn_id, attempt_id, messages_json, token_count, context_window, context_generation)
        VALUES ('mig-fixture-post-upgrade-snap', ?, ?, 'mig-fixture-post-upgrade-attempt', '[]', NULL, NULL, 1)
      `).run(newSession.id, newTurn.id);
    });
  } finally {
    try { brain.closeDb(true); } catch { /* expected: best-effort teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
