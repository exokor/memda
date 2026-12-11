'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  cloneAuthContextForWsTicket,
  getResolvedEnvCredentialIdentity,
  parseScopedTokenEnv,
  publicAuthContext,
  revalidateResolvedEnvAuth,
  resolveAuthContext,
} = require('../lib/auth-context');
const { deriveRemoteCommandNamespace } = require('../lib/remote-command-context');
const authAccessApi = require('../lib/api/access');

let microsoftOwnerConfigApi = {};
let microsoftOidcApi = {};
try {
  microsoftOwnerConfigApi = require('../lib/microsoft-owner-config');
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}
try {
  microsoftOidcApi = require('../lib/microsoft-oidc');
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
}

function fakeReq(remoteAddress, headers = {}) {
  return { socket: { remoteAddress }, headers };
}

function resolve(req, token, extra = {}) {
  const url = extra.url || new URL('http://ctm.test/api/auth/me');
  const opts = { ...extra };
  delete opts.url;
  return resolveAuthContext(req, url, {
    config: { token: 'legacy-token' },
    getAuthToken: () => token,
    isLocalhost: (r) => r.socket.remoteAddress === '127.0.0.1',
    ...opts,
  });
}

function ownerAuth(overrides = {}) {
  return {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    instanceId: 'instance-a',
    ownerSessionId: 'owner-session-a',
    ownerGeneration: 3,
    ...overrides,
  };
}

function envTokenAuth(token, label = 'shared-label', scopes = ['read']) {
  const previous = process.env.CTM_AUTH_TEST_TOKENS;
  process.env.CTM_AUTH_TEST_TOKENS = JSON.stringify({ [token]: { label, scopes } });
  try {
    return resolve(fakeReq('198.51.100.20'), token);
  } finally {
    if (previous === undefined) delete process.env.CTM_AUTH_TEST_TOKENS;
    else process.env.CTM_AUTH_TEST_TOKENS = previous;
  }
}

function resolverDeviceAuth(overrides = {}) {
  return resolve(fakeReq('198.51.100.44'), 'resolver-device-token', {
    resolveDeviceToken: () => ({
      authenticated: true,
      deviceId: 'resolver-device-id',
      scopes: new Set(['respond']),
      stepUpFresh: false,
      tokenLabel: 'Resolver Device',
      transport: 'remote',
      source: 'device-token',
      tokenHashPrefix: 'log-prefix-only',
      ...overrides,
    }),
  });
}

function actualDeviceTokenAuth(token, deviceId = 'device-proof-auth-id', overrides = {}) {
  return resolve(fakeReq('198.51.100.45'), token, {
    resolveDeviceToken: () => ({
      authenticated: true,
      deviceId,
      scopes: new Set(['respond']),
      stepUpFresh: false,
      tokenLabel: 'Device proof auth',
      transport: 'remote',
      source: 'device-token',
      tokenHashPrefix: 'same-short-hint',
      ...overrides,
    }),
  });
}

test('remote command namespace binds verified owners to instance and generation, not session or label', () => {
  const originalAuth = ownerAuth({ displayLabel: 'Desktop' });
  const originalAuthJson = JSON.stringify(originalAuth);
  const first = deriveRemoteCommandNamespace(originalAuth, 'instance-a');
  const relogin = deriveRemoteCommandNamespace(ownerAuth({ ownerSessionId: 'owner-session-b', displayLabel: 'Phone' }), 'instance-a');
  const renewed = deriveRemoteCommandNamespace(ownerAuth({ ownerGeneration: 4 }), 'instance-a');
  const otherInstance = deriveRemoteCommandNamespace(ownerAuth({ instanceId: 'instance-b' }), 'instance-b');

  assert.deepEqual(first, relogin);
  assert.notEqual(first.namespaceHash, renewed.namespaceHash);
  assert.notEqual(first.namespaceHash, otherInstance.namespaceHash);
  assert.deepEqual(Object.keys(first).sort(), ['instanceId', 'namespaceHash', 'principalKind']);
  assert.deepEqual(first, {
    instanceId: 'instance-a',
    namespaceHash: crypto.createHash('sha256').update(JSON.stringify([
      'ctm-remote-command-v2', 'instance-a', ['owner', '3'],
    ])).digest('hex'),
    principalKind: 'owner',
  });
  assert.equal(Object.isFrozen(first), true);
  assert.equal(JSON.stringify(originalAuth), originalAuthJson);
  assert.equal(first.namespaceHash.length, 64);
  assert.match(first.namespaceHash, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(first).includes('owner-session'), false);
});

test('remote command namespace rejects owner markers unless the verified owner is bound to the exact instance', () => {
  const invalidOwners = [
    ownerAuth({ authenticated: false }),
    ownerAuth({ instanceId: 'instance-b' }),
    ownerAuth({ source: 'device-token' }),
    { authenticated: true, source: 'microsoft-owner-session', ownerGeneration: 3 },
    { authenticated: true, principal: { kind: 'owner' }, source: 'device-token' },
    { authenticated: true, ownerSessionId: 'owner-session-a', source: 'device-token' },
  ];
  for (const auth of invalidOwners) {
    assert.equal(deriveRemoteCommandNamespace(auth, 'instance-a'), null);
  }
});

test('remote command namespace separates device IDs and requires exact trusted source', () => {
  const device = (overrides = {}) => ({
    authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-a', ...overrides,
  });
  const first = deriveRemoteCommandNamespace(device(), 'instance-a');
  const otherDevice = deriveRemoteCommandNamespace(device({ deviceId: 'phone-b' }), 'instance-a');
  assert.notEqual(first.namespaceHash, otherDevice.namespaceHash);
  assert.equal(first.principalKind, 'device');
  assert.ok(deriveRemoteCommandNamespace(device({ deviceId: 'd'.repeat(160) }), 'instance-a'));
  for (const auth of [
    device({ source: 'unknown' }),
    device({ source: 'sync-peer-token' }),
    device({ source: 'device-token', isLoopback: true }),
    device({ authenticated: false }),
    device({ deviceId: ' phone-a' }),
    device({ deviceId: 'phone\u0000a' }),
    device({ deviceId: 'x'.repeat(161) }),
  ]) assert.equal(deriveRemoteCommandNamespace(auth, 'instance-a'), null);
});

test('remote command namespace uses exact env-token branding and the full private digest', () => {
  const first = envTokenAuth('env-secret-one');
  const second = envTokenAuth('env-secret-two');
  first.tokenHashPrefix = 'same-log-prefix';
  second.tokenHashPrefix = 'same-log-prefix';
  const firstIdentity = getResolvedEnvCredentialIdentity(first);
  const secondIdentity = getResolvedEnvCredentialIdentity(second);
  assert.match(firstIdentity, /^[a-f0-9]{64}$/);
  assert.notEqual(firstIdentity, secondIdentity);

  const firstNamespace = deriveRemoteCommandNamespace(first, 'instance-a');
  const secondNamespace = deriveRemoteCommandNamespace(second, 'instance-a');
  assert.notEqual(firstNamespace.namespaceHash, secondNamespace.namespaceHash);
  assert.equal(firstNamespace.principalKind, 'env');
  assert.equal(JSON.stringify(publicAuthContext(first)).includes(firstIdentity), false);
  assert.equal(JSON.stringify(publicAuthContext(first)).includes('env-secret-one'), false);
  assert.equal(JSON.stringify(first).includes(firstIdentity), false);
  assert.equal(deriveRemoteCommandNamespace({ ...first }, 'instance-a'), null);
  assert.equal(deriveRemoteCommandNamespace({ authenticated: true, isLoopback: false, source: 'env-scoped-token', deviceId: first.deviceId }, 'instance-a'), null);
  assert.equal(deriveRemoteCommandNamespace({ ...first, isLoopback: true }, 'instance-a'), null);

  const brandedDeviceId = first.deviceId;
  first.deviceId = 'env-mutated-original';
  assert.equal(getResolvedEnvCredentialIdentity(first), null);
  assert.equal(deriveRemoteCommandNamespace(first, 'instance-a'), null);
  first.deviceId = brandedDeviceId;
  assert.equal(getResolvedEnvCredentialIdentity(first), firstIdentity);
  assert.equal(deriveRemoteCommandNamespace(first, 'instance-a').namespaceHash, firstNamespace.namespaceHash);

  const changed = { ...first, deviceId: 'env-mutated' };
  assert.equal(getResolvedEnvCredentialIdentity(changed), null);
  assert.equal(deriveRemoteCommandNamespace(changed, 'instance-a'), null);
  first.authenticated = false;
  assert.equal(getResolvedEnvCredentialIdentity(first), null);
  assert.equal(deriveRemoteCommandNamespace(first, 'instance-a'), null);
});

