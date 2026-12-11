'use strict';

// Acceptance tests for backfill v2 — one resolver computes a given
// text at most once, adopts an existing legacy vector instead of recomputing it, defers a
// row another machine originated until the grace window elapses, and keeps the legacy
// embedding_map complete so today's reads stay whole.
//
// Isolated temp brain (never the live DB), nomic-embed-text → key 'ollama', 768d int8 — the
// model in use. Pinned with MEMDA_EMBEDDING_MODEL so
// getModelConfig() takes the env branch. The provider is a FAKE Ollama HTTP server that
// COUNTS every text it is sent; OLLAMA_BASE_URL points at it and no real Ollama is ever
// contacted, started, or required ("do not send real brain text to a provider
// from a test").
//
// The sqlite-vec guard is per test body (`t.skip`), never a `{ skip: !ready }` option: an
// option object is read when the test is REGISTERED, before before() has measured readiness.
// Every env write and every brain-module require lives inside before() (env-mutation lint).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { embeddingInput, textHash } = require('../embeddings/embedding-input');

let brain;
let embeddings;
let vectorStore;
let backfillV2;
let backfill;

const MODEL = 'nomic-embed-text';
const DIMS = 768;
const MODEL_KEY = 'ollama/nomic-embed-text@768:int8';
const CAS_VEC = 'embedding_cas_vec_ollama';
const LEGACY_VEC = 'embedding_vec_ollama';
const FALLBACK_KEY = 'embeddings:fallback_computed';
// This box's own instance id, resolved in before() from the same function the capture triggers
// stamp into brain_row_clock (`brain/brain-sync-store.localBrainInstanceId`). Overwriting the
// kv identity after boot would desync it from brain_local_identity (what the triggers read),
// so the test uses the boot value rather than inventing one.
let LOCAL_ID = '';
const FOREIGN_ID = 'other-box';
const HOUR_MS = 60 * 60 * 1000;
const GRACE_MS = 6 * HOUR_MS;

let dir;
let db;
let vecReady = false;
let server = null;
let baseUrl = null;
let providerTexts = [];

// --- helpers -----------------------------------------------------------------------

const count = (sql, ...params) => db.prepare(sql).get(...params).c;

/** Deterministic unit-norm vector (1/sqrt(768) each) — the shape nomic's int8 table wants. */
function unitVector() { return new Array(DIMS).fill(1 / Math.sqrt(DIMS)); }

function startFakeOllama() {
  const srv = http.createServer((req, res) => {
    if ((req.url || '').startsWith('/api/tags')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: MODEL }] }));
      return;
    }
    if ((req.url || '').startsWith('/api/embed')) {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let input = [];
        try { input = JSON.parse(body).input || []; } catch { input = []; /* expected: the test's own JSON body — a malformed body means zero inputs, not a crash */ }
        const texts = Array.isArray(input) ? input : [input];
        providerTexts.push(...texts);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: texts.map(() => unitVector()) }));
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve(srv));
    srv.setTimeout(hangGuardMsFor(__filename));
  });
}

function insertMem(content) {
  return brain.insertMemory({
    source: 'wp4-embed-v2-test', memory_type: 'observation', content,
    timestamp: '2026-11-03T00:00:00Z',
  }).id;
}

function insertKnowledge(subject, predicate, object) {
  return brain.insertKnowledge({
    subject, predicate, object, category: 'technical', confidence: 0.9, source: 'wp4-embed-v2-test',
  }).id;
}

/** Pin one row's replication clock: its origin machine and when it last changed. */
function setClock(entityType, id, { origin, updatedAt }) {
  const table = entityType === 'memory' ? 'memories' : 'knowledge';
  db.prepare(`
    INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id) VALUES (?, ?, ?, ?)
    ON CONFLICT(table_name, row_id) DO UPDATE SET updated_at = excluded.updated_at, origin_instance_id = excluded.origin_instance_id
  `).run(table, String(id), updatedAt, origin);
}

function vecBytes(table, rowid) {
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
  if (!exists) return null;
  const row = db.prepare(`SELECT embedding AS bytes FROM "${table}" WHERE rowid = ?`).get(rowid);
  return row ? Buffer.from(row.bytes) : null;
}

