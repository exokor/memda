'use strict';
// Unit tests for tools/phase-quarantine.js's PURE decision -- the ONE place the gate runners agree on
// what a PHASE-level quarantine entry means.
//
// The new case this file pins is the STEP form: a TEST phase's exit status cannot name what
// failed, so tools/test-gate.sh prints one `phase-step-failed: <phase>=<step>` marker and passes
// `--cmd <step> --step`. Only then may a per-command entry excuse a test phase, and the whole-phase
// `(phase)` sentinel stays refused for a test phase. RELEASE and expiry still
// apply. The runner-side integration proof lives in tests-integration/test-gate-early-verdict.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const quarantine = require('../tools/phase-quarantine.js');

// The canonical six-field entry shape, spelled once. `overrides` picks the phase/step under test.
function entry(overrides = {}) {
  return {
    file: 'phase:test-substrate',
    test: 'test-inputs-lint',
    evidence: 'verify tip deadbeef, gate log test-substrate',
    owner: 'land-verifier',
    created: '2026-11-20',
    expires: '2099-01-01',
    ...overrides,
  };
}

const data = (...entries) => ({ entries, expired: [] });
const decide = (overrides) => quarantine.decidePhaseQuarantine({
  data: data(entry()),
  phase: 'test-substrate',
  exitCode: 1,
  lintPhase: false,
  release: false,
  ...overrides,
});

// (step form): the caller proved a single named step failed (`--step`) and the entry names exactly
// that step -> honoured, with a step evidence line. This is the ONLY way a test phase is excused.
test('a per-step entry is honoured for a test phase when the caller proves that step (--step)', () => {
  const decision = decide({ cmd: 'test-inputs-lint', step: true });
  assert.equal(decision.honoured, true);
  assert.deepEqual(decision.lines, [
    '[test-gate] QUARANTINED phase=test-substrate step=test-inputs-lint exit=1 (verify tip deadbeef, gate log test-substrate)',
  ]);
  assert.equal(decision.entry.test, 'test-inputs-lint');
});

// Without the caller's --step assertion, the very same entry excuses nothing: a bare `--cmd` NEVER
// relaxes the rule, so a caller that forgets the flag keeps today's refusal.
test('a per-step entry is refused for a test phase when --step is not set', () => {
  const decision = decide({ cmd: 'test-inputs-lint' });
  assert.equal(decision.honoured, false);
  assert.deepEqual(decision.lines, ['[test-gate] quarantine entry ignored for test phase test-substrate']);
});

// A `(phase)` sentinel is never honoured for a test phase -- even with --step set.
test('a (phase) sentinel is refused for a test phase', () => {
  const decision = quarantine.decidePhaseQuarantine({
    data: data(entry({ test: '(phase)' })),
    phase: 'test-substrate', exitCode: 1, lintPhase: false, release: false, cmd: 'test-inputs-lint', step: true,
  });
  assert.equal(decision.honoured, false);
  assert.deepEqual(decision.lines, ['[test-gate] quarantine entry ignored for test phase test-substrate']);
});

// The no-marker case: the caller passes neither --cmd nor --step (a test-tier red), so nothing is
// looked up and the phase keeps its real verdict with no line at all.
test('a test phase with no step assertion and no entry produces no lines and no honour', () => {
  const decision = decide({});
  assert.equal(decision.honoured, false);
  assert.deepEqual(decision.lines, []);
});

// A marker naming a DIFFERENT step finds no entry for that command, so the phase is not excused.
test('a step entry does not excuse a different failing step', () => {
  const decision = decide({ cmd: 'gate-width-lint', step: true });
  assert.equal(decision.honoured, false);
  assert.deepEqual(decision.lines, []);
});

// A LINT phase keeps the whole-phase contract: its `(phase)` sentinel is honoured.
test('a lint phase is still excused by its (phase) sentinel', () => {
  const decision = quarantine.decidePhaseQuarantine({
    data: data(entry({ file: 'phase:ctm-lint', test: '(phase)' })),
    phase: 'ctm-lint', exitCode: 1, lintPhase: true, release: false,
  });
  assert.equal(decision.honoured, true);
  assert.deepEqual(decision.lines, ['[test-gate] QUARANTINED phase=ctm-lint exit=1 (verify tip deadbeef, gate log test-substrate)']);
});

// Release mode refuses a step entry exactly as it refuses every phase entry.
test('release mode refuses a per-step entry', () => {
  const decision = decide({ cmd: 'test-inputs-lint', step: true, release: true });
  assert.equal(decision.honoured, false);
  assert.deepEqual(decision.lines, []);
});

// An entry past its `expires` never excuses, and its lapse is printed -- the step form included.
test('an expired per-step entry is printed and not honoured', () => {
  const decision = quarantine.decidePhaseQuarantine({
    data: { entries: [], expired: [{ file: 'phase:test-substrate', test: 'test-inputs-lint', expires: '2020-01-01' }] },
    phase: 'test-substrate', exitCode: 1, lintPhase: false, release: false, cmd: 'test-inputs-lint', step: true,
  });
  assert.equal(decision.honoured, false);
  assert.equal(decision.lines.length, 1);
  assert.match(decision.lines[0], /^\[quarantine\] EXPIRED phase:test-substrate :: test-inputs-lint /);
});

// parseArgs: `--step` is a boolean flag, independent of `--cmd`; a `-lint` name forces lintPhase.
test('parseArgs reads --cmd/--step and forces --lint-phase for a -lint name', () => {
  assert.deepEqual(
    quarantine.parseArgs(['--ledger', '/l.json', '--phase', 'test-substrate', '--exit', '1', '--cmd', 'test-inputs-lint', '--step']),
    { ledger: '/l.json', phase: 'test-substrate', exitCode: 1, lintPhase: false, cmd: 'test-inputs-lint', step: true },
  );
  const lint = quarantine.parseArgs(['--ledger', '/l.json', '--phase', 'ctm-lint', '--exit', '1']);
  assert.equal(lint.lintPhase, true);
  assert.equal(lint.step, false);
});

// evaluatePhaseQuarantine: the file-loading wrapper honours a step entry written on disk, the same
// bytes tools/test-gate.sh's call site hands it.
test('evaluatePhaseQuarantine honours a per-step entry loaded from a ledger file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase-quarantine-'));
  try {
    const ledger = path.join(dir, 'quarantine.json');
    fs.writeFileSync(ledger, JSON.stringify({ entries: [entry()] }));
    const decision = quarantine.evaluatePhaseQuarantine({
      ledger, phase: 'test-substrate', exitCode: 1, lintPhase: false, release: false, cmd: 'test-inputs-lint', step: true,
    });
    assert.equal(decision.honoured, true);
    assert.deepEqual(decision.lines, [
      '[test-gate] QUARANTINED phase=test-substrate step=test-inputs-lint exit=1 (verify tip deadbeef, gate log test-substrate)',
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
