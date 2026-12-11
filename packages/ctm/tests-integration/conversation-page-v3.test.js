'use strict';

const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const Cursor = require('../lib/conversation-page-cursor');
const { buildConversationPageV3, readConversationV3Diagnostics } = require('../lib/conversation-page-v3');
const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('../lib/conversation-store-v2');
const { createReadPoolClient } = require('../lib/read-pool-client');

// Conversation-view: the legacy `session_message_rows` +
// `conversation_projection_state`/`conversation_reindex_debt` fixture this file used to build
// is retired -- v23 dropped the row table and db.js refuses its DDL, so
// lib/conversation-page-v3.js's buildConversationPageV3 reads v2 (conversation_text_items_v2 +
// conversation_item_placement_v2) unconditionally now (`_state` always calls `_v2State`).
// Rebuilt as a v2 store: 6 items alternating user_prompt(human)/assistant_final -- 3 turns of
// 2 rows each, same shape the legacy 6-row/3-turn fixture had -- keeping the same
// stable_key/order literals ('u0'..'u5', positionKey '0:0000'..'0:0005') so the many
// historyRowUuid-keyed assertions below stay readable against the old expectations.
function fixture() {
  const db = new Database(':memory:');
  ensureConversationStoreV2(db);
  const items = Array.from({ length: 6 }, (_, i) => ({
    stableKey: `u${i}`,
    sessionId: 's1',
    turnId: `u${i - (i % 2)}`,
    kind: i % 2 === 0 ? 'user_prompt' : 'assistant_final',
    provenance: i % 2 === 0 ? 'human' : '',
    text: `message ${i}`,
    provider: 'memda',
    model: null,
    createdAtMs: Date.parse(`2026-08-10T00:00:0${i}.000Z`),
    positionKey: `0:${String(i).padStart(4, '0')}`,
  }));
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: 'memda:s1', provider: 'memda', sourceFingerprint: 'fixture-s1',
      byteOffset: 6, sourceSize: 6, parserVersion: 1,
    },
    nowMs: 6_000,
  });
  return db;
}

// A session whose only content is the two 'prompt-1'/'answer-1' items (distinct from
// fixture()'s six 'u0'..'u5' items) -- a fresh v2 store, standing in for what used to be
// "a legacy session migrated to text-only v2 with the legacy rows purged".
function migratedV2Fixture() {
  const db = new Database(':memory:');
  ensureConversationStoreV2(db);
  commitConversationBatchV2(db, {
    items: [
      {
        stableKey: 'prompt-1', sessionId: 's1', turnId: 'turn-1', kind: 'user_prompt', provenance: 'human',
        text: 'Inspect storage.', provider: 'codex', model: null, createdAtMs: 1_000,
        positionKey: '0001',
      },
      {
        stableKey: 'answer-1', sessionId: 's1', turnId: 'turn-1', kind: 'assistant_final',
        text: 'Storage inspected.', provider: 'codex', model: 'gpt-test', createdAtMs: 2_000,
        positionKey: '0002',
      },
    ],
    cursor: {
      sourceId: 'codex:s1', provider: 'codex', sourceFingerprint: 'fixture',
      byteOffset: 2, sourceSize: 2, parserVersion: 1,
    },
    nowMs: 2_000,
  });
  return db;
}

test('v3 page, proof, and HWM are built from one durable keyset snapshot', () => {
  const db = fixture();
  const timing = {};
  const body = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'messages', limit: 3, timing,
  });
  assert.equal(body.contractVersion, 3);
  assert.deepEqual(body.records.map((row) => row.historyRowUuid), ['u3', 'u4', 'u5']);
  // v2's timeline id is always the 'text-v2-v3' form now; contentEpoch
  // is the outbox's max event_id (6 'new' events for 6 committed items) and rangeEpoch is 0
  // (no 'placement'/'deleted' outbox events -- this fixture never moves/hides a row).
  assert.deepEqual(body.timeline, {
    id: 'session:s1:text-v2-v3', contentEpoch: 6, rangeEpoch: 0,
  });
  assert.equal(body.rowHwm.durableRowCount, 6);
  assert.equal(body.page.sourceRowCount, 3);
  assert.equal(body.page.coveredSourceRowCount, 3);
  assert.equal(body.page.excludedSourceRowCount, 0);
  assert.equal(body.page.residualSourceRowCount, 0);
  assert.equal(body.page.visibleRecordCount, 3);
  assert.equal(body.page.proofVersion, 1);
  assert.equal(body.result.status, 'ready');
  assert.ok(body.page.olderCursor);
  assert.ok(Number.isFinite(timing.queryMs) && timing.queryMs >= 0);
  assert.ok(Number.isFinite(timing.renderMs) && timing.renderMs >= 0);
  assert.ok(Number.isFinite(timing.workerMs) && timing.workerMs >= timing.queryMs);
  assert.equal(JSON.stringify(body).includes('queryMs'), false,
    'diagnostic timings stay out of the conversation payload');
  db.close();
});

test('v3 reads a migrated text-only session after legacy rows and projection state are purged', () => {
  const db = migratedV2Fixture();

  const body = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'messages', limit: 20,
  });

  assert.equal(body.result.status, 'ready');
  assert.equal(body.timeline.id, 'session:s1:text-v2-v3');
  assert.deepEqual(body.records.map((row) => [row.role, row.text]), [
    ['user', 'Inspect storage.'],
    ['assistant', 'Storage inspected.'],
  ]);
  assert.deepEqual(body.records.map((row) => row.historyRowUuid), ['prompt-1', 'answer-1']);
  assert.equal(body.rowHwm.durableRowCount, 2);
  assert.equal(body.rowHwm.indexSpace, 'global-item-id');
  assert.equal(body.page.coveredSourceRowCount, 2);
  assert.equal(body.page.excludedSourceRowCount, 0);
  assert.equal(body.page.residualSourceRowCount, 0);
  assert.equal(body.page.proofVersion, 1);
  const diagnostics = readConversationV3Diagnostics(db, 's1');
  assert.equal(diagnostics.timelineId, 'session:s1:text-v2-v3');
  assert.equal(diagnostics.migration.ready, true);
  assert.equal(diagnostics.durableRowCount, 2);
  assert.equal(diagnostics.bounds.lower.rowUuid, 'prompt-1');
  assert.equal(diagnostics.bounds.upper.rowUuid, 'answer-1');
  const outboxPlan = db.prepare(`EXPLAIN QUERY PLAN SELECT MAX(event_id)
    FROM conversation_projection_outbox_v2 WHERE session_id=?`).all('s1')
    .map((row) => row.detail).join('\n');
  assert.match(outboxPlan, /conversation_projection_outbox_v2_session_event/);
  db.close();
});

// contentEpoch is the v2 outbox's max event_id and rangeEpoch is the
// max event_id among its 'placement'/'deleted' events (see lib/conversation-page-v3.js
// _v2State) -- a pure append (one more 'new' event) bumps contentEpoch only; a tombstone
// (an item dropped from a snapshotComplete:true commit, 'deleted' change_kind) bumps
// rangeEpoch, which is exactly what invalidates a bound cursor.
test('v3 keyset cursor survives a pure tail append and invalidates on range epoch change', () => {
  const db = fixture();
  const first = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'messages', limit: 3,
  });
  const older = first.page.olderCursor;
  commitConversationBatchV2(db, {
    items: [{
      stableKey: 'u6', sessionId: 's1', turnId: 'u6', kind: 'assistant_progress', provenance: '',
      text: 'append', provider: 'memda', model: null, createdAtMs: 6_000, positionKey: '0:0006',
    }],
    cursor: {
      sourceId: 'memda:s1', provider: 'memda', sourceFingerprint: 'fixture-s1',
      byteOffset: 7, sourceSize: 7, parserVersion: 1,
    },
    nowMs: 7_000,
  });
  const replay = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'messages', limit: 3,
    direction: 'older', cursor: older,
  });
  assert.equal(replay.result.status, 'ready');
  assert.deepEqual(replay.records.map((row) => row.historyRowUuid), ['u0', 'u1', 'u2']);
  assert.equal(replay.timeline.contentEpoch, 7, 'one more "new" outbox event (the tail append)');
  assert.equal(replay.timeline.rangeEpoch, 0, 'a pure append never touches placement/deleted events');

  // Drop 'u6' from a snapshotComplete:true commit -- it tombstones (visible:0, 'deleted' outbox
  // event), which is the ONLY thing that moves rangeEpoch.
  commitConversationBatchV2(db, {
    items: Array.from({ length: 6 }, (_, i) => ({
      stableKey: `u${i}`, sessionId: 's1', turnId: `u${i - (i % 2)}`,
      kind: i % 2 === 0 ? 'user_prompt' : 'assistant_final',
      provenance: i % 2 === 0 ? 'human' : '',
      text: `message ${i}`, provider: 'memda', model: null,
      createdAtMs: Date.parse(`2026-08-10T00:00:0${i}.000Z`), positionKey: `0:${String(i).padStart(4, '0')}`,
    })),
    cursor: {
      sourceId: 'memda:s1', provider: 'memda', sourceFingerprint: 'fixture-s1',
      byteOffset: 8, sourceSize: 8, parserVersion: 1,
    },
    snapshotComplete: true,
    snapshotSessionId: 's1',
    nowMs: 8_000,
  });
  const invalid = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'messages', limit: 3,
    direction: 'older', cursor: older,
  });
  assert.equal(invalid.result.status, 'range-invalidated');
  assert.equal(invalid.result.reason, 'rangeEpoch');
  assert.deepEqual(invalid.records, []);
  db.close();
});

test('v3 identity and cursors bind to the canonical row lineage, not a request alias', () => {
  const db = fixture();
  const body = buildConversationPageV3(db, {
    sessionId: 'request-alias', rowSourceId: 's1', mode: 'messages', limit: 3,
  });
  assert.equal(body.timeline.id, 'session:s1:text-v2-v3');
  assert.equal(body.requestedSessionId, 'request-alias');
  assert.equal(body.rowSourceId, 's1');
  assert.ok(Cursor.decodeConversationPageCursorV3(body.page.olderCursor, {
    sessionId: 's1', timelineId: body.timeline.id, rangeEpoch: 0,
    mode: 'messages', direction: 'older',
  }));
  db.close();
});

// Conversation-view: the legacy `conversation_projection_state.order_key_state`/
// `conversation_reindex_debt` "row-key migration in progress" concept this pinned is retired --
// _v2State (lib/conversation-page-v3.js) always reports orderKeyState:'complete' and
// ready:true; v2 sessions have no order-key migration to be mid-upgrade in. See the
// analogous retirement in tests/memda-projection-snapshot-truth.test.js for the sibling
// manifest-revalidation machinery.
// The empty legacy-debt placeholder is retired; the migrated-v2 reader and
// diagnostics tests above/below assert the supported readiness contract.

