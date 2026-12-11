'use strict';

const test = require('node:test');
const { before, after } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
  readConversationItemsV2,
  searchConversationItemsV2,
  verifyConversationFtsV2,
} = require('../lib/conversation-store-v2');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-conversation-v2-'));
  const dbPath = path.join(dir, 'task-manager.db');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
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

function item(overrides = {}) {
  const base = {
    stableKey: 'stable-1',
    sessionId: 'session-1',
    turnId: 'turn-1',
    kind: 'user_prompt',
    text: 'Inspect the database.',
    provider: 'claude',
    model: null,
    createdAtMs: 1_000,
    positionKey: '0001',
    ...overrides,
  };
  // Provenance belongs to the two user-role kinds and must be '' elsewhere, so
  // it follows whatever kind the override picked rather than being pinned here.
  if (base.provenance === undefined) {
    base.provenance = base.kind === 'user_prompt' ? 'human'
      : (base.kind === 'context_note' ? 'peer' : '');
  }
  return base;
}

function cursor(overrides = {}) {
  return {
    sourceId: 'claude:session-1',
    provider: 'claude',
    sourceFingerprint: 'fingerprint-1',
    byteOffset: 100,
    sourceSize: 100,
    parserVersion: 1,
    ...overrides,
  };
}

function totalChanges(db) {
  return Number(db.prepare('SELECT total_changes() AS n').get().n);
}

function metric(db, name) {
  return Number(db.prepare('SELECT value FROM conversation_storage_metrics_v2 WHERE metric=?').get(name)?.value || 0);
}

function generationRow(db, sessionId = 'session-1') {
  return db.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get(sessionId);
}

test('row lifetime survives appends, ordering/content/source/parser invalidations and manifest restamps', t => {
  const f = fixture();
  t.after(() => f.close());
  const commit = (items, changes = {}, extra = {}) => commitConversationBatchV2(f.db, {
    items, cursor: cursor(changes), nowMs: 2000, ...extra,
  });
  commit([item()]);
  const born = generationRow(f.db);
  assert.match(born.history_lifetime_id, /^[0-9a-f]{32}$/);
  commit([item({ stableKey: 'other-session-item', sessionId: 'session-2' })], { sourceId: 'claude:session-2' });
  assert.match(generationRow(f.db, 'session-2').history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.notEqual(generationRow(f.db, 'session-2').history_lifetime_id, born.history_lifetime_id);
  const assertRetained = expected => {
    const row = generationRow(f.db);
    assert.equal(row.history_lifetime_id, born.history_lifetime_id);
    assert.equal(row.generation, expected);
  };
  const tail = item({ stableKey: 'tail', positionKey: '0003', text: 'Tail text.' });
  commit([tail], { byteOffset: 200, sourceSize: 200 });
  assertRetained(2);
  commit([item({ stableKey: 'earlier', positionKey: '0000', text: 'Earlier text.' })], { byteOffset: 300, sourceSize: 300 });
  assertRetained(3);
  commit([item({ text: 'Corrected text.' })], { byteOffset: 400, sourceSize: 400 });
  assertRetained(4);
  commit([item({ text: 'Corrected text.', positionKey: '0002' })], { byteOffset: 500, sourceSize: 500 });
  assertRetained(5);
  commit([tail], { byteOffset: 600, sourceSize: 600 }, { removals: [{ sessionId: 'session-1', stableKey: 'earlier' }] });
  assertRetained(6);
  commit([tail], { sourceId: 'claude:new-source', byteOffset: 700, sourceSize: 700 });
  assertRetained(7);
  commit([tail], { sourceId: 'claude:new-source', parserVersion: 2, byteOffset: 800, sourceSize: 800 });
  assertRetained(8);
  commit([tail], { sourceId: 'claude:new-source', parserVersion: 2, sourceFingerprint: 'restamp-before', byteOffset: 900, sourceSize: 900 });
  assertRetained(8);
  const beforeContent = readConversationItemsV2(f.db, { sessionId: 'session-1' });
  const beforeOutbox = f.db.prepare('SELECT * FROM conversation_projection_outbox_v2').all();
  const { restampIdentity } = require('../lib/transcript-manifest-store');
  const stamped = restampIdentity(f.db, [{ path: path.join(path.dirname(f.dbPath), 'new-source.jsonl'),
    dev: 'new-dev', ino: 'new-ino', size: 900, mtimeMs: 4000,
    provider: 'claude', agentSessionId: 'new-source', memberKind: 'main' }]);
  assert.equal(stamped.generations, 1);
  assert.equal(stamped.cursors, 1);
  assert.notEqual(generationRow(f.db).source_fingerprint, 'restamp-before');
  assertRetained(8);
  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: 'session-1' }), beforeContent);
  assert.deepEqual(f.db.prepare('SELECT * FROM conversation_projection_outbox_v2').all(), beforeOutbox);
  assert.equal(f.db.prepare('SELECT byte_offset FROM conversation_ingest_cursor_v2 WHERE source_id=?').get('claude:new-source').byte_offset, 900);
});

test('a failure after row birth rolls back lifetime, content, cursor and outbox', t => {
  const f = fixture();
  t.after(() => f.close());
  const prepare = f.db.prepare.bind(f.db);
  let observedBirth;
  t.mock.method(f.db, 'prepare', sql => {
    const statement = prepare(sql);
    if (sql.includes('INSERT INTO conversation_ingest_cursor_v2')) {
      t.mock.method(statement, 'run', () => {
        observedBirth = generationRow(f.db);
        throw new Error('injected failure after lifetime birth');
      });
    }
    return statement;
  });
  const batch = { items: [item()], cursor: cursor(), nowMs: 2000 };
  assert.throws(() => commitConversationBatchV2(f.db, batch), /after lifetime birth/);
  assert.match(observedBirth.history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.equal(generationRow(f.db), undefined);
  for (const table of ['conversation_text_items_v2', 'conversation_ingest_cursor_v2', 'conversation_projection_outbox_v2']) {
    assert.equal(prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  }
  t.mock.restoreAll();
  assert.equal(commitConversationBatchV2(f.db, batch).result, 'new');
  assert.match(generationRow(f.db).history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.notEqual(generationRow(f.db).history_lifetime_id, observedBirth.history_lifetime_id);
  assert.equal(readConversationItemsV2(f.db, { sessionId: 'session-1' })[0].text, item().text);
});

test('native lifetime CHECK rejects malformed character and byte lengths and keeps transitional empty text', t => {
  const f = fixture();
  t.after(() => f.close());
  commitConversationBatchV2(f.db, { items: [item()], cursor: cursor() });
  const born = generationRow(f.db).history_lifetime_id;
  const column = f.db.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().find(row => row.name === 'history_lifetime_id');
  assert.equal(column.type, 'TEXT');
  assert.equal(column.notnull, 1);
  assert.equal(column.dflt_value, "''");
  const update = f.db.prepare('UPDATE conversation_session_generation_v2 SET history_lifetime_id=? WHERE session_id=?');
  for (const invalid of [null, Buffer.from('abc'), 'a'.repeat(31), 'a'.repeat(33), 'A'.repeat(32), 'g'.repeat(32),
    'a'.repeat(32) + '\0suffix', 'a'.repeat(31) + '\0', 'a'.repeat(31) + 'é']) {
    assert.throws(() => update.run(invalid, 'session-1'), /constraint|TEXT/i);
    assert.equal(generationRow(f.db).history_lifetime_id, born);
  }
  update.run('', 'session-1');
  ensureConversationStoreV2(f.db);
  assert.equal(generationRow(f.db).history_lifetime_id, '', 'ordinary ensure must not qualify an empty transitional ID');
});

test('v2 schema is strict, text-only, and separates content, placement, cursor, FTS, and outbox', (t) => {
  const f = fixture();
  t.after(() => f.close());

  const tables = new Set(f.db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')").all().map((row) => row.name));
  for (const name of [
    'conversation_text_items_v2',
    'conversation_item_placement_v2',
    'conversation_ingest_cursor_v2',
    'conversation_text_fts_v2',
    'conversation_projection_outbox_v2',
  ]) assert.equal(tables.has(name), true, name);

  const forbiddenColumn = /(?:^|_)(?:meta|payload|parts|tool|reasoning)(?:_|$)/i;
  for (const table of ['conversation_text_items_v2', 'conversation_item_placement_v2', 'conversation_ingest_cursor_v2']) {
    const columns = f.db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
    assert.equal(columns.some((column) => forbiddenColumn.test(column)), false, `${table}: ${columns.join(', ')}`);
  }

  assert.throws(() => f.db.prepare(`
    INSERT INTO conversation_text_items_v2
      (stable_key,session_id,turn_id,kind,text,content_hash,provider,created_at_ms)
    VALUES ('x','s','t','tool_result','bad',X'01','claude',1)
  `).run(), /CHECK constraint/i);
});

test('first commit inserts one durable row and 100 exact replays are true no-ops', (t) => {
  const f = fixture();
  t.after(() => f.close());
  const batch = { items: [item()], cursor: cursor(), nowMs: 2_000 };

  const first = commitConversationBatchV2(f.db, batch);
  assert.deepEqual(first, {
    result: 'new',
    contentChanges: 1,
    inserted: 1,
    corrected: 0,
    insertedUserPrompts: 1,
    insertedAssistantItems: 0,
    maxInsertedItemId: 1,
    placementChanges: 1,
    supersededPlacements: 0,
    removalChanges: 0,
    replayDeduped: 0,
    replacedRemovals: 0,
    cursorChanges: 1,
    outboxChanges: 1,
    changedStableKeys: ['stable-1'],
  });
  assert.equal(readConversationItemsV2(f.db, { sessionId: 'session-1' }).length, 1);
  assert.equal(searchConversationItemsV2(f.db, { query: 'database', sessionId: 'session-1' }).length, 1);
  assert.equal(metric(f.db, 'fts_insert'), 1);

  const lifetimeBefore = f.db.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('session-1');
  assert.match(lifetimeBefore.history_lifetime_id, /^[0-9a-f]{32}$/);

  f.db.pragma('wal_checkpoint(PASSIVE)');
  const beforeChanges = totalChanges(f.db);
  const beforeWal = fs.existsSync(`${f.dbPath}-wal`) ? fs.statSync(`${f.dbPath}-wal`).size : 0;
  const before = f.db.prepare('SELECT content_version,updated_at_ms FROM conversation_text_items_v2 WHERE stable_key=?').get('stable-1');
  const outboxBefore = f.db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2').get().n;

  for (let i = 0; i < 100; i += 1) {
    assert.deepEqual(commitConversationBatchV2(f.db, batch), {
      result: 'noop',
      contentChanges: 0,
      inserted: 0,
      corrected: 0,
      insertedUserPrompts: 0,
      insertedAssistantItems: 0,
      maxInsertedItemId: 0,
      placementChanges: 0,
      removalChanges: 0,
      replayDeduped: 0,
      cursorChanges: 0,
      outboxChanges: 0,
      changedStableKeys: [],
    });
  }

  assert.equal(totalChanges(f.db), beforeChanges);
  assert.deepEqual(f.db.prepare('SELECT * FROM conversation_session_generation_v2 WHERE session_id=?').get('session-1'), lifetimeBefore);
  assert.deepEqual(f.db.prepare('SELECT content_version,updated_at_ms FROM conversation_text_items_v2 WHERE stable_key=?').get('stable-1'), before);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2').get().n, outboxBefore);
  assert.equal(metric(f.db, 'fts_insert'), 1);
  assert.equal(metric(f.db, 'fts_update'), 0);
  const afterWal = fs.existsSync(`${f.dbPath}-wal`) ? fs.statSync(`${f.dbPath}-wal`).size : 0;
  assert.equal(afterWal, beforeWal);
});

test('a true text correction changes one content row and one FTS document', (t) => {
  const f = fixture();
  t.after(() => f.close());
  commitConversationBatchV2(f.db, { items: [item()], cursor: cursor(), nowMs: 2_000 });

  const result = commitConversationBatchV2(f.db, {
    items: [item({ text: 'Inspect the corrected database.' })],
    cursor: cursor({ sourceFingerprint: 'fingerprint-2' }),
    nowMs: 3_000,
  });

  assert.equal(result.result, 'corrected');
  assert.equal(result.contentChanges, 1);
  assert.equal(result.inserted, 0);
  assert.equal(result.corrected, 1);
  assert.equal(result.insertedUserPrompts, 0);
  assert.equal(result.maxInsertedItemId, 0);
  assert.equal(result.placementChanges, 0);
  assert.equal(metric(f.db, 'fts_update'), 1);
  assert.equal(searchConversationItemsV2(f.db, { query: 'corrected' }).length, 1);
  assert.equal(searchConversationItemsV2(f.db, { query: 'database' }).length, 1);
  assert.equal(f.db.prepare('SELECT content_version FROM conversation_text_items_v2 WHERE stable_key=?').get('stable-1').content_version, 2);
  assert.deepEqual(verifyConversationFtsV2(f.db), { ok: true, itemCount: 1, ftsCount: 1 });
});

test('placement-only changes never rewrite content or FTS', (t) => {
  const f = fixture();
  t.after(() => f.close());
  commitConversationBatchV2(f.db, { items: [item()], cursor: cursor(), nowMs: 2_000 });
  const prior = f.db.prepare('SELECT text,content_hash,content_version,updated_at_ms FROM conversation_text_items_v2 WHERE stable_key=?').get('stable-1');

  const result = commitConversationBatchV2(f.db, {
    items: [item({ positionKey: '0002' })],
    cursor: cursor({ sourceFingerprint: 'fingerprint-2' }),
    nowMs: 3_000,
  });

  assert.equal(result.result, 'placement');
  assert.equal(result.contentChanges, 0);
  assert.equal(result.placementChanges, 1);
  assert.equal(result.removalChanges, 0);
  assert.deepEqual(f.db.prepare('SELECT text,content_hash,content_version,updated_at_ms FROM conversation_text_items_v2 WHERE stable_key=?').get('stable-1'), prior);
  assert.equal(metric(f.db, 'fts_update'), 0);
});

test('cyclic placement corrections swap ordering without rewriting content or FTS', (t) => {
  const f = fixture();
  t.after(() => f.close());
  const firstItems = [
    item({ stableKey: 'stable-1', positionKey: '0001' }),
    item({
      stableKey: 'stable-2',
      turnId: 'turn-2',
      kind: 'assistant_final',
      text: 'The answer.',
      positionKey: '0002',
    }),
  ];
  commitConversationBatchV2(f.db, {
    items: firstItems,
    cursor: cursor({ byteOffset: 200, sourceSize: 200 }),
    nowMs: 2_000,
  });
  const versions = f.db.prepare(`
    SELECT stable_key,content_version,updated_at_ms FROM conversation_text_items_v2 ORDER BY stable_key
  `).all();

  const result = commitConversationBatchV2(f.db, {
    items: [
      { ...firstItems[0], positionKey: '0002' },
      { ...firstItems[1], positionKey: '0001' },
    ],
    cursor: cursor({ sourceFingerprint: 'fingerprint-2', byteOffset: 201, sourceSize: 201 }),
    nowMs: 3_000,
  });

  assert.equal(result.result, 'placement');
  assert.equal(result.contentChanges, 0);
  assert.equal(result.placementChanges, 2);
  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: 'session-1' })
    .map((row) => row.stableKey), ['stable-2', 'stable-1']);
  assert.deepEqual(f.db.prepare(`
    SELECT stable_key,content_version,updated_at_ms FROM conversation_text_items_v2 ORDER BY stable_key
  `).all(), versions);
  assert.equal(metric(f.db, 'fts_update'), 0);
});

test('advancing across rejected-only bytes changes only the narrow cursor row', (t) => {
  const f = fixture();
  t.after(() => f.close());
  commitConversationBatchV2(f.db, { items: [item()], cursor: cursor(), nowMs: 2_000 });
  const before = {
    content: f.db.prepare('SELECT * FROM conversation_text_items_v2').all(),
    placement: f.db.prepare('SELECT * FROM conversation_item_placement_v2').all(),
    outbox: f.db.prepare('SELECT * FROM conversation_projection_outbox_v2').all(),
    ftsInsert: metric(f.db, 'fts_insert'),
    ftsUpdate: metric(f.db, 'fts_update'),
  };

  const result = commitConversationBatchV2(f.db, {
    items: [item()],
    cursor: cursor({ byteOffset: 175, sourceSize: 175 }),
    nowMs: 3_000,
  });

  assert.equal(result.result, 'cursor_only');
  assert.equal(result.contentChanges, 0);
  assert.equal(result.placementChanges, 0);
  assert.equal(result.cursorChanges, 1);
  assert.equal(result.outboxChanges, 0);
  assert.deepEqual(f.db.prepare('SELECT * FROM conversation_text_items_v2').all(), before.content);
  assert.deepEqual(f.db.prepare('SELECT * FROM conversation_item_placement_v2').all(), before.placement);
  assert.deepEqual(f.db.prepare('SELECT * FROM conversation_projection_outbox_v2').all(), before.outbox);
  assert.equal(metric(f.db, 'fts_insert'), before.ftsInsert);
  assert.equal(metric(f.db, 'fts_update'), before.ftsUpdate);
});

test('complete snapshots hide removed placements without rewriting text or FTS', (t) => {
  const f = fixture();
  t.after(() => f.close());
  const first = {
    items: [
      item({ stableKey: 'stable-1', positionKey: '0001' }),
      item({ stableKey: 'stable-2', kind: 'assistant_final', text: 'Initial answer.', positionKey: '0002' }),
    ],
    cursor: cursor({ byteOffset: 200, sourceSize: 200 }),
    snapshotComplete: true,
    snapshotSessionId: 'session-1',
    nowMs: 2_000,
  };
  assert.equal(commitConversationBatchV2(f.db, first).contentChanges, 2);
  const ftsBefore = metric(f.db, 'fts_update');

  const reduced = {
    ...first,
    items: [item({ stableKey: 'stable-1', positionKey: '0001' })],
    cursor: cursor({ byteOffset: 201, sourceSize: 201 }),
    nowMs: 3_000,
  };
  const result = commitConversationBatchV2(f.db, reduced);
  assert.equal(result.result, 'placement');
  assert.equal(result.contentChanges, 0);
  assert.equal(result.placementChanges, 1);
  assert.equal(result.removalChanges, 1);
  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: 'session-1' }).map((row) => row.stableKey), ['stable-1']);
  assert.equal(metric(f.db, 'fts_update'), ftsBefore);
  assert.equal(
    f.db.prepare("SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2 WHERE change_kind='deleted'").get().n,
    1,
  );

  const beforeReplay = totalChanges(f.db);
  assert.equal(commitConversationBatchV2(f.db, reduced).result, 'noop');
  assert.equal(totalChanges(f.db), beforeReplay);
});

