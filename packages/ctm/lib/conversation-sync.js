'use strict';

// The storage half of
// the conversation-history change feed — a version-vector addressed feed over
// `conversation_item_clock` plus the one transaction that applies a page of it. Deliberately the
// same shape as memda's brain replica (the Memda brain replica's brain-sync-v2 module), because it is one
// protocol over two stores.
//
//   readConversationVector(db)                      -> { instanceId, vector, seedDone }
//   conversationChangesSince(db, { since, limit })  -> { entries, more, seedDone }
//   applyConversationChanges(db, { sourceInstanceId, entries }) -> { ok, applied, skipped, vector }
//
// The entries are the SENDER's clock rows: the receiver keeps the sender's (origin, origin_seq)
// verbatim, so a box-1 row relayed by the hub to box-2 still reads as box-1's, and a node never
// takes its own rows back (it asks with its own maximum, and `origin === local` is skipped).
//
// The item half is committed through the store's OWN writer (commitConversationBatchV2) with
// `replication: { origin, originSeqByKey }` — so the FTS triggers, the placement table, the
// `conversation_projection_outbox_v2` event and the session generation bookkeeping all run exactly
// as they do for a locally ingested item, which is what makes Memda's existing subscriber project
// a replicated item with no subscriber change. Tombstones instead go through
// deleteConversationItemsByStableKeyV2, which records the conversation_projection_deletes_v2 row
// the subscriber's delete feed reads.

const {
  commitConversationBatchV2,
  ensureConversationStoreV2,
} = require('./conversation-store-v2');
// The clock's read/stamp API lives in lib/conversation-item-clock.js (no DDL there).
const {
  localConversationInstanceId,
  readConversationClockVector,
  bumpConversationVv,
  stampIncomingConversationClockV2,
  conversationSeedState,
} = require('./conversation-item-clock');
// The receiver's delete lives beside purgeConversationV2 (the pinned item-table writer).
const { deleteConversationItemsByStableKeyV2 } = require('./prompt-purge-v2');
const { admitDurableText } = require('@memda/shared/conversation-admission');
// The source-authority admission door. The feed ships the EXACT stored
// authority string outside the item; the apply half turns a page's entries into the sealed
// `originBindings` map the canonical store's own write door re-validates.
const {
  ORIGIN_SCHEMA_VERSION,
  readEntryAuthority,
  buildReplicaOriginBindings,
} = require('./conversation-replica-custody');
// The v63 column probe: read-only, and the ONLY thing that decides the negotiation flag.
const { conversationOriginCustodyColumnPresent } = require('./migrations/v63-conversation-origin-custody');

const DEFAULT_CHANGES_LIMIT = 2_000; // One page is at most 2000 clock rows
const MAX_CHANGES_LIMIT = 2_000;
const MAX_APPLY_ENTRIES = 2_000;
// One sealed-bindings map is bounded by the shared binder's own batch bound, so a group larger
// than this is processed in DETERMINISTIC chunks (never a convenient first 500) inside the one outer
// transaction that also owns the clock, the outbox and the seen-through advance.
const REPLICA_CHUNK_ITEMS = 500;
// The synthetic origin of the receiver path's ingest cursor. The prefix below names it `peer-sync:<origin>:<session>`.
const PEER_SYNC_SOURCE_PREFIX = 'peer-sync:';
const PEER_SYNC_SOURCE_FINGERPRINT = 'peer-sync';
const PEER_SYNC_PARSER_VERSION = 1;

function _string(value, max = 400) {
  if (typeof value === 'string') return value.slice(0, max);
  return value == null ? '' : String(value).slice(0, max);
}

