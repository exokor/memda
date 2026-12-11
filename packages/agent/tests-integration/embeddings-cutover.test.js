'use strict';

// Acceptance tests for the embeddings cutover — the CUTOVER.
//
//   1. Reads flip onto the content-addressed store ONLY on evidence — both replicated types
//      covered (cas >= legacy), at least one row served per type, and a completed memory full
//      pass (kv `embeddings:cas:full_pass_done:<modelKey>`) — and the flip is what makes
//      searches answer from the store.
//   2. After the flip the legacy dual-write stops, `countUnembedded` counts refs, and
//      hasEmbedding/getEmbeddingStats answer from the store while prompt rows stay legacy.
//   3. `retireLegacyRows` is owner-gated by kv `embeddings:cas:retire_legacy`, runs in
//      bounded batches, and never touches prompt/session_analysis rows.
//   4. The setup route reports the `cas` block and embeddings.js did not grow past its freeze ceiling.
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

let brain;
let embeddings;
let backfillV2;
let backfill;
let backfillPredicate;
let casCutover;

const MODEL = 'nomic-embed-text';
const DIMS = 768;
const MODEL_KEY = 'ollama/nomic-embed-text@768:int8';
const CAS_VEC = 'embedding_cas_vec_ollama';
const LEGACY_VEC = 'embedding_vec_ollama';
// The retired Google model (embeddings.js:235/:252 keeps its registry entry so its legacy
// rows can be deleted). Spelled here rather than imported: the test asserts the kv/cutover
// contract, not cas-cutover's internal constant.
const RETIRED_MODEL = 'text-embedding-004';

let dir;
let db;
let vecReady = false;
let server = null;
let providerTexts = [];
// This box's own instance id, resolved in before() from the same function the capture triggers
// stamp into brain_row_clock (`brain/brain-sync-store.localBrainInstanceId`). Overwriting the
// kv identity after boot would desync it from brain_local_identity (what the triggers read),
// so the test uses the boot value rather than inventing one.
let LOCAL_ID = '';

// --- helpers -----------------------------------------------------------------------

const count = (sql, ...params) => db.prepare(sql).get(...params).c;

/**
 * A one-hot unit vector: 'unit' int8 quantisation (what both the legacy and the CAS table
 * bind with) maps it to [127, 0, …] exactly, so distance to itself is 0 and distance to a
 * different one-hot axis is strictly positive — a deterministic top-k without any provider.
 */
function oneHot(axis) {
  const v = new Array(DIMS).fill(0);
  v[axis] = 1;
  return v;
}
const HOT = 0;   // the "group A" axis: the query vector, and the 10 rows it must find
const COLD = 1;  // everything else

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
        res.end(JSON.stringify({ embeddings: texts.map(() => oneHot(COLD)) }));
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
    source: 'wp6-cutover-test', memory_type: 'observation', content,
    timestamp: '2026-11-04T00:00:00Z',
  }).id;
}

function insertKnowledge(subject, predicate, object) {
  return brain.insertKnowledge({
    subject, predicate, object, category: 'technical', confidence: 0.9, source: 'wp6-cutover-test',
  }).id;
}

/**
 * Seed a legacy vector the way today's writer does (embedding_map + embedding_vec_<key>),
 * then pin the row's replication clock back before it.
 *
 * The capture triggers stamp brain_row_clock at insert time with millisecond precision
 * (`2026-11-04T11:12:08.942Z`) while embedding_map.created_at comes from SQLite's
 * second-precision datetime('now') — so a freshly seeded row ALWAYS looks
 * edited-since-embedded and would be recomputed instead of adopted. Backdating the clock is
 * the same seam tests-integration/backfill-embed-v2.test.js uses for its adoption cases.
 */
async function seedLegacy(entityId, entityType, vector) {
  await embeddings.storeEmbedding(entityId, entityType, vector);
  setClock(entityType, entityId, '2020-01-01T00:00:00.000Z');
}

