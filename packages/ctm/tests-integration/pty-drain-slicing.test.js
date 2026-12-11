'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPtyDrainQueue } = require('../lib/pty-drain-queue');

test('PTY drain queue slices before processing and preserves byte order', () => {
  const input = '0123456789abcdef'.repeat(8192);
  const seen = [];
  const queue = createPtyDrainQueue({ sliceChars: 16 * 1024, maxChars: 4 * 1024 * 1024 });
  queue.push(input);
  queue.drain({ force: true, process: chunk => seen.push(chunk) });
  assert.ok(seen.length >= 8);
  assert.ok(seen.every(chunk => chunk.length <= 16 * 1024));
  assert.equal(seen.join(''), input);
});

test('PTY drain queue checks its budget before starting each subsequent slice', () => {
  let clock = 0;
  const durations = [];
  const queue = createPtyDrainQueue({
    sliceChars: 16 * 1024,
    maxChars: 4 * 1024 * 1024,
    now: () => clock,
  });
  queue.push('x'.repeat(128 * 1024));

  const first = queue.drain({
    budgetMs: 8,
    process(chunk) {
      const started = clock;
      assert.ok(chunk.length <= 16 * 1024);
      clock += 9;
      durations.push(clock - started);
    },
  });
  assert.equal(first.processed, 1, 'the second unit is rejected before it starts');

  while (queue.queuedChars) {
    queue.drain({
      budgetMs: 8,
      process(chunk) {
        const started = clock;
        assert.ok(chunk.length <= 16 * 1024);
        clock += 9;
        durations.push(clock - started);
      },
    });
  }
  assert.equal(durations.length, 8);
  // Every duration above is produced by the queue's INJECTED clock (`now: () => clock`, advanced
  // by `clock += 9` inside the process callback), so this bound is a statement about the fake
  // clock arithmetic, never about elapsed host time: no amount of load can move it.
  /* fake-clock: durations come from the injected `now` (clock += 9 per call), not from elapsed time */
  assert.ok(durations.every(duration => duration < 20));
});

test('PTY drain queue evicts oldest bytes to the ring callback and reports them', () => {
  const evicted = [];
  const diagnostics = [];
  const queue = createPtyDrainQueue({
    sliceChars: 4,
    maxChars: 10,
    onEvict: text => evicted.push(text),
    onDiagnostic: details => diagnostics.push(details),
  });
  queue.push('abcdefgh');
  queue.push('ijklmnop');
  const seen = [];
  queue.drain({ force: true, process: chunk => seen.push(chunk) });
  assert.equal(evicted.join(''), 'abcdef');
  assert.equal(seen.join(''), 'ghijklmnop');
  assert.deepEqual(diagnostics, [{ evictedChars: 6, queuedChars: 10 }]);
});

// ---------------------------------------------------------------------------
// (clock-and-load-independent): lib/pty-exit-drain.js. The real cases are: a
// real node-pty instance whose read socket is paused (standing in for a starved read) so that
// node-pty's own 200 ms destroy would discard the child's output. A further case covers the guard rails and
// the error path with a fake proc. Nothing here waits on elapsed time.
// ---------------------------------------------------------------------------
const { describe } = test;
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pty = require('node-pty');
const { drainPtyBeforeDestroy, withPtyExitDrain } = require('../lib/pty-exit-drain');

const ANSI_LINE = 'ORDINARY_ANSI';
// Writes then exits from the write callback, so the bytes are in the master before the child is gone.
const FAST_EXIT_SCRIPT = `process.stdout.write(${JSON.stringify(`${ANSI_LINE}\n`)}, () => process.exit(0))`;
const SPAWN_OPTIONS = { name: 'xterm-256color', cols: 80, rows: 8, cwd: '/tmp', env: process.env };

function spawnFastExitingPty() {
  return pty.spawn(process.execPath, ['-e', FAST_EXIT_SCRIPT], SPAWN_OPTIONS);
}

