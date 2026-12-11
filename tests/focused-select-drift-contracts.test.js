'use strict';

// Drift contracts for the pre-commit focused-test selection. A census test whose plan row carries no
// PRECISE PIN reason is missed by the focused-test selector: tools/lib-focused-select.js
// `selectFocusedTests` ranks a test early only when one of its reasons is a pin -- a
// `tests/test-contracts.json` contract reason `{manifest:<id>}`, a text read, or an exec -- whose
// key is carried by at most PIN_FANOUT_MAX (8) `run` rows. Each census test here therefore has a
// contract in tests/test-contracts.json whose `{manifest:<id>}` reason IS such a pin. This file
// proves, for each example, the two layers that make it work:
//
// PLAN layer a synthetic change to the real input path makes the contract own the census
// test -- tools/test-plan.js#loadContracts plus #matches, the exact pair
// buildPlan (tools/test-plan.js:836) filters contracts with.
// SELECTION layer fed a plan reproducing the drift shape (hundreds of `run` rows, 20+
// competing precise pins, and the census test's OLD reasons),
// selectFocusedTests selects the census test WITH the manifest reason and
// defers it WITHOUT it -- proving the contract reason, not the test, is what
// moved it into the budget.
//
// Plus a drift guard: every tool table packages/agent/mcp-tool-annotations.js requires stays in the
// mcp-tool-registry-census inputs, so the declared mapping cannot itself drift.
//
// Every assertion runs against the real declaration, the real selection module and the real
// require graph -- no git, no spawn, no planner build.

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

const { loadContracts, matches } = require('../tools/test-plan');
const sel = require('../tools/lib-focused-select.js');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');

const REPO_ROOT = path.resolve(__dirname, '..');
// The repository layout, read from its OWN table (tools/lib-repo-layout.js) rather than spelled: the
// tools -> memda-oss export moves `packages/ctm/` to `packages/ctm/` and `packages/agent/` to
// `packages/agent/`, so a literal here would name a directory the destination does not carry
// (tools/layout-literal-lint.js). House style: tests/background-priority.test.js, tests/docs-index.test.js.
const DIRS = projectDirs(REPO_ROOT);
// The agent project directory, resolved through the layout's name table so no directory is spelled
// (its id is `memda`, which is also this tree's directory name -- the literal would trip the lint).
const AGENT = DIRS[NAME_TO_PROJECT.get('@memda/agent')];

const DEFAULT_TEST_FILE_BUDGET = sel.DEFAULT_TEST_FILE_BUDGET;
const PIN_FANOUT_MAX = sel.PIN_FANOUT_MAX;
// The pin bucket's cap: `Math.max(0, Math.floor(fileBudget * PIN_BUDGET_SHARE))` (lib-focused-select.js).
const PIN_CAP = Math.floor(DEFAULT_TEST_FILE_BUDGET * sel.PIN_BUDGET_SHARE);

const CTM = DIRS.ctm;

// Each case: the contract id, the real input that must select it, the census test, and the
// row's OLD reasons as they appear in a plan with no precise pin:
// mcp-risk.test.js -- three bare require edges (no pin key).
// generate-feature-manifest.test.js -- `reasons: []` (the plan had it `not-impacted`).
// mobile-machines-reach-badge.test.js -- one declared read, but its key is carried by more
// rows than PIN_FANOUT_MAX, so it is not a pin.
const CASES = [
  {
    id: 'mcp-tool-registry-census',
    input: `${AGENT}/lib/program-tools.js`,
    testFile: `${CTM}/tests/mcp-risk.test.js`,
    oldReasons: [
      { via: `${AGENT}/lib/program-tools.js`, depth: 3 },
      { via: `${AGENT}/memory/ctm-context-client/init/01.js`, depth: 5 },
      { via: `${AGENT}/memory/ctm-context-client/parts/02-program-lane.js`, depth: 5 },
    ],
 // No shared wide read; the competing pins alone fill the pin bucket.
  },
  {
    id: 'feature-manifest-regeneration',
    input: `${CTM}/lib/feature-manifest.js`,
    testFile: 'tests/generate-feature-manifest.test.js',
 // `reasons []`, disposition `not-impacted` -- the graph had no edge at all. The
 // conservative `run`-row form (same empty reason set) is used here so the "deferred without the
 // contract" property is exercised through the same selection path as the other two examples.
    oldReasons: [],
  },
  {
    id: 'phone-offline-shell-precache',
    input: `${CTM}/public/m/index.html`,
    testFile: `${CTM}/tests/mobile-machines-reach-badge.test.js`,
    oldReasons: [{ via: `${CTM}/public/m/index.html`, depth: 0, read: true }],
 // The declared read is shared by more `run` rows than PIN_FANOUT_MAX.
    wideRead: { via: `${CTM}/public/m/index.html`, fanout: 35 },
  },
];

function contractById(id, contracts = loadContracts()) {
  const contract = contracts.find((c) => c.id === id);
  assert.ok(contract, `tests/test-contracts.json must declare ${id}`);
  return contract;
}

// The planner's own contract match (tools/test-plan.js:836): the contracts whose `inputs` globs
// cover `file`. `ownsPhase` contracts carry no Node owner and are excluded, exactly as buildPlan
// excludes them (tools/test-plan.js:840).
function ownedContracts(file, contracts = loadContracts()) {
  return contracts.filter((c) => !Object.hasOwn(c, 'ownsPhase') && matches(file, c.inputs));
}

function projectOf(file) {
  return file.startsWith(`${CTM}/`) ? 'ctm' : 'root';
}

