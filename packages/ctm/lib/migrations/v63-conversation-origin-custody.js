'use strict';

// v63 (persistence substep, packages/agent): the
// canonical SOURCE CUSTODY column + index on the conversation item table.
//
// WHY. `conversation_text_items_v2` stores a canonical row's text, kind, provenance and position, but
// nothing about WHERE those bytes came from, so no later reader can tell whether a row ever carried a
// source-authority envelope. Migration 63 adds exactly one column — `authority_json`, the canonical
// serialization of the shared pure binder's `BoundSourceAuthority` — plus the non-unique expression
// index the later bounded window reader (`lib/conversation-origin-custody.js`
// `readConversationOriginWindow`) scans instead of the whole session.
//
// EMPTY MEANS UNKNOWN. The column defaults to the EMPTY STRING, never to an owner/application claim:
// upgrading a legacy row does NOT backfill authority ("legacy/adopted/unproved generations
// do not acquire owner authority merely by upgrading"). Every reader must treat '' and any malformed
// value as `unknown`, and no reader may derive an actor from a row's provenance, provider or position.
//
// THE RETAINED PEER RECEIPT. `authority_peer_instance_id` is the SECOND additive column of
// this same, still-unlanded migration: a BOUNDED instance id recording that the authority document on
// this row was admitted from a paired CTM service whose principal the RECEIVING process itself resolved
// (`lib/conversation-replica-custody.js#derivePairedServiceCustody`) — i.e. that this row's proof has a
// remote issuer this store never held a local journal for. '' means LOCAL/unattested (the historical
// behaviour) and is never a remote grant. It is not issuer authentication and is never shipped as one:
// each relay derives its OWN receiver-side receipt from its authenticated service principal. Like the
// authority column it defaults to '', no reader may backfill it, and no reader may infer it from a
// missing local journal or read it from a wire/document field.
//
// GUARDED EXPRESSIONS. Every `json_extract` reads through
// `CASE WHEN json_valid(authority_json) THEN authority_json ELSE '{}' END`, so a malformed legacy row
// yields NULL instead of raising: SQLite aborts the whole statement (and the whole CREATE INDEX) on
// malformed JSON, which would turn one bad row into a schema/query crash. The guard is part of the
// index expression too, so the planner matches the reader's own predicate text byte-for-byte.
//
// NON-UNIQUE ON PURPOSE. Two rows may legitimately carry the same custody prefix (the index is a
// lookup accelerator, not a constraint): the source-scope reader keeps duplicate bindings visible as
// the conflict they are, and a uniqueness constraint here would REJECT a candidate row instead.
//
// ONE DDL OWNER, TWO CALLERS (the v61 firehose precedent): migration 63 for a database walking the
// ladder, and `lib/conversation-store-v2.js`'s `ensureConversationStoreV2` for a bare in-memory store,
// which reach the SAME `ensureConversationOriginCustodySchema`. A fresh store, a migrated database and
// an ensure-only caller therefore converge on one schema, and the DDL text exists exactly once.
//
// Idempotent by construction: each ADD COLUMN is guarded by a PRAGMA column probe and the index is
// `CREATE INDEX IF NOT EXISTS`, so a re-run of the ladder body (a restored snapshot, a partially
// upgraded file, or a database that already took this step) writes nothing. Both columns are added by
// the SAME ensure, so a handle that took this step before the receipt column existed converges on the
// next ensure call instead of carrying a half-v63 schema.

const ITEMS_TABLE = 'conversation_text_items_v2';
const AUTHORITY_COLUMN = 'authority_json';
// The retained paired-service receipt. A bounded id or ''; never chosen by a caller.
const PEER_COLUMN = 'authority_peer_instance_id';
const ORIGIN_WINDOW_INDEX = `${ITEMS_TABLE}_origin_window`;

// The one guard every custody expression must use (see the header). Exported so the reader builds its
// predicate from THIS text rather than a hand-copied near-miss, which the planner would not match.
const GUARDED_AUTHORITY_JSON = `CASE WHEN json_valid(${AUTHORITY_COLUMN}) THEN ${AUTHORITY_COLUMN} ELSE '{}' END`;

function _bindingExpr(field) {
  return `json_extract(${GUARDED_AUTHORITY_JSON}, '$.binding.${field}')`;
}

// The bound custody fields the window reader searches on, in the index's own column order. The first
// four are the exact identity prefix (root session, provider lifetime, source id, source fingerprint);
// `position_start` carries the half-open source-position range.
const ORIGIN_CUSTODY_EXPR = Object.freeze({
  providerSessionId: _bindingExpr('provider_session_id'),
  sourceId: _bindingExpr('source_id'),
  sourceFingerprint: _bindingExpr('source_fingerprint'),
  positionStart: _bindingExpr('position_start'),
});

