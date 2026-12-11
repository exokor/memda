// @a4-section release-filesystem/part-02 -- moved verbatim from ../release-filesystem.js (V lines 1229-2431) by tools/split-section.js. Edit the body
// normally; after any edit run `node tools/split-section.js rebuild <entry>` (see docs/contributing/split-files.md).
module.exports = function a4Section(srv) { // @a4-prelude-begin
'use strict';
let ALLOWED_ISSUE_CODES, DEFAULT_ISSUE_CODE, ID_LABEL_PHRASES, ID_PATTERN, IMMUTABLE_CLEANUP_STATES,
  IMMUTABLE_ISSUE_PHASES, IMMUTABLE_PUBLICATIONS, IMMUTABLE_SYNC_STATES, MAX_COMPONENT_LENGTH, MAX_ID_LENGTH,
  METADATA_KINDS, OPERATION_GROUP_FOR_KIND, OPERATION_KINDS, OWNED_GROUP_LAYOUT_FIELDS, OWNERSHIP_ISSUE_CODE,
  RETAINING_OPERATION_PHASES, SHA256_HEX, STORAGE_ANCHOR_FILE, STORAGE_ANCHOR_MAX_BYTES,
  STORAGE_ANCHOR_SCHEMA_VERSION, admitAndHoldDirectory, assertMetadataTargetAdmissible, attachFilesystemCleanup,
  captureTreeInventory, carryFilesystemCleanupOnto, carryReadRefusal, createDescriptorLedger,
  createPhaseRecorder, filesystemCleanup, fs, holdOwnedDirectory, inventoryDifference, mergeFilesystemCleanup,
  openHeldDirectory, operationObservation, path, prepareOwnedNewLeaf, readCheckedRegularFile,
  readOwnCleanupData, readOwnDataProperty, releaseOperationFailure;
srv.$mirrors({
  ALLOWED_ISSUE_CODES: (v) => { ALLOWED_ISSUE_CODES = v; },
  DEFAULT_ISSUE_CODE: (v) => { DEFAULT_ISSUE_CODE = v; }, ID_LABEL_PHRASES: (v) => { ID_LABEL_PHRASES = v; },
  ID_PATTERN: (v) => { ID_PATTERN = v; }, IMMUTABLE_CLEANUP_STATES: (v) => { IMMUTABLE_CLEANUP_STATES = v; },
  IMMUTABLE_ISSUE_PHASES: (v) => { IMMUTABLE_ISSUE_PHASES = v; },
  IMMUTABLE_PUBLICATIONS: (v) => { IMMUTABLE_PUBLICATIONS = v; },
  IMMUTABLE_SYNC_STATES: (v) => { IMMUTABLE_SYNC_STATES = v; },
  MAX_COMPONENT_LENGTH: (v) => { MAX_COMPONENT_LENGTH = v; }, MAX_ID_LENGTH: (v) => { MAX_ID_LENGTH = v; },
  METADATA_KINDS: (v) => { METADATA_KINDS = v; },
  OPERATION_GROUP_FOR_KIND: (v) => { OPERATION_GROUP_FOR_KIND = v; },
  OPERATION_KINDS: (v) => { OPERATION_KINDS = v; },
  OWNED_GROUP_LAYOUT_FIELDS: (v) => { OWNED_GROUP_LAYOUT_FIELDS = v; },
  OWNERSHIP_ISSUE_CODE: (v) => { OWNERSHIP_ISSUE_CODE = v; },
  RETAINING_OPERATION_PHASES: (v) => { RETAINING_OPERATION_PHASES = v; },
  SHA256_HEX: (v) => { SHA256_HEX = v; }, STORAGE_ANCHOR_FILE: (v) => { STORAGE_ANCHOR_FILE = v; },
  STORAGE_ANCHOR_MAX_BYTES: (v) => { STORAGE_ANCHOR_MAX_BYTES = v; },
  STORAGE_ANCHOR_SCHEMA_VERSION: (v) => { STORAGE_ANCHOR_SCHEMA_VERSION = v; },
  admitAndHoldDirectory: (v) => { admitAndHoldDirectory = v; },
  assertMetadataTargetAdmissible: (v) => { assertMetadataTargetAdmissible = v; },
  attachFilesystemCleanup: (v) => { attachFilesystemCleanup = v; },
  captureTreeInventory: (v) => { captureTreeInventory = v; },
  carryFilesystemCleanupOnto: (v) => { carryFilesystemCleanupOnto = v; },
  carryReadRefusal: (v) => { carryReadRefusal = v; },
  createDescriptorLedger: (v) => { createDescriptorLedger = v; },
  createPhaseRecorder: (v) => { createPhaseRecorder = v; },
  filesystemCleanup: (v) => { filesystemCleanup = v; }, fs: (v) => { fs = v; },
  holdOwnedDirectory: (v) => { holdOwnedDirectory = v; },
  inventoryDifference: (v) => { inventoryDifference = v; },
  mergeFilesystemCleanup: (v) => { mergeFilesystemCleanup = v; },
  openHeldDirectory: (v) => { openHeldDirectory = v; },
  operationObservation: (v) => { operationObservation = v; }, path: (v) => { path = v; },
  prepareOwnedNewLeaf: (v) => { prepareOwnedNewLeaf = v; },
  readCheckedRegularFile: (v) => { readCheckedRegularFile = v; },
  readOwnCleanupData: (v) => { readOwnCleanupData = v; },
  readOwnDataProperty: (v) => { readOwnDataProperty = v; },
  releaseOperationFailure: (v) => { releaseOperationFailure = v; },
});
// @a4-prelude-end

/**
 * The exported ONE-SHOT owned-new-leaf wrapper for callers that need no post-return authority (the
 * shared-config copies and the genuine empty backup marker). It prepares the leaf, requires a clean
 * settlement, and returns ONLY the historical `{created, path}` shape -- the captured BigInt identity
 * is deliberately NOT leaked to a caller that has no use for it.
 */
function writeOwnedNewLeaf({ dir, name, payload, installRoot = null, assertAuthority = null } = {}, { fsOps = fs, record = null } = {}) {
  const leaf = prepareOwnedNewLeaf({ installRoot, dir, name, payload, assertAuthority }, { fsOps, record });
  if (!leaf.created) return Object.freeze({ created: false, path: leaf.path });
  // The COMPLETE original canonical chain is rechecked again immediately BEFORE this one-shot
  // clean return, while the created inode and its read guard are still held -- so a clean result is
  // never produced from a chain that moved after `wx`.
  if (!leaf.assertOriginal()) {
    const settled = leaf.settle();
    throw attachFilesystemCleanup(null, filesystemCleanup({
      state: 'retained', effect: 'created', issues: [...settled.issues, { phase: 'cleanup', code: OWNERSHIP_ISSUE_CODE }],
    }), 'RELEASE_FILESYSTEM_INVALID', 'invalid owned leaf');
  }
  const settled = leaf.settle();
  if (settled.state !== 'complete') {
    throw attachFilesystemCleanup(null, filesystemCleanup({
      state: 'retained', effect: 'created', issues: settled.issues,
    }), 'RELEASE_FILESYSTEM_INVALID', 'invalid owned leaf');
  }
  return Object.freeze({ created: true, path: leaf.path });
}

// ── The ONE stale-lease internal-stem grammar ───────────────────────────────────────────────
// The stem is `stale-update-lease-<sanitized canonical ISO>-<validated UUID>`; the published leaf
// appends `.json`, preserving the archive name this module already wrote. The UUID and the canonical-ISO
// time grammar are owned here, so no caller may smuggle an arbitrary receipt component through.
const STALE_LEASE_STEM_PREFIX = 'stale-update-lease-';
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const STAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;
const STANDARD_UUID_LENGTH = 36;
const STALE_STAMP_LENGTH = 24;

/** The one fixed typed refusal for an ownership/identifier refusal. Static message: it carries no
 *  caller value, no user path, no raw OS or parser snippet. */
function releaseFilesystemRefusal(phrase) {
  const error = new Error(phrase);
  error.code = 'RELEASE_FILESYSTEM_INVALID';
  return error;
}

function ownershipRefusal() {
  return releaseFilesystemRefusal('invalid owned release path');
}

/** Exact whole-string safe-component match. `ID_PATTERN` carries NO `$` anchor at all -- and a JS
 *  `$` outside multiline mode only ever matches at the end of input -- so the whole-string invariant
 *  is enforced by comparing the CONSUMED length against the whole input rather than by the anchor: a
 *  trailing LF/CR/NUL, an embedded separator, a traversal component or an oversized name all fail. */
function isSafeComponent(value, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) return false;
  const match = ID_PATTERN.exec(value);
  return match !== null && match[0].length === value.length;
}

