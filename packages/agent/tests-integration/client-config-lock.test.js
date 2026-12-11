'use strict';
// The dedicated client-config mutex, its
// admission matrix, the reserved-mutex-path guard and the narrow config
// capture / physical-target replacement.
//
// The OLD expectations (age-only reaping, fail-open `fn` after a timeout) are
// deliberately GONE: the new contract is FAIL-CLOSED — an admission timeout
// runs NO callback, and a legacy `client-config.lock` leaf refuses instead of
// being reaped. Every test uses a throwaway HOME + lock dir; the real
// `~/.memda` is never touched, and no test opens an independent JS FD on the
// mutex database (native connections and lstat metadata only).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');

const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { isWritableOnlyByOwner } = require('@memda/shared/owner-write-safety');
const {
  ClientConfigError,
  applySourceEdits,
  isClientConfigError,
  parseClientConfig,
} = require('../lib/mcp-client-config');
const {
  DB_FILE_NAME,
  POLL_MS,
  assertNotReserved,
  atomicWriteFileSync,
  captureClientConfigFile,
  createClientConfigLock,
  isBusyError,
  withClientConfigLock,
} = require('../lib/client-config-lock');

const DRIVER_PATH = path.join(__dirname, '..', 'tests', 'fixtures', 'client-config-lock-driver.js');
const HOLDER_PATH = path.join(__dirname, '..', 'tests', 'fixtures', 'client-config-lock-holder.js');
// A real admission waiting on another live holder is a hang guard, never a verdict:
// the deadline is the tier hang guard, not a guess at how long the holder needs.
const HANG_GUARD_MS = hangGuardMsFor(__filename);

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// The lock wrapper canonicalizes the selected lock directory exactly once, so a
// filesystem seam must match BOTH the caller's logical spelling and the
// canonical path the wrapper actually walks/opens.
function isLockDirSpelling(target, ctx) {
  const text = String(target);
  if (text === ctx.lockDir) return true;
  try {
    return text === fs.realpathSync(ctx.lockDir);
  } catch {
    return false;
  }
}

// A throwaway HOME whose `.memda/locks` leaf already exists (0755, which is
// admissible: no group/other WRITE bit). The dedicated database is created by
// the wrapper itself.
function makeContext(prefix, { locksMode = 0o755 } = {}) {
  const root = tmpDir(prefix);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const lockDir = path.join(home, '.memda', 'locks');
  fs.mkdirSync(lockDir, { recursive: true, mode: locksMode });
  fs.chmodSync(lockDir, locksMode);
  return { root, home, lockDir, mutexPath: path.join(lockDir, DB_FILE_NAME) };
}