// A relayed root prompt arrives
// on the sync peer bearer. The namespace must bind to the PEER's own identity (`X-CTM-Sync-Peer`),
// fall back to the token's log hash when the single-token form names no peer, and refuse a peer
// credential that carries no identity at all.
function peerControlAuth({ peerId = 'hub-laptop', token = 'peer-bearer-token', scopes = null } = {}) {
  const env = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [peerId]: token }) };
  const auth = resolveAuthContext({
    method: 'GET',
    url: '/ws',
    headers: { host: 'box.example:3456', authorization: `Bearer ${token}`, 'x-ctm-sync-peer': peerId },
    socket: { remoteAddress: '203.0.113.9' },
  }, new URL('http://box.example:3456/ws'), {
    config: {},
    env,
    getAuthToken: (req) => (/^bearer\s+(\S+)/i.exec(String(req?.headers?.authorization || '')) || [])[1] || null,
    isLocalhost: () => false,
  });
  return scopes ? { ...auth, scopes: new Set(scopes) } : auth;
}

test('remote command namespace binds a peer-control principal to the peer identity, not its token', () => {
  const peer = peerControlAuth();
  assert.equal(peer.authenticated, true);
  assert.equal(peer.source, 'sync-peer-token');
  assert.equal(peer.isLoopback, false);
  assert.equal(peer.peerInstanceId, 'hub-laptop');

  const namespace = deriveRemoteCommandNamespace(peer, 'instance-a');
  assert.ok(namespace, 'a peer-control peer derives a namespace');
  assert.equal(namespace.principalKind, 'peer');
  assert.equal(namespace.namespaceHash.length, 64);
  assert.deepEqual(namespace, {
    instanceId: 'instance-a',
    namespaceHash: crypto.createHash('sha256').update(JSON.stringify([
      'ctm-remote-command-v2', 'instance-a', ['peer', 'hub-laptop'],
    ])).digest('hex'),
    principalKind: 'peer',
  });

  // Two different peers are two different principals...
  const otherPeer = peerControlAuth({ peerId: 'hub-phone', token: 'peer-bearer-token' });
  assert.notEqual(deriveRemoteCommandNamespace(otherPeer, 'instance-a').namespaceHash, namespace.namespaceHash);
  // ...and the same peer on another instance is another namespace.
  assert.notEqual(deriveRemoteCommandNamespace(peer, 'instance-b').namespaceHash, namespace.namespaceHash);
  // The peer's namespace never leaks its bearer: only the peer id is in the tuple.
  assert.equal(JSON.stringify(namespace).includes('peer-bearer-token'), false);
});

test('remote command namespace refuses a peer credential with no peer id and no token identity, and a sync-only bearer', () => {
  const peer = peerControlAuth();
  // The single-token form names no peer: the token's log hash is the only label, so it is used.
  const unnamed = { ...peer, peerInstanceId: '', peer_instance_id: '', tokenHashPrefix: 'deadbeefdeadbeef' };
  const viaToken = deriveRemoteCommandNamespace(unnamed, 'instance-a');
  assert.ok(viaToken, 'a peer with only a token hash still derives a namespace');
  assert.equal(viaToken.principalKind, 'peer');
  assert.deepEqual(viaToken, {
    instanceId: 'instance-a',
    namespaceHash: crypto.createHash('sha256').update(JSON.stringify([
      'ctm-remote-command-v2', 'instance-a', ['peer', 'token:deadbeefdeadbeef'],
    ])).digest('hex'),
    principalKind: 'peer',
  });

  for (const auth of [
    { ...unnamed, tokenHashPrefix: '' },
    { ...unnamed, tokenHashPrefix: undefined },
    // A `sync`-only bearer is not the peer-control capability (it never reaches the relay's rows).
    { ...peer, scopes: new Set(['sync']) },
    { ...peer, authenticated: false },
  ]) {
    assert.equal(deriveRemoteCommandNamespace(auth, 'instance-a'), null);
  }
});

test('server device credential proof transfers across ticket clones without entering auth JSON', () => {
  const {
    captureDeviceCredentialProof,
    getDeviceCredentialProof,
    transferDeviceCredentialProof,
  } = require('../lib/ws-device-credential-proof');
  const token = 'actual-inbound-device-credential';
  const stepUpToken = 'actual-step-up-cookie-token';
  const auth = resolverDeviceAuth();
  const authKeys = Object.keys(auth).sort();
  captureDeviceCredentialProof(auth, { token, stepUpToken });
  const originalProof = getDeviceCredentialProof(auth);
  assert.equal(originalProof.deviceId, auth.deviceId);
  assert.equal(originalProof.credentialDigest, crypto.createHash('sha256').update(token).digest('hex'));
  assert.equal(originalProof.stepUpDigest, crypto.createHash('sha256').update(stepUpToken).digest('hex'));
  assert.equal(Object.isFrozen(originalProof), true);
  assert.deepEqual(Object.keys(auth).sort(), authKeys, 'capture adds no enumerable proof field');
  assert.equal(JSON.stringify(auth).includes(token), false);
  assert.equal(JSON.stringify(auth).includes(stepUpToken), false);
  assert.equal(JSON.stringify(auth).includes(originalProof.credentialDigest), false);
  assert.equal(JSON.stringify(auth).includes(originalProof.stepUpDigest), false);

  const ticketClone = { ...auth, scopes: new Set(auth.scopes) };
  transferDeviceCredentialProof(auth, ticketClone);
  const consumedClone = { ...ticketClone, scopes: new Set(ticketClone.scopes) };
  transferDeviceCredentialProof(ticketClone, consumedClone);
  const consumedProof = getDeviceCredentialProof(consumedClone);
  assert.notEqual(consumedClone, ticketClone);
  assert.notEqual(consumedClone.scopes, ticketClone.scopes);
  assert.deepEqual(consumedProof, originalProof);
  assert.equal(JSON.stringify(consumedClone).includes(token), false);
  assert.equal(JSON.stringify(consumedClone).includes(stepUpToken), false);
  assert.equal(JSON.stringify(consumedClone).includes(originalProof.credentialDigest), false);
  assert.equal(getDeviceCredentialProof({ ...consumedClone }), null);
  assert.equal(getDeviceCredentialProof(publicAuthContext(consumedClone)), null);
  assert.equal(getDeviceCredentialProof(resolverDeviceAuth()), null);

  const emptyCredentialAuth = resolverDeviceAuth();
  captureDeviceCredentialProof(emptyCredentialAuth, { token: '', stepUpToken });
  assert.equal(getDeviceCredentialProof(emptyCredentialAuth), null, 'empty credentials cannot produce a proof');
  for (const mutate of [
    (value) => { value.authenticated = false; },
    (value) => { value.source = 'env-scoped-token'; },
    (value) => { value.isLoopback = true; },
    (value) => { value.deviceId = 'changed-device-id'; },
    (value) => { value.ownerSessionId = 'owner-marker'; },
  ]) {
    const changed = resolverDeviceAuth();
    captureDeviceCredentialProof(changed, { token, stepUpToken });
    mutate(changed);
    assert.equal(getDeviceCredentialProof(changed), null);
    const changedClone = { ...changed, scopes: new Set(changed.scopes) };
    transferDeviceCredentialProof(changed, changedClone);
    assert.equal(getDeviceCredentialProof(changedClone), null);
  }
});

test('device credential proof transfer remains a private clone-only capture capability', () => {
  const {
    captureDeviceCredentialProof,
    getDeviceCredentialProof,
    transferDeviceCredentialProof,
  } = require('../lib/ws-device-credential-proof');
  const token = 'resolver-captured-device-token';
  const stepUpToken = 'resolver-captured-step-up-cookie';
  const actualAuth = actualDeviceTokenAuth(token);
  captureDeviceCredentialProof(actualAuth, { token, stepUpToken });
  const firstProof = getDeviceCredentialProof(actualAuth);
  assert.equal(firstProof.credentialDigest, crypto.createHash('sha256').update(token, 'utf8').digest('hex'));
  assert.equal(firstProof.stepUpDigest, crypto.createHash('sha256').update(stepUpToken, 'utf8').digest('hex'));

  const clonedAuth = { ...actualAuth, scopes: new Set(actualAuth.scopes) };
  transferDeviceCredentialProof(actualAuth, clonedAuth);
  assert.equal(getDeviceCredentialProof(clonedAuth).credentialDigest, firstProof.credentialDigest);
  assert.equal(getDeviceCredentialProof(clonedAuth).stepUpDigest, firstProof.stepUpDigest);
  const serialized = JSON.stringify({ ...clonedAuth });
  assert.equal(serialized.includes(token), false);
  assert.equal(serialized.includes(stepUpToken), false);
  assert.equal(serialized.includes(firstProof.credentialDigest), false);
  assert.equal(getDeviceCredentialProof(JSON.parse(serialized)), null);
  assert.equal(getDeviceCredentialProof({ ...clonedAuth }), null);

  for (const mutate of [
    (auth) => { auth.authenticated = false; },
    (auth) => { auth.source = 'env-scoped-token'; },
    (auth) => { auth.deviceId = 'rotated-device'; },
    (auth) => { auth.isLoopback = true; },
    (auth) => { auth.ownerGeneration = 7; },
  ]) {
    const mutated = actualDeviceTokenAuth(token);
    captureDeviceCredentialProof(mutated, { token, stepUpToken });
    mutate(mutated);
    assert.equal(getDeviceCredentialProof(mutated), null);
    const invalidClone = { ...mutated, scopes: new Set(mutated.scopes) };
    transferDeviceCredentialProof(mutated, invalidClone);
    assert.equal(getDeviceCredentialProof(invalidClone), null);
  }
  const emptyTokenAuth = actualDeviceTokenAuth('not-captured');
  captureDeviceCredentialProof(emptyTokenAuth, { token: '', stepUpToken });
  assert.equal(getDeviceCredentialProof(emptyTokenAuth), null);
});

