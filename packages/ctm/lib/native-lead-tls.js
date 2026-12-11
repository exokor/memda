'use strict';

// The private local certificate authority and leaf issuance used by the native
// Claude lead transport.
//
// What this module is: a LEAF library. It is called by the existing launch-plan worker (crypto and
// private-file writes run off CTM's main loop) and, later, by the same proxy child. It owns
//
//   * the one local authority at `<dataDir>/native-lead-tls/authority.json` — a single 0600 regular
//     file holding the matching CA cert/key pair and the server leaf cert/key pair, published
//     atomically and never replaced once present (an expired or malformed authority fails
//     closed and needs an explicit, reviewed replacement, never an in-place rewrite);
//   * deterministic per-owner private paths under `<dataDir>/native-lead-settings/...`;
//   * fresh client leaf issuance per preparation ("Each preparation generates a fresh client
//     key/certificate").
//
// What it is NOT: it has no require-time I/O, never mutates a shared crypto provider, never shells
// out to OpenSSL, never disables trust, and never puts a PEM or a filesystem path into an error
// message — the private key is the credential, so a diagnostic must not be able to carry it.
//
// Certificate profile is fixed and was validated against the real installed CLI:
// P-256 ECDSA with SHA-256, a positive random 128-bit serial, a 3650-day validity policy, CA
// basicConstraints cA=true/pathLen=0 with keyCertSign+cRLSign and no leaf-only EKU, server leaf
// cA=false with pathLength OMITTED plus digitalSignature/serverAuth/SAN IP 127.0.0.1, client leaf
// cA=false with pathLength OMITTED plus digitalSignature/clientAuth. The profile is explicit that a leaf
// carrying pathLength=0 failed in the real CLI even though `openssl verify` accepted it, so the
// omission is a required property and is asserted on load, not merely produced on generation.
//
// `@peculiar/x509` is pinned at 1.14.3 as a DIRECT dependency. It is required lazily (one literal
// specifier inside a loader function) so that a caller which only needs the deterministic path or
// validation-entry helpers — the host settings client, for instance — does not pull the x509/tsyringe
// stack onto CTM's main thread. The library's CJS entry already requires `reflect-metadata`; the
// native provider (`crypto.webcrypto`) is passed explicitly to every generator call rather than
// installed into its global `CryptoProvider` singleton, so no other consumer of that package can
// observe a provider change made here.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isWritableOnlyByOwner } = require('@memda/shared/owner-write-safety');

// --- fixed, public vocabulary ---------------------------------------------------------------

const NATIVE_LEAD_TLS_DIR_NAME = 'native-lead-tls';
const NATIVE_LEAD_SETTINGS_DIR_NAME = 'native-lead-settings';
// One fixed file name for both the published authority and the candidate link inside a
// parent-reserved candidate directory, so the host's cleanup allowlist is a single literal.
const NATIVE_LEAD_AUTHORITY_FILE_NAME = 'authority.json';
const NATIVE_LEAD_AUTHORITY_VERSION = 1;
// The validity policy constant. Ten years is an explicit local policy, not a renewal
// protocol; expiry fails closed.
const NATIVE_TLS_VALIDITY_DAYS = 3650;
// A conservative private-format budget, not a measured size claim. The bundle is four PEM
// blocks and a fingerprint; anything above this is refused rather than parsed.
const MAX_NATIVE_LEAD_AUTHORITY_BYTES = 64 * 1024;
const NATIVE_LEAD_ATTEMPT_DIR_PREFIX = 'launch-';
const NATIVE_LEAD_OWNER_FILE_NAME = 'owner.json';
const NATIVE_LEAD_SETTINGS_FILE_NAME = 'settings.json';
const NATIVE_LEAD_CA_FILE_NAME = 'ca.pem';
const NATIVE_LEAD_CLIENT_CERT_FILE_NAME = 'client-cert.pem';
const NATIVE_LEAD_CLIENT_KEY_FILE_NAME = 'client-key.pem';
// The complete fixed file allowlist of one private attempt directory. Anything else in there
// is not ours and must never be removed by the guarded cleanup.
const NATIVE_LEAD_ATTEMPT_FILES = Object.freeze([
  NATIVE_LEAD_OWNER_FILE_NAME,
  NATIVE_LEAD_SETTINGS_FILE_NAME,
  NATIVE_LEAD_CA_FILE_NAME,
  NATIVE_LEAD_CLIENT_CERT_FILE_NAME,
  NATIVE_LEAD_CLIENT_KEY_FILE_NAME,
]);
const NATIVE_LEAD_OWNER_MAX_BYTES = 4 * 1024;
const LOOPBACK_ADDRESS = '127.0.0.1';
const CA_COMMON_NAME = 'CTM Native Lead Local CA';
const SERVER_COMMON_NAME = 'CTM Native Lead Server';
const CLIENT_COMMON_NAME = 'CTM Native Lead Client';
// A single documented clock-skew allowance for notBefore. It exists so a certificate minted a
// moment before a clock correction is still usable; it is never applied to notAfter (an expired
// authority must fail closed).
const NATIVE_LEAD_CLOCK_SKEW_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// A settings ref is a public 32-lowercase-hex resource locator, never authority.
const SETTINGS_REF_PATTERN = /^[0-9a-f]{32}$/;
const ECDSA_P256_ALGORITHM = Object.freeze({ name: 'ECDSA', namedCurve: 'P-256' });
const ECDSA_SHA256_ALGORITHM = Object.freeze({ name: 'ECDSA', hash: 'SHA-256' });

// O_NOFOLLOW where the platform has it (every POSIX target this ships on). On a platform without
// it the descriptor checks below are still the authoritative gate; the flag only closes the
// replace-between-lstat-and-open window earlier.
const O_NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

// Static typed codes. Every message below is a fixed string: no caller value, PEM, path or key
// material is ever interpolated.
const NATIVE_LEAD_TLS_CODES = Object.freeze({
  INPUT_INVALID: 'native_tls_input_invalid',
  OWNER_INVALID: 'native_lead_owner_invalid',
  REF_INVALID: 'native_lead_settings_ref_invalid',
  PROVIDER_UNAVAILABLE: 'native_tls_provider_unavailable',
  AUTHORITY_MISSING: 'native_tls_authority_missing',
  AUTHORITY_INVALID: 'native_tls_authority_invalid',
  AUTHORITY_EXPIRED: 'native_tls_authority_expired',
  AUTHORITY_CANDIDATE_INVALID: 'native_tls_authority_candidate_invalid',
  AUTHORITY_PUBLISH_FAILED: 'native_tls_authority_publish_failed',
  AUTHORITY_READ_FAILED: 'native_tls_authority_read_failed',
  CLIENT_ISSUE_FAILED: 'native_tls_client_issue_failed',
  PRIVATE_PATH_INVALID: 'native_tls_private_path_invalid',
});

class NativeLeadTlsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'NativeLeadTlsError';
    this.code = code;
  }
}

function _fail(code) {
  throw new NativeLeadTlsError(code, `native lead tls operation failed: ${code}`);
}

// --- small pure helpers ---------------------------------------------------------------------

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// A bounded, path-safe identifier: no separator, no control byte, no dot segment, bounded length.
// Mirrors (and tightens) the identifier check lib/session-create/lead-route-launch.js already
// applies to providerThreadId before it may ride an owner union.
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9._:@+-]{1,200}$/;

function isSafeIdentifier(value, { maxLength = 200, allowEmpty = false } = {}) {
  if (typeof value !== 'string') return false;
  if (value === '') return allowEmpty;
  if (value.length > maxLength) return false;
  if (value === '.' || value === '..') return false;
  if (value.includes('/') || value.includes('\\')) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  return true;
}

/**
 * The immutable three-part native owner union carried on every private attempt:
 * `{ctmSessionId, processGeneration, providerThreadId}`. Identifiers are bounded safe text and the
 * generation is a positive safe integer, so no caller-supplied value can escape the attempt
 * directory layout or smuggle a path separator into a file name.
 * @throws {NativeLeadTlsError} code `native_lead_owner_invalid` (message carries no caller value)
 */
function validateNativeLeadOwner(owner) {
  if (!isPlainObject(owner)) _fail(NATIVE_LEAD_TLS_CODES.OWNER_INVALID);
  const ctmSessionId = owner.ctmSessionId;
  const processGeneration = owner.processGeneration;
  const providerThreadId = owner.providerThreadId;
  if (!isSafeIdentifier(ctmSessionId, { maxLength: 200 })) _fail(NATIVE_LEAD_TLS_CODES.OWNER_INVALID);
  if (!SAFE_IDENTIFIER_PATTERN.test(ctmSessionId)) _fail(NATIVE_LEAD_TLS_CODES.OWNER_INVALID);
  if (!Number.isSafeInteger(processGeneration) || processGeneration < 1) _fail(NATIVE_LEAD_TLS_CODES.OWNER_INVALID);
  if (!isSafeIdentifier(providerThreadId, { maxLength: 256 })) _fail(NATIVE_LEAD_TLS_CODES.OWNER_INVALID);
  return Object.freeze({ ctmSessionId, processGeneration, providerThreadId });
}

/**
 * A public settings reference is exactly 32 lowercase hex characters. It is a resource
 * locator, never a credential and never a substitute for the client certificate.
 */
function isValidNativeLeadSettingsRef(settingsRef) {
  return typeof settingsRef === 'string' && SETTINGS_REF_PATTERN.test(settingsRef);
}

function assertNativeLeadSettingsRef(settingsRef) {
  if (!isValidNativeLeadSettingsRef(settingsRef)) _fail(NATIVE_LEAD_TLS_CODES.REF_INVALID);
  return settingsRef;
}

/** `sha256(ctmSessionId)` — the bounded hashed session segment of the private path. */
function nativeLeadOwnerHash(owner) {
  const validated = validateNativeLeadOwner(owner);
  return sha256Hex(validated.ctmSessionId);
}

// --- deterministic private paths ------------------------------------------------------------

function nativeLeadTlsDir(input = {}) {
  const { dataDir } = input;
  if (typeof dataDir !== 'string' || !dataDir) _fail(NATIVE_LEAD_TLS_CODES.INPUT_INVALID);
  return path.join(dataDir, NATIVE_LEAD_TLS_DIR_NAME);
}

/** `<dataDir>/native-lead-tls/authority.json` — the one published authority. */
function nativeLeadAuthorityPath(input = {}) {
  return path.join(nativeLeadTlsDir(input), NATIVE_LEAD_AUTHORITY_FILE_NAME);
}

/**
 * The parent-reserved, identity-captured candidate DIRECTORY under `native-lead-tls` named by the
 * same ref as the attempt. The worker fills `<candidate>/authority.json` synchronously, fsyncs it
 * and hard-links it to the published path; a loser loads the winner and removes only its own
 * candidate link.
 */
function nativeLeadAuthorityCandidateDir(input = {}) {
  const settingsRef = assertNativeLeadSettingsRef(input.settingsRef);
  return path.join(nativeLeadTlsDir(input), settingsRef);
}

function nativeLeadAuthorityCandidateFile(input = {}) {
  return path.join(nativeLeadAuthorityCandidateDir(input), NATIVE_LEAD_AUTHORITY_FILE_NAME);
}

function nativeLeadSettingsDir(input = {}) {
  const { dataDir } = input;
  if (typeof dataDir !== 'string' || !dataDir) _fail(NATIVE_LEAD_TLS_CODES.INPUT_INVALID);
  return path.join(dataDir, NATIVE_LEAD_SETTINGS_DIR_NAME);
}

/**
 * `dataDir/native-lead-settings/sha256(ctmSessionId)/<generation>/launch-<settingsRef>` — the one
 * private attempt directory for an owner and ref. Same generation replaced by a new launch gets a
 * NEW ref (and therefore a new directory); the old attempt is never reused.
 */
function nativeLeadAttemptDir(input = {}) {
  const { dataDir } = input;
  if (typeof dataDir !== 'string' || !dataDir) _fail(NATIVE_LEAD_TLS_CODES.INPUT_INVALID);
  const owner = validateNativeLeadOwner(input.owner);
  const settingsRef = assertNativeLeadSettingsRef(input.settingsRef);
  return path.join(
    nativeLeadSettingsDir({ dataDir }),
    nativeLeadOwnerHash(owner),
    String(owner.processGeneration),
    `${NATIVE_LEAD_ATTEMPT_DIR_PREFIX}${settingsRef}`,
  );
}

