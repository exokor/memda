'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Database = require('better-sqlite3');

const {
  DEFAULT_SESSION_PAGE_BYTES,
  HARD_SESSION_PAGE_BYTES,
  decodeSessionPageCursor,
  encodeSessionPageCursor,
  getSessionPageMetrics,
  readSessionEnvelopePage,
  resetSessionPageMetrics,
} = require('../memory/session-context-page');
const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('@memda/ctm/lib/conversation-store-v2');

const CURSOR_SECRET = 'test-only-session-range-secret';

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-session-page-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  ensureConversationStoreV2(db);
  return {
    db,
    dbPath,
    close() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function seed(db, sessionId, turns) {
  const items = [];
  let position = 0;
  for (const turn of turns) {
    for (let index = 0; index < turn.messages.length; index += 1) {
      const message = turn.messages[index];
      items.push({
        stableKey: `${sessionId}:${turn.id}:${index}`,
        sessionId,
        turnId: turn.id,
        kind: message.kind || (index === 0 ? 'user_prompt' : 'assistant_final'),
        provenance: (message.kind || (index === 0 ? 'user_prompt' : 'assistant_final')) === 'user_prompt' ? 'human' : '',
        text: message.text,
        provider: 'claude',
        model: index === 0 ? null : 'opus',
        createdAtMs: 1_700_000_000_000 + position,
        positionKey: String(position).padStart(12, '0'),
      });
      position += 1;
    }
  }
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: `claude:${sessionId}`,
      provider: 'claude',
      sourceFingerprint: `fp:${sessionId}`,
      byteOffset: items.length,
      sourceSize: items.length,
      parserVersion: 2,
    },
  });
}

test('session page cursor is opaque, signed, and bound to the requested range', () => {
  const token = encodeSessionPageCursor({
    sessionId: 's-1', generation: 2, direction: 'older',
    orderKey: '0009', stableKey: 'stable-9',
  }, { secret: CURSOR_SECRET });
  assert.equal(typeof token, 'string');
  assert.equal(token.includes('stable-9'), false);

  const decoded = decodeSessionPageCursor(token, {
    secret: CURSOR_SECRET, sessionId: 's-1', generation: 2, direction: 'older',
  });
  assert.equal(decoded.ok, true);
  assert.equal(decoded.cursor.orderKey, '0009');

  const tampered = `${token.slice(0, -1)}${token.endsWith('a') ? 'b' : 'a'}`;
  assert.deepEqual(decodeSessionPageCursor(tampered, {
    secret: CURSOR_SECRET, sessionId: 's-1', generation: 2, direction: 'older',
  }), { ok: false, reason: 'invalid_cursor', field: 'signature' });

  assert.deepEqual(decodeSessionPageCursor(token, {
    secret: CURSOR_SECRET, sessionId: 's-2', generation: 2, direction: 'older',
  }), { ok: false, reason: 'cursor_stale', field: 'session_id', current_generation: 2 });
  assert.deepEqual(decodeSessionPageCursor(token, {
    secret: CURSOR_SECRET, sessionId: 's-1', generation: 3, direction: 'older',
  }), { ok: false, reason: 'cursor_stale', field: 'generation', current_generation: 3 });
});

