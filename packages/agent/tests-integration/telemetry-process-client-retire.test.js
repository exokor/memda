'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TelemetryProcessClient } = require('../lib/telemetry-process-client');

// --- A retired telemetry child's LATE exit must not fail its successor ---
//
// close()/_retire() sends SIGTERM to the old child and returns without waiting for
// it to die. A request issued immediately afterwards forks a successor, becomes
// ready, and its request sits in the SHARED pending map. Under load the old child's
// 'exit' event then arrives late; its failure handler used to read the SUCCESSOR's
// `status.ready` (true) and therefore cleared the successor's state and rejected the
// successor's in-flight request with MEMDA_TELEMETRY_PROCESS_EXITED.
//
// The fixture worker below is fully deterministic: it never decides anything on a
// clock. It answers `ready`, answers requests, holds a response open until the test
// sends {type:'release'}, and — once armed with {type:'holdExit'} — ignores SIGTERM
// (the retire path) until the test sends {type:'exit'}. Every step of the race is
// therefore ordered by an IPC round trip, not by a sleep, so the test exercises the
// real interleaving on a loaded host too.
const WORKER_SOURCE = `'use strict';
// Deterministic fake telemetry worker: see the test file's header. No timers.
const held = new Map();
let holdExit = false;

function respond(requestId, payload) {
  process.send({
    type: 'response',
    requestId,
    status: 200,
    headers: { 'content-type': 'application/json' },
    result: { echo: (payload && payload.echo) || null, pid: process.pid },
  });
}

process.on('message', (message) => {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'holdExit') {
    holdExit = true;
    process.send({ type: 'holding', pid: process.pid });
    return;
  }
  if (message.type === 'exit') {
    process.exit(0);
    return;
  }
  if (message.type === 'release') {
    const payload = held.get(message.requestId);
    held.delete(message.requestId);
    respond(message.requestId, payload);
    return;
  }
  if (message.type !== 'request') return;
  if (message.payload && message.payload.hold) {
    held.set(message.requestId, message.payload);
    process.send({ type: 'held', requestId: message.requestId });
    return;
  }
  respond(message.requestId, message.payload);
});

// An armed child survives the retire SIGTERM until the test releases it; an unarmed
// one dies on SIGTERM exactly as the real telemetry worker does.
process.on('SIGTERM', () => { if (!holdExit) process.exit(0); });

process.send({ type: 'ready', status: { ready: true, rssBytes: 4096 } });
`;

function startFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-telemetry-retire-race-'));
  const workerPath = path.join(dir, 'retire-race-worker.js');
  fs.writeFileSync(workerPath, WORKER_SOURCE);
  const client = new TelemetryProcessClient({ workerPath });
  const children = [];
  t.after(async () => {
    const known = new Set(children);
    if (client.child) known.add(client.child);
    await client.close();
    await Promise.all([...known].map(reap));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { client, children };
}

// Kill and WAIT for a fixture child, so a failure cannot leave a process behind.
async function reap(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = waitForExit(child);
  try {
    child.kill('SIGKILL');
  } catch {
    /* expected: the child may have exited between the check above and the kill */
  }
  await exited;
}

function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once('exit', resolve));
}

