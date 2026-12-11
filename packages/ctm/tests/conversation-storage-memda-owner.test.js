'use strict';

// The boot migration's Memda owner liveness
// helper, driven entirely by injected ops and a FAKE clock -- no real signal, no real
// sleep, and no dependence on how busy the machine is. The real-process half of the
// proof lives in tests-integration/conversation-storage-auto-migration.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  ensureMemdaOwnerStopped,
  pidAlive,
  readWriteLockOwnerPid,
} = require('../bin/conversation-storage-memda-owner');
const { processTitle } = require('../lib/process-title');

const MY_PID = process.pid;
const TAG = 'owner-probe-unit';
const OWNED_TITLE = processTitle('memda', TAG);
const DAEMON_PID = 424242;
const FOREIGN_PID = 515151;
const IDENTITY_RECORD_BYTES = 1024;

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-memda-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// The identity record packages/shared/sqlite-write-lock.js:511-514 writes: JSON, padded with
// spaces to exactly 1,024 bytes, left behind after release.
function writeLockRecord(dbPath, text) {
  const buffer = Buffer.alloc(IDENTITY_RECORD_BYTES, 0x20);
  buffer.write(text);
  fs.writeFileSync(`${dbPath}.write-lock`, buffer);
}

function writeDaemonPid(configDir, pid) {
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'memda.pid'), `${pid}\n`);
}

// A fake process table plus a fake clock. `sleep(ms)` advances `now` instead of
// blocking, so every wait loop terminates deterministically and the elapsed budget
// can be asserted to the millisecond. `onSignal[pid]` is how a test decides whether
// a signalled process actually leaves the table (i.e. honours SIGTERM or not).
function fakeWorld({ pids = [], onSignal = {}, sleepHook = null } = {}) {
  const live = new Set(pids);
  const zombies = new Set();
  const rows = new Map();
  const calls = { kill: [], psRow: [] };
  const state = { now: 0, sleeps: 0 };
  const ops = {
    kill(pid, signal) {
      calls.kill.push({ pid, signal: signal === undefined ? 0 : signal });
      if (!live.has(pid)) {
        const error = new Error(`kill(${pid}) -> ESRCH`);
        error.code = 'ESRCH';
        throw error;
      }
      if (signal !== undefined && signal !== 0) onSignal[pid]?.(signal, pid);
      return true;
    },
    psRow(pid) {
      calls.psRow.push(pid);
      const row = rows.get(pid);
      return row === undefined ? [] : row;
    },
    sleep(ms) { state.sleeps += 1; state.now += ms; sleepHook?.(state.sleeps); },
    now: () => state.now,
    myPid: MY_PID,
    zombie: (pid) => zombies.has(pid),
  };
  return {
    ops, calls, state, rows,
    exit(pid) { live.delete(pid); },
    markZombie(pid) { zombies.add(pid); },
    signals() { return calls.kill.filter((call) => call.signal !== 0); },
  };
}

function ownedRow(pid) {
  return [{ pid, ppid: MY_PID, command: OWNED_TITLE }];
}

test('readWriteLockOwnerPid: truth table of the 1,024-byte identity record', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');

  assert.equal(readWriteLockOwnerPid(dbPath), null, 'no record at all');

  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: DAEMON_PID }));
  assert.equal(fs.statSync(`${dbPath}.write-lock`).size, IDENTITY_RECORD_BYTES,
    'the record is space-padded to 1,024 bytes');
  assert.equal(readWriteLockOwnerPid(dbPath), DAEMON_PID);

  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: 7, label: 'padded', extra: 'x'.repeat(900) }));
  assert.equal(readWriteLockOwnerPid(dbPath), 7, 'trailing padding is not JSON');

  writeLockRecord(dbPath, '{not json');
  assert.equal(readWriteLockOwnerPid(dbPath), null, 'unparseable -> no usable identity');

  writeLockRecord(dbPath, '');
  assert.equal(readWriteLockOwnerPid(dbPath), null, 'empty record -> no usable identity');

  writeLockRecord(dbPath, JSON.stringify({ protocol: 2 }));
  assert.equal(readWriteLockOwnerPid(dbPath), null, 'missing pid');

  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: 0 }));
  assert.equal(readWriteLockOwnerPid(dbPath), null, 'pid 0 is not a process');

  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: -3 }));
  assert.equal(readWriteLockOwnerPid(dbPath), null, 'negative pid');

  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: 'nope' }));
  assert.equal(readWriteLockOwnerPid(dbPath), null, 'non-numeric pid');

  const dirDb = path.join(root, 'dir-at-record.db');
  fs.mkdirSync(`${dirDb}.write-lock`);
  assert.equal(readWriteLockOwnerPid(dirDb), null, 'a directory at the record path is not an identity');
});