test('v3 physical row budget returns an exact residual continuation, never a silent slice', () => {
  const db = fixture();
  const body = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'turns', limit: 5, maxSourceRows: 2,
  });
  assert.equal(body.page.sourceRowCount, 3);
  assert.equal(body.page.coveredSourceRowCount, 2);
  assert.equal(body.page.residualSourceRowCount, 1);
  assert.equal(body.records.length, 2);
  assert.ok(body.page.residualCursor);
  const decoded = Cursor.decodeConversationPageCursorV3(body.page.residualCursor, {
    sessionId: 's1', timelineId: body.timeline.id, rangeEpoch: 0,
    mode: 'turns', direction: 'older',
  });
  assert.equal(decoded.edge.rowUuid, 'u4');
  assert.equal(decoded.turnContinuation.partial, true);
  const second = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'turns', direction: 'older',
    cursor: body.page.residualCursor, limit: 5, maxSourceRows: 2,
  });
  const third = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'turns', direction: 'older',
    cursor: second.page.residualCursor, limit: 5, maxSourceRows: 2,
  });
  assert.deepEqual([...third.records, ...second.records, ...body.records]
    .map((record) => record.historyRowUuid), ['u0', 'u1', 'u2', 'u3', 'u4', 'u5']);
  assert.equal(third.page.residualSourceRowCount, 0);
  db.close();
});

test('one 250-row turn crosses the 200-row source budget without omission or duplication', () => {
  const db = new Database(':memory:');
  ensureConversationStoreV2(db);
  const items = Array.from({ length: 250 }, (_, index) => ({
    stableKey: `oversized-${index}`,
    sessionId: 's1',
    turnId: 'oversized-0',
    kind: index === 0 ? 'user_prompt' : 'assistant_progress',
    provenance: index === 0 ? 'human' : '',
    text: `oversized row ${index}`,
    provider: 'memda',
    model: null,
    createdAtMs: index,
    positionKey: `0:${String(index).padStart(4, '0')}`,
  }));
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: 'memda:s1', provider: 'memda', sourceFingerprint: 'oversized-s1',
      byteOffset: 250, sourceSize: 250, parserVersion: 1,
    },
    nowMs: 250,
  });

  const newest = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'turns', limit: 1, maxSourceRows: 200,
  });
  assert.equal(newest.records.length, 200);
  assert.equal(newest.page.residualSourceRowCount, 1);
  assert.ok(newest.page.residualCursor);
  const older = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'turns', direction: 'older',
    cursor: newest.page.residualCursor, limit: 1, maxSourceRows: 200,
  });
  const uuids = [...older.records, ...newest.records].map(record => record.historyRowUuid);
  assert.equal(uuids.length, 250);
  assert.equal(new Set(uuids).size, 250);
  assert.deepEqual(uuids, Array.from({ length: 250 }, (_, index) => `oversized-${index}`));
  assert.equal(older.page.residualSourceRowCount, 0);
  db.close();
});

test('v3 turn limit counts semantic turns independently from the physical row budget', () => {
  const db = new Database(':memory:');
  ensureConversationStoreV2(db);
  const items = [];
  for (let turn = 0; turn < 10; turn += 1) {
    for (let row = 0; row < 3; row += 1) {
      const index = (turn * 3) + row;
      items.push({
        stableKey: `t${turn}-r${row}`,
        sessionId: 's1',
        turnId: `t${turn}-r0`,
        kind: row === 0 ? 'user_prompt' : 'assistant_progress',
        provenance: row === 0 ? 'human' : '',
        text: `turn ${turn} row ${row}`,
        provider: 'memda',
        model: null,
        createdAtMs: index,
        positionKey: `0:${String(index).padStart(4, '0')}`,
      });
    }
  }
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: 'memda:s1', provider: 'memda', sourceFingerprint: 'turns-s1',
      byteOffset: 30, sourceSize: 30, parserVersion: 1,
    },
    nowMs: 30,
  });
  const body = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'turns', limit: 3, maxSourceRows: 200,
  });
  assert.deepEqual(body.records.map((record) => record.historyRowUuid), [
    't7-r0', 't7-r1', 't7-r2', 't8-r0', 't8-r1', 't8-r2', 't9-r0', 't9-r1', 't9-r2',
  ]);
  assert.equal(body.page.coveredSourceRowCount, 9);
  assert.equal(body.page.residualSourceRowCount, 0);
  assert.equal(body.page.hasOlder, true);
  db.close();
});

test('v3 byte bounding removes the older edge and exposes its exact continuation', () => {
  const db = fixture();
  db.prepare("UPDATE conversation_text_items_v2 SET text=? WHERE session_id='s1'").run('x'.repeat(900));
  const body = buildConversationPageV3(db, {
    sessionId: 's1', rowSourceId: 's1', mode: 'messages', limit: 3, maxBytes: 1500,
  });
  assert.deepEqual(body.records.map((record) => record.historyRowUuid), ['u5']);
  assert.equal(body.page.residualSourceRowCount, 2);
  const continuation = Cursor.decodeConversationPageCursorV3(body.page.residualCursor, {
    sessionId: 's1', timelineId: body.timeline.id, rangeEpoch: 0,
    mode: 'messages', direction: 'older',
  });
  assert.equal(continuation.edge.rowUuid, 'u5');
  db.close();
});

test('read-pool worker returns v3 bytes and status metadata from the same snapshot', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-conversation-v3-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const memory = fixture();
  await memory.backup(dbPath);
  memory.close();
  const pool = createReadPoolClient({ size: 1 });
  await pool.start();
  t.after(async () => {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const result = await pool.request('buildSessionMessagesPageResponseFromRows', {
    contractVersion: 3, dbPath, sessionId: 's1', rowSourceId: 's1',
    mode: 'messages', direction: 'range', limit: 3, exclusionRows: [],
  });
  assert.ok(Buffer.isBuffer(result.__resultBuffer));
  assert.equal(result.__resultMetadata.status, 'ready');
  assert.equal(result.__resultMetadata.rangeMetrics.proofValid, true);
  assert.equal(result.__resultMetadata.rangeMetrics.sourceRowCount, 3);
  assert.equal(result.__resultMetadata.rangeMetrics.visibleRecordCount, 3);
  assert.equal(result.__resultMetadata.rangeMetrics.missingRowUuidCount, 0);
  assert.ok(Number.isFinite(result.__resultMetadata.rangeMetrics.queryMs));
  assert.ok(Number.isFinite(result.__resultMetadata.rangeMetrics.renderMs));
  assert.ok(Number.isFinite(result.__resultMetadata.rangeMetrics.workerMs));
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));
  assert.equal(body.contractVersion, 3);
  assert.deepEqual(body.records.map((row) => row.recordKey), ['row:u3', 'row:u4', 'row:u5']);
  assert.equal(body.page.coveredSourceRowCount, 3);
});

test('read-pool worker accepts sparse v2 item ids without reporting an HWM mismatch', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-conversation-v3-v2-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const memory = migratedV2Fixture();
  await memory.backup(dbPath);
  memory.close();
  const pool = createReadPoolClient({ size: 1 });
  await pool.start();
  t.after(async () => {
    await pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const result = await pool.request('buildSessionMessagesPageResponseFromRows', {
    contractVersion: 3, dbPath, sessionId: 's1', rowSourceId: 's1',
    mode: 'turns', direction: 'range', limit: 50, exclusionRows: [],
  });
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));
  assert.equal(result.__resultMetadata.status, 'ready');
  assert.equal(result.__resultMetadata.rangeMetrics.snapshotHwmMismatchCount, 0);
  assert.equal(body.timeline.id, 'session:s1:text-v2-v3');
  assert.equal(body.rowHwm.indexSpace, 'global-item-id');
  assert.deepEqual(body.records.map((row) => row.recordKey), [
    'row:prompt-1', 'row:answer-1',
  ]);
});

test('v3 diagnostics expose range integrity metadata without transcript content', () => {
  const db = fixture();
  const diagnostics = readConversationV3Diagnostics(db, 's1');
  assert.equal(diagnostics.timelineId, 'session:s1:text-v2-v3');
  assert.equal(diagnostics.contentEpoch, 6);
  assert.equal(diagnostics.rangeEpoch, 0);
  assert.equal(diagnostics.migration.ready, true);
  assert.deepEqual(diagnostics.migrationMetrics.conversation_v3_migration_debt_sessions, {});
  assert.equal(diagnostics.migrationMetrics.conversation_v3_migration_oldest_debt_age_ms, 0);
  assert.equal(diagnostics.bounds.lower.rowUuid, 'u0');
  assert.equal(diagnostics.bounds.lower.orderKey, '0:0000');
  const serialized = JSON.stringify(diagnostics);
  assert.doesNotMatch(serialized, /message 0|message 5/);
  assert.doesNotMatch(serialized, /\"text\"|source_path|image/i);
  db.close();
});

// Conversation-view: a page record's index must name a position in
// THIS session. `i.item_id AS message_index` published the store's database-wide
// primary key, so two sessions written interleaved handed out indexes from one
// global sequence and no consumer could resolve a record back to a position.
test('v2 page records carry a session-relative ordinal, not the global item id', () => {
  const db = new Database(':memory:');
  try {
    ensureConversationStoreV2(db);
    // Interleaved: s-other's rows take item_ids in between s-mine's, so a
    // global item_id and a session ordinal can never be mistaken for each other.
    const items = [];
    for (let i = 0; i < 4; i += 1) {
      for (const sessionId of ['s-mine', 's-other']) {
        items.push({
          stableKey: `${sessionId}-${i}`,
          sessionId,
          turnId: `${sessionId}-t${i - (i % 2)}`,
          kind: i % 2 === 0 ? 'user_prompt' : 'assistant_final',
          provenance: i % 2 === 0 ? 'human' : '',
          text: `${sessionId} message ${i}`,
          provider: 'memda',
          model: null,
          createdAtMs: Date.parse('2026-08-10T00:00:00.000Z') + i * 1000,
          positionKey: `0:${String(i).padStart(4, '0')}`,
        });
      }
    }
    for (const item of items) {
      commitConversationBatchV2(db, {
        items: [item],
        cursor: {
          sourceId: `memda:${item.sessionId}`, provider: 'memda',
          sourceFingerprint: `fx-${item.sessionId}`, byteOffset: 8, sourceSize: 8, parserVersion: 1,
        },
        nowMs: 9_000,
      });
    }

    const envelope = buildConversationPageV3(db, {
      sessionId: 's-mine', rowSourceId: 's-mine', mode: 'messages', limit: 50,
    });
    const indexes = envelope.records.map((record) => record.messageIndex);
    assert.deepEqual(indexes, [0, 1, 2, 3], 'the ordinal is this session\'s, dense from 0');
    assert.deepEqual(envelope.records.map((record) => record.historyIndex), indexes);
    const itemIds = db.prepare(
      "SELECT item_id FROM conversation_text_items_v2 WHERE session_id='s-mine' ORDER BY item_id",
    ).all().map((row) => Number(row.item_id));
    assert.notDeepEqual(itemIds, indexes, 'fixture must actually interleave, or this proves nothing');
    assert.equal(envelope.page.lowerBound.messageIndex, 0);
    assert.equal(envelope.page.upperBound.messageIndex, 3);
  } finally {
    db.close();
  }
});

// The ordinal is "how many rows are on one side of this row", so
// the only thing that can be bounded is WHICH side gets counted and HOW OFTEN.
// The contract: exactly ONE count per page, none per row, none per boundary --
// and on the newest page (the default fetch) it counts the TAIL, not the ~whole
// session, which is what made a deep page O(session) per request.
test('a v2 page costs exactly one ordinal count, and the boundaries cost none', () => {
  const db = new Database(':memory:');
  try {
    ensureConversationStoreV2(db);
    const items = Array.from({ length: 40 }, (_, i) => ({
      stableKey: `ord-${String(i).padStart(3, '0')}`,
      sessionId: 's-ord',
      turnId: `t${i - (i % 2)}`,
      kind: i % 2 === 0 ? 'user_prompt' : 'assistant_final',
      provenance: i % 2 === 0 ? 'human' : '',
      text: `ordinal message ${i}`,
      provider: 'memda',
      model: null,
      createdAtMs: Date.parse('2026-08-10T00:00:00.000Z') + i * 1000,
      positionKey: `0:${String(i).padStart(4, '0')}`,
    }));
    commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: 'memda:s-ord', provider: 'memda', sourceFingerprint: 'fx-ord',
        byteOffset: 40, sourceSize: 40, parserVersion: 1,
      },
      nowMs: 40_000,
    });

    const counts = [];
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (/COUNT\(\*\)\s+AS n/i.test(String(sql))) counts.push(String(sql).replace(/\s+/g, ' ').trim());
      return realPrepare(sql);
    };

    const envelope = buildConversationPageV3(db, {
      sessionId: 's-ord', rowSourceId: 's-ord', mode: 'messages', limit: 10,
    });
    const pageCounts = counts.filter((sql) => /conversation_item_placement_v2/i.test(sql));
    assert.equal(pageCounts.length, 1, `one ordinal count per page, got ${pageCounts.length}`);
    assert.match(pageCounts[0], /position_key > \?/,
      'the newest page must count the TAIL, not every preceding row in the session');
    // Still the right answer: the newest 10 of 40 rows are ordinals 30..39.
    assert.deepEqual(envelope.records.map((record) => record.messageIndex),
      [30, 31, 32, 33, 34, 35, 36, 37, 38, 39]);

    counts.length = 0;
    const diagnostics = readConversationV3Diagnostics(db, 's-ord');
    assert.deepEqual(counts.filter((sql) => /position_key [<>]/i.test(sql)), [],
      'a boundary is ordinal 0 or durableRowCount-1 by definition -- it must not count');
    assert.equal(diagnostics.bounds.lower.messageIndex, 0);
    assert.equal(diagnostics.bounds.upper.messageIndex, 39);
  } finally {
    db.close();
  }
});

