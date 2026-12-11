'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSqliteOwnerWriteQueue } = require('@memda/shared/sqlite-owner-write-queue');
const tempDb = require('../tests/helpers/temp-db');

const ROOT = path.resolve(__dirname, '..');
const DB_MODULE_PATH = path.join(ROOT, 'db.js');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadFreshCtmDb(dataDir) {
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db.js')];
  return require('../db.js');
}

function runNode(script, env) {
  return spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve(ROOT, '../..'),
    env: {
      ...process.env,
      CTM_DB_BACKEND: 'sqlite',
      CTM_DB_SHADOW_SCOPE: '',
      CTM_DB_SHADOW_ALLOW_WILDCARD: '',
      ...env,
    },
    encoding: 'utf8',
    // This spawns a full `db.js` boot (the entire migration ladder: dozens of
    // ensureXxxSchema()/pragma/exec calls). Each op is individually bounded by db.js's
    // own request-guard budget, but their SUM is not, and under host write-lock
    // contention (see [sqlite-write-lock] slow / [db-budget] in this file's evidence)
    // the whole ladder legitimately runs past what looks like a generous ceiling. This
    // spawnSync timeout is this test FILE's own fixture guard against a genuine hang
    // (e.g. the crash test's mid-transaction SIGKILL never landing) -- it is not a
    // product default, not node:test's own --test-timeout, and not the file-tier
    // ceiling (300_000ms for tests-integration/). 10s was tight enough to fire on
    // slow-but-legitimate migration work under load; widened to 60s, still a small
    // fraction of the file's own timeout budget.
    timeout: 60000,
  });
}

test('SqliteOwnerWriteQueue serializes writes and rejects late enqueues on close', async () => {
  const queue = createSqliteOwnerWriteQueue({ name: 'unit-queue', maxDepth: 10 });
  const events = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

  const first = queue.enqueue(async () => {
    events.push('first:start');
    await firstGate;
    events.push('first:end');
    return 'first';
  }, { label: 'first' });
  await Promise.resolve();

  const second = queue.enqueue(() => {
    events.push('second');
    return 'second';
  }, { label: 'second' });

  assert.equal(queue.getStatus().running, true);
  assert.equal(queue.getStatus().pending, 1);
  releaseFirst();
  assert.deepEqual(await Promise.all([first, second]), ['first', 'second']);
  assert.deepEqual(events, ['first:start', 'first:end', 'second']);

  const closed = await queue.close({ drain: true, timeoutMs: 500 });
  assert.equal(closed.drained, true);
  await assert.rejects(
    queue.enqueue(() => 'late'),
    (err) => err && err.code === 'SQLITE_OWNER_WRITE_QUEUE_CLOSED'
  );
});

test('SqliteOwnerWriteQueue close without drain rejects pending writes but lets active write finish', async () => {
  const queue = createSqliteOwnerWriteQueue({ name: 'close-queue', maxDepth: 10 });
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });

  const first = queue.enqueue(async () => {
    await firstGate;
    return 'first';
  }, { label: 'first' });
  await Promise.resolve();

  const second = queue.enqueue(() => 'second', { label: 'second' });
  const closed = await queue.close({ drain: false });
  assert.equal(closed.drained, false);

  await assert.rejects(
    second,
    (err) => err && err.code === 'SQLITE_OWNER_WRITE_QUEUE_CLOSED'
  );
  releaseFirst();
  assert.equal(await first, 'first');
});

