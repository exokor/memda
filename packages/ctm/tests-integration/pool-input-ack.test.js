'use strict';

// The A2 fault helper reaches this test's pool child through NODE_OPTIONS --require, a path the
// impact graph cannot resolve -- so it is declared here as a real input of this file's verdict
// (same for hang-threadpool.js in the matching case). Globs resolve against this file's dir.
// @test-inputs: ../tests/helpers/a2-ipc-write-fault.js ../tests/helpers/hang-threadpool.js

// Forks the REAL
// session-host-pool-process.js, spawns a real `cat` PTY, and proves:
//   - every 'input' frame gets exactly one 'input-ack' carrying the SAME inputSeq, with
//     outcome 'written' once the bytes actually land, and the bytes echo back on 'data'
//     (cat echoes stdin to stdout).
//   - With tests/helpers/hang-threadpool.js preloaded (fs.write/fs.access/
//     fs.promises.readFile patched to never settle -- the exact production fault that
//     froze primary), input STILL arrives, is STILL acked 'written', and STILL echoes,
//     while the host-threadpool monitor separately goes 'stalled' within 10s -- proving
//     the input path (fs.writeSync, event-loop only) never touches the libuv threadpool.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { fork } = require('node:child_process');
const crypto = require('node:crypto');

const { resolveRealNode } = require('../lib/real-node');
const { createSessionHostManager } = require('../lib/session-host-manager');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');

const HANG_GUARD_MS = hangGuardMsFor(__filename);

const HANG_HELPER = path.join(__dirname, '..', 'tests', 'helpers', 'hang-threadpool.js');

// The pool child is forked with stdio ['ignore', logFd, logFd, 'ipc'] (lib/session-host-manager.js
// _openHostLogFd), so its own stdout/stderr -- including the fault helper's per-write lines -- land
// in a log file under the manager's data dir. Read them back as evidence.
function readPoolLog(dataDir) {
  const chunks = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.log')) {
        try { chunks.push(`--- ${entry.name} ---\n${fs.readFileSync(full, 'utf8')}`); } catch { /* unreadable: skipped */ }
      }
    }
  };
  walk(dataDir);
  return chunks.join('\n').slice(-4000);
}

function tmpDataDir(prefix) {
  return fs.mkdtempSync(path.join('/tmp', prefix));
}

