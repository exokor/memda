'use strict';

// @test-inputs: ../lib/desktop-browser-claim.js ../lib/local-browser-proof.js ../lib/program/owner-auth.js

// The loopback AUTO-CLAIM.
//
// The proof table runs against injected fakes (`attributeLoopbackPeer` / `localBrowserVerdict` /
// `ctmProcessPids` / the store / the pairing reader), so there is no host, no port, no real kernel
// lookup and no sqlite database. What is REAL: lib/desktop-browser-claim.js itself and its own cookie
// writer, and the store-method shape it calls (`authStore.<method>(...)`, the bridged module object).
//
//   A proven loopback browser mints ONE row + Set-Cookie HttpOnly/SameSite=Strict, audits once
//   A resolving desktop cookie short-circuits: no second row, no Set-Cookie (no write at all)
//   Every refusal (non-loopback, timeout, CTM process, non-browser, store fault) writes nothing
//   The raw token never leaves the module: never in the result, never in a JSON body

const test = require('node:test');
const assert = require('node:assert/strict');

const claim = require('../lib/desktop-browser-claim');

const SELF = 'inst-self-1';

function fakeReq({ cookie = '', userAgent = 'Mozilla/5.0 (X11) Chrome/120' } = {}) {
  const headers = { 'user-agent': userAgent };
  if (cookie) headers.cookie = `ctm_token=forged; ctm_owner_device=${encodeURIComponent(cookie)}; other=1`;
  return { headers, socket: { encrypted: false, remoteAddress: '127.0.0.1' } };
}

function fakeRes() {
  return {
    headersSent: false,
    headers: {},
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    getHeader(name) { return this.headers[String(name).toLowerCase()]; },
  };
}

/** Fakes for every seam the module consults, plus recorders for the two store writes it makes. */
function buildDeps(over = {}) {
  const calls = { mint: [], audit: [] };
  const deps = {
    db: { __fixture: 'db' },
    dbModule: { getDbPath: () => '/tmp/fixture-ctm.db' },
    authStore: {
      async createDesktopDeviceToken(db, opts) {
        calls.mint.push({ db, opts });
        return { token: 'raw-secret-token', device: { id: 'row-1', kind: 'desktop-browser' } };
      },
      async insertAudit(db, entry) {
        calls.audit.push({ db, entry });
        return 1;
      },
    },
    pairing: {
      async resolveDesktopTokenForRequestPath() { return null; },
      selfInstanceId: () => SELF,
    },
    attributeLoopbackPeer: async () => ({ ok: true, pid: 4242, chain: [{ pid: 4242, exe: '/opt/google/chrome/chrome', name: 'chrome' }] }),
    localBrowserVerdict: () => ({ ok: true, browser: 'Chrome' }),
    ctmProcessPids: async () => new Set([4242, 999]),
    ...over,
  };
  return { deps, calls };
}

test.afterEach(() => claim._resetForTests());

// =================================================================================================
// The positive: mint once, cookie once, audit once
// =================================================================================================

test('a proven loopback browser mints one desktop-browser row, sets the HttpOnly cookie, and audits once', async () => {
  const { deps, calls } = buildDeps();
  const res = fakeRes();
  const result = await claim.claimLocalBrowser(fakeReq(), res, deps);

  assert.deepEqual(result, { claimed: true, rowId: 'row-1' });
  // The raw token is NEVER in the result (and therefore never in a JSON body).
  assert.equal(result.token, undefined);

  assert.equal(calls.mint.length, 1, 'exactly one row');
  const { opts } = calls.mint[0];
  assert.equal(opts.label, 'Chrome (auto)');
  assert.deepEqual(opts.scopes, ['read', 'respond']);
  assert.equal(opts.pairedViaInstanceId, SELF, 'paired via THIS machine');
  assert.equal(opts.userAgent, 'Mozilla/5.0 (X11) Chrome/120');

  const setCookie = res.getHeader('Set-Cookie');
  assert.match(setCookie, /^ctm_owner_device=raw-secret-token;/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /Max-Age=\d+/);
  assert.equal(setCookie.includes('Secure'), false, 'a plaintext loopback request gets no Secure flag');

  assert.equal(calls.audit.length, 1, 'one audit line');
  assert.equal(calls.audit[0].entry.action, 'desktop_browser_claimed');
  assert.equal(calls.audit[0].entry.decision, 'allow');
  assert.deepEqual(calls.audit[0].entry.details, { event: 'desktop_browser_claimed', rowId: 'row-1', browser: 'Chrome', pid: 4242 });
});