function _parseSeq(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// ---------------------------------------------------------------------------
// The OPTIONAL
// own-origin selector, the same contract as Memda's brain feed (one protocol, two stores).
// Presence is what matters: only the keys the caller sent are validated, so a legacy call never
// invents `{ scope: undefined }`; an explicitly invalid value is a coded 400, never a truncation
// and never a silent fallback to the fullfeed.
const LOCAL_ORIGIN_SCOPE = 'local-origin';
const ORIGIN_ID_MAX = 160;

function invalidOriginSelectorError(detail = '') {
  const error = new Error('conversation_sync_invalid_origin_selector');
  error.code = 'CONVERSATION_SYNC_INVALID_ORIGIN_SELECTOR';
  error.status = 400;
  if (detail) error.detail = _string(detail, 200);
  return error;
}

// { scope: 'local-origin' } | { originInstanceId: '<id>' } | null (the legacy fullfeed).
// Presence is the contract (hasOwnProperty), not truthiness: a request that CARRIES a selector key
// is validated even when its value is `undefined`/`null`/''; only a request carrying neither key is
// the legacy fullfeed (the JSON wire shape omits an undefined key, which is that legacy call).
function parseOriginSelector(options) {
  if (options === undefined) return null;
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw invalidOriginSelectorError('options must be an object');
  }
  const hasScope = Object.prototype.hasOwnProperty.call(options, 'scope');
  const hasOrigin = Object.prototype.hasOwnProperty.call(options, 'originInstanceId');
  if (!hasScope && !hasOrigin) return null;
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

// null -> the whole vector; otherwise the ONE origin this selection names.
function _resolveOrigin(db, selector) {
  if (selector == null) return null;
  return selector.scope === LOCAL_ORIGIN_SCOPE ? localConversationInstanceId(db) : selector.originInstanceId;
}

// One origin's vector row read BY INDEX (never the whole vector filtered afterwards); an origin
// this DB has never seen is a valid selection with an empty vector.
function _sparseConversationVector(db, origin) {
  if (!origin) return {};
  const row = db.prepare('SELECT max_seq FROM conversation_vv WHERE origin_instance_id = ?').get(origin);
  if (!row) return {};
  return { [origin]: Number(row.max_seq) || 0 };
}

// ── The SHIPPABLE high-water, the conversation half ──────────────
// The same split the Memda brain feed makes, for the same reason.
//
// A clock row is keyed by `stable_key` — ONE row per key (v61's `stable_key TEXT PRIMARY KEY`) —
// and `_stampConversationClock` RE-STAMPS it in place (`ON CONFLICT(stable_key) DO UPDATE SET
// origin_instance_id=…, origin_seq=…`) whenever the key is written again: a newer local write, or
// a peer change this node applied (`stampIncomingConversationClockV2`). The re-stamp moves that row
// onto a new (origin, origin_seq), so the seq it first carried is left carried by NO row — a HOLE
// in that origin's stream. `conversation_vv` keeps counting past it (the writer bumps it per local
// spend; `_bumpConversationVv` per applied entry), and a receiver — which only ever raises its own
// `conversation_vv` from entries it APPLIED — can never reach a sender whose top seq is a hole.
// That is exactly the case for brain, and here: the coordinator-switch drain check compares the
// target against the old primary's seq high-water, so a top hole leaves the switch waiting
// `draining` forever.
//
// Hence two readings of one origin:
//   vector      conversation_vv's max_seq — "what have I SEEN from this origin". The feed stays
//               keyed on it (`conversationChangesSince` asks for everything after N) and it never
//               decreases.
//   heldVector  MAX(origin_seq) over conversation_item_clock — "what can this node still SHIP for
//               this origin": the rows a peer walk would actually serve, read by the same
//               `idx_conv_item_clock_origin` (origin_instance_id, origin_seq) index the feed orders
//               by. It is ≤ vector, and equal whenever no hole sits at the top of the stream.
//
// OPT-IN, and for a harder reason than key hygiene: this read is on the FEED's hot path (every
// conversation-sync tick asks GET /vector), and the aggregate below cannot be served from a
// covering index scan — `MAX(origin_seq) GROUP BY origin_instance_id` walks the whole clock index
// per origin, where the plain `vector` read is one row per origin out of conversation_vv. Only the
// coordinator switch's coverage/drain comparison needs it (its facts route is the one caller that
// asks), so only that caller pays for it and every caller that does not ask keeps the
// byte-identical legacy object, key for key.
//
// An unaddressable origin is excluded on the same ground the feed excludes it ('': a row this host
// could not address is never shipped, so it is not part of what this node can ship).
function _readHeldConversationVector(db) {
  const held = {};
  const rows = db.prepare(`
    SELECT origin_instance_id, MAX(origin_seq) AS max_seq
      FROM conversation_item_clock
     WHERE origin_instance_id <> ''
     GROUP BY origin_instance_id
     ORDER BY origin_instance_id ASC
  `).all();
  for (const row of rows) held[String(row.origin_instance_id)] = Number(row.max_seq) || 0;
  return held;
}

// The one-origin half, read BY INDEX like _sparseConversationVector; an origin with no clock row is
// a valid selection with nothing to ship ({}), never a refusal.
function _sparseHeldConversationVector(db, origin) {
  if (!origin) return {};
  const row = db.prepare('SELECT MAX(origin_seq) AS max_seq FROM conversation_item_clock WHERE origin_instance_id = ?').get(origin);
  const seq = row && row.max_seq != null ? Number(row.max_seq) : null;
  return seq == null ? {} : { [origin]: seq };
}

// `options.includeHeldVector === true` is the ONLY trigger: presence alone is not enough, and any
// other value (including the boolean `false`) is simply not an observation — never a refusal, since
// the contract is opt-in by the one value that asks. The shape guards mirror the selector
// parser's own check; `parseOriginSelector` has already refused a non-object other than `undefined`
// by the time this runs, so they only ever catch a direct caller of this helper.
function _includesHeldVector(options) {
  return !!options && typeof options === 'object' && !Array.isArray(options) && options.includeHeldVector === true;
}

// The ACK selector, or null for the legacy full vector. Presence — not truthiness — is what
// triggers validation: an own key with `undefined`/`null`/''/a non-string/over-160 is the coded
// 400, and only a body without the key keeps the legacy full vector.
function _parseResponseOriginInstanceId(payload) {
  if (!Object.prototype.hasOwnProperty.call(payload, 'responseOriginInstanceId')) return null;
  const value = payload.responseOriginInstanceId;
  if (typeof value !== 'string' || !value || value.length > ORIGIN_ID_MAX) {
    throw invalidOriginSelectorError('responseOriginInstanceId must be a non-empty string of at most 160 characters');
  }
  return value;
}

function _ensure(db) {
  ensureConversationStoreV2(db);
}

function _itemExists(db, sessionId, stableKey, hasCustody) {
  const authorityColumn = hasCustody ? ', authority_json' : '';
  return db.prepare(
    'SELECT turn_id, kind, text, provenance, provider, model, created_at_ms, content_version, updated_at_ms,'
    + ` source_event_digest, provider_message_digest${authorityColumn} FROM conversation_text_items_v2`
    + ' WHERE session_id=? AND stable_key=?',
  ).get(sessionId, stableKey) || null;
}

// A hidden placement (a superseded/tombstoned incumbent) is a delete on the wire: shipping its
// tombstone position key would make the receiver store a live row at a position it never owned.
function _positionOf(db, sessionId, stableKey) {
  const row = db.prepare(
    'SELECT position_key, visible FROM conversation_item_placement_v2 WHERE session_id=? AND stable_key=?',
  ).get(sessionId, stableKey);
  if (!row || Number(row.visible) !== 1) return null;
  return row.position_key;
}

/**
 * GET /api/sync/conversation/v2/vector — this node's id, its vector, and its seed verdict.
 * An optional selector narrows the vector to ONE origin; `instanceId` is always THIS node's
 * identity, and an unselected call is the unchanged fullfeed.
 * `includeHeldVector: true` ADDS one map — `heldVector`, the shippable high-water
 * (see _readHeldConversationVector) — over the SAME origin selection `vector` answered. It is
 * opt-in like the selector (this read is on the feed's hot path and the aggregate is a full index
 * walk); a caller that must compare what a peer can still be SERVED (the coordinator switch's
 * coverage and drain check) asks for it, and `vector` keeps its feed meaning exactly as it was.
 *
 * The selector parser needs no change for the new key: parseOriginSelector treats ONLY `scope` and
 * `originInstanceId` as selector keys, so `{ includeHeldVector: true }` carries neither and is the
 * legacy fullfeed (`null`) — not a refusal.
 */
function readConversationVector(db, options) {
  const selector = parseOriginSelector(options);
  _ensure(db);
  const result = {
    instanceId: localConversationInstanceId(db),
    vector: selector == null ? readConversationClockVector(db) : _sparseConversationVector(db, _resolveOrigin(db, selector)),
    seedDone: conversationSeedState(db).done,
  };
  if (_includesHeldVector(options)) {
    const origin = _resolveOrigin(db, selector);
    result.heldVector = origin == null ? _readHeldConversationVector(db) : _sparseHeldConversationVector(db, origin);
  }
  return result;
}

function _feedEntry(db, row, hasCustody) {
  const origin = _string(row.origin_instance_id, 160);
  const deleted = Number(row.deleted) ? 1 : 0;
  const stableKey = _string(row.stable_key, 200);
  const sessionId = _string(row.session_id, 200);
  const item = deleted ? null : _itemExists(db, sessionId, stableKey, hasCustody);
  // A clock that says "live" for a row that is gone is a race with a local delete: ship it as a
  // delete. The peer's apply is idempotent, so the tombstone is harmless when it is already gone.
  const isDeleted = deleted === 1 || !item;
  return {
    stableKey,
    sessionId,
    origin,
    originSeq: Number(row.origin_seq) || 0,
    deleted: isDeleted ? 1 : 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
    // The EXACT stored authority string, OUTSIDE the durable item (admission rejects unknown
    // item fields). Absent/malformed/oversized/wrong-key/wrong-root ships as '' — unknown, never a
    // repaired or truncated copy.
    authority: isDeleted ? '' : readEntryAuthority(item.authority_json, { stableKey, sessionId, text: item.text }),
    item: isDeleted ? null : {
      turnId: item.turn_id,
      kind: item.kind,
      text: item.text,
      provenance: item.provenance == null ? '' : item.provenance,
      provider: item.provider,
      model: item.model,
      createdAtMs: Number(item.created_at_ms),
      contentVersion: Number(item.content_version) || 1,
      updatedAtMs: item.updated_at_ms == null ? null : Number(item.updated_at_ms),
      sourceEventDigest: item.source_event_digest || '',
      providerMessageDigest: item.provider_message_digest || '',
      positionKey: _positionOf(db, sessionId, stableKey),
    },
  };
}

// Every clock row whose origin_seq is beyond `since`, ascending by (origin, origin_seq), filling one
// page. Origin '' (a row this host could not address) is never shipped. `more` is true when ANY
// origin still holds rows past this page.
function conversationChangesSince(db, options) {
  const selector = parseOriginSelector(options);
  const body = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const since = body.since;
  const limit = body.limit;
  // negotiation: ONE probe per page, on the store AS THIS CALL FOUND IT and BEFORE any ensure
  // DDL runs, so a store that has not taken the custody column answers 0 instead of being made to look
  // current by the very call that asks. The probe is never per item, and no schema version is written
  // or claimed here.
  const hasCustody = conversationOriginCustodyColumnPresent(db);
  _ensure(db);
  const requested = Math.floor(Number(limit) || 0) || DEFAULT_CHANGES_LIMIT;
  const budget = Math.max(1, Math.min(MAX_CHANGES_LIMIT, requested));
  const sinceMap = since && typeof since === 'object' && !Array.isArray(since) ? since : {};
  // A selected origin is walked on its own — one origin's index scan, never the whole vv
  // enumerated and filtered afterwards.
  const selected = _resolveOrigin(db, selector);
  const origins = selected != null
    ? (selected ? [selected] : [])
    : db.prepare('SELECT origin_instance_id FROM conversation_vv ORDER BY origin_instance_id ASC').all()
      .map((row) => String(row.origin_instance_id))
      .filter((origin) => origin !== '');
  const select = db.prepare(`
    SELECT stable_key, session_id, origin_instance_id, origin_seq, updated_at_ms, deleted
      FROM conversation_item_clock
     WHERE origin_instance_id = ? AND origin_seq > ?
     ORDER BY origin_seq ASC
     LIMIT ?
  `);
  const probe = db.prepare('SELECT 1 AS hit FROM conversation_item_clock WHERE origin_instance_id = ? AND origin_seq > ? LIMIT 1');
  const entries = [];
  let pending = null;
  for (const origin of origins) {
    const after = Math.max(0, _parseSeq(sinceMap[origin]));
    const remaining = budget - entries.length;
    if (remaining <= 0) { pending = { origin, after }; break; }
    const rows = select.all(origin, after, remaining);
    for (const row of rows) entries.push(_feedEntry(db, row, hasCustody));
    if (rows.length < remaining) continue; // this origin drained
    const lastSeq = rows.length ? Number(rows[rows.length - 1].origin_seq) : after;
    if (probe.get(origin, lastSeq)) { pending = { origin, after: lastSeq }; break; }
  }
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
    seedDone: conversationSeedState(db).done,
    origin_schema: hasCustody ? ORIGIN_SCHEMA_VERSION : 0,
  };
}

