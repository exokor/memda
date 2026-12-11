'use strict';

// The member
// encryption key and the credential envelope, exercised against the REAL module — seal/open round
// trips for 1..5 recipients, a byte-flip tamper case for every payload/wrap/header/signature field
// (asking for the matching refusal code), the "not a recipient" refusal, the atomic 0600/0700 key
// file with a stable reload, and the rewrap path (new recipient opens; the original wraps are
// untouched). Plus the canonical-JSON order independence the header signature depends on.
//
// Tier: UNIT. Pure `node:crypto` (plus one cloned temp DB for the encKey pin cases); the filesystem
// cases use a private temp data dir (nothing is written in-tree). No port is bound, no
// process.env is written, and every key/byte is generated per run — no test key or secret is a
// checked-in literal.
//
// The encKey pin cases at the bottom drive the REAL writers (`db.upsertMachineRow`,
// `db.replaceRosterMachines`) against a cloned temp DB, so the encKey pin rule is exercised where it
// actually runs rather than through a stub.
//
// @test-inputs: ../lib/pool-credential-crypto.js ../lib/peer-identity.js ../lib/pool-enc-self.js ../lib/population-self-record.js ../lib/verified-origin-identity.js ../db/parts/14-record-sync.js ../db.js

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { withClonedDb } = require('./helpers/temp-db');
const cc = require('../lib/pool-credential-crypto');
const peerIdentity = require('../lib/peer-identity');
const recordSync = require('../db/parts/14-record-sync.js');
const db = require(path.join(__dirname, '..', 'db.js'));

// --- fixtures ----------------------------------------------------------------------------------

function spki(keyObject) {
  return keyObject.export({ type: 'spki', format: 'der' }).toString('base64');
}

/** One Ed25519 signing identity (the origin) — its memberKey plus a `signDetached` over it. */
function edIdentity() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return {
    privateKey,
    publicKey,
    memberKey: spki(publicKey),
    signDetached: (text) => crypto.sign(null, Buffer.from(String(text), 'utf8'), privateKey).toString('base64'),
  };
}

/** One X25519 recipient — the encryption identity a wrap is addressed to. */
function recipient(instanceId) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  return { instanceId, privateKey, publicKey, encKey: spki(publicKey) };
}

const asRecipients = (...rs) => rs.map((r) => ({ instanceId: r.instanceId, encKey: r.encKey }));

/** Flip one bit of the first byte of a base64 field, keeping its length. */
function flip(b64) {
  const bytes = Buffer.from(b64, 'base64');
  bytes[0] ^= 0x01;
  return bytes.toString('base64');
}

function sealTo(origin, recipients, overrides = {}) {
  const bundle = overrides.bundle ?? { email: 'a@b.test', tokens: { refresh: 'r' }, n: recipients.length };
  const envelope = cc.seal({
    bundle,
    itemKey: overrides.itemKey ?? 'google:account-1',
    groupId: overrides.groupId ?? 'google',
    rev: overrides.rev ?? 3,
    origin: overrides.origin ?? 'https://origin.example.test',
    recipients,
  }, { signDetached: origin.signDetached });
  return { envelope, bundle };
}

function openOf(envelope, self, origin) {
  return cc.open({ envelope, selfInstanceId: self.instanceId, privateKey: self.privateKey, originMemberKey: origin.memberKey });
}

function openError(envelope, self, origin) {
  try {
    openOf(envelope, self, origin);
    return null;
  } catch (error) {
    return error;
  }
}

// --- seal → open round-trips for 1..5 recipients -----------------------------------------

test('seal → open round-trips for 1..5 recipients', () => {
  const origin = edIdentity();
  const pool = [recipient('a'), recipient('b'), recipient('c'), recipient('d'), recipient('e')];
  for (let n = 1; n <= 5; n += 1) {
    const chosen = pool.slice(0, n);
    const { envelope, bundle } = sealTo(origin, asRecipients(...chosen));
    assert.equal(envelope.v, cc.VERSION);
    assert.equal(Object.keys(envelope.wraps).length, n, `one wrap per recipient (n=${n})`);
    for (const self of chosen) {
      assert.deepEqual(openOf(envelope, self, origin), bundle, `recipient ${self.instanceId} opens the bundle`);
    }
  }
});

test('a seal with no recipients still seals a payload, and open refuses everyone', () => {
  const origin = edIdentity();
  const { envelope } = sealTo(origin, []);
  assert.deepEqual(envelope.wraps, {});
  assert.equal(openError(envelope, recipient('x'), origin).code, 'no_wrap_for_self');
});

