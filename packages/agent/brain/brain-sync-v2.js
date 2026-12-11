'use strict';

// The storage half of the v2 change feed — a version-vector addressed feed plus the one
// transaction that applies a page of it.
//
//   readVector(db)                          -> { instanceId, vector, clockSeedDone }
//   readVector(db, { includeHeldVector: true })  ADDS `heldVector`, the shippable high-water
//   changesSince(db, { since, limit })      -> { entries, more, clockSeedDone }
//   applyChanges(db, { sourceInstanceId, entries }) -> { ok, applied, skipped, conflicts, rejected, hostLocalSkipped, vectorsInserted, vectorsExisting, vector }
//   recordMemberVector(db, { memberInstanceId, vector }) -> { ok, ... }
//   rehome(db, { homeInstanceId, revision, role }) -> { ok, changed, marker }
//   pruneTombstones(db, { now, rejoinAfterDays }) -> { ok, pruned }
//   digest(db, { table })                   -> { ok, table, count, buckets }  (table may be 'embedding_keys')
//
// Every entry point runs on the OWNER's write connection (workers/brain-owner-worker.js
// CUSTOM_BRAIN_CALLS → here) — the apply creates the connection-scoped TEMP sentinel the
// capture triggers test. The route handlers in http/sync-api.js stay thin: they
// authenticate, bound the body and hand the page to the owner through callLocalBrain.
//
// The v1 outbox transport (and its apply/LWW helpers in http/sync-api.js) was retired by
// Brain migration 105; the LWW rule, row write and payload filters below are now the
// only copy.

const crypto = require('node:crypto');
const {
  REPLICATED_TABLES,
  readReplicatedRow,
  knowledgeRowExists,
  localBrainInstanceId,
  clockSeedState,
  isHostLocalMemorySource,
} = require('./brain-sync-store');
const { createBrainSyncSentinel, dropBrainSyncSentinel } = require('./schema');
// The embedding_keys capture/serve/apply helpers. Not a replicated table — the vector set rides
// this feed with its own branch (below) and NEVER joins REPLICATED_TABLES.
const vectorSync = require('../embeddings/vector-sync');

const DEFAULT_CHANGES_LIMIT = 500; // One page is at most 500 clock rows
const MAX_CHANGES_LIMIT = 2000; // …and the route's hard cap
const MAX_APPLY_ENTRIES = 2000; // One apply call carries at most this many entries
const MAX_TOMBSTONE_PRUNE = 5000; // per call, so a long backlog drains over several ticks
const MEMORY_WATCH_COLUMNS = Object.freeze(['content', 'content_raw', 'subject', 'metadata', 'importance', 'archived_at']);
const DIGEST_PAGE = 5000;
const MEMORY_HOST_LOCAL_RESET = Object.freeze({ extraction_attempts: 0, last_accessed: null, access_count: 0, embed_failed_count: 0 });
const MEMORY_HOST_LOCAL_COLUMNS = Object.freeze(Object.keys(MEMORY_HOST_LOCAL_RESET));
// The digest compares what replication keeps equal: the id, the watch columns and (memories)
// the immutable identity columns. Everything else may legitimately differ per machine.
const { BRAIN_SYNC_WATCH_COLUMNS } = require('./brain-sync-v2-schema');
const DIGEST_COLUMNS = Object.freeze({
  memories: Object.freeze(['id', 'source', 'source_id', 'memory_type', 'timestamp', ...BRAIN_SYNC_WATCH_COLUMNS.memories]),
  knowledge: Object.freeze(['id', ...BRAIN_SYNC_WATCH_COLUMNS.knowledge]),
  entities: Object.freeze(['id', ...BRAIN_SYNC_WATCH_COLUMNS.entities]),
  people: Object.freeze(['id', ...BRAIN_SYNC_WATCH_COLUMNS.people]),
});

function _string(value, max = 4000) {
  if (typeof value === 'string') return value.slice(0, max);
  return value == null ? '' : String(value).slice(0, max);
}

function _parseSeq(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// ---------------------------------------------------------------------------
// The OPTIONAL own-origin selector. A caller that names one origin gets ONE origin's row read by
// index — never the whole vector selected and filtered afterwards — and a caller that names
// nothing keeps the legacy fullfeed byte for byte.
//
// Presence is what matters: only the keys the caller actually sent are validated, so a legacy call
// never has to invent `{ scope: undefined }`, and an explicitly invalid value ('' / null / a
// non-string / over 160 chars / both keys) is refused with a coded 400 rather than truncated into
// a valid id or silently defaulted to the fullfeed.
const LOCAL_ORIGIN_SCOPE = 'local-origin';
const ORIGIN_ID_MAX = 160;

function invalidOriginSelectorError(detail = '') {
  const error = new Error('brain_sync_invalid_origin_selector');
  error.code = 'BRAIN_SYNC_INVALID_ORIGIN_SELECTOR';
  error.status = 400;
  if (detail) error.detail = _string(detail, 200);
  return error;
}

// The selector, or null for the legacy fullfeed: { scope: 'local-origin' } |
// { originInstanceId: '<id>' } | null. Structured on purpose — an origin whose literal id is
// 'local-origin' stays an exact id, never a scope.
//
// Presence is the contract (hasOwnProperty), not truthiness: a request that CARRIES a selector key
// is validated even when its value is `undefined`/`null`/'' — only a request that carries neither
// key is the legacy fullfeed. (A JSON wire caller cannot send `undefined`; the wire shape omits the
// key, which is exactly the legacy call.)
function parseOriginSelector(options) {
  if (options === undefined) return null;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw invalidOriginSelectorError('options must be an object');
  }
  const hasScope = Object.prototype.hasOwnProperty.call(options, 'scope');
  const hasOrigin = Object.prototype.hasOwnProperty.call(options, 'originInstanceId');
  if (!hasScope && !hasOrigin) return null; // {} is the legacy call shape
  if (hasScope && hasOrigin) throw invalidOriginSelectorError('scope and originInstanceId are exclusive');
  if (hasScope) {
    if (options.scope !== LOCAL_ORIGIN_SCOPE) throw invalidOriginSelectorError('unknown scope');
    return { scope: LOCAL_ORIGIN_SCOPE };
  }
  const origin = options.originInstanceId;
  if (typeof origin !== 'string' || !origin || origin.length > ORIGIN_ID_MAX) {
    throw invalidOriginSelectorError('originInstanceId must be a non-empty string of at most 160 characters');
  }
  return { originInstanceId: origin };
}

// null -> the whole vector is meant; otherwise the ONE origin this selection names.
function resolveOriginSelector(db, selector) {
  if (selector == null) return null;
  return selector.scope === LOCAL_ORIGIN_SCOPE ? localBrainInstanceId(db) : selector.originInstanceId;
}

// ---------------------------------------------------------------------------
// The OPTIONAL constant-size MEMBERSHIP observation on the vector
// read. A peer that is about to upload its own origin wants to know what THIS node already recorded
// as its memory home — not to change it, only to observe it — so the observation rides the SAME owner
// read as the vector instead of costing a second round trip.
//
// Presence is what matters and the type is closed: only a BOOLEAN is accepted, and a present
// non-boolean (a string, a number, null, an object) is a coded 400 rather than being truthy-coerced
// — `'false'`/`0`/`null` must never silently mean either answer.
//
// The HOME is an IDENTITY, so it is validated as one on its ORIGINAL value: a recorded home that is
// present and non-empty but malformed (padded, over-long, not a string) is a NAMED refusal — never
// normalized to `null`. Answering `null` there would report "this node has no home" while a home IS
// recorded, and a caller could then claim it. An ABSENT record or an absent/empty home is genuinely
// "no home" and reads as null.
const INCLUDE_MEMBERSHIP_KEY = 'includeMembership';
// The bounded role set the projection may report; anything else is reported as null (the home
// presence itself is retained either way, because the two facts are independent).
// `paused` is the third role `rehome` may record (a home that has stopped
// serving the pool without giving the memory up). It is reported like any other known role, so an
// observer can tell "this node is a paused member of HOME" from "this node's role is unreadable".
const MEMBERSHIP_ROLES = Object.freeze(['member', 'home', 'paused']);

