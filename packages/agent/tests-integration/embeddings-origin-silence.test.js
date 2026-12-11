'use strict';

// Acceptance tests: the two defects in the rollout path.
//
//   1. MASS DUPLICATE COMPUTE. After a deploy the hub adopts a large legacy nomic vector set
//      and publishes it over the feed for a while. A member that first-sees a hub-origin row without
//      a key would otherwise compute it itself after the 6 h grace window — exactly the double
//      work the rule forbids. Rule (refined): a foreign-origin row is computed here only when it has
//      waited ≥ grace AND its origin has been SILENT (no `embedding_keys` entry from it applied
//      here within the last grace window — or ever, for an origin that never publishes).
//   2. ADOPTION AT COMPUTE SPEED. Adoption and CAS hits make no provider call, so one embedBatch
//      call keeps slicing while the work is cheap instead of stopping at 200 rows per 30 s tick.
//
// Isolated temp brain (never the live DB), nomic-embed-text → key 'ollama', 768d int8 — pinned
// with MEMDA_EMBEDDING_MODEL so getModelConfig() takes the env branch. The provider is a FAKE
// Ollama HTTP server that COUNTS every text it is sent; OLLAMA_BASE_URL points at it and no real
// Ollama is ever contacted, started, or required.
//
// The sqlite-vec guard is per test body (`t.skip`), never a `{ skip: !ready }` option: an option
// object is read when the test is REGISTERED, before before() has measured readiness. Every env
// write and every brain-module require lives inside before() (env-mutation lint).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { modelKeyFor } = require('../embeddings/embedding-input');

let brain;
let embeddings;
let vectorStore;
let vectorSync;
let v2;
let backfillV2;
let backfill;

const MODEL = 'nomic-embed-text';
const DIMS = 768;
const MODEL_KEY = modelKeyFor({ name: MODEL, provider: 'ollama', key: 'ollama', dimensions: DIMS, quantize: 'int8' });
const LEGACY_VEC = 'embedding_vec_ollama';
const ORIGIN_KV_PREFIX = 'embeddings:origin_last_key:';
// The publishing origin (the hub) and one that never publishes (a box with no Ollama).
const HUB = 'origin-silence-hub';
const NEVER = 'origin-silence-never';
let LOCAL_ID = '';
const HOUR_MS = 60 * 60 * 1000;
const GRACE_MS = 6 * HOUR_MS;
// Injected via the env override so one embedBatch call is bounded (the adoption test needs to observe the
// budget stopping the cheap run rather than the corpus running out).
const CHEAP_BUDGET_MS = 3000; // generous: the assertion is "more than one slice, bounded", not a speed test

let dir;
let db;
let vecReady = false;
let server = null;
let providerTexts = [];

// --- helpers -----------------------------------------------------------------------

const count = (sql, ...params) => db.prepare(sql).get(...params).c;

/** Deterministic unit-norm vector (1/sqrt(768) each) — the shape nomic's int8 table wants. */
function unitVector() { return new Array(DIMS).fill(1 / Math.sqrt(DIMS)); }