test('newest and older pages are turn-atomic, monotonic, and source bounded', () => {
  resetSessionPageMetrics();
  const fx = fixture();
  try {
    seed(fx.db, 'session-a', [
      { id: 't1', messages: [{ text: 'one user' }, { text: 'one answer' }] },
      { id: 't2', messages: [{ text: 'two user' }, { text: 'two answer' }] },
      { id: 't3', messages: [{ text: 'three user' }, { text: 'three answer' }] },
      { id: 't4', messages: [{ text: 'four user' }, { text: 'four answer' }] },
    ]);

    const seenSql = [];
    const tracedDb = new Proxy(fx.db, {
      get(target, key) {
        if (key !== 'prepare') return Reflect.get(target, key, target);
        return (sql) => {
          seenSql.push(String(sql));
          return target.prepare(sql);
        };
      },
    });

    const newest = readSessionEnvelopePage(tracedDb, {
      session_id: 'session-a', direction: 'older', turn_limit: 2,
      byte_limit: 32 * 1024, cursor_secret: CURSOR_SECRET,
    });
    assert.equal(newest.ok, true);
    assert.deepEqual(newest.messages.map((row) => row.turn_id), ['t3', 't3', 't4', 't4']);
    assert.equal(newest.has_more, true);
    assert.equal(typeof newest.next_cursor, 'string');
    assert.equal(newest.range.direction, 'older');
    assert.ok(newest.coverage_proof);

    const older = readSessionEnvelopePage(fx.db, {
      session_id: 'session-a', direction: 'older', turn_limit: 2,
      byte_limit: 32 * 1024, cursor: newest.next_cursor,
      cursor_secret: CURSOR_SECRET,
    });
    assert.equal(older.ok, true);
    assert.deepEqual(older.messages.map((row) => row.turn_id), ['t1', 't1', 't2', 't2']);
    assert.equal(older.has_more, false);
    assert.equal(new Set([...newest.messages, ...older.messages].map((row) => row.stable_key)).size, 8);
    assert.equal(seenSql.some((sql) => /COUNT\s*\(/i.test(sql)), false);
    assert.equal(seenSql.filter((sql) => /conversation_text_items_v2/i.test(sql))
      .every((sql) => /LIMIT/i.test(sql)), true);
    const metrics = getSessionPageMetrics();
    assert.ok(metrics.source_rows <= metrics.returned_envelopes * 2);
    assert.ok(metrics.max_source_rows <= 6);
  } finally {
    fx.close();
  }
});

test('byte governor charges encoded UTF-8 JSON and stops before a complete turn', () => {
  const fx = fixture();
  try {
    seed(fx.db, 'session-unicode', [
      { id: 't1', messages: [{ text: '😀\\"'.repeat(100) }, { text: '答'.repeat(100) }] },
      { id: 't2', messages: [{ text: 'second user' }, { text: 'second answer' }] },
      { id: 't3', messages: [{ text: 'third user' }, { text: 'third answer' }] },
    ]);
    const oneTurn = readSessionEnvelopePage(fx.db, {
      session_id: 'session-unicode', direction: 'older', turn_limit: 3,
      byte_limit: 2500, cursor_secret: CURSOR_SECRET,
    });
    assert.equal(oneTurn.ok, true);
    assert.ok(oneTurn.encoded_bytes <= 2500, `${oneTurn.encoded_bytes} exceeded budget`);
    const byTurn = new Map();
    for (const message of oneTurn.messages) {
      byTurn.set(message.turn_id, (byTurn.get(message.turn_id) || 0) + 1);
    }
    assert.equal(
      [...byTurn.values()].every((count) => count === 2),
      true,
      JSON.stringify({ counts: [...byTurn.entries()], page: oneTurn }),
    );
    assert.equal(Buffer.byteLength(JSON.stringify(oneTurn), 'utf8'), oneTurn.encoded_bytes);
    assert.equal(oneTurn.has_more, true);
    assert.equal(oneTurn.truncated_reason, 'byte_limit');
  } finally {
    fx.close();
  }
});

test('one oversized envelope becomes a bounded canonical-source descriptor', () => {
  const fx = fixture();
  try {
    const largeText = 'x'.repeat(2 * 1024 * 1024);
    fx.db.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key,session_id,turn_id,kind,text,content_hash,provider,model,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?)
    `).run('session-large:t1:0', 'session-large', 't1', 'assistant_final', largeText,
      Buffer.alloc(32, 1), 'claude', 'opus', 1_700_000_000_000);
    fx.db.prepare(`
      INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
      VALUES (?,?,?,1)
    `).run('session-large', 'session-large:t1:0', '000000000000');
    const page = readSessionEnvelopePage(fx.db, {
      session_id: 'session-large', direction: 'older', turn_limit: 1,
      byte_limit: 2048, cursor_secret: CURSOR_SECRET,
    });
    assert.equal(page.ok, true);
    assert.ok(page.encoded_bytes <= 2048);
    assert.equal(page.messages.length, 1);
    assert.equal(page.messages[0].content, undefined);
    assert.equal(page.messages[0].omitted, true);
    assert.equal(page.messages[0].payload.details_available_from, 'canonical_provider_transcript');
    assert.ok(page.messages[0].payload.raw_bytes > 2_000_000);
    assert.equal(JSON.stringify(page).includes('x'.repeat(1000)), false);
  } finally {
    fx.close();
  }
});

test('page budgets have a 512 KiB default and a 3 MiB hard ceiling', () => {
  assert.equal(DEFAULT_SESSION_PAGE_BYTES, 512 * 1024);
  assert.equal(HARD_SESSION_PAGE_BYTES, 3 * 1024 * 1024);
});

test('deadline and DB busy failures are typed, retryable, and privacy-safe in metrics', () => {
  resetSessionPageMetrics();
  const deadline = readSessionEnvelopePage({ prepare() { throw new Error('must not query'); } }, {
    session_id: 'deadline-session', now_ms: 100, now: () => 101, deadline_ms: 1,
  });
  assert.equal(deadline.ok, false);
  assert.equal(deadline.reason, 'range_deadline_exceeded');
  assert.equal(deadline.retryable, true);

  const busy = readSessionEnvelopePage({
    prepare(sql) {
      if (/conversation_session_generation_v2/.test(sql)) return { get: () => ({ generation: 2 }) };
      throw new Error('database is locked');
    },
  }, { session_id: 'busy-session' });
  assert.equal(busy.ok, false);
  assert.equal(busy.reason, 'range_db_busy');
  assert.equal(busy.retryable, true);

  const metrics = getSessionPageMetrics();
  assert.equal(metrics.requests, 2);
  assert.equal(metrics.failures.range_deadline_exceeded, 1);
  assert.equal(metrics.failures.range_db_busy, 1);
  assert.equal(JSON.stringify(metrics).includes('deadline-session'), false);
  assert.equal(JSON.stringify(metrics).includes('busy-session'), false);
});

test('append-only growth preserves cursors while a rewrite advances generation', () => {
  const fx = fixture();
  try {
    seed(fx.db, 'session-generation', [
      { id: 't1', messages: [{ text: 'one user' }, { text: 'one answer' }] },
      { id: 't2', messages: [{ text: 'two user' }, { text: 'two answer' }] },
    ]);
    const first = readSessionEnvelopePage(fx.db, {
      session_id: 'session-generation', turn_limit: 1, byte_limit: 8192,
      cursor_secret: CURSOR_SECRET,
    });
    assert.equal(first.ok, true);
    assert.equal(first.generation, 2);

    commitConversationBatchV2(fx.db, {
      items: [{
        stableKey: 'session-generation:t3:0', sessionId: 'session-generation', turnId: 't3',
        kind: 'user_prompt', provenance: 'human', text: 'source rewritten', provider: 'claude', model: null,
        createdAtMs: 1_700_000_000_100, positionKey: '000000000004',
      }],
      cursor: {
        sourceId: 'claude:session-generation', provider: 'claude',
        sourceFingerprint: 'append-fingerprint', byteOffset: 5, sourceSize: 5, parserVersion: 2,
      },
    });
    const afterAppend = readSessionEnvelopePage(fx.db, {
      session_id: 'session-generation', turn_limit: 1, byte_limit: 8192,
      cursor: first.next_cursor, cursor_secret: CURSOR_SECRET,
    });
    assert.equal(afterAppend.ok, true);
    assert.equal(afterAppend.generation, 2);

    commitConversationBatchV2(fx.db, {
      items: [{
        stableKey: 'session-generation:t1:0', sessionId: 'session-generation', turnId: 't1',
        kind: 'user_prompt', provenance: 'human', text: 'one user corrected', provider: 'claude', model: null,
        createdAtMs: 1_700_000_000_000, positionKey: '000000000000',
      }],
      cursor: {
        sourceId: 'claude:session-generation', provider: 'claude',
        sourceFingerprint: 'rewrite-fingerprint', byteOffset: 5, sourceSize: 5, parserVersion: 2,
      },
    });
    const stale = readSessionEnvelopePage(fx.db, {
      session_id: 'session-generation', turn_limit: 1, byte_limit: 8192,
      cursor: first.next_cursor, cursor_secret: CURSOR_SECRET,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'cursor_stale');
    assert.equal(stale.field, 'generation');
    assert.equal(stale.current_generation, 3);
    assert.equal(typeof stale.recovery_cursor, 'string');
    const recovered = readSessionEnvelopePage(fx.db, {
      session_id: 'session-generation', turn_limit: 1, byte_limit: 8192,
      cursor: stale.recovery_cursor, cursor_secret: CURSOR_SECRET,
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.messages.at(-1).turn_id, 't3');
  } finally {
    fx.close();
  }
});

test('a newly discovered item behind an issued cursor advances projection generation', () => {
  const fx = fixture();
  try {
    seed(fx.db, 'session-backfill', [
      { id: 't1', messages: [{ text: 'one user' }, { text: 'one answer' }] },
      { id: 't2', messages: [{ text: 'two user' }, { text: 'two answer' }] },
    ]);
    const first = readSessionEnvelopePage(fx.db, {
      session_id: 'session-backfill', turn_limit: 1, byte_limit: 8192,
      cursor_secret: CURSOR_SECRET,
    });
    assert.equal(first.generation, 2);

    commitConversationBatchV2(fx.db, {
      items: [{
        stableKey: 'session-backfill:late-discovery', sessionId: 'session-backfill',
        turnId: 't1-backfill', kind: 'assistant_context_summary', text: 'late older context',
        provider: 'claude', model: 'opus', createdAtMs: 1_700_000_000_050,
        positionKey: '000000000001~',
      }],
      cursor: {
        sourceId: 'claude:session-backfill', provider: 'claude',
        sourceFingerprint: 'backfill-fingerprint', byteOffset: 5, sourceSize: 5, parserVersion: 2,
      },
    });

    const stale = readSessionEnvelopePage(fx.db, {
      session_id: 'session-backfill', turn_limit: 1, byte_limit: 8192,
      cursor: first.next_cursor, cursor_secret: CURSOR_SECRET,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'cursor_stale');
    assert.equal(stale.current_generation, 3);
  } finally {
    fx.close();
  }
});

test('a turn larger than the hard row window is represented once, never partially', () => {
  const fx = fixture();
  try {
    const insertItem = fx.db.prepare(`
      INSERT INTO conversation_text_items_v2
        (stable_key,session_id,turn_id,kind,text,content_hash,provider,model,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?)
    `);
    const insertPlacement = fx.db.prepare(`
      INSERT INTO conversation_item_placement_v2(session_id,stable_key,position_key,visible)
      VALUES (?,?,?,1)
    `);
    fx.db.transaction(() => {
      for (let index = 0; index < 5001; index += 1) {
        const stableKey = `giant:${index}`;
        insertItem.run(
          stableKey, 'session-giant-turn', 'giant-turn', 'assistant_progress_summary',
          `progress ${index}`, Buffer.alloc(32, index % 251), 'claude', 'opus', index + 1,
        );
        insertPlacement.run('session-giant-turn', stableKey, String(index).padStart(12, '0'));
      }
      for (let index = 0; index < 2; index += 1) {
        const stableKey = `newest:${index}`;
        insertItem.run(
          stableKey, 'session-giant-turn', 'newest-turn',
          index === 0 ? 'user_prompt' : 'assistant_final', `newest ${index}`,
          Buffer.alloc(32, 252 + index), 'claude', index ? 'opus' : null, 6000 + index,
        );
        insertPlacement.run('session-giant-turn', stableKey, String(5001 + index).padStart(12, '0'));
      }
    })();

    const newest = readSessionEnvelopePage(fx.db, {
      session_id: 'session-giant-turn', turn_limit: 1, byte_limit: 8192,
      cursor_secret: CURSOR_SECRET,
    });
    assert.deepEqual(newest.messages.map((message) => message.turn_id), ['newest-turn', 'newest-turn']);

    const giant = readSessionEnvelopePage(fx.db, {
      session_id: 'session-giant-turn', turn_limit: 1, byte_limit: 8192,
      cursor: newest.next_cursor, cursor_secret: CURSOR_SECRET,
    });
    assert.equal(giant.ok, true);
    assert.equal(giant.messages.length, 1);
    assert.equal(giant.messages[0].kind, 'turn_stub');
    assert.equal(giant.messages[0].turn_id, 'giant-turn');
    assert.equal(giant.messages[0].omission_reason, 'turn_exceeds_row_budget');
    assert.equal(giant.has_more, true);
    assert.equal(typeof giant.next_cursor, 'string');

    const exhausted = readSessionEnvelopePage(fx.db, {
      session_id: 'session-giant-turn', turn_limit: 1, byte_limit: 8192,
      cursor: giant.next_cursor, cursor_secret: CURSOR_SECRET,
    });
    assert.equal(exhausted.ok, true);
    assert.deepEqual(exhausted.messages, []);
    assert.equal(exhausted.has_more, false);
  } finally {
    fx.close();
  }
});

test('a projection rewrite racing the row query fails closed with a recovery cursor', () => {
  const fx = fixture();
  try {
    seed(fx.db, 'session-race', [
      { id: 't1', messages: [{ text: 'one user' }, { text: 'one answer' }] },
    ]);
    let generationReads = 0;
    const racingDb = new Proxy(fx.db, {
      get(target, key) {
        if (key !== 'prepare') return Reflect.get(target, key, target);
        return (sql) => {
          if (/SELECT generation FROM conversation_session_generation_v2/.test(String(sql))) {
            return { get: () => ({ generation: ++generationReads === 1 ? 2 : 3 }) };
          }
          return target.prepare(sql);
        };
      },
    });

    const page = readSessionEnvelopePage(racingDb, {
      session_id: 'session-race', turn_limit: 1, byte_limit: 8192,
      cursor_secret: CURSOR_SECRET,
    });
    assert.equal(page.ok, false);
    assert.equal(page.reason, 'cursor_stale');
    assert.equal(page.field, 'generation');
    assert.equal(page.current_generation, 3);
    assert.equal(typeof page.recovery_cursor, 'string');
    assert.deepEqual(page.messages, []);
  } finally {
    fx.close();
  }
});
