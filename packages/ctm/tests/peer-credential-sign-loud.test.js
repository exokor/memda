'use strict';

// Follow-up: a caller that ASKED to sign a peer-control request must never get an
// UNSIGNED request back. lib/peer-sign.js's `signRequest` states the contract in its own JSDoc
// ("a caller that asked to sign must never get an unsigned request back"); this file pins the
// caller-side half — `buildPeerControlHeaders` (parts/02-peer-credential.js `_signedPeerHeaders`)
// FAILS LOUDLY (a `PeerSignError`) instead of returning the bearer headers unsigned when the caller
// described the exact request (`deps.method` + `deps.path`) but no signature could be minted.
//
// WHY (the measured failure this replaces). The old `catch { return headers; }` swallowed ANY
// `signRequest` throw, so a forwarding hub with no usable member key sent its pool bearer UNSIGNED;
// the receiver (lib/api/hub-bridge.js handleRelay, CTM_PEER_PROVEN_IDENTITY) then refused
// `403 relay_actor_untrusted … (unsigned)` and the sender had no idea why. An EMPTY keyid was worse:
// `signRequest` silently substitutes the base64 SPKI as keyid, a value no receiver roster resolves
// (`401 peer_sig_unknown_key`). The caller now refuses locally, before any request leaves.
//
// Every seam here is injected or stubbed: the signer is replaced through the require cache, the fetch
// is a spy, and the member key lives in a temp data dir. No socket is opened and no primary
// port (3456/3457) is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const part = require('../lib/remote-machine-create/parts/02-peer-credential');
const { buildPeerControlHeaders, PeerSignError } = part;
const entry = require('../lib/remote-machine-create');
const proxy = require('../lib/remote-machine-proxy');

// The part's own `require('../../peer-sign')` resolves to lib/peer-sign.js — the SAME cache entry as
// `require.resolve('../lib/peer-sign')` here, so a swap is seen by `_signedPeerHeaders` on its next call.
const PEER_SIGN_PATH = require.resolve('../lib/peer-sign');

// The member key `signRequest` loads is read from `getDataDir()`; point that at a temp dir for the
// duration of this file and restore it after (no module-top-level env mutation).
let signDataDir = '';
let savedDataDirEnv;
test.before(() => {
  savedDataDirEnv = process.env.CTM_DATA_DIR;
  signDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-peer-sign-loud-'));
  process.env.CTM_DATA_DIR = signDataDir;
});
test.after(() => {
  if (savedDataDirEnv === undefined) delete process.env.CTM_DATA_DIR;
  else process.env.CTM_DATA_DIR = savedDataDirEnv;
  fs.rmSync(signDataDir, { recursive: true, force: true });
});

/** Run `fn` with lib/peer-sign's exports replaced by `stub`; restore the real module after. */
function withPeerSign(stub, fn) {
  const saved = require.cache[PEER_SIGN_PATH];
  require.cache[PEER_SIGN_PATH] = { id: PEER_SIGN_PATH, filename: PEER_SIGN_PATH, loaded: true, exports: stub };
  try {
    return fn();
  } finally {
    if (saved) require.cache[PEER_SIGN_PATH] = saved;
    else delete require.cache[PEER_SIGN_PATH];
  }
}

/** A `PeerIdentityError`-shaped throw, exactly what lib/peer-sign.js `signRequest` raises on no key. */
function throwError(code) {
  return Object.assign(new Error(`peer identity operation failed: ${code}`), { name: 'PeerIdentityError', code });
}

/** The env leg (forceEnv ⇒ no pool store loads), naming this hub `box-a` and dialing `box-b`. */
const ENV = { CTM_SYNC_PEER_TOKEN: 'env-peer-token', CTM_INSTANCE_ID: 'box-a' };
const RELAY = '/api/hub-bridge/relay';

test('(a) a signer throw becomes PeerSignError (code peer_sign_failed) — never an unsigned dial', () => {
  let thrown = null;
  try {
    withPeerSign({ signRequest: () => { throw throwError('peer_identity_unavailable'); } }, () => buildPeerControlHeaders(ENV, {
      instanceId: 'box-b', localInstanceId: 'box-a', forceEnv: true, method: 'POST', path: RELAY, body: '{}',
    }));
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof PeerSignError, `throws PeerSignError, got ${thrown && thrown.name}: ${thrown && thrown.message}`);
  assert.equal(thrown.code, 'peer_sign_failed');
  assert.equal(thrown.reason, 'peer_identity_unavailable', 'the reason is the underlying error code');
  assert.ok(thrown.cause instanceof Error, 'cause is the underlying error');
  assert.equal(thrown.cause.code, 'peer_identity_unavailable');
});