function cleanup(t, dir) {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function openNative(mutexPath) {
  return new (require('node:sqlite').DatabaseSync)(mutexPath, { timeout: 0, allowExtension: false });
}

// ---------------------------------------------------------------------------
// Basic lifecycle
// ---------------------------------------------------------------------------

test('callback runs inside the hold, receives a fresh frozen DATA context, and returns its value unchanged', async (t) => {
  const ctx = makeContext('cc-lock-basic-');
  cleanup(t, ctx.root);

  let seen = null;
  const result = await withClientConfigLock((context) => {
    seen = context;
    return { ok: 42 };
  }, { homeDir: ctx.home, lockDir: ctx.lockDir });

  assert.deepEqual(result, { ok: 42 });
  assert.equal(seen.homeDir, fs.realpathSync(ctx.home));
  assert.equal(seen.lockDir, fs.realpathSync(ctx.lockDir));
  assert.equal(seen.mutexPath, path.join(fs.realpathSync(ctx.lockDir), DB_FILE_NAME));
  assert.equal(typeof seen.mutexIdentity.dev, 'string');
  assert.equal(typeof seen.mutexIdentity.ino, 'string');
  assert.equal(Object.isFrozen(seen), true);
  assert.equal(seen.reservedSidecarPaths.length, 3);
  for (const suffix of ['-journal', '-wal', '-shm']) {
    assert.ok(seen.reservedSidecarPaths.includes(`${path.join(fs.realpathSync(ctx.lockDir), DB_FILE_NAME)}${suffix}`));
  }

  let second = null;
  await withClientConfigLock((context) => { second = context; }, { homeDir: ctx.home, lockDir: ctx.lockDir });
  assert.notEqual(second, seen, 'each call gets a FRESH context object');
});

test('the mutex database is created exclusively at 0600 owned by the current UID', async (t) => {
  const ctx = makeContext('cc-lock-mode-');
  cleanup(t, ctx.root);
  await withClientConfigLock(() => 'ok', { homeDir: ctx.home, lockDir: ctx.lockDir });
  const stat = fs.lstatSync(ctx.mutexPath);
  assert.equal(stat.isFile(), true);
  assert.equal(stat.nlink, 1);
  assert.equal(stat.mode & 0o777, 0o600);
  assert.equal(stat.uid, process.getuid());
});

test('a 0755 lock directory with a 0600 database is accepted and never chmod-ed', async (t) => {
  const ctx = makeContext('cc-lock-755-', { locksMode: 0o755 });
  cleanup(t, ctx.root);
  await withClientConfigLock(() => 'ok', { homeDir: ctx.home, lockDir: ctx.lockDir });
  assert.equal(fs.statSync(ctx.lockDir).mode & 0o777, 0o755, 'an admitted directory must not be chmod-ed');
  assert.equal(fs.statSync(ctx.mutexPath).mode & 0o777, 0o600);
});

test('the default lock path creates its own .memda/locks tail at 0700 under the admitted HOME', async (t) => {
  const root = tmpDir('cc-lock-default-');
  cleanup(t, root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const result = await withClientConfigLock(() => 'ok', { homeDir: home, env: { HOME: home } });
  assert.equal(result, 'ok');
  assert.equal(fs.statSync(path.join(home, '.memda', 'locks')).mode & 0o777, 0o700);
});

// ---------------------------------------------------------------------------
// Real core-SQLite exclusion (same process and separate process)
// ---------------------------------------------------------------------------

test('a second native core connection cannot BEGIN IMMEDIATE while the callback holds the mutex', async (t) => {
  const ctx = makeContext('cc-lock-two-conn-');
  cleanup(t, ctx.root);

  let busyErrcode = null;
  await withClientConfigLock(() => {
    const other = openNative(ctx.mutexPath);
    try {
      other.exec('BEGIN IMMEDIATE');
      other.exec('ROLLBACK');
    } catch (error) {
      busyErrcode = error.errcode;
      assert.equal(isBusyError(error), true, 'contention must classify as BUSY by numeric errcode');
    } finally {
      other.close();
    }
  }, { homeDir: ctx.home, lockDir: ctx.lockDir });

  assert.equal(busyErrcode, 5, 'the mutex must be held for the WHOLE callback');
});

test('after the callback settles the mutex is released and a fresh native connection can take it', async (t) => {
  const ctx = makeContext('cc-lock-release-');
  cleanup(t, ctx.root);
  await withClientConfigLock(() => 'ok', { homeDir: ctx.home, lockDir: ctx.lockDir });
  const other = openNative(ctx.mutexPath);
  try {
    other.exec('BEGIN IMMEDIATE');
    other.exec('ROLLBACK');
  } finally {
    other.close();
  }
});

test('a separate process holds the real wrapper until its callback ACTUALLY settles; a contender cannot run before that', async (t) => {
  const ctx = makeContext('cc-lock-proc-');
  cleanup(t, ctx.root);

  // the fact to prove is "the holder's CALLBACK had already returned",
  // and the only trustworthy witness for it is a disk fact the holder writes
  // inside its own callback just before returning. Cross-process IPC delivery
  // ('settled') has NO ordering edge against a contender's admission, so
  // asserting on it here was a test-side race (the lock was never stolen).
  const markerPath = path.join(ctx.root, 'holder-callback-settled.marker');
  const holder = fork(HOLDER_PATH, [ctx.home, ctx.lockDir, markerPath], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  t.after(() => { if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL'); });
  let held = false;
  let settled = false;
  let closed = false;
  holder.on('message', (message) => {
    if (message && message.type === 'held') held = true;
    if (message && message.type === 'settled') settled = true;
  });
  holder.on('close', () => { closed = true; });
  await waitFor(() => held, { intervalMs: 25, label: 'holder acquired the mutex' });

  // While the holder is genuinely INSIDE its callback the marker cannot exist:
  // nothing about this operation may look settled yet.
  assert.equal(fs.existsSync(markerPath), false, 'the holder callback has not returned yet');

  // Zero-timeout admission while the holder is live: NO callback (fail-closed),
  // never the old "run it unlocked after the timeout" behavior.
  let contenderRan = false;
  await assert.rejects(
    withClientConfigLock(() => { contenderRan = true; }, { homeDir: ctx.home, lockDir: ctx.lockDir, timeoutMs: 0 }),
    (error) => error instanceof ClientConfigError && error.code === 'CLIENT_CONFIG_LOCK_TIMEOUT',
  );
  assert.equal(contenderRan, false, 'an admission timeout must never run the callback');
  assert.equal(fs.existsSync(markerPath), false, 'a timed-out contender must never observe a settled holder');

  holder.send({ type: 'release' });
  let markerSeenInsideHold = null;
  const value = await withClientConfigLock(() => {
    // Read while ACTUALLY holding the wrapper: this can only succeed if the
    // holder's callback had already returned before this callback was admitted.
    // A stolen/early-released lock lands in the catch and fails the assertion
    // below with an explicit message rather than throwing inside the callback.
    try {
      markerSeenInsideHold = fs.readFileSync(markerPath, 'utf8');
    } catch {
      markerSeenInsideHold = null;
    }
    return 'contender-ran';
  }, { homeDir: ctx.home, lockDir: ctx.lockDir, timeoutMs: HANG_GUARD_MS });
  assert.equal(value, 'contender-ran');
  assert.equal(markerSeenInsideHold, 'holder-callback-value',
    'the holder callback had settled before this contender was admitted');

  // Normal teardown: the IPC frame and the natural child exit are observed
  // AFTER the proof above — they are never asserted as an ordering against
  // admission, and no fixed sleep is used.
  await waitFor(() => settled && closed, { intervalMs: 25, label: 'holder reported settled and exited naturally' });
});

test('an async callback held past the old 30s staleness window is never stolen (fake clock, real hold)', async (t) => {
  const ctx = makeContext('cc-lock-fakeclock-');
  cleanup(t, ctx.root);

  // The injected clock jumps 5 MINUTES while the callback is held. There is no
  // age lease any more, so the hold must survive it — an age reaper would have
  // released the mutex here, which is exactly the old bug. The 5-minute span is
  // crossed by the FAKE clock, never by waiting.
  //
  // Synchronization is two explicit barriers plus two counters — no wall-clock
  // sleep and no wall-clock assertion: `admitted` resolves once the holder's
  // callback is genuinely running under the real native write transaction, and
  // the CONTENDER's injected schedule (reachable only after an ACTUAL BUSY
  // BEGIN attempt against that real hold) releases the holder's gate.
  let clock = 1000000;
  const now = () => clock;
  let admitHolder;
  const admitted = new Promise((resolve) => { admitHolder = resolve; });
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  let gateOpened = false;
  const releaseGate = () => {
    if (gateOpened) return;
    gateOpened = true;
    openGate();
  };
  let busyAttempts = 0;
  const schedule = async () => {
    busyAttempts += 1; // an actual BUSY admission attempt already happened
    releaseGate(); // the holder may now finish its callback
    await Promise.resolve(); // yield; never a wall-clock wait
  };
  let holderReturned = false;
  let overlapped = false;

  const holdPromise = withClientConfigLock(async () => {
    clock += 300000; // five minutes, far past the OLD 30s staleness window
    admitHolder(); // the real hold is held from here on
    await gate;
    holderReturned = true;
    return 'held';
  }, { homeDir: ctx.home, lockDir: ctx.lockDir, now, schedule, timeoutMs: HANG_GUARD_MS });

  await admitted; // the holder's callback is running under the real mutex

  const contender = withClientConfigLock(() => {
    if (!holderReturned) overlapped = true;
    releaseGate(); // never leave the holder waiting if the hold was stolen
    return 'contender';
  }, { homeDir: ctx.home, lockDir: ctx.lockDir, now, schedule, timeoutMs: HANG_GUARD_MS });

  assert.deepEqual(await Promise.all([holdPromise, contender]), ['held', 'contender']);
  assert.ok(busyAttempts >= 1, 'the contender lost at least one real BUSY admission attempt against the held mutex');
  assert.equal(overlapped, false, 'the contender must never observe an unfinished holder');
});

test('a genuinely dead holder releases the native mutex (process death, not age)', async (t) => {
  const ctx = makeContext('cc-lock-death-');
  cleanup(t, ctx.root);
  const holder = fork(HOLDER_PATH, [ctx.home, ctx.lockDir], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  let held = false;
  holder.on('message', (message) => { if (message && message.type === 'held') held = true; });
  await waitFor(() => held, { intervalMs: 25, label: 'holder acquired the mutex' });

  const exited = new Promise((resolve) => holder.once('exit', resolve));
  holder.kill('SIGKILL');
  await exited;

  const value = await withClientConfigLock(() => 'after-death', { homeDir: ctx.home, lockDir: ctx.lockDir, timeoutMs: HANG_GUARD_MS });
  assert.equal(value, 'after-death');
});

// ---------------------------------------------------------------------------
// Callback / cleanup truth (section I)
// ---------------------------------------------------------------------------

test('callback failures are wrapped with the fixed static code; falsy throws are failures too; no raw cause leaks', async (t) => {
  const ctx = makeContext('cc-lock-throw-');
  cleanup(t, ctx.root);

  await assert.rejects(withClientConfigLock(() => { throw new Error('raw internal text'); }, { homeDir: ctx.home, lockDir: ctx.lockDir }), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
    assert.equal(/raw internal text/.test(String(error.message)), false, 'no raw cause may leak into the public message');
    return true;
  });
  for (const falsy of [null, false, undefined, 0, '']) {
    await assert.rejects(withClientConfigLock(() => { throw falsy; }, { homeDir: ctx.home, lockDir: ctx.lockDir }), (error) => {
      assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
      return true;
    });
  }
  await assert.rejects(withClientConfigLock(async () => { throw new Error('async'); }, { homeDir: ctx.home, lockDir: ctx.lockDir }), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
    return true;
  });
});

test('a known owned ClientConfigError keeps its code and primary role', async (t) => {
  const ctx = makeContext('cc-lock-owned-');
  cleanup(t, ctx.root);
  await assert.rejects(
    withClientConfigLock(() => { throw new ClientConfigError('CLIENT_CONFIG_CONFLICT'); }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_CONFLICT',
  );
});

test('a successful callback whose guard close fails reports LOCK_CLEANUP_REQUIRED with operationCompleted:true', async (t) => {
  const ctx = makeContext('cc-lock-cleanup-');
  cleanup(t, ctx.root);

  let closeCalls = 0;
  let guardCloseAttempts = 0;
  const fsOps = Object.assign({}, fs, {
    closeSync: (fd) => {
      closeCalls += 1;
      // Fail only the DIRECTORY guard's close: the first close in a call is the
      // exclusive mutex-creation FD, whose failure is a typed admission refusal
      // (a different contract), so classify by object type instead of order.
      let isDirectory = false;
      try { isDirectory = fs.fstatSync(fd).isDirectory(); } catch { isDirectory = false; }
      if (isDirectory) {
        guardCloseAttempts += 1;
        const error = new Error('EBADF: injected');
        error.code = 'EBADF';
        throw error;
      }
      return fs.closeSync(fd);
    },
  });
  const lock = createClientConfigLock({ fsOps });
  await assert.rejects(lock(() => 'callback-completed', { homeDir: ctx.home, lockDir: ctx.lockDir }), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED');
    assert.equal(error.operationCompleted, true);
    assert.ok(Array.isArray(error.secondaryIssues) && error.secondaryIssues.length >= 1);
    for (const issue of error.secondaryIssues) {
      assert.ok(['rollback', 'database-close', 'directory-close'].includes(issue.phase));
      assert.ok(['BUSY', 'IO_ERROR', 'OWNERSHIP', 'UNAVAILABLE'].includes(issue.code));
    }
    return true;
  });
  assert.ok(closeCalls > 0, 'the injected close must have been attempted');
  assert.ok(guardCloseAttempts > 0, 'a directory guard close must have been attempted');
});

test('every descriptor is closed at most once over a successful call', async (t) => {
  const ctx = makeContext('cc-lock-close-once-');
  cleanup(t, ctx.root);
  const closed = new Map();
  const fsOps = Object.assign({}, fs, {
    closeSync: (fd) => {
      closed.set(fd, (closed.get(fd) || 0) + 1);
      return fs.closeSync(fd);
    },
  });
  const lock = createClientConfigLock({ fsOps });
  assert.equal(await lock(() => 'ok', { homeDir: ctx.home, lockDir: ctx.lockDir }), 'ok');
  for (const [fd, count] of closed) assert.equal(count, 1, `fd ${fd} must be closed exactly once`);
});

// ---------------------------------------------------------------------------
// cleanup truth this pass repairs. A capture-unwind close failure
// was swallowed into a comment and the ADMISSION failure was then recorded as
// the cleanup observation; and a safe primary that already carried bounded
// cleanup rows lost them as soon as a later observation was added.
// ---------------------------------------------------------------------------

// The capture unwinds through _unwindSourceHandles, which closes the source FD
// and then the held parent directory FD. Both are tracked here by PATH (never a
// numeric FD) so "attempted exactly once" is provable.
function captureUnwindFsOps(configPath, parentDir, { failCloses }) {
  const openedFor = new Map();
  const closeAttempts = new Map();
  return {
    closeAttempts,
    ops: {
      openSync(target, ...rest) {
        const fd = fs.openSync(target, ...rest);
        openedFor.set(fd, String(target));
        return fd;
      },
      fstatSync(fd, ...rest) {
        if (openedFor.get(fd) === configPath) {
          const error = new Error('EIO: injected source fstat failure');
          error.code = 'EIO';
          throw error;
        }
        return fs.fstatSync(fd, ...rest);
      },
      closeSync(fd) {
        const target = openedFor.get(fd);
        closeAttempts.set(target, (closeAttempts.get(target) || 0) + 1);
        if (failCloses && (target === configPath || target === parentDir)) {
          fs.closeSync(fd); // the real descriptor is released; the OBSERVATION still fails
          const error = new Error('EBADF: injected close failure');
          error.code = 'EBADF';
          throw error;
        }
        return fs.closeSync(fd);
      },
    },
  };
}

test('an unwind close failure is reported as the ACTUAL bounded observation, with the safe primary retained', (t) => {
  const ctx = makeContext('cc-lock-unwind-close-');
  cleanup(t, ctx.root);
  const parentDir = fs.realpathSync(ctx.home);
  const configPath = path.join(parentDir, '.claude.json');
  fs.writeFileSync(path.join(ctx.home, '.claude.json'), '{"mcpServers":{}}\n', { mode: 0o600 });

  const seam = captureUnwindFsOps(configPath, parentDir, { failCloses: true });
  let thrown = null;
  try {
    captureClientConfigFile(configPath, { fsOps: seam.ops });
  } catch (error) {
    thrown = error;
  }

  assert.ok(isClientConfigError(thrown), 'the unwind surfaces a safe owned error');
  assert.equal(thrown.code, 'CLIENT_CONFIG_OWNERSHIP_LOST', 'the safe primary code is retained');
  assert.deepEqual(thrown.secondaryIssues, [{ phase: 'directory-close', code: 'IO_ERROR' }],
    'the ACTUAL close failure (EBADF -> IO_ERROR) is the recorded observation');
  assert.equal(thrown.cause, undefined, 'no raw cause is exported');
  assert.doesNotMatch(thrown.message, /EBADF|EIO|injected/, 'no raw error text reaches the public message');
  // BOTH handles — the source FD and the held parent directory FD — were
  // attempted exactly once: a failing first close never skips the second.
  assert.equal(seam.closeAttempts.get(configPath), 1, 'the source FD is closed exactly once');
  assert.equal(seam.closeAttempts.get(parentDir), 1, 'the parent directory FD is closed exactly once');
});

test('a SUCCESSFUL unwind closes both handles once and reports no cleanup failure', (t) => {
  const ctx = makeContext('cc-lock-unwind-ok-');
  cleanup(t, ctx.root);
  const parentDir = fs.realpathSync(ctx.home);
  const configPath = path.join(parentDir, '.claude.json');
  fs.writeFileSync(path.join(ctx.home, '.claude.json'), '{"mcpServers":{}}\n', { mode: 0o600 });

  const seam = captureUnwindFsOps(configPath, parentDir, { failCloses: false });
  let thrown = null;
  try {
    captureClientConfigFile(configPath, { fsOps: seam.ops });
  } catch (error) {
    thrown = error;
  }

  assert.ok(isClientConfigError(thrown));
  assert.equal(thrown.code, 'CLIENT_CONFIG_OWNERSHIP_LOST');
  assert.equal(thrown.secondaryIssues, undefined, 'a clean close is never reported as a cleanup failure');
  assert.equal(seam.closeAttempts.get(configPath), 1);
  assert.equal(seam.closeAttempts.get(parentDir), 1);
});

test('release observations are MERGED with the safe primary rows, at most one per phase', async (t) => {
  const ctx = makeContext('cc-lock-merge-');
  cleanup(t, ctx.root);

  // The callback throws a genuine owned error that ALREADY carries a bounded
  // observation, and the release then observes a SECOND phase (the guard close
  // fails). Both rows must survive: the primary's first, then the newly
  // observed phase — a later observation may never replace the earlier one.
  const fsOps = Object.assign({}, fs, {
    closeSync: (fd) => {
      let isDirectory = false;
      try { isDirectory = fs.fstatSync(fd).isDirectory(); } catch { isDirectory = false; }
      if (isDirectory) {
        const error = new Error('EBADF: injected directory close failure');
        error.code = 'EBADF';
        throw error;
      }
      return fs.closeSync(fd);
    },
  });
  const lock = createClientConfigLock({ fsOps });
  await assert.rejects(
    lock(() => {
      throw new ClientConfigError('CLIENT_CONFIG_UPDATE_FAILED', {
        secondaryIssues: [{ phase: 'rollback', code: 'BUSY' }],
      });
    }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => {
      assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED', 'the safe primary code is retained');
      assert.deepEqual(error.secondaryIssues, [
        { phase: 'rollback', code: 'BUSY' },
        { phase: 'directory-close', code: 'IO_ERROR' },
      ]);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// Admission matrix and refusals (section C)
// ---------------------------------------------------------------------------

test('group/other-WRITABLE lock directories refuse before the callback and are preserved', async (t) => {
  for (const mode of [0o775, 0o777]) {
    const ctx = makeContext(`cc-lock-badmode-${mode.toString(8)}-`, { locksMode: mode });
    cleanup(t, ctx.root);
    // Group write is the shared owner-write-safety rule's call (Debian user-private-group:
    // acceptable only when the owning group is the user's own one-member group, the Ubuntu
    // default; never on macOS `staff`). World write always refuses.
    // This case assumed a shared group.
    if (mode === 0o775 && isWritableOnlyByOwner(fs.lstatSync(ctx.lockDir))) continue;
    let ran = false;
    await assert.rejects(
      withClientConfigLock(() => { ran = true; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
      (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
    );
    assert.equal(ran, false);
    assert.equal(fs.statSync(ctx.lockDir).mode & 0o777, mode, 'a refused directory is preserved, never chmod-ed');
  }
});

test('a foreign-owned lock directory refuses (local fstat seam, no real chown)', async (t) => {
  const ctx = makeContext('cc-lock-foreign-');
  cleanup(t, ctx.root);
  const realLstat = fs.lstatSync;
  const fsOps = Object.assign({}, fs, {
    lstatSync: (target, ...rest) => {
      const stat = realLstat.call(fs, target, ...rest);
      if (isLockDirSpelling(target, ctx)) {
        return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { uid: stat.uid + 1 });
      }
      return stat;
    },
  });
  let ran = false;
  await assert.rejects(
    createClientConfigLock({ fsOps })(() => { ran = true; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, false);
});

test('wrong-mode, hard-linked, wrong-type, symlinked and corrupt databases all refuse unchanged', async (t) => {
  const wrongMode = makeContext('cc-lock-dbmode-');
  cleanup(t, wrongMode.root);
  fs.writeFileSync(wrongMode.mutexPath, '', { mode: 0o644 });
  fs.chmodSync(wrongMode.mutexPath, 0o644);
  await assert.rejects(
    withClientConfigLock(() => 'ran', { homeDir: wrongMode.home, lockDir: wrongMode.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(fs.statSync(wrongMode.mutexPath).mode & 0o777, 0o644, 'a refused database is preserved');

  const linked = makeContext('cc-lock-dblink-');
  cleanup(t, linked.root);
  fs.writeFileSync(linked.mutexPath, '', { mode: 0o600 });
  fs.linkSync(linked.mutexPath, path.join(linked.lockDir, 'alias.sqlite'));
  await assert.rejects(
    withClientConfigLock(() => 'ran', { homeDir: linked.home, lockDir: linked.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );

  const wrongType = makeContext('cc-lock-dbdir-');
  cleanup(t, wrongType.root);
  fs.mkdirSync(wrongType.mutexPath);
  await assert.rejects(
    withClientConfigLock(() => 'ran', { homeDir: wrongType.home, lockDir: wrongType.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );

  const symlinked = makeContext('cc-lock-dbsymlink-');
  cleanup(t, symlinked.root);
  const realDb = path.join(symlinked.root, 'real.sqlite');
  fs.writeFileSync(realDb, '', { mode: 0o600 });
  fs.symlinkSync(realDb, symlinked.mutexPath);
  await assert.rejects(
    withClientConfigLock(() => 'ran', { homeDir: symlinked.home, lockDir: symlinked.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );

  const corrupt = makeContext('cc-lock-dbcorrupt-');
  cleanup(t, corrupt.root);
  fs.writeFileSync(corrupt.mutexPath, 'not a database at all', { mode: 0o600 });
  let ran = false;
  await assert.rejects(
    withClientConfigLock(() => { ran = true; }, { homeDir: corrupt.home, lockDir: corrupt.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, false, 'never heal a corrupt database by running the callback unlocked');
  assert.equal(fs.readFileSync(corrupt.mutexPath, 'utf8'), 'not a database at all', 'never recreated or unlinked');
});

test('the legacy fixed lock leaf refuses WITHOUT being read, reaped or unlinked', async (t) => {
  const ctx = makeContext('cc-lock-legacy-');
  cleanup(t, ctx.root);
  const legacyPath = path.join(ctx.lockDir, 'client-config.lock');
  const legacyContent = JSON.stringify({ pid: 999999, at: 0 });
  fs.writeFileSync(legacyPath, legacyContent);

  let ran = false;
  await assert.rejects(
    withClientConfigLock(() => { ran = true; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, false);
  assert.equal(fs.existsSync(legacyPath), true, 'the legacy leaf must survive untouched');
  assert.equal(fs.readFileSync(legacyPath, 'utf8'), legacyContent, 'it must not be rewritten either');
});

test('invalid options and seams refuse before the callback (timeout, now, schedule, Database)', async (t) => {
  const ctx = makeContext('cc-lock-invalid-');
  cleanup(t, ctx.root);
  const cases = [
    { timeoutMs: -1 },
    /* timing-keep: invalid-value fixture — _validateTimeout refuses 1.5 before any deadline is armed */
    { timeoutMs: 1.5 },
    { now: 'not-a-function' },
    { schedule: 42 },
    { Database: 'not-a-constructor' },
  ];
  for (const extra of cases) {
    let ran = false;
    await assert.rejects(
      withClientConfigLock(() => { ran = true; }, Object.assign({ homeDir: ctx.home, lockDir: ctx.lockDir }, extra)),
      (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
      `options ${JSON.stringify(extra)} must refuse`,
    );
    assert.equal(ran, false);
  }
});

test('an invalid or missing HOME refuses instead of falling through to the process home', async (t) => {
  const ctx = makeContext('cc-lock-badhome-');
  cleanup(t, ctx.root);
  for (const homeDir of ['relative/home', path.join(ctx.root, 'does-not-exist')]) {
    await assert.rejects(
      withClientConfigLock(() => 'ran', { homeDir, lockDir: ctx.lockDir }),
      (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
    );
  }
});

test('lock-dir precedence is explicit lockDir, then MEMDA_LOCKS_DIR, then <home>/.memda/locks', async (t) => {
  const root = tmpDir('cc-lock-precedence-');
  cleanup(t, root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const explicit = path.join(root, 'explicit-locks');
  fs.mkdirSync(explicit, { mode: 0o700 });
  const fromEnv = path.join(root, 'env-locks');
  fs.mkdirSync(fromEnv, { mode: 0o700 });

  let seenExplicit = null;
  await withClientConfigLock((context) => { seenExplicit = context.lockDir; }, { homeDir: home, lockDir: explicit, env: { HOME: home, MEMDA_LOCKS_DIR: fromEnv } });
  assert.equal(seenExplicit, fs.realpathSync(explicit), 'an explicit lockDir wins over the environment');

  let seenEnv = null;
  await withClientConfigLock((context) => { seenEnv = context.lockDir; }, { homeDir: home, env: { HOME: home, MEMDA_LOCKS_DIR: fromEnv } });
  assert.equal(seenEnv, fs.realpathSync(fromEnv), 'MEMDA_LOCKS_DIR wins over the HOME default');

  let seenDefault = null;
  await withClientConfigLock((context) => { seenDefault = context.lockDir; }, { homeDir: home, env: { HOME: home } });
  assert.equal(seenDefault, path.join(fs.realpathSync(home), '.memda', 'locks'));
});

test('BUSY classification is numeric and exact: only builtin ERR_SQLITE_ERROR with low byte 5', () => {
  assert.equal(isBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 5 }), true);
  assert.equal(isBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 0x105 }), true);
  assert.equal(isBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 6 }), false);
  assert.equal(isBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 10 }), false);
  assert.equal(isBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 26 }), false);
  assert.equal(isBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 5.5 }), false);
  assert.equal(isBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 2147483653 }), false);
  assert.equal(isBusyError({ code: 'ERANGE', errcode: 5 }), false);
  assert.equal(isBusyError({ message: 'database is locked' }), false);
  assert.equal(isBusyError(null), false);
  assert.equal(POLL_MS, 100);
});

test('a non-BUSY native error during BEGIN is a typed refusal, not a retry loop', async (t) => {
  const ctx = makeContext('cc-lock-nonbusy-');
  cleanup(t, ctx.root);
  let attempts = 0;
  class FakeDatabase {
    exec() {
      attempts += 1;
      const error = new Error('disk I/O error');
      error.code = 'ERR_SQLITE_ERROR';
      error.errcode = 10;
      throw error;
    }
    prepare() { throw new Error('unreachable'); }
    close() {}
  }
  let ran = false;
  await assert.rejects(
    createClientConfigLock({ loadDatabase: () => FakeDatabase })(() => { ran = true; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, false);
  assert.equal(attempts, 1, 'a non-BUSY error must not be retried');
});

test('a quick_check result that is not EXACTLY one ok row refuses (no callback)', async (t) => {
  const ctx = makeContext('cc-lock-integrity-');
  cleanup(t, ctx.root);
  class IntegrityDatabase {
    exec() {}
    prepare() { return { all: () => [] }; }
    close() {}
  }
  let ran = false;
  await assert.rejects(
    createClientConfigLock({ loadDatabase: () => IntegrityDatabase })(() => { ran = true; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, false);
});

test('a BUSY BEGIN retries on the injected schedule and is admitted within the deadline', async (t) => {
  const ctx = makeContext('cc-lock-retry-');
  cleanup(t, ctx.root);
  // Classify SQL EXACTLY: the loop issues BEGIN attempts and the settlement
  // path issues ROLLBACK — counting every exec() call would conflate them.
  const sql = [];
  const waits = [];
  let begins = 0;
  class FlakyDatabase {
    exec(statement) {
      sql.push(String(statement).trim().toUpperCase());
      if (/^BEGIN/.test(String(statement).trim().toUpperCase())) {
        begins += 1;
        if (begins < 3) {
          const error = new Error('database is locked');
          error.code = 'ERR_SQLITE_ERROR';
          error.errcode = 5;
          throw error;
        }
      }
    }
    prepare() { return { all: () => [{ quick_check: 'ok' }] }; }
    close() {}
  }
  const lock = createClientConfigLock({ loadDatabase: () => FlakyDatabase });
  const value = await lock(() => 'admitted', {
    homeDir: ctx.home,
    lockDir: ctx.lockDir,
    schedule: (ms) => { waits.push(ms); return Promise.resolve(); },
  });
  assert.equal(value, 'admitted');
  assert.equal(begins, 3, 'exactly three BEGIN attempts (two BUSY retries then success)');
  assert.equal(sql.filter((s) => s === 'ROLLBACK').length, 1, 'the held transaction is rolled back exactly once');
  assert.ok(waits.length >= 1 && waits.every((ms) => ms <= 100), 'waits stay bounded by the 100ms poll constant');
});

// ---------------------------------------------------------------------------
// Reserved mutex / sidecar admission (section C)
// ---------------------------------------------------------------------------

test('the held mutex, its fixed sidecars and any hardlink alias refuse BEFORE an instrumented source open', async (t) => {
  const ctx = makeContext('cc-lock-reserved-');
  cleanup(t, ctx.root);
  const configPath = path.join(ctx.home, 'config.json');
  fs.writeFileSync(configPath, '{}\n');

  let context = null;
  await withClientConfigLock((data) => { context = data; }, { homeDir: ctx.home, lockDir: ctx.lockDir });

  const opened = [];
  const fsOps = Object.assign({}, fs, {
    openSync: (target, ...rest) => { opened.push(String(target)); return fs.openSync(target, ...rest); },
  });

  for (const reserved of [ctx.mutexPath, `${ctx.mutexPath}-journal`, `${ctx.mutexPath}-wal`, `${ctx.mutexPath}-shm`]) {
    assert.throws(
      () => captureClientConfigFile(reserved, { mutexContext: context, allowMissing: true, fsOps }),
      (error) => error.code === 'CLIENT_CONFIG_CONFLICT',
      `${reserved} must be refused`,
    );
  }

  const alias = path.join(ctx.home, 'innocent-looking.json');
  fs.linkSync(ctx.mutexPath, alias);
  try {
    assert.throws(
      () => captureClientConfigFile(alias, { mutexContext: context, allowMissing: true, fsOps }),
      (error) => error.code === 'CLIENT_CONFIG_CONFLICT',
      'a hardlink alias to the held mutex must refuse by dev/ino',
    );
  } finally {
    fs.unlinkSync(alias);
  }
  assert.deepEqual(opened, [], 'no source FD may be opened on a reserved object');

  const good = captureClientConfigFile(configPath, { mutexContext: context, allowMissing: true, fsOps });
  assert.equal(good.text, '{}\n', 'an unrelated healthy config still works with the same context');
  good.close();
});

test('assertNotReserved refuses the mutex path and its sidecars, and admits unrelated targets', () => {
  const context = {
    homeDir: '/tmp/home',
    lockDir: '/tmp/home/.memda/locks',
    mutexPath: '/tmp/home/.memda/locks/client-config.sqlite',
    mutexIdentity: { dev: '1', ino: '2' },
    reservedSidecarPaths: [
      '/tmp/home/.memda/locks/client-config.sqlite-journal',
      '/tmp/home/.memda/locks/client-config.sqlite-wal',
      '/tmp/home/.memda/locks/client-config.sqlite-shm',
    ],
  };
  assert.throws(() => assertNotReserved(context.mutexPath, context), (error) => error.code === 'CLIENT_CONFIG_CONFLICT');
  assert.throws(() => assertNotReserved(context.reservedSidecarPaths[1], context), (error) => error.code === 'CLIENT_CONFIG_CONFLICT');
  assert.doesNotThrow(() => assertNotReserved('/tmp/home/.claude.json', context));
  assert.doesNotThrow(() => assertNotReserved('/tmp/home/.claude.json', null));
});

// ---------------------------------------------------------------------------
// Narrow capture / physical-target replacement (section D)
// ---------------------------------------------------------------------------

test('a healthy leaf alias keeps its link text and inode while the PHYSICAL target is updated', async (t) => {
  const ctx = makeContext('cc-capture-alias-');
  cleanup(t, ctx.root);
  const physicalDir = path.join(ctx.root, 'store');
  fs.mkdirSync(physicalDir);
  const physical = path.join(physicalDir, 'claude.json');
  fs.writeFileSync(physical, '{"a":1}\n', { mode: 0o640 });
  fs.chmodSync(physical, 0o640); // the create mode is umask-masked (077 under the nightly gate)
  const alias = path.join(ctx.home, '.claude.json');
  fs.symlinkSync(physical, alias);
  const aliasBefore = fs.lstatSync(alias);

  const source = captureClientConfigFile(alias, {});
  assert.equal(source.text, '{"a":1}\n');
  assert.equal(source.targetPath, fs.realpathSync(physical));
  assert.equal(source.replace('{"a":2}\n').written, true);
  source.close();

  assert.equal(fs.readFileSync(physical, 'utf8'), '{"a":2}\n', 'the physical target holds the new bytes');
  const aliasAfter = fs.lstatSync(alias);
  assert.equal(aliasAfter.isSymbolicLink(), true, 'the alias itself is never replaced');
  assert.equal(aliasAfter.ino, aliasBefore.ino, 'the alias inode is preserved');
  assert.equal(fs.readlinkSync(alias), physical);
  assert.equal(fs.statSync(physical).mode & 0o777, 0o640, 'the existing mode is preserved exactly');
});

test('a captured text edit preserves an existing UTF-8 byte-order mark', (t) => {
  const ctx = makeContext('cc-capture-bom-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'config.toml');
  const original = '\uFEFF# keep this prefix\nname = "before"\n';
  fs.writeFileSync(target, Buffer.from(original, 'utf8'));
  const source = captureClientConfigFile(target, {});
  try {
    assert.equal(source.replace(source.text.replace('"before"', '"after"')).written, true);
    assert.deepEqual(fs.readFileSync(target), Buffer.from(original.replace('"before"', '"after"'), 'utf8'));
  } finally {
    assert.equal(source.close().ok, true);
  }
});

test('equal prepared bytes are a no-op preserving inode and mtime', async (t) => {
  const ctx = makeContext('cc-capture-noop-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'config.json');
  fs.writeFileSync(target, '{"a":1}\n');
  const before = fs.statSync(target);
  const source = captureClientConfigFile(target, {});
  assert.equal(source.replace('{"a":1}\n').written, false);
  source.close();
  const after = fs.statSync(target);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
});

test('new files are 0600 and existing ordinary modes are never widened', async (t) => {
  const ctx = makeContext('cc-capture-modes-');
  cleanup(t, ctx.root);
  const fresh = path.join(ctx.home, 'fresh.json');
  const source = captureClientConfigFile(fresh, { allowMissing: true });
  assert.equal(source.text, null);
  source.replace('{"a":1}\n');
  source.close();
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o600, 'a newly created config is 0600');

  const ordinary = path.join(ctx.home, 'ordinary.json');
  fs.writeFileSync(ordinary, '{}\n');
  fs.chmodSync(ordinary, 0o777);
  const second = captureClientConfigFile(ordinary, {});
  second.replace('{"b":2}\n');
  second.close();
  assert.equal(fs.statSync(ordinary).mode & 0o777, 0o777, 'an existing ordinary mode is preserved exactly');
});

test('dangling/nonregular/missing-parent inputs refuse, and a same-inode byte change refuses at replace time', async (t) => {
  const ctx = makeContext('cc-capture-refuse-');
  cleanup(t, ctx.root);

  const dangling = path.join(ctx.home, 'dangling.json');
  fs.symlinkSync(path.join(ctx.root, 'nowhere.json'), dangling);
  assert.throws(() => captureClientConfigFile(dangling, {}), (error) => error.code === 'CLIENT_CONFIG_CONFLICT');

  const directory = path.join(ctx.home, 'a-directory.json');
  fs.mkdirSync(directory);
  assert.throws(() => captureClientConfigFile(directory, {}), (error) => error.code === 'CLIENT_CONFIG_CONFLICT');

  // a missing PARENT is a DEFERRED absence under allowMissing (nothing
  // is created until replace()), and a default (non-allowMissing) capture of the
  // same shape still refuses.
  const missingParent = path.join(ctx.home, 'no-such-dir', 'config.json');
  const deferred = captureClientConfigFile(missingParent, { allowMissing: true });
  assert.equal(deferred.presence, 'absent');
  assert.equal(fs.existsSync(path.join(ctx.home, 'no-such-dir')), false, 'nothing is created before replace()');
  deferred.close();
  assert.throws(
    () => captureClientConfigFile(missingParent, {}),
    (error) => error.code === 'CLIENT_CONFIG_CONFLICT',
    'without allowMissing the missing parent refuses outright',
  );

  const retarget = path.join(ctx.home, 'retarget.json');
  const firstTarget = path.join(ctx.root, 'first.json');
  const secondTarget = path.join(ctx.root, 'second.json');
  fs.writeFileSync(firstTarget, '{}\n');
  fs.writeFileSync(secondTarget, '{}\n');
  fs.symlinkSync(firstTarget, retarget);
  const retargeted = captureClientConfigFile(retarget, {});
  fs.unlinkSync(retarget);
  fs.symlinkSync(secondTarget, retarget);
  assert.throws(() => retargeted.revalidate(), (error) => error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST');
  retargeted.close();

  const mutated = path.join(ctx.home, 'mutated.json');
  fs.writeFileSync(mutated, '{"a":1}\n');
  const mutatedSource = captureClientConfigFile(mutated, {});
  fs.writeFileSync(mutated, '{"a":9}\n');
  assert.throws(() => mutatedSource.replace('{"a":2}\n'), (error) => error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST');
  mutatedSource.close();
});

test('a failed scratch write cleans up only its own inode and leaves the target byte-identical', async (t) => {
  const ctx = makeContext('cc-capture-shortwrite-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'config.json');
  fs.writeFileSync(target, '{"a":1}\n');
  const fsOps = Object.assign({}, fs, { writeSync: () => 0 });
  const failing = captureClientConfigFile(target, { fsOps });
  assert.throws(() => failing.replace('{"a":2}\n'), (error) => error.code === 'CLIENT_CONFIG_PARTIAL_APPLY');
  failing.close();

  assert.equal(fs.readFileSync(target, 'utf8'), '{"a":1}\n', 'a failed write leaves the target untouched');
  const leftovers = fs.readdirSync(ctx.home).filter((name) => name.includes('.memda-'));
  assert.deepEqual(leftovers, [], 'the failed scratch inode is cleaned up');
});

test('a rename that throws AFTER the replacement still reports applied truth (no deletion, no blind restore)', async (t) => {
  const ctx = makeContext('cc-capture-rename-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'config.json');
  fs.writeFileSync(target, '{"a":1}\n');

  const realRename = fs.renameSync;
  const fsOps = Object.assign({}, fs, {
    renameSync: (from, to) => {
      realRename.call(fs, from, to);
      const error = new Error('EIO: injected after the rename completed');
      error.code = 'EIO';
      throw error;
    },
  });
  const source = captureClientConfigFile(target, { fsOps });
  source.replace('{"a":2}\n');
  source.close();
  assert.equal(source.applied, true, 'movement truth is set immediately after a proven rename');
  assert.equal(fs.readFileSync(target, 'utf8'), '{"a":2}\n', 'the replaced file is not deleted or restored');
});

test('atomicWriteFileSync stays a compatibility wrapper: content written, existing mode preserved, no lock taken', async (t) => {
  const ctx = makeContext('cc-capture-compat-');
  cleanup(t, ctx.root);
  const filePath = path.join(ctx.home, 'nested', 'config.json');
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, '{}');
  fs.chmodSync(filePath, 0o640);
  atomicWriteFileSync(filePath, '{"hello":"world"}');
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')), { hello: 'world' });
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o640);
});

// ---------------------------------------------------------------------------
// Pure leaf: cold construction, error vocabulary, parsing and validated edits
// ---------------------------------------------------------------------------

test('ClientConfigError construction is fixed, closed and free of raw interpolation', () => {
  const error = new ClientConfigError('CLIENT_CONFIG_CONFLICT');
  assert.equal(error.code, 'CLIENT_CONFIG_CONFLICT');
  assert.equal(error.message, 'client configuration conflicts with the planned change; nothing was changed');
  assert.throws(() => new ClientConfigError('NOT_A_CODE'), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_CONFLICT', { message: 'sneaky' }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_CONFLICT', { cause: new Error('x') }), TypeError);
  const withIssues = new ClientConfigError('CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED', {
    operationCompleted: true,
    secondaryIssues: [{ phase: 'rollback', code: 'BUSY' }],
  });
  assert.equal(withIssues.operationCompleted, true);
  assert.equal(Object.isFrozen(withIssues.secondaryIssues), true);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { secondaryIssues: [{ phase: 'nope', code: 'BUSY' }] }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { secondaryIssues: [{ phase: 'rollback', code: 'NOPE' }] }), TypeError);
  assert.throws(
    () => new ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { secondaryIssues: [{ phase: 'rollback', code: 'BUSY' }, { phase: 'rollback', code: 'BUSY' }] }),
    TypeError,
  );
});

test('JSON parsing is strict: comments, trailing commas, empty content, duplicates and trailing garbage all refuse', () => {
  assert.equal(parseClientConfig('{"a":1}\n', { format: 'json' }).valueAt(['a']), 1);
  assert.equal(parseClientConfig('{\r\n  "a": "\u00fc"\r\n}\r\n', { format: 'json' }).valueAt(['a']), '\u00fc');
  for (const bad of ['{"a":1,}', '// comment\n{"a":1}', '{"a":1} trailing', '{"a":1,"a":2}', '', '   ']) {
    assert.throws(
      () => parseClientConfig(bad, { format: 'json' }),
      (error) => error.code === 'CLIENT_CONFIG_PARSE_REFUSED',
      `expected a refusal for ${JSON.stringify(bad)}`,
    );
  }
});

test('a decoded __proto__ key never mutates a native object prototype', () => {
  const doc = parseClientConfig('{"__proto__":{"polluted":true},"a":1}', { format: 'json' });
  const value = doc.valueAt([]);
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.equal({}.polluted, undefined);
  assert.deepEqual(Object.keys(value).sort(), ['__proto__', 'a']);
});

test('TOML parsing resolves dotted/quoted/inline/nested spellings and refuses duplicates and unrepresentable values', () => {
  const text = [
    '[mcp_servers."a"]',
    'command = "/usr/bin/thing"',
    'args = ["x"]',
    'env = { A = "1", B = "2" }',
    '',
    '[mcp_servers.b]',
    'command = "/usr/bin/other"',
    '',
  ].join('\n');
  const doc = parseClientConfig(text, { format: 'toml' });
  assert.deepEqual(doc.valueAt(['mcp_servers', 'a', 'args']), ['x']);
  assert.deepEqual(doc.valueAt(['mcp_servers', 'a', 'env']), { A: '1', B: '2' });
  assert.equal(doc.valueAt(['mcp_servers', 'b', 'command']), '/usr/bin/other');
  assert.equal(doc.entryRegion(['mcp_servers', 'a']).raw.includes('command = "/usr/bin/thing"'), true);

  assert.throws(() => parseClientConfig('[a]\nx = 1\n[a]\ny = 2\n', { format: 'toml' }), (error) => error.code === 'CLIENT_CONFIG_PARSE_REFUSED');
  assert.throws(() => parseClientConfig('[a]\nx = 1\nx = 2\n', { format: 'toml' }), (error) => error.code === 'CLIENT_CONFIG_PARSE_REFUSED');
  // (lazy, subtree-scoped decode): a valid date / non-finite value that
  // is NOT part of an affected entry is preserved as an opaque native node, so
  // the document still parses...
  const unrelated = parseClientConfig('d = 1979-05-27\nn = inf\n', { format: 'toml' });
  assert.equal(unrelated.exists(['d']), true);
  assert.equal(unrelated.exists(['n']), true);
  // ...while the SAME unrepresentable value INSIDE an affected entry refuses.
  assert.throws(
    () => parseClientConfig('[mcp_servers.a]\ncommand = "/bin/x"\nargs = []\ncwd = "/tmp"\nd = 1979-05-27\n', { format: 'toml' }).valueAt(['mcp_servers', 'a']),
    (error) => error.code === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED',
  );
  assert.throws(
    () => parseClientConfig('[mcp_servers.a]\ncommand = "/bin/x"\nargs = []\ncwd = "/tmp"\nn = inf\n', { format: 'toml' }).valueAt(['mcp_servers', 'a']),
    (error) => error.code === 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED',
  );
});

test('applySourceEdits validates ranges/overlaps/ambiguous insertions, then applies rightmost-first', () => {
  assert.equal(applySourceEdits('abcdef', [{ start: 0, end: 1, replacement: 'X' }, { start: 4, end: 6, replacement: 'Y' }]), 'XbcdY');
  assert.equal(applySourceEdits('ab', [{ start: 1, end: 1, replacement: '-' }]), 'a-b');
  for (const edits of [
    [{ start: 2, end: 1, replacement: '' }],
    [{ start: 0, end: 3, replacement: '' }, { start: 2, end: 4, replacement: '' }],
    [{ start: 1, end: 1, replacement: 'a' }, { start: 1, end: 1, replacement: 'b' }],
    [{ start: 0, end: 99, replacement: '' }],
    [{ start: -1, end: 1, replacement: '' }],
    [{ start: 0.5, end: 1, replacement: '' }],
    [{ start: 0, end: 1, replacement: null }],
  ]) {
    assert.throws(
      () => applySourceEdits('abcdef', edits),
      (error) => ['CLIENT_CONFIG_CONFLICT', 'CLIENT_CONFIG_CONTEXT_UNSUPPORTED'].includes(error.code),
      `expected a refusal for ${JSON.stringify(edits)}`,
    );
  }
});

test('THE CONCURRENCY GATE: concurrent upserts lose updates UNLOCKED and lose none LOCKED', async (t) => {
  // LOCKED: the SQLite mutex serializes the two sibling processes, so every
  // read-modify-write pair is exclusive. UNLOCKED: the two siblings are
  // released through PARENT-CONTROLLED IPC BARRIERS (both read before either is
  // allowed to write), so the lost update is deterministic rather than lucky.
  const iterations = 4;
  const expected = new Set();
  for (let i = 0; i < iterations; i += 1) {
    expected.add(`a-${i}`);
    expected.add(`b-${i}`);
  }

  async function runPair(useLock) {
    const ctx = makeContext(`cc-gate-${useLock ? 'locked' : 'unlocked'}-`);
    cleanup(t, ctx.root);
    const filePath = path.join(ctx.root, 'config.json');
    fs.writeFileSync(filePath, '{}');
    const children = ['a', 'b'].map((prefix) => fork(
      DRIVER_PATH,
      [filePath, prefix, String(iterations), useLock ? '1' : '0', ctx.home, ctx.lockDir, String(HANG_GUARD_MS)],
      { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] },
    ));
    const seen = new Set();
    let exits = 0;
    const finished = new Promise((resolve, reject) => {
      // Each barrier opens EXACTLY ONCE: the drivers only consume the first
      // 'go' (process.once) and the first 'write' (a one-shot promise), and
      // re-sending on every later 'read' could write to a sibling that already
      // finished and exited (EPIPE / ERR_IPC_CHANNEL_CLOSED).
      let goSent = false;
      let writeSent = false;
      const maybeRelease = () => {
        if (!goSent && children.every((child) => seen.has(`ready-${child.pid}`))) {
          goSent = true;
          for (const child of children) child.send({ type: 'go' });
        }
        if (!writeSent && children.every((child) => seen.has(`read-${child.pid}`))) {
          writeSent = true;
          for (const child of children) child.send({ type: 'write' });
        }
      };
      for (const child of children) {
        child.on('message', (message) => {
          if (!message) return;
          if (message.type === 'ready') seen.add(`ready-${child.pid}`);
          if (message.type === 'read') seen.add(`read-${child.pid}`);
          maybeRelease();
        });
        child.on('exit', (code) => {
          exits += 1;
          if (code !== 0) reject(new Error(`driver exited ${code}`));
          else if (exits === children.length) resolve();
        });
      }
    });
    try {
      await finished;
    } finally {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    }
    return fs.readFileSync(filePath, 'utf8');
  }

  // UNLOCKED: the drivers' plain writeFileSync calls (client-config-lock-driver.js unlockedUpsert) can
  // also INTERLEAVE -- A truncates, B truncates, A writes its longer body, B writes its shorter one over
  // the head -- and the file ends with the tail of A's JSON after B's closing brace. That torn file is
  // the same race made visible (a parser error like "Unexpected non-whitespace character
  // after JSON at position N"), so it counts as a lost update, never as a test error.
  const unlockedText = await runPair(false);
  let unlockedKeyCount;
  try {
    unlockedKeyCount = Object.keys(JSON.parse(unlockedText)).length;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    unlockedKeyCount = 0; // torn file: every update is lost to the reader
  }
  assert.ok(
    unlockedKeyCount < expected.size,
    `the UNLOCKED run must lose at least one update to demonstrate the race (got ${unlockedKeyCount}/${expected.size})`,
  );

  const locked = JSON.parse(await runPair(true));
  assert.equal(Object.keys(locked).length, expected.size, 'the LOCKED run must lose ZERO updates');
  for (const key of expected) assert.equal(locked[key], true, `missing key ${key}`);
});

// ---------------------------------------------------------------------------
// The causal cases for the root-read defects. Each one FAILS against the earlier frozen lock
// source and passes only with the corrected value/function, boundary,
// once-close and failure-presence contracts.
// ---------------------------------------------------------------------------

test('the uid seam is a FUNCTION and no raw TypeError escapes admission', async (t) => {
  const ctx = makeContext('cc-lock-uid-');
  cleanup(t, ctx.root);

  // the frozen source passed a numeric uid where the helper invoked
  // getuid(), so the FIRST existing ancestor raised a raw TypeError instead of
  // a fixed ClientConfigError. Both the seam and the default must work.
  let calls = 0;
  const seamLock = createClientConfigLock({ getuid: () => { calls += 1; return process.getuid(); } });
  const seamValue = await seamLock(() => 'ran-with-seam', { homeDir: ctx.home, lockDir: ctx.lockDir });
  assert.equal(seamValue, 'ran-with-seam');
  assert.ok(calls >= 1, 'the getuid seam is invoked as a function');

  const defaultValue = await withClientConfigLock(() => 'ran-default', { homeDir: ctx.home, lockDir: ctx.lockDir });
  assert.equal(defaultValue, 'ran-default');

  // The walk must never surface a raw TypeError / RangeError either.
  const broken = createClientConfigLock({ getuid: () => { throw new TypeError('raw seam failure'); } });
  await assert.rejects(
    () => broken(() => { throw new Error('callback must not run'); }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => {
      assert.ok(isClientConfigError(error), `owned safe error, got ${error && error.constructor && error.constructor.name}`);
      assert.equal(error.code, 'CLIENT_CONFIG_LOCK_UNAVAILABLE');
      return true;
    },
  );
});

test('explicit null/empty/relative homeDir and lockDir refuse without running the callback', async (t) => {
  const ctx = makeContext('cc-lock-invalid-');
  cleanup(t, ctx.root);
  let ran = 0;
  const fn = () => { ran += 1; return 'x'; };

  for (const options of [
    { homeDir: null, lockDir: ctx.lockDir },
    { homeDir: '', lockDir: ctx.lockDir },
    { homeDir: 'relative/home', lockDir: ctx.lockDir },
    { homeDir: ctx.home, lockDir: null },
    { homeDir: ctx.home, lockDir: '' },
    { homeDir: ctx.home, lockDir: 'relative/locks' },
  ]) {
    await assert.rejects(
      () => withClientConfigLock(fn, options),
      (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
      JSON.stringify(options),
    );
  }
  assert.equal(ran, 0);
});

test('an explicit MEMDA_LOCKS_DIR override is captured from the SAME env (precedence)', async (t) => {
  const ctx = makeContext('cc-lock-env-');
  cleanup(t, ctx.root);
  const envLock = path.join(ctx.root, 'env-locks');
  fs.mkdirSync(envLock, { mode: 0o700 });

  let sawLockDir = null;
  const lock = createClientConfigLock({ env: { HOME: ctx.home, MEMDA_LOCKS_DIR: envLock } });
  const value = await lock((context) => { sawLockDir = context.lockDir; return 1; }, {});
  assert.equal(value, 1);
  assert.equal(sawLockDir, fs.realpathSync(envLock));

  // An explicitly INVALID override refuses rather than silently falling back.
  const badEnv = createClientConfigLock({ env: { HOME: ctx.home, MEMDA_LOCKS_DIR: '' } });
  await assert.rejects(
    () => badEnv(() => 'nope', {}),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
});

test('a root-owned STICKY ancestor above the owned boundary is admitted; user-writable is not', async (t) => {
  const ctx = makeContext('cc-lock-sticky-');
  cleanup(t, ctx.root);

  // Synthetic system ancestor: Darwin /private/tmp and Linux /tmp are root-owned
  // AND sticky (1777). That combination is legitimate for a SELECTED system
  // ancestor — it is not a blanket waiver for user-owned writable dirs.
  const systemTmp = path.join(ctx.root, 'sys-tmp');
  fs.mkdirSync(systemTmp, { mode: 0o700 });
  const spoofed = fs.lstatSync(systemTmp);
  const fsOps = {
    lstatSync(target) {
      if (target === systemTmp) {
        return {
          dev: spoofed.dev,
          ino: spoofed.ino,
          uid: 0,
          mode: 0o41777, // root-owned, sticky, world-writable — /tmp
          isSymbolicLink: () => false,
          isDirectory: () => true,
          isFile: () => false,
        };
      }
      return fs.lstatSync(target);
    },
  };
  const lockDir = path.join(systemTmp, 'locks');
  fs.mkdirSync(lockDir, { mode: 0o700 });
  const stickyLock = createClientConfigLock({ fsOps });
  const value = await stickyLock(() => 'admitted', { homeDir: ctx.home, lockDir });
  assert.equal(value, 'admitted');

  // The SAME shape owned by the CURRENT user is a writable owned control and
  // refuses (0777) — proving the sticky rule is not a blanket exemption.
  const writable = path.join(ctx.root, 'writable-locks');
  fs.mkdirSync(writable, { mode: 0o777 });
  fs.chmodSync(writable, 0o777);
  await assert.rejects(
    () => withClientConfigLock(() => 'nope', { homeDir: ctx.home, lockDir: writable }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
});

test('every falsy callback failure is a real failure, never protected success', async (t) => {
  const ctx = makeContext('cc-lock-falsy-');
  cleanup(t, ctx.root);

  for (const thrown of [null, false, 0, '', undefined]) {
    await assert.rejects(
      () => withClientConfigLock(() => { throw thrown; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
      (error) => {
        assert.ok(isClientConfigError(error), `falsy throw ${String(thrown)} must not read as success`);
        assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
        return true;
      },
      `throw ${String(thrown)}`,
    );
  }
  await assert.rejects(
    () => withClientConfigLock(() => Promise.reject(null), { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_UPDATE_FAILED',
  );
  // A native/raw error never reaches the caller — it is mapped to the static code.
  await assert.rejects(
    () => withClientConfigLock(() => { throw new TypeError('raw parser text /Users/example-x/.claude.json'); }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => {
      assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
      assert.ok(!String(error.message).includes('/Users/example-x'));
      return true;
    },
  );
});

test('a known owned refusal keeps its code and never gains raw cleanup text', async (t) => {
  const ctx = makeContext('cc-lock-safe-');
  cleanup(t, ctx.root);
  const safe = new ClientConfigError('CLIENT_CONFIG_PARSE_REFUSED');
  await assert.rejects(
    () => withClientConfigLock(() => { throw safe; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => {
      assert.equal(error, safe, 'the owned primary object survives as the primary');
      assert.equal(error.code, 'CLIENT_CONFIG_PARSE_REFUSED');
      return true;
    },
  );
});

test('BUSY admission expires with no callback and closes the connection exactly once', async (t) => {
  const ctx = makeContext('cc-lock-busy-');
  cleanup(t, ctx.root);

  const busy = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  let closed = 0;
  let prepared = 0;
  class FakeBusyDatabase {
    constructor() { this.name = 'busy'; }
    exec(sql) { assert.equal(sql, 'BEGIN IMMEDIATE'); throw busy; }
    prepare() { prepared += 1; return { all: () => [{ quick_check: 'ok' }] }; }
    close() { closed += 1; }
  }
  let ran = 0;
  await assert.rejects(
    () => withClientConfigLock(() => { ran += 1; return 'x'; }, {
      homeDir: ctx.home,
      lockDir: ctx.lockDir,
      Database: FakeBusyDatabase,
      timeoutMs: 0,
    }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_TIMEOUT',
  );
  assert.equal(ran, 0, 'no callback after an expired admission');
  assert.equal(prepared, 0, 'no integrity query when BEGIN never succeeded');
  assert.equal(closed, 1, 'the native connection is closed exactly once');

  // Never classified by message, and never retried for a non-BUSY errcode.
  assert.equal(isBusyError(busy), true);
  assert.equal(isBusyError(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 6 })), false);
  assert.equal(isBusyError(Object.assign(new Error('busy'), { code: 'ERR_SQLITE_ERROR' })), false);
  assert.equal(isBusyError(new Error('SQLITE_BUSY: database is locked')), false);
});

test('a clean success rolls back once, and a callback failure closes once too', async (t) => {
  const ctx = makeContext('cc-lock-once-');
  cleanup(t, ctx.root);

  const makeFake = (record) => class FakeDatabase {
    constructor() { this.name = 'fake'; }
    exec(sql) { record.push(sql); }
    prepare() { return { all: () => [{ quick_check: 'ok' }] }; }
    close() { record.push('close'); }
  };

  const success = [];
  const successValue = await withClientConfigLock(() => 'ok', {
    homeDir: ctx.home, lockDir: ctx.lockDir, Database: makeFake(success),
  });
  assert.equal(successValue, 'ok');
  assert.deepEqual(success, ['BEGIN IMMEDIATE', 'ROLLBACK', 'close']);

  const failing = [];
  await assert.rejects(
    () => withClientConfigLock(() => { throw new Error('boom'); }, {
      homeDir: ctx.home, lockDir: ctx.lockDir, Database: makeFake(failing),
    }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_UPDATE_FAILED',
  );
  assert.deepEqual(failing, ['BEGIN IMMEDIATE', 'ROLLBACK', 'close'], 'close and rollback happen exactly once');
});

test('an integrity failure never runs the callback', async (t) => {
  const ctx = makeContext('cc-lock-integrity-');
  cleanup(t, ctx.root);
  let ran = 0;
  class BadIntegrity {
    exec() {}
    prepare() { return { all: () => [{ quick_check: 'corrupt' }] }; }
    close() {}
  }
  await assert.rejects(
    () => withClientConfigLock(() => { ran += 1; }, {
      homeDir: ctx.home, lockDir: ctx.lockDir, Database: BadIntegrity,
    }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, 0);

  // A `[]` quick_check result is NOT accepted as success (no `[0]`-only read).
  class EmptyIntegrity {
    exec() {}
    prepare() { return { all: () => [] }; }
    close() {}
  }
  await assert.rejects(
    () => withClientConfigLock(() => { ran += 1; }, {
      homeDir: ctx.home, lockDir: ctx.lockDir, Database: EmptyIntegrity,
    }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, 0);
});

test('a failed guard open unwinds already-acquired resources once', async (t) => {
  const ctx = makeContext('cc-lock-unwind-');
  cleanup(t, ctx.root);

  // The SECOND guard open fails: the first guard must be closed exactly once and
  // the failure must be a fixed typed error (no raw IO error, no leaked FD).
  let guardOpens = 0;
  const closes = [];
  const fsOps = {
    openSync(target, ...rest) {
      if (path.basename(target) === path.basename(ctx.lockDir)) {
        guardOpens += 1;
        const error = new Error('EACCES: permission denied, open');
        error.code = 'EACCES';
        throw error;
      }
      return fs.openSync(target, ...rest);
    },
    closeSync(fd) { closes.push(fd); return fs.closeSync(fd); },
  };
  let ran = 0;
  // The fsOps seam is a FACTORY-level seam (createClientConfigLock({fsOps})),
  // not an option of withClientConfigLock — passing it in options would be
  // silently ignored and the real filesystem would be used.
  const lock = createClientConfigLock({ fsOps });
  await assert.rejects(
    () => lock(() => { ran += 1; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, 0);
  assert.equal(guardOpens, 1);
  assert.equal(closes.length, 1, 'the parent guard is closed exactly once during unwind');
});

// ---------------------------------------------------------------------------
// the root-confirmed core findings. Each case FAILS against the
// A genuine owned error was still mutable (message/name writable,
// so raw private text could pass the safe boundary), the native close
// obligation lived in a MODULE-GLOBAL WeakSet (so a seam returning the same
// connection object twice skipped the second close), the directory guard leaked
// its FD when fstat threw, and an unsafe Number identity seam was silently
// rounded via Math.trunc.
// ---------------------------------------------------------------------------

test('a genuine owned error is immutable — no mutation into raw text, no accessor, no registry', () => {
  const error = new ClientConfigError('CLIENT_CONFIG_CONFLICT');

  // Fixed own DATA fields, non-writable AND non-configurable.
  for (const key of ['name', 'code', 'message']) {
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    assert.ok(descriptor && 'value' in descriptor, `${key} must be an own DATA property`);
    assert.equal(descriptor.writable, false, `${key} must not be writable`);
    assert.equal(descriptor.configurable, false, `${key} must not be configurable`);
  }
  // The instance is closed to grafted fields.
  assert.equal(Object.isExtensible(error), false);

  // A raw private message can therefore never be installed on a genuine error.
  assert.throws(() => { error.message = '/Users/example-someone/.claude.json raw parser text'; }, TypeError);
  assert.throws(() => { error.code = 'EVIL'; }, TypeError);
  assert.throws(() => Object.defineProperty(error, 'message', { get() { return 'raw'; } }), TypeError);
  assert.equal(error.message, 'client configuration conflicts with the planned change; nothing was changed');
  assert.equal(isClientConfigError(error), true);

  // A spoofed PROTOTYPE with a known code is not owned: the fixed fields are
  // simply absent/mutable on it.
  const spoof = Object.create(ClientConfigError.prototype);
  spoof.code = 'CLIENT_CONFIG_CONFLICT';
  spoof.message = 'raw private text';
  assert.equal(isClientConfigError(spoof), false);
  const fleshed = Object.create(ClientConfigError.prototype);
  Object.defineProperty(fleshed, 'code', { value: 'CLIENT_CONFIG_CONFLICT', writable: true, configurable: true });
  Object.defineProperty(fleshed, 'message', { value: 'raw private text', writable: true, configurable: true });
  assert.equal(isClientConfigError(fleshed), false);

  // A throwing accessor is never executed by the predicate.
  let touched = 0;
  const accessor = Object.create(ClientConfigError.prototype);
  Object.defineProperty(accessor, 'code', { enumerable: true, get() { touched += 1; return 'CLIENT_CONFIG_CONFLICT'; } });
  Object.defineProperty(accessor, 'message', { enumerable: true, get() { touched += 1; return 'raw'; } });
  assert.equal(isClientConfigError(accessor), false);
  assert.equal(touched, 0, 'the predicate must not run caller accessors');

  // A frozen, owned safe error with a bounded secondary is still recognized.
  const withCleanup = new ClientConfigError('CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED', {
    operationCompleted: true,
    secondaryIssues: [{ phase: 'rollback', code: 'BUSY' }],
  });
  assert.equal(isClientConfigError(withCleanup), true);
  assert.equal(withCleanup.operationCompleted, true);
  assert.equal(Object.isFrozen(withCleanup.secondaryIssues), true);
  assert.equal(Object.isFrozen(withCleanup.secondaryIssues[0]), true);
  // A secondary list carrying raw text instead of a fixed code is not owned.
  const bogusSecondary = Object.create(ClientConfigError.prototype);
  Object.defineProperty(bogusSecondary, 'code', { value: 'CLIENT_CONFIG_CONFLICT' });
  Object.defineProperty(bogusSecondary, 'message', { value: 'client configuration conflicts with the planned change; nothing was changed' });
  Object.defineProperty(bogusSecondary, 'secondaryIssues', { value: Object.freeze([{ phase: 'rollback', code: '/Users/example-x/raw' }]) });
  assert.equal(isClientConfigError(bogusSecondary), false);

  // Unknown / falsy primaries are never safe.
  for (const value of [null, undefined, false, 0, '', 'ClientConfigError', () => {}]) {
    assert.equal(isClientConfigError(value), false, String(value));
  }
  assert.throws(() => new ClientConfigError('NOPE'), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_CONFLICT', { message: 'raw' }), TypeError);
  assert.throws(() => new ClientConfigError('CLIENT_CONFIG_CONFLICT', Object.create({ get message() { return 'raw'; } })), TypeError);
});

test('the close obligation is PER ACQUISITION — a shared connection object still closes once per call', async (t) => {
  const ctx = makeContext('cc-lock-peracq-');
  cleanup(t, ctx.root);

  // A seam that hands back the SAME object for two separate acquisitions. A
  // module-global close memo would skip the second close (obligation lost).
  const shared = {
    closes: 0,
    exec() {},
    prepare() { return { all: () => [{ quick_check: 'ok' }] }; },
    close() { this.closes += 1; },
  };
  class SharedDatabase { constructor() { return shared; } }

  const lock = createClientConfigLock({ loadDatabase: () => SharedDatabase });
  assert.equal(await lock(() => 'first', { homeDir: ctx.home, lockDir: ctx.lockDir }), 'first');
  assert.equal(shared.closes, 1, 'the first acquisition closes its own connection');
  assert.equal(await lock(() => 'second', { homeDir: ctx.home, lockDir: ctx.lockDir }), 'second');
  assert.equal(shared.closes, 2, 'the second acquisition must carry its OWN close obligation');
});

test('an fstat failure while holding a freshly opened directory FD closes it exactly once', async (t) => {
  const ctx = makeContext('cc-lock-fstat-');
  cleanup(t, ctx.root);

  const openedFor = new Map();
  const closed = [];
  const fsOps = {
    openSync(target, ...rest) {
      const fd = fs.openSync(target, ...rest);
      openedFor.set(fd, String(target));
      return fd;
    },
    fstatSync(fd, ...rest) {
      if (isLockDirSpelling(openedFor.get(fd), ctx)) {
        const error = new Error('EIO: injected fstat failure');
        error.code = 'EIO';
        throw error;
      }
      return fs.fstatSync(fd, ...rest);
    },
    closeSync(fd) {
      closed.push(openedFor.get(fd));
      return fs.closeSync(fd);
    },
  };

  let ran = 0;
  const lock = createClientConfigLock({ fsOps });
  await assert.rejects(
    () => lock(() => { ran += 1; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, 0, 'the callback never runs on a guard failure');
  // The FD identity is recorded by PATH (never a unique numeric fd), and the
  // fault barrier must have been reached for the directory guard.
  assert.equal(closed.filter((target) => isLockDirSpelling(target, ctx)).length, 1,
    'the FD opened for the failing guard is closed exactly once');
  assert.equal(closed.filter((target) => {
    const canonicalParent = path.dirname(fs.realpathSync(ctx.lockDir));
    return String(target) === path.dirname(ctx.lockDir) || String(target) === canonicalParent;
  }).length, 1, 'the already-acquired parent guard is unwound exactly once');
});

test('an unsafe/fractional identity seam refuses rather than rounding to a false exactness', async (t) => {
  const ctx = makeContext('cc-lock-unsafeid-');
  cleanup(t, ctx.root);

  for (const dev of [1.5, Number.MAX_SAFE_INTEGER + 2, Number.NaN, Number.POSITIVE_INFINITY]) {
    const real = fs.lstatSync(ctx.lockDir);
    // (the wrapper resolves the lock directory once, so the override below
    // matches both spellings — see the comparison inside lstatSync)
    const fsOps = {
      lstatSync(target, ...rest) {
        if (!isLockDirSpelling(target, ctx)) return fs.lstatSync(target, ...rest);
        return {
          dev,
          ino: real.ino,
          uid: real.uid,
          mode: real.mode,
          nlink: real.nlink,
          isSymbolicLink: () => false,
          isDirectory: () => true,
          isFile: () => false,
        };
      },
    };
    let ran = 0;
    // fsOps is a FACTORY-level seam: passing it in the call options would be
    // silently ignored and the real filesystem used instead.
    await assert.rejects(
      () => createClientConfigLock({ fsOps })(() => { ran += 1; }, { homeDir: ctx.home, lockDir: ctx.lockDir }),
      (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
      `dev=${String(dev)}`,
    );
    assert.equal(ran, 0);
  }

  // A SAFE integer seam (bigint or safe Number) is still accepted — the refusal
  // is about precision, not about the numeric type.
  const bigintOps = {
    lstatSync(target, ...rest) {
      const stat = fs.lstatSync(target, { ...rest, bigint: true });
      return stat;
    },
  };
  const value = await withClientConfigLock(() => 'bigint-safe', { homeDir: ctx.home, lockDir: ctx.lockDir, fsOps: bigintOps });
  assert.equal(value, 'bigint-safe');
});

test('an invalid admission clock refuses before any callback (NaN and running backwards)', async (t) => {
  const ctx = makeContext('cc-lock-clock-');
  cleanup(t, ctx.root);

  let ran = 0;
  await assert.rejects(
    () => withClientConfigLock(() => { ran += 1; }, { homeDir: ctx.home, lockDir: ctx.lockDir, now: () => Number.NaN }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );

  // A clock that runs backwards would make the deadline unreachable: the BUSY
  // retry loop must refuse instead of looping past the intended bound.
  const busy = Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 });
  class AlwaysBusy {
    exec() { throw busy; }
    prepare() { return { all: () => [{ quick_check: 'ok' }] }; }
    close() {}
  }
  let ticks = 0;
  await assert.rejects(
    () => withClientConfigLock(() => { ran += 1; }, {
      homeDir: ctx.home,
      lockDir: ctx.lockDir,
      Database: AlwaysBusy,
      // The backwards clock, not this value, is what the case exercises: the
      // admission loop refuses on its first sample whatever the budget is.
      timeoutMs: HANG_GUARD_MS,
      now: () => 1000 - (ticks++), // strictly decreasing: 1000, 999, 998, ...
      schedule: () => Promise.resolve(),
    }),
    (error) => isClientConfigError(error) && error.code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE',
  );
  assert.equal(ran, 0, 'no callback on an invalid admission clock');
});

test('a symlink to a HARDLINK alias of the held mutex refuses before any source FD open', async (t) => {
  const ctx = makeContext('cc-lock-symlink-alias-');
  cleanup(t, ctx.root);

  let context = null;
  await withClientConfigLock((data) => { context = data; }, { homeDir: ctx.home, lockDir: ctx.lockDir });

  const opened = [];
  const fsOps = Object.assign({}, fs, {
    openSync: (target, ...rest) => { opened.push(String(target)); return fs.openSync(target, ...rest); },
  });

  // The symlink's own inode is unrelated and its resolved pathname is NOT
  // reserved — only the referent's exact dev/ino gives it away.
  const hardlink = path.join(ctx.home, 'legit-name.json');
  fs.linkSync(ctx.mutexPath, hardlink);
  const symlink = path.join(ctx.home, 'innocent.json');
  fs.symlinkSync(hardlink, symlink);
  try {
    assert.throws(
      () => captureClientConfigFile(symlink, { mutexContext: context, allowMissing: true, fsOps }),
      (error) => error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.deepEqual(opened, [], 'no JS FD may be opened on the mutex inode, however it is reached');
  } finally {
    fs.unlinkSync(symlink);
    fs.unlinkSync(hardlink);
  }
});

// ---------------------------------------------------------------------------
// the original source-parent authority is bound to the NAMESPACE,
// and a deferred parent component is created and HELD by this operation only.
// Each case is deterministic (no seam interposition needed): the interposition
// is performed by the test itself between capture and replace.
// ---------------------------------------------------------------------------

test('a renamed-aside parent refuses at replace (binding lost, zero foreign effects)', async (t) => {
  const ctx = makeContext('cc-ns-rename-');
  cleanup(t, ctx.root);
  const realHome = path.join(ctx.root, 'home');
  const target = path.join(realHome, 'config.json');
  const movedHome = path.join(ctx.root, 'home-moved');
  const source = captureClientConfigFile(target, { allowMissing: true });
  try {
    // The admitted parent object is renamed aside and an impostor directory
    // takes its place: the held FD identity and the current namespace no longer
    // agree, so the write refuses instead of writing into an unrelated dir.
    fs.renameSync(realHome, movedHome);
    fs.mkdirSync(realHome, { mode: 0o700 });
    assert.throws(
      () => source.replace('{"a":1}\n'),
      (error) => error.code === 'CLIENT_CONFIG_OWNERSHIP_LOST',
    );
    assert.equal(fs.readdirSync(realHome).length, 0, 'no foreign directory is written into');
    assert.equal(fs.existsSync(path.join(movedHome, 'config.json')), false, 'the moved-aside directory is untouched');
  } finally {
    source.close();
  }
});

test('a deferred component that APPEARED after planning is never adopted', async (t) => {
  const ctx = makeContext('cc-ns-appeared-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'planned-new-dir', 'config.json');
  const source = captureClientConfigFile(target, { allowMissing: true });
  try {
    assert.equal(source.presence, 'absent');
    assert.equal(fs.existsSync(path.join(ctx.home, 'planned-new-dir')), false, 'nothing exists before replace()');
    // Someone else creates the component between planning and the effect.
    fs.mkdirSync(path.join(ctx.home, 'planned-new-dir'), { mode: 0o700 });
    assert.throws(
      () => source.replace('{"a":1}\n'),
      (error) => error.code === 'CLIENT_CONFIG_CONFLICT',
      'a component absent at plan time is never adopted',
    );
    assert.equal(fs.existsSync(path.join(ctx.home, 'planned-new-dir', 'config.json')), false);
  } finally {
    source.close();
  }
});

test('a created first parent retargeted before the second component refuses (no outside effect)', async (t) => {
  const ctx = makeContext('cc-ns-retarget-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'level-a', 'level-b', 'config.json');
  // Pre-create `level-a` as a FOREIGN (unrelated) directory: it was absent at
  // plan time, so materialization must refuse rather than create inside it.
  const source = captureClientConfigFile(target, { allowMissing: true });
  try {
    assert.equal(source.presence, 'absent');
    fs.mkdirSync(path.join(ctx.home, 'level-a'), { mode: 0o700 });
    assert.throws(
      () => source.replace('{"a":1}\n'),
      (error) => error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.equal(fs.existsSync(path.join(ctx.home, 'level-a', 'level-b')), false, 'nothing is created below it');
  } finally {
    source.close();
  }
});

test('allowMissing creates the planned owned parent tail exactly once and settles its FDs', async (t) => {
  const ctx = makeContext('cc-ns-create-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'fresh', 'nested', 'config.json');
  const source = captureClientConfigFile(target, { allowMissing: true, newFileMode: 0o600 });
  try {
    const result = source.replace('{"a":1}\n');
    assert.equal(result.written, true);
    assert.equal(fs.readFileSync(target, 'utf8'), '{"a":1}\n');
    assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(target)).mode & 0o777, 0o700, 'created components are 0700');
  } finally {
    const closed = source.close();
    assert.equal(closed.ok, true, 'every created/opened handle settles cleanly');
    assert.equal(source.close().ok, true, 'close is cached and stays clean');
  }
});

// ---------------------------------------------------------------------------
// the PRODUCTION-visible `source.prepareParents()` step.
//
// The gateway migrator needs its captured gateway-config source to create and
// HOLD the `.memda` parent tail BEFORE the snapshot writer legitimately mkdirs
// its way through the same directory. Without an explicit preparation step the
// snapshot created `.memda` first, and the source then (correctly) refused a
// component that "appeared" between planning and the replacement — which
// stopped every enable case at the last step. The step must never weaken the
// absent-component guard, never create a leaf, never create a parent for a
// source that is not being written, and must report a partial-safe error (not
// "nothing was changed") when it already created something.
// ---------------------------------------------------------------------------

test('prepareParents() creates and HOLDS this source own deferred tail exactly once', (t) => {
  const ctx = makeContext('cc-ns-prepare-');
  cleanup(t, ctx.root);
  const parent = path.join(ctx.home, 'fresh');
  const target = path.join(parent, 'config.json');
  const source = captureClientConfigFile(target, { allowMissing: true, newFileMode: 0o600 });
  try {
    assert.equal(source.presence, 'absent');
    assert.equal(fs.existsSync(parent), false);

    assert.equal(source.prepareParents().created, 1);
    assert.equal(fs.statSync(parent).mode & 0o777, 0o700, 'created components are 0700');
    assert.equal(fs.existsSync(target), false, 'preparing a parent never creates the leaf');
    assert.equal(source.presence, 'absent', 'preparation does not claim ownership of a leaf');

    // Idempotent: the tail is already materialized and held.
    assert.equal(source.prepareParents().created, 0, 'the tail is already materialized and held');

    // The later replacement now succeeds — the directory it needs is already
    // this operation's own held object rather than a surprise "appeared" one.
    assert.deepEqual(source.replace('{"a":1}\n'), { written: true, applied: true });
    assert.equal(fs.readFileSync(target, 'utf8'), '{"a":1}\n');
  } finally {
    const closed = source.close();
    assert.equal(closed.ok, true, 'the created directory FD is settled exactly once');
    assert.equal(source.close().ok, true, 'close stays cached and clean');
  }
});

test('prepareParents() never adopts a component that appeared after planning', (t) => {
  const ctx = makeContext('cc-ns-prepare-appeared-');
  cleanup(t, ctx.root);
  const parent = path.join(ctx.home, 'planned-new-dir');
  const target = path.join(parent, 'config.json');
  const source = captureClientConfigFile(target, { allowMissing: true });
  try {
    fs.mkdirSync(parent, { mode: 0o700 }); // someone else's directory
    assert.throws(
      () => source.prepareParents(),
      (error) => error.code === 'CLIENT_CONFIG_CONFLICT',
    );
    assert.equal(fs.existsSync(target), false);
    // The strict negative is unchanged: replace() refuses the same way.
    assert.throws(() => source.replace('{"a":1}\n'), (error) => error.code === 'CLIENT_CONFIG_CONFLICT');
    assert.equal(fs.existsSync(path.join(parent, 'config.json')), false);
  } finally {
    source.close();
  }
});

test('a failure AFTER a parent was created reports PARTIAL_APPLY, never "nothing changed"', (t) => {
  const ctx = makeContext('cc-ns-prepare-partial-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'level-a', 'level-b', 'config.json');
  let mkdirCalls = 0;
  const fsOps = {
    mkdirSync(dirPath, options) {
      mkdirCalls += 1;
      if (mkdirCalls > 1) {
        const error = new Error('EACCES: injected failure on the SECOND component');
        error.code = 'EACCES';
        throw error;
      }
      return fs.mkdirSync(dirPath, options);
    },
  };
  const source = captureClientConfigFile(target, { allowMissing: true, fsOps });
  try {
    assert.throws(
      () => source.prepareParents(),
      (error) => error.code === 'CLIENT_CONFIG_PARTIAL_APPLY'
        && !/nothing was changed/.test(error.message)
        && !/EACCES|injected/.test(error.message),
    );
    // No blind cleanup: the directory this operation created is still there,
    // and the component that failed was not created.
    assert.equal(fs.existsSync(path.join(ctx.home, 'level-a')), true);
    assert.equal(fs.existsSync(path.join(ctx.home, 'level-b')), false);
  } finally {
    assert.equal(source.close().ok, true, 'every created handle is still settled exactly once');
  }
});

// the owned-error brand is a PRIVATE slot, not a shape.
test('a prototype spoof with the exact fixed fields AND a raw cause is never owned', () => {
  const genuine = new ClientConfigError('CLIENT_CONFIG_CONFLICT');
  const spoof = Object.create(ClientConfigError.prototype);
  for (const key of ['name', 'code', 'message', 'stack']) {
    Object.defineProperty(spoof, key, { value: genuine[key], writable: false, configurable: false });
  }
  Object.defineProperty(spoof, 'cause', {
    value: { raw: '/Users/example-someone/.claude.json raw parser text' },
    writable: false,
    configurable: false,
  });
  // Every field reads exactly like a genuine, immutable, owned error…
  assert.equal(spoof instanceof ClientConfigError, true);
  assert.equal(spoof.code, 'CLIENT_CONFIG_CONFLICT');
  assert.equal(spoof.message, genuine.message);
  // …and it is STILL refused: the brand is the class's private slot, so a
  // perfect lookalike carrying a raw cause can never become safe authority.
  assert.equal(isClientConfigError(spoof), false);
  assert.equal(isClientConfigError(genuine), true);

  // A genuine error with the bounded secondary/operationCompleted shape survives.
  const genuineWithSecondary = new ClientConfigError('CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED', {
    operationCompleted: true,
    secondaryIssues: [{ phase: 'rollback', code: 'BUSY' }],
  });
  assert.equal(isClientConfigError(genuineWithSecondary), true);
  assert.equal(genuineWithSecondary.operationCompleted, true);
  assert.equal(Object.isFrozen(genuineWithSecondary.secondaryIssues), true);

  // Rehydrating a genuine error's descriptors onto the prototype (a
  // structured-clone-style resurrection) loses the brand too: there is no
  // module-global registry that could admit it. Only a freshly constructed
  // error carries the fixed vocabulary.
  const rehydrated = Object.create(ClientConfigError.prototype, Object.getOwnPropertyDescriptors(genuine));
  assert.equal(isClientConfigError(rehydrated), false);
  assert.equal(isClientConfigError(new ClientConfigError('CLIENT_CONFIG_CONFLICT')), true);
});

// ---------------------------------------------------------------------------
// the three ACTUAL close obligations inside replace() that escaped
// the earlier review: the scratch WRITER whose close flag was set only AFTER
// the syscall (so a throwing close re-entered the catch and retried the same
// numeric FD), the scratch READ GUARD whose `finally` close could MASK the
// body's own primary, and the RETIRED old source FD whose close failure was
// swallowed and then overwritten by the freshly opened FD (so an unproven
// release of the OLD published inode was reported as clean).
//
// Every case counts closes PER ACQUISITION — a fresh token per `openSync`, never
// a numeric FD (the OS reuses the lowest free number, so "the retired FD" and
// "the FD that replaced it" are usually the SAME number) and never a path
// spelling (the retired and the adopted source FD name the same file). "Closed
// at most once per acquisition" is therefore a real observation.
// ---------------------------------------------------------------------------

// Tracks every acquisition this operation makes: the path it names, the flags
// it was opened with, and how many close attempts it received. A seam may fault
// exactly one acquisition by predicate.
function acquisitionTrackingFsOps({ failWhen } = {}) {
  const byFd = new Map();
  const all = [];
  return {
    acquisitions: all,
    acquisitionsFor(predicate) { return all.filter(predicate); },
    acquisitionFor(fd) { return byFd.get(fd) || null; },
    ops: {
      openSync(target, ...rest) {
        const fd = fs.openSync(target, ...rest);
        const acquisition = { fd, name: String(target), flags: String(rest[0] || ''), attempts: 0 };
        byFd.set(fd, acquisition);
        all.push(acquisition);
        return fd;
      },
      closeSync(fd) {
        const acquisition = byFd.get(fd);
        if (acquisition) acquisition.attempts += 1;
        if (acquisition && failWhen && failWhen(acquisition, fd)) {
          fs.closeSync(fd); // the real descriptor IS released; the OBSERVATION still fails
          const error = new Error('EBADF: injected close failure');
          error.code = 'EBADF';
          throw error;
        }
        return fs.closeSync(fd);
      },
    },
  };
}

const isScratch = (info) => info.name.includes('.memda-');
const isScratchWriter = (info) => isScratch(info) && info.flags === 'wx';
const isScratchGuard = (info) => isScratch(info) && info.flags === 'r';

test('a THROWING scratch-writer close is never retried on the numeric FD, and stays observable', (t) => {
  const ctx = makeContext('cc-gen11-scratch-close-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'config.json');
  fs.writeFileSync(target, '{"a":1}\n');

  const seam = acquisitionTrackingFsOps({
    // ONLY the scratch WRITER (`wx`) is faulted: the read guard on the same
    // path is a separate acquisition with its own close obligation.
    failWhen: isScratchWriter,
  });
  const source = captureClientConfigFile(target, { fsOps: seam.ops });

  assert.throws(() => source.replace('{"a":2}\n'), (error) => {
    assert.equal(isClientConfigError(error), true, 'a safe owned error, never the raw EBADF');
    assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
    assert.doesNotMatch(error.message, /EBADF|injected|\.memda-/);
    return true;
  });

  // PRE-PUBLICATION: nothing was renamed into place, so the target is
  // byte-identical, and the scratch we created was removed.
  assert.equal(fs.readFileSync(target, 'utf8'), '{"a":1}\n');
  assert.deepEqual(fs.readdirSync(ctx.home).filter((name) => name.includes('.memda-')), []);

  // Exactly ONE close attempt per acquisition — the writer is NOT retried.
  const writers = seam.acquisitionsFor(isScratchWriter);
  assert.equal(writers.length, 1, 'the scratch writer was opened exactly once');
  assert.equal(writers[0].attempts, 1, 'a throwing close is never retried on the same acquisition');

  // …and the failure is RETAINED: the capture can never report a clean close.
  const closed = source.close();
  assert.equal(closed.ok, false);
  assert.deepEqual(closed.issues, [{ phase: 'directory-close', code: 'IO_ERROR' }]);
  for (const acquisition of seam.acquisitions) {
    assert.equal(acquisition.attempts, 1, `${acquisition.flags}:${acquisition.name} closed exactly once`);
  }
});

test('a THROWING close of the RETIRED source FD is retained, never masked by the new FD', (t) => {
  const ctx = makeContext('cc-gen11-retired-fd-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'config.json');
  fs.writeFileSync(target, '{"a":1}\n');

  // The capture's ORIGINAL source FD is the first descriptor this operation
  // reads through; the rename retires it and replace() opens a NEW one on the
  // published inode.
  let retired = null;
  // `retired` is resolved during capture and compared at CLOSE time, so the
  // predicate needs no knowledge of fd numbers.
  const seam = acquisitionTrackingFsOps({ failWhen: (acquisition) => acquisition === retired });
  seam.ops.readSync = (fd, ...rest) => {
    if (retired === null) retired = seam.acquisitionFor(fd);
    return fs.readSync(fd, ...rest);
  };
  const source = captureClientConfigFile(target, { fsOps: seam.ops });
  const result = source.replace('{"a":2}\n');

  // POST-PUBLICATION: the replacement truth is the NEW bytes — no unlink, no
  // blind restore — and the retired close failure does NOT masquerade as an
  // unknown outcome.
  assert.equal(result.written, true);
  assert.equal(result.applied, true);
  assert.equal(source.applied, true);
  assert.equal(source.appliedUnknown, false);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"a":2}\n');
  assert.ok(retired, 'the capture read through the source FD the rename retires');
  assert.equal(retired.attempts, 1, 'the retired FD is closed exactly once and never retried');

  // The OLD inode's release was never proven, and the uncertainty survives the
  // CLEAN close of the FD that replaced it.
  const closed = source.close();
  assert.equal(closed.ok, false, 'a clean close of the new FD can never erase the retired FD uncertainty');
  assert.deepEqual(closed.issues, [{ phase: 'directory-close', code: 'IO_ERROR' }]);
  // The published FD is acquired AFTER the retired one is released, so the OS
  // very likely hands back the SAME number — the exact case where the old code
  // let the new FD's clean close erase the retired FD's uncertainty.
  for (const acquisition of seam.acquisitions) {
    assert.equal(acquisition.attempts, 1, `${acquisition.flags}:${acquisition.name} closed exactly once`);
  }
});

test('a read-guard close failure never MASKS the body primary, and is still retained', (t) => {
  const ctx = makeContext('cc-gen11-guard-close-');
  cleanup(t, ctx.root);
  const target = path.join(ctx.home, 'config.json');
  fs.writeFileSync(target, '{"a":1}\n');

  // The scratch READ GUARD (flags `r` on a `.memda-` scratch leaf) both reads
  // corrupted bytes — so the guard body refuses with its own PARTIAL_APPLY —
  // and fails to close. The body's primary must survive verbatim.
  const seam = acquisitionTrackingFsOps({ failWhen: isScratchGuard });
  const realReadSync = fs.readSync;
  seam.ops.readSync = (fd, buffer, offset, ...rest) => {
    const read = realReadSync.call(fs, fd, buffer, offset, ...rest);
    const acquisition = seam.acquisitionFor(fd);
    if (read > 0 && acquisition && isScratchGuard(acquisition)) buffer[offset] = 0x20; // never the prepared text
    return read;
  };
  const source = captureClientConfigFile(target, { fsOps: seam.ops });

  assert.throws(() => source.replace('{"a":2}\n'), (error) => {
    assert.equal(isClientConfigError(error), true);
    assert.equal(error.code, 'CLIENT_CONFIG_PARTIAL_APPLY', 'the guard BODY primary is preserved');
    assert.doesNotMatch(error.message, /EBADF|injected/);
    return true;
  });

  assert.equal(fs.readFileSync(target, 'utf8'), '{"a":1}\n', 'nothing was published');
  assert.deepEqual(fs.readdirSync(ctx.home).filter((name) => name.includes('.memda-')), []);
  const guards = seam.acquisitionsFor(isScratchGuard);
  assert.equal(guards.length, 1, 'exactly one read guard was opened');
  assert.equal(guards[0].attempts, 1, 'the guard is closed exactly once');

  // The masked-in-the-old-code failure is still OBSERVED, not dropped.
  const closed = source.close();
  assert.equal(closed.ok, false);
  assert.deepEqual(closed.issues, [{ phase: 'directory-close', code: 'IO_ERROR' }]);
  for (const acquisition of seam.acquisitions) {
    assert.equal(acquisition.attempts, 1, `${acquisition.flags}:${acquisition.name} closed exactly once`);
  }
});
