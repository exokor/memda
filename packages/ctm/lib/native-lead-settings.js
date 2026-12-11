'use strict';

// The WORKER-side strict settings snapshot and private-attempt writer.
//
// Everything private lives here, and only here:
//
//   * the client key/certificate pair is minted per preparation and its PKCS#8 private key is written
//     to `client-key.pem` inside the attempt directory — mode 0600, regular file, never a symlink;
//   * the explicit `--settings` source is read ONCE through one bounded descriptor snapshot and
//     re-serialized with exactly four generated `env` values changed;
//   * every read and the final serialized output are bounded BEFORE anything is published.
//
// Nothing in this module is on CTM's main loop: the launch-plan worker dispatches
// `prepare`/`adopt-native-lead-settings` messages at it (lib/launch-plan-worker.js), and the worker's
// terminal message is the fence that guarantees no write is still outstanding behind it. That
// is why the file work here is deliberately SYNCHRONOUS — an awaited async write that resolved before
// a later terminal message would be indistinguishable from one that had not run at all.
//
// Contract notes this file encodes:
//   * authentication material is never added: no `ANTHROPIC_AUTH_TOKEN`, `API_KEY`, `OAUTH_TOKEN`,
//     `ANTHROPIC_CUSTOM_HEADERS` credential or any other credential-bearing key.
//   * unknown explicit fields — hooks, model, sandbox, permissions, other env, custom headers — keep
//     their data-property semantics through `{...spread}` only; `Object.assign` is never used with a
//     user key, so a hostile key cannot reach a prototype setter.
//   * an explicit DIFFERENT endpoint or TLS configuration is a typed conflict, never "healed".
//   * no PEM, settings text or path is ever interpolated into an error message or a log line.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  NativeLeadTlsError,
  NATIVE_LEAD_TLS_CODES,
  LOOPBACK_ADDRESS,
  NATIVE_LEAD_AUTHORITY_FILE_NAME,
  NATIVE_LEAD_ATTEMPT_DIR_PREFIX,
  NATIVE_LEAD_ATTEMPT_FILES,
  NATIVE_LEAD_OWNER_FILE_NAME,
  NATIVE_LEAD_OWNER_MAX_BYTES,
  NATIVE_LEAD_CLIENT_CERT_FILE_NAME,
  NATIVE_LEAD_CLIENT_KEY_FILE_NAME,
  NATIVE_LEAD_CA_FILE_NAME,
  validateNativeLeadOwner,
  isValidNativeLeadSettingsRef,
  nativeLeadAttemptDir,
  nativeLeadSettingsPath,
  nativeLeadAuthorityPath,
  assertNativeLeadPrivatePath,
  syncWritePrivateFileExclusive,
  syncReadPrivateFileBounded,
  ensureNativeLeadAuthority,
  issueNativeLeadClient,
  loadNativeLeadAuthority,
  validateNativeLeadClientCertificate,
  certificateFingerprint,
  pemLabel,
} = require('./native-lead-tls');
const {
  locateClaudeSettingsArg,
  projectClaudeSettingsArg,
  replaceClaudeSettingsArg,
  NativeSettingsArgvError,
} = require('./native-lead-settings-argv');
const { isTlsVerificationDisabled } = require('./native-lead-settings-inspector');

const NATIVE_LEAD_SETTINGS_VERSION = 1;
// Matches the installed CLI's own hf = 2097152, enforced on the input AND on the final
// serialized UTF-8 bytes (including the added paths) before anything is published.
const MAX_NATIVE_SETTINGS_BYTES = 2 * 1024 * 1024;
// The record that goes to the CLI. Exactly these four keys are ours; every other key in the file is
// caller data that must survive untouched.
const NATIVE_LEAD_GENERATED_ENV_KEYS = Object.freeze([
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'NODE_EXTRA_CA_CERTS',
]);
// Process-wide TLS / endpoint keys that must NOT already be configured at an enabled tier: vendor
// mTLS is process-wide, so composing with an unknown enterprise identity is a refusal, not a merge.
const NATIVE_LEAD_CONFLICT_ENV_KEYS = Object.freeze([
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
]);
const NATIVE_LEAD_TEMP_SUFFIX = '.tmp';

const NATIVE_LEAD_SETTINGS_CODES = Object.freeze({
  INPUT_INVALID: 'native_settings_input_invalid',
  DESCRIPTOR_MISMATCH: 'native_settings_descriptor_mismatch',
  JSON_INVALID: 'native_settings_json_invalid',
  ENV_INVALID: 'native_settings_env_invalid',
  TOO_LARGE: 'native_settings_too_large',
  READ_CHANGED: 'native_settings_read_changed',
  CONFLICT: 'native_tls_settings_conflict',
  POLICY_UNRESOLVED: 'native_tls_policy_unresolved',
  INSPECTION_UNAVAILABLE: 'inspection_unavailable',
  WRITE_FAILED: 'native_settings_write_failed',
  ADOPT_NOT_FOUND: 'native_settings_adopt_not_found',
  ADOPT_FAILED: 'native_settings_adopt_failed',
  ENDPOINT_INVALID: 'native_settings_endpoint_invalid',
  ARGV_SOURCE_CHANGED: 'native_settings_argv_source_changed',
});

