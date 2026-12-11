'use strict';

// @test-inputs: ../../shared/request-provenance.js ../lib/transport-security.js ../lib/auth-context.js ../lib/auth-rules.js ../lib/auth-rules/init/02.js ../lib/auth-rules/parts/01-rule.js ../lib/mobile-auth-store.js ../lib/mobile-auth-device-tokens.js ../server/parts/11-authorize-ws.js

// WHO may call the phone-auth REPLICA routes.
//
//   GET  /api/phone-auth/export   (lib/api/phone-auth.js#handleExport -> lib/phone-auth-replica.js#exportPhoneAuth)
//   POST /api/phone-auth/import   (… #handleImport -> … #importPhoneAuth)
//
// The rows (lib/auth-rules/init/02.js:315-316) are `admin` + `loopbackOnly` + `peerOwner`, which is
// the SAME posture as the population-assignment pair (`:293-294`) and is exactly the class
// lib/security/auth-matrix.json reports as `loopback-or-peer-owner`. That class is a statement about the
// RULE, and the security question this file answers is the provenance half of it: which callers
// reach the loopback branch, and whether any same-host FORWARDER can make a remote caller look
// on-box (the "loopback laundering" defect, whose fix is
// packages/shared/request-provenance.js#isLoopbackRequest — the marker veto — plus the peerOwner flag).
//
// Everything here runs through the REAL pipeline pieces and nothing else:
//   * `isLoopbackRequest` — literally the function the server binds
//     (`lib/transport-security.js:648` re-exports it; `server/init/03.js:469` puts THAT on
//     `S.isLoopbackRequest`; `server/parts/11-authorize-ws.js:95-97` passes it as `isLocalhost`),
//   * `resolveAuthContext` — lib/auth-context.js:554, the resolver every HTTP request goes through,
//   * the REAL paired-device token store — lib/mobile-auth-store.js#resolveDeviceToken against an
//     in-memory sqlite database minted by the store's own claim flow (no process db, no data dir,
//     no port, no server),
//   * `getHttpAuthRule` / `authorize` — lib/auth-rules.js, the rule engine itself.
// The module-level second gate (lib/api/hub-role.js#ownerContextFor, consulted by
// lib/api/phone-auth.js#_guard) is deliberately not exercised here: it is a `require`-heavy server
// surface and its phone-auth behaviour is already pinned in tests-integration/phone-auth-replica.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

// The exact function the server uses: S.isLoopbackRequest (server/init/03.js:469) is this re-export.
const { isLoopbackRequest } = require('../lib/transport-security');
const { resolveAuthContext } = require('../lib/auth-context');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
const authStore = require('../lib/mobile-auth-store');
const peerSign = require('../lib/peer-sign');

// The `phone-auth` rows carry `peerOwner` (lib/auth-rules/init/02.js:315-316), so a
// NON-loopback caller is admitted only when its identity is PROVED by an Ed25519 signature whose id
// is an owner machine (lib/auth-rules/parts/01-rule.js:193-201). The production env-leg sender SIGNS
// (lib/remote-machine-create/parts/02-peer-credential.js `_signedPeerHeaders`, reached from
// lib/owner-machine-channel.js's `direct` channel), so the fixture signs too. The two added cases pin
// the refusals: an UNSIGNED caller (`peer_signature_required`) and a SIGNED caller whose
// `x-ctm-sync-peer` header contradicts the proved id (`peer_id_mismatch`). The roster is the
// dependency-leaf seam `setRosterKeyProvider` (the same hook lib/peer-identity.js registers in
// production); one synthetic member key stands in, and the self-instance override makes `hub-box` an
// owner machine exactly as lib/peer-identity.js's boot identity does.
const PEER_ID = 'hub-box';
const OTHER_PEER_ID = 'hub-other';
let peerDataDir = '';
let peerNonceSeq = 0;

/** The three RFC 9421 headers proving `keyid` over `method`+`path` (a fresh nonce per call). */
function peerSigHeaders({ method = 'GET', path: requestPath = '/api/phone-auth/export', keyid = PEER_ID, body = '' } = {}) {
  peerNonceSeq += 1;
  return peerSign.signRequest({ method, path: requestPath, body, keyid, nonce: `phone-auth-${peerNonceSeq}` }, { dataDir: peerDataDir });
}

