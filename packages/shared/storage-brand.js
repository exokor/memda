'use strict';

// The fleet storage
// brand handshake. Every MEMBER_PATHS / CONVERSATION_PATHS / MEMBER_JOIN_PATHS request and response
// carries `X-CTM-Storage-Brand: <settings.storage_brand || STORAGE_BRAND>`. A request whose brand is
// absent or differs is refused with 409 { error: 'storage_brand_mismatch', mine, theirs }, and a
// reply whose brand is absent or differs is treated the same way by the dialling side — so a node
// still on the old storage brand can never write its tags into a node on the new one, in either
// direction. There is no compatibility mode: a peer that sends no brand is a peer that cannot prove
// it shares this node's storage, and it is refused.
//
// The comparison DOES accept an explicit peer set (`acceptedStorageBrands`), so a caller can name
// the brands it will agree with; the set defaults to the empty set, which leaves exactly this node's
// own brand and so changes nothing for a caller that does not pass one. A brand outside the set is
// still refused with the same body, and an absent brand on a 2xx is still a refusal: the set changes
// WHICH brands agree, never WHETHER disagreement is possible.
//
// STORAGE_BRAND is the build's literal brand. A node's brand is set once by the migrator and read
// back from settings thereafter; nothing here reads a legacy spelling.

const STORAGE_BRAND = 'memda';
const STORAGE_BRAND_HEADER = 'X-CTM-Storage-Brand';
const STORAGE_BRAND_SETTING = 'storage_brand';
const STORAGE_BRAND_MISMATCH = 'storage_brand_mismatch';
// The ONE name of the conversation leg's window exclusion. The gate that produces it
// (`packages/ctm/lib/api/conversation-sync-routes.js`, `_gated`) requires it from here, and the
// dialling side recognises it here, so the code has a single definition and cannot drift.
const CONVERSATION_LEG_EXCLUDED_FROM_WINDOW = 'conversation_leg_excluded_from_window';
const BRAND_RE = /^[a-z][a-z0-9-]{0,39}$/;

function normalizeStorageBrand(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return BRAND_RE.test(text) ? text : '';
}

/**
 * This node's storage brand: `settings.storage_brand` when it names a valid brand, else the build's
 * STORAGE_BRAND. `source` is a db module with getSetting(key, fallback), a plain settings object,
 * a brand string, or a function returning one of those. A throwing settings read falls back to the
 * build brand (REPORT: the build brand is the honest default; the migrator is the only writer).
 */
function resolveStorageBrand(source) {
  let value = source;
  try {
    if (typeof value === 'function') value = value();
    if (value && typeof value.getSetting === 'function') value = value.getSetting(STORAGE_BRAND_SETTING, null);
    else if (value && typeof value === 'object') value = value[STORAGE_BRAND_SETTING];
  } catch {
    value = null; // REPORT: unreadable settings -> the build brand
  }
  return normalizeStorageBrand(value) || STORAGE_BRAND;
}

/** The header value a request/response carried, '' when absent. Accepts Headers, a plain object, or an IncomingMessage. */
function readStorageBrandHeader(headers) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return normalizeStorageBrand(headers.get(STORAGE_BRAND_HEADER));
  const src = headers.headers && typeof headers.headers === 'object' ? headers.headers : headers;
  const want = STORAGE_BRAND_HEADER.toLowerCase();
  for (const key of Object.keys(src)) {
    if (key.toLowerCase() === want) {
      const raw = Array.isArray(src[key]) ? src[key][0] : src[key];
      return normalizeStorageBrand(raw);
    }
  }
  return '';
}

/** { [STORAGE_BRAND_HEADER]: brand } for a request or a response. */
function storageBrandHeaders(brand) {
  return { [STORAGE_BRAND_HEADER]: normalizeStorageBrand(brand) || STORAGE_BRAND };
}

