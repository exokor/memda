'use strict';

/**
 * The ONE canonical runtime policy.
 *
 * This module is the single pure validator/deriver for `packages/shared/release-runtime-policy.json`, the
 * closed DATA record that names the runtime a public payload must run on and the four official
 * archives for it. It is consumed by
 *   - the fixed-root runtime guard (`tools/check-node-abi.js`),
 *   - the public manifest projector (the installer package's build-surface module), and
 *   - the release-authority distribution owner (the release-baseline tool),
 * so exactly one validator exists and no second selector can drift from it.
 *
 * Purity contract: node builtins only (node:crypto), no filesystem, no network, no application or
 * native module, no environment and no clock. The validator is CLOSED: an unknown key, an
 * inherited field, an accessor property, a prototype other than Object.prototype/null, a coerced
 * value or a `toJSON` hook is refused rather than normalized, so a malformed record can never be
 * quietly reinterpreted as a valid one. Success returns a FRESH deeply frozen projection of the
 * record -- never the caller's object, never a cached instance.
 *
 * The archive NAME and URL are derived here from the policy version and the fixed official
 * distribution origin; there is no caller-supplied URL field. Nothing in this module fetches,
 * verifies or executes an archive: policy mechanics are not archive authentication and not release
 * qualification.
 */

const crypto = require('node:crypto');

/** The one canonical DATA path, relative to an application root. */
const RELEASE_RUNTIME_POLICY_RELATIVE_PATH = 'packages/shared/release-runtime-policy.json';
/** The four supported official distribution targets, in canonical order. These are REQUIRED of every
 *  policy record: a record that omits one is refused, exactly as before. */
const ARCHIVE_TARGETS = Object.freeze(['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']);
/**
 * The two additional targets a policy
 * record MAY carry — official `node-v<version>-win-<arch>.zip`, verified against the same
 * `SHASUMS256.txt`. They are OPTIONAL keys, not required ones: the four POSIX targets above stay the
 * record's required shape (a record written before Windows support still validates byte for byte),
 * and a record that does name a Windows target gets that target's digest carried and derived. The
 * archive kind is `zip` (the only extension Windows publishes).
 */
const WINDOWS_ARCHIVE_TARGETS = Object.freeze(['win32-arm64', 'win32-x64']);
/** Every target this module knows, required ones first, in canonical order. */
const KNOWN_ARCHIVE_TARGETS = Object.freeze([...ARCHIVE_TARGETS, ...WINDOWS_ARCHIVE_TARGETS]);
/** The archive extension per platform: darwin tar.gz, linux tar.xz, win32 zip. */
const ARCHIVE_EXTENSIONS = Object.freeze({ darwin: 'tar.gz', linux: 'tar.xz', win32: 'zip' });
/**
 * The DISTRIBUTION-platform token nodejs.org uses in an archive FILE NAME. Only win32 differs: the
 * official Windows archives are `node-v<version>-win-<arch>.(zip|7z)`, never `win32-…`. The policy
 * KEY stays `win32-<arch>` -- the Node `process.platform` spelling every other consumer (probe,
 * cache directory, cross-binding law) already compares against -- and this ONE table is what turns
 * that key into the file name and URL the fixed official origin actually serves.
 */
const DISTRIBUTION_PLATFORM_TOKENS = Object.freeze({ win32: 'win' });
/** The official file-name token for a policy platform: the platform itself unless the table says
 *  otherwise (`win32` -> `win`). */
