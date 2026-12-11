'use strict';

// The join's `embedding_keys` step. A join copies the home's brain snapshot and then moves the
// member's version vector up to the snapshot's (`_mergeVector`), so the v2 feed never re-sends
// what the snapshot held; without a step for the vectors a newly joined (or newly promoted)
// machine would never receive the vectors the home had already computed. This file is that step's
// acceptance.
//
// The home is snapshotted the way tests-integration/brain-join.test.js snapshots one (the brain
// singleton IS the home: createJoinSnapshot backs up brain.getDb()), and every vector is written
// with vectorStore.putVectors — no provider, no Ollama, no network is ever contacted. The whole
// fixture lives in before(), so no test depends on another test's side effects beyond `current`.
//
// Every brain is a temp file, never the real ~/.memda brain and never a live port. Env
// writes live in before() and are restored in after(); sqlite-vec readiness is probed in before()
// and a missing extension skips INSIDE the test body (t.skip()), never through a `{ skip }`
// option, which is read at registration time — before before() has measured anything.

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
const schemaModule = require('../brain/schema.js');
const syncStore = require('../brain/brain-sync-store');
const join = require('../brain/brain-join');
const v2 = require('../brain/brain-sync-v2');
const vectorStore = require('../embeddings/vector-store');
const vectorSync = require('../embeddings/vector-sync');
const backfillV2 = require('../embeddings/backfill-embed-v2');
const { textHash, modelKeyFor } = require('../embeddings/embedding-input');

const HANG_MS = hangGuardMsFor(__filename) || 150000;

// The pinned model: nomic-embed-text on Ollama, 768d int8 →
// 1 byte per dimension in `embedding_cas_vec_ollama`.
const NOMIC = Object.freeze({ name: 'nomic-embed-text', provider: 'ollama', key: 'ollama', dimensions: 768, quantize: 'int8' });
const NOMIC_KEY = modelKeyFor(NOMIC);
const CAS_VEC = vectorStore.casVecTableName(NOMIC);
const DIM = NOMIC.dimensions;
// A SECOND KNOWN MODEL, present in the registry and in the home's snapshot but never the member's
// active model: its keys are IGNORED by the import. It is deliberately a model the
// registry knows about, so an implementation that imported "every known model" fails this file.
const VOYAGE = Object.freeze({ name: 'voyage-3-lite', provider: 'voyage', key: 'voyage', dimensions: 512 });
const VOYAGE_KEY = modelKeyFor(VOYAGE);
const REGISTRY = Object.freeze({ 'nomic-embed-text': NOMIC, 'voyage-3-lite': VOYAGE });

const INST_HOME = 'inst-home';
const INST_MEMBER = 'inst-member';

const HOME_MEMORIES = 300; // every memory the home holds; 240 of them share a text
const DISTINCT = 240;      // distinct memory inputs ⇒ 240 nomic keys
const OTHER_KEYS = 60;     // keys of the OTHER known model: in the snapshot, never imported
const KEYS = vectorSync.EMBEDDING_KEYS_TABLE;
const STAMP = '2026-11-03T00:00:00.000Z';

let sqliteVec = null;
let vecReady = false;
let current = null;
let templatePath = null;
// The fake provider's call counter: the whole point of the slice-link case is that it stays at 0.
let providerCalls = 0;
const providerTexts = [];
const kv = new Map();
const open = [];

// --- helpers -----------------------------------------------------------------------

function makeRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `memda-brain-join-emb-${tag}-`));
}

