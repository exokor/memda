'use strict';

// Acceptance tests:
// The content-addressed vector store — one vector per unique input, one ref per
// entity, an edited row visibly stale, garbage collected locally — and reads that keep using
// the legacy embedding_map path until kv `embeddings:cas:reads:<modelKey>` flips to '1'.
//
// Isolated temp brain (never the live DB), nomic-embed-text → key 'ollama', 768d int8 — the
// model under test. Pinned with MEMDA_EMBEDDING_MODEL so
// getModelConfig() takes the env branch and no provider probe ever happens: no Ollama process
// is started, contacted, or required.
//
// The sqlite-vec guard is per test body (`t.skip`), not a `{ skip }` option: an option object
// is read when the test is REGISTERED, which is before the before() hook has measured
// readiness, so the option form would skip every test on every machine.
//
// Every env write and every brain-module require lives inside before(), not at module top
// level: a top-level `process.env` mutation leaks into every other file sharing a multi-file
// test process (tools/env-mutation-lint.js), and MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM has to be
// in place before ../brain is first required.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { embeddingInput, textHash, modelKeyFor } = require('../embeddings/embedding-input');

let brain;
let embeddings;
let vectorStore;
let readDispatch;
// The cross-box sync writer of the same CAS table (embeddings/vector-sync.js).
let vectorSync;

const MODEL = 'nomic-embed-text';
const DIMS = 768;
const MODEL_KEY = 'ollama/nomic-embed-text@768:int8';
const CAS_VEC = 'embedding_cas_vec_ollama';
const LEGACY_VEC = 'embedding_vec_ollama';
// The DERIVED memory-only vec0 table for this model key, and the kv keys its backfill
// records progress in (mirrors MEM_VEC_PREFIX / MEM_BACKFILL_* in embeddings/vector-store.js).
const MEM_VEC = 'embedding_cas_mem_vec_ollama';
const MEM_DONE_KEY = `embeddings:cas:mem_vec:done:${MODEL_KEY}`;
const MEM_CURSOR_KEY = `embeddings:cas:mem_vec:cursor:${MODEL_KEY}`;
const FLAG_KEY = `embeddings:cas:reads:${MODEL_KEY}`;
const CAS_CONFIG = { name: MODEL, provider: 'ollama', key: 'ollama', dimensions: DIMS, quantize: 'int8' };

let dir;
let db;
let vecReady = false;

// --- helpers -----------------------------------------------------------------------

const count = (sql, ...params) => db.prepare(sql).get(...params).c;
const hashOf = (content) => textHash(embeddingInput('memory', { content }));

/** A unit vector on one axis: distinct axes give distinct, deterministic distances. */
function axisVec(axis) {
  const v = new Array(DIMS).fill(0);
  v[axis] = 1;
  return v;
}

function insertMem(content, second = 0) {
  const row = brain.insertMemory({
    source: 'wp2-cas-test', memory_type: 'observation', content,
    timestamp: `2026-11-03T00:00:${String(second).padStart(2, '0')}Z`,
  });
  return row.id;
}

/** A knowledge row + its addressable hash (the same input shape embeddings.js hashes). */
function insertKnowledge(id, object) {
  const row = { subject: `subj ${id}`, predicate: `pred ${id}`, object };
  db.prepare('INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, 'technical', row.subject, row.predicate, row.object, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  return { id, hash: textHash(embeddingInput('knowledge', row)) };
}

/** A unit vector tilted `sim` toward axis 0 — strictly increasing `sim` ⇒ strictly closer to
 *  axisVec(0), so the "exact memory-only KNN" order is deterministic (no ties). */
function tiltedVec(sim) {
  const v = new Array(DIMS).fill(0);
  v[0] = sim;
  v[1] = Math.sqrt(Math.max(0, 1 - sim * sim));
  return v;
}

function dist2(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) { const d = a[i] - b[i]; sum += d * d; }
  return sum;
}

function clearAll() {
  brain.setKv(FLAG_KEY, null);
  brain.setKv(MEM_DONE_KEY, null);
  brain.setKv(MEM_CURSOR_KEY, null);
  db.exec('DELETE FROM memories; DELETE FROM knowledge; DELETE FROM embedding_map; DELETE FROM embedding_keys; DELETE FROM embedding_refs;');
  for (const table of [LEGACY_VEC, CAS_VEC, MEM_VEC]) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (exists) db.exec(`DELETE FROM "${table}"`);
  }
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-embed-cas-'));
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  process.env.MEMDA_EMBEDDING_MODEL = MODEL;
  brain = require('../brain');
  embeddings = require('../embeddings');
  vectorStore = require('../embeddings/vector-store');
  readDispatch = require('../embeddings/read-dispatch');
  vectorSync = require('../embeddings/vector-sync');
  try { brain.closeDb(true); } catch { /* expected: no brain is open yet in a fresh test process */ }
  brain.initDb(path.join(dir, 'cas.db'));
  assert.ok(brain.getDbPath().startsWith(dir), `expected an isolated DB, got ${brain.getDbPath()}`);
  brain.setOwner('name', 'TestOwner');
  embeddings._resetForTesting();
  vecReady = Boolean(await embeddings.createEmbeddingTables());
  db = brain.getDb();
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: the file's own db handle is already closed */ }
  delete process.env.MEMDA_EMBEDDING_MODEL;
  embeddings._resetForTesting();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

// --- Content identity, refs, KNN -------------------------------------

test('three memories with identical content share one key and one vec row', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const content = 'the same sentence stored as three separate memories';
  const hash = hashOf(content);
  const ids = [insertMem(content, 0), insertMem(content, 1), insertMem(content, 2)];

  await vectorStore.ensureCasVecTable(CAS_CONFIG);
  assert.deepEqual(await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [{ hash, float: axisVec(0) }]), { inserted: 1, existing: 0 });
  assert.deepEqual(await vectorStore.linkRefs(MODEL_KEY, ids.map((id) => ({ entityType: 'memory', entityId: id, hash }))), { linked: 3 });

  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys'), 1, 'one content address');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), 3, 'three entities point at it');
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}"`), 1, 'one vector');
  // The vec row's rowid IS the key rowid — that join is what makes the refs expandable.
  const key = db.prepare('SELECT rowid, model_key, origin_instance_id, created_at FROM embedding_keys').get();
  assert.equal(key.model_key, MODEL_KEY);
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}" WHERE rowid = ?`, key.rowid), 1);
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys WHERE length(text_hash) = 32'), 1, '32-byte hash');
  assert.ok(key.origin_instance_id !== undefined && key.created_at, 'origin stamp + ISO timestamp recorded');

  // Grow-only: re-putting the same address inserts nothing.
  const put = await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [{ hash, float: axisVec(5) }]);
  assert.deepEqual(put, { inserted: 0, existing: 1 });
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys'), 1);
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}"`), 1, 'the first vector is kept, not replaced');
});