// The session's timeline is ONE population: a placement row
// joined to its items row, both visible -- the same join `_v2State`,
// `_sourceRows`, and `_boundaryRow` already use. A placement row can outlive
// its item (v25's migration ladder runs with `foreign_keys=OFF`; a crash
// mid-migration can leave one side written without the other), and before
// this fix `_countPlacementsAfter`/`_countPlacementsBefore` counted
// `conversation_item_placement_v2` ALONE -- an orphan placement row (no
// matching item) inflated that count, and every ordinal on the far side of it
// drifted by one. Plant exactly that orphan and prove ordinals across an
// `older` page boundary still land on the row's true 0-based position.
test('an orphan placement row (no matching item) does not drift page ordinals', () => {
  const db = new Database(':memory:');
  try {
    ensureConversationStoreV2(db);
    const items = Array.from({ length: 6 }, (_, i) => ({
      stableKey: `u${i}`,
      sessionId: 's-orphan',
      turnId: `u${i}`,
      kind: i % 2 === 0 ? 'user_prompt' : 'assistant_final',
      provenance: i % 2 === 0 ? 'human' : '',
      text: `message ${i}`,
      provider: 'memda',
      model: null,
      createdAtMs: Date.parse('2026-08-10T00:00:00.000Z') + i * 1000,
      positionKey: `0:${String(i).padStart(4, '0')}`,
    }));
    commitConversationBatchV2(db, {
      items,
      cursor: {
        sourceId: 'memda:s-orphan', provider: 'memda', sourceFingerprint: 'fx-orphan',
        byteOffset: 6, sourceSize: 6, parserVersion: 1,
      },
      nowMs: 9_000,
    });

    // A placement row between u3 and u4 (lexicographically -- '0:0003' <
    // '0:00035' < '0:0004') that never got an items row. Only reachable with
    // foreign_keys OFF, exactly the window v25's migration ladder runs in.
    db.pragma('foreign_keys = OFF');
    db.exec(`INSERT INTO conversation_item_placement_v2 (session_id, stable_key, position_key, visible)
      VALUES ('s-orphan', 'orphan-mid', '0:00035', 1)`);
    db.pragma('foreign_keys = ON');

    const page1 = buildConversationPageV3(db, {
      sessionId: 's-orphan', rowSourceId: 's-orphan', mode: 'messages', limit: 2,
    });
    assert.deepEqual(page1.records.map((r) => r.historyRowUuid), ['u4', 'u5']);
    assert.deepEqual(page1.records.map((r) => r.messageIndex), [4, 5],
      'the orphan placement is not in the session -- it must not appear in durableRowCount either');
    assert.equal(page1.rowHwm.durableRowCount, 6);

    const page2 = buildConversationPageV3(db, {
      sessionId: 's-orphan', rowSourceId: 's-orphan', mode: 'messages', limit: 2,
      direction: 'older', cursor: page1.page.olderCursor,
    });
    assert.deepEqual(page2.records.map((r) => r.historyRowUuid), ['u2', 'u3']);
    assert.deepEqual(page2.records.map((r) => r.messageIndex), [2, 3],
      'an orphan placement row crossed by the "after" count must not shift this page\'s ordinals');
  } finally {
    db.close();
  }
});

// ===========================================================================
// Optional persisted-namespace observation
//
// NOTE: TESTS-FIRST. lib/conversation-page-v3.js has no namespace observation at this base, so
// every identity/parity assertion below is expected RED until the producer lands. The fixtures are
// real: a real v36 migration, a real writer commit on a local WAL file and a real read-only reader.
// An absent/invalid third context is asserted to keep the EXACT old body, so the same suite is also
// the compatibility control for the added field.
// ===========================================================================

const { migrateToV36: h1bV3MigrateToV36 } = require('../lib/migrations/v36-conversation-projection-deletes');

const H1B_V3_PROOF_KEYS_FOR_TEST = [
  'version', 'serverBootId', 'storeEpoch', 'canonicalSessionId',
  'view', 'population', 'historyLifetimeId', 'orderingRevision',
];
const H1B_V3_OBSERVATION_FIELDS_FOR_TEST = [
  'historyViewProof', 'historyViewProofError', 'resumeHistoryViewProof', 'resumeHistoryViewProofError',
];
// The twenty rangeMetrics keys the v3 worker branch already emits (workers/read-pool-worker.js).
const H1B_V3_RANGE_METRIC_KEYS_FOR_TEST = [
  'sessionId', 'status', 'contentEpoch', 'rangeEpoch', 'sourceRowCount', 'visibleRecordCount',
  'bytes', 'latencyMs', 'workerMs', 'queryMs', 'renderMs', 'proofValid', 'proofCause',
  'missingRowUuidCount', 'summarySpanCollisionCount', 'snapshotHwmMismatchCount',
  'lowerBound', 'upperBound', 'gapCount', 'gaps',
];
const H1B_V3_BOOT_A_FOR_TEST = '11111111-1111-4111-8111-111111111111';
const H1B_V3_BOOT_B_FOR_TEST = '22222222-2222-4222-8222-222222222222';
// A stable selected namespace: two human prompts, each with its assistant-final answer, written by
// ONE real commit so the session's history lifetime and revision are born by production code.
const H1B_V3_ROWS_FOR_TEST = [
  { stableKey: 'prompt-1', turnId: 'turn-one', kind: 'user_prompt', provenance: 'human', text: 'Synthetic v3 prompt one.', positionKey: '0:0000' },
  { stableKey: 'answer-1', turnId: 'turn-one', kind: 'assistant_final', provenance: '', text: 'Synthetic v3 answer one.', positionKey: '0:0001' },
  { stableKey: 'prompt-2', turnId: 'turn-two', kind: 'user_prompt', provenance: 'human', text: 'Synthetic v3 prompt two.', positionKey: '0:0002' },
  { stableKey: 'answer-2', turnId: 'turn-two', kind: 'assistant_final', provenance: '', text: 'Synthetic v3 answer two.', positionKey: '0:0003' },
];
// A REAL range-epoch-changing commit: the last row MOVES position (a 'placement' outbox event,
// not a pure append). Every other field -- content, kind, provenance and created_at_ms -- stays
// byte-identical, so the ONLY outbox change this batch records is the placement itself.
const H1B_V3_REKEYED_ROWS_FOR_TEST = H1B_V3_ROWS_FOR_TEST.map((row, index) => (
  index === 3 ? { ...row, positionKey: '0:0009' } : row
));

// ONE test-owned off-thread lifecycle for the read-pool clients that read the native worlds below.
// It is created by the caller BEFORE either world exists and handed to BOTH worlds, so the owners
// are shared, explicit and never depended on hook ordering. `pools` and `workerExits` are RETAINED
// for the whole test (never drained before a physical exit), and `closePromise` memoizes the ONE
// shared close so repeated callers observe the same outcome instead of a second, weaker one.
function h1bV3PoolLifecycleForTest() {
  return { pools: [], workerExits: [], startupUncertain: false, closePromise: null };
}

// The shared close: every pool.close() is awaited INDEPENDENTLY (client close alone is not exit
// proof), then every real native worker 'exit' captured at spawn is awaited, then acquisition
// uncertainty is reported. Any failure rejects, so every world cleanup that awaits this promise
// records it and keeps its own root.
function h1bV3ClosePoolLifecycleForTest(lifecycle) {
  if (lifecycle.closePromise) return lifecycle.closePromise;
  lifecycle.closePromise = (async () => {
    const errors = [];
    if (lifecycle.startupUncertain) {
      errors.push(new Error('v3 read-pool lifecycle: worker acquisition or exit capture is uncertain'));
    }
    for (const pool of lifecycle.pools) {
      try { await pool.close(); } catch (error) { errors.push(error); }
    }
    const settled = await Promise.allSettled(lifecycle.workerExits);
    for (const entry of settled) {
      if (entry.status === 'rejected') errors.push(entry.reason);
    }
    if (errors.length) throw new AggregateError(errors, 'shared v3 read-pool lifecycle cleanup failed');
  })();
  return lifecycle.closePromise;
}

