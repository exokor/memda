'use strict';

// @test-inputs: ../lib/auth-rules.js ../lib/auth-context.js ../lib/reach-grants.js ../lib/reach-ingress.js ../lib/machine-pool.js ../lib/reach-links.js ../../shared/request-provenance.js ../lib/auth-rules/

// The reach auth surface:
//
//   *  the authorize() matrix for a REACH principal — an untagged row is `reach_not_allowed`,
//      a read row needs `reach:read`, a drive row `reach:drive`, `loopbackOnly` still fires
//      first, and a peer-control-only row is not reachable. Plus the additive proof: for every
//      other caller class (loopback, admin device, peer bearer) the tagged rows behave exactly
//      as they did before.
//   *  resolveAuthContext on a request marked with the reach ingress symbol — pool token,
//      device token, cookie, query token and no credential are all `reach_grant_required`; a
//      grant of another link is `reach_grant_link_mismatch`; a revoked one is
//      `reach_grant_invalid`; the right grant resolves the reach principal; and the SAME grant
//      on a plain TCP loopback request is `reach_grant_wrong_ingress`, never loopback.
//
// Tier: unit. No port is bound and no child process is spawned. The grant store singleton is
// pointed at a temp data dir through CTM_DATA_DIR (set in `before()`, restored in `after()`),
// so nothing is written inside the tree and nothing real is touched.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { authorize, getHttpAuthRule, getWsAuthRule, PEER_CONTROL_SCOPE } = require('../lib/auth-rules');
const { resolveAuthContext } = require('../lib/auth-context');
const { getGrantStore, _resetGrantStoreForTests } = require('../lib/reach-grants');
const { REACH_INGRESS } = require('../lib/reach-ingress');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const peerSign = require('../lib/peer-sign');

const RETIRED_DATA_DIR = process.env.CTM_DATA_DIR;
let dataDir = '';

// The away member SIGNS its uplink dial (lib/pool-uplink.js's announce dial reaches
// lib/peer-sign.js `signOutboundPeerHeaders`), so the fixtures must present a real signature too.
// With CTM_PEER_PROVEN_IDENTITY on (the default) the resolved identity is the signature's `keyid`
// NEVER the caller-supplied `x-ctm-sync-peer` header — which is why the unsigned fixtures below now
// resolve no peer at all. The roster is the dependency-leaf seam `setRosterKeyProvider` (the same hook
// lib/peer-identity.js registers in production); one synthetic member key stands in for the roster.
const UPLINK_PEER_ID = 'member-b';
const ROSTER_IDS = new Set(['member-b', 'member-c']);
let uplinkMemberKey = '';
let uplinkNonceSeq = 0;

/** The three RFC 9421 headers proving `keyid` over `method`+`path` (a fresh nonce per call). */
function uplinkSigHeaders({ method = 'GET', path: requestPath = '/api/reach/hello', keyid = UPLINK_PEER_ID, body = '' } = {}) {
  uplinkNonceSeq += 1;
  return peerSign.signRequest({ method, path: requestPath, body, keyid, nonce: `wp6-${uplinkNonceSeq}` }, { dataDir });
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-reach-authorize-'));
  process.env.CTM_DATA_DIR = dataDir;
  _resetGrantStoreForTests();
  await getGrantStore().load();
  const identity = peerSign.loadMemberIdentity({ dataDir });
  assert.ok(identity, 'fixture: a member key exists for the uplink peer');
  uplinkMemberKey = identity.memberKey;
  peerSign.setRosterKeyProvider((keyid) => (ROSTER_IDS.has(String(keyid)) ? uplinkMemberKey : ''));
});

