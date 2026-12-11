'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const desktopSessions = require('../lib/claude-desktop-sessions');
const { waitFor } = require('../../../tools/wait-for');
const { createClaudeDesktopIndexClient } = require('../lib/claude-desktop-index-client');
const { IDLE_EXIT_CODE } = require('../workers/claude-desktop-index-process');

const SESSION_ID = '11111111-2222-4333-8444-555555555555';

class FakeChild extends EventEmitter {
  constructor(pid = 4242) {
    super();
    this.connected = true;
    this.sent = [];
    this.pid = pid;
  }

  send(message) {
    this.sent.push(message);
    return true;
  }

  kill() {
    this.connected = false;
  }
}

// Waits use the shared waitFor, whose only deadline is the file's hang guard
// (tools/wait-for.js hangGuardMsFor) -- the local 1000 ms/5 ms poller is gone.

function route(overrides = {}) {
  return {
    uuid: SESSION_ID,
    title: 'Published Desktop session',
    sourcePath: '/tmp/desktop-cache-entry',
    updatedAt: '2026-07-17T12:00:00.000Z',
    userMsgCount: 2,
    ...overrides,
  };
}

test('published Desktop lookups are O(1) and never enter the filesystem scanner', () => {
  desktopSessions.installPublishedSnapshot({ generation: 7, sessions: [route()] });
  const originalScan = desktopSessions.scanSessions;
  desktopSessions.scanSessions = () => { throw new Error('request path entered scanner'); };
  try {
    assert.deepEqual(desktopSessions.getSession(SESSION_ID), route());
    assert.equal(desktopSessions.getSession('missing'), null);
    assert.equal(desktopSessions.getPublishedGeneration(), 7);
    assert.equal(desktopSessions.listSessions().length, 1);
  } finally {
    desktopSessions.scanSessions = originalScan;
    desktopSessions.clearPublishedSnapshot();
  }
});

test('client publishes only monotonic generations and serves last-good routes after child exit', async () => {
  const child = new FakeChild();
  const published = [];
  const client = createClaudeDesktopIndexClient({
    forkFn: () => child,
    autoRestart: false,
    loadSnapshot: false,
    onSnapshot: (snapshot) => published.push(snapshot),
    logger: { info() {}, warn() {}, error() {} },
  });

  const started = client.start();
  child.emit('message', { type: 'ready', generation: 4, sessions: [route()] });
  await started;
  assert.equal(client.getSession(SESSION_ID).title, 'Published Desktop session');

  child.emit('message', {
    type: 'delta',
    generation: 3,
    upserts: [route({ title: 'stale' })],
    removals: [],
  });
  assert.equal(client.getSession(SESSION_ID).title, 'Published Desktop session', 'out-of-order delta ignored');

  child.emit('message', {
    type: 'delta',
    generation: 5,
    upserts: [route({ title: 'new generation' })],
    removals: [],
  });
  assert.equal(client.getSession(SESSION_ID).title, 'new generation');
  assert.deepEqual(published.map((entry) => entry.generation), [4, 5]);

  child.connected = false;
  child.emit('exit', 1, null);
  assert.equal(client.getSession(SESSION_ID).title, 'new generation', 'last-good route survives child exit');
  assert.equal(client.status().circuit, 'open');
  assert.equal(client.status().requestTriggeredScans, 0);
  await client.stop();
});

test('message bodies are requested over bounded IPC instead of retained in the route map', async () => {
  const child = new FakeChild();
  const client = createClaudeDesktopIndexClient({
    forkFn: () => child,
    autoRestart: false,
    loadSnapshot: false,
    requestTimeoutMs: 100,
    logger: { info() {}, warn() {}, error() {} },
  });

  const started = client.start();
  child.emit('message', { type: 'ready', generation: 1, sessions: [route({ messages: [{ role: 'user', text: 'must be stripped' }] })] });
  await started;
  assert.equal(Object.hasOwn(client.getSession(SESSION_ID), 'messages'), false);

  const pending = client.getMessages(SESSION_ID, { includeMetadataNote: true });
  const request = child.sent.find((message) => message.type === 'getMessages');
  assert.ok(request?.requestId);
  child.emit('message', {
    type: 'messages',
    requestId: request.requestId,
    sessionId: SESSION_ID,
    messages: [{ role: 'user', text: 'from child' }],
  });
  assert.deepEqual(await pending, [{ role: 'user', text: 'from child' }]);

  const buffered = client.getResponseBuffer(SESSION_ID, { paginated: false });
  const bufferRequest = child.sent.find((message) => message.type === 'getResponseBuffer');
  const body = Buffer.from('[{"role":"user","text":"finished bytes"}]');
  child.emit('message', {
    type: 'responseBuffer',
    requestId: bufferRequest.requestId,
    sessionId: SESSION_ID,
    buffer: body,
    bytes: body.length,
  });
  assert.deepEqual(await buffered, body);

  const exported = client.getExportBuffer(SESSION_ID, { format: 'json' });
  const exportRequest = child.sent.find((message) => message.type === 'getExportBuffer');
  assert.ok(exportRequest?.requestId);
  const exportBody = Buffer.from('{"message_count":1}');
  child.emit('message', {
    type: 'responseBuffer',
    requestId: exportRequest.requestId,
    sessionId: SESSION_ID,
    buffer: exportBody,
    bytes: exportBody.length,
  });
  assert.deepEqual(await exported, exportBody);
  await client.stop();
});