/** Pin one row's replication clock: its origin machine and when it last changed. */
function setClock(entityType, id, updatedAt) {
  const table = entityType === 'memory' ? 'memories' : 'knowledge';
  db.prepare(`
    INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id) VALUES (?, ?, ?, ?)
    ON CONFLICT(table_name, row_id) DO UPDATE SET updated_at = excluded.updated_at, origin_instance_id = excluded.origin_instance_id
  `).run(table, String(id), updatedAt, LOCAL_ID);
}

/** A legacy embedding_map row with no vec-table companion (the retired model has none here). */
function insertLegacyMapRow(entityId, entityType, model) {
  db.prepare('INSERT INTO embedding_map (entity_id, entity_type, model, created_at) VALUES (?, ?, ?, ?)')
    .run(entityId, entityType, model, new Date().toISOString());
}

function legacyMemoryRows() { return count("SELECT COUNT(*) c FROM embedding_map WHERE model = ? AND entity_type = 'memory'", MODEL); }
function legacyKnowledgeRows() { return count("SELECT COUNT(*) c FROM embedding_map WHERE model = ? AND entity_type = 'knowledge'", MODEL); }
function refRows(entityType = null) {
  return entityType
    ? count('SELECT COUNT(*) c FROM embedding_refs WHERE model_key = ? AND entity_type = ?', MODEL_KEY, entityType)
    : count('SELECT COUNT(*) c FROM embedding_refs WHERE model_key = ?', MODEL_KEY);
}

function clearAll() {
  db.exec('DELETE FROM memories; DELETE FROM knowledge; DELETE FROM embedding_map; DELETE FROM embedding_keys; DELETE FROM embedding_refs; DELETE FROM embedding_waits;');
  for (const table of [LEGACY_VEC, CAS_VEC]) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (exists) db.exec(`DELETE FROM "${table}"`);
  }
  for (const key of [
    `embeddings:cas:reads:${MODEL_KEY}`,
    `embeddings:cas:full_pass_done:${MODEL_KEY}`,
    'embeddings:cas:retire_legacy',
    'backfill:embed-v2:memory:cursor', 'backfill:embed-v2:knowledge:cursor',
    'embeddings:fallback_computed', 'backfill:phase', 'backfill:done', 'backfill:embed:cursor',
  ]) {
    brain.setKv(key, null);
  }
  // status() serves the cached coverage block; a fresh fixture must not inherit
  // a prior test's cached counts.
  casCutover._resetCoverageCacheForTests();
  providerTexts = [];
}

const readsOn = () => brain.getKv(`embeddings:cas:reads:${MODEL_KEY}`) === '1';
const fullPassOn = () => brain.getKv(`embeddings:cas:full_pass_done:${MODEL_KEY}`) === '1';
const retireArmed = () => brain.getKv('embeddings:cas:retire_legacy') === '1';

/** Drive the memory slice until it reports a completed pass (or give up). */
async function driveMemoryToDone(max = 12) {
  for (let i = 0; i < max; i += 1) {
    const slice = await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
    if (slice.done) return true;
  }
  return false;
}

/**
 * The covered fixture: `memories` local rows with legacy vectors, `knowledge` knowledge rows
 * with legacy vectors. The knowledge slice adopts them all, then the memory pass reaches
 * `done` and cas-cutover flips the flag. Returns the ids.
 */
