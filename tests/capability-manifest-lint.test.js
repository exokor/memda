'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  validateCapabilityManifests,
} = require('../tools/capability-manifest-lint');

function validFixture() {
  const entrypoints = [
    { id: 'http:POST:exact:/api/sessions', kind: 'http', source: 'route-golden', locator: 'sessions POST exact /api/sessions' },
    { id: 'cli:install', kind: 'cli', source: 'packages/installer/bin/create-memda.js', locator: 'install' },
  ];
  const capabilities = {
    schemaVersion: 1,
    censusDigest: 'a'.repeat(64),
    capabilities: [{
      id: 'sessions.manage',
      outcome: 'Create and operate coding sessions without losing their terminal or prompt state.',
      entrypoints: ['http:POST:exact:/api/sessions'],
      firstKnown: { release: '0.9.33', evidence: 'release/baselines/0.9.33.json' },
      owner: 'ctm-runtime',
      persistedData: ['ctm.sessions'],
      externalContracts: ['HTTP POST /api/sessions'],
      acceptanceScenarios: ['session-create'],
      disposition: 'retain',
    }, {
      id: 'install.lifecycle',
      outcome: 'Install a verified Memda tree.',
      entrypoints: ['cli:install'],
      firstKnown: { release: '0.9.33', evidence: 'release/baselines/0.9.33.json' },
      owner: 'release-engineering',
      persistedData: ['~/.memda/install-path'],
      externalContracts: ['npx create-memda install'],
      acceptanceScenarios: ['install-fresh'],
      disposition: 'retain',
    }],
  };
  const contracts = {
    schemaVersion: 1,
    lanes: ['source', 'fresh-install', 'upgraded-install', 'rollback', 'canary'],
    scenarios: [{
      id: 'session-create',
      capabilityIds: ['sessions.manage'],
      lanes: ['source'],
      tier: 'unit',
      command: 'node --test tests/session-create.test.js',
      assertion: 'A created session has one authoritative ID and durable state.',
    }, {
      id: 'install-fresh',
      capabilityIds: ['install.lifecycle'],
      lanes: ['fresh-install'],
      tier: 'e2e',
      command: 'node --test tests-e2e/release-fresh-install.test.js',
      assertion: 'The installed artifact verifies before activation.',
    }],
  };
  return { entrypoints, capabilities, contracts };
}

test('valid manifests give every discovered entry point exactly one capability and executable scenario', () => {
  const fixture = validFixture();
  fixture.capabilities.censusDigest = require('../tools/capability-census').censusDigest(fixture.entrypoints);
  assert.deepEqual(validateCapabilityManifests(fixture), {
    ok: true,
    capabilities: 2,
    entrypoints: 2,
    scenarios: 2,
  });
});

test('missing and multiply-owned entry points fail closed', () => {
  const fixture = validFixture();
  fixture.entrypoints.push({ id: 'ws:input', kind: 'ws', source: 'ws-golden', locator: 'input' });
  fixture.capabilities.capabilities[1].entrypoints.push('http:POST:exact:/api/sessions');
  assert.throws(
    () => validateCapabilityManifests(fixture),
    /entry point has no capability ID: ws:input|entry point has multiple capability IDs: http:POST:exact:\/api\/sessions/,
  );
});

test('capability records require outcome, first-known evidence, owner, data, contracts, scenarios, and valid disposition', () => {
  const fixture = validFixture();
  const row = fixture.capabilities.capabilities[0];
  row.outcome = '';
  row.owner = 'TBD';
  row.persistedData = null;
  row.externalContracts = null;
  row.acceptanceScenarios = [];
  row.disposition = 'keep-ish';
  delete row.firstKnown.evidence;
  assert.throws(
    () => validateCapabilityManifests(fixture),
    /outcome|owner|persistedData|externalContracts|acceptanceScenarios|disposition|firstKnown\.evidence/,
  );
});

test('retirement requires no-use or replacement evidence, data treatment, migration/export behavior, executable evidence, and review', () => {
  const fixture = validFixture();
  const row = fixture.capabilities.capabilities[1];
  row.disposition = 'retire';
  row.retirement = {};
  assert.throws(
    () => validateCapabilityManifests(fixture),
    /replacementOrNoUseEvidence|dataImpact|migrationOrExport|contractEvidence|reviewedBy|reviewedAt/,
  );
});

test('census digest drift and scenario references fail closed', () => {
  const fixture = validFixture();
  fixture.capabilities.censusDigest = 'b'.repeat(64);
  fixture.capabilities.capabilities[0].acceptanceScenarios = ['missing-scenario'];
  assert.throws(
    () => validateCapabilityManifests(fixture),
    /censusDigest|missing-scenario/,
  );
});

test('both project lint chains and the root fast gate execute capability validation', () => {
  const root = path.join(__dirname, '..');
  const { flattenLintScript } = require('../tools/lint-parallel');
  const ctm = require('../packages/ctm/package.json');
  const memda = require('../packages/agent/package.json');
  const gate = fs.readFileSync(path.join(root, 'tools/test-gate.sh'), 'utf8');
  assert.match(flattenLintScript(ctm.scripts.lint, path.join(root, 'packages/ctm')), /capability-manifest-lint/);
  assert.match(flattenLintScript(memda.scripts.lint, path.join(root, 'packages/agent')), /capability-manifest-lint/);
  assert.match(gate, /tests\/capability-census\.test\.js/);
  assert.match(gate, /tests\/capability-manifest-lint\.test\.js/);
  assert.match(gate, /node tools\/capability-manifest-lint\.js/);
});
