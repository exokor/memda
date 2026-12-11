'use strict';

// The ledger pass's release/ownership-registry.json follows the split -- the moved surfaces are re-registered from the
// repository scanner's fingerprints under the entry's prior policy, and the rows the split made obsolete go.
// Lives beside ledgers.js so that file stays under the repo-wide 1,500-line cap it enforces (like
// ledgers-raf-site.js for L-4); ledgers.js registers applyOwnershipRegistry in its HANDLERS list exactly as before.

const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');


// Use the repository scanner's fingerprints for moved surfaces and preserve the prior
// entry's ownership policy. Only obsolete registrations attributed to this exact entry are
// removed; live rows, other entries and grandfathered family fingerprints remain untouched.
// Repository validation rejects orphan rows even though subset validation ignores them.
function applyOwnershipRegistry(context) {
  const registryRel = 'release/ownership-registry.json';
  const parsed = context.readJson(registryRel);
  if (!parsed || !parsed.value || !Array.isArray(parsed.value.registrations)) return;
  const document = parsed.value;
  const originalFingerprints = new Set();
  let originals = [];
  if (typeof context.originalSource === 'string') {
    if (!context.plan.sourceSha256
        || crypto.createHash('sha256').update(context.originalSource).digest('hex') !== context.plan.sourceSha256) {
      const message = 'L-9 original source does not match the plan digest';
      context.manual.push(message);
      context.failures.push({ path: registryRel, verdict: message });
      return;
    }
  }
  const priorRows = document.registrations;
  const rows = [...priorRows];
  // eslint-disable-next-line global-require
  let stabilization = null;
  try { stabilization = require('../stabilization-lint.js'); } // export: optional (the stabilization lint is tools-only)
  catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  // Degraded (OSS): the stabilization lint is absent, so no surface can be discovered and there is
  // no registration to append; the ownership-registry section is skipped as if the registry were
  // already complete (its fingerprint template and family definitions live in that lint).
  if (!stabilization) return;
  const { ownershipRelocation, originalPolicy } = require('./ownership-relocation');
  if (typeof context.originalSource === 'string') {
    try {
      originals = stabilization.scanSourceFile(context.originalSource, context.entry, { repoRoot: context.root });
    } catch (error) {
      const message = `L-9 refused original scan: ${error.message}`;
      context.manual.push(message);
      context.failures.push({ path: registryRel, verdict: message });
      return;
    }
    for (const surface of originals) {
      originalFingerprints.add(surface.fingerprint);
    }
  }
  const known = new Set(rows.map((row) => row && row.fingerprint).filter(Boolean));
  for (const family of document.families || []) {
    for (const fingerprint of family.fingerprints || []) known.add(fingerprint);
  }
  const inLayout = (source) => source === context.entry
    || source === `${context.layoutDir}/`.replace(/\/+$/, '')
    || source.startsWith(`${context.layoutDir}/`);
  const emitted = new Set(context.files);
  const discovered = context.ledgerTarget
    ? context.ledgerTarget.surfaces(context)
    : stabilization.discoverRepositorySurfaces(context.writeRoot);
  const stale = stabilization.findStaleOwnershipRows({ registry: document, surfaces: discovered });
  const obsolete = new Set(stale.registrations
    .filter(row => typeof row.locator === 'string' && row.locator.startsWith(`${context.entry}:`)));
  // Grandfathered keys carry no locator. Only the hash-bound original scanner output
  // can attribute them to this entry; a key still present elsewhere stays live.
  const obsoleteGrandfathered = new Set(stale.grandfathered
    .filter(row => originalFingerprints.has(row.fingerprint)).map(row => row.fingerprint));
  const fresh = discovered
    .filter((surface) => !known.has(surface.fingerprint))
    .filter((surface) => emitted.has(surface.source) || inLayout(surface.source));
  if (!fresh.length && !obsolete.size && !obsoleteGrandfathered.size) return;
  let policies;
  try {
    // Prune-only legacy callers without original bytes cannot attribute family keys or
    // create registrations. Every actual move needs an authenticated site bijection.
    const pairs = fresh.length || originals.length
      ? ownershipRelocation(context, stabilization, originals, discovered) : new Map();
    if ([...obsolete].some(row => originals.length && !originalFingerprints.has(row.fingerprint))) {
      throw new Error('L-9 ownership relocation: stale registration has no original scanner site');
    }
    const policyFor = surface => {
      const policy = originalPolicy(document, surface);
      if (policy.kind !== surface.kind) {
        throw new Error(`L-9 ownership relocation: prior policy kind disagrees with ${surface.locator}`);
      }
      return policy;
    };
    const byOriginal = new Map(originals.map(surface => [surface.fingerprint, policyFor(surface)]));
    const policyFields = ['capabilityId', 'refactorRequirement', 'authority', 'contractScenarios', 'transition'];
    const preserved = policy => policyFields.map(field => policy[field]);
    // Known destinations are still migrations: their exact authority must agree before
    // any original row/key retires. Global surfaces may have a catalog source elsewhere.
    for (const [fingerprint, original] of pairs) {
      if (!known.has(fingerprint)) continue;
      const targets = discovered.filter(surface => surface.fingerprint === fingerprint);
      if (targets.length !== 1) {
        throw new Error(`L-9 ownership relocation: missing or ambiguous known destination surface ${fingerprint}`);
      }
      const target = targets[0], prior = byOriginal.get(original.fingerprint);
      if (!prior || target.kind !== original.kind) {
        throw new Error(`L-9 ownership relocation: missing original policy for ${target.locator}`);
      }
      if (!isDeepStrictEqual(preserved(policyFor(target)), preserved(prior))) {
        throw new Error(`L-9 ownership relocation: known destination policy differs for ${target.locator}`);
      }
    }
    policies = fresh.map(surface => {
      const original = pairs.get(surface.fingerprint);
      if (!original) throw new Error(`L-9 ownership relocation: missing origin for ${surface.locator}`);
      return byOriginal.get(original.fingerprint);
    });
  } catch (error) {
    const message = `L-9 refused registry write: ${error.message}`;
    context.manual.push(message);
    context.failures.push({ path: registryRel, verdict: message });
    return;
  }
  // No registry reduction happens until every occurrence and policy has been proven.
  document.registrations = rows.filter(row => !obsolete.has(row));
  for (const family of document.families || []) {
    if (Array.isArray(family.fingerprints)) {
      family.fingerprints = family.fingerprints.filter(key => !obsoleteGrandfathered.has(key));
    }
  }
  let added = 0;
  for (const [index, surface] of fresh.entries()) {
    const template = policies[index];
    document.registrations.push({
      fingerprint: surface.fingerprint,
      kind: surface.kind,
      locator: surface.locator,
      capabilityId: template.capabilityId,
      refactorRequirement: template.refactorRequirement,
      authority: template.authority,
      contractScenarios: Array.isArray(template.contractScenarios) ? [...template.contractScenarios] : [],
      transition: template.transition ? { ...template.transition } : undefined,
    });
    known.add(surface.fingerprint);
    added += 1;
  }
  if (!added && !obsolete.size && !obsoleteGrandfathered.size) return;
  document.registrations.sort((a, b) => String(a.fingerprint).localeCompare(String(b.fingerprint)));
  context.writeJson(registryRel, document, parsed.raw, `L-9 append ${added} ownership registration(s), remove ${obsolete.size} obsolete entry row(s) and ${obsoleteGrandfathered.size} original grandfathered key(s)`);
}

module.exports = { applyOwnershipRegistry };
