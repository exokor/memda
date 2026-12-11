// @a4-section 29-replace-roster -- moved verbatim from 14-record-sync.js (V lines 832-1023) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
const require = srv.$require;
let _normalizeLanTls, _normalizePeer, _normalizeRelayOrigins, _peerWriteValue, currentHosted, flushWal,
  migrateTo2, syncOutbox;
srv.$mirrors({
  _normalizeLanTls: (v) => { _normalizeLanTls = v; }, _normalizePeer: (v) => { _normalizePeer = v; },
  _normalizeRelayOrigins: (v) => { _normalizeRelayOrigins = v; },
  _peerWriteValue: (v) => { _peerWriteValue = v; }, currentHosted: (v) => { currentHosted = v; },
  flushWal: (v) => { flushWal = v; }, migrateTo2: (v) => { migrateTo2 = v; },
  syncOutbox: (v) => { syncOutbox = v; },
});
// @a4-prelude-end

/**
 * Write: ONLY the given fields change (a partial patch merges over the stored row, so a
 * favorite toggle never clears the display name). `at` is the caller's clock.
 */
function setMachineSelf({ displayName, favorite, hidden, outbound_only, at = 0 } = {}) {
  const d = currentHosted._machinesDb(); require('../../lib/migrations/v63-machine-self-outbound-only').ensureMachineSelfOutboundOnly(d);
  const current = migrateTo2.getMachineSelf();
  const next = {
    displayName: displayName === undefined ? current.displayName : String(displayName || '').slice(0, 80),
    favorite: favorite === undefined ? current.favorite : (favorite ? 1 : 0),
    hidden: hidden === undefined ? current.hidden : (hidden ? 1 : 0), outboundOnly: outbound_only === undefined ? current.outboundOnly : (outbound_only ? 1 : 0),
    updatedAt: Math.trunc(Number(at) || 0) || current.updatedAt,
  };
  d.prepare(`
    INSERT INTO machine_self (id, display_name, favorite, hidden, outbound_only, updated_at)
    VALUES (1, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      display_name = excluded.display_name,
      favorite = excluded.favorite,
      hidden = excluded.hidden, outbound_only = excluded.outbound_only,
      updated_at = excluded.updated_at
  `).run(next.displayName, next.favorite, next.hidden, next.outboundOnly, next.updatedAt);
  flushWal();
  return migrateTo2.getMachineSelf();
}

/**
 * Is this dial URL an
 * address only THIS machine can reach? A roster row's `http://<name>.localhost:<port>` /
 * `http://127.0.0.1:<port>` entries are the HUB's own SSH forwards — measured meaningless off-hub (a
 * phone or another box dials its own loopback), so a NON-self roster row must not have one stored as its
 * dial address. An entry that does not parse is NOT known to be loopback and is kept (the old
 * behaviour), because "would this work from another host?" would be unknown.
 */
function _isLoopbackDialUrl(text) {
  let parsed = null;
  try {
    parsed = new URL(String(text || ''));
  } catch {
    return false; // expected: an unparseable entry is not known to be loopback — keep it
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare === '::1') return true;
  return /^127\./.test(bare);
}

/**
 * Receive side + replace this member's machinery membership with the pushed set in
 * ONE transaction — upsert every NAMED member carrying a URL (url = urls[0], urls_json = urls), delete every
 * row the roster does not NAME, never write self. A NAMED member with NO URL keeps its row ("membership
 * stored, no row written" — lib/pool-adopt.js:44-51); `enabled` stays a per-primary switch on conflict.
 *
 * A member's `peer` block is persisted under `lanTls`'s "a write without it
 * never erases a stored one" rule, plus a pushed key that differs from a stored one is ignored
 * and counted (peerKeyConflictCount()), because a roster push is not the member's own authenticated
 * manifest (the `{ peerSource: 'manifest' }` write in upsertMachineRow is).
 *
 * The dial list a NON-self row is stored with is
 * `[...member.peer.relayOrigins, ...direct]` — the member's ADVERTISED relay origins first (the one
 * address that works from any network, `lib/peer-identity.js` `ownPeerAdvertisement`), then the direct
 * entries, with loopback entries demoted (`_isLoopbackDialUrl`): a loopback entry is never the row's dial
 * address unless the row names nothing else. The name rule is `upsertMachineRow`'s: an EMPTY incoming
 * `display_name` leaves the stored one alone instead of blanking it.
 */
