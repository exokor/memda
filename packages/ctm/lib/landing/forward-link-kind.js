'use strict';

// The MIRROR's own view of the integrator's reach-LINK KIND, for the submit-time carrier preflight.
//
// `forward.js` built `carriersFor()` + the ordered carrier walk and a preflight that filters carriers by
// `canCarry({ linkKind })` — but it read `deps.linkKind`, and NO production caller supplied one, so
// the filter was inert (`linkKind === null` ⇒ every carrier answered `canCarry` and the list was
// never narrowed; the requirement was met only at the `maybeForward` seam). This feeds it from the one local,
// synchronous, already-authoritative source: the reach-link store THIS box holds — the store
// lib/reach-links.js documents as "the source of truth for 'is this peer reached over a link'"
// (reach-links.js `live()` :613-633). No new hub-bridge op, and no network round trip on a submit.
//
//   Which id keys a row    `grantorInstanceId` — the INSTANCE id of the peer that dialled this box
//                          (reach-links.js `_normalizeRecord` :193-214, `live()` :623-633 patterns on
//                          it: `record.grantorInstanceId === wanted`). It is NOT the committed,
//                          neutral `landing.integrator` box id (forward.js:167-172), so the caller
//                          resolves the box-local `landing.integratorMachine` mapping first — that is
//                          the id the pool carrier itself targets.
//   What `live()` returns  `{ egressUrl, grantToken, linkId, kind }` while the link is attached, else
//                          `null`; `kind` is already normalised to `'grant'`/`'pool'` (`linkKind()`
//                          :180-184, stored by `_normalizeRecord`). `list()` (:636-651) carries the
//                          same normalised `kind` per row, for a reader that wants every persisted row.
//
// `landing.integratorMachine` legitimately holds an instance id OR a pool DISPLAY NAME
// (forward-pool-transport.js reserves both), and the hub resolves the same pair the same way
// (hub-bridge-box.js `_peerRow`: exact `instanceId` first, then a UNIQUE case-insensitive
// `displayName`). `live()` keys rows by `grantorInstanceId` ONLY, so a display-name config would miss
// the store entirely and the narrowing would sit inert on that box. So when `live(wanted)`
// answers no row, this reader falls back to `list()` and matches a row whose `grantorName` (the public
// row's display name — reach-links.js `_publicLink`) equals `wanted`, trimmed, case-insensitively —
// using it ONLY when exactly ONE such row exists. Zero matches stay `no_row`; several are
// `name_ambiguous` (an ambiguous name is no target, exactly as the hub refuses to dial one).
//
// THE BINDING RULE: UNKNOWN NEVER FAILS THE SUBMIT. A live row that is
// absent, a display name that matches no row or several, a store that is absent, and a store that
// THROWS all answer `kind: null` with a REASON, so the caller falls through to the ordered carrier
// walk and RECORDS the skip on the job. The preflight refuses at submit only when it POSITIVELY knows
// no declared carrier serves the kind.

// Why a lookup did not learn a kind — a closed set, so the caller (and its test) can tell them apart.
const LINK_KIND_UNKNOWN = Object.freeze({
  // The store answered `null` for the peer: no live reach row names it (by instance id or by name).
  NO_ROW: 'no_row',
  // No store was supplied and none could be built (a require that failed, or `null`).
  NO_STORE: 'no_store',
  // The store raised while being resolved or read — an unknown kind, never a failed submit.
  STORE_THREW: 'store_threw',
  // Several live rows carry the wanted DISPLAY NAME — an ambiguous name is no target.
  NAME_AMBIGUOUS: 'name_ambiguous',
});

/**
 * The store this lookup reads: the caller's injected one, else the process singleton.
 *
 * The injection mirrors the `deps.getLinkStore` seam (lib/hub-bridge.js `_getLinkStore`), so a
 * test can fake a link kind without standing up a reach link. The production default requires
 * lib/reach-links LAZILY: that module pulls in `ws` and its WebSocket server, and forward.js keeps
 * it off its own load path on purpose (forward.js:53-56).
 */
