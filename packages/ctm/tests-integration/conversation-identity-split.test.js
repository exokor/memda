'use strict';

// The conversation clock must
// know THIS host's instance id on a DOMAIN-SPLIT install, and must never stamp origin ''.
//
// Fault (second root cause, observed on a domain-split install): CTM runs the domain split with
// `domain_routing_flip:core = "flipped"` / `domain_routing_flip:telemetry = "flipped"`, so
// `instance_identity` lives in ~/.memda/data/core.db while the conversation tables
// (conversation_text_items_v2, conversation_item_clock, conversation_vv, settings) live in
// ~/.memda/data/task-manager.db. localConversationInstanceId(db) reads `instance_identity` off the
// CONVERSATION handle, finds no such table, and returns '' — so the one-time seed would stamp all
// every pre-existing item at origin '' and, because the walk never revisits a key that already has
// a clock row, make the whole store permanently unaddressable.
//
// The module cannot require lib/instance-identity-access (cycle — see its header), so db.js
// registers a resolver. These tests drive the resolver seam directly on bare in-memory stores:
// a resolver answers ⇒ the seed stamps every pre-existing item at that origin and bumps the
// vv; no readable identity ⇒ NOTHING is written — no clock row, no seq, no cursor move —
// and the same items seed at the REAL origin once the identity appears; no '' row ever exists;
// tombstones under an unresolvable identity write nothing.
//
// The real-layout half is pinned in tests-integration/conversation-sync-request-zone.test.js,
// which boots the REAL server (domain split ON by default) and asserts a non-empty instanceId.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const store = require('../lib/conversation-store-v2');
const clock = require('../lib/conversation-item-clock');

const REAL_ORIGIN = 'ctm-test-host-3456';
const SEED_CURSOR_KEY = 'conversation_clock_seed.cursor';

// A domain-split store, in miniature: the conversation tables (via the store's own idempotent DDL)
// plus the host-local `settings` kv, and NO `instance_identity` table — exactly what the conversation
// handle looks like on a live split install, where that row is in core.db instead.
function makeSplitStore() {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);');
  store.ensureConversationStoreV2(db);
  return db;
}

// Items written STRAIGHT into the text table (no writer ⇒ no clock row): the one-time seed's quarry.
function insertItems(db, count) {
  const insert = db.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
     source_event_digest, provider_message_digest, created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  db.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      insert.run(`split-key-${index}`, 'sess-split', `turn-${index}`, 'user_prompt', `split text ${index}`,
        Buffer.alloc(32, index), 'human', 'claude', null, '', '', 1_700_000_000_000 + index);
    }
  })();
}

// Everything the seed is allowed to write, in one comparable snapshot. A blocked seed must leave
// EVERY one of these byte-identical (the live symptom is rows at origin '' plus a consumed cursor).
function counts(db) {
  const localSeq = db.prepare('SELECT next_seq FROM conversation_local_seq WHERE id=1').get();
  const cursor = db.prepare('SELECT value FROM settings WHERE key=?').get(SEED_CURSOR_KEY);
  return {
    clockRows: db.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n,
    emptyOriginRows: db.prepare("SELECT COUNT(*) AS n FROM conversation_item_clock WHERE origin_instance_id=''").get().n,
    vvRows: db.prepare('SELECT COUNT(*) AS n FROM conversation_vv').get().n,
    nextSeq: localSeq ? Number(localSeq.next_seq) : null,
    cursor: cursor ? String(cursor.value) : null,
  };
}

function withResolver(fn, body) {
  clock.setConversationInstanceIdResolver(fn);
  try {
    return body();
  } finally {
    clock.setConversationInstanceIdResolver(null);
  }
}

test('a split store reads its origin from the resolver, and the seed stamps every item at it', () => {
  const db = makeSplitStore();
  try {
    insertItems(db, 3);
    // The fault's precondition, asserted rather than assumed: the conversation handle cannot answer
    // this question itself (no instance_identity table ⇒ same-handle read yields nothing).
    assert.equal(clock.localConversationInstanceId(db), '', 'precondition: the split handle alone reports no identity');

    withResolver(() => REAL_ORIGIN, () => {
      assert.equal(clock.localConversationInstanceId(db), REAL_ORIGIN,
        'the registered resolver is what answers on a split install');

      const result = clock.seedConversationClockPage(db, { limit: 100 });
      assert.equal(result.seeded, 3, JSON.stringify(result));
      assert.equal(result.done, true, JSON.stringify(result));

      const rows = db.prepare(
        'SELECT stable_key, origin_instance_id, origin_seq, deleted FROM conversation_item_clock ORDER BY origin_seq',
      ).all();
      assert.equal(rows.length, 3);
      assert.deepEqual(rows.map((row) => row.origin_instance_id), [REAL_ORIGIN, REAL_ORIGIN, REAL_ORIGIN]);
      assert.deepEqual(rows.map((row) => Number(row.origin_seq)), [1, 2, 3]);
      assert.deepEqual(rows.map((row) => Number(row.deleted)), [0, 0, 0]);

      const vv = db.prepare('SELECT origin_instance_id, max_seq FROM conversation_vv').all();
      assert.deepEqual(vv.map((row) => [row.origin_instance_id, Number(row.max_seq)]), [[REAL_ORIGIN, 3]],
        'the vv carries this origin, seen through the last seeded seq');
    });
  } finally {
    clock.setConversationInstanceIdResolver(null);
    db.close();
  }
});

