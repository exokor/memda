'use strict';

/**
 * Fixture metadata transport.
 *
 * The reviewed public fixtures carry git ignore files, and those files are part of the benchmark:
 * fullstack-app's node_modules/ + *.log rules decide what a scoring sandbox reports as
 * agent-changed, and memda-subset's rules do the same for the repo-shaped fixture. npm cannot
 * carry them under that name: directory inclusion, an exact nested .gitignore file entry and an
 * explicit glob ALL omit a .gitignore from the packed tarball (verified by a host-brokered npm pack
 * probe; the probe receipt is private evidence and is deliberately not referenced from this file,
 * which ships inside the public payload).
 *
 * So the canonical fixtures ship the bytes as "gitignore" and this module restores the .gitignore
 * NAME when a fixture is materialized into a disposable project directory. This is the Create
 * React App template pattern, adopted without any framework dependency.
 *
 * Design constraints, all deliberate:
 *
 *  - Pure and static: only node builtins plus a static require of the reviewed manifest; no
 *    application module, native addon, network, provider or user-data read, and no work at
 *    require() time.
 *  - The canonical source root is derived from __dirname (packages/agent/runtime/fixtures), and a source
 *    directory matches ONLY when its real, canonicalized path is exactly <root>/<fixtureId> for a
 *    manifest entry that declares a transport remap. A custom or external fixture store is a no-op
 *    even when it happens to contain a file called gitignore: metadata is never inferred from a
 *    basename.
 *  - Source bytes are immutable. The reviewed canonical file is stat'ed and hashed and NOTHING
 *    else: it is never renamed, moved, written or unlinked. The restoration renames the
 *    transported COPY the copier materialized - SANDBOX <name>/gitignore -> SANDBOX <name>/.gitignore -
 *    so both rename operands live inside the owned sandbox, the reviewed fixture keeps its
 *    transport name and bytes, and nothing is left behind under the transport name in the output.
 *  - Everything is preflighted before the first mutation, so a refusal cannot leave a sandbox
 *    half-materialized.
 *  - A refusal is a TYPED error (refused + stable reason), never a silent fallback: a caller that
 *    cannot prove the ignore metadata came from the reviewed inventory must fail loudly rather
 *    than run a benchmark whose git admission rules are unknown.
 *
 * This module deliberately does NOT import tools/lib/reviewed-evaluation-assets.js: that is
 * a release-build authority, and the product runtime must not depend on a source-only build
 * helper. The manifest it reads is the same reviewed inventory, validated here for exactly the
 * fields this module acts on.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const manifest = require('../evaluation-assets.json');

// Canonical public fixture root: packages/agent/runtime/fixtures, derived from this module's own location
// (packages/agent/runtime/evaluation/fixture-assets.js).
const CANONICAL_FIXTURE_ROOT = path.join(__dirname, '..', 'fixtures');
const MANIFEST_VERSION = 1;
const FIXTURE_DIRECTORY = 'fixtures';
const TRANSPORT_IGNORE_BASENAME = 'gitignore';
const MATERIALIZED_IGNORE_BASENAME = '.gitignore';
const MATERIALIZE_AS_VALUES = Object.freeze([MATERIALIZED_IGNORE_BASENAME]);
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

// Stable, non-secret refusal reasons. Callers branch on these; the messages are for humans.
const REASONS = Object.freeze({
  METADATA_INVALID: 'fixture_metadata_invalid',
  SOURCE_UNAVAILABLE: 'fixture_source_unavailable',
  SOURCE_CHANGED: 'fixture_source_changed',
  SOURCE_NOT_REGULAR_FILE: 'fixture_source_not_regular_file',
  SOURCE_ESCAPE: 'fixture_source_escape',
  SANDBOX_UNAVAILABLE: 'fixture_sandbox_unavailable',
  SANDBOX_INSIDE_SOURCE: 'fixture_sandbox_inside_source',
  SANDBOX_TRANSPORT_UNAVAILABLE: 'fixture_sandbox_transport_unavailable',
  SANDBOX_TRANSPORT_CHANGED: 'fixture_sandbox_transport_changed',
  SANDBOX_TRANSPORT_NOT_REGULAR_FILE: 'fixture_sandbox_transport_not_regular_file',
  DESTINATION_CONFLICT: 'fixture_destination_conflict',
  DESTINATION_ESCAPE: 'fixture_destination_escape',
});

/**
 * Typed refusal for fixture metadata restoration. Mirrors the shape case-test-runner.js uses
 * (refused + reason + detail) so existing refusal handling keeps working unchanged.
 */
