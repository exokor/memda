'use strict';

// The pairing code — the BOX side.
//
// A machine that wants to join a pool shows an 8-character code. The joining member posts the code
// plus the pool token to the box's PRE-AUTH `POST /api/machine-pairing/join`; the box verifies the
// code, burns it, and adopts the token. Rules that shape this module:
//
//   * Verbatim — alphabet, length, TTL, the 3-live-offer ceiling and the 5-wrong-redeem burn.
//   * The code is a BEARER secret for one redemption. It is NEVER stored and NEVER logged: the only
//     thing that reaches the database is `sha256(normalizeCode(code))` hex.
//   * `redeem` compares hashes with crypto.timingSafeEqual over EQUAL-LENGTH buffers — the digest is
//     fixed-width, so a length mismatch is a malformed row, never a timing oracle.
//   * Expired and already-used offers answer the SAME `pairing_code_invalid` code: a wrong code, a
//     stale offer and a burned one must be indistinguishable to the caller, or the endpoint becomes
//     an oracle for "was there ever an offer here".
//
// LEAF module: node built-ins only. Everything is injectable (`now`, `randomBytes`, `db`) so the
// unit test never touches the real clock, the real CSPRNG or a real database (clock-free rule).

const crypto = require('node:crypto');

const CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ'; // RFC 8628 section 6.1 — no vowels, no 0/1/I/O look-alikes
const CODE_LENGTH = 8;                        // shown (and typed) as XXXX-XXXX
const OFFER_TTL_MS = 600_000;
const MAX_LIVE_OFFERS = 3;
const MAX_FAILED_REDEEMS = 5;

// The container the box prints/paints once: `ctmpair1:` + base64url(JSON).
const PAIRING_STRING_PREFIX = 'ctmpair1:';

// The JOIN CODE — 12 symbols,
// `code8 + tag4`, displayed `XXXX-XXXX-XXXX`. The 4 tag symbols are an HMAC-SHA256, keyed by the
// 8-symbol code, over the box's LAN leaf SPKI, so a hub can prove the box's LAN pin from the TLS
// handshake ALONE, before any HTTP request — while the tag itself is shown on the box, never sent
// (Never put an offline-guessable function of a short secret on the wire).
const JOIN_TAG_LENGTH = 4;                              // base-20 symbols
const JOIN_CODE_LENGTH = CODE_LENGTH + JOIN_TAG_LENGTH; // 12
// The HMAC message prefix. The domain separator makes this a value for THIS purpose only — a
// code-keyed HMAC over any other string is a different value, and the tag can never be replayed
// against another meaning (or another box's SPKI).
const JOIN_TAG_LABEL = 'ctm-join-v1\0';

// |CODE_ALPHABET| = 20 and 256 is NOT a multiple of 20, so `byte % 20` would favour the first four
// letters roughly 13% of the time. 240 = floor(256/20)*20 is the largest multiple of 20 that fits in
// a byte: every byte >= 240 is discarded and re-drawn (RFC 8628 section 6.1 rejection sampling).
const REJECT_AT = Math.floor(256 / CODE_ALPHABET.length) * CODE_ALPHABET.length; // 240
// A batch per draw, and a hard ceiling on batches so a broken/scripted `randomBytes` cannot spin
// this loop forever — 32 batches of 16 bytes is a 1-in-10^22 tail, never a real event.
const DRAW_BATCH = CODE_LENGTH * 2;
const MAX_DRAW_BATCHES = 32;

/**
 * Verbatim: uppercase, then drop every character outside the alphabet. Hyphens and spaces are
 * therefore formatting, not content — `wdjb-mjht`, `WDJB MJHT` and `WDJBMJHT` are one code.
 */
function normalizeCode(value) {
  return String(value || '').toUpperCase().replace(/[^BCDFGHJKLMNPQRSTVWXZ]/g, '');
}