test('targeted delta removals hide an exact placement atomically and replay as a no-op', (t) => {
  const f = fixture();
  t.after(() => f.close());
  const provisional = item({
    stableKey: 'provisional-final',
    kind: 'assistant_final',
    text: 'The answer is still streaming.',
    positionKey: '0001',
  });
  commitConversationBatchV2(f.db, {
    items: [provisional],
    cursor: cursor({ byteOffset: 100, sourceSize: 100 }),
    nowMs: 2_000,
  });
  const generationBefore = f.db.prepare(
    'SELECT generation FROM conversation_session_generation_v2 WHERE session_id=?',
  ).get('session-1').generation;

  const canonical = item({
    stableKey: 'canonical-final',
    turnId: 'turn-2',
    kind: 'assistant_final',
    text: 'The answer is still streaming. It is now complete.',
    positionKey: '0002',
  });
  const batch = {
    items: [canonical],
    removals: [{ sessionId: 'session-1', stableKey: 'provisional-final' }],
    cursor: cursor({ byteOffset: 200, sourceSize: 200 }),
    nowMs: 3_000,
  };
  const result = commitConversationBatchV2(f.db, batch);

  assert.equal(result.result, 'new');
  assert.equal(result.contentChanges, 1);
  assert.equal(result.placementChanges, 2, 'one insertion and one exact tombstone');
  assert.equal(result.removalChanges, 1);
  assert.deepEqual(result.changedStableKeys.sort(), ['canonical-final', 'provisional-final']);
  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: 'session-1' })
    .map((row) => row.stableKey), ['canonical-final']);
  assert.deepEqual(f.db.prepare(`SELECT stable_key,visible,position_key
      FROM conversation_item_placement_v2 WHERE session_id=? ORDER BY stable_key`).all('session-1'), [
    { stable_key: 'canonical-final', visible: 1, position_key: '0002' },
    { stable_key: 'provisional-final', visible: 0, position_key: '\u0001deleted:provisional-final' },
  ]);
  assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2
    WHERE stable_key='provisional-final' AND change_kind='deleted'`).get().n, 1);
  assert.equal(f.db.prepare(
    'SELECT generation FROM conversation_session_generation_v2 WHERE session_id=?',
  ).get('session-1').generation, generationBefore + 1);

  const beforeReplay = totalChanges(f.db);
  assert.equal(commitConversationBatchV2(f.db, batch).result, 'noop');
  assert.equal(totalChanges(f.db), beforeReplay);
});

test('unknown targeted removals are idempotent cursor progress and never hide another row', (t) => {
  const f = fixture();
  t.after(() => f.close());
  commitConversationBatchV2(f.db, {
    items: [item()],
    cursor: cursor({ byteOffset: 100, sourceSize: 100 }),
    nowMs: 2_000,
  });
  const batch = {
    items: [],
    removals: [{ sessionId: 'session-1', stableKey: 'not-present' }],
    cursor: cursor({ byteOffset: 200, sourceSize: 200 }),
    nowMs: 3_000,
  };

  const result = commitConversationBatchV2(f.db, batch);
  assert.equal(result.result, 'cursor_only');
  assert.equal(result.removalChanges, 0);
  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: 'session-1' })
    .map((row) => row.stableKey), ['stable-1']);
  const beforeReplay = totalChanges(f.db);
  assert.equal(commitConversationBatchV2(f.db, batch).result, 'noop');
  assert.equal(totalChanges(f.db), beforeReplay);
});

test('a removal whose key is re-added in the same batch is a re-placement (add wins), replay is a no-op', (t) => {
  const f = fixture();
  t.after(() => f.close());
  commitConversationBatchV2(f.db, {
    items: [item({ positionKey: '0001' })],
    cursor: cursor({ byteOffset: 100, sourceSize: 100 }),
    nowMs: 2_000,
  });
  const batch = {
    items: [item({ positionKey: '0002' })],
    removals: [{ sessionId: 'session-1', stableKey: 'stable-1' }],
    cursor: cursor({ byteOffset: 200, sourceSize: 200 }),
    nowMs: 3_000,
  };
  const result = commitConversationBatchV2(f.db, batch);
  assert.equal(result.replacedRemovals, 1);
  assert.equal(result.removalChanges, 0, 'the replaced removal never reaches SQL');
  const visible = f.db.prepare(`SELECT stable_key,position_key FROM conversation_item_placement_v2
    WHERE session_id=? AND visible=1`).all('session-1');
  assert.deepEqual(visible, [{ stable_key: 'stable-1', position_key: '0002' }]);
  assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM conversation_item_placement_v2
    WHERE session_id=? AND position_key='0001'`).get('session-1').n, 0, 'the p1 placement is gone');
  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: 'session-1' }).map((row) => row.stableKey), ['stable-1']);

  const beforeReplay = totalChanges(f.db);
  assert.equal(commitConversationBatchV2(f.db, batch).result, 'noop');
  assert.equal(totalChanges(f.db), beforeReplay);
});

test('targeted removal and replacement roll back together when replacement admission fails', (t) => {
  const f = fixture();
  t.after(() => f.close());
  commitConversationBatchV2(f.db, {
    items: [item({ stableKey: 'provisional-final', kind: 'assistant_final', text: 'Partial.' })],
    cursor: cursor({ byteOffset: 100, sourceSize: 100 }),
    nowMs: 2_000,
  });
  commitConversationBatchV2(f.db, {
    items: [item({
      stableKey: 'foreign-final',
      sessionId: 'session-2',
      turnId: 'turn-2',
      kind: 'assistant_final',
      text: 'Owned by another session.',
    })],
    cursor: cursor({
      sourceId: 'claude:session-2',
      sourceFingerprint: 'fingerprint-2',
      byteOffset: 100,
      sourceSize: 100,
    }),
    nowMs: 2_100,
  });
  const before = {
    visible: readConversationItemsV2(f.db, { sessionId: 'session-1' }),
    cursor: f.db.prepare('SELECT * FROM conversation_ingest_cursor_v2 WHERE source_id=?')
      .get('claude:session-1'),
    outbox: f.db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2').get().n,
  };

  assert.throws(() => commitConversationBatchV2(f.db, {
    items: [item({ stableKey: 'foreign-final', kind: 'assistant_final', text: 'Replacement.' })],
    removals: [{ sessionId: 'session-1', stableKey: 'provisional-final' }],
    cursor: cursor({ byteOffset: 200, sourceSize: 200 }),
    nowMs: 3_000,
  }), /owned by another session/i);

  assert.deepEqual(readConversationItemsV2(f.db, { sessionId: 'session-1' }), before.visible);
  assert.deepEqual(
    f.db.prepare('SELECT * FROM conversation_ingest_cursor_v2 WHERE source_id=?')
      .get('claude:session-1'),
    before.cursor,
  );
  assert.equal(
    f.db.prepare('SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2').get().n,
    before.outbox,
  );
});

test('invalid or extra durable fields are rejected before SQL begins', (t) => {
  const f = fixture();
  t.after(() => f.close());
  const before = totalChanges(f.db);
  assert.throws(() => commitConversationBatchV2(f.db, {
    items: [item({ toolCalls: [{ name: 'Bash' }] })],
    cursor: cursor(),
    nowMs: 2_000,
  }), /not admissible/i);
  assert.equal(totalChanges(f.db), before);
});

// ---------------------------------------------------------------------------
// Truncation resolves a v2 record by IDENTITY, and refuses
// rather than guessing when it cannot.
// ---------------------------------------------------------------------------
const {
  providerMessageDigestFor,
  timelineIndexForProviderMessageDigest,
  truncateStableKeyRefusal,
} = require('../lib/conversation-store-v2');
const { messagesToDurableItems } = require('../lib/conversation-provider-adapters');

test('the timeline lookup hashes uuids exactly the way the adapter wrote the digest', (t) => {
  const store = fixture();
  const db = store.db;
  t.after(() => store.close());

  // A JSONL-shaped timeline, the same shape lib/jsonl-conversation-parser.js builds.
  const messages = [
    // `provenance` is stamped by the JSONL parser at ingest, so the
    // fixture carries it exactly as a real user row does.
    { role: 'user', text: 'Fix the parser', uuid: 'u1', provenance: 'human', timestamp: '2026-09-01T00:00:00Z' },
    { role: 'assistant', text: 'Reading it.', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-09-01T00:00:01Z' },
    { role: 'user', text: 'Now ship it', uuid: 'u2', parentUuid: 'a1', provenance: 'human', timestamp: '2026-09-01T00:00:02Z' },
  ];
  // Commit through the real adapter, so the digests under test are the ones the
  // store actually writes -- not ones this test computed for itself.
  const items = messagesToDurableItems(messages, {
    provider: 'claude', sessionId: 'trunc-session', positionKeyPrefix: '0',
  });
  commitConversationBatchV2(db, {
    items,
    cursor: {
      sourceId: 'claude:trunc-session', provider: 'claude', sourceFingerprint: 'fx-trunc',
      byteOffset: 3, sourceSize: 3, parserVersion: 1,
    },
    nowMs: 3_000,
  });

  const stored = db.prepare(`SELECT stable_key, provider_message_digest AS digest, text
    FROM conversation_text_items_v2 WHERE session_id='trunc-session'
    AND provider_message_digest != '' ORDER BY item_id`).all();
  assert.ok(stored.length >= 2, 'fixture must store rows carrying a provider digest');

  for (const row of stored) {
    const index = timelineIndexForProviderMessageDigest(messages, row.digest);
    assert.ok(index >= 0, `stored digest ${row.digest} must resolve to a timeline message`);
    // The resolved message is the one whose uuid produced that digest -- i.e. the
    // SAME message the store row came from, checked by text.
    assert.equal(providerMessageDigestFor(messages[index].uuid), row.digest);
    assert.equal(messages[index].text, row.text);
  }

  assert.equal(timelineIndexForProviderMessageDigest(messages, providerMessageDigestFor('nope')), -1);
  assert.equal(timelineIndexForProviderMessageDigest(messages, ''), -1);
  assert.equal(providerMessageDigestFor(''), '');
});

test('an index-only truncate of a v2-served session is refused, never guessed', () => {
  // The destructive case: the page came from the v2 store, so the index in the
  // request is a STORE ordinal and cannot name a line in the JSONL.
  const refusal = truncateStableKeyRefusal({ servedFromV2: true, stableKey: '' });
  assert.equal(refusal.error, 'truncate_requires_stable_key');
  assert.match(refusal.message, /stableKey/);

  // Safe cases: the request carries identity, or the page came from the JSONL
  // timeline itself, where the ordinal is that timeline's own.
  assert.equal(truncateStableKeyRefusal({ servedFromV2: true, stableKey: 'sk-1' }), null);
  assert.equal(truncateStableKeyRefusal({ servedFromV2: false, stableKey: '' }), null);
});

function truncateEntry(role, uuid, text, timestamp = '2026-10-01T00:00:00Z') {
  return JSON.stringify({ type: role, uuid, timestamp,
    message: { role, content: role === 'assistant' ? [{ type: 'text', text }] : text } });
}

// @test-inputs: ../server.js
test('main import path preparation uses one logical stat batch for live/bak parity and unavailable returns null', async () => {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const calls = [];
  let available = true;
  const stats = new Map([
    ['/s.jsonl', { exists: true, state: 'archived', size: 20 }],
    ['/s.jsonl.bak', { exists: true, state: 'plain', size: 50 }],
  ]);
  const deps = {
    _mainTranscriptReads: { statPaths: async (paths) => { calls.push(paths); return available ? stats : null; } },
    _sessionConversationSourceIdFromPath: (p) => `source:${p}`,
    transcriptSource: { statTranscriptSync: () => { assert.fail('no main logical stat'); }, statTranscriptOrThrowSync: () => { assert.fail('no main exact stat'); } },
  };
  const body = extractFunctionSource(text, '_conversationImportPathInfo').text;
  assert.equal(typeof body, 'string');
  const run = new Function(...Object.keys(deps), body + '\nreturn _conversationImportPathInfo;')(...Object.values(deps));
  assert.deepEqual(await run('/s.jsonl.bak'), { importPath: '/s.jsonl', sourceId: 'source:/s.jsonl', effectiveSize: 70 });
  assert.deepEqual(calls, [['/s.jsonl.bak', '/s.jsonl']]);
  stats.set('/s.jsonl', { exists: false, state: 'missing', size: 0 });
  assert.deepEqual(await run('/s.jsonl.bak'), { importPath: '/s.jsonl.bak', sourceId: 'source:/s.jsonl.bak', effectiveSize: 50 });
  available = false;
  assert.equal(await run('/s.jsonl.bak'), null);
  assert.equal(await run(''), null);
});

test('unavailable main timeline projection returns cached partial history without inline stats, catchup, or Codex parsing', async () => {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const messages = [{ role: 'user', text: 'Cached history' }];
  let inline = 0;
  const deps = {
    _getReadPoolClient: () => null,
    _loadMessagesFromCacheDetailed: async () => ({ messages, cacheAvailable: true, cacheFresh: false }),
    _applySessionMessageExclusions: (id, values) => values,
    _loadTranscriptStoreMessagesOffThread: async () => [],
    _resolveAllSessionFilesOffThread: async () => ['/rollout.jsonl'],
    _mainTranscriptReads: { statPaths: async () => null },
    _statSessionFilesInline: async () => { inline += 1; return new Map(); },
    _refreshStaleCacheFromJsonlTail: async () => null,
    _catchUpTranscriptStoreForSession: async () => { inline += 1; return { messages: [] }; },
    _mergeStaleCacheWithLatestCodexTail: () => { inline += 1; return { messages, added: 0, newer: false, tail: {} }; },
    _finalizeConversationTimelineProjection: (id, result, details) => ({ result, details }),
    LARGE_SESSION_TAIL_READ_BYTES: 1024, console: { error: () => {} },
  };
  const body = extractFunctionSource(text, '_loadConversationTimelineProjection').text;
  assert.equal(typeof body, 'string');
  const run = new Function(...Object.keys(deps), body + '\nreturn _loadConversationTimelineProjection;')(...Object.values(deps));
  const result = await run('session', { allowFileRepair: true });
  assert.equal(inline, 0);
  assert.equal(result.result, messages);
  assert.equal(result.details.partial, true);
  assert.equal(result.details.cacheFresh, false);
  assert.equal(result.details.cacheAvailable, true);
  assert.equal(result.details.source, 'conversation-cache-stale');
});

test('unavailable transcript catch-up helper never calls its inline ingest or main DB materialization fallback', async () => {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const body = extractFunctionSource(text, '_catchUpTranscriptStoreForSession').text;
  assert.equal(typeof body, 'string');
  for (const hasReadPool of [true, false]) {
    let mainReads = 0;
    const debt = [];
    const deps = {
      _resolveOwnerCtmSessionId: (id) => id, _getCtmDbWorkerClient: () => null,
      _getReadPoolClient: () => hasReadPool ? {} : null,
      _runTranscriptCatchUpInline: () => { mainReads += 1; return { agentSessionIds: [], inserted: 0, parsed: 0, bytesRead: 0, failed: 0 }; },
      _loadTranscriptStoreMessagesForSession: () => { mainReads += 1; return []; },
      _markConversationFreshnessDebt: (...args) => debt.push(args),
      LARGE_SESSION_TAIL_READ_BYTES: 1024, telemetry: { track: () => {} }, console: { error: () => {} },
    };
    const run = new Function(...Object.keys(deps), body + '\nreturn _catchUpTranscriptStoreForSession;')(...Object.values(deps));
    const result = await run('session', ['/transcript.jsonl']);
    assert.equal(mainReads, 0);
    assert.deepEqual(result, { inserted: 0, parsed: 0, bytesRead: 0, failed: 1, scheduled: false, messages: [], unavailable: true });
    assert.equal(debt[0][2], hasReadPool ? 'DB_WORKER_UNAVAILABLE' : 'READ_POOL_UNAVAILABLE');
  }
});

test('unavailable off-thread transcript store reader returns an empty result rather than materializing main DB rows', async () => {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const body = extractFunctionSource(text, '_loadTranscriptStoreMessagesOffThread').text;
  assert.equal(typeof body, 'string');
  let mainReads = 0;
  const debt = [];
  const deps = {
    _getReadPoolClient: () => null,
    _loadTranscriptStoreMessagesForSession: () => { mainReads += 1; return [{ text: 'must not be read on main' }]; },
    _markConversationFreshnessDebt: (...args) => debt.push(args), LARGE_SESSION_TAIL_READ_BYTES: 1024,
  };
  const run = new Function(...Object.keys(deps), body + '\nreturn _loadTranscriptStoreMessagesOffThread;')(...Object.values(deps));
  assert.deepEqual(await run('session'), []);
  assert.equal(mainReads, 0);
  assert.equal(debt[0][2], 'READ_POOL_UNAVAILABLE');
});

function applyTruncatePlan(raw, plan) {
  assert.equal(plan.appendNewline, true);
  return Buffer.concat([raw.subarray(0, plan.prefixEnd), Buffer.from('\n')]);
}

function truncateServerFunction(name, deps) {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const serverText = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const body = extractFunctionSource(serverText, name).text;
  assert.equal(typeof body, 'string');
  return new Function(...Object.keys(deps), body + `\nreturn ${name};`)(...Object.values(deps));
}

let watcherServerAst;
function claudeWatcherFunction(kind, deps) {
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const name = kind === 'new' ? '_handleClaudeWatcherNew' : '_handleClaudeWatcherChange';
  let body;
  try { body = require('../tests/helpers/source-slice').extractFunctionSource(text, name).text; }
  catch (error) {
    if (!/not found$/.test(error.message)) throw error;
    // RED compatibility: execute the actual pre-extraction anonymous callback, not a copy.
    if (!watcherServerAst) watcherServerAst = require('acorn').parse(text, { ecmaVersion: 'latest' });
    require('acorn-walk').simple(watcherServerAst, { CallExpression(node) {
      if (node.callee.type === 'MemberExpression' && node.callee.object.name === 'jsonlWatcher'
          && node.callee.property.name === 'on' && node.arguments[0]?.value === `file-${kind}`
          && node.arguments[1]?.async) body = text.slice(node.arguments[1].start, node.arguments[1].end);
    } });
    assert.equal(typeof body, 'string', 'existing actual anonymous watcher callback must be present');
    return new Function(...Object.keys(deps), `return (${body});`)(...Object.values(deps));
  }
  return new Function(...Object.keys(deps), `${body}\nreturn ${name};`)(...Object.values(deps));
}

function watcherDeferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function claudeWatcherFixture({ claimed = '', candidates = 1, observe = null, upsert = null, startup = null } = {}) {
  const sessions = new Map();
  for (let i = 0; i < candidates; i += 1) sessions.set(`ctm-${i}`, { id: `ctm-${i}`, cmd: 'claude', cwd: '/work',
    createdAt: 1000 + i * 10, ptyProcess: {}, _providerId: 'claude', _claudeSessionId: '', _providerResumeId: '', _launchPlanGeneration: 1 });
  const event = { provider: 'claude', filePath: '/projects/entry/agent.jsonl', projectDir: '/projects/entry', projectEntry: 'entry',
    sessionId: 'agent', size: 10, birthtimeMs: 1010, mtimeMs: 2000 };
  const parsed = { cwd: '/work', fileSize: 10, modifiedAt: '1970-01-01T00:00:02.000Z', title: 'Provider title',
    firstMessage: 'First prompt', agent: 'claude', modelId: 'model-id', gitBranch: 'main', slug: 'slug', userMsgCount: 7 };
  const stat = (exists, state, size) => ({ exists, state, size, mtimeMs: 2000, birthtimeMs: 1010 });
  const prepared = { filePath: event.filePath, projectPath: '/work', parsed, observation: {
    available: true, live: stat(true, 'plain', 10), bak: { path: `${event.filePath}.bak`, ...stat(true, 'plain', 4) },
    fileSize: 14, compactBakSize: 4, modifiedAt: parsed.modifiedAt, verifiedCandidateIds: [], predecessorAgentId: null,
  } };
  const calls = { source: [], observations: [], upserts: [], startup: [], broadcasts: [], stream: [], stats: [], metadata: [], publication: [], imports: [], delta: [], cleared: [], seeds: [], diagnostics: [], debtCleared: [] };
  const agentOwners = new Map(claimed ? [['agent', claimed]] : []);
  const debtMap = new Map();
  let previous = null, freshBak;
  const compactCache = {
    peekFresh: () => freshBak,
    get: (filePath, statPath, opts) => { if (!opts?.offlineOnly) calls.source.push('bak-stat'); return freshBak || 0; },
    clear: () => { freshBak = undefined; calls.cleared.push(true); },
    seed: (stats) => { calls.seeds.push(stats); freshBak = [...stats.values()][0]?.size || 0; },
  };
  const coalescer = { request: (...args) => calls.delta.push(args) };
  const deps = {
    sessions, getSession: (id) => sessions.get(id), path, os: { hostname: () => 'host' }, HOSTNAME: 'host',
    console: { log() {}, error() {}, warn() {} }, _sessionStream: { linkSession: (...args) => calls.stream.push(args) },
    _claudeWatcherMetadataTokens: new Map(), _serverCompactBakSizeCache: compactCache,
    claudeDesktopSessions: { sourcePathForStat: (p) => p },
    effectiveFileMeta: require('../lib/transcript-cursor').effectiveFileMeta,
    previousJsonlSizeForShrink: require('../lib/transcript-cursor').previousJsonlSizeForShrink,
    compactBakPathFor: require('../lib/transcript-cursor').compactBakPathFor,
    detectAgentType: (cmd) => cmd === 'claude' ? 'claude' : cmd, encodeClaudeProjectEntry: () => 'entry',
    decodeProjectEntry: () => { calls.source.push('decode'); return '/work'; },
    transcriptSource: { statTranscriptOrThrowSync: () => { calls.source.push('live-stat'); return { size: 10, mtime: new Date(2000), mtimeMs: 2000 }; } },
    verifyLineageForTab: () => { calls.source.push('lineage'); return { ok: false, reason: 'no_canonical_slug' }; },
    verifyCandidateForTab: () => { calls.source.push('verify'); return { ok: false }; },
    compactStitch: { readFirstUserMessageFromFile: () => { calls.source.push('compact-read'); return ''; },
      looksLikeCompactContinuation: () => false, findNewestBakAgentSessionId: () => { calls.source.push('bak-discovery'); return ''; } },
    parseSessionFile: () => { calls.source.push('parse'); return parsed; },
    dbModule: {
      getDomainDb: () => ({ prepare: (sql) => ({ get: (agentId) => sql.includes('file_size') ? previous
        : agentOwners.has(agentId) ? { agent_session_id: agentId, ctm_session_id: agentOwners.get(agentId) } : null }) }),
      upsertSession: async (...args) => {
        calls.upserts.push(args);
        const result = upsert ? await upsert(...args) : undefined;
        agentOwners.set(args[1].agentSessionId, args[0]);
        return result;
      },
      updateStartupTaskClaudeSession: async (...args) => { calls.startup.push(args); if (startup) return startup(...args); },
    },
    _existingAgentOwner: (agentId) => agentOwners.has(agentId) ? { ctm_session_id: agentOwners.get(agentId) } : null, isTombstoned: () => false, isSessionDeleting: () => false, // never-deleted; no in-flight DELETE unless a case overrides it
    _mainTranscriptReads: {
      observeClaudeWatcher: async (input) => { calls.observations.push(input); return observe ? observe(input) : prepared; },
      statPaths: async (paths) => { calls.stats.push(paths); return new Map([[paths[0], { ...stat(false, 'missing', 0), path: paths[0] }]]); },
    },
    clearTimeout: (timer) => calls.cleared.push(timer), broadcastToAll: (msg) => calls.broadcasts.push(msg),
    recordSessionDiagnostic: (...args) => calls.diagnostics.push(args),
    _runCtmDbWorkerOp: async (...args) => calls.metadata.push(args), publishWatcherFileChange: (info) => calls.publication.push(info),
    requestTargetedConversationImport: async (...args) => calls.imports.push(args), _eventDeltaOffthreadEnabled: true,
    _transcriptDeltaCoalescer: coalescer,
    _conversationFreshnessDebt: debtMap,
    _clearConversationFreshnessDebt: (id) => calls.debtCleared.push(id),
  };
  deps._claudeEffectiveFileMeta = truncateServerFunction('_claudeEffectiveFileMeta', deps);
  return { sessions, event, prepared, calls, deps, coalescer, debt: debtMap,
    setOwner: (value) => { if (value) agentOwners.set('agent', value); else agentOwners.delete('agent'); },
    setAgentOwner: (agentId, value) => { if (value) agentOwners.set(agentId, value); else agentOwners.delete(agentId); },
    setPrevious: (value) => { previous = value; }, setBak: (value) => { freshBak = value; },
    runNew: () => claudeWatcherFunction('new', deps)(event),
    runChange: (evt = event) => claudeWatcherFunction('change', deps)(evt, coalescer) };
}

test('Claude watcher claimed-row metadata uses worker observation and checks fresh indexed owner before enqueue', async (t) => {
  const f = claudeWatcherFixture({ claimed: 'owner', candidates: 0 });
  await f.runNew();
  assert.deepEqual(f.calls.source, []);
  assert.equal(f.calls.observations[0].watcher.kind, 'claimed');
  // The owner link is written BEFORE the observation, then the
  // metadata write carries the same jsonlPath — two upserts, link first.
  assert.equal(f.calls.upserts.length, 2);
  assert.equal(f.calls.upserts[0][0], 'owner');
  assert.equal(f.calls.upserts[0][1].jsonlPath, f.event.filePath);
  assert.equal(f.calls.upserts[0][1].fileSize, undefined);
  assert.equal(f.calls.upserts[1][0], 'owner');
  assert.equal(f.calls.upserts[1][1].jsonlPath, f.event.filePath);
  assert.equal(f.calls.upserts[1][1].fileSize, 14);
  assert.equal(f.calls.upserts[1][1].compactBakSize, 4);
  const gate = watcherDeferred(), requested = watcherDeferred();
  const late = claudeWatcherFixture({ claimed: 'old-owner', candidates: 0, observe: async () => { requested.resolve(); return gate.promise; } });
  const pending = late.runNew();
  t.after(async () => { gate.resolve(late.prepared); await pending; });
  await Promise.race([requested.promise, pending]);
  assert.equal(late.calls.observations.length, 1);
  late.setOwner('new-owner'); gate.resolve(late.prepared); await pending;
  // The pre-observation link for 'old-owner' is already committed and correct; the
  // changed owner only withholds the METADATA write, so exactly one upsert is recorded.
  assert.equal(late.calls.upserts.length, 1, 'the changed owner withholds metadata, not the pre-await link');
  assert.equal(late.calls.upserts[0][0], 'old-owner');
  assert.equal(late.calls.upserts[0][1].jsonlPath, late.event.filePath);
  assert.equal(late.calls.upserts[0][1].fileSize, undefined);
  assert.deepEqual(late.calls.diagnostics,
    [['old-owner', 'transcript-link-skipped', { reason: 'owner-changed', filePath: late.event.filePath }]],
    'the dropped link names its skip reason');
});

test('Claude handlers ignore other provider roots and skip unavailable new-file observations without source fallback', async () => {
  const ignored = claudeWatcherFixture(); ignored.event.provider = 'codex';
  await ignored.runNew(); await ignored.runChange();
  assert.equal(ignored.calls.observations.length, 0);
  assert.equal(ignored.calls.metadata.length, 0);
  assert.deepEqual(ignored.calls.source, []);
  for (const candidates of [0, 1]) {
    const missing = claudeWatcherFixture({ candidates, observe: async () => null });
    await missing.runNew();
    assert.equal(missing.calls.upserts.length, 0);
    assert.deepEqual(missing.calls.source, []);
    assert.equal(missing.calls.broadcasts.length, 0);
    assert.equal(missing.calls.diagnostics.length, 0); // No owner row, no link to lose
  }
});

test('the owner link is written before the observation, so a superseded row keeps it', async () => {
  const requested = watcherDeferred(), held = watcherDeferred();
  const f = claudeWatcherFixture({ claimed: 'owner', candidates: 0,
    observe: async () => { requested.resolve(); return held.promise; } });
  const pending = f.runNew();
  await requested.promise;
  // The observation has been requested but not resolved — the link is already an identity fact.
  assert.equal(f.calls.upserts.length, 1, 'the link upsert lands before the observation resolves');
  assert.equal(f.calls.upserts[0][0], 'owner');
  assert.equal(f.calls.upserts[0][1].jsonlPath, f.event.filePath);
  assert.equal(f.calls.upserts[0][1].fileSize, undefined);
  const opsBeforeResolve = f.calls.metadata.length;
  await f.runChange();          // same fixture/event: replaces the metadata token for this filePath
  const opsAfterChange = f.calls.metadata.length;
  held.resolve(f.prepared);
  await pending;
  assert.deepEqual(f.calls.diagnostics,
    [['owner', 'transcript-link-skipped', { reason: 'superseded', filePath: f.event.filePath }]]);
  assert.equal(f.calls.upserts.length, 1, 'the superseded observation adds no metadata upsert');
  // The superseded new handler must not issue its own metadata op. The change handler's op is
  // expected (exactly one); resolving the held observation afterwards must add none.
  assert.equal(opsBeforeResolve, 0, 'the new handler issues no op before its observation resolves');
  assert.equal(f.calls.metadata.length, opsAfterChange, 'the superseded new handler writes no metadata op');
});

test('a claimed owner row whose observation is null still keeps its link', async () => {
  const f = claudeWatcherFixture({ claimed: 'owner', candidates: 0, observe: async () => null });
  await f.runNew();
  assert.deepEqual(f.calls.diagnostics,
    [['owner', 'transcript-link-skipped', { reason: 'observation-null', filePath: f.event.filePath }]]);
  assert.equal(f.calls.upserts.length, 1);
  assert.equal(f.calls.upserts[0][0], 'owner');
  assert.equal(f.calls.upserts[0][1].jsonlPath, f.event.filePath);
  assert.equal(f.calls.metadata.length, 0);
});

test('a row that only ever receives a file-change is re-linked by that change', async () => {
  for (const { label, previous: prev, expected } of [
    { label: 'unlinked row is filled from the change event', previous: { file_size: 5, compact_bak_size: 0, jsonl_path: '' }, expected: 'relink' },
    { label: 'already-linked row passes no relink', previous: { file_size: 5, compact_bak_size: 0, jsonl_path: '/already/linked.jsonl' }, expected: 'none' },
  ]) {
    const f = claudeWatcherFixture({ candidates: 0 });
    f.setBak(0);
    f.setPrevious(prev);
    await f.runChange();
    assert.equal(f.calls.metadata.length, 1, label);
    const payload = f.calls.metadata[0][1];
    // The op payload carries the event path only while the row has no link.
    assert.equal(payload.jsonlPath, expected === 'relink' ? f.event.filePath : '', label);
    assert.equal(payload.sessionId, f.event.sessionId, label);
  }
});

test('a re-link clears a parked no-jsonl-path freshness debt, and only that', async () => {
  const unlinked = { file_size: 5, compact_bak_size: 0, jsonl_path: '' };
  const linked = { file_size: 5, compact_bak_size: 0, jsonl_path: '/already/linked.jsonl' };
  const noPath = { parked: true, cause: 'memda-session-rows-nocache-refresh:x:no-jsonl-path' };
  const cases = [
    { label: 'parked no-jsonl-path + unlinked row → cleared', debt: noPath, previous: unlinked, cleared: ['agent'] },
    { label: 'parked no-jsonl-path + already-linked row → still cleared', debt: noPath, previous: linked, cleared: ['agent'] },
    { label: 'parked other cause → untouched', debt: { parked: true, cause: 'READ_POOL_UNAVAILABLE' }, previous: unlinked, cleared: [] },
    { label: 'no debt entry → nothing to clear', debt: null, previous: unlinked, cleared: [] },
  ];
  for (const c of cases) {
    const f = claudeWatcherFixture({ candidates: 0 });
    f.setBak(0);
    f.setPrevious(c.previous);
    if (c.debt) f.debt.set('agent', c.debt);
    await f.runChange();
    assert.deepEqual(f.calls.debtCleared, c.cleared, c.label);
  }
});

test('the owner link call is sourced before the observation await', () => {
  const { extractFunctionSource } = require('../tests/helpers/source-slice');
  const text = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const source = extractFunctionSource(text, '_handleClaudeWatcherNew').text;
  const linkAt = source.indexOf('upsertSession(owner');
  const observeAt = source.indexOf('observeClaudeWatcher(');
  assert.ok(linkAt >= 0, `the owner link upsert must be present (link=${linkAt}, observe=${observeAt})`);
  assert.ok(linkAt < observeAt, `the owner link must precede the observation (link=${linkAt}, observe=${observeAt})`);
});

test('the file-metadata op fills an empty link and never blanks an existing one', async () => {
  const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
  const dbModule = require('../db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-op-guard-relink-'));
  let worker = null;
  try {
    const pdb = require('../tests/helpers/temp-db').cloneDb(dir);
    const core = dbModule.getDomainDb('core');
    dbModule.upsertSession('tab-op-guard', { provider: 'claude', title: 'op guard' });
    core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, jsonl_path, file_size) VALUES (?,?,?,?)')
      .run('agent-op-guard', 'tab-op-guard', '', 0);
    core.pragma('wal_checkpoint(TRUNCATE)');
    worker = createDbOwnerWorkerClient({ dbPath: pdb.name, requestTimeoutMs: 0 });
    const link = () => core.prepare('SELECT jsonl_path FROM agent_sessions WHERE agent_session_id = ?').get('agent-op-guard').jsonl_path;
    const runOp = (jsonlPath) => worker.request('updateAgentSessionFileMetadata', {
      sessionId: 'agent-op-guard', fileSize: 7, compactBakSize: 0, modifiedAt: '1970-01-01T00:00:01.000Z', jsonlPath,
    });
    assert.equal(link(), '', 'fixture row starts unlinked');
    assert.deepEqual(await runOp('/p/a.jsonl'), { updated: true });
    assert.equal(link(), '/p/a.jsonl', 'a non-empty path fills an empty link');
    await runOp('');
    assert.equal(link(), '/p/a.jsonl', 'an empty input never erases an existing link');
    // The guard is COALESCE(NULLIF(?, ''), jsonl_path) — "a link is only ever replaced by a
    // non-empty path". A naive reading of the acceptance clause can disagree; the guard above is
    // authoritative.
    await runOp('/p/b.jsonl');
    assert.equal(link(), '/p/b.jsonl', 'only a non-empty path replaces a link');
  } finally {
    try { if (worker) await worker.close(); } catch { /* expected: best-effort teardown after the assertions */ }
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown; the temp DB is discarded */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude watcher selects prepared verified winner and stable closest-diff tie without main lineage/decode/source calls', async () => {
  for (const { verified, birthtime, expected } of [
    { verified: [], birthtime: 1005, expected: 'ctm-0' },
    { verified: ['ctm-0'], birthtime: 1010, expected: 'ctm-0' },
    { verified: [], birthtime: 1010, expected: 'ctm-1' },
  ]) {
    const f = claudeWatcherFixture({ candidates: 2 });
    f.event.birthtimeMs = birthtime;
    f.prepared.observation.live.birthtimeMs = birthtime;
    f.prepared.observation.verifiedCandidateIds = verified;
    await f.runNew();
    assert.deepEqual(f.calls.source, []);
    assert.equal(f.calls.upserts[0][0], expected, 'verified candidates outrank closest; ties keep map order');
    assert.equal(f.sessions.get(expected)._claudeSessionId, 'agent');
    assert.equal(f.calls.broadcasts[0].ctmSessionId, expected);
  }
});

