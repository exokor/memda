'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { parseArgs, runCli } = require('../lib/managed-browser-profile-migration-cli');

test('managed browser migration CLI exposes status, dry-run, and explicit retry modes', () => {
  assert.deepEqual(parseArgs(['--status', '--data-dir', '/tmp/ctm-data']), {
    command: 'status', dataDir: '/tmp/ctm-data', json: false,
  });
  assert.deepEqual(parseArgs(['--dry-run', '--json']), { command: 'dry-run', dataDir: '', json: true });
  assert.deepEqual(parseArgs(['--retry']), { command: 'retry', dataDir: '', json: false });
  assert.throws(() => parseArgs(['--status', '--retry']), /choose exactly one/);
  assert.throws(() => parseArgs(['--unknown']), /unknown option/);
});

test('CLI does not mutate for status or dry-run and retries only when requested', async () => {
  const calls = [];
  const migration = {
    async status() { calls.push(['status']); return { version: 2, profiles: [] }; },
    async run(input) { calls.push(['run', input]); return { version: 2, profiles: [] }; },
  };
  const output = [];
  await runCli(['--status'], { migration, stdout: { write: (value) => output.push(value) } });
  await runCli(['--dry-run'], { migration, stdout: { write: (value) => output.push(value) } });
  await runCli(['--retry'], { migration, stdout: { write: (value) => output.push(value) } });
  assert.deepEqual(calls, [['status'], ['run', { dryRun: true, retry: false }], ['run', { dryRun: false, retry: true }]]);
  assert.match(output.join(''), /Managed browser profile format v2/);
});
