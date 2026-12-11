'use strict';

// Never retire this checkout's own model proxy on a missed health probe.
// Retiring it (`reason=proxy_not_answering`) spawns a
// fresh one, and adopted workers then fail `transient/ctm_restarted` because their stream budget lived
// in the killed proxy.
//
// What is asserted here, one case per acceptance criterion:
//   Identity proven by `ps` + the `/_health` read FAILED  -> adopt, no SIGTERM, no spawn, reason
//          `adopted_identity_proven_health_unconfirmed`.
//   Identity NOT proven (a foreign listener answers the port) -> today's behaviour: never
//          signalled, never adopted, the fresh spawn stands.
//   The abort fires AFTER the response resolved (the stall shape) -> the same adopt.
//   A LIVE ps-proven holder appears on the port before the secret write -> `_spawnFresh` writes NO
//          new secret and spawns nothing; it adopts.
//   A free port still ROTATES the admin secret and spawns, exactly as before.
//   An unparseable record is reaped LOUDLY: the `[proxy-instance-record] unparseable record
//          unlinked path=... bytes=...` line precedes the unlink.
//   The secret pair's own removal is named too (one `... unlinked path=... pid=...` line per file
//          actually removed), and a removal that did NOT happen stays silent
//          (`admin_secret_missing` with nothing anywhere saying who deleted the file).
//   A LIVE child of this decision that was never proven to reach `listen` (its own `/_health`
//          answer at its own pid) says `spawn failed before listening pid=... code=...; admin secret was
//          rotated`; a child PROVEN listening never gets that line, however it exits and whether or not its
//          record survives.
//
// `holder_answered` was later WITHDRAWN and is pinned here as REVERTED: a
// holder that answers the pre-kill probe is still retired, because a proxy this CTM cannot authenticate to
// is not one to keep serving. With below, our own code no longer puts a live holder into that state.
//
// UNIT TIER by construction: no child process, no bound port, no sleep and no wall-clock budget. Every
// effect is an injected seam -- `globalThis.fetch` answers the control channel, the record module's
// `probeProxyProcess` / `isCheckoutProxy` / `isProcessAlive` / `openProxyLogFd` are stubbed exactly where
// the supervisor resolves them (the same seams tests/oauth-proxy-supervisor-adopt-reasons.test.js uses),
// and SIGTERM is observed by mocking `process.kill`. The one path out of `start()` that creates a process
// is disarmed by `disarmSpawn()`; each case asserts the disarmed attempt never happened. needs a
// child HANDLE to emit 'exit' on, so it uses the other seam -- `_setSpawnForTest` with a recording fake --
// and disables the scope move with `CTM_HOST_OWN_SCOPE=0`, because a unit case must never reach the bus.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const supervisor = require('../lib/oauth-proxy-supervisor');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');
const { retireHolder } = require('../lib/oauth-proxy-supervisor/retire-holder');
const { proxyRestartOutcome } = require('../lib/oauth-proxy-supervisor/health-identity');

const internals = supervisor._internals;

// Captured ONCE, before any case stubs them: restoring to the value read at teardown would leave an
// earlier case's stub behind for every later case in this process.
const REAL_PROBE = instanceRecord.probeProxyProcess;
const REAL_CHECKOUT_PROXY = instanceRecord.isCheckoutProxy;
const REAL_ALIVE = instanceRecord.isProcessAlive;
const REAL_OPEN_LOG_FD = instanceRecord.openProxyLogFd;

const PORT = 43417; // Nothing binds it: the fetch stub answers for it.
// A pid no host hands out (Linux pid_max is far below it); the stubs are not processes at all, so naming
// it can never signal a live process.
const RECORD_PID = 0x7ffffffe;
const FOREIGN_PID = 812_321; // A DIFFERENT process answering the same port.
const ADMIN_SECRET = 'a'.repeat(64);

// ── fixtures ────────────────────────────────────────────────────────────────────────────────────────

function tmpDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-proxy-adoption-unconfirmed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function freshState(t) {
  internals._resetForTest();
  t.after(() => internals._resetForTest());
  // Every adoption path kicks off an un-awaited token replay; point it at an EMPTY feed for the whole
  // file so it can never reach the live Memda feed on 3457 (each file gets its own process).
  internals._setRouteFetcherForTest(async () => []);
  // The (unref'd) liveness probe is armed by a successful adoption; keep it out of the case's way.
  internals._setLivenessProbeMsForTest(3_600_000);
}

function captureStderr(t) {
  const lines = [];
  t.mock.method(process.stderr, 'write', (chunk) => { lines.push(String(chunk)); return true; });
  return {
    lines,
    text: () => lines.join(''),
    has: (needle) => lines.some((line) => line.includes(needle)),
    only: (needle) => {
      const hits = lines.filter((line) => line.includes(needle));
      assert.equal(hits.length, 1, `expected exactly one "${needle}" line, got ${JSON.stringify(lines)}`);
      return hits[0];
    },
  };
}

/**
 * Disarm the ONE path out of `start()` that creates a process. The pre-spawn log descriptor is stubbed to
 * a value spawn rejects SYNCHRONOUSLY, so the case observes the ATTEMPT (`events`) while no process exists
 * and `_child` stays null -- each case asserts that null, so "nothing was spawned" is checked, not assumed.
 */
function disarmSpawn(t, events) {
  instanceRecord.openProxyLogFd = () => { events.push('spawn-attempt'); return 'no-child-process-in-unit-tier'; };
  t.after(() => { instanceRecord.openProxyLogFd = REAL_OPEN_LOG_FD; });
}

