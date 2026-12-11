'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { retargetEntries } = require('../bin/retarget-client-write-exemptions');

test('retargets an absent index occurrence to exactly one extracted module', () => {
  const result = retargetEntries([
    { key: 'public/index.html\tterminal-scan\tread\tline.translateToString(true)', justification: 'reviewed' },
  ], {
    'public/index.html': '',
    'public/js/terminal/runtime-01.js': 'line.translateToString(true)',
  });
  assert.equal(result.changed, 1);
  assert.match(result.entries[0].key, /^public\/js\/terminal\/runtime-01\.js\t/);
});

test('refuses ambiguous moved occurrences', () => {
  assert.throws(() => retargetEntries([
    { key: 'public/index.html\tterminal-scan\tread\tshared text', justification: 'reviewed' },
  ], {
    'public/index.html': '', 'a.js': 'shared text', 'b.js': 'shared text',
  }), /cannot uniquely retarget/);
});
