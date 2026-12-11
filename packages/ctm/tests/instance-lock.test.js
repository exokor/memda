'use strict';

// The instance lock.
// Every case runs against a temp data dir with the real net/fs — the lock IS a socket bind, so a fake
// net would prove nothing. No TCP port is bound: the lock is a Unix-domain socket only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const instanceLock = require('../lib/instance-lock');
const {
  createListenerRetryCoordinator,
  reportForeignPortHolder,
} = require('../lib/server-listeners');

function tmpDataDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-instance-lock-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// -- coordinator harness (local copy; the shared one lives in tests/server-listeners.test.js) ------

function makeFakeListener(id, host, port = 3456) {
  const server = new EventEmitter();
  server.listenCalls = [];
  server.listen = (p, h) => { server.listenCalls.push({ port: p, host: h }); return server; };
  return { id, host, port, server };
}

function makeFakeTimers() {
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeoutFn: (fn, delay) => { const id = nextId++; pending.set(id, { fn, delay }); return id; },
    clearTimeoutFn: (id) => { pending.delete(id); },
    pending,
    delays: () => Array.from(pending.values()).map(({ delay }) => delay),
  };
}

function makeRecordingLogger() {
  const messages = { log: [], warn: [], error: [] };
  return {
    log: (...a) => messages.log.push(a.join(' ')),
    warn: (...a) => messages.warn.push(a.join(' ')),
    error: (...a) => messages.error.push(a.join(' ')),
    messages,
  };
}

function errCode(code, message = 'mock') {
  return Object.assign(new Error(message), { code });
}

// A net double for the shapes a real socket cannot reproduce cheaply: an acquirer whose bind always
// answers EADDRINUSE (so it always reaches the probe), and a probe whose connect either goes silent
// (`connectError` unset — a live holder that accepts but never answers) or fails with `connectError`.
// (`makeSilentHolderNet` is this with no connectError.)
function makeNetDouble({ connectError = null } = {}) {
  const servers = [];
  return {
    servers,
    createServer() {
      const handlers = new Map();
      const server = {
        once(event, fn) { handlers.set(event, [...(handlers.get(event) || []), fn]); return server; },
        removeListener(event, fn) { handlers.set(event, (handlers.get(event) || []).filter((h) => h !== fn)); return server; },
        listen() {
          queueMicrotask(() => { for (const h of handlers.get('error') || []) h(errCode('EADDRINUSE')); });
          return server;
        },
        close() {},
      };
      servers.push(server);
      return server;
    },
    connect() {
      const socket = new EventEmitter();
      socket.destroy = () => {};
      if (connectError) queueMicrotask(() => socket.emit('error', errCode(connectError)));
      return socket;
    },
  };
}

function makeSilentHolderNet() {
  return makeNetDouble();
}

// The fs double that records unlink attempts and (optionally) blows up if a live lock is unlinked.
function makeRecordingFs({ explodeOnUnlink = false } = {}) {
  const unlinked = [];
  return {
    unlinked,
    promises: {
      mkdir: async () => {},
      unlink: async (p) => {
        if (explodeOnUnlink) throw new Error('a live holder must never be unlinked');
        unlinked.push(p);
      },
    },
  };
}

test('acquireInstanceLock binds <dataDir>/ctm-instance.sock and release unlinks it', async (t) => {
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  assert.equal(lock.ok, true);
  assert.equal(lock.path, path.join(dataDir, instanceLock.INSTANCE_LOCK_NAME));
  assert.equal(fs.existsSync(lock.path), true);
  assert.equal(typeof lock.release, 'function');
  await lock.release();
  assert.equal(fs.existsSync(lock.path), false, 'release unlinks the socket file');
  assert.equal(fs.existsSync(instanceLock.instanceLockOwnerPath(lock.path)), false, 'release also removes the holder sidecar');
});

