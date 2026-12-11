'use strict';

// The unhandled-rejection fatal-exit boundary an unguarded async path can cross:
// recordRuntimeTransition used to return `result.then(observe)` with no rejection handler, so a
// rejected runtime-event-buffer write became an unhandled rejection -> _fatalShutdown(1). These
// behavioural guards fail if the helper ever reverts to a bare `.then`.

const test = require('node:test');
const assert = require('node:assert/strict');

const { recordRuntimeTransition } = require('../lib/runtime-causal-boundary');
const { recordRuntimeInputAccepted } = require('../lib/runtime-input-recorder');
const { createRuntimeEventBuffer } = require('../lib/runtime-event-buffer');
const { flushOwnerMutationRollup } = require('../lib/owner-mutation-disposition');
const { runWithRequestContext } = require('@memda/shared/request-context');
const { causalTraceDiagnostics, resetCausalTraceForTests } = require('@memda/shared/causal-trace');

// The pattern (see tests/agent-session-kernel.test.js): the observed rejections below are
// recorded in lib/owner-mutation-disposition.js's module-scoped rollup, whose 1000 ms unref'd
// timer emits one `[db-owner] N failures ...` line. In a unit bundle that line could flush while
// another file has `process.stderr.write` patched. This file produced the failures, so it drains
// them before the next bundle member runs.
test.after(() => {
  flushOwnerMutationRollup();
});

// Two macrotask turns: enough for node to emit 'unhandledRejection' for a rejected promise that
// was discarded on the previous turn.
function twoMacrotaskTurns() {
  return new Promise((resolve) => {
    setImmediate(() => setImmediate(resolve));
  });
}

// Install the process-level spy only for the duration of one test, and always remove
// it so a failure elsewhere in the file cannot be masked by a stale listener.
function installRejectionSpy() {
  const events = [];
  const listener = (reason) => events.push(reason);
  process.on('unhandledRejection', listener);
  return {
    events,
    uninstall() {
      process.off('unhandledRejection', listener);
    },
  };
}

test('a rejected transition whose result is discarded produces 0 unhandledRejection events', async () => {
  const spy = installRejectionSpy();
  try {
    const error = Object.assign(new Error('runtime event buffer is closed'), {
      code: 'CTM_RUNTIME_EVENT_BUFFER_CLOSED',
    });
    recordRuntimeTransition(Promise.reject(error), 'input-accepted');
    await twoMacrotaskTurns();
    assert.deepEqual(spy.events, [], 'the discarded derived promise must not surface as unhandledRejection');
  } finally {
    spy.uninstall();
  }
});

test('an awaiting caller still rejects with the original error and code', async () => {
  const error = Object.assign(new Error('runtime event buffer overflowed'), {
    code: 'CTM_RUNTIME_EVENT_BUFFER_OVERFLOW',
  });
  const observed = recordRuntimeTransition(Promise.reject(error), 'input-accepted');
  await assert.rejects(observed, (received) => {
    assert.equal(received, error, 'the original error object is preserved');
    assert.equal(received.code, 'CTM_RUNTIME_EVENT_BUFFER_OVERFLOW');
    return true;
  });
});

test('a resolved transition records the boundary once and resolves to the same value', async () => {
  resetCausalTraceForTests();
  const payload = { ok: true, eventId: 'stored-user-input' };
  const result = await runWithRequestContext({ traceId: 'wp1-trace', boundary: 'test' }, () => (
    recordRuntimeTransition(Promise.resolve(payload), 'input-accepted')
  ));
  assert.equal(result, payload, 'resolves to the same object, not a copy');
  const rows = causalTraceDiagnostics('wp1-trace').rows
    .filter((row) => row.event === 'ctm.runtime.transition');
  assert.equal(rows.length, 1, 'exactly one causal boundary row');
  assert.equal(rows[0].reason, 'input-accepted');
});

test('a non-promise input is returned synchronously', () => {
  const value = runWithRequestContext({ traceId: 'wp1-sync', boundary: 'test' }, () => (
    recordRuntimeTransition(42, 'sync')
  ));
  assert.equal(value, 42);
  assert.equal(typeof value, 'number', 'not wrapped into a promise');
});

test('closed real buffer -> recordRuntimeInputAccepted -> recordRuntimeTransition, discarded', async () => {
  const buffer = createRuntimeEventBuffer({ flushBatch: async () => [] });
  // close({ flush: false }) rejects the buffered write path -- the exact buffered-write shape.
  await buffer.close({ flush: false });

  const db = {
    upsertRuntimeInputEnvelope: async (payload) => ({ ...payload, stored: true }),
    appendRuntimeEvent: (payload) => buffer.enqueue(payload),
  };

  const spy = installRejectionSpy();
  try {
    const derived = recordRuntimeTransition(
      recordRuntimeInputAccepted(db, { inputId: 'in-1', ctmSessionId: 's-1', text: 'hi' }),
      'input-accepted',
    );
    assert.ok(derived && typeof derived.then === 'function', 'the recorder still returns the derived promise');
    // Intentionally discarded, exactly like server/parts/14-record-runtime.js callers.
    await twoMacrotaskTurns();
    assert.deepEqual(spy.events, [], 'the whole accepted-input chain must not surface as unhandledRejection');
  } finally {
    spy.uninstall();
  }
});