function clearAll() {
  db.exec('DELETE FROM memories; DELETE FROM knowledge; DELETE FROM embedding_map; DELETE FROM embedding_keys; DELETE FROM embedding_refs; DELETE FROM embedding_waits;');
  for (const table of [LEGACY_VEC, CAS_VEC]) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (exists) db.exec(`DELETE FROM "${table}"`);
  }
  for (const key of ['backfill:embed-v2:memory:cursor', 'backfill:embed-v2:knowledge:cursor', 'backfill:embed-v2:memory:stale-cursor', 'backfill:embed-v2:knowledge:stale-cursor', FALLBACK_KEY, 'backfill:phase', 'backfill:done', 'backfill:embed:cursor']) {
    brain.setKv(key, null);
  }
  providerTexts = [];
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-embed-v2-'));
  server = await startFakeOllama();
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  process.env.MEMDA_EMBEDDING_MODEL = MODEL;
  process.env.OLLAMA_BASE_URL = baseUrl;
  brain = require('../brain');
  embeddings = require('../embeddings');
  vectorStore = require('../embeddings/vector-store');
  backfillV2 = require('../embeddings/backfill-embed-v2');
  backfill = require('../loops/backfill');
  try { brain.closeDb(true); } catch { /* expected: no brain is open yet in a fresh test process */ }
  brain.initDb(path.join(dir, 'embed-v2.db'));
  assert.ok(brain.getDbPath().startsWith(dir), `expected an isolated DB, got ${brain.getDbPath()}`);
  brain.setOwner('name', 'TestOwner');
  embeddings._resetForTesting();
  vecReady = Boolean(await embeddings.createEmbeddingTables());
  db = brain.getDb();
  LOCAL_ID = String(require('../brain/brain-sync-store').localBrainInstanceId(db));
  assert.ok(LOCAL_ID.length > 0, 'the brain resolved its own instance id at boot');
});

after(() => {
  try { brain.closeDb(true); } catch { /* expected: the file's own db handle is already closed */ }
  if (server) { try { server.close(); } catch { /* expected: best-effort server shutdown */ } }
  delete process.env.MEMDA_EMBEDDING_MODEL;
  delete process.env.OLLAMA_BASE_URL;
  embeddings._resetForTesting();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

// --- One text, one provider call; a ref per entity, a key per address ----------

test('1,000 local memories / 600 distinct inputs ⇒ 600 provider texts, 1,000 refs, 600 keys, 1,000 legacy rows', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const DISTINCT = 600;
  const TOTAL = 1000;
  const ids = [];
  for (let i = 0; i < TOTAL; i += 1) ids.push(insertMem(`wp4 memory ${i % DISTINCT} with enough content to embed`));
  // All local: an empty origin means "this host", and the local identity is set anyway.
  setClock('memory', ids[0], { origin: LOCAL_ID, updatedAt: '2020-01-01T00:00:00.000Z' });

  const result = await backfillV2.embedSliceV2({ entityType: 'memory', limit: TOTAL });

  assert.equal(providerTexts.length, DISTINCT, `provider must see each distinct text once (${providerTexts.length})`);
  assert.equal(new Set(providerTexts).size, DISTINCT);
  assert.equal(result.computed, TOTAL, 'every entity resolved by a computed vector');
  assert.equal(result.deferred, 0);
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), TOTAL, 'one ref per entity');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys'), DISTINCT, 'one key per distinct address');
  assert.equal(count(`SELECT COUNT(*) c FROM "${CAS_VEC}"`), DISTINCT);
  assert.equal(count("SELECT COUNT(*) c FROM embedding_map WHERE model = ? AND entity_type = 'memory'", MODEL), TOTAL, 'legacy dual-write');
  assert.equal(count(`SELECT COUNT(*) c FROM "${LEGACY_VEC}"`), TOTAL);
});

// --- Another machine's row waits, then falls back after the grace window --

test('a foreign-origin row is deferred, then computed once past the 6 h grace window', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const id = insertMem('wp4 foreign-origin memory that waits for its owner');
  setClock('memory', id, { origin: FOREIGN_ID, updatedAt: '2026-11-03T00:00:00.000Z' });
  const row = db.prepare('SELECT id, content FROM memories WHERE id = ?').get(id);
  const now = Date.now();

  const first = await backfillV2.embedEntities('memory', [row], { now });
  assert.equal(first.deferred, 1, 'not computed while the origin sibling may still do it');
  assert.equal(first.computed, 0);
  assert.equal(providerTexts.length, 0, 'no provider call for a deferred row');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_waits'), 1, 'the wait is recorded locally');

  const second = await backfillV2.embedEntities('memory', [row], { now: now + GRACE_MS + 1 });
  assert.equal(second.fallbackComputed, 1, 'the grace fallback counted it');
  assert.equal(second.computed, 1);
  assert.equal(providerTexts.length, 1, 'exactly one text sent');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_waits'), 0, 'the wait row is removed once resolved');
  assert.equal(brain.getKv(FALLBACK_KEY), '1', 'kv gauge incremented by the number computed this way');
  const key = db.prepare('SELECT origin_instance_id AS origin FROM embedding_keys').get();
  assert.equal(key.origin, LOCAL_ID, 'a grace-fallback key is published by the box that computed it');
});