test('knn expands one key to every referencing entity, all at the same distance', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const content = 'shared content for the knn expansion';
  const hash = hashOf(content);
  const ids = [insertMem(content, 0), insertMem(content, 1), insertMem(content, 2)];
  await vectorStore.ensureCasVecTable(CAS_CONFIG);
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [{ hash, float: axisVec(0) }]);
  await vectorStore.linkRefs(MODEL_KEY, ids.map((id) => ({ entityType: 'memory', entityId: id, hash })));

  const rows = vectorStore.knn(db, MODEL_KEY, CAS_CONFIG, axisVec(0), { k: 10 });
  assert.equal(rows.length, 3, 'all three entities come back from one key');
  assert.deepEqual([...new Set(rows.map((r) => r.entityType))], ['memory']);
  assert.deepEqual(rows.map((r) => r.entityId).sort(), [...ids].sort());
  for (const row of rows) assert.equal(row.distance, rows[0].distance, 'same key ⇒ same distance');
  assert.deepEqual(Object.keys(rows[0]).sort(), ['distance', 'entityId', 'entityType']);

  // entityType narrows the expansion; a knowledge filter drops the memory refs entirely.
  assert.equal(vectorStore.knn(db, MODEL_KEY, CAS_CONFIG, axisVec(0), { k: 10, entityType: 'memory' }).length, 3);
  assert.deepEqual(vectorStore.knn(db, MODEL_KEY, CAS_CONFIG, axisVec(0), { k: 10, entityType: 'knowledge' }), []);
});

test('searchSimilarMemoriesCas returns the legacy row shape', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const contents = ['first similar memory', 'second similar memory', 'third similar memory'];
  const ids = contents.map((content, i) => insertMem(content, i));
  await vectorStore.ensureCasVecTable(CAS_CONFIG);
  const items = contents.map((content, i) => ({ hash: hashOf(content), float: axisVec(10 + i) }));
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, items);
  await vectorStore.linkRefs(MODEL_KEY, items.map((item, i) => ({ entityType: 'memory', entityId: ids[i], hash: item.hash })));
  for (let i = 0; i < ids.length; i += 1) await embeddings.storeEmbedding(ids[i], 'memory', axisVec(10 + i));

  const cas = vectorStore.searchSimilarMemoriesCas(axisVec(10), 10);
  // Flag is unset here, so the exported function is the legacy embedding_map query.
  assert.equal(brain.getKv(FLAG_KEY), null);
  const legacy = embeddings.searchSimilarMemories(axisVec(10), 10);
  assert.equal(cas.length, 3);
  assert.equal(legacy.length, 3);
  assert.deepEqual(Object.keys(cas[0]).sort(), Object.keys(legacy[0]).sort(), 'identical row shape');
  assert.deepEqual(cas.map((r) => r.id).sort(), [...ids].sort());
  assert.deepEqual(cas.map((r) => r.id).sort(), legacy.map((r) => r.id).sort());
  for (const row of cas) assert.equal(typeof row.distance, 'number');
  assert.equal(vectorStore.searchSimilarMemoriesCas(axisVec(10), 1).length, 1, 'limit is honoured');
});

// --- Stale refs --------------------------------------------------------------

test('editing one row makes staleRefs name exactly that row', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const contents = ['unchanged memory one', 'unchanged memory two', 'the memory that gets edited'];
  const ids = contents.map((content, i) => insertMem(content, i));
  await vectorStore.ensureCasVecTable(CAS_CONFIG);
  const items = contents.map((content, i) => ({ hash: hashOf(content), float: axisVec(20 + i) }));
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, items);
  await vectorStore.linkRefs(MODEL_KEY, items.map((item, i) => ({ entityType: 'memory', entityId: ids[i], hash: item.hash })));

  assert.deepEqual(vectorStore.staleRefs(db, MODEL_KEY, 'memory'), [], 'addresses match their rows');

  db.prepare('UPDATE memories SET content = ? WHERE id = ?').run('the memory that WAS edited', ids[2]);
  assert.deepEqual(vectorStore.staleRefs(db, MODEL_KEY, 'memory'), [{ entityId: ids[2] }]);
  assert.equal(vectorStore.staleRefs(db, MODEL_KEY, 'memory', { limit: 1 }).length, 1);

  // A row whose input becomes blank is stale too (there is nothing to address any more).
  db.prepare('UPDATE memories SET content = ? WHERE id = ?').run('   ', ids[2]);
  assert.deepEqual(vectorStore.staleRefs(db, MODEL_KEY, 'memory').map((r) => r.entityId), [ids[2]]);

  assert.throws(() => vectorStore.staleRefs(db, MODEL_KEY, 'prompt'), /entityType must be one of memory\/knowledge/);
});

// --- The stale scan is bounded (one page per call) ----
//
// The live table is 137k refs; the old scan materialized all of them in one `.all()` (364 MB
// under a 384 MB heap → SIGABRT). Here 5,000 rows prove the same property on a small table:
// one page per call, carried by an exclusive keyset cursor, never more than `pageSize` rows
// on the heap at once.

/** Rows returned by every `... FROM embedding_refs r ...` statement issued while `fn` runs. */
function countRefScanRows(fn) {
  const proto = Object.getPrototypeOf(db.prepare('SELECT 1 AS x'));
  const orig = proto.all;
  const counts = [];
  proto.all = function patchedAll(...args) {
    const rows = orig.apply(this, args);
    if (typeof this.source === 'string' && this.source.includes('FROM embedding_refs r')) counts.push(rows.length);
    return rows;
  };
  try {
    return { result: fn(), counts };
  } finally {
    proto.all = orig;
  }
}

