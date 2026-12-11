'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveServerRoot } = require('../tests/rendering/helpers/dev-server');

const {
  CONTROL,
  comparePresentationLatency,
  compareHandlerLatency,
  canonicalizeTrial,
  evaluateControlRun,
  validateControlIdentity,
  validatePublishedMetadata,
  evaluateTrialSets,
} = require('../lib/published-composer-control');
const { validateArtifactLayout } = require('../bin/published-composer-control-artifact');

test('published metadata verification requires npm name, version, git head, and dist integrity', () => {
  assert.deepEqual(validatePublishedMetadata({
    name: CONTROL.package,
    version: CONTROL.version,
    gitHead: CONTROL.gitHead,
    dist: { integrity: CONTROL.integrity },
  }), { valid: true, reasons: [], identity: CONTROL });
  const bad = validatePublishedMetadata({
    name: CONTROL.package,
    version: CONTROL.version,
    gitHead: CONTROL.gitHead,
    dist: { integrity: 'sha512-repacked' },
  });
  assert.equal(bad.valid, false);
  assert.match(bad.reasons.join('\n'), /integrity/);
});

test('published artifact layout is a runnable top-level template, not an arbitrary extracted folder', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'published-layout-'));
  fs.mkdirSync(path.join(dir, 'packages', 'ctm', 'public'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'memda', version: CONTROL.version }));
  fs.writeFileSync(path.join(dir, 'packages', 'ctm', 'server.js'), "'use strict';\n");
  fs.writeFileSync(path.join(dir, 'packages', 'ctm', 'public', 'index.html'), '<!doctype html>');
  assert.deepEqual(validateArtifactLayout(dir), { valid: true, reasons: [] });
  fs.rmSync(path.join(dir, 'packages', 'ctm', 'public', 'index.html'));
  const bad = validateArtifactLayout(dir);
  assert.equal(bad.valid, false);
  assert.match(bad.reasons.join('\n'), /public\/index\.html/);
});

test('npm extraction selects package/template as the runnable artifact root', () => {
  const runner = fs.readFileSync(path.join(__dirname, '..', 'bin', 'compare-published-composer.js'), 'utf8');
  assert.match(runner, /path\.join\(extracted, 'package', 'template'\)/);
  assert.match(runner, /path\.join\(CTM_ROOT, 'node_modules'\)/,
    'artifact lab must use the CTM dependency tree that contains node-pty');
});

test('render harness keeps fixtures in this checkout while selecting only the launched server root', () => {
  const artifact = '/private/tmp/published-template';
  assert.deepEqual(resolveServerRoot(artifact), {
    root: artifact,
    entry: path.join(artifact, 'packages', 'ctm', 'server.js'),
  });
});

test('composer trial can wait for published readiness when it has no orchestration marker', () => {
  const helpers = fs.readFileSync(path.join(__dirname, '..', 'tests', 'rendering', 'helpers', 'terminal-helpers.js'), 'utf8');
  assert.match(helpers, /_serverReadyOrchestrated\s*!==\s*false/);
});

test('control acceptance canonicalizes each version to the terminal-buffer presentation fields', () => {
  assert.deepEqual(canonicalizeTrial({
    hostLoad: 0.2,
    endToEndPresentation: { p95: 40, p99: 80, max: 90, timeouts: 0 },
    handler: { p95: 999, p99: 0 },
    acceptance: { timeouts: 999 },
  }), {
    hostLoad: 0.2,
    handler: { p95: 999, p99: 0 },
    presentation: { p95: 40, p99: 80, max: 90, timeouts: 0 },
  });
});

test('composer control scenario emits only terminal-buffer presentation as its acceptance metric', () => {
  const scenario = fs.readFileSync(path.join(__dirname, '..', 'tests', 'rendering', 'scenarios', 'composer-control-trial.spec.js'), 'utf8');
  assert.match(scenario, /terminalBufferPresentation/);
  assert.doesNotMatch(scenario, /\/api\/diagnostics\/perf-summary/);
});

