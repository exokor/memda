'use strict';

// Single source of truth for CTM's DB-side view of the "permission intent"
// identity used by db.js's CAS comparator (_permissionIntentMismatch).
//
// The
// `expected` intent object that flows through a permission reply is a WIRE
// object. Its authority is `packages/shared/permission-intent.js`'s EXPECTED_FIELDS
// (repo root, required by packages/agent/coding/permission-service.js — a SEPARATE OS
// process from CTM, NOT modified by this module):
//
//   intentHash, revision, permissionContextId, ctmSessionId,
//   memdaSessionId (capital E), turnId, toolCallId, actionHash, planHash
//
// `resolveMemdaPermissionV2` (lib/memda-permission-reply.js) passes the SAME
// `expected` object both to db.claimMemdaPermissionResolution(...) (CTM's DB
// comparator, below) AND, unchanged, in the HTTP body POSTed to
// /api/memda/permissions/:id/reply, where Memda's
// comparePermissionIntentExpected() reads it against the wire field names.
// One object must satisfy BOTH comparators. That means CTM's DB-column key
// names (`memdaSessionId`, `intentRevision`) can never become the wire shape
// — the wire shape is fixed by the OTHER process's contract — so the
// translation has to happen at CTM's DB boundary instead:
// normalizeExpectedIntent() aliases the wire keys onto the DB-canonical keys
// PERMISSION_INTENT_COLUMNS actually compares against, for db.js's comparator
// only. Nothing downstream of that boundary (the HTTP body to Memda) is
// touched — expectedPermissionFromRow/buildWireExpectedFromRow keep emitting
// the wire shape.
//
// The bug this fixes: only `revision`->`intentRevision` was aliased; the
// browser and the server re-drive serializer both emit `memdaSessionId`
// (matching the wire contract correctly), but db.js's comparator only knew
// `memdaSessionId`, so every claim with a non-empty memda_session_id returned
// permission_intent_mismatch. This module's normalizeExpectedIntent is the
// fix; the wire producers were correct all along and must not change.

const PERMISSION_INTENT_COLUMNS = Object.freeze({
  permissionContextId: 'permission_context_id',
  ctmSessionId: 'session_id',
  memdaSessionId: 'memda_session_id',
  turnId: 'turn_id', // comparator: matches turn_id OR provider_turn_id, see db.js
  // toolCallId is deliberately absent: it is a live provider identifier and is
  // never persisted. Memda still validates the wire value against its active
  // in-memory turn before accepting a reply.
  actionHash: 'action_hash',
  planHash: 'plan_hash',
  intentHash: 'intent_hash',
  intentRevision: 'intent_revision',
});

// Every wire key (packages/shared/permission-intent.js EXPECTED_FIELDS) mapped to the
// DB-canonical key it means. `intentHash`/`permissionContextId`/`ctmSessionId`/
// `turnId`/`toolCallId`/`actionHash`/`planHash`/`memdaSessionId` are already spelled
// the same on both sides and are intentionally omitted here — PERMISSION_INTENT_ALIASES
// only needs to carry the one that differs.
const PERMISSION_INTENT_ALIASES = Object.freeze({
  revision: 'intentRevision',
});

// Default ON in source (never plist/.env). This is NOT a one-release
// migration shim — the wire shape (memdaSessionId/revision) and the DB shape
// (memdaSessionId/intentRevision) are two permanently different, independently
// owned schemas (Memda's packages/shared/permission-intent.js vs. CTM's
// PERMISSION_INTENT_COLUMNS), so this alias step is permanent, load-bearing
// translation at CTM's DB boundary. Turning it OFF (CTM_PERMISSION_INTENT_ALIASES=0)
// breaks EVERY permission claim that carries a revision —
// it exists only as an emergency rollback switch, never a steady-state
// deployment choice.
const ALIASES_ON = process.env.CTM_PERMISSION_INTENT_ALIASES !== '0';

// Normalizes a wire-shaped `expected` intent object into the DB-canonical
// shape db.js's comparator (_permissionIntentMismatch) actually compares
// against: applies PERMISSION_INTENT_ALIASES (when the flag is on) onto their
// canonical PERMISSION_INTENT_COLUMNS key, then drops any key that isn't a
// recognized canonical key. A canonical key already present on `expected`
// always wins over an alias for the same canonical target (canonical values
// are never overwritten by an alias).
function normalizeExpectedIntent(expected = {}) {
  const source = expected && typeof expected === 'object' ? expected : {};
  const canonicalKeys = new Set(Object.keys(PERMISSION_INTENT_COLUMNS));
  const normalized = {};
  for (const key of canonicalKeys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) normalized[key] = source[key];
  }
  if (ALIASES_ON) {
    for (const [aliasKey, canonicalKey] of Object.entries(PERMISSION_INTENT_ALIASES)) {
      if (!Object.prototype.hasOwnProperty.call(source, aliasKey)) continue;
      if (Object.prototype.hasOwnProperty.call(normalized, canonicalKey)) continue;
      normalized[canonicalKey] = source[aliasKey];
    }
  }
  return normalized;
}

// Builds the DB-canonical `expected` intent object straight from an
// approval_decisions row, using the exact PERMISSION_INTENT_COLUMNS key set,
// normalized the same way the pre-existing inline literal in db.js did
// (intentRevision as Number, everything else as String). This is the shape
// db.js's own comparator wants when the caller supplied no `expected` at all
// — it is NOT the wire shape and must never be sent to Memda.
function buildExpectedFromRow(row = {}) {
  const source = row && typeof row === 'object' ? row : {};
  const built = {};
  for (const [field, column] of Object.entries(PERMISSION_INTENT_COLUMNS)) {
    built[field] = field === 'intentRevision' ? Number(source[column]) || 0 : String(source[column] ?? '');
  }
  return built;
}

// Builds the WIRE `expected` intent object (packages/shared/permission-intent.js
// EXPECTED_FIELDS key names) straight from an approval_decisions row. This is
// what the server re-drive serializer sends both to db.js's comparator (which
// normalizes it via normalizeExpectedIntent above) and, unchanged, in the HTTP
// body to Memda's /api/memda/permissions/:id/reply, where
// comparePermissionIntentExpected() reads it against the SAME wire names.
// Live-only hashes retain their original wire bytes; persisted hashes are privacy digests.
function buildWireExpectedFromRow(row = {}) {
  const source = row && typeof row === 'object' ? row : {};
  return {
    intentHash: String(source.wire_hashes?.intentHash || source.intent_hash || ''),
    revision: Number(source.intent_revision) || 0,
    permissionContextId: String(source.permission_context_id || ''),
    ctmSessionId: String(source.session_id || ''),
    memdaSessionId: String(source.memda_session_id || ''),
    turnId: String(source.turn_id || ''),
    toolCallId: String(source.tool_call_id || ''),
    actionHash: String(source.wire_hashes?.actionHash || source.action_hash || ''),
    planHash: String(source.wire_hashes?.planHash || source.plan_hash || ''),
  };
}

module.exports = {
  PERMISSION_INTENT_COLUMNS,
  PERMISSION_INTENT_ALIASES,
  normalizeExpectedIntent,
  buildExpectedFromRow,
  buildWireExpectedFromRow,
};