test('staleRefsPage reads one bounded page per call and carries a keyset cursor to the one stale row', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const TOTAL = 5000;        // three pages of 2,000 / 2,000 / 1,000
  const STALE_INDEX = 4321;  // 0-based: lands on the third page
  const PAGE = 2000;
  const ids = [];
  const refs = [];
  // Sortable zero-padded ids make "the row at sorted-entity_id index N" exact and let the
  // test insert rows directly (no provider call, no vector) — only the ref hash matters here.
  const insert = db.prepare('INSERT INTO memories (id, source, memory_type, content, timestamp) VALUES (?, ?, ?, ?, ?)');
  db.transaction(() => {
    for (let i = 0; i < TOTAL; i += 1) {
      const id = `wp1-${String(i).padStart(5, '0')}`;
      const content = `wp1 paged stale-scan memory number ${i} with content`;
      insert.run(id, 'wp1-cas-paged', 'observation', content, '2026-11-11T00:00:00Z');
      ids.push(id);
      refs.push({ entityType: 'memory', entityId: id, hash: hashOf(content) });
    }
  })();
  await vectorStore.linkRefs(MODEL_KEY, refs);
  assert.equal(count('SELECT COUNT(*) c FROM memories'), TOTAL);
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), TOTAL);
  assert.deepEqual(vectorStore.staleRefs(db, MODEL_KEY, 'memory'), [], 'addresses match their rows');

  const staleId = ids[STALE_INDEX];
  db.prepare('UPDATE memories SET content = ? WHERE id = ?').run('wp1 paged stale-scan memory that WAS edited', staleId);

  let afterId = '';
  const seen = [];
  const pageRows = [];
  for (let call = 0; call < 3; call += 1) {
    const { result, counts } = countRefScanRows(
      () => vectorStore.staleRefsPage(db, MODEL_KEY, 'memory', { afterId, pageSize: PAGE }),
    );
    assert.equal(counts.length, 1, `call ${call + 1} issued exactly one refs scan`);
    pageRows.push(counts[0]);
    assert.ok(counts[0] <= PAGE, `call ${call + 1} read ${counts[0]} rows, never more than ${PAGE}`);
    seen.push(...result.stale.map((r) => r.entityId));
    assert.equal(result.wrapped, call === 2, `call ${call + 1}: wrapped only on the third page`);
    afterId = result.nextAfterId;
  }
  assert.deepEqual(pageRows, [PAGE, PAGE, TOTAL - 2 * PAGE], 'each page is bounded by pageSize');
  assert.deepEqual(seen, [staleId], 'exactly the one edited row is named, found on the third page');

  // A fourth call from '' restarts the pass at the same first page.
  const restart = countRefScanRows(() => vectorStore.staleRefsPage(db, MODEL_KEY, 'memory', { pageSize: PAGE }));
  assert.equal(restart.result.wrapped, false, 'a fresh pass does not wrap on its first page');
  assert.deepEqual(restart.result.stale, [], 'the first page holds no stale row');
  assert.equal(restart.counts[0], PAGE);

  // The full-pass wrapper still answers what staleRefs always did, one page at a time.
  assert.deepEqual(vectorStore.staleRefs(db, MODEL_KEY, 'memory'), [{ entityId: staleId }]);
  assert.deepEqual(vectorStore.staleRefs(db, MODEL_KEY, 'memory', { limit: 1 }), [{ entityId: staleId }]);
  assert.throws(() => vectorStore.staleRefsPage(db, MODEL_KEY, 'prompt'), /entityType must be one of memory\/knowledge/);

  // The knowledge branch selects its three input columns (never t.*) — same staleness rule.
  const kid = 'wp1-knowledge-row';
  db.prepare('INSERT INTO knowledge (id, category, subject, predicate, object, first_seen, last_confirmed) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(kid, 'technical', 'wp1 subject', 'wp1 predicate', 'wp1 object', '2026-11-11T00:00:00Z', '2026-11-11T00:00:00Z');
  const kRow = { subject: 'wp1 subject', predicate: 'wp1 predicate', object: 'wp1 object' };
  await vectorStore.linkRefs(MODEL_KEY, [{ entityType: 'knowledge', entityId: kid, hash: textHash(embeddingInput('knowledge', kRow)) }]);
  assert.deepEqual(vectorStore.staleRefsPage(db, MODEL_KEY, 'knowledge').stale, [], 'knowledge addresses match their rows');
  db.prepare('UPDATE knowledge SET object = ? WHERE id = ?').run('wp1 object that WAS edited', kid);
  assert.deepEqual(vectorStore.staleRefsPage(db, MODEL_KEY, 'knowledge').stale, [{ entityId: kid }]);
});

// --- Local garbage collection -------------------------------------------------

test('gcUnreferenced drops a deleted row\'s ref and keeps a still-referenced key', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const shared = 'content referenced by two memories';
  const hashShared = hashOf(shared);
  const hashSolo = hashOf('content referenced by one memory');
  const a1 = insertMem(shared, 0);
  const a2 = insertMem(shared, 1);
  const b1 = insertMem('content referenced by one memory', 2);
  await vectorStore.ensureCasVecTable(CAS_CONFIG);
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [
    { hash: hashShared, float: axisVec(30) }, { hash: hashSolo, float: axisVec(31) },
  ]);
  await vectorStore.linkRefs(MODEL_KEY, [
    { entityType: 'memory', entityId: a1, hash: hashShared },
    { entityType: 'memory', entityId: a2, hash: hashShared },
    { entityType: 'memory', entityId: b1, hash: hashSolo },
  ]);

  db.prepare('DELETE FROM memories WHERE id = ?').run(a1);
  assert.deepEqual(await vectorStore.gcUnreferenced(MODEL_KEY, CAS_CONFIG), { refsDeleted: 1, keysDeleted: 0 });
  const sharedRow = db.prepare('SELECT rowid FROM embedding_keys WHERE text_hash = ?').get(hashShared);
  assert.ok(sharedRow, 'the shared key survives — its other ref still points at it');
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}" WHERE rowid = ?`, sharedRow.rowid), 1, 'its vector survives too');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), 2);

  // The last ref to the shared key goes away → key AND vec row are collected.
  db.prepare('DELETE FROM memories WHERE id = ?').run(a2);
  assert.deepEqual(await vectorStore.gcUnreferenced(MODEL_KEY, CAS_CONFIG), { refsDeleted: 1, keysDeleted: 1 });
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys'), 1, 'only the solo key is left');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), 1);
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}"`), 1);
  const soloRow = db.prepare('SELECT rowid FROM embedding_keys WHERE text_hash = ?').get(hashSolo);
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}" WHERE rowid = ?`, soloRow.rowid), 1, 'the referenced key keeps its vector');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys WHERE text_hash = ?', hashShared), 0);

  // A second run is a no-op — nothing left to collect.
  assert.deepEqual(await vectorStore.gcUnreferenced(MODEL_KEY, CAS_CONFIG), { refsDeleted: 0, keysDeleted: 0 });
});

// --- The dark-ship read switch ------------------------------------------------

