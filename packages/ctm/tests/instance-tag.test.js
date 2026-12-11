'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { resolveInstanceTag } = require('../lib/instance-tag');

// An untagged CTM instance must resolve to 'primary' ONLY when
// it actually IS the real primary (isPrimaryInstance()'s canonical-data-dir
// + NODE_TEST_CONTEXT + DEV_CTM_PORT signal) — never as an unconditional
// default. See lib/instance-tag.js and lib/ctm-boot-lifecycle.js.

test('resolveInstanceTag: an explicit tag always wins, regardless of data dir', () => {
  const primaryDataDir = path.join('/home/example-user', '.memda', 'data');
  assert.equal(
    resolveInstanceTag({ env: { HOME: '/home/example-user' }, configDir: primaryDataDir, port: 4567, explicitTag: 'dev-4900' }),
    'dev-4900',
  );
  assert.equal(
    resolveInstanceTag({ env: { HOME: '/home/example-user', CTM_INSTANCE_TAG: 'dev-4900' }, configDir: primaryDataDir, port: 4567 }),
    'dev-4900',
  );
});

test('resolveInstanceTag: canonical primary data dir + no explicit tag -> "primary"', () => {
  const home = '/home/example-user';
  const primaryDataDir = path.join(home, '.memda', 'data');
  assert.equal(
    resolveInstanceTag({ env: { HOME: home }, configDir: primaryDataDir, port: 3456 }),
    'primary',
  );
});

test('resolveInstanceTag: a scratch CTM_DATA_DIR + no explicit tag -> "port-<PORT>", never "primary"', () => {
  const home = '/home/example-user';
  const scratchDataDir = '/tmp/ctm-dev-scratch-1234';
  assert.equal(
    resolveInstanceTag({ env: { HOME: home, CTM_DATA_DIR: scratchDataDir }, configDir: scratchDataDir, port: 4900 }),
    'port-4900',
  );
});

test('resolveInstanceTag: NODE_TEST_CONTEXT set + no explicit tag -> "port-<PORT>" even at the canonical data dir', () => {
  const home = '/home/example-user';
  const primaryDataDir = path.join(home, '.memda', 'data');
  assert.equal(
    resolveInstanceTag({ env: { HOME: home, NODE_TEST_CONTEXT: '1' }, configDir: primaryDataDir, port: 5501 }),
    'port-5501',
  );
});

test('resolveInstanceTag: DEV_CTM_PORT set + no explicit tag -> "port-<PORT>" even at the canonical data dir', () => {
  const home = '/home/example-user';
  const primaryDataDir = path.join(home, '.memda', 'data');
  assert.equal(
    resolveInstanceTag({ env: { HOME: home, DEV_CTM_PORT: '4900' }, configDir: primaryDataDir, port: 4900 }),
    'port-4900',
  );
});
