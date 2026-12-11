'use strict';

// @test-inputs: ../../../tools/check-isolated-commit.js ../../../tools/ledger-driver-lint.js ../../../tools/regen-golden.sh ../../../tools/check-isolated-commit/

// The oversight ratchet — `<ctm>/lint/oversight-metrics.json` — is a REGISTERED golden/ledger. It is
// written by exactly one command (`bash tools/regen-golden.sh oversight-metrics`, which runs
// `bin/program-oversight-gate.js --write-golden`), and two registries did not know it:
//
//   * `tools/check-isolated-commit.js`, per its own rule: "a ledger edit is its own commit". Before that fix a staged
//     change touching ONLY the metrics file plus an unrelated behaviour file was admitted (`exit 0`,
//     "no sensitive files staged"), because `GOLDEN_FILES` did not name it and its name carries no
//     `baseline`. `GOLDEN_SOURCE_SCOPES` is the companion half: the file is a projection of the three
//     program-oversight scripts, so a deliberate metric change may ride WITH them — exactly like the
//     route golden rides with `lib/api/`.
//   * `tools/ledger-driver-lint.js`, per its own header contract: "a ledger named outside the glob must
//     EXTEND THIS GLOB IN THE SAME COMMIT". `oversight-metrics.json` matched none of the shapes the
//     pathspecs listed, and `git ls-files '*/lint/*metrics*.json'` returns only this file.
//
// Both scripts are required by LITERAL relative specifier (the export rewrites module specifiers, and
// a computed one would need a tests/dynamic-requires.json declaration it does not deserve). No
// `node:child_process`: the file is a unit-tier test, so the driver lint is driven through its own
// exported `main`, with its one summary line captured instead of printed.
//
// Tier: unit. The tree under test IS the fixture — no store, no port, no fixture repo.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');

const checkIsolated = require('../../../tools/check-isolated-commit');
const driverLint = require('../../../tools/ledger-driver-lint.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
// Derived, never spelled: layout-literal-lint refuses a test that writes this repository's layout as a
// literal (a literal `packages/ctm...` goes red in the OSS export).
const GOLDEN = [...checkIsolated.GOLDEN_FILES].find((file) => file.includes('oversight-metrics'));
const CTM_DIR = GOLDEN.split('/')[0];
// A behaviour file OUTSIDE the golden's scope: two directories up is the project, then its lib/.
const UNRELATED = path.relative(REPO_ROOT, path.join(__dirname, '..', 'lib', 'program', 'lane-create.js'));

/** Run the driver lint over this tree, capturing its summary instead of printing it. */
function runDriverLint() {
  const write = process.stdout.write;
  const chunks = [];
  process.stdout.write = (chunk) => { chunks.push(String(chunk)); return true; };
  let code;
  try {
    code = driverLint.main(['--root', REPO_ROOT]);
  } finally {
    process.stdout.write = write;
  }
  return { code, stdout: chunks.join('') };
}

test('the oversight ratchet is a checked-in golden, and its three scripts are its companion scope', () => {
  assert.equal(typeof GOLDEN, 'string', 'GOLDEN_FILES names the metrics ratchet');
  assert.equal(checkIsolated.isGoldenFile(GOLDEN), true);
  // The scope is the three program-oversight scripts — named by basename, so the assertion holds in
  // either layout (tools/regen-golden.sh's `oversight-metrics` `target_scope` names the same three).
  assert.deepEqual(
    (checkIsolated.GOLDEN_SOURCE_SCOPES.get(GOLDEN) || []).map((source) => path.basename(source)).sort(),
    ['program-oversight-census.js', 'program-oversight-fixture.js', 'program-oversight-gate.js'],
  );
  assert.equal(
    (checkIsolated.GOLDEN_SOURCE_SCOPES.get(GOLDEN) || []).every((source) => source.startsWith(`${CTM_DIR}/`)),
    true,
    'every scope source sits beside the golden in the same project',
  );

  // The claim that matters: a metric change may not ride with an UNRELATED behaviour change.
  const bundled = checkIsolated.checkIsolatedCommit([GOLDEN, UNRELATED]);
  assert.equal(bundled.ok, false, 'bundling the ratchet with a behaviour file must be refused');
  assert.deepEqual(bundled.sensitive, [GOLDEN]);
  assert.deepEqual(bundled.offenders, [UNRELATED]);

  // Alone it is the isolated ledger commit `bash tools/regen-golden.sh oversight-metrics` produces.
  const alone = checkIsolated.checkIsolatedCommit([GOLDEN]);
  assert.equal(alone.ok, true, alone.reason);
  assert.deepEqual(alone.sensitive, [GOLDEN], 'alone, the ratchet IS the sensitive file (the isolated case)');

  // With each script it projects: the companion rule, in the same shape the route/ws goldens use.
  for (const source of checkIsolated.GOLDEN_SOURCE_SCOPES.get(GOLDEN)) {
    const result = checkIsolated.checkIsolatedCommit([GOLDEN, source]);
    assert.equal(result.ok, true, `${source}: the golden rides with the source it projects — ${result.reason}`);
    assert.deepEqual(result.sensitive, [], 'a companion golden is not itself an offender');
  }

  // The scope is exactly three paths, not a directory prefix: anything else is still refused.
  assert.equal(checkIsolated.checkIsolatedCommit([GOLDEN, `${CTM_DIR}/lib/program/progress-ledger.js`]).ok, false);
});

test('the metrics ledger is inside the driver glob and carries a verified exemption', () => {
  assert.equal(driverLint.LEDGER_PATHSPECS.includes(':(glob)**/lint/*metrics*.json'), true,
    'the glob was extended in the commit that added the ledger (the header\'s own contract)');
  const reason = driverLint.EXEMPT.get(GOLDEN);
  assert.equal(typeof reason, 'string', 'the metrics ledger has an EXEMPT row');
  assert.match(reason, /program-oversight-gate\.js/, 'the reason names its writer');
  assert.match(reason, /--write-golden/, 'and the flag that rewrites it');
  assert.match(reason, /never compose/, 'and the rule: rerun the writer, never compose');
  // The header's own check (`git ls-files '*/lint/*metrics*.json'`), read off the registry instead:
  // this is the only ledger of the shape the exemption is for.
  assert.deepEqual([...driverLint.EXEMPT.keys()].filter((ledger) => ledger.includes('metrics')), [GOLDEN]);
});

test('the tree passes its own driver lint, with the metrics ledger counted among the exempt ones', () => {
  const run = runDriverLint();
  assert.equal(run.code, 0, run.stdout);
  assert.equal(run.stdout.includes('no merge driver'), false, 'no glob-matched ledger is unaccounted for');
  const match = run.stdout.match(/(\d+) ledger\(s\) checked, (\d+) with a driver, (\d+) exempt/);
  assert.ok(match, `the summary line is printed: ${run.stdout}`);
  const checked = Number(match[1]);
  const exempt = Number(match[3]);
  assert.ok(checked > 0, 'the tree has ledgers to check');
  assert.ok(exempt >= 1, 'the metrics ledger (and its siblings) are exempt, not driven');
  assert.ok(exempt <= driverLint.EXEMPT.size, 'the exempt count can never exceed the rows the script declares');
});
