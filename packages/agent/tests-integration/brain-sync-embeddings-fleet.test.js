'use strict';

// The vector set rides the EXISTING v2 brain-sync feed: capture, serve, apply, digest.
//
// Three temp brains (A = hub, B, C) with distinct instance ids, all live at once on their own
// handles; the transport is the module functions themselves in the hub-star order the CTM puller
// uses (B→A, C→A, A→B, A→C). Vectors are written with vectorStore.putVectors (no provider, no
// Ollama, no network) and read back as bytes.
//
// Every brain is a temp file (tests/helpers/temp-brain-db cloneDb), never the real ~/.memda
// brain and never a live port. Env writes live in before(); a missing sqlite-vec skips inside the
// test body (t.skip()), never through a `{ skip }` option.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const brain = require('../brain.js');
const { cloneDb } = require('../tests/helpers/temp-brain-db');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const brainEvents = require('../lib/brain-events');
const v2 = require('../brain/brain-sync-v2');
const vectorStore = require('../embeddings/vector-store');
const vectorSync = require('../embeddings/vector-sync');
const { textHash, modelKeyFor } = require('../embeddings/embedding-input');

const HANG_MS = hangGuardMsFor(__filename) || 150000;

// The nomic model this suite pins (EMBEDDING_MODELS['nomic-embed-text'], int8 → 1 byte/dim).
const MODEL = 'nomic-embed-text';
const CONFIG = Object.freeze({ name: MODEL, provider: 'ollama', key: 'ollama', dimensions: 768, quantize: 'int8' });
const MODEL_KEY = modelKeyFor(CONFIG);
const CAS_VEC = vectorStore.casVecTableName(CONFIG);
const KEYS = vectorSync.EMBEDDING_KEYS_TABLE;
const DUP_KEY = vectorSync.DUPLICATE_RECEIVED_KEY;
const UNKNOWN_KEY = vectorSync.UNKNOWN_MODEL_SKIPPED_KEY;
const DIM = CONFIG.dimensions;

const INST_A = 'inst-a';
const INST_B = 'inst-b';
const INST_C = 'inst-c';
const TEMPLATE = 'template.db';

let testDir;
let templatePath = null;
let current = null;
let sqliteVec = null;
let vecReady = false;
let seq = 0;
const open = [];

// --- helpers ------------------------------------------------------------------------

function hashOf(text) {
  return textHash(text);
}

// Deterministic bytes for one address, tagged by the node that computed them: two nodes CAN
// disagree on the bytes of one address (different hardware / future quantizer), so a tag makes
// "whose bytes are stored here" observable — which is exactly what "stored as received" means.
function vecBytes(tag, key) {
  const out = Buffer.alloc(DIM);
  let block = crypto.createHash('sha256').update(`${tag}:${key}`).digest();
  for (let index = 0; index < DIM; index += 1) {
    if (index && index % 32 === 0) block = crypto.createHash('sha256').update(block).digest();
    out[index] = block[index % 32];
  }
  return out;
}

function loadVec(db) {
  if (!sqliteVec || !db) return false;
  try {
    sqliteVec.load(db);
    return true;
  } catch {
    return false; // HANDLE: no working extension for this connection — the ACs skip instead
  }
}

function useDb(db) {
  current = db;
}

// Load sqlite-vec on THIS connection and make it the one the seams resolve: readiness is
// per-process AND per-connection (the extension is loaded into a sqlite handle, not the process),
// so every brain this file talks to has to be armed before a vec0 statement runs on it.
function arm(db) {
  useDb(db);
  loadVec(db);
  return db;
}

function openBrain(name, instanceId) {
  if (!templatePath) {
    cloneDb(testDir, { name: TEMPLATE });
    brain.closeDb(true);
    templatePath = path.join(testDir, TEMPLATE);
  }
  const target = path.join(testDir, name);
  fs.copyFileSync(templatePath, target);
  const db = new Database(target);
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
  // The template is schema-only, but a reset keeps the fixture independent of that promise.
  for (const table of ['brain_row_clock', 'brain_vv', 'brain_local_seq', 'brain_member_vv',
    'brain_sync_conflicts', 'embedding_keys', 'embedding_refs', 'embedding_waits']) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    if (exists) db.prepare(`DELETE FROM "${table}"`).run();
  }
  // Capture trigger normally rides the migration runner's ensures list
  // (brain/schema-ensures.js entry `embedding-keys-capture`); these files are byte copies of a
  // pre-migrated brain, so the install is repeated here through the same public entry point.
  vectorSync.ensureEmbeddingKeysCapture(db);
  open.push(db);
  return arm(db);
}

