'use strict';

/*
 * The SOURCE
 * AUTHORITY admission door for the EXISTING conversation replica.
 *
 * THE TRUST BOUNDARY, STATED EXACTLY. This module adds NO crypto, NO key registry and NO new auth
 * model. It uses the administrative trust the conversation feed already has: the machine pool's
 * shared secret (or the env sync-peer token) authenticates POOL MEMBERSHIP, not a unique physical
 * host — the peer label itself is a header. What that buys is exactly this: a configured paired CTM
 * service may attest the stored source facts it serves (including facts it is relaying), and a
 * server-resolved authenticated principal (`req.ctmAuth`) is what turns that attestation into a
 * closed private context. It does NOT buy protection against a malicious authorized pool
 * administrator, and it makes no claim about which physical machine produced a row. Anything
 * stronger would need per-instance key enrollment, which is deliberately not added here.
 *
 * WHAT IS NOT AUTHORITY. A body's `sourceInstanceId`, its `origin_schema` flag, an entry's
 * `authority` string, its `origin` label, an actor label, a request header, or a raw provider/MCP
 * candidate JSON: none of them can CHOOSE the custody kind, and none of them can be promoted into
 * owner proof on their own. A custody context exists only when a trusted service attested it, and
 * the retained document is only ever ADMITTED — the proof itself is re-derived (and the seal minted)
 * here, in this process, for the exact item key/root/text.
 *
 * TWO DOORS.
 *   * `readEntryAuthority` is the FEED door: given one stored `authority_json` and the exact row it
 *     came from, it answers with the raw string to ship (or '') using the SHARED pure reader
 *     (`packages/shared/agent-memory-stored-authority.js`). Absent, malformed, oversized, wrong-key or
 *     wrong-root documents ship as unknown (''), never as a truncated or repaired copy.
 *   * `buildReplicaOriginBindings` is the APPLY door: given the page's entries, the closed private
 *     context and the negotiated `origin_schema`, it returns the sealed `originBindings` Map the
 *     canonical store's own write door (`lib/conversation-origin-custody.js`) re-validates. It runs
 *     on the owner worker, inside the caller's firehose transaction, and performs READ-ONLY indexed
 *     lookups — it never writes a row, never opens a file, and never invents a local core journal or
 *     a native filesystem binding for a remote row.
 *
 * AN UNUSABLE INCOMING AUTHORITY CLEARS A STALE SAME-TEXT PROOF. When an entry carries no admissible
 * authority (unsupported flag, missing, malformed, oversized, wrong key/root/text — or no positive
 * context at all), a proof that is currently stored on that row for EXACTLY this text is NOT
 * preserved merely because the import omitted authority: it is replaced by an honest `unknown`
 * envelope that KEEPS the actual retained binding, so a later batch can complete it. The envelope is
 * built from the stored document's own retained custody and sealed here; a changed text is left to
 * the canonical store's own clearing pass, which already drops a proof its row no longer supports.
 *
 * THE RECEIVING PRINCIPAL'S OWN RECEIPT. A positively admitted document whose proof is
 * PROVED is sealed with ONE extra flat field, `custody_peer_instance_id`, set to the peer instance id of
 * the CLOSED private context this process derived from its own server-resolved `req.ctmAuth`
 * (`normalizeReplicaCustodyContext` → `derivePairedServiceCustody`). It is the receiver's own statement
 * about who admitted the fact — the wire never carries it and it is never read from an entry field, an
 * item field or a stored document, so a relay cannot ship (or preserve) someone else's receipt: each hop
 * mints its own from its own authenticated principal. An honest `unknown` downgrade is sealed with an
 * EXPLICIT empty receipt, so clearing an invalid proof clears the peer it belonged to in the same write.
 */

