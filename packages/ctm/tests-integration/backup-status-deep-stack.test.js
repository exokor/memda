'use strict';

// a crash loop: `RangeError: Maximum call stack size exceeded` at
// node:internal/fs/promises `binding.readdir`, exit status 7. getHostedBackupStatus() is reached from
// the instance-manifest build on whatever stack its caller has. Its stale-while-revalidate refresh
// used to call listBackupsAsync() on that stack; the listing's first statement is a synchronous
// binding.readdir, which overflowed when the caller was already deep, and the rejection's own
// PromiseRejectCallback overflowed again. These tests call it from a nearly exhausted stack and
// require that (a) no listing work runs on the caller's frame and (b) the refresh still lands.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { waitFor } = require('../../../tools/wait-for');

let tmpDir = '';
let dataDir = '';
let db = null;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-backup-deep-stack-'));
  dataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(path.join(dataDir, 'backups'), { recursive: true });
  process.env.CTM_DATA_DIR = dataDir;
  delete require.cache[require.resolve('../db')];
  db = require('../db');
});

after(() => {
  try { if (db) db.closeDb({ checkpointMode: 'NONE' }); } catch { /* expected: teardown of a db the test never opened */ }
  delete require.cache[require.resolve('../db')];
  delete process.env.CTM_DATA_DIR;
  if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: best-effort tmp cleanup */ } }
});

function addBackup(stamp) {
  fs.writeFileSync(path.join(dataDir, 'backups', `task-manager-${stamp}-daily.db`), 'x'.repeat(32));
}

function backupNames(status) {
  return JSON.stringify(status);
}

// Recurse until the stack overflows, then return the depth reached.
function maxDepth() {
  let depth = 0;
  function dive() { depth += 1; dive(); }
  try { dive(); } catch { /* expected: the overflow is the measurement */ }
  return depth;
}

// Call `fn` at `depth` frames below the current one.
function callAtDepth(depth, fn) {
  if (depth <= 0) return fn();
  return callAtDepth(depth - 1, fn);
}

test('the expired-cache refresh starts no listing on the caller stack', async (t) => {
  addBackup('2026-12-01T00-00-00');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const first = db.getHostedBackupStatus();
  t.mock.timers.tick(60_000);
  addBackup('2026-12-02T00-00-00');

  const originalReaddir = fs.promises.readdir;
  let syncReaddirs = 0;
  let inCaller = true;
  fs.promises.readdir = function patchedReaddir(...args) {
    if (inCaller) syncReaddirs += 1;
    return originalReaddir.apply(this, args);
  };
  try {
    const served = db.getHostedBackupStatus();
    inCaller = false;
    assert.equal(syncReaddirs, 0, 'the background listing must not start on the caller\'s stack');
    assert.deepEqual(served, first, 'the stale value is served while the refresh runs');
    const refreshed = await waitFor(() => {
      const current = db.getHostedBackupStatus();
      return backupNames(current) !== backupNames(first) ? current : null;
    }, { label: 'background refresh landed' });
    assert.notDeepEqual(refreshed, first);
  } finally {
    fs.promises.readdir = originalReaddir;
  }
});

test('a call from a nearly exhausted stack still refreshes (no overflow inside the listing)', async (t) => {
  // An hour past the previous test's mocked clock, so its cache entry is not "from the future".
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_600_000 });
  const first = db.getHostedBackupStatus();
  t.mock.timers.tick(60_000);
  addBackup('2026-12-03T00-00-00');

  // Find the deepest point from which getHostedBackupStatus() returns without throwing. Before the
  // fix that point is where listBackupsAsync()'s synchronous readdir overflows (the listing rejects,
  // the stale value stays forever); after it the listing runs on a fresh stack and lands.
  const limit = maxDepth();
  let served = null;
  for (let headroom = 1; headroom < limit; headroom += 1) {
    try {
      served = callAtDepth(limit - headroom, () => db.getHostedBackupStatus());
      break;
    } catch {
      // expected: too deep for the call's own synchronous frames; step back one frame and retry
    }
  }
  assert.ok(served, 'getHostedBackupStatus returned from some depth below the overflow');
  const refreshed = await waitFor(() => {
    const current = db.getHostedBackupStatus();
    return backupNames(current) !== backupNames(first) ? current : null;
  }, { label: 'deep-stack refresh landed' }); // No short deadline; waitFor's hang guard is the cap
  assert.notDeepEqual(refreshed, first, 'the refresh kicked from a deep stack picked up the new backup');
});