// --- An edit re-embeds; a second pass costs nothing ---------------------

test('editing a memory re-embeds exactly the new text on the next slice', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const id = insertMem('wp4 memory that will be edited later on');
  const created = await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
  assert.equal(created.computed, 1);
  assert.equal(providerTexts.length, 1);
  const oldRefHash = db.prepare('SELECT text_hash AS h FROM embedding_refs WHERE entity_id = ?').get(id).h;

  db.prepare('UPDATE memories SET content = ? WHERE id = ?').run('wp4 memory that WAS edited afterwards', id);
  const edited = await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
  assert.equal(edited.computed, 1, 'the stale ref is re-resolved');
  assert.equal(edited.linked, 1);
  assert.equal(providerTexts.length, 2, 'only the new text was sent');
  assert.equal(providerTexts[1], 'wp4 memory that WAS edited afterwards');
  const newHash = db.prepare('SELECT text_hash AS h FROM embedding_refs WHERE entity_id = ?').get(id).h;
  assert.ok(!Buffer.from(newHash).equals(Buffer.from(oldRefHash)), 'the ref points at the new address');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys'), 2);
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), 1, 'still exactly one ref for the row');
});

test('running the same slice twice makes 0 provider calls the second time', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  for (let i = 0; i < 5; i += 1) insertMem(`wp4 idempotence memory number ${i} with content`);
  const first = await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
  assert.equal(first.computed, 5);
  assert.equal(providerTexts.length, 5);
  const second = await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
  assert.equal(second.computed, 0);
  assert.equal(second.linked, 0);
  assert.equal(providerTexts.length, 5, 'the second run sent nothing');
  // The memory cursor is a real (text) cursor: the second slice is past the end and wraps to
  // '0' (done:false); the third is a full pass from the start that finds nothing (done:true).
  assert.equal(second.done, false, 'the pass past the end wraps the cursor first');
  const third = await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
  assert.equal(third.computed, 0);
  assert.equal(providerTexts.length, 5, 'the third run sent nothing');
  assert.equal(third.done, true, 'a full pass from 0 found nothing left to do');
});

// --- Adoption of the legacy store (no provider call) ---------------------------

test('a legacy vector is adopted byte-for-byte when the clock does not post-date it', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const content = 'wp4 legacy vector that should be adopted as-is';
  const id = insertMem(content);
  await embeddings.storeEmbedding(id, 'memory', unitVector());
  const legacyRow = db.prepare('SELECT rowid, created_at AS createdAt FROM embedding_map WHERE entity_id = ?').get(id);
  const legacyBytes = vecBytes(LEGACY_VEC, legacyRow.rowid);
  assert.ok(legacyBytes && legacyBytes.length === DIMS, 'the legacy int8 vector is stored');
  setClock('memory', id, { origin: LOCAL_ID, updatedAt: '2020-01-01T00:00:00.000Z' }); // before the vector

  const row = db.prepare('SELECT id, content FROM memories WHERE id = ?').get(id);
  const result = await backfillV2.embedEntities('memory', [row]);

  assert.equal(result.adopted, 1);
  assert.equal(result.computed, 0);
  assert.equal(providerTexts.length, 0, 'adoption never calls the provider');
  const key = db.prepare('SELECT rowid, origin_instance_id AS origin FROM embedding_keys').get();
  assert.equal(key.origin, LOCAL_ID, 'a local-origin row adopts as this box');
  const casBytes = vecBytes(CAS_VEC, key.rowid);
  assert.deepEqual(casBytes, legacyBytes, 'the CAS bytes are the legacy int8 bytes, byte for byte');
});

