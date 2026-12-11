'use strict';

delete process.env.CTM_PROCESS_ROLE;

const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const testDirs = [];

function makeDataDir() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-turn-results-'));
  testDirs.push(dataDir);
  return dataDir;
}

test.after(() => {
  for (const dataDir of testDirs) fs.rmSync(dataDir, { recursive: true, force: true });
});

function response() {
  const chunks = [];
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.setHeader = () => {};
  res.writeHead = function writeHead(status, headers) {
    this.statusCode = status;
    this.headers = headers;
    this.headersSent = true;
  };
  res.write = (chunk) => { chunks.push(String(chunk)); return true; };
  res.end = function end(chunk) {
    if (chunk) chunks.push(String(chunk));
    this.writableEnded = true;
    this.emit('finish');
  };
  res.body = () => chunks.join('');
  return res;
}

async function getTurnResult(codingRunId, { token = 'route-test-token', authorization = `Bearer ${token}` } = {}) {
  const api = require('../api-memda');
  const req = {
    method: 'GET',
    headers: authorization ? { authorization } : {},
    socket: { remoteAddress: '127.0.0.1' },
  };
  const res = response();
  const handled = api.handleMemdaApi(
    req,
    res,
    new URL(`/api/memda/coding/turn-result/${encodeURIComponent(codingRunId)}`, 'http://localhost'),
    { apiToken: token },
  );
  assert.equal(handled, true);
  if (!res.writableEnded) await new Promise((resolve) => res.once('finish', resolve));
  return res;
}

test('turn result store keeps one exact serialization and enforces key, byte, entry, and TTL bounds', async () => {
  const { createTurnResultStore } = require('../coding/turn-result-store');
  let now = 1000;
  const dataDir = makeDataDir();
  const store = createTurnResultStore({
    enabled: true,
    maxEntries: 2,
    maxBytes: 180,
    ttlMs: 50,
    now: () => now,
    dataDir,
  });

  const first = { codingRunId: 'run-1', reply: 'first', nested: { ok: true } };
  const stored = await store.put(first.codingRunId, first);
  assert.equal(stored.serialized, JSON.stringify(first));
  assert.equal(stored.resultBytes, Buffer.byteLength(stored.serialized));
  assert.equal(await store.getSerialized('run-1'), stored.serialized);
  await assert.rejects(store.put('../unsafe', first), /invalid coding run id/i);

  await store.put('run-2', { codingRunId: 'run-2', reply: 'second' });
  await store.put('run-3', { codingRunId: 'run-3', reply: 'third' });
  assert.equal(await store.getSerialized('run-1'), null, 'oldest entry is evicted at maxEntries');
  const boundedStats = await store.stats();
  assert.ok(boundedStats.bytes <= 180, 'aggregate serialized bytes stay bounded');
  assert.ok(boundedStats.entries <= 2, 'entry count stays bounded');
  const journalDir = path.join(dataDir, 'coding-turn-results');
  assert.ok(fs.readdirSync(journalDir).filter((name) => name.endsWith('.json')).length <= 2);

  now += 51;
  assert.equal(await store.getSerialized('run-3'), null, 'expired entries are not returned');
  assert.equal((await store.stats()).entries, 0);
  assert.equal(fs.readdirSync(journalDir).filter((name) => name.endsWith('.json')).length, 0);
});

test('turn result serialization failures are non-stored metadata, never throws', async () => {
  const { createTurnResultStore } = require('../coding/turn-result-store');
  const store = createTurnResultStore({ enabled: true, dataDir: makeDataDir() });
  const circular = {}; circular.self = circular;
  const throwing = { toJSON() { throw new Error('nope'); } };
  for (const [key, value] of [['circular', circular], ['bigint', 1n], ['to-json', throwing], ['undefined', undefined]]) {
    const stored = await store.put(`bad-${key}`, value);
    assert.deepEqual(stored, { serialized: null, resultBytes: 0, stored: false });
  }
  assert.deepEqual(await store.stats(), { entries: 0, bytes: 0 });
});