function distributionPlatformToken(platform) {
  return DISTRIBUTION_PLATFORM_TOKENS[platform] || platform;
}
/** The one fixed official distribution origin. The archive path below it is derived, never policy. */
const DISTRIBUTION_ORIGIN = 'https://nodejs.org/dist';
const POLICY_SCHEMA = 1;
const RUNTIME_ROLE_SCHEMA = 1;
const RUNTIME_CACHE_MODE = 'versioned';
const ROLE_SOURCE = 'source';
const ROLE_PUBLIC = 'public';
/**
 * Drift repair: the `source` role's OPTIONAL, EXPLICIT mode selector.
 *
 * The `source` role covers two real environments with different runtime contracts, and the one
 * exported guard must serve both, so the mode is DECLARED in the root manifest rather than inferred
 * from PATH, from a file's presence or from the directory name:
 *
 *   'pin'     (absent by default) -- an owner checkout: the root's own exact `.node-version` pin and
 *             its own `tools/node-bin.sh` resolver, with the running interpreter equal to the pin at
 *             the pin's ABI. This is the historical SOURCE contract and stays the default, so a
 *             record written before this selector existed validates byte for byte.
 *   'minimum' -- a public open-source checkout: the root manifest's own `engines.node` minimum
 *             (`>=x.y.z`) and a running interpreter at or above it. No pin is compared and no
 *             resolver is executed.
 *
 * The value is a CLOSED set: an unknown or non-string selector is refused by the validator, so a
 * malformed declaration can never be reinterpreted as the other mode.
 */
const SOURCE_CHECK_PIN = 'pin';
const SOURCE_CHECK_MINIMUM = 'minimum';
const SOURCE_CHECK_VALUES = Object.freeze([SOURCE_CHECK_PIN, SOURCE_CHECK_MINIMUM]);
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const EXACT_VERSION = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/u;
const POSITIVE_DECIMAL = /^[1-9][0-9]*$/u;
const POLICY_KEYS = Object.freeze([
  'schema',
  'nodeVersion',
  'npmVersion',
  'modules',
  'supportedReleaseMajors',
  'runtimeCache',
  'archives',
]);
/** The REQUIRED per-entry key: the digest of the target's PRIMARY official artifact (linux `.tar.xz`,
 *  darwin `.tar.gz`, win32 `.zip`). */
const ARCHIVE_PRIMARY_KEYS = Object.freeze(['sha256']);
/**
 * On a Linux host with no `xz-utils`: the per-entry key pinning the OFFICIAL `.tar.gz`
 * SIBLING of a `.tar.xz` primary artifact. nodejs.org publishes both encodings of every POSIX
 * release, and `tar -xJf` execs the HOST's own `xz`, so on a host without it the primary artifact
 * cannot be unpacked at all. This digest is what the installer's recovery authenticates the sibling
 * against, which is why the recovery never reads a live `SHASUMS256.txt`: the sibling is pinned here
 * with the same strictness as the primary, and a record that pins nothing for a Linux target simply
 * has no fallback (the refusal names the missing tool).
 *
 * The key is OPTIONAL and admitted ONLY on the targets whose primary artifact is `.tar.xz`
 * (`GZIP_ARCHIVE_TARGETS`): the canonical record pins it for both Linux targets, while a darwin entry
 * (whose primary IS the `.tar.gz`) or a win32 entry (`.zip`) that carried it would be refused as an
 * unknown key rather than holding a second, unread digest.
 */
const ARCHIVE_GZIP_KEY = 'gzipSha256';
const ARCHIVE_KEYS = Object.freeze([...ARCHIVE_PRIMARY_KEYS, ARCHIVE_GZIP_KEY]);
/** The targets whose PRIMARY artifact is `.tar.xz`, derived from this module's own constants. */
const GZIP_ARCHIVE_TARGETS = Object.freeze(
  ARCHIVE_TARGETS.filter((target) => ARCHIVE_EXTENSIONS[target.split('-')[0]] === 'tar.xz'),
);
const ROLE_SOURCE_KEYS = Object.freeze(['schemaVersion', 'role']);
/** The wider ALLOWED set for a `source` record that declares its mode: the selector is OPTIONAL, so
 *  it is admitted rather than demanded (the same allowed-wider-than-required shape as
 *  `assertEntryKeys`). */
const ROLE_SOURCE_CHECK_KEYS = Object.freeze(['schemaVersion', 'role', 'check']);
const ROLE_PUBLIC_KEYS = Object.freeze(['schemaVersion', 'role', 'policySha256']);

class ReleaseRuntimePolicyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReleaseRuntimePolicyError';
    this.code = 'RELEASE_RUNTIME_POLICY_INVALID';
  }
}