test('a clock after the vector means compute, not adopt — and the key carries the machine that computed it', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const id = insertMem('wp4 legacy vector that is post-dated by an edit');
  await embeddings.storeEmbedding(id, 'memory', unitVector());
  // This box's own row changed after the vector was written, so the stored bytes are stale:
  // recompute rather than adopt. (A foreign-origin row inside the grace window is deferred
  // instead — that is a different case, not this.)
  setClock('memory', id, { origin: LOCAL_ID, updatedAt: '2030-01-01T00:00:00.000Z' }); // after the vector

  const row = db.prepare('SELECT id, content FROM memories WHERE id = ?').get(id);
  const result = await backfillV2.embedEntities('memory', [row]);
  assert.equal(result.adopted, 0);
  assert.equal(result.computed, 1);
  assert.equal(providerTexts.length, 1, 'the stale legacy vector is recomputed');

  // A foreign-origin row that IS adoptable keeps the origin machine on its key (a box publishes
  // only keys whose origin is this box).
  clearAll();
  const id2 = insertMem('wp4 foreign-origin legacy vector adopted locally');
  await embeddings.storeEmbedding(id2, 'memory', unitVector());
  setClock('memory', id2, { origin: FOREIGN_ID, updatedAt: '2020-01-01T00:00:00.000Z' });
  const row2 = db.prepare('SELECT id, content FROM memories WHERE id = ?').get(id2);
  const adopted = await backfillV2.embedEntities('memory', [row2]);
  assert.equal(adopted.adopted, 1);
  assert.equal(providerTexts.length, 0);
  const key = db.prepare('SELECT origin_instance_id AS origin FROM embedding_keys').get();
  assert.equal(key.origin, FOREIGN_ID);
});

// --- Knowledge rows share the same path ---------------------------------------