const { isBoundedId, sealPromptOrigin } = require('@memda/shared/agent-memory-contract');
const { readStoredSourceAuthority } = require('@memda/shared/agent-memory-stored-authority');
const { AUTHORITY_MAX_CHARS } = require('@memda/shared/agent-memory-source-binding');
const {
  ITEMS_TABLE,
  AUTHORITY_COLUMN,
  PEER_COLUMN,
  conversationOriginCustodyColumnPresent,
  conversationOriginCustodyReceiptColumnPresent,
} = require('./migrations/v63-conversation-origin-custody');

// The negotiation literal. Only this exact value is a positive answer; absent, 0, '1', null
// or anything else means the peer did not negotiate custody.
const ORIGIN_SCHEMA_VERSION = 1;
// The ONE closed custody kind this transport may carry. A paired CTM service is the only thing the
// existing administrative trust can attest.
const PAIRED_SERVICE_KIND = 'paired-ctm-service';
// The two `req.ctmAuth.source` values the existing middleware sets for an authenticated pool member
// (lib/auth-context.js `resolveSyncPeerToken`). Nothing else is a paired service.
// The SET itself is owned by the
// dependency-free leaf lib/relay-peer-sources.js (which remote-command-context also reads), so this
// file names no source literal of its own and adds nothing to db.js's forward closure
// (tests/remote-status-peer-auth.test.js). The helper `relayPeerPrincipalKey`/`isRelayPeer` is
// deliberately NOT used here: this door is narrower in scope ('sync', not 'peer-control') and stricter
// in identity (a BOUNDED peerInstanceId, no token-hash fallback), and
// tests-integration/helpers/conversation-replica-custody-contracts.js pins those exact semantics.
const { RELAY_PEER_SOURCES: TRUSTED_PEER_SOURCES } = require('./relay-peer-sources');
// The one scope the existing sync rule rows require. Absent scope is not a paired service.
const SYNC_SCOPE = 'sync';
// The closed unknown reason for "this import carried no authority".
const ORIGIN_ABSENT_REASON = 'origin_absent';

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** `req.ctmAuth.scopes` is a real `Set` in the middleware; a test may hand an array. Accept both. */
function _hasScope(scopes, wanted) {
  if (scopes instanceof Set) return scopes.has(wanted);
  if (Array.isArray(scopes)) return scopes.some((scope) => scope === wanted);
  return false;
}

function _peerInstanceId(auth) {
  const direct = typeof auth.peerInstanceId === 'string' ? auth.peerInstanceId : '';
  if (direct) return direct;
  return typeof auth.peer_instance_id === 'string' ? auth.peer_instance_id : '';
}

/**
 * The closed private custody context for ONE server-resolved principal, or null.
 *
 * POSITIVE requires ALL of: `authenticated === true`, a `source` in the two paired-service values the
 * middleware actually sets, the `sync` scope, and a non-empty BOUNDED peer identity. Every one of
 * those is read from the SERVER's own auth object — a body, a context object, an actor label or a
 * header can never choose them (there is no parameter here that could).
 *
 * @param {object|null} auth the ACTUAL `req.ctmAuth`
 * @returns {{kind:string, peer_instance_id:string}|null} frozen closed context, or null
 */
function derivePairedServiceCustody(auth) {
  if (!_isPlainObject(auth)) return null;
  if (auth.authenticated !== true) return null;
  const source = typeof auth.source === 'string' ? auth.source : '';
  if (!TRUSTED_PEER_SOURCES.has(source)) return null;
  if (!_hasScope(auth.scopes, SYNC_SCOPE)) return null;
  const peerInstanceId = _peerInstanceId(auth);
  if (!isBoundedId(peerInstanceId)) return null;
  return Object.freeze({ kind: PAIRED_SERVICE_KIND, peer_instance_id: peerInstanceId });
}

/**
 * Re-validate a context that crossed the DB-owner IPC, so the owner half never trusts the SHAPE of
 * what it was handed: the object must have exactly the two closed fields, the literal kind, and a
 * bounded peer id. A fabricated `{kind:'owner'}`-style object is refused here even if a future
 * caller tried to pass one.
 */