test('pidAlive: only ESRCH proves the pid is gone; EPERM means it exists', () => {
  const esrch = () => { throw Object.assign(new Error('no such process'), { code: 'ESRCH' }); };
  const eperm = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); };
  const weird = () => { throw new Error('probe itself failed'); };

  assert.equal(pidAlive(DAEMON_PID, () => {}), true);
  assert.equal(pidAlive(DAEMON_PID, esrch), false);
  assert.equal(pidAlive(DAEMON_PID, eperm), true, 'EPERM probes existence, not killability');
  assert.equal(pidAlive(DAEMON_PID, weird), true, 'an unknown failure mode fails toward alive');
  assert.equal(pidAlive(0, () => { throw new Error('must not be called'); }), false);
  assert.equal(pidAlive(-1, () => { throw new Error('must not be called'); }), false);
  assert.equal(pidAlive(null, () => { throw new Error('must not be called'); }), false);
  assert.equal(pidAlive(undefined, () => { throw new Error('must not be called'); }), false);
  assert.equal(pidAlive('nope', () => { throw new Error('must not be called'); }), false);
});

test('no identity record: nothing to stop, and no ownership probe is attempted', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  const world = fakeWorld();

  const result = ensureMemdaOwnerStopped(dbPath, {
    configDir: path.join(root, 'data'),
    instanceTag: TAG,
    ops: world.ops,
  });

  assert.deepEqual(result, { stopped: false, pid: null, waitedMs: 0, signal: null });
  assert.deepEqual(world.calls, { kill: [], psRow: [] });
});

test('an identity record naming our own pid is not an owner to stop', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: MY_PID }));
  writeDaemonPid(path.join(root, 'data'), DAEMON_PID);
  const world = fakeWorld({ pids: [DAEMON_PID] });
  world.rows.set(DAEMON_PID, ownedRow(DAEMON_PID));

  const result = ensureMemdaOwnerStopped(dbPath, {
    configDir: path.join(root, 'data'), instanceTag: TAG, ops: world.ops,
  });

  assert.deepEqual(result, { stopped: false, pid: null, waitedMs: 0, signal: null });
  assert.deepEqual(world.calls, { kill: [], psRow: [] });
});

test('a dead record pid is not an owner: no signal, no ps probe', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: DAEMON_PID }));
  writeDaemonPid(path.join(root, 'data'), DAEMON_PID);
  const world = fakeWorld();

  const result = ensureMemdaOwnerStopped(dbPath, {
    configDir: path.join(root, 'data'), instanceTag: TAG, ops: world.ops,
  });

  assert.deepEqual(result, { stopped: false, pid: null, waitedMs: 0, signal: null });
  assert.deepEqual(world.calls.psRow, [], 'a dead pid needs no ownership row');
  assert.deepEqual(world.signals(), []);
});

