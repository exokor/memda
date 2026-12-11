'use strict';

// The control-endpoint sites part 1 left behind: the pool worker, the dedicated-host adapter, the
// adopt dial, and the handoff / recovery successor spawn.
//
// On win32 the control channel is a named pipe whose access boundary is the mutual HMAC handshake
// (packages/shared/platform/local-endpoint.js), not a Unix socket file protected by file modes; POSIX behaviour
// is unchanged. Every win32 branch here is reached from Linux by passing `{ platform: 'win32' }` to
// the caller, exactly as tests/windows-control-endpoint.test.js (part 1) does.
//
// Pipe-kind fixtures never name a `\\.\pipe\…` literal (the hermetic network guard refuses one) and
// never bind or dial a real address: the win32 branch under test is reached through an injected spawn /
// dial, so nothing here touches a socket. The one endpoint literal used as DATA (`/tmp/…`, a plain
// path) is only ever compared, never connected to.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { EventEmitter } = require('node:events');

const { HostedPtyAdapter } = require('../lib/session-host-adapters');
const { dialHostState } = require('../lib/host-adopt-dial');
const { spawnSuccessorHost } = require('../lib/host-handoff');
const { handoffHost, routeFrame } = require('../lib/host-handoff-orchestrator');
const { upgradeRecoveryHost } = require('../lib/recovery-host-upgrade');
const { writeHostRecord } = require('../lib/host-registry');
const { createFrameDecoder } = require('../lib/host-control-protocol');

const QUIET = { log() {}, warn() {}, error() {} };
const tempDirs = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// A pipe endpoint whose `address` is a plain temp-dir path (never a `\\.\pipe\…` literal): the code
// under test decides by `kind`, exactly as the platform seam's own part-1 test does.
function pipeEndpoint(name = 'pipe', tag = 'a') {
  return { kind: 'pipe', address: path.join(tempDir('memda-win-ho-'), name), id: tag.repeat(32), secretHex: tag.repeat(64) };
}

// A fake forked child: an EventEmitter with the surface lib/session-host-adapters.js touches, and a
// `send` spy that records every init/control frame the adapter writes.
function fakeChild(pid = 424242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.connected = true;
  child.sent = [];
  child.unref = () => {};
  child.kill = () => {};
  child.channel = { unref: () => {} };
  child.send = (msg, callback) => { child.sent.push(msg); if (typeof callback === 'function') callback(); return true; };
  return child;
}

function framesOfType(child, type) {
  return child.sent.filter((msg) => msg && msg.type === type);
}

after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// A dedicated host spawn: win32 exports no CTM_HOST_CONTROL_SOCKET and sends exactly one
// `host-endpoint` frame; unix sets the env var and sends no frame.
// ---------------------------------------------------------------------------------------------

function startDedicated({ platform, sessionId, dataDir = tempDir('memda-win-adapter-') }) {
  const forked = [];
  const manager = {
    dataDir,
    _bootSlug: () => 'bootslug',
    _serverBootId: 'bootslug',
    _writeHostRecordAsync() {},
    _learnOwnHostClosure() {},
    _unregister() {},
    _removeHostRecordAsync() {},
    _noteHostFrame() {},
    _emitHostError() {},
    _handleInputAckFrame() {},
    emit() {},
  };
  const adapter = new HostedPtyAdapter({
    sessionId,
    cmd: 'x',
    manager,
    logger: QUIET,
    platform,
    forkImpl: (modulePath, args, options) => { const child = fakeChild(); child.env = options.env; child.stdio = options.stdio; forked.push(child); return child; },
    // Never dial: this test is about the bootstrap env + init frame, and a pending promise keeps the
    // (already fake) child's dial path from touching a real address.
    dialImpl: () => new Promise(() => {}),
  });
  return { adapter, child: forked[0], forked };
}

