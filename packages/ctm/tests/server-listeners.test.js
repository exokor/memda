'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const acorn = require('acorn');
const { extractFunctionSource } = require('./helpers/source-slice.js');

const {
  buildCtmListenerConfigs,
  classifyListenerError,
  createListenerRetryCoordinator,
  runGuardedBootSequence,
  clearStaleExitCodeIfServing,
  nextBootRepairsRetryDelayMs,
  BOOT_REPAIRS_RETRY_DELAYS_MS,
  createBootListenerWatchdog,
  resolveBootListenerDeadlineMs,
  DEFAULT_BOOT_LISTENER_DEADLINE_MS,
  MIN_BOOT_LISTENER_DEADLINE_MS,
  runBoundedCheckpointWithFallback,
} = require('../lib/server-listeners');
// An ingress listener is a plugin contribution now, registered through the generic plugin
// API (packages/shared/plugin-host) — exactly as server.js loads plugins at boot. server-listeners.js needs
// only lib/plugin-ingress.js, so this file loads the host the way core does and then tests the
// MECHANISM with its own fixture plugin: no test here names or depends on any particular in-tree
// plugin, so the file holds in a tree whose plugins/ directory is empty or absent.
require('@memda/shared/plugin-host').loadPlugins({
  host: 'ctm',
  force: true,
  logger: { log() {}, warn() {}, error() {} },
});

test('Tailscale bind also exposes loopback HTTP on the same port', () => {
  const listeners = buildCtmListenerConfigs({
    host: '100.64.0.1',
    port: 3456,
    tlsEnabled: true,
  });

  assert.deepEqual(listeners, [
    {
      id: 'primary',
      host: '100.64.0.1',
      port: 3456,
      scheme: 'https',
      secure: true,
    },
    {
      id: 'loopback-http',
      host: '127.0.0.1',
      port: 3456,
      scheme: 'http',
      secure: false,
    },
  ]);
});

test('loopback bind does not create a duplicate listener', () => {
  const listeners = buildCtmListenerConfigs({
    host: '127.0.0.1',
    port: 3456,
    tlsEnabled: false,
  });

  assert.deepEqual(listeners, [
    {
      id: 'primary',
      host: '127.0.0.1',
      port: 3456,
      scheme: 'http',
      secure: false,
    },
  ]);
});

test('bind topology keeps the exact loopback set (a *.localhost host still adds the loopback listener)', () => {
  assert.equal(buildCtmListenerConfigs({ host: '127.0.0.1', port: 3456, tlsEnabled: false }).length, 1);
  const listeners = buildCtmListenerConfigs({ host: 'box-a.localhost', port: 3456 });
  assert.equal(listeners.length, 2);
  assert.equal(listeners[0].host, 'box-a.localhost');
  assert.equal(listeners[1].id, 'loopback-http');
});

test('classifyListenerError buckets EADDRINUSE as transient-port', () => {
  const decision = classifyListenerError(Object.assign(new Error('boom'), { code: 'EADDRINUSE' }));
  assert.equal(decision.kind, 'transient-port');
  assert.equal(decision.code, 'EADDRINUSE');
});

test('classifyListenerError buckets EADDRNOTAVAIL and EINVAL as interface-missing', () => {
  for (const code of ['EADDRNOTAVAIL', 'EINVAL']) {
    const decision = classifyListenerError(Object.assign(new Error('iface gone'), { code }));
    assert.equal(decision.kind, 'interface-missing', `code=${code}`);
    assert.equal(decision.code, code);
  }
});

test('classifyListenerError buckets unknown codes as permanent', () => {
  assert.equal(classifyListenerError(Object.assign(new Error('x'), { code: 'EACCES' })).kind, 'permanent');
  assert.equal(classifyListenerError(new Error('no code')).kind, 'permanent');
  assert.equal(classifyListenerError(null).kind, 'permanent');
});

// -- Coordinator test harness ---------------------------------------------

function makeFakeListener(id, host, port = 3456) {
  const server = new EventEmitter();
  server.listenCalls = [];
  server.listen = (p, h) => {
    server.listenCalls.push({ port: p, host: h });
    return server;
  };
  return { id, host, port, server };
}

function makeRecordingLogger() {
  const messages = { log: [], warn: [], error: [] };
  return {
    log: (...args) => messages.log.push(args.join(' ')),
    warn: (...args) => messages.warn.push(args.join(' ')),
    error: (...args) => messages.error.push(args.join(' ')),
    messages,
  };
}

function makeFakeTimers() {
  let nextId = 1;
  const pending = new Map(); // id -> { fn, delay }
  return {
    setTimeoutFn: (fn, delay) => {
      const id = nextId++;
      pending.set(id, { fn, delay });
      return id;
    },
    clearTimeoutFn: (id) => { pending.delete(id); },
    pending,
    runAll: () => {
      while (pending.size > 0) {
        const [id, { fn }] = pending.entries().next().value;
        pending.delete(id);
        fn();
      }
    },
    runNext: () => {
      const next = pending.entries().next().value;
      if (!next) return null;
      const [id, { fn, delay }] = next;
      pending.delete(id);
      fn();
      return { id, delay };
    },
    snapshot: () => Array.from(pending.values()).map(({ delay }) => delay),
  };
}

function makeFatalSink() {
  const calls = [];
  return { onFatal: (msg) => calls.push(msg), calls };
}

function errCode(code, message = 'mock') {
  return Object.assign(new Error(message), { code });
}

test('coordinator: both listeners bind cleanly — no errors, no retries', () => {
  const primary = makeFakeListener('primary', '100.64.0.1');
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  coord.start();
  primary.server.emit('listening');
  loopback.server.emit('listening');

  assert.equal(fatal.calls.length, 0);
  assert.equal(timers.pending.size, 0);
  assert.deepEqual(coord.snapshot().map((e) => e.state), ['listening', 'listening']);
});

test('coordinator: primary EADDRNOTAVAIL + loopback listening → soft-degrade, slow retry scheduled, no exit', () => {
  const primary = makeFakeListener('primary', '100.64.0.1');
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    slowRetryMs: 30_000,
  });

  coord.start();
  // Primary's bind interface is gone.
  primary.server.emit('error', errCode('EADDRNOTAVAIL', 'no such addr'));
  loopback.server.emit('listening');

  assert.equal(fatal.calls.length, 0, 'must not call onFatal');
  const snap = coord.snapshot();
  assert.equal(snap.find((e) => e.id === 'primary').state, 'failed');
  assert.equal(snap.find((e) => e.id === 'primary').slowRetryScheduled, true);
  assert.equal(snap.find((e) => e.id === 'loopback-http').state, 'listening');
  assert.equal(timers.snapshot()[0], 30_000, 'slow retry uses configured delay');
  assert.ok(
    logger.messages.warn.some((m) => m.includes('EADDRNOTAVAIL')),
    'must warn about interface-missing'
  );
});

test('coordinator: slow retry binds successfully when interface returns and logs re-bound', () => {
  const primary = makeFakeListener('primary', '100.64.0.1');
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    slowRetryMs: 5_000,
  });

  coord.start();
  primary.server.emit('error', errCode('EADDRNOTAVAIL'));
  loopback.server.emit('listening');

  // Drive the slow retry timer
  const fired = timers.runNext();
  assert.equal(fired.delay, 5_000);
  // Slow retry calls server.listen() again — second call is the retry
  assert.equal(primary.server.listenCalls.length, 2);
  // This time the interface is back, so primary emits 'listening'
  primary.server.emit('listening');

  assert.equal(fatal.calls.length, 0);
  assert.equal(coord.snapshot().find((e) => e.id === 'primary').state, 'listening');
  assert.ok(
    logger.messages.log.some((m) => m.includes('re-bound')),
    'must log re-bound recovery message'
  );
});