/** The one release-identifier grammar. `label` is one of the fixed internal roles. */
/** Own-property lookup into one of the module's fixed enums. An inherited name (`constructor`,
 *  `toString`, `__proto__`, ...) is NOT a role: it must refuse with the fixed typed error rather than
 *  reach an inherited function or raise a raw TypeError. */
function fixedEnumValue(enumeration, key) {
  if (typeof key !== 'string' || !Object.hasOwn(enumeration, key)) return undefined;
  return enumeration[key];
}

function assertReleaseId(value, label) {
  const phrase = fixedEnumValue(ID_LABEL_PHRASES, label);
  if (phrase === undefined) throw releaseFilesystemRefusal('invalid release identifier label');
  if (!isSafeComponent(value, MAX_ID_LENGTH)) throw releaseFilesystemRefusal(`invalid ${phrase} id`);
  return value;
}

/** Whole-string RFC-4122 UUID: the match must consume the ENTIRE value, so a trailing line
 *  terminator, separator or traversal component can never pass. */
function isSafeUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

/** Canonical ISO-8601 instant or the fixed typed refusal. A FINITE date is checked first so a
 *  malformed value is the static refusal rather than a leaked `RangeError`. */
function canonicalIsoTimestamp(value) {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) throw releaseFilesystemRefusal('invalid metadata timestamp');
  return new Date(time).toISOString();
}

/** The sanitized stamp spelling of a canonical ISO instant (`:`/`.` become `-`). */
function sanitizeIsoStamp(iso) {
  return String(iso).replace(/[^0-9A-Za-z]/g, '-');
}

/** The COMPLETE internal stem for a validated stored lease record. Both components are validated
 *  by their own owner before they are concatenated, so the name needs no interpolation of
 *  untrusted content. */
function staleLeaseStem({ acquiredAt, token } = {}) {
  if (!isSafeUuid(token)) throw releaseFilesystemRefusal('invalid metadata path');
  const canonical = canonicalIsoTimestamp(acquiredAt);
  return `${STALE_LEASE_STEM_PREFIX}${sanitizeIsoStamp(canonical)}-${token}`;
}

/** Validate the exact stale-lease stem grammar. The timestamp is re-derived from the sanitized
 *  spelling and must round-trip to the SAME canonical instant, so a non-canonical spelling (a
 *  missing millisecond field, a bare `Z` offset, a rolled-over field) refuses rather than naming an
 *  archive whose timestamp was never a real canonical instant. */