// The wire item, reduced to exactly the keys admission accepts. `contentVersion`/`updatedAtMs`
// travel on the entry (below) for observability; admitDurableText rejects unknown item fields.
function _commitItem(entry) {
  const item = entry.item || {};
  return {
    stableKey: _string(entry.stableKey, 200),
    sessionId: _string(entry.sessionId, 200),
    turnId: _string(item.turnId, 400),
    kind: item.kind,
    text: typeof item.text === 'string' ? item.text : String(item.text == null ? '' : item.text),
    provenance: item.provenance == null ? '' : String(item.provenance),
    provider: item.provider,
    model: item.model == null ? null : String(item.model),
    createdAtMs: Number(item.createdAtMs),
    positionKey: _string(item.positionKey, 400),
    sourceEventDigest: _string(item.sourceEventDigest, 64),
    providerMessageDigest: _string(item.providerMessageDigest, 64),
  };
}

function _isAdmissible(item) {
  // Mirror the store's own pre-admission strip (conversation-store-v2 `_normalizeItems`): the two
  // digests are recomputed/kept by the store and are NOT part of admission's item shape.
  const probe = { ...item };
  delete probe.sourceEventDigest;
  delete probe.providerMessageDigest;
  return admitDurableText(probe).action === 'persist_text';
}

