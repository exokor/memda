'use strict';

// forks the REAL session-host-pool-process.js, spawns a real /bin/sh PTY that prints the measured
// claude login-picker line, and proves:
//   - with an env built by buildSandboxCliEnv (the non-primary launch env), the pool ARMS the
//     login tripwire: the PTY is SIGKILLed, a `host-diagnostic` frame with
//     event 'login-attempt-blocked' is emitted, the session exits through the normal exit path,
//     exactly one JSON line lands in $CTM_SANDBOX_TRIPWIRE_LOG, and a later 'input' frame produces
//     no bytes on 'data' (input goes through inputWriter on proc.fd, so proc.write() being a no-op
//     is not enough on its own).
//   - with an env that is NOT sandboxed (no CTM_SANDBOX_TRIPWIRE_LOG -- the primary's shape), the
//     session is never armed: no diagnostic, and the fixture keeps running.
//
// The STOP contract: a SIGTERM/SIGHUP to the pool must take the PTY's whole process
// GROUP down with it. An orphan is typically a GRANDCHILD (a real `claude` and its
// `gh auth login --web`), so the fixture below reproduces exactly that shape -- `/bin/sh` is the
// PTY leader and `sleep` is a grandchild in the same process group.
//
// No test here runs the real `gh`, `claude` or `codex`: the fixture is /bin/sh printing a measured
// login-screen line, and nothing in the sandbox env is ever executed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { fork } = require('node:child_process');
const crypto = require('node:crypto');

const { resolveRealNode } = require('../lib/real-node');
const { buildSandboxCliEnv } = require('@memda/shared/sandbox-cli-env');
const { waitFor, hangGuardMsFor } = require('../../../tools/wait-for');
const { sigkillSessionHost } = require('../tests/helpers/session-host-kill');