/** the ps probe, resolved off the module object exactly as the supervisor's call sites do.*/
function stubProbe(t, verdict) {
  instanceRecord.probeProxyProcess = verdict;
  t.after(() => { instanceRecord.probeProxyProcess = REAL_PROBE; });
}

/** the port-holder ps proof (`isCheckoutProxy`), the second identity gate.*/
function stubCheckoutProxy(t, verdict) {
  instanceRecord.isCheckoutProxy = verdict;
  t.after(() => { instanceRecord.isCheckoutProxy = REAL_CHECKOUT_PROXY; });
}

function stubAlive(t, verdict) {
  instanceRecord.isProcessAlive = verdict;
  t.after(() => { instanceRecord.isProcessAlive = REAL_ALIVE; });
}

/** SIGTERM is the effect under test; mock it so the case can assert its ABSENCE.*/
function captureSignals(t) {
  const sent = [];
  t.mock.method(process, 'kill', (pid, signal) => { sent.push([pid, signal]); return true; });
  return sent;
}

function writeRecord(dataDir, port) {
  return instanceRecord.writeInstanceRecord({
    dataDir,
    record: { v: 1, pid: RECORD_PID, port, protocol: 'proxy-v1', generation: 3 },
  });
}

function writeSecret(dataDir, secret = ADMIN_SECRET) {
  return instanceRecord.writeAdminSecret({ dataDir, secret });
}

function okJson(body) {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/**
 * Inject the supervisor's control channel at the one seam it uses for it (`globalThis.fetch`).
 * `health(req)` decides the `/_health` answer: return a Response, or THROW to make the read fail the way
 * a dead proxy, a refused connection or an expired abort does. Every other control call is the admin read,
 * answered 200 when `adminOk` (this CTM's secret is the holder's) and 401 otherwise.
 */
function stubControlChannel(t, { health, adminOk = false, events = null } = {}) {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const href = String(url);
    if (href.endsWith('/_health')) {
      if (events) events.push('health:request');
      const response = await health({ url: href, init });
      if (events) events.push('health:resolved');
      return response;
    }
    if (events) events.push('admin:request');
    return new Response(adminOk ? '{"ok":true}' : '{}', {
      status: adminOk ? 200 : 401,
      headers: { 'content-type': 'application/json' },
    });
  });
}

function refusedHealth() {
  const err = new Error('fetch failed');
  err.cause = { code: 'ECONNREFUSED' };
  throw err;
}

/**
 * The stall shape: the response RESOLVES and only then the abort fires -- as when the 200 was
 * already on the wire when `AbortSignal.timeout(2000)` expired under an event-loop stall.
 * `_probeHealth` owns its AbortSignal, so the abort is injected at this seam: the mock hands back a 200
 * whose BODY errors with an AbortError one macrotask later. `events` proves the order
 * (request -> resolved -> aborted), which is the whole point of the shape: the proxy answered.
*/
function stallingHealthResponse(events) {
  const stream = new ReadableStream({
    start(controller) {
      setImmediate(() => {
        events.push('health:aborted');
        controller.error(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }));
      });
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
}

/** The ledger row `lastRestartOutcome()` must produce for an ADOPTED proxy.*/
function adoptRow(reason, { pid = RECORD_PID, generation = 3 } = {}) {
  return {
    action: 'adopt',
    reason,
    pid,
    generation,
    openStreamsAtExit: null,
    handoffMs: null,
    drainForcedCuts: null,
    previousPid: null,
    previousExitAt: null,
  };
}

// ── a missed `/_health` read on a proven-own holder is an ADOPTION, not a retirement ──────

test('identity proven and /_health unread -> adopt, no SIGTERM, no spawn', async (t) => {
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  writeRecord(dataDir, PORT);
  writeSecret(dataDir); // the holder's secret IS ours: only the health read missed
  stubProbe(t, () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }));
  disarmSpawn(t, events);
  const signals = captureSignals(t);
  const stderr = captureStderr(t);
  // The stall shape: the FIRST read -- the one the adoption decision reads -- fails, and the holder
  // answers every read after it. That is the stall order (the first read fails, then the proxy answers), and
  // it is also what shows the post-adoption health path re-establishing health instead of retiring.
  let reads = 0;
  stubControlChannel(t, {
    health: () => {
      reads += 1;
      if (reads === 1) refusedHealth();
      return okJson({ pid: RECORD_PID, protocol: 'proxy-v1', generation: 3, open_streams: 5 });
    },
    adminOk: true,
    events,
  });

  const started = supervisor.start({ port: PORT, dataDir });
  assert.equal(started.ok, true);
  assert.equal(started.mode, 'adopting', 'identity proven -> the asynchronous adoption half runs');
  await internals._adoptionPromise;

  assert.equal(internals._mode, 'adopted');
  assert.equal(internals._child, null, 'no child exists: an adoption never spawns');
  assert.equal(internals._adopted.pid, RECORD_PID);
  assert.equal(internals._adopted.decision, 'proxy_unconfirmed',
    'an unread /_health is proxy_unconfirmed, never proxy_not_answering');
  assert.ok(reads >= 2,
    'the post-adoption health path (_replayLeadTokens -> _pollHealth, then _armLivenessProbe) re-read /_health');
  assert.deepEqual(signals, [], 'the holder was never signalled');
  assert.deepEqual(events.filter((e) => e === 'spawn-attempt'), [],
    'the spawn path was never reached');
  assert.ok(fs.existsSync(instanceRecord.instanceRecordPath(dataDir)),
    'the record is KEPT: the holder is this checkout\'s proxy and will be adopted again');
  stderr.only(`adopted proxy pid=${RECORD_PID} generation=3 decision=proxy_unconfirmed`);
  assert.deepEqual(supervisor.lastRestartOutcome(),
    adoptRow('adopted_identity_proven_health_unconfirmed'));
});

