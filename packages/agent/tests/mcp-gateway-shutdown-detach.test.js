'use strict';
// The Memda daemon's shutdown must DETACH the
// MCP gateway client synchronously, before any await. Otherwise the gateway
// child killed by systemd's cgroup SIGTERM sweep (KillMode=control-group) is
// seen by the client's own 'exit' handler (lib/mcp-gateway-client.js:263-268)
// as an UNEXPECTED exit, and `_scheduleRestart` forks a replacement ~1s later
// into a unit that is already stopping — the late child never receives SIGTERM
// and pins the stop for the full TimeoutStopSec.
//
// Nothing real is forked here: a FakeChild EventEmitter is injected through the
// client's own `forkImpl` seam. See tests-e2e/mcp-gateway-client.test.js for
// the real-fork lifecycle idioms this file deliberately avoids.

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { McpGatewayClient } = require('../lib/mcp-gateway-client');
const { moveSelfToOwnScope } = require('../lib/self-scope');

// Minimal stand-in for the ChildProcess object _spawn() drives: an EventEmitter
// that carries a pid and records (never performs) IPC sends and signals.
class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.connected = true;
    this.stderr = null; // _spawn() guards on `if (child.stderr)`
    this.sent = [];
    this.kills = [];
    this.send = (message) => { this.sent.push(message); return true; };
    this.kill = (signal) => { this.kills.push(signal); return true; };
  }
}

// Boot the client against a FakeChild and resolve once the fake child has sent
// its {type:'ready'} message (the same handshake a real worker performs).
async function bootClient({ pid = 4242 } = {}) {
  const child = new FakeChild(pid);
  const forks = [];
  const client = new McpGatewayClient({
    // SURVIVE=0: skip the pre-fork probe-and-adopt HTTP path entirely so the
    // only fork is the injected one (no real socket, no real port).
    env: { MEMDA_MCP_GATEWAY_SURVIVE: '0' },
    startupTimeoutMs: 1000,
    forkImpl: (workerPath, args, options) => {
      forks.push({ workerPath, args, options });
      return child;
    },
  });
  const started = client.start();
  setImmediate(() => child.emit('message', { type: 'ready', port: 0 }));
  await started;
  return { client, child, forks };
}

// Run `body` with console.log captured, returning the captured lines.
async function captureLogs(body) {
  const lines = [];
  const original = console.log;
  console.log = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    await body();
  } finally {
    console.log = original;
  }
  return lines;
}

test('detachForShutdown suppresses the post-exit restart fork', async () => {
  const logs = await captureLogs(async () => {
    const { client, child, forks } = await bootClient();
    assert.equal(forks.length, 1, 'exactly one fork while starting');

    client.detachForShutdown();

    // The gateway child dies from systemd's cgroup SIGTERM sweep right after
    // the daemon detaches. Without the detach this is an "unexpected exit" and
    // _scheduleRestart() forks a replacement.
    child.emit('exit', 0, null);

    assert.equal(client.restartTimer, null, 'detachForShutdown must leave no restart timer armed');
    assert.equal(forks.length, 1, 'no replacement fork may be scheduled after detach');
  });

  assert.equal(
    logs.some((line) => /restart scheduled/.test(line)),
    false,
    `no "[mcp-gateway] restart scheduled" line may be logged after detach; got:\n${logs.join('\n')}`,
  );
});

test('detachForShutdown never signals the child, reports its handle, and is idempotent', async () => {
  const { client, child } = await bootClient();

  const result = client.detachForShutdown();
  assert.deepEqual(result, { pid: 4242, adopted: false });
  assert.equal(client.stopped, true, 'stopped latch must be set');

  // Detaching is not stopping: with survive ON the gateway outlives Memda by
  // design, and with survive OFF the worker self-kills when IPC drops.
  assert.deepEqual(child.kills, [], 'must not signal the child');
  assert.deepEqual(child.sent, [], 'must not IPC-message the child');

  // Idempotent: a second call (e.g. two shutdown signals) is a no-op, not a throw.
  assert.doesNotThrow(() => client.detachForShutdown());
  assert.deepEqual(child.kills, []);
  assert.deepEqual(child.sent, []);
});

test('agent.js shutdown() detaches the gateway before its first await', () => {
  const agentPath = path.join(__dirname, '..', 'agent.js');
  const source = fs.readFileSync(agentPath, 'utf8');

  const header = 'const shutdown = async (signal) => {';
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `shutdown() header not found in ${agentPath}`);

  // Brace-walk from the function's opening brace to its matching close.
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let index = bodyStart; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) { end = index; break; }
    }
  }
  assert.notEqual(end, -1, 'unbalanced braces while measuring shutdown()');

  const body = source.slice(bodyStart, end + 1);
  const detachIndex = body.indexOf('detachForShutdown(');
  assert.notEqual(detachIndex, -1, 'shutdown() must call detachForShutdown()');

  const firstAwait = body.indexOf('await ');
  assert.notEqual(firstAwait, -1, 'expected shutdown() to still await its drain stages');
  assert.ok(
    detachIndex < firstAwait,
    `detachForShutdown() must run before the first await in shutdown() (detach @${detachIndex}, await @${firstAwait})`,
  );
});

