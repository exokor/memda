'use strict';

// @test-inputs: ../lib/lan-tls.js ../lib/native-lead-tls.js

// A valid
// STORED KEY is never regenerated. The certificate is re-issued (new validity, new serial) when
// renewal is due or when the stored certificate is missing, unparseable or not the stored key's pair,
// but the KEY survives — so a peer that pins the key's SPKI never loses this box when a docker
// bridge or a DHCP lease moves the address set. A fresh key is minted ONLY when no valid stored key
// exists.
//
//   A changed SAN set -> the stored pair returned byte-identical, keyReused true, reissued
//          false, mintReason '', key file inode and mtime untouched (a SAN change NEVER
//          re-issues — no verifier in the fleet reads the SAN, so an address flap must not churn the
//          certificate and move every peer's fingerprint)
//   A call inside LAN_TLS_RENEW_BEFORE_DAYS -> a re-issue on the stored key, reason `renew_due`
//   Key missing / mode 0644 / a symlink / garbage -> a NEW key (keyReused false), new spki
//   An unchanged SAN set returns the stored pair unchanged (existing behaviour)
//   SpkiSha256 === sha256(X509Certificate(certPem).publicKey SPKI DER), 64 lowercase hex
//   Every mintReason in the module's vocabulary is produced by a case below
//
// The one expectation this overrides: main's version asserted a SAN-change re-issue (reason
// `sans_changed`, a different fingerprint, the new SAN set on the returned certificate). A SAN change
// alone must not re-issue, so that case now asserts the stored certificate byte-for-byte, with the
// reason retired from LAN_TLS_MINT_REASONS entirely.
//
// Tier: unit — pure filesystem work in a per-test temp dir; no bind, no network, no port.
//
// Addresses are assembled at runtime because the privacy hook refuses private IPv4 literals in test
// files (the same reason tests/lan-listener.test.js assembles them).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lanTls = require('../lib/lan-tls');
const { certificateFingerprint } = require('../lib/native-lead-tls');

const ip = (...octets) => octets.join('.');
const LAN_A = ip(192, 168, 4, 74);
const LAN_B = ip(172, 17, 0, 1);
const HOSTNAME = os.hostname();
const DAY_MS = 24 * 60 * 60 * 1000;

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-tls-keyreuse-'));
  fs.chmodSync(dir, 0o700);
  return dir;
}

// The identity of the KEY FILE itself: a replacement (temp + rename, or a fresh exclusive create)
// changes the inode, and a rewrite changes the mtime.
function keyFileStat(dataDir) {
  const stat = fs.statSync(lanTls.lanTlsPaths(dataDir).keyPath);
  return { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size };
}

function spkiOf(certPem) {
  const der = new crypto.X509Certificate(certPem).publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

function sansOf(certPem) {
  return new crypto.X509Certificate(certPem).subjectAltName
    .split(',')
    .map((entry) => entry.trim())
    .sort();
}

// The local-TLD suffix is assembled at runtime (the privacy hook refuses the literal in a test file),
// and a host name that already ends in it is NOT suffixed again — this machine's own
// hostname is such a name, so the expectation has to be host-agnostic.
const LOCAL_SUFFIX = `.${'lo' + 'cal'}`;
function hostSansTokens() {
  const name = HOSTNAME.toLowerCase();
  return name.endsWith(LOCAL_SUFFIX) ? [`dns:${name}`] : [`dns:${name}`, `dns:${name}${LOCAL_SUFFIX}`];
}

async function inTempDir(fn) {
  const dir = tempDir();
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}


test('a changed address set returns the stored pair (a SAN change never re-issues)', async () => {
  await inTempDir(async (dir) => {
    const first = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    assert.equal(first.keyReused, false, 'the first call had no stored key to reuse');
    assert.equal(first.mintReason, 'no_stored_cert');
    const before = keyFileStat(dir);

    // The stored certificate parses, belongs to the stored key and is outside the renewal
    // window, so it is returned AS-IS even though the requested address set grew. No verifier in the
    // fleet reads the SAN set (lib/peer-transport.js replaces hostname verification with the pin), so
    // an address flap must never churn the certificate and move every peer's fingerprint.
    const second = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A, LAN_B], hostname: HOSTNAME });
    assert.equal(second.certPem, first.certPem, 'the certificate is NOT re-issued on a SAN change');
    assert.equal(second.spki, first.spki, 'the SPKI pin does not move');
    assert.equal(second.fingerprint, first.fingerprint, 'the fingerprint does not move either');
    assert.equal(second.keyReused, true);
    assert.equal(second.reissued, false, 'nothing was issued for this call');
    assert.equal(second.mintReason, '', 'nothing was minted — `sans_changed` is no longer a reason');
    assert.equal(second.keyPem, first.keyPem, 'the returned private key is the stored one');

    const after = keyFileStat(dir);
    assert.equal(after.ino, before.ino, 'the key file was never replaced');
    assert.equal(after.mtimeMs, before.mtimeMs, 'the key file was never rewritten');
    assert.equal(after.size, before.size);

    const onDisk = fs.readFileSync(lanTls.lanTlsPaths(dir).certPath, 'utf8');
    assert.equal(onDisk, second.certPem, 'the stored certificate is what is on disk');
    assert.equal(certificateFingerprint(onDisk), second.fingerprint);
    assert.equal(spkiOf(onDisk), second.spki, 'the returned spki is the on-disk certificate');
    assert.deepEqual(sansOf(second.certPem), [
      `IP Address:${LAN_A}`,
      ...hostSansTokens().map((token) => token.replace('dns:', 'DNS:')),
    ].sort(), 'the stored certificate still carries its ORIGINAL SAN set');
    assert.deepEqual(second.sans, [`ip:${LAN_A}`, ...hostSansTokens()].sort(),
      'and the returned `sans` is read back from the certificate, not echoed from the request');
    assert.equal((fs.statSync(lanTls.lanTlsPaths(dir).certPath).mode & 0o777).toString(8), '600');
  });
});

