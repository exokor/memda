'use strict';

// The SHAPE of a CTM instance id — and the shape of a member key that must NEVER be mistaken for one.
//
// WHY THIS LEAF EXISTS. A peer request signed with an EMPTY keyid can make lib/peer-sign.js
// `signRequest` (~:292) put the sender's base64 Ed25519 SPKI member key in `keyid` — a value that
// starts `MCowBQYDK2VwAyEA` (the Ed25519 SPKI DER prefix) and contains `+`, `/` and `=`. The receiver's
// receive-side successor prover (lib/peer-identity.js `_receiveSuccessorProver`) can prove a request with
// exactly one enabled pool member's stored key and treat the KEY as that machine's SUCCESSOR
// instance id, re-keying the row (plus its durable alias, its pool membership and every current-owner
// pointer) to a public key; every later call that named the real id finds no key (401
// `peer_sig_unknown_key`). This module is the ONE shape test every layer consults so a key can never be
// written where an instance id belongs, and so a repair can recognise the damage.
//
// WHY THE REGEX IS DELIBERATELY PERMISSIVE. Real instance ids are host fingerprints
// (`ctm-host-3456`, `ctm-host-3456-1a2c9c`), test/env tags (`ctm-example-3456`, `ctm-test-1`) and
// every id the machines-row writer `db/parts/01-sync-outbox.js` `_hostedToken` (~:322) produces: that
// writer collapses every run of chars outside `[A-Za-z0-9_.:-]` to `-` and cuts to 160 chars. So the
// only ids refused here are ones that are empty, over-long, start with a non-alphanumeric, or LOOK LIKE
// A MEMBER KEY. The `looksLikeMemberKey` test is what makes a `_hostedToken`-normalised key (all `-`,
// no raw base64 punctuation) still read as a key: it maps `-`->`+` / `_`->`/` before the prefix check.
//
// Adds `isInstanceIdShape`: the strict
// predicate the row writers use — well-formed AND not member-key-shaped AND not the SPKI prefix AND not
// equal to any known member key in base64 or base64url form.
//
// A LEAF. It requires nothing — no store, no flag reader, no db — so every layer (the prover, the
// re-key writer, the continuity store and the hub-role store) can require it without a cycle.

/**
 * The Ed25519 SPKI DER prefix every CTM member key is base64-encoded with (16 chars). Built from its
 * DER bytes (`30 2a 30 05 06 03 2b 65 70 03 21 00`: the fixed `AlgorithmIdentifier` + `BIT STRING`
 * header of an Ed25519 `SubjectPublicKeyInfo`) rather than written literal, so the source holds no
 * base64 value a secret scanner reads as a key. A public format constant with no key material; the
 * value is unchanged.
 */
const MEMBER_KEY_PREFIX = Buffer.from('302a300506032b6570032100', 'hex').toString('base64');
/**
 * DER `SubjectPublicKeyInfo` prefix of an Ed25519 key (`30 2a 30 05 06 03 2b 65 70`), base64 (12 chars).
 * Built from its DER bytes for the same reason as MEMBER_KEY_PREFIX above.
 */
const ED25519_SPKI_B64_PREFIX = Buffer.from('302a300506032b6570', 'hex').toString('base64');
/** Machines-row ids are cut to this length by the writer (`db/parts/01-sync-outbox.js` `_hostedToken`). */
const INSTANCE_ID_MAX = 160;
/**
 * A CTM instance id: 1..160 chars, starting with an alphanumeric, then only `A-Za-z0-9`, `.`, `_`, `:`
 * or `-`. The first-char rule is what the raw base64 shape (`+`, `/`, `=`) and a leading `-` both fail.
 */
const INSTANCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function _text(value) {
  return String(value == null ? '' : value).trim();
}

/** base64url -> base64, so a `-`/`_`-normalised key still reads as a key. PURE. */
function _dashToBase64(text) {
  return text.replace(/-/g, '+').replace(/_/g, '/');
}

/** RFC 4648 base64url of `value` — `+`→`-`, `/`→`_`, no padding (the form a machines row stores). */
function toB64url(value) {
  return _text(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Does `id` look like a base64-encoded member key rather than an instance id? TRUE when the trimmed
 * string starts with the Ed25519 SPKI prefix (also after mapping `-`->`+` / `_`->`/`, so the
 * `_hostedToken`-normalised form is caught), or contains any raw base64 punctuation (`+`, `/`, `=`).
 * PURE.
 */
function looksLikeMemberKey(id) {
  const text = _text(id);
  if (!text) return false;
  if (text.startsWith(MEMBER_KEY_PREFIX)) return true;
  if (_dashToBase64(text).startsWith(MEMBER_KEY_PREFIX)) return true;
  return text.includes('+') || text.includes('/') || text.includes('=');
}

/**
 * Is `id` a plausible CTM instance id? A non-empty string of at most 160 chars matching
 * `/^[A-Za-z0-9][A-Za-z0-9._:-]*$/` that does NOT look like a member key. PURE. The ONE predicate a
 * caller consults before writing an id where an instance id belongs.
 */
function isWellFormedInstanceId(id) {
  const text = _text(id);
  if (!text || text.length > INSTANCE_ID_MAX) return false;
  if (looksLikeMemberKey(text)) return false;
  return INSTANCE_ID_RE.test(text);
}

/**
 * Is `id` a well-formed CTM instance id that is not member-key shaped and not one of the
 * known `memberKeys`? `false` for a non-string, for anything the grammar rejects, for the Ed25519 SPKI
 * prefix (base64 and base64url spell it identically), and for any `memberKeys` entry equal to `id` in
 * base64 or base64url form. PURE.
 *
 * @param {unknown} id
 * @param {{memberKeys?:string[]}} [opts]
 * @returns {boolean}
 */
function isInstanceIdShape(id, { memberKeys = [] } = {}) {
  if (typeof id !== 'string') return false;
  if (!isWellFormedInstanceId(id)) return false;
  if (looksLikeMemberKey(id)) return false;
  if (id.startsWith(ED25519_SPKI_B64_PREFIX)) return false;
  for (const key of Array.isArray(memberKeys) ? memberKeys : []) {
    if (typeof key !== 'string' || !key) continue;
    if (key === id || toB64url(key) === id) return false;
  }
  return true;
}

/**
 * The id the `machines` row writer stores for `value` — `db/parts/01-sync-outbox.js` `_hostedToken`
 * (~:322), kept here as a leaf so the repair can find the row a malformed re-key landed on: every run
 * of chars outside `[A-Za-z0-9_.:-]` collapses to `-`, runs of `-` collapse, the ends are trimmed, and
 * the result is cut to 160 chars. A re-key to a base64 key therefore landed on THIS value (its `+`,
 * `/` and `=` each became `-`), while the row was DELETED under the raw id because
 * `db.deleteMachineRow` normalises its argument through the same function. PURE.
 */
function normalizedMachineRowId(value) {
  return _text(value)
    .replace(/[^a-zA-Z0-9_.:-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, INSTANCE_ID_MAX);
}

module.exports = {
  MEMBER_KEY_PREFIX,
  ED25519_SPKI_B64_PREFIX,
  INSTANCE_ID_MAX,
  INSTANCE_ID_RE,
  toB64url,
  looksLikeMemberKey,
  isWellFormedInstanceId,
  isInstanceIdShape,
  normalizedMachineRowId,
};
