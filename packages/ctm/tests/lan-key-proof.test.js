'use strict';

// The
// member-key LAN identity proof — the detached Ed25519 signature a box answers over its OWN LAN SPKI,
// and the capture-only dial (`fetchLanKeyProof`) a peer uses to ask for it, plus the PRE-AUTH route
// that serves it.
//
//   SignLanKeyProof/verifyLanKeyProof round-trip; a wrong member key is `lan_key_proof_invalid`,
//          a mismatched instance id / nonce / spki is `lan_key_proof_mismatch`, an old `signedAt` is
//          `lan_key_proof_stale`, no usable member key is `lan_key_proof_no_member_key`.
//   FetchLanKeyProof NEVER sends an authorization / sync-peer header (a request carrying one is
//          refused `machine_tls_capture_credential_refused`), and a non-LAN origin is refused
//          `machine_tls_capture_not_lan`.
//   The PRE-AUTH route — wrong instanceId → 409, bad body → 400, the 9th request in a minute
//          from one address → 429, and a success body that verifies with the box's member key and
//          carries the box's OWN LAN spki even when the caller claimed a different one.
//
// Tier: unit. Pure crypto plus the real route handler driven with injected collaborators (the
// tests/lan-advertise.test.js idiom). No listener is started, no network is dialled.

// @test-inputs: ../lib/peer-identity.js ../lib/peer-transport.js ../lib/api/machine-pairing.js ../lib/lan-listener.js ../lib/peer-transport/

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const peerIdentity = require('../lib/peer-identity');
const peerTransport = require('../lib/peer-transport');
const pairingApi = require('../lib/api/machine-pairing');
const lanListener = require('../lib/lan-listener');
const identityAccess = require('../lib/instance-identity-access');

const dirs = [];
after(() => {
  for (const dir of dirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a dir already removed */ } }
});

function newDataDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ctm-lan-proof-${tag}-`));
  fs.chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

// A 43-char base64url nonce (32 bytes) and a 64-hex SPKI — the exact wire shapes the route bounds.
const NONCE = crypto.randomBytes(32).toString('base64url');
const SPKI = 'ab'.repeat(32);
const OTHER_SPKI = 'cd'.repeat(32);
const LAN_ORIGIN = `https://${[10, 4, 0, 5].join('.')}:3466`;

// ---------------------------------------------------------------------------------------------
// sign / verify vectors
// ---------------------------------------------------------------------------------------------

test('a proof signed by the box round-trips against its member key', () => {
  const dir = newDataDir('rt');
  const identity = peerIdentity.loadMemberIdentity({ dataDir: dir });
  const proof = peerIdentity.signLanKeyProof({ instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }, { dataDir: dir });
  assert.deepEqual(Object.keys(proof).sort(), ['instanceId', 'nonce', 'signature', 'signedAt', 'spki', 'v']);
  assert.equal(proof.v, 1);
  assert.equal(proof.signedAt, 1000);
  assert.deepEqual(
    peerIdentity.verifyLanKeyProof(proof, { memberKey: identity.memberKey, instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }),
    { ok: true },
  );
});

test('a proof signed by a DIFFERENT member key is lan_key_proof_invalid', () => {
  const signerDir = newDataDir('signer');
  const signer = peerIdentity.loadMemberIdentity({ dataDir: signerDir });
  const other = peerIdentity.loadMemberIdentity({ dataDir: newDataDir('other') });
  assert.notEqual(signer.memberKey, other.memberKey);
  const proof = peerIdentity.signLanKeyProof({ instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }, { dataDir: signerDir });
  assert.deepEqual(
    peerIdentity.verifyLanKeyProof(proof, { memberKey: other.memberKey, instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }),
    { ok: false, code: 'lan_key_proof_invalid' },
  );
});

test('an instanceId / nonce / spki that differs from the expected value is lan_key_proof_mismatch', () => {
  const dir = newDataDir('mismatch');
  const identity = peerIdentity.loadMemberIdentity({ dataDir: dir });
  const proof = peerIdentity.signLanKeyProof({ instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }, { dataDir: dir });
  const expected = { memberKey: identity.memberKey, instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 };
  assert.deepEqual(peerIdentity.verifyLanKeyProof(proof, { ...expected, instanceId: 'box-b' }), { ok: false, code: 'lan_key_proof_mismatch' });
  assert.deepEqual(peerIdentity.verifyLanKeyProof(proof, { ...expected, nonce: 'x'.repeat(43) }), { ok: false, code: 'lan_key_proof_mismatch' });
  assert.deepEqual(peerIdentity.verifyLanKeyProof(proof, { ...expected, spki: OTHER_SPKI }), { ok: false, code: 'lan_key_proof_mismatch' });
});