test('the wrappers dispatch to CAS only when the kv flag is on', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  await vectorStore.ensureCasVecTable(CAS_CONFIG);
  const legacyCalls = [];
  const legacyFn = (queryEmbedding, limit, filters) => {
    legacyCalls.push({ limit, filters });
    return [{ id: 'legacy-row' }];
  };
  const wrappedMemories = readDispatch.wrapMemoriesSearch(legacyFn);
  const wrappedKnowledge = readDispatch.wrapKnowledgeSearch(legacyFn);

  assert.equal(readDispatch.casReadsActive(MODEL_KEY), false, 'flag unset');
  assert.deepEqual(wrappedMemories(axisVec(40), 4, {}), [{ id: 'legacy-row' }]);
  assert.deepEqual(wrappedKnowledge(axisVec(40), 4), [{ id: 'legacy-row' }]);
  assert.deepEqual(legacyCalls, [{ limit: 4, filters: {} }, { limit: 4, filters: undefined }]);
  assert.equal(readDispatch.activeModelKey(), MODEL_KEY);

  brain.setKv(FLAG_KEY, '1');
  try {
    assert.equal(readDispatch.casReadsActive(MODEL_KEY), true);
    // No refs exist here, so the CAS branch is observable as "the spy was skipped, empty rows".
    assert.deepEqual(wrappedMemories(axisVec(40), 4, {}), [], 'dispatch took the CAS branch');
    assert.equal(legacyCalls.length, 2, 'the legacy function was not called again');
  } finally {
    brain.setKv(FLAG_KEY, null);
  }
  assert.equal(readDispatch.casReadsActive(MODEL_KEY), false, 'a non-1 value is off');
  brain.setKv(FLAG_KEY, 'true');
  assert.equal(readDispatch.casReadsActive(MODEL_KEY), false, "only the string '1' turns it on");
  brain.setKv(FLAG_KEY, null);
});

test('flag unset ⇒ legacy rows; flag on ⇒ CAS rows (same fixture, different stores)', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const legacyOnly = 'legacy-only memory';
  const casOnly = 'cas-only memory';
  const both = ['shared memory one', 'shared memory two'];
  const ids = both.map((content, i) => insertMem(content, i));
  const legacyOnlyId = insertMem(legacyOnly, 2);
  const casOnlyId = insertMem(casOnly, 3);

  await vectorStore.ensureCasVecTable(CAS_CONFIG);
  const items = both.map((content, i) => ({ hash: hashOf(content), float: axisVec(50 + i) }));
  items.push({ hash: hashOf(casOnly), float: axisVec(52) });
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, items);
  await vectorStore.linkRefs(MODEL_KEY, [
    ...items.slice(0, 2).map((item, i) => ({ entityType: 'memory', entityId: ids[i], hash: item.hash })),
    { entityType: 'memory', entityId: casOnlyId, hash: hashOf(casOnly) },
  ]);
  // Legacy store: the two shared rows, plus one row the CAS store has never heard of.
  for (let i = 0; i < ids.length; i += 1) await embeddings.storeEmbedding(ids[i], 'memory', axisVec(50 + i));
  await embeddings.storeEmbedding(legacyOnlyId, 'memory', axisVec(52));

  const query = axisVec(50);
  const legacyRows = embeddings.searchSimilarMemories(query, 10);
  assert.deepEqual(legacyRows.map((r) => r.id).sort(), [...ids, legacyOnlyId].sort(), 'flag unset ⇒ the embedding_map rows');
  assert.ok(!legacyRows.some((r) => r.id === casOnlyId), 'the CAS-only entity is invisible while the flag is off');

  brain.setKv(FLAG_KEY, '1');
  try {
    const casRows = embeddings.searchSimilarMemories(query, 10);
    assert.deepEqual(casRows.map((r) => r.id).sort(), [...ids, casOnlyId].sort(), "flag '1' ⇒ the content-addressed rows");
    assert.ok(!casRows.some((r) => r.id === legacyOnlyId), 'the legacy-only entity is not in the CAS store');
    assert.deepEqual(casRows, vectorStore.searchSimilarMemoriesCas(query, 10), 'the export IS the CAS function');
    assert.deepEqual(embeddings.searchSimilarKnowledge(query, 10), [], 'no knowledge refs ⇒ empty, not legacy rows');
  } finally {
    brain.setKv(FLAG_KEY, null);
  }
  assert.deepEqual(
    embeddings.searchSimilarMemories(query, 10).map((r) => r.id).sort(),
    [...ids, legacyOnlyId].sort(),
    'flipping back restores the legacy path',
  );
});

// --- Schema idempotence -------------------------------------------------------

test('a second ensureEmbeddingKeysSchema issues exactly one prepare()', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  for (const name of ['embedding_keys', 'embedding_refs', 'idx_embedding_refs_hash']) {
    assert.ok(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(name), `${name} exists`);
  }
  const prepareCounts = [];
  let prepares = 0;
  const counting = { prepare(sql) { prepares += 1; return db.prepare(sql); } };
  for (let i = 0; i < 2; i += 1) {
    prepares = 0;
    const result = vectorStore.ensureEmbeddingKeysSchema(counting);
    prepareCounts.push(prepares);
    assert.equal(result.ok, true);
    if (i === 1) assert.equal(result.created, false, 'already present');
  }
  assert.deepEqual(prepareCounts, [1, 1], 'one sqlite_master probe, no CREATE on the second call');

  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='embedding_keys'").get().sql;
  assert.match(ddl, /UNIQUE \(model_key, text_hash\)/);
  const refs = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='embedding_refs'").get().sql;
  assert.match(refs, /PRIMARY KEY \(entity_type, entity_id, model_key\)/);
});

test('the DDL creates both tables on a fresh database and is idempotent there too', () => {
  const fresh = new Database(':memory:');
  try {
    assert.equal(fresh.prepare("SELECT name FROM sqlite_master WHERE name='embedding_keys'").get(), undefined);
    assert.deepEqual(vectorStore.ensureEmbeddingKeysSchema(fresh), { ok: true, created: true });
    assert.deepEqual(vectorStore.ensureEmbeddingKeysSchema(fresh), { ok: true, created: false });
    assert.equal(fresh.prepare('SELECT COUNT(*) c FROM embedding_keys').get().c, 0);
    assert.equal(fresh.prepare('SELECT COUNT(*) c FROM embedding_refs').get().c, 0);
    // The UNIQUE address holds: the same (model_key, hash) twice is ignored, not duplicated.
    const hash = hashOf('unique address');
    const insert = fresh.prepare('INSERT OR IGNORE INTO embedding_keys (model_key, text_hash, origin_instance_id, created_at) VALUES (?, ?, ?, ?)');
    insert.run(MODEL_KEY, hash, 'origin-a', new Date().toISOString());
    assert.equal(insert.run(MODEL_KEY, hash, 'origin-b', new Date().toISOString()).changes, 0, 'grow-only: the first row wins');
    assert.equal(fresh.prepare('SELECT origin_instance_id o FROM embedding_keys').get().o, 'origin-a');
  } finally {
    fresh.close();
  }
});