function invalidIncludeMembershipError(detail = '') {
  const error = new Error('brain_sync_invalid_include_membership');
  error.code = 'BRAIN_SYNC_INVALID_INCLUDE_MEMBERSHIP';
  error.status = 400;
  if (detail) error.detail = _string(detail, 200);
  return error;
}

// A RECORDED home that is present but not a usable identity. Distinct from the caller-supplied claim
// error above: this one refuses because the node's own stored state is unreadable, not the request.
function invalidMembershipError(detail = '') {
  const error = new Error('brain_sync_population_membership_invalid');
  error.code = 'BRAIN_POPULATION_MEMBERSHIP_INVALID';
  error.status = 500;
  if (detail) error.detail = _string(detail, 200);
  return error;
}

// true only for an explicit boolean `true`. Anything else absent-or-false keeps the legacy keys; a
// present non-boolean is refused.
function parseIncludeMembership(options) {
  if (options === undefined || options === null || typeof options !== 'object' || Array.isArray(options)) {
    return false; // mirrors parseOriginSelector: a non-object options is not a legacy call, but the
                  // selector parser is the one that refuses it — this helper never masks that.
  }
  if (!Object.prototype.hasOwnProperty.call(options, INCLUDE_MEMBERSHIP_KEY)) return false;
  const value = options[INCLUDE_MEMBERSHIP_KEY];
  if (typeof value !== 'boolean') {
    throw invalidIncludeMembershipError('includeMembership must be a boolean');
  }
  return value;
}

// The recorded home, or null for "no home recorded". UNPADDED and at most 160 chars, with inner
// spaces legal — the identical identity rule the memory-home claim guard uses, so the observation can
// never disagree with what a claim would compare against.
function parseMembershipHome(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || raw.length > MEMORY_HOME_MAX || raw !== raw.trim()) {
    throw invalidMembershipError('the recorded membership home is not a usable identity');
  }
  return raw;
}

// The ADDITIONAL field: `{homeInstanceId, role, homeRevision}`, each independently null-able and never
// a wider object. Read through the module the rest of the codebase reads membership with, so there is
// exactly one definition of "what is recorded".
//
// Appends `homeRevision` LAST — the marker's monotone memory-home clock, read
// through the SAME `homeRevisionOf` the write side uses. A legacy marker (written before the clock
// existed), a non-integer or a negative reads 0, i.e. "no move recorded yet"; `0` is never a claim
// about a move. Appending (rather than inserting) keeps the key order every existing reader sees.
function readMembershipProjection(db) {
  const record = readMembership(db);
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { homeInstanceId: null, role: null, homeRevision: 0 };
  }
  const homeInstanceId = parseMembershipHome(record.homeInstanceId);
  const role = MEMBERSHIP_ROLES.includes(record.role) ? record.role : null;
  return { homeInstanceId, role, homeRevision: homeRevisionOf(record) };
}

// ---------------------------------------------------------------------------
// The SECOND optional observation on the vector read — which embedding model
// this node considers active. Same contract as includeMembership above: presence is what matters, the
// type is closed to a BOOLEAN (a present string/number/null is the coded 400 rather than a
// truthy-coercion), and a caller that does not ask for it gets the byte-identical legacy object.
const INCLUDE_EMBEDDING_MODEL_KEY = 'includeEmbeddingModel';

function invalidIncludeEmbeddingModelError(detail = '') {
  const error = new Error('brain_sync_invalid_include_embedding_model');
  error.code = 'BRAIN_SYNC_INVALID_INCLUDE_EMBEDDING_MODEL';
  error.status = 400;
  if (detail) error.detail = _string(detail, 200);
  return error;
}

function parseIncludeEmbeddingModel(options) {
  if (options === undefined || options === null || typeof options !== 'object' || Array.isArray(options)) {
    return false; // same as parseIncludeMembership: a non-object options is refused by the selector parser
  }
  if (!Object.prototype.hasOwnProperty.call(options, INCLUDE_EMBEDDING_MODEL_KEY)) return false;
  const value = options[INCLUDE_EMBEDDING_MODEL_KEY];
  if (typeof value !== 'boolean') {
    throw invalidIncludeEmbeddingModelError('includeEmbeddingModel must be a boolean');
  }
  return value;
}

// `{ model: <string|null> }`. The embeddings module owns the env/kv/policy chain that decides the
// active model; anything it cannot answer (no brain handle in this process, an invalid env pin, a
// native failure) reads as null — an observation that could not be made, never a failed read.
function readEmbeddingModelInfo() {
  try {
    const info = require('../embeddings').getActiveEmbeddingModelInfo();
    return { model: info && typeof info.model === 'string' ? info.model : null };
  } catch {
    return { model: null }; // HANDLE: no embeddings module loaded here — the observation is null
  }
}

// One origin's vector row read BY INDEX, or {} when this DB has never seen it (an absent origin is
// a VALID selection with nothing in it — not a refusal). Never a full-vector read then a filter.
function _sparseVector(db, origin) {
  if (!origin) return {};
  const row = db.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?').get(origin);
  if (!row) return {};
  return { [origin]: Number(row.max_seq) || 0 };
}

// The same one-origin read for the SHIPPABLE high-water (see _readHeldVector). An origin no
// clock row carries is `{}` — the same "nothing held for it" answer _sparseVector gives an unseen
// origin, so a selector can never invent a coverage the feed cannot serve.
function _sparseHeldVector(db, origin) {
  if (!origin) return {};
  const row = db.prepare('SELECT MAX(origin_seq) AS max_seq FROM brain_row_clock WHERE origin_instance_id = ?').get(origin);
  const seq = row && row.max_seq != null ? Number(row.max_seq) : null;
  return seq == null ? {} : { [origin]: seq };
}

function _tableColumns(db, table) {
  try {
    return db.prepare(`PRAGMA table_info("${table}")`).all().map((row) => row.name);
  } catch {
    return []; // HANDLE: a missing table yields no columns — the caller treats that as "nothing to write"
  }
}

// Payloads arrive from a peer: identifiers that reach SQL come only from the LOCAL table's
// column list, values are always bound parameters.
function _payloadFields(payload, allowedColumns) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const allowed = new Set(allowedColumns);
  return Object.keys(payload).filter((key) => allowed.has(key));
}

function _parsePayload(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw == null ? '{}' : raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // HANDLE: an unparseable payload is skipped; the caller records it as skipped, never as a write
  }
}

// Higher updated_at wins; a tie goes to the lexicographically smaller origin.
function _lwwWins(db, table, rowId, updatedAt, originInstanceId, localId) {
  const local = db.prepare(
    'SELECT updated_at, origin_instance_id FROM brain_row_clock WHERE table_name = ? AND row_id = ?'
  ).get(table, rowId);
  if (!local) return true;
  const localAt = _string(local.updated_at, 64);
  const incomingAt = _string(updatedAt, 64);
  if (incomingAt > localAt) return true;
  if (incomingAt < localAt) return false;
  const localOrigin = _string(local.origin_instance_id, 160) || _string(localId, 160);
  return _string(originInstanceId, 160) < localOrigin;
}

