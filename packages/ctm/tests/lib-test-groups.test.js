'use strict';

// Meta-test for the shared test-groups
// config loader (tools/lib-test-groups.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  loadTestGroups,
  groupsForFile,
  effectiveConcurrencyFor,
  partitionByGroup,
} = require('../../../tools/lib-test-groups.js');

const CONFIG = {
  groups: {
    'spawns-server': { maxConcurrent: 1 },
    'real-sqlite': { maxConcurrent: 2 },
  },
  membership: {
    'tests-integration/coding-*.test.js': ['real-sqlite'],
    'tests/one-off-server.test.js': ['spawns-server'],
  },
};

test('groupsForFile matches a glob membership entry', () => {
  assert.deepEqual(groupsForFile(CONFIG, 'tests-integration/coding-orchestrator.test.js'), ['real-sqlite']);
  assert.deepEqual(groupsForFile(CONFIG, 'tests/one-off-server.test.js'), ['spawns-server']);
});

test('groupsForFile returns [] for a file matching no membership glob', () => {
  assert.deepEqual(groupsForFile(CONFIG, 'tests/unrelated.test.js'), []);
});

test('effectiveConcurrencyFor returns the group cap for a grouped file, wideConcurrency otherwise', () => {
  assert.equal(effectiveConcurrencyFor(CONFIG, 'tests-integration/coding-x.test.js', 8), 2);
  assert.equal(effectiveConcurrencyFor(CONFIG, 'tests/one-off-server.test.js', 8), 1);
  assert.equal(effectiveConcurrencyFor(CONFIG, 'tests/unrelated.test.js', 8), 8);
});

test('partitionByGroup buckets grouped files separately from wide (ungrouped) files', () => {
  const files = [
    'tests-integration/coding-a.test.js',
    'tests-integration/coding-b.test.js',
    'tests/one-off-server.test.js',
    'tests/unrelated.test.js',
  ];
  const { grouped, wide } = partitionByGroup(CONFIG, files);
  assert.deepEqual(wide, ['tests/unrelated.test.js']);
  const bucketFiles = [...grouped.values()].map((b) => b.files).flat().sort();
  assert.deepEqual(bucketFiles, [
    'tests-integration/coding-a.test.js',
    'tests-integration/coding-b.test.js',
    'tests/one-off-server.test.js',
  ].sort());
  const realSqliteBucket = [...grouped.values()].find((b) => b.names.includes('real-sqlite'));
  assert.equal(realSqliteBucket.files.length, 2);
});

// Membership is derived from source; the config carries only caps.
test('loadTestGroups derives membership from test source and reads only caps from the config', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-test-groups-derived-'));
  try {
    fs.mkdirSync(path.join(root, 'tests', 'helpers'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tests', 'helpers', 'server-fixture.js'), 'module.exports = {};\n');
    fs.writeFileSync(path.join(root, 'tests', 'boots.test.js'), "require('./helpers/server-fixture');\n");
    fs.writeFileSync(path.join(root, 'tests', 'plain.test.js'), 'module.exports = 1;\n');
    const configPath = path.join(root, 'tests', 'test-groups.json');
    fs.writeFileSync(configPath, JSON.stringify({ groups: { 'spawns-server': { maxConcurrent: 1 } }, membership: { 'tests/plain.test.js': ['real-sqlite'] } }));
    const config = loadTestGroups(configPath, root);
    assert.deepEqual(groupsForFile(config, 'tests/boots.test.js'), ['spawns-server']);
    assert.deepEqual(groupsForFile(config, 'tests/plain.test.js'), [], 'a membership key in the config file is ignored');
    assert.equal(effectiveConcurrencyFor(config, 'tests/boots.test.js', 8), 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