// ── the abort fires AFTER the response resolved (the stall shape) ──────

test('the abort fires after the response resolves -> adopt (the stall shape)', async (t) => {
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  writeRecord(dataDir, PORT);
  writeSecret(dataDir);
  stubProbe(t, () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }));
  disarmSpawn(t, events);
  const signals = captureSignals(t);
  const stderr = captureStderr(t);
  // The proxy ANSWERED (200, headers resolved); the abort fired while the body was being read. The read
  // after the stall answers normally.
  let reads = 0;
  stubControlChannel(t, {
    health: () => {
      reads += 1;
      if (reads === 1) return stallingHealthResponse(events);
      return okJson({ pid: RECORD_PID, protocol: 'proxy-v1', generation: 3, open_streams: 5 });
    },
    adminOk: true,
    events,
  });

  const started = supervisor.start({ port: PORT, dataDir });
  assert.equal(started.mode, 'adopting');
  await internals._adoptionPromise;

  assert.deepEqual(events.slice(0, 3), ['health:request', 'health:resolved', 'health:aborted'],
    'the response resolved BEFORE the abort fired -- the stall shape, not a refused connection');
  assert.ok(events.includes('admin:request'), 'the admin half of the channel was still read');
  assert.ok(reads >= 2, 'and the post-adoption health path read /_health again, this time answered');
  assert.equal(internals._mode, 'adopted', 'a resolved-but-unread 200 is an adoption, not a retirement');
  assert.equal(internals._adopted.decision, 'proxy_unconfirmed');
  assert.deepEqual(signals, [], 'no SIGTERM: the streams in the answering holder are never cut');
  assert.deepEqual(events.filter((e) => e === 'spawn-attempt'), []);
  stderr.only(`adopted proxy pid=${RECORD_PID} generation=3 decision=proxy_unconfirmed`);
  assert.deepEqual(supervisor.lastRestartOutcome(),
    adoptRow('adopted_identity_proven_health_unconfirmed'));
});

// ── an identity the ps proofs do NOT own keeps today's behaviour exactly ──────

test('identity NOT proven (a foreign listener) -> never adopted, never signalled, spawn as today', async (t) => {
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  writeRecord(dataDir, PORT);
  writeSecret(dataDir);
  // Both identity gates fail: the record's pid is not this checkout's proxy, and the process answering the
  // port is not either (a recycled pid, another checkout, another listener).
  stubProbe(t, () => ({ isProxy: false, command: null, psMs: 1, error: null }));
  stubCheckoutProxy(t, () => false);
  disarmSpawn(t, events);
  const signals = captureSignals(t);
  const stderr = captureStderr(t);
  stubControlChannel(t, {
    health: () => okJson({ pid: FOREIGN_PID, protocol: 'proxy-v1', generation: 1, open_streams: 4 }),
    adminOk: true,
  });

  const started = supervisor.start({ port: PORT, dataDir });
  assertAdopting(started);
  await internals._adoptionPromise;
  await internals._exitRecordLoad;

  assert.deepEqual(signals, [], 'anti-goal: an unproven pid is never signalled');
  assert.deepEqual(events, ['spawn-attempt'], 'today\'s behaviour: the fresh spawn still runs');
  assert.equal(internals._child, null, 'the disarmed spawn left no child');
  assert.notEqual(internals._mode, 'adopted', 'a foreign holder is never adopted');
  assert.ok(stderr.has(`port holder not adoptable pid=${FOREIGN_PID} reason=not_checkout_proxy`),
    `expected the not-adoptable line; stderr was:\n${stderr.text()}`);
  assert.deepEqual(supervisor.lastRestartOutcome(), {
    action: 'spawn',
    reason: 'spawn',
    pid: null,
    generation: 1,
    openStreamsAtExit: null,
    handoffMs: null,
    drainForcedCuts: null,
    previousPid: null,
    previousExitAt: null,
  });
});

function assertAdopting(started) {
  assert.equal(started.ok, true, 'precondition: the port-holder path is running');
  assert.equal(started.running, true);
  assert.equal(started.mode, 'adopting', 'the port holder has not answered yet -- this is not a spawn');
  assert.equal(started.pid, null, 'no pid is known until the port-holder probe answers');
}

/** The record path's synchronous answer: ps already proved the identity, so start() names its pid. */
function assertAdoptingRecord(started) {
  assert.equal(started.ok, true, 'precondition: the recorded holder is ps-proven and being adopted');
  assert.equal(started.running, true);
  assert.equal(started.mode, 'adopting', 'the HTTP half of the adoption is still in flight');
  assert.equal(started.pid, RECORD_PID, 'the recorded pid is the identity being adopted');
}

// ── The pre-kill probe is a diagnosis, not a stay of execution ──

test('WITHDRAWN: the pre-kill probe answers for OUR pid and the holder is STILL retired', async (t) => {
  const signals = captureSignals(t);
  const lines = [];
  const result = await retireHolder({
    pid: 4242,
    port: 1,
    reason: 'proxy_unconfirmed',
    probeProcess: () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }),
    fetchHealth: async () => ({ pid: 4242, draining: false, open_streams: 5 }),
    kill: (pid, signal) => signals.push([pid, signal]),
    isProcessAlive: () => false,
    log: (line) => lines.push(line),
    now: () => 0,
  });
  // It returned `{retired:false, reason:'holder_answered'}` here. It was later reverted: the answer is
  // a DIAGNOSIS (the reported open-stream count), never a licence to keep serving
  // a proxy CTM cannot authenticate to.
  assert.deepEqual(signals, [[4242, 'SIGTERM']], 'an answering, unauthenticated holder IS signalled now');
  assert.deepEqual(result, { retired: true, waitedMs: 0, openStreams: 5 });
  assert.deepEqual(lines, [
    '[oauth-proxy-supervisor] retiring unauthenticated holder pid=4242 reason=proxy_unconfirmed open_streams=5',
    '[oauth-proxy-supervisor] retired holder pid=4242 waited_ms=0',
  ]);
});