test('coordinator: repeated interface-missing failures log the warning ONCE per outage (re-armed on recovery)', () => {
  const primary = makeFakeListener('primary', '100.64.0.1');
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    slowRetryMs: 30_000,
  });

  coord.start();
  loopback.server.emit('listening');

  // Interface goes missing and STAYS missing across several slow-retry rounds.
  primary.server.emit('error', errCode('EADDRNOTAVAIL'));
  for (let round = 0; round < 4; round++) {
    timers.runNext();                                       // fire the scheduled slow retry → re-listen
    primary.server.emit('error', errCode('EADDRNOTAVAIL')); // still down
  }

  assert.equal(
    logger.messages.warn.filter((m) => m.includes('EADDRNOTAVAIL')).length,
    1,
    'interface-missing must log exactly once per outage, not every retry tick'
  );
  assert.equal(
    logger.messages.error.filter((m) => m.includes('EADDRNOTAVAIL')).length,
    0,
    'must not re-log a failure error line on every retry tick'
  );
  assert.equal(fatal.calls.length, 0, 'must never fatal while a slow retry is pending');

  // Interface returns → recovery logs once and re-arms the one-shot warning.
  timers.runNext();
  primary.server.emit('listening');
  assert.ok(logger.messages.log.some((m) => m.includes('re-bound')), 'logs recovery once');

  // A NEW outage after recovery logs again (the flag was re-armed).
  primary.server.emit('error', errCode('EADDRNOTAVAIL'));
  assert.equal(
    logger.messages.warn.filter((m) => m.includes('EADDRNOTAVAIL')).length,
    2,
    'a fresh outage after recovery logs again'
  );
});

test('coordinator: both EADDRNOTAVAIL → no fatal, both have slow retries scheduled', () => {
  const primary = makeFakeListener('primary', '100.64.0.1');
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    slowRetryMs: 1000,
  });

  coord.start();
  primary.server.emit('error', errCode('EADDRNOTAVAIL'));
  loopback.server.emit('error', errCode('EADDRNOTAVAIL'));

  assert.equal(fatal.calls.length, 0, 'interface-missing must never fatal-exit');
  assert.equal(timers.pending.size, 2, 'one slow retry per listener');
  for (const e of coord.snapshot()) {
    assert.equal(e.state, 'failed');
    assert.equal(e.slowRetryScheduled, true);
  }
});

test('coordinator: EADDRINUSE on both listeners coalesces into ONE fast retry per round', () => {
  const primary = makeFakeListener('primary', '100.64.0.1');
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    fastRetryBaseMs: 100,
    maxFastAttempts: 3,
  });

  coord.start();
  primary.server.emit('error', errCode('EADDRINUSE'));
  loopback.server.emit('error', errCode('EADDRINUSE'));

  assert.equal(timers.pending.size, 1, 'second EADDRINUSE must NOT schedule a second timer');
  assert.equal(fatal.calls.length, 0);

  // Fire retry — both listeners get re-listened
  timers.runNext();
  assert.equal(primary.server.listenCalls.length, 2);
  assert.equal(loopback.server.listenCalls.length, 2);
});

test('fast-retry delay sequence is pinned across the retry-policy migration (linear: base*attempt)', () => {
  const primary = makeFakeListener('primary', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    fastRetryBaseMs: 1000,
    maxFastAttempts: 5,
  });

  coord.start();
  const observedDelays = [];
  for (let i = 0; i < 5; i++) {
    primary.server.emit('error', errCode('EADDRINUSE'));
    const fired = timers.runNext();
    observedDelays.push(fired.delay);
  }
  assert.deepEqual(observedDelays, [1000, 2000, 3000, 4000, 5000]);
});

test('coordinator: EADDRINUSE retries fail until limit, then fatal', () => {
  const primary = makeFakeListener('primary', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    fastRetryBaseMs: 10,
    maxFastAttempts: 3,
  });

  coord.start();
  for (let i = 0; i < 3; i++) {
    primary.server.emit('error', errCode('EADDRINUSE'));
    assert.equal(fatal.calls.length, 0, `should not fatal at retry ${i + 1}`);
    timers.runNext(); // fire the scheduled retry
  }
  // 4th failure — out of attempts
  primary.server.emit('error', errCode('EADDRINUSE'));
  assert.equal(fatal.calls.length, 1, 'must fatal after maxFastAttempts');
  assert.match(fatal.calls[0], /EADDRINUSE after 3 attempts/);
});

test('coordinator: permanent error + at least one listening → no fatal exit', () => {
  const primary = makeFakeListener('primary', '100.64.0.1');
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  coord.start();
  loopback.server.emit('listening');
  primary.server.emit('error', errCode('EACCES', 'permission denied'));

  assert.equal(fatal.calls.length, 0);
  assert.equal(coord.snapshot().find((e) => e.id === 'primary').state, 'failed');
  assert.equal(coord.snapshot().find((e) => e.id === 'loopback-http').state, 'listening');
});

test('coordinator: all listeners permanently fail with nothing pending → fatal', () => {
  const primary = makeFakeListener('primary', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  coord.start();
  primary.server.emit('error', errCode('EACCES'));

  assert.equal(fatal.calls.length, 1);
  assert.match(fatal.calls[0], /\[FATAL\] primary/);
});

test('coordinator: stop() cancels all pending timers and ignores further events', () => {
  const primary = makeFakeListener('primary', '100.64.0.1');
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger: makeRecordingLogger(),
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    slowRetryMs: 1000,
  });

  coord.start();
  primary.server.emit('error', errCode('EADDRNOTAVAIL'));
  assert.equal(timers.pending.size, 1);

  coord.stop();
  assert.equal(timers.pending.size, 0, 'pending slow retry must be cleared');

  // Further errors after stop() do nothing fatal
  loopback.server.emit('error', errCode('EACCES'));
  assert.equal(fatal.calls.length, 0);
});

test('coordinator: throws on empty/missing listeners array', () => {
  assert.throws(() => createListenerRetryCoordinator({ listeners: [] }), /non-empty listeners array/);
  assert.throws(() => createListenerRetryCoordinator({}), /non-empty listeners array/);
});

test('coordinator: synchronous throw from listen() routes through error handling', () => {
  const primary = makeFakeListener('primary', '100.64.0.1');
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  primary.server.listen = () => { throw errCode('EADDRNOTAVAIL', 'sync throw'); };
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    slowRetryMs: 5000,
  });

  coord.start();
  loopback.server.emit('listening');

  assert.equal(fatal.calls.length, 0, 'sync EADDRNOTAVAIL must not fatal-exit');
  assert.equal(coord.snapshot().find((e) => e.id === 'primary').slowRetryScheduled, true);
});

// ===========================================================================
// Boot-wedge outage: boot-repairs failure must not skip
// listener activation, a listener-less boot must self-heal, and
// clean exits must reclaim the WAL instead of leaving it at its high-water
// mark.
// ===========================================================================

// -- runGuardedBootSequence / clearStaleExitCodeIfServing --------------

test('a rejecting step does not skip listener activation (degradedListen default)', async () => {
  const order = [];
  const result = await runGuardedBootSequence([
    { name: 'db-owner', run: async () => { order.push('db-owner'); throw new Error('runBootRepairs timed out'); } },
    { name: 'media-store', run: async () => { order.push('media-store'); } },
    { name: 'listener-start', run: async () => { order.push('listener-start'); } },
  ], { degradedListen: true });

  assert.deepEqual(order, ['db-owner', 'media-store', 'listener-start'], 'every step still runs, including listener-start');
  assert.equal(result.degraded, true);
  assert.deepEqual(result.completed, ['media-store', 'listener-start']);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].name, 'db-owner');
});

test('exit code is cleared once the listener-start step completes despite an earlier failure', () => {
  let exitCode = 1; // simulates a stale process.exitCode left by some earlier failure
  const accessor = { get: () => exitCode, set: (code) => { exitCode = code; } };

  const clearedWhenServing = clearStaleExitCodeIfServing(['media-store', 'listener-start'], 'listener-start', accessor);
  assert.equal(clearedWhenServing, true);
  assert.equal(exitCode, 0, 'exit code must be reset once the listener actually started');

  exitCode = 1;
  const notClearedWhenNotServing = clearStaleExitCodeIfServing(['media-store'], 'listener-start', accessor);
  assert.equal(notClearedWhenNotServing, false);
  assert.equal(exitCode, 1, 'exit code must be left alone if the listener step never completed');

  exitCode = 0;
  const noOpWhenAlreadyClear = clearStaleExitCodeIfServing(['listener-start'], 'listener-start', accessor);
  assert.equal(noOpWhenAlreadyClear, false, 'no set() call needed when exit code is already falsy');
});

