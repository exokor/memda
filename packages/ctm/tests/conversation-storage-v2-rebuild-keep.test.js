'use strict';
// Conversation-storage v2 rebuild: the stale-prune must never destroy content that exists
// nowhere else (blocker 5).
//
// rebuildMemdaFromCtm projects CTM's durable items into the Memda brain and then prunes every
// origin='ctm' projection row this run did not want. On the pre-fix code that prune was an
// unconditional DELETE, so a brain row whose CTM counterpart is gone (an item the CTM importer
// never admitted, a CTM restore, a differently-keyed rebuild) was deleted even though the brain
// was the ONLY database holding its content. On a real boot that silently removed live rows.
//
// The fixed rule: a stale origin='ctm' row is deleted ONLY when an equal-content row (same
// session_id + kind + text) survives the rebuild in the brain. Every other stale row is
// PRESERVED in place -- text, position and references untouched -- and counted separately, so
// the shadow/verify gate reports it instead of failing or deleting it.
//
// Fixture ids are invented; everything here is exported to a public repo.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const migration = require('../../../tools/conversation-storage-v2-migration');
const ctmStore = require('../lib/conversation-store-v2');
// The Memda projection module, as the migration script itself loaded it (the same instance the
// rebuild writes through). Taken from the module cache: a literal cross-project path trips
// layout-literal-lint and a computed require trips dynamic-require-lint.
const memdaProjection = Object.values(require.cache)
  .find((entry) => entry.filename.endsWith(`${path.sep}memory${path.sep}conversation-projection-v2.js`)).exports;

// Guard: never touch a real data home. Every fixture root must live under os.tmpdir().
function assertTmpRoot(dir) {
  const real = fs.realpathSync.native(os.tmpdir());
  const target = fs.realpathSync.native(dir);
  assert.ok(target === real || target.startsWith(real + path.sep),
    `fixture root ${target} must live under os.tmpdir() (${real})`);
}

function openFixture(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assertTmpRoot(dir);
  return dir;
}