// Mirrors server/parts/11-authorize-ws.js#getAuthToken for the one shape this file presents (a
// bearer header). Spelled here rather than required so this file stays off the server-part graph —
// the auth DECISION below is the real one either way; only this string reader is local.
function getAuthToken(req) {
  const bearer = /^bearer\s+(\S+)/i.exec(String(req?.headers?.authorization || ''));
  return bearer ? bearer[1] : null;
}

const ROUTES = [
  ['GET', '/api/phone-auth/export'],
  ['POST', '/api/phone-auth/import'],
];
const BOX_ORIGIN = 'http://box.invalid:3456';
const REMOTE_IP = '203.0.113.9';
// The two Host spellings `isLoopbackRequest` accepts for an on-box caller: a bare loopback name and
// (for the SSH/tailnet forward) the `<name>.localhost` form (LOCALHOST_SUBDOMAIN_RE).
const LOOPBACK_HOST = '127.0.0.1';
const FORWARD_NAME = 'box.localhost';
// The relay/tunnel shape: the forwarding headers a same-host
// terminator/proxy writes on a request it delivers from off-box (`x-forwarded-*` are two of the
// nine names in packages/shared/request-provenance.js PROXY_FORWARDING_HEADERS, `x-ctm-relay-tunnel` is the
// marker a plugin ingress terminator writes).
const FORWARD_MARKERS = {
  'x-forwarded-for': REMOTE_IP,
  'x-forwarded-proto': 'https',
  'x-ctm-relay-tunnel': '1',
};

// --- the real device store, in memory ------------------------------------------------------------

let fixture = null;

function deviceStore() {
  if (!fixture) throw new Error('device fixture not initialized');
  return fixture;
}

// A hermetic in-memory database and a REAL paired-device token, minted through the store's own
// claim flow (a site/private temp dir is never touched, and nothing is read from the data dir).
function mintDevice({ dir, label, scopes }) {
  const dbPath = path.join(dir, 'mobile-auth.db');
  const db = new Database(dbPath);
  const claim = authStore.createDeviceClaim(db, {
    origin: BOX_ORIGIN,
    label,
    scopes,
    createdBy: 'phone-auth-test',
  });
  const issued = authStore.finishDeviceClaim(db, {
    claimId: claim.id,
    secret: claim.secret,
    rpId: '127.0.0.1',
    origin: BOX_ORIGIN,
    credential: { id: `cred-${label}`, publicKey: Buffer.from(`phone-auth-${label}-public-key`), counter: 0 },
  });
  return { db, token: issued.token, deviceId: issued.device.id };
}

// A fake `req` in the shape the real pipeline sees: a socket peer and lowercased headers.
function request({ remoteAddress, host = 'box.invalid:3456', headers = {} }) {
  return {
    method: 'GET',
    url: '/api/phone-auth/export',
    headers: { host, ...headers },
    socket: { remoteAddress },
  };
}

// The box's own loopback, exactly as `isLoopbackRequest` demands it: a 127.0.0.1 socket peer AND a
// loopback Host (a bare loopback Host never rescues a remote peer, and a non-loopback Host vetoes a
// loopback one — both halves are the invariant).
function loopbackRequest(extraHeaders = {}) {
  return request({ remoteAddress: '127.0.0.1', host: `${LOOPBACK_HOST}:3456`, headers: extraHeaders });
}

// The forward's transport shape: a loopback socket peer and the Host the `<name>.localhost` forward
// spells (lib/owner-machine-channel.js:174, :308) — plus whatever forwarding marker a same-host
// terminator wrote on the way in.
function forwardedRequest(extraHeaders = {}) {
  return request({ remoteAddress: '127.0.0.1', host: `${FORWARD_NAME}:3456`, headers: extraHeaders });
}

/**
 * The request -> auth-context half of server/parts/11-authorize-ws.js#_legacyAuthContextForRequest
 * (:108-131): the real token reader, the real `isLocalhost` (isLoopbackRequest), and the real device
 * store. `env` is passed explicitly — the peer-token forms are read through it, never from the
 * process environment, so no test mutates process.env.
 */
function authFor(req, { url = `${BOX_ORIGIN}/api/phone-auth/export`, env = {}, device = null } = {}) {
  const store = device === null ? null : deviceStore();
  return resolveAuthContext(req, new URL(url), {
    config: {},
    env,
    getAuthToken,
    isLocalhost: isLoopbackRequest,
    resolveDeviceToken: (token) => (store
      ? authStore.resolveDeviceToken(store.db, token, { remoteIp: REMOTE_IP, transport: 'remote' })
      : null),
  });
}

