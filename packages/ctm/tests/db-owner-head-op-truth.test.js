'use strict';

// "idle" must
// be PROVEN, not assumed. These are pure unit tests against
// CtmDbOwnerWorkerClient#_describeWorkerActive() — no worker thread is started,
// because the contract under test is the client's REPORTING logic given a known
// heartbeat/status state, not the worker's dispatch behavior (that's covered by
// tests/db-owner-parent-watchdog.test.js's live meta-test).

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createDbOwnerWorkerClient } = require('../lib/db-owner-worker-client');
const { createDbOwnerHeartbeat, opIdForName } = require('../lib/db-owner-heartbeat');

function makeClient() {
  // A real dbPath string is required by the constructor but nothing here ever
  // starts a worker or touches the filesystem.
  return createDbOwnerWorkerClient({
    dbPath: '/tmp/does-not-need-to-exist-for-this-test.db',
    parentWedgeWatchdogEnabled: false,
  });
}

test('a NEVER-WRITTEN heartbeat is not evidence of idle — beat===0 falls through to unknown', () => {
  const client = makeClient();
  // A freshly allocated SharedArrayBuffer is all zeroes, so opId===0 AND beat===0.
  // opId===0 alone is indistinguishable between "the worker cleared it" and "no
  // worker has ever touched this buffer". Only `beat` separates them. Reporting
  // idle here would recreate the exact false-idle this change exists to kill, just
  // sourced from the new channel instead of a stale status reply.
  client._lastStatusAt = 0; // and no status reply has arrived either
  const line = client._describeWorkerActive();
  assert.equal(client._heartbeat.read().beat, 0, 'precondition: nothing has written to the channel');
  assert.doesNotMatch(line, /\bidle\b/, 'an untouched buffer must never be reported as idle');
  assert.match(line, /^worker head op: unknown \(no status reply for Infinitys\)$/);
});

test('a heartbeat the worker HAS written (clear()) proves idle, with its evidence age', () => {
  const client = makeClient();
  // This is what the worker's _boot() does — it is the positive signal that
  // distinguishes a real idle worker from an absent one.
  client._heartbeat.clear();
  assert.ok(client._heartbeat.read().beat > 0, 'clear() must count as a write');
  const line = client._describeWorkerActive();
  assert.match(line, /^worker head op: idle \(heartbeat, age 0ms\)$/);
});

test('heartbeat active op is named, timed, and carries its evidence age', () => {
  const client = makeClient();
  const opId = opIdForName('importConversationSources');
  assert.ok(opId > 0, 'importConversationSources must have a registry-derived id');
  client._heartbeat.beat(opId);
  const line = client._describeWorkerActive();
  assert.match(line, /^worker head op: 'importConversationSources' running \d+s \(heartbeat, age 0ms\)$/);
});

test('heartbeat activeMs tracks elapsed time from an injected clock, not a stale value', () => {
  let clock = 1_700_000_000_000;
  const heartbeat = createDbOwnerHeartbeat(null, { now: () => clock });
  const opId = opIdForName('runVacuum');
  heartbeat.beat(opId);
  assert.equal(heartbeat.read().activeMs, 0, 'no clock advance -> zero activeMs');
  clock += 120;
  const snapshot = heartbeat.read();
  assert.equal(snapshot.opId, opId);
  assert.equal(snapshot.activeSince, 1_700_000_000_000);
  assert.equal(snapshot.activeMs, 120, 'activeMs is exactly the injected clock delta');
  clock += 5000;
  assert.equal(heartbeat.read().activeMs, 5120, 'activeMs keeps tracking the clock, never frozen');
  heartbeat.clear();
  assert.equal(heartbeat.read().activeMs, 0, 'clear() resets activeMs');
});

test('createDbOwnerHeartbeat defaults to the real Date.now clock', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_700_000_000_000 });
  const heartbeat = createDbOwnerHeartbeat();
  heartbeat.beat(opIdForName('runVacuum'));
  assert.equal(heartbeat.read().activeSince, 1_700_000_000_000);
  t.mock.timers.tick(250);
  assert.equal(heartbeat.read().activeMs, 250);
});

test('no code path emits "idle" from absence of evidence — it is "unknown" instead', () => {
  const client = makeClient();
  // Simulate the state this fix eliminates: no heartbeat channel at all (as if an
  // older worker module never wired one up), and no status reply has ever arrived
  // (the exact condition that used to print a false "idle" — see
  // lib/db-owner-worker-client.js:476-482 before this change, and
  // the earlier "idle is a lie" analysis).
  client._heartbeat = null;
  client._lastStatusAt = 0; // never received a status reply at all
  const line = client._describeWorkerActive();
  assert.doesNotMatch(line, /\bidle\b/, 'absence of evidence must never print "idle"');
  assert.match(line, /^worker head op: unknown \(no status reply for Infinitys\)$/);
});

test('a stale status reply (older than 5s) is also "unknown", not "idle"', () => {
  const client = makeClient();
  client._heartbeat = null;
  client._status = { workerActive: null };
  client._lastStatusAt = Date.now() - 9000;
  const line = client._describeWorkerActive();
  assert.doesNotMatch(line, /\bidle\b/);
  assert.match(line, /^worker head op: unknown \(no status reply for 9s\)$/);
});

test('a fresh (< 5s) status reply reporting no active op legitimately says idle, with its age', () => {
  const client = makeClient();
  client._heartbeat = null;
  client._status = { workerActive: null };
  client._lastStatusAt = Date.now() - 10;
  const line = client._describeWorkerActive();
  assert.match(line, /^worker head op: idle \(status age \d+ms\)$/);
});

test('a fresh status reply naming an active op carries both its own age and the op age', () => {
  const client = makeClient();
  client._heartbeat = null;
  client._status = {
    workerActive: 'importConversationSources',
    workerActiveSince: Date.now() - 4000,
    workerActiveHint: 'source=abc',
  };
  client._lastStatusAt = Date.now() - 10;
  const line = client._describeWorkerActive();
  assert.match(
    line,
    /^worker head op: 'importConversationSources' running \d+s source=abc \(status age \d+ms\)$/
  );
});
