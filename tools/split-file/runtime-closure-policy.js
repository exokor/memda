'use strict';

// Neutral policy leaf of the public runtime closure guard (moved unchanged from
// tools/check-public-runtime-closure.js). Strict reviewed-policy validation, the payload-level
// policy assertions and per-site contract target verification. Nothing is written and no
// application module is loaded; every failure throws.

const fs = require('node:fs');
const path = require('node:path');
const {
  DEPENDENCY_FIELDS,
  sha256Hex,
  isContained,
  isPlainObject,
  refuse,
  packageNameOf,
  pathContainmentReason,
  loadAsPayloadFile,
  loadAsPayloadDirectory,
  readManifest,
  requireCanonicalRelativePath,
} = require('./loader-contract');

const POLICY_SCHEMA_VERSION = 1;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

const DYNAMIC_CLASSIFICATIONS = Object.freeze([
  'bounded_bundled_targets',
  'installed_dependency',
  'user_input_or_plugin_boundary',
]);
const CONTRACT_CLASSIFICATIONS = Object.freeze([
  'bounded_loader_terminal_undeclared_fallback',
  'named_installed_search_root_loader',
  'optional_undeclared_runtime_capability_probe',
  'ctm_anchored_installed_loader',
  'browser_classic_asset',
]);
const POLICY_KEYS = Object.freeze([
  'schemaVersion',
  'fixtureManifest',
  'developerExclusions',
  'dynamicSites',
  'loaderContracts',
  'sourceBindings',
  'discoveryInventories',
  'absentTargetDispositions',
]);
const DYNAMIC_SITE_KEYS = Object.freeze([
  'file', 'kind', 'expressionAstSha256', 'occurrence', 'classification',
  'targets', 'packages', 'packagesDeclaredAt', 'searchRoots', 'inputOrigin',
  'authority', 'rationale', 'bindingPaths',
]);
const LOADER_CONTRACT_KEYS = Object.freeze([
  'file', 'kind', 'expressionAstSha256', 'occurrence', 'classification',
  'targets', 'packages', 'searchRoots', 'packagesDeclaredAt', 'publicRoot',
  'installAnchor', 'inputOrigin', 'authority', 'rationale', 'bindingPaths',
]);
const DISCOVERY_INVENTORY_KEYS = Object.freeze([
  'id', 'directory', 'manifestSuffix', 'kind', 'expected', 'npmScanner',
  'authority', 'rationale',
]);
const DISCOVERY_ENTRY_KEYS = Object.freeze(['manifest', 'entry']);
const NPM_SCANNER_KEYS = Object.freeze([
  'source', 'workspaceExpression', 'entryFields', 'inputOrigin', 'authority',
]);
const ABSENT_TARGET_KEYS = Object.freeze(['path', 'disposition', 'authority', 'rationale']);

// ---------------------------------------------------------------------------
// policy validation (strict, exact known keys, no permissive fallback)
// ---------------------------------------------------------------------------

function requireExactKeys(value, allowed, subject) {
  if (!isPlainObject(value)) refuse(subject, 'must be an object');
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) refuse(subject, `has unknown key(s) ${unknown.join(', ')}`);
  const missing = allowed.filter((key) => !Object.hasOwn(value, key));
  if (missing.length) refuse(subject, `is missing required key(s) ${missing.join(', ')}`);
}

// Re-validate AND containment-check a policy-derived path immediately before it is used for a
// filesystem access. Policy validation already refuses these forms, so this is defence in depth:
// no boundary may read outside the candidate even if a caller skips validation.
function assertContainedPolicyPath(payloadRoot, relative, label, { allowDot = false } = {}) {
  requireCanonicalRelativePath(relative, label, { allowDot, root: payloadRoot });
  if (allowDot && relative === '.') return relative;
  const absolute = path.join(payloadRoot, relative);
  if (!isContained(payloadRoot, absolute)) refuse(label, `escapes the payload root (${relative})`);
  return relative;
}

function requireUniqueStrings(value, subject) {
  const list = requireStringArray(value, subject);
  if (new Set(list).size !== list.length) refuse(subject, 'must not contain duplicate entries');
  return list;
}

function requireSha256(value, subject) {
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) {
    refuse(subject, `is not a lowercase-hex SHA256 (${JSON.stringify(value)})`);
  }
  return value;
}

