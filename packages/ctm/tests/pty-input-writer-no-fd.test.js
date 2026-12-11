'use strict';
// @test-inputs: ../workers/session-host-process.js ../workers/session-host-pool-process.js

// On Windows a ConPTY has no master fd, so the
// fs.writeSync sink lib/pty-input-writer.js was built around cannot be constructed and input is
// dropped -- every session stays parked. Two things are covered here, both win32-specific and both
// driven without a real pty:
//   1. the writer derives its sink by CAPABILITY: a numeric pty.fd keeps the direct-write sink
//      (tests/pty-input-writer.test.js), a pty with no numeric fd delivers through the pty
//      object's own write(); and
//   2. the session hosts' signalPtyGroup guard no longer refuses a pid-less (ConPTY) pty on win32,
//      so a stop/restart still reaches the win32 killPty.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { createPtyInputWriter } = require('../lib/pty-input-writer');

// A recording fake pty: no numeric fd, `write(data)` appends every chunk in call order.
function recordingPty() {
  const chunks = [];
  return {
    chunks,
    write(data) { chunks.push(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); },
  };
}

test('pty-input-writer: no-fd pty object delivers chunks in order and reports outcomes', () => {
  const pty = recordingPty();
  const outcomes = [];
  const writer = createPtyInputWriter({ pty, onOutcome: (o) => outcomes.push(o) });
  writer.write('a', { inputSeq: 1 });
  writer.write('b', { inputSeq: 2, inputEpoch: 'epoch-2' });
  writer.write('c', { inputSeq: 3 });
  assert.deepEqual(pty.chunks, ['a', 'b', 'c']);
  assert.deepEqual(outcomes.map((o) => [o.inputSeq, o.outcome]), [[1, 'written'], [2, 'written'], [3, 'written']]);
  assert.equal(outcomes[1].inputEpoch, 'epoch-2', 'the epoch travels through the pty sink unchanged');
  assert.equal(outcomes[1].bytes, 1);
});

test('pty-input-writer: a throwing pty write is reported failed and does not freeze the next chunk', () => {
  const seen = [];
  const outcomes = [];
  const writer = createPtyInputWriter({
    pty: {
      write(data) {
        const text = data.toString('utf8');
        seen.push(text);
        if (text === 'boom') { const err = new Error('EPIPE: broken pipe, write'); err.code = 'EPIPE'; throw err; }
      },
    },
    onOutcome: (o) => outcomes.push(o),
  });
  writer.write('boom', { inputSeq: 1 });
  writer.write('after', { inputSeq: 2 });
  assert.deepEqual(seen, ['boom', 'after'], 'a poisoned chunk must not block the chunk behind it');
  assert.deepEqual(outcomes.map((o) => [o.inputSeq, o.outcome, o.code]), [[1, 'failed', 'EPIPE'], [2, 'written', undefined]]);
});

test('pty-input-writer: a numeric pty.fd selects the fd sink even when write() is also present', () => {
  const written = [];
  const writeSync = (fd, buf, offset, length) => { written.push(buf.toString('utf8', offset, offset + length)); return length; };
  let ptyWrites = 0;
  const pty = { fd: 9, write: () => { ptyWrites += 1; } };
  const writer = createPtyInputWriter({ pty, writeSync });
  writer.write('x', { inputSeq: 1 });
  assert.deepEqual(written, ['x'], 'the direct-write sink is used when a numeric fd exists');
  assert.equal(ptyWrites, 0, 'the pty sink is never touched beside a numeric fd');
});

test('pty-input-writer: a bare fd / explicit write() stay accepted for callers holding neither half', () => {
  const written = [];
  const writeSync = (fd, buf, offset, length) => { written.push(buf.toString('utf8', offset, offset + length)); return length; };
  createPtyInputWriter({ fd: 7, writeSync }).write('fd-sink', { inputSeq: 1 });
  assert.deepEqual(written, ['fd-sink']);

  const seen = [];
  createPtyInputWriter({ write: (data) => seen.push(data.toString('utf8')) }).write('write-sink', { inputSeq: 1 });
  assert.deepEqual(seen, ['write-sink']);
});

