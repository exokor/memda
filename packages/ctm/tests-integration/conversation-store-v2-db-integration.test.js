'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../db');
const tempDb = require('../tests/helpers/temp-db');

test('CTM boot owns and exports the minimized v2 conversation store', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-conversation-v2-db-'));
  t.after(() => {
    try { db.closeDb(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  tempDb.cloneDb(dir, { name: "task-manager.db", dbModule: db });

  const tables = new Set(db.getDb()
    .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')")
    .all()
    .map((row) => row.name));
  assert.equal(tables.has('conversation_text_items_v2'), true);
  assert.equal(tables.has('conversation_text_fts_v2'), true);
  assert.equal(tables.has('conversation_turn_index_v2'), true, 'v31 creates the turn index');
  assert.equal(typeof db.commitConversationBatchV2, 'function');
  assert.equal(typeof db.readConversationItemsV2, 'function');
  assert.equal(typeof db.searchConversationItemsV2, 'function');
});

// Conversation-view turn-addressed history: v31 creates conversation_turn_index_v2 and
// backfills every session in one set-based pass. Ordinals are 0-based; the fixture's typed `/compact`
// turn is the 21st turn, ordinal 20 (its loop counter is 0-based).
test('v31 backfill over the 40-turn fixture rebuilds the index the writer maintains (turnCount 40, /compact = ordinal 20, queued-prompt turn has 1 row)', async (t) => {
  const { buildTurnsFixture } = require('../tests/fixtures/conversation-turns-40');
  const turnIndex = require('../lib/conversation-turn-index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-v31-'));
  t.after(() => {
    try { db.closeDb(); } catch { /* expected: fixture may have failed before opening */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const fixture = await buildTurnsFixture({ tmpDir: dir });
  const { sessionId, turnCount } = fixture;
  const raw = fixture.db;
  assert.ok(db._getMigrationLadderInfo().ladderVersions.includes(31), 'v31 is registered in the ladder');
  assert.ok(db._getMigrationLadderInfo().ladderVersions.includes(32), 'v32 (compaction-rule re-derive) is registered');

  const written = turnIndex.selectTurnsAfter(raw, sessionId, null, 1000);
  raw.exec('DELETE FROM conversation_turn_index_v2'); // simulate a pre-v31 store
  const stats = turnIndex.backfillTurnIndex(raw);
  assert.equal(stats.sessions, 1);
  assert.equal(stats.turns, turnCount);
  assert.equal(turnIndex.turnCount(raw, sessionId), 40);
  assert.equal(Number(raw.pragma('foreign_keys', { simple: true })), 1, 'FK enforcement is restored after the FK-OFF transaction');
  assert.deepEqual(turnIndex.selectTurnsAfter(raw, sessionId, null, 1000), written);

  const outline = turnIndex.selectOutline(raw, sessionId);
  assert.equal(outline[20].kind, 'compaction');
  assert.equal(outline.filter((row) => row.kind === 'compaction').length, 1);
  assert.equal(outline[12].kind, 'human', 'a human turn holding an automatic-compaction summary is not a compaction turn');
  assert.equal(turnIndex.turnOrdinal(raw, sessionId, outline[20].turnId), 20);
  const rows = turnIndex.selectTurnsAfter(raw, sessionId, null, 1000);
  assert.equal(rows[7].rowCount, 903);
  assert.equal(rows[30].rowCount, 1, 'the queued-second-prompt turn is prompt-only');
  assert.notEqual(rows[30].promptStableKey, null);

  turnIndex.backfillTurnIndex(raw); // idempotent
  assert.deepEqual(turnIndex.selectTurnsAfter(raw, sessionId, null, 1000), written);
});
