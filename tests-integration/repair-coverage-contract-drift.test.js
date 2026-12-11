'use strict';
// @test-inputs: ../tools/curated-browser-membership.js ../tests/test-contracts.json
//
// Pin: every contract in tests/test-contracts.json that carries a `repairCoverage` key must be
// JSON-equal, key for key (id, component, lane, inputs, tests, command), to the owner object it
// names in tools/curated-browser-membership.js -- and vice versa.
//
// Why this test exists: `tools/test-plan.js` `loadContracts()` calls
// `curated-browser-membership.validateRepairCoverage(contract)` for every contract with a
// `repairCoverage` key, and that function compares the contract against `SERVED_SHELL_OWNER` with
// `JSON.stringify` equality. A mismatch in EITHER direction throws
// `invalid repairCoverage owner ctm-served-shell` and the planner builds NO plan at all -- the
// commit gate then silently degrades to "changed tests only" while still exiting 0.
//
// This exact red has happened twice already, in opposite directions:
//   * one change added a sixth glob to the contract; a follow-up mirrored it in the module;
//   * a later change removed it from the contract again (it is redundant -- `public/**/*.js` already
//     covers `public/js/index/**/*.js`) but left the module at six, re-breaking the equality.
// Nothing else pinned the two sides together: tests/test-plan-ownership.test.js:150 stubs the
// contracts file, so a real-file drift is invisible there.
//
// This test reads the REAL declaration file and the REAL module, and also drives the planner's own
// `validateRepairCoverage` over each repairCoverage contract, so a one-sided edit fails loudly here.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const CONTRACTS_PATH = path.join(ROOT, 'tests', 'test-contracts.json');

const membership = require('../tools/curated-browser-membership.js');

// The six fields validateRepairCoverage compares (Object.entries(SERVED_SHELL_OWNER) in the module).
const OWNER_KEYS = ['id', 'component', 'lane', 'inputs', 'tests', 'command'];

// The owner objects the module exports, told apart from its functions and arrays by their shape: an
// owner carries an `id` (DEV_SERVER_OWNER/TERMINAL_HELPER_OWNER are singular `input` fixtures with no
// id, so they are not repairCoverage owners).
function ownerObjects() {
  const owners = [];
  for (const [name, value] of Object.entries(membership)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (!Object.hasOwn(value, 'id')) continue;
    owners.push({ name, owner: value });
  }
  return owners;
}

function readContracts() {
  const parsed = JSON.parse(fs.readFileSync(CONTRACTS_PATH, 'utf8'));
  return Array.isArray(parsed.contracts) ? parsed.contracts : [];
}

test('every repairCoverage contract is JSON-equal to its owner object in the module', () => {
  const contracts = readContracts().filter((c) => c && typeof c === 'object' && Object.hasOwn(c, 'repairCoverage'));
  assert.ok(contracts.length > 0, 'tests/test-contracts.json declares no repairCoverage contract; the planner guard has nothing to check');
  const owners = ownerObjects();
  for (const contract of contracts) {
    const match = owners.find(({ owner }) => owner.id === contract.id);
    assert.ok(match, `contract '${contract.id}' carries repairCoverage but no owner object in tools/curated-browser-membership.js has that id`);
    for (const key of OWNER_KEYS) {
      assert.equal(
        JSON.stringify(contract[key]),
        JSON.stringify(match.owner[key]),
        `drift on '${contract.id}.${key}': contract ${JSON.stringify(contract[key])} vs ${match.name} ${JSON.stringify(match.owner[key])}`,
      );
    }
  }
});

test('every owner object in the module has a matching repairCoverage contract', () => {
  const contracts = readContracts();
  for (const { name, owner } of ownerObjects()) {
    const contract = contracts.find((c) => c && typeof c === 'object' && c.id === owner.id);
    assert.ok(contract, `${name} (id '${owner.id}') has no contract in tests/test-contracts.json`);
    assert.ok(
      Object.hasOwn(contract, 'repairCoverage'),
      `contract '${owner.id}' mirrors ${name} but does not carry a repairCoverage key; validateRepairCoverage would never compare them`,
    );
    for (const key of OWNER_KEYS) {
      assert.equal(
        JSON.stringify(contract[key]),
        JSON.stringify(owner[key]),
        `drift on '${owner.id}.${key}': contract ${JSON.stringify(contract[key])} vs ${name} ${JSON.stringify(owner[key])}`,
      );
    }
  }
});

test('the planner guard accepts every repairCoverage contract', () => {
  const contracts = readContracts().filter((c) => c && typeof c === 'object' && Object.hasOwn(c, 'repairCoverage'));
  for (const contract of contracts) {
    assert.doesNotThrow(
      () => membership.validateRepairCoverage(contract),
      `validateRepairCoverage('${contract.id}') threw -- the planner builds no plan at all`,
    );
    assert.equal(membership.validateRepairCoverage(contract), true);
  }
});