/**
 * The effective `--settings` file of one private attempt: the path the launcher's generated argv
 * points at, and the only private file the installed CLI reads on this carrier's behalf.
 */
function nativeLeadSettingsPath(input = {}) {
  return path.join(nativeLeadAttemptDir(input), NATIVE_LEAD_SETTINGS_FILE_NAME);
}

// --- filesystem primitives (private material only) -------------------------------------------

// The private tree is created and re-validated one segment at a time: an existing segment must be a
// real directory (never a symlink), owned by this uid, with no group/other permission bit. A
// generated descendant is therefore never reachable through a symlink.
function _assertPrivateDir(dirPath) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  if ((stat.mode & 0o077) !== 0) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  return stat;
}

function _mkPrivateDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { mode: 0o700 });
  } catch (error) {
    if (error?.code === 'EEXIST') return _assertPrivateDir(dirPath);
    _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  }
  return _assertPrivateDir(dirPath);
}

/**
 * The ORIGINAL application root (`dataDir`) is NOT chmod'd and is not required to be 0700: a real
 * install may hand this module a user- or system-created directory whose mode is 0755. What
 * is required is that it is a real directory owned by this uid that no OTHER user can write, since
 * group/other write is exactly what would let someone replace a generated descendant underneath us.
 */
function _assertPrivateRoot(dirPath) {
  let stat;
  try {
    stat = fs.lstatSync(dirPath);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  if (!isWritableOnlyByOwner(stat)) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  return stat;
}

/** Create (or accept) `dataDir/...` one 0700 segment at a time, refusing a symlinked ancestor. */
function _privateChain(dirPath, { dataDir } = {}) {
  if (typeof dirPath !== 'string' || !dirPath) _fail(NATIVE_LEAD_TLS_CODES.INPUT_INVALID);
  if (typeof dataDir !== 'string' || !dataDir) _fail(NATIVE_LEAD_TLS_CODES.INPUT_INVALID);
  const relative = path.relative(dataDir, dirPath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  }
  _assertPrivateRoot(dataDir);
  return { relative, dataDir };
}

/** Create (or accept) `dataDir/...` one 0700 segment at a time, refusing a symlinked ancestor. */
function ensureNativeLeadPrivateDir(dirPath, { dataDir } = {}) {
  const { relative } = _privateChain(dirPath, { dataDir });
  let current = dataDir;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    _mkPrivateDir(current);
  }
  return current;
}

/**
 * The READ-ONLY twin of {@link ensureNativeLeadPrivateDir}: prove that every GENERATED segment from
 * `dataDir` down to `dirPath` is a current-uid, non-symlink 0700 directory — without creating
 * anything. Used by the adoption path, which must never write just to validate.
 */
function assertNativeLeadPrivatePath(dirPath, { dataDir } = {}) {
  const { relative } = _privateChain(dirPath, { dataDir });
  let current = dataDir;
  let stat = null;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    stat = _assertPrivateDir(current);
  }
  return stat;
}

// Re-prove that `dirPath` is still the very object the caller captured. Used around an AWAITED
// operation: a generated directory replaced while crypto ran must never be written through, linked
// from, or cleaned up.
function _assertSamePrivateDir(dirPath, expected) {
  const stat = _assertPrivateDir(dirPath);
  if (Number(stat.dev) !== Number(expected.dev) || Number(stat.ino) !== Number(expected.ino)) {
    _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  }
  return stat;
}

function _assertPrivateRegularFile(filePath) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  if ((stat.mode & 0o077) !== 0) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  return stat;
}

// One bounded synchronous write, then fsync, then close. Synchronous on purpose: the worker's
// terminal message is a fence only if no write can still be outstanding behind it.
//
// `fs.writeSync` may complete SHORT. The loop below writes the whole bounded buffer or fails,
// so a truncated bundle can never be fsynced, linked or published as if it were complete.
function syncWritePrivateFileExclusive(filePath, contents, { code = NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID } = {}) {
  const buffer = Buffer.isBuffer(contents) ? contents : Buffer.from(String(contents), 'utf8');
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    let written = 0;
    while (written < buffer.length) {
      const chunk = fs.writeSync(fd, buffer, written, buffer.length - written, written);
      if (!Number.isInteger(chunk) || chunk <= 0) _fail(code);
      written += chunk;
    }
    fs.fsyncSync(fd);
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* expected: the write already failed and is reported through its own typed code; this close is only the last-resort handle release and cannot change that outcome. */ } }
    if (error?.code === 'EEXIST') return { ok: false, code: 'EEXIST' };
    if (error instanceof NativeLeadTlsError) throw error;
    _fail(code);
  }
  try { fs.closeSync(fd); } catch { /* expected: the fsync above already made the bytes durable, so a close failure cannot lose the write and has nothing actionable to report here. */ }
  return { ok: true };
}

/**
 * The deterministic snapshot seam shared by both private readers: after a bounded read, the descriptor
 * must still describe EXACTLY the file that was opened — same device/inode (a replacement), same size
 * and same mtime (a same-size mutation), same uid/mode (a permissions change). Pure, so the check is
 * unit-testable without a filesystem race or any real-time threshold.
 *
 * ctime is compared only while the link count is UNCHANGED. A hard-link count change moves ctime
 * by itself — unlinking a sibling link (macOS: nlink 2 -> 1, mtime equal, ctime different)
 * or creating one (Linux) rewrites the inode's ctime without touching the bytes or their mtime. That is
 * exactly the window the authority publisher occupies: it links the candidate to the authority
 * (`fs.linkSync(candidateFile, authorityPath)`) and then unlinks its own candidate link, so a reader
 * sitting between its two fstats sees only the link-count swap and would otherwise fail closed with
 * `native_tls_authority_invalid` on a file nobody modified. The nlink delta fully explains the ctime
 * delta, so the ctime comparison is skipped when nlink moved; dev, ino, size, mtimeMs, uid and mode are
 * still compared unconditionally, which keeps the same-size-write detection for the case that matters
 * (a rewrite that preserves mtime while nlink is unchanged).
 *
 * @returns {boolean} true when `after` is still the same, unmodified, correctly-permissioned file.
 */