// --- any tampered byte → the matching code -----------------------------------------------

test('a flipped payload/wrap/header/signature byte throws the matching named code', () => {
  const origin = edIdentity();
  const self = recipient('self');
  const { envelope } = sealTo(origin, asRecipients(self));
  const base = {
    ...envelope,
    payload: { ...envelope.payload },
    wraps: { self: { ...envelope.wraps.self } },
  };

  // payload: the ciphertext digest is in the signed header ⇒ payload_mismatch; the nonce is not.
  assert.equal(openError({ ...base, payload: { ...base.payload, ct: flip(base.payload.ct) } }, self, origin).code, 'payload_mismatch');
  assert.equal(openError({ ...base, payload: { ...base.payload, nonce: flip(base.payload.nonce) } }, self, origin).code, 'decrypt_failed');

  // header fields ⇒ bad_signature (v is the version gate, checked first).
  assert.equal(openError({ ...base, v: cc.VERSION + 1 }, self, origin).code, 'version_unsupported');
  for (const field of ['itemKey', 'groupId', 'origin']) {
    const tampered = { ...base, [field]: `${base[field]}-x` };
    assert.equal(openError(tampered, self, origin).code, 'bad_signature', `header.${field}`);
  }
  assert.equal(openError({ ...base, rev: base.rev + 1 }, self, origin).code, 'bad_signature', 'header.rev');
  assert.equal(openError({ ...base, payloadSha256: flip(base.payloadSha256) }, self, origin).code, 'bad_signature', 'header.payloadSha256');
  assert.equal(openError({ ...base, sig: flip(base.sig) }, self, origin).code, 'bad_signature', 'signature');

  // each wrap field ⇒ decrypt_failed.
  for (const field of ['epk', 'nonce', 'ct']) {
    const tampered = { ...base, wraps: { self: { ...base.wraps.self, [field]: flip(base.wraps.self[field]) } } };
    assert.equal(openError(tampered, self, origin).code, 'decrypt_failed', `wrap.${field}`);
  }
});

test('a wrap whose epk is not a 44-byte X25519 SPKI is decrypt_failed, never a raw throw', () => {
  const origin = edIdentity();
  const self = recipient('self');
  const { envelope } = sealTo(origin, asRecipients(self));
  const tampered = { ...envelope, wraps: { self: { ...envelope.wraps.self, epk: Buffer.alloc(7).toString('base64') } } };
  assert.equal(openError(tampered, self, origin).code, 'decrypt_failed');
});

test('a missing payload is payload_mismatch and a missing wraps object is no_wrap_for_self', () => {
  const origin = edIdentity();
  const self = recipient('self');
  const { envelope } = sealTo(origin, asRecipients(self));
  assert.equal(openError({ ...envelope, payload: {} }, self, origin).code, 'payload_mismatch');
  const noWraps = { ...envelope };
  delete noWraps.wraps;
  assert.equal(openError(noWraps, self, origin).code, 'no_wrap_for_self');
});

// --- a non-recipient is refused ----------------------------------------------------------

test('a recipient not in wraps gets no_wrap_for_self (even with the origin key present)', () => {
  const origin = edIdentity();
  const alice = recipient('alice');
  const bob = recipient('bob');
  const { envelope } = sealTo(origin, asRecipients(alice));
  const error = openError(envelope, bob, origin);
  assert.equal(error.code, 'no_wrap_for_self');
});

test('no origin member key is origin_unknown, checked before the wrap is even looked at', () => {
  const origin = edIdentity();
  const alice = recipient('alice');
  const { envelope } = sealTo(origin, asRecipients(alice));
  const error = openError(envelope, alice, { memberKey: '' });
  assert.equal(error.code, 'origin_unknown');
});

// --- the key file, and a stable reload ---------------------------------------------------

