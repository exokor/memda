'use strict';

// The `embedding_keys` half of the v2 brain-sync feed — capture, serve,
// apply. The vector set RIDES the existing feed (no new route, no new edge, nothing waits on
// embedding) and is GROW-ONLY: a vector is a pure function of its address
// `<model_key>|<sha256(text)>`, so the same address computed on two machines is the same bytes
// — a local GC delete therefore never travels, and a received vector is stored as bytes,
// never recomputed.
//
// The three moving parts live here so the large sync files grow by one delegating line each
// (brain/brain-sync-v2.js `_feedEntry`/`applyChanges`/`digest`):
//   1. the capture trigger   — one clock row per LOCALLY computed key, the same shape as the
//                              twelve triggers brain/brain-sync-v2-schema.js builds;
//   2. the clock seed        — for keys written before that trigger existed;
//   3. the feed payload reader + the receiver's writer.
//
// Not a replicated table: `embedding_keys` has no watch columns and no LWW, so it must
// NOT be added to REPLICATED_TABLES — the feed and apply handle it with their own branch.
//
// Both writers here
// (`applyKeyEntry`, `importSnapshotKeysPage`) go through `_insertVecRow`, which now also brings
// vector-store's DERIVED memory-only table in line for the key it just stored — a `memory` ref
// may be linked before its vector arrives (linkRefs tolerates a missing CAS row), and the
// memory-vec backfill only copies rowids whose CAS vector already existed, so a sync-applied
// vector would otherwise never reach memory search once the pass is recorded complete.
//
// Adds the fourth moving part: `importSnapshotKeysPage`, the page
// brain/brain-join.js runs as its `embedding_keys` step. A join copies the home's whole brain
// file and then moves the member's version vector up to the snapshot's (`_mergeVector`), so the
// feed never re-sends what the snapshot already held — without this step a joined (or newly
// promoted) machine would never receive the vectors the home computed before it joined. The key
// rows, their bytes and their clock rows therefore come from the SNAPSHOT, never from a
// provider, and the bytes are copied verbatim by rowid mapping.

const crypto = require('node:crypto');
const { localBrainInstanceId, BACKFILL_CLOCK } = require('../brain/brain-sync-store');
const { modelKeyFor } = require('./embedding-input');
const { casVecTableName, _syncMemoryMembership } = require('./vector-store');

const EMBEDDING_KEYS_TABLE = 'embedding_keys';
// Deliberately NOT `brain_outbox_*`: that prefix names the 12 replicated-table capture triggers that
// brain-sync-v2-schema.js and its tests enumerate; this one rides the ensures list instead.
const CAPTURE_TRIGGER = 'embedding_keys_capture_ai';
// The one fragment an absent/older body does not carry — the row-id spelling both the trigger
// and parseKeyRowId() use. The installed-SQL probe (same idea as BRAIN_SYNC_V2_MARKER).
const CAPTURE_MARKER = 'lower(hex(NEW.text_hash))';
const HASH_HEX_RE = /^[0-9a-f]{64}$/;
const DEFAULT_SEED_LIMIT = 2000;
// The join page size when a caller names none (brain-join always passes its own chunk,
// which is <= JOIN_CHUNK_ROWS = 500, so this is only the safe standalone default).
const DEFAULT_JOIN_KEY_PAGE = 1000;
// The `brain_row_clock` id list is bound as SQL parameters, and SQLite's default parameter limit
// is 999 — copy the page's clock rows in chunks that keep headroom.
const CLOCK_COPY_CHUNK = 500;
// Host-local kv counters (never replicated): "this box received a vector for an address it had
// already computed itself" and "this box skipped an entry for a model it does not serve".
const DUPLICATE_RECEIVED_KEY = 'embeddings:sync:duplicate_received';
const UNKNOWN_MODEL_SKIPPED_KEY = 'embeddings:sync:unknown_model_skipped';