function requireNonEmptyString(value, subject) {
  if (typeof value !== 'string' || value.trim() === '') refuse(subject, 'must be a non-empty string');
  return value;
}

function requireStringArray(value, subject) {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry === '')) {
    refuse(subject, 'must be an array of non-empty strings');
  }
  return value;
}

function requireNullableStringArray(value, subject) {
  if (value === null) return null;
  return requireStringArray(value, subject);
}

function validateSiteRecord(record, index, kind, payloadRoot) {
  const subject = `policy.${kind}[${index}]`;
  const allowed = kind === 'dynamicSites' ? DYNAMIC_SITE_KEYS : LOADER_CONTRACT_KEYS;
  requireExactKeys(record, allowed, subject);
  requireCanonicalRelativePath(record.file, `${subject}.file`, { root: payloadRoot });
  requireNonEmptyString(record.kind, `${subject}.kind`);
  requireSha256(record.expressionAstSha256, `${subject}.expressionAstSha256`);
  if (!Number.isInteger(record.occurrence) || record.occurrence < 1) {
    refuse(`${subject}.occurrence`, 'must be a one-based integer');
  }
  const classifications = kind === 'dynamicSites' ? DYNAMIC_CLASSIFICATIONS : CONTRACT_CLASSIFICATIONS;
  if (!classifications.includes(record.classification)) {
    refuse(`${subject}.classification`, `must be one of ${classifications.join(', ')}`);
  }
  if (record.targets !== null) {
    for (const target of requireUniqueStrings(record.targets, `${subject}.targets`)) {
      requireCanonicalRelativePath(target, `${subject}.targets entry`, { root: payloadRoot });
    }
  }
  if (record.packages !== null) requireUniqueStrings(record.packages, `${subject}.packages`);
  if (record.inputOrigin !== null) requireNonEmptyString(record.inputOrigin, `${subject}.inputOrigin`);
  requireNonEmptyString(record.authority, `${subject}.authority`);
  requireNonEmptyString(record.rationale, `${subject}.rationale`);
  if (!Array.isArray(record.bindingPaths) || record.bindingPaths.length === 0) {
    refuse(`${subject}.bindingPaths`, 'must list at least one payload binding');
  }
  for (const binding of requireUniqueStrings(record.bindingPaths, `${subject}.bindingPaths`)) {
    requireCanonicalRelativePath(binding, `${subject}.bindingPaths entry`, { root: payloadRoot });
  }
  // The whole OWNING file must be content-bound, so a changed caller/constant in the owner
  // cannot hide behind an unchanged `require(id)` expression. Binding only a contributor is not
  // enough, and neither is a binding entry without a matching hash.
  if (!record.bindingPaths.includes(record.file)) {
    refuse(`${subject}.bindingPaths`, `must bind the owning file ${record.file}`);
  }
  if (kind === 'loaderContracts') {
    if (record.searchRoots !== null) {
      for (const root of requireUniqueStrings(record.searchRoots, `${subject}.searchRoots`)) {
        requireCanonicalRelativePath(root, `${subject}.searchRoots entry`, { root: payloadRoot });
      }
    }
    if (record.packagesDeclaredAt !== null) {
      for (const installRoot of requireUniqueStrings(record.packagesDeclaredAt, `${subject}.packagesDeclaredAt`)) {
        requireCanonicalRelativePath(installRoot, `${subject}.packagesDeclaredAt entry`, { allowDot: true, root: payloadRoot });
      }
    }
    if (record.publicRoot !== null) requireCanonicalRelativePath(record.publicRoot, `${subject}.publicRoot`, { root: payloadRoot });
    if (record.installAnchor !== null) requireCanonicalRelativePath(record.installAnchor, `${subject}.installAnchor`, { root: payloadRoot });
  } else {
    // Dynamic records carry the same installation-root evidence as explicit contracts; a
    // classification-specific nullability may not waive closure.
    if (record.searchRoots !== null) {
      for (const root of requireUniqueStrings(record.searchRoots, `${subject}.searchRoots`)) {
        requireCanonicalRelativePath(root, `${subject}.searchRoots entry`, { root: payloadRoot });
      }
    }
    if (record.packagesDeclaredAt !== null) {
      for (const installRoot of requireUniqueStrings(record.packagesDeclaredAt, `${subject}.packagesDeclaredAt`)) {
        requireCanonicalRelativePath(installRoot, `${subject}.packagesDeclaredAt entry`, { allowDot: true, root: payloadRoot });
      }
    }
  }
  assertClassificationClosure(record, subject);
  return record;
}

