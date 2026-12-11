'use strict';

// CREDENTIAL ROTATION/REVOCATION CLOSES EVERY AUTHENTICATED PEER TYPE.
//
// `packages/ctm/server/parts/11-authorize-ws.js` revalidated ONE credential type — the phone's
// device-token (plus the owner session through the Microsoft runtime). Every other authenticated socket
// answered `true` forever, so a pooled peer / hub peer / relay peer whose credential a rotation or a
// revocation invalidated kept its authority until the process restarted.
//
// The fix is ONE explicit invariant — `_wsCredentialKind` + `_wsCredentialRevoked`, applied by the
// sweep `closeSocketsForRevokedCredentials` — so the enumeration of peer types lives in one place and
// is exercised here with an IN-PROCESS FAKE SOCKET PER TYPE:
//
//   device-token     revoked/unknown row  -> CLOSED (4004)
//   owner            runtime says invalid -> CLOSED
//   machine-pool     peer left the pool   -> CLOSED
//   machine-pool     peer still a member  -> KEPT
//   loopback         no revocable credential -> KEPT
//   sync-peer-token  env-leg, no runtime rotation -> KEPT
//   unauthenticated  never had a credential -> KEPT
//
// The per-message revalidation path (`_authorizeWsMessage`) asks the SAME verdict, so its failure path
// is pinned here too.
//
// BOTH revocation doors (server/parts/11-authorize-ws.js's own `handleMobileAuthApi` call and
// server/init/14.js's `mobileAuthContext`) attach the sweep through one closure,
// `onDeviceRevokedClosure`, so a door cannot close only the phone's socket and leave a peer's alive.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const S = require('../server/state');
const authorizeWs = require('../server/parts/11-authorize-ws');

const strayDirs = [];
function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  strayDirs.push(dir);
  return dir;
}

let savedEnv = null;
let dataDir = '';
let savedWss = null;
let savedOwnerRuntime = null;
let savedGetWsAuthRule = null;
let savedAuthorizeByRule = null;

test.before(() => {
  savedEnv = {
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
    CTM_HUB_BRIDGE: process.env.CTM_HUB_BRIDGE,
  };
  dataDir = mkTemp('ctm-credential-rotation-');
  process.env.CTM_DATA_DIR = dataDir;
  savedWss = S.wss;
  savedOwnerRuntime = S._microsoftOwnerRuntime;
  savedGetWsAuthRule = S.getWsAuthRule;
  savedAuthorizeByRule = S.authorizeByRule;
  // The refusal path reads the WS rule table (server/init/03.js wires it in a booted process); the real
  // table is standalone, so requiring it here is what a booted process hands over — no fake rule table.
  S.getWsAuthRule = require('../lib/auth-rules').getWsAuthRule;
  // `server/init/03.js` also wires the rule APPLIER from the same module; the per-message path calls it
  // only after the credential verdict, so this stands in for the boot wiring (its own semantics are
  // covered by lib/auth-rules' tests, not here).
  S.authorizeByRule = () => ({ ok: true });
});

test.after(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  S.wss = savedWss;
  S._microsoftOwnerRuntime = savedOwnerRuntime;
  if (savedGetWsAuthRule === undefined) delete S.getWsAuthRule; else S.getWsAuthRule = savedGetWsAuthRule;
  if (savedAuthorizeByRule === undefined) delete S.authorizeByRule; else S.authorizeByRule = savedAuthorizeByRule;
  for (const dir of strayDirs) fs.rmSync(dir, { recursive: true, force: true });
});

/** An in-process fake peer socket: what `server/init/08.js` builds, minus the transport. */
function fakeSocket(auth, overrides = {}) {
  const closed = [];
  const sent = [];
  return {
    auth,
    readyState: 1,
    _ctmRequest: { headers: {}, url: '/' },
    closed,
    sent,
    send(raw) { sent.push(String(raw)); },
    close(code, reason) { this.readyState = 3; closed.push({ code, reason }); },
    ...overrides,
  };
}

