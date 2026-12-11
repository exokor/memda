'use strict';

// Re-identified twin at an occupied position:
// identity migrations rewrote session_message_rows.message_uuid on rows the v2 migration had
// already admitted, so a re-admission derives a DIFFERENT stable_key for the SAME event at the
// SAME position_key (position keys embed the event's order_key -- one position == one source
// event). commitConversationBatchV2's park maneuver only handles incumbents that are themselves
// moving in the batch; a non-moving incumbent made upsertPlacement throw
// SQLITE_CONSTRAINT_UNIQUE(session_id, position_key), crashing every boot-time re-migration.
// The store's _coalesceEquivalentItems net only covers rows whose
// createdAtMs predates the migration cursor — a row that postdates it is missed, so
// the fixture models that with createdAtMs AFTER the first commit's nowMs. Contract: the
// newcomer (current identity recipe) wins; the incumbent placement is tombstoned superseded +
// outboxed 'deleted'; converges idempotently.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { commitConversationBatchV2, ensureConversationStoreV2 } = require('../lib/conversation-store-v2');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-conv-v2-supersede-'));
  const db = new Database(path.join(dir, 'task-manager.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  return { db, close() { db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const POSITION = '0:2020-01-01T00:00:00.000Z:000000:0000000000000510:ctm-jsonl:provider:umsg-x';

function item(overrides = {}) {
  return {
    stableKey: 'stable-old-identity',
    sessionId: 'session-c0de001b-shape',
    turnId: 'turn-old',
    kind: 'user_prompt',
    provenance: 'human',
    text: 'Debug this session live',
    provider: 'memda',
    model: null,
    createdAtMs: 5000,
    positionKey: POSITION,
    ...overrides,
  };
}

function cursor(overrides = {}) {
  return {
    sourceId: 'migration:session_message_rows:v2',
    provider: 'host',
    sourceFingerprint: 'session_message_rows-schema-v2',
    byteOffset: 10,
    sourceSize: 100,
    parserVersion: 2,
    ...overrides,
  };
}

test('a re-identified twin at an occupied position supersedes the incumbent instead of throwing', (t) => {
  const f = fixture();
  t.after(() => f.close());
  commitConversationBatchV2(f.db, { items: [item()], cursor: cursor(), nowMs: 2000 });

  // Same event (same position), new identity recipe -> different stable key. Must NOT throw.
  const result = commitConversationBatchV2(f.db, {
    items: [item({ stableKey: 'stable-new-identity', turnId: 'turn-new' })],
    cursor: cursor({ byteOffset: 20 }),
    nowMs: 3000,
  });

  const placements = f.db.prepare(`SELECT stable_key, position_key, visible
    FROM conversation_item_placement_v2 WHERE session_id=? ORDER BY stable_key`)
    .all('session-c0de001b-shape');
  const byKey = new Map(placements.map((p) => [p.stable_key, p]));
  assert.equal(byKey.get('stable-new-identity').position_key, POSITION, 'newcomer holds the position');
  assert.equal(Number(byKey.get('stable-new-identity').visible), 1);
  assert.equal(Number(byKey.get('stable-old-identity').visible), 0, 'incumbent tombstoned');
  assert.ok(byKey.get('stable-old-identity').position_key.includes('superseded:'), 'tombstone position marks supersession');
  assert.ok(Number(result.supersededPlacements) >= 1, 'supersede is counted');

  const outboxDeleted = f.db.prepare(`SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2
    WHERE session_id=? AND stable_key='stable-old-identity' AND change_kind='deleted'`)
    .get('session-c0de001b-shape').n;
  assert.ok(Number(outboxDeleted) >= 1, 'incumbent retirement is outboxed');

  // Idempotent convergence: a third pass with the new identity is a no-op.
  const again = commitConversationBatchV2(f.db, {
    items: [item({ stableKey: 'stable-new-identity', turnId: 'turn-new' })],
    cursor: cursor({ byteOffset: 30 }),
    nowMs: 4000,
  });
  assert.equal(Number(again.supersededPlacements || 0), 0);
  const visible = f.db.prepare(`SELECT COUNT(*) AS n FROM conversation_item_placement_v2
    WHERE session_id=? AND visible=1`).get('session-c0de001b-shape').n;
  assert.equal(Number(visible), 1, 'exactly one visible copy of the event');
});

test('an in-batch position swap still works (park maneuver unaffected)', (t) => {
  const f = fixture();
  t.after(() => f.close());
  const a = item({ stableKey: 'swap-a', positionKey: '0001', text: 'A' });
  const b = item({ stableKey: 'swap-b', positionKey: '0002', text: 'B' });
  commitConversationBatchV2(f.db, { items: [a, b], cursor: cursor(), nowMs: 2000 });
  commitConversationBatchV2(f.db, {
    items: [
      { ...a, positionKey: '0002' },
      { ...b, positionKey: '0001' },
    ],
    cursor: cursor({ byteOffset: 20 }),
    nowMs: 3000,
  });
  const rows = f.db.prepare(`SELECT stable_key, position_key FROM conversation_item_placement_v2
    WHERE session_id=? AND visible=1 ORDER BY stable_key`).all(a.sessionId);
  assert.deepEqual(rows, [
    { stable_key: 'swap-a', position_key: '0002' },
    { stable_key: 'swap-b', position_key: '0001' },
  ]);
});

test('resolveCoalescedConversationItems maps a pre-cutoff re-identified twin onto the existing key', (t) => {
  // Shadow-verification net: the commit path
  // coalesces a pre-migration-cutoff twin onto the existing stable key, so the shadow's
  // EXPECTED side must resolve through the same mapping or the twin's new key is a phantom
  // "missing". Post-cutoff items keep their own identity (the supersede path above owns those).
  const { resolveCoalescedConversationItems } = require('../lib/conversation-store-v2');
  const f = fixture();
  t.after(() => f.close());
  const seeded = item({ stableKey: 'stable-old-identity', createdAtMs: 1000 });
  commitConversationBatchV2(f.db, { items: [seeded], cursor: cursor(), nowMs: 2000 });

  const preCutoffTwin = item({ stableKey: 'stable-new-identity', turnId: 'turn-new', createdAtMs: 1000 });
  const resolvedPre = resolveCoalescedConversationItems(f.db, [preCutoffTwin]);
  assert.equal(resolvedPre[0].stableKey, 'stable-old-identity', 'pre-cutoff twin resolves to the incumbent');

  const postCutoffTwin = item({ stableKey: 'stable-post-identity', turnId: 'turn-post', createdAtMs: 9000 });
  const resolvedPost = resolveCoalescedConversationItems(f.db, [postCutoffTwin]);
  assert.equal(resolvedPost[0].stableKey, 'stable-post-identity', 'post-cutoff item keeps its own identity');
});