test('Claude watcher zero-candidate standalone and compact stitch preserve exact prepared title/model/provenance fields', async () => {
  for (const predecessor of [null, 'predecessor']) {
    const f = claudeWatcherFixture({ candidates: 0 });
    f.prepared.observation.predecessorAgentId = predecessor;
    if (predecessor) f.setAgentOwner(predecessor, 'original-tab');
    await f.runNew();
    assert.deepEqual(f.calls.source, []);
    assert.equal(f.calls.upserts[0][0], predecessor ? 'original-tab' : 'agent');
    const payload = f.calls.upserts[0][1];
    assert.equal(Object.hasOwn(payload, 'title'), !predecessor, 'stitched continuation must not overwrite original tab title');
    if (!predecessor) assert.equal(payload.title, 'Provider title');
    assert.deepEqual([payload.firstMessage, payload.model, payload.gitBranch, payload.slug, payload.userMsgCount, payload.hostname],
      ['First prompt', 'model-id', 'main', 'slug', 7, 'host']);
    assert.equal(payload.fileSize, 14);
  }
});

for (const mutation of ['replacement', 'agent', 'alias', 'provider', 'generation', 'cmd', 'cwd', 'createdAt', 'pty', 'new-candidate']) {
  test(`held Claude new-file observation refuses changed candidate ${mutation}`, async (t) => {
    const gate = watcherDeferred(), requested = watcherDeferred();
    const f = claudeWatcherFixture({ observe: async () => { requested.resolve(); return gate.promise; } });
    const pending = f.runNew();
    t.after(async () => { gate.resolve(f.prepared); await pending; });
    await Promise.race([requested.promise, pending]);
    assert.equal(f.calls.observations.length, 1);
    const live = f.sessions.get('ctm-0');
    if (mutation === 'replacement') f.sessions.set('ctm-0', { ...live });
    if (mutation === 'agent') live._claudeSessionId = 'new-agent';
    if (mutation === 'alias') live._providerResumeId = 'new-alias';
    if (mutation === 'provider') live._providerId = 'codex';
    if (mutation === 'generation') live._launchPlanGeneration += 1;
    if (mutation === 'cmd') live.cmd = 'codex';
    if (mutation === 'cwd') live.cwd = '/elsewhere';
    if (mutation === 'createdAt') live.createdAt += 1;
    if (mutation === 'pty') live.ptyProcess = {};
    if (mutation === 'new-candidate') f.sessions.set('another', { ...live, id: 'another' });
    gate.resolve(f.prepared); await pending;
    assert.equal(f.calls.upserts.length, 0, 'changed candidate set is not reclassified as standalone');
    assert.equal(f.calls.broadcasts.length, 0);
  });
}

for (const outcome of ['unchanged', 'replaced', 'cross-tab', 'write-error']) {
  test(`Claude watcher held atomic claim handles ${outcome} without stale identity publication`, async (t) => {
    const owner = watcherDeferred(), requested = watcherDeferred();
    const f = claudeWatcherFixture({ upsert: async () => { requested.resolve(); return owner.promise; } });
    const live = f.sessions.get('ctm-0');
    live._resumeCheckTimer = 'resume-timer';
    const pending = f.runNew();
    t.after(async () => { owner.resolve(); await pending; });
    await requested.promise;
    if (outcome === 'unchanged') {
      assert.equal(live._claudeSessionId, '', 'atomic DB claim precedes live binding');
      assert.equal(f.calls.startup.length, 0);
    }
    assert.equal(f.calls.broadcasts.length, 0);
    if (outcome === 'replaced' || outcome === 'cross-tab') f.sessions.set('ctm-0', { ...live, _claudeSessionId: 'newer-agent' });
    if (outcome === 'cross-tab') owner.reject(Object.assign(new Error('foreign'), { code: 'E_CROSS_TAB_CLAIM', existingCtmSessionId: 'foreign' }));
    else if (outcome === 'write-error') owner.reject(new Error('write failed'));
    else owner.resolve();
    await pending;
    if (outcome === 'unchanged') {
      assert.equal(live._claudeSessionId, 'agent');
      assert.equal(f.calls.startup.length, 1);
      assert.equal(f.calls.broadcasts.length, 1);
    } else {
      assert.equal(f.calls.broadcasts.length, 0);
      assert.equal(f.calls.stream.length, 0);
      if (outcome !== 'write-error') assert.equal(f.sessions.get('ctm-0')._claudeSessionId, 'newer-agent');
    }
  });
}

test('Claude watcher refences published binding after held startup mutation before broadcast/stream', async (t) => {
  const held = watcherDeferred(), requested = watcherDeferred();
  const f = claudeWatcherFixture({ startup: async () => { requested.resolve(); return held.promise; } });
  const pending = f.runNew();
  t.after(async () => { held.resolve(); await pending; });
  await requested.promise;
  f.sessions.get('ctm-0')._claudeSessionId = 'superseding-agent';
  held.resolve(); await pending;
  assert.equal(f.calls.broadcasts.length, 0);
  assert.equal(f.calls.stream.length, 0);
});

for (const mutation of ['predecessor-owner', 'agent-owner', 'target-replaced', 'target-rebound', 'target-new-live', 'unchanged']) {
  test(`held compact watcher owner receipt refences ${mutation} before stream/broadcast`, async (t) => {
    const f = claudeWatcherFixture({ candidates: 0 });
    f.prepared.observation.predecessorAgentId = 'predecessor';
    f.setAgentOwner('predecessor', 'original-tab');
    const target = { id: 'original-tab', cmd: 'claude', cwd: '/work', createdAt: 900, _providerId: 'claude',
      _claudeSessionId: 'predecessor', _providerResumeId: '', _launchPlanGeneration: 1, ptyProcess: {}, _claudeProjectDir: '/projects/entry' };
    if (mutation !== 'target-new-live') f.sessions.set('original-tab', target);
    const held = watcherDeferred(), committed = watcherDeferred();
    const commit = f.deps.dbModule.upsertSession;
    f.deps.dbModule.upsertSession = async (...args) => {
      await commit(...args); // actual fake index now reflects the committed atomic claim
      committed.resolve();
      await held.promise;
    };
    const pending = f.runNew();
    t.after(async () => { held.resolve(); await pending; });
    await committed.promise;
    assert.equal(f.calls.broadcasts.length, 0);
    assert.equal(f.calls.stream.length, 0);
    if (mutation === 'predecessor-owner') f.setAgentOwner('predecessor', 'other-tab');
    if (mutation === 'agent-owner') f.setAgentOwner('agent', 'other-tab');
    if (mutation === 'target-replaced' || mutation === 'target-new-live') f.sessions.set('original-tab', { ...target });
    if (mutation === 'target-rebound') target._claudeSessionId = 'superseding-agent';
    held.resolve(); await pending;
    assert.equal(f.calls.upserts.length, 1, 'do not undo or replay the already committed claim');
    assert.equal(f.calls.broadcasts.length, mutation === 'unchanged' ? 1 : 0);
    assert.equal(f.calls.stream.length, mutation === 'unchanged' ? 1 : 0);
  });
}

