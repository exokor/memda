'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const {
  commitConversationProjectionV2,
  deleteCtmProjectionRows,
  ensureConversationProjectionV2,
  getCachedConversationEmbeddingV2,
  listUnextractedProjection,
  placeCtmItems,
  putCachedConversationEmbeddingV2,
  readConversationProjectionV2,
  searchConversationProjectionV2,
} = require('../memory/conversation-projection-v2');

function fixture() {
  const db = new Database(':memory:');
  ensureConversationProjectionV2(db);
  return db;
}

function item(overrides = {}) {
  return {
    stableKey: 'ctm-stable-1', sessionId: 'session-1', turnId: 'turn-1',
    kind: 'assistant_final', text: 'The storage fix is complete.', provider: 'openai',
    model: 'gpt-5.5', createdAtMs: 1000, positionKey: '0001',
    ...overrides,
  };
}

test('Memda projection schema is text-only, one-to-one, and indexed', (t) => {
  const db = fixture();
  t.after(() => db.close());
  const columns = db.prepare('PRAGMA table_info(conversation_projection_v2)').all().map((row) => row.name);
  assert.equal(columns.some((name) => /meta|payload|tool|reasoning|parts/i.test(name)), false);
  assert.throws(() => commitConversationProjectionV2(db, [item({ kind: 'tool_result' })]), /not admissible/i);

  const first = commitConversationProjectionV2(db, [item()], { nowMs: 2000 });
  assert.equal(first.inserted, 1);
  assert.equal(readConversationProjectionV2(db, { sessionId: 'session-1' }).length, 1);
  assert.equal(searchConversationProjectionV2(db, { query: 'storage' }).length, 1);
});