async function activatedFixture({ memories = 6, knowledge = 4 } = {}) {
  const memIds = [];
  for (let i = 0; i < memories; i += 1) {
    const id = insertMem(`wp6 covered memory number ${i} with enough content to embed`);
    await seedLegacy(id, 'memory', oneHot(HOT));
    memIds.push(id);
  }
  const knIds = [];
  for (let i = 0; i < knowledge; i += 1) {
    const id = insertKnowledge(`wp6 covered subject ${i}`, 'is embedded for', `covered object ${i}`);
    await seedLegacy(id, 'knowledge', oneHot(HOT));
    knIds.push(id);
  }
  const knSlice = await backfillV2.embedSliceV2({ entityType: 'knowledge', limit: 200 });
  assert.equal(knSlice.linked, knowledge, 'every knowledge row adopted its legacy vector into the store');
  assert.equal(await driveMemoryToDone(), true, 'the memory slice reported a completed pass');
  assert.equal(fullPassOn(), true, 'the full pass was recorded');
  assert.equal(readsOn(), true, 'the store covered both types, so the read flag is on');
  return { memIds, knIds };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-cas-cutover-'));
  server = await startFakeOllama();
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  process.env.MEMDA_EMBEDDING_MODEL = MODEL;
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  brain = require('../brain');
  embeddings = require('../embeddings');
  backfillV2 = require('../embeddings/backfill-embed-v2');
  backfill = require('../loops/backfill');
  backfillPredicate = require('../loops/backfill-predicate');
  casCutover = require('../embeddings/cas-cutover');
  try { brain.closeDb(true); } catch { /* expected: no brain is open yet in a fresh test process */ }
  brain.initDb(path.join(dir, 'cas-cutover.db'));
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

// --- The flip, and the searches it moves ----------------------------------------

test('100 memories / 20 knowledge — flag off, then ON after the full pass, and the top-10 is 100% the same rows from the store', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();

  const HOT_MEMORIES = 10;
  const memIds = [];
  for (let i = 0; i < 100; i += 1) {
    const id = insertMem(`wp6 cutover memory number ${i} with enough content to embed here`);
    // The first 10 sit exactly on the query axis, the rest on the other one — a deterministic
    // top-10 set that both the legacy lookup and the store lookup must agree on.
    await seedLegacy(id, 'memory', oneHot(i < HOT_MEMORIES ? HOT : COLD));
    memIds.push(id);
  }
  const knIds = [];
  for (let i = 0; i < 20; i += 1) {
    const id = insertKnowledge(`wp6 cutover subject ${i}`, 'is embedded for', `cutover object ${i}`);
    await seedLegacy(id, 'knowledge', oneHot(i < 5 ? HOT : COLD));
    knIds.push(id);
  }

  // The shipping state: nothing has flipped, and the legacy table answers.
  assert.equal(readsOn(), false, 'the read flag starts unset');
  assert.equal(fullPassOn(), false);
  const legacyTop = embeddings.searchSimilarMemories(oneHot(HOT), 10);
  assert.equal(legacyTop.length, 10);
  const legacyIds = legacyTop.map((row) => row.id).sort();
  assert.deepEqual(legacyIds, memIds.slice(0, HOT_MEMORIES).sort(), 'the legacy path returns the 10 on-axis memories');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_map'), 120, 'the legacy table is whole before the flip');

  // Knowledge first (coverage needs both types), then the memory pass that reaches `done`.
  const knSlice = await backfillV2.embedSliceV2({ entityType: 'knowledge', limit: 100 });
  assert.equal(knSlice.linked, 20, 'all 20 knowledge rows adopted their legacy vectors');
  assert.equal(knSlice.computed, 0, 'adoption never calls the provider');
  assert.equal(await driveMemoryToDone(), true, 'a full memory pass from 0 found nothing left to do');

  assert.equal(fullPassOn(), true, 'the done pass recorded the full pass');
  assert.equal(readsOn(), true, 'both types were covered (100/100 and 20/20), so the flag flipped');
  assert.equal(providerTexts.length, 0, 'every row was adopted — no text ever left the box');
  assert.equal(legacyMemoryRows(), 100, 'the flip deletes nothing on its own');
  assert.equal(legacyKnowledgeRows(), 20);
  assert.equal(retireArmed(), false, 'retirement is a separate, owner-set flag');

  // The same query, now answered from the store.
  const storeTop = embeddings.searchSimilarMemories(oneHot(HOT), 10);
  assert.equal(storeTop.length, 10, 'the store answers the same top-10');
  const storeIds = storeTop.map((row) => row.id).sort();
  const overlap = storeIds.filter((id) => legacyIds.includes(id)).length;
  assert.equal(overlap, 10, `top-10 overlap must be 100% (was ${overlap}/10)`);
  assert.deepEqual(storeIds, legacyIds, 'the store returns exactly the rows the legacy table did');

  // Knowledge reads moved too, and the ref counts match the legacy counts row for row.
  const knStoreTop = embeddings.searchSimilarKnowledge(oneHot(HOT), 5);
  assert.equal(knStoreTop.length, 5);
  assert.deepEqual(knStoreTop.map((row) => row.id).sort(), knIds.slice(0, 5).sort());
  assert.equal(refRows('memory'), 100);
  assert.equal(refRows('knowledge'), 20);

  // The coverage block the switch was decided on is the setup route's, too.
  const cov = casCutover.coverage(db, { modelKey: MODEL_KEY, modelName: MODEL });
  assert.deepEqual(cov, { memory: { cas: 100, legacy: 100 }, knowledge: { cas: 20, legacy: 20 } });
});

