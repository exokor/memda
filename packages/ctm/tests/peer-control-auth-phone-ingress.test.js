'use strict';

// @test-inputs: ../lib/auth-rules.js ../lib/auth-context.js ../../shared/request-provenance.js ../lib/auth-rules/ ../lib/machine-pool.js ../lib/plugin-ingress.js ../lib/peer-identity.js ../lib/env-flags.js ../lib/hub-bridge.js ../lib/api/hub-bridge.js ../lib/api/hub-role.js ../lib/api/box-replica.js ../lib/hub-bridge-access.js ../db/parts/14-record-sync.js ../db.js

// Split out of
// peer-control-auth.test.js when the two boxes' mains were united (that file went over its
// 1500-line cap). Same REAL pipeline pieces: packages/shared/request-provenance.js's isLoopbackRequest()
// feeds lib/auth-context.js's resolveAuthContext(), checked against lib/auth-rules.js's real rules.
// The pool-token cases need lib/machine-pool.js's process singleton, loaded ONCE in test.before()
// from a mkdtemp'd CTM_DATA_DIR this file owns and restored in test.after() (never a module-top-level
// process.env write).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isLoopbackRequest } = require('@memda/shared/request-provenance');
const { resolveAuthContext } = require('../lib/auth-context');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');
const { getMachinePool, TOKEN_PREFIX } = require('../lib/machine-pool');
// The roster push's third-party write gate lives in the record-sync layer, so
// those tests need a real cloned temp DB (tests/helpers/temp-db.js) and the record-sync module.
const { withClonedDb } = require('./helpers/temp-db');
const recordSync = require('../db/parts/14-record-sync');
const db = require(path.join(__dirname, '..', 'db.js'));

// The same helpers as peer-control-auth.test.js (kept beside each test file; neither imports the other).
const PEER_ID = 'hub-laptop';
const PEER_ENV = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [PEER_ID]: 'peer-bearer-wp1' }) };

function getAuthToken(req, url) {
  const header = String(req?.headers?.authorization || '');
  const bearer = /^bearer\s+(\S+)/i.exec(header);
  if (bearer) return bearer[1];
  const query = url?.searchParams?.get('token');
  return query || null;
}

function request({ headers = {}, remoteAddress = '203.0.113.9' } = {}) {
  return {
    method: 'GET',
    url: '/ws',
    headers: { host: 'box.example:3456', ...headers },
    socket: { remoteAddress },
  };
}

function authFor(req, url = new URL('http://box.example:3456/ws'), env = PEER_ENV) {
  return resolveAuthContext(req, url, {
    config: {},
    env,
    getAuthToken,
    isLocalhost: isLoopbackRequest,
  });
}

// ---------------------------------------------------------------------------------------------
// The relay
// is a phone INGRESS, never a hub↔box PEER CARRIER. The box's own relay terminator DROPS every
// `x-ctm-*` header on purpose (plugins/relay/src/client.js:109, :151-161), so a hub dialling a box
// THROUGH the relay arrives with a valid peer bearer but without the one-hop loop guard
// `x-ctm-forwarded-by` (lib/remote-machine-proxy.js:433-442). lib/auth-context.js
// resolveSyncPeerToken() refuses that bearer LOUDLY instead of authenticating it degraded.
// ---------------------------------------------------------------------------------------------

// The listener writes this mark on every accepted socket (lib/plugin-ingress.js:25) — the exact
// reader lib/auth-context.js keys the refusal on, taken from the symbol registry, never re-declared.
const INGRESS_PLUGIN_MARK = Symbol.for('ctm.ingress.plugin');

const POOL_ID = 'abcdefghijkl';
const POOL_TOKEN = `${TOKEN_PREFIX}${POOL_ID}.Zm9vYmFyYmF6cXV1eAAA-_9wp4poolsecret000000000`;
const ENV_SINGLE_TOKEN = 'wp4-env-single-peer-token';
const ENV_MAP_TOKEN = 'wp4-env-map-peer-token';
const ENV_SINGLE = { CTM_SYNC_PEER_TOKEN: ENV_SINGLE_TOKEN };
const ENV_MAP = { CTM_SYNC_PEER_TOKENS: JSON.stringify({ [PEER_ID]: ENV_MAP_TOKEN }) };
const POOL_URL = new URL('http://box.example:3456/api/pool/roster');

let poolTmpDir = '';
let savedDataDir;

// The ONE piece of module state the pool branch reads: lib/machine-pool.js's process singleton,
// primed here exactly as server.js primes it at boot (a temp CTM_DATA_DIR this file owns, restored
// after). No top-level process.env write, no in-tree write, no wall-clock sleep.
test.before(async () => {
  savedDataDir = process.env.CTM_DATA_DIR;
  poolTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp4-phone-ingress-'));
  process.env.CTM_DATA_DIR = poolTmpDir;
  fs.writeFileSync(path.join(poolTmpDir, 'machine-pool.json'), JSON.stringify({
    version: 1, token: POOL_TOKEN, previous: null,
    roster: { revision: 0, updatedAt: 0, by: '' },
  }, null, 2), { mode: 0o600 });
  await getMachinePool().load();
});

