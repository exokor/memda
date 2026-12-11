'use strict';

// Verifies the brain write-lock probes aggregate acquire/hold/wait stats per label.
// Runs against an isolated temp brain DB — never the live/primary database.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// This probe intentionally imports brain.js directly against an isolated temp
// database. CTM-launched coding shells can inherit CTM_PROCESS_ROLE, which is
// correct for production owner-guarding but wrong for this Memda-only test.
const brain = require('../brain');

let dir;
let savedRoleEnv;

before(() => {
  // Set in before(), restored in after() (never at module top level). The probes
  // need the WRITER open, which is reserved for an owner role.
  savedRoleEnv = { CTM_PROCESS_ROLE: process.env.CTM_PROCESS_ROLE, MEMDA_PROCESS_ROLE: process.env.MEMDA_PROCESS_ROLE };
  delete process.env.CTM_PROCESS_ROLE;
  process.env.MEMDA_PROCESS_ROLE = 'memda-daemon';
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-wl-probes-'));
  try { brain.closeDb(true); } catch {}
  brain.initDb(path.join(dir, 'probe.db'));
  // Hard guard against the live-DB incident.
  assert.ok(brain.getDbPath().startsWith(dir), `expected isolated DB, got ${brain.getDbPath()}`);
});

after(() => {
  try { brain.closeDb(true); } catch {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  for (const [key, value] of Object.entries(savedRoleEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('getWriteLockStats aggregates writes by label with percentiles', () => {
  brain.resetWriteLockStats();
  const d = brain.getDb();
  d.exec('CREATE TABLE wl_probe (id INTEGER PRIMARY KEY, n TEXT)'); // exec
  for (let i = 0; i < 4; i += 1) {
    d.prepare('INSERT INTO wl_probe (n) VALUES (?)').run('x' + i); // statement ×4
  }

  const stats = brain.getWriteLockStats();
  assert.equal(typeof stats.pid, 'number', 'reports the process pid (cross-process axis)');
  assert.ok(stats.acquires >= 5, 'exec + 4 statements counted');
  assert.equal(stats.busy, 0, 'no contention in a single-process test');
  assert.ok(stats.hold.p50, 'hold p50 bucket reported');

  const byLabel = Object.fromEntries(stats.topLabelsByHold.map((l) => [l.label, l]));
  assert.ok(byLabel.statement.acquires >= 4, 'statement acquires tracked');
  // topLabelsByHold sorted by descending total hold time.
  const sums = stats.topLabelsByHold.map((l) => l.holdSumMs);
  for (let i = 1; i < sums.length; i += 1) {
    assert.ok(sums[i - 1] >= sums[i], 'labels sorted by descending hold time');
  }
});

test('resetWriteLockStats returns the prior snapshot and clears counters', () => {
  brain.resetWriteLockStats();
  const d = brain.getDb();
  d.prepare('INSERT INTO wl_probe (n) VALUES (?)').run('again');
  const prior = brain.resetWriteLockStats();
  assert.ok(prior.acquires >= 1, 'prior snapshot carried the write');
  assert.equal(brain.getWriteLockStats().acquires, 0, 'counters cleared after reset');
});

test('write-lock timeout defaults are fail-fast on main and bounded in workers', () => {
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs({}, true),
    0,
    'daemon main thread stays fail-fast so HTTP is not blocked by DB lock waits',
  );
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs({}, false),
    5000,
    'runtime workers wait briefly for harmless cross-worker contention',
  );
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs({ MEMDA_WORKER_SQLITE_WRITE_LOCK_TIMEOUT_MS: '1234' }, false),
    1234,
    'worker-specific timeout can be tuned',
  );
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs({ MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS: '77' }, false),
    77,
    'explicit legacy timeout still wins everywhere',
  );
});

test('write-lock tier is keyed on process ROLE for the owner worker, not isMainThread', () => {
  // The brain OWNER forks as a CHILD PROCESS (BrainOwnerWorkerClient._spawnOwnerProcess),
  // not a worker_thread — inside it, node:worker_threads' isMainThread is TRUE. Before
  // this fix, that made the owner fall into the `!mainThread` branch's else (i.e. the
  // 0ms fail-fast tier meant for the daemon main thread) instead of its intended bounded
  // wait. MEMDA_PROCESS_ROLE='brain-owner-worker' is set by _buildOwnerEnv before fork.
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs({ MEMDA_PROCESS_ROLE: 'brain-owner-worker' }, true),
    5000,
    'owner worker (forked child process, isMainThread=true) gets the bounded tier',
  );
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs(
      { MEMDA_PROCESS_ROLE: 'brain-owner-worker', MEMDA_WORKER_SQLITE_WRITE_LOCK_TIMEOUT_MS: '1234' },
      true,
    ),
    1234,
    'owner worker tier is tunable via the same worker-tier env var',
  );
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs(
      { MEMDA_PROCESS_ROLE: 'brain-owner-worker', MEMDA_SQLITE_WRITE_LOCK_TIMEOUT_MS: '77' },
      true,
    ),
    77,
    'explicit legacy timeout still wins over the owner-role tier',
  );
  // Daemon main thread (also isMainThread=true) must keep its current 0ms tier unchanged.
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs({ MEMDA_PROCESS_ROLE: 'memda-daemon' }, true),
    0,
    'daemon main thread tier is unchanged by the role-based fix',
  );
  // Any other forked-process role (e.g. the one-shot coding-journal-writer-child) is
  // explicitly out of scope for this fix and must keep its current behavior too.
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs({ MEMDA_PROCESS_ROLE: 'coding-journal-writer-child' }, true),
    0,
    'other forked-process roles are unaffected',
  );
  // Real worker_threads workers (isMainThread=false) are unaffected either way.
  assert.equal(
    brain.__testing._sqliteWriteLockTimeoutMs({ MEMDA_PROCESS_ROLE: 'memda-runtime-worker' }, false),
    5000,
    'real worker_threads workers keep resolving via isMainThread=false',
  );
});