// Measured: the exact string the real claude CLI prints before its picker.
const LOGIN_FIXTURE = "printf 'Select login method:\\n'; sleep 30";
const NEGATIVE_BOUND_MS = 1500;

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// The deadline is this file's tier hang guard, never a short literal (tools/test-timing-lint.js):
// a message that never arrives must still surface through the runner's file timeout, not a guess.
function waitForMessage(child, predicate, timeoutMs = hangGuardMsFor(__filename)) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('message', onMessage);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for a matching message`));
    }, timeoutMs);
    function onMessage(msg) {
      if (!predicate(msg)) return;
      clearTimeout(timer);
      child.off('message', onMessage);
      resolve(msg);
    }
    child.on('message', onMessage);
  });
}

function forkPool(dataDir) {
  return fork(path.join(__dirname, '..', 'workers', 'session-host-pool-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: {
      ...process.env,
      CTM_PROCESS_ROLE: 'ctm-session-host-pool',
      CTM_DATA_DIR: dataDir,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

function startLoginFixture(child, sessionId, env) {
  child.send({
    type: 'start',
    sessionId,
    cmd: '/bin/sh',
    args: ['-c', LOGIN_FIXTURE],
    cwd: os.tmpdir(),
    env,
    cols: 80,
    rows: 24,
  });
}

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

test('a sandboxed pool session that renders the login picker is killed, reported and logged', async (t) => {
  const dataDir = tmpDir('ctm-pool-login-tripwire-');
  const stateDir = tmpDir('ctm-pool-login-tripwire-state-');
  const child = forkPool(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    await fs.promises.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();

  // Exactly what a NON-primary CTM hands the pool (lib/create/resolve-launch-params.js).
  const env = buildSandboxCliEnv({ baseEnv: process.env, stateDir });
  assert.ok(env.CTM_SANDBOX_TRIPWIRE_LOG, 'the sandbox env is what arms the tripwire');

  startLoginFixture(child, sessionId, env);

  const diagnostic = await waitForMessage(
    child,
    (msg) => msg?.type === 'host-diagnostic' && msg.sessionId === sessionId && msg.event === 'login-attempt-blocked',
  );
  assert.equal(diagnostic.details.id, 'claude-login-picker');
  assert.ok(String(diagnostic.details.excerpt).length > 0);

  // The kill reaches the session through the normal exit path (POST_EXIT_PTY_DRAIN_MS is 50 ms).
  // node-pty reports a SIGKILLed process group in either of two encodings depending on whether it
  // got the wait status before the socket closed: { exitCode: 0, signal: 9 } or the shell-style
  // { exitCode: 137, signal: 0 }. Both mean "died by SIGKILL" -- accept either, and nothing else.
  const exit = await waitForMessage(child, (msg) => msg?.type === 'exit' && msg.sessionId === sessionId);
  const diedBySigkill = Number(exit.signal) === 9 || Number(exit.exitCode) === 137;
  assert.ok(diedBySigkill, `the picker PTY died by SIGKILL, not by its own exit (${JSON.stringify(exit)})`);

  // One JSON line, from the async append (never sync fs: the pool multiplexes every PTY).
  await waitFor(() => {
    try { return fs.readFileSync(env.CTM_SANDBOX_TRIPWIRE_LOG, 'utf8').trim().length > 0; } catch { return false; }
  }, { label: 'pool tripwire log line' });
  const lines = fs.readFileSync(env.CTM_SANDBOX_TRIPWIRE_LOG, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1, 'exactly one JSON line');
  const record = JSON.parse(lines[0]);
  assert.equal(record.kind, 'login-attempt-blocked');
  assert.equal(record.id, 'claude-login-picker');
  assert.match(record.excerpt, /Select login method/);

  // Input AFTER the trip must never reach the PTY: it travels through state.inputWriter
  // (fs.writeSync on proc.fd), so attachToPty's proc.write no-op does not cover it.
  // The drop is proved POSITIVELY instead of by a fixed sleep: the pool answers a tripped
  // session's 'input' with an `input-ack` carrying outcome 'failed' / code 'login_blocked'
  // (workers/session-host-pool-process.js, case 'input') and never writes the bytes, so the
  // ack is the event that says "this frame was handled" -- and no echo can follow it.
  const leaked = [];
  const acks = new Map();
  const onMessage = (msg) => {
    if (msg?.sessionId !== sessionId) return;
    if (msg.type === 'data' && String(msg.data || '').includes('LEAKED-MARKER')) leaked.push(msg);
    if (msg.type === 'input-ack') acks.set(Number(msg.inputSeq), msg);
  };
  child.on('message', onMessage);
  child.send({ type: 'input', sessionId, data: 'LEAKED-MARKER\n', inputSeq: 3 });
  const ack = await waitFor(() => acks.get(3), { label: 'post-trip input-ack for inputSeq 3' });
  assert.equal(ack.outcome, 'failed', `the tripped session must refuse the input (${JSON.stringify(ack)})`);
  assert.equal(ack.code, 'login_blocked');
  assert.equal(ack.bytes, 0, 'the refused input wrote zero bytes');
  assert.equal('inputEpoch' in ack, false, 'a legacy epoch-less frame keeps its legacy ack fields');

  // The refusal echoes the frame's OWN epoch -- and only when that epoch is one the
  // shared rule accepts (a non-empty string of at most 128 chars). A forged/oversized/empty wire
  // value is dropped, so no unbounded value can ever be echoed back as if it were a binding.
  child.send({ type: 'input', sessionId, data: 'LEAKED-MARKER\n', inputSeq: 4, inputEpoch: 'tripwire-epoch-4' });
  const echoed = await waitFor(() => acks.get(4), { label: 'post-trip input-ack for inputSeq 4' });
  assert.equal(echoed.code, 'login_blocked');
  assert.equal(echoed.inputEpoch, 'tripwire-epoch-4', "the refusal echoes the frame's own epoch");
  for (const [inputSeq, inputEpoch, label] of [
    [5, { forged: true }, 'object'],
    [6, 'x'.repeat(200), 'oversized'],
    [7, '', 'empty'],
  ]) {
    child.send({ type: 'input', sessionId, data: 'LEAKED-MARKER\n', inputSeq, inputEpoch });
    const refused = await waitFor(() => acks.get(inputSeq), { label: `post-trip input-ack for inputSeq ${inputSeq}` });
    assert.equal(refused.code, 'login_blocked');
    assert.equal('inputEpoch' in refused, false, `an ${label} epoch is never echoed (legacy omission)`);
  }
  child.off('message', onMessage);
  assert.equal(leaked.length, 0, 'no bytes of the post-trip input reached the terminal');
});

// a stop signal takes the PTY process group down ---------------------------

// The orphan shape: the PTY leader is a shell, and the process that
// survived the launcher (a real `claude`, here `sleep`) is its child, in the leader's group.
const GRANDCHILD_FIXTURE = 'sleep 60 & echo child=$!; wait';
// A grandchild that IGNORES SIGHUP: the graceful group hang-up cannot reap it, so only the hosts'
// final SIGKILL sweep of the PTY group (run on the graceful path too) keeps it from surviving.
const HUP_IGNORING_GRANDCHILD_FIXTURE = "(trap '' HUP; exec sleep 60) & echo child=$!; wait";
const EXIT_BOUND_MS = 3000;

function pidIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH = no such process. Anything else (EPERM) means a process is still there.
    return error?.code !== 'ESRCH';
  }
}

function waitForGrandchildPid(child, sessionId, timeoutMs = hangGuardMsFor(__filename)) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('message', onMessage);
      reject(new Error('timed out waiting for the fixture to print child=<pid>'));
    }, timeoutMs);
    function onMessage(msg) {
      if (msg?.type !== 'data' || msg.sessionId !== sessionId) return;
      const match = /child=(\d+)/.exec(String(msg.data || ''));
      if (!match) return;
      clearTimeout(timer);
      child.off('message', onMessage);
      resolve(Number(match[1]));
    }
    child.on('message', onMessage);
  });
}

function waitForChildExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`the pool did not exit within ${timeoutMs}ms`)), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

// Shared by the SIGTERM and SIGHUP cases: start the grandchild fixture, read the grandchild pid
// off the PTY, prove it is alive, signal the pool, then assert BOTH that the pool exited 0 and
// that the grandchild died -- the second is the one a re-parented orphan fails (ppid 1).
async function assertSignalTakesPtyGroupDown(t, { signal, prefix, fixture = GRANDCHILD_FIXTURE }) {
  const dataDir = tmpDir(prefix);
  const child = forkPool(dataDir);
  let grandchildPid = 0;
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    if (grandchildPid && pidIsAlive(grandchildPid)) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* expected: already reaped */ } // host-kill: grandchildPid is the PTY's own shell, not a forked session host
    }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();
  const pidPromise = waitForGrandchildPid(child, sessionId);
  child.send({
    type: 'start',
    sessionId,
    cmd: '/bin/sh',
    args: ['-c', fixture],
    cwd: os.tmpdir(),
    env: { ...process.env },
    cols: 80,
    rows: 24,
  });
  await waitForMessage(child, (msg) => msg?.type === 'started' && msg.sessionId === sessionId);
  grandchildPid = await pidPromise;
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, 'the fixture printed its grandchild pid');
  assert.ok(pidIsAlive(grandchildPid), `the grandchild (${grandchildPid}) is running before the signal`);

  // The ack is what proves the NORMAL teardown ran (shutdownAll() -> per-session cleanup -> ack ->
  // exit 0) rather than the runtime's default action for the signal, which would report
  // { code: null, signal } and acknowledge nothing.
  const ackPromise = waitForMessage(child, (msg) => msg?.type === 'shutdown-all-ack', EXIT_BOUND_MS);
  child.kill(signal);

  const [exit] = await Promise.all([waitForChildExit(child, EXIT_BOUND_MS), ackPromise]);
  assert.equal(exit.code, 0, `the pool must run its teardown and exit 0 on ${signal}, not die by signal (${JSON.stringify(exit)})`);
  assert.equal(exit.signal, null, `the pool must not die by ${signal} (${JSON.stringify(exit)})`);

  await waitFor(() => !pidIsAlive(grandchildPid), {
    timeoutMs: EXIT_BOUND_MS,
    label: `grandchild ${grandchildPid} to be gone after the pool's ${signal}`,
  });
  assert.ok(!pidIsAlive(grandchildPid), `the grandchild (${grandchildPid}) must not outlive the pool`);
}