// --- No flip without coverage ----------------------------------------------------

test('knowledge cas 19 / legacy 20 keeps the flag off even after a full memory pass', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();

  for (let i = 0; i < 3; i += 1) {
    const id = insertMem(`wp6 partial memory number ${i} with enough content to embed here`);
    await seedLegacy(id, 'memory', oneHot(HOT));
  }
  for (let i = 0; i < 20; i += 1) {
    const id = insertKnowledge(`wp6 partial subject ${i}`, 'is embedded for', `partial object ${i}`);
    await seedLegacy(id, 'knowledge', oneHot(HOT));
  }

  // Adopt only 19 of the 20 knowledge rows: the legacy table covers one more row than the
  // store does, which is exactly the state that must NOT flip (`reads` would drop a row).
  const knSlice = await backfillV2.embedSliceV2({ entityType: 'knowledge', limit: 19 });
  assert.equal(knSlice.linked, 19);
  assert.equal(await driveMemoryToDone(), true, 'the memory slice still completed its full pass');

  assert.equal(fullPassOn(), true, 'the done pass was recorded — the guard is coverage, not the pass');
  assert.equal(readsOn(), false, 'knowledge cas 19 < legacy 20 must not flip the flag');
  assert.equal(refRows('knowledge'), 19);
  assert.equal(legacyKnowledgeRows(), 20);

  // And the pre-flip read path is still the legacy one, so nothing was lost.
  assert.equal(embeddings.searchSimilarKnowledge(oneHot(HOT), 50).length, 20, 'legacy reads still see all 20');
});

// --- After the flip, writes go to the store only ---------------------------------

test('a memory written after the flip gets a ref and no legacy row, and countUnembedded counts refs', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const { memIds } = await activatedFixture({ memories: 4, knowledge: 3 });
  const legacyBefore = legacyMemoryRows();
  assert.equal(legacyBefore, 4);
  assert.equal(providerTexts.length, 0);

  const newId = insertMem('wp6 memory written after the read switch flipped over');
  const slice = await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
  assert.equal(slice.computed, 1, 'an unadoptable row is computed');
  assert.equal(providerTexts.length, 1, 'exactly one provider call for it');
  assert.equal(refRows('memory'), 5, 'the new row has a content-addressed ref');
  assert.equal(legacyMemoryRows(), legacyBefore, 'the dual-write stopped: no legacy row was added');

  // The predicate now counts refs: the new row IS embedded for the store even though the
  // legacy table has never heard of it.
  assert.equal(backfillPredicate.countUnembedded(db, MODEL, { useRefs: true, modelKey: MODEL_KEY }), 0,
    'refs anti-join: nothing is left unembedded');
  assert.equal(backfillPredicate.countUnembedded(db, MODEL), 1,
    'the legacy anti-join still reports the store-only row (which is why the flag had to flip)');
  assert.equal(backfill.countUnembeddedExact(), 0, 'loops/backfill.js derives the ref predicate from the flag');

  // A row with a ref but no legacy companion is not re-found by the next pass.
  const next = await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
  assert.equal(next.computed + next.adopted + next.linked, 0, 'the store-only row is not re-embedded');
  assert.equal(providerTexts.length, 1);
  assert.equal(memIds.length, 4);
  assert.notEqual(newId, null);
});

