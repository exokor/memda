'use strict';

// STEP B1: the retry-qualification BINDINGS FACTORY (source module only).
//
// This module computes the current identity of a browser retry qualification: the exact tracked
// source tree, the normalized inventory digest, the installed Playwright config hash, the project
// lockfile bytes, the runner/toolchain/dependency inputs digest, and the actual Playwright/Node
// version strings. It is the producer half of the contract whose reader already exists in
// tools/test-browser-selection-rerun.js (`readRetryUnitQualification`).
//
// Identity alone is not cold-case qualification. Installed Playwright package contents
// are included and rechecked, but the cold first-attempt producer and its native
// evidence reader must be wired before case-scope narrowing is eligible. Missing
// or unknown qualification stays file scope; an annotation alone cannot narrow.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { projectDirs } = require('./lib-repo-layout');

// The seven qualification bindings, in the exact order the artifact filename is derived from.
const QUALIFICATION_BINDINGS = Object.freeze([
  'sourceTreeOid', 'inventorySha256', 'configSha256', 'lockfileSha256',
  'runnerInputsSha256', 'playwrightVersion', 'nodeVersion',
]);

// The render root the runner hands inventory rows over prefixed with. Only the FILE token (row.file
// and titlePath[1]) is a path the installed reporter may prefix; every other title token is a
// verbatim describe/test title and must never be rewritten (a suite/title that literally starts
// with `tests/rendering/` is a genuine identity difference, not a prefix).
const RENDER_ROOT_PREFIXES = Object.freeze(['tests/rendering/', 'packages/ctm/tests/rendering/']);
const DEFAULT_CACHE_DIR = path.join(os.homedir(), '.cache', 'ctm-memda-test-results', 'browser-retry-units');
// Bounded read window: no whole-file allocation, and the allocation is capped at this many bytes
// even when a caller passes an oversized `chunkBytes` option. The fstat/path identity (including
// the same-size-rewrite timestamps) is rechecked after the stream, so a concurrent rewrite is
// refused rather than hashed mid-flight.
const MAX_READ_CHUNK_BYTES = 64 * 1024;
const LOCKFILE_CHUNK_BYTES = MAX_READ_CHUNK_BYTES;

// The scalar keys this module's own `dependencies()` runtime record is allowed to carry. `executable`
// and the per-file realpath are host/worktree paths and are deliberately NOT part of the identity:
// the Node `binaryHash` and each file's content digest are the authority.
const RUNTIME_RECORD_KEYS = Object.freeze(['node', 'abi', 'platform', 'arch', 'executable', 'binaryHash', 'files']);
const RUNTIME_SCALAR_KEYS = Object.freeze(['node', 'abi', 'platform', 'arch']);

const SHA256_HEX = /^[a-f0-9]{64}$/;
const SOURCE_OID_HEX = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function fail(message) { throw new Error(message); }

// Strip a render-root prefix at most once, from a path token only. A token that is not prefixed is
// returned unchanged; a token that is prefixed is reduced to its render-relative form.
function stripRenderPrefixOnce(value) {
  if (typeof value !== 'string' || !value) fail('inventory path token must be a non-empty string');
  const slashed = value.replace(/\\/g, '/');
  for (const prefix of RENDER_ROOT_PREFIXES) {
    if (slashed.startsWith(prefix)) return slashed.slice(prefix.length);
  }
  return slashed;
}

// Normalize the inventory to the testRoot-relative form inventoryDigest expects. `inventory` may be
// either a full parsed inventory object ({ testRoot, cases }) or a bare cases array. Only row.file
// and titlePath[1] are treated as paths; titlePath[0] (the project) and titlePath[>=2] (describe /
// test titles) are returned byte-for-byte.
function normalizeInventoryForDigest(inventory) {
  const rows = Array.isArray(inventory) ? inventory : inventory && Array.isArray(inventory.cases) ? inventory.cases : null;
  if (!rows) fail('retry qualification inventory must be a parsed inventory or a cases array');
  if (!rows.length) fail('retry qualification inventory is empty');
  const cases = rows.map((row) => {
    if (!row || typeof row !== 'object') fail('retry qualification inventory row is malformed');
    const normalized = { ...row, file: stripRenderPrefixOnce(row.file) };
    if (Array.isArray(row.titlePath) && row.titlePath.length) {
      normalized.titlePath = row.titlePath.map((token, index) => (index === 1 ? stripRenderPrefixOnce(token) : token));
    }
    return normalized;
  });
  return { testRoot: (Array.isArray(inventory) ? undefined : inventory.testRoot) || 'tests/rendering', cases };
}