test('an answer naming ANOTHER pid is not our holder answering -- it is retired as today', async (t) => {
  const signals = captureSignals(t);
  const result = await retireHolder({
    pid: 4242,
    port: 1,
    reason: 'proxy_not_answering',
    probeProcess: () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }),
    // A predecessor/foreign listener answering: not OUR pid, so not evidence about OUR holder.
    fetchHealth: async () => ({ pid: 4343, draining: false, open_streams: 2 }),
    kill: (pid, signal) => signals.push([pid, signal]),
    isProcessAlive: () => false,
    log: () => {},
    now: () => 0,
  });
  assert.deepEqual(signals, [[4242, 'SIGTERM']]);
  assert.deepEqual(result, { retired: true, waitedMs: 0, openStreams: 2 });
});

test('a holder that answers `draining:true` is still reported, never signalled', async (t) => {
  const signals = captureSignals(t);
  const result = await retireHolder({
    pid: 4242,
    port: 1,
    reason: 'admin_secret_missing',
    probeProcess: () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }),
    fetchHealth: async () => ({ pid: 4242, draining: true, open_streams: 3 }),
    kill: (pid, signal) => signals.push([pid, signal]),
    isProcessAlive: () => assert.fail('a draining holder is never polled'),
    log: () => {},
  });
  assert.deepEqual(result, { retired: false, reason: 'draining', openStreams: 3 });
  assert.deepEqual(signals, []);
});

// ── The caller half: the holder is retired, then exactly ONE successor is spawned ──

test('reverted: a ps-proven holder is retired whatever its probe answers, with one spawn after', async (t) => {
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  writeRecord(dataDir, PORT);
  stubProbe(t, () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }));
  stubAlive(t, () => false);
  disarmSpawn(t, events);
  const signals = captureSignals(t);
  const stderr = captureStderr(t);
  // The holder is ps-proven ours but nothing answers /_health: this is the retire was written for.
  stubControlChannel(t, { health: refusedHealth });

  const started = supervisor.start({ port: PORT, dataDir });
  assertAdoptingRecord(started);
  await internals._adoptionPromise;

  assert.deepEqual(signals, [[RECORD_PID, 'SIGTERM']], 'a silent, ps-proven holder is retired');
  assert.ok(stderr.has(`retiring unauthenticated holder pid=${RECORD_PID} reason=admin_secret_missing`));
  assert.deepEqual(events, ['spawn-attempt'], 'and only then is the successor spawned');
  assert.deepEqual(supervisor.lastRestartOutcome().reason, 'retired_foreign',
    'the ledger names the branch that ran');
});

// ── Never rotate the secret a LIVE holder uses ──

test('a LIVE ps-proven holder on the port -> _spawnFresh writes NO secret and spawns nothing', async (t) => {
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  // The race this guards: the port looked FREE to start()'s own probe, and a holder of
  // OURS was answering by the time the spawn was ready. Nothing is on disk (no record, no caller secret), so
  // the only thing that could overwrite a live holder's credential is `_spawnFresh`.
  writeSecret(dataDir, ADMIN_SECRET);
  const before = fs.readFileSync(instanceRecord.adminSecretPath(dataDir), 'utf8');
  let probes = 0;
  stubControlChannel(t, {
    health: () => {
      probes += 1;
      // ONLY the pre-write guard probe (the second) sees the holder, and the adoption's OWN read (the
      // third) refuses, so the adoption classifies `proxy_unconfirmed` exactly as does -- the
      // identity was already proven, by `ps`, before either read. Later reads (the post-adoption
      // readiness poll) see the holder again, so nothing here waits out a timeout.
      if (probes === 2 || probes >= 4) return okJson({ pid: FOREIGN_PID, protocol: 'proxy-v1', generation: 1, open_streams: 3 });
      return refusedHealth();
    },
  });
  stubCheckoutProxy(t, () => true);
  stubAlive(t, () => true);
  disarmSpawn(t, events);
  const signals = captureSignals(t);
  const stderr = captureStderr(t);

  const started = supervisor.start({ port: PORT, dataDir });
  assertAdopting(started);
  await internals._adoptionPromise;

  assert.equal(probes >= 2, true, 'the pre-write guard ran: the port was asked a second time');
  assert.deepEqual(events, [], 'NO child process was created: the live holder was adopted instead');
  assert.deepEqual(signals, [], 'and it was never signalled');
  assert.equal(
    fs.readFileSync(instanceRecord.adminSecretPath(dataDir), 'utf8'), before,
    'the live holder keeps the credential it authenticated with -- no rotation happened',
  );
  assert.equal(internals._lastProxyReason, 'spawn_refused_live_holder', 'the branch is named');
  assert.ok(
    stderr.has(`spawn refused pid=${FOREIGN_PID} port=${PORT} reason=spawn_refused_live_holder`),
    `expected the refusal line, got ${JSON.stringify(stderr.lines)}`,
  );
  assert.equal(internals._mode, 'adopted');
  assert.equal(internals._adopted.pid, FOREIGN_PID, 'the listener is the adopted identity, not the missing record');
  assert.equal(supervisor.lastRestartOutcome().action, 'adopt');
  assert.equal(supervisor.lastRestartOutcome().reason, 'adopted_identity_proven_health_unconfirmed');
});