test('the pid-set getters the module forwards are the injected ones (no live registry is consulted when a test injects them)', async () => {
  let seenDeps = null;
  const { deps } = buildDeps({
    ctmProcessPids: async (pidDeps) => { seenDeps = pidDeps; return new Set([4242]); },
    getSessionPids: () => [1, 2, 3],
    getMemdaPid: async () => 77,
  });
  const result = await claim.claimLocalBrowser(fakeReq(), fakeRes(), deps);
  assert.equal(result.claimed, true);
  assert.deepEqual(Object.keys(seenDeps).sort(), ['getMemdaPid', 'getSessionPids']);
  assert.deepEqual(await seenDeps.getSessionPids(), [1, 2, 3]);
  assert.equal(await seenDeps.getMemdaPid(), 77);
});

// =================================================================================================
// A resolving cookie short-circuits with no write
// =================================================================================================

test('a resolving ctm_owner_device cookie is already-claimed — no second row, no Set-Cookie, no audit', async () => {
  const { deps, calls } = buildDeps();
  deps.pairing.resolveDesktopTokenForRequestPath = async () => ({ id: 'row-existing', kind: 'desktop-browser', paired_via_instance_id: SELF });
  const res = fakeRes();
  const result = await claim.claimLocalBrowser(fakeReq({ cookie: 'existing-token' }), res, deps);

  assert.deepEqual(result, { claimed: false, reason: 'already_claimed', rowId: 'row-existing' });
  assert.equal(calls.mint.length, 0, 'nothing minted');
  assert.equal(calls.audit.length, 0, 'nothing audited');
  assert.equal(res.getHeader('Set-Cookie'), undefined, 'no cookie re-issued');
});

test('a cookie whose row is paired via ANOTHER machine is NOT trusted — it falls through to the proof', async () => {
  const { deps, calls } = buildDeps();
  deps.pairing.resolveDesktopTokenForRequestPath = async () => ({ id: 'row-foreign', kind: 'desktop-browser', paired_via_instance_id: 'some-other-box' });
  const res = fakeRes();
  const result = await claim.claimLocalBrowser(fakeReq({ cookie: 'foreign-token' }), res, deps);
  assert.equal(result.claimed, true, 'the proof admits this browser');
  assert.equal(calls.mint.length, 1, 'a fresh row is minted for THIS machine');
});

test('a cookie lookup that fails is refused (lookup_failed) — no row, no cookie, no throw', async () => {
  const { deps, calls } = buildDeps();
  deps.pairing.resolveDesktopTokenForRequestPath = async () => { throw new Error('read pool down'); };
  const res = fakeRes();
  const result = await claim.claimLocalBrowser(fakeReq({ cookie: 'x' }), res, deps);
  assert.deepEqual(result, { claimed: false, reason: 'lookup_failed' });
  assert.equal(calls.mint.length, 0);
  assert.equal(res.getHeader('Set-Cookie'), undefined);
});

// =================================================================================================
// The refusal table: every path writes nothing
// =================================================================================================

test('every proof refusal writes nothing (no row, no cookie) and is reported, never thrown', async () => {
  const cases = [
    ['non-loopback peer', { attributeLoopbackPeer: async () => ({ ok: false, reason: 'not_loopback' }) }, 'not_loopback'],
    ['lookup timeout', { attributeLoopbackPeer: async () => ({ ok: false, reason: 'timeout' }) }, 'timeout'],
    ['unsupported platform', { attributeLoopbackPeer: async () => ({ ok: false, reason: 'unsupported_platform' }) }, 'unsupported_platform'],
    ['socket not found', { attributeLoopbackPeer: async () => ({ ok: false, reason: 'socket_not_found' }) }, 'socket_not_found'],
    ['a CTM-owned process', { localBrowserVerdict: () => ({ ok: false, reason: 'ctm_process' }) }, 'ctm_process'],
    ['an agent marker in the chain', { localBrowserVerdict: () => ({ ok: false, reason: 'agent_marker' }) }, 'agent_marker'],
    ['a headless automation browser', { localBrowserVerdict: () => ({ ok: false, reason: 'automation_browser' }) }, 'automation_browser'],
    ['not a browser', { localBrowserVerdict: () => ({ ok: false, reason: 'not_browser' }) }, 'not_browser'],
    ['an unresolvable chain', { localBrowserVerdict: () => ({ ok: false, reason: 'chain_unresolved' }) }, 'chain_unresolved'],
  ];
  for (const [label, over, reason] of cases) {
    const { deps, calls } = buildDeps(over);
    const res = fakeRes();
    const result = await claim.claimLocalBrowser(fakeReq(), res, deps);
    assert.deepEqual(result, { claimed: false, reason }, label);
    assert.equal(calls.mint.length, 0, `${label}: no row`);
    assert.equal(res.getHeader('Set-Cookie'), undefined, `${label}: no cookie`);
  }
});