function refuse(message) {
  throw new ReleaseRuntimePolicyError(message);
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Closed-record shape: a plain object whose every own property is an enumerable DATA property,
// with no symbol key and no `toJSON` hook. Returns the own descriptor map so every caller reads
// VALUES from it instead of walking the prototype chain (an inherited field is never a value).
//
// Every diagnostic here is a FIXED label: a property NAME (or an array's named property) is
// caller-provided text, so echoing it would let arbitrary input reach the guard's bounded stderr.
// STRUCTURAL positions only (a numeric index) are interpolated.
function closedRecordDescriptors(value, subject) {
  if (!isPlainRecord(value)) refuse(subject + ' must be a plain object');
  if (Object.getOwnPropertySymbols(value).length > 0) refuse(subject + ' must not carry symbol keys');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.prototype.hasOwnProperty.call(descriptors, 'toJSON')) {
    refuse(subject + ' must not define toJSON');
  }
  for (const key of Object.keys(descriptors)) {
    const descriptor = descriptors[key];
    if (typeof descriptor.get === 'function' || typeof descriptor.set === 'function') {
      refuse(subject + ' must carry only data properties, never accessors');
    }
    if (descriptor.enumerable !== true) {
      refuse(subject + ' must carry only enumerable own properties');
    }
  }
  return descriptors;
}

function assertExactKeys(descriptors, allowed, subject) {
  const unknown = Object.keys(descriptors).filter((key) => !allowed.includes(key));
  if (unknown.length) refuse(subject + ' carries an unknown key');
  const missing = allowed.filter((key) => !Object.prototype.hasOwnProperty.call(descriptors, key));
  if (missing.length) refuse(subject + ' is missing required key(s): ' + missing.join(', '));
}

/**
 * Like `assertExactKeys`, but with the ALLOWED set wider than the REQUIRED one, so a key can be
 * admitted without being demanded. A Linux entry's `.tar.gz` sibling pin (`ARCHIVE_GZIP_KEY`) is
 * exactly that: recognised -- and refused on any target that is not `.tar.xz` -- but optional, so a
 * record written before that change still validates byte for byte. The two diagnostics are the same fixed
 * labels `assertExactKeys` emits when its allowed and required sets coincide.
 */
function assertEntryKeys(descriptors, allowed, required, subject) {
  const unknown = Object.keys(descriptors).filter((key) => !allowed.includes(key));
  if (unknown.length) refuse(subject + ' carries an unknown key');
  const missing = required.filter((key) => !Object.prototype.hasOwnProperty.call(descriptors, key));
  if (missing.length) refuse(subject + ' is missing required key(s): ' + missing.join(', '));
}

function ownData(descriptors, key) {
  const descriptor = descriptors[key];
  return descriptor ? descriptor.value : undefined;
}

/**
 * Validate the canonical runtime-policy DATA record and return a fresh deeply frozen projection.
 * Every field is closed and exact: an unknown/missing key, an inherited or accessor value, a
 * non-canonical version/module string, a major list that is not EXACTLY the record's own single
 * selected major, an unknown archive target or a non-lowercase-hex digest is refused.
 */
