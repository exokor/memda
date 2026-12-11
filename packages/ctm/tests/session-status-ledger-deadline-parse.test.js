'use strict';

// The background-task deadline parser keys on the wrapper's SCRIPT NAME (`bounded.js`) and the
// `--deadline-ms N` that follows it, never on the directory segment before it: the OSS export
// renames `bin/` to `tools/`, and an exported build's expired rows must still carry the
// declared lifetime instead of `deadlineMs: null`.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { bgDeadlineMsOf } = require('../lib/session-status-ledger');

test('bgDeadlineMsOf reads the deadline whatever directory precedes bounded.js', () => {
  assert.equal(bgDeadlineMsOf('node tools/bounded.js --deadline-ms 5400000 -- bash bin/nightly.sh --commit'), 5400000);
  assert.equal(bgDeadlineMsOf('node tools/bounded.js --deadline-ms 5400000 -- bash tools/nightly.sh --commit'), 5400000);
  assert.equal(bgDeadlineMsOf('/opt/memda/tools/bounded.js --deadline-ms 600000 -- npm test'), 600000);
  assert.equal(bgDeadlineMsOf("node 'tools/bounded.js' --deadline-ms 1200000 -- node x.js"), 1200000);
});

test('bgDeadlineMsOf ignores a script that merely ends in bounded.js and a label without the flag', () => {
  assert.equal(bgDeadlineMsOf('node mybounded.js --deadline-ms 600000 -- x'), null);
  assert.equal(bgDeadlineMsOf('node tools/bounded.js -- npm test'), null);
  assert.equal(bgDeadlineMsOf(''), null);
});