test('published composer control is pinned to the immutable npm artifact', () => {
  assert.deepEqual(CONTROL, {
    package: 'create-memda',
    version: '0.9.33',
    gitHead: 'bcda7adbbb983d086f28ea7df7cdbf7b2f082529',
    integrity: 'sha512-GzM/5szpAXPykq56ANEzNTKY534SEiRkvoCkFo9RLCoLpYX6V0Oj3xyCNDWHu1ciojlxUp0GQdFQgtgBJbQ0Pg==',
  });
  assert.equal(Object.isFrozen(CONTROL), true);
});

test('control identity must exactly match the recorded immutable artifact', () => {
  assert.deepEqual(validateControlIdentity({
    package: CONTROL.package,
    version: CONTROL.version,
    gitHead: CONTROL.gitHead,
    integrity: CONTROL.integrity,
  }), { valid: true, reasons: [] });
  const changed = validateControlIdentity({ ...CONTROL, integrity: 'sha512-not-the-published-artifact' });
  assert.equal(changed.valid, false);
  assert.match(changed.reasons.join('\n'), /integrity/);
});

test('candidate input handler is absolute-budgeted and paired against published p95', () => {
  const verdict = compareHandlerLatency(
    { p95: 0.4, p99: 0.8 },
    { p95: 0.7, p99: 1.5 },
  );
  assert.equal(verdict.pass, false);
  assert.match(verdict.reasons.join('\n'), /p95 delta 0\.300ms exceeds 0\.250ms/);
});

test('presentation verdict rejects tail misses even when median is fast', () => {
  const verdict = comparePresentationLatency({
    p50: 42,
    p95: 94,
    p99: 180,
    max: 3100,
    timeouts: 1,
  });
  assert.equal(verdict.pass, false);
  assert.deepEqual(verdict.reasons, [
    'presentation max 3100.000ms exceeds 3000.000ms',
    'presentation deadline misses 1 exceeds 0',
  ]);
});

test('trial-set verdict requires five paired quiet-host trials', () => {
  const published = Array.from({ length: 5 }, () => ({
    dispatch: { p95: 0.4, p99: 0.8 },
    presentation: { p50: 40, p95: 80, p99: 150, max: 190, timeouts: 0 },
    hostLoad: 0.2,
  }));
  const current = Array.from({ length: 5 }, () => ({
    dispatch: { p95: 0.5, p99: 0.9 },
    presentation: { p50: 42, p95: 82, p99: 155, max: 195, timeouts: 0 },
    hostLoad: 0.2,
  }));
  assert.equal(evaluateTrialSets({ published, current }).pass, true);
  assert.match(
    evaluateTrialSets({ published: published.slice(1), current }).reasons[0],
    /requires exactly 5 published and 5 current trials/,
  );
});

test('trial-set verdict rejects noisy host samples instead of certifying them', () => {
  const trial = {
    dispatch: { p95: 0.4, p99: 0.8 },
    presentation: { p50: 40, p95: 80, p99: 150, max: 190, timeouts: 0 },
  };
  const published = [0.1, 0.8, 0.1, 0.9, 0.1].map(hostLoad => ({ ...trial, hostLoad }));
  const current = [0.1, 0.9, 0.1, 0.8, 0.1].map(hostLoad => ({ ...trial, hostLoad }));
  const verdict = evaluateTrialSets({ published, current });
  assert.equal(verdict.pass, false);
  assert.match(verdict.reasons.join('\n'), /host load CV/);
  assert.equal(verdict.status, 'NOT-MEASURED');
});

test('missing, NaN, or negative metrics fail before host-noise classification', () => {
  const valid = {
    dispatch: { p95: 0.4, p99: 0.8 },
    presentation: { p95: 80, p99: 150, max: 190, timeouts: 0 },
    hostLoad: 0.9,
  };
  const published = Array.from({ length: 5 }, () => ({ ...valid }));
  const current = Array.from({ length: 5 }, () => ({ ...valid }));
  delete current[0].presentation;
  current[1] = { ...current[1], presentation: { ...current[1].presentation, p99: Number.NaN } };
  current[2] = { ...current[2], presentation: { ...current[2].presentation, p95: -1 } };
  const verdict = evaluateTrialSets({ published, current });
  assert.equal(verdict.status, 'FAIL');
  assert.match(verdict.reasons.join('\n'), /presentation\.p95|presentation\.p99/);
});

