'use strict';

// getSelectedMemdaHistoryWindow must select a store by freshness (max row timestamp) first, not
// by row count or migration state alone. A session had a handful of legacy rows ending
// later than a larger set of v2 rows; because the legacy count was the smaller one the old coverage
// check served the STALER v2-partial page
// and the newest prompt vanished from the rendered transcript.
//
// Conversation-view: the legacy row store this freshness tiebreaker used to
// weigh against v2 is gone (v23 dropped the table; db.js refuses its DDL) — _legacyMemdaTotal
// and _legacyMaxTimestampMs in lib/session-messages-page.js now always report 0/null, so
// legacyCoversReadableV2 and the freshness comparison below can never select 'legacy' again,
// no matter how many rows a `session_message_rows` table (still hand-built here to prove that)
// holds or how fresh its timestamps are. The tests below were rewritten from "legacy wins" to
// "v2 (or v2-partial) always wins" to pin exactly that retirement, rather than deleted, since
// the freshness-vs-rowcount selection logic they exercise between v2 states is still live.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('../lib/conversation-store-v2');
const {
  ensureMemdaHistoryCutoverV2,
} = require('../lib/memda-history-cutover-v2');
const {
  getSelectedMemdaHistoryWindow,
} = require('../lib/session-messages-page');

function fixture() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  ensureMemdaHistoryCutoverV2(db);
  db.exec(`
    CREATE TABLE session_message_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ctm_session_id TEXT NOT NULL,
      message_index INTEGER NOT NULL,
      role TEXT,
      text TEXT,
      timestamp TEXT,
      meta TEXT,
      source_path TEXT NOT NULL DEFAULT '',
      byte_start INTEGER NOT NULL DEFAULT 0,
      byte_end INTEGER NOT NULL DEFAULT 0,
      message_uuid TEXT NOT NULL DEFAULT '',
      order_key TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'conversation',
      UNIQUE(ctm_session_id, message_index)
    );
    CREATE INDEX idx_session_message_rows_order_v2
      ON session_message_rows(ctm_session_id, order_key, message_uuid);
    CREATE TABLE session_message_rows_generations (
      ctm_session_id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE conversation_projection_state (
      ctm_session_id TEXT PRIMARY KEY,
      projection_epoch INTEGER NOT NULL DEFAULT 0,
      ordering_epoch INTEGER NOT NULL DEFAULT 0
    );
  `);
  return db;
}

function v2Items(sessionId, count, { prefix = 'v2', startMs = 1_700_000_000_000 } = {}) {
  return Array.from({ length: count }, (_, index) => ({
    stableKey: `${prefix}-${String(index).padStart(3, '0')}`,
    sessionId,
    turnId: `turn-${Math.floor(index / 2)}`,
    kind: index % 2 === 0 ? 'user_prompt' : 'assistant_final',
    provenance: index % 2 === 0 ? 'human' : '',
    text: `${prefix} message ${index}`,
    provider: 'memda',
    model: 'fixture',
    createdAtMs: startMs + index,
    positionKey: `pos-${String(index).padStart(6, '0')}`,
  }));
}

function seedV2(db, sessionId, items) {
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: `memda:${sessionId}`,
      provider: 'memda',
      sourceFingerprint: `fingerprint:${sessionId}`,
      byteOffset: 100,
      sourceSize: 100,
      parserVersion: 2,
    },
    snapshotComplete: true,
    snapshotSessionId: sessionId,
    nowMs: 1_700_000_100_000,
  });
}