test('the encKey file is 0600 in a 0700 dir and the key is stable across a reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-enckey-'));
  try {
    const first = cc.loadEncIdentity({ dataDir: dir });
    assert.ok(first && first.encKey, 'an identity is minted on first use');
    const keyPath = path.join(dir, 'peer-identity', 'member-x25519.pem');
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600, 'the key file is 0600');
    assert.equal(fs.statSync(path.dirname(keyPath)).mode & 0o777, 0o700, 'its directory is 0700');
    assert.equal(first.privateKey.asymmetricKeyType, 'x25519');
    const pem = fs.readFileSync(keyPath, 'utf8');

    // A RELOAD is a fresh module instance reading the same file: the key must not be re-minted.
    const resolved = require.resolve('../lib/pool-credential-crypto');
    const saved = require.cache[resolved];
    delete require.cache[resolved];
    try {
      const reloaded = require('../lib/pool-credential-crypto').loadEncIdentity({ dataDir: dir });
      assert.equal(reloaded.encKey, first.encKey, 'the same encKey comes back after a reload');
    } finally {
      if (saved) require.cache[resolved] = saved; else delete require.cache[resolved];
    }
    assert.equal(fs.readFileSync(keyPath, 'utf8'), pem, 'the stored PEM is byte-for-byte unchanged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unparseable key file is re-minted, and an unusable data dir answers null (never throws)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-enckey-bad-'));
  try {
    const keyDir = path.join(dir, 'peer-identity');
    fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(keyDir, 'member-x25519.pem'), 'this is not a key', { mode: 0o600 });
    const minted = cc.loadEncIdentity({ dataDir: dir });
    assert.ok(minted && minted.encKey, 'a damaged file is replaced, not surfaced');
    assert.match(fs.readFileSync(path.join(keyDir, 'member-x25519.pem'), 'utf8'), /PRIVATE KEY/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // A dataDir that cannot be created (a FILE in the way) must answer null, never throw.
  const filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-enckey-file-')), 'not-a-dir');
  try {
    fs.writeFileSync(filePath, 'x');
    assert.equal(cc.loadEncIdentity({ dataDir: filePath }), null);
  } finally {
    fs.rmSync(path.dirname(filePath), { recursive: true, force: true });
  }
});

// --- the encKey binding ------------------------------------------------------------------

test('signEncKey/verifyEncKey bind to instanceId and memberKey', () => {
  const member = edIdentity();
  const other = edIdentity();
  const enc = recipient('ctm-a');
  assert.equal(cc.encKeyBinding({ instanceId: 'ctm-a', encKey: enc.encKey }), `ctm-pool-enckey-v1\nctm-a\n${enc.encKey}`);
  const sig = cc.signEncKey({ instanceId: 'ctm-a', encKey: enc.encKey }, { signDetached: member.signDetached });
  assert.equal(cc.verifyEncKey({ instanceId: 'ctm-a', encKey: enc.encKey, encKeySig: sig, memberKey: member.memberKey }), true);
  assert.equal(cc.verifyEncKey({ instanceId: 'ctm-b', encKey: enc.encKey, encKeySig: sig, memberKey: member.memberKey }), false, 'a different instanceId breaks the binding');
  assert.equal(cc.verifyEncKey({ instanceId: 'ctm-a', encKey: enc.encKey, encKeySig: sig, memberKey: other.memberKey }), false, 'another memberKey does not verify');
  assert.equal(cc.verifyEncKey({ instanceId: 'ctm-a', encKey: enc.encKey, encKeySig: sig, memberKey: '' }), false, 'no pinned key ⇒ no verify');
  assert.equal(cc.verifyEncKey({}), false, 'empty input never throws');
});

