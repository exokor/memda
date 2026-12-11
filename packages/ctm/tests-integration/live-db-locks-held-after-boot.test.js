'use strict';

// The lock-release enforcement suite (POSIX close() releases the whole process's locks).
//
// The enforcement meta-test: boot a REAL server on a fixture data dir whose core/telemetry
// domains are split AND flipped, wait until its post-listen integrity probe has reported on
// both (`[db-integrity] file=core.db result=ok`, `... file=telemetry.db result=ok`), and then
// run the lock oracle against task-manager.db, core.db and
// telemetry.db.
//
// Each oracle child opens the file with locking_mode=EXCLUSIVE, busy timeout 0, and reads once.
// It is REFUSED ("database is locked") only while the server process still holds an advisory
// lock on that file. The boot probe used to read the db header with fs.openSync/readSync/
// closeSync; on POSIX the close() releases every lock the whole process holds on the file, so
// the core.db/telemetry.db assertions FAILED before (proof captured in the change's report).
//
// The test process itself must hold NO lock on those files: it clones the fixture, then closes
// its own writer (and asserts the native handles really closed) BEFORE starting the server, so
// every lock the oracle sees belongs to the server process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const tempDb = require('../tests/helpers/temp-db');
const { startServer } = require('../tests/helpers/server-fixture');
const { waitFor } = require('../../../tools/wait-for');

const ORACLE_TIMEOUT_MS = 15_000;

// The lock oracle.
function runLockOracle(dbPath) {
  const script = [
    'const D = require(process.argv[1]);',
    'const b = new D(process.argv[2], { timeout: 0 });',
    "b.pragma('locking_mode=EXCLUSIVE');",
    "b.prepare('select 1 as one').get();",
    'b.close();',
  ].join('\n');
  return spawnSync(process.execPath, ['-e', script, require.resolve('better-sqlite3'), dbPath], {
    encoding: 'utf8',
    timeout: ORACLE_TIMEOUT_MS,
  });
}

test('after boot, CTM still holds its SQLite locks on task-manager.db, core.db and telemetry.db', async (t) => {
  const savedDataDir = process.env.CTM_DATA_DIR;
  const savedDomainSplit = process.env.CTM_DB_DOMAIN_SPLIT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-live-db-locks-'));
  const servers = [];
  let ownedDb = null;
  let handlesClosed = false;

  t.after(async () => {
    for (const server of servers) { try { await server.stop(); } catch { /* expected: best-effort teardown */ } }
    if (ownedDb && !handlesClosed) {
      try { ownedDb.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: best-effort teardown */ }
    }
    try {
      delete require.cache[require.resolve('../db')];
      if (savedDataDir === undefined) delete process.env.CTM_DATA_DIR; else process.env.CTM_DATA_DIR = savedDataDir;
      if (savedDomainSplit === undefined) delete process.env.CTM_DB_DOMAIN_SPLIT; else process.env.CTM_DB_DOMAIN_SPLIT = savedDomainSplit;
      require('../db');
    } catch { /* expected: restoring the module cache is best-effort teardown */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* expected: best-effort teardown */ }
  });

  // 1. A fixture data dir whose core/telemetry sibling files exist AND are flipped.
  process.env.CTM_DATA_DIR = root;
  process.env.CTM_DB_DOMAIN_SPLIT = '1';
  delete require.cache[require.resolve('../db')];
  ownedDb = require('../db');
  tempDb.cloneDb(root, { dbModule: ownedDb });

  const basePath = path.join(root, 'task-manager.db');
  const corePath = path.join(root, 'core.db');
  const telemetryPath = path.join(root, 'telemetry.db');
  for (const [name, file] of [['task-manager.db', basePath], ['core.db', corePath], ['telemetry.db', telemetryPath]]) {
    assert.ok(fs.existsSync(file), `fixture data dir must contain a split+flipped ${name}`);
  }

  // Close every native handle this process owns, and prove it: from here on, ANY lock the
  // oracle sees on those files belongs to the server process, never to this test.
  const writerHandles = [ownedDb.getDb(), ownedDb.getDomainDb('core'), ownedDb.getDomainDb('telemetry')];
  ownedDb.closeDb({ checkpointMode: 'NONE' });
  handlesClosed = true;
  for (const handle of writerHandles) assert.equal(handle.open, false, 'the fixture writer handle must really be closed');

  // 2. Boot the real server on that data dir and wait for the post-listen integrity probe to
  //    report on BOTH domains (a `skipped` line would mean the probe never touched the file,
  //    which would make every assertion below vacuous).
  const server = await startServer({ dataDir: root, env: { CTM_DB_DOMAIN_SPLIT: '1' } });
  servers.push(server);

  await waitFor(() => {
    const log = server.getLog();
    return log.includes('[db-integrity] file=core.db result=ok')
      && log.includes('[db-integrity] file=telemetry.db result=ok');
  }, { timeoutMs: 60_000, intervalMs: 100, label: '[db-integrity] probe results for core.db and telemetry.db' });

  // 3. The server process must still hold its locks on all three files.
  for (const [name, file] of [['task-manager.db', basePath], ['core.db', corePath], ['telemetry.db', telemetryPath]]) {
    const result = runLockOracle(file);
    assert.notEqual(result.status, 0,
      `the server must still hold a lock on ${name}: the EXCLUSIVE oracle child succeeded (stdout=${result.stdout} stderr=${result.stderr})`);
    assert.match(String(result.stderr), /database is locked|SQLITE_BUSY/i,
      `the oracle must be refused by the lock, not by another error, on ${name}: ${result.stderr}`);
  }
});
