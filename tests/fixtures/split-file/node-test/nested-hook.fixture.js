// variant: the same over-target describe, but its BODY carries a beforeEach. The nested cut
// classifies the body, so this file must be refused instead of split.

'use strict';

const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

describe('t', () => {
  beforeEach(() => {
    assert.ok(true);
  });

  test('one', () => {
    const value = 1 * 2;
    assert.equal(value, 2);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('two', () => {
    const value = 2 * 2;
    assert.equal(value, 4);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('three', () => {
    const value = 3 * 2;
    assert.equal(value, 6);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('four', () => {
    const value = 4 * 2;
    assert.equal(value, 8);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });

  test('five', () => {
    const value = 5 * 2;
    assert.equal(value, 10);
    assert.equal(typeof value, 'number');
    assert.ok(value > 0);
  });
});