function seedCutover(db, sessionId, state, options = {}) {
  db.prepare(`
    INSERT INTO conversation_session_cutover_v2 (
      session_id,source_id,state,import_generation,
      verified_source_fingerprint,verified_source_size,verified_parser_version,
      verified_visible_count,verified_visible_digest,updated_at_ms,activated_at_ms
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
  `).run(
    sessionId,
    `memda:${sessionId}`,
    state,
    options.generation ?? 1,
    options.verified === false ? '' : `fingerprint:${sessionId}`,
    options.verified === false ? 0 : (options.sourceSize ?? 100),
    options.verified === false ? 0 : 2,
    options.verified === false ? 0 : (options.visibleCount ?? 0),
    options.verified === false ? '' : (options.visibleDigest ?? 'proof'),
    1_700_000_100_000,
    state === 'active' ? 1_700_000_100_000 : null,
  );
}

// texts entries may be either a plain string (default timestamp spacing) or
// { text, timestamp } to pin an exact ISO-8601 timestamp per row.
function seedLegacy(db, sessionId, entries, { baseMs = 1_700_000_000_000 } = {}) {
  const insert = db.prepare(`INSERT INTO session_message_rows (
    ctm_session_id,message_index,role,text,timestamp,meta,message_uuid,order_key,kind
  ) VALUES (?,?,?,?,?,?,?,?,?)`);
  entries.forEach((entry, index) => {
    const text = typeof entry === 'string' ? entry : entry.text;
    const timestamp = typeof entry === 'string'
      ? new Date(baseMs + index).toISOString()
      : entry.timestamp;
    insert.run(
      sessionId,
      index,
      index % 2 === 0 ? 'user' : 'assistant',
      text,
      timestamp,
      null,
      `legacy-${index}`,
      `legacy-order-${String(index).padStart(3, '0')}`,
      'conversation',
    );
  });
  db.prepare(`INSERT INTO session_message_rows_generations(ctm_session_id,generation)
    VALUES (?,1)`).run(sessionId);
  db.prepare(`INSERT INTO conversation_projection_state(
    ctm_session_id,projection_epoch,ordering_epoch
  ) VALUES (?,1,1)`).run(sessionId);
}

test('(retired): a session whose legacy rows are fresher than its v2 rows still always serves v2', () => {
  const db = fixture();
  try {
    const sessionId = 'sess-a1b2c3';
    // 32 v2 rows ending 2026-01-10T00:00:00Z.
    const v2End = Date.parse('2026-01-10T00:00:00.000Z');
    const items = v2Items(sessionId, 32, { prefix: 'stale-v2', startMs: v2End - 31 });
    seedV2(db, sessionId, items);
    // 17 legacy rows ending 2026-01-12T00:00:00Z (newest prompt + error turn) -- this store is
    // no longer a candidate source at all; its presence must not change the outcome.
    const legacyEnd = Date.parse('2026-01-12T00:00:00.000Z');
    const legacyEntries = Array.from({ length: 17 }, (_, index) => ({
      text: `legacy row ${index}`,
      timestamp: new Date(legacyEnd - (16 - index)).toISOString(),
    }));
    seedLegacy(db, sessionId, legacyEntries);
    seedCutover(db, sessionId, 'migrating', { verified: false, generation: 5 });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 50 });

    assert.equal(page.sourceAuthority, 'v2-partial');
    assert.equal(page.total, 32);
    assert.equal(page.authoritative, false);
    assert.equal(page.catchingUp, true);
    assert.ok(page.importProgress, 'importProgress banner still attaches during a migrating cutover');
    assert.equal(page.importProgress.state, 'migrating');
    assert.ok(
      page.messages.every((message) => message.text.startsWith('stale-v2 message')),
      'only v2 rows are ever served now -- the legacy prompt cannot surface, migrated or not',
    );
  } finally {
    db.close();
  }
});

test('(retired): legacy maxTs > v2 maxTs no longer matters -- v2 is served regardless', () => {
  const db = fixture();
  try {
    const sessionId = 'legacy-fresher';
    seedV2(db, sessionId, v2Items(sessionId, 10, { prefix: 'v2', startMs: 1_700_000_000_000 }));
    seedLegacy(db, sessionId, ['legacy older', 'legacy newest'], { baseMs: 1_900_000_000_000 });
    seedCutover(db, sessionId, 'migrating', { verified: false });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 20 });
    assert.equal(page.sourceAuthority, 'v2-partial');
    assert.equal(page.authoritative, false);
    assert.equal(page.total, 10);
    assert.ok(page.messages.every((m) => m.text.startsWith('v2 message')));
  } finally {
    db.close();
  }
});