// The row write: memories are append-only by id; every other
// replicated table upserts by id.
function _writeRow(db, table, fields, payload) {
  const columns = fields.map((column) => `"${column}"`).join(', ');
  const placeholders = fields.map(() => '?').join(', ');
  const values = fields.map((column) => payload[column]);
  if (table === 'memories') {
    return db.prepare(`INSERT OR IGNORE INTO "memories" (${columns}) VALUES (${placeholders})`).run(...values);
  }
  const updates = fields.filter((column) => column !== 'id').map((column) => `"${column}" = excluded."${column}"`).join(', ');
  const conflict = updates ? `ON CONFLICT("id") DO UPDATE SET ${updates}` : 'ON CONFLICT("id") DO NOTHING';
  return db.prepare(`INSERT INTO "${table}" (${columns}) VALUES (${placeholders}) ${conflict}`).run(...values);
}

// The v2 clock row for one applied change: the same (table, row) key the capture trigger
// writes, carrying the PEER's origin/seq so the row stays addressable in that origin's stream.
function _stampClock(db, table, rowId, updatedAt, originInstanceId, originSeq, deleted) {
  db.prepare(`
    INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id, origin_seq, deleted)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(table_name, row_id) DO UPDATE SET
      updated_at = excluded.updated_at,
      origin_instance_id = excluded.origin_instance_id,
      origin_seq = excluded.origin_seq,
      deleted = excluded.deleted
  `).run(table, rowId, _string(updatedAt, 64), _string(originInstanceId, 160), originSeq, deleted);
}

function _bumpVv(db, originInstanceId, seq) {
  if (!(seq > 0)) return;
  db.prepare(`
    INSERT INTO brain_vv (origin_instance_id, max_seq) VALUES (?, ?)
    ON CONFLICT(origin_instance_id) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)
  `).run(originInstanceId, seq);
}

function _readVv(db) {
  const vector = {};
  for (const row of db.prepare('SELECT origin_instance_id, max_seq FROM brain_vv ORDER BY origin_instance_id ASC').all()) {
    vector[String(row.origin_instance_id)] = Number(row.max_seq) || 0;
  }
  return vector;
}

// --- The SHIPPABLE high-water, beside the seen-through one ----------------
//
// `brain_vv` is a high-water mark, and a HOLE is what that costs. The capture trigger
// (brain-sync-v2-schema.js) allocates a fresh own-origin seq on every write and then upserts the
// row's ONE clock row (`ON CONFLICT(table_name,row_id) DO UPDATE`), and `_stampClock` re-stamps
// that same clock row from an applied peer change. So a row that is written again — locally, or by
// a peer change this node applied — MOVES off the seq it was first given, leaving that seq in the
// origin's stream carried by no row at all. `brain_vv` keeps counting past it (the trigger raises
// it per write; `_bumpVv` raises it per applied entry), and a receiver, which only ever raises its
// own `brain_vv` from entries it APPLIED, can never reach a sender whose top seq is a hole.
//
// Hence two readings of one origin:
//   vector      brain_vv's max_seq — "what have I SEEN from this origin". Feeds stay keyed on it
//               (a peer asks for everything after N) and it never decreases.
//   heldVector  MAX(brain_row_clock.origin_seq) — "what can this node still SHIP for this origin":
//               the rows a peer walk would actually serve, read by the same idx_brain_row_clock_origin
//               (origin_instance_id, origin_seq) index the feed orders by. It is ≤ vector, and
//               equal whenever no hole sits at the top of the stream.
//
// Coverage and progress must compare heldVector: "has the target got every row the old primary can
// still ship" is unsatisfiable against a `vector` whose top seq is a hole — that is what can leave a
// coordinator switch waiting `draining` forever.
//
// OPT-IN, exactly like includeMembership/includeEmbeddingModel above, and for a harder reason than
// key hygiene: this read is on the FEED's hot path (every brain-sync tick asks GET /vector), and the
// aggregate below cannot use a covering index scan — `MAX(origin_seq) GROUP BY origin_instance_id`
// walks idx_brain_row_clock_origin for every origin of the whole map, where the plain `vector` read
// is one row per origin out of brain_vv. Only the coordinator switch's drain/coverage comparison
// needs it, so only that caller pays for it, and every caller that does not ask keeps the
// byte-identical legacy object, key for key.
//
// Host-local rows are excluded on the same ground the feed excludes them ('': an unaddressable
// origin is never shipped, so it is not part of what this node can ship).
const INCLUDE_HELD_VECTOR_KEY = 'includeHeldVector';

function invalidIncludeHeldVectorError(detail = '') {
  const error = new Error('brain_sync_invalid_include_held_vector');
  error.code = 'BRAIN_SYNC_INVALID_INCLUDE_HELD_VECTOR';
  error.status = 400;
  if (detail) error.detail = _string(detail, 200);
  return error;
}

// Same contract as parseIncludeMembership: presence is what matters and the type is closed — only a
// BOOLEAN is accepted, and a present non-boolean ('true', 1, 0, null, an object) is the coded 400
// rather than a truthy-coercion, so `'false'`/`0`/`null` can never silently mean either answer.
function parseIncludeHeldVector(options) {
  if (options === undefined || options === null || typeof options !== 'object' || Array.isArray(options)) {
    return false; // mirrors parseIncludeMembership: a non-object options is not a legacy call, but the
                  // selector parser is the one that refuses it — this helper never masks that.
  }
  if (!Object.prototype.hasOwnProperty.call(options, INCLUDE_HELD_VECTOR_KEY)) return false;
  const value = options[INCLUDE_HELD_VECTOR_KEY];
  if (typeof value !== 'boolean') {
    throw invalidIncludeHeldVectorError(`${INCLUDE_HELD_VECTOR_KEY} must be a boolean`);
  }
  return value;
}

function _readHeldVector(db) {
  const held = {};
  const rows = db.prepare(`
    SELECT origin_instance_id, MAX(origin_seq) AS max_seq
    FROM brain_row_clock
    WHERE origin_instance_id <> ''
    GROUP BY origin_instance_id
    ORDER BY origin_instance_id ASC
  `).all();
  for (const row of rows) held[String(row.origin_instance_id)] = Number(row.max_seq) || 0;
  return held;
}

// ---------------------------------------------------------------------------
// Feed
// ---------------------------------------------------------------------------

// GET /api/memda/sync/v2/vector — "what do I hold": this node's id, its vector and whether
// the seed walk has finished (a peer must not pull a node whose clocks are incomplete).
// An optional selector narrows the vector to ONE origin; `instanceId` is always THIS
// node's identity either way, and an unselected call is the unchanged fullfeed.
// `includeMembership: true` ADDS one constant-size `membership` field to the same answer
// (read on the same owner handle); every caller that does not ask for it gets the byte-identical
// legacy object, key for key.
// `includeHeldVector: true` ADDS one map — `heldVector`, the shippable high-water
// (see _readHeldVector) — over the SAME origin selection `vector` answered. It is opt-in like the
// two observations above (this read is on the feed's hot path and the aggregate is a full
// index walk); a caller that must compare what a peer can still be SERVED (the coordinator switch's
// coverage and drain check) asks for it, and `vector` keeps its feed meaning exactly as it was.
function readVector(db, options) {
  const selector = parseOriginSelector(options);
  const includeMembership = parseIncludeMembership(options);
  const includeEmbeddingModel = parseIncludeEmbeddingModel(options);
  const includeHeldVector = parseIncludeHeldVector(options);
  const localId = localBrainInstanceId(db);
  const origin = resolveOriginSelector(db, selector);
  const result = {
    instanceId: localId,
    vector: _readVvFor(db, origin),
    clockSeedDone: clockSeedState(db).done,
  };
  if (includeHeldVector) result.heldVector = _readHeldVectorFor(db, origin);
  if (includeMembership) result.membership = readMembershipProjection(db);
  if (includeEmbeddingModel) result.embeddingModel = readEmbeddingModelInfo();
  return result;
}