test('SIGTERM to the pool tears its PTY process group down and exits 0', async (t) => {
  await assertSignalTakesPtyGroupDown(t, { signal: 'SIGTERM', prefix: 'ctm-pool-sigterm-' });
});

test('SIGHUP to the pool tears its PTY process group down and exits 0', async (t) => {
  await assertSignalTakesPtyGroupDown(t, { signal: 'SIGHUP', prefix: 'ctm-pool-sighup-' });
});

// The DEDICATED host (workers/session-host-process.js) carries the same stop contract: a stop
// signal must take its PTY's process group down with it. It is a different process with a
// different finish path (`finishHostProcess({ exitCode: 0 })`), so it gets its own fork here --
// the pool's assertions (a `shutdown-all-ack` frame) do not exist on this host.
function forkDedicatedHost(dataDir) {
  return fork(path.join(__dirname, '..', 'workers', 'session-host-process.js'), [], {
    cwd: path.join(__dirname, '..'),
    execPath: resolveRealNode(),
    env: {
      ...process.env,
      CTM_PROCESS_ROLE: 'ctm-session-host',
      CTM_DATA_DIR: dataDir,
      CTM_HOST_CONTROL_SOCKET: path.join(dataDir, 'dedicated.sock'),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
}

async function assertDedicatedHostSignalTakesPtyDown(t, { signal, prefix, fixture = GRANDCHILD_FIXTURE }) {
  const dataDir = tmpDir(prefix);
  const child = forkDedicatedHost(dataDir);
  let grandchildPid = 0;
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    if (grandchildPid && pidIsAlive(grandchildPid)) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* expected: already reaped */ } // host-kill: grandchildPid is the PTY's own shell, not a forked session host
    }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();
  const pidPromise = waitForGrandchildPid(child, sessionId);
  child.send({
    type: 'start',
    sessionId,
    cmd: '/bin/sh',
    args: ['-c', fixture],
    cwd: os.tmpdir(),
    env: { ...process.env },
    cols: 80,
    rows: 24,
  });
  await waitForMessage(child, (msg) => msg?.type === 'started' && msg.sessionId === sessionId);
  grandchildPid = await pidPromise;
  assert.ok(pidIsAlive(grandchildPid), `the grandchild (${grandchildPid}) is running before the signal`);

  child.kill(signal);
  const exit = await waitForChildExit(child, EXIT_BOUND_MS);
  assert.equal(exit.code, 0, `the dedicated host must run its finish path and exit 0 on ${signal} (${JSON.stringify(exit)})`);
  assert.equal(exit.signal, null, `the dedicated host must not die by ${signal} (${JSON.stringify(exit)})`);
  await waitFor(() => !pidIsAlive(grandchildPid), {
    timeoutMs: EXIT_BOUND_MS,
    label: `grandchild ${grandchildPid} to be gone after the dedicated host's ${signal}`,
  });
}

test('SIGTERM to the dedicated session host tears its PTY process group down and exits 0', async (t) => {
  await assertDedicatedHostSignalTakesPtyDown(t, { signal: 'SIGTERM', prefix: 'ctm-dedicated-sigterm-' });
});

test('SIGHUP to the dedicated session host tears its PTY process group down and exits 0', async (t) => {
  await assertDedicatedHostSignalTakesPtyDown(t, { signal: 'SIGHUP', prefix: 'ctm-dedicated-sighup-' });
});

test('SIGTERM to the pool also kills a grandchild that ignores SIGHUP', async (t) => {
  await assertSignalTakesPtyGroupDown(t, { signal: 'SIGTERM', prefix: 'ctm-pool-hupign-', fixture: HUP_IGNORING_GRANDCHILD_FIXTURE });
});

test('SIGTERM to the dedicated session host also kills a grandchild that ignores SIGHUP', async (t) => {
  await assertDedicatedHostSignalTakesPtyDown(t, { signal: 'SIGTERM', prefix: 'ctm-dedicated-hupign-', fixture: HUP_IGNORING_GRANDCHILD_FIXTURE });
});

test('a pool session whose env is NOT sandboxed is never armed and keeps running', async (t) => {
  const dataDir = tmpDir('ctm-pool-login-tripwire-negative-');
  const child = forkPool(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();

  // The PRIMARY's shape: the inherited env, with the sandbox marker removed.
  const env = { ...process.env };
  delete env.CTM_SANDBOX_TRIPWIRE_LOG;

  const diagnostics = [];
  const exits = [];
  const onMessage = (msg) => {
    if (msg?.type === 'host-diagnostic') diagnostics.push(msg);
    if (msg?.type === 'exit' && msg.sessionId === sessionId) exits.push(msg);
  };
  child.on('message', onMessage);
  t.after(() => { child.off('message', onMessage); });

  startLoginFixture(child, sessionId, env);
  await waitForMessage(child, (msg) => msg?.type === 'started' && msg.sessionId === sessionId);

  await delay(NEGATIVE_BOUND_MS);
  child.off('message', onMessage);
  assert.equal(diagnostics.length, 0, 'no login-attempt-blocked diagnostic without the sandbox env');
  assert.equal(exits.length, 0, 'the login-picker fixture is still running: nothing killed it');
  child.on('message', onMessage);

  child.send({ type: 'destroy', sessionId });
  await waitForMessage(child, (msg) => msg?.type === 'host-closed' && msg.sessionId === sessionId);
});

// ── the DEDICATED host's pre-attach contract ──
//
// workers/session-host-process.js has the same start path as the pool -- it awaits the launch-command
// probe and the (synchronous) pty.spawn before attachSessionProcess creates inputWriter -- so a frame
// sent in the SAME TICK as 'start' lands before the writer exists. Its own file-count ceiling is full,
// so these three cases live here, next to the other dedicated-host coverage.
// The launcher gates the CHILD behind a file the test creates, so exactly-once and arrival order are
// asserted on the child's own sink file rather than on a timing window.
const DEDICATED_GATE_LAUNCHER = [
  '#!/bin/sh',
  'while [ ! -e "$1" ]; do sleep 0.02; done',
  'exec /bin/cat > "$2"',
  '',
].join('\n');

function collectDedicatedFrames(child) {
  const frames = [];
  const onMessage = (msg) => { frames.push(msg); };
  child.on('message', onMessage);
  return { frames, stop: () => child.off('message', onMessage) };
}

test('the dedicated host queues an input frame sent between start and the writer attach', async (t) => {
  const dataDir = tmpDir('ctm-dedicated-preattach-input-');
  const workDir = tmpDir('ctm-dedicated-preattach-work-');
  const child = forkDedicatedHost(dataDir);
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
  fs.writeFileSync(launcher, DEDICATED_GATE_LAUNCHER, { mode: 0o755 });

  const { frames, stop } = collectDedicatedFrames(child);
  t.after(stop);

  const payloads = ['DED-A\n', 'DED-B\n'];
  child.send({ type: 'start', sessionId, cmd: launcher, args: [gate, sink], cwd: workDir, env: process.env, cols: 80, rows: 24 });
  payloads.forEach((data, index) => child.send({ type: 'input', sessionId, data, inputSeq: index + 1 }));

  await waitForMessage(child, (msg) => msg?.type === 'started' && msg.sessionId === sessionId);
  fs.writeFileSync(gate, 'go\n');

  await waitFor(() => {
    try { return fs.readFileSync(sink, 'utf8') === payloads.join('') ? true : null; } catch { return null; /* not created yet */ }
  }, { timeoutMs: EXIT_BOUND_MS, label: 'the dedicated child sink received every queued byte exactly once' });
  await waitFor(
    () => (frames.filter((f) => f?.type === 'input-ack' && f.sessionId === sessionId).length === payloads.length ? true : null),
    { timeoutMs: EXIT_BOUND_MS, label: 'one input-ack per queued frame' },
  );

  assert.equal(fs.readFileSync(sink, 'utf8'), payloads.join(''), 'exactly once, in arrival order');
  for (const [index, data] of payloads.entries()) {
    const ack = frames.find((f) => f?.type === 'input-ack' && Number(f.inputSeq) === index + 1);
    assert.equal(ack.outcome, 'written');
    assert.equal(ack.bytes, Buffer.byteLength(data, 'utf8'));
  }
});

test('the dedicated host answers every queued frame when the start fails, then exits', async (t) => {
  const dataDir = tmpDir('ctm-dedicated-preattach-spawnfail-');
  const child = forkDedicatedHost(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();
  const { frames, stop } = collectDedicatedFrames(child);
  t.after(stop);

  child.send({ type: 'start', sessionId, cmd: path.join(os.tmpdir(), 'wp7b-no-such-cli'), args: [], cwd: os.tmpdir(), env: process.env, cols: 80, rows: 24 });
  child.send({ type: 'input', sessionId, data: 'DED-FAIL\n', inputSeq: 1 });

  await waitFor(
    () => (frames.some((f) => f?.type === 'input-ack' && f.sessionId === sessionId) ? true : null),
    { timeoutMs: EXIT_BOUND_MS, label: 'the held frame is answered before the host exits' },
  );
  const ack = frames.find((f) => f?.type === 'input-ack' && f.sessionId === sessionId);
  assert.equal(ack.outcome, 'failed');
  assert.equal(ack.code, 'spawn_failed');
  assert.equal(ack.bytes, 0);
});

test('the dedicated host answers a frame for a session it does not know', async (t) => {
  const dataDir = tmpDir('ctm-dedicated-preattach-unknown-');
  const child = forkDedicatedHost(dataDir);
  t.after(async () => {
    try { sigkillSessionHost(child); } catch { /* expected: may already be gone */ }
    await fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  });

  await waitForMessage(child, (msg) => msg?.type === 'ready');
  const sessionId = crypto.randomUUID();
  const { frames, stop } = collectDedicatedFrames(child);
  t.after(stop);

  child.send({ type: 'input', sessionId, data: 'DED-UNKNOWN\n', inputSeq: 5 });
  const ack = await waitFor(
    () => frames.find((f) => f?.type === 'input-ack' && f.sessionId === sessionId),
    { timeoutMs: EXIT_BOUND_MS, label: 'a frame for an unknown session is answered, not dropped' },
  );
  assert.equal(ack.outcome, 'failed');
  assert.equal(ack.code, 'session_not_started');
  assert.equal(Number(ack.inputSeq), 5);
});
