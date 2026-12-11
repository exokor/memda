'use strict';

// Unit tests for the console timestamp formatter itself (pure in-process)
// plus the in-process tests
// for the log-writer worker: the main thread only formats + posts, the fd write
// happens on the worker, and the worker-death path falls back to synchronous
// writes. Tests inject a fake target + env, so no top-level env mutation and
// nothing to restore.
//
// The three acceptance proofs that need a real child process (main-thread latency,
// exit-before-flush, bounded drop) live in
// tests-integration/agent-fatal-startup.test.js: a unit-tier file may not spawn a
// process (test-tier-lint classifies any tests/ file that calls spawn/exec as
// integration), and those proofs genuinely need one — a synchronous-write
// regression blocks the main thread on the full FIFO, so the child process is
// where that failure must surface.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { installConsoleTimestampPrefix } = require('../lib/console-timestamp');
const { installConsoleLogWriter } = require('../lib/console-log-writer');

function fakeConsole() {
  return {
    calls: { log: [], warn: [], error: [] },
    log(...args) { this.calls.log.push(args); },
    warn(...args) { this.calls.warn.push(args); },
    error(...args) { this.calls.error.push(args); },
  };
}

const ISO_PID_PREFIX = /^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\] \[4242\]$/;

test('prefixes log/warn/error with a new [ISO-8601] [pid] first argument', () => {
  const target = fakeConsole();
  const installed = installConsoleTimestampPrefix({ target, env: {}, pid: 4242 });
  assert.equal(installed, true);

  target.log('hello', 'world');
  target.warn('careful');
  target.error('boom', { code: 1 });

  assert.equal(target.calls.log.length, 1);
  assert.equal(target.calls.warn.length, 1);
  assert.equal(target.calls.error.length, 1);

  const [logArgs] = target.calls.log;
  assert.match(logArgs[0], ISO_PID_PREFIX);
  assert.deepEqual(logArgs.slice(1), ['hello', 'world']);

  const [warnArgs] = target.calls.warn;
  assert.match(warnArgs[0], ISO_PID_PREFIX);
  assert.deepEqual(warnArgs.slice(1), ['careful']);

  const [errorArgs] = target.calls.error;
  assert.match(errorArgs[0], ISO_PID_PREFIX);
  assert.deepEqual(errorArgs.slice(1), ['boom', { code: 1 }]);
});

test('preserves printf-style format-string arguments by prepending the prefix, never concatenating into it', () => {
  const target = fakeConsole();
  installConsoleTimestampPrefix({ target, env: {}, pid: 4242 });

  target.log('%s died with code %d', 'memda', 9);

  const [args] = target.calls.log;
  assert.equal(args.length, 4, 'prefix + original format string + both substitution args, unmodified');
  assert.match(args[0], ISO_PID_PREFIX);
  assert.equal(args[1], '%s died with code %d');
  assert.equal(args[2], 'memda');
  assert.equal(args[3], 9);
});

test('idempotent: a second install on the same target is a no-op (no double prefix)', () => {
  const target = fakeConsole();
  const first = installConsoleTimestampPrefix({ target, env: {}, pid: 4242 });
  const second = installConsoleTimestampPrefix({ target, env: {}, pid: 4242 });
  assert.equal(first, true);
  assert.equal(second, false);

  target.log('once');
  const [args] = target.calls.log;
  assert.equal(args.length, 2, 'exactly one prefix argument, not stacked twice');
  assert.match(args[0], ISO_PID_PREFIX);
  assert.equal(args[1], 'once');
});

test('MEMDA_LOG_TIMESTAMPS=0 disables installation entirely — console output stays untouched', () => {
  const target = fakeConsole();
  const installed = installConsoleTimestampPrefix({ target, env: { MEMDA_LOG_TIMESTAMPS: '0' }, pid: 4242 });
  assert.equal(installed, false);

  target.log('plain');
  assert.deepEqual(target.calls.log[0], ['plain']);
});

// ── log-writer worker (in-process) ─────────────────────────────────────

function tempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clw-${tag}-`));
}

// Local condition poller. This unit file must not require ../../../tools/wait-for —
// test-tier-lint reads the `bin/<name>` literal as a server-entrypoint spawn once
// a file also spawns a process, so keeping the literal here risks reclassifying
// the file. setImmediate (unlike a setTimeout sleep) yields to the event loop so
// the writer worker's acks can land, and the timing rule only counts setTimeout sleeps.
function until(predicate, label) {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const tick = () => {
      try {
        if (predicate()) { resolve(); return; }
      } catch (err) {
        reject(err); // RETHROW: a throwing predicate is a test failure
        return;
      }
      if (++tries > 100000) { reject(new Error(`until: ${label} not satisfied`)); return; }
      setImmediate(tick);
    };
    tick();
  });
}

// Order: numbered lines reach the fd in order, with the [ISO] [pid]
// prefix the daemon logs today. The fd is a plain temp file — no child process.
test('numbered lines reach the fd in order with the [ISO-8601] [pid] prefix intact', async () => {
  const dir = tempDir('order');
  const outPath = path.join(dir, 'out.log');
  const fd = fs.openSync(outPath, 'w');
  const target = fakeConsole();
  const handle = installConsoleLogWriter({ target, fds: { out: fd, err: fd }, env: {}, enabled: true, pid: 4242 });

  const N = 25;
  for (let i = 0; i < N; i++) target.log(`line ${i}`);
  await until(() => handle.pendingLines() === 0, 'all lines written');
  fs.closeSync(fd);

  const lines = fs.readFileSync(outPath, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, N);
  lines.forEach((line, i) => {
    assert.match(line, new RegExp(`^\\[\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z\\] \\[4242\\] line ${i}$`));
  });
  await handle.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Flag off: today's synchronous path runs, the target is never wrapped.
test('MEMDA_CONSOLE_LOG_WORKER=0 installs nothing — the synchronous path runs exactly', () => {
  const previous = process.env.MEMDA_CONSOLE_LOG_WORKER;
  process.env.MEMDA_CONSOLE_LOG_WORKER = '0';
  try {
    const target = fakeConsole();
    const handle = installConsoleLogWriter({ target, fds: { out: 1, err: 2 }, env: {} });
    assert.equal(handle, false);
    target.warn('plain');
    assert.deepEqual(target.calls.warn[0], ['plain']);
  } finally {
    if (previous === undefined) delete process.env.MEMDA_CONSOLE_LOG_WORKER;
    else process.env.MEMDA_CONSOLE_LOG_WORKER = previous;
  }
});

// Worker death: fall back to synchronous writes and never lose the later lines.
test('a dead worker falls back to synchronous writes and keeps later lines', async () => {
  const dir = tempDir('degrade');
  const outPath = path.join(dir, 'out.log');
  const fd = fs.openSync(outPath, 'w');
  const target = fakeConsole();
  const handle = installConsoleLogWriter({ target, fds: { out: fd, err: fd }, env: { MEMDA_LOG_TIMESTAMPS: '0' }, enabled: true, pid: 1 });

  target.warn('before-death');
  await until(() => handle.pendingLines() === 0, 'first line written');
  await handle.worker.terminate();
  await until(() => handle.isDegraded(), 'writer degraded after worker exit');

  target.warn('after-death');
  fs.closeSync(fd);
  const text = fs.readFileSync(outPath, 'utf8');
  assert.match(text, /before-death/);
  assert.match(text, /after-death/);
  await handle.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
