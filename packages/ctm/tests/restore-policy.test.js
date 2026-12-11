'use strict';

const assert = require('assert/strict');
const { test } = require('node:test');
const { shouldDeferStartupTaskRestore, classifyStartupTaskRestore } = require('../lib/resume-admission');

test('startup restore defers PTY sessions after the fast-restore budget', () => {
  assert.equal(
    shouldDeferStartupTaskRestore({ type: 'pty' }, 6, 5),
    true,
  );
  assert.equal(
    shouldDeferStartupTaskRestore({ type: 'pty' }, 5, 5),
    false,
  );
});

test('startup restore never defers native Memda sessions', () => {
  assert.equal(
    shouldDeferStartupTaskRestore({ type: 'memda' }, 6, 5),
    false,
  );
  assert.equal(
    shouldDeferStartupTaskRestore({ type: 'memda', cmd: 'memda' }, 500, 5),
    false,
  );
});

// A third classifyStartupTaskRestore outcome: a surviving host adopts.
test('classifyStartupTaskRestore returns "adopt" when the session id has a surviving host, before any other rule', () => {
  const aliveHostIndex = new Map([['sess-1', { record: { hostId: 'sess-1' } }]]);
  // Would otherwise be "defer" (ordinal past fastCount) -- adopt wins.
  assert.equal(
    classifyStartupTaskRestore({ type: 'pty', session_id: 'sess-1' }, 6, 5, aliveHostIndex),
    'adopt',
  );
  // NOTE: this arm intentionally does
  // NOT also assert 'adopt' wins for a `type: 'memda'` task. Native Memda sessions never
  // create a PTY session-host record, so a memda session id can never legitimately appear
  // in `aliveHostIndex` in production -- asserting the classifier's behavior on that
  // combination would pin an untested, unreachable hybrid (a memda-typed session with a
  // ptyProcess) rather than real behavior. The priority-order guarantee this test cares
  // about is fully covered by the reachable 'pty' case above and the eager/defer
  // fall-through case below.
});

test('classifyStartupTaskRestore falls through to eager/defer when the session id has no surviving host', () => {
  const aliveHostIndex = new Map([['other-session', { record: { hostId: 'other-session' } }]]);
  assert.equal(
    classifyStartupTaskRestore({ type: 'pty', session_id: 'sess-1' }, 6, 5, aliveHostIndex),
    'defer',
  );
  assert.equal(
    classifyStartupTaskRestore({ type: 'pty', session_id: 'sess-1' }, 5, 5, aliveHostIndex),
    'eager',
  );
  assert.equal(
    classifyStartupTaskRestore({ type: 'memda', session_id: 'sess-1' }, 500, 5, aliveHostIndex),
    'eager',
  );
});

test('classifyStartupTaskRestore treats a missing/null aliveHostIndex exactly like "no host" -- shouldDeferStartupTaskRestore is a pure delegate', () => {
  assert.equal(classifyStartupTaskRestore({ type: 'pty' }, 6, 5, null), 'defer');
  assert.equal(classifyStartupTaskRestore({ type: 'pty' }, 5, 5, undefined), 'eager');
  assert.equal(classifyStartupTaskRestore({ type: 'memda' }, 6, 5), 'eager');
  // shouldDeferStartupTaskRestore's boolean output must still be byte-identical to before
  // this change for every existing call site (none pass an aliveHostIndex).
  assert.equal(shouldDeferStartupTaskRestore({ type: 'pty' }, 6, 5), true);
  assert.equal(shouldDeferStartupTaskRestore({ type: 'pty' }, 5, 5), false);
  assert.equal(shouldDeferStartupTaskRestore({ type: 'memda' }, 6, 5), false);
});

test('classifyStartupTaskRestore: an interrupted turn resumes eagerly past the fast cap; an alive host still wins', () => {
  const interrupted = { type: 'pty', session_id: 'sess-1', _restoreInterruption: { interrupted: true } };
  assert.equal(classifyStartupTaskRestore(interrupted, 6, 0, null), 'eager');
  assert.equal(classifyStartupTaskRestore({ type: 'pty', session_id: 'sess-1' }, 6, 0, null), 'defer');
  assert.equal(classifyStartupTaskRestore({ ...interrupted, _restoreInterruption: { interrupted: false } }, 6, 0, null), 'defer');
  assert.equal(classifyStartupTaskRestore(interrupted, 6, 0, new Map([['sess-1', { record: {} }]])), 'adopt');
});

test('classifyStartupTaskRestore: interrupted => eager only on the primary instance; non-primary defers', () => {
  const interrupted = { type: 'pty', session_id: 'sess-1', _restoreInterruption: { interrupted: true } };
  assert.equal(classifyStartupTaskRestore(interrupted, 6, 0, null, { primary: true }), 'eager');
  assert.equal(classifyStartupTaskRestore(interrupted, 6, 0, null, { primary: false }), 'defer');
  assert.equal(classifyStartupTaskRestore(interrupted, 6, 0, null), 'eager');
});
