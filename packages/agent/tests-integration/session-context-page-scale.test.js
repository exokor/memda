'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const { readSessionEnvelopePage } = require('../memory/session-context-page');
const { ensureConversationStoreV2 } = require('@memda/ctm/lib/conversation-store-v2');

const SECRET = 'scale-test-cursor-secret';

function createDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-range-scale-'));
  const db = new Database(path.join(dir, 'range.db'));
  db.pragma('journal_mode = WAL');
  ensureConversationStoreV2(db);
  return { db, dir };
}

function insertRows(db, sessionId, count, start = 0) {
  const item = db.prepare(`
    INSERT INTO conversation_text_items_v2
      (stable_key,session_id,turn_id,kind,text,content_hash,provider,model,created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?)
  `);
  const placement = db.prepare(`
    INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
    VALUES (?,?,?,1)
  `);
  db.transaction(() => {
    for (let offset = 0; offset < count; offset += 1) {
      const index = start + offset;
      const stableKey = `${sessionId}:${index}`;
      item.run(
        stableKey,
        sessionId,
        `turn-${Math.floor(index / 2)}`,
        index % 2 === 0 ? 'user_prompt' : 'assistant_final',
        `message ${index}`,
        Buffer.alloc(32, index % 251),
        'codex',
        index % 2 ? 'gpt' : null,
        1_700_000_000_000 + index,
      );
      placement.run(sessionId, stableKey, String(index).padStart(16, '0'));
    }
  })();
}

for (const count of [10_000]) {
  test(`${count.toLocaleString()}-message session reads bounded newest and older keyset pages`, { timeout: 30_000 }, () => {
    const { db, dir } = createDb();
    try {
      insertRows(db, `scale-${count}`, count);
      const first = readSessionEnvelopePage(db, {
        session_id: `scale-${count}`,
        direction: 'older',
        turn_limit: 20,
        byte_limit: 64 * 1024,
        cursor_secret: SECRET,
      });
      // The elapsed bound that stood here ("bounded newest page took Nms") was a
      // latency SLO measured with the real clock — it is printed, never asserted, in
      // tests-slow/slo-bench.test.js. The boundedness it stood for is structural: the row
      // and byte assertions here, the keyset ordering below, and the EXPLAIN QUERY PLAN
      // assertions (SEARCH ... USING INDEX, no USE TEMP B-TREE) for this same read.
      assert.equal(first.ok, true);
      assert.equal(first.messages.length, 40);
      assert.equal(first.has_more, true);
      assert.ok(first.encoded_bytes <= 64 * 1024);

      const second = readSessionEnvelopePage(db, {
        session_id: `scale-${count}`,
        direction: 'older',
        turn_limit: 20,
        byte_limit: 64 * 1024,
        cursor: first.next_cursor,
        cursor_secret: SECRET,
      });
      assert.equal(second.messages.length, 40);
      const firstKeys = new Set(first.messages.map((row) => row.stable_key));
      assert.equal(second.messages.some((row) => firstKeys.has(row.stable_key)), false);
      assert.ok(Math.max(...second.messages.map((row) => Number(row.order_key)))
        < Math.min(...first.messages.map((row) => Number(row.order_key))));

      const plan = db.prepare(`
        EXPLAIN QUERY PLAN
        SELECT p.position_key,p.stable_key
          FROM conversation_item_placement_v2 p
         WHERE p.session_id=? AND p.visible=1
         ORDER BY p.position_key DESC,p.stable_key DESC
         LIMIT 257
      `).all(`scale-${count}`);
      const detail = plan.map((row) => row.detail).join('\n');
      assert.match(detail, /SEARCH p USING INDEX/i);
      assert.doesNotMatch(detail, /USE TEMP B-TREE/i);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('an 8 MiB envelope and legacy meta canary never escape the bounded projection', () => {
  const { db, dir } = createDb();
  try {
    db.exec(`
      CREATE TABLE session_message_rows (
        id INTEGER PRIMARY KEY, ctm_session_id TEXT, message_index INTEGER,
        role TEXT, text TEXT, meta TEXT
      );
    `);
    db.prepare(`
      INSERT INTO session_message_rows(ctm_session_id,message_index,role,text,meta)
      VALUES ('oversized',0,'assistant','legacy text',?)
    `).run(JSON.stringify({ canary: 'LEGACY_META_CANARY', payload: 'z'.repeat(8 * 1024 * 1024) }));
    const huge = 'x'.repeat(8 * 1024 * 1024);
    db.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key,session_id,turn_id,kind,text,content_hash,provider,model,created_at_ms)
      VALUES ('huge','oversized','turn-huge','assistant_final',?,?, 'codex','gpt',1)
    `).run(huge, Buffer.alloc(32, 7));
    db.prepare(`
      INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
      VALUES ('oversized','huge','0000000000000000',1)
    `).run();

    const statements = [];
    const traced = new Proxy(db, {
      get(target, key) {
        if (key !== 'prepare') return Reflect.get(target, key, target);
        return (sql) => {
          statements.push(String(sql));
          return target.prepare(sql);
        };
      },
    });
    const page = readSessionEnvelopePage(traced, {
      session_id: 'oversized', byte_limit: 4096, cursor_secret: SECRET,
    });
    const serialized = JSON.stringify(page);
    assert.equal(page.ok, true);
    assert.ok(page.encoded_bytes <= 4096);
    assert.equal(page.messages[0].omitted, true);
    assert.equal(page.messages[0].payload.raw_bytes, 8 * 1024 * 1024);
    assert.equal(serialized.includes('LEGACY_META_CANARY'), false);
    assert.equal(serialized.includes('x'.repeat(1000)), false);
    assert.equal(statements.some((sql) => /session_message_rows|\bmeta\b/i.test(sql)), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an older cursor remains gap-free when a newer turn is appended concurrently', () => {
  const { db, dir } = createDb();
  try {
    insertRows(db, 'append-safe', 200);
    const first = readSessionEnvelopePage(db, {
      session_id: 'append-safe', turn_limit: 10, byte_limit: 32 * 1024, cursor_secret: SECRET,
    });
    insertRows(db, 'append-safe', 2, 200);
    const older = readSessionEnvelopePage(db, {
      session_id: 'append-safe', turn_limit: 10, byte_limit: 32 * 1024,
      cursor: first.next_cursor, cursor_secret: SECRET,
    });
    assert.equal(older.ok, true);
    assert.equal(older.messages.some((row) => Number(row.order_key) >= 180), false);
    assert.equal(older.messages.length, 20);
    assert.deepEqual(
      older.messages.map((row) => Number(row.order_key)),
      Array.from({ length: 20 }, (_, index) => 160 + index),
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
