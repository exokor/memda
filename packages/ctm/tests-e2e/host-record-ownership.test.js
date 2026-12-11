'use strict';

// A sandboxed CTM booted on a MIGRATED COPY of the real data dir, so its registry
// (`<dataDir>/session-hosts/*.json`) held the primary instance's host records; its boot reconcile
// could not dial those sockets (sandbox egress guard) and, because the pids were alive, ran
// `_shutdownOrphanHost` and SIGTERMed 9 LIVE hosts of the other instance (57-pid-command.js:142).
//
// These tests drive the REAL server/parts/57-pid-command.js in a vm with a fake `S` (the same
// shape tests/restore-loop-*.test.js build for server.js), the REAL ownership predicate, the REAL
// `ps`-based start-time read and REAL child processes -- so "the sibling's host survived" is a
// fact about a live pid, never a mock's return value.
//
// Waiting is a work counter, not a clock: each fake host writes a beat every 250 ms, so waiting
// for 12 beats observes ~3 s of REAL host lifetime (tools/wait-for.js waitFor, no sleeps).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFile, spawn } = require('node:child_process');
const { waitFor } = require('../../../tools/wait-for');
const hostRegistry = require('../lib/host-registry');
const { waitForProcessExit } = require('../lib/process-exit-wait');
const { SessionHostManager } = require('../lib/session-host-manager');

const PART_FILE = path.join(__dirname, '..', 'server', 'parts', '57-pid-command.js');
const HOST_ID = 'pool-75909';
// A stand-in for workers/session-host-pool-process.js: `_pidCommandLooksLikeSessionHost` matches
// on the ps COMMAND LINE, so the extra argv token is the whole trick (and the reason the command
// line can never prove ownership -- every CTM instance's hosts look like this).
const HOST_ARGV_TOKEN = 'session-host-pool-process.js';
const HOST_SCRIPT = "process.stdout.write('beat\\n'); setInterval(() => process.stdout.write('beat\\n'), 250);";
const BEATS_FOR_THREE_SECONDS = 12;

const children = [];
const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-ownership-'));
  tempDirs.push(dir);
  return dir;
}

function startFakeHost() {
  const child = spawn(process.execPath, ['-e', HOST_SCRIPT, HOST_ARGV_TOKEN], { stdio: ['ignore', 'pipe', 'ignore'] });
  const host = { child, beats: 0, exited: false, stdout: '' };
  child.stdout.on('data', (chunk) => {
    host.stdout += String(chunk);
    host.beats += String(chunk).split('\n').filter(Boolean).length;
  });
  child.on('exit', () => { host.exited = true; });
  children.push(child);
  return host;
}

