'use strict';

// Covers lib/env-flags.js (a thin
// re-export of the shared tools/lib-env-flags-core.js — see
// packages/agent/tests/env-flags.test.js for the near-identical sibling).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createEnvFlags, boolFlag, intFlag, strFlag, registerFlag, listFlags } = require('../lib/env-flags');

async function withEnv(key, value, fn) {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

test('boolFlag: truthy tokens', async () => {
  for (const token of ['1', 'true', 'yes', 'on', 'TRUE', 'On', ' yes ']) {
    await withEnv('CTM_TEST_BOOL_TRUTHY', token, () => {
      assert.equal(boolFlag('CTM_TEST_BOOL_TRUTHY', false), true, `token=${JSON.stringify(token)}`);
    });
  }
});

test('boolFlag: falsy tokens', async () => {
  for (const token of ['0', 'false', 'no', 'off', 'FALSE', 'Off', ' no ']) {
    await withEnv('CTM_TEST_BOOL_FALSY', token, () => {
      assert.equal(boolFlag('CTM_TEST_BOOL_FALSY', true), false, `token=${JSON.stringify(token)}`);
    });
  }
});

test('boolFlag: unset returns default', async () => {
  await withEnv('CTM_TEST_BOOL_UNSET', undefined, () => {
    assert.equal(boolFlag('CTM_TEST_BOOL_UNSET', true), true);
    assert.equal(boolFlag('CTM_TEST_BOOL_UNSET', false), false);
    assert.equal(boolFlag('CTM_TEST_BOOL_UNSET'), false);
  });
});

test('boolFlag: empty string returns default', async () => {
  await withEnv('CTM_TEST_BOOL_EMPTY', '', () => {
    assert.equal(boolFlag('CTM_TEST_BOOL_EMPTY', true), true);
  });
});

test('boolFlag: unrecognized token falls back to default and warns once per flag name', async () => {
  await withEnv('CTM_TEST_BOOL_GARBAGE', 'maybe', () => {
    const warnings = [];
    const flags = createEnvFlags({ env: process.env, warn: (msg) => warnings.push(msg) });
    assert.equal(flags.boolFlag('CTM_TEST_BOOL_GARBAGE', true), true);
    assert.equal(flags.boolFlag('CTM_TEST_BOOL_GARBAGE', true), true);
    assert.equal(flags.boolFlag('CTM_TEST_BOOL_GARBAGE', true), true);
    assert.equal(warnings.length, 1, 'warns exactly once per (flag,value) pair');
    assert.match(warnings[0], /CTM_TEST_BOOL_GARBAGE/);
  });
});

test('boolFlag: registered default is used when no explicit def is passed', async () => {
  const flags = createEnvFlags({ env: {} });
  flags.registerFlag('CTM_TEST_REGISTERED_DEFAULT', { kind: 'bool', default: true, desc: 'x' });
  assert.equal(flags.boolFlag('CTM_TEST_REGISTERED_DEFAULT'), true);
});

test('intFlag: parses finite numbers, falls back on non-finite or unset', async () => {
  await withEnv('CTM_TEST_INT', '42', () => {
    assert.equal(intFlag('CTM_TEST_INT', 0), 42);
  });
  await withEnv('CTM_TEST_INT', 'not-a-number', () => {
    assert.equal(intFlag('CTM_TEST_INT', 7), 7);
  });
  await withEnv('CTM_TEST_INT', undefined, () => {
    assert.equal(intFlag('CTM_TEST_INT', 9), 9);
  });
  await withEnv('CTM_TEST_INT', '3.5', () => {
    assert.equal(intFlag('CTM_TEST_INT', 0), 3.5);
  });
});

test('strFlag: returns raw string or default', async () => {
  await withEnv('CTM_TEST_STR', 'postgres', () => {
    assert.equal(strFlag('CTM_TEST_STR', 'sqlite'), 'postgres');
  });
  await withEnv('CTM_TEST_STR', undefined, () => {
    assert.equal(strFlag('CTM_TEST_STR', 'sqlite'), 'sqlite');
  });
  await withEnv('CTM_TEST_STR', '', () => {
    assert.equal(strFlag('CTM_TEST_STR', 'sqlite'), 'sqlite');
  });
});

test('registerFlag: identical re-register is a no-op', () => {
  const flags = createEnvFlags({ env: {} });
  const spec = { kind: 'bool', default: true, desc: 'd', expires: null };
  flags.registerFlag('CTM_TEST_IDENTICAL', spec);
  assert.doesNotThrow(() => flags.registerFlag('CTM_TEST_IDENTICAL', spec));
});

test('registerFlag: conflicting re-register throws', () => {
  const flags = createEnvFlags({ env: {} });
  flags.registerFlag('CTM_TEST_CONFLICT', { kind: 'bool', default: true, desc: 'd' });
  assert.throws(() => flags.registerFlag('CTM_TEST_CONFLICT', { kind: 'bool', default: false, desc: 'd' }));
  assert.throws(() => flags.registerFlag('CTM_TEST_CONFLICT', { kind: 'string', default: true, desc: 'd' }));
  assert.throws(() => flags.registerFlag('CTM_TEST_CONFLICT', { kind: 'bool', default: true, desc: 'other' }));
});

test('listFlags: shape and current-value/isSet reflect live env', () => {
  const flags = createEnvFlags({ env: { CTM_TEST_LIST_SET: '1' } });
  flags.registerFlag('CTM_TEST_LIST_SET', { kind: 'bool', default: false, desc: 'set one', expires: '2026-01-01' });
  flags.registerFlag('CTM_TEST_LIST_UNSET', { kind: 'int', default: 5, desc: 'unset one' });
  const rows = flags.listFlags();
  const byName = Object.fromEntries(rows.map(r => [r.name, r]));

  assert.equal(byName.CTM_TEST_LIST_SET.isSet, true);
  assert.equal(byName.CTM_TEST_LIST_SET.currentValue, true);
  assert.equal(byName.CTM_TEST_LIST_SET.kind, 'bool');
  assert.equal(byName.CTM_TEST_LIST_SET.expires, '2026-01-01');
  assert.equal(byName.CTM_TEST_LIST_UNSET.isSet, false);
  assert.equal(byName.CTM_TEST_LIST_UNSET.currentValue, 5);
  assert.equal(byName.CTM_TEST_LIST_UNSET.default, 5);
});

test('reading an unregistered flag name works via the supplied def', () => {
  const flags = createEnvFlags({ env: { CTM_TEST_UNREGISTERED: '1' } });
  assert.equal(flags.boolFlag('CTM_TEST_UNREGISTERED', false), true);
  assert.deepEqual(flags.listFlags(), []);
});

test('registerFlag records a best-effort owner file', () => {
  const flags = createEnvFlags({ env: {} });
  flags.registerFlag('CTM_TEST_OWNER', { kind: 'bool', default: true, desc: 'd' });
  const row = flags.listFlags().find(f => f.name === 'CTM_TEST_OWNER');
  assert.equal(typeof row.owner, 'string');
  assert.match(row.owner, /env-flags\.test\.js$/);
});

test('module-level exports registerFlag/boolFlag/intFlag/strFlag/listFlags', () => {
  assert.equal(typeof registerFlag, 'function');
  assert.equal(typeof boolFlag, 'function');
  assert.equal(typeof intFlag, 'function');
  assert.equal(typeof strFlag, 'function');
  assert.equal(typeof listFlags, 'function');
});
