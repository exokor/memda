'use strict';

// A health answer counts only when it names the pid this supervisor OWNS, and every
// process-lifecycle line says who wrote it and when.
//
// Why: a proxy died and a FOREIGN listener kept answering /_health on 3459. The
// supervisor read that 200 as "the proxy is up", skipped the restart, and the lead launch's route push
// then failed with "no admin secret" -- the diagnostic that hid the real fault for 5 h 46 m. A 200 from
// somebody else is now a named refusal, not a healthy proxy.
//
// The /_health ANSWER is stubbed at `globalThis.fetch` rather than served from a bound socket: this stays
// a unit-tier file (no `.listen`, no real port -- see tools/classify-test-tier.js), the identity predicate
// is exactly what is under test here, and the real-socket half of these cases
// is covered beside the other spawn cases in tests/oauth-proxy.test/init/03.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const supervisor = require('../lib/oauth-proxy-supervisor');
const handoff = require('../lib/model-proxy/handoff');
const proxyCli = require('../lib/model-proxy/proxy-cli');
const streamAccounting = require('../lib/model-proxy/stream-accounting');
const instanceRecord = require('../lib/model-proxy/proxy-instance-record');

const internals = supervisor._internals;
const LIFECYCLE_PREFIX = /^\[(oauth|model)-proxy\] \d{4}-\d\d-\d\dT[^ ]+Z pid=\d+ /;
// A pid no host hands out: the identity seam must never name a live process (teardown reaps whatever
// the module owns), and the stub is not a process at all.
const OWNED_PID = 0x7ffffffe;
const FOREIGN_PID_A = 999_999;
const FOREIGN_PID_B = 888_888;
const PORT = 43117; // Arbitrary: nothing binds it here, the fetch stub answers for it.

// Every spawn/fetch path in these cases stays local; the un-awaited token replay must never reach the
// live Memda feed on 3457.
internals._setRouteFetcherForTest(async () => []);

const realSetTimeout = setTimeout;
const realDelay = (ms) => new Promise((resolve) => { realSetTimeout(resolve, ms); });

async function until(predicate, label, attempts = 200) {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await realDelay(5);
  }
  assert.fail(`timed out waiting for ${label}`);
}

/**
 * Stub the ONE fetch the supervisor's control channel makes. `answer()` is read at request time, so a
 * case can move the pid mid-poll; returning `null` answers 200 with a body that is not JSON at all.
 */