function validateReleaseRuntimePolicy(input) {
  const subject = 'release runtime policy';
  const descriptors = closedRecordDescriptors(input, subject);
  assertExactKeys(descriptors, POLICY_KEYS, subject);

  const schema = ownData(descriptors, 'schema');
  if (schema !== POLICY_SCHEMA) refuse(subject + '.schema must be exactly ' + POLICY_SCHEMA);

  const versions = {};
  for (const field of ['nodeVersion', 'npmVersion']) {
    const value = ownData(descriptors, field);
    if (typeof value !== 'string' || !EXACT_VERSION.test(value)) {
      refuse(subject + '.' + field + ' must be an exact numeric x.y.z version string');
    }
    versions[field] = value;
  }

  const modules = ownData(descriptors, 'modules');
  if (typeof modules !== 'string' || !POSITIVE_DECIMAL.test(modules)) {
    refuse(subject + '.modules must be a canonical positive decimal string (no leading zero)');
  }

  const runtimeCache = ownData(descriptors, 'runtimeCache');
  if (runtimeCache !== RUNTIME_CACHE_MODE) {
    refuse(subject + ".runtimeCache must be exactly '" + RUNTIME_CACHE_MODE + "'");
  }

  // EXACTLY the one selected major of `nodeVersion`. A list is not a future-major approval: any
  // second entry (or a hole, a named property or an accessor element) is refused outright.
  const majorSubject = subject + '.supportedReleaseMajors';
  const major = Number(versions.nodeVersion.split('.')[0]);
  const majorsValue = ownData(descriptors, 'supportedReleaseMajors');
  if (!Array.isArray(majorsValue)) refuse(majorSubject + ' must be an array');
  if (majorsValue.length !== 1) refuse(majorSubject + ' must name exactly one release major');
  if (Object.keys(majorsValue).length !== 1) refuse(majorSubject + ' must not carry named properties');
  const majorDescriptor = Object.getOwnPropertyDescriptor(majorsValue, '0');
  if (!majorDescriptor) refuse(majorSubject + ' must be a dense array');
  if (typeof majorDescriptor.get === 'function' || typeof majorDescriptor.set === 'function') {
    refuse(majorSubject + '[0] must be a data property, not an accessor');
  }
  const selectedMajor = majorDescriptor.value;
  if (typeof selectedMajor !== 'number' || !Number.isSafeInteger(selectedMajor) || selectedMajor <= 0) {
    refuse(majorSubject + '[0] must be a positive integer');
  }
  if (selectedMajor !== major) {
    refuse(majorSubject + ' must be exactly the selected release major ' + major);
  }

  const archiveDescriptors = closedRecordDescriptors(ownData(descriptors, 'archives'), subject + '.archives');
  // The four POSIX targets are REQUIRED; the two Windows targets are OPTIONAL. Nothing outside
  // `KNOWN_ARCHIVE_TARGETS` is admitted: an unknown target is still refused, so the record stays
  // closed over a known set rather than open.
  // The names this diagnostic echoes come from the module's own ARCHIVE_TARGETS constant, never from
  // the caller, so it stays a fixed-label message while naming exactly what the record is missing --
  // byte-identical to the pre-Windows validator's wording.
  const missingTargets = ARCHIVE_TARGETS.filter((target) => !Object.prototype.hasOwnProperty.call(archiveDescriptors, target));
  if (missingTargets.length) refuse(subject + '.archives is missing required key(s): ' + missingTargets.join(', '));
  const unknownTargets = Object.keys(archiveDescriptors).filter((target) => !KNOWN_ARCHIVE_TARGETS.includes(target));
  if (unknownTargets.length) refuse(subject + '.archives carries an unknown key');
  const archives = {};
  for (const target of KNOWN_ARCHIVE_TARGETS) {
    if (!Object.prototype.hasOwnProperty.call(archiveDescriptors, target)) continue;
    const entrySubject = subject + '.archives.' + target;
    const entryDescriptors = closedRecordDescriptors(ownData(archiveDescriptors, target), entrySubject);
    // ONLY a `.tar.xz` target admits the pinned `.tar.gz` sibling (see ARCHIVE_GZIP_KEY); every
    // other target keeps the closed single-key entry it had, and a sibling digest it must not carry is
    // refused as an unknown key. The sibling pin is OPTIONAL: `sha256` is required of every target,
    // while the sibling is merely admitted on a `.tar.xz` one (and held, when present, to exactly the
    // primary digest's strictness).
    const admitsGzip = GZIP_ARCHIVE_TARGETS.includes(target);
    assertEntryKeys(
      entryDescriptors,
      admitsGzip ? ARCHIVE_KEYS : ARCHIVE_PRIMARY_KEYS,
      ARCHIVE_PRIMARY_KEYS,
      entrySubject,
    );
    const sha256 = ownData(entryDescriptors, 'sha256');
    if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) {
      refuse(entrySubject + '.sha256 must be a lowercase hex sha256 digest');
    }
    if (!admitsGzip) {
      archives[target] = Object.freeze({ sha256 });
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(entryDescriptors, ARCHIVE_GZIP_KEY)) {
      archives[target] = Object.freeze({ sha256 });
      continue;
    }
    const gzipSha256 = ownData(entryDescriptors, ARCHIVE_GZIP_KEY);
    if (typeof gzipSha256 !== 'string' || !SHA256_HEX.test(gzipSha256)) {
      refuse(entrySubject + '.' + ARCHIVE_GZIP_KEY + ' must be a lowercase hex sha256 digest');
    }
    archives[target] = Object.freeze({ sha256, [ARCHIVE_GZIP_KEY]: gzipSha256 });
  }

  return Object.freeze({
    schema: POLICY_SCHEMA,
    nodeVersion: versions.nodeVersion,
    npmVersion: versions.npmVersion,
    modules,
    supportedReleaseMajors: Object.freeze([selectedMajor]),
    runtimeCache: RUNTIME_CACHE_MODE,
    archives: Object.freeze(archives),
  });
}

