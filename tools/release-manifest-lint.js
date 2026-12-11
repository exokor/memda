#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
// The baseline capture owner exports the pure projection validator; reuse it
// here rather than keeping a second copy that could drift. release-baseline
// imports nothing from this module, so this stays acyclic.
//
// Optional: tools/release-baseline.js is release-qualification machinery and
// does not ship to the open-source export, which carries this lint as part of the `release-contracts`
// gate phase. The projection validator is only reached through a baseline that carries
// `installedPayload`, and the baseline data (release/baselines/**) is not shipped either, so the
// absent module is refused at the call rather than at load time -- see `requireInstalledPayloadValidator`.
let validateInstalledPayload = null;
try { ({ validateInstalledPayload } = require('./release-baseline')); } // export: optional (release-baseline is not exported: release-qualification machinery)
catch { validateInstalledPayload = null; }

// The sibling require above is only the DEFAULT. A caller whose own tree carries the baseline capture
// owner (a release destination that carries it has its own copy) hands the
// validator in explicitly through the `installedPayloadValidator` option, so a lint copy loaded out of
// a tree that does not carry release-baseline.js -- the open-source core carries this lint, not the
// capture owner -- still validates the projection with the caller's own generator. Neither source
// available is a refusal at the call, never a silent skip of the projection.
function requireInstalledPayloadValidator(installedPayloadValidator) {
  if (typeof installedPayloadValidator === 'function') return installedPayloadValidator;
  if (typeof validateInstalledPayload === 'function') return validateInstalledPayload;
  throw new Error('installedPayload validation requires tools/release-baseline.js, which is not part of this tree');
}

const DECISIONS = new Set(['supported', 'readOnly', 'blocked']);
const REGRESSION_STATUSES = new Set(['open', 'mitigated', 'fixed']);
const SEVERITIES = new Set(['P0', 'P1', 'P2', 'P3']);