test('a quiet ten-trial control run requires alternating published/current labels and can PASS', () => {
  const row = (label, index) => ({
    label,
    trialIndex: index,
    dispatch: { p95: label === 'published' ? 0.4 : 0.5, p99: 0.8 },
    presentation: { p95: 80, p99: 150, max: 190, timeouts: 0 },
    hostLoad: 0.2,
  });
  const alternating = Array.from({ length: 10 }, (_, index) => row(index % 2 ? 'candidate' : 'published', index));
  assert.equal(evaluateControlRun({ control: CONTROL, trials: alternating }).status, 'PASS');
  const reordered = alternating.slice();
  [reordered[0], reordered[1]] = [reordered[1], reordered[0]];
  const verdict = evaluateControlRun({ control: CONTROL, trials: reordered });
  assert.equal(verdict.status, 'FAIL');
  assert.match(verdict.reasons.join('\n'), /alternate/);
});

function fastTrial(label, trialIndex) {
  return { label, trialIndex, hostLoad: 0.2,
    dispatch: { p95: 0.4, p99: 0.8 },
    presentation: { p95: 80, p99: 150, max: 190, timeouts: 0 } };
}

test('canonicalization retains qualification and source provenance instead of blessing fast numbers', () => {
  const source = { ...fastTrial('candidate', 1), performanceQualification: 'UNQUALIFIED',
    historicalExpectations: { disposition: 'unqualified-historical-budget', presentationTimeoutMs: 3000 },
    provenance: { source: 'captured-provider-stream' },
    evidenceSources: { switch: { performanceQualification: 'UNQUALIFIED', warmSamples: [{ elapsedMs: 12 }] } } };
  const canonical = canonicalizeTrial(source);
  assert.equal(canonical.performanceQualification, 'UNQUALIFIED');
  assert.deepEqual(canonical.historicalExpectations, source.historicalExpectations);
  assert.deepEqual(canonical.provenance, source.provenance);
  assert.deepEqual(canonical.evidenceSources, source.evidenceSources);
});

test('explicitly unqualified published or candidate rows prevent trial-set and alternating-run PASS', () => {
  for (const label of ['published', 'candidate']) {
    const trials = Array.from({ length: 10 }, (_, index) => fastTrial(index % 2 ? 'candidate' : 'published', index));
    trials.find(row => row.label === label).performanceQualification = 'UNQUALIFIED';
    const sets = { published: trials.filter(row => row.label === 'published'), current: trials.filter(row => row.label === 'candidate') };
    for (const verdict of [evaluateTrialSets(sets), evaluateControlRun({ control: CONTROL, trials })]) {
      assert.equal(verdict.status, 'NOT-MEASURED', `${label} evidence is not qualified by numeric budgets`);
      assert.equal(verdict.pass, false);
      assert.match(verdict.reasons.join('\n'), /UNQUALIFIED/);
    }
  }
});

test('an unqualified contributing sidecar cannot be overridden by a green direct row', () => {
  for (const source of ['direct', 'composer', 'switch']) {
    const trials = Array.from({ length: 10 }, (_, index) => fastTrial(index % 2 ? 'candidate' : 'published', index));
    trials[1].evidenceSources = { [source]: { performanceQualification: 'UNQUALIFIED', provenance: { source } } };
    const verdict = evaluateControlRun({ control: CONTROL, trials });
    assert.equal(verdict.status, 'NOT-MEASURED');
    assert.match(verdict.reasons.join('\n'), new RegExp(source));
  }
});

test('unsupported qualification markers fail closed and never introduce a qualified-policy bypass', () => {
  for (const marker of ['QUALIFIED', 'unknown', null, false, { status: 'QUALIFIED' }]) {
    const trials = Array.from({ length: 10 }, (_, index) => fastTrial(index % 2 ? 'candidate' : 'published', index));
    trials[1].performanceQualification = marker;
    const verdict = evaluateControlRun({ control: CONTROL, trials });
    assert.equal(verdict.status, 'NOT-MEASURED');
    assert.equal(verdict.pass, false);
    assert.match(verdict.reasons.join('\n'), /unsupported.*qualification/i);
  }
});