test('a signature made by peer-identity.signDetached verifies with the module\'s inlined crypto verifier', () => {
  // The module no longer requires ./peer-identity (that edge was the require cycle); it verifies with
  // node:crypto directly. This proves the two encodings agree — a signature the real signer produces
  // verifies, and a non-Ed25519 "key" does not.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-enckey-sign-'));
  try {
    const enc = recipient('ctm-ix');
    const binding = cc.encKeyBinding({ instanceId: 'ctm-ix', encKey: enc.encKey });
    const sig = peerIdentity.signDetached(binding, { dataDir: dir });
    assert.ok(sig, 'the machine produced a signature');
    const memberKey = spki(crypto.createPublicKey(crypto.createPrivateKey(fs.readFileSync(peerIdentity.memberIdentityPath(dir)))));
    assert.equal(cc.verifyEncKey({ instanceId: 'ctm-ix', encKey: enc.encKey, encKeySig: sig, memberKey }), true, 'the inlined verifier accepts the signer\'s signature');
    assert.equal(cc.verifyEncKey({ instanceId: 'ctm-ix', encKey: enc.encKey, encKeySig: sig, memberKey: recipient('x').encKey }), false, 'a non-Ed25519 pinned key never verifies');
    assert.equal(cc.verifyEncKey({ instanceId: 'ctm-ix', encKey: enc.encKey, encKeySig: 'AA==', memberKey }), false, 'a bogus signature never verifies');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('signEncKey and seal REQUIRE an injected signDetached (TypeError otherwise)', () => {
  const origin = edIdentity();
  const enc = recipient('ctm-req');
  assert.throws(() => cc.signEncKey({ instanceId: 'ctm-req', encKey: enc.encKey }), TypeError, 'no signer ⇒ TypeError');
  assert.throws(() => cc.signEncKey({ instanceId: 'ctm-req', encKey: enc.encKey }, {}), TypeError, 'an empty opts ⇒ TypeError');
  assert.throws(() => cc.signEncKey({ instanceId: 'ctm-req', encKey: enc.encKey }, { signDetached: 'nope' }), TypeError, 'a non-function signer ⇒ TypeError');
  assert.throws(() => cc.seal({ bundle: {}, itemKey: 'k', groupId: 'g', rev: 1, origin: 'o', recipients: [asRecipients(enc)[0]] }), TypeError, 'seal with no signer ⇒ TypeError');
  // A signer that throws is NOT an error the caller sees — it yields no signature (never a throw).
  assert.equal(cc.signEncKey({ instanceId: 'ctm-req', encKey: enc.encKey }, { signDetached: () => { throw new Error('nope'); } }), '');
  void origin;
});

// --- rewrap ------------------------------------------------------------------------------

test('rewrap opens the payload for a NEW recipient and leaves the original wraps byte-identical', () => {
  const origin = edIdentity();
  const holder = recipient('holder');
  const late = recipient('late');
  const { envelope, bundle } = sealTo(origin, asRecipients(holder));
  const before = JSON.stringify(envelope.wraps);

  const added = cc.rewrap({
    envelope,
    plaintextBundle: bundle,
    recipients: asRecipients(late),
    selfInstanceId: holder.instanceId,
    privateKey: holder.privateKey,
    originMemberKey: origin.memberKey,
  });
  assert.deepEqual(Object.keys(added), ['late'], 'only the new recipient is wrapped');

  const merged = { ...envelope, wraps: { ...envelope.wraps, ...added } };
  assert.deepEqual(openOf(merged, late, origin), bundle, 'the new recipient opens the same bundle');
  assert.deepEqual(openOf(merged, holder, origin), bundle, 'the original recipient still opens it');
  assert.equal(JSON.stringify(envelope.wraps), before, 'the original wraps are untouched');
});

test('rewrap refuses a plaintext that does not match the sealed payload', () => {
  const origin = edIdentity();
  const holder = recipient('holder');
  const late = recipient('late');
  const { envelope } = sealTo(origin, asRecipients(holder));
  const error = (() => {
    try {
      cc.rewrap({
        envelope,
        plaintextBundle: { not: 'the bundle' },
        recipients: asRecipients(late),
        selfInstanceId: holder.instanceId,
        privateKey: holder.privateKey,
        originMemberKey: origin.memberKey,
      });
      return null;
    } catch (err) {
      return err;
    }
  })();
  assert.equal(error.code, 'payload_mismatch');
});

test('rewrap by a non-recipient is no_wrap_for_self', () => {
  const origin = edIdentity();
  const holder = recipient('holder');
  const stranger = recipient('stranger');
  const { envelope, bundle } = sealTo(origin, asRecipients(holder));
  const error = (() => {
    try {
      cc.rewrap({
        envelope,
        plaintextBundle: bundle,
        recipients: asRecipients(stranger),
        selfInstanceId: stranger.instanceId,
        privateKey: stranger.privateKey,
        originMemberKey: origin.memberKey,
      });
      return null;
    } catch (err) {
      return err;
    }
  })();
  assert.equal(error.code, 'no_wrap_for_self');
});

// --- canonicalJSON ------------------------------------------------------------------------------

test('canonicalJSON sorts keys recursively, emits no whitespace, and is order-independent', () => {
  const a = { b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } };
  const b = { a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 };
  assert.equal(cc.canonicalJSON(a), '{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}');
  assert.equal(cc.canonicalJSON(a), cc.canonicalJSON(b));
  assert.equal(cc.canonicalJSON({ x: 'a\nb' }), '{"x":"a\\nb"}');
});

test('canonicalJSON refuses undefined (as a value or an array slot) and non-finite numbers', () => {
  assert.throws(() => cc.canonicalJSON({ a: undefined }), /undefined/);
  assert.throws(() => cc.canonicalJSON([undefined]), /undefined/);
  assert.throws(() => cc.canonicalJSON({ a: NaN }), /non-finite/);
  assert.throws(() => cc.canonicalJSON({ a: Infinity }), /non-finite/);
  assert.throws(() => cc.canonicalJSON(() => {}), /unsupported/);
  assert.equal(cc.canonicalJSON(null), 'null');
  assert.equal(cc.canonicalJSON(true), 'true');
});

// --- the encKey pin rule (record-sync writers) -------------------------------------------
//
// The hub pins an `encKey` only when `encKeySig` verifies against the row's pinned
// memberKey, keeps the stored one otherwise, and replaces a stored one with a DIFFERENT valid key only
// through `{ peerSource: 'manifest' }` (the rule the memberKey already follows).

const PEER_URL = 'http://peer.example.test:3556';
const encKeySigFor = (who, instanceId, encKey) => cc.signEncKey({ instanceId, encKey }, { signDetached: who.signDetached });
const peerJson = (instanceId) => {
  const row = db.getDomainDb('core').prepare('SELECT peer_json FROM machines WHERE instance_id = ?').get(instanceId);
  return row ? row.peer_json : null;
};

test('an encKey whose signature does not verify is never pinned, and peer_json is unchanged', async () => {
  await withClonedDb(async () => {
    const peer = edIdentity();
    const attacker = edIdentity();
    const enc = recipient('ctm-peer-1');

    db.upsertMachineRow({ instanceId: 'ctm-peer-1', url: PEER_URL, peer: { memberKey: peer.memberKey, relayOrigins: [] } });
    const before = peerJson('ctm-peer-1');
    assert.equal(JSON.parse(before).encKey, undefined);

    // signed by the WRONG member key
    db.upsertMachineRow({
      instanceId: 'ctm-peer-1', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: enc.encKey, encKeySig: encKeySigFor(attacker, 'ctm-peer-1', enc.encKey) },
    });
    assert.equal(peerJson('ctm-peer-1'), before, 'a bad-signature encKey leaves the stored row untouched');

    // bound to a DIFFERENT instanceId
    db.upsertMachineRow({
      instanceId: 'ctm-peer-1', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: enc.encKey, encKeySig: encKeySigFor(peer, 'ctm-other', enc.encKey) },
    });
    assert.equal(peerJson('ctm-peer-1'), before, 'a mis-bound signature is not pinned either');

    // a correctly-signed pair IS pinned
    db.upsertMachineRow({
      instanceId: 'ctm-peer-1', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: enc.encKey, encKeySig: encKeySigFor(peer, 'ctm-peer-1', enc.encKey) },
    });
    const pinned = JSON.parse(peerJson('ctm-peer-1'));
    assert.equal(pinned.encKey, enc.encKey);
    assert.equal(typeof pinned.encKeySig, 'string');
  });
});

