'use strict';

const crypto = require('crypto');
const { getResolvedEnvCredentialIdentity } = require('./auth-context');
const { hasPeerControlScope } = require('./auth-rules');
const { isVerifiedOwner } = require('./owner-policy');

function isValidIdentity(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 160
    && value === value.trim()
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}

function hasOwnerMarker(auth) {
  return auth.source === 'microsoft-owner-session'
    || auth.principal?.kind === 'owner'
    || ['ownerSessionId', 'ownerGeneration', 'ownerExpiresAt', 'ownerIdleExpiresAt']
      .some((key) => Object.prototype.hasOwnProperty.call(auth, key));
}

// The peer credential
// classes (lib/relay-peer-sources.js) are the same principal — the hub — so one predicate answers
// "is this a relaying peer, and who is it". The RELAYED-COMMAND predicate admits one more source
// than the plain peer set: `pool-uplink`, the pool credential arriving on the box's own uplink.
// RELAY_PEER_SOURCES stays exactly two members.
const { RELAY_PEER_SOURCES, RELAY_COMMAND_PEER_SOURCES } = require('./relay-peer-sources');

/**
 * The ONE relay-peer principal predicate: every box-side branch that admits a relaying
 * hub calls this instead of comparing auth.source to a peer source literal.
 *
 * A peer is `authenticated === true` AND its source is one of RELAY_COMMAND_PEER_SOURCES AND it
 * carries the peer-control scope. Identity is the peer's own `X-CTM-Sync-Peer` id (`peerInstanceId`),
 * else the token's log hash label (`'token:' + tokenHashPrefix`), else '' — no principal, nothing
 * admitted.
 *
 * @param {object|null|undefined} auth a resolved auth context (lib/auth-context.js)
 * @returns {string} the peer principal key, or '' for every non-peer auth (reach-grant, device,
 *                   owner, loopback, invalid pool, …). Never throws for absent/primitive input.
 */
function relayPeerPrincipalKey(auth) {
  if (!auth || typeof auth !== 'object' || auth.authenticated !== true) return '';
  if (!RELAY_COMMAND_PEER_SOURCES.has(auth.source)) return '';
  if (!hasPeerControlScope(auth)) return '';
  const peerInstanceId = typeof auth.peerInstanceId === 'string' ? auth.peerInstanceId : '';
  if (peerInstanceId) return peerInstanceId;
  const tokenHint = typeof auth.tokenHashPrefix === 'string' ? auth.tokenHashPrefix : '';
  return tokenHint ? `token:${tokenHint}` : '';
}

/** Convenience branch guard: is this auth a relaying peer with a principal? */
function isRelayPeer(auth) {
  return relayPeerPrincipalKey(auth) !== '';
}

function deriveRemoteCommandNamespace(auth, actualInstanceId) {
  if (!auth || typeof auth !== 'object' || auth.authenticated !== true || !isValidIdentity(actualInstanceId)) return null;

  let principalTuple;
  let principalKind;
  // the relay-peer arm asks the ONE helper (pure and total, so hoisting it above the chain is
  // inert for every other arm); the order of the arms below is unchanged.
  const relayPeerKey = relayPeerPrincipalKey(auth);
  if (hasOwnerMarker(auth)) {
    if (!isVerifiedOwner(auth) || auth.instanceId !== actualInstanceId) return null;
    principalTuple = ['owner', String(auth.ownerGeneration)];
    principalKind = 'owner';
  } else if (auth.source === 'device-token'
    && auth.isLoopback === false
    && isValidIdentity(auth.deviceId)) {
    principalTuple = ['device', auth.deviceId];
    principalKind = 'device';
  } else if (auth.source === 'env-scoped-token' && auth.isLoopback === false) {
    const digest = getResolvedEnvCredentialIdentity(auth);
    if (!digest || !/^[a-f0-9]{64}$/.test(digest)) return null;
    principalTuple = ['env', digest];
    principalKind = 'env';
  } else if (relayPeerKey) {
    // A relayed root prompt arrives on a
    // peer bearer — the env `sync-peer-token` credential, the pool member dialled with the shared
    // pool secret (`machine-pool`), or the pool credential arriving on this box's own uplink —
    // each carries the peer-control scope (lib/auth-rules.js). The
    // peer's identity is the HUB, not the bearer (relayPeerPrincipalKey), so a hub that switches
    // credential class keeps its namespace and its receipts. No principal → no namespace.
    principalTuple = ['peer', relayPeerKey];
    principalKind = 'peer';
  } else if (auth.source === 'loopback' && auth.isLoopback === true) {
    principalTuple = ['local', 'loopback'];
    principalKind = 'local';
  } else {
    return null;
  }

  const namespaceHash = crypto.createHash('sha256')
    .update(JSON.stringify(['ctm-remote-command-v2', actualInstanceId, principalTuple]))
    .digest('hex');
  return Object.freeze({ instanceId: actualInstanceId, namespaceHash, principalKind });
}

module.exports = {
  deriveRemoteCommandNamespace,
  relayPeerPrincipalKey,
  isRelayPeer,
  RELAY_PEER_SOURCES,
};