class NativeLeadSettingsError extends Error {
  constructor(code) {
    super(`native lead settings operation failed: ${code}`);
    this.name = 'NativeLeadSettingsError';
    this.code = code;
  }
}

function _fail(code) {
  throw new NativeLeadSettingsError(code);
}

function _isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Same semantic comparison as lib/native-lead-settings-argv.js's internal one, restated here because
// this module compares a projection that arrived over the worker wire: presence, the exact untrimmed
// effective value, the restriction flag and the enabled-source list — never a positional index.
function _sameSourceList(left, right) {
  const a = left === undefined ? null : left;
  const b = right === undefined ? null : right;
  if (a === null || b === null) return a === b;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((source, index) => source === b[index]);
}

function _sameSourceProjection(left, right) {
  if (!left || !right) return false;
  if (!!left.present !== !!right.present) return false;
  if ((left.value ?? null) !== (right.value ?? null)) return false;
  if (!!left.restricted !== !!right.restricted) return false;
  return _sameSourceList(left.settingSources, right.settingSources);
}

// --- endpoint / descriptor validation ---------------------------------------------------------

/**
 * The endpoint is PUBLIC metadata (`https://127.0.0.1:<port>/native-lead/v1`), and its exact
 * grammar is load-bearing: it is the value written into the generated `ANTHROPIC_BASE_URL`. A later
 * launcher compares an adopted endpoint against its own configured HTTP port + 1 before
 * re-registering, so a silently different spelling would be a false adoption success.
 * @throws {NativeLeadSettingsError} `native_settings_endpoint_invalid`
 */
function validateNativeLeadEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint) _fail(NATIVE_LEAD_SETTINGS_CODES.ENDPOINT_INVALID);
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    _fail(NATIVE_LEAD_SETTINGS_CODES.ENDPOINT_INVALID);
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== LOOPBACK_ADDRESS) _fail(NATIVE_LEAD_SETTINGS_CODES.ENDPOINT_INVALID);
  if (parsed.search || parsed.hash || parsed.username || parsed.password) _fail(NATIVE_LEAD_SETTINGS_CODES.ENDPOINT_INVALID);
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) _fail(NATIVE_LEAD_SETTINGS_CODES.ENDPOINT_INVALID);
  // One canonical spelling only: exactly the grammar lib/native-lead-endpoint.js builds.
  if (parsed.pathname !== '/native-lead/v1' || endpoint !== `https://${LOOPBACK_ADDRESS}:${port}/native-lead/v1`) {
    _fail(NATIVE_LEAD_SETTINGS_CODES.ENDPOINT_INVALID);
  }
  return endpoint;
}

/** The identity the parent captured for one container it created exclusively. */
function descriptorIdentityFromStat(stat) {
  if (!stat) _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  return {
    path: '',
    dev: Number(stat.dev),
    ino: Number(stat.ino),
    uid: Number(stat.uid),
    mode: Number(stat.mode),
  };
}

function _validateIdentity(identity) {
  if (!_isPlainObject(identity)) _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  if (typeof identity.path !== 'string' || !identity.path) _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  for (const field of ['dev', 'ino', 'uid', 'mode']) {
    if (!Number.isFinite(identity[field])) _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  }
  return identity;
}

/**
 * The parent-created, identity-captured containers this preparation is allowed to write into.
 * The descriptor is known BEFORE the worker request, which is what makes a lost reply or a partial
 * owner stamp still cleanable by exact identity.
 */
function validateNativeLeadDescriptor(descriptor) {
  if (!_isPlainObject(descriptor)) _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  return Object.freeze({
    attempt: Object.freeze({ ..._validateIdentity(descriptor.attempt) }),
    authorityCandidate: Object.freeze({ ..._validateIdentity(descriptor.authorityCandidate) }),
  });
}

// The descriptor is only useful if it still names the SAME object on disk: a directory that was
// replaced between the parent's mkdir and the worker's write must never be written through.
function _assertDescriptorIdentity(identity) {
  let stat;
  try {
    stat = fs.lstatSync(identity.path);
  } catch {
    _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  if (Number(stat.dev) !== Number(identity.dev) || Number(stat.ino) !== Number(identity.ino)) {
    _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  }
  if (typeof process.getuid === 'function' && Number(stat.uid) !== process.getuid()) {
    _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  }
  // Ownership is by EXACT mode here, not by "no group/other bits": the parent set it, so a widened
  // mode means someone else has been inside the directory.
  if (Number(stat.mode) !== Number(identity.mode)) _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  return stat;
}

// --- strict explicit-settings snapshot --------------------------------------------------------

// The installed CLI removes exactly ONE leading BOM before `JSON.parse`. Comments, trailing
// commas, a non-object payload and a non-object `env` are all invalid rather than repaired.
function _parseStrictSettingsJson(text) {
  let body = text;
  if (body.charCodeAt(0) === 0xfeff) body = body.slice(1);
  if (body.trim() === '') return {};
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    _fail(NATIVE_LEAD_SETTINGS_CODES.JSON_INVALID);
  }
  if (!_isPlainObject(parsed)) _fail(NATIVE_LEAD_SETTINGS_CODES.JSON_INVALID);
  if (parsed.env !== undefined && !_isPlainObject(parsed.env)) _fail(NATIVE_LEAD_SETTINGS_CODES.ENV_INVALID);
  return parsed;
}