/**
 * The brands this node accepts from a peer right now. ALWAYS contains this node's own resolved brand,
 * so an omitted or empty `accepted` yields exactly one entry and every caller behaves as at base.
 *
 * A valid entry is normalised and de-duplicated; one that is not a brand (`''`, `'Not A Brand'`, a
 * non-string) is DROPPED. The wildcard `'*'` is refused LOUDLY instead: it does not match BRAND_RE, so
 * it would otherwise normalise to `''` and vanish — a caller asking to accept every brand must hear
 * that this seam has no such setting rather than get a set that quietly refuses every peer.
 *
 * Pure: no I/O, no clock, no require, no process.env.
 *
 * @param {string} mine this node's brand (`resolveStorageBrand(...)`)
 * @param {string[]} [accepted] extra brands from an open window — a named peer set, never a wildcard
 * @returns {string[]} non-empty, normalised, de-duplicated, `mine` first
 */
function acceptedStorageBrands(mine, accepted = []) {
  const own = normalizeStorageBrand(mine) || STORAGE_BRAND;
  const extras = accepted == null ? [] : accepted;
  if (!Array.isArray(extras)) throw new TypeError('acceptedStorageBrands: `accepted` must be an array of brand strings');
  const out = [own];
  for (const entry of extras) {
    if (typeof entry === 'string' && entry.trim() === '*') {
      throw new TypeError("acceptedStorageBrands: '*' is refused -- name each peer brand literally, not with a wildcard");
    }
    const brand = normalizeStorageBrand(entry);
    if (brand && !out.includes(brand)) out.push(brand);
  }
  return out;
}

/**
 * Compare this node's brand with what a peer sent. Returns null when they agree — `theirs` equal to
 * `mine`, or naming a brand in the caller's `accepted` set — else the 409 body
 * { ok:false, error:'storage_brand_mismatch', mine, theirs } (`theirs` is null when the peer sent none).
 *
 * `accepted` (default []) is an ALREADY-NORMALISED, de-duplicated brand array from
 * `acceptedStorageBrands`; the empty set is today's exact single-brand comparison. The scan is a plain
 * `includes` on purpose: this is a per-reply hot path, and the set is one entry whenever no window is
 * open, so building a Set or re-normalising per call would buy nothing.
 */
function storageBrandMismatch(mine, theirs, accepted = []) {
  const own = normalizeStorageBrand(mine) || STORAGE_BRAND;
  const peer = normalizeStorageBrand(theirs);
  if (peer && (peer === own || accepted.includes(peer))) return null;
  return { ok: false, error: STORAGE_BRAND_MISMATCH, mine: own, theirs: peer || null };
}

/**
 * Server-side gate for one sync route. Always stamps this node's brand on the response — its OWN brand,
 * never the accepted set; on a mismatch answers 409 and returns false, so the caller stops.
 * `res.setHeader` is used when present (node:http) and `sendJson(res, status, body)` sends the refusal.
 * `accepted` (default []) is the caller's `acceptedStorageBrands(...)` set, passed straight through.
 *
 * `windowExclusion` (default null = off) is an ADDITIVE, opt-in relabel of the refusal body — see
 * `exclusionRefusal`. A caller that does not pass it, and every caller at all while the window it
 * reads names nothing beyond `mine`, sends the body `storageBrandMismatch` returned: the very object,
 * not a copy. The status, the stamped header and the truth tables above are untouched by it.
 */
function enforceStorageBrand(req, res, { mine, sendJson, accepted = [], windowExclusion = null } = {}) {
  const own = normalizeStorageBrand(mine) || STORAGE_BRAND;
  if (res && typeof res.setHeader === 'function' && !res.headersSent) res.setHeader(STORAGE_BRAND_HEADER, own);
  const refused = storageBrandMismatch(own, readStorageBrandHeader(req), accepted);
  if (!refused) return true;
  if (typeof sendJson === 'function') sendJson(res, 409, exclusionRefusal(refused, windowExclusion));
  return false;
}