test('an owned live daemon is stopped with SIGTERM before the caller writes', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  const configDir = path.join(root, 'data');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: DAEMON_PID }));
  writeDaemonPid(configDir, DAEMON_PID);
  const world = fakeWorld({
    pids: [DAEMON_PID],
    onSignal: { [DAEMON_PID]: (signal) => { if (signal === 'SIGTERM') world.exit(DAEMON_PID); } },
  });
  world.rows.set(DAEMON_PID, ownedRow(DAEMON_PID));

  const result = ensureMemdaOwnerStopped(dbPath, {
    configDir, instanceTag: TAG, ops: world.ops, childExitWaitMs: 16000, lockReleaseWaitMs: 2000, pollMs: 100,
  });

  assert.deepEqual(result, { stopped: true, pid: DAEMON_PID, waitedMs: 0, signal: 'SIGTERM' });
  assert.deepEqual(world.calls.psRow, [DAEMON_PID], 'ownership is proven from exactly one ps row');
  assert.deepEqual(world.signals(), [{ pid: DAEMON_PID, signal: 'SIGTERM' }]);
});

test('a daemon that ignores SIGTERM is SIGKILLed once childExitWaitMs is spent', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  const configDir = path.join(root, 'data');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: DAEMON_PID }));
  writeDaemonPid(configDir, DAEMON_PID);
  const world = fakeWorld({
    pids: [DAEMON_PID],
    onSignal: { [DAEMON_PID]: (signal) => { if (signal === 'SIGKILL') world.exit(DAEMON_PID); } },
  });
  world.rows.set(DAEMON_PID, ownedRow(DAEMON_PID));

  const result = ensureMemdaOwnerStopped(dbPath, {
    configDir, instanceTag: TAG, ops: world.ops, childExitWaitMs: 16000, lockReleaseWaitMs: 2000, pollMs: 100,
  });

  assert.equal(result.signal, 'SIGKILL');
  assert.equal(result.stopped, true);
  assert.equal(result.pid, DAEMON_PID);
  assert.ok(result.waitedMs >= 16000, `the graceful budget must be spent first (waitedMs=${result.waitedMs})`);
  assert.ok(result.waitedMs <= 16200, `and no more than one poll past it (waitedMs=${result.waitedMs})`);
  assert.deepEqual(world.signals(), [
    { pid: DAEMON_PID, signal: 'SIGTERM' },
    { pid: DAEMON_PID, signal: 'SIGKILL' },
  ]);
});

test('a live holder that survives every signal stays fail-closed as conversation_migration_database_busy', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  const configDir = path.join(root, 'data');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: DAEMON_PID }));
  writeDaemonPid(configDir, DAEMON_PID);
  const world = fakeWorld({ pids: [DAEMON_PID] }); // honours nothing
  world.rows.set(DAEMON_PID, ownedRow(DAEMON_PID));

  assert.throws(() => ensureMemdaOwnerStopped(dbPath, {
    configDir, instanceTag: TAG, ops: world.ops, childExitWaitMs: 16000, lockReleaseWaitMs: 2000, pollMs: 100,
  }), (error) => {
    assert.equal(error.code, 'conversation_migration_database_busy');
    assert.equal(error.database, 'memda');
    assert.equal(error.ownerPid, DAEMON_PID);
    assert.match(error.message, /live process that is not this instance's Memda/);
    return true;
  });

  assert.deepEqual(world.signals(), [
    { pid: DAEMON_PID, signal: 'SIGTERM' },
    { pid: DAEMON_PID, signal: 'SIGKILL' },
  ], 'the proven-owned daemon was signalled, and nothing else was');
});

test('a live holder whose ps row is not this tag\'s Memda is never signalled', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  const configDir = path.join(root, 'data');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: FOREIGN_PID }));
  writeDaemonPid(configDir, FOREIGN_PID);
  const world = fakeWorld({ pids: [FOREIGN_PID] });
  world.rows.set(FOREIGN_PID, [{ pid: FOREIGN_PID, ppid: MY_PID, command: processTitle('memda', 'some-other-tag') }]);

  assert.throws(() => ensureMemdaOwnerStopped(dbPath, {
    configDir, instanceTag: TAG, ops: world.ops, childExitWaitMs: 16000, lockReleaseWaitMs: 2000, pollMs: 100,
  }), (error) => {
    assert.equal(error.code, 'conversation_migration_database_busy');
    assert.equal(error.ownerPid, FOREIGN_PID);
    return true;
  });

  assert.deepEqual(world.signals(), [], 'a title mismatch is never a licence to signal');
  assert.ok(world.state.now >= 2000, 'the lock-release grace still elapsed before failing closed');
});