// --- hasEmbedding / getEmbeddingStats answer from the store -----------------------

test('hasEmbedding/getEmbeddingStats are store-based for memory+knowledge and unchanged for prompt rows', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();

  // Pre-flip parity: the legacy answers, so the numbers below can be compared like for like.
  const legacyMem = insertMem('wp6 stats memory before the cutover flipped over');
  await seedLegacy(legacyMem, 'memory', oneHot(HOT));
  const legacyPrompt = 'wp6-prompt-stats-1';
  await seedLegacy(legacyPrompt, 'prompt', oneHot(HOT));
  const before = embeddings.getEmbeddingStats();
  assert.deepEqual(before, { total: 2, memories: 1, knowledge: 0, model: MODEL });

  clearAll();
  const { memIds, knIds } = await activatedFixture({ memories: 4, knowledge: 3 });
  const promptId = 'wp6-prompt-stats-2';
  await seedLegacy(promptId, 'prompt', oneHot(HOT)); // a prompt row is never the store's business

  assert.equal(embeddings.hasEmbedding(memIds[0], 'memory'), true);
  assert.equal(embeddings.hasEmbedding(knIds[0], 'knowledge'), true);
  assert.equal(embeddings.hasEmbedding(promptId, 'prompt'), true, 'a prompt row still answers from the legacy table');

  // A store-only memory (no legacy row at all) opens the gap between the two answers.
  const storeOnly = insertMem('wp6 store-only memory with enough content to embed here');
  await backfillV2.embedSliceV2({ entityType: 'memory', limit: 50 });
  assert.equal(embeddings.hasEmbedding(storeOnly, 'memory'), true, 'the store answers for a row the legacy table lacks');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_map WHERE entity_id = ?', storeOnly), 0);

  const stats = embeddings.getEmbeddingStats();
  assert.equal(stats.memories, 5, 'memories counted from the refs (4 flipped + 1 store-only)');
  assert.equal(stats.knowledge, 3, 'knowledge counted from the refs');
  assert.equal(stats.model, MODEL);
  assert.equal(stats.total, 5 + 3 + 1, 'total = refs for both replicated types + the legacy prompt row');
  assert.equal(legacyMemoryRows(), 4, 'the legacy memory count is 4 — the store answer is not the legacy one');

  // getAllEmbeddingStats keeps the same shape, with the active model corrected to the store.
  const all = embeddings.getAllEmbeddingStats();
  assert.equal(all[MODEL], stats.total, 'the active model reports the store totals');

  // An entity type the store does not serve never gets the store answer.
  assert.equal(embeddings.hasEmbedding(promptId, 'session_analysis'), false);
  assert.equal(count("SELECT COUNT(*) c FROM embedding_map WHERE entity_type = 'prompt'"), 1, 'the prompt row is untouched');
});

// --- owner-gated retirement ------------------------------------------------------

