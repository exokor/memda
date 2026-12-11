'use strict';

// The TLS material
// of the LAN listener.
//
// What this module is: ONE self-signed P-256 leaf (never a CA) for the private IPv4 addresses this
// machine serves its pool on, its deterministic private path, and its public fingerprint. It is a
// LEAF library — no require-time I/O, no OpenSSL spawn, no trust disabled, no PEM/key/path in a
// diagnostic — and it is deliberately SEPARATE from lib/native-lead-tls.js, which owns a different
// authority with a different lifetime (NATIVE_TLS_VALIDITY_DAYS = 3650, loopback-only SAN, mTLS
// client issuance). Only three primitives are shared with it, by import:
// `certificateFingerprint`, `pemEncode` and `syncWritePrivateFileExclusive`.
//
// Profile: self-signed, BasicConstraints cA=false with pathLength OMITTED, keyUsage
// digitalSignature + keyEncipherment, EKU serverAuth, SAN = every given private IP + the host name
// (+ its `.local` spelling, unless the host name already ends in `.local`), validity
// LAN_TLS_VALIDITY_DAYS = 825 days (the Apple/Chrome lifetime ceiling for a non-CA leaf — NOT the
// native lead's 3650).
//
// Lifecycle: the KEY is the machine's stable delegate
// and the SPKI peers pin is derived from it. A valid stored key is NEVER regenerated; a new one
// is minted only when there is no stored key or the stored file fails the ownership/mode/parse checks
// below. The certificate's SAN set is INFORMATIONAL and NEVER triggers a re-issue: no verifier
// in the fleet reads it — lib/peer-transport.js replaces hostname verification with the pin — so a
// flapping address set (docker0, Wi-Fi, a DHCP lease) must not churn the certificate and break every
// peer's pin. A stored certificate is re-issued ON THE STORED KEY only when it is missing,
// unparseable, does not belong to the stored key, or expires inside LAN_TLS_RENEW_BEFORE_DAYS; only
// cert.pem is rewritten, so the pinned SPKI survives. A brand-new pair is written exclusively
// (O_EXCL + fsync, mode 0600) to a temp name, KEY FIRST, so a crash between the two renames leaves the
// OLD certificate beside a new key — which the next call re-issues on that key instead of trusting a
// half-replaced pair — while a key-reusing re-issue touches ONLY the certificate file and leaves the
// key's bytes and inode alone.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  certificateFingerprint,
  pemEncode,
  syncWritePrivateFileExclusive,
} = require('./native-lead-tls');

// --- fixed, public vocabulary ---------------------------------------------------------------

const LAN_TLS_DIR_NAME = 'lan-tls';
const LAN_TLS_KEY_FILE_NAME = 'key.pem';
const LAN_TLS_CERT_FILE_NAME = 'cert.pem';
// A NEW constant on purpose — the LAN leaf is not the native lead authority and must
// never inherit its ten-year policy.
const LAN_TLS_VALIDITY_DAYS = 825;
// Re-issue this long before expiry, so a machine that is idle for months still renews rather than
// serving a certificate that expires mid-session.
const LAN_TLS_RENEW_BEFORE_DAYS = 30;
// A documented clock-skew allowance for notBefore, matching the native lead authority's: a leaf
// minted a moment before a clock correction stays usable. Never applied to notAfter.
const LAN_TLS_CLOCK_SKEW_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LAN_TLS_RENEW_BEFORE_MS = LAN_TLS_RENEW_BEFORE_DAYS * DAY_MS;
const ECDSA_P256_ALGORITHM = Object.freeze({ name: 'ECDSA', namedCurve: 'P-256' });
const ECDSA_SHA256_ALGORITHM = Object.freeze({ name: 'ECDSA', hash: 'SHA-256' });
const CN_FALLBACK = 'CTM LAN';
// A CN is display metadata only (the SAN is what a client verifies), so anything outside the
// host-name/IP alphabet is dropped rather than escaped into a malformed DN.
const CN_UNSAFE_RE = /[^A-Za-z0-9.:_-]/g;