// Every classification must actually pin its promised closure. These are the class-specific
// non-nullable invariants; nothing here can be waived by a null in the record.
function assertClassificationClosure(record, subject) {
  const pkgs = record.packages || [];
  const targets = record.targets || [];
  switch (record.classification) {
    case 'bounded_bundled_targets':
      if (targets.length === 0) refuse(subject, 'bounded_bundled_targets must name a non-empty bounded target set');
      break;
    case 'browser_classic_asset':
      if (targets.length === 0) refuse(subject, 'browser_classic_asset must name a non-empty target set');
      if (record.publicRoot === null) refuse(subject, 'browser_classic_asset must name its publicRoot');
      break;
    case 'installed_dependency':
      if (pkgs.length === 0) refuse(subject, 'installed_dependency must name the package identities it loads');
      if ((record.packagesDeclaredAt || []).length === 0) {
        refuse(subject, 'installed_dependency must name the installation roots that declare it');
      }
      break;
    case 'named_installed_search_root_loader':
      if (pkgs.length === 0) refuse(subject, 'named_installed_search_root_loader must name its package identities');
      if ((record.searchRoots || []).length === 0) refuse(subject, 'named_installed_search_root_loader must name its exact search roots');
      if ((record.packagesDeclaredAt || []).length === 0) refuse(subject, 'named_installed_search_root_loader must name declaring installation roots');
      break;
    case 'ctm_anchored_installed_loader':
      if (pkgs.length === 0) refuse(subject, 'ctm_anchored_installed_loader must name its package identities');
      if (record.installAnchor === null) refuse(subject, 'ctm_anchored_installed_loader must name its installAnchor');
      if ((record.packagesDeclaredAt || []).length === 0) refuse(subject, 'ctm_anchored_installed_loader must name declaring installation roots');
      break;
    case 'bounded_loader_terminal_undeclared_fallback':
      // Deliberately NOT "declared": the terminal bare attempt is an undeclared legacy
      // compatibility path. Only its ordered declared PRIMARY candidates are named here.
      if (pkgs.length === 0) refuse(subject, 'bounded_loader_terminal_undeclared_fallback must name the package identity it falls back to');
      if ((record.packagesDeclaredAt || []).length === 0) {
        refuse(subject, 'bounded_loader_terminal_undeclared_fallback must name its declared primary installation roots');
      }
      break;
    case 'optional_undeclared_runtime_capability_probe':
      if (pkgs.length === 0) refuse(subject, 'optional_undeclared_runtime_capability_probe must name the probed package');
      break;
    case 'user_input_or_plugin_boundary':
      if (record.inputOrigin === null) refuse(subject, 'user_input_or_plugin_boundary must name its inputOrigin');
      break;
    default:
      refuse(subject, `unknown classification ${record.classification}`);
  }
}