function refusedWith(decision, code) {
  assert.equal(decision.ok, false, 'the caller must be refused');
  assert.equal(decision.status, 403, 'the refusal is a 403, not a 401');
  assert.equal(decision.code, code);
}

test('setup: the fixture mints a real paired-device token with admin in its scopes', () => {
  assert.ok(fixture, 'the fixture must exist');
  assert.equal(typeof fixture.token, 'string');
  assert.ok(fixture.token.length > 20, 'the store minted a real token');
});

test('both phone-auth rows are owner-channel admin rows (loopbackOnly + peerOwner, no reach)', () => {
  for (const [method, pathname] of ROUTES) {
    const rule = getHttpAuthRule(method, pathname);
    assert.ok(rule, `${method} ${pathname} has an explicit rule row`);
    assert.equal(rule.scope, 'admin', `${method} ${pathname} is an admin row`);
    assert.equal(rule.loopbackOnly, true, `${method} ${pathname} is loopback-only`);
    assert.equal(rule.peerOwner, true, `${method} ${pathname} admits the pool peer bearer (the owner channel)`);
    assert.notEqual(rule.peerControl, true, `${method} ${pathname} is NOT a peerControl row`);
    assert.equal(rule.reach, undefined, `${method} ${pathname} carries no reach tag`);
  }
  // …so a shared reach grant is refused structurally, exactly like the integration test asserts
  // at the rule level: the loopbackOnly gate fires first for a reach request (01-rule.js:86-88).
  const reachGrant = {
    authenticated: true,
    isLoopback: false,
    source: 'reach-grant',
    scopes: new Set(['reach:read', 'reach:drive']),
    stepUpFresh: false,
  };
  for (const [method, pathname] of ROUTES) {
    refusedWith(authorize(reachGrant, getHttpAuthRule(method, pathname), { enforceStepUp: true }), 'loopback_only');
  }
});

test('a paired-device bearer from a REMOTE address is refused (403 loopback_only)', () => {
  const device = fixture;
  const remote = request({
    remoteAddress: REMOTE_IP,
    headers: { authorization: `Bearer ${device.token}` },
  });
  assert.equal(isLoopbackRequest(remote), false, 'a non-loopback socket peer is never loopback');

  const auth = authFor(remote, { device });
  // The credential is REAL and it really resolved — so the refusal below is the loopback gate, not
  // a missing/invalid credential.
  assert.equal(auth.authenticated, true, 'the paired-device token authenticates the caller');
  assert.equal(auth.source, 'device-token');
  assert.equal(auth.deviceId, device.deviceId);
  assert.equal(auth.isLoopback, false, 'a remote caller is never loopback');
  assert.equal(auth.scopes.has('admin'), true, 'and it even holds admin — which is not enough');

  for (const [method, pathname] of ROUTES) {
    const rule = getHttpAuthRule(method, pathname);
    refusedWith(authorize(auth, rule, { enforceStepUp: true }), 'loopback_only');
  }
});

test('a loopback socket carrying a proxy/relay forwarding marker is NOT loopback — refused', () => {
  const device = fixture;
  // The provenance primitive itself, one marker at a time: the socket peer is 127.0.0.1 and the Host
  // is the box's own, and the request is STILL not loopback.
  for (const [name, value] of Object.entries(FORWARD_MARKERS)) {
    const marked = forwardedRequest({ [name]: value });
    assert.equal(isLoopbackRequest(marked), false, `${name} vetoes loopback`);
  }
  assert.equal(isLoopbackRequest(loopbackRequest()), true, 'the same request with no marker is loopback');

  // (1) the laundered DEVICE bearer: a valid paired-device token that never sees the loopback
  // blanket, because the marker stopped the shortcut first.
  const auth = authFor(forwardedRequest({
    ...FORWARD_MARKERS,
    authorization: `Bearer ${device.token}`,
  }), { device });
  assert.equal(auth.authenticated, true, 'the device token still authenticates');
  assert.equal(auth.source, 'device-token');
  assert.equal(auth.isLoopback, false, 'a forwarded request is never loopback, whatever its socket says');
  for (const [method, pathname] of ROUTES) {
    refusedWith(authorize(auth, getHttpAuthRule(method, pathname), { enforceStepUp: true }), 'loopback_only');
  }

  // (2) the same shape with NO credential: a forwarded anonymous caller is 401, never loopback admin.
  const anonymous = authFor(forwardedRequest({ ...FORWARD_MARKERS }));
  assert.equal(anonymous.authenticated, false, 'no credential, no identity');
  assert.equal(anonymous.isLoopback, false);
  for (const [method, pathname] of ROUTES) {
    const decision = authorize(anonymous, getHttpAuthRule(method, pathname), { enforceStepUp: true });
    assert.equal(decision.ok, false);
    assert.equal(decision.status, 401);
    assert.equal(decision.code, 'unauthorized');
  }
});

