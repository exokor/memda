'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  hostRegistryDir,
  ensureHostRegistryDir,
  writeHostRecord,
  listHostRecords,
  removeHostRecord,
  probeHostAlive,
  crashLogFile,
  readHostCrashes,
  recordHostCrash,
} = require('../lib/host-registry');
const { CRASH_CAP_WINDOW_MS } = require('../lib/host-crash-cap');
const { createFrameDecoder, encodeFrame, PROTOCOL_VERSION, FLOOR_VERSION } = require('../lib/host-control-protocol');

function tmpDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-registry-test-'));
}

test('hostRegistryDir joins the caller-supplied dataDir with the fixed dirname', () => {
  assert.equal(hostRegistryDir('/tmp/foo'), path.join('/tmp/foo', 'session-hosts'));
});

test('writeHostRecord + listHostRecords round-trip a record atomically', async () => {
  const dataDir = tmpDataDir();
  try {
    await ensureHostRegistryDir(dataDir);
    const record = await writeHostRecord(dataDir, {
      hostId: 'pool-1234',
      kind: 'pool',
      pid: 1234,
      socketPath: '/tmp/whatever.sock',
      sessionIds: ['a', 'b'],
      serverBootId: 'boot-1',
      startedAt: 1000,
      updatedAt: 1000,
    });
    assert.equal(record.hostId, 'pool-1234');
    const dir = hostRegistryDir(dataDir);
    const files = await fs.promises.readdir(dir);
    assert.deepEqual(files, ['pool-1234.json']);
    // no leftover .tmp files -- atomic write renamed, not left dangling
    assert.ok(!files.some((f) => f.endsWith('.tmp')));

    const records = await listHostRecords(dataDir);
    assert.equal(records.length, 1);
    assert.equal(records[0].hostId, 'pool-1234');
    assert.deepEqual(records[0].sessionIds, ['a', 'b']);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

test('listHostRecords unlinks and skips an unparseable registry file', async () => {
  const dataDir = tmpDataDir();
  try {
    const dir = await ensureHostRegistryDir(dataDir);
    const badFile = path.join(dir, 'garbage.json');
    await fs.promises.writeFile(badFile, 'not json{{{');
    await writeHostRecord(dataDir, { hostId: 'good-1', kind: 'dedicated', pid: 1, socketPath: '', sessionIds: [] });

    const records = await listHostRecords(dataDir);
    assert.deepEqual(records.map((r) => r.hostId), ['good-1']);
    await assert.rejects(fs.promises.stat(badFile), /ENOENT/);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

test('listHostRecords returns [] when the registry dir does not exist yet', async () => {
  const dataDir = tmpDataDir();
  try {
    const records = await listHostRecords(dataDir);
    assert.deepEqual(records, []);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

test('removeHostRecord deletes the record file and is idempotent', async () => {
  const dataDir = tmpDataDir();
  try {
    await writeHostRecord(dataDir, { hostId: 'gone-1', kind: 'dedicated', pid: 1, socketPath: '', sessionIds: [] });
    assert.equal((await listHostRecords(dataDir)).length, 1);
    const removed = await removeHostRecord(dataDir, 'gone-1');
    assert.equal(removed, true);
    assert.deepEqual(await listHostRecords(dataDir), []);
    const removedAgain = await removeHostRecord(dataDir, 'gone-1');
    assert.equal(removedAgain, false);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

test('probeHostAlive resolves false for a dead pid without dialing anything', async () => {
  // A pid this large is essentially guaranteed not to exist on any real system.
  const deadRecord = { pid: 999999, socketPath: '/tmp/nonexistent-ctm-probe.sock' };
  const alive = await probeHostAlive(deadRecord, {
    connect: () => { throw new Error('must not dial a dead pid'); },
  });
  assert.equal(alive, false);
});

test('probeHostAlive resolves false on dial timeout via an injected connect', async () => {
  const record = { pid: process.pid, socketPath: '/tmp/whatever.sock' };
  const fakeConn = new (require('node:events').EventEmitter)();
  fakeConn.write = () => {};
  fakeConn.destroy = () => {};
  const alive = await probeHostAlive(record, {
    dialTimeoutMs: 30, /* timing-keep: one-sided; the injected connect returns an emitter that never emits connect/error/close, so only this deadline can settle the probe */
    connect: () => fakeConn, // never emits 'connect' -- times out
  });
  assert.equal(alive, false);
});

test('probeHostAlive resolves true on a real hello/state round trip over a tmp socket', async () => {
  const dataDir = tmpDataDir();
  const socketPath = path.join(dataDir, 'probe-test.sock');
  await ensureHostRegistryDir(dataDir);
  const server = net.createServer((conn) => {
    const decoder = createFrameDecoder({
      onFrame: (msg) => {
        if (msg.type === 'hello') conn.write(encodeFrame({ type: 'state', protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION, closureHash: require('../lib/host-closure-hash').hashClosureFiles([]), closureFiles: [], sessions: [] }));
      },
      onError: () => conn.destroy(),
    });
    conn.on('data', (chunk) => decoder.push(chunk));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    // No dial timer at all -- the probe ends on the socket's own connect/frame,
    // so this verdict cannot depend on how fast the host is.
    const alive = await probeHostAlive({ pid: process.pid, socketPath }, { dialTimeoutMs: 0 });
    assert.equal(alive, true);
  } finally {
    server.close();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

// A state reply missing/mismatching
// protocolVersion must be treated as stale/dead, not alive -- the upgrade-skew guard.
test('probeHostAlive resolves false when the state reply has no/mismatching protocolVersion', async () => {
  const dataDir = tmpDataDir();
  const socketPath = path.join(dataDir, 'probe-protover-test.sock');
  await ensureHostRegistryDir(dataDir);
  const server = net.createServer((conn) => {
    const decoder = createFrameDecoder({
      onFrame: (msg) => {
        // Deliberately omit protocolVersion -- simulates an older (or otherwise
        // incompatible-build) host that never learned to send it.
        if (msg.type === 'hello') conn.write(encodeFrame({ type: 'state', sessions: [] }));
      },
      onError: () => conn.destroy(),
    });
    conn.on('data', (chunk) => decoder.push(chunk));
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  try {
    // No dial timer -- the mismatch verdict comes from the state frame itself
    // (a timeout here would resolve false for the wrong reason).
    const alive = await probeHostAlive({ pid: process.pid, socketPath }, { dialTimeoutMs: 0 });
    assert.equal(alive, false);
  } finally {
    server.close();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

test('probeHostAlive resolves false when the pid is alive but no socket is listening', async () => {
  const dataDir = tmpDataDir();
  const socketPath = path.join(dataDir, 'no-listener.sock');
  try {
    // No dial timer -- the refusal must arrive as the socket's own error event,
    // never as a dial timeout that would make this case pass for the wrong reason.
    const alive = await probeHostAlive({ pid: process.pid, socketPath }, { dialTimeoutMs: 0 });
    assert.equal(alive, false);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

// The crash cap: recordHostCrash/readHostCrashes round-trip.
test('readHostCrashes returns [] before any crash is recorded', async () => {
  const dataDir = tmpDataDir();
  try {
    assert.deepEqual(await readHostCrashes(dataDir), []);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

test('recordHostCrash appends atomically and readHostCrashes round-trips', async () => {
  const dataDir = tmpDataDir();
  try {
    await recordHostCrash(dataDir, 1000);
    await recordHostCrash(dataDir, 2000);
    const deaths = await readHostCrashes(dataDir);
    assert.deepEqual(deaths, [1000, 2000]);
    assert.ok(fs.existsSync(crashLogFile(dataDir)));
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

test('recordHostCrash prunes entries outside the crash-cap window on write', async () => {
  const dataDir = tmpDataDir();
  try {
    const now = 1_000_000_000;
    await recordHostCrash(dataDir, now - CRASH_CAP_WINDOW_MS - 1);
    await recordHostCrash(dataDir, now);
    const deaths = await readHostCrashes(dataDir);
    assert.deepEqual(deaths, [now]);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

test('readHostCrashes tolerates a malformed crash-log file', async () => {
  const dataDir = tmpDataDir();
  try {
    await ensureHostRegistryDir(dataDir);
    await fs.promises.writeFile(crashLogFile(dataDir), 'not json');
    assert.deepEqual(await readHostCrashes(dataDir), []);
  } finally {
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});
