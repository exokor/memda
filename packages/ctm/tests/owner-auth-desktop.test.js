'use strict';

// @test-inputs: ../lib/remote-session-forward.js ../lib/program/owner-auth.js ../lib/desktop-pairing.js ../lib/desktop-owner-priming.js ../lib/desktop-pairing-api.js ../lib/peer-sign.js ../lib/remote-machine-create/parts/02-peer-credential.js ../lib/api/owner-asks.js ../lib/owner-asks-decide.js ../lib/remote-machine-proxy.js

// The desktop-browser owner credential ACROSS the signed hub->box forward.
//
// The page's machine (the HUB) holds the HttpOnly `ctm_owner_device` cookie the hub minted. To let an
// EM that runs on ANOTHER machine act on the owner's click, the hub puts the cookie's value on the wire
// as `x-ctm-owner-device`, adds it to the RFC 9421 covered components (so a relayed-forged header fails
// the signature), and the BOX admits it only when the proven signer is the machine the row was paired
// through. Nothing here trusts loopback, and the hub-local 403 no longer fires when the
// cookie is present — the box decides.
//
//   - proven forward + valid desktop token paired via that hub -> admitted (read/card/approve/deny)
//   - no proof / forged / revoked / expired / another hub's token / uncovered header        -> refused
//   - loopback + cookie paired via THIS machine -> admitted; header-only loopback -> refused
//   - the hub stamps the header on the FOUR owner routes only, from the cookie only, and strips a
//     client-sent copy; no other cookie travels
//   - the pairing APPROVE door never accepts a loopback caller (the hub-mint door, pinned)
//   - injected text in the grant is still refused by rule 3 (lib/program/owner-words-match.js)
//
// The DECIDE door. A page on machine A clicks for an ask whose OWNING machine is B;
// the cookie rides A->B as a COVERED `x-ctm-owner-device` on the owner-ask decide forward, and B resolves
// its desktop row (off-thread) BEFORE the synchronous owner gate (`ownerAuthOf` branch (d)), exactly as
// the four grant rows already prime. Driven through the REAL decider, `forwardMachineHttp`, route shell,
// resolver and gate: a proven non-coordinator forward admits, and every missing/uncovered/foreign/expired/
// replayed/unproven credential is refused.
//
// Tier: unit. Everything runs against the REAL signer/verifier, the REAL store, the REAL rule table and
// the REAL forwarder, with an in-memory sqlite database, a temp data dir for the member key, synthetic
// `req`/`res` doubles and an injected fetch: no port, no server, no process environment mutation.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const peerSign = require('../lib/peer-sign');
const ownerAuth = require('../lib/program/owner-auth');
const remoteForward = require('../lib/remote-session-forward');
const desktopPairing = require('../lib/desktop-pairing');
const authStore = require('../lib/mobile-auth-store');
// The box-side resolver. `ownerAuthOf` is a SYNC predicate that reads only the row the resolver
// attached (`req.ctmOwnerDevice`), so every owner gate below runs `primeOwnerDeviceRow` FIRST — exactly
// as `lib/remote-session-forward.js#_serveLocal` and the `/api/owner-questions` row in
// `lib/api/programs/init/01.js` do.
const priming = require('../lib/desktop-owner-priming');
const { matchOwnerWordsRow } = require('../lib/program/owner-words-match');
const { isOwnerProvenCaller } = require('../lib/desktop-pairing-api');

const DEVICE = peerSign.OWNER_DEVICE_HEADER; // 'x-ctm-owner-device'
const COOKIE = 'ctm_owner_device';
const HUB_ID = 'hub-coordinator'; // the page's machine — the PROVEN signer on the forward
const OTHER_HUB = 'hub-other';    // a second, legitimate hub the token was NOT paired through
const BOX_SELF = 'box-box-a';     // this box's own instance id (branch (e) compares against it)
const BOX = 'box-a-box';
const BOX_URL = 'http://127.0.0.1:3999';
const EM = 'em-1';

const PENDING = '/api/programs/grants/pending';
const cardPath = (gid) => `/api/programs/grants/${gid}/card`;
const decidePath = (gid, verb) => `/api/programs/grants/${gid}/${verb}`;
const OWNER_ROUTES = [
  ['GET', PENDING],
  ['GET', cardPath('g_1')],
  ['POST', decidePath('g_1', 'approve')],
  ['POST', decidePath('g_1', 'deny')],
];
const SCROLLBACK = `/api/session/${EM}/scrollback`; // a forwarded route that is NOT owner-asserted

let dataDir = '';

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-auth-desktop-'));
  fs.chmodSync(dataDir, 0o700);
  const memberKey = peerSign.selfMemberKey({ dataDir });
  assert.ok(memberKey, 'fixture: this process minted an Ed25519 member key');
  // The roster the verifier resolves `keyid -> memberKey` against. One process, one key: every named
  // instance proves with the same bytes, and the PROVEN id is whatever the signature's keyid says.
  peerSign.setRosterKeyProvider((keyid) => ([HUB_ID, OTHER_HUB].includes(String(keyid)) ? memberKey : ''));
  // The two owner inputs the leaf's predicates read: this box's own id, and the pool coordinator.
  peerSign.setOwnerContextProviders({ selfInstanceId: () => BOX_SELF, coordinatorId: () => HUB_ID });
  desktopPairing.configure({ selfInstanceId: () => BOX_SELF });
});

