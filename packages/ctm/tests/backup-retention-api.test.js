'use strict';

// @test-inputs: ../lib/server-api-model-bridge-wiring.js

// The CTM backup-retention setting API module + the worker-thread plumbing that carries the value to the
// backup worker. Unit tier: fake db / response recorder, no SQLite, no server boot.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const backupRetentionApi = require('../lib/api/backup-retention');
const backupRetention = require('@memda/shared/backup-retention');
const { createOnlineBackupRunner } = require('../lib/online-backup-worker-client');

const DAILY = [
  'task-manager-2026-10-21T00-20-00-daily.db.gz',
  'task-manager-2026-10-22T00-20-00-daily.db.gz',
  'task-manager-2026-10-23T00-20-00-daily.db.gz',
  'task-manager-2026-10-24T00-20-00-daily.db.gz',
  'task-manager-2026-10-25T00-20-00-daily.db.gz',
];

function dailyRows() {
  return DAILY.map((name) => ({
    name,
    // 'task-manager-<date>-daily.db.gz' -> '<date>'
    createdAt: `${name.slice('task-manager-'.length, 'task-manager-'.length + 10)}T00:20:00.000Z`,
  }));
}

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = String(body || ''); },
  };
}

function fakeDb({ retentionDays = 3, stored = null, backups = dailyRows(), readThrows = false } = {}) {
  let value = retentionDays;
  let storedValue = stored;
  return {
    calls: { setBackupRetentionDays: [], setSetting: [] },
    getBackupRetentionDays: () => value,
    setBackupRetentionDays: (days) => {
      value = backupRetention.normalizeRetentionDays(days);
      return value;
    },
    getSetting: async () => {
      if (readThrows) throw new Error('boom');
      return storedValue;
    },
    setSetting: async (key, v) => { storedValue = v; },
    listBackupsAsync: async () => backups,
  };
}

function configureApi(db, readBody, extraDeps = {}) {
  const dbProxy = {
    getBackupRetentionDays: () => db.getBackupRetentionDays(),
    setBackupRetentionDays: (days) => {
      db.calls.setBackupRetentionDays.push(days);
      return db.setBackupRetentionDays(days);
    },
    getSetting: (...args) => db.getSetting(...args),
    setSetting: async (key, v) => {
      db.calls.setSetting.push([key, v]);
      return db.setSetting(key, v);
    },
    listBackupsAsync: (...args) => db.listBackupsAsync(...args),
  };
  backupRetentionApi.configure({
    db: dbProxy,
    readBody: readBody || (async () => ({})),
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
    ...extraDeps,
  });
}

test('GET returns the effective value, its source, and the expiring names', async () => {
  const db = fakeDb({ retentionDays: 3, stored: null });
  configureApi(db);
  const res = responseRecorder();
  await backupRetentionApi.handleGet({}, res);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {
    retention_days: 3,
    default_retention_days: 3,
    min: 1,
    max: 365,
    source: 'default',
    expiring: ['task-manager-2026-10-22T00-20-00-daily.db.gz', 'task-manager-2026-10-21T00-20-00-daily.db.gz'],
  });
});

test('a stored setting flips source to settings', async () => {
  const db = fakeDb({ retentionDays: 5, stored: 5 });
  configureApi(db);
  const res = responseRecorder();
  await backupRetentionApi.handleGet({}, res);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).source, 'settings');
  assert.equal(JSON.parse(res.body).retention_days, 5);
});

test('a getSetting failure degrades to source "default" without failing the request', async () => {
  const db = fakeDb({ retentionDays: 3, readThrows: true });
  configureApi(db);
  const res = responseRecorder();
  await backupRetentionApi.handleGet({}, res);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).source, 'default');
});

test('PUT {retention_days:5} persists the value and returns the GET body', async () => {
  const db = fakeDb({ retentionDays: 3, stored: null });
  configureApi(db, async () => ({ retention_days: 5 }));
  const res = responseRecorder();
  await backupRetentionApi.handlePut({ method: 'PUT' }, res);
  assert.equal(res.status, 200);
  assert.deepEqual(db.calls.setBackupRetentionDays, [5]);
  assert.deepEqual(db.calls.setSetting, [['backup_retention_days', 5]]);
  assert.equal(db.getBackupRetentionDays(), 5);
  const payload = JSON.parse(res.body);
  assert.equal(payload.retention_days, 5);
  assert.equal(payload.source, 'settings');
});

test('PUT rejects 0, {}, and "5d" with retention_days_invalid and writes nothing', async () => {
  for (const bad of [{ retention_days: 0 }, {}, { retention_days: '5d' }]) {
    const db = fakeDb({ retentionDays: 3, stored: null });
    configureApi(db, async () => bad);
    const res = responseRecorder();
    await backupRetentionApi.handlePut({ method: 'PUT' }, res);
    assert.equal(res.status, 400, JSON.stringify(bad));
    assert.deepEqual(JSON.parse(res.body), { error: 'retention_days_invalid', min: 1, max: 365 });
    assert.deepEqual(db.calls.setSetting, [], JSON.stringify(bad));
    assert.deepEqual(db.calls.setBackupRetentionDays, [], JSON.stringify(bad));
  }
});

