'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { SqliteBackend, buildOverrides } = require('@memda/shared/storage');

test('sqlite mode installs no routed overrides when the fast path is enabled', async () => {
  let calls = 0;
  const dbModule = {
    getSetting(key) {
      calls += 1;
      return `value:${key}`;
    },
  };
  const backend = new SqliteBackend(dbModule);
  const overrides = buildOverrides(backend, {
    ops: ['getSetting'],
    allow: '*',
    passthrough: true,
  });

  assert.deepStrictEqual(overrides, {});
  assert.equal(calls, 0, 'constructing the fast path must not touch SQLite');
});

test('sqlite mode kill switch restores routed passthrough behavior', async () => {
  const dbModule = { getSetting: (key) => `value:${key}` };
  const backend = new SqliteBackend(dbModule);
  const overrides = buildOverrides(backend, {
    ops: ['getSetting'],
    allow: '*',
    passthrough: false,
  });

  assert.deepStrictEqual(Object.keys(overrides), ['getSetting']);
  assert.equal(await overrides.getSetting('theme'), 'value:theme');
});
