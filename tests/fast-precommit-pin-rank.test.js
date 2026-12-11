'use strict';

// PIN-RANK: the PRECISE-PIN ranking rule of tools/lib-focused-select.js#selectFocusedTests, split
// out of
// tests/fast-precommit.test.js so that file keeps its headroom under the 1500-line ratchet.
//
// An earlier attempt ranked by "depth 0 first". That is NOT a precise signal: a WIDE-GLOB contract
// (`memda-runtime-entry`, `ctm-server-entry`) marks every test under its tree depth-0 the moment one
// globbed file changes, and a `{selfDynamic}` row is depth 0 too -- replayed over a large plan a
// depth-0 set can be hundreds of rows. These tests pin the replacement: a PIN is a reason whose KEY is carried
// by at most PIN_FANOUT_MAX `run` rows in the plan. Every assertion runs against selectFocusedTests
// alone -- no git, no spawn, no planner.

const assert = require('node:assert/strict');
const test = require('node:test');

const fast = require('../tools/fast-precommit');
// The pin constants are exported from the selection module; tools/fast-precommit.js re-exports only
// selectFocusedTests, so bind them here rather than widening that file's exports.
const libSel = require('../tools/lib-focused-select.js');
const { CTM_DIR, AGENT_ID, AGENT_DIR } = require('./helpers/fast-precommit-hook-fixture');

const PIN_FANOUT_MAX = libSel.PIN_FANOUT_MAX;
const PIN_BUDGET_SHARE = libSel.PIN_BUDGET_SHARE;
const BUDGET = libSel.DEFAULT_TEST_FILE_BUDGET;

const TEST_A = `${CTM_DIR}/tests/a.test.js`;
const TEST_B = `${CTM_DIR}/tests/b.test.js`;

// A depth-1 direct importer of the changed `lib/thing.js` -- not a pin (a bare require edge is not a
// pin key), so it belongs in `importers`.
const importer = (i) => ({
  file: `${CTM_DIR}/tests/imp-${String(i).padStart(2, '0')}.test.js`,
  project: 'ctm',
  disposition: 'run',
  reasons: [{ via: `${CTM_DIR}/lib/thing.js`, depth: 1 }],
});
// A WIDE-GLOB contract owner: keyed `manifest:memda-runtime-entry`, which every flood row carries, so
// its fan-out is 400 -- far above PIN_FANOUT_MAX, so none of these is a pin.
const floodRow = (i) => ({
  file: `${CTM_DIR}/tests/flood-${String(i).padStart(3, '0')}.test.js`,
  project: 'ctm',
  disposition: 'run',
  reasons: [{ manifest: 'memda-runtime-entry', via: `${AGENT_DIR}/loops/x.js` }],
});
// A self-dynamic row: depth 0, but selfDynamic is never a pin reason.
const selfDynamicRow = (i) => ({
  file: `${CTM_DIR}/tests/self-${String(i).padStart(2, '0')}.test.js`,
  project: 'ctm',
  disposition: 'run',
  reasons: [{ selfDynamic: true }],
});

