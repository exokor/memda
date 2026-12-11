'use strict';

// Session-row fixtures for the session-list serialization tests — moved here VERBATIM from
// tests/broadcast-serialize.test.js (the same offset-in-place rule the freeze work uses): the row
// shape is shared by the byte-identity, elision and delta tests, so it lives with the fixtures.
// makeSession is byte-for-byte what the source test defined, native escapes included.
function makeSession(i) {
  return {
    id: `sess-${i}`,
    title: `Session ${i} — 日本語 emoji 🚀 "quoted" and \\backslash\\`,
    metadata: {
      nested: { deeply: { array: [1, 2, 3, null, false, i % 2 === 0], note: 'tab\there\nnewline' } },
      tags: [`tag-${i}`, 'unicode-é-ü-中文'],
    },
    restoreDeferred: i % 3 === 0,
  };
}

module.exports = { makeSession };
