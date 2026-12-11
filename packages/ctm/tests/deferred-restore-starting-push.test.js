'use strict';
// claiming or releasing a deferred placeholder's `_restoreStarting` flag never
// told the heartbeat spine anything changed, so the sidebar could keep showing a stale
// phase for a session that had just been claimed (restore kicked off) or released (restore
// gave up/failed) until some unrelated event happened to mark it dirty. Every claim/release
// write in _startDeferredRestoreSessionNow now funnels through _setDeferredRestoreStarting,
// which pushes _markHeartbeatDirty exactly on a real flip (false->true or true->false) and
// is a no-op on a redundant write of the same value.
// Sliced straight out of server.js (no live server boot) following the pattern in
// tests/standup-generating-over-waiting.test.js lines 16-45.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

function load(name, sandbox) {
  const ctx = Object.assign({ console, process: { env: {} } }, sandbox || {});
  vm.runInNewContext(extractFunctionSource(server, name, { kind: 'function' }).text + `\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

function loadSetter(markHeartbeatDirty) {
  return load('_setDeferredRestoreStarting', { _markHeartbeatDirty: markHeartbeatDirty });
}

test('false -> true (claim) pushes exactly one _markHeartbeatDirty and returns true', () => {
  const calls = [];
  const setter = loadSetter((s) => calls.push(s));
  const session = { id: 'sid', _restoreStarting: false };
  const result = setter(session, true, 'claim');
  assert.strictEqual(result, true);
  assert.strictEqual(session._restoreStarting, true);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0], session);
});

test('true -> false (release) pushes exactly one _markHeartbeatDirty and returns true', () => {
  const calls = [];
  const setter = loadSetter((s) => calls.push(s));
  const session = { id: 'sid', _restoreStarting: true };
  const result = setter(session, false, 'prepare-failed');
  assert.strictEqual(result, true);
  assert.strictEqual(session._restoreStarting, false);
  assert.strictEqual(calls.length, 1);
});

test('a no-op write (same value twice) pushes zero heartbeat dirty and returns false', () => {
  const calls = [];
  const setter = loadSetter((s) => calls.push(s));
  const session = { id: 'sid', _restoreStarting: true };
  const result = setter(session, true, 'claim');
  assert.strictEqual(result, false);
  assert.strictEqual(session._restoreStarting, true);
  assert.strictEqual(calls.length, 0);
});

test('a missing session is a safe no-op', () => {
  const calls = [];
  const setter = loadSetter((s) => calls.push(s));
  const result = setter(null, true, 'claim');
  assert.strictEqual(result, false);
  assert.strictEqual(calls.length, 0);
});

test('the only raw `_restoreStarting = (true|false)` assignments left in server.js are inside the helper itself (not matched -- it assigns `next`) and the boot-loop defer site', () => {
  // Regex over the RAW (unmasked) source text: matches a literal `_restoreStarting = true`
  // or `_restoreStarting = false` assignment. Every claim/release write in
  // _startDeferredRestoreSessionNow now goes through _setDeferredRestoreStarting(...), whose
  // own body writes `session._restoreStarting = next;` -- `next` is neither `true` nor
  // `false` as source text, so the helper's own assignment does not match this regex. The
  // object-literal `_restoreStarting: true` passed into handleCreate uses `:`, not `=`, so it
  // does not match either. That leaves exactly the boot-loop defer-branch initialization
  // (server.js ~56296) matching -- pin the count at 1.
  const matches = server.match(/_restoreStarting = (true|false)/g) || [];
  assert.strictEqual(matches.length, 1, `expected exactly 1 raw _restoreStarting assignment (the boot-loop defer site), found ${matches.length}: ${JSON.stringify(matches)}`);
});