test.after(() => {
  if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDir;
  try { fs.rmSync(poolTmpDir, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

// A request that arrived on the relay's plugin ingress listener: loopback TCP socket, but marked —
// which is what makes it non-loopback by construction (packages/shared/request-provenance.js:305) and is the
// mark the phone-ingress refusal keys on.
function ingressRequest(token, extraHeaders = {}) {
  const req = request({
    headers: { authorization: `Bearer ${token}`, ...extraHeaders },
    remoteAddress: '127.0.0.1',
  });
  req.socket[INGRESS_PLUGIN_MARK] = { pluginId: 'relay', listenerId: 'relay' };
  return req;
}

// The same bearer on a plain (unmarked) socket — the hub↔box peer leg the pool branch serves today.
function plainRequest(token, extraHeaders = {}) {
  return request({
    headers: { authorization: `Bearer ${token}`, ...extraHeaders },
    remoteAddress: '127.0.0.1',
  });
}

test('a pool bearer on the plugin ingress socket is refused as peer-via-phone-ingress', () => {
  const marked = authFor(ingressRequest(POOL_TOKEN), POOL_URL, {});
  assert.equal(marked.authenticated, false, 'a peer credential on the phone ingress is never authenticated');
  assert.equal(marked.source, 'peer-via-phone-ingress');
  assert.equal(marked.isLoopback, false, 'the plugin ingress socket is remote by construction');
  assert.deepEqual([...marked.scopes], [], 'the refusal carries no scope at all');
  // The surfacing path is UNCHANGED: auth-rules refuses an unauthenticated principal with the
  // ordinary 401/`unauthorized`, and server/parts/11-authorize-ws.js folds `auth.source` in as
  // `auth_error` — so the caller sees 401 {"error":"unauthorized","auth_error":"peer_via_phone_ingress"}.
  assert.deepEqual(authorize(marked, getHttpAuthRule('GET', '/api/pool/roster')),
    { ok: false, status: 401, code: 'unauthorized' });

  // The same bearer on a plain socket authenticates exactly as today (the pool branch, unchanged).
  const plain = authFor(plainRequest(POOL_TOKEN), POOL_URL, {});
  assert.equal(plain.authenticated, true, 'the same pool bearer still authenticates off the ingress');
  assert.equal(plain.source, 'machine-pool');
  assert.equal(plain.isLoopback, false);
  assert.deepEqual([...plain.scopes].sort(), ['peer-control', 'sync']);
  assert.equal(authorize(plain, getHttpAuthRule('GET', '/api/pool/roster'), { enforceStepUp: true }).ok, true);
});

test('both env peer-token forms are refused on the ingress, and unchanged off it', () => {
  for (const [label, env, token] of [
    ['CTM_SYNC_PEER_TOKEN', ENV_SINGLE, ENV_SINGLE_TOKEN],
    ['CTM_SYNC_PEER_TOKENS', ENV_MAP, ENV_MAP_TOKEN],
  ]) {
    const marked = authFor(ingressRequest(token, { 'x-ctm-sync-peer': PEER_ID }), POOL_URL, env);
    assert.equal(marked.authenticated, false, `${label}: the env peer bearer is refused on the ingress`);
    assert.equal(marked.source, 'peer-via-phone-ingress', label);
    assert.deepEqual([...marked.scopes], [], label);

    const plain = authFor(plainRequest(token, { 'x-ctm-sync-peer': PEER_ID }), POOL_URL, env);
    assert.equal(plain.authenticated, true, `${label}: the env peer bearer still authenticates off the ingress`);
    assert.equal(plain.source, 'sync-peer-token', label);
    assert.deepEqual([...plain.scopes].sort(), ['peer-control', 'sync'], label);
  }
});

test('a non-peer token is unaffected by the ingress mark (no new refusal)', () => {
  const DEVICE_TOKEN = 'device-abc';
  const marked = authFor(ingressRequest(DEVICE_TOKEN), POOL_URL, {});
  const plain = authFor(plainRequest(DEVICE_TOKEN), POOL_URL, {});
  assert.equal(marked.authenticated, false);
  assert.equal(marked.source, 'invalid-token', 'an unknown non-peer bearer keeps its existing resolution');
  assert.deepEqual(marked, plain, 'the ingress mark changes nothing for a non-peer credential');
  // A loopback request that presents NO credential at all keeps the loopback blanket on the ingress
  // path too — the refusal is about the credential class, never about the socket.
  const anonymousPlain = authFor(request({ remoteAddress: '127.0.0.1', headers: { host: '127.0.0.1:3456' } }), POOL_URL, {});
  assert.equal(anonymousPlain.authenticated, true);
  assert.equal(anonymousPlain.source, 'loopback');
});

// ---------------------------------------------------------------------------------------------
// The ONE exemption from
// the one-hop refusal. A box reaching a SIBLING directly over its relay origin arrives on exactly this
// ingress with exactly this credential — but the peer route never forwards (it refuses `relay.*` and
// has no proxy leg), so the stripped one-hop loop guard protects is moot, and the caller's
// identity comes from the SIGNATURE over the request. The exemption is therefore bounded to POST on
// exactly /api/hub-bridge/peer WITH a `Signature-Input` header: unsigned, on another route, or with
// another method, the pool bearer on the ingress is refused exactly as before.
// ---------------------------------------------------------------------------------------------

const PEER_PATH = '/api/hub-bridge/peer';
const PEER_URL = new URL(`http://box.example:3456${PEER_PATH}`);
const DEMAND_PATH = '/api/hub-bridge/demand';
const DEMAND_URL = new URL(`http://box.example:3456${DEMAND_PATH}`);
const SIGNATURE_INPUT = 'peer=("@method" "@path" "content-digest");created=1794790000;nonce="n1";keyid="ctm-box-a";alg="ed25519"';

/** The same plugin-ingress request, as the peer lane would send it (POST, the real route). */
function peerIngressRequest({ method = 'POST', pathname = PEER_PATH, headers = {} } = {}) {
  const req = ingressRequest(POOL_TOKEN, headers);
  req.method = method;
  req.url = pathname;
  return req;
}

test('a SIGNED peer call on the plugin ingress is admitted, and every other shape keeps the refusal', () => {
  // 1. The exemption itself: a signed POST to the peer route authenticates the pool bearer.
  const signed = authFor(peerIngressRequest({ headers: { 'signature-input': SIGNATURE_INPUT } }), PEER_URL, {});
  assert.equal(signed.authenticated, true, 'a signed peer call is admitted on the phone ingress');
  assert.equal(signed.source, 'machine-pool');
  assert.equal(signed.isLoopback, false, 'the ingress socket is still remote by construction');
  assert.deepEqual([...signed.scopes].sort(), ['peer-control', 'sync']);
  assert.equal(authorize(signed, getHttpAuthRule('POST', PEER_PATH), { enforceStepUp: true }).ok, true,
    'and the peer rule row admits it');

  // 2. The SAME bearer, SAME signature, on the demand route is still refused (the guard is one route, not
  //    a credential class).
  const demand = authFor(peerIngressRequest({ pathname: DEMAND_PATH, headers: { 'signature-input': SIGNATURE_INPUT } }), DEMAND_URL, {});
  assert.equal(demand.authenticated, false);
  assert.equal(demand.source, 'peer-via-phone-ingress');
  assert.deepEqual([...demand.scopes], []);
  assert.deepEqual(authorize(demand, getHttpAuthRule('POST', DEMAND_PATH)), { ok: false, status: 401, code: 'unauthorized' });

  // 3. An UNSIGNED peer call on the ingress is still refused.
  const unsigned = authFor(peerIngressRequest(), PEER_URL, {});
  assert.equal(unsigned.authenticated, false, 'no signature ⇒ no exemption');
  assert.equal(unsigned.source, 'peer-via-phone-ingress');
  assert.deepEqual([...unsigned.scopes], []);

  // 4. The path must match EXACTLY (a sub-path, a prefix match or another hub-bridge route is not
  //    the peer route), and the query is stripped before the comparison.
  for (const pathname of ['/api/hub-bridge/peer/', '/api/hub-bridge/peer/extra', '/api/hub-bridge/relay', '/api/hub-bridge/demand', '/api/pool/roster']) {
    const other = authFor(peerIngressRequest({ pathname, headers: { 'signature-input': SIGNATURE_INPUT } }),
      new URL(`http://box.example:3456${pathname}`), {});
    assert.equal(other.authenticated, false, `${pathname} is not the exempt route`);
    assert.equal(other.source, 'peer-via-phone-ingress', pathname);
  }
  const withQuery = authFor(
    peerIngressRequest({ pathname: `${PEER_PATH}?machine=x`, headers: { 'signature-input': SIGNATURE_INPUT } }),
    new URL(`http://box.example:3456${PEER_PATH}?machine=x`), {},
  );
  assert.equal(withQuery.authenticated, true, 'the query string is stripped, so a query does not defeat the exemption');

  // 5. The method must be POST: the same path and signature on a GET is refused.
  const wrongMethod = authFor(peerIngressRequest({ method: 'GET', headers: { 'signature-input': SIGNATURE_INPUT } }), PEER_URL, {});
  assert.equal(wrongMethod.authenticated, false);
  assert.equal(wrongMethod.source, 'peer-via-phone-ingress');

  // 6. A blank signature header is not a signature.
  const blank = authFor(peerIngressRequest({ headers: { 'signature-input': '   ' } }), PEER_URL, {});
  assert.equal(blank.authenticated, false);
  assert.equal(blank.source, 'peer-via-phone-ingress');

  // 7. Off the ingress the exemption is irrelevant: the same signed POST authenticates as it always did.
  const plain = authFor(plainRequest(POOL_TOKEN, { 'signature-input': SIGNATURE_INPUT }), PEER_URL, {});
  assert.equal(plain.authenticated, true);
  assert.equal(plain.source, 'machine-pool');
});

// ---------------------------------------------------------------------------------------------
// The THIRD,
// narrowest exemption — a plain GET/HEAD READ of EXACTLY /api/instance/manifest. That GET is
// the identity proof lib/peer-identity.js verifyOriginIdentity sends over the relay (PROBE_PATH,
// :545) and lib/pool-uplink-boot.js _originVerified gates the coordinator alias on; the guard refused it
// (OBSERVED live as 401 peer_via_phone_ingress), so a relay-only member never proved the alias. The
// route is local and read-only (server/parts/48-api-instance.js:508-511) and never forwards, so the
// stripped one-hop loop guard protects is moot — and the bearer is still validated by the
// ordinary pool branch below, so a bad token is refused by THAT branch, never admitted here.
// ---------------------------------------------------------------------------------------------

const MANIFEST_PATH = '/api/instance/manifest';

/** The same plugin-ingress request, aimed at a chosen method+path (the guarded shape under test). */
function manifestIngressRequest({ method = 'GET', pathname = MANIFEST_PATH, token = POOL_TOKEN } = {}) {
  const req = ingressRequest(token);
  req.method = method;
  req.url = pathname;
  return req;
}

function manifestUrl(pathname = MANIFEST_PATH) {
  return new URL(`http://box.example:3456${pathname}`);
}

test('a pool bearer on the plugin ingress may READ the identity manifest (GET and HEAD)', () => {
  for (const method of ['GET', 'HEAD']) {
    for (const pathname of [MANIFEST_PATH, `${MANIFEST_PATH}?x=1`]) {
      const auth = authFor(manifestIngressRequest({ method, pathname }), manifestUrl(pathname), {});
      assert.notEqual(auth.source, 'peer-via-phone-ingress', `${method} ${pathname}: the manifest read is not the guarded refusal`);
      assert.equal(auth.authenticated, true, `${method} ${pathname}: a valid pool bearer authenticates`);
      assert.equal(auth.source, 'machine-pool', `${method} ${pathname}`);
      assert.equal(auth.isLoopback, false, 'the ingress socket is still remote by construction');
      assert.deepEqual([...auth.scopes].sort(), ['peer-control', 'sync']);
    }

    // An INVALID pool-prefixed token is refused by the pool branch's OWN code — the exemption lets it
    // reach verification, it never admits it.
    const bad = authFor(manifestIngressRequest({ method, token: 'ctmpool1_dummy' }), manifestUrl(), {});
    assert.equal(bad.authenticated, false, `${method}: an invalid pool token is not authenticated`);
    assert.equal(bad.source, 'machine-pool-invalid', `${method}: refused by the pool branch, not by the guard`);
    assert.notEqual(bad.source, 'peer-via-phone-ingress', method);
    assert.deepEqual([...bad.scopes], []);
  }
});

test('every other method and route keeps the refusal exactly', () => {
  for (const [method, pathname] of [
    ['POST', MANIFEST_PATH],              // method-bound: the read exemption is GET/HEAD only
    ['GET', `${MANIFEST_PATH}/x`],        // no sub-path
    ['GET', `${MANIFEST_PATH}x`],         // no prefix match
    ['GET', '/api/sync/manifest'],        // another manifest
    ['GET', '/api/sessions'],             // an ordinary peer-control route
  ]) {
    const auth = authFor(manifestIngressRequest({ method, pathname }), manifestUrl(pathname), {});
    assert.equal(auth.authenticated, false, `${method} ${pathname}`);
    assert.equal(auth.source, 'peer-via-phone-ingress', `${method} ${pathname}`);
    assert.deepEqual([...auth.scopes], [], `${method} ${pathname}`);
  }
});

// ---------------------------------------------------------------------------------------------
// The exemption
// above only gets the pool bearer TO validation — the route then has to ADMIT it. OBSERVED live after
// deployment: the member's REAL pool token authenticated (`source:'machine-pool'`, scopes
// ['peer-control','sync']) and the route still answered 403 {"error":"insufficient_scope"}, so
// lib/peer-identity.js verifyOriginIdentity (PROBE_PATH, :545) returned {ok:false, code:'http_403'}
// and the member never proved the coordinator alias / never opened its pool uplink. Cause:
// lib/auth-rules/init/02.js's `read` row for this path carried no `peerControl` flag, and the bearer
// holds neither `read` nor `admin`. The fix is the SAME flag-only retag its sibling read rows carry —
// scope/mutation/step-up are byte-for-byte unchanged, and the row gains NO `reach` tag.
// ---------------------------------------------------------------------------------------------

test('the FULL authorization admits the pool bearer on GET /api/instance/manifest (ingress AND LAN)', () => {
  const rule = getHttpAuthRule('GET', MANIFEST_PATH);
  assert.ok(rule, `GET ${MANIFEST_PATH} must have an auth rule row`);
  assert.equal(rule.scope, 'read', 'the row keeps its read scope — the retag is flag-only');
  assert.equal(rule.mutation, false, 'and is not a mutation');
  assert.equal(rule.stepUp, 'never', 'and never demands a passkey ceremony of the machine credential');
  assert.equal(rule.peerControl, true, 'the row carries the peerControl flag');
  assert.equal(rule.reach, undefined, 'and NO reach tag — a shared reach link must stay refused');

  // The pre-change row, as a hand-kept literal: the SAME tuple minus the flag. The same principal is
  // refused on it — this is the 403 the deploy observed, and it is why the flag (not a scope move) is
  // the whole fix.
  const preChangeRule = Object.freeze({ kind: 'http', method: 'GET', path: MANIFEST_PATH, exact: true, scope: 'read', mutation: false, stepUp: 'never' });

  const shapes = [
    // The relay/plugin-ingress socket lib/peer-identity.js probes from.
    ['plugin ingress', manifestIngressRequest(), manifestUrl()],
    // …and a plain LAN socket: the same bearer arrives without the mark (the brief's "no ingress" case).
    ['LAN', request({ headers: { authorization: `Bearer ${POOL_TOKEN}` } }), manifestUrl()],
  ];
  for (const [label, req, url] of shapes) {
    const auth = authFor(req, url, {});
    assert.equal(auth.authenticated, true, `${label}: the pool bearer authenticates`);
    assert.equal(auth.source, 'machine-pool', label);
    assert.equal(auth.isLoopback, false, `${label}: the ingress/LAN caller is never loopback`);
    assert.deepEqual([...auth.scopes].sort(), ['peer-control', 'sync'], label);

    // Validation is NOT authorization: this is the assertion the gate was missing.
    assert.deepEqual(authorize(auth, rule, { enforceStepUp: true }), { ok: true },
      `${label}: the full authorization admits the identity probe`);
    const before = authorize(auth, preChangeRule, { enforceStepUp: true });
    assert.equal(before.ok, false, `${label}: and the pre-change row really did refuse this principal`);
    assert.equal(before.code, 'insufficient_scope', `${label}: with the exact observed refusal code`);
  }
});

test('the manifest retag widens exactly ONE row — other principals and neighbours stay refused', () => {
  const rule = getHttpAuthRule('GET', MANIFEST_PATH);
  const peer = authFor(manifestIngressRequest(), manifestUrl(), {});
  assert.equal(authorize(peer, rule, { enforceStepUp: true }).ok, true, 'the peer reaches the probe row');

  // A reach-link principal is refused outright: the row carries no `reach` tag.
  const reach = { authenticated: true, isLoopback: false, source: 'reach-grant', scopes: new Set(['reach:read']), stepUpFresh: false };
  assert.deepEqual(authorize(reach, rule), { ok: false, status: 403, code: 'reach_not_allowed' },
    'a shared reach link is never admitted to the identity manifest');

  // POST is still refused: the row is method-bound and POST has no row of its own.
  const post = authorize(peer, getHttpAuthRule('POST', MANIFEST_PATH));
  assert.equal(post.ok, false, 'POST /api/instance/manifest is still refused');
  assert.equal(post.status, 403);

  // …and no NEIGHBOUR moved: the sync-status read keeps its plain read tuple and still refuses the peer.
  const syncStatus = getHttpAuthRule('GET', '/api/instance/sync-status');
  assert.ok(syncStatus, 'GET /api/instance/sync-status must have an auth rule row');
  assert.equal(syncStatus.scope, 'read', 'the neighbour keeps its read scope');
  assert.notEqual(syncStatus.peerControl, true, 'the neighbour stays unflagged');
  const denied = authorize(peer, syncStatus, { enforceStepUp: true });
  assert.equal(denied.ok, false, 'the pool bearer is still refused the neighbour');
  assert.equal(denied.code, 'insufficient_scope', 'with the ordinary refusal code');
});

// ---------------------------------------------------------------------------------------------
// The PROVEN peer principal and
// the owner-row gate. The pool-bearer identity comes from the caller's Ed25519 signature; a header
// that contradicts it is `peer_id_mismatch`; an UNSIGNED caller on an owner row is
// `peer_signature_required` (a version skew the owner can name); a non-owner peer-control route is
// unaffected. The pool store and the machine registry are stubbed through require.cache so the test
// controls the roster, and every stub is restored.
// ---------------------------------------------------------------------------------------------

// `signRequest`/`loadMemberIdentity` are DEFINED in the leaf proof core (lib/peer-sign.js), but this
// test needs lib/peer-identity.js LOADED too: the stubs below replace the roster modules the leaf's
// key lookup reads through peer-identity's registration (`setRosterKeyProvider`). The leaf alone would
// leave that provider unregistered, so the proof under test would refuse `unknown_key` instead.
const peerIdentity = require('../lib/peer-identity');

/** Run `fn` with the pool store, the registry rows and the assignment stubbed; restore exactly. */
function withProvenIdentityStubs({ poolToken, memberId, memberKey, coordinatorId }, fn) {
  // Literal `require.resolve` sites (no computed argument) so the dynamic-require lint stays at its
  // 0 baseline; the order matches the `process.env`-independent destructure below.
  const paths = [
    require.resolve('../lib/machine-pool'),
    require.resolve('../db-owner-client'),
    require.resolve('../lib/population-configuration'),
  ];
  const saved = paths.map((p) => require.cache[p]);
  const [mpPath, dbPath, pcPath] = paths;
  require.cache[mpPath] = { id: mpPath, filename: mpPath, loaded: true, exports: {
    TOKEN_PREFIX,
    getMachinePool: () => ({
      verify: () => true, isCurrent: () => false, noteAck: () => {}, poolId: () => 'p-1',
      hasPool: () => true, token: () => poolToken, isMember: (id) => id === memberId,
    }),
  } };
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    listMachineRows: () => [{ instanceId: memberId, enabled: 1, peer: { memberKey } }],
  } };
  require.cache[pcPath] = { id: pcPath, filename: pcPath, loaded: true, exports: {
    currentPopulationConfiguration: () => ({ configured: true, assignment: { coordinatorIds: coordinatorId ? [coordinatorId] : [] } }),
  } };
  try { return fn(); } finally {
    paths.forEach((p, i) => { if (saved[i]) require.cache[p] = saved[i]; else delete require.cache[p]; });
  }
}

test('a pool-bearer identity is PROVEN from the signature; a contradicting header is 401 peer_id_mismatch', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp0-proven-'));
  try {
    const identity = peerIdentity.loadMemberIdentity({ dataDir: tmp });
    const body = JSON.stringify({ v: 1, members: [] });
    const now = Date.now();
    const poolToken = `${TOKEN_PREFIX}wp0-proven`;
    const url = new URL('http://box.example:3456/api/pool/roster');
    const poolReq = (headers) => ({
      ...request({ headers: { authorization: `Bearer ${poolToken}`, ...headers }, remoteAddress: '127.0.0.1' }),
      method: 'POST',
      url: '/api/pool/roster',
    });
    const sign = (nonce) => peerIdentity.signRequest({ method: 'POST', path: '/api/pool/roster', body, keyid: 'box-b', now, nonce }, { dataDir: tmp });

    withProvenIdentityStubs({ poolToken, memberId: 'box-b', memberKey: identity.memberKey, coordinatorId: 'hub-a' }, () => {
      // UNSIGNED ⇒ proven:false, peerInstanceId '' (the header names nothing).
      const unsigned = authFor(poolReq({ 'x-ctm-sync-peer': 'box-b' }), url, {});
      assert.equal(unsigned.authenticated, true, 'the pool bearer still admits');
      assert.equal(unsigned.proven, false);
      assert.equal(unsigned.peerInstanceId, '');
      assert.equal(unsigned.keyid, '');

      // Signed but the header names ANOTHER member ⇒ 401 peer_id_mismatch.
      const bad = authFor(poolReq({ ...sign('n-mismatch'), 'x-ctm-sync-peer': 'box-zzz' }), url, {});
      assert.equal(bad.authenticated, false);
      assert.equal(bad.source, 'machine-pool-peer-id-mismatch');
      assert.deepEqual(authorize(bad, getHttpAuthRule('POST', '/api/pool/roster')), { ok: false, status: 401, code: 'peer_id_mismatch' });

      // Signed and the header AGREES (or is absent) ⇒ proven; peerInstanceId === provenInstanceId.
      const ok = authFor(poolReq({ ...sign('n-ok'), 'x-ctm-sync-peer': 'box-b' }), url, {});
      assert.equal(ok.proven, true);
      assert.equal(ok.provenInstanceId, 'box-b');
      assert.equal(ok.peerInstanceId, 'box-b');
      assert.equal(ok.keyid, 'box-b');
      assert.equal(ok.claimedInstanceId, 'box-b');
      const noHeader = authFor(poolReq(sign('n-nohdr')), url, {});
      assert.equal(noHeader.proven, true);
      assert.equal(noHeader.claimedInstanceId, '');
      assert.equal(noHeader.peerInstanceId, 'box-b');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('an UNSIGNED pool caller is refused on an owner row (peer_signature_required) but still passes a non-owner peer-control route', () => {
  const poolToken = `${TOKEN_PREFIX}wp0-owner`;
  const url = new URL('http://box.example:3456/api/pool/roster');
  const poolReq = (headers) => ({
    ...request({ headers: { authorization: `Bearer ${poolToken}`, ...headers }, remoteAddress: '127.0.0.1' }),
    method: 'PUT',
    url: '/api/hub-role',
  });
  withProvenIdentityStubs({ poolToken, memberId: 'box-b', memberKey: 'ignored', coordinatorId: 'hub-a' }, () => {
    const unsigned = authFor(poolReq({ 'x-ctm-sync-peer': 'box-old' }), url, {});
    assert.equal(unsigned.authenticated, true);
    assert.equal(unsigned.proven, false);
    // The owner row refuses an unsigned caller with its own code.
    assert.deepEqual(authorize(unsigned, getHttpAuthRule('PUT', '/api/hub-role')), { ok: false, status: 403, code: 'peer_signature_required' });
    // A non-owner peer-control route (the roster push) is UNTOUCHED — nothing new is refused.
    assert.equal(authorize(unsigned, getHttpAuthRule('POST', '/api/pool/roster')).ok, true);
    // A GENUINE loopback/browser caller is not a machine and keeps its own path (never this gate).
    const browser = { authenticated: true, isLoopback: true, scopes: new Set(['admin']), stepUpFresh: true };
    assert.equal(authorize(browser, getHttpAuthRule('PUT', '/api/hub-role')).ok, true);
  });
});

test('with CTM_PEER_PROVEN_IDENTITY=0 an unsigned owner-row call still passes today, and warns once naming the claimed id', () => {
  const poolToken = `${TOKEN_PREFIX}wp0-flag-off`;
  const url = new URL('http://box.example:3456/api/pool/roster');
  const poolReq = (headers) => ({
    ...request({ headers: { authorization: `Bearer ${poolToken}`, ...headers }, remoteAddress: '127.0.0.1' }),
    method: 'PUT',
    url: '/api/hub-role',
  });
  const savedFlag = process.env.CTM_PEER_PROVEN_IDENTITY;
  process.env.CTM_PEER_PROVEN_IDENTITY = '0';
  try {
    withProvenIdentityStubs({ poolToken, memberId: 'box-b', memberKey: 'ignored', coordinatorId: 'hub-a' }, () => {
      const unsigned = authFor(poolReq({ 'x-ctm-sync-peer': 'box-old' }), url, {});
      assert.equal(unsigned.peerInstanceId, 'box-old', 'flag off keeps today\'s header-derived identity');
      assert.equal(unsigned.proven, false, 'the proof is still recorded');
      const warns = [];
      const original = console.warn;
      console.warn = (...args) => warns.push(args.join(' '));
      try {
        assert.equal(authorize(unsigned, getHttpAuthRule('PUT', '/api/hub-role')).ok, true, 'flag off keeps today\'s pass');
      } finally {
        console.warn = original;
      }
      assert.equal(warns.length, 1, 'exactly one one-line warning');
      assert.match(warns[0], /UNSIGNED pool bearer/);
      assert.match(warns[0], /box-old/);
    });
  } finally {
    if (savedFlag === undefined) delete process.env.CTM_PEER_PROVEN_IDENTITY;
    else process.env.CTM_PEER_PROVEN_IDENTITY = savedFlag;
  }
});

// ---------------------------------------------------------------------------------------------
// The relay frame's ACTOR is bound to the
// proven caller. `body.actor.machineInstanceId` must be the proven caller itself (or a machine it
// coordinates); anything else is refused with `relay_actor_untrusted` before any op runs or any audit
// row is written, and a legitimate relay is audited with `relayedBy` = the PROVEN hub — never the
// caller-supplied `via.hubInstanceId`. Driven through the REAL route handler
// (lib/api/hub-bridge.js handleRelay) with only the request/response plumbing and the trust store's
// data dir injected.
// ---------------------------------------------------------------------------------------------

test('a relay frame is bound to the PROVEN caller, and audited with that caller as relayedBy', async () => {
  const access = require('../lib/hub-bridge-access');
  const hubBridge = require('../lib/hub-bridge');
  const hubBridgeApi = require('../lib/api/hub-bridge');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wp3-relay-'));
  const captured = [];
  const PROVEN = 'hub-proven-wp3';
  try {
    access.configure({ dataDir: dir, randomUUID: () => 'uuid-wp3', pool: () => ({ isMember: () => true }) });
    hubBridge.configure({
      selfIdentity: () => ({ instanceId: 'self-wp3', displayName: 'Box' }),
      decide: (r) => access.decide(r),
      audit: (entry) => { captured.push(entry); access.audit(entry); },
    });
    // The PROVEN caller is trusted by this machine's own policy, so a legitimate relay RUNS (never
    // `hub_grant_required`), and only the actor-binding gate can refuse it.
    await access.writeTrust({ machines: { [PROVEN]: 'always' } });
    // The relay dispatches through the SAME op registry the local lane uses (runLocalOp -> OPS), so
    // the op must be registered in THIS process: `fs.list` is the hub-side host op, registered by
    // lib/hub-bridge-ops.js `registerHostOps` (unregistered, the op would resolve `op_unknown`).
    require('../lib/hub-bridge-ops').registerHostOps(hubBridge, {});

    const call = async (body, ctmAuth) => {
      const sent = [];
      hubBridgeApi.configure({
        readJsonRequestBody: async () => body,
        sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
      });
      await hubBridgeApi.handleRelay({ ctmAuth }, {});
      return sent[0];
    };

    // A non-coordinator proven caller naming a FOREIGN actor is refused, and nothing runs.
    const forged = await call(
      { v: 1, op: 'fs.list', args: { path: dir }, actor: { machineInstanceId: 'box-a' }, via: { hubInstanceId: 'hub-via' } },
      { proven: true, provenInstanceId: PROVEN },
    );
    assert.equal(forged.status, 403);
    assert.equal(forged.payload.error.code, 'relay_actor_untrusted');
    assert.deepEqual(captured, [], 'a forged actor is refused before the run — no audit row');

    // The SAME proven caller relaying for ITSELF runs, and is audited with relayedBy = PROVEN
    // (NOT the body's `via.hubInstanceId`).
    const legit = await call(
      { v: 1, op: 'fs.list', args: { path: dir }, actor: { machineInstanceId: PROVEN, callerSessionId: 's-wp3' }, via: { hubInstanceId: 'hub-via' } },
      { proven: true, provenInstanceId: PROVEN },
    );
    assert.equal(legit.payload.ok, true, JSON.stringify(legit.payload));
    assert.equal(captured.length, 1, 'exactly one audit row for the executed relay');
    assert.equal(captured[0].relayedBy, PROVEN, 'the audit names the PROVEN hub, never via.hubInstanceId');
    assert.equal(captured[0].machineId, PROVEN);
    assert.equal(captured[0].lane, 'relay');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The roster push's THIRD-PARTY write
// gate. `sourceInstanceId` is the push's PROVEN sender (lib/api/machine-pool.js
// `_authenticatedSourceId`) and `coordinatorId` this receiver's own assignment; only the
// coordinator — or a row's OWN instance — may replace a row's `url` / `urls_json` / `lan_tls_json`.
// The manifest retag widened the gate `lan_tls_json` already had to `url`/`urls_json`, so a plain pool member can
// no longer repoint a third-party row. Driven straight against the real gate
// `db.replaceRosterMachines`, on a cloned temp DB.
// ---------------------------------------------------------------------------------------------

const SELF_ID = 'ctm-2a-self';
const COORD_ID = 'ctm-2a-coord';
const MEMBER_ID = 'ctm-2a-member';
const THIRD_ID = 'ctm-2a-third';
const COORD_URL = 'https://192.0.2.90:3466';
const MEMBER_URL = 'https://192.0.2.91:3466';
const THIRD_URL = 'https://192.0.2.92:3466';
const PIN_A = 'a'.repeat(64);
const PIN_B = 'b'.repeat(64);

/** One pushed member carrying a url, a dial list and a lan-tls pin — the three gated columns. */
function pushedRow(instanceId, url, fingerprint) {
  return { instanceId, url, urls: [url], lanTls: { fingerprint, urls: [url] } };
}

/** One real `replaceRosterMachines` call; `sourceInstanceId` is the PROVEN sender, never a header. */
function pushRoster({ members, sourceInstanceId, coordinatorId = COORD_ID }) {
  return recordSync.replaceRosterMachines({ members, selfInstanceId: SELF_ID, removable: [], sourceInstanceId, coordinatorId });
}

const rowOfId = (id) => db.listMachineRows().find((r) => r.instanceId === id) || null;

test('a non-coordinator push changes no third-party url / urls_json / lan_tls_json', async () => {
  await withClonedDb(async () => {
    // The coordinator seeds the roster: THIRD_ID pinned at the coordinator's address + PIN_A.
    pushRoster({ members: [pushedRow(THIRD_ID, COORD_URL, PIN_A)], sourceInstanceId: COORD_ID });
    assert.equal(rowOfId(THIRD_ID).url, COORD_URL, 'the coordinator seeds the row');
    // A plain MEMBER then pushes a DIFFERENT address and pin for that same third-party row…
    pushRoster({ members: [pushedRow(THIRD_ID, MEMBER_URL, PIN_B)], sourceInstanceId: MEMBER_ID });
    const after = rowOfId(THIRD_ID);
    // …and NONE of the three gated columns move: the member is read-only on a row that is not its own.
    assert.equal(after.url, COORD_URL, 'a plain member cannot repoint a third-party row');
    assert.deepEqual(after.urls, [COORD_URL], 'nor rewrite its dial list');
    assert.equal(after.lanTls.fingerprint, PIN_A, 'nor re-pin its TLS fingerprint');
  });
});

test('a non-coordinator push still updates its OWN row', async () => {
  await withClonedDb(async () => {
    pushRoster({ members: [pushedRow(THIRD_ID, COORD_URL, PIN_A)], sourceInstanceId: COORD_ID });
    // The row's OWN instance pushes a new address + pin for itself: the source IS the row.
    pushRoster({ members: [pushedRow(THIRD_ID, MEMBER_URL, PIN_B)], sourceInstanceId: THIRD_ID });
    const after = rowOfId(THIRD_ID);
    assert.equal(after.url, MEMBER_URL, 'a member may move its own row');
    assert.deepEqual(after.urls, [MEMBER_URL]);
    assert.equal(after.lanTls.fingerprint, PIN_B, 'and rotate its own pin');
  });
});

test('a coordinator push converges urls and pins on every member', async () => {
  await withClonedDb(async () => {
    // Two members seeded at their old addresses + PIN_A…
    pushRoster({
      members: [pushedRow(MEMBER_ID, MEMBER_URL, PIN_A), pushedRow(THIRD_ID, THIRD_URL, PIN_A)],
      sourceInstanceId: COORD_ID,
    });
    // …then ONE coordinator push moves BOTH rows' addresses and pins.
    pushRoster({
      members: [pushedRow(MEMBER_ID, COORD_URL, PIN_B), pushedRow(THIRD_ID, COORD_URL, PIN_B)],
      sourceInstanceId: COORD_ID,
    });
    for (const id of [MEMBER_ID, THIRD_ID]) {
      assert.equal(rowOfId(id).url, COORD_URL, `${id}: the coordinator's address wins`);
      assert.deepEqual(rowOfId(id).urls, [COORD_URL], `${id}: the dial list converges`);
      assert.equal(rowOfId(id).lanTls.fingerprint, PIN_B, `${id}: the pin converges`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The OWNER-ROW seam is the body-binding case. The wall can only trust the DECLARED
// `content-digest` (it runs before the stream is read), so the owner-route reader —
// lib/api/hub-role.js `readJsonSafe`, which `PUT /api/hub-role` and `POST /api/hub-role/preflight`
// both call — must bind the bytes it actually reads to the digest the signature covered, and refuse
// 401 `peer_digest_mismatch` BEFORE the handler sees a body (so no grant/role state can be written).
// The roster half of the same item is pinned end-to-end in
// tests/machine-pool-rotation-window.test.js ("review item 2: ... the pool is untouched").
// ---------------------------------------------------------------------------------------------

test('review item 2: a proven owner-row call whose body was altered after signing is refused 401 peer_digest_mismatch', async () => {
  const { Readable } = require('node:stream');
  const hubRole = require('../lib/api/hub-role');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-item2-hubrole-'));
  try {
    const honest = JSON.stringify({ instanceId: 'box-b', coordinatorId: 'hub-a' });
    const broken = `${honest} `; // the caller signs `honest` but sends these bytes
    const now = Date.now();
    // The caller's OWN signature over the honest bytes — the wall's proof, exactly as it is
    // carried into the handler (`req.ctmAuth`, written by lib/auth-context.js).
    const signed = peerIdentity.signRequest({ method: 'PUT', path: '/api/hub-role', body: honest, keyid: 'box-b', now, nonce: 'n-item2' }, { dataDir: tmp });
    const provenAuth = { authenticated: true, source: 'machine-pool', proven: true, provenInstanceId: 'box-b', peerInstanceId: 'box-b', keyid: 'box-b' };
    const reqWith = (bytes) => {
      const req = Readable.from([Buffer.from(bytes)]);
      req.method = 'PUT';
      req.url = '/api/hub-role';
      req.headers = { host: 'box.example:3456', 'content-digest': signed['content-digest'], 'x-ctm-sync-peer': 'box-b' };
      req.ctmAuth = { ...provenAuth };
      return req;
    };
    // 1. Tampered bytes ⇒ the declared (signed) digest no longer matches ⇒ 401, and no parsed body.
    assert.deepEqual(await hubRole.readJsonSafe(reqWith(broken)), { ok: false, status: 401, code: 'peer_digest_mismatch' });
    // 2. The honest bytes on the same signature pass, so the binding refuses the tamper, not the caller.
    const ok = await hubRole.readJsonSafe(reqWith(honest));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(ok.body, { instanceId: 'box-b', coordinatorId: 'hub-a' });
    // 3. An UNSIGNED (unproven) caller keeps today's reader: no digest is demanded of it.
    const plain = Readable.from([Buffer.from(broken)]);
    plain.method = 'PUT';
    plain.url = '/api/hub-role';
    plain.headers = { host: 'box.example:3456' };
    plain.ctmAuth = { authenticated: true, source: 'machine-pool', proven: false, peerInstanceId: '' };
    const unproven = await hubRole.readJsonSafe(plain);
    assert.equal(unproven.ok, true, 'an unproven caller is unaffected by the binding');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// The SIXTH
// exemption — a signed `POST` to EXACTLY one of the four `/api/pool/replica/v1/*` routes
// (lib/auth-context.js `_isSignedReplicaRoute` / `_REPLICA_ROUTE_PATHS`). Same relay-ingress shape as
// the peer exemption above: the box dials its coordinator off-LAN through a relay origin that
// strips every `x-ctm-*` header, so the SIGNATURE over the request is the only proof that survives.
// ---------------------------------------------------------------------------------------------

// The four route paths, transcribed from lib/auth-context.js `_REPLICA_ROUTE_PATHS`. Kept as literals
// here on purpose: this list is the pin between the auth predicate's spelled paths and the routes
// lib/api/box-replica.js registers (asserted in the third test), so a rename on either side fails.
const REPLICA_PATHS = [
  '/api/pool/replica/v1/begin',
  '/api/pool/replica/v1/groups',
  '/api/pool/replica/v1/pages',
  '/api/pool/replica/v1/commit',
];

/** The plugin-ingress request the box→coordinator replica pass sends: POST to the exact route, signed. */
function replicaIngressRequest({ method = 'POST', pathname, headers = {} } = {}) {
  const req = ingressRequest(POOL_TOKEN, headers);
  req.method = method;
  req.url = pathname;
  return req;
}

function replicaUrl(pathname) {
  return new URL(`http://box.example:3456${pathname}`);
}

test('a signed POST to each replica route on the plugin ingress is admitted', () => {
  for (const pathname of REPLICA_PATHS) {
    const auth = authFor(replicaIngressRequest({ pathname, headers: { 'signature-input': SIGNATURE_INPUT } }), replicaUrl(pathname), {});
    assert.equal(auth.authenticated, true, `${pathname}: a signed replica POST is admitted on the phone ingress`);
    assert.equal(auth.source, 'machine-pool', pathname);
    assert.equal(auth.isLoopback, false, 'the ingress socket is still remote by construction');
    assert.deepEqual([...auth.scopes].sort(), ['peer-control', 'sync'], pathname);
    assert.equal(authorize(auth, getHttpAuthRule('POST', pathname), { enforceStepUp: true }).ok, true,
      `${pathname}: and its rule row admits it`);
  }
  // The query string is stripped before the comparison, so a query does not defeat the exemption.
  const begin = REPLICA_PATHS[0];
  const withQuery = authFor(
    replicaIngressRequest({ pathname: `${begin}?box=x`, headers: { 'signature-input': SIGNATURE_INPUT } }),
    replicaUrl(`${begin}?box=x`), {},
  );
  assert.equal(withQuery.authenticated, true, 'a query string does not defeat the replica exemption');
});

test('the replica exemption is bounded — unsigned, GET, and any other path keep the refusal', () => {
  const begin = REPLICA_PATHS[0];
  // An UNSIGNED POST ⇒ no signature ⇒ no exemption.
  const unsigned = authFor(replicaIngressRequest({ pathname: begin }), replicaUrl(begin), {});
  assert.equal(unsigned.authenticated, false, 'no signature ⇒ no exemption');
  assert.equal(unsigned.source, 'peer-via-phone-ingress');
  assert.deepEqual([...unsigned.scopes], []);
  // The method must be POST: the same path and signature on a GET is refused.
  const get = authFor(replicaIngressRequest({ method: 'GET', pathname: begin, headers: { 'signature-input': SIGNATURE_INPUT } }), replicaUrl(begin), {});
  assert.equal(get.authenticated, false, 'GET is not a replica route');
  assert.equal(get.source, 'peer-via-phone-ingress');
  // A blank signature header is not a signature.
  const blank = authFor(replicaIngressRequest({ pathname: begin, headers: { 'signature-input': '   ' } }), replicaUrl(begin), {});
  assert.equal(blank.authenticated, false);
  assert.equal(blank.source, 'peer-via-phone-ingress');
  // The path must match EXACTLY: no prefix, no sub-path, no fifth route, and the named non-route.
  for (const pathname of [
    '/api/pool/replica/v1/other',        // the task's named non-route
    '/api/pool/replica/v1/begin/',       // trailing slash
    '/api/pool/replica/v1/begin/extra',  // sub-path
    '/api/pool/replica/v1/beginx',       // prefix-only match
    '/api/pool/replica/v1',              // the prefix itself
    '/api/pool/roster',                  // an ordinary pool route (not this exemption)
  ]) {
    const other = authFor(replicaIngressRequest({ pathname, headers: { 'signature-input': SIGNATURE_INPUT } }), replicaUrl(pathname), {});
    assert.equal(other.authenticated, false, `${pathname} is not an exempt replica route`);
    assert.equal(other.source, 'peer-via-phone-ingress', pathname);
    assert.deepEqual([...other.scopes], [], pathname);
  }
});

test('the exempted paths are EXACTLY the routes lib/api/box-replica.js registers', () => {
  const boxReplica = require('../lib/api/box-replica');
  assert.deepEqual([...boxReplica.ROUTE_PATHS], REPLICA_PATHS,
    'lib/api/box-replica.js registers exactly the four paths this test drives');
  // And the literals lib/auth-context.js `_isSignedReplicaRoute` spells are the same four — read from
  // the source because that module must not require the api module (it spells its own paths on purpose).
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'auth-context.js'), 'utf8');
  const block = /const _REPLICA_ROUTE_PATHS = new Set\(\[([\s\S]*?)\]\);/.exec(source);
  assert.ok(block, 'lib/auth-context.js declares _REPLICA_ROUTE_PATHS');
  const spelled = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(spelled.slice().sort(), [...REPLICA_PATHS].sort(),
    'lib/auth-context.js spells exactly the registered replica routes');
});