for (const mutation of ['agent-owner', 'target-new-live', 'target-replaced', 'target-rebound', 'unchanged']) {
  test(`held standalone watcher owner receipt refences ${mutation} before the bak seed`, async (t) => {
    const f = claudeWatcherFixture({ candidates: 0 });
    const target = { id: 'agent', cmd: 'claude', cwd: '/work', createdAt: 900, _providerId: 'claude',
      _claudeSessionId: 'existing-binding', _providerResumeId: '', _launchPlanGeneration: 1 };
    if (mutation === 'target-replaced' || mutation === 'target-rebound') f.sessions.set('agent', target);
    const held = watcherDeferred(), committed = watcherDeferred();
    const commit = f.deps.dbModule.upsertSession;
    f.deps.dbModule.upsertSession = async (...args) => { await commit(...args); committed.resolve(); await held.promise; };
    const pending = f.runNew();
    t.after(async () => { held.resolve(); await pending; });
    await committed.promise;
    assert.equal(f.calls.seeds.length, 0);
    if (mutation === 'agent-owner') f.setAgentOwner('agent', 'other-tab');
    if (mutation === 'target-new-live' || mutation === 'target-replaced') f.sessions.set('agent', { ...target });
    if (mutation === 'target-rebound') target._launchPlanGeneration += 1;
    held.resolve(); await pending;
    assert.equal(f.calls.upserts.length, 1);
    // The one-shot title fill is gone, so the surviving observable after the held
    // receipt is the bak seed — it too must be gated on the owner/binding fence.
    assert.equal(f.calls.seeds.length, mutation === 'unchanged' ? 1 : 0,
      'a superseded owner receipt must not publish watcher effects');
    assert.equal(f.calls.stream.length, 0);
  });
}

test('Claude change uses known fresh bak0 without RPC; misses stat only bak and shrink forces cache invalidation', async () => {
  for (const mode of ['fresh0', 'fresh4', 'miss', 'shrink']) {
    const f = claudeWatcherFixture({ candidates: 0 });
    if (mode === 'fresh0') f.setBak(0);
    if (mode === 'fresh4' || mode === 'shrink') f.setBak(4);
    if (mode === 'shrink') f.setPrevious({ file_size: 104, compact_bak_size: 4 });
    await f.runChange();
    assert.deepEqual(f.calls.source, []);
    assert.equal(f.calls.observations.length, 0, 'never reparse LIVE on change');
    assert.deepEqual(f.calls.stats, mode.startsWith('fresh') ? [] : [[`${f.event.filePath}.bak`]]);
    assert.equal(f.calls.metadata[0][1].fileSize, mode === 'fresh4' ? 14 : 10);
    assert.equal(f.calls.metadata[0][1].compactBakSize, mode === 'fresh4' ? 4 : 0);
    assert.equal(f.calls.publication.length, 1);
    if (mode === 'shrink') assert.equal(f.calls.cleared.length, 1);
  }
});

test('Claude change unavailable/incomplete/error bak observations skip without seeding0 or publishing metadata', async () => {
  for (const reply of [null, new Map(), new Map([['/projects/entry/agent.jsonl.bak', { exists: false, state: 'error', size: 0 }]])]) {
    const f = claudeWatcherFixture({ candidates: 0 });
    f.deps._mainTranscriptReads.statPaths = async (paths) => { f.calls.stats.push(paths); return reply; };
    await f.runChange();
    assert.equal(f.calls.metadata.length, 0);
    assert.equal(f.calls.seeds.length, 0);
    assert.equal(f.calls.publication.length, 0);
    assert.equal(f.calls.delta.length, 0);
  }
});

test('out-of-order Claude change bak observations cannot enqueue or publish stale metadata', async (t) => {
  const requested = watcherDeferred(), first = watcherDeferred();
  const f = claudeWatcherFixture({ candidates: 0 });
  f.deps._mainTranscriptReads.statPaths = async (paths) => {
    f.calls.stats.push(paths);
    if (f.calls.stats.length === 1) { requested.resolve(); return first.promise; }
    return new Map([[paths[0], { exists: true, state: 'plain', size: 4, mtimeMs: 0, birthtimeMs: 0 }]]);
  };
  const older = f.runChange({ ...f.event, size: 10, mtimeMs: 2000 });
  t.after(async () => { first.resolve(new Map()); await older; });
  await Promise.race([requested.promise, older]);
  assert.equal(f.calls.stats.length, 1);
  await f.runChange({ ...f.event, size: 20, mtimeMs: 3000 });
  first.resolve(new Map([[`${f.event.filePath}.bak`, { exists: true, state: 'plain', size: 99, mtimeMs: 0, birthtimeMs: 0 }]]));
  await older;
  assert.deepEqual(f.calls.metadata.map((entry) => entry[1].fileSize), [24]);
  assert.deepEqual(f.calls.publication.map((entry) => entry.fileSize), [24]);
});

test('held Claude metadata owner completion cannot publish/import after a newer change token', async (t) => {
  const requested = watcherDeferred(), first = watcherDeferred();
  const f = claudeWatcherFixture({ candidates: 0 }); f.setBak(0);
  f.deps._runCtmDbWorkerOp = async (...args) => {
    f.calls.metadata.push(args);
    if (f.calls.metadata.length === 1) { requested.resolve(); await first.promise; }
  };
  const older = f.runChange({ ...f.event, size: 10 });
  t.after(async () => { first.resolve(); await older; });
  await requested.promise;
  await f.runChange({ ...f.event, size: 20, mtimeMs: 3000 });
  first.resolve(); await older;
  assert.deepEqual(f.calls.publication.map((entry) => entry.fileSize), [20]);
  assert.equal(f.calls.delta.length, 1);
});

test('new-file identity survives a newer metadata event only by omitting stale metadata fields and cache seed', async (t) => {
  const requested = watcherDeferred(), prepared = watcherDeferred();
  const f = claudeWatcherFixture({ observe: async () => { requested.resolve(); return prepared.promise; } });
  const pending = f.runNew();
  t.after(async () => { prepared.resolve(f.prepared); await pending; });
  await Promise.race([requested.promise, pending]);
  assert.equal(f.calls.observations.length, 1);
  f.setBak(4);
  await f.runChange({ ...f.event, size: 20, mtimeMs: 3000 });
  prepared.resolve(f.prepared); await pending;
  assert.equal(f.sessions.get('ctm-0')._claudeSessionId, 'agent');
  const payload = f.calls.upserts[0][1];
  for (const field of ['fileSize', 'compactBakSize', 'modifiedAt']) assert.equal(Object.hasOwn(payload, field), false, field);
  assert.equal(f.calls.seeds.length, 0, 'old new-file observation cannot overwrite newer backup cache');
  assert.equal(f.calls.broadcasts.length, 1, 'identity link remains valid despite superseded metadata');
});

test('required main file resolution distinguishes unavailable503 from optional empty and rejects stale live cache publication', async () => {
  const sessions = new Map();
  let available = false;
  let response = { files: [] };
  let gate = null;
  const deps = {
    sessions, getSession: (id) => sessions.get(id), _getReadPoolClient: () => available ? {} : null,
    _sessionFileResolveBreaker: {}, dbModule: { getDbPath: () => '/db' }, serverConfig: { HOME: '/home' },
    MEMDA_SESSIONS_DIR: '/memda', memdaTranscript: { MEMDA_PROJECT_ENTRY: 'memda' }, _excludeNonLogAdapterSessionFiles: (files) => files,
    _offthreadRead: async (opts) => {
      if (gate) await gate;
      try { return opts.onSuccess(response); }
      catch (err) { return opts.onFail(err); }
    },
  };
  const run = truncateServerFunction('_resolveAllSessionFilesOffThread', deps);
  assert.deepEqual(await run('s', 'project'), []);
  await assert.rejects(run('s', 'project', { requireAvailable: true }), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  available = true;
  response = { filePaths: ['/wrong-field'] };
  assert.deepEqual(await run('s', 'project'), []);
  await assert.rejects(run('s', 'project', { requireAvailable: true }), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  const live = { id: 's', _providerId: 'codex', _claudeSessionId: 'old', _providerResumeId: 'resume', _launchPlanGeneration: 1 };
  sessions.set('s', live);
  let release;
  gate = new Promise((resolve) => { release = resolve; });
  response = { files: ['/rollout'], recoveredCodex: { rolloutPath: '/rollout' } };
  const pending = run('s', 'project');
  live._claudeSessionId = 'new';
  release();
  await pending;
  assert.equal(live._codexRolloutPathCache, undefined, 'late results cannot cache a path under changed thread ownership');
});

test('main truncate target prepares a worker plan with exact filtered paths and refuses malformed or unavailable preparation', async () => {
  const file = '/home/example-user/.claude/projects/project/session.jsonl';
  const plan = { filePath: file, targetLineIdx: 1, prefixEnd: 10, appendNewline: true, keptLines: 1, removedLines: 1, fence: { state: 'plain', dev: 1, ino: 2, size: 20, mtimeMs: 1000 } };
  const calls = [];
  let result = { plan };
  let mainReads = 0;
  const deps = {
    path, serverConfig: { HOME: '/home/example-user' }, dbModule: { getDbPath: () => '/db' },
    _resolveAllSessionFilesOffThread: async (id, project, opts) => { assert.equal(opts.requireAvailable, true); return [file, '/outside.jsonl']; },
    _resolveAllSessionFiles: async () => { mainReads += 1; return [file]; }, _isSafeSessionArtifactPath: () => true,
    _runReadPoolOp: async (op, payload) => { calls.push({ op, payload }); return result; },
    _effectiveOffthreadTimeoutMs: (n) => n, _RECENT_READPOOL_TIMEOUT_MS: 20000,
    transcriptSource: { statTranscriptOrThrowSync: () => { mainReads += 1; return { birthtimeMs: 1, size: 20 }; }, readTranscriptText: async () => { mainReads += 1; return 'legacy fixture'; } },
    _parseJsonlIntoMessages: (raw, messages) => { mainReads += 1; messages.push({ _sourceFile: file, _sourceLine: 1 }); },
    _truncateTargetIndexForStableKey: () => 0, sortTimelineMessagesInPlace: () => {},
  };
  const run = truncateServerFunction('_resolveTruncateTarget', deps);
  const prepared = await run('s', 'project', 2, { stableKey: 'key', cutFrom: true });
  assert.equal(mainReads, 0);
  assert.deepEqual(prepared, plan);
  assert.equal(calls[0].op, 'parseSessionFiles');
  assert.deepEqual(calls[0].payload.files, [file]);
  assert.deepEqual(calls[0].payload.truncate, { sessionId: 's', targetMsgIndex: 2, stableKey: 'key', cutFrom: true });
  result = { error: { statusCode: 409, code: 'source_changed', message: 'changed' } };
  await assert.rejects(run('s', 'project', 2), { statusCode: 409, code: 'source_changed', message: 'changed' });
  for (const bad of [{ messages: [] }, { plan: { ...plan, filePath: '/outside.jsonl' } }, { plan: { ...plan, prefixEnd: -1 } }, { plan: { ...plan, prefixEnd: 21 } }, { plan: { ...plan, appendNewline: false } }, { plan: { ...plan, keptLines: 1.5 } }]) {
    result = bad;
    await assert.rejects(run('s', 'project', 2), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 });
  }
});

test('actual main truncate apply wrapper delegates the complete guarded algorithm to the existing writer owner', async () => {
  const plan = { filePath: '/logical.jsonl', fence: { state: 'plain' } };
  const db = {};
  const sentinel = { backupPath: '/backup' };
  const calls = [];
  const apply = truncateServerFunction('_applyTranscriptTruncatePlan', {
    dbModule: { getDb: () => db },
    require: (id) => {
      assert.equal(id, './lib/resume-transcript-writers');
      return { applyTranscriptTruncatePlan: async (received, options) => { calls.push([received, options]); return sentinel; } };
    },
    transcriptSource: { requirePlainForWrite: () => assert.fail('main wrapper must not retain guarded source/mutation algorithm') },
  });
  assert.equal(await apply(plan), sentinel);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], plan);
  assert.equal(calls[0][1].db, db);
});

test('main truncate apply preserves original bytes and backup using async guarded positional mutation', async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const file = path.join(path.dirname(f.dbPath), 'apply-plan.jsonl');
  const raw = Buffer.concat([Buffer.from([0xff, 0x80]), Buffer.from('\r\n{"user":"λ"}\ntrailing\n')]);
  fs.writeFileSync(file, raw);
  const st = fs.statSync(file);
  const plan = { filePath: file, prefixEnd: raw.indexOf(0x0a), appendNewline: true, targetLineIdx: 1, keptLines: 1, removedLines: 2,
    fence: { state: 'plain', dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs } };
  const actualSource = require('../lib/transcript-source');
  t.mock.method(actualSource, 'readTranscriptText', () => assert.fail('apply cannot decode content'));
  t.mock.method(actualSource, 'readTranscriptBuffer', () => assert.fail('apply cannot buffer content'));
  const apply = (plan) => require('../lib/resume-transcript-writers').applyTranscriptTruncatePlan(plan, { db: f.db });
  const copy = fs.promises.copyFile;
  const events = [];
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    events.push('backup');
    assert.equal(args[2], fs.constants.COPYFILE_EXCL);
    assert.deepEqual(fs.readFileSync(file), raw, 'backup precedes truncation');
    return copy(...args);
  });
  const result = await apply(plan);
  assert.deepEqual(events, ['backup']);
  assert.deepEqual(fs.readFileSync(result.backupPath || result.backup), raw);
  assert.deepEqual(fs.readFileSync(file), Buffer.concat([raw.subarray(0, plan.prefixEnd), Buffer.from('\n')]));
});

test('main truncate apply refuses source changes across backup and current archive ownership before mutation', async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const source = require('../lib/transcript-source');
  const file = path.join(path.dirname(f.dbPath), 'held-apply.jsonl');
  fs.writeFileSync(file, 'first\nsecond\n');
  const st = fs.statSync(file);
  const plan = { filePath: file, prefixEnd: 5, appendNewline: true, targetLineIdx: 1, keptLines: 1, removedLines: 1,
    fence: { state: 'plain', dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs } };
  const apply = (plan) => require('../lib/resume-transcript-writers').applyTranscriptTruncatePlan(plan, { db: f.db });
  const copy = fs.promises.copyFile;
  let entered;
  const entry = new Promise((resolve) => { entered = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.mock.method(fs.promises, 'copyFile', async (...args) => { await copy(...args); entered(); await gate; });
  const request = apply(plan);
  const refusal = assert.rejects(request, { statusCode: 409, code: 'source_changed' });
  try {
    await Promise.race([entry, request.then(() => { throw new Error('apply completed without held backup'); }, (err) => { throw err; })]);
    fs.appendFileSync(file, 'external\n');
    release();
    await refusal;
    assert.equal(fs.readFileSync(file, 'utf8'), 'first\nsecond\nexternal\n');
  } finally { release(); await Promise.allSettled([request]); t.mock.restoreAll(); }
  const { SESSION_DURABILITY_DDL } = require('../lib/migrations/v33-session-durability');
  f.db.exec(SESSION_DURABILITY_DDL);
  const missing = path.join(path.dirname(f.dbPath), 'archive-owned.jsonl');
  f.db.prepare(`INSERT INTO source_archive_manifest(source_path,provider,member_kind,unit_id,state,archive_path,frames_json,state_changed_at_ms)
    VALUES(?, 'claude', 'main', 'u', 'archived', ?, '[[0,20,0,10]]', 1)`).run(missing, `${missing}.zst`);
  await assert.rejects(apply({ ...plan, filePath: missing, fence: { ...plan.fence, state: 'archived' } }), { statusCode: 409, code: 'restore_first' });
  assert.equal(fs.existsSync(missing), false);
});

test('main truncate apply refuses a new manifest owner observed during backup even while the physical file stays plain', async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const { SESSION_DURABILITY_DDL } = require('../lib/migrations/v33-session-durability');
  f.db.exec(SESSION_DURABILITY_DDL);
  const source = require('../lib/transcript-source');
  const file = path.join(path.dirname(f.dbPath), 'manifest-during-backup.jsonl');
  fs.writeFileSync(file, 'first\nsecond\n');
  const st = fs.statSync(file);
  const plan = { filePath: file, prefixEnd: 5, appendNewline: true, targetLineIdx: 1, keptLines: 1, removedLines: 1,
    fence: { state: 'plain', dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs } };
  const apply = (plan) => require('../lib/resume-transcript-writers').applyTranscriptTruncatePlan(plan, { db: f.db });
  const copy = fs.promises.copyFile;
  t.mock.method(fs.promises, 'copyFile', async (...args) => {
    await copy(...args);
    f.db.prepare(`INSERT INTO source_archive_manifest(source_path,provider,member_kind,unit_id,state,archive_path,frames_json,state_changed_at_ms)
      VALUES(?, 'claude', 'main', 'u', 'archived', ?, '[[0,13,0,10]]', 1)`).run(file, `${file}.zst`);
  });
  await assert.rejects(apply(plan), { statusCode: 409, code: 'restore_first' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'first\nsecond\n');
});

test('main truncate apply rejects a prepared archive fence even if current plain numeric identity fields match', async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const source = require('../lib/transcript-source');
  const file = path.join(path.dirname(f.dbPath), 'state-mismatch.jsonl');
  const raw = Buffer.from('first\nsecond\n');
  fs.writeFileSync(file, raw);
  const st = fs.statSync(file);
  const plan = { filePath: file, prefixEnd: 5, appendNewline: true, targetLineIdx: 1, keptLines: 1, removedLines: 1,
    fence: { state: 'archived', dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs } };
  const apply = (plan) => require('../lib/resume-transcript-writers').applyTranscriptTruncatePlan(plan, { db: f.db });
  await assert.rejects(apply(plan), { statusCode: 409, code: 'source_changed' });
  assert.deepEqual(fs.readFileSync(file), raw);
  assert.equal(fs.readdirSync(path.dirname(file)).some((name) => name.includes('.truncate-backup.')), false);
});

test('compact truncate plan preserves raw byte prefixes, legacy response cuts, counts and read-only files', async (t) => {
  const { prepareTranscriptTruncatePlan } = require('../lib/transcript-truncate-plan');
  const f = fixture();
  t.after(() => f.close());
  const file = path.join(path.dirname(f.dbPath), 'truncate-bytes.jsonl');
  const target = truncateEntry('user', 'target-user', 'Target λ');
  const answer = truncateEntry('assistant', 'answer', 'Answer 🐢', '2026-10-01T00:00:01Z');
  const next = truncateEntry('user', 'next-user', 'Next', '2026-10-01T00:00:02Z');
  for (const prelude of [Buffer.alloc(0), Buffer.from('{"meta":"λ🐢"}\n'), Buffer.from(' \r\n'),
    Buffer.from('malformed\n\n'), Buffer.from([0xff, 0x80, 0x0a])]) {
    const raw = Buffer.concat([prelude, Buffer.from(`${target}\n${answer}\n${next}\n`)]);
    fs.writeFileSync(file, raw);
    const before = totalChanges(f.db);
    const result = await prepareTranscriptTruncatePlan({ db: f.db, files: [file, file], sessionId: 'plan-session', targetMsgIndex: 0, cutFrom: true });
    assert.deepEqual(Object.keys(result), ['plan']);
    const plan = result.plan;
    assert.equal(plan.filePath, file);
    assert.equal(plan.targetLineIdx, prelude.toString('utf8').split('\n').length - 1);
    assert.equal(plan.prefixEnd, prelude.length ? prelude.length - 1 : 0);
    const expected = prelude.length ? prelude : Buffer.from('\n');
    assert.deepEqual(applyTruncatePlan(raw, plan), expected, 'retained bytes include original invalid UTF8 and CRLF');
    assert.equal(applyTruncatePlan(raw, plan).toString('utf8'), raw.toString('utf8').split('\n').slice(0, plan.targetLineIdx).join('\n') + '\n');
    assert.equal(plan.keptLines, prelude.toString('utf8').split('\n').filter((line) => line.trim()).length);
    assert.equal(plan.removedLines, 3);
    assert.deepEqual(plan.fence, { state: 'plain', dev: fs.statSync(file).dev, ino: fs.statSync(file).ino, size: raw.length, mtimeMs: fs.statSync(file).mtimeMs });
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.equal(totalChanges(f.db), before);
    assert.deepEqual(Object.keys(plan).sort(), ['appendNewline', 'fence', 'filePath', 'keptLines', 'prefixEnd', 'removedLines', 'targetLineIdx']);
  }
  const kept = `${target}\n${answer}\nnot JSON\n \n`;
  const raw = Buffer.from(kept + next + '\n');
  fs.writeFileSync(file, raw);
  const legacy = await prepareTranscriptTruncatePlan({ db: f.db, files: [file], targetMsgIndex: 0, cutFrom: false });
  assert.deepEqual(applyTruncatePlan(raw, legacy.plan), Buffer.from(kept));
  assert.equal(legacy.plan.keptLines, 3);
  assert.equal(legacy.plan.removedLines, 1);
  for (const suffix of ['', '\n', '\n\n']) {
    const all = Buffer.from(`${target}\n${answer}${suffix}`);
    fs.writeFileSync(file, all);
    const result = await prepareTranscriptTruncatePlan({ db: f.db, files: [file], targetMsgIndex: 0, cutFrom: false });
    assert.equal(result.plan.prefixEnd, all.length, 'no next user retains every raw line, including trailing empties');
    assert.deepEqual(applyTruncatePlan(all, result.plan), Buffer.concat([all, Buffer.from('\n')]));
    assert.equal(result.plan.keptLines, 2);
    assert.equal(result.plan.removedLines, 0);
  }
});