// The daemon
// moves ITSELF into its own transient systemd scope at the top of its boot path — before its first
// fork — so a CTM restart (KillMode=control-group) cannot reap it. Both seams of lib/self-scope.js are
// injected here (no busctl, no ~/.memda, no network, no real fork), the same hermetic style as above.

test('an enabled host moves self into its own scope exactly once; a disabled host never calls it', async () => {
  const moves = [];
  const lines = [];
  const result = await moveSelfToOwnScope({
    pid: 4242,
    scopeMoveEnabled: () => true,
    moveToOwnScope: async (pid, opts) => { moves.push([pid, opts]); return { moved: true, unit: 'ctm-host-memda-4242.scope', reason: null, ms: 3 }; },
    log: { log: (m) => lines.push(['log', m]), warn: (m) => lines.push(['warn', m]) },
  });
  assert.deepEqual(moves, [[4242, { label: 'memda' }]], `exactly one move for this pid, labelled memda (${JSON.stringify(moves)})`);
  assert.deepEqual(result, { moved: true, unit: 'ctm-host-memda-4242.scope', reason: null, ms: 3 }, 'the move result is resolved through');
  assert.deepEqual(lines, [['log', '[memda] self scope pid=4242 unit=ctm-host-memda-4242.scope']], `exactly one success line (${JSON.stringify(lines)})`);

  // Disabled (macOS / CTM_HOST_OWN_SCOPE off): moveToOwnScope is never reached; the short circuit is not-systemd.
  let called = 0;
  const off = await moveSelfToOwnScope({
    pid: 4242,
    scopeMoveEnabled: () => false,
    moveToOwnScope: async () => { called += 1; return { moved: true, unit: 'x', reason: null, ms: 1 }; },
    log: { log: () => {}, warn: () => {} },
  });
  assert.equal(called, 0, 'a disabled host never calls moveToOwnScope');
  assert.equal(off.moved, false);
  assert.equal(off.reason, 'not-systemd');
});

test('a resolved failure logs the failure line once; a throw is caught and never rejects', async () => {
  const warns = [];
  const log = { log: () => {}, warn: (m) => warns.push(m) };

  const failed = await moveSelfToOwnScope({
    pid: 5150,
    scopeMoveEnabled: () => true,
    moveToOwnScope: async () => ({ moved: false, unit: null, reason: 'exit-1: x', ms: 2 }),
    log,
  });
  assert.equal(failed.moved, false);
  assert.deepEqual(warns, ['[memda] self scope move failed pid=5150 reason=exit-1: x'], `exactly one failure line (${JSON.stringify(warns)})`);

  // A throwing/rejecting implementation is caught: the call still RESOLVES, classified as `error: …`.
  const thrown = await moveSelfToOwnScope({
    pid: 5150,
    scopeMoveEnabled: () => true,
    moveToOwnScope: async () => { throw new Error('busctl exploded'); },
    log,
  });
  assert.equal(thrown.moved, false);
  assert.equal(thrown.reason, 'error: busctl exploded');
  assert.equal(warns.length, 2, 'the caught throw logs exactly one more line');

  // A real 'disabled' reason is silent (the documented no-log set is {not-systemd, disabled}).
  const silent = await moveSelfToOwnScope({
    pid: 7,
    scopeMoveEnabled: () => true,
    moveToOwnScope: async () => ({ moved: false, unit: null, reason: 'disabled', ms: 0 }),
    log,
  });
  assert.equal(silent.reason, 'disabled');
  assert.equal(warns.length, 2, 'a disabled reason adds no line');
});

test('agent.js awaits moveSelfToOwnScope in main() before its first fork', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'agent.js'), 'utf8');

  const header = 'async function main() {';
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `${header} not found in agent.js`);
  // Brace-walk main() to its matching close (the pattern used above).
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let index = bodyStart; index < source.length; index += 1) {
    const char = source[index];
    if (char === '{') depth += 1;
    else if (char === '}') { depth -= 1; if (depth === 0) { end = index; break; } }
  }
  assert.notEqual(end, -1, 'unbalanced braces while measuring main()');
  const body = source.slice(bodyStart, end + 1);

  const move = body.indexOf('await moveSelfToOwnScope(');
  const gatewayFork = body.indexOf('startMcpGatewayEarly(');
  const ownerFork = body.indexOf('createBrainOwnerWorkerClient(');
  assert.notEqual(move, -1, 'main() must await moveSelfToOwnScope()');
  assert.notEqual(gatewayFork, -1, 'expected the MCP gateway early fork in main()');
  assert.notEqual(ownerFork, -1, 'expected the brain-owner worker client in main()');
  assert.ok(move < gatewayFork, `the scope move (@${move}) must precede the MCP gateway fork (@${gatewayFork})`);
  assert.ok(move < ownerFork, `the scope move (@${move}) must precede the brain-owner worker fork (@${ownerFork})`);
});