/**
 * POST /api/sync/conversation/v2/apply — one IMMEDIATE transaction for the whole page. Entries the
 * vector already covers, this node's own origin, and malformed entries are skipped (and counted as
 * "considered" so the sender stops re-offering them). Live entries are grouped by session and
 * committed through the store's writer with `replication` set; tombstones are deleted with the
 * Memda delete-feed row. The vector advances only inside this transaction.
 */
function applyConversationChanges(db, payload) {
  const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  // The ACK selector is validated BEFORE _ensure and before the page transaction — a
  // refused selector mutates nothing, and a legacy call (key absent) keeps the full ACK vector.
  const ackOrigin = _parseResponseOriginInstanceId(body);
  // The closed private context and the page's own negotiated flag arrive as transport data on
  // the page. Neither is authority: the context was derived from the server's own auth at the route
  // and is re-validated by the custody module, and an unusable one simply admits nothing.
  const context = body.context === undefined ? null : body.context;
  // The flag is the OWNER-TRANSPORT field `originSchema` — the name every internal caller passes
  // (the route's two branches forward `originSchema: body.origin_schema`, lib/memory-sync.js and the
  // replica helper's applyPage pass `originSchema`). A raw wire/body `origin_schema` is deliberately
  // NOT read here: the owner half must never be told its schema by a body field, and reading the wire
  // spelling would let a page negotiate custody for itself. Absent/unknown means 0 — never promoted,
  // never guessed — and a store that really lacks the column simply admits nothing.
  const originSchema = body.originSchema === undefined ? 0 : body.originSchema;
  _ensure(db);
  const source = _string(body.sourceInstanceId, 160).trim();
  if (!source) {
    const error = new Error('conversation_sync_source_instance_required');
    error.code = 'CONVERSATION_SYNC_SOURCE_REQUIRED';
    throw error;
  }
  const list = Array.isArray(body.entries) ? body.entries : [];
  if (list.length > MAX_APPLY_ENTRIES) {
    const error = new Error('conversation_sync_entries_too_large');
    error.code = 'CONVERSATION_SYNC_ENTRIES_TOO_LARGE';
    throw error;
  }
  const localId = localConversationInstanceId(db);
  const nowMs = Date.now();
  // The closed private context and the negotiated flag reach the owner half as transport data.
  // Neither is consulted for authorization here — the context was derived from the server's own auth
  // at the route and re-validated by the custody module; an unusable one simply admits nothing.
  const originSchemaFlag = originSchema === ORIGIN_SCHEMA_VERSION ? ORIGIN_SCHEMA_VERSION : 0;
  let applied = 0;
  let skipped = 0;
  db.transaction(() => {
    const seenThrough = db.prepare('SELECT max_seq FROM conversation_vv WHERE origin_instance_id = ?');
    // Dedupe by stable key keeping the highest seq: a page is a compacted log, so one row per key.
    const byKey = new Map();
    for (const entry of list) {
      const stableKey = _string(entry?.stableKey, 200).trim();
      const sessionId = _string(entry?.sessionId, 200).trim();
      const origin = _string(entry?.origin, 160).trim();
      const originSeq = _parseSeq(entry?.originSeq);
      if (!stableKey || !sessionId || !origin || !originSeq) { skipped += 1; continue; }
      if (origin === localId) { skipped += 1; continue; } // echo guard: never take our own rows back
      const seen = seenThrough.get(origin);
      if (seen && Number(seen.max_seq) >= originSeq) { skipped += 1; continue; }
      const prior = byKey.get(stableKey);
      if (prior && prior.originSeq >= originSeq) { skipped += 1; continue; }
      byKey.set(stableKey, {
        stableKey,
        sessionId,
        origin,
        originSeq,
        deleted: Number(entry?.deleted) ? 1 : 0,
        item: entry?.item || null,
        // Carried OUTSIDE the item so no unknown wire field can ever reach admission's text path.
        authority: typeof entry?.authority === 'string' ? entry.authority : '',
      });
    }

    const liveBySession = new Map(); // `${origin}\0${sessionId}` -> { origin, sessionId, records[] }
    const tombstonesBySession = new Map(); // `${origin}\0${sessionId}` -> { sessionId, keys[] }
    const considered = new Map(); // origin -> highest seq considered
    for (const entry of byKey.values()) {
      considered.set(entry.origin, Math.max(considered.get(entry.origin) || 0, entry.originSeq));
      if (entry.deleted) {
        const key = `${entry.origin}\0${entry.sessionId}`;
        if (!tombstonesBySession.has(key)) tombstonesBySession.set(key, { sessionId: entry.sessionId, keys: [] });
        tombstonesBySession.get(key).keys.push(entry.stableKey);
        continue;
      }
      const item = _commitItem(entry);
      if (!_isAdmissible(item)) { skipped += 1; continue; }
      const key = `${entry.origin}\0${entry.sessionId}`;
      if (!liveBySession.has(key)) {
        liveBySession.set(key, { origin: entry.origin, sessionId: entry.sessionId, provider: item.provider, records: [] });
      }
      const group = liveBySession.get(key);
      group.records.push({ item, originSeq: entry.originSeq, authority: entry.authority });
    }

    for (const group of liveBySession.values()) {
      const groupMaxSeq = group.records.reduce((max, record) => Math.max(max, record.originSeq), 0);
      // Deterministic chunks (never a first-N prefix): every live record of the group is committed,
      // and the cursor only ever moves FORWARD — an intermediate chunk keeps the highest seq seen so
      // far, so no entry from the same offset can be lost by a later chunk moving the cursor back.
      let cursorSeq = 0;
      for (let offset = 0; offset < group.records.length; offset += REPLICA_CHUNK_ITEMS) {
        const slice = group.records.slice(offset, offset + REPLICA_CHUNK_ITEMS);
        const originSeqByKey = {};
        for (const record of slice) {
          originSeqByKey[record.item.stableKey] = record.originSeq;
          cursorSeq = Math.max(cursorSeq, record.originSeq);
        }
        const custody = buildReplicaOriginBindings(db, {
          entries: slice.map((record) => ({
            stableKey: record.item.stableKey, sessionId: record.item.sessionId, item: record.item, authority: record.authority,
          })),
          context,
          originSchema: originSchemaFlag,
        });
        const cursor = {
          sourceId: `${PEER_SYNC_SOURCE_PREFIX}${group.origin}:${group.sessionId}`,
          provider: group.provider,
          sourceFingerprint: PEER_SYNC_SOURCE_FINGERPRINT,
          byteOffset: cursorSeq,
          sourceSize: groupMaxSeq,
          parserVersion: PEER_SYNC_PARSER_VERSION,
        };
        const result = commitConversationBatchV2(db, {
          items: slice.map((record) => record.item),
          cursor,
          replication: { origin: group.origin, originSeqByKey },
          // Absent map = no new authority (this store cannot carry custody); an EMPTY map is still
          // passed so a page that only clears a stale proof enters the transaction exactly once.
          ...(custody.supported && custody.bindings ? { originBindings: custody.bindings } : {}),
          nowMs,
        });
        // `applied` keeps the canonical store's OWN content counters: `inserted` counts item inserts and
        // `corrected` counts CONTENT corrections. An authority-only custody write is deliberately NOT in
        // either (the store reports such a batch as `result === 'corrected'` through its own `changed`
        // map, which is what stamps the outbox row and the clock seq), so a page that only cleared or
        // completed a proof reports `applied: 0` here — the row itself is the evidence of that write.
        applied += Number(result.inserted || 0) + Number(result.corrected || 0);
      }
    }
    for (const group of tombstonesBySession.values()) {
      applied += deleteConversationItemsByStableKeyV2(db, { sessionId: group.sessionId, stableKeys: group.keys, nowMs });
    }
    // A tombstone keeps its SENDER's (origin, seq) so it stays addressable in that origin's stream
    // and relays onward — including in the case where the receiver never held the item, which is
    // exactly when compaction must still record "origin X has moved past this key".
    for (const entry of byKey.values()) {
      if (!entry.deleted) continue;
      stampIncomingConversationClockV2(db, {
        stableKey: entry.stableKey, sessionId: entry.sessionId, origin: entry.origin,
        originSeq: entry.originSeq, nowMs,
      });
    }
    // "seen through": every entry this call considered is now behind the vector, whether it was
    // written, skipped as stale, or refused as malformed — re-offering it next tick would only grow
    // the page budget.
    for (const [origin, seq] of considered) bumpConversationVv(db, origin, seq);
  }).immediate();
  return {
    ok: true,
    applied,
    skipped,
    vector: ackOrigin == null ? readConversationClockVector(db) : _sparseConversationVector(db, ackOrigin),
  };
}