function stubHealthFetch(t, answer) {
  const seen = { health: 0, foreignUrls: [] };
  t.mock.method(globalThis, 'fetch', async (url) => {
    const href = String(url);
    if (!href.endsWith('/_health')) {
      // Any other control call -- an admin read, a route push -- is counted, never served.
      seen.foreignUrls.push(href);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    seen.health += 1;
    const body = answer();
    return new Response(body === null ? 'not-json' : JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return seen;
}

function captureStderr(t) {
  const lines = [];
  t.mock.method(process.stderr, 'write', (chunk) => { lines.push(String(chunk)); return true; });
  return {
    lines,
    foreign: () => lines.filter((line) => line.includes('health answered by foreign pid=')),
  };
}

test('a foreign pid is not health -- the poll runs to its deadline and names the holder once', async (t) => {
  let answering = FOREIGN_PID_A;
  const seen = stubHealthFetch(t, () => ({ pid: answering }));
  const stderr = captureStderr(t);
  internals._resetForTest();
  internals._setOwnedIdentityForTest({ mode: 'child', pid: OWNED_PID, port: PORT });
  t.after(() => internals._resetForTest());

  assert.equal(await supervisor.waitForHealth({ port: PORT, timeoutMs: 300 }), false, 'a foreign 200 is not ours');
  assert.ok(seen.health > 1, `it kept polling to the deadline (${seen.health} probes)`);
  assert.deepEqual(stderr.foreign(), [
    `[oauth-proxy-supervisor] health answered by foreign pid=${FOREIGN_PID_A} expected=${OWNED_PID} port=${PORT}\n`,
  ], 'exactly one line across every poll of the same holder');
  assert.equal(internals._lastForeignHealthPid, FOREIGN_PID_A);

  // A SECOND holder is a second fact, and still one line each.
  answering = FOREIGN_PID_B;
  assert.equal(await supervisor.waitForHealth({ port: PORT, timeoutMs: 300 }), false);
  assert.deepEqual(stderr.foreign().map((line) => line.trim()), [
    `[oauth-proxy-supervisor] health answered by foreign pid=${FOREIGN_PID_A} expected=${OWNED_PID} port=${PORT}`,
    `[oauth-proxy-supervisor] health answered by foreign pid=${FOREIGN_PID_B} expected=${OWNED_PID} port=${PORT}`,
  ]);
  assert.equal((await supervisor.status({ port: PORT })).last_foreign_health_pid, FOREIGN_PID_B);
  assert.deepEqual(seen.foreignUrls, [], 'the identity probe reads nothing but /_health');
});

test('a 200 whose body names no pid is not health either (and names nobody)', async (t) => {
  const stub = stubHealthFetch(t, () => null);
  const stderr = captureStderr(t);
  internals._resetForTest();
  internals._setOwnedIdentityForTest({ mode: 'child', pid: OWNED_PID, port: PORT });
  t.after(() => internals._resetForTest());

  assert.equal(await supervisor.waitForHealth({ port: PORT, timeoutMs: 300 }), false);
  assert.ok(stub.health > 1, 'an unparsable body is a refusal, not a one-off');
  assert.deepEqual(stderr.foreign(), [], 'there is no pid to name, so nothing is named');
  assert.equal(internals._lastForeignHealthPid, null);
});

test('the owned pid is health, and with no owned pid any 200 still counts', async (t) => {
  let answering = OWNED_PID;
  const stub = stubHealthFetch(t, () => ({ pid: answering }));
  const stderr = captureStderr(t);
  internals._resetForTest();
  internals._setOwnedIdentityForTest({ mode: 'child', pid: OWNED_PID, port: PORT });
  t.after(() => internals._resetForTest());

  assert.equal(await supervisor.waitForHealth({ port: PORT, timeoutMs: 300 }), true);
  assert.equal(stderr.foreign().length, 0, 'our own answer is never reported as foreign');

  // An ADOPTED identity is checked by the same predicate: the pid in the record is the one that
  // must answer, so a different holder is refused in that mode too.
  answering = FOREIGN_PID_A;
  internals._setOwnedIdentityForTest({ mode: 'adopted', pid: OWNED_PID, port: PORT });
  assert.equal(await supervisor.waitForHealth({ port: PORT, timeoutMs: 300 }), false);

  // No owned pid at all (mode 'stopped', or a bare-port probe): the legacy meaning, unchanged.
  answering = FOREIGN_PID_B;
  internals._setOwnedIdentityForTest(null);
  assert.equal(await supervisor.waitForHealth({ port: PORT, timeoutMs: 300 }), true);
  assert.ok(stub.health > 0);
});

test('a lead launch against a foreign listener refuses as proxy_unhealthy and makes no admin call', async (t) => {
  const seen = stubHealthFetch(t, () => ({ pid: FOREIGN_PID_A }));
  captureStderr(t);
  internals._resetForTest();
  t.after(() => internals._resetForTest());
  // Pin the module's identity to the port the launch would probe, and let it be "running" so the
  // launch takes the health path rather than the start path.
  internals._setOwnedIdentityForTest({ mode: 'child', pid: OWNED_PID });

  const { createProxyRouteReadiness } = require('../lib/session-create/proxy-route-readiness');
  const { prepareLeadWorkerProxy } = require('../lib/session-create/lead-route-launch');
  const readiness = createProxyRouteReadiness({
    getDeps: () => ({ listProviders: async () => [], oauthProxySupervisor: supervisor }),
  });

  // The readiness step itself, on a short budget: the diagnostic is "not healthy", never a secret problem.
  await assert.rejects(
    () => readiness.waitForProxyHealth(300, null),
    (err) => err.code === 'proxy_unready' && err.message === 'oauth-proxy is not healthy',
  );

  const outcome = await prepareLeadWorkerProxy(
    { sessionId: 'foreign-listener', plannedGeneration: 1, providerThreadId: 'thread-foreign' },
    {
      supervisor,
      readiness,
      store: {},
      settingsClient: { prepare: async () => ({}) },
      getNativeBaseUrl: () => `http://127.0.0.1:${PORT}`,
    },
  );
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'proxy_unhealthy');
  assert.equal(outcome.detail, 'oauth-proxy is not healthy', 'the launch names the real fault, not "no admin secret"');
  assert.deepEqual(seen.foreignUrls, [], 'no admin call is made to a proxy that is not ours');
});

test('an admin call against a held port names the holder and the retry the back-off armed', async (t) => {
  stubHealthFetch(t, () => ({ pid: FOREIGN_PID_A }));
  captureStderr(t);
  internals._resetForTest();
  t.after(() => internals._resetForTest());

  // The poll of a CTM that owns nothing meets somebody else's pid on the port (REAL timers -- the
  // poll loop sleeps between probes, so the fake clock is only engaged once this fact is on the module).
  internals._setOwnedIdentityForTest({ mode: 'child', pid: OWNED_PID, port: PORT });
  assert.equal(await supervisor.waitForHealth({ port: PORT, timeoutMs: 300 }), false);
  assert.equal(internals._lastForeignHealthPid, FOREIGN_PID_A);
  internals._setOwnedIdentityForTest(null);

  // ...and then the proxy this CTM still has lead tokens for dies 5 s after the last restart, so the rev-1
  // recovery DEFERS its one retry to the 10 s mark instead of running it now.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.timers.setTime(5_000);
  internals._leadTokens.set('lead-7', { ctmSessionId: 'case-7', aliases: ['alias-7'] });
  internals._onProxyGone({ code: null, signal: 'SIGKILL', port: PORT, dataDir: '/nonexistent-lead' });
  assert.ok(internals._deferredRestartTimer, 'precondition: the retry is armed, and not yet due');

  await assert.rejects(
    () => supervisor.pushRoutesNow({ port: PORT }),
    (err) => err.code === 'proxy_port_held'
      && err.message === `port ${PORT} held by pid ${FOREIGN_PID_A} that this CTM cannot authenticate to; retry in 5s`,
  );
});

test('with no holder named, the admin error is the unchanged proxy_not_running', async (t) => {
  captureStderr(t);
  internals._resetForTest();
  t.after(() => internals._resetForTest());

  await assert.rejects(
    () => supervisor.pushRoutesNow({ port: PORT }),
    (err) => err.code === 'proxy_not_running' && err.message === 'oauth-proxy is not running (no admin secret)',
  );
  // The new wording is never a fallback for "we never looked": with nobody named there is nothing to
  // report but the absence itself.
  assert.equal(internals._lastForeignHealthPid, null);
  assert.equal((await supervisor.status({ port: PORT })).last_foreign_health_pid, null);
});

test('the lifecycle prefix is `<ISO-8601 UTC> pid=<process.pid>`', () => {
  assert.equal(proxyCli._lp, handoff._lp, 'one definition (handoff), re-exported by the CLI');
  const prefix = handoff._lp();
  assert.match(prefix, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z pid=\d+$/);
  assert.ok(prefix.endsWith(`pid=${process.pid}`), 'the pid is the writer, not a placeholder');
  const [iso] = prefix.split(' ');
  assert.equal(new Date(iso).toISOString(), iso, 'the timestamp is ISO-8601 UTC');
});

test('the linger exit and the forced drain carry the prefix', async (t) => {
  t.mock.method(process, 'exit', () => {});
  // Both exits really write their exit record / reap their instance record; neither belongs to this case.
  t.mock.method(streamAccounting, 'writeExitRecord', async () => {});
  t.mock.method(instanceRecord, 'unlinkInstanceRecord', () => {});
  const logged = [];
  t.mock.method(console, 'log', (...args) => { logged.push(args.join(' ')); });

  // The linger exit (handoff.js): 50 ms, so the case waits a fraction of a second, not 15 min.
  handoff.armLinger({
    lingerMs: 50,
    ctx: {
      httpServer: { getConnections: (cb) => cb(null, 0) },
      nativeListener: null,
      streamAccounting: { count: () => 0 },
      dataDir: '/nonexistent-but-unused',
    },
  });
  await until(() => logged.some((line) => line.includes('exit reason=linger')), 'the linger exit line');

  // The bounded drain's cut (handoff.js): nothing in flight, so the cut is 0.
  handoff.startDrain({ accounting: { count: () => 0 }, drainMs: 10, log: console });
  await until(() => logged.some((line) => line.includes('drain_forced_cuts=')), 'the drain cut line');

  const lifecycle = logged.filter((line) => /exit reason=linger|drain_forced_cuts=/.test(line));
  assert.equal(lifecycle.length, 2, JSON.stringify(logged));
  for (const line of lifecycle) {
    assert.match(line, LIFECYCLE_PREFIX, line);
  }
  assert.match(lifecycle[0], /^\[model-proxy\] \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z pid=\d+ exit reason=linger idle_ms=\d+$/);
  assert.match(lifecycle[1], /^\[model-proxy\] \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z pid=\d+ drain_forced_cuts=\d+$/);
});

test('a SUPERSEDED child\'s late exit is still named, and owns nothing that is live', async (t) => {
  const { pickPortNumber } = require('./helpers/server-fixture');
  internals._resetForTest();
  const stderr = captureStderr(t);
  t.after(() => internals._resetForTest());
  const portA = await pickPortNumber();
  const portB = await pickPortNumber();

  // A record-less start() asks the port holder first, so the pid is known only once it spawned.
  const firstStart = supervisor.start({ port: portA });
  assert.equal(firstStart.ok, true);
  await internals._adoptionPromise;
  const first = { pid: internals._child.pid };
  await until(() => stderr.lines.join('').includes(`spawned proxy pid=${first.pid}`), 'the first spawn line');

  // Kill A and, in the SAME tick, take a new proxy on another port: A's 'exit' is delivered after the
  // supervisor already owns B, which is the superseded-child case.
  process.kill(first.pid, 'SIGKILL');
  supervisor.stop();
  // The superseded child's exit may now land while this start() is still `adopting`: it must
  // not retire the pending adoption, so B still spawns.
  const secondStart = supervisor.start({ port: portB });
  assert.equal(secondStart.ok, true);
  await until(() => internals._child && internals._child.pid !== first.pid, 'the second spawn');
  const second = { pid: internals._child.pid };
  assert.notEqual(second.pid, first.pid);

  await until(() => stderr.lines.some((line) => line.includes(`proxy child exited pid=${first.pid}`)), 'the late exit line');
  assert.deepEqual(
    stderr.lines.filter((line) => line.includes('proxy child exited')).map((line) => line.trim()),
    [`[oauth-proxy-supervisor] proxy child exited pid=${first.pid} code=null signal=SIGKILL`],
    'the superseded child is named once, with the signal that killed it',
  );
  assert.deepEqual(
    stderr.lines.filter((line) => line.includes('spawned proxy pid=')).map((line) => line.trim()),
    [`[oauth-proxy-supervisor] spawned proxy pid=${first.pid}`, `[oauth-proxy-supervisor] spawned proxy pid=${second.pid}`],
  );

  // The late exit must not have torn down the proxy that is actually live.
  assert.equal(supervisor.isRunning(), true);
  assert.equal((await supervisor.status({ port: portB })).pid, second.pid);
  assert.equal(await supervisor.waitForHealth({ port: portB, timeoutMs: 3000 }), true);
});

test('the per-request telemetry line is byte-identical -- no prefix', (t) => {
  // The proxy's own request logger is the one emitter that must NOT change: its lines are read by
  // parsers and its volume is the log. Pinned by CALLING it (the module exports it), not by reading
  // source, so the assertion survives any rewording that keeps the wire shape.
  const oauthProxy = require('../oauth-proxy');
  const logged = [];
  t.mock.method(console, 'log', (...args) => { logged.push(args.join(' ')); });
  oauthProxy._logProxyRequest('alias-1', 'claude-sonnet-4-5', {
    face: 'passthrough',
    stream: 0,
    status: 200,
    tools: 3,
    effort: 'high',
    startedAt: Date.now() - 25,
    usage: { input_tokens: 11, cache_read_input_tokens: 2, output_tokens: 7 },
    stop: 'end_turn',
  });
  assert.equal(logged.length, 1);
  assert.doesNotMatch(logged[0], LIFECYCLE_PREFIX, 'per-request lines never grow the lifecycle prefix');
  assert.match(
    logged[0],
    /^\[model-proxy\] req alias=alias-1 model=claude-sonnet-4-5 face=passthrough stream=0 status=200 tools=3 effort=high in=11 cached=2 out=7 ttft_ms=-1 total_ms=\d+ stop=end_turn worker_alias=0 worker_source=- subagent=0$/,
  );
});