function normalizeReplicaCustodyContext(context) {
  if (!_isPlainObject(context)) return null;
  const keys = Reflect.ownKeys(context).filter((key) => typeof key === 'string').sort();
  if (keys.length !== 2 || keys[0] !== 'kind' || keys[1] !== 'peer_instance_id') return null;
  if (context.kind !== PAIRED_SERVICE_KIND) return null;
  if (!isBoundedId(context.peer_instance_id)) return null;
  return Object.freeze({ kind: PAIRED_SERVICE_KIND, peer_instance_id: context.peer_instance_id });
}

/** The negotiated flag: ONLY the literal number 1 is positive. Nothing is coerced or string-matched. */
function normalizeOriginSchema(value) {
  return value === ORIGIN_SCHEMA_VERSION ? ORIGIN_SCHEMA_VERSION : 0;
}

/**
 * The FEED door: the exact stored authority string to ship for ONE row, or '' (unknown).
 *
 * The SHARED reader re-derives everything from the row's own identity — its stable key, its exact
 * text and its CTM root — so an oversized (checked BEFORE any parse), malformed, mis-keyed,
 * wrong-root or non-canonical document ships as unknown rather than as a repaired copy. The string is
 * NEVER truncated to fit: a document over the shared bound is unknown, not a shortened proof.
 *
 * @param {unknown} rawJson the stored `authority_json`
 * @param {{stableKey?:string, sessionId?:string, text?:string}} row the ACTUAL row identity
 * @returns {string} the exact stored string, or ''
 */
function readEntryAuthority(rawJson, row = {}) {
  return _admissibleEnvelope(rawJson, row) === null ? '' : rawJson;
}

/**
 * The validated envelope of one INCOMING authority string for exactly this row key/text/root, or null.
 * The row it is checked against is the RECEIVER's own normalized item (its stable key, its exact text and
 * the CTM root the entry claims), so a document that does not bind exactly this item is refused rather
 * than stored. Never mints a seal: the envelope is advisory data until `buildReplicaOriginBindings`
 * seals it together with the receiving principal's receipt.
 */
function _admissibleEnvelope(rawJson, row = {}) {
  const exact = _isPlainObject(row) ? row : {};
  if (typeof rawJson !== 'string' || rawJson.length === 0 || rawJson.length > AUTHORITY_MAX_CHARS) return null;
  if (!isBoundedId(exact.stableKey) || !isBoundedId(exact.sessionId)) return null;
  if (typeof exact.text !== 'string') return null;
  return readStoredSourceAuthority(rawJson, {
    stable_key: exact.stableKey,
    text: exact.text,
    ctm_session_id: exact.sessionId,
  });
}

/**
 * Seal one replica binding: the document plus the RECEIVING principal's receipt. The peer is only ever
 * the caller's closed context value — an unproved document, an absent context or an unbounded id seals
 * an explicit '' (local/unattested), never a value read from the entry, the item or the document.
 */
function _sealReplicaBinding(stableKey, rawJson, peerInstanceId) {
  return sealPromptOrigin({
    stable_key: stableKey,
    authority_json: rawJson,
    custody_peer_instance_id: isBoundedId(peerInstanceId) ? peerInstanceId : '',
  });
}

/**
 * The honest `unknown` envelope for a row whose current custody was a PROVED document for exactly
 * this item: same retained binding, `origin_absent` reason, no revision. Canonical by construction
 * (the shared reader's closed key order), so the shared reader accepts it back verbatim.
 */
function _unknownEnvelopeJson(binding) {
  return JSON.stringify({
    version: ORIGIN_SCHEMA_VERSION,
    state: 'unknown',
    reason: ORIGIN_ABSENT_REASON,
    origin: null,
    binding,
    binding_revision: null,
  });
}

/**
 * The APPLY door: the sealed `originBindings` Map for one page of replica entries.
 *
 * @param {object} db the canonical store's own handle (read-only use)
 * @param {{entries?:Array<object>, context?:object|null, originSchema?:number}} page
 *        `entries` are the page's normalized live entries (`{stableKey, sessionId, item, authority}`)
 * @returns {{supported:boolean, bindings:Map<string,object>|null, admitted:number, cleared:number}}
 *          `supported:false` means this store has no custody column, so it can carry no authority.
 */