// The WHEN sentinel and the local-origin guard are byte-identical to the ones in
// brain-sync-v2-schema.js's buildBrainSyncV2Triggers(): the sentinel is the connection-scoped
// TEMP table brain/schema.js's createBrainSyncSentinel drops in for the duration of an apply,
// so a received key is never re-captured as a local write.
//
// DDL (lint/ddl-outside-runner.config.json): reachable only through the runner's
// `embedding-keys-capture` ensures entry in brain/schema-ensures.js — that entry is what both
// the fresh (baseline+stamp) and the upgrade path run.
const SKIP_WHEN = "NOT EXISTS (SELECT 1 FROM pragma_table_list WHERE name = 'brain_sync_applying')";
const LOCAL_IDENTITY = "COALESCE((SELECT instance_id FROM brain_local_identity WHERE id = 1), '')";
const CLOCK_ROW_ID = "NEW.model_key || '|' || lower(hex(NEW.text_hash))";
const CAPTURE_DDL = `
    DROP TRIGGER IF EXISTS ${CAPTURE_TRIGGER};
    CREATE TRIGGER IF NOT EXISTS ${CAPTURE_TRIGGER} AFTER INSERT ON ${EMBEDDING_KEYS_TABLE}
    WHEN ${SKIP_WHEN}
      AND NEW.origin_instance_id = ${LOCAL_IDENTITY}
    BEGIN
      INSERT INTO brain_local_seq (id, next_seq) VALUES (1, 1)
      ON CONFLICT(id) DO UPDATE SET next_seq = next_seq + 1;
      INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
      VALUES ('${EMBEDDING_KEYS_TABLE}', ${CLOCK_ROW_ID},
              strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ${LOCAL_IDENTITY},
              (SELECT next_seq FROM brain_local_seq WHERE id = 1), 0)
      ON CONFLICT(table_name, row_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        origin_instance_id = excluded.origin_instance_id,
        origin_seq = excluded.origin_seq,
        deleted = excluded.deleted;
      INSERT INTO brain_vv (origin_instance_id, max_seq)
      VALUES (${LOCAL_IDENTITY}, (SELECT next_seq FROM brain_local_seq WHERE id = 1))
      ON CONFLICT(origin_instance_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq);
    END;
  `;

// ---------------------------------------------------------------------------
// Runtime seam
// ---------------------------------------------------------------------------
// This module needs exactly two things it cannot own: the ACTIVE embedding model's config (its
// `key` names the vec table, `dimensions`/`quantize` size the row) and a way to load sqlite-vec
// in this process. Both live in embeddings.js, which must never be required at module load from
// here (brain/schema.js -> schema-ensures.js -> this file is a boot edge, and tools/dependency-lint.js
// pins cycles at 0). read-dispatch.js installs the equivalent seam on vector-store; tests call
// _setRuntime() directly.
let _runtime = null;
let _fallback = null;

function _setRuntime(fn) {
  _runtime = fn;
}

function _fallbackDeps() {
  if (!_fallback) {
    // Lazy, memoized, production-only: embeddings.js is the single truth for both seams. It does
    // not require this file, so the edge closes no cycle.
    const embeddings = require('../embeddings');
    _fallback = {
      getModelConfig: () => (typeof embeddings.getModelConfig === 'function' ? embeddings.getModelConfig() : null),
      ensureVecLoaded: () => (typeof embeddings.ensureVecLoaded === 'function' ? !!embeddings.ensureVecLoaded() : false),
      // The model REGISTRY (EMBEDDING_MODELS), not just the active one. A member with no
      // active model (no reachable provider — the model choice is per box) still imports the keys
      // of every model it knows the shape of, so its vectors are already there the day it enables
      // one (see _importModelKeys).
      getModelConfigs: () => (embeddings && typeof embeddings.EMBEDDING_MODELS === 'object' ? embeddings.EMBEDDING_MODELS : null),
    };
  }
  return _fallback;
}

function _deps() {
  if (_runtime) return _runtime() || {};
  return _fallbackDeps();
}

function _db(fallback) {
  if (fallback) return fallback;
  const fromDeps = _deps();
  if (typeof fromDeps.getDb === 'function') {
    const db = fromDeps.getDb();
    if (db) return db;
  }
  return require('../lib/brain-events').brainProxy.getDb();
}

// The active model's config, or null when this process cannot tell (no embeddings layer). The
// caller treats null as "nothing to serve / nothing to accept".
function _activeConfig() {
  const deps = _deps();
  const config = typeof deps.getModelConfig === 'function' ? deps.getModelConfig() : null;
  return config && config.name ? config : null;
}

// Readiness is per-connection, not per-process: the caller's handle is passed through so a seam
// that can load on an explicit connection does (embeddings.js's own ensureVecLoaded() ignores the
// argument and loads on its adapter's db — which IS this connection in production, where the
// adapter's handle and the owner's handle are the same object).
function _ensureVecLoaded(db) {
  const deps = _deps();
  return typeof deps.ensureVecLoaded === 'function' ? !!deps.ensureVecLoaded(db) : false;
}

// ---------------------------------------------------------------------------
// Address
// ---------------------------------------------------------------------------