test('an unresolvable identity seeds nothing, and the seed resumes at the real origin', () => {
  const db = makeSplitStore();
  try {
    insertItems(db, 4);
    const before = counts(db);
    assert.deepEqual(before, { clockRows: 0, emptyOriginRows: 0, vvRows: 0, nextSeq: null, cursor: null },
      `precondition: a bare store has taken no seq and written no cursor: ${JSON.stringify(before)}`);

    // (1) A resolver that THROWS — db.js's own getCurrentHostedInstanceIdStrict throws, never
    // swallows, before the identity is readable (lib/instance-identity-access.js's whole reason to
    // exist). A throwing seam must degrade to "no identity", not to a mislabelled stamp.
    withResolver(() => { throw new Error('Instance identity is not available yet'); }, () => {
      const blocked = clock.seedConversationClockPage(db, { limit: 100 });
      assert.equal(blocked.seeded, 0, `nothing may be stamped without an identity: ${JSON.stringify(blocked)}`);
      assert.equal(blocked.done, false, 'the seed is NOT done — it must resume once identity is readable');
      assert.equal(blocked.afterItemId, 0);
      assert.deepEqual(counts(db), before,
        'a blocked seed opens no transaction: no clock row, no seq spent, no cursor written');
    });

    // (2) A resolver that answers '' — the same rule (this is the ingest path's `!origin` guard).
    withResolver(() => '', () => {
      assert.deepEqual(clock.seedConversationClockPage(db, { limit: 100 }), { seeded: 0, done: false, afterItemId: 0 });
      assert.deepEqual(counts(db), before, 'an empty-string identity is not an identity');
    });

    // (3) The identity appears: the SAME items now seed, at the real origin, in one page.
    withResolver(() => REAL_ORIGIN, () => {
      const seeded = clock.seedConversationClockPage(db, { limit: 100 });
      assert.equal(seeded.seeded, 4, JSON.stringify(seeded));
      assert.equal(seeded.done, true, JSON.stringify(seeded));

      const after = counts(db);
      assert.equal(after.clockRows, 4);
      assert.equal(after.emptyOriginRows, 0,
        'origin \'\' is never stamped — a row at \'\' is unaddressable AND never revisited');
      assert.equal(after.vvRows, 1);
      assert.equal(after.nextSeq, 5, 'seqs start at 1 and only the real seed spent them');
      assert.equal(db.prepare('SELECT max_seq FROM conversation_vv WHERE origin_instance_id=?').get(REAL_ORIGIN).max_seq, 4);
      assert.equal(JSON.parse(after.cursor).done, true);
    });
  } finally {
    clock.setConversationInstanceIdResolver(null);
    db.close();
  }
});

test('tombstones under an unresolvable identity write nothing and report 0', () => {
  const db = makeSplitStore();
  try {
    insertItems(db, 2);
    const before = counts(db);

    withResolver(() => { throw new Error('not ready'); }, () => {
      assert.equal(clock.stampConversationTombstonesV2(db, { sessionId: 'sess-split', stableKeys: ['split-key-0', 'split-key-1'] }), 0);
      assert.deepEqual(counts(db), before, 'no tombstone row, no seq, no vv bump');
      assert.equal(counts(db).emptyOriginRows, 0);
    });

    // The same call with a readable identity does stamp the tombstones under it (the guard removes
    // only the unaddressable case, not the feature).
    withResolver(() => REAL_ORIGIN, () => {
      assert.equal(clock.stampConversationTombstonesV2(db, { sessionId: 'sess-split', stableKeys: ['split-key-0', 'split-key-1'] }), 2);
      const rows = db.prepare('SELECT origin_instance_id, origin_seq, deleted FROM conversation_item_clock WHERE deleted=1 ORDER BY origin_seq').all();
      assert.deepEqual(rows.map((row) => [row.origin_instance_id, Number(row.origin_seq), Number(row.deleted)]),
        [[REAL_ORIGIN, 1, 1], [REAL_ORIGIN, 2, 1]]);
      assert.equal(db.prepare('SELECT max_seq FROM conversation_vv WHERE origin_instance_id=?').get(REAL_ORIGIN).max_seq, 2);
    });
  } finally {
    clock.setConversationInstanceIdResolver(null);
    db.close();
  }
});
