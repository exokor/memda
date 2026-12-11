'use strict';

// The daemon's own process boundary and its fatal path. Two suites live here:
//
// 1. the startup contract — a fatal error before Memda is ready must exit
//    nonzero for its supervisor;
// 2. The log-writer
//    worker proofs that need a real child process: the main thread must not
//    block on a wedged fd, the bounded buffer must drop the oldest
//    lines with one counted marker, and an uncaught-exception stack
//    must reach the fd synchronously before exit. The in-process parts
//    of this fix live in tests/console-timestamp.test.js; a unit-tier file may not
//    spawn a process (test-tier-lint), so the spawn/FIFO proofs live here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');
const { installConsoleLogWriter } = require('../lib/console-log-writer');

const LOG_WRITER_MODULE = path.resolve(__dirname, '..', 'lib', 'console-log-writer.js');

test('a fatal error before Memda readiness exits nonzero for its supervisor', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-fatal-startup-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const invalidDataDir = path.join(home, 'not-a-directory');
  fs.writeFileSync(invalidDataDir, 'blocks database creation');

  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'agent.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      HOME: home,
      CTM_PROCESS_ROLE: '',
      MEMDA_DATA_DIR: invalidDataDir,
      MEMDA_PORT: '0',
    },
    encoding: 'utf8',
    timeout: 15_000,
  });

  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 1, `expected exit 1, got ${result.status}\n${result.stderr}`);
  assert.match(result.stderr, /Fatal error in main/);
  assert.doesNotMatch(result.stderr, /Keeping process alive despite fatal error/);
});

// ── log-writer worker (child-process proofs) ───────────────────────────

function tempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `clw-${tag}-`));
}

// With the out fd pointed at a FIFO nobody reads, 1,000 console.warn
// calls must return in < 50 ms on the main thread. A child process is required:
// with the fix the main thread only posts, but a synchronous-write regression
// would block the main thread on the full FIFO and never report — the parent's
// spawnSync timeout catches that as a failure.
const FIFO_CHILD = `
'use strict';
const fs = require('node:fs');
const modulePath = process.argv[2];
const fifoPath = process.argv[3];
const resultPath = process.argv[4];
const fd = fs.openSync(fifoPath, fs.constants.O_RDWR);
const { installConsoleLogWriter } = require(modulePath);
installConsoleLogWriter({ fds: { out: fd, err: fd }, env: {}, enabled: true, pid: 1 });
const body = 'x'.repeat(400);
const start = process.hrtime.bigint();
for (let i = 0; i < 1000; i++) console.warn('line-' + i + ' ' + body);
const ms = Number(process.hrtime.bigint() - start) / 1e6;
fs.writeFileSync(resultPath, JSON.stringify({ ms }));
process.exit(0);
`;

test('1,000 console.warn calls return in < 50 ms with the out fd pointed at an unread FIFO', () => {
  const dir = tempDir('fifo');
  const fifo = path.join(dir, 'sink.fifo');
  execFileSync('mkfifo', [fifo]);
  const resultPath = path.join(dir, 'result.json');
  const scriptPath = path.join(dir, 'child.js');
  fs.writeFileSync(scriptPath, FIFO_CHILD);

  const proc = spawnSync(process.execPath, [scriptPath, LOG_WRITER_MODULE, fifo, resultPath], {
    encoding: 'utf8',
    timeout: 15000,
    // A child stuck in a synchronous writeSync on the full FIFO cannot handle
    // SIGTERM (its event loop is blocked), so a latency regression would make
    // spawnSync wait forever; SIGKILL guarantees the timeout is honoured and the
    // assertion below reports "killed" instead of hanging the runner.
    killSignal: 'SIGKILL',
  });
  assert.equal(proc.signal, null, `child was killed (${proc.signal}) instead of reporting a latency`);
  assert.equal(proc.status, 0, `child exit ${proc.status}: ${proc.stderr}`);
  const { ms } = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.ok(ms < 50, `1,000 console.warn calls took ${ms} ms on the main thread (want < 50)`);
  fs.rmSync(dir, { recursive: true, force: true });
});

