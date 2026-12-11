'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { diffLines, diffStats } = require('../public/js/prompt-diff.js');

describe('diffLines — LCS line diff', () => {
  it('marks unchanged lines as eq', () => {
    assert.deepStrictEqual(diffLines('a\nb', 'a\nb'), [
      { type: 'eq', text: 'a' }, { type: 'eq', text: 'b' },
    ]);
  });
  it('marks a replaced line as del then add', () => {
    assert.deepStrictEqual(diffLines('a\nb\nc', 'a\nx\nc'), [
      { type: 'eq', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'x' },
      { type: 'eq', text: 'c' },
    ]);
  });
  it('handles pure addition', () => {
    assert.deepStrictEqual(diffLines('', 'a'), [{ type: 'add', text: 'a' }]);
  });
  it('handles pure deletion', () => {
    assert.deepStrictEqual(diffLines('a', ''), [{ type: 'del', text: 'a' }]);
  });
  it('handles an inserted line in the middle', () => {
    assert.deepStrictEqual(diffLines('a\nc', 'a\nb\nc'), [
      { type: 'eq', text: 'a' },
      { type: 'add', text: 'b' },
      { type: 'eq', text: 'c' },
    ]);
  });
});

describe('diffStats', () => {
  it('counts additions and deletions', () => {
    const ops = diffLines('a\nb\nc', 'a\nx\nc');
    assert.deepStrictEqual(diffStats(ops), { added: 1, removed: 1 });
  });
  it('zero for identical', () => {
    assert.deepStrictEqual(diffStats(diffLines('a\nb', 'a\nb')), { added: 0, removed: 0 });
  });
});