test('a malformed body is rejected as invalid_body and writes nothing', async () => {
  const db = fakeDb({ retentionDays: 3, stored: null });
  configureApi(db, async () => { throw new Error('Unexpected token'); });
  const res = responseRecorder();
  await backupRetentionApi.handlePut({ method: 'PUT' }, res);
  assert.equal(res.status, 400);
  assert.deepEqual(JSON.parse(res.body), { error: 'invalid_body' });
  assert.deepEqual(db.calls.setSetting, []);
  assert.deepEqual(db.calls.setBackupRetentionDays, []);
});

test('the module exports the documented surface', () => {
  assert.equal(typeof backupRetentionApi.configure, 'function');
  assert.equal(typeof backupRetentionApi.register, 'function');
  assert.equal(typeof backupRetentionApi.handleGet, 'function');
  assert.equal(typeof backupRetentionApi.handlePut, 'function');
});

test('the runner passes getRetentionDays() into workerData.retentionDays', async () => {
  const captured = [];
  class FakeWorker {
    constructor(workerPath, options) { captured.push({ workerPath, options }); }
    on(event, cb) {
      if (event === 'message') setImmediate(() => cb({ ok: true, result: { backupName: 'x' } }));
      return this;
    }
    terminate() {}
  }
  const runner = createOnlineBackupRunner({
    getDbPath: () => '/x.db',
    getBackupDir: () => '/b',
    getRetentionDays: () => 4,
    WorkerClass: FakeWorker,
    workerPath: '/tmp/ctm-fake-worker.js',
  });
  await runner({ kind: 'create-backup' });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].options.workerData.retentionDays, 4);
});

test('an absent getRetentionDays leaves workerData.retentionDays undefined', async () => {
  const captured = [];
  class FakeWorker {
    constructor(workerPath, options) { captured.push({ workerPath, options }); }
    on(event, cb) {
      if (event === 'message') setImmediate(() => cb({ ok: true, result: {} }));
      return this;
    }
    terminate() {}
  }
  const runner = createOnlineBackupRunner({
    getDbPath: () => '/x.db',
    getBackupDir: () => '/b',
    WorkerClass: FakeWorker,
    workerPath: '/tmp/ctm-fake-worker.js',
  });
  await runner({ kind: 'create-backup' });
  assert.equal(captured[0].options.workerData.retentionDays, undefined);
});

test('the runner carries a numeric minFreeBytes (disk-floor override) into workerData', async () => {
  const captured = [];
  class FakeWorker {
    constructor(workerPath, options) { captured.push(options.workerData); }
    on(event, cb) {
      if (event === 'message') setImmediate(() => cb({ ok: true, result: { backupName: 'x' } }));
      return this;
    }
    terminate() {}
  }
  const runner = createOnlineBackupRunner({
    getDbPath: () => '/x.db',
    getBackupDir: () => '/b',
    WorkerClass: FakeWorker,
    workerPath: '/tmp/ctm-fake-worker.js',
  });

  await runner({ kind: 'create-backup', minFreeBytes: 4096 });
  await runner({ kind: 'create-backup', minFreeBytes: 'not-a-number' });
  assert.equal(captured[0].minFreeBytes, 4096, 'a numeric override crosses the worker boundary');
  assert.equal(captured[1].minFreeBytes, undefined, 'a function or junk override is dropped, never forwarded');
});

test('a skipped backup is reported on the main thread and still resolves', async () => {
  class SkippingWorker {
    constructor() {}
    on(event, cb) {
      if (event === 'message') setImmediate(() => cb({ ok: true, result: { skipped: true, reason: 'insufficient_space' } }));
      return this;
    }
    terminate() {}
  }
  const runner = createOnlineBackupRunner({
    getDbPath: () => '/x.db',
    getBackupDir: () => '/b',
    WorkerClass: SkippingWorker,
    workerPath: '/tmp/ctm-fake-worker.js',
  });
  const logged = [];
  const realError = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  try {
    const result = await runner({ kind: 'create-backup' });
    assert.equal(result.skipped, true);
    assert.match(logged.join('\n'), /online backup skipped: insufficient_space/);
  } finally {
    console.error = realError;
  }
});

test('server.js wires the API module and the runner retention dep', () => {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.match(source, /getRetentionDays: \(\) => dbModule\.getBackupRetentionDays\(\),/);
  const wiringSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'server-api-model-bridge-wiring.js'), 'utf8');
  assert.match(wiringSource, /S\.backupRetentionApi\.configure\(\{ db: require\('\.\.\/db-owner-client'\), readBody: S\.readBody, sendJsonResponse: handleMemda\.sendJsonResponse, getSetting: \(key, defaultValue\) => S\._controlSnapshot\.getSetting\(key, defaultValue\) \}\);/);
  assert.match(wiringSource, /S\.backupRetentionApi\.register\(\);/);
});

test('an injected getSetting (the published control snapshot) wins over db.getSetting', async () => {
  // Production main thread refuses direct sync DB reads in the request zone; server.js injects
  // _controlSnapshot.getSetting. The db fallback must not be consulted when it is present.
  const db = fakeDb({ retentionDays: 5, readThrows: true });
  configureApi(db, null, {
    getSetting: (key, defaultValue) => (key === 'backup_retention_days' ? 5 : defaultValue),
  });
  const res = responseRecorder();
  await backupRetentionApi.handleGet({}, res);
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).source, 'settings');
});
