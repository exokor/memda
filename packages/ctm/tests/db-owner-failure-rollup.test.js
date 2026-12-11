'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFailureRollup } = require('../lib/db-owner-failure-rollup');

test('10,000 rejections in one drain collapse to <=5 log lines with counts summing to 10,000', () => {
  const lines = [];
  const rollup = createFailureRollup({
    windowMs: 1000,
    prefix: '[db-owner]',
    emit: (line) => lines.push(line),
    registerExitFlush: false,
  });

  const ops = ['runDbMutation', 'flushSessionDiagnostics'];
  for (let i = 0; i < 10000; i += 1) {
    rollup.record(ops[i % ops.length], 'CTM_DB_OWNER_REQUEST_EXPIRED');
  }
  rollup.flush();

  assert.ok(lines.length >= 1 && lines.length <= 5, `expected 1-5 lines, got ${lines.length}`);

  // Parse every "key:count" token out of every emitted line and sum by prefix.
  const totals = { total: 0, op: new Map(), code: new Map() };
  for (const line of lines) {
    const totalMatch = /(\d+) failures in \d+ms/.exec(line);
    assert.ok(totalMatch, `line missing total: ${line}`);
    totals.total += Number(totalMatch[1]);
    for (const match of line.matchAll(/\b(op|code)=([^\s:]+):(\d+)/g)) {
      const [, kind, key, count] = match;
      const bucket = totals[kind];
      bucket.set(key, (bucket.get(key) || 0) + Number(count));
    }
  }

  assert.equal(totals.total, 10000);
  const opSum = [...totals.op.values()].reduce((a, b) => a + b, 0);
  const codeSum = [...totals.code.values()].reduce((a, b) => a + b, 0);
  assert.equal(opSum, 10000);
  assert.equal(codeSum, 10000);
  assert.equal(totals.op.get('runDbMutation'), 5000);
  assert.equal(totals.op.get('flushSessionDiagnostics'), 5000);
  assert.equal(totals.code.get('CTM_DB_OWNER_REQUEST_EXPIRED'), 10000);
});

test('record() is a no-op on counters until flush(); flush() resets the window', () => {
  const lines = [];
  const rollup = createFailureRollup({ emit: (line) => lines.push(line), registerExitFlush: false });
  rollup.record('opA', 'codeA');
  rollup.record('opA', 'codeB');
  assert.equal(lines.length, 0, 'no line before flush');
  rollup.flush();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[db-owner\] 2 failures in \d+ms — op=opA:2 code=codeA:1 code=codeB:1$/);
  // A second flush with nothing pending must not emit an empty line.
  rollup.flush();
  assert.equal(lines.length, 1);
});

test('CTM_DB_OWNER_FAILURE_ROLLUP=0 falls back to one line per failure (true kill switch)', () => {
  const original = process.env.CTM_DB_OWNER_FAILURE_ROLLUP;
  process.env.CTM_DB_OWNER_FAILURE_ROLLUP = '0';
  try {
    const lines = [];
    const rollup = createFailureRollup({ emit: (line) => lines.push(line), registerExitFlush: false });
    rollup.record('opA', 'codeA');
    rollup.record('opA', 'codeA');
    rollup.record('opB', 'codeB');
    assert.equal(lines.length, 3);
    rollup.flush();
    // flush() must not double-emit anything once disabled (nothing was buffered).
    assert.equal(lines.length, 3);
  } finally {
    if (original === undefined) delete process.env.CTM_DB_OWNER_FAILURE_ROLLUP;
    else process.env.CTM_DB_OWNER_FAILURE_ROLLUP = original;
  }
});

test('a throwing emit() does not throw out of record() or flush()', () => {
  const rollup = createFailureRollup({
    emit: () => { throw new Error('logger exploded'); },
    registerExitFlush: false,
  });
  assert.doesNotThrow(() => {
    rollup.record('opA', 'codeA');
    rollup.flush();
  });
});

/* ------------------------------------------------------------------------------------------------
 * folded here from tests/db-owner-finish-request-code.test.js
 * a DB-owner request that fails must reject with an Error that still NAMES the failure — the other
 * half of the rollup this file drives.
 * ---------------------------------------------------------------------------------------------- */
// A DB-owner
// request that fails must reject with an Error that still NAMES the failure.
//
// THE BUG. The primary sent ZERO population frames during a coordinator switch's
// copy phase and no refusal was recorded anywhere; the only trace was, once per 15 s sweep,
//   `[db-owner] 1 failures in 1000ms — op=hubRoleStoreMutate:1 code=Cannot set property code of  which
//   has only a getter:1`
// The old coercion was `const err = error instanceof Error ? error : new Error(...)` followed by
// `if (error.code) err.code = error.code;`. A `DOMException` — what `Worker.postMessage` throws on a
// DataCloneError — IS `instanceof Error`, so `err === error`, and its `code` is a GETTER-ONLY accessor
// on the prototype: the assignment throws inside `_finishRequest`, `pending.reject(err)` never ran, the
// request rejected with a TypeError about the assignment, and the real code/message/stack were gone
// before any rollup, log or route could name them.
//
// WHAT IS DRIVEN HERE. `_finishRequest` through the same fake-worker seam
// tests/db-owner-requests-per-minute.test.js uses (`start()` is replaced, so NO worker thread is
// spawned and nothing touches a real SQLite file).

const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');

function makeClient(opts = {}) {
  // dbPath is required by the constructor but no worker starts until .start() (which is replaced below).
  return createDbOwnerWorkerClient({
    dbPath: '/tmp/ctm-finish-request-code-unit.db',
    logger: { warn() {}, log() {}, error() {} },
    ...opts,
  });
}

