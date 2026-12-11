'use strict';

// Stale-client enforcement: pure comparison
// and idle-reload-gating logic used by index.html's _evaluateMinClientBuildEnforcement /
// _maybeForceMinClientBuildReload. See public/js/min-client-build.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { isClientBuildStale, shouldForceIdleReload } = require('../public/js/min-client-build');

test('isClientBuildStale: enforcement inactive when minClientBuild is empty', () => {
  assert.equal(isClientBuildStale('abc123', ''), false);
  assert.equal(isClientBuildStale('abc123', null), false);
  assert.equal(isClientBuildStale('abc123', undefined), false);
});

test('isClientBuildStale: not stale before the client has its own baseline', () => {
  assert.equal(isClientBuildStale('', 'def456'), false);
  assert.equal(isClientBuildStale(null, 'def456'), false);
});

test('isClientBuildStale: same build id -> not stale', () => {
  assert.equal(isClientBuildStale('abc123', 'abc123'), false);
});

test('isClientBuildStale: different build id -> stale (build ids are content hashes, not ordered)', () => {
  assert.equal(isClientBuildStale('abc123-old', 'def456-new'), true);
  // A lexicographically "larger" string is still stale if it differs -- there is no ordering.
  assert.equal(isClientBuildStale('zzz999', 'aaa111'), true);
});

test('isClientBuildStale tolerates incidental whitespace', () => {
  assert.equal(isClientBuildStale(' abc123 ', 'abc123'), false);
});

test('shouldForceIdleReload: requires idle >= minIdleMs', () => {
  assert.equal(shouldForceIdleReload({ idleMs: 59999, minIdleMs: 60000 }), false);
  assert.equal(shouldForceIdleReload({ idleMs: 60000, minIdleMs: 60000 }), true);
  assert.equal(shouldForceIdleReload({ idleMs: 120000, minIdleMs: 60000 }), true);
});

test('shouldForceIdleReload: never reloads with an active upload, regardless of idle time', () => {
  assert.equal(shouldForceIdleReload({ idleMs: 999999, minIdleMs: 60000, uploadsActive: 1 }), false);
});

test('shouldForceIdleReload: never reloads when the caller flags an unsafe UI state', () => {
  assert.equal(shouldForceIdleReload({ idleMs: 999999, minIdleMs: 60000, unsafe: true }), false);
});

test('shouldForceIdleReload: tolerates missing input without throwing', () => {
  // With no minIdleMs supplied (0), "idle >= 0" is trivially true -- callers always pass a
  // real minIdleMs (e.g. 60000); this only proves the function degrades safely rather than
  // throwing on missing input.
  assert.equal(shouldForceIdleReload(), true);
  assert.equal(shouldForceIdleReload({}), true);
  assert.equal(shouldForceIdleReload({ minIdleMs: 60000 }), false);
});