// Collect everything the pty delivers, never reading the master ourselves: the pause stands in for
// the stalled read that loses the tail of a fast-exiting program's output.
async function collectPausedOutput(installDrain) {
  const proc = spawnFastExitingPty();
  if (installDrain) drainPtyBeforeDestroy(proc);
  const chunks = [];
  proc.onData((data) => chunks.push(String(data)));
  proc._socket.pause();
  await new Promise((resolve) => proc.onExit(resolve));
  return chunks.join('');
}

describe('drainPtyBeforeDestroy with a real node-pty', () => {
  test('recovers output the pty still held when node-pty destroyed the socket', async () => {
    const output = await collectPausedOutput(true);
    assert.ok(output.includes(ANSI_LINE), `expected ${ANSI_LINE} in ${JSON.stringify(output)}`);
  });

  test('withPtyExitDrain(node-pty).spawn installs the drain (the production spawn path)', async () => {
    const proc = withPtyExitDrain(pty).spawn(process.execPath, ['-e', FAST_EXIT_SCRIPT], SPAWN_OPTIONS);
    const chunks = [];
    proc.onData((data) => chunks.push(String(data)));
    proc._socket.pause();
    await new Promise((resolve) => proc.onExit(resolve));
    assert.ok(chunks.join('').includes(ANSI_LINE), `expected ${ANSI_LINE} in ${JSON.stringify(chunks.join(''))}`);
  });

  test('the same stalled read without the drain loses that output (regression proof)', async () => {
    const output = await collectPausedOutput(false);
    assert.equal(output.includes(ANSI_LINE), false, `unexpected output ${JSON.stringify(output)}`);
  });
});