// The remaining bound custody fields a reader needs but the index does not lead with.
const ORIGIN_CUSTODY_FIELD_EXPR = Object.freeze({
  positionEnd: _bindingExpr('position_end'),
  windowEnd: _bindingExpr('window_end'),
  stableKey: _bindingExpr('stable_key'),
  sourceRevision: _bindingExpr('source_revision'),
  ctmSessionId: _bindingExpr('ctm_session_id'),
  positionUnit: _bindingExpr('position_unit'),
});

const ORIGIN_WINDOW_INDEX_DDL = `
    CREATE INDEX IF NOT EXISTS ${ORIGIN_WINDOW_INDEX}
      ON ${ITEMS_TABLE}(
        session_id,
        ${ORIGIN_CUSTODY_EXPR.providerSessionId},
        ${ORIGIN_CUSTODY_EXPR.sourceId},
        ${ORIGIN_CUSTODY_EXPR.sourceFingerprint},
        ${ORIGIN_CUSTODY_EXPR.positionStart}
      );
`;

function _hasTable(db, table) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  } catch {
    return false;
  }
}

function _hasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
  } catch {
    return false;
  }
}

/**
 * The idempotent schema ensure for canonical source custody. Returns true when the custody column and
 * index exist after the call, false when this handle has no conversation item table yet — in which
 * case the store's own `CREATE TABLE` (which declares the column) owns creating it, and there is
 * nothing to index.
 */
function ensureConversationOriginCustodySchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('conversation origin custody schema requires a database handle');
  }
  if (!_hasTable(db, ITEMS_TABLE)) return false;
  if (!_hasColumn(db, ITEMS_TABLE, AUTHORITY_COLUMN)) {
    db.exec(`ALTER TABLE ${ITEMS_TABLE} ADD COLUMN ${AUTHORITY_COLUMN} TEXT NOT NULL DEFAULT ''`);
  }
  if (!_hasColumn(db, ITEMS_TABLE, PEER_COLUMN)) {
    db.exec(`ALTER TABLE ${ITEMS_TABLE} ADD COLUMN ${PEER_COLUMN} TEXT NOT NULL DEFAULT ''`);
  }
  db.exec(ORIGIN_WINDOW_INDEX_DDL);
  return true;
}

/** True when this handle carries the custody column — the "does this schema speak custody?" probe. */
function conversationOriginCustodyColumnPresent(db) {
  if (!db || typeof db.prepare !== 'function') return false;
  if (!_hasTable(db, ITEMS_TABLE)) return false;
  return _hasColumn(db, ITEMS_TABLE, AUTHORITY_COLUMN);
}

/**
 * True when this handle carries the retained-peer receipt column. A separate probe because the two
 * columns arrived at different points of the same unlanded migration: a reader that finds the authority
 * column but not this one is on a half-v63 handle, must read the receipt as '' (unknown), must never
 * invent a peer, and must not let the missing column fail the whole read.
 */
function conversationOriginCustodyReceiptColumnPresent(db) {
  if (!db || typeof db.prepare !== 'function') return false;
  if (!_hasTable(db, ITEMS_TABLE)) return false;
  return _hasColumn(db, ITEMS_TABLE, PEER_COLUMN);
}

// The stamped version is the caller's: main already registered v62 for queue-session-origin, so the
// integrated ladder runs custody at 64. The module keeps its original name/path for existing importers.
function migrateToV63({ getDb, setSchemaVersion, log = console, nextVersion = 64 } = {}) {
  if (typeof getDb !== 'function' || typeof setSchemaVersion !== 'function') {
    throw new TypeError('migration dependencies are required');
  }
  ensureConversationOriginCustodySchema(getDb());
  setSchemaVersion(nextVersion);
  log.log(`[db] Schema migrated to v${nextVersion} (conversation origin custody: ${ITEMS_TABLE}.${AUTHORITY_COLUMN} + ${ORIGIN_WINDOW_INDEX})`);
}

module.exports = {
  migrateToV63,
  ensureConversationOriginCustodySchema,
  conversationOriginCustodyColumnPresent,
  conversationOriginCustodyReceiptColumnPresent,
  ITEMS_TABLE,
  AUTHORITY_COLUMN,
  PEER_COLUMN,
  ORIGIN_WINDOW_INDEX,
  ORIGIN_WINDOW_INDEX_DDL,
  GUARDED_AUTHORITY_JSON,
  ORIGIN_CUSTODY_EXPR,
  ORIGIN_CUSTODY_FIELD_EXPR,
};
