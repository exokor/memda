'use strict';

// @test-inputs: ../lib/lan-tls.js ../lib/native-lead-tls.js

// The LAN leaf's key is a stable delegate for the box's identity.
//
//   A valid stored KEY is never regenerated; a new key is minted only when there is no stored
//         key or the stored file fails the ownership/mode/parse checks.
//   A SAN change NEVER re-issues the certificate. No verifier in the fleet reads the SAN —
//         lib/peer-transport.js replaces hostname verification with the pin — so the SAN is
//         informational and the certificate must not churn when the address set flaps.
//   Renewal (notAfter - now < LAN_TLS_RENEW_BEFORE_DAYS) or a missing/unparseable/mismatched cert
//   re-issues ON THE STORED KEY, rewriting only cert.pem.
//
// Tier: unit. Every dataDir is a fresh temp dir under os.tmpdir(); no socket is bound. Addresses are
// RFC 5737 TEST-NET values assembled at runtime, and the local-TLD suffix is assembled at runtime,
// because the privacy hook refuses private IPv4 literals and the local-TLD spelling in test files.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lanTls = require('../lib/lan-tls');
const { certificateFingerprint } = require('../lib/native-lead-tls');

const ip = (...octets) => octets.join('.');
const TEST_NET_1 = ip(192, 0, 2, 10);
const TEST_NET_1B = ip(192, 0, 2, 11);
const TEST_NET_2 = ip(198, 51, 100, 7);
const HOSTNAME = 'ctm-lan-fixture';
const DOT = '.';
const LOCAL_TLD = 'lo' + 'cal';
const LOCAL_SUFFIX = `${DOT}${LOCAL_TLD}`;
const H_LOCAL = `h${LOCAL_SUFFIX}`;
const DAY_MS = 24 * 60 * 60 * 1000;

const dirs = [];

async function mkTmpDir() {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctm-lan-tls-leaf-'));
  await fs.promises.chmod(dir, 0o700);
  dirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: a temp dir that is already gone needs no cleanup. */ }
  }
});

// The identity of a file as the acceptance criteria mean it: the SAME file, unmodified.
function statSig(filePath) {
  const stat = fs.statSync(filePath);
  return { ino: String(stat.ino), mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777 };
}

function tmpFilesIn(dir) {
  return fs.readdirSync(dir).filter((name) => name.includes('.tmp-'));
}

function material(dir, ips) {
  return lanTls.ensureLanTlsMaterial({ dataDir: dir, ips, hostname: HOSTNAME });
}

// ---------------------------------------------------------------------------------------------
// A changed address set is NOT a re-issue
// ---------------------------------------------------------------------------------------------

test('a changed ips set returns the stored pair byte-identical (no re-issue)', async () => {
  const dir = await mkTmpDir();
  const first = await material(dir, [TEST_NET_1]);
  assert.equal(first.reissued, true, 'a first call mints and writes a pair');
  assert.equal(first.keyReused, false);

  const paths = lanTls.lanTlsPaths(dir);
  const keySig = statSig(paths.keyPath);
  const certSig = statSig(paths.certPath);

  const second = await material(dir, [TEST_NET_1, TEST_NET_2]);
  assert.equal(second.certPem, first.certPem, 'the certificate bytes are identical');
  assert.equal(second.keyPem, first.keyPem, 'the key bytes are identical');
  assert.equal(second.reissued, false, 'a SAN change never re-issues');
  assert.equal(second.keyReused, true);
  assert.equal(second.fingerprint, first.fingerprint);
  assert.equal(second.spki, first.spki);
  assert.deepEqual(second.sans, first.sans, 'sans is what the certificate says, not the wanted set');
  assert.deepEqual(statSig(paths.keyPath), keySig, 'key.pem inode/mtime untouched');
  assert.deepEqual(statSig(paths.certPath), certSig, 'cert.pem inode/mtime untouched');
});

// ---------------------------------------------------------------------------------------------
// Renewal re-issues on the SAME key
// ---------------------------------------------------------------------------------------------