function keyRowId(modelKey, hash) {
  const hex = Buffer.isBuffer(hash) ? hash.toString('hex') : String(hash == null ? '' : hash).toLowerCase();
  return `${modelKey}|${hex}`;
}

// `${model_key}|${sha256 hex lowercase}` -> { modelKey, hash } or null. The model key itself may
// contain no '|'? It may (nothing forbids it) — so split at the LAST '|', which is the only one
// that can precede a 64-char hex digest.
function parseKeyRowId(rowId) {
  const raw = String(rowId == null ? '' : rowId);
  const cut = raw.lastIndexOf('|');
  if (cut <= 0) return null;
  const modelKey = raw.slice(0, cut);
  const hex = raw.slice(cut + 1);
  if (!modelKey || !HASH_HEX_RE.test(hex)) return null;
  return { modelKey, hash: Buffer.from(hex, 'hex') };
}

// ---------------------------------------------------------------------------
// Capture (DDL — sanctioned; see the header)
// ---------------------------------------------------------------------------

// Idempotent by inspection, exactly like applyBrainSyncSchemaV2: one sqlite_master probe, and the
// trigger is (re)created only when it is missing or its stored SQL predates this body.
function ensureEmbeddingKeysCapture(d) {
  const db = _db(d);
  let installed = false;
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(CAPTURE_TRIGGER);
    installed = !!row && String(row.sql || '').includes(CAPTURE_MARKER);
  } catch {
    // HANDLE: a handle that cannot answer the probe (a recording stub) has no trigger — install it
    installed = false;
  }
  if (installed) return { ok: true, created: false };
  db.exec(CAPTURE_DDL);
  return { ok: true, created: true };
}

// ---------------------------------------------------------------------------
// Clock seed — keys written before the trigger existed
// ---------------------------------------------------------------------------

// The same self-initialising counter the capture triggers use (mirrors brain-sync-store.js's
// private _nextLocalSeq/_bumpLocalVv: a seed and a live write can never mint the same seq).
function _nextLocalSeq(db) {
  db.prepare(`
    INSERT INTO brain_local_seq (id, next_seq) VALUES (1, 1)
    ON CONFLICT(id) DO UPDATE SET next_seq = next_seq + 1
  `).run();
  return Number(db.prepare('SELECT next_seq FROM brain_local_seq WHERE id = 1').get().next_seq);
}

function _bumpLocalVv(db, originInstanceId, seq) {
  if (!(seq > 0)) return;
  db.prepare(`
    INSERT INTO brain_vv (origin_instance_id, max_seq) VALUES (?, ?)
    ON CONFLICT(origin_instance_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)
  `).run(originInstanceId, seq);
}

// One bounded, resumable page: every key THIS box computed (origin_instance_id = local id, so a
// key adopted from a foreign row is not ours to announce) that has no clock row yet gets
// one, stamped with the history clock so any real edit wins (LWW reads the clock first). Nothing
// here fires the capture trigger — inserting into brain_row_clock/brain_local_seq/brain_vv fires
// none — and an already-seeded key no longer matches, so the walk is naturally resumable and a
// second call seeds 0.
function seedEmbeddingKeysClock(d, { limit = DEFAULT_SEED_LIMIT } = {}) {
  const db = _db(d);
  const budget = Math.max(0, Math.floor(Number(limit) || 0));
  const localId = localBrainInstanceId(db);
  // No identity yet: nothing is addressable, and guessing one would fork this host's seq space.
  if (!localId || budget === 0) return { seeded: 0, done: false };
  const rows = db.prepare(`
    SELECT k.model_key AS modelKey, k.text_hash AS textHash
      FROM ${EMBEDDING_KEYS_TABLE} k
     WHERE k.origin_instance_id = ?
       AND NOT EXISTS (
         SELECT 1 FROM brain_row_clock c
          WHERE c.table_name = ? AND c.row_id = k.model_key || '|' || lower(hex(k.text_hash))
       )
     ORDER BY k.rowid ASC
     LIMIT ?
  `).all(localId, EMBEDDING_KEYS_TABLE, budget);
  const stamp = db.prepare(`
    INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
    VALUES (?, ?, ?, ?, ?, 0)
    ON CONFLICT(table_name, row_id) DO NOTHING
  `);
  let seeded = 0;
  let maxSeq = 0;
  db.transaction(() => {
    for (const row of rows) {
      const seq = _nextLocalSeq(db);
      const info = stamp.run(EMBEDDING_KEYS_TABLE, keyRowId(row.modelKey, row.textHash), BACKFILL_CLOCK, localId, seq);
      if (info.changes !== 1) continue; // a clock row appeared under us (a live write): keep the seq, drop the seed
      seeded += 1;
      maxSeq = Math.max(maxSeq, seq);
    }
    _bumpLocalVv(db, localId, maxSeq);
  }).immediate();
  // `done` = this page reached the end of what needed seeding (a full page means "call again").
  return { seeded, done: rows.length < budget };
}