function isSamePrivateFileSnapshot(opened, after) {
  if (!opened || !after) return false;
  const linkCountChanged = Number(after.nlink) !== Number(opened.nlink);
  return Number(after.dev) === Number(opened.dev)
    && Number(after.ino) === Number(opened.ino)
    && Number(after.size) === Number(opened.size)
    && Number(after.mtimeMs) === Number(opened.mtimeMs)
    && (linkCountChanged || Number(after.ctimeMs) === Number(opened.ctimeMs))
    && Number(after.uid) === Number(opened.uid)
    && Number(after.mode) === Number(opened.mode);
}

// A bounded read of one regular private file.
//
// The pathname lstat is only a fast refusal. The AUTHORITATIVE identity is the opened
// descriptor, which is why this read opens with O_NOFOLLOW and then re-checks regular-file type,
// owner, mode, size and the device/inode the lstat reported — a symlink or a file replaced between
// the two calls is refused instead of followed. A partial read is never returned as if it were
// whole, and a file that changed identity/size underneath the read is refused too.
function syncReadPrivateFileBounded(filePath, maxBytes) {
  const stat = _assertPrivateRegularFile(filePath);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || stat.size > maxBytes) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
    if (typeof process.getuid === 'function' && opened.uid !== process.getuid()) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
    if ((opened.mode & 0o077) !== 0) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
    if (opened.size > maxBytes) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
    if (Number(opened.dev) !== Number(stat.dev) || Number(opened.ino) !== Number(stat.ino)) {
      _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
    }
    const buffer = Buffer.alloc(opened.size);
    let read = 0;
    while (read < opened.size) {
      const chunk = fs.readSync(fd, buffer, read, opened.size - read, read);
      if (chunk <= 0) break;
      read += chunk;
    }
    if (read !== opened.size) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
    // The bytes must be the ones the descriptor described: a replace, a same-size mutation or a
    // permissions change underneath the read makes this a torn snapshot, so it is refused rather than
    // returned.
    const after = fs.fstatSync(fd);
    if (!isSamePrivateFileSnapshot(opened, after)) _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
    return buffer;
  } catch (error) {
    if (error instanceof NativeLeadTlsError) throw error;
    _fail(NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* expected: the read's outcome — a typed failure or its bounded bytes — is already decided before this close; releasing the handle is best-effort. */ } }
  }
  return Buffer.alloc(0);
}

// Directory fsync where the platform allows it: the authority link must not be observable before the
// bytes it names are durable. A platform that refuses to open a directory is not an error here —
// the file itself was already fsynced.
function _fsyncDirBestEffort(dirPath) {
  let fd = null;
  try {
    fd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(fd);
  } catch {
    /* expected: the directory fsync is a durability nicety on top of the file's own fsync, which already ran; a refusal here changes no published byte. */
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* expected: the directory handle is released at process exit at worst, and the caller's outcome was decided before this durability attempt. */ } }
  }
}

// --- crypto provider + x509 loader ------------------------------------------------------------

function _nativeCryptoProvider() {
  const provider = crypto.webcrypto;
  if (!provider || typeof provider.subtle !== 'object' || typeof provider.getRandomValues !== 'function') {
    _fail(NATIVE_LEAD_TLS_CODES.PROVIDER_UNAVAILABLE);
  }
  return provider;
}

// One literal specifier, resolved at first use: a caller that only needs a path helper or a
// validation entry point never loads the x509/tsyringe stack (see the module header).
function _x509() {
  try {
    // eslint-disable-next-line global-require
    return require('@peculiar/x509');
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.PROVIDER_UNAVAILABLE);
  }
  return null;
}

function _keyUsageFlags() {
  return _x509().KeyUsageFlags;
}

// A positive random 128-bit serial. The high bit is cleared so the DER INTEGER stays positive
// without a padding byte, and an all-zero draw (probability 2^-128) is replaced by a constant
// non-zero tail rather than retried, so the serial is always well-formed.
function _positiveRandomSerialHex() {
  const bytes = Buffer.from(crypto.randomBytes(16));
  bytes[0] &= 0x7f;
  if (bytes.every((value) => value === 0)) bytes[15] = 0x01;
  return bytes.toString('hex');
}

async function _generateP256KeyPair() {
  const provider = _nativeCryptoProvider();
  try {
    return await provider.subtle.generateKey(ECDSA_P256_ALGORITHM, true, ['sign', 'verify']);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.CLIENT_ISSUE_FAILED);
  }
  return null;
}

async function _exportPkcs8Pem(cryptoKey) {
  const provider = _nativeCryptoProvider();
  let der;
  try {
    der = await provider.subtle.exportKey('pkcs8', cryptoKey);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.CLIENT_ISSUE_FAILED);
  }
  return pemEncode('PRIVATE KEY', Buffer.from(der));
}

async function _importSigningKey(pkcs8Pem) {
  const provider = _nativeCryptoProvider();
  const der = pemDecodeBody(pkcs8Pem);
  if (!der) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  try {
    return await provider.subtle.importKey('pkcs8', der, ECDSA_P256_ALGORITHM, false, ['sign']);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  }
  return null;
}

// --- PEM helpers ------------------------------------------------------------------------------

function pemEncode(label, derBuffer) {
  const body = Buffer.from(derBuffer).toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '');
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

function pemDecodeBody(pemText) {
  if (typeof pemText !== 'string') return null;
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([A-Za-z0-9+/=\s]+)-----END \1-----/.exec(pemText);
  if (!match) return null;
  const decoded = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  return decoded.length ? decoded : null;
}

function pemLabel(pemText) {
  if (typeof pemText !== 'string') return '';
  const match = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(pemText);
  return match ? match[1] : '';
}

// --- certificate chain inspection (node:crypto authoritative, @peculiar for pathLength) -------

function _readCertificate(pemText) {
  if (typeof pemText !== 'string' || pemLabel(pemText) !== 'CERTIFICATE') _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  try {
    return new crypto.X509Certificate(pemText);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  }
  return null;
}

function _peculiarCertificate(pemText) {
  try {
    return new (_x509().X509Certificate)(pemText);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  }
  return null;
}

// BasicConstraints as the x509 library parses it. `pathLength === undefined` is the positive proof
// that the extension OMITS pathLength — the property measured as load-bearing in the real CLI,
// which `openssl verify` alone did not catch.
function _basicConstraints(pemText) {
  const x509 = _x509();
  const parsed = _peculiarCertificate(pemText);
  const extension = parsed.getExtension(x509.BasicConstraintsExtension);
  if (!extension) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  return { ca: extension.ca === true, pathLength: extension.pathLength };
}