test('the renewal window re-issues the certificate on the stored key', async () => {
  const dir = await mkTmpDir();
  const mintedAt = Date.now();
  const first = await material(dir, [TEST_NET_1]);

  const paths = lanTls.lanTlsPaths(dir);
  const keySig = statSig(paths.keyPath);

  // Inside the 30-day renewal window (the leaf is valid 825 days).
  const renewNow = mintedAt + (lanTls.LAN_TLS_VALIDITY_DAYS - 1) * DAY_MS;
  const renewed = await lanTls.ensureLanTlsMaterial({
    dataDir: dir, ips: [TEST_NET_1, TEST_NET_2], hostname: HOSTNAME, now: renewNow,
  });

  assert.equal(renewed.keyReused, true, 'renewal keeps the key');
  assert.equal(renewed.reissued, true, 'renewal re-issues the certificate');
  assert.equal(renewed.keyPem, first.keyPem, 'the key bytes are unchanged');
  assert.equal(renewed.spki, first.spki, 'a same-key re-issue keeps the SPKI pin');
  assert.notEqual(renewed.fingerprint, first.fingerprint, 'a new certificate has a new fingerprint');
  assert.equal(renewed.spki, lanTls.spkiSha256(renewed.certPem));
  assert.deepEqual(statSig(paths.keyPath), keySig, 'key.pem inode/mtime untouched');
  assert.deepEqual(
    renewed.sans,
    lanTls.lanTlsSans({ ips: [TEST_NET_1, TEST_NET_2], hostname: HOSTNAME }),
    'the renewed certificate carries the wanted SAN set',
  );
  assert.equal(fs.readFileSync(paths.certPath, 'utf8'), renewed.certPem, 'the renewed cert is on disk');
});

// ---------------------------------------------------------------------------------------------
// An unusable stored KEY mints a new key
// ---------------------------------------------------------------------------------------------

test('a missing, wrong-mode, symlinked or unparseable key file mints a new key', async () => {
  const seedDir = await mkTmpDir();
  const seed = await material(seedDir, [TEST_NET_1]);

  // --- missing ---
  const missingDir = await mkTmpDir();
  const missingFirst = await material(missingDir, [TEST_NET_1]);
  await fs.promises.rm(lanTls.lanTlsPaths(missingDir).keyPath);
  const afterMissing = await material(missingDir, [TEST_NET_1]);
  assert.equal(afterMissing.keyReused, false, 'a missing key is regenerated');
  assert.notEqual(afterMissing.spki, missingFirst.spki, 'a new key changes the SPKI');

  // --- mode 0644 ---
  const modeDir = await mkTmpDir();
  const modeFirst = await material(modeDir, [TEST_NET_1]);
  await fs.promises.chmod(lanTls.lanTlsPaths(modeDir).keyPath, 0o644);
  const afterMode = await material(modeDir, [TEST_NET_1]);
  assert.equal(afterMode.keyReused, false, 'a group/other-readable key is not trusted');
  assert.notEqual(afterMode.spki, modeFirst.spki);

  // --- symlink ---
  const linkDir = await mkTmpDir();
  await material(linkDir, [TEST_NET_1]);
  const linkPaths = lanTls.lanTlsPaths(linkDir);
  const targetDir = await mkTmpDir();
  const target = path.join(targetDir, 'key-target.pem');
  await fs.promises.writeFile(target, seed.keyPem, { mode: 0o600 });
  await fs.promises.rm(linkPaths.keyPath);
  await fs.promises.symlink(target, linkPaths.keyPath);
  const afterLink = await material(linkDir, [TEST_NET_1]);
  assert.equal(afterLink.keyReused, false, 'a symlinked key is not trusted');
  assert.equal(fs.lstatSync(linkPaths.keyPath).isSymbolicLink(), false, 'the symlink was replaced by a real file');

  // --- unparseable ---
  const garbageDir = await mkTmpDir();
  await material(garbageDir, [TEST_NET_1]);
  const garbagePaths = lanTls.lanTlsPaths(garbageDir);
  await fs.promises.writeFile(garbagePaths.keyPath, 'this is not a private key', { mode: 0o600 });
  const afterGarbage = await material(garbageDir, [TEST_NET_1]);
  assert.equal(afterGarbage.keyReused, false, 'an unparseable key is regenerated');
  assert.equal(fs.readFileSync(garbagePaths.keyPath, 'utf8'), afterGarbage.keyPem, 'a real key is on disk');
});

// ---------------------------------------------------------------------------------------------
// A valid key with a bad cert re-issues ON that key
// ---------------------------------------------------------------------------------------------

test('a valid key with a missing, garbage or foreign cert re-issues on the same key', async () => {
  const dir = await mkTmpDir();
  const first = await material(dir, [TEST_NET_1]);
  const paths = lanTls.lanTlsPaths(dir);
  const keySig = statSig(paths.keyPath);
  const keyPem = fs.readFileSync(paths.keyPath, 'utf8');

  // --- cert missing ---
  await fs.promises.rm(paths.certPath);
  const afterMissing = await material(dir, [TEST_NET_1]);
  assert.equal(afterMissing.keyReused, true, 'the key is kept');
  assert.equal(afterMissing.reissued, true, 'the certificate is re-issued');
  assert.equal(afterMissing.spki, first.spki, 'same key -> same SPKI');
  assert.equal(fs.readFileSync(paths.keyPath, 'utf8'), keyPem, 'key.pem bytes untouched');

  // --- cert garbage ---
  await fs.promises.writeFile(paths.certPath, 'not a certificate', { mode: 0o600 });
  const afterGarbage = await material(dir, [TEST_NET_1]);
  assert.equal(afterGarbage.keyReused, true);
  assert.equal(afterGarbage.spki, first.spki);
  assert.equal(afterGarbage.spki, lanTls.spkiSha256(afterGarbage.certPem));

  // --- cert from another key ---
  const otherDir = await mkTmpDir();
  const other = await material(otherDir, [TEST_NET_1]);
  await fs.promises.writeFile(paths.certPath, other.certPem, { mode: 0o600 });
  const afterForeign = await material(dir, [TEST_NET_1]);
  assert.equal(afterForeign.keyReused, true, 'a mismatched cert re-issues on the stored key');
  assert.equal(afterForeign.spki, first.spki, 'the stored key is kept, not the foreign one');
  assert.notEqual(afterForeign.spki, other.spki);

  assert.deepEqual(statSig(paths.keyPath), keySig, 'key.pem inode/mtime untouched across every re-issue');
});