// ---------------------------------------------------------------------------
// Serve
// ---------------------------------------------------------------------------

function _tableExists(db, name) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    // HANDLE: a handle that cannot answer has no table — the caller ships a null payload
    return false;
  }
}

// The vector for this key row, as stored bytes (int8, 1 byte/dim) — or null when this box has no
// vec row (a key adopted without its vector, or sqlite-vec unavailable here). probe FIRST, then
// load: preparing against a missing vec0 table throws, and so does a vec0 statement with the
// extension absent.
function _readVectorBytes(db, config, keyRowid) {
  const table = casVecTableName(config);
  if (!_tableExists(db, table)) return null;
  if (!_ensureVecLoaded(db)) return null;
  try {
    const row = db.prepare(`SELECT embedding FROM "${table}" WHERE rowid = ?`).get(keyRowid);
    if (!row || row.embedding == null) return null;
    const bytes = Buffer.isBuffer(row.embedding) ? row.embedding : Buffer.from(row.embedding);
    return bytes.length ? bytes : null;
  } catch {
    // HANDLE: a vec0 read that fails (extension half-loaded, rowid gone) is "no bytes to ship";
    // the peer will pull it on a later round, and nothing here may fail a page.
    return null;
  }
}

// The feed payload for one `embedding_keys` clock row, or null when this box cannot serve it —
// the key row is gone (local GC), it belongs to a model this box does not serve, or its bytes
// are not on this connection. `_feedEntry` turns a null payload into `deleted: 1`, exactly like
// a missing replicated row, and the receiver writes nothing for a delete. A key
// that EXISTS but whose bytes cannot be read here throws EMBEDDING_KEY_UNSERVABLE instead (the
// page fails and is retried), so a transient read problem never becomes a permanent loss.
function readKeyEntryPayload(d, rowId) {
  const db = _db(d);
  const parsed = parseKeyRowId(rowId);
  if (!parsed) return null;
  const config = _activeConfig();
  // Only the ACTIVE model's keys are served. A key for a model this box does not
  // serve travels as a null payload and the receiver skips it (its own config disagrees too).
  if (!config || modelKeyFor(config) !== parsed.modelKey) return null;
  let key = null;
  try {
    key = db.prepare(`
      SELECT rowid AS rowid, model_key AS modelKey, text_hash AS textHash,
             origin_instance_id AS origin, created_at AS createdAt
        FROM ${EMBEDDING_KEYS_TABLE} WHERE model_key = ? AND text_hash = ?
    `).get(parsed.modelKey, parsed.hash);
  } catch {
    return null; // HANDLE: no embedding_keys table on this brain (embeddings never initialised) — nothing to serve
  }
  if (!key) return null;
  const bytes = _readVectorBytes(db, config, Number(key.rowid));
  if (!bytes) {
    // The key exists but its bytes cannot be read on this connection (sqlite-vec not loaded, vec
    // row missing). Shipping null here would read as a delete and the receiver would advance past
    // this seq for good, so fail the page instead: the puller retries on its next round.
    const err = new Error(`embedding key ${rowId} exists but its vector bytes are unreadable here`);
    err.code = 'EMBEDDING_KEY_UNSERVABLE';
    throw err;
  }
  return {
    model_key: String(key.modelKey),
    text_hash: Buffer.from(key.textHash).toString('hex'),
    origin_instance_id: String(key.origin == null ? '' : key.origin),
    created_at: String(key.createdAt == null ? '' : key.createdAt),
    vector_b64: bytes.toString('base64'),
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function _payloadObject(entry) {
  const raw = entry && typeof entry === 'object' ? entry.payload : null;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null; // HANDLE: an unparseable payload is a malformed entry — the caller counts it skipped
    }
  }
  return null;
}

function _bumpKv(db, key) {
  db.prepare(`
    INSERT INTO kv_store (key, value, updated_at) VALUES (?, '1', datetime('now'))
    ON CONFLICT(key) DO UPDATE SET
      value = CAST(COALESCE(kv_store.value, '0') AS INTEGER) + 1,
      updated_at = excluded.updated_at
  `).run(key);
}