test('v2 maxTs > legacy maxTs -> v2-partial served (freshness cuts both ways)', () => {
  const db = fixture();
  try {
    const sessionId = 'v2-fresher';
    seedLegacy(db, sessionId, ['legacy old 1', 'legacy old 2'], { baseMs: 1_600_000_000_000 });
    seedV2(db, sessionId, v2Items(sessionId, 10, { prefix: 'fresh-v2', startMs: 1_900_000_000_000 }));
    seedCutover(db, sessionId, 'migrating', { verified: false });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 20 });
    assert.equal(page.sourceAuthority, 'v2-partial');
    assert.equal(page.authoritative, false);
    assert.equal(page.catchingUp, true);
    assert.equal(page.total, 10);
    assert.ok(page.messages.every((m) => m.text.startsWith('fresh-v2 message')));
  } finally {
    db.close();
  }
});

test("equal freshness preserves today's selection (coverage tiebreaker)", () => {
  const db = fixture();
  try {
    const sessionId = 'equal-freshness';
    const sharedMs = 1_750_000_000_000;
    // Legacy has fewer prompts/answers than v2's canonical count, so the existing
    // _legacyCoversReadableV2 tiebreaker says "does not cover" -> v2-partial should win,
    // exactly as it would have before this change, because neither side is strictly fresher.
    seedV2(db, sessionId, v2Items(sessionId, 8, { prefix: 'tie-v2', startMs: sharedMs - 7 }));
    seedLegacy(db, sessionId, [{ text: 'legacy tie', timestamp: new Date(sharedMs).toISOString() }]);
    seedCutover(db, sessionId, 'migrating', { verified: false });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 20 });
    assert.equal(page.sourceAuthority, 'v2-partial');
    assert.equal(page.authoritative, false);
    assert.equal(page.total, 8);
  } finally {
    db.close();
  }
});

test('degenerate: an empty legacy store never beats a v2 store with rows', () => {
  const db = fixture();
  try {
    const sessionId = 'empty-legacy';
    seedV2(db, sessionId, v2Items(sessionId, 5, { prefix: 'onlyv2' }));
    seedCutover(db, sessionId, 'migrating', { verified: false });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 20 });
    assert.equal(page.sourceAuthority, 'v2-partial');
    assert.equal(page.total, 5);
  } finally {
    db.close();
  }
});

test('degenerate (retired): a legacy-only store with rows now reads as migration_pending, same as truly empty', () => {
  const db = fixture();
  try {
    const sessionId = 'empty-v2';
    seedLegacy(db, sessionId, ['only legacy row']);
    seedCutover(db, sessionId, 'migrating', { verified: false });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 20 });
    // Conversation-view: a row sitting only in the legacy table is not a readable
    // source any more -- there is no store here to serve at all, so this degrades to the
    // same 'none'/migration_pending outcome as the "both stores empty" case below.
    assert.equal(page.__miss, 'migration_pending');
    assert.equal(page.sourceAuthority, 'none');
    assert.equal(page.total, 0);
  } finally {
    db.close();
  }
});

test('degenerate: both stores empty preserves today\'s behavior (migration pending)', () => {
  const db = fixture();
  try {
    const sessionId = 'both-empty';
    seedCutover(db, sessionId, 'migrating', { verified: false });

    const page = getSelectedMemdaHistoryWindow(db, { sessionId, limit: 20 });
    assert.equal(page.__miss, 'migration_pending');
    assert.equal(page.sourceAuthority, 'none');
    assert.equal(page.total, 0);
  } finally {
    db.close();
  }
});