function startFakeOllama() {
  const srv = http.createServer((req, res) => {
    // One connection per request. With keep-alive, a loaded host can let the client reuse a pooled
    // socket just as this server's idle timeout closes it: the next /api/embed fails with
    // ECONNRESET and the slice sends nothing.
    res.setHeader('Connection', 'close');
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
    source: 'origin-silence-test', memory_type: 'observation', content,
    timestamp: '2026-11-04T00:00:00Z',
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

/** One `embedding_keys` feed entry for `origin`, addressed `<model_key>|<sha256(seed)>`. */
function keyEntry(origin, originSeq, seed, atIso) {
  const hash = crypto.createHash('sha256').update(`origin-silence:${origin}:${seed}`).digest();
  return {
    table: vectorSync.EMBEDDING_KEYS_TABLE,
    rowId: `${MODEL_KEY}|${hash.toString('hex')}`,
    origin,
    originSeq,
    updatedAt: atIso,
    deleted: 0,
    payload: {
      model_key: MODEL_KEY,
      text_hash: hash.toString('hex'),
      origin_instance_id: origin,
      created_at: atIso,
      vector_b64: Buffer.alloc(DIMS, 9).toString('base64'),
    },
  };
}

/** Bulk-seed the legacy per-row store for `ids`, so every row is adoptable (no provider call). */
function seedLegacyVectors(ids) {
  const bytes = Buffer.alloc(DIMS, 3);
  const insertMap = db.prepare("INSERT INTO embedding_map(entity_id, entity_type, model, created_at) VALUES (?, 'memory', ?, datetime('now'))");
  const insertVec = db.prepare(`INSERT INTO "${LEGACY_VEC}"(rowid, embedding) VALUES (?, vec_int8(?))`);
  db.transaction(() => {
    for (const id of ids) {
      const info = insertMap.run(id, MODEL);
      insertVec.run(BigInt(info.lastInsertRowid), bytes);
    }
  })();
  // The adoption rule refuses a row whose clock post-dates the vector; datetime('now') truncates
  // to the second, so park every clock safely before it.
  db.prepare("UPDATE brain_row_clock SET updated_at = '2020-01-01T00:00:00.000Z' WHERE table_name = 'memories'").run();
}

function waitRows() { return count('SELECT COUNT(*) c FROM embedding_waits'); }

function originKvRows() {
  return db.prepare(`SELECT key, value FROM kv_store WHERE key LIKE '${ORIGIN_KV_PREFIX}%' ORDER BY key ASC`).all();
}

/** Drive one embed phase through the real producer (loops/backfill.js), counting its slices. */
async function runEmbedPhaseOnce(tracker) {
  await backfillV2.resetCursor('memory');
  brain.setKv('backfill:phase', JSON.stringify({
    schemaVersion: 1, phase: 'embed',
    modelGeneration: embeddings.isAvailable() ? embeddings.getEmbeddingModel() : null,
  }));
  const original = backfillV2.embedSliceV2;
  backfillV2.embedSliceV2 = async (options) => {
    const start = Date.now();
    const result = await original(options);
    tracker.push(Date.now() - start);
    return result;
  };
  try {
    return await backfill.runOnce({ phaseBudget: 1 });
  } finally {
    backfillV2.embedSliceV2 = original;
  }
}

function clearAll() {
  db.exec('DELETE FROM memories; DELETE FROM knowledge; DELETE FROM embedding_map; DELETE FROM embedding_keys; DELETE FROM embedding_refs; DELETE FROM embedding_waits;');
  for (const table of [LEGACY_VEC, vectorStore.casVecTableName({ name: MODEL, key: 'ollama', dimensions: DIMS, quantize: 'int8' })]) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
    if (exists) db.exec(`DELETE FROM "${table}"`);
  }
  db.prepare(`DELETE FROM kv_store WHERE key LIKE '${ORIGIN_KV_PREFIX}%'`).run();
  for (const key of ['backfill:embed-v2:memory:cursor', 'embeddings:fallback_computed', 'backfill:phase', 'backfill:done', 'backfill:embed:cursor']) {
    brain.setKv(key, null);
  }
  providerTexts = [];
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-origin-silence-'));
  server = await startFakeOllama();
  process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
  process.env.MEMDA_EMBEDDING_MODEL = MODEL;
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.MEMDA_EMBED_CHEAP_BUDGET_MS = String(CHEAP_BUDGET_MS);
  brain = require('../brain');
  embeddings = require('../embeddings');
  vectorStore = require('../embeddings/vector-store');
  vectorSync = require('../embeddings/vector-sync');
  v2 = require('../brain/brain-sync-v2');
  backfillV2 = require('../embeddings/backfill-embed-v2');
  backfill = require('../loops/backfill');
  try { brain.closeDb(true); } catch { /* expected: no brain is open yet in a fresh test process */ }
  brain.initDb(path.join(dir, 'origin-silence.db'));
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
  delete process.env.MEMDA_EMBED_CHEAP_BUDGET_MS;
  embeddings._resetForTesting();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

// --- A publishing origin holds the fallback back ---------------------------------

test('a waited-out row stays deferred while its origin is publishing, and computes once it goes silent', { timeout: hangGuardMsFor(__filename) || 300000 }, async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const T = Date.now();
  const ids = [];
  for (let i = 0; i < 10; i += 1) ids.push(insertMem(`origin-silence hub memory number ${i} waiting for its publisher`));
  for (const id of ids) setClock('memory', id, { origin: HUB, updatedAt: '2026-11-04T00:00:00.000Z' });
  const rows = db.prepare(`SELECT id, content FROM memories WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`).all(...ids);
  assert.equal(rows.length, 10);

  // T: first sight. Nothing is computed — the hub may still be about to publish these.
  const first = await backfillV2.embedEntities('memory', rows, { now: T });
  assert.equal(first.deferred, 10, 'all ten wait for their origin');
  assert.equal(first.deferredOriginActive, 0, 'no origin has published yet, so none is "active"');
  assert.equal(first.computed, 0);
  assert.equal(providerTexts.length, 0, 'no provider call for a deferred row');
  assert.equal(waitRows(), 10, 'the waits are recorded locally');

  // T+5h: the hub applies one of its own keys here → it is publishing. The page stamps the
  // RECEIVER's clock (that is what "applied here within the last grace window" means), so the
  // simulated instant is pinned afterwards for the timeline below.
  const appliedAt = new Date(T + 5 * HOUR_MS).toISOString();
  const page = v2.applyChanges(db, { sourceInstanceId: HUB, entries: [keyEntry(HUB, 1, 'hub-key-1', appliedAt)] });
  assert.equal(page.applied, 1, 'the hub key is applied');
  const recorded = brain.getKv(`${ORIGIN_KV_PREFIX}${HUB}`);
  assert.ok(recorded && Number.isFinite(Date.parse(recorded)), 'applying a hub key records origin liveness');
  vectorSync.noteOriginsPublishing(db, [HUB], appliedAt);
  assert.equal(brain.getKv(`${ORIGIN_KV_PREFIX}${HUB}`), appliedAt, 'liveness pinned to the simulated instant');

  // T+6h+1ms: the wait has elapsed, but the hub keyed here 1 h ago — still its work.
  const atGrace = await backfillV2.embedEntities('memory', rows, { now: T + GRACE_MS + 1 });
  assert.equal(atGrace.deferredOriginActive, 10, 'deferred only because the origin is publishing');
  assert.equal(atGrace.computed, 0);
  assert.equal(providerTexts.length, 0, 'still no provider call');
  assert.equal(waitRows(), 10, 'the wait rows survive the deferred pass');
  const wait = db.prepare('SELECT first_seen_at AS firstSeen FROM embedding_waits ORDER BY entity_id ASC LIMIT 1').get();
  assert.equal(Number(wait.firstSeen), T, 'the wait keeps its original first-seen time');

  // T+11h+1ms: the hub has been silent for a whole grace window — compute here.
  const later = await backfillV2.embedEntities('memory', rows, { now: T + 11 * HOUR_MS + 1 });
  assert.equal(later.computed, 10);
  assert.equal(later.fallbackComputed, 10, 'the grace fallback counted them');
  assert.equal(providerTexts.length, 10, 'exactly one text per row');
  assert.equal(waitRows(), 0, 'the wait rows are cleared once resolved');
  assert.equal(brain.getKv('embeddings:fallback_computed'), '10', 'kv gauge incremented');
});

// --- An origin that never publishes still falls back ------------------------------

test('an origin that never published a key is computed at first-seen + grace', { timeout: hangGuardMsFor(__filename) || 300000 }, async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const T = Date.now();
  const id = insertMem('origin-silence memory whose origin has no embedding provider at all');
  setClock('memory', id, { origin: NEVER, updatedAt: '2026-11-04T00:00:00.000Z' });
  const row = db.prepare('SELECT id, content FROM memories WHERE id = ?').get(id);

  const first = await backfillV2.embedEntities('memory', [row], { now: T });
  assert.equal(first.deferred, 1, 'inside the window it still waits');
  assert.equal(first.deferredOriginActive, 0);
  assert.equal(providerTexts.length, 0);
  assert.equal(originKvRows().length, 0, 'nothing has published from that origin');

  const second = await backfillV2.embedEntities('memory', [row], { now: T + GRACE_MS + 1 });
  assert.equal(second.computed, 1, 'unchanged behaviour: the grace fallback runs');
  assert.equal(second.fallbackComputed, 1);
  assert.equal(providerTexts.length, 1, 'exactly one text sent');
  assert.equal(waitRows(), 0);
});

// --- One kv write per origin per page --------------------------------------------

test('a 300-entry page from two origins writes exactly two liveness rows', { timeout: hangGuardMsFor(__filename) || 300000 }, async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const originA = 'origin-silence-publisher-a';
  const originB = 'origin-silence-publisher-b';
  const at = new Date().toISOString();
  const entries = [];
  for (let i = 1; i <= 150; i += 1) entries.push(keyEntry(originA, i, `a-${i}`, at));
  for (let i = 1; i <= 150; i += 1) entries.push(keyEntry(originB, i, `b-${i}`, at));
  assert.equal(entries.length, 300);

  const before = new Date().toISOString();
  const result = v2.applyChanges(db, { sourceInstanceId: originA, entries });
  const after = new Date().toISOString();
  assert.equal(result.applied, 300, 'every entry applies');
  assert.equal(result.vectorsInserted, 300);

  const kv = originKvRows();
  assert.equal(kv.length, 2, `one liveness row per origin, not per entry (got ${kv.length})`);
  assert.deepEqual(kv.map((r) => r.key), [`${ORIGIN_KV_PREFIX}${originA}`, `${ORIGIN_KV_PREFIX}${originB}`]);
  const pageAt = Date.parse(after);
  for (const row of kv) {
    assert.ok(row.value >= before && row.value <= after,
      `liveness is stamped with the receiver's clock at apply time (${row.value})`);
  }

  // A second page republishes the same two origins: still two rows, refreshed in place.
  const again = v2.applyChanges(db, {
    sourceInstanceId: originA,
    entries: [keyEntry(originA, 151, 'a-again', new Date(pageAt + 60000).toISOString()), keyEntry(originB, 151, 'b-again', new Date(pageAt + 60000).toISOString())],
  });
  assert.equal(again.vectorsInserted, 2);
  const kv2 = originKvRows();
  assert.equal(kv2.length, 2, 'upsert, never append');
  for (let i = 0; i < kv2.length; i += 1) {
    assert.equal(kv2[i].key, kv[i].key);
    assert.ok(Date.parse(kv2[i].value) >= Date.parse(kv[i].value), 'the newest page moves the origin forward');
  }
  // The entry's OWN `updatedAt` (`at`) is never what is recorded — see the note above.
});