test('no deletion across done passes while retire_legacy is unset; armed, it deletes the superseded rows in bounded batches', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const { memIds, knIds } = await activatedFixture({ memories: 5, knowledge: 4 });

  // A prompt row and a session_analysis row for the ACTIVE model: neither is replicated, so
  // neither is the store's business, whatever the flags say.
  await seedLegacy('wp6-retire-prompt', 'prompt', oneHot(HOT));
  await seedLegacy('wp6-retire-session', 'session_analysis', oneHot(HOT));
  // Superseded rows of the retired Google model (it has no vec table on this box).
  for (let i = 0; i < 3; i += 1) insertLegacyMapRow(`wp6-retired-memory-${i}`, 'memory', RETIRED_MODEL);
  // ...and one prompt row of the retired model, which must ALSO survive: the invariant
  // "never touches prompt/session_analysis" outranks "all rows of the retired model".
  insertLegacyMapRow('wp6-retired-prompt', 'prompt', RETIRED_MODEL);

  const memBefore = legacyMemoryRows();
  const knBefore = legacyKnowledgeRows();
  const totalBefore = count('SELECT COUNT(*) c FROM embedding_map');
  const searchBefore = embeddings.searchSimilarMemories(oneHot(HOT), 10).map((row) => row.id).sort();
  assert.equal(searchBefore.length, 5);
  assert.equal(retireArmed(), false);

  // Several more done passes with the owner flag unset: nothing is deleted, ever.
  for (let i = 0; i < 3; i += 1) assert.equal(await driveMemoryToDone(), true, `done pass ${i + 1}`);
  assert.equal(count('SELECT COUNT(*) c FROM embedding_map'), totalBefore, 'unarmed retirement deletes nothing');
  assert.equal(legacyMemoryRows(), memBefore);

  // Arm it: the next done pass runs one bounded sweep.
  brain.setKv('embeddings:cas:retire_legacy', '1');
  assert.equal(await driveMemoryToDone(), true);

  assert.equal(legacyMemoryRows(), 0, 'every active-model memory legacy row is gone');
  assert.equal(legacyKnowledgeRows(), 0, 'every active-model knowledge legacy row is gone');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_map WHERE model = ?', RETIRED_MODEL), 1,
    'the memory rows of the retired model went; its prompt row stayed');
  assert.equal(count("SELECT COUNT(*) c FROM embedding_map WHERE entity_type IN ('prompt', 'session_analysis')"), 3,
    'the prompt and session_analysis rows of the active model are untouched');
  assert.equal(count('SELECT COUNT(*) c FROM embedding_map WHERE entity_type = ?', 'prompt'), 2);
  assert.equal(count("SELECT COUNT(*) c FROM embedding_map WHERE entity_type = 'session_analysis'"), 1);

  // Searches are unaffected: reads were already content-addressed.
  assert.deepEqual(embeddings.searchSimilarMemories(oneHot(HOT), 10).map((row) => row.id).sort(), searchBefore);
  assert.equal(refRows('memory'), 5);
  assert.equal(refRows('knowledge'), 4);
  assert.equal(memIds.length, 5);
  assert.equal(knIds.length, 4);

  // Bounded batches: a fresh set of superseded rows goes in `batch`-sized chunks.
  for (let i = 0; i < 5; i += 1) insertLegacyMapRow(`wp6-chunked-memory-${i}`, 'memory', MODEL);
  const swept = await casCutover.retireLegacyRows({ batch: 2 });
  assert.equal(swept.deleted, 5, 'all five went');
  assert.ok(swept.batches >= 3, `five rows at batch=2 must take more than one batch (took ${swept.batches})`);
  assert.equal(count("SELECT COUNT(*) c FROM embedding_map WHERE entity_id LIKE 'wp6-chunked-memory-%'"), 0);

  // The status block the setup page reports knows about the arming.
  const status = casCutover.status();
  assert.equal(status.modelKey, MODEL_KEY);
  assert.equal(status.readsActive, true);
  assert.equal(status.retireLegacy, true);
  assert.deepEqual(status.coverage, { memory: { cas: 5, legacy: 0 }, knowledge: { cas: 4, legacy: 0 } });
});

// --- No growth, and the setup route reports the block -----------------------------