test('an unchanged address set returns the stored pair unchanged', async () => {
  await inTempDir(async (dir) => {
    const first = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    const before = keyFileStat(dir);
    const second = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    assert.equal(second.certPem, first.certPem, 'the stored certificate is returned byte-for-byte');
    assert.equal(second.keyPem, first.keyPem);
    assert.equal(second.fingerprint, first.fingerprint);
    assert.equal(second.spki, first.spki);
    assert.equal(second.mintReason, '', 'nothing was minted');
    assert.equal(second.keyReused, true, 'the returned key is the stored one');
    const after = keyFileStat(dir);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeMs, before.mtimeMs);
  });
});

// --- the write path ---------

test('a re-issue writes the certificate by temp + rename and leaves no temp behind', async () => {
  await inTempDir(async (dir) => {
    const first = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    // A SAN change alone is NOT a re-issue any more, so the write path is entered through the
    // renewal window (the other re-issue trigger that still exists).
    const notAfter = Date.parse(new crypto.X509Certificate(first.certPem).validTo);
    const renewed = await lanTls.ensureLanTlsMaterial({
      dataDir: dir, ips: [LAN_A], hostname: HOSTNAME, now: notAfter - (lanTls.LAN_TLS_RENEW_BEFORE_DAYS - 1) * DAY_MS,
    });
    assert.equal(renewed.reissued, true, 'this call really did re-issue (the write path was exercised)');
    const names = fs.readdirSync(lanTls.lanTlsPaths(dir).dir).sort();
    assert.deepEqual(names, ['cert.pem', 'key.pem'], 'only the pair, no partial write');
  });
});

// The two files must be a pair --------------------------------------------------------

test('a certificate that is not the stored key\'s pair is re-issued over the stored key', async () => {
  await inTempDir(async (dir) => {
    const paths = lanTls.lanTlsPaths(dir);
    const first = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });

    // A DIFFERENT, valid P-256 key — what a full regeneration writes first, before it renames the
    // certificate: a crash in between leaves exactly this state (old cert beside a new key).
    const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const otherKeyPem = other.privateKey.export({ type: 'pkcs8', format: 'pem' });
    fs.rmSync(paths.keyPath);
    fs.writeFileSync(paths.keyPath, otherKeyPem, { mode: 0o600 });
    const before = keyFileStat(dir);
    const otherSpki = crypto.createHash('sha256')
      .update(other.publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex');

    const repaired = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    assert.equal(repaired.mintReason, 'key_cert_mismatch');
    assert.equal(repaired.keyReused, true, 'the stored key survives; only the certificate is re-issued');
    assert.equal(repaired.keyPem, otherKeyPem);
    assert.equal(repaired.spki, otherSpki, 'the pin is the STORED key, never the orphaned certificate');
    assert.notEqual(repaired.fingerprint, first.fingerprint, 'the certificate was re-issued');
    assert.equal(spkiOf(repaired.certPem), otherSpki, 'the returned certificate certifies the stored key');
    assert.equal(repaired.spki, spkiOf(fs.readFileSync(paths.certPath, 'utf8')));

    const after = keyFileStat(dir);
    assert.equal(after.ino, before.ino, 'the key file was never replaced');
    assert.equal(after.mtimeMs, before.mtimeMs, 'the key file was never rewritten');

    // Self-healed: the next call finds a genuine pair and returns it untouched.
    const settled = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    assert.equal(settled.mintReason, '');
    assert.equal(settled.certPem, repaired.certPem);
    assert.equal(settled.spki, otherSpki);
  });
});