test('a failure in media-store or analysis-cache migration also does not skip listener-start', async () => {
  const order = [];
  const result = await runGuardedBootSequence([
    { name: 'db-owner', run: async () => { order.push('db-owner'); } },
    { name: 'media-store', run: async () => { order.push('media-store'); throw new Error('media store prep failed'); } },
    { name: 'analysis-cache-migration', run: async () => { order.push('analysis-cache-migration'); throw new Error('migration failed'); } },
    { name: 'listener-start', run: async () => { order.push('listener-start'); } },
  ], { degradedListen: true });

  assert.deepEqual(order, ['db-owner', 'media-store', 'analysis-cache-migration', 'listener-start']);
  assert.ok(result.completed.includes('listener-start'), 'listener-start must still run');
  assert.deepEqual(result.failures.map((f) => f.name), ['media-store', 'analysis-cache-migration']);
});

test('CTM_BOOT_DEGRADED_LISTEN=0 (degradedListen=false) restores fail-closed behavior', async () => {
  const order = [];
  await assert.rejects(
    runGuardedBootSequence([
      { name: 'db-owner', run: async () => { order.push('db-owner'); throw new Error('runBootRepairs timed out'); } },
      { name: 'media-store', run: async () => { order.push('media-store'); } },
      { name: 'listener-start', run: async () => { order.push('listener-start'); } },
    ], { degradedListen: false }),
    /boot step "db-owner" failed \(fail-closed boot\)/,
  );
  assert.deepEqual(order, ['db-owner'], 'later steps — including listener-start — must never run once the chain aborts');
});

test('runGuardedBootSequence: onStepStart/onStepFailure are called with step names in order', async () => {
  const started = [];
  const failed = [];
  await runGuardedBootSequence([
    { name: 'a', run: async () => {} },
    { name: 'b', run: async () => { throw new Error('boom'); } },
    { name: 'c', run: async () => {} },
  ], {
    degradedListen: true,
    onStepStart: (name) => started.push(name),
    onStepFailure: (name, error) => failed.push({ name, message: error.message }),
  });
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.deepEqual(failed, [{ name: 'b', message: 'boom' }]);
});

// -- background retry backoff schedule ----------------------------------

test('nextBootRepairsRetryDelayMs: returns the configured backoff, then null once exhausted', () => {
  assert.equal(nextBootRepairsRetryDelayMs(1), BOOT_REPAIRS_RETRY_DELAYS_MS[0]);
  assert.equal(nextBootRepairsRetryDelayMs(2), BOOT_REPAIRS_RETRY_DELAYS_MS[1]);
  assert.equal(nextBootRepairsRetryDelayMs(3), BOOT_REPAIRS_RETRY_DELAYS_MS[2]);
  assert.equal(nextBootRepairsRetryDelayMs(4), null, 'exhausted after the configured attempts');
  assert.equal(nextBootRepairsRetryDelayMs(0), null, 'attempt must be >= 1');
  assert.equal(nextBootRepairsRetryDelayMs(-1), null);
  assert.equal(nextBootRepairsRetryDelayMs(1.5), null, 'attempt must be an integer');
});

// -- createBootListenerWatchdog ------------------------------------------

test('watchdog force-exits (injected exit fn) when no listener bound before the deadline', () => {
  const timers = makeFakeTimers();
  const exitCalls = [];
  const logger = makeRecordingLogger();
  createBootListenerWatchdog({
    deadlineMs: 45_000,
    logger,
    exit: (code) => exitCalls.push(code),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    isShuttingDown: () => false,
    getStage: () => 'db-owner',
  });

  timers.runNext(); // fire the deadline timer — no markListening() was ever called

  assert.deepEqual(exitCalls, [1], 'must call the injected exit(1) — never the real process.exit in a test');
  assert.ok(logger.messages.error.some((m) => m.includes('boot-watchdog') && m.includes('db-owner')),
    'must log a loud, greppable line naming the last boot stage reached');
});

