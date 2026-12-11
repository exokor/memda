'use strict';

// The per-origin change
// clock over the conversation store. Every inserted/corrected item gets one clock row carrying
// (origin_instance_id, origin_seq) — the compacted log lib/conversation-sync.js serves as a
// version-vector-addressed feed. `conversation_vv` is "seen through"; `conversation_local_seq`
// is this host's monotonic allocator. Text table untouched (the DDL is additive).
//
// HELPERS ONLY — no DDL lives here. The three clock tables are declared by migration v61
// (lib/migrations/v61-conversation-item-clock.js, the sanctioned lib/migrations/** home), which
// lib/conversation-store-v2.js reaches through ensureConversationItemClockSchema so a store built
// outside the ladder (a bare fixture, a fresh boot) still gets them — the same shape
// lib/conversation-turn-index.js uses for v31's turn index. Keeping the DDL out of that store is
// what keeps conversation-store-v2.js under its ddl-outside-runner ratchet; keeping it out of HERE
// is what lets this module sit BELOW db.js without a require cycle.
//
// The WHOLE batch rule lives here too (`stampConversationBatchClock`): the store's writer decides WHAT
// changed and calls it once inside its own transaction, so the local-vs-replica seq semantics have exactly
// one home instead of a copy beside the writer.
//
// The replica RECEIVER's delete is NOT here: it lives beside purgeConversationV2 in
// lib/prompt-purge-v2.js, because it is the same "delete items by stable key + record the feed +
// rebuild the turn index" operation, and that module is already the pinned writer of the
// conversation item tables (tests/conversation-store-v2.test.js's writer gate). Keeping it there
// keeps this module DDL-free AND free of raw item-table writes.

// One seed page is at most this many items.
const CONVERSATION_SEED_PAGE_LIMIT = 5_000;

// The seed walk's resumable cursor lives in the host-local `settings` kv (never replicated).
const CONVERSATION_SEED_CURSOR_KEY = 'conversation_clock_seed.cursor';

// A process-level override for this CTM's instance id. Production leaves it null and the store
// reads `instance_identity` (the row db.js's boot mint writes); tests set it so a bare in-memory
// store has a deterministic origin without a boot sequence.
let _instanceIdOverride = null;

// The production seam for the same question: a resolver db.js registers at module scope (it is the
// one module that owns `getCurrentHostedInstanceIdStrict`, and its handle routing knows where the
// `instance_identity` row physically lives). Null until then, and '' is a valid answer.
let _instanceIdResolver = null;

function setConversationInstanceIdForTests(instanceId) {
  _instanceIdOverride = instanceId ? String(instanceId).trim() : null;
}

// `fn` is a zero-arg function returning this CTM's instance id (or a falsy value); null clears it.
function setConversationInstanceIdResolver(fn) {
  _instanceIdResolver = typeof fn === 'function' ? fn : null;
}

// This CTM's own instance id — the value that addresses everything this node ORIGINATES. Same
// source the rest of the firehose DB uses for `origin_instance_id` (db.js's boot mint writes the
// `instance_identity` row); '' means "this host, before the identity was known".
// A caller with no such row can pin one with setConversationInstanceIdForTests.
//
// Deliberately NOT falling back to lib/instance-identity-access here: that module sits ABOVE db.js
// (it reads its identity through `require('../db')`), and db.js requires the conversation store —
// reaching for it would put this module back above db.js and close a dependency-lint cycle
// (lib/conversation-item-clock -> lib/instance-identity-access -> db.js -> lib/conversation-store-v2).
//
// So the fallback is a RESOLVER SEAM instead of an import. The clock's own tables are read from the
// same handle as the identity row, so a handle that can read one can read the other — but only on a
// single-file install. On a DOMAIN-SPLIT install the clock tables are firehose (task-manager.db)
// while `instance_identity` is core (core.db), so the same-handle read above finds no table and
// every origin would be ''. db.js (which sits ABOVE this module and already requires the store, so
// no new edge is created) registers `() => getCurrentHostedInstanceIdStrict()` — the identity
// accessor lib/instance-identity-access.js itself uses, routed through getDomainDb('core') — and
// this module calls it only when the same-handle read came up empty. Tests may set the override or
// the resolver; both are process-wide and must be restored in after().
function localConversationInstanceId(db) {
  if (_instanceIdOverride) return _instanceIdOverride;
  try {
    const row = db.prepare('SELECT instance_id FROM instance_identity LIMIT 1').get();
    const id = String(row?.instance_id || '').trim();
    if (id) return id;
  } catch { /* expected: a store without the instance_identity table (bare fixture) */ }
  if (_instanceIdResolver) {
    try {
      const resolved = _instanceIdResolver();
      // A non-string (an object, a number, undefined) is NOT an instance id — take nothing from it.
      if (typeof resolved === 'string') {
        const id = resolved.trim();
        if (id) return id;
      }
    } catch { /* expected: identity not readable yet (pre-initDb, or no core handle) — origin stays '' */ }
  }
  return ''; // REPORT: no readable identity — items stay unaddressable (origin '') rather than mislabelled
}