after(async () => {
  peerSign.setRosterKeyProvider(null);
  // Settle the lazily-resolved grants singleton HERE, while CTM_DATA_DIR still
  // names this temp dir. A write still queued when the env is restored below would re-resolve onto
  // the fallback data home — the same leak class the link-store fixture closed. Ordering only.
  await getGrantStore().flush();
  _resetGrantStoreForTests();
  if (RETIRED_DATA_DIR === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = RETIRED_DATA_DIR;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// authorize()
// ---------------------------------------------------------------------------------------------

const reachAuth = (scopes) => ({
  authenticated: true,
  isLoopback: false,
  deviceId: 'reach-abcdefghijkl',
  scopes: new Set(scopes),
  stepUpFresh: false,
  tokenLabel: 'reach-grant',
  transport: 'reach',
  source: 'reach-grant',
});
const READ_GRANT = reachAuth(['reach:read']);
const DRIVE_GRANT = reachAuth(['reach:read', 'reach:drive']);

const httpRule = (method, pathname) => {
  const rule = getHttpAuthRule(method, pathname);
  assert.ok(rule, `fixture: a rule row exists for ${method} ${pathname}`);
  return rule;
};

test('a reach principal is refused on an untagged row (read scope is not enough)', () => {
  const untaggedRead = httpRule('GET', '/api/auth/me');
  assert.ok(!untaggedRead.reach, 'fixture: /api/auth/me is untagged');
  assert.deepEqual(authorize(READ_GRANT, untaggedRead), { ok: false, status: 403, code: 'reach_not_allowed' });
  assert.deepEqual(authorize(DRIVE_GRANT, untaggedRead), { ok: false, status: 403, code: 'reach_not_allowed' });
  // Even a principal that were handed every ordinary scope gets nothing: the reach branch never
  // consults `scope`.
  assert.deepEqual(authorize(reachAuth(['reach:read', 'reach:drive', 'admin', 'read']), untaggedRead),
    { ok: false, status: 403, code: 'reach_not_allowed' });
});

test('read row + read grant -> ok; drive row + read grant -> reach_scope; drive + drive -> ok', () => {
  const readRow = httpRule('GET', '/api/recent-sessions');
  const driveRow = httpRule('POST', '/api/worktrees/create');
  assert.equal(readRow.reach, 'read', 'fixture: /api/recent-sessions is tagged read');
  assert.equal(driveRow.reach, 'drive', 'fixture: POST /api/worktrees/create is tagged drive');

  assert.deepEqual(authorize(READ_GRANT, readRow), { ok: true });
  assert.deepEqual(authorize(DRIVE_GRANT, readRow), { ok: true }, 'drive implies read on a read row');
  assert.deepEqual(authorize(READ_GRANT, driveRow), { ok: false, status: 403, code: 'reach_scope' });
  assert.deepEqual(authorize(DRIVE_GRANT, driveRow), { ok: true });
});

test('loopbackOnly fires before the reach branch; a peerControl-only row is not reachable', () => {
  const loopbackRow = httpRule('GET', '/api/auth/rules');
  assert.equal(loopbackRow.loopbackOnly, true, 'fixture: /api/auth/rules is loopbackOnly');
  assert.deepEqual(authorize(READ_GRANT, loopbackRow), { ok: false, status: 403, code: 'loopback_only' });
  assert.deepEqual(authorize(DRIVE_GRANT, loopbackRow), { ok: false, status: 403, code: 'loopback_only' });

  const peerRow = httpRule('GET', '/api/pool/roster');
  assert.equal(peerRow.peerControl, true, 'fixture: /api/pool/roster is peerControl');
  assert.ok(!peerRow.reach, 'fixture: /api/pool/roster is untagged');
  assert.deepEqual(authorize(DRIVE_GRANT, peerRow), { ok: false, status: 403, code: 'reach_not_allowed' });
});

test('the reach branch applies to WS rows too', () => {
  const ping = getWsAuthRule('ping');
  const kill = getWsAuthRule('kill');
  const untagged = getWsAuthRule('memda-message');
  assert.equal(ping.reach, 'read');
  assert.equal(kill.reach, 'drive');
  assert.equal(untagged.reach, undefined, 'fixture: memda-message is untagged');
  assert.deepEqual(authorize(READ_GRANT, ping), { ok: true });
  assert.deepEqual(authorize(READ_GRANT, kill), { ok: false, status: 403, code: 'reach_scope' });
  assert.deepEqual(authorize(DRIVE_GRANT, kill), { ok: true });
  assert.deepEqual(authorize(DRIVE_GRANT, untagged), { ok: false, status: 403, code: 'reach_not_allowed' });
});

test('unauthenticated and rule-less callers are unchanged, and the tag is additive for every other class', () => {
  const readRow = httpRule('GET', '/api/recent-sessions');
  const driveRow = httpRule('POST', '/api/worktrees/create');
  const neverRow = httpRule('POST', '/api/machine-self');

  assert.deepEqual(authorize({ authenticated: false, source: 'reach_grant_required', scopes: new Set() }, readRow),
    { ok: false, status: 401, code: 'unauthorized' }, 'a failed reach auth never reaches the reach branch');
  assert.deepEqual(authorize(READ_GRANT, null), { ok: false, status: 403, code: 'auth_rule_missing' });

  const loopback = { authenticated: true, isLoopback: true, scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']), stepUpFresh: true };
  assert.deepEqual(authorize(loopback, readRow), { ok: true });
  assert.deepEqual(authorize(loopback, driveRow), { ok: true });
  assert.deepEqual(authorize(loopback, neverRow), { ok: true }, 'the owner is untouched by the reach tags');

  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['sync', PEER_CONTROL_SCOPE]) };
  assert.deepEqual(authorize(peer, readRow), { ok: true }, 'the peer bearer keeps every tagged row it had');
  assert.deepEqual(authorize(peer, httpRule('GET', '/api/projects')), { ok: true });

  const device = { authenticated: true, isLoopback: false, scopes: new Set(['read']), stepUpFresh: false };
  assert.deepEqual(authorize(device, readRow), { ok: true });
  assert.deepEqual(authorize(device, driveRow, { enforceStepUp: true }),
    { ok: false, status: 403, code: 'insufficient_scope' }, 'a read-only device token is refused exactly as before');
});

test('the grant surface is not reachable through a link', () => {
  for (const [method, pathname] of [['GET', '/api/reach/grants'], ['POST', '/api/reach/grants'], ['DELETE', '/api/reach/grants/abcdefghijkl']]) {
    const rule = httpRule(method, pathname);
    assert.ok(!rule.reach, `fixture: ${method} ${pathname} is untagged`);
    assert.deepEqual(authorize(DRIVE_GRANT, rule), { ok: false, status: 403, code: 'reach_not_allowed' });
  }
  // …and a pool peer is refused too (it is an admin+step-up row, and the peer bearer carries only
  // sync + peer-control).
  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['sync', PEER_CONTROL_SCOPE]), stepUpFresh: false };
  assert.equal(authorize(peer, httpRule('POST', '/api/reach/grants'), { enforceStepUp: true }).ok, false);
  assert.equal(authorize(peer, httpRule('GET', '/api/reach/grants')).ok, false);
});