// SHA256 a regular file through bounded open/read chunks. `chunkBytes` must be a positive finite
// integer and is capped at MAX_READ_CHUNK_BYTES, so no option can force an unbounded allocation. The
// identity is rechecked three ways after the stream: the fstat (size/ino/dev plus the
// same-size-rewrite timestamps mtimeMs/ctimeMs, which are the ms-resolution fields an ordinary Stats
// actually exposes), an lstat of the PATHNAME proving it still names the very inode that was opened
// (an atomic rename of a replacement file keeps the opened inode's content but changes what the path
// names), and a realpath re-resolve. A file swapped or rewritten underneath the read is refused
// rather than returning a stale/mixed digest.
function sha256FileBounded(file, { chunkBytes = LOCKFILE_CHUNK_BYTES } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('hashed file path must be absolute');
  if (!Number.isInteger(chunkBytes) || !Number.isFinite(chunkBytes) || chunkBytes <= 0) {
    fail('hashed file chunkBytes must be a positive finite integer');
  }
  const window = Math.min(chunkBytes, MAX_READ_CHUNK_BYTES);
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (error) { fail(`hashed file is unreadable: ${file} (${error.code || error.message})`); }
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) fail(`hashed path is not a regular file: ${file}`);
    let resolved;
    try { resolved = fs.realpathSync(file); } catch { fail(`hashed file path is unreadable: ${file}`); }
    const hash = crypto.createHash('sha256');
    const buffer = Buffer.alloc(Math.min(window, Math.max(1, before.size || window)));
    let position = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, position);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      position += read;
    }
    const after = fs.fstatSync(fd);
    if (after.size !== before.size || after.ino !== before.ino || after.dev !== before.dev
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) {
      fail(`hashed file changed during read: ${file}`);
    }
    if (position !== before.size) fail(`hashed file was only partially read: ${file}`);
    // The opened inode is unchanged, but the PATHNAME must still name it: an atomic rename of a
    // replacement onto this path would otherwise be invisible to the fd-only check above.
    const named = fs.lstatSync(file);
    if (named.ino !== after.ino || named.dev !== after.dev || named.mode !== after.mode) {
      fail(`hashed file path no longer names the opened file: ${file}`);
    }
    let resolvedAfter;
    try { resolvedAfter = fs.realpathSync(file); } catch { fail(`hashed file path vanished during read: ${file}`); }
    if (resolvedAfter !== resolved) fail(`hashed file path changed during read: ${file}`);
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

// Convert one absolute recorded path to a LOGICAL path relative to the inspected repo root, and
// refuse anything that escapes it (absolute on the wrong side, `..` traversal, or an empty role).
// The realpath and the transient worktree prefix are deliberately dropped: two checkout paths of the
// same tracked tree must yield the same logical role, and only the content digest is authority.
function logicalRepoRelative(repoRoot, recordedPath, label) {
  if (typeof recordedPath !== 'string' || !recordedPath) fail(`${label} path is missing`);
  if (!path.isAbsolute(recordedPath)) fail(`${label} path must be absolute: ${recordedPath}`);
  const relative = path.relative(repoRoot, recordedPath);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail(`${label} path is outside the inspected repository: ${recordedPath}`);
  }
  const slashed = relative.split(path.sep).join('/');
  if (slashed.split('/').includes('..')) fail(`${label} path traverses outside the inspected repository`);
  return slashed;
}