function validatePolicy(policy, payloadRoot) {
  requireExactKeys(policy, POLICY_KEYS, 'policy');
  if (policy.schemaVersion !== POLICY_SCHEMA_VERSION) {
    refuse('policy.schemaVersion', `must be exactly ${POLICY_SCHEMA_VERSION}`);
  }
  requireCanonicalRelativePath(policy.fixtureManifest, 'policy.fixtureManifest');
  if (!Array.isArray(policy.developerExclusions) || policy.developerExclusions.length === 0) {
    refuse('policy.developerExclusions', 'must be a non-empty array of exact paths');
  }
  const exclusions = new Set();
  for (const [index, entry] of policy.developerExclusions.entries()) {
    const relative = requireCanonicalRelativePath(entry, `policy.developerExclusions[${index}]`);
    if (exclusions.has(relative)) refuse('policy.developerExclusions', `duplicate exclusion ${relative}`);
    exclusions.add(relative);
  }
  if (!Array.isArray(policy.dynamicSites)) refuse('policy.dynamicSites', 'must be an array');
  if (!Array.isArray(policy.loaderContracts)) refuse('policy.loaderContracts', 'must be an array');

  const seen = new Map();
  const register = (record, kind, index) => {
    validateSiteRecord(record, index, kind, payloadRoot);
    const key = `${record.file}\u0000${record.kind}\u0000${record.expressionAstSha256}\u0000${record.occurrence}`;
    if (seen.has(key)) {
      refuse(`policy.${kind}[${index}]`, `duplicate site record for ${record.file}:${record.occurrence} (${record.expressionAstSha256})`);
    }
    seen.set(key, `${kind}[${index}]`);
  };
  policy.dynamicSites.forEach((record, index) => register(record, 'dynamicSites', index));
  policy.loaderContracts.forEach((record, index) => register(record, 'loaderContracts', index));

  // A structurally valid ZERO-dynamic policy legitimately binds nothing here: bindings are forced
  // per reviewed site below, so any policy with sites must still bind each of their inputs.
  if (!isPlainObject(policy.sourceBindings)) refuse('policy.sourceBindings', 'must be an object');
  for (const [relative, digest] of Object.entries(policy.sourceBindings)) {
    requireCanonicalRelativePath(relative, `policy.sourceBindings key ${relative}`);
    requireSha256(digest, `policy.sourceBindings[${relative}]`);
  }
  // Every policy site must be covered by a content binding, so a changed owning or contributing
  // file cannot hide behind an unchanged `require(id)` expression.
  for (const [kind, records] of [['dynamicSites', policy.dynamicSites], ['loaderContracts', policy.loaderContracts]]) {
    for (const [index, record] of records.entries()) {
      for (const binding of record.bindingPaths) {
        if (!Object.hasOwn(policy.sourceBindings, binding)) {
          refuse(`policy.${kind}[${index}].bindingPaths`, `binding ${binding} has no sourceBindings entry`);
        }
      }
      // The owner itself must be hash-bound, not just listed.
      if (!Object.hasOwn(policy.sourceBindings, record.file)) {
        refuse(`policy.${kind}[${index}]`, `owning file ${record.file} has no sourceBindings entry`);
      }
    }
  }

  if (!Array.isArray(policy.discoveryInventories)) {
    refuse('policy.discoveryInventories', 'must be an array');
  }
  const discoveryIds = new Set();
  for (const [index, inventory] of policy.discoveryInventories.entries()) {
    const subject = `policy.discoveryInventories[${index}]`;
    requireExactKeys(inventory, DISCOVERY_INVENTORY_KEYS, subject);
    if (discoveryIds.has(inventory.id)) refuse(`${subject}.id`, `duplicate discovery inventory id ${inventory.id}`);
    discoveryIds.add(inventory.id);
    requireNonEmptyString(inventory.id, `${subject}.id`);
    requireCanonicalRelativePath(inventory.directory, `${subject}.directory`);
    requireNonEmptyString(inventory.manifestSuffix, `${subject}.manifestSuffix`);
    requireNonEmptyString(inventory.kind, `${subject}.kind`);
    requireNonEmptyString(inventory.authority, `${subject}.authority`);
    requireNonEmptyString(inventory.rationale, `${subject}.rationale`);
    // An EMPTY expected list is meaningful: it asserts the reviewed registry discovers no bundled
    // sibling manifest at all, which is exactly the honest claim for a synthetic test world.
    if (!Array.isArray(inventory.expected)) {
      refuse(`${subject}.expected`, 'must be an array');
    }
    for (const [entryIndex, entry] of inventory.expected.entries()) {
      requireExactKeys(entry, DISCOVERY_ENTRY_KEYS, `${subject}.expected[${entryIndex}]`);
      requireCanonicalRelativePath(entry.manifest, `${subject}.expected[${entryIndex}].manifest`);
      requireCanonicalRelativePath(entry.entry, `${subject}.expected[${entryIndex}].entry`);
    }
    requireExactKeys(inventory.npmScanner, NPM_SCANNER_KEYS, `${subject}.npmScanner`);
    requireCanonicalRelativePath(inventory.npmScanner.source, `${subject}.npmScanner.source`);
    requireNonEmptyString(inventory.npmScanner.workspaceExpression, `${subject}.npmScanner.workspaceExpression`);
    requireNonEmptyString(inventory.npmScanner.inputOrigin, `${subject}.npmScanner.inputOrigin`);
    requireNonEmptyString(inventory.npmScanner.authority, `${subject}.npmScanner.authority`);
    requireStringArray(inventory.npmScanner.entryFields, `${subject}.npmScanner.entryFields`);
  }

  if (!Array.isArray(policy.absentTargetDispositions)) {
    refuse('policy.absentTargetDispositions', 'must be an array');
  }
  const absentSeen = new Set();
  for (const [index, record] of policy.absentTargetDispositions.entries()) {
    const subject = `policy.absentTargetDispositions[${index}]`;
    requireExactKeys(record, ABSENT_TARGET_KEYS, subject);
    const relative = requireCanonicalRelativePath(record.path, `${subject}.path`);
    if (absentSeen.has(relative)) refuse(subject, `duplicate absent target ${relative}`);
    absentSeen.add(relative);
    requireNonEmptyString(record.disposition, `${subject}.disposition`);
    requireNonEmptyString(record.authority, `${subject}.authority`);
    requireNonEmptyString(record.rationale, `${subject}.rationale`);
  }
  return policy;
}