// --- Writes route through the brain owner on a read-only handle ---------------

const OWNER_BODY = {
  embeddingCasEnsureVecTable: '_commitEmbeddingCasEnsureVecTable',
  embeddingCasPut: '_commitEmbeddingCasPut',
  embeddingCasLink: '_commitEmbeddingCasLink',
  embeddingCasGc: '_commitEmbeddingCasGc',
  // The derived memory-only table's DDL and its chunked backfill are owner-routed too.
  embeddingCasEnsureMemoryVecTable: '_commitEmbeddingCasEnsureMemoryVecTable',
  embeddingCasMemVecBackfill: '_commitMemoryVecBackfillChunk',
};

/** Hold the real connection query_only and make the proxy report readonly — the same shape
 *  tests-integration/brain-orphan-embeddings.test.js uses for an owner-routed write. */
async function withReadOnlyBrain(run) {
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  const originalGetDb = brain.getDb;
  const originalIsAvailable = parentBrainOwner.isAvailable;
  const originalBrainCall = parentBrainOwner.brainCall;
  const real = brain.getDb();
  real.pragma('query_only = 1');
  brain.getDb = (...args) => new Proxy(originalGetDb.apply(brain, args), {
    get: (target, prop) => (prop === 'readonly' ? true : Reflect.get(target, prop, target)),
  });
  const calls = [];
  parentBrainOwner.isAvailable = () => true;
  parentBrainOwner.brainCall = async (method, args) => {
    calls.push(method);
    const body = OWNER_BODY[method];
    if (!body) throw new Error(`unexpected owner method ${method}`);
    real.pragma('query_only = 0');
    try {
      return vectorStore[body](args[0]);
    } finally {
      real.pragma('query_only = 1');
    }
  };
  try {
    await run(calls);
  } finally {
    brain.getDb = originalGetDb;
    parentBrainOwner.isAvailable = originalIsAvailable;
    parentBrainOwner.brainCall = originalBrainCall;
    real.pragma('query_only = 0');
  }
}

test("putVectors on a read-only brain routes through the owner's embeddingCasPut", async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const content = 'a memory embedded from a read-only worker process';
  const hash = hashOf(content);
  const id = insertMem(content, 0);

  await withReadOnlyBrain(async (calls) => {
    await vectorStore.ensureCasVecTable(CAS_CONFIG);
    assert.deepEqual(await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [{ hash, float: axisVec(60) }]), { inserted: 1, existing: 0 });
    assert.deepEqual(await vectorStore.linkRefs(MODEL_KEY, [{ entityType: 'memory', entityId: id, hash }]), { linked: 1 });
    assert.deepEqual(calls, ['embeddingCasEnsureVecTable', 'embeddingCasPut', 'embeddingCasLink']);
  });

  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys'), 1, 'the owner-routed write landed');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), 1);
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}"`), 1);
  assert.equal(db.pragma('query_only', { simple: true }), 0, 'the fixture connection is writable again');
});

test('with no writable brain and no owner the write fails loudly', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  const originalGetDb = brain.getDb;
  const real = brain.getDb();
  real.pragma('query_only = 1');
  brain.getDb = (...args) => new Proxy(originalGetDb.apply(brain, args), {
    get: (target, prop) => (prop === 'readonly' ? true : Reflect.get(target, prop, target)),
  });
  const originalIsAvailable = parentBrainOwner.isAvailable;
  parentBrainOwner.isAvailable = () => false;
  try {
    await assert.rejects(
      () => vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [{ hash: hashOf('unroutable'), float: axisVec(61) }]),
      (err) => err.code === 'MEMDA_BRAIN_WRITE_UNAVAILABLE',
    );
  } finally {
    brain.getDb = originalGetDb;
    parentBrainOwner.isAvailable = originalIsAvailable;
    real.pragma('query_only = 0');
  }
});

// --- ref entity-type contract --------------------------------------------------------

test('linkRefs rejects entity types outside memory/knowledge', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  await assert.rejects(
    () => vectorStore.linkRefs(MODEL_KEY, [{ entityType: 'prompt', entityId: 'p1', hash: hashOf('x') }]),
    /entityType must be one of memory\/knowledge/,
  );
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), 0);
  assert.equal(modelKeyFor(CAS_CONFIG), MODEL_KEY, 'the model key the flag is read for');
  assert.equal(vectorStore.casVecTableName(CAS_CONFIG), CAS_VEC);
});

// --- The DERIVED memory-only vec0 table -----------------------------------------
//
// The mixed-table bug this fixes: `searchSimilarMemoriesCas` runs brute-force KNN over ONE table that
// holds memory AND knowledge vectors, then filters `entity_type='memory'` AFTER the KNN — so a
// query whose global top-k is knowledge-dominated returns 0 memory rows. The derived table holds
// exactly the key rowids at least one `memory` ref points at, so `k = limit` over it is exact.

/** Rowids currently in the derived memory-only table. */
const memRowids = () => new Set(
  db.prepare(`SELECT rowid AS rowid FROM "${MEM_VEC}"`).all().map((r) => Number(r.rowid)),
);
const keyRowid = (hash) => Number(db.prepare('SELECT rowid FROM embedding_keys WHERE text_hash = ?').get(hash).rowid);

/** Drop the derived table — the state of a real brain before backfill first runs. The
 *  write path maintains the table once it exists, so a test that wants to exercise the BACKFILL
 *  must start without it (DROP on a vec0 table is supported and clears sqlite_master). */
function dropMemVec() {
  db.exec(`DROP TABLE IF EXISTS "${MEM_VEC}"`);
}