test('a bad-signature encKey does not displace an already pinned one', async () => {
  await withClonedDb(async () => {
    const peer = edIdentity();
    const attacker = edIdentity();
    const first = recipient('ctm-peer-2');
    const second = recipient('ctm-peer-2');

    db.upsertMachineRow({
      instanceId: 'ctm-peer-2', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: first.encKey, encKeySig: encKeySigFor(peer, 'ctm-peer-2', first.encKey) },
    });
    const pinned = peerJson('ctm-peer-2');
    db.upsertMachineRow({
      instanceId: 'ctm-peer-2', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: second.encKey, encKeySig: encKeySigFor(attacker, 'ctm-peer-2', second.encKey) },
    });
    assert.equal(peerJson('ctm-peer-2'), pinned, 'the stored pin survives a bad-signature replacement');
  });
});

test('a different VALID encKey replaces the pin only through the manifest, and counts a conflict', async () => {
  await withClonedDb(async () => {
    const peer = edIdentity();
    const first = recipient('ctm-peer-3');
    const second = recipient('ctm-peer-3');
    db.upsertMachineRow({
      instanceId: 'ctm-peer-3', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: first.encKey, encKeySig: encKeySigFor(peer, 'ctm-peer-3', first.encKey) },
    });
    const before = recordSync.peerKeyConflictCount();

    db.upsertMachineRow({
      instanceId: 'ctm-peer-3', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: second.encKey, encKeySig: encKeySigFor(peer, 'ctm-peer-3', second.encKey) },
    });
    assert.equal(JSON.parse(peerJson('ctm-peer-3')).encKey, first.encKey, 'a different encKey is not accepted without the manifest');
    assert.equal(recordSync.peerKeyConflictCount(), before + 1);

    db.upsertMachineRow({
      instanceId: 'ctm-peer-3', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: second.encKey, encKeySig: encKeySigFor(peer, 'ctm-peer-3', second.encKey) },
    }, { peerSource: 'manifest' });
    assert.equal(JSON.parse(peerJson('ctm-peer-3')).encKey, second.encKey, "the member's own manifest re-pins the encKey");
    assert.equal(recordSync.peerKeyConflictCount(), before + 1, 'a manifest write is never a conflict');
  });
});