// ---------------------------------------------------------------------------
// checks
// ---------------------------------------------------------------------------

function assertNoDeclaredExclusions(payloadRoot, policy) {
  for (const relative of policy.developerExclusions) {
    assertContainedPolicyPath(payloadRoot, relative, 'policy.developerExclusions entry');
    const absolute = path.join(payloadRoot, relative);
    if (fs.existsSync(absolute)) {
      refuse(relative, 'is a declared developer-tooling exclusion and must not be present in the public payload');
    }
  }
}

function assertAbsentTargets(payloadRoot, policy) {
  let absent = 0;
  for (const record of policy.absentTargetDispositions) {
    assertContainedPolicyPath(payloadRoot, record.path, 'policy.absentTargetDispositions.path');
    const absolute = path.join(payloadRoot, record.path);
    const exists = fs.existsSync(absolute);
    // `explicit_public_runtime_file_added` is the one disposition whose target is REQUIRED to be
    // present: the census recorded it absent and a later change added the public runtime
    // file. Every other disposition is a path that must stay out of the payload.
    if (record.disposition === 'explicit_public_runtime_file_added') {
      if (!exists) {
        refuse(record.path, 'a declared public runtime addition is missing from the payload');
      }
      continue;
    }
    absent += 1;
    if (exists) {
      refuse(record.path, `a reviewed absent target reappeared in the payload (${record.disposition})`);
    }
  }
  return absent;
}

function assertSourceBindings(payloadRoot, policy) {
  const mismatches = [];
  let checked = 0;
  for (const [relative, expected] of Object.entries(policy.sourceBindings)) {
    assertContainedPolicyPath(payloadRoot, relative, 'policy.sourceBindings key');
    const absolute = path.join(payloadRoot, relative);
    if (!fs.existsSync(absolute)) {
      mismatches.push(`${relative}: bound source file is missing from the payload`);
      continue;
    }
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      mismatches.push(`${relative}: bound source must be a regular payload file`);
      continue;
    }
    const actual = sha256Hex(fs.readFileSync(absolute));
    checked += 1;
    if (actual !== expected) {
      mismatches.push(`${relative}: bound source SHA256 changed (expected ${expected}, found ${actual})`);
    }
  }
  if (mismatches.length) {
    refuse('<bindings>', `reviewed source binding mismatch — a lead-reviewed policy refresh is required:\n  ${mismatches.join('\n  ')}`);
  }
  return checked;
}

