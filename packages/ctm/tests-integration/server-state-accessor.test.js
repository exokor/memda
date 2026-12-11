'use strict';

// Tests for server-state.js's getSession/requireSession accessor. Seeds the real exported `sessions` Map
// directly — this module has no other init step — and cleans up every
// entry it added so other test files sharing this singleton (via Node's
// require cache) are unaffected.

const assert = require('node:assert/strict');
const test = require('node:test');
const { sessions, getSession, requireSession, SessionNotFoundError } = require('../server-state');

function seed(id, value) {
  sessions.set(id, value);
  return () => sessions.delete(id);
}

test('getSession returns exactly what sessions.get returns for a present id', () => {
  const value = { id: 'present-1', label: 'test' };
  const cleanup = seed('present-1', value);
  try {
    assert.equal(getSession('present-1'), sessions.get('present-1'));
    assert.equal(getSession('present-1'), value);
  } finally {
    cleanup();
  }
});

test('getSession returns exactly what sessions.get returns for an absent id (undefined)', () => {
  assert.equal(sessions.has('definitely-absent-xyz'), false);
  assert.equal(getSession('definitely-absent-xyz'), sessions.get('definitely-absent-xyz'));
  assert.equal(getSession('definitely-absent-xyz'), undefined);
});

test('getSession does no normalization: distinct-by-identity ids are not coalesced', () => {
  // Dominant observed call-site pattern is a bare `sessions.get(id)` with no
  // trim/String() coercion inside the accessor itself (any coercion that
  // happens does so at the CALLER, before .get() is invoked) — see
  // server-state.js's normalization comment and the
  // call-site survey. getSession must therefore NOT trim, coerce, or alias ids.
  const cleanupPadded = seed(' padded-id ', { marker: 'padded' });
  const cleanupBare = seed('padded-id', { marker: 'bare' });
  try {
    assert.equal(getSession('padded-id').marker, 'bare');
    assert.equal(getSession(' padded-id ').marker, 'padded');
    assert.notEqual(getSession('padded-id'), getSession(' padded-id '));
  } finally {
    cleanupPadded();
    cleanupBare();
  }
});

test('requireSession returns the session when present', () => {
  const value = { id: 'present-2' };
  const cleanup = seed('present-2', value);
  try {
    assert.equal(requireSession('present-2'), value);
  } finally {
    cleanup();
  }
});

test('requireSession throws SessionNotFoundError with .sessionId and .code when missing', () => {
  assert.equal(sessions.has('missing-abc'), false);
  assert.throws(
    () => requireSession('missing-abc'),
    (error) => {
      assert.ok(error instanceof SessionNotFoundError);
      assert.ok(error instanceof Error);
      assert.equal(error.code, 'SESSION_NOT_FOUND');
      assert.equal(error.sessionId, 'missing-abc');
      return true;
    },
  );
});
