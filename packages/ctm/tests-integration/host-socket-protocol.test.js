'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const test = require('node:test');
const { fork } = require('node:child_process');
const { stripVTControlCharacters } = require('node:util');

const { resolveRealNode } = require('../lib/real-node');
const { createFrameDecoder, encodeFrame, PROTOCOL_VERSION, FLOOR_VERSION, CONTROL_CONNECTION_ROLE } = require('../lib/host-control-protocol');
const { hashClosureFiles } = require('../lib/host-closure-hash');
const { createSessionHostManager } = require('../lib/session-host-manager');
const { listHostRecords, probeHostAlive, probeHostAliveDetailed } = require('../lib/host-registry');
const { waitFor: sharedWaitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');
const { execFileSync } = require('node:child_process');
const { sampleProcessBirth } = require('../lib/process-birth');
const { qualifiedRecoveryShutdown } = require('../lib/recovery-qualified-shutdown');
const { detachedFixtureNodeOptions } = require('../tests/helpers/detached-fixture-env');
const { assertHostClosureContract, assertHostClosureNegativeControls } = require('../tests/helpers/host-closure-contract');

async function startRecoveryNoticeSession(host, sessionId) {
  const nativeThreadId = '11111111-2222-4333-8444-555555555555';
  const signalPath = path.join(host.dataDir, `${sessionId}.signal`);
  const notice = 'This conversation is open in another app\nClose it there and press R to continue here.\n';
  const source = `process.on('SIGHUP', () => { require('node:fs').writeFileSync(${JSON.stringify(signalPath)}, 'SIGHUP'); process.exit(97); }); process.stdout.write(${JSON.stringify(notice)}); process.stdin.resume();`;
  host.client.send({ type: 'start', sessionId, cmd: process.execPath, args: ['-e', source, '--', 'resume', nativeThreadId], cwd: host.dataDir, env: process.env, cols: 120, rows: 30 });
  const started = await host.client.waitFor((frame) => frame.type === 'started' && frame.sessionId === sessionId);
  host.sessionPids.push(started.pid);
  await host.client.waitFor((frame) => frame.type === 'data' && frame.sessionId === sessionId && String(frame.data).includes('This conversation is open in another app'));
  const expectedProcess = await sharedWaitFor(async () => {
    const sampled = await sampleProcessBirth(started.pid);
    return sampled.state === 'alive' ? sampled : false;
  }, { label: 'live recovery fixture incarnation' });
  assert.equal(expectedProcess.nativeThreadId, nativeThreadId);
  return { sessionId, nativeThreadId, expectedProcess, signalPath };
}

test('qualified recovery shutdown denies absent controller authority before reading evidence', async () => {
  const replies = [];
  await qualifiedRecoveryShutdown({ sessionId: 'target', requestId: 'no-authority' }, {
    getState: () => assert.fail('authority must precede session lookup'),
    readViewport: async () => assert.fail('authority must precede viewport evidence'),
    sampleProcess: async () => assert.fail('authority must precede kernel evidence'),
    shutdown: async () => assert.fail('no signal without controller authority'),
    reply: (message) => replies.push(message),
  });
  assert.equal(replies[0]?.reason, 'controller-required');
});

for (const role of ['before-hello', 'probe', 'superseded', 'ipc', 'current']) test(`real pooled recovery mutation requires current socket controller: ${role}`, async (t) => {
  const host = await startHandoffPool(t, `recovery-${role}`);
  const target = await startRecoveryNoticeSession(host, `recovery-${role}`);
  const requestId = `request-${role}`;
  let sender = host.client;
  if (role === 'before-hello' || role === 'probe') sender = await dialControl(t, host.socketPath, 'non-controller socket');
  if (role === 'probe') {
    sender.send({ type: 'hello', connectionRole: 'probe', serverBootId: 'probe', lastSeq: 0 });
    await sender.waitFor((frame) => frame.type === 'state');
  }
  if (role === 'superseded') {
    const successor = await dialControl(t, host.socketPath, 'replacement controller');
    successor.send({ type: 'hello', connectionRole: 'controller', serverBootId: 'replacement-controller', lastSeq: 0 });
    await successor.waitFor((frame) => frame.type === 'state');
  }
  const message = { type: 'recover-shutdown-session', ...target, requestId };
  const result = role === 'ipc'
    ? waitForEvent(host.child, 'message', (frame) => frame.requestId === requestId)
    : sender.waitFor((frame) => frame.requestId === requestId);
  if (role === 'ipc') host.child.send(message); else sender.send(message);
  const received = await result;
  const reply = Array.isArray(received) ? received[0] : received;
  if (role === 'current') {
    assert.equal(reply.type, 'recovery-shutdown-ack');
    await sharedWaitFor(async () => (await sampleProcessBirth(target.expectedProcess.pid)).state === 'dead', { label: 'qualified fixture retirement' });
    assert.equal(fs.readFileSync(target.signalPath, 'utf8'), 'SIGHUP');
  } else {
    assert.equal(reply.type, 'recovery-shutdown-rejected');
    assert.equal(reply.reason, 'controller-required');
    assert.equal((await sampleProcessBirth(target.expectedProcess.pid)).birth, target.expectedProcess.birth);
    assert.equal(fs.existsSync(target.signalPath), false, 'rejected controllers send no provider signal');
  }
});

for (const phase of ['viewport', 'kernel']) test(`real pooled recovery rechecks controller ownership after ${phase} await`, async (t) => {
  const host = await startHandoffPool(t, `recovery-race-${phase}`, '../tests/helpers/recovery-authority-barrier-host.js');
  const configured = waitForEvent(host.child, 'message', (frame) => frame.type === 'recovery-test-phase-ack');
  host.child.send({ type: 'recovery-test-phase', phase }); await configured;
  const target = await startRecoveryNoticeSession(host, `race-${phase}`);
  const requestId = `request-${phase}`;
  const held = waitForEvent(host.child, 'message', (frame) => frame.type === 'recovery-test-held' && frame.requestId === requestId);
  host.client.send({ type: 'recover-shutdown-session', ...target, requestId });
  await held;
  const successor = await dialControl(t, host.socketPath, 'new controller during evidence await');
  successor.send({ type: 'hello', connectionRole: 'controller', serverBootId: 'replacement-controller', lastSeq: 0 });
  await successor.waitFor((frame) => frame.type === 'state');
  host.child.send({ type: 'recovery-test-release', requestId });
  const reply = await host.client.waitFor((frame) => frame.requestId === requestId);
  assert.equal(reply.type, 'recovery-shutdown-rejected');
  assert.equal(reply.reason, 'controller-changed');
  assert.equal((await sampleProcessBirth(target.expectedProcess.pid)).birth, target.expectedProcess.birth);
  assert.equal(fs.existsSync(target.signalPath), false, 'ownership change sends no provider signal');
});

function tmpDataDir(prefix) {
  // Unix domain socket paths are capped (sun_path, ~104 bytes on macOS).
  // These tests nest a control socket several directories deep under the
  // tmp root, so use '/tmp' directly rather than os.tmpdir() -- on macOS
  // os.tmpdir() resolves to a long per-user /var/folders/... path that can
  // push a nested .sock path over the limit (observed: EINVAL from listen()).
  return fs.mkdtempSync(path.join('/tmp', prefix));
}

// Thin client for the control socket: hello()s automatically registers the
// connection as active; frames() collects parsed messages so tests can
// assert on them without hand-rolling frame decoding per test.
//
// A frame wait ends only on the frame or a terminal event: the socket closing or erroring
// rejects every pending (and later) wait at once with a label. The sole timer is the file's
// hang guard (tools/wait-for.js hangGuardMsFor), never a verdict.
function connectControlClient(socketPath) {
  const conn = net.createConnection(socketPath);
  const frames = [];
  const waiters = [];
  let ended = null;
  const endWaiters = (why) => {
    if (ended === null) ended = why;
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`control socket ${ended} before the awaited frame arrived: ${waiter.predicate}; last frames=${JSON.stringify(frames.slice(-4)).slice(-1500)}`));
    }
  };
  const decoder = createFrameDecoder({
    onFrame: (msg) => {
      frames.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(msg)) {
          const [waiter] = waiters.splice(i, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        }
      }
    },
    onError: () => { try { conn.destroy(); } catch { /* expected: already gone */ } },
  });
  conn.on('data', (chunk) => decoder.push(chunk));
  conn.on('error', (error) => endWaiters(`errored (${error && error.code ? error.code : error && error.message})`));
  conn.on('close', () => endWaiters('closed'));
  return {
    conn,
    frames,
    send(obj) { conn.write(encodeFrame(obj)); },
    waitFor(predicate) {
      const already = frames.find(predicate);
      if (already) return Promise.resolve(already);
      if (ended !== null) return Promise.reject(new Error(`control socket ${ended} before the awaited frame arrived: ${predicate}`));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = waiters.findIndex((w) => w.predicate === predicate);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error(`hang guard expired waiting for control frame: ${predicate}`));
        }, hangGuardMsFor());
        waiters.push({ predicate, resolve, reject, timer });
      });
    },
  };
}

// Waits for `eventName` (matching `predicate`). The sole timer is the file's hang guard; for a
// child process, its exit is terminal and rejects a pending non-exit wait at once with a label.
function waitForEvent(emitter, eventName, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const watchExit = eventName !== 'exit' && typeof emitter.pid === 'number';
    const cleanup = () => {
      clearTimeout(timer);
      emitter.off(eventName, onEvent);
      if (watchExit) emitter.off('exit', onExit);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`hang guard expired waiting for ${eventName}`)); }, hangGuardMsFor());
    const onExit = (code, signal) => { cleanup(); reject(new Error(`child exited (code=${code} signal=${signal}) while waiting for ${eventName}`)); };
    const onEvent = (...args) => {
      if (!predicate(...args)) return;
      cleanup();
      resolve(args.length > 1 ? args : args[0]);
    };
    emitter.on(eventName, onEvent);
    if (watchExit) emitter.on('exit', onExit);
  });
}

function writeScopedChmodFailurePreload(root) {
  const preloadPath = path.join(root, 'fail-exact-chmod.cjs');
  fs.writeFileSync(preloadPath, [
    "'use strict';",
    "const fs = require('node:fs');",
    'const target = process.env.CTM_TEST_CHMOD_FAIL_TARGET;',
    'const originalChmodSync = fs.chmodSync;',
    'fs.chmodSync = function chmodSyncWithExactFailure(candidate, ...args) {',
    "  if (candidate === target) { const error = new Error('test-owned chmod failure'); error.code = 'EACCES'; throw error; }",
    '  return originalChmodSync.call(this, candidate, ...args);',
    '};',
    '',
  ].join('\n'));
  return preloadPath;
}

