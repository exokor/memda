'use strict';

/*
 * TRUSTED PROJECTION CUSTODY — the one door that lets canonical SOURCE CUSTODY reach
 * `conversation_projection_v2`, plus the process-local seal that proves a binding map was built by the
 * trusted page adapter and not by a caller's JSON.
 *
 * WHY A SECOND SEAL. `packages/shared/agent-memory-contract.js`'s seal marks a JOURNAL ORIGIN FACT; it answers
 * "was this origin produced here?". This seal answers a different question — "was this projection
 * binding split out of a page this process actually received from its configured CTM client?" — and
 * the two must never be interchangeable. Membership is a module-local WeakSet, so a spread, a
 * JSON round-trip, a `structuredClone` or a hand-written wire object cannot reproduce it.
 * This is internal JS protection against serialized producer claims, NOT cryptography.
 *
 * WHAT IS *NOT* AUTHENTICATION. Nothing on the wire is. `page.authority === 'ctm'`, an item's
 * `actor`/`role`/`source`/`provider`/`origin` label, a provenance string and a matching text hash are
 * all just bytes. The trust is the CALLSITE: the private configured-client fetch in
 * `memory/conversation-subscriber.js` feeding the closed owner operation in
 * `loops/brain-custom-writes.js`. `page.origin_schema` (only the literal integer 1) tells that
 * operation merely HOW to read the `authority` strings it carries — 1 means "this store had the
 * custody column when the page was built", anything else means "unknown". Authenticated cross-host
 * source custody is a separate concern; nothing here proves or replaces it.
 *
 * NOT A MODEL DOOR. `applyConversationFeedPage` / `applyConversationSnapshotPage` are private owner
 * operations reached only through the single brain writer — they are not an MCP tool, an RPC or a
 * candidate API, so no model tool argument, request body or caller JSON can reach this helper. There is
 * no new daemon and no new transport here: `splitTrustedProjectionPage` runs in the process that
 * executes the owner operation, which is why a map it seals is genuine and a map reconstructed from a
 * serialized message is not.
 *
 * THE SPLIT. `splitTrustedProjectionPage(items, {originSchema})` is the ONLY place `authority` is
 * removed from an item body. Every other key stays exactly where it was, so an arbitrary unknown
 * field still reaches `admitDurableText` and is still REJECTED — this helper narrows nothing else.
 *
 * NEVER MINTS PROOF. A reader (`readSealedProjectionBinding`) re-validates the stored document against
 * the exact row it claims and returns the shared validated envelope (`proved` OR `unknown`); it never
 * turns an unknown into a proof. Callers must test `state === 'proved'` (and the actor) themselves.
 */

const { isBoundedId } = require('@memda/shared/agent-memory-contract');
const {
  AUTHORITY_MAX_CHARS,
  validateStoredSourceAuthority,
} = require('@memda/shared/agent-memory-source-binding');

// The shared binder's own authority envelope bound. Checked BEFORE any parser sees the bytes, and the
// raw string is never truncated: an oversized value is unknown, never a shortened claim.
const PROJECTION_CUSTODY_MAX_CHARS = AUTHORITY_MAX_CHARS;
// The shared binder's batch bound. A page claiming more bindings than one ingestion window could ever
// have produced is refused AS A WHOLE — never "the first 500".
const MAX_PROJECTION_BINDINGS = 500;
// The honest-unknown STORED custody, and EXACTLY the value the memda v109 DDL declares as
// `authority_json DEFAULT '{}'` (brain/agent-memory-integrity-schema.js). Keeping the cleared value
// byte-identical to the column default is what makes "never had a proof" and "lost its proof" the same
// single honest state; it is deliberately NOT a parseable authority document (the shared reader's closed
// key set refuses it), so no consumer can mistake it for one.
const UNKNOWN_AUTHORITY = '{}';
// Only this literal opens the door. `'1'`, `true`, `0` and a missing field are all unknown.
const TRUSTED_ORIGIN_SCHEMA = 1;

