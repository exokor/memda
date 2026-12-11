'use strict';

// S-tap-diagnostic: node's TAP reporter prefixes EVERY line a test writes to stdout
// with `# `, so a test's own prose can arrive in the stream looking like a summary
// footer field. Batch 7's commit gate hit exactly that: tests/parity-l2-test-map.test.js
// prints the `--run` help text (parity/l2/test-map.js:783-784), whose wrapped line
// begins `fail in exactly one of them; …`, and the reporter republished it as
// `# fail in exactly one of them; …`. A decoder that accepted
// `^# (tests|suites|pass|fail|…)(?:\s+(.*))?$` read that as field `fail` with a
// non-numeric value, called the run malformed, and turned an 18/18-pass, exit-0 run
// into `tap-unattributed`.
//
// The rule under test: a footer field is ONLY `^# <field> <digits>$`
// (`^# duration_ms <digits>[.<digits>]$`), every other `# …` line is a diagnostic --
// it never creates a field, never marks the run malformed and never moves the first
// footer index. Every parser in the repo is checked here, plus one end-to-end run of
// the real reporter through the root wrapper. parity/phase-check.js is personal-routed, so
// its case lives in tests/parity-phase-check.test.js (a root test that ships may not
// require it).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const launcher = require('../tools/test-process-launcher.js');
const strictEvidence = require('../tools/strict-node-attempt-evidence.js');
// NOTE: the CTM quality runner's parseCandidateTestCounts is the
// fourth fixed parser, but a root test may not spell `packages/ctm/` in a
// require (tools/layout-literal-lint.js is a shrink-only ratchet). Its strict-form
// behaviour is asserted from its own project instead.

const WITH_TEST_SLOTS = require.resolve('../tools/with-test-slots.js');

// Verbatim from parity/l2/test-map.js's --run help text: the line that broke the gate.
const FAIL_DIAGNOSTIC = '# fail in exactly one of them; a file killed at its 300 s timeout or ending non-zero with no failure line is reported as __parity_run_timeout__ / __parity_run_error__, never as a pass.';
const PASS_DIAGNOSTIC = '# pass through the tree twice; nothing on this line is a count';
const BARE_FAIL_DIAGNOSTIC = '# fail';

function tapWithDiagnostics({ body = 'ok 1 - observed', plan = 1, tests = 1, suites = 0, pass = 1, fail = 0, cancelled = 0, skipped = 0, todo = 0, durationMs = '1.0', diagnostics = [FAIL_DIAGNOSTIC, PASS_DIAGNOSTIC] } = {}) {
  return ['TAP version 13', '# Subtest: fixture', body, ...diagnostics, `1..${plan}`, `# tests ${tests}`, `# suites ${suites}`,
    `# pass ${pass}`, `# fail ${fail}`, `# cancelled ${cancelled}`, `# skipped ${skipped}`, `# todo ${todo}`,
    `# duration_ms ${durationMs}`, ''].join('\n');
}

const classify = (output, exitCode = 0) => launcher.classifyAttempt({
  mode: 'development', output, exitCode, error: null, timedOut: false, file: 'tests/fixture.test.js', rootDir: '.',
});

test('launcher: a `# fail …` diagnostic before the footer is not a footer field', () => {
  const output = tapWithDiagnostics();
  const result = classify(output);
  assert.equal(result.verdict, 'PASS');
  assert.equal(result.tapAttribution, null, 'a diagnostic must not be named as an attribution defect');
  assert.equal(result.terminalSummaryComplete, true);
  assert.equal(launcher.classifyHarnessAttribution(output), null);
});

test('launcher: only the strict footer shape is read; other `# …` lines are inert', () => {
  for (const diagnostic of [FAIL_DIAGNOSTIC, PASS_DIAGNOSTIC, BARE_FAIL_DIAGNOSTIC, '# fail abc', '# fail -1']) {
    const result = classify(tapWithDiagnostics({ diagnostics: [diagnostic] }));
    assert.equal(result.verdict, 'PASS', `diagnostic ${JSON.stringify(diagnostic)} must not fail the run`);
    assert.equal(result.tapAttribution, null);
  }
});