test('CTM owner write queue serializes owner writes while direct reads stay available', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-queue-'));
  const previousDataDir = process.env.CTM_DATA_DIR;
  const dbPath = path.join(dir, "task-manager.db");
  const dbModule = loadFreshCtmDb(dir);
  try {
    tempDb.cloneDb(path.dirname(dbPath), { name: path.basename(dbPath), dbModule: dbModule });
    await dbModule.enqueueOwnerWrite('probe:create', (d) => {
      d.exec('CREATE TABLE IF NOT EXISTS owner_queue_probe (id INTEGER PRIMARY KEY, value TEXT)');
    });

    const events = [];
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const first = dbModule.enqueueOwnerWrite('probe:first', async (d) => {
      events.push('first:start');
      await firstGate;
      d.prepare('INSERT INTO owner_queue_probe (value) VALUES (?)').run('first');
      events.push('first:end');
    });
    await Promise.resolve();

    const second = dbModule.enqueueOwnerWrite('probe:second', (d) => {
      events.push('second');
      d.prepare('INSERT INTO owner_queue_probe (value) VALUES (?)').run('second');
    });

    assert.equal(dbModule.getOwnerWriteQueueStatus().pending, 1);
    // enqueueOwnerWrite() always hands its callback getDomainDb('core') (db.js:3780) —
    // owner_queue_probe is a synthetic test-only table with no real classification, so
    // read it back through the same domain the writer used, not the plain base handle,
    // which is a different file once the split has flipped.
    assert.equal(dbModule.getDomainDb('core').prepare('SELECT COUNT(*) AS c FROM owner_queue_probe').get().c, 0);

    releaseFirst();
    await Promise.all([first, second]);
    const rows = dbModule.getDomainDb('core').prepare('SELECT value FROM owner_queue_probe ORDER BY id').all();
    assert.deepEqual(rows, [{ value: 'first' }, { value: 'second' }]);
    assert.deepEqual(events, ['first:start', 'first:end', 'second']);

    const drained = await dbModule.drainOwnerWrites({ timeoutMs: 500 });
    assert.equal(drained.ok, true);
    assert.equal(drained.timedOut, false);
  } finally {
    try { dbModule.closeDb({ checkpointMode: 'NONE' }); } catch {}
    delete require.cache[require.resolve('../db.js')];
    if (previousDataDir === undefined) delete process.env.CTM_DATA_DIR;
    else process.env.CTM_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CTM owner write queue drains cleanly across process restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-restart-'));
  const dbPath = path.join(dir, 'task-manager.db');
  try {
    const writer = runNode(`
      (async () => {
        const dbm = require(${JSON.stringify(DB_MODULE_PATH)});
        dbm.initDb(${JSON.stringify(dbPath)});
        await dbm.enqueueOwnerWrite('restart:probe', (d) => {
          d.exec('CREATE TABLE IF NOT EXISTS owner_queue_probe (id INTEGER PRIMARY KEY, value TEXT)');
          d.prepare('INSERT INTO owner_queue_probe (value) VALUES (?)').run('persisted');
        });
        const drained = await dbm.drainOwnerWrites({ timeoutMs: 2000 });
        if (!drained.ok) throw new Error('owner write queue did not drain');
        dbm.closeDb({ checkpointMode: 'NONE' });
      })().catch((err) => {
        console.error(err && err.stack || err);
        process.exit(1);
      });
    `, { CTM_DATA_DIR: dir });
    assert.equal(writer.status, 0, writer.stderr || writer.stdout);

    const reader = runNode(`
      const dbm = require(${JSON.stringify(DB_MODULE_PATH)});
      dbm.initDb(${JSON.stringify(dbPath)});
      const quick = dbm.getDb().pragma('quick_check', { simple: true });
      // owner_queue_probe was written via enqueueOwnerWrite(), whose callback always gets
      // getDomainDb('core') (db.js) — read it back through the same domain.
      const row = dbm.getDomainDb('core').prepare('SELECT COUNT(*) AS c FROM owner_queue_probe WHERE value = ?').get('persisted');
      dbm.closeDb({ checkpointMode: 'NONE' });
      if (quick !== 'ok' || row.c !== 1) process.exit(2);
    `, { CTM_DATA_DIR: dir });
    assert.equal(reader.status, 0, reader.stderr || reader.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CTM recovers after process crash during a queued write transaction', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-owner-crash-'));
  const dbPath = path.join(dir, 'task-manager.db');
  try {
    const crashed = runNode(`
      const dbm = require(${JSON.stringify(DB_MODULE_PATH)});
      const d = dbm.initDb(${JSON.stringify(dbPath)});
      d.exec('CREATE TABLE IF NOT EXISTS owner_queue_crash_probe (id INTEGER PRIMARY KEY, value TEXT)');
      const txn = d.transaction(() => {
        d.prepare('INSERT INTO owner_queue_crash_probe (value) VALUES (?)').run('lost');
        process.kill(process.pid, 'SIGKILL');
      });
      txn.immediate();
    `, { CTM_DATA_DIR: dir });
    assert.equal(crashed.signal, 'SIGKILL', crashed.stderr || crashed.stdout);

    const verifier = runNode(`
      const fs = require('node:fs');
      const dbm = require(${JSON.stringify(DB_MODULE_PATH)});
      dbm.initDb(${JSON.stringify(dbPath)});
      const quick = dbm.getDb().pragma('quick_check', { simple: true });
      const row = dbm.getDb().prepare('SELECT COUNT(*) AS c FROM owner_queue_crash_probe').get();
      // The record is NOT unlinked on release, so "the crashed writer's lock file is gone"
      // is not what recovery means any more. Recovery means the record at the lock path parses, is
      // protocol 2, and no longer names the crashed pid — this verifier's own writes re-stamped it.
      let record = null;
      try { record = JSON.parse(fs.readFileSync(${JSON.stringify(`${dbPath}.write-lock`)}, 'utf8')); } catch {}
      dbm.closeDb({ checkpointMode: 'NONE' });
      if (quick !== 'ok' || row.c !== 0
        || !record || record.protocol !== 2 || record.pid !== process.pid) process.exit(2);
    `, { CTM_DATA_DIR: dir });
    assert.equal(verifier.status, 0, verifier.stderr || verifier.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
