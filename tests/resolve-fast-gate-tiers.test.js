'use strict';
// @test-inputs: ../tools/resolve-fast-gate.sh ../tools/lib-test-env.js

// Regression: a merge-of-origin resolution lane selected far more CTM tests than intended because the
// impact graph's `--select` candidate pool spans EVERY tier directory
// (tools/test-impact-graph.js#testDiscoveryRoots). The `tests-slow/**` files it picked up hold the
// host-wide exclusive `platform-service` broker resource for minutes
// (tools/test-runner-adapter.js:168-178), so a slow file can run the next exclusive file past the
// 120 s admission budget — `TEST_RESOURCE_ADMISSION_TIMEOUT`, tests never started, VERDICT FAIL.
// A broker failure, not a code failure.
//
// The commit gate never runs that tier: bin/run-test-suite.js#discoverAllTierFiles skips
// `tests-slow/` unless `--slow` is passed, and tools/test-plan.js#inventory (L192) filters `tests-slow/`
// out of the planner pool. Reached `tests-e2e/**` files stay: the normal commit gate runs them.
// tools/resolve-fast-gate.sh now applies the same policy, naming the tiers through the ONE classifier
// the gate's own runner already uses — tools/lib-test-env.js#tierForFile — never a second,
// hand-written directory list.
//
// This drives the script's read-only `--filter-tiers` seam: no git, no lint, no test lane runs.
// The project directory names come from the layout table and the script path from packages/shared/repo-root.js
// (never a literal spelling — tools/layout-literal-lint.js), so the export resolves its own names.
//
// Test hygiene: no module-top process.env mutation, no fixtures, no writes anywhere.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { projectDirs } = require('../tools/lib-repo-layout.js');
const { binScript, resolveAgentDir } = require('../packages/shared/repo-root.js');
const { tierForFile } = require('../tools/lib-test-env');

const REPO_ROOT = path.resolve(__dirname, '..');
const FAST_GATE = binScript('resolve-fast-gate.sh', __dirname);
const CTM = projectDirs(REPO_ROOT).ctm;
const MEMDA = path.relative(REPO_ROOT, resolveAgentDir(__dirname, { root: REPO_ROOT }));

const ctm = (rel) => `${CTM}/${rel}`;
const memda = (rel) => `${MEMDA}/${rel}`;

const EXCLUDED_LINE = /^\[resolve-fast-gate\] excluded (\d+) slow-tier test\(s\) \(commit gate never runs them\)$/;

function runFilterTiers(paths) {
  const result = spawnSync('bash', [FAST_GATE, '--filter-tiers', ...paths], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0, `--filter-tiers exited ${result.status}: ${result.stderr}`);
  const lines = result.stdout.split('\n').filter((line) => line.length > 0);
  const [first, ...kept] = lines;
  const match = EXCLUDED_LINE.exec(first || '');
  assert.ok(match, `first stdout line was not the excluded-count line: ${JSON.stringify(first)}`);
  return { excluded: Number(match[1]), kept };
}

// The filter must classify with the SHARED classifier, not a private copy of the tier names.
// Pinning these four paths documents the coupling: change tools/lib-test-env.js#tierForFile and this
// test tells you the resolver lane changed with it.
test('the resolver lane classifies tiers with tools/lib-test-env.js#tierForFile', () => {
  assert.strictEqual(tierForFile(ctm('tests-slow/phone-egress-budget.test.js')), 'slow');
  assert.strictEqual(tierForFile(ctm('tests-e2e/session-e2e.test.js')), 'e2e');
  assert.strictEqual(tierForFile(ctm('tests-integration/server-boot-smoke.test.js')), 'integration');
  assert.strictEqual(tierForFile(ctm('tests/helpers/server-fixture.test.js')), 'unit');
});

test('slow selections are dropped; e2e, unit and integration selections are kept', () => {
  const slowA = ctm('tests-slow/phone-egress-budget.test.js');
  const e2eA = ctm('tests-e2e/session-e2e.test.js');
  const intA = ctm('tests-integration/server-boot-smoke.test.js');
  const unitA = ctm('tests/helpers/server-fixture.test.js');
  const slowB = memda('tests-slow/soak.test.js');
  const e2eB = memda('tests-e2e/handoff.test.js');
  const intB = memda('tests-integration/mcp-server.test.js');
  const unitB = memda('tests/unit.test.js');

  const out = runFilterTiers([slowA, e2eA, intA, unitA, slowB, e2eB, intB, unitB]);
  assert.strictEqual(out.excluded, 2, 'only the two slow-tier paths are excluded');
  assert.deepStrictEqual(out.kept, [e2eA, intA, unitA, e2eB, intB, unitB]);
});

test('the dropped set is exactly the slow tier the commit gate never runs', () => {
 // Every path the lane drops classifies as the slow tier, and every path it keeps classifies as a
 // tier the commit gate does run (reached e2e included) — asserted through the shared classifier,
 // so this cannot drift into a private list.
  const paths = [
    ctm('tests-slow/a.test.js'),
    ctm('tests-e2e/b.test.js'),
    ctm('tests-integration/c.test.js'),
    ctm('tests/d.test.js'),
    ctm('tests/rendering/helpers/e.test.js'),
  ];
  const out = runFilterTiers(paths);
  const dropped = paths.filter((file) => !out.kept.includes(file));
  for (const file of dropped) {
    assert.strictEqual(tierForFile(file), 'slow', `${file} dropped but is tier ${tierForFile(file)}`);
  }
  for (const file of out.kept) {
    assert.notStrictEqual(tierForFile(file), 'slow', `${file} kept but is the slow tier`);
  }
  assert.ok(out.kept.includes(ctm('tests-e2e/b.test.js')), 'a reached e2e test is retained');
  assert.strictEqual(out.excluded, dropped.length);
});

test('a selection with no slow-tier paths reports a zero exclusion count', () => {
  const unit = ctm('tests/helpers/server-fixture.test.js');
  const integration = ctm('tests-integration/server-boot-smoke.test.js');
  const e2e = ctm('tests-e2e/session-e2e.test.js');
  const out = runFilterTiers([unit, integration, e2e]);
  assert.strictEqual(out.excluded, 0);
  assert.deepStrictEqual(out.kept, [unit, integration, e2e]);
});

test('the read-only seam with no paths prints only the excluded-count line', () => {
  const result = spawnSync('bash', [FAST_GATE, '--filter-tiers'], { encoding: 'utf8' });
  assert.strictEqual(result.status, 0);
  assert.strictEqual(result.stdout.trim(), '[resolve-fast-gate] excluded 0 slow-tier test(s) (commit gate never runs them)');
});
