'use strict';

// The storage half of
// the transcription-history replica. Three bare in-memory stores stand in for box-1 (A), the hub
// (H) and box-2 (B): each one is a `:memory:` handle with `ensureConversationStoreV2` applied plus
// the two host-local tables the store consults (`instance_identity` for the origin stamp, `settings`
// for the seed cursor). That is deliberately NOT `tests/helpers/temp-db.js`'s cloneDb: the
// conversation store is self-contained (its DDL is one idempotent db.exec) and a real
// task-manager.db would drag the whole migration ladder into what these tests actually assert —
// the (origin, origin_seq) clock, the wire entry shape, and the receiver's own writer path.
//
// The hub's exchange is driven in-process through lib/conversation-sync.js's three entry points
// (the same functions the /api/sync/conversation/v2/* routes call and the hub round relays), so
// these tests pin the protocol; tests-integration/conversation-sync-routes.test.js pins the wire.

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const crypto = require('node:crypto');

const store = require('../lib/conversation-store-v2');
const sync = require('../lib/conversation-sync');
const { purgeConversationV2 } = require('../lib/prompt-purge-v2');
// Custody source
// authority contracts of the EXISTING replica, registered here so no new `.test.js` file is added.
const { registerConversationReplicaCustodyContracts } = require('./helpers/conversation-replica-custody-contracts');

const PAGE_LIMIT = 2000;