// ── Owner-side entry points ──────────────────────
// The OWNER-side entry points for the three /api/sync/conversation/v2/* handlers. Every one of
// them is a pure function of a DB handle: the route calls it via db.js's closed
// DB_OWNER_MUTATION_ACTIONS map (runMutation -> workers/db-owner-worker.js), so the seed page,
// the store DDL (`_ensure`) and the reads/writes all run on the owner worker's own connection
// instead of the request thread — which the request-zone guard forbids
// (lib/main-db-census.js, CTM_MAIN_DB_REQUEST_FORBIDDEN). That is the whole reason these exist:
// /vector and /changes seeded synchronously on the main handle and 500'd on every member.
// The payload shapes are unchanged; only where the work runs changed.

// One bounded seed page per call, on the owner's handle. Never throws: a seed fault must not
// take the feed down (the next call retries from the same cursor).
function _seedOwnerPage(db, seedPageLimit) {
  try {
    return require('./conversation-store-v2').seedConversationClockPage(db, { limit: seedPageLimit });
  } catch (error) {
    // REPORT: seed fault — the feed still answers, and the next call retries from the same cursor.
    console.warn('[conversation-sync] seed page failed: ' + (error && error.message ? error.message : error));
    return { seeded: 0, done: false, afterItemId: 0 };
  }
}

