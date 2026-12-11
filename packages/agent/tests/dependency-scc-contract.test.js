'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('../../../tools/dependency-lint');

const repoRoot = path.join(__dirname, '..', '..', '..');

// Test-suite speed redesign: every test in this file re-reads the same
// lint/dependency-rules.json and re-runs the full Memda dependency-graph SCC
// analysis (run()) -- a real graph walk over the whole tree, not a cheap call.
// The config and projectRoot never vary within this file, so hoist both to a
// module-scope lazy computed ONCE and shared by all 8 tests instead of once per test.
let _dependencyRulesConfig = null;
let _dependencySccResult = null;

function dependencyRulesConfig() {
  if (_dependencyRulesConfig === null) {
    _dependencyRulesConfig = JSON.parse(fs.readFileSync(
      path.join(repoRoot, 'packages', 'agent', 'lint', 'dependency-rules.json'),
      'utf8',
    ));
  }
  return _dependencyRulesConfig;
}

function dependencySccResult() {
  if (_dependencySccResult === null) {
    _dependencySccResult = run({ config: dependencyRulesConfig(), projectRoot: repoRoot });
  }
  return _dependencySccResult;
}

test('Memda module SCCs stay at or below the approved 10-module ceiling', () => {
  const result = dependencySccResult();
  const largest = Math.max(0, ...result.cycles.map((component) => component.length));
  assert.ok(largest <= 10, 'largest Memda SCC is ' + largest + '; expected <= 10');
});

test('resource governor, runtime pool, memory inventory, and SQLite budget are acyclic', () => {
  const result = dependencySccResult();
  const members = new Set([
    'packages/agent/lib/resource-governor.js',
    'packages/agent/lib/runtime-worker-pool.js',
    'packages/agent/lib/memory-inventory.js',
    'packages/agent/lib/sqlite-connection-budget.js',
  ]);
  assert.equal(
    result.cycles.some(component => component.some(file => members.has(file))),
    false,
    'resource-control modules must not require back into their runtime owner',
  );
});

test('provider error and health modules do not cycle through skill planning', () => {
  const result = dependencySccResult();
  const members = new Set([
    'packages/agent/llm/provider-error.js',
    'packages/agent/llm/provider-health-state.js',
    'packages/agent/skills/skill-planner.js',
  ]);
  assert.equal(
    result.cycles.some(component => component.some(file => members.has(file))),
    false,
    'provider health must write neutral alert storage instead of requiring the planner',
  );
});

test('completion audit, host capabilities, and LSP/local tools are acyclic', () => {
  const result = dependencySccResult();
  const members = new Set([
    'packages/agent/coding/completion-audit.js',
    'packages/agent/coding/host-capabilities.js',
    'packages/agent/tools/lsp-client.js',
    'packages/agent/tools/local-tools.js',
  ]);
  assert.equal(
    result.cycles.some(component => component.some(file => members.has(file))),
    false,
    'capability facts must live below both audit and tool execution',
  );
});

test('workflow matcher and workflow service have one-way ownership', () => {
  const result = dependencySccResult();
  const pair = new Set([
    'packages/agent/routing/workflow-matcher.js',
    'packages/agent/routing/workflow-service.js',
  ]);
  assert.equal(
    result.cycles.some(component => component.some(file => pair.has(file))),
    false,
    'workflow service configures matcher dependencies; matcher must not require service',
  );
});

test('Memda production modules contain no require-cycle SCCs', () => {
  const result = dependencySccResult();
  assert.deepEqual(result.cycles, []);
});

test('runtime worker pool no longer reaches upward for execution-grant secret setup', () => {
  const result = dependencySccResult();
  assert.equal(
    result.violations.some(row => row.from === 'packages/agent/lib/runtime-worker-pool.js'),
    false,
  );
});

test('LLM synthetic streaming and permission patch parsing do not reach into runtime owners', () => {
  const client = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(repoRoot, 'packages', 'agent', 'llm', 'client.js')));
  const permissions = fs.readFileSync(path.join(repoRoot, 'packages', 'agent', 'coding', 'permission-service.js'), 'utf8');
  assert.doesNotMatch(client, /coding\/stream-processor/);
  assert.doesNotMatch(permissions, /require\(['"]\.\/snapshot-service['"]\)/);
});