describe('drainPtyBeforeDestroy guards', () => {
  function fakeProc({ encoding = 'utf8', fd } = {}) {
    const emitted = [];
    const destroyCalls = [];
    const socketResult = { destroyed: true };
    const socket = {
      destroyed: false,
      readableEncoding: encoding,
      emit(event, chunk) { emitted.push({ event, chunk }); return true; },
      destroy(...args) {
        destroyCalls.push(args);
        this.destroyed = true;
        return socketResult;
      },
    };
    return { proc: fd === undefined ? { _socket: socket } : { _socket: socket, fd }, socket, emitted, destroyCalls, socketResult };
  }

  test('declines on win32 and leaves the socket untouched', () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const fd = fs.openSync('/dev/null', 'r');
      const { proc, socket, destroyCalls } = fakeProc({ fd });
      const before = socket.destroy;
      assert.equal(drainPtyBeforeDestroy(proc), false);
      assert.equal(socket.destroy, before);
      assert.equal(destroyCalls.length, 0);
      fs.closeSync(fd);
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
    }
  });

  test('declines when the pty exposes no usable master fd', () => {
    assert.equal(drainPtyBeforeDestroy(fakeProc().proc), false);
    assert.equal(drainPtyBeforeDestroy(fakeProc({ fd: -1 }).proc), false);
    assert.equal(drainPtyBeforeDestroy(fakeProc({ fd: 1.5 }).proc), false);
    assert.equal(drainPtyBeforeDestroy({}), false);
    assert.equal(drainPtyBeforeDestroy(null), false);
  });

  test('a second install on the same pty is a no-op that still reports installed', () => {
    const fd = fs.openSync('/dev/null', 'r');
    const { proc, socket } = fakeProc({ fd });
    try {
      assert.equal(drainPtyBeforeDestroy(proc), true);
      const wrapped = socket.destroy;
      assert.equal(drainPtyBeforeDestroy(proc), true);
      assert.equal(socket.destroy, wrapped);
    } finally {
      fs.closeSync(fd);
    }
  });

  test('drains the socket readable buffer before the master fd, then destroys once', () => {
    const fd = fs.openSync('/dev/null', 'r');
    const { proc, socket, emitted, destroyCalls, socketResult } = fakeProc({ fd });
    const buffered = ['buffered-1', 'buffered-2'];
    let readCalls = 0;
    const reads = [];
    socket.read = () => { readCalls += 1; reads.push(readCalls); return buffered.length ? buffered.shift() : null; };
    try {
      assert.equal(drainPtyBeforeDestroy(proc), true);
      assert.equal(socket.destroy('reason'), socketResult);
      assert.equal(readCalls, 3, 'read() until it reports an empty buffer');
      assert.equal(destroyCalls.length, 1);
      assert.deepEqual(destroyCalls[0], ['reason']);
      // The buffered chunks reach listeners through read() itself, never a second emit here.
      assert.deepEqual(emitted, []);
      assert.equal(socket.destroyed, true);
    } finally {
      fs.closeSync(fd);
    }
  });

  test('a 0-byte read (EOF) emits nothing and still calls the original destroy once', () => {
    const fd = fs.openSync('/dev/null', 'r');
    const { proc, socket, emitted, destroyCalls, socketResult } = fakeProc({ fd });
    try {
      assert.equal(drainPtyBeforeDestroy(proc), true);
      assert.equal(socket.destroy('reason'), socketResult);
      assert.equal(destroyCalls.length, 1);
      assert.deepEqual(destroyCalls[0], ['reason']);
      assert.deepEqual(emitted, []);
      assert.equal(socket.destroyed, true);
    } finally {
      fs.closeSync(fd);
    }
  });

  test('re-emits unread master bytes as decoded socket data before the destroy', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-exit-drain-'));
    const file = path.join(dir, 'output.txt');
    try {
      fs.writeFileSync(file, `${ANSI_LINE}\n`);
      const fd = fs.openSync(file, 'r');
      const { proc, emitted, destroyCalls } = fakeProc({ fd });
      try {
        assert.equal(drainPtyBeforeDestroy(proc), true);
        proc._socket.destroy();
        assert.equal(emitted.length, 1);
        assert.equal(emitted[0].event, 'data');
        assert.equal(emitted[0].chunk, `${ANSI_LINE}\n`);
        assert.equal(destroyCalls.length, 1);
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps raw bytes when the socket carries no readable encoding', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pty-exit-drain-'));
    const file = path.join(dir, 'output.bin');
    try {
      fs.writeFileSync(file, Buffer.from([0xf0, 0x9f, 0x91, 0x8b]));
      const fd = fs.openSync(file, 'r');
      const { proc, emitted } = fakeProc({ fd, encoding: null });
      try {
        assert.equal(drainPtyBeforeDestroy(proc), true);
        proc._socket.destroy();
        assert.equal(emitted.length, 1);
        assert.ok(Buffer.isBuffer(emitted[0].chunk));
        assert.deepEqual([...emitted[0].chunk], [0xf0, 0x9f, 0x91, 0x8b]);
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an unexpected read error is rethrown, but only after the original destroy ran exactly once', (t) => {
    const fd = fs.openSync('/dev/null', 'r');
    const { proc, destroyCalls } = fakeProc({ fd });
    t.mock.method(fs, 'readSync', () => { throw Object.assign(new Error('unexpected read failure'), { code: 'EINVAL' }); });
    try {
      assert.equal(drainPtyBeforeDestroy(proc), true);
      assert.throws(() => proc._socket.destroy(), /unexpected read failure/);
      assert.equal(destroyCalls.length, 1);
    } finally {
      fs.closeSync(fd);
    }
  });

  test('a later destroy after the drained one goes straight to the original', () => {
    const fd = fs.openSync('/dev/null', 'r');
    const { proc, destroyCalls } = fakeProc({ fd });
    try {
      assert.equal(drainPtyBeforeDestroy(proc), true);
      proc._socket.destroy();
      proc._socket.destroy();
      assert.equal(destroyCalls.length, 2);
    } finally {
      fs.closeSync(fd);
    }
  });
});