test('a win32 dedicated host spawn exports no CTM_HOST_CONTROL_SOCKET and sends one host-endpoint frame', () => {
  const { adapter, child } = startDedicated({ platform: 'win32', sessionId: 'sess-win' });

  assert.equal('CTM_HOST_CONTROL_SOCKET' in child.env, false, 'a pipe secret must never reach the child environment');
  // The non-secret marker that tells this child to wait for the frame.
  assert.equal(child.env.CTM_HOST_CONTROL_ENDPOINT, 'ipc', 'the child is told to await its endpoint frame');
  const frames = framesOfType(child, 'host-endpoint');
  assert.equal(frames.length, 1, 'exactly one init frame carries the endpoint');
  assert.equal(frames[0].v, 1);
  assert.equal(frames[0].endpoint.kind, 'pipe');
  assert.equal(typeof frames[0].endpoint.secretHex, 'string');
  assert.equal(frames[0].endpoint.secretHex.length, 64);
  assert.equal(adapter._socketPath, '', 'a pipe has no filesystem path');
  assert.equal(adapter._endpoint.kind, 'pipe');
});

test('a unix dedicated host spawn sets CTM_HOST_CONTROL_SOCKET and sends no init frame', () => {
  const { adapter, child } = startDedicated({ platform: 'linux', sessionId: 'sess-unix' });

  assert.equal(typeof child.env.CTM_HOST_CONTROL_SOCKET, 'string');
  assert.match(child.env.CTM_HOST_CONTROL_SOCKET, /sess-unix-boot\.sock$/);
  assert.equal(framesOfType(child, 'host-endpoint').length, 0, 'a unix host bootstraps from the environment path');
  // Only the pipe path carries the marker; a unix spawn never waits for a frame.
  assert.equal('CTM_HOST_CONTROL_ENDPOINT' in child.env, false, 'a unix spawn cannot set the ipc marker');
  assert.notEqual(child.env.CTM_HOST_CONTROL_SOCKET, 'ipc');
  assert.equal(adapter._endpoint.kind, 'unix');
  assert.equal(adapter._endpoint.address, adapter._socketPath);
});

test('a spawn with no endpoint (no dataDir) sets neither variable and sends no init frame', () => {
  const { adapter, child, forked } = startDedicated({ platform: 'win32', sessionId: 'sess-none', dataDir: '' });

  assert.equal(forked.length, 1);
  assert.equal('CTM_HOST_CONTROL_SOCKET' in child.env, false);
  assert.equal('CTM_HOST_CONTROL_ENDPOINT' in child.env, false, 'no frame is promised, so nothing waits for one');
  assert.equal(framesOfType(child, 'host-endpoint').length, 0);
  assert.equal(adapter._endpoint, null);
});

// ---------------------------------------------------------------------------------------------
// A successor spawned on a win32 solution gets its endpoint over the fork IPC channel, never
// the environment; a unix successor keeps today's env bootstrap.
// ---------------------------------------------------------------------------------------------

function spawnSuccessor({ successorSocketPath, successorEndpoint }) {
  const spawned = [];
  spawnSuccessorHost({
    execPath: 'node', poolPath: 'pool.js', cwd: process.cwd(), env: { PATH: '/x' }, logFd: 1,
    masterFds: [11, 12], successorSocketPath, successorEndpoint, manifestPath: '/tmp/m.json',
    spawnImpl: (modulePath, args, options) => { const child = fakeChild(); child.env = options.env; child.stdio = options.stdio; spawned.push(child); return child; },
  });
  return spawned[0];
}

test('a win32 successor receives its endpoint as a host-endpoint IPC frame, never in the environment', () => {
  const endpoint = pipeEndpoint('successor-pipe', 'c');
  const child = spawnSuccessor({ successorSocketPath: '', successorEndpoint: endpoint });

  assert.equal('CTM_HOST_CONTROL_SOCKET' in child.env, false);
  assert.equal(child.env.CTM_HOST_CONTROL_ENDPOINT, 'ipc', 'the successor waits for its endpoint frame');
  assert.equal(child.stdio[child.stdio.length - 1], 'ipc', 'the IPC channel is appended after the PTY master fds');
  const frames = framesOfType(child, 'host-endpoint');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].endpoint.kind, 'pipe');
  assert.equal(frames[0].endpoint.secretHex, endpoint.secretHex);
});

test('a unix successor keeps CTM_HOST_CONTROL_SOCKET and opens no IPC channel', () => {
  const child = spawnSuccessor({ successorSocketPath: '/tmp/successor.sock', successorEndpoint: null });

  assert.equal(child.env.CTM_HOST_CONTROL_SOCKET, '/tmp/successor.sock');
  assert.equal('CTM_HOST_CONTROL_ENDPOINT' in child.env, false, 'the unix successor never gets the ipc marker');
  assert.equal(child.stdio.includes('ipc'), false);
  assert.equal(child.sent.length, 0, 'nothing is sent over IPC on a unix successor');
});

