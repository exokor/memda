'use strict';

// The ONE rule every site that learns a peer's
// `memberKey` from a NON-manifest channel shares — the pairing exchange
// (lib/api/machine-directory-pairing.js), the coordinator's roster push / read-back
// (db/parts/14-record-sync.js `replaceRosterMachines`, lib/population-roster-sync.js) and the probe
// sweep (lib/machine-registry/parts/01-probe-agent.js).
//
// THE RULE. A signed pool call is only PROVEN when the receiver finds the caller's key on its registry
// row (`lib/peer-identity.js` `_rosterKeyFor`). A row with no key refuses every signed call
// (`proven:false` -> reach_link_peer_required -> 502), so the first key must be learned from a channel
// other than the member's own manifest — pairing and the roster both carry it. The key may be FILLED
// on a row that has none, and a block carrying the SAME key may refresh its relay origins; a block
// offering a DIFFERENT key is refused (`null`), so no non-manifest path can ever re-pin a row's
// identity. Only the member's OWN manifest (`{ peerSource: 'manifest' }`, db/parts/14-record-sync.js
// `_peerWriteValue`) may replace a stored key.
//
// Pure and state-free by construction: it requires nothing and never throws, so the probe sweep, the
// pairing handler and the roster receiver can all call the SAME decision instead of each spelling it.

/**
 * May `observedPeer` be stored over the key `storedKey` the row already holds?
 *
 * @param {string|undefined|null} storedKey the `memberKey` the row already holds ('' / absent = none)
 * @param {{memberKey?:string}|null|undefined} observedPeer the (already normalized) peer block offered
 * @returns {object|null} `observedPeer` when it may be stored — the row holds no key, or the offered
 *          key IS the stored one (its relay origins may then refresh) — else `null`
 */
function peerKeyFill(storedKey, observedPeer) {
  if (!observedPeer || typeof observedPeer !== 'object' || Array.isArray(observedPeer)) return null;
  const offered = String(observedPeer.memberKey || '').trim();
  // A block with no key describes no peer lane: there is nothing here to store, so it is refused
  // rather than written — the same "omitted, never empty" rule `normalizePeerBlock` follows.
  if (!offered) return null;
  const stored = String(storedKey || '').trim();
  // A different key is never written by a non-manifest source; an empty stored key is filled.
  if (stored && offered !== stored) return null;
  return observedPeer;
}

/**
 * A peer that advertises an EMPTY `relayOrigins` must not erase the non-empty list the row already
 * holds — a peer whose relay refresh was failing advertised [] and an off-LAN member lost the only
 * origin it could dial. The stored list is in `machines.peer_json`, so it survives a restart.
 *
 * There is NO `memberKey` equality test.
 * The origins are only CANDIDATES — each is re-proven against the coordinator id before use
 * (`lib/pool-uplink-boot.js` `_originVerified`), so a stale origin kept over a new key is harmless,
 * and a re-keyed coordinator at the same relay hostname is the common case.
 * The KEY still re-pins through the caller's own
 * rule (`db/parts/14-record-sync.js` `_peerWriteValue`); this helper only decides the origin list.
 *
 * @param {{memberKey?:string, relayOrigins?:string[]}} incoming the parsed incoming peer block
 * @param {{memberKey?:string, relayOrigins?:string[]}|null} stored the stored peer (null: none)
 * @returns {object|null} `incoming` with the stored origins, or `null` when there is nothing to keep
 */
function keepStoredRelayOrigins(incoming, stored) {
  if (!incoming || !stored || !Array.isArray(stored.relayOrigins) || !stored.relayOrigins.length) return null;
  if (Array.isArray(incoming.relayOrigins) && incoming.relayOrigins.length) return null;
  return { ...incoming, relayOrigins: stored.relayOrigins.slice() };
}

module.exports = { peerKeyFill, keepStoredRelayOrigins };
