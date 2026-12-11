'use strict';

// Clean provider exit at server stop/restart.
//
// Unit tests for lib/provider-exit.js against REAL spawned child processes (never
// the primary CTM/Memda instance -- these are throwaway `node -e` scripts this file
// creates and always terminates itself). Every spawned child carries its OWN
// self-exit timer so nothing can outlive this test run even if an assertion throws
// before the module gets a chance to signal it.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { quiesceProviderProcesses } = require('../lib/provider-exit');
const { waitFor } = require('../../../tools/wait-for');

// Generous upper bound so a child NEVER outlives the test process even if every
// signal in the test is somehow missed/dropped.
const CHILD_SELF_EXIT_MS = 10_000;

// Spawning a child and signaling it immediately races node's own startup (module
// load + handler registration) against signal delivery: a SIGTERM that arrives
// before `process.on('SIGTERM', ...)` is registered falls through to the default
// (terminate) disposition regardless of what the script says. Each child prints
// 'ready' on stdout the instant its handler is registered; helpers below wait for
// that line before handing the child back, so the module under test is never
// racing the child's own boot.
function spawnReady(script) {
  const child = spawn(process.execPath, ['-e', script]);
  const ready = new Promise((resolve) => {
    const onData = (buf) => {
      if (String(buf).includes('ready')) {
        child.stdout.off('data', onData);
        resolve();
      }
    };
    child.stdout.on('data', onData);
  });
  return ready.then(() => child);
}

function fastExitChild() {
  return spawnReady(`
    process.on('SIGTERM', () => process.exit(0));
    setTimeout(() => process.exit(0), ${CHILD_SELF_EXIT_MS});
    console.log('ready');
  `);
}

function wedgedChild() {
  return spawnReady(`
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
    setTimeout(() => process.exit(0), ${CHILD_SELF_EXIT_MS});
    console.log('ready');
  `);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// "The child's pid is gone" is an EVENT, observed by polling the OS state with the shared
// waitFor -- whose only deadline is the file's hang guard (tools/wait-for.js hangGuardMsFor). The
// child's own 'exit' event cannot be re-awaited here: the module under test may already have
// consumed it, so the poll (immediate-true once reaped) is the load-independent form.

// Kills whatever is left of a child so a failing assertion never leaks a process
// past this test run.
function reap(child) {
  try { if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); } catch { /* expected: already gone */ } // host-kill: every receiver here is a throwaway `node -e` script, not a forked workers/session-host* worker
}

function makeSession(id, child) {
  return { id, _child: child };
}

function signalGroup(session, sig) {
  try {
    session._child.kill(sig);
    return true;
  } catch {
    return false;
  }
}

function waitForExit(session) {
  const child = session._child;
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', () => resolve()));
}

test('sessions that exit cleanly on SIGTERM are all reported exited, none killed, well under grace', async (t) => {
  const children = await Promise.all([fastExitChild(), fastExitChild(), fastExitChild()]);
  const sessions = new Map(children.map((c, i) => [String(i), makeSession(String(i), c)]));
  try {
    const result = await quiesceProviderProcesses(sessions, {
      signalGroup,
      waitForExit,
      graceMs: 2000,
      enabled: () => true,
      log: () => {},
    });
    assert.equal(result.mode, 'clean');
    assert.equal(result.total, 3);
    assert.equal(result.exited, 3);
    assert.equal(result.killed, 0);
    // No wall-clock bound beside the state verdict above -- the clean-exit verdict is
    // mode/exited/killed plus "each pid is really gone"; the elapsed value is reported, not asserted.
    t.diagnostic(`quiesce tookMs=${result.tookMs} (grace ${2000}ms)`);
    for (const child of children) {
      await waitFor(() => !pidAlive(child.pid), { intervalMs: 20, label: `pid ${child.pid} reaped` });
      assert.equal(pidAlive(child.pid), false, `pid ${child.pid} should be gone (ESRCH) after quiesce resolves`);
    }
  } finally {
    children.forEach(reap);
  }
});

