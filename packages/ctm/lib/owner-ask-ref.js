'use strict';

// The SHORT REFERENCE
// an owner ask is named by everywhere — the card, every refusal text and every status read.
//
// WHY IT EXISTS. The owner cannot match a 36-char UUID, and the incident is an agent quoting a
// bare UUID the UI never prints. The ref is 8 lowercase hex — short enough to compare by eye, long
// enough that the SAME string is greppable in the audit rows and logs that already carry the first
// eight characters of an access UUID (`0a1b2c3d`) or a grant / question id (`g_<hex>`, `oq_<hex>`).
//
// THE RULE. Strip the kind prefix (`access:` / `grant:` / `approval:` / `question:` / `choice:`),
// then ONE known row prefix (`g_`, `oq_`, `hook:`); if what is left STARTS with at least
// SHORT_REF_LEN hex characters, take the first eight, lowercased — so an existing refusal / audit row
// stays greppable by the new ref and no new id space is minted. Otherwise (a hook id has no hex run:
// `hookapproval-<ms>-<rand>`) fall back to the first eight hex of sha256(id).
//
// PURE and TOTAL: no clock, no store, no I/O — the same id always answers the same ref on every
// machine, which is what makes "the same cue on both screens" safe to compare byte-for-byte.

const crypto = require('node:crypto');

const SHORT_REF_LEN = 8;

// The five producer kinds, in the frame's own order (lib/owner-asks.js OWNER_ASK_KINDS). Spelled here
// rather than imported so this module stays a leaf (no cycle through the ask path).
const KIND_PREFIXES = Object.freeze(['access:', 'grant:', 'approval:', 'question:', 'choice:']);
// The row-id prefixes a kind's own id carries after its kind prefix: `grant:g_<hex>`,
// `question:oq_<hex>`, and an approval hook park's `approval:hook:<hookId>`.
const ROW_PREFIXES = Object.freeze(['g_', 'oq_', 'hook:']);

/** The leading run of hex characters at the start of `text`, or '' when it does not start with one. */
function _leadingHex(text) {
  const match = /^[0-9a-fA-F]+/.exec(text);
  return match ? match[0] : '';
}

/**
 * id -> an 8-character lowercase-hex reference (see the header for the exact rule). Deterministic and
 * total: any input (including '' / a non-string) answers 8 hex characters.
 *
 * @param {string} id the ask id (`access:<uuid>`, `grant:g_<hex>`, `question:oq_<hex>`,
 *   `approval:<id>`, `choice:<sessionId>`, or a bare hook id)
 * @returns {string} exactly SHORT_REF_LEN lowercase hex characters
 */
function ownerAskShortRef(id) {
  const text = id === undefined || id === null ? '' : String(id);
  let rest = text;
  for (const prefix of KIND_PREFIXES) {
    if (rest.startsWith(prefix)) {
      rest = rest.slice(prefix.length);
      break;
    }
  }
  for (const prefix of ROW_PREFIXES) {
    if (rest.startsWith(prefix)) {
      rest = rest.slice(prefix.length);
      break;
    }
  }
  const hex = _leadingHex(rest);
  if (hex.length >= SHORT_REF_LEN) return hex.slice(0, SHORT_REF_LEN).toLowerCase();
  // No hex run of the required length — a stable, collision-resistant fallback over the WHOLE id.
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, SHORT_REF_LEN);
}

/**
 * True when `s` looks like a ref query — 8..64 hex characters (an 8-char ref, or a full hex id a
 * caller pasted straight from a log). Deliberately a shape test only: it never proves the ref exists
 * (that is the ledger's `get`), so a caller can always try a syntactically valid query.
 *
 * @param {string} s
 * @returns {boolean}
 */
function isShortRefQuery(s) {
  return typeof s === 'string' && /^[0-9a-fA-F]{8,64}$/.test(s);
}

module.exports = { SHORT_REF_LEN, ownerAskShortRef, isShortRefQuery };
