'use strict';
// fixture: a prototype completion and a bare side-effect require must reach every fragment that
// needs them, although neither declares a name a test could reference.
const { test } = require('node:test');
const assert = require('node:assert/strict');
require('./attach-side-effect.js');

function Fake() { this.rows = 0; }
Fake.prototype.open = function open() { this.opened = true; return this; };
Fake.prototype.grow = function grow(n) { this.rows += n; return this.rows; };

test('first uses the prototype', () => {
  const fake = new Fake().open();
  assert.equal(fake.opened, true);
  assert.equal(fake.grow(2), 2);
});

test('second uses the prototype too', () => {
  assert.equal(new Fake().grow(3), 3);
});

test('third reads the global the bare require installed', () => {
  assert.equal(globalThis.__attachSideEffect, 'installed');
});