// A caller-supplied settings file may legitimately be reached through a read-only symlink, so this
// reader FOLLOWS one — but it still refuses a non-regular target, bounds the size, and re-checks the
// descriptor after the read, so a file rewritten underneath the read is a refusal rather than a torn
// snapshot ("one bounded regular-file descriptor/stat snapshot").
//
// The OPened descriptor is the authoritative identity, not the pathname. Its device/inode must
// match the pre-open stat (a replacement between the two calls is refused) and its identity/size/mtime
// must be UNCHANGED after the bounded read (an append or a rewrite underneath the read is refused).
function _readCallerSettingsFile(filePath) {
  let before;
  let opened;
  let fd = null;
  try {
    before = fs.statSync(filePath);
    if (!before.isFile()) _fail(NATIVE_LEAD_SETTINGS_CODES.JSON_INVALID);
    if (before.size > MAX_NATIVE_SETTINGS_BYTES) _fail(NATIVE_LEAD_SETTINGS_CODES.TOO_LARGE);
    fd = fs.openSync(filePath, 'r');
    opened = fs.fstatSync(fd);
    if (!opened.isFile()) _fail(NATIVE_LEAD_SETTINGS_CODES.JSON_INVALID);
    if (opened.size > MAX_NATIVE_SETTINGS_BYTES) _fail(NATIVE_LEAD_SETTINGS_CODES.TOO_LARGE);
    if (Number(opened.dev) !== Number(before.dev) || Number(opened.ino) !== Number(before.ino)) {
      _fail(NATIVE_LEAD_SETTINGS_CODES.READ_CHANGED);
    }
    const buffer = Buffer.alloc(opened.size);
    let read = 0;
    while (read < opened.size) {
      const chunk = fs.readSync(fd, buffer, read, opened.size - read, read);
      if (chunk <= 0) break;
      read += chunk;
    }
    if (read !== opened.size) _fail(NATIVE_LEAD_SETTINGS_CODES.READ_CHANGED);
    const after = fs.fstatSync(fd);
    if (Number(after.dev) !== Number(opened.dev)
        || Number(after.ino) !== Number(opened.ino)
        || Number(after.size) !== Number(opened.size)
        || Number(after.mtimeMs) !== Number(opened.mtimeMs)) {
      _fail(NATIVE_LEAD_SETTINGS_CODES.READ_CHANGED);
    }
    return buffer.toString('utf8');
  } catch (error) {
    if (error instanceof NativeLeadSettingsError) throw error;
    _fail(NATIVE_LEAD_SETTINGS_CODES.JSON_INVALID);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* expected: the read's outcome — a typed failure or its bounded bytes — is already decided before this close; releasing the handle is best-effort. */ } }
  }
  return '';
}

/**
 * The explicit settings the launch would already have loaded: an inline JSON operand, or the exact
 * file it points at (an earlier shadowed occurrence is inert and is never read).
 * @returns {{settings:object, source:null|{kind:string}}}
 */
function readExplicitNativeLeadSettings({ launchArgs, cwd }) {
  let located;
  try {
    located = locateClaudeSettingsArg(launchArgs);
  } catch (error) {
    if (error instanceof NativeSettingsArgvError) throw error;
    _fail(NATIVE_LEAD_SETTINGS_CODES.INPUT_INVALID);
  }
  if (!located.source) return { settings: {}, source: null };
  const raw = located.source.value;
  // Bound the ORIGINAL operand's UTF-8 bytes BEFORE any trimming or parsing. Trimming first
  // would let a whitespace-padded 2 MiB + 1 payload shrink below the cap and be parsed anyway, which
  // is exactly the over-read the input bound exists to prevent. (Not a time assertion: bytes only.)
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > MAX_NATIVE_SETTINGS_BYTES) {
    _fail(NATIVE_LEAD_SETTINGS_CODES.TOO_LARGE);
  }
  // An EXACT empty operand loads NO explicit settings at all. The installed classifier calls its
  // settings loader only when the effective value is truthy, so `--settings ''` — like a trailing
  // empty override — means "base {}", and any earlier (shadowed) occurrence stays inert and unread.
  if (raw === '') return { settings: {}, source: { kind: 'none' } };
  // The installed classifier trims only to decide "inline vs file"; the file branch then uses the
  // ORIGINAL untrimmed operand, resolved against the supplied cwd.
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    return { settings: _parseStrictSettingsJson(trimmed), source: { kind: 'inline' } };
  }
  if (!raw) _fail(NATIVE_LEAD_SETTINGS_CODES.JSON_INVALID);
  const filePath = path.isAbsolute(raw) ? raw : path.resolve(cwd || process.cwd(), raw);
  return { settings: _parseStrictSettingsJson(_readCallerSettingsFile(filePath)), source: { kind: 'file' } };
}

// --- the merge --------------------------------------------------------------------------------