test('equal projection replay is zero-write; correction and placement are narrow', (t) => {
  const db = fixture();
  t.after(() => db.close());
  commitConversationProjectionV2(db, [item()], { nowMs: 2000 });
  const before = Number(db.prepare('SELECT total_changes() AS n').get().n);
  for (let index = 0; index < 100; index += 1) {
    assert.equal(commitConversationProjectionV2(db, [item()], { nowMs: 3000 }).result, 'noop');
  }
  assert.equal(Number(db.prepare('SELECT total_changes() AS n').get().n), before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2').get().n, 1);

  const corrected = commitConversationProjectionV2(db, [item({ text: 'The corrected storage fix is complete.' })], { nowMs: 4000 });
  assert.equal(corrected.corrected, 1);
  assert.equal(searchConversationProjectionV2(db, { query: 'corrected' }).length, 1);
  assert.equal(db.prepare("SELECT value FROM conversation_projection_metrics_v2 WHERE metric='fts_update'").get().value, 1);

  const prior = db.prepare('SELECT text,content_hash,content_version,updated_at_ms FROM conversation_projection_v2').get();
  const placed = commitConversationProjectionV2(db, [item({
    text: 'The corrected storage fix is complete.', positionKey: '0002',
  })], { nowMs: 5000 });
  assert.equal(placed.placementChanged, 1);
  assert.deepEqual(db.prepare('SELECT text,content_hash,content_version,updated_at_ms FROM conversation_projection_v2').get(), prior);
});

test('cyclic projection placement corrections do not rewrite text or FTS', (t) => {
  const db = fixture();
  t.after(() => db.close());
  const firstItems = [
    item({ stableKey: 'ctm-stable-1', positionKey: '0001' }),
    item({
      stableKey: 'ctm-stable-2',
      turnId: 'turn-2',
      text: 'A second final answer.',
      positionKey: '0002',
    }),
  ];
  commitConversationProjectionV2(db, firstItems, { nowMs: 2000 });
  const versions = db.prepare(`
    SELECT stable_key,content_version,updated_at_ms FROM conversation_projection_v2 ORDER BY stable_key
  `).all();

  const result = commitConversationProjectionV2(db, [
    { ...firstItems[0], positionKey: '0002' },
    { ...firstItems[1], positionKey: '0001' },
  ], { nowMs: 3000 });

  assert.equal(result.result, 'placement');
  assert.equal(result.placementChanged, 2);
  assert.deepEqual(readConversationProjectionV2(db, { sessionId: 'session-1' })
    .map((row) => row.stableKey), ['ctm-stable-2', 'ctm-stable-1']);
  assert.deepEqual(db.prepare(`
    SELECT stable_key,content_version,updated_at_ms FROM conversation_projection_v2 ORDER BY stable_key
  `).all(), versions);
  assert.equal(db.prepare("SELECT value FROM conversation_projection_metrics_v2 WHERE metric='fts_update'").get().value, 0);
});

test('embedding cache keys only by model and content hash and never rewrites equal vectors', (t) => {
  const db = fixture();
  t.after(() => db.close());
  commitConversationProjectionV2(db, [item()], { nowMs: 2000 });
  const hash = db.prepare('SELECT content_hash FROM conversation_projection_v2').get().content_hash;
  const vector = Buffer.from(new Float32Array([0.25, 0.5, 0.75]).buffer);
  assert.equal(putCachedConversationEmbeddingV2(db, {
    model: 'embed-v1', contentHash: hash, vector, dimensions: 3, nowMs: 3000,
  }).changes, 1);
  const before = Number(db.prepare('SELECT total_changes() AS n').get().n);
  assert.equal(putCachedConversationEmbeddingV2(db, {
    model: 'embed-v1', contentHash: hash, vector, dimensions: 3, nowMs: 4000,
  }).changes, 0);
  assert.equal(Number(db.prepare('SELECT total_changes() AS n').get().n), before);
  assert.deepEqual(getCachedConversationEmbeddingV2(db, { model: 'embed-v1', contentHash: hash }), {
    vector,
    dimensions: 3,
  });
});

test('placeCtmItems suffixes a colliding position_key exactly as the rebuild script did', (t) => {
  const db = fixture();
  t.after(() => db.close());
  commitConversationProjectionV2(db, [item({ stableKey: 'held', positionKey: '0001' })]);
  const free = item({ stableKey: 'free', positionKey: '0002' });
  const clash = item({ stableKey: 'clash', turnId: 'turn-2', positionKey: '0001' });
  const same = item({ stableKey: 'held', positionKey: '0001' });
  const placed = placeCtmItems(db, [free, clash, same]);
  assert.equal(placed[0], free, 'unchanged items are returned as-is');
  assert.equal(placed[1].positionKey, '0001\u0001ctm:clash:1');
  assert.equal(placed[2], same, 'an item already holding its own position is not a collision');
  commitConversationProjectionV2(db, [placed[1]]);
  const second = placeCtmItems(db, [item({ stableKey: 'clash-2', positionKey: '0001' })]);
  assert.equal(second[0].positionKey, '0001\u0001ctm:clash-2:1');
});

test('deleteCtmProjectionRows removes only origin ctm rows and leaves memda and unmarked rows', (t) => {
  const db = fixture();
  t.after(() => db.close());
  commitConversationProjectionV2(db, [
    item({ stableKey: 'c1', positionKey: '0001' }),
    item({ stableKey: 'c2', turnId: 'turn-2', positionKey: '0002' }),
    item({ stableKey: 'w1', turnId: 'turn-3', positionKey: '0003' }),
    item({ stableKey: 'u1', turnId: 'turn-4', positionKey: '0004' }),
  ]);
  const mark = db.prepare('INSERT INTO conversation_projection_origins_v2(stable_key, origin) VALUES (?, ?)');
  mark.run('c1', 'ctm'); mark.run('c2', 'ctm'); mark.run('w1', 'memda');
  assert.equal(deleteCtmProjectionRows(db, { sessionId: 'session-1', stableKey: 'c1' }), 1);
  assert.equal(deleteCtmProjectionRows(db, { sessionId: 'session-1', stableKey: 'w1' }), 0);
  assert.equal(deleteCtmProjectionRows(db, { sessionId: 'other-session' }), 0);
  assert.equal(deleteCtmProjectionRows(db, { sessionId: 'session-1' }), 1);
  assert.deepEqual(db.prepare('SELECT stable_key FROM conversation_projection_v2 ORDER BY stable_key').all()
    .map((row) => row.stable_key), ['u1', 'w1']);
  assert.deepEqual(db.prepare('SELECT stable_key FROM conversation_projection_origins_v2').all()
    .map((row) => row.stable_key), ['w1']);
});

test("searchConversationProjectionV2 match 'any' ORs the terms; 'all' (default) ANDs them", (t) => {
  const db = fixture();
  t.after(() => db.close());
  commitConversationProjectionV2(db, [item({ text: 'the alpha release shipped' })]);
  assert.equal(searchConversationProjectionV2(db, { query: 'alpha zebra' }).length, 0);
  assert.equal(searchConversationProjectionV2(db, { query: 'alpha zebra', match: 'all' }).length, 0);
  assert.equal(searchConversationProjectionV2(db, { query: 'alpha zebra', match: 'any' }).length, 1);
  assert.equal(searchConversationProjectionV2(db, { query: 'alpha shipped' }).length, 1);
});

test('listUnextractedProjection returns memory-shaped user_prompt rows only, skipping done, exhausted and assistant ones', (t) => {
  const db = fixture();
  t.after(() => db.close());
  db.exec(`CREATE TABLE conversation_projection_extraction_v2 (
    stable_key TEXT PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1,
    updated_at_ms INTEGER NOT NULL) WITHOUT ROWID, STRICT`);
  commitConversationProjectionV2(db, [
    item({ stableKey: 'fresh', positionKey: '0001', createdAtMs: 5000, kind: 'user_prompt', provenance: 'human' }),
    item({ stableKey: 'done', turnId: 't2', positionKey: '0002', createdAtMs: 5001, kind: 'user_prompt', provenance: 'human' }),
    item({ stableKey: 'retry', turnId: 't3', positionKey: '0003', createdAtMs: 5002, kind: 'user_prompt', provenance: 'human' }),
    item({ stableKey: 'spent', turnId: 't4', positionKey: '0004', createdAtMs: 5003, kind: 'user_prompt', provenance: 'human' }),
    item({ stableKey: 'old', turnId: 't5', positionKey: '0005', createdAtMs: 10, kind: 'user_prompt', provenance: 'human' }),
    item({ stableKey: 'assistant', turnId: 't7', positionKey: '0007', createdAtMs: 5005 }),
    item({ stableKey: 'summary', turnId: 't6', positionKey: '0006', createdAtMs: 5004, kind: 'assistant_progress_summary' }),
  ]);
  const ledger = db.prepare('INSERT INTO conversation_projection_extraction_v2 VALUES (?, ?, ?, 1)');
  ledger.run('done', 'done', 1); ledger.run('retry', 'failed', 2); ledger.run('spent', 'failed', 3);
  const rows = listUnextractedProjection(db, { sinceMs: 1000, limit: 10 });
  assert.deepEqual(rows.map((row) => row.id).sort(), ['conversation-v2:fresh', 'conversation-v2:retry']);
  assert.equal(rows[0].source, 'ctm');
  assert.ok(rows.every((row) => typeof row.content === 'string' && row.content));
});

// ── The integrity ensure ────────────────────────────────────────────────────────
// Migration 110 / the fresh-boot ensure: two honest-unknown provenance columns on the projection and
// the NON-UNIQUE assertion-fingerprint index. This exercises the REAL production module.
const { ensureAgentMemoryIntegritySchema } = require('../brain/agent-memory-integrity-schema');

test('v110: the integrity ensure adds honest-unknown provenance columns without backfilling authority', (t) => {
  const db = fixture();
  t.after(() => db.close());
  commitConversationProjectionV2(db, [item()]);
  const before = db.prepare('SELECT stable_key FROM conversation_projection_v2').all().map((row) => row.stable_key);
  assert.deepEqual(before, ['ctm-stable-1']);

  ensureAgentMemoryIntegritySchema(db);

  const columns = db.prepare('PRAGMA table_info(conversation_projection_v2)').all().map((row) => row.name);
  assert.ok(columns.includes('provenance'), `provenance missing: ${columns.join(',')}`);
  assert.ok(columns.includes('authority_json'), `authority_json missing: ${columns.join(',')}`);
  // The existing row keeps its text and gains NO owner claim: the migration never backfills authority.
  const existing = db.prepare('SELECT text, provenance, authority_json FROM conversation_projection_v2').get();
  assert.equal(existing.provenance, '');
  assert.equal(existing.authority_json, '{}');
  assert.ok(existing.text.length > 0, 'the historical text stays readable');

  // Idempotent: a second ensure is a no-op, not a duplicate-column error.
  ensureAgentMemoryIntegritySchema(db);
  // The new columns are writable like any other (they are plain STRICT TEXT).
  db.prepare("UPDATE conversation_projection_v2 SET provenance = ?, authority_json = ? WHERE stable_key = ?")
    .run('application:fleet_resolver', '{"schema":1,"state":"proved"}', 'ctm-stable-1');
  assert.equal(db.prepare('SELECT provenance FROM conversation_projection_v2').get().provenance,
    'application:fleet_resolver');
});

test('v110: the assertion-fingerprint index is NON-unique so a replica write is never rejected', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE knowledge (
      id TEXT PRIMARY KEY, status TEXT, extraction_method TEXT, metadata_json TEXT
    );
  `);
  ensureAgentMemoryIntegritySchema(db);
  const index = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='knowledge_agent_assertion'").get();
  assert.ok(index && /CREATE INDEX/i.test(index.sql) && !/UNIQUE/i.test(index.sql),
    `knowledge_agent_assertion must be a non-unique expression index: ${index && index.sql}`);
  const insert = db.prepare(
    'INSERT INTO knowledge (id, status, extraction_method, metadata_json) VALUES (?, ?, ?, ?)',
  );
  // Two ACTIVE automatic rows with the SAME fingerprint are both accepted — a UNIQUE index would
  // have made the second a constraint failure on a replica that legitimately holds both.
  insert.run('k1', 'active', 'agent-memory', JSON.stringify({ agent_memory: { assertion_fingerprint: 'fp-1' } }));
  insert.run('k2', 'active', 'agent-memory', JSON.stringify({ agent_memory: { assertion_fingerprint: 'fp-1' } }));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge').get().n, 2);
});

// ── The projection door ──────────────────────────────────────────────
// TRUSTED PROJECTION CUSTODY, unit tier: the projection door itself. The integration contracts (the
// trusted subscriber handoff, the two real page operations and their rollback) live in
// tests-integration/helpers/conversation-projection-custody-contracts.js and are registered once from
// the subscriber test; the cases below pin the module's own write-door rules over a bare fixture.
const { sourceTextSha256 } = require('@memda/shared/agent-memory-source');
const { computeAuthorityRevision } = require('@memda/shared/agent-memory-origin-authority');
const { encodeSourceFence, bindPromptOrigins } = require('@memda/shared/agent-memory-source-binding');
const {
  UNKNOWN_AUTHORITY,
  splitTrustedProjectionPage,
} = require('../memory/conversation-projection-custody');

const CUSTODY_PROMPT = 'The storage fix is complete.';
const CUSTODY_ANSWER = 'An answer that closes the window.';
const CUSTODY_START = 10;
const CUSTODY_ANSWER_START = CUSTODY_START + CUSTODY_PROMPT.length;
const CUSTODY_WINDOW_END = CUSTODY_ANSWER_START + CUSTODY_ANSWER.length;
const CUSTODY_FENCE = encodeSourceFence({
  v: 1, unit: 'byte', source_id: 'src-1', source_fingerprint: 'c'.repeat(64), position: CUSTODY_START,
});

function custodyItem(overrides = {}) {
  return item({
    kind: 'user_prompt', provenance: 'human', text: CUSTODY_PROMPT, ...overrides,
  });
}

// A GENUINE sealed map, produced by the REAL shared binder over a REAL journal row (never hand-written
// 'proved' JSON) and split by the real trusted page adapter.
function custodyPageBindings() {
  const journal = {
    origin_id: 'o-unit', ctm_session_id: 'session-1', provider_session_id: 'provider-1',
    process_generation: 1, actor: 'owner', source: 'owner_ui', submission_id: null,
    text_sha256: sourceTextSha256(CUSTODY_PROMPT), source_cursor: CUSTODY_FENCE,
    coverage_epoch: 'epoch-unit', source_repository_id: null, source_memory_repository_id: null,
    matched_stable_key: 'ctm-stable-1', created_at_ms: 7,
  };
  journal.authority_revision = computeAuthorityRevision(journal);
  const bound = bindPromptOrigins({
    items: [
      {
        stable_key: 'ctm-stable-1', kind: 'user_prompt', text: CUSTODY_PROMPT,
        source_position_start: CUSTODY_START, source_position_end: CUSTODY_ANSWER_START,
      },
      {
        stable_key: 'ctm-stable-1-answer', kind: 'assistant_final', text: CUSTODY_ANSWER,
        source_position_start: CUSTODY_ANSWER_START, source_position_end: CUSTODY_WINDOW_END,
      },
    ],
    origins: [journal],
    window_complete: true, window_start: 0, window_end: CUSTODY_WINDOW_END,
    position_unit: 'byte', source_id: 'src-1', source_fingerprint: 'c'.repeat(64),
    ctm_session_id: 'session-1', provider_session_id: 'provider-1',
  });
  assert.equal(bound.state, 'ok', `the probe window must bind: ${bound.reason}`);
  const raw = bound.entries.get('ctm-stable-1').authority_json;
  assert.equal(JSON.parse(raw).state, 'proved');
  return splitTrustedProjectionPage([{ ...custodyItem(), authority: raw }], { originSchema: 1 }).bindings;
}

test('v110: a bare projection fixture already carries the honest-unknown custody columns', (t) => {
  const db = fixture();
  t.after(() => db.close());
  const columns = db.prepare('PRAGMA table_info(conversation_projection_v2)').all().map((entry) => entry.name);
  assert.ok(columns.includes('provenance') && columns.includes('authority_json'), columns.join(','));
  const declared = db.prepare(
    "SELECT dflt_value AS v FROM pragma_table_info('conversation_projection_v2') WHERE name='authority_json'",
  ).get();
  assert.equal(declared.v, "'{}'", 'the column default is the SAME honest unknown this door writes');
  // The ensure runs on every commit, so a rerun must stay a no-op rather than a duplicate-column error.
  ensureConversationProjectionV2(db);
  ensureConversationProjectionV2(db);
  assert.deepEqual(db.prepare('PRAGMA table_info(conversation_projection_v2)').all().map((entry) => entry.name), columns);
});

test('custody door: an authority-only change is exactly ONE metadata write and no content revision', (t) => {
  const db = fixture();
  t.after(() => db.close());
  commitConversationProjectionV2(db, [custodyItem()], { nowMs: 2_000 });
  const before = db.prepare('SELECT text,content_hash,content_version FROM conversation_projection_v2').get();
  assert.equal(db.prepare('SELECT authority_json FROM conversation_projection_v2').get().authority_json,
    UNKNOWN_AUTHORITY, 'a page with no custody stores the declared honest unknown');
  assert.equal(db.prepare('SELECT provenance FROM conversation_projection_v2').get().provenance, 'human');

  const changes = Number(db.prepare('SELECT total_changes() AS n').get().n);
  const result = commitConversationProjectionV2(db, [custodyItem()], {
    nowMs: 3_000, trustedProjectionBindings: custodyPageBindings(),
  });
  assert.equal(result.result, 'metadata');
  assert.equal(result.metadataChanged, 1);
  assert.equal(Number(db.prepare('SELECT total_changes() AS n').get().n) - changes, 1,
    'an authority-only correction is exactly one write');
  assert.deepEqual(db.prepare('SELECT text,content_hash,content_version FROM conversation_projection_v2').get(), before,
    'text, content hash and content version are all untouched');
  const stored = JSON.parse(db.prepare('SELECT authority_json FROM conversation_projection_v2').get().authority_json);
  assert.equal(stored.state, 'proved');
  assert.equal(stored.origin.actor, 'owner');
  assert.equal(stored.binding.stable_key, 'ctm-stable-1');

  // A true replay of the identical completion is a zero-write no-op.
  const settled = Number(db.prepare('SELECT total_changes() AS n').get().n);
  assert.equal(commitConversationProjectionV2(db, [custodyItem()], {
    nowMs: 4_000, trustedProjectionBindings: custodyPageBindings(),
  }).result, 'noop');
  assert.equal(Number(db.prepare('SELECT total_changes() AS n').get().n), settled);
});

test('custody door: item JSON cannot upgrade a proof, and a correction clears it without a map', (t) => {
  const db = fixture();
  t.after(() => db.close());
  commitConversationProjectionV2(db, [custodyItem()], {
    nowMs: 2_000, trustedProjectionBindings: custodyPageBindings(),
  });
  const proved = db.prepare('SELECT authority_json FROM conversation_projection_v2').get().authority_json;
  assert.notEqual(proved, UNKNOWN_AUTHORITY);

  // (a) A candidate that carries the custody itself is refused outright by admission.
  for (const field of ['authority', 'authority_json', 'origin_authority']) {
    assert.throws(() => commitConversationProjectionV2(db, [custodyItem({ [field]: proved })]),
      /not admissible|unknown_durable_field/);
  }
  // (b) A caller-built object is not a seal, so an arbitrary label writes nothing.
  commitConversationProjectionV2(db, [custodyItem()], {
    nowMs: 3_000,
    trustedProjectionBindings: new Map([
      ['ctm-stable-1', { stable_key: 'ctm-stable-1', authority_json: proved }],
    ]),
  });
  assert.equal(db.prepare('SELECT authority_json FROM conversation_projection_v2').get().authority_json, proved);

  // (c) A generic caller with no map at all: unchanged content keeps the proof, changed content drops it.
  assert.equal(commitConversationProjectionV2(db, [custodyItem()], { nowMs: 4_000 }).result, 'noop');
  assert.equal(db.prepare('SELECT authority_json FROM conversation_projection_v2').get().authority_json, proved);
  commitConversationProjectionV2(db, [custodyItem({ text: 'A corrected storage fix.' })], { nowMs: 5_000 });
  assert.equal(db.prepare('SELECT authority_json FROM conversation_projection_v2').get().authority_json,
    UNKNOWN_AUTHORITY, 'a corrected text never keeps the proof the correction invalidated');
});

test('listUnextractedProjection reports the actual stored provenance and bounded custody', (t) => {
  const db = fixture();
  t.after(() => db.close());
  db.exec(`CREATE TABLE conversation_projection_extraction_v2 (
    stable_key TEXT PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1,
    updated_at_ms INTEGER NOT NULL) WITHOUT ROWID, STRICT`);
  commitConversationProjectionV2(db, [custodyItem({ createdAtMs: 5_000 })], {
    nowMs: 2_000, trustedProjectionBindings: custodyPageBindings(),
  });
  const [entry] = listUnextractedProjection(db, { sinceMs: 1_000, limit: 5 });
  assert.equal(entry.id, 'conversation-v2:ctm-stable-1');
  assert.equal(entry.source, 'ctm', 'the selection, ids and row types are unchanged');
  assert.equal(entry.provenance, 'human');
  assert.equal(entry.authority_json,
    db.prepare('SELECT authority_json FROM conversation_projection_v2').get().authority_json,
    'the reader is handed the EXACT stored document, never a re-serialized copy');
  // A malformed or oversized stored value reads as the honest unknown rather than a truncated claim.
  db.prepare("UPDATE conversation_projection_v2 SET authority_json = ? WHERE stable_key = 'ctm-stable-1'")
    .run(`{"v":1,"pad":"${'x'.repeat(20_000)}"}`);
  assert.equal(listUnextractedProjection(db, { sinceMs: 1_000, limit: 5 })[0].authority_json, UNKNOWN_AUTHORITY);
});