// Static, bounded codes; every message is a fixed string.
const LAN_TLS_CODES = Object.freeze({
  INPUT_INVALID: 'lan_tls_input_invalid',
  PROVIDER_UNAVAILABLE: 'lan_tls_provider_unavailable',
  GENERATE_FAILED: 'lan_tls_generate_failed',
  WRITE_FAILED: 'lan_tls_write_failed',
});

// Why `ensureLanTlsMaterial` did not return the stored pair as-is. Exactly one is reported per call
// (`''` when the stored pair WAS returned), so a boot that mints a new key is never silent — otherwise
// a boot that re-mints although the SAN set was identical could not be
// explained from the logs at all. Static, bounded vocabulary: no address ever appears in a reason.
//
// Retired one member: a changed SAN set used to be reported as `sans_changed` and to re-issue the
// certificate. It is no longer a reason at all — a SAN change never re-issues (see `lanTlsSans`), so
// no boot can report it and no peer's pin moves when an interface flaps.
const LAN_TLS_MINT_REASONS = Object.freeze({
  // The certificate file is absent: there is nothing to compare against.
  NO_STORED_CERT: 'no_stored_cert',
  // The certificate file exists but is not a readable, owned, 0600 regular file, or does not parse.
  CERT_UNREADABLE: 'cert_unreadable',
  // The certificate expires inside LAN_TLS_RENEW_BEFORE_DAYS.
  RENEW_DUE: 'renew_due',
  // No key file.
  KEY_MISSING: 'key_missing',
  // The key file is a symlink, not a regular file, not owned by this user, or not 0600.
  KEY_UNSAFE: 'key_unsafe',
  // The key file cannot be parsed as a private key (so it cannot sign the re-issued certificate).
  KEY_UNPARSABLE: 'key_unparsable',
  // The certificate and the key are both individually fine but are NOT a pair (their public keys
  // differ) — e.g. a full regeneration that wrote the new key and died before the certificate
  // rename. Returning them would hand the listener a key it cannot serve, so the certificate is
  // re-issued OVER THE STORED KEY.
  KEY_CERT_MISMATCH: 'key_cert_mismatch',
});

class LanTlsError extends Error {
  constructor(code, message) {
    super(message || `lan tls operation failed: ${code}`);
    this.name = 'LanTlsError';
    this.code = code;
  }
}

function _fail(code) {
  throw new LanTlsError(code, `lan tls operation failed: ${code}`);
}

// --- paths ----------------------------------------------------------------------------------

function _assertDataDir(dataDir) {
  if (typeof dataDir !== 'string' || !dataDir || !path.isAbsolute(dataDir)) {
    _fail(LAN_TLS_CODES.INPUT_INVALID);
  }
  return path.resolve(dataDir);
}

/** `<dataDir>/lan-tls` — the one directory this module owns. */
function lanTlsDir(dataDir) {
  return path.join(_assertDataDir(dataDir), LAN_TLS_DIR_NAME);
}

/** The two private files, by name, in one place. */
function lanTlsPaths(dataDir) {
  const dir = lanTlsDir(dataDir);
  return Object.freeze({
    dir,
    keyPath: path.join(dir, LAN_TLS_KEY_FILE_NAME),
    certPath: path.join(dir, LAN_TLS_CERT_FILE_NAME),
  });
}

// --- SANs -----------------------------------------------------------------------------------

/**
 * The canonical SAN token list for a request: `ip:<addr>` for every given address and
 * `dns:<name>` / `dns:<name>.local` for the host name, sorted and de-duplicated. A host name that
 * already ends in `.local` is NOT suffixed again (a doubled suffix would break the name).
 * The list is what a fresh or renewed certificate is generated FROM; it is NOT a reuse
 * test — a stored certificate is never re-issued because its SAN set changed, so "unchanged"
 * and "changed" only ever decide the SANs of a certificate that is being issued anyway.
 *
 * @param {{ips?:string[], hostname?:string}} input
 * @returns {string[]} sorted canonical tokens
 */