function readCounter(db, key) {
  try {
    const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key);
    return row ? Number(row.value) || 0 : 0;
  } catch {
    return 0; // HANDLE: a brain with no kv_store yet holds no counter
  }
}

// ---------------------------------------------------------------------------
// Per-origin liveness
// ---------------------------------------------------------------------------
// The grace fallback (the `embedding_waits` + `MEMDA_EMBED_ORIGIN_GRACE_MS`) must never
// second-guess an origin that is still publishing. After the rollout a hub adopts its legacy
// vectors into the content-addressed store and ships them over the feed for hours, so a member
// that first-sees a hub-origin row without a key would otherwise compute it itself after 6 h —
// exactly the double work this backstop exists to prevent. So a receiver also records, per origin, the last moment it
// APPLIED one of that origin's `embedding_keys` entries, and computes a foreign-origin row locally
// only when its wait has elapsed AND that origin has been silent for a whole grace window (or has
// never published at all — a box with no Ollama never will, and its rows are still computed here
// after the grace). Host-local kv, never replicated: it describes THIS receiver's view of the feed.
const ORIGIN_LAST_KEY_PREFIX = 'embeddings:origin_last_key:';

function originLastKeyKvKey(origin) {
  return `${ORIGIN_LAST_KEY_PREFIX}${String(origin == null ? '' : origin)}`;
}

// One kv write per origin per page: the apply loop collects the origins whose entry it applied
// (inserted OR existing — both prove the origin is publishing) into a Set and calls this once,
// inside the page's IMMEDIATE transaction. A brain with no kv_store yet has nowhere to record
// liveness; its reader then sees "never published", which is the behaviour.
function noteOriginsPublishing(d, origins, nowIso) {
  const db = _db(d);
  const list = Array.isArray(origins) ? origins : [...(origins || [])];
  const at = String(nowIso == null ? '' : nowIso) || new Date().toISOString();
  if (!list.length || !_tableExists(db, 'kv_store')) return { noted: 0 };
  const upsert = db.prepare(`
    INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `);
  let noted = 0;
  for (const origin of list) {
    const id = String(origin == null ? '' : origin);
    if (!id) continue;
    upsert.run(originLastKeyKvKey(id), at);
    noted += 1;
  }
  return { noted };
}

// What noteOriginsPublishing last recorded for that origin, as ms epoch, or null when this box has
// never applied a key from it (an origin that never publishes — its rows still fall back after the
// grace, exactly as before).
function originLastKeyAt(d, origin) {
  const id = String(origin == null ? '' : origin);
  if (!id) return null;
  const db = _db(d);
  if (!_tableExists(db, 'kv_store')) return null;
  const row = db.prepare('SELECT value FROM kv_store WHERE key = ?').get(originLastKeyKvKey(id));
  if (!row || row.value == null) return null;
  const parsed = Date.parse(String(row.value));
  return Number.isFinite(parsed) ? parsed : null;
}

// The vec row is inserted with the same binds vector-store's own put path uses
// (`vec_int8(?)` for an int8 model) and the same BigInt rowid
// (_commitEmbeddingCasPut: `const rowid = BigInt(info.lastInsertRowid)` — a vec0 primary key
// rejects a JS number bound as a double with "Only integers are allows for primary key values"),
// so a received row is byte-identical to the one the origin computed — never re-quantized here.
//
// The same call brings the derived memory-only table in line for this key, in the SAME
// transaction as the insert, so a `memory` ref that was linked before its vector arrived becomes
// a memory-search candidate the moment the vector lands (putVectors is not the only writer of
// this table). `_syncMemoryMembership` decides membership from `embedding_refs` itself and is a
// no-op while the derived table — or the CAS table — does not exist yet.
function _insertVecRow(db, config, modelKey, keyRowid, hash, bytes) {
  const table = casVecTableName(config);
  const expr = config.quantize === 'int8' ? 'vec_int8(?)' : 'vec_f32(?)';
  db.prepare(`INSERT INTO "${table}"(rowid, embedding) VALUES (?, ${expr})`).run(BigInt(keyRowid), bytes);
  try {
    _syncMemoryMembership(db, config, modelKey, [hash]);
  } catch (err) {
    // REPORT: the derived table is an optimization and the page position advances either way, so a
    // failed membership sync (a corrupt/stale vtab, say) must not fail the peer's apply — the next
    // backfill pass re-derives it. Reported loudly because it silently costs search recall until then.
    console.error(`[vector-sync] memory-vec membership sync failed for ${modelKey}: ${err && err.message}`);
  }
}