test('pin: a precise read pin beats 28 depth-1 importers AND a 400-row manifest flood AND 20 selfDynamic rows', () => {
  const reader = `${CTM_DIR}/tests-integration/status-hook-routes.test.js`;
  const importers = Array.from({ length: 28 }, (_, i) => importer(i));
  const flood = Array.from({ length: 400 }, (_, i) => floodRow(i));
  const selfDynamic = Array.from({ length: 20 }, (_, i) => selfDynamicRow(i));
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: TEST_A }, { status: 'M', to: TEST_B }],
    uncertainty: [],
    dispositions: [
      ...flood, ...selfDynamic, ...importers,
 // One row carrying BOTH a depth-0 read edge of the changed hook (a precise pin, fan-out 1) and a
 // depth-1 exec edge: it must sort with the pins, not with the importers or the fill.
      { file: reader, project: 'ctm', disposition: 'run', reasons: [
        { via: `${CTM_DIR}/bin/claude-hook.js`, depth: 0, read: true },
        { via: `${CTM_DIR}/bin/claude-hook.js`, depth: 1, exec: true },
      ] },
    ],
  };
  const inventory = [TEST_A, TEST_B, reader, ...importers.map((r) => r.file), ...flood.map((r) => r.file), ...selfDynamic.map((r) => r.file)];
  const selection = fast.selectFocusedTests({ plan, inventory });
  assert.deepEqual(selection.files.slice(0, 3), [TEST_A, TEST_B, reader], 'the read pin runs directly after the two changed test files');
  assert.equal(selection.files.length, BUDGET);
  assert.deepEqual(selection.pins, [reader]);
  assert.ok(selection.deferred.includes(`${CTM_DIR}/tests/imp-27.test.js`), 'an importer, never the pin, is deferred');
  assert.ok(!selection.files.some((file) => file.includes('flood-')), 'no wide-glob manifest row is selected');
});

test('pin: the two release-schema contract pins win against the same flood', () => {
  const ctmPin = `${CTM_DIR}/tests/migration-schema-ahead.test.js`;
  const memdaPin = `${AGENT_DIR}/tests/brain-migrations-module.test.js`;
  const importers = Array.from({ length: 30 }, (_, i) => importer(i));
  const flood = Array.from({ length: 400 }, (_, i) => floodRow(i));
 // A NARROW contract (fan-out 1) plus the depth-2 graph edge the ladder pins actually carry.
  const manifest = (id) => [
    { manifest: id, via: 'packages/shared/release-schema.json' },
    { via: 'packages/shared/release-schema.json', depth: 2 },
  ];
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: 'packages/shared/release-schema.json' }],
    uncertainty: [],
    dispositions: [
      ...flood, ...importers,
      { file: ctmPin, project: 'ctm', disposition: 'run', reasons: manifest('ctm-release-schema-ladder-pin') },
      { file: memdaPin, project: AGENT_ID, disposition: 'run', reasons: manifest('memda-release-schema-ladder-pin') },
    ],
  };
  const inventory = [ctmPin, memdaPin, ...importers.map((r) => r.file), ...flood.map((r) => r.file)];
  const selection = fast.selectFocusedTests({ plan, inventory });
 // No changed TEST file here, so the two contract pins are the head of the run. The two pins tie on
 // tier, so their order between them is the path tie-break, which differs between the tools layout
 // (`packages/ctm...` before `packages/agent...`) and the OSS export layout (`packages/agent/...`
 // before `packages/ctm/...`). Assert membership of the head, not order.
  assert.deepEqual([...selection.files.slice(0, 2)].sort(), [ctmPin, memdaPin].sort());
  assert.deepEqual([...selection.pins].sort(), [ctmPin, memdaPin].sort());
});

test('pin: a declared-input runtime walker (fan-out 1 read) is selected ahead of 30 depth-1 importers', () => {
  const walker = `${CTM_DIR}/tests-integration/db-access-boundaries.test.js`;
  const changedLib = `${CTM_DIR}/lib/api-router.js`;
  const importers = Array.from({ length: 30 }, (_, i) => ({
    file: `${CTM_DIR}/tests/imp-${String(i).padStart(2, '0')}.test.js`,
    project: 'ctm',
    disposition: 'run',
    reasons: [{ via: changedLib, depth: 1 }],
  }));
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: changedLib }],
    uncertainty: [],
    dispositions: [
      ...importers,
      { file: walker, project: 'ctm', disposition: 'run', reasons: [{ via: changedLib, depth: 0, read: true }] },
    ],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: [walker, ...importers.map((r) => r.file)] });
  assert.equal(selection.files[0], walker, 'the declared-input walker is the head of the run budget');
  assert.deepEqual(selection.pins, [walker]);
});