// The message surface close() needs (lib/db-owner-close-evidence.js raceWorkerClose: on/off plus a
// {type:'close'} postMessage answered with {type:'closed'}), plus the capture that reads back the
// requestId the worker reply must carry.
function makeFakeWorker(sent) {
  const listeners = new Set();
  return {
    postMessage(message) {
      sent.push(message);
      if (message?.type === 'close') {
        for (const listener of [...listeners]) listener({ type: 'closed' });
      }
    },
    on(event, listener) { if (event === 'message') listeners.add(listener); },
    off(event, listener) { if (event === 'message') listeners.delete(listener); },
  };
}

/**
 * ONE request, settled by handing `error` to the client's reply path — exactly the call an inbound
 * worker message makes. Returns the rejection so a caller can inspect it (and never throws itself).
 */
async function rejectWith(error) {
  const client = makeClient();
  const sent = [];
  client.start = async () => {
    client._worker = makeFakeWorker(sent);
    client._ready = true;
    return client;
  };
  const pending = client.request('runDbMutation', { action: 'hubRoleStoreMutate', args: ['populationSet', {}] });
  const settled = pending.then(() => null, (rejection) => rejection);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent.length, 1, 'the request reached the worker seam');
  client._finishRequest(sent[0].requestId, error);
  const rejection = await settled;
  await client.close();
  return rejection;
}

test('an Error whose `code` is a prototype getter rejects with a NEW Error that keeps the code', async () => {
  class CodeGetterError extends Error {
    get code() { return 'X_CODE'; }
  }
  const original = new CodeGetterError('the real refusal');

  const rejection = await rejectWith(original);

  assert.ok(rejection instanceof Error, 'still an Error');
  assert.notEqual(rejection, original, 'never the host Error itself — nothing is written onto it');
  assert.ok(!(rejection instanceof CodeGetterError), 'the rejection is a NEW Error; the host object is untouched');
  assert.equal(rejection.code, 'X_CODE', 'the refusal code survives');
  assert.equal(rejection.message, 'the real refusal');
  assert.equal(rejection.cause, original, 'the original Error is kept as the cause');
  assert.equal(rejection.name, original.name, 'the name is carried over');
  assert.equal(rejection.originalStack, original.stack, 'the original stack is copied, not lost');
});

test('a DOMException (what postMessage throws) is reported, not replaced by a TypeError', async () => {
  // The exact object `Worker.postMessage` throws on a DataCloneError. The OLD coercion, reproduced
  // verbatim, is what destroyed the refusal — proven here so this test fails if the fix is reverted.
  const legacy = (error) => {
    const err = error instanceof Error ? error : new Error(String(error.message || error));
    if (error.code) err.code = error.code;
    return err;
  };
  const original = new DOMException('the value could not be cloned', 'DataCloneError');
  assert.throws(() => legacy(original), TypeError, 'the old `err.code = error.code` really did throw');

  const rejection = await rejectWith(original);

  assert.equal(rejection.code, 'DataCloneError', 'the DOMException NAME is the code when `code` is not a string');
  assert.equal(rejection.name, 'DataCloneError');
  assert.equal(rejection.message, 'the value could not be cloned');
  assert.equal(rejection.cause, original);
  assert.equal(rejection.originalStack, original.stack);
  assert.ok(!/only a getter/.test(String(rejection.message)), 'the TypeError no longer stands in for the refusal');
  assert.equal(original.code, 25, 'the host DOMException is untouched — its own accessor still answers');
});

test('a plain Error with a data `code` still rejects as ITSELF (today\'s behaviour)', async () => {
  const original = new Error('write failed');
  original.code = 'SQLITE_BUSY';

  const rejection = await rejectWith(original);

  assert.equal(rejection, original, 'a writable code keeps the Error identity');
  assert.equal(rejection.code, 'SQLITE_BUSY');
});

test('a frozen Error (a non-writable data `code`) is wrapped too, never written onto', async () => {
  const original = Object.freeze(Object.assign(new Error('frozen refusal'), { code: 'FROZEN_CODE', name: 'FrozenError' }));

  const rejection = await rejectWith(original);

  assert.notEqual(rejection, original);
  assert.equal(rejection.code, 'FROZEN_CODE');
  assert.equal(rejection.name, 'FrozenError');
  assert.equal(rejection.cause, original);
  assert.equal(original.code, 'FROZEN_CODE', 'the frozen object still holds its own value');
});

test('a non-Error reply object (the worker\'s serialized error) is still wrapped as before', async () => {
  const rejection = await rejectWith({ code: 'SQLITE_ERROR', message: 'nope' });

  assert.ok(rejection instanceof Error);
  assert.equal(rejection.code, 'SQLITE_ERROR');
  assert.equal(rejection.message, 'nope');
});

// Not driven here — recorded by reading the code only.
//
// The rollup label (`hubRoleStoreMutate:<op>`) is built inside `onDetachedError`, configured by
// server/parts/06-run-ctm.js, which composes a RUNNING CTM (db-owner client, failure rollup, control
// snapshot, boot sequence); it cannot be required without a server, so no unit test can reach it.
// Reading the call chain shows the label cannot name the store op YET, either:
//
//   db-owner-client.js#invokeOwnerMutation(name, args)          <- args are in scope here
//     -> reportDetachedError(error, name)                       <- line ~67: args are DROPPED here
//       -> onDetachedError(error, action)                       <- server/parts/06-run-ctm.js
//
// 06-run-ctm.js now reads a THIRD argument (`args`) and labels a `hubRoleStoreMutate` failure
// `hubRoleStoreMutate:<args[0]>`; that argument arrives only once root `db-owner-client.js` (not owned
// by this task, explicitly out of scope) forwards it. Until then `args` is `undefined` and the label
// is the action name it has always been. The one-line-class change needed is reported with this work.