// A `deleted` entry writes NOTHING: the address is pure, so a key this box has
// is still valid whatever a peer's GC did — the caller only advances the vector past it.
function applyKeyEntry(d, entry, { localId = '' } = {}) {
  const db = _db(d);
  const payload = _payloadObject(entry);
  if (!payload) return 'skipped';
  const modelKey = payload.model_key == null ? '' : String(payload.model_key);
  const config = _activeConfig();
  // An entry for a model this box does not serve is never stored (its vec table does not exist
  // here and its bytes mean nothing to this box's reader).
  if (!config || !modelKey || modelKeyFor(config) !== modelKey) {
    _bumpKv(db, UNKNOWN_MODEL_SKIPPED_KEY);
    return 'skipped';
  }
  const hashHex = payload.text_hash == null ? '' : String(payload.text_hash).toLowerCase();
  if (!HASH_HEX_RE.test(hashHex)) return 'skipped';
  const expected = _expectedByteLength(config);
  let bytes = null;
  try {
    bytes = Buffer.from(String(payload.vector_b64 == null ? '' : payload.vector_b64), 'base64');
  } catch {
    bytes = null; // HANDLE: a non-base64 payload is a malformed entry — skipped, never written
  }
  if (!bytes || bytes.length !== expected) return 'skipped';
  const hash = Buffer.from(hashHex, 'hex');
  let existing = null;
  try {
    existing = db.prepare(`SELECT rowid AS rowid, origin_instance_id AS origin FROM ${EMBEDDING_KEYS_TABLE} WHERE model_key = ? AND text_hash = ?`)
      .get(modelKey, hash);
  } catch {
    return 'skipped'; // HANDLE: no embedding_keys table here — an entry cannot be stored
  }
  // Already held. Count a double compute ONLY when the local copy is THIS box's own — receiving
  // a key this box computed itself is the only case in which two machines really did the same
  // work (a relayed third copy, whose local origin is the first sender, is not a new compute).
  if (existing) {
    if (localId && String(existing.origin) === String(localId)) _bumpKv(db, DUPLICATE_RECEIVED_KEY);
    return 'existing';
  }
  const origin = payload.origin_instance_id == null ? '' : String(payload.origin_instance_id);
  const createdAt = String(payload.created_at == null ? '' : payload.created_at) || new Date().toISOString();
  const info = db.prepare(`
    INSERT OR IGNORE INTO ${EMBEDDING_KEYS_TABLE} (model_key, text_hash, origin_instance_id, created_at)
    VALUES (?, ?, ?, ?)
  `).run(modelKey, hash, origin, createdAt);
  if (info.changes !== 1) {
    return 'existing'; // lost a race with another entry in the same page — the bytes are already there
  }
  // The vec table may not exist on this brain yet (a box whose embeddings were never
  // initialised, no Ollama): create it exactly as the write path does, in-process, before the
  // row goes in. The extension has to be loaded first, and ensureVecLoaded() is idempotent.
  if (!_ensureVecLoaded(db)) {
    // No sqlite-vec in this process: the key is stored (it is the address that matters, and the
    // receiver's own backfill can fill the bytes) but the vector cannot be. Never a failure.
    return 'inserted';
  }
  _commitCasVecTable(db, config);
  _insertVecRow(db, config, modelKey, Number(info.lastInsertRowid), hash, bytes);
  return 'inserted';
}

// 1 byte/dim for a quantised model, 4 for a float32 one — the same rule vector-store's
// _casColType applies to the table the bytes land in.
function _expectedByteLength(config) {
  const dimensions = Math.max(0, Math.floor(Number(config.dimensions) || 0));
  return dimensions * (config.quantize === 'int8' ? 1 : 4);
}

