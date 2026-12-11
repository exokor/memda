'use strict';

// Verifies deleteMemory cascades to memory_index + embeddings, and pruneOrphanEmbeddings
// removes embeddings whose entity is gone. Isolated temp
// brain DB with a real sqlite-vec table — never the live database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const brain = require('../brain');
const embeddings = require('../embeddings');

let dir;
let vecReady = false;
const VEC_TABLE = 'embedding_vec_ollama'; // nomic-embed-text → key 'ollama'

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-orphan-emb-'));
  try { brain.closeDb(true); } catch {}
  brain.initDb(path.join(dir, 'orphan.db'));
  assert.ok(brain.getDbPath().startsWith(dir), `expected isolated DB, got ${brain.getDbPath()}`);
  brain.setKv('embedding:active_model', 'nomic-embed-text');
  vecReady = embeddings.createEmbeddingTables(); // creates embedding_map + the 768d vec table
});

after(() => {
  try { brain.closeDb(true); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

function insMem(id) {
  brain.getDb().prepare(
    "INSERT INTO memories (id, source, memory_type, content, timestamp) VALUES (?, 'test', 'note', 'c', datetime('now'))"
  ).run(id);
}
function insMemIndex(id, memoryId) {
  brain.getDb().prepare(
    "INSERT INTO memory_index (id, memory_id, summary, timestamp) VALUES (?, ?, 's', datetime('now'))"
  ).run(id, memoryId);
}
function insEmb(entityId) {
  // Use the real store path so the vector is encoded to match the table type
  // (int8 for nomic-embed-text) rather than hand-rolling vec_f32 SQL.
  embeddings.storeEmbedding(entityId, 'memory', new Array(768).fill(0.01));
}
const cnt = (sql, ...a) => brain.getDb().prepare(sql).get(...a).c;

test('deleteMemory cascades to memory_index and embeddings', { skip: !vecReady && 'sqlite-vec unavailable' }, async () => {
  insMem('m1'); insMemIndex('mi1', 'm1'); insEmb('m1');
  assert.equal(cnt('SELECT COUNT(*) c FROM embedding_map WHERE entity_id=?', 'm1'), 1);
  assert.equal(cnt(`SELECT COUNT(*) c FROM "${VEC_TABLE}"`), 1);

  const changes = await brain.deleteMemory('m1');
  assert.equal(changes, 1, 'memory row deleted');
  assert.equal(cnt('SELECT COUNT(*) c FROM memories WHERE id=?', 'm1'), 0);
  assert.equal(cnt('SELECT COUNT(*) c FROM memory_index WHERE memory_id=?', 'm1'), 0, 'memory_index cleaned');
  assert.equal(cnt('SELECT COUNT(*) c FROM embedding_map WHERE entity_id=?', 'm1'), 0, 'embedding_map cleaned');
  assert.equal(cnt(`SELECT COUNT(*) c FROM "${VEC_TABLE}"`), 0, 'vec row cleaned');
});

test('pruneOrphanEmbeddings removes embeddings whose memory is gone, keeps valid ones', { skip: !vecReady && 'sqlite-vec unavailable' }, async () => {
  brain.getDb().exec(`DELETE FROM embedding_map; DELETE FROM "${VEC_TABLE}"; DELETE FROM memories;`);
  insMem('m2'); insEmb('m2');   // valid: memory exists
  insEmb('ghost');              // orphan: no memories row

  assert.equal(cnt('SELECT COUNT(*) c FROM embedding_map'), 2);
  const { deleted } = await embeddings.pruneOrphanEmbeddings({ batchSize: 50 });
  assert.equal(deleted, 1, 'only the orphan pruned');
  assert.equal(cnt('SELECT COUNT(*) c FROM embedding_map WHERE entity_id=?', 'ghost'), 0, 'orphan map row gone');
  assert.equal(cnt('SELECT COUNT(*) c FROM embedding_map WHERE entity_id=?', 'm2'), 1, 'valid embedding kept');
  assert.equal(cnt(`SELECT COUNT(*) c FROM "${VEC_TABLE}"`), 1, 'only valid vec row remains');
});

test('pruneOrphanEmbeddings under a read-only brain awaits each owner-routed batch in sequence', { skip: !vecReady && 'sqlite-vec unavailable' }, async () => {
  brain.getDb().exec(`DELETE FROM embedding_map; DELETE FROM "${VEC_TABLE}"; DELETE FROM memories;`);
  // pruneOrphanEmbeddings clamps batchSize to a 50 minimum — 51 orphans with
  // batchSize:50 forces two orphan batches (50, then 1); routes one owner call per orphan entity.
  const ORPHAN_COUNT = 51;
  for (let i = 0; i < ORPHAN_COUNT; i += 1) insEmb(`ghost-${i}`);

  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  const originalIsAvailable = parentBrainOwner.isAvailable;
  const originalBrainCall = parentBrainOwner.brainCall;
  const originalGetDb = brain.getDb;
  const real = brain.getDb();
  real.pragma('query_only = 1'); // genuinely read-only — an unrouted write would throw
  brain.getDb = (...args) => new Proxy(originalGetDb.apply(brain, args), {
    get(t, prop) { return prop === 'readonly' ? true : Reflect.get(t, prop, t); },
  });

  const calls = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  parentBrainOwner.isAvailable = () => true;
  parentBrainOwner.brainCall = async (method, args) => {
    assert.equal(method, 'embeddingsDeleteForEntity');
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    calls.push(args[0]);
    // The real owner runs in a different process with its own writable connection —
    // simulate that here by lifting query_only for exactly this routed call.
    real.pragma('query_only = 0');
    try {
      await new Promise((resolve) => setImmediate(resolve)); // force a real async hop
      return require('../embeddings')._commitDeleteEmbeddingsForEntity(args[0]);
    } finally {
      real.pragma('query_only = 1');
      inFlight -= 1;
    }
  };

  try {
    const { deleted } = await embeddings.pruneOrphanEmbeddings({ batchSize: 50 });
    assert.equal(deleted, ORPHAN_COUNT, 'every orphan batch actually deleted (not a dropped-promise phantom count)');
    assert.equal(calls.length, ORPHAN_COUNT, 'exactly one brainCall(embeddingsDeleteForEntity) per orphan entity');
    assert.equal(maxConcurrent, 1, 'each owner call must be issued only after the previous resolved, never overlapping');
    assert.equal(cnt('SELECT COUNT(*) c FROM embedding_map'), 0, 'all orphans actually removed from the RW fixture');
  } finally {
    brain.getDb = originalGetDb;
    try { real.pragma('query_only = 0'); } catch { /* expected: test-fixture cleanup best effort */ }
    parentBrainOwner.isAvailable = originalIsAvailable;
    parentBrainOwner.brainCall = originalBrainCall;
  }
});
