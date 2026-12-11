'use strict';

// The TWO peer credential
// classes. `sync-peer-token` is the env-configured peer bearer (CTM_SYNC_PEER_TOKEN[S]); the pool
// member dialled with the shared pool secret resolves to `machine-pool`. Both carry
// {'sync','peer-control'} (lib/auth-context.js resolveSyncPeerToken) and both are the same
// principal — the hub. lib/remote-command-context.js builds the relay-peer predicate on this set.
//
// A dependency-free leaf on purpose: lib/conversation-replica-custody.js sits inside db.js's forward
// closure and needs only the set, so it must not reach remote-command-context's auth/owner-policy
// graph (tools/test-reach-lint.js dbForwardClosure).
// The POOL-MACHINE source literal,
// named once so a call site whose restriction is deliberately narrower than the RELAY_PEER set
// (`auth.source === MACHINE_POOL_SOURCE`) stays a source comparison WITHOUT respelling the literal
//
// This module is the one file the allowlist already names for it.
const MACHINE_POOL_SOURCE = 'machine-pool';
const RELAY_PEER_SOURCES = Object.freeze(new Set(['sync-peer-token', MACHINE_POOL_SOURCE]));

// The
// RELAYED-COMMAND peer principal also admits `pool-uplink` — the SAME pool credential arriving on
// the box's own pool uplink (the reverse reach link), which lib/auth-context.js
// `_resolvePoolUplinkPrincipal` resolves to an authenticated {'sync','peer-control'} principal. It is
// a peer-control machine principal, and lib/lan-listener.js lists it beside these two. Deliberately
// separate from RELAY_PEER_SOURCES: that set also feeds lib/conversation-replica-custody.js, whose
// custody rules must not widen.
const RELAY_COMMAND_PEER_SOURCES = Object.freeze(new Set([...RELAY_PEER_SOURCES, 'pool-uplink']));

// the MACHINE-principal class — "is this
// caller a pool machine at all?" — admitted by lib/lan-listener.js's LAN rule. A LAN socket
// cannot itself be a reach ingress (a different mark, a different listener), so `pool-uplink` is
// listed for what it IS rather than for what that slice can reach. Moved here from lib/lan-listener.js
// so ONE module owns every machine-principal source set; the listener imports it back.
const MACHINE_PRINCIPAL_SOURCES = Object.freeze(new Set([...RELAY_PEER_SOURCES, 'pool-uplink']));

// which shared set answers a `purpose`. `relay` is the relaying-prompt peer; `command` is
// the RELAYED-COMMAND peer; `machine` is "any machine principal at all"
// The purpose is a call-site constant, so an unknown one is a programming error.
const PURPOSE_SOURCES = new Map([
  ['relay', RELAY_PEER_SOURCES],
  ['command', RELAY_COMMAND_PEER_SOURCES],
  ['machine', MACHINE_PRINCIPAL_SOURCES],
]);

/**
 * the ONE machine-principal predicate. "Is this caller a pool machine?" — for relaying a prompt
 * (`purpose:'relay'`), for relaying a command (`'command'`), or at all (`'machine'`) — is answered
 * here, from the shared sets, never by a fresh `source === '…'` literal that drifts per credential
 * class. A deliberately narrower restriction stays a literal
 * with a `// narrow:` note instead of calling this.
 *
 * @param {{source?: string}|null|undefined} auth  the resolved auth context (or nothing).
 * @param {{purpose: 'relay'|'command'|'machine'}} opts
 * @returns {boolean} true iff `auth.source` is a member of the set `purpose` names.
 * @throws {TypeError} when `purpose` is missing or unknown (a call-site bug, never caller data).
 */
function isMachinePrincipal(auth, { purpose } = {}) {
  const sources = PURPOSE_SOURCES.get(purpose);
  if (!sources) throw new TypeError(`isMachinePrincipal: unknown purpose ${JSON.stringify(purpose)}`);
  if (!auth || typeof auth !== 'object') return false;
  return typeof auth.source === 'string' && sources.has(auth.source);
}

module.exports = {
  MACHINE_POOL_SOURCE,
  RELAY_PEER_SOURCES,
  RELAY_COMMAND_PEER_SOURCES,
  MACHINE_PRINCIPAL_SOURCES,
  isMachinePrincipal,
};