// ---------------------------------------------------------------------------
// adoptedCount: real adoptions, not adopt heartbeats (folded in here to stay
// under the memda tests/ file-count ceiling).
// The gateway's `adoptedCount` must count REAL parent changes, not adopt
// HEARTBEATS. After the first real parent death the OS ppid never reverts, so
// the worker's ppid poll re-marks it orphaned on every tick; the owning client
// clears that on every heartbeat by re-POSTing /_admin/adopt (HTTP adoption
// never changes the OS parent). Before this fix markAdopted() counted a
// "transition" whenever `orphanedAtMs != null`, so a SINGLE live daemon drove
// the adopted count upward on every heartbeat while `ps` showed exactly one
// worker process.
//
// Everything here is in-process: createOrphanWatch() is the worker's own
// orphan/adopt bookkeeping (main() wires it with the real process, real timers
// and process.ppid), and handleAdminRequest() is the /_admin/* surface that
// parses the adopter's pid off the wire. No fork, no port, no ~/.memda.
//
// The schedules are the PRODUCTION ones — literal setInterval() calls — driven
// by node:test's mock clock (mock.timers) rather than by injecting fake timers,
// so a scanner still SEES the two `setInterval(` sites in the module under test.
// The MEMDA_MCP_GATEWAY_ORPHAN_PPID_POLL_MS override is read literally by the
// factory (that spelling is what the flag scanners see), so this file sets it.

const { createOrphanWatch, handleAdminRequest } = require('../lib/mcp-gateway-admin-http-client');

const POLL_ENV = 'MEMDA_MCP_GATEWAY_ORPHAN_PPID_POLL_MS';
const POLL_MS = 20; // the test override; the production default is 5000ms

function makeRuntime() {
  return { orphanedAtMs: null, adoptedAtMs: null, adoptedCount: 0, lastAdopterPid: null };
}

// Build a watch whose poll interval comes from the process.env override, then
// install() it — its two real setInterval() calls are captured by the mock
// clock. `t.after` restores the env and the clock so nothing leaks between
// tests.
function newWatch(t, runtime, opts = {}) {
  mock.timers.enable({ apis: ['setInterval', 'Date'] });
  process.env[POLL_ENV] = String(POLL_MS);
  t.after(() => {
    delete process.env[POLL_ENV];
    mock.timers.reset();
  });
  const warns = [];
  const watch = createOrphanWatch({
    runtime,
    orphanGraceMs: 600000,
    ppid: () => 1, // the real OS parent is gone and ppid stays 1 forever
    warn: (message) => warns.push(message),
    log: () => {},
    ...opts,
  });
  watch.install();
  return { watch, warns };
}

// One ppid-poll tick: advance the mock clock by exactly the poll interval so the
// real setInterval() fires once and the poll re-detects the already-reparented
// (ppid === 1) worker.
function poll() {
  mock.timers.tick(POLL_MS);
}

test('the MEMDA_MCP_GATEWAY_ORPHAN_PPID_POLL_MS override drives the real poll interval', (t) => {
  const runtime = makeRuntime();
  const { watch } = newWatch(t, runtime);

  mock.timers.tick(POLL_MS - 1);
  assert.equal(runtime.orphanedAtMs, null, 'the poll must not fire before its 20ms override interval');
  poll();
  assert.notEqual(runtime.orphanedAtMs, null, 'the poll fires at the 20ms override, not the 5000ms default');
  watch.clearOrphanTimers();
});