test('compact truncate plan resolves stable keys through canonical digest and refuses missing or invalid identities', async (t) => {
  const { prepareTranscriptTruncatePlan } = require('../lib/transcript-truncate-plan');
  const { _parseJsonlIntoMessages } = require('../lib/jsonl-conversation-parser');
  const f = fixture();
  t.after(() => f.close());
  const file = path.join(path.dirname(f.dbPath), 'truncate-identities.jsonl');
  const raw = `${truncateEntry('user', 'identity-user', 'First')}\n${truncateEntry('user', 'identity-next', 'Next', '2026-10-01T00:00:01Z')}\n`;
  fs.writeFileSync(file, raw);
  const messages = [];
  _parseJsonlIntoMessages(raw, messages, { sourceFile: file });
  const items = messagesToDurableItems(messages, { provider: 'claude', sessionId: 'plan-session', positionKeyPrefix: '0' });
  commitConversationBatchV2(f.db, { items, cursor: cursor({ sourceId: 'claude:plan-session' }) });
  const row = f.db.prepare('SELECT stable_key FROM conversation_text_items_v2 WHERE session_id=? AND provider_message_digest=?').get('plan-session', providerMessageDigestFor('identity-next'));
  const opts = { db: f.db, files: [file], sessionId: 'plan-session', targetMsgIndex: 999, cutFrom: true };
  const resolved = await prepareTranscriptTruncatePlan({ ...opts, stableKey: row.stable_key });
  assert.equal(resolved.plan.targetLineIdx, 1, 'stableKey overrides an unrelated timeline index');
  const absent = await prepareTranscriptTruncatePlan({ ...opts, stableKey: 'missing-stable-key' });
  assert.equal(absent.error.statusCode, 404);
  assert.match(absent.error.message, /missing-stable-key.*plan-session/);
  f.db.prepare('UPDATE conversation_text_items_v2 SET provider_message_digest=? WHERE stable_key=?').run('', row.stable_key);
  const synthesized = await prepareTranscriptTruncatePlan({ ...opts, stableKey: row.stable_key });
  assert.equal(synthesized.error.statusCode, 409);
  assert.match(synthesized.error.message, /no provider message id/);
  f.db.prepare('UPDATE conversation_text_items_v2 SET provider_message_digest=? WHERE stable_key=?').run(providerMessageDigestFor('rotated-away'), row.stable_key);
  const rotated = await prepareTranscriptTruncatePlan({ ...opts, stableKey: row.stable_key });
  assert.equal(rotated.error.statusCode, 404);
  assert.match(rotated.error.message, /does not resolve/);
  for (const index of [undefined, -1, 99, 1.5, null]) {
    const invalid = await prepareTranscriptTruncatePlan({ ...opts, targetMsgIndex: index });
    assert.deepEqual(invalid.error, { statusCode: 400, code: 'truncate_target_unresolved', message: 'Message index not found' });
  }
  assert.equal((await prepareTranscriptTruncatePlan({ ...opts, targetMsgIndex: '1' })).plan.targetLineIdx, 1, 'canonical array-index strings retain existing route behavior');
});

test('compact truncate plan orders files by birthtime then canonical timeline and deduplicates file aliases', async (t) => {
  const { prepareTranscriptTruncatePlan } = require('../lib/transcript-truncate-plan');
  const transcriptSource = require('../lib/transcript-source');
  const f = fixture();
  t.after(() => f.close());
  const a = path.join(path.dirname(f.dbPath), 'truncate-order-a.jsonl');
  const b = path.join(path.dirname(f.dbPath), 'truncate-order-b.jsonl');
  fs.writeFileSync(a, truncateEntry('user', 'older-file', 'Older') + '\n');
  fs.writeFileSync(b, truncateEntry('user', 'newer-file', 'Newer') + '\n');
  const actualStat = transcriptSource.statTranscript;
  t.mock.method(transcriptSource, 'statTranscript', async (file, opts) => {
    assert.equal(opts.db, f.db);
    const st = await actualStat(file, opts);
    return { ...st, birthtimeMs: file === a ? 100 : 200 };
  });
  const result = await prepareTranscriptTruncatePlan({ db: f.db, files: [b, a, path.join(path.dirname(a), '.', path.basename(a))], targetMsgIndex: 0, cutFrom: true });
  assert.equal(result.plan.filePath, a, 'equal timestamp/line ties retain birthtime ordering');
  fs.writeFileSync(a, truncateEntry('user', 'older-file', 'Older', '2026-10-01T00:00:10Z') + '\n');
  const reordered = await prepareTranscriptTruncatePlan({ db: f.db, files: [a, b], targetMsgIndex: 0, cutFrom: true });
  assert.equal(reordered.plan.filePath, b, 'canonical timestamp ordering wins over file birthtime');
});

test('compact truncate plan reads an actual manifest archive with explicit db and returns an archived fence without provider writes', async (t) => {
  const { prepareTranscriptTruncatePlan } = require('../lib/transcript-truncate-plan');
  const { SESSION_DURABILITY_DDL } = require('../lib/migrations/v33-session-durability');
  const crypto = require('node:crypto');
  const zlib = require('node:zlib');
  const transcriptSource = require('../lib/transcript-source');
  const f = fixture();
  t.after(() => f.close());
  f.db.exec(SESSION_DURABILITY_DDL);
  const file = path.join(path.dirname(f.dbPath), 'archived-plan.jsonl');
  const archive = path.join(path.dirname(f.dbPath), 'archived-plan.zst');
  const raw = Buffer.from(`${truncateEntry('user', 'archive-first', 'Archive')}\n${truncateEntry('user', 'archive-next', 'Next', '2026-10-01T00:00:01Z')}\n`);
  const compressed = zlib.zstdCompressSync(raw);
  fs.writeFileSync(archive, compressed);
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  f.db.prepare(`INSERT INTO source_archive_manifest(source_path,provider,member_kind,unit_id,state,size_bytes,sha256,source_mtime_ms,archive_path,frames_json,state_changed_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(file, 'claude', 'main', 'plan-archive', 'archived', raw.length, sha, 1234, archive, JSON.stringify([[0, raw.length, 0, compressed.length]]), 1);
  const actualRead = transcriptSource.readTranscriptBuffer;
  t.mock.method(transcriptSource, 'readTranscriptBuffer', async (p, opts) => {
    assert.equal(opts.db, f.db);
    assert.equal(opts.maxBytes, 512 * 1024 * 1024);
    return actualRead(p, opts);
  });
  const changes = totalChanges(f.db);
  const result = await prepareTranscriptTruncatePlan({ db: f.db, files: [file], targetMsgIndex: 1, cutFrom: true });
  assert.equal(result.plan.fence.state, 'archived');
  assert.deepEqual([result.plan.fence.dev, result.plan.fence.ino], ['content', `${sha}:${raw.length}`]);
  assert.deepEqual(applyTruncatePlan(raw, result.plan), Buffer.from(raw.toString().split('\n')[0] + '\n'));
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readFileSync(archive), compressed);
  assert.equal(totalChanges(f.db), changes);
});

test('compact truncate plan refuses changed fingerprints and unavailable candidates instead of choosing partial history', async (t) => {
  const { prepareTranscriptTruncatePlan } = require('../lib/transcript-truncate-plan');
  const transcriptSource = require('../lib/transcript-source');
  const f = fixture();
  t.after(() => f.close());
  const file = path.join(path.dirname(f.dbPath), 'truncate-change.jsonl');
  fs.writeFileSync(file, truncateEntry('user', 'change-user', 'First') + '\n');
  const opts = { db: f.db, files: [file], targetMsgIndex: 0, cutFrom: true };
  const actualRead = transcriptSource.readTranscriptBuffer;
  let reads = 0;
  t.mock.method(transcriptSource, 'readTranscriptBuffer', async (p, readOpts) => {
    const raw = await actualRead(p, readOpts);
    if (++reads === 1) fs.appendFileSync(file, '{"changed":true}\n');
    return raw;
  });
  assert.deepEqual((await prepareTranscriptTruncatePlan(opts)).error, {
    statusCode: 409, code: 'source_changed', message: 'Session JSONL changed while preparing truncation',
  });
  t.mock.restoreAll();
  const actualStat = transcriptSource.statTranscript;
  let stats = 0;
  t.mock.method(transcriptSource, 'statTranscript', async (p, readOpts) => {
    const st = await actualStat(p, readOpts);
    if (++stats === 3) return { ...st, ino: `${st.ino}-changed` };
    return st;
  });
  assert.equal((await prepareTranscriptTruncatePlan(opts)).error.code, 'source_changed', 'selected reread must retain its selection fingerprint');
  t.mock.restoreAll();
  let selectionReads = 0;
  let afterSelectionStat = false;
  t.mock.method(transcriptSource, 'readTranscriptBuffer', async (...args) => {
    const raw = await actualRead(...args);
    selectionReads += 1;
    return raw;
  });
  t.mock.method(transcriptSource, 'statTranscript', async (p, readOpts) => {
    const st = await actualStat(p, readOpts);
    if (selectionReads === 1 && !afterSelectionStat) {
      afterSelectionStat = true;
      fs.rmSync(file); // after selection's closing stat captured its matching fingerprint
    }
    return st;
  });
  const disappeared = await prepareTranscriptTruncatePlan(opts);
  assert.equal(disappeared.error.statusCode, 409);
  assert.equal(disappeared.error.code, 'source_changed', 'a previously selected source disappearing is a conflict, not initial missing history');
  t.mock.restoreAll();
  fs.writeFileSync(file, truncateEntry('user', 'change-user', 'First') + '\n');
  let rereads = 0;
  t.mock.method(transcriptSource, 'readTranscriptBuffer', async (...args) => {
    if (++rereads === 2) return Buffer.alloc(0);
    return actualRead(...args);
  });
  assert.equal((await prepareTranscriptTruncatePlan(opts)).error.code, 'source_changed', 'a partial selected reread cannot produce a guessed cut plan');
  t.mock.restoreAll();
  const missing = path.join(path.dirname(f.dbPath), 'missing-candidate.jsonl');
  assert.equal((await prepareTranscriptTruncatePlan({ ...opts, files: [file, missing] })).error.statusCode, 404);
  assert.equal((await prepareTranscriptTruncatePlan({ ...opts, files: [] })).error.statusCode, 404);
  for (const files of [null, 'not-array', [file, ''], [file, 7]]) {
    assert.equal((await prepareTranscriptTruncatePlan({ ...opts, files })).error.statusCode, 400);
  }
  t.mock.method(transcriptSource, 'readTranscriptBuffer', async () => { throw Object.assign(new Error('PRIVATE transcript content'), { code: 'EIO' }); });
  const unreadable = await prepareTranscriptTruncatePlan(opts);
  assert.equal(unreadable.error.statusCode, 500);
  assert.equal(unreadable.error.code, 'truncate_failed');
  assert.equal(JSON.stringify(unreadable).includes('PRIVATE'), false);
  t.mock.restoreAll();
  const unavailable = path.join(path.dirname(f.dbPath), 'unavailable-candidate.jsonl');
  fs.writeFileSync(unavailable, truncateEntry('user', 'unavailable', 'Never select partial history') + '\n');
  t.mock.method(transcriptSource, 'statTranscript', async (p, readOpts) => {
    if (p === unavailable) throw Object.assign(new Error('unavailable candidate'), { code: 'EIO' });
    return actualStat(p, readOpts);
  });
  assert.equal((await prepareTranscriptTruncatePlan({ ...opts, files: [file, unavailable] })).error.statusCode, 500);
});

test('compact truncate plan propagates cancellation/deadline errors after awaited reads and source failures', async (t) => {
  const { prepareTranscriptTruncatePlan } = require('../lib/transcript-truncate-plan');
  const transcriptSource = require('../lib/transcript-source');
  const f = fixture();
  t.after(() => f.close());
  const file = path.join(path.dirname(f.dbPath), 'truncate-cancel.jsonl');
  fs.writeFileSync(file, truncateEntry('user', 'cancel-user', 'First') + '\n');
  const opts = { db: f.db, files: [file], targetMsgIndex: 0, cutFrom: true };
  const actualRead = transcriptSource.readTranscriptBuffer;
  let readFinished = false;
  t.mock.method(transcriptSource, 'readTranscriptBuffer', async (...args) => { const raw = await actualRead(...args); readFinished = true; return raw; });
  const expired = Object.assign(new Error('deadline reached'), { code: 'CTM_READ_POOL_REQUEST_EXPIRED' });
  await assert.rejects(prepareTranscriptTruncatePlan(opts, () => { if (readFinished) throw expired; }), (err) => err === expired);
  t.mock.restoreAll();
  for (const error of [expired, Object.assign(new Error('cancelled'), { code: 'CTM_READ_POOL_REQUEST_CANCELLED' }),
    Object.assign(new Error('abort'), { name: 'AbortError' }), Object.assign(new Error('abort'), { code: 'ABORT_ERR' })]) {
    t.mock.method(transcriptSource, 'readTranscriptBuffer', async () => { throw error; });
    await assert.rejects(prepareTranscriptTruncatePlan(opts), (err) => err === error);
    t.mock.restoreAll();
  }
});

test('sessionHistoryServedFromV2 is true only for a session that actually has v2 rows', (t) => {
  const store = fixture();
  const db = store.db;
  t.after(() => store.close());
  const { sessionHistoryServedFromV2 } = require('../lib/session-messages-page');

  commitConversationBatchV2(db, {
    items: [{
      stableKey: 'served-1', sessionId: 'served', turnId: 't1', kind: 'user_prompt',
      provenance: 'human', text: 'A prompt', provider: 'claude', model: null,
      createdAtMs: 1_000, positionKey: '0:0001',
    }],
    cursor: {
      sourceId: 'claude:served', provider: 'claude', sourceFingerprint: 'fx-served',
      byteOffset: 1, sourceSize: 1, parserVersion: 1,
    },
    nowMs: 1_000,
  });

  assert.equal(sessionHistoryServedFromV2(db, 'served'), true);
  // A session with no rows in the store is still served from the JSONL, which is
  // the only case where the index branch is meaningful.
  assert.equal(sessionHistoryServedFromV2(db, 'never-ingested'), false);
});

// ---------------------------------------------------------------------------
// An end-to-end HTTP proof that /api/session/truncate's
// stableKey guard actually gates the REAL route, not just the pure functions
// above. tests-integration is at its file-count ceiling (AGENTS.md), so this
// lands as one more test() in the file that already owns truncate coverage,
// not a new file.
//
// Spawns a REAL server.js via the shared server-fixture (never ports
// 3456/3457) against a v2 store seeded THROUGH the real adapter
// (messagesToDurableItems) before the server boots -- the same pattern
// tests-integration/conversation-storage-auto-migration.test.js uses to seed
// a pre-existing task-manager.db for its own startServer() cases. A real
// JSONL file (the shape lib/jsonl-conversation-parser.js parses) sits
// alongside it so the truncate route's file-cut half has something real to
// cut.
// ---------------------------------------------------------------------------
test('POST /api/session/truncate: the stableKey guard on the real HTTP route', async (t) => {
  const { startServer } = require('../tests/helpers/server-fixture');
  const { _parseJsonlIntoMessages } = require('../lib/jsonl-conversation-parser');
  const crypto = require('node:crypto');

  const SID = crypto.randomUUID();
  const PROJECT = 'truncate-route-fixture';
  const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-truncate-data-'));
  const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-truncate-home-'));
  let server = null;
  t.after(async () => {
    if (server) await server.stop();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
    fs.rmSync(HOME_DIR, { recursive: true, force: true });
  });

  const projectDir = path.join(HOME_DIR, '.claude', 'projects', PROJECT);
  fs.mkdirSync(projectDir, { recursive: true });
  const jsonlPath = path.join(projectDir, `${SID}.jsonl`);
  const entries = [
    { type: 'user', message: { role: 'user', content: 'Fix the parser' }, uuid: 'u1', timestamp: '2026-09-20T00:00:00.000Z' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Reading it.' }] }, uuid: 'a1', parentUuid: 'u1', timestamp: '2026-09-20T00:00:01.000Z' },
    { type: 'user', message: { role: 'user', content: 'Now ship it' }, uuid: 'u2', parentUuid: 'a1', timestamp: '2026-09-20T00:00:02.000Z' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Shipped.' }] }, uuid: 'a2', parentUuid: 'u2', timestamp: '2026-09-20T00:00:03.000Z' },
  ];
  fs.writeFileSync(jsonlPath, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''));

  // Seed the durable v2 store BEFORE the server boots -- through the real adapter,
  // so provider_message_digest is the SAME formula the truncate route's stableKey
  // lookup resolves against, not something this test computed for itself.
  const seedMessages = [
    { role: 'user', text: 'Fix the parser', uuid: 'u1', provenance: 'human', timestamp: entries[0].timestamp },
    { role: 'assistant', text: 'Reading it.', uuid: 'a1', parentUuid: 'u1', timestamp: entries[1].timestamp },
    { role: 'user', text: 'Now ship it', uuid: 'u2', parentUuid: 'a1', provenance: 'human', timestamp: entries[2].timestamp },
    { role: 'assistant', text: 'Shipped.', uuid: 'a2', parentUuid: 'u2', timestamp: entries[3].timestamp },
  ];
  const seedItems = messagesToDurableItems(seedMessages, {
    provider: 'claude', sessionId: SID, positionKeyPrefix: '0',
  });
  const dbPath = path.join(DATA_DIR, 'task-manager.db');
  const seedDb = new Database(dbPath);
  ensureConversationStoreV2(seedDb);
  commitConversationBatchV2(seedDb, {
    items: seedItems,
    cursor: {
      sourceId: `claude:${SID}`, provider: 'claude', sourceFingerprint: 'fx-truncate-route',
      byteOffset: entries.length, sourceSize: entries.length, parserVersion: 1,
    },
    nowMs: 4_000,
  });
  const stableKeyU2 = seedDb.prepare(
    `SELECT stable_key FROM conversation_text_items_v2 WHERE session_id=? AND text=?`,
  ).get(SID, 'Now ship it')?.stable_key;
  assert.ok(stableKeyU2, 'fixture must actually seed the "Now ship it" row');
  seedDb.close();

  server = await startServer({ dataDir: DATA_DIR, env: { HOME: HOME_DIR, CTM_LOAD_SHED: '0' /* shedding pauses the batch truncate plan on a loaded host: 503, not the guard */ }, readyTimeoutMs: hangGuardMsFor() });
  const baseUrl = server.url;

  async function postJson(routePath, body) {
    const res = await testFetch(`${baseUrl}${routePath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, body: json };
  }

  await t.test('index-only truncate on a v2-served session is refused: 409 truncate_requires_stable_key, message names it', async () => {
    const { status, body } = await postJson('/api/session/truncate', { id: SID, project: PROJECT, cutFromMsgIndex: 2 });
    assert.equal(status, 409);
    assert.equal(body.error, 'truncate_requires_stable_key');
    assert.match(body.message, /stableKey/);
  });

  await t.test('a stableKey that does not exist in the durable store is refused explicitly, never a 500 or silent no-op', async () => {
    const { status, body } = await postJson('/api/session/truncate', {
      id: SID, project: PROJECT, cutFromMsgIndex: 0, stableKey: 'not-a-real-stable-key',
    });
    assert.equal(status, 404);
    assert.equal(body.error, 'truncate_target_unresolved');
    assert.match(body.message, /not-a-real-stable-key/, 'the message must name the stableKey it could not resolve');
  });

  await t.test('truncate with a valid stableKey cuts the JSONL at the right message and the file re-parses without it or anything after', async () => {
    const { status, body } = await postJson('/api/session/truncate', {
      id: SID, project: PROJECT, cutFromMsgIndex: 0, stableKey: stableKeyU2,
    });
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.keptLines, 2, 'u1 and a1 survive; u2 (the cut target) and a2 do not');
    assert.equal(body.removedLines, 2);
    assert.ok(fs.existsSync(body.backup), 'the pre-truncate content must be recoverable');

    const backupMessages = [];
    _parseJsonlIntoMessages(fs.readFileSync(body.backup, 'utf8'), backupMessages, { sourceFile: body.backup });
    assert.deepEqual(backupMessages.map((m) => m.uuid), ['u1', 'a1', 'u2', 'a2']);

    // Re-serving this session's history re-parses the SAME file the route just
    // wrote -- this is the real, on-disk artifact every reader downstream of
    // this route consumes, not a snapshot this test took before the call.
    const rerenderedMessages = [];
    _parseJsonlIntoMessages(fs.readFileSync(jsonlPath, 'utf8'), rerenderedMessages, { sourceFile: jsonlPath });
    assert.deepEqual(rerenderedMessages.map((m) => m.uuid), ['u1', 'a1'],
      'u2 and everything after it must be gone from the re-served content');
  });
});

