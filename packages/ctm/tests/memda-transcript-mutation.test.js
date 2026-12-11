'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');

const {
  acquireTranscriptMutation,
  releaseTranscriptMutation,
  transcriptMutationOwner,
  withTranscriptMutation,
} = require('../lib/memda-transcript-mutation');
const { defaultSessionsDir } = require('../lib/memda-transcript');
const { defaultSessionsDir: sharedDefaultSessionsDir } = require('@memda/shared/memda-sessions-dir');
const { defaultSessionsDir: memdaDefaultSessionsDir } = require('@memda/agent/coding/workspace-replay');

test('one session transcript mutation excludes sends and canonical mutations', async () => {
  const session = {};
  const send = acquireTranscriptMutation(session, 'send');
  assert.ok(send);
  assert.equal(transcriptMutationOwner(session), 'send');
  assert.equal(acquireTranscriptMutation(session, 'canonical-delete'), null);
  assert.equal(releaseTranscriptMutation(session, {}), false);
  assert.equal(releaseTranscriptMutation(session, send), true);

  const order = [];
  await withTranscriptMutation(session, 'canonical-delete', async () => {
    order.push('inside');
    assert.equal(transcriptMutationOwner(session), 'canonical-delete');
    assert.equal(acquireTranscriptMutation(session, 'send'), null);
  });
  order.push('released');
  assert.deepEqual(order, ['inside', 'released']);
  assert.equal(transcriptMutationOwner(session), '');
});

test('lease is released when a transcript mutation fails', async () => {
  const session = {};
  await assert.rejects(
    withTranscriptMutation(session, 'canonical-delete', async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.ok(acquireTranscriptMutation(session, 'send'));
});

// A test context (CTM_NETWORK_GUARD_CONTEXT ending in
// `-tests`/`-e2e`) that reaches defaultSessionsDir() without MEMDA_SESSIONS_DIR set must not
// write real session_meta transcripts into the user's live ~/.memda/sessions -- this guard turns
// that leak into a loud failure instead of a silent write.

test('defaultSessionsDir throws MEMDA_SESSIONS_DIR_REQUIRED_IN_TESTS in a test context with no override', () => {
  assert.throws(
    () => defaultSessionsDir({ CTM_NETWORK_GUARD_CONTEXT: 'ctm-tests' }),
    (err) => err && err.code === 'MEMDA_SESSIONS_DIR_REQUIRED_IN_TESTS',
  );
});

test('defaultSessionsDir returns the explicit override even in a test context', () => {
  assert.equal(
    defaultSessionsDir({ CTM_NETWORK_GUARD_CONTEXT: 'ctm-tests', MEMDA_SESSIONS_DIR: '/x' }),
    '/x',
  );
});

test('defaultSessionsDir falls back to ~/.memda/sessions with no guard context', () => {
  assert.equal(
    defaultSessionsDir({}),
    path.join(os.homedir(), '.memda', 'sessions'),
  );
});

// packages/ctm/lib/memda-transcript.js and
// packages/agent/coding/workspace-replay.js each re-export the SAME function from packages/shared/memda-sessions-dir
// -- not their own copies -- so there is exactly one resolver implementation.
test('CTM and Memda both re-export the identical shared defaultSessionsDir function', () => {
  assert.equal(defaultSessionsDir, sharedDefaultSessionsDir);
  assert.equal(memdaDefaultSessionsDir, sharedDefaultSessionsDir);
});