function lanTlsSans({ ips, hostname } = {}) {
  const tokens = new Set();
  for (const ip of Array.isArray(ips) ? ips : []) {
    const value = String(ip === undefined || ip === null ? '' : ip).trim();
    if (value) tokens.add(`ip:${value}`);
  }
  const name = String(hostname === undefined || hostname === null ? '' : hostname).trim().toLowerCase();
  if (name) {
    tokens.add(`dns:${name}`);
    if (!name.endsWith('.local')) tokens.add(`dns:${name}.local`);
  }
  return [...tokens].sort();
}

// `IP Address:<addr>, DNS:<name>` — Node's `X509Certificate#subjectAltName`, parsed into the same
// canonical tokens the generator is driven by.
function _parseSubjectAltNames(identifier) {
  const tokens = new Set();
  for (const rawEntry of String(identifier === undefined || identifier === null ? '' : identifier).split(',')) {
    const entry = rawEntry.trim();
    const separator = entry.indexOf(':');
    if (separator <= 0) continue;
    const kind = entry.slice(0, separator).trim();
    const value = entry.slice(separator + 1).trim();
    if (!value) continue;
    if (kind === 'IP Address') tokens.add(`ip:${value}`);
    else if (kind === 'DNS') tokens.add(`dns:${value.toLowerCase()}`);
    else tokens.add(`${kind.toLowerCase()}:${value}`);
  }
  return [...tokens].sort();
}

// The SAN tokens ACTUALLY in a certificate — what the caller is told the returned leaf carries, read
// back out of the certificate rather than echoed from the request, so a caller can never mistake the
// wanted set for what is on disk (those two differ by design).
function _certificateSans(certPem) {
  return _parseSubjectAltNames(new crypto.X509Certificate(certPem).subjectAltName);
}

// --- crypto provider + x509 loader (the native-lead idiom, re-implemented here on purpose so
// lib/native-lead-tls.js stays byte-identical ------------------------------------

function _nativeCryptoProvider() {
  const provider = crypto.webcrypto;
  if (!provider || typeof provider.subtle !== 'object' || typeof provider.getRandomValues !== 'function') {
    _fail(LAN_TLS_CODES.PROVIDER_UNAVAILABLE);
  }
  return provider;
}

// One literal specifier, resolved at first use, so a caller that only needs a path helper never
// loads the x509/tsyringe stack.
function _x509() {
  try {
    // eslint-disable-next-line global-require
    return require('@peculiar/x509');
  } catch {
    _fail(LAN_TLS_CODES.PROVIDER_UNAVAILABLE);
  }
  return null;
}

// A positive random 128-bit serial: the high bit is cleared so the DER INTEGER stays positive
// without a padding byte, and an all-zero draw is replaced by a constant non-zero tail rather than
// retried.
function _positiveRandomSerialHex() {
  const bytes = Buffer.from(crypto.randomBytes(16));
  bytes[0] &= 0x7f;
  if (bytes.every((value) => value === 0)) bytes[15] = 0x01;
  return bytes.toString('hex');
}

async function _exportPkcs8Pem(cryptoKey) {
  const provider = _nativeCryptoProvider();
  let der;
  try {
    der = await provider.subtle.exportKey('pkcs8', cryptoKey);
  } catch {
    _fail(LAN_TLS_CODES.GENERATE_FAILED);
  }
  return pemEncode('PRIVATE KEY', Buffer.from(der));
}

function _generalNames(x509, sans) {
  return sans.map((token) => {
    const separator = token.indexOf(':');
    const kind = token.slice(0, separator);
    const value = token.slice(separator + 1);
    if (kind === 'ip') return new x509.GeneralName(x509.IP, value);
    if (kind === 'dns') return new x509.GeneralName(x509.DNS, value);
    _fail(LAN_TLS_CODES.INPUT_INVALID);
    return null;
  });
}

function _commonName(hostname) {
  const value = String(hostname === undefined || hostname === null ? '' : hostname).replace(CN_UNSAFE_RE, '').slice(0, 96);
  return value || CN_FALLBACK;
}