// ---------------------------------------------------------------------------
// Folded in from its own
// now-deleted tests-integration/delete-session-transcript-guard.test.js for the
// same reason as the truncate test above -- tests-integration is at its
// file-count ceiling, and no OTHER existing file exercises `DELETE
// /api/session` (grepped the whole tests-integration/ tree for the route:
// nothing else spawns a real server and calls it). This is now the file that
// owns real-HTTP-route session-mutation coverage in this tier, so it's the
// closest fit even though the route itself is different from truncate's.
//
// DELETE
// /api/session used to fs.unlinkSync the real transcript .jsonl/.jsonl.bak +
// rmSync the sibling <id>/ dir. That destroyed the user's only copy of the
// transcripts when a dev-instance render-harness teardown DELETEd sessions
// sharing the real ~/.claude/projects with the primary. The fix: transcripts
// are moved to a trash dir (lib/session-transcript-trash.js), and only the
// PRIMARY instance may move them at all -- every test process
// (NODE_TEST_CONTEXT is auto-stamped by `node --test`) is non-primary by
// construction, so this proves the file-preserving side of the contract end
// to end against the real route.
// ---------------------------------------------------------------------------
test('DELETE /api/session (non-primary under NODE_TEST_CONTEXT): the transcript is NOT unlinked -- kept in place, but the DB row is still gone', async (t) => {
  const { startServer } = require('../tests/helpers/server-fixture');
  const { resolveTableDbPath } = require('../lib/domain-db-paths');

  // HARD safety: before creating anything, assert the fixture's HOME is a temp dir, never the
  // real user home -- this test creates its own mock transcript files under its own mkdtemp'd
  // HOME/.claude/projects, never a real Claude session, and never touches ports 3456/3457.
  const homePath = String(process.env.HOME || '');
  assert.ok(homePath, 'process.env.HOME must be set for this test process');
  assert.ok(fs.existsSync(homePath), `process.env.HOME (${homePath}) must exist`);
  const realHomePath = fs.realpathSync(homePath);
  const realTmpDir = fs.realpathSync(os.tmpdir());
  assert.ok(realHomePath.startsWith(realTmpDir) || require('../../../tools/lib-test-env').isRunTmpRoot(realHomePath) /* per-file TMPDIR: HOME is its sibling in the run root */, `process.env.HOME (${realHomePath}) must live under the OS tmp root (${realTmpDir}) or this run's root, not a real user home`);
  assert.doesNotMatch(realHomePath, /^\/(?:Users|home)\/[^/]+\/?$/, `process.env.HOME (${realHomePath}) must not be a bare real-login-home path`);

  const projectsDir = path.join(homePath, '.claude', 'projects', '-fixture-project');
  fs.mkdirSync(projectsDir, { recursive: true });
  const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-delete-session-guard-'));
  let server = null;
  t.after(async () => {
    if (server) await server.stop();
    fs.rmSync(DATA_DIR, { recursive: true, force: true });
  });
  server = await startServer({ dataDir: DATA_DIR, readyTimeoutMs: hangGuardMsFor() });

  // ctm_sessions/agent_sessions are 'core'-domain tables (lib/db-domains.js); with
  // CTM_DB_DOMAIN_SPLIT default-on (lib/domain-db-paths.js) they live in core.db, a
  // sibling of task-manager.db, not in task-manager.db itself.
  const coreDbPath = () => resolveTableDbPath('ctm_sessions', path.join(DATA_DIR, 'task-manager.db'));
  const ctmSessionRowExists = (sessionId) => {
    const db = new Database(coreDbPath(), { readonly: true });
    try {
      return !!db.prepare('SELECT 1 FROM ctm_sessions WHERE id = ?').get(sessionId);
    } finally {
      db.close();
    }
  };

  const sessionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const jsonlPath = path.join(projectsDir, `${sessionId}.jsonl`);
  const bakPath = `${jsonlPath}.bak`;
  const sessionDir = path.join(projectsDir, sessionId);
  fs.writeFileSync(jsonlPath, '{"type":"user","message":{"role":"user","content":"hi"}}\n');
  fs.writeFileSync(bakPath, '{"type":"user","message":{"role":"user","content":"hi"}}\n');
  fs.mkdirSync(sessionDir);
  fs.writeFileSync(path.join(sessionDir, 'meta.json'), '{}');

  const seedDb = new Database(coreDbPath());
  try {
    seedDb.prepare("INSERT INTO ctm_sessions (id, provider, title) VALUES (?, 'claude', ?)")
      .run(sessionId, 'transcript-delete-guard fixture');
    seedDb.prepare("INSERT INTO agent_sessions (agent_session_id, ctm_session_id, provider, jsonl_path) VALUES (?, ?, 'claude', ?)")
      .run(sessionId, sessionId, jsonlPath);
  } finally {
    seedDb.close();
  }
  assert.equal(ctmSessionRowExists(sessionId), true, 'fixture setup: ctm_sessions row must exist before delete');

  const response = await testFetch(`${server.url}/api/session?id=${sessionId}`, { method: 'DELETE' });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  // The contract: this test process is never "primary" (NODE_TEST_CONTEXT),
  // so no transcript file may be moved -- `deleted` now means "at least one file was actually
  // trashed", which never happens here.
  assert.equal(body.deleted, false, 'deleted must be false when every artifact was kept, not moved');
  assert.equal(body.transcriptsTrashed, 0);
  assert.equal(body.transcriptsKept, 3, 'jsonl + .bak + sibling session dir must all be reported kept');

  assert.equal(fs.existsSync(jsonlPath), true, 'jsonl must NOT be unlinked');
  assert.equal(fs.existsSync(bakPath), true, '.bak must NOT be unlinked');
  assert.equal(fs.existsSync(sessionDir), true, 'sibling <id>/ dir must NOT be rmSync-ed');

  // The DB cascade delete still proceeds even when the files are kept -- only the file
  // move is gated on being primary.
  assert.equal(ctmSessionRowExists(sessionId), false, 'ctm_sessions row must be gone after delete, independent of the file-keep guard');
});

{
// ---- Capped compaction summaries are backfilled through the store's own path ------

test('conversation-summary-backfill dry-runs by default and --apply rewrites capped summaries via the store', async (t) => {
  const { cloneDb } = require('../tests/helpers/temp-db');
  const { contentHash } = require('@memda/shared/conversation-admission');
  const transcriptStore = require('../lib/transcript-store');
  const { backfillSummaries, isUnderMemdaHome } = require('../bin/conversation-summary-backfill');
  const prior = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-summary-backfill-'));
  const dbModule = require('../db');
  const pdb = cloneDb(dir);
  t.after(() => {
    try { dbModule.closeDb(); } catch { /* expected: already closed */ }
    if (prior === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
    else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = prior;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const sessionId = 'summary-backfill';
  const long = `Summary: ${'s'.repeat(30000)}`;
  const entry = (uuid, parent, ts, extra) => JSON.stringify({
    uuid, parentUuid: parent, sessionId, timestamp: ts, isSidechain: false, ...extra,
  });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, [
    entry('b-1', null, '2026-09-20T10:00:00.000Z', { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }),
    entry('b-2', 'b-1', '2026-09-20T10:00:01.000Z', { type: 'user', isCompactSummary: true, message: { role: 'user', content: [{ type: 'text', text: long }] } }),
    entry('b-3', 'b-2', '2026-09-20T10:00:02.000Z', { type: 'assistant', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'ok' }] } }),
  ].join('\n') + '\n');
  const size = fs.statSync(file).size;
  transcriptStore.ingestJsonlFile(pdb, {
    filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'claude', maxBytes: size,
  });
  const summaryRow = () => pdb.prepare(
    "SELECT stable_key,text,content_hash,content_version FROM conversation_text_items_v2 WHERE session_id=? AND kind='assistant_context_summary'",
  ).get(sessionId);
  const full = summaryRow();
  assert.equal(full.text, long, 'under the new cap the whole summary is stored');

  // Recreate a row as the old 8,192 cap stored it (through the store, not a raw UPDATE).
  const placement = pdb.prepare(
    'SELECT position_key FROM conversation_item_placement_v2 WHERE session_id=? AND stable_key=?',
  ).get(sessionId, full.stable_key);
  const meta = pdb.prepare(
    'SELECT turn_id,provenance,provider,model,source_event_digest,provider_message_digest,created_at_ms FROM conversation_text_items_v2 WHERE stable_key=?',
  ).get(full.stable_key);
  const cursorRow = pdb.prepare(
    'SELECT * FROM conversation_ingest_cursor_v2 WHERE source_id=?',
  ).get(`claude:${sessionId}`);
  commitConversationBatchV2(pdb, {
    items: [{
      stableKey: full.stable_key, sessionId, turnId: meta.turn_id, kind: 'assistant_context_summary',
      text: long.slice(0, 8192), provenance: meta.provenance || '', provider: meta.provider, model: meta.model,
      sourceEventDigest: meta.source_event_digest, providerMessageDigest: meta.provider_message_digest,
      createdAtMs: Number(meta.created_at_ms), positionKey: placement.position_key,
    }],
    cursor: {
      sourceId: cursorRow.source_id, provider: cursorRow.provider, sourceFingerprint: cursorRow.source_fingerprint,
      byteOffset: cursorRow.byte_offset, sourceSize: cursorRow.source_size, parserVersion: cursorRow.parser_version,
    },
  });
  const capped = summaryRow();
  assert.equal(capped.text.length, 8192);

  const dry = await backfillSummaries(pdb, { sessionId });
  assert.equal(dry[0].capped, 1);
  assert.equal(dry[0].wouldRewrite, 1);
  assert.equal(summaryRow().text.length, 8192, 'dry-run writes nothing');

  const applied = await backfillSummaries(pdb, { sessionId, apply: true });
  assert.equal(applied[0].rewritten, 1);
  const after = summaryRow();
  assert.equal(after.text, long);
  assert.ok(Number(after.content_version) > Number(capped.content_version), 'content_version bumped');
  assert.deepEqual(Buffer.from(after.content_hash), Buffer.from(contentHash('assistant_context_summary', long), 'hex'), 'content_hash matches the new text');
  assert.equal(pdb.prepare(
    "SELECT COUNT(*) AS n FROM conversation_projection_outbox_v2 WHERE stable_key=? AND change_kind='corrected'",
  ).get(full.stable_key).n >= 1, true, 'the correction is outboxed');
  assert.equal(pdb.prepare(
    "SELECT COUNT(*) AS n FROM conversation_ingest_cursor_v2 WHERE source_id LIKE ?",
  ).get(`%${sessionId}%`).n, 1, 'the backfill adds no cursor row');
  assert.equal((await backfillSummaries(pdb, { sessionId, apply: true })).length, 0, 're-run finds nothing capped');

  assert.equal(isUnderMemdaHome(path.join(os.homedir(), '.memda', 'x.db')), true);
  assert.equal(isUnderMemdaHome(path.join(dir, 'x.db')), false);
});
}

{
// ---- Automatic summary backfill (scheduler tick over lib/conversation-summary-backfill) ----
const backfillLib = require('../lib/conversation-summary-backfill');
const { COMPACT_SUMMARY_TRUNCATION_MARKER } = require('../lib/structured-capture');

let priorV2Ingest;
before(() => { priorV2Ingest = process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST; process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = '1'; });
after(() => {
  if (priorV2Ingest === undefined) delete process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST;
  else process.env.CTM_CONVERSATION_V2_TRANSCRIPT_INGEST = priorV2Ingest;
});

// A database with `ids.length` sessions, each holding one summary stored cut at 8,192 characters
// (recreated through the store) and, when `withFile`, its full JSONL on disk.
function seedCappedSessions(t, ids, { withFile = () => true, extraLines = () => [], legacyKey = false } = {}) {
  const { cloneDb } = require('../tests/helpers/temp-db');
  const transcriptStore = require('../lib/transcript-store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-summary-tick-'));
  const pdb = cloneDb(dir);
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
  const longs = {};
  for (const sessionId of ids) {
    const long = `Summary ${sessionId}: ${'s'.repeat(30000)}`;
    longs[sessionId] = long;
    const entry = (uuid, parent, ts, extra) => JSON.stringify({
      uuid, parentUuid: parent, sessionId, timestamp: ts, isSidechain: false, ...extra,
    });
    const file = path.join(dir, `${sessionId}.jsonl`);
    fs.writeFileSync(file, [
      entry(`${sessionId}-1`, null, '2026-09-20T10:00:00.000Z', { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } }),
      ...extraLines(sessionId),
      entry(`${sessionId}-2`, `${sessionId}-1`, '2026-09-20T10:00:01.000Z', { type: 'user', isCompactSummary: true, message: { role: 'user', content: [{ type: 'text', text: long }] } }),
    ].join('\n') + '\n');
    transcriptStore.ingestJsonlFile(pdb, {
      filePath: file, agentSessionId: sessionId, ctmSessionId: sessionId, provider: 'claude', maxBytes: fs.statSync(file).size,
    });
    const full = pdb.prepare("SELECT stable_key FROM conversation_text_items_v2 WHERE session_id=? AND kind='assistant_context_summary'").get(sessionId);
    const meta = pdb.prepare('SELECT turn_id,provenance,provider,model,source_event_digest,provider_message_digest,created_at_ms FROM conversation_text_items_v2 WHERE stable_key=?').get(full.stable_key);
    const placement = pdb.prepare('SELECT position_key FROM conversation_item_placement_v2 WHERE session_id=? AND stable_key=?').get(sessionId, full.stable_key);
    const c = pdb.prepare('SELECT * FROM conversation_ingest_cursor_v2 WHERE source_id=?').get(`claude:${sessionId}`);
    commitConversationBatchV2(pdb, {
      items: [{
        // legacyKey: a row minted from the capped text under an older recipe -- a different stable
        // key, no provider digest -- so only the timestamp / unique-prefix match can find it.
        stableKey: legacyKey ? `legacy-${full.stable_key}` : full.stable_key, sessionId, turnId: meta.turn_id, kind: 'assistant_context_summary',
        text: long.slice(0, 8192), provenance: meta.provenance || '', provider: meta.provider, model: meta.model,
        sourceEventDigest: meta.source_event_digest, providerMessageDigest: legacyKey ? '' : meta.provider_message_digest,
        createdAtMs: Number(meta.created_at_ms), positionKey: legacyKey ? `${placement.position_key}~` : placement.position_key,
      }],
      cursor: { sourceId: c.source_id, provider: c.provider, sourceFingerprint: c.source_fingerprint, byteOffset: c.byte_offset, sourceSize: c.source_size, parserVersion: c.parser_version },
    });
    if (!withFile(sessionId)) fs.unlinkSync(file); // the temp fixture's own copy, never a real transcript
  }
  const cappedOf = (sessionId) => pdb.prepare("SELECT text FROM conversation_text_items_v2 WHERE session_id=? AND kind='assistant_context_summary' AND stable_key LIKE 'legacy-%'").get(sessionId);
  const textOf = (sessionId) => pdb.prepare("SELECT text,content_hash,content_version FROM conversation_text_items_v2 WHERE session_id=? AND kind='assistant_context_summary'").get(sessionId);
  // The tick's io seam over a direct handle; `calls` records what a tick did.
  const calls = { readPlan: 0, commit: 0, setSetting: 0 };
  const io = {
    readPlan: (o) => { calls.readPlan += 1; return backfillLib.readBackfillPlan(pdb, o); },
    commit: (r) => { calls.commit += 1; return backfillLib.commitSessionRepair(pdb, r); },
    setSetting: (k, v) => {
      calls.setSetting += 1;
      pdb.prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, JSON.stringify(v));
    },
  };
  return { pdb, dir, longs, textOf, cappedOf, io, calls, status: () => backfillLib.readBackfillPlan(pdb).status, setting: (k) => { const r = pdb.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? JSON.parse(r.value) : ''; } };
}

test('tick: a capped row is rewritten to the full text from the JSONL, hash and version consistent, then status is done', async (t) => {
  const { contentHash } = require('@memda/shared/conversation-admission');
  const fx = seedCappedSessions(t, ['tk-a']);
  const before = fx.textOf('tk-a');
  assert.equal(before.text.length, 8192);
  const result = await backfillLib.runSummaryBackfillTick(fx.io);
  const after = fx.textOf('tk-a');
  assert.equal(after.text, fx.longs['tk-a']);
  assert.ok(Number(after.content_version) > Number(before.content_version));
  assert.deepEqual(Buffer.from(after.content_hash), Buffer.from(contentHash('assistant_context_summary', fx.longs['tk-a']), 'hex'));
  assert.equal(result.rewritten, 1);
  assert.equal(result._done, true, 'nothing left after the only session');
  assert.equal(fx.setting(backfillLib.STATUS_KEY), 'done');
  assert.equal(fx.setting(backfillLib.CURSOR_KEY), 'tk-a');
  assert.equal(fx.setting(backfillLib.LAST_RUN_KEY).tick.rewritten, 1);
  assert.equal(fx.setting(backfillLib.LAST_RUN_KEY).total.rewritten, 1);
});

test('tick: a row whose transcript is gone is marked truncated, never selected again; an identical re-derivation is left alone', async (t) => {
  const fx = seedCappedSessions(t, ['tk-gone', 'tk-same'], { withFile: (id) => id !== 'tk-gone' });
  // tk-same: the original really was exactly 8,192 characters, so the JSONL re-derives byte-identical.
  const exact = 'e'.repeat(8192);
  const same = fx.pdb.prepare("SELECT stable_key FROM conversation_text_items_v2 WHERE session_id='tk-same' AND kind='assistant_context_summary'").get();
  fx.pdb.prepare('UPDATE conversation_text_items_v2 SET text=? WHERE stable_key=?').run(exact, same.stable_key); // fixture only: temp db
  fs.writeFileSync(path.join(fx.dir, 'tk-same.jsonl'), `${JSON.stringify({ uuid: 's-2', sessionId: 'tk-same', timestamp: '2026-09-20T10:00:01.000Z', type: 'user', isCompactSummary: true, message: { role: 'user', content: [{ type: 'text', text: exact }] } })}\n`);
  await backfillLib.runSummaryBackfillTick(fx.io);
  const gone = fx.textOf('tk-gone').text;
  assert.equal(gone, fx.longs['tk-gone'].slice(0, 8192) + COMPACT_SUMMARY_TRUNCATION_MARKER);
  assert.equal(fx.textOf('tk-same').text, exact, 'identical re-derivation: unchanged, no marker');
  assert.equal(backfillLib.findCappedSummaries(fx.pdb, 'tk-gone').length, 0, 'a marked row is not a candidate again');
});