test('pty-input-writer: dispose() makes the no-fd writer permanently inert', () => {
  const pty = recordingPty();
  const outcomes = [];
  const writer = createPtyInputWriter({ pty, onOutcome: (o) => outcomes.push(o) });
  writer.dispose();
  const result = writer.write('late', { inputSeq: 1 });
  assert.deepEqual(result, { queuedBytes: 0 });
  assert.deepEqual(pty.chunks, [], 'nothing reaches the pty after dispose');
  assert.deepEqual(outcomes, []);
});

test('pty-input-writer: neither a pty, a numeric fd nor a write() sink is rejected', () => {
  assert.throws(() => createPtyInputWriter({}), /requires a pty, a numeric fd or a write\(\) sink/);
  assert.throws(() => createPtyInputWriter({ fd: undefined, write: 'not-a-function' }), /requires a pty, a numeric fd or a write\(\) sink/);
  assert.throws(() => createPtyInputWriter({ pty: { fd: undefined } }), /requires a pty, a numeric fd or a write\(\) sink/);
});

// ── the session hosts' signalPtyGroup guard ──────────────────────────────────────────────────────
// Both workers do heavy top-level wiring at require time (IPC fork, sockets, signal listeners), so a
// module import cannot reach this private function. The repo's established pattern for a worker-
// internal body is to slice its source and run it in a vm with injected collaborators (see
// tests-integration/session-host-kill.test.js); we do the same, so the assertion is on the
// shipped bytes.

function sliceFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `function ${name} not found in the worker source`);
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces after ${name}`);
}

function loadSignalPtyGroup(file, sandbox) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'workers', file), 'utf8');
  return vm.runInNewContext(`${sliceFunction(source, 'signalPtyGroup')}\n;signalPtyGroup`, sandbox);
}

// `graceful` stands in for supportsGracefulSignal(): false on the win32 stop path (pid-free kill),
// true on POSIX (the group signal needs a real pid).
function signalSandbox(graceful, pty) {
  const calls = [];
  return {
    calls,
    sandbox: {
      ptyProcess: pty,
      pty,
      state: { ptyProcess: pty },
      supportsGracefulSignal: () => graceful,
      killPty: () => { calls.push('killPty'); return true; },
      process: { stderr: { write() {} } },
    },
  };
}

test('session-host signalPtyGroup: a win32 (pid-less) ConPTY still reaches the win32 killPty', () => {
  for (const [file, invoke] of [
    ['session-host-process.js', (fn, s) => fn.call(s, 'SIGHUP')],
    ['session-host-pool-process.js', (fn, s) => fn.call(s, s.state, 'SIGHUP')],
  ]) {
    const { calls, sandbox } = signalSandbox(false, { pid: 0, kill() { calls.push('kill'); } });
    const result = invoke(loadSignalPtyGroup(file, sandbox), sandbox);
    assert.equal(result, true, `${file}: pid 0 must not refuse the win32 kill`);
    assert.deepEqual(calls, ['killPty'], `${file}: killPty is reached despite pid 0`);
  }
});

test('session-host signalPtyGroup: POSIX still refuses a pid-less pty (the group signal needs a pid)', () => {
  for (const [file, invoke] of [
    ['session-host-process.js', (fn, s) => fn.call(s, 'SIGHUP')],
    ['session-host-pool-process.js', (fn, s) => fn.call(s, s.state, 'SIGHUP')],
  ]) {
    const { calls, sandbox } = signalSandbox(true, { pid: 0, kill() { calls.push('kill'); } });
    const result = invoke(loadSignalPtyGroup(file, sandbox), sandbox);
    assert.equal(result, false, `${file}: a pid-less pty is refused on the POSIX path`);
    assert.deepEqual(calls, [], `${file}: killPty is not reached`);
  }
});