after(() => {
  peerSign.setRosterKeyProvider(null);
  peerSign.setOwnerContextProviders(null);
  peerSign._resetForTests();
  desktopPairing._resetForTests();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// --- the desktop credential store (the real one) --------------------------------------------------

let seq = 0;
/** A REAL desktop-browser row on an in-memory store, with the three refusal knobs the row can carry. */
function desktopStore({ pairedVia = HUB_ID, revoked = false, expired = false } = {}) {
  const db = new Database(':memory:');
  const issued = authStore.createDesktopDeviceToken(db, {
    label: 'Owner page',
    scopes: ['read', 'respond'],
    pairedViaInstanceId: pairedVia,
  });
  const id = issued.device.id;
  if (revoked) db.prepare('UPDATE ctm_device_tokens SET revoked_at = ? WHERE id = ?').run(Date.now(), id);
  if (expired) db.prepare('UPDATE ctm_device_tokens SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, id);
  seq += 1;
  return { db, token: issued.token, id, seq };
}

/** The result an admitted desktop request must carry: the SAME shape branches (a)-(c) return. This adds
 *  `approverHub`: the PROVEN signer for (d), THIS machine's own id for (e). */
function admitted(source, id, hub, approverHub = hub) {
  return { ok: true, client: hub ? `desktop:${id}@${hub}` : `desktop:${id}`, source, approverHub };
}

// --- box-side request doubles (a REAL signature, a REAL proof) ------------------------------------

/**
 * A request exactly as the hub forwards it: an RFC 9421 signature over `@method` + `@path` +
 * `content-digest` — plus `x-ctm-owner-device` when `ownerDevice` is given and `signDevice` is true.
 * `signDevice: false` is the forgery case: the 3-component signature with the header still
 * present, which must never be read as covered.
 */
function signedForward({ method = 'GET', path: requestPath, ownerDevice = '', keyid = HUB_ID, body = '', signDevice = true } = {}) {
  const signed = peerSign.signRequest(
    { method, path: requestPath, body, keyid, ...(ownerDevice && signDevice ? { ownerDevice } : {}) },
    { dataDir },
  );
  const headers = { ...signed };
  if (ownerDevice) headers[DEVICE] = ownerDevice;
  return { method, url: requestPath, headers };
}

/** The principal lib/auth-context.js builds for a pool caller, from the REAL verifier's proof. */
function poolPrincipal(req) {
  const proof = peerSign.verifyPeerRequest(req, {});
  if (proof.ok !== true) {
    return { authenticated: false, isLoopback: false, source: 'machine-pool', proven: false, provenInstanceId: '', sigCode: proof.code };
  }
  return {
    authenticated: true, isLoopback: false, source: 'machine-pool',
    proven: true, provenInstanceId: proof.provenInstanceId, keyid: proof.provenInstanceId,
  };
}

/**
 * Drive the box's owner gate as the dispatcher does: the OFF-THREAD resolver runs first (attaching the
 * verified row), then the SYNC gate reads only that attachment.
 */
async function boxGate(db, method, requestPath, options = {}) {
  const req = signedForward({ method, path: requestPath, ...options });
  if (options.extraHeaders) req.headers = { ...req.headers, ...options.extraHeaders };
  req.ctmAuth = options.ctmAuth === undefined ? poolPrincipal(req) : options.ctmAuth;
  await priming.primeOwnerDeviceRow(req, { db, isOwnerAssertedRoute: () => true });
  return { req, auth: ownerAuth.ownerAuthOf(req) };
}

const UNPROVEN_POOL = Object.freeze({ authenticated: true, isLoopback: false, source: 'machine-pool', proven: false, provenInstanceId: '' });
const LOOPBACK = Object.freeze({ authenticated: true, isLoopback: true, source: 'loopback' });
const cookieHeader = (token) => ({ cookie: `ctm_token=forged; ${COOKIE}=${encodeURIComponent(token)}; other=1` });

/**
 * Drive the box's owner gate for a LOOPBACK caller (branch (e)): the resolver runs first over the
 * real store, then the sync gate reads only the attachment it left behind.
 */
async function localGate(db, method, requestPath, headers) {
  const req = { method, url: requestPath, headers, ctmAuth: LOOPBACK };
  await priming.primeOwnerDeviceRow(req, { db, isOwnerAssertedRoute: () => true });
  return { req, auth: ownerAuth.ownerAuthOf(req) };
}

// =================================================================================================
// The positive: a proven forward + a desktop row paired via that hub
// =================================================================================================

test('a PROVEN machine-pool forward carrying the desktop credential paired via that hub is admitted on read, card, approve and deny', async () => {
  const { db, token, id } = desktopStore({ pairedVia: HUB_ID });
  for (const [method, requestPath] of OWNER_ROUTES) {
    const { auth } = await boxGate(db, method, requestPath, { ownerDevice: token, keyid: HUB_ID });
    assert.deepEqual(auth, admitted('desktop-forward', id, HUB_ID), `${method} ${requestPath}`);
  }
});

test('the credential is resolved from the SIGNED value — the same row admits on a repeat read (the sliding renewal does not refuse it)', async () => {
  const { db, token, id } = desktopStore({ pairedVia: HUB_ID });
  for (let i = 0; i < 3; i += 1) {
    const { auth } = await boxGate(db, 'GET', PENDING, { ownerDevice: token });
    assert.deepEqual(auth, admitted('desktop-forward', id, HUB_ID), `read ${i + 1}`);
  }
});

// =================================================================================================
// The negatives
// =================================================================================================

test('no proof at all — an unsigned machine-pool caller that merely adds the header is refused', async () => {
  const { token } = desktopStore({ pairedVia: HUB_ID });
  // No `signature*` headers: the header is attacker-controlled metadata, not a credential.
  const unsigned = { method: 'GET', url: PENDING, headers: { [DEVICE]: token }, ctmAuth: UNPROVEN_POOL };
  // The resolver considers only a PROVEN forward, so it attaches nothing here.
  assert.equal(await priming.primeOwnerDeviceRow(unsigned, { db: emptyBoxStore(), isOwnerAssertedRoute: () => true }), false);
  assert.equal(unsigned.ctmOwnerDevice, undefined);
  assert.equal(ownerAuth.ownerAuthOf(unsigned).code, 'owner_session_required');
});

test('a forged/unknown token, a revoked row and an expired row are all refused', async () => {
  const cases = [
    ['forged token', desktopStore({ pairedVia: HUB_ID }), 'ctm_owner_device_forged_but_well_formed'],
    ['revoked row', desktopStore({ pairedVia: HUB_ID, revoked: true }), null],
    ['expired row', desktopStore({ pairedVia: HUB_ID, expired: true }), null],
  ];
  for (const [label, store, override] of cases) {
    const { auth } = await boxGate(store.db, 'POST', decidePath('g_1', 'approve'), { ownerDevice: override || store.token });
    assert.equal(auth.ok, false, label);
    assert.equal(auth.code, 'owner_session_required', label);
  }
});

test('a token paired via ANOTHER hub, replayed through this one, is refused (the sender constraint)', async () => {
  const { db, token } = desktopStore({ pairedVia: OTHER_HUB });
  const { auth } = await boxGate(db, 'POST', decidePath('g_1', 'approve'), { ownerDevice: token, keyid: HUB_ID });
  assert.equal(auth.ok, false, 'proven signer HUB_ID != the row\'s paired_via OTHER_HUB');
  assert.equal(auth.code, 'owner_session_required');
});

test('a header NOT covered by the signature is refused — a 3-component signature and a signature over a different value alike', async () => {
  const { db, token } = desktopStore({ pairedVia: HUB_ID });
  // (1) The header is present, the signature covers only @method/@path/content-digest.
  const uncovered = signedForward({ method: 'GET', path: PENDING, ownerDevice: token, signDevice: false });
  assert.notEqual(poolPrincipal(uncovered).proven, true, 'an uncovered x-ctm-owner-device header never proves');
  const r1 = await boxGate(db, 'GET', PENDING, { ownerDevice: token, signDevice: false });
  assert.equal(r1.auth.ok, false, 'uncovered header');

  // (2) A 4-component signature, but the header on the wire carries a DIFFERENT value.
  const tampered = signedForward({ method: 'GET', path: PENDING, ownerDevice: token });
  tampered.headers[DEVICE] = 'ctm_owner_device_tampered_value';
  assert.notEqual(poolPrincipal(tampered).proven, true, 'a substituted header value fails the signature');
  tampered.ctmAuth = poolPrincipal(tampered);
  // The resolver considers only a PROVEN forward, so it attaches nothing — the gate reads no row.
  assert.equal(await priming.primeOwnerDeviceRow(tampered, { db, isOwnerAssertedRoute: () => true }), false);
  assert.equal(tampered.ctmOwnerDevice, undefined);
  assert.equal(ownerAuth.ownerAuthOf(tampered).ok, false, 'tampered header');

  // (3) A 4-component signature with NO header at all is malformed, never a pass.
  const missing = peerSign.signRequest({ method: 'GET', path: PENDING, body: '', keyid: HUB_ID, ownerDevice: token }, { dataDir });
  const bare = { method: 'GET', url: PENDING, headers: { ...missing } };
  assert.notEqual(poolPrincipal(bare).proven, true, 'a covered-but-absent component never proves');
});

// =================================================================================================
// Branch (e): the page ON this machine, loopback, cookie only
// =================================================================================================

test('a loopback request carrying the cookie whose row was paired via THIS machine is admitted; another machine\'s row is not', async () => {
  const mine = desktopStore({ pairedVia: BOX_SELF });
  const { auth: ok } = await localGate(mine.db, 'GET', PENDING, cookieHeader(mine.token));
  assert.deepEqual(ok, admitted('desktop-local', mine.id, '', BOX_SELF));

  const foreign = desktopStore({ pairedVia: HUB_ID });
  const { auth: refused } = await localGate(foreign.db, 'POST', decidePath('g_1', 'approve'), cookieHeader(foreign.token));
  assert.equal(refused.code, 'owner_session_required', 'paired via another machine');
});

test('loopback buys nothing without the cookie — the header alone, or no credential at all, stays refused (the earlier truth is unchanged)', async () => {
  const store = desktopStore({ pairedVia: BOX_SELF });
  // The header is a FORWARD-shaped carrier; a loopback caller presenting it gains nothing.
  const { auth: headerOnly } = await localGate(store.db, 'POST', decidePath('g_1', 'approve'), { [DEVICE]: store.token });
  assert.equal(headerOnly.code, 'owner_session_required');
  // No cookie, no header — unchanged.
  const { auth: bare } = await localGate(store.db, 'GET', PENDING, {});
  assert.equal(bare.code, 'owner_session_required');
  // A cookie that resolves to nothing.
  const { auth: junk } = await localGate(store.db, 'GET', PENDING, cookieHeader('ctm_owner_device_junk'));
  assert.equal(junk.code, 'owner_session_required');
});

test('a pool forward with NO header is refused exactly as before (the branch changes nothing for it)', async () => {
  const store = desktopStore({ pairedVia: HUB_ID });
  const { auth } = await boxGate(store.db, 'GET', PENDING);
  assert.equal(auth.code, 'owner_session_required');
});

// =================================================================================================
// The pairing door is not reopened here
// =================================================================================================

test('the pairing APPROVE door still refuses a loopback caller (the door, pinned)', () => {
  assert.equal(isOwnerProvenCaller(LOOPBACK), false, 'loopback is never an owner-proven caller');
  assert.equal(isOwnerProvenCaller(UNPROVEN_POOL), false, 'an unsigned pool caller is not either');
  assert.equal(isOwnerProvenCaller({ authenticated: true, isLoopback: false, source: 'device-token', deviceId: 'device_1', device: { id: 'device_1', kind: 'phone' } }), true, 'a phone device token still is');
});

// =================================================================================================
// Rule 3 — injected text is still refused, branch (d) or not
// =================================================================================================

test('injected programmatic text in the grant is still refused by rule 3, independently of the desktop branch', async () => {
  const { db, token } = desktopStore({ pairedVia: HUB_ID });
  // The owner gate IS passed by the desktop forward...
  const { auth } = await boxGate(db, 'POST', decidePath('g_1', 'approve'), { ownerDevice: token });
  assert.equal(auth.ok, true);
  // ...and rule 3 refuses the same quote anyway: a programmatic submission could have produced the row.
  const verdict = matchOwnerWordsRow({
    quoteNorm: 'ship it now',
    transcriptRows: [{ text: 'ok: ship it now', provenance: 'human', row_ref: 'row_1' }],
    programmaticSubmissions: [{ text: 'ship it now', at: Date.now(), ownerDevice: false }],
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'programmatic_match');
});

// =================================================================================================
// The HUB: the header is stamped on the four owner routes only, from the cookie only
// =================================================================================================

function hubRes() {
  return {
    status: 0, headers: null, writableEnded: false, destroyed: false,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.writableEnded = true; this.body = String(body === undefined || body === null ? '' : body); },
    on() {}, once() {},
  };
}

/** A request double the forwarder can stream: a Readable for a body-carrying verb, an inert object for GET. */
function hubReq(method, { headers = {}, ctmAuth = null, url = '' } = {}) {
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const req = hasBody ? Readable.from([Buffer.from('{"nonce":"n"}')]) : { on() {}, once() {} };
  req.method = method;
  req.url = url;
  req.headers = { ...headers };
  if (ctmAuth) req.ctmAuth = ctmAuth;
  return req;
}

function hubFetch() {
  const calls = [];
  const impl = async (target, options = {}) => {
    calls.push({ target: String(target), headers: options.headers || {} });
    return { status: 200, headers: { get: () => null } };
  };
  impl.calls = calls;
  return impl;
}

/** The real forwarder deps: the box row, the credential seam (recording what the SIGNER is told), a fetch. */
function hubDeps(fetchImpl, extra = {}) {
  const mirror = { machineInstanceId: BOX, machineName: 'Box A Box' };
  const machine = { instanceId: BOX, displayName: 'Box A Box', url: BOX_URL, enabled: true, health: 'ok' };
  const signingDeps = [];
  return {
    catalog: { getMirrorSessionMachine: () => mirror, machineRowForMirror: () => machine },
    buildPeerControlHeaders: (env, deps) => { signingDeps.push(deps); return { Authorization: 'Bearer peer-token' }; },
    signingDeps,
    fetchImpl,
    env: {},
    ...extra,
  };
}

const headerOf = (headers, name) => {
  const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
};

/** The hub's own ownerAuthOf refusing: the caller the hub cannot prove (a loopback curl, a lane bearer). */
const HUB_REFUSES = () => ({ ok: false, code: 'owner_session_required' });

test('on an owner route the cookie rides the forward as x-ctm-owner-device, is covered by the signature, and the hub-local 403 does NOT fire', async () => {
  const device = 'ctm_owner_device_' + 'a'.repeat(32);
  for (const [method, requestPath] of OWNER_ROUTES) {
    const fetchImpl = hubFetch();
    const deps = hubDeps(fetchImpl, { ownerAuthOf: HUB_REFUSES });
    const req = hubReq(method, { url: `${requestPath}?session=${EM}`, headers: { cookie: `${COOKIE}=${device}` } });
    const res = hubRes();
    const forwarded = await remoteForward.maybeForwardSessionRequest(req, res, new URL(`http://hub.test${requestPath}?session=${EM}`), EM, deps);
    const label = `${method} ${requestPath}`;
    assert.equal(forwarded, true, `${label}: forwarded, never refused by the hub`);
    assert.notEqual(res.status, 403, `${label}: the hub-local owner_session_required did not fire`);
    assert.equal(fetchImpl.calls.length, 1, label);
    assert.equal(headerOf(fetchImpl.calls[0].headers, DEVICE), device, `${label}: the cookie value rode the dial`);
    assert.equal(deps.signingDeps[0].ownerDevice, device, `${label}: the value the signer was told to cover`);
    // The component the SIGNER covered is the one on the wire.
    assert.equal(deps.signingDeps[0].method, method, label);
    assert.equal(deps.signingDeps[0].path, requestPath, label);
  }
});

test('the hub still mints its assertion when it CAN prove the owner — and the cookie rides beside it', async () => {
  const device = 'ctm_owner_device_' + 'b'.repeat(32);
  const fetchImpl = hubFetch();
  const deps = hubDeps(fetchImpl, { ownerAuthOf: () => ({ ok: true, client: 'owner-session' }) });
  const req = hubReq('GET', { url: `${PENDING}?session=${EM}`, headers: { cookie: `${COOKIE}=${device}` } });
  const res = hubRes();
  assert.equal(await remoteForward.maybeForwardSessionRequest(req, res, new URL(`http://hub.test${PENDING}?session=${EM}`), EM, deps), true);
  const dial = fetchImpl.calls[0].headers;
  assert.equal(headerOf(dial, remoteForward.OWNER_ASSERT_HEADER), 'pending', 'the binding is minted as before');
  assert.equal(headerOf(dial, DEVICE), device, 'and the desktop credential rides with it');
  assert.equal(deps.signingDeps[0].ownerDevice, device, 'both are covered by the one signature');
});

test('a forwarded route that is NOT owner-asserted never carries the header, with or without the cookie', async () => {
  const device = 'ctm_owner_device_' + 'c'.repeat(32);
  for (const extra of [{}, { cookie: `${COOKIE}=${device}` }]) {
    const fetchImpl = hubFetch();
    const deps = hubDeps(fetchImpl);
    const req = hubReq('GET', { url: SCROLLBACK, headers: extra });
    const res = hubRes();
    assert.equal(await remoteForward.maybeForwardSessionRequest(req, res, new URL(`http://hub.test${SCROLLBACK}`), EM, deps), true);
    assert.equal(headerOf(fetchImpl.calls[0].headers, DEVICE), undefined, `no device header for ${JSON.stringify(extra)}`);
    assert.equal(deps.signingDeps[0].ownerDevice, undefined, 'and the signer is not asked to cover one');
  }
});

test('a client-sent x-ctm-owner-device header is never trusted — no cookie, no assertion, the hub refuses and NOTHING is forwarded', async () => {
  const forged = 'ctm_owner_device_' + 'd'.repeat(32);
  for (const [method, requestPath] of OWNER_ROUTES) {
    const fetchImpl = hubFetch();
    const deps = hubDeps(fetchImpl, { ownerAuthOf: HUB_REFUSES });
    const req = hubReq(method, { url: `${requestPath}?session=${EM}`, headers: { [DEVICE]: forged, cookie: 'ctm_token=forged' } });
    const res = hubRes();
    const label = `${method} ${requestPath}`;
    assert.equal(await remoteForward.maybeForwardSessionRequest(req, res, new URL(`http://hub.test${requestPath}?session=${EM}`), EM, deps), true, label);
    assert.equal(fetchImpl.calls.length, 0, `${label}: a forged header is not a credential`);
    assert.equal(res.status, 403, label);
    const body = JSON.parse(res.body);
    assert.equal(body.code, 'owner_session_required', label);
    assert.equal(body.answeredBy, 'hub', label);
    assert.equal(req.headers[DEVICE], undefined, `${label}: the inbound copy is stripped`);
  }
});

test('no other cookie is forwarded — the credential travels as its own header, never as a cookie', async () => {
  const device = 'ctm_owner_device_' + 'e'.repeat(32);
  const fetchImpl = hubFetch();
  const deps = hubDeps(fetchImpl, { ownerAuthOf: HUB_REFUSES });
  const req = hubReq('GET', {
    url: `${PENDING}?session=${EM}`,
    headers: { cookie: `ctm_token=secret; ${COOKIE}=${device}; session=abc` },
  });
  const res = hubRes();
  await remoteForward.maybeForwardSessionRequest(req, res, new URL(`http://hub.test${PENDING}?session=${EM}`), EM, deps);
  const dial = fetchImpl.calls[0].headers;
  assert.equal(headerOf(dial, 'cookie'), undefined, 'no cookie is relayed');
  assert.equal(headerOf(dial, 'ctm_token'), undefined);
  assert.equal(headerOf(dial, DEVICE), device, 'only the one credential, as its own header');
});

// =================================================================================================
// The BOX priming pre-step: a member box that is NOT the coordinator has never seen the
// page's row, so `ownerAuthOf` branch (d) would refuse the owner's click on a hub page. The ASYNC
// pre-step in `lib/remote-session-forward.js#_serveLocal` asks the coordinator ONCE, through the
// REAL `lib/desktop-pairing.js`, BEFORE the SYNCHRONOUS gate runs on the box.
//
// Driven through the REAL seam the box's grant routes dispatch through
// (`lib/api/programs/init/01.js` -> `serveMirrorOrLocal`), with the REAL signer/verifier, the REAL
// store, the REAL gate and a stub coordinator transport: no port, no server, no env mutation.
// =================================================================================================

/** The box's own routing seam, as the grant rows use it: the handler reaches the REAL sync gate. */
function ownerBoxHandler(req, res) {
  const auth = ownerAuth.ownerAuthOf(req);
  res.status = auth.ok ? 200 : 403;
  res.body = JSON.stringify(auth);
  return true;
}

function boxResponse() {
  return {
    status: 0, body: '', writableEnded: false,
    writeHead(status) { this.status = status; },
    end(body) { this.writableEnded = true; this.body = String(body === undefined || body === null ? '' : body); },
    on() {}, once() {},
  };
}

/** A member box's store: the schema is there, the page's row is NOT (only the coordinator has it). */
function emptyBoxStore() {
  const db = new Database(':memory:');
  authStore.ensureMobileAuthSchema(db);
  return db;
}

/** The coordinator's view of the page: a REAL row minted there, plus the row `verify` would answer. */
function coordinatorFixture(pairedVia = HUB_ID) {
  const db = emptyBoxStore();
  const issued = authStore.createDesktopDeviceToken(db, { label: 'Owner page', scopes: ['read', 'respond'], pairedViaInstanceId: pairedVia });
  const hash = db.prepare('SELECT token_hash FROM ctm_device_tokens WHERE id = ?').get(issued.device.id).token_hash;
  return {
    token: issued.token,
    hash,
    row: { id: issued.device.id, kind: 'desktop-browser', paired_via_instance_id: pairedVia, scopes: ['read', 'respond'], expires_at: issued.device.expires_at },
  };
}

/**
 * The stub coordinator transport `lib/desktop-pairing.js#coordinatorPost` dials: records every call
 * (path, body) and answers whatever `reply(callNumber, body)` returns — or never settles for `'hang'`.
 */
function stubCoordinator(reply) {
  const calls = [];
  const fetchImpl = () => async (url, init) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url: String(url), body });
    const answer = reply(calls.length, body);
    if (answer === 'hang') return new Promise(() => {});
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  return { calls, fetchImpl };
}

/** This box's pairing deps: a NON-coordinator member (self != coordinator) with the stub transport. */
function configureBoxAsMember(coordinator) {
  desktopPairing._resetForTests();
  desktopPairing.configure({
    selfInstanceId: () => BOX_SELF,
    coordinatorId: () => HUB_ID,
    coordinatorUrl: () => 'http://hub.test:3456',
    buildPeerControlHeaders: () => () => ({ authorization: 'peer-test' }),
    fetchImpl: coordinator.fetchImpl,
  });
}

/** Restore the file's own pairing deps so the next test starts from the same place as the first. */
function resetBoxPairing() {
  desktopPairing._resetForTests();
  desktopPairing.configure({ selfInstanceId: () => BOX_SELF });
}

/** Drive the box's REAL seam: a signed forward arrives, its proof is resolved, the handler is the gate. */
function driveBox({ method = 'GET', path: boxPath = PENDING, db, ownerDevice = '', ctmAuth, deps = {} }) {
  const req = signedForward({ method, path: boxPath, ownerDevice });
  req.ctmAuth = ctmAuth === undefined ? poolPrincipal(req) : ctmAuth;
  const res = boxResponse();
  const returned = remoteForward.serveMirrorOrLocal(
    req, res, new URL(`http://box.test${boxPath}?session=${EM}`), EM, ownerBoxHandler,
    { catalog: { getMirrorSessionMachine: () => null }, db, ...deps },
  );
  return { req, res, returned };
}

test('a non-coordinator box with NO local row primes it from the coordinator — the owner approve is admitted, exactly once', async () => {
  const coord = coordinatorFixture();
  const box = emptyBoxStore();
  const stub = stubCoordinator(() => ({ ok: true, row: coord.row }));
  configureBoxAsMember(stub);
  try {
    assert.equal(authStore.resolveDesktopToken(box, coord.token), null, 'the box has never seen the row');

    const { res, returned } = driveBox({ method: 'POST', path: decidePath('g_1', 'approve'), ownerDevice: coord.token, db: box });
    // The pre-step is ASYNC (it dials), so the gate's answer arrives after the dial — never in the same tick.
    assert.equal(res.status, 0, 'nothing was written synchronously on an owner route');
    await returned;

    assert.equal(res.status, 200, 'the owner approve is admitted on the member box');
    assert.deepEqual(JSON.parse(res.body), admitted('desktop-forward', coord.row.id, HUB_ID));
    assert.equal(stub.calls.length, 1, 'exactly ONE coordinator verify');
    assert.equal(stub.calls[0].url, 'http://hub.test:3456/api/auth/desktop-token/verify', 'the documented verify door');
    assert.equal(stub.calls[0].body.token_hash, coord.hash, 'the box sends the HASH, never the raw token');
    assert.ok(authStore.resolveDesktopToken(box, coord.token), 'the POSITIVE answer is imported locally');
  } finally {
    resetBoxPairing();
  }
});

test('with the row already local, the box never dials the coordinator (the cache is the whole point)', async () => {
  const store = desktopStore({ pairedVia: HUB_ID });
  const stub = stubCoordinator(() => ({ ok: true, row: { id: store.id, kind: 'desktop-browser', paired_via_instance_id: HUB_ID, scopes: ['read', 'respond'] } }));
  configureBoxAsMember(stub);
  try {
    const { res, returned } = driveBox({ method: 'POST', path: decidePath('g_1', 'approve'), ownerDevice: store.token, db: store.db });
    await returned;
    assert.equal(res.status, 200, 'admitted');
    assert.equal(stub.calls.length, 0, 'no coordinator call — a local row is authoritative');
  } finally {
    resetBoxPairing();
  }
});

test('a NEGATIVE coordinator answer is refused and NEVER cached — the next request asks again', async () => {
  const coord = coordinatorFixture();
  const box = emptyBoxStore();
  const stub = stubCoordinator(() => ({ ok: false }));
  configureBoxAsMember(stub);
  try {
    const { res: first, returned } = driveBox({ method: 'POST', path: decidePath('g_1', 'approve'), ownerDevice: coord.token, db: box });
    await returned;
    assert.equal(first.status, 403, 'the gate still refuses: the box holds no row');
    assert.equal(JSON.parse(first.body).code, 'owner_session_required');
    assert.equal(stub.calls.length, 1);
    assert.equal(authStore.resolveDesktopToken(box, coord.token), null, 'a negative is never cached');

    const { res: second, returned: returned2 } = driveBox({ method: 'POST', path: decidePath('g_1', 'approve'), ownerDevice: coord.token, db: box });
    await returned2;
    assert.equal(second.status, 403);
    assert.equal(stub.calls.length, 2, 'the second request asks the coordinator AGAIN (no negative cache)');
  } finally {
    resetBoxPairing();
  }
});

test('a HUNG coordinator is bounded — the owner route is refused, not stalled past the bound', async () => {
  const coord = coordinatorFixture();
  const box = emptyBoxStore();
  const stub = stubCoordinator(() => 'hang');
  configureBoxAsMember(stub);
  try {
    const { res, returned } = driveBox({ method: 'POST', path: decidePath('g_1', 'approve'), ownerDevice: coord.token, db: box, deps: { timeoutMs: 60 } });
    // The stub coordinator NEVER settles, so the ONLY path that can resolve this await is the
    // deps.timeoutMs race in lib/desktop-owner-priming.js — settling here is itself the proof the dial
    // is bounded. Assert the causal outcome, never a wall-clock `elapsed < N` budget.
    await returned;
    assert.equal(res.status, 403, 'never admitted on a hung coordinator — the earlier refusal stands');
    assert.equal(stub.calls.length, 1, 'the dial was attempted exactly once, then abandoned by the bound');
    assert.equal(authStore.resolveDesktopToken(box, coord.token), null, 'nothing was cached');
  } finally {
    resetBoxPairing();
  }
});

test('a coordinator transport that THROWS is refused without an exception escaping the route', async () => {
  const coord = coordinatorFixture();
  const box = emptyBoxStore();
  const calls = [];
  desktopPairing._resetForTests();
  desktopPairing.configure({
    selfInstanceId: () => BOX_SELF,
    coordinatorId: () => HUB_ID,
    coordinatorUrl: () => 'http://hub.test:3456',
    buildPeerControlHeaders: () => () => ({ authorization: 'peer-test' }),
    fetchImpl: () => async (url) => { calls.push(String(url)); throw new Error('econnrefused'); },
  });
  try {
    const { res, returned } = driveBox({ method: 'GET', path: PENDING, ownerDevice: coord.token, db: box });
    await returned;
    assert.equal(res.status, 403);
    assert.equal(calls.length, 1);
    assert.equal(authStore.resolveDesktopToken(box, coord.token), null);
  } finally {
    resetBoxPairing();
  }
});

test('the header on a route that is NOT owner-asserted never dials — and the seam stays SYNCHRONOUS', async () => {
  const coord = coordinatorFixture();
  const box = emptyBoxStore();
  const stub = stubCoordinator(() => ({ ok: true, row: coord.row }));
  configureBoxAsMember(stub);
  try {
    for (const [method, boxPath] of [['GET', SCROLLBACK], ['GET', '/api/sessions/em-1/images/x.png'], ['POST', '/api/mobile/attachments/upload']]) {
      const { res, returned } = driveBox({ method, path: boxPath, ownerDevice: coord.token, db: box });
      assert.equal(returned, true, `${method} ${boxPath}: the local handler answered in the SAME tick`);
      assert.ok(res.status !== 0, `${method} ${boxPath}: the local handler ran`);
    }
    assert.equal(stub.calls.length, 0, 'no coordinator call for a non-owner route');
  } finally {
    resetBoxPairing();
  }
});

test('an UNPROVEN caller carrying the covered header never dials (the address and the bare header prove nothing)', async () => {
  const coord = coordinatorFixture();
  const box = emptyBoxStore();
  const stub = stubCoordinator(() => ({ ok: true, row: coord.row }));
  configureBoxAsMember(stub);
  try {
    // (1) a pool caller whose signature did not verify; (2) loopback presenting the header.
    const { res: unproven, returned } = driveBox({ method: 'POST', path: decidePath('g_1', 'approve'), ownerDevice: coord.token, db: box, ctmAuth: UNPROVEN_POOL });
    await returned;
    assert.equal(unproven.status, 403);
    const { res: loopback, returned: returnedL } = driveBox({ method: 'POST', path: decidePath('g_1', 'approve'), ownerDevice: coord.token, db: box, ctmAuth: LOOPBACK });
    await returnedL;
    assert.equal(loopback.status, 403);
    assert.equal(stub.calls.length, 0, 'the coordinator is never asked for an unproven or loopback caller');
    assert.equal(authStore.resolveDesktopToken(box, coord.token), null);
  } finally {
    resetBoxPairing();
  }
});

test('no header at all never dials, and the COORDINATOR itself never dials itself', async () => {
  const coord = coordinatorFixture();
  const stub = stubCoordinator(() => ({ ok: true, row: coord.row }));
  // (1) headerless proven forward on an owner route, on a box that has no row.
  const box = emptyBoxStore();
  configureBoxAsMember(stub);
  try {
    const { res: bare, returned } = driveBox({ method: 'GET', path: PENDING, db: box });
    await returned;
    assert.equal(bare.status, 403);
    assert.equal(stub.calls.length, 0, 'no credential, no dial');
  } finally {
    resetBoxPairing();
  }

  // (2) the coordinator: its own store is authoritative, so even a stale local miss never dials itself.
  const coordBox = emptyBoxStore();
  desktopPairing._resetForTests();
  desktopPairing.configure({
    selfInstanceId: () => HUB_ID, coordinatorId: () => HUB_ID,
    coordinatorUrl: () => 'http://hub.test:3456', buildPeerControlHeaders: () => () => ({ authorization: 'peer-test' }),
    fetchImpl: stub.fetchImpl,
  });
  try {
    const { res, returned } = driveBox({ method: 'GET', path: PENDING, ownerDevice: coord.token, db: coordBox });
    await returned;
    assert.equal(res.status, 403, 'the coordinator refuses an unknown token too — it just never dials for it');
    assert.equal(stub.calls.length, 0, 'a coordinator never asks itself');
  } finally {
    resetBoxPairing();
  }
});

test('a token paired via ANOTHER hub is primed and still refused (the rule holds on the member box)', async () => {
  const coord = coordinatorFixture(OTHER_HUB);
  const box = emptyBoxStore();
  const stub = stubCoordinator(() => ({ ok: true, row: coord.row }));
  configureBoxAsMember(stub);
  try {
    const { res, returned } = driveBox({ method: 'POST', path: decidePath('g_1', 'approve'), ownerDevice: coord.token, db: box });
    await returned;
    assert.equal(res.status, 403, 'the proven signer HUB_ID is not the row\'s paired_via OTHER_HUB');
    assert.equal(stub.calls.length, 1, 'the box did ask — the coordinator is the only one who knows');
  } finally {
    resetBoxPairing();
  }
});

// =================================================================================================
// The DECIDE door. A page on machine A clicks for an ask whose OWNING machine is B.
// The credential rides the owner-ask decide forward A->B as a COVERED `x-ctm-owner-device` (the closed
// extra-header set stays decide-route-scoped), and B resolves its desktop row OFF-THREAD before the
// SYNCHRONOUS owner gate — the same resolver the four grant rows already use, extended to the decide door.
//
// Driven through the REAL decider (page machine), the REAL `forwardMachineHttp`, the REAL route shell
// (`lib/api/owner-asks.js#handleOwnerAskDecide`), the REAL resolver and the REAL sync gate, with the
// REAL signer/verifier and store: no port, no server, no process environment mutation.
// =================================================================================================

const { createOwnerAskDecider } = require('../lib/owner-asks-decide');
const ownerAsksApi = require('../lib/api/owner-asks');
const remoteProxy = require('../lib/remote-machine-proxy');

const DECIDE = '/api/owner-asks/decide';
const decideBody = Object.freeze({ machine: BOX, id: 'approval:a1', decision: 'allow' });

// --- the FORWARDING machine (the page's machine): a REAL decider, a stubbed transport -----------------

/** The page machine's decider: the page already proved the owner, so the gate passes; the dial is recorded. */
function pageMachineDecider(forwarded) {
  return createOwnerAskDecider({
    selfInstanceId: () => BOX_SELF,
    ownerAuthOf: () => ({ ok: true, client: 'owner-session' }),
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Owner box', machine: { instanceId: BOX, url: BOX_URL } }) },
    forwardMachineHttp: async (input) => {
      forwarded.push(input);
      return { ok: true, status: 200, contentType: 'application/json', text: JSON.stringify({ ok: true, state: 'resolved' }) };
    },
    auditOwnerAsk: null,
    log: () => {},
  });
}

test('the decide forward copies the ctm_owner_device COOKIE to x-ctm-owner-device and STRIPS a client-sent copy', async () => {
  const token = 'ctm_owner_device_' + 'f'.repeat(32);
  const forwarded = [];
  const decider = pageMachineDecider(forwarded);
  const req = { method: 'POST', url: DECIDE, headers: { cookie: `ctm_token=x; ${COOKIE}=${encodeURIComponent(token)}; other=1`, [DEVICE]: 'forged-inbound' } };
  const answer = await decider.decide({ req, body: decideBody });
  assert.equal(answer.status, 200, 'the decision was forwarded and relayed verbatim');
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].pathname, DECIDE, 'the decide pathname');
  assert.equal(forwarded[0].extraHeaders[DEVICE], token, 'the COOKIE value rode the forward');
  assert.equal(req.headers[DEVICE], undefined, 'the inbound header is deleted from the request');
});

