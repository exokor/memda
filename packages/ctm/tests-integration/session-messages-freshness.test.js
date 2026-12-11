'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { ensureConversationStoreV2, commitConversationBatchV2 } = require('../lib/conversation-store-v2');

const SID = 'v2-hwm-session';

function commitItems(db, items, nowMs) {
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: `claude:${SID}`, provider: 'claude', sourceFingerprint: `fp-${SID}`,
      byteOffset: items.length, sourceSize: items.length, parserVersion: 2,
    },
    nowMs,
  });
}

function item(index, createdAtMs) {
  return {
    stableKey: `item-${index}`, sessionId: SID, turnId: 'turn-0',
    kind: index === 0 ? 'user_prompt' : 'assistant_final', provenance: index === 0 ? 'human' : '',
    text: `row ${index}`, provider: 'claude', model: null, createdAtMs,
    positionKey: `pos-${String(index).padStart(6, '0')}`,
  };
}

// Conversation-view:
// the durable v2 store is the ONLY history source, so the cold read-pool HWM --
// the cache freshness token -- is derived from conversation_text_items_v2 + placement, and
// must change whenever durable v2 rows advance. (This test used to seed the retired
// session_message_rows table.)
test('cold read-pool HWM uses the v2 store and changes when durable rows advance', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-msg-hwm-'));
  const dbPath = path.join(tmpDir, 'task-manager.db');
  const db = new Database(dbPath);
  ensureConversationStoreV2(db);
  const t0 = Date.parse('2026-07-31T10:00:00.000Z');
  commitItems(db, [item(0, t0)], t0 + 1000);

  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10_000 });
  try {
    await pool.start();
    const first = await pool.request('getSessionMessagesHwm', { dbPath, sessionId: SID });
    assert.equal(first.sourceAuthority, 'v2');
    assert.equal(first.rowCount, 1);
    assert.equal(first.maxRowId, 1, 'maxRowId is the v2 item_id (global-item-id space)');
    assert.equal(first.rowMaxTimestamp, '2026-07-31T10:00:00.000Z');

    commitItems(db, [item(1, t0 + 60_000)], t0 + 61_000);
    const second = await pool.request('getSessionMessagesHwm', { dbPath, sessionId: SID });
    assert.equal(second.sourceAuthority, 'v2');
    assert.equal(second.rowCount, 2);
    assert.equal(second.maxRowId, 2);
    assert.equal(second.rowMaxTimestamp, '2026-07-31T10:01:00.000Z');
    assert.notEqual(`${first.projectionEpoch}:${first.maxRowId}`, `${second.projectionEpoch}:${second.maxRowId}`,
      'the cache freshness token must change when durable rows advance');
  } finally {
    await pool.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('a database with no v2 store reports the empty HWM instead of reading a retired row table', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-msg-hwm-legacy-'));
  const dbPath = path.join(tmpDir, 'task-manager.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      timestamp TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO session_message_rows (ctm_session_id, message_index, timestamp)
      VALUES ('legacy-only', 0, '2026-07-31T10:00:00.000Z');
  `);
  const pool = createReadPoolClient({ size: 1, requestTimeoutMs: 10_000 });
  try {
    await pool.start();
    const hwm = await pool.request('getSessionMessagesHwm', { dbPath, sessionId: 'legacy-only' });
    assert.equal(hwm.rowCount, 0, 'the retired session_message_rows table is never a HWM source');
    assert.equal(hwm.maxRowId, 0);
    assert.equal(hwm.maxMessageIndex, -1);
    assert.equal(hwm.rowMaxTimestamp, '');
    assert.equal(hwm.projectionEpoch, 0);
  } finally {
    await pool.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
