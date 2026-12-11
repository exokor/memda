// fixture: a test-registering loop and a wrapper function whose body calls test are each ONE cut
// unit — never split internally.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const CASES = ['one', 'two', 'three'];

function rawSourceTest(title, fn) {
  test(title, fn);
}

for (const item of CASES) {
  test(`case ${item}`, () => {
    assert.equal(typeof item, 'string');
  });
}

rawSourceTest('wrapper', () => {
  assert.ok(true);
});

test('tail', () => {
  assert.equal(CASES.length, 3);
});