function _tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

// Allocate `count` consecutive local seqs; seqs start at 1. Caller owns the transaction.
function _takeLocalSeqs(db, count) {
  const row = db.prepare('SELECT next_seq FROM conversation_local_seq WHERE id=1').get();
  const start = row && Number.isSafeInteger(Number(row.next_seq)) && Number(row.next_seq) > 0
    ? Number(row.next_seq) : 1;
  db.prepare(`
    INSERT INTO conversation_local_seq(id, next_seq) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET next_seq=excluded.next_seq
  `).run(start + count);
  return start;
}

// "Seen through": monotonic per origin, exactly like the brain's _bumpVv.
function _bumpConversationVv(db, originInstanceId, seq) {
  const origin = String(originInstanceId || '').trim();
  const value = Number(seq);
  if (!origin || !Number.isSafeInteger(value) || value <= 0) return;
  db.prepare(`
    INSERT INTO conversation_vv(origin_instance_id, max_seq) VALUES (?, ?)
    ON CONFLICT(origin_instance_id) DO UPDATE SET max_seq=MAX(max_seq, excluded.max_seq)
  `).run(origin, value);
}

function _stampConversationClock(db, { stableKey, sessionId, originInstanceId, originSeq, nowMs, deleted }) {
  db.prepare(`
    INSERT INTO conversation_item_clock
      (stable_key, session_id, origin_instance_id, origin_seq, updated_at_ms, deleted)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(stable_key) DO UPDATE SET
      session_id=excluded.session_id,
      origin_instance_id=excluded.origin_instance_id,
      origin_seq=excluded.origin_seq,
      updated_at_ms=excluded.updated_at_ms,
      deleted=excluded.deleted
  `).run(String(stableKey), String(sessionId), String(originInstanceId || ''),
    Number(originSeq) || 0, Number(nowMs) || 0, deleted ? 1 : 0);
}

// The receiver's tombstone clock row: the sender's (origin, origin_seq) with deleted=1, so the
// delete stays addressable in its origin's stream and relays onward. No local seq is spent.
function stampIncomingConversationClockV2(db, { stableKey, sessionId, origin, originSeq, nowMs = Date.now() } = {}) {
  const key = String(stableKey || '').trim();
  const originId = String(origin || '').trim();
  const seq = Number(originSeq);
  if (!key || !originId || !Number.isSafeInteger(seq) || seq <= 0) return false;
  _stampConversationClock(db, {
    stableKey: key, sessionId, originInstanceId: originId, originSeq: seq, nowMs, deleted: true,
  });
  _bumpConversationVv(db, originId, seq);
  return true;
}

function _readConversationVv(db) {
  const vector = {};
  for (const row of db.prepare('SELECT origin_instance_id, max_seq FROM conversation_vv ORDER BY origin_instance_id ASC').all()) {
    vector[String(row.origin_instance_id)] = Number(row.max_seq) || 0;
  }
  return vector;
}