test('embeddings.js did not grow past its freeze ceiling and GET /api/memda/setup/embeddings carries the cas block', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  await activatedFixture({ memories: 2, knowledge: 2 });
  brain.setKv('embeddings:cas:retire_legacy', '1');

  // "Did not grow" is judged against this tree's OWN freeze ledger (lint/file-size-freeze.json), never a
  // literal count: the OSS export carries embeddings.js as an A4 split entry with a different physical
  // size, and its ledger records that. With no ledger entry the file is under the global cap, which the
  // file-size lint itself enforces.
  const source = fs.readFileSync(path.join(__dirname, '..', 'embeddings.js'), 'utf8');
  const lines = source.split('\n').length - 1;
  const frozen = (JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lint', 'file-size-freeze.json'), 'utf8')).files || {})['embeddings.js'];
  if (frozen !== undefined) assert.ok(lines <= frozen, `embeddings.js grew (${lines} lines > frozen ${frozen}): the store-backed reads must ride the existing export line`);

  const { handleSetupApi } = require('../http/setup-api');
  const captured = {};
  const res = {
    writeHead(status, headers) { captured.status = status; captured.headers = headers; return this; },
    end(chunk) { captured.body = chunk; if (captured.resolve) captured.resolve(); },
  };
  const done = new Promise((resolve) => { captured.resolve = resolve; });
  const handled = handleSetupApi(
    { method: 'GET', url: '/api/memda/setup/embeddings', headers: {} },
    res,
    new URL('http://127.0.0.1/api/memda/setup/embeddings'),
    {
      apiRead: async () => ({ totalMemories: 0, byModel: {} }),
      brain,
      ensureBrainInit: () => true,
    },
  );
  assert.equal(handled, true, 'the route handled the request');
  await done;

  assert.equal(captured.status, 200);
  const body = JSON.parse(captured.body);
  assert.equal(body.error, undefined, `route errored: ${body.error}`);
  assert.ok(body.cas && typeof body.cas === 'object', 'the response carries a cas block');
  assert.equal(body.cas.readsActive, true);
  assert.equal(body.cas.retireLegacy, true);
  assert.equal(body.cas.modelKey, MODEL_KEY);
  assert.deepEqual(body.cas.coverage, { memory: { cas: 2, legacy: 2 }, knowledge: { cas: 2, legacy: 2 } });
});

// --- status() serves the cached coverage block ---------------------------

function withCoverageFlag(value, fn) {
  const saved = process.env.MEMDA_EMBED_COVERAGE_CACHE;
  process.env.MEMDA_EMBED_COVERAGE_CACHE = value;
  try { return fn(); } finally {
    if (saved === undefined) delete process.env.MEMDA_EMBED_COVERAGE_CACHE;
    else process.env.MEMDA_EMBED_COVERAGE_CACHE = saved;
  }
}

test('N status calls trigger at most one coverage scan, and the cache age is reported', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  await activatedFixture({ memories: 3, knowledge: 2 });

  withCoverageFlag('1', () => {
    const before = casCutover._coverageScanCountForTests();
    const first = casCutover.status();
    for (let i = 0; i < 20; i += 1) casCutover.status();
    const scans = casCutover._coverageScanCountForTests() - before;
    assert.equal(scans, 1, `expected exactly one coverage scan across 21 status calls, got ${scans}`);
    assert.deepEqual(first.coverage, { memory: { cas: 3, legacy: 3 }, knowledge: { cas: 2, legacy: 2 } });

    const later = casCutover.status();
    assert.equal(typeof later.coverageAgeMs, 'number', 'the status block reports the cache age');
    assert.ok(later.coverageAgeMs >= 0, 'a served cache has a non-negative age');
    assert.deepEqual(later.coverage, first.coverage, 'the cached block is served unchanged');
  });
});

test('control: flag OFF scans on every status call (5 calls -> 5 scans)', async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  await activatedFixture({ memories: 1, knowledge: 1 });

  withCoverageFlag('0', () => {
    const before = casCutover._coverageScanCountForTests();
    for (let i = 0; i < 5; i += 1) casCutover.status();
    assert.equal(casCutover._coverageScanCountForTests() - before, 5);
  });
});