test('a same-title row owned by a different parent is not this instance\'s daemon', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  const configDir = path.join(root, 'data');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: FOREIGN_PID }));
  writeDaemonPid(configDir, FOREIGN_PID);
  const world = fakeWorld({ pids: [FOREIGN_PID] });
  world.rows.set(FOREIGN_PID, [{ pid: FOREIGN_PID, ppid: MY_PID + 9999, command: OWNED_TITLE }]);

  assert.throws(() => ensureMemdaOwnerStopped(dbPath, {
    configDir, instanceTag: TAG, ops: world.ops, childExitWaitMs: 16000, lockReleaseWaitMs: 2000, pollMs: 100,
  }), (error) => error.code === 'conversation_migration_database_busy');

  assert.deepEqual(world.signals(), []);
});

test('a failed ps probe reads as "not proven owned", never as "no process"', (t) => {
  const root = tempRoot(t);
  const configDir = path.join(root, 'data');

  for (const rows of [null, []]) {
    const dbPath = path.join(root, `ps-${rows === null ? 'failed' : 'empty'}.db`);
    writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: DAEMON_PID }));
    writeDaemonPid(configDir, DAEMON_PID);
    const world = fakeWorld({ pids: [DAEMON_PID] });
    world.rows.set(DAEMON_PID, rows);

    assert.throws(() => ensureMemdaOwnerStopped(dbPath, {
      configDir, instanceTag: TAG, ops: world.ops, childExitWaitMs: 16000, lockReleaseWaitMs: 2000, pollMs: 100,
    }), (error) => error.code === 'conversation_migration_database_busy');
    assert.deepEqual(world.signals(), []);
  }
});

test('an EPERM-only pid still counts as alive, so it fails closed', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: DAEMON_PID }));
  const world = fakeWorld();
  world.ops.kill = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); };

  assert.throws(() => ensureMemdaOwnerStopped(dbPath, {
    instanceTag: TAG, ops: world.ops, lockReleaseWaitMs: 2000, pollMs: 100,
  }), (error) => {
    assert.equal(error.code, 'conversation_migration_database_busy');
    assert.equal(error.ownerPid, DAEMON_PID);
    return true;
  });
});

test('the write-lock owner is never signalled even when a different pid is the daemon', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  const configDir = path.join(root, 'data');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: FOREIGN_PID }));
  writeDaemonPid(configDir, DAEMON_PID);
  const world = fakeWorld({
    pids: [DAEMON_PID, FOREIGN_PID],
    onSignal: { [DAEMON_PID]: (signal) => { if (signal === 'SIGTERM') world.exit(DAEMON_PID); } },
  });
  world.rows.set(DAEMON_PID, ownedRow(DAEMON_PID));

  assert.throws(() => ensureMemdaOwnerStopped(dbPath, {
    configDir, instanceTag: TAG, ops: world.ops, childExitWaitMs: 16000, lockReleaseWaitMs: 2000, pollMs: 100,
  }), (error) => {
    assert.equal(error.code, 'conversation_migration_database_busy');
    assert.equal(error.ownerPid, FOREIGN_PID);
    return true;
  });

  assert.deepEqual(world.signals(), [{ pid: DAEMON_PID, signal: 'SIGTERM' }],
    'only the proven-owned daemon pid may ever be signalled');
});

