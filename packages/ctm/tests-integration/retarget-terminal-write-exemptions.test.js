'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { retargetEntries } = require('../bin/retarget-terminal-write-exemptions');

test('retargets a stale file owner to one exact active terminal-write site', () => {
  const suffix = "writeIt\tterminal-write-tracked(s, payload, 'source')";
  const result = retargetEntries([
    { key: `public/index.html\t${suffix}`, site: 'public/index.html:9', justification: 'reviewed' },
  ], [{
    key: `public/js/terminal/runtime-01.js\t${suffix}`,
    rel: 'public/js/terminal/runtime-01.js', line: 4,
  }]);
  assert.equal(result.changed, 1);
  assert.equal(result.entries[0].site, 'public/js/terminal/runtime-01.js:4');
});

test('refuses ambiguous retarget candidates', () => {
  const suffix = "writeIt\tterminal-write-tracked(s, payload, 'source')";
  assert.throws(() => retargetEntries([
    { key: `public/index.html\t${suffix}` },
  ], [
    { key: `a.js\t${suffix}`, rel: 'a.js', line: 1 },
    { key: `b.js\t${suffix}`, rel: 'b.js', line: 1 },
  ]), /cannot uniquely retarget/);
});