test('launcher: a diagnostic does not move the first-footer index', () => {
 // The footer indices are compared against the plan and the last record: a diagnostic
 // BEFORE the records must not be counted as a footer either.
  const output = ['TAP version 13', FAIL_DIAGNOSTIC, 'ok 1 - observed', '1..1', '# tests 1', '# suites 0', '# pass 1',
    '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 1.0', ''].join('\n');
  assert.equal(launcher.classifyHarnessAttribution(output), null);
  assert.equal(classify(output).verdict, 'PASS');
});

test('launcher: duplicate well-formed footer fields are still malformed', () => {
  const output = tapWithDiagnostics({ diagnostics: [] }).replace('# fail 0\n', '# fail 0\n# fail 0\n');
  assert.equal(launcher.classifyHarnessAttribution(output), 'tap-unattributed');
  assert.equal(classify(output).verdict, 'FAIL');
});

test('launcher: an out-of-range footer value is still malformed', () => {
  const output = tapWithDiagnostics({ tests: 9007199254740992, diagnostics: [] });
  assert.equal(launcher.classifyHarnessAttribution(output), 'tap-unattributed');
});

test('launcher: a diagnostic cannot stand in for a missing footer field', () => {
  const output = tapWithDiagnostics({ diagnostics: [FAIL_DIAGNOSTIC] }).replace('# fail 0\n', '');
  assert.equal(launcher.classifyHarnessAttribution(output), 'no-terminal-summary');
  assert.equal(classify(output).verdict, 'FAIL');
});

test('launcher: hasCompleteTapSummary reads the strict duration shape only', () => {
  assert.equal(launcher.hasCompleteTapSummary(tapWithDiagnostics({ diagnostics: [] })), true);
  assert.equal(launcher.hasCompleteTapSummary(tapWithDiagnostics({ durationMs: '..' , diagnostics: [] })), false);
});

test('strict-node-attempt-evidence: footerCounts reads the real counts past diagnostics', () => {
  const counts = strictEvidence.footerCounts(tapWithDiagnostics({ tests: 18, pass: 18, fail: 0, cancelled: 0, skipped: 0, todo: 0 }));
  assert.deepEqual(counts, { tests: 18, pass: 18, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
 // A bare `# fail` (no value) is a diagnostic too: it must not void the whole footer.
  assert.deepEqual(strictEvidence.footerCounts(tapWithDiagnostics({ tests: 18, pass: 18, fail: 0, cancelled: 0, skipped: 0, todo: 0, diagnostics: [BARE_FAIL_DIAGNOSTIC, FAIL_DIAGNOSTIC] })), counts);
 // A duplicated well-formed field is still not evidence.
  assert.equal(strictEvidence.footerCounts(tapWithDiagnostics({ tests: 1, pass: 1, cancelled: 0, skipped: 0, todo: 0 }).replace('# fail 0\n', '# fail 0\n# fail 0\n')), null);
});

test('end to end: the real TAP reporter + the root wrapper classify a diagnostically-noisy file as PASS', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-diagnostic-'));
  const suiteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tap-diagnostic-slots-'));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(suiteDir, { recursive: true, force: true });
  });
  const fixture = path.join(tmp, 'synthetic.test.js');
  fs.writeFileSync(fixture, [
    "'use strict';",
    "const { test } = require('node:test');",
    "test('synthetic', (t) => {",
    "  t.diagnostic('fail in exactly one of them; a file killed at its 300 s timeout is reported as __parity_run_timeout__');",
    "  t.diagnostic('pass through the tree twice');",
    '});',
    '',
  ].join('\n'));

  const run = spawnSync(process.execPath, [WITH_TEST_SLOTS, '--slot-dir', suiteDir, '--', 'node', '--test', '--test-reporter=tap', fixture], { encoding: 'utf8' });
  assert.equal(run.status, 0, `the synthetic suite must exit 0 (stderr: ${run.stderr})`);
  assert.match(run.stdout, /^# fail in exactly one of them; /m, 'the diagnostic really reaches the TAP stream');
  const result = launcher.classifyAttempt({
    mode: 'development', output: run.stdout, exitCode: run.status, error: null, timedOut: false,
    file: 'synthetic.test.js', rootDir: tmp,
  });
  assert.equal(result.tapAttribution, null, 'the run must not be reported as unattributable');
  assert.equal(result.terminalSummaryComplete, true);
  assert.equal(result.verdict, 'PASS');
});
