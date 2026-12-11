'use strict';

// The conversation-history feed must do ALL of its DB work in the DB-owner worker, never on the
// request thread.
//
// Fault (observed live): `GET /api/sync/conversation/v2/vector` answered 500 on every member
// (`member_vector_http_500`) because the handlers ran the clock seed page, the store DDL
// (`ensureConversationStoreV2`) and the reads on the MAIN handle inside the request zone. The
// primary's request-zone guard (lib/main-db-census.js, CTM_MAIN_DB_REQUEST_FORBIDDEN in `throw`
// mode) refuses exactly that. Each member's violation ring held 32 x `exec: CREATE TABLE IF NOT
// EXISTS conversation_text_items_v2 …` + 31 x `get` for /vector — nothing ever committed.
//
// This file drives the REAL server (tests/helpers/request-zone-server.js puts it in `throw` mode
// with a private data dir) over the REAL HTTP gate with a real `sync`-scoped bearer, so it fails
// on the unmodified code (500 on /vector) and passes once the three handlers cross to the owner.
// Pinned here: all three 200 with the documented shapes + 0 request-zone violations for
// /api/sync/conversation/, and the seed page actually commits and is idempotent
// — over-cap /apply is 413 too_many_entries, i.e. `error.code` survives the worker transport.
//
// Tightens the above: on this
// domain-split fixture the node must report a NON-empty `instanceId` (the identity resolver db.js
// registers), and the items the seed stamped must be addressable under it — the second root cause
// behind `member_vector_http_500`'s silence (see tests-integration/conversation-identity-split.test.js).

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const { createRequestZoneServer } = require('../tests/helpers/request-zone-server');
const { resolveTableDbPath } = require('../lib/domain-db-paths');
const { testFetch } = require('../../../tools/test-http');

const TOKEN = 'rz-conversation-sync-token';
// A non-loopback, ordinary `sync` principal — the same machine-to-machine class the hub dials a
// member with (lib/auth-rules.js: scope `sync`, no step-up, NOT peerControl).
// The fleet storage-brand handshake gates every /api/sync/conversation/v2 route, so a dial
// must carry this node's brand or the route answers 409 before any owner action.
const SYNC_HEADERS = Object.freeze({ Authorization: `Bearer ${TOKEN}`, 'X-CTM-Test-Remote': '1', ...require('@memda/shared/storage-brand').storageBrandHeaders() });
const SEED_PREFIX = 'rz-wp3-seed-';
const SEEDED_KEYS = [`${SEED_PREFIX}1`, `${SEED_PREFIX}2`, `${SEED_PREFIX}3`];

const zone = createRequestZoneServer();