test('a roster push pins a valid encKey, keeps a stored one when absent, and drops an unverifiable one', async () => {
  await withClonedDb(async () => {
    const peer = edIdentity();
    const attacker = edIdentity();
    const enc = recipient('ctm-peer-4');

    db.replaceRosterMachines({
      selfInstanceId: 'ctm-self', removable: [],
      members: [{ instanceId: 'ctm-peer-4', urls: [PEER_URL], peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: enc.encKey, encKeySig: encKeySigFor(peer, 'ctm-peer-4', enc.encKey) } }],
    });
    assert.equal(JSON.parse(peerJson('ctm-peer-4')).encKey, enc.encKey);

    db.replaceRosterMachines({
      selfInstanceId: 'ctm-self', removable: [],
      members: [{ instanceId: 'ctm-peer-4', urls: [PEER_URL], peer: { memberKey: peer.memberKey, relayOrigins: [] } }],
    });
    assert.equal(JSON.parse(peerJson('ctm-peer-4')).encKey, enc.encKey, 'an absent encKey keeps the stored one');

    const other = recipient('ctm-peer-4');
    db.replaceRosterMachines({
      selfInstanceId: 'ctm-self', removable: [],
      members: [{ instanceId: 'ctm-peer-4', urls: [PEER_URL], peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: other.encKey, encKeySig: encKeySigFor(attacker, 'ctm-peer-4', other.encKey) } }],
    });
    assert.equal(JSON.parse(peerJson('ctm-peer-4')).encKey, enc.encKey, 'an unverifiable push does not displace the stored pin');
  });
});

test('a structurally malformed encKey/encKeySig pair is dropped, never half-stored', async () => {
  await withClonedDb(async () => {
    const peer = edIdentity();
    db.upsertMachineRow({
      instanceId: 'ctm-peer-5', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: 'not base64 !!', encKeySig: 'also !!' },
    });
    const stored = JSON.parse(peerJson('ctm-peer-5'));
    assert.equal(stored.encKey, undefined);
    assert.equal('encKeySig' in stored, false, 'neither half of a malformed pair is stored');

    db.upsertMachineRow({
      instanceId: 'ctm-peer-6', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: recipient('ctm-peer-6').encKey },
    });
    assert.equal('encKey' in JSON.parse(peerJson('ctm-peer-6')), false, 'an encKey with no signature is not a pair');
  });
});

test('a memberKey re-pin through the manifest carries the manifest-signed encKey with it', async () => {
  await withClonedDb(async () => {
    const oldMember = edIdentity();
    const newMember = edIdentity();
    const oldEnc = recipient('ctm-peer-7');
    const newEnc = recipient('ctm-peer-7');

    db.upsertMachineRow({
      instanceId: 'ctm-peer-7', url: PEER_URL,
      peer: { memberKey: oldMember.memberKey, relayOrigins: [], encKey: oldEnc.encKey, encKeySig: encKeySigFor(oldMember, 'ctm-peer-7', oldEnc.encKey) },
    });
    db.upsertMachineRow({
      instanceId: 'ctm-peer-7', url: PEER_URL,
      peer: { memberKey: newMember.memberKey, relayOrigins: [], encKey: newEnc.encKey, encKeySig: encKeySigFor(newMember, 'ctm-peer-7', newEnc.encKey) },
    }, { peerSource: 'manifest' });

    const stored = JSON.parse(peerJson('ctm-peer-7'));
    assert.equal(stored.memberKey, newMember.memberKey);
    assert.equal(stored.encKey, newEnc.encKey, 'the new memberKey and its own encKey pin together');
    assert.equal(
      cc.verifyEncKey({ instanceId: 'ctm-peer-7', encKey: stored.encKey, encKeySig: stored.encKeySig, memberKey: stored.memberKey }),
      true,
      'the stored pair verifies against the stored memberKey',
    );
  });
});