function buildReplicaOriginBindings(db, page = {}) {
  const report = { supported: false, bindings: null, admitted: 0, cleared: 0 };
  if (!db || typeof db.prepare !== 'function') return report;
  if (!conversationOriginCustodyColumnPresent(db)) return report;
  report.supported = true;
  const entries = Array.isArray(page.entries) ? page.entries : [];
  const custody = normalizeReplicaCustodyContext(page.context);
  const originSchema = normalizeOriginSchema(page.originSchema);
  const bindings = new Map();
  if (entries.length === 0) {
    report.bindings = bindings;
    return report;
  }
  // The row's OWN stored document and receipt decide whether an authority-less import still has something
  // to clear. The receipt column is probed (a half-v63 handle reads ''), never assumed.
  const hasReceipt = conversationOriginCustodyReceiptColumnPresent(db);
  const selectRow = db.prepare(
    `SELECT stable_key, session_id, text, ${AUTHORITY_COLUMN} AS authority_json,`
    + ` ${hasReceipt ? PEER_COLUMN : "''"} AS authority_peer_instance_id`
    + ` FROM ${ITEMS_TABLE} WHERE stable_key = ?`,
  );
  for (const entry of entries) {
    const item = _isPlainObject(entry) ? entry.item : null;
    const stableKey = _isPlainObject(entry) ? entry.stableKey : '';
    const sessionId = _isPlainObject(item) ? item.sessionId : '';
    if (!isBoundedId(stableKey) || !isBoundedId(sessionId) || typeof item.text !== 'string') continue;
    let sealed = null;
    // Positive custody requires BOTH the server-derived context and the negotiated literal. The receipt
    // is the RECEIVER's own principal id — never read from an entry field, an item field or the document.
    if (custody && originSchema === ORIGIN_SCHEMA_VERSION) {
      const envelope = _admissibleEnvelope(entry.authority, { stableKey, sessionId, text: item.text });
      if (envelope) {
        sealed = _sealReplicaBinding(
          stableKey,
          entry.authority,
          envelope.state === 'proved' ? custody.peer_instance_id : '',
        );
        report.admitted += 1;
      }
    }
    if (!sealed) {
      // No admissible incoming authority: do not preserve a stale proof for a byte-identical text.
      // Only a PROVED document is rewritten (to `unknown`); an already-unknown envelope is left
      // alone, so replaying an authority-less page is a true zero-write. The downgrade carries an
      // EXPLICIT empty receipt: a cleared proof never keeps the peer it was admitted for.
      let row = null;
      try { row = selectRow.get(stableKey) || null; } catch { row = null; }
      if (row && row.text === item.text
          && typeof row.authority_json === 'string' && row.authority_json !== '') {
        const current = readStoredSourceAuthority(row.authority_json, {
          stable_key: stableKey,
          text: item.text,
          ctm_session_id: sessionId,
        });
        const stalePeer = typeof row.authority_peer_instance_id === 'string' ? row.authority_peer_instance_id : '';
        if (current && (current.state === 'proved' || stalePeer !== '')) {
          sealed = _sealReplicaBinding(stableKey, _unknownEnvelopeJson(current.binding), '');
          report.cleared += 1;
        }
      }
    }
    if (sealed) bindings.set(stableKey, sealed);
  }
  report.bindings = bindings;
  return report;
}

module.exports = {
  ORIGIN_SCHEMA_VERSION,
  PAIRED_SERVICE_KIND,
  ORIGIN_ABSENT_REASON,
  TRUSTED_PEER_SOURCES,
  derivePairedServiceCustody,
  normalizeReplicaCustodyContext,
  normalizeOriginSchema,
  readEntryAuthority,
  buildReplicaOriginBindings,
};