// Normalize the `dependencies(repoRoot)` JSON produced below into a PORTABLE, deterministic record.
// The raw string embeds absolute worktree paths ([absolute, realpath, digest] tuples), so hashing it
// verbatim would make the same tracked tree + content qualify differently in every outgoing checkout.
// This decodes the JSON, validates the known runtime scalar fields and the Node `binaryHash`, maps
// each file tuple to its logical repo-relative path, and sorts roles/keys deterministically.
// `repoRoot` omitted => EXACT tuple validation (absolute + inside + no `..` + no duplicate roles).
// `repoRoot` provided => additionally reduce each path to its logical role relative to that root.
function normalizeRunnerInputsMetadata(raw, repoRoot, label = 'runner inputs') {
  if (typeof raw !== 'string' || !raw) fail(`${label} metadata must be a JSON string`);
  let record;
  try { record = JSON.parse(raw); } catch { fail(`${label} metadata is not JSON`); }
  if (!record || typeof record !== 'object' || Array.isArray(record)) fail(`${label} metadata is malformed`);

  for (const key of Object.keys(record)) if (!RUNTIME_RECORD_KEYS.includes(key)) fail(`${label} has an unknown field: ${key}`);
  // `executable` is present in the real record but is a HOST path; it is validated as a string and
  // then deliberately not bound (the Node binaryHash is the authority).
  for (const key of [...RUNTIME_SCALAR_KEYS, 'executable']) {
    if (typeof record[key] !== 'string' || !record[key]) fail(`${label} ${key} must be a non-empty string`);
  }
  requireDigest(record.binaryHash, `${label} binaryHash`);
  if (!Array.isArray(record.files)) fail(`${label} files must be an array`);

  const rows = [];
  const roles = new Set();
  for (const tuple of record.files) {
    if (!Array.isArray(tuple) || tuple.length !== 3) fail(`${label} file entry must be a [path, realpath, digest] tuple`);
    const [full, realPath, fileDigest] = tuple;
    if (typeof full !== 'string' || !path.isAbsolute(full)) fail(`${label} file path must be absolute`);
    if (typeof realPath !== 'string' || !path.isAbsolute(realPath)) fail(`${label} file realpath must be absolute`);
    requireDigest(fileDigest, `${label} file digest`);
    const relative = repoRoot === undefined ? path.relative(path.parse(full).root, full) : logicalRepoRelative(repoRoot, full, label);
    const role = relative.split(path.sep).join('/');
    if (!role || role === '..' || role.startsWith('../') || role.split('/').includes('..')) fail(`${label} file path is outside the repository: ${full}`);
    if (!repoRoot && (role.startsWith('/') || /^[A-Za-z]:/.test(role))) fail(`${label} file path is not a relative role: ${full}`);
    if (roles.has(role)) fail(`${label} has a duplicate file role: ${role}`);
    roles.add(role);
    rows.push([role, fileDigest]);
  }
  rows.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));

  const scalars = {};
  for (const key of RUNTIME_SCALAR_KEYS) scalars[key] = record[key];
  scalars.binaryHash = record.binaryHash;
  return { scalars, files: rows };
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