/**
 * The 409 body for one refusal. With no `windowExclusion` (the default) it IS `refused` — the object
 * `storageBrandMismatch` returned, never a copy — so an existing caller can observe no difference at all.
 *
 * `windowExclusion` is `{ brands, code }`: the brands an open brand window names, and the caller's OWN
 * code for "this leg does not participate in that window". A refusal whose `theirs` names one of
 * `brands` is relabelled to `code`; the response keeps the same four keys and the same `mine`/`theirs`,
 * so only the value of `error` moves. That is the whole statement the code makes: the peer is a brand
 * this leg already agrees about, and this leg still refuses to sync with it — which a bare
 * `storage_brand_mismatch` cannot say, and which is exactly what a caller needs to tell apart from a
 * genuinely foreign brand. A brand outside the set keeps `storage_brand_mismatch`.
 *
 * A closed window names no brand, so `brands` can never contain a peer this gate refused — the relabel
 * is unreachable while the window is shut (or while the capability is off), by construction.
 */
function exclusionRefusal(refused, windowExclusion) {
  if (!windowExclusion || typeof windowExclusion !== 'object') return refused;
  const { brands, code } = windowExclusion;
  if (!Array.isArray(brands) || typeof code !== 'string' || !code) return refused;
  const theirs = normalizeStorageBrand(refused.theirs);
  if (!theirs || !brands.includes(theirs)) return refused;
  return { ...refused, error: code };
}

/** True when a dial's reply is a peer's brand refusal (409 storage_brand_mismatch). */
function isStorageBrandRefusal(status, json) {
  return Number(status) === 409 && !!json && json.error === STORAGE_BRAND_MISMATCH;
}

/**
 * True when a dial's reply is the conversation leg's WINDOW EXCLUSION — a 409 whose `error` is
 * `CONVERSATION_LEG_EXCLUDED_FROM_WINDOW` (see `exclusionRefusal`). It is a SIBLING of
 * `isStorageBrandRefusal`, never a widening of it: that predicate and the reply truth table it feeds
 * are pinned by other callers, so this one is opt-in for a caller that must tell the two apart.
 *
 * The caller must ask THIS question FIRST, and the order is load-bearing: the refusing gate always
 * stamps its OWN brand on the 409, so by the time an exclusion from a foreign-brand peer reaches
 * `replyStorageBrandMismatch` it looks exactly like an ordinary mismatch — the reply's brand header
 * differs from ours, which is the `non-2xx | differs` row of its truth table. Nothing in that judge
 * can separate them, because the separating fact is the `error` code alone.
 */
function isWindowExclusion(status, json) {
  return Number(status) === 409 && !!json && json.error === CONVERSATION_LEG_EXCLUDED_FROM_WINDOW;
}

/**
 * Dialling side: judge one peer reply. Returns null when the peer answered with this node's brand,
 * else the mismatch body from THIS node's point of view ({ mine: own, theirs: peer's }). A peer's own
 * 409 refusal names us as its `theirs`, so its `mine` is the peer brand. A transport fault
 * (status 0) carries no brand and is left to the caller's unreachable mapping.
 *
 * THE RULE, as a truth table — `header` is what the REPLY carried:
 *
 *   | status                             | header  | result           |
 *   |------------------------------------|---------|------------------|
 *   | 2xx                                | absent  | mismatch         |
 *   | 2xx                                | differs | mismatch         |
 *   | 2xx                                | equal   | not a mismatch   |
 *   | 409 + error=storage_brand_mismatch | any     | mismatch         |
 *   | non-2xx (not the 409 above)        | absent  | NOT a mismatch   |
 *   | non-2xx (not the 409 above)        | differs | mismatch         |
 *   | non-2xx (not the 409 above)        | equal   | not a mismatch   |
 *   | 0 (transport fault)                | any     | not a mismatch   |
 *
 * A 2xx with NO brand header IS a mismatch — that is this guard's whole purpose: a peer that answers
 * DATA without proving it shares this node's storage is never read. But a NON-2xx with no brand
 * header is NOT a brand verdict: an auth-layer refusal (401/403/404/413/429/5xx) is sent by the
 * authorizer before the sync route's `enforceStorageBrand` gate ever runs, so it cannot carry the
 * header — reading that absence as a brand mismatch misnames the peer's own refusal. Such a reply
 * returns null and the caller names it from the status instead.
 *
 * `accepted` (default []) is the caller's `acceptedStorageBrands(...)` set. It reaches ONLY the final
 * comparison, so of the eight rows above it can move exactly TWO — `2xx | differs` and
 * `non-2xx (not the 409 above) | differs` — into "not a mismatch". The 409 row is a peer's own brand
 * refusal (that IS a mismatch, whatever we accept), the two `absent` rows are decided before any
 * comparison, and status 0 is a transport fault: none of those four can be moved by the set.
 */