test('a successor with neither path nor endpoint sets neither variable and sends no frame', () => {
  const child = spawnSuccessor({ successorSocketPath: '', successorEndpoint: null });

  assert.equal('CTM_HOST_CONTROL_SOCKET' in child.env, false);
  assert.equal('CTM_HOST_CONTROL_ENDPOINT' in child.env, false);
  assert.equal(child.stdio.includes('ipc'), false, 'no frame is promised, so no channel is opened');
  assert.equal(child.sent.length, 0);
});

// The orchestrator's successor record, driven end to end with fakes: no host process, no socket, one
// temp dataDir. Every collaborator the handoff reaches is a stub.
function makeHandoffManager(platform, predecessorEndpoint) {
  const dataDir = tempDir('memda-win-ho-orch-');
  const HOST_ID = 'pool-4000';
  const frames = [];
  const dialCalls = [];
  const adapter = {
    sessionId: 's1', _hostId: HOST_ID, _adopted: true, _pooled: false, closed: false,
    _socketPath: '/tmp/predecessor.sock', _endpoint: predecessorEndpoint, hostPid: 999_999_091,
    _post() { return true; },
  };
  const manager = {
    dataDir,
    platform,
    hosts: new Map([['s1', adapter]]),
    hostCompatibility: new Map([[HOST_ID, { reason: 'upgrade-pending' }]]),
    logger: QUIET,
    _bootSlug: () => 'wpboot',
    isRecoveryProtectedHost: () => false,
    emit() {},
  };
  const decoder = createFrameDecoder({
    onFrame: (msg) => {
      frames.push(msg);
      if (msg.type === 'handoff') routeFrame(manager, HOST_ID, { type: 'handoff-spawned', handoffId: msg.handoffId, successorPid: 888_888_001, successorSocketPath: msg.successorSocketPath });
      else if (msg.type === 'handoff-release') routeFrame(manager, HOST_ID, { type: 'handoff-ack', handoffId: msg.handoffId });
      else if (msg.type === 'handoff-abort') routeFrame(manager, HOST_ID, { type: 'handoff-aborted', handoffId: msg.handoffId, reason: msg.reason });
    },
  });
  adapter._socketConn = { destroyed: false, write: (bytes) => decoder.push(bytes) };
  manager.dialHostState = async (record) => {
    dialCalls.push(record);
    return { ok: true, conn: { destroyed: false }, state: { sessions: [{ sessionId: 's1', phase: 'running' }] } };
  };
  manager.adoptHost = async () => ({ adoptedSessionIds: ['s1'], adapters: new Map() });
  manager.probe = async () => ({ state: { sessions: [{ sessionId: 's1', phase: 'running' }] } });
  manager._spies = { frames, dialCalls, adapter, HOST_ID };
  return manager;
}

test('a win32 handoff successor record names the successor\'s own fresh endpoint, not the predecessor\'s', async () => {
  const predecessorEndpoint = pipeEndpoint('predecessor-pipe', 'd');
  const manager = makeHandoffManager('win32', predecessorEndpoint);
  const result = await handoffHost(manager, manager._spies.HOST_ID, { reason: 'evacuate-threadpool', platform: 'win32', probeHostAliveDetailed: manager.probe });

  assert.equal(result.ok, true, `handoff must succeed (${result.reason || ''})`);
  const handoffFrame = manager._spies.frames.find((f) => f.type === 'handoff');
  assert.equal(handoffFrame.successorEndpoint.kind, 'pipe', 'the frame carries the successor endpoint for the old host to pass on');
  const record = manager._spies.dialCalls[0];
  assert.equal(record.endpoint.kind, 'pipe');
  assert.match(record.endpoint.address, /^\\\\\.\\pipe\\memda-[0-9a-f]{32}$/);
  assert.equal(record.endpoint.secretHex.length, 64);
  assert.notEqual(record.endpoint.address, predecessorEndpoint.address, 'a fresh name');
  assert.notEqual(record.endpoint.secretHex, predecessorEndpoint.secretHex, 'a fresh secret');
  assert.equal(record.endpoint.address, handoffFrame.successorEndpoint.address);
  // repoint (:124-133) carried the endpoint onto the adapter and would restore it on abort.
  assert.deepEqual(manager._spies.adapter._endpoint, record.endpoint);
});