test('WebSocket ticket auth clone preserves only genuine remote ENV resolver branding', () => {
  const original = envTokenAuth('ws-ticket-env-secret', 'ticket display', ['read']);
  const identity = getResolvedEnvCredentialIdentity(original);
  const originalNamespace = deriveRemoteCommandNamespace(original, 'instance-a');
  const ticketClone = cloneAuthContextForWsTicket(original);
  assert.notEqual(ticketClone, original);
  assert.notEqual(ticketClone.scopes, original.scopes);
  assert.deepEqual(ticketClone.scopes, original.scopes);
  assert.equal(getResolvedEnvCredentialIdentity(ticketClone), identity);
  assert.deepEqual(deriveRemoteCommandNamespace(ticketClone, 'instance-a'), originalNamespace);
  assert.equal(JSON.stringify(ticketClone).includes(identity), false);
  assert.equal(JSON.stringify(ticketClone).includes('ws-ticket-env-secret'), false);
  assert.equal(JSON.stringify(ticketClone).includes(originalNamespace.namespaceHash), false);

  const consumedClone = cloneAuthContextForWsTicket(ticketClone);
  assert.notEqual(consumedClone, ticketClone);
  assert.notEqual(consumedClone.scopes, ticketClone.scopes);
  assert.deepEqual(consumedClone.scopes, ticketClone.scopes);
  assert.equal(getResolvedEnvCredentialIdentity(consumedClone), identity);
  assert.deepEqual(deriveRemoteCommandNamespace(consumedClone, 'instance-a'), originalNamespace);
  const originalPublicAuth = publicAuthContext(original);
  const consumedPublicAuth = publicAuthContext(consumedClone);
  assert.equal(consumedPublicAuth.privateStatePrincipalId, originalPublicAuth.privateStatePrincipalId);
  assert.equal(consumedPublicAuth.tokenLabel, originalPublicAuth.tokenLabel);
  assert.equal(JSON.stringify(consumedClone).includes(identity), false);
  assert.equal(JSON.stringify(consumedClone).includes('ws-ticket-env-secret'), false);
  assert.equal(JSON.stringify(consumedClone).includes(originalNamespace.namespaceHash), false);
  const spreadConsumedClone = { ...consumedClone };
  assert.equal(getResolvedEnvCredentialIdentity(spreadConsumedClone), null);
  assert.equal(deriveRemoteCommandNamespace(spreadConsumedClone, 'instance-a'), null);

  for (const invalid of [
    { ...original },
    publicAuthContext(original),
    { ...original, deviceId: 'env-mutated-device' },
  ]) {
    assert.equal(getResolvedEnvCredentialIdentity(cloneAuthContextForWsTicket(invalid)), null);
  }

  for (const mutate of [
    (auth) => { auth.authenticated = false; },
    (auth) => { auth.source = 'device-token'; },
    (auth) => { auth.deviceId = 'env-mutated-device'; },
    (auth) => { auth.isLoopback = true; },
    (auth) => { auth.principal = { kind: 'owner' }; },
    (auth) => { auth.ownerSessionId = 'owner-session'; },
  ]) {
    const mutated = envTokenAuth('ws-ticket-mutated-secret');
    mutate(mutated);
    assert.equal(getResolvedEnvCredentialIdentity(cloneAuthContextForWsTicket(mutated)), null);
  }

  const owner = ownerAuth();
  const ownerClone = cloneAuthContextForWsTicket(owner);
  assert.equal(getResolvedEnvCredentialIdentity(ownerClone), null);
  assert.notEqual(ownerClone.scopes, owner.scopes, 'ticket clone returns a fresh scopes Set');
});

test('ENV socket auth revalidation follows the current exact configured credential and scopes', () => {
  const token = 'ws-refresh-env-secret';
  const original = envTokenAuth(token, 'original display', ['read']);
  const originalIdentity = getResolvedEnvCredentialIdentity(original);
  original.scopes = new Set(['admin']);
  original.tokenLabel = 'caller-mutated label';
  original.stepUpFresh = true;

  const currentTokens = parseScopedTokenEnv(JSON.stringify({
    [token]: { label: 'fresh display', scopes: ['admin'] },
  }));
  const refreshed = revalidateResolvedEnvAuth(original, { scopedTokens: currentTokens });
  assert.notEqual(refreshed, original);
  assert.notEqual(refreshed.scopes, original.scopes);
  assert.equal(refreshed.authenticated, true);
  assert.equal(refreshed.isLoopback, false);
  assert.equal(refreshed.transport, 'remote');
  assert.equal(refreshed.source, 'env-scoped-token');
  assert.equal(refreshed.deviceId, original.deviceId);
  assert.equal(refreshed.tokenLabel, 'fresh display');
  assert.equal(refreshed.stepUpFresh, false);
  assert.deepEqual(refreshed.scopes, currentTokens.get(token).scopes);
  assert.equal(refreshed.scopes.has('sync'), false, 'admin expansion keeps the existing sync exclusion');
  assert.equal(getResolvedEnvCredentialIdentity(refreshed), originalIdentity);
  assert.equal(publicAuthContext(refreshed).privateStatePrincipalId,
    publicAuthContext(original).privateStatePrincipalId);
  assert.equal(deriveRemoteCommandNamespace(refreshed, 'instance-a').namespaceHash,
    deriveRemoteCommandNamespace(original, 'instance-a').namespaceHash);
  assert.equal(JSON.stringify(refreshed).includes(token), false);
  assert.equal(JSON.stringify(refreshed).includes(originalIdentity), false);

  const changedScopes = revalidateResolvedEnvAuth(original, {
    scopedTokens: parseScopedTokenEnv(JSON.stringify({ [token]: { label: 'read removed', scopes: ['respond'] } })),
  });
  assert.equal(changedScopes.tokenLabel, 'read removed');
  assert.deepEqual(changedScopes.scopes, new Set(['respond']));
  assert.equal(changedScopes.scopes.has('read'), false);

  assert.equal(revalidateResolvedEnvAuth(original, { scopedTokens: parseScopedTokenEnv('{}') }), null,
    'removing the configured token denies its old context');
  assert.equal(revalidateResolvedEnvAuth(original, {
    scopedTokens: parseScopedTokenEnv(JSON.stringify({ 'different-secret': { label: 'fresh display', scopes: ['admin'] } })),
  }), null, 'a different secret with the same display metadata cannot replace the credential');
  assert.equal(revalidateResolvedEnvAuth({ ...original }, { scopedTokens: currentTokens }), null,
    'a serialized or spread context carries no resolver provenance');
});

test('public auth context exposes only a domain-separated cache principal for genuine remote env credentials', () => {
  const first = envTokenAuth('cache-env-secret', 'display-a');
  const sameCredential = envTokenAuth('cache-env-secret', 'display-b');
  const otherCredential = envTokenAuth('other-cache-env-secret', 'display-a');
  const digest = getResolvedEnvCredentialIdentity(first);
  const expected = crypto.createHash('sha256').update(JSON.stringify([
    'ctm-private-state-principal-v1', 'env', digest,
  ])).digest('hex');

  assert.equal(publicAuthContext(first).privateStatePrincipalId, expected);
  assert.equal(publicAuthContext(sameCredential).privateStatePrincipalId, expected);
  assert.notEqual(publicAuthContext(otherCredential).privateStatePrincipalId, expected);
  assert.notEqual(publicAuthContext(first).privateStatePrincipalId, digest);
  assert.equal(JSON.stringify(publicAuthContext(first)).includes(digest), false);
  assert.equal(JSON.stringify(publicAuthContext(first)).includes('cache-env-secret'), false);
  assert.equal(publicAuthContext({ ...first }).privateStatePrincipalId, undefined);
  assert.equal(publicAuthContext({ ...first, source: 'device-token' }).privateStatePrincipalId, undefined);
  assert.equal(publicAuthContext({ ...first, isLoopback: true }).privateStatePrincipalId, undefined);
  assert.equal(publicAuthContext({ ...first, principal: { kind: 'owner' } }).privateStatePrincipalId, undefined);
  const originalDeviceId = first.deviceId;
  first.deviceId = 'mutated';
  assert.equal(publicAuthContext(first).privateStatePrincipalId, undefined);
  first.deviceId = originalDeviceId;
  first.source = 'device-token';
  assert.equal(publicAuthContext(first).privateStatePrincipalId, undefined);
});