function _store(deps) {
  if (deps && typeof deps.getLinkStore === 'function') return deps.getLinkStore();
  if (deps && deps.linkStore) return deps.linkStore;
  return require('../reach-links').getLinkStore();
}

/**
 * The rows `store.list()` holds whose public DISPLAY NAME (`grantorName`) is `wanted`.
 *
 * The second key: `landing.integratorMachine` may name the peer by display name, which `live()` —
 * keyed by `grantorInstanceId` — can never match. This mirrors hub-bridge-box.js `_peerRow`'s second
 * rule over the store's own `list()` reader: exact-instanceId first (the caller's `live()`), then a
 * UNIQUE trimmed case-insensitive name. A row the store marks `live: false` is a DETACHED link, not
 * the reach link this box currently holds, so it is not a candidate (a row without the flag — a test
 * double, or a reader that does not project it — is); `live()` itself applies the same attach gate on
 * the instance-id path, so both keys answer for the same set of rows.
 *
 * @returns {{matches: number, link: object|null}} `matches` counts every candidate row with that name.
 */
function _rowsByName(store, wanted) {
  if (typeof store.list !== 'function') return { matches: 0, link: null };
  let rows;
  try {
    rows = store.list();
  } catch {
    return { matches: 0, link: null }; // expected: a row-read fault is "no row", never a failed submit
  }
  if (!Array.isArray(rows)) return { matches: 0, link: null };
  const lower = wanted.toLowerCase();
  const named = rows.filter((row) => {
    if (!row || row.live === false) return false;
    return String(row.grantorName == null ? '' : row.grantorName).trim().toLowerCase() === lower;
  });
  return { matches: named.length, link: named[0] || null };
}

/**
 * The reach-link kind of `id`, from the store THIS box holds.
 *
 * `id` is the peer's INSTANCE id, or the pool DISPLAY NAME the box-local mapping resolved to — the
 * instance-id key is tried first (`live()`), then a UNIQUE display-name match over `list()`.
 *
 * @param {{id?: string, deps?: object}} [args] `id` is the peer's instance id or display name;
 *        `deps.getLinkStore` / `deps.linkStore` inject a store (production reads the singleton).
 * @returns {{kind: string|null, reason: string|null, id: string, matchedBy: string|null}} `kind` is
 *          `'grant'`/`'pool'` when positively known, else `null` with a `LINK_KIND_UNKNOWN.*` `reason`;
 *          `matchedBy` names the key that resolved it (`'instance_id'`/`'display_name'`) or `null`.
 */
function integratorLinkKind({ id, deps = {} } = {}) {
  const wanted = String(id == null ? '' : id).trim();
  if (!wanted) return { kind: null, reason: LINK_KIND_UNKNOWN.NO_ROW, id: wanted, matchedBy: null };
  let store;
  try {
    store = _store(deps);
  } catch {
    return { kind: null, reason: LINK_KIND_UNKNOWN.STORE_THREW, id: wanted, matchedBy: null }; // expected: no store module here
  }
  if (!store || typeof store.live !== 'function') return { kind: null, reason: LINK_KIND_UNKNOWN.NO_STORE, id: wanted, matchedBy: null };
  let link;
  try {
    link = store.live(wanted);
  } catch {
    return { kind: null, reason: LINK_KIND_UNKNOWN.STORE_THREW, id: wanted, matchedBy: null }; // expected: a store read that raised
  }
  if (link && link.kind != null) return { kind: String(link.kind), reason: null, id: wanted, matchedBy: 'instance_id' };
  // `wanted` may be a DISPLAY NAME, which `live()` cannot key on — resolve it over `list()`.
  const named = _rowsByName(store, wanted);
  if (named.matches > 1) return { kind: null, reason: LINK_KIND_UNKNOWN.NAME_AMBIGUOUS, id: wanted, matchedBy: null };
  if (named.matches === 1 && named.link.kind != null) {
    return { kind: String(named.link.kind), reason: null, id: wanted, matchedBy: 'display_name' };
  }
  return { kind: null, reason: LINK_KIND_UNKNOWN.NO_ROW, id: wanted, matchedBy: null };
}

module.exports = { integratorLinkKind, LINK_KIND_UNKNOWN };