test('a unix handoff successor record carries the successor socket path as its endpoint address', async () => {
  const manager = makeHandoffManager('linux', { kind: 'unix', address: '/tmp/predecessor.sock' });
  const result = await handoffHost(manager, manager._spies.HOST_ID, { reason: 'evacuate-threadpool', platform: 'linux', probeHostAliveDetailed: manager.probe });

  assert.equal(result.ok, true, `handoff must succeed (${result.reason || ''})`);
  const record = manager._spies.dialCalls[0];
  assert.equal(record.endpoint.kind, 'unix');
  assert.match(record.socketPath, /-wpboot-ho\d+\.sock$/);
  assert.equal(record.endpoint.address, record.socketPath, 'the unix endpoint address IS the successor socket path');
});

// The recovery-successor record: the exact site the brief names (`{ ...oldRecord }` would otherwise
// persist the predecessor's pipe endpoint, secret included).
test('a recovery successor record built from a pipe predecessor carries its own fresh endpoint', async () => {
  const dataDir = tempDir('memda-win-recovery-');
  const predecessorEndpoint = pipeEndpoint('recovery-predecessor', 'e');
  const OLD_PID = 999_999_071;
  const MEMBER_PID = 999_999_072;
  const SUCCESSOR_PID = 999_999_073;
  await writeHostRecord(dataDir, { hostId: 'pool-old', kind: 'pool', pid: OLD_PID, socketPath: path.join(dataDir, 'old.sock'), endpoint: predecessorEndpoint, sessionIds: [] });

  const requests = [];
  const successorStates = ['alive', 'alive', 'dead'];
  let successorSamples = 0;
  const sampleProcess = async (pid) => (pid === SUCCESSOR_PID
    ? { state: successorStates[Math.min(successorSamples++, successorStates.length - 1)], pid, birth: 'b', uid: process.getuid?.() }
    : { state: 'alive', pid, birth: 'b', uid: process.getuid?.() });
  const channel = {
    state: { sessions: [{ sessionId: 'm1', pid: MEMBER_PID, phase: 'running' }] },
    async request(frame) { requests.push(frame); return { type: 'handoff-spawned', successorPid: SUCCESSOR_PID }; },
    close() {},
  };
  let captured = null;
  const viewport = { contractVersion: 2, seedProvenance: 'live', liveBytesSinceSeed: 10, writesPending: false,
    readinessText: 'This conversation is open in another app Close it there and press R to continue here.' };

  await assert.rejects(upgradeRecoveryHost({
    operation: { duplicate: { hostId: 'pool-old', host: { pid: OLD_PID } }, logicalSessionId: 's' },
    channel, viewport, dataDir, bootId: 'boot', sampleProcess, platform: 'win32',
    persist: async (op) => { captured = op; },
  }));

  assert.equal(requests[0].type, 'handoff');
  assert.equal(requests[0].successorEndpoint.kind, 'pipe', 'the old host is told the successor endpoint over the channel');
  assert.equal(requests[0].successorSocketPath, '');
  const record = captured.handoff.record;
  assert.equal(record.endpoint.kind, 'pipe');
  assert.match(record.endpoint.address, /^\\\\\.\\pipe\\memda-[0-9a-f]{32}$/);
  assert.notEqual(record.endpoint.address, predecessorEndpoint.address, 'spreading oldRecord must not keep its endpoint');
  assert.notEqual(record.endpoint.secretHex, predecessorEndpoint.secretHex, 'the predecessor secret must not persist');
});

// ---------------------------------------------------------------------------------------------
// host-adopt-dial dials the record's endpoint; a legacy socketPath-only record still dials;
// a record with neither refuses with `no-endpoint`.
// ---------------------------------------------------------------------------------------------

function dialSpy(calls) {
  return async (target, options) => {
    calls.push(target);
    if (options && typeof options.onState === 'function') options.onState({ type: 'state', sessions: [] });
    return { destroyed: false, destroy() {} };
  };
}