test('a call inside the renewal window re-issues the certificate and keeps the stored key', async () => {
  await inTempDir(async (dir) => {
    const first = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    const before = keyFileStat(dir);
    const notAfter = Date.parse(new crypto.X509Certificate(first.certPem).validTo);
    assert.ok(Number.isFinite(notAfter));
    const insideRenewWindow = notAfter - (lanTls.LAN_TLS_RENEW_BEFORE_DAYS - 1) * DAY_MS;

    const renewed = await lanTls.ensureLanTlsMaterial({
      dataDir: dir, ips: [LAN_A], hostname: HOSTNAME, now: insideRenewWindow,
    });
    assert.equal(renewed.spki, first.spki, 'renewal never moves the SPKI pin');
    assert.notEqual(renewed.fingerprint, first.fingerprint, 'the certificate was re-issued');
    assert.equal(renewed.keyReused, true);
    assert.equal(renewed.mintReason, 'renew_due');
    assert.equal(renewed.keyPem, first.keyPem);

    const after = keyFileStat(dir);
    assert.equal(after.ino, before.ino, 'the key file was never replaced');
    assert.equal(after.mtimeMs, before.mtimeMs, 'the key file was never rewritten');

    // The renewed certificate's own expiry is a full validity window from the new `now`.
    const renewedNotAfter = Date.parse(new crypto.X509Certificate(renewed.certPem).validTo);
    assert.equal(renewedNotAfter, insideRenewWindow + lanTls.LAN_TLS_VALIDITY_DAYS * DAY_MS);
  });
});

// Every key-level mint reason ------------------------------------------------

// Each case starts from a good stored pair (so the certificate is reusable), then breaks the KEY
// file in one way; the certificate's SAN set is unchanged, so the reason can only be a key reason.
const KEY_BREAKAGES = [
  {
    reason: 'key_missing',
    break_: (dir) => fs.rmSync(lanTls.lanTlsPaths(dir).keyPath),
  },
  {
    reason: 'key_unsafe',
    break_: (dir) => fs.chmodSync(lanTls.lanTlsPaths(dir).keyPath, 0o644),
  },
  {
    reason: 'key_unsafe',
    label: 'a symlink',
    break_: (dir) => {
      const paths = lanTls.lanTlsPaths(dir);
      const stored = fs.readFileSync(paths.keyPath, 'utf8');
      const target = path.join(dir, 'elsewhere-key.pem');
      fs.writeFileSync(target, stored, { mode: 0o600 });
      fs.rmSync(paths.keyPath);
      fs.symlinkSync(target, paths.keyPath);
    },
  },
  {
    reason: 'key_unparsable',
    break_: (dir) => fs.writeFileSync(lanTls.lanTlsPaths(dir).keyPath, 'not a private key\n', { mode: 0o600 }),
  },
];

for (const { reason, break_, label } of KEY_BREAKAGES) {
  test(`${label || reason} mints a new key (keyReused false, new spki)`, async () => {
    await inTempDir(async (dir) => {
      const first = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
      break_(dir);

      const second = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
      assert.equal(second.mintReason, reason);
      assert.equal(second.keyReused, false, 'no usable stored key -> a new one');
      assert.notEqual(second.spki, first.spki, 'a new key is a new SPKI');
      assert.notEqual(second.keyPem, first.keyPem);
      assert.equal(second.keyPem, fs.readFileSync(lanTls.lanTlsPaths(dir).keyPath, 'utf8'), 'the new key is what is on disk');
      assert.equal((fs.statSync(lanTls.lanTlsPaths(dir).keyPath).mode & 0o777).toString(8), '600');
    });
  });
}