/** The display form the offer response carries: XXXX-XXXX (empty in => empty out). */
function formatCode(value) {
  const code = normalizeCode(value);
  if (code.length !== CODE_LENGTH) return code;
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * `tag4 = base20(HMAC-SHA256(key = normalizeCode(code8), msg = "ctm-join-v1\0" + lanSpki))`.
 * ONE symbol per accepted byte, `byte % 20` indexing CODE_ALPHABET, with every byte >= REJECT_AT
 * (240) discarded and re-drawn — the same rejection sampling `mintCode` uses, so each of the 20
 * symbols is alike likely. A 32-byte HMAC yields ~30 accepted bytes, far more than the 4 needed;
 * should a draw ever fall short (or a future length need more) the message is extended with a
 * one-byte block counter (`\x01`, `\x02`, …) and re-drawn — never folded, never modulo-biased.
 *
 * @param {string} code8 the 8-symbol code (any formatting — normalised here)
 * @param {string} spkiHex 64 lowercase hex — `sha256(SPKI DER)` of the box's LAN leaf
 * @returns {string} 4 symbols of CODE_ALPHABET
 * @throws {TypeError} unless `code8` normalises to 8 alphabet symbols and `spkiHex` is 64 lowercase hex
 */
function joinTag(code8, spkiHex) {
  const code = normalizeCode(code8);
  if (code.length !== CODE_LENGTH) throw new TypeError('machine-pairing: joinTag needs an 8-symbol code');
  const spki = String(spkiHex === undefined || spkiHex === null ? '' : spkiHex);
  // Exactly the canonical spelling lib/api/machine-pairing.js `_ownLanSpki()` serves (64 lowercase
  // hex): a caller that lowercases/upper-cases the value itself is asking for a DIFFERENT tag, so the
  // rule is stated once, here, and the hub reads the value in the one spelling the box publishes.
  if (!/^[0-9a-f]{64}$/.test(spki)) throw new TypeError('machine-pairing: joinTag needs a 64-hex lan spki');
  const out = [];
  for (let block = 0; out.length < JOIN_TAG_LENGTH && block < MAX_DRAW_BATCHES; block += 1) {
    const message = block === 0
      ? `${JOIN_TAG_LABEL}${spki}`
      : `${JOIN_TAG_LABEL}${spki}${String.fromCharCode(block)}`;
    const digest = crypto.createHmac('sha256', code).update(message, 'utf8').digest();
    for (const byte of digest) {
      if (byte >= REJECT_AT) continue; // biased tail — re-draw, never fold
      out.push(CODE_ALPHABET[byte % CODE_ALPHABET.length]);
      if (out.length >= JOIN_TAG_LENGTH) break;
    }
  }
  if (out.length < JOIN_TAG_LENGTH) throw new Error('machine-pairing: joinTag could not collect 4 symbols');
  return out.join('');
}

/**
 * `"XXXXXXXXXXXX"` (12 symbols; spaces and dashes are formatting, so stripped; uppercased) ->
 * `{code, tag}`. Returns null for anything else — 11 or 13 symbols, or any character outside
 * CODE_ALPHABET (a vowel, a 0/1/I/O look-alike). The alphabet check is done on the COMPACT form, so
 * a stray non-alphabet character is a refusal, never silently dropped by `normalizeCode`.
 *
 * @param {string} input the join code the operator typed (any of `BCDF-GHJK-LMNP`, `bcdf ghjk lmnp`, …)
 * @returns {{code: string, tag: string}|null}
 */
function splitJoinCode(input) {
  const compact = String(input === undefined || input === null ? '' : input)
    .replace(/[\s-]/g, '')
    .toUpperCase();
  if (compact.length !== JOIN_CODE_LENGTH) return null;
  for (const ch of compact) {
    if (!CODE_ALPHABET.includes(ch)) return null;
  }
  return { code: compact.slice(0, CODE_LENGTH), tag: compact.slice(CODE_LENGTH) };
}

/**
 * The offer's display form `XXXX-XXXX-XXXX`. Both halves are normalised first; anything that is
 * not 8 + 4 alphabet symbols renders as `''` — never a half-formed code a client could paste.
 *
 * @param {string} code8 the 8-symbol code (any formatting)
 * @param {string} tag4 the 4-symbol tag
 * @returns {string} `XXXX-XXXX-XXXX`, or `''`
 */
function formatJoinCode(code8, tag4) {
  const code = normalizeCode(code8);
  const tag = normalizeCode(tag4);
  if (code.length !== CODE_LENGTH || tag.length !== JOIN_TAG_LENGTH) return '';
  return `${code.slice(0, 4)}-${code.slice(4, CODE_LENGTH)}-${tag}`;
}

/** The ONLY representation of a code that is ever persisted. */
function hashCode(value) {
  return crypto.createHash('sha256').update(normalizeCode(value), 'utf8').digest('hex');
}

/**
 * Constant-time hash compare over equal-length buffers. Two sha256 digests are always 64 chars, so
 * a mismatch in length means a malformed stored row — false, never a throw and never a compare.
 */
function codeHashEquals(left, right) {
  const a = Buffer.from(String(left == null ? '' : left), 'utf8');
  const b = Buffer.from(String(right == null ? '' : right), 'utf8');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** `XXXX-XXXX` -> a batch of random letters, rejection-sampled (no modulo bias). */
function mintCode(randomBytes) {
  const out = [];
  for (let batch = 0; batch < MAX_DRAW_BATCHES && out.length < CODE_LENGTH; batch += 1) {
    const bytes = randomBytes(DRAW_BATCH);
    for (const byte of bytes) {
      if (byte >= REJECT_AT) continue; // biased tail — re-draw, never fold
      out.push(CODE_ALPHABET[byte % CODE_ALPHABET.length]);
      if (out.length >= CODE_LENGTH) break;
    }
  }
  if (out.length < CODE_LENGTH) throw new Error('machine-pairing: randomBytes did not yield an unbiased code');
  return out.join('');
}

/**
 * `'ctmpair1:' + base64url(JSON{v:1,i:instanceId,n:displayName,u:candidates,c:code})`.
 * `c` is the DISPLAY form (XXXX-XXXX); `normalizeCode` strips the hyphen on the way back in.
 *
 * The optional `f` carries the
 * SHA-256 fingerprint of this box's LAN TLS leaf, so a pin can exist BEFORE any machine row does.
 * The key is written only in its canonical form (64 lowercase hex chars); anything else omits it
 * entirely — never `f: ''` and never a half-normalised value, both of which a reader could mistake
 * for a real pin. This is an ADDED KEY AT `v: 1`, deliberately not a version bump — decode
 * picks the fields it knows, so an old dialer ignores `f` and a new dialer reads an old string with
 * no pin. A `v` bump would instead fail every older dialer closed with `pairing_string_invalid`.
 */
function encodePairingString({ instanceId, displayName, urls, code, fingerprint } = {}) {
  const pin = String(fingerprint ?? '').trim().toLowerCase();
  const payload = JSON.stringify({
    v: 1,
    i: String(instanceId || ''),
    n: String(displayName || ''),
    u: (Array.isArray(urls) ? urls : []).map((url) => String(url || '')).filter(Boolean),
    c: String(code || ''),
    ...(/^[0-9a-f]{64}$/.test(pin) ? { f: pin } : {}),
  });
  return `${PAIRING_STRING_PREFIX}${Buffer.from(payload, 'utf8').toString('base64url')}`;
}

/**
 * The member side of the container. Returns null for anything that is not a v1 pairing string —
 * a hand-edited or truncated string is a 400 (`pairing_string_invalid`), never a throw.
 */
function decodePairingString(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw.startsWith(PAIRING_STRING_PREFIX)) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(Buffer.from(raw.slice(PAIRING_STRING_PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    return null; // expected: a corrupted container is a client error, not a server fault
  }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) return null;
  const code = normalizeCode(parsed.c);
  if (code.length !== CODE_LENGTH) return null;
  const urls = (Array.isArray(parsed.u) ? parsed.u : [])
    .map((url) => String(url || '').trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const instanceId = String(parsed.i || '').trim();
  if (!instanceId && !urls.length) return null;
  // `f` is read opportunistically — absent or malformed degrades to '' and NEITHER is a new
  // rejection branch. A string that decoded before this change still decodes, and `version` is
  // untouched (the pin is an added key at v1, deliberately not a version bump).
  const fingerprint = /^[0-9a-f]{64}$/.test(String(parsed.f || '').trim().toLowerCase())
    ? String(parsed.f).trim().toLowerCase()
    : '';
  return { version: 1, instanceId, displayName: String(parsed.n || ''), urls, code, fingerprint };
}

/**
 * The box's pairing store.
 *
 * @param {{db: object, now?: () => number, randomBytes?: (n: number) => Buffer}} deps
 *   `db` must expose the four DB-owner ops: listLivePairingOffers, insertPairingOffer,
 *   markPairingOfferRedeemed, burnLivePairingOffers.
 * @returns {{createOffer: () => Promise<object>, redeem: (code: string, options?: object) => Promise<object>,
 *   hasLiveOffers: () => Promise<boolean>, burnAll: () => Promise<object>}}
 */
function createMachinePairing({ db, now = () => Date.now(), randomBytes = (n) => crypto.randomBytes(n) } = {}) {
  if (!db || typeof db.listLivePairingOffers !== 'function') {
    throw new TypeError('machine-pairing: db.listLivePairingOffers is required');
  }
  // In memory on purpose — a restart clearing the counter is fine (the offers themselves are
  // single-use and TTL-bounded), while persisting it would put an attacker-controlled number in the
  // DB. Five CONSECUTIVE failures burn everything live; one success resets it.
  let failedRedeems = 0;

  function _now() {
    return Math.trunc(Number(now()) || 0);
  }

  /**
   * `POST /api/machine-pairing/offers`. At most MAX_LIVE_OFFERS unspent offers exist at any
   * moment, so a walked-away browser cannot leave an unbounded set of valid codes behind.
   */
  async function createOffer() {
    const at = _now();
    const live = await db.listLivePairingOffers({ at });
    if (Array.isArray(live) && live.length >= MAX_LIVE_OFFERS) {
      return { ok: false, code: 'pairing_offer_limit' };
    }
    const code = mintCode(randomBytes);
    const expiresAt = at + OFFER_TTL_MS;
    await db.insertPairingOffer({ id: crypto.randomUUID(), codeHash: hashCode(code), createdAt: at, expiresAt });
    return { ok: true, code: formatCode(code), expiresAt };
  }

  /**
   * Ordering: hash-compare against the live set, then burn the one that matched. `by` is the
   * redeeming machine's instance id and is the only thing recorded — never the code.
   *
   * SINGLE USE IS THE UPDATE, NOT THE READ. The candidate was found by reading the live set, but
   * that read is not a claim: two joins holding the same code would both find the row and both return
   * ok from a read-then-trust redeem. `markPairingOfferRedeemed` carries the `redeemed_at IS NULL`
   * predicate in its WHERE clause and reports how many rows it changed, so exactly one of the two
   * callers sees `changes === 1` and the loser is told `pairing_code_invalid` — the same answer an
   * already-used code gets, which is what keeps the endpoint from being an oracle. A lost claim is NOT
   * a failed guess (the caller was holding a real code), so it must not count toward the burn.
   */
  async function redeem(code, { by = '' } = {}) {
    const at = _now();
    const live = await db.listLivePairingOffers({ at });
    const wanted = hashCode(code);
    const offer = (Array.isArray(live) ? live : []).find((row) => codeHashEquals(row && row.codeHash, wanted));
    if (!offer) {
      failedRedeems += 1;
      if (failedRedeems >= MAX_FAILED_REDEEMS) {
        failedRedeems = 0;
        // The 5th consecutive miss burns EVERY live offer, so an attacker who is
        // brute-forcing the 20^8 space loses the offers they were guessing against.
        await db.burnLivePairingOffers({ at });
      }
      return { ok: false, code: 'pairing_code_invalid' };
    }
    const id = String(offer.id || '');
    const changed = Number(await db.markPairingOfferRedeemed({
      id,
      at,
      redeemedBy: String(by || '').slice(0, 200),
    })) || 0;
    if (changed !== 1) return { ok: false, code: 'pairing_code_invalid' };
    // Only a claimed offer is a success, and only a success resets the consecutive-miss counter.
    failedRedeems = 0;
    return { ok: true, offer: { id, expiresAt: Number(offer.expiresAt) || 0 } };
  }

  /** Is this box showing a live code right now? (the identity probe's yes/no, never a code) */
  async function hasLiveOffers() {
    const live = await db.listLivePairingOffers({ at: _now() });
    return Array.isArray(live) && live.length > 0;
  }

  /**
   * After a successful adopt this box belongs to somebody, so every OTHER live code must die —
   * otherwise a second primary holding a code minted before the join could re-adopt the box and walk
   * away with the pool secret. Also clears the failure counter: the box is no longer "unpaired".
   */
  async function burnAll() {
    failedRedeems = 0;
    return db.burnLivePairingOffers({ at: _now() });
  }

  return { createOffer, redeem, hasLiveOffers, burnAll };
}

module.exports = {
  CODE_ALPHABET,
  CODE_LENGTH,
  OFFER_TTL_MS,
  MAX_LIVE_OFFERS,
  MAX_FAILED_REDEEMS,
  PAIRING_STRING_PREFIX,
  JOIN_TAG_LENGTH,
  JOIN_CODE_LENGTH,
  normalizeCode,
  formatCode,
  joinTag,
  splitJoinCode,
  formatJoinCode,
  hashCode,
  codeHashEquals,
  mintCode,
  encodePairingString,
  decodePairingString,
  createMachinePairing,
};