function _presentConflictEnvKeys(env) {
  const found = [];
  for (const key of NATIVE_LEAD_CONFLICT_ENV_KEYS) {
    const value = env[key];
    if (typeof value !== 'string' || value === '') continue;
    // `NODE_TLS_REJECT_UNAUTHORIZED` is a conflict only when it DISABLES verification (the
    // pinned runtime contract: exactly `0`). An explicit `1` is the SECURE setting and is preserved.
    if (key === 'NODE_TLS_REJECT_UNAUTHORIZED' && !isTlsVerificationDisabled(value)) continue;
    found.push(key);
  }
  return found;
}

/**
 * Merge the four generated env values into an existing explicit settings object.
 *
 * Only these four keys are EVER written. Everything else — hooks, model, sandbox, permissions,
 * custom headers, unknown future fields — is carried through by `{...spread}` as data properties, so
 * a hostile key can never reach an `Object.prototype` setter.
 *
 * @throws {NativeLeadSettingsError} `native_tls_settings_conflict` on an explicit different
 *   endpoint/TLS value, `native_settings_env_invalid` on a non-object `env`.
 */
function mergeNativeLeadSettings({ baseSettings, generatedEnv }) {
  if (!_isPlainObject(baseSettings)) _fail(NATIVE_LEAD_SETTINGS_CODES.JSON_INVALID);
  const baseEnv = baseSettings.env === undefined ? {} : baseSettings.env;
  if (!_isPlainObject(baseEnv)) _fail(NATIVE_LEAD_SETTINGS_CODES.ENV_INVALID);
  for (const key of NATIVE_LEAD_CONFLICT_ENV_KEYS) {
    const existing = baseEnv[key];
    if (existing === undefined || existing === '') continue;
    if (key === 'NODE_TLS_REJECT_UNAUTHORIZED') {
      // Only a verification-DISABLING value conflicts. Anything else — including the secure
      // `1` — is caller data carried through untouched (it is never one of the four generated keys).
      if (isTlsVerificationDisabled(existing)) _fail(NATIVE_LEAD_SETTINGS_CODES.CONFLICT);
      continue;
    }
    if (String(existing) === String(generatedEnv[key])) continue;
    // An explicit, different process-wide TLS/endpoint value conflicts with this transport and is
    // reported rather than overwritten.
    _fail(NATIVE_LEAD_SETTINGS_CODES.CONFLICT);
  }
  const nextEnv = { ...baseEnv };
  for (const key of NATIVE_LEAD_GENERATED_ENV_KEYS) nextEnv[key] = generatedEnv[key];
  return { ...baseSettings, env: nextEnv };
}

/**
 * The four generated env values of one attempt, derived from the exact attempt files. Exported so a
 * test (or a later launcher) can assert the grammar without re-deriving the path layout.
 */
function nativeLeadGeneratedEnv({ attemptDir, endpoint }) {
  return Object.freeze({
    ANTHROPIC_BASE_URL: endpoint,
    CLAUDE_CODE_CLIENT_CERT: path.join(attemptDir, NATIVE_LEAD_CLIENT_CERT_FILE_NAME),
    CLAUDE_CODE_CLIENT_KEY: path.join(attemptDir, NATIVE_LEAD_CLIENT_KEY_FILE_NAME),
    NODE_EXTRA_CA_CERTS: path.join(attemptDir, NATIVE_LEAD_CA_FILE_NAME),
  });
}

// The generated values are only trustworthy if the settings file REALLY spells those exact absolute
// paths: a relative path, a different basename or a foreign directory would make the CLI load
// something else than the attempt it was prepared for.
function _assertGeneratedEnvGrammar(settings, { attemptDir, endpoint }) {
  const env = _isPlainObject(settings) ? settings.env : null;
  if (!_isPlainObject(env)) _fail(NATIVE_LEAD_SETTINGS_CODES.ENV_INVALID);
  const expected = nativeLeadGeneratedEnv({ attemptDir, endpoint });
  for (const key of NATIVE_LEAD_GENERATED_ENV_KEYS) {
    if (env[key] !== expected[key]) _fail(NATIVE_LEAD_SETTINGS_CODES.ENV_INVALID);
  }
  // Only the certificate, key and CA values are filesystem paths inside this exact attempt.
  // `ANTHROPIC_BASE_URL` is a canonical public https URL, so `path.isAbsolute` must never be applied
  // to it — doing so refused every valid settings payload. The URL is re-validated as a URL.
  for (const key of ['CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY', 'NODE_EXTRA_CA_CERTS']) {
    if (typeof env[key] !== 'string' || !path.isAbsolute(env[key]) || path.dirname(env[key]) !== attemptDir) {
      _fail(NATIVE_LEAD_SETTINGS_CODES.ENV_INVALID);
    }
  }
  try {
    if (validateNativeLeadEndpoint(env.ANTHROPIC_BASE_URL) !== endpoint) _fail(NATIVE_LEAD_SETTINGS_CODES.ENV_INVALID);
  } catch (error) {
    if (error instanceof NativeLeadSettingsError && error.code === NATIVE_LEAD_SETTINGS_CODES.ENV_INVALID) throw error;
    _fail(NATIVE_LEAD_SETTINGS_CODES.ENV_INVALID);
  }
  return env;
}

// --- private file publication -----------------------------------------------------------------