test('a same-adopter heartbeat across several ppid-poll re-orphan cycles counts ONE adoption', (t) => {
  const runtime = makeRuntime();
  const { watch, warns } = newWatch(t, runtime);

  poll(); // first re-orphan (ppid stayed 1)
  assert.notEqual(runtime.orphanedAtMs, null, 'the ppid poll must re-orphan the worker');

  const adopter = process.pid;
  watch.markAdopted(adopter); // the first adoption
  assert.equal(runtime.adoptedCount, 1, 'the first adoption counts');
  assert.equal(runtime.orphanedAtMs, null, 'the adopt heartbeat clears the orphan clock');

  for (let cycle = 1; cycle < 4; cycle += 1) {
    poll();
    assert.notEqual(runtime.orphanedAtMs, null, `cycle ${cycle}: the ppid poll must re-orphan the worker`);
    watch.markAdopted(adopter);
    assert.equal(runtime.adoptedCount, 1, `cycle ${cycle}: a same-daemon re-adopt heartbeat must not count`);
    assert.equal(runtime.orphanedAtMs, null, `cycle ${cycle}: the adopt heartbeat clears the orphan clock`);
  }
  assert.equal(runtime.adoptedCount, 1, 'four re-orphan/re-adopt cycles from one daemon are still ONE adoption');
  assert.equal(runtime.lastAdopterPid, adopter, '/_status must report the last adopter');

  // The "parent gone" warning must not re-fire on every tick.
  // Two lines are legitimate (the first orphan, then the first re-orphan after
  // this daemon was observed); a further cycle must add none.
  const steady = warns.filter((line) => /parent gone/.test(line)).length;
  poll();
  watch.markAdopted(adopter);
  assert.equal(
    warns.filter((line) => /parent gone/.test(line)).length,
    steady,
    `a further same-adopter cycle must add no "parent gone" line; got:\n${warns.join('\n')}`,
  );
  watch.clearOrphanTimers();
});

test('a second, DIFFERENT adopter counts as a new adoption', (t) => {
  const runtime = makeRuntime();
  const { watch } = newWatch(t, runtime);

  poll();
  watch.markAdopted(1111);
  assert.equal(runtime.adoptedCount, 1, 'the first adoption counts');

  poll();
  watch.markAdopted(1111);
  assert.equal(runtime.adoptedCount, 1, 'a same-pid heartbeat does not count');

  poll();
  watch.markAdopted(2222);
  assert.equal(runtime.adoptedCount, 2, 'a different adopter pid is a genuinely new adoption');
  assert.equal(runtime.lastAdopterPid, 2222);

  poll();
  watch.markAdopted(2222);
  assert.equal(runtime.adoptedCount, 2, 'the new adopter\'s own heartbeats do not count either');
  watch.clearOrphanTimers();
});

test('no adopter pid (an older client) keeps the original transition-based count', (t) => {
  const runtime = makeRuntime();
  const { watch } = newWatch(t, runtime);

  watch.markAdopted();
  assert.equal(runtime.adoptedCount, 1, 'a first adoption with no pid still counts');

  watch.markAdopted();
  assert.equal(runtime.adoptedCount, 1, 'a heartbeat with no pid never counts (no transition)');

  poll();
  watch.markAdopted();
  assert.equal(runtime.adoptedCount, 2, 'a re-adopt after a re-orphan counts, exactly as before');
  watch.clearOrphanTimers();
});

test('the log line names the adopter pid; a pid-less adopt keeps the old wording', (t) => {
  const runtime = makeRuntime();
  const lines = [];
  const { watch } = newWatch(t, runtime, { log: (message) => lines.push(message) });

  watch.markAdopted(4242);
  assert.match(lines[lines.length - 1], /adopted by a new parent \(adoptedCount=1, adopterPid=4242\)/);

  poll();              // the ppid poll re-orphans the worker
  watch.markAdopted(); // an OLDER client re-adopts with no pid
  assert.equal(runtime.adoptedCount, 2);
  assert.match(lines[lines.length - 1], /adopted by a new parent \(adoptedCount=2\)$/,
    'an older client sends no pid, so the line must not grow a stray ", adopterPid=undefined"');
  watch.clearOrphanTimers();
});

test('/_admin/adopt passes a validated positive-integer adopter pid to onAdopt', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-mcp-gw-adopt-'));
  const tokenFile = path.join(dir, 'admin.token');
  fs.writeFileSync(tokenFile, 'test-admin-token');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const seen = [];
  const runtime = { generation: null, closureHash: null, closureFiles: [] };
  const call = (headers) => {
    const req = { method: 'POST', headers: { authorization: 'Bearer test-admin-token', ...headers }, resume() {} };
    const res = { writeHead() {}, end() {} };
    handleAdminRequest({
      req, res, pathname: '/_admin/adopt', runtime, adminTokenPath: tokenFile,
      adminHandlers: { onAdopt: (pid) => seen.push(pid) }, sendJson: () => {},
    });
  };

  call({ 'x-memda-adopter-pid': '4242' });
  call({ 'x-memda-adopter-pid': '1' });
  call({});                                      // no header (an older client)
  call({ 'x-memda-adopter-pid': '0' });          // not a positive integer
  call({ 'x-memda-adopter-pid': '-5' });
  call({ 'x-memda-adopter-pid': '1.5' });
  call({ 'x-memda-adopter-pid': 'abc' });
  call({ 'x-memda-adopter-pid': '' });

  assert.deepEqual(seen, [4242, 1, undefined, undefined, undefined, undefined, undefined, undefined],
    'only a positive integer pid is forwarded; everything else is ignored (undefined)');
});