test('a free port still ROTATES the admin secret and spawns, exactly as today', async (t) => {
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  // A secret left behind by an earlier proxy and no record: the precondition. Nothing answers the port
  // at all, so BOTH probes read `free` (start()'s, and the pre-write guard's).
  writeSecret(dataDir, 'b'.repeat(64));
  stubControlChannel(t, { health: refusedHealth });
  stubCheckoutProxy(t, () => { throw new Error('a free port has no pid to prove'); });
  stubAlive(t, () => { throw new Error('a free port has no pid to poll'); });
  disarmSpawn(t, events);
  const signals = captureSignals(t);
  const stderr = captureStderr(t);

  const started = supervisor.start({ port: PORT, dataDir });
  assertAdopting(started);
  await internals._adoptionPromise;

  assert.deepEqual(events, ['spawn-attempt'], 'a free port reaches the one spawn path');
  assert.deepEqual(signals, [], 'and there is nobody to signal');
  const rotated = instanceRecord.readAdminSecret({ dataDir });
  assert.notEqual(rotated, 'b'.repeat(64), 'the stale secret was REPLACED for the new child');
  assert.equal(rotated.length, 64, 'a fresh 32-byte hex secret');
  assert.ok(
    stderr.has(`admin secret rotated pid=${process.pid} dataDir=${dataDir} reason=spawn`),
    `expected the rotation line, got ${JSON.stringify(stderr.lines)}`,
  );
});

test('an unparseable record is reaped LOUDLY, before the unlink ()', async (t) => {
  const dataDir = tmpDataDir(t);
  freshState(t);
  const logged = [];
  t.mock.method(console, 'error', (line) => { logged.push(String(line)); });
  instanceRecord.ensureProxyDir(dataDir);
  const recordPath = instanceRecord.instanceRecordPath(dataDir);
  const garbage = '{"v":1,"pid":';
  fs.writeFileSync(recordPath, garbage);
  // The failure path of the read: leftover garbage (writes are atomic via rename) is reported absent AND
  // removed -- and now says so, which is the whole point: this was the one record removal with no line.
  assert.equal(instanceRecord.readInstanceRecord({ dataDir }), null, 'the garbage record reads as absent');
  assert.deepEqual(logged, [
    `[proxy-instance-record] unparseable record unlinked path=${recordPath} bytes=${Buffer.byteLength(garbage)}`,
  ]);
  assert.equal(fs.existsSync(recordPath), false, 'and it is gone');
});

test('the secret pair\'s removal is named per file, and a non-removal stays silent ()', async (t) => {
  const dataDir = tmpDataDir(t);
  freshState(t);
  const logged = [];
  t.mock.method(console, 'error', (line) => { logged.push(String(line)); });
  const stderr = captureStderr(t);
  const adminPath = instanceRecord.adminSecretPath(dataDir);
  const clientPath = instanceRecord.clientSecretPath(dataDir);
  writeSecret(dataDir, ADMIN_SECRET);
  instanceRecord.writeClientSecret({ dataDir, secret: 'c'.repeat(64) });

  // (1) The stop()-and-pair path (`unlinkInstanceSecrets`): two files, two removals, two lines -- the
  //     pid named is the CTM that did it, which is what the journal could not say.
  instanceRecord.unlinkInstanceSecrets({ dataDir });
  assert.deepEqual(logged, [
    `[proxy-instance-record] admin secret unlinked path=${adminPath} pid=${process.pid}`,
    `[proxy-instance-record] client secret unlinked path=${clientPath} pid=${process.pid}`,
  ]);
  assert.equal(fs.existsSync(adminPath), false, 'the admin secret is gone');
  assert.equal(fs.existsSync(clientPath), false, 'the client secret is gone');

  // (2) The failure path of the call I added: a file that was ALREADY gone is not a removal. Reporting it
  //     as one would put a second, false line in the journal (the boot read `admin_secret_missing`,
  //     so a "someone deleted it" line invented here would misdate the deletion).
  logged.length = 0;
  instanceRecord.unlinkInstanceSecrets({ dataDir });
  assert.deepEqual(logged, [], 'ENOENT is not a removal and must not be reported as one');

  // (3) The other failure path: a path that EXISTS but cannot be removed. It keeps its own pre-existing
  //     `[model-proxy] record not removed` line (so the failure is not swallowed) and is NOT reported as
  //     an admin-secret unlink -- the two lines mean different things.
  fs.mkdirSync(adminPath);
  logged.length = 0;
  const removed = instanceRecord.unlinkAdminSecret({ dataDir });
  assert.equal(removed, false, 'a directory is not removable by unlink');
  assert.deepEqual(logged, [], 'a failed removal is never an unlink line');
  assert.ok(stderr.has('record not removed: admin-secret'), `expected the failure line, got ${JSON.stringify(stderr.lines)}`);
});

// ── Probes beyond the four acceptance criteria: the edges of the two branches this change adds ───────
test('probe: a pre-kill probe that THROWS is not an answer -- the holder is still retired', async (t) => {
  // The failure path of the call added: `fetchHealth` rejects (a refused connection, a dead
  // listener, an expired abort). A throw must read as "no answer", never as "the holder answered", so the
  // retire proceeds exactly as before -- the new early return is not a blanket keep.
  const signals = captureSignals(t);
  const result = await retireHolder({
    pid: 4242,
    port: 1,
    reason: 'admin_rejected',
    probeProcess: () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }),
    fetchHealth: async () => {
      const err = new Error('fetch failed');
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    },
    kill: (pid, signal) => signals.push([pid, signal]),
    isProcessAlive: () => false,
    log: () => {},
    now: () => 0,
  });
  assert.deepEqual(signals, [[4242, 'SIGTERM']], 'a silent holder is still retired');
  assert.deepEqual(result, { retired: true, waitedMs: 0, openStreams: null });
});

