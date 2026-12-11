'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { orderedAnsiRows } = require('../lib/terminal-history-rows');

test('archive row parsing preserves each line terminator and the final unterminated row', () => {
  assert.deepEqual(
    orderedAnsiRows('first\r\nsecond\nthird\rfourth'),
    ['first\r\n', 'second\n', 'third\r', 'fourth'],
  );
});

test('archive row parsing does not invent an empty row after a trailing terminator', () => {
  assert.deepEqual(orderedAnsiRows('one\r\ntwo\r\n'), ['one\r\n', 'two\r\n']);
  assert.deepEqual(orderedAnsiRows(''), []);
  assert.deepEqual(orderedAnsiRows(null), []);
});
