#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { censusDigest, discoverRepositoryEntrypoints, stableJson } = require('./capability-census');

const REPO_ROOT = path.resolve(__dirname, '..');
const DISPOSITIONS = new Set(['retain', 'migrate', 'consolidate', 'retire']);
const REQUIRED_LANES = ['source', 'fresh-install', 'upgraded-install', 'rollback', 'canary'];

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function realOwner(value) {
  return nonEmpty(value) && !/^(TBD|unknown|none|unowned)$/i.test(value.trim());
}

function stringArray(value, { nonEmpty: required = false } = {}) {
  return Array.isArray(value) && (!required || value.length > 0) && value.every(nonEmpty);
}

function findForbiddenCurrent(value, prefix = '') {
  const found = [];
  if (Array.isArray(value)) {
    value.forEach((child, index) => found.push(...findForbiddenCurrent(child, prefix + '[' + index + ']')));
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      const childPath = prefix ? prefix + '.' + key : key;
      if (key === 'current') found.push(childPath);
      found.push(...findForbiddenCurrent(child, childPath));
    }
  }
  return found;
}

function validateRetirement(row, label, errors) {
  const retirement = row.retirement || {};
  for (const field of ['replacementOrNoUseEvidence', 'dataImpact', 'migrationOrExport', 'contractEvidence', 'reviewedBy', 'reviewedAt']) {
    if (!nonEmpty(retirement[field])) errors.push(label + '.retirement.' + field + ' is required');
  }
  if (retirement.reviewedAt && Number.isNaN(Date.parse(retirement.reviewedAt))) {
    errors.push(label + '.retirement.reviewedAt must be an ISO timestamp');
  }
}

function validateCapabilityManifests({ entrypoints, capabilities, contracts }) {
  const errors = [];
  for (const [name, value] of Object.entries({ entrypoints, capabilities, contracts })) {
    for (const field of findForbiddenCurrent(value)) errors.push(name + ' contains forbidden ambiguous field named current at ' + field);
  }
  if (!Array.isArray(entrypoints)) errors.push('entrypoints must be an array');
  if (capabilities?.schemaVersion !== 1) errors.push('capabilities.schemaVersion must be 1');
  if (contracts?.schemaVersion !== 1) errors.push('contracts.schemaVersion must be 1');
  if (!Array.isArray(capabilities?.capabilities) || capabilities.capabilities.length === 0) {
    errors.push('capabilities.capabilities must be a non-empty array');
  }
  if (!Array.isArray(contracts?.scenarios) || contracts.scenarios.length === 0) {
    errors.push('contracts.scenarios must be a non-empty array');
  }
  if (!Array.isArray(contracts?.lanes)) errors.push('contracts.lanes must be an array');
  else for (const lane of REQUIRED_LANES) if (!contracts.lanes.includes(lane)) errors.push('contracts.lanes missing ' + lane);
  if (errors.length) throw new Error('capability manifests: ' + errors.join('; '));

  const entryIds = new Set();
  for (const [index, row] of entrypoints.entries()) {
    const label = 'entrypoints[' + index + ']';
    for (const field of ['id', 'kind', 'source', 'locator']) if (!nonEmpty(row[field])) errors.push(label + '.' + field + ' is required');
    if (entryIds.has(row.id)) errors.push('duplicate entry point ID: ' + row.id);
    entryIds.add(row.id);
  }
  const digest = censusDigest(entrypoints);
  if (capabilities.censusDigest !== digest) {
    errors.push('capabilities.censusDigest does not match discovered census: expected ' + digest);
  }

  const scenarioIds = new Set();
  const scenariosById = new Map();
  const capabilityIds = new Set();
  for (const [index, row] of capabilities.capabilities.entries()) {
    const label = 'capabilities[' + index + ']';
    if (!nonEmpty(row.id)) errors.push(label + '.id is required');
    else if (capabilityIds.has(row.id)) errors.push('duplicate capability ID: ' + row.id);
    else capabilityIds.add(row.id);
    if (!nonEmpty(row.outcome)) errors.push(label + '.outcome is required');
    if (!stringArray(row.entrypoints, { nonEmpty: true })) errors.push(label + '.entrypoints must be a non-empty string array');
    if (!nonEmpty(row.firstKnown?.release)) errors.push(label + '.firstKnown.release is required');
    if (!nonEmpty(row.firstKnown?.evidence)) errors.push(label + '.firstKnown.evidence is required');
    if (!realOwner(row.owner)) errors.push(label + '.owner must name a real owner');
    if (!stringArray(row.persistedData)) errors.push(label + '.persistedData must be a string array');
    if (!stringArray(row.externalContracts)) errors.push(label + '.externalContracts must be a string array');
    if (!stringArray(row.acceptanceScenarios, { nonEmpty: true })) errors.push(label + '.acceptanceScenarios must be a non-empty string array');
    if (!DISPOSITIONS.has(row.disposition)) errors.push(label + '.disposition must be retain, migrate, consolidate, or retire');
    if (row.disposition === 'retire') validateRetirement(row, label, errors);
    if (row.disposition === 'migrate') {
      for (const field of ['targetArchitecture', 'migrationPlan', 'contractEvidence']) {
        if (!nonEmpty(row.transition?.[field])) errors.push(label + '.transition.' + field + ' is required for migrate');
      }
    }
    if (row.disposition === 'consolidate') {
      for (const field of ['targetCapabilityId', 'rationale', 'contractEvidence']) {
        if (!nonEmpty(row.consolidation?.[field])) errors.push(label + '.consolidation.' + field + ' is required for consolidate');
      }
    }
  }

  for (const [index, row] of contracts.scenarios.entries()) {
    const label = 'scenarios[' + index + ']';
    if (!nonEmpty(row.id)) errors.push(label + '.id is required');
    else if (scenarioIds.has(row.id)) errors.push('duplicate scenario ID: ' + row.id);
    else scenarioIds.add(row.id);
    scenariosById.set(row.id, row);
    if (!stringArray(row.capabilityIds, { nonEmpty: true })) errors.push(label + '.capabilityIds must be a non-empty string array');
    if (!stringArray(row.lanes, { nonEmpty: true })) errors.push(label + '.lanes must be a non-empty string array');
    else for (const lane of row.lanes) if (!contracts.lanes.includes(lane)) errors.push(label + ' references unknown lane: ' + lane);
    if (!['unit', 'integration', 'e2e', 'release'].includes(row.tier)) errors.push(label + '.tier must be unit, integration, e2e, or release');
    if (!nonEmpty(row.command)) errors.push(label + '.command is required');
    if (!nonEmpty(row.assertion)) errors.push(label + '.assertion is required');
  }

  const owners = new Map();
  for (const row of capabilities.capabilities) {
    for (const id of row.entrypoints || []) {
      if (!entryIds.has(id)) errors.push('capability ' + row.id + ' references stale entry point: ' + id);
      const list = owners.get(id) || [];
      list.push(row.id);
      owners.set(id, list);
    }
    for (const scenarioId of row.acceptanceScenarios || []) {
      const scenario = scenariosById.get(scenarioId);
      if (!scenario) errors.push('capability ' + row.id + ' references missing scenario: ' + scenarioId);
      else if (!scenario.capabilityIds.includes(row.id)) errors.push('scenario ' + scenarioId + ' does not reference capability ' + row.id);
    }
  }
  for (const id of entryIds) {
    const assigned = owners.get(id) || [];
    if (assigned.length === 0) errors.push('entry point has no capability ID: ' + id);
    if (assigned.length > 1) errors.push('entry point has multiple capability IDs: ' + id + ' (' + assigned.join(', ') + ')');
  }
  for (const row of contracts.scenarios) {
    for (const id of row.capabilityIds || []) if (!capabilityIds.has(id)) errors.push('scenario ' + row.id + ' references unknown capability: ' + id);
  }
  if (errors.length) throw new Error('capability manifests: ' + errors.join('; '));
  return {
    ok: true,
    capabilities: capabilities.capabilities.length,
    entrypoints: entrypoints.length,
    scenarios: contracts.scenarios.length,
  };
}