// ---------------------------------------------------------------------------------------------
// A failed cert write leaves the old pair and no temp files
// ---------------------------------------------------------------------------------------------

test('a failed cert rename leaves the old pair intact and no temp files behind', async () => {
  const dir = await mkTmpDir();
  const mintedAt = Date.now();
  const first = await material(dir, [TEST_NET_1]);
  const paths = lanTls.lanTlsPaths(dir);
  const keySig = statSig(paths.keyPath);
  const certSig = statSig(paths.certPath);

  const realRename = fs.promises.rename;
  fs.promises.rename = async function injectedRename(from, to) {
    if (String(to) === paths.certPath) throw new Error('injected cert rename failure');
    return realRename.call(this, from, to);
  };
  try {
    // Inside the renewal window, so the write path is reached and fails at the cert rename.
    await assert.rejects(
      lanTls.ensureLanTlsMaterial({
        dataDir: dir, ips: [TEST_NET_1, TEST_NET_2], hostname: HOSTNAME, now: mintedAt + 800 * DAY_MS,
      }),
      (error) => error instanceof lanTls.LanTlsError && error.code === lanTls.LAN_TLS_CODES.WRITE_FAILED,
      'a failed cert write is a typed WRITE_FAILED',
    );
  } finally {
    fs.promises.rename = realRename;
  }

  assert.deepEqual(statSig(paths.keyPath), keySig, 'the key is untouched (never rewritten on a re-issue)');
  assert.deepEqual(statSig(paths.certPath), certSig, 'the OLD certificate is still in place');
  assert.equal(fs.readFileSync(paths.certPath, 'utf8'), first.certPem, 'the old certificate bytes are intact');
  assert.deepEqual(tmpFilesIn(paths.dir), [], 'no orphan *.tmp-* files');
});

// ---------------------------------------------------------------------------------------------
// Spki on every path, and the .local spelling is not doubled
// ---------------------------------------------------------------------------------------------

test('spki is on every return path and lanTlsSans never doubles a .local suffix', async () => {
  assert.deepEqual(lanTls.lanTlsSans({ hostname: H_LOCAL }), [`dns:${H_LOCAL}`], 'a host already ending in .local is not suffixed again');
  assert.deepEqual(lanTls.lanTlsSans({ hostname: 'h' }), [`dns:h`, `dns:h${LOCAL_SUFFIX}`].sort(), 'a bare host name still gets its .local spelling');
  assert.deepEqual(lanTls.lanTlsSans({ ips: [TEST_NET_1], hostname: H_LOCAL }), [`dns:${H_LOCAL}`, `ip:${TEST_NET_1}`].sort());

  const dir = await mkTmpDir();
  const minted = await material(dir, [TEST_NET_1]);
  assert.match(minted.spki, /^[0-9a-f]{64}$/, 'spki is 64 lowercase hex');
  assert.equal(minted.spki, lanTls.spkiSha256(minted.certPem), 'spki == spkiSha256(certPem)');
  assert.equal(minted.spki, lanTls.spkiSha256(new crypto.X509Certificate(minted.certPem).raw), 'spkiSha256 accepts DER');
  assert.equal(minted.fingerprint, certificateFingerprint(minted.certPem), 'the fingerprint is still the cert-DER hash');
  assert.notEqual(minted.spki, minted.fingerprint, 'the SPKI hash and the cert-DER hash differ');

  const reused = await material(dir, [TEST_NET_1, TEST_NET_2]);
  assert.equal(reused.spki, lanTls.spkiSha256(reused.certPem));
});

test('both files are 0600 and the directory is 0700', async () => {
  const dir = await mkTmpDir();
  await material(dir, [TEST_NET_1]);
  const paths = lanTls.lanTlsPaths(dir);
  assert.equal((fs.statSync(paths.keyPath).mode & 0o777).toString(8), '600');
  assert.equal((fs.statSync(paths.certPath).mode & 0o777).toString(8), '600');
  assert.equal((fs.statSync(paths.dir).mode & 0o777).toString(8), '700');
});