// --- Adoption runs at full speed --------------------------------------------------

test('one embed phase adopts far more than a single 200-row slice, with no provider call', { timeout: hangGuardMsFor(__filename) || 300000 }, async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const TOTAL = 2000;
  const ids = [];
  for (let i = 0; i < TOTAL; i += 1) ids.push(insertMem(`origin-silence adoptable legacy memory ${i} with content worth adopting`));
  seedLegacyVectors(ids);
  assert.equal(count('SELECT COUNT(*) c FROM embedding_map'), TOTAL);

  const slices = [];
  const start = Date.now();
  const tick = await runEmbedPhaseOnce(slices);
  const elapsed = Date.now() - start;
  const maxSlice = Math.max(...slices);

  assert.equal(providerTexts.length, 0, 'adoption never calls the provider');
  assert.ok(slices.length >= 2, `the cheap loop must slice more than once (${slices.length})`);
  // The cheap loop is stopped by the budget, not by exhausting the corpus, which is
  // what this test needs to show.
  assert.ok(tick.embedded > 200, `more than one slice worth adopted (${tick.embedded} of ${TOTAL})`);
  assert.ok(elapsed < CHEAP_BUDGET_MS + maxSlice + 1000,
    `the cheap run stops within the budget (elapsed ${elapsed} ms, budget ${CHEAP_BUDGET_MS} ms, slowest slice ${maxSlice} ms)`);
});