test('probe: an answer with no readable count is still an answer -- and the retire still runs', async (t) => {
  // `open_streams` is optional in the /_health body (a body without
  // the count must not turn the diagnosis into a missed read). Under the revert the answer no
  // longer spares the holder, so this pins the OTHER half: `null` is reported as `-`, never as a 0.
  const signals = captureSignals(t);
  const lines = [];
  const result = await retireHolder({
    pid: 99,
    port: 1,
    reason: 'proxy_unconfirmed',
    probeProcess: () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }),
    fetchHealth: async () => ({ pid: 99 }), // answers for our pid; no open_streams field at all
    kill: (pid, signal) => signals.push([pid, signal]),
    isProcessAlive: () => false,
    log: (line) => lines.push(line),
    now: () => 0,
  });
  assert.deepEqual(result, { retired: true, waitedMs: 0, openStreams: null });
  assert.deepEqual(signals, [[99, 'SIGTERM']]);
  assert.ok(lines[0].endsWith('open_streams=-'), `the missing count reads as "-": ${lines[0]}`);
});

test('probe: an adoption still IN FLIGHT reports spawn, never a premature adopt', async (t) => {
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  writeRecord(dataDir, PORT);
  writeSecret(dataDir);
  stubProbe(t, () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }));
  disarmSpawn(t, events);
  captureSignals(t);
  let reads = 0;
  stubControlChannel(t, {
    health: () => {
      reads += 1;
      if (reads === 1) refusedHealth();
      return okJson({ pid: RECORD_PID, protocol: 'proxy-v1', generation: 3, open_streams: 5 });
    },
    adminOk: true,
  });

  const started = supervisor.start({ port: PORT, dataDir });
  assert.equal(started.mode, 'adopting');
  // Before the HTTP half resolves the decision is not made: the row must not name an adoption that has
  // not happened yet (the reason it is a wrapper and not an inline read of _adopted). `pid` is the
  // ps-proven identity this CTM is holding, exactly as the pre-change shape reported it.
  assert.deepEqual(supervisor.lastRestartOutcome(), {
    action: 'spawn',
    reason: 'spawn',
    pid: RECORD_PID,
    generation: 1,
    openStreamsAtExit: null,
    handoffMs: null,
    drainForcedCuts: null,
    previousPid: null,
    previousExitAt: null,
  });
  await internals._adoptionPromise;
  assert.equal(supervisor.lastRestartOutcome().action, 'adopt');
  assert.equal(supervisor.lastRestartOutcome().reason, 'adopted_identity_proven_health_unconfirmed');
});

test('probe: proxyRestartOutcome names the handoff branch and carries the exit record on a spawn', async () => {
  // The two shapes the acceptance cases do not drive directly: an adopted HANDOFF, and a spawn row that
  // consumed a previous exit record, which now also carries the branch reason.
  assert.deepEqual(
    proxyRestartOutcome({
      adopted: { pid: 5, generation: 2, handoffMs: 12, decision: 'upgrade-pending' },
      spawnReason: null, runningPid: null, exitRecord: null,
    }),
    {
      action: 'handoff', reason: 'handed_off', pid: 5, generation: 2, openStreamsAtExit: null,
      handoffMs: 12, drainForcedCuts: null, previousPid: null, previousExitAt: null,
    },
  );
  assert.deepEqual(
    proxyRestartOutcome({
      adopted: null,
      spawnReason: 'retired_foreign',
      runningPid: 22222,
      exitRecord: { openStreams: 5, pid: 11111, at: '2026-01-02T03:04:05.000Z' },
    }),
    {
      action: 'spawn', reason: 'retired_foreign', pid: 22222, generation: 1, openStreamsAtExit: 5,
      handoffMs: null, drainForcedCuts: null, previousPid: 11111,
      previousExitAt: '2026-01-02T03:04:05.000Z',
    },
  );
});

test('probe: a rejected holder\'s reason does not leak into the next start()\'s fresh spawn', async (t) => {
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  writeRecord(dataDir, PORT);
  stubProbe(t, () => ({ isProxy: true, command: 'node oauth-proxy.js', psMs: 1, error: null }));
  stubCheckoutProxy(t, () => false); // the port holder is not this checkout's proxy
  stubAlive(t, () => false);
  disarmSpawn(t, events);
  captureSignals(t);
  const stderr = captureStderr(t);
  // start a ps-proven, silent holder is retired -> reason `retired_foreign`.
  stubControlChannel(t, { health: refusedHealth });
  supervisor.start({ port: PORT, dataDir });
  await internals._adoptionPromise;
  assert.equal(supervisor.lastRestartOutcome().reason, 'retired_foreign');

  // start the record is gone (start #1 unlinked it) and nothing adoptable holds the port, so this is a
  // plain fresh spawn. Its row must read `spawn`, never the previous decision's `retired_foreign`.
  assert.equal(instanceRecord.readInstanceRecord({ dataDir }), null, 'precondition: no record left');
  const second = supervisor.start({ port: PORT, dataDir });
  assert.equal(second.ok, true);
  await internals._adoptionPromise;
  assert.equal(supervisor.lastRestartOutcome().reason, 'spawn',
    `a new decision starts blank; stderr was:\n${stderr.text()}`);
});