function readJson(relative) {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8'));
}

// Presence gate: the `release-contracts` gate phase runs this lint, and the
// phase ships to the open-source export -- where the tool-checkout inputs this repository-wide check
// reads are not carried. `packages/installer/` and `release/**` are not part of the export, and the
// export's layout puts the same files under `tools/`/`packages/ctm/`. A tree that lacks them declares
// no capability manifest to validate, so the verdict is a skip, not a failure: silence here would be
// the same lie as a green run over nothing. Everything this lint CHECKS (`validateCapabilityManifests`,
// `validateRetirement`) stays callable with explicit fixtures, which is what its unit test does.
const REPOSITORY_INPUTS = [
  'packages/installer/bin/create-memda.js',
  'packages/ctm/lint/ws-golden.json',
  'packages/agent/mcp-contract.js',
  'release/capabilities.json',
  'release/capability-contracts.json',
];

function missingRepositoryInputs(repoRoot = REPO_ROOT) {
  return REPOSITORY_INPUTS.filter((relative) => !fs.existsSync(path.join(repoRoot, relative)));
}

function validateRepository() {
  const census = readJson('tests/fixtures/capability-entrypoints.json');
  const discovered = discoverRepositoryEntrypoints(REPO_ROOT);
  if (census.digest !== censusDigest(discovered) || stableJson(census.entrypoints) !== stableJson(discovered)) {
    throw new Error('checked-in capability census is stale; run node tools/capability-census.js --write, then classify every added or removed entry point');
  }
  const result = validateCapabilityManifests({
    entrypoints: census.entrypoints,
    capabilities: readJson('release/capabilities.json'),
    contracts: readJson('release/capability-contracts.json'),
  });
  console.log('[capability-manifest-lint] PASS ' + result.capabilities + ' capabilities, ' + result.entrypoints + ' entry points, ' + result.scenarios + ' scenarios');
  return result;
}

if (require.main === module) {
  const missing = missingRepositoryInputs();
  if (missing.length) {
    console.log('[capability-manifest-lint] SKIP (not a tools checkout: ' + missing.join(', ') + ' not in this tree)');
  } else {
    validateRepository();
  }
}

module.exports = {
  REQUIRED_LANES,
  missingRepositoryInputs,
  validateCapabilityManifests,
  validateRepository,
  validateRetirement,
};