test('a second acquirer on the same dataDir gets instance_locked with the holder pid', async (t) => {
  const dataDir = tmpDataDir(t);
  const first = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(() => first.release());
  const second = await instanceLock.acquireInstanceLock({ dataDir });
  assert.equal(second.ok, false);
  assert.equal(second.code, 'instance_locked');
  assert.equal(second.path, first.path);
  assert.equal(second.holderPid, process.pid, 'the holder answers its own pid on the one line');
  assert.doesNotMatch(instanceLock.formatInstanceLockedLine(second), /unknown/);
});

test('the holder answers one JSON line and closes; the line carries pid/build/startedAt', async (t) => {
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir, holder: { build: 'test-build-abc' } });
  t.after(() => lock.release());
  const line = await new Promise((resolve, reject) => {
    const socket = net.connect(lock.path);
    let buffer = '';
    socket.on('data', (chunk) => { buffer += chunk; });
    socket.on('end', () => resolve(buffer));
    socket.on('error', reject);
  });
  const parsed = JSON.parse(line.trim());
  assert.equal(parsed.pid, process.pid);
  assert.equal(parsed.build, 'test-build-abc');
  assert.equal(typeof parsed.startedAt, 'string');
});

test('a proved-stale lock path (nothing holds it as a socket) is reclaimed on the next acquire', async (t) => {
  const dataDir = tmpDataDir(t);
  const lockPath = path.join(dataDir, instanceLock.INSTANCE_LOCK_NAME);
  // A plain file at the lock path: bind() answers EADDRINUSE (the file exists), and connect() answers
  // ENOTSOCK — proof no process holds this path as a socket, so it is reclaimed. (The real SIGKILLed
  // holder — a genuine socket file, connect → ECONNREFUSED — is covered end-to-end in
  // tests-integration/instance-lock-boot.test.js.)
  fs.writeFileSync(lockPath, '');
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  assert.equal(lock.ok, true, 'the stale path is unlinked and the bind retried');
  assert.equal(fs.existsSync(lock.path), true);
  await lock.release();
});

// NOTE: "a live holder that answers a non-JSON line is never reclaimed" needs a real
// `server.listen(lockPath)`, which the tier classifier reads as binds-real-port-listen → it lives in
// tests-integration/instance-lock-boot.test.js.

test('a live holder that ACCEPTS but never answers is locked, never reclaimed (the probe is bounded)', async () => {
  const netDouble = makeSilentHolderNet();
  // The failure path of the reclaim branch: a live holder must never reach unlink(). explodeOnUnlink
  // makes a wrong reclaim surface as a thrown error instead of a silent steal (a probe found that bug).
  const fsDouble = makeRecordingFs({ explodeOnUnlink: true });
  const result = await instanceLock.acquireInstanceLock({ dataDir: '/data', net: netDouble, fs: fsDouble });
  assert.equal(result.ok, false, 'a silent but listening holder is a live holder');
  assert.equal(result.code, 'instance_locked');
  assert.equal(result.holderPid, undefined, 'a holder that never answers is live but unnamed');
  assert.equal(netDouble.servers.length, 1, 'bind is attempted exactly once: no unlink + retry for a live holder');
  assert.deepEqual(fsDouble.unlinked, [], 'a live holder is never unlinked');
});

test('an UNDECIDED probe error (EACCES) is treated as locked, never reclaimed', async () => {
  // The tri-state's third arm: an error that neither answers nor proves staleness must not unlink.
  const netDouble = makeNetDouble({ connectError: 'EACCES' });
  const fsDouble = makeRecordingFs();
  const result = await instanceLock.acquireInstanceLock({ dataDir: '/data', net: netDouble, fs: fsDouble });
  assert.equal(result.ok, false, 'an undecided probe is a lock, not a reclaim');
  assert.equal(result.code, 'instance_locked');
  assert.deepEqual(fsDouble.unlinked, [], 'an undecided probe never unlinks the lock path');
  assert.equal(netDouble.servers.length, 1, 'no unlink + rebind for an undecided probe');
});