// ---------------------------------------------------------------------------------------------
// resolveAuthContext
// ---------------------------------------------------------------------------------------------

function bearerOf(req) {
  return String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
}
function cookieTokenOf(req) {
  const match = String(req.headers.cookie || '').match(/(?:^|;\s*)ctm_token=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}
/** Exactly server.js's getAuthToken. */
function getAuthToken(req, url) {
  const bearer = bearerOf(req);
  if (String(url.pathname).startsWith('/api/sync/')) return bearer || cookieTokenOf(req);
  return url.searchParams.get('token') || bearer || cookieTokenOf(req);
}

/** A request double: a reach socket is a socket carrying the ingress mark (lib/reach-ingress.js). */
function fakeReq({ bearer = '', cookie = '', query = '', actor = '', ingress = null, remoteAddress = '127.0.0.1', host = 'localhost', pathname = '/api/reach/hello' } = {}) {
  const headers = { host };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (cookie) headers.cookie = `ctm_token=${cookie}`;
  if (actor) headers['x-ctm-reach-actor'] = actor;
  const socket = { remoteAddress };
  if (ingress) socket[REACH_INGRESS] = Object.freeze({ linkId: 'l1', grantId: ingress.grantId });
  const url = new URL(`http://${host}${pathname}${query ? `?token=${encodeURIComponent(query)}` : ''}`);
  return { headers, socket, method: 'GET', url: pathname };
}

const OPTIONS = { isLocalhost: isLoopbackRequest, getAuthToken, config: {} };
const resolve = (req, url) => resolveAuthContext(req, url, OPTIONS);

const MINTED = {};

test('a non-ctmreach1_ credential on reach ingress is reach_grant_required, never loopback', () => {
  // A `ctmpool1_…` bearer is no longer "not a reach grant" — it is the POOL UPLINK's
  // credential, which takes the pool branch in resolveReachPrincipal (see the pool section below).
  // It is therefore exercised there; this loop keeps every OTHER non-grant credential.
  const cases = {
    'device token': { bearer: 'ctmdev_0123456789' },
    'env token': { bearer: 'env-token-value' },
    'cookie': { cookie: 'ctmdev_cookievalue' },
    'no credential': {},
  };
  for (const [label, overrides] of Object.entries(cases)) {
    const req = fakeReq({ ...overrides, ingress: { grantId: 'abcdefghijkl' } });
    const auth = resolve(req, new URL('http://localhost/api/reach/hello'));
    assert.equal(auth.authenticated, false, `refused (${label})`);
    assert.equal(auth.source, 'reach_grant_required', `code (${label})`);
    assert.equal(auth.isLoopback, false, `never loopback (${label})`);
    assert.equal(auth.transport, 'reach', `transport (${label})`);
    assert.equal(auth.scopes.size, 0);
  }
});

test('the ingress mark is never loopback, so a reach request never takes the loopback shortcut', () => {
  const req = fakeReq({ ingress: { grantId: 'abcdefghijkl' } });
  assert.equal(isLoopbackRequest(req), false, 'the mark beats remoteAddress/host');
  const auth = resolve(req, new URL('http://localhost/api/reach/hello'));
  assert.equal(auth.source, 'reach_grant_required', 'and the reach branch runs instead of the shortcut');
  assert.equal(isLoopbackRequest(fakeReq({})), true, 'the control request is still loopback');
});

test('a valid grant of THIS link resolves the reach principal', async () => {
  const { grantId, token } = getGrantStore().mint({ peerInstanceId: 'peer-b', peerName: 'laptop', scope: 'drive', expiry: 'never' });
  MINTED.grantId = grantId;
  MINTED.token = token;
  await getGrantStore().flush();

  const req = fakeReq({ bearer: token, actor: 'b-laptop', ingress: { grantId } });
  const auth = resolve(req, new URL('http://localhost/api/reach/hello'));

  assert.equal(auth.authenticated, true);
  assert.equal(auth.source, 'reach-grant');
  assert.equal(auth.transport, 'reach');
  assert.equal(auth.isLoopback, false);
  assert.equal(auth.deviceId, `reach-${grantId}`);
  assert.equal(auth.reachGrantId, grantId);
  assert.equal(auth.reachPeerInstanceId, 'peer-b');
  assert.equal(auth.peerInstanceId, undefined, 'a reach peer is never a peer-control identity');
  assert.equal(auth.tokenLabel, 'reach-grant');
  assert.equal(auth.stepUpFresh, false);
  assert.equal(auth.actor, 'b-laptop');
  assert.deepEqual([...auth.scopes].sort(), ['reach:drive', 'reach:read'], 'namespaced reach scopes');
  assert.equal(getGrantStore().list().find((row) => row.grantId === grantId).lastUsedAt !== null, true,
    'a successful resolution touches the grant');
  await getGrantStore().flush();
});

test('a grant minted for ANOTHER link is reach_grant_link_mismatch', () => {
  const { token } = MINTED;
  const req = fakeReq({ bearer: token, ingress: { grantId: 'zzzzzzzzzzzz' } });
  const auth = resolve(req, new URL('http://localhost/api/reach/hello'));
  assert.equal(auth.authenticated, false);
  assert.equal(auth.source, 'reach_grant_link_mismatch');
  assert.equal(auth.isLoopback, false);
});

test('a revoked (or unknown-looking) grant of this link is reach_grant_invalid', async () => {
  const { grantId, token } = getGrantStore().mint({ peerInstanceId: 'peer-b', scope: 'read', expiry: 'never' });
  await getGrantStore().flush();
  const before = resolve(fakeReq({ bearer: token, ingress: { grantId } }), new URL('http://localhost/api/reach/hello'));
  assert.equal(before.source, 'reach-grant');

  getGrantStore().revoke(grantId);
  const after = resolve(fakeReq({ bearer: token, ingress: { grantId } }), new URL('http://localhost/api/reach/hello'));
  assert.equal(after.authenticated, false);
  assert.equal(after.source, 'reach_grant_invalid');
  assert.equal(after.isLoopback, false);

  const tampered = resolve(fakeReq({ bearer: `${token}x`, ingress: { grantId } }), new URL('http://localhost/api/reach/hello'));
  assert.equal(tampered.source, 'reach_grant_invalid', "another link's-shaped token never verifies");
  await getGrantStore().flush();
});

test('the same grant on a plain TCP loopback request is reach_grant_wrong_ingress', () => {
  const req = fakeReq({ bearer: MINTED.token, remoteAddress: '127.0.0.1', host: 'localhost' });
  assert.equal(isLoopbackRequest(req), true, 'fixture: this request really is loopback');
  const auth = resolve(req, new URL('http://localhost/api/reach/hello'));
  assert.equal(auth.authenticated, false, 'a reach grant can never ride loopback');
  assert.equal(auth.source, 'reach_grant_wrong_ingress');
  assert.equal(auth.isLoopback, false);
  assert.equal(auth.transport, 'reach');

  // Also on a query-token presentation and on a cookie, on the same loopback socket.
  for (const overrides of [{ query: MINTED.token }, { cookie: MINTED.token }]) {
    const other = fakeReq({ ...overrides });
    assert.equal(resolve(other, new URL(`http://localhost/api/reach/hello?token=${encodeURIComponent(MINTED.token)}`)).source,
      'reach_grant_wrong_ingress');
  }
});

test('the loopback shortcut is unchanged for a request with no reach mark and no reach token', () => {
  const req = fakeReq({});
  const auth = resolve(req, new URL('http://localhost/api/whoami'));
  assert.equal(auth.authenticated, true);
  assert.equal(auth.isLoopback, true);
  assert.equal(auth.source, 'loopback');
  assert.equal(auth.transport, 'loopback');
  assert.ok(auth.scopes.has('admin'), 'the owner keeps every scope');
});

// ---------------------------------------------------------------------------------------------
// The POOL UPLINK principal.
//
// An away member dials OUT to its coordinator over the reach transport, authenticated with the POOL
// credential instead of a per-link reach grant. The coordinator reaches back through that link, so
// the requests arriving here carry `Authorization: Bearer ctmpool1_…` and resolve to
// `{source:'pool-uplink', transport:'reach', scopes:{sync, peer-control}}` — the FULL machine plane
// which is the lift. A grant link is untouched: every refusal still holds for it.
// ---------------------------------------------------------------------------------------------

const { getMachinePool } = require('../lib/machine-pool');
const { createLinkStore } = require('../lib/reach-links');
const poolUplinkModule = require('../lib/pool-uplink');

/**
 * The uplink's own request double: a reach ingress mark that names THIS machine's uplink
 * (`lib/pool-uplink.js` POOL_LINK_ID — the mark its own dial loop sets), plus the peer id.
 */
function uplinkReq({ bearer = '', peer = '', rawUrl = '/api/reach/hello', ingressLinkId = poolUplinkModule.POOL_LINK_ID } = {}) {
  const headers = { host: 'localhost' };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  if (peer) headers['x-ctm-sync-peer'] = peer;
  const socket = { remoteAddress: '127.0.0.1' };
  socket[REACH_INGRESS] = Object.freeze({ linkId: ingressLinkId, grantId: '' });
  return { headers, socket, method: 'GET', url: rawUrl };
}

/** The pool-uplink principal under test, minted from the real pool store through the real resolver. */
async function poolUplinkAuth() {
  const pool = getMachinePool();
  const bearer = await pool.ensurePool();
  const req = uplinkReq({ bearer, peer: UPLINK_PEER_ID });
  // The fixture SIGNS exactly as the away member's dial loop does — the pool branch proves
  // the identity from this signature, so an unsigned fixture would resolve `peerId:''`.
  Object.assign(req.headers, uplinkSigHeaders({ method: 'GET', path: '/api/reach/hello', keyid: UPLINK_PEER_ID }));
  return { bearer, auth: resolve(req, new URL('http://localhost/api/reach/hello')), req };
}

test('a POOL bearer on reach ingress resolves the pool-uplink principal', async () => {
  const { bearer, auth } = await poolUplinkAuth();
  assert.equal(auth.authenticated, true);
  assert.equal(auth.source, 'pool-uplink');
  assert.equal(auth.transport, 'reach', 'it IS the reach transport (the one-hop rule and isPeerSocket read it)');
  assert.equal(auth.isLoopback, false);
  assert.equal(auth.reachGrantId, null, 'never a reach grant, so no reader can confuse the two');
  assert.equal(auth.tokenLabel, 'machine-pool');
  assert.equal(auth.peerId, 'member-b', 'the peer the credential names');
  assert.equal(auth.peerInstanceId, 'member-b');
  assert.deepEqual([...auth.scopes].sort(), ['peer-control', 'sync'],
    'the ORDINARY peer scopes — the lift, scoped to pool-uplink');
  assert.equal(bearer.startsWith('ctmpool1_'), true, 'fixture: the credential really is the pool bearer');
});

test('a pool bearer that does not verify is refused with the pool verifier\'s own code', () => {
  const req = uplinkReq({ bearer: 'ctmpool1_abcdefghijkl.secret', peer: 'member-b' });
  const auth = resolve(req, new URL('http://localhost/api/reach/hello'));
  assert.equal(auth.authenticated, false);
  assert.equal(auth.source, 'machine-pool-invalid', 'the pool branch reports its own refusal');
  assert.equal(auth.isLoopback, false);
  assert.equal(auth.transport, 'reach');
  assert.equal(auth.scopes.size, 0);
  assert.equal(auth.reachGrantId, null);
});

test('a GRANT link refuses the pool bearer — the reach path is unchanged for it', async () => {
  const pool = getMachinePool();
  const bearer = await pool.ensurePool();
  // The reach dialer marks its h2c ingress with the GRANT id (lib/reach-dialer.js
  // `serveLink({ linkId: loop.grantId })`), which is not the uplink's own mark: a pool bearer
  // presented there is refused exactly as before. This is the property that
  // tests-integration/reverse-reach-link.test.js proves end to end: "nothing weaker than H's grant".
  for (const ingressLinkId of ['abcdefghijkl', 'pool-uplink-other', '']) {
    const auth = resolve(uplinkReq({ bearer, peer: 'member-b', ingressLinkId }),
      new URL('http://localhost/api/reach/hello'));
    assert.equal(auth.authenticated, false, `refused (${JSON.stringify(ingressLinkId)})`);
    assert.equal(auth.source, 'reach_grant_required', `code (${JSON.stringify(ingressLinkId)})`);
    assert.equal(auth.scopes.size, 0, 'no scopes leak onto a refusal');
  }
});

test('the accepting side attaches a pool bearer only to a `kind: pool` row', async (t) => {
  const pool = getMachinePool();
  const bearer = await pool.ensurePool();
  // The fixture SIGNS the attach (lib/reach-dialer.js's attach dial carries the peer's
  // signature through lib/peer-sign.js), so the pool branch PROVES `member-c` and the pool row below
  // is reached by the proven id. No `method`/`url` on this double ⇒ the signed components are
  // `GET` + the empty path (lib/peer-sign.js `_computePeerProof`).
  const req = { headers: { authorization: `Bearer ${bearer}`, 'x-ctm-sync-peer': 'member-c' } };
  Object.assign(req.headers, uplinkSigHeaders({ method: 'GET', path: '', keyid: 'member-c' }));
  // Server boot injects the pool-token verifier (server/init/13.js); unwired, a pool attach is refused.
  const reachLinks = require('../lib/reach-links');
  {
    const unwired = createLinkStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp6-unwired-')) });
    await unwired.load();
    unwired.create({ grantorInstanceId: 'member-c', grantorName: 'C', grantToken: bearer, kind: 'pool' });
    reachLinks.configurePoolTokenVerifier(null);
    assert.equal(unwired.verifyAttach(req.headers.authorization, req), null, 'no verifier wired ⇒ no pool attach');
  }
  reachLinks.configurePoolTokenVerifier(require('../lib/auth-context').resolveSyncPeerToken);
  t.after(() => reachLinks.configurePoolTokenVerifier(null));

  // A store that only holds a GRANT row for this peer: the pool bearer is refused (a grant link is
  // never attached with the pool secret).
  const grantStore = createLinkStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp6-attach-')) });
  try {
    await grantStore.load();
    grantStore.create({ grantorInstanceId: 'member-c', grantorName: 'C', grantToken: 'ctmreach1_a.b' });
    assert.equal(grantStore.verifyAttach(req.headers.authorization, req), null, 'no pool row ⇒ no attach');
  } finally {
    fs.rmSync(grantStore._file ? path.dirname(grantStore._file()) : '', { recursive: true, force: true });
  }

  // A POOL row for the same peer attaches the same bearer.
  const poolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp6-attach-'));
  const poolStore = createLinkStore({ dataDir: poolDir });
  try {
    await poolStore.load();
    const created = poolStore.create({ grantorInstanceId: 'member-c', grantorName: 'C', grantToken: bearer });
    const attached = poolStore.verifyAttach(req.headers.authorization, req);
    assert.ok(attached, 'the pool uplink attaches with the pool credential');
    assert.equal(attached.linkId, created.linkId);
    assert.equal(attached.kind, 'pool');
    // …and it is refused when the credential does not verify, or names another peer.
    assert.equal(poolStore.verifyAttach('Bearer ctmpool1_other.secret', req), null);
    // The mismatch is proved by a SIGNATURE (`member-c`) while the header claims
    // `member-z`; the pool branch refuses it, so no row attaches.
    const mismatchReq = { headers: { 'x-ctm-sync-peer': 'member-z' } };
    Object.assign(mismatchReq.headers, uplinkSigHeaders({ method: 'GET', path: '', keyid: 'member-c' }));
    assert.equal(poolStore.verifyAttach(req.headers.authorization, mismatchReq), null);

    // The fallback pin: an UNSIGNED pool bearer proves NO peer id, so the
    // `rows.length === 1` fallback in lib/reach-links.js `_verifyPoolAttach` (line 538) must not hand
    // this caller another machine's row. This store holds exactly ONE pool row and it is
    // `member-c`'s, while the caller claims `member-z` — an unproven caller must get null, never
    // `member-c`'s link.
    const unsignedClaim = { headers: { 'x-ctm-sync-peer': 'member-z' } };
    assert.equal(
      poolStore.verifyAttach(req.headers.authorization, unsignedClaim),
      null,
      'an unsigned caller proves no peer id, so the single-row fallback must not admit it for another peer',
    );
  } finally {
    fs.rmSync(poolDir, { recursive: true, force: true });
  }
});

test('a request over the uplink naming a machine is reach_no_forward (one hop, never two)', async () => {
  const pool = getMachinePool();
  const bearer = await pool.ensurePool();
  for (const rawUrl of ['/api/reach/hello?machine=box-m', '/api/reach/hello?scope=fleet']) {
    const auth = resolve(uplinkReq({ bearer, peer: 'member-b', rawUrl }), new URL(`http://localhost${rawUrl}`));
    assert.equal(auth.authenticated, false, `refused (${rawUrl})`);
    assert.equal(auth.source, 'reach_no_forward', `code (${rawUrl})`);
    assert.equal(auth.scopes.size, 0);
  }
  // …and the same check fires for the header spelling the single-box proxy uses.
  const req = uplinkReq({ bearer, peer: 'member-b' });
  req.headers['x-ctm-machine'] = 'box-m';
  assert.equal(resolve(req, new URL('http://localhost/api/reach/hello')).source, 'reach_no_forward');
});

test('only the pool-uplink principal passes the plane rows (sync, hub bridge)', async () => {
  const { auth } = await poolUplinkAuth();
  // The rule refuses a reach grant on the manifest row and on `hub-bridge-hello`; the uplink carries the
  // full machine plane, so BOTH pass for it — and the grant keeps every refusal.
  const manifest = httpRule('GET', '/api/sync/manifest');
  assert.equal(authorize(auth, manifest).ok, true, 'the sync plane is lifted for the uplink');
  assert.deepEqual(authorize(READ_GRANT, manifest), { ok: false, status: 403, code: 'reach_not_allowed' });

  const hello = getWsAuthRule('hub-bridge-hello');
  assert.ok(hello, 'fixture: the hub-bridge-hello row exists');
  assert.equal(authorize(auth, hello).ok, true, 'the hub bridge is lifted for the uplink');
  assert.deepEqual(authorize(DRIVE_GRANT, hello), { ok: false, status: 403, code: 'reach_not_allowed' },
    'a grant-kind reach link still cannot send hub-bridge-hello');
});

test('the uplink principal is still refused where a device token would be (no admin)', async () => {
  const { auth } = await poolUplinkAuth();
  // The lift is the machine plane, NOT the owner surface: an admin+step-up row is still refused
  // (the peer bearer carries sync + peer-control only).
  assert.equal(authorize(auth, httpRule('POST', '/api/reach/grants'), { enforceStepUp: true }).ok, false);
  assert.equal(authorize(auth, httpRule('GET', '/api/reach/grants')).ok, false);
});

test('the same pool bearer on a plain TCP loopback request is never the uplink principal', async () => {
  const pool = getMachinePool();
  const bearer = await pool.ensurePool();
  // No reach ingress mark: the request is an ordinary loopback dial with a pool bearer, which the
  // loopback shortcut refuses to promote — the uplink principal is
  // reachable ONLY through the link.
  const headers = { host: 'localhost', authorization: `Bearer ${bearer}`, 'x-ctm-sync-peer': 'member-b' };
  const req = { headers, socket: { remoteAddress: '127.0.0.1' }, method: 'GET', url: '/api/whoami' };
  const auth = resolve(req, new URL('http://localhost/api/whoami'));
  assert.notEqual(auth.source, 'pool-uplink');
  assert.equal(auth.isLoopback, false, 'a presented credential never rides the loopback blanket');
  assert.equal(isLoopbackRequest(req), true, 'fixture: the socket really is loopback');
});