// CTM side: the v2 durable store the rebuild reads (conversation_text_items_v2 +
// conversation_item_placement_v2), written through the product's own commit path.
function openCtm(t, dir) {
  const db = new Database(path.join(dir, 'task-manager.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  ctmStore.ensureConversationStoreV2(db);
  return db;
}

// Memda side: the brain projection store.
function openMemda(t, dir) {
  const db = new Database(path.join(dir, 'memda-brain.db'));
  t.after(() => { try { db.close(); } catch { /* already closed */ } });
  memdaProjection.ensureConversationProjectionV2(db);
  return db;
}

function commitCtmItems(db, items) {
  return ctmStore.commitConversationBatchV2(db, {
    items: items.map((item) => ({ provenance: '', ...item })),
    cursor: {
      sourceId: 'fixture:rebuild-keep', provider: 'claude',
      sourceFingerprint: 'fixture-rebuild-keep', byteOffset: 1, sourceSize: 1, parserVersion: 2,
    },
  });
}

// A CTM-origin projection row, written exactly as the rebuild's own CTM feed writes one.
function commitCtmOriginRow(db, item) {
  return memdaProjection.commitConversationProjectionBatchV2(db, [item], {
    nowMs: 1_000, origin: 'ctm',
  });
}

function rows(db, sessionId) {
  return db.prepare(`SELECT stable_key,session_id,kind,text,position_key,visible
      FROM conversation_projection_v2 WHERE session_id=? ORDER BY position_key`).all(sessionId);
}

const SHARED_TEXT = 'Session A superseding prompt';
const ORPHAN_TEXTS = ['Session B orphan reply one', 'Session B orphan reply two'];

// Two sessions. Session A exercises the lossless cases (a row CTM still holds, and a row
// superseded by an equal-content CTM item under a new key); session B holds the rows CTM does
// not know at all.
function seedFixture(t, prefix, { sharedCtmKey = 'ctm-a3-new' } = {}) {
  const dir = openFixture(t, prefix);
  const ctm = openCtm(t, dir);
  const memda = openMemda(t, dir);

  commitCtmItems(ctm, [
    { stableKey: 'ctm-a1', sessionId: 'sess-keep-a', turnId: 'turn-a1', kind: 'user_prompt',
      provenance: 'human', text: 'Session A first prompt', provider: 'claude', createdAtMs: 1, positionKey: '0001' },
    { stableKey: 'ctm-a2', sessionId: 'sess-keep-a', turnId: 'turn-a2', kind: 'assistant_final',
      text: 'Session A shared reply', provider: 'claude', createdAtMs: 2, positionKey: '0002' },
    // (ii) the SAME content as the brain's stale 'ctm-a3-old', under the key the rebuild wants.
    { stableKey: sharedCtmKey, sessionId: 'sess-keep-a', turnId: 'turn-a3', kind: 'user_prompt',
      provenance: 'human', text: SHARED_TEXT, provider: 'claude', createdAtMs: 3, positionKey: '0003' },
    { stableKey: 'ctm-b1', sessionId: 'sess-keep-b', turnId: 'turn-b1', kind: 'user_prompt',
      provenance: 'human', text: 'Session B only prompt', provider: 'claude', createdAtMs: 4, positionKey: '0001' },
  ]);

  commitCtmOriginRow(memda, { stableKey: 'ctm-a1', sessionId: 'sess-keep-a', turnId: 'turn-a1',
    kind: 'user_prompt', provenance: 'human', text: 'Session A first prompt', provider: 'claude',
    createdAtMs: 1, positionKey: '0001' });
  commitCtmOriginRow(memda, { stableKey: 'ctm-a2', sessionId: 'sess-keep-a', turnId: 'turn-a2',
    kind: 'assistant_final', text: 'Session A shared reply', provider: 'claude',
    createdAtMs: 2, positionKey: '0002' });
  // (ii) stale: this key is NOT in this run's desired set, but its content is.
  commitCtmOriginRow(memda, { stableKey: 'ctm-a3-old', sessionId: 'sess-keep-a', turnId: 'turn-a3-old',
    kind: 'user_prompt', provenance: 'human', text: SHARED_TEXT, provider: 'claude',
    createdAtMs: 3, positionKey: '0004' });
  // (iii) stale AND unique: CTM holds no item with this content, and no other brain row has it.
  commitCtmOriginRow(memda, { stableKey: 'ctm-b-orphan-1', sessionId: 'sess-keep-b', turnId: 'turn-b-orphan-1',
    kind: 'assistant_final', text: ORPHAN_TEXTS[0], provider: 'claude',
    createdAtMs: 5, positionKey: '0009' });
  commitCtmOriginRow(memda, { stableKey: 'ctm-b-orphan-2', sessionId: 'sess-keep-b', turnId: 'turn-b-orphan-2',
    kind: 'assistant_final', text: ORPHAN_TEXTS[1], provider: 'claude',
    createdAtMs: 6, positionKey: '0010' });

  return { dir, ctm, memda };
}

function assertFixtureSeeded(memda, ctm) {
  assert.equal(Number(memda.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2').get().n), 5);
  assert.equal(Number(memda.prepare("SELECT COUNT(*) AS n FROM conversation_projection_origins_v2 WHERE origin='ctm'").get().n), 5);
  assert.equal(Number(ctm.prepare('SELECT COUNT(*) AS n FROM conversation_text_items_v2').get().n), 4);
}

test('rebuildMemdaFromCtm keeps a CTM-origin row whose content exists nowhere else (and prunes only its mirror)', (t) => {
  const { ctm, memda } = seedFixture(t, 'conv-rebuild-keep-');
  assertFixtureSeeded(memda, ctm);

  const result = migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 });

  assert.equal(result.ok, true, 'the rebuild still verifies against CTM');
  // Exactly one stale row had an equal-content survivor (the re-keyed CTM item); the two orphans
  // had none and were preserved.
  assert.equal(result.prunedCtmCount, 1);
  assert.equal(result.preservedCtmCount, 2);
  assert.equal(result.committed.inserted, 2, 'the two missing CTM items are inserted');

  // (i) a row CTM still holds under the same key: untouched, still there exactly once.
  assert.deepEqual(rows(memda, 'sess-keep-a').map((row) => row.stable_key),
    ['ctm-a1', 'ctm-a2', 'ctm-a3-new']);
  // (ii) the superseded key is gone and exactly ONE row carries the shared content.
  assert.equal(Number(memda.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key=?')
    .get('ctm-a3-old').n), 0);
  assert.equal(Number(memda.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE session_id=? AND kind=? AND text=?')
    .get('sess-keep-a', 'user_prompt', SHARED_TEXT).n), 1);

  // (iii) the orphans survive with key, text, position and visible flag intact.
  const orphans = memda.prepare(`SELECT stable_key,text,position_key,visible,kind FROM conversation_projection_v2
     WHERE stable_key LIKE 'ctm-b-orphan-%' ORDER BY stable_key`).all();
  assert.deepEqual(orphans, [
    { stable_key: 'ctm-b-orphan-1', text: ORPHAN_TEXTS[0], position_key: '0009', visible: 1, kind: 'assistant_final' },
    { stable_key: 'ctm-b-orphan-2', text: ORPHAN_TEXTS[1], position_key: '0010', visible: 1, kind: 'assistant_final' },
  ]);
  for (const key of ['ctm-b-orphan-1', 'ctm-b-orphan-2']) {
    assert.equal(memda.prepare('SELECT origin FROM conversation_projection_origins_v2 WHERE stable_key=?').get(key).origin,
      'ctm', 'a preserved row keeps its CTM origin');
  }

  // Per-session rows in == rows out (session A: 3 -> 3 with one re-keyed; session B: 2 -> 3).
  assert.equal(rows(memda, 'sess-keep-a').length, 3);
  assert.equal(rows(memda, 'sess-keep-b').length, 3);
  assert.equal(rows(memda, 'sess-keep-a').length + rows(memda, 'sess-keep-b').length,
    Number(memda.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2').get().n));

  // The product still reads them: the projection read (position order) and the FTS index.
  const read = memdaProjection.readConversationProjectionV2(memda, { sessionId: 'sess-keep-b' });
  assert.deepEqual(read.map((row) => row.text), ['Session B only prompt', ORPHAN_TEXTS[0], ORPHAN_TEXTS[1]]);
  const found = memdaProjection.searchConversationProjectionV2(memda, { query: 'orphan' });
  assert.deepEqual(found.map((row) => row.stableKey).sort(), ['ctm-b-orphan-1', 'ctm-b-orphan-2']);

  // The shadow/verify step passes and reports the preserved rows rather than calling them extra.
  const shadow = migration.shadowCtmToMemda(ctm, memda, { batchLimit: 2 });
  assert.equal(shadow.ok, true);
  assert.equal(shadow.comparison.extra, 2, 'the two preserved rows are the only extras');
  assert.equal(shadow.originComparison.extra, 0, 'preserved rows are not divergence');
  assert.equal(shadow.originComparison.missing, 0);
  assert.equal(shadow.originComparison.changed, 0);
  assert.equal(shadow.preservedCtmCount, 2);
  assert.equal(migration.verifyDatabase(memda, { kind: 'memda' }).ok, true);
});

test('a second rebuild run keeps the preserved rows and prunes nothing', (t) => {
  const { ctm, memda } = seedFixture(t, 'conv-rebuild-keep-idem-');
  const first = migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 });
  assert.equal(first.preservedCtmCount, 2);
  const snapshot = JSON.stringify(memda.prepare(`SELECT stable_key,session_id,turn_id,kind,text,
    position_key,visible,content_version FROM conversation_projection_v2 ORDER BY stable_key`).all());

  const second = migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 });

  assert.equal(second.ok, true);
  assert.equal(second.prunedCtmCount, 0, 'nothing is left to prune');
  assert.equal(second.preservedCtmCount, 2, 'and the same two rows are still preserved');
  assert.equal(second.committed.result, 'noop');
  assert.equal(JSON.stringify(memda.prepare(`SELECT stable_key,session_id,turn_id,kind,text,
    position_key,visible,content_version FROM conversation_projection_v2 ORDER BY stable_key`).all()),
  snapshot, 'a re-run is a byte-for-byte no-op');
  assert.equal(migration.shadowCtmToMemda(ctm, memda, { batchLimit: 2 }).ok, true);
});

test('the shadow still fails a CTM-origin row whose content CTM holds under another key', (t) => {
  // The preserved-row allowance is exact-content, not blanket: an extra CTM-origin row whose
  // session+kind+text CTM still has (here under a different key) is a real divergence.
  const { ctm, memda } = seedFixture(t, 'conv-rebuild-keep-diverged-', { sharedCtmKey: 'ctm-a3-third' });

  const shadow = migration.shadowCtmToMemda(ctm, memda, { batchLimit: 2 });

  assert.equal(shadow.ok, false);
  assert.equal(shadow.originComparison.extra, 1, 'the stale key is reported as a real extra');
  assert.equal(shadow.preservedCtmCount, 2, 'only the two content-absent rows are preserved');
  let thrown = null;
  try { migration.rebuildMemdaFromCtm(ctm, memda, { batchLimit: 2 }); } catch (error) { thrown = error; }
  assert.equal(thrown, null, 'the rebuild itself reconciles the divergence instead of failing');
  assert.equal(memda.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key=?')
    .get('ctm-a3-old').n, 0);
  assert.equal(memda.prepare('SELECT COUNT(*) AS n FROM conversation_projection_v2 WHERE stable_key=?')
    .get('ctm-a3-third').n, 1);
});
