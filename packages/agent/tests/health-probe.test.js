'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { probeSafe } = require('../lib/health-probe');

test('optional health probes preserve values and read live state each time', () => {
  let value = 0;
  const read = () => value;
  assert.equal(probeSafe(read), 0);
  value = false;
  assert.equal(probeSafe(read), false);
  value = { version: 22 };
  assert.equal(probeSafe(read), value);
});

test('an unavailable optional probe degrades to null or its explicit fallback', () => {
  const fail = () => { throw new Error('optional dependency unavailable'); };
  assert.equal(probeSafe(fail), null);
  const fallback = () => null;
  assert.equal(probeSafe(fail, fallback), fallback);
  assert.equal(probeSafe(undefined), null);
});