test('instanceLockPath falls back to a short hashed tmpdir path over the sun_path ceiling', () => {
  const shortDir = '/tmp/ctm';
  assert.equal(instanceLock.instanceLockPath(shortDir), path.join(shortDir, instanceLock.INSTANCE_LOCK_NAME));
  const longDir = `/tmp/${'x'.repeat(200)}/data`;
  const fallback = instanceLock.instanceLockPath(longDir, { tmpdir: '/tmp' });
  assert.ok(Buffer.byteLength(fallback) <= instanceLock.MAX_SOCKET_PATH_BYTES, `fallback stays bindable: ${fallback}`);
  assert.match(path.basename(fallback), /^ctm-instance-[0-9a-f]{16}\.sock$/);
  // Deterministic: the same data dir always maps to the same path (the lock depends on it).
  assert.equal(fallback, instanceLock.instanceLockPath(longDir, { tmpdir: '/tmp' }));
});

test('instanceLockPath shrinks the digest so a long TMPDIR still fits under the ceiling', () => {
  const longDir = `/${'x'.repeat(200)}/data`;
  // 81-byte tmpdir: only the shortest digest (4 hex) keeps the fallback at/under 104 bytes.
  const longTmp = `/${'t'.repeat(80)}`;
  const fallback = instanceLock.instanceLockPath(longDir, { tmpdir: longTmp });
  assert.ok(
    Buffer.byteLength(fallback) <= instanceLock.MAX_SOCKET_PATH_BYTES,
    `a long TMPDIR still yields a bindable path: ${fallback} (${Buffer.byteLength(fallback)}B)`,
  );
  assert.match(path.basename(fallback), /^ctm-instance-[0-9a-f]{4}\.sock$/);
});

test('instanceLockPath throws a named error when even the shortest digest cannot fit', () => {
  const longDir = `/${'x'.repeat(200)}/data`;
  const hopelessTmp = `/${'t'.repeat(120)}`;
  assert.throws(
    () => instanceLock.instanceLockPath(longDir, { tmpdir: hopelessTmp }),
    /no Unix-socket path fits 104 bytes/,
  );
});

test('the fallback path is actually bindable for a too-long data dir', async (t) => {
  const root = tmpDataDir(t);
  const deep = path.join(root, 'a'.repeat(80), 'b'.repeat(80));
  fs.mkdirSync(deep, { recursive: true });
  const lock = await instanceLock.acquireInstanceLock({ dataDir: deep, tmpdir: root });
  assert.equal(lock.ok, true);
  assert.ok(Buffer.byteLength(lock.path) <= instanceLock.MAX_SOCKET_PATH_BYTES);
  await lock.release();
});

test('exitOnInstanceLocked logs the holder line and exits 75', () => {
  const lines = [];
  const exits = [];
  instanceLock.exitOnInstanceLocked(
    { code: 'instance_locked', path: '/data/ctm-instance.sock', holderPid: 4321 },
    { log: { error: (line) => lines.push(line) }, exit: (code) => exits.push(code) },
  );
  assert.equal(lines.length, 1);
  assert.equal(lines[0], '[instance-lock] another CTM holds /data/ctm-instance.sock (pid 4321)');
  assert.deepEqual(exits, [instanceLock.INSTANCE_LOCK_EXIT]);
  assert.equal(instanceLock.INSTANCE_LOCK_EXIT, 75);
});