/**
 * GET /api/sync/conversation/v2/vector owner half — seed one page, then this node's vector.
 * The selector is validated BEFORE the seed page, so an invalid selector has no side effect.
 */
function ownerVector(db, options = {}) {
  parseOriginSelector(options); // Refuse an invalid selector before the seed page runs
  const { seedPageLimit } = options;
  _seedOwnerPage(db, seedPageLimit);
  return readConversationVector(db, options);
}

/**
 * POST /api/sync/conversation/v2/changes owner half — seed one page, then one feed page: the
 * selector is validated BEFORE the seed page (an invalid selector must not advance this node's seed
 * cursor on its way to a 400), and then travels to the storage function unchanged.
 */
function ownerChanges(db, options = {}) {
  parseOriginSelector(options); // refuse an invalid selector before the seed page mutates anything
  const { seedPageLimit } = options;
  _seedOwnerPage(db, seedPageLimit);
  return conversationChangesSince(db, options);
}

/**
 * POST /api/sync/conversation/v2/apply owner half. The over-cap case still throws with
 * `code = 'CONVERSATION_SYNC_ENTRIES_TOO_LARGE'` (applyConversationChanges' own contract): the
 * DB-owner transport carries `error.code` back verbatim (workers/db-owner-worker.js's
 * _serializeError -> lib/db-owner-worker-client.js's _finishRequest), so the route can keep
 * mapping it to 413 without a second in-band flag.
 */
function ownerApply(db, options = {}) {
  return applyConversationChanges(db, options);
}

module.exports = {
  DEFAULT_CHANGES_LIMIT,
  MAX_CHANGES_LIMIT,
  MAX_APPLY_ENTRIES,
  PEER_SYNC_SOURCE_PREFIX,
  readConversationVector,
  conversationChangesSince,
  applyConversationChanges,
  parseOriginSelector,
  invalidOriginSelectorError,
  LOCAL_ORIGIN_SCOPE,
  ORIGIN_ID_MAX,
  ownerVector,
  ownerChanges,
  ownerApply,
};