// The process-local mark. Non-enumerable and non-configurable, so it is neither serialized nor
// forgeable, and `Object.freeze` below means a sealed entry cannot be rewritten across an `await`
// once `isSealedProjectionCustody` has reported true.
const PROJECTION_SEAL = Symbol('memda.projection-custody-seal');
const sealedProjectionBindings = new WeakSet();

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPosition(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Seal ONE projection binding: a flat two-string record marked in this module's WeakSet. The caller is
 * the trusted page adapter (or this module's own `splitTrustedProjectionPage`); nothing else may mint
 * one, and a copy of a sealed entry is not sealed.
 */
function sealProjectionCustody(stableKey, authorityJson) {
  if (!isBoundedId(stableKey)) throw new TypeError('projection custody requires a bounded stable key');
  if (typeof authorityJson !== 'string' || authorityJson.length > PROJECTION_CUSTODY_MAX_CHARS) {
    throw new TypeError('projection custody requires a bounded authority string');
  }
  const entry = { stable_key: stableKey, authority_json: authorityJson };
  Object.defineProperty(entry, PROJECTION_SEAL, {
    value: true, enumerable: false, writable: false, configurable: false,
  });
  sealedProjectionBindings.add(entry);
  return Object.freeze(entry);
}

function isSealedProjectionCustody(value) {
  return value !== null && typeof value === 'object' && sealedProjectionBindings.has(value);
}

// The exact closed wire shape of a sealed entry, read as DATA: the seal is a SYMBOL property, so the
// string-key set is what a shape check may look at, and the seal itself is verified by membership
// above — never by a property value a producer could write.
function _sealedFields(entry) {
  if (!isSealedProjectionCustody(entry)) return null;
  const keys = Reflect.ownKeys(entry).filter((key) => typeof key === 'string');
  if (keys.length !== 2 || keys[0] !== 'stable_key' || keys[1] !== 'authority_json') return null;
  if (typeof entry.stable_key !== 'string' || typeof entry.authority_json !== 'string') return null;
  return { stableKey: entry.stable_key, authorityJson: entry.authority_json };
}

// The retained custody the document itself carries. Its positions are the ONLY positions the door is
// allowed to use (a caller-supplied position would be a second authority); every other field is
// re-derived and re-checked by the shared validator afterwards. Length is checked BEFORE the parse.
function retainedProjectionCustody(rawJson) {
  if (typeof rawJson !== 'string' || rawJson.length === 0 || rawJson.length > PROJECTION_CUSTODY_MAX_CHARS) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const binding = isPlainObject(parsed.binding) ? parsed.binding : null;
  if (binding === null) return null;
  if (!isPosition(binding.position_start) || !isPosition(binding.position_end)) return null;
  return binding;
}

/**
 * Validate ONE raw stored custody STRING against the exact row view it claims, through the SHARED
 * validator (the one binder rule set; there is no second copy here). Returns the shared validated
 * envelope with the exact retained string, or null. The document is parsed at most once per call.
 *
 * The row view supplies the values the CALLER really knows — the stable key, the exact text and the CTM
 * root — plus the kind/provenance the owner-retention rule needs. Positions, provider lifetime, source
 * identity and window end come from the document's own RETAINED custody (internal custody, never a
 * caller hint), and the shared validator recomputes the binding revision over all of it.
 */
function _validateAuthorityString(rawJson, view) {
  if (!isPlainObject(view)) return null;
  const binding = retainedProjectionCustody(rawJson);
  if (binding === null) return null;
  if (typeof view.text !== 'string') return null;
  const authority = validateStoredSourceAuthority(rawJson, {
    stable_key: view.stableKey,
    text: view.text,
    source_position_start: binding.position_start,
    source_position_end: binding.position_end,
  }, {
    ctm_session_id: view.sessionId,
    provider_session_id: binding.provider_session_id,
    source_id: binding.source_id,
    source_fingerprint: binding.source_fingerprint,
    position_unit: binding.position_unit,
    window_end: binding.window_end,
  });
  if (authority === null) return null;
  // An unknown with no retained custody is not usable custody at all, and a document whose own binding
  // names another key or another root is never moved onto this row.
  if (!isPlainObject(authority.binding)) return null;
  if (authority.binding.stable_key !== view.stableKey) return null;
  if (authority.binding.ctm_session_id !== view.sessionId) return null;
  return { retained: rawJson, authority };
}

/**
 * The write door's own reader: a GENUINE sealed entry checked FIRST, then the exact row it claims.
 * A spread copy, a JSON round-trip, a `structuredClone`, a hand-written `{stable_key, authority_json}`
 * object or a mis-keyed entry all return null. An explicit EMPTY entry returns
 * `{retained:'', authority:null}` — the caller asked for unknown, and unknown is what it gets.
 */
function readSealedProjectionBinding(entry, view) {
  const fields = _sealedFields(entry);
  if (fields === null) return null;
  if (!isPlainObject(view) || fields.stableKey !== view.stableKey) return null;
  if (fields.authorityJson === UNKNOWN_AUTHORITY) return { retained: UNKNOWN_AUTHORITY, authority: null };
  return _validateAuthorityString(fields.authorityJson, view);
}

/**
 * May this envelope be RETAINED on this row? An `owner` proof requires the row contract a positive
 * owner needs (`user_prompt` + `human` provenance) — `user_prompt`/`human` alone never IMPLIES owner.
 * Every other actor is persisted exactly as the journal states it, and an `unknown` envelope keeps its
 * retained custody so a later page can complete it.
 */
function retainableProjectionAuthority(authority, row) {
  if (!isPlainObject(authority)) return false;
  if (authority.state !== 'proved') return true;
  if (!isPlainObject(authority.origin) || authority.origin.actor !== 'owner') return true;
  return isPlainObject(row) && row.kind === 'user_prompt' && row.provenance === 'human';
}

/**
 * The stored-custody value this process may persist for one row view: the EXACT raw string when the
 * shared validator accepts it for that row and the retention rule allows it, and the explicit empty
 * unknown otherwise (missing, non-string, oversized, malformed, another key/root, or an owner proof on a
 * row that cannot hold one). The raw string is never truncated and never re-serialized.
 */
function readStoredProjectionAuthority(rawJson, view) {
  const validated = _validateAuthorityString(boundedProjectionAuthority(rawJson), view);
  if (validated === null) return UNKNOWN_AUTHORITY;
  return retainableProjectionAuthority(validated.authority, view) ? validated.retained : UNKNOWN_AUTHORITY;
}

// The bounded stored-custody string a reader may hand on, or the empty string. Never a parse result and
// never a truncation: an oversized, non-string or absent value reads as unknown.
function boundedProjectionAuthority(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > PROJECTION_CUSTODY_MAX_CHARS) {
    return UNKNOWN_AUTHORITY;
  }
  return value;
}

// The item body WITHOUT its custody field, and nothing else changed. Own enumerable string keys only —
// exactly the set `admitDurableText` inspects — so every other unknown field still reaches admission.
function _withoutAuthority(item) {
  const clean = {};
  for (const key of Object.keys(item)) {
    if (key === 'authority') continue;
    clean[key] = item[key];
  }
  return clean;
}

/**
 * The trusted page adapter's split. Input is ONE page's items exactly as the configured CTM client
 * returned them (already JSON-transported); output is `{ok, reason, candidates, bindings}`:
 *
 *   - `candidates` are the same items with `authority` removed, in order — nothing else is touched, so
 *     admission still rejects every other unknown field;
 *   - `bindings` is a Map from stable key to a GENUINE sealed entry, one per item that could be
 *     committed (items without a bounded stable key are skipped: they cannot be committed, and a
 *     garbage key must not refuse a page full of real bindings);
 *   - a page that claims more than `MAX_PROJECTION_BINDINGS` items is refused as a whole
 *     (`ok:false`, `reason:'page_overflow'`, `bindings:null`): body text still ingests, no authority
 *     is applied, and no convenient first-500 subset is ever minted.
 *
 * `originSchema` must be the literal integer 1 for the `authority` strings to be read at all. Anything
 * else — 0, `'1'`, true, a missing field — makes EVERY item's custody an explicit unknown, which the
 * write door then applies as a downgrade (clearing a stale proof) rather than preserving it.
 */
function splitTrustedProjectionPage(items, { originSchema } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length > MAX_PROJECTION_BINDINGS) {
    return {
      ok: false,
      reason: 'page_overflow',
      candidates: list.map((item) => (isPlainObject(item) ? _withoutAuthority(item) : item)),
      bindings: null,
    };
  }
  const trusted = originSchema === TRUSTED_ORIGIN_SCHEMA;
  const candidates = [];
  const bindings = new Map();
  for (const item of list) {
    if (!isPlainObject(item)) {
      candidates.push(item);
      continue;
    }
    const clean = Object.prototype.hasOwnProperty.call(item, 'authority') ? _withoutAuthority(item) : item;
    candidates.push(clean);
    if (!isBoundedId(clean.stableKey)) continue;
    const authorityJson = trusted
      ? _trustedItemAuthority(item.authority, clean)
      : UNKNOWN_AUTHORITY;
    bindings.set(clean.stableKey, sealProjectionCustody(clean.stableKey, authorityJson));
  }
  return { ok: true, reason: null, candidates, bindings };
}

// One page item's custody, exactly as this process may retain it: the raw string when it validates
// against this item, and the explicit empty unknown otherwise (missing, non-string, oversized,
// malformed, or bound to another key/root/source revision). The raw authority is NEVER truncated.
function _trustedItemAuthority(rawAuthority, cleanItem) {
  return readStoredProjectionAuthority(rawAuthority, {
    stableKey: cleanItem.stableKey,
    sessionId: cleanItem.sessionId,
    text: cleanItem.text,
    kind: cleanItem.kind,
    provenance: cleanItem.provenance,
  });
}

module.exports = {
  PROJECTION_CUSTODY_MAX_CHARS,
  MAX_PROJECTION_BINDINGS,
  UNKNOWN_AUTHORITY,
  TRUSTED_ORIGIN_SCHEMA,
  sealProjectionCustody,
  isSealedProjectionCustody,
  readSealedProjectionBinding,
  readStoredProjectionAuthority,
  retainableProjectionAuthority,
  boundedProjectionAuthority,
  retainedProjectionCustody,
  splitTrustedProjectionPage,
};