// Atomic within the attempt directory: a fully written `<name>.tmp` in the SAME directory, fsynced,
// then renamed over the fixed name. A reader therefore never observes a partial settings file, and
// the temp name is a literal from the allowlist the host's guarded cleanup understands.
function _writeAtomicPrivateFile(filePath, contents, code = NATIVE_LEAD_SETTINGS_CODES.WRITE_FAILED) {
  const buffer = Buffer.isBuffer(contents) ? contents : Buffer.from(String(contents), 'utf8');
  const tempPath = `${filePath}${NATIVE_LEAD_TEMP_SUFFIX}`;
  try { fs.unlinkSync(tempPath); } catch { /* expected: a leftover temp from an earlier failed write is this module's OWN fixed-name scratch file, written exclusively right after; the attempt directory's guarded cleanup also removes it by name. */ }
  const written = syncWritePrivateFileExclusive(tempPath, buffer, { code });
  if (!written.ok) _fail(code);
  try {
    fs.renameSync(tempPath, filePath);
  } catch {
    try { fs.unlinkSync(tempPath); } catch { /* expected: the rename failed and its typed error is returned; a stray temp keeps its allowlisted name, so the parent's identity-guarded cleanup removes it. */ }
    _fail(code);
  }
}

function _serializeBounded(value, code) {
  const text = `${JSON.stringify(value)}\n`;
  if (Buffer.byteLength(text, 'utf8') > MAX_NATIVE_SETTINGS_BYTES) _fail(code);
  return text;
}

// --- inspection gate --------------------------------------------------------------------------

function _assertInspectionClear(inspection) {
  if (!_isPlainObject(inspection) || inspection.version !== NATIVE_LEAD_SETTINGS_VERSION
      || !Array.isArray(inspection.conflicts)) {
    _fail(NATIVE_LEAD_SETTINGS_CODES.INSPECTION_UNAVAILABLE);
  }
  if (inspection.conflicts.length > 0) _fail(NATIVE_LEAD_SETTINGS_CODES.CONFLICT);
  // An admin `policyHelper` may inject settings this detector cannot see, so its presence is
  // unresolved policy rather than an absence of conflicts.
  if (inspection.adminPolicyHelper === true) _fail(NATIVE_LEAD_SETTINGS_CODES.POLICY_UNRESOLVED);
  return inspection;
}

function _assertOriginalEnvClear(env) {
  const source = _isPlainObject(env) ? env : {};
  // Only the key NAMES are inspected: a pre-existing process-wide TLS configuration is an explicit
  // unsupported composition, and no value from this environment is ever read, stored or logged.
  if (_presentConflictEnvKeys(source).length > 0) _fail(NATIVE_LEAD_SETTINGS_CODES.CONFLICT);
}

// --- receipt + owner stamp --------------------------------------------------------------------

function _receiptFor({ owner, settingsRef, attemptDir, settingsPath, identity, fingerprint }) {
  return Object.freeze({
    version: NATIVE_LEAD_SETTINGS_VERSION,
    owner: Object.freeze({ ...owner }),
    settingsRef,
    attemptDir,
    settingsPath,
    dev: Number(identity.dev),
    ino: Number(identity.ino),
    fingerprint,
  });
}

// The bounded (<= 4 KiB) durable identity stamp. No settings text and no PEM: only the tuple, the
// public ref, the public endpoint and the public fingerprint.
function _ownerStamp({ owner, settingsRef, endpoint, fingerprint }) {
  return {
    version: NATIVE_LEAD_SETTINGS_VERSION,
    owner: { ...owner },
    settingsRef,
    endpoint,
    fingerprint: fingerprint || null,
  };
}

// --- prepare ----------------------------------------------------------------------------------

/**
 * Prepare one private attempt: publish/load the authority, mint a fresh client leaf, write the
 * bounded explicit-settings snapshot with exactly four generated env values, and return a
 * SERIALIZABLE result (no functions, no PEMs, no key contents).
 *
 * @param {{launchArgs:string[],endpoint:string,owner:object,dataDir:string,cwd?:string,env?:object,
 *          descriptor:object,inspection:object,settingsRef:string,now?:number}} input
 * @returns {Promise<{launchArgs:string[],receipt:object,fingerprint:string,settingsRef:string,endpoint:string}>}
 */