test('a manifest memberKey re-pin that carries NO encKey drops the stale stored pair', async () => {
  await withClonedDb(async () => {
    const oldMember = edIdentity();
    const newMember = edIdentity();
    const oldEnc = recipient('ctm-peer-8');

    db.upsertMachineRow({
      instanceId: 'ctm-peer-8', url: PEER_URL,
      peer: { memberKey: oldMember.memberKey, relayOrigins: [], encKey: oldEnc.encKey, encKeySig: encKeySigFor(oldMember, 'ctm-peer-8', oldEnc.encKey) },
    });
    assert.equal(JSON.parse(peerJson('ctm-peer-8')).encKey, oldEnc.encKey, 'the pair is pinned first');

    db.upsertMachineRow({
      instanceId: 'ctm-peer-8', url: PEER_URL,
      peer: { memberKey: newMember.memberKey, relayOrigins: [] },
    }, { peerSource: 'manifest' });

    const stored = JSON.parse(peerJson('ctm-peer-8'));
    assert.equal(stored.memberKey, newMember.memberKey, 'the manifest re-pinned the memberKey');
    assert.equal('encKey' in stored, false, 'the old encKey, signed by the retired memberKey, is dropped');
    assert.equal('encKeySig' in stored, false, 'and its signature goes with it');
  });
});

test('a non-manifest memberKey change never even reaches the encKey rule (the row is left alone)', async () => {
  await withClonedDb(async () => {
    const oldMember = edIdentity();
    const newMember = edIdentity();
    const oldEnc = recipient('ctm-peer-9');
    db.upsertMachineRow({
      instanceId: 'ctm-peer-9', url: PEER_URL,
      peer: { memberKey: oldMember.memberKey, relayOrigins: [], encKey: oldEnc.encKey, encKeySig: encKeySigFor(oldMember, 'ctm-peer-9', oldEnc.encKey) },
    });
    const pinned = peerJson('ctm-peer-9');
    db.upsertMachineRow({
      instanceId: 'ctm-peer-9', url: PEER_URL,
      peer: { memberKey: newMember.memberKey, relayOrigins: [] },
    });
    assert.equal(peerJson('ctm-peer-9'), pinned, 'a non-manifest re-pin keeps the stored row byte-for-byte');
  });
});

test('the encKey pair survives a real listMachineRows() read (the 08 reader)', async () => {
  await withClonedDb(async () => {
    const peer = edIdentity();
    const enc = recipient('ctm-peer-10');
    const sig = encKeySigFor(peer, 'ctm-peer-10', enc.encKey);
    db.upsertMachineRow({
      instanceId: 'ctm-peer-10', url: PEER_URL,
      peer: { memberKey: peer.memberKey, relayOrigins: [], encKey: enc.encKey, encKeySig: sig },
    }, { peerSource: 'manifest' });

    const row = db.listMachineRows().find((r) => r.instanceId === 'ctm-peer-10');
    assert.deepEqual(row.peer, { memberKey: peer.memberKey, relayOrigins: [], encKey: enc.encKey, encKeySig: sig },
      'db/parts/08-migrate-to-2.js _machinePeer keeps the stored pair');
    assert.equal(cc.verifyEncKey({ instanceId: 'ctm-peer-10', ...row.peer }), true, 'the read-back pair still verifies');
  });
});

// --- propagation: the pure peer-block rebuilders -----------------------------------------
//
// Every reader that rebuilds a peer block field-by-field must carry the encKey pair
// both-or-nothing and never change memberKey/relayOrigins, so the hub learns the key the manifest
// published. These two readers are pure (no db, no env), so they are exercised directly.

test('population-self-record.normalizePeerBlock carries the pair both-or-nothing', () => {
  const selfRecord = require('../lib/population-self-record');
  const peer = edIdentity();
  const enc = recipient('ctm-peer-nsr');
  const sig = encKeySigFor(peer, 'ctm-peer-nsr', enc.encKey);
  const origin = 'https://relay.example.test';

  assert.deepEqual(
    selfRecord.normalizePeerBlock({ memberKey: peer.memberKey, relayOrigins: [origin], encKey: enc.encKey, encKeySig: sig }),
    { memberKey: peer.memberKey, relayOrigins: [origin], encKey: enc.encKey, encKeySig: sig },
    'a full pair rides the rebuilt block',
  );
  assert.deepEqual(
    selfRecord.normalizePeerBlock({ memberKey: peer.memberKey, relayOrigins: [], encKey: enc.encKey }),
    { memberKey: peer.memberKey, relayOrigins: [] },
    'an encKey with no signature is never half-stored',
  );
  assert.deepEqual(
    selfRecord.normalizePeerBlock({ memberKey: peer.memberKey, relayOrigins: [origin] }),
    { memberKey: peer.memberKey, relayOrigins: [origin] },
    'a block without the pair keeps its exact old shape',
  );
});

