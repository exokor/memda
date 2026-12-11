'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createClaudeDesktopIndexRuntime,
  dispatchRuntimeMessage,
} = require('../workers/claude-desktop-index-process');

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

function session(overrides = {}) {
  return {
    uuid: SESSION_ID,
    title: 'Desktop session',
    sourcePath: '/tmp/cache-entry',
    updatedAt: '2026-07-17T12:00:00.000Z',
    messages: [{ role: 'user', text: 'hello' }],
    ...overrides,
  };
}

test('index runtime publishes compact generations and serves messages on demand', async () => {
  let scanned = [session()];
  const sent = [];
  const persisted = [];
  const runtime = createClaudeDesktopIndexRuntime({
    scanSessions: ({ metrics }) => {
      Object.assign(metrics, { files: 1580, stats: 1580, bytesRead: 4096 });
      return scanned;
    },
    send: (message) => sent.push(message),
    persistSnapshot: async (snapshot) => persisted.push(snapshot),
    schedule: false,
    watch: false,
    now: () => 1234,
    logger: { info() {}, warn() {}, error() {} },
  });

  await runtime.start();
  const ready = sent.find((message) => message.type === 'ready');
  assert.equal(ready.generation, 1);
  assert.equal(ready.sessions.length, 1);
  assert.equal(Object.hasOwn(ready.sessions[0], 'messages'), false, 'route snapshot excludes transcript bodies');
  assert.equal(ready.metrics.stats, 1580);
  assert.equal(persisted.length, 1);

  await runtime.handleMessage({ type: 'getMessages', requestId: 'r1', sessionId: SESSION_ID });
  assert.deepEqual(sent.at(-1), {
    type: 'messages',
    requestId: 'r1',
    sessionId: SESSION_ID,
    messages: [{ role: 'user', text: 'hello' }],
    bytes: Buffer.byteLength(JSON.stringify([{ role: 'user', text: 'hello' }])),
  });

  await runtime.handleMessage({
    type: 'getResponseBuffer',
    requestId: 'r2',
    sessionId: SESSION_ID,
    options: { includeMetadataNote: true, paginated: false, exclusionRows: [] },
  });
  const response = sent.at(-1);
  assert.equal(response.type, 'responseBuffer');
  assert.ok(Buffer.isBuffer(response.buffer));
  assert.deepEqual(JSON.parse(response.buffer.toString('utf8')), [{ role: 'user', text: 'hello' }]);
  assert.equal(response.bytes, response.buffer.length);

  await runtime.handleMessage({
    type: 'getExportBuffer',
    requestId: 'r3',
    sessionId: SESSION_ID,
    options: {
      format: 'json',
      exclusionRows: [],
      meta: { sessionName: 'Desktop session', sessionId: SESSION_ID },
    },
  });
  const exported = sent.at(-1);
  assert.equal(exported.type, 'responseBuffer');
  assert.ok(Buffer.isBuffer(exported.buffer));
  const exportPayload = JSON.parse(exported.buffer.toString('utf8'));
  assert.equal(exportPayload.session.id, SESSION_ID);
  assert.deepEqual(exportPayload.messages, [{ role: 'user', text: 'hello' }]);

  scanned = [session({ title: 'Updated' }), session({ uuid: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' })];
  await runtime.rescan('test');
  const delta = sent.find((message) => message.type === 'delta');
  assert.equal(delta.generation, 2);
  assert.deepEqual(delta.removals, []);
  assert.equal(delta.upserts.length, 2);
  assert.equal(delta.reason, 'test');
  await runtime.stop();
});

test('index runtime rejects oversized bodies before sending them across IPC', async () => {
  const sent = [];
  const runtime = createClaudeDesktopIndexRuntime({
    scanSessions: async () => [session({ messages: [{ role: 'user', text: 'x'.repeat(2048) }] })],
    send: (message) => sent.push(message),
    persistSnapshot: async () => {},
    schedule: false,
    watch: false,
    maxMessageBytes: 1024,
    maxExportBytes: 1024,
  });

  await runtime.start();
  sent.length = 0;
  for (const type of ['getMessages', 'getResponseBuffer', 'getExportBuffer']) {
    await runtime.handleMessage({
      type,
      requestId: `oversized-${type}`,
      sessionId: SESSION_ID,
      options: type === 'getExportBuffer' ? { format: 'json' } : {},
    });
    const response = sent.at(-1);
    assert.equal(response.type, 'error');
    assert.equal(response.requestId, `oversized-${type}`);
    assert.equal(response.code, 'PROVIDER_RESULT_TOO_LARGE');
    assert.equal(Object.hasOwn(response, 'buffer'), false);
    assert.equal(Object.hasOwn(response, 'messages'), false);
  }
  await runtime.stop();
});

test('child dispatch correlates projection failures instead of making the caller time out', async () => {
  const sent = [];
  const runtime = createClaudeDesktopIndexRuntime({
    scanSessions: async () => [session()],
    send: (message) => sent.push(message),
    persistSnapshot: async () => {},
    schedule: false,
    watch: false,
    logger: { warn() {} },
  });
  await runtime.start();
  sent.length = 0;
  await dispatchRuntimeMessage(runtime, {
    type: 'getExportBuffer',
    requestId: 'invalid-export',
    sessionId: SESSION_ID,
    options: { format: 'not-a-format' },
  });
  assert.deepEqual(sent.at(-1), {
    type: 'error',
    requestId: 'invalid-export',
    code: 'CTM_EXPORT_FORMAT_INVALID',
    error: 'invalid export format',
  });
  await runtime.stop();
});

test('index runtime coalesces concurrent rescan requests into one follow-up pass', async () => {
  let release;
  let calls = 0;
  const sent = [];
  const runtime = createClaudeDesktopIndexRuntime({
    scanSessions: async () => {
      calls++;
      if (calls === 1) await new Promise((resolve) => { release = resolve; });
      return [session({ title: `pass-${calls}` })];
    },
    send: (message) => sent.push(message),
    persistSnapshot: async () => {},
    schedule: false,
    watch: false,
    logger: { info() {}, warn() {}, error() {} },
  });

  const first = runtime.start();
  const second = runtime.rescan('watch');
  const third = runtime.rescan('periodic');
  while (!release) await new Promise(resolve => setImmediate(resolve));
  release();
  await Promise.all([first, second, third]);
  assert.equal(calls, 2, 'arbitrarily many concurrent dirty hints produce one follow-up scan');
  assert.equal(sent.filter((message) => message.type === 'ready').length, 1);
  assert.equal(sent.filter((message) => message.type === 'delta').length, 1);
  await runtime.stop();
});

test('index runtime restores the persisted generation before publishing restart deltas', async () => {
  let releaseScan;
  const sent = [];
  const runtime = createClaudeDesktopIndexRuntime({
    loadLastGood: async () => ({
      generation: 42,
      publishedAt: 1000,
      sessions: [session({ title: 'stale route' })],
      metrics: { scans: 5 },
    }),
    scanSessions: async () => {
      await new Promise(resolve => { releaseScan = resolve; });
      return [session({ title: 'fresh route' })];
    },
    send: message => sent.push(message),
    persistSnapshot: async () => {},
    schedule: false,
    watch: false,
  });

  await runtime.start();
  assert.equal(sent[0].type, 'ready');
  assert.equal(sent[0].generation, 42);
  assert.equal(sent[0].stale, true);
  await runtime.handleMessage({
    type: 'getResponseBuffer',
    requestId: 'stale-body',
    sessionId: SESSION_ID,
    options: { paginated: false },
  });
  assert.deepEqual(sent.at(-1), {
    type: 'error',
    requestId: 'stale-body',
    code: 'PROVIDER_BODY_PENDING',
    error: 'provider transcript body is pending index convergence',
  });
  releaseScan();
  await runtime.waitForIdle();
  const delta = sent.find(message => message.type === 'delta');
  assert.equal(delta.generation, 43);
  assert.equal(delta.upserts[0].title, 'fresh route');
  await runtime.handleMessage({
    type: 'getResponseBuffer',
    requestId: 'fresh-body',
    sessionId: SESSION_ID,
    options: { paginated: false },
  });
  assert.equal(sent.at(-1).type, 'responseBuffer');
  assert.deepEqual(JSON.parse(sent.at(-1).buffer.toString('utf8')), [{ role: 'user', text: 'hello' }]);
  await runtime.stop();
});

test('index runtime cancellation interrupts a cooperative scan without publishing partial state', async () => {
  const sent = [];
  const runtime = createClaudeDesktopIndexRuntime({
    scanSessions: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        const error = new Error('scan cancelled');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    }),
    send: message => sent.push(message),
    persistSnapshot: async () => {},
    schedule: false,
    watch: false,
  });

  const start = runtime.start();
  await runtime.handleMessage({ type: 'cancel', reason: 'test' });
  await assert.rejects(start, /cancelled/);
  assert.equal(sent.some(message => message.type === 'ready' || message.type === 'delta'), false);
  await runtime.stop();
});

test('index runtime reattaches a watcher after the cache directory is recreated', async () => {
  const callbacks = new Map();
  const closed = [];
  const appDir = '/tmp/Application Support/Claude';
  let appDirExists = false;
  const runtime = createClaudeDesktopIndexRuntime({
    appSupportDirs: [appDir],
    scanSessions: async () => [],
    send: () => {},
    persistSnapshot: async () => {},
    schedule: false,
    watch: true,
    isDirectory: target => target === appDir ? appDirExists : true,
    watchFactory: (target, _options, callback) => {
      callbacks.set(target, callback);
      return {
        on() {},
        close() { closed.push(target); },
        unref() {},
      };
    },
  });

  await runtime.start();
  assert.equal(callbacks.has(appDir), false);
  const parent = '/tmp/Application Support';
  assert.equal(callbacks.has(parent), true);
  appDirExists = true;
  // The watcher event attaches the appDir watcher synchronously (_onWatchEvent ->
  // _refreshWatchers), so the reattach is asserted on the event itself, not after a delay.
  callbacks.get(parent)('rename', 'Claude');
  assert.equal(callbacks.has(appDir), true);
  await runtime.stop();
  assert.ok(closed.includes(parent));
});

// After idleExitMs with zero getMessages/getResponseBuffer/
// getExportBuffer requests, the runtime sends {type:'idle-exit'} over IPC
// (awaited before exit) and calls the injected exit() with idleExitCode --
// NOT process.exit directly, so this stays unit-testable without killing the
// test process.
test('index runtime idle-exits after the configured window with zero requests', async (t) => {
  // The idle checker is a real interval; mock it so the check fires exactly when this test ticks
  // it (a real 10 ms interval only race-orders against the clock advance below).
  t.mock.timers.enable({ apis: ['setInterval'] });
  let clock = 1_000_000;
  const sent = [];
  const asyncSent = [];
  const exits = [];
  const runtime = createClaudeDesktopIndexRuntime({
    scanSessions: ({ metrics }) => { Object.assign(metrics, { files: 0, stats: 0, bytesRead: 0 }); return [session()]; },
    send: (message) => sent.push(message),
    sendAsync: async (message) => { asyncSent.push(message); },
    persistSnapshot: async () => {},
    schedule: false,
    watch: false,
    now: () => clock,
    idleExitEnabled: true,
    idleExitMs: 30_000,
    idleExitCheckMs: 5,
    exit: (code) => exits.push(code),
    logger: { info() {}, warn() {}, error() {} },
  });

  await runtime.start();
  clock += 40_000; // past idleExitMs, zero requests served since start
  t.mock.timers.tick(runtime.idleExitCheckMs); // the checker ticks and finds no served request
  await new Promise((resolve) => setImmediate(resolve)); // let its async exit chain land
  assert.deepEqual(exits, [87]);
  assert.equal(asyncSent.some((message) => message.type === 'idle-exit'), true);
  assert.equal(runtime._stopped, true);
});

// Guard: a request inside the window must push the deadline out, same as the
// standing read-pool retirement's idle bookkeeping -- idle-exit is about
// SERVED requests, not process age.
test('index runtime does not idle-exit while requests keep arriving', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let clock = 1_000_000;
  const exits = [];
  const runtime = createClaudeDesktopIndexRuntime({
    scanSessions: ({ metrics }) => { Object.assign(metrics, { files: 0, stats: 0, bytesRead: 0 }); return [session()]; },
    send: () => {},
    sendAsync: async () => {},
    persistSnapshot: async () => {},
    schedule: false,
    watch: false,
    now: () => clock,
    idleExitEnabled: true,
    idleExitMs: 30_000,
    idleExitCheckMs: 5,
    exit: (code) => exits.push(code),
    logger: { info() {}, warn() {}, error() {} },
  });

  await runtime.start();
  for (let i = 0; i < 5; i++) {
    clock += 20_000; // < idleExitMs each tick
    await runtime.handleMessage({ type: 'getMessages', requestId: `r${i}`, sessionId: SESSION_ID });
    // The checker ticks between requests and sees a request inside the window every time.
    t.mock.timers.tick(runtime.idleExitCheckMs);
  }
  assert.deepEqual(exits, []);
  await runtime.stop();
});