/**
 * Parse canonical policy BYTES. The returned `sha256` is the digest of the RAW bytes as received
 * -- whitespace, key order and trailing newline included -- so it identifies one exact artifact
 * and never a re-serialization of it.
 *
 * A JSON syntax failure is reported as one FIXED label: the parser's own message quotes the input,
 * so forwarding it would put arbitrary caller bytes on the guard's bounded stderr.
 */
function parseReleaseRuntimePolicy(bytes) {
  const isBytes = Buffer.isBuffer(bytes) || bytes instanceof Uint8Array;
  if (!isBytes) refuse('release runtime policy bytes must be a Buffer or Uint8Array');
  const raw = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    refuse('release runtime policy bytes are not valid JSON');
  }
  return Object.freeze({ policy: validateReleaseRuntimePolicy(parsed), sha256 });
}

/**
 * Validate one `memdaRuntime` role record. `policySha256` is the RAW canonical policy digest and
 * is required for a public role: a public role whose hash does not match is refused, and a source
 * role may never carry a hash.
 *
 * A `source` record MAY also declare its mode (`check`), and the two modes are the two halves of the
 * one SOURCE contract: `'pin'` (the default when the selector is absent) and `'minimum'`. An
 * unknown, non-string or otherwise malformed selector is refused with a fixed label.
 */
function validateRuntimeRole(value, policySha256 = null) {
  const subject = 'memdaRuntime role';
  const descriptors = closedRecordDescriptors(value, subject);
  const schemaVersion = ownData(descriptors, 'schemaVersion');
  if (schemaVersion !== RUNTIME_ROLE_SCHEMA) {
    refuse(subject + '.schemaVersion must be exactly ' + RUNTIME_ROLE_SCHEMA + ' as a number');
  }
  const role = ownData(descriptors, 'role');
  if (role === ROLE_SOURCE) {
    if (Object.prototype.hasOwnProperty.call(descriptors, 'check')) {
      assertExactKeys(descriptors, ROLE_SOURCE_CHECK_KEYS, subject);
      const check = ownData(descriptors, 'check');
      if (typeof check !== 'string' || !SOURCE_CHECK_VALUES.includes(check)) {
        refuse(subject + ".check must be exactly '" + SOURCE_CHECK_PIN + "' or '" + SOURCE_CHECK_MINIMUM + "'");
      }
      return Object.freeze({ schemaVersion: RUNTIME_ROLE_SCHEMA, role: ROLE_SOURCE, check });
    }
    assertExactKeys(descriptors, ROLE_SOURCE_KEYS, subject);
    return Object.freeze({ schemaVersion: RUNTIME_ROLE_SCHEMA, role: ROLE_SOURCE });
  }
  if (role === ROLE_PUBLIC) {
    assertExactKeys(descriptors, ROLE_PUBLIC_KEYS, subject);
    if (typeof policySha256 !== 'string' || !SHA256_HEX.test(policySha256)) {
      refuse('a public ' + subject + ' can only be validated against the raw canonical policy sha256');
    }
    if (ownData(descriptors, 'policySha256') !== policySha256) {
      refuse(subject + '.policySha256 does not match the raw canonical release runtime policy bytes');
    }
    return Object.freeze({ schemaVersion: RUNTIME_ROLE_SCHEMA, role: ROLE_PUBLIC, policySha256 });
  }
  refuse(subject + ".role must be exactly '" + ROLE_SOURCE + "' or '" + ROLE_PUBLIC + "'");
  return null;
}