test('verified-origin-identity carries the proven manifest pair into the row it writes', async () => {
  const vo = require('../lib/verified-origin-identity');
  const peer = edIdentity();
  const enc = recipient('ctm-peer-vo');
  const origin = 'https://relay.example.test';
  const peerBlock = {
    memberKey: peer.memberKey,
    relayOrigins: [origin],
    encKey: enc.encKey,
    encKeySig: encKeySigFor(peer, 'ctm-peer-vo', enc.encKey),
  };

  vo._resetForTests();
  const writes = [];
  const result = await vo.learnIdentityFromVerifiedOrigin('ctm-peer-vo', [origin], {
    verifyOriginIdentity: async () => ({ ok: true, code: 'ok', peer: peerBlock }),
    upsertMachineRow: async (row, opts) => { writes.push({ row, opts }); },
    rowFor: () => ({ instanceId: 'ctm-peer-vo', url: PEER_URL, urls: [PEER_URL] }),
  });
  assert.equal(result.ok, true);
  assert.equal(writes.length, 1, 'the proof stored exactly one row');
  assert.deepEqual(writes[0].row.peer, peerBlock, 'the proven pair travels to the store, field for field');
  assert.equal(writes[0].opts.peerSource, 'manifest', 'written as the member speaking for itself');

  // A proven manifest that carries no encKey writes the old two-field block exactly.
  vo._resetForTests();
  writes.length = 0;
  await vo.learnIdentityFromVerifiedOrigin('ctm-peer-vo2', [origin], {
    verifyOriginIdentity: async () => ({ ok: true, code: 'ok', peer: { memberKey: peer.memberKey, relayOrigins: [] } }),
    upsertMachineRow: async (row, opts) => { writes.push({ row, opts }); },
    rowFor: () => ({ instanceId: 'ctm-peer-vo2', url: PEER_URL, urls: [PEER_URL] }),
  });
  assert.deepEqual(writes[0].row.peer, { memberKey: peer.memberKey, relayOrigins: [] }, 'no pair ⇒ the exact old block');
});

test('the manifest and the roster self block both advertise this machine\'s encKey pair', async () => {
  const { buildInstanceManifest } = require('../lib/instance-manifest');
  const machinePoolApi = require('../lib/api/machine-pool');
  const identityAccess = require('../lib/instance-identity-access');
  const prevDir = process.env.CTM_DATA_DIR;
  const prevIdentity = identityAccess.getInstanceIdentity;
  // A private data dir: the enc identity is minted here, never in-tree, and the env is
  // restored in `finally` so no later case inherits it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-enckey-advert-'));
  process.env.CTM_DATA_DIR = dir;
  peerIdentity._resetForTests();
  identityAccess.getInstanceIdentity = () => ({ instanceId: 'self-enc' });
  try {
    // The manifest is how the hub learns the key: it publishes this machine's pair…
    const manifest = buildInstanceManifest({});
    const { encKey, encKeySig } = manifest.peer;
    assert.equal(typeof encKey, 'string');
    assert.ok(encKey.length > 0, 'the manifest publishes this machine’s encKey');
    assert.equal(
      cc.verifyEncKey({ instanceId: 'self-enc', encKey, encKeySig, memberKey: manifest.peer.memberKey }),
      true,
      'the published encKeySig verifies against the same memberKey the block publishes',
    );

    // …and the roster self block advertises the SAME pair, because both read the ONE shared helper.
    machinePoolApi.configure({
      db: { listMachineRows: () => [] },
      pool: { isMember: () => false, members: () => [] },
      listeners: () => [],
      publicOrigin: () => '',
    });
    const self = machinePoolApi.rosterMembers().find((member) => member.instanceId === 'self-enc');
    assert.deepEqual(self.peer, manifest.peer, 'the roster self block carries the manifest’s exact peer block');
  } finally {
    identityAccess.getInstanceIdentity = prevIdentity;
    peerIdentity._resetForTests();
    if (prevDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = prevDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