test('a mid-transfer child crash restarts once and retired events cannot replace the new generation', async () => {
  const first = new FakeChild(111);
  const second = new FakeChild(222);
  const children = [first, second];
  const client = createClaudeDesktopIndexClient({
    forkFn: () => children.shift(),
    autoRestart: true,
    loadSnapshot: false,
    restartMinMs: 10,
    restartMaxMs: 10,
    requestTimeoutMs: 500,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    const started = client.start();
    first.emit('message', { type: 'ready', generation: 7, sessions: [route({ title: 'last good' })] });
    await started;

    const pending = client.getResponseBuffer(SESSION_ID, { paginated: false });
    assert.ok(first.sent.some((message) => message.type === 'getResponseBuffer'));
    first.connected = false;
    first.emit('exit', 1, null);
    await assert.rejects(pending, (error) => error?.code === 'PROVIDER_UNAVAILABLE');
    assert.equal(client.getSession(SESSION_ID).title, 'last good');

    await waitFor(() => client.child === second, { intervalMs: 10, label: 'replacement child forked' });
    second.emit('message', { type: 'ready', generation: 8, sessions: [route({ title: 'replacement' })] });
    await waitFor(() => client.status().circuit === 'closed', { intervalMs: 10, label: 'circuit closed after replacement ready' });
    assert.equal(client.status().restartCount, 1);
    assert.equal(client.getSession(SESSION_ID).title, 'replacement');

    first.emit('message', { type: 'delta', generation: 99, upserts: [route({ title: 'retired' })] });
    first.emit('exit', 1, null);
    assert.equal(client.child, second);
    assert.equal(client.getSession(SESSION_ID).title, 'replacement');
  } finally {
    await client.stop();
  }
});

test('stop settles an in-progress start and clears process diagnostics', async () => {
  const child = new FakeChild(333);
  const client = createClaudeDesktopIndexClient({
    forkFn: () => child,
    autoRestart: false,
    loadSnapshot: false,
    logger: { info() {}, warn() {}, error() {} },
  });
  const started = client.start();
  const rejected = assert.rejects(started, (error) => error?.code === 'PROVIDER_STOPPED');
  await client.stop();
  await rejected;
  assert.equal(client.status().pid, 0);
  assert.equal(client.status().circuit, 'closed');
});

// A deliberate idle-exit must NOT feed autoRestart's
// exponential backoff -- the process is gone on purpose, nothing is asking
// for it, so nothing should respawn it until a real request does.
test('a deliberate idle-exit does not trigger autoRestart', async (t) => {
  // The restart is armed by a real setTimeout in lib/claude-desktop-index-client.js
  // (_scheduleRestart), so a fake clock can prove it was never armed -- tick past restartMin/Max
  // and see that nothing forked. No wall-clock wait is involved.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = new FakeChild(111);
  const children = [first, new FakeChild(222)];
  const forkCalls = [];
  const client = createClaudeDesktopIndexClient({
    forkFn: () => { forkCalls.push(1); return children.shift(); },
    autoRestart: true,
    loadSnapshot: false,
    restartMinMs: 10,
    restartMaxMs: 10,
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    const started = client.start();
    first.emit('message', { type: 'ready', generation: 1, sessions: [route()] });
    await started;
    assert.equal(forkCalls.length, 1);

    first.emit('message', { type: 'idle-exit', reason: 'idle' });
    first.emit('exit', IDLE_EXIT_CODE, null);

    assert.equal(client.status().circuit, 'idle');
    assert.equal(client.status().lastError, '');
    // Guard: this assertion FAILS without the _onExit fix -- autoRestart:true
    // + the old code would schedule a respawn here even though nothing asked
    // for one. Advance the fake clock past the 10 ms restart window: a scheduled
    // restart would fork here (and spend a restart attempt).
    t.mock.timers.tick(60);
    assert.equal(forkCalls.length, 1, 'idle-exit must not schedule a restart');
    assert.equal(client.status().restartAttempts, 0, 'idle-exit must not spend a restart attempt');
    assert.equal(client.child, null);
  } finally {
    await client.stop();
  }
});

// After an idle-exit, a real request must lazily re-fork
// the process (the ensure-started path added to getMessages/getResponseBuffer/
// getExportBuffer) and still resolve once the fresh child answers.
test('a request after idle-exit lazily re-forks and resolves', async () => {
  const first = new FakeChild(111);
  const second = new FakeChild(222);
  const children = [first, second];
  const client = createClaudeDesktopIndexClient({
    forkFn: () => children.shift(),
    autoRestart: true,
    loadSnapshot: false,
    restartMinMs: 10,
    restartMaxMs: 10,
    logger: { info() {}, warn() {}, error() {} },
  });
  try {
    const started = client.start();
    first.emit('message', { type: 'ready', generation: 1, sessions: [route()] });
    await started;

    first.emit('message', { type: 'idle-exit', reason: 'idle' });
    first.emit('exit', IDLE_EXIT_CODE, null);
    assert.equal(client.child, null);

    const pending = client.getResponseBuffer(SESSION_ID, { paginated: false });
    await waitFor(() => client.child === second, { intervalMs: 10, label: 'lazy re-fork after idle-exit' });
    second.emit('message', { type: 'ready', generation: 2, sessions: [route()] });
    await waitFor(() => second.sent.some((message) => message.type === 'getResponseBuffer'), {
      intervalMs: 10, label: 'ensure-started request reached the re-forked child',
    });
    const requestId = second.sent.find((message) => message.type === 'getResponseBuffer')?.requestId;
    assert.ok(requestId, 'ensure-started request must reach the re-forked child');
    second.emit('message', {
      type: 'responseBuffer', requestId, sessionId: SESSION_ID,
      buffer: Buffer.from('[]'), bytes: 2,
    });
    const buffer = await pending;
    assert.equal(buffer.toString(), '[]');
  } finally {
    await client.stop();
  }
});