// `removable` = the PREVIOUS pool members: only those may be deleted when absent from `members`. A legacy
// env-token row is never a pool member, so a roster push/pull can never drop it.
//
// `sourceInstanceId`
// is the AUTHENTICATED sender of this push (`req.ctmAuth.peerInstanceId` on the POST /api/pool/roster
// receiver, which now takes from the caller's proven signature — see
// lib/api/machine-pool.js `_authenticatedSourceId`) and `coordinatorId` the pool assignment's
// coordinator here (the roster authority). A THIRD-PARTY value — a `lanTls` pin, a `url` or a
// `urls_json` dial list for a row that is neither the sender's own nor a coordinator push — is only
// replaced when the sender is the coordinator or the row's own instance; any other member's push
// leaves the stored value in place (the "keep the stored value" CASE). The relay audit
// extends the SAME gate `lanTls` already had to `url`
// and `urls_json`, so a non-coordinator can no longer repoint a third-party row. With no authenticated
// source (`sourceInstanceId === ''` — a local owner push, or a caller that passes neither:
// lib/pool-adopt.js, lib/machine-registry-rotation.js) the earlier behaviour is kept.
//
// The delete loop never removes SELF,
// the AUTHENTICATED sender (`sourceInstanceId`), this receiver's assigned coordinator (`coordinatorId`)
// or any `protectIds` id. `removable` is the receiver's own PREVIOUS `pool.members()`, which contains
// the coordinator; a push that leaves the coordinator out (or carries `members: []`) therefore used to
// delete the row holding the member's only off-LAN dial record. Omission is not deletion;
// explicit removal still works through the one-id delta path (`lib/api/machine-pool.js handleRosterPost`).
function replaceRosterMachines({ members = [], selfInstanceId = '', removable = [], sourceInstanceId = '', coordinatorId = '', protectIds = [] } = {}) {
  const self = syncOutbox._hostedToken(selfInstanceId || '', '');
  const listed = [];
  const keep = new Set();
  for (const member of Array.isArray(members) ? members : []) {
    const instanceId = syncOutbox._hostedToken((member && (member.instanceId || member.instance_id)) || '', '');
    if (!instanceId || instanceId === self) continue;
    keep.add(instanceId);                                                 // NAMED ⇒ never deleted
    if (listed.some((row) => row.instanceId === instanceId)) continue;    // the same id twice: the first row wins
    const urls = (Array.isArray(member.urls) ? member.urls : []).map((u) => String(u || '').trim().replace(/\/+$/, '')).filter(Boolean);
    const url = String((member && (member.url || urls[0])) || '').trim().replace(/\/+$/, '');
    // A member naming NO address at all is still not a row (the previous rule).
    if (!url) continue;
    // The member's own advertised relay origins head the list — https only, deduped
    // by `_normalizeRelayOrigins`, the same normaliser the peer column uses. A loopback entry of a
    // non-self row is the HUB's own forward, meaningless off-hub, so it is never the address this row is
    // dialled at while any other address was named.
    //
    // The row itself always survives: it is what makes the identity known here (lib/population-directory
    // .js `pinnedRootBase`, lib/population-configuration.js `knownIds`, the catalog, the phone chips),
    // and dropping it was a regression — a peer that names only a loopback address stayed dial-able
    // before. So a member whose every entry is loopback keeps ONE as its last-resort address (the
    // earlier behaviour: `lib/peer-direct-rows.js` treats a `<name>.localhost` row as a real hub
    // forward) instead of the row vanishing or turning undialable.
    const entries = urls.length ? urls : [url];
    const direct = entries.filter((entry) => !_isLoopbackDialUrl(entry));
    const dialable = [...new Set([..._normalizeRelayOrigins(member && member.peer && member.peer.relayOrigins), ...direct])];
    const stored = dialable.length ? dialable : entries.slice(0, 1);
    listed.push({ instanceId, url: stored[0], urls: stored, displayName: String((member && (member.displayName || member.display_name)) || '').slice(0, 200), lanTls: _normalizeLanTls(member && member.lanTls), peer: _normalizePeer(member && member.peer, member && member.reach) });
  }
  const d = currentHosted._machinesDb();
  currentHosted._ensureMachineRegistrySchema();
  currentHosted.ensureMachineLanTls(d);
  currentHosted.ensureMachinePeer(d);
  // Is this push's source allowed to replace a THIRD-PARTY value (a `lanTls` pin, or
  // a `url` / `urls_json` dial list)? Only the coordinator (the roster authority) — or a caller with
  // no authenticated source (the local owner / a non-push caller), which keeps the earlier
  // behaviour. Bound as 1/0 so each CASE can branch on it. Reuses this SAME gate for url/urls_json
  // as well as lan_tls_json, so all three share one authority rule.
  const source = syncOutbox._hostedToken(sourceInstanceId || '', '');
  const coordinator = syncOutbox._hostedToken(coordinatorId || '', '');
  const allowThirdPartyLanTls = !source || (!!coordinator && source === coordinator) ? 1 : 0;
  // The ids the delete loop can never remove, whatever `removable` names. `self` is guarded by the
  // `if (self)` branch below; this set carries the authenticated sender, the assigned coordinator, and
  // any caller-supplied `protectIds` (the canonical coordinator ids of this receiver's assignment).
  const protectedIds = new Set();
  for (const raw of [source, coordinator, ...(Array.isArray(protectIds) ? protectIds : [])]) {
    const id = syncOutbox._hostedToken(raw || '', '');
    if (id) protectedIds.add(id);
  }
  const txn = d.transaction(() => {
    let upserted = 0;
    for (const row of listed) {
      // SET a key on a row that has none, never replace one (manifest-only re-pin). A roster
      // key shares lanTls/url's gate — COORDINATOR or the row's own instance; any other peer stores nothing
      // ('{}' keeps the stored value via the existing peer_json CASE below).
      const peer = (allowThirdPartyLanTls || row.instanceId === source) ? _peerWriteValue(d, row.instanceId, row.peer) : '{}';
      upserted += d.prepare(`
        INSERT INTO machines (instance_id, display_name, url, memda_url, enabled, updated_at, urls_json, lan_tls_json, peer_json)
        VALUES (?, ?, ?, '', 1, datetime('now'), ?, ?, ?)
        ON CONFLICT(instance_id) DO UPDATE SET
          display_name = CASE WHEN excluded.display_name = '' THEN machines.display_name ELSE excluded.display_name END,
          url = CASE WHEN ? = 1 THEN excluded.url WHEN machines.instance_id = ? THEN excluded.url ELSE machines.url END,
          urls_json = CASE WHEN ? = 1 THEN excluded.urls_json WHEN machines.instance_id = ? THEN excluded.urls_json ELSE machines.urls_json END,
          lan_tls_json = CASE
            WHEN excluded.lan_tls_json = '{}' THEN machines.lan_tls_json
            WHEN ? = 1 THEN excluded.lan_tls_json
            WHEN machines.instance_id = ? THEN excluded.lan_tls_json
            ELSE machines.lan_tls_json END,
          peer_json = CASE WHEN excluded.peer_json = '{}' THEN machines.peer_json ELSE excluded.peer_json END,
          updated_at = datetime('now')
      `).run(
        row.instanceId, row.displayName, row.url, JSON.stringify(row.urls), row.lanTls, peer,
        allowThirdPartyLanTls, source, // url
        allowThirdPartyLanTls, source, // urls_json
        allowThirdPartyLanTls, source, // lan_tls_json
      ).changes || 0;
    }
    let deleted = 0;
    // A blank `self` means identity is not ready: delete nothing in that state.
    if (self) {
      const del = d.prepare('DELETE FROM machines WHERE instance_id = ?');
      for (const raw of Array.isArray(removable) ? removable : []) {
        const id = syncOutbox._hostedToken(raw || '', '');
        // Never self, never a named member, never the sender / assigned coordinator / protectIds.
        if (id && id !== self && !keep.has(id) && !protectedIds.has(id)) deleted += del.run(id).changes || 0;
      }
    }
    return { upserted, deleted };
  });
  const result = txn();
  flushWal();
  return result;
}

/** Leave: drop every roster row (the member is no longer in any pool). */
function deleteAllMachineRows() {
  const d = currentHosted._machinesDb();
  const changes = d.prepare('DELETE FROM machines').run().changes || 0;
  if (changes) flushWal();
  return changes;
}
// @a4-epilogue-begin
srv.$provide({
  get setMachineSelf() { return setMachineSelf; },
  get replaceRosterMachines() { return replaceRosterMachines; },
  get deleteAllMachineRows() { return deleteAllMachineRows; },
}, 'fff');
}; // @a4-epilogue-end