// The tombstone half of a purge: a purged key must keep an addressable clock row (deleted=1)
// under THIS host's origin so peers learn to delete it. Local seqs, local vv bump, one row per key.
function stampConversationTombstonesV2(db, { sessionId, stableKeys = [], nowMs = Date.now() } = {}) {
  const keys = [...new Set((Array.isArray(stableKeys) ? stableKeys : []).map((k) => String(k)).filter(Boolean))];
  if (!keys.length) return 0;
  const localId = localConversationInstanceId(db);
  // No identity, no stamping (the same rule the ingest path applies — lib/conversation-store-v2.js
  // skips `!origin`): a row at origin '' is unaddressable AND permanently so, because nothing ever
  // revisits a key that already has a clock row. Spend no seq, write no row, say so.
  if (!localId) return 0;
  let start = 1;
  db.transaction(() => {
    start = _takeLocalSeqs(db, keys.length);
    keys.forEach((stableKey, index) => {
      _stampConversationClock(db, {
        stableKey, sessionId, originInstanceId: localId, originSeq: start + index, nowMs, deleted: true,
      });
    });
    _bumpConversationVv(db, localId, start + keys.length - 1);
  })();
  return keys.length;
}

/**
 * Stamp the per-origin clock for every live/tombstoned key ONE firehose batch
 * changed, inside the caller's own transaction. This is the batch entry point of the stamping rules this
 * module already owns — the store's writer calls it once, after its item/placement/custody mutation and
 * before it commits, so the clock is atomic with the outbox.
 *
 * The ordinary writer stamps THIS host's origin with fresh local seqs; the receiver path
 * (`replication = { origin, originSeqByKey }`) keeps the SENDER's origin/seq instead, so a re-served row
 * stays addressable in its origin's stream and this node never re-authors it (no echo). A replication
 * batch's key with no incoming seq is a local divergence this node already owns, so it is left to its own
 * writer rather than re-authored under a fabricated origin.
 *
 * @returns {number} how many keys were stamped (0 when nothing changed, or when no origin was readable).
 */
function stampConversationBatchClock(db, { changed, replication = null, nowMs = Date.now() } = {}) {
  if (!changed || typeof changed.get !== 'function' || !Number.isSafeInteger(changed.size) || changed.size === 0) {
    return 0;
  }
  const rep = replication && typeof replication === 'object' ? replication : null;
  const originSeqByKey = rep && rep.originSeqByKey && typeof rep.originSeqByKey === 'object'
    ? rep.originSeqByKey : null;
  const keys = [...changed.keys()];
  const localId = localConversationInstanceId(db);
  const localStart = rep ? 0 : _takeLocalSeqs(db, keys.length);
  const ceiling = new Map(); // origin -> highest seq stamped by this batch
  let stamped = 0;
  keys.forEach((stableKey, index) => {
    const change = changed.get(stableKey);
    const incoming = originSeqByKey ? Number(originSeqByKey[stableKey]) : NaN;
    const replicated = !!rep && Number.isSafeInteger(incoming) && incoming > 0;
    if (rep && !replicated) return;
    const origin = replicated ? String(rep.origin || '') : localId;
    const seq = replicated ? incoming : localStart + index;
    if (!origin || !(seq > 0)) return;
    _stampConversationClock(db, {
      stableKey, sessionId: change.sessionId, originInstanceId: origin,
      originSeq: seq, nowMs, deleted: change.kind === 'deleted',
    });
    stamped += 1;
    ceiling.set(origin, Math.max(ceiling.get(origin) || 0, seq));
  });
  for (const [origin, seq] of ceiling) _bumpConversationVv(db, origin, seq);
  return stamped;
}

function conversationSeedState(db) {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(CONVERSATION_SEED_CURSOR_KEY);
    if (!row || row.value == null) return { done: false, afterItemId: 0 };
    const parsed = JSON.parse(String(row.value));
    return { done: parsed?.done === true, afterItemId: Number(parsed?.afterItemId) || 0 };
  } catch {
    return { done: false, afterItemId: 0 }; // expected: no cursor yet (or a bare fixture without `settings`)
  }
}