test('armInstanceLock arms once and armedInstanceLock returns the memoized promise', async () => {
  instanceLock._resetArmedInstanceLock();
  assert.equal(instanceLock.armedInstanceLock(), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-instance-arm-'));
  const a = instanceLock.armInstanceLock({ dataDir: dir });
  const b = instanceLock.armInstanceLock({ dataDir: dir });
  assert.equal(a, b, 'one arm per process');
  assert.equal(instanceLock.armedInstanceLock(), a);
  const result = await a;
  await result.release();
  instanceLock._resetArmedInstanceLock();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('armInstanceLock with enabled:false arms nothing (flag off restores the old bind path)', () => {
  instanceLock._resetArmedInstanceLock();
  assert.equal(instanceLock.armInstanceLock({ enabled: false, dataDir: '/nope' }), null);
  assert.equal(instanceLock.armedInstanceLock(), null);
});

// -- The SYNCHRONOUS holder sidecar ---------------------------------------------------
// init/04.js must refuse a LIVE holder BEFORE `S.dbModule.initDb()`. The async socket bind cannot do
// that — its refusal settles after the synchronous require chain has already opened the DB — so the
// bind publishes `<sock>.owner` and the boot reads it synchronously. The sidecar is a cache, never the
// authority: every doubtful record (missing, corrupt, dead or reused pid, replaced socket, an earlier
// boot) must read as "not held", or a stale file would wedge a boot.

const procInfo = require('@memda/shared/platform/proc-info');

function sidecarPathOf(lockPath) {
  return instanceLock.instanceLockOwnerPath(lockPath);
}

// The bound socket's identity, so a crafted record looks like a real holder except for the one field
// under test.
function socketIdentity(lockPath) {
  const stat = fs.statSync(lockPath);
  return { dev: stat.dev, ino: stat.ino, isSocket: stat.isSocket() };
}

function writeSidecar(lockPath, record) {
  fs.writeFileSync(sidecarPathOf(lockPath), `${JSON.stringify(record)}\n`);
}

// A record that WOULD be honoured, with `overrides` replacing the one field each stale case targets.
function holderRecord(lockPath, overrides = {}) {
  return {
    version: 1,
    pid: process.pid,
    pidStartToken: procInfo.readProcessStartTimeSync(process.pid),
    bootId: procInfo.readBootIdSync(),
    socket: socketIdentity(lockPath),
    build: '',
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

// A pid that is provably gone RIGHT NOW (`kill(pid, 0)` → ESRCH). Scanned rather than hard-coded, and
// self-verified, so the "dead holder" case can never accidentally name a live process.
function deadPid() {
  for (let pid = 999999; pid < 1000049; pid += 1) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return pid; }
  }
  return null;
}

test('sync: a LIVE holder is reported locked with its pid (before the DB is ever opened)', async (t) => {
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(() => lock.release());

  assert.equal(fs.existsSync(sidecarPathOf(lock.path)), true, 'the bind publishes <sock>.owner');
  const held = instanceLock.syncInstanceLockedHolder(dataDir);
  assert.equal(held.locked, true);
  assert.equal(held.holderPid, process.pid);
  assert.equal(held.path, lock.path);

  await lock.release();
  assert.equal(instanceLock.syncInstanceLockedHolder(dataDir).locked, false, 'after release the sidecar is gone');
});

test('sync: no sidecar at all is not locked (the ordinary first boot)', async (t) => {
  const dataDir = tmpDataDir(t);
  const held = instanceLock.syncInstanceLockedHolder(dataDir);
  assert.equal(held.locked, false);
  assert.equal(held.reason, 'no_sidecar');
});

test('sync: a DEAD holder pid is not locked (the SIGKILL shape: both files linger)', async (t) => {
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(() => lock.release());
  const pid = deadPid();
  assert.notEqual(pid, null, 'found a provably-dead pid to name');

  writeSidecar(lock.path, holderRecord(lock.path, { pid, pidStartToken: 'ticks:0' }));
  // The socket file survives a SIGKILL — that is why the death check, not the file, has to decide.
  assert.equal(fs.existsSync(lock.path), true, 'the socket file is still on disk');
  const held = instanceLock.syncInstanceLockedHolder(dataDir);
  assert.equal(held.locked, false);
  assert.equal(held.reason, 'holder_exit');
});

test('sync: a sidecar naming ANOTHER live process (pid reuse) is not locked', async (t) => {
  // Case 3: the sidecar's pid belongs to some other process now. This
  // test process is the holder; `process.ppid` is a DIFFERENT live process — exactly the shape a
  // reused pid has. Its start token cannot equal the recorded one, so the boot proceeds.
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(() => lock.release());

  const strangerPid = process.ppid;
  const realToken = procInfo.readProcessStartTimeSync(strangerPid);
  const wrongToken = realToken === 'ticks:0' ? 'ticks:1' : 'ticks:0';
  writeSidecar(lock.path, holderRecord(lock.path, { pid: strangerPid, pidStartToken: wrongToken }));
  assert.notEqual(procInfo.readProcessStartTimeSync(strangerPid), wrongToken, 'the stranger is genuinely a different process');

  const held = instanceLock.syncInstanceLockedHolder(dataDir);
  assert.equal(held.locked, false, 'an alive pid whose start token does not match is a reused pid');
  assert.equal(held.reason, 'pid_reused');
});

test('sync: a record from an EARLIER boot is not locked', async (t) => {
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(() => lock.release());
  if (procInfo.readBootIdSync() == null) { t.skip('this platform publishes no boot id'); return; }

  writeSidecar(lock.path, holderRecord(lock.path, { bootId: 'a-previous-boot' }));
  const held = instanceLock.syncInstanceLockedHolder(dataDir);
  assert.equal(held.locked, false);
  assert.equal(held.reason, 'stale_boot');
});

test('sync: a MISSING socket is not locked', async (t) => {
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(() => lock.release());

  // The record still names THIS live process with its real token — only the socket file is gone.
  fs.unlinkSync(lock.path);
  const held = instanceLock.syncInstanceLockedHolder(dataDir);
  assert.equal(held.locked, false);
  assert.equal(held.reason, 'no_socket');
});

test('sync: a socket that is not the recorded one is not locked', async (t) => {
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(() => lock.release());

  writeSidecar(lock.path, holderRecord(lock.path, { socket: { ...socketIdentity(lock.path), ino: Number.MAX_SAFE_INTEGER } }));
  const held = instanceLock.syncInstanceLockedHolder(dataDir);
  assert.equal(held.locked, false);
  assert.equal(held.reason, 'socket_replaced');
});

test('sync: a CORRUPT sidecar is not locked', async (t) => {
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(() => lock.release());

  fs.writeFileSync(sidecarPathOf(lock.path), '{ not json at all\n');
  const held = instanceLock.syncInstanceLockedHolder(dataDir);
  assert.equal(held.locked, false);
  assert.equal(held.reason, 'unreadable_sidecar');
});

test('sync: a record with no usable pid is not locked', async (t) => {
  const dataDir = tmpDataDir(t);
  const lock = await instanceLock.acquireInstanceLock({ dataDir });
  t.after(() => lock.release());

  writeSidecar(lock.path, holderRecord(lock.path, { pid: 'not-a-pid' }));
  const held = instanceLock.syncInstanceLockedHolder(dataDir);
  assert.equal(held.locked, false);
  assert.equal(held.reason, 'bad_record');
});

test('sync: a sidecar that cannot be written never costs the lock (the async arm stays the authority)', async (t) => {
  const dataDir = tmpDataDir(t);
  // The failure path of writeHolderSidecar: a read-only data dir makes the sidecar unwritable. The
  // bind must still succeed, and the sync check must simply read "no sidecar".
  const explodingFs = {
    statSync: () => { throw errCode('EACCES', 'read-only data dir'); },
    promises: { writeFile: async () => { throw errCode('EACCES', 'read-only data dir'); }, unlink: async () => {} },
  };
  const lock = await instanceLock.acquireInstanceLock({ dataDir, sidecarFs: explodingFs });
  t.after(() => lock.release());
  assert.equal(lock.ok, true, 'the socket bind is the lock; an unwritable sidecar is only a lost fast path');
  assert.equal(fs.existsSync(lock.path), true);
  assert.equal(fs.existsSync(sidecarPathOf(lock.path)), false, 'no sidecar was written');
  assert.equal(instanceLock.syncInstanceLockedHolder(dataDir).locked, false);
});

// -- Planned restart: the outgoing holder must stop vouching FIRST ---------------------
// The exit-42 teardown (server/parts/12-golive-preflight.js#_exitForLaunchdRestart) must release the
// instance lock before anything slow. Otherwise a supervisor that respawns while this process is
// still tearing down hands the new CTM a sidecar naming a STILL-LIVE pid, and the new CTM exits 75
// (a boot flap on every planned restart). These two cases pin the release order and the effect.

test('restart: release drops the sidecar BEFORE the socket, so a boot behind it is never refused', async (t) => {
  const dataDir = tmpDataDir(t);
  const order = [];
  // One recorder for both files: the sidecar unlink and the socket unlink both land in `order`.
  // `defineProperty` (not assignment) because `fs.promises` is an inherited getter-only accessor.
  const rec = Object.create(fs);
  Object.defineProperty(rec, 'promises', {
    value: { ...fs.promises, unlink: async (p) => { order.push(path.basename(p)); return fs.promises.unlink(p); } },
    enumerable: true,
  });
  const lock = await instanceLock.acquireInstanceLock({ dataDir, fs: rec, sidecarFs: rec });
  t.after(() => lock.release());

  order.length = 0;
  await lock.release();
  assert.deepEqual(
    order,
    [`${instanceLock.INSTANCE_LOCK_NAME}${instanceLock.INSTANCE_LOCK_OWNER_SUFFIX}`, instanceLock.INSTANCE_LOCK_NAME],
    'teardown order: the holder record goes first, then the bound socket',
  );
  assert.equal(fs.existsSync(lock.path), false, 'both files are gone afterwards');
});

test('restart: a holder that released FIRST is invisible to the boot behind it, though its pid is still alive', async (t) => {
  const dataDir = tmpDataDir(t);
  instanceLock._resetArmedInstanceLock();
  t.after(() => instanceLock._resetArmedInstanceLock());

  await instanceLock.armInstanceLock({ dataDir });
  assert.equal(instanceLock.syncInstanceLockedHolder(dataDir).locked, true, 'the armed holder is visible');

  // Teardown step 1 (the exit-42 path's first act): release while THIS process — the outgoing
  // holder — is still alive. The record is gone, so the boot behind it must not be refused.
  assert.equal(await instanceLock.releaseInstanceLock(), true, 'the held lock was released');
  assert.equal(instanceLock.syncInstanceLockedHolder(dataDir).locked, false, 'a released holder no longer vouches, live pid or not');
  assert.equal(await instanceLock.releaseInstanceLock(), false, 'release is idempotent');
});

// -- The coordinator's bind policy -----------------------------------------------------------

test('a primary EADDRINUSE with the lock HELD reports the foreign holder and exits 75 (no retry)', async () => {
  const primary = makeFakeListener('primary', '127.0.0.1', 4321);
  const loopback = makeFakeListener('loopback-http', '127.0.0.1', 4322);
  const timers = makeFakeTimers();
  const logger = makeRecordingLogger();
  const exits = [];
  const reports = [];
  const coord = createListenerRetryCoordinator({
    listeners: [primary, loopback],
    logger,
    onFatal: () => { throw new Error('onFatal must not fire while the lock is held'); },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    // The lock is already ours → an EADDRINUSE on the primary is a FOREIGN process.
    getInstanceLock: () => Promise.resolve({ ok: true, path: '/data/ctm-instance.sock', release: () => Promise.resolve() }),
    reportHolder: (args) => reports.push(args),
    exit: (code) => exits.push(code),
  });

  coord.start();
  // start() binds only after the lock promise resolves — let that microtask run.
  await new Promise((resolve) => setImmediate(resolve));

  primary.server.emit('error', errCode('EADDRINUSE'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(exits, [75], 'exits EX_TEMPFAIL');
  assert.equal(reports.length, 1, 'names the foreign holder exactly once');
  assert.equal(reports[0].port, 4321);
  assert.equal(timers.pending.size, 0, 'the foreign holder is never retried');
  // The LAN/second listener is only started on the primary 'listening' event, which never came.
  assert.equal(loopback.server.listenCalls.length, 1, 'the second listener is bound but never reported listening');
  assert.equal(coord.snapshot().find((e) => e.id === 'primary').state, 'failed');
});

test('regression: with NO lock armed a primary EADDRINUSE is the old fast retry, never an exit', async () => {
  const primary = makeFakeListener('primary', '192.0.2.158', 4321);
  const timers = makeFakeTimers();
  const logger = makeRecordingLogger();
  const exits = [];
  const coord = createListenerRetryCoordinator({
    listeners: [primary],
    logger,
    onFatal: () => {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    getInstanceLock: () => null,
    reportHolder: () => { throw new Error('no holder report without the lock'); },
    exit: (code) => exits.push(code),
  });

  coord.start();
  primary.server.emit('error', errCode('EADDRINUSE'));

  assert.deepEqual(exits, [], 'nothing exits');
  assert.equal(timers.delays().length, 1, 'a fast retry is scheduled exactly as before');
});

test('failure path: a rejected lock promise is reported and the boot still binds', async () => {
  const primary = makeFakeListener('primary', '127.0.0.1', 4321);
  const logger = makeRecordingLogger();
  const exits = [];
  const coord = createListenerRetryCoordinator({
    listeners: [primary],
    logger,
    onFatal: () => {},
    getInstanceLock: () => Promise.reject(new Error('socket dir not writable')),
    reportHolder: () => {},
    exit: (code) => exits.push(code),
  });

  coord.start();
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(exits, [], 'a lock failure never exits');
  assert.equal(primary.server.listenCalls.length, 1, 'the boot binds as before the lock existed');
  assert.ok(logger.messages.error.some((m) => m.includes('socket dir not writable')), 'the failure is reported');
});

test('reportForeignPortHolder names the port and returns a bounded blockedBy (lsof is best-effort)', async () => {
  const logger = makeRecordingLogger();
  const rows = [];
  // Port 1 is never a listener a test box owns; lsof returns nothing, exercising the no-holder branch.
  const blockedBy = await reportForeignPortHolder({ port: 1, logger, appendBootRow: (row) => rows.push(row) });

  assert.deepEqual(blockedBy, { port: 1, holderPid: undefined, holderCommand: undefined });
  assert.equal(rows.length, 1, 'exactly one boot row is written');
  assert.equal(rows[0].startedBecause.kind, 'unknown');
  assert.equal(rows[0].startedBecause.blockedBy.port, 1);
  assert.ok(logger.messages.error.some((m) => m.includes('primary port 1 is held by a foreign process')), 'logs the holder line');
});

test('reportForeignPortHolder survives a throwing logger and a throwing ledger writer', async () => {
  const blockedBy = await reportForeignPortHolder({
    port: 2,
    logger: { error: () => { throw new Error('logger down'); } },
    appendBootRow: () => { throw new Error('ledger down'); },
  });
  assert.equal(blockedBy.port, 2, 'a diagnostic failure never escapes the exit path');
});

test('the coordinator waits for an async reportHolder before it exits 75', async () => {
  const primary = makeFakeListener('primary', '127.0.0.1', 4321);
  const timers = makeFakeTimers();
  const exits = [];
  let releaseReport;
  const reportDone = new Promise((resolve) => { releaseReport = resolve; });
  const coord = createListenerRetryCoordinator({
    listeners: [primary],
    logger: makeRecordingLogger(),
    onFatal: () => {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    getInstanceLock: () => Promise.resolve({ ok: true, path: '/data/ctm-instance.sock', release: () => Promise.resolve() }),
    reportHolder: () => reportDone,
    exit: (code) => exits.push(code),
  });

  coord.start();
  await new Promise((resolve) => setImmediate(resolve));
  primary.server.emit('error', errCode('EADDRINUSE'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(exits, [], 'the exit waits for the holder diagnostic (lsof + boot row) to finish');
  releaseReport();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(exits, [75], 'once the report settles, the process exits EX_TEMPFAIL');
});

test('a reportHolder that rejects still exits 75 (the diagnostic never blocks the exit)', async () => {
  const primary = makeFakeListener('primary', '127.0.0.1', 4321);
  const timers = makeFakeTimers();
  const exits = [];
  const coord = createListenerRetryCoordinator({
    listeners: [primary],
    logger: makeRecordingLogger(),
    onFatal: () => {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    getInstanceLock: () => Promise.resolve({ ok: true, path: '/data/ctm-instance.sock', release: () => Promise.resolve() }),
    reportHolder: () => Promise.reject(new Error('lsof exploded')),
    exit: (code) => exits.push(code),
  });

  coord.start();
  await new Promise((resolve) => setImmediate(resolve));
  primary.server.emit('error', errCode('EADDRINUSE'));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(exits, [75], 'a rejected diagnostic still exits EX_TEMPFAIL');
});

