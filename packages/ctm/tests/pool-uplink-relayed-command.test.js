'use strict';

// The relayed-command regression.
//
// A phone at the coordinator sends to a session owned by an away box. The coordinator
// forwards the SAME envelope to the box's `POST /api/remote/messages` (lib/phone-owner-route.js →
// lib/remote-machine-proxy.js forwardMachineHttp). The coordinator reaches the box over the box's POOL
// UPLINK (reach-link row `kind:'pool'`), so on the box the request resolves with `source: 'pool-uplink'`
// (lib/auth-context.js `_resolvePoolUplinkPrincipal`, ≈:470-500) — authenticated, scopes
// {'sync','peer-control'}, peerInstanceId = the coordinator's instance id. The route rule
// (lib/auth-rules/init/02.js:69, `peerControl: true`) admits it, but `freshHttpContext`
// (lib/remote-command-runtime.js) then asked `deriveRemoteCommandNamespace`, whose relay-peer arm tested
// `RELAY_PEER_SOURCES` — which did NOT name `'pool-uplink'` — so the box answered
// `{"ok":false,"error":"unauthorized","code":"unauthorized"} [401]`.
//
// `'pool-uplink'` is the SAME pool credential (`ctmpool1_…`) arriving on the reverse link; the code
// already treats it as a machine/peer principal (lib/lan-listener.js MACHINE_PRINCIPAL_SOURCES includes
// it — the uplink "carries the full plane"). This change adds the separate
// `RELAY_COMMAND_PEER_SOURCES` set so the relayed-COMMAND predicate admits it without widening
// `RELAY_PEER_SOURCES` (which lib/conversation-replica-custody.js reads).
//
// Tier: unit. No port is bound, no child process is spawned, nothing is written inside the tree.
//
// @test-inputs: ../lib/remote-command-runtime.js ../lib/remote-command-context.js ../lib/relay-peer-sources.js ../lib/remote-relay-protocol.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRemoteCommandRuntime } = require('../lib/remote-command-runtime');
const protocol = require('../lib/remote-relay-protocol');
const { deriveRemoteCommandNamespace } = require('../lib/remote-command-context');
const { RELAY_PEER_SOURCES, RELAY_COMMAND_PEER_SOURCES } = require('../lib/relay-peer-sources');
const instanceIdentityAccess = require('../lib/instance-identity-access');

const INSTANCE_ID = 'pool-uplink-box-instance';
const SESSION_ID = 'pool-uplink-session-1';
// A fixed instant so the envelope's replay window is deterministic.
const NOW = Date.parse('2026-11-19T12:00:00.000Z');
const CREATED_AT = new Date(NOW).toISOString();

// A resolved pool-uplink auth context: the shape lib/auth-context.js `_resolvePoolUplinkPrincipal`
// produces for the reverse link — source `pool-uplink`, the same {'sync','peer-control'} scopes as the
// `machine-pool`/`sync-peer-token` bearers, and the peer id the coordinator names.
function poolUplinkAuth({
  peerInstanceId = 'hub-A',
  tokenHashPrefix = 'a'.repeat(64),
  scopes = ['sync', 'peer-control'],
} = {}) {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'pool-uplink',
    transport: 'reach',
    deviceId: `machine-pool-${peerInstanceId}`,
    peerInstanceId,
    peer_instance_id: peerInstanceId,
    scopes: new Set(scopes),
    stepUpFresh: false,
    tokenLabel: 'machine-pool',
    tokenHashPrefix,
    reachGrantId: null,
    reachLinkId: 'reach-link-1',
  };
}

// The peer-equivalent `machine-pool` auth: identical but for the credential-class name (the same pool
// secret dialled directly, lib/auth-context.js resolveSyncPeerToken `ctmpool1_` branch).
function machinePoolAuth({ peerInstanceId = 'hub-A', scopes = ['sync', 'peer-control'] } = {}) {
  return { ...poolUplinkAuth({ peerInstanceId, scopes }), source: 'machine-pool' };
}

function httpRuntimeFor(auth) {
  return createRemoteCommandRuntime({
    getDb: () => { throw new Error('freshHttpContext must not touch the synchronous DB'); },
    runReadPoolOp: async () => [],
    getDbPath: () => '/fixture/pool-uplink-relayed-command.db',
    resolveAuthContext: async () => auth,
    readDeviceToken: async () => null,
    now: () => NOW,
  });
}

function withInstanceId(t) {
  const original = instanceIdentityAccess.getCachedInstanceId;
  instanceIdentityAccess.getCachedInstanceId = () => INSTANCE_ID;
  t.after(() => { instanceIdentityAccess.getCachedInstanceId = original; });
}

function httpRequest() {
  return { method: 'POST', headers: {}, ctmAuth: null };
}

function envelope(type, body = {}) {
  return { id: `pool-uplink-${type}`, type, version: 1, created_at: CREATED_AT, body: { session_id: SESSION_ID, ...body } };
}