test('plain local loopback is admitted, and the peer-owner credential is the only remote caller admitted', () => {
  const device = fixture;
  const peerId = 'hub-box';
  const peerToken = 'phone-auth-peer-bearer';
  const peerEnv = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [peerId]: peerToken }) };

  // (1) plain on-box loopback (no marker, no credential): the rule's own admitted caller class.
  const local = authFor(loopbackRequest());
  assert.equal(local.authenticated, true);
  assert.equal(local.isLoopback, true);
  assert.equal(local.source, 'loopback');
  for (const [method, pathname] of ROUTES) {
    assert.equal(authorize(local, getHttpAuthRule(method, pathname), { enforceStepUp: true }).ok, true);
  }

  // (2) the peerOwner credential: the pool peer bearer + `X-CTM-Sync-Peer`, dialled from a
  // NON-loopback socket — lib/owner-machine-channel.js's `direct` channel, which is the only
  // non-loopback caller these rows admit. The production sender SIGNS this call, so the
  // fixture does too — the proved id is `hub-box` (an owner machine), which is what the row demands.
  const peerReq = request({
    remoteAddress: REMOTE_IP,
    headers: { authorization: `Bearer ${peerToken}`, 'x-ctm-sync-peer': peerId },
  });
  Object.assign(peerReq.headers, peerSigHeaders({ method: 'GET', path: '/api/phone-auth/export', keyid: PEER_ID }));
  const peer = authFor(peerReq, { env: peerEnv });
  assert.equal(peer.authenticated, true, 'the peer bearer authenticates');
  assert.equal(peer.source, 'sync-peer-token');
  assert.equal(peer.proven, true, 'the signature proved the identity');
  assert.equal(peer.provenInstanceId, PEER_ID);
  assert.equal(peer.isLoopback, false, 'the peer is a remote caller');
  assert.deepEqual([...peer.scopes].sort(), ['peer-control', 'sync']);
  for (const [method, pathname] of ROUTES) {
    assert.equal(authorize(peer, getHttpAuthRule(method, pathname), { enforceStepUp: true }).ok, true,
      `${method} ${pathname} admits the owner channel`);
  }

  // (2a) the SAME caller UNSIGNED proves nothing, so the peerOwner row refuses it with the
  // version-skew code `peer_signature_required` (a 403): an un-upgraded or spoofing box cannot ride
  // the owner channel by presenting the bearer alone.
  const unsignedPeer = authFor(request({
    remoteAddress: REMOTE_IP,
    headers: { authorization: `Bearer ${peerToken}`, 'x-ctm-sync-peer': peerId },
  }), { env: peerEnv });
  assert.equal(unsignedPeer.authenticated, true, 'the bearer still resolves the peer principal');
  assert.equal(unsignedPeer.proven, false, 'no signature ⇒ nothing is proved');
  for (const [method, pathname] of ROUTES) {
    const decision = authorize(unsignedPeer, getHttpAuthRule(method, pathname), { enforceStepUp: true });
    assert.equal(decision.ok, false, `${method} ${pathname} refuses the unproven caller`);
    assert.equal(decision.status, 403);
    assert.equal(decision.code, 'peer_signature_required');
  }

  // (2b) a SIGNED env caller whose header names a DIFFERENT peer is refused 401
  // `peer_id_mismatch` (mirrored from the pool branch): the signature proves `hub-box` while the
  // header claims `hub-other`, so the header is a lie about identity, not a missing credential.
  const mismatchEnv = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [peerId]: peerToken, [OTHER_PEER_ID]: peerToken }) };
  const mismatchReq = request({
    remoteAddress: REMOTE_IP,
    headers: { authorization: `Bearer ${peerToken}`, 'x-ctm-sync-peer': OTHER_PEER_ID },
  });
  Object.assign(mismatchReq.headers, peerSigHeaders({ method: 'GET', path: '/api/phone-auth/export', keyid: PEER_ID }));
  const mismatched = authFor(mismatchReq, { env: mismatchEnv });
  assert.equal(mismatched.authenticated, false, 'a contradicted identity is refused at the auth wall');
  assert.equal(mismatched.source, 'sync-peer-peer-id-mismatch');
  assert.equal(mismatched.provenIdentityMismatch, true);
  for (const [method, pathname] of ROUTES) {
    const decision = authorize(mismatched, getHttpAuthRule(method, pathname), { enforceStepUp: true });
    assert.equal(decision.ok, false, `${method} ${pathname} refuses the spoofed id`);
    assert.equal(decision.status, 401);
    assert.equal(decision.code, 'peer_id_mismatch');
  }

  // (3) the same peer bearer on the RELAY shape (loopback socket + a forwarding marker, i.e. the
  // `<name>.localhost` forward's transport): also admitted, still identified as the peer — the
  // marker never turns it into loopback admin (lib/auth-context.js:382-391).
  const relayedPeerReq = forwardedRequest({
    ...FORWARD_MARKERS,
    authorization: `Bearer ${peerToken}`,
    'x-ctm-sync-peer': peerId,
  });
  Object.assign(relayedPeerReq.headers, peerSigHeaders({ method: 'GET', path: '/api/phone-auth/export', keyid: PEER_ID }));
  const relayedPeer = authFor(relayedPeerReq, { env: peerEnv });
  assert.equal(relayedPeer.isLoopback, false, 'the relay shape is never loopback');
  assert.equal(relayedPeer.source, 'sync-peer-token');
  for (const [method, pathname] of ROUTES) {
    assert.equal(authorize(relayedPeer, getHttpAuthRule(method, pathname), { enforceStepUp: true }).ok, true);
  }

  // (4) and a DEVICE bearer on the plain loopback shape is admitted only because the request IS
  // loopback — the device credential is never even consulted, and any on-box process, credential or
  // not, holds the same admin. This is the acknowledged loopback-admin posture these rows inherit;
  // the marker check in (3) above is what keeps a forwarded remote caller out of it.
  const onBoxWithDevice = authFor(loopbackRequest({ authorization: `Bearer ${device.token}` }), { device });
  assert.equal(onBoxWithDevice.isLoopback, true);
  assert.equal(onBoxWithDevice.source, 'loopback');
  for (const [method, pathname] of ROUTES) {
    assert.equal(authorize(onBoxWithDevice, getHttpAuthRule(method, pathname), { enforceStepUp: true }).ok, true);
  }
});