test('with no ctm_owner_device cookie the decide forward carries NO device header, and the inbound copy is still stripped', async () => {
  const forwarded = [];
  const decider = pageMachineDecider(forwarded);
  const req = { method: 'POST', url: DECIDE, headers: { cookie: 'ctm_token=x', [DEVICE]: 'forged-inbound' } };
  await decider.decide({ req, body: decideBody });
  assert.equal(forwarded[0].extraHeaders[DEVICE], undefined, 'no cookie ⇒ no credential');
  assert.equal(req.headers[DEVICE], undefined, 'the inbound copy is stripped regardless');
});

test('the REAL forwardMachineHttp signs x-ctm-owner-device as a COVERED component, and the closed extra-header set stays decide-route-scoped', async () => {
  const token = 'ctm_owner_device_' + 'a'.repeat(32);
  const signing = [];
  let wire = null;
  const result = await remoteProxy.forwardMachineHttp({
    machine: { instanceId: BOX, url: 'http://127.0.0.1:12345', displayName: 'Owner box' },
    pathname: DECIDE, method: 'POST', body: '{}',
    extraHeaders: { [DEVICE]: token },
    deps: {
      env: {},
      buildPeerControlHeaders: (env, options) => { signing.push(options); return { 'x-ctm-peer': 'peer-token' }; },
      fetchImpl: async (url, init) => { wire = init.headers; return { status: 200, headers: { get: () => 'application/json' }, text: async () => '{"ok":true}' }; },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(headerOf(wire, DEVICE), token, 'the credential is on the wire');
  assert.equal(signing[0].ownerDevice, token, 'the signer was told to COVER the credential (presence⟺coverage)');
  assert.equal(signing[0].path, DECIDE, 'and it signs the decide path');
  // Presence⟺coverage is the signer's job; here we pin that the credential never leaves the decide route.
  assert.deepEqual(remoteProxy._ownerHeadersOnly({ [DEVICE]: token }, DECIDE), { [DEVICE]: token });
  assert.deepEqual(remoteProxy._ownerHeadersOnly({ [DEVICE]: token }, SCROLLBACK), {}, 'off the decide route the credential is dropped');
  assert.deepEqual(remoteProxy._ownerHeadersOnly({ [DEVICE]: token }), {}, 'no pathname ⇒ not the decide route');
});

// --- the OWNING box: the REAL route shell + the REAL sync gate, primed by the REAL resolver ---------

/** The box's decider reduced to the ONE thing that changed: `decide()`'s SYNCHRONOUS owner gate. */
function gateOnlyDecider() {
  return {
    async decide({ req }) {
      const auth = ownerAuth.ownerAuthOf(req);
      if (!auth || auth.ok !== true) return { status: 403, payload: { ok: false, error: 'owner_required' } };
      return { status: 200, payload: { ok: true, client: auth.client, source: auth.source } };
    },
  };
}

/**
 * Drive the REAL decide route with a signed, proven forward. The route primes through the resolver's
 * MODULE defaults (that is exactly how production wires it), so the test injects the store by
 * configuring the primer — the seam production leaves at `require('../db')`.
 */
async function driveDecideRoute(db, { ownerDevice = '', keyid = OTHER_HUB, signDevice = true, ctmAuth } = {}) {
  const req = signedForward({ method: 'POST', path: DECIDE, ownerDevice, keyid, signDevice });
  req.ctmAuth = ctmAuth === undefined ? poolPrincipal(req) : ctmAuth;
  const res = { status: 0, body: null };
  priming._resetForTests();
  priming.configure({ db, dbModule: { getDbPath: () => '' } });
  ownerAsksApi.configure({
    decider: gateOnlyDecider(),
    readJsonRequestBody: async () => decideBody,
    sendJsonResponse: (r, status, payload) => { r.status = status; r.body = JSON.stringify(payload); },
  });
  try {
    await ownerAsksApi.handleOwnerAskDecide(req, res);
  } finally {
    ownerAsksApi._resetForTests();
    priming._resetForTests();
  }
  return { req, status: res.status, json: res.body ? JSON.parse(res.body) : null };
}

test('a proven NON-coordinator machine-pool forward carrying a COVERED x-ctm-owner-device, for a row paired via that signer, is admitted on the decide route', async () => {
  const { db, token, id } = desktopStore({ pairedVia: OTHER_HUB });
  const { status, json } = await driveDecideRoute(db, { ownerDevice: token, keyid: OTHER_HUB });
  assert.equal(status, 200, `admitted: ${JSON.stringify(json)}`);
  assert.deepEqual(json, { ok: true, client: `desktop:${id}@${OTHER_HUB}`, source: 'desktop-forward' });
});

test('no device header ⇒ owner_required on the decide route', async () => {
  const { db } = desktopStore({ pairedVia: OTHER_HUB });
  const { status, json } = await driveDecideRoute(db, { ownerDevice: '', keyid: OTHER_HUB });
  assert.equal(status, 403);
  assert.equal(json.error, 'owner_required');
});

test('an UNCOVERED x-ctm-owner-device header is malformed — the verifier refuses it and the route refuses the caller', async () => {
  const { db, token } = desktopStore({ pairedVia: OTHER_HUB });
  // A legacy 3-component signature with the header glued on: presence WITHOUT coverage.
  const uncovered = signedForward({ method: 'POST', path: DECIDE, ownerDevice: token, keyid: OTHER_HUB, signDevice: false });
  const proof = peerSign.verifyPeerRequest(uncovered, {});
  assert.equal(proof.proven, false, 'an uncovered header never proves');
  assert.equal(proof.code, 'malformed', 'its public proof code');
  assert.equal(proof.sigCode, 'peer_sig_malformed', 'presence without coverage is malformed');
  const { status, json } = await driveDecideRoute(db, { ownerDevice: token, keyid: OTHER_HUB, signDevice: false });
  assert.equal(status, 403);
  assert.equal(json.error, 'owner_required');
});

test('a row paired via a DIFFERENT machine than the proven signer is refused', async () => {
  const { db, token } = desktopStore({ pairedVia: BOX_SELF }); // paired via the box, not via the signer
  const { status, json } = await driveDecideRoute(db, { ownerDevice: token, keyid: OTHER_HUB });
  assert.equal(status, 403);
  assert.equal(json.error, 'owner_required');
});

test('a REVOKED or EXPIRED row is refused', async () => {
  for (const knobs of [{ revoked: true }, { expired: true }]) {
    const { db, token } = desktopStore({ pairedVia: OTHER_HUB, ...knobs });
    const { status } = await driveDecideRoute(db, { ownerDevice: token, keyid: OTHER_HUB });
    assert.equal(status, 403, `refused for ${JSON.stringify(knobs)}`);
  }
});

test('the covered header on an UNPROVEN pool or a LOOPBACK request is refused', async () => {
  const { db, token } = desktopStore({ pairedVia: OTHER_HUB });
  const unproven = await driveDecideRoute(db, { ownerDevice: token, keyid: OTHER_HUB, ctmAuth: UNPROVEN_POOL });
  assert.equal(unproven.status, 403, 'unproven pool caller');
  assert.equal(unproven.json.error, 'owner_required');
  const loopback = await driveDecideRoute(db, { ownerDevice: token, keyid: OTHER_HUB, ctmAuth: LOOPBACK });
  assert.equal(loopback.status, 403, 'loopback caller');
});

test('a REPLAYED signature never proves twice — the nonce guard refuses the second verify, and the route refuses that principal', async () => {
  const { db, token } = desktopStore({ pairedVia: OTHER_HUB });
  const first = signedForward({ method: 'POST', path: DECIDE, ownerDevice: token, keyid: OTHER_HUB });
  assert.equal(peerSign.verifyPeerRequest(first, {}).proven, true, 'the first verify proves the caller');
  // A SECOND request object replaying the SAME signature bytes: the per-object memo is gone, so the nonce
  // cache is what refuses it (`verifyPeerRequest` memoizes ONE verification per object, by design).
  const replayedReq = { method: first.method, url: first.url, headers: { ...first.headers } };
  const replay = peerSign.verifyPeerRequest(replayedReq, {});
  assert.equal(replay.proven, false, 'the same nonce never proves twice');
  assert.equal(replay.code, 'replay');
  assert.equal(replay.sigCode, 'peer_sig_replay');
  const routed = await driveDecideRoute(db, { ownerDevice: token, keyid: OTHER_HUB, ctmAuth: poolPrincipal(replayedReq) });
  assert.equal(routed.status, 403, 'an unproven (replayed) principal is refused by the gate');
});