test('pin: a read reason whose key fan-out exceeds PIN_FANOUT_MAX is NOT a pin (the boundary holds)', () => {
  const wideVia = `${CTM_DIR}/lib/shared.js`;
  const narrowVia = `${CTM_DIR}/lib/narrow.js`;
 // fan-out 1 over the limit -> not a pin; fan-out exactly the limit -> a pin.
  const wide = Array.from({ length: PIN_FANOUT_MAX + 1 }, (_, i) => ({
    file: `${CTM_DIR}/tests/wide-${String(i).padStart(2, '0')}.test.js`,
    project: 'ctm', disposition: 'run', reasons: [{ via: wideVia, depth: 0, read: true }],
  }));
  const narrow = Array.from({ length: PIN_FANOUT_MAX }, (_, i) => ({
    file: `${CTM_DIR}/tests/narrow-${String(i).padStart(2, '0')}.test.js`,
    project: 'ctm', disposition: 'run', reasons: [{ via: narrowVia, depth: 0, read: true }],
  }));
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: `${CTM_DIR}/lib/x.js` }],
    uncertainty: [],
    dispositions: [...wide, ...narrow],
  };
  const selection = fast.selectFocusedTests({ plan, inventory: [...wide.map((r) => r.file), ...narrow.map((r) => r.file)] });
  const pins = new Set(selection.pins);
  for (const row of wide) assert.ok(!pins.has(row.file), `fan-out ${PIN_FANOUT_MAX + 1} read is not a pin: ${row.file}`);
  for (const row of narrow) assert.ok(pins.has(row.file), `fan-out ${PIN_FANOUT_MAX} read is a pin: ${row.file}`);
});

test('pin: the pins bucket is capped at PIN_BUDGET_SHARE of the budget; the overflow is kept, not dropped', () => {
  const pinCap = Math.floor(BUDGET * PIN_BUDGET_SHARE);
  assert.ok(pinCap < BUDGET, 'the pin bucket can never take the whole budget');
 // Each pin reads its OWN via -> fan-out 1 -> all precise; more of them than the cap.
  const pins = Array.from({ length: pinCap + 5 }, (_, i) => ({
    file: `${CTM_DIR}/tests/pin-${String(i).padStart(2, '0')}.test.js`,
    project: 'ctm', disposition: 'run', reasons: [{ via: `${CTM_DIR}/lib/p${i}.js`, depth: 0, read: true }],
  }));
  const importers = Array.from({ length: 10 }, (_, i) => importer(i));
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: `${CTM_DIR}/lib/x.js` }],
    uncertainty: [],
    dispositions: [...pins, ...importers],
  };
  const inventory = [...pins.map((r) => r.file), ...importers.map((r) => r.file)];
  const selection = fast.selectFocusedTests({ plan, inventory });
  assert.equal(selection.pins.length, pinCap, 'the pin bucket spends at most PIN_BUDGET_SHARE of the budget');
  const kept = new Set([...selection.files, ...selection.deferred]);
  for (const pin of pins) assert.ok(kept.has(pin.file), `an overflow pin keeps its depth place, never dropped: ${pin.file}`);
});

test('pin: a HEAVY file never takes a pin slot -- it keeps its natural place, selected when the budget reaches it', () => {
 // A single heavy pin can dominate a gate change. A heavy
 // file is injected here so the test does not depend on the real registry's contents.
  const heavy = `${CTM_DIR}/tests-integration/heavy-walker.test.js`;
  const isHeavy = (file) => file === heavy;
  const importers = Array.from({ length: 3 }, (_, i) => importer(i));
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: TEST_A }],
    uncertainty: [],
    dispositions: [
      ...importers,
 // A precise read pin -- would be a `pins` entry if it were not heavy.
      { file: heavy, project: 'ctm', disposition: 'run', reasons: [{ via: `${CTM_DIR}/bin/claude-hook.js`, depth: 0, read: true }] },
    ],
  };
  const inventory = [TEST_A, heavy, ...importers.map((r) => r.file)];
  const selection = fast.selectFocusedTests({ plan, inventory, isHeavyTest: isHeavy });
  assert.deepEqual(selection.pins, [], 'a heavy file is excluded from the pin bucket');
  assert.ok(selection.files.includes(heavy), 'with budget room the heavy file is still selected at its natural depth');
  assert.equal(selection.files[0], TEST_A, 'the changed test file still heads the run');
});

