'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { BrainOwnerWorkerClient } = require('../lib/brain-owner-worker-client');
const { handleCodingApi } = require('../http/coding-api');

const REAL_WORKER_PATH = path.resolve(__dirname, '..', 'workers', 'brain-owner-worker.js');

test('runtime writes canonical turn events through the owner worker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-turn-ledger-owner-'));
  const dbPath = path.join(dir, 'brain.db');
  const client = new BrainOwnerWorkerClient({
    dbPath,
    workerPath: REAL_WORKER_PATH,
    logger: { log() {}, warn() {}, error() {} },
  });
  try {
    const accepted = await client.appendTurnLedgerEvent({
      eventId: 'owner-event-1',
      sessionId: 'session-owner',
      turnId: 'turn-owner',
      type: 'turn.accepted',
      payload: { mode: 'agentic' },
    });
    assert.equal(accepted.snapshot.lastSeq, 1);

    const user = await client.appendTurnLedgerEvent({
      eventId: 'owner-event-2',
      sessionId: 'session-owner',
      turnId: 'turn-owner',
      type: 'message.user.created',
      payload: { messageId: 'user-owner', text: 'hello' },
    });
    assert.equal(user.snapshot.lastSeq, 2);

    await assert.rejects(
      client.brainCall('getTurnLedgerSnapshot', ['session-owner', 'turn-owner']),
      (error) => error.code === 'MEMDA_BRAIN_CALL_FORBIDDEN',
      'read methods stay off the generic write RPC whitelist',
    );

    await client.close();
    const db = new Database(dbPath, { readonly: true });
    try {
      const snapshot = JSON.parse(db.prepare(`
        SELECT snapshot_json FROM turn_snapshots WHERE session_id = ? AND turn_id = ?
      `).get('session-owner', 'turn-owner').snapshot_json);
      assert.equal(snapshot.lastSeq, 2);
      assert.equal(snapshot.messages['user-owner'].text, 'hello');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turn_events').get().n, 2);
    } finally {
      db.close();
    }
  } finally {
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function codingApiDeps({ readBrain, writeBrain }) {
  return {
    brain: {
      getTurnLedgerSnapshot() {},
      listTurnLedgerEvents() {},
    },
    crypto: require('node:crypto'),
    ensureBrainInit: () => true,
    foregroundContractModule: { getForegroundContract: () => null },
    _runCodingTurnDetached: async () => ({}),
    readBrain,
    routeHandlers: { apiToken: 'test-token' },
    writeBrain,
  };
}

async function startCodingApiServer(deps, onResponse, onRequest, { consumeRequest = false } = {}) {
  const server = http.createServer((req, res) => {
    const dispatch = () => {
      onRequest?.({ req, res });
      res.once('finish', () => onResponse?.({ type: 'finish', req, res }));
      res.once('close', () => onResponse?.({ type: 'close', req, res }));
      handleCodingApi(req, res, new URL(req.url, 'http://127.0.0.1'), deps);
    };
    if (!consumeRequest) {
      dispatch();
      return;
    }
    req.once('end', () => setImmediate(dispatch));
    req.resume();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  });
}

function serverPort(server) {
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

function getAndConsume(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: requestPath }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.once('error', reject);
  });
}

function getWithConsumedBody(port, requestPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: requestPath,
      method: 'GET',
      headers: { 'Content-Length': '1' },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.once('error', reject);
    req.end('x');
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('R10 ledger event acknowledgement waits for real response finish', async (t) => {
  const writes = [];
  const responseEvents = [];
  const server = await startCodingApiServer(codingApiDeps({
    readBrain: async () => ({ events: [{ seq: 5 }], hasMore: false, nextSeq: 5 }),
    writeBrain: async (method, args) => writes.push({ method, args, finished: responseEvents.some((event) => event.type === 'finish') }),
  }), (event) => responseEvents.push(event));
  t.after(() => closeServer(server));

  const response = await getAndConsume(serverPort(server), '/api/memda/coding/turns/turn-1/events?session_id=session-1');

  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body).data.events, [{ seq: 5 }]);
  assert.deepEqual(writes, [{
    method: 'acknowledgeTurnLedgerOutboxThrough',
    args: ['session-1', 'turn-1', 5, 'transport'],
    finished: true,
  }]);
});

test('R10 consumed server GET remains deliverable before handler dispatch', async (t) => {
  const writes = [];
  const requestState = deferred();
  const responseEvents = [];
  const server = await startCodingApiServer(codingApiDeps({
    readBrain: async () => ({ events: [{ seq: 5 }], hasMore: false, nextSeq: 5 }),
    writeBrain: async (method, args) => writes.push({ method, args, finished: responseEvents.some((event) => event.type === 'finish') }),
  }), (event) => responseEvents.push(event), ({ req }) => requestState.resolve({
    complete: req.complete,
    destroyed: req.destroyed,
    socketDestroyed: req.socket.destroyed,
  }), { consumeRequest: true });
  t.after(() => closeServer(server));

  const response = await getWithConsumedBody(serverPort(server), '/api/memda/coding/turns/turn-1/events?session_id=session-1');

  assert.deepEqual(await requestState.promise, {
    complete: true,
    destroyed: true,
    socketDestroyed: false,
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body).data.events, [{ seq: 5 }]);
  assert.deepEqual(writes, [{
    method: 'acknowledgeTurnLedgerOutboxThrough',
    args: ['session-1', 'turn-1', 5, 'transport'],
    finished: true,
  }]);
});

test('R10 response close before a delayed ledger read resolves does not acknowledge', async (t) => {
  const pendingRead = deferred();
  const responseClosed = deferred();
  const requestStarted = deferred();
  const writes = [];
  const server = await startCodingApiServer(codingApiDeps({
    readBrain: () => pendingRead.promise,
    writeBrain: async (...args) => writes.push(args),
  }), (event) => {
    if (event.type === 'close') responseClosed.resolve();
  }, () => requestStarted.resolve());
  t.after(() => closeServer(server));

  const req = http.get({
    host: '127.0.0.1',
    port: serverPort(server),
    path: '/api/memda/coding/turns/turn-1/events?session_id=session-1',
  });
  req.once('error', () => {});
  await new Promise((resolve) => req.once('socket', resolve));
  await requestStarted.promise;
  req.destroy();
  await responseClosed.promise;
  pendingRead.resolve({ events: [{ seq: 5 }], hasMore: false, nextSeq: 5 });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(writes, []);
});
