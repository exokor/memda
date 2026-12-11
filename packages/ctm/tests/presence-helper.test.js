'use strict';

// Unit coverage for lib/presence-helper.js.
//
// buildPresencePayload exact bytes + verifyPresenceSignature round-trip with a Node-generated
//        P-256 key; a 1-byte payload change / a foreign key / a non-P-256 key all verify false.
// ensureHelper rebuilds ONLY on a source-hash change (two calls -> one swiftc invocation with
//        an injected execFile).
// The anti-goal scan: no environment variable may point CTM at another helper binary.
//
// The REAL helper runs only in tests-integration/presence-helper-macos.test.js (darwin only, --no-ui).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const presence = require('../lib/presence-helper');

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function nodeP256() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  return { privateKey, publicKey, spki };
}

function signWith(privateKey, payload) {
  return crypto.createSign('SHA256').update(payload).sign({ key: privateKey, dsaEncoding: 'der' }).toString('base64');
}

test('buildPresencePayload joins its fields with newlines in order', () => {
  const row = { id: 'dpair_1', code: '123-456', paired_via_instance_id: 'inst-A', created_at: 111, expires_at: 222 };
  assert.equal(
    presence.buildPresencePayload(row, 'coord-B'),
    'ctm-desktop-pairing-approve/v1\ndpair_1\n123-456\ninst-A\ncoord-B\n111\n222',
  );
  // A missing field is the empty string, never "undefined".
  assert.equal(
    presence.buildPresencePayload({ id: 'x', code: '000-000' }, 'c'),
    'ctm-desktop-pairing-approve/v1\nx\n000-000\n\nc\n\n',
  );
});

test('a Node P-256 signature round-trips; a 1-byte payload change, a foreign key and a non-P-256 key all fail', () => {
  const a = nodeP256();
  const payload = presence.buildPresencePayload({ id: 'dpair_1', code: '111-222', paired_via_instance_id: 'i', created_at: 1, expires_at: 2 }, 'c');
  const sig = signWith(a.privateKey, payload);
  assert.equal(presence.verifyPresenceSignature({ publicKeySpkiB64: a.spki, payload, signatureB64: sig }), true);

  // 1-byte payload change.
  const mutated = payload.slice(0, -1) + (payload.endsWith('a') ? 'b' : 'a');
  assert.equal(presence.verifyPresenceSignature({ publicKeySpkiB64: a.spki, payload: mutated, signatureB64: sig }), false);

  // Foreign P-256 key.
  const b = nodeP256();
  assert.equal(presence.verifyPresenceSignature({ publicKeySpkiB64: b.spki, payload, signatureB64: sig }), false);

  // Non-P-256 (secp384r1) key: refused by the namedCurve pin.
  const p384 = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  const spki384 = p384.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert.equal(presence.verifyPresenceSignature({ publicKeySpkiB64: spki384, payload, signatureB64: sig }), false);

  // Garbage never throws.
  assert.equal(presence.verifyPresenceSignature({ publicKeySpkiB64: 'not-base64!!', payload, signatureB64: sig }), false);
  assert.equal(presence.verifyPresenceSignature({}), false);
});

test('key_id is the first 32 hex chars of sha256(SPKI DER)', () => {
  const a = nodeP256();
  const der = Buffer.from(a.spki, 'base64');
  const expected = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32);
  assert.equal(presence.presenceKeyIdFromSpki(a.spki), expected);
  assert.equal(presence.presenceKeyIdFromSpki(''), '');
});

test('ensureHelper rebuilds only on a source-hash change (one swiftc call on the second run)', async () => {
  // ensureHelper gates on process.platform BEFORE it ever looks at the injected execFile/swiftc, so this
  // build-path/caching case must pin darwin (the sibling not_darwin case below pins linux). The helper is
  // never really compiled here — execFile is the test's own double — so pinning the platform is the only
  // host-independent way to exercise the rebuild logic on a non-macOS runner.
  const origPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    presence._resetForTests();
    const bundlesDir = tmpdir('presence-bundles-');
    // ensureHelper gates on fs.existsSync(swiftc) (lib/presence-helper.js) before it ever calls the
    // injected execFile, and there is no /usr/bin/swiftc on a non-macOS runner — so the test hands it a
    // real (empty) file on THIS host. The build itself is still the test's own execFile double.
    const swiftc = path.join(tmpdir('presence-swiftc-'), 'swiftc');
    fs.writeFileSync(swiftc, '');
    const calls = [];
    const execFile = async (file, args) => {
      calls.push({ file, args });
      if (file === swiftc) {
        const out = args[args.indexOf('-o') + 1];
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }
      return { code: 0, stdout: '', stderr: '', error: null, timedOut: false };
    };

    const first = await presence.ensureHelper({ bundlesDir, execFile, swiftc });
    const swiftcCalls1 = calls.filter((c) => c.file === swiftc).length;
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.ok(fs.existsSync(first.path), 'the built exec exists');
    assert.ok(fs.existsSync(path.join(first.path, '..', '..', 'source.sha256')), 'stamp written');

    const second = await presence.ensureHelper({ bundlesDir, execFile, swiftc });
    assert.equal(second.ok, true);
    const swiftcCalls2 = calls.filter((c) => c.file === swiftc).length;
    assert.equal(swiftcCalls1, 1, 'first build ran swiftc once');
    assert.equal(swiftcCalls2, 1, 'second call reused the stamped build (no second swiftc)');
    assert.equal(first.path, second.path);
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    presence._resetForTests();
  }
});