function failIfErrors(label, errors) {
  if (errors.length) throw new Error(label + ': ' + errors.join('; '));
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function findForbiddenCurrent(value, prefix = '') {
  const results = [];
  if (Array.isArray(value)) {
    value.forEach((item, index) => results.push(...findForbiddenCurrent(item, prefix + '[' + index + ']')));
    return results;
  }
  if (!value || typeof value !== 'object') return results;
  for (const [key, child] of Object.entries(value)) {
    const childPath = prefix ? prefix + '.' + key : key;
    if (key === 'current') results.push(childPath);
    results.push(...findForbiddenCurrent(child, childPath));
  }
  return results;
}

function commitError(errors, commit, label, commitExists) {
  if (!/^[a-f0-9]{40}$/.test(String(commit || ''))) {
    errors.push(label + ' must be a full 40-character commit SHA');
    return;
  }
  if (typeof commitExists === 'function' && !commitExists(commit)) {
    errors.push(label + ' does not resolve: ' + commit);
  }
}

function validateBaseline(baseline, { commitExists, installedPayloadValidator } = {}) {
  const errors = [];
  for (const field of findForbiddenCurrent(baseline)) {
    errors.push('forbidden ambiguous field named current at ' + field);
  }
  if (!baseline || typeof baseline !== 'object') {
    errors.push('manifest must be an object');
    failIfErrors('release baseline', errors);
  }
  if (baseline.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (baseline.kind !== 'public-release-baseline') errors.push('kind must be public-release-baseline');
  if (!nonEmptyString(baseline.id)) errors.push('id is required');
  if (!nonEmptyString(baseline.publishedAt) || Number.isNaN(Date.parse(baseline.publishedAt))) {
    errors.push('publishedAt must be an ISO timestamp');
  }

  const source = baseline.source || {};
  commitError(errors, source.registryGitHead, 'source.registryGitHead', commitExists);
  for (const field of ['payloadVersion', 'gitHeadPackageVersion', 'relationship']) {
    if (!nonEmptyString(source[field])) errors.push('source.' + field + ' is required');
  }

  const artifact = baseline.artifact || {};
  for (const field of ['tarballUrl', 'npmIntegrity', 'npmShasum', 'sha256', 'inventorySha256']) {
    if (!nonEmptyString(artifact[field])) errors.push('artifact.' + field + ' is required');
  }
  if (!/^sha512-[A-Za-z0-9+/]+=*$/.test(String(artifact.npmIntegrity || ''))) {
    errors.push('artifact.npmIntegrity must be sha512 SRI');
  }
  if (!/^[a-f0-9]{40}$/.test(String(artifact.npmShasum || ''))) errors.push('artifact.npmShasum must be SHA-1 hex');
  if (!/^[a-f0-9]{64}$/.test(String(artifact.sha256 || ''))) errors.push('artifact.sha256 must be SHA-256 hex');
  if (!/^[a-f0-9]{64}$/.test(String(artifact.inventorySha256 || ''))) {
    errors.push('artifact.inventorySha256 must be SHA-256 hex');
  }
  for (const field of ['size', 'unpackedSize', 'entryCount']) {
    if (!finiteNumber(artifact[field]) || artifact[field] <= 0) errors.push('artifact.' + field + ' must be positive');
  }

  const runtime = baseline.runtime || {};
  if (!nonEmptyString(runtime.ctmNodeRange)) errors.push('runtime.ctmNodeRange is required');
  if (!nonEmptyString(runtime.memdaNodeRange)) errors.push('runtime.memdaNodeRange is required');
  const qualification = runtime.qualification || {};
  if (!nonEmptyString(qualification.node)) errors.push('runtime.qualification.node is required');
  if (!finiteNumber(qualification.modules)) errors.push('runtime.qualification.modules is required');
  if (!finiteNumber(qualification.napi)) errors.push('runtime.qualification.napi is required');

  const schemas = baseline.schemas || {};
  if (!finiteNumber(schemas.ctm)) errors.push('schemas.ctm is required');
  if (!finiteNumber(schemas.memda)) errors.push('schemas.memda is required');

  const platform = baseline.platform || {};
  if (!Array.isArray(platform.os) || !platform.os.length) errors.push('platform.os is required');
  if (!Array.isArray(platform.architectures) || !platform.architectures.length) {
    errors.push('platform.architectures is required');
  }
  const identifiers = baseline.appIdentity && baseline.appIdentity.identifiers;
  if (!Array.isArray(identifiers) || !identifiers.length || identifiers.some(value => !nonEmptyString(value))) {
    errors.push('appIdentity.identifiers must be a non-empty string array');
  }

  const capture = baseline.capture || {};
  if (!nonEmptyString(capture.command)) errors.push('capture.command is required');
  if (!/^[a-f0-9]{64}$/.test(String(capture.registryMetadataSha256 || ''))) {
    errors.push('capture.registryMetadataSha256 must be SHA-256 hex');
  }

  // The generated content projection is optional: baselines recorded before it
  // existed still authenticate their archive through every field above. When it
  // is present it has to be structurally exact and its bound digest has to
  // recompute from its own canonical content.
  if (baseline.installedPayload !== undefined) {
    const projectionValidator = requireInstalledPayloadValidator(installedPayloadValidator);
    for (const problem of projectionValidator(baseline.installedPayload)) {
      errors.push('installedPayload: ' + problem);
    }
  }
  failIfErrors('release baseline', errors);
  return { ok: true, id: baseline.id };
}

function validateCompatibility(manifest, { commitExists } = {}) {
  const errors = [];
  for (const field of findForbiddenCurrent(manifest)) errors.push('forbidden ambiguous field named current at ' + field);
  if (!manifest || manifest.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!Array.isArray(manifest && manifest.combinations) || !manifest.combinations.length) {
    errors.push('combinations must be a non-empty array');
    failIfErrors('release compatibility', errors);
  }
  const ids = new Set();
  for (const [index, row] of manifest.combinations.entries()) {
    const label = 'combinations[' + index + ']';
    if (!nonEmptyString(row.id)) errors.push(label + '.id is required');
    else if (ids.has(row.id)) errors.push(label + '.id is duplicated: ' + row.id);
    else ids.add(row.id);
    const build = row.build || {};
    if (!nonEmptyString(build.id)) errors.push(label + '.build.id is required');
    commitError(errors, build.commit, label + '.build.commit', commitExists);
    if (build.artifactSha256 !== null && !/^[a-f0-9]{64}$/.test(String(build.artifactSha256 || ''))) {
      errors.push(label + '.build.artifactSha256 must be SHA-256 hex or null');
    }
    if (!finiteNumber(row.schemas && row.schemas.ctm)) errors.push(label + '.schemas.ctm is required');
    if (!finiteNumber(row.schemas && row.schemas.memda)) errors.push(label + '.schemas.memda is required');
    if (!nonEmptyString(row.runtime && row.runtime.node)) errors.push(label + '.runtime.node is required');
    if (!finiteNumber(row.runtime && row.runtime.modules)) errors.push(label + '.runtime.modules is required');
    if (!finiteNumber(row.runtime && row.runtime.napi)) errors.push(label + '.runtime.napi is required');
    if (!Array.isArray(row.appIdentity) || !row.appIdentity.length) errors.push(label + '.appIdentity is required');
    if (!DECISIONS.has(row.decision)) errors.push(label + '.decision must be supported, readOnly, or blocked');
    if (!nonEmptyString(row.rationale)) errors.push(label + '.rationale is required');
    if (!Array.isArray(row.evidence) || !row.evidence.length || row.evidence.some(value => !nonEmptyString(value))) {
      errors.push(label + '.evidence must be a non-empty string array');
    }
  }
  failIfErrors('release compatibility', errors);
  return { ok: true, combinations: manifest.combinations.length };
}

function validateOpenRegressions(manifest) {
  const errors = [];
  for (const field of findForbiddenCurrent(manifest)) errors.push('forbidden ambiguous field named current at ' + field);
  if (!manifest || manifest.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!Array.isArray(manifest && manifest.regressions) || !manifest.regressions.length) {
    errors.push('regressions must be a non-empty array');
    failIfErrors('open regressions', errors);
  }
  const ids = new Set();
  for (const [index, row] of manifest.regressions.entries()) {
    const label = 'regressions[' + index + ']';
    if (!nonEmptyString(row.id)) errors.push(label + '.id is required');
    else if (ids.has(row.id)) errors.push(label + '.id is duplicated: ' + row.id);
    else ids.add(row.id);
    if (!nonEmptyString(row.title)) errors.push(label + '.title is required');
    if (!SEVERITIES.has(row.severity)) errors.push(label + '.severity must be P0, P1, P2, or P3');
    if (!REGRESSION_STATUSES.has(row.status)) errors.push(label + '.status must be open, mitigated, or fixed');
    if (!nonEmptyString(row.owner) || /^(TBD|unknown|none)$/i.test(row.owner)) {
      errors.push(label + '.owner must name a real owner');
    }
    if (!nonEmptyString(row.introducedAfter)) errors.push(label + '.introducedAfter is required');
    if (!Array.isArray(row.affectedCapabilities) || !row.affectedCapabilities.length) {
      errors.push(label + '.affectedCapabilities is required');
    }
    const reproducer = row.reproducer || {};
    for (const field of ['command', 'expected', 'observed']) {
      if (!nonEmptyString(reproducer[field])) errors.push(label + '.reproducer.' + field + ' is required');
    }
    if (!Array.isArray(row.evidence) || !row.evidence.length) errors.push(label + '.evidence is required');
    if (!nonEmptyString(row.resolution)) errors.push(label + '.resolution is required');
  }
  failIfErrors('open regressions', errors);
  return { ok: true, regressions: manifest.regressions.length };
}

function validateReleaseManifests({ baseline, compatibility, regressions, commitExists, installedPayloadValidator }) {
  validateBaseline(baseline, { commitExists, installedPayloadValidator });
  const compat = validateCompatibility(compatibility, { commitExists });
  const open = validateOpenRegressions(regressions);
  return {
    ok: true,
    baselines: 1,
    combinations: compat.combinations,
    regressions: open.regressions,
  };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function gitCommitExists(repoRoot, commit) {
  try {
    execFileSync('git', ['-C', repoRoot, 'cat-file', '-e', commit + '^{commit}'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Presence gate: the `release-contracts` gate phase runs this lint, and the
// phase ships to the open-source export, where release/** does not (the
// release-qualification manifests, and release/baselines/** carries destination-forbidden company
// terms). Nothing in such a tree declares the manifests this lint validates, so the honest verdict is
// a skip, not a failure. An explicitly named path (--baseline/--compatibility/--open-regressions) is
// never gated: a caller who named a file gets the read error.
function manifestPaths(repoRoot, argv) {
  const named = (flag, fallback) => (option(argv, flag) ? { path: path.resolve(option(argv, flag)), named: true } : { path: path.join(repoRoot, fallback), named: false });
  return [
    { ...named('--baseline', 'release/baselines/0.9.33.json'), label: 'baseline' },
    { ...named('--compatibility', 'release/compatibility.json'), label: 'compatibility' },
    { ...named('--open-regressions', 'release/open-regressions.json'), label: 'open-regressions' },
  ];
}

function main(argv = process.argv.slice(2)) {
  const repoRoot = path.resolve(option(argv, '--repo-root') || path.resolve(__dirname, '..'));
  const paths = manifestPaths(repoRoot, argv);
  const missing = paths.filter((p) => !p.named && !fs.existsSync(p.path));
  if (missing.length) {
    process.stdout.write(
      '[release-manifest-lint] SKIP (release data not in this tree: ' +
      missing.map((p) => path.relative(repoRoot, p.path)).join(', ') + ')\n',
    );
    return { ok: true, skipped: true, missing: missing.map((p) => path.relative(repoRoot, p.path)) };
  }
  const [baselinePath, compatibilityPath, regressionsPath] = paths.map((p) => p.path);
  const result = validateReleaseManifests({
    baseline: readJson(baselinePath),
    compatibility: readJson(compatibilityPath),
    regressions: readJson(regressionsPath),
    commitExists: commit => gitCommitExists(repoRoot, commit),
  });
  process.stdout.write(
    '[release-manifest-lint] ok (' + result.baselines + ' baseline, ' +
    result.combinations + ' compatibility combinations, ' + result.regressions + ' regressions)\n',
  );
  return result;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write('[release-manifest-lint] ' + error.message + '\n');
    process.exitCode = 1;
  }
}

module.exports = {
  DECISIONS,
  findForbiddenCurrent,
  gitCommitExists,
  main,
  validateBaseline,
  validateCompatibility,
  validateOpenRegressions,
  validateReleaseManifests,
};