test('unqualified evidence retains identity, inventory and alternation FAIL priority', () => {
  const trials = Array.from({ length: 10 }, (_, index) => ({
    ...fastTrial(index % 2 ? 'candidate' : 'published', index), performanceQualification: 'UNQUALIFIED' }));
  assert.equal(evaluateControlRun({ control: { ...CONTROL, integrity: 'wrong' }, trials }).status, 'FAIL');
  assert.equal(evaluateControlRun({ control: CONTROL, trials: trials.slice(1) }).status, 'FAIL');
  assert.equal(evaluateControlRun({ control: CONTROL, trials: [...trials].reverse() }).status, 'FAIL');
  trials[1] = { label: 'candidate', trialIndex: 1 };
  assert.equal(evaluateControlRun({ control: CONTROL, trials }).status, 'FAIL', 'a padded missing measurement row is not a trial');
});

for (const field of ['hostLoad', 'p95', 'timeouts']) {
  test(`unavailable ${field} cannot turn into zero or a passing comparison`, () => {
    for (const value of [null, undefined, false, true, '', '   ', {}, []]) {
      const trials = Array.from({ length: 10 }, (_, index) => fastTrial(index % 2 ? 'candidate' : 'published', index));
      for (const row of trials) {
        if (field === 'hostLoad') row.hostLoad = value;
        else row.presentation[field] = value;
      }
      assert.equal(evaluateControlRun({ control: CONTROL, trials }).status, 'FAIL', `${field}=${String(value)} is unavailable`);
      trials[1].performanceQualification = 'UNQUALIFIED';
      assert.equal(evaluateControlRun({ control: CONTROL, trials }).status, 'NOT-MEASURED');
      const canonical = canonicalizeTrial(trials[1]);
      assert.equal(Number.isNaN(field === 'hostLoad' ? canonical.hostLoad : canonical.presentation[field]), true);
    }
  });
}

test('legitimate legacy numeric strings remain compatible', () => {
  const numericStrings = Array.from({ length: 10 }, (_, index) => ({
    ...fastTrial(index % 2 ? 'candidate' : 'published', index), hostLoad: '0.2',
    dispatch: { p95: '0.4', p99: '0.8' }, presentation: { p95: '80', p99: '150', max: '190', timeouts: '0' } }));
  assert.equal(evaluateControlRun({ control: CONTROL, trials: numericStrings }).status, 'PASS');
});

test('removing a producer qualification label cannot bless explicitly report-only evidence', () => {
  const composer = { ...fastTrial('candidate', 1),
    terminalBufferPresentation: { p95: 80, p99: 150, max: 190, timeouts: 0,
      completedSamples: 200, historical3sMisses: 0, historicalDeadlineMs: 3000,
      timeoutsSemantics: 'completed-sample-historical-3000ms-misses-report-only',
      deadlineEnforcement: 'UNENFORCED', enforcedTimeouts: null },
    historicalExpectations: { disposition: 'unqualified-historical-budget' } };
  const trials = Array.from({ length: 10 }, (_, index) => fastTrial(index % 2 ? 'candidate' : 'published', index));
  trials[1] = composer;
  assert.equal(evaluateControlRun({ control: CONTROL, trials }).status, 'NOT-MEASURED');
  delete composer.historicalExpectations;
  assert.equal(evaluateControlRun({ control: CONTROL, trials }).status, 'NOT-MEASURED', 'UNENFORCED remains explicit');
  trials[1] = { ...fastTrial('candidate', 1), evidenceSources: { switch: {
    warmSwitch: { p95: 10, p99: 20, blankSamples: 0, misses3s: 0 },
    warmSamples: [{ elapsedMs: 10, blank: false }],
    historicalExpectations: { disposition: 'unqualified-historical-budget' },
  } } };
  assert.equal(evaluateControlRun({ control: CONTROL, trials }).status, 'NOT-MEASURED');
});