test('an attribute/verdict/pids fault each fail closed to lookup_failed and never throw', async () => {
  const faults = [
    ['attribute throws', { attributeLoopbackPeer: async () => { throw new Error('kernel scan died'); } }],
    ['ctmProcessPids throws', { ctmProcessPids: async () => { throw new Error('registry died'); } }],
  ];
  for (const [label, over] of faults) {
    const { deps, calls } = buildDeps(over);
    const res = fakeRes();
    const result = await claim.claimLocalBrowser(fakeReq(), res, deps);
    assert.deepEqual(result, { claimed: false, reason: 'lookup_failed' }, label);
    assert.equal(calls.mint.length, 0, `${label}: no row`);
    assert.equal(res.getHeader('Set-Cookie'), undefined, `${label}: no cookie`);
  }
});

test('no machine identity (selfInstanceId empty) refuses with store_unavailable and writes nothing', async () => {
  const { deps, calls } = buildDeps({ selfInstanceId: () => '   ' });
  const res = fakeRes();
  const result = await claim.claimLocalBrowser(fakeReq(), res, deps);
  assert.deepEqual(result, { claimed: false, reason: 'store_unavailable' });
  assert.equal(calls.mint.length, 0);
  assert.equal(res.getHeader('Set-Cookie'), undefined);
});

// =================================================================================================
// Store faults: the mint is atomic-or-nothing; a failed audit still leaves the credential set
// =================================================================================================

test('a store mint that throws is refused (mint_failed) — no cookie, no throw', async () => {
  const { deps } = buildDeps();
  deps.authStore.createDesktopDeviceToken = async () => { throw new Error('write lock held'); };
  const res = fakeRes();
  const result = await claim.claimLocalBrowser(fakeReq(), res, deps);
  assert.deepEqual(result, { claimed: false, reason: 'mint_failed' });
  assert.equal(res.getHeader('Set-Cookie'), undefined);
});

test('a store mint that returns no row/token is refused (mint_failed) — no cookie', async () => {
  const { deps } = buildDeps();
  deps.authStore.createDesktopDeviceToken = async () => ({ device: {} });
  const res = fakeRes();
  const result = await claim.claimLocalBrowser(fakeReq(), res, deps);
  assert.deepEqual(result, { claimed: false, reason: 'mint_failed' });
  assert.equal(res.getHeader('Set-Cookie'), undefined);
});

test('a failed audit does not un-mint: the credential is still set and the claim still succeeds', async () => {
  const { deps, calls } = buildDeps();
  deps.authStore.insertAudit = async () => { throw new Error('audit sink down'); };
  const res = fakeRes();
  const result = await claim.claimLocalBrowser(fakeReq(), res, deps);
  assert.deepEqual(result, { claimed: true, rowId: 'row-1' });
  assert.match(res.getHeader('Set-Cookie'), /HttpOnly/);
  assert.equal(calls.mint.length, 1);
});

test('a torn-down response (headersSent) does not turn a mint into a throw', async () => {
  const { deps } = buildDeps();
  const res = fakeRes();
  res.headersSent = true;
  const result = await claim.claimLocalBrowser(fakeReq(), res, deps);
  assert.equal(result.claimed, true);
  assert.equal(res.getHeader('Set-Cookie'), undefined, 'nothing written to a sent response');
});

// =================================================================================================
// the cookie helper itself (moved here from lib/desktop-pairing-api.js, re-exported there)
// =================================================================================================

test('desktopCookie is HttpOnly, SameSite=Strict, Path=/ and tracks the store absolute cap; Secure only on https', () => {
  const insecure = claim.desktopCookie('tok', false);
  assert.match(insecure, /^ctm_owner_device=tok; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  assert.equal(insecure.includes('Secure'), false);
  const secure = claim.desktopCookie('tok', true);
  assert.match(secure, /^ctm_owner_device=tok; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  // An explicit maxAgeSeconds wins over the store cap.
  assert.match(claim.desktopCookie('tok', false, 60), /Max-Age=60$/);
});

test('requestIsHttps reads the ingress scheme, the TLS socket and the first x-forwarded-proto hop', () => {
  assert.equal(claim.requestIsHttps({ headers: {} }), false);
  assert.equal(claim.requestIsHttps({ headers: { 'x-forwarded-proto': 'https' } }), true);
  assert.equal(claim.requestIsHttps({ headers: { 'x-forwarded-proto': 'https, http' } }), true);
  assert.equal(claim.requestIsHttps({ headers: { 'x-forwarded-proto': 'http' } }), false);
  assert.equal(claim.requestIsHttps({ socket: { encrypted: true }, headers: {} }), true);
  assert.equal(claim.requestIsHttps(null), false);
});