// --- A computing slice ends the cheap run ------------------------------------------

test('a slice that computed is not followed by another slice in the same embedBatch call', { timeout: hangGuardMsFor(__filename) || 300000 }, async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const TOTAL = 400;
  for (let i = 0; i < TOTAL; i += 1) insertMem(`origin-silence compute-needed memory ${i} with its own distinct content`);
  for (const id of db.prepare('SELECT id FROM memories').all().map((r) => r.id)) {
    setClock('memory', id, { origin: LOCAL_ID, updatedAt: '2026-11-04T00:00:00.000Z' });
  }

  const slices = [];
  const tick = await runEmbedPhaseOnce(slices);

  assert.equal(providerTexts.length, 200, 'exactly one slice worth of texts was sent');
  assert.equal(slices.length, 1, 'a slice that computed ends the cheap run');
  assert.equal(tick.embedded, 200, 'and only that slice is reported');
});

// --- the seam itself ------------------------------------------------------------------------

test('originLastKeyAt reads back what noteOriginsPublishing wrote, and null otherwise', { timeout: hangGuardMsFor(__filename) || 300000 }, async (t) => {
  if (!vecReady) return t.skip('sqlite-vec unavailable');
  clearAll();
  const at = new Date().toISOString();
  assert.equal(vectorSync.originLastKeyAt(db, HUB), null, 'an origin never heard from is silent');
  assert.equal(vectorSync.originLastKeyAt(db, ''), null, 'an empty origin is never liveness-tracked');
  const noted = vectorSync.noteOriginsPublishing(db, new Set([HUB, HUB, '']), at);
  assert.equal(noted.noted, 1, 'one write per distinct non-empty origin');
  assert.equal(vectorSync.originLastKeyAt(db, HUB), Date.parse(at));
  assert.equal(originKvRows().length, 1);
});