function _keyUsageMask(pemText) {
  const x509 = _x509();
  const parsed = _peculiarCertificate(pemText);
  const extension = parsed.getExtension(x509.KeyUsagesExtension);
  if (!extension) return 0;
  return Number(extension.usages) || 0;
}

function _extendedKeyUsages(pemText) {
  const x509 = _x509();
  const parsed = _peculiarCertificate(pemText);
  const extension = parsed.getExtension(x509.ExtendedKeyUsageExtension);
  if (!extension) return [];
  return (extension.usages || []).map((usage) => String(usage));
}

// SPKI comparison is how a private key is proven to belong to a certificate: export the public half
// the key implies and compare its DER with the certificate's own SubjectPublicKeyInfo. A bare
// "both parse" check would accept a mismatched pair.
function _privateKeyMatchesCertificate(privateKeyPem, certificatePem) {
  let derived;
  let certificate;
  try {
    derived = crypto.createPublicKey({ key: privateKeyPem, format: 'pem' }).export({ type: 'spki', format: 'der' });
    certificate = crypto.createPublicKey({ key: certificatePem, format: 'pem' }).export({ type: 'spki', format: 'der' });
  } catch {
    return false;
  }
  return Buffer.from(derived).equals(Buffer.from(certificate));
}

/**
 * Is `certificatePem` actually issued BY `caPem`?
 *
 * Both halves matter: the issuer DISTINGUISHED NAME must equal the CA's subject (a missing issuer
 * is silently skipped by the vendor generator, which produces a signed leaf with an
 * EMPTY issuer — a chain that verifies by signature but does not chain), and the signature must
 * verify under the CA's public key.
 */
function _isIssuedBy(certificatePem, caPem) {
  let certificate;
  let ca;
  try {
    certificate = _readCertificate(certificatePem);
    ca = _readCertificate(caPem);
  } catch {
    return false;
  }
  if (typeof certificate.issuer !== 'string' || !certificate.issuer) return false;
  if (typeof ca.subject !== 'string' || !ca.subject) return false;
  if (certificate.issuer !== ca.subject) return false;
  return _verifies(certificate, ca.publicKey);
}

function _isWithinValidity(certificate, now, { notBeforeSlackMs = 0 } = {}) {
  const notBefore = Date.parse(certificate.validFrom);
  const notAfter = Date.parse(certificate.validTo);
  if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter)) return false;
  if (now + notBeforeSlackMs < notBefore) return false;
  return now <= notAfter;
}

/** Hex SHA-256 of a certificate's DER — the public fingerprint bound to an owner. */
function certificateFingerprint(certificateOrPem) {
  let der = null;
  if (Buffer.isBuffer(certificateOrPem) || certificateOrPem instanceof Uint8Array) der = Buffer.from(certificateOrPem);
  else {
    const parsed = _readCertificate(certificateOrPem);
    der = Buffer.from(parsed.raw);
  }
  if (!der || !der.length) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  return sha256Hex(der);
}

// --- authority bundle -------------------------------------------------------------------------

// The internal object the worker/proxy exchanges. It carries private key material BY DESIGN (the
// worker needs caKeyPem to sign a client leaf); it is never a DTO that crosses a public boundary.
function _authorityFromBundle(bundle) {
  return Object.freeze({
    version: NATIVE_LEAD_AUTHORITY_VERSION,
    caPem: bundle.caPem,
    caKeyPem: bundle.caKeyPem,
    serverCertPem: bundle.serverCertPem,
    serverKeyPem: bundle.serverKeyPem,
    authorityFingerprint: certificateFingerprint(bundle.caPem),
  });
}

/**
 * Validate a serialized authority bundle: matching key/certificate halves, a CA signature on both
 * leaves, required CA/server roles, the leaf pathLength omission, current validity and the exact
 * loopback server SAN. Trust is never disabled and a failing bundle is refused outright.
 * @throws {NativeLeadTlsError} `native_tls_authority_invalid` | `native_tls_authority_expired`
 */