// The boot migration blocks the event loop for its whole duration (it runs before ../server
// is required), and libuv only reaps a child when the loop turns -- MEASURED on this host:
// kill(pid,0) reports "alive" for the entire blocked window while `ps -o stat=` reports "Z"
// (see the module comment). A daemon this process itself spawned (ppid === myPid, which
// lib/memda-kill-authority.js:17 accepts as owned) therefore exits and still reads as a live
// foreign holder unless the zombie state is honoured.
test('a daemon that exited but cannot be reaped yet reads as stopped, not as a foreign holder', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  const configDir = path.join(root, 'data');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: DAEMON_PID }));
  writeDaemonPid(configDir, DAEMON_PID);

  const alreadyExited = fakeWorld({ pids: [DAEMON_PID] });
  alreadyExited.rows.set(DAEMON_PID, ownedRow(DAEMON_PID));
  alreadyExited.markZombie(DAEMON_PID);
  assert.deepEqual(ensureMemdaOwnerStopped(dbPath, {
    configDir, instanceTag: TAG, ops: alreadyExited.ops, childExitWaitMs: 16000, lockReleaseWaitMs: 2000, pollMs: 100,
  }), { stopped: false, pid: null, waitedMs: 0, signal: null },
  'an already-exited holder is not a holder: there is nothing to stop and nothing to signal');
  assert.deepEqual(alreadyExited.signals(), []);

  const exitsOnTheSecondPoll = fakeWorld({
    pids: [DAEMON_PID],
    sleepHook: (count) => { if (count === 2) exitsOnTheSecondPoll.markZombie(DAEMON_PID); },
  });
  exitsOnTheSecondPoll.rows.set(DAEMON_PID, ownedRow(DAEMON_PID));
  const result = ensureMemdaOwnerStopped(dbPath, {
    configDir, instanceTag: TAG, ops: exitsOnTheSecondPoll.ops, childExitWaitMs: 16000, lockReleaseWaitMs: 2000, pollMs: 100,
  });
  assert.equal(result.stopped, true);
  assert.equal(result.signal, 'SIGTERM');
  assert.equal(result.waitedMs, 200, 'the zombie is honoured as soon as it appears');
  assert.deepEqual(exitsOnTheSecondPoll.signals(), [{ pid: DAEMON_PID, signal: 'SIGTERM' }],
    'a zombie is never SIGKILLed');
});

test('MEMDA_CHILD_EXIT_WAIT_MS is clamped to the supervisor\'s own 5s..120s window', (t) => {
  const root = tempRoot(t);
  const dbPath = path.join(root, 'memda-brain.db');
  const configDir = path.join(root, 'data');
  writeLockRecord(dbPath, JSON.stringify({ protocol: 2, pid: DAEMON_PID }));
  writeDaemonPid(configDir, DAEMON_PID);

  const original = process.env.MEMDA_CHILD_EXIT_WAIT_MS;
  t.after(() => {
    if (original === undefined) delete process.env.MEMDA_CHILD_EXIT_WAIT_MS;
    else process.env.MEMDA_CHILD_EXIT_WAIT_MS = original;
  });

  for (const [env, floor] of [['1', 5000], ['999999', 120000]]) {
    process.env.MEMDA_CHILD_EXIT_WAIT_MS = env;
    const world = fakeWorld({
      pids: [DAEMON_PID],
      onSignal: { [DAEMON_PID]: (signal) => { if (signal === 'SIGKILL') world.exit(DAEMON_PID); } },
    });
    world.rows.set(DAEMON_PID, ownedRow(DAEMON_PID));
    const result = ensureMemdaOwnerStopped(dbPath, {
      configDir, instanceTag: TAG, ops: world.ops, lockReleaseWaitMs: 2000, pollMs: 100,
    });
    assert.equal(result.signal, 'SIGKILL');
    assert.ok(result.waitedMs >= floor,
      `MEMDA_CHILD_EXIT_WAIT_MS=${env} must be clamped to at least ${floor}ms (waitedMs=${result.waitedMs})`);
    assert.ok(result.waitedMs <= floor + 200,
      `MEMDA_CHILD_EXIT_WAIT_MS=${env} must be clamped to exactly ${floor}ms (waitedMs=${result.waitedMs})`);
  }
});