test('probe: the pre-write guard is silent on a free port and on a FOREIGN holder -- it never blocks a spawn', async (t) => {
  // The failure paths of the call added. Its direction matters: a probe that cannot PROVE this
  // checkout's identity must fall through to the spawn (today's behaviour), because refusing to spawn on an
  // unproven answer would wedge CTM with no proxy at all -- much worse than the race the guard closes.
  const { refuseSpawnOnLiveHolder } = require('../lib/oauth-proxy-supervisor/port-holder');
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  const args = { port: PORT, dataDir, proxyScript: '/repo/oauth-proxy.js', headers: {}, retiredPid: null };

  // (1) The probe itself rejects with something that is NOT a refusal: an unparseable/aborted read is
  //     `health_unparseable` -- unproven identity, never "ours", so no record is written and no refusal.
  assert.equal(await refuseSpawnOnLiveHolder({
    ...args, probeProcess: () => true,
    fetchImpl: async () => { throw new Error('fetch failed'); },
    writeRecord: () => events.push('write-record'),
  }), null, 'an unproven read never blocks the spawn');

  // (2) A ps-unproven holder answers `proxy-v1`: also not ours (a tmp fixture or another checkout would).
  assert.equal(await refuseSpawnOnLiveHolder({
    ...args, probeProcess: () => false,
    fetchImpl: async () => okJson({ pid: FOREIGN_PID, protocol: 'proxy-v1', generation: 1 }),
    writeRecord: () => events.push('write-record'),
  }), null, 'a ps-unproven holder is not ours to adopt');

  // (3) A non-proxy protocol: same.
  assert.equal(await refuseSpawnOnLiveHolder({
    ...args, probeProcess: () => true,
    fetchImpl: async () => okJson({ pid: FOREIGN_PID, protocol: 'something-else', generation: 1 }),
    writeRecord: () => events.push('write-record'),
  }), null, 'a foreign protocol is not ours to adopt');
  assert.deepEqual(events, [], 'nothing was written back for any unproven holder');
});

test('probe: the pid THIS start() already retired is not a live holder (the anti-loop clause, by pid)', async (t) => {
  const { refuseSpawnOnLiveHolder } = require('../lib/oauth-proxy-supervisor/port-holder');
  const dataDir = tmpDataDir(t);
  freshState(t);
  const args = { port: PORT, dataDir, proxyScript: '/repo/oauth-proxy.js', headers: {}, retiredPid: RECORD_PID };

  // The stale-wire shape: the holder this start() proved dead and SIGTERMed still answers for one more
  // moment. Handing its record back would send _spawnFresh into the very adoption it came from (a loop),
  // so the exclusion is by pid -- and a DIFFERENT pid answering the same port is still live and adopted.
  assert.equal(await refuseSpawnOnLiveHolder({
    ...args, probeProcess: () => true,
    fetchImpl: async () => okJson({ pid: RECORD_PID, protocol: 'proxy-v1', generation: 1 }),
    writeRecord: () => { throw new Error('the retired pid must never be written back'); },
  }), null, 'a retired pid is never adopted back');

  const live = await refuseSpawnOnLiveHolder({
    ...args, probeProcess: () => true,
    fetchImpl: async () => okJson({ pid: FOREIGN_PID, protocol: 'proxy-v1', generation: 2 }),
    writeRecord: ({ record }) => assert.equal(record.pid, FOREIGN_PID, 'the live holder is the one written'),
  });
  assert.equal(live.pid, FOREIGN_PID, 'a different pid on the same port is the live holder');
});

/** A recording child process for the `_setSpawnForTest` seam: nothing is executed and nothing is bound. */
function fakeChild(events, pid = 0x7ffffe01) {
  const listeners = {};
  const child = {
    pid,
    exitCode: null,
    unrefed: false,
    stdin: { write: () => true, end: () => true },
    unref() { child.unrefed = true; },
    on(name, fn) { (listeners[name] = listeners[name] || []).push(fn); return child; },
    emit(name, ...rest) { (listeners[name] || []).forEach((fn) => fn(...rest)); },
  };
  events.push('spawn-attempt');
  return child;
}

/**
 * The one thing a unit-tier case must NOT do here is let `_startScopeMove` reach the bus: it would issue a
 * real (mutating) `busctl StartTransientUnit` for a pid that is not a process. `CTM_HOST_OWN_SCOPE=0` makes
 * `moveToOwnScope` answer `{moved:false, reason:'disabled'}` before any call, which is also the one reason
 * spawn-custody.js deliberately does not log (it is a deployment choice, not a failure).
 */
function disableScopeMove(t) {
  const previous = process.env.CTM_HOST_OWN_SCOPE;
  process.env.CTM_HOST_OWN_SCOPE = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.CTM_HOST_OWN_SCOPE; else process.env.CTM_HOST_OWN_SCOPE = previous;
  });
}

test('a live child of THIS decision that dies before listening says the secret was rotated ()', async (t) => {
  // The shape at its smallest: the secret is rotated, the child never reaches `listen`
  // (EADDRINUSE), no record names it -- and, until this line, nothing in the journal said so.
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  disableScopeMove(t);
  const stderr = captureStderr(t);
  stubControlChannel(t, { health: refusedHealth }); // a free port: the guard passes, the spawn runs
  stubCheckoutProxy(t, () => false);
  stubAlive(t, () => false);
  const child = fakeChild(events);
  internals._setSpawnForTest(() => child);
  t.after(() => internals._setSpawnForTest(null));

  const started = supervisor.start({ port: PORT, dataDir });
  assert.equal(started.mode, 'adopting', 'the decision is asynchronous, as today');
  await internals._adoptionPromise;
  assert.equal(internals._mode, 'child', 'a free port reaches the spawn, as today');
  assert.deepEqual(events, ['spawn-attempt'], 'exactly one spawn attempt');

  child.emit('exit', 1, null);
  stderr.only(`spawn failed before listening pid=${child.pid} code=1; admin secret was rotated`);
});