test('pin: a HEAVY precise pin is DEFERRED BY NAME, never dropped, when the budget cannot reach it', () => {
  const heavy = `${CTM_DIR}/tests-integration/heavy-walker.test.js`;
  const isHeavy = (file) => file === heavy;
 // 40 depth-0 tier-0 rows sort ahead of the tier-1 heavy file inside `fill`, so the 30-budget never
 // reaches it; it must land in `deferred`, not vanish.
  const fillers = Array.from({ length: 40 }, (_, i) => ({
    file: `${CTM_DIR}/tests/fill-${String(i).padStart(2, '0')}.test.js`,
    project: 'ctm', disposition: 'run', reasons: [{ selfDynamic: true }],
  }));
  const plan = {
    fallback: false,
    changes: [{ status: 'M', to: TEST_A }],
    uncertainty: [],
    dispositions: [
      ...fillers,
      { file: heavy, project: 'ctm', disposition: 'run', reasons: [{ via: `${CTM_DIR}/bin/claude-hook.js`, depth: 0, read: true }] },
    ],
  };
  const inventory = [TEST_A, heavy, ...fillers.map((r) => r.file)];
  const selection = fast.selectFocusedTests({ plan, inventory, isHeavyTest: isHeavy });
  assert.deepEqual(selection.pins, [], 'a heavy file is excluded from the pin bucket');
  assert.ok(!selection.files.includes(heavy), 'the heavy file is past the budget');
  assert.ok(selection.deferred.includes(heavy), 'the heavy file is deferred by name, never dropped');
});

test('heavy: the default predicate is the evidence-gated registry (tools/lib-test-env.js#PER_FILE_TIMEOUT_MS)', () => {
 // A heavy pin, on the real registry.
  assert.equal(libSel.isHeavyTestFile(`${require('../tools/lib-repo-layout').projectDirs()['create-memda']}/tests-integration/build-surface-safety.test.js`), true,
    'build-surface-safety.test.js is on the heavy registry');
 // An ordinary integration file is NOT heavy, so the predicate is not "everything".
  assert.equal(libSel.isHeavyTestFile(`${CTM_DIR}/tests-integration/status-hook-routes.test.js`), false,
    'status-hook-routes.test.js is not heavy');
 // No env override may make every file heavy: `fileTimeoutMsFor`'s CTM_TEST_FILE_TIMEOUT_MS escape
 // hatch is deliberately NOT consulted -- an ordinary unit file stays non-heavy.
  assert.equal(libSel.isHeavyTestFile(`${CTM_DIR}/tests/whatever.test.js`), false, 'an ordinary unit file is not heavy');
});

test('pin: tests/test-contracts.json owns the release-schema ladder pins, so a bump selects them', () => {
 // The real declaration, loaded through the planner's own loader (tools/test-plan.js#loadContracts), so
 // a future edit that drops the contract -- or moves a pin test off it -- is caught here.
  const { loadContracts } = require('../tools/test-plan');
  const ladder = loadContracts().filter((contract) => contract.inputs.includes('packages/shared/release-schema.json'));
  assert.ok(ladder.length >= 1, 'a contract must own packages/shared/release-schema.json');
  const owned = new Set(ladder.flatMap((contract) => contract.tests));
  assert.ok(owned.has(`${CTM_DIR}/tests/migration-schema-ahead.test.js`), 'the CTM ladder pin must be owned');
  assert.ok(owned.has(`${AGENT_DIR}/tests/brain-migrations-module.test.js`), 'the Memda ladder pin must be owned');
});