test('a legacy record (hostId + socketPath, no endpoint) still dials its unix endpoint', async () => {
  const calls = [];
  const result = await dialHostState({
    dial: dialSpy(calls), record: { hostId: 'host-legacy', pid: process.pid, socketPath: '/tmp/legacy.sock' },
    isProcessAlive: () => true, timeoutMs: 1000, serverBootId: 'boot', onFrame: () => {},
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ kind: 'unix', address: '/tmp/legacy.sock' }]);
});

test('a pipe-endpoint record dials the endpoint object verbatim', async () => {
  const calls = [];
  const endpoint = pipeEndpoint('adopt-pipe', 'f');
  const result = await dialHostState({
    dial: dialSpy(calls), record: { hostId: 'host-pipe', pid: process.pid, socketPath: '', endpoint },
    isProcessAlive: () => true, timeoutMs: 1000, serverBootId: 'boot', onFrame: () => {},
  });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [endpoint]);
});

test('a record with neither an endpoint nor a socketPath refuses with no-endpoint and never dials', async () => {
  const calls = [];
  const result = await dialHostState({
    dial: dialSpy(calls), record: { hostId: 'host-none', pid: process.pid },
    isProcessAlive: () => true, timeoutMs: 1000, serverBootId: 'boot', onFrame: () => {},
  });
  assert.deepEqual(result, { ok: false, reason: 'no-endpoint' });
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------------------------
// The pool worker bootstraps through the shared helper and reads CTM_HOST_CONTROL_SOCKET only
// as the unix path it accepts.
// ---------------------------------------------------------------------------------------------

test('the pool worker uses startHostControlServer and no longer calls listenSecureControlServer', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), 'utf8');
  assert.match(src, /require\('\.\/secure-control-listener'\)/);
  assert.match(src, /startHostControlServer\(controlServer, CONTROL_SOCKET_PATH/);
  assert.doesNotMatch(src, /listenSecureControlServer/);
  // The one read of the variable is the unix path handed to the helper.
  const reads = src.match(/process\.env\.CTM_HOST_CONTROL_SOCKET/g) || [];
  assert.equal(reads.length, 1);
});

// ---------------------------------------------------------------------------------------------
// Every spawner that sends a `host-endpoint` frame also exports the non-secret marker
// CTM_HOST_CONTROL_ENDPOINT=ipc, and no unix spawn gets it. The dedicated spawn and the successor
// spawn are asserted behaviourally above; the pool FORK has no injectable spawn half (the manager
// calls the module-level fork() directly), so its env is asserted on the source text, exactly as
// the pool worker's bootstrap assertion does.
// ---------------------------------------------------------------------------------------------

function methodSource(src, name) {
  const start = src.indexOf(`${name}() {`);
  assert.notEqual(start, -1, `${name} must exist in the source`);
  const rest = src.slice(start);
  const end = rest.indexOf('\n  _');
  return end === -1 ? rest : rest.slice(0, end);
}

test('the pool fork exports CTM_HOST_CONTROL_ENDPOINT=ipc on the IPC path only', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-host-manager.js'), 'utf8');
  const body = methodSource(src, '_ensurePool');

  assert.match(body, /const ipcInit = !!\(poolEndpoint && poolEndpoint\.kind !== 'unix'\);/,
    'one guard decides the init frame: the endpoint is not a unix path');
  assert.match(body, /if \(ipcInit\) childEnv\.CTM_HOST_CONTROL_ENDPOINT = 'ipc';/,
    'the marker rides exactly that guard, so a unix spawn and a spawn with no endpoint never set it');
  assert.match(body, /if \(socketPath\) childEnv\.CTM_HOST_CONTROL_SOCKET = socketPath;/,
    'CTM_HOST_CONTROL_SOCKET still carries the unix path only (socketPath is "" for a pipe)');
  assert.doesNotMatch(body, /CTM_HOST_CONTROL_SOCKET = 'ipc'|CTM_HOST_CONTROL_ENDPOINT = (?!'ipc')/);
  assert.match(body, /if \(ipcInit\) \{\s*\n\s*child\.send\(\{ type: 'host-endpoint'/,
    'the init frame is sent under the same guard as the marker');
});
