'use strict';

// Backfill v2 — ONE function resolves the vector for a batch of
// memory/knowledge entities, in this order, so a given text is computed at most once
// fleet-wide while the legacy `embedding_map` stays
// complete:
//
//   1. CAS hit      — one of the batch's distinct input hashes already has a key row for the
//                     model key: linkRefs only, no provider call.
//   2. Adopt legacy — no key, but embedding_map holds a vector for this entity/model that the
//                     row's brain_row_clock.updated_at does not post-date: copy the stored
//                     int8 bytes into the content-addressed store (putVectors int8 path) and
//                     link. No provider call.
//   3. Compute      — only when this box is the row's origin, or the row has been
//                     waiting past the origin grace period (EMBED_ORIGIN_GRACE_MS, 6 h). One
//                     `batchComputeEmbeddings(texts)` call per batch, distinct texts only;
//                     every entity with that hash links to the key.
//   4. Dual-write   — every entity that ends with a CAS ref also gets its legacy embedding_map
//                     row for the active model (float via embeddings.storeEmbeddingsBatch when
//                     this batch computed it; int8 bytes via the owner-routed legacy writer
//                     here when it only adopted/hit one).
//
// Deferred rows (another machine's origin) are recorded in the local-only `embedding_waits` table
// and counted; they are re-found on the next pass and are computed once the grace window has
// elapsed AND their origin has gone silent (refined — see vector-sync.js's
// noteOriginsPublishing), counted at kv `embeddings:fallback_computed`. A row deferred only
// because its origin is still publishing is counted separately as `deferredOriginActive`, so the
// rollout's duplicate-work risk is observable rather than inferred.
//
// Everything SQLite-writing here is owner-routed: the `embedding` scheduler pool runs its job
// in a child whose brain handle is read-only, so a direct write would throw there (the
// `_writeCustom` shape, reused).

const { embeddingInput, textHash, modelKeyFor } = require('./embedding-input');
const vectorStore = require('./vector-store');
const vectorSync = require('./vector-sync');
const casCutover = require('./cas-cutover');
const candidates = require('../brain/embedding-candidates');

const WAITS_TABLE = 'embedding_waits';
const CURSOR_PREFIX = 'backfill:embed-v2:';
const FALLBACK_GAUGE_KEY = 'embeddings:fallback_computed';
const ORIGIN_GRACE_ENV = 'MEMDA_EMBED_ORIGIN_GRACE_MS';
const DEFAULT_ORIGIN_GRACE_MS = 6 * 60 * 60 * 1000; // 21,600,000 ms
const OWNER_WRITE_TIMEOUT_MS = 60 * 1000;
// The cheap-slice loop moved here from loops/backfill.js's embedBatch (which sits at its
// file-size ratchet ceiling) — adoption and a CAS hit make NO provider call, so one batch call
// keeps slicing while it is cheap.
const EMBED_CHEAP_BUDGET_MS = 1500;
const EMBED_CHEAP_BUDGET_ENV = 'MEMDA_EMBED_CHEAP_BUDGET_MS';

// --- seams ---------------------------------------------------------------------------

// Test/DI seam, same shape as readiness.js: the embeddings module, the db handle and the kv
// pair are resolved lazily so this file loads (and a unit test runs) without a brain DB.
let _depsOverride = null;
function _setEmbedV2DepsForTesting(deps) { _depsOverride = deps === undefined ? null : deps; }

function _embeddings() {
  if (_depsOverride && _depsOverride.embeddings) return _depsOverride.embeddings;
  if (_depsOverride && typeof _depsOverride.loadEmbeddings === 'function') return _depsOverride.loadEmbeddings();
  // RETHROW: `../embeddings` ships in this package in every layout, so there is no legitimate
  // "module absent" case — a swallowed load failure (a nested MODULE_NOT_FOUND on the OSS
  // destination) read as "nothing to do" for two syncs while the real bug stayed hidden. The
  // callers' `!emb || typeof … !== 'function'` guards still cover an override without them.
  return require('../embeddings');
}