// A plan reproducing the drift shape for one case: PIN_CAP+4 distinct precise pin
// KEYS, each carried by PIN_FANOUT_MAX rows (the widest fan-out still counted as a pin); a few
// hundred transitive-only `run` rows; the case's shared wide read; and the census test
// plus the contract's siblings carrying their OLD reasons, with the manifest reason added when
// `manifest` is true. Hand-built -- nothing here runs a planner.
function censusPlan(c, { manifest }) {
  const rows = [];
  const inventory = [];
  const push = (file, reasons) => {
    rows.push({ file, project: projectOf(file), disposition: 'run', reasons });
    inventory.push(file);
  };

  for (let i = 0; i < PIN_CAP + 4; i += 1) {
    const via = `${CTM}/lib/compete-${i}.js`;
    for (let j = 0; j < PIN_FANOUT_MAX; j += 1) push(`${CTM}/tests/compete-${i}-${j}.test.js`, [{ via, depth: 0, read: true }]);
  }
  for (let i = 0; i < 200; i += 1) push(`${CTM}/tests/fill-${String(i).padStart(3, '0')}.test.js`, [{ via: `${CTM}/lib/fill.js`, depth: 4 }]);
  if (c.wideRead) {
    for (let i = 0; i < c.wideRead.fanout - 1; i += 1) push(`${CTM}/tests/wide-${String(i).padStart(2, '0')}.test.js`, [{ via: c.wideRead.via, depth: 0, read: true }]);
  }

  const manifestReason = { manifest: c.id, via: c.input };
  push(c.testFile, manifest ? [...c.oldReasons, manifestReason] : c.oldReasons);
 // The contract's other owned tests, so the manifest pin's key fan-out matches the contract's test
 // count (a contract pin is precise by construction: its fan-out is the number of tests it lists).
  if (manifest) {
    for (const sibling of contractById(c.id).tests.filter((t) => t !== c.testFile)) {
      push(sibling, [manifestReason, { via: c.input, depth: 5 }]);
    }
  }

  return { plan: { fallback: false, changes: [{ status: 'M', to: c.input }], uncertainty: [], dispositions: rows }, inventory };
}

// ── PLAN layer ──────────────────────────────────────────────────────────────

test('plan layer: a change to each finding input makes its contract own the census test', () => {
  for (const c of CASES) {
    const owners = ownedContracts(c.input);
    assert.ok(owners.some((o) => o.id === c.id), `a change to ${c.input} must match ${c.id} (matched: ${JSON.stringify(owners.map((o) => o.id))})`);
    const manifestReasons = owners
      .filter((o) => o.tests.some((pattern) => matches(c.testFile, [pattern])))
      .map((o) => ({ manifest: o.id, via: c.input }));
    assert.ok(
      manifestReasons.some((r) => r.manifest === c.id),
      `the contract must declare ${c.testFile} as its owner test`,
    );
  }
});

// ── SELECTION layer ─────────────────────────────────────────────────────────

for (const c of CASES) {
  test(`selection layer: ${c.testFile} is a pin (selected) only with ${c.id}'s manifest reason`, () => {
    const without = sel.selectFocusedTests(censusPlan(c, { manifest: false }));
    assert.ok(!without.files.includes(c.testFile), `without the contract reason ${c.testFile} must not be selected`);
    assert.ok(without.deferred.includes(c.testFile), `without the contract reason ${c.testFile} must be deferred by name, never dropped`);
    assert.ok(without.deferred.length > 0, 'the reproduced shape overflows the file budget');

    const withManifest = sel.selectFocusedTests(censusPlan(c, { manifest: true }));
    assert.ok(withManifest.files.includes(c.testFile), `with ${c.id}'s manifest reason ${c.testFile} must be selected`);
    assert.ok(withManifest.pins.includes(c.testFile), `${c.testFile} must be selected as a PRECISE PIN`);
    assert.ok(withManifest.files.length <= DEFAULT_TEST_FILE_BUDGET, 'the file budget still bounds the run');

 // The only difference between the two plans is the manifest reason (plus its siblings), so the
 // census test's move into `files` is attributable to the contract alone.
    assert.equal(without.files.length, DEFAULT_TEST_FILE_BUDGET);
  });
}

// ── drift guard ─────────────────────────────────────────────────────────────

test('drift guard: every tool table the Memda annotation module requires is a mcp-tool-registry-census input', () => {
 // Import the module under test, then read its resolved children from the require cache: that is
 // the same set of tool tables a change to any one of them invalidates, with no source-text scrape.
 // The path comes from the layout table (tools/lib-repo-layout.js#projectDirs) so no directory is
 // spelled (tools/layout-literal-lint.js) and no owner-only module is pulled in. Because the
 // specifier is computed, the site is declared in tests/dynamic-requires.json for the planner's
 // static walk -- exactly like the packages/agent/tests-integration/task-router.test.js entry.
  const annotationsPath = path.join(REPO_ROOT, ...AGENT.split('/'), 'mcp-tool-annotations.js');
  const annotations = require(annotationsPath);
  assert.ok(annotations && typeof annotations === 'object', 'the annotation module must export its tables');
  const mod = require.cache[annotationsPath];
  assert.ok(mod, 'the module must be in the require cache after being required');

  const inputs = new Set(contractById('mcp-tool-registry-census').inputs);
  const required = mod.children.map((child) => path.relative(REPO_ROOT, child.filename).split(path.sep).join('/'));

  assert.ok(required.length >= 8, `mcp-tool-annotations.js must require its per-family tool tables, saw ${required.length}`);
  const missing = required.filter((file) => !inputs.has(file));
  assert.deepEqual(missing, [], 'every tool table mcp-tool-annotations.js requires must be a mcp-tool-registry-census input');
});
