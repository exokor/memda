'use strict';

const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const lint = require('../bin/probe-metric-lint');
const { readLogicalSource } = require('../tests/helpers/source-slice');

// After the split server.js is an 82-line loader, so the lint's disk read of
// `<ctm>/server.js` would return only `require('./server/…')` lines and the dead-field scan would
// go blind. The lint takes no source argument, so hand it the reconstructed PRE-SPLIT program
// (`readLogicalSource`) by intercepting the one path it reads; `t.mock.method` restores the
// real readFileSync when the test ends. Every other read (the allowlist, lib/**/*.js) is passed
// through unchanged.
function runOnLogicalServer(t) {
  const serverSource = readLogicalSource('packages/ctm/server.js');
  const serverPath = path.join(__dirname, '..', 'server.js');
  const realReadFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => (String(file) === serverPath
    ? serverSource
    : realReadFileSync.call(fs, file, ...args)));
  return lint.run();
}

test('probe outcome telemetry is not conditional on readiness evidence source', () => {
  const script = path.join(__dirname, '..', 'bin', 'probe-metric-lint.js');
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});

// The dead-field half of the AST lint —
// flags any `_resumeX` identifier read on a telemetry surface (`_logResumeOutcome`'s [resume]
// line, `_resumeWireProgressFields`'s wire projection) with ZERO assignments anywhere in
// server.js or lib/**/*.js. Before the fix (when the ready path defaulted to a real-looking
// constant), the raw scan finds exactly one dead field, `_resumeReadyPath`, emitted with no
// writer and no allowlist justification — the lint reports it and exits non-zero.
//
// After the fix, _resumeReadyPath is STILL genuinely unassigned (that fix chose the smaller,
// honest fix — default to 'unset' — over adding a writer at every genuine ready path; see
// bin/resume-dead-field-allowlist.json), so the detector must keep finding it in the RAW scan
// (proving the detector did not go blind) while the gate itself passes via the justified
// allowlist entry.
test('dead-field scan finds _resumeReadyPath on today\'s code (detector still works after the fix)', (t) => {
  const { dead } = runOnLogicalServer(t);
  const fields = dead.all.map((v) => v.field);
  assert.ok(fields.includes('_resumeReadyPath'), `expected _resumeReadyPath in raw dead-field scan, got: ${fields.join(', ')}`);
});

test('the gate passes overall because the only raw violation is allowlisted with a reason', (t) => {
  const { dead } = runOnLogicalServer(t);
  assert.deepEqual(dead.unallowed, [], 'every raw dead-field violation must be allowlisted with a justification, or fixed');
  assert.ok(dead.allowlist._resumeReadyPath, 'the allowlist entry for _resumeReadyPath must exist and carry a reason');
});