// The same db seam vector-store uses: lib/brain-events' proxy resolves whatever handle this
// process has open (the read-only worker handle included) without a require cycle back into
// embeddings.js.
function _db() {
  if (_depsOverride && typeof _depsOverride.getDb === 'function') return _depsOverride.getDb();
  return require('../lib/brain-events').brainProxy.getDb();
}

// The kv pair is reached through lib/brain-events' lazy proxy (never a static
// `require('../brain')`): this file is registered as a schema-ensures entry, so a static edge
// back to brain.js would close the brain.js → schema-ensures → backfill-embed-v2 → brain.js
// SCC that lint/dependency-rules.json pins at cycles: 0 (the same reason vector-store.js takes
// its db from the proxy).
function _brainProxy() {
  return require('../lib/brain-events').brainProxy;
}

function _getKv(key) {
  if (_depsOverride && typeof _depsOverride.getKv === 'function') return _depsOverride.getKv(key);
  try { return _brainProxy().getKv(key); } catch { return null; /* expected: no kv store yet (bootstrap) — a missing cursor/gauge reads as absent */ }
}

// readiness.js's kv route: the owner when this process does not hold the brain read-write,
// otherwise this process's own brain module (through the proxy above).
async function _writeKv(key, value) {
  if (_depsOverride && typeof _depsOverride.setKv === 'function') return _depsOverride.setKv(key, value);
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) return parentBrainOwner.setKv(key, value, { timeoutMs: OWNER_WRITE_TIMEOUT_MS });
  return _brainProxy().setKv(key, value);
}

function _localInstanceId() {
  try {
    return String(require('../brain/brain-sync-store').localBrainInstanceId(_db()) || '');
  } catch (err) {
    // REPORT: an origin stamp is bookkeeping; an unresolvable identity must not fail the batch.
    console.error(`[backfill-embed-v2] could not resolve local brain instance id: ${err && err.message}`);
    return '';
  }
}

function _originGraceMs() {
  const n = require('../lib/env-flags').intFlag(ORIGIN_GRACE_ENV, DEFAULT_ORIGIN_GRACE_MS);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_ORIGIN_GRACE_MS;
}

function _embedCheapBudgetMs() {
  const n = require('../lib/env-flags').intFlag(EMBED_CHEAP_BUDGET_ENV, EMBED_CHEAP_BUDGET_MS);
  return Number.isFinite(n) && n >= 0 ? n : EMBED_CHEAP_BUDGET_MS;
}

// --- byte/hash helpers (local, so this file needs no new export from vector-store) -----

function _toBuffer(value) {
  if (value == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === 'string') return Buffer.from(value, 'hex');
  if (Array.isArray(value)) return Buffer.from(value);
  if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
  return Buffer.alloc(0);
}

function _hashHex(value) { return _toBuffer(value).toString('hex'); }

// --- write routing (the _writeCustom shape) --------------------------------------

function _writeCustom(method, impl, payload) {
  const brainProxy = require('../lib/brain-events').brainProxy;
  if (brainProxy.isDbOpen() && !brainProxy.getDb().readonly) return impl(payload);
  const parentBrainOwner = require('../lib/parent-brain-owner-client');
  if (parentBrainOwner.isAvailable()) return parentBrainOwner.brainCall(method, [payload]);
  const err = new Error(`backfill-embed-v2: no writable brain and no brain owner available for ${method}`);
  err.code = 'MEMDA_BRAIN_WRITE_UNAVAILABLE';
  throw err;
}

// --- embedding_waits (local-only; never replicated) -----------------------------------

/**
 * Idempotent DDL for the local wait table. Registered in brain/schema-ensures.js so
 * every boot runs it (a brand-new database is `baseline + stamp` and never replays a
 * migration body), and reachable from a read-only worker child through the owner-routed
 * `embeddingCasEnsureWaits` write below.
 *
 * ONE sqlite_master probe first, like vector-store's ensure: when the table already exists this
 * returns without issuing further prepare() calls.
 */