test('a signedAt older than the 120 s skew window is lan_key_proof_stale', () => {
  const dir = newDataDir('stale');
  const identity = peerIdentity.loadMemberIdentity({ dataDir: dir });
  const proof = peerIdentity.signLanKeyProof({ instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }, { dataDir: dir });
  assert.deepEqual(
    peerIdentity.verifyLanKeyProof(proof, { memberKey: identity.memberKey, instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 + 120_001 }),
    { ok: false, code: 'lan_key_proof_stale' },
  );
  assert.deepEqual(
    peerIdentity.verifyLanKeyProof(proof, { memberKey: identity.memberKey, instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 - 120_001 }),
    { ok: false, code: 'lan_key_proof_stale' },
    'an implausibly future signedAt is stale too',
  );
});

test('no usable member key is lan_key_proof_no_member_key; a malformed proof is lan_key_proof_invalid', () => {
  const dir = newDataDir('nokey');
  const identity = peerIdentity.loadMemberIdentity({ dataDir: dir });
  const proof = peerIdentity.signLanKeyProof({ instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }, { dataDir: dir });
  assert.deepEqual(
    peerIdentity.verifyLanKeyProof(proof, { memberKey: '', instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }),
    { ok: false, code: 'lan_key_proof_no_member_key' },
  );
  assert.deepEqual(
    peerIdentity.verifyLanKeyProof(proof, { memberKey: 'not-a-key', instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }),
    { ok: false, code: 'lan_key_proof_no_member_key' },
  );
  assert.deepEqual(peerIdentity.verifyLanKeyProof(null, { memberKey: identity.memberKey, instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }), { ok: false, code: 'lan_key_proof_invalid' });
  assert.deepEqual(
    peerIdentity.verifyLanKeyProof({ ...proof, signature: `${proof.signature.slice(0, -2)}ZZ` }, { memberKey: identity.memberKey, instanceId: 'box-a', nonce: NONCE, spki: SPKI, now: 1000 }),
    { ok: false, code: 'lan_key_proof_invalid' },
    'a tampered signature is invalid, never stale or mismatch',
  );
});

// ---------------------------------------------------------------------------------------------
// FetchLanKeyProof is capture-only: no credential header, only a private-LAN https origin
// ---------------------------------------------------------------------------------------------

const rejectsWith = (promise, code) => assert.rejects(promise, (error) => {
  assert.equal(error.code, code);
  return true;
}, `rejects ${code}`);

test('fetchLanKeyProof refuses a request that would carry a credential', async () => {
  const base = { instanceId: 'box-a', nonce: NONCE };
  await rejectsWith(
    peerTransport.fetchLanKeyProof(LAN_ORIGIN, { ...base, headers: { authorization: 'Bearer ctmpool1_secret' } }),
    'machine_tls_capture_credential_refused',
  );
  await rejectsWith(
    peerTransport.fetchLanKeyProof(LAN_ORIGIN, { ...base, headers: { 'x-ctm-sync-peer': 'a-peer-identity' } }),
    'machine_tls_capture_credential_refused',
  );
});

test('fetchLanKeyProof refuses a non-LAN (or non-https) origin', async () => {
  const base = { instanceId: 'box-a', nonce: NONCE };
  await rejectsWith(peerTransport.fetchLanKeyProof('https://example.com', base), 'machine_tls_capture_not_lan');
  await rejectsWith(peerTransport.fetchLanKeyProof(`http://${[10, 4, 0, 5].join('.')}:3466`, base), 'machine_tls_capture_not_lan');
  await rejectsWith(peerTransport.fetchLanKeyProof(`https://${[127, 0, 0, 1].join('.')}:3466`, base), 'machine_tls_capture_not_lan');
});

// ---------------------------------------------------------------------------------------------
// The PRE-AUTH route
// ---------------------------------------------------------------------------------------------

