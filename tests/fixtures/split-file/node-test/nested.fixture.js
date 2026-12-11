// fixture: ONE describe whose body is longer than the target but classifies clean, so the nested
// cut re-wraps each group in `describe('t', () => {` and duplicates the body's own preamble.

'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

describe('t', () => {
  const double = (value) => value * 2;

  test('one', () => {
    const value = double(1);
    assert.equal(value, 2);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('two', () => {
    const value = double(2);
    assert.equal(value, 4);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('three', () => {
    const value = double(3);
    assert.equal(value, 6);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('four', () => {
    const value = double(4);
    assert.equal(value, 8);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('five', () => {
    const value = double(5);
    assert.equal(value, 10);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('six', () => {
    const value = double(6);
    assert.equal(value, 12);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('seven', () => {
    const value = double(7);
    assert.equal(value, 14);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('eight', () => {
    const value = double(8);
    assert.equal(value, 16);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('nine', () => {
    const value = double(9);
    assert.equal(value, 18);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('ten', () => {
    const value = double(10);
    assert.equal(value, 20);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });
});
