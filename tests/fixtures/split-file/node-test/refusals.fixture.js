// fixture: one file that must be refused for every reason at once.
//   Hook .............. a top-level beforeEach
//   shared-binding .... a module-level `let` written inside a function
//   load-effect ....... fs.mkdtempSync at load time
//   load-effect ....... process.env write at load time
//   load-effect ....... a load-time call to a helper whose closure writes a file
'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

beforeEach(() => {
  assert.ok(true);
});

let seq = 0;
function next() {
  seq += 1;
  return seq;
}

const dir = fs.mkdtempSync('/tmp/split-file-fixture-');
process.env.SPLIT_FILE_FIXTURE = '1';

function writeIt() {
  fs.writeFileSync(`${dir}/written`, 'x');
}
const written = writeIt();

test('reads next', () => {
  assert.equal(typeof next(), 'number');
  assert.equal(typeof written, 'undefined');
});