test('ensureHelper answers not_darwin off macOS and swiftc_missing when swiftc is absent', async () => {
  presence._resetForTests();
  const origPlatform = process.platform;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const r = await presence.ensureHelper({ bundlesDir: tmpdir('pb-'), execFile: async () => ({ code: 0, stdout: '', stderr: '' }) });
    assert.deepEqual(r, { ok: false, code: 'not_darwin' });
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    presence._resetForTests();
  }

  // swiftc_missing is only reachable once the platform gate passes, so pin darwin here too (a
  // non-darwin host would answer not_darwin again and mask the branch under test).
  const origPlatform2 = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    const bundlesDir = tmpdir('pb2-');
    const r2 = await presence.ensureHelper({ bundlesDir, execFile: async () => ({ code: 0, stdout: '', stderr: '' }), swiftc: path.join(bundlesDir, 'nope', 'swiftc') });
    assert.deepEqual(r2, { ok: false, code: 'swiftc_missing' });
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform2, configurable: true });
    presence._resetForTests();
  }
});

test('presenceEnabled is platform-gated and "0" turns it off; push flag likewise', () => {
  assert.equal(presence.presenceEnabled({ CTM_DESKTOP_PRESENCE: '0' }), false);
  assert.equal(presence.pairingPushEnabled({ CTM_DESKTOP_PAIRING_PUSH: '0' }), false);
  // The whole falsy set is OFF, not just '0' — these two readers MUST agree with
  // lib/env-flags.js#boolFlag (the one parser) rather than carry a second `!== '0'` reading.
  for (const token of ['false', 'FALSE', 'no', 'off', ' 0 ']) {
    assert.equal(presence.presenceEnabled({ CTM_DESKTOP_PRESENCE: token }), false, `presence: ${token} is falsy`);
    assert.equal(presence.pairingPushEnabled({ CTM_DESKTOP_PAIRING_PUSH: token }), false, `push: ${token} is falsy`);
  }
  assert.equal(presence.presenceEnabled({ CTM_DESKTOP_PRESENCE: 'garbage' }), process.platform === 'darwin', 'an unrecognized token falls back to the default');
  if (process.platform === 'darwin') {
    assert.equal(presence.presenceEnabled({}), true);
    assert.equal(presence.presenceEnabled({ CTM_DESKTOP_PRESENCE: '1' }), true);
    assert.equal(presence.presenceEnabled({ CTM_DESKTOP_PRESENCE: 'true' }), true);
    assert.equal(presence.presenceEnabled({ CTM_DESKTOP_PRESENCE: '' }), true, 'an empty value falls back to the default');
    assert.equal(presence.pairingPushEnabled({}), true);
  } else {
    assert.equal(presence.presenceEnabled({}), false, 'presence needs darwin');
    assert.equal(presence.pairingPushEnabled({}), true, 'push is not platform-gated');
  }
});

test('presenceSign relays a fake helper signature and maps cancelled; a timeout is code timeout', async () => {
  presence._resetForTests();
  const a = nodeP256();
  const helperPath = '/fake/memda-presence';
  const payload = presence.buildPresencePayload({ id: 'x', code: '111-222', paired_via_instance_id: 'i', created_at: 1, expires_at: 2 }, 'c');
  const sig = signWith(a.privateKey, payload);

  const ok = await presence.presenceSign({ payload, reason: 'r' }, {
    helperPath,
    execFile: async () => ({ code: 0, stdout: JSON.stringify({ ok: true, signature: sig, key_id: presence.presenceKeyIdFromSpki(a.spki) }), stderr: '', error: null, timedOut: false }),
  });
  assert.equal(ok.ok, true);
  assert.equal(presence.verifyPresenceSignature({ publicKeySpkiB64: a.spki, payload, signatureB64: ok.signature }), true);

  const cancelled = await presence.presenceSign({ payload, reason: 'r' }, {
    helperPath,
    execFile: async () => ({ code: 3, stdout: JSON.stringify({ ok: false, code: 'cancelled' }), stderr: '', error: null, timedOut: false }),
  });
  assert.deepEqual(cancelled, { ok: false, code: 'cancelled' });

  const timedOut = await presence.presenceSign({ payload, reason: 'r' }, {
    helperPath,
    execFile: async () => ({ code: 1, stdout: '', stderr: '', error: new Error('killed'), timedOut: true }),
  });
  assert.deepEqual(timedOut, { ok: false, code: 'timeout' });
});

test('presencePublicKey relays the fake helper pubkey answer', async () => {
  presence._resetForTests();
  const a = nodeP256();
  const r = await presence.presencePublicKey({
    helperPath: '/fake',
    execFile: async () => ({ code: 0, stdout: JSON.stringify({ ok: true, public_key: a.spki, key_id: presence.presenceKeyIdFromSpki(a.spki) }), stderr: '', error: null, timedOut: false }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.public_key, a.spki);
});

test('anti-goal: presence-helper.js reads no env var that could point at another helper binary', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'presence-helper.js'), 'utf8');
  assert.equal(/process\.env\.CTM_PRESENCE_HELPER/.test(source), false);
  assert.equal(/process\.env\[[\s\S]{0,40}HELPER/.test(source), false);
  // The only process.env uses are the sanctioned flag comparisons and the process.env identity check.
  const rawReads = source.match(/process\.env\.[A-Z0-9_]+/g) || [];
  assert.deepEqual(rawReads, []);
});