function withBrains(run) {
  seq += 1;
  const a = openBrain(`a-${seq}.db`, INST_A);
  const b = openBrain(`b-${seq}.db`, INST_B);
  const c = openBrain(`c-${seq}.db`, INST_C);
  return run({ a, b, c });
}

function ensureVecTable(db) {
  arm(db);
  vectorStore._commitEmbeddingCasEnsureVecTable(CONFIG);
}

// One local compute: the real write path (owner-gated custom write → embedding_keys INSERT), which
// is what the capture trigger watches.
async function putKeys(db, tag, count, { prefix = tag, start = 0 } = {}) {
  arm(db);
  ensureVecTable(db);
  const items = [];
  for (let index = 0; index < count; index += 1) {
    const key = `${prefix}-${start + index}`;
    items.push({ hash: hashOf(key), int8: vecBytes(tag, key) });
  }
  return vectorStore.putVectors(MODEL_KEY, CONFIG, items);
}

function keyRowIdOf(key) {
  return `${MODEL_KEY}|${hashOf(key).toString('hex')}`;
}

// A pull loop in the shape the CTM puller uses: page, apply, advance the local vector by what was
// RECEIVED (not by what was applied — a skipped row is still behind us).
function pumpFeed(from, to, { sourceInstanceId, limit = 500 } = {}) {
  const since = {};
  const totals = { applied: 0, skipped: 0, conflicts: 0, vectorsInserted: 0, vectorsExisting: 0, pages: 0 };
  for (;;) {
    const page = v2.changesSince(from, { since, limit });
    if (page.entries.length) {
      const result = v2.applyChanges(to, { sourceInstanceId, entries: page.entries });
      totals.applied += result.applied;
      totals.skipped += result.skipped;
      totals.conflicts += result.conflicts;
      totals.vectorsInserted += result.vectorsInserted;
      totals.vectorsExisting += result.vectorsExisting;
    }
    for (const entry of page.entries) since[entry.origin] = Math.max(since[entry.origin] || 0, entry.originSeq);
    totals.pages += 1;
    if (!page.more) break;
    assert.ok(totals.pages < 200, 'the feed must drain');
  }
  return totals;
}

// The hub-star round: each member pushes to the hub, then the hub pushes to each member. This is
// the order the CTM puller uses, and the only transport it adds to.
function runRound({ a, b, c }) {
  const round = { bToA: null, cToA: null, aToB: null, aToC: null };
  round.bToA = pumpFeed(b, a, { sourceInstanceId: INST_B });
  round.cToA = pumpFeed(c, a, { sourceInstanceId: INST_C });
  round.aToB = pumpFeed(a, b, { sourceInstanceId: INST_A });
  round.aToC = pumpFeed(a, c, { sourceInstanceId: INST_A });
  return round;
}

function keyCount(db) {
  return db.prepare(`SELECT count(*) AS c FROM ${KEYS}`).get().c;
}

function keyRow(db, rowId) {
  const parsed = vectorSync.parseKeyRowId(rowId);
  return db.prepare(`SELECT rowid AS rowid, model_key AS modelKey, origin_instance_id AS origin, created_at AS createdAt
    FROM ${KEYS} WHERE model_key = ? AND text_hash = ?`).get(parsed.modelKey, parsed.hash);
}

function vecBytesOf(db, rowid) {
  if (!vecReady) return null;
  const row = db.prepare(`SELECT embedding FROM "${CAS_VEC}" WHERE rowid = ?`).get(rowid);
  if (!row || row.embedding == null) return null;
  return Buffer.isBuffer(row.embedding) ? row.embedding : Buffer.from(row.embedding);
}

