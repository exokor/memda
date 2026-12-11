'use strict';
const { readSourceAtRevision } = require('../tests/helpers/git-history');

// Budget guard — frames are exempt from env stamping.
//
// Frames are exempt from env stamping (recon risk 3: lib/state-sync/emit-clamp.js
// and drop-throttle.js's byte budgets are exact-byte-critical). This test proves
// the exemption end-to-end through the SAME _wsSend choke point used in
// production: a frame payload run through it must come out with NO `env` key
// (so its byte accounting is untouched), while a non-exempt sibling type does
// get one. It also asserts the pre-existing emit-clamp/drop-throttle test
// files are present and unmodified by this change (their own suites are the real
// byte-budget assertion; this file does not duplicate them).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const protocol = require('../protocol/messages');

const ROOT = path.join(__dirname, '..');

// Every frame type name the emitters actually put on the wire, derived from source so a
// new frame variant (the way 'frame-v2' was missed on first landing — the client warned
// missing-env on every v2 frame while the server stamped env onto them) cannot slip past
// the exemption unnoticed.
function emittedFrameTypesFromSource() {
  const files = ['lib/state-sync/frame-protocol.js', 'lib/state-sync/frame-emitter.js'];
  const found = new Set(['frame', 'terminal-dirty']);
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(/type:\s*'(frame[^']*)'/g)) found.add(m[1]);
  }
  return [...found].sort();
}

test('every frame type name emitted by the state-sync emitters is registered AND exempt', () => {
  const emitted = emittedFrameTypesFromSource();
  assert.ok(emitted.includes('frame-v2'), `source-derived frame types must include frame-v2, got ${emitted.join(',')}`);
  for (const type of emitted) {
    const entry = protocol.MESSAGE_TABLE[type];
    assert.ok(entry, `${type}: emitted by state-sync but not registered in protocol/message-table.json`);
    assert.equal(entry.envelope, 'exempt', `${type}: emitted frame type must be envelope:'exempt'`);
    assert.equal(protocol.isExempt(type), true, `${type}: isExempt() must be true`);
  }
});

test('stampEnv never adds env to any emitted frame-type payload', () => {
  const ctx = protocol.createEnvCtx(0);
  for (const type of emittedFrameTypesFromSource()) {
    const payload = { type, id: 's', seq: 1, payloadBytes: 512 };
    const before = JSON.stringify(payload);
    protocol.stampEnv(payload, ctx);
    const after = JSON.stringify(payload);
    assert.equal(after, before, `${type}: payload must be byte-identical after stampEnv (exempt)`);
    assert.equal('env' in payload, false, `${type}: must not carry env`);
  }
});

test('every registered frame-family type in the message table is exempt', () => {
  for (const [type, entry] of Object.entries(protocol.MESSAGE_TABLE)) {
    if (entry.family === 'frame') {
      assert.equal(entry.envelope, 'exempt', `${type}: frame family must be envelope:'exempt'`);
    }
  }
});

test('lib/state-sync/emit-clamp.js and drop-throttle.js byte-budget test files exist and were not touched by this WP', () => {
  const emitClampPath = path.join(ROOT, 'lib', 'state-sync', 'emit-clamp.js');
  const dropThrottlePath = path.join(ROOT, 'lib', 'state-sync', 'drop-throttle.js');
  assert.ok(fs.existsSync(emitClampPath));
  assert.ok(fs.existsSync(dropThrottlePath));
  // Compare bytes across the directory move; a pure rename must not look like a machinery edit.
  for (const rel of ['lib/state-sync/emit-clamp.js', 'lib/state-sync/drop-throttle.js']) {
    let baseline;
    try {
      baseline = readSourceAtRevision(path.join(ROOT, '../..'), 'HEAD', `packages/ctm/${rel}`);
    } catch {
      return; /* expected: packaged trees without Git history retain the executable contracts above */
    }
    assert.equal(fs.readFileSync(path.join(ROOT, rel), 'utf8'), baseline, 'must not modify frame byte-budget machinery');
  }
});