test('disabled store returns before invoking JSON serialization hooks', async () => {
  const { createTurnResultStore } = require('../coding/turn-result-store');
  let calls = 0;
  const store = createTurnResultStore({ enabled: false, dataDir: makeDataDir() });
  const result = await store.put('disabled-no-serialize', {
    toJSON() { calls += 1; throw new Error('must not serialize'); },
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, { serialized: null, resultBytes: 0, stored: false });
});

test('expiry timer releases stored bytes without a read/write trigger and clear cancels it', async () => {
  const { createTurnResultStore } = require('../coding/turn-result-store');
  let now = 1000;
  let scheduled = null;
  const cleared = [];
  const dataDir = makeDataDir();
  const store = createTurnResultStore({
    enabled: true,
    ttlMs: 50,
    now: () => now,
    dataDir,
    setTimeoutFn(fn, delay) {
      scheduled = { fn, delay, unrefCalled: false, unref() { this.unrefCalled = true; } };
      return scheduled;
    },
    clearTimeoutFn(timer) { cleared.push(timer); },
  });
  await store.put('timer-run', { reply: 'expires' });
  assert.equal(scheduled.delay, 50);
  assert.equal(scheduled.unrefCalled, true);
  now = 1051;
  scheduled.fn();
  await store.stats();
  assert.deepEqual(await store.stats(), { entries: 0, bytes: 0 });

  await store.put('timer-run-2', { reply: 'clear me' });
  const activeTimer = scheduled;
  store.clear();
  assert.ok(cleared.includes(activeTimer));
  const restarted = createTurnResultStore({ enabled: true, ttlMs: 50, now: () => now, dataDir });
  assert.equal(await restarted.getSerialized('timer-run-2'), '{"reply":"clear me"}');
});

test('resetForTest cancels the prior module-level store timer', async () => {
  const store = require('../coding/turn-result-store');
  const cleared = [];
  store._resetForTest({
    enabled: true,
    dataDir: makeDataDir(),
    setTimeoutFn(fn, delay) { return { fn, delay, unref() {} }; },
    clearTimeoutFn(timer) { cleared.push(timer); },
  });
  await store.storeTurnResult('reset-timer', { reply: 'pending' });
  store._resetForTest({ enabled: true, dataDir: makeDataDir() });
  assert.equal(cleared.length, 1);
});

test('GET coding turn result returns the full stored result and unknown runs are 404', async () => {
  const store = require('../coding/turn-result-store');
  const dataDir = makeDataDir();
  store._resetForTest({ enabled: true, dataDir });
  const full = { codingRunId: 'route-run', reply: 'complete', log: ['large', 'payload'] };
  const persisted = await store.storeTurnResult(full.codingRunId, full);

  const found = await getTurnResult(full.codingRunId);
  assert.equal(found.statusCode, 200);
  assert.equal(found.body(), `{"data":${persisted.serialized}}`);
  assert.deepEqual(JSON.parse(found.body()), { data: full });

  const missing = await getTurnResult('missing-run');
  assert.equal(missing.statusCode, 404);
  assert.deepEqual(JSON.parse(missing.body()), { error: 'unknown run' });
});

test('GET coding turn result returns 503 when refetch storage is disabled', async () => {
  const store = require('../coding/turn-result-store');
  store._resetForTest({ enabled: false, dataDir: makeDataDir() });
  const res = await getTurnResult('disabled-run');
  assert.equal(res.statusCode, 503);
  assert.deepEqual(JSON.parse(res.body()), { error: 'turn result store unavailable' });
});

test('durable journal is atomic, private, hashed, and readable by a fresh store instance', async () => {
  const { createTurnResultStore } = require('../coding/turn-result-store');
  const dataDir = makeDataDir();
  const codingRunId = 'private-run-id-not-for-paths';
  const full = { codingRunId, reply: 'survives restart' };
  const first = createTurnResultStore({ enabled: true, dataDir });
  const persisted = await first.put(codingRunId, full);
  assert.equal(persisted.stored, true);

  const journalDir = path.join(dataDir, 'coding-turn-results');
  const files = fs.readdirSync(journalDir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[a-f0-9]{64}\.json$/);
  assert.equal(files[0].includes(codingRunId), false);
  assert.equal(files.some((name) => name.endsWith('.tmp')), false);
  assert.equal(fs.statSync(path.join(journalDir, files[0])).mode & 0o777, 0o600);

  first.clear();
  const restarted = createTurnResultStore({ enabled: true, dataDir });
  assert.equal(await restarted.getSerialized(codingRunId), JSON.stringify(full));
});

test('durable journal survives a Node process restart', () => {
  const dataDir = makeDataDir();
  const modulePath = require.resolve('../coding/turn-result-store');
  const env = { ...process.env, MEMDA_DATA_DIR: dataDir, MEMDA_TURN_RESULT_REFETCH: '1' };
  const writer = spawnSync(process.execPath, ['-e', `
    const store = require(${JSON.stringify(modulePath)});
    (async () => {
      const saved = await store.storeTurnResult('process-restart-run', { reply: 'durable' });
      process.stdout.write(String(saved.stored));
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `], { env, encoding: 'utf8' });
  assert.equal(writer.status, 0, writer.stderr);
  assert.equal(writer.stdout, 'true');

  const reader = spawnSync(process.execPath, ['-e', `
    const store = require(${JSON.stringify(modulePath)});
    (async () => {
      process.stdout.write(await store.getSerializedTurnResult('process-restart-run') || 'missing');
    })().catch((error) => { console.error(error); process.exitCode = 1; });
  `], { env, encoding: 'utf8' });
  assert.equal(reader.status, 0, reader.stderr);
  assert.equal(reader.stdout, '{"reply":"durable"}');
});

test('HTTP result endpoint requires exact bearer auth even on loopback', async (t) => {
  const api = require('../api-memda');
  const store = require('../coding/turn-result-store');
  store._resetForTest({ enabled: true, dataDir: makeDataDir() });
  const full = { codingRunId: 'run-auth', reply: 'authorized result' };
  await store.storeTurnResult(full.codingRunId, full);

  const token = 'test-boundary-token';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    api.handleMemdaApi(req, res, url, { apiToken: token });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const request = (headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/memda/coding/turn-result/run-auth', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks)) }));
    }).on('error', reject);
  });

  const unauthorized = await request();
  assert.equal(unauthorized.status, 401);
  assert.deepEqual(unauthorized.json, { error: 'Unauthorized' });

  const wrongScheme = await request({ authorization: token });
  assert.equal(wrongScheme.status, 401);

  const wrongToken = await request({ authorization: `Bearer ${token}-wrong` });
  assert.equal(wrongToken.status, 401);

  const authorized = await request({ authorization: `Bearer ${token}` });
  assert.equal(authorized.status, 200);
  assert.deepEqual(authorized.json, { data: full });
});

test('HTTP result endpoint returns 503 when bearer auth is not configured', async (t) => {
  const api = require('../api-memda');
  const server = http.createServer((req, res) => {
    api.handleMemdaApi(req, res, new URL(req.url, 'http://localhost'), { apiToken: '' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const response = await new Promise((resolve, reject) => {
    http.get({
      host: '127.0.0.1',
      port,
      path: '/api/memda/coding/turn-result/any-run',
      headers: { authorization: 'Bearer anything' },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks)) }));
    }).on('error', reject);
  });
  assert.equal(response.status, 503);
  assert.deepEqual(response.json, { error: 'turn result authentication unavailable' });
});