function assertStaleLeaseStem(value) {
  const refusal = releaseFilesystemRefusal('invalid metadata path');
  if (typeof value !== 'string') throw refusal;
  if (!value.startsWith(STALE_LEASE_STEM_PREFIX)) throw refusal;
  const rest = value.slice(STALE_LEASE_STEM_PREFIX.length);
  if (rest.length !== STALE_STAMP_LENGTH + 1 + STANDARD_UUID_LENGTH) throw refusal;
  if (rest[STALE_STAMP_LENGTH] !== '-') throw refusal;
  const stamp = rest.slice(0, STALE_STAMP_LENGTH);
  const token = rest.slice(STALE_STAMP_LENGTH + 1);
  if (!isSafeUuid(token)) throw refusal;
  const match = STAMP_PATTERN.exec(stamp);
  if (!match) throw refusal;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${match[7]}Z`;
  let canonical;
  try {
    canonical = canonicalIsoTimestamp(iso);
  } catch {
    throw refusal;
  }
  if (canonical !== iso || sanitizeIsoStamp(iso) !== stamp) throw refusal;
  return value;
}

/** Map an arbitrary thrown value onto the fixed allowed issue-code set. */
function normalizeIssueCode(code) {
  if (typeof code === 'string' && ALLOWED_ISSUE_CODES.has(code)) return code;
  return DEFAULT_ISSUE_CODE;
}

/** Read a thrown value's `code` WITHOUT ever running an arbitrary getter: an injected/hostile throw
 *  may be a frozen object, a Proxy or a primitive, and reading `.code` on it must never turn a
 *  bounded refusal into a masked TypeError. */
function safeErrorCode(error) {
  try {
    if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return undefined;
    const code = error.code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/** A typed ownership refusal is reported as OWNERSHIP; every other unknown code is IO_ERROR. */
function issueCodeOf(error) {
  const code = safeErrorCode(error);
  if (code === 'RELEASE_FILESYSTEM_INVALID') return OWNERSHIP_ISSUE_CODE;
  return normalizeIssueCode(code);
}

/** The ONE bounded immutable-publication outcome. Every field is validated into its fixed enum, and
 *  at most one issue survives per phase, so a publisher can never leak an unbounded diagnostic. */
function immutableOutcome({
  path: target = null,
  publication = 'unknown',
  sync = 'uncertain',
  cleanup = 'retained',
  issues = [],
} = {}) {
  const bounded = [];
  const seen = new Set();
  for (const issue of Array.isArray(issues) ? issues : []) {
    if (!issue || typeof issue !== 'object' || !IMMUTABLE_ISSUE_PHASES.includes(issue.phase)) continue;
    if (seen.has(issue.phase)) continue;
    seen.add(issue.phase);
    bounded.push(Object.freeze({ phase: issue.phase, code: normalizeIssueCode(issue.code) }));
  }
  return Object.freeze({
    path: typeof target === 'string' ? target : null,
    publication: IMMUTABLE_PUBLICATIONS.includes(publication) ? publication : 'unknown',
    sync: IMMUTABLE_SYNC_STATES.includes(sync) ? sync : 'uncertain',
    cleanup: IMMUTABLE_CLEANUP_STATES.includes(cleanup) ? cleanup : 'retained',
    issues: Object.freeze(bounded),
  });
}

/** The public lexical layout helper. Pure: path resolution only, no filesystem access, so callers
 *  that must not touch disk (read-only inspection, dry-run planning) can still derive names. */
function releaseLayout(installRoot) {
  const root = path.resolve(installRoot);
  return {
    installRoot: root,
    releasesDir: path.join(root, 'releases'),
    stagingDir: path.join(root, '.staging'),
    sharedDir: path.join(root, '.state'),
    sharedConfigDir: path.join(root, '.state', 'config'),
    sharedDataDir: path.join(root, '.state', 'data'),
    backupDir: path.join(root, '.state', 'backups'),
    receiptsDir: path.join(root, 'receipts'),
    currentLink: path.join(root, 'current'),
    previousLink: path.join(root, 'previous'),
  };
}

function containedIn(owner, candidate) {
  const relative = path.relative(owner, candidate);
  return relative === ''
    || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** lstat presence, with ANY non-absence error treated as an ownership refusal. `ENOTDIR` reports a
 *  non-directory ancestor, which is an ownership failure rather than a genuinely missing leaf, so it
 *  is reported as absence here and refused by `assertMissingBelowReachableAncestor` below. */
function readEntry(target) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw ownershipRefusal();
  }
}

/** A genuinely missing leaf is admitted only below a REACHABLE ancestor: the nearest existing
 *  ancestor must resolve to a directory. Missing intermediate components are fine (the leaf is
 *  simply not there yet), but a dangling/looped alias or a non-directory ancestor anywhere above the
 *  leaf must be refused rather than concealed as "simply absent". */
function assertMissingBelowReachableAncestor(target) {
  let current = path.dirname(target);
  for (;;) {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw ownershipRefusal();
      stat = null;
    }
    if (!stat) {
      const parent = path.dirname(current);
      if (parent === current) throw ownershipRefusal();
      current = parent;
      continue;
    }
    let real;
    let realStat;
    try {
      real = fs.realpathSync(current);
      realStat = fs.statSync(real);
    } catch {
      throw ownershipRefusal();
    }
    if (!realStat.isDirectory()) throw ownershipRefusal();
    return;
  }
}

/** Canonicalize an explicit caller root alias ONCE. An existing root must resolve to a directory;
 *  a genuinely missing root is planned below its nearest existing reachable directory. A dangling or
 *  looped alias, an inaccessible ancestor and a non-directory root/ancestor all refuse. It never
 *  creates anything and never infers a path from the environment. */
function canonicalInstallRoot(installRoot) {
  if (typeof installRoot !== 'string' || !installRoot) throw ownershipRefusal();
  let current = path.resolve(installRoot);
  const missing = [];
  for (;;) {
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error.code !== 'ENOENT') throw ownershipRefusal();
      const parent = path.dirname(current);
      if (parent === current) throw ownershipRefusal();
      missing.unshift(path.basename(current));
      current = parent;
      continue;
    }
    let real;
    try {
      real = fs.realpathSync(current);
    } catch {
      throw ownershipRefusal();
    }
    let realStat;
    try {
      realStat = fs.statSync(real);
    } catch {
      throw ownershipRefusal();
    }
    if (!realStat.isDirectory()) throw ownershipRefusal();
    return missing.length ? path.join(real, ...missing) : real;
  }
}

/** A directory role that may legitimately be an internal alias: it must resolve to a directory
 *  inside-or-equal its declared physical owner. Genuinely missing stays missing (no creation). */
function resolveOwnedDirectoryAlias(owner, candidate) {
  const stat = readEntry(candidate);
  if (!stat) {
    assertMissingBelowReachableAncestor(candidate);
    return null;
  }
  let real;
  let realStat;
  try {
    real = fs.realpathSync(candidate);
    realStat = fs.statSync(real);
  } catch {
    throw ownershipRefusal();
  }
  if (!realStat.isDirectory() || !containedIn(owner, real)) throw ownershipRefusal();
  return real;
}

/** A directory role that must be a REAL non-link directory (or genuinely missing). */
function resolveRealOwnedDirectory(owner, candidate) {
  const stat = readEntry(candidate);
  if (!stat) {
    assertMissingBelowReachableAncestor(candidate);
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw ownershipRefusal();
  let real;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    throw ownershipRefusal();
  }
  if (!containedIn(owner, real)) throw ownershipRefusal();
  return real;
}

/** An owned metadata leaf must be a real regular file or genuinely absent. An alias (even one that
 *  resolves inside the installation) is conservatively refused for these destinations. */
function assertOwnedRegularLeaf(target) {
  const stat = readEntry(target);
  if (!stat) {
    assertMissingBelowReachableAncestor(target);
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw ownershipRefusal();
  return stat;
}

/** Pointer admission. Both the validation AND the returned `slotDir` are anchored to the captured
 *  PHYSICAL releases group: a caller-supplied root alias may be retargeted after inspection, and a
 *  returned re-resolvable alias would then let the caller read/execute a DIFFERENT root than the one
 *  that was validated. The public lexical `slotPath(installRoot, slotId)` helper stays lexical/pure
 *  and is deliberately not the authority for an inspected pointer return. */
function inspectPointer(layout, name, platform = process.platform) {
  const link = name === 'current' ? layout.currentLink : layout.previousLink;
  // On win32 the pointer SET is the `pointers.json` fact and the same-named junction there is
  // only a convenience view of it, so the stored target is read from the file; on POSIX, from the link.
  const stat = platform === 'win32' ? null : readEntry(link);
  if (platform !== 'win32' && !stat) { assertMissingBelowReachableAncestor(link); return null; }
  if (stat && !stat.isSymbolicLink()) throw ownershipRefusal();
  let target = null;
  if (platform === 'win32') {
    try { target = JSON.parse(fs.readFileSync(path.join(layout.installRoot, 'pointers.json'), 'utf8'))[name]; } catch { target = null; }
    if (typeof target !== 'string') return null;
  } else {
    try { target = fs.readlinkSync(link); } catch { throw ownershipRefusal(); }
  }
  const prefix = `releases${path.sep}`;
  if (path.isAbsolute(target) || !target.startsWith(prefix)) throw ownershipRefusal();
  const slotId = assertReleaseId(target.slice(prefix.length), 'release-slot');
  if (target !== path.join('releases', slotId)) throw ownershipRefusal();
  const slotDir = path.join(layout.releasesDir, slotId);
  const slotStat = readEntry(slotDir);
  if (!slotStat) throw ownershipRefusal();
  if (slotStat.isSymbolicLink() || !slotStat.isDirectory()) throw ownershipRefusal();
  return Object.freeze({ slotId, target, slotDir });
}

/** Read-only ownership inspection of one explicit installation root. Returns a fresh deeply frozen
 *  record; it creates, renames and removes nothing while validating. `.git` is opaque Git metadata,
 *  never an owned control directory, so it is not inspected at all. */
function inspectReleaseOwnership(installRoot, { platform = process.platform } = {}) {
  const root = canonicalInstallRoot(installRoot);
  const stat = readEntry(root);
  const rootExists = stat !== null;
  if (rootExists && (stat.isSymbolicLink() || !stat.isDirectory())) throw ownershipRefusal();
  const base = releaseLayout(root);

  let stateDir = null;
  let configDir = null;
  let dataDir = null;
  let backupDir = null;
  let pointers = { current: null, previous: null };

  if (rootExists) {
    // Control directories are real non-link directories, EXCEPT the two pre-existing hierarchical
    // aliases the env owner already permits: `.state` may canonicalize inside-or-equal this physical
    // root, and `.state/config` inside-or-equal that canonical state owner.
    resolveRealOwnedDirectory(root, base.releasesDir);
    resolveRealOwnedDirectory(root, base.stagingDir);
    resolveRealOwnedDirectory(root, base.receiptsDir);
    assertOwnedRegularLeaf(path.join(root, '.update-lease.json'));
    assertOwnedRegularLeaf(path.join(root, 'update-failed.json'));
    stateDir = resolveOwnedDirectoryAlias(root, base.sharedDir);
    if (stateDir) {
      dataDir = resolveRealOwnedDirectory(stateDir, path.join(stateDir, 'data'));
      backupDir = resolveRealOwnedDirectory(stateDir, path.join(stateDir, 'backups'));
      configDir = resolveOwnedDirectoryAlias(stateDir, path.join(stateDir, 'config'));
      // The durable storage anchors are one owned named REGULAR-or-ABSENT leaf under
      // the CANONICAL state owner. A symlinked, directory or otherwise nonregular leaf refuses here,
      // before any reader in this module is allowed to look at it.
      assertOwnedRegularLeaf(path.join(stateDir, STORAGE_ANCHOR_FILE));
      if (configDir) assertOwnedRegularLeaf(path.join(configDir, 'memda-config.json'));
    }
    pointers = {
      current: inspectPointer(base, 'current', platform),
      previous: inspectPointer(base, 'previous', platform),
    };
  }

  const layout = Object.freeze({
    installRoot: root,
    releasesDir: base.releasesDir,
    stagingDir: base.stagingDir,
    sharedDir: stateDir || base.sharedDir,
    sharedConfigDir: configDir || path.join(stateDir || base.sharedDir, 'config'),
    sharedDataDir: dataDir || path.join(stateDir || base.sharedDir, 'data'),
    backupDir: backupDir || path.join(stateDir || base.sharedDir, 'backups'),
    receiptsDir: base.receiptsDir,
    currentLink: base.currentLink,
    previousLink: base.previousLink,
  });
  return Object.freeze({
    layout,
    rootExists,
    pointers: Object.freeze({ current: pointers.current, previous: pointers.previous }),
  });
}

// ── The durable storage anchors ──────────────────────────────────────────────────────────────
/**
 * The ONE fixed typed refusal for an unreadable or non-canonical anchor leaf. It carries no raw JSON
 * parser text, no stored value and no private pathname.
 */
function storageAnchorRefusal() {
  return releaseFilesystemRefusal('invalid storage anchors');
}

function isAbsoluteAnchorPath(value) {
  return typeof value === 'string' && value.length > 0 && path.isAbsolute(value);
}

/**
 * The caller's SUPPLIED context, reduced to exactly the two anchor paths.
 *
 * Only `ctmDataDir` and `memdaDataDir` are ever READ (as own DATA), and only those two are ever
 * WRITTEN: the persisted document is the closed `{schemaVersion, ctmDataDir, memdaDataDir}` schema, so
 * a caller passing the full resolved storage context can never leak a backup preference, a runtime
 * fact or a ledger into the durable anchors. A relative path, a missing field and a non-record all
 * refuse.
 */
function normalizeAnchorContext(context) {
  if (context === null || typeof context !== 'object' || Array.isArray(context)) throw storageAnchorRefusal();
  const ctmDataDir = readOwnDataProperty(context, 'ctmDataDir');
  const memdaDataDir = readOwnDataProperty(context, 'memdaDataDir');
  if (!isAbsoluteAnchorPath(ctmDataDir) || !isAbsoluteAnchorPath(memdaDataDir)) throw storageAnchorRefusal();
  return Object.freeze({
    ctmDataDir: path.resolve(ctmDataDir),
    memdaDataDir: path.resolve(memdaDataDir),
  });
}

/**
 * Read the ONE durable storage-anchor leaf, or null when it is genuinely ABSENT.
 *
 * The named leaf is admitted by `inspectReleaseOwnership` (regular-or-absent, under the canonical
 * state owner, so an internally contained `.state` alias is still that same owner), and its BYTES are
 * then read through the ONE checked regular-file reader under a finite 64 KiB lstat+fstat bound that
 * is decided BEFORE a byte is consumed. The schema is CLOSED: exactly
 * `{schemaVersion:1, ctmDataDir:<absolute>, memdaDataDir:<absolute>}`.
 *
 * A missing leaf is null; a dangling link, a directory/nonregular entry, an unreadable file, an
 * oversized or malformed document and any non-canonical key/path all refuse. This reader never
 * creates, migrates, deletes or rewrites anything, and it never writes application data or env.
 */
function readStorageAnchors(installRoot) {
  const ownership = inspectReleaseOwnership(installRoot);
  if (!ownership.rootExists) return null;
  const target = path.join(ownership.layout.sharedDir, STORAGE_ANCHOR_FILE);
  const occupancy = readEntry(target);
  if (!occupancy) return null;
  // Re-derived here (not merely relied on from `inspectReleaseOwnership`) so this reader is safe even
  // when the caller inspected a canonical alias separately.
  if (occupancy.isSymbolicLink() || !occupancy.isFile()) throw storageAnchorRefusal();
  let read;
  try {
    read = readCheckedRegularFile(fs, target, {
      captureBytes: true,
      maxBytes: STORAGE_ANCHOR_MAX_BYTES,
    });
  } catch (primary) {
    // The read-resource diagnostic is CARRIED, never dropped, while the public refusal stays fixed.
    throw carryReadRefusal(primary, 'RELEASE_FILESYSTEM_INVALID', 'invalid storage anchors');
  }
  let parsed;
  try {
    parsed = JSON.parse(read.bytes.toString('utf8'));
  } catch {
    throw storageAnchorRefusal();
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw storageAnchorRefusal();
  const keys = Object.keys(parsed).sort();
  if (keys.length !== 3
      || keys[0] !== 'ctmDataDir' || keys[1] !== 'schemaVersion' || keys[2] !== 'memdaDataDir'
      || parsed.schemaVersion !== STORAGE_ANCHOR_SCHEMA_VERSION
      || !isAbsoluteAnchorPath(parsed.ctmDataDir)
      || !isAbsoluteAnchorPath(parsed.memdaDataDir)) {
    throw storageAnchorRefusal();
  }
  return Object.freeze({
    ctmDataDir: path.resolve(parsed.ctmDataDir),
    memdaDataDir: path.resolve(parsed.memdaDataDir),
  });
}

/**
 * Persist the anchors ONCE, under the caller's ALREADY-HELD update lease.
 *
 * The lease is deliberately NOT acquired, verified or invented here: serialization is the caller's
 * integration obligation, and this function has no `skipLease`/`claimed` escape hatch to abuse.
 *
 * Semantics: an existing VALID anchor that already names these two directories is an exact-match
 * no-op; an existing DIFFERENT anchor is never replaced (the installation's recorded storage identity
 * is not this caller's to rewrite); and a genuinely missing leaf is created exclusively through the
 * ONE owned-new-leaf writer under a retained hold on the canonical state owner, so no
 * atomic-rename-overwrite, second metadata kind or foreign backup owner is introduced. The hold and
 * the leaf writer's own descriptor are each settled exactly once, and the admitted cleanup carrier is
 * preserved on every fault.
 */
function persistStorageAnchors({ installRoot, context } = {}, { fsOps = fs } = {}) {
  const anchors = normalizeAnchorContext(context);
  const ownership = inspectReleaseOwnership(installRoot);
  if (!ownership.rootExists) throw storageAnchorRefusal();
  const stateDir = ownership.layout.sharedDir;
  const target = path.join(stateDir, STORAGE_ANCHOR_FILE);
  const payload = `${JSON.stringify({
    schemaVersion: STORAGE_ANCHOR_SCHEMA_VERSION,
    ctmDataDir: anchors.ctmDataDir,
    memdaDataDir: anchors.memdaDataDir,
  })}\n`;
  const present = readEntry(target);
  if (present) {
    if (present.isSymbolicLink() || !present.isFile()) throw storageAnchorRefusal();
    // The existing bytes are VALIDATED before they are compared, so a malformed anchor refuses
    // instead of being silently adopted as "already correct".
    const existing = readStorageAnchors(ownership.layout.installRoot);
    if (existing === null) throw storageAnchorRefusal();
    if (existing.ctmDataDir === anchors.ctmDataDir && existing.memdaDataDir === anchors.memdaDataDir) {
      return Object.freeze({ created: false, path: target });
    }
    throw storageAnchorRefusal();
  }
  let hold;
  try {
    hold = holdOwnedDirectory(fsOps, stateDir, { label: 'storage-anchors' });
  } catch (error) {
    throw carryFilesystemCleanupOnto(storageAnchorRefusal(), error);
  }
  let created = null;
  let failure = null;
  try {
    created = writeOwnedNewLeaf({
      installRoot: ownership.layout.installRoot,
      dir: stateDir,
      name: STORAGE_ANCHOR_FILE,
      payload,
      // The ORIGINAL canonical state identity is asserted by the leaf writer around its one `wx`, so a
      // state directory replaced mid-write can never receive this anchor.
      assertAuthority: () => {
        if (!hold.matches()) throw storageAnchorRefusal();
      },
    }, { fsOps });
  } catch (error) {
    failure = error;
  }
  const settled = hold.close();
  if (failure !== null) {
    const carried = readOwnCleanupData(readOwnDataProperty(failure, 'filesystemCleanup'));
    const holdCleanup = filesystemCleanup({ state: settled.state, effect: 'none', issues: settled.issues });
    throw attachFilesystemCleanup(
      failure,
      carried === null ? holdCleanup : mergeFilesystemCleanup(carried, holdCleanup),
      'RELEASE_FILESYSTEM_INVALID',
      'invalid storage anchors',
    );
  }
  if (!created.created || settled.state !== 'complete') {
    throw attachFilesystemCleanup(null, filesystemCleanup({
      state: 'retained', effect: created.created ? 'created' : 'none', issues: settled.issues,
    }), 'RELEASE_FILESYSTEM_INVALID', 'invalid storage anchors');
  }
  return Object.freeze({ created: true, path: created.path });
}

/** READ/COPY admission for one shared source leaf. Returns the canonical existing regular file, or
 *  null for a genuinely missing source. Healthy flat external file/parent aliases are accepted: this
 *  is copy admission, not containment, and the original owner is never rewritten. */
function resolveReadableSharedSource(sourcePath) {
  if (typeof sourcePath !== 'string' || !sourcePath) throw releaseFilesystemRefusal('invalid shared source');
  const resolved = path.resolve(sourcePath);
  const stat = readEntry(resolved);
  if (!stat) {
    assertMissingBelowReachableAncestor(resolved);
    return null;
  }
  let real;
  let realStat;
  try {
    real = fs.realpathSync(resolved);
    realStat = fs.statSync(real);
  } catch {
    throw releaseFilesystemRefusal('invalid shared source');
  }
  if (!realStat.isFile()) throw releaseFilesystemRefusal('invalid shared source');
  try {
    fs.accessSync(real, fs.constants.R_OK);
  } catch {
    throw releaseFilesystemRefusal('invalid shared source');
  }
  return real;
}

/** The target must be contained in the canonical config owner AND every EXISTING component between
 *  the config owner and the leaf must be a REAL non-link directory. A genuinely missing intermediate
 *  is fine (the leaf is simply not there yet) but a linked, dangling or non-directory one refuses, so
 *  a nested canonical env-owner target such as `<config>/nested/shared.env` is supported without
 *  ever creating a directory or following an alias outside the owner. */
function assertContainedRealParents(owner, target) {
  if (!containedIn(owner, target)) throw releaseFilesystemRefusal('invalid shared config');
  let current = path.dirname(target);
  for (;;) {
    if (current === owner) break;
    if (!containedIn(owner, current)) throw releaseFilesystemRefusal('invalid shared config');
    const stat = readEntry(current);
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      throw releaseFilesystemRefusal('invalid shared config');
    }
    const parent = path.dirname(current);
    if (parent === current) throw releaseFilesystemRefusal('invalid shared config');
    current = parent;
  }
  const ownerStat = readEntry(owner);
  if (!ownerStat || ownerStat.isSymbolicLink() || !ownerStat.isDirectory()) {
    throw releaseFilesystemRefusal('invalid shared config');
  }
}

/** Create one owned config leaf exclusively. The target may be nested inside the inspected canonical
 *  config owner through real reachable parents; a present regular target is preserved, and a missing
 *  one is created wx 0600 with a complete write/close. This never mkdirs, and it only ever removes
 *  the leaf it created itself. For `.env` the caller must pass the env owner's already-canonical
 *  target -- this is not a second env resolver. */
function createSharedConfigFileIfMissing({ installRoot, filePath, contents } = {}, { fsOps = fs } = {}) {
  if (typeof filePath !== 'string' || !filePath) throw releaseFilesystemRefusal('invalid shared config');
  const ownership = inspectReleaseOwnership(installRoot);
  if (!ownership.rootExists) throw releaseFilesystemRefusal('invalid shared config');
  const configDir = ownership.layout.sharedConfigDir;
  const target = path.resolve(filePath);
  assertContainedRealParents(configDir, target);
  const present = readEntry(target);
  if (present) {
    if (present.isSymbolicLink() || !present.isFile()) throw releaseFilesystemRefusal('invalid shared config');
    return Object.freeze({ created: false, path: target });
  }
  const payload = typeof contents === 'string' ? contents : String(contents ?? '');
  // The SAME private owned-new-leaf routine the mutable writer and the
  // shared-state copy plan use. The created 0600 leaf's own inode is captured immediately and the
  // failure path removes it ONLY while that identity and the held parent still match; a foreign
  // collided/replaced/unidentified leaf is retained rather than unlinked by pathname.
  return writeOwnedNewLeaf(
    {
      installRoot: ownership.layout.installRoot,
      dir: path.dirname(target),
      name: path.basename(target),
      payload,
    },
    { fsOps },
  );
}

/**
 * The ONE created-directory operation owner.
 *
 * `kind` is one of the three fixed roles (`stage`/`backup`/`archive`) and maps onto an ALREADY
 * admitted owned layout group; the caller has validated the real slot/transaction/archive
 * identifier, and this helper only admits one safe component. Creation is an exclusive, NON
 * recursive 0700 mkdir under the held group; the physical root, the group, (for a stage) the fixed
 * releases destination group and the created child are all retained as open directory descriptors
 * with exact BigInt dev/ino/type identity, so a substituted root/group/child refuses further
 * mutation instead of being cleaned through.
 *
 * The returned closure is the ONLY authority. `snapshotBinding()` yields fresh plain DATA for a
 * child process to verify against (an expectation, never cleanup authority), and `sealCreationTree`
 * records the created tree ONCE so a later abort can prove the whole tree is still the one this
 * operation created before it deletes anything. There is no portable directory NOREPLACE claim and
 * no hostile same-UID guarantee: the cooperative update lease is the concurrency contract.
 */
function createOwnedDirectoryOperation(options = {}, { fsOps = fs } = {}) {
  if (!fsOps || typeof fsOps.openSync !== 'function' || typeof fsOps.mkdirSync !== 'function') {
    throw releaseFilesystemRefusal('invalid owned operation');
  }
  const kind = options.kind;
  const group = fixedEnumValue(OPERATION_GROUP_FOR_KIND, kind);
  const field = group === undefined ? undefined : fixedEnumValue(OWNED_GROUP_LAYOUT_FIELDS, group);
  if (field === undefined || !OPERATION_KINDS.includes(kind)) throw releaseFilesystemRefusal('invalid owned operation');
  const name = options.name;
  if (!isSafeComponent(name, MAX_COMPONENT_LENGTH)) throw releaseFilesystemRefusal('invalid owned operation');

  const physicalRoot = canonicalInstallRoot(options.installRoot);
  const ownership = inspectReleaseOwnership(physicalRoot);
  if (!ownership.rootExists) throw releaseFilesystemRefusal('invalid owned operation');
  const layout = ownership.layout;
  const groupDir = layout[field];
  const releasesDir = layout.releasesDir;
  const groupStat = readEntry(groupDir);
  // The group must be an ALREADY admitted real non-link directory. This helper never creates a
  // control directory and never accepts an arbitrary target.
  if (!groupStat || groupStat.isSymbolicLink() || !groupStat.isDirectory()) {
    throw releaseFilesystemRefusal('invalid owned operation');
  }
  const child = path.join(groupDir, name);
  // Occupied ANY type -- a real file/dir, a dangling link, an equal-content directory -- is not
  // owned by this operation, so it refuses rather than adopting or replacing the occupant.
  if (readEntry(child) !== null) throw releaseFilesystemRefusal('invalid owned operation');

  const local = createPhaseRecorder();
  const record = (phase, code) => local.record(phase, code);
  const ledger = createDescriptorLedger(fsOps, record);
  const state = {
    movement: 'not-moved',
    operationPath: child,
    sealed: null,
    copyProof: null,
    closed: false,
    closedObservation: null,
    treeRemoved: false,
    retained: false,
    childHold: null,
  };
  let rootHold = null;
  let groupHold = null;
  let releasesHold = null;
  let stateHold = null;
  const ancestorHolds = [];

  const retainedPhase = () => RETAINING_OPERATION_PHASES.some((phase) => local.seen.has(phase));
  /** The ONE cleanup derivation. A settled descriptor close is required before `complete`; an
   *  intentional output retention (a moved valid release, or a completed archive/backup) is NOT a
   *  failure merely because the tree exists; and a stage that is still not-moved without its own
   *  checked removal can never become complete. */
  const cleanupState = () => {
    if (state.retained || retainedPhase()) return 'retained';
    if (state.movement === 'moved') return state.closed ? 'complete' : 'unknown';
    if (state.movement === 'unknown') return 'unknown';
    if (kind !== 'stage') return state.closed ? 'complete' : 'unknown';
    if (state.treeRemoved) return state.closed ? 'complete' : 'unknown';
    return 'unknown';
  };
  const observe = () => operationObservation({
    kind,
    path: state.operationPath,
    movement: state.movement,
    cleanup: cleanupState(),
    sourceDigest: state.copyProof === null ? null : state.copyProof.sourceDigest,
    destinationDigest: state.copyProof === null ? null : state.copyProof.destinationDigest,
    issues: local.issues,
  });
  /** Every held-identity check in ONE place. After an intentional, checked tree removal the created
   *  child is EXPECTED to be gone, so its absence is not reported as an ownership loss. */
  const ownedNow = () => {
    if (!heldDirectoryMatches(fsOps, physicalRoot, rootHold)) return false;
    if (!heldDirectoryMatches(fsOps, groupDir, groupHold)) return false;
    if (releasesHold && !heldDirectoryMatches(fsOps, releasesDir, releasesHold)) return false;
    // The relevant canonical STATE ancestor between the root and a backup/archive group is
    // held and rechecked exactly like the group itself, so a state directory moved outside and
    // replaced by an alias back into the installation is a changed canonical chain, not an admission.
    if (stateHold && !heldDirectoryMatches(fsOps, layout.sharedDir, stateHold)) return false;
    // EVERY intermediate original physical ancestor between the root and the operation group
    // is rechecked too, so an alias swapped in for an intermediate directory (e.g. `deep` for a
    // contained `.state` that resolves to `<root>/deep/state-real`) is a changed canonical chain even
    // while the terminal state/group inodes still match.
    for (const hold of ancestorHolds) {
      if (!heldDirectoryMatches(fsOps, hold.dir, hold)) return false;
    }
    if (state.childHold && !state.treeRemoved
        && !heldDirectoryMatches(fsOps, state.operationPath, state.childHold)) return false;
    return true;
  };
  const closeGuards = () => {
    if (state.closed) return state.closedObservation;
    // The required ORIGINAL identity is rechecked while the descriptors are still live.
    if (!ownedNow()) {
      record('reconcile', OWNERSHIP_ISSUE_CODE);
      state.retained = true;
    }
    state.closed = true;
    ledger.closeAll();
    state.closedObservation = observe();
    return state.closedObservation;
  };
  /** A creation-phase failure carries the ACTUAL retained directory observation (never a bare
   *  refusal) and settles every acquired descriptor exactly once. */
  const failCreation = (primary, effect) => {
    state.retained = true;
    record('hold', OWNERSHIP_ISSUE_CODE);
    ledger.closeAll();
    return releaseOperationFailure(primary, observe(), 'RELEASE_OPERATION_INCOMPLETE',
      'release operation creation is incomplete');
  };

  // Every REAL directory this operation will hold is ADMITTED with a read-only identity
  // FIRST, and the FINAL open/fstat is compared against that admitted identity BEFORE any mkdir
  // precheck. A root/group/relevant canonical ancestor REPLACED between admission and the final hold
  // therefore can never receive a new child. A bounded check performed only INSIDE mkdir would be
  // ordinary check/use evidence and cannot substitute for this admission-to-hold comparison.
  // The created-operation hold set is the root, the group, its terminal state/releases owner
  // AND every intermediate ORIGINAL physical ancestor between them. A supported contained `.state`
  // alias can resolve to `<root>/deep/state-real`, so the intermediate `deep` directory is held as
  // well: a replacement during the final hold, or a cleanup that moves `deep` outside and aliases it
  // back, must refuse BEFORE any foreign mkdir/removal even when the terminal inodes match. Nothing is
  // recaptured and each directory is held once per acquisition.
  const terminalDir = kind === 'stage' ? releasesDir : layout.sharedDir;
  const intermediateAncestors = [];
  for (let cursor = path.dirname(groupDir);
    cursor !== physicalRoot && cursor.startsWith(`${physicalRoot}${path.sep}`);
    cursor = path.dirname(cursor)) {
    if (cursor !== groupDir && cursor !== terminalDir && cursor !== releasesDir) {
      intermediateAncestors.push(cursor);
    }
  }
  intermediateAncestors.reverse();
  const holdSpec = [
    ['root', physicalRoot],
    ...intermediateAncestors.map((dir) => ['ancestor', dir]),
    ['group', groupDir],
    kind === 'stage' ? ['releases', releasesDir] : ['state', layout.sharedDir],
  ];
  try {
    for (const [label, dir] of holdSpec) {
      const hold = admitAndHoldDirectory(fsOps, dir, ledger, label);
      if (label === 'root') rootHold = hold;
      else if (label === 'group') groupHold = hold;
      else if (label === 'releases') releasesHold = hold;
      else if (label === 'state') stateHold = hold;
      else ancestorHolds.push(hold);
    }
  } catch (error) {
    record('hold', issueCodeOf(error));
    throw failCreation(error, 'none');
  }
  // The ORIGINAL held root/group/releases are rechecked BEFORE the exclusive mkdir, so a
  // replacement during the initial hold can never receive a new child.
  if (!ownedNow()) throw failCreation(null, 'none');
  try {
    fsOps.mkdirSync(child, { mode: 0o700 });
  } catch (error) {
    record('create', issueCodeOf(error));
    throw failCreation(error, 'none');
  }
  try {
    state.childHold = openHeldDirectory(fsOps, child, ledger, 'child');
    if (!ownedNow()) throw ownershipRefusal();
  } catch (error) {
    record('create', issueCodeOf(error));
    throw failCreation(error, 'created');
  }

  return Object.freeze({
    kind,
    get path() { return state.operationPath; },
    /** Narrow held-identity assertion: every retained directory descriptor still names its admitted
     *  path and every path still names that directory. Never throws. */
    assertOwned() { return ownedNow(); },
    /** Fresh frozen plain DATA for a child process to verify against. It is an EXPECTATION, never
     *  cleanup authority: nothing in this module reconstructs ownership from it. */
    snapshotBinding() {
      return Object.freeze({
        schemaVersion: 1,
        kind,
        installRoot: physicalRoot,
        groupPath: groupDir,
        path: state.operationPath,
        rootIdentity: Object.freeze({ dev: String(rootHold.dev), ino: String(rootHold.ino) }),
        groupIdentity: Object.freeze({ dev: String(groupHold.dev), ino: String(groupHold.ino) }),
        childIdentity: Object.freeze({ dev: String(state.childHold.dev), ino: String(state.childHold.ino) }),
      });
    },
    /** The narrow trusted carrier for the ACTUAL pre-alias copy proof observed by the
     *  caller. It is diagnostic DATA, never cleanup authority, and it is never substituted for the
     *  private creation-tree identity digest. Recorded at most once. */
    setCopyProof({ sourceDigest = null, destinationDigest = null, sourceSettled = true } = {}) {
      if (state.copyProof !== null) throw releaseFilesystemRefusal('release operation already has a copy proof');
      if (!sourceSettled) record('reconcile', OWNERSHIP_ISSUE_CODE);
      state.copyProof = Object.freeze({
        sourceDigest: typeof sourceDigest === 'string' && SHA256_HEX.test(sourceDigest) ? sourceDigest : null,
        destinationDigest: typeof destinationDigest === 'string' && SHA256_HEX.test(destinationDigest)
          ? destinationDigest
          : null,
      });
      return observe();
    },
    /** Seal the created tree ONCE, before any adapter receives the stage. A second seal refuses:
     *  there is deliberately no automatic re-seal after npm/plist/native mutation, because a
     *  recaptured tree would label generated entries as owned. */
    sealCreationTree() {
      if (state.sealed) throw releaseFilesystemRefusal('release operation is already sealed');
      if (!ownedNow()) {
        record('seal', OWNERSHIP_ISSUE_CODE);
        throw releaseFilesystemRefusal('invalid owned operation');
      }
      state.sealed = captureTreeInventory(fsOps, state.operationPath, { record, ledger });
      return Object.freeze({ digest: state.sealed.digest, entries: state.sealed.entries.length });
    },
    /** Remove the captured tree ONLY when the movement memo is still `not-moved` AND the entire
     *  current tree matches the sealed creation inventory (type, identity, mode, size, hash and
     *  literal link text); otherwise the WHOLE tree is retained. Deletion is bottom-up and
     *  identity-checked per entry -- never recursive `rm` -- and a moved/unknown tree is never a
     *  cleanup target at all. Any inventory read/close uncertainty before the first delete retains
     *  the whole tree. */
    cleanupCapturedTree() {
      if (state.movement === 'moved') {
        // An intentional retention: the tree BECAME the release. That is not a cleanup failure.
        return observe();
      }
      if (state.movement === 'unknown' || !state.sealed || !ownedNow()) {
        record('cleanup', OWNERSHIP_ISSUE_CODE);
        state.retained = true;
        return observe();
      }
      let current;
      try {
        current = captureTreeInventory(fsOps, state.operationPath, { record, ledger });
      } catch {
        state.retained = true;
        return observe();
      }
      if (inventoryDifference(state.sealed.entries, current.entries, { includeIdentity: true }) !== null) {
        record('cleanup', OWNERSHIP_ISSUE_CODE);
        state.retained = true;
        return observe();
      }
      let ok = true;
      const directories = [];
      for (const entry of [...state.sealed.entries].reverse()) {
        if (!ownedNow()) { record('remove', OWNERSHIP_ISSUE_CODE); ok = false; break; }
        const absolute = path.join(state.operationPath, ...entry.rel.split('/'));
        if (entry.type === 'dir') { directories.push([absolute, entry]); continue; }
        let stat;
        try {
          stat = fsOps.lstatSync(absolute, { bigint: true });
        } catch (error) {
          record('remove', issueCodeOf(error));
          ok = false;
          break;
        }
        if (entry.type === 'file') {
          if (stat.isSymbolicLink() || !stat.isFile()
              || stat.dev !== BigInt(entry.dev) || stat.ino !== BigInt(entry.ino)) {
            record('remove', OWNERSHIP_ISSUE_CODE);
            ok = false;
            break;
          }
        } else if (!stat.isSymbolicLink()) {
          record('remove', OWNERSHIP_ISSUE_CODE);
          ok = false;
          break;
        } else {
          // The IMMEDIATE link check compares the sealed BigInt dev/ino and type TOGETHER with the
          // literal: a same-text replacement created after the whole-tree prepass is a DIFFERENT
          // inode and must never be unlinked as if it were the sealed link.
          if (stat.dev !== BigInt(entry.dev) || stat.ino !== BigInt(entry.ino)) {
            record('remove', OWNERSHIP_ISSUE_CODE);
            ok = false;
            break;
          }
          let literal;
          try {
            literal = fsOps.readlinkSync(absolute);
          } catch (error) {
            record('remove', issueCodeOf(error));
            ok = false;
            break;
          }
          if (literal !== entry.target) {
            record('remove', OWNERSHIP_ISSUE_CODE);
            ok = false;
            break;
          }
        }
        try {
          fsOps.unlinkSync(absolute);
        } catch (error) {
          record('remove', issueCodeOf(error));
          ok = false;
          break;
        }
      }
      if (ok) {
        for (const [absolute, entry] of directories) {
          if (!ownedNow()) { record('remove', OWNERSHIP_ISSUE_CODE); ok = false; break; }
          let stat;
          try {
            stat = fsOps.lstatSync(absolute, { bigint: true });
          } catch (error) {
            record('remove', issueCodeOf(error));
            ok = false;
            break;
          }
          if (stat.isSymbolicLink() || !stat.isDirectory()
              || stat.dev !== BigInt(entry.dev) || stat.ino !== BigInt(entry.ino)) {
            record('remove', OWNERSHIP_ISSUE_CODE);
            ok = false;
            break;
          }
          try {
            fsOps.rmdirSync(absolute);
          } catch (error) {
            record('remove', issueCodeOf(error));
            ok = false;
            break;
          }
        }
      }
      // The created child ITSELF is the last known directory: a clean captured tree removes it once
      // every sealed descendant is gone, so the owned group is left exactly as it was found.
      if (ok) {
        // The ORIGINAL root/group/releases authority is rechecked IMMEDIATELY before the final child
        // removal, so a group replaced after the last descendant unlink cannot be cleaned through.
        if (!ownedNow()) {
          record('remove', OWNERSHIP_ISSUE_CODE);
          ok = false;
        }
      }
      if (ok) {
        let stat = null;
        try {
          stat = fsOps.lstatSync(state.operationPath, { bigint: true });
        } catch (error) {
          record('remove', issueCodeOf(error));
          ok = false;
        }
        if (ok && (stat.isSymbolicLink() || !stat.isDirectory()
            || stat.dev !== state.childHold.dev || stat.ino !== state.childHold.ino)) {
          record('remove', OWNERSHIP_ISSUE_CODE);
          ok = false;
        }
        if (ok) {
          try {
            fsOps.rmdirSync(state.operationPath);
          } catch (error) {
            record('remove', issueCodeOf(error));
            ok = false;
          }
        }
      }
      state.treeRemoved = ok;
      if (!ok) state.retained = true;
      return observe();
    },
    /** Intentional retention: the owned guards are settled exactly once and the obligation is
     *  reported rather than silently dropped. Sticky: a later close can never turn it clean. */
    retain() {
      if (!state.retained) {
        state.retained = true;
        record('cleanup', OWNERSHIP_ISSUE_CODE);
      }
      return closeGuards();
    },
    observe,
    /** Close the held guards exactly once. A repeated call returns the CACHED settled truth: no
     *  descriptor is retried and no replacement namespace is freshly adopted. */
    close() {
      return closeGuards();
    },
    /** Move a created STAGE child onto the fixed `releases/<validated-slot-id>` destination. Not
     *  available for backup/archive kinds. The movement memo is written IMMEDIATELY after a
     *  successful rename, before any fallible follow-up. */
    moveToRelease({ slotId } = {}) {
      if (kind !== 'stage') throw releaseFilesystemRefusal('invalid owned operation');
      const id = assertReleaseId(slotId, 'release-slot');
      const destination = path.join(releasesDir, id);
      if (!ownedNow() || readEntry(destination) !== null) {
        record('move', OWNERSHIP_ISSUE_CODE);
        throw releaseFilesystemRefusal('invalid owned operation');
      }
      try {
        fsOps.renameSync(state.operationPath, destination);
      } catch (error) {
        // `moved` only for the ACTUAL held inode at the destination; `not-moved` only for the own
        // held source PLUS a PROVEN-absent destination; a foreign or unreadable destination is
        // `unknown`. Equal bytes are never movement proof and the final is never unlinked. Both
        // probes are independent, non-throwing and tri-state, so a probe failure is a bounded
        // secondary observation rather than a replacement for this move's primary.
        const ownChild = { dev: String(state.childHold.dev), ino: String(state.childHold.ino) };
        const atDestination = probeEntryIdentity(fsOps, destination, ownChild, 'dir');
        const atSource = probeEntryIdentity(fsOps, state.operationPath, ownChild, 'dir');
        if (atDestination === 'own') {
          state.movement = 'moved';
          state.operationPath = destination;
        } else if (atSource === 'own' && atDestination === 'absent') {
          state.movement = 'not-moved';
        } else {
          state.movement = 'unknown';
          record('reconcile', OWNERSHIP_ISSUE_CODE);
        }
        record('move', issueCodeOf(error));
        throw releaseOperationFailure(error, observe(), 'RELEASE_OPERATION_UNCERTAIN',
          'release operation move is uncertain');
      }
      state.movement = 'moved';
      state.operationPath = destination;
      return observe();
    },
  });
}

function metadataTarget(ownership, kind, id) {
  if (kind === 'failure' || kind === 'in-progress') return path.join(ownership.layout.installRoot, kind === 'failure' ? 'update-failed.json' : 'update-in-progress.json');
  if (kind === 'receipt') {
    const safeId = assertReleaseId(id, 'transaction');
    return path.join(ownership.layout.receiptsDir, `update-${safeId}.json`);
  }
  // The stale-lease archive is an immutable COPY of the captured raw lease bytes. Its user
  // component is the complete internal STEM, and the `.json` suffix preserves the existing archive
  // name this module already wrote.
  if (kind === 'stale-lease') {
    return path.join(ownership.layout.receiptsDir, `${assertStaleLeaseStem(id)}.json`);
  }
  throw releaseFilesystemRefusal('invalid metadata path');
}

/** Read-only resolution of one owned metadata destination. There is no arbitrary relative-path
 *  capability: the only kinds are `receipt` (a safe transaction id), `stale-lease` (the complete
 *  validated internal stem) and `failure`.
 *
 *  Optional `requireAbsent` (a BOOLEAN, default false) lets a WRITER preflight collision before it
 *  initializes anything: `requireAbsent: true` is defined for the two immutable destinations
 *  (`receipt`, `stale-lease`) and reuses the EXISTING central `assertMetadataTargetAdmissible`
 *  policy read-only (any occupied leaf refuses). It initializes nothing and adds no second leaf
 *  policy. The default (false) path is unchanged for readers and the mutable failure flag, and an
 *  unknown kind or an unsupported argument combination is the fixed typed `invalid metadata path`
 *  refusal. */
function metadataFilePath({ installRoot, kind, id, requireAbsent = false } = {}) {
  if (!METADATA_KINDS.includes(kind)) throw releaseFilesystemRefusal('invalid metadata path');
  if (typeof requireAbsent !== 'boolean') throw releaseFilesystemRefusal('invalid metadata path');
  if (requireAbsent && kind !== 'receipt' && kind !== 'stale-lease') throw releaseFilesystemRefusal('invalid metadata path');
  const ownership = inspectReleaseOwnership(installRoot);
  const target = metadataTarget(ownership, kind, id);
  if (requireAbsent) assertMetadataTargetAdmissible(kind, target);
  return target;
}

/**
 * The ONE non-throwing TRI-STATE entry probe, shared by every move/link reconciliation and immediate
 * cleanup check. It NEVER throws, so a probe failure can never replace the original phase primary. It
 * distinguishes the EXACT captured identity (`own`), a PROVEN absent entry (`absent`, only for
 * ENOENT) and everything else (`foreign`: replaced, linked, unreadable or unknown). An optional
 * `expect` (`file`/`dir`/`link`) additionally requires the captured TYPE, so a same-inode entry whose
 * type changed is still `foreign`.
 */
function probeEntryIdentity(fsOps, candidate, identity, expect = null) {
  if (identity === null || identity === undefined) return 'foreign';
  let stat;
  try {
    stat = fsOps.lstatSync(candidate, { bigint: true });
  } catch (error) {
    return safeErrorCode(error) === 'ENOENT' ? 'absent' : 'foreign';
  }
  if (String(stat.dev) !== String(identity.dev) || String(stat.ino) !== String(identity.ino)) return 'foreign';
  if (expect === 'link' && !stat.isSymbolicLink()) return 'foreign';
  if (expect === 'dir' && (stat.isSymbolicLink() || !stat.isDirectory())) return 'foreign';
  if (expect === 'file' && (stat.isSymbolicLink() || !stat.isFile())) return 'foreign';
  return 'own';
}

/** Compare a CURRENT non-link directory to a retained `open`+`fstat` hold by exact BigInt
 *  device/inode and type. The CURRENT path is read with `lstat` and must be a REAL non-link
 *  directory: a `stat` would follow a directory SYMLINK that points back at the held object and
 *  keep dev/ino identical, admitting exactly the substitution this check exists to refuse. The LIVE
 *  held descriptor is re-`fstat`ed too, so a hold whose descriptor was already closed (or whose
 *  inode was unlinked and its number reused) can never satisfy the comparison. ctime and link count
 *  are deliberately NOT compared: this protocol changes the link count of a held directory's child,
 *  and ctime is not an identity. Returns a boolean and never throws, so a caller that must refuse
 *  (rather than abort) can treat every unreadable/absent/aliased state as a refusal. */
function heldDirectoryMatches(fsOps, dir, hold) {
  if (!hold || typeof hold.fd !== 'number') return false;
  let current;
  try {
    current = fsOps.lstatSync(dir, { bigint: true });
  } catch {
    return false;
  }
  if (current.isSymbolicLink() || !current.isDirectory()) return false;
  if (current.dev !== hold.dev || current.ino !== hold.ino) return false;
  let live;
  try {
    live = fsOps.fstatSync(hold.fd, { bigint: true });
  } catch {
    return false;
  }
  return live.isDirectory() && live.dev === hold.dev && live.ino === hold.ino;
}
// @a4-epilogue-begin
srv.$provide({
  get writeOwnedNewLeaf() { return writeOwnedNewLeaf; },
  get releaseFilesystemRefusal() { return releaseFilesystemRefusal; },
  get ownershipRefusal() { return ownershipRefusal; }, get isSafeComponent() { return isSafeComponent; },
  get fixedEnumValue() { return fixedEnumValue; }, get assertReleaseId() { return assertReleaseId; },
  get isSafeUuid() { return isSafeUuid; }, get canonicalIsoTimestamp() { return canonicalIsoTimestamp; },
  get sanitizeIsoStamp() { return sanitizeIsoStamp; }, get staleLeaseStem() { return staleLeaseStem; },
  get assertStaleLeaseStem() { return assertStaleLeaseStem; },
  get normalizeIssueCode() { return normalizeIssueCode; }, get safeErrorCode() { return safeErrorCode; },
  get issueCodeOf() { return issueCodeOf; }, get immutableOutcome() { return immutableOutcome; },
  get releaseLayout() { return releaseLayout; }, get containedIn() { return containedIn; },
  get readEntry() { return readEntry; },
  get assertMissingBelowReachableAncestor() { return assertMissingBelowReachableAncestor; },
  get canonicalInstallRoot() { return canonicalInstallRoot; },
  get inspectReleaseOwnership() { return inspectReleaseOwnership; },
  get readStorageAnchors() { return readStorageAnchors; },
  get persistStorageAnchors() { return persistStorageAnchors; },
  get resolveReadableSharedSource() { return resolveReadableSharedSource; },
  get createSharedConfigFileIfMissing() { return createSharedConfigFileIfMissing; },
  get createOwnedDirectoryOperation() { return createOwnedDirectoryOperation; },
  get metadataTarget() { return metadataTarget; }, get metadataFilePath() { return metadataFilePath; },
  get probeEntryIdentity() { return probeEntryIdentity; },
  get heldDirectoryMatches() { return heldDirectoryMatches; },
}, 'ffffffffffffffffffffffffffffff');
}; // @a4-epilogue-end