async function prepareNativeLeadSettings(input = {}) {
  const launchArgs = Array.isArray(input.launchArgs) ? input.launchArgs.slice() : null;
  if (!launchArgs) _fail(NATIVE_LEAD_SETTINGS_CODES.INPUT_INVALID);
  for (const token of launchArgs) if (typeof token !== 'string') _fail(NATIVE_LEAD_SETTINGS_CODES.INPUT_INVALID);
  const dataDir = typeof input.dataDir === 'string' ? input.dataDir : '';
  if (!dataDir) _fail(NATIVE_LEAD_SETTINGS_CODES.INPUT_INVALID);
  const endpoint = validateNativeLeadEndpoint(input.endpoint);
  const owner = validateNativeLeadOwner(input.owner);
  const descriptor = validateNativeLeadDescriptor(input.descriptor);
  // The ref is either supplied explicitly (the parent knows it) or read back out of the reserved
  // attempt name — the two must agree, so an attempt directory that names a different ref than the
  // caller believes is a refusal rather than a silently mismatched owner binding.
  const declaredRef = typeof input.settingsRef === 'string' ? input.settingsRef : '';
  const attemptedRef = path.basename(descriptor.attempt.path).startsWith(NATIVE_LEAD_ATTEMPT_DIR_PREFIX)
    ? path.basename(descriptor.attempt.path).slice(NATIVE_LEAD_ATTEMPT_DIR_PREFIX.length)
    : '';
  if (declaredRef && !isValidNativeLeadSettingsRef(declaredRef)) _fail(NATIVE_LEAD_TLS_CODES.REF_INVALID);
  if (!isValidNativeLeadSettingsRef(attemptedRef)) _fail(NATIVE_LEAD_TLS_CODES.REF_INVALID);
  if (declaredRef && declaredRef !== attemptedRef) _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  const settingsRef = declaredRef || attemptedRef;
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();

  const attemptDir = nativeLeadAttemptDir({ dataDir, owner, settingsRef });
  const settingsPath = nativeLeadSettingsPath({ dataDir, owner, settingsRef });
  if (attemptDir !== descriptor.attempt.path) _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  if (path.dirname(descriptor.authorityCandidate.path) !== path.dirname(nativeLeadAuthorityPath({ dataDir }))) {
    _fail(NATIVE_LEAD_SETTINGS_CODES.DESCRIPTOR_MISMATCH);
  }

  // Refusals that need no private material happen FIRST, so a conflicting launch never mints a key.
  _assertInspectionClear(input.inspection);
  _assertOriginalEnvClear(input.env);

  // The explicit snapshot is read before the authority is touched: a malformed caller settings file
  // must fail without publishing private material.
  const cwd = typeof input.cwd === 'string' ? input.cwd : '';
  const explicit = readExplicitNativeLeadSettings({ launchArgs, cwd });
  // The argv the launcher receives points at the GENERATED settings path — never at the raw input
  // ("launchArgs (generated path, not raw input)"). Computing it here also means an argv whose
  // two vendor parsers disagree refuses BEFORE any private material exists.
  //
  // When the host supplied the ORIGINAL source projection it captured before inspection (and the
  // normalized source set that inspection actually covered), the rewrite is checked against it, so a
  // stale or corrupted spec can never produce settings the host's inspection did not cover.
  let currentSource = null;
  if (input.expectedSource || input.settingSources !== undefined) {
    try {
      currentSource = projectClaudeSettingsArg(launchArgs, { env: input.env });
    } catch (error) {
      _fail(error instanceof NativeSettingsArgvError
        ? error.code
        : NATIVE_LEAD_SETTINGS_CODES.INPUT_INVALID);
    }
  }
  if (currentSource) {
    if (input.expectedSource && !_sameSourceProjection(currentSource, input.expectedSource)) {
      _fail(NATIVE_LEAD_SETTINGS_CODES.ARGV_SOURCE_CHANGED);
    }
    // The normalized set the host's inspector actually resolved must be the set this argv declares:
    // a spec whose inspection covered a DIFFERENT source set is refused rather than trusted.
    if (input.settingSources !== undefined
        && !_sameSourceList(currentSource.settingSources, input.settingSources)) {
      _fail(NATIVE_LEAD_SETTINGS_CODES.ARGV_SOURCE_CHANGED);
    }
  }
  const rewrittenArgs = replaceClaudeSettingsArg(launchArgs, {
    settingsPath,
    expectedSource: input.expectedSource || null,
    env: input.env,
  }).args;

  _assertDescriptorIdentity(descriptor.attempt);
  _assertDescriptorIdentity(descriptor.authorityCandidate);
  // The generated ANCESTOR chain is proved read-only BEFORE any private material is created or
  // read. A widened or replaced parent needs no authority to detect, so refusing it here keeps the
  // refusal BEFORE `ensureNativeLeadAuthority` publishes or mints anything. The post-await chain check
  // below is KEPT, not replaced: it closes the race between this check and the writes and is re-proved
  // together with the EXACT captured descriptor identity immediately before the first write.
  assertNativeLeadPrivatePath(attemptDir, { dataDir });

  // Every refusal that needs NO private material is taken FIRST — including the explicit-endpoint/TLS
  // conflict — so a refused launch can never publish or mint anything. The merged settings object is
  // fully derived (attempt directory + public endpoint) before the authority is even considered.
  const generatedEnv = nativeLeadGeneratedEnv({ attemptDir, endpoint });
  const merged = mergeNativeLeadSettings({ baseSettings: explicit.settings, generatedEnv });
  // The grammar is asserted on the exact object that is about to be serialized, so the generated env
  // paths and the attempt's real files cannot drift apart.
  _assertGeneratedEnvGrammar(merged, { attemptDir, endpoint });
  const settingsText = _serializeBounded(merged, NATIVE_LEAD_SETTINGS_CODES.TOO_LARGE);

  const authority = await ensureNativeLeadAuthority({
    dataDir,
    candidate: descriptor.authorityCandidate.path,
    now,
  });
  const client = await issueNativeLeadClient({ authority, now });
  const fingerprint = client.fingerprint;

  // Everything above was AWAITED (authority publication + client keygen), so the generated tree
  // could have been replaced or removed while crypto ran. The chain and the EXACT captured descriptor
  // identity are re-proved immediately before the first publication — and a removed attempt is NOT
  // recreated: the write below fails closed instead of populating a directory that is no longer the
  // one the parent reserved.
  //
  // Only the ATTEMPT is re-checked here. The authority candidate is NOT: on a successful first
  // publication the authority helper has already consumed it (hard link published, own candidate link
  // unlinked and the empty candidate directory removed), so requiring it to exist would break every cold
  // prepare. That helper re-proves its OWN captured candidate immediately before its own publish/cleanup.
  assertNativeLeadPrivatePath(attemptDir, { dataDir });
  _assertDescriptorIdentity(descriptor.attempt);
  // The stamp is written BEFORE the secret files, so a crash in between leaves a directory whose
  // owner/ref/fingerprint identity is already durable and cleanable by the host.
  _writeAtomicPrivateFile(
    path.join(attemptDir, NATIVE_LEAD_OWNER_FILE_NAME),
    `${JSON.stringify(_ownerStamp({ owner, settingsRef, endpoint, fingerprint }))}\n`,
  );
  _writeAtomicPrivateFile(path.join(attemptDir, NATIVE_LEAD_CLIENT_CERT_FILE_NAME), client.certPem);
  _writeAtomicPrivateFile(path.join(attemptDir, NATIVE_LEAD_CLIENT_KEY_FILE_NAME), client.keyPem);
  _writeAtomicPrivateFile(path.join(attemptDir, NATIVE_LEAD_CA_FILE_NAME), authority.caPem);
  _writeAtomicPrivateFile(settingsPath, settingsText);

  const identity = fs.lstatSync(attemptDir);
  return {
    launchArgs: rewrittenArgs,
    receipt: _receiptFor({ owner, settingsRef, attemptDir, settingsPath, identity, fingerprint }),
    fingerprint,
    settingsRef,
    endpoint,
  };
}