test('memory search fills all k slots when the global top-k is knowledge-dominated', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  dropMemVec();
  await vectorStore.ensureCasVecTable(CAS_CONFIG);

  const contents = ['wp6 memory alpha', 'wp6 memory beta', 'wp6 memory gamma'];
  const ids = contents.map((content, i) => insertMem(content, i));
  const memItems = contents.map((content, i) => ({ hash: hashOf(content), float: axisVec(100 + i) }));
  // 12 knowledge vectors sit ON the query (distance 0); the three memory vectors are farther.
  const knowledge = Array.from({ length: 12 }, (_, i) => insertKnowledge(`wp6-kn-${i}`, `wp6 knowledge object ${i}`));
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [
    ...memItems, ...knowledge.map((k) => ({ hash: k.hash, float: axisVec(0) })),
  ]);
  await vectorStore.linkRefs(MODEL_KEY, [
    ...memItems.map((item, i) => ({ entityType: 'memory', entityId: ids[i], hash: item.hash })),
    ...knowledge.map((k) => ({ entityType: 'knowledge', entityId: k.id, hash: k.hash })),
  ]);

  const query = axisVec(0);
  // FAILING-FIRST: today's mixed-table query (k = limit*3 = 9) returns only knowledge vectors,
  // so the post-KNN memory filter drops everything.
  assert.equal(vectorStore.searchSimilarMemoriesCas(query, 3).length, 0, "today's mixed query loses the memories");
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys'), 15);
  assert.equal(vectorStore.memoryVecBackfillComplete(MODEL_KEY), false, 'no derived table yet ⇒ today\'s query');

  const step = await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG });
  assert.equal(step.done, true, 'the backfill completes in one bounded call on this small fixture');
  assert.equal(vectorStore.memoryVecBackfillComplete(MODEL_KEY), true);
  assert.equal(count(`SELECT COUNT(*) c FROM "${MEM_VEC}"`), 3, 'only the three memory keys are derived');

  const rows = vectorStore.searchSimilarMemoriesCas(query, 3);
  assert.equal(rows.length, 3, 'all k slots are filled');
  assert.deepEqual(rows.map((r) => r.id).sort(), [...ids].sort());
  for (const row of rows) assert.equal(typeof row.distance, 'number');
  assert.equal(vectorStore.searchSimilarMemoriesCas(query, 2).length, 2, 'limit is still honoured');
});

test("Recall@k vs exact memory-only KNN = 1.0", async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  dropMemVec();
  await vectorStore.ensureCasVecTable(CAS_CONFIG);

  // Eight memories at strictly increasing similarity to axisVec(0), plus knowledge ON the query.
  const sims = Array.from({ length: 8 }, (_, i) => 0.5 + i * 0.05);
  const memItems = sims.map((sim, i) => ({ hash: hashOf(`wp6 recall memory ${i}`), float: tiltedVec(sim) }));
  const ids = memItems.map((item, i) => insertMem(`wp6 recall memory ${i}`, i));
  // 16 knowledge-only vectors ON the query outnumber the mixed query's k (limit*3 = 15), so the
  // pre-change path returns 0 memory rows here too — recall@k is 0, not 1.
  const knowledge = Array.from({ length: 16 }, (_, i) => insertKnowledge(`wp6-recall-kn-${i}`, `wp6 recall object ${i}`));
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [
    ...memItems, ...knowledge.map((k) => ({ hash: k.hash, float: axisVec(0) })),
  ]);
  await vectorStore.linkRefs(MODEL_KEY, [
    ...memItems.map((item, i) => ({ entityType: 'memory', entityId: ids[i], hash: item.hash })),
    ...knowledge.map((k) => ({ entityType: 'knowledge', entityId: k.id, hash: k.hash })),
  ]);
  await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG });
  assert.equal(vectorStore.memoryVecBackfillComplete(MODEL_KEY), true);

  const query = axisVec(0);
  const limit = 5;
  const rows = vectorStore.searchSimilarMemoriesCas(query, limit);
  const exact = memItems
    .map((item, i) => ({ id: ids[i], d: dist2(item.float, query) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map((x) => x.id);
  assert.equal(rows.length, limit);
  assert.deepEqual(rows.map((r) => r.id), exact, 'recall@k = 1.0 vs exact memory-only KNN');
});

test('the read path never returns a non-memory ref, and an unfinished backfill uses today\'s query', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  dropMemVec();
  await vectorStore.ensureCasVecTable(CAS_CONFIG);

  // One key, two refs of DIFFERENT entity types (the same hash addressed as a memory and as a
  // knowledge row) — the derived table must expose only the memory side. Twelve knowledge-only
  // vectors sit ON the query so the mixed top-k is knowledge-dominated.
  const shared = hashOf('wp6 shared memory and knowledge content');
  const memId = insertMem('wp6 shared memory and knowledge content', 0);
  const otherMem = insertMem('wp6 other memory', 1);
  const kn = insertKnowledge('wp6-shared-kn', 'wp6 shared object');
  const noise = Array.from({ length: 12 }, (_, i) => insertKnowledge(`wp6-noise-${i}`, `wp6 noise object ${i}`));
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [
    { hash: shared, float: axisVec(500) },
    { hash: hashOf('wp6 other memory'), float: axisVec(501) },
    ...noise.map((k) => ({ hash: k.hash, float: axisVec(0) })),
  ]);
  await vectorStore.linkRefs(MODEL_KEY, [
    { entityType: 'memory', entityId: memId, hash: shared },
    { entityType: 'knowledge', entityId: kn.id, hash: shared },
    { entityType: 'memory', entityId: otherMem, hash: hashOf('wp6 other memory') },
    ...noise.map((k) => ({ entityType: 'knowledge', entityId: k.id, hash: k.hash })),
  ]);

  const query = axisVec(0);
  // Pin: no derived table yet ⇒ today's mixed query, which returns 0 memory rows on this
  // knowledge-dominated fixture.
  assert.equal(vectorStore.searchSimilarMemoriesCas(query, 3).length, 0, "today's mixed query loses the memories");

  await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG });
  assert.equal(count(`SELECT COUNT(*) c FROM "${MEM_VEC}"`), 2, 'the shared key is present once');

  const rows = vectorStore.searchSimilarMemoriesCas(query, 3);
  assert.deepEqual(rows.map((r) => r.id).sort(), [memId, otherMem].sort(), 'only memory refs, no knowledge row');
  assert.ok(!rows.some((r) => r.id === kn.id), 'the knowledge row sharing the key is not returned');

  // Pin: with the derived table present but its backfill NOT recorded complete, the read path falls
  // back to today's query again — presence of the table alone is not the switch.
  await brain.setKv(MEM_DONE_KEY, null);
  assert.equal(vectorStore.memoryVecBackfillComplete(MODEL_KEY), false);
  assert.equal(vectorStore.searchSimilarMemoriesCas(query, 3).length, 0, "unfinished backfill uses today's query");
  assert.ok(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(MEM_VEC), 'the derived table exists');
});

