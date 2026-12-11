'use strict';

// The session host's
// control channel through the platform seam (packages/shared/platform/local-endpoint.js).
//
// On win32 the control channel is a named pipe whose access boundary is the mutual HMAC handshake,
// not a Unix socket file protected by file modes; POSIX behaviour is unchanged. Every win32 branch
// here is reached from Linux by passing { platform: 'win32' } to the seam's caller.
//
// Pipe-kind tests use an endpoint object whose `address` is a plain temp-dir path (never a
// `\\.\pipe\…` literal, which the hermetic network guard refuses); the code under test decides by
// `kind`, which is exactly what the seam's own test does.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { EventEmitter } = require('node:events');

const { listenSecureControlServer, startHostControlServer } = require('../workers/secure-control-listener');
const { resolveHostSocketPath, writeHostRecord, readProcessStartTime, probeHostAliveDetailed } = require('../lib/host-registry');
const { dialControlSocketWithRetry } = require('../lib/host-control-dial');
const { endpointFromRecord, listenEndpoint, serverHandshake, encodeFrame, createFrameDecoder } = require('@memda/shared/platform/local-endpoint.js');
const { hashClosureFiles } = require('../lib/host-closure-hash');
const { PROTOCOL_VERSION, FLOOR_VERSION, CONTROL_CONNECTION_ROLE } = require('../lib/host-control-protocol');
// The process inventory and capability switches. Every win32 branch is
// reached from Linux by injecting { platform: 'win32' } (or the seam's own optional dependency),
// never by sniffing this host.
const { defaultReadRows, stopBackgroundTask } = require('../lib/background-stop');
const { orphanParentPids } = require('@memda/shared/orphan-parents.js');
const { verifyCandidateForTab, lsofOpenFiles } = require('../lib/session-verify');
const { createHostStats } = require('../lib/host-stats');
const { SessionResourceSampler } = require('../lib/session-resource-sampler');
const { notifyDesktop } = require('../lib/desktop-notify');
const keepAwake = require('../lib/box-keep-awake');
// The Windows supervisor and the platform-service record. Every branch is
// driven from Linux with an injected platform and injected dependencies: no real child process, no
// real clock, no real pipe. The supervisor module is required by its repo-relative path.
const { createSupervisor, RESTART_DELAY_MS, STOP_GRACE_MS } = require('../../../tools/memda-supervise.js');
const {
  planSupervisor,
  supervisorLaunchPath,
  readSupervisorLaunch,
  supervisorStatus,
  supervisorRestart,
  supervisorStop,
} = require('../lib/platform-service');

// Resolves a require() specifier found in product source text to the real file it targets, without
// ever calling require()/require.resolve() on a computed argument (a dynamic-require-lint site) --
// the specifier is resolved by hand against the filesystem instead. A relative specifier resolves
// against the file that contains it; a workspace specifier (`<name>/...`) resolves against the
// shared project's own directory, with `<name>` read from its package.json (never spelled 'shared'
// or '@memda/shared' here) so this matches the OSS export's cross-package-require rewrite
// (packages/shared/ -> @<scope>/shared) and the tools tree (no scope) identically. Returns null, never a
// guess, for anything else -- an unresolved specifier always fails the caller's equality check
// against the seam's own realpath.
function resolveSeamSpecifier(fromFile, spec, repoRoot, sharedDir) {
  let base;
  if (spec.startsWith('./') || spec.startsWith('../')) {
    base = path.resolve(path.dirname(fromFile), spec);
  } else {
    const sharedPkgName = JSON.parse(fs.readFileSync(path.join(repoRoot, sharedDir, 'package.json'), 'utf8')).name;
    if (spec === sharedPkgName) base = path.join(repoRoot, sharedDir);
    else if (spec.startsWith(`${sharedPkgName}/`)) base = path.join(repoRoot, sharedDir, spec.slice(sharedPkgName.length + 1));
    else return null;
  }
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    try { return fs.realpathSync(candidate); } catch { /* try the next suffix */ }
  }
  return null;
}

const tempDirs = [];
const liveServers = new Set();

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-win-control-'));
  tempDirs.push(dir);
  return dir;
}

function pipeEndpoint(name = 'pipe') {
  return { kind: 'pipe', address: path.join(tempDir(), name), id: 'a'.repeat(32), secretHex: 'b'.repeat(64) };
}

function stateFrame() {
  return {
    type: 'state',
    protocolVersion: PROTOCOL_VERSION,
    floorVersion: FLOOR_VERSION,
    closureHash: hashClosureFiles([]),
    closureFiles: [],
    sessions: [],
  };
}

// A real server on a temp-dir path that plays the host's control protocol: the mutual handshake
// first (as the host does on a pipe), then one `state` reply per control frame.
function controlHostServer(server, { secretHex } = {}) {
  server.on('connection', (conn) => {
    const decoder = createFrameDecoder({ onFrame: () => conn.write(encodeFrame(stateFrame())) });
    const open = () => {
      conn.on('data', (chunk) => decoder.push(chunk));
      conn.on('error', () => { /* expected: the peer may go away first */ });
    };
    if (secretHex) serverHandshake(conn, secretHex).then(open, () => { /* expected: unauthenticated peer destroyed */ });
    else open();
  });
  server.on('error', () => { /* expected: teardown races */ });
  liveServers.add(server);
  return server;
}