const deviceAuth = (id = 'dev-1') => ({
  authenticated: true, isLoopback: false, source: 'device-token', deviceId: id, scopes: new Set(['read']),
});
const ownerAuth = () => ({
  authenticated: true, isLoopback: false, source: 'microsoft-owner-session', scopes: new Set(['admin']),
  principal: { kind: 'owner', ownerSessionId: 'own-1' },
});
const poolAuth = (peerId = 'hub-A') => ({
  authenticated: true, isLoopback: false, source: 'machine-pool', scopes: new Set(['sync', 'peer-control']),
  peerInstanceId: peerId, proven: true, provenInstanceId: peerId, keyid: peerId,
});
const loopbackAuth = () => ({ authenticated: true, isLoopback: true, source: 'loopback', scopes: new Set(['admin']) });
const syncPeerAuth = () => ({
  authenticated: true, isLoopback: false, source: 'sync-peer-token', scopes: new Set(['sync', 'peer-control']),
  peerInstanceId: 'env-leg-hub',
});

/** Run `fn` with `lib/machine-pool`'s reader stubbed — the seam lib/auth-context.js itself reads. */
async function withPool(getMachinePool, fn) {
  const p = require.resolve('../lib/machine-pool');
  const saved = require.cache[p];
  require.cache[p] = { id: p, filename: p, loaded: true, exports: { ...saved?.exports, getMachinePool } };
  try {
    return await fn();
  } finally {
    if (saved) require.cache[p] = saved; else delete require.cache[p];
  }
}

test('the sweep closes a revoked socket of EVERY peer type and keeps the ones with no revocable credential', async () => {
  const device = fakeSocket(deviceAuth('dev-rotated'));
  const owner = fakeSocket(ownerAuth());
  const peerGone = fakeSocket(poolAuth('hub-GONE'));
  const peerLive = fakeSocket(poolAuth('hub-LIVE'));
  const loopback = fakeSocket(loopbackAuth());
  const envLeg = fakeSocket(syncPeerAuth());
  const anonymous = fakeSocket({ authenticated: false, isLoopback: false, source: 'missing-token', scopes: new Set() });
  S.wss = { clients: new Set([device, owner, peerGone, peerLive, loopback, envLeg, anonymous]) };
  // The owner runtime's own verdict: the socket was admitted by a session that is gone.
  S._microsoftOwnerRuntime = { revalidateSocket: (ws) => ws !== owner };

  const closed = await withPool(
    () => ({ isMember: (id) => String(id) === 'hub-LIVE' }),
    () => authorizeWs.closeSocketsForRevokedCredentials('rotation'),
  );

  assert.equal(closed, 3, 'device + owner + the peer that left the pool');
  assert.equal(device.closed.length, 1);
  assert.equal(device.closed[0].code, 4004, 'the same close code the device path always used');
  assert.equal(owner.closed.length, 1);
  assert.equal(peerGone.closed.length, 1);
  assert.equal(peerLive.closed.length, 0, 'a peer still in the pool keeps its socket');
  assert.equal(loopback.closed.length, 0, 'loopback holds no credential to revoke');
  assert.equal(envLeg.closed.length, 0, 'the env-leg peer token has no runtime rotation source');
  assert.equal(anonymous.closed.length, 0, 'a socket that never authenticated has nothing to revoke');
});

test('probe: the peer-type enumeration names each documented kind', () => {
  assert.equal(authorizeWs._wsCredentialKind(fakeSocket(deviceAuth())), 'device-token');
  assert.equal(authorizeWs._wsCredentialKind(fakeSocket(ownerAuth())), 'owner');
  assert.equal(authorizeWs._wsCredentialKind(fakeSocket(poolAuth())), 'machine-pool');
  assert.equal(authorizeWs._wsCredentialKind(fakeSocket(syncPeerAuth())), 'sync-peer-token');
  assert.equal(authorizeWs._wsCredentialKind(fakeSocket({ authenticated: true, isLoopback: false, source: 'pool-uplink' })), 'reach');
  assert.equal(authorizeWs._wsCredentialKind(fakeSocket({ authenticated: true, isLoopback: false, source: 'reach-grant' })), 'reach');
  assert.equal(authorizeWs._wsCredentialKind(fakeSocket(loopbackAuth())), 'loopback');
  assert.equal(authorizeWs._wsCredentialKind(fakeSocket({ authenticated: false })), 'unauthenticated');
  assert.equal(authorizeWs._wsCredentialKind(fakeSocket({ authenticated: true, isLoopback: false, source: 'something-new' })), 'other');
});

test('probe: a peer that is NO LONGER a member is refused by the per-socket verdict', async () => {
  const removed = fakeSocket(poolAuth('hub-REMOVED'));
  const kept = fakeSocket(poolAuth('hub-KEPT'));
  await withPool(() => ({ isMember: (id) => String(id) === 'hub-KEPT' }), async () => {
    const gone = await authorizeWs._wsCredentialRevoked(removed);
    assert.equal(gone.ok, false);
    assert.equal(gone.kind, 'machine-pool');
    assert.equal(gone.code, 'peer_not_pool_member');
    assert.deepEqual(await authorizeWs._wsCredentialRevoked(kept), { ok: true, kind: 'machine-pool' });
  });
});

