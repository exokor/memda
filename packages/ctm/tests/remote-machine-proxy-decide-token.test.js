'use strict';

// The hub→box forward's CLOSED header rule, second member.
//
// THE MEASURED FAILURE this file pins. An earlier change made the hub attach `x-ctm-owner-decide-token` on its
// own decide leg (lib/owner-asks-decide.js), and the box's door reads exactly that name
// (lib/owner-ask-decide-tokens.js `TOKEN_HEADER`, via `req.headers[TOKEN_HEADER]`). But the forward that
// carries the decision to the box admits only `x-ctm-owner-assert` (lib/remote-machine-proxy.js
// `_ownerAssertOnly`), so the token was silently dropped on the way out: the box's door answered
// `403 {"ok":false,"error":"owner_required"}` with the reason `token_missing`, which is what the
// uplink decide tests in `tests-integration/owner-asks-uplink-decide.test.js` reported.
//
// The rule stays CLOSED: the forward adds the owner assertion and the decide token, and nothing else,
// whatever the caller passes.

const test = require('node:test');
const assert = require('node:assert/strict');

const { OWNER_ASSERT_HEADER } = require('../lib/program/owner-auth');
const { TOKEN_HEADER } = require('../lib/owner-ask-decide-tokens');
const proxy = require('../lib/remote-machine-proxy');
const { forwardMachineHttp } = proxy;
// The rule was renamed as it grew its second member (`_ownerAssertOnly` -> `_ownerHeadersOnly`). The
// binding tolerates both spellings ONLY so this file can be run unchanged against the pre-fix artifact —
// which is how the red-before below was produced. The assertions are the same either way.
const ownerHeadersOnly = proxy._ownerHeadersOnly || proxy._ownerAssertOnly;

const BOX = 'box-b';
const TOKEN = 'tok_'.padEnd(43, 'A');

test('the decide-token header is forwarded (the box door reads exactly this name)', () => {
  assert.deepEqual(ownerHeadersOnly({ [TOKEN_HEADER]: TOKEN }), { [TOKEN_HEADER]: TOKEN });
});

test('assert and token travel together; every other caller header is still DROPPED', () => {
  const out = ownerHeadersOnly({
    [OWNER_ASSERT_HEADER]: 'browser:cors',
    [TOKEN_HEADER]: TOKEN,
    authorization: 'Bearer smuggled',
    'x-ctm-peer': 'peer-token',
    'x-ctm-forwarded-by': 'spoofed',
  });
  assert.deepEqual(out, { [OWNER_ASSERT_HEADER]: 'browser:cors', [TOKEN_HEADER]: TOKEN });
});

test('the owner assertion is still forwarded on its own (earlier behaviour unchanged)', () => {
  assert.deepEqual(ownerHeadersOnly({ [OWNER_ASSERT_HEADER]: 'x', authorization: 'y' }), { [OWNER_ASSERT_HEADER]: 'x' });
});

test('the token is bounded to 200 chars, and empty/absent/odd input yields {}', () => {
  assert.equal(ownerHeadersOnly({ [TOKEN_HEADER]: 't'.repeat(400) })[TOKEN_HEADER].length, 200);
  assert.deepEqual(ownerHeadersOnly({ [TOKEN_HEADER]: '' }), {});
  assert.deepEqual(ownerHeadersOnly({ [OWNER_ASSERT_HEADER]: '', [TOKEN_HEADER]: '' }), {});
  assert.deepEqual(ownerHeadersOnly({ authorization: 'y' }), {});
  assert.deepEqual(ownerHeadersOnly(null), {});
  assert.deepEqual(ownerHeadersOnly(undefined), {});
  assert.deepEqual(ownerHeadersOnly('not-an-object'), {});
});