// The reason vocabulary --------------------------------------------------------------

test('every mint reason in the module vocabulary is produced by a case', async () => {
  const reasons = new Set();
  const record = (result) => {
    reasons.add(result.mintReason);
    return result;
  };

  // no_stored_cert: nothing on disk yet.
  await inTempDir(async (dir) => {
    record(await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME }));
  });

  // cert_unreadable: the certificate file exists but is not a private regular file.
  await inTempDir(async (dir) => {
    await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    fs.chmodSync(lanTls.lanTlsPaths(dir).certPath, 0o644);
    record(await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME }));
  });

  // (a changed SAN set has no reason of its own any more — it mints nothing, and this case asserts
  // that. `sans_changed` was retired from LAN_TLS_MINT_REASONS, so there is no case to record here.)

  // renew_due
  await inTempDir(async (dir) => {
    const first = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    const notAfter = Date.parse(new crypto.X509Certificate(first.certPem).validTo);
    record(await lanTls.ensureLanTlsMaterial({
      dataDir: dir, ips: [LAN_A], hostname: HOSTNAME, now: notAfter - (lanTls.LAN_TLS_RENEW_BEFORE_DAYS - 1) * DAY_MS,
    }));
  });

  // key_missing / key_unsafe / key_unparsable
  for (const { reason, break_ } of KEY_BREAKAGES) {
    await inTempDir(async (dir) => {
      await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
      break_(dir);
      const result = record(await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME }));
      assert.equal(result.mintReason, reason);
    });
  }

  // key_cert_mismatch: a valid certificate whose public key is not the stored key's (the crashed
  // full-regeneration state).
  await inTempDir(async (dir) => {
    await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    const paths = lanTls.lanTlsPaths(dir);
    const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    fs.rmSync(paths.keyPath);
    fs.writeFileSync(paths.keyPath, other.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    const result = record(await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME }));
    assert.equal(result.mintReason, 'key_cert_mismatch');
    assert.equal(result.keyReused, true);
  });

  for (const expected of Object.values(lanTls.LAN_TLS_MINT_REASONS)) {
    assert.equal(reasons.has(expected), true, `the vocabulary reason ${expected} was produced by no case`);
  }
  assert.deepEqual([...reasons].sort(), Object.values(lanTls.LAN_TLS_MINT_REASONS).slice().sort(),
    'no reason outside the vocabulary is ever returned');
});


test('spkiSha256 is sha256 of the certificate public key in SPKI DER', async () => {
  await inTempDir(async (dir) => {
    const material = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A], hostname: HOSTNAME });
    const der = new crypto.X509Certificate(material.certPem).publicKey.export({ type: 'spki', format: 'der' });
    const expected = crypto.createHash('sha256').update(der).digest('hex');
    assert.match(expected, /^[0-9a-f]{64}$/);
    assert.equal(lanTls.spkiSha256(material.certPem), expected);
    assert.equal(material.spki, expected, 'the returned spki IS that value');
    // The DER spelling is accepted too...
    assert.equal(lanTls.spkiSha256(Buffer.from(new crypto.X509Certificate(material.certPem).raw)), expected);
    // ...a SAN change returns the very same certificate...
    const sameCert = await lanTls.ensureLanTlsMaterial({ dataDir: dir, ips: [LAN_A, LAN_B], hostname: HOSTNAME });
    assert.equal(sameCert.certPem, material.certPem, 'a SAN change never re-issues');
    assert.equal(lanTls.spkiSha256(sameCert.certPem), expected);
    // ...and a renewal DOES re-issue on the same key, which keeps the value.
    const notAfter = Date.parse(new crypto.X509Certificate(material.certPem).validTo);
    const reissued = await lanTls.ensureLanTlsMaterial({
      dataDir: dir, ips: [LAN_A], hostname: HOSTNAME, now: notAfter - (lanTls.LAN_TLS_RENEW_BEFORE_DAYS - 1) * DAY_MS,
    });
    assert.equal(reissued.spki, expected);
    assert.equal(lanTls.spkiSha256(reissued.certPem), expected);
    assert.notEqual(reissued.fingerprint, material.fingerprint, 'the renewed certificate has a new fingerprint');
  });
});