/**
 * Derive the one official archive for `{ platform, arch }` from a validated policy. The filename
 * and URL are computed here (the fixed nodejs.org/dist origin plus the policy version), and the
 * digest is the policy's own record -- no caller-supplied URL, no network and no filesystem.
 */
function releaseRuntimeArchive(policy, { platform, arch } = {}) {
  const validated = validateReleaseRuntimePolicy(policy);
  const target = String(platform) + '-' + String(arch);
  // The target must be one THIS RECORD names. For the canonical four-target record the message is
  // byte-identical to the pre-Windows one; a record that carries a Windows target derives its `zip`.
  const named = Object.keys(validated.archives);
  if (!named.includes(target)) {
    refuse('release runtime archive target must be one of ' + named.join(', '));
  }
  const extension = ARCHIVE_EXTENSIONS[platform] || 'tar.xz';
  // The FILE NAME and URL use the official distribution token, not the policy key: `win32-x64` is
  // published as `node-v<version>-win-x64.zip`. On darwin/linux the token IS the platform, so the
  // two spellings coincide and nothing changes there.
  const filename = 'node-v' + validated.nodeVersion + '-' + distributionPlatformToken(platform) + '-'
    + String(arch) + '.' + extension;
  return Object.freeze({
    filename,
    url: DISTRIBUTION_ORIGIN + '/v' + validated.nodeVersion + '/' + filename,
    sha256: validated.archives[target].sha256,
  });
}

/**
 * Derive the official `.tar.gz` SIBLING of a Linux target's primary `.tar.xz` artifact. The name
 * and URL are computed here exactly as `releaseRuntimeArchive` computes the primary one (fixed origin
 * plus the policy's own version), and the digest is the policy's OWN pinned `gzipSha256`. Nothing
 * here -- and nothing in a caller -- fetches a checksum manifest: a record that pins no sibling for a
 * `.tar.xz` target is refused, which is precisely what makes the installer's recovery either a
 * pinned-digest extraction or no extraction at all.
 */
function releaseRuntimeGzipArchive(policy, { platform, arch } = {}) {
  const validated = validateReleaseRuntimePolicy(policy);
  const target = String(platform) + '-' + String(arch);
  if (!GZIP_ARCHIVE_TARGETS.includes(target)) {
    refuse('release runtime gzip archive target must be one of ' + GZIP_ARCHIVE_TARGETS.join(', '));
  }
  const gzipSha256 = validated.archives[target][ARCHIVE_GZIP_KEY];
  if (typeof gzipSha256 !== 'string') {
    refuse('release runtime gzip archive is not pinned for target ' + target);
  }
  const filename = 'node-v' + validated.nodeVersion + '-' + distributionPlatformToken(platform) + '-'
    + String(arch) + '.tar.gz';
  return Object.freeze({
    filename,
    url: DISTRIBUTION_ORIGIN + '/v' + validated.nodeVersion + '/' + filename,
    sha256: gzipSha256,
    extension: 'tar.gz',
  });
}

module.exports = {
  ARCHIVE_TARGETS,
  WINDOWS_ARCHIVE_TARGETS,
  KNOWN_ARCHIVE_TARGETS,
  GZIP_ARCHIVE_TARGETS,
  ARCHIVE_EXTENSIONS,
  DISTRIBUTION_PLATFORM_TOKENS,
  distributionPlatformToken,
  DISTRIBUTION_ORIGIN,
  RELEASE_RUNTIME_POLICY_RELATIVE_PATH,
  SOURCE_CHECK_PIN,
  SOURCE_CHECK_MINIMUM,
  SOURCE_CHECK_VALUES,
  ReleaseRuntimePolicyError,
  parseReleaseRuntimePolicy,
  releaseRuntimeArchive,
  releaseRuntimeGzipArchive,
  validateReleaseRuntimePolicy,
  validateRuntimeRole,
};