test('GET auth me is no-store for every principal and preserves device cookie refresh', () => {
  authAccessApi.configure({
    getTokenFromCookie: req => req.cookieToken || null,
    tokenCookie: (token, secure) => `ctm_auth=${token}; Secure=${secure}`,
    requestIsHttpsForMobileAuth: () => true,
    publicAuthContext,
  });
  const principals = [
    { authenticated: true, source: 'env-scoped-token', isLoopback: false },
    { authenticated: true, source: 'device-token', isLoopback: false },
    { authenticated: true, source: 'loopback', isLoopback: true },
    ownerAuth(),
    { authenticated: false, source: 'missing-token', isLoopback: false },
  ];
  for (const ctmAuth of principals) {
    let headers;
    let body;
    authAccessApi.handleAuthMe({ ctmAuth, cookieToken: ctmAuth.source === 'device-token' ? 'refresh-me' : null }, {
      writeHead(status, value) { assert.equal(status, 200); headers = value; },
      end(value) { body = value; },
    });
    assert.equal(headers['Cache-Control'], 'no-store');
    assert.equal(headers['Referrer-Policy'], ctmAuth.principal?.kind === 'owner' ? 'no-referrer' : undefined);
    assert.equal(headers['Set-Cookie'], ctmAuth.source === 'device-token' ? 'ctm_auth=refresh-me; Secure=true' : undefined);
    assert.deepEqual(Object.keys(JSON.parse(body)), ['auth']);
  }
});

test('remote command namespace accepts only exact authenticated local loopback contexts', () => {
  const valid = { authenticated: true, isLoopback: true, source: 'loopback', deviceId: 'loopback' };
  const namespace = deriveRemoteCommandNamespace(valid, 'instance-a');
  assert.equal(namespace.principalKind, 'local');
  assert.notEqual(namespace.namespaceHash, deriveRemoteCommandNamespace({ ...valid }, 'instance-b').namespaceHash);
  for (const auth of [
    { ...valid, source: 'device-token' },
    { ...valid, isLoopback: false },
    { ...valid, authenticated: false },
    { ...valid, principal: { kind: 'owner' } },
  ]) assert.equal(deriveRemoteCommandNamespace(auth, 'instance-a'), null);
});

