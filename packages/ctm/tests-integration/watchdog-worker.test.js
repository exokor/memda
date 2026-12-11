'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { waitFor } = require('../../../tools/wait-for');

function cpuMs() {
  const usage = process.cpuUsage();
  return Math.round((usage.user + usage.system) / 1000);
}

// Buffers every message the worker emits in order, plus its exit: the wait below is the
// hang guard from tools/wait-for.js and ends on the message it wants (or on the worker's
// own exit), never on a fixed 1 s budget.
function watchWorker(worker) {
  const state = { messages: [], exited: false, exitCode: undefined };
  worker.on('message', (msg) => state.messages.push(msg));
  worker.on('exit', (code) => { state.exited = true; state.exitCode = code; });
  return state;
}

function waitForMessage(state, type) {
  return waitFor(() => {
    const found = state.messages.find((msg) => msg && msg.type === type);
    if (found) return found;
    if (state.exited) throw new Error(`watchdog worker exited (code ${state.exitCode}) before '${type}'`);
    return false;
  }, { label: `watchdog worker '${type}'` });
}

test('watchdog worker reports and records a stale heartbeat, then emits stall-end', async () => {
  const shared = new SharedArrayBuffer(16);
  const heartbeat = new BigInt64Array(shared);
  const now = Date.now();
  Atomics.store(heartbeat, 0, BigInt(now - 1000));
  Atomics.store(heartbeat, 1, BigInt(-1000));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-watchdog-'));
  const logPath = path.join(dir, 'stalls.jsonl');
  const worker = new Worker(path.join(__dirname, '..', 'workers', 'watchdog-worker.js'), {
    workerData: {
      shared,
      pid: process.pid,
      intervalMs: 25,
      thresholdMs: 50,
      recordMs: 75,
      logPath,
    },
  });
  try {
    const seen = watchWorker(worker);
    const started = await waitForMessage(seen, 'stall-start');
    assert.ok(started.gapMs >= 50);
    const recorded = await waitForMessage(seen, 'stall-record');
    assert.equal(recorded.logPath, logPath);

    Atomics.store(heartbeat, 0, BigInt(Date.now()));
    Atomics.store(heartbeat, 1, BigInt(cpuMs()));
    const ended = await waitForMessage(seen, 'stall-end');
    assert.ok(ended.durationMs >= 0);
    // The row is written when the stall ENDS, with its true length.
    const rowed = await waitForMessage(seen, 'stall-row');
    assert.ok(rowed.row.blockedMs > 0);
    assert.match(fs.readFileSync(logPath, 'utf8'), /"blockedMs"/);
  } finally {
    await worker.terminate();
  }
});

// ---------------------------------------------------------------------------
// The stall-attribution proof:
// the meta-test that proves the mechanism works on a REAL kernel. A feasibility probe
// measured that a worker_thread can read its own process's main-thread
// /proc/<pid>/task/<pid>/syscall while the main thread is wedged (a sibling thread is not blocked by
// yama ptrace_scope, and the read is from the same thread group). From ANOTHER process the read is
// EPERM, which is why the sampler must run in-process, as the watchdog worker does.
//
// So this test blocks the MAIN thread in a real read(2) on a fifo, and a worker thread samples
// /proc until it sees the blocked `read` on that fifo's fd, names it with readlink, then writes a
// byte to unblock the main thread.
//
// Linux-only: /proc/<pid>/task/<pid>/syscall does not exist elsewhere, so off Linux the test SKIPS
// with a printed reason (node:test's `skip` string) rather than passing vacuously.

const { execFileSync } = require('node:child_process');
const EVIDENCE_MODULE = require.resolve('@memda/shared/platform/main-thread-evidence.js');

const SKIP_REASON = process.platform === 'linux'
  ? false
  : `linux-only: this reads /proc/<pid>/task/<pid>/syscall + readlink, which exist only on Linux (host is ${process.platform})`;

// The worker: poll the main thread's syscall file until it names the blocked read on the fifo fd,
// then write one byte so the main thread's readSync returns. Runs entirely in a worker thread of the
// SAME process, which is what makes the /proc read legal.
const WORKER_SOURCE = `
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const { workerData, parentPort } = require('node:worker_threads');
const { linuxMainWaitSample } = require(workerData.modulePath);

const { pid, fifo, maxPolls } = workerData;
const fdCache = new Map();
let sample = null;
let error = null;
try {
  let polls = 0;
  while (polls++ < maxPolls && !sample) {
    const s = linuxMainWaitSample(pid, { arch: process.arch, home: os.homedir(), fdCache });
    if (s && s.syscall === 'read' && s.target === fifo) sample = s;
  }
} catch (e) {
  error = (e && e.message) || String(e);
} finally {
  // Unblock the main thread's readSync no matter what happened above.
  try {
    const wfd = fs.openSync(fifo, fs.constants.O_WRONLY);
    fs.writeSync(wfd, Buffer.from('x'));
    fs.closeSync(wfd);
  } catch (e) {
    /* expected: the fifo may already be gone at teardown -- the main thread's read then unblocks via EOF */
  }
  parentPort.postMessage({ sample, error });
}
`;

test('a worker thread names read() on the fifo the main thread is blocked in', { skip: SKIP_REASON }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-wait-sampler-'));
  const fifo = path.join(dir, 'blocked.fifo');
  execFileSync('mkfifo', [fifo]);
  // O_RDWR keeps a writer open for the whole read, so the main thread's readSync blocks (never sees
  // EOF) until the worker writes its byte.
  const fd = fs.openSync(fifo, fs.constants.O_RDWR);
  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { modulePath: EVIDENCE_MODULE, pid: process.pid, fifo, maxPolls: 1000000 },
  });
  const seen = { messages: [], exited: false, exitCode: undefined };
  worker.on('message', (msg) => seen.messages.push(msg));
  worker.on('exit', (code) => { seen.exited = true; seen.exitCode = code; });

  try {
    // Block the MAIN thread in a real read(2). The worker unblocks it by writing a byte.
    const buf = Buffer.alloc(1);
    assert.equal(fs.readSync(fd, buf, 0, 1, null), 1, 'the fifo read returns the worker\'s byte');

    await waitFor(() => {
      if (seen.messages.length) return true;
      if (seen.exited) throw new Error(`sampler worker exited (code ${seen.exitCode}) before reporting`);
      return false;
    }, { label: 'wait-sampler worker message' });

    const { sample, error } = seen.messages[0];
    assert.equal(error, null, 'the sampler worker did not throw');
    assert.ok(sample, 'the worker sampled the blocked main thread while it was wedged in read(2)');
    assert.equal(sample.syscall, 'read', 'the blocked syscall is named read');
    assert.equal(sample.target, fifo, 'readlink /proc/<pid>/fd/<arg0> names the fifo the main thread is stuck on');
    // A fifo read is an interruptible sleep, so the state is normally 'S' (a disk read would be 'D');
    // only that a state was read is asserted here, not which one.
    assert.ok(['S', 'D'].includes(sample.state), `the thread state is readable (got ${JSON.stringify(sample.state)})`);
  } finally {
    await worker.terminate();
    try { fs.closeSync(fd); } catch { /* expected: the fd may already be closed at teardown */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