async function settle() {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

function loadVec(db) {
  if (!sqliteVec || !db) return false;
  try {
    sqliteVec.load(db);
    return true;
  } catch {
    return false; // HANDLE: no working extension for this connection — the tests skip instead
  }
}

function useDb(db) { current = db; }

// Readiness is per-process AND per-connection (the extension is loaded into a sqlite handle, not
// the process), so every brain this file talks to is armed before a vec0 statement runs on it.
function arm(db) {
  useDb(db);
  loadVec(db);
  return db;
}

function track(db) { open.push(db); return db; }

function probeVec() {
  try {
    sqliteVec = require('sqlite-vec');
  } catch {
    sqliteVec = null; // HANDLE: no extension in this install — every test skips with a reason
    return false;
  }
  const probe = new Database(':memory:');
  try {
    sqliteVec.load(probe);
    probe.exec('CREATE VIRTUAL TABLE probe_vec USING vec0(embedding int8[4])');
    return true;
  } catch {
    return false; // HANDLE: vec0 unavailable on this platform/handle — the tests skip
  } finally {
    try { probe.close(); } catch { /* expected: in-memory probe */ }
  }
}

// The DI seams the write ruts resolve through: the owner capabilities (what
// lib/brain-events.brainProxy wraps — vector-store's `_writeCustom` reads it), vector-store's own
// runtime, vector-sync's runtime (the join page's model registry + vec loader) and the
// slice's dep seam (its provider is the counting fake above).
function installSeams() {
  brainEvents.setBrainCapabilities({ isDbOpen: () => true, getDb: () => current });
  vectorStore._setRuntime(() => ({
    getDb: () => current, getModelConfig: () => NOMIC, ensureVecLoaded: () => loadVec(current),
  }));
  vectorSync._setRuntime(() => ({
    getDb: () => current,
    getModelConfig: () => NOMIC,
    // The full registry, so the ACTIVE-model filter is what decides what the join imports.
    getModelConfigs: () => REGISTRY,
    ensureVecLoaded: (db) => loadVec(db || current),
  }));
  backfillV2._setEmbedV2DepsForTesting({
    embeddings: {
      getModelConfig: () => NOMIC,
      batchComputeEmbeddings: async (texts) => {
        providerCalls += 1;
        providerTexts.push(...texts);
        return texts.map(() => new Array(DIM).fill(0));
      },
      storeEmbeddingsBatch: async () => ({ stored: [], failedEntityIds: [] }),
    },
    getDb: () => current,
    getKv: (key) => (kv.has(key) ? kv.get(key) : null),
    setKv: (key, value) => { kv.set(key, value); return true; },
  });
}

function clearSeams() {
  vectorStore._setRuntime(null);
  vectorSync._setRuntime(null);
  backfillV2._setEmbedV2DepsForTesting();
  brainEvents.setBrainCapabilities(null);
}

// A clone-built, pre-migrated schema; `cloneDb` leaves the brain singleton on the template, which
// every caller closes before it opens the brain it actually wants.
function ensureTemplate(root) {
  cloneDb(root, { name: 'template.db' });
  brain.closeDb(true);
  templatePath = path.join(root, 'template.db');
  return templatePath;
}

// A bare better-sqlite3 handle over a copy of the template: the MEMBER side of a join, opened the
// way tests-integration/brain-join.test.js opens one.
function openMemberCopy(name) {
  const target = path.join(path.dirname(templatePath), name);
  fs.copyFileSync(templatePath, target);
  return arm(track(new Database(target)));
}

// Exactly ONE initDb() call site per fixture — the home fixture IS the brain singleton,
// because createJoinSnapshot backs it up through brain.createConsistentSnapshot.
function openHome(root) {
  fs.mkdirSync(root, { recursive: true });
  fs.copyFileSync(ensureTemplate(root), path.join(root, 'home.db'));
  brain.closeDb(true);
  return arm(brain.initDb(path.join(root, 'home.db')));
}

function setIdentity(db, instanceId) {
  db.prepare(`INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id`).run(instanceId);
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES ('brain_instance_identity', ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(JSON.stringify({ instanceId }));
  db.prepare("DELETE FROM owner WHERE key = 'instance_id'").run();
}

// Empty the replicated world (and everything a fixture derives from it) with the sentinel ON, so
// clearing a clone-built template cannot leave tombstones behind.
function clearReplicated(db) {
  schemaModule.createBrainSyncSentinel(db);
  try {
    db.transaction(() => {
      for (const table of ['embedding_refs', 'embedding_waits', 'memories', 'knowledge', 'entities', 'people', KEYS]) {
        const exists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (exists) db.prepare(`DELETE FROM "${table}"`).run();
      }
      for (const table of ['brain_row_clock', 'brain_vv', 'brain_local_seq', 'brain_member_vv', 'brain_sync_conflicts']) {
        db.prepare(`DELETE FROM "${table}"`).run();
      }
    })();
  } finally {
    schemaModule.dropBrainSyncSentinel(db);
  }
  // Capture trigger normally rides the migration runner's ensures list
  // (brain/schema-ensures.js entry `embedding-keys-capture`); these files are byte copies of a
  // pre-migrated brain, so the install is repeated here through the same public entry point.
  vectorSync.ensureEmbeddingKeysCapture(db);
}

function seedClocks(db) {
  let calls = 0;
  while (!syncStore.clockSeedState(db).done && calls < 500) {
    syncStore.seedClockPage(db, { limit: 2000 });
    calls += 1;
  }
  assert.equal(syncStore.clockSeedState(db).done, true, 'the clock seed walk must finish in the fixture');
}

function insertMemory(db, id, content) {
  db.prepare(`INSERT INTO memories (id, source, source_id, memory_type, content, timestamp)
    VALUES (?, 'note', NULL, 'fact', ?, ?)`).run(id, content, STAMP);
}

/** Deterministic bytes for one address (two machines CAN disagree on the bytes of an address). */
function vecBytes(tag, key) {
  const out = Buffer.alloc(DIM);
  let block = crypto.createHash('sha256').update(`${tag}:${key}`).digest();
  for (let index = 0; index < DIM; index += 1) {
    if (index && index % 32 === 0) block = crypto.createHash('sha256').update(block).digest();
    out[index] = block[index % 32];
  }
  return out;
}

function memoryText(index) { return `home memory ${index % DISTINCT} with enough text to embed`; }
function memoryId(index) { return `h-mem-${index}`; }
function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** Create this model's CAS vec table on `db` (the same DDL vector-store's commit body runs). */
function ensureVecTable(db, config) {
  arm(db);
  vectorStore._commitEmbeddingCasEnsureVecTable(config);
}

async function putNomicKeys(db, tag, from, to) {
  ensureVecTable(db, NOMIC);
  const items = [];
  for (let index = from; index < to; index += 1) {
    const key = tag === 'home' ? memoryText(index) : `${tag} key ${index}`;
    items.push({ hash: textHash(key), int8: vecBytes(tag, key), origin: INST_HOME, createdAt: STAMP });
  }
  return vectorStore.putVectors(NOMIC_KEY, NOMIC, items);
}

function keyCount(db) {
  return db.prepare(`SELECT count(*) AS c FROM ${KEYS}`).get().c;
}

function modelKeyCount(db, modelKey) {
  return db.prepare(`SELECT count(*) AS c FROM ${KEYS} WHERE model_key = ?`).get(modelKey).c;
}

function keyRow(db, modelKey, hash) {
  return db.prepare(`SELECT rowid AS rowid, origin_instance_id AS origin, created_at AS createdAt
    FROM ${KEYS} WHERE model_key = ? AND text_hash = ?`).get(modelKey, hash);
}

function vecBytesOf(db, table, rowid) {
  const row = db.prepare(`SELECT embedding AS bytes FROM "${table}" WHERE rowid = ?`).get(rowid);
  if (!row || row.bytes == null) return null;
  return Buffer.isBuffer(row.bytes) ? row.bytes : Buffer.from(row.bytes);
}

function clockRowsForKeys(db) {
  return db.prepare('SELECT row_id, origin_instance_id, origin_seq, deleted FROM brain_row_clock WHERE table_name = ? ORDER BY row_id ASC').all(KEYS);
}

function vectorMaxOf(db, origin) {
  const row = db.prepare('SELECT MAX(origin_seq) AS max_seq FROM brain_row_clock WHERE origin_instance_id = ?').get(origin);
  return Number(row?.max_seq) || 0;
}

/** This handle's own version vector, in the shape changesSince() takes. */
function readVv(db) {
  const out = {};
  for (const row of db.prepare('SELECT origin_instance_id AS origin, max_seq FROM brain_vv ORDER BY origin_instance_id ASC').all()) {
    out[String(row.origin)] = Number(row.max_seq) || 0;
  }
  return out;
}

/** One bounded step loop, exactly like the brain-join-import job drives it. */
async function runImport(db, { limit = 40 } = {}) {
  let steps = 0;
  let status = join.joinStatus(db);
  while (!['done', 'failed', 'none'].includes(status.state) && steps < 5000) {
    await join.joinImportStep(db, { limit });
    steps += 1;
    status = join.joinStatus(db);
  }
  return { steps, status };
}

// Every call site passes brainDir/dataDir explicitly: in production the member's owner process has
// brain.getDb() === the member's brain, but here the member is a bare handle, so the inbox roots
// must be named.
function startImport(db, root, options) {
  return join.startJoinImport(db, { brainDir: root, dataDir: root, ...options });
}

/** Copy the home snapshot into `root`'s join inbox — the member's own transport file. */
function inboxCopy(root, snapshot, name) {
  const inbox = path.join(root, 'sync-inbox');
  fs.mkdirSync(inbox, { recursive: true });
  const target = path.join(inbox, name);
  fs.copyFileSync(snapshot.path, target);
  return target;
}

/** The home's own key fixture: 300 memories over 240 distinct texts + 240 nomic + 60 other keys. */
async function buildHome(db) {
  setIdentity(db, INST_HOME);
  clearReplicated(db);
  for (let index = 0; index < HOME_MEMORIES; index += 1) insertMemory(db, memoryId(index), memoryText(index));
  seedClocks(db);

  const put = await putNomicKeys(db, 'home', 0, DISTINCT);
  assert.deepEqual(put, { inserted: DISTINCT, existing: 0 }, 'the home computed 240 nomic keys');

  ensureVecTable(db, VOYAGE);
  const other = [];
  for (let index = 0; index < OTHER_KEYS; index += 1) {
    other.push({
      hash: textHash(`other model text ${index}`),
      float: new Array(VOYAGE.dimensions).fill(0.5),
      origin: INST_HOME,
      createdAt: STAMP,
    });
  }
  const otherPut = await vectorStore.putVectors(VOYAGE_KEY, VOYAGE, other);
  assert.deepEqual(otherPut, { inserted: OTHER_KEYS, existing: 0 }, 'the home also holds 60 keys of another model');
}

// --- one home, one snapshot, two members -----------------------------------------------

describe('a joining machine imports the home\'s content-addressed vectors', () => {
  const home = {};
  const main = {};
  const older = {};

  before(async () => {
    process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM = '1';
    vecReady = probeVec();
    if (!vecReady) return; // every AC below skips inside its own body
    installSeams();

    home.root = makeRoot('home');
    home.db = openHome(home.root);
    await buildHome(home.db);
    home.vectorMax = vectorMaxOf(home.db, INST_HOME);
    home.snapshot = await join.createJoinSnapshot({ db: home.db, brainDir: home.root });
    assert.equal(home.snapshot.ok, true);
    assert.deepEqual(home.snapshot.vector, { [INST_HOME]: home.vectorMax }, 'the snapshot vector is the home\'s clock');

    // --- the member: a bare handle over a copy of the same template, empty replicated world ---
    main.root = makeRoot('member');
    main.db = openMemberCopy('member.db');
    setIdentity(main.db, INST_MEMBER);
    clearReplicated(main.db);
    seedClocks(main.db);
    assert.equal(keyCount(main.db), 0, 'the member starts with no vectors');

    main.path = inboxCopy(main.root, home.snapshot, `join-${home.snapshot.joinId}.db`);
    const started = startImport(main.db, main.root, {
      joinId: home.snapshot.joinId,
      path: main.path,
      sha256: home.snapshot.sha256,
      homeInstanceId: INST_HOME,
    });
    assert.equal(started.state, 'verifying', 'a fresh join is accepted');
    main.run = await runImport(main.db, { limit: 40 });

    // --- An OLDER home, whose snapshot has no embedding_keys table ---
    older.root = makeRoot('older');
    older.path = inboxCopy(older.root, home.snapshot, 'join-old-home.db');
    const writable = new Database(older.path);
    writable.exec(`DROP TABLE IF EXISTS ${KEYS}`);
    writable.close();
    older.sha256 = sha256File(older.path);
    // Probed HERE, not in the test body: a completed join deletes the member's inbox copy.
    const look = new Database(older.path, { readonly: true, fileMustExist: true });
    try {
      older.tableGone = look.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(KEYS) === undefined;
    } finally {
      look.close();
    }
    older.db = openMemberCopy('older-member.db');
    setIdentity(older.db, INST_MEMBER);
    clearReplicated(older.db);
    startImport(older.db, older.root, {
      joinId: 'older-home', path: older.path, sha256: older.sha256, homeInstanceId: INST_HOME,
    });
    older.run = await runImport(older.db, { limit: 1000 });

    useDb(main.db);
  });

  after(async () => {
    clearSeams();
    for (const db of open.splice(0)) {
      try { db.close(); } catch { /* expected: a test may already have closed its handle */ }
    }
    try { brain.closeDb(true); } catch { /* expected: the home may already be closed */ }
    delete process.env.MEMDA_ALLOW_EMBEDDED_BRAIN_IN_CTM;
    await settle();
    for (const root of [home.root, main.root, older.root]) {
      if (root) fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('(proof): vec0 is registered per CONNECTION and serves the ATTACHED snapshot schema', (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    const first = home.db.prepare(`SELECT rowid AS rowid FROM ${KEYS} WHERE model_key = ? ORDER BY rowid ASC LIMIT 1`).get(NOMIC_KEY);
    const expected = vecBytesOf(home.db, CAS_VEC, first.rowid);
    assert.equal(expected.length, DIM, 'the home holds 768 int8 bytes for its first key');

    const probe = new Database(path.join(home.root, 'vec0-proof.db'));
    try {
      probe.prepare('ATTACH DATABASE ? AS snap').run(home.snapshot.path);
      // Before the extension is loaded on THIS connection the attached vec0 table cannot even be
      // prepared: sqlite-vec registers its module with one sqlite handle, never with the process.
      assert.throws(
        () => probe.prepare(`SELECT embedding FROM snap."${CAS_VEC}" WHERE rowid = ?`).get(first.rowid),
        /no such module: vec0/,
        'an attached vec0 table is unreadable until sqlite-vec is loaded on this connection',
      );
      sqliteVec.load(probe);
      const row = probe.prepare(`SELECT embedding FROM snap."${CAS_VEC}" WHERE rowid = ?`).get(first.rowid);
      assert.deepEqual(Buffer.from(row.embedding), expected, 'once loaded, the same connection reads the snapshot bytes verbatim');
    } finally {
      try { probe.close(); } catch { /* expected: the proof handle is closed right here */ }
    }
  });

  it('240 keys, byte-identical vec rows and 240 snapshot clock rows land on the member', (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    assert.equal(main.run.status.state, 'done', `the join finished (${main.run.status.error || 'no error'})`);
    assert.equal(main.run.status.embeddings, 'imported');
    assert.equal(main.run.status.imported.embedding_keys, DISTINCT, 'the step reports what it inserted');
    assert.equal(keyCount(main.db), DISTINCT, 'exactly 240 keys: the other model\'s 60 are ignored');
    assert.equal(modelKeyCount(main.db, NOMIC_KEY), DISTINCT);
    assert.equal(modelKeyCount(main.db, VOYAGE_KEY), 0, 'a known model that is not the active one is not imported');
    assert.equal(clockRowsForKeys(main.db).length, DISTINCT, 'one brain_row_clock row per copied key');

    for (let index = 0; index < DISTINCT; index += 1) {
      const key = memoryText(index);
      const hash = textHash(key);
      const rowId = `${NOMIC_KEY}|${hash.toString('hex')}`;
      const local = keyRow(main.db, NOMIC_KEY, hash);
      assert.ok(local, `the member holds ${key}`);
      assert.equal(local.origin, INST_HOME, 'the address keeps the home as its origin');
      assert.equal(local.createdAt, STAMP, 'created_at comes from the snapshot');
      const from = keyRow(home.db, NOMIC_KEY, hash);
      assert.deepEqual(vecBytesOf(main.db, CAS_VEC, local.rowid), vecBytesOf(home.db, CAS_VEC, from.rowid),
        `the vec row for ${key} is byte-identical (snapshot rowid -> member rowid)`);

      const clock = main.db.prepare('SELECT origin_instance_id AS origin, origin_seq AS seq, deleted AS deleted FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get(KEYS, rowId);
      assert.ok(clock, `a clock row was copied for ${key}`);
      assert.equal(clock.origin, INST_HOME, 'the clock row is the snapshot\'s origin');
      assert.equal(Number(clock.deleted), 0);
      const snapClock = home.db.prepare('SELECT origin_seq AS seq FROM brain_row_clock WHERE table_name = ? AND row_id = ?').get(KEYS, rowId);
      assert.equal(Number(clock.seq), Number(snapClock.seq), 'and its snapshot seq');
    }

    // The four replicated tables still import, so the step was ADDED, not substituted.
    assert.equal(main.db.prepare('SELECT count(*) AS c FROM memories').get().c, HOME_MEMORIES);
  });

  it('One slice round links all 300 memories with 0 provider calls', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    useDb(main.db);
    loadVec(main.db);
    assert.equal(providerCalls, 0, 'the join itself never calls a provider');

    const slice = await backfillV2.embedSliceV2({ entityType: 'memory', limit: HOME_MEMORIES + 50 });

    assert.equal(providerCalls, 0, 'a CAS hit links with no provider call');
    assert.equal(providerTexts.length, 0, 'not one text was sent to the provider');
    assert.equal(slice.computed, 0, 'nothing had to be computed');
    assert.equal(slice.linked, HOME_MEMORIES, 'every joined memory resolved to an imported key');
    assert.equal(slice.failedIds.length, 0);
    assert.equal(main.db.prepare("SELECT count(*) AS c FROM embedding_refs WHERE entity_type = 'memory'").get().c, HOME_MEMORIES);
    assert.equal(keyCount(main.db), DISTINCT, 'linking refs mints no new key');
  });

  it('a feed round from the home re-sends none of the snapshot keys', (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    useDb(home.db);
    loadVec(home.db);

    const since = readVv(main.db);
    assert.equal(Number(since[INST_HOME]), home.vectorMax, 'the join merged the snapshot vector');
    const drained = v2.changesSince(home.db, { since, limit: 2000 });
    assert.equal(drained.entries.length, 0, 'nothing is left to send after the merge');

    // Negative control: from zero the same feed DOES carry all 240 nomic keys, so the empty page
    // above is the merged vector's doing and not an empty feed.
    const all = v2.changesSince(home.db, { since: {}, limit: 2000 });
    const served = all.entries.filter((entry) => entry.table === KEYS && !entry.deleted);
    assert.equal(served.length, DISTINCT, 'the home serves all 240 nomic keys');
    for (const entry of served) {
      assert.equal(Buffer.from(entry.payload.vector_b64, 'base64').length, DIM, 'int8 in, int8 out');
    }
    const dead = all.entries.filter((entry) => entry.table === KEYS && entry.deleted);
    assert.equal(dead.length, OTHER_KEYS, 'the other model\'s keys travel as deletes');
    assert.equal(all.entries.length, HOME_MEMORIES + DISTINCT + OTHER_KEYS, 'the page holds the whole snapshot clock');
    assert.equal(all.more, false);
  });

  it('the member\'s join file is gone and no local seq was minted', (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    assert.ok(!fs.existsSync(main.path), 'the member\'s inbox copy is removed once the import is done');
    const identity = main.db.prepare('SELECT instance_id FROM brain_local_identity WHERE id = 1').get();
    assert.equal(identity.instance_id, INST_MEMBER, 'the member keeps its own identity');
    assert.equal(vectorMaxOf(main.db, INST_MEMBER), 0, 'importing a snapshot mints no local seq (the sentinel was on)');
  });

  it('a snapshot from an older home (no embedding_keys table) joins as an EMPTY step', (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    assert.equal(older.tableGone, true, 'the older snapshot really has no embedding_keys table');
    assert.ok(!fs.existsSync(older.path), 'the older join file was removed too — it reached done, not failed');
    assert.equal(older.run.status.state, 'done', `the join completes (${older.run.status.error || 'no error'})`);
    assert.equal(older.run.status.imported.embedding_keys, 0, 'the step imported nothing');
    assert.equal(older.run.status.embeddings, 'imported', 'the step ran — it was simply empty');
    assert.equal(keyCount(older.db), 0);
    assert.equal(clockRowsForKeys(older.db).length, 0);
    assert.equal(older.db.prepare('SELECT count(*) AS c FROM memories').get().c, HOME_MEMORIES, 'the four tables still import');
    useDb(main.db);
  });
});

// --- the chunk budget --------------------------------------------------------------------

describe('the embedding_keys step respects the chunk budget', () => {
  const big = {};

  before(async () => {
    if (!probeVec()) return; // the body skips
    installSeams();
    big.root = makeRoot('big');
    big.db = openHome(big.root);
    setIdentity(big.db, INST_HOME);
    clearReplicated(big.db);
    seedClocks(big.db);
    assert.deepEqual(await putNomicKeys(big.db, 'big', 0, 1200), { inserted: 1200, existing: 0 });
    big.snapshot = await join.createJoinSnapshot({ db: big.db, brainDir: big.root });

    big.member = openMemberCopy('big-member.db');
    setIdentity(big.member, INST_MEMBER);
    clearReplicated(big.member);
    big.copy = inboxCopy(big.root, big.snapshot, `join-${big.snapshot.joinId}.db`);
    startImport(big.member, big.root, {
      joinId: big.snapshot.joinId, path: big.copy, sha256: big.snapshot.sha256, homeInstanceId: INST_HOME,
    });
  });

  after(async () => {
    clearSeams();
    for (const db of open.splice(0)) {
      try { db.close(); } catch { /* expected: a test may already have closed its handle */ }
    }
    try { brain.closeDb(true); } catch { /* expected: the home may already be closed */ }
    await settle();
    if (big.root) fs.rmSync(big.root, { recursive: true, force: true });
  });

  it('takes at least 3 pages of 500 and advances the cursor inside the step', { timeout: HANG_MS }, async (t) => {
    if (!vecReady) return t.skip('sqlite-vec unavailable on this host');
    useDb(big.member);
    loadVec(big.member);

    const pages = [];
    for (let step = 0; step < 40; step += 1) {
      const record = join.readJoinRecord(big.member);
      if (!record || ['done', 'failed', 'none'].includes(record.state)) break;
      const entering = record.table === KEYS ? { after: Number(record.after) || 0 } : null;
      await join.joinImportStep(big.member, { limit: 500 });
      if (entering) pages.push(entering);
    }

    assert.ok(pages.length >= 3, `a 1,200-key snapshot needs at least 3 pages of 500, saw ${pages.length}`);
    assert.equal(pages[0].after, 0, 'the step starts at its first rowid');
    for (let index = 1; index < pages.length; index += 1) {
      assert.ok(pages[index].after > pages[index - 1].after,
        `page ${index} advances the cursor (${pages[index - 1].after} -> ${pages[index].after})`);
    }
    const status = join.joinStatus(big.member);
    assert.equal(status.state, 'done');
    assert.equal(status.embeddings, 'imported');
    assert.equal(status.imported.embedding_keys, 1200, 'every key arrives exactly once');
    assert.equal(keyCount(big.member), 1200);
    assert.equal(clockRowsForKeys(big.member).length, 1200);
    assert.equal(Number(status.imported.memories), 0, 'the other steps are still empty');
    useDb(big.db);
  });
});
