'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { hangGuardMsFor } = require('../../../tools/wait-for');

const ROOT = path.resolve(__dirname, '..');
const BRAIN_MODULE_PATH = path.join(ROOT, 'brain.js');

function loadFreshBrain(dataDir) {
  process.env.MEMDA_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../brain.js')];
  return require('../brain.js');
}

// The crash test runs two children back to back. Each gets half the file's hang guard:
// a literal 10 s bound killed a healthy child with SIGTERM under load (brain init alone
// can take >10 s on a loaded host) before it reached its own
// SIGKILL, so the test failed for timing, not for recovery. Only a real hang ends a child.
const CHILD_HANG_GUARD_MS = Math.floor(hangGuardMsFor(__filename) / 2);

function runNode(script, env) {
  return spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve(ROOT, '../..'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: CHILD_HANG_GUARD_MS,
  });
}

function childDiagnostic(child) {
  const reason = child.error ? `${child.error.code || child.error.message} after the ${CHILD_HANG_GUARD_MS} ms hang guard; ` : '';
  return `${reason}${child.stderr || child.stdout}`;
}

test('Memda brain owner write queue drains before close and survives restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-queue-'));
  const previousDataDir = process.env.MEMDA_DATA_DIR;
  const dbPath = path.join(dir, 'memda-brain.db');
  const brain = loadFreshBrain(dir);
  try {
    brain.initDb(dbPath);
    await brain.enqueueOwnerWrite('probe:create', (d) => {
      d.exec('CREATE TABLE IF NOT EXISTS owner_queue_probe (id INTEGER PRIMARY KEY, value TEXT)');
    });

    let releaseWrite;
    const gate = new Promise((resolve) => { releaseWrite = resolve; });
    const write = brain.enqueueOwnerWrite('probe:slow', async (d) => {
      await gate;
      d.prepare('INSERT INTO owner_queue_probe (value) VALUES (?)').run('drained');
    });
    await Promise.resolve();

    // 0 disables the drain deadline (packages/shared/sqlite-owner-write-queue.js:116-119
    // awaits idle with no timer), so the drain can only end on the idle event the released
    // write produces — never on a deadline the production default (DEFAULT_DRAIN_TIMEOUT_MS
    // 5000, :4) outsizes.
    const drain = brain.drainOwnerWrites({ timeoutMs: 0 });
    releaseWrite();
    await write;
    const drained = await drain;
    assert.equal(drained.ok, true);
    assert.equal(drained.timedOut, false);

    brain.closeDb(true);
    brain.initDb(dbPath);
    const row = brain.getDb().prepare('SELECT COUNT(*) AS c FROM owner_queue_probe WHERE value = ?').get('drained');
    assert.equal(row.c, 1);
  } finally {
    try { brain.closeDb(true); } catch {}
    delete require.cache[require.resolve('../brain.js')];
    if (previousDataDir === undefined) delete process.env.MEMDA_DATA_DIR;
    else process.env.MEMDA_DATA_DIR = previousDataDir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Memda brain recovers after process crash during a queued write transaction', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-crash-'));
  const dbPath = path.join(dir, 'memda-brain.db');
  try {
    const crashed = runNode(`
      const brain = require(${JSON.stringify(BRAIN_MODULE_PATH)});
      const d = brain.initDb(${JSON.stringify(dbPath)});
      d.exec('CREATE TABLE IF NOT EXISTS owner_queue_crash_probe (id INTEGER PRIMARY KEY, value TEXT)');
      const txn = d.transaction(() => {
        d.prepare('INSERT INTO owner_queue_crash_probe (value) VALUES (?)').run('lost');
        process.kill(process.pid, 'SIGKILL');
      });
      txn.immediate();
    `, { MEMDA_DATA_DIR: dir });
    assert.equal(crashed.signal, 'SIGKILL', childDiagnostic(crashed));

    const verifier = runNode(`
      const fs = require('node:fs');
      const brain = require(${JSON.stringify(BRAIN_MODULE_PATH)});
      brain.initDb(${JSON.stringify(dbPath)});
      const quick = brain.getDb().pragma('quick_check', { simple: true });
      const row = brain.getDb().prepare('SELECT COUNT(*) AS c FROM owner_queue_crash_probe').get();
      // The record is NOT unlinked on release, so "the crashed writer's lock file is gone"
      // is not what recovery means any more. Recovery means the record at the lock path parses, is
      // protocol 2, and no longer names the crashed pid — this verifier's own writes re-stamped it.
      let record = null;
      try { record = JSON.parse(fs.readFileSync(${JSON.stringify(`${dbPath}.write-lock`)}, 'utf8')); } catch {}
      brain.closeDb(true);
      if (quick !== 'ok' || row.c !== 0
        || !record || record.protocol !== 2 || record.pid !== process.pid) process.exit(2);
    `, { MEMDA_DATA_DIR: dir });
    assert.equal(verifier.status, 0, childDiagnostic(verifier));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The owner write queue emits sqlite_write_retry ONCE per contended write — never per attempt,
// never on a first-try success — with the holder's role/purpose from err.lockInfo.
test('a contended owner write emits one sqlite_write_retry naming the holder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-owner-retry-'));
  const saved = {
    MEMDA_DATA_DIR: process.env.MEMDA_DATA_DIR,
    MEMDA_SQLITE_OWNER_WRITE_LOCK_RETRIES: process.env.MEMDA_SQLITE_OWNER_WRITE_LOCK_RETRIES,
    MEMDA_SQLITE_OWNER_WRITE_LOCK_BACKOFF_MS: process.env.MEMDA_SQLITE_OWNER_WRITE_LOCK_BACKOFF_MS,
  };
  process.env.MEMDA_SQLITE_OWNER_WRITE_LOCK_RETRIES = '3';
  process.env.MEMDA_SQLITE_OWNER_WRITE_LOCK_BACKOFF_MS = '1';
  const brain = loadFreshBrain(dir);
  const telemetry = require('../telemetry');
  const originalTrack = telemetry.track;
  const events = [];
  telemetry.track = (event, meta) => { if (event === 'sqlite_write_retry') events.push(meta); };
  const busy = () => Object.assign(new Error('SQLite write lock busy pid=4242 label=x: /tmp/x.write-lock'), {
    code: 'SQLITE_WRITE_LOCK_BUSY',
    lockInfo: { pid: 4242, role: 'brain-owner-worker', purpose: 'backfill-batch' },
  });
  try {
    // A cloned pre-migrated brain, not a third initDb() in this file.
    require('../tests/helpers/temp-brain-db').cloneDb(dir, { brainModule: brain });
    let calls = 0;
    const value = await brain.enqueueOwnerWrite('probe:contended', () => {
      calls += 1;
      if (calls <= 3) throw busy();
      return 'written';
    });
    assert.equal(value, 'written');
    assert.equal(calls, 4);
    assert.deepEqual(events, [{
      source: 'owner_write_queue', label: 'probe:contended', outcome: 'ok_after_retry', retries: 3,
      holder_pid: '4242', holder_role: 'brain-owner-worker', holder_purpose: 'backfill-batch',
    }], 'exactly one event for three retries');

    events.length = 0;
    await assert.rejects(brain.enqueueOwnerWrite('probe:stuck', () => { throw busy(); }), { code: 'SQLITE_WRITE_LOCK_BUSY' });
    assert.deepEqual(events.map((e) => [e.outcome, e.retries, e.holder_role]), [['gave_up', 3, 'brain-owner-worker']], 'gave_up after three retries');

    events.length = 0;
    await brain.enqueueOwnerWrite('probe:clean', () => 'ok');
    assert.equal(events.length, 0, 'a first-try success emits nothing');
  } finally {
    telemetry.track = originalTrack;
    try { brain.closeDb(true); } catch { /* expected: the brain may already be closed */ }
    delete require.cache[require.resolve('../brain.js')];
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