test('tick: the per-tick session bound is honored and the next tick resumes from the cursor', async (t) => {
  const fx = seedCappedSessions(t, ['tk-1', 'tk-2', 'tk-3']);
  const first = await backfillLib.runSummaryBackfillTick(fx.io, { maxSessions: 2, log: () => {} });
  assert.equal(first.sessions, 2);
  assert.equal(first._done, undefined, 'one session left, so not done yet');
  assert.equal(fx.setting(backfillLib.CURSOR_KEY), 'tk-2');
  assert.equal(fx.textOf('tk-3').text.length, 8192, 'the third session is untouched by tick one');
  const second = await backfillLib.runSummaryBackfillTick(fx.io, { maxSessions: 2, log: () => {} });
  assert.equal(second.sessions, 1);
  assert.equal(second._done, true);
  assert.equal(fx.textOf('tk-3').text, fx.longs['tk-3']);
  assert.equal(fx.status(), 'done');
});

test('tick: the byte budget stops after the first session, which still runs alone when it exceeds the budget', async (t) => {
  const fx = seedCappedSessions(t, ['tk-b1', 'tk-b2']);
  const first = await backfillLib.runSummaryBackfillTick(fx.io, { maxSessions: 2, byteBudget: 1, log: () => {} });
  assert.equal(first.sessions, 1);
  assert.equal(fx.setting(backfillLib.CURSOR_KEY), 'tk-b1');
  const second = await backfillLib.runSummaryBackfillTick(fx.io, { maxSessions: 2, byteBudget: 1, log: () => {} });
  assert.equal(second.sessions, 1);
  assert.equal(second._done, true);
});

test('tick: once done, a further tick does no file IO and no write', async (t) => {
  const fx = seedCappedSessions(t, ['tk-d']);
  await backfillLib.runSummaryBackfillTick(fx.io, { log: () => {} });
  const seen = { ...fx.calls };
  const createReadStream = fs.createReadStream;
  const stat = fs.promises.stat;
  let fileIo = 0;
  fs.createReadStream = (...a) => { fileIo += 1; return createReadStream(...a); };
  fs.promises.stat = (...a) => { fileIo += 1; return stat(...a); };
  t.after(() => { fs.createReadStream = createReadStream; fs.promises.stat = stat; });
  const again = await backfillLib.runSummaryBackfillTick(fx.io);
  assert.equal(again._done, true);
  assert.equal(fileIo, 0);
  assert.equal(fx.calls.commit, seen.commit);
  assert.equal(fx.calls.setSetting, seen.setSetting);
});

test('tick: a database with no capped rows goes to done on its first tick', async (t) => {
  const fx = seedCappedSessions(t, []);
  const logs = [];
  const result = await backfillLib.runSummaryBackfillTick(fx.io, { log: (l) => logs.push(l) });
  assert.equal(result._done, true);
  assert.equal(fx.status(), 'done');
  assert.equal(fx.calls.commit, 0);
  assert.ok(logs.some((l) => l.includes('complete')));
});

test('tick: a large non-summary line is never JSON-parsed (the prefilter), while summaries around it still repair', async (t) => {
  // A malformed 300 KB line with neither marker field would throw if it were parsed.
  const bad = (id) => `{"type":"assistant","message":{"content":"${'x'.repeat(300_000)}`;
  const fx = seedCappedSessions(t, ['tk-f'], { extraLines: bad });
  const parse = JSON.parse;
  let hugeParses = 0;
  JSON.parse = (text, ...rest) => { if (typeof text === 'string' && text.length > 200_000) hugeParses += 1; return parse(text, ...rest); };
  t.after(() => { JSON.parse = parse; });
  const result = await backfillLib.runSummaryBackfillTick(fx.io, { log: () => {} });
  JSON.parse = parse;
  assert.equal(hugeParses, 0);
  assert.equal(result.failed, 0);
  assert.equal(fx.textOf('tk-f').text, fx.longs['tk-f']);
});

test('the CLI is a thin wrapper over the lib: dry-run reports, --apply rewrites, both as a real process', async (t) => {
  const { spawnSync } = require('node:child_process');
  const fx = seedCappedSessions(t, ['tk-cli']);
  fx.pdb.exec('ALTER TABLE conversation_session_generation_v2 DROP COLUMN history_lifetime_id');
  fx.pdb.prepare("UPDATE settings SET value='43' WHERE key='schema_version'").run();
  const generationBefore = generationRow(fx.pdb, 'tk-cli');
  const cursorBefore = fx.pdb.prepare('SELECT * FROM conversation_ingest_cursor_v2').all();
  const outboxBefore = fx.pdb.prepare('SELECT * FROM conversation_projection_outbox_v2').all();
  fx.pdb.pragma('wal_checkpoint(TRUNCATE)');
  const cli = path.join(__dirname, '..', 'bin', 'conversation-summary-backfill.js');
  const run = (...flags) => spawnSync(process.execPath, [cli, '--db', fx.pdb.name, ...flags], { encoding: 'utf8', env: { ...process.env, CTM_CONVERSATION_V2_TRANSCRIPT_INGEST: '1' } });
  const dry = run();
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /would-rewrite=1/);
  assert.equal(fx.textOf('tk-cli').text.length, 8192, 'dry-run writes nothing');
  assert.equal(fx.pdb.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().some(row => row.name === 'history_lifetime_id'), false);
  assert.deepEqual(generationRow(fx.pdb, 'tk-cli'), generationBefore);
  assert.deepEqual(fx.pdb.prepare('SELECT * FROM conversation_ingest_cursor_v2').all(), cursorBefore);
  assert.deepEqual(fx.pdb.prepare('SELECT * FROM conversation_projection_outbox_v2').all(), outboxBefore);
  const applied = run('--apply', '--force');
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /rewritten=1/);
  assert.equal(fx.textOf('tk-cli').text, fx.longs['tk-cli']);
  assert.match(generationRow(fx.pdb, 'tk-cli').history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.equal(generationRow(fx.pdb, 'tk-cli').generation, generationBefore.generation + 1, 'the actual text correction bumps ordering generation');
  assert.equal(fx.pdb.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '43');
});

test('real reingest CLI repairs an old capped row on native v43 schema while dry-run preserves source state', t => {
  const { spawnSync } = require('node:child_process');
  const fx = seedCappedSessions(t, ['tk-reingest-cli']);
  fx.pdb.exec('ALTER TABLE conversation_session_generation_v2 DROP COLUMN history_lifetime_id');
  fx.pdb.prepare("UPDATE settings SET value='43' WHERE key='schema_version'").run();
  const generationBefore = generationRow(fx.pdb, 'tk-reingest-cli');
  const cursorBefore = fx.pdb.prepare('SELECT * FROM conversation_ingest_cursor_v2').all();
  const textBefore = fx.pdb.prepare('SELECT * FROM conversation_text_items_v2').all();
  const outboxBefore = fx.pdb.prepare('SELECT * FROM conversation_projection_outbox_v2').all();
  fx.pdb.pragma('wal_checkpoint(TRUNCATE)');
  const cli = path.join(__dirname, '..', 'bin', 'conversation-reingest.js');
  const run = (...flags) => spawnSync(process.execPath, [cli, '--db', fx.pdb.name, '--session', 'tk-reingest-cli', ...flags],
    { encoding: 'utf8', env: { ...process.env, CTM_CONVERSATION_V2_TRANSCRIPT_INGEST: '1' } });
  const dry = run('--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /DRY-RUN/);
  assert.equal(fx.pdb.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().some(row => row.name === 'history_lifetime_id'), false);
  assert.deepEqual(generationRow(fx.pdb, 'tk-reingest-cli'), generationBefore);
  assert.deepEqual(fx.pdb.prepare('SELECT * FROM conversation_ingest_cursor_v2').all(), cursorBefore);
  assert.deepEqual(fx.pdb.prepare('SELECT * FROM conversation_text_items_v2').all(), textBefore);
  assert.deepEqual(fx.pdb.prepare('SELECT * FROM conversation_projection_outbox_v2').all(), outboxBefore);
  fx.pdb.exec(`CREATE TRIGGER fixture_lifetime_backfill_failure
    BEFORE UPDATE ON conversation_session_generation_v2 BEGIN
      SELECT RAISE(ABORT, 'injected native reingest schema preparation failure');
    END;`);
  const failedPreparation = run('--force');
  assert.equal(failedPreparation.status, 1);
  assert.match(failedPreparation.stderr, /injected native reingest schema preparation failure/);
  assert.equal(fx.pdb.prepare('PRAGMA table_info(conversation_session_generation_v2)').all().some(row => row.name === 'history_lifetime_id'), false);
  assert.deepEqual(generationRow(fx.pdb, 'tk-reingest-cli'), generationBefore);
  assert.deepEqual(fx.pdb.prepare('SELECT * FROM conversation_ingest_cursor_v2').all(), cursorBefore, 'schema preparation failure precedes destructive cursor clearing');
  assert.deepEqual(fx.pdb.prepare('SELECT * FROM conversation_text_items_v2').all(), textBefore);
  assert.deepEqual(fx.pdb.prepare('SELECT * FROM conversation_projection_outbox_v2').all(), outboxBefore);
  fx.pdb.exec('DROP TRIGGER fixture_lifetime_backfill_failure');
  const applied = run('--force');
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /cleared 1 v2 ingest cursor/);
  assert.match(applied.stdout, /ingested /);
  assert.equal(fx.textOf('tk-reingest-cli').text, fx.longs['tk-reingest-cli'], 'the source was actually reingested and corrected');
  assert.match(generationRow(fx.pdb, 'tk-reingest-cli').history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.equal(generationRow(fx.pdb, 'tk-reingest-cli').generation, generationBefore.generation + 1);
  assert.equal(fx.pdb.prepare("SELECT value FROM settings WHERE key='schema_version'").get().value, '43');
  assert.equal(fx.pdb.prepare('SELECT byte_offset,source_size FROM conversation_ingest_cursor_v2').get().byte_offset,
    fs.statSync(path.join(fx.dir, 'tk-reingest-cli.jsonl')).size);
});

test('tick: a commit that rejects once does not advance the cursor and the next tick repairs the session', async (t) => {
  const fx = seedCappedSessions(t, ['tk-r1']);
  const realCommit = fx.io.commit;
  let failNext = true;
  fx.io.commit = (r) => { if (failNext) { failNext = false; throw new Error('worker degraded'); } return realCommit(r); };
  const first = await backfillLib.runSummaryBackfillTick(fx.io, { log: () => {} });
  assert.equal(first.sessions, 0);
  assert.equal(first._done, undefined);
  assert.equal(fx.setting(backfillLib.CURSOR_KEY), '', 'cursor not advanced');
  assert.deepEqual(fx.setting(backfillLib.ATTEMPT_KEY), { sessionId: 'tk-r1', count: 1 });
  assert.equal(fx.textOf('tk-r1').text.length, 8192);
  const second = await backfillLib.runSummaryBackfillTick(fx.io, { log: () => {} });
  assert.equal(second._done, true);
  assert.equal(fx.textOf('tk-r1').text, fx.longs['tk-r1']);
  assert.equal(fx.setting(backfillLib.ATTEMPT_KEY), '', 'attempt record cleared on success');
});

test('tick: a session failing three times is skipped and the sweep still reaches done', async (t) => {
  const fx = seedCappedSessions(t, ['tk-x1', 'tk-x2']);
  const realCommit = fx.io.commit;
  fx.io.commit = (r) => { if (r.sessionId === 'tk-x1') throw new Error('boom'); return realCommit(r); };
  const logs = [];
  const log = (l) => logs.push(l);
  const t1 = await backfillLib.runSummaryBackfillTick(fx.io, { log });
  const t2 = await backfillLib.runSummaryBackfillTick(fx.io, { log });
  assert.equal(t1.sessions + t2.sessions, 0, 'two failed attempts advance nothing');
  const t3 = await backfillLib.runSummaryBackfillTick(fx.io, { log });
  assert.equal(t3.failed, 1);
  assert.equal(t3._done, true);
  assert.equal(fx.status(), 'done');
  assert.equal(fx.setting(backfillLib.ATTEMPT_KEY), '');
  assert.equal(fx.textOf('tk-x1').text.length, 8192, 'the abandoned session stays as it was');
  assert.equal(fx.textOf('tk-x2').text, fx.longs['tk-x2']);
  assert.ok(logs.some((l) => l.includes('skipped after 3')));
  const lastRun = fx.setting(backfillLib.LAST_RUN_KEY);
  assert.equal(lastRun.total.failed, 1);
  assert.equal(lastRun.total.sessions, 2, 'cumulative totals across ticks');
});

test('commit: an ingest cursor advanced between plan and commit is NOT rewound', async (t) => {
  const fx = seedCappedSessions(t, ['tk-cur']);
  const realCommit = fx.io.commit;
  fx.io.commit = (r) => {
    // the live ingest moves on while the plan streams the transcript
    fx.pdb.prepare("UPDATE conversation_ingest_cursor_v2 SET byte_offset=byte_offset+5000, source_size=source_size+5000 WHERE source_id='claude:tk-cur'").run();
    return realCommit(r);
  };
  const advanced = () => fx.pdb.prepare("SELECT byte_offset,source_size FROM conversation_ingest_cursor_v2 WHERE source_id='claude:tk-cur'").get();
  const planned = advanced();
  await backfillLib.runSummaryBackfillTick(fx.io, { log: () => {} });
  assert.equal(fx.textOf('tk-cur').text, fx.longs['tk-cur'], 'repaired');
  assert.equal(advanced().byte_offset, planned.byte_offset + 5000);
  assert.equal(advanced().source_size, planned.source_size + 5000);
});

test('commit: a row changed between plan and commit is not overwritten', async (t) => {
  const fx = seedCappedSessions(t, ['tk-chg']);
  const realCommit = fx.io.commit;
  fx.io.commit = (r) => {
    fx.pdb.prepare("UPDATE conversation_text_items_v2 SET text=? WHERE session_id='tk-chg' AND kind='assistant_context_summary'").run('re-ingested newer text'); // fixture-only raw write on a temp db
    return realCommit(r);
  };
  const result = await backfillLib.runSummaryBackfillTick(fx.io, { log: () => {} });
  assert.equal(result.dropped, 1);
  assert.equal(result.rewritten, 0);
  assert.equal(fx.textOf('tk-chg').text, 're-ingested newer text');
});

test('tick through the REAL db-owner worker: plan read, repair commit and settings writes cross the worker boundary intact', async (t) => {
  const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
  const fx = seedCappedSessions(t, ['tk-w1', 'tk-w2'], { withFile: (id) => id !== 'tk-w2' });
  fx.pdb.pragma('wal_checkpoint(TRUNCATE)');
  const worker = createDbOwnerWorkerClient({ dbPath: fx.pdb.name });
  t.after(async () => { try { await worker.close(); } catch { /* expected: best-effort teardown after the assertions */ } });
  // Same op names and payload shapes as runConversationSummaryBackfillOnDbOwner in server.js
  // (backfillLib.createWorkerIo over an op dispatcher), same background options.
  const io = backfillLib.createWorkerIo((name, payload) => worker.request(name, payload, { priority: 'low', requestClass: 'background' }));
  const plan = await io.readPlan({ maxSessions: 2 });
  assert.equal(plan.status, 'pending');
  assert.deepEqual(plan.sessions.map((s) => s.sessionId), ['tk-w1', 'tk-w2']);
  assert.equal(plan.sessions[0].rows[0].text.length, 8192, 'rows survive the clone');
  assert.ok(plan.sessions[0].files[0].endsWith('tk-w1.jsonl'));
  assert.equal(plan.sessions[0].cursor, undefined, 'no ingest cursor is carried in the plan');
  const result = await backfillLib.runSummaryBackfillTick(io, { log: () => {} });
  assert.equal(result._done, true);
  assert.equal(result.rewritten, 1);
  assert.equal(result.marked, 1, 'the session whose transcript is gone is marked');
  assert.equal(fx.textOf('tk-w1').text, fx.longs['tk-w1'], 'repaired by the worker, visible on the other handle');
  assert.equal(fx.textOf('tk-w2').text, fx.longs['tk-w2'].slice(0, 8192) + COMPACT_SUMMARY_TRUNCATION_MARKER);
  assert.equal(fx.setting(backfillLib.STATUS_KEY), 'done');
  assert.equal((await io.readPlan({})).status, 'done', 'the settings round-trip through the worker');
  assert.equal(fx.setting(backfillLib.LAST_RUN_KEY).total.rewritten, 1);
});

test('tick: a stored row whose stable key differs from the fresh-derived key is repaired by the timestamp / prefix match', async (t) => {
  const fx = seedCappedSessions(t, ['tk-key'], { legacyKey: true });
  assert.equal(fx.cappedOf('tk-key').text.length, 8192);
  const result = await backfillLib.runSummaryBackfillTick(fx.io, { log: () => {} });
  assert.equal(result.rewritten, 1);
  assert.equal(fx.cappedOf('tk-key').text, fx.longs['tk-key']);
});
}

{
// The summary backfill matches on the WHOLE stored text and detects the legacy
// 8,192 cap in UTF-16 units (the unit capText cut at), not SQL code points.
const { findCappedSummaries, matchDerived } = require('../bin/conversation-summary-backfill');
const FixDatabase = require('better-sqlite3');

test('a re-derived summary must START WITH the whole stored text, not just its first 512 characters', () => {
  const shared = 'S'.repeat(600); // two different summaries sharing a long opening
  const stored = `${shared}${'a'.repeat(7592)}`;
  const row = { stable_key: 'gone-key', text: stored, provider_message_digest: '', created_at_ms: 5 };
  const lookalike = { stableKey: 'k1', text: `${shared}${'b'.repeat(9000)}`, createdAtMs: 5, providerMessageId: 'x' };
  const genuine = { stableKey: 'k2', text: `${stored}${'c'.repeat(9000)}`, createdAtMs: 9, providerMessageId: 'y' };
  assert.equal(matchDerived(row, new Map([['k1', lookalike]])), null, 'shares 512 chars but not the whole text');
  assert.equal(matchDerived(row, new Map([['k1', lookalike], ['k2', genuine]])), genuine);
});

test('legacy-cap detection counts UTF-16 units, so a capped summary containing astral characters is found', () => {
  const db = new FixDatabase(':memory:');
  try {
    db.exec(`
      CREATE TABLE conversation_text_items_v2 (stable_key TEXT, session_id TEXT, turn_id TEXT, kind TEXT, text TEXT,
        provenance TEXT, provider TEXT, model TEXT, source_event_digest TEXT, provider_message_digest TEXT, created_at_ms INTEGER);
      CREATE TABLE conversation_item_placement_v2 (session_id TEXT, stable_key TEXT, position_key TEXT);
    `);
    const add = (key, text) => {
      db.prepare("INSERT INTO conversation_text_items_v2 VALUES (?, 's', 't', 'assistant_context_summary', ?, '', 'claude', '', '', '', 1)").run(key, text);
      db.prepare("INSERT INTO conversation_item_placement_v2 VALUES ('s', ?, ?)").run(key, `p-${key}`);
    };
    const astral = '\u{1F600}'; // 2 UTF-16 units, 1 code point
    const capped = `${astral.repeat(100)}${'y'.repeat(8192 - 200)}`; // 8192 units, 7992 code points
    assert.equal(capped.length, 8192);
    add('astral', capped);
    add('plain', 'y'.repeat(8192));
    add('short', 'y'.repeat(8000));
    add('marked', `${'y'.repeat(8192 - 12)}[…truncated]`);
    const found = findCappedSummaries(db, '').map((r) => r.stable_key).sort();
    assert.deepEqual(found, ['astral', 'plain']);
  } finally {
    db.close();
  }
});
}

// --- Prompt purge → change feed --------

const { migrateToV36 } = require('../lib/migrations/v36-conversation-projection-deletes');
const { readConversationChanges } = require('../lib/conversation-change-feed');
const { purgeConversationV2 } = require('../lib/prompt-purge-v2');