// Wait for one IPC message matching `predicate`. A child that dies first rejects
// instead of hanging, so a broken fixture is a clear failure, never a stall.
function waitForMessage(child, predicate) {
  return new Promise((resolve, reject) => {
    const onMessage = (message) => {
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const onExit = () => {
      cleanup();
      reject(new Error('the fake telemetry worker exited before the expected IPC message'));
    };
    const cleanup = () => {
      child.off('message', onMessage);
      child.off('exit', onExit);
    };
    child.on('message', onMessage);
    child.on('exit', onExit);
  });
}

// Record how a request settles WITHOUT ever leaving an unhandled rejection, so the
// "still pending" assertion can be made at a deterministic moment.
function track(promise) {
  const state = { settled: null, value: null, error: null };
  state.promise = promise.then(
    (value) => { state.settled = 'fulfilled'; state.value = value; return value; },
    (error) => { state.settled = 'rejected'; state.error = error; return null; },
  );
  return state;
}

test('retire then request: the retired child\'s late exit must not fail the successor\'s request', async (t) => {
  const { client, children } = startFixture(t);

  // 1. Request A is answered by the first child.
  const a = await client.request({ echo: 'A' });
  assert.equal(a.echo, 'A');
  const oldChild = client.child;
  children.push(oldChild);
  assert.ok(oldChild, 'request A must have started a child');
  assert.ok(client.getStatus().pid > 0);

  // Arm the fixture: from now on THIS child ignores the retire SIGTERM (and
  // acknowledges the arming, so the ordering below is causal, never timed).
  oldChild.send({ type: 'holdExit' });
  await waitForMessage(oldChild, (message) => message?.type === 'holding');

  // 2. close() retires the old child — SIGTERM is sent, the child stays alive.
  const oldExited = waitForExit(oldChild);
  await client.close();
  assert.equal(client.child, null, 'the retired child handle is released');
  assert.equal(client.getStatus().ready, false);

  // 3. Request B forks the successor and stays pending: the fixture holds its
  //    response until the test releases it. (request() forks synchronously, so the
  //    successor handle is already visible here.)
  const bState = track(client.request({ echo: 'B', hold: true }));
  const successor = client.child;
  children.push(successor);
  assert.ok(successor && successor !== oldChild, 'request B must have forked a successor child');
  const held = await waitForMessage(successor, (message) => message?.type === 'held');
  assert.equal(bState.settled, null, 'B must be pending while the successor holds its response');
  assert.equal(client.getStatus().ready, true, 'the successor is ready and serving');

  // 4. Release the retired child. Its 'exit' arrives while B is in flight.
  oldChild.send({ type: 'exit' });
  await oldExited;

  // ...and then take a MACROTASK boundary before looking at B: an unrelated request
  // the successor answers immediately. Rejecting B would have to travel the promise
  // adoption chain, which is microtasks only, so any such settlement has certainly
  // run by the time this IPC response comes back — the assertions below are
  // therefore ordering-independent, and never depend on how fast a host is.
  const probe = await client.request({ echo: 'probe' });
  assert.equal(probe.echo, 'probe', 'the successor must keep serving after the retired child exits');

  assert.equal(
    bState.settled,
    null,
    `a retired child's late exit must not settle its successor's in-flight request (got ${bState.error?.code || bState.settled})`,
  );
  assert.equal(client.getStatus().ready, true, 'the successor must stay ready after the retired child exits');
  assert.equal(client.child, successor, 'the successor handle must survive the retired child\'s exit');
  assert.equal(client.getStatus().pid, successor.pid, 'the reported pid must stay the successor\'s');

  // 5. B still resolves normally, against the successor.
  successor.send({ type: 'release', requestId: held.requestId });
  const b = await bState.promise;
  assert.equal(bState.settled, 'fulfilled', `B must resolve after its response is released (got ${bState.error?.code || bState.settled})`);
  assert.equal(b.echo, 'B');
  assert.equal(b.pid, successor.pid, 'B is answered by the successor process');
  assert.equal(client.getStatus().ready, true);
  assert.equal(client.getStatus().pendingClientRequests, 0);
});

test('a request still pending on a retired child is rejected when that child exits', async (t) => {
  const { client, children } = startFixture(t);

  const warm = await client.request({ echo: 'warm' });
  assert.equal(warm.echo, 'warm');
  const child = client.child;
  children.push(child);
  child.send({ type: 'holdExit' });
  await waitForMessage(child, (message) => message?.type === 'holding');

  // The request is in flight — the fixture holds its response — when the child is
  // retired, so it is still in the shared pending map when the child finally exits.
  const pending = track(client.request({ echo: 'pending', hold: true }));
  await waitForMessage(child, (message) => message?.type === 'held');
  assert.equal(pending.settled, null, 'the request is in flight before the retire');

  const childExited = waitForExit(child);
  await client.close();
  assert.equal(client.child, null, 'close() releases the child handle');
  assert.equal(client.getStatus().ready, false);

  child.send({ type: 'exit' });
  await childExited;

  // The late exit must leave the retired state alone...
  assert.equal(client.child, null, 'the late exit must not resurrect a child handle');
  assert.equal(client.getStatus().ready, false, 'the late exit must not flip readiness back on');

  // ...and it must settle its OWN pending request rather than orphan it. The
  // boundary below (a fresh request the successor answers over IPC) guarantees
  // every promise reaction queued by the exit has run before the assertion, so this
  // never races the promise chain.
  const after = await client.request({ echo: 'after' });
  assert.equal(after.echo, 'after', 'the client must still serve requests after the retired child exits');

  assert.equal(pending.settled, 'rejected', 'a retired child\'s exit must reject its own pending request');
  assert.equal(pending.error.code, 'MEMDA_TELEMETRY_PROCESS_EXITED');
  assert.match(pending.error.message, /Telemetry process exited/);
  assert.equal(client.getStatus().pendingClientRequests, 0);
});