test('remote command namespace rejects invalid actual instance IDs and malformed principals', () => {
  const validDevice = { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-a' };
  for (const instanceId of [undefined, null, 1, '', ' ', ' instance-a', 'instance-a ', 'x'.repeat(161), 'instance\u0000a', `instance\u007fa`]) {
    assert.equal(deriveRemoteCommandNamespace(validDevice, instanceId), null);
  }
  assert.ok(deriveRemoteCommandNamespace(validDevice, 'i'.repeat(160)));
  assert.equal(deriveRemoteCommandNamespace(null, 'instance-a'), null);
});

test('resolveAuthContext grants loopback all scopes without a token', () => {
  const auth = resolve(fakeReq('127.0.0.1'), null);
  assert.equal(auth.authenticated, true);
  assert.equal(auth.isLoopback, true);
  assert.deepEqual(publicAuthContext(auth).scopes, ['admin', 'create', 'read', 'respond', 'sync']);
});

test('resolveAuthContext rejects legacy config token for remote access', () => {
  const auth = resolve(fakeReq('10.0.0.5'), 'legacy-token');
  assert.equal(auth.authenticated, false);
  assert.equal(auth.isLoopback, false);
  assert.equal(auth.source, 'legacy-remote-disabled');
});

test('resolveAuthContext rejects missing and wrong remote token', () => {
  assert.equal(resolve(fakeReq('10.0.0.5'), null).authenticated, false);
  assert.equal(resolve(fakeReq('10.0.0.5'), 'wrong').authenticated, false);
});

test('parseScopedTokenEnv supports JSON scoped test tokens', () => {
  const map = parseScopedTokenEnv(JSON.stringify({
    'read-token': ['read'],
    'respond-token': { label: 'phone', scopes: ['read', 'respond'] },
    'admin-token': ['admin'],
  }));
  assert.deepEqual(Array.from(map.get('read-token').scopes).sort(), ['read']);
  assert.equal(map.get('respond-token').label, 'phone');
  assert.deepEqual(Array.from(map.get('respond-token').scopes).sort(), ['read', 'respond']);
  assert.deepEqual(Array.from(map.get('admin-token').scopes).sort(), ['admin', 'create', 'read', 'respond']);
});

test('resolveAuthContext honors scoped env tokens', () => {
  const prev = process.env.CTM_AUTH_TEST_TOKENS;
  process.env.CTM_AUTH_TEST_TOKENS = JSON.stringify({ 'read-token': ['read'] });
  try {
    const auth = resolve(fakeReq('10.0.0.5'), 'read-token');
    assert.equal(auth.authenticated, true);
    assert.equal(auth.source, 'env-scoped-token');
    assert.deepEqual(publicAuthContext(auth).scopes, ['read']);
  } finally {
    if (prev === undefined) delete process.env.CTM_AUTH_TEST_TOKENS;
    else process.env.CTM_AUTH_TEST_TOKENS = prev;
  }
});

// The peer bearer keeps `sync`
// (unchanged, /api/sync/* still works) and now ALSO carries the machine-to-machine
// `peer-control` capability, which authorizes only the rule rows that declare it. The identity
// facts asserted below (source/stepUpFresh) are deliberately unchanged.
test('resolveAuthContext grants peer token sync + peer-control scope only', () => {
  const prevToken = process.env.CTM_SYNC_PEER_TOKEN;
  const prevAllowlist = process.env.CTM_SYNC_PEER_ALLOWLIST;
  process.env.CTM_SYNC_PEER_TOKEN = 'peer-secret';
  delete process.env.CTM_SYNC_PEER_ALLOWLIST;
  try {
    const auth = resolve(
      fakeReq('10.0.0.5'),
      'peer-secret',
      { url: new URL('http://ctm.test/api/sync/apply') }
    );
    assert.equal(auth.authenticated, true);
    assert.equal(auth.source, 'sync-peer-token');
    assert.equal(auth.stepUpFresh, false);
    assert.deepEqual(publicAuthContext(auth).scopes, ['peer-control', 'sync']);
    assert.equal(auth.scopes.has('admin'), false, 'the peer stays a non-admin machine credential');
  } finally {
    if (prevToken === undefined) delete process.env.CTM_SYNC_PEER_TOKEN;
    else process.env.CTM_SYNC_PEER_TOKEN = prevToken;
    if (prevAllowlist === undefined) delete process.env.CTM_SYNC_PEER_ALLOWLIST;
    else process.env.CTM_SYNC_PEER_ALLOWLIST = prevAllowlist;
  }
});

test('resolveAuthContext binds peer token to sync peer allowlist when configured', () => {
  const prevToken = process.env.CTM_SYNC_PEER_TOKEN;
  const prevAllowlist = process.env.CTM_SYNC_PEER_ALLOWLIST;
  process.env.CTM_SYNC_PEER_TOKEN = 'peer-secret';
  process.env.CTM_SYNC_PEER_ALLOWLIST = 'peer-a,peer-b';
  try {
    const allowed = resolve(fakeReq('10.0.0.5', { 'x-ctm-sync-peer': 'peer-a' }), 'peer-secret');
    assert.equal(allowed.authenticated, true);
    assert.equal(allowed.source, 'sync-peer-token');

    const denied = resolve(fakeReq('10.0.0.5', { 'x-ctm-sync-peer': 'peer-z' }), 'peer-secret');
    assert.equal(denied.authenticated, false);
    assert.equal(denied.source, 'sync-peer-not-allowed');
  } finally {
    if (prevToken === undefined) delete process.env.CTM_SYNC_PEER_TOKEN;
    else process.env.CTM_SYNC_PEER_TOKEN = prevToken;
    if (prevAllowlist === undefined) delete process.env.CTM_SYNC_PEER_ALLOWLIST;
    else process.env.CTM_SYNC_PEER_ALLOWLIST = prevAllowlist;
  }
});

test('resolveAuthContext supports per-peer sync tokens', () => {
  const prevToken = process.env.CTM_SYNC_PEER_TOKEN;
  const prevTokens = process.env.CTM_SYNC_PEER_TOKENS;
  const prevAllowlist = process.env.CTM_SYNC_PEER_ALLOWLIST;
  delete process.env.CTM_SYNC_PEER_TOKEN;
  process.env.CTM_SYNC_PEER_TOKENS = 'peer-a=secret-a,peer-b=secret-b';
  delete process.env.CTM_SYNC_PEER_ALLOWLIST;
  try {
    const allowed = resolve(fakeReq('10.0.0.5', { 'x-ctm-sync-peer': 'peer-a' }), 'secret-a');
    assert.equal(allowed.authenticated, true);
    assert.equal(allowed.peerInstanceId, 'peer-a');
    assert.equal(allowed.deviceId, 'sync-peer-peer-a');

    const wrongPeer = resolve(fakeReq('10.0.0.5', { 'x-ctm-sync-peer': 'peer-b' }), 'secret-a');
    assert.equal(wrongPeer.authenticated, false);
    assert.equal(wrongPeer.source, 'invalid-token');

    const missingPeer = resolve(fakeReq('10.0.0.5'), 'secret-a');
    assert.equal(missingPeer.authenticated, false);
    assert.equal(missingPeer.source, 'sync-peer-id-required');
  } finally {
    if (prevToken === undefined) delete process.env.CTM_SYNC_PEER_TOKEN;
    else process.env.CTM_SYNC_PEER_TOKEN = prevToken;
    if (prevTokens === undefined) delete process.env.CTM_SYNC_PEER_TOKENS;
    else process.env.CTM_SYNC_PEER_TOKENS = prevTokens;
    if (prevAllowlist === undefined) delete process.env.CTM_SYNC_PEER_ALLOWLIST;
    else process.env.CTM_SYNC_PEER_ALLOWLIST = prevAllowlist;
  }
});

test('resolveAuthContext delegates remote device tokens to the device resolver', () => {
  const auth = resolve(fakeReq('198.51.100.12'), 'device-token', {
    resolveDeviceToken: (token, req) => ({
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-1',
      scopes: new Set(['read', 'respond']),
      stepUpFresh: true,
      stepUpSessionHashPrefix: 'abc123def456',
      tokenLabel: 'Owner iPhone',
      transport: 'tailscale',
      source: 'device-token',
      hardExpiresAt: 2000,
      repairSoon: true,
      seen: [token, req.socket.remoteAddress],
    }),
  });
  assert.equal(auth.authenticated, true);
  assert.equal(auth.deviceId, 'device-1');
  assert.equal(auth.source, 'device-token');
  assert.equal(auth.stepUpFresh, true);
  assert.equal(auth.stepUpSessionHashPrefix, 'abc123def456');
  assert.equal(auth.hardExpiresAt, 2000);
  assert.equal(auth.repairSoon, true);
  assert.equal(publicAuthContext(auth).hardExpiresAt, 2000);
  assert.equal(publicAuthContext(auth).repairSoon, true);
  assert.deepEqual(publicAuthContext(auth).scopes, ['read', 'respond']);
});

test('owner request context preserves failed-cookie precedence and never falls back on authority errors', async () => {
  const { resolveOwnerRequestContext } = require('../lib/microsoft-owner-server');
  const req = { headers: {} };
  const url = new URL('https://owner.example.com/api/auth/me');
  const legacy = { authenticated: true, isLoopback: true };
  let legacyCalls = 0;
  const authenticateLegacy = (receivedReq, receivedUrl) => {
    assert.equal(receivedReq, req);
    assert.equal(receivedUrl, url);
    legacyCalls += 1;
    return legacy;
  };
  assert.equal(await resolveOwnerRequestContext(null, req, url, authenticateLegacy), legacy);
  assert.equal(await resolveOwnerRequestContext({ authenticateRequest: async () => null }, req, url, authenticateLegacy), legacy);
  for (const authenticated of [true, false]) {
    const owner = { authenticated, source: 'microsoft-owner-session' };
    assert.equal(await resolveOwnerRequestContext({ authenticateRequest: async () => owner }, req, url, authenticateLegacy), owner);
  }
  await assert.rejects(resolveOwnerRequestContext({ authenticateRequest: async () => { throw new Error('unavailable'); } }, req, url, authenticateLegacy), /unavailable/);
  assert.equal(legacyCalls, 2);
});

test('publicAuthContext exposes safe Microsoft owner session fields without private credentials', () => {
  const auth = {
    authenticated: true,
    isLoopback: false,
    source: 'microsoft-owner-session',
    principal: { kind: 'owner' },
    ownerSessionId: 'owner_session_123',
    ownerGeneration: 7,
    ownerExpiresAt: 1900000000000,
    ownerIdleExpiresAt: 1899999900000,
    displayLabel: 'Owner Desktop',
    deviceId: 'owner:owner_session_123',
    scopes: new Set(['admin', 'create', 'read', 'respond']),
    stepUpFresh: false,
    ownerCookie: 'private-owner-cookie-value',
    csrfToken: 'private-owner-csrf-value',
    subject: 'private-microsoft-subject',
    clientSecret: 'private-client-secret',
    fingerprint: 'private-config-fingerprint',
  };

  const projected = publicAuthContext(auth);
  assert.equal(projected.authenticated, true);
  assert.deepEqual(projected.principal, { kind: 'owner' });
  assert.equal(projected.ownerSessionId, auth.ownerSessionId);
  assert.equal(projected.ownerGeneration, 7);
  assert.equal(projected.ownerExpiresAt, auth.ownerExpiresAt);
  assert.equal(projected.ownerIdleExpiresAt, auth.ownerIdleExpiresAt);
  assert.equal(projected.displayLabel, 'Owner Desktop');
  for (const secret of [auth.ownerCookie, auth.csrfToken, auth.subject, auth.clientSecret, auth.fingerprint]) {
    assert.equal(JSON.stringify(projected).includes(secret), false);
  }
  for (const key of ['ownerCookie', 'csrfToken', 'subject', 'clientSecret', 'fingerprint', 'instanceId', 'origin']) {
    assert.equal(Object.hasOwn(projected, key), false, `${key} must not be projected`);
  }
});

test('test remote header only forces remote when explicitly enabled', () => {
  const req = fakeReq('127.0.0.1', { 'x-ctm-test-remote': '1' });
  const prev = process.env.CTM_AUTH_TRUST_TEST_REMOTE_HEADER;
  delete process.env.CTM_AUTH_TRUST_TEST_REMOTE_HEADER;
  try {
    assert.equal(resolve(req, null).isLoopback, true);
    process.env.CTM_AUTH_TRUST_TEST_REMOTE_HEADER = '1';
    const auth = resolve(req, null);
    assert.equal(auth.isLoopback, false);
    assert.equal(auth.authenticated, false);
  } finally {
    if (prev === undefined) delete process.env.CTM_AUTH_TRUST_TEST_REMOTE_HEADER;
    else process.env.CTM_AUTH_TRUST_TEST_REMOTE_HEADER = prev;
  }
});

test('Microsoft owner configuration and OIDC modules expose their implementation contracts', () => {
  assert.equal(typeof microsoftOwnerConfigApi.readMicrosoftOwnerSettings, 'function');
  assert.equal(typeof microsoftOwnerConfigApi.normalizeMicrosoftOwnerConfig, 'function');
  assert.equal(typeof microsoftOwnerConfigApi.loadMicrosoftOwnerConfig, 'function');
  assert.equal(typeof microsoftOidcApi.createMicrosoftOidcAdapter, 'function');
});

const PERSONAL_TENANT_ID = '9188040d-6c67-4c5b-b112-36a304b66dad';
const MICROSOFT_CLIENT_ID = '11111111-2222-4333-8444-555555555555';
const MICROSOFT_ISSUER = `https://login.microsoftonline.com/${PERSONAL_TENANT_ID}/v2.0`;
const MICROSOFT_REDIRECT_URI = 'https://owner.example/api/auth/microsoft/callback';
const OIDC_KEY_PAIR = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const OIDC_WRONG_KEY_PAIR = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

function validOwnerInput(overrides = {}) {
  return {
    accountType: 'personal',
    tenantId: '',
    clientId: MICROSOFT_CLIENT_ID,
    clientSecretFile: '/private/owner-secret',
    canonicalOrigin: 'https://owner.example',
    instanceId: 'instance-owner-1',
    ...overrides,
  };
}

function signedIdToken(claimOverrides = {}, { keyPair = OIDC_KEY_PAIR, kid = 'owner-key-1' } = {}) {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const claims = {
    iss: MICROSOFT_ISSUER,
    aud: MICROSOFT_CLIENT_ID,
    sub: 'owner-subject-42',
    tid: PERSONAL_TENANT_ID,
    nonce: 'nonce-transaction-1',
    iat: nowSeconds,
    exp: nowSeconds + 300,
    name: 'Owner Example',
    ...claimOverrides,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const input = `${header}.${payload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(input), keyPair.privateKey).toString('base64url');
  return `${input}.${signature}`;
}

function oidcConfig() {
  return {
    accountType: 'personal',
    tenantId: PERSONAL_TENANT_ID,
    issuer: MICROSOFT_ISSUER,
    clientId: MICROSOFT_CLIENT_ID,
    canonicalOrigin: 'https://owner.example',
    instanceId: 'instance-owner-1',
    redirectUri: MICROSOFT_REDIRECT_URI,
    clientSecret: 'oidc-test-secret',
  };
}

function isFetchRequest(value) {
  const RequestCtor = globalThis.Request;
  return typeof RequestCtor === 'function' && value instanceof RequestCtor;
}

function makeOidcFetch({ tokenResponseForCode, metadataOverrides = {}, requests = [] } = {}) {
  const publicJwk = OIDC_KEY_PAIR.publicKey.export({ format: 'jwk' });
  const discovery = {
    issuer: MICROSOFT_ISSUER,
    authorization_endpoint: `https://login.microsoftonline.com/${PERSONAL_TENANT_ID}/oauth2/v2.0/authorize`,
    token_endpoint: `https://login.microsoftonline.com/${PERSONAL_TENANT_ID}/oauth2/v2.0/token`,
    jwks_uri: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
    response_types_supported: ['code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    token_endpoint_auth_methods_supported: ['client_secret_post'],
    ...metadataOverrides,
  };
  const fetch = async (input, init = {}) => {
    const requestInput = isFetchRequest(input);
    const url = new URL(requestInput ? input.url : input);
    const method = init.method || (requestInput ? input.method : 'GET');
    let body = init.body;
    if (body === undefined && requestInput) body = await input.clone().text();
    const request = { url: url.href, method, body: body === undefined ? '' : String(body), headers: new Headers(init.headers || (requestInput ? input.headers : undefined)) };
    requests.push(request);

    if (url.pathname.endsWith('/.well-known/openid-configuration')) {
      return Response.json(discovery);
    }
    if (url.href === discovery.jwks_uri) {
      return Response.json({ keys: [{ ...publicJwk, use: 'sig', alg: 'RS256', kid: 'owner-key-1' }] });
    }
    if (url.href === discovery.token_endpoint) {
      const parameters = new URLSearchParams(request.body);
      const response = tokenResponseForCode
        ? tokenResponseForCode(parameters.get('code'), parameters)
        : { access_token: 'discard-this-access-token', token_type: 'Bearer', expires_in: 3600, id_token: signedIdToken() };
      if (response.status) {
        return Response.json(response.body || { error: 'invalid_grant', error_description: 'private-provider-detail' }, { status: response.status });
      }
      return Response.json(response);
    }
    throw new Error(`unexpected fake OIDC request: ${url.origin}${url.pathname}`);
  };
  return { fetch, requests, discovery };
}

test('readMicrosoftOwnerSettings reads all values through injected flag helpers', () => {
  const calls = [];
  const values = new Map([
    ['CTM_MICROSOFT_ACCOUNT_TYPE', 'work'],
    ['CTM_MICROSOFT_TENANT_ID', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'],
    ['CTM_MICROSOFT_CLIENT_ID', MICROSOFT_CLIENT_ID],
    ['CTM_MICROSOFT_CLIENT_SECRET_FILE', '/tmp/owner-secret'],
    ['CTM_MICROSOFT_TRANSACTION_TTL_MS', 120000],
    ['CTM_MICROSOFT_SESSION_ABSOLUTE_MS', 300000],
    ['CTM_MICROSOFT_SESSION_IDLE_MS', 60000],
  ]);
  const flags = {
    strFlag(name, fallback) { calls.push(['str', name, fallback]); return values.has(name) ? values.get(name) : fallback; },
    intFlag(name, fallback) { calls.push(['int', name, fallback]); return values.has(name) ? values.get(name) : fallback; },
  };
  const settings = microsoftOwnerConfigApi.readMicrosoftOwnerSettings(flags, {
    canonicalOrigin: 'https://OWNER.example:443/',
    instanceId: 'instance-owner-1',
  });

  assert.equal(settings.accountType, 'work');
  assert.equal(settings.tenantId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  assert.equal(settings.clientSecretFile, '/tmp/owner-secret');
  assert.equal(settings.transactionTtlMs, 120000);
  assert.equal(settings.sessionAbsoluteMs, 300000);
  assert.equal(settings.sessionIdleMs, 60000);
  assert.ok(calls.some(([kind]) => kind === 'str'));
  assert.ok(calls.some(([kind]) => kind === 'int'));
  assert.ok(calls.every(([, name]) => name.startsWith('CTM_MICROSOFT_')));
});

test('normalizeMicrosoftOwnerConfig canonicalizes authority, origin, redirect, and lifetimes', () => {
  const normalized = microsoftOwnerConfigApi.normalizeMicrosoftOwnerConfig(validOwnerInput({
    canonicalOrigin: 'HTTPS://OWNER.example:443/',
  }));

  assert.equal(normalized.ok, true);
  assert.equal(normalized.config.tenantId, PERSONAL_TENANT_ID);
  assert.equal(normalized.config.issuer, MICROSOFT_ISSUER);
  assert.equal(normalized.config.canonicalOrigin, 'https://owner.example');
  assert.equal(normalized.config.redirectUri, MICROSOFT_REDIRECT_URI);
  assert.equal(normalized.config.transactionTtlMs, 600000);
  assert.equal(normalized.config.sessionAbsoluteMs, 604800000);
  assert.equal(normalized.config.sessionIdleMs, 43200000);
  assert.equal(JSON.stringify(normalized).includes('/private/owner-secret'), false);
});

test('normalizeMicrosoftOwnerConfig refuses incomplete, arbitrary-authority, and unsafe lifetime settings without leaking input', () => {
  const unsafeInputs = [
    validOwnerInput({ clientId: '', accountType: 'work', tenantId: '' }),
    validOwnerInput({ clientId: '   ' }),
    validOwnerInput({ authority: 'https://attacker.example', discoveryUrl: 'https://attacker.example/.well-known/openid-configuration' }),
    validOwnerInput({ canonicalOrigin: 'https://user:pass@owner.example' }),
    validOwnerInput({ canonicalOrigin: 'https://owner.example/path' }),
    validOwnerInput({ clientSecretFile: '/private/../private/owner-secret' }),
    validOwnerInput({ sessionIdleMs: 604800001 }),
    validOwnerInput({ transactionTtlMs: Infinity }),
    validOwnerInput({ transactionTtlMs: 3600001 }),
    validOwnerInput({ sessionAbsoluteMs: 31536000001 }),
    validOwnerInput({ clientSecretFile: 'relative/private/sensitive/path' }),
  ];
  for (const input of unsafeInputs) {
    const decision = microsoftOwnerConfigApi.normalizeMicrosoftOwnerConfig(input);
    assert.equal(decision.ok, false);
    assert.equal(decision.code, 'owner_auth_unavailable');
    assert.equal(JSON.stringify(decision).includes('/private'), false);
    assert.equal(JSON.stringify(decision).includes('attacker.example'), false);
  }
});

test('loadMicrosoftOwnerConfig leaves an empty setup unconfigured without touching the filesystem', async () => {
  let reads = 0;
  const decision = await microsoftOwnerConfigApi.loadMicrosoftOwnerConfig(validOwnerInput({
    clientId: '',
    clientSecretFile: '',
  }), {
    fs: {
      promises: {
        lstat() { reads += 1; throw new Error('must not be read'); },
        open() { reads += 1; throw new Error('must not be read'); },
      },
    },
  });

  assert.deepEqual(decision, { ok: false, code: 'owner_auth_unconfigured' });
  assert.equal(reads, 0);
});

test('Microsoft OIDC discovery, authorization, PKCE exchange, and signed ID token validation use the real client', async () => {
  const requests = [];
  const fake = makeOidcFetch({ requests });
  const adapter = await microsoftOidcApi.createMicrosoftOidcAdapter(oidcConfig(), { fetch: fake.fetch, now: () => 1800000000000 });
  const codeVerifier = 'v'.repeat(43);
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const authorization = new URL(await adapter.authorizationUrl({
    state: 'state-transaction-1',
    nonce: 'nonce-transaction-1',
    codeChallenge,
  }));
  const params = authorization.searchParams;

  assert.equal(authorization.origin, 'https://login.microsoftonline.com');
  assert.equal(params.get('redirect_uri'), MICROSOFT_REDIRECT_URI);
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('response_mode'), 'query');
  assert.equal(params.get('scope'), 'openid profile');
  assert.equal(params.get('state'), 'state-transaction-1');
  assert.equal(params.get('nonce'), 'nonce-transaction-1');
  assert.equal(params.get('code_challenge'), codeChallenge);
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.has('offline_access'), false);
  assert.equal(params.has('resource'), false);

  const identity = await adapter.redeemCallback({
    callbackUrl: `${MICROSOFT_REDIRECT_URI}?code=owner-code-1&state=state-transaction-1&session_state=opaque-session&iss=${encodeURIComponent(MICROSOFT_ISSUER)}`,
    state: 'state-transaction-1',
    nonce: 'nonce-transaction-1',
    codeVerifier,
  });
  assert.deepEqual(Object.keys(identity).sort(), ['authenticatedAt', 'clientId', 'displayLabel', 'issuer', 'subject', 'tenantId'].sort());
  assert.equal(identity.issuer, MICROSOFT_ISSUER);
  assert.equal(identity.subject, 'owner-subject-42');
  assert.equal(identity.tenantId, PERSONAL_TENANT_ID);
  assert.equal(identity.clientId, MICROSOFT_CLIENT_ID);
  assert.equal(identity.authenticatedAt, 1800000000000);
  assert.equal(identity.displayLabel, 'Owner Example');
  assert.equal(JSON.stringify(identity).includes('discard-this-access-token'), false);

  const tokenRequest = requests.find((request) => request.url === fake.discovery.token_endpoint);
  const posted = new URLSearchParams(tokenRequest.body);
  assert.equal(posted.get('code'), 'owner-code-1');
  assert.equal(posted.get('code_verifier'), codeVerifier);
  assert.equal(posted.get('redirect_uri'), MICROSOFT_REDIRECT_URI);
  assert.equal(requests.every((request) => new URL(request.url).origin === 'https://login.microsoftonline.com'), true);
});

test('Microsoft OIDC rejects invalid signature, JWKS kid, audience, issuer, tenant, expiry, nonce, and subject', async () => {
  const invalidTokens = [
    ['signature', () => ({ id_token: signedIdToken({}, { keyPair: OIDC_WRONG_KEY_PAIR }) })],
    ['kid', () => ({ id_token: signedIdToken({}, { kid: 'unknown-key' }) })],
    ['audience', () => ({ id_token: signedIdToken({ aud: 'wrong-client-id' }) })],
    ['issuer', () => ({ id_token: signedIdToken({ iss: 'https://attacker.example' }) })],
    ['tenant', () => ({ id_token: signedIdToken({ tid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }) })],
    ['expiry', () => ({ id_token: signedIdToken({ exp: Math.floor(Date.now() / 1000) - 60 }) })],
    ['nonce', () => ({ id_token: signedIdToken({ nonce: 'wrong-nonce' }) })],
    ['subject', () => ({ id_token: signedIdToken({ sub: '' }) })],
    ['subject surrounding whitespace', () => ({ id_token: signedIdToken({ sub: ' owner-subject ' }) })],
    ['subject control character', () => ({ id_token: signedIdToken({ sub: 'owner\nsubject' }) })],
    ['missing id token', () => ({ access_token: 'discard-this-access-token', token_type: 'Bearer', expires_in: 3600 })],
  ];
  let currentTokenResponse = null;
  const fake = makeOidcFetch({ tokenResponseForCode: () => currentTokenResponse });
  const adapter = await microsoftOidcApi.createMicrosoftOidcAdapter(oidcConfig(), { fetch: fake.fetch });

  for (const [name, createResponse] of invalidTokens) {
    currentTokenResponse = {
      access_token: 'discard-this-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      ...createResponse(),
    };
    const error = await adapter.redeemCallback({
      callbackUrl: `${MICROSOFT_REDIRECT_URI}?code=invalid-${encodeURIComponent(name)}&state=state-1`,
      state: 'state-1',
      nonce: 'nonce-transaction-1',
      codeVerifier: 'v'.repeat(43),
    }).then(() => null, (reason) => reason);
    assert.equal(error.code, 'owner_oidc_invalid_response', `${name} should be rejected`);
    assert.equal(error.retryable, false, `${name} should not be retryable`);
    assert.equal(JSON.stringify({ message: error.message, code: error.code, retryable: error.retryable }).includes('discard-this-access-token'), false);
  }
});

test('Microsoft OIDC strips control characters from display labels and supplies a nonempty fallback', async () => {
  const controlFake = makeOidcFetch({
    tokenResponseForCode: () => ({
      access_token: 'discard-this-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: signedIdToken({ name: 'Owner\u0000 Example' }),
    }),
  });
  const controlAdapter = await microsoftOidcApi.createMicrosoftOidcAdapter(oidcConfig(), { fetch: controlFake.fetch });
  const controlLabel = await controlAdapter.redeemCallback({
    callbackUrl: `${MICROSOFT_REDIRECT_URI}?code=display-control&state=state-transaction-1`,
    state: 'state-transaction-1',
    nonce: 'nonce-transaction-1',
    codeVerifier: 'v'.repeat(43),
  });
  assert.equal(controlLabel.displayLabel, 'Owner Example');

  const unnamedFake = makeOidcFetch({
    tokenResponseForCode: () => ({
      access_token: 'discard-this-access-token',
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: signedIdToken({ name: undefined, preferred_username: undefined }),
    }),
  });
  const unnamedAdapter = await microsoftOidcApi.createMicrosoftOidcAdapter(oidcConfig(), { fetch: unnamedFake.fetch });
  const unnamed = await unnamedAdapter.redeemCallback({
    callbackUrl: `${MICROSOFT_REDIRECT_URI}?code=display-fallback&state=state-transaction-1`,
    state: 'state-transaction-1',
    nonce: 'nonce-transaction-1',
    codeVerifier: 'v'.repeat(43),
  });
  assert.equal(unnamed.displayLabel, 'Microsoft owner');
});

test('Microsoft OIDC rejects callback state mismatch, duplicate syntax, provider denial, and code replay before returning identity', async () => {
  const usedCodes = new Set();
  const requests = [];
  const fake = makeOidcFetch({
    requests,
    tokenResponseForCode(code) {
      if (usedCodes.has(code)) return { status: 400, body: { error: 'invalid_grant', error_description: 'private-provider-detail' } };
      usedCodes.add(code);
      return { access_token: 'discard-this-access-token', token_type: 'Bearer', expires_in: 3600, id_token: signedIdToken() };
    },
  });
  const adapter = await microsoftOidcApi.createMicrosoftOidcAdapter(oidcConfig(), { fetch: fake.fetch });
  const before = requests.filter((request) => request.url === fake.discovery.token_endpoint).length;
  for (const callbackUrl of [
    `${MICROSOFT_REDIRECT_URI}?code=one&state=wrong`,
    `${MICROSOFT_REDIRECT_URI}?code=one&code=two&state=state-transaction-1`,
    `${MICROSOFT_REDIRECT_URI}?code=one&state=state-transaction-1&iss=https%3A%2F%2Fattacker.example`,
    `${MICROSOFT_REDIRECT_URI}?code=one&state=state-transaction-1&iss=${encodeURIComponent(MICROSOFT_ISSUER)}&iss=${encodeURIComponent(MICROSOFT_ISSUER)}`,
    `${MICROSOFT_REDIRECT_URI}?code=one&error=access_denied&state=state-transaction-1`,
    `${MICROSOFT_REDIRECT_URI}?code=one&state=state-transaction-1&error_description=orphaned`,
    `${MICROSOFT_REDIRECT_URI}?code=one&state=state-transaction-1&extra=x`,
  ]) {
    const error = await adapter.redeemCallback({
      callbackUrl,
      state: 'state-transaction-1',
      nonce: 'nonce-transaction-1',
      codeVerifier: 'v'.repeat(43),
    }).then(() => null, (reason) => reason);
    assert.equal(error.code, 'owner_oidc_invalid_response');
    assert.equal(error.retryable, false);
  }
  assert.equal(requests.filter((request) => request.url === fake.discovery.token_endpoint).length, before);

  for (const transaction of [
    { state: ' state-transaction-1', nonce: 'nonce-transaction-1' },
    { state: 'state-transaction-1', nonce: 'nonce-transaction-1 ' },
  ]) {
    const error = await adapter.redeemCallback({
      callbackUrl: `${MICROSOFT_REDIRECT_URI}?code=one&state=${encodeURIComponent(transaction.state)}`,
      ...transaction,
      codeVerifier: 'v'.repeat(43),
    }).then(() => null, (reason) => reason);
    assert.equal(error.code, 'owner_oidc_invalid_response');
  }
  assert.equal(requests.filter((request) => request.url === fake.discovery.token_endpoint).length, before);

  const denial = await adapter.redeemCallback({
    callbackUrl: `${MICROSOFT_REDIRECT_URI}?error=access_denied&state=state-transaction-1&error_description=${encodeURIComponent('private provider detail')}&error_uri=https%3A%2F%2Flogin.microsoftonline.com%2Ferror&correlation_id=correlation-1&trace_id=trace-1&suberror=consent_required&timestamp=2026-10-08T12%3A00%3A00Z`,
    state: 'state-transaction-1',
    nonce: 'nonce-transaction-1',
    codeVerifier: 'v'.repeat(43),
  }).then(() => null, (reason) => reason);
  assert.equal(denial.code, 'owner_oidc_invalid_response');
  assert.equal(denial.retryable, false);
  assert.equal(JSON.stringify({ message: denial.message, code: denial.code }).includes('access_denied'), false);

  const callback = `${MICROSOFT_REDIRECT_URI}?code=replay-code&state=state-transaction-1`;
  await adapter.redeemCallback({ callbackUrl: callback, state: 'state-transaction-1', nonce: 'nonce-transaction-1', codeVerifier: 'v'.repeat(43) });
  const replay = await adapter.redeemCallback({ callbackUrl: callback, state: 'state-transaction-1', nonce: 'nonce-transaction-1', codeVerifier: 'v'.repeat(43) }).then(() => null, (reason) => reason);
  assert.equal(replay.code, 'owner_oidc_invalid_response');
  assert.equal(replay.retryable, false);
  assert.equal(JSON.stringify({ message: replay.message, code: replay.code }).includes('private-provider-detail'), false);
});

test('Microsoft OIDC keeps concurrent callback transactions independent and classifies transport errors', async () => {
  const postedByCode = new Map();
  const fake = makeOidcFetch({
    tokenResponseForCode(code, parameters) {
      postedByCode.set(code, parameters.get('code_verifier'));
      const nonce = code === 'concurrent-a' ? 'nonce-a' : 'nonce-b';
      return { access_token: 'discard-this-access-token', token_type: 'Bearer', expires_in: 3600, id_token: signedIdToken({ nonce, sub: code }) };
    },
  });
  const adapter = await microsoftOidcApi.createMicrosoftOidcAdapter(oidcConfig(), { fetch: fake.fetch });
  const [first, second] = await Promise.all([
    adapter.redeemCallback({ callbackUrl: `${MICROSOFT_REDIRECT_URI}?code=concurrent-a&state=state-a`, state: 'state-a', nonce: 'nonce-a', codeVerifier: 'a'.repeat(43) }),
    adapter.redeemCallback({ callbackUrl: `${MICROSOFT_REDIRECT_URI}?code=concurrent-b&state=state-b`, state: 'state-b', nonce: 'nonce-b', codeVerifier: 'b'.repeat(43) }),
  ]);
  assert.equal(first.subject, 'concurrent-a');
  assert.equal(second.subject, 'concurrent-b');
  assert.equal(postedByCode.get('concurrent-a'), 'a'.repeat(43));
  assert.equal(postedByCode.get('concurrent-b'), 'b'.repeat(43));

  const networkAdapter = await microsoftOidcApi.createMicrosoftOidcAdapter(oidcConfig(), {
    fetch: async () => { throw new TypeError('transport-secret-detail'); },
  }).then((value) => value, (error) => error);
  assert.equal(networkAdapter.code, 'owner_oidc_unavailable');
  assert.equal(networkAdapter.retryable, true);
  assert.equal(JSON.stringify({ message: networkAdapter.message, code: networkAdapter.code }).includes('transport-secret-detail'), false);
});

test('Microsoft OIDC rejects discovery metadata outside the verified Microsoft endpoint origin', async () => {
  const fake = makeOidcFetch({ metadataOverrides: { jwks_uri: 'https://attacker.example/keys' } });
  const error = await microsoftOidcApi.createMicrosoftOidcAdapter(oidcConfig(), { fetch: fake.fetch }).then(() => null, (reason) => reason);
  assert.equal(error.code, 'owner_oidc_invalid_response');
  assert.equal(error.retryable, false);
  assert.equal(fake.requests.some((request) => new URL(request.url).hostname === 'attacker.example'), false);
});

// ---- sendConditionalJson / computeJsonEtag (the helper handleAuthMe answers 304 with) (folded here from tests/conditional-json.test.js: the tests/ file-count ceiling is a ratchet; block scope keeps its requires local) ----
{

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { sendConditionalJson, computeJsonEtag } = require('../lib/api/conditional-json');

function fakeResponse() {
  return {
    statusCode: 0,
    headers: null,
    body: null,
    ended: false,
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(body) { this.ended = true; this.body = body; },
  };
}

function request(method, headers = {}) {
  return { method, headers };
}

test('computeJsonEtag is stable for equal bodies and differs for different bodies', () => {
  const text = JSON.stringify({ auth: { authenticated: true, source: 'device-token' } });
  assert.equal(computeJsonEtag(text), computeJsonEtag(text));
  assert.match(computeJsonEtag(text), /^"[a-f0-9]{16}"$/u);
  assert.equal(computeJsonEtag(text), `"${crypto.createHash('sha256').update(text).digest('hex').slice(0, 16)}"`);
  assert.notEqual(computeJsonEtag(text), computeJsonEtag(`${text} `));
});

test('a plain GET answers the full body with its ETag and no-store', () => {
  const res = fakeResponse();
  const payload = { auth: { authenticated: true, source: 'env-scoped-token' } };
  sendConditionalJson(request('GET'), res, 200, payload, { 'Referrer-Policy': 'no-referrer' });

  const text = JSON.stringify(payload);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body, text);
  assert.equal(res.headers['Content-Type'], 'application/json');
  assert.equal(res.headers['Content-Length'], Buffer.byteLength(text));
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers.ETag, computeJsonEtag(text));
  assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
});

test('a matching If-None-Match answers 304 with the same ETag, no body and no content headers', () => {
  const res = fakeResponse();
  const payload = { auth: { authenticated: true, source: 'env-scoped-token' } };
  const tag = computeJsonEtag(JSON.stringify(payload));
  sendConditionalJson(request('GET', { 'if-none-match': tag }), res, 200, payload, { 'Referrer-Policy': 'no-referrer' });

  assert.equal(res.statusCode, 304);
  assert.equal(res.body, undefined, 'a 304 carries no body');
  assert.equal(res.headers.ETag, tag);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(res.headers['Content-Type'], undefined, 'a 304 carries no Content-Type');
  assert.equal(res.headers['Content-Length'], undefined, 'a 304 carries no Content-Length');
});

test('weak, comma-separated and wildcard If-None-Match values all match', () => {
  const payload = { ok: true, instanceId: 'ctm_test' };
  const tag = computeJsonEtag(JSON.stringify(payload));
  for (const value of [`W/${tag}`, `"other", ${tag}`, `${tag}, "another"`, '*', `"stale", W/${tag}`]) {
    const res = fakeResponse();
    sendConditionalJson(request('GET', { 'if-none-match': value }), res, 200, payload);
    assert.equal(res.statusCode, 304, `If-None-Match: ${value} matches`);
  }
  const unmatched = fakeResponse();
  sendConditionalJson(request('GET', { 'if-none-match': '"different-tag"' }), unmatched, 200, payload);
  assert.equal(unmatched.statusCode, 200);
  assert.equal(unmatched.body, JSON.stringify(payload));
});

test('sendConditionalJson never 304s a non-GET request', () => {
  const payload = { auth: { authenticated: true } };
  const tag = computeJsonEtag(JSON.stringify(payload));
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = fakeResponse();
    sendConditionalJson(request(method, { 'if-none-match': tag }), res, 200, payload);
    assert.equal(res.statusCode, 200, `${method} always gets the full body`);
    assert.equal(res.body, JSON.stringify(payload));
    assert.equal(res.headers.ETag, tag);
  }
  const head = fakeResponse();
  sendConditionalJson(request('HEAD', { 'if-none-match': tag }), head, 200, payload);
  assert.equal(head.statusCode, 304, 'HEAD is conditional like GET');
});