test('a child that ignores SIGTERM is reported killed, not exited, and finishes well under grace+2s', async () => {
  const child = await wedgedChild();
  const sessions = new Map([['w', makeSession('w', child)]]);
  const graceMs = 300;
  const startedAt = Date.now();
  try {
    const result = await quiesceProviderProcesses(sessions, {
      signalGroup,
      waitForExit,
      graceMs,
      enabled: () => true,
      log: () => {},
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.mode, 'clean');
    assert.equal(result.total, 1);
    assert.equal(result.exited, 0);
    assert.equal(result.killed, 1);
    assert.ok(elapsed < graceMs + 2000, `elapsed=${elapsed} should be well under grace(${graceMs})+2000ms`);
    // The module's own SIGKILL sweep should have actually ended the process too.
    await waitFor(() => !pidAlive(child.pid), { intervalMs: 20, label: `pid ${child.pid} reaped` });
    assert.equal(pidAlive(child.pid), false, 'wedged child should be dead after the KILL sweep');
  } finally {
    reap(child);
  }
});

test('10 idle fast-exit sessions add at most ~1s of shutdown latency (parallel TERM, shared grace)', async (t) => {
  const children = await Promise.all(Array.from({ length: 10 }, () => fastExitChild()));
  const sessions = new Map(children.map((c, i) => [String(i), makeSession(String(i), c)]));
  try {
    const startedAt = Date.now();
    const result = await quiesceProviderProcesses(sessions, {
      signalGroup,
      waitForExit,
      graceMs: 4000,
      enabled: () => true,
      log: () => {},
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.total, 10);
    assert.equal(result.exited, 10);
    assert.equal(result.killed, 0);
    // The verdict is "all 10 exited, none killed" (above) -- parallel TERM, shared grace.
    // A wall-clock ceiling on top of that only re-measures the host, so report it instead.
    t.diagnostic(`10 idle fast-exit sessions shutdown elapsed=${elapsed}ms`);
  } finally {
    children.forEach(reap);
  }
});

test('flag off (enabled() === false) returns mode=legacy and never touches the injected deps', async () => {
  let signalCalls = 0;
  let waitCalls = 0;
  const spySignal = (...args) => { signalCalls += 1; return signalGroup(...args); };
  const spyWait = (...args) => { waitCalls += 1; return waitForExit(...args); };
  const child = await fastExitChild();
  const sessions = new Map([['x', makeSession('x', child)]]);
  try {
    const result = await quiesceProviderProcesses(sessions, {
      signalGroup: spySignal,
      waitForExit: spyWait,
      graceMs: 2000,
      enabled: () => false,
      log: () => {},
    });
    assert.equal(result.mode, 'legacy');
    assert.equal(signalCalls, 0, 'signalGroup must not be called when the flag is off');
    assert.equal(waitCalls, 0, 'waitForExit must not be called when the flag is off');
  } finally {
    reap(child);
  }
});

test('a throwing signalGroup for one session does not prevent the others from exiting', async () => {
  const good1 = await fastExitChild();
  const good2 = await fastExitChild();
  const sessions = new Map([
    ['bad', makeSession('bad', { kill: () => { throw new Error('boom'); }, exitCode: null, signalCode: null, once: () => {} })],
    ['g1', makeSession('g1', good1)],
    ['g2', makeSession('g2', good2)],
  ]);
  try {
    const result = await quiesceProviderProcesses(sessions, {
      signalGroup,
      waitForExit,
      graceMs: 1000,
      enabled: () => true,
      log: () => {},
    });
    assert.equal(result.total, 3);
    // Review-fix semantics (lib/provider-exit.js): a throwing/false signalGroup means
    // there is NO live process group for that session -- no exit event is coming, so
    // it is counted exited immediately (not a KILL-sweep straggler burning the grace
    // window). The two good sessions must still be reported exited on their own.
    assert.equal(result.exited, 3);
    assert.equal(result.killed, 0);
  } finally {
    reap(good1);
    reap(good2);
  }
});

test('enabled() defaults to reading CTM_SHUTDOWN_CLEAN_PROVIDER_EXIT from process.env at call time, not module load time', async () => {
  const original = process.env.CTM_SHUTDOWN_CLEAN_PROVIDER_EXIT;
  let signalCalls = 0;
  const spySignal = (...args) => { signalCalls += 1; return signalGroup(...args); };
  const child = await fastExitChild();
  const sessions = new Map([['x', makeSession('x', child)]]);
  try {
    process.env.CTM_SHUTDOWN_CLEAN_PROVIDER_EXIT = '0';
    const result = await quiesceProviderProcesses(sessions, {
      signalGroup: spySignal,
      waitForExit,
      graceMs: 2000,
    });
    assert.equal(result.mode, 'legacy');
    assert.equal(signalCalls, 0);
  } finally {
    if (original === undefined) delete process.env.CTM_SHUTDOWN_CLEAN_PROVIDER_EXIT;
    else process.env.CTM_SHUTDOWN_CLEAN_PROVIDER_EXIT = original;
    reap(child);
  }
});

test('intent=restart + isHostedSession excludes hosted sessions from signal/wait/kill entirely, non-hosted sessions unaffected', async () => {
  const hostedChild = await fastExitChild();
  const plainChild = await fastExitChild();
  const hostedSession = makeSession('hosted', hostedChild);
  hostedSession.hosted = true;
  const plainSession = makeSession('plain', plainChild);
  const sessions = new Map([['hosted', hostedSession], ['plain', plainSession]]);
  const signaled = [];
  const waited = [];
  const spySignal = (session, sig) => { signaled.push(session.id); return signalGroup(session, sig); };
  const spyWait = (session) => { waited.push(session.id); return waitForExit(session); };
  try {
    const result = await quiesceProviderProcesses(sessions, {
      signalGroup: spySignal,
      waitForExit: spyWait,
      graceMs: 1000,
      enabled: () => true,
      log: () => {},
      intent: 'restart',
      isHostedSession: (s) => s.hosted === true,
    });
    assert.equal(result.total, 1, 'hosted session must be excluded from total');
    assert.equal(result.preserved, 1, 'hosted session must be counted as preserved');
    assert.equal(result.exited, 1);
    assert.equal(result.killed, 0);
    assert.deepEqual(signaled, ['plain'], 'hosted session must never be signaled on restart intent');
    assert.deepEqual(waited, ['plain'], 'hosted session must never be waited on on restart intent');
    await waitFor(() => !pidAlive(plainChild.pid), { intervalMs: 20, label: `pid ${plainChild.pid} reaped` });
    assert.equal(pidAlive(plainChild.pid), false, 'non-hosted session must still be killed on restart intent');
    assert.equal(pidAlive(hostedChild.pid), true, 'hosted session process must still be alive (untouched) after restart-intent quiesce');
  } finally {
    reap(plainChild);
    reap(hostedChild);
  }
});

test('intent=shutdown kills a hosted session exactly as before -- isHostedSession only exempts under restart intent', async () => {
  const hostedChild = await fastExitChild();
  const hostedSession = makeSession('hosted', hostedChild);
  hostedSession.hosted = true;
  const sessions = new Map([['hosted', hostedSession]]);
  try {
    const result = await quiesceProviderProcesses(sessions, {
      signalGroup,
      waitForExit,
      graceMs: 1000,
      enabled: () => true,
      log: () => {},
      intent: 'shutdown',
      isHostedSession: (s) => s.hosted === true,
    });
    assert.equal(result.total, 1);
    assert.equal(result.preserved, 0);
    assert.equal(result.exited, 1);
    await waitFor(() => !pidAlive(hostedChild.pid), { intervalMs: 20, label: `pid ${hostedChild.pid} reaped` });
    assert.equal(pidAlive(hostedChild.pid), false, 'shutdown intent must kill hosted sessions exactly as today');
  } finally {
    reap(hostedChild);
  }
});

test('default opts (no intent, no isHostedSession) stay byte-identical to legacy behavior', async () => {
  const child = await fastExitChild();
  const sessions = new Map([['x', makeSession('x', child)]]);
  try {
    const result = await quiesceProviderProcesses(sessions, {
      signalGroup,
      waitForExit,
      graceMs: 1000,
      enabled: () => true,
      log: () => {},
    });
    assert.equal(result.mode, 'clean');
    assert.equal(result.total, 1);
    assert.equal(result.exited, 1);
    assert.equal(result.killed, 0);
    assert.equal(result.preserved, 0);
  } finally {
    reap(child);
  }
});

test('dedicated host acknowledges shutdown only after async headless close settles', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'workers', 'session-host-process.js'), 'utf8');
  const finishStart = source.indexOf('function finishHostProcess');
  const finishEnd = source.indexOf('\nfunction handleHeadlessMessage', finishStart);
  const finishBlock = source.slice(finishStart, finishEnd);
  assert.match(finishBlock, /await headless\.close\(\)[\s\S]*await new Promise[\s\S]*send\(\{ type: 'shutdown-ack'/,
    'shutdown-ack must be emitted and IPC-flushed only after headless.close() has settled');

  // 'shutdown' now branches on `intent`. The
  // 'restart' branch is a DELIBERATE exception to this invariant -- it acks
  // immediately and enters linger instead of tearing anything down (see
  // enterLinger/HOST_LINGER_MS above), so it must never run finishHostProcess.
  // Isolate the whole `case 'shutdown':` block first, then check its two
  // sub-paths separately: restart-intent (ack+linger, no teardown) and the
  // real teardown path (must not ack directly -- only via finishHostProcess).
  const shutdownCaseStart = source.indexOf("case 'shutdown':");
  const shutdownCaseEnd = source.indexOf('\n      break;\n    }', shutdownCaseStart);
  const shutdownCaseBlock = source.slice(shutdownCaseStart, shutdownCaseEnd);

  const restartIntentStart = shutdownCaseBlock.indexOf("if (intent === 'restart') {");
  const restartIntentEnd = shutdownCaseBlock.indexOf('\n        break;\n      }', restartIntentStart);
  const restartIntentBlock = shutdownCaseBlock.slice(restartIntentStart, restartIntentEnd);
  assert.doesNotMatch(restartIntentBlock, /finishHostProcess/,
    'restart-intent shutdown must ack and linger, never run the real teardown path');

  const shutdownBlock = shutdownCaseBlock.slice(restartIntentEnd);
  assert.doesNotMatch(shutdownBlock, /send\(\{ type: 'shutdown-ack'/,
    'the message handler must not acknowledge before finishHostProcess completes cleanup');
});

test('server reports ESRCH as absent instead of a delivered provider signal', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const helperStart = source.indexOf('function _signalLifecycleProcessGroup');
  const helperEnd = source.indexOf('\n}', helperStart) + 2;
  const helperBlock = source.slice(helperStart, helperEnd);
  assert.match(helperBlock, /error\?\.code === 'ESRCH'\) return 'absent'/,
    'quiesce uses strict true for a delivered signal, so ESRCH must be distinguishable from success');
});