// =============================================================================================
// (guard): the plain set did not widen; the relayed-COMMAND set carries the third source.
// =============================================================================================
test('RELAY_PEER_SOURCES stays two members; RELAY_COMMAND_PEER_SOURCES adds pool-uplink', () => {
  assert.deepEqual([...RELAY_PEER_SOURCES].sort(), ['machine-pool', 'sync-peer-token'],
    'the plain peer set (read by lib/conversation-replica-custody.js) must not widen');
  assert.deepEqual([...RELAY_COMMAND_PEER_SOURCES].sort(), ['machine-pool', 'pool-uplink', 'sync-peer-token']);
});

// =============================================================================================
// One hub, one namespace: a credential-class switch does not change the namespace, so the
// dedup/ledger that keys on it survives the pool-uplink form.
// =============================================================================================
test('a pool-uplink auth derives the SAME namespace as the machine-pool peer with the same id', () => {
  const uplink = deriveRemoteCommandNamespace(poolUplinkAuth({ peerInstanceId: 'hub-A' }), INSTANCE_ID);
  const pool = deriveRemoteCommandNamespace(machinePoolAuth({ peerInstanceId: 'hub-A' }), INSTANCE_ID);
  assert.ok(uplink && pool, 'both credential classes resolve a namespace');
  assert.equal(uplink.principalKind, 'peer');
  assert.deepEqual(uplink, pool, 'the identity is the hub, not the bearer: the namespace is identical');

  // A different peer id is a different namespace (fixture sanity).
  assert.notEqual(
    deriveRemoteCommandNamespace(poolUplinkAuth({ peerInstanceId: 'hub-B' }), INSTANCE_ID).namespaceHash,
    uplink.namespaceHash,
  );
});

// =============================================================================================
// The regression: the box's real freshHttpContext admits a pool-uplink request to
// POST /api/remote/messages.
// =============================================================================================
test('freshHttpContext admits a pool-uplink request to POST /api/remote/messages', async (t) => {
  withInstanceId(t);
  const auth = poolUplinkAuth({ peerInstanceId: 'hub-A' });
  const runtime = httpRuntimeFor(auth);
  const url = new URL('http://box.example.invalid/api/remote/messages');

  const context = await runtime.freshHttpContext(httpRequest(), url);
  assert.equal(context.ok, true,
    `a pool-uplink phone command is admitted, not 401: ${JSON.stringify(context)}`);
  assert.equal(context.actualInstanceId, INSTANCE_ID);
  assert.equal(context.namespace.principalKind, 'peer');
  assert.equal(context.namespace.namespaceHash, deriveRemoteCommandNamespace(auth, INSTANCE_ID).namespaceHash);
});

test('a pool-uplink auth WITHOUT the peer-control scope is not admitted', async (t) => {
  withInstanceId(t);
  // The route row demands the peer-control scope (peerControl:true) or the `respond` scope; a plain
  // `sync` credential holds neither, so the transport gate refuses it before the namespace check.
  const runtime = httpRuntimeFor(poolUplinkAuth({ scopes: ['sync'] }));
  const context = await runtime.freshHttpContext(httpRequest(), new URL('http://box.example.invalid/api/remote/messages'));
  assert.equal(context.ok, false);
  assert.equal(context.code, 'insufficient_scope');
  assert.equal(context.status, 403);
  // The pure predicate agrees: a sync-only pool-uplink principal is no peer at all.
  assert.equal(deriveRemoteCommandNamespace(poolUplinkAuth({ scopes: ['sync'] }), INSTANCE_ID), null);
});

// =============================================================================================
// The envelope gate: a pool-uplink peer is admitted for exactly PHONE_OWNER_ROUTED_TYPES,
// refused with `peer_action_not_routable` (403) outside it — the same as a machine-pool peer today.
// =============================================================================================
test('a pool-uplink peer is admitted for a routed type and refused outside the set', () => {
  const auth = poolUplinkAuth({ peerInstanceId: 'hub-A' });
  assert.equal(protocol.PHONE_OWNER_ROUTED_TYPES.has('session.send_message'), true, 'fixture sanity');

  const admitted = protocol.authorizeRemoteEnvelope(
    envelope('session.send_message', { text: 'hi from the phone' }), auth, NOW,
  );
  assert.equal(admitted.ok, true, `session.send_message must be admitted for a pool-uplink peer: ${JSON.stringify(admitted)}`);

  // An ENABLED type outside the routed set is refused with the peer-specific reason.
  const refused = protocol.authorizeRemoteEnvelope(envelope('instance.status'), auth, NOW);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'peer_action_not_routable');
  assert.equal(refused.status, 403);

  // Identical to a machine-pool peer today (same refusals) for the same envelope.
  assert.deepEqual(
    protocol.authorizeRemoteEnvelope(envelope('session.send_message', { text: 'hi from the phone' }), machinePoolAuth(), NOW),
    admitted,
  );
  assert.deepEqual(
    protocol.authorizeRemoteEnvelope(envelope('instance.status'), machinePoolAuth(), NOW),
    refused,
  );
});