test('an empty body still produces a stable tag and a matching 304', () => {
  const res = fakeResponse();
  sendConditionalJson(request('GET'), res, 200, null);
  assert.equal(res.body, '{}');
  const tag = res.headers.ETag;
  assert.equal(tag, computeJsonEtag('{}'));
  const repeat = fakeResponse();
  sendConditionalJson(request('GET', { 'if-none-match': tag }), repeat, 200, undefined);
  assert.equal(repeat.statusCode, 304);
});

// A read whose tag must not churn with a field nobody reads (the manifest's ctm.uptime)
// passes `options.etagBody`. The tag follows etagBody; the 200 body is still the full body.
test('etagBody controls the tag while the 200 body stays the full body', () => {
  const manifest = { ok: true, instanceId: 'ctm_test', ctm: { uptime: 41, port: 3456 } };
  const etagBody = { ...manifest, ctm: { ...manifest.ctm, uptime: undefined } };
  const res = fakeResponse();
  sendConditionalJson(request('GET'), res, 200, manifest, {}, { etagBody });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body, JSON.stringify(manifest), 'the caller still receives the full body');
  assert.equal(res.headers.ETag, computeJsonEtag(JSON.stringify(etagBody)));
  assert.notEqual(res.headers.ETag, computeJsonEtag(JSON.stringify(manifest)));
  assert.equal(res.headers['Content-Length'], Buffer.byteLength(JSON.stringify(manifest)));
});

