'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const runner = require('../scripts/perf-smoke-dev');
const packageJson = require('../package.json');

test('fresh perf runner defaults to a production snapshot and preserves smoke arguments', () => {
  assert.deepEqual(runner.parseArgs([
    '--idle-ms', '0',
    '--storm-ms', '25',
    '--concurrency', '2',
  ]), {
    mode: 'refresh',
    port: null,
    bootTimeoutMs: 7_200_000,
    smokeArgs: ['--idle-ms', '0', '--storm-ms', '25', '--concurrency', '2'],
  });
});

test('fresh perf runner rejects primary ports and mutually exclusive modes', () => {
  assert.throws(() => runner.parseArgs(['--port', '3456']), /refuses primary port 3456/);
  assert.throws(() => runner.parseArgs(['--fresh', '--refresh']), /only one boot mode/);
});

test('npm perf-smoke owns a dev boot while perf-smoke:target remains available', () => {
  assert.equal(packageJson.scripts['perf-smoke'], 'node scripts/perf-smoke-dev.js');
  assert.equal(packageJson.scripts['perf-smoke:target'], 'node scripts/perf-smoke.js');
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'perf-smoke-dev.js'), 'utf8');
  assert.match(source, /binScript\('dev\.sh', __dirname/); // the repo's bin dir by probe (bin/ or tools/), packages/shared/repo-root.js
  assert.match(source, /CTM_TEST_DIAGNOSTICS: '1'/);
  assert.match(source, /CTM_MANAGED_BY_LAUNCHD: '0'/);
  assert.match(source, /CTM_DB_CENSUS: '1'/);
  assert.match(source, /finally\s*{/);
  assert.match(source, /stopLauncher/);
});