function _readVvFor(db, origin) {
  return origin == null ? _readVv(db) : _sparseVector(db, origin);
}

function _readHeldVectorFor(db, origin) {
  return origin == null ? _readHeldVector(db) : _sparseHeldVector(db, origin);
}

function _feedEntry(db, row) {
  const deleted = Number(row.deleted) ? 1 : 0;
  let payload = null;
  if (!deleted) {
    // An embedding_keys row is addressed `${model_key}|${sha256 hex}`, so its payload is
    // read and served by vector-sync (the key row plus its vec bytes, base64) instead of the
    // replicated-row reader. A key this box no longer holds (local GC — grow-only — or a
    // model this box does not serve) comes back null, and the line below ships it as a delete
    // exactly like any other missing row; the receiver ignores deletes for this table.
    payload = row.table_name === vectorSync.EMBEDDING_KEYS_TABLE
      ? vectorSync.readKeyEntryPayload(db, row.row_id)
      : readReplicatedRow(db, row.table_name, row.row_id);
  }
  // A clock that says "live" for a row that is gone is a race with a local delete (or a clock
  // seeded before the row was written): ship it as a delete. Nothing is logged — the peer's
  // apply is idempotent, and the clock row it writes is the same either way.
  const isDeleted = deleted === 1 || !payload;
  return {
    table: row.table_name,
    rowId: row.row_id,
    origin: row.origin_instance_id,
    originSeq: Number(row.origin_seq) || 0,
    updatedAt: row.updated_at,
    deleted: isDeleted ? 1 : 0,
    payload: isDeleted ? null : payload,
  };
}

