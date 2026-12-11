'use strict';

const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { CONTROL } = require('../lib/published-composer-control');

const root = path.join(__dirname, '..');
const runner = path.join(root, 'bin', 'session-runtime-control.js');

test('five-pair runner is hermetic with a cached verified artifact and alternating trial commands', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-control-'));
  const cache = path.join(dir, 'cache');
  const outputs = path.join(dir, 'outputs');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'artifact.json'), JSON.stringify({ ...CONTROL, tarball: 'create-memda-0.9.33.tgz' }));
  const fake = path.join(dir, 'fake-trial.js');
  fs.writeFileSync(fake, [
    "const fs = require('node:fs');",
    "fs.writeFileSync(process.env.CTM_SESSION_RUNTIME_CONTROL_OUTPUT, JSON.stringify({",
    "handler:{p95:0.4,p99:0.5}, acceptance:{p95:20,p99:30,timeouts:0},",
    "presentation:{p95:80,p99:150,max:200,timeouts:0},",
    "warmSwitch:{p95:10,p99:20,blankSamples:0,misses3s:0}, hostLoad:0.2 }));",
  ].join('\n'));
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(fake)}`;
  const result = childProcess.spawnSync(process.execPath, [runner], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CTM_CONTROL_CACHE_DIR: cache,
      CTM_CONTROL_OUTPUT_DIR: outputs,
      CTM_CONTROL_PUBLISHED_COMMAND: command,
      CTM_CONTROL_CANDIDATE_COMMAND: command,
    },
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /SESSION RUNTIME CONTROL: PASS/);
  const run = JSON.parse(fs.readFileSync(path.join(outputs, 'control-run.json'), 'utf8'));
  assert.equal(run.trials.length, 10);
  assert.deepEqual(run.trials.map(row => row.label), ['published', 'candidate', 'published', 'candidate', 'published', 'candidate', 'published', 'candidate', 'published', 'candidate']);
});

test('runtime merging retains unqualified composer and full switch evidence alongside green direct rows', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-sidecar-control-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, 'artifact.json'), JSON.stringify({ ...CONTROL, tarball: 'inert-control.tgz' }));
  const fake = path.join(dir, 'fake-sidecars.js');
  for (const source of ['composer', 'switch', 'composer-without-label', 'switch-without-label']) {
    const outputs = path.join(dir, source);
    const row = { handler: { p95: 0.4, p99: 0.8 }, presentation: { p95: 80, p99: 150, max: 190, timeouts: 0 }, hostLoad: 0.2 };
    const composer = { ...row, provenance: { source: 'composer-fixture' },
      ...(source.startsWith('composer') ? { terminalBufferPresentation: { ...row.presentation, timeouts: 1, completedSamples: 200, historical3sMisses: 1,
        timeoutsSemantics: 'completed-sample-historical-3000ms-misses-report-only',
        historicalDeadlineMs: 3000, deadlineEnforcement: 'UNENFORCED', enforcedTimeouts: null },
        historicalExpectations: { disposition: 'unqualified-historical-budget' } } : {}),
      ...(source === 'composer' ? { performanceQualification: 'UNQUALIFIED' } : {}) };
    const warmSwitch = { ...(source === 'switch' ? { performanceQualification: 'UNQUALIFIED' } : {}),
      ...(source === 'switch-without-label' ? { historicalExpectations: { disposition: 'unqualified-historical-budget' } } : {}),
      warmSwitch: { p95: 10, p99: 20, blankSamples: 0, misses3s: 0 },
      warmSamples: [{ elapsedMs: 10, blank: false }], longTasks: [{ duration: 3 }],
      provenance: { source: 'switch-fixture', observerAvailable: true } };
    fs.writeFileSync(fake, [
      "const fs = require('node:fs');",
      `fs.writeFileSync(process.env.CTM_SESSION_RUNTIME_CONTROL_OUTPUT, ${JSON.stringify(JSON.stringify(row))});`,
      `fs.writeFileSync(process.env.CTM_COMPOSER_TRIAL_OUTPUT, ${JSON.stringify(JSON.stringify(composer))});`,
      `fs.writeFileSync(process.env.CTM_SWITCH_TRIAL_OUTPUT, ${JSON.stringify(JSON.stringify(warmSwitch))});`,
    ].join('\n'));
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(fake)}`;
    const result = childProcess.spawnSync(process.execPath, [runner], { encoding: 'utf8', env: {
      ...process.env, CTM_CONTROL_CACHE_DIR: cache, CTM_CONTROL_OUTPUT_DIR: outputs,
      CTM_CONTROL_PUBLISHED_COMMAND: command, CTM_CONTROL_CANDIDATE_COMMAND: command,
    } });
    assert.equal(result.status, 3, result.stderr + result.stdout);
    assert.match(result.stdout, /SESSION RUNTIME CONTROL: NOT-MEASURED/);
    const run = JSON.parse(fs.readFileSync(path.join(outputs, 'control-run.json'), 'utf8'));
    assert.equal(run.verdict.status, 'NOT-MEASURED');
    for (const trial of run.trials) {
      assert.deepEqual(trial.evidenceSources.switch, warmSwitch);
      assert.deepEqual(trial.evidenceSources.composer, composer);
      assert.deepEqual(trial.evidenceSources.direct, row);
      assert.deepEqual(trial.warmSwitch, warmSwitch.warmSwitch);
    }
  }
});