test('a deleted memory ref leaves the derived table while a shared knowledge ref keeps the key', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  dropMemVec();
  await vectorStore.ensureCasVecTable(CAS_CONFIG);

  const shared = hashOf('wp6 shared key content');
  const memA = insertMem('wp6 shared key content', 0);
  const memB = insertMem('wp6 shared key content', 1);
  const kn = insertKnowledge('wp6-reftrack-kn', 'wp6 tracked object');
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [{ hash: shared, float: axisVec(600) }]);
  await vectorStore.linkRefs(MODEL_KEY, [
    { entityType: 'memory', entityId: memA, hash: shared },
    { entityType: 'memory', entityId: memB, hash: shared },
    { entityType: 'knowledge', entityId: kn.id, hash: shared },
  ]);
  await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG });
  const rowid = keyRowid(shared);
  assert.deepEqual([...memRowids()], [rowid], 'the shared key is derived');

  // One memory ref goes: the key STAYS (memB still points at it).
  db.prepare('DELETE FROM memories WHERE id = ?').run(memA);
  assert.deepEqual(await vectorStore.gcUnreferenced(MODEL_KEY, CAS_CONFIG), { refsDeleted: 1, keysDeleted: 0 });
  assert.deepEqual([...memRowids()], [rowid], 'a shared key stays while any memory ref points at it');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), 2);

  // The last memory ref goes: the key leaves the derived table, but survives for the knowledge ref.
  db.prepare('DELETE FROM memories WHERE id = ?').run(memB);
  assert.deepEqual(await vectorStore.gcUnreferenced(MODEL_KEY, CAS_CONFIG), { refsDeleted: 1, keysDeleted: 0 });
  assert.deepEqual([...memRowids()], [], 'no memory ref remains ⇒ not a memory KNN candidate');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys WHERE rowid = ?', rowid), 1, 'the key survives for knowledge');
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}" WHERE rowid = ?`, rowid), 1, 'its vector survives too');

  // The knowledge search is unaffected, and the memory search is now empty (no memory refs left).
  const knRows = vectorStore.searchSimilarKnowledgeCas(axisVec(600), 5);
  assert.deepEqual(knRows.map((r) => r.id), [kn.id]);
  assert.deepEqual(vectorStore.searchSimilarMemoriesCas(axisVec(600), 5), []);
});

test('the derived-table backfill is chunked, resumable and idempotent', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  dropMemVec();
  await vectorStore.ensureCasVecTable(CAS_CONFIG);

  const TOTAL = 12;
  const contents = Array.from({ length: TOTAL }, (_, i) => `wp6 backfill memory ${i}`);
  const ids = contents.map((content, i) => insertMem(content, i));
  const items = contents.map((content, i) => ({ hash: hashOf(content), float: axisVec(300 + i) }));
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, items);
  await vectorStore.linkRefs(MODEL_KEY, items.map((item, i) => ({ entityType: 'memory', entityId: ids[i], hash: item.hash })));

  // budgetMs 0 stops after exactly one page, so each call is one resumable chunk.
  const step1 = await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG, chunk: 5, budgetMs: 0 });
  assert.equal(step1.inserted, 5);
  assert.equal(step1.done, false, 'a full page does not complete the pass');
  assert.equal(count(`SELECT COUNT(*) c FROM "${MEM_VEC}"`), 5);
  assert.ok(Number(brain.getKv(MEM_CURSOR_KEY)) > 0, 'the cursor advanced past the first page');
  assert.equal(vectorStore.memoryVecBackfillComplete(MODEL_KEY), false);

  const step2 = await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG, chunk: 5, budgetMs: 0 });
  assert.equal(step2.inserted, 5, 'resumes from the recorded cursor, not from the start');
  assert.equal(count(`SELECT COUNT(*) c FROM "${MEM_VEC}"`), 10);

  const step3 = await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG, chunk: 5, budgetMs: 0 });
  assert.equal(step3.done, true, 'the short final page completes the pass');
  assert.equal(count(`SELECT COUNT(*) c FROM "${MEM_VEC}"`), TOTAL);
  assert.equal(vectorStore.memoryVecBackfillComplete(MODEL_KEY), true);
  assert.equal(brain.getKv(MEM_CURSOR_KEY), '0', 'the cursor resets on completion');

  // Idempotent: re-running a completed pass from the start copies nothing and marks done again.
  await brain.setKv(MEM_CURSOR_KEY, '0');
  await brain.setKv(MEM_DONE_KEY, null);
  const rerun = await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG, chunk: 5 });
  assert.equal(rerun.inserted, 0, 'a re-run copies no row twice');
  assert.equal(rerun.done, true);
  assert.equal(count(`SELECT COUNT(*) c FROM "${MEM_VEC}"`), TOTAL);

  // Once complete, a further call is a no-op.
  assert.deepEqual(
    await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG, chunk: 5 }),
    { inserted: 0, done: true, reason: 'complete' },
  );
});

test('an absent derived/CAS table makes the backfill and the membership sync safe no-ops', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  dropMemVec();
  const ghost = { key: 'no-such-model', dimensions: 8, quantize: 'int8' };
  // Failure paths of the added calls: nothing exists for this model key, so nothing must throw and
  // the pass must NOT be recorded complete (the CAS migration has to run first).
  assert.deepEqual(
    vectorStore._commitMemoryVecBackfillChunk({ config: ghost, modelKey: 'no-such-model', cursor: 0, chunk: 5 }),
    { inserted: 0, scanned: 0, cursor: 0 },
  );
  assert.deepEqual(vectorStore._syncMemoryMembership(db, ghost, 'no-such-model', [hashOf('wp6 ghost')]), { added: 0, removed: 0 });
  const step = await vectorStore.backfillMemoryVecStep({ config: ghost, chunk: 5 });
  assert.deepEqual(step, { inserted: 0, done: false, reason: 'no-cas-table' });
  assert.equal(vectorStore.memoryVecBackfillComplete('no-such-model'), false, 'an unfinished pass is never marked complete');
  // The DDL is idempotent, and its absence is the pre-migration state (nothing thrown, no flag).
  assert.deepEqual(await vectorStore.ensureMemoryVecTable(CAS_CONFIG), { ok: true, created: true, table: MEM_VEC });
  assert.deepEqual(await vectorStore.ensureMemoryVecTable(CAS_CONFIG), { ok: true, created: false, table: MEM_VEC });
  dropMemVec();
});