test('watchdog does not fire once a listener has bound', () => {
  const timers = makeFakeTimers();
  const exitCalls = [];
  const watchdog = createBootListenerWatchdog({
    deadlineMs: 45_000,
    logger: makeRecordingLogger(),
    exit: (code) => exitCalls.push(code),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  watchdog.markListening();
  assert.equal(timers.pending.size, 0, 'markListening() must clear the armed timer');
  timers.runAll(); // no-op: nothing pending
  assert.deepEqual(exitCalls, []);
});

test('watchdog does not fire while an intentional shutdown/restart is in progress', () => {
  const timers = makeFakeTimers();
  const exitCalls = [];
  let shuttingDown = false;
  createBootListenerWatchdog({
    deadlineMs: 45_000,
    logger: makeRecordingLogger(),
    exit: (code) => exitCalls.push(code),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    isShuttingDown: () => shuttingDown,
  });

  shuttingDown = true;
  timers.runNext(); // deadline fires, but a shutdown/restart is already in flight

  assert.deepEqual(exitCalls, [], 'must not force-exit during an intentional shutdown/restart');
});

test('watchdog: cancel() clears the timer without exiting', () => {
  const timers = makeFakeTimers();
  const exitCalls = [];
  const watchdog = createBootListenerWatchdog({
    deadlineMs: 45_000,
    logger: makeRecordingLogger(),
    exit: (code) => exitCalls.push(code),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  watchdog.cancel();
  assert.equal(timers.pending.size, 0);
});

test('resolveBootListenerDeadlineMs: default, floor, and override behavior', () => {
  assert.equal(resolveBootListenerDeadlineMs(undefined), DEFAULT_BOOT_LISTENER_DEADLINE_MS);
  assert.equal(resolveBootListenerDeadlineMs('not-a-number'), DEFAULT_BOOT_LISTENER_DEADLINE_MS);
  assert.equal(resolveBootListenerDeadlineMs('0'), DEFAULT_BOOT_LISTENER_DEADLINE_MS, 'non-positive falls back to default');
  assert.equal(resolveBootListenerDeadlineMs('-5000'), DEFAULT_BOOT_LISTENER_DEADLINE_MS);
  assert.equal(resolveBootListenerDeadlineMs('1000'), MIN_BOOT_LISTENER_DEADLINE_MS, 'below the floor clamps to the floor');
  assert.equal(resolveBootListenerDeadlineMs('200000'), 200_000, 'an explicit override above the floor is honored');
});

// -- runBoundedCheckpointWithFallback ------------------------------------

test('primary (TRUNCATE) checkpoint completing in time never runs the fallback', async () => {
  const timers = makeFakeTimers();
  let fallbackCalls = 0;
  const result = await runBoundedCheckpointWithFallback({
    label: 'shutdown',
    timeoutMs: 2000,
    runPrimary: async () => 'truncate-ok',
    runFallback: async () => { fallbackCalls += 1; },
    logger: makeRecordingLogger(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  assert.deepEqual(result, { mode: 'primary', reason: 'ok' });
  assert.equal(fallbackCalls, 0);
  assert.equal(timers.pending.size, 0, 'the race timeout timer must be cleared once the primary settles');
});

test('a slow primary checkpoint times out and falls back to PASSIVE', async () => {
  const timers = makeFakeTimers();
  let fallbackCalls = 0;
  let releasePrimary;
  const hungPrimary = new Promise((resolve) => { releasePrimary = resolve; });
  const logger = makeRecordingLogger();

  const pending = runBoundedCheckpointWithFallback({
    label: 'restart',
    timeoutMs: 2000,
    runPrimary: () => hungPrimary,
    runFallback: async () => { fallbackCalls += 1; },
    logger,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });

  timers.runNext(); // fire the bound before the primary ever settles
  const result = await pending;

  assert.deepEqual(result, { mode: 'fallback', reason: 'timeout' });
  assert.equal(fallbackCalls, 1);
  assert.ok(logger.messages.warn.some((m) => m.includes('exceeded') && m.includes('falling back')));
  assert.ok(logger.messages.log.some((m) => m.includes('fallback checkpoint completed (reason=timeout)')));
  releasePrimary('truncate-eventually-ok'); // let the hung primary settle so it can't leak into another test
});

test('a rejecting primary checkpoint falls back to PASSIVE', async () => {
  const timers = makeFakeTimers();
  let fallbackCalls = 0;
  const logger = makeRecordingLogger();
  const result = await runBoundedCheckpointWithFallback({
    label: 'shutdown',
    timeoutMs: 2000,
    runPrimary: async () => { throw new Error('TRUNCATE checkpoint admission denied: reader gap unmet'); },
    runFallback: async () => { fallbackCalls += 1; },
    logger,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  assert.deepEqual(result, { mode: 'fallback', reason: 'error' });
  assert.equal(fallbackCalls, 1);
  assert.ok(logger.messages.error.some((m) => m.includes('primary checkpoint failed')));
  assert.ok(logger.messages.log.some((m) => m.includes('fallback checkpoint completed (reason=error)')));
});

test('runBoundedCheckpointWithFallback: a missing/no-op fallback does not throw', async () => {
  const timers = makeFakeTimers();
  const result = await runBoundedCheckpointWithFallback({
    label: 'shutdown',
    timeoutMs: 2000,
    runPrimary: async () => { throw new Error('boom'); },
    logger: makeRecordingLogger(),
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
  });
  assert.equal(result.mode, 'fallback');
});

// -- Source-text wiring checks (server.js is too large/side-effectful to
// require() in a test — see tests/main-write-owner-migration.test.js
// for the established precedent of asserting on literal source text instead)
// -------------------------------------------------------------------------

test('boot repairs run only after serving-critical startup and restore settle', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

  const ownerStart = source.indexOf('function _prepareDbOwnerAndArm()');
  const ownerEnd = source.indexOf('const mobileNotifications', ownerStart);
  assert.ok(ownerStart >= 0 && ownerEnd > ownerStart, '_prepareDbOwnerAndArm region must exist');
  const ownerRegion = source.slice(ownerStart, ownerEnd);
  assert.doesNotMatch(ownerRegion, /runBootRepairs/,
    'serving-critical DB owner setup must never dispatch non-cooperative repairs');

  const repairsStart = source.indexOf('function _startBootRepairsAfterServing(');
  const repairsEnd = source.indexOf('function _prepareDbOwnerAndArm()', repairsStart);
  assert.ok(repairsStart >= 0 && repairsEnd > repairsStart,
    'post-serving repair dispatcher must exist before DB owner setup');
  const repairsRegion = source.slice(repairsStart, repairsEnd);
  assert.match(repairsRegion, /worker\.request\('runBootRepairs'/,
    'the post-serving dispatcher owns the initial repair request');
  assert.match(repairsRegion, /_scheduleBootRepairsRetry\(worker\)/,
    'failed post-serving repairs retain bounded background retry');

  const resumeStart = source.indexOf('function _resumeShadowAfterBoot(');
  const resumeEnd = source.indexOf('const _shadowBootSafetyMs', resumeStart);
  assert.ok(resumeStart >= 0 && resumeEnd > resumeStart, '_resumeShadowAfterBoot region must exist');
  assert.match(source.slice(resumeStart, resumeEnd), /_startBootRepairsAfterServing\(reason\)/,
    'repairs must start only when the serving/restore window settles');

  const restoreErrorStart = source.indexOf("console.error('[restore] startup restore failed:'");
  const restoreErrorEnd = source.indexOf('// Check for updates on startup', restoreErrorStart);
  assert.ok(restoreErrorStart >= 0 && restoreErrorEnd > restoreErrorStart,
    'restore failure handler region must exist');
  assert.match(source.slice(restoreErrorStart, restoreErrorEnd), /_resumeShadowAfterBoot\('restore-error'\)/,
    'restore failure must release deferred maintenance without waiting for the safety timer');
});

// Locates the EXACT source of the `checkpointWal` step inside _fatalShutdown()'s
// `void _runFatalShutdownWithDeadline({ ... }, { deadlineMs, ... })` call, by parsing the extracted function text with
// acorn and reading the real node offsets -- never by scanning for a neighbouring literal.
// _fatalShutdown() also drains owner writes with an UNRELATED `timeoutMs: 1000`, so the
// fatal checkpoint's 1000ms assertion may only be made against this callback. Deliberately
// not a generic AST walker: every node shape it depends on is asserted before any offset is
// sliced, so a restructure of the call fails loudly instead of silently matching less.
function fatalCheckpointWalSource(fatalFunctionText) {
  const parsed = acorn.parse(fatalFunctionText, { ecmaVersion: 'latest' });
  assert.equal(parsed.body.length, 1, '_fatalShutdown source must parse to exactly one top-level statement');
  const declaration = parsed.body[0];
  assert.equal(declaration.type, 'FunctionDeclaration', '_fatalShutdown source must be a function declaration');
  assert.equal(declaration.id && declaration.id.name, '_fatalShutdown');

  const fatalCalls = declaration.body.body.filter((statement) => statement.type === 'ExpressionStatement'
    && statement.expression.type === 'UnaryExpression'
    && statement.expression.operator === 'void'
    && statement.expression.argument.type === 'CallExpression'
    && statement.expression.argument.callee.type === 'Identifier'
    && statement.expression.argument.callee.name === '_runFatalShutdownWithDeadline');
  assert.equal(fatalCalls.length, 1, '_fatalShutdown must directly `void _runFatalShutdownWithDeadline({...}, {...})` exactly once');

  const callArguments = fatalCalls[0].expression.argument.arguments;
  assert.equal(callArguments.length, 2, '_runFatalShutdownWithDeadline must be called with the steps options and the deadline options');
  assert.equal(callArguments[0].type, 'ObjectExpression', '_runFatalShutdownSteps options must be an object literal');
  const checkpointWal = callArguments[0].properties.find((property) => property.type === 'Property'
    && property.computed === false && property.kind === 'init'
    && property.key.type === 'Identifier' && property.key.name === 'checkpointWal');
  assert.ok(checkpointWal, 'the fatal-shutdown options object must declare a direct checkpointWal property');
  assert.equal(checkpointWal.value.type, 'ArrowFunctionExpression',
    'the checkpointWal step must be the inline arrow that requests the fatal checkpoint');
  return fatalFunctionText.slice(checkpointWal.value.start, checkpointWal.value.end);
}

test('clean shutdown and restart request TRUNCATE via _checkpointWalOnCleanExit; fatal-shutdown still requests PASSIVE', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');

  // The clean paths must no longer inline a PASSIVE checkpoint — both must
  // go through the shared, bounded-with-fallback helper. A later change
  // moved the checkpoint
  // call itself behind a further seam, _closeDbForProcessExit( -- shutdown()
  // and apiRestartCtm() now call THAT, and _closeDbForProcessExit( in turn
  // injects _checkpointWalOnCleanExit as its `checkpoint` step (asserted
  // separately below), so the TRUNCATE-with-PASSIVE-fallback guarantee this
  // test exists to protect is unchanged -- only which call site names the
  // checkpoint helper moved.
  //
  // Each region below is the EXACT full named function source, via the shared
  // extractFunctionSource() helper -- never a fixed character window off the declaration,
  // which silently stops covering the call it exists to protect (or silently starts pulling
  // in the next function) the moment anything above the call site grows. A missing or
  // renamed function throws out of the helper here rather than leaving an empty region that
  // quietly stops asserting anything.
  const serverFunction = (name) => extractFunctionSource(source, name, { kind: 'function' }).text;

  const shutdownRegion = serverFunction('shutdown');
  assert.match(shutdownRegion, /_closeDbForProcessExit\('shutdown'\)/,
    'shutdown() must checkpoint via the _closeDbForProcessExit( door (which injects _checkpointWalOnCleanExit)');
  assert.doesNotMatch(shutdownRegion, /_checkpointWalOrThrowBackground\('PASSIVE'\)/,
    'shutdown() must not directly request a PASSIVE checkpoint anymore');

  // The restart teardown -- and with it
  // this checkpointing step -- moved into restartCtmInProcess(), the in-process primitive the HTTP
  // door and the self-restart watchdog now share. Same door, same TRUNCATE-with-PASSIVE-fallback
  // property; the declaration that owns the call changed.
  const restartRegion = serverFunction('restartCtmInProcess');
  assert.match(restartRegion, /_closeDbForProcessExit\('restart'\)/,
    'restart() must checkpoint via the _closeDbForProcessExit( door (which injects _checkpointWalOnCleanExit)');
  assert.doesNotMatch(restartRegion, /_checkpointWalOrThrowBackground\('PASSIVE'\)/,
    'restart() must not directly request a PASSIVE checkpoint anymore');

  // The door itself must inject _checkpointWalOnCleanExit as its checkpoint step -- this is
  // what makes the two assertions above still mean "TRUNCATE, bounded, with PASSIVE
  // fallback" rather than just "some checkpoint, somehow".
  const doorRegion = serverFunction('_closeDbForProcessExit');
  assert.match(doorRegion, /checkpoint:\s*_checkpointWalOnCleanExit/,
    '_closeDbForProcessExit( must inject _checkpointWalOnCleanExit as its checkpoint step');

  // _checkpointWalOnCleanExit itself must request TRUNCATE as its primary mode.
  const helperRegion = serverFunction('_checkpointWalOnCleanExit');
  assert.match(helperRegion, /_checkpointWalOrThrowBackground\('TRUNCATE'\)/);
  assert.match(helperRegion, /_checkpointWalBackground\('PASSIVE'/, 'fallback must request PASSIVE');

  // The fatal-shutdown path is explicitly out of scope here — it must
  // keep requesting PASSIVE with its existing 1000ms timeout, unchanged. Scoped to EXACTLY
  // the real checkpointWal callback (located through the AST above), so the unrelated
  // `drainOwnerWrites` timeoutMs: 1000 in the same function cannot satisfy it.
  const fatalRegion = fatalCheckpointWalSource(serverFunction('_fatalShutdown'));
  assert.match(fatalRegion, /mode:\s*'PASSIVE'/, 'fatal-shutdown must still request PASSIVE');
  assert.match(fatalRegion, /cause:\s*'fatal-shutdown'/);
  assert.match(fatalRegion, /timeoutMs:\s*1000/, 'fatal-shutdown checkpoint timeout must remain 1000ms');
  assert.doesNotMatch(fatalRegion, /drainOwnerWrites/,
    'the fatal checkpoint assertions must be scoped to the checkpointWal callback, not the whole _fatalShutdown()');
});

test('kill switches default ON in source (never gated to "=== \'1\'" or plist/.env enablement)', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /process\.env\.CTM_BOOT_DEGRADED_LISTEN\s*!==\s*'0'/,
    'CTM_BOOT_DEGRADED_LISTEN must be default-on (opt-out via \'0\'), never default-off');
  assert.match(source, /process\.env\.CTM_BOOT_LISTENER_WATCHDOG\s*!==\s*'0'/,
    'CTM_BOOT_LISTENER_WATCHDOG must be default-on (opt-out via \'0\'), never default-off');
  assert.doesNotMatch(source, /CTM_BOOT_DEGRADED_LISTEN\s*===\s*'1'/);
  assert.doesNotMatch(source, /CTM_BOOT_LISTENER_WATCHDOG\s*===\s*'1'/);
});

test('watchdog is wired to real process.exit semantics (createBootListenerWatchdog, real listener servers)', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /createBootListenerWatchdog\(\{/);
  assert.match(source,
    /_bootWatchedListener\.server\.once\('listening',[\s\S]{0,180}_hasBootListenerBound\s*=\s*true;[\s\S]{0,180}_bootListenerWatchdog\?\.markListening\(\);/,
    'the real listening event must mark both serving readiness and the watchdog');
});

test('apiRestartCtm enforces guardApiRestart before any ledgering/quiesce work', () => {
  // A bare restart request must be rejected before
  // ledgerRestartAttempt (which begins the accepted-path receipt) or the
  // guard-blocked-sessions branch ever run. Source-region assertion, same
  // pattern as the source-text checks above -- apiRestartCtm's process-shutdown dependency
  // surface is too large to boot for a live-request unit test.
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.ok(source.indexOf('function apiRestartCtm(') >= 0, 'apiRestartCtm() must exist');
  // The exact function bodies, not a fixed character window off the declaration: comments added above
  // the ledger call pushed it past a 700-char window (see the harness control).
  //
  // The restart path is now two
  // declarations -- apiRestartCtm() is the HTTP door and keeps guardApiRestart() first, and
  // restartCtmInProcess() is the in-process primitive that ledgers the attempt and then acts. Both
  // are the accepted path, and they are concatenated in the order the process runs them (the door
  // guards, then calls the primitive), so `guardIndex < ledgerIndex` still means exactly what
  // it says: the request is rejected before any accepted-path work -- ledgering included -- begins.
  const restartRegion = extractFunctionSource(source, 'apiRestartCtm', { kind: 'function' }).text
    + extractFunctionSource(source, 'restartCtmInProcess', { kind: 'function' }).text;
  const guardIndex = restartRegion.indexOf('guardApiRestart(');
  const ledgerIndex = restartRegion.indexOf('ledgerRestartAttempt(');
  assert.ok(guardIndex >= 0, 'apiRestartCtm must call guardApiRestart');
  assert.ok(ledgerIndex >= 0, 'apiRestartCtm must still call ledgerRestartAttempt on the accepted path');
  assert.ok(guardIndex < ledgerIndex, 'guardApiRestart must run BEFORE ledgerRestartAttempt (reject before any accepted-path work)');
});

test('harness control: extractFunctionSource stays bounded past a long synthetic comment and never passes through a following function', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const shutdown = extractFunctionSource(source, 'shutdown', { kind: 'function' });
  const shutdownDoor = /_closeDbForProcessExit\('shutdown'\)/;
  assert.ok(shutdown.text.includes("_closeDbForProcessExit('shutdown')"),
    'the real shutdown() must still name the _closeDbForProcessExit( door before the mutation below');

  // Positive control: pad the first statement of the real shutdown() body with a 20k-char
  // comment. A fixed character window off the declaration no longer reaches the checkpoint
  // call (it sits ~20k chars further in) and would instead have stopped covering the very
  // call this file exists to protect; exact function extraction is unaffected.
  const bodyOpen = source.indexOf('{', shutdown.start);
  assert.ok(bodyOpen > shutdown.start && bodyOpen < shutdown.end,
    'shutdown() must open its body inside the extracted function source');
  const padded = `${source.slice(0, bodyOpen + 1)}\n  /* ${'c'.repeat(20000)} */${source.slice(bodyOpen + 1)}`;
  const paddedShutdown = extractFunctionSource(padded, 'shutdown', { kind: 'function' }).text;
  assert.ok(paddedShutdown.length > 20000, 'the extracted function must span the inserted comment');
  assert.match(paddedShutdown, shutdownDoor,
    'the exact checkpoint call must still be reached through the 20k-char leading comment');
  assert.doesNotMatch(paddedShutdown, /_runFatalShutdownSteps/,
    'extraction must stop at shutdown()\'s own closing brace, not run on into the next function');

  // Negative control: with the checkpoint call replaced by a distinct sentinel inside the
  // extracted function and the ORIGINAL call appended in a neighbouring function, the
  // shutdown extraction must not match the original pattern -- i.e. the positive control
  // above cannot be satisfied by spilling over into whatever function follows shutdown().
  const sentinel = "_checkpointSentinel('shutdown-not-in-shutdown')";
  const mutatedShutdown = shutdown.text.replace(/_closeDbForProcessExit\('shutdown'\)/g, sentinel);
  assert.ok(!mutatedShutdown.includes("_closeDbForProcessExit('shutdown')"),
    'the sentinel replacement must remove every original checkpoint call from shutdown()');
  const neighbour = "\nfunction _checkpointNeighbourAfterShutdown() {\n  return _closeDbForProcessExit('shutdown');\n}\n";
  const mutatedExtracted = extractFunctionSource(`${mutatedShutdown}${neighbour}`, 'shutdown', { kind: 'function' }).text;
  assert.match(mutatedExtracted, /_checkpointSentinel\('shutdown-not-in-shutdown'\)/,
    'the extracted region must be the mutated shutdown() itself');
  assert.doesNotMatch(mutatedExtracted, shutdownDoor,
    'the neighbouring function\'s identical call must not leak into shutdown()\'s extraction');
  assert.doesNotMatch(mutatedExtracted, /_checkpointNeighbourAfterShutdown/,
    'extraction must end at shutdown()\'s closing brace, not swallow the following function');
});

// --- Ingress entries ------------------------------------
// Only the PURE half lives in the unit tier: buildCtmListenerConfigs is a pure function, so
// building one entry per REGISTERED plugin listener is all this file covers — with a fixture
// plugin, never a named one. Everything filesystem- or socket-shaped (the 0700/0600 posture, the
// uid seams, the coordinator's `path` bind) belongs to the integration tier, inside the plugin
// package whose listener needs a real socket.

test('buildCtmListenerConfigs appends an ingress entry only for a non-empty path', (t) => {
  const path = require('node:path');
  const { dataDir } = loadIngressFixtureListener(t);
  const without = buildCtmListenerConfigs({ host: '127.0.0.1', port: 3456, tlsEnabled: false, dataDir });
  assert.equal(without.some((l) => l.ingress), false, 'pluginIngress off -> no ingress entry');
  for (const off of [false, 0, '', null, undefined]) {
    const configs = buildCtmListenerConfigs({ host: '127.0.0.1', port: 3456, tlsEnabled: false, pluginIngress: off, dataDir });
    assert.equal(configs.some((l) => l.ingress), false, `pluginIngress=${JSON.stringify(off)}`);
  }
  const withIngress = buildCtmListenerConfigs({
    host: '127.0.0.1',
    port: 3456,
    tlsEnabled: false,
    pluginIngress: true,
    dataDir,
  });
  assert.deepEqual(withIngress[withIngress.length - 1], {
    id: 'ingress:fixture-edge:edge',
    path: path.join(dataDir, 'edge', 'ingress.sock'),
    scheme: 'http',
    secure: false,
    ingress: { pluginId: 'fixture-edge', listenerId: 'edge' },
  }, 'a plugin listener is one ingress entry like any other: `path`, never host/port, never secure');
  // The primary and loopback entries are untouched by the addition.
  assert.deepEqual(withIngress.slice(0, 1), [{
    id: 'primary', host: '127.0.0.1', port: 3456, scheme: 'http', secure: false,
  }], 'the primary entry stays first and unchanged');
});

// --- A bound relay-ingress socket is not "CTM is serving" -------------
// Added a relay-ingress Unix-socket listener that binds whenever relay is enabled
// (the default). That socket carries only relay traffic, so it must never count as a
// client-serving listener: a dead primary port has to stay fatal, or launchd (KeepAlive)
// never respawns a live-but-unreachable CTM.
//
// The relay entry is a plain config object carrying the generic `ingress` mark; its fake server is
// attached only AFTER the coordinator is constructed, so the constructor's attachIngressListener()
// hook is skipped. That hook does real filesystem/hostname-watch work and belongs to the
// integration tier (tests-integration/relay-ingress.test.js); the fatality classification under
// test depends only on the entry's `ingress` mark.
function makeFakeRelayListener(path) {
  return { id: 'ingress:relay:ingress', path, scheme: 'http', secure: false, ingress: { pluginId: 'relay', listenerId: 'ingress' } };
}

function attachFakeServer(listener) {
  const server = new EventEmitter();
  server.listenCalls = [];
  server.listen = (p) => { server.listenCalls.push(p); return server; };
  listener.server = server;
  return server;
}

test('a bound relay-ingress socket does not mask a dead primary port', () => {
  const primary = makeFakeListener('primary', '127.0.0.1');
  const relay = makeFakeRelayListener('/tmp/ctm-test-relay/ingress.sock');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, relay],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    fastRetryBaseMs: 10,
    maxFastAttempts: 3,
  });
  const relayServer = attachFakeServer(relay);

  coord.start();
  relayServer.emit('listening'); // relay socket binds — must NOT count as CTM serving

  for (let i = 0; i < 3; i++) {
    primary.server.emit('error', errCode('EADDRINUSE'));
    assert.equal(fatal.calls.length, 0, `must not fatal at retry ${i + 1}`);
    timers.runNext();
  }
  primary.server.emit('error', errCode('EADDRINUSE')); // out of fast attempts

  assert.equal(fatal.calls.length, 1, 'a bound relay-ingress socket must never keep a dead primary non-fatal');
  assert.match(fatal.calls[0], /\[FATAL\] primary listener 127\.0\.0\.1:3456: EADDRINUSE after 3 attempts/);
  assert.ok(
    !logger.messages.error.some((m) => m.includes('continuing on other listener(s).')),
    'the relay socket alone must not print "continuing on other listener(s)"'
  );
});

test('a non-relay second listener still soft-degrades a dead primary port', () => {
  const primary = makeFakeListener('primary', '100.64.0.1'); // non-loopback host
  const loopback = makeFakeListener('loopback-http', '127.0.0.1');
  const relay = makeFakeRelayListener('/tmp/ctm-test-relay-b/ingress.sock');
  const timers = makeFakeTimers();
  const fatal = makeFatalSink();
  const logger = makeRecordingLogger();
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback, relay],
    logger,
    onFatal: fatal.onFatal,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    fastRetryBaseMs: 10,
    maxFastAttempts: 3,
  });
  const relayServer = attachFakeServer(relay);

  coord.start();
  loopback.server.emit('listening'); // a real client-serving listener is up
  relayServer.emit('listening');

  for (let i = 0; i < 3; i++) {
    primary.server.emit('error', errCode('EADDRINUSE'));
    timers.runNext();
  }
  primary.server.emit('error', errCode('EADDRINUSE'));

  assert.equal(fatal.calls.length, 0, 'a client-serving listener is up — soft-degrade, never exit');
  assert.ok(
    logger.messages.error.some((m) => m.includes('continuing on other listener(s).')),
    'the loopback listener still serving must produce the "continuing on other listener(s)" line'
  );
});

test('the boot watchdog is armed only by non-ingress listeners (server.js wiring)', () => {
  // The watchdog decision core (createBootListenerWatchdog) needs no change: it is a one-shot
  // latch and server.js chooses which 'listening' events arm it, so the ingress filter belongs in
  // that wiring loop. Asserted at the source level, same pattern as the B2 wiring test above —
  // booting server.js to observe launchd respawn behaviour is out of reach for a unit test.
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const loopStart = source.indexOf('for (const _bootWatchedListener of _listenerServers)');
  assert.ok(loopStart >= 0, 'the boot-watchdog wiring loop must exist');
  const loopRegion = source.slice(loopStart, loopStart + 400);
  assert.match(loopRegion, /for \(const _bootWatchedListener of _listenerServers\) \{ if \(_bootWatchedListener\.ingress\) continue;/,
    'server.js must skip every ingress entry when arming the boot watchdog (the check is generic, not `=== \'relay\'`)');
  assert.ok(
    loopRegion.indexOf('_bootWatchedListener.ingress)') < loopRegion.indexOf("once('listening'"),
    'the ingress guard must precede the arming callback it protects'
  );
  assert.ok(loopRegion.includes('_bootListenerWatchdog?.markListening()'),
    'the arming callback must still mark the watchdog for client-serving listeners');
});

// --- Core binds plugin ingress listeners --------
// A fixture plugin registers one ingress listener through the generic API (that is the
// only way a listener arrives). The unit tier stays pure — buildCtmListenerConfigs only builds
// config objects, and no socket is bound — and every path lives under a mkdtemp dataDir.

const silentLogger = { log() {}, warn() {}, error() {} };

// `socketPathBody` is the body of the fixture listener's socketPath(ctx); ctx = { dataDir }.
function loadIngressFixtureListener(t, { id = 'fixture-edge', listenerId = 'edge', socketPathBody = "return require('node:path').join(ctx.dataDir, 'edge', 'ingress.sock');" } = {}) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const pluginHost = require('@memda/shared/plugin-host');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ingress-plugin-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-ingress-data-'));
  // The manifest value in package.json is required (the module export alone is not enough).
  fs.writeFileSync(path.join(dir, 'package.json'),
    JSON.stringify({ name: id, version: '1.0.0', main: 'index.js', memda: { plugin: true, apiVersion: 1 } }));
  fs.writeFileSync(path.join(dir, 'index.js'), `module.exports = { id: ${JSON.stringify(id)}, apiVersion: 1, activate(api) {
  api.ingress.registerListener({
    id: ${JSON.stringify(listenerId)},
    socketPath: (ctx) => { ${socketPathBody} },
    fsPolicy: { dirMode: 0o700, socketMode: 0o600, ownerOnly: true },
    trust: { host: () => '', clientIp: 'xff-first', scheme: 'https', originMustMatchHost: true, stepUpRequired: true, notLoopback: true },
    markerHeader: 'x-ctm-ingress-fixture',
  });
} };`);
  // `force: true` resets the host, so this load names the fixture dir and nothing else: `repoRoot`
  // and `home` both stay the fixture dir, so no in-tree plugin is activated and the file is
  // independent of the plugins/ directory's contents.
  pluginHost.loadPlugins({
    host: 'ctm',
    env: { MEMDA_PLUGINS: dir },
    home: dir,
    repoRoot: dir,
    logger: silentLogger,
    force: true,
  });
  t.after(() => {
    pluginHost.resetPluginHost();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dir, dataDir, pluginHost };
}

test('buildCtmListenerConfigs binds every registered ingress listener', (t) => {
  const path = require('node:path');
  const { dataDir, pluginHost } = loadIngressFixtureListener(t);
  const fixtureSock = path.join(dataDir, 'edge', 'ingress.sock');
  assert.deepEqual(pluginHost.listIngressListeners().map((l) => `${l.pluginId}:${l.id}`).sort(),
    ['fixture-edge:edge']);

  const configs = buildCtmListenerConfigs({ host: '127.0.0.1', port: 3456, tlsEnabled: false, pluginIngress: true, dataDir });

  assert.deepEqual(configs.filter((l) => l.ingress).map((l) => l.id), ['ingress:fixture-edge:edge'],
    'every registered listener is bound, and nothing else');
  assert.deepEqual(
    configs.find((l) => l.id === 'ingress:fixture-edge:edge'),
    { id: 'ingress:fixture-edge:edge', path: fixtureSock, scheme: 'http', secure: false, ingress: { pluginId: 'fixture-edge', listenerId: 'edge' } },
    'a plugin listener is identified by its {pluginId, listenerId} mark'
  );
  assert.deepEqual(configs[0], { id: 'primary', host: '127.0.0.1', port: 3456, scheme: 'http', secure: false });
});

test('a plugin listener whose socketPath resolves outside dataDir is skipped', (t) => {
  const path = require('node:path');
  const outside = path.join(require('node:os').tmpdir(), 'ctm-ingress-outside', 'ingress.sock');
  const { dataDir } = loadIngressFixtureListener(t, {
    id: 'fixture-out', listenerId: 'out',
    socketPathBody: `return ${JSON.stringify(outside)};`,
  });

  const configs = buildCtmListenerConfigs({ host: '127.0.0.1', port: 3456, tlsEnabled: false, pluginIngress: true, dataDir });

  assert.equal(configs.some((l) => l.id === 'ingress:fixture-out:out'), false, 'no entry for an out-of-dataDir socket');
  assert.equal(configs.some((l) => l.path === outside), false);
  assert.deepEqual(configs.filter((l) => l.ingress), [], 'a skipped listener contributes no entry at all');
});

test("a plugin listener whose socketPath returns '' is skipped (disabled)", (t) => {
  const { dataDir } = loadIngressFixtureListener(t, {
    id: 'fixture-off', listenerId: 'off',
    socketPathBody: "return '';",
  });

  const configs = buildCtmListenerConfigs({ host: '127.0.0.1', port: 3456, tlsEnabled: false, pluginIngress: true, dataDir });

  assert.equal(configs.some((l) => l.id === 'ingress:fixture-off:off'), false);
  assert.deepEqual(configs.filter((l) => l.ingress), [], 'a disabled listener contributes no entry at all');
});

test('pluginIngress:false binds no ingress listener at all, even with plugins registered', (t) => {
  const { dataDir, pluginHost } = loadIngressFixtureListener(t);
  assert.equal(pluginHost.listIngressListeners().length > 0, true, 'the fixture plugin is registered');

  const configs = buildCtmListenerConfigs({ host: '127.0.0.1', port: 3456, tlsEnabled: false, pluginIngress: false, dataDir });

  assert.deepEqual(configs.filter((l) => l.ingress || l.path), []);
});

// runBootRepairs is a cooperative,
// resumable slice chain — one dispatch is at most 250 ms plus the unit it was in, a caller-side
// timeout never stacks a second run, and all four families complete across slices. Seams
// `_runBootRepairSlice` (workers/db-owner-worker/parts/02-run-op.js) / `_runBootRepairSlices` (06-run-ctm.js).

// A fresh cross-slice pass state, so a test never shares the worker's module-level singleton.
const freshBootRepairProgress = () => ({ completedFamilies: new Set(), pendingResult: {}, slice: 0 });

test('one runBootRepairs dispatch runs at most the slice budget plus one unit', () => {
  const { _runBootRepairSlice } = require('../workers/db-owner-worker/parts/02-run-op');
  let clock = 0;
  const ran = [];
  const units = Array.from({ length: 10 }, (_value, index) => ({
    key: `u${index}`,
    run: () => { ran.push(index); clock += 100; return index; },
  }));

  const slice = _runBootRepairSlice({ units, sliceMs: 250, now: () => clock, progress: freshBootRepairProgress() });

  // 100 ms units under a 250 ms budget: three run (300 ms elapsed), and a fourth never starts.
  assert.equal(slice.units, 3, 'exactly the units that fit the budget, plus the one it was in');
  assert.deepEqual(ran, [0, 1, 2]);
  assert.equal(slice.done, false);
  assert.deepEqual(slice.cursor, { family: 3 });
});

test('a single slow unit still runs exactly once and the dispatch stops right after it', () => {
  const { _runBootRepairSlice } = require('../workers/db-owner-worker/parts/02-run-op');
  let clock = 0;
  const units = [
    { key: 'slow', run: () => { clock += 10_000; return 'slow'; } }, // 40x the slice budget
    { key: 'next', run: () => { clock += 1; return 'next'; } },
  ];

  const slice = _runBootRepairSlice({ units, sliceMs: 250, now: () => clock, progress: freshBootRepairProgress() });

  assert.equal(slice.units, 1, 'the in-flight unit is never abandoned mid-unit');
  assert.deepEqual(slice.result, { slow: 'slow' });
  assert.equal(slice.done, false);
  assert.deepEqual(slice.cursor, { family: 1 });
});

test('shouldCancel is polled before every unit, never mid-unit', () => {
  const { _runBootRepairSlice } = require('../workers/db-owner-worker/parts/02-run-op');
  let polls = 0;
  let ran = 0;
  const units = Array.from({ length: 5 }, (_value, index) => ({ key: `u${index}`, run: () => { ran += 1; return index; } }));

  const slice = _runBootRepairSlice({
    units,
    sliceMs: 1000,
    now: () => 0, // the time budget never fires: only the cancel can stop this dispatch
    shouldCancel: () => { polls += 1; return polls > 2; },
    progress: freshBootRepairProgress(),
  });

  assert.equal(ran, 2, 'the first two units ran; the third poll cancelled the slice');
  assert.equal(polls, 3);
  assert.equal(slice.cancelled, true);
  assert.equal(slice.done, false);
  assert.deepEqual(slice.cursor, { family: 2 }, 'the cursor points at the first unit that did NOT run');
});

test('all four repair families complete across slices through the cursor round trip', () => {
  const { _runBootRepairSlice, _bootRepairFamilies } = require('../workers/db-owner-worker/parts/02-run-op');
  const units = _bootRepairFamilies();
  assert.deepEqual(units.map((family) => family.key),
    ['rolloutIdentityRepair', 'metadataRepair', 'memdaIdentityRekey', 'memdaIdentityAudit']);

  // Synthetic runs, so this exercises the CURSOR, never a real DB.
  const synthetic = units.map((family, index) => ({ key: family.key, run: () => `ran:${index}` }));
  const accumulated = {};
  const progress = freshBootRepairProgress();
  let cursor = null;
  let dispatches = 0;
  for (;;) {
    dispatches += 1;
    assert.ok(dispatches <= synthetic.length + 1, 'the chain must terminate');
    const slice = _runBootRepairSlice({ units: synthetic, cursor, sliceMs: 0, progress });
    Object.assign(accumulated, slice.result);
    if (slice.done) break;
    cursor = slice.cursor;
  }

  assert.equal(dispatches, 4, 'a zero budget means one family per dispatch');
  assert.deepEqual(accumulated, {
    rolloutIdentityRepair: 'ran:0',
    metadataRepair: 'ran:1',
    memdaIdentityRekey: 'ran:2',
    memdaIdentityAudit: 'ran:3',
  });
});

test('a caller-side timeout never dispatches a second slice while the first is in flight', async () => {
  const { _runBootRepairSlices } = require('../server/parts/06-run-ctm');
  const calls = [];
  let inFlight = 0;
  let overlapped = false;
  let settleCalls = 0;
  const worker = {
    request(op, payload, options) {
      if (inFlight > 0) overlapped = true;
      inFlight += 1;
      calls.push({ op, payload, options });
      const callNumber = calls.length;
      return new Promise((resolve, reject) => {
        setImmediate(() => {
          inFlight -= 1;
          if (callNumber === 1) reject(new Error(`DB owner worker request timed out: ${op}`));
          else resolve({ done: true, cursor: { family: 4 }, units: 4, result: { memdaIdentityAudit: { ownedPhantomRows: 0 } } });
        });
      });
    },
  };
  const applied = [];

  const repairs = await _runBootRepairSlices(worker, {
    sleep: () => Promise.resolve(),
    waitForSettle: async () => { settleCalls += 1; },
    applyResult: async (result) => { applied.push(result); },
  });

  assert.equal(overlapped, false, 'no slice is dispatched while a previous one is unresolved');
  assert.equal(calls.length, 2, 'the timeout resumed the chain exactly once');
  assert.equal(calls[0].op, 'runBootRepairs');
  assert.equal(calls[0].options.timeoutMs, 30_000);
  assert.equal(calls[0].options.priority, 'low');
  assert.deepEqual(calls[0].payload, {}, 'the first slice carries no cursor');
  assert.equal(settleCalls, 1, 'the timeout waited for the worker to report the slice returned');
  assert.deepEqual(calls[1].payload, {}, 'the timed-out slice resumed from the SAME (null) cursor');
  assert.equal(applied.length, 1, 'the accumulated result is applied exactly once, when done');
  assert.deepEqual(repairs, { memdaIdentityAudit: { ownedPhantomRows: 0 } });
});

test('a non-timeout slice failure propagates so the caller retries it', async () => {
  const { _runBootRepairSlices } = require('../server/parts/06-run-ctm');
  let calls = 0;
  const worker = {
    request: () => { calls += 1; return Promise.reject(Object.assign(new Error('boom'), { code: 'CTM_BOOM' })); },
  };

  await assert.rejects(
    _runBootRepairSlices(worker, { sleep: () => Promise.resolve() }),
    /boom/,
  );
  assert.equal(calls, 1, 'a real failure is not retried inside the slice chain — the caller owns the retry delays');
});

test('_waitForBootRepairSliceSettled polls the out-of-band status until the op is no longer the head', async () => {
  const { _waitForBootRepairSliceSettled } = require('../server/parts/06-run-ctm');
  let statuses = 0;
  const worker = {
    refreshStatus: async () => {
      statuses += 1;
      return statuses < 3 ? { workerActive: 'runBootRepairs' } : { workerActive: null };
    },
  };

  const status = await _waitForBootRepairSliceSettled(worker, { sleep: async () => {}, now: () => 0, maxMs: 1000 });

  assert.equal(status.workerActive, null);
  assert.equal(statuses, 3, 'it pings until the worker reports the op is no longer active');
});

test('_waitForBootRepairSliceSettled is bounded — a worker that never reports idle cannot hang the chain', async () => {
  const { _waitForBootRepairSliceSettled } = require('../server/parts/06-run-ctm');
  let clock = 0;
  let polls = 0;
  const worker = {
    refreshStatus: async () => { polls += 1; clock += 400; return { workerActive: 'runBootRepairs' }; },
  };

  const status = await _waitForBootRepairSliceSettled(worker, { sleep: async () => {}, now: () => clock, maxMs: 1000 });

  assert.equal(status.workerActive, 'runBootRepairs');
  assert.equal(polls, 3, 'the poll loop stops at the deadline instead of spinning');
});

// A slice whose CALLER timed out still finishes the unit it was in (cancel is
// polled only BETWEEN units), so resuming from the same cursor used to RE-RUN that family;
// module-level pass state now records each completed family and a `done` pass clears it.
test('a family completed in a timed-out slice is not re-run and its result is still delivered', () => {
  const { _runBootRepairSlice } = require('../workers/db-owner-worker/parts/02-run-op');
  const progress = freshBootRepairProgress();
  let clock = 0;
  const runs = [];
  const units = [ // the first is a long family, far past the 250 ms slice budget
    { key: 'rolloutIdentityRepair', run: () => { runs.push('rolloutIdentityRepair'); clock += 90_000; return 'rollout-out'; } },
    { key: 'metadataRepair', run: () => { runs.push('metadataRepair'); clock += 1; return 'meta-out'; } },
  ];

  // Slice 1: the caller timed out during the first family; the next shouldCancel poll (before unit 2) cancels
  // the slice — but the first family already COMPLETED and is recorded.
  let polls = 0;
  const slice1 = _runBootRepairSlice({ units, progress, sliceMs: 250, now: () => clock, shouldCancel: () => { polls += 1; return polls > 1; } });
  assert.equal(slice1.cancelled, true);
  assert.equal(slice1.units, 1);
  assert.deepEqual(runs, ['rolloutIdentityRepair'], 'the in-flight family finished before the cancel was seen');

  // Slice 2: a fresh dispatch; the caller never saw slice 1's reply, so it sends no cursor.
  const slice2 = _runBootRepairSlice({ units, progress, sliceMs: 250, now: () => clock });
  assert.deepEqual(runs, ['rolloutIdentityRepair', 'metadataRepair'], 'the completed family is NOT re-run (~90 s saved)');
  assert.equal(slice2.result.rolloutIdentityRepair, 'rollout-out', "the orphaned slice's output is still delivered");
  assert.equal(slice2.result.metadataRepair, 'meta-out');
  assert.equal(slice2.done, true);
});

test('a completed pass resets progress, so the next pass runs all four families again', () => {
  const { _runBootRepairSlice, _bootRepairFamilies } = require('../workers/db-owner-worker/parts/02-run-op');
  const progress = freshBootRepairProgress();
  const runs = [];
  const units = _bootRepairFamilies().map((family) => ({ key: family.key, run: () => { runs.push(family.key); return `out:${family.key}`; } }));
  const runPass = () => {
    const accumulated = {};
    let cursor = null;
    for (;;) {
      const slice = _runBootRepairSlice({ units, progress, cursor, sliceMs: 0, now: () => 0 });
      Object.assign(accumulated, slice.result);
      if (slice.done) return accumulated;
      cursor = slice.cursor;
    }
  };

  const first = runPass();
  assert.equal(runs.length, 4, 'the first pass runs every family once');
  assert.equal(progress.completedFamilies.size, 0, 'a done pass clears the completed-family set');
  assert.deepEqual(progress.pendingResult, {}, 'a done pass clears the stashed results');
  assert.equal(progress.slice, 0, 'a done pass resets the slice counter');
  assert.deepEqual(runPass(), first, 'the next pass runs all four again and produces the same outputs');
  assert.equal(runs.length, 8, 'the reset made the second pass re-run every family');
});

test('a family whose unit throws is not recorded, so the next pass retries it', () => {
  const { _runBootRepairSlice } = require('../workers/db-owner-worker/parts/02-run-op');
  const progress = freshBootRepairProgress();
  const units = [{ key: 'boom', run: () => { throw new Error('kaboom'); } }];
  assert.throws(() => _runBootRepairSlice({ units, progress, sliceMs: 250, now: () => 0 }), /kaboom/);
  assert.equal(progress.completedFamilies.size, 0, 'a failed family is not recorded as completed');
  assert.deepEqual(progress.pendingResult, {}, 'nor is its output stashed');
});

test('each completed family logs one line with its duration and slice number, exactly once', () => {
  const { _runBootRepairSlice } = require('../workers/db-owner-worker/parts/02-run-op');
  const progress = freshBootRepairProgress();
  let clock = 0;
  const units = [
    { key: 'memdaIdentityRekey', run: () => { clock += 90_000; return 1; } },
    { key: 'memdaIdentityAudit', run: () => { clock += 5; return 2; } },
  ];
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.join(' ')); };
  try {
    _runBootRepairSlice({ units, progress, sliceMs: 250, now: () => clock }); // spends the budget on the 90 s family
    _runBootRepairSlice({ units, progress, sliceMs: 250, now: () => clock }); // skips it, runs the second
  } finally {
    console.log = original;
  }
  assert.deepEqual(lines, [
    '[db-owner] boot repair family=memdaIdentityRekey ms=90000 slice=1',
    '[db-owner] boot repair family=memdaIdentityAudit ms=5 slice=2',
  ], 'one line per family per pass — a skipped family is not logged twice');
});