// Register the REAL native worker exit immediately after a successful start and BEFORE any request
// is sent, so the shared close always has a physical exit oracle instead of an empty list.
function h1bV3CaptureWorkerExitForTest(lifecycle, pool) {
  const worker = pool?._workers?.[0]?.worker;
  if (!worker || !(Number(worker.threadId) > 0)) {
    throw new Error('a started v3 read-pool client did not expose a real native worker thread');
  }
  const exit = require('node:events').once(worker, 'exit');
  // An 'error' before cleanup attaches its handler would otherwise surface as an unhandled rejection.
  // The catch below marks THIS SAME promise object as handled; the derived promise it returns is
  // discarded, so the ORIGINAL rejection is retained on `exit` and the shared lifecycle close still
  // observes and aggregates it through `Promise.allSettled(lifecycle.workerExits)` -- nothing is
  // swallowed, and the promise stored below is the original one, not a fulfilled catch().
  exit.catch(() => {});
  lifecycle.workerExits.push(exit);
  return worker;
}

// A real native v3 world on a local WAL file. The caller-visible lifecycle object and its cleanup
// are registered BEFORE the directory, the writer or the reader exists; each handle is assigned the
// moment it is acquired, and the synthetic root is only removed after every owned handle has been
// OBSERVED closed (a failed/unknown acquisition keeps the root).
//
// `poolLifecycle` is the SHARED off-thread lifecycle above (null for the direct cases, which own no
// pool). Its memoized close is awaited BEFORE this world's native reader/writer and root, and a
// rejection is recorded here -- so a failed close keeps BOTH worlds' roots instead of letting the
// second cleanup remove one.
function h1bV3WorldForTest(t, name, {
  rows = H1B_V3_ROWS_FOR_TEST, sessionId = `v3-ns-${name}-session`, migrate = true, poolLifecycle = null,
} = {}) {
  const resources = {
    dir: '',
    writer: null,
    reader: null,
    writerAcquisitionUncertain: false,
    readerAcquisitionUncertain: false,
  };
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    const errors = [];
    // Dependent off-thread owners first: the ONE shared close resolves only after every client and
    // every captured real worker exit settled, and its rejection is recorded (root retained).
    if (poolLifecycle) {
      try { await h1bV3ClosePoolLifecycleForTest(poolLifecycle); } catch (error) { errors.push(error); }
    }
    if (resources.reader) {
      try {
        resources.reader.close();
        if (resources.reader.open) errors.push(new Error('the v3 native world reader is still open after close()'));
        else resources.reader = null;
      } catch (error) { errors.push(error); }
    }
    if (resources.writer) {
      try {
        resources.writer.close();
        if (resources.writer.open) errors.push(new Error('the v3 native world writer is still open after close()'));
        else resources.writer = null;
      } catch (error) { errors.push(error); }
    }
    if (resources.readerAcquisitionUncertain) {
      errors.push(new Error('preserving the v3 native world root: reader acquisition ownership is unknown'));
    }
    if (resources.writerAcquisitionUncertain) {
      errors.push(new Error('preserving the v3 native world root: writer acquisition ownership is unknown'));
    }
    if (resources.dir && errors.length === 0 && resources.reader === null && resources.writer === null) {
      try { fs.rmSync(resources.dir, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    } else if (resources.dir) {
      errors.push(new Error('preserving the v3 native world root: an owned reader or writer did not close cleanly'));
    }
    if (errors.length) throw new AggregateError(errors, `v3 native world ${name} cleanup failed`);
    cleaned = true;
  };
  // Registered before every acquisition below.
  t.after(cleanup);

  resources.dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-v3-ns-${name}-`));
  const dbPath = path.join(resources.dir, 'task-manager.db');
  resources.writerAcquisitionUncertain = true;
  const writer = new Database(dbPath);
  resources.writer = writer;
  writer.pragma('journal_mode = WAL');
  ensureConversationStoreV2(writer);
  // The real v36 migration births the store epoch; the real commits below birth and advance the
  // session generation row (and its random history lifetime).
  if (migrate) h1bV3MigrateToV36({ getDb: () => writer, setSchemaVersion: () => {} });
  const batch = (items, nowMs = 1_700_500_000_100) => commitConversationBatchV2(writer, {
    items: items.map((row, index) => ({
      stableKey: row.stableKey,
      sessionId,
      turnId: row.turnId,
      kind: row.kind,
      text: row.text,
      provenance: row.provenance || '',
      provider: 'memda',
      model: '',
      createdAtMs: 1_700_500_000_000 + index,
      positionKey: row.positionKey,
    })),
    cursor: {
      sourceId: `memda:${sessionId}`, provider: 'memda', sourceFingerprint: 'synthetic-v3-namespace',
      byteOffset: 1, sourceSize: 1, parserVersion: 2,
    },
    nowMs,
  });
  if (rows.length) batch(rows);
  resources.readerAcquisitionUncertain = true;
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
  resources.reader = reader;
  resources.readerAcquisitionUncertain = false;
  resources.writerAcquisitionUncertain = false;
  return { name, dir: resources.dir, dbPath, sessionId, writer, reader, batch, resources, cleanup };
}

// The persisted namespace read through native SQL -- the ORACLE, never a test-supplied identity.
// CAST(generation AS TEXT) is the same exact-decimal form the getter must use; nothing here goes
// through Number().
function h1bV3PersistedNamespaceForTest(writer, sessionId) {
  return writer.prepare(
    'SELECT epoch,'
    + ' (SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?) AS lifetime,'
    + ' (SELECT CAST(generation AS TEXT) FROM conversation_session_generation_v2 WHERE session_id=?) AS revision'
    + ' FROM conversation_store_epoch_v2 WHERE id=1',
  ).get(sessionId, sessionId);
}

// The persisted namespace SHAPE, used to prove a read never repairs, rewrites or repopulates it.
function h1bV3NamespaceShapeForTest(writer, sessionId) {
  const epochTable = writer.prepare(
    "SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='conversation_store_epoch_v2'",
  ).get().n === 1;
  return {
    epochTable,
    epochRows: epochTable ? writer.prepare('SELECT count(*) AS n FROM conversation_store_epoch_v2').get().n : 0,
    sessionRow: writer.prepare(
      'SELECT CAST(generation AS TEXT) AS revision, history_lifetime_id AS lifetime'
      + ' FROM conversation_session_generation_v2 WHERE session_id=?',
    ).get(sessionId) || null,
  };
}

function h1bV3ExpectedProofForTest({ serverBootId, sessionId, persisted }) {
  return {
    version: 1,
    serverBootId,
    storeEpoch: persisted.epoch,
    canonicalSessionId: sessionId,
    view: 'conversation-v3',
    population: 'materialized',
    historyLifetimeId: persisted.lifetime,
    orderingRevision: persisted.revision,
  };
}

// A SERVED v3 page carries exactly one own conditional field: the frozen eight-scalar DTO (or an
// own null for a missing/transitional namespace), and never the invalidation target.
function h1bV3AssertServedProofForTest(page, expectedProof, label) {
  assert.ok(Object.hasOwn(page, 'historyViewProof'), `${label}: a captured third context adds own historyViewProof`);
  assert.equal(Object.hasOwn(page, 'resumeHistoryViewProof'), false, `${label}: a served page never carries the invalidation target`);
  assert.equal(Object.hasOwn(page, 'historyViewProofError'), false, `${label}: a successful observation carries no failure marker`);
  assert.equal(Object.hasOwn(page, 'resumeHistoryViewProofError'), false, `${label}: a served page carries no target failure marker`);
  const proof = page.historyViewProof;
  assert.equal(Object.isFrozen(proof), true, `${label}: the proof is a frozen DTO`);
  assert.deepEqual(Object.keys(proof), H1B_V3_PROOF_KEYS_FOR_TEST, `${label}: exactly the eight persisted scalars, in order`);
  assert.deepEqual({ ...proof }, expectedProof, `${label}: the real persisted SQL values`);
}

// The legacy body with the four optional observation/error fields removed -- what the SAME options
// produce when no third context is supplied.
function h1bV3LegacyShapeForTest(page) {
  const copy = { ...page };
  for (const field of H1B_V3_OBSERVATION_FIELDS_FOR_TEST) delete copy[field];
  return copy;
}

// Observe (never rewrite) the caller's native handle: record every prepared SQL string, run ONE
// deterministic synchronous hook after the first row-returning call on a matching statement (the
// causal WAL interleave), run ONE hook at the FIRST statement preparation (the capture-before-any-
// SQL probe), and/or inject one controlled failure at a matching prepare. Every other property is
// the REAL target, bound, so the handle keeps its real transaction, snapshot and query_only
// behavior. No production source is read or parsed here.
function h1bV3ObserveForTest(target, { interleave = null, fault = null, beforePrepare = null } = {}) {
  const prepared = [];
  const state = { interleaves: 0, faults: 0, beforePrepareRuns: 0 };
  const wrapped = new Proxy(target, {
    get(db, key) {
      if (key === 'prepare') {
        return (sql) => {
          const text = String(sql);
          if (state.beforePrepareRuns === 0 && typeof beforePrepare === 'function') {
            state.beforePrepareRuns += 1;
            beforePrepare();
          }
          prepared.push(text);
          if (fault && fault.matches.test(text)) {
            state.faults += 1;
            if (typeof fault.beforeThrow === 'function') fault.beforeThrow();
            throw fault.error;
          }
          const statement = target.prepare(text);
          if (!interleave || !interleave.matches.test(text)) return statement;
          return new Proxy(statement, {
            get(st, property) {
              if (property === 'get' || property === 'all') {
                return (...args) => {
                  const rows = st[property](...args);
                  if (state.interleaves === 0) {
                    state.interleaves += 1;
                    interleave.after();
                  }
                  return rows;
                };
              }
              const value = st[property];
              return typeof value === 'function' ? value.bind(st) : value;
            },
          });
        };
      }
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    wrapped,
    state,
    prepared,
    preparedMatching: (pattern) => prepared.filter((sql) => pattern.test(sql)),
  };
}

// The identity SQL the optional getter is allowed to prepare when (and only when) an authority was
// captured. Kindly named so every "no context" case reads as one assertion.
const H1B_V3_IDENTITY_SQL_FOR_TEST = /conversation_store_epoch_v2|conversation_session_generation_v2/;
// The page-content statement: it selects the served text and nothing else in this file does.
const H1B_V3_CONTENT_SQL_FOR_TEST = /i\.text, i\.created_at_ms/;

test('native identity: a captured third context observes the persisted namespace of the ACTUAL row source while the legacy page, HWM and cursors are unchanged', (t) => {
  const world = h1bV3WorldForTest(t, 'identity');
  const persisted = h1bV3PersistedNamespaceForTest(world.writer, world.sessionId);
  assert.match(persisted.epoch, /^[0-9a-f]{32}$/, 'the real v36 migration persisted a store epoch');
  assert.match(persisted.lifetime, /^[0-9a-f]{32}$/, 'the real batch commit born a session history lifetime');
  assert.equal(persisted.revision, '2', 'a real first commit births revision two');
  const expectedProof = h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted,
  });
  const aliasOptions = {
    sessionId: 'request-alias', rowSourceId: world.sessionId, mode: 'messages', limit: 20,
  };

  const plain = buildConversationPageV3(world.reader, { ...aliasOptions });
  assert.equal(plain.result.status, 'ready');
  assert.deepEqual(plain.records.map((record) => record.historyRowUuid), ['prompt-1', 'answer-1', 'prompt-2', 'answer-2']);

  const page = buildConversationPageV3(world.reader, { ...aliasOptions }, { serverBootId: H1B_V3_BOOT_A_FOR_TEST });
  assert.equal(page.result.status, 'ready');
  assert.equal(page.requestedSessionId, 'request-alias', 'the requested alias stays an alias');
  assert.equal(page.rowSourceId, world.sessionId, 'the served rows are the actual selected source');
  h1bV3AssertServedProofForTest(page, expectedProof, 'direct page');
  assert.equal(page.historyViewProof.canonicalSessionId, world.sessionId,
    'the namespace subject is the selected row source, never the requested alias');
  assert.equal(page.historyViewProof.view, 'conversation-v3');

  // The observation is envelope-only: records, page, HWM, migration, timeline and cursors are the
  // untouched legacy bytes for the same options.
  assert.deepEqual(h1bV3LegacyShapeForTest(page), plain,
    'the optional observation adds its own conditional field and changes nothing else');
  // All four rows are on this one page, so there is no older edge to emit; the page's own range
  // edge is the cursor that exists here, and it stays exactly as valid as before.
  assert.equal(page.page.olderCursor, null, 'one page holds every row, so no older continuation edge is emitted');
  assert.ok(page.page.rangeCursor, 'the served page still emits its range edge');
  assert.equal(Cursor.validateConversationPageCursorV3(page.page.rangeCursor, {
    sessionId: world.sessionId, timelineId: page.timeline.id, rangeEpoch: page.timeline.rangeEpoch,
    mode: 'messages', direction: 'range',
  }).ok, true, 'an existing legacy cursor stays exactly as valid as before -- this DTO does not fence it');

  // The builder keeps its OWNED transaction: it completes and the handle is out of transaction.
  assert.equal(world.reader.inTransaction, false, 'the owned transaction completed');

  // A caller-owned (borrowed) transaction is neither committed nor closed by the observation.
  world.reader.exec('BEGIN DEFERRED');
  try {
    const borrowed = buildConversationPageV3(world.reader, { ...aliasOptions }, { serverBootId: H1B_V3_BOOT_A_FOR_TEST });
    h1bV3AssertServedProofForTest(borrowed, expectedProof, 'borrowed transaction');
    assert.equal(world.reader.inTransaction, true, 'the borrowed caller transaction stays open');
    assert.deepEqual(borrowed.records.map((record) => record.historyRowUuid),
      plain.records.map((record) => record.historyRowUuid));
  } finally {
    if (world.reader.inTransaction) world.reader.exec('ROLLBACK');
  }
});

test('exact revision: a signed-64 ordering revision is observed as its exact decimal string, never through Number()', (t) => {
  const world = h1bV3WorldForTest(t, 'exact-revision');
  const exact = '9007199254740993'; // 2^53 + 1: Number() collapses it to 9007199254740992
  world.writer.prepare('UPDATE conversation_session_generation_v2 SET generation=? WHERE session_id=?')
    .run(BigInt(exact), world.sessionId);
  const persisted = h1bV3PersistedNamespaceForTest(world.writer, world.sessionId);
  assert.equal(persisted.revision, exact, 'the native CAST(generation AS TEXT) oracle returns the exact decimal revision');
  assert.notEqual(String(Number(persisted.revision)), persisted.revision,
    'the fixture really crosses the Number() precision edge, or it proves nothing');

  const page = buildConversationPageV3(world.reader, {
    sessionId: world.sessionId, rowSourceId: world.sessionId, mode: 'messages', limit: 20,
  }, { serverBootId: H1B_V3_BOOT_A_FOR_TEST });
  h1bV3AssertServedProofForTest(page, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted,
  }), 'exact revision');
  assert.equal(page.historyViewProof.orderingRevision, exact,
    'the revision survives as its exact decimal string, not a collapsed float');
  assert.equal(typeof page.historyViewProof.orderingRevision, 'string');
});

test('optional authority: only the captured third argument adds the observation, forged lookalikes never do, and a caller cannot move the captured boot or the actual subject mid-read', (t) => {
  const world = h1bV3WorldForTest(t, 'authority');
  const observed = h1bV3ObserveForTest(world.reader);
  const aliasOptions = {
    sessionId: 'request-alias', rowSourceId: world.sessionId, mode: 'messages', limit: 20,
  };
  const plain = buildConversationPageV3(observed.wrapped, { ...aliasOptions });
  assert.equal(Object.hasOwn(plain, 'historyViewProof'), false, 'no third context means no own proof field');

  const probes = { accessorGets: 0 };
  const accessorContext = {};
  Object.defineProperty(accessorContext, 'serverBootId', {
    enumerable: true,
    configurable: true,
    get() { probes.accessorGets += 1; return H1B_V3_BOOT_A_FOR_TEST; },
  });
  const revoked = Proxy.revocable({ serverBootId: H1B_V3_BOOT_A_FOR_TEST }, {});
  revoked.revoke();
  const invalidContexts = [
    ['undefined', undefined],
    ['null', null],
    ['number', 42],
    ['array wrapping a valid uuid', [H1B_V3_BOOT_A_FOR_TEST]],
    ['non-uuid string', 'not-a-uuid'],
    ['empty string', ''],
    ['inherited-only field', Object.create({ serverBootId: H1B_V3_BOOT_A_FOR_TEST })],
    ['getter accessor', accessorContext],
    ['revoked proxy', revoked.proxy],
    ['metadata-only object', { label: 'reader', server_boot_id: H1B_V3_BOOT_A_FOR_TEST }],
  ];
  for (const [label, value] of invalidContexts) {
    const page = buildConversationPageV3(observed.wrapped, { ...aliasOptions }, value);
    assert.deepEqual(page, plain, `${label}: no authority keeps the exact old page`);
    for (const field of H1B_V3_OBSERVATION_FIELDS_FOR_TEST) {
      assert.equal(Object.hasOwn(page, field), false, `${label}: no own ${field}`);
    }
  }
  assert.equal(probes.accessorGets, 0, 'an accessor third context is never traversed');
  assert.equal(observed.preparedMatching(H1B_V3_IDENTITY_SQL_FOR_TEST).length, 0,
    'no captured context prepares no identity SQL at all');

  // Forged lookalikes INSIDE the options object cannot stand in for the captured third argument.
  const forged = buildConversationPageV3(observed.wrapped, {
    ...aliasOptions,
    serverBootId: H1B_V3_BOOT_B_FOR_TEST,
    historyReaderContext: { serverBootId: H1B_V3_BOOT_B_FOR_TEST },
    requestedHistoryViewProof: { serverBootId: H1B_V3_BOOT_B_FOR_TEST, view: 'forged', population: 'absent' },
    historyViewProof: { serverBootId: H1B_V3_BOOT_B_FOR_TEST },
    view: 'forged',
    status: 'ready',
  });
  assert.deepEqual(forged, plain, 'options lookalikes alone never become an observation');
  assert.equal(observed.preparedMatching(H1B_V3_IDENTITY_SQL_FOR_TEST).length, 0,
    'forged options prepare no identity SQL either');

  // POSITIVE control on the same observed handle: the caller mutates its OWN options object and
  // third argument at the FIRST statement preparation -- i.e. before ANY SQL has run. A lazily
  // re-read boot or subject would therefore observe the mutated values and fail here.
  const context = { serverBootId: H1B_V3_BOOT_A_FOR_TEST };
  const mutatedOptions = { ...aliasOptions };
  const mutation = h1bV3ObserveForTest(world.reader, {
    beforePrepare: () => {
      context.serverBootId = H1B_V3_BOOT_B_FOR_TEST;
      mutatedOptions.rowSourceId = 'other-session';
      mutatedOptions.sessionId = 'other-session';
    },
  });
  const page = buildConversationPageV3(mutation.wrapped, mutatedOptions, context);
  assert.equal(mutation.state.beforePrepareRuns, 1, 'the caller mutation really ran at the first statement preparation');
  assert.ok(mutation.prepared.length > 0, 'the read really prepared SQL after the mutation');
  assert.equal(context.serverBootId, H1B_V3_BOOT_B_FOR_TEST, 'the caller really mutated its own context object');
  assert.equal(page.rowSourceId, world.sessionId, 'the actual row source is captured before the first SQL');
  assert.equal(page.requestedSessionId, 'request-alias', 'the requested alias is captured once too');
  assert.deepEqual(page.records.map((record) => record.historyRowUuid), ['prompt-1', 'answer-1', 'prompt-2', 'answer-2']);
  assert.equal(Object.hasOwn(page, 'historyViewProof'), true,
    'a captured boot is observed even though the caller object was already mutated before the first statement');
  h1bV3AssertServedProofForTest(page, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST,
    sessionId: world.sessionId,
    persisted: h1bV3PersistedNamespaceForTest(world.writer, world.sessionId),
  }), 'captured-once page');
  assert.equal(page.historyViewProof.serverBootId, H1B_V3_BOOT_A_FOR_TEST,
    'the boot is captured before the first SQL and never re-read from the mutated object');
  assert.equal(page.historyViewProof.canonicalSessionId, world.sessionId,
    'the subject is the actual row source, never the later-mutated alias');
});

test('WAL interleave: a real second-connection correction after the content snapshot leaves the reader on OLD content plus OLD proof while the writer and the next read reach the NEW revision', (t) => {
  const world = h1bV3WorldForTest(t, 'interleave');
  const before = h1bV3PersistedNamespaceForTest(world.writer, world.sessionId);
  assert.equal(before.revision, '2');
  const context = { serverBootId: H1B_V3_BOOT_A_FOR_TEST };
  const options = { sessionId: 'request-alias', rowSourceId: world.sessionId, mode: 'messages', limit: 20 };
  const interleave = h1bV3ObserveForTest(world.reader, {
    interleave: {
      matches: H1B_V3_CONTENT_SQL_FOR_TEST,
      after: () => {
        // Real second-connection correction of the selected answer, then a caller mutation of its
        // OWN third argument -- both strictly after the reader established its snapshot.
        world.batch([
          { stableKey: 'prompt-1', turnId: 'turn-one', kind: 'user_prompt', provenance: 'human', text: 'Synthetic v3 prompt one.', positionKey: '0:0000' },
          { stableKey: 'answer-1', turnId: 'turn-one', kind: 'assistant_final', provenance: '', text: 'Synthetic v3 answer one corrected.', positionKey: '0:0001' },
        ], 1_700_500_000_200);
        context.serverBootId = H1B_V3_BOOT_B_FOR_TEST;
      },
    },
  });

  const page = buildConversationPageV3(interleave.wrapped, options, context);

  assert.equal(interleave.state.interleaves, 1, 'the correction really followed a content read inside the snapshot');
  assert.equal(page.result.status, 'ready');
  assert.equal(page.records.find((record) => record.historyRowUuid === 'answer-1').text,
    'Synthetic v3 answer one.', 'the reader keeps the content of its own snapshot');
  assert.equal(page.rowSourceId, world.sessionId, 'the actual row source stays the selected subject');
  h1bV3AssertServedProofForTest(page, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted: before,
  }), 'interleaved page');

  const writerState = h1bV3PersistedNamespaceForTest(world.writer, world.sessionId);
  assert.equal(writerState.revision, '3', 'the real correction commit advanced the writer revision');
  assert.equal(
    world.writer.prepare("SELECT text FROM conversation_text_items_v2 WHERE stable_key='answer-1'").get().text,
    'Synthetic v3 answer one corrected.',
  );

  const later = buildConversationPageV3(world.reader, options, { serverBootId: H1B_V3_BOOT_B_FOR_TEST });
  assert.equal(later.records.find((record) => record.historyRowUuid === 'answer-1').text,
    'Synthetic v3 answer one corrected.', 'a later read is a fresh snapshot with the new content');
  h1bV3AssertServedProofForTest(later, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_B_FOR_TEST, sessionId: world.sessionId,
    persisted: { ...before, revision: '3' },
  }), 'later snapshot');
});

test('ordinary-null namespaces: a missing relation, epoch row, session row or transitional identity keeps the real content with an own null, and the read repairs nothing', (t) => {
  // Force the EXISTING module-local sink flag ON for this case: an inherited CTM_ERROR_SINK=0 would
  // silently drop the very diagnostic this negative assertion is about. Restore registered first.
  const priorErrorSinkFlag = process.env.CTM_ERROR_SINK;
  t.after(() => {
    if (priorErrorSinkFlag === undefined) delete process.env.CTM_ERROR_SINK;
    else process.env.CTM_ERROR_SINK = priorErrorSinkFlag;
  });
  process.env.CTM_ERROR_SINK = '1';
  const warnArgs = [];
  t.mock.method(console, 'warn', (...args) => { warnArgs.push(args); });
  const context = { serverBootId: H1B_V3_BOOT_A_FOR_TEST };
  const options = { sessionId: 'request-alias', rowSourceId: '', mode: 'messages', limit: 20 };
  const variants = [
    { name: 'missing-epoch-relation', prepare: (world) => world.writer.exec('DROP TABLE conversation_store_epoch_v2') },
    { name: 'missing-epoch-row', prepare: (world) => world.writer.prepare('DELETE FROM conversation_store_epoch_v2 WHERE id=1').run() },
    { name: 'missing-session-row', prepare: (world) => world.writer.prepare('DELETE FROM conversation_session_generation_v2 WHERE session_id=?').run(world.sessionId) },
    { name: 'transitional-empty-lifetime', prepare: (world) => world.writer.prepare("UPDATE conversation_session_generation_v2 SET history_lifetime_id='' WHERE session_id=?").run(world.sessionId) },
  ];
  for (const variant of variants) {
    // One isolated native world per variant: no shared state is mutated across cases.
    const world = h1bV3WorldForTest(t, `null-${variant.name}`);
    variant.prepare(world);
    const shapeBefore = h1bV3NamespaceShapeForTest(world.writer, world.sessionId);
    const page = buildConversationPageV3(world.reader, { ...options, rowSourceId: world.sessionId }, context);
    assert.equal(page.result.status, 'ready', `${variant.name}: real content is still served`);
    assert.deepEqual(page.records.map((record) => record.historyRowUuid),
      ['prompt-1', 'answer-1', 'prompt-2', 'answer-2'], `${variant.name}: the real records are retained`);
    assert.ok(Object.hasOwn(page, 'historyViewProof'),
      `${variant.name}: an unqualified namespace still reports its own conditional field`);
    assert.strictEqual(page.historyViewProof, null,
      `${variant.name}: null -- never a fabricated absent-population identity`);
    assert.equal(Object.hasOwn(page, 'historyViewProofError'), false,
      `${variant.name}: ordinary persisted state is not an observation failure`);
    assert.equal(Object.hasOwn(page, 'resumeHistoryViewProof'), false, `${variant.name}: a served page carries no target`);
    assert.deepEqual(h1bV3NamespaceShapeForTest(world.writer, world.sessionId), shapeBefore,
      `${variant.name}: serving a page never repairs, rewrites or repopulates the namespace`);
  }
  assert.deepEqual(warnArgs.filter((args) => String(args[0]).includes('history-view-observation')), [],
    'a missing namespace is NOT a failure diagnostic');
});

// ORACLE SCOPE: this case pins the DIAGNOSTIC (fixed module name + scope, the ORIGINAL controlled
// error code, credential redaction, and that a throwing logger cannot change the page outcome). It
// deliberately claims no Error identity: the sanitized sink line cannot carry that. The strict
// ORIGINAL-Error-identity oracle for this same optional read is the lost-snapshot case below, which
// compares the thrown object with strictEqual.
test('optional getter fault: usable content is retained with an own null plus the fixed marker, and the sanitized ORIGINAL diagnostic reaches the module-owned sink', (t) => {
  const world = h1bV3WorldForTest(t, 'getter-fault');
  const sentinel = Object.assign(
    new Error('injected v3 namespace read failure token=supersecretvalue'),
    { code: 'SQLITE_READONLY' },
  );
  // Test isolation for the existing module-local sink flag: the sink logs unless CTM_ERROR_SINK is
  // exactly '0', so an inherited '0' would silently drop the diagnostic this case asserts. The
  // restore is registered BEFORE the mutation.
  const priorErrorSinkFlag = process.env.CTM_ERROR_SINK;
  t.after(() => {
    if (priorErrorSinkFlag === undefined) delete process.env.CTM_ERROR_SINK;
    else process.env.CTM_ERROR_SINK = priorErrorSinkFlag;
  });
  process.env.CTM_ERROR_SINK = '1';
  const warnArgs = [];
  t.mock.method(console, 'warn', (...args) => {
    warnArgs.push(args);
    if (String(args[0]).includes('history-view-observation')) {
      throw new Error('a throwing logger must not change the page outcome');
    }
  });

  const context = { serverBootId: H1B_V3_BOOT_A_FOR_TEST };
  const options = { sessionId: world.sessionId, rowSourceId: world.sessionId, mode: 'messages', limit: 20 };
  const plain = buildConversationPageV3(world.reader, { ...options });
  const faulted = h1bV3ObserveForTest(world.reader, {
    fault: { matches: /conversation_store_epoch_v2/, error: sentinel },
  });

  const page = buildConversationPageV3(faulted.wrapped, { ...options }, context);
  assert.equal(faulted.state.faults, 1, 'the injected fault really fired at the namespace statement');
  assert.equal(page.result.status, 'ready', 'a getter fault does not turn usable content into an error');
  assert.deepEqual(h1bV3LegacyShapeForTest(page), plain,
    'every legacy field, record, cursor and HWM survives the absorbed fault');
  assert.ok(Object.hasOwn(page, 'historyViewProof'));
  assert.strictEqual(page.historyViewProof, null, 'a failed observation reports its own null, never a fabricated proof');
  assert.equal(page.historyViewProofError, 'namespace_read_failed');
  assert.equal(Object.hasOwn(page, 'resumeHistoryViewProof'), false);
  assert.equal(Object.hasOwn(page, 'resumeHistoryViewProofError'), false);
  assert.equal(world.reader.inTransaction, false, 'the owned transaction still completed');

  const serialized = JSON.stringify(page);
  assert.equal(serialized.includes('supersecretvalue'), false, 'no raw fault text reaches the public envelope');
  assert.equal(serialized.includes('injected v3 namespace read failure'), false, 'no raw fault message reaches the public envelope');
  assert.equal(serialized.includes('SQLITE_READONLY'), false, 'no raw driver code reaches the public envelope');

  const report = warnArgs.map((args) => String(args[0])).find((line) => line.includes('history-view-observation'));
  assert.ok(report, 'the module-owned sink reports the getter fault under its fixed scope');
  // The EXPECTED message is the sink's own normalized form: lib/error-sink.js#normalizeMessage
  // replaces every digit with '#' (the literal 'v3' in the sentinel becomes 'v#') and redacts the
  // credential text. The sink NAME, the fixed scope, the ORIGINAL controlled code and the rollup
  // count are asserted unchanged; this pins the diagnostic contract, not a hand-written string.
  assert.match(report,
    /^\[error-sink:conversation-page-v3\] history-view-observation: injected v# namespace read failure token=<redacted> \(SQLITE_READONLY, x1\)$/,
    'the report names the fixed scope and the ORIGINAL controlled code, with credential text redacted');
  const reportArgs = warnArgs.find((args) => String(args[0]).includes('history-view-observation'));
  assert.equal(typeof reportArgs[1], 'string', 'the first report also carries the sanitized original stack');
  assert.equal(String(reportArgs[1]).includes('supersecretvalue'), false, 'the stack is sanitized too');
});

test('lost snapshot: the TEST rolls the caller transaction back inside the injected getter fault and the SAME Error propagates with no transaction reopened', (t) => {
  const world = h1bV3WorldForTest(t, 'lost-snapshot');
  const context = { serverBootId: H1B_V3_BOOT_A_FOR_TEST };
  const options = { sessionId: world.sessionId, rowSourceId: world.sessionId, mode: 'messages', limit: 20 };
  const sentinel = Object.assign(new Error('injected v3 namespace read failure'), { code: 'SQLITE_READONLY' });
  const observed = { nativeTransactionsAtFault: [], testRollbacks: 0 };
  // The TEST owns this rollback: production merely observes the snapshot loss and rethrows the
  // SAME Error -- it never issues a ROLLBACK of the caller's transaction and never reopens one.
  const faultOptions = {
    matches: /conversation_store_epoch_v2/,
    error: sentinel,
    beforeThrow: () => {
      observed.nativeTransactionsAtFault.push(world.reader.inTransaction);
      if (world.reader.inTransaction) world.reader.exec('ROLLBACK');
      observed.testRollbacks += 1;
    },
  };

  // (a) BORROWED: the caller's own BEGIN DEFERRED is open when the optional getter fails.
  const borrowedFault = h1bV3ObserveForTest(world.reader, { fault: faultOptions });
  world.reader.exec('BEGIN DEFERRED');
  const borrowedOpenBeforeAbort = world.reader.inTransaction;
  let thrown = null;
  try {
    buildConversationPageV3(borrowedFault.wrapped, { ...options }, context);
  } catch (error) { thrown = error; }
  assert.equal(borrowedOpenBeforeAbort, true, 'the caller really held an open native transaction before the abort');
  assert.deepEqual(observed.nativeTransactionsAtFault, [true],
    'the injected fault fired while the caller transaction was still active');
  assert.equal(observed.testRollbacks, 1, 'the TEST rolled the caller transaction back exactly once');
  assert.strictEqual(thrown, sentinel, 'the SAME sentinel identity propagates out of the builder');
  assert.equal(world.reader.inTransaction, false, 'the borrowed transaction is gone and nothing reopened it');

  // (b) OWNED: the builder's own transaction is open when the same optional getter fails.
  const ownedFault = h1bV3ObserveForTest(world.reader, { fault: faultOptions });
  let ownedThrown = null;
  try {
    buildConversationPageV3(ownedFault.wrapped, { ...options }, context);
  } catch (error) { ownedThrown = error; }
  assert.strictEqual(ownedThrown, sentinel, 'the owned-transaction fault keeps the ORIGINAL error identity');
  assert.equal(world.reader.inTransaction, false, 'the owned transaction is gone and was never restarted');
  assert.equal(ownedFault.preparedMatching(/conversation_store_epoch_v2/).length, 1,
    'the optional getter really ran exactly once before the abort');
  assert.deepEqual(observed.nativeTransactionsAtFault, [true, true],
    'both injected faults fired inside an active transaction');
  assert.equal(observed.testRollbacks, 2, 'the TEST rolled back both transactions');

  // (c) The TEST rollback left the real persisted namespace untouched and an INDEPENDENT fresh
  // read of the same world still serves real content with a real observation.
  assert.equal(h1bV3PersistedNamespaceForTest(world.writer, world.sessionId).revision, '2',
    'the TEST rollback left the real persisted revision untouched');
  const recovered = buildConversationPageV3(world.reader, { ...options }, context);
  assert.equal(recovered.result.status, 'ready');
  assert.equal(recovered.records[0].text, 'Synthetic v3 prompt one.');
  h1bV3AssertServedProofForTest(recovered, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST,
    sessionId: world.sessionId,
    persisted: h1bV3PersistedNamespaceForTest(world.writer, world.sessionId),
  }), 'post-abort read');

  // (d) CONTRAST: a content SQL fault is never treated as the optional observation failure.
  const contentSentinel = Object.assign(new Error('injected v3 content failure'), { code: 'SQLITE_READONLY' });
  const contentFault = h1bV3ObserveForTest(world.reader, {
    fault: { matches: H1B_V3_CONTENT_SQL_FOR_TEST, error: contentSentinel },
  });
  assert.throws(
    () => buildConversationPageV3(contentFault.wrapped, { ...options }, context),
    (error) => error === contentSentinel,
    'a content SQL fault propagates unchanged out of the builder',
  );
  assert.equal(contentFault.preparedMatching(H1B_V3_IDENTITY_SQL_FOR_TEST).length, 0,
    'a content fault never reaches an identity read');
  assert.equal(world.reader.inTransaction, false, 'the failed content read left no transaction behind');
});

test('stale cursor: a real range-epoch-changing placement commit makes the emitted cursor a TARGET-only observation, and a malformed cursor keeps the old error shape with no identity read', (t) => {
  const world = h1bV3WorldForTest(t, 'stale-cursor');
  const context = { serverBootId: H1B_V3_BOOT_A_FOR_TEST };
  const options = { sessionId: world.sessionId, rowSourceId: world.sessionId, mode: 'messages', limit: 2 };
  const beforeRekey = h1bV3PersistedNamespaceForTest(world.writer, world.sessionId);
  assert.equal(beforeRekey.revision, '2');
  const first = buildConversationPageV3(world.reader, { ...options }, context);
  assert.equal(first.result.status, 'ready');
  assert.ok(first.page.olderCursor, 'the first page emits a continuation edge');
  h1bV3AssertServedProofForTest(first, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted: beforeRekey,
  }), 'served page');

  // A syncing page is an eligible SERVED response too: same own proof, same frozen scalars, only
  // the status differs (ready and syncing share one observation contract).
  const syncing = buildConversationPageV3(world.reader, { ...options, limit: 20, syncing: true }, context);
  assert.equal(syncing.result.status, 'syncing');
  assert.deepEqual(syncing.records.map((record) => record.historyRowUuid),
    ['prompt-1', 'answer-1', 'prompt-2', 'answer-2']);
  h1bV3AssertServedProofForTest(syncing, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted: beforeRekey,
  }), 'syncing page');

  // A REAL range-epoch change: moving a row's position is a 'placement' outbox event (not a pure
  // append), which is exactly what invalidates the emitted keyset cursor.
  world.batch(H1B_V3_REKEYED_ROWS_FOR_TEST, 1_700_500_000_300);
  const afterRekey = h1bV3PersistedNamespaceForTest(world.writer, world.sessionId);
  assert.equal(afterRekey.revision, '3', 'the real placement commit advanced the persisted revision');

  const invalidated = buildConversationPageV3(world.reader,
    { ...options, direction: 'older', cursor: first.page.olderCursor }, context);
  assert.equal(invalidated.result.status, 'range-invalidated');
  assert.equal(invalidated.result.reason, 'rangeEpoch');
  assert.deepEqual(invalidated.records, []);
  assert.equal(Object.hasOwn(invalidated, 'historyViewProof'), false, 'an invalidation never claims a served view');
  assert.equal(Object.hasOwn(invalidated, 'historyViewProofError'), false, 'nor a served failure marker');
  assert.equal(Object.hasOwn(invalidated, 'resumeHistoryViewProofError'), false);
  assert.ok(Object.hasOwn(invalidated, 'resumeHistoryViewProof'),
    'an invalidation adds ONLY the target observation');
  assert.equal(Object.isFrozen(invalidated.resumeHistoryViewProof), true, 'the target is a frozen DTO');
  assert.deepEqual(Object.keys(invalidated.resumeHistoryViewProof), H1B_V3_PROOF_KEYS_FOR_TEST);
  assert.deepEqual({ ...invalidated.resumeHistoryViewProof }, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted: afterRekey,
  }), 'the target names the CURRENT persisted namespace of the actual row source');

  // The invalidation TARGET under an injected getter fault: an own null plus the analogous fixed
  // marker, and never a served-view marker.
  const sentinel = Object.assign(new Error('injected v3 namespace read failure'), { code: 'SQLITE_READONLY' });
  const faultedReader = h1bV3ObserveForTest(world.reader, {
    fault: { matches: /conversation_store_epoch_v2/, error: sentinel },
  });
  const faultedInvalidation = buildConversationPageV3(faultedReader.wrapped,
    { ...options, direction: 'older', cursor: first.page.olderCursor }, context);
  assert.equal(faultedReader.state.faults, 1, 'the injected fault really fired at the target observation');
  assert.equal(faultedInvalidation.result.status, 'range-invalidated');
  assert.ok(Object.hasOwn(faultedInvalidation, 'resumeHistoryViewProof'));
  assert.strictEqual(faultedInvalidation.resumeHistoryViewProof, null,
    'a failed target observation reports its own null, never a fabricated target');
  assert.equal(faultedInvalidation.resumeHistoryViewProofError, 'namespace_read_failed');
  assert.equal(Object.hasOwn(faultedInvalidation, 'historyViewProofError'), false,
    'a served-view marker never appears on an invalidation target');
  assert.equal(Object.hasOwn(faultedInvalidation, 'historyViewProof'), false);

  // The same target over an UNQUALIFIED namespace is an own null and NOT a failure diagnostic.
  const nullWorld = h1bV3WorldForTest(t, 'stale-null');
  nullWorld.writer.prepare('DELETE FROM conversation_store_epoch_v2 WHERE id=1').run();
  const nullPageOptions = {
    sessionId: nullWorld.sessionId, rowSourceId: nullWorld.sessionId, mode: 'messages', limit: 2,
  };
  const nullFirst = buildConversationPageV3(nullWorld.reader, { ...nullPageOptions });
  assert.equal(nullFirst.result.status, 'ready');
  const nullRevisionBeforeRekey = h1bV3NamespaceShapeForTest(nullWorld.writer, nullWorld.sessionId).sessionRow.revision;
  assert.equal(nullRevisionBeforeRekey, '2');
  // The REAL rekey is an INTENDED writer update (revision 2 -> 3). The shape that the read must not
  // move is therefore captured AFTER the commit and immediately BEFORE the invalidated read, so an
  // intended writer update can never be mistaken for a read-side mutation.
  nullWorld.batch(H1B_V3_REKEYED_ROWS_FOR_TEST, 1_700_500_000_500);
  const nullShapeBefore = h1bV3NamespaceShapeForTest(nullWorld.writer, nullWorld.sessionId);
  assert.equal(nullShapeBefore.sessionRow.revision, '3', 'the legitimate writer commit advanced the revision');
  assert.notEqual(nullShapeBefore.sessionRow.revision, nullRevisionBeforeRekey);
  const nullInvalidated = buildConversationPageV3(nullWorld.reader,
    { ...nullPageOptions, direction: 'older', cursor: nullFirst.page.olderCursor }, context);
  assert.equal(nullInvalidated.result.status, 'range-invalidated');
  assert.ok(Object.hasOwn(nullInvalidated, 'resumeHistoryViewProof'));
  assert.strictEqual(nullInvalidated.resumeHistoryViewProof, null,
    'an unqualified target is an own null, not a marker');
  assert.equal(Object.hasOwn(nullInvalidated, 'resumeHistoryViewProofError'), false,
    'a missing namespace is not a failure diagnostic');
  assert.equal(Object.hasOwn(nullInvalidated, 'historyViewProof'), false);
  assert.deepEqual(h1bV3NamespaceShapeForTest(nullWorld.writer, nullWorld.sessionId), nullShapeBefore,
    'an invalidated read never repairs, rewrites or repopulates the post-commit namespace');

  // A malformed cursor keeps the unchanged error envelope and performs no identity read at all.
  const malformedObserved = h1bV3ObserveForTest(world.reader);
  const malformed = buildConversationPageV3(malformedObserved.wrapped,
    { ...options, cursor: 'not-a-cursor' }, context);
  assert.equal(malformed.result.status, 'error');
  assert.equal(malformed.result.reason, 'token');
  for (const field of H1B_V3_OBSERVATION_FIELDS_FOR_TEST) {
    assert.equal(Object.hasOwn(malformed, field), false, `an error envelope carries no own ${field}`);
  }
  assert.equal(malformedObserved.preparedMatching(H1B_V3_IDENTITY_SQL_FOR_TEST).length, 0,
    'an error result performs no identity read');
});

test('read-pool worker: the captured boot outranks forged payload fields, and the transferred body and its own __resultMetadata agree on the proof, the null namespace and the invalidation target', async (t) => {
  // ONE shared off-thread lifecycle, created BEFORE either world exists and handed to BOTH: each
  // world's cleanup awaits the same memoized close (every client, then every captured real worker
  // exit) before its own native handles and root, so no root can be removed while a worker holds it.
  const poolLifecycle = h1bV3PoolLifecycleForTest();
  const world = h1bV3WorldForTest(t, 'pool', { poolLifecycle });
  const nullWorld = h1bV3WorldForTest(t, 'pool-null', { poolLifecycle });
  // The ordinary-null world: the real migrated store with its store-epoch row removed.
  nullWorld.writer.prepare('DELETE FROM conversation_store_epoch_v2 WHERE id=1').run();

  const context = { serverBootId: H1B_V3_BOOT_A_FOR_TEST };
  // bulkProcessEnabled:false keeps this the ordinary native worker lane under test, with no extra
  // unowned bulk child process in the fixture.
  const pool = createReadPoolClient({
    size: 1, historyReaderContext: context, bulkProcessEnabled: false,
  });
  poolLifecycle.pools.push(pool);
  const plainPool = createReadPoolClient({ size: 1, bulkProcessEnabled: false });
  poolLifecycle.pools.push(plainPool);
  // Acquisition uncertainty is cleared only once BOTH real native worker threads and their exit
  // observations exist -- after the awaited start and BEFORE any request is sent.
  poolLifecycle.startupUncertain = true;
  let started = false;
  try {
    await pool.start();
    const nativeWorker = h1bV3CaptureWorkerExitForTest(poolLifecycle, pool);
    assert.ok(Number(nativeWorker.threadId) > 0, 'the first ordinary client owns a real native worker thread');
    await plainPool.start();
    const plainNativeWorker = h1bV3CaptureWorkerExitForTest(poolLifecycle, plainPool);
    assert.ok(Number(plainNativeWorker.threadId) > 0, 'the second ordinary client owns a real native worker thread');
    started = true;
  } finally {
    if (started) poolLifecycle.startupUncertain = false;
  }
  assert.equal(poolLifecycle.workerExits.length, 2,
    'both real native worker exits were captured synchronously at start, before any request');
  // Caller mutation AFTER construction, plus forged lookalikes inside the request payload.
  context.serverBootId = H1B_V3_BOOT_B_FOR_TEST;
  const payload = {
    contractVersion: 3,
    dbPath: world.dbPath,
    sessionId: 'request-alias',
    rowSourceId: world.sessionId,
    mode: 'messages',
    direction: 'range',
    limit: 20,
    exclusionRows: [],
    serverBootId: H1B_V3_BOOT_B_FOR_TEST,
    historyReaderContext: { serverBootId: H1B_V3_BOOT_B_FOR_TEST },
    requestedHistoryViewProof: { serverBootId: H1B_V3_BOOT_B_FOR_TEST, view: 'forged', population: 'absent' },
    view: 'forged',
  };
  const result = await pool.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  assert.ok(Buffer.isBuffer(result.__resultBuffer), 'the read pool answered with transferred bytes');
  const body = JSON.parse(result.__resultBuffer.toString('utf8'));
  const metadata = result.__resultMetadata;
  const persisted = h1bV3PersistedNamespaceForTest(world.writer, world.sessionId);
  const expectedProof = h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted,
  });

  assert.equal(metadata.contractVersion, 3);
  assert.equal(metadata.status, 'ready');
  assert.equal(metadata.reason, '');
  assert.deepEqual(Object.keys(metadata).sort(),
    ['contractVersion', 'historyViewProof', 'rangeMetrics', 'reason', 'status'],
    'the four existing top-level metadata keys plus the one conditional observation');
  assert.deepEqual(Object.keys(metadata.rangeMetrics).sort(), [...H1B_V3_RANGE_METRIC_KEYS_FOR_TEST].sort(),
    'all twenty existing range metric keys remain');
  assert.deepEqual({ ...metadata.historyViewProof }, expectedProof,
    'the metadata carries the captured boot namespace, never the forged payload fields');
  assert.deepEqual(body.historyViewProof, metadata.historyViewProof,
    'the transferred body and its own metadata agree on the observation');
  assert.equal(Object.isFrozen(body.historyViewProof), false,
    'a JSON-decoded proof is an ordinary non-frozen object -- freeze is not a wire property');
  assert.equal(body.contractVersion, 3);
  assert.equal(body.requestedSessionId, 'request-alias', 'the request alias stays an alias over the wire');
  assert.equal(body.rowSourceId, world.sessionId, 'the transferred body names the actual selected source');
  assert.deepEqual(body.records.map((record) => record.recordKey),
    ['row:prompt-1', 'row:answer-1', 'row:prompt-2', 'row:answer-2']);
  assert.equal(metadata.rangeMetrics.bytes, result.__resultBuffer.length, 'the byte accounting still describes the real buffer');
  assert.equal(metadata.rangeMetrics.sourceRowCount, 4);
  assert.equal(metadata.rangeMetrics.visibleRecordCount, 4);
  assert.equal(metadata.rangeMetrics.proofValid, true);
  for (const key of ['queryMs', 'renderMs', 'workerMs', 'latencyMs']) {
    assert.ok(Number.isFinite(metadata.rangeMetrics[key]), `${key} stays a finite measurement`);
  }

  // A context-less pool omits every optional field even when the payload forges them.
  const plainResult = await plainPool.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  const plainBody = JSON.parse(plainResult.__resultBuffer.toString('utf8'));
  assert.equal(H1B_V3_OBSERVATION_FIELDS_FOR_TEST.some((field) => Object.hasOwn(plainBody, field)), false,
    'no constructor context means no observation field in the body');
  assert.equal(H1B_V3_OBSERVATION_FIELDS_FOR_TEST.some((field) => Object.hasOwn(plainResult.__resultMetadata, field)), false,
    'nor in the metadata, even with forged payload fields');
  assert.deepEqual(Object.keys(plainResult.__resultMetadata).sort(),
    ['contractVersion', 'rangeMetrics', 'reason', 'status'],
    'the context-less metadata keeps its exact legacy four keys');
  assert.deepEqual(plainBody, h1bV3LegacyShapeForTest(body),
    'the context-less client serves the exact same legacy page');

  // Before the range-epoch change: the served observation is the revision-two namespace.
  assert.equal(body.historyViewProof.orderingRevision, persisted.revision);
  assert.equal(persisted.revision, '2', 'the first real commit births revision two');
  assert.equal(body.historyViewProof.serverBootId, H1B_V3_BOOT_A_FOR_TEST,
    'the constructor capture outranks both the caller mutation and the forged payload boot');

  // The ordinary-null target keeps content, reporting an own null in body AND metadata.
  const nullResult = await pool.request('buildSessionMessagesPageResponseFromRows', {
    ...payload, dbPath: nullWorld.dbPath, rowSourceId: nullWorld.sessionId,
  });
  const nullBody = JSON.parse(nullResult.__resultBuffer.toString('utf8'));
  assert.equal(nullBody.result.status, 'ready', 'a missing namespace still serves the real content');
  assert.deepEqual(nullBody.records.map((record) => record.recordKey),
    ['row:prompt-1', 'row:answer-1', 'row:prompt-2', 'row:answer-2']);
  assert.ok(Object.hasOwn(nullBody, 'historyViewProof'));
  assert.strictEqual(nullBody.historyViewProof, null, 'an unqualified namespace is an own null, not a marker');
  assert.equal(Object.hasOwn(nullBody, 'historyViewProofError'), false, 'a missing namespace is not a failure diagnostic');
  assert.strictEqual(nullResult.__resultMetadata.historyViewProof, null, 'the metadata carries the same own null');
  assert.equal(Object.hasOwn(nullResult.__resultMetadata, 'historyViewProofError'), false);

  // A REAL placement commit advances the range epoch: the page's own RANGE edge (the four rows fit
  // one page, so there is no older edge) becomes a TARGET-only observation after the rekey.
  world.batch(H1B_V3_REKEYED_ROWS_FOR_TEST, 1_700_500_000_400);
  const afterRekey = h1bV3PersistedNamespaceForTest(world.writer, world.sessionId);
  assert.equal(afterRekey.revision, '3', 'the real placement commit advanced the persisted revision');
  assert.ok(body.page.rangeCursor, 'the served page carries the real range edge this replay uses');
  const staleResult = await pool.request('buildSessionMessagesPageResponseFromRows', {
    ...payload, direction: 'range', cursor: body.page.rangeCursor,
  });
  const staleBody = JSON.parse(staleResult.__resultBuffer.toString('utf8'));
  assert.equal(staleResult.__resultMetadata.status, 'range-invalidated');
  assert.equal(staleResult.__resultMetadata.reason, 'rangeEpoch');
  assert.equal(staleBody.result.status, 'range-invalidated');
  assert.equal(Object.hasOwn(staleBody, 'historyViewProof'), false, 'an invalidation carries no served view');
  assert.ok(Object.hasOwn(staleBody, 'resumeHistoryViewProof'));
  assert.deepEqual(staleResult.__resultMetadata.resumeHistoryViewProof, staleBody.resumeHistoryViewProof,
    'the invalidation target has body/metadata parity too');
  assert.deepEqual({ ...staleBody.resumeHistoryViewProof }, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted: afterRekey,
  }), 'the target names the current persisted namespace of the actual row source');

  // The ordinary content/ping/drain paths stay usable. This repeat runs AFTER the rekey, so it must
  // reflect the ADVANCED revision (snapshot semantics: a fresh read is a fresh namespace), with the
  // SAME captured boot -- never the pre-rekey proof.
  const repeated = await pool.request('buildSessionMessagesPageResponseFromRows', { ...payload });
  const repeatedProof = JSON.parse(repeated.__resultBuffer.toString('utf8')).historyViewProof;
  assert.deepEqual({ ...repeatedProof }, h1bV3ExpectedProofForTest({
    serverBootId: H1B_V3_BOOT_A_FOR_TEST, sessionId: world.sessionId, persisted: afterRekey,
  }), 'a repeated read reports the namespace it actually read, independently of the earlier one');
  assert.deepEqual(repeatedProof, staleBody.resumeHistoryViewProof,
    'the invalidation target and the next fresh read agree on the CURRENT namespace');
  assert.equal(repeatedProof.orderingRevision,
    h1bV3PersistedNamespaceForTest(world.writer, world.sessionId).revision,
    'the repeated read matches an independent native SQL read of the same world');
  assert.notEqual(repeatedProof.orderingRevision, body.historyViewProof.orderingRevision,
    'the revision really advanced between the two reads');
  assert.equal(repeatedProof.serverBootId, H1B_V3_BOOT_A_FOR_TEST, 'the captured boot does not move');
  assert.notEqual(repeatedProof.serverBootId, H1B_V3_BOOT_B_FOR_TEST);
  const drained = await pool.request('drain', {});
  assert.equal(drained.ok, true, 'the existing drain op stays usable');
  assert.deepEqual(await pool.request('ping', { ts: 71 }), { pong: true, ts: 71 },
    'the existing ping op keeps its exact old shape');
});