// Runtime dependency identity (moved from the retired pre-push controller).
function digest(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
// The directories whose installs are runner inputs: the repository root plus the CTM, agent and
// shared-storage projects, AS THE INSPECTED TREE LAYS THEM OUT (tools/lib-repo-layout.js
// projectDirs). A literal list named the tools spellings only, so in the memda-oss layout every
// packages/*/package.json was silently left out of the identity.
const RUNNER_INPUT_PROJECTS = ['ctm', 'memda', 'shared-storage'];
function runnerInputDirs(root) {
  const dirs = projectDirs(root);
  return ['', ...RUNNER_INPUT_PROJECTS.map((project) => dirs[project]).filter((dir) => typeof dir === 'string' && dir)];
}
function dependencies(root) {
  const files = [];
  for (const sub of runnerInputDirs(root)) {
    const dir = path.join(root, sub);
    for (const file of ['package.json', 'package-lock.json', 'node_modules/.package-lock.json', 'node_modules/playwright/package.json', 'node_modules/playwright/cli.js']) {
      const full = path.join(dir, file); if (fs.existsSync(full)) files.push([full, fs.realpathSync(full), digest(full)]);
    }
  }
  return JSON.stringify({ node: process.version, abi:process.versions.modules, platform:process.platform,arch:process.arch,executable:fs.realpathSync(process.execPath),binaryHash:digest(process.execPath), files });
}

// The production boundary. Defaults are the confirmed real APIs; the second (injection) parameter
// exists ONLY so unit fixtures can supply fakes. There is no `expectedBindings` passthrough and no
// caller-supplied identity is ever trusted.
function defaultDependencies() {
  return {
    inspectReleaseSource: require('./test-browser-release').inspectReleaseSource,
    inventoryDigest: require('./browser-release-core').inventoryDigest,
    dependencies,
    sha256FileBounded,
    fingerprintInstalledPlaywright: require('./browser-runtime-fingerprint').fingerprintInstalledPlaywright,
  };
}

function resolveDependencies(injected) {
  if (injected === undefined || injected === null) return defaultDependencies();
  if (typeof injected !== 'object') fail('retry qualification dependencies must be an object');
  const resolved = { ...defaultDependencies() };
  for (const name of ['inspectReleaseSource', 'inventoryDigest', 'dependencies', 'sha256FileBounded', 'fingerprintInstalledPlaywright']) {
    if (injected[name] !== undefined) {
      if (typeof injected[name] !== 'function') fail(`retry qualification dependency ${name} must be a function`);
      resolved[name] = injected[name];
    }
  }
  return resolved;
}

function requireNonEmptyString(value, label) {
  if (typeof value !== 'string' || !value) fail(`${label} is required`);
  return value;
}

function requireDigest(value, label, pattern = SHA256_HEX) {
  if (typeof value !== 'string' || !pattern.test(value)) fail(`${label} is not a valid digest`);
  return value;
}

// The identity that must be byte-stable WITHIN a single bindings call: content hashes, the tree
// object id, the versions, AND the location fields the call itself captured (repoRoot/projectRoot/
// testRoot/cli/node). The location fields are compared only for within-call stability -- they are
// deliberately NOT hashed into any binding and never reach the cache key, so two different checkout
// paths of the same content still qualify identically (portability is proven separately).
function canonicalInspectionIdentity(inspected) {
  if (!inspected || typeof inspected !== 'object') fail('source inspection returned no identity');
  return {
    headOid: requireNonEmptyString(inspected.headOid, 'inspected headOid'),
    sourceTree: requireNonEmptyString(inspected.sourceTree, 'inspected sourceTree'),
    configHash: requireNonEmptyString(inspected.configHash, 'inspected configHash'),
    cliHash: requireNonEmptyString(inspected.cliHash, 'inspected cliHash'),
    packageJsonHash: requireNonEmptyString(inspected.packageJsonHash, 'inspected packageJsonHash'),
    playwrightVersion: requireNonEmptyString(inspected.playwrightVersion, 'inspected playwrightVersion'),
    nodeVersion: requireNonEmptyString(inspected.nodeVersion, 'inspected nodeVersion'),
    repoRoot: requireNonEmptyString(inspected.repoRoot, 'inspected repoRoot'),
    projectRoot: requireNonEmptyString(inspected.projectRoot, 'inspected projectRoot'),
    testRoot: requireNonEmptyString(inspected.testRoot, 'inspected testRoot'),
    cli: requireNonEmptyString(inspected.cli, 'inspected cli'),
    node: requireNonEmptyString(inspected.node, 'inspected node'),
  };
}

// computeRetryQualificationBindings({projectRoot,inventory,sourceLinkRecord,sourceLinkRecordSha})
// -> the exact seven-binding object. Every field is measured from the real inspected source and
// installed toolchain; a missing/malformed input throws and the production caller broadens to file
// scope on that thrown error.
function computeRetryQualificationBindings(options = {}, injected) {
  const deps = resolveDependencies(injected);
  const { projectRoot, inventory, sourceLinkRecord, sourceLinkRecordSha } = options;
  if (typeof projectRoot !== 'string' || !projectRoot) fail('retry qualification requires an explicit projectRoot');
  if (typeof deps.inspectReleaseSource !== 'function') fail('inspectReleaseSource dependency is required');
  if (typeof deps.inventoryDigest !== 'function') fail('inventoryDigest dependency is required');
  if (typeof deps.dependencies !== 'function') fail('dependencies dependency is required');
  if (typeof deps.sha256FileBounded !== 'function') fail('sha256FileBounded dependency is required');

  const normalizedInventory = normalizeInventoryForDigest(inventory);
  const inventorySha256 = requireDigest(deps.inventoryDigest(normalizedInventory), 'inventorySha256');

  const resolvedProjectRoot = path.resolve(projectRoot);
  const inspectOptions = {
    projectRoot: resolvedProjectRoot,
    repoRoot: path.resolve(resolvedProjectRoot, '..'),
    ...(sourceLinkRecord ? { sourceLinkRecord, sourceLinkRecordSha } : {}),
  };

  const before = deps.inspectReleaseSource(inspectOptions);
  const identityBefore = canonicalInspectionIdentity(before);
  const repoRoot = requireNonEmptyString(before.repoRoot, 'inspected repoRoot');
  const runnerInputsBefore = normalizeRunnerInputsMetadata(deps.dependencies(repoRoot), repoRoot);
  const installedBefore = deps.fingerprintInstalledPlaywright({ projectRoot: resolvedProjectRoot, hashFile: deps.sha256FileBounded });
  const lockfileSha256 = requireDigest(deps.sha256FileBounded(path.join(resolvedProjectRoot, 'package-lock.json')), 'lockfileSha256');
  const after = deps.inspectReleaseSource(inspectOptions);
  const identityAfter = canonicalInspectionIdentity(after);
  const runnerInputsAfter = normalizeRunnerInputsMetadata(deps.dependencies(requireNonEmptyString(after.repoRoot, 'inspected repoRoot')), requireNonEmptyString(after.repoRoot, 'inspected repoRoot'));
  const installedAfter = deps.fingerprintInstalledPlaywright({ projectRoot: resolvedProjectRoot, hashFile: deps.sha256FileBounded });

  if (stableStringify(identityAfter) !== stableStringify(identityBefore)) fail('source inspection identity drifted during qualification bindings');
  if (stableStringify(runnerInputsAfter) !== stableStringify(runnerInputsBefore)) fail('runner inputs drifted during qualification bindings');
  if (stableStringify(installedAfter) !== stableStringify(installedBefore)) fail('installed Playwright contents drifted during qualification bindings');

  const sourceTreeOid = identityBefore.sourceTree;
  requireDigest(sourceTreeOid, 'sourceTreeOid', SOURCE_OID_HEX);

  const configSha256 = requireDigest(identityBefore.configHash, 'configSha256');
  const playwrightVersion = identityBefore.playwrightVersion;
  const nodeVersion = identityBefore.nodeVersion;

  // The runnerInputsSha256 is the digest of the PORTABLE runtime/toolchain metadata (Node binary
  // hash/ABI/platform/arch plus each recorded file's content digest addressed by its logical
  // repo-relative role), plus the actual installed runtime files. Package versions
  // and the CLI alone cannot identify a rewritten implementation under tools/lib/.
  const runnerInputsSha256 = crypto.createHash('sha256').update(stableStringify({ runtime: runnerInputsBefore, installed: installedBefore })).digest('hex');

  return {
    sourceTreeOid,
    inventorySha256,
    configSha256,
    lockfileSha256,
    runnerInputsSha256,
    playwrightVersion,
    nodeVersion,
  };
}

// retryQualificationPath({bindings,cacheDir}) -> the artifact path for an EXACT set of bindings.
// The filename is SHA256(JSON.stringify(bindings)) with the keys in the canonical order above, so
// two identical binding sets always name the same artifact and any differing field names a
// different one. No cache directory is created, read or written here.
function retryQualificationPath(options = {}) {
  const { bindings, cacheDir } = options;
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) fail('retry qualification bindings are required');
  const keys = Object.keys(bindings).sort();
  if (keys.length !== QUALIFICATION_BINDINGS.length || keys.some((key, index) => key !== [...QUALIFICATION_BINDINGS].sort()[index])) {
    fail('retry qualification bindings must be exactly the seven qualification fields');
  }
  requireDigest(bindings.sourceTreeOid, 'sourceTreeOid', SOURCE_OID_HEX);
  requireDigest(bindings.inventorySha256, 'inventorySha256');
  requireDigest(bindings.configSha256, 'configSha256');
  requireDigest(bindings.lockfileSha256, 'lockfileSha256');
  requireDigest(bindings.runnerInputsSha256, 'runnerInputsSha256');
  requireNonEmptyString(bindings.playwrightVersion, 'playwrightVersion');
  requireNonEmptyString(bindings.nodeVersion, 'nodeVersion');

  const directory = cacheDir === undefined || cacheDir === null ? DEFAULT_CACHE_DIR : cacheDir;
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail('retry qualification cacheDir must be an absolute path');
  const ordered = {};
  for (const key of QUALIFICATION_BINDINGS) ordered[key] = bindings[key];
  const digest = crypto.createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
  return path.join(directory, `${digest}.json`);
}

module.exports = {
  computeRetryQualificationBindings,
  retryQualificationPath,
  QUALIFICATION_BINDINGS,
  normalizeRunnerInputsMetadata,
  stableStringify,
  sha256FileBounded,
  dependencies,
  runnerInputDirs,
};
