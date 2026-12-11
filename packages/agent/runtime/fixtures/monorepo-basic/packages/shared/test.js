'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { validateEmail, validateUrl, formatDate, slugify, truncate } = require('./index');

describe('shared/validators', () => {
  it('validates correct emails', () => {
    assert.equal(validateEmail('user@example.com'), true);
    assert.equal(validateEmail('a.b+tag@example.com'), true);
  });

  it('rejects invalid emails', () => {
    assert.equal(validateEmail('not-an-email'), false);
    assert.equal(validateEmail('@missing.user'), false);
    assert.equal(validateEmail(''), false);
    assert.equal(validateEmail(null), false);
  });

  it('validates correct URLs', () => {
    assert.equal(validateUrl('https://example.com'), true);
    assert.equal(validateUrl('http://localhost:3000/path'), true);
  });

  it('rejects invalid URLs', () => {
    assert.equal(validateUrl('ftp://files.example.com'), false);
    assert.equal(validateUrl('not a url'), false);
    assert.equal(validateUrl(''), false);
  });
});

describe('shared/formatters', () => {
  it('formats dates as YYYY-MM-DD', () => {
    const d = new Date(2026, 0, 5); // Jan 5, 2026
    assert.equal(formatDate(d), '2026-01-05');
  });

  it('throws on invalid date', () => {
    assert.throws(() => formatDate('not a date'), TypeError);
    assert.throws(() => formatDate(new Date('invalid')), TypeError);
  });

  it('slugifies strings', () => {
    assert.equal(slugify('Hello World!'), 'hello-world');
    assert.equal(slugify('  --Lots   of   SPACES-- '), 'lots-of-spaces');
    assert.equal(slugify('already-a-slug'), 'already-a-slug');
  });

  it('truncates long strings', () => {
    assert.equal(truncate('short', 10), 'short');
    assert.equal(truncate('abcdefghijklmnop', 10), 'abcdefg...');
    assert.equal(truncate('exactly 10', 10), 'exactly 10');
    assert.equal(truncate(123), '');
  });
});
