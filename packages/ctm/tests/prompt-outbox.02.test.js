'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const PromptOutbox = require('../public/js/prompt-outbox');
const PrivateStateScope = require('../public/js/private-state-scope');
const { webcrypto } = require('node:crypto');
const { buildInstanceManifest } = require('../lib/instance-manifest');
const { publicAuthContext, resolveAuthContext } = require('../lib/auth-context');
function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    values,
  };
}
function ownerAuth(overrides = {}) {
  return { authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId: 'owner-session-a', ownerGeneration: 4,
    ...overrides };
}
function projectedEnvAuth(token, label = 'same-label', scopes = ['read']) {
  const previous = process.env.CTM_AUTH_TEST_TOKENS;
  process.env.CTM_AUTH_TEST_TOKENS = JSON.stringify({ [token]: { label, scopes } });
  try {
    const resolved = resolveAuthContext({ socket: { remoteAddress: '198.51.100.20' }, headers: {} },
      new URL('https://ctm.example.test/api/auth/me'), {
        env: {}, isLocalhost: () => false, getAuthToken: () => token, config: {},
      });
    resolved.tokenHashPrefix = 'same-log-prefix';
    return publicAuthContext(resolved);
  } finally {
    if (previous === undefined) delete process.env.CTM_AUTH_TEST_TOKENS;
    else process.env.CTM_AUTH_TEST_TOKENS = previous;
  }
}
function scopeHarness(options = {}) {
  const calls = [];
  const authRows = options.authRows || [ownerAuth(), ownerAuth()];
  const manifest = options.manifest || { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' };
  let authIndex = 0;
  const fetch = options.fetch || (async (url, init) => {
    calls.push({ url, init });
    // The private scope makes ONE atomic identity read (auth + manifest).
    if (url === '/api/auth/identity') return { ok: true, status: 200,
      json: async () => ({ ok: true, auth: authRows[Math.min(authIndex++, authRows.length - 1)], manifest }) };
    throw new Error('unexpected endpoint');
  });
  const storage = options.storage || memoryStorage();
  const scope = PrivateStateScope.createPrivateStateScope({
    fetch, location: options.location || { origin: 'https://ctm.example.test' },
    crypto: options.crypto || webcrypto, storage, onStateChange: options.onStateChange,
  });
  return { scope, calls, storage, authRows, setAuthIndex: value => { authIndex = value; } };
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fencedOutbox(options = {}) {
  const accesses = [];
  const values = new Map();
  const storage = options.storage || {
    getItem(key) { accesses.push(['get', key]); if (options.onRead) options.onRead(); return values.get(key) || null; },
    setItem(key, value) { accesses.push(['set', key]); if (options.onWrite) options.onWrite(); values.set(key, String(value)); },
    removeItem(key) { accesses.push(['remove', key]); values.delete(key); },
  };
  const timers = new Map();
  const cleared = [];
  let nextTimerId = options.timerId === undefined ? 0 : options.timerId;
  const outbox = PromptOutbox.createPromptOutbox({
    storage,
    isCurrent: options.isCurrent,
    setTimer(fn, delay) { const id = nextTimerId++; timers.set(id, { fn, delay }); return id; },
    clearTimer(id) { cleared.push(id); timers.delete(id); },
    createId: () => 'fenced-message',
    now: () => 1_000,
    truthEnabled: () => false,
    processEpoch: 'fenced-epoch',
  });
  return { outbox, accesses, values, timers, cleared, storage };
}
test('private scope starts blocked and prepares with the single atomic identity read', async () => {
  const fixture = scopeHarness();
  assert.deepEqual(fixture.scope.snapshot(), { status: 'blocked', epoch: 0, principalKind: null });
  assert.equal(fixture.scope.capture(), null);

  const lease = await fixture.scope.prepare();
  assert.ok(lease);
  assert.deepEqual(fixture.calls.map(call => call.url), ['/api/auth/identity']);
  for (const call of fixture.calls) {
    assert.equal(call.init.method, 'GET');
    assert.equal(call.init.credentials, 'same-origin');
    assert.equal(call.init.cache, 'no-store');
  }
  assert.equal(fixture.scope.isCurrent(lease), true);
  assert.equal(fixture.scope.isCurrent({ ...lease }), false);
  assert.equal(Object.isFrozen(lease), true);
  assert.equal(fixture.scope.snapshot().principalKind, 'owner');
  const replacement = await fixture.scope.prepare();
  assert.ok(replacement);
  assert.notEqual(replacement, lease);
  assert.equal(fixture.scope.isCurrent(lease), false);
  assert.equal(fixture.scope.isCurrent(replacement), true);
});
test('private scope uses full SHA-256 partitions and stable principal generation identity', async () => {
  const first = scopeHarness();
  const leaseA = await first.scope.prepare();
  const keyA = first.scope.key('draft/name', leaseA);
  assert.match(keyA, /^ctm\.private\.v1\.[a-f0-9]{64}\./);
  assert.equal(keyA.endsWith(encodeURIComponent('draft/name')), true);
  const canonical = JSON.stringify(['ctm-private-state-v1', 'https://ctm.example.test', 'instance-a', ['owner', 4]]);
  const expectedBytes = new Uint8Array(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical)));
  const expectedHash = Array.from(expectedBytes, value => value.toString(16).padStart(2, '0')).join('');
  assert.equal(keyA, `ctm.private.v1.${expectedHash}.draft%2Fname`);

  const refreshed = scopeHarness({ authRows: [ownerAuth({ ownerSessionId: 'session-b' }), ownerAuth({ ownerSessionId: 'session-b' })] });
  const leaseB = await refreshed.scope.prepare();
  assert.equal(refreshed.scope.key('draft/name', leaseB), keyA);

  const changed = scopeHarness({ authRows: [ownerAuth({ ownerGeneration: 5 }), ownerAuth({ ownerGeneration: 5 })] });
  const leaseC = await changed.scope.prepare();
  assert.notEqual(changed.scope.key('draft/name', leaseC), keyA);

  const fixtureDigest = async (_algorithm, bytes) => {
    assert.equal(_algorithm, 'SHA-256');
    assert.ok(bytes instanceof Uint8Array);
    return Uint8Array.from(Array(32).fill(0xab)).buffer;
  };
  const injected = scopeHarness({ crypto: { subtle: { digest: fixtureDigest } } });
  const injectedLease = await injected.scope.prepare();
  assert.match(injected.scope.key('x', injectedLease), /^ctm\.private\.v1\.(?:ab){32}\./);
  const unavailable = scopeHarness({ crypto: { subtle: { digest: async () => { throw new Error('private detail'); } } } });
  assert.equal(await unavailable.scope.prepare(), null);
  assert.equal(unavailable.scope.snapshot().code, 'private_scope_hash_unavailable');
});
test('private scope separates device, local, instance, and origin partitions', async () => {
  const owner = scopeHarness();
  const ownerLease = await owner.scope.prepare();
  const ownerKey = owner.scope.key('x', ownerLease);
  const deviceAuth = { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'device-a' };
  const device = scopeHarness({ authRows: [deviceAuth, deviceAuth] });
  const deviceLease = await device.scope.prepare();
  assert.notEqual(device.scope.key('x', deviceLease), ownerKey);
  const deviceBAuth = { ...deviceAuth, deviceId: 'device-b' };
  const deviceB = scopeHarness({ authRows: [deviceBAuth, deviceBAuth] });
  const deviceBLease = await deviceB.scope.prepare();
  assert.notEqual(deviceB.scope.key('x', deviceBLease), device.scope.key('x', deviceLease));
  const localAuth = { authenticated: true, isLoopback: true, source: 'loopback' };
  const local = scopeHarness({ authRows: [localAuth, localAuth] });
  const localLease = await local.scope.prepare();
  assert.notEqual(local.scope.key('x', localLease), device.scope.key('x', deviceLease));
  const otherInstance = scopeHarness({ manifest: { ok: true, identity: { instanceId: 'instance-b' }, instanceId: 'instance-b' } });
  const otherLease = await otherInstance.scope.prepare();
  assert.notEqual(otherInstance.scope.key('x', otherLease), ownerKey);
  const otherOrigin = scopeHarness({ location: { origin: 'https://other.example.test' } });
  const otherOriginLease = await otherOrigin.scope.prepare();
  assert.notEqual(otherOrigin.scope.key('x', otherOriginLease), ownerKey);
});
test('private scope partitions genuine env credentials by opaque resolver identity only', async () => {
  const firstAuth = projectedEnvAuth('env-cache-one', 'display-a', ['read']);
  const sameCredentialAuth = projectedEnvAuth('env-cache-one', 'display-b', ['respond']);
  const otherAuth = projectedEnvAuth('env-cache-two', 'display-a', ['read']);
  assert.match(firstAuth.privateStatePrincipalId, /^[a-f0-9]{64}$/);
  assert.equal(firstAuth.privateStatePrincipalId, sameCredentialAuth.privateStatePrincipalId);
  assert.notEqual(firstAuth.privateStatePrincipalId, otherAuth.privateStatePrincipalId);

  const storage = memoryStorage();
  const first = scopeHarness({ authRows: [firstAuth, firstAuth], storage });
  const lease = await first.scope.prepare();
  assert.ok(lease);
  const key = first.scope.key('draft', lease);
  assert.ok(key);
  assert.equal(first.scope.isCurrent(lease), true);
  first.scope.storageFor(lease).setItem('draft', 'preserve prior credential bytes');

  const stableDisplay = scopeHarness({ authRows: [firstAuth, sameCredentialAuth] });
  const stableLease = await stableDisplay.scope.prepare();
  assert.ok(stableLease);
  assert.equal(stableDisplay.scope.key('draft', stableLease), key);
  // The old "first read vs second read disagree" split-credential case is
  // unreachable — one atomic server read cannot observe two principals.
  assert.equal(first.scope.isCurrent(lease), true);
  assert.equal(storage.getItem(key), 'preserve prior credential bytes');

  const separate = scopeHarness({ authRows: [otherAuth, otherAuth] });
  const separateLease = await separate.scope.prepare();
  assert.notEqual(separate.scope.key('draft', separateLease), key);

  for (const bad of [
    { ...firstAuth, privateStatePrincipalId: undefined },
    { ...firstAuth, privateStatePrincipalId: 'A'.repeat(64) },
    { ...firstAuth, privateStatePrincipalId: 'z'.repeat(64) },
    { ...firstAuth, principal: { kind: 'owner' } },
    { ...firstAuth, ownerGeneration: 1 },
    { ...firstAuth, source: 'env-scoped-token-fake' },
  ]) {
    const denied = scopeHarness({ authRows: [bad, bad] });
    assert.equal(await denied.scope.prepare(), null);
  }
  const forged = scopeHarness({ authRows: [{ ...firstAuth, privateStatePrincipalId: undefined },
    { ...firstAuth, privateStatePrincipalId: undefined }] });
  assert.equal(await forged.scope.prepare(), null);
});
test('private scope fences stale storage and database names before underlying access', async () => {
  const reads = [];
  const writes = [];
  const storage = {
    getItem: key => { reads.push(key); return 'value'; },
    setItem: (key, value) => writes.push([key, value]),
    removeItem: key => writes.push([key, null]),
  };
  const fixture = scopeHarness({ storage });
  const lease = await fixture.scope.prepare();
  const scoped = fixture.scope.storageFor(lease);
  const scopedKey = fixture.scope.key('draft', lease);
  assert.equal(scoped.getItem('draft'), 'value');
  assert.equal(reads[0], scopedKey);
  scoped.setItem('draft', 'saved');
  fixture.scope.invalidate('auth_changed');
  assert.equal(scoped.getItem('draft'), null);
  assert.throws(() => scoped.setItem('draft', 'stale'), { message: 'stale_private_scope' });
  assert.throws(() => scoped.removeItem('draft'), { message: 'stale_private_scope' });
  assert.throws(() => fixture.scope.databaseName('drafts', lease), { message: 'stale_private_scope' });
  assert.deepEqual(writes, [[scopedKey, 'saved']]);
  assert.deepEqual(reads, [scopedKey]);
});
test('private scope fails closed on HTTP errors and retains prior and unrelated bytes', async () => {
  const storage = memoryStorage({ legacy: 'keep', 'theme.mode': 'dark', 'install.id': 'install-a' });
  const good = scopeHarness({ storage });
  const lease = await good.scope.prepare();
  good.scope.storageFor(lease).setItem('draft', 'prior');
  const blocked = scopeHarness({ storage, fetch: async () => ({ ok: false, status: 503, json: async () => ({ secret: 'do-not-log' }) }) });
  assert.equal(await blocked.scope.prepare(), null);
  assert.equal(blocked.scope.snapshot().status, 'blocked');
  assert.equal(storage.getItem(good.scope.key('draft', lease)), 'prior');
  assert.equal(storage.getItem('legacy'), 'keep');
  assert.equal(storage.getItem('theme.mode'), 'dark');
  assert.equal(storage.getItem('install.id'), 'install-a');
  assert.equal(await scopeHarness({ fetch: async () => { throw new Error('private server detail'); } }).scope.prepare(), null);
  const unauthorized = scopeHarness({ fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  assert.equal(await unauthorized.scope.prepare(), null);
  const forbidden = scopeHarness({ fetch: async () => ({ ok: false, status: 403, json: async () => ({}) }) });
  assert.equal(await forbidden.scope.prepare(), null);
  const malformed = scopeHarness({ fetch: async () => ({ ok: true, status: 200, json: async () => { throw new Error('secret'); } }) });
  assert.equal(await malformed.scope.prepare(), null);
});
test('private scope rejects missing, mismatched, clone, display-only, and malformed manifest identity', async () => {
  const manifests = [
    { ok: true, instanceId: 'fallback-only' },
    { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'different' },
    { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a', cloneDetected: true },
    { ok: true, identity: { displayName: 'Primary' }, instanceId: 'display-only' },
    { ok: true, identity: { instanceId: ' bad ' }, instanceId: ' bad ' },
    { ok: true, identity: { instanceId: 'bad\u0000id' }, instanceId: 'bad\u0000id' },
  ];
  for (const manifest of manifests) {
    const fixture = scopeHarness({ manifest });
    assert.equal(await fixture.scope.prepare(), null);
    assert.equal(fixture.scope.snapshot().code, 'private_scope_identity_unavailable');
  }
});
test('private scope rejects cloneDetected at the real manifest identity location', async () => {
  const manifest = buildInstanceManifest({
    env: {},
    instanceId: 'instance-a',
    identity: { instanceId: 'instance-a', cloneDetected: true },
  });
  assert.equal(manifest.ok, true);
  assert.equal(manifest.instanceId, 'instance-a');
  assert.deepEqual(manifest.identity, {
    instanceId: 'instance-a', hostFingerprint: '', identityFilePath: '', cloneDetected: true,
    cloneReason: '', priorInstanceId: '', lineage: null,
  });
  const fixture = scopeHarness({ manifest });
  assert.equal(await fixture.scope.prepare(), null);
  assert.equal(fixture.scope.snapshot().code, 'private_scope_identity_unavailable');
});
test('private scope rejects contradictory principals, environment credentials, and auth changes', async () => {
  // The contradictory-two-reads row is gone (one atomic read cannot see
  // two principals); every remaining row is invalid all by itself.
  const invalidRows = [
    [ownerAuth({ ownerSessionId: ' ' }), ownerAuth({ ownerSessionId: ' ' })],
    [ownerAuth({ source: 'env-scoped-token' }), ownerAuth({ source: 'env-scoped-token' })],
    [ownerAuth({ source: 'microsoft-owner-session', isLoopback: true }), ownerAuth({ source: 'microsoft-owner-session', isLoopback: true })],
    [{ authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'd', ownerSessionId: null },
      { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'd', ownerSessionId: null }],
    [{ authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'd', ownerExpiresAt: null },
      { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'd', ownerExpiresAt: null }],
    [{ authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'd', ownerIdleExpiresAt: 123 },
      { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'd', ownerIdleExpiresAt: 123 }],
    [{ authenticated: true, isLoopback: true, source: 'loopback', ownerExpiresAt: null },
      { authenticated: true, isLoopback: true, source: 'loopback', ownerExpiresAt: null }],
    [{ authenticated: true, isLoopback: true, source: 'loopback', ownerIdleExpiresAt: 123 },
      { authenticated: true, isLoopback: true, source: 'loopback', ownerIdleExpiresAt: 123 }],
    [{ authenticated: false, isLoopback: true, source: 'loopback' }, { authenticated: false, isLoopback: true, source: 'loopback' }],
  ];
  for (const authRows of invalidRows) {
    const fixture = scopeHarness({ authRows });
    assert.equal(await fixture.scope.prepare(), null);
    assert.equal(fixture.scope.snapshot().code, 'private_scope_principal_unavailable');
  }
});
test('private scope invalidation during manifest and digest work cannot publish an old lease', async () => {
  const manifestGate = deferred();
  const manifestReady = deferred();
  const manifestFixture = scopeHarness({ fetch: async url => {
    if (url !== '/api/auth/identity') throw new Error('unexpected endpoint');
    manifestReady.resolve();
    return manifestGate.promise;
  } });
  const pendingManifest = manifestFixture.scope.prepare();
  await manifestReady.promise;
  manifestFixture.scope.invalidate('test');
  manifestGate.resolve({ ok: true, status: 200, json: async () => ({
    ok: true, auth: ownerAuth(), manifest: { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' },
  }) });
  assert.equal(await pendingManifest, null);
  assert.equal(manifestFixture.scope.capture(), null);

  const digestGate = deferred();
  const digestReady = deferred();
  const digestFixture = scopeHarness({ crypto: { subtle: { digest: async () => { digestReady.resolve(); return digestGate.promise; } } } });
  const pendingDigest = digestFixture.scope.prepare();
  await digestReady.promise;
  digestFixture.scope.invalidate('newer_auth');
  digestGate.resolve(Uint8Array.from(Array(32).fill(1)).buffer);
  assert.equal(await pendingDigest, null);
  assert.equal(digestFixture.scope.capture(), null);
});
test('private scope joins concurrent preparation and a newer preparation cannot be clobbered', async () => {
  const gate = deferred();
  const firstFetchStarted = deferred();
  let calls = 0;
  const fixture = scopeHarness({ fetch: async (url) => {
    calls += 1;
    if (calls === 1) { firstFetchStarted.resolve(); return gate.promise; }
    if (url !== '/api/auth/identity') throw new Error('unexpected endpoint');
    return { ok: true, status: 200, json: async () => ({
      ok: true, auth: ownerAuth({ ownerGeneration: 6 }),
      manifest: { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' },
    }) };
  } });
  const old = fixture.scope.prepare();
  assert.equal(fixture.scope.prepare(), old);
  await firstFetchStarted.promise;
  fixture.scope.invalidate('new auth');
  const newer = fixture.scope.prepare();
  const currentLease = await newer;
  gate.resolve({ ok: true, status: 200, json: async () => ({
    ok: true, auth: ownerAuth(), manifest: { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' },
  }) });
  assert.equal(await old, null);
  assert.equal(fixture.scope.capture(), currentLease);
  assert.equal(fixture.scope.isCurrent(currentLease), true);
});
test('private scope consumes advisory callback failures and rejects unsafe origins and names', async () => {
  const fixture = scopeHarness({ onStateChange() { throw new Error('callback secret'); } });
  const lease = await fixture.scope.prepare();
  assert.ok(lease);
  const rejected = scopeHarness({ onStateChange: () => Promise.reject(new Error('callback secret')) });
  assert.ok(await rejected.scope.prepare());
  const badOrigin = scopeHarness({ location: { origin: 'https://user:pass@example.test' } });
  assert.equal(await badOrigin.scope.prepare(), null);
  assert.equal(badOrigin.calls.length, 0);
  const longOrigin = scopeHarness({ location: { origin: `https://${'a'.repeat(2040)}.test` } });
  assert.equal(await longOrigin.scope.prepare(), null);
  assert.equal(longOrigin.calls.length, 0);
  assert.throws(() => fixture.scope.key('  ', lease), { message: 'invalid_private_scope_name' });
  assert.throws(() => fixture.scope.key('x\u0000y', lease), { message: 'invalid_private_scope_name' });
  assert.throws(() => fixture.scope.key('x'.repeat(257), lease), { message: 'invalid_private_scope_name' });
});
test('private scope lease helpers match fresh auth and actual instance only as denials', async () => {
  const fixture = scopeHarness();
  const lease = await fixture.scope.prepare();
  assert.equal(typeof fixture.scope.matchesAuth, 'function');
  assert.equal(typeof fixture.scope.matchesInstance, 'function');
  assert.equal(typeof fixture.scope.continuityKey, 'function');
  assert.equal(fixture.scope.matchesAuth(ownerAuth({
    displayLabel: 'Changed label', scopes: ['admin'], stepUpFresh: false,
    ownerExpiresAt: 123, ownerIdleExpiresAt: 456,
  }), lease), true);
  assert.equal(fixture.scope.matchesAuth(ownerAuth({ ownerSessionId: 'owner-session-b' }), lease), false);
  assert.equal(fixture.scope.matchesAuth(ownerAuth({ ownerSessionId: 'x'.repeat(161) }), lease), false);
  assert.equal(fixture.scope.matchesAuth(ownerAuth({ ownerExpiresAt: null }), lease), true);
  assert.equal(fixture.scope.matchesAuth({
    authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-a', ownerExpiresAt: null,
  }, lease), false);
  assert.equal(fixture.scope.matchesAuth({
    authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'd'.repeat(161),
  }, lease), false);
  assert.equal(fixture.scope.matchesAuth({ ...ownerAuth(), ownerGeneration: Number.MAX_SAFE_INTEGER + 1 }, lease), false);
  assert.equal(fixture.scope.matchesInstance('instance-a', lease), true);
  assert.equal(fixture.scope.matchesInstance('instance-b', lease), false);
  assert.equal(fixture.scope.matchesInstance(' instance-a', lease), false);
  assert.equal(fixture.scope.matchesInstance(null, lease), false);
  assert.equal(fixture.scope.matchesAuth(ownerAuth(), { ...lease }), false);
  assert.equal(fixture.scope.matchesInstance('instance-a', { ...lease }), false);
  assert.throws(() => fixture.scope.continuityKey({ ...lease }), { message: 'stale_private_scope' });
  fixture.scope.invalidate('test');
  assert.equal(fixture.scope.matchesAuth(ownerAuth(), lease), false);
  assert.equal(fixture.scope.matchesInstance('instance-a', lease), false);
  assert.throws(() => fixture.scope.continuityKey(lease), { message: 'stale_private_scope' });
  assert.equal(fixture.scope.snapshot().status, 'blocked');
});
test('private scope continuity distinguishes owner sessions but ignores display and freshness changes', async () => {
  const fixture = scopeHarness();
  const leaseA = await fixture.scope.prepare();
  const firstPartition = fixture.scope.key('draft', leaseA);
  const continuityA = fixture.scope.continuityKey(leaseA);
  assert.match(continuityA, /^[a-f0-9]{64}$/);
  assert.equal(fixture.scope.matchesAuth(ownerAuth({
    displayLabel: 'Renamed', scopes: ['read'], stepUpFresh: true,
    ownerExpiresAt: 200, ownerIdleExpiresAt: 100,
  }), leaseA), true);

  const sameSession = ownerAuth({
    displayLabel: 'Renamed', scopes: ['admin'], stepUpFresh: false,
    ownerExpiresAt: 900, ownerIdleExpiresAt: 800,
  });
  fixture.authRows[0] = sameSession;
  fixture.authRows[1] = sameSession;
  fixture.setAuthIndex(0);
  const sameSessionLease = await fixture.scope.prepare();
  assert.notEqual(sameSessionLease, leaseA);
  assert.equal(fixture.scope.key('draft', sameSessionLease), firstPartition);
  assert.equal(fixture.scope.continuityKey(sameSessionLease), continuityA);

  const newSession = ownerAuth({ ownerSessionId: 'owner-session-b', ownerGeneration: 4 });
  fixture.authRows[0] = newSession;
  fixture.authRows[1] = newSession;
  fixture.setAuthIndex(0);
  const newSessionLease = await fixture.scope.prepare();
  assert.equal(fixture.scope.key('draft', newSessionLease), firstPartition);
  assert.notEqual(fixture.scope.continuityKey(newSessionLease), continuityA);
});
test('private scope continuity changes with actor, generation, instance, or origin', async () => {
  const owner = scopeHarness();
  const ownerLease = await owner.scope.prepare();
  const ownerPartition = owner.scope.key('draft', ownerLease);
  const ownerContinuity = owner.scope.continuityKey(ownerLease);
  const cases = [
    scopeHarness({ authRows: [ownerAuth({ ownerGeneration: 5 }), ownerAuth({ ownerGeneration: 5 })] }),
    scopeHarness({ authRows: [
      { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-b' },
      { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-b' },
    ] }),
    scopeHarness({ manifest: { ok: true, identity: { instanceId: 'instance-b' }, instanceId: 'instance-b' } }),
    scopeHarness({ location: { origin: 'https://other.example.test' } }),
  ];
  for (const changed of cases) {
    const changedLease = await changed.scope.prepare();
    assert.ok(changedLease);
    assert.notEqual(changed.scope.key('draft', changedLease), ownerPartition);
    assert.notEqual(changed.scope.continuityKey(changedLease), ownerContinuity);
  }
});
test('private scope keeps device and local continuity stable across exact-identity prepares', async () => {
  const principals = [
    { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-a' },
    { authenticated: true, isLoopback: true, source: 'loopback' },
  ];
  for (const principal of principals) {
    const fixture = scopeHarness({ authRows: [principal, principal] });
    const firstLease = await fixture.scope.prepare();
    const firstContinuity = fixture.scope.continuityKey(firstLease);
    fixture.authRows[0] = { ...principal, displayLabel: 'Updated', scopes: ['admin'], stepUpFresh: false };
    fixture.authRows[1] = { ...principal, displayLabel: 'Updated', scopes: ['admin'], stepUpFresh: false };
    fixture.setAuthIndex(0);
    const secondLease = await fixture.scope.prepare();
    assert.notEqual(secondLease, firstLease);
    assert.equal(fixture.scope.continuityKey(secondLease), firstContinuity);
  }
});
test('private scope verifies a current lease without replacing it or hashing again', async () => {
  let digests = 0;
  const crypto = { subtle: { digest: async (...args) => {
    digests += 1;
    return webcrypto.subtle.digest(...args);
  } } };
  let notifications = 0;
  const fixture = scopeHarness({ crypto, onStateChange: () => { notifications += 1; } });
  const lease = await fixture.scope.prepare();
  const originalKey = fixture.scope.key('draft', lease);
  const originalContinuity = fixture.scope.continuityKey(lease);
  const beforeDigests = digests;
  const beforeNotifications = notifications;

  assert.equal(typeof fixture.scope.verifyCurrent, 'function');
  assert.equal(await fixture.scope.verifyCurrent(lease), true);
  assert.equal(fixture.scope.capture(), lease);
  assert.equal(fixture.scope.isCurrent(lease), true);
  assert.equal(fixture.scope.key('draft', lease), originalKey);
  assert.equal(fixture.scope.continuityKey(lease), originalContinuity);
  assert.equal(digests, beforeDigests);
  assert.equal(notifications, beforeNotifications);
  assert.deepEqual(fixture.calls.slice(-1).map(call => call.url), ['/api/auth/identity']);
});
test('private scope re-verifies genuine env auth by resolver identity, ignoring display and scope hints', async () => {
  let digests = 0;
  const crypto = { subtle: { digest: async (...args) => {
    digests += 1;
    return webcrypto.subtle.digest(...args);
  } } };
  const firstAuth = projectedEnvAuth('env-live-verify-same', 'display-before', ['read']);
  const sameCredentialAuth = projectedEnvAuth('env-live-verify-same', 'display-after', ['respond']);
  assert.equal(firstAuth.source, 'env-scoped-token');
  assert.equal(firstAuth.privateStatePrincipalId, sameCredentialAuth.privateStatePrincipalId);
  const authRows = [firstAuth, firstAuth];
  const storage = memoryStorage();
  const states = [];
  const fixture = scopeHarness({ authRows, storage, crypto, onStateChange: state => states.push(state) });
  const lease = await fixture.scope.prepare();
  const scoped = fixture.scope.storageFor(lease);
  const key = fixture.scope.key('draft', lease);
  const databaseName = fixture.scope.databaseName('drafts', lease);
  const continuity = fixture.scope.continuityKey(lease);
  scoped.setItem('draft', 'same resolver credential bytes');
  const beforeDigests = digests;
  const beforeNotifications = states.length;

  authRows.push(sameCredentialAuth, sameCredentialAuth);
  fixture.setAuthIndex(2);
  assert.equal(await fixture.scope.verifyCurrent(lease), true);
  assert.equal(fixture.scope.capture(), lease);
  assert.equal(fixture.scope.isCurrent(lease), true);
  assert.equal(lease.epoch, fixture.scope.snapshot().epoch);
  assert.equal(fixture.scope.key('draft', lease), key);
  assert.equal(fixture.scope.databaseName('drafts', lease), databaseName);
  assert.equal(fixture.scope.continuityKey(lease), continuity);
  assert.equal(scoped.getItem('draft'), 'same resolver credential bytes');
  assert.equal(digests, beforeDigests);
  assert.equal(states.length, beforeNotifications);
});
test('private scope blocks a genuinely changed env credential and re-prepares a separate namespace', async () => {
  const firstAuth = projectedEnvAuth('env-live-verify-before', 'display', ['read']);
  const changedAuth = projectedEnvAuth('env-live-verify-after', 'display', ['read']);
  assert.notEqual(firstAuth.privateStatePrincipalId, changedAuth.privateStatePrincipalId);
  const authRows = [firstAuth, firstAuth, changedAuth, changedAuth];
  const storage = memoryStorage();
  const states = [];
  const fixture = scopeHarness({ authRows, storage, onStateChange: state => states.push(state) });
  const oldLease = await fixture.scope.prepare();
  const oldFacade = fixture.scope.storageFor(oldLease);
  const oldKey = fixture.scope.key('draft', oldLease);
  const oldDatabaseName = fixture.scope.databaseName('drafts', oldLease);
  oldFacade.setItem('draft', 'previous namespace bytes');
  fixture.setAuthIndex(2);

  assert.equal(await fixture.scope.verifyCurrent(oldLease), false);
  assert.equal(fixture.scope.capture(), null);
  assert.equal(fixture.scope.snapshot().status, 'blocked');
  assert.equal(fixture.scope.snapshot().code, 'private_scope_principal_unavailable');
  assert.equal(fixture.scope.snapshot().principalKind, null);
  assert.equal(oldFacade.getItem('draft'), null);
  assert.throws(() => oldFacade.setItem('draft', 'must not overwrite'), { message: 'stale_private_scope' });
  assert.throws(() => oldFacade.removeItem('draft'), { message: 'stale_private_scope' });
  assert.equal(storage.getItem(oldKey), 'previous namespace bytes');
  assert.equal(states.filter(state => state.status === 'ready').length, 1);

  const newLease = await fixture.scope.prepare();
  assert.ok(newLease);
  assert.notEqual(newLease, oldLease);
  const newKey = fixture.scope.key('draft', newLease);
  const newDatabaseName = fixture.scope.databaseName('drafts', newLease);
  assert.notEqual(newKey, oldKey);
  assert.notEqual(newDatabaseName, oldDatabaseName);
  const newFacade = fixture.scope.storageFor(newLease);
  newFacade.setItem('draft', 'new credential namespace bytes');
  assert.equal(newFacade.getItem('draft'), 'new credential namespace bytes');
  assert.equal(oldFacade.getItem('draft'), null);
  assert.throws(() => oldFacade.setItem('draft', 'stale overwrite'), { message: 'stale_private_scope' });
  assert.equal(storage.getItem(oldKey), 'previous namespace bytes');
  assert.equal(storage.getItem(newKey), 'new credential namespace bytes');
  assert.equal(fixture.scope.capture(), newLease);
  assert.equal(fixture.scope.snapshot().principalKind, 'env');
  assert.equal(states.filter(state => state.status === 'ready').length, 2);
});
test('held env verification cannot overwrite a newer credential scope', async () => {
  const firstAuth = projectedEnvAuth('env-live-held-before', 'display-a', ['read']);
  const nextAuth = projectedEnvAuth('env-live-held-after', 'display-b', ['respond']);
  assert.notEqual(firstAuth.privateStatePrincipalId, nextAuth.privateStatePrincipalId);
  const jsonGate = deferred();
  const jsonStarted = deferred();
  let selectedAuth = firstAuth;
  let holdNextAuthJson = false;
  const fetch = async url => {
    if (url !== '/api/auth/identity') throw new Error('unexpected endpoint');
    const auth = selectedAuth;
    if (holdNextAuthJson) {
      holdNextAuthJson = false;
      return { ok: true, status: 200, json: () => { jsonStarted.resolve(); return jsonGate.promise; } };
    }
    return { ok: true, status: 200, json: async () => ({
      ok: true, auth, manifest: { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' },
    }) };
  };
  const storage = memoryStorage();
  const states = [];
  const fixture = scopeHarness({ fetch, storage, onStateChange: state => states.push(state) });
  const oldLease = await fixture.scope.prepare();
  const oldFacade = fixture.scope.storageFor(oldLease);
  const oldKey = fixture.scope.key('draft', oldLease);
  oldFacade.setItem('draft', 'held namespace bytes');

  holdNextAuthJson = true;
  const heldVerification = fixture.scope.verifyCurrent(oldLease);
  await jsonStarted.promise;
  selectedAuth = nextAuth;
  const replacement = await fixture.scope.prepare();
  assert.ok(replacement);
  assert.notEqual(fixture.scope.key('draft', replacement), oldKey);
  const replacementFacade = fixture.scope.storageFor(replacement);
  const replacementKey = fixture.scope.key('draft', replacement);
  replacementFacade.setItem('draft', 'replacement namespace bytes');
  const notificationsBeforeHeldResult = states.length;

  jsonGate.resolve({ ok: true, auth: firstAuth,
    manifest: { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' } });
  assert.equal(await heldVerification, false);
  assert.equal(fixture.scope.capture(), replacement);
  assert.equal(fixture.scope.isCurrent(replacement), true);
  assert.equal(states.length, notificationsBeforeHeldResult);
  assert.equal(replacementFacade.getItem('draft'), 'replacement namespace bytes');
  assert.equal(oldFacade.getItem('draft'), null);
  assert.throws(() => oldFacade.setItem('draft', 'late stale overwrite'), { message: 'stale_private_scope' });
  assert.equal(storage.getItem(oldKey), 'held namespace bytes');
  assert.equal(storage.getItem(replacementKey), 'replacement namespace bytes');
});
test('private scope rejects stale and forged verification candidates before side effects', async () => {
  let calls = 0;
  const fixture = scopeHarness({ fetch: async () => { calls += 1; throw new Error('unexpected'); } });
  assert.equal(await fixture.scope.verifyCurrent({ epoch: 0 }), false);
  assert.equal(await fixture.scope.verifyCurrent(null), false);
  assert.equal(calls, 0);
  assert.equal(fixture.scope.snapshot().status, 'blocked');
});
test('private scope verification failure blocks only the current lease and retains all stored bytes', async () => {
  const cases = [
    { name: 'owner session', target: 'fixture', change: fixture => {
      fixture.authRows[0] = ownerAuth({ ownerSessionId: 'owner-session-b' });
      fixture.authRows[1] = fixture.authRows[0];
      fixture.setAuthIndex(0);
    } },
    { name: 'owner generation', target: 'fixture', change: fixture => {
      fixture.authRows[0] = ownerAuth({ ownerGeneration: 5 });
      fixture.authRows[1] = fixture.authRows[0];
      fixture.setAuthIndex(0);
    } },
    // "auth changes between reads" is unreachable — one atomic read cannot
    // observe two principals (the 'owner session' case covers a changed principal).
    { name: 'instance identity', target: 'manifest', change: manifest => Object.assign(manifest, {
      identity: { instanceId: 'instance-b' }, instanceId: 'instance-b',
    }) },
    { name: 'malformed actual identity', target: 'manifest', change: manifest => {
      manifest.identity.instanceId = ' instance-a ';
    } },
    { name: 'actual identity clone marker', target: 'manifest', change: manifest => {
      manifest.identity.cloneDetected = true;
    } },
    { name: 'origin', target: 'location', change: location => { location.origin = 'https://other.example.test'; } },
  ];
  for (const scenario of cases) {
    const storage = memoryStorage({ legacy: 'untouched' });
    const manifest = { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' };
    const location = { origin: 'https://ctm.example.test' };
    const fixture = scopeHarness({ storage, manifest, location });
    const lease = await fixture.scope.prepare();
    const scoped = fixture.scope.storageFor(lease);
    scoped.setItem('draft', scenario.name);
    const key = fixture.scope.key('draft', lease);

    scenario.change(scenario.target === 'fixture' ? fixture : scenario.target === 'location' ? location : manifest);

    assert.equal(await fixture.scope.verifyCurrent(lease), false, scenario.name);
    assert.equal(fixture.scope.snapshot().status, 'blocked', scenario.name);
    assert.equal(scoped.getItem('draft'), null, scenario.name);
    assert.equal(storage.getItem(key), scenario.name, scenario.name);
    assert.equal(storage.getItem('legacy'), 'untouched', scenario.name);
  }
});
test('private scope verification joins one sequence and cannot clobber a newer preparation', async () => {
  const gate = deferred();
  const held = deferred();
  let holdNextAuth = false;
  let authCalls = 0;
  const identity = auth => ({ ok: true, status: 200, json: async () => ({
    ok: true, auth, manifest: { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' },
  }) });
  const fetch = async url => {
    if (url !== '/api/auth/identity') throw new Error('unexpected endpoint');
    authCalls += 1;
    if (holdNextAuth) {
      holdNextAuth = false;
      held.resolve();
      return gate.promise;
    }
    return identity(authCalls >= 2 ? ownerAuth({ ownerGeneration: 6 }) : ownerAuth());
  };
  const fixture = scopeHarness({ fetch });
  const original = await fixture.scope.prepare();

  holdNextAuth = true;
  const firstVerification = fixture.scope.verifyCurrent(original);
  const joinedVerification = fixture.scope.verifyCurrent(original);
  assert.equal(firstVerification, joinedVerification);
  await held.promise;
  const replacement = await fixture.scope.prepare();
  assert.ok(replacement);
  assert.notEqual(replacement, original);
  gate.resolve(identity(ownerAuth()));
  assert.equal(await firstVerification, false);
  assert.equal(fixture.scope.capture(), replacement);
  assert.equal(fixture.scope.isCurrent(replacement), true);
});
test('private scope verification denies device changes and HTTP auth or manifest failures', async () => {
  const device = { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-a' };
  const deviceFixture = scopeHarness({ authRows: [device, device] });
  const deviceLease = await deviceFixture.scope.prepare();
  deviceFixture.authRows[0] = { ...device, deviceId: 'phone-b' };
  deviceFixture.authRows[1] = deviceFixture.authRows[0];
  deviceFixture.setAuthIndex(0);
  assert.equal(await deviceFixture.scope.verifyCurrent(deviceLease), false);
  assert.equal(deviceFixture.scope.snapshot().code, 'private_scope_principal_unavailable');

  for (const status of [401, 403, 503]) {
    let deny = false;
    const fetch = async url => {
      if (url !== '/api/auth/identity') throw new Error('unexpected endpoint');
      if (deny) return { ok: false, status, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({
        ok: true, auth: ownerAuth(), manifest: { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' },
      }) };
    };
    const fixture = scopeHarness({ fetch });
    const lease = await fixture.scope.prepare();
    deny = true;
    assert.equal(await fixture.scope.verifyCurrent(lease), false);
    assert.equal(fixture.scope.snapshot().code, 'private_scope_auth_unavailable');
    assert.equal(fixture.scope.snapshot().httpStatus, status);
  }

  // A 200 identity read whose manifest block is unusable is identity class (no
  // HTTP status): the manifest no longer has its own request.
  let breakManifest = false;
  const manifestFixture = scopeHarness({ fetch: async url => {
    if (url !== '/api/auth/identity') throw new Error('unexpected endpoint');
    return { ok: true, status: 200, json: async () => ({
      ok: true, auth: ownerAuth(),
      manifest: breakManifest
        ? { ok: true, identity: { instanceId: 'instance-b' }, instanceId: 'instance-b' }
        : { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' },
    }) };
  } });
  const manifestLease = await manifestFixture.scope.prepare();
  breakManifest = true;
  assert.equal(await manifestFixture.scope.verifyCurrent(manifestLease), false);
  assert.equal(manifestFixture.scope.snapshot().code, 'private_scope_identity_unavailable');
  assert.equal(manifestFixture.scope.snapshot().httpStatus, undefined);
});
test('private scope verifies unchanged device and local leases without changing their identity', async () => {
  const principals = [
    { authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'phone-a' },
    { authenticated: true, isLoopback: true, source: 'loopback' },
  ];
  for (const principal of principals) {
    let digests = 0;
    const crypto = { subtle: { digest: async (...args) => {
      digests += 1;
      return webcrypto.subtle.digest(...args);
    } } };
    const fixture = scopeHarness({ authRows: [principal, principal], crypto });
    const lease = await fixture.scope.prepare();
    const key = fixture.scope.key('draft', lease);
    const continuity = fixture.scope.continuityKey(lease);
    const before = digests;
    assert.equal(await fixture.scope.verifyCurrent(lease), true);
    assert.equal(fixture.scope.capture(), lease);
    assert.equal(fixture.scope.key('draft', lease), key);
    assert.equal(fixture.scope.continuityKey(lease), continuity);
    assert.equal(digests, before);
  }
});
test('private scope ignores held verification JSON after invalidation and a new prepare', async () => {
  const jsonGate = deferred();
  const jsonStarted = deferred();
  let authCalls = 0;
  let holdVerificationJson = false;
  const identity = auth => ({ ok: true, status: 200, json: async () => ({
    ok: true, auth, manifest: { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' },
  }) });
  const fetch = async url => {
    if (url !== '/api/auth/identity') throw new Error('unexpected endpoint');
    authCalls += 1;
    const auth = authCalls >= 2 ? ownerAuth({ ownerGeneration: 6 }) : ownerAuth();
    if (holdVerificationJson) {
      holdVerificationJson = false;
      return { ok: true, status: 200, json: () => { jsonStarted.resolve(); return jsonGate.promise; } };
    }
    return identity(auth);
  };
  const fixture = scopeHarness({ fetch });
  const original = await fixture.scope.prepare();
  holdVerificationJson = true;
  const pendingVerification = fixture.scope.verifyCurrent(original);
  await jsonStarted.promise;
  fixture.scope.invalidate('auth_changed');
  const replacement = await fixture.scope.prepare();
  assert.ok(replacement);
  jsonGate.resolve({ ok: true, auth: ownerAuth(),
    manifest: { ok: true, identity: { instanceId: 'instance-a' }, instanceId: 'instance-a' } });
  assert.equal(await pendingVerification, false);
  assert.equal(fixture.scope.capture(), replacement);
  assert.equal(fixture.scope.isCurrent(replacement), true);
});
test('private scope invalidation during the second continuity digest cannot publish', async () => {
  const secondDigest = deferred();
  const secondDigestStarted = deferred();
  let digestCalls = 0;
  const crypto = { subtle: { digest: async (algorithm, bytes) => {
    digestCalls += 1;
    if (digestCalls === 1) return webcrypto.subtle.digest(algorithm, bytes);
    secondDigestStarted.resolve();
    return secondDigest.promise;
  } } };
  const fixture = scopeHarness({ crypto });
  assert.equal(typeof fixture.scope.continuityKey, 'function');
  const pending = fixture.scope.prepare();
  await secondDigestStarted.promise;
  assert.equal(digestCalls, 2);
  fixture.scope.invalidate('identity_changed');
  secondDigest.resolve(await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode('held continuity')));
  assert.equal(await pending, null);
  assert.equal(fixture.scope.capture(), null);
  assert.equal(fixture.scope.snapshot().status, 'blocked');
});
test('private scope second continuity digest failure retains prior namespace bytes', async () => {
  const storage = memoryStorage();
  const prior = scopeHarness({ storage });
  const priorLease = await prior.scope.prepare();
  prior.scope.storageFor(priorLease).setItem('draft', 'keep after failed continuity');
  let digestCalls = 0;
  const crypto = { subtle: { digest: async (algorithm, bytes) => {
    digestCalls += 1;
    if (digestCalls === 2) throw new Error('private digest detail');
    return webcrypto.subtle.digest(algorithm, bytes);
  } } };
  const failed = scopeHarness({ storage, crypto });
  assert.equal(await failed.scope.prepare(), null);
  assert.equal(failed.scope.snapshot().code, 'private_scope_hash_unavailable');
  assert.equal(storage.getItem(prior.scope.key('draft', priorLease)), 'keep after failed continuity');
});
test('a blocked fence denies all private effects without constructor storage or timer access', async () => {
  let current = false;
  const fixture = fencedOutbox({ isCurrent: () => current });
  assert.deepEqual(fixture.accesses, []);
  assert.deepEqual(fixture.timers.size, 0);
  assert.deepEqual(fixture.outbox.list('s'), []);
  assert.deepEqual(fixture.outbox.listPending('s'), []);
  assert.equal(fixture.outbox.getRestoreSlot('s'), null);
  assert.equal(fixture.outbox.restore('s', 'id'), null);
  assert.equal(fixture.outbox.append('s', 'text'), null);
  assert.equal(fixture.outbox.ack('s', 'id', { status: 'sent', reason: 'durable_user_message_appended' }), false);
  assert.equal(fixture.outbox.dismiss('s', 'id'), false);
  assert.deepEqual(await fixture.outbox.drain('s', { send: async () => assert.fail('stale transport') }), []);
  assert.deepEqual(fixture.outbox.reconcile('s', []), { acked: [], archived: [] });
  assert.deepEqual(fixture.accesses, []);
  let notified = 0;
  const unsubscribe = fixture.outbox.onChange(() => { notified += 1; });
  current = true;
  fixture.outbox.append('s', 'text');
  assert.equal(notified, 0, 'a stale subscription must not attach to the later scope');
  unsubscribe();
});
test('constructor and blocked reads do not resolve global localStorage', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let touches = 0;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { touches += 1; return memoryStorage(); },
  });
  try {
    const outbox = PromptOutbox.createPromptOutbox({ isCurrent: () => false });
    assert.equal(touches, 0);
    assert.deepEqual(outbox.list('s'), []);
    assert.equal(touches, 0);
    outbox.dispose();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});
test('global localStorage getter is read once and stale getter results are not published', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let getterCalls = 0;
  let current = true;
  const staleStorage = memoryStorage({ 'ctm.promptOutbox.s': JSON.stringify([{ clientMessageId: 'stale', state: 'pending' }]) });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { getterCalls += 1; current = false; return staleStorage; },
  });
  try {
    const outbox = PromptOutbox.createPromptOutbox({ isCurrent: () => current });
    assert.deepEqual(outbox.list('s'), []);
    assert.equal(getterCalls, 1);
    outbox.dispose();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});
test('a throwing global localStorage getter is contained without a second attempt', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  let getterCalls = 0;
  let sends = 0;
  const timers = [];
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { getterCalls += 1; throw new Error('storage denied'); },
  });
  try {
    const outbox = PromptOutbox.createPromptOutbox({
      setTimer(fn) { timers.push(fn); return timers.length; },
      isCurrent: () => true,
    });
    assert.deepEqual(outbox.list('s'), []);
    assert.equal(outbox.append('s', 'text'), null);
    assert.equal(outbox.scheduleRetry('s', { send() { sends += 1; } }), false);
    assert.equal(getterCalls, 1);
    assert.equal(sends, 0);
    assert.deepEqual(timers, []);
    outbox.dispose();
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});
test('a predicate that disposes synchronously cannot authorize the current operation', () => {
  let outbox;
  let disposeOnCheck = false;
  let idCalls = 0;
  const fixture = fencedOutbox({ isCurrent: () => {
    if (disposeOnCheck) outbox.dispose();
    return true;
  } });
  outbox = fixture.outbox;
  const guarded = PromptOutbox.createPromptOutbox({
    storage: fixture.storage,
    isCurrent: () => {
      if (disposeOnCheck) outbox.dispose();
      return true;
    },
    createId() { idCalls += 1; return 'late-id'; },
  });
  outbox = guarded;
  let notifications = 0;
  guarded.onChange(() => { notifications += 1; });
  fixture.accesses.length = 0;
  disposeOnCheck = true;

  assert.equal(guarded.append('s', 'text'), null);
  assert.equal(idCalls, 0, 'a predicate that disposes must not authorize later append work');
  assert.deepEqual(fixture.accesses, []);
  assert.equal(notifications, 0);
  assert.equal(fixture.timers.size, 0);
});
test('scheduleRetry returns false when backoff invalidates its captured scope', () => {
  let current = true;
  let invalidated = false;
  const fixture = fencedOutbox({
    isCurrent: () => current,
  });
  assert.ok(fixture.outbox.append('s', 'text'));
  fixture.accesses.length = 0;
  const outbox = PromptOutbox.createPromptOutbox({
    storage: fixture.storage,
    isCurrent: () => current,
    delayFor() { current = false; invalidated = true; return 1; },
    setTimer(fn, delay) { fixture.timers.set(0, { fn, delay }); return 0; },
    clearTimer(id) { fixture.timers.delete(id); },
  });
  assert.ok(outbox);

  assert.equal(outbox.scheduleRetry('s', { send() { assert.fail('invalidated retry must not send'); } }), false);
  assert.equal(invalidated, true);
  assert.equal(fixture.timers.size, 0);
  const accessCountAtInvalidation = fixture.accesses.length;
  assert.equal(accessCountAtInvalidation, 1, 'only the selection read may precede backoff invalidation');
});
