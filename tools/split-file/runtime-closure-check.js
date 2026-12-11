'use strict';

// Neutral composition of the public runtime closure guard. checkRuntimeClosure takes an EXPLICIT
// policy path; a private wrapper keeps the reviewed default policy location and the CLI.
// CLOSURE_INTERNALS is the
// single frozen internals object both entry points export.

const fs = require('node:fs');
const path = require('node:path');
const {
  clean,
  expressionDigest,
  refuse,
  loadParser,
  parseModuleSource,
  collectLoaderSites,
  enumeratePayloadFiles,
  isProductSourceFile,
  resolveRelativePayloadPath,
  needsContractSite,
  literalSiteAdmission,
  bareDeclarationAdmission,
} = require('./loader-contract');
const {
  validatePolicy,
  assertNoDeclaredExclusions,
  assertAbsentTargets,
  assertSourceBindings,
  assertBundledTargets,
  assertDeclaredInstalledRoots,
  assertDiscoveryInventories,
  verifyContractTargets,
} = require('./runtime-closure-policy');

// ---------------------------------------------------------------------------
// main entry
// ---------------------------------------------------------------------------

function checkRuntimeClosure({ payloadRoot, policyPath } = {}) {
  if (typeof payloadRoot !== 'string' || payloadRoot === '') {
    refuse('<closure>', 'payloadRoot is required');
  }
  const payload = path.resolve(payloadRoot);
  if (!fs.existsSync(payload) || !fs.statSync(payload).isDirectory()) {
    refuse('<closure>', `payload root is not a directory: ${payload}`);
  }
  // Explicit policy: this neutral checker has no default policy location. The private wrapper
  // supplies its reviewed default before calling here.
  if (!policyPath) refuse('<closure>', 'policyPath is required');
  const resolvedPolicyPath = path.resolve(policyPath);
  if (!fs.existsSync(resolvedPolicyPath)) {
    refuse('<closure>', `runtime closure policy is missing: ${resolvedPolicyPath}`);
  }
  let policy;
  try {
    policy = JSON.parse(fs.readFileSync(resolvedPolicyPath, 'utf8'));
  } catch (error) {
    refuse(resolvedPolicyPath, `policy is not valid JSON (${error.message})`);
  }
  validatePolicy(policy, payload);

  const { loadReviewedEvaluationAssets } = require('./reviewed-evaluation-assets');
  const reviewedAssets = loadReviewedEvaluationAssets({
    repoRoot: payload,
    manifestPath: policy.fixtureManifest,
  });
  const reviewedFiles = new Set([...reviewedAssets.catalogPaths, ...reviewedAssets.fixturePaths]);

  const { files, symlinks } = enumeratePayloadFiles(payload);
  if (symlinks.length) {
    refuse(symlinks[0], `the public payload must not contain symlinks (${symlinks.length} found)`);
  }

  assertNoDeclaredExclusions(payload, policy);
  const absentTargets = assertAbsentTargets(payload, policy);
  const boundFiles = assertSourceBindings(payload, policy);
  const bundledTargets = assertBundledTargets(payload, policy);
  const installedRoots = assertDeclaredInstalledRoots(payload, policy);
  const discoveryFiles = assertDiscoveryInventories(payload, policy);

  const acorn = loadParser(path.resolve(__dirname, '..', '..'));
  const manifestCache = new Map();
  const policySites = new Map();
  for (const [group, records] of [['dynamicSites', policy.dynamicSites], ['loaderContracts', policy.loaderContracts]]) {
    for (const record of records) {
      policySites.set(`${record.file}\u0000${record.kind}\u0000${record.expressionAstSha256}\u0000${record.occurrence}`, { group, record });
    }
  }
  const matchedPolicySites = new Set();

  let parsedFiles = 0;
  let loaderSites = 0;
  let defaultAdmitted = 0;
  let contractSites = 0;

  for (const relative of files) {
    if (!isProductSourceFile(relative)) continue;
    if (reviewedFiles.has(relative)) continue;
    parsedFiles += 1;
    const source = fs.readFileSync(path.join(payload, relative), 'utf8');
    const ast = parseModuleSource(acorn, source, relative);
    const { sites } = collectLoaderSites(ast, relative);
    for (const site of sites) {
      loaderSites += 1;
      const subject = `${relative}:${site.line}`;
      const key = `${relative}\u0000${site.kind}\u0000${site.expressionAstSha256}\u0000${site.occurrence}`;

      if (site.kind.startsWith('forbidden-') && !policySites.has(key)) {
        refuse(subject, `unsupported loader construct ${site.kind} has no reviewed policy record`);
      }

      const literalAdmission = needsContractSite(site)
        ? null
        : literalSiteAdmission(payload, relative, site, manifestCache, policy.absentTargetDispositions);

      if (literalAdmission && literalAdmission.admitted) {
        defaultAdmitted += 1;
        if (policySites.has(key)) {
          refuse(subject, 'ordinary resolution already admits this load, so the policy record for it is stale');
        }
        continue;
      }
      if (literalAdmission && literalAdmission.reason) {
        refuse(subject, literalAdmission.reason);
      }

      const match = policySites.get(key);
      if (!match) {
        refuse(subject, `unreviewed ${site.literal === null ? 'nonliteral' : 'contract'} loader ${site.kind}`
          + ` (expression ${site.expressionAstSha256}, occurrence ${site.occurrence})`);
      }
      matchedPolicySites.add(key);
      contractSites += 1;
      verifyContractTargets(payload, match.record, site, subject);
    }
  }

  const stale = [...policySites.keys()].filter((key) => !matchedPolicySites.has(key));
  if (stale.length) {
    refuse('<bijection>', `${stale.length} reviewed policy site(s) no longer exist in the payload:\n  `
      + stale.map((key) => {
        const [file, kind, digest, occurrence] = key.split('\u0000');
        return `${policySites.get(key).group} ${file} ${kind} ${digest} occurrence ${occurrence}`;
      }).join('\n  '));
  }

  return Object.freeze({
    payloadRoot: payload,
    policyPath: resolvedPolicyPath,
    files: files.length,
    parsedFiles,
    reviewedFixtureFilesSkipped: reviewedAssets.fixturePaths.size,
    reviewedCatalogFilesSkipped: reviewedAssets.catalogPaths.size,
    loaderSites,
    ordinaryAdmittedSites: defaultAdmitted,
    contractSites,
    developerExclusions: policy.developerExclusions.length,
    boundFiles,
    bundledTargets,
    installedRoots,
    discoveryFiles,
    dynamicSites: policy.dynamicSites.length,
    loaderContracts: policy.loaderContracts.length,
    absentTargets,
    declaredAbsentDispositions: policy.absentTargetDispositions.length,
  });
}

const CLOSURE_INTERNALS = Object.freeze({
  clean,
  expressionDigest,
  collectLoaderSites,
  enumeratePayloadFiles,
  validatePolicy,
  loadParser,
  parseModuleSource,
  resolveRelativePayloadPath,
  bareDeclarationAdmission,
  literalSiteAdmission,
  isProductSourceFile,
  needsContractSite,
});

module.exports = { checkRuntimeClosure, CLOSURE_INTERNALS };
