'use strict';

// Reviewed evaluation-asset authority.
//
// The release payload carries public evaluation data that is NOT production source: six fixed
// benchmark catalogs plus the exact reviewed synthetic project fixtures those catalogs name,
// including intentionally buggy routes and an XSS fixture. Those bytes ARE the benchmark, so
// they must ship unchanged - but they must also not be able to smuggle in a seventh catalog, a
// new fixture file, or a hand-edited case list.
//
// This module is the single validated authority for that data. It is deliberately pure: only
// node:fs / node:path / node:crypto, no application modules, no native addons, no network, no
// environment reads and no permissive fallback. Every failure throws.
//
// The manifest (packages/agent/runtime/evaluation-assets.json) is the reviewed inventory:
//   {
//     "version": 1,
//     "catalogs":     [{ "path": "benchmarks/<name>.json", "sha256": "<64 hex>", "caseIds": [] }],
//     "fixtureFiles": [{ "path": "fixtures/<fixtureId>/<file...>", "sha256": "<64 hex>",
//                        "materializeAs": ".gitignore" }]
//   }
// Paths are relative to the manifest's own directory (canonical packages/agent/runtime).
//
// `materializeAs` is the npm transport form. npm ALWAYS omits a file literally named
// `.gitignore` from a packed tarball - directory inclusion, an exact nested file entry and an
// explicit glob all drop it - so the reviewed fixtures carry their ignore files as `gitignore` and
// a consumer restores the `.gitignore` name when it materializes a project. The field is optional
// and accepts exactly one value for exactly one physical basename; anything else is a remap this
// authority refuses rather than silently shipping a file under a name it does not have.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_MANIFEST_PATH = 'packages/agent/runtime/evaluation-assets.json';
const MANIFEST_VERSION = 1;
const MANIFEST_KEYS = Object.freeze(['version', 'catalogs', 'fixtureFiles']);
const CATALOG_ENTRY_KEYS = Object.freeze(['path', 'sha256', 'caseIds']);
const FIXTURE_ENTRY_KEYS = Object.freeze(['path', 'sha256', 'materializeAs']);
// The one sanctioned transport remap: a physical `gitignore` file that becomes `.gitignore` when a
// fixture is materialized into a project.
const TRANSPORT_IGNORE_BASENAME = 'gitignore';
const MATERIALIZED_IGNORE_BASENAME = '.gitignore';
const MATERIALIZE_AS_VALUES = Object.freeze([MATERIALIZED_IGNORE_BASENAME]);
const CATALOG_DIRECTORY = 'benchmarks';
const FIXTURE_DIRECTORY = 'fixtures';
const CATALOG_BASENAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/u;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
// In-file catalog metadata marker: packages/agent/runtime/evaluation/benchmarks.js skips entries that
// carry it, so they are section comments rather than benchmark cases.
const CATALOG_COMMENT_KEY = '_comment';

function compareCodepoint(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`));
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
}

function fail(message) {
  throw new Error(`reviewed evaluation assets: ${message}`);
}

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} must be an object`);
}

function assertExactKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${label} has unknown key ${JSON.stringify(key)}`);
  }
}

// A manifest path is repository-relative and canonical. Anything absolute, separated by a
// backslash, or carrying an empty/"."/".." segment is rejected outright, never normalized away.
function assertCanonicalRelativePath(value, label) {
  if (typeof value !== 'string' || value.length === 0) fail(`${label} must be a non-empty string`);
  if (value.includes('\\')) fail(`${label} must not contain backslashes: ${value}`);
  if (path.posix.isAbsolute(value) || path.isAbsolute(value) || /^[A-Za-z]:/u.test(value)) {
    fail(`${label} must be a relative path: ${value}`);
  }
  for (const segment of value.split('/')) {
    if (segment === '') fail(`${label} must not contain an empty path segment: ${value}`);
    if (segment === '.' || segment === '..') fail(`${label} must not contain a dot segment: ${value}`);
  }
  return value;
}

function assertSha256(value, label) {
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) {
    fail(`${label} must be 64 lowercase hex characters`);
  }
  return value;
}

function assertSortedUnique(values, label) {
  const seen = new Set();
  let previous = null;
  for (const value of values) {
    if (seen.has(value)) fail(`${label} has a duplicate entry: ${value}`);
    seen.add(value);
    if (previous !== null && compareCodepoint(previous, value) > 0) {
      fail(`${label} must be deterministically sorted (found ${value} after ${previous})`);
    }
    previous = value;
  }
}

function assertCaseIds(value, label) {
  if (!Array.isArray(value)) fail(`${label} must be an array`);
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) fail(`${label} entries must be non-empty strings`);
  }
  assertSortedUnique(value, label);
  return [...value];
}

// Label every path component so a manifest can never name a file outside the canonical runtime
// root, and can never name it through a symlink - a symlinked ancestor would otherwise let a
// reviewed manifest hash bytes that are not the reviewed bytes.
function assertCanonicalRegularFile(root, relative, label) {
  const segments = relative.split('/');
  let current = root;
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code === 'ENOENT') fail(`${label} is missing: ${relative}`);
      throw error;
    }
    if (stat.isSymbolicLink()) fail(`${label} must not be reached through a symlink: ${relative}`);
    if (index === segments.length - 1) {
      if (!stat.isFile()) fail(`${label} must be a regular file: ${relative}`);
    } else if (!stat.isDirectory()) {
      fail(`${label} has a non-directory path component: ${relative}`);
    }
  }
  const canonical = fs.realpathSync(current);
  if (canonical !== current || !isContained(root, canonical)) {
    fail(`${label} escapes the canonical runtime root: ${relative}`);
  }
  return canonical;
}

function readJson(file, label) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    fail(`${label} could not be read (${file}): ${error.message}`);
  }
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    fail(`${label} is not valid JSON (${file}): ${error.message}`);
  }
  return null;
}

function sha256OfFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// The reviewed inventory of case ids: catalog entries that are benchmark cases, in exact string
// form. Section-comment markers (_comment) are skipped exactly the way benchmarks.js skips them;
// any other malformed entry fails closed rather than silently shrinking the case list.
function catalogCaseIds(entries, label) {
  if (!Array.isArray(entries)) fail(`${label} must be a JSON array of catalog entries`);
  const caseIds = [];
  const referencedFixtures = new Set();
  for (const entry of entries) {
    assertPlainObject(entry, `${label} entry`);
    if (entry[CATALOG_COMMENT_KEY] !== undefined) continue;
    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      fail(`${label} has a catalog entry without a non-empty string id`);
    }
    caseIds.push(entry.id);
    if (entry.projectFixture !== undefined) {
      if (typeof entry.projectFixture !== 'string' || entry.projectFixture.length === 0) {
        fail(`${label} case ${entry.id} has a non-string projectFixture reference`);
      }
      referencedFixtures.add(entry.projectFixture);
    }
  }
  return { caseIds: caseIds.slice().sort(compareCodepoint), referencedFixtures };
}

// Every regular file under the canonical fixture root that the reviewed manifest does not list is
// an unreviewed addition. Symlinks and other non-regular entries are refused too: through a
// symlink the packaged fixture bytes would stop being the reviewed bytes.
function actualFixtureFiles(fixtureRootPath, label) {
  let rootStat;
  try {
    rootStat = fs.lstatSync(fixtureRootPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  if (rootStat.isSymbolicLink()) fail(`${label} must not be a symlink: ${fixtureRootPath}`);
  if (!rootStat.isDirectory()) fail(`${label} must be a directory: ${fixtureRootPath}`);
  const files = [];
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        fail(`${label} contains a symlink the reviewed manifest does not allow: ${path.relative(fixtureRootPath, full)}`);
      }
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(path.relative(fixtureRootPath, full).split(path.sep).join('/'));
      // A FIFO, socket or device node is neither reviewed data nor walkable: silently skipping it
      // would let an unreviewed non-regular entry sit inside the shipped fixture root.
      else fail(`${label} contains a non-regular entry the reviewed manifest does not allow: ${path.relative(fixtureRootPath, full)}`);
    }
  };
  walk(fixtureRootPath);
  return files;
}

function loadReviewedEvaluationAssets({ repoRoot, manifestPath = DEFAULT_MANIFEST_PATH, verifyFiles = true } = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) fail('repoRoot must be a non-empty string');
  if (typeof verifyFiles !== 'boolean') fail('verifyFiles must be a boolean');
  assertCanonicalRelativePath(manifestPath, 'manifestPath');
  const manifestRelativePath = manifestPath;
  const manifestFile = assertCanonicalRegularFile(fs.realpathSync(repoRoot), manifestRelativePath, 'manifest');
  const runtimeRelative = path.posix.dirname(manifestRelativePath);
  const runtimePath = path.dirname(manifestFile);
  const declaredManifest = readJson(manifestFile, 'manifest');
  assertPlainObject(declaredManifest, 'manifest');
  assertExactKeys(declaredManifest, MANIFEST_KEYS, 'manifest');
  if (declaredManifest.version !== MANIFEST_VERSION) {
    fail(`manifest version must be ${MANIFEST_VERSION}, received ${JSON.stringify(declaredManifest.version)}`);
  }
  if (!Array.isArray(declaredManifest.catalogs)) fail('manifest catalogs must be an array');
  if (!Array.isArray(declaredManifest.fixtureFiles)) fail('manifest fixtureFiles must be an array');

  const catalogPaths = new Set();
  const fixturePaths = new Set();
  const caseIdsByCatalog = {};
  const seenCaseIds = new Set();
  const declaredFixtureIds = new Set();
  const catalogs = [];

  for (const [index, entry] of declaredManifest.catalogs.entries()) {
    const label = `manifest catalogs[${index}]`;
    assertPlainObject(entry, label);
    assertExactKeys(entry, CATALOG_ENTRY_KEYS, label);
    const relative = assertCanonicalRelativePath(entry.path, `${label}.path`);
    assertSha256(entry.sha256, `${label}.sha256`);
    assertCaseIds(entry.caseIds, `${label}.caseIds`);
    const segments = relative.split('/');
    if (segments.length !== 2 || segments[0] !== CATALOG_DIRECTORY || !CATALOG_BASENAME.test(segments[1])) {
      fail(`${label}.path must name exactly ${CATALOG_DIRECTORY}/<safe basename>.json: ${relative}`);
    }
    const repoRelative = `${runtimeRelative}/${relative}`;
    if (catalogPaths.has(repoRelative)) fail(`duplicate catalog path: ${relative}`);
    catalogPaths.add(repoRelative);
    for (const caseId of entry.caseIds) {
      if (seenCaseIds.has(caseId)) fail(`duplicate catalog case id across the manifest: ${caseId}`);
      seenCaseIds.add(caseId);
    }
    caseIdsByCatalog[repoRelative] = Object.freeze([...entry.caseIds]);
    catalogs.push({ path: relative, sha256: entry.sha256, caseIds: [...entry.caseIds] });
  }

  const fixtureFiles = [];
  // Effective (post-materialization) targets, used to refuse a manifest that would ship two entries
  // for one destination - e.g. the transported `gitignore` AND a separate declaration of the
  // `.gitignore` it becomes. Recorded in a first pass that runs to completion before the
  // per-entry refusals below, so the collision is reported as a collision whatever order the
  // entries happen to be in.
  //
  // ORDER IS PART OF THE CONTRACT: this pass runs to completion BEFORE the per-entry transport-form
  // refusal in the second loop, so the one input where both rules could apply (a transported
  // `gitignore` plus a separate physical `.gitignore` declaration) is always reported as the
  // collision it is. A control in packages/installer/tests-integration/build-surface-safety.test.js pins that.
  const effectivePaths = new Set();
  const fixtureEntries = declaredManifest.fixtureFiles.map((entry, index) => {
    const label = `manifest fixtureFiles[${index}]`;
    assertPlainObject(entry, label);
    assertExactKeys(entry, FIXTURE_ENTRY_KEYS, label);
    const relative = assertCanonicalRelativePath(entry.path, `${label}.path`);
    assertSha256(entry.sha256, `${label}.sha256`);
    const segments = relative.split('/');
    if (segments.length < 3 || segments[0] !== FIXTURE_DIRECTORY || !SAFE_SEGMENT.test(segments[1])) {
      fail(`${label}.path must name exactly ${FIXTURE_DIRECTORY}/<safe fixture id>/<file...>: ${relative}`);
    }
    const basename = segments[segments.length - 1];
    const materializeAs = entry.materializeAs;
    // An optional remap is exactly one literal for exactly one physical basename. A value that is
    // not in the sanctioned set is an arbitrary remap and fails closed; a value on a file that is
    // not the transported `gitignore` would invent a name the reviewed bytes never had.
    if (materializeAs !== undefined) {
      if (!MATERIALIZE_AS_VALUES.includes(materializeAs)) {
        fail(`${label}.materializeAs must be exactly ${MATERIALIZE_AS_VALUES.map((value) => JSON.stringify(value)).join(' or ')} when present, received ${JSON.stringify(materializeAs)}`);
      }
      if (basename !== TRANSPORT_IGNORE_BASENAME) {
        fail(`${label}.materializeAs requires a physical basename of ${TRANSPORT_IGNORE_BASENAME}, received ${JSON.stringify(basename)}`);
      }
    }
    const repoRelative = `${runtimeRelative}/${relative}`;
    if (fixturePaths.has(repoRelative)) fail(`duplicate fixture path: ${relative}`);
    fixturePaths.add(repoRelative);
    // The effective destination: the physical path, except for a transported ignore file, which
    // lands as `.gitignore` in a materialized project.
    const effectiveRelative = materializeAs === undefined
      ? relative
      : [...segments.slice(0, -1), MATERIALIZED_IGNORE_BASENAME].join('/');
    const effectiveRepoRelative = `${runtimeRelative}/${effectiveRelative}`;
    // Two entries for one destination cannot both be the reviewed bytes of that file. npm would
    // drop a physical `.gitignore` anyway, so a manifest declaring BOTH the transport file and its
    // materialized name is refused here rather than silently shipping one of them.
    if (effectivePaths.has(effectiveRepoRelative)) fail(`duplicate effective fixture target: ${effectiveRelative}`);
    effectivePaths.add(effectiveRepoRelative);
    return { relative, basename, materializeAs, sha256: entry.sha256 };
  });

  for (const { relative, basename, materializeAs, sha256 } of fixtureEntries) {
    // A physical `.gitignore` cannot survive `npm pack` at all (verified: directory inclusion, an
    // exact nested file entry and an explicit glob all omit it), so declaring one would knowingly
    // ship an inventory entry that is absent from the artifact. Require the transport form.
    if (basename === MATERIALIZED_IGNORE_BASENAME) {
      fail(`manifest fixture path must use the transported ${TRANSPORT_IGNORE_BASENAME} form instead of a physical ${MATERIALIZED_IGNORE_BASENAME} (npm omits it from the packed artifact): ${relative}`);
    }
    declaredFixtureIds.add(relative.split('/')[1]);
    fixtureFiles.push(materializeAs === undefined
      ? { path: relative, sha256 }
      : { path: relative, sha256, materializeAs });
  }

  assertSortedUnique(catalogs.map((entry) => entry.path), 'manifest catalogs');
  assertSortedUnique(fixtureFiles.map((entry) => entry.path), 'manifest fixtureFiles');

  const fixtureRoot = `${runtimeRelative}/${FIXTURE_DIRECTORY}`;

  if (verifyFiles) {
    const referencedFixtures = new Set();
    for (const entry of catalogs) {
      const file = assertCanonicalRegularFile(runtimePath, entry.path, `catalog ${entry.path}`);
      const actualHash = sha256OfFile(file);
      if (actualHash !== entry.sha256) {
        fail(`catalog ${entry.path} sha256 ${actualHash} does not match the reviewed ${entry.sha256}`);
      }
      const catalog = catalogCaseIds(readJson(file, `catalog ${entry.path}`), `catalog ${entry.path}`);
      if (JSON.stringify(catalog.caseIds) !== JSON.stringify(entry.caseIds)) {
        fail(`catalog ${entry.path} case ids do not match the reviewed list (${catalog.caseIds.length} actual vs ${entry.caseIds.length} reviewed)`);
      }
      for (const reference of catalog.referencedFixtures) referencedFixtures.add(reference);
    }
    // The catalog directory is a flat reviewed inventory: exactly the manifest's
    // `benchmarks/<name>.json` files may exist there. Anything else - a new catalog, a
    // subdirectory, a symlink - would ship through the generic `packages/agent/runtime` copy without ever
    // being reviewed, so the exact-set comparison fails closed here, exactly as it does for the
    // fixture root below.
    const catalogRootPath = path.join(runtimePath, CATALOG_DIRECTORY);
    let catalogRootStat = null;
    try {
      catalogRootStat = fs.lstatSync(catalogRootPath);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (catalogRootStat) {
      if (catalogRootStat.isSymbolicLink()) fail(`canonical catalog root must not be a symlink: ${CATALOG_DIRECTORY}`);
      if (!catalogRootStat.isDirectory()) fail(`canonical catalog root must be a directory: ${CATALOG_DIRECTORY}`);
      for (const entry of fs.readdirSync(catalogRootPath, { withFileTypes: true })) {
        const relative = `${runtimeRelative}/${CATALOG_DIRECTORY}/${entry.name}`;
        if (entry.isSymbolicLink()) {
          fail(`canonical catalog root contains a symlink the reviewed manifest does not allow: ${relative}`);
        }
        if (!entry.isFile()) fail(`canonical catalog root contains an unreviewed entry: ${relative}`);
        if (!catalogPaths.has(relative)) fail(`canonical catalog root contains an unreviewed file: ${relative}`);
      }
    }
    for (const entry of fixtureFiles) {
      const file = assertCanonicalRegularFile(runtimePath, entry.path, `fixture ${entry.path}`);
      const actualHash = sha256OfFile(file);
      if (actualHash !== entry.sha256) {
        fail(`fixture ${entry.path} sha256 ${actualHash} does not match the reviewed ${entry.sha256}`);
      }
    }
    const fixtureRootPath = path.join(runtimePath, FIXTURE_DIRECTORY);
    for (const actual of actualFixtureFiles(fixtureRootPath, 'canonical fixture root')) {
      if (!fixturePaths.has(`${fixtureRoot}/${actual}`)) {
        fail(`canonical fixture root contains an unreviewed file: ${fixtureRoot}/${actual}`);
      }
    }
    for (const reference of referencedFixtures) {
      if (!declaredFixtureIds.has(reference)) {
        fail(`catalog references projectFixture ${reference}, which the reviewed manifest does not declare`);
      }
    }
    for (const fixtureId of declaredFixtureIds) {
      if (!referencedFixtures.has(fixtureId)) {
        fail(`manifest declares reviewed fixture ${fixtureId}, which no catalog case references`);
      }
    }
  } else {
    // Metadata-only mode still refuses entries that are not present as regular files; it only
    // skips byte hashing, case-id comparison and the full directory-set comparison.
    for (const entry of catalogs) assertCanonicalRegularFile(runtimePath, entry.path, `catalog ${entry.path}`);
    for (const entry of fixtureFiles) assertCanonicalRegularFile(runtimePath, entry.path, `fixture ${entry.path}`);
  }

  return Object.freeze({
    manifest: deepFreeze({ version: MANIFEST_VERSION, catalogs, fixtureFiles }),
    manifestPath: manifestFile,
    manifestRelativePath,
    runtimeRoot: runtimeRelative,
    runtimePath,
    fixtureRoot,
    catalogPaths,
    fixturePaths,
    fixtureIds: Object.freeze([...declaredFixtureIds].sort(compareCodepoint)),
    caseIdsByCatalog: Object.freeze(caseIdsByCatalog),
    verifyFiles,
  });
}

module.exports = {
  DEFAULT_MANIFEST_PATH,
  MANIFEST_VERSION,
  loadReviewedEvaluationAssets,
};