// --- lifecycle -----------------------------------------------------------------------------------

let tempDir = null;

test.before(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-auth-callers-'));
  fixture = mintDevice({ dir: tempDir, label: 'Phone', scopes: ['admin', 'read', 'respond', 'create'] });
  // The synthetic roster the peerOwner cases run against — the member key here is what
  // `hub-box`/`hub-other` resolve to, and `hub-box` is made this machine so it is an owner machine.
  peerDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-auth-peer-key-'));
  const peerIdentity = peerSign.loadMemberIdentity({ dataDir: peerDataDir });
  assert.ok(peerIdentity, 'fixture: a member key exists for the owner-channel peer');
  const roster = new Set([PEER_ID, OTHER_PEER_ID]);
  peerSign.setRosterKeyProvider((keyid) => (roster.has(String(keyid)) ? peerIdentity.memberKey : ''));
  peerSign._setProbeSelfInstanceIdForTests(() => PEER_ID);
});

test.after(() => {
  peerSign.setRosterKeyProvider(null);
  peerSign._setProbeSelfInstanceIdForTests(null);
  if (peerDataDir) {
    try { fs.rmSync(peerDataDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
    peerDataDir = '';
  }
  if (fixture) {
    try { fixture.db.close(); } catch { /* expected: an already-closed handle is not a failure */ }
    fixture = null;
  }
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* expected: best-effort cleanup */ }
    tempDir = null;
  }
});