function writeSocket(dir, name = `${HOST_ID}.sock`) {
  const file = path.join(dir, 'session-hosts', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
  return file;
}

// The fake server state (S) the part file reads. Everything the ownership/kill path touches is
// real: isProcessAlive, waitForProcessExit, the registry readers/writers, ps via execFileCb.
function makeState({ dial }) {
  return {
    execFileCb: (file, args, options, cb) => execFile(file, args, options, cb),
    waitForProcessExit,
    _isProcessAlive: hostRegistry.isProcessAlive,
    _ownerRecovery: { protectsHost: () => false },
    sessionHostManager: { expectHostExit() {}, ownsHostId: () => false, releasePreDialed() {}, dialHostState: dial },
    _serverBootId: 'this-boot',
    _readHostCrashes: async () => [],
    _isHostCrashCapTripped: () => false,
    _listHostRecords: (dir) => hostRegistry.listHostRecords(dir),
    _removeHostRecordFile: (dir, hostId) => hostRegistry.removeHostRecord(dir, hostId),
    _unlinkSocketIfWithinRegistry: (dir, socketPath) => hostRegistry.unlinkSocketIfWithinRegistry(dir, socketPath),
    _hostReconcileMembership: {
      indexAliveHosts() {},
      // the real membership rule, minus the index bookkeeping: the probe's ACTUAL running state.
      runningSessionIds: (state) => (state?.sessions || []).filter((s) => s.phase === 'running').map((s) => s.sessionId),
    },
    _hostAdoptionRollup: { recordHostKilled() {}, markRestoreStarted() {}, recordCrashCapTripped() {} },
    _restartOutcomeTruth: { recordReconcileNonAdopt: () => 'probe:dial-timeout', recordCrashCapRows() {}, killHostsForCrashCap: async () => [] },
    errorSink: { report() {} },
  };
}

// Loads the real part file with `dataDir` as this instance's data dir, capturing its log lines.
function loadPidCommand({ dataDir, dial }) {
  const logs = [];
  const moduleObject = { exports: {} };
  const collect = (msg) => logs.push(String(msg));
  const context = vm.createContext({
    module: moduleObject,
    exports: moduleObject.exports,
    console: { log: collect, warn: collect, error: collect },
    // A vm context has the ECMAScript built-ins only; the part file's socket dial (`_shutdownOrphanHost`)
    // arms its own 300 ms abandonment timer and the reconcile loop uses Promise.all -- both are
    // real-realm globals here, since the harness is the thing standing in for server.js.
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    process,
    require: (id) => {
      if (id === '../state') return makeState({ dial });
      if (id === '../../lib/data-dir') return { getDataDir: () => dataDir };
      if (id === '../../lib/host-registry') return hostRegistry;
      if (id === '../../lib/host-control-protocol') return require('../lib/host-control-protocol');
      // The part file opens the boot-restore window at module load
      // (`bootRestore.markBootRestoreStarted()`) and closes it at the end of the restore loop. It is a
      // REAL dependency of the module under test, so hand it over as itself rather than the `{}`
      // fallback (which made the load throw `markBootRestoreStarted is not a function`).
      if (id === '../../lib/boot-restore-state') return require('../lib/boot-restore-state');
      if (id === 'node:net') return net;
      if (id === 'path') return path;
      if (id === 'os') return os;
      return {}; // the remaining parts are only reached by the restore loop, which no test here runs
    },
  });
  vm.runInContext(fs.readFileSync(PART_FILE, 'utf8'), context, { filename: PART_FILE });
  return { api: moduleObject.exports, logs };
}

// The refusal decision (and its log line) lives in lib/host-registry.js, which the vm `require`
// hands over as the REAL module -- so its console is the process console, not the part file's fake
// one. Collect those lines by swapping the global for the duration of one call.
async function captureLibLogs(fn) {
  const libLogs = [];
  const real = console.log;
  console.log = (...args) => libLogs.push(args.join(' '));
  try {
    return { value: await fn(), libLogs };
  } finally {
    console.log = real;
  }
}

test.after(() => {
  for (const child of children) {
    try { child.kill('SIGKILL'); } catch { /* expected: the child already exited */ } // host-kill: a fake host stand-in (node -e), no pre-exec spawn-helper to signal first
  }
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// The incident itself. A record naming ANOTHER data dir (the migrated registry) whose pid
// is a live host: refused, nothing sent, host alive, refusal logged.
test('a record owned by another data dir is refused and its live host is never signalled', async () => {
  const dirA = makeTempDir();
  const dirB = makeTempDir();
  const host = startFakeHost();
  const record = {
    hostId: HOST_ID, kind: 'pool', pid: host.child.pid, sessionIds: ['s1'],
    socketPath: writeSocket(dirA), dataDir: fs.realpathSync(dirA),
  };
  await hostRegistry.writeHostRecord(dirB, record); // the canary's copied registry
  const { api } = loadPidCommand({ dataDir: dirB });

  const { value: outcome, libLogs } = await captureLibLogs(() => api._shutdownOrphanHost(record));

  assert.equal(outcome, 'foreign');
  assert.equal(host.exited, false, 'the sibling instance\'s host must still be running');
  assert.ok(libLogs.some((line) => line.includes(`foreign host record ${HOST_ID}`)), `missing refusal line: ${libLogs.join(' | ')}`);
  assert.ok(libLogs.some((line) => line.includes(`socket=${record.socketPath}`)), 'the refusal must name the record it refused');
  // 12 beats ~= 3 s of real lifetime for the child ("still alive 3 s later").
  await waitFor(() => host.beats >= BEATS_FOR_THREE_SECONDS, { label: 'fake host keeps beating' });
  assert.equal(host.exited, false);
  assert.equal(hostRegistry.isProcessAlive(host.child.pid), true);
});

// The kill is KEPT for a host this instance owns -- an unreachable socket plus a
// matching start time still ends in SIGTERM (two live CLIs on one transcript stays the worse bug).
test('an owned record with a matching start time is still shut down (kill kept)', async () => {
  const dir = makeTempDir();
  const host = startFakeHost();
  const pidStartedAt = await hostRegistry.readProcessStartTime(host.child.pid);
  assert.ok(pidStartedAt, 'ps -o lstart= must resolve for a live child on this host');
  const record = {
    hostId: HOST_ID, kind: 'pool', pid: host.child.pid, sessionIds: [], pidStartedAt,
    socketPath: writeSocket(dir), dataDir: fs.realpathSync(dir),
  };
  const { api } = loadPidCommand({ dataDir: dir });

  assert.equal(await api._shutdownOrphanHost(record), true);
  await waitFor(() => host.exited, { label: 'owned host exits after SIGTERM' });
});

// The pid was reused since the record was written -- the command line still matches (same
// host script), the start time does not, so nothing is signalled.
test('an owned record whose pid start time changed is reported as reused, not signalled', async () => {
  const dir = makeTempDir();
  const host = startFakeHost();
  const record = {
    hostId: HOST_ID, kind: 'pool', pid: host.child.pid, sessionIds: [],
    socketPath: writeSocket(dir), dataDir: fs.realpathSync(dir),
    pidStartedAt: 'Thu Jan  1 00:00:00 1970',
  };
  const { api } = loadPidCommand({ dataDir: dir });

  const { value: outcome, libLogs } = await captureLibLogs(() => api._shutdownOrphanHost(record));
  assert.equal(outcome, 'pid-reused');
  assert.equal(host.exited, false);
  assert.ok(libLogs.some((line) => line.includes(`host ${HOST_ID} pid ${host.child.pid} was reused`)), `missing reuse line: ${libLogs.join(' | ')}`);
  await waitFor(() => host.beats >= BEATS_FOR_THREE_SECONDS, { label: 'reused pid target keeps beating' });
  assert.equal(host.exited, false);
});

// The predicate itself, including the legacy (no dataDir) rule the 9 incident records hit.
test('ownership is the record data dir plus socket confinement, legacy records included', () => {
  const dir = makeTempDir();
  const other = makeTempDir();
  const ownSocket = path.join(hostRegistry.hostRegistryDir(dir), 'a.sock');
  const legacyOwn = { hostId: HOST_ID, socketPath: ownSocket };
  const legacyForeign = { hostId: HOST_ID, socketPath: path.join(hostRegistry.hostRegistryDir(other), 'a.sock') };
  const legacyFallback = { hostId: HOST_ID, socketPath: path.join(hostRegistry.socketFallbackRoot(), 'abc.sock') };

  assert.equal(hostRegistry.isOwnedHostRecord({ ...legacyOwn, dataDir: dir }, dir), true, 'same data dir, socket inside its registry dir');
  assert.equal(hostRegistry.isOwnedHostRecord({ hostId: HOST_ID, socketPath: ownSocket, dataDir: other }, dir), false, 'a foreign dataDir is never owned, whatever the socket says');
  assert.equal(hostRegistry.isOwnedHostRecord({ hostId: HOST_ID, socketPath: legacyForeign.socketPath, dataDir: dir }, dir), false, 'an owned dataDir with a socket outside it (and outside the fallback root) is not owned');
  assert.equal(hostRegistry.isOwnedHostRecord({ hostId: HOST_ID, socketPath: path.join(hostRegistry.socketFallbackRoot(), 'abc.sock'), dataDir: dir }, dir), true, 'the one shared fallback root is legitimate for the owning instance');
  assert.equal(hostRegistry.isOwnedHostRecord(legacyOwn, dir), true, 'legacy record: socket inside this registry dir');
  assert.equal(hostRegistry.isOwnedHostRecord(legacyForeign, dir), false, 'legacy record: socket belongs to another instance');
  assert.equal(hostRegistry.isOwnedHostRecord(legacyFallback, dir), false, 'legacy record in the SHARED fallback root cannot be attributed');
  assert.equal(hostRegistry.isOwnedHostRecord(null, dir), false, 'never throws on a missing record');
  assert.equal(hostRegistry.isOwnedHostRecord({ hostId: HOST_ID, socketPath: ownSocket, dataDir: path.join(dir, 'nope', 'nope') }, dir), false, 'an unresolvable dataDir is not proof');
});

// The OpenHands #5581 "two live servers" replay -- the exact incident shape, through the
// real boot-reconcile loop (the failed-probe / orphan-sweep region) rather than through
// _shutdownOrphanHost alone. Ownership is checked at the TOP of the loop, so the copied record is
// dropped before it is ever dialed.
test('boot reconcile over a copied record leaves the sibling\'s host alive and drops the record', async () => {
  const dirA = makeTempDir();
  const dirB = makeTempDir();
  const host = startFakeHost();
  const socketA = writeSocket(dirA);
  const record = {
    hostId: HOST_ID, kind: 'pool', pid: host.child.pid, socketPath: socketA, sessionIds: ['s1'],
    dataDir: fs.realpathSync(dirA), serverBootId: 'previous-boot', // a foreign boot id, exactly like the incident
  };
  await hostRegistry.writeHostRecord(dirB, record);
  const dialed = [];
  const { api, logs } = loadPidCommand({ dataDir: dirB, dial: async (r) => { dialed.push(r.hostId); return { ok: false, reason: 'dial-timeout' }; } });

  await api._reconcileSurvivingHostsForRestore([]);

  assert.equal(host.exited, false, 'B must not cost A its live host');
  assert.equal(fs.existsSync(path.join(dirB, 'session-hosts', `${HOST_ID}.json`)), false, 'the record file in B is still removed');
  assert.equal(fs.existsSync(socketA), true, 'A\'s socket is outside B\'s registry dir and must not be unlinked');
  assert.deepEqual(dialed, [], 'a record we cannot prove is ours must not even be dialed');
  assert.ok(logs.some((line) => line.includes(`foreign host record ${HOST_ID}`) && line.includes('not ours; not dialing, not adopting, removing record')), `missing refusal line: ${logs.join(' | ')}`);
  assert.ok(!logs.some((line) => line.includes('shutting it down')), `no pre-kill line may describe a refusal: ${logs.join(' | ')}`);
  await waitFor(() => host.beats >= BEATS_FOR_THREE_SECONDS, { label: 'sibling host keeps beating after B\'s reconcile' });
  assert.equal(host.exited, false);
});

// Ownership is an ADOPTION gate too, not only a kill gate. Had the sandbox not blocked the
// dial, a copied record whose pid is alive and whose state carries matching session ids would have
// been adopted by the canary -- with no kill path involved at all. The owned record in the same run
// is the control that proves the gate is "ownership", not a blanket refusal to adopt.
test('a foreign record is never dialed or adopted, while an owned one in the same run is', async () => {
  const dirA = makeTempDir();
  const dirB = makeTempDir();
  const foreignHost = startFakeHost();
  const ownedHost = startFakeHost();
  const foreignRecord = {
    hostId: HOST_ID, kind: 'pool', pid: foreignHost.child.pid, sessionIds: ['s1'],
    socketPath: writeSocket(dirA), dataDir: fs.realpathSync(dirA), serverBootId: 'previous-boot',
  };
  const ownedRecord = {
    hostId: 'pool-owned', kind: 'pool', pid: ownedHost.child.pid, sessionIds: ['s1'],
    socketPath: writeSocket(dirB, 'pool-owned.sock'), dataDir: fs.realpathSync(dirB), serverBootId: 'previous-boot',
  };
  await hostRegistry.writeHostRecord(dirB, foreignRecord);
  await hostRegistry.writeHostRecord(dirB, ownedRecord);
  const dialed = [];
  const { api, logs } = loadPidCommand({
    dataDir: dirB,
    dial: async (r) => {
      dialed.push(r.hostId);
      return { ok: true, decision: { reason: 'ok' }, state: { sessions: [{ sessionId: 's1', pid: r.pid, phase: 'running' }] } };
    },
  });

  const { hostRecordsById } = await api._reconcileSurvivingHostsForRestore([{ session_id: 's1' }]);

  assert.deepEqual(dialed, ['pool-owned'], 'only a record we can prove is ours may be dialed');
  assert.equal(hostRecordsById.has(HOST_ID), false, 'a foreign host must never be adopted');
  assert.equal(hostRecordsById.has('pool-owned'), true, 'the owned record IS adopted -- the gate is ownership, not "never adopt"');
  assert.equal(fs.existsSync(path.join(dirB, 'session-hosts', `${HOST_ID}.json`)), false, 'the foreign record file is removed');
  assert.ok(logs.some((line) => line.includes(`foreign host record ${HOST_ID}`) && line.includes('not ours; not dialing, not adopting, removing record')), `missing adoption-gate line: ${logs.join(' | ')}`);
  assert.equal(foreignHost.exited, false, 'the other instance\'s host keeps running');
});

// An OWNED record whose pid was reused still reaches the loop's failed-probe branch, and that
// branch must not describe the refusal as a shutdown -- the log line has to tell the truth. The
// record is still removed (it is ours) and the live process is untouched.
test('the reconcile refusal branch reports a reused pid without claiming a shutdown', async () => {
  const dir = makeTempDir();
  const host = startFakeHost();
  const record = {
    hostId: HOST_ID, kind: 'pool', pid: host.child.pid, sessionIds: ['s1'],
    socketPath: writeSocket(dir), dataDir: fs.realpathSync(dir), serverBootId: 'previous-boot',
    pidStartedAt: 'Thu Jan  1 00:00:00 1970',
  };
  await hostRegistry.writeHostRecord(dir, record);
  const { api, logs } = loadPidCommand({ dataDir: dir, dial: async () => ({ ok: false, reason: 'dial-timeout' }) });

  const { libLogs } = await captureLibLogs(() => api._reconcileSurvivingHostsForRestore([]));

  assert.equal(host.exited, false, 'a reused pid must never be signalled');
  assert.equal(fs.existsSync(path.join(dir, 'session-hosts', `${HOST_ID}.json`)), false, 'our own record file is still removed');
  assert.ok(libLogs.some((line) => line.includes(`host ${HOST_ID} pid ${host.child.pid} was reused`)), `missing reuse line: ${libLogs.join(' | ')}`);
  // A later change put the carried session ids in this line (`... not signalling; carried
  // sessions=none; removing registry record`); the substring predates that change. The probe failed, so
  // nothing matched and the carried list is `none`.
  assert.ok(logs.some((line) => line.includes('pid-reused: not signalling; carried sessions=none; removing registry record')), `missing truthful loop line: ${logs.join(' | ')}`);
  assert.ok(!logs.some((line) => line.includes('shutting it down')), `no line may describe a refusal as a shutdown: ${logs.join(' | ')}`);
});

// The shared refusal helper's contract -- '' only when the record is proven ours (and, with
// `checkStart`, still names the live pid incarnation); otherwise the reason. Its log lines are
// asserted through the loop tests above.
test('refuseUnprovenHostSignal returns "" for a proven record and the reason otherwise', async () => {
  const dir = makeTempDir();
  const other = makeTempDir();
  const host = startFakeHost();
  const pidStartedAt = await hostRegistry.readProcessStartTime(host.child.pid);
  const owned = { hostId: HOST_ID, pid: host.child.pid, socketPath: writeSocket(dir), dataDir: fs.realpathSync(dir), pidStartedAt };

  assert.equal(await hostRegistry.refuseUnprovenHostSignal(owned, dir), '', 'a proven record is not refused');
  assert.equal(await hostRegistry.refuseUnprovenHostSignal(owned, dir, { checkStart: true }), '', 'a matching start time is not refused either');
  assert.equal(await hostRegistry.refuseUnprovenHostSignal({ ...owned, pidStartedAt: 'Thu Jan  1 00:00:00 1970' }, dir, { checkStart: true }), 'pid-reused');
  assert.equal(await hostRegistry.refuseUnprovenHostSignal({ ...owned, pidStartedAt: 'Thu Jan  1 00:00:00 1970' }, dir), '', 'checkStart=false never reads the start time');
  assert.equal(await hostRegistry.refuseUnprovenHostSignal({ ...owned, dataDir: other }, dir), 'foreign', 'a foreign dataDir is refused');
  assert.equal(await hostRegistry.refuseUnprovenHostSignal({ hostId: HOST_ID, socketPath: path.join(other, 'session-hosts', 'x.sock') }, dir), 'foreign', 'a legacy foreign record is refused');
});

// Every record the manager writes carries the two ownership fields, computed from the real
// pid -- so the next boot's isOwnedHostRecord() ownership check has something true to compare.
test('the manager write path stamps realpath dataDir and a non-empty pidStartedAt', async () => {
  const dir = makeTempDir();
  const host = startFakeHost();
  const manager = new SessionHostManager({ dataDir: dir });

  await manager._writeHostRecordAsync({
    hostId: HOST_ID, kind: 'pool', pid: host.child.pid, sessionIds: ['s1'], socketPath: writeSocket(dir),
  });

  const [record] = await hostRegistry.listHostRecords(dir);
  assert.equal(record.hostId, HOST_ID);
  assert.equal(record.dataDir, fs.realpathSync(dir));
  assert.ok(record.pidStartedAt && record.pidStartedAt.length > 0, 'a live pid must yield a start time');
  assert.equal(record.pidStartedAt, await hostRegistry.readProcessStartTime(host.child.pid));
  assert.equal(hostRegistry.isOwnedHostRecord(record, dir), true, 'a freshly written record proves ownership');
  // The write is fire-and-forget: it never throws into the caller, even when the registry write
  // itself fails (here: a data dir that cannot be created, under a regular file).
  const blocked = path.join(dir, 'not-a-dir', 'session-hosts');
  fs.writeFileSync(path.join(dir, 'not-a-dir'), '');
  await assert.doesNotReject(async () => { await new SessionHostManager({ dataDir: blocked })._writeHostRecordAsync({ hostId: 'pool-blocked', pid: host.child.pid }); });
});
