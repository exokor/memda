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

test('runner without isolated trial commands is NOT-MEASURED and does not create its output directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-control-not-measured-'));
  const output = path.join(dir, 'must-not-exist');
  const result = childProcess.spawnSync(process.execPath, [runner], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CTM_CONTROL_OUTPUT_DIR: output,
      CTM_CONTROL_PUBLISHED_COMMAND: '',
      CTM_CONTROL_CANDIDATE_COMMAND: '',
    },
  });
  assert.equal(result.status, 3, result.stderr + result.stdout);
  assert.match(result.stdout, /SESSION RUNTIME CONTROL: NOT-MEASURED/);
  assert.equal(fs.existsSync(output), false);
});

test('actual runtime CLI returns NOT-MEASURED for explicitly unqualified direct trial rows', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-runtime-unqualified-direct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = path.join(dir, 'cache');
  const output = path.join(dir, 'outputs');
  fs.mkdirSync(cache);
  fs.writeFileSync(path.join(cache, 'artifact.json'), JSON.stringify({ ...CONTROL, tarball: 'inert-control.tgz' }));
  const fake = path.join(dir, 'fake-trial.js');
  fs.writeFileSync(fake, [
    "const fs = require('node:fs');",
    "fs.writeFileSync(process.env.CTM_SESSION_RUNTIME_CONTROL_OUTPUT, JSON.stringify({",
    "performanceQualification:'UNQUALIFIED', provenance:{source:'inert-direct-fixture'},",
    "handler:{p95:0.4,p99:0.8}, presentation:{p95:80,p99:150,max:190,timeouts:0},hostLoad:0.2}));",
  ].join('\n'));
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(fake)}`;
  const result = childProcess.spawnSync(process.execPath, [runner], { encoding: 'utf8', env: {
    ...process.env, CTM_CONTROL_CACHE_DIR: cache, CTM_CONTROL_OUTPUT_DIR: output,
    CTM_CONTROL_PUBLISHED_COMMAND: command, CTM_CONTROL_CANDIDATE_COMMAND: command,
  } });
  assert.equal(result.status, 3, result.stderr + result.stdout);
  assert.match(result.stdout, /SESSION RUNTIME CONTROL: NOT-MEASURED/);
  const run = JSON.parse(fs.readFileSync(path.join(output, 'control-run.json'), 'utf8'));
  assert.equal(run.verdict.status, 'NOT-MEASURED');
  assert.equal(run.trials.length, 10);
  assert.equal(run.trials.every(row => row.performanceQualification === 'UNQUALIFIED'), true);
  assert.equal(run.trials.every(row => row.provenance.source === 'inert-direct-fixture'), true);
});
