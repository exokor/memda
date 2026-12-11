'use strict';

// The daemon-side one-shot shutdown-
// reason breadcrumb. See lib/shutdown-reason.js's header for the full
// contract; the supervisor's own classifyExit() tests
// (packages/ctm/tests-e2e/memda-supervisor.test.js) exercise the
// read side end-to-end through handleChildFailure.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { shutdownReasonPath, writeShutdownReason, readShutdownReason } = require('../lib/shutdown-reason');
const { defaultLiveDataDir } = require('../lib/boot-preflight');
// The owner's
// forwarded SIGTERM/SIGINT lands here. agent.js creates the dispatcher before the
// owner client (whose callback cannot close over a `shutdown` that does not exist
// yet) and installs the real handler next to its process signal handlers; a request
// that arrived during boot is replayed exactly once.
const { createShutdownRequestDispatcher, normalizeShutdownSignal } = require('../lib/brain-owner-signal-drain');
// The usage-shutdown lifecycle seam — HTTP admission close/drain,
// the single final usage stop, and the truthful verdict. Pure promises + a fake server;
// no daemon boot, no timer, no wall-clock verdict.
const { createMcpUsageShutdown } = require('../lib/mcp-usage-shutdown');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-shutdown-reason-'));
}

test('write/read round trip: a fresh record for the same pid is returned once, then the file is gone', () => {
  const dir = tmpDir();
  try {
    writeShutdownReason({ pid: 555, signal: 'SIGTERM', at: '2026-09-15T00:00:00.000Z' }, dir);
    assert.ok(fs.existsSync(shutdownReasonPath(dir)));

    const result = readShutdownReason(dir, { pid: 555, nowMs: Date.parse('2026-09-15T00:00:01.000Z') });
    assert.deepEqual(result, { pid: 555, signal: 'SIGTERM', at: '2026-09-15T00:00:00.000Z' });

    // One-shot: the file is consumed by the hit above.
    assert.equal(fs.existsSync(shutdownReasonPath(dir)), false);
    assert.equal(readShutdownReason(dir, { pid: 555 }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a record for a different pid returns null and the file is removed', () => {
  const dir = tmpDir();
  try {
    writeShutdownReason({ pid: 111, signal: 'SIGTERM', at: '2026-09-15T00:00:00.000Z' }, dir);
    const result = readShutdownReason(dir, { pid: 222, nowMs: Date.parse('2026-09-15T00:00:01.000Z') });
    assert.equal(result, null);
    assert.equal(fs.existsSync(shutdownReasonPath(dir)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a record older than maxAgeMs returns null and the file is removed', () => {
  const dir = tmpDir();
  try {
    writeShutdownReason({ pid: 333, signal: 'SIGINT', at: '2026-09-15T00:00:00.000Z' }, dir);
    const farFuture = Date.parse('2026-09-15T00:00:00.000Z') + 120001; // just over the 120000ms default
    const result = readShutdownReason(dir, { pid: 333, nowMs: farFuture });
    assert.equal(result, null);
    assert.equal(fs.existsSync(shutdownReasonPath(dir)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a record within maxAgeMs is still a hit', () => {
  const dir = tmpDir();
  try {
    writeShutdownReason({ pid: 444, signal: 'SIGTERM', at: '2026-09-15T00:00:00.000Z' }, dir);
    const justUnder = Date.parse('2026-09-15T00:00:00.000Z') + 119999;
    const result = readShutdownReason(dir, { pid: 444, nowMs: justUnder });
    assert.equal(result.pid, 444);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unparseable file returns null', () => {
  const dir = tmpDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(shutdownReasonPath(dir), 'not json{{{');
    const result = readShutdownReason(dir, { pid: 1 });
    assert.equal(result, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing file returns null without throwing', () => {
  const dir = tmpDir();
  try {
    const result = readShutdownReason(dir, { pid: 1 });
    assert.equal(result, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('write creates a missing live-data dir', () => {
  const dir = path.join(tmpDir(), 'nested', 'live-data');
  try {
    assert.equal(fs.existsSync(dir), false);
    writeShutdownReason({ pid: 1, signal: 'SIGTERM', at: new Date().toISOString() }, dir);
    assert.ok(fs.existsSync(shutdownReasonPath(dir)));
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});

test('resolver parity: defaultLiveDataDir(MEMDA_LIVE_DATA_DIR=X) === X, matching the supervisor-passed env', () => {
  const x = '/tmp/some-instance/live-data';
  assert.equal(defaultLiveDataDir({ MEMDA_LIVE_DATA_DIR: x }), x);
});

test('normalizeShutdownSignal accepts only the two literal signals the owner forwards', () => {
  assert.equal(normalizeShutdownSignal('SIGTERM'), 'SIGTERM');
  assert.equal(normalizeShutdownSignal('SIGINT'), 'SIGINT');
  for (const bogus of ['SIGKILL', 'sigterm', '', null, undefined, 9, { signal: 'SIGTERM' }, ['SIGTERM']]) {
    assert.equal(normalizeShutdownSignal(bogus), null, `${JSON.stringify(bogus)} is not a shutdown authority`);
  }
});

test('a request that arrives before install is held and replayed once, then never again', () => {
  const dispatcher = createShutdownRequestDispatcher();
  const delivered = [];
  assert.equal(dispatcher.dispatch('SIGTERM'), true, 'accepted while no handler is installed');
  assert.equal(dispatcher.pending, 'SIGTERM');
  assert.equal(dispatcher.delivered, false);

  assert.equal(dispatcher.install((signal) => delivered.push(signal)), true);
  assert.deepEqual(delivered, ['SIGTERM'], 'the held request is replayed at installation');
  assert.equal(dispatcher.pending, null);
  assert.equal(dispatcher.delivered, true);

  assert.equal(dispatcher.dispatch('SIGINT'), false, 'one-shot: a later signal is dropped');
  assert.deepEqual(delivered, ['SIGTERM']);
});

test('the first accepted signal wins while nothing is installed (coalesced, never queued)', () => {
  const dispatcher = createShutdownRequestDispatcher();
  assert.equal(dispatcher.dispatch('SIGINT'), true);
  assert.equal(dispatcher.dispatch('SIGTERM'), true, 'a second signal is accepted but coalesces');
  assert.equal(dispatcher.pending, 'SIGINT', 'only the FIRST held signal is kept');
  const delivered = [];
  dispatcher.install((signal) => delivered.push(signal));
  assert.deepEqual(delivered, ['SIGINT']);
});

test('an invalid signal is never accepted, held, or delivered', () => {
  const dispatcher = createShutdownRequestDispatcher();
  const delivered = [];
  dispatcher.install((signal) => delivered.push(signal));
  assert.equal(dispatcher.dispatch('SIGKILL'), false);
  assert.equal(dispatcher.dispatch(''), false);
  assert.equal(dispatcher.dispatch(undefined), false);
  assert.deepEqual(delivered, []);
  assert.equal(dispatcher.install(null), false, 'a non-function handler is refused');
});

// ---------------------------------------------------------------------------
// createMcpUsageShutdown — the ordering and truthfulness of the
// usage shutdown. A fake server + deferred promises are enough: the seam is pure.
// ---------------------------------------------------------------------------

function fakeServer({ closeError = null } = {}) {
  const server = {
    closes: 0,
    idleCloses: 0,
    callbacks: [],
    close(callback) {
      server.closes += 1;
      if (closeError) { callback(closeError); return; }
      if (callback) server.callbacks.push(callback);
    },
    closeIdleConnections() { server.idleCloses += 1; },
    finish() { for (const callback of server.callbacks.splice(0)) callback(); },
  };
  return server;
}

function fakeUsageStop(status = { state: 'flushed', flushed_rows: 0, pending_rows: 0, pending_calls: 0, lost_tail_unknown: false, reason: null }) {
  const stop = async () => { stop.calls += 1; if (stop.throws) throw new Error('SECRET-usage-stop'); return status; };
  stop.calls = 0;
  stop.pauses = 0;
  stop.beginShutdown = () => { stop.pauses += 1; };
  return stop;
}

function recordingLogger() {
  const lines = [];
  return { lines, error: (msg) => lines.push(String(msg)) };
}

test('begin() is synchronous, pauses the interval, closes admission once and starts no write', () => {
  const server = fakeServer();
  const stopUsage = fakeUsageStop();
  const shutdown = createMcpUsageShutdown({ httpServer: server, stopUsage, logger: recordingLogger() });

  const returned = shutdown.begin();
  shutdown.begin();
  shutdown.drain();
  assert.equal(stopUsage.pauses, 2, 'begin() is repeatable');
  assert.equal(stopUsage.calls, 0, 'begin() starts NO write');
  assert.equal(server.closes, 1, 'admission is closed exactly once');
  assert.equal(server.idleCloses, 1, 'idle keep-alives are ended so the drain can settle');
  assert.equal(typeof returned.then, 'function', 'begin() hands back the one drain promise');
  assert.equal(shutdown.drain(), returned, 'drain() is that same promise');
});

test('a close() callback error is UNCONFIRMED — never closed:true — and reaches lost_tail_unknown', async () => {
  const server = fakeServer({ closeError: new Error('ERR_SERVER_NOT_RUNNING') });
  const stopUsage = fakeUsageStop();
  const logger = recordingLogger();
  const shutdown = createMcpUsageShutdown({ httpServer: server, stopUsage, logger });

  shutdown.begin();
  assert.deepEqual(await shutdown.drain(), { closed: false, reason: 'close_error' }, 'a failed close is never a clean drain');
  await shutdown.flush();
  assert.equal(stopUsage.calls, 1, 'the usage stop still runs');

  // The usage snapshot itself was empty/flushed — the unconfirmed drain alone must
  // still report the tail as unknown.
  const verdict = shutdown.report([{ name: 'telemetry_flush', timedOut: false, error: null }]);
  assert.deepEqual(verdict, {
    state: 'pending', flushed_rows: 0, pending_rows: 0, pending_calls: 0, lost_tail_unknown: true, reason: 'drain_unconfirmed',
  });
  assert.ok(logger.lines.some((line) => line.includes('reason=drain_unconfirmed')), logger.lines.join(' | '));
  assert.ok(logger.lines.every((line) => !line.includes('ERR_SERVER_NOT_RUNNING')), 'never the exception text');
});

test('no server is "no admission to close", not a failure', async () => {
  const stopUsage = fakeUsageStop();
  const shutdown = createMcpUsageShutdown({ httpServer: null, stopUsage, logger: recordingLogger() });

  shutdown.begin();
  assert.deepEqual(await shutdown.drain(), { closed: true, reason: 'no-http-server' });
  await shutdown.flush();
  assert.deepEqual(
    shutdown.report([{ name: 'telemetry_flush', timedOut: false, error: null }]),
    { state: 'flushed', flushed_rows: 0, pending_rows: 0, pending_calls: 0, lost_tail_unknown: false, reason: null },
    'a confirmed flush is reported as flushed',
  );
});

test('flush() awaits the drain BEFORE the usage stop (request-drain ordering)', async () => {
  const server = fakeServer();
  const order = [];
  const stopUsage = async () => { order.push('stop'); return { state: 'flushed', flushed_rows: 1, pending_rows: 0, pending_calls: 0, lost_tail_unknown: false, reason: null }; };
  stopUsage.beginShutdown = () => order.push('pause');
  const shutdown = createMcpUsageShutdown({ httpServer: server, stopUsage, logger: recordingLogger() });

  shutdown.begin();
  assert.deepEqual(order, ['pause'], 'begin() pauses synchronously and does nothing else');
  const flushing = shutdown.flush();
  await Promise.resolve();
  assert.deepEqual(order, ['pause'], 'the usage stop waits for the drain');
  server.finish();
  assert.equal((await flushing).state, 'flushed');
  assert.deepEqual(order, ['pause', 'stop'], 'the usage stop runs once, after the drain');
  assert.equal(server.closes, 1, 'still a single close');
});

test('a timed-out, failed, missing, or never-run stage reports unconfirmed', async () => {
  const stopUsage = fakeUsageStop();
  const shutdown = createMcpUsageShutdown({ httpServer: null, stopUsage, logger: recordingLogger() });
  shutdown.begin();
  await shutdown.flush();

  assert.equal(shutdown.report([{ name: 'scheduler', timedOut: false }]).reason, 'stage_missing');
  assert.equal(shutdown.report([{ name: 'telemetry_flush', timedOut: true }]).reason, 'stage_timed_out');
  assert.equal(shutdown.report([{ name: 'telemetry_flush', error: new Error('boom') }]).reason, 'stage_failed');
  assert.equal(shutdown.report(undefined).lost_tail_unknown, true);

  const neverFlushed = createMcpUsageShutdown({ httpServer: null, stopUsage, logger: recordingLogger() });
  neverFlushed.begin();
  assert.equal(neverFlushed.report([{ name: 'telemetry_flush', timedOut: false }]).reason, 'no_usage_result');
});

test('a rejecting usage stop is contained and reported without the exception text', async () => {
  const logger = recordingLogger();
  const stopUsage = fakeUsageStop();
  stopUsage.throws = true;
  const shutdown = createMcpUsageShutdown({ httpServer: null, stopUsage, logger });

  shutdown.begin();
  assert.equal(await shutdown.flush(), null, 'flush() resolves — the caller is never handed the rejection');
  const verdict = shutdown.report([{ name: 'telemetry_flush', timedOut: false }]);
  assert.equal(verdict.state, 'pending');
  assert.equal(verdict.lost_tail_unknown, true);
  assert.equal(verdict.reason, 'no_usage_result');
  assert.ok(logger.lines.every((line) => !line.includes('SECRET-usage-stop')), logger.lines.join(' | '));
});