function assertBundledTargets(payloadRoot, policy) {
  let checked = 0;
  const missing = [];
  const records = [...policy.dynamicSites, ...policy.loaderContracts];
  for (const record of records) {
    if (record.classification !== 'bounded_bundled_targets' && record.classification !== 'browser_classic_asset') continue;
    for (const target of record.targets || []) {
      checked += 1;
      assertContainedPolicyPath(payloadRoot, target, `${record.file} declared bundled target`);
      const absolute = path.join(payloadRoot, target);
      if (!fs.existsSync(absolute)) {
        missing.push(`${record.file}: declared bundled target ${target} is missing from the payload`);
        continue;
      }
      // A directory that happens to exist is NOT module closure: the target must resolve to a
      // regular file through the same contained Node rules the loader would use.
      const resolved = loadAsPayloadFile(payloadRoot, target) || loadAsPayloadDirectory(payloadRoot, target);
      if (resolved && resolved.symlink) {
        missing.push(`${record.file}: declared bundled target ${target} resolves through a symlink (${resolved.symlink})`);
        continue;
      }
      if (resolved && resolved.error) {
        missing.push(`${record.file}: declared bundled target ${target} ${resolved.error}`);
        continue;
      }
      if (!resolved || !resolved.target) {
        missing.push(`${record.file}: declared bundled target ${target} does not resolve to a readable module file`);
      }
    }
  }
  if (missing.length) refuse('<bundled-targets>', missing.join('\n  '));
  return checked;
}

function assertDeclaredInstalledRoots(payloadRoot, policy) {
  const problems = [];
  let checked = 0;
  // BOTH groups: an installed-dependency record is a contract whether it sits in dynamicSites (a
  // resolved-by-variable load) or in loaderContracts (an explicit loader form). Checking only the
  // latter would leave every dynamic installation root descriptive and unverified.
  const records = [
    ...policy.dynamicSites.map((record, index) => ({ record, subject: `dynamicSites[${index}]` })),
    ...policy.loaderContracts.map((record, index) => ({ record, subject: `loaderContracts[${index}]` })),
  ];
  const manifestCache = new Map();
  for (const { record, subject } of records) {
    if (record.classification === 'optional_undeclared_runtime_capability_probe') continue;
    const declaredAt = record.packagesDeclaredAt || [];
    if (declaredAt.length === 0) continue;
    for (const installRoot of declaredAt) {
      const manifestRelative = installRoot === '.' ? 'package.json' : `${installRoot}/package.json`;
      for (const name of record.packages || []) {
        checked += 1;
        const manifest = readManifest(payloadRoot, installRoot, manifestCache);
        let admitted = false;
        if (manifest) {
          for (const field of DEPENDENCY_FIELDS) {
            if (isPlainObject(manifest[field]) && Object.hasOwn(manifest[field], name)) admitted = true;
          }
        }
        if (!admitted) {
          // A sibling package declaring the same name never admits this installation root.
          problems.push(`${record.file} (${subject}): declared installation root ${manifestRelative} `
            + `does not declare ${name} in ${DEPENDENCY_FIELDS.join('/')}`);
        }
      }
    }
    // A named search root must be a canonical contained payload-relative path; it is a claim
    // about where the package is installed, never a licence to read outside the candidate.
    for (const searchRoot of record.searchRoots || []) {
      const rejection = pathContainmentReason(payloadRoot, searchRoot);
      if (rejection) problems.push(`${record.file} (${subject}): search root ${searchRoot} ${rejection}`);
    }
  }
  if (problems.length) refuse('<installed-roots>', problems.join('\n  '));
  return checked;
}

function assertDiscoveryInventories(payloadRoot, policy) {
  let checked = 0;
  for (const inventory of policy.discoveryInventories) {
    assertContainedPolicyPath(payloadRoot, inventory.directory, `policy.discoveryInventories[${inventory.id}].directory`);
    const directory = path.join(payloadRoot, inventory.directory);
    if (!fs.existsSync(directory)) {
      refuse(inventory.directory, `reviewed ${inventory.id} discovery directory is missing from the payload`);
    }
    const actualManifests = fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(inventory.manifestSuffix))
      .map((entry) => entry.name)
      .sort();
    const expectedManifests = inventory.expected.map((entry) => entry.manifest).sort();
    const added = actualManifests.filter((name) => !expectedManifests.includes(name));
    const removed = expectedManifests.filter((name) => !actualManifests.includes(name));
    if (added.length || removed.length) {
      refuse(inventory.directory, `reviewed ${inventory.id} sibling manifest inventory changed`
        + `${added.length ? ` (unreviewed: ${added.join(', ')})` : ''}`
        + `${removed.length ? ` (missing: ${removed.join(', ')})` : ''}`);
    }
    for (const entry of inventory.expected) {
      for (const relative of [
        `${inventory.directory}/${entry.manifest}`,
        `${inventory.directory}/${entry.entry}`,
      ]) {
        checked += 1;
        assertContainedPolicyPath(payloadRoot, relative, `policy.discoveryInventories[${inventory.id}] expected file`);
        const absolute = path.join(payloadRoot, relative);
        if (!fs.existsSync(absolute)) {
          refuse(inventory.directory, `reviewed bundled ${inventory.kind} file ${relative} is missing from the payload`);
        }
        if (!fs.lstatSync(absolute).isFile()) {
          refuse(inventory.directory, `reviewed bundled ${inventory.kind} file ${relative} must be a regular file`);
        }
      }
    }
    if (inventory.npmScanner.source) {
      assertContainedPolicyPath(payloadRoot, inventory.npmScanner.source, `policy.discoveryInventories[${inventory.id}].npmScanner.source`);
      const scanner = path.join(payloadRoot, inventory.npmScanner.source);
      checked += 1;
      if (!fs.existsSync(scanner)) {
        refuse(inventory.directory, `reviewed npm plugin scanner ${inventory.npmScanner.source} is missing from the payload`);
      }
    }
  }
  return checked;
}