test('the derived table DDL and its backfill route through the owner on a read-only brain', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  dropMemVec();
  await vectorStore.ensureCasVecTable(CAS_CONFIG);
  const content = 'wp6 owner-routed memory';
  const id = insertMem(content, 0);
  const hash = hashOf(content);
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [{ hash, float: axisVec(400) }]);
  await vectorStore.linkRefs(MODEL_KEY, [{ entityType: 'memory', entityId: id, hash }]);

  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  const originalSetKv = parentBrainOwner.setKv;
  parentBrainOwner.setKv = async () => undefined; // the kv write is not this test's subject
  try {
    await withReadOnlyBrain(async (calls) => {
      await vectorStore.ensureMemoryVecTable(CAS_CONFIG);
      const step = await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG, chunk: 100 });
      assert.equal(step.done, true);
      assert.deepEqual(calls, [
        'embeddingCasEnsureMemoryVecTable', // the explicit DDL
        'embeddingCasEnsureMemoryVecTable', // the backfill's own ensure
        'embeddingCasMemVecBackfill',
      ]);
    });
  } finally {
    parentBrainOwner.setKv = originalSetKv;
  }
  assert.equal(count(`SELECT COUNT(*) c FROM "${MEM_VEC}"`), 1, 'the owner-routed copy landed');
});

// --- The sync path is the second writer of the CAS table ---------------------
//
// `putVectors` is not the only writer of the content-addressed vec0 table: a vector also lands
// through the cross-box sync path (embeddings/vector-sync.js#applyKeyEntry for a feed entry, and
// #importSnapshotKeysPage for a join). Both go through `_insertVecRow`, which now also runs the
// membership sync for the key it just stored. Without it, a ref linked BEFORE its vector
// existed never becomes a memory-search candidate: `linkRefs` tolerates a missing CAS row, and the
// memory-vec backfill only copies rowids whose CAS vector was already there — so the pass can be
// recorded complete while that memory is still invisible.

/** The payload a peer ships for one address, built exactly as `readKeyEntryPayload` does: the bytes
 *  the CAS table itself stores (`vec_quantize_int8(vec_f32(?))` is the bind `_casBindExpr` applies
 *  for an int8 model), base64'd. */
function syncEntry(hash, vec, origin = 'peer-box-1') {
  const bytes = Buffer.from(db.prepare("SELECT vec_quantize_int8(vec_f32(?), 'unit') AS b").get(JSON.stringify(vec)).b);
  return {
    bytes,
    entry: {
      payload: {
        model_key: MODEL_KEY,
        text_hash: hash.toString('hex'),
        origin_instance_id: origin,
        created_at: '2026-12-01T03:00:00Z',
        vector_b64: bytes.toString('base64'),
      },
    },
  };
}

test('a vector arriving on the sync path joins the derived memory table', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  dropMemVec();
  await vectorStore.ensureCasVecTable(CAS_CONFIG);

  const content = 'wp6 sync memory whose vector arrives late';
  const hash = hashOf(content);
  const id = insertMem(content, 0);
  // The ref first: linkRefs stores the address even when the vector is nowhere on this box yet.
  assert.deepEqual(await vectorStore.linkRefs(MODEL_KEY, [{ entityType: 'memory', entityId: id, hash }]), { linked: 1 });
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys'), 0, 'the ref exists, its vector does not');
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}"`), 0);

  // The pass is ALREADY recorded complete when the peer's vector arrives — the backfill will not
  // come back for this key (its next call short-circuits on the done flag).
  await vectorStore.ensureMemoryVecTable(CAS_CONFIG);
  await brain.setKv(MEM_DONE_KEY, '1');
  assert.equal(vectorStore.memoryVecBackfillComplete(MODEL_KEY), true);
  // FAILING-FIRST: the memory is not a KNN candidate, and the backfill is done with this key.
  assert.equal(vectorStore.searchSimilarMemoriesCas(axisVec(700), 3).length, 0, 'invisible before the sync arrives');
  assert.deepEqual([...memRowids()], []);
  assert.deepEqual(await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG }), { inserted: 0, done: true, reason: 'complete' });

  const vec = axisVec(700);
  const { bytes, entry } = syncEntry(hash, vec);
  // The fixture is honest: the payload carries exactly the bytes this store writes for `vec`.
  const probeHash = hashOf('wp6 sync byte-identity probe');
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [{ hash: probeHash, float: vec }]);
  const probeRowid = keyRowid(probeHash);
  assert.ok(
    Buffer.from(db.prepare(`SELECT embedding AS b FROM "${CAS_VEC}" WHERE rowid = ?`).get(probeRowid).b).equals(bytes),
    'the sync payload is byte-identical to the store\'s own bind for the same vector',
  );
  db.prepare('DELETE FROM embedding_keys WHERE text_hash = ?').run(probeHash);
  db.prepare(`DELETE FROM "${CAS_VEC}" WHERE rowid = ?`).run(probeRowid);

  assert.equal(vectorSync.applyKeyEntry(db, entry), 'inserted');
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}"`), 1, 'the sync-applied vector landed');
  assert.deepEqual([...memRowids()], [keyRowid(hash)], 'and the derived table learned about it');
  assert.deepEqual(vectorStore.searchSimilarMemoriesCas(vec, 3).map((r) => r.id), [id], 'the memory is searchable');
});

test('a throwing derived table is reported and the mixed query answers', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  dropMemVec();
  await vectorStore.ensureCasVecTable(CAS_CONFIG);

  const content = 'wp6 fallback memory';
  const hash = hashOf(content);
  const id = insertMem(content, 0);
  await vectorStore.putVectors(MODEL_KEY, CAS_CONFIG, [{ hash, float: axisVec(700) }]);
  await vectorStore.linkRefs(MODEL_KEY, [{ entityType: 'memory', entityId: id, hash }]);
  assert.equal((await vectorStore.backfillMemoryVecStep({ config: CAS_CONFIG })).done, true);
  assert.deepEqual(vectorStore.searchSimilarMemoriesCas(axisVec(700), 3).map((r) => r.id), [id], 'baseline: the derived table answers');

  // A stale/partial migration: the RIGHT table name, the WRONG dimension, so every derived query
  // (and every derived insert) throws. Memory search must report it and answer as it did before the derived table existed.
  db.exec(`DROP TABLE IF EXISTS "${MEM_VEC}"`);
  db.exec(`CREATE VIRTUAL TABLE "${MEM_VEC}" USING vec0(embedding int8[4])`);
  const reports = [];
  const originalError = console.error;
  console.error = (...args) => { reports.push(args.join(' ')); };
  let rows;
  try {
    rows = vectorStore.searchSimilarMemoriesCas(axisVec(700), 3);
  } finally {
    console.error = originalError;
  }
  assert.deepEqual(rows.map((r) => r.id), [id], 'the mixed table answers instead of returning nothing');
  assert.equal(reports.length, 1, 'the failure is reported exactly once, not swallowed');
  assert.match(reports[0], /memory-vec search failed/);
  assert.match(reports[0], /Dimension mismatch/);
  dropMemVec();
});