// --- adopt ------------------------------------------------------------------------------------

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

// An adopted client leaf is only useful if it is signed by the CA the attempt ships. This checks the
// SIGNATURE with node's own verifier — never a trust-disabling shortcut.
function _clientChainsToAuthority(certPem, caPem) {
  try {
    const certificate = new crypto.X509Certificate(certPem);
    const ca = new crypto.X509Certificate(caPem);
    if (ca.ca !== true) return false;
    return certificate.verify(ca.publicKey) === true;
  } catch {
    return false;
  }
}

/**
 * Verify an EXISTING durable attempt for the exact owner/ref/fingerprint tuple and return its
 * capture. Adoption never mints anything and NEVER deletes a survivor: a failed adoption must leave
 * a surviving host's files exactly where they are.
 *
 * @param {{dataDir:string,owner:object,fingerprint:string,settingsRef:string}} input
 * @returns {Promise<{receipt:object,fingerprint:string,settingsRef:string,endpoint:string}>}
 */
async function adoptNativeLeadSettings(input = {}) {
  const dataDir = typeof input.dataDir === 'string' ? input.dataDir : '';
  if (!dataDir) _fail(NATIVE_LEAD_SETTINGS_CODES.INPUT_INVALID);
  const owner = validateNativeLeadOwner(input.owner);
  if (!isValidNativeLeadSettingsRef(input.settingsRef)) _fail(NATIVE_LEAD_TLS_CODES.REF_INVALID);
  const settingsRef = input.settingsRef;
  if (typeof input.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(input.fingerprint)) {
    _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
  }
  const fingerprint = input.fingerprint;
  const attemptDir = nativeLeadAttemptDir({ dataDir, owner, settingsRef });
  const settingsPath = nativeLeadSettingsPath({ dataDir, owner, settingsRef });

  let identity;
  let stamp;
  let settingsText;
  try {
    // The attempt directory must exist (a missing one is "not mine") and must still have the
    // exact private shape this module writes — a present-but-unsafe directory is a refusal of its own,
    // because it means the private tree was tampered with rather than never having existed.
    let attemptStat;
    try {
      attemptStat = fs.lstatSync(attemptDir);
    } catch {
      _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_NOT_FOUND);
    }
    if (attemptStat.isSymbolicLink() || !attemptStat.isDirectory()) _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    if (typeof process.getuid === 'function' && Number(attemptStat.uid) !== process.getuid()) {
      _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    }
    if ((Number(attemptStat.mode) & 0o077) !== 0) _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    // Every GENERATED ancestor must still be a current-uid, non-symlink 0700 directory too. Validated
    // read-only: adoption never creates or repairs anything.
    try {
      assertNativeLeadPrivatePath(attemptDir, { dataDir });
    } catch {
      _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    }
    identity = attemptStat;
    stamp = JSON.parse(syncReadPrivateFileBounded(
      path.join(attemptDir, NATIVE_LEAD_OWNER_FILE_NAME),
      NATIVE_LEAD_OWNER_MAX_BYTES,
    ).toString('utf8'));
    settingsText = syncReadPrivateFileBounded(settingsPath, MAX_NATIVE_SETTINGS_BYTES).toString('utf8');
  } catch (error) {
    if (error instanceof NativeLeadSettingsError) throw error;
    if (error instanceof NativeLeadTlsError && error.code === NATIVE_LEAD_TLS_CODES.PRIVATE_PATH_INVALID) {
      _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_NOT_FOUND);
    }
    _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
  }

  // The durable tuple is the whole authorization: owner, ref and fingerprint must all match, and the
  // fingerprint is re-derived from the certificate that is actually on disk.
  if (!_isPlainObject(stamp) || stamp.version !== NATIVE_LEAD_SETTINGS_VERSION) _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
  if (stamp.settingsRef !== settingsRef || stamp.fingerprint !== fingerprint) _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
  const stampedOwner = stamp.owner;
  if (!_isPlainObject(stampedOwner)
      || stampedOwner.ctmSessionId !== owner.ctmSessionId
      || Number(stampedOwner.processGeneration) !== owner.processGeneration
      || stampedOwner.providerThreadId !== owner.providerThreadId) {
    _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
  }
  const endpoint = validateNativeLeadEndpoint(stamp.endpoint);

  let settings;
  try {
    settings = JSON.parse(settingsText);
  } catch {
    _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
  }
  const env = _assertGeneratedEnvGrammar(settings, { attemptDir, endpoint });
  if (env.ANTHROPIC_BASE_URL !== endpoint) _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);

  // Files and key/certificate halves must all still be the ones this tuple describes. A tampered or
  // unreadable half is reported as a BOUNDED adoption refusal: the tls layer's own static code would
  // otherwise surface through the worker wire, and adoption is the one caller that must always be
  // able to distinguish "this attempt is not mine" from "the authority itself is broken".
  try {
    const certPem = syncReadPrivateFileBounded(path.join(attemptDir, NATIVE_LEAD_CLIENT_CERT_FILE_NAME), 64 * 1024).toString('utf8');
    const keyPem = syncReadPrivateFileBounded(path.join(attemptDir, NATIVE_LEAD_CLIENT_KEY_FILE_NAME), 64 * 1024).toString('utf8');
    const caPem = syncReadPrivateFileBounded(path.join(attemptDir, NATIVE_LEAD_CA_FILE_NAME), 64 * 1024).toString('utf8');
    if (pemLabel(certPem) !== 'CERTIFICATE' || pemLabel(keyPem) !== 'PRIVATE KEY' || pemLabel(caPem) !== 'CERTIFICATE') {
      _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    }
    if (certificateFingerprint(certPem) !== fingerprint) _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    if (!_privateKeyMatchesCertificate(keyPem, certPem)) _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    if (!_clientChainsToAuthority(certPem, caPem)) _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    // The leaf must be a CURRENTLY-VALID clientAuth leaf (cA=false, pathLength OMITTED) issued
    // by the attempt's own CA — a signature-only check would accept a wrong-role or expired leaf.
    validateNativeLeadClientCertificate({ certPem, caPem, now: Date.now() });
    // ...and the attempt's CA copy must still be the CURRENTLY PUBLISHED authority: an attempt whose
    // CA was superseded is not adoptable, however well-formed it is.
    let published = null;
    try {
      published = await loadNativeLeadAuthority({ dataDir });
    } catch (error) {
      if (error instanceof NativeLeadTlsError && error.code === NATIVE_LEAD_TLS_CODES.AUTHORITY_MISSING) {
        _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_NOT_FOUND);
      }
      _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    }
    if (certificateFingerprint(published.caPem) !== certificateFingerprint(caPem)) {
      _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
    }
  } catch (error) {
    if (error instanceof NativeLeadSettingsError) throw error;
    _fail(NATIVE_LEAD_SETTINGS_CODES.ADOPT_FAILED);
  }

  // The host needs a WORKER-VERIFIED cleanup identity for this attempt: the directory's exact
  // dev/ino/uid/mode plus the fixed file allowlist, all observed here on the verified attempt.
  return {
    receipt: _receiptFor({ owner, settingsRef, attemptDir, settingsPath, identity, fingerprint }),
    fingerprint,
    settingsRef,
    endpoint,
    cleanup: Object.freeze({
      attemptDir,
      dev: Number(identity.dev),
      ino: Number(identity.ino),
      uid: Number(identity.uid),
      mode: Number(identity.mode),
      files: Object.freeze([...NATIVE_LEAD_ATTEMPT_FILES]),
    }),
  };
}

module.exports = {
  NATIVE_LEAD_SETTINGS_VERSION,
  MAX_NATIVE_SETTINGS_BYTES,
  NATIVE_LEAD_TEMP_SUFFIX,
  NATIVE_LEAD_GENERATED_ENV_KEYS,
  NATIVE_LEAD_CONFLICT_ENV_KEYS,
  NATIVE_LEAD_SETTINGS_CODES,
  NativeLeadSettingsError,
  validateNativeLeadEndpoint,
  validateNativeLeadDescriptor,
  descriptorIdentityFromStat,
  readExplicitNativeLeadSettings,
  mergeNativeLeadSettings,
  nativeLeadGeneratedEnv,
  prepareNativeLeadSettings,
  adoptNativeLeadSettings,
};
