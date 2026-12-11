'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');

let modelsTabProgram;
test.before(async () => {
  modelsTabProgram = await captureFrontendProgram('js/app/models-tab.js');
});

function loadUpgradeRowHelpers(agentRows) {
  // Preserve the old existence checks as static inspection, never executable slices.
  const source = readFrontendSource('js/app/models-tab.js');
  for (const name of ['_modelsCodingAgentUpdateRows', '_modelsCodingAgentCanUpgrade', '_modelsCodingAgentUpgradableRows']) {
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `${name} must exist in public/index.html or public/js/app/models-tab.js`);
  }
  const context = { localStorage: { getItem() { return null; } } };
  runFrontendProgram(modelsTabProgram, context);
  // Seed the real bindings after the complete program's initializers have run.
  context._modelsAgentStatus = { versions: { agents: agentRows } };
  context._modelsCodingAgentPresets = () => Object.keys(agentRows).map((id) => ({ id }));
  context.updateRows = context._modelsCodingAgentUpdateRows;
  context.upgradableRows = context._modelsCodingAgentUpgradableRows;
  return context;
}

test('the captured Models program retains its URL, owns its bytes and runs all initializers', () => {
  assert.equal(modelsTabProgram.url, '/js/app/models-tab.js');
  assert.ok(['physical', 'served-classic-program'].includes(modelsTabProgram.role));
  assert.match(modelsTabProgram.sha256, /^[a-f0-9]{64}$/);
  const bytes = modelsTabProgram.data;
  assert.ok(Buffer.isBuffer(bytes));
  const firstByte = bytes[0];
  bytes[0] ^= 0xff;
  assert.equal(modelsTabProgram.data[0], firstByte, 'a consumer cannot mutate the captured program');
  const context = loadUpgradeRowHelpers({});
  assert.equal(context._modelsSectionTab, 'providers');
  assert.equal(context._modelsUsageWindow, '30d');
  assert.equal(context._localEngine, 'ollama');
});

test('Update all counts only rows with a verified update; a latest_unknown row is a check, not an update', () => {
  const context = loadUpgradeRowHelpers({
    cursor: {
      id: 'cursor',
      available: true,
      canUpgrade: true,
      hasUpdate: false,
      status: 'latest_unknown',
    },
    codex: {
      id: 'codex',
      available: true,
      canUpgrade: true,
      hasUpdate: false,
      status: 'current',
    },
  });

  assert.deepEqual(Array.from(context.updateRows(), (row) => row.id), []);
  assert.deepEqual(Array.from(context.upgradableRows(), (row) => row.id), []);
});

test('a Cursor row with a verified update is in Update all', () => {
  const context = loadUpgradeRowHelpers({
    cursor: {
      id: 'cursor',
      available: true,
      canUpgrade: true,
      hasUpdate: true,
      status: 'update_available',
    },
  });

  assert.deepEqual(Array.from(context.upgradableRows(), (row) => row.id), ['cursor']);
});

test('a manual-only row counts as an update but is excluded from Update all', () => {
  const context = loadUpgradeRowHelpers({
    codex: {
      id: 'codex',
      available: true,
      canUpgrade: false,
      hasUpdate: true,
      status: 'update_available',
      manual: { reason: 'Installed by a system package', commands: [] },
    },
    opencode: {
      id: 'opencode',
      available: true,
      canUpgrade: true,
      hasUpdate: true,
      status: 'update_available',
    },
  });

  assert.deepEqual(Array.from(context.updateRows(), (row) => row.id), ['codex', 'opencode']);
  assert.deepEqual(Array.from(context.upgradableRows(), (row) => row.id), ['opencode']);
});

// The header/batch-action wiring check formerly here is pinned declaratively in
// lint/source-pins.json as b3-models-coding-agent-header-wiring.