test('(b) an EMPTY keyid throws reason keyid_empty and signRequest is never called', () => {
  let calls = 0;
  let thrown = null;
  try {
    // No CTM_INSTANCE_ID / CTM_INSTANCE_TAG / HOSTNAME on this env, and no localInstanceId ⇒ keyid ''.
    withPeerSign({ signRequest: () => { calls += 1; return {}; } }, () => buildPeerControlHeaders(
      { CTM_SYNC_PEER_TOKEN: 'env-peer-token' },
      { instanceId: 'box-b', localInstanceId: '', forceEnv: true, method: 'POST', path: RELAY, body: '{}' },
    ));
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof PeerSignError, 'throws PeerSignError');
  assert.equal(thrown.reason, 'keyid_empty');
  assert.equal(calls, 0, 'signRequest is NEVER called with an empty keyid');
});

test('(c) no method/path returns the headers unchanged (never asked to sign ⇒ unaffected)', () => {
  const headers = buildPeerControlHeaders(ENV, { instanceId: 'box-b', localInstanceId: 'box-a', forceEnv: true });
  assert.ok(headers, 'the env bearer is still built');
  assert.equal(headers.Authorization, 'Bearer env-peer-token');
  assert.equal(headers.signature, undefined);
  assert.equal(headers['signature-input'], undefined);
  assert.equal(headers['content-digest'], undefined);
});

test('(d) happy path: a working signer adds signature + signature-input with keyid="box-a"', () => {
  const headers = buildPeerControlHeaders(ENV, {
    instanceId: 'box-b', localInstanceId: 'box-a', forceEnv: true, method: 'POST', path: RELAY, body: '{}',
  });
  assert.match(String(headers.signature), /^peer=:/);
  assert.match(String(headers['signature-input']), /keyid="box-a"/);
  assert.match(String(headers['content-digest']), /^sha-256=:/);
  assert.equal(headers.Authorization, 'Bearer env-peer-token', 'the bearer is unchanged beside the signature');
});

test('(e) forwardMachineHttp turns a PeerSignError into {ok:false, code:peer_sign_failed} and never dials', async () => {
  let dialled = false;
  const result = await proxy.forwardMachineHttp({
    machine: { instanceId: 'box-b', url: 'http://127.0.0.1:34567', displayName: 'Box B' },
    pathname: RELAY,
    method: 'POST',
    body: '{}',
    deps: {
      env: {},
      buildPeerControlHeaders: () => { throw new PeerSignError('keyid_empty'); },
      fetchImpl: async () => { dialled = true; return { status: 200, headers: { get: () => 'application/json' }, text: async () => '{}' }; },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'peer_sign_failed');
  assert.match(String(result.error), /^peer_sign_failed: keyid_empty/);
  assert.equal(dialled, false, 'no request is dialled when the signature could not be minted');
});

test('(f) the refusal is reported ONCE per reason per process (no token, no url)', () => {
  const warnings = [];
  const savedWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    // A reason OTHER tests have not already logged (the log is once per reason PER PROCESS), so this
    // probe observes its own three attempts rather than a de-duplicated silence.
    for (let i = 0; i < 3; i += 1) {
      try {
        withPeerSign({ signRequest: () => { throw throwError('peer_identity_loud_probe'); } }, () => buildPeerControlHeaders(ENV, {
          instanceId: 'box-b', localInstanceId: 'box-a', forceEnv: true, method: 'POST', path: RELAY, body: '{}',
        }));
      } catch { /* expected: the refusal under test */ }
    }
  } finally {
    console.warn = savedWarn;
  }
  const mine = warnings.filter((line) => line.includes('[peer-sign]'));
  assert.equal(mine.length, 1, `reported exactly once, saw ${JSON.stringify(mine)}`);
  assert.match(mine[0], /refused to send unsigned: peer_identity_loud_probe/);
  assert.equal(mine[0].includes('env-peer-token'), false, 'the warning names no token');
  assert.equal(/https?:\/\//.test(mine[0]), false, 'the warning names no url');
});

test('(g) a RETRY whose header refresh throws ends the walk as peer_sign_failed (no second dial)', async () => {
  // Two addresses for one row; the first dial fails PRE-wire (a GET walks on), the retry's header
  // refresh throws PeerSignError — the walk must end there, not dial the second address.
  const dials = [];
  let built = 0;
  const result = await proxy.forwardMachineHttp({
    machine: { instanceId: 'box-b', url: 'http://box-b.example:3556', urls: ['http://box-b.example:3556', 'https://b.r.example'] },
    pathname: '/api/models/providers',
    method: 'GET',
    deps: {
      env: {},
      buildPeerControlHeaders: () => {
        built += 1;
        if (built > 1) throw new PeerSignError('peer_identity_unavailable');
        return { 'x-ctm-peer': 'tok' };
      },
      fetchImpl: async (url) => {
        dials.push(url);
        throw Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' });
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'peer_sign_failed');
  assert.equal(dials.length, 1, 'the walk stopped before the second address was dialled');
});

test('(h) the entry re-exports the ONE PeerSignError class', () => {
  assert.equal(entry.PeerSignError, PeerSignError);
  assert.equal(new entry.PeerSignError('keyid_empty').code, 'peer_sign_failed');
});
