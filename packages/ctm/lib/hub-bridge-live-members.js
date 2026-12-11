'use strict';

// The two helpers this branch adds to the
// box bridge — the `machine_replaced` refusal and the live-members view. They moved out of
// lib/hub-bridge-box.js so that file stays under the 1500-line cap: the branch must not split a
// file main holds unsplit, so the branch's OWN added code moves to a plain module instead. The factory
// is handed the box module's OWN accessors, so the moved bodies call the same functions unchanged
// (behaviour-identical split — the same pattern lib/hub-bridge-box-peer.js uses for its lane).

/**
 * The `machine_replaced` refusal for a `wanted` that is
 * one of THIS box's own registry rows whose probe last saw a DIFFERENT instance id answer, or null.
 * Read from `localMemberRows()` so the line the sweep writes (`healthDetail`, `peer.observedInstanceId`)
 * is the one the refusal names — the box and the hub never disagree about a row's state.
 */
function createLiveMembers({ selfIdentity, connectedHubs, relayMembers, localMemberRows }) {
  function _replacedWantedRefusal(wanted) {
    const id = String(wanted == null ? '' : wanted).trim();
    if (!id) return null;
    for (const row of localMemberRows()) {
      if (!row || String(row.instanceId || '') !== id) continue;
      if (String(row.healthDetail || '') !== 'identity_changed') continue;
      const next = String((row.peer && row.peer.observedInstanceId) || '');
      if (!next) continue;
      const url = String(row.url || '');
      return {
        code: 'machine_replaced',
        message: `machine ${id} now answers as ${next}${url ? ` at ${url}` : ''}; use ${next}`,
      };
    }
    return null;
  }

  /** The live members a hub CONTROL link exposes — each connected
   * hub's own identity PLUS every member `relayMembers()` unions from its hello roster — as
   * `{instanceId, displayName, viaHubInstanceId}`, self excluded, de-duped by id. Read-only; open
   * sockets only. Session-context fan-out reads this (lib/session-context-locator.js `liveMembers`). */
  function liveHubMembers() {
    const seen = new Set([selfIdentity().instanceId]);
    const out = [];
    for (const entry of connectedHubs()) {
      const id = String(entry.hubInstanceId || '');
      // A hub's OWN identity is trusted by its authenticated peer-control
      // socket, so it is marked `connected:true` and skips the pool-membership check downstream
      // (lib/session-context-locator.js `liveMemberRows`); roster-only members below do not carry it.
      if (id && !seen.has(id)) { seen.add(id); out.push({ instanceId: id, displayName: String(entry.hubDisplayName || ''), viaHubInstanceId: id, connected: true }); }
    }
    for (const member of relayMembers()) {
      if (!seen.has(member.instanceId)) { seen.add(member.instanceId); out.push({ instanceId: member.instanceId, displayName: member.displayName, viaHubInstanceId: member.viaHubInstanceId }); }
    }
    return out;
  }

  return { _replacedWantedRefusal, liveHubMembers };
}

module.exports = { createLiveMembers };