test('purge retains an existing lifetime and staged-only purge births a missing row lifetime', t => {
  const f = fixture();
  t.after(() => f.close());
  const eventKey = 'lifetime-purge-event';
  commitConversationBatchV2(f.db, { items: [item({ sourceEventKey: eventKey })], cursor: cursor(), nowMs: 1000 });
  const before = generationRow(f.db);
  assert.match(before.history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.equal(f.db.transaction(() => purgeConversationV2(f.db, 'session-1', [], [eventKey], 1003))(), 3);
  assert.equal(generationRow(f.db).history_lifetime_id, before.history_lifetime_id);
  assert.equal(generationRow(f.db).generation, before.generation + 1);
  assert.equal(generationRow(f.db).parser_version, before.parser_version);
  assert.equal(readConversationItemsV2(f.db, { sessionId: 'session-1' }).length, 0);
  for (const table of ['conversation_text_items_v2', 'conversation_item_placement_v2', 'conversation_projection_outbox_v2']) {
    assert.equal(f.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE session_id=?`).get('session-1').n, 0);
  }
  const cutover = require('../lib/memda-history-cutover-v2');
  const base = { sessionId: 'staged-lifetime', sourceId: 'memda:staged-lifetime', owner: 'lifetime-fixture-owner' };
  cutover.acquireMemdaHistoryMigrationLease(f.db, { ...base, nowMs: 1000, ttlMs: 10000 });
  const started = cutover.beginMemdaHistoryImportGeneration(f.db, { ...base, nowMs: 1001,
    sourceFingerprint: 'stage-fingerprint', sourceSize: 1, parserVersion: 2 });
  cutover.stageMemdaHistoryImportBatch(f.db, { ...base, nowMs: 1002, importGeneration: started.importGeneration,
    sourceFingerprint: 'stage-fingerprint', sourceSize: 1, byteOffset: 1, parserVersion: 2,
    items: [item({ sessionId: base.sessionId, stableKey: 'stage-key', provider: 'memda', sourceEventKey: eventKey })] });
  assert.equal(generationRow(f.db, base.sessionId), undefined);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM conversation_import_stage_v2 WHERE session_id=?').get(base.sessionId).n, 1);
  assert.equal(f.db.transaction(() => purgeConversationV2(f.db, base.sessionId, [], [eventKey], 1003))(), 1);
  const born = generationRow(f.db, base.sessionId);
  assert.equal(born.generation, 2);
  assert.match(born.history_lifetime_id, /^[0-9a-f]{32}$/);
  assert.notEqual(born.history_lifetime_id, before.history_lifetime_id);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM conversation_import_stage_v2 WHERE session_id=?').get(base.sessionId).n, 0);
});

test('purging one prompt logs one delete row per purged stable key and the feed lists it', (t) => {
  const f = fixture();
  t.after(() => f.close());
  migrateToV36({ getDb: () => f.db, setSchemaVersion: () => {} });

  commitConversationBatchV2(f.db, {
    items: [
      item({ stableKey: 'p-user', kind: 'user_prompt', providerMessageId: 'm-1', positionKey: '000001' }),
      item({ stableKey: 'p-final', kind: 'assistant_final', providerMessageId: 'm-2', positionKey: '000002' }),
    ],
    cursor: cursor(),
    nowMs: 1_700_000_000_000,
  });
  assert.equal(f.db.prepare('SELECT COUNT(*) c FROM conversation_projection_deletes_v2').get().c, 0);

  // Purge exactly the user prompt (by provider message id, the purge path's key).
  const deleted = purgeConversationV2(f.db, 'session-1', ['m-1'], [], 1_700_000_500_000);
  assert.ok(deleted > 0, 'the purge removed rows');

  const logRows = f.db.prepare(
    'SELECT session_id, stable_key, published_at_ms FROM conversation_projection_deletes_v2 ORDER BY delete_id',
  ).all();
  assert.equal(logRows.length, 1, 'one delete-log row per purged stable key');
  assert.equal(logRows[0].session_id, 'session-1');
  assert.equal(logRows[0].stable_key, 'p-user');
  assert.equal(logRows[0].published_at_ms, null, 'unpublished: the feed still has to deliver it');

  // The purged key's outbox rows are gone, so the feed's ONLY record of the
  // removal is the delete log — and readConversationChanges surfaces it.
  const page = readConversationChanges(f.db, { afterEventId: 0 });
  assert.equal(page.deletes.length, 1);
  assert.equal(page.deletes[0].session_id, 'session-1');
  assert.equal(page.deletes[0].stable_key, 'p-user');
  assert.equal(page.events.length, 1, 'the surviving assistant_final still streams');
  assert.equal(page.events[0].stable_key, 'p-final');
  assert.equal(page.has_more, false);
  assert.equal(page.next_event_id, page.max_event_id);
});

// A caller owns the native snapshot; this leaf only observes persisted
// identity.  Keep this coverage with the store because its fixtures create the
// actual generation/lifetime rows and a real v36 epoch.
function loadHistoryProofReader() {
  let loaded;
  try {
    // Keep the target literal and narrow: a missing leaf is the intentional RED;
    // syntax or transitive dependency errors must not be mistaken for that state.
    loaded = require('../lib/history-view-proof-reader');
  } catch (error) {
    const target = path.join(__dirname, '../lib/history-view-proof-reader.js');
    const exactLeafAbsent = error?.code === 'MODULE_NOT_FOUND'
      && String(error.message).includes("Cannot find module '../lib/history-view-proof-reader'")
      && !fs.existsSync(target);
    if (!exactLeafAbsent) throw error;
    loaded = null;
  }
  assert.equal(typeof loaded?.readHistoryViewProof, 'function', 'the author export exists');
  return loaded.readHistoryViewProof;
}

function historyProofFixture(t) {
  let dir;
  let db;
  const readers = [];
  // Register before any resource exists. Node's FIFO after hooks would otherwise
  // let a writer/root cleanup win the race against a readonly reader close.
  t.after(() => {
    const errors = [];
    for (const reader of readers.splice(0).reverse()) {
      try { reader.close(); } catch (error) { errors.push(error); }
    }
    try { db?.close(); } catch (error) { errors.push(error); }
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'history proof fixture cleanup failed');
  });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-history-proof-'));
  const dbPath = path.join(dir, 'task-manager.db');
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  ensureConversationStoreV2(db);
  migrateToV36({ getDb: () => db, setSchemaVersion: () => {} });
  commitConversationBatchV2(db, { items: [item()], cursor: cursor(), nowMs: 2_000 });
  return {
    db, dbPath,
    openReader() {
      const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
      readers.push(reader);
      return reader;
    },
  };
}

function proofContext(overrides = {}) {
  return {
    serverBootId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    canonicalSessionId: 'session-1',
    view: 'conversation-v4',
    ...overrides,
  };
}

function inDeferredSnapshot(db, fn) {
  db.exec('BEGIN DEFERRED');
  try { return fn(); } finally { db.exec('ROLLBACK'); }
}

function sqliteMasterInventory(db) {
  return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
}

test('materialized proof reads eight persisted scalars in a caller-owned readonly snapshot', t => {
  const readHistoryViewProof = loadHistoryProofReader();
  const f = historyProofFixture(t);
  const reader = f.openReader();
  const expected = f.db.prepare('SELECT epoch FROM conversation_store_epoch_v2 WHERE id=1').get().epoch;
  const generation = f.db.prepare('SELECT history_lifetime_id, CAST(generation AS TEXT) AS generation FROM conversation_session_generation_v2 WHERE session_id=?').get('session-1');
  let ignoredAccessorRead = false;
  const context = Object.defineProperty(proofContext({ requestedHistoryViewProof: { bad: true } }), 'historyViewProof', {
    get() { ignoredAccessorRead = true; return { bad: true }; }, enumerable: true,
  });
  const result = inDeferredSnapshot(reader, () => readHistoryViewProof(reader, context));
  assert.equal(result.status, 'qualified');
  assert.equal(result.reason, undefined);
  assert.equal(result.proof.population, 'materialized');
  assert.equal(Object.keys(result.proof).length, 8);
  assert.equal(Object.isFrozen(result.proof), true);
  assert.deepEqual(result.proof, {
    version: 1, serverBootId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', storeEpoch: expected,
    canonicalSessionId: 'session-1', view: 'conversation-v4', population: 'materialized',
    historyLifetimeId: generation.history_lifetime_id, orderingRevision: generation.generation,
  });
  assert.equal(ignoredAccessorRead, false, 'unrelated context fields are never traversed');
  const second = inDeferredSnapshot(reader, () => readHistoryViewProof(reader, context));
  assert.notStrictEqual(second, result);
  assert.notStrictEqual(second.proof, result.proof);
  context.canonicalSessionId = 'changed-after-read';
  assert.equal(result.proof.canonicalSessionId, 'session-1');
  for (const revision of [2n, 9007199254740992n, 9007199254740993n, 9223372036854775807n]) {
    f.db.prepare('UPDATE conversation_session_generation_v2 SET generation=? WHERE session_id=?').run(revision, 'session-1');
    for (const view of ['memda-messages-v2', 'conversation-v2', 'conversation-v3', 'conversation-v4']) {
      const vector = inDeferredSnapshot(reader, () => readHistoryViewProof(reader, proofContext({ view })));
      assert.equal(vector.proof.orderingRevision, revision.toString());
      assert.equal(vector.proof.view, view);
    }
  }
  let prepares = 0;
  const noTx = new Proxy(reader, { get(target, key) {
    if (key === 'prepare') return (...args) => { prepares += 1; return target.prepare(...args); };
    return Reflect.get(target, key);
  } });
  assert.throws(() => readHistoryViewProof(noTx, proofContext()), error => error?.code === 'CTM_HISTORY_SNAPSHOT_REQUIRED');
  assert.equal(prepares, 0, 'missing caller transaction must prepare no SQL');
});

test('context capture accepts only own data scalars and never invokes accessors', t => {
  const readHistoryViewProof = loadHistoryProofReader();
  const f = historyProofFixture(t);
  const revoked = Proxy.revocable(proofContext(), {});
  revoked.revoke();
  let requiredAccessorCalls = 0;
  let invalidContextPrepares = 0;
  const noSqlOnInvalidContext = new Proxy(f.db, { get(target, key) {
    if (key === 'prepare') return (...args) => {
      invalidContextPrepares += 1;
      return target.prepare(...args);
    };
    return Reflect.get(target, key);
  } });
  const bad = [
    null, [], Object.create(proofContext()), { ...proofContext(), canonicalSessionId: '  ' },
    { ...proofContext(), view: 3 },
    Object.defineProperty({ ...proofContext() }, 'serverBootId', { get() { requiredAccessorCalls += 1; throw new Error('getter invoked'); } }),
    new Proxy(proofContext(), { getOwnPropertyDescriptor() { throw new Error('proxy descriptor invoked'); } }), revoked.proxy,
  ];
  for (const context of bad) {
    const result = inDeferredSnapshot(f.db, () => readHistoryViewProof(noSqlOnInvalidContext, context));
    assert.deepEqual(result, { status: 'unqualified', proof: null, reason: 'invalid_reader_context' });
  }
  assert.equal(requiredAccessorCalls, 0, 'required context accessors are inspected as descriptors, never invoked');
  assert.equal(invalidContextPrepares, 0, 'invalid reader context is rejected before native SQL preparation');
  assert.deepEqual(inDeferredSnapshot(f.db, () => readHistoryViewProof(f.db, proofContext({ serverBootId: 'not-a-uuid' }))),
    { status: 'unqualified', proof: null, reason: 'invalid_history_view_proof' });
  assert.deepEqual(inDeferredSnapshot(f.db, () => readHistoryViewProof(f.db, proofContext({ view: 'not-a-history-view' }))),
    { status: 'unqualified', proof: null, reason: 'invalid_history_view_proof' });
});

test('missing, transitional, and malformed persisted identity is unqualified without mutations', t => {
  const readHistoryViewProof = loadHistoryProofReader();
  const f = historyProofFixture(t);
  const beforeInventory = sqliteMasterInventory(f.db);
  const read = () => {
    const before = totalChanges(f.db);
    const result = inDeferredSnapshot(f.db, () => readHistoryViewProof(f.db, proofContext()));
    assert.equal(totalChanges(f.db), before, 'a read must not change native total_changes');
    return result;
  };
  const emptySid = 'born-empty-history-proof';
  const emptyCursor = cursor({ sourceId: `memda:${emptySid}`, provider: 'memda', sourceFingerprint: 'born-empty-proof', byteOffset: 0, sourceSize: 0, parserVersion: 2 });
  commitConversationBatchV2(f.db, { items: [], snapshotComplete: true, snapshotSessionId: emptySid, cursor: emptyCursor, nowMs: 2_500 });
  const readEmptyProof = () => inDeferredSnapshot(f.db, () => readHistoryViewProof(f.db, proofContext({ canonicalSessionId: emptySid })));
  const emptyBorn = readEmptyProof();
  assert.equal(emptyBorn.proof.orderingRevision, '2');
  assert.equal(readConversationItemsV2(f.db, { sessionId: emptySid }).length, 0, 'born-empty complete batch has no content');
  f.db.prepare('DELETE FROM conversation_session_generation_v2 WHERE session_id=?').run(emptySid);
  commitConversationBatchV2(f.db, { items: [], snapshotComplete: true, snapshotSessionId: emptySid, cursor: emptyCursor, nowMs: 2_600 });
  const emptyReborn = readEmptyProof();
  assert.equal(emptyReborn.proof.orderingRevision, '2');
  assert.equal(emptyReborn.proof.storeEpoch, emptyBorn.proof.storeEpoch);
  assert.equal(emptyReborn.proof.serverBootId, emptyBorn.proof.serverBootId);
  assert.notEqual(emptyReborn.proof.historyLifetimeId, emptyBorn.proof.historyLifetimeId);
  assert.equal(readConversationItemsV2(f.db, { sessionId: emptySid }).length, 0, 'recreated empty row remains empty');
  const beforeRecreation = read();
  const oldLifetime = generationRow(f.db).history_lifetime_id;
  f.db.prepare('DELETE FROM conversation_session_generation_v2 WHERE session_id=?').run('session-1');
  assert.deepEqual(read(),
    { status: 'unqualified', proof: null, reason: 'history_row_missing' });
  commitConversationBatchV2(f.db, { items: [item({ stableKey: 'reborn-row' })], cursor: cursor({ byteOffset: 200, sourceSize: 200 }), nowMs: 3_000 });
  assert.equal(generationRow(f.db).generation, 2, 'a real replacement row starts at generation two');
  assert.notEqual(generationRow(f.db).history_lifetime_id, oldLifetime, 'row recreation gets a born identity');
  const afterRecreation = read();
  assert.equal(afterRecreation.proof.orderingRevision, beforeRecreation.proof.orderingRevision);
  assert.equal(afterRecreation.proof.storeEpoch, beforeRecreation.proof.storeEpoch);
  assert.equal(afterRecreation.proof.serverBootId, beforeRecreation.proof.serverBootId);
  assert.notEqual(afterRecreation.proof.historyLifetimeId, beforeRecreation.proof.historyLifetimeId,
    'the proof, not a fixture row helper, is the recreation oracle');
  f.db.prepare("UPDATE conversation_session_generation_v2 SET history_lifetime_id='' WHERE session_id=?").run('session-1');
  assert.deepEqual(read(),
    { status: 'unqualified', proof: null, reason: 'invalid_history_view_proof' });
  f.db.prepare('UPDATE conversation_session_generation_v2 SET history_lifetime_id=? WHERE session_id=?').run(afterRecreation.proof.historyLifetimeId, 'session-1');
  f.db.prepare('DELETE FROM conversation_store_epoch_v2 WHERE id=1').run();
  assert.deepEqual(read(),
    { status: 'unqualified', proof: null, reason: 'store_epoch_missing' });
  f.db.prepare("INSERT INTO conversation_store_epoch_v2(id, epoch) VALUES(1, 'bad')").run();
  assert.deepEqual(read(),
    { status: 'unqualified', proof: null, reason: 'invalid_history_view_proof' });
  assert.deepEqual(sqliteMasterInventory(f.db), beforeInventory);
  const oldV36 = historyProofFixture(t);
  oldV36.db.exec('DROP TABLE conversation_store_epoch_v2');
  const oldV36Inventory = sqliteMasterInventory(oldV36.db);
  const oldV36Changes = totalChanges(oldV36.db);
  assert.deepEqual(inDeferredSnapshot(oldV36.db, () => readHistoryViewProof(oldV36.db, proofContext())),
    { status: 'unqualified', proof: null, reason: 'history_schema_unavailable' });
  assert.equal(totalChanges(oldV36.db), oldV36Changes);
  assert.deepEqual(sqliteMasterInventory(oldV36.db), oldV36Inventory);
  const oldV44 = historyProofFixture(t);
  oldV44.db.exec('ALTER TABLE conversation_session_generation_v2 DROP COLUMN history_lifetime_id');
  const oldV44Inventory = sqliteMasterInventory(oldV44.db);
  const oldV44Changes = totalChanges(oldV44.db);
  assert.deepEqual(inDeferredSnapshot(oldV44.db, () => readHistoryViewProof(oldV44.db, proofContext())),
    { status: 'unqualified', proof: null, reason: 'history_schema_unavailable' });
  assert.equal(totalChanges(oldV44.db), oldV44Changes);
  assert.deepEqual(sqliteMasterInventory(oldV44.db), oldV44Inventory);
});

test('a WAL snapshot holds the original proof while a fresh reader observes a committed generation advance', t => {
  const readHistoryViewProof = loadHistoryProofReader();
  const f = historyProofFixture(t);
  const reader = f.openReader();
  const persistedBefore = f.db.prepare(
    'SELECT epoch, (SELECT history_lifetime_id FROM conversation_session_generation_v2 WHERE session_id=?) AS history_lifetime_id, (SELECT CAST(generation AS TEXT) FROM conversation_session_generation_v2 WHERE session_id=?) AS ordering_revision FROM conversation_store_epoch_v2 WHERE id=1',
  ).get('session-1', 'session-1');
  const context = proofContext();
  let interleaved = false;
  const observed = new Proxy(reader, { get(target, key) {
    if (key !== 'prepare') return Reflect.get(target, key);
    return (sql) => {
      const statement = target.prepare(sql);
      if (!/SELECT epoch FROM conversation_store_epoch_v2/.test(sql)) return statement;
      return { get(...args) {
        const row = statement.get(...args);
        if (!interleaved) {
          interleaved = true;
          context.serverBootId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
          context.canonicalSessionId = 'changed-after-capture';
          context.view = 'conversation-v2';
          commitConversationBatchV2(f.db, { items: [item({ text: 'corrected prompt', stableKey: 'stable-1' })], cursor: cursor({ byteOffset: 200, sourceSize: 200 }), nowMs: 4_000 });
        }
        return row;
      } };
    };
  } });
  reader.exec('BEGIN DEFERRED');
  try {
    const old = readHistoryViewProof(observed, context);
    const oldContent = readConversationItemsV2(reader, { sessionId: 'session-1' });
    assert.equal(interleaved, true);
    assert.equal(reader.inTransaction, true, 'the getter leaves the caller transaction open');
    assert.equal(old.proof.serverBootId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    assert.equal(old.proof.canonicalSessionId, 'session-1');
    assert.equal(old.proof.view, 'conversation-v4');
    assert.equal(old.proof.storeEpoch, persistedBefore.epoch);
    assert.equal(old.proof.historyLifetimeId, persistedBefore.history_lifetime_id);
    assert.equal(old.proof.orderingRevision, '2');
    assert.equal(oldContent[0].text, 'Inspect the database.');
  } finally { reader.exec('ROLLBACK'); }
  const fresh = f.openReader();
  const changed = inDeferredSnapshot(fresh, () => readHistoryViewProof(fresh, proofContext()));
  assert.equal(changed.status, 'qualified');
  assert.equal(changed.proof.storeEpoch, persistedBefore.epoch);
  assert.equal(changed.proof.historyLifetimeId, persistedBefore.history_lifetime_id);
  assert.equal(changed.proof.orderingRevision, '3');
  assert.equal(inDeferredSnapshot(fresh, () => readConversationItemsV2(fresh, { sessionId: 'session-1' })[0].text), 'corrected prompt');
});

test('missing schema is classified, while non-schema SQLite errors propagate unchanged', t => {
  const readHistoryViewProof = loadHistoryProofReader();
  const f = historyProofFixture(t);
  f.db.exec('DROP TABLE conversation_store_epoch_v2');
  assert.deepEqual(inDeferredSnapshot(f.db, () => readHistoryViewProof(f.db, proofContext())),
    { status: 'unqualified', proof: null, reason: 'history_schema_unavailable' });
  for (const error of [
    Object.assign(new Error('database is busy'), { code: 'SQLITE_BUSY' }),
    Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' }),
    Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' }),
    new Error('unexpected prepare failure'),
  ]) {
    const proxy = new Proxy(f.db, { get(target, key) {
      if (key !== 'prepare') return Reflect.get(target, key);
      return () => { throw error; };
    } });
    f.db.exec('BEGIN DEFERRED');
    try {
      assert.throws(() => readHistoryViewProof(proxy, proofContext()), caught => caught === error);
      assert.equal(f.db.inTransaction, true, 'propagated read errors never close the caller transaction');
    } finally { f.db.exec('ROLLBACK'); }
  }
});