function clockRow(db, rowId) {
  return db.prepare('SELECT * FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get(KEYS, rowId);
}

function counter(db, key) {
  return vectorSync.readCounter(db, key);
}

function embeddingEntries(db) {
  return v2.changesSince(db, { since: {}, limit: 2000 }).entries.filter((entry) => entry.table === KEYS);
}

async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

// --- suite -------------------------------------------------------------------------

describe('brain sync v2 embeddings fleet', () => {
  before(() => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-vector-sync-'));
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    try {
      sqliteVec = require('sqlite-vec');
    } catch {
      sqliteVec = null; // HANDLE: no extension in this install — every AC skips with a reason
    }
    if (sqliteVec) {
      const probe = new Database(':memory:');
      try {
        sqliteVec.load(probe);
        probe.exec('CREATE VIRTUAL TABLE probe_vec USING vec0(embedding int8[4])');
        vecReady = true;
      } catch {
        vecReady = false; // HANDLE: vec0 unavailable on this platform/handle — the ACs skip
      } finally {
        try { probe.close(); } catch { /* expected: in-memory probe */ }
      }
    }
    // The two seams the write path resolves its db through: the owner capabilities (what
    // brain-events.brainProxy wraps) and vector-sync's own DI runtime.
    brainEvents.setBrainCapabilities({ isDbOpen: () => true, getDb: () => current });
    vectorSync._setRuntime(() => ({
      getDb: () => current,
      getModelConfig: () => CONFIG,
      ensureVecLoaded: () => loadVec(current),
    }));
  });

  after(async () => {
    vectorSync._setRuntime(null);
    brainEvents.setBrainCapabilities(null);
    for (const db of open.splice(0)) {
      try { db.close(); } catch { /* expected: a test may already have closed it */ }
    }
    try { brain.closeDb(true); } catch { /* expected: no brain is open, or already closed */ }
    delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    await settle();
    fs.rmSync(testDir, { recursive: true, force: true });
  });

  it('50 keys computed on B reach A and C with byte-identical vec rows and origin B', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    await withBrains(async ({ a, b, c }) => {
      const put = await putKeys(b, 'b', 50);
      assert.deepEqual(put, { inserted: 50, existing: 0 });
      assert.equal(keyCount(b), 50, 'B stores what it computed');
      assert.equal(keyCount(a), 0, 'nothing has travelled yet');

      const round = runRound({ a, b, c });
      assert.equal(round.bToA.vectorsInserted + round.bToA.vectorsExisting, 50, 'A takes B\'s page');
      assert.equal(round.bToA.vectorsInserted, 50, 'and every entry is a new address for A');
      assert.equal(round.aToC.vectorsInserted, 50, 'the hub relays B\'s page onward to C');

      for (const node of [{ db: a, name: 'A' }, { db: c, name: 'C' }]) {
        assert.equal(keyCount(node.db), 50, `${node.name} holds the union`);
        for (let index = 0; index < 50; index += 1) {
          const key = `b-${index}`;
          const rowId = keyRowIdOf(key);
          const row = keyRow(node.db, rowId);
          assert.ok(row, `${node.name} must hold ${key}`);
          assert.equal(row.origin, INST_B, `${node.name} keeps B as the address's origin`);
          assert.deepEqual(vecBytesOf(node.db, Number(row.rowid)), vecBytes('b', key), `${node.name} stores B's bytes verbatim`);
        }
      }

      // A node that computed NOTHING counts no double compute — the counter only fires for a
      // received address this box had itself computed.
      assert.equal(counter(a, DUP_KEY), 0, 'A computed none of these keys, so nothing is a duplicate for it');
      assert.equal(counter(c, DUP_KEY), 0, 'C computed none of these keys either');

      // Nothing travels back: B's own page is an echo for B.
      const echo = v2.applyChanges(b, { sourceInstanceId: INST_A, entries: embeddingEntries(a) });
      assert.equal(echo.applied, 0);
      assert.equal(echo.vectorsInserted + echo.vectorsExisting, 0, 'an entry this host originated never comes back');
      assert.equal(keyCount(b), 50, 'and changes nothing');
    });
  });

  it('five steady rounds converge every node, with the digest equal and no phantom duplicates', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    await withBrains(async ({ a, b, c }) => {
      const nodes = [{ db: a, name: 'A', tag: 'a' }, { db: b, name: 'B', tag: 'b' }, { db: c, name: 'C', tag: 'c' }];
      const ROUNDS = 5;
      const UNIQUE = 35;
      const SHARED = 15; // 30% of each node's 50 keys are also computed by another node
      const distinct = new Set();
      const totals = { A: { inserted: 0, existing: 0 }, B: { inserted: 0, existing: 0 }, C: { inserted: 0, existing: 0 } };
      for (let round = 0; round < ROUNDS; round += 1) {
        for (const node of nodes) {
          await putKeys(node.db, node.tag, UNIQUE, { prefix: `${node.tag}-r${round}-own` });
          for (let shared = 0; shared < SHARED; shared += 1) {
            const key = `shared-r${round}-${shared}`;
            distinct.add(key);
            arm(node.db);
            await vectorStore.putVectors(MODEL_KEY, CONFIG, [{ hash: hashOf(key), int8: vecBytes(node.tag, key) }]);
          }
        }
        const legs = runRound({ a, b, c });
        totals.A.inserted += legs.bToA.vectorsInserted + legs.cToA.vectorsInserted;
        totals.A.existing += legs.bToA.vectorsExisting + legs.cToA.vectorsExisting;
        totals.B.inserted += legs.aToB.vectorsInserted;
        totals.B.existing += legs.aToB.vectorsExisting;
        totals.C.inserted += legs.aToC.vectorsInserted;
        totals.C.existing += legs.aToC.vectorsExisting;
      }
      // + the distinct per-node uniques
      for (let round = 0; round < ROUNDS; round += 1) {
        for (const node of nodes) {
          for (let index = 0; index < UNIQUE; index += 1) distinct.add(`${node.tag}-r${round}-own-${index}`);
        }
      }

      for (const node of nodes) {
        assert.equal(keyCount(node.db), distinct.size, `${node.name} holds the whole union (${distinct.size})`);
      }

      // `duplicate_received` counts one thing only: a received live entry whose address this node
      // had ALREADY computed itself (its local key row carries its own origin). Under the star the
      // per-round arithmetic is therefore:
      //   A (the hub) takes both peers' pages, so its own 15 shared addresses arrive twice (15 × 2);
      //   B takes the relay, in which each shared address carries C's origin — the C→A leg ran
      //     last and overwrote the hub's clock row — so it is one foreign copy of a local address: 15;
      //   C takes the same relay and finds its OWN origin on those rows, which is the echo guard,
      //     not a double compute: 0.
      // The invariant that matters (the "no more" in the AC) is what pins from the other
      // side: a node that computed none of the received addresses counts nothing, and every
      // increment above is one entry whose address this node really had computed.
      assert.equal(counter(a, DUP_KEY), ROUNDS * SHARED * 2, 'A takes both peers\' copies of its own shared keys');
      assert.equal(counter(b, DUP_KEY), ROUNDS * SHARED, 'B takes one foreign copy per shared key');
      assert.equal(counter(c, DUP_KEY), 0, 'C\'s own addresses come back under C\'s own origin — an echo, not a compute');
      // The same run, from the other side: every node stored every address exactly once, and only
      // the hub ever saw an address it already held from a second peer.
      assert.deepEqual(totals.A, { inserted: ROUNDS * (UNIQUE * 2), existing: ROUNDS * SHARED * 2 });
      assert.deepEqual(totals.B, { inserted: ROUNDS * (UNIQUE * 2), existing: ROUNDS * SHARED });
      assert.deepEqual(totals.C, { inserted: ROUNDS * (UNIQUE * 2), existing: 0 });

      const digests = nodes.map((node) => v2.digest(node.db, { table: KEYS }));
      for (const digest of digests) assert.equal(digest.count, distinct.size, 'the digest counts every address exactly once');
      assert.deepEqual(digests[1], digests[0], 'B\'s digest must equal A\'s');
      assert.deepEqual(digests[2], digests[0], 'C\'s digest must equal A\'s');

      // The digest is about ADDRESSES, not bytes: a node that takes a different byte value for an
      // address it computed itself still digests equal (a vector is a pure function of its
      // address, and convergence compares what travelled).
      const sharedRowA = keyRow(a, keyRowIdOf('shared-r0-0'));
      assert.equal(sharedRowA.origin, INST_A, 'A computed shared-r0-0 itself, so its key row is its own');
    });
  });

  it('a key B adopted from a foreign row is never captured on B and reaches C only via A', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    await withBrains(async ({ a, b, c }) => {
      const key = 'adopted-0';
      const rowId = keyRowIdOf(key);
      // A computes it (a normal local write, captured).
      await putKeys(a, 'a', 1, { prefix: 'adopted' });
      assert.ok(clockRow(a, rowId), 'A captured its own key');

      // B adopts the SAME address from a foreign row, with
      // its own byte value for it — so whatever C ends up holding names its source.
      ensureVecTable(b);
      const hash = hashOf(key);
      const inserted = b.prepare(`INSERT OR IGNORE INTO ${KEYS} (model_key, text_hash, origin_instance_id, created_at)
        VALUES (?, ?, ?, ?)`).run(MODEL_KEY, hash, INST_A, '2026-01-01T00:00:00.000Z');
      assert.equal(inserted.changes, 1, 'B holds the adopted row');
      const bRowid = Number(b.prepare(`SELECT rowid AS r FROM ${KEYS} WHERE model_key = ? AND text_hash = ?`).get(MODEL_KEY, hash).r);
      b.prepare(`INSERT INTO "${CAS_VEC}"(rowid, embedding) VALUES (?, vec_int8(?))`).run(BigInt(bRowid), vecBytes('b-adopted', key));

      assert.equal(clockRow(b, rowId), undefined, 'an adopted row is not this box\'s compute: no clock row');
      assert.equal(keyCount(b), 1, 'B still holds the key row');

      const bFeed = embeddingEntries(b).filter((entry) => entry.rowId === rowId);
      assert.equal(bFeed.length, 0, 'B\'s feed never announces an address it did not compute');

      runRound({ a, b, c });

      const cRow = keyRow(c, rowId);
      assert.ok(cRow, 'C received the key from A');
      assert.equal(cRow.origin, INST_A, 'the address keeps A as its origin');
      assert.deepEqual(vecBytesOf(c, Number(cRow.rowid)), vecBytes('a', 'adopted-0'), 'C stores A\'s bytes, not B\'s adopted copy');
      assert.equal(clockRow(c, rowId).origin_instance_id, INST_A);
      // …and A itself never took B's copy back.
      assert.deepEqual(vecBytesOf(a, Number(keyRow(a, rowId).rowid)), vecBytes('a', 'adopted-0'));
    });
  });

  it('a local GC delete on B never travels and never becomes a delete loop', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    await withBrains(async ({ a, b, c }) => {
      await putKeys(b, 'b', 10);
      runRound({ a, b, c });
      assert.equal(keyCount(a), 10);
      assert.equal(keyCount(c), 10);
      const rowId = keyRowIdOf('b-3');

      // Local GC on B: the key row and its vec row go, the clock row (grow-only) stays.
      const doomed = keyRow(b, rowId);
      b.prepare(`DELETE FROM "${CAS_VEC}" WHERE rowid = ?`).run(Number(doomed.rowid));
      b.prepare(`DELETE FROM ${KEYS} WHERE rowid = ?`).run(Number(doomed.rowid));
      assert.equal(keyRow(b, rowId), undefined);
      const bClock = clockRow(b, rowId);
      assert.ok(bClock, 'the clock row is the address, and an address is never un-said');
      assert.equal(Number(bClock.deleted), 0);

      // B's feed ships it as a delete (it can no longer serve the bytes) …
      const deletedEntry = embeddingEntries(b).find((entry) => entry.rowId === rowId);
      assert.ok(deletedEntry, 'B still announces the address');
      assert.equal(deletedEntry.deleted, 1, 'with no payload it is a delete');

      // … and a delete writes nothing anywhere (grow-only).
      const round1 = runRound({ a, b, c });
      for (const leg of ['bToA', 'aToC']) {
        assert.equal(round1[leg].vectorsInserted + round1[leg].vectorsExisting, 0, `${leg} writes no vector for a delete`);
      }
      assert.equal(keyCount(a), 10, 'A keeps the key it already had');
      assert.equal(keyCount(c), 10, 'C keeps the key it already had');

      // A second and third round are stable: no applied entry, no resurrected clock, no loop.
      const round2 = runRound({ a, b, c });
      const round3 = runRound({ a, b, c });
      for (const round of [round2, round3]) {
        assert.equal(round.bToA.applied + round.aToC.applied, 0, 'nothing is applied once the address is known');
      }
      assert.equal(keyCount(a), 10);
      assert.equal(keyCount(c), 10);
      assert.equal(Number(clockRow(b, rowId).deleted), 0, 'B\'s own clock row is never flipped to a tombstone');
      assert.equal(clockRow(a, rowId).origin_instance_id, INST_B);
      assert.equal(clockRow(a, rowId).deleted, 0);
    });
  });

  it('a wrong-length vector and an unknown model key are skipped, and the page still commits', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    await withBrains(async ({ a }) => {
      arm(a);
      const good = `${MODEL_KEY}|${hashOf('malformed-0').toString('hex')}`;
      const shortVector = Buffer.alloc(DIM - 1, 7).toString('base64');
      const result = v2.applyChanges(a, {
        sourceInstanceId: INST_B,
        entries: [
          { table: KEYS, rowId: good, origin: INST_B, originSeq: 1, updatedAt: '2026-01-01T00:00:00.000Z', deleted: 0,
            payload: { model_key: MODEL_KEY, text_hash: hashOf('malformed-0').toString('hex'), origin_instance_id: INST_B,
              created_at: '2026-01-01T00:00:00.000Z', vector_b64: shortVector } },
          { table: KEYS, rowId: `ollama/mxbai-embed-large@1024:float32|${hashOf('foreign-model').toString('hex')}`,
            origin: INST_B, originSeq: 2, updatedAt: '2026-01-01T00:00:00.000Z', deleted: 0,
            payload: { model_key: 'ollama/mxbai-embed-large@1024:float32', text_hash: hashOf('foreign-model').toString('hex'),
              origin_instance_id: INST_B, created_at: '2026-01-01T00:00:00.000Z',
              vector_b64: Buffer.alloc(1024 * 4, 3).toString('base64') } },
        ],
      });
      assert.equal(result.ok, true, 'the page commits');
      assert.equal(result.applied, 0);
      assert.equal(result.skipped, 2, 'both entries are skips, not failures');
      assert.equal(result.rejected, 0, 'and neither is a constraint rejection');
      assert.equal(result.vectorsInserted + result.vectorsExisting, 0);
      assert.equal(keyCount(a), 0, 'nothing was written');
      assert.equal(counter(a, UNKNOWN_KEY), 1, 'the unknown-model skip is counted');
      assert.equal(counter(a, DUP_KEY), 0);
      assert.equal(clockRow(a, good), undefined, 'a skipped entry stamps no clock');

      // The good entry of the same page still applies (the skips do not take the page with them).
      const mixed = v2.applyChanges(a, {
        sourceInstanceId: INST_B,
        entries: [
          { table: KEYS, rowId: good, origin: INST_B, originSeq: 3, updatedAt: '2026-01-01T00:00:00.000Z', deleted: 0,
            payload: { model_key: MODEL_KEY, text_hash: hashOf('malformed-0').toString('hex'), origin_instance_id: INST_B,
              created_at: '2026-01-01T00:00:00.000Z', vector_b64: vecBytes('b', 'malformed-0').toString('base64') } },
        ],
      });
      assert.equal(mixed.vectorsInserted, 1);
      assert.equal(keyCount(a), 1);
      assert.deepEqual(vecBytesOf(a, Number(keyRow(a, good).rowid)), vecBytes('b', 'malformed-0'));
    });
  });

  it('seedEmbeddingKeysClock adopts pre-trigger local keys exactly once', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    await withBrains(async ({ b }) => {
      arm(b);
      // A key written before the capture trigger existed: drop it, write, and put it back. (On a
      // real brain the keys predate the ensures entry, not the row.)
      b.exec(`DROP TRIGGER IF EXISTS ${vectorSync.CAPTURE_TRIGGER}`);
      const insert = b.prepare(`INSERT INTO ${KEYS} (model_key, text_hash, origin_instance_id, created_at) VALUES (?, ?, ?, ?)`);
      for (const key of ['pre-0', 'pre-1', 'pre-2']) insert.run(MODEL_KEY, hashOf(key), INST_B, '2026-01-01T00:00:00.000Z');
      // …plus one adopted foreign row, which is NOT this box's to announce.
      insert.run(MODEL_KEY, hashOf('pre-foreign'), INST_A, '2026-01-01T00:00:00.000Z');
      // Each pre-trigger key carries its vector bytes, as on a real brain (a key with no bytes is
      // refused by the feed — EMBEDDING_KEY_UNSERVABLE — rather than shipped as a delete).
      ensureVecTable(b);
      const putVec = b.prepare(`INSERT INTO "${vectorStore.casVecTableName(CONFIG)}"(rowid, embedding) VALUES (?, vec_int8(?))`);
      for (const key of ['pre-0', 'pre-1', 'pre-2', 'pre-foreign']) {
        const { rowid } = b.prepare(`SELECT rowid FROM ${KEYS} WHERE model_key = ? AND text_hash = ?`).get(MODEL_KEY, hashOf(key));
        putVec.run(BigInt(rowid), vecBytes('b', key));
      }
      for (const key of ['pre-0', 'pre-1', 'pre-2']) assert.equal(clockRow(b, keyRowIdOf(key)), undefined);

      const first = vectorSync.seedEmbeddingKeysClock(b);
      assert.deepEqual(first, { seeded: 3, done: true });
      for (const key of ['pre-0', 'pre-1', 'pre-2']) {
        const row = clockRow(b, keyRowIdOf(key));
        assert.ok(row, `${key} is addressable now`);
        assert.equal(row.origin_instance_id, INST_B);
        assert.equal(row.updated_at, '1970-01-01T00:00:00.000Z');
        assert.ok(Number(row.origin_seq) > 0);
        assert.equal(Number(row.deleted), 0);
      }
      assert.equal(clockRow(b, keyRowIdOf('pre-foreign')), undefined, 'an adopted foreign row is not announced by this box');
      const vv = v2.readVector(b).vector;
      assert.equal(vv[INST_B] >= 3, true, 'the vector covers the seeded seqs');
      assert.equal(embeddingEntries(b).length, 3, 'and the feed now carries exactly the local keys');

      const second = vectorSync.seedEmbeddingKeysClock(b);
      assert.deepEqual(second, { seeded: 0, done: true }, 'seeding is idempotent');
      assert.equal(embeddingEntries(b).length, 3);

      // A live write after the seed still captures through the trigger, and the address is
      // "seen through" rather than re-seeded.
      vectorSync.ensureEmbeddingKeysCapture(b);
      await putKeys(b, 'b', 1, { prefix: 'post' });
      const after = vectorSync.seedEmbeddingKeysClock(b);
      assert.equal(after.seeded, 0);
      assert.equal(clockRow(b, keyRowIdOf('post-0')).updated_at !== '1970-01-01T00:00:00.000Z', true);
    });
  });

  it('a 500-entry embedding_keys page serialises well under the 1 MiB budget', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    await withBrains(async ({ b }) => {
      await putKeys(b, 'b', 500);
      const page = v2.changesSince(b, { since: {}, limit: 1000 });
      const entries = page.entries.filter((entry) => entry.table === KEYS);
      assert.equal(entries.length, 500);
      const body = JSON.stringify({ sourceInstanceId: INST_B, entries });
      const bytes = Buffer.byteLength(body);
      const perEntry = Math.round(bytes / entries.length);
      assert.ok(bytes < 1024 * 1024, `a 500-entry vector page must stay under 1 MiB, measured ${bytes}`);
      assert.equal(entries[0].payload.vector_b64.length, Math.ceil((DIM * 4) / 3), 'the vector travels as base64 of the int8 bytes');
      // eslint-disable-next-line no-console
      console.log(`500 embedding_keys entries = ${bytes} bytes (${perEntry} B/entry)`);
    });
  });

  it('the pre-existing v2 behaviour is untouched by the vector branch', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    await withBrains(async ({ a }) => {
      // A table that is neither replicated nor the vector table is still an unknown-table conflict.
      const unknown = v2.applyChanges(a, {
        sourceInstanceId: INST_B,
        entries: [{ table: 'not_a_table', rowId: 'x', origin: INST_B, originSeq: 1, updatedAt: '2026-01-01T00:00:00.000Z', deleted: 0, payload: { id: 'x' } }],
      });
      assert.equal(unknown.skipped, 1);
      assert.equal(unknown.conflicts, 1);
      assert.equal(unknown.vectorsInserted + unknown.vectorsExisting, 0);
      // The digest still refuses a table it does not know…
      assert.throws(() => v2.digest(a, { table: 'not_a_table' }), /brain_sync_digest_unknown_table/);
      // …and accepts the vector table.
      assert.deepEqual(v2.digest(a, { table: KEYS }).count, 0);
      // embedding_keys is NOT a replicated table: the replicated branch must not see it.
      assert.equal(require('../brain/brain-sync-store').REPLICATED_TABLES.includes(KEYS), false);
    });
  });
});
