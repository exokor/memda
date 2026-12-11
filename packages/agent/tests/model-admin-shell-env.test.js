'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { _test } = require('../http/model-admin');

function unsetEnv(names) {
  const previous = new Map();
  for (const name of names) {
    previous.set(name, process.env[name]);
    delete process.env[name];
  }
  return () => {
    for (const [name, value] of previous.entries()) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

test.afterEach(() => {
  _test.clearShellEnvCache();
  _test.setShellEnvExecFile(null);
});

test('model admin shell env lookup prefers process env without subprocess work', async () => {
  const key = 'CTM_TEST_API_KEY';
  const restore = unsetEnv([key]);
  process.env[key] = 'direct-secret-value';
  let calls = 0;
  _test.setShellEnvExecFile(() => { calls += 1; });
  try {
    const values = await _test._readShellEnvValues([key]);
    assert.equal(values.get(key), 'direct-secret-value');
    assert.equal(calls, 0);
  } finally {
    restore();
  }
});

test('model admin shell env lookup batches supported names into one async shell call', async () => {
  const keys = ['CTM_TEST_BATCH_A', 'CTM_TEST_BATCH_B'];
  const restore = unsetEnv(keys);
  let calls = 0;
  let command = '';
  _test.setShellEnvExecFile((shell, args, options, callback) => {
    calls += 1;
    command = args[1] || '';
    setImmediate(() => callback(null, 'batch-value-a\0batch-value-b\0'));
  });
  try {
    const values = await _test._readShellEnvValues([keys[0], keys[1], keys[0], 'bad-name']);
    assert.equal(values.get(keys[0]), 'batch-value-a');
    assert.equal(values.get(keys[1]), 'batch-value-b');
    assert.equal(calls, 1);
    assert.match(command, /\$CTM_TEST_BATCH_A/);
    assert.match(command, /\$CTM_TEST_BATCH_B/);
    assert.doesNotMatch(command, /bad-name/);
  } finally {
    restore();
  }
});

test('model admin shell env lookup de-duplicates concurrent lookups and reuses cache', async () => {
  const key = 'CTM_TEST_INFLIGHT';
  const restore = unsetEnv([key]);
  let calls = 0;
  _test.setShellEnvExecFile((shell, args, options, callback) => {
    calls += 1;
    setImmediate(() => callback(null, 'inflight-secret\0'));
  });
  try {
    const [first, second] = await Promise.all([
      _test._readShellEnvValues([key]),
      _test._readShellEnvValues([key]),
    ]);
    assert.equal(first.get(key), 'inflight-secret');
    assert.equal(second.get(key), 'inflight-secret');
    assert.equal(calls, 1);

    const cached = await _test._readShellEnvValues([key]);
    assert.equal(cached.get(key), 'inflight-secret');
    assert.equal(calls, 1);
  } finally {
    restore();
  }
});