function validateNativeLeadAuthorityBundle(bundle, { now = Date.now() } = {}) {
  if (!isPlainObject(bundle) || bundle.version !== NATIVE_LEAD_AUTHORITY_VERSION) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  for (const field of ['caPem', 'caKeyPem', 'serverCertPem', 'serverKeyPem']) {
    if (typeof bundle[field] !== 'string' || !bundle[field]) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  }
  if (pemLabel(bundle.caPem) !== 'CERTIFICATE' || pemLabel(bundle.serverCertPem) !== 'CERTIFICATE') _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  if (pemLabel(bundle.caKeyPem) !== 'PRIVATE KEY' || pemLabel(bundle.serverKeyPem) !== 'PRIVATE KEY') _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  if (!pemDecodeBody(bundle.caKeyPem) || !pemDecodeBody(bundle.serverKeyPem)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);

  const ca = _readCertificate(bundle.caPem);
  const server = _readCertificate(bundle.serverCertPem);
  const caConstraints = _basicConstraints(bundle.caPem);
  const serverConstraints = _basicConstraints(bundle.serverCertPem);
  const flags = _keyUsageFlags();

  // CA role: self-signed, cA=true with pathLen=0, keyCertSign+cRLSign, and NO leaf-only EKU.
  if (caConstraints.ca !== true || caConstraints.pathLength !== 0) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  const caUsage = _keyUsageMask(bundle.caPem);
  if ((caUsage & flags.keyCertSign) === 0 || (caUsage & flags.cRLSign) === 0) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  if (_extendedKeyUsages(bundle.caPem).length !== 0) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  if (!_verifies(ca, ca.publicKey)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);

  // Server role: signed by THIS CA, cA=false with pathLength OMITTED, digitalSignature, serverAuth
  // EKU and the exact loopback SAN. No client/server role may be interchangeable.
  if (serverConstraints.ca !== false || serverConstraints.pathLength !== undefined) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  const serverUsage = _keyUsageMask(bundle.serverCertPem);
  if ((serverUsage & flags.digitalSignature) === 0) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  const serverEku = _extendedKeyUsages(bundle.serverCertPem);
  if (!serverEku.includes('1.3.6.1.5.5.7.3.1')) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  if (serverEku.includes('1.3.6.1.5.5.7.3.2')) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  if (!_verifies(server, ca.publicKey)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  let sanOk = false;
  // node:crypto `X509Certificate#checkIP` returns the MATCHED IP STRING (`undefined` when
  // there is no match) — it is not a boolean, so comparing it with `true` refused every valid
  // authority. Compare against the exact expected loopback address.
  try { sanOk = server.checkIP(LOOPBACK_ADDRESS) === LOOPBACK_ADDRESS; } catch { sanOk = false; }
  if (!sanOk) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);

  if (!_privateKeyMatchesCertificate(bundle.caKeyPem, bundle.caPem)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  if (!_privateKeyMatchesCertificate(bundle.serverKeyPem, bundle.serverCertPem)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);

  if (!_isWithinValidity(ca, now)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_EXPIRED);
  if (!_isWithinValidity(server, now)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_EXPIRED);

  return _authorityFromBundle(bundle);
}

function _verifies(certificate, publicKey) {
  try {
    return certificate.verify(publicKey) === true;
  } catch {
    return false;
  }
}

/**
 * Validate one issued CLIENT leaf under the CA it claims.
 *
 * Every property is required, in both directions: `clientAuth` EKU and no `serverAuth`, cA=false
 * with pathLength OMITTED, digitalSignature, current validity, and an issuer chain that really
 * names `caPem` — issuer DN equality plus a signature under the CA's public key. Nothing is repaired
 * and trust is never disabled.
 *
 * @returns {{fingerprint:string}}
 * @throws {NativeLeadTlsError} `native_tls_authority_invalid` | `native_tls_authority_expired`
 */
function validateNativeLeadClientCertificate({ certPem, caPem, now = Date.now() } = {}) {
  if (typeof certPem !== 'string' || !certPem || typeof caPem !== 'string' || !caPem) {
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  }
  if (pemLabel(certPem) !== 'CERTIFICATE' || pemLabel(caPem) !== 'CERTIFICATE') {
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  }
  const constraints = _basicConstraints(certPem);
  if (constraints.ca !== false || constraints.pathLength !== undefined) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  const flags = _keyUsageFlags();
  if ((_keyUsageMask(certPem) & flags.digitalSignature) === 0) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  const eku = _extendedKeyUsages(certPem);
  if (!eku.includes('1.3.6.1.5.5.7.3.2')) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  if (eku.includes('1.3.6.1.5.5.7.3.1')) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  if (!_isIssuedBy(certPem, caPem)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  const certificate = _readCertificate(certPem);
  if (!_isWithinValidity(certificate, now)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_EXPIRED);
  return Object.freeze({ fingerprint: certificateFingerprint(certPem) });
}

function serializeNativeLeadAuthorityBundle(authority) {
  const bundle = {
    version: NATIVE_LEAD_AUTHORITY_VERSION,
    caPem: authority.caPem,
    caKeyPem: authority.caKeyPem,
    serverCertPem: authority.serverCertPem,
    serverKeyPem: authority.serverKeyPem,
    authorityFingerprint: authority.authorityFingerprint,
  };
  const text = `${JSON.stringify(bundle, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > MAX_NATIVE_LEAD_AUTHORITY_BYTES) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_PUBLISH_FAILED);
  return text;
}

/**
 * The public, credential-free view of a loaded authority: the published path and the rederived CA
 * fingerprint. No PEM, no key, and no private path beyond the authority file itself ("Do not
 * expose bundle/PEMs in return DTOs").
 */
function describeNativeLeadAuthority(authority, { dataDir } = {}) {
  return Object.freeze({
    version: NATIVE_LEAD_AUTHORITY_VERSION,
    authorityFingerprint: String(authority?.authorityFingerprint || ''),
    authorityPath: typeof dataDir === 'string' && dataDir ? nativeLeadAuthorityPath({ dataDir }) : '',
  });
}

async function _generateAuthorityMaterial({ now }) {
  const x509 = _x509();
  const provider = _nativeCryptoProvider();
  const flags = _keyUsageFlags();
  const caNotAfter = new Date(now + NATIVE_TLS_VALIDITY_DAYS * DAY_MS);
  const notBefore = new Date(now - NATIVE_LEAD_CLOCK_SKEW_MS);

  let caKeys;
  let caCert;
  let serverKeys;
  let serverCert;
  try {
    caKeys = await provider.subtle.generateKey(ECDSA_P256_ALGORITHM, true, ['sign', 'verify']);
    caCert = await x509.X509CertificateGenerator.createSelfSigned({
      name: `CN=${CA_COMMON_NAME}`,
      keys: caKeys,
      serialNumber: _positiveRandomSerialHex(),
      notBefore,
      notAfter: caNotAfter,
      signingAlgorithm: ECDSA_SHA256_ALGORITHM,
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(flags.keyCertSign | flags.cRLSign, true),
      ],
    }, provider);

    serverKeys = await provider.subtle.generateKey(ECDSA_P256_ALGORITHM, true, ['sign', 'verify']);
    serverCert = await x509.X509CertificateGenerator.create({
      serialNumber: _positiveRandomSerialHex(),
      subject: `CN=${SERVER_COMMON_NAME}`,
      issuer: caCert.subjectName,
      notBefore,
      // Capped by the CA's own expiry: a leaf can never outlive the authority that signed it.
      notAfter: caNotAfter,
      publicKey: serverKeys.publicKey,
      signingKey: caKeys.privateKey,
      signingAlgorithm: ECDSA_SHA256_ALGORITHM,
      extensions: [
        // pathLength OMITTED on purpose: a leaf carrying pathLength=0 is refused
        // by the real CLI even though `openssl verify` accepts it.
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(flags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth], false),
        new x509.SubjectAlternativeNameExtension([new x509.GeneralName(x509.IP, LOOPBACK_ADDRESS)], false),
      ],
    }, provider);
  } catch (error) {
    if (error instanceof NativeLeadTlsError) throw error;
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_PUBLISH_FAILED);
  }

  return {
    version: NATIVE_LEAD_AUTHORITY_VERSION,
    caPem: caCert.toString('pem'),
    caKeyPem: await _exportPkcs8Pem(caKeys.privateKey),
    serverCertPem: serverCert.toString('pem'),
    serverKeyPem: await _exportPkcs8Pem(serverKeys.privateKey),
  };
}

/**
 * Load an EXISTING authority. Never creates, never repairs, never overwrites ("Do not
 * overwrite/recreate malformed or expired authority; fail closed").
 * @returns {Promise<{version:1,caPem:string,caKeyPem:string,serverCertPem:string,serverKeyPem:string,authorityFingerprint:string}>}
 */
async function loadNativeLeadAuthority({ dataDir, now = Date.now() } = {}) {
  const authorityPath = nativeLeadAuthorityPath({ dataDir });
  // Existence and safety are DIFFERENT answers: a missing authority is `_missing`, while an
  // authority that exists but is unsafe (symlink, wrong owner, widened mode) or unparseable is
  // `_invalid`. Both fail closed; only the first may legitimately be created by a later prepare.
  //
  // The EXISTING-authority fast path used to skip the generated-chain checks entirely. The root
  // and `native-lead-tls/` are validated READ-ONLY here, before the authority file is even read: a
  // widened or symlinked generated parent is INVALID (never "missing"), and nothing is ever repaired.
  const tlsDir = nativeLeadTlsDir({ dataDir });
  let tlsDirExists = true;
  try {
    fs.lstatSync(tlsDir);
  } catch {
    tlsDirExists = false;
  }
  // No `native-lead-tls/` at all means nothing was ever published here: that is the MISSING answer.
  if (!tlsDirExists) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_MISSING);
  try {
    _assertPrivateRoot(dataDir);
    _assertPrivateDir(tlsDir);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  }
  let exists = true;
  try {
    fs.lstatSync(authorityPath);
  } catch {
    exists = false;
  }
  if (!exists) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_MISSING);
  let text;
  try {
    text = syncReadPrivateFileBounded(authorityPath, MAX_NATIVE_LEAD_AUTHORITY_BYTES).toString('utf8');
  } catch (error) {
    // The file is there; anything that stopped us reading it (a symlink, a widened mode, a foreign
    // owner, a read error) is an INVALID authority, never a reason to create a replacement.
    void error;
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  }
  let bundle;
  try {
    bundle = JSON.parse(text);
  } catch {
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_INVALID);
  }
  // The stored fingerprint is NOT trusted: the value is rederived from caPem inside
  // validateNativeLeadAuthorityBundle, so a tampered field cannot become identity.
  return validateNativeLeadAuthorityBundle(bundle, { now });
}

// Remove exactly the candidate link we created, then the reserved directory itself if it is empty.
// Never a recursive delete, never a sibling, never `authority.json`.
// Removing this process's OWN candidate link. When the caller still holds the captured identity of
// the candidate directory it was handed, the identity is re-proved first: a directory that was
// replaced is never rmdir'd, and the replacement's contents are never touched.
function _removeOwnCandidateLink(candidateFile, candidateDir, candidateIdentity = null) {
  if (candidateIdentity) {
    let stat;
    try {
      stat = fs.lstatSync(candidateDir);
    } catch {
      return; // already gone: nothing of ours is left to remove.
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()
        || Number(stat.dev) !== Number(candidateIdentity.dev)
        || Number(stat.ino) !== Number(candidateIdentity.ino)) {
      return; // the candidate was replaced; the parent's identity-guarded cleanup owns whatever is there.
    }
  }
  try { fs.unlinkSync(candidateFile); } catch { /* expected: the link is ours and may already be gone; a refusal leaves the whole candidate DIRECTORY for the parent's identity-guarded cleanup, which re-checks dev/ino before removing. */ }
  try { fs.rmdirSync(candidateDir); } catch { /* expected: a non-empty or already-removed candidate directory is left for the parent's identity-guarded cleanup, which never recurses and never touches a sibling. */ }
}

/**
 * Ensure the one local authority exists, publishing it atomically if it does not.
 *
 * Publication is a same-directory fully-written candidate plus an exclusive hard link. A
 * concurrent loser gets EEXIST, loads and verifies the winner, and removes only its own candidate
 * link — it never touches the shared `authority.json`. An existing authority is loaded and verified;
 * a malformed or expired one fails closed rather than being replaced.
 *
 * @param {{dataDir:string,candidate?:string,now?:number}} input
 *   `candidate` is the parent-reserved, identity-captured empty directory under `native-lead-tls`.
 * @returns {Promise<{version:1,caPem:string,caKeyPem:string,serverCertPem:string,serverKeyPem:string,authorityFingerprint:string}>}
 */
async function ensureNativeLeadAuthority({ dataDir, candidate, now = Date.now() } = {}) {
  const authorityPath = nativeLeadAuthorityPath({ dataDir });
  let published = false;
  try {
    fs.lstatSync(authorityPath);
    published = true;
  } catch {
    published = false;
  }
  // An EXISTING authority is loaded and verified — never replaced, and never regenerated because it
  // happened to be unreadable, malformed or expired ("fail closed").
  if (published) return loadNativeLeadAuthority({ dataDir, now });

  if (typeof candidate !== 'string' || !candidate) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_CANDIDATE_INVALID);
  const tlsDir = nativeLeadTlsDir({ dataDir });
  const relative = path.relative(tlsDir, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_CANDIDATE_INVALID);
  _assertPrivateRoot(dataDir);
  _assertPrivateDir(tlsDir);
  // The candidate's identity is captured BEFORE the awaited crypto and re-proved after it (and again
  // before the link is removed), so a candidate replaced in the meantime is never written through,
  // linked from, or rmdir'd.
  const candidateIdentity = _assertPrivateDir(candidate);

  let material;
  try {
    material = await _generateAuthorityMaterial({ now });
  } catch (error) {
    if (error instanceof NativeLeadTlsError) throw error;
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_PUBLISH_FAILED);
  }
  _assertSamePrivateDir(candidate, candidateIdentity);
  // Validate what we are about to publish before publishing it: a generation bug must never become
  // a durable malformed authority that the next launch then fails closed on.
  const authority = validateNativeLeadAuthorityBundle(material, { now });

  const candidateFile = path.join(candidate, NATIVE_LEAD_AUTHORITY_FILE_NAME);
  const write = syncWritePrivateFileExclusive(candidateFile, serializeNativeLeadAuthorityBundle(authority), {
    code: NATIVE_LEAD_TLS_CODES.AUTHORITY_PUBLISH_FAILED,
  });
  if (!write.ok) _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_CANDIDATE_INVALID);
  _fsyncDirBestEffort(candidate);

  try {
    fs.linkSync(candidateFile, authorityPath);
  } catch (error) {
    // Lost the race (EEXIST) or could not link at all: in both cases our own candidate link is the
    // only thing we may remove, and the winner's bundle is the authority when it exists.
    _removeOwnCandidateLink(candidateFile, candidate, candidateIdentity);
    if (error?.code === 'EEXIST') return loadNativeLeadAuthority({ dataDir, now });
    _fail(NATIVE_LEAD_TLS_CODES.AUTHORITY_PUBLISH_FAILED);
  }
  _fsyncDirBestEffort(tlsDir);
  _removeOwnCandidateLink(candidateFile, candidate, candidateIdentity);
  return authority;
}

/**
 * Issue a fresh client leaf under `authority` (every preparation generates a new key/cert).
 * The private key is returned as PKCS#8 PEM and must never reach a public DTO; the fingerprint is
 * the public identity bound to the owner.
 * @returns {Promise<{certPem:string,keyPem:string,fingerprint:string}>}
 */
async function issueNativeLeadClient({ authority, now = Date.now() } = {}) {
  if (!isPlainObject(authority) || typeof authority.caPem !== 'string' || typeof authority.caKeyPem !== 'string') {
    _fail(NATIVE_LEAD_TLS_CODES.INPUT_INVALID);
  }
  const x509 = _x509();
  const provider = _nativeCryptoProvider();
  const flags = _keyUsageFlags();
  const ca = _readCertificate(authority.caPem);
  // The GENERATOR needs a Peculiar `Name`, and node:crypto's X509Certificate exposes `subject`
  // (a string), NOT `subjectName`. Passing the node object's `subjectName` was `undefined`, which the
  // vendor generator silently skips — producing a signature-valid leaf with an EMPTY issuer that no
  // real TLS handshake would chain. Parse the CA with the x509 library for the real Name.
  const caPeculiar = _peculiarCertificate(authority.caPem);
  if (!caPeculiar.subjectName) _fail(NATIVE_LEAD_TLS_CODES.CLIENT_ISSUE_FAILED);
  const caNotAfterMs = Date.parse(ca.validTo);
  const requestedNotAfterMs = now + NATIVE_TLS_VALIDITY_DAYS * DAY_MS;
  // Capped by CA expiry so a client leaf can never outlive the authority that signed it.
  const notAfter = new Date(Number.isFinite(caNotAfterMs) ? Math.min(requestedNotAfterMs, caNotAfterMs) : requestedNotAfterMs);
  const notBefore = new Date(now - NATIVE_LEAD_CLOCK_SKEW_MS);

  const keys = await _generateP256KeyPair();
  let certificate;
  try {
    certificate = await x509.X509CertificateGenerator.create({
      serialNumber: _positiveRandomSerialHex(),
      subject: `CN=${CLIENT_COMMON_NAME}`,
      issuer: caPeculiar.subjectName,
      notBefore,
      notAfter,
      publicKey: keys.publicKey,
      signingKey: await _importSigningKey(authority.caKeyPem),
      signingAlgorithm: ECDSA_SHA256_ALGORITHM,
      extensions: [
        // pathLength OMITTED, exactly as on the server leaf.
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(flags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.clientAuth], false),
      ],
    }, provider);
  } catch (error) {
    if (error instanceof NativeLeadTlsError) throw error;
    _fail(NATIVE_LEAD_TLS_CODES.CLIENT_ISSUE_FAILED);
  }
  const certPem = certificate.toString('pem');
  // Post-condition: the leaf must really name this CA as its issuer AND verify under the CA key. A
  // leaf with an empty/foreign issuer is refused rather than returned as if it were usable.
  if (!_isIssuedBy(certPem, authority.caPem)) _fail(NATIVE_LEAD_TLS_CODES.CLIENT_ISSUE_FAILED);
  const keyPem = await _exportPkcs8Pem(keys.privateKey);
  return Object.freeze({
    certPem,
    keyPem,
    fingerprint: certificateFingerprint(certPem),
  });
}

module.exports = {
  NATIVE_TLS_VALIDITY_DAYS,
  NATIVE_LEAD_AUTHORITY_VERSION,
  NATIVE_LEAD_AUTHORITY_FILE_NAME,
  NATIVE_LEAD_TLS_DIR_NAME,
  NATIVE_LEAD_SETTINGS_DIR_NAME,
  NATIVE_LEAD_ATTEMPT_DIR_PREFIX,
  NATIVE_LEAD_ATTEMPT_FILES,
  NATIVE_LEAD_OWNER_FILE_NAME,
  NATIVE_LEAD_SETTINGS_FILE_NAME,
  NATIVE_LEAD_CA_FILE_NAME,
  NATIVE_LEAD_CLIENT_CERT_FILE_NAME,
  NATIVE_LEAD_CLIENT_KEY_FILE_NAME,
  NATIVE_LEAD_OWNER_MAX_BYTES,
  MAX_NATIVE_LEAD_AUTHORITY_BYTES,
  LOOPBACK_ADDRESS,
  NATIVE_LEAD_TLS_CODES,
  NativeLeadTlsError,
  sha256Hex,
  isSafeIdentifier,
  validateNativeLeadOwner,
  isValidNativeLeadSettingsRef,
  nativeLeadOwnerHash,
  nativeLeadTlsDir,
  nativeLeadAuthorityPath,
  nativeLeadAuthorityCandidateDir,
  nativeLeadAuthorityCandidateFile,
  nativeLeadSettingsDir,
  nativeLeadAttemptDir,
  nativeLeadSettingsPath,
  ensureNativeLeadPrivateDir,
  assertNativeLeadPrivatePath,
  isSamePrivateFileSnapshot,
  syncWritePrivateFileExclusive,
  syncReadPrivateFileBounded,
  pemEncode,
  pemDecodeBody,
  pemLabel,
  certificateFingerprint,
  serializeNativeLeadAuthorityBundle,
  validateNativeLeadAuthorityBundle,
  validateNativeLeadClientCertificate,
  describeNativeLeadAuthority,
  ensureNativeLeadAuthority,
  loadNativeLeadAuthority,
  issueNativeLeadClient,
};