function makeStore(instanceId) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE instance_identity (instance_id TEXT PRIMARY KEY, created_at TEXT, host_fingerprint TEXT, source TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
    -- Migration v36's delete log: host-local? No — it is CTM's OWN Memda outbound feed, created by
    -- the migration ladder, not by ensureConversationStoreV2, so a bare fixture must declare it.
    CREATE TABLE conversation_projection_deletes_v2 (
      delete_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id    TEXT NOT NULL,
      stable_key    TEXT,
      deleted_at_ms INTEGER NOT NULL,
      published_at_ms INTEGER
    ) STRICT;
  `);
  db.prepare('INSERT INTO instance_identity(instance_id, created_at, host_fingerprint, source) VALUES (?,?,?,?)')
    .run(instanceId, new Date().toISOString(), 'fp', 'test');
  store.ensureConversationStoreV2(db);
  return db;
}

function item({ sessionId, turnId, positionKey, text, kind = 'user_prompt', provenance = 'human', provider = 'claude', sourceEventKey = '' }) {
  const stableKey = crypto.createHash('sha256')
    .update(JSON.stringify([sessionId, turnId, positionKey, kind, text])).digest('hex');
  return {
    stableKey, sessionId, turnId, kind, text, provenance, provider, model: null,
    createdAtMs: 1_700_000_000_000, positionKey,
    ...(sourceEventKey ? { sourceEventKey } : {}),
  };
}

function commit(db, items, sourceId) {
  const size = 1_000_000 + items.length;
  return store.commitConversationBatchV2(db, {
    items,
    cursor: { sourceId, provider: 'claude', sourceFingerprint: 'fp', byteOffset: size, sourceSize: size, parserVersion: 1 },
  });
}

// The hub's role: pull the member's changes into the hub, then push the hub's changes out to
// the member. Both directions walk pages to exhaustion (bounded by maxPages).
function exchange(hubDb, hubId, memberDb, memberId, { limit = PAGE_LIMIT, maxPages = 20 } = {}) {
  let pulled = 0;
  let pullVector = sync.readConversationVector(hubDb).vector;
  for (let page = 0; page < maxPages; page += 1) {
    const changes = sync.conversationChangesSince(memberDb, { since: pullVector, limit });
    if (changes.entries.length) {
      const result = sync.applyConversationChanges(hubDb, { sourceInstanceId: memberId, entries: changes.entries });
      pulled += result.applied;
      pullVector = result.vector;
    }
    if (changes.more !== true) break;
  }
  let pushed = 0;
  let pushVector = sync.readConversationVector(memberDb).vector;
  for (let page = 0; page < maxPages; page += 1) {
    const changes = sync.conversationChangesSince(hubDb, { since: pushVector, limit });
    if (changes.entries.length) {
      const result = sync.applyConversationChanges(memberDb, { sourceInstanceId: hubId, entries: changes.entries });
      pushed += result.applied;
      pushVector = result.vector;
    }
    if (changes.more !== true) break;
  }
  return { pulled, pushed };
}

test('(a) an item committed on A reaches B through H with an identical stable_key/text and origin A', () => {
  const A = makeStore('box-1');
  const H = makeStore('hub');
  const B = makeStore('box-2');
  const it = item({ sessionId: 'sess-a', turnId: 't1', positionKey: '0001', text: 'replicated hello' });
  commit(A, [it], 'js:session:sess-a');

  exchange(H, 'hub', A, 'box-1');
  exchange(H, 'hub', B, 'box-2');

  const onB = B.prepare('SELECT stable_key, session_id, text FROM conversation_text_items_v2').all();
  assert.equal(onB.length, 1);
  assert.equal(onB[0].stable_key, it.stableKey);
  assert.equal(onB[0].text, 'replicated hello');

  const clockB = B.prepare('SELECT origin_instance_id, origin_seq, deleted FROM conversation_item_clock').get();
  assert.equal(clockB.origin_instance_id, 'box-1', 'B keeps the ORIGIN\'s identity, never its own');
  assert.equal(Number(clockB.deleted), 0);

  const clockH = H.prepare('SELECT origin_instance_id FROM conversation_item_clock').get();
  assert.equal(clockH.origin_instance_id, 'box-1', 'the hub relays, it does not re-author');
});

test('(b) A re-pulling from H gets nothing of its own (echo-free)', () => {
  const A = makeStore('box-1');
  const H = makeStore('hub');
  commit(A, [item({ sessionId: 's', turnId: 't', positionKey: '0001', text: 'mine' })], 'js:session:s');
  exchange(H, 'hub', A, 'box-1');

  const back = sync.conversationChangesSince(H, { since: sync.readConversationVector(A).vector });
  // H holds box-1's row with origin box-1, and A's vector already covers it.
  assert.equal(back.entries.length, 0);
  const reapply = sync.applyConversationChanges(A, { sourceInstanceId: 'hub', entries: back.entries });
  assert.equal(reapply.applied, 0);
  assert.equal(A.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 1, 'still exactly one copy');
});

test('(c) a purge on A removes the item on B and records the Memda delete feed row', () => {
  const A = makeStore('box-1');
  const H = makeStore('hub');
  const B = makeStore('box-2');
  const it = item({ sessionId: 'sess-c', turnId: 't1', positionKey: '0001', text: 'to be purged', sourceEventKey: 'evt-c' });
  commit(A, [it], 'js:session:sess-c');
  exchange(H, 'hub', A, 'box-1');
  exchange(H, 'hub', B, 'box-2');
  assert.equal(B.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 1);

  // A FIXED nowMs, not Date.now(): the purge's row count is then a plain number, so the assertion
  // below is a work counter (rows removed), never a wall-clock budget.
  const removed = purgeConversationV2(A, 'sess-c', [], ['evt-c'], 1_700_000_000_999);
  assert.ok(removed >= 1, `purge removed rows (item + its feed/placement bookkeeping), got ${removed}`);
  assert.equal(A.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 0);
  const tomb = A.prepare('SELECT deleted FROM conversation_item_clock WHERE stable_key=?').get(it.stableKey);
  assert.equal(Number(tomb.deleted), 1, 'the purge leaves an addressable tombstone');

  exchange(H, 'hub', A, 'box-1');
  exchange(H, 'hub', B, 'box-2');
  assert.equal(B.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 0, 'the item is gone on B');
  const deleteFeed = B.prepare('SELECT session_id, stable_key FROM conversation_projection_deletes_v2').all();
  assert.equal(deleteFeed.length, 1, 'Memda\'s delete feed row was recorded on the receiver');
  assert.equal(deleteFeed[0].session_id, 'sess-c');
  assert.equal(deleteFeed[0].stable_key, it.stableKey);
});

test('(d) a re-offered page is skipped by the vector guard', () => {
  const A = makeStore('box-1');
  const H = makeStore('hub');
  commit(A, [item({ sessionId: 's', turnId: 't', positionKey: '0001', text: 'once' })], 'js:session:s');
  const page = sync.conversationChangesSince(A, { since: {} });
  assert.equal(page.entries.length, 1);

  const first = sync.applyConversationChanges(H, { sourceInstanceId: 'box-1', entries: page.entries });
  assert.equal(first.applied, 1);
  const second = sync.applyConversationChanges(H, { sourceInstanceId: 'box-1', entries: page.entries });
  assert.equal(second.applied, 0);
  assert.equal(second.skipped, 1, 'the vector already covers it');
  assert.equal(H.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n, 1);
  assert.equal(
    H.prepare('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2').get().n, 1,
    'no second feed event for a re-offer',
  );
});

test('(e) the receiver\'s change-feed outbox gets one event per replicated item', () => {
  const A = makeStore('box-1');
  const H = makeStore('hub');
  const items = [
    item({ sessionId: 's', turnId: 't1', positionKey: '0001', text: 'one' }),
    item({ sessionId: 's', turnId: 't2', positionKey: '0002', text: 'two' }),
    item({ sessionId: 's', turnId: 't3', positionKey: '0003', text: 'three' }),
  ];
  commit(A, items, 'js:session:s');
  exchange(H, 'hub', A, 'box-1');
  const events = H.prepare('SELECT stable_key, change_kind FROM conversation_projection_outbox_v2 ORDER BY event_id').all();
  assert.equal(events.length, 3);
  assert.deepEqual([...events].map((e) => e.change_kind), ['new', 'new', 'new']);
  assert.deepEqual(
    [...events].map((e) => e.stable_key).sort(),
    items.map((i) => i.stableKey).sort(),
  );
});

test('(f) searchConversationItemsV2 on B finds a replicated item\'s text', () => {
  const A = makeStore('box-1');
  const H = makeStore('hub');
  const B = makeStore('box-2');
  commit(A, [item({ sessionId: 's', turnId: 't', positionKey: '0001', text: 'quantum entanglement notes' })], 'js:session:s');
  exchange(H, 'hub', A, 'box-1');
  exchange(H, 'hub', B, 'box-2');
  const hits = store.searchConversationItemsV2(B, { query: 'entanglement' });
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /quantum entanglement/);
});

test('(g) seeding pre-existing items is bounded, resumable and adds no feed events', () => {
  const db = makeStore('box-1');
  // 12 rows written straight into the text table (no writer ⇒ no clock row), the seed's quarry.
  const insert = db.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
     source_event_digest, provider_message_digest, created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const place = db.prepare('INSERT INTO conversation_item_placement_v2(session_id, stable_key, position_key, visible) VALUES (?,?,?,1)');
  for (let index = 0; index < 12; index += 1) {
    const key = `seed-key-${index}`;
    insert.run(key, 'sess-seed', `turn-${index}`, 'user_prompt', `seeded ${index}`,
      Buffer.alloc(32, index), 'human', 'claude', null, '', '', 1_700_000_000_000 + index);
    place.run('sess-seed', key, `000${index}`);
  }

  const first = store.seedConversationClockPage(db, { limit: 5 });
  assert.equal(first.seeded, 5, 'bounded to the page limit');
  assert.equal(first.done, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n, 5);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2').get().n, 0,
    'seeding is not a user-visible change — no feed event',
  );

  const second = store.seedConversationClockPage(db, { limit: 5 });
  assert.equal(second.seeded, 5);
  const third = store.seedConversationClockPage(db, { limit: 5 });
  assert.equal(third.seeded, 2);
  assert.equal(third.done, true, 'resumable walk reaches done');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n, 12);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2').get().n, 0);
  // A done walk is a no-op.
  assert.equal(store.seedConversationClockPage(db, { limit: 5 }).seeded, 0);
  // Every seeded origin is this host — never ''.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conversation_item_clock WHERE origin_instance_id=''").get().n, 0);
});

test('(h) 10,000 items replicate in <= 10 rounds at the default limits', () => {
  const A = makeStore('box-1');
  const H = makeStore('hub');
  const B = makeStore('box-2');
  const TOTAL = 10_000;
  const BATCH = 1_000;
  const startedAt = Date.now();
  let written = 0;
  for (let batch = 0; batch < TOTAL / BATCH; batch += 1) {
    const items = [];
    for (let index = 0; index < BATCH; index += 1) {
      const n = batch * BATCH + index;
      items.push(item({ sessionId: 'bulk', turnId: `t${n}`, positionKey: String(n).padStart(6, '0'), text: `bulk line ${n}` }));
    }
    commit(A, items, `js:session:bulk:${batch}`);
    written += items.length;
  }
  assert.equal(written, TOTAL);

  // Default limits: 2000 rows per page, at most 20 pages per leg per round.
  let rounds = 0;
  for (; rounds < 10; rounds += 1) {
    exchange(H, 'hub', A, 'box-1');
    exchange(H, 'hub', B, 'box-2');
    if (B.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n === TOTAL) break;
  }
  const countB = B.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n;
  const elapsedMs = Date.now() - startedAt;
  console.log(`[conversation-sync] ${TOTAL} items reached B in ${rounds + 1} round(s), ${elapsedMs} ms`);
  assert.equal(countB, TOTAL, `B holds all ${TOTAL} items`);
  assert.ok(rounds + 1 <= 10, `converged in ${rounds + 1} rounds (<= 10)`);
  assert.equal(
    B.prepare("SELECT COUNT(*) AS n FROM conversation_item_clock WHERE origin_instance_id='box-1'").get().n,
    TOTAL,
  );
});

// ------------------------------------------------------------------------------------------------
// The OPTIONAL own-origin selector on the conversation feed, mirroring the brain feed's contract:
//
//   readConversationVector(db, options) / conversationChangesSince(db, options)
//     options omitted or {}                   -> the unchanged fullfeed (legacy)
//     { scope: 'local-origin' }               -> this DB's own origin only
//     { originInstanceId: '<1..160 chars>' }  -> exactly that origin
//     both / unknown scope / '' / null / non-string / > 160 chars / a non-object options
//                                             -> coded CONVERSATION_SYNC_INVALID_ORIGIN_SELECTOR, 400
//   An absent (but valid) origin selects `{}` — never a refusal. `instanceId` stays the LOCAL id.
//   A sparse read is index-backed: no conversation_vv / conversation_item_clock enumeration to
//   filter afterwards (observed with a prepare-wrapper statement counter, never with a clock).
//   applyConversationChanges(db, { responseOriginInstanceId }) answers an ACK vector carrying at
//   most that origin; validation happens BEFORE any mutation; legacy keeps the full vector. The
//   owner wrappers (ownerVector/ownerChanges/ownerApply) forward the same options.

function scopedStoreFixture(localId = 'box-1') {
  const local = makeStore(localId);
  commit(local, [
    item({ sessionId: 's-local', turnId: 't1', positionKey: '0001', text: 'mine one' }),
    item({ sessionId: 's-local', turnId: 't2', positionKey: '0002', text: 'mine two', sourceEventKey: 'evt-local-2' }),
  ], 'js:session:s-local');
  for (const [remoteId, texts] of [['box-2', ['r2 one']], ['box-3', ['r3 one', 'r3 two']]]) {
    const sender = makeStore(remoteId);
    commit(sender, texts.map((text, index) => item({
      sessionId: `s-${remoteId}`, turnId: `t${index}`, positionKey: String(index + 1).padStart(4, '0'), text,
    })), `js:session:s-${remoteId}`);
    const page = sync.conversationChangesSince(sender, { since: {} });
    assert.ok(page.entries.length > 0, `fixture: ${remoteId} publishes a page`);
    sync.applyConversationChanges(local, { sourceInstanceId: remoteId, entries: page.entries });
  }
  return local;
}

function assertConversationSelectorRefusal(fn, label) {
  let error = null;
  try { fn(); } catch (err) { error = err; }
  assert.ok(error, `${label}: an invalid origin selector must be refused, never silently defaulted`);
  assert.match(String(error.code || ''), /INVALID_ORIGIN_SELECTOR$/i, `${label}: coded refusal, saw ${error.code}`);
  const status = error.status === undefined ? error.statusCode : error.status;
  assert.equal(status, 400, `${label}: the coded selector refusal is a 400`);
}

function conversationFingerprint(db) {
  return JSON.stringify({
    items: db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n,
    clock: db.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n,
    vector: sync.readConversationVector(db).vector,
  });
}

test('omitting the selector keeps the fullfeed; a sparse selector names one origin', () => {
  const local = scopedStoreFixture();
  const full = sync.readConversationVector(local);
  assert.deepEqual(sync.readConversationVector(local, {}), full, 'options {} is the legacy call shape');
  assert.deepEqual(Object.keys(full.vector).sort(), ['box-1', 'box-2', 'box-3']);

  const scoped = sync.readConversationVector(local, { scope: 'local-origin' });
  assert.deepEqual(Object.keys(scoped.vector), ['box-1'], 'exactly one origin, and it is ours');
  assert.equal(scoped.vector['box-1'], full.vector['box-1']);
  assert.equal(scoped.instanceId, 'box-1', 'instanceId stays the LOCAL identity');
  assert.equal(scoped.seedDone, full.seedDone);

  const byId = sync.readConversationVector(local, { originInstanceId: 'box-3' });
  assert.deepEqual(Object.keys(byId.vector), ['box-3']);
  assert.equal(byId.vector['box-3'], full.vector['box-3']);
  assert.equal(byId.instanceId, 'box-1');

  const absent = sync.readConversationVector(local, { originInstanceId: 'box-never' });
  assert.deepEqual(absent.vector, {}, 'absent is a valid id with an empty vector, not a refusal');
});

test('every invalid conversation selector is coded 400, and the owner wrappers forward the selector', () => {
  const local = scopedStoreFixture();
  const invalid = [
    { scope: 'bogus' },
    { scope: '' },
    { scope: null },
    { scope: 5 },
    { originInstanceId: '' },
    { originInstanceId: null },
    { originInstanceId: 42 },
    { originInstanceId: 'x'.repeat(161) },
    { scope: 'local-origin', originInstanceId: 'box-2' },
  ];
  for (const options of invalid) {
    assertConversationSelectorRefusal(() => sync.readConversationVector(local, options), `readConversationVector(${JSON.stringify(options)})`);
    assertConversationSelectorRefusal(() => sync.conversationChangesSince(local, options), `conversationChangesSince(${JSON.stringify(options)})`);
  }
  assertConversationSelectorRefusal(() => sync.readConversationVector(local, 'local-origin'), 'readConversationVector(string options)');
  assertConversationSelectorRefusal(() => sync.conversationChangesSince(local, []), 'conversationChangesSince(array options)');
  assert.doesNotThrow(() => sync.readConversationVector(local, { originInstanceId: 'y'.repeat(160) }));

  // The owner halves pass the selector through to the same storage functions.
  const scopedVector = sync.ownerVector(local, { scope: 'local-origin' });
  assert.deepEqual(Object.keys(scopedVector.vector), ['box-1']);
  assert.equal(scopedVector.instanceId, 'box-1');
  const scopedChanges = sync.ownerChanges(local, { scope: 'local-origin', since: {} });
  assert.deepEqual([...new Set(scopedChanges.entries.map((entry) => entry.origin))], ['box-1']);
  assertConversationSelectorRefusal(() => sync.ownerVector(local, { scope: 'bogus' }), 'ownerVector(scope bogus)');
  assertConversationSelectorRefusal(() => sync.ownerChanges(local, { originInstanceId: '' }), 'ownerChanges(empty origin)');
});

test('a sparse conversation read is index-backed', () => {
  const local = scopedStoreFixture();
  const original = local.prepare;
  const seen = [];
  local.prepare = function prepareCounted(sql, ...rest) {
    seen.push(String(sql));
    return original.call(this, sql, ...rest);
  };
  let scopedVector = null;
  let scopedPage = null;
  try {
    scopedVector = sync.readConversationVector(local, { scope: 'local-origin' });
    scopedPage = sync.conversationChangesSince(local, { scope: 'local-origin', since: {} });
  } finally {
    local.prepare = original;
  }
  assert.equal(Object.keys(scopedVector.vector).length, 1, 'a selector answers at most ONE origin');
  assert.ok(scopedPage.entries.length > 0);
  for (const text of seen) {
    assert.ok(
      !/from\s+conversation_vv/i.test(text) || /where/i.test(text),
      `a sparse read prepared a full conversation_vv enumeration (select-then-filter): ${text}`,
    );
    assert.ok(
      !/from\s+conversation_item_clock/i.test(text) || /origin_instance_id/i.test(text),
      `a sparse read prepared an unfiltered conversation_item_clock scan: ${text}`,
    );
  }
});

test('sparse conversation paging keeps ordering, tombstones and `more` for that origin', () => {
  const local = scopedStoreFixture();
  // `position_key` lives in the PLACEMENT table, not the item table — read the two local items
  // through the real ordering column.
  const localItems = local.prepare(`
    SELECT i.stable_key FROM conversation_text_items_v2 i
      JOIN conversation_item_placement_v2 p
        ON p.session_id = i.session_id AND p.stable_key = i.stable_key
     WHERE i.session_id = 's-local'
     ORDER BY p.position_key ASC`).all();
  assert.equal(localItems.length, 2, 'fixture: two local items');
  // Tombstone the second local item: the sparse page must ship it as a delete, exactly like the
  // fullfeed page does. The purge matches by SOURCE EVENT DIGEST (prompt-purge-v2 hashes the keys
  // it is given), which is the digest conversation-store-v2 derived from this item's sourceEventKey
  // — so the assertions below are about a purge that really happened, not a no-op.
  purgeConversationV2(local, 's-local', [], ['evt-local-2'], 1_700_000_000_999);
  assert.equal(
    local.prepare("SELECT COUNT(*) AS n FROM conversation_text_items_v2 WHERE session_id='s-local'").get().n,
    1,
    'the purge removed exactly the item it named (a no-op purge must fail this test)',
  );
  assert.equal(
    Number(local.prepare('SELECT deleted FROM conversation_item_clock WHERE session_id = ? AND stable_key = ?')
      .get('s-local', localItems[1].stable_key).deleted),
    1,
    'and left an addressable tombstone for it',
  );

  const full = sync.conversationChangesSince(local, { since: {} });
  const scoped = sync.conversationChangesSince(local, { originInstanceId: 'box-1', since: {} });
  const sequences = scoped.entries.map((entry) => entry.originSeq);
  assert.deepEqual(sequences, [...sequences].sort((a, b) => a - b), 'ascending origin_seq');
  assert.deepEqual([...new Set(scoped.entries.map((entry) => entry.origin))], ['box-1']);
  assert.deepEqual(scoped.entries, JSON.parse(JSON.stringify(full.entries.filter((entry) => entry.origin === 'box-1'))));
  assert.equal(scoped.entries.filter((entry) => entry.deleted === 1).length, 1, 'the tombstone travels');
  assert.equal(scoped.more, false);

  // A bounded sparse page reports `more` against its OWN origin only.
  const first = sync.conversationChangesSince(local, { originInstanceId: 'box-3', since: {}, limit: 1 });
  assert.equal(first.entries.length, 1);
  assert.equal(first.more, true, 'box-3 holds a row past this page');
  const rest = sync.conversationChangesSince(local, { originInstanceId: 'box-3', since: { 'box-3': first.entries[0].originSeq } });
  assert.equal(rest.entries.length, 1);
  assert.equal(rest.more, false);
});

test('applyConversationChanges ACKs at most the selected origin, and refuses before mutating', () => {
  const local = scopedStoreFixture();
  const sender = makeStore('box-9');
  commit(sender, [item({ sessionId: 's-nine', turnId: 't1', positionKey: '0001', text: 'from box-9' })], 'js:session:s-nine');
  const page = sync.conversationChangesSince(sender, { since: {} });

  const legacy = sync.applyConversationChanges(local, { sourceInstanceId: 'box-9', entries: page.entries });
  assert.ok(Object.keys(legacy.vector).length > 1, 'the legacy ACK is the full vector');
  assert.equal(legacy.applied, 1);

  const sender2 = makeStore('box-10');
  commit(sender2, [item({ sessionId: 's-ten', turnId: 't1', positionKey: '0001', text: 'from box-10' })], 'js:session:s-ten');
  const page2 = sync.conversationChangesSince(sender2, { since: {} });
  const before = conversationFingerprint(local);
  assertConversationSelectorRefusal(
    () => sync.applyConversationChanges(local, { sourceInstanceId: 'box-10', entries: page2.entries, responseOriginInstanceId: '' }),
    'applyConversationChanges(empty responseOriginInstanceId)',
  );
  assert.equal(conversationFingerprint(local), before, 'validation happens before any mutation');

  const scoped = sync.applyConversationChanges(local, {
    sourceInstanceId: 'box-10', entries: page2.entries, responseOriginInstanceId: 'box-10',
  });
  assert.equal(scoped.applied, 1);
  assert.deepEqual(Object.keys(scoped.vector), ['box-10'], 'the ACK carries at most the selected origin');
  assert.equal(scoped.vector['box-10'], sync.readConversationVector(local).vector['box-10']);
  assert.equal(scoped.skipped, legacy.skipped, 'the skip contract is unchanged');

  // The owner half forwards the option to the same storage function.
  const ownerScoped = sync.ownerApply(local, {
    sourceInstanceId: 'box-10', entries: page2.entries, responseOriginInstanceId: 'box-10',
  });
  assert.deepEqual(Object.keys(ownerScoped.vector), ['box-10']);

  // The boundary neighbour of the ACK selector is a valid id: an origin this store has never seen,
  // so the ACK is empty rather than a refusal.
  const boundary = sync.applyConversationChanges(local, {
    sourceInstanceId: 'box-12', entries: [], responseOriginInstanceId: 'y'.repeat(160),
  });
  assert.equal(boundary.applied, 0);
  assert.deepEqual(boundary.vector, {});
});

test('an invalid selector on ownerChanges is refused before the seed page mutates', () => {
  const db = makeStore('box-1');
  // Three pre-existing items with no clock row: the seed walk has real work pending, so a seed
  // page run on the way to a refusal would leave visible marks (a clock row and a moved cursor).
  const insert = db.prepare(`INSERT INTO conversation_text_items_v2
    (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model,
     source_event_digest, provider_message_digest, created_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  const place = db.prepare('INSERT INTO conversation_item_placement_v2(session_id, stable_key, position_key, visible) VALUES (?,?,?,1)');
  for (let index = 0; index < 3; index += 1) {
    const key = `pending-seed-${index}`;
    insert.run(key, 'sess-pending', `turn-${index}`, 'user_prompt', `pending ${index}`,
      Buffer.alloc(32, index), 'human', 'claude', null, '', '', 1_700_000_000_000 + index);
    place.run('sess-pending', key, `000${index}`);
  }
  const snapshot = () => JSON.stringify({
    items: db.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n,
    clock: db.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n,
    settings: db.prepare('SELECT COUNT(*) AS n FROM settings').get().n,
    seedDone: sync.readConversationVector(db).seedDone,
  });
  const before = snapshot();
  assert.equal(sync.readConversationVector(db).seedDone, false, 'fixture: the seed walk is pending');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n, 0);

  assertConversationSelectorRefusal(() => sync.ownerChanges(db, { since: {}, scope: 'bogus' }), 'ownerChanges(scope bogus)');
  assertConversationSelectorRefusal(() => sync.ownerChanges(db, { since: {}, originInstanceId: null }), 'ownerChanges(originInstanceId null)');
  assert.equal(snapshot(), before, 'a refused selector seeded nothing and moved no cursor');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_item_clock').get().n, 0);

  // …and the same call with a valid selector really does seed and page (not a blanket refusal).
  const page = sync.ownerChanges(db, { since: {}, scope: 'local-origin' });
  assert.ok(page.entries.length >= 1, 'the valid call seeded and paged');
  assert.deepEqual([...new Set(page.entries.map((entry) => entry.origin))], ['box-1']);
});

// ── Replica custody source-authority contracts ────────────────────────────────────────
registerConversationReplicaCustodyContracts({ test, assert });