function replyStorageBrandMismatch(mine, { status, json, headers, accepted = [] } = {}) {
  const own = normalizeStorageBrand(mine) || STORAGE_BRAND;
  const code = Number(status);
  if (!(code > 0)) return null;
  if (isStorageBrandRefusal(code, json)) {
    return { ok: false, error: STORAGE_BRAND_MISMATCH, mine: own, theirs: normalizeStorageBrand(json.mine) || readStorageBrandHeader(headers) || null };
  }
  const peer = readStorageBrandHeader(headers);
  // An ABSENT header decides only a 2xx; on any other status the reply is the peer's own refusal and
  // the caller's status handling owns it (see the truth table above).
  if (!peer && !(code >= 200 && code < 300)) return null;
  return storageBrandMismatch(own, peer, accepted);
}

// Identity map seam: instance ids are origin keys in every member's version vector, and a fleet
// cutover rewrites the brand prefix of every origin a member holds. Pure; ids without the `from`
// prefix pass through. In tools this is applied with from === to (identity); the migrator applies
// it with the old and new brands.
//
// The rule is the migrator's, byte for byte (installer brand map, identityPrefix): `<from>-` is
// replaced only at a token start — not preceded by [A-Za-z0-9_.-] and followed by [A-Za-z0-9] —
// anywhere in the id, so a migrated box and a handshake-rebranded peer agree on every origin key.
function rebrandOriginId(id, fromBrand = STORAGE_BRAND, toBrand = STORAGE_BRAND) {
  const text = typeof id === 'string' ? id : '';
  const from = normalizeStorageBrand(fromBrand);
  const to = normalizeStorageBrand(toBrand);
  if (!text || !from || !to || from === to) return text;
  return text.replace(new RegExp(`(?<![A-Za-z0-9_.-])${from}-(?=[A-Za-z0-9])`, 'g'), `${to}-`);
}

/** A version vector with every origin key rebranded; counters are kept (the larger wins on collision). */
function rebrandVector(vector, fromBrand = STORAGE_BRAND, toBrand = STORAGE_BRAND) {
  const out = {};
  if (!vector || typeof vector !== 'object') return out;
  for (const [origin, counter] of Object.entries(vector)) {
    const key = rebrandOriginId(origin, fromBrand, toBrand);
    out[key] = Object.prototype.hasOwnProperty.call(out, key) ? Math.max(Number(out[key]) || 0, Number(counter) || 0) : counter;
  }
  return out;
}

module.exports = {
  STORAGE_BRAND,
  STORAGE_BRAND_HEADER,
  STORAGE_BRAND_SETTING,
  STORAGE_BRAND_MISMATCH,
  CONVERSATION_LEG_EXCLUDED_FROM_WINDOW,
  normalizeStorageBrand,
  resolveStorageBrand,
  readStorageBrandHeader,
  storageBrandHeaders,
  acceptedStorageBrands,
  storageBrandMismatch,
  enforceStorageBrand,
  isStorageBrandRefusal,
  isWindowExclusion,
  replyStorageBrandMismatch,
  rebrandOriginId,
  rebrandVector,
};