test('a child PROVEN listening is not a failed spawn, however it exits', async (t) => {
  // The line must mean what it says. The proof is this child's OWN `/_health` answer at its own pid -- the
  // same probe `waitForHealth` runs. A child so proven that later exits non-zero (a crash, or a deliberate
  // retire by a newer start) is reported by the existing exit lines, never as "spawn failed before
  // listening" -- the misreading this line exists to end, not to add.
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  disableScopeMove(t);
  const stderr = captureStderr(t);
  const child = fakeChild(events, 0x7ffffe02);
  stubControlChannel(t, { health: () => okJson({ pid: child.pid, protocol: 'proxy-v1', generation: 1 }) });
  stubCheckoutProxy(t, () => false);
  stubAlive(t, () => false);
  internals._setSpawnForTest(() => child);
  t.after(() => internals._setSpawnForTest(null));

  supervisor.start({ port: PORT, dataDir });
  await internals._adoptionPromise;
  assert.deepEqual(events, ['spawn-attempt']);
  assert.equal(await supervisor.waitForHealth({ port: PORT }), true, 'the child answered /_health at its own pid');
  child.emit('exit', 1, null);
  assert.ok(stderr.has(`proxy child exited pid=${child.pid} code=1`), 'the plain exit line is still written');
  assert.equal(
    stderr.lines.filter((line) => line.includes('spawn failed before listening')).length, 0,
    `a child proven listening is not a failed spawn; stderr was:\n${stderr.text()}`,
  );
});

test('a child that listened, then exits 143 with its record already removed, gets no line', async (t) => {
  // A durable child answered /_health, then died with code 143 while its record was gone
  // (a stop() unlinks it). A record-based discriminator read exactly that as "never listened" and
  // invented a failed spawn for a proxy that had answered. `listened` is the child's own /_health proof, so
  // the record's absence can no longer produce the line.
  const dataDir = tmpDataDir(t);
  const events = [];
  freshState(t);
  disableScopeMove(t);
  const stderr = captureStderr(t);
  const child = fakeChild(events, 0x7ffffe03);
  stubControlChannel(t, { health: () => okJson({ pid: child.pid, protocol: 'proxy-v1', generation: 1 }) });
  stubCheckoutProxy(t, () => false);
  stubAlive(t, () => false);
  internals._setSpawnForTest(() => child);
  t.after(() => internals._setSpawnForTest(null));

  supervisor.start({ port: PORT, dataDir });
  await internals._adoptionPromise;
  assert.equal(await supervisor.waitForHealth({ port: PORT }), true, 'the child is proven listening');
  // The record the child published after binding is GONE by exit time: the exact shape that fooled the
  // record-based test, and which must never be a reason to print "spawn failed".
  instanceRecord.writeInstanceRecord({ dataDir, record: { v: 1, pid: child.pid, port: PORT, protocol: 'proxy-v1', generation: 1 } });
  instanceRecord.unlinkInstanceRecord({ dataDir });

  child.emit('exit', 143, null);
  assert.ok(stderr.has(`proxy child exited pid=${child.pid} code=143`), 'the plain exit line is still written');
  assert.equal(
    stderr.lines.filter((line) => line.includes('spawn failed before listening')).length, 0,
    `a child proven listening is never a failed spawn, record or no record; stderr was:\n${stderr.text()}`,
  );
});

/**
 * / the two lines the exit handler and the rotation path now call are pure functions in
 * spawn-custody.js. Pin their failure paths directly -- a case each for "writes nothing" -- so the
 * `listened` / `stopping` / `code === 0` guards are exercised at the helper seam and not only through a
 * supervisor run. This is the "test the failure path of the call you added" probe for the extraction.
*/
test('logFailedSpawn writes only for a non-zero exit with no listen proof', () => {
  const { logFailedSpawn } = require('../lib/oauth-proxy-supervisor/spawn-custody');
  const child = { pid: 4242 };
  const seen = [];
  const write = (line) => { seen.push(line); };
  assert.equal(logFailedSpawn({ child, code: 0, listened: false, write }), false, 'a clean exit is not a failed spawn');
  assert.equal(logFailedSpawn({ child, code: 143, listened: true, write }), false, 'a proven-listening child is never one');
  assert.equal(logFailedSpawn({ child, code: 143, listened: false, stopping: true, write }), false, 'a deliberate stop is not one');
  assert.deepEqual(seen, [], 'nothing is written on any non-failed path');
  assert.equal(logFailedSpawn({ child, code: 1, listened: false, write }), true, 'a crash before listening is one');
  assert.deepEqual(seen, [`[oauth-proxy-supervisor] spawn failed before listening pid=4242 code=1; admin secret was rotated\n`]);
});

test('logRotatedSecret names the branch, defaulting to spawn', (t) => {
  const { logRotatedSecret } = require('../lib/oauth-proxy-supervisor/spawn-custody');
  const stderr = captureStderr(t);
  logRotatedSecret({ dataDir: '/tmp/d', reason: null });
  logRotatedSecret({ dataDir: '/tmp/d', reason: 'spawn_refused_live_holder' });
  assert.equal(stderr.lines[0], `[oauth-proxy-supervisor] admin secret rotated pid=${process.pid} dataDir=/tmp/d reason=spawn\n`);
  assert.equal(stderr.lines[1], `[oauth-proxy-supervisor] admin secret rotated pid=${process.pid} dataDir=/tmp/d reason=spawn_refused_live_holder\n`);
});