function ensureEmbedWaitSchema(d) {
  const db = d || _db();
  const probe = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(WAITS_TABLE);
  if (probe && probe.name) return { ok: true, created: false };
  _commitCreateEmbedWaitTable(db);
  return { ok: true, created: true };
}

function _commitCreateEmbedWaitTable(db) {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS ${WAITS_TABLE} (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      model_key TEXT NOT NULL,
      first_seen_at INTEGER NOT NULL,
      PRIMARY KEY (entity_type, entity_id, model_key)
    )
  `).run();
}

function _commitEnsureEmbedWaitSchema() {
  return ensureEmbedWaitSchema(_db());
}

/** Record "this box first saw this entity waiting for this model at `firstSeenAt`". */
async function _recordWaits(rows) {
  if (!rows.length) return { recorded: 0 };
  return _writeCustom('embeddingCasWaitRecord', _commitEmbedWaitRecord, {
    rows: rows.map((r) => ({
      entityType: String(r.entityType), entityId: String(r.entityId),
      modelKey: String(r.modelKey), firstSeenAt: Number(r.firstSeenAt),
    })),
  });
}

function _commitEmbedWaitRecord({ rows = [] } = {}) {
  const db = _db();
  const insert = db.prepare(
    `INSERT OR IGNORE INTO ${WAITS_TABLE} (entity_type, entity_id, model_key, first_seen_at) VALUES (?, ?, ?, ?)`
  );
  let recorded = 0;
  db.transaction(() => {
    for (const row of rows) recorded += insert.run(row.entityType, row.entityId, row.modelKey, row.firstSeenAt).changes || 0;
  })();
  return { recorded };
}

/** Drop the waits whose entity now has a key. */
async function _clearWaits(rows) {
  if (!rows.length) return { cleared: 0 };
  return _writeCustom('embeddingCasWaitClear', _commitEmbedWaitClear, {
    rows: rows.map((r) => ({ entityType: String(r.entityType), entityId: String(r.entityId), modelKey: String(r.modelKey) })),
  });
}

function _commitEmbedWaitClear({ rows = [] } = {}) {
  const db = _db();
  const del = db.prepare(`DELETE FROM ${WAITS_TABLE} WHERE entity_type = ? AND entity_id = ? AND model_key = ?`);
  let cleared = 0;
  db.transaction(() => {
    for (const row of rows) cleared += del.run(row.entityType, row.entityId, row.modelKey).changes || 0;
  })();
  return { cleared };
}

// --- legacy dual-write from int8 bytes -----------------------------------

// Mirrors embeddings.js's _commitUpsertEmbeddingRow / _commitEmbeddingUpsertBatch for the
// one case storeEmbeddingsBatch cannot serve: the batch only has int8 bytes (an adoption or
// a CAS hit), so there is no float vector to hand it. Insert-only (nothing to update when a
// legacy row already exists — the caller skips those), and it never touches a row that
// belongs to another model (the active-model switch owns that path in embeddings.js).
function _commitEmbeddingLegacyInt8Upsert({ modelKey, modelName, items = [] } = {}) {
  const db = _db();
  const vecTable = `embedding_vec_${modelKey}`;
  const declared = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(vecTable);
  if (!declared || !/int8\s*\[/.test(declared.sql || '')) {
    return { written: 0, skipped: items.length, reason: 'legacy_vec_not_int8' };
  }
  const insertMap = db.prepare("INSERT INTO embedding_map(entity_id, entity_type, model, created_at) VALUES (?, ?, ?, datetime('now'))");
  const insertVec = db.prepare(`INSERT INTO "${vecTable}"(rowid, embedding) VALUES (?, vec_int8(?))`);
  const findAny = db.prepare('SELECT model FROM embedding_map WHERE entity_id = ? LIMIT 1');
  let written = 0;
  let skipped = 0;
  db.transaction(() => {
    for (const item of items) {
      if (findAny.get(item.entityId)) { skipped += 1; continue; }
      const info = insertMap.run(item.entityId, item.entityType, modelName);
      insertVec.run(BigInt(info.lastInsertRowid), _toBuffer(item.int8));
      written += 1;
    }
  })();
  return { written, skipped };
}

/** The stored bytes of one content-addressed key (its rowid is the vec0 rowid). */
function _readCasBytes(db, config, rowid) {
  try {
    const row = db.prepare(`SELECT embedding AS bytes FROM "${vectorStore.casVecTableName(config)}" WHERE rowid = ?`).get(rowid);
    return row ? row.bytes : null;
  } catch {
    // expected: the CAS vec table does not exist yet on this box (it is created on demand) —
    // "no bytes" simply means the legacy row cannot be reconstructed from here.
    return null;
  }
}

// --- the batch resolver --------------------------------------------------------------

function _emptyResult() {
  return { linked: 0, adopted: 0, computed: 0, fallbackComputed: 0, deferred: 0, deferredOriginActive: 0, blank: 0, failedIds: [], blankIds: [], providerFailed: false };
}

// Refined: an origin is SILENT here when this box has applied no `embedding_keys`
// entry from it within the last grace window — resolved once per origin per batch (the same origin
// repeats across a batch's rows). An origin this box has never heard from counts as silent: a box
// with no Ollama never publishes, and its rows still need a vector on the machines that read them.
function _originSilent(cache, db, origin, now, graceMs) {
  if (!cache.has(origin)) cache.set(origin, vectorSync.originLastKeyAt(db, origin));
  const lastKeyAt = cache.get(origin);
  return lastKeyAt == null || now - lastKeyAt >= graceMs;
}

/**
 * Resolve the vector for every row in `rows` (+ the dual-write of step 4).
 *
 * @param {'memory'|'knowledge'} entityType
 * @param {Array<object>} rows  rows carrying `id` plus the columns `embeddingInput` reads
 * @param {{ now?: number, graceMs?: number }} [options]
 * @returns {Promise<{ linked:number, adopted:number, computed:number, fallbackComputed:number,
 *   deferred:number, deferredOriginActive:number, blank:number, failedIds:string[], blankIds:string[],
 *   providerFailed:boolean }>}
 */
async function embedEntities(entityType, rows, options = {}) {
  const out = _emptyResult();
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return out;
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const graceMs = Number.isFinite(Number(options.graceMs)) ? Math.max(0, Number(options.graceMs)) : _originGraceMs();

  const emb = _embeddings();
  if (!emb || typeof emb.getModelConfig !== 'function' || typeof emb.batchComputeEmbeddings !== 'function') return out;
  const config = emb.getModelConfig();
  if (!config) return out;
  const modelKey = modelKeyFor(config);
  const db = _db();

  // Build the addresses first: a blank input is never sent and never stored.
  const groups = new Map(); // hex -> { hash, text, entityIds }
  for (const row of list) {
    const id = String(row.id);
    const input = embeddingInput(entityType, row);
    if (input === null) { out.blank += 1; out.blankIds.push(id); continue; }
    const hash = textHash(input);
    const hex = hash.toString('hex');
    if (!groups.has(hex)) groups.set(hex, { hash, text: input, entityIds: [] });
    groups.get(hex).entityIds.push(id);
  }
  if (!groups.size) return out;

  await vectorStore.ensureCasVecTable(config);
  await _writeCustom('embeddingCasEnsureWaits', _commitEnsureEmbedWaitSchema, {});

  const found = vectorStore.lookupKeys(db, modelKey, [...groups.values()].map((g) => g.hash));
  const legacyVecTable = `embedding_vec_${config.key}`;
  const local = _localInstanceId();

  const refs = [];
  const legacyInt8 = [];   // entities whose legacy row must be reconstructed from CAS bytes
  const computedLegacy = []; // { entityId, embedding } written through storeEmbeddingsBatch
  const pendingCompute = []; // { group, graceCount }
  const waitsToRecord = [];
  const waitsToClear = [];
  const hitGroups = [];
  const adoptGroups = [];
  const computeGroups = [];

  for (const group of groups.values()) {
    if (found.has(_hexOfGroup(group))) { hitGroups.push(group); continue; }
    // Adoption needs a legacy vector for at least one entity of this content address.
    let adopted = null;
    for (const entityId of group.entityIds) {
      const legacy = candidates.readLegacyVector(db, { entityId, entityType, model: config.name, vecTable: legacyVecTable });
      if (legacy && legacy.notStale && legacy.bytes && legacy.bytes.length) { adopted = { entityId, legacy }; break; }
    }
    if (adopted) adoptGroups.push({ group, adopted });
    else computeGroups.push(group);
  }

  // 1. CAS hits: link only (plus the legacy dual-write for a row whose map entry is missing).
  if (hitGroups.length) {
    const hitEntityIds = hitGroups.flatMap((g) => g.entityIds);
    const present = new Set(candidates.listLegacyMapIds(db, { entityType, model: config.name, entityIds: hitEntityIds }));
    for (const group of hitGroups) {
      const rowid = found.get(_hexOfGroup(group));
      for (const entityId of group.entityIds) {
        refs.push({ entityType, entityId, hash: group.hash });
        if (present.has(entityId)) continue;
        const bytes = rowid == null ? null : _readCasBytes(db, config, rowid);
        if (bytes && bytes.length) legacyInt8.push({ entityId, entityType, int8: bytes });
      }
    }
  }

  // 2. Adopt legacy bytes: no provider call, the key's origin is the row's clock origin.
  for (const { group, adopted } of adoptGroups) {
    const clock = candidates.listRowClocks(db, entityType, [adopted.entityId]).get(adopted.entityId) || '';
    const origin = (!clock || clock === local) ? local : clock;
    await vectorStore.putVectors(modelKey, config, [{ hash: group.hash, int8: adopted.legacy.bytes, origin }]);
    const present = new Set(candidates.listLegacyMapIds(db, { entityType, model: config.name, entityIds: group.entityIds }));
    for (const entityId of group.entityIds) {
      refs.push({ entityType, entityId, hash: group.hash });
      out.adopted += 1;
      if (!present.has(entityId)) legacyInt8.push({ entityId, entityType, int8: adopted.legacy.bytes });
    }
  }

  // 3. Compute, but only where this box may.
  if (computeGroups.length) {
    const allIds = computeGroups.flatMap((g) => g.entityIds);
    const clocks = candidates.listRowClocks(db, entityType, allIds);
    const waits = candidates.listEmbedWaits(db, { entityType, modelKey, entityIds: allIds });
    const liveness = new Map(); // origin -> last applied key time (ms epoch | null)
    for (const group of computeGroups) {
      const graceIds = [];
      const foreignIds = [];
      for (const entityId of group.entityIds) {
        const origin = clocks.get(entityId) || '';
        if (!origin || origin === local) continue; // this box's row (or no clock at all): compute
        const firstSeen = waits.get(entityId);
        const waited = firstSeen != null && now - firstSeen >= graceMs;
        // Refined: a waited-out row is still someone else's work while that origin keeps
        // publishing — computing it here would be a duplicate.
        if (waited && _originSilent(liveness, db, origin, now, graceMs)) { graceIds.push(entityId); continue; }
        foreignIds.push(entityId);
        if (waited) out.deferredOriginActive += 1;
      }
      const localCount = group.entityIds.length - graceIds.length - foreignIds.length;
      // A group is computed when at least one entity may be computed here; the whole group
      // then shares the one key (a deferred foreign sibling is linked for free, no call).
      if (localCount > 0 || graceIds.length > 0) { pendingCompute.push({ group, graceCount: graceIds.length }); continue; }
      for (const entityId of foreignIds) {
        waitsToRecord.push({ entityType, entityId, modelKey, firstSeenAt: now });
        out.deferred += 1;
      }
    }
  }

  if (pendingCompute.length) {
    const vectors = await emb.batchComputeEmbeddings(pendingCompute.map((x) => x.group.text));
    if (vectors == null) {
      // Provider-level outage: no writes for these rows at all (the caller keeps its cursor
      // and retries); the hits/adoptions already resolved above still stand.
      out.providerFailed = true;
    } else {
      const items = [];
      for (let i = 0; i < pendingCompute.length; i += 1) {
        const { group, graceCount } = pendingCompute[i];
        const vector = vectors[i];
        if (!vector) { out.failedIds.push(...group.entityIds); continue; }
        items.push({ hash: group.hash, float: vector, origin: local });
        out.computed += group.entityIds.length;
        out.fallbackComputed += graceCount;
        for (const entityId of group.entityIds) {
          refs.push({ entityType, entityId, hash: group.hash });
          computedLegacy.push({ entityId, entityType, embedding: vector, options: { throwOnWriteLockBusy: true } });
          waitsToClear.push({ entityType, entityId, modelKey });
        }
      }
      if (items.length) await vectorStore.putVectors(modelKey, config, items);
    }
  }

  if (refs.length) out.linked = (await vectorStore.linkRefs(modelKey, refs)).linked || 0;

  // 4. Dual-write the legacy per-row store, so today's reads stay complete — only where that
  // store exists (a box whose embeddings.init() never created it has nothing to keep complete)
  // AND before the read flip: once reads are content-addressed the legacy row is dead
  // weight, so the dual-write stops (both the float batch and the int8 upsert).
  const legacyPresent = candidates.legacyStorePresent(db) && !casCutover.readsActive(modelKey);
  if (legacyPresent && computedLegacy.length) {
    try {
      const stored = await emb.storeEmbeddingsBatch(computedLegacy);
      if (stored && Array.isArray(stored.failedEntityIds)) out.failedIds.push(...stored.failedEntityIds);
    } catch (err) {
      if (err && err.code === 'SQLITE_WRITE_LOCK_BUSY') throw err;
      // REPORT: the ref is already durable; a legacy-row failure degrades search until the
      // next pass re-resolves the address, so it is reported and the batch continues.
      console.error(`[backfill-embed-v2] legacy dual-write failed: ${err && err.message}`);
    }
  }
  if (legacyPresent && legacyInt8.length) {
    await _writeCustom('embeddingCasLegacyInt8Upsert', _commitEmbeddingLegacyInt8Upsert, {
      modelKey: config.key,
      modelName: config.name,
      items: legacyInt8.map((i) => ({ entityId: i.entityId, entityType: i.entityType, int8: _toBuffer(i.int8).toString('hex') })),
    });
  }

  if (waitsToRecord.length) await _recordWaits(waitsToRecord);
  if (waitsToClear.length) await _clearWaits(waitsToClear);
  if (out.fallbackComputed > 0) await _bumpFallbackGauge(out.fallbackComputed);
  return out;
}

function _hexOfGroup(group) { return group.hash.toString('hex'); }

/**
 * The memory slice's full-pass `done` path. Records the pass, asks cas-cutover whether
 * the read switch may flip, and (only when the owner has armed kv
 * `embeddings:cas:retire_legacy`) runs one bounded retirement sweep. Every step is a no-op
 * once done, and a failure here must never fail the slice — the slice's own contract is
 * "advance and report", not "flip the flag".
 */
async function _onMemoryFullPass(config, modelKey) {
  try {
    await casCutover.recordFullPass(modelKey);
    await casCutover.maybeActivateCasReads({ now: Date.now(), config, modelKey });
    await casCutover.retireLegacyRows({ config, modelKey });
  } catch (err) {
    // REPORT: a cutover/retirement failure is visible in the log; the next full pass retries.
    console.error(`[backfill-embed-v2] cutover hook failed: ${err && err.message}`);
  }
}

/**
 * One producer call — the cheap-slice loop moved out of loops/backfill.js's embedBatch
 * (that file sits at its file-size ratchet ceiling). Keeps slicing while a slice is CHEAP (no
 * provider call, still advancing, not the end of a full pass) and this call has not spent its
 * budget. Elapsed is checked after each slice, so the total stays under the budget plus that
 * one slice's own cost.
 *
 * @param {{ limit?: number, abortIfRequested?: Function, now?: number }} [options]
 * @returns {Promise<{ linked:number, advance:boolean, failedIds:string[] }>}
 */
async function embedMemoryBatch(options = {}) {
  const limit = Math.max(1, Math.trunc(Number(options.limit)) || 200);
  const abortIfRequested = options.abortIfRequested;
  abortIfRequested?.();
  const startedAt = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const budgetMs = _embedCheapBudgetMs();
  let linked = 0;
  let advance = false;
  const failedIds = [];
  for (;;) {
    // Through module.exports, not the local binding: tests-integration/embeddings-origin-silence
    // .test.js drives this loop with a slice wrapper installed on the module object.
    const slice = await module.exports.embedSliceV2({ entityType: 'memory', limit });
    // A falsy vector (provider healthy) and a blank input both count as an embed attempt,
    // so the eligibility predicate retires the row instead of re-finding it forever — the
    // caller (loops/backfill.js embedBatch) keeps that bookkeeping.
    if (slice.failedIds.length > 0) failedIds.push(...slice.failedIds);
    linked += slice.linked;
    // The cursor is advanced (or wrapped) inside embedSliceV2; `advance:false` is the
    // provider-outage answer, exactly as the null-`vectors` return used to be.
    advance = slice.advance;
    abortIfRequested?.();
    const cheap = slice.computed === 0 && slice.advance && !slice.done && slice.scanned > 0;
    if (!cheap || Date.now() - startedAt >= budgetMs) break;
  }
  // Advance the DERIVED memory-only
  // vec0 table's chunked backfill in this same `backfill` job (loops/backfill.js -> embedBatch ->
  // here). `backfillMemoryVecStep` is bounded by its own budget and resumable through its own kv
  // cursor, so it adds at most one more bounded chunk to this call; a failure is reported and
  // swallowed — the derived table is an optimization, and the read path keeps today's mixed query
  // until the backfill records itself complete.
  const emb = _embeddings();
  const config = emb && typeof emb.getModelConfig === 'function' ? emb.getModelConfig() : null;
  if (config) {
    try {
      await vectorStore.backfillMemoryVecStep({ config, abortIfRequested });
    } catch (err) {
      // REPORT: a backfill failure must not fail the slice that already advanced.
      console.error(`[backfill-embed-v2] memory-vec backfill step failed: ${err && err.message}`);
    }
  }
  return { linked, advance, failedIds };
}

async function _bumpFallbackGauge(increment) {
  try {
    const current = Number.parseInt(_getKv(FALLBACK_GAUGE_KEY), 10);
    await _writeKv(FALLBACK_GAUGE_KEY, String((Number.isFinite(current) ? current : 0) + increment));
  } catch (err) {
    // HANDLE: the gauge is diagnostic; a failed write must not fail the batch that computed.
    console.error(`[backfill-embed-v2] could not bump ${FALLBACK_GAUGE_KEY}: ${err && err.message}`);
  }
}

// --- the slice (what loops/backfill.js calls) ------------------------------------------

function _cursorKey(entityType) { return `${CURSOR_PREFIX}${entityType}:cursor`; }

/** Reset the v2 cursor for one entity type (model change / progress-forced re-sweep). */
async function resetCursor(entityType = 'memory') {
  await _writeKv(_cursorKey(entityType), '0');
  return true;
}

/**
 * One backfill slice: up to `limit` cursor-ordered candidate rows with no ref for the model
 * key, plus up to limit/4 stale refs.
 * The cursor advances past deferred rows (they are re-found after it wraps), and wraps to 0
 * when a pass finds nothing; `done` is only true after a full pass from 0 found neither a
 * candidate nor a stale ref.
 */
async function embedSliceV2(options = {}) {
  const entityType = options.entityType === 'knowledge' ? 'knowledge' : 'memory';
  const limit = Math.max(1, Math.trunc(Number(options.limit)) || 200);
  const empty = { ..._emptyResult(), scanned: 0, advance: false, done: false };
  const emb = _embeddings();
  if (!emb || typeof emb.getModelConfig !== 'function') return empty;
  const config = emb.getModelConfig();
  if (!config) return empty;
  const modelKey = modelKeyFor(config);
  const db = _db();
  const cursorKey = _cursorKey(entityType);
  // memories.id is TEXT (compared as a string, exactly as the legacy KV_EMBED_CURSOR was);
  // knowledge pages by its integer rowid. A Number() of a text id would be NaN → 0 → a
  // full rescan every slice, re-attempting failed rows long before the cursor wraps.
  const rawCursor = _getKv(cursorKey);
  const cursor = entityType === 'memory' ? String(rawCursor || '0') : (Number(rawCursor) || 0);
  const atStart = entityType === 'memory' ? cursor === '0' : cursor === 0;

  const batch = candidates.listEmbedCandidates(db, { entityType, cursor, limit, modelKey });
  // The stale scan is a bounded page with its own keyset cursor, carried in kv across
  // slices, so one slice never materializes the whole refs table (a full pass can OOM). The cursor
  // resets to '' when the page wraps, so the next slice restarts a full pass.
  const staleKey = `${CURSOR_PREFIX}${entityType}:stale-cursor`;
  const stalePage = vectorStore.staleRefsPage(db, modelKey, entityType,
    { afterId: String(_getKv(staleKey) || ''), limit: Math.max(1, Math.ceil(limit / 4)) });
  await _writeKv(staleKey, stalePage.wrapped ? '' : stalePage.nextAfterId);
  const stale = stalePage.stale;
  const staleRows = candidates.fetchEmbedRowsByIds(db, entityType, stale.map((s) => s.entityId));
  if (!batch.length && !staleRows.length) {
    if (!atStart) {
      await resetCursor(entityType);
      return { ...empty, advance: true, done: false };
    }
    // A MEMORY full pass from the start that found nothing is the `done`
    // signal the cutover waits for. Record it, then let cas-cutover decide whether the store
    // now covers what the legacy table does (idempotent, cheap — a no-op once flipped) and,
    // only if the owner has armed it, hand the superseded legacy rows to the retirement path.
    if (entityType === 'memory') await _onMemoryFullPass(config, modelKey);
    return { ...empty, advance: true, done: true };
  }

  const result = await embedEntities(entityType, batch.concat(staleRows), { ...options, entityType });
  if (!result.providerFailed && batch.length) {
    const last = batch[batch.length - 1];
    await _writeKv(cursorKey, String(entityType === 'memory' ? last.id : last.rid));
  }
  return {
    ...result,
    // The slice is the caller that owns the legacy "embed attempt" bookkeeping (loops/backfill.js
    // markEmbedFailed): a blank-input row is an attempt too, so the eligibility predicate can
    // retire it instead of re-finding it on every pass.
    failedIds: [...result.failedIds, ...result.blankIds],
    scanned: batch.length + staleRows.length,
    advance: !result.providerFailed,
    done: false,
  };
}

module.exports = {
  embedEntities,
  embedSliceV2,
  embedMemoryBatch,
  resetCursor,
  ensureEmbedWaitSchema,
  WAITS_TABLE,
  CURSOR_PREFIX,
  FALLBACK_GAUGE_KEY,
  DEFAULT_ORIGIN_GRACE_MS,
  _setEmbedV2DepsForTesting,
  // Custom-write bodies: reached only via _writeCustom here or workers/brain-owner-worker.js's
  // CUSTOM_BRAIN_CALLS, never called directly by an external caller.
  _commitEnsureEmbedWaitSchema,
  _commitEmbedWaitRecord,
  _commitEmbedWaitClear,
  _commitEmbeddingLegacyInt8Upsert,
};