/** One non-internal private address for the listener snapshot the route reads. */
const LISTENER = { ip: [10, 4, 0, 5].join('.'), port: 3466, url: LAN_ORIGIN, fingerprint: 'ef'.repeat(32), spki: SPKI };

/** Drive the REAL route handler with every collaborator injected; returns the sent response. */
async function routeOnce(body, { ip = '10.0.0.9', dataDir = null, listeners = [LISTENER], self = 'self' } = {}) {
  const sent = [];
  const previousListeners = lanListener.currentLanListeners;
  const previousIdentity = identityAccess.getInstanceIdentity;
  lanListener.currentLanListeners = () => listeners;
  identityAccess.getInstanceIdentity = () => ({ instanceId: self });
  try {
    pairingApi.configure({
      readJsonRequestBody: async () => body,
      sendJsonResponse: (res, status, payload) => { sent.push({ status, payload }); },
      remoteIp: () => ip,
      dataDir,
    });
    await pairingApi.handleLanKeyProof({}, {});
  } finally {
    lanListener.currentLanListeners = previousListeners;
    identityAccess.getInstanceIdentity = previousIdentity;
  }
  assert.equal(sent.length, 1, 'the proof route answers exactly once');
  return sent[0];
}

test('the route answers 409 lan_key_proof_wrong_instance for another box id', async () => {
  const res = await routeOnce({ instanceId: 'somebody-else', nonce: NONCE, spki: OTHER_SPKI }, { ip: '10.0.0.11' });
  assert.equal(res.status, 409);
  assert.equal(res.payload.code, 'lan_key_proof_wrong_instance');
});

test('the route answers 400 lan_key_proof_bad_request for a malformed body', async () => {
  const bodies = [
    null,
    { instanceId: 'self', nonce: 'short', spki: SPKI },
    { instanceId: 'self', nonce: NONCE, spki: 'NOT_HEX' },
    { instanceId: '', nonce: NONCE, spki: SPKI },
  ];
  let octet = 20;
  for (const body of bodies) {
    octet += 1;
    const res = await routeOnce(body, { ip: `10.0.0.${octet}`, dataDir: newDataDir('bad') });
    assert.equal(res.status, 400, `bad body ${JSON.stringify(body)}`);
    assert.equal(res.payload.code, 'lan_key_proof_bad_request');
  }
});

test('the 9th request in a minute from one address is 429 lan_key_proof_rate_limited', async () => {
  const ip = '10.7.7.7';
  const dir = newDataDir('rate');
  for (let i = 1; i <= 8; i += 1) {
    const res = await routeOnce({ instanceId: 'self', nonce: NONCE, spki: SPKI }, { ip, dataDir: dir });
    assert.equal(res.status, 200, `request ${i} is served`);
  }
  const ninth = await routeOnce({ instanceId: 'self', nonce: NONCE, spki: SPKI }, { ip, dataDir: dir });
  assert.equal(ninth.status, 429);
  assert.equal(ninth.payload.code, 'lan_key_proof_rate_limited');
});

test('a success verifies with the box member key and carries the box OWN spki, not the claim', async () => {
  const dir = newDataDir('success');
  const identity = peerIdentity.loadMemberIdentity({ dataDir: dir });
  // The caller CLAIMS a different spki; the box must answer with its own and sign over ITS own value.
  const res = await routeOnce({ instanceId: 'self', nonce: NONCE, spki: OTHER_SPKI }, { ip: '10.3.3.3', dataDir: dir });
  assert.equal(res.status, 200);
  assert.equal(res.payload.spki, SPKI, 'the box answers with its OWN listener spki, never the caller claim');
  assert.deepEqual(
    peerIdentity.verifyLanKeyProof(res.payload, { memberKey: identity.memberKey, instanceId: 'self', nonce: NONCE, spki: SPKI, now: res.payload.signedAt }),
    { ok: true },
    'the answer verifies against the box member key over the box own spki',
  );
});

test('the route answers 409 lan_key_proof_no_listener when this box serves no LAN listener', async () => {
  const res = await routeOnce({ instanceId: 'self', nonce: NONCE, spki: SPKI }, { ip: '10.5.5.5', dataDir: newDataDir('nolisten'), listeners: [] });
  assert.equal(res.status, 409);
  assert.equal(res.payload.code, 'lan_key_proof_no_listener');
});