// POST /api/memda/sync/v2/changes — every clock row whose origin_seq is beyond `since`, in
// ascending (origin, origin_seq) order, filling one page. An origin absent from `since` means
// 0; origin '' ("this host" before the identity was known, or a v1 row) is never shipped — an
// unaddressable row has no place in a feed a peer walks by (origin, seq).
function changesSince(db, options) {
  const selector = parseOriginSelector(options);
  const body = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const since = body.since;
  const requested = Math.floor(Number(body.limit) || 0) || DEFAULT_CHANGES_LIMIT;
  const budget = Math.max(1, Math.min(MAX_CHANGES_LIMIT, requested));
  const sinceMap = since && typeof since === 'object' && !Array.isArray(since) ? since : {};
  // A selected origin is walked on its own — the enumeration below is never reached, so a
  // sparse page costs one origin's index scan, not every origin's rows filtered afterwards.
  const selected = resolveOriginSelector(db, selector);
  const origins = selected != null
    ? (selected ? [selected] : [])
    : db.prepare('SELECT origin_instance_id FROM brain_vv ORDER BY origin_instance_id ASC').all()
      .map((row) => String(row.origin_instance_id))
      .filter((origin) => origin !== '');
  const select = db.prepare(`
    SELECT table_name, row_id, origin_instance_id, origin_seq, updated_at, deleted
      FROM brain_row_clock
     WHERE origin_instance_id = ? AND origin_seq > ?
     ORDER BY origin_seq ASC
     LIMIT ?
  `);
  const probe = db.prepare('SELECT 1 AS hit FROM brain_row_clock WHERE origin_instance_id = ? AND origin_seq > ? LIMIT 1');
  const entries = [];
  let pending = null;
  for (const origin of origins) {
    const after = Math.max(0, _parseSeq(sinceMap[origin]));
    const remaining = budget - entries.length;
    if (remaining <= 0) {
      pending = { origin, after };
      break;
    }
    const rows = select.all(origin, after, remaining);
    for (const row of rows) entries.push(_feedEntry(db, row));
    if (rows.length < remaining) continue; // this origin drained
    // The page filled exactly at this origin's boundary: ask whether it holds more.
    const lastSeq = rows.length ? Number(rows[rows.length - 1].origin_seq) : after;
    if (probe.get(origin, lastSeq)) {
      pending = { origin, after: lastSeq };
      break;
    }
  }
  // more = some origin still holds rows past what this page returned (the pending origin, or any
  // origin after it that the exhausted budget never reached).
  let more = false;
  if (pending) {
    const startAt = origins.indexOf(pending.origin);
    for (let index = startAt; index < origins.length && !more; index += 1) {
      const origin = origins[index];
      const after = index === startAt ? pending.after : Math.max(0, _parseSeq(sinceMap[origin]));
      more = !!probe.get(origin, after);
    }
  }
  return {
    entries,
    more,
    clockSeedDone: clockSeedState(db).done,
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

// The six per-entry fields one page entry is addressed by, parsed with the same accept-both-spellings
// aliases and the same left-to-right evaluation the transaction body used to spell inline. PURE: no
// db, no clock, no write — the caller destructures once, so the ordering of the transaction's own
// state effects is untouched.
function _parseEntryFields(entry) {
  return {
    table: _string(entry?.table || entry?.table_name, 40).trim(),
    rowId: _string(entry?.rowId || entry?.row_id, 160).trim(),
    origin: _string(entry?.origin || entry?.origin_instance_id, 160),
    originSeq: _parseSeq(entry?.originSeq ?? entry?.origin_seq),
    updatedAt: _string(entry?.updatedAt || entry?.updated_at, 64),
    deleted: Number(entry?.deleted) ? 1 : 0,
  };
}

// POST /api/memda/sync/v2/apply — one IMMEDIATE transaction for the whole page, sentinel on.
// Rules: the clock decides first (same origin → higher seq wins), then LWW for
// non-memory rows, memories stay append-only by id (an existing memory only takes the six
// watch columns, and only when the incoming clock wins). Losses land in brain_sync_conflicts.
// Nothing in a page can stop the transaction: an unknown table is a conflict, a malformed
// entry is a skip.
//
// Two failures a
// peer's page could otherwise turn into a 500 for every round are now contained —
//   A knowledge tombstone drops the superseded_by pointers that reference it BEFORE the
//        DELETE (the FK is NO ACTION and ON), so a page that deletes a successor before its
//        predecessor cannot fail on FOREIGN KEY constraint failed;
//   Every entry runs inside its own savepoint, so a SQLite constraint violation rolls back
//        that entry alone, is recorded as an `apply_entry_rejected` conflict and the page
//        commits the rest. A non-constraint error still fails the whole page.
function applyChanges(db, payload) {
  const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const sourceInstanceId = _string(body.sourceInstanceId || body.source_instance_id, 160).trim();
  if (!sourceInstanceId) {
    const error = new Error('brain_sync_source_instance_required');
    error.code = 'BRAIN_SYNC_SOURCE_REQUIRED';
    throw error;
  }
  const list = Array.isArray(body.entries) ? body.entries : [];
  if (list.length > MAX_APPLY_ENTRIES) {
    const error = new Error('brain_sync_entries_too_large');
    error.code = 'BRAIN_SYNC_ENTRIES_TOO_LARGE';
    throw error;
  }
  // The ACK selector is validated BEFORE the sentinel, the transaction and the page — an
  // invalid selector must mutate nothing at all, and a legacy call (key absent) keeps the full ACK.
  const ackOrigin = _parseResponseOriginInstanceId(body);
  // The home claim is parsed from the RAW body value here — still before the sentinel is
  // created — so an oversized/padded/non-string claim is refused with no side effect instead of
  // being normalized into a valid prefix of the recorded home by the transaction's CAS below.
  const memberOf = parseMemoryHome(body.memberOf);
  const localId = localBrainInstanceId(db);
  // The CREATE TEMP TABLE text lives in brain/schema.js (the sanctioned DDL module) — this
  // storage module owns no DDL (tools/ddl-outside-runner-lint.js).
  createBrainSyncSentinel(db);
  try {
    return db.transaction(() => {
      // The home claim is checked INSIDE the page's IMMEDIATE transaction and BEFORE any
      // entry, so a page from a DIFFERENT hub changes no row, no vector and no membership.
      if (memberOf) assertMemoryHome(db, memberOf);
      let applied = 0;
      let skipped = 0;
      let rejected = 0;
      let conflicts = 0;
      let hostLocalSkipped = 0;
      // What the embedding_keys branch above did, so a sync round can be read from the
      // counters alone (vectorsExisting counts a re-offered address, i.e. the same vector
      // arriving from a second peer — the bytes are already here and are not rewritten).
      let vectorsInserted = 0;
      let vectorsExisting = 0;
      // Every origin whose `embedding_keys` entry this page APPLIED (inserted
      // or already held — both prove the origin is publishing). Collected here, written once after
      // the loop, so a 500-entry page costs one kv write per origin rather than one per entry.
      const publishingOrigins = new Set();
      const clockOf = db.prepare('SELECT origin_instance_id, origin_seq, updated_at, deleted FROM brain_row_clock WHERE table_name = ? AND row_id = ?');
      const seenThrough = db.prepare('SELECT max_seq FROM brain_vv WHERE origin_instance_id = ?');
      const recordConflict = db.prepare(`
        INSERT INTO brain_sync_conflicts (at, reason, table_name, row_id, origin_instance_id, origin_seq, detail)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      const note = (reason, entry, detail = '') => {
        conflicts += 1;
        recordConflict.run(
          new Date().toISOString(), reason,
          _string(entry.table, 40), _string(entry.rowId, 160),
          _string(entry.origin, 160), Number(entry.originSeq) || 0, _string(detail, 500),
        );
      };
      for (const entry of list) {
        const { table, rowId, origin, originSeq, updatedAt, deleted } = _parseEntryFields(entry);
        const shape = { table, rowId, origin, originSeq };
        // One entry's failure must not take the page with it. Everything below runs inside
        // this savepoint; the `finally` releases it on every path, including the `continue`s.
        db.exec('SAVEPOINT brain_apply_entry');
        let savepointOpen = true;
        try {
          // The vector set rides this feed, but
          // `embedding_keys` is NOT a replicated table (no watch columns, no LWW, no join step),
          // so it gets its own branch BEFORE the REPLICATED_TABLES gate. It keeps the two
          // rules that make a feed safe — the echo guard and the seen-through vector — and then
          // diverges on one point: a vector is a pure function of its address, so
          // the set is grow-only and a `deleted` entry writes NOTHING (only the vector moves).
          if (table === vectorSync.EMBEDDING_KEYS_TABLE) {
            if (!rowId || !origin) {
              skipped += 1;
              continue;
            }
            if (origin === localId) {
              skipped += 1;
              continue;
            }
            const seenVector = seenThrough.get(origin);
            if (seenVector && Number(seenVector.max_seq) >= originSeq) {
              skipped += 1;
              continue;
            }
            if (deleted) {
              skipped += 1;
              _bumpVv(db, origin, originSeq);
              continue;
            }
            const outcome = vectorSync.applyKeyEntry(db, entry, { localId });
            if (outcome === 'skipped') {
              skipped += 1;
              continue;
            }
            if (outcome === 'inserted') vectorsInserted += 1;
            else vectorsExisting += 1;
            publishingOrigins.add(origin);
            // Stamped with the PEER's origin/seq so the hub relays the key onward and every
            // node's digest sees the same address (hashes the address, never the bytes).
            _stampClock(db, table, rowId, updatedAt, origin, originSeq, 0);
            _bumpVv(db, origin, originSeq);
            applied += 1;
            continue;
          }
          if (!REPLICATED_TABLES.includes(table)) {
            skipped += 1;
            note('brain_table_unknown', shape);
            continue;
          }
          if (!rowId || !origin) {
            // No id or no origin is not addressable and cannot be LWW-compared; a skip, not a write.
            skipped += 1;
            continue;
          }
          // Echo guard: a row this node produced is never taken back (the peer asked with its own
          // maximum, so this should not happen — when it does, the local copy is authoritative).
          if (origin === localId) {
            skipped += 1;
            continue;
          }
          // 0. already considered: this node's vector says it has seen this origin through a seq at
          // or past this entry. Within the hub star each origin's changes arrive in ascending seq
          // (the hub pulls each origin in order and serves its own clock in order), so a re-offer is
          // never new information — skipping it keeps a decided conflict from being re-recorded.
          const seen = seenThrough.get(origin);
          if (seen && Number(seen.max_seq) >= originSeq) {
            skipped += 1;
            continue;
          }
          const local = clockOf.get(table, rowId);
          const localOrigin = local ? _string(local.origin_instance_id, 160) : '';
          const localSeq = local ? Number(local.origin_seq) || 0 : 0;
          // 1. stale same-origin write (per-origin seq is the address).
          if (local && localOrigin === origin && localSeq >= originSeq) {
            skipped += 1;
            _bumpVv(db, origin, originSeq); // considered: the vector means "seen through", not "holds"
            continue;
          }
          // 2. LWW against a different origin, non-memory rows only.
          if (table !== 'memories' && local && localOrigin !== origin && !_lwwWins(db, table, rowId, updatedAt, origin, localId)) {
            skipped += 1;
            note('lww_lost', shape);
            _bumpVv(db, origin, originSeq); // a decided loss must not be re-offered every tick
            continue;
          }
          // 3. a tombstone: the row goes, the clock stays.
          if (deleted) {
            // A tombstone carries no payload (a delete is filtered by identity, not
            // content), so the receiver judges it by its OWN row: if this host's memory with that
            // id is host-local, the delete is not ours to make. This is what keeps a member's
            // sweep of the hub's skill_reference rows (claude-code-reader.js) from unmaking the
            // hub's own index. Counted like the echo skip, no conflict, vector bumped past it.
            if (table === 'memories') {
              const localRow = db.prepare('SELECT source FROM memories WHERE id = ?').get(rowId);
              if (localRow && isHostLocalMemorySource(localRow.source)) {
                skipped += 1;
                hostLocalSkipped += 1;
                _bumpVv(db, origin, originSeq);
                continue;
              }
            }
            // knowledge.superseded_by -> knowledge(id) is NO ACTION and FKs are ON, so a
            // successor pointer would block the DELETE. A local delete drops the pointer first
            // (brain/memory-delete.js:55); the apply must too, and — because a page may carry the
            // successor before its predecessor — the order in the page can never be trusted.
            //
            // The UPDATE runs inside the sentinel-guarded transaction, so the knowledge _au capture
            // trigger stays silent: this repair stamps no clock row and no seq.
            if (table === 'knowledge') {
              const referrers = db.prepare('SELECT id FROM knowledge WHERE superseded_by = ?').all(rowId);
              if (referrers.length) {
                db.prepare('UPDATE knowledge SET superseded_by = NULL WHERE superseded_by = ?').run(rowId);
                for (const referrer of referrers) note('brain_fk_dropped', shape, `tombstone_referrer:${_string(referrer.id, 160)}`);
              }
            }
            db.prepare(`DELETE FROM "${table}" WHERE id = ?`).run(rowId);
            _stampClock(db, table, rowId, updatedAt, origin, originSeq, 1);
            _bumpVv(db, origin, originSeq);
            applied += 1;
            continue;
          }
          const parsed = _parsePayload(entry?.payload);
          if (!parsed) {
            skipped += 1;
            continue;
          }
          // A live memory whose source is host-local describes the ORIGIN host's own
          // index (a skill installed there), not shared content — adopting it here would plant a
          // foreign index row on this host. Skip before any write: no row, no clock, no conflict;
          // the vector still advances so it is never re-offered.
          if (table === 'memories' && isHostLocalMemorySource(parsed.source)) {
            skipped += 1;
            hostLocalSkipped += 1;
            _bumpVv(db, origin, originSeq);
            continue;
          }
          const columns = _tableColumns(db, table);
          if (!columns.length) {
            skipped += 1;
            note('brain_table_unknown', shape);
            continue;
          }
          const row = { ...parsed, id: parsed.id || rowId };
          if (table === 'memories') {
            // The (source, source_id) pair is the memory's real identity. An incoming row
            // that pins the same pair to a different id is a fork, not an update — drop it.
            const sourceId = row.source_id == null ? '' : String(row.source_id);
            if (sourceId) {
              const clash = db.prepare('SELECT id FROM memories WHERE source = ? AND source_id = ?').get(_string(row.source, 200), _string(sourceId, 400));
              if (clash && String(clash.id) !== String(rowId)) {
                skipped += 1;
                note('memory_identity_conflict', shape, `local_id:${_string(clash.id, 160)}`);
                _bumpVv(db, origin, originSeq); // recorded once; re-offering it every tick would grow the ledger forever
                continue;
              }
            }
            const existed = !!db.prepare('SELECT 1 AS hit FROM memories WHERE id = ?').get(rowId);
            if (existed) {
              // An archive/edit travels as an update of the same id under LWW; only the
              // six watch columns move, so nothing local (extraction_status, embeddings pointers)
              // is clobbered by a peer.
              const wins = !local || localOrigin === origin || _lwwWins(db, table, rowId, updatedAt, origin, localId);
              if (!wins) {
                skipped += 1;
                note('lww_lost', shape);
                _bumpVv(db, origin, originSeq);
                continue;
              }
              const watch = MEMORY_WATCH_COLUMNS.filter((column) => columns.includes(column) && row[column] !== undefined);
              if (watch.length) {
                db.prepare(`UPDATE memories SET ${watch.map((column) => `"${column}" = ?`).join(', ')} WHERE id = ?`)
                  .run(...watch.map((column) => row[column]), rowId);
              }
            } else {
              // Follow-up #19 (v1 parity): a memory this host did not ingest is never extracted
              // here — the origin host's extraction produced its knowledge rows, and those
              // replicate on their own. Only the insert path labels the row.
              row.extraction_status = 'replicated';
              // Host-local bookkeeping starts fresh here: the origin's read stamps and retry
              // counters describe ITS work (an origin embed_failed_count would stop this node's
              // embedding backfill from ever trying the row).
              for (const column of MEMORY_HOST_LOCAL_COLUMNS) if (column in row) row[column] = MEMORY_HOST_LOCAL_RESET[column];
              const fields = _payloadFields(row, columns);
              if (!fields.includes('id')) fields.unshift('id');
              _writeRow(db, table, fields, row);
            }
          } else {
            // Same repair the v1 apply makes for a dangling knowledge pointer: the target is not
            // here, so the pointer is dropped (NULL) and the loss is recorded.
            if (table === 'knowledge') {
              const target = _string(row.superseded_by, 160).trim();
              if (target && !knowledgeRowExists(db, target)) {
                row.superseded_by = null;
                note('brain_fk_dropped', shape, `referenced_id:${target}`);
              }
            }
            const fields = _payloadFields(row, columns);
            if (!fields.includes('id')) fields.unshift('id');
            _writeRow(db, table, fields, row);
          }
          _stampClock(db, table, rowId, updatedAt, origin, originSeq, 0);
          _bumpVv(db, origin, originSeq);
          applied += 1;
        } catch (error) {
          // The entry is rolled back on its own savepoint — the rollback happens before anything is
          // decided about the error, so this entry's partial writes can never survive.
          db.exec('ROLLBACK TO brain_apply_entry');
          db.exec('RELEASE brain_apply_entry');
          savepointOpen = false;
          const code = typeof error?.code === 'string' ? error.code : '';
          // Only a SQLite constraint violation is contained; anything else (a bug, a disk
          // error) still fails the page exactly as before.
          if (!code.startsWith('SQLITE_CONSTRAINT')) throw error;
          // Recorded AFTER the rollback so the ledger row is not itself rolled back, and the
          // vector advances past it so the same bad entry is never re-offered every round.
          note('apply_entry_rejected', shape, `${code}:${String(error.message).slice(0, 200)}`);
          if (origin && originSeq) _bumpVv(db, origin, originSeq);
          skipped += 1;
          rejected += 1;
          continue;
        } finally {
          // Every path — normal, `continue`d skip, or the catch's rollback — leaves the savepoint
          // closed, so the next entry starts from a clean stack.
          if (savepointOpen) db.exec('RELEASE brain_apply_entry');
        }
      }
      // The page just proved these origins are publishing. One kv row per
      // origin, inside this page's transaction, so the local grace fallback can tell "silent for a
      // whole grace window" from "still adopting/shipping its backfill".
      if (publishingOrigins.size) vectorSync.noteOriginsPublishing(db, publishingOrigins, new Date().toISOString());
      if (memberOf) markMembership(db, { homeInstanceId: memberOf });
      return { ok: true, applied, skipped, rejected, conflicts, hostLocalSkipped, vectorsInserted, vectorsExisting, vector: _readVvFor(db, ackOrigin) };
    }).immediate();
  } finally {
    dropBrainSyncSentinel(db);
  }
}

// The ACK selector, or null for the legacy full vector. Presence is the contract: a body that
// CARRIES the key is validated whatever its value (`undefined`/`null`/''/a non-string/over 160
// characters is the coded 400 — an own key is never silently ignored); a body that omits the key
// is the legacy full vector.
function _parseResponseOriginInstanceId(body) {
  if (!Object.prototype.hasOwnProperty.call(body, 'responseOriginInstanceId')) return null;
  const value = body.responseOriginInstanceId;
  if (typeof value !== 'string' || !value || value.length > ORIGIN_ID_MAX) {
    throw invalidOriginSelectorError('responseOriginInstanceId must be a non-empty string of at most 160 characters');
  }
  return value;
}

// The durable "this node is a member" fact. Written when a home's sync round applies changes here
// (header X-CTM-Memory-Sync-Home), and by the join. Host-local kv (never replicated). A node never
// marks itself.
const { MEMBERSHIP_KEY, readMembership, homeRevisionOf } = require('./brain-sync-membership');

// Authority boundary: a memory-home claim is an IDENTITY, not free text. Normalizing it
// (`_string(...).trim()`) is an authority bug — an oversized claim would silently become a valid
// PREFIX of the recorded home and pass the compare-and-set. The RAW value is parsed here instead:
// undefined/null/'' mean the legacy no-claim (absent is not invalid); any other value must be the
// ORIGINAL string, non-empty, at most 160 characters, with no leading/trailing whitespace —
// rejected rather than trimmed or truncated, coded 400. This reads nothing (no membership lookup,
// no local-identity query) and never mutates, so an invalid claim has no side effect at all.
const MEMORY_HOME_MAX = 160;

function invalidMemoryHomeError(detail = '') {
  const error = new Error('brain_sync_memory_home_invalid');
  error.code = 'BRAIN_MEMORY_HOME_INVALID';
  error.status = 400;
  if (detail) error.detail = _string(detail, 200);
  return error;
}

function parseMemoryHome(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw invalidMemoryHomeError('home must be a string');
  if (raw === '') return null;
  if (raw !== raw.trim()) throw invalidMemoryHomeError('home must not carry surrounding whitespace');
  if (raw.length > MEMORY_HOME_MAX) throw invalidMemoryHomeError('home must be at most 160 characters');
  return raw;
}

// The home is a COMPARE-AND-SET, never last-writer-wins. A claim on a DIFFERENT
// existing non-empty home is refused with the coded 409; the same home is idempotent, and a node
// marking itself (or an empty/absent claim) is a no-op that never erases the recorded home. The
// raw claim is parsed BEFORE either early return, so an invalid value can never be normalized into
// one that passes. A persisted non-empty home conflicts even when the record's `role` is missing
// or malformed — a bad record is never "repaired" by overwriting its home.
function assertMemoryHome(db, rawHome) {
  const home = parseMemoryHome(rawHome);
  if (home === null) return { ok: true, changed: false };
  if (home === localBrainInstanceId(db)) return { ok: true, changed: false };
  const current = readMembership(db);
  const recorded = current && current.homeInstanceId ? current.homeInstanceId : null;
  if (recorded && recorded !== home) {
    const error = new Error('brain_sync_memory_home_conflict');
    error.code = 'BRAIN_MEMORY_HOME_CONFLICT';
    error.status = 409;
    error.homeInstanceId = typeof recorded === 'string' ? recorded : String(recorded);
    throw error;
  }
  return { ok: true, changed: false };
}

function markMembership(db, { homeInstanceId = '' } = {}) {
  const home = parseMemoryHome(homeInstanceId); // parsed before the early returns: no normalization
  if (home === null) return { ok: false, changed: false };
  if (home === localBrainInstanceId(db)) return { ok: false, changed: false };
  assertMemoryHome(db, home);
  const current = readMembership(db);
  const record = current && typeof current === 'object' && !Array.isArray(current) ? current : null;
  if (record && record.homeInstanceId === home) {
    // A same-home re-mark is a no-op — it never demotes a `home`/`paused` marker back to
    // `member`, and it keeps whatever `rehome` recorded (including its homeRevision clock). A
    // DIFFERENT home was already refused above by assertMemoryHome's compare-and-set.
    return { ok: true, changed: false };
  }
  const held = homeRevisionOf(record);
  const marker = { role: 'member', homeInstanceId: home, since: new Date().toISOString() };
  // The clock is CARRIED OVER, never invented: a marker this write replaces still carries rehome's
  // `homeRevision` (the only case a record exists here is one whose `homeInstanceId` was missing or
  // empty — a different home never gets this far). A brand-new member marker therefore keeps the
  // legacy shape, and `homeRevisionOf` reads "absent" and "0" as the same revision.
  if (held > 0) marker.homeRevision = held;
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(MEMBERSHIP_KEY, JSON.stringify(marker));
  return { ok: true, changed: true };
}

// ---------------------------------------------------------------------------
// The memory-home MOVE ceremony. `rehome` is the ONE writer allowed to
// REPLACE a recorded home — every other writer (markMembership, assertMemoryHome) keeps its
// compare-and-set and can only ever refuse a different home. The role is a closed set; the revision
// is a monotone clock, so a re-delivered or out-of-order step is idempotent or a named stale refusal
// rather than a second write.
const REHOME_ROLES = Object.freeze(['home', 'member', 'paused']);

function invalidRehomeError(detail = '') {
  const error = new Error('brain_sync_rehome_invalid');
  error.code = 'BRAIN_REHOME_INVALID';
  error.status = 400;
  if (detail) error.detail = _string(detail, 200);
  return error;
}

// `homeInstanceId` goes through the SAME identity rules as a home claim: undefined/null/'' is not a
// home, a non-string or a padded/oversized value is the coded 400 — never trimmed into a valid id.
function parseRehomeHome(raw) {
  const home = parseMemoryHome(raw);
  if (home === null) throw invalidMemoryHomeError('homeInstanceId must be a non-empty string');
  return home;
}

function parseRehomeRole(raw) {
  if (typeof raw !== 'string' || !REHOME_ROLES.includes(raw)) {
    throw invalidRehomeError('role must be one of home|member|paused');
  }
  return raw;
}

function parseRehomeRevision(raw) {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
    throw invalidRehomeError('revision must be a positive safe integer');
  }
  return raw;
}

// The role this node may actually record. Being this node's own home is a FACT, not a claim: a
// rehome that names the local instance is a `home` whatever the caller said, and `home` for any
// OTHER instance is nonsense and refused.
function resolveRehomeRole(rawRole, home, localId) {
  const role = parseRehomeRole(rawRole);
  if (home === localId) return 'home';
  if (role === 'home') throw invalidRehomeError('role home is only valid for this node’s own id');
  return role;
}

function rehome(db, payload = {}) {
  const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const home = parseRehomeHome(body.homeInstanceId);
  const revision = parseRehomeRevision(body.revision);
  const role = resolveRehomeRole(body.role, home, localBrainInstanceId(db));
  const current = readMembership(db);
  const record = current && typeof current === 'object' && !Array.isArray(current) ? current : null;
  const held = homeRevisionOf(record);
  if (held >= revision) {
    // Same target at or past the caller's revision: the step already landed (a retry), so nothing is
    // written. Anything else at that revision is an out-of-order step the caller must re-derive.
    if (record && record.homeInstanceId === home && record.role === role) {
      return { ok: true, changed: false, marker: { ...record } };
    }
    const error = new Error('brain_sync_rehome_stale');
    error.code = 'BRAIN_REHOME_STALE';
    error.status = 409;
    error.homeRevision = held;
    throw error;
  }
  const marker = { role, homeInstanceId: home, homeRevision: revision, since: new Date().toISOString() };
  db.prepare(`INSERT INTO kv_store (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(MEMBERSHIP_KEY, JSON.stringify(marker));
  return { ok: true, changed: true, marker };
}

// ---------------------------------------------------------------------------
// Hub bookkeeping
// ---------------------------------------------------------------------------

// POST /api/memda/sync/v2/member-vector — the hub's record of what a member last reported.
// Monotonic per (member, origin): a stale or out-of-order report can only ever make the
// pruning floor more conservative, never less.
function recordMemberVector(db, { memberInstanceId = '', vector = {} } = {}) {
  const member = _string(memberInstanceId, 160).trim();
  if (!member) {
    const error = new Error('brain_sync_member_instance_required');
    error.code = 'BRAIN_SYNC_MEMBER_REQUIRED';
    throw error;
  }
  const entries = vector && typeof vector === 'object' && !Array.isArray(vector) ? Object.entries(vector) : [];
  const at = new Date().toISOString();
  db.transaction(() => {
    const upsert = db.prepare(`
      INSERT INTO brain_member_vv (member_instance_id, origin_instance_id, max_seq, reported_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(member_instance_id, origin_instance_id) DO UPDATE SET
        max_seq = MAX(brain_member_vv.max_seq, excluded.max_seq),
        reported_at = excluded.reported_at
    `);
    for (const [origin, seq] of entries) {
      if (!origin) continue;
      upsert.run(member, _string(origin, 160), Math.max(0, _parseSeq(seq)), at);
    }
  }).immediate();
  return { ok: true, memberInstanceId: member, reportedAt: at };
}

// POST /api/memda/sync/v2/prune-tombstones. A tombstone goes only once EVERY member
// whose report is still fresh (within rejoinAfterDays) has a vector covering it: the floor is
// the MIN over those members for that origin, so one lagging member holds the tombstone back.
// No members at all → nothing to prune (a node that just joined must not eat the history it
// has not shipped yet).
function pruneTombstones(db, { now = Date.now(), rejoinAfterDays = 30 } = {}) {
  const days = Number.isFinite(Number(rejoinAfterDays)) ? Math.max(0, Number(rejoinAfterDays)) : 30;
  const cutoff = new Date(Number(now) - days * 24 * 60 * 60 * 1000).toISOString();
  const hasMembers = !!db.prepare('SELECT 1 AS hit FROM brain_member_vv LIMIT 1').get();
  if (!hasMembers) {
    // A MEMBER (no member vectors: only the hub dials) prunes by age. Its tombstones matter
    // only until the hub has pulled them, which a member silent for longer than the rejoin window
    // forfeits anyway (it must re-join by snapshot). updated_at is the origin's ISO clock.
    const aged = db.prepare(`
      DELETE FROM brain_row_clock
       WHERE rowid IN (SELECT rowid FROM brain_row_clock WHERE deleted = 1 AND updated_at < ? LIMIT ?)
    `).run(cutoff, MAX_TOMBSTONE_PRUNE).changes;
    return { ok: true, pruned: aged, mode: 'age' };
  }
  let pruned = 0;
  db.transaction(() => {
    const floors = db.prepare(`
      SELECT origin_instance_id AS origin, MIN(max_seq) AS floor
        FROM brain_member_vv
       WHERE reported_at >= ?
       GROUP BY origin_instance_id
    `).all(cutoff);
    const del = db.prepare(`
      DELETE FROM brain_row_clock
       WHERE rowid IN (
         SELECT rowid FROM brain_row_clock
          WHERE deleted = 1 AND origin_instance_id = ? AND origin_seq <= ?
          LIMIT ?
       )
    `);
    for (const row of floors) {
      if (pruned >= MAX_TOMBSTONE_PRUNE) break;
      pruned += del.run(_string(row.origin, 160), Math.max(0, Number(row.floor) || 0), MAX_TOMBSTONE_PRUNE - pruned).changes;
    }
  }).immediate();
  return { ok: true, pruned };
}

// ---------------------------------------------------------------------------
// Convergence digest — the comparison verifier reads
// ---------------------------------------------------------------------------

function _canonicalJson(table, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'null';
  const ordered = {};
  for (const key of [...(DIGEST_COLUMNS[table] || [])].sort()) ordered[key] = payload[key] === undefined ? null : payload[key];
  return JSON.stringify(ordered);
}

// GET /api/memda/sync/v2/digest?table=memories — bucket = first byte of sha256(rowId);
// rowHash = first 8 bytes of sha256(`${table}|${rowId}|${deleted}|${canonicalJson(payload)}`),
// XOR-folded per bucket. Only DIGEST_COLUMNS are hashed: read stamps, retry counters and local
// classifier output are this host's bookkeeping, not the replicated state. CPU-bound, paged.
function digest(db, { table } = {}) {
  const name = _string(table, 40).trim();
  // Only the ADDRESS is hashed for the vector table — and only the clock row's
  // own state, never the key row's presence or the vector bytes. Two machines may hold
  // equal-address vectors computed on different hardware (or quantized differently by a future
  // model), and a node that locally GC'd a key it no longer references must still digest
  // equal to the node that kept it; only what travelled is compared.
  const isVectorTable = name === vectorSync.EMBEDDING_KEYS_TABLE;
  if (!isVectorTable && !REPLICATED_TABLES.includes(name)) {
    const error = new Error(`brain_sync_digest_unknown_table: ${name}`);
    error.code = 'BRAIN_SYNC_TABLE_UNKNOWN';
    throw error;
  }
  const counts = new Array(256).fill(0);
  const folds = new Array(256).fill(null);
  // LIVE rows only: tombstones are bookkeeping that each node prunes on
  // its own schedule (pruneTombstones), so hashing them would make converged nodes differ. A delete
  // that never applied still shows: the lagging node keeps a live row the others do not have.
  const page = db.prepare('SELECT rowid AS rid, row_id, deleted FROM brain_row_clock WHERE table_name = ? AND deleted = 0 AND rowid > ? ORDER BY rowid ASC LIMIT ?');
  let afterRowid = 0;
  let count = 0;
  for (;;) {
    const rows = page.all(name, afterRowid, DIGEST_PAGE);
    if (!rows.length) break;
    for (const clockRow of rows) {
      afterRowid = Number(clockRow.rid);
      if (isVectorTable) {
        // (rowId, deleted) only — the page query already filtered `deleted = 0`, so a live clock
        // row hashes to the same bucket on every node that applied it, whether or not the bytes
        // are still on this disk.
        const addressHash = crypto.createHash('sha256').update(`${name}|${clockRow.row_id}|0|null`).digest();
        const addressBucket = crypto.createHash('sha256').update(String(clockRow.row_id)).digest()[0];
        counts[addressBucket] += 1;
        count += 1;
        const addressFold = folds[addressBucket] || Buffer.alloc(8);
        for (let index = 0; index < 8; index += 1) addressFold[index] ^= addressHash[index];
        folds[addressBucket] = addressFold;
        continue;
      }
      const live = Number(clockRow.deleted) ? null : readReplicatedRow(db, name, clockRow.row_id);
      // A memories row whose source is host-local (a skill index) is this host's own state,
      // not replicated content — it is skipped entirely, not hashed and not counted, so two nodes
      // with different skill sets still digest equal. The page cursor still advances (above).
      if (name === 'memories' && live && isHostLocalMemorySource(live.source)) continue;
      const deleted = live ? 0 : 1;
      const hash = crypto.createHash('sha256').update(`${name}|${clockRow.row_id}|${deleted}|${_canonicalJson(name, live)}`).digest();
      const bucket = crypto.createHash('sha256').update(String(clockRow.row_id)).digest()[0];
      counts[bucket] += 1;
      count += 1;
      const fold = folds[bucket] || Buffer.alloc(8);
      for (let index = 0; index < 8; index += 1) fold[index] ^= hash[index];
      folds[bucket] = fold;
    }
  }
  const buckets = [];
  for (let bucket = 0; bucket < 256; bucket += 1) {
    buckets.push({ b: bucket, count: counts[bucket], xor: (folds[bucket] || Buffer.alloc(8)).toString('hex') });
  }
  return { ok: true, table: name, count, buckets };
}

module.exports = {
  markMembership,
  readMembership,
  homeRevisionOf,
  MEMBERSHIP_KEY,
  assertMemoryHome,
  parseMemoryHome,
  invalidMemoryHomeError,
  MEMORY_HOME_MAX,
  // The memory-home move ceremony (the one writer allowed to replace a recorded home).
  rehome,
  REHOME_ROLES,
  invalidRehomeError,
  parseOriginSelector,
  invalidOriginSelectorError,
  LOCAL_ORIGIN_SCOPE,
  ORIGIN_ID_MAX,
  // The optional membership observation on the vector read.
  INCLUDE_MEMBERSHIP_KEY,
  MEMBERSHIP_ROLES,
  parseIncludeMembership,
  invalidIncludeMembershipError,
  invalidMembershipError,
  parseMembershipHome,
  readMembershipProjection,
  // The optional embedding-model observation on the same read.
  INCLUDE_EMBEDDING_MODEL_KEY,
  parseIncludeEmbeddingModel,
  invalidIncludeEmbeddingModelError,
  readEmbeddingModelInfo,
  // The optional SHIPPABLE-high-water observation — the same opt-in shape.
  INCLUDE_HELD_VECTOR_KEY,
  parseIncludeHeldVector,
  invalidIncludeHeldVectorError,
  DEFAULT_CHANGES_LIMIT,
  MAX_CHANGES_LIMIT,
  MAX_APPLY_ENTRIES,
  MEMORY_WATCH_COLUMNS,
  readVector,
  changesSince,
  applyChanges,
  recordMemberVector,
  pruneTombstones,
  digest,
};