class FixtureMetadataRefusalError extends Error {
  constructor(reason, detail) {
    super(detail || reason);
    this.name = 'FixtureMetadataRefusalError';
    this.refused = true;
    this.reason = reason;
    this.detail = detail || reason;
  }
}

function refuse(reason, detail) {
  throw new FixtureMetadataRefusalError(reason, detail);
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`));
}

function sha256OfFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// The reviewed manifest entries that declare a transport remap, grouped by fixture id. An entry
// carrying no materializeAs is not this module's business (the sandbox copy already carries its
// name). An entry that carries one is validated here, because every field this module acts on has
// to be proven rather than assumed.
let transportEntriesCache = null;

function transportEntriesByFixture() {
  if (transportEntriesCache) return transportEntriesCache;
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    refuse(REASONS.METADATA_INVALID, 'reviewed fixture manifest is not an object');
  }
  if (manifest.version !== MANIFEST_VERSION) {
    refuse(REASONS.METADATA_INVALID, `reviewed fixture manifest version must be ${MANIFEST_VERSION}`);
  }
  if (!Array.isArray(manifest.fixtureFiles)) {
    refuse(REASONS.METADATA_INVALID, 'reviewed fixture manifest has no fixtureFiles array');
  }

  const byFixture = new Map();
  const effectiveTargets = new Set();
  for (const entry of manifest.fixtureFiles) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      refuse(REASONS.METADATA_INVALID, 'reviewed fixture manifest has a non-object fixture entry');
    }
    if (entry.materializeAs === undefined) continue;
    if (!MATERIALIZE_AS_VALUES.includes(entry.materializeAs)) {
      refuse(REASONS.METADATA_INVALID, `fixture entry materializeAs must be exactly ${MATERIALIZED_IGNORE_BASENAME}, received ${JSON.stringify(entry.materializeAs)}`);
    }
    const relative = entry.path;
    if (typeof relative !== 'string' || relative.length === 0 || relative.includes('\\')) {
      refuse(REASONS.METADATA_INVALID, `fixture entry path must be a non-empty posix-relative string: ${JSON.stringify(relative)}`);
    }
    const segments = relative.split('/');
    if (segments.length < 3 || segments[0] !== FIXTURE_DIRECTORY || !SAFE_SEGMENT.test(segments[1])) {
      refuse(REASONS.METADATA_INVALID, `fixture entry path must name exactly ${FIXTURE_DIRECTORY}/<safe fixture id>/<file...>: ${relative}`);
    }
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
      refuse(REASONS.METADATA_INVALID, `fixture entry path must not contain a dot or empty segment: ${relative}`);
    }
    if (segments[segments.length - 1] !== TRANSPORT_IGNORE_BASENAME) {
      refuse(REASONS.METADATA_INVALID, `fixture entry materializeAs requires the physical basename ${TRANSPORT_IGNORE_BASENAME}: ${relative}`);
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_HEX.test(entry.sha256)) {
      refuse(REASONS.METADATA_INVALID, `fixture entry sha256 must be 64 lowercase hex characters: ${relative}`);
    }
    const installed = [...segments.slice(0, -1), MATERIALIZED_IGNORE_BASENAME].join('/');
    if (effectiveTargets.has(installed)) {
      refuse(REASONS.METADATA_INVALID, `fixture manifest declares two entries for one materialized target: ${installed}`);
    }
    effectiveTargets.add(installed);
    const fixtureId = segments[1];
    if (!byFixture.has(fixtureId)) byFixture.set(fixtureId, []);
    byFixture.get(fixtureId).push(Object.freeze({
      relative,
      transportRelative: segments.slice(2).join('/'),
      // Where the transported bytes land inside a materialized sandbox: the same directory the
      // transport file was reviewed under, named as it must be for git to read it.
      installedRelative: [...segments.slice(2, -1), MATERIALIZED_IGNORE_BASENAME].join('/'),
      sha256: entry.sha256,
      materializeAs: entry.materializeAs,
    }));
  }
  for (const entries of byFixture.values()) {
    entries.sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0));
  }
  transportEntriesCache = byFixture;
  return transportEntriesCache;
}

// Resolve the canonical fixture id a source directory names, or null when the directory is not a
// canonical reviewed fixture. Only the EXACT real path <canonicalRoot>/<id> matches: a
// subdirectory of a fixture, a different store with the same layout, and a directory that merely
// contains a file called gitignore all resolve to null.
function matchCanonicalFixture(sourceFixtureDir) {
  if (typeof sourceFixtureDir !== 'string' || sourceFixtureDir.length === 0) return null;
  let canonicalRoot;
  let canonicalSource;
  try {
    canonicalRoot = fs.realpathSync(CANONICAL_FIXTURE_ROOT);
    canonicalSource = fs.realpathSync(sourceFixtureDir);
  } catch {
    // An unprovable source is not a canonical one - and a missing canonical root means this build
    // has no reviewable fixture store at all - so neither is a reason to mutate or to throw here.
    return null;
  }
  if (path.dirname(canonicalSource) !== canonicalRoot) return null;
  const fixtureId = path.basename(canonicalSource);
  const entries = transportEntriesByFixture().get(fixtureId);
  return entries && entries.length > 0 ? { fixtureId, canonicalSource, entries } : null;
}

/**
 * Restore reviewed fixture metadata (currently: the transported gitignore -> .gitignore) into a
 * materialized sandbox copy of a canonical public fixture.
 *
 * Both rename operands are the SANDBOX copy: the reviewed canonical file is the byte authority and
 * is only stat'ed and hashed. Every check runs before the first mutation, so a refusal leaves the
 * sandbox exactly as the copier left it.
 *
 * A no-op ({ fixtureId: null, restored: [] }) when sourceFixtureDir is not exactly a canonical
 * reviewed fixture, including every custom/external fixture store. A refusal (thrown
 * FixtureMetadataRefusalError with refused === true and a stable reason) when the source cannot be
 * proven to be the reviewed bytes, when the manifest metadata is missing or malformed, or when the
 * destination already exists.
 *
 * @param {string} sourceFixtureDir - the canonical fixture directory that was copied
 * @param {string} sandboxDir - the owned, disposable project directory the copy landed in
 * @returns {{fixtureId: (string|null), restored: ReadonlyArray<{transport: string, materialized: string}>}}
 */
function restoreFixtureMetadata(sourceFixtureDir, sandboxDir) {
  const match = matchCanonicalFixture(sourceFixtureDir);
  if (!match) return Object.freeze({ fixtureId: null, restored: Object.freeze([]) });

  if (typeof sandboxDir !== 'string' || sandboxDir.length === 0) {
    refuse(REASONS.SANDBOX_UNAVAILABLE, 'fixture restoration requires a sandbox directory');
  }
  let sandboxRoot;
  try {
    sandboxRoot = fs.realpathSync(sandboxDir);
  } catch {
    refuse(REASONS.SANDBOX_UNAVAILABLE, `fixture sandbox does not exist: ${sandboxDir}`);
  }
  if (!fs.lstatSync(sandboxRoot).isDirectory()) {
    refuse(REASONS.SANDBOX_UNAVAILABLE, `fixture sandbox is not a directory: ${sandboxDir}`);
  }
  // The reviewed fixture is immutable, so the owned sandbox may not be the reviewed source (nor a
  // directory inside it): the restoration must never write into, or name an operand under, the
  // reviewed tree.
  if (isContained(match.canonicalSource, sandboxRoot)) {
    refuse(REASONS.SANDBOX_INSIDE_SOURCE, `fixture sandbox must not be the reviewed source fixture: ${sandboxDir}`);
  }

  // Preflight every entry before mutating anything: a refusal must leave the sandbox untouched
  // rather than half-restored.
  //
  // The canonical reviewed file is the AUTHORITY for the bytes and nothing else: it is stat'ed and
  // hashed, never moved. The rename below is SANDBOX transport copy -> SANDBOX .gitignore, so both
  // operands live inside the owned sandbox and the reviewed fixture is left exactly as it was.
  const planned = [];
  const destinations = new Set();
  for (const entry of match.entries) {
    // (1) The reviewed file: read/hash only.
    const reviewedPath = path.join(match.canonicalSource, entry.transportRelative);
    if (reviewedPath === match.canonicalSource || !isContained(match.canonicalSource, reviewedPath)) {
      refuse(REASONS.SOURCE_ESCAPE, `fixture metadata entry escapes the reviewed fixture: ${entry.relative}`);
    }
    let reviewedStat;
    try {
      reviewedStat = fs.lstatSync(reviewedPath);
    } catch {
      refuse(REASONS.SOURCE_UNAVAILABLE, `reviewed fixture transport file is missing: ${entry.relative}`);
    }
    if (reviewedStat.isSymbolicLink() || !reviewedStat.isFile()) {
      refuse(REASONS.SOURCE_NOT_REGULAR_FILE, `reviewed fixture transport file must be a regular file: ${entry.relative}`);
    }
    const reviewedHash = sha256OfFile(reviewedPath);
    if (reviewedHash !== entry.sha256) {
      refuse(REASONS.SOURCE_CHANGED, `reviewed fixture transport file changed: ${entry.relative} (sha256 ${reviewedHash} does not match the reviewed ${entry.sha256})`);
    }

    // (2) Rename SOURCE operand: the transported COPY the copier just materialized in the sandbox.
    const transportPath = path.join(sandboxRoot, entry.transportRelative);
    if (transportPath === sandboxRoot || !isContained(sandboxRoot, transportPath)) {
      refuse(REASONS.DESTINATION_ESCAPE, `fixture transport copy is outside the owned sandbox: ${entry.relative}`);
    }
    let transportStat;
    try {
      transportStat = fs.lstatSync(transportPath);
    } catch {
      refuse(REASONS.SANDBOX_TRANSPORT_UNAVAILABLE, `materialized fixture transport copy is missing in the sandbox: ${entry.relative}`);
    }
    if (transportStat.isSymbolicLink() || !transportStat.isFile()) {
      refuse(REASONS.SANDBOX_TRANSPORT_NOT_REGULAR_FILE, `materialized fixture transport copy must be a regular file: ${entry.relative}`);
    }
    // The copy must be the reviewed bytes: a sandbox whose ignore rules drifted is not the reviewed
    // benchmark, and silently renaming different bytes would score a different project.
    const copyHash = sha256OfFile(transportPath);
    if (copyHash !== entry.sha256) {
      refuse(REASONS.SANDBOX_TRANSPORT_CHANGED, `materialized fixture transport copy changed: ${entry.relative} (sha256 ${copyHash} does not match the reviewed ${entry.sha256})`);
    }

    // (3) Rename DESTINATION operand: also inside the sandbox, with the reviewed leaf name.
    const destinationPath = path.join(sandboxRoot, entry.installedRelative);
    if (destinationPath === sandboxRoot || !isContained(sandboxRoot, destinationPath)) {
      refuse(REASONS.DESTINATION_ESCAPE, `fixture metadata destination escapes the owned sandbox: ${entry.materializeAs}`);
    }
    if (path.basename(destinationPath) !== entry.materializeAs || path.dirname(destinationPath) !== path.dirname(transportPath)) {
      refuse(REASONS.DESTINATION_ESCAPE, `fixture metadata destination escapes the sandbox: ${entry.materializeAs}`);
    }
    // A rename onto itself would leave the transport name in place: the two operands must be
    // distinct paths with distinct leaf names.
    if (destinationPath === transportPath) {
      refuse(REASONS.METADATA_INVALID, `fixture metadata rename operands must differ: ${entry.relative}`);
    }
    if (destinations.has(destinationPath)) {
      refuse(REASONS.METADATA_INVALID, `fixture metadata declares two entries for one sandbox destination: ${entry.materializeAs}`);
    }
    destinations.add(destinationPath);
    if (fs.lstatSync(destinationPath, { throwIfNoEntry: false })) {
      refuse(REASONS.DESTINATION_CONFLICT, `fixture metadata destination already exists: ${entry.materializeAs}`);
    }
    planned.push({ entry, transportPath, destinationPath });
  }

  for (const { transportPath, destinationPath } of planned) {
    fs.renameSync(transportPath, destinationPath);
  }

  return Object.freeze({
    fixtureId: match.fixtureId,
    restored: Object.freeze(planned.map(({ entry }) => Object.freeze({
      transport: TRANSPORT_IGNORE_BASENAME,
      materialized: entry.materializeAs,
    }))),
  });
}

module.exports = {
  CANONICAL_FIXTURE_ROOT,
  FixtureMetadataRefusalError,
  REASONS,
  restoreFixtureMetadata,
};