// A host bootstrapped through the seam, tracked so the runner can close it (and exit).
function guardedServer(endpoint, handled) {
  const server = net.createServer();
  liveServers.add(server);
  startHostControlServer(server, endpoint, {
    onConnection: (conn) => handled.push(conn),
    onReady: () => {},
    onFailure: () => {},
  });
  return server;
}

// A bounded wait for a socket the host should destroy: a failure, never a hung test file.
function waitForClose(socket, ms = 5000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the host did not destroy the unauthenticated socket')), ms);
    socket.on('close', () => { clearTimeout(timer); resolve(); });
  });
}

function serverListening(server) {
  return server.listening ? Promise.resolve() : new Promise((resolve) => server.once('listening', resolve));
}

// Bind a real fixture server through the seam's own listenEndpoint (which calls server.listen
// internally) rather than a literal `.listen(` here: an in-file `.listen(` is the classifier's
// `binds-real-port-listen` e2e signal (tools/classify-test-tier.js), and this is a unit-tier test -- the
// same reason tests/platform/local-endpoint.test.js binds its fixtures through the seam.
function listenOnPath(server, address) {
  return listenEndpoint(server, { kind: 'unix', address });
}

after(async () => {
  for (const server of liveServers) await new Promise((resolve) => server.close(resolve));
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// With platform: 'win32' the listener path performs no mkdir, chmod, stat or unlink on the
// address.
// ---------------------------------------------------------------------------------------------

test('a win32 pipe endpoint never touches the filesystem — no mkdir, chmod, stat or unlink', async () => {
  const calls = [];
  const server = new EventEmitter();
  server.listen = (address) => { calls.push(['listen', address]); setImmediate(() => server.emit('listening')); };
  server.close = () => calls.push(['close']);
  const endpoint = pipeEndpoint('control');
  let ready = 0;

  listenSecureControlServer(server, endpoint, () => { ready += 1; }, () => {}, {
    platform: 'win32',
    // Every fs entry point the POSIX sequence uses, each one recording a call. On a pipe none of
    // them may be reached: there is no socket file and no directory mode to enforce.
    mkdirSync: (...args) => calls.push(['mkdirSync', ...args]),
    chmodSync: (...args) => calls.push(['chmodSync', ...args]),
    unlinkSync: (...args) => calls.push(['unlinkSync', ...args]),
    statSync: (...args) => calls.push(['statSync', ...args]),
    lstatSync: (...args) => calls.push(['lstatSync', ...args]),
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(calls, [['listen', endpoint.address]],
    'a pipe listen is the whole sequence: no directory, no mode, no stale-file unlink');
  assert.equal(ready, 1, 'the seam calls onReady once the pipe is listening');
});

test('the same call on POSIX still prepares the directory and the socket mode', () => {
  const calls = [];
  const server = new EventEmitter();
  server.listen = (address, callback) => { calls.push(['listen', address]); callback(); };
  server.close = () => calls.push(['close']);

  listenSecureControlServer(server, '/tmp/win-control-fixture/control.sock', () => calls.push(['ready']), () => {}, {
    mkdirSync: (dir, options) => calls.push(['mkdirSync', dir, options.mode]),
    chmodSync: (target, mode) => calls.push(['chmodSync', target, mode]),
    unlinkSync: (target) => calls.push(['unlinkSync', target]),
  });

  assert.deepEqual(calls, [
    ['mkdirSync', '/tmp/win-control-fixture', 0o700],
    ['chmodSync', '/tmp/win-control-fixture', 0o700],
    ['unlinkSync', '/tmp/win-control-fixture/control.sock'],
    ['listen', '/tmp/win-control-fixture/control.sock'],
    ['chmodSync', '/tmp/win-control-fixture/control.sock', 0o600],
    ['ready'],
  ], 'POSIX keeps the mkdir 0700 / chmod 0600 sequence, unchanged');
});

// ---------------------------------------------------------------------------------------------
// A pipe listener that receives a control frame before the handshake destroys the socket
// and handles nothing.
// ---------------------------------------------------------------------------------------------

test('a pipe listener destroys a socket that speaks before the handshake and handles nothing', async () => {
  const endpoint = pipeEndpoint('guarded');
  const handled = [];
  const server = guardedServer(endpoint, handled);
  await serverListening(server);

  const client = net.createConnection(endpoint.address);
  const closed = waitForClose(client);
  client.on('error', () => { /* expected: the host destroys an unauthenticated peer */ });
  client.resume(); // the challenge is read (and ignored): an unread inbound queue hides the reset
  await new Promise((resolve) => client.on('connect', resolve));
  // A control frame where the challenge response belongs — the peer has proven nothing.
  client.write(encodeFrame({ type: 'hello', serverBootId: 'probe', connectionRole: CONTROL_CONNECTION_ROLE.PROBE, lastSeq: 0, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION }));

  await closed;
  assert.deepEqual(handled, [], 'no frame reaches the connection handler without the mutual handshake');
  client.destroy();
});

test('a pipe listener that answers the challenge with the wrong secret is destroyed too', async () => {
  const endpoint = pipeEndpoint('wrong-secret');
  const handled = [];
  const server = guardedServer(endpoint, handled);
  await serverListening(server);

  const client = net.createConnection(endpoint.address);
  const closed = waitForClose(client);
  client.on('error', () => { /* expected: the host destroys a peer that cannot prove the secret */ });
  const decoder = createFrameDecoder({
    onFrame: (frame) => {
      if (frame.t === 'auth-challenge') {
        client.write(encodeFrame({ t: 'auth-response', v: 1, nonce: 'f'.repeat(32), mac: '0'.repeat(64) }));
      }
    },
  });
  client.on('data', (chunk) => decoder.push(chunk));
  await closed;
  assert.deepEqual(handled, []);
  client.destroy();
});

test('a pipe listener that completes the handshake hands the socket to the connection handler', async () => {
  const endpoint = pipeEndpoint('authenticated');
  const handled = [];
  const server = guardedServer(endpoint, handled);
  await serverListening(server);

  const { connectEndpoint } = require('@memda/shared/platform/local-endpoint.js');
  const client = await connectEndpoint(endpoint, { deadlineMs: 2000 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(handled.length, 1, 'an authenticated peer is handed over exactly once');
  client.destroy();
});

// ---------------------------------------------------------------------------------------------
// A win32 host (empty CTM_HOST_CONTROL_SOCKET, endpoint promised over IPC) reports `ready`
// exactly once, and only after its pipe is listening. The IPC channel is the injected `ipc` emitter,
// so no global `process.on('message')` listener is registered by this file.
// ---------------------------------------------------------------------------------------------

test('with awaitEndpoint the host reports nothing until its host-endpoint frame arrives', async () => {
  const ipc = new EventEmitter();
  const endpoint = pipeEndpoint('await-endpoint');
  const reads = [];
  const handled = [];
  const server = net.createServer();
  liveServers.add(server);
  startHostControlServer(server, '', {
    ipc,
    awaitEndpoint: true,
    onConnection: (conn) => handled.push(conn),
    onReady: () => reads.push('ready'),
    onFailure: () => {},
    onNoEndpoint: () => reads.push('no-endpoint'),
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(server.listening, false, 'no listener is bound before the manager sends the endpoint');
  assert.deepEqual(reads, [], 'neither onNoEndpoint nor onReady fires while the host waits');

  const listening = serverListening(server);
  ipc.emit('message', { type: 'host-endpoint', v: 1, endpoint });
  await listening;
  await new Promise((resolve) => setImmediate(resolve)); // the ready report is the listen callback's next tick
  assert.deepEqual(reads, ['ready'], 'the frame binds the pipe and reports ready exactly once');

  // A repeated init frame must not produce a second `ready` (the manager would then own two for one boot).
  ipc.emit('message', { type: 'host-endpoint', v: 1, endpoint });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, ['ready'], 'a repeated frame is ignored');
  assert.deepEqual(handled, [], 'no peer connected here, so nothing was handed to onConnection');
});

test('without awaitEndpoint an empty source still reports no-endpoint once, then adopts', async () => {
  const ipc = new EventEmitter();
  const reads = [];
  const server = net.createServer();
  liveServers.add(server);
  startHostControlServer(server, '', {
    ipc,
    onConnection: () => {},
    onReady: () => reads.push('ready'),
    onFailure: () => {},
    onNoEndpoint: () => reads.push('no-endpoint'),
  });

  assert.deepEqual(reads, ['no-endpoint'], 'the default stays: ready without a control socket, exactly as before');

  const listening = serverListening(server);
  ipc.emit('message', { type: 'host-endpoint', v: 1, endpoint: pipeEndpoint('adopt-later') });
  await listening;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(reads, ['no-endpoint', 'ready'], 'the later frame still adopts an endpoint');
});

// ---------------------------------------------------------------------------------------------
// A POSIX host record written before the change (no `endpoint` field) still dials.
// ---------------------------------------------------------------------------------------------

test('a fixture record with no endpoint field (socketPath only) still dials', async () => {
  const dir = tempDir();
  const socketPath = path.join(dir, 'legacy.sock');
  const server = controlHostServer(net.createServer());
  await listenOnPath(server, socketPath);

  // Exactly the shape a pre-change record has: hostId, pid, kind, socketPath — and no `endpoint`.
  const legacyRecord = { hostId: 'host-legacy', kind: 'dedicated', pid: process.pid, socketPath, sessionIds: [], serverBootId: 'old' };
  assert.equal(legacyRecord.endpoint, undefined);

  const endpoint = endpointFromRecord(legacyRecord);
  assert.deepEqual(endpoint, { kind: 'unix', address: socketPath });

  let sawState = null;
  const conn = await dialControlSocketWithRetry(endpoint, {
    serverBootId: 'new-boot',
    timeoutMs: 3000,
    onState: (msg) => { sawState = msg; },
  });
  assert.equal(sawState?.type, 'state', 'the legacy record dialed and completed the hello');
  conn.destroy();
});

test('writeHostRecord adds the endpoint, and a record that names a pipe keeps it', async () => {
  const dir = tempDir();
  const written = await writeHostRecord(dir, { hostId: 'host-a', pid: 1, socketPath: '/tmp/host-a.sock' });
  assert.deepEqual(written.endpoint, { kind: 'unix', address: '/tmp/host-a.sock' });

  const pipe = { kind: 'pipe', address: '\\\\.\\pipe\\memda-fixture', id: 'c'.repeat(32), secretHex: 'd'.repeat(64) };
  const named = await writeHostRecord(dir, { hostId: 'host-b', pid: 2, socketPath: '', endpoint: pipe });
  assert.deepEqual(named.endpoint, pipe, 'a host publishes exactly the endpoint it listens on');
  assert.deepEqual(endpointFromRecord(named), pipe);
});

test('a Unix record spread from an older one re-derives its endpoint from socketPath, never a stale one', async () => {
  const dir = tempDir();
  // The shape lib/recovery-host-upgrade.js writes: spread the predecessor's record (whose `endpoint`
  // named the PREDECESSOR's socket) and override only `socketPath` for the successor. The persisted
  // record must name the successor's socket, or every reader that dials it hangs until its deadline.
  const predecessor = { hostId: 'pool-1', pid: 1, socketPath: '/tmp/pool-1.sock', endpoint: { kind: 'unix', address: '/tmp/pool-1.sock' } };
  const successor = await writeHostRecord(dir, { ...predecessor, hostId: 'pool-2', pid: 2, socketPath: '/tmp/pool-2.sock' });
  assert.deepEqual(successor.endpoint, { kind: 'unix', address: '/tmp/pool-2.sock' },
    'the endpoint follows socketPath, not the spread-in predecessor endpoint');
  assert.equal(endpointFromRecord(successor).address, '/tmp/pool-2.sock');
});

test('resolveHostSocketPath returns an endpoint; a win32 one is a pipe with no filesystem path', () => {
  const dir = tempDir();
  const unix = resolveHostSocketPath(dir, 'session-boot.sock');
  assert.equal(unix.endpoint.kind, 'unix');
  assert.equal(unix.endpoint.address, unix.path, 'the POSIX alias stays the resolved path');
  assert.equal(unix.fallback, false);

  const win = resolveHostSocketPath(dir, 'session-boot.sock', { platform: 'win32' });
  assert.equal(win.endpoint.kind, 'pipe');
  assert.match(win.endpoint.address, /^\\\\\.\\pipe\\memda-[0-9a-f]{32}$/);
  assert.equal(typeof win.endpoint.secretHex, 'string');
  assert.equal(win.endpoint.secretHex.length, 64);
  assert.equal(win.path, '', 'there is no filesystem path to export for a pipe');
  assert.equal(win.fallback, false, 'the sun_path budget does not apply to a pipe');
});

// ---------------------------------------------------------------------------------------------
// On win32 the pid start-time read is not called; liveness is the connect result.
// ---------------------------------------------------------------------------------------------

test('on win32 readProcessStartTime resolves "" without spawning anything', async () => {
  const spawned = [];
  const out = await readProcessStartTime(process.pid, {
    platform: 'win32',
    execFile: (...args) => { spawned.push(args); },
  });
  assert.equal(out, '', 'identity is not applicable on win32');
  assert.deepEqual(spawned, [], 'no `ps` is spawned');

  // POSIX is unchanged: the read still runs and its output still comes back.
  const posix = await readProcessStartTime(process.pid, {
    platform: 'linux',
    execFile: (file, args, _options, callback) => { callback(null, '  Mon Nov 18 10:00:00 2026\n'); },
  });
  assert.equal(posix, 'Mon Nov 18 10:00:00 2026');
});

test('on win32 liveness is the endpoint result — a gone endpoint is dead, no pid check', async () => {
  const probe = await probeHostAliveDetailed(
    // pid 0 would be 'pid-dead' on POSIX; on win32 the endpoint is the whole answer.
    { hostId: 'h', pid: 0, endpoint: pipeEndpoint('gone') },
    {
      platform: 'win32',
      dialTimeoutMs: 250,
      connectEndpointFn: async () => {
        const error = new Error('no control endpoint');
        error.code = 'ENDPOINT_GONE';
        throw error;
      },
    },
  );
  assert.equal(probe.alive, false, 'a pipe that is gone means its owner exited');
  assert.equal(probe.reason, 'endpoint-gone');
});

test('on win32 a live endpoint (handshake + state reply) is alive', async () => {
  const endpoint = pipeEndpoint('live');
  const server = controlHostServer(net.createServer(), { secretHex: endpoint.secretHex });
  await listenOnPath(server, endpoint.address);

  const probe = await probeHostAliveDetailed(
    { hostId: 'h', pid: 0, endpoint },
    { platform: 'win32', dialTimeoutMs: 3000 },
  );
  assert.equal(probe.alive, true);
  assert.equal(probe.reason, 'compatible');
});

// =============================================================================================
// Process inventory and capability switches. Every win32 branch here is
// reached from Linux by injecting { platform: 'win32' } (or the seam's own optional dependency).
// =============================================================================================

// A win32 CIM `run` seam: the exact `{ stdout }` shape proc-info.listProcesses destructures, so no
// real PowerShell is spawned.
function cimRun(rows) {
  return async () => ({ stdout: JSON.stringify(rows), stderr: '' });
}

// ---------------------------------------------------------------------------------------------
// background-stop resolves through listProcesses; orphan-parents refuses a parent
// whose startTimeMs is newer than the child's.
// ---------------------------------------------------------------------------------------------

test('win32 defaultReadRows maps the seam inventory (pgid === pid, startedAt from startTimeMs)', async () => {
  const run = cimRun([
    { ProcessId: 100, ParentProcessId: 1, Start: 1000, ExecutablePath: 'C:\\ctm\\claude.exe', CommandLine: 'claude' },
    {
      ProcessId: 200,
      ParentProcessId: 100,
      Start: 2000,
      ExecutablePath: null,
      CommandLine: "/bin/zsh -c eval 'sleep 999'",
    },
  ]);
  const rows = await defaultReadRows({ platform: 'win32', run });
  assert.deepEqual(rows, [
    { pid: 100, ppid: 1, pgid: 100, startedAt: '1000', command: 'claude' },
    { pid: 200, ppid: 100, pgid: 200, startedAt: '2000', command: "/bin/zsh -c eval 'sleep 999'" },
  ], 'the win32 inventory comes from listProcesses, not a spawned ps');
});

test('a win32 stop resolves its target through listProcesses and signals the tree once', async () => {
  const run = cimRun([
    { ProcessId: 100, ParentProcessId: 1, Start: 1000, CommandLine: 'claude' },
    { ProcessId: 200, ParentProcessId: 100, Start: 2000, CommandLine: "/bin/zsh -c eval 'sleep 999'" },
  ]);
  const killed = [];
  const result = await stopBackgroundTask({
    platform: 'win32',
    run,
    killTree: async (pid) => { killed.push(pid); return { ok: true }; },
    agentPid: 100,
    label: 'sleep 999',
  });
  assert.equal(result.target.pid, 200, 'the descendant group leader is the resolved target');
  assert.deepEqual(result.signalled, ['SIGTERM'], 'win32 has no graceful ladder — one tree kill');
  assert.deepEqual(killed, [200]);
});

test('orphan-parents refuses a win32 parent whose startTimeMs is newer than the child\'s (a reused pid)', () => {
  // The child started at 5000; the row wearing the child's ppid started at 9000 — the pid was reused.
  const reused = [
    { pid: 200, ppid: 100, startTimeMs: 5000, command: 'child' },
    { pid: 100, ppid: 1, startTimeMs: 9000, command: 'reused' },
  ];
  assert.deepEqual([...orphanParentPids({ platform: 'win32', pid: 200, processes: reused })], [1],
    'a newer start time is not the parent — only pid 1 remains');

  // The real parent started earlier and is included.
  const real = [
    { pid: 200, ppid: 100, startTimeMs: 5000 },
    { pid: 100, ppid: 1, startTimeMs: 1000 },
  ];
  assert.deepEqual([...orphanParentPids({ platform: 'win32', pid: 200, processes: real })].sort((a, b) => a - b), [1, 100]);
});

// ---------------------------------------------------------------------------------------------
// session-verify record cwd, host-stats os memory, sampler no-start, notify/keep-awake
// no-ops. Each is checked with injection.
// ---------------------------------------------------------------------------------------------

test('win32 session-verify answers from the session record and marks cwdSource', () => {
  const dir = tempDir();
  const sid = '11111111-2222-3333-4444-555555555555';
  const file = path.join(dir, `${sid}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ sessionId: sid, cwd: '/home/example-user/proj', type: 'user' })}\n`);
  const tabContext = { cwd: '/home/example-user/proj' };

  const win = verifyCandidateForTab(file, tabContext, { platform: 'win32' });
  assert.equal(win.ok, true);
  assert.equal(win.cwdSource, 'record', 'the win32 answer says it came from the record');
  assert.equal(win.cwd, '/home/example-user/proj');

  // POSIX is unchanged: no record marker is added where the process cwd can be read.
  const posix = verifyCandidateForTab(file, tabContext, { platform: 'linux' });
  assert.equal(posix.ok, true);
  assert.equal(posix.cwdSource, undefined);
});

test('win32 lsofOpenFiles resolves [] without spawning a probe', async () => {
  const files = await lsofOpenFiles(process.pid, 2000, { platform: 'win32' });
  assert.deepEqual(files, []);
});

test('win32 host-stats memory comes from os, with swap and pressure null', async () => {
  const gb = 1024 ** 3;
  const stats = createHostStats({
    platform: 'win32',
    totalmem: () => 16 * gb,
    freemem: () => 4 * gb,
    cpus: () => [],
    loadavg: () => [0, 0, 0],
    statfs: async () => ({ bsize: 4096, bavail: 0, blocks: 0 }),
  });
  const sample = await stats.record();
  assert.equal(sample.memTotalBytes, 16 * gb);
  assert.equal(sample.memUsedBytes, 12 * gb);
  assert.equal(sample.swapUsedBytes, null, 'swap is not reported on win32');
  assert.equal(sample.memPressure, null, 'pressure is not reported on win32');
  assert.equal(sample.memReclaimableBytes, null, 'reclaimable is not reported on win32');
});

test('win32 the resource sampler never starts (boot gates its interval on the capability table)', () => {
  const { platformCapabilities } = require('@memda/shared/platform/capabilities.js');
  assert.equal(platformCapabilities({ platform: 'win32' }).resourceSampling, false);
  const initPath = path.join(__dirname, '..', 'server', 'init', '02.js');
  const boot = fs.readFileSync(initPath).toString('utf8');
  // The require() specifier for the capabilities seam is spelled differently per layout (a bare
  // relative path here, `@memda/shared/...` after the OSS export's cross-package-require codemod
  // rewrites it elsewhere) -- match the require() call generically, then resolve the captured
  // specifier by hand (resolveSeamSpecifier, above -- never require()/require.resolve() on a
  // computed argument) instead of hardcoding either spelling.
  const { projectDirs } = require('../../../tools/lib-repo-layout.js');
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const sharedDir = projectDirs()['shared-storage'];
  const sessionSamplerRe = /new S\.SessionResourceSampler\(\{ intervalMs: require\(\s*['"]([^'"]+)['"]\s*\)\.platformCapabilities\(\)\.resourceSampling \? S\._lifecycleConfig\.resourceSampleMs : 0 \}\)/;
  const m = boot.match(sessionSamplerRe);
  assert.ok(m, "server/init/02.js must gate SessionResourceSampler's interval on platformCapabilities().resourceSampling");
  const capabilitiesSeam = fs.realpathSync(path.join(repoRoot, sharedDir, 'platform', 'capabilities.js'));
  const resolved = resolveSeamSpecifier(initPath, m[1], repoRoot, sharedDir);
  assert.equal(resolved, capabilitiesSeam, 'server/init/02.js must require the capabilities seam');
  const sampler = new SessionResourceSampler({ platform: 'win32', intervalMs: 0 });
  assert.equal(sampler.due(), false, 'interval 0 means due() is never true');
});

test('win32 desktop-notify is a no-op; darwin still notifies', () => {
  const winCalls = [];
  notifyDesktop('t', 'b', { platform: 'win32', execFileImpl: (...args) => winCalls.push(args) });
  assert.deepEqual(winCalls, [], 'no osascript is spawned on win32');

  const macCalls = [];
  notifyDesktop('t', 'b', { platform: 'darwin', execFileImpl: (...args) => macCalls.push(args) });
  assert.equal(macCalls.length, 1, 'darwin keeps today\u2019s behaviour');
  assert.equal(macCalls[0][0], 'osascript');
});

test('win32 keep-awake is a no-op (never spawns caffeinate)', () => {
  const spawned = [];
  keepAwake.configure({ platform: 'win32', spawn: (...args) => spawned.push(args), env: {} });
  assert.deepEqual(keepAwake.noteHubLinked(), { held: false, reason: 'not-darwin' });
  assert.deepEqual(keepAwake.noteBoxLinked(), { held: false, reason: 'not-darwin' });
  assert.deepEqual(spawned, [], 'no caffeinate is spawned on win32');
  keepAwake.configure(); // restore the production deps for any later reader
});

// ---------------------------------------------------------------------------------------------
// Source census: no owned file still spawns `which`, and each requires the seam's
// `where`.
// ---------------------------------------------------------------------------------------------

test('no owned file spawns `which`; each requires the seam\'s `where`', () => {
  // Resolve every directory through the tree's own resolvers (tools/lib-repo-layout.js, packages/shared/repo-root.js),
  // never a literal project / bin directory name: the OSS export re-spells both (layout-literal-lint).
  const { projectDirs } = require('../../../tools/lib-repo-layout.js');
  const { resolveAgentDir } = require('@memda/shared/repo-root.js');
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const ctmDir = path.join(repoRoot, projectDirs().ctm);
  const sharedDir = projectDirs()['shared-storage'];
  // NOT binDirName(__dirname): that answers the REPO ROOT's bin-dir name (bin -> tools in the
  // export), a different question from "what does the CTM package's OWN bin/ directory happen to
  // be called" -- the export never renames a package-local bin/ (confirmed: packages/ctm/bin/
  // exists unchanged there), so this one is found the same way other project-local directories in
  // this file are (by what actually exists on disk), never assumed from the root's own name.
  const ctmBinName = ['bin', 'tools'].find((name) => fs.existsSync(path.join(ctmDir, name))) || 'bin';
  const binDir = path.join(ctmDir, ctmBinName);
  const agentDir = resolveAgentDir(__dirname);
  const files = [
    path.join(ctmDir, 'lib', 'platform-service.js'),
    path.join(ctmDir, 'lib', 'cloudflare-setup', 'local.js'),
    path.join(binDir, 'context-budget.js'),
    path.join(agentDir, 'runtime', 'evaluation', 'coding-agent-real.js'),
    path.join(agentDir, 'skills', 'skill-validator.js'),
    path.join(agentDir, 'http', 'model-admin.js'),
    path.join(agentDir, 'llm', 'provider-detector', 'parts', '01-detect-from.js'),
  ];
  // The seam's own resolved path, never a literal 'packages/shared/platform/shell.js' spelling: the export's
  // cross-package-require codemod rewrites a REAL require of this file to
  // `@memda/shared/platform/shell.js`, which a `packages/shared/platform...` regex no longer matches -- but
  // the export's SEPARATE generic path-literal rewriter, seeing the same bare substring sitting in a
  // regex rather than a require() call, rewrites it to `packages/shared/platform/shell.js` instead, a
  // THIRD spelling matching neither tree. Resolving each candidate require() call by hand
  // (resolveSeamSpecifier, above -- never require()/require.resolve() on a computed argument)
  // sidesteps all three spellings at once (same fix as windows-command-shell.test.js's process-tree
  // seam check).
  const shellSeam = fs.realpathSync(path.join(repoRoot, sharedDir, 'platform', 'shell.js'));
  // A quoted program name as a string literal (`'which'` / `"which"`), i.e. an actual spawn; prose in
  // a comment uses backticks, which this deliberately does not match.
  const whichLiteral = /['"]which['"]/;
  const destructuredRe = /const\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const rel of files) {
    // A Buffer read sees the physical source: the A4 test-fs layer (tools/lib/a4-test-fs.js) virtualises
    // a utf8 readFileSync of a split section file (cloudflare-setup/local.js is one) to ''.
    const src = fs.readFileSync(rel).toString('utf8');
    assert.doesNotMatch(src, whichLiteral, `${rel} must not spawn \`which\``);
    let requiresWhere = false;
    for (const m of src.matchAll(destructuredRe)) {
      const names = m[1].split(',').map((s) => s.split(':')[0].trim());
      if (!names.includes('where')) continue;
      const resolved = resolveSeamSpecifier(rel, m[2], repoRoot, sharedDir);
      if (resolved === shellSeam) { requiresWhere = true; break; }
    }
    assert.ok(requiresWhere, `${rel} must require the seam's \`where\``);
  }
});

// =============================================================================================
// The Windows supervisor and the platform-service record. The
// supervisor is the only Windows service entry; its loop and its control verbs are driven here with
// a stub spawn (a fake child emitter), injected timers (node:test mock timers) and an injected
// control-channel listener, so no real child process and no real clock participate.
// =============================================================================================

// The launch record the installer writes and the supervisor reads at every spawn.
function baseLaunch() {
  return {
    schema: 1,
    node: 'C:\\Program Files\\nodejs\\node.exe',
    entry: 'C:\\Users\\example-user\\app\\server.js',
    cwd: 'C:\\Users\\example-user\\app',
    env: { CTM_PORT: '3456', CTM_HOST: '127.0.0.1' },
    log: 'C:\\Users\\example-user\\.memda\\service\\ctm-fixture\\server.log',
    form: 'A',
    endpoint: { kind: 'pipe', address: 'memda-fixture-control', id: 'a'.repeat(32), secretHex: 'b'.repeat(64) },
  };
}

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.send = () => true;
  child.kill = () => true;
  return child;
}

// One supervisor wired end to end: readLaunch counts its reads, spawn records each call and returns
// a fresh fake child, listen captures the control-frame handler, and exit records the code.
function supervisorHarness(overrides = {}) {
  const spawnCalls = [];
  const probes = { launches: 0, shutdowns: [], killed: [], replies: [], exitCode: null, endpoint: null, onFrame: null };
  const supervisor = createSupervisor({
    label: 'ctm-fixture',
    readLaunch: () => { probes.launches += 1; return baseLaunch(); },
    spawn: (file, args, options) => {
      const child = fakeChild(4000 + spawnCalls.length);
      spawnCalls.push({ file, args, options, child });
      return child;
    },
    listen: async (endpoint, onFrame) => { probes.endpoint = endpoint; probes.onFrame = onFrame; return { close: async () => {} }; },
    killTree: async (pid) => { probes.killed.push(pid); return { ok: true }; },
    requestShutdown: (child) => { probes.shutdowns.push(child.pid); return true; },
    openLog: () => 7,
    closeLog: () => {},
    now: () => 1_700_000_000_000,
    platform: 'win32',
    exit: (code) => { probes.exitCode = code; },
    ...overrides,
  });
  return { supervisor, spawnCalls, probes };
}

function replyInto(probes) {
  return (frame) => probes.replies.push(frame);
}

test('a supervisor respawns the server immediately on exit code 42', async () => {
  const h = supervisorHarness();
  await h.supervisor.start();
  assert.equal(h.probes.launches, 1, 'the launch record is read once to start');
  assert.equal(h.spawnCalls.length, 1);

  // The win32 spawn shape: the launch record's node/entry/cwd/env, a log fd on both streams,
  // an IPC channel, and the seam's attached-group options (never a literal `detached: true`).
  assert.equal(h.spawnCalls[0].file, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(h.spawnCalls[0].args, ['C:\\Users\\example-user\\app\\server.js']);
  assert.equal(h.spawnCalls[0].options.cwd, 'C:\\Users\\example-user\\app');
  // launch.env layers over the inherited environment (Node on win32 needs SystemRoot/PATH).
  assert.equal(h.spawnCalls[0].options.env.CTM_PORT, '3456');
  assert.equal(h.spawnCalls[0].options.env.CTM_HOST, '127.0.0.1');
  assert.equal(h.spawnCalls[0].options.env.PATH, process.env.PATH);
  assert.deepEqual(h.spawnCalls[0].options.stdio, ['ignore', 7, 7, 'ipc']);
  assert.equal(h.spawnCalls[0].options.detached, false);
  assert.equal(h.spawnCalls[0].options.windowsHide, true);

  h.spawnCalls[0].child.emit('exit', 42, null);
  assert.equal(h.spawnCalls.length, 2, 'exit 42 respawns with no delay');
  assert.equal(h.probes.launches, 2, 'the launch record is re-read for the respawn');
  assert.equal(h.supervisor.status().restarts, 1);
  assert.equal(h.supervisor.status().lastExitCode, 42);
});

test('a supervisor respawns the server after exactly 1,000 ms on any other exit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = supervisorHarness();
  await h.supervisor.start();

  h.spawnCalls[0].child.emit('exit', 1, null);
  assert.equal(h.spawnCalls.length, 1, 'a non-42 exit does not respawn immediately');
  t.mock.timers.tick(RESTART_DELAY_MS - 1);
  assert.equal(h.spawnCalls.length, 1, 'the respawn waits the full delay');
  t.mock.timers.tick(1);
  assert.equal(h.spawnCalls.length, 2, 'the respawn fires at exactly the delay');
  assert.equal(RESTART_DELAY_MS, 1000, 'the delay is the 1,000 ms start.sh uses');
  assert.equal(h.supervisor.status().restarts, 1);
  assert.equal(h.supervisor.status().lastExitCode, 1);
});

test('stop asks the server to shut down, kills after the grace, replies ok and exits 0', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = supervisorHarness();
  await h.supervisor.start();
  const child = h.spawnCalls[0].child;

  const stopping = h.probes.onFrame({ op: 'stop' }, replyInto(h.probes));
  assert.deepEqual(h.probes.shutdowns, [child.pid], 'stop sends the shutdown request first');
  assert.deepEqual(h.probes.killed, [], 'nothing is force-killed before the grace elapses');
  assert.deepEqual(h.probes.replies, [], 'the reply waits for the shutdown handoff');

  t.mock.timers.tick(STOP_GRACE_MS);
  await stopping;

  assert.equal(STOP_GRACE_MS, 10000, 'the grace is the seam HANDOFF_DEADLINE_MS');
  assert.deepEqual(h.probes.killed, [child.pid], 'the server process is force-killed after the grace');
  assert.deepEqual(h.probes.replies, [{ ok: true }], 'stop replies { ok: true }');
  assert.equal(h.probes.exitCode, 0, 'the supervisor exits 0');

  child.emit('exit', 0, null);
  assert.equal(h.spawnCalls.length, 1, 'a stopped supervisor never respawns');
});

test('restart asks the server to shut down, then the loop respawns it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = supervisorHarness();
  await h.supervisor.start();
  const child = h.spawnCalls[0].child;

  const restarting = h.probes.onFrame({ op: 'restart' }, replyInto(h.probes));
  assert.deepEqual(h.probes.shutdowns, [child.pid], 'restart sends the shutdown request first');
  t.mock.timers.tick(STOP_GRACE_MS);
  await restarting;
  assert.deepEqual(h.probes.killed, [child.pid], 'the server process is force-killed after the grace');
  assert.deepEqual(h.probes.replies, [{ ok: true }]);
  assert.equal(h.probes.exitCode, null, 'restart does not exit the supervisor');

  child.emit('exit', 0, null);
  t.mock.timers.tick(RESTART_DELAY_MS);
  assert.equal(h.spawnCalls.length, 2, 'the loop respawns after a restart');
  assert.equal(h.supervisor.status().restarts, 1);
});

test('status reports serverPid, startedAt, restarts and lastExitCode', async () => {
  const h = supervisorHarness();
  await h.supervisor.start();
  const first = h.spawnCalls[0].child;
  const reply = replyInto(h.probes);

  await h.probes.onFrame({ op: 'status' }, reply);
  assert.deepEqual(h.probes.replies.at(-1), {
    ok: true, serverPid: first.pid, startedAt: 1_700_000_000_000, restarts: 0, lastExitCode: null,
  });

  first.emit('exit', 42, null);
  await h.probes.onFrame({ op: 'status' }, reply);
  assert.deepEqual(h.probes.replies.at(-1), {
    ok: true, serverPid: h.spawnCalls[1].child.pid, startedAt: 1_700_000_000_000, restarts: 1, lastExitCode: 42,
  });
});

test('an unknown control op is refused, never acted on', async () => {
  const h = supervisorHarness();
  await h.supervisor.start();
  await h.probes.onFrame({ op: 'nope' }, replyInto(h.probes));
  assert.deepEqual(h.probes.replies, [{ ok: false, error: 'unknown supervisor op: nope' }]);
  assert.equal(h.spawnCalls.length, 1);
  assert.deepEqual(h.probes.shutdowns, []);
});

// ---------------------------------------------------------------------------------------------
// The platform-service record on win32 and its supervisor-backed restart/status.
// ---------------------------------------------------------------------------------------------

test('the win32 supervisor record names the task scheduler and dials its control endpoint', async () => {
  const record = planSupervisor({ platform: 'win32', label: 'ctm-fixture' });
  assert.deepEqual(record, {
    supported: true,
    platform: 'win32',
    method: 'task-scheduler',
    kind: 'task-scheduler',
    label: 'ctm-fixture',
    restart: 'supervisor',
  });

  // Darwin/linux keep their exact shapes; an unlabelled win32 call has no service to name.
  assert.deepEqual(planSupervisor({ platform: 'darwin' }), { supported: true, platform: 'darwin', method: 'launchd' });
  assert.deepEqual(planSupervisor({ platform: 'linux' }), { supported: true, platform: 'linux', method: 'systemd-user' });
  assert.equal(planSupervisor({ platform: 'win32' }).supported, false);

  // restart and status are control frames on launch.json.endpoint, never a signal.
  const dials = [];
  const dial = async (endpoint, frame) => {
    dials.push({ endpoint, frame });
    return { ok: true, serverPid: 4242, startedAt: 1, restarts: 0, lastExitCode: null };
  };
  const launch = baseLaunch();

  const status = await supervisorStatus(record, { dial, launch });
  assert.deepEqual(dials[0].frame, { op: 'status' });
  assert.equal(dials[0].endpoint, launch.endpoint, 'the frame is dialed on launch.json.endpoint');
  assert.equal(status.serverPid, 4242);

  await supervisorRestart(record, { dial, launch });
  assert.deepEqual(dials[1].frame, { op: 'restart' });

  await supervisorStop(record, { dial, launch });
  assert.deepEqual(dials[2].frame, { op: 'stop' });
});

test('readSupervisorLaunch resolves <home>\\.memda\\service\\<label>\\launch.json', async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, '.memda', 'service', 'ctm-fixture'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.memda', 'service', 'ctm-fixture', 'launch.json'), JSON.stringify({ schema: 1, node: 'n' }));
  assert.equal(supervisorLaunchPath('ctm-fixture', { homeDir: dir }), path.join(dir, '.memda', 'service', 'ctm-fixture', 'launch.json'));
  assert.deepEqual(await readSupervisorLaunch('ctm-fixture', { homeDir: dir }), { schema: 1, node: 'n' });
});
