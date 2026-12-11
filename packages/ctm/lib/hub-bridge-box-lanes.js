'use strict';

// An owner-facing refusal
// names the machine by its label, never `displayName || instanceId`. The helper's heavy readers are
// lazy, so this edge is leaf-ward and adds no load-order cycle.
const { ownerNameOf } = require('./machine-owner-label');

/**
 * The lanes taken when a NAMED `machine`
 * matches no connected hub — the direct peer lane, the local-origin dialer lane, the on-demand probe,
 * and the relayed candidate fan-out. It sits in its own module because `hub-bridge-box.js` is at its
 * 1500-line cap; `deps` supplies that module's collaborators, so the function body below is the same
 * code the box ran inline. Every path settles `resolve`.
 */
async function namedMachineNoHubLanes(deps, { resolve, callerSessionId, op, args, wanted, deadlineMs, source, extGate, hubs, peerAttempt }) {
  const {
    peer: _peer, d: _d, matchLocalMember: _matchLocalMember, localMemberRows: _localMemberRows,
    relayableOps: RELAYABLE_OPS, machineScopedRelayOps: MACHINE_SCOPED_RELAY_OPS, selfIdentity: _selfIdentity,
    resolveDemandTarget: _resolveDemandTarget, demandCall: _demandCall, preWireDemandCodes: PRE_WIRE_DEMAND_CODES,
    refuseNoHubLink: _refuseNoHubLink, restartingRefusalFor: _restartingRefusalFor, withDemandCause: _withDemandCause,
    hubNames: _hubNames, readSessionHubRecord: _readSessionHubRecord, hubByInstanceId: _hubByInstanceId,
    creatorNotConnected: _creatorNotConnected, relayCandidateHubs: _relayCandidateHubs, relayAnyCandidate: _relayAnyCandidate,
  } = deps;

  // The DIRECT PEER lane, BEFORE
  // every hub lane below. A non-coordinator reaches a pool member over that member's OWN addresses
  // (pinned LAN https, then a non-loopback row url, then its relay origins) with a signed
  // POST /api/hub-bridge/peer. A candidate that failed BEFORE the wire falls through to the next
  // one and then to the hub lanes below; a failure AFTER the wire is FINAL (`outcome_unknown`) —
  // the command may have run, so it is never replayed anywhere. Step 2 reuses `peerAttempt`.
  const peer = peerAttempt || await _peer._tryPeerLane({ callerSessionId, op, args, wanted, deadlineMs, callerAttest: extGate.callerAttest });
  if (peer.resolved) return resolve(peer.resolved);
  const peerCause = peer.attempted ? peer.peerCause : null;
  // The LOCAL-ORIGIN lane is taken only after the peer lane was attempted-and-failed
  // before the wire (dialling a forward this machine cannot serve is the dead-forward mistake),
  // and only by a DIALER — a machine holding NO connected hub of its own — so a `machine`
  // naming one of its OWN enabled registry rows runs the relay op LOCALLY (no WS frame, never a
  // fall-through; guarded on `runLocalOp`, without which `localMembers` reads empty). DIALER-ONLY:
  // a BOX must never take it even for a `machine` its own registry lists — a sibling's row
  // is the HUB's forward URL copied into the box's registry (e.g. a `<name>.localhost` address) that a
  // box cannot dial, while the hub relay reaches the same row directly, so with a connected hub the
  // call travels as `relay.<op>` instead.
  const localOriginLane = !peer.attempted;
  const member = localOriginLane && hubs.length === 0 && typeof _d().runLocalOp === 'function'
    ? _matchLocalMember(_localMemberRows(), wanted)
    : null;
  if (member) {
    if (!RELAYABLE_OPS.includes(String(op || ''))) {
      return resolve({
        ok: false,
        error: {
          code: 'op_not_relayable',
          message: `op ${op} cannot run on '${ownerNameOf(member)}' from here; relayable: ${RELAYABLE_OPS.join(', ')}`,
        },
      });
    }
    // The session row is the ONLY proof the caller lives on this machine (there is no
    // inbound link to take identity from locally). A missing dep or a falsy row runs nothing.
    // The dep may answer a promise (a brand-new session's row may still be committing).
    //
    // A MACHINE-SCOPED relay op (MACHINE_SCOPED_RELAY_OPS — the population
    // member read) has no caller session at all: a fan-out leg is machine-level traffic, exactly
    // like `population.read` over the inbound link, and the op it runs re-authenticates the actor
    // against its own pool. The local-session proof therefore CANNOT exist for it and is skipped
    // for those ops only; every other op keeps today's guard byte for byte.
    // The session-group replica trio (`group.push`, `group.digest`,
    // `group.close_members`) is in that same set — replication is machine-level traffic with no
    // caller session of its own — so it takes this branch unchanged, and the link identity plus the
    // target's own pool check remain the whole authorization.
    if (!extGate.ext && !MACHINE_SCOPED_RELAY_OPS.includes(String(op || ''))) { // A verified ext caller skips this proof (stronger than a session row); a uuid caller keeps it byte for byte.
      const localSession = _d().localSession;
      if (typeof localSession !== 'function' || !(await localSession(callerSessionId))) {
        return resolve({
          ok: false,
          error: {
            code: 'caller_session_not_on_machine',
            message: `session ${callerSessionId} is not a session on this machine`,
          },
        });
      }
    }
    const verdict = await _d().runLocalOp(`relay.${op}`, { target: member.instanceId, args: args === undefined ? {} : args }, {
      machineInstanceId: _selfIdentity().instanceId,
      callerSessionId: String(callerSessionId || ''),
      via: 'local-origin',
    });
    // The verdict is a protocol object; anything else is an internal fault, never a raw value.
    if (!verdict || typeof verdict !== 'object' || typeof verdict.ok !== 'boolean') {
      return resolve({ ok: false, error: { code: 'hub_unreachable', message: 'internal_error' } });
    }
    return resolve(verdict);
  }
  // The RELAY is the PROVEN
  // lane, so it is tried FIRST. When this box HAS a connected hub and the op is relayable, the
  // on-demand path is not consulted at all — no directory lookup, no manifest probe. The demand
  // path runs only where the relay cannot carry the call (no connected hub, or an op
  // RELAYABLE_OPS does not name). A demand answer that went out on the wire is FINAL (the
  // command may have run, so it is returned as is and never retried); a PRE-WIRE refusal proves
  // nothing was sent, so it is only REMEMBERED and attached to the refusal that follows it.
  const relayable = RELAYABLE_OPS.includes(String(op || ''));
  let demandCause = null;
  if (!(hubs.length && relayable)) {
    const resolved = await _resolveDemandTarget(wanted);
    if (resolved && resolved.error) return resolve(resolved.error);
    if (resolved) {
      const demanded = await _demandCall({
        callerSessionId, op, args, targetInstanceId: resolved.targetInstanceId, deadlineMs, callerAttest: extGate.callerAttest,
      });
      if (demanded && (demanded.ok || !PRE_WIRE_DEMAND_CODES.has(demanded.error && demanded.error.code))) {
        return resolve(demanded); // A success, or any post-wire answer, is final
      }
      if (demanded) demandCause = demanded.error; // pre-wire — fall through to a remaining lane
    }
  }
  // A box with NO CONTROL link at all refuses here, byte for byte as it always has —
  // a name can never open a second discovery path — and names the demand cause when there was one.
  // A call that NAMED a machine is not a "no hub control link" call — the hub is
  // not needed for it — so when the peer lane ran and every candidate failed before the wire, the
  // honest refusal is `peer_unreachable`, naming what was tried and that the hub is down.
  if (!hubs.length) {
    return peerCause
      ? resolve(_peer._peerUnreachable(peerCause, hubs))
      : _refuseNoHubLink(resolve, demandCause, wanted); // Typed when `wanted` is held
  }
  // Relay uses NEW op names, so a hub without them answers `op_unknown` and never runs the
  // command locally. But an op the relay lane does not carry keeps today's refusal, byte for byte.
  if (!relayable) {
    // For a non-relayable op (session.search/context/owner, mcp.*) the peer lane
    // above is the lane that carries it, so a failed peer lane is named as such — with the hub
    // reported as connected, because it is.
    if (peerCause) return resolve(_peer._peerUnreachable(peerCause, hubs));
    // A `machine` naming no connected hub may name a HELD machine (id or display name).
    const held = _restartingRefusalFor(wanted, 'not_sent');
    if (held) return resolve(held);
    return resolve(_withDemandCause({
      ok: false,
      error: {
        code: 'hub_unreachable',
        message: `no connected hub matches machine '${wanted}' (connected hubs: ${_hubNames(hubs)})`,
      },
    }, demandCause));
  }
  // A `machine` that names NO connected hub is resolved over the CONNECTED
  // hubs' own hello rosters, not by a blind creator-hub pick — so a non-hub pool member named
  // with `machine` travels through the hub that actually lists it, and fails over to the next
  // candidate ONLY on a PRE-EXECUTION refusal (`machine_unknown` / `relay_unsupported`). The
  // creator-hub RECORD still orders the candidates and still refuses on its own
  // when it names a hub that is not connected — never silently swapped for another.
  const record = await _readSessionHubRecord(callerSessionId);
  if (record && !_hubByInstanceId(hubs, record.hubPeerId)) {
    return resolve(_creatorNotConnected(record.hubPeerId, hubs));
  }
  const candidates = _relayCandidateHubs(hubs, wanted, record ? record.hubPeerId : '');
  if (candidates.error) return resolve(candidates.error);
  return resolve(await _relayAnyCandidate(candidates, {
    callerSessionId, op, wanted, args, deadlineMs, source, callerAttest: extGate.callerAttest,
  }));
}

module.exports = { namedMachineNoHubLanes };