// With a small bound and a blocked fd the oldest queued lines are dropped,
// and one counted marker appears once the writer catches up.
test('a bounded buffer drops the oldest lines and writes one counted [log-writer] dropped N lines marker', async (t) => {
  const dir = tempDir('bound');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fifo = path.join(dir, 'sink.fifo');
  execFileSync('mkfifo', [fifo]);
  const wfd = fs.openSync(fifo, fs.constants.O_RDWR);
  const rfd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  t.after(() => { fs.closeSync(rfd); fs.closeSync(wfd); });

  const calls = { warn: [] };
  const target = { warn: (...args) => calls.warn.push(args) };
  const handle = installConsoleLogWriter({
    target,
    fds: { out: wfd, err: wfd },
    env: { MEMDA_LOG_TIMESTAMPS: '0' },
    enabled: true,
    pid: 1,
    maxBufferBytes: 64 * 1024,
  });
  t.after(() => handle.close());

  const N = 600;
  const body = 'z'.repeat(300);
  for (let i = 0; i < N; i++) target.warn(`L${String(i).padStart(4, '0')}-${body}`);
  assert.ok(handle.droppedLines() > 0, 'the buffer bound must drop lines while the fd is blocked');
  assert.ok(handle.droppedLines() < N, 'the buffer bound must keep some lines, not drop them all');

  const chunks = [];
  const buf = Buffer.alloc(65536);
  await waitFor(() => {
    let n = 0;
    try { n = fs.readSync(rfd, buf, 0, buf.length); } catch (e) { if (e.code !== 'EAGAIN') throw e; }
    if (n > 0) chunks.push(Buffer.from(buf.subarray(0, n)));
    const text = Buffer.concat(chunks).toString('utf8');
    return handle.pendingLines() === 0 && text.includes('[log-writer] dropped');
  }, { label: 'writer caught up and emitted the marker' });

  const lines = Buffer.concat(chunks).toString('utf8').split('\n').filter(Boolean);
  const markerIndex = lines.findIndex((line) => line.includes('[log-writer] dropped'));
  assert.ok(markerIndex >= 0, 'the counted drop marker must appear once the writer catches up');
  const marker = lines[markerIndex];
  assert.equal(lines.filter((line) => line.includes('[log-writer] dropped')).length, 1, 'exactly one drop marker');
  const dropped = Number(/^\[log-writer\] dropped (\d+) lines$/.exec(marker)[1]);
  const written = lines.length - 1;
  assert.equal(dropped, N - written, 'the marker count is exactly the number of lines actually dropped');
  assert.ok(dropped > 0 && written > 0);
});

// (fatal path): an uncaught exception's stack is written synchronously
// before the process exits, after the lines logged before it.
const CRASH_CHILD = `
'use strict';
const fs = require('node:fs');
const modulePath = process.argv[2];
const outPath = process.argv[3];
const fd = fs.openSync(outPath, 'w');
const { installConsoleLogWriter } = require(modulePath);
const handle = installConsoleLogWriter({ fds: { out: fd, err: fd }, env: { MEMDA_LOG_TIMESTAMPS: '0' }, enabled: true, pid: 4242 });
process.on('uncaughtException', (err) => {
  console.error('stack-marker ' + (err && err.stack));
  handle.flushSync();
  process.exit(7);
});
console.warn('before-one');
console.warn('before-two');
const timer = setInterval(() => {
  if (handle.pendingLines() !== 0) return;
  clearInterval(timer);
  throw new Error('boom-stack-marker');
}, 5);
`;

test('an uncaught exception stack is written synchronously before exit, after the prior lines', () => {
  const dir = tempDir('crash');
  const outPath = path.join(dir, 'stderr.log');
  const scriptPath = path.join(dir, 'child.js');
  fs.writeFileSync(scriptPath, CRASH_CHILD);

  const proc = spawnSync(process.execPath, [scriptPath, LOG_WRITER_MODULE, outPath], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(proc.signal, null, `child was killed (${proc.signal}) instead of exiting`);
  assert.equal(proc.status, 7, `child exit ${proc.status}: ${proc.stderr}`);

  const text = fs.readFileSync(outPath, 'utf8');
  const first = text.indexOf('before-one');
  const second = text.indexOf('before-two');
  const stack = text.indexOf('boom-stack-marker');
  assert.ok(first >= 0, 'the first pre-crash line must be on the fd');
  assert.ok(second >= 0, 'the second pre-crash line must be on the fd');
  assert.ok(stack >= 0, "the exception stack must be on the fd before exit");
  assert.ok(first < second && second < stack, `pre-crash lines must precede the stack (${first},${second},${stack})`);
  fs.rmSync(dir, { recursive: true, force: true });
});