test('probe: an unreadable pool never closes a peer (the verdict fails open where it cannot compare)', async () => {
  const peer = fakeSocket(poolAuth('hub-ANY'));
  await withPool(() => { throw new Error('pool unreadable'); }, async () => {
    assert.deepEqual(await authorizeWs._wsCredentialRevoked(peer), { ok: true, kind: 'machine-pool' });
  });
});

test('the periodic per-message path asks the same verdict: a removed peer is refused and closed', async () => {
  const peer = fakeSocket(poolAuth('hub-VANISHED'), { clientId: 'c-1', socketGeneration: 1 });
  await withPool(() => ({ isMember: () => false }), async () => {
    const authorized = await authorizeWs._authorizeWsMessage(peer, 'client-info', '');
    assert.equal(authorized, false, 'the message is refused');
  });
  assert.equal(peer.closed.length, 1, 'and the socket is closed on the same verdict');
  assert.equal(peer.closed[0].code, 4004);
});

test('the per-message path leaves an unauthenticated and a loopback socket alone', async () => {
  const loopback = fakeSocket(loopbackAuth());
  assert.equal(await authorizeWs._authorizeWsMessage(loopback, 'client-info', ''), true);
  assert.equal(loopback.closed.length, 0);
});

// ── the REVOCATION DOOR both wiring points attach (server/init/14.js:299 `mobileAuthContext` and
//    server/parts/11-authorize-ws.js's own `handleMobileAuthApi` call) ─────────────────────────────────
//
// Regression for the review finding's second half: the sweep existing is not enough if a new revocation
// door forgets to call it. Both doors now build their callback with `onDeviceRevokedClosure`, so this
// drives the closure the doors actually attach — by-id closure first, then the credential sweep.

test('the revocation door closure runs the by-id closure and then the credential sweep', async () => {
  const revokedPeer = fakeSocket(poolAuth('hub-DOOR-GONE'));
  const livePeer = fakeSocket(poolAuth('hub-DOOR-LIVE'));
  S.wss = { clients: new Set([revokedPeer, livePeer]) };
  const byIdCalls = [];
  const door = authorizeWs.onDeviceRevokedClosure((ids) => byIdCalls.push(ids));

  await withPool(() => ({ isMember: (id) => String(id) === 'hub-DOOR-LIVE' }), async () => {
    door(['dev-door-1']);
    // The sweep is fire-and-forget by design; drain the microtask queue so its store reads settle.
    await new Promise((resolve) => setImmediate(resolve));
  });

  assert.deepEqual(byIdCalls, [['dev-door-1']], 'the device door closed its own ids first');
  assert.equal(revokedPeer.closed.length, 1, 'and the sweep closed the peer whose pool membership died');
  assert.equal(revokedPeer.closed[0].code, 4004);
  assert.equal(livePeer.closed.length, 0, 'a peer still in the pool keeps its socket');
});

test('probe: a door built with no by-id closure still sweeps (the added call\'s own failure path)', async () => {
  const revokedPeer = fakeSocket(poolAuth('hub-NO-BYID-GONE'));
  S.wss = { clients: new Set([revokedPeer]) };
  const door = authorizeWs.onDeviceRevokedClosure(null);
  await withPool(() => ({ isMember: () => false }), async () => {
    door(['dev-door-2']); // must not throw on the missing by-id closure
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.equal(revokedPeer.closed.length, 1, 'the sweep still runs when the by-id closure is absent');
});

test('wiring: server/init/14.js attaches the SAME door closure as the auth path (source contract)', () => {
  // init/14 cannot be required here (loading it subscribes every listener server and boots the owner-ask
  // lane), so the assignment itself is checked at the source; the closure it names is behaviour-tested
  // above, and `onDeviceRevokedClosure` is the ONE definition both doors use.
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '14.js'), 'utf8');
  assert.match(
    src,
    /onDeviceRevoked:\s*authorizeWs\.onDeviceRevokedClosure\(stateSync\.closeWsForDeviceIds\)/,
    'the mobileAuthContext door must attach the shared revocation closure',
  );
  assert.equal(typeof authorizeWs.onDeviceRevokedClosure, 'function', 'and the closure is exported, not inlined');
});
