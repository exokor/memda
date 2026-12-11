'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { add, clamp, simpleHash } = require('./utils');

describe('utils', () => {
  it('should add two numbers', () => {
    assert.equal(add(2, 3), 5);
    assert.equal(add(-1, 1), 0);
  });

  it('should clamp values', () => {
    assert.equal(clamp(5, 0, 10), 5);
    assert.equal(clamp(-1, 0, 10), 0);
    assert.equal(clamp(15, 0, 10), 10);
  });
});