test('an etagBody tag matches across uptime changes and still 304s with no body', () => {
  const etagBodyFor = (uptime) => {
    const manifest = { ok: true, instanceId: 'ctm_test', ctm: { uptime, port: 3456 } };
    return { manifest, etagBody: { ...manifest, ctm: { ...manifest.ctm, uptime: undefined } } };
  };
  const first = etagBodyFor(0);
  const firstRes = fakeResponse();
  sendConditionalJson(request('GET'), firstRes, 200, first.manifest, {}, { etagBody: first.etagBody });
  const tag = firstRes.headers.ETag;

  const second = etagBodyFor(2);
  const secondRes = fakeResponse();
  sendConditionalJson(request('GET', { 'if-none-match': tag }), secondRes, 200, second.manifest, {}, { etagBody: second.etagBody });
  assert.equal(secondRes.headers.ETag, tag, 'two seconds of uptime later the tag is unchanged');
  assert.equal(secondRes.statusCode, 304);
  assert.equal(secondRes.body, undefined, 'a 304 carries no body');
  assert.equal(secondRes.headers['Content-Type'], undefined);

  const changed = etagBodyFor(2);
  changed.etagBody.instanceId = 'ctm_other';
  const changedRes = fakeResponse();
  sendConditionalJson(request('GET', { 'if-none-match': tag }), changedRes, 200, changed.manifest, {}, { etagBody: changed.etagBody });
  assert.equal(changedRes.statusCode, 200, 'real state changing still re-reads');
});

}
