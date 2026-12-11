'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { startServer } = require('../tests/helpers/server-fixture');
const { testFetch } = require('../../../tools/test-http');

// Discover free ephemeral ports ourselves (not via the fixture) so we can
// hand them to the fixture through CTM_TEST_RESERVED_PORTS and assert the
// fixture actually picked them up from there rather than falling back to its
// own ephemeral-port path. All `count` probes are bound AT ONCE and released
// together: two sequential listen(0)/close() rounds hand back the same number
// on macOS, so a caller that needs two distinct ports cannot just call twice.
// Never Math.random(), never a literal.
async function freePorts(count) {
  const probes = [];
  try {
    for (let i = 0; i < count; i += 1) {
      probes.push(await new Promise((resolve, reject) => {
        const probe = net.createServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => resolve(probe));
      }));
    }
    return probes.map((probe) => probe.address().port);
  } finally {
    for (const probe of probes) {
      await new Promise((resolve) => { probe.close(() => resolve()); });
    }
  }
}

async function freePort() {
  const [port] = await freePorts(1);
  return port;
}

// A plain HTTP server that is NOT a CTM fixture: it answers the two endpoints
// startServer()'s readiness probes with a 2xx, but its manifest names ANOTHER pid --
// exactly what an earlier test file's fixture looks like while it is still holding a
// port it has not released yet.
function foreignIdentityServer(pid) {
  return http.createServer((req, res) => {
    if (req.url === '/api/services/status' || req.url === '/api/instance/manifest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/api/instance/manifest' ? { ctm: { pid } } : { ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
}

// Close a listener this test owns and release its port at once. The fixture polls every
// 25ms, so requests are always in flight; server.close() alone waits for every open
// connection, and the dropped in-flight request (a client-side reset) is precisely what
// the fixture has to survive rather than report as a readiness failure.
function release(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

test('startServer boots on a CTM_TEST_RESERVED_PORTS port and answers /api/services/status', async () => {
  // SAFETY: never touch the primary ports even indirectly via a bad reservation.
  const reserved = await freePort();
  assert.ok(![3456, 3457].includes(reserved), 'sanity: probed port must not be a primary port');

  const prevReserved = process.env.CTM_TEST_RESERVED_PORTS;
  process.env.CTM_TEST_RESERVED_PORTS = String(reserved);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-'));
  let server;
  try {
    server = await startServer({ dataDir });

    assert.equal(fs.readFileSync(path.join(dataDir, '.env'), 'utf8'), '# Isolated server fixture\n');
    assert.doesNotMatch(server.getLog(), /\[setup\] First-run setup complete/, 'fixture boot skips source config seeding');
    assert.equal(server.port, reserved, 'expected the port to come from CTM_TEST_RESERVED_PORTS');
    assert.equal(server.url, `http://127.0.0.1:${reserved}`);
    assert.ok(![3456, 3457].includes(server.port), 'SAFETY: fixture must never boot on a primary port');

    const res = await testFetch(`${server.url}/api/services/status`);
    assert.ok(res.status >= 200 && res.status < 300, `expected a 2xx from /api/services/status, got ${res.status}`);
    const body = await res.json(); // body must at least be valid JSON

    // The real boot path (server/init/13.js -> lib/agent-memory-bootstrap.js) must have
    // configured this child's memory capability report, and the route must publish it verbatim.
    assert.equal(typeof body.ctm.boot_sha, 'string', 'ctm.boot_sha is published');
    assert.match(body.ctm.boot_sha, /^([0-9a-f]{4,40}|unknown)$/i,
      `ctm.boot_sha is a resolved sha (or the honest 'unknown'): ${body.ctm.boot_sha}`);
    const memory = body.ctm.memory;
    assert.ok(memory && typeof memory === 'object', 'ctm.memory is the boot-frozen report, not null');
    assert.deepEqual(Object.keys(memory), ['schema', 'pid', 'started_at', 'boot_sha', 'capabilities'],
      'key order is part of the contract');
    assert.equal(memory.schema, 1);
    assert.equal(memory.pid, server.pid, "the report is the SERVING process's own pid");
    assert.equal(memory.boot_sha, body.ctm.boot_sha, 'the report and the code identity agree');
    assert.equal(typeof memory.started_at, 'string');
    assert.ok(Number.isFinite(Date.parse(memory.started_at)), `started_at parses: ${memory.started_at}`);
    assert.equal(memory.capabilities.broker_policy,
      require('../lib/agent-memory-broker').BROKER_POLICY_VERSION, 'the broker module\'s own version');
    assert.equal(memory.capabilities.attempt_schema,
      require('../lib/api/agent-memory').ATTEMPT_SCHEMA_VERSION, 'the API module\'s own version');
    // lib/agent-memory-bootstrap.js now publishes the three remaining CTM
    // capabilities, each read from the LOADED export that implements it — the shared origin schema the
    // binder uses, the repository-scope policy, and the shared automatic-query policy.
    assert.equal(memory.capabilities.origin_schema,
      require('@memda/shared/agent-memory-contract').ORIGIN_SCHEMA_VERSION, 'the shared origin schema\'s own version');
    assert.equal(memory.capabilities.repository_scope,
      require('../lib/agent-memory-repository-scope').REPOSITORY_SCOPE_POLICY_VERSION, 'the repository-scope module\'s own version');
    assert.equal(memory.capabilities.query_context_policy,
      require('@memda/shared/agent-memory-query').QUERY_CONTEXT_POLICY_VERSION, 'the shared query policy\'s own version');
    // CTM implements the broker, NOT Memda's capture/recall: those are the other process's facts.
    assert.deepEqual(Object.keys(memory.capabilities),
      ['broker_policy', 'attempt_schema', 'origin_schema', 'repository_scope', 'query_context_policy']);

    await server.stop();
    // A process that ends via signal (our SIGTERM-then-SIGKILL escalation) reports
    // through signalCode, not exitCode -- exitCode stays null in that case, so
    // "has it ended" is (exitCode !== null || signalCode !== null), not exitCode alone.
    const ended = server.proc.exitCode !== null || server.proc.signalCode !== null;
    assert.ok(ended, 'expected the server process to have exited after stop()');
  } finally {
    if (server) await server.stop();
    if (prevReserved === undefined) delete process.env.CTM_TEST_RESERVED_PORTS;
    else process.env.CTM_TEST_RESERVED_PORTS = prevReserved;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// A test started with plain `node --test` from a shell inside a CTM session inherits
// CTM_MANAGED_BY_LAUNCHD=1 from the primary. The fixture must never let a child believe it is the
// launchd-managed primary: on exit that child spawns the detached recovery script, which can run
// `launchctl kickstart -k` against the user's live workbench.
test('startServer refuses an explicit CTM_MANAGED_BY_LAUNCHD=1 from the caller', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-guard-'));
  try {
    await assert.rejects(() => startServer({ dataDir, env: { CTM_MANAGED_BY_LAUNCHD: '1' } }), /CTM_MANAGED_BY_LAUNCHD/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('startServer strips an inherited CTM_MANAGED_BY_LAUNCHD=1; no launchctl recovery script survives stop()', async () => {
  const { execFileSync, spawnSync } = require('node:child_process');
  const prevManaged = process.env.CTM_MANAGED_BY_LAUNCHD;
  const prevLabel = process.env.CTM_LAUNCHD_LABEL;
  process.env.CTM_MANAGED_BY_LAUNCHD = '1';
  process.env.CTM_LAUNCHD_LABEL = 'com.memda.server';
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-launchd-'));
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  let server;
  try {
    server = await startServer({ dataDir, env: { HOME: home } });
    // The child's own view of its environment (ps eww lists env for same-user processes).
    const childEnv = execFileSync('ps', ['eww', '-p', String(server.pid)], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.ok(!/CTM_MANAGED_BY_LAUNCHD=1(\s|$)/.test(childEnv), 'child must not be marked launchd-managed');
    assert.ok(!/CTM_LAUNCHD_LABEL=com\.memda\.server(\s|$)/.test(childEnv), 'child must not carry the launchd label');
    const port = server.port;
    await server.stop();
    // Ask the OS for only the candidate processes: `ps -axo pid,command` lists the whole host
    // process table, which outgrows execFileSync's 1 MiB maxBuffer on a busy host (ENOBUFS).
    // macOS `pgrep -fl` matches the full argv, prints `pid command`, exits 1 on no match and
    // never lists itself. Both terms, either order: lib/launchd-recovery.js puts the port (in
    // its health-check URL) before the first `launchctl`, so `launchctl.*<port>` alone misses it.
    const pgrep = spawnSync('pgrep', ['-fl', `launchctl.*${port}|${port}.*launchctl`], { encoding: 'utf8' });
    assert.equal(pgrep.error, undefined, `pgrep could not run: ${pgrep.error && pgrep.error.message}`);
    assert.ok(
      pgrep.status === 0 || pgrep.status === 1,
      `pgrep exited ${pgrep.status}: ${pgrep.stderr}`,
    );
    const leaked = pgrep.stdout.split('\n').filter((l) => l.includes('/bin/sh') && l.includes('launchctl') && l.includes(String(port)));
    assert.deepEqual(leaked, [], 'no recovery script may reference this test port');
  } finally {
    if (server) await server.stop();
    if (prevManaged === undefined) delete process.env.CTM_MANAGED_BY_LAUNCHD; else process.env.CTM_MANAGED_BY_LAUNCHD = prevManaged;
    if (prevLabel === undefined) delete process.env.CTM_LAUNCHD_LABEL; else process.env.CTM_LAUNCHD_LABEL = prevLabel;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('startServer drops inherited provider credentials so a fresh data dir is an unconfigured server', async () => {
  // What a shell inside a CTM session exports for its own routed agents. Any one of
  // them makes tools/setup.js needsSetup() false, so '/' would serve the app, not setup.
  const ambient = {
    MEMDA_PROVIDER: 'anthropic',
    ANTHROPIC_AUTH_TOKEN: 'fixture-probe-token',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/r/fixture-probe',
    DEEPSEEK_API_KEY: 'fixture-probe-key',
  };
  const previous = {};
  for (const [key, value] of Object.entries(ambient)) { previous[key] = process.env[key]; process.env[key] = value; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-provider-'));
  const dataDir = path.join(home, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const fixtureEnv = path.join(dataDir, '.env');
  fs.writeFileSync(fixtureEnv, '# Existing fixture settings\n');
  let server;
  try {
    server = await startServer({ dataDir, env: { HOME: home } });
    assert.equal(fs.readFileSync(fixtureEnv, 'utf8'), '# Existing fixture settings\n', 'existing fixture settings survive boot');
    assert.doesNotMatch(server.getLog(), /\[setup\] First-run setup complete/);
    const res = await new Promise((resolve, reject) => {
      require('node:http').get(`${server.url}/`, { agent: false }, (response) => { response.resume(); resolve(response); }).on('error', reject);
    });
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, '/index.html#setup');
  } finally {
    if (server) await server.stop();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// A startServer() handed a port that ANOTHER fixture in this process is still serving must not be
// satisfied by the incumbent's 2xx: readiness polls the URL, so it resolves against a server it did
// not spawn. Reproduced 2026-10-26: the second call resolved with
// its own candidate pid while GET /api/instance/manifest answered the incumbent's ctm.pid and the
// candidate's task-manager.db was never created. The refusal must name the identity mismatch and
// must leave the incumbent running, still owning its identity -- never adopted, never killed.
test('startServer refuses a second fixture on a port an incumbent already answers', async () => {
  const incumbentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-incumbent-'));
  const candidateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-candidate-'));
  let incumbent;
  let candidate = null;
  try {
    incumbent = await startServer({ dataDir: incumbentDir });
    assert.ok(![3456, 3457].includes(incumbent.port), 'SAFETY: fixture must never boot on a primary port');

    await assert.rejects(
      async () => { candidate = await startServer({ dataDir: candidateDir, port: incumbent.port }); },
      /server-fixture readiness identity mismatch/,
    );

    assert.ok(
      incumbent.proc.exitCode === null && incumbent.proc.signalCode === null,
      'the incumbent fixture must still be running after the second start was refused',
    );
    const res = await testFetch(`${incumbent.url}/api/instance/manifest`);
    assert.ok(res.status >= 200 && res.status < 300, `expected a 2xx manifest from the incumbent, got ${res.status}`);
    const manifest = await res.json();
    assert.ok(manifest.ctm && typeof manifest.ctm.pid === 'number', 'the incumbent manifest must carry the ctm pid');
    assert.equal(manifest.ctm.pid, incumbent.pid, 'the incumbent must still own the port identity');
  } finally {
    // An unfixed helper RESOLVES instead of rejecting, so its candidate handle exists here and has
    // to be torn down too; both fixtures stop even when an assertion above threw.
    if (candidate) await candidate.stop();
    if (incumbent) await incumbent.stop();
    fs.rmSync(candidateDir, { recursive: true, force: true });
    fs.rmSync(incumbentDir, { recursive: true, force: true });
  }
});

// Positive control for the identity check above: handing the helper a port this process already
// leased is ORDINARY (restart tests boot the same port for a later lifetime), so it must keep
// working -- and the new fixture must own the identity on it.
test('startServer reuses a previously owned port for a new private data dir once the first stops', async () => {
  const firstDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-reuse-a-'));
  const secondDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-reuse-b-'));
  let first;
  let second;
  try {
    first = await startServer({ dataDir: firstDir });
    assert.ok(![3456, 3457].includes(first.port), 'SAFETY: fixture must never boot on a primary port');
    const port = first.port;
    await first.stop();

    second = await startServer({ dataDir: secondDir, port });
    assert.equal(second.port, port, 'the helper reuses the port it was handed');
    assert.equal(second.url, `http://127.0.0.1:${port}`);
    assert.ok(![3456, 3457].includes(second.port), 'SAFETY: fixture must never boot on a primary port');

    const res = await testFetch(`${second.url}/api/instance/manifest`);
    assert.ok(res.status >= 200 && res.status < 300, `expected a 2xx manifest, got ${res.status}`);
    const manifest = await res.json();
    assert.ok(manifest.ctm && typeof manifest.ctm.pid === 'number', 'the manifest must carry the ctm pid');
    assert.equal(manifest.ctm.pid, second.pid, 'the new fixture owns the identity on the reused port');

    await second.stop();
    const ended = second.proc.exitCode !== null || second.proc.signalCode !== null;
    assert.ok(ended, 'expected the reused-port fixture to have exited after stop()');
  } finally {
    if (second) await second.stop();
    if (first) await first.stop();
    fs.rmSync(secondDir, { recursive: true, force: true });
    fs.rmSync(firstDir, { recursive: true, force: true });
  }
});

// Auto-picked port + a foreign incumbent that releases: the port startServer()
// leases is answered by a process that is NOT its child when the boot starts -- an earlier
// test file's fixture that has not released it yet. That answer must not settle readiness
// (its manifest names another pid) and must not fail the boot either: readiness waits for
// OUR child's pid, and the child binds the SAME port once the incumbent releases it
// (lib/server-listeners.js retries EADDRINUSE at 1s, 2s, 3s, 4s).
test('startServer waits out a foreign listener on an auto-picked port and binds it after the release', async () => {
  const [held] = await freePorts(1);
  assert.ok(![3456, 3457].includes(held), 'sanity: probed port must not be a primary port');

  const prevReserved = process.env.CTM_TEST_RESERVED_PORTS;
  // The port the fixture picks next comes from CTM_TEST_RESERVED_PORTS, never a literal.
  process.env.CTM_TEST_RESERVED_PORTS = String(held);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-foreign-'));
  const foreign = foreignIdentityServer(process.pid);
  let server;
  let releaseTimer = null;
  let released;
  try {
    await listen(foreign, held);

    // Release the incumbent from inside the child's bind-retry window rather than after it:
    // 1.5s is past the first EADDRINUSE retry (~1s) and before the second (~3s), so the
    // child binds the port it was leased instead of a retry port. Cleared in `finally`.
    released = new Promise((resolve) => {
      releaseTimer = setTimeout(() => { release(foreign).then(resolve, resolve); }, 1500);
    });

    server = await startServer({ dataDir });
    await released;

    assert.equal(server.port, held, 'the child must bind the auto-picked port it was leased, not a retry port');
    const res = await testFetch(`${server.url}/api/instance/manifest`);
    assert.ok(res.status >= 200 && res.status < 300, `expected a 2xx manifest, got ${res.status}`);
    const manifest = await res.json();
    assert.equal(manifest.ctm.pid, server.pid, 'readiness must wait for OUR child, never settle on the incumbent');
  } finally {
    if (releaseTimer) clearTimeout(releaseTimer);
    if (server) await server.stop();
    if (foreign.listening) await release(foreign);
    if (prevReserved === undefined) delete process.env.CTM_TEST_RESERVED_PORTS;
    else process.env.CTM_TEST_RESERVED_PORTS = prevReserved;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// Auto-picked port + a foreign incumbent that stays: the incumbent holds the port
// for the child's whole fast-retry window, so the child exhausts lib/server-listeners.js's
// five attempts and exits. The fixture must retry ONCE on the NEXT unused leased port --
// ours here, so the answer is provable -- and the incumbent must still be serving, never
// probed-closed, signalled or adopted.
test('startServer retries once on the next leased port when the child cannot bind the auto-picked one', async () => {
  const [held, retry] = await freePorts(2);
  assert.notEqual(held, retry, 'two simultaneously probed ports are distinct');
  assert.ok(![3456, 3457].includes(held) && ![3456, 3457].includes(retry), 'sanity: probed ports must not be primary ports');

  const prevReserved = process.env.CTM_TEST_RESERVED_PORTS;
  process.env.CTM_TEST_RESERVED_PORTS = `${held},${retry}`;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-retry-'));
  const foreign = foreignIdentityServer(process.pid);
  let server;
  try {
    await listen(foreign, held);

    server = await startServer({ dataDir });

    assert.equal(server.port, retry, 'the fixture must retry on the NEXT unused leased port');
    assert.notEqual(server.port, held, 'the occupied port must never be adopted');
    const res = await testFetch(`${server.url}/api/instance/manifest`);
    assert.ok(res.status >= 200 && res.status < 300, `expected a 2xx manifest on the retry port, got ${res.status}`);
    const manifest = await res.json();
    assert.equal(manifest.ctm.pid, server.pid, 'the retried child owns the identity on the retry port');

    // The incumbent was never touched: it is still the process serving its port.
    assert.equal(foreign.listening, true, 'the foreign listener must still be listening');
    const foreignRes = await testFetch(`http://127.0.0.1:${held}/api/instance/manifest`);
    assert.ok(foreignRes.status >= 200 && foreignRes.status < 300, `expected the incumbent to still answer, got ${foreignRes.status}`);
    const foreignManifest = await foreignRes.json();
    assert.equal(foreignManifest.ctm.pid, process.pid, 'the incumbent still owns the identity on its own port');
  } finally {
    if (server) await server.stop();
    if (foreign.listening) await release(foreign);
    if (prevReserved === undefined) delete process.env.CTM_TEST_RESERVED_PORTS;
    else process.env.CTM_TEST_RESERVED_PORTS = prevReserved;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// The readiness wait must be bounded by WALL CLOCK, not only by its attempt budget.
//
// tools/wait-for.js converts `timeoutMs` into an ATTEMPT BUDGET
// (Math.floor(timeoutMs / intervalMs) + 1) and consults it ONLY after a poll settles. The
// readiness predicate (_servesOurChild -> _identifyResponder -> testFetch) issues an `agent:
// false` request that, before this fix, had no socket timeout and was never destroyed, so a
// listener that ACCEPTS the TCP connection but never writes a response left the poll's promise
// pending forever: the budget was never reached, and the readiness AbortController was armed only
// by the child exiting / a spawn error, so nothing else ended it. With a small readyTimeoutMs the
// boot must reject with a NAMED budget error within roughly that budget, never run until the
// runner kills the file anonymously.
//
// Seam: a bare net.Server on the port the fixture is leased (its own CTM_TEST_RESERVED_PORTS +
// auto-picked-port path, exactly as the foreign-incumbent case above) that accepts and never
// answers -- the honest in-repo approximation of a child starved between accept() and the
// response write.
test('startServer readiness is wall-clock bounded when the endpoint accepts but never answers', async () => {
  const held = await freePort();
  assert.ok(![3456, 3457].includes(held), 'sanity: probed port must not be a primary port');

  const prevReserved = process.env.CTM_TEST_RESERVED_PORTS;
  // The port the fixture picks comes from CTM_TEST_RESERVED_PORTS, never a literal.
  process.env.CTM_TEST_RESERVED_PORTS = String(held);

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-server-fixture-budget-'));
  // Accepts the TCP connection and never writes a byte: the exact shape that leaves testFetch's
  // request pending (no socket timeout, agent: false, never destroyed).
  const blackhole = net.createServer(() => { /* accept, never respond */ });
  const sockets = new Set();
  blackhole.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const READY_BUDGET_MS = 300;
  const WATCHDOG_MS = 5000;
  const startedAt = Date.now();
  try {
    await listen(blackhole, held);

    const outcome = await Promise.race([
      startServer({ dataDir, readyTimeoutMs: READY_BUDGET_MS })
        .then((handle) => ({ kind: 'resolved', handle }))
        .catch((err) => ({ kind: 'rejected', err })),
      // Local watchdog: an UNBOUNDED readiness wait never settles, so the race -- not the runner's
      // anonymous kill -- is what has to report the defect.
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ kind: 'hung' }), WATCHDOG_MS);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    const elapsed = Date.now() - startedAt;

    assert.notEqual(outcome.kind, 'hung',
      `readiness must be bounded by readyTimeoutMs (${READY_BUDGET_MS}ms); it was still polling after ${WATCHDOG_MS}ms`);
    assert.equal(outcome.kind, 'rejected',
      'an endpoint that accepts and never answers must reject the boot, never resolve it');
    assert.match(String(outcome.err && outcome.err.message), /readiness timed out after 300ms/,
      `expected the named wall-clock budget error; got: ${outcome.err && outcome.err.message}`);
    assert.ok(elapsed < WATCHDOG_MS, `must reject within the watchdog window; took ${elapsed}ms`);
  } finally {
    // The aborted readiness poll may leave its last in-flight request on our socket; net.Server.close()
    // waits for open connections, so drop them first (mirrors server-fixture-child-exit.test.js).
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => blackhole.close(resolve));
    if (prevReserved === undefined) delete process.env.CTM_TEST_RESERVED_PORTS;
    else process.env.CTM_TEST_RESERVED_PORTS = prevReserved;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