test('three knowledge rows sharing one text make 1 key, 3 refs and 1 provider text', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const ids = [
    insertKnowledge('wp4 shared subject', 'shared predicate', 'shared object'),
    insertKnowledge('wp4 shared subject', 'shared predicate', 'shared object'),
    insertKnowledge('wp4 shared subject', 'shared predicate', 'shared object'),
  ];
  assert.equal(new Set(ids).size, 3);
  const rows = db.prepare(`SELECT rowid AS rid, id, subject, predicate, object FROM knowledge WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  assert.equal(rows.length, 3);

  const result = await backfillV2.embedEntities('knowledge', rows);
  assert.equal(result.computed, 3);
  assert.equal(providerTexts.length, 1, 'one text for three rows with the same address');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_keys'), 1);
  assert.equal(count("SELECT COUNT(*) c FROM embedding_refs WHERE entity_type = 'knowledge'"), 3);
  assert.equal(count("SELECT COUNT(*) c FROM embedding_map WHERE entity_type = 'knowledge'"), 3, 'legacy dual-write for knowledge too');
});

// --- Blank input is never sent, and still counts as an attempt ------------------

test('a blank-input memory is counted blank, never sent, and retired as a failed attempt', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  // insertMemory trims, so a whitespace-only row has to be written directly — which is exactly
  // what a peer's sync or an older writer can leave behind. length(content) = 12 clears the
  // candidate predicate; embeddingInput trims it to nothing and answers null.
  const blankId = insertMem('wp4 memory that becomes blank content later');
  db.prepare('UPDATE memories SET content = ? WHERE id = ?').run('            ', blankId);
  const realId = insertMem('wp4 memory stored beside the blank one');
  assert.equal(embeddingInput('memory', { content: '            ' }), null);
  assert.equal(count('SELECT COUNT(*) c FROM memories WHERE id = ? AND length(content) > 10', blankId), 1);

  const result = await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
  assert.equal(result.blank, 1, 'counted as blank');
  assert.equal(result.failedIds.includes(blankId), true, 'the slice reports it as a failed attempt');
  assert.equal(providerTexts.length, 1, 'only the real memory was sent');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs'), 1);
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs WHERE entity_id = ?', blankId), 0);

  // The real producer path (loops/backfill.js embedBatch) must translate that into a
  // markEmbedFailed so the eligibility predicate retires the row. Rewind the slice cursor
  // (the direct call above advanced it past both rows) so the producer re-finds the blank row.
  await backfillV2.resetCursor('memory');
  brain.setKv('backfill:phase', JSON.stringify({
    schemaVersion: 1, phase: 'embed',
    modelGeneration: embeddings.isAvailable() ? embeddings.getEmbeddingModel() : null,
  }));
  const tick = await backfill.runOnce({ phaseBudget: 1 });
  assert.equal(typeof tick.phase, 'string');
  assert.equal(count('SELECT embed_failed_count c FROM memories WHERE id = ?', blankId) >= 1, true,
    'the blank row carries an embed attempt so the predicate can retire it');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_refs WHERE entity_id = ?', realId), 1);
});

// --- A failed load of ../embeddings is a failure, not "nothing to do" -----------

// Both callers answer an empty result when the embeddings module is missing its functions, and
// the load used to swallow a MODULE_NOT_FOUND raised INSIDE ../embeddings: on the OSS
// destination a broken nested require read as "no work to do" for two syncs while a live bug
// stayed hidden. `../embeddings` ships in this package in every layout, so there is no
// legitimate "module absent" case and the load must propagate. `loadEmbeddings` is the seam
// that stands in for the require; the throw happens before any db or vec-table work, so this
// test needs neither sqlite-vec nor a provider.

test('a failed embeddings load propagates, instead of resolving to "nothing to do"', async () => {
  const loadError = Object.assign(new Error("Cannot find module './missing-dep'"), { code: 'MODULE_NOT_FOUND' });
  const isLoadError = (err) => err === loadError && err.code === 'MODULE_NOT_FOUND';
  backfillV2._setEmbedV2DepsForTesting({ loadEmbeddings: () => { throw loadError; } });
  try {
    await assert.rejects(
      () => backfillV2.embedSliceV2({ entityType: 'memory' }),
      isLoadError,
      'the slice must reject with the load error, not report an empty slice',
    );
    await assert.rejects(
      () => backfillV2.embedEntities('memory', [{ id: 'wp4-load-failure-row', content: 'wp4 text that must never be silently skipped' }]),
      isLoadError,
      'the batch resolver must reject with the load error too',
    );
  } finally {
    backfillV2._setEmbedV2DepsForTesting();
  }
});

// --- The stale scan is a bounded, kv-carried cursor ----------
//
// The slice no longer materializes the whole refs table: it reads one bounded page, keeps its
// place in kv across slices, and resets to '' when the page wraps. Seeded with refs whose
// hashes match their rows, so the scan finds nothing stale — this test is about the cursor,
// not staleness, and it costs no provider call.

test('a slice carries the stale-scan cursor in kv and resets it to \'\' when the page wraps', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const TOTAL = 2500; // > STALE_SCAN_PAGE (2000), so the first slice's page does not wrap
  const PAGE = vectorStore.STALE_SCAN_PAGE;
  const STALE_KEY = `${backfillV2.CURSOR_PREFIX}memory:stale-cursor`;
  const refs = [];
  const insert = db.prepare('INSERT INTO memories (id, source, memory_type, content, timestamp) VALUES (?, ?, ?, ?, ?)');
  db.transaction(() => {
    for (let i = 0; i < TOTAL; i += 1) {
      const id = `wp1c-${String(i).padStart(5, '0')}`;
      const content = `wp1 stale-cursor memory number ${i} with content`;
      insert.run(id, 'wp1-cas-cursor', 'observation', content, '2026-11-11T00:00:00Z');
      refs.push({ entityType: 'memory', entityId: id, hash: textHash(embeddingInput('memory', { content })) });
    }
  })();
  await vectorStore.linkRefs(MODEL_KEY, refs);
  assert.equal(brain.getKv(STALE_KEY), null, 'no stale cursor exists before the first slice');

  // Every row already has a ref, so there is no candidate work: the slice still runs the scan.
  await backfillV2.embedSliceV2({ entityType: 'memory', limit: TOTAL });
  const afterFirst = brain.getKv(STALE_KEY);
  assert.equal(afterFirst, refs[PAGE - 1].entityId, 'the first page stops at pageSize and stores where to resume');
  assert.notEqual(afterFirst, '', 'a page that did not wrap keeps its place');

  await backfillV2.embedSliceV2({ entityType: 'memory', limit: TOTAL });
  assert.equal(brain.getKv(STALE_KEY), '', 'the wrap resets the cursor to the start of the table');

  // The reset restarts the cycle: the next slice begins a fresh pass and advances again.
  await backfillV2.embedSliceV2({ entityType: 'memory', limit: TOTAL });
  assert.equal(brain.getKv(STALE_KEY), refs[PAGE - 1].entityId, 'a fresh pass advances from the top again');
});