// The sync body of vector-store.ensureCasVecTable(): that wrapper is async (it can route to the
// brain owner), and an apply — or a join page — runs inside one synchronous IMMEDIATE
// transaction. Same DDL text, same table name, same column type — the table is created on THIS
// connection, which is the one the caller is about to insert into. Named `_commit*` like every
// other raw write reachable from a write path with no owner hop available.
function _commitCasVecTable(db, config) {
  const name = casVecTableName(config);
  if (_tableExists(db, name)) return;
  const type = `${config.quantize === 'int8' ? 'int8' : 'float'}[${Math.max(0, Math.floor(Number(config.dimensions) || 0))}]`;
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS "${name}" USING vec0(embedding ${type})`);
}

// ---------------------------------------------------------------------------
// Join snapshot import
// ---------------------------------------------------------------------------

// A table in the ATTACHED snapshot schema, probed through `snap.sqlite_master`. An older home
// has no `embedding_keys` table at all, and the join step is then
// simply empty — never an error.
function _snapTableExists(db, name) {
  try {
    return !!db.prepare("SELECT name FROM snap.sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    // HANDLE: no `snap` attachment (or a handle that cannot answer) holds no snapshot table
    return false;
  }
}

// Every model config this process knows about, from the runtime seam's registry
// (embeddings.js's EMBEDDING_MODELS). A seam that only resolves the ACTIVE model (a test, a
// stripped embedder) still yields that one, so the join works either way.
function _knownConfigs() {
  const deps = _deps();
  const registry = typeof deps.getModelConfigs === 'function' ? deps.getModelConfigs() : null;
  const out = [];
  if (registry && typeof registry === 'object') {
    for (const [name, config] of Object.entries(registry)) {
      if (!config || typeof config !== 'object') continue;
      out.push(config.name ? config : { name, ...config });
    }
  }
  if (!out.length) {
    const active = _activeConfig();
    if (active) out.push(active);
  }
  return out;
}

// The step imports the ACTIVE model's keys — the snapshot's other model keys are
// ignored, because their bytes are for a model this box cannot read at query time. A box with NO
// active model (the model choice is per box, and a joined box may have no reachable provider)
// still imports the keys of every model it knows: the address is all that matters and its bytes
// never need a provider, so those vectors are already there the day it enables one.
function _importModelKeys() {
  const configs = new Map();
  const active = _activeConfig();
  if (active) {
    configs.set(modelKeyFor(active), active);
    return configs;
  }
  for (const config of _knownConfigs()) configs.set(modelKeyFor(config), config);
  return configs;
}

// The vector bytes for one snapshot key row, read from the snapshot's OWN vec0 table by the
// SNAPSHOT's key rowid. sqlite-vec is loaded on `db`, and a module registered on a connection
// serves every attached schema, so `snap."embedding_cas_vec_<key>"` is readable exactly like the
// main one (the test proves it). Without the extension, or with no such row, the bytes are simply
// unreadable here and the caller counts the key skipped.
function _readSnapshotVectorBytes(db, config, snapRowid) {
  const table = casVecTableName(config);
  if (!_snapTableExists(db, table)) return null;
  if (!_ensureVecLoaded(db)) return null;
  const row = db.prepare(`SELECT embedding FROM snap."${table}" WHERE rowid = ?`).get(snapRowid);
  if (!row || row.embedding == null) return null;
  const bytes = Buffer.isBuffer(row.embedding) ? row.embedding : Buffer.from(row.embedding);
  return bytes.length ? bytes : null;
}

// The snapshot's brain_row_clock rows for the `embedding_keys` row ids this page walked — the
// same INSERT OR REPLACE "_copySnapshotClock" brain-join runs for the four replicated tables
// (The snapshot clock is the truth for those row ids). Runs with the sentinel on, so copying
// a clock row mints no local seq and leaves no tombstone.
function _copySnapshotKeyClock(db, ids) {
  if (!ids.length) return 0;
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  let copied = 0;
  for (let offset = 0; offset < ids.length; offset += CLOCK_COPY_CHUNK) {
    const chunk = ids.slice(offset, offset + CLOCK_COPY_CHUNK);
    const rows = db.prepare(`
      SELECT table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted
        FROM snap.brain_row_clock
       WHERE table_name = ? AND row_id IN (${chunk.map(() => '?').join(', ')})
    `).all(EMBEDDING_KEYS_TABLE, ...chunk);
    for (const row of rows) {
      upsert.run(
        String(row.table_name), String(row.row_id), String(row.updated_at == null ? '' : row.updated_at),
        String(row.origin_instance_id == null ? '' : row.origin_instance_id),
        Number(row.origin_seq) || 0, Number(row.deleted) ? 1 : 0,
      );
      copied += 1;
    }
  }
  return copied;
}

// One bounded page of the join's `embedding_keys` step, inside the caller's IMMEDIATE
// transaction, with the sentinel on and the snapshot attached as `snap`. Walks the snapshot's
// key rows STRICTLY FORWARD by rowid (`rowid > after`, the same cursor contract every other join
// step keeps) and copies, for each key the member does not already hold:
//
//   * the key row, with the SNAPSHOT's origin and created_at (the address's origin is the
//     machine that computed it, and a received key is never re-attributed);
//   * the vector bytes read from the snapshot's vec0 table by the SNAPSHOT rowid and written
//     under the MEMBER's own rowid (the rowid mapping) — the member's CAS vec table is created
//     first, inside this transaction, with the DDL `_commitCasVecTable` owns;
//   * the snapshot clock rows for the walked key row ids.
//
// A key whose vec table is missing, whose bytes are unreadable, or whose bytes do not match the
// model's own row length is SKIPPED and counted: a key without its bytes would make the feed's
// own read (readKeyEntryPayload) raise EMBEDDING_KEY_UNSERVABLE later. Refs are NOT imported —
// the slice derives them locally from a CAS hit, with no provider call.
//
// Returns `{ pageLength, lastRid, inserted, skipped, existing, clockRows }`; `pageLength` is the
// snapshot rows walked, so brain-join's step loop keeps its "a short page exhausts the step"
// rule and its row/time budget.
function importSnapshotKeysPage(d, { after = 0, limit = DEFAULT_JOIN_KEY_PAGE } = {}) {
  const db = _db(d);
  const cursor = Math.max(0, Math.floor(Number(after) || 0));
  const budget = Math.max(1, Math.floor(Number(limit) || 0) || DEFAULT_JOIN_KEY_PAGE);
  const empty = { pageLength: 0, lastRid: cursor, inserted: 0, skipped: 0, existing: 0, clockRows: 0 };
  // An older home has no embedding_keys table: the step is empty and the join moves on.
  if (!_snapTableExists(db, EMBEDDING_KEYS_TABLE)) return empty;
  const configs = _importModelKeys();
  if (!configs.size) return empty;
  const modelKeys = [...configs.keys()];
  const rows = db.prepare(`
    SELECT rowid AS rid, model_key AS modelKey, text_hash AS textHash,
           origin_instance_id AS origin, created_at AS createdAt
      FROM snap."${EMBEDDING_KEYS_TABLE}"
     WHERE rowid > ? AND model_key IN (${modelKeys.map(() => '?').join(', ')})
     ORDER BY rowid ASC LIMIT ?
  `).all(cursor, ...modelKeys, budget);
  const insertKey = db.prepare(`
    INSERT OR IGNORE INTO ${EMBEDDING_KEYS_TABLE} (model_key, text_hash, origin_instance_id, created_at)
    VALUES (?, ?, ?, ?)
  `);
  const ids = [];
  let inserted = 0;
  let skipped = 0;
  let existing = 0;
  for (const row of rows) {
    const modelKey = String(row.modelKey == null ? '' : row.modelKey);
    const config = configs.get(modelKey);
    const hash = Buffer.isBuffer(row.textHash) ? row.textHash : Buffer.from(row.textHash == null ? [] : row.textHash);
    if (!config || !hash.length) { skipped += 1; continue; }
    ids.push(keyRowId(modelKey, hash));
    // Read the bytes FIRST: the extension is loaded (and proved) before any key row exists, so a
    // connection without sqlite-vec never leaves an address that has no vector behind it.
    const bytes = _readSnapshotVectorBytes(db, config, Number(row.rid));
    if (!bytes || bytes.length !== _expectedByteLength(config)) { skipped += 1; continue; }
    const info = insertKey.run(
      modelKey, hash,
      String(row.origin == null ? '' : row.origin),
      String(row.createdAt == null ? '' : row.createdAt) || new Date().toISOString(),
    );
    // Already held (the local row and its bytes win) — only the clock row is
    // refreshed below, exactly as a replicated-table page does.
    if (info.changes !== 1) { existing += 1; continue; }
    _commitCasVecTable(db, config);
    _insertVecRow(db, config, modelKey, Number(info.lastInsertRowid), hash, bytes);
    inserted += 1;
  }
  const clockRows = _copySnapshotKeyClock(db, ids);
  return {
    pageLength: rows.length,
    lastRid: rows.length ? Number(rows[rows.length - 1].rid) || cursor : cursor,
    inserted,
    skipped,
    existing,
    clockRows,
  };
}

module.exports = {
  EMBEDDING_KEYS_TABLE,
  CAPTURE_TRIGGER,
  DUPLICATE_RECEIVED_KEY,
  UNKNOWN_MODEL_SKIPPED_KEY,
  keyRowId,
  parseKeyRowId,
  ensureEmbeddingKeysCapture,
  seedEmbeddingKeysClock,
  readKeyEntryPayload,
  applyKeyEntry,
  readCounter,
  ORIGIN_LAST_KEY_PREFIX,
  originLastKeyKvKey,
  noteOriginsPublishing,
  originLastKeyAt,
  importSnapshotKeysPage,
  _setRuntime,
};