test('end to end: forwardMachineHttp puts the token on the wire and nothing else extra', async () => {
  let seenHeaders = null;
  const result = await forwardMachineHttp({
    machine: { instanceId: BOX, url: 'http://127.0.0.1:12345', displayName: 'Box B' },
    pathname: '/api/owner-asks/decide',
    method: 'POST',
    body: '{}',
    extraHeaders: {
      [OWNER_ASSERT_HEADER]: 'browser:cors',
      [TOKEN_HEADER]: TOKEN,
      authorization: 'Bearer smuggled',
      'x-ctm-forwarded-by': 'spoofed',
    },
    deps: {
      env: {},
      buildPeerControlHeaders: () => ({ 'x-ctm-peer': 'peer-token' }),
      fetchImpl: async (url, init) => {
        seenHeaders = init.headers;
        return { status: 200, headers: { get: () => 'application/json' }, text: async () => '{"ok":true}' };
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(seenHeaders[TOKEN_HEADER], TOKEN, 'the box door must receive the decide token');
  assert.equal(seenHeaders[OWNER_ASSERT_HEADER], 'browser:cors');
  assert.equal(seenHeaders['x-ctm-peer'], 'peer-token');
  assert.equal(seenHeaders.authorization, undefined);
  assert.equal(seenHeaders['x-ctm-forwarded-by'], undefined);
});

// The low-level dialer must refuse the owner-loopback credential family outright.
{
  const { forwardMachineHttp, POOL_CREDENTIALS_PREFIX } = proxy;

  test('forwardMachineHttp refuses the credential prefix with route_refused, never dialled', async () => {
    let dialled = false;
    const deps = {
      env: {},
      buildPeerControlHeaders: () => ({ 'x-ctm-peer': 'peer-token' }),
      fetchImpl: async () => { dialled = true; return { status: 200, headers: { get: () => 'application/json' }, text: async () => '{}' }; },
    };
    for (const pathname of [`${POOL_CREDENTIALS_PREFIX}/google/export`, `${POOL_CREDENTIALS_PREFIX}/ai_keys/import`]) {
      const out = await forwardMachineHttp({
        machine: { instanceId: 'box-b', url: 'http://127.0.0.1:12345', displayName: 'Box B' },
        pathname,
        method: 'POST',
        body: '{}',
        deps,
      });
      assert.equal(out.ok, false, `${pathname} is refused`);
      assert.equal(out.code, 'route_refused');
      assert.equal(out.error, 'pool_credentials_not_forwardable');
    }
    assert.equal(dialled, false, 'the credential routes are never dialled through a proxy hop');
  });

  test('the guard is the exact prefix — a sibling API path still forwards', async () => {
    let dialledPath = null;
    const out = await forwardMachineHttp({
      machine: { instanceId: 'box-b', url: 'http://127.0.0.1:12345', displayName: 'Box B' },
      pathname: '/api/models/providers',
      method: 'GET',
      deps: {
        env: {},
        buildPeerControlHeaders: () => ({ 'x-ctm-peer': 'peer-token' }),
        fetchImpl: async (url) => { dialledPath = url; return { status: 200, headers: { get: () => 'application/json' }, text: async () => '{"providers":[]}' }; },
      },
    });
    assert.equal(out.ok, true, 'a non-credential path is not refused');
    assert.ok(dialledPath, 'it reached the transport');
  });
}

// =============================================================================================
// signed-forward: the hub→box forward is SIGNED.
//
// packages/ctm/lib/remote-machine-proxy.js `forwardMachineHttp` now tells
// `buildPeerControlHeaders` the EXACT request it is about to dial (`method` / `path`+`search` /
// `body`) whenever the body's bytes are known (a string or a Buffer), so the CALL SITE mints the
// RFC 9421 signature `lib/peer-sign.js` verifies; and `_dialMachineRequest` re-mints that header
// set on every retry attempt (`headersForAttempt`) with a FRESH nonce, because a row may carry
// several addresses for the same box and one nonce is single-use (a replayed one is
// `peer_sig_replay` on an honest retry).
//
// These tests drive the REAL signer (`lib/peer-sign.js`) through the REAL credential builder
// (`lib/remote-machine-create/parts/02-peer-credential.js#buildPeerControlHeaders`, wrapped only to
// name THIS machine and force the env leg so no pool store loads) and the REAL verifier. The member
// key lives in a temp data dir; `fetchImpl` is injected, so no socket is opened and no
// primary port (3456/3457) is touched.
// =============================================================================================

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const peerSign = require('../lib/peer-sign');
const { buildPeerControlHeaders: realBuildPeerControlHeaders } = require('../lib/remote-machine-create/parts/02-peer-credential');

const SIGN_HUB = 'ctm-hub-sign-01';   // the FORWARDING box's own instance id (== the signature keyid)
const SIGN_ENV = { CTM_SYNC_PEER_TOKEN: 'env-peer-token-sign', CTM_INSTANCE_ID: SIGN_HUB };
const DECIDE_PATH = '/api/owner-asks/decide';
const SIGN_OK_RESPONSE = { status: 200, headers: { get: () => 'application/json' }, text: async () => '{"ok":true}' };

// The key the real builder signs with is loaded from `getDataDir()`; point that at a temp dir for
// the duration of this file and put the real value back in after() (no module-top-level env).
let signDataDir = '';
let savedDataDirEnv;
test.before(() => {
  savedDataDirEnv = process.env.CTM_DATA_DIR;
  signDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-proxy-forward-sign-'));
  process.env.CTM_DATA_DIR = signDataDir;
});
test.after(() => {
  peerSign._resetForTests();
  if (savedDataDirEnv === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDirEnv;
  fs.rmSync(signDataDir, { recursive: true, force: true });
});

/** This machine's public member key, read from the temp data dir — what the box's roster would hold. */
function signMemberKey() {
  const identity = peerSign.loadMemberIdentity({ dataDir: signDataDir });
  return identity ? identity.memberKey : '';
}

/** The receiver's `keyid -> public memberKey` lookup: only the forwarding hub is known here. */
function receiverKeyFor() {
  return (keyid) => (keyid === SIGN_HUB ? signMemberKey() : '');
}

/**
 * A RECORDING wrapper over the real builder. It records the `deps` forwardMachineHttp passes (the
 * property under test: is the call site describing the exact request?) and delegates to the real
 * `buildPeerControlHeaders`, naming THIS machine and forcing the env leg so no pool store is loaded.
 */
function recordingSignedBuilder(calls) {
  return (env, deps) => {
    calls.push({ ...deps });
    return realBuildPeerControlHeaders(env, { ...deps, forceEnv: true, localInstanceId: SIGN_HUB });
  };
}

/** Node lower-cases incoming header names; mirror that so assertions read what the box's door sees. */
function lowerHeaders(headers) {
  return Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
}

/** The `nonce` a `signature-input` header carries, or '' when there is none. */
function nonceOf(headers) {
  const match = /nonce="([^"]+)"/.exec(String((headers && headers['signature-input']) || ''));
  return match ? match[1] : '';
}

test('signed-forward: a forwarded POST carries signature / signature-input / content-digest, and the receiver PROVES the forwarding hub', async () => {
  const calls = [];
  const body = JSON.stringify({ id: 'a1', decision: 'allow' });
  let seen = null;
  const result = await forwardMachineHttp({
    machine: { instanceId: BOX, url: 'http://127.0.0.1:23451', displayName: 'Box B' },
    pathname: DECIDE_PATH,
    search: `?machine=${BOX}`,
    method: 'POST',
    body,
    deps: {
      env: SIGN_ENV,
      buildPeerControlHeaders: recordingSignedBuilder(calls),
      fetchImpl: async (url, init) => { seen = init; return SIGN_OK_RESPONSE; },
    },
  });
  assert.equal(result.ok, true);
  // The call site described the EXACT request it dials — path + search included.
  assert.deepEqual(calls, [{ instanceId: BOX, method: 'POST', path: `${DECIDE_PATH}?machine=${BOX}`, body }]);
  // …and the three RFC 9421 headers are on the wire.
  assert.match(String(seen.headers['content-digest']), /^sha-256=:/);
  assert.match(String(seen.headers['signature-input']), /^peer=/);
  assert.match(String(seen.headers.signature), /^peer=:/);
  // The box's own verifier proves the FORWARDING hub's id from the signature alone.
  const verdict = peerSign.verifyRequest({
    method: 'POST',
    path: DECIDE_PATH,
    headers: lowerHeaders(seen.headers),
    body,
    keyFor: receiverKeyFor(),
  });
  assert.equal(verdict.ok, true, `the box proves the hub forward: ${JSON.stringify(verdict)}`);
  assert.equal(verdict.keyid, SIGN_HUB, 'the keyid is the forwarding box’s id');
});

test('signed-forward: the signature BINDS the bytes — a tampered body is refused (peer_sig_digest)', async () => {
  const calls = [];
  const body = JSON.stringify({ id: 'a1', decision: 'allow' });
  let seen = null;
  await forwardMachineHttp({
    machine: { instanceId: BOX, url: 'http://127.0.0.1:23452', displayName: 'Box B' },
    pathname: DECIDE_PATH,
    method: 'POST',
    body,
    deps: {
      env: SIGN_ENV,
      buildPeerControlHeaders: recordingSignedBuilder(calls),
      fetchImpl: async (url, init) => { seen = init; return SIGN_OK_RESPONSE; },
    },
  });
  const headers = lowerHeaders(seen.headers);
  const honest = peerSign.verifyRequest({ method: 'POST', path: DECIDE_PATH, headers, body, keyFor: receiverKeyFor() });
  assert.equal(honest.ok, true, 'the bytes the hub signed are accepted');
  const tampered = peerSign.verifyRequest({
    method: 'POST',
    path: DECIDE_PATH,
    headers,
    body: JSON.stringify({ id: 'a1', decision: 'deny' }),
    keyFor: receiverKeyFor(),
  });
  assert.equal(tampered.ok, false, 'a body the hub did not sign is refused');
  assert.equal(tampered.code, peerSign.PEER_SIG_CODES.DIGEST);
  assert.equal(tampered.code, 'peer_sig_digest');
});

test('signed-forward: each retry attempt of an address walk carries its OWN nonce (a retry is never a replay)', async () => {
  const calls = [];
  const attempts = [];
  const result = await forwardMachineHttp({
    // Two addresses for the SAME row (the same box listens on both) — the walk is what re-signs.
    machine: { instanceId: BOX, url: 'http://127.0.0.1:23461', urls: ['http://127.0.0.1:23462'] },
    pathname: '/api/models/providers',
    method: 'GET',
    deps: {
      env: SIGN_ENV,
      buildPeerControlHeaders: recordingSignedBuilder(calls),
      fetchImpl: async (url, init) => {
        attempts.push({ url, headers: lowerHeaders(init.headers) });
        if (attempts.length === 1) throw Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
        return SIGN_OK_RESPONSE;
      },
    },
  });
  assert.equal(result.ok, true, 'the second address answers');
  assert.equal(attempts.length, 2, 'the walk tried both addresses of the row');
  assert.equal(calls.length, 2, 'the call site minted a fresh header set per attempt');
  const [first, second] = attempts.map((attempt) => nonceOf(attempt.headers));
  assert.ok(first && second, 'both attempts carry a signed header set');
  assert.notEqual(first, second, 'a retry is a FRESH signature, never a replay of the first nonce');
  // Both prove the hub — the second would be refused `peer_sig_replay` if it had re-sent the first nonce.
  for (const attempt of attempts) {
    const verdict = peerSign.verifyRequest({
      method: 'GET',
      path: '/api/models/providers',
      headers: attempt.headers,
      body: '',
      keyFor: receiverKeyFor(),
    });
    assert.equal(verdict.ok, true, `attempt proves the hub: ${JSON.stringify(verdict)}`);
  }
});

test('signed-forward: a stream body is forwarded exactly as before — no signature is minted over bytes we did not hash', async () => {
  const calls = [];
  let seen = null;
  const stream = Readable.from([Buffer.from('{"id":"a1"}')]);
  try {
    const result = await forwardMachineHttp({
      machine: { instanceId: BOX, url: 'http://127.0.0.1:23471', displayName: 'Box B' },
      pathname: DECIDE_PATH,
      method: 'POST',
      body: stream,
      deps: {
        env: SIGN_ENV,
        buildPeerControlHeaders: recordingSignedBuilder(calls),
        fetchImpl: async (url, init) => { seen = init; return SIGN_OK_RESPONSE; },
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [{ instanceId: BOX }], 'an unhashable body is not described to the builder');
    assert.equal(seen.headers['signature-input'], undefined);
    assert.equal(seen.headers.signature, undefined);
    assert.equal(seen.headers['content-digest'], undefined);
  } finally {
    stream.destroy();
  }
});

test('signed-forward (unlisted shape): a Buffer body is signed over its exact bytes', async () => {
  const calls = [];
  const buf = Buffer.from('{"n":1}');
  let seen = null;
  const result = await forwardMachineHttp({
    machine: { instanceId: BOX, url: 'http://127.0.0.1:23481' },
    pathname: '/api/hub-bridge/relay',
    method: 'POST',
    body: buf,
    deps: {
      env: SIGN_ENV,
      buildPeerControlHeaders: recordingSignedBuilder(calls),
      fetchImpl: async (url, init) => { seen = init; return SIGN_OK_RESPONSE; },
    },
  });
  assert.equal(result.ok, true);
  assert.ok(Buffer.isBuffer(calls[0].body) && calls[0].body.equals(buf), 'the builder is told the Buffer bytes');
  const verdict = peerSign.verifyRequest({
    method: 'POST',
    path: '/api/hub-bridge/relay',
    headers: lowerHeaders(seen.headers),
    body: buf,
    keyFor: receiverKeyFor(),
  });
  assert.equal(verdict.ok, true, `a Buffer body verifies over its bytes: ${JSON.stringify(verdict)}`);
});

test('signed-forward (unlisted shape): a bodyless GET is signed over the empty body', async () => {
  const calls = [];
  let seen = null;
  const result = await forwardMachineHttp({
    machine: { instanceId: BOX, url: 'http://127.0.0.1:23491' },
    pathname: '/api/models/providers',
    method: 'GET',
    deps: {
      env: SIGN_ENV,
      buildPeerControlHeaders: recordingSignedBuilder(calls),
      fetchImpl: async (url, init) => { seen = init; return SIGN_OK_RESPONSE; },
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ instanceId: BOX, method: 'GET', path: '/api/models/providers', body: '' }]);
  const emptyDigest = `sha-256=:${crypto.createHash('sha256').update('').digest('base64')}:`;
  assert.equal(seen.headers['content-digest'], emptyDigest, 'the digest describes the empty body');
  const verdict = peerSign.verifyRequest({
    method: 'GET',
    path: '/api/models/providers',
    headers: lowerHeaders(seen.headers),
    body: '',
    keyFor: receiverKeyFor(),
  });
  assert.equal(verdict.ok, true, `the bodyless GET verifies: ${JSON.stringify(verdict)}`);
});

test('signed-forward (failure path): a builder that yields no credential still refuses peer_credential_missing, never dialled', async () => {
  let dialled = false;
  const result = await forwardMachineHttp({
    machine: { instanceId: BOX, url: 'http://127.0.0.1:23501', displayName: 'Box B' },
    pathname: DECIDE_PATH,
    method: 'POST',
    body: '{}',
    deps: {
      env: SIGN_ENV,
      buildPeerControlHeaders: () => null,
      fetchImpl: async () => { dialled = true; return SIGN_OK_RESPONSE; },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'peer_credential_missing');
  assert.equal(dialled, false, 'no dial is attempted without a credential');
});

test('signed-forward (integration): the owner assert + decide token still ride ALONGSIDE the signature, and nothing else', async () => {
  let seen = null;
  const result = await forwardMachineHttp({
    machine: { instanceId: BOX, url: 'http://127.0.0.1:23511', displayName: 'Box B' },
    pathname: DECIDE_PATH,
    method: 'POST',
    body: '{}',
    extraHeaders: {
      [OWNER_ASSERT_HEADER]: 'browser:cors',
      [TOKEN_HEADER]: TOKEN,
      authorization: 'Bearer smuggled',
      'x-ctm-forwarded-by': 'spoofed',
    },
    deps: {
      env: SIGN_ENV,
      buildPeerControlHeaders: recordingSignedBuilder([]),
      fetchImpl: async (url, init) => { seen = init; return SIGN_OK_RESPONSE; },
    },
  });
  assert.equal(result.ok, true);
  const wire = lowerHeaders(seen.headers);
  assert.equal(wire[OWNER_ASSERT_HEADER], 'browser:cors');
  assert.equal(wire[TOKEN_HEADER], TOKEN);
  assert.match(String(wire['signature-input']), /^peer=/, 'the closed header rule still mints the signature');
  // The credential/hop values on the wire are the hub's OWN, never the caller's smuggled ones.
  assert.equal(wire.authorization, `Bearer ${SIGN_ENV.CTM_SYNC_PEER_TOKEN}`);
  assert.equal(wire['x-ctm-forwarded-by'], SIGN_HUB);
});