before(async () => {
  await zone.init({
    extraEnv: {
      CTM_AUTH_TEST_TOKENS: JSON.stringify({ [TOKEN]: { scopes: ['sync'], label: 'wp3-request-zone' } }),
      CTM_AUTH_TRUST_TEST_REMOTE_HEADER: '1',
    },
  });
  // Three items that PREDATE the clock — exactly the one-time seed's job, and they must exist
  // before this process's FIRST /vector call (the seed cursor is written once and then short-
  // circuits, `conversationSeedState().done`). Written out of band, so the only thing that can
  // stamp their clock rows is the owner-side seed page this change moved into the worker.
  const items = new Database(baseTable('conversation_text_items_v2'));
  try {
    const insert = items.prepare(`INSERT INTO conversation_text_items_v2
      (stable_key, session_id, turn_id, kind, text, content_hash, provenance, provider, model, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    items.transaction(() => SEEDED_KEYS.forEach((stableKey, index) => {
      insert.run(
        stableKey, 'rz-wp3-session', `rz-wp3-turn-${index + 1}`, 'user_prompt', `seed text ${index + 1}`,
        Buffer.from(crypto.createHash('sha256').update(stableKey).digest('hex'), 'utf8'),
        'human', 'claude', null, 1_700_000_000_000 + index,
      );
    }))();
  } finally { items.close(); }
});

after(() => zone.dispose());

/** The file a table physically lives in for this fixture (conversation_*_v2 are firehose). */
function baseTable(table, opts = {}) {
  return resolveTableDbPath(table, path.join(zone.dataDir, 'task-manager.db'), opts);
}

async function call(method, suffix, body) {
  const init = { method, headers: { ...SYNC_HEADERS } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await testFetch(`${zone.baseUrl}/api/sync/conversation/v2${suffix}`, init);
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = null; } // expected: a non-JSON error body is asserted on as text
  return { status: response.status, json, text };
}

async function requestGuardRecent() {
  const response = await testFetch(`${zone.baseUrl}/api/services/status`);
  assert.equal(response.status, 200, 'services status');
  const body = await response.json();
  return (body.dbRequestGuard && body.dbRequestGuard.recent) || [];
}

function conversationViolations(ring) {
  return ring.filter((event) => String(event.pathname || '').startsWith('/api/sync/conversation/'));
}

test('all three feed routes answer 200 under the request-zone throw guard', async () => {
  const vector = await call('GET', '/vector');
  assert.equal(vector.status, 200,
    `GET /vector must not run its DB work in the request zone: ${vector.text}\n${zone.log.slice(-3000)}`);
  assert.equal(vector.json.ok, true, vector.text);
  assert.equal(typeof vector.json.instanceId, 'string', vector.text);
  assert.equal(typeof vector.json.vector, 'object', vector.text);
  assert.equal(typeof vector.json.seedDone, 'boolean', vector.text);

  const changes = await call('POST', '/changes', { since: {}, limit: 10 });
  assert.equal(changes.status, 200, `POST /changes: ${changes.text}\n${zone.log.slice(-3000)}`);
  // negotiation: the page now also carries the flag it was READ under, so the exact key set is
  // pinned rather than merely "these keys are present". This store walked migration v63, so the answer
  // is the literal 1 — a statement about this store's own schema, never the caller's claim.
  assert.deepEqual(Object.keys(changes.json).sort(), ['entries', 'more', 'ok', 'origin_schema', 'seedDone'], changes.text);
  assert.equal(changes.json.origin_schema, 1, changes.text);
  assert.ok(Array.isArray(changes.json.entries), changes.text);
  assert.equal(typeof changes.json.more, 'boolean', changes.text);
  assert.equal(typeof changes.json.seedDone, 'boolean', changes.text);

  const apply = await call('POST', '/apply', { sourceInstanceId: 'peer-x', entries: [] });
  assert.equal(apply.status, 200, `POST /apply: ${apply.text}\n${zone.log.slice(-3000)}`);
  assert.equal(apply.json.ok, true, apply.text);
  assert.equal(apply.json.applied, 0, apply.text);
  assert.equal(apply.json.skipped, 0, apply.text);
  assert.equal(typeof apply.json.vector, 'object', apply.text);

  for (const reply of [vector, changes, apply]) {
    assert.doesNotMatch(reply.text, /forbidden in request zone/, reply.text);
  }

  // The guard's own ring: not one main-DB op for this feed, in any of the three verbs.
  const violations = conversationViolations(await requestGuardRecent());
  assert.deepEqual(violations, [],
    `main-DB ops inside /api/sync/conversation/: ${JSON.stringify(violations)}`);
});

test('the seed page commits on the owner worker and is idempotent across ticks', async () => {
  // The first /vector call above is the call that ran the one-time seed on the three items
  // `before()` wrote. Pin the COMMIT, and then that a second tick is a no-op.
  const first = await call('GET', '/vector');
  assert.equal(first.status, 200, first.text);
  const origin = String(first.json.instanceId || '');
  assert.equal(first.json.seedDone, true, `a three-item store is seeded in one page: ${first.text}`);

  // Committed, not merely reported: the clock rows and the seed cursor are IN the store. Before
  // this change, the seed threw in the request zone, so nothing was ever written.
  const clock = new Database(baseTable('conversation_item_clock'), { readonly: true });
  try {
    const rows = clock.prepare(
      'SELECT stable_key, origin_instance_id, origin_seq, deleted FROM conversation_item_clock WHERE stable_key LIKE ? ORDER BY origin_seq',
    ).all(`${SEED_PREFIX}%`);
    assert.equal(rows.length, SEEDED_KEYS.length, 'one clock row per pre-existing item');
    for (const row of rows) {
      assert.equal(row.origin_instance_id, origin, 'the seed stamps the origin this node reports');
      assert.equal(Number(row.deleted), 0, row.stable_key);
    }
    assert.equal(new Set(rows.map((row) => Number(row.origin_seq))).size, rows.length, 'one local seq each');
  } finally { clock.close(); }

  // `settings` is tagged core but BASE-RESIDENT (lib/db-domains.js BASE_RESIDENT_TABLES): its
  // physical file is always the base one, so pin the resolver to that routing state.
  const settings = new Database(baseTable('settings', { flipped: false }), { readonly: true });
  try {
    const row = settings.prepare('SELECT value FROM settings WHERE key = ?').get('conversation_clock_seed.cursor');
    assert.ok(row, 'the seed cursor is committed — the route no longer loses it to the request zone');
    assert.equal(JSON.parse(String(row.value)).done, true, String(row.value));
  } finally { settings.close(); }

  const second = await call('GET', '/vector');
  assert.equal(second.status, 200, second.text);
  assert.equal(second.json.seedDone, true, second.text);
  assert.deepEqual(second.json.vector, first.json.vector, 'a completed seed reports the same committed cursor');

  const changes = await call('POST', '/changes', { since: {}, limit: 100 });
  assert.equal(changes.status, 200, changes.text);

  // Addressability. The store reads its own origin through
  // `localConversationInstanceId(db)` on the SAME handle as the clock tables, which finds nothing on
  // a DOMAIN-SPLIT install: this fixture boots with the split ON (its default) and `instance_identity`
  // is core (core.db) while conversation_*_v2 stay firehose (task-manager.db), so the same-handle read
  // comes up empty and the node used to report origin '' and stamp unaddressable rows (the live
  // 16,482-item / zero-clock-row symptom). db.js now registers the identity resolver that routes the
  // question through getDomainDb('core'), so the origin is REAL. Pin that — never '' — or the feed is
  // mute and the seed permanently unaddressable.
  assert.notEqual(origin, '', `the node must report the instance id it stamps with: ${first.text}`);
  const seeded = changes.json.entries.filter((entry) => SEEDED_KEYS.includes(entry.stableKey));
  assert.ok(Number(first.json.vector[origin]) >= SEEDED_KEYS.length,
    `the vector must carry the rows this call seeded: ${first.text}`);
  assert.equal(seeded.length, SEEDED_KEYS.length, 'the seeded rows are on the feed under this node\'s origin');
  for (const entry of seeded) {
    assert.equal(entry.origin, origin, JSON.stringify(entry));
    assert.equal(entry.deleted, 0, JSON.stringify(entry));
    assert.match(String(entry.item?.text || ''), /^seed text /, JSON.stringify(entry));
  }
});

test('an over-cap /apply page is 413 too_many_entries (the owner error code survives)', async () => {
  const entries = Array.from({ length: 2001 }, (unused, index) => ({
    stableKey: `rz-wp3-over-cap-${index}`,
    sessionId: 'rz-wp3-session',
    origin: 'peer-x',
    originSeq: index + 1,
    deleted: 0,
    item: null,
  }));
  const res = await call('POST', '/apply', { sourceInstanceId: 'peer-x', entries });
  assert.equal(res.status, 413, res.text);
  assert.deepEqual(res.json, { ok: false, error: 'too_many_entries' },
    `the owner's CONVERSATION_SYNC_ENTRIES_TOO_LARGE must reach the route as a code, not a 500: ${res.text}`);

  const violations = conversationViolations(await requestGuardRecent());
  assert.deepEqual(violations, [], `main-DB ops inside /api/sync/conversation/: ${JSON.stringify(violations)}`);
});