// PKCS#8 DER for `provider.subtle.importKey`, and the matching SPKI DER for the certificate's
// subjectPublicKeyInfo. Node's own parser is the authority on both: it rejects bytes that are not a
// private key at all (the caller maps that to `key_unparsable`) and derives the public half from it.
function _pkcs8Der(keyPem) {
  return crypto.createPrivateKey(keyPem).export({ type: 'pkcs8', format: 'der' });
}

function _spkiDer(keyPem) {
  return crypto.createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
}

// The ONE place a certificate's name, extensions and validity are defined, so a fresh mint and a
// re-issue over a stored key can never drift apart. `keyPem` is a PKCS#8 private key: it is imported
// into the WebCrypto provider (the generator signs through `provider.subtle`) and its public half is
// derived with Node's parser, which is what @peculiar/x509 embeds as the subjectPublicKeyInfo.
async function _issueCertificate({ keyPem, sans, hostname, now }) {
  const x509 = _x509();
  const provider = _nativeCryptoProvider();
  const flags = x509.KeyUsageFlags;
  const notBefore = new Date(now - LAN_TLS_CLOCK_SKEW_MS);
  const notAfter = new Date(now + LAN_TLS_VALIDITY_DAYS * DAY_MS);
  let privateKey;
  let publicKeySpki;
  try {
    privateKey = await provider.subtle.importKey('pkcs8', _pkcs8Der(keyPem), ECDSA_P256_ALGORITHM, true, ['sign']);
    publicKeySpki = _spkiDer(keyPem);
  } catch (error) {
    if (error instanceof LanTlsError) throw error;
    _fail(LAN_TLS_CODES.GENERATE_FAILED);
  }
  let certificate;
  try {
    certificate = await x509.X509CertificateGenerator.createSelfSigned({
      name: `CN=${_commonName(hostname)}`,
      keys: { privateKey, publicKey: publicKeySpki },
      serialNumber: _positiveRandomSerialHex(),
      notBefore,
      notAfter,
      signingAlgorithm: ECDSA_SHA256_ALGORITHM,
      extensions: [
        // cA=false with pathLength OMITTED: this leaf is not an authority and never signs another
        // certificate (the native lead leaf's measured constraint).
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(flags.digitalSignature | flags.keyEncipherment, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
        new x509.SubjectAlternativeNameExtension(_generalNames(x509, sans), false),
      ],
    }, provider);
  } catch (error) {
    if (error instanceof LanTlsError) throw error;
    _fail(LAN_TLS_CODES.GENERATE_FAILED);
  }
  return certificate.toString('pem');
}

// A brand-new P-256 key as PKCS#8 PEM — minted ONLY when no usable stored key exists, which
// is the only event that can move a peer's SPKI pin.
async function _mintKey() {
  const provider = _nativeCryptoProvider();
  let keys;
  try {
    keys = await provider.subtle.generateKey(ECDSA_P256_ALGORITHM, true, ['sign', 'verify']);
  } catch (error) {
    if (error instanceof LanTlsError) throw error;
    _fail(LAN_TLS_CODES.GENERATE_FAILED);
  }
  return _exportPkcs8Pem(keys.privateKey);
}

// A fresh pair: mint a key, then issue its certificate through the one issuance path above.
async function _generateMaterial({ sans, hostname, now }) {
  const keyPem = await _mintKey();
  return { certPem: await _issueCertificate({ keyPem, sans, hostname, now }), keyPem };
}

/**
 * `sha256` of a certificate's public key in SPKI DER, lowercase hex — the value peers pin.
 * `new X509Certificate(...).publicKey.export({type:'spki',format:'der'})` is the only spelling every
 * tool agrees with (the certificate's `pubkey` is the raw EC point, not SPKI).
 *
 * Accepts a PEM string, DER bytes or an already-parsed `X509Certificate` (this branch's spelling
 * of one helper — there is exactly one SPKI hash function in the tree; main's `certificateSpkiSha256`
 * in lib/peer-transport.js is a thin alias of this value).
 *
 * @param {string|Buffer|Uint8Array|crypto.X509Certificate} certPemOrDer
 * @returns {string} 64 lowercase hex characters
 */
function spkiSha256(certPemOrDer) {
  let certificate;
  try {
    certificate = certPemOrDer instanceof crypto.X509Certificate
      ? certPemOrDer
      : new crypto.X509Certificate(certPemOrDer);
  } catch {
    _fail(LAN_TLS_CODES.INPUT_INVALID);
  }
  return crypto
    .createHash('sha256')
    .update(certificate.publicKey.export({ type: 'spki', format: 'der' }))
    .digest('hex');
}

// --- stored material -------------------------------------------------------------------------

// A stored file is only a candidate if it is a regular, non-symlink file this user owns and nobody
// else can read; anything else is regenerated instead of trusted.
//
// Every check here is ASYNC on purpose: this module is called from the boot path, and the two
// blocking writes it does make are the bounded, fsync'd pair in `syncWritePrivateFileExclusive`
// (the brevity of a fresh 0600 file is what that helper is for). A stat, a read, a mkdir, a
// rename and a cleanup are all available as promises, so they are.
async function _isOwnedPrivateFile(filePath) {
  let stat;
  try {
    stat = await fs.promises.lstat(filePath);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return false;
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
  return (stat.mode & 0o077) === 0;
}

// The stored file as the decision below needs to see it: `missing` (nothing there), `unsafe` (a
// symlink, not a regular file, another uid, or group/other-readable) is a distinct state on purpose,
// because it is a DIFFERENT reason in the log line than a file that simply cannot be read.
async function _readOwnedFile(filePath) {
  try {
    await fs.promises.lstat(filePath);
  } catch {
    return { state: 'missing' };
  }
  if (!await _isOwnedPrivateFile(filePath)) return { state: 'unsafe' };
  try {
    return { state: 'ok', text: await fs.promises.readFile(filePath, 'utf8') };
  } catch {
    return { state: 'unreadable' };
  }
}

function _parsedOrNull(parse) {
  try {
    return parse();
  } catch {
    return null;
  }
}

// The private key must still be a usable P-256 key, or the pair is not reusable as-is.
function _isUsablePrivateKey(keyPem) {
  return _parsedOrNull(() => crypto.createPrivateKey(keyPem)) !== null;
}

// `sha256(SPKI DER)` of a PEM PRIVATE key's public half — the same value `spkiSha256` computes from a
// certificate, so a certificate and a key can be compared byte-for-byte as a PAIR.
function _spkiSha256OfKey(keyPem) {
  const der = crypto.createPublicKey(keyPem).export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(der).digest('hex');
}

function _keyMintReason(keyFile) {
  if (keyFile.state === 'missing') return LAN_TLS_MINT_REASONS.KEY_MISSING;
  if (keyFile.state === 'unsafe') return LAN_TLS_MINT_REASONS.KEY_UNSAFE;
  // unreadable or unparsable: both mean "these bytes cannot sign anything".
  return LAN_TLS_MINT_REASONS.KEY_UNPARSABLE;
}

/**
 * Decide what the stored directory offers, WITHOUT writing anything.
 *
 * Returns `{ reason, storedSans, keyPem, keyReusable, certPem, fingerprint }`:
 *   - `reason === ''` — the stored pair is returned as-is (`certPem`/`keyPem`/`fingerprint` set);
 *   - otherwise `reason` is the LAN_TLS_MINT_REASONS value explaining why not, `storedSans` is how
 *     many canonical SAN tokens the stored certificate carried (0 when there was no readable one),
 *     and `keyPem`/`keyReusable` say whether a valid stored key survives to sign the re-issue.
 *
 * Precedence is deliberate — the FIRST thing wrong with the stored material is the one reported:
 * a missing/unreadable certificate, then an unusable key, then a certificate that is not this key's
 * pair, then the renewal window. The SAN set is NOT in that list: a stored certificate whose
 * SANs differ from the requested set is returned as-is, because the SAN is informational and
 * re-issuing on it would move every peer's pinned fingerprint for nothing. Whenever the reason is not
 * a key reason the stored key is reused.
 */
async function _readStoredMaterial(paths, { now }) {
  const certFile = await _readOwnedFile(paths.certPath);
  const cert = certFile.state === 'ok'
    ? _parsedOrNull(() => new crypto.X509Certificate(certFile.text))
    : null;
  const storedSans = cert ? _parseSubjectAltNames(cert.subjectAltName) : [];
  const keyFile = await _readOwnedFile(paths.keyPath);
  const keyPem = keyFile.state === 'ok' && _isUsablePrivateKey(keyFile.text) ? keyFile.text : null;

  // The two files must be a PAIR, not merely two individually valid files: a full regeneration
  // writes the new key first and renames the certificate last, so a crash in between leaves the OLD
  // certificate beside a NEW key. Trusting it would hand the listener a key that its certificate
  // does not certify (the https server then fails or serves an identity nobody can verify).
  const paired = Boolean(cert && keyPem && spkiSha256(certFile.text) === _spkiSha256OfKey(keyPem));
  // No `_sameSans(storedSans, wanted)` term here on purpose — the wanted SAN set decides what a
  // NEW certificate carries, never whether a good stored one is kept.
  const reusable = paired && Date.parse(cert.validTo) - now >= LAN_TLS_RENEW_BEFORE_MS;
  if (reusable) {
    return {
      reason: '',
      storedSans: storedSans.length,
      keyPem,
      keyReusable: true,
      certPem: certFile.text,
      fingerprint: certificateFingerprint(certFile.text),
    };
  }

  let reason;
  if (certFile.state === 'missing') reason = LAN_TLS_MINT_REASONS.NO_STORED_CERT;
  else if (!cert) reason = LAN_TLS_MINT_REASONS.CERT_UNREADABLE;
  else if (!keyPem) reason = _keyMintReason(keyFile);
  else if (!paired) reason = LAN_TLS_MINT_REASONS.KEY_CERT_MISMATCH;
  else reason = LAN_TLS_MINT_REASONS.RENEW_DUE;
  return {
    reason,
    storedSans: storedSans.length,
    keyPem,
    keyReusable: Boolean(keyPem),
    certPem: null,
    fingerprint: null,
  };
}

// `writeKey` is false for a re-issue over a stored key: the key file is left byte-for-byte and
// inode-for-inode alone, so nothing about this box's identity moves.
async function _writeStoredMaterial(paths, material, { writeKey = true } = {}) {
  await fs.promises.mkdir(paths.dir, { recursive: true, mode: 0o700 });
  const suffix = `.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const certTemp = `${paths.certPath}${suffix}`;
  const keyTemp = writeKey ? `${paths.keyPath}${suffix}` : null;
  try {
    const certWrite = syncWritePrivateFileExclusive(certTemp, material.certPem, { code: LAN_TLS_CODES.WRITE_FAILED });
    if (!certWrite?.ok) _fail(LAN_TLS_CODES.WRITE_FAILED);
    if (keyTemp) {
      const keyWrite = syncWritePrivateFileExclusive(keyTemp, material.keyPem, { code: LAN_TLS_CODES.WRITE_FAILED });
      if (!keyWrite?.ok) _fail(LAN_TLS_CODES.WRITE_FAILED);
      // KEY FIRST, then the certificate: a crash between the two renames leaves the OLD certificate
      // beside a new key, which the next call re-issues on that key instead of trusting a
      // half-replaced pair (crash safety).
      await fs.promises.rename(keyTemp, paths.keyPath);
    }
    await fs.promises.rename(certTemp, paths.certPath);
  } catch (error) {
    for (const temp of [keyTemp, certTemp]) {
      if (!temp) continue;
      try { await fs.promises.rm(temp, { force: true }); } catch { /* expected: the temp file is a partial write being discarded; a failure to remove it changes no published byte. */ }
    }
    if (error instanceof LanTlsError) throw error;
    _fail(LAN_TLS_CODES.WRITE_FAILED);
  }
}

// ONE line per mint, in the module's own `[lan-tls]` style, carrying counts only — never an address.
// Without this line a boot that mints although the SAN set was identical leaves no trace; with it
// the occurrence names itself. (Since only a real re-issue — renewal, a broken cert, a broken key —
// reaches this line at all, so every entry here names a genuine identity event.)
function _logMint({ reason, keyReused, wantedSans, storedSans }) {
  console.warn(`[lan-tls] minted reason=${reason} keyReused=${keyReused} sans=${wantedSans} storedSans=${storedSans}`);
}

/**
 * Ensure the LAN leaf for exactly this address set, on disk, and return it.
 *
 * Idempotent and deterministic: the stored pair is returned whenever the stored certificate parses,
 * belongs to the stored key and is outside the renewal window — WHATEVER the requested address set
 * ("an unchanged set reuses it"; a changed set does not re-issue either). A certificate
 * that is missing, unparseable, not the stored key's pair, or expiring inside the renewal window is
 * re-issued ON THE STORED KEY, so the SPKI the pool pins does not move; a new key is minted only
 * when no usable stored key exists. The return value says which happened: `keyReused` (true
 * whenever the returned private key is the stored one), `reissued` (true whenever this call issued the
 * returned certificate — equivalently `mintReason !== ''`) and `mintReason` ('' when the stored pair
 * was returned, otherwise the LAN_TLS_MINT_REASONS value for why). `sans` is read back OUT of the
 * returned certificate, so a caller never mistakes the wanted set for what is on disk.
 *
 * @param {{dataDir:string, ips?:string[], hostname?:string, now?:number}} input
 * @returns {Promise<{certPem:string, keyPem:string, fingerprint:string, spki:string, sans:string[],
 *   keyReused:boolean, reissued:boolean, mintReason:string}>}
 */
async function ensureLanTlsMaterial({ dataDir, ips, hostname, now = Date.now() } = {}) {
  const paths = lanTlsPaths(dataDir);
  const wanted = lanTlsSans({ ips, hostname });
  if (!wanted.length) _fail(LAN_TLS_CODES.INPUT_INVALID);
  const stamp = Number.isFinite(now) ? now : Date.now();
  const stored = await _readStoredMaterial(paths, { now: stamp });

  if (stored.reason === '') {
    return {
      certPem: stored.certPem,
      keyPem: stored.keyPem,
      fingerprint: stored.fingerprint,
      spki: spkiSha256(stored.certPem),
      sans: _certificateSans(stored.certPem),
      keyReused: true,
      reissued: false,
      mintReason: '',
    };
  }

  // The key survives unless the stored one is unusable; only then is a new one minted.
  const keyPem = stored.keyReusable ? stored.keyPem : await _mintKey();
  const certPem = await _issueCertificate({ keyPem, sans: wanted, hostname, now: stamp });
  await _writeStoredMaterial(paths, { certPem, keyPem }, { writeKey: !stored.keyReusable });
  _logMint({
    reason: stored.reason,
    keyReused: stored.keyReusable,
    wantedSans: wanted.length,
    storedSans: stored.storedSans,
  });
  return {
    certPem,
    keyPem,
    fingerprint: certificateFingerprint(certPem),
    spki: spkiSha256(certPem),
    sans: _certificateSans(certPem),
    keyReused: stored.keyReusable,
    reissued: true,
    mintReason: stored.reason,
  };
}

module.exports = {
  LAN_TLS_CODES,
  LAN_TLS_MINT_REASONS,
  LAN_TLS_DIR_NAME,
  LAN_TLS_VALIDITY_DAYS,
  LAN_TLS_RENEW_BEFORE_DAYS,
  LanTlsError,
  lanTlsDir,
  lanTlsPaths,
  lanTlsSans,
  spkiSha256,
  ensureLanTlsMaterial,
};