function verifyContractTargets(payload, record, site, subject) {
  if (record.kind !== site.kind) {
    refuse(subject, `policy record kind ${record.kind} does not match the enumerated ${site.kind}`);
  }
  if (record.classification === 'browser_classic_asset') {
    if (!site.literal) refuse(subject, 'a browser classic asset contract requires a literal importScripts argument');
    const base = site.literal.startsWith('/') ? record.publicRoot : null;
    const relative = base
      ? path.posix.normalize(path.posix.join(base, site.literal.replace(/^\//u, '')))
      : path.posix.normalize(path.posix.join(path.posix.dirname(site.file), site.literal));
    if (!record.targets.includes(relative)) {
      refuse(subject, `importScripts target ${relative} is not the reviewed target (${record.targets.join(', ')})`);
    }
  }
  if (record.classification === 'ctm_anchored_installed_loader') {
    if (site.kind === 'alias-require') {
      if (!site.literal) refuse(subject, 'a CTM-anchored aliased load requires a literal package argument');
      if (!record.packages || !record.packages.includes(packageNameOf(site.literal))) {
        refuse(subject, `package identity ${packageNameOf(site.literal)} is not the reviewed identity (${(record.packages || []).join(', ')})`);
      }
    }
    if (!record.installAnchor) refuse(subject, 'a CTM-anchored installed loader must name its installAnchor');
    assertContainedPolicyPath(payload, record.installAnchor, `${subject}.installAnchor`);
    if (!fs.existsSync(path.join(payload, record.installAnchor))) {
      refuse(subject, `declared install anchor ${record.installAnchor} is missing from the payload`);
    }
  }
  if (record.classification === 'optional_undeclared_runtime_capability_probe') {
    if (!site.literal || !record.packages || !record.packages.includes(packageNameOf(site.literal))) {
      refuse(subject, 'an optional capability probe must probe exactly its reviewed package identity');
    }
  }
  if (record.classification === 'named_installed_search_root_loader') {
    if (!record.searchRoots || record.searchRoots.length === 0) {
      refuse(subject, 'a named search-root loader must declare its search roots');
    }
  }
}

module.exports = {
  POLICY_SCHEMA_VERSION,
  SHA256_HEX,
  DYNAMIC_CLASSIFICATIONS,
  CONTRACT_CLASSIFICATIONS,
  POLICY_KEYS,
  DYNAMIC_SITE_KEYS,
  LOADER_CONTRACT_KEYS,
  DISCOVERY_INVENTORY_KEYS,
  DISCOVERY_ENTRY_KEYS,
  NPM_SCANNER_KEYS,
  ABSENT_TARGET_KEYS,
  requireExactKeys,
  assertContainedPolicyPath,
  requireUniqueStrings,
  requireSha256,
  requireNonEmptyString,
  requireStringArray,
  requireNullableStringArray,
  validateSiteRecord,
  assertClassificationClosure,
  validatePolicy,
  assertNoDeclaredExclusions,
  assertAbsentTargets,
  assertSourceBindings,
  assertBundledTargets,
  assertDeclaredInstalledRoots,
  assertDiscoveryInventories,
  verifyContractTargets,
};