// Test-side wait deadline = the file's hang guard, never a shorter literal.
// The child's exit is the terminal event: a wait on a dead pool fails fast with its code.
function waitForMessage(child, predicate, timeoutMs = HANG_GUARD_MS) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for a matching message`));
    }, timeoutMs);
    function onMessage(msg) {
      if (!predicate(msg)) return;
      cleanup();
      resolve(msg);
    }
    function onExit(code, signal) {
      cleanup();
      reject(new Error(`pool process exited (code=${code}, signal=${signal}) before a matching message`));
    }
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

function forkPool(dataDir, extraExecArgv = []) {
  return fork(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    execArgv: extraExecArgv,
    env: {
      ...process.env,
      CTM_PROCESS_ROLE: 'ctm-session-host-pool',
      CTM_DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

async function spawnCatSession(child, sessionId) {
  child.send({
    type: 'start',
    sessionId,
    cmd: 'cat',
    args: [],
    cwd: process.cwd(),
    env: process.env,
    cols: 80,
    rows: 24,
  });
  await waitForMessage(child, (msg) => msg?.type === 'started' && msg.sessionId === sessionId);
}

test('every input frame gets exactly one written input-ack and the bytes echo back', async (t) => {
  const dataDir = tmpDataDir('ctm-pool-input-ack-test-');
  const child = forkPool(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();
  await spawnCatSession(child, sessionId);

  const inputSeq = 7;
  const dataPromise = waitForMessage(
    child,
    (msg) => msg?.type === 'data' && msg.sessionId === sessionId && String(msg.data || '').includes('hello-ack'),
  );
  const ackPromise = waitForMessage(
    child,
    (msg) => msg?.type === 'input-ack' && msg.sessionId === sessionId && msg.inputSeq === inputSeq,
  );
  child.send({ type: 'input', sessionId, data: 'hello-ack\n', inputSeq });

  const [ack, dataMsg] = await Promise.all([ackPromise, dataPromise]);
  assert.equal(ack.outcome, 'written');
  assert.equal(ack.bytes, Buffer.byteLength('hello-ack\n', 'utf8'));
  assert.equal(typeof ack.ms, 'number');
  assert.ok(String(dataMsg.data || '').includes('hello-ack'));

  // Legacy caller with no inputSeq: still written, acked with inputSeq 0.
  const legacyAck = waitForMessage(
    child,
    (msg) => msg?.type === 'input-ack' && msg.sessionId === sessionId && msg.inputSeq === 0,
  );
  child.send({ type: 'input', sessionId, data: 'x' });
  const legacy = await legacyAck;
  assert.equal(legacy.outcome, 'written');
});

test('with the host fs.write/fs.access hung, input still arrives, acks written, and echoes, while host-threadpool goes stalled within 10s', async (t) => {
  const dataDir = tmpDataDir('ctm-pool-input-ack-hang-test-');
  const child = forkPool(dataDir, ['--require', HANG_HELPER]);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();
  await spawnCatSession(child, sessionId);

  // The whole point: the input path (fs.writeSync on the event loop) is unaffected by
  // the hung ASYNC fs.write/fs.access/fs.promises.readFile -- prove it BEFORE the stall
  // is even observed, then again after, then confirm the monitor still names the stall.
  async function typeAndConfirm(inputSeq, text) {
    const dataPromise = waitForMessage(
      child,
      (msg) => msg?.type === 'data' && msg.sessionId === sessionId && String(msg.data || '').includes(text.trim()),
    );
    const ackPromise = waitForMessage(
      child,
      (msg) => msg?.type === 'input-ack' && msg.sessionId === sessionId && msg.inputSeq === inputSeq,
    );
    child.send({ type: 'input', sessionId, data: text, inputSeq });
    const [ack] = await Promise.all([ackPromise, dataPromise]);
    assert.equal(ack.outcome, 'written');
  }

  await typeAndConfirm(1, 'still-alive-1\n');

  const STALL_BOUND_MS = 10_000;
  const stalledFrame = await waitForMessage(
    child,
    (msg) => msg?.type === 'host-threadpool' && msg.state === 'stalled',
    STALL_BOUND_MS,
  );
  assert.equal(stalledFrame.state, 'stalled');

  // Input keeps working even while the pool's threadpool monitor reports
  // stalled -- the fault that froze primary (fs.write on the threadpool for keystrokes)
  // no longer reaches this path at all.
  await typeAndConfirm(2, 'still-alive-2\n');
});

// ---------------------------------------------------------------------------------------------
// ipc-replay-repro: the IPC replay behavior this file pins down.
//
// The claim under test: a manager's own IPC `message` path can deliver an ALREADY-CONSUMED
// incarnation's frame as if it belonged to the session that currently owns that sessionId.
// lib/session-host-manager.js routes a pool frame by `this.hosts.get(msg.sessionId)` -- the
// CURRENT adapter -- and lib/host-input-ack.js's dispatchOwnedInputAck then only checks that the
// adapter it was HANDED is the routed one (`manager.hosts.get(sessionId) === origin`) plus
// `!closed && !ptyClosed`. Nothing in that chain carries the frame's incarnation.
//
// This file does NOT call _handlePoolMessage with a synthesised frame. It drives the real
// transports: a real workers/session-host-pool-process.js, a real /bin/cat PTY, the real socket
// control flip and the real parent-side IPC PIPE. The two halves of the mechanism, and why each
// step is the real thing:
//
//   1. The pool mirrors every frame to BOTH transports: sendNow() -> process.send(msg) AND
//      writeFrame(activeControlConn, msg). While the manager's transport is 'socket' it DROPS the
//      IPC copy (child.on('message') returns early), so an IPC copy is only ever dispatched later,
//      if the parent's read side was stopped when it was written.
//   2. Symbol(kChannelHandle) on the forked child is the native PIPE; Pipe.prototype.readStop() /
//      readStart() hold and release the WHOLE parent-side IPC FIFO (verified on the pinned Node:
//      5 frames sent while stopped arrived in order after readStart, 0 before). A stopped read is
//      what makes the stale frame survive the destroy/recreate it was written before.
//
// Sequence proved here: pause the pipe BEFORE the original keystroke -> original write succeeds
// (its IPC copy stays unread; its socket copy is correctly acked to the original adapter) ->
// real destroySession -> recreate the SAME sessionId in the SAME pool -> drop the control
// connection (the real 'close' backflip sets the manager's transport back to 'ipc') -> the
// recreated incarnation's own write of the SAME bytes/inputSeq FAILS with EIO (tests/helpers/
// a2-ipc-write-fault.js, marker write #2) -> resume the pipe. The unread FIFO then drains into a
// manager whose transport is 'ipc' again, and each stale frame is routed to whoever holds that
// sessionId NOW.
//
// The assertion: a 'written' input-ack may not attest the recreated adapter (that incarnation's own
// write failed with EIO, so it cannot have produced one). The observed sequence
// of the stale exit/host-closed frames that follow it is recorded, not asserted.
const A2_FAULT_HELPER = path.join(__dirname, '..', 'tests', 'helpers', 'a2-ipc-write-fault.js');
// Hermetic PTY env: a runner shell exporting CTM_WORKER_AGENT would turn /bin/cat into a
// worker-display session (same fix as tests-integration/pool-threadpool-evacuation.test.js).
const { CTM_WORKER_AGENT: _omitWorkerAgent, ...plainSessionEnv } = process.env;

test('a stale IPC input-ack from a destroyed incarnation must not attest the recreated session', async (t) => {
  const dataDir = tmpDataDir('ctm-pool-a2-ipc-replay-');
  const sessionId = crypto.randomUUID();
  // Identical bytes for both incarnations: the point is that the two writes are indistinguishable
  // by payload, only by outcome.
  const marker = `a2ipc-replay-${crypto.randomUUID()}`;
  const INPUT_SEQ = 1;

  // The fault helper reaches the pool through NODE_OPTIONS: the manager forks its pool with
  // execArgv: [] and `env: {...process.env, CTM_PROCESS_ROLE: 'ctm-session-host-pool'}`, so this is
  // the one sanctioned way in (same pattern as hang-threadpool.js in the test above). Set here and
  // restored in t.after -- never at module top level.
  const priorNodeOptions = process.env.NODE_OPTIONS;
  const priorMarker = process.env.CTM_TEST_A2_IPC_MARKER;
  // PREPEND, do not append: packages/ctm/tests/env-guard.js rides this same NODE_OPTIONS into
  // every spawned child and DELETES CTM_PROCESS_ROLE (its STRIP list) as it loads. Loading the fault
  // helper first is what lets it capture the role + marker the manager handed the pool child; loaded
  // after, the child logs '[test-env-guard] cleared inherited primary env: CTM_PROCESS_ROLE' and the
  // helper captures nothing.
  process.env.NODE_OPTIONS = `--require ${A2_FAULT_HELPER}${priorNodeOptions ? ` ${priorNodeOptions}` : ''}`;
  process.env.CTM_TEST_A2_IPC_MARKER = marker;

  const acks = [];
  const ipcFrames = [];
  const childLog = [];
  const identity = { old: null, current: null };
  const manager = createSessionHostManager({
    usePool: true,
    dataDir,
    logger: { log: (line) => childLog.push(String(line)), warn: (line) => childLog.push(String(line)) },
    onInputAck: (sid, ack, origin) => {
      acks.push({
        sessionId: sid,
        inputSeq: ack.inputSeq,
        outcome: ack.outcome,
        code: ack.code ?? null,
        // Which INCARNATION the manager says this ACK came from -- identity, not a timestamp.
        attestor: origin === identity.old ? 'old' : (origin === identity.current ? 'current' : 'other'),
      });
    },
  });

  // Frame-ingress spy: records every frame the manager actually INGESTS (with the transport that
  // was active at that instant) and forwards it unchanged, so the manager's own routing still runs.
  // Observation only -- the same seam tests-integration/pool-threadpool-evacuation.test.js uses for
  // its frame funnel. The recreated incarnation's 'started' MUST be awaited here rather than on the
  // raw IPC pipe: while the pipe is stopped its IPC copy is deliberately unread.
  const ingress = [];
  const ingestFrame = manager._handlePoolMessage.bind(manager);
  manager._handlePoolMessage = (msg, sourceChild = null) => {
    ingress.push({
      via: manager._poolTransport,
      type: msg?.type,
      sessionId: msg?.sessionId,
      inputSeq: msg?.inputSeq,
      outcome: msg?.outcome,
      code: msg?.code ?? null,
    });
    return ingestFrame(msg, sourceChild);
  };

  let ipcHandle = null;
  let readStopped = false;
  let poolExit = null;
  t.after(async () => {
    // The causal trace is evidence, so it is emitted on the failing path too (a RED repro keeps
    // its receipt). Bounded: the last 40 raw IPC frames only.
    t.diagnostic(`A2 trace: ${JSON.stringify({
      acks,
      ingress,
      ipcFramesTail: ipcFrames.slice(-40),
      poolExit,
      poolClosed: !!manager._poolClosed,
      transport: manager._poolTransport,
      childLog: childLog.slice(-20),
      poolLog: readPoolLog(dataDir),
    })}`);
    // Release the read side first: a stopped pipe must never outlive the fixture.
    if (readStopped && ipcHandle) { try { ipcHandle.readStart(); } catch { /* best-effort */ } }
    try { if (manager._poolChild) sigkillSessionHost(manager._poolChild); } catch { /* expected: may already be gone */ }
    if (priorNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = priorNodeOptions;
    if (priorMarker === undefined) delete process.env.CTM_TEST_A2_IPC_MARKER; else process.env.CTM_TEST_A2_IPC_MARKER = priorMarker;
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  const spawnPooled = () => manager.createPty({
    sessionId,
    cmd: '/bin/cat',
    args: [],
    cwd: os.tmpdir(),
    env: plainSessionEnv,
    cols: 80,
    rows: 24,
  });

  const original = spawnPooled();
  identity.old = original;
  const poolChild = manager._poolChild;
  assert.ok(poolChild, 'createPty must fork the real pool child synchronously');
  const kChannelHandle = Object.getOwnPropertySymbols(poolChild).find((s) => s.description === 'kChannelHandle');
  assert.ok(kChannelHandle, 'the pinned Node must expose Symbol(kChannelHandle) on the forked child');
  ipcHandle = poolChild[kChannelHandle];
  assert.equal(typeof ipcHandle?.readStop, 'function', 'the native IPC PIPE must expose readStop()');
  assert.equal(typeof ipcHandle?.readStart, 'function', 'the native IPC PIPE must expose readStart()');

  // Read-only observer on the raw IPC FIFO, attached before the pool's first frame can arrive.
  poolChild.on('exit', (code, signal) => { poolExit = { code, signal }; });
  poolChild.on('message', (msg) => ipcFrames.push({
    type: msg?.type,
    sessionId: msg?.sessionId,
    inputSeq: msg?.inputSeq,
    outcome: msg?.outcome,
    code: msg?.code ?? null,
  }));

  await waitFor(
    () => (manager._poolTransport === 'socket' && manager._poolSocketConn && !manager._poolSocketConn.destroyed ? true : null),
    { timeoutMs: HANG_GUARD_MS, label: 'pool control flip to socket' },
  );
  await waitFor(
    () => (ipcFrames.some((f) => f.type === 'started' && f.sessionId === sessionId) ? true : null),
    { timeoutMs: HANG_GUARD_MS, label: 'original incarnation started frame observed on IPC' },
  );

  // The pause, before the original input: every IPC copy the pool emits from here on stays unread.
  ipcHandle.readStop();
  readStopped = true;
  const stoppedAt = ipcFrames.length;

  original.write(marker, { inputSeq: INPUT_SEQ });
  await waitFor(
    () => (acks.some((a) => a.attestor === 'old' && a.inputSeq === INPUT_SEQ && a.outcome === 'written') ? true : null),
    { timeoutMs: HANG_GUARD_MS, label: "original incarnation's write really landed (socket transport)" },
  );

  const destroyed = await manager.destroySession(sessionId);
  assert.equal(destroyed.status, 'closed', 'the original incarnation must be really destroyed');
  // The old PTY's own 'exit' is emitted AFTER cleanupSession's host-closed (proc.onExit runs on its
  // own drain timer), so by then the manager's control connection is gone and the surviving copy is
  // the IPC one. Consume the socket copy here, while the connection is still alive, so the destroyed
  // incarnation's exit is attributed to the (already closed) ORIGINAL adapter instead of closing the
  // recreated one later.
  await waitFor(
    () => (ingress.some((f) => f.type === 'exit' && f.sessionId === sessionId) ? true : null),
    { timeoutMs: HANG_GUARD_MS, label: "original incarnation's PTY exit consumed before the recreate" },
  );

  // Watermark: every frame ingested up to here can only belong to the original incarnation. The
  // pool mirrors each frame to BOTH transports, so one frame may legally be ingested twice while
  // the boot-time flip is in flight -- counting 'started' frames globally would therefore let the
  // ORIGINAL incarnation satisfy a "the recreated one started" barrier. The recreated incarnation's
  // 'started' is the first one to arrive after this watermark, over the socket (the transport
  // actually in use), so it is the only thing that can satisfy the barrier below.
  const afterDestroy = ingress.length;

  const current = spawnPooled();
  identity.current = current;
  await waitFor(
    () => (ingress.slice(afterDestroy).some((f) => f.type === 'started' && f.sessionId === sessionId && f.via === 'socket') ? true : null),
    { timeoutMs: HANG_GUARD_MS, label: 'recreated incarnation started frame ingested (socket transport)' },
  );

  // The real backflip: the manager returns to IPC once its control connection is gone.
  const conn = manager._poolSocketConn;
  assert.ok(conn && !conn.destroyed, 'the pool control connection must still be open before the backflip');
  conn.destroy();
  await waitFor(
    () => (manager._poolTransport === 'ipc' ? true : null),
    { timeoutMs: HANG_GUARD_MS, label: 'pool transport backflip to ipc' },
  );

  // The recreated incarnation's OWN write: same bytes, same inputSeq, different incarnation. The
  // preloaded fault passes marker write #1 and throws EIO on #2, so this one really fails.
  assert.equal(manager.hosts.get(sessionId), current, 'the recreated adapter must own the route at write time');
  assert.equal(!!current.closed, false, 'the recreated adapter must not be closed before its own write');
  assert.equal(!!current.ptyClosed, false, 'the recreated adapter must not be ptyClosed before its own write');
  assert.equal(current.write(marker, { inputSeq: INPUT_SEQ }), true, "the recreated incarnation's write must be posted");
  assert.equal(
    ipcFrames.filter((f) => f.type === 'input-ack').length,
    0,
    'nothing may have been read off the stopped IPC pipe before the resume',
  );

  // Causal CHILD proof before the resume: the pool's own log file (its stdio logFd, independent of
  // the stopped IPC pipe) carries the helper's per-write line, so an observed EIO here is the child
  // really failing THIS write -- not the manager's ACK routing, and not the resume race.
  await waitFor(
    () => {
      const log = readPoolLog(dataDir);
      return log.includes('marker-write #2') && log.includes('-> EIO') ? true : null;
    },
    { timeoutMs: HANG_GUARD_MS, label: "pool child really failed the recreated incarnation's marker write (EIO)" },
  );

  ipcHandle.readStart();
  readStopped = false;
  await waitFor(
    () => (ipcFrames.some((f) => f.type === 'input-ack' && f.inputSeq === INPUT_SEQ && f.outcome === 'failed') ? true : null),
    { timeoutMs: HANG_GUARD_MS, label: "recreated incarnation's EIO failure drained over IPC" },
  );

  const failedFrame = ipcFrames.find((f) => f.type === 'input-ack' && f.inputSeq === INPUT_SEQ && f.outcome === 'failed');
  assert.equal(failedFrame.code, 'EIO', "the recreated incarnation's own write must have failed with EIO");

  const trace = {
    acks,
    ingress,
    ipcFramesAfterResume: ipcFrames.slice(stoppedAt),
    recreatedAdapterState: { closed: !!current.closed, ptyClosed: !!current.ptyClosed },
    childLog,
  };
  // THE assertion of record: the recreated adapter's own write failed with EIO, so it cannot have
  // produced a 'written' ACK. Any 'written' ACK the manager hands it therefore attests an
  // incarnation that is gone.
  assert.deepEqual(
    acks.filter((a) => a.attestor === 'current' && a.inputSeq === INPUT_SEQ && a.outcome === 'written'),
    [],
    `a 'written' input-ack from the DESTROYED incarnation was delivered as attesting the RECREATED adapter -- trace: ${JSON.stringify(trace)}`,
  );
});

// ── client/PTY row-count wedge ──────────────────────────────────────────────────────────
// The pty must be SPAWNED at -- and `started` must REPORT -- the latest committed grid, not the grid the
// `start` frame carried. `startSession` awaits twice before pty.spawn (the headless `create`, then
// `waitForLaunchCommand`); a `resize` that lands in that window was recorded (`sessionCols/sessionRows`
// in the dedicated worker, `state.cols/state.rows` in the pool) but resized nothing, because no pty
// existed yet. The old code then spawned from the start frame's locals and re-published them, so the
// server adopted the grid the pty was NOT born with as truth and the PTY stayed taller than the client
// for the life of the session -- the streamer's DECSTBM pin row then lands inside the client's scroll
// region and the bottom-pinned composer row is scrolled away.
//
// Hermetic and real: the SAME forked worker this file already drives (pool via forkPool, dedicated via
// forkDedicated below), IPC-only, sent `start` 203x47 plus `resize` 166x44 in the same turn -- the
// reproduction probe's sequence. Three assertions per worker: the `started` receipt, the pty's own
// kernel winsize, and the embedded headless mirror's rowGrid.
const GRID_REPORTER = 'i=0; while [ $i -lt 40 ]; do stty size; i=$((i+1)); sleep 0.05; done';

// The dedicated host worker, forked exactly the way forkPool forks the pool: parent IPC only
// (CTM_HOST_CONTROL_SOCKET empty -- these frames never travel over the control socket), with the host's
// own writes parked in the fixture data dir.
function forkDedicated(dataDir) {
  return fork(path.join(__dirname, '..', 'workers', 'session-host-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: {
      ...process.env,
      CTM_PROCESS_ROLE: 'ctm-session-host',
      CTM_HOST_CONTROL_SOCKET: '',
      CTM_DATA_DIR: dataDir,
      CTM_HOST_SNAPSHOT_DIR: path.join(dataDir, 'snapshots'),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

async function assertLatestCommittedGrid(child, label) {
  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = `grid-${process.pid}-${label}`;

  // The pty's own eye-witness of the grid it was really born at: `stty size` reads the KERNEL winsize
  // off the slave, so it cannot be satisfied by anything the client or the manager believes.
  const chunks = [];
  child.on('message', (msg) => {
    if (msg?.type === 'data' && msg.sessionId === sessionId) chunks.push(String(msg.data || ''));
  });
  const ptyGrid = () => {
    const seen = [...chunks.join('').matchAll(/(\d+)\s+(\d+)/g)];
    return seen.length ? { rows: Number(seen[seen.length - 1][1]), cols: Number(seen[seen.length - 1][2]) } : null;
  };

  // The commit of the resize must be ORDERED before the spawn, and the only thing that can order
  // two frames to a host is the transport itself -- so the resize frame goes first. The host handles IPC
  // frames in arrival order, so it records the committed grid before `startSession` runs and the creation
  // grid can no longer win by outrunning the resize's delivery.
  //
  // The previous shape sent `start` first and depended on the resize arriving during the host's pre-spawn
  // awaits (`waitForLaunchCommand`, the headless `create`). That window is ~6 ms on an idle box and can
  // close under load: `start` and `resize` are two independent async IPC writes, and nothing in the
  // protocol or the product orders the second behind the first `await`. Measured 1/30 on the release gate
  // (host load ~35-39); 10/10 red with a 10 ms artificial delay in that window, 0/120 red at 0 ms.
  child.send({ type: 'resize', sessionId, cols: 166, rows: 44 });
  child.send({
    type: 'start',
    sessionId,
    cmd: '/bin/sh',
    args: ['-c', GRID_REPORTER],
    cwd: process.cwd(),
    env: plainSessionEnv,
    cols: 203,
    rows: 47,
  });

  const started = await waitForMessage(child, (msg) => msg?.type === 'started' && msg.sessionId === sessionId);
  assert.deepEqual({ cols: started.cols, rows: started.rows }, { cols: 166, rows: 44 },
    `${label}: the started receipt must report the LATEST committed grid, not the start frame grid`);

  await waitFor(() => ptyGrid(), { timeoutMs: HANG_GUARD_MS, label: `${label} pty grid report` });
  assert.deepEqual(ptyGrid(), { rows: 44, cols: 166 },
    `${label}: the PTY itself (kernel winsize) must be at the committed grid, not the create grid`);

  // The embedded mirror must end at the same grid: a resize that raced the mirror's creation (or was
  // dropped before the spawn) may not be lost, or every snapshot it serves carries the wrong height.
  const requestId = `grid-mirror-${process.pid}-${label}`;
  child.send({ type: 'headless', sessionId, message: { type: 'mirror-status', sessionId, requestId, withRowDigests: true } });
  const reply = await waitForMessage(child, (msg) => msg?.type === 'headless-message' && msg.message?.requestId === requestId);
  assert.ok(reply.message.rowGrid, `${label}: mirror-status must report the mirror grid`);
  assert.deepEqual({ cols: reply.message.rowGrid.cols, rows: reply.message.rowGrid.rows }, { cols: 166, rows: 44 },
    `${label}: the embedded mirror must end at the committed grid too`);
}

test('the dedicated host worker spawns the pty at the LATEST committed grid', async (t) => {
  const dataDir = tmpDataDir('ctm-grid-dedicated-');
  const child = forkDedicated(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });
  await assertLatestCommittedGrid(child, 'dedicated');
});

test('the pool host worker spawns the pty at the LATEST committed grid', async (t) => {
  const dataDir = tmpDataDir('ctm-grid-pool-');
  const child = forkPool(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });
  await assertLatestCommittedGrid(child, 'pool');
});

// ── restart-unreachable: a frame that arrives before the writer exists ─────────────────────
//
// The host's start path awaits the launch-command probe and the (synchronous) pty.spawn before it
// creates the input writer in attachSessionProcess, so an 'input' frame sent in the SAME TICK as
// 'start' lands in that window (measured 9/10 on this host).
// Before such a frame was discarded silently: no write, no 'input-ack', no log --
// and the restore flush posts into exactly that window, then promoted the entry as delivered.
//
// The launcher below additionally gates the CHILD behind a file the test creates, so "the bytes
// reached the child exactly once, in arrival order" is asserted on the child's own sink file and on
// the acks, never on a timing window.
const GATE_LAUNCHER = [
  '#!/bin/sh',
  'while [ ! -e "$1" ]; do sleep 0.02; done',
  'exec /bin/cat > "$2"',
  '',
].join('\n');

function collectFrames(child) {
  const frames = [];
  const onMessage = (msg) => { frames.push(msg); };
  child.on('message', onMessage);
  return { frames, stop: () => child.off('message', onMessage) };
}

test('an input frame sent between start and the writer attach is queued, then delivered once in order', async (t) => {
  const dataDir = tmpDataDir('ctm-pool-preattach-input-');
  const workDir = fs.mkdtempSync(path.join('/tmp', 'ctm-pool-preattach-work-'));
  const child = forkPool(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();
  const launcher = path.join(workDir, 'gate-launch.sh');
  const gate = path.join(workDir, 'gate');
  const sink = path.join(workDir, 'sink.txt');
  fs.writeFileSync(launcher, GATE_LAUNCHER, { mode: 0o755 });

  const { frames, stop } = collectFrames(child);
  t.after(stop);

  const payloads = ['PRE-A\n', 'PRE-B\n', 'PRE-C\n'];
  child.send({ type: 'start', sessionId, cmd: launcher, args: [gate, sink], cwd: workDir, env: process.env, cols: 80, rows: 24 });
  // Same tick as 'start': attachSessionProcess has not created the writer yet, so these take the
  // pre-attach queue. A host that drops them instead loses the whole run (no sink content, no acks).
  payloads.forEach((data, index) => child.send({ type: 'input', sessionId, data, inputSeq: index + 1 }));

  await waitForMessage(child, (msg) => msg?.type === 'started' && msg.sessionId === sessionId);
  fs.writeFileSync(gate, 'go\n'); // "the launch completes" only here

  await waitFor(() => {
    try { return fs.readFileSync(sink, 'utf8') === payloads.join('') ? true : null; } catch { return null; /* not created yet */ }
  }, { timeoutMs: HANG_GUARD_MS, label: 'the child sink received every queued byte exactly once, in arrival order' });
  await waitFor(
    () => (frames.filter((f) => f?.type === 'input-ack' && f.sessionId === sessionId).length === payloads.length ? true : null),
    { timeoutMs: HANG_GUARD_MS, label: 'exactly one input-ack per queued frame' },
  );

  const acks = frames.filter((f) => f?.type === 'input-ack' && f.sessionId === sessionId);
  assert.equal(fs.readFileSync(sink, 'utf8'), payloads.join(''),
    'the bytes reached the child exactly once, in arrival order');
  payloads.forEach((data, index) => {
    const ack = acks.find((a) => Number(a.inputSeq) === index + 1);
    assert.ok(ack, `frame ${index + 1} must be acked -- a silently discarded frame has no ack at all`);
    assert.equal(ack.outcome, 'written', `frame ${index + 1} must be honestly acked written (${JSON.stringify(ack)})`);
    assert.equal(ack.bytes, Buffer.byteLength(data, 'utf8'));
  });
});

test('a start that fails answers every queued frame with a failed input-ack naming why', async (t) => {
  const dataDir = tmpDataDir('ctm-pool-preattach-spawnfail-');
  const child = forkPool(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();
  const { frames, stop } = collectFrames(child);
  t.after(stop);

  // A launch command that can never resolve: both probes fail and the start takes the spawn-failed
  // path (lib/agent-cli-update-wait.js), so the frames sent with it are queued and never written.
  child.send({ type: 'start', sessionId, cmd: path.join(os.tmpdir(), 'no-such-cli'), args: [], cwd: os.tmpdir(), env: process.env, cols: 80, rows: 24 });
  child.send({ type: 'input', sessionId, data: 'FAIL-1\n', inputSeq: 1 });
  child.send({ type: 'input', sessionId, data: 'FAIL-2\n', inputSeq: 2 });

  await waitFor(
    () => (frames.filter((f) => f?.type === 'input-ack' && f.sessionId === sessionId).length === 2 ? true : null),
    { timeoutMs: HANG_GUARD_MS, label: 'one failed input-ack per queued frame' },
  );
  const acks = frames.filter((f) => f?.type === 'input-ack' && f.sessionId === sessionId)
    .map((a) => ({ inputSeq: Number(a.inputSeq), outcome: a.outcome, code: a.code, bytes: a.bytes }));
  assert.deepEqual(acks, [
    { inputSeq: 1, outcome: 'failed', code: 'spawn_failed', bytes: 0 },
    { inputSeq: 2, outcome: 'failed', code: 'spawn_failed', bytes: 0 },
  ], 'every held frame is answered, in arrival order, with a code that names why');
  assert.ok(frames.some((f) => f?.type === 'exit' && f.sessionId === sessionId && f.spawnFailed === true),
    'the failed start still reports its own exit frame');
});

test('a frame over the pre-attach queue bound is refused loudly, never dropped', async (t) => {
  const dataDir = tmpDataDir('ctm-pool-preattach-overflow-');
  const child = forkPool(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();
  const { frames, stop } = collectFrames(child);
  t.after(stop);

  child.send({ type: 'start', sessionId, cmd: path.join(os.tmpdir(), 'no-such-cli'), args: [], cwd: os.tmpdir(), env: process.env, cols: 80, rows: 24 });
  // Exactly the 1 MiB cap is admitted; the next byte is over it (lib/pty-input-writer.js declares no
  // cap of its own, so this queue owns the bound -- see PRE_ATTACH_INPUT_MAX_BYTES).
  child.send({ type: 'input', sessionId, data: 'x'.repeat(1024 * 1024), inputSeq: 1 });
  child.send({ type: 'input', sessionId, data: 'y', inputSeq: 2 });

  const overflow = await waitFor(
    () => frames.find((f) => f?.type === 'input-ack' && f.sessionId === sessionId && Number(f.inputSeq) === 2),
    { timeoutMs: HANG_GUARD_MS, label: 'the over-bound frame is refused with input_queue_full' },
  );
  assert.equal(overflow.outcome, 'failed');
  assert.equal(overflow.code, 'input_queue_full');
  assert.equal(overflow.bytes, 0);
});

test('a frame for a session the host does not know, and one for a closed PTY, are answered failed', async (t) => {
  const dataDir = tmpDataDir('ctm-pool-preattach-unknown-');
  const child = forkPool(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const { frames, stop } = collectFrames(child);
  t.after(stop);

  const unknownId = crypto.randomUUID();
  child.send({ type: 'input', sessionId: unknownId, data: 'UNKNOWN-SESSION\n', inputSeq: 11 });
  const unknownAck = await waitFor(
    () => frames.find((f) => f?.type === 'input-ack' && f.sessionId === unknownId),
    { timeoutMs: HANG_GUARD_MS, label: 'a frame for an unknown session is answered, not dropped' },
  );
  assert.deepEqual(
    { inputSeq: Number(unknownAck.inputSeq), outcome: unknownAck.outcome, code: unknownAck.code, bytes: unknownAck.bytes },
    { inputSeq: 11, outcome: 'failed', code: 'session_not_started', bytes: 0 },
  );

  // And the other end of the same branch: a session whose PTY has exited, still held for its
  // post-exit headless TTL. The frame is refused with the closer-specific code, never written.
  const closedId = crypto.randomUUID();
  child.send({ type: 'start', sessionId: closedId, cmd: '/bin/sh', args: ['-c', 'exit 0'], cwd: os.tmpdir(), env: process.env, cols: 80, rows: 24 });
  await waitForMessage(child, (msg) => msg?.type === 'exit' && msg.sessionId === closedId);
  child.send({ type: 'input', sessionId: closedId, data: 'CLOSED-SESSION\n', inputSeq: 12 });
  const closedAck = await waitFor(
    () => frames.find((f) => f?.type === 'input-ack' && f.sessionId === closedId),
    { timeoutMs: HANG_GUARD_MS, label: 'a frame for a closed PTY is answered, not dropped' },
  );
  assert.equal(closedAck.outcome, 'failed');
  assert.equal(closedAck.code, 'session_closed');
});

// ── Shared agent-memory integrity ─────────────────────────────────────
// The controlled Root prompt producer's contracts, registered ONCE into this existing integration entry
// (no new `.test.js`, no size-ceiling change). The helper drives the REAL owned-input boundary and the
// REAL prompt-origin store over a real in-memory core DB; it owns no runner wiring of its own.
const { registerPromptOriginRuntimeContracts } = require('./helpers/prompt-origin-runtime-contracts');
registerPromptOriginRuntimeContracts({ test, assert });