function _writeConversationSeedState(db, state) {
  db.prepare(`
    INSERT INTO settings(key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `).run(CONVERSATION_SEED_CURSOR_KEY, JSON.stringify(state));
}

// One bounded, resumable page of the one-time seed for items that predate the clock. Stamps a
// clock row at THIS host's origin (local seq) for every item that has none, writes NO outbox row
// (seeding is not a user-visible change), and advances the item_id cursor. Never boot
// work: the hub/member round drives it until done.
function seedConversationClockPage(db, { limit = CONVERSATION_SEED_PAGE_LIMIT } = {}) {
  if (!_tableExists(db, 'conversation_item_clock') || !_tableExists(db, 'conversation_text_items_v2')) {
    return { seeded: 0, done: true, afterItemId: 0 };
  }
  const budget = Math.max(1, Math.min(CONVERSATION_SEED_PAGE_LIMIT, Number(limit) || CONVERSATION_SEED_PAGE_LIMIT));
  const state = conversationSeedState(db);
  if (state.done) return { seeded: 0, done: true, afterItemId: state.afterItemId };
  const localId = localConversationInstanceId(db);
  // No readable identity ⇒ stamp NOTHING: not the rows, not the cursor. Seeding at origin '' would
  // take seqs and write clock rows for all N items, and the walk never revisits a key that already
  // has one — so a single premature page would make the whole store permanently unaddressable
  // (the live domain-split symptom: many items, zero clock rows, nothing on the feed). Returning
  // done:false without opening a transaction leaves the cursor untouched, so the very next call
  // after the identity becomes readable seeds the same items at the REAL origin.
  if (!localId) return { seeded: 0, done: false, afterItemId: state.afterItemId };
  const nowMs = Date.now();
  let seeded = 0;
  let afterItemId = state.afterItemId;
  db.transaction(() => {
    const rows = db.prepare(`
      SELECT i.item_id, i.stable_key, i.session_id
        FROM conversation_text_items_v2 i
        LEFT JOIN conversation_item_clock c ON c.stable_key = i.stable_key
       WHERE i.item_id > ? AND c.stable_key IS NULL
       ORDER BY i.item_id ASC
       LIMIT ?
    `).all(afterItemId, budget);
    if (rows.length) {
      const start = _takeLocalSeqs(db, rows.length);
      rows.forEach((row, index) => {
        _stampConversationClock(db, {
          stableKey: row.stable_key, sessionId: row.session_id,
          originInstanceId: localId, originSeq: start + index, nowMs, deleted: false,
        });
      });
      _bumpConversationVv(db, localId, start + rows.length - 1);
      seeded = rows.length;
      afterItemId = Number(rows[rows.length - 1].item_id);
    }
    // More work remains when this page was full or a later item still lacks a clock.
    const pending = db.prepare(`
      SELECT 1 AS hit FROM conversation_text_items_v2 i
        LEFT JOIN conversation_item_clock c ON c.stable_key = i.stable_key
       WHERE i.item_id > ? AND c.stable_key IS NULL LIMIT 1
    `).get(afterItemId);
    _writeConversationSeedState(db, { done: !pending, afterItemId });
  })();
  return { seeded, done: conversationSeedState(db).done, afterItemId };
}

module.exports = {
  CONVERSATION_SEED_PAGE_LIMIT,
  setConversationInstanceIdForTests,
  setConversationInstanceIdResolver,
  localConversationInstanceId,
  readConversationClockVector: _readConversationVv,
  bumpConversationVv: _bumpConversationVv,
  stampIncomingConversationClockV2,
  stampConversationTombstonesV2,
  stampConversationBatchClock,
  conversationSeedState,
  seedConversationClockPage,
  // Internal stamping primitives the conversation store's writer calls inside its own transaction.
  _takeLocalSeqs,
  _stampConversationClock,
  _bumpConversationVv,
};