function startHostWithScopedChmodFailure(t, { workerFile, role, failureTarget }) {
  const root = tmpDataDir('ctm-chmod-ready-');
  const socketDir = path.join(root, 'socket-dir');
  const socketPath = path.join(socketDir, 'host.sock');
  const preloadPath = writeScopedChmodFailurePreload(root);
  const target = failureTarget === 'directory' ? socketDir : socketPath;
  const messages = [];
  let exit = null;
  const child = fork(path.join(__dirname, '..', 'workers', workerFile), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: {
      ...process.env,
      CTM_HOST_CONTROL_SOCKET: socketPath,
      CTM_PROCESS_ROLE: role,
      CTM_TEST_CHMOD_FAIL_TARGET: target,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require=${preloadPath}`].filter(Boolean).join(' '),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.on('message', (message) => messages.push(message));
  child.once('exit', (code, signal) => { exit = { code, signal }; });
  t.after(async () => {
    if (!exit) {
      const exited = waitForEvent(child, 'exit');
      try { sigkillSessionHost(child); } catch { /* expected: child may have exited */ }
      await exited;
    }
    await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
  });
  return { child, messages, getExit: () => exit };
}

test('control socket permission failure prevents ready for dedicated and pooled hosts', async (t) => {
  const cases = [
    { name: 'dedicated socket chmod', workerFile: 'session-host-process.js', role: 'ctm-session-host', failureTarget: 'socket' },
    { name: 'dedicated directory chmod', workerFile: 'session-host-process.js', role: 'ctm-session-host', failureTarget: 'directory' },
    { name: 'pooled socket chmod', workerFile: 'session-host-pool-process.js', role: 'ctm-session-host-pool', failureTarget: 'socket' },
    { name: 'pooled directory chmod', workerFile: 'session-host-pool-process.js', role: 'ctm-session-host-pool', failureTarget: 'directory' },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const host = startHostWithScopedChmodFailure(t, scenario);
      await sharedWaitFor(
        () => host.messages.find((message) => message?.type === 'ready') || host.getExit(),
        { intervalMs: 25, label: `${scenario.name} ready or exit` },
      );
      assert.equal(
        host.messages.some((message) => message?.type === 'ready'),
        false,
        `${scenario.name} must not report ready when its test-owned permission boundary fails`,
      );
      await sharedWaitFor(() => host.getExit(), {
        intervalMs: 25, label: `${scenario.name} permission-failure exit`,
      });
      const failure = host.messages.find((message) => message?.type === 'host-error');
      assert.equal(failure?.code, scenario.failureTarget === 'directory' ? 'control_socket_dir_failed' : 'control_socket_chmod_failed');
      assert.match(failure?.message || '', /test-owned chmod failure/);
      assert.equal(typeof host.getExit().code, 'number', `${scenario.name} must exit with a code`);
      assert.notEqual(host.getExit().code, 0, `${scenario.name} must terminate nonzero after permission failure`);
      assert.equal(host.getExit().signal, null, `${scenario.name} must exit rather than receive a signal`);
    });
  }
});

test('IPC-only hosts retain their ready payloads', async (t) => {
  const cases = [
    { name: 'dedicated', workerFile: 'session-host-process.js', role: 'ctm-session-host', expected: { type: 'ready' } },
    { name: 'pooled', workerFile: 'session-host-pool-process.js', role: 'ctm-session-host-pool', expected: { type: 'ready', pid: 'number' } },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const messages = [];
      let exit = null;
      const child = fork(path.join(__dirname, '..', 'workers', scenario.workerFile), [], {
        cwd: path.join(__dirname, '..'),
        execPath: resolveRealNode(),
        env: { ...process.env, CTM_PROCESS_ROLE: scenario.role, CTM_HOST_CONTROL_SOCKET: '' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.on('message', (message) => messages.push(message));
      child.once('exit', (code, signal) => { exit = { code, signal }; });
      t.after(async () => {
        if (!exit) {
          const exited = waitForEvent(child, 'exit');
          try { sigkillSessionHost(child); } catch { /* expected: child may have exited */ }
          await exited;
        }
      });
      const ready = await sharedWaitFor(
        () => messages.find((message) => message?.type === 'ready'),
        { intervalMs: 25, label: `${scenario.name} IPC-only ready` },
      );
      assert.equal(ready.type, scenario.expected.type);
      // Ready also carries the host's closureHash (the manager records it in the registry).
      assert.match(ready.closureHash, /^[0-9a-f]{64}$/);
      const { closureHash, ...readyRest } = ready;
      if (scenario.expected.pid === 'number') assert.deepEqual(readyRest, { type: 'ready', pid: child.pid });
      else assert.deepEqual(readyRest, scenario.expected);
    });
  }
});

test('control socket: hello/state/snapshot, start+echo over the socket, and fuzz resilience (pool host)', async (t) => {
  const dataDir = tmpDataDir('ctm-host-socket-test-');
  const socketPath = path.join(dataDir, 'pool-test.sock');
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });

  const child = fork(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: { ...process.env, CTM_HOST_CONTROL_SOCKET: socketPath, CTM_PROCESS_ROLE: 'ctm-session-host-pool' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForEvent(child, 'message', (msg) => msg?.type === 'ready');
  // Ready is emitted only after the worker has bound and permissioned its
  // control socket; no wall-clock startup delay is needed before dialing.

  const clientA = connectControlClient(socketPath);
  t.after(() => { try { clientA.conn.destroy(); } catch { /* expected */ } });

  await new Promise((resolve, reject) => {
    clientA.conn.once('connect', resolve);
    clientA.conn.once('error', reject);
  });

  clientA.send({ type: 'hello', serverBootId: 'test-boot', lastSeq: 0 });
  const state = await clientA.waitFor((m) => m.type === 'state');
  assert.deepEqual(state.sessions, []);

  const sessionId = `sock-test-${Date.now()}`;
  clientA.send({
    type: 'start',
    sessionId,
    cmd: '/bin/cat',
    args: [],
    cwd: '/tmp',
    env: { ...process.env, CTM_MODEL_PROCESS_GENERATION: '12345', CODEX_HOME: '/routed/codex', OPENCODE_DATA_DIR: '/routed/opencode', API_KEY: 'never-forward-this-secret' },
    cols: 40,
    rows: 8,
  });
  const started = await clientA.waitFor((m) => m.type === 'started' && m.sessionId === sessionId);
  assert.equal(started.modelProcessGeneration, 12345, JSON.stringify(started));
  assert.deepEqual(started.modelStorageRoots, { ...(process.env.HOME ? { HOME: process.env.HOME } : {}), CODEX_HOME: '/routed/codex', OPENCODE_DATA_DIR: '/routed/opencode', ...(process.env.XDG_DATA_HOME ? { XDG_DATA_HOME: process.env.XDG_DATA_HOME } : {}) });
  assert.equal(JSON.stringify(started).includes('never-forward-this-secret'), false);

  clientA.send({ type: 'input', sessionId, data: 'hello-over-socket\n' });
  await clientA.waitFor(
    (m) => m.type === 'data' && m.sessionId === sessionId && String(m.data).includes('hello-over-socket'),
  );

  // Fuzz: truncated frame. Open a fresh connection, write a length
  // prefix that promises more bytes than we ever send, then destroy it from
  // our side -- the decoder just waits for more data that never comes; the
  // point is the HOST never throws/crashes and the PTY keeps running.
  const truncConn = net.createConnection(socketPath);
  await new Promise((resolve, reject) => {
    truncConn.once('connect', resolve);
    truncConn.once('error', reject);
  });
  const truncHeader = Buffer.alloc(4);
  truncHeader.writeUInt32LE(100, 0);
  truncConn.write(Buffer.concat([truncHeader, Buffer.from('short')]));
  truncConn.destroy();

  // Fuzz: oversized frame (> 8 MiB) must destroy that connection only.
  const oversizeConn = net.createConnection(socketPath);
  const oversizeClosed = new Promise((resolve) => oversizeConn.once('close', resolve));
  await new Promise((resolve, reject) => {
    oversizeConn.once('connect', resolve);
    oversizeConn.once('error', reject);
  });
  const oversizeHeader = Buffer.alloc(4);
  oversizeHeader.writeUInt32LE(9 * 1024 * 1024, 0);
  oversizeConn.write(oversizeHeader);
  await oversizeClosed;

  // Fuzz: garbage bytes (valid-looking length prefix, unparseable JSON
  // body) must also destroy that connection only.
  const garbageConn = net.createConnection(socketPath);
  const garbageClosed = new Promise((resolve) => garbageConn.once('close', resolve));
  await new Promise((resolve, reject) => {
    garbageConn.once('connect', resolve);
    garbageConn.once('error', reject);
  });
  const garbageBody = Buffer.from([0x00, 0xff, 0x13, 0x37, 0x00, 0xde, 0xad]);
  const garbageHeader = Buffer.alloc(4);
  garbageHeader.writeUInt32LE(garbageBody.length, 0);
  garbageConn.write(Buffer.concat([garbageHeader, garbageBody]));
  await garbageClosed;

  // Host + PTY must have survived every fuzz connection: a brand-new second
  // connection can still hello and the PTY still echoes.
  const clientB = connectControlClient(socketPath);
  t.after(() => { try { clientB.conn.destroy(); } catch { /* expected */ } });
  await new Promise((resolve, reject) => {
    clientB.conn.once('connect', resolve);
    clientB.conn.once('error', reject);
  });
  clientB.send({ type: 'hello', serverBootId: 'test-boot-2', lastSeq: 0 });
  const stateB = await clientB.waitFor((m) => m.type === 'state');
  assert.equal(stateB.sessions.length, 1);
  assert.equal(stateB.sessions[0].sessionId, sessionId);
  assert.equal(stateB.sessions[0].phase, 'running');
  assert.equal(stateB.sessions[0].modelProcessGeneration, 12345);
  assert.deepEqual(stateB.sessions[0].modelStorageRoots, started.modelStorageRoots);
  assert.equal(JSON.stringify(stateB).includes('never-forward-this-secret'), false);
  assert.equal('env' in stateB.sessions[0], false, 'hello state exposes only the curated generation value');

  // clientB is now the active connection (most-recent hello) -- it should
  // get the snapshot for the existing session, and see live data.
  const snapshot = await clientB.waitFor((m) => m.type === 'snapshot' && m.sessionId === sessionId);
  assert.match(snapshot.data, /hello-over-socket/);

  clientB.send({ type: 'input', sessionId, data: 'still-alive\n' });
  await clientB.waitFor(
    (m) => m.type === 'data' && m.sessionId === sessionId && String(m.data).includes('still-alive'),
  );

  clientB.send({ type: 'shutdown', sessionId });
  await clientB.waitFor((m) => m.type === 'exit' && m.sessionId === sessionId);
});

test('dedicated host carries model process generation from start env into hello state and keeps its PTY live', async (t) => {
  const dataDir = tmpDataDir('ctm-dedicated-generation-');
  const socketPath = path.join(dataDir, 'dedicated.sock');
  const child = fork(path.join(__dirname, '..', 'workers', 'session-host-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: { ...process.env, CTM_HOST_CONTROL_SOCKET: socketPath, CTM_PROCESS_ROLE: 'ctm-session-host' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: dedicated worker may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });
  await waitForEvent(child, 'message', (message) => message?.type === 'ready');
  const sessionId = 'dedicated-generation-session';
  child.send({ type: 'start', sessionId, cmd: '/bin/cat', args: [], cwd: '/tmp',
    env: { ...process.env, CTM_MODEL_PROCESS_GENERATION: '12345' }, cols: 40, rows: 8 });
  const [started] = await waitForEvent(child, 'message', (message) => message?.type === 'started' && message.sessionId === sessionId);
  assert.equal(started.modelProcessGeneration, 12345);

  const client = connectControlClient(socketPath);
  t.after(() => { try { client.conn.destroy(); } catch { /* expected */ } });
  await new Promise((resolve, reject) => {
    client.conn.once('connect', resolve);
    client.conn.once('error', reject);
  });
  client.send({ type: 'hello', connectionRole: 'controller', serverBootId: 'generation-controller', lastSeq: 0 });
  const state = await client.waitFor((message) => message.type === 'state');
  assert.equal(state.sessions[0].modelProcessGeneration, 12345);
  assert.equal('env' in state.sessions[0], false);
  client.send({ type: 'input', sessionId, data: 'generation-pty-live\n' });
  await client.waitFor((message) => message.type === 'data' && String(message.data).includes('generation-pty-live'));
  client.send({ type: 'shutdown', sessionId });
  await waitForEvent(child, 'message', (message) => message?.type === 'shutdown-ack' && message.sessionId === sessionId);
  await waitForEvent(child, 'exit');
});

// The manager's writeHostRecord() -- the thing that
// normally mkdirs session-hosts/ -- only runs after this process's 'ready',
// which is AFTER this test's socket already needs to exist. On a fresh data
// dir (nothing has ever mkdir'd it) the worker itself must create its own
// socket directory before calling listen(), or listen() fails ENOENT and the
// socket silently never exists.
//
// (security review): also asserts the dir/socket permissions the worker
// tightens once listening -- 0700 dir, 0600 socket, filesystem-only access
// control (no token/handshake auth) for this local single-user daemon.
test('control socket binds on a fresh (never-created) data dir, with tightened permissions', async (t) => {
  // Unix socket paths are length-capped (sun_path, ~104 bytes on macOS) --
  // keep this short: one nested "never-created" dir plus session-hosts/.
  const root = tmpDataDir('ctm-fresh-');
  const freshDataDir = path.join(root, 'nc');
  const socketDir = path.join(freshDataDir, 'session-hosts');
  const socketPath = path.join(socketDir, 'p.sock');
  assert.equal(fs.existsSync(freshDataDir), false, 'precondition: dir must not exist yet');

  const child = fork(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: { ...process.env, CTM_HOST_CONTROL_SOCKET: socketPath, CTM_PROCESS_ROLE: 'ctm-session-host-pool' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(root, { recursive: true, force: true }).catch(() => {});
  });

  await waitForEvent(child, 'message', (msg) => msg?.type === 'ready');
  assert.ok(fs.existsSync(socketPath), 'ready control socket must exist on a fresh data dir');

  assert.equal(fs.statSync(socketDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(socketPath).mode & 0o777, 0o600);

  const client = connectControlClient(socketPath);
  t.after(() => { try { client.conn.destroy(); } catch { /* expected */ } });
  await new Promise((resolve, reject) => {
    client.conn.once('connect', resolve);
    client.conn.once('error', reject);
  });
  client.send({ type: 'hello', serverBootId: 'fresh-dir-test', lastSeq: 0 });
  const state = await client.waitFor((m) => m.type === 'state');
  assert.deepEqual(state.sessions, []);
});

test('registry record appears on dedicated host start and disappears on terminate', async () => {
  const dataDir = tmpDataDir('ctm-host-registry-manager-test-');
  const manager = createSessionHostManager({
    workerPath: path.join(__dirname, '..', 'workers', 'session-host-process.js'),
    logger: { log() {}, warn() {} },
    dataDir,
  });
  const sessionId = `registry-dedicated-${Date.now()}`;
  try {
    const host = manager.createPty({
      sessionId,
      cmd: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      cwd: '/tmp',
      env: process.env,
      cols: 40,
      rows: 8,
    });
    await waitForEvent(host._events, 'started');

    let records = await sharedWaitFor(async () => {
      const found = await listHostRecords(dataDir);
      return found.length ? found : false;
    }, { intervalMs: 50, label: 'host registry record' });
    assert.equal(records.length, 1);
    assert.equal(records[0].hostId, sessionId);
    assert.equal(records[0].kind, 'dedicated');
    assert.deepEqual(records[0].sessionIds, [sessionId]);
    assert.ok(records[0].socketPath);
    // A flake seen in a rerun: the registry record can appear before the worker's
    // own chmod(0600) on the control socket lands (the record write and the chmod are
    // not the same atomic step), so a one-shot stat right after the record shows up
    // could observe the pre-chmod default mode. Poll for the tightened mode within the
    // same budget already spent above, instead of asserting once.
    await sharedWaitFor(() => (fs.statSync(records[0].socketPath).mode & 0o777) === 0o600, {
      intervalMs: 50, label: 'control socket mode 0600',
    });
    assert.equal(fs.statSync(records[0].socketPath).mode & 0o777, 0o600,
      'dedicated host readiness is emitted after its control socket is permissioned');

    await host.terminate();
    const after = await sharedWaitFor(async () => {
      const current = await listHostRecords(dataDir);
      return current.length === 0 ? current : null;
    }, { intervalMs: 50, label: 'host registry record removed after terminate' });
    assert.equal(after.length, 0);
  } finally {
    await manager.terminateAll();
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }
});

// probeHostAliveDetailed reasons.
let probeDir;
const probeServers = [];

function startFakeProbeHost(name, onHello) {
  const socketPath = path.join(probeDir, `${name}.sock`);
  const server = net.createServer((conn) => {
    const decoder = createFrameDecoder({ onFrame: (msg) => { if (msg && msg.type === 'hello') onHello(conn); }, onError: () => {} });
    conn.on('data', (c) => decoder.push(c));
    conn.on('error', () => {});
  });
  probeServers.push(server);
  return new Promise((resolve) => server.listen(socketPath, () => resolve(socketPath)));
}

test.describe('probeHostAliveDetailed reasons', () => {
  test.before(() => { probeDir = tmpDataDir('hpr-'); });
  test.after(() => {
    for (const s of probeServers) s.close();
    fs.rmSync(probeDir, { recursive: true, force: true });
  });

  // Compatibility is the closure content hash + floor version. The fake host reports the
  // same file list as the disk, so the disk hash equals hashClosureFiles(files).
  const closureFiles = ['packages/ctm/lib/host-closure-hash.js', 'packages/ctm/lib/host-registry.js'];
  const diskHash = hashClosureFiles(closureFiles);
  const stateFrame = (over = {}) => encodeFrame({ type: 'state', protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION, closureHash: diskHash, closureFiles, ...over });

  test('upgrade-pending: a different closureHash is still alive', async () => {
    const socketPath = await startFakeProbeHost('up', (c) => c.write(stateFrame({ closureHash: 'f'.repeat(64) })));
    const r = await probeHostAliveDetailed({ pid: process.pid, socketPath }, { dialTimeoutMs: hangGuardMsFor() });
    assert.strictEqual(r.alive, true);
    assert.strictEqual(r.reason, 'upgrade-pending');
    assert.strictEqual(r.upgrade, 'closure');
    assert.strictEqual(r.diskClosureHash, diskHash);
    assert.strictEqual(await probeHostAlive({ pid: process.pid, socketPath }, { dialTimeoutMs: hangGuardMsFor() }), true);
  });

  test('floor-version-mismatch', async () => {
    const socketPath = await startFakeProbeHost('floor', (c) => c.write(stateFrame({ floorVersion: FLOOR_VERSION + 1 })));
    const r = await probeHostAliveDetailed({ pid: process.pid, socketPath }, { dialTimeoutMs: hangGuardMsFor() });
    assert.deepStrictEqual(r, { alive: false, reason: 'floor-version-mismatch' });
    assert.strictEqual(await probeHostAlive({ pid: process.pid, socketPath }, { dialTimeoutMs: hangGuardMsFor() }), false);
  });

  test('host-closure-missing: a legacy host sent no closureHash', async () => {
    const socketPath = await startFakeProbeHost('pre', (c) => c.write(stateFrame({ closureHash: undefined })));
    const r = await probeHostAliveDetailed({ pid: process.pid, socketPath }, { dialTimeoutMs: hangGuardMsFor() });
    assert.deepStrictEqual(r, { alive: false, reason: 'host-closure-missing' });
  });

  test('compatible', async () => {
    const socketPath = await startFakeProbeHost('ok', (c) => c.write(stateFrame()));
    const r = await probeHostAliveDetailed({ pid: process.pid, socketPath }, { dialTimeoutMs: hangGuardMsFor() });
    assert.deepStrictEqual(r, { alive: true, reason: 'compatible' });
    assert.strictEqual(await probeHostAlive({ pid: process.pid, socketPath }, { dialTimeoutMs: hangGuardMsFor() }), true);
  });

  test('bad-state-reply', async () => {
    const socketPath = await startFakeProbeHost('bad', (c) => c.write(encodeFrame({ type: 'nope' })));
    const r = await probeHostAliveDetailed({ pid: process.pid, socketPath }, { dialTimeoutMs: hangGuardMsFor() });
    assert.deepStrictEqual(r, { alive: false, reason: 'bad-state-reply' });
  });

  test('dial-timeout when the server never replies', async () => {
    const socketPath = await startFakeProbeHost('mute', () => {});
    /* timing-keep: one-sided; the mute fake host never writes a state frame, so only the dial timer can end the probe */
    const r = await probeHostAliveDetailed({ pid: process.pid, socketPath }, { dialTimeoutMs: 100 });
    assert.deepStrictEqual(r, { alive: false, reason: 'dial-timeout' });
  });

  // dialTimeoutMs 0 arms no timer -- the probe ends only on the host's frame. The default
  // (undefined) still arms the 500 ms timer (production default byte-identical).
  test('dialTimeoutMs 0 is no deadline: still pending after 10x the default, completes on the frame', async (t) => {
    let hello; const helloSeen = new Promise((resolve) => { hello = resolve; });
    let hostConn;
    const socketPath = await startFakeProbeHost('nodeadline', (c) => { hostConn = c; hello(); });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result = null;
    const probe = probeHostAliveDetailed({ pid: process.pid, socketPath }, { dialTimeoutMs: 0 }).then((r) => { result = r; });
    await helloSeen;
    t.mock.timers.tick(10 * 500);
    await new Promise(setImmediate);
    assert.strictEqual(result, null, 'no timer was armed, so nothing can end the probe but a frame');
    hostConn.write(stateFrame());
    await probe;
    assert.deepStrictEqual(result, { alive: true, reason: 'compatible' });
  });

  test('dialTimeoutMs default stays 500 ms', async (t) => {
    let hello; const helloSeen = new Promise((resolve) => { hello = resolve; });
    const socketPath = await startFakeProbeHost('defaultdeadline', () => hello());
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const probe = probeHostAliveDetailed({ pid: process.pid, socketPath });
    await helloSeen;
    t.mock.timers.tick(499);
    t.mock.timers.tick(1);
    assert.deepStrictEqual(await probe, { alive: false, reason: 'dial-timeout' });
  });

  test('dial-error when nothing listens', async () => {
    const r = await probeHostAliveDetailed({ pid: process.pid, socketPath: path.join(probeDir, 'missing.sock') }, { dialTimeoutMs: hangGuardMsFor() });
    assert.deepStrictEqual(r, { alive: false, reason: 'dial-error' });
  });

  test('pid-dead and no-socket-path', async () => {
    assert.deepStrictEqual(await probeHostAliveDetailed({ pid: 2 ** 22 + 12345, socketPath: 'x' }), { alive: false, reason: 'pid-dead' });
    assert.deepStrictEqual(await probeHostAliveDetailed({ pid: process.pid, socketPath: '' }), { alive: false, reason: 'no-socket-path' });
    assert.strictEqual(await probeHostAlive(null), false);
  });
});

// The host's loaded set is frozen at startup, so its closureHash describes the code it runs.
function readClosureState(socketPath) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('hang guard expired waiting for state')), hangGuardMsFor());
    const conn = net.createConnection(socketPath);
    const decoder = createFrameDecoder({
      onFrame: (msg) => { if (msg && msg.type === 'state') { clearTimeout(timer); conn.destroy(); resolve(msg); } },
      onError: reject,
    });
    conn.on('data', (c) => decoder.push(c));
    conn.on('error', reject);
    conn.on('close', () => { clearTimeout(timer); reject(new Error('control socket closed before state')); });
    conn.on('connect', () => conn.write(encodeFrame({
      type: 'hello', serverBootId: 'closure-frozen-test', connectionRole: CONTROL_CONNECTION_ROLE.PROBE, lastSeq: 0,
      protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION,
    })));
  });
}

test('pool host reports a closure hash that matches disk and loads nothing after ready', async () => {
  const tmp = fs.mkdtempSync(path.join('/tmp', 'ctm-closure-frozen-'));
  const recordFile = path.join(tmp, 'cache-sizes.json');
  const socketPath = path.join(tmp, 'h.sock');
  const child = fork(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), [], {
    cwd: path.resolve(__dirname, '..'),
    execPath: resolveRealNode(),
    execArgv: ['-r', path.join(__dirname, '..', 'tests', 'helpers', 'require-cache-recorder.js')],
    env: {
      ...process.env,
      CTM_HOST_CONTROL_SOCKET: socketPath,
      CTM_HOST_SNAPSHOT_DIR: tmp,
      CTM_DATA_DIR: tmp,
      CTM_HOST_POOL_EMPTY_EXIT_MS: '0',
      TEST_CACHE_RECORD_FILE: recordFile,
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('hang guard expired: host never sent ready')), hangGuardMsFor());
      child.on('message', (m) => { if (m && m.type === 'ready') { clearTimeout(timer); resolve(); } });
      child.once('exit', () => reject(new Error('host exited before ready')));
    });
    const state = await readClosureState(socketPath);
    // The state-assertion group lives in tests/helpers/host-closure-contract.js (this file is frozen
    // by lint/file-size-freeze.json); it keeps every check at full strength.
    assertHostClosureContract(state);
    assertHostClosureNegativeControls(state);
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
  try {
    const sizes = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
    assert.deepEqual(sizes.map((r) => r.label), ['ready', 'sigterm']);
    assert.equal(sizes[1].size, sizes[0].size, 'nothing may be lazily required after ready');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Restart/resume: host handoff primitive. No wall-clock assertions:
// the shell blocks on marker files the test touches, so ordering is by events, never by sleeps.
// ---------------------------------------------------------------------------------------------
const { writeHandoffManifest, readHandoffManifest } = require('../lib/host-handoff');
const { HOST_HANDOFF_EXIT_CODE } = require('../lib/host-control-protocol');

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function dialControl(t, socketPath, label) {
  const client = await sharedWaitFor(async () => {
    const c = connectControlClient(socketPath);
    const ok = await new Promise((resolve) => { c.conn.once('connect', () => resolve(true)); c.conn.once('error', () => resolve(false)); });
    if (ok) return c;
    c.conn.destroy();
    return null;
  }, { intervalMs: 50, label });
  t.after(() => { try { client.conn.destroy(); } catch { /* expected: already gone */ } });
  return client;
}

async function startHandoffPool(t, tag, workerFile = 'session-host-pool-process.js') {
  const dataDir = tmpDataDir(`ctm-ho-${tag}-`);
  const socketPath = path.join(dataDir, 'old.sock');
  const logFd = fs.openSync(path.join(dataDir, 'host.log'), 'a');
  const child = fork(path.join(__dirname, '..', 'workers', workerFile), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: {
      ...process.env,
      CTM_HOST_CONTROL_SOCKET: socketPath,
      // This fixture host is the spawn boundary a handoff successor inherits from: lib/host-handoff.js
      // starts it detached with the host's own environment, so it is re-parented the moment the old
      // host exits 90 -- which tests/env-guard.js's parent-death watchdog reads as an orphan. The
      // env-guard preload is therefore dropped HERE and only here; the network guard and the exit
      // tripwire stay (shared helper: tests/helpers/detached-fixture-env.js).
      NODE_OPTIONS: detachedFixtureNodeOptions(),
      // Spelled out per worker, because tests/env-guard.js is no longer loaded in this child to
      // strip it: the fixture hands over exactly the role the worker itself would default to.
      CTM_PROCESS_ROLE: workerFile === 'session-host-process.js' ? 'ctm-session-host' : 'ctm-session-host-pool',
    },
    stdio: ['ignore', logFd, logFd, 'ipc'],
  });
  fs.closeSync(logFd);
  // `state` is the one object the tests mutate (host.successorPid = ...,
  // host.sessionPids.push(...)) and the one this hook reads; returning a copy
  // left successorPid at 0 here, so every handoff successor (and its PTY
  // sessions) outlived the file and kept writing under the fixture's
  // CTM_DATA_DIR while the launcher was removing it.
  const state = { child, dataDir, socketPath, exit: null, successorPid: 0, sessionPids: [] };
  // Leak guard (bottom of file): a marker process is ours iff its argv embeds this run's dataDir.
  runDataDirs.add(dataDir);
  child.once('exit', (code, signal) => { state.exit = { code, signal }; });
  let client = null; // declared before the hook: a host that never becomes ready must fail on its own timeout, not a hook TDZ error
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may have exited (handoff release) */ }
    const orphans = [state.successorPid, ...state.sessionPids].filter(Boolean);
    for (const pid of orphans) { try { process.kill(pid, 'SIGKILL'); } catch { /* expected: already gone */ } } // host-kill: mixed list -- handoff successor hosts AND their PTY session pids, not one receiver
    await sharedWaitFor(() => ((state.exit || child.exitCode !== null || child.signalCode !== null) && orphans.every((pid) => !isAlive(pid)) ? true : null),
      { intervalMs: 50, label: 'handoff fixture processes gone' });
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });
  await waitForEvent(child, 'message', (msg) => msg?.type === 'ready');
  client = await dialControl(t, socketPath, 'old host socket');
  client.send({ type: 'hello', serverBootId: `boot-${tag}`, lastSeq: 0 });
  await client.waitFor((m) => m.type === 'state');
  state.state = state;
  state.client = client;
  return state;
}

const dataText = (client, sessionId) => client.frames.filter((m) => m.type === 'data' && m.sessionId === sessionId).map((m) => String(m.data)).join('');

// Case 17 reads the CLI's own `stty size` line back out of the raw PTY byte stream, so the aggregation
// is normalized to line-oriented command output before the anchored check: VT/ANSI control sequences are
// dropped (node:util) and every line ending (LF, CRLF or CR) becomes LF. The captured Linux tail is
// "stty size\r\n" + "\x1b[?2004l\r" + "30 100\r\n" + "[1]+  Done ..." + "\x1b[?2004h...prompt", so
// normalizing keeps the check anchored to the whole line `30 100` instead of weakening it to a substring.
const controlledCommandText = (client, sessionId) => stripVTControlCharacters(dataText(client, sessionId)).replace(/\r\n?/g, '\n');

// A PTY read is a stream chunk, not a protocol message, so a marker inside command output is matched
// against the JOINED output for the session -- the same rule controlledCommandText applies to the stty
// line. On Linux the `HANDOFF_DONE_<pid>` token crossed two data frames (a measured host-portability
// result), which a per-frame match never sees.
const handoffDoneInOutput = (client, sessionId, pid) => new RegExp(`HANDOFF_DONE_${pid}`).test(dataText(client, sessionId));

// Hermetic by default: a runner launched from a CTM-delegated worker shell inherits CTM_WORKER_AGENT,
// which would silently switch these shells onto the worker-display path. Tests opt in via `env`.
const { CTM_WORKER_AGENT: _omitWorkerAgent, ...plainShellEnv } = process.env;
// The fixture's interactive shell: the first login shell THIS host has (zsh on macOS; a default Ubuntu
// host has no zsh at all -- the same resolution
// provider-login-routes.test.js's LOGIN_SHELL uses). A hard-coded /bin/zsh exits 1 with no output on
// Linux, so every case below then waits out its own hang guard.
const FIXTURE_SHELL = ['/bin/zsh', '/bin/bash', '/bin/sh'].find((shell) => fs.existsSync(shell));
async function startShellSession(host, sessionId, env = plainShellEnv) {
  host.client.send({ type: 'start', sessionId, cmd: FIXTURE_SHELL, args: ['-f', '-i'], cwd: '/tmp', env, cols: 80, rows: 24 });
  const started = await host.client.waitFor((m) => m.type === 'started' && m.sessionId === sessionId);
  host.sessionPids.push(started.pid);
  return started.pid;
}

const sendInput = (client, sessionId, data) => client.send({ type: 'input', sessionId, data });

test('a successor host inherits the PTY by fd -- same pid, no SIGHUP, output and resize work, EOF exit has exitSource eof', async (t) => {
  const host = await startHandoffPool(t, 'a');
  const sessionId = `ho-a-${Date.now()}`;
  const go = path.join(host.dataDir, 'GO');
  const pid = await startShellSession(host, sessionId);
  sendInput(host.client, sessionId, "trap 'echo GOT_$((1+1))HUP' HUP\r");
  sendInput(host.client, sessionId, `(while [ ! -f ${go} ]; do sleep 0.1; done; echo HANDOFF_DONE_$$) &\r`);
  sendInput(host.client, sessionId, 'echo PRE_$((40+2))\r');
  await host.client.waitFor((m) => m.type === 'data' && /PRE_42/.test(String(m.data)));

  const successorSocketPath = path.join(host.dataDir, 'succ.sock');
  host.client.send({ type: 'handoff', handoffId: 'h-a', successorSocketPath, manifestPath: null, deadlineMs: 120_000 });
  const spawned = await host.client.waitFor((m) => m.type === 'handoff-spawned' || m.type === 'handoff-aborted');
  assert.equal(spawned.type, 'handoff-spawned', `handoff must spawn a successor (${spawned.reason || ''})`);
  host.successorPid = spawned.successorPid;
  assert.deepEqual(spawned.sessionIds, [sessionId]);

  // A probe hello reads the successor's state without attaching as controller, so its PTY stays unread.
  const probe = await dialControl(t, successorSocketPath, 'successor socket');
  probe.send({ type: 'hello', serverBootId: 'probe', connectionRole: CONTROL_CONNECTION_ROLE.PROBE, lastSeq: 0, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION });
  const probed = await probe.waitFor((m) => m.type === 'state');
  assert.equal(probed.sessions.length, 1);
  assert.equal(probed.sessions[0].pid, pid, 'the CLI keeps its pid across the handoff');
  assert.equal(probed.sessions[0].phase, 'running');
  assert.equal(probed.sessions[0].headlessReady, true, 'restored mirror is ready on a probe hello, before any PTY read resumes');
  assert.notEqual(spawned.successorPid, host.child.pid);

  // While the handoff is open the old host refuses mutations rather than racing the successor.
  sendInput(host.client, sessionId, 'echo NEVER_APPLIED\r');
  const refused = await host.client.waitFor((m) => m.type === 'handoff-in-progress');
  assert.equal(refused.handoffId, 'h-a');

  const exited = waitForEvent(host.child, 'exit', () => true);
  host.client.send({ type: 'handoff-release', handoffId: 'h-a' });
  const [code] = await exited;
  assert.equal(code, HOST_HANDOFF_EXIT_CODE, 'the old host exits 90 after release');

  const controller = await dialControl(t, successorSocketPath, 'successor controller');
  controller.send({ type: 'hello', serverBootId: 'boot-2', lastSeq: 0, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION });
  await controller.waitFor((m) => m.type === 'state');
  fs.writeFileSync(go, '');
  // Matched on the joined output, as the stty check below is: PTY read chunking is not part of the
  // protocol, and on Linux the token arrived split across two data frames (a measured
  // host-portability result).
  await sharedWaitFor(() => handoffDoneInOutput(controller, sessionId, pid) || null, { intervalMs: 50, label: 'HANDOFF_DONE after GO' });

  controller.send({ type: 'resize', sessionId, cols: 100, rows: 30 });
  sendInput(controller, sessionId, 'stty size\r');
  await sharedWaitFor(() => /(^|\n)30 100/.test(controlledCommandText(controller, sessionId)) || null, { intervalMs: 50, label: 'stty size after resize' });

  assert.equal(/GOT_2HUP/.test(dataText(host.client, sessionId) + dataText(controller, sessionId)), false, 'the CLI never received SIGHUP');
  assert.equal(/NEVER_APPLIED/.test(dataText(controller, sessionId)), false);

  controller.send({ type: 'kill', sessionId, signal: 'SIGKILL' }); // host-kill: an IPC message FIELD naming a signal, not a propagation site
  const exitFrame = await controller.waitFor((m) => m.type === 'exit' && m.sessionId === sessionId);
  assert.equal(exitFrame.exitCode, null);
  assert.equal(exitFrame.exitSource, 'eof');
});

// Pure, deterministic regression for the normalization above (no I/O, no clock, no PTY): the exact
// captured CRLF/VT-control bytes, split across frames the way the PTY delivered them, must satisfy the
// anchored `30 100` check -- and a wrong size must not. The last assertion is the executable record of
// the pre-fix mismatch (raw aggregation), so this test fails on the old code and passes on the fix.
test('regression: the resize check sees the stty size line through Bash CR/VT repaint bytes', () => {
  const frames = [
    { type: 'data', sessionId: 's', data: 'stty size\r\n' },
    { type: 'data', sessionId: 's', data: '\x1b[?2004l\r' },
    { type: 'data', sessionId: 's', data: '30 100\r\n' },
    { type: 'data', sessionId: 's', data: '[1]+  Done                    (while [ ! -f /tmp/x/GO ]; do sleep 0.1; done; echo HANDOFF_DONE_$$)\r\n' },
    { type: 'data', sessionId: 's', data: '\x1b[?2004h\x1b]0;bash\x07$ ' },
  ];
  const client = { frames };
  const text = controlledCommandText(client, 's');
  assert.ok(!text.includes('\r'), 'no CR survives normalization, so a line-anchored check sees whole lines');
  assert.match(text, /(^|\n)30 100/, "the CLI's own stty size line is a visible line after normalization");
  const wrongSize = { frames: frames.map((frame) => ({ ...frame, data: frame.data.replace('30 100', '24 80') })) };
  assert.doesNotMatch(controlledCommandText(wrongSize, 's'), /(^|\n)30 100/, 'a wrong size must not satisfy the anchored check');
  assert.doesNotMatch(dataText(client, 's'), /(^|\n)30 100/, 'pre-fix witness: the raw aggregation never matched -- this is the failure the fix removes');
});

// Pure, deterministic regression for the joined-output rule above (no I/O, no clock, no PTY): the token
// straddles the frame boundary exactly as the Linux runner recorded it, so a match scoped to one data
// frame never resolves. The per-frame assertion is the executable record of that mismatch -- the two
// handoff waits used to test `String(m.data)` on a single frame -- so this test fails on the old form
// and passes on the joined one.
test('regression: a HANDOFF_DONE token split across two PTY frames still satisfies the joined-output wait', () => {
  const client = { frames: [
    { type: 'data', sessionId: 's', data: '[1]+  Done                    (while [ ! -f /tmp/x/GO ]; do sleep 0.1; done; echo HAND' },
    { type: 'data', sessionId: 's', data: 'OFF_DONE_4242)\r\n' },
    { type: 'data', sessionId: 's', data: '\x1b[?2004h\x1b]0;bash\x07$ ' },
  ] };
  assert.equal(handoffDoneInOutput(client, 's', 4242), true, 'the token crosses frames 0 and 1: the joined output holds it');
  assert.equal((dataText(client, 's').match(/HANDOFF_DONE_4242/g) || []).length, 1, 'the marker is delivered exactly once');
  assert.equal(handoffDoneInOutput(client, 's', 9999), false, "another pid's token must not satisfy the wait");
  assert.equal(client.frames.some((m) => new RegExp('HANDOFF_DONE_4242').test(String(m.data))), false,
    'pre-fix witness: no single frame holds the token -- the per-frame match the two waits used never resolved');
  const otherSession = { frames: [{ type: 'data', sessionId: 'other', data: 'HANDOFF_DONE_4242\r\n' }] };
  assert.equal(handoffDoneInOutput(otherSession, 's', 4242), false,
    'a complete marker for another session must not satisfy the wait');
  assert.equal(handoffDoneInOutput(otherSession, 'other', 4242), true,
    'the same marker satisfies its own session');
});

// The handoff manifest used to serialize the whole worker-display context, including the runtime
// render cache; JSON turned its Sets/Maps into {} and the successor's first PTY output threw
// `state.emitted.has is not a function` (host-error, uncaught_exception).
test('(worker display): a worker-display PTY survives the pool handoff -- no host-error and output keeps flowing', async (t) => {
  const host = await startHandoffPool(t, 'wd');
  const sessionId = `ho-wd-${Date.now()}`;
  await startShellSession(host, sessionId, { ...plainShellEnv, CTM_WORKER_AGENT: 'claude' });
  // Non-JSON lines render as notices; the arithmetic makes the output distinct from the echoed input.
  sendInput(host.client, sessionId, 'echo PRE_$((40+2))\r');
  await host.client.waitFor((m) => m.type === 'data' && m.sessionId === sessionId && /PRE_42/.test(String(m.data)));

  const successorSocketPath = path.join(host.dataDir, 'succ.sock');
  host.client.send({ type: 'handoff', handoffId: 'h-wd', successorSocketPath, manifestPath: null, deadlineMs: 120_000 });
  const spawned = await host.client.waitFor((m) => m.type === 'handoff-spawned' || m.type === 'handoff-aborted');
  assert.equal(spawned.type, 'handoff-spawned', `handoff must spawn a successor (${spawned.reason || ''})`);
  host.successorPid = spawned.successorPid;

  const exited = waitForEvent(host.child, 'exit', () => true);
  host.client.send({ type: 'handoff-release', handoffId: 'h-wd' });
  const [code] = await exited;
  assert.equal(code, HOST_HANDOFF_EXIT_CODE, 'the old host exits 90 after release');

  const controller = await dialControl(t, successorSocketPath, 'worker-display successor controller');
  controller.send({ type: 'hello', serverBootId: 'boot-wd', lastSeq: 0, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION });
  await controller.waitFor((m) => m.type === 'state');
  sendInput(controller, sessionId, 'echo POST_$((40+2))\r');
  await controller.waitFor((m) => m.type === 'host-error' || (m.type === 'data' && m.sessionId === sessionId && /POST_42/.test(String(m.data))));
  const hostErrors = controller.frames.filter((m) => m.type === 'host-error');
  assert.deepEqual(hostErrors, [], 'the successor must not crash rendering worker-display output');
  assert.match(dataText(controller, sessionId), /POST_42/);
});

test('the successor nudges each restored PTY to cols-1 then back, so a handed-off alt-screen TUI gets SIGWINCH and repaints', async (t) => {
  const host = await startHandoffPool(t, 'f');
  const sessionId = `ho-f-${Date.now()}`;
  const pid = await startShellSession(host, sessionId);
  // Non-interactive bash shares the PTY's foreground process group, so it (not a job-control child) receives SIGWINCH.
  sendInput(host.client, sessionId, `exec bash -c 'trap "echo WINCH_\\$(stty size)" WINCH; printf "\\033[?1049h"; printf "READY_%s\\n" 42; while :; do sleep 0.02; done'\r`);
  await host.client.waitFor((m) => m.type === 'data' && /READY_42/.test(String(m.data)));

  const successorSocketPath = path.join(host.dataDir, 'succ.sock');
  host.client.send({ type: 'handoff', handoffId: 'h-f', successorSocketPath, manifestPath: null, deadlineMs: 120_000 });
  const spawned = await host.client.waitFor((m) => m.type === 'handoff-spawned' || m.type === 'handoff-aborted');
  assert.equal(spawned.type, 'handoff-spawned', `handoff must spawn a successor (${spawned.reason || ''})`);
  host.successorPid = spawned.successorPid;
  const exited = waitForEvent(host.child, 'exit', () => true);
  host.client.send({ type: 'handoff-release', handoffId: 'h-f' });
  assert.equal((await exited)[0], HOST_HANDOFF_EXIT_CODE);
  assert.equal(/WINCH_\d/.test(dataText(host.client, sessionId)), false, 'no SIGWINCH before the handoff');

  const controller = await dialControl(t, successorSocketPath, 'successor controller');
  controller.send({ type: 'hello', serverBootId: 'boot-2', lastSeq: 0, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION });
  await controller.waitFor((m) => m.type === 'state');
  // Manifest size is 80x24: the TUI must see 79 (nudge-enter) and then 80 (nudge-exit), in that order.
  await sharedWaitFor(() => /WINCH_24 79[\s\S]*WINCH_24 80/.test(dataText(controller, sessionId)) || null,
    { intervalMs: 50, label: 'WINCH at cols-1 then cols' });
  assert.ok(isAlive(pid), 'the CLI survived the nudge');
  // Observability gap: the harness does not expose the successor's headless resize suppression, so the
  // controller-visible "no cols-1 frame" property is not asserted here.
});

test('a repaint-nudge failure on one restored session is reported once and does not stop the others or the exit phase', async () => {
  // restore() builds HandedOffPty over real fds; swap the module for fakes (cache-scoped) so no fd is touched.
  const ptyPath = require.resolve('../lib/handed-off-pty');
  const hhPath = require.resolve('../lib/host-handoff');
  const savedPty = require.cache[ptyPath];
  const savedHh = require.cache[hhPath];
  const calls = {};
  class FakePty {
    constructor({ pid }) { this.key = pid; calls[pid] = []; }
    resume() {}
    resize(c, r) { calls[this.key].push([c, r]); if (this.key === 1001 && calls[this.key].length === 1) throw new Error('boom'); }
  }
  require.cache[ptyPath] = { id: ptyPath, filename: ptyPath, loaded: true, exports: { HandedOffPty: FakePty } };
  delete require.cache[hhPath];
  let createHandoff;
  try { ({ createHandoff } = require('../lib/host-handoff')); } finally {
    delete require.cache[hhPath];
    if (savedHh) require.cache[hhPath] = savedHh;
    if (savedPty) require.cache[ptyPath] = savedPty; else delete require.cache[ptyPath];
  }
  const sent = [];
  const headlessMsgs = [];
  const timers = [];
  const handoff = createHandoff({
    hostId: 'h', workerPath: '/nonexistent', controlSocketPath: '/nonexistent', listSessions: () => [], serialize: () => null,
    headless: { handleMessage: async (m) => { headlessMsgs.push(m); } },
    send: (m) => sent.push(m),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
  });
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ctm-t8-'));
  try {
    const mk = (sessionId, pid, cols) => ({ sessionId, pid, fdIndex: 3, cols, rows: 24, mirrorSeed: { data: '' } });
    const manifestPath = writeHandoffManifest(dir, 'old', [mk('sa', 1001, 80), mk('sb', 1002, 10)]);
    // isAlive() checks entry.pid; use this process's pid for liveness by patching process.kill for the fake pids only.
    const realKill = process.kill;
    process.kill = (pid, sig) => ((pid === 1001 || pid === 1002) && sig === 0 ? true : realKill.call(process, pid, sig));
    try {
      assert.equal(await handoff.restore(manifestPath, { adopt: () => {}, markInvalid: (e, err) => assert.fail(err.message) }), 2);
    } finally { process.kill = realKill; }
    handoff.resumeRestored();
    assert.deepEqual(calls[1001], [[79, 24]], 'enter phase attempted on the throwing proc');
    assert.deepEqual(calls[1002], [[11, 24]], 'enter phase still reached the other proc (cols<=20 nudges up)');
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 80);
    timers[0].fn();
    assert.deepEqual(calls[1001], [[79, 24], [80, 24]], 'exit resize still applied to the one that threw');
    assert.deepEqual(calls[1002], [[11, 24], [10, 24]]);
    const errs = sent.filter((m) => m.type === 'host-error' && m.code === 'handoff_repaint_nudge_failed');
    assert.equal(errs.length, 1);
    assert.equal(errs[0].sessionId, 'sa');
    assert.deepEqual(headlessMsgs.filter((m) => m.type === 'resize').map((m) => `${m.sessionId}:${m.cols}:${m.nudge}`),
      ['sa:79:enter', 'sb:11:enter', 'sa:80:exit', 'sb:10:exit']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a controller resize inside the repaint-nudge bracket survives the exit nudge', async () => {
  const ptyPath = require.resolve('../lib/handed-off-pty');
  const hhPath = require.resolve('../lib/host-handoff');
  const savedPty = require.cache[ptyPath];
  const savedHh = require.cache[hhPath];
  const calls = {};
  const fakes = {};
  class FakePty {
    constructor({ pid }) { this.key = pid; this.cols = 80; this.rows = 24; calls[pid] = []; fakes[pid] = this; }
    resume() {}
    resize(c, r) { calls[this.key].push([c, r]); this.cols = c; this.rows = r; }
  }
  require.cache[ptyPath] = { id: ptyPath, filename: ptyPath, loaded: true, exports: { HandedOffPty: FakePty } };
  delete require.cache[hhPath];
  let createHandoff;
  try { ({ createHandoff } = require('../lib/host-handoff')); } finally {
    delete require.cache[hhPath];
    if (savedHh) require.cache[hhPath] = savedHh;
    if (savedPty) require.cache[ptyPath] = savedPty; else delete require.cache[ptyPath];
  }
  const headlessMsgs = [];
  const timers = [];
  const handoff = createHandoff({
    hostId: 'h', workerPath: '/nonexistent', controlSocketPath: '/nonexistent', listSessions: () => [], serialize: () => null,
    headless: { handleMessage: async (m) => { headlessMsgs.push(m); } },
    send: () => {},
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
  });
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ctm-resize-nudge-'));
  try {
    const mk = (sessionId, pid) => ({ sessionId, pid, fdIndex: 3, cols: 80, rows: 24, mirrorSeed: { data: '' } });
    const manifestPath = writeHandoffManifest(dir, 'old', [mk('s', 2001), mk('q', 2002)]);
    const realKill = process.kill;
    process.kill = (pid, sig) => ((pid === 2001 || pid === 2002) && sig === 0 ? true : realKill.call(process, pid, sig));
    try {
      assert.equal(await handoff.restore(manifestPath, { adopt: () => {}, markInvalid: (e, err) => assert.fail(err.message) }), 2);
    } finally { process.kill = realKill; }
    handoff.resumeRestored();
    assert.deepEqual(calls[2001], [[79, 24]]);
    // The controller resize for session s arrives before the (late) exit timer; session q has none.
    fakes[2001].resize(100, 30);
    timers[0].fn();
    assert.deepEqual(calls[2001], [[79, 24], [100, 30]], 'the exit nudge did not revert the controller resize');
    assert.deepEqual(calls[2002], [[79, 24], [80, 24]], 'without a controller resize the exit restores the manifest size');
    const msg = (id) => headlessMsgs.filter((m) => m.type === 'resize' && m.sessionId === id).map((m) => `${m.sessionId}:${m.cols}:${m.rows}:${m.nudge}`);
    assert.deepEqual(msg('s'), ['s:79:24:enter', 's:100:30:exit']);
    assert.deepEqual(msg('q'), ['q:79:24:enter', 'q:80:24:exit']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('handoff-abort resumes the old host with no lost bytes, kills the successor and unlinks the manifest', async (t) => {
  const host = await startHandoffPool(t, 'b');
  const sessionId = `ho-b-${Date.now()}`;
  const mark = path.join(host.dataDir, 'MARK');
  const pid = await startShellSession(host, sessionId);
  sendInput(host.client, sessionId, `(while [ ! -f ${mark} ]; do sleep 0.1; done; echo ABORT_MARK_$$) &\r`);
  sendInput(host.client, sessionId, 'echo PRE_$((40+2))\r');
  await host.client.waitFor((m) => m.type === 'data' && /PRE_42/.test(String(m.data)));

  host.client.send({ type: 'handoff', handoffId: 'h-b', successorSocketPath: path.join(host.dataDir, 'succ.sock'), manifestPath: null, deadlineMs: 120_000 });
  const spawned = await host.client.waitFor((m) => m.type === 'handoff-spawned' || m.type === 'handoff-aborted');
  assert.equal(spawned.type, 'handoff-spawned');
  host.successorPid = spawned.successorPid;

  fs.writeFileSync(mark, ''); // the CLI prints while both hosts are paused
  host.client.send({ type: 'handoff-abort', handoffId: 'h-b', reason: 'test-abort' });
  const aborted = await host.client.waitFor((m) => m.type === 'handoff-aborted');
  assert.equal(aborted.reason, 'test-abort');
  await sharedWaitFor(() => (!isAlive(spawned.successorPid) ? true : null), { intervalMs: 50, label: 'successor gone' });
  assert.deepEqual(fs.readdirSync(host.dataDir).filter((f) => /^handoff-.*\.json$/.test(f)), [], 'manifest unlinked');

  await sharedWaitFor(() => new RegExp(`ABORT_MARK_${pid}`).test(dataText(host.client, sessionId)) || null, { intervalMs: 50, label: 'marker after resume' });
  sendInput(host.client, sessionId, 'echo AFTER_$((40+3))\r');
  await host.client.waitFor((m) => m.type === 'data' && /AFTER_43/.test(String(m.data)));
  assert.equal((dataText(host.client, sessionId).match(new RegExp(`ABORT_MARK_${pid}`, 'g')) || []).length, 1, 'the marker printed during the pause is delivered exactly once');
  assert.ok(isAlive(pid), 'the CLI survived the aborted handoff');
});

test('(dedicated host): the same handoff through workers/session-host-process.js keeps the pid and the output flowing', async (t) => {
  const host = await startHandoffPool(t, 'ad', 'session-host-process.js');
  const sessionId = `ho-ad-${Date.now()}`;
  const go = path.join(host.dataDir, 'GO');
  const pid = await startShellSession(host, sessionId);
  sendInput(host.client, sessionId, `(while [ ! -f ${go} ]; do sleep 0.1; done; echo HANDOFF_DONE_$$) &\r`);
  sendInput(host.client, sessionId, 'echo PRE_$((40+2))\r');
  await host.client.waitFor((m) => m.type === 'data' && /PRE_42/.test(String(m.data)));
  const successorSocketPath = path.join(host.dataDir, 'succ.sock');
  host.client.send({ type: 'handoff', handoffId: 'h-ad', successorSocketPath, manifestPath: null, deadlineMs: 120_000 });
  const spawned = await host.client.waitFor((m) => m.type === 'handoff-spawned' || m.type === 'handoff-aborted');
  assert.equal(spawned.type, 'handoff-spawned', spawned.reason);
  host.successorPid = spawned.successorPid;
  const exited = waitForEvent(host.child, 'exit', () => true);
  host.client.send({ type: 'handoff-release', handoffId: 'h-ad' });
  assert.equal((await exited)[0], HOST_HANDOFF_EXIT_CODE);
  const controller = await dialControl(t, successorSocketPath, 'dedicated successor');
  controller.send({ type: 'hello', serverBootId: 'boot-2', lastSeq: 0, protocolVersion: PROTOCOL_VERSION, floorVersion: FLOOR_VERSION });
  const state = await controller.waitFor((m) => m.type === 'state');
  assert.equal(state.sessions[0].pid, pid);
  fs.writeFileSync(go, '');
  // Same joined-output rule as the handoff case above (a PTY read is a stream chunk, not a message).
  await sharedWaitFor(() => handoffDoneInOutput(controller, sessionId, pid) || null, { intervalMs: 50, label: 'HANDOFF_DONE after GO' });
});

test('handoff manifest round trip; invalid entries throw before any fd is touched; read unlinks the file', () => {
  const dir = tmpDataDir('ctm-ho-manifest-');
  try {
    const entry = (over = {}) => ({
      sessionId: 's1', fdIndex: 3, pid: 4242, cols: 80, rows: 24, seq: 7, cmd: '/bin/zsh', cwd: '/tmp', name: 'xterm-256color',
      workerDisplayContext: null, suppressPtyHeadlessUntilInput: false, modelProcessGeneration: 12345, modelStorageRoots: { CODEX_HOME: '/routed/codex', OPENCODE_DATA_DIR: '/routed/opencode', API_KEY: 'never-forward-this-secret', EXTRA: '/ignored' }, mirrorSeed: { data: 'seed', cols: 80, rows: 24 }, ...over,
    });
    const file = writeHandoffManifest(dir, 'pool-1', [entry()]);
    assert.match(path.basename(file), /^handoff-pool-1-\d+\.json$/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8').includes('never-forward-this-secret'), false);
    const restored = readHandoffManifest(file).entries;
    assert.deepEqual(restored, [{ ...entry(), modelStorageRoots: { CODEX_HOME: '/routed/codex', OPENCODE_DATA_DIR: '/routed/opencode' } }]);
    assert.equal(fs.existsSync(file), false, 'read unlinks the manifest');
    const legacy = entry(); delete legacy.modelProcessGeneration; delete legacy.modelStorageRoots;
    const legacyFile = writeHandoffManifest(dir, 'pool-1', [legacy]);
    assert.deepEqual(readHandoffManifest(legacyFile).entries, [legacy], 'older manifests remain valid without process generation');
    const invalidGenerationFile = writeHandoffManifest(dir, 'pool-1', [entry({ modelProcessGeneration: '12345' })]);
    const invalidGeneration = readHandoffManifest(invalidGenerationFile).entries[0];
    assert.equal('modelProcessGeneration' in invalidGeneration, false, 'invalid optional metadata is dropped rather than blocking adoption');
    for (const bad of [{ fdIndex: 2 }, { pid: 0 }, { mirrorSeed: undefined }, { sessionId: '' }, { cols: 0 }]) {
      const badFile = writeHandoffManifest(dir, 'pool-1', [entry(), entry({ sessionId: 's2', fdIndex: 4, ...bad })]);
      assert.throws(() => readHandoffManifest(badFile), /handoff manifest entry 1/, JSON.stringify(bad));
      assert.equal(fs.existsSync(badFile), true, 'a rejected manifest is left for inspection');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HandedOffPty over an inherited master fd -- write/read/resize, EOF fires onExit exactly once with exitSource eof', async (t) => {
  const nodePty = require('node-pty');
  const owner = nodePty.spawn(FIXTURE_SHELL, ['-f', '-i'], { name: 'xterm-256color', cols: 80, rows: 24, cwd: '/tmp', env: process.env });
  owner.pause(); // this process plays the old host: it stops reading and only keeps the master open
  t.after(() => { try { process.kill(owner.pid, 'SIGKILL'); } catch { /* expected: already gone */ } }); // host-kill: owner is a node-pty spawn of this host's own fixture shell in THIS process, not a forked workers/session-host* worker
  const script = `
    const { HandedOffPty } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'handed-off-pty.js'))});
    const p = new HandedOffPty({ fd: 3, pid: ${owner.pid}, cols: 80, rows: 24 });
    let text = ''; let exits = 0;
    p.onData((d) => { text += d; });
    p.onExit((e) => { exits += 1; process.stdout.write('EXIT ' + JSON.stringify(e) + '\\n'); });
    const until = (re) => new Promise((resolve) => { const i = setInterval(() => { if (re.test(text)) { clearInterval(i); resolve(); } }, 20); });
    (async () => {
      p.write('echo WROTE_$((20+22))\\r');
      await until(/WROTE_42/);
      p.resize(90, 33);
      p.write('stty size\\r');
      await until(/33 90/);
      process.stdout.write('IO_OK ' + p.cols + 'x' + p.rows + ' ' + JSON.stringify(p.process) + '\\n');
      p.kill('SIGKILL'); // host-kill: p is the HandedOffPty under test inside this -e script, not a forked session host
      await new Promise((resolve) => p.onExit(resolve));
      await new Promise((resolve) => setTimeout(resolve, 150));
      process.stdout.write('EXITS ' + exits + '\\n');
      process.exit(0);
    })();`;
  const child = require('node:child_process').spawn(resolveRealNode(), ['-e', script], { stdio: ['ignore', 'pipe', 'inherit', owner.fd] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const [code] = await waitForEvent(child, 'exit', () => true);
  assert.equal(code, 0, out);
  assert.match(out, /IO_OK 90x33 ""/);
  assert.match(out, /EXIT \{"exitCode":null,"signal":null,"exitSource":"eof"\}/);
  assert.match(out, /EXITS 1/);
});

// Real headless mirror for the handoff probe tests: the module's one bound service, with request/reply helpers
// shaped like the hosts' own `serialize` / `mirrorStatus` callbacks (workers/session-host-*.js).
function bindRealHeadless(onMessage) {
  const { bindHeadlessTerminalService } = require('../lib/headless-term-service');
  const posted = []; const waiters = new Map(); let seq = 0;
  const headless = bindHeadlessTerminalService({ postMessage: (m) => {
    posted.push(m);
    const w = m && m.requestId && waiters.get(m.requestId);
    if (w) { waiters.delete(m.requestId); w(m); }
    if (onMessage) onMessage(m);
  } });
  const request = (msg) => new Promise((resolve) => {
    const requestId = `rq-${++seq}`; waiters.set(requestId, resolve);
    Promise.resolve(headless.handleMessage({ ...msg, requestId })).catch((err) => assert.fail(err.message));
  });
  return {
    headless, posted,
    serialize: async (sessionId) => { const r = await request({ type: 'serialize', sessionId }); return { data: r.data, cols: r.cols, rows: r.rows, mouse: r.mouse }; },
    mirrorStatus: async (sessionId) => (await request({ type: 'mirror-status', sessionId })).mirror || null,
    async mirrorWith(sessionId, data, cols = 80, rows = 24) {
      await headless.handleMessage({ type: 'create', sessionId, cols, rows });
      await headless.handleMessage({ type: 'feed', sessionId, data });
    },
  };
}

// createHandoff with the HandedOffPty stubbed out (the successor side runs in this process, over a placeholder fd).
function loadHandoffWithFakePty() {
  const ptyPath = require.resolve('../lib/handed-off-pty');
  const hhPath = require.resolve('../lib/host-handoff');
  const savedPty = require.cache[ptyPath];
  const savedHh = require.cache[hhPath];
  class FakePty { constructor({ pid }) { this.pid = pid; } resume() {} resize() {} }
  require.cache[ptyPath] = { id: ptyPath, filename: ptyPath, loaded: true, exports: { HandedOffPty: FakePty } };
  delete require.cache[hhPath];
  try { return require('../lib/host-handoff'); } finally {
    delete require.cache[hhPath];
    if (savedHh) require.cache[hhPath] = savedHh;
    if (savedPty) require.cache[ptyPath] = savedPty; else delete require.cache[ptyPath];
  }
}

// Runs the OLD host's `begin` against `serialize`, copies the manifest it wrote (the throwaway successor is killed by
// the abort, which also unlinks the original) and returns { manifest, seedDiag }.
async function oldHostManifest(dir, { serialize, sessionId, hostId = 'pool-old' }) {
  const { createHandoff } = loadHandoffWithFakePty();
  const sleeper = path.join(dir, 'sleeper.js');
  fs.writeFileSync(sleeper, 'setTimeout(() => {}, 60000);');
  const devNull = fs.openSync(require('os').devNull, 'r');
  try {
    const sent = []; const replies = [];
    const old = createHandoff({
      hostId, workerPath: sleeper, controlSocketPath: path.join(dir, `control-${sessionId}.sock`),
      listSessions: () => [{ sessionId, ptyProcess: { pid: process.pid, fd: devNull, pause() {}, resume() {}, kill() {} }, ptyClosed: false, cols: 80, rows: 24, seq: 3 }],
      serialize, headless: { handleMessage: async () => {} }, send: (m) => sent.push(m),
    });
    const manifestPath = path.join(dir, `old-${sessionId}.json`);
    old.intercept({ type: 'handoff', handoffId: `h-${sessionId}`, successorSocketPath: path.join(dir, 'succ.sock'), manifestPath, deadlineMs: 20_000 }, (m) => replies.push(m));
    await sharedWaitFor(() => replies.find((m) => m.type === 'handoff-spawned' || m.type === 'handoff-aborted') || null, { intervalMs: 10, label: 'handoff-spawned' });
    assert.equal(replies[0].type, 'handoff-spawned', JSON.stringify(replies[0]));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    old.intercept({ type: 'handoff-abort', handoffId: `h-${sessionId}`, reason: 'test-done' }, () => {});
    return { manifest, seedDiag: sent.find((m) => m.event === 'host-handoff-mirror-seed') };
  } finally { fs.closeSync(devNull); }
}

test('probe: handoff reports what the seed carries vs what the mirror believed, and what the successor restored', async () => {
  const ptyPath = require.resolve('../lib/handed-off-pty');
  const hhPath = require.resolve('../lib/host-handoff');
  const savedPty = require.cache[ptyPath];
  const savedHh = require.cache[hhPath];
  class FakePty { constructor({ pid }) { this.pid = pid; } resume() {} resize() {} }
  require.cache[ptyPath] = { id: ptyPath, filename: ptyPath, loaded: true, exports: { HandedOffPty: FakePty } };
  delete require.cache[hhPath];
  let createHandoff; let writeManifest;
  try { ({ createHandoff, writeHandoffManifest: writeManifest } = require('../lib/host-handoff')); } finally {
    delete require.cache[hhPath];
    if (savedHh) require.cache[hhPath] = savedHh;
    if (savedPty) require.cache[ptyPath] = savedPty; else delete require.cache[ptyPath];
  }
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ctm-probe-seed-'));
  const devNull = fs.openSync(require('os').devNull, 'r');
  let t_destroy = null;
  try {
    // Old host: the serialize reply's data lacks the mouse enables (the browser-snapshot strip) but the mirror said `any`.
    const oldSent = [];
    const SEED = '\x1b[?1049h\x1b[?25l hello';
    const old = createHandoff({
      hostId: 'pool-old', workerPath: '/nonexistent', controlSocketPath: path.join(dir, 'control.sock'),
      listSessions: () => [{ sessionId: 'sa', ptyProcess: { pid: process.pid, fd: devNull, pause() {}, resume() {}, kill() {} }, ptyClosed: false, cols: 80, rows: 24, seq: 3 }],
      serialize: async () => ({ data: SEED, cols: 80, rows: 24, mouse: { tracking: 'any', encoding: 'sgr' } }),
      headless: { handleMessage: async () => {} }, send: (m) => oldSent.push(m),
    });
    const replies = [];
    old.intercept({ type: 'handoff', handoffId: 'h1', successorSocketPath: path.join(dir, 'succ.sock'), deadlineMs: 5000 }, (m) => replies.push(m));
    await sharedWaitFor(() => oldSent.find((m) => m.event === 'host-handoff-mirror-seed') || null, { intervalMs: 10, label: 'seed diagnostic' });
    const seedDiag = oldSent.find((m) => m.event === 'host-handoff-mirror-seed');
    assert.equal(seedDiag.type, 'host-diagnostic');
    assert.equal(seedDiag.sessionId, 'sa');
    assert.equal(seedDiag.details.seedMouseEnables, 0);
    assert.equal(seedDiag.details.mouseBefore.tracking, 'any');
    assert.equal(seedDiag.details.seedAltScreen, true);
    assert.equal(seedDiag.details.seedBytes, Buffer.byteLength(SEED));
    assert.equal(seedDiag.details.oldHostId, 'pool-old');
    old.intercept({ type: 'handoff-abort', handoffId: 'h1', reason: 'probe-test' }, () => {});

    // Successor: a REAL headless mirror. After the seed feed it reports the held shape (until the first controller).
    const succSent = [];
    const real = bindRealHeadless();
    t_destroy = () => real.headless.handleMessage({ type: 'destroy', sessionId: 'sa' });
    const succ = createHandoff({
      hostId: 'pool-new', workerPath: '/nonexistent', controlSocketPath: path.join(dir, 'control2.sock'), listSessions: () => [],
      serialize: () => null, mirrorStatus: real.mirrorStatus,
      headless: real.headless, send: (m) => succSent.push(m),
    });
    const mouse = seedDiag.details.mouseBefore;
    const manifestPath = writeManifest(dir, 'pool-old', [{ sessionId: 'sa', pid: process.pid, fdIndex: 3, cols: 80, rows: 24, mirrorSeed: { data: SEED, mouse } }]);
    assert.equal(await succ.restore(manifestPath, { adopt: () => {}, markInvalid: (e, err) => assert.fail(err.message) }), 1);
    succ.resumeRestored();
    await sharedWaitFor(() => succSent.find((m) => m.event === 'host-handoff-mirror-restored') || null, { intervalMs: 10, label: 'restored diagnostic' });
    const restored = succSent.find((m) => m.event === 'host-handoff-mirror-restored');
    assert.equal(restored.type, 'host-diagnostic');
    assert.equal(restored.sessionId, 'sa');
    assert.equal(restored.details.mirror.bufferType, 'alternate');
    // The invariant: the successor mirror reports the mouse mode the old mirror had at serialize time.
    assert.equal(restored.details.mirror.mouseTracking, seedDiag.details.mouseBefore.tracking);
    assert.equal(restored.details.mirror.mouseEncoding, seedDiag.details.mouseBefore.encoding);
    assert.equal(seedDiag.details.seedMouseApplied, true);
    assert.equal(restored.details.successorHostId, 'pool-new');
  } finally {
    if (t_destroy) await t_destroy();
    fs.closeSync(devNull);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('probe: a successor`s probe frames (restored diagnostic + seed mirror-mode-change) are delivered exactly once, after `state`, on the first controller hello', async () => {
  const { createProbeFrameHold } = require('../lib/probe-frame-hold');
  const ptyPath = require.resolve('../lib/handed-off-pty');
  const hhPath = require.resolve('../lib/host-handoff');
  const savedPty = require.cache[ptyPath];
  const savedHh = require.cache[hhPath];
  class FakePty { constructor({ pid }) { this.pid = pid; } resume() {} resize() {} }
  require.cache[ptyPath] = { id: ptyPath, filename: ptyPath, loaded: true, exports: { HandedOffPty: FakePty } };
  delete require.cache[hhPath];
  let createHandoff; let writeManifest;
  try { ({ createHandoff, writeHandoffManifest: writeManifest } = require('../lib/host-handoff')); } finally {
    delete require.cache[hhPath];
    if (savedHh) require.cache[hhPath] = savedHh;
    if (savedPty) require.cache[ptyPath] = savedPty; else delete require.cache[ptyPath];
  }
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ctm-probe-hold-'));
  try {
    const wire = []; // what reaches the (not yet attached, then attached) controller, in order
    const hold = createProbeFrameHold({ active: true, sendNow: (m) => wire.push(m) });
    // The worker's send(): probe frames are held, everything else goes straight out.
    const send = (m) => { if (!hold.hold(m)) wire.push(m); };
    // A REAL headless mirror: its parser reports the seed's mode changes, wrapped exactly like the pool's bound postMessage does.
    const real = bindRealHeadless((m) => { if (m && m.type === 'mirror-mode-change') send({ type: 'headless-message', sessionId: m.sessionId, message: m }); });
    const handoff = createHandoff({
      hostId: 'pool-new', workerPath: '/nonexistent', controlSocketPath: path.join(dir, 'c.sock'), listSessions: () => [], serialize: () => null,
      mirrorStatus: real.mirrorStatus, headless: real.headless, send,
    });
    const manifestPath = writeManifest(dir, 'pool-old', [{ sessionId: 'sa2', pid: process.pid, fdIndex: 3, cols: 80, rows: 24, mirrorSeed: { data: '\x1b[?1049h', mouse: { tracking: 'any', encoding: 'sgr' } } }]);
    await handoff.restore(manifestPath, { adopt: () => {}, markInvalid: (e, err) => assert.fail(err.message) });
    await sharedWaitFor(() => (hold.heldCount() === 2 ? true : null), { intervalMs: 5, label: 'both probe frames held' }); // seed feed + mirror-status reply resolve BEFORE any hello
    assert.deepEqual(wire, [], 'nothing is written while no controller is attached');
    assert.equal(hold.heldCount(), 2);
    // First CONTROLLER hello, in handleHello's order: resumeRestored, `state` reply, then release.
    handoff.resumeRestored();
    wire.push({ type: 'state' });
    hold.release();
    handoff.resumeRestored(); // a second hello must not re-deliver anything
    hold.release();
    const types = wire.map((m) => (m.type === 'headless-message' ? `headless:${m.message.type}` : (m.event || m.type)));
    // The REAL mirror coalesces its mode-change report (250 ms), so the two probe frames are released in ARRIVAL order
    // (diagnostic first); what is pinned is `state` first, then each probe frame exactly once.
    assert.equal(types[0], 'state'); assert.ok(wire.some((m) => m.event === 'pty-resize-applied' && m.details?.site === 'host-handoff-nudge')); // Resize records ride the held channel
    assert.deepEqual(types.slice(1).filter((t) => t !== 'pty-resize-applied').sort(), ['headless:mirror-mode-change', 'host-handoff-mirror-restored']);
    const modeChange = wire.find((m) => m.type === 'headless-message');
    const restoredFrame = wire.find((m) => m.event === 'host-handoff-mirror-restored');
    assert.equal(modeChange.message.changes[0].seed, true);
    assert.deepEqual(restoredFrame.details.mirror, { bufferType: 'alternate', mouseTracking: 'any', mouseEncoding: 'sgr', cols: 80, rows: 24 });
    assert.ok(modeChange.message.changes.some((c) => c.mode === 1003 && c.set === true && c.seed === true), 'the seed timeline names the mouse enable');
    await real.headless.handleMessage({ type: 'destroy', sessionId: 'sa2' });
    // After release, frames are no longer held.
    send({ type: 'host-diagnostic', sessionId: 'sa', event: 'late', details: {} });
    assert.equal(wire.at(-1).event, 'late');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('readHandoffManifest accepts a manifest without mirrorSeed.mouse and rejects a malformed one before any fd is touched', () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ctm-manifest-mouse-'));
  try {
    const entry = (mouse) => ({ sessionId: 'sa', pid: process.pid, fdIndex: 3, cols: 80, rows: 24, mirrorSeed: { data: 'x', ...(mouse === undefined ? {} : { mouse }) } });
    const okPath = writeHandoffManifest(dir, 'o', [entry()]);
    assert.equal(readHandoffManifest(okPath).entries.length, 1);
    const okMouse = writeHandoffManifest(dir, 'o', [entry({ tracking: 'any', encoding: 'sgr' })]);
    assert.deepEqual(readHandoffManifest(okMouse).entries[0].mirrorSeed.mouse, { tracking: 'any', encoding: 'sgr' });
    for (const mouse of [{ tracking: 'any' }, 'sgr', null, { tracking: 'ANY', encoding: 'sgr' }, { tracking: 'any', encoding: 'bogus' }, ['any', 'sgr']]) {
      const p = writeHandoffManifest(dir, 'o', [entry(mouse)]);
      assert.throws(() => readHandoffManifest(p), /mirrorSeed\.mouse must be \{tracking, encoding\}/, JSON.stringify(mouse));
      assert.ok(fs.existsSync(p), 'a rejected manifest is validated before it is consumed');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('REAL strip + REAL successor -- a handoff of a mirror in alt-screen with mouse any/sgr restores both on the successor', async () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ctm-altscreen-mouse-'));
  const { createHandoff } = loadHandoffWithFakePty();
  const real = bindRealHeadless();
  try {
    await real.mirrorWith('ac0c-old', '\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h' + 'agent transcript\r\n');
    const { manifest, seedDiag } = await oldHostManifest(dir, { serialize: real.serialize, sessionId: 'ac0c-old' });
    const seed = manifest.entries[0].mirrorSeed;
    assert.doesNotMatch(seed.data, /\x1b\[\?100[0236]h|\x1b\[\?1015h/, 'the REAL serialize strips the mouse enables');
    assert.deepEqual(seed.mouse, { tracking: 'any', encoding: 'sgr' });
    assert.equal(seedDiag.details.seedMouseApplied, true);
    // The successor is a different session id on the same real headless service.
    manifest.entries[0].sessionId = 'ac0c-new';
    const manifestPath = path.join(dir, 'successor.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const succSent = [];
    const succ = createHandoff({
      hostId: 'pool-new', workerPath: '/nonexistent', controlSocketPath: path.join(dir, 'c.sock'), listSessions: () => [], serialize: () => null,
      mirrorStatus: real.mirrorStatus, headless: real.headless, send: (m) => succSent.push(m),
    });
    assert.equal(await succ.restore(manifestPath, { adopt: () => {}, markInvalid: (e, err) => assert.fail(err.message) }), 1);
    const restored = await sharedWaitFor(() => succSent.find((m) => m.event === 'host-handoff-mirror-restored') || null, { intervalMs: 10, label: 'restored diagnostic' });
    assert.equal(restored.details.mirror.bufferType, 'alternate');
    assert.equal(restored.details.mirror.mouseTracking, seedDiag.details.mouseBefore.tracking);
    assert.equal(restored.details.mirror.mouseEncoding, seedDiag.details.mouseBefore.encoding);
    const status = await real.mirrorStatus('ac0c-new');
    assert.equal(status.bufferType, 'alternate');
    assert.equal(status.mouseTracking, 'any');
    assert.equal(status.mouseEncoding, 'sgr');
    const changes = await sharedWaitFor(() => {
      const all = real.posted.filter((m) => m.type === 'mirror-mode-change' && m.sessionId === 'ac0c-new').flatMap((m) => m.changes);
      return all.some((c) => c.mode === 1003) && all.some((c) => c.mode === 1006) ? all : null;
    }, { intervalMs: 10, label: 'seed mode timeline' });
    for (const mode of [1003, 1006]) assert.ok(changes.some((c) => c.mode === mode && c.set === true && c.seed === true), `timeline carries a seed set of ${mode}`);
  } finally {
    await real.headless.handleMessage({ type: 'destroy', sessionId: 'ac0c-old' });
    await real.headless.handleMessage({ type: 'destroy', sessionId: 'ac0c-new' });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mouse.tracking none -- the successor seed feed is byte-identical to mirrorSeed.data and seedMouseApplied is false', async () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ctm-mouse-none-'));
  const { createHandoff } = loadHandoffWithFakePty();
  try {
    const SEED = '\x1b[?1049h plain';
    const { manifest, seedDiag } = await oldHostManifest(dir, { serialize: async () => ({ data: SEED, cols: 80, rows: 24, mouse: { tracking: 'none', encoding: 'sgr' } }), sessionId: 'ac0d' });
    assert.equal(seedDiag.details.seedMouseApplied, false);
    assert.equal(manifest.entries[0].mirrorSeed.data, SEED);
    const manifestPath = path.join(dir, 'successor.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const fed = [];
    const succ = createHandoff({
      hostId: 'pool-new', workerPath: '/nonexistent', controlSocketPath: path.join(dir, 'c.sock'), listSessions: () => [], serialize: () => null,
      headless: { handleMessage: async (m) => { fed.push(m); } }, send: () => {},
    });
    assert.equal(await succ.restore(manifestPath, { adopt: () => {}, markInvalid: (e, err) => assert.fail(err.message) }), 1);
    const feeds = fed.filter((m) => m.type === 'feed');
    assert.equal(feeds.length, 1);
    assert.equal(feeds[0].data, SEED);
    assert.equal(feeds[0].seed, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------------------------
// (fixture process leak): the startHandoffPool hosts used to be SIGKILLed
// without terminating the PTY sessions they started, so the recovery-notice providers that
// are MEANT to survive their test's assertion leaked as orphans reparented to pid 1, loading
// the host. The per-host teardown above now kills them; this
// file-level guard is the ratchet: if a future fixture starts a process with this marker and
// forgets to record it, the run FAILS here instead of silently leaking it onto the host.
// The marker is startRecoveryNoticeSession()'s own provider command line (`-- resume
// <nativeThreadId>`), which exists nowhere else in the repo.
//
// Scoping: sibling worktrees run THIS SAME FILE concurrently (parallel test
// gates), and their providers carry the identical marker and SIGHUP source. So neither the
// marker nor a ppid-1/SIGHUP shape can identify OUR leaks. What does: every provider this
// run starts embeds its host's dataDir in its command line (the -e source writes
// <dataDir>/<sessionId>.signal), and every startHandoffPool dataDir is a fresh mkdtemp
// unique to THIS run. dataDir containment therefore can never match a concurrent sibling
// run's provider (different mkdtemp) or a pre-run orphan (cannot contain a directory this
// run just created) -- which is also why no pre-run snapshot is needed.
// ---------------------------------------------------------------------------------------------
const RECOVERY_LEAK_MARKER = 'resume 11111111-2222-4333-8444-555555555555';

// Every startHandoffPool call adds its dataDir here (see startHandoffPool).
const runDataDirs = new Set();

function listRecoveryMarkerPids() {
  let out = '';
  try {
    out = execFileSync('pgrep', ['-f', RECOVERY_LEAK_MARKER], { encoding: 'utf8' });
  } catch (err) {
    if (err.status === 1) return []; // pgrep: no match -- the pass shape
    throw err; // a real pgrep failure (bad flag, EPERM) must not read as "no orphans"
  }
  return out.split('\n').map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
}

function commandLineOf(pid) {
  try { return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim(); }
  catch { /* expected: the process may be gone between pgrep and ps (a reaped teardown) */ return ''; }
}

// A just-killed child that its (also dying) parent has not reaped yet is a ZOMBIE -- no live
// provider left. Only a genuinely live process counts as a leak; zombies and
// gone-before-classification pids are passing states.
function isLiveProcess(pid) {
  let state = '';
  try {
    state = execFileSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch { /* expected: raced with reaping during classification */ return false; }
  return state !== '' && state !== 'Z' && state.toUpperCase() !== 'X';
}

// THIS run's leaked provider: a live marker process whose command line still carries a
// dataDir this run created. A sibling worktree's concurrent run of this same file uses its
// own mkdtemp dataDirs, so its providers -- healthy, orphaned, or leaked -- never match.
function isOwnRunLeakedProvider(pid) {
  if (!isLiveProcess(pid)) return false;
  const command = commandLineOf(pid);
  if (!command) return false;
  for (const dir of runDataDirs) {
    if (command.includes(dir)) return true;
  }
  return false;
}

test.after(() => {
  if (!runDataDirs.size) return; // no pool host was ever created -- nothing is ours
  const orphans = listRecoveryMarkerPids().filter(isOwnRunLeakedProvider);
  if (!orphans.length) return;
  const detail = execFileSync('ps', ['-o', 'pid=,ppid=,etime=,command=', '-p', orphans.join(',')], { encoding: 'utf8' });
  assert.fail(`fixture leak: ${orphans.length} recovery-notice provider process(es) survived this run:\n${detail}`);
});
